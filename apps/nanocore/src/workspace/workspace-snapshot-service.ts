import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createZstdCompress } from 'node:zlib';
import { allocateEntityId, RequestIdSchema } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import {
  type WorkspaceRestoreKnowledgeSchemaChange,
  type WorkspaceRestoreVault,
  type WorkspaceSnapshotReport,
  WorkspaceSnapshotReportSchema,
} from '@openkit/protocol/retained';
import type { Actor } from '../auth/identity.js';
import { isScopeAdmitted, refuseScope } from '../bootstrap/readiness.js';
import { gatewayCopy } from '../capability/gateway-copy.js';
import { FileAdmissionError, type FileStorageAdmission } from '../files/file-admission.js';
import { OperationError } from '../operation-error.js';
import { decisions } from '../policy/policy-copy.js';
import {
  type PolicyRestoreLoss,
  type PolicyRestorePlan,
  planPolicyRestoreNarrowing,
} from '../policy/policy-revision-sql.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { getCoreStorageClient, type WorkspaceFreeze } from '../storage/core-write-entry.js';
import {
  FileWorkerError,
  fileWorkerCaptureWorkspaceBackup,
  fileWorkerCloseBackupDownloadStream,
  fileWorkerEstimateWorkspaceBackup,
  fileWorkerFindWorkspaceDamage,
  fileWorkerKeepWorkspaceAsFound,
  fileWorkerPrepareBackupDownloadStream,
  fileWorkerReadBackupDownloadChunk,
  fileWorkerVerifyWorkspaceBackup,
} from '../storage/file-worker-client.js';
import { resolveDataRootPath } from '../storage/fs-layout.js';
import { CORE_CALLER, type StorageCaller } from '../storage/storage-caller.js';
import { collectRestoreWarnings } from '../storage/workspace-copy.js';
import { coreTarget } from '../storage/workspace-target.js';
import {
  type CoreWorkspaceRegistryRecord,
  readCoreWorkspaceRegistryOffMain,
  type WorkspaceRestoreCanonicalChoice,
  workspaceRestoreServerPolicyNarrowingDigest,
  workspaceRestoreW7OriginalKey,
  workspaceStorageOperations,
} from '../storage-operations/workspace.js';
import { notifyVaultEnding } from '../vault/vault-endings.js';
import { WORKSPACE_RECORDS } from '../workspace-record-families.js';
import { assertWorkspaceArchiveFilePath, workspaceArchiveHeader } from './workspace-archive.js';
import {
  DATABASE_CHECK,
  lostWorkerFilesOf,
  type ServerWorkspaceBackupManifest,
  type ServerWorkspaceBackupPurpose,
  type ServerWorkspaceBackupRequestBinding,
} from './workspace-backup-bundle.js';
import { throwWorkspaceError, withWorkspaceMembershipGate } from './workspace-provisioning.js';
import {
  admittedServerPolicyWithHead,
  loadConfiguration,
  openRestored,
  placeRestore,
  type ReloadRestoredWorkspace,
  type RestoreAdmission,
  recheckRestore,
  restoreBudget,
  restorePrincipal,
  reverseRestore,
} from './workspace-restore-steps.js';

const STREAM_CHUNK_BYTES = 65_536;

/** Runs one change of the backups, exports or lifecycle of a Workspace, one after the other. */
export function withWorkspacePublisherGate<T>(
  dataRoot: string,
  workspaceId: string,
  fn: () => Promise<T>
): Promise<T> {
  return getCoreStorageClient(dataRoot).asFileWriter(() =>
    withWorkspaceMembershipGate(dataRoot, workspaceId, fn)
  );
}

export function requireAdministratorCaller(caller: StorageCaller): void {
  if (caller.kind !== 'core' && !caller.isDeploymentAdministrator) {
    throw new OperationError(
      'deployment_admin_required',
      'Current deployment administrator authority is required.',
      403
    );
  }
}

function workspaceBackupParentDir(dataRoot: string, workspaceId: string): string {
  return resolveDataRootPath(dataRoot, 'server', 'backups', 'workspaces', workspaceId);
}

export function mapBackupWorkerError(error: unknown): never {
  if (error instanceof OperationError) throw error;
  if (error instanceof FileAdmissionError) {
    const status =
      error.code === 'storage_capacity_unavailable'
        ? 507
        : error.code === 'file_too_large'
          ? 413
          : 400;
    throw new OperationError(error.code, error.message, status, { cause: error });
  }
  if (error instanceof FileWorkerError) {
    if (error.code === 'not_found') {
      throw new OperationError('not_found', 'Workspace backup was not found.', 404, {
        cause: error,
      });
    }
    if (error.code === 'invalid_request') {
      throw new OperationError('invalid_request', error.message, 400, { cause: error });
    }
    if (error.code === 'restore_choice_changed') {
      throw new OperationError('conflict', error.message, 409, {
        cause: error,
        details: { reason: error.code },
      });
    }
    if (error.code === 'conflict') {
      throw new OperationError('conflict', error.message, 409, { cause: error });
    }
    if (error.code === 'idempotency_key_conflict') {
      throw new OperationError('idempotency_key_conflict', error.message, 409, { cause: error });
    }
    if (error.code === 'storage_capacity_unavailable') {
      throw new OperationError('storage_capacity_unavailable', error.message, 507, {
        cause: error,
      });
    }
    throw new OperationError('recovery_required', error.message, 409, { cause: error });
  }
  if (error instanceof ControlStoreWorkerError && error.code === 'integrity')
    throw new OperationError(
      'recovery_required',
      'Core cannot read the database of this Workspace, so there is no backup of it.',
      409,
      { cause: error }
    );
  throwWorkspaceError(error);
}

export async function confirmWorkspaceRestore(
  dataRoot: string,
  actor: Actor,
  input: { workspaceId: string; restoreId: string }
) {
  const reply = await getCoreStorageClient(dataRoot).write(
    coreTarget(dataRoot),
    workspaceStorageOperations.ops.restoreConfirm,
    {
      ...input,
      actor,
    }
  );
  return reply.value;
}

export function buildSnapshotReport(input: {
  readonly command: WorkspaceSnapshotReport['command'];
  readonly disposition: WorkspaceSnapshotReport['disposition'];
  readonly manifest: ServerWorkspaceBackupManifest;
  readonly manifestDigest: string;
  readonly currentRevision?: number | undefined;
  readonly interruptedTurnIds?: readonly string[] | undefined;
  readonly unknownEffectTurnIds?: readonly string[] | undefined;
  readonly vault?: WorkspaceRestoreVault | undefined;
  readonly knowledgeSchemaChange?: WorkspaceRestoreKnowledgeSchemaChange | undefined;
  readonly nextAction?: WorkspaceSnapshotReport['nextAction'] | undefined;
}): WorkspaceSnapshotReport {
  const { manifest } = input;
  const totalBytes = manifest.inventory.reduce((sum, entry) => sum + entry.bytes, 0);
  const topRoots = new Set<string>(['db']);
  for (const entry of manifest.inventory) {
    const first = entry.path.split('/')[0];
    if (first) topRoots.add(first);
  }
  for (const dir of manifest.directories) {
    const first = dir.path.split('/')[0];
    if (first) topRoots.add(first);
  }
  const omittedProjections = manifest.omissions
    .filter((entry) => entry.what.startsWith('projection:'))
    .map((entry) => entry.what.slice('projection:'.length));
  const omittedVolumes = manifest.omissions
    .filter((entry) => entry.what.startsWith('worker-volume:'))
    .map((entry) => entry.what.slice('worker-volume:'.length));
  const externalDependencies: Array<{
    readonly kind: 'vault' | 'worker-volume';
    readonly reference: string;
    readonly availability: 'omitted';
  }> = [];
  for (const omission of manifest.omissions) {
    if (omission.what === 'vault-secret-material') {
      externalDependencies.push({
        kind: 'vault',
        reference: 'workspace-vault',
        availability: 'omitted',
      });
    } else if (omission.what.startsWith('worker-volume:')) {
      externalDependencies.push({
        kind: 'worker-volume',
        reference: omission.what.slice('worker-volume:'.length),
        availability: 'omitted',
      });
    }
  }
  return WorkspaceSnapshotReportSchema.parse({
    command: input.command,
    disposition: input.disposition,
    workspaceId: manifest.workspaceId,
    ...(input.currentRevision !== undefined ? { currentRevision: input.currentRevision } : {}),
    capture: {
      workspaceId: manifest.workspaceId,
      backupId: manifest.backupId,
      sourceDeploymentId: manifest.sourceDeploymentId,
      knowledgeBaseIds: [...(manifest.knowledgeBaseIds ?? [])],
      capturedRevision: manifest.capturedRevision,
      manifestDigest: input.manifestDigest,
      fileCount: manifest.inventory.length,
      totalBytes,
      coverage: {
        includedAuthorities: ['workspace-db', 'workspace-files'],
        snapshotRoots: [...topRoots].sort(),
        omittedProjections,
        omittedVolumes,
        externalDependencies,
        lostWorkerFiles: [...lostWorkerFilesOf(manifest)],
      },
      source: { kind: 'live-workspace' },
      interruptedTurnIds: [...(input.interruptedTurnIds ?? [])],
      unknownEffectTurnIds: [...(input.unknownEffectTurnIds ?? [])],
      ...(input.vault ? { vault: input.vault } : {}),
      ...(input.knowledgeSchemaChange !== undefined
        ? { knowledgeSchemaChange: input.knowledgeSchemaChange }
        : {}),
    },
    droppedSourceMemberIds: [],
    restrictedRecovery: false,
    nextAction: input.nextAction ?? 'none',
  });
}

/**
 * Captures a sealed, verified portable backup of one Workspace off-Main (`workspace.backup-capture`
 * and internal preservation/final cuts).
 *
 * Uses one shared off-Main file-worker walk, consistent SQLite snapshots, bidirectional
 * verification, single canonical verifier, private staging outside the published backup directory,
 * destination-filesystem capacity admission, and exact `WorkspaceFreeze` borrowing.
 */
export async function captureWorkspaceBackupOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly workspaceId: string;
    readonly backupId: string;
    readonly purpose: ServerWorkspaceBackupPurpose;
    readonly requestId?: string | undefined;
    readonly expectedWorkerLossDigest?: string | null | undefined;
    readonly requestBinding?: ServerWorkspaceBackupRequestBinding | null | undefined;
    /** When true, completed W1 replay returns proved surviving evidence without reading the source backup. */
    readonly replayWithoutSourceBackup?: boolean | undefined;
    readonly fileAdmission?: FileStorageAdmission | undefined;
    readonly withinFreeze?: WorkspaceFreeze | undefined;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<WorkspaceSnapshotReport> {
  requireAdministratorCaller(input.caller);
  const isPublicCommand =
    (input.purpose === 'backup' || input.purpose === 'move') && input.caller.kind === 'user';
  let publicRequestId: string | undefined;
  let requestBinding: ServerWorkspaceBackupRequestBinding | null = input.requestBinding ?? null;
  if (isPublicCommand) {
    const parsedReq = RequestIdSchema.safeParse(input.requestId);
    if (!parsedReq.success) {
      throw new OperationError('invalid_request', 'Invalid request identifier.', 400);
    }
    publicRequestId = parsedReq.data;
    requestBinding = {
      command: 'workspace.backup-capture',
      requestId: publicRequestId,
      actorId: input.caller.userId,
      inputHash: sha256CanonicalJson({
        workspaceId: input.workspaceId,
        backupId: input.backupId,
        purpose: input.purpose,
      }),
    };
  }

  const execute = async (): Promise<WorkspaceSnapshotReport> => {
    try {
      const client = getCoreStorageClient(dataRoot);
      const core = coreTarget(dataRoot);

      const lookupAndReplayPublicReceipt = async (): Promise<WorkspaceSnapshotReport | null> => {
        if (!isPublicCommand || publicRequestId === undefined) return null;
        const lookup = await client.read(
          core,
          workspaceStorageOperations.ops.backupCaptureLookupReceipt,
          {
            caller: input.caller,
            workspaceId: input.workspaceId,
            backupId: input.backupId,
            purpose: input.purpose as 'backup' | 'move',
            requestId: publicRequestId,
          },
          { signal: input.signal }
        );
        if (lookup.status === 'conflict') {
          throw new OperationError(
            'idempotency_key_conflict',
            'The requestId was already used for different command input.',
            409
          );
        }
        if (lookup.status === 'match') {
          const verified = await fileWorkerVerifyWorkspaceBackup(
            {
              dataRoot,
              workspaceId: input.workspaceId,
              backupId: lookup.backupId,
              expectedPurposes: [input.purpose],
              expectedRequest: requestBinding,
            },
            input.signal
          );
          const reg = await readCoreWorkspaceRegistryOffMain(dataRoot, {
            kind: 'registry',
            workspaceId: input.workspaceId,
          });
          return buildSnapshotReport({
            command: 'capture',
            disposition: 'sealed',
            manifest: verified.manifest,
            manifestDigest: verified.manifestDigest,
            ...(reg.kind === 'registry' && reg.record
              ? { currentRevision: reg.record.registryRevision }
              : {}),
          });
        }
        return null;
      };

      // 1. For public capture with a requestId, check Core receipt first before acquiring freeze or touching disk.
      const earlyReplay = await lookupAndReplayPublicReceipt();
      if (earlyReplay) return earlyReplay;

      // 2. Capture under the real Workspace freeze (borrowing an existing freeze when nested).
      const captured = await client.withWorkspaceFreeze(
        input.workspaceId,
        async () => {
          const racedReplay = await lookupAndReplayPublicReceipt();
          if (racedReplay) {
            return { replay: racedReplay } as const;
          }
          const preflight = await client.read(
            core,
            workspaceStorageOperations.ops.backupCapturePreflight,
            {
              caller: input.caller,
              preflight: {
                dataRoot,
                workspaceId: input.workspaceId,
                purpose: input.purpose,
              },
            },
            { signal: input.signal }
          );
          const sourceGeneration = preflight.activeDbGeneration;
          const capturedRevision = preflight.registryRevision;
          const estimate = await fileWorkerEstimateWorkspaceBackup(
            { dataRoot, workspaceId: input.workspaceId, sourceGeneration },
            input.signal
          );
          const backupParent = workspaceBackupParentDir(dataRoot, input.workspaceId);
          const reservation = input.fileAdmission
            ? await input.fileAdmission.forPath(backupParent).reserveAsync(
                {
                  stagingBytes: BigInt(estimate.maxFileBytes),
                  extractionBytes: 0n,
                  derivativeBytes: 0n,
                  publicationBytes: BigInt(estimate.totalPublicationBytes),
                },
                input.signal ? { signal: input.signal } : undefined
              )
            : null;
          try {
            const published = await fileWorkerCaptureWorkspaceBackup(
              {
                dataRoot,
                workspaceId: input.workspaceId,
                backupId: input.backupId,
                sourceGeneration,
                capturedRevision,
                purpose: input.purpose,
                request: requestBinding,
                expectedWorkerLossDigest: input.expectedWorkerLossDigest,
                knowledgeBaseIds: preflight.knowledgeBaseIds,
                omittedVolumes: preflight.omittedVolumes,
                createdAt: new Date().toISOString(),
                ...(reservation ? { maxAllowedBytes: estimate.totalPublicationBytes } : {}),
              },
              input.signal
            );
            reservation?.recordWritten(
              published.totalBytes + published.manifestByteLength + published.sealByteLength
            );
            return { replay: null, published, capturedRevision } as const;
          } finally {
            reservation?.release();
          }
        },
        {
          ...(input.withinFreeze ? { within: input.withinFreeze } : {}),
          ...(input.signal ? { signal: input.signal } : {}),
        }
      );

      if (captured.replay) return captured.replay;

      // 3. Record Core receipt & Audit for public capture commands after durable publication.
      // Never abort this commit after exclusive publication succeeded, so a late client disconnect
      // still accounts for the published bundle and replays cleanly on retry.
      if (isPublicCommand && publicRequestId !== undefined) {
        await client.write(core, workspaceStorageOperations.ops.backupCaptureRecordReceipt, {
          caller: input.caller,
          workspaceId: input.workspaceId,
          backupId: input.backupId,
          purpose: input.purpose as 'backup' | 'move',
          requestId: publicRequestId,
          manifestDigest: captured.published.manifestDigest,
          capturedRevision: captured.capturedRevision,
          lostWorkerFiles: lostWorkerFilesOf(captured.published.manifest).length,
        });
      }

      return buildSnapshotReport({
        command: 'capture',
        disposition: 'sealed',
        manifest: captured.published.manifest,
        manifestDigest: captured.published.manifestDigest,
        currentRevision: captured.capturedRevision,
      });
    } catch (error) {
      mapBackupWorkerError(error);
    }
  };
  return input.withinFreeze
    ? execute()
    : withWorkspacePublisherGate(dataRoot, input.workspaceId, execute);
}

/** Verifies an existing local sealed Workspace backup bundle off-Main (`workspace.backup-verify`). */
export async function verifyWorkspaceBackupOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly workspaceId: string;
    readonly backupId: string;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<WorkspaceSnapshotReport> {
  requireAdministratorCaller(input.caller);
  try {
    const verified = await fileWorkerVerifyWorkspaceBackup(
      { dataRoot, workspaceId: input.workspaceId, backupId: input.backupId },
      input.signal
    );
    const reg = await readCoreWorkspaceRegistryOffMain(dataRoot, {
      kind: 'registry',
      workspaceId: input.workspaceId,
    });
    return buildSnapshotReport({
      command: 'verify',
      disposition: 'verified',
      manifest: verified.manifest,
      manifestDigest: verified.manifestDigest,
      ...(reg.kind === 'registry' && reg.record
        ? { currentRevision: reg.record.registryRevision }
        : {}),
    });
  } catch (error) {
    mapBackupWorkerError(error);
  }
}

/** Streams a verified sealed Workspace backup bundle incrementally as Zstd tar (`workspace.backup-download`),
 * keeping inventory sorting, file reads, and consumed-byte SHA-256 verification strictly off-Main. */
export async function downloadWorkspaceBackupOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly workspaceId: string;
    readonly backupId: string;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<Response> {
  requireAdministratorCaller(input.caller);
  try {
    const plan = await fileWorkerPrepareBackupDownloadStream(
      { dataRoot, workspaceId: input.workspaceId, backupId: input.backupId },
      input.signal
    );
    const signal = input.signal;
    let streamClosed = false;
    const closeStreamOnce = (): Promise<void> => {
      if (streamClosed) return Promise.resolve();
      streamClosed = true;
      return fileWorkerCloseBackupDownloadStream({ streamId: plan.streamId }).catch(
        () => undefined
      );
    };
    if (signal?.aborted) {
      await closeStreamOnce();
      throw new FileWorkerError('io_error', 'File operation aborted.');
    }
    const dirModeByPath = new Map(plan.orderedDirs.map((dir) => [dir.path, dir.mode]));

    const chunks = async function* (): AsyncGenerator<Buffer> {
      try {
        const emittedDirs = new Set<string>();
        for (const dir of plan.orderedDirs) {
          if (signal?.aborted) throw new Error('Workspace backup stream aborted.');
          assertWorkspaceArchiveFilePath(dir.path);
          const dirTar = `${dir.path}/`;
          if (!emittedDirs.has(dirTar)) {
            emittedDirs.add(dirTar);
            yield workspaceArchiveHeader(dirTar, 'directory', 0, dir.mode);
          }
        }
        for (let fileIndex = 0; fileIndex < plan.files.length; fileIndex += 1) {
          const entry = plan.files[fileIndex]!;
          if (signal?.aborted) throw new Error('Workspace backup stream aborted.');
          assertWorkspaceArchiveFilePath(entry.path);
          const parts = entry.path.split('/');
          for (let i = 1; i < parts.length; i += 1) {
            const dirPath = parts.slice(0, i).join('/');
            const dirTar = `${dirPath}/`;
            if (!emittedDirs.has(dirTar)) {
              emittedDirs.add(dirTar);
              yield workspaceArchiveHeader(dirTar, 'directory', 0, dirModeByPath.get(dirPath));
            }
          }
          yield workspaceArchiveHeader(entry.path, 'file', entry.bytes, entry.mode);
          let done = false;
          while (!done) {
            if (signal?.aborted) throw new Error('Workspace backup stream aborted.');
            const part = await fileWorkerReadBackupDownloadChunk(
              { streamId: plan.streamId, fileIndex, maxBytes: STREAM_CHUNK_BYTES },
              signal
            );
            if (part.chunk.byteLength > 0) {
              yield Buffer.from(part.chunk.buffer, part.chunk.byteOffset, part.chunk.byteLength);
            }
            done = part.done;
          }
          const pad = (512 - (entry.bytes % 512)) % 512;
          if (pad > 0) yield Buffer.alloc(pad);
        }
        yield Buffer.alloc(1024);
      } finally {
        await closeStreamOnce();
      }
    };

    const archive = Readable.from(chunks(), {
      objectMode: false,
      highWaterMark: STREAM_CHUNK_BYTES,
    });
    const compressed = createZstdCompress();
    const onAbort = () => {
      void closeStreamOnce();
      archive.destroy(new Error('Workspace backup stream aborted.'));
      compressed.destroy(new Error('Workspace backup stream aborted.'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    void pipeline(archive, compressed)
      .catch(() => undefined)
      .finally(() => {
        signal?.removeEventListener('abort', onAbort);
        void closeStreamOnce();
      });
    archive.once('close', () => {
      void closeStreamOnce();
    });
    compressed.once('close', () => {
      archive.destroy();
      void closeStreamOnce();
    });
    return new Response(Readable.toWeb(compressed) as ReadableStream, {
      status: 200,
      headers: {
        'content-type': 'application/octet-stream',
        'cache-control': 'no-store',
      },
    });
  } catch (error) {
    mapBackupWorkerError(error);
  }
}

/**
 * Keeps the Workspace that a restore is about to replace. The copy of a sound Workspace is a
 * backup like any other. A damaged one has no such copy: Core keeps it only as it was found, and
 * only after a person accepted exactly that damage.
 */
async function keepReplacedWorkspace(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly replaced: CoreWorkspaceRegistryRecord;
    readonly backupId: string;
    readonly request: ServerWorkspaceBackupRequestBinding;
    readonly acceptDamagedState: string | undefined;
    readonly legalHoldsReadable: boolean;
    readonly expectedWorkerLossDigest: string | null | undefined;
    readonly fileAdmission: FileStorageAdmission | undefined;
    readonly withinFreeze: WorkspaceFreeze;
    readonly signal: AbortSignal;
  }
): Promise<{ readonly manifestDigest: string; readonly failedChecks: readonly string[] }> {
  const { replaced, backupId, request, signal } = input;
  const { workspaceId } = replaced;
  let captureError: unknown;
  try {
    const { capture } = await captureWorkspaceBackupOffMain(dataRoot, {
      caller: input.caller,
      workspaceId,
      backupId,
      purpose: 'preservation',
      expectedWorkerLossDigest: input.expectedWorkerLossDigest,
      requestBinding: request,
      fileAdmission: input.fileAdmission,
      withinFreeze: input.withinFreeze,
      signal,
    });
    if (capture) return { manifestDigest: capture.manifestDigest, failedChecks: [] };
  } catch (error) {
    // A stale review cannot authorize keeping a damaged original instead.
    if (
      error instanceof OperationError &&
      error.cause instanceof FileWorkerError &&
      error.cause.code === 'restore_choice_changed'
    )
      throw error;
    captureError = error;
  }

  const place = { dataRoot, workspaceId, sourceGeneration: replaced.activeDbGeneration! };
  const damage = await fileWorkerFindWorkspaceDamage(place, signal);
  if (!damage) throw captureError;
  const { damageDigest, failedChecks } = damage;
  if (input.acceptDamagedState !== damageDigest) {
    throw new OperationError(
      'workspace_damaged',
      [
        'This Workspace is damaged.',
        'Core can replace it with the backup, and keeps the damaged state only as it was found: nobody can restore, open or download it.',
        ...collectRestoreWarnings(WORKSPACE_RECORDS, failedChecks, DATABASE_CHECK),
        ...(input.legalHoldsReadable ? [] : ['Core cannot tell whether a legal hold protects it.']),
        'To go on, repeat the restore and accept this damage.',
      ].join(' '),
      409,
      { details: { damageDigest, failedChecks }, cause: captureError }
    );
  }
  const reservation = await input.fileAdmission
    ?.forPath(workspaceBackupParentDir(dataRoot, workspaceId))
    .reserveAsync(
      {
        stagingBytes: 0n,
        extractionBytes: 0n,
        derivativeBytes: 0n,
        publicationBytes: BigInt(damage.keptBytes),
      },
      { signal }
    );
  try {
    const kept = await fileWorkerKeepWorkspaceAsFound(
      {
        ...place,
        backupId,
        capturedRevision: replaced.registryRevision,
        purpose: 'preservation',
        request,
        createdAt: new Date().toISOString(),
        damageDigest,
        failedChecks,
      },
      signal
    );
    reservation?.recordWritten(kept.bytes);
    return { manifestDigest: kept.manifestDigest, failedChecks };
  } finally {
    reservation?.release();
  }
}

/**
 * Restores an Archived Workspace into generation `n + 1` from its verified local backup
 * (`workspace.backup-restore`) using whole-root three-layout placement under
 * `workspaces/.restore/<id>/<W7-revision>/`, one uninterrupted `WorkspaceFreeze`, a fresh
 * preservation backup of predecessor `n`, off-Main staging & sanitation, and deterministic
 * pre-W1 reversal (never rolling back after W1 commits; `design-ws-restore-1222.md`).
 */
export async function restoreWorkspaceBackupOffMain(
  dataRoot: string,
  input: RestoreAdmission & {
    readonly workspaceId: string;
    readonly backupId: string;
    readonly requestId: string;
    readonly acknowledgeLostSafety: boolean;
    /** The digest of the damage that a person accepts, when the replaced Workspace is damaged. */
    readonly acceptDamagedState?: string | undefined;
    /** Canonical choice reviewed by the administrator; bound into the request hash and rechecked under exclusion. */
    readonly confirmedChoice?: WorkspaceRestoreCanonicalChoice | undefined;
    /** Optional exclusion-time recomputation supplied by the report owner to verify `confirmedChoice` under writer freeze. */
    readonly recomputeChoiceUnderExclusion?:
      | ((context: {
          readonly workspaceId: string;
          readonly backupId: string;
          readonly manifestDigest: string;
          readonly backupCreatedAt: string;
          readonly record: CoreWorkspaceRegistryRecord;
          readonly holdRecordIds: readonly string[] | null;
        }) => Promise<{
          readonly choice: WorkspaceRestoreCanonicalChoice;
          readonly liveWorkerLossDigest: string | null;
          readonly serverPolicyHeadRevisionId: string;
          readonly serverPolicyNarrowingDigest: string;
        }>)
      | undefined;
    /** When true, completed W1 replay returns proved surviving evidence without reading the source backup. */
    readonly replayWithoutSourceBackup?: boolean | undefined;
    readonly fileAdmission?: FileStorageAdmission | undefined;
    /** Live Storage Worker publisher used for unfrozen active receipt replay (never calls frozen File Worker). */
    readonly publishActiveWorkspace?: ((workspaceId: string) => Promise<void>) | undefined;
    readonly reloadRecoveredWorkspace?: ReloadRestoredWorkspace | undefined;
    readonly channelsBlocked?: (() => boolean) | undefined;
    readonly restoreBudgetMs?: number | undefined;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<WorkspaceSnapshotReport> {
  requireAdministratorCaller(input.caller);
  if (!input.acknowledgeLostSafety) {
    throw new OperationError(
      'invalid_request',
      'Workspace restore requires explicit acknowledgement of lost post-backup changes.',
      400
    );
  }
  const parsedReq = RequestIdSchema.safeParse(input.requestId);
  if (!parsedReq.success) {
    throw new OperationError('invalid_request', 'Invalid request identifier.', 400);
  }
  const requestId = parsedReq.data;
  return withWorkspacePublisherGate(dataRoot, input.workspaceId, async () => {
    try {
      if (input.caller.kind !== 'user') {
        throw new OperationError(
          'deployment_admin_required',
          'Current deployment administrator authority is required.',
          403
        );
      }
      const restoreCaller = input.caller;
      const command = {
        workspaceId: input.workspaceId,
        backupId: input.backupId,
        acknowledgeLostSafety: true,
        ...(input.acceptDamagedState ? { acceptDamagedState: input.acceptDamagedState } : {}),
        ...(input.confirmedChoice ? { confirmedChoice: input.confirmedChoice } : {}),
      } as const;
      const client = getCoreStorageClient(dataRoot);
      const core = coreTarget(dataRoot);

      const lookupAndReplayRestoreReceipt = async (
        frozen: boolean
      ): Promise<WorkspaceSnapshotReport | null> => {
        const existingReceipt = await client.read(
          core,
          workspaceStorageOperations.ops.restoreReceiptRead,
          {
            ...restorePrincipal(input),
            query: { ...command, requestId },
          }
        );
        if (existingReceipt.status === 'conflict') {
          throw new OperationError(
            'idempotency_key_conflict',
            'The requestId was already used for different command input.',
            409
          );
        }
        if (existingReceipt.status === 'match') {
          let scopeOpen = isScopeAdmitted(dataRoot, 'workspace', input.workspaceId);
          if (
            scopeOpen &&
            existingReceipt.record.lifecycleState === 'active' &&
            (frozen
              ? input.reloadRecoveredWorkspace
              : (input.publishActiveWorkspace ?? input.reloadRecoveredWorkspace))
          ) {
            try {
              if (frozen) {
                await loadConfiguration(
                  dataRoot,
                  input.workspaceId,
                  input.reloadRecoveredWorkspace
                );
              } else if (input.publishActiveWorkspace) {
                await input.publishActiveWorkspace(input.workspaceId);
              } else {
                await client.withWorkspaceFreeze(input.workspaceId, async () => {
                  await loadConfiguration(
                    dataRoot,
                    input.workspaceId,
                    input.reloadRecoveredWorkspace
                  );
                });
              }
            } catch (cause) {
              refuseScope(dataRoot, {
                scope: 'workspace',
                id: input.workspaceId,
                check: 'recovery',
                cause,
              });
              scopeOpen = false;
              if (!input.replayWithoutSourceBackup) {
                throw new OperationError(
                  'recovery_required',
                  'Workspace was restored, but runtime configuration refresh failed; scope is fenced until recovery.',
                  409,
                  { cause }
                );
              }
            }
          }
          const replayReportWithoutCapture = () =>
            WorkspaceSnapshotReportSchema.parse({
              command: 'restore',
              disposition: 'restored',
              workspaceId: input.workspaceId,
              currentRevision:
                existingReceipt.toRevision ?? existingReceipt.record.registryRevision,
              selection: { kind: 'admission', requestId },
              droppedSourceMemberIds: [],
              restrictedRecovery: false,
              nextAction: scopeOpen ? 'none' : 'inspect',
            });
          // Choice-bound callers read surviving W1/W7 evidence directly without reopening the backup
          // and return proved completed W1 replay even if post-W1 scope refresh left the scope closed
          // (so restore-report pairs the proved outcome with separately sampled current holds).
          if (input.replayWithoutSourceBackup) {
            return replayReportWithoutCapture();
          }
          if (!scopeOpen) {
            throw new OperationError(
              'recovery_required',
              'Workspace was restored, but runtime configuration refresh remains unresolved; scope is fenced until recovery.',
              409
            );
          }
          try {
            const verified = await fileWorkerVerifyWorkspaceBackup(
              {
                dataRoot,
                workspaceId: input.workspaceId,
                backupId: input.backupId,
                expectedPurposes: ['backup', 'preservation'],
              },
              input.signal
            );
            if (verified.manifestDigest !== existingReceipt.sourceManifestDigest)
              return replayReportWithoutCapture();
            return buildSnapshotReport({
              command: 'restore',
              disposition: 'restored',
              manifest: verified.manifest,
              manifestDigest: verified.manifestDigest,
              currentRevision:
                existingReceipt.toRevision ?? existingReceipt.record.registryRevision,
              interruptedTurnIds: existingReceipt.interruptedTurnIds,
              vault: existingReceipt.vault,
              knowledgeSchemaChange: existingReceipt.knowledgeSchemaChange,
              nextAction: scopeOpen ? 'none' : 'inspect',
            });
          } catch {
            return replayReportWithoutCapture();
          }
        }
        return null;
      };

      // 1. Check completed restore receipt & prior W1 effects BEFORE acquiring freeze or touching files.
      const earlyReplay = await lookupAndReplayRestoreReceipt(false);
      if (earlyReplay) {
        await recheckRestore(dataRoot, input);
        return earlyReplay;
      }

      // 2. Verify the entire source backup off-Main BEFORE freezing the Workspace or making any
      //    preservation backup (rejects incompatible-version, damaged, or non-restorable bundles
      //    without disturbing the live Workspace).
      const verified = await fileWorkerVerifyWorkspaceBackup(
        {
          dataRoot,
          workspaceId: input.workspaceId,
          backupId: input.backupId,
          expectedPurposes: ['backup', 'preservation'],
        },
        input.signal
      );

      // 3. Run preflight, W7, preservation backup, staging, whole-root swap, W1 (or deterministic
      //    three-layout reversal + W2) inside ONE uninterrupted Workspace freeze.
      const report = await client.withWorkspaceFreeze(
        input.workspaceId,
        async (freeze) => {
          const racedReplay = await lookupAndReplayRestoreReceipt(true);
          if (racedReplay) return racedReplay;

          // Read-only preflight under freeze: checks Archived + delete_after=0 + reads predecessor holds/members/invitations.
          const preflight = await client.read(
            core,
            workspaceStorageOperations.ops.restorePreflightRead,
            {
              ...restorePrincipal(input),
              preflight: { dataRoot, workspaceId: input.workspaceId },
            }
          );
          if (preflight.holdRecordIds?.length) {
            throw new OperationError(
              'workspace_deletion_blocked',
              'Workspace restore is blocked by active legal holds.',
              409,
              { details: { holdRecordIds: preflight.holdRecordIds } }
            );
          }
          let expectedWorkerLossDigest: string | null | undefined;
          let expectedServerPolicyHeadRevisionId: string | undefined;
          let expectedServerPolicyNarrowingDigest: string | undefined;
          if (input.confirmedChoice) {
            const c = input.confirmedChoice;
            if (
              c.workspaceId !== input.workspaceId ||
              c.backupId !== input.backupId ||
              c.sourceManifestDigest !== verified.manifestDigest ||
              c.backupCapturedAt !== verified.manifest.createdAt ||
              c.targetGeneration !== preflight.record.activeDbGeneration ||
              c.targetRegistryRevision !== preflight.record.registryRevision
            ) {
              throw new OperationError(
                'conflict',
                'The Workspace or backup changed after the restore choice was reviewed. Review the updated comparison before continuing.',
                409,
                { details: { reason: 'restore_choice_changed' } }
              );
            }
            if (input.recomputeChoiceUnderExclusion) {
              const recomputed = await input.recomputeChoiceUnderExclusion({
                workspaceId: input.workspaceId,
                backupId: input.backupId,
                manifestDigest: verified.manifestDigest,
                backupCreatedAt: verified.manifest.createdAt,
                record: preflight.record,
                holdRecordIds: preflight.holdRecordIds,
              });
              if (sha256CanonicalJson(recomputed.choice) !== sha256CanonicalJson(c)) {
                throw new OperationError(
                  'conflict',
                  'The Workspace state, access, or unknowns changed after the restore choice was reviewed. Review the updated comparison before continuing.',
                  409,
                  { details: { reason: 'restore_choice_changed' } }
                );
              }
              expectedWorkerLossDigest = recomputed.liveWorkerLossDigest;
              expectedServerPolicyHeadRevisionId = recomputed.serverPolicyHeadRevisionId;
              expectedServerPolicyNarrowingDigest = recomputed.serverPolicyNarrowingDigest;
            }
          }

          const preservationBackupId = allocateEntityId('wsbak');
          const restoreOriginalKey = workspaceRestoreW7OriginalKey(
            input.workspaceId,
            restoreCaller.userId,
            requestId
          );

          const budget = restoreBudget(input.restoreBudgetMs, input.signal);
          let w7Dispatched = false;
          let w7Revision: number | null = null;

          let committedW1: {
            readonly committedW7Rev: number;
            readonly currentRevision: number;
            readonly interruptedTurnIds: readonly string[];
            readonly vault?: WorkspaceRestoreVault | undefined;
            readonly knowledgeSchemaChange?: WorkspaceRestoreKnowledgeSchemaChange | undefined;
          };
          try {
            await recheckRestore(dataRoot, input);
            // The replaced Workspace is kept before anything about it changes.
            const { manifestDigest: preservationManifestDigest, failedChecks } =
              await keepReplacedWorkspace(dataRoot, {
                caller: CORE_CALLER,
                replaced: preflight.record,
                backupId: preservationBackupId,
                request: {
                  command: 'workspace.backup-restore',
                  requestId,
                  actorId: restoreCaller.userId,
                  inputHash: sha256CanonicalJson(command),
                },
                acceptDamagedState: input.acceptDamagedState,
                legalHoldsReadable: preflight.holdRecordIds !== null,
                expectedWorkerLossDigest,
                fileAdmission: input.fileAdmission,
                withinFreeze: freeze,
                signal: budget.signal(),
              });
            let startServerPolicyHeadId = expectedServerPolicyHeadRevisionId;
            let startServerPolicyNarrowingDigest = expectedServerPolicyNarrowingDigest;
            if (!startServerPolicyHeadId || !startServerPolicyNarrowingDigest) {
              const policyAtStart = await admittedServerPolicyWithHead(dataRoot, budget.signal());
              if (
                !policyAtStart.headRevisionId ||
                !policyAtStart.document ||
                'unreadable' in policyAtStart.document
              ) {
                throw new OperationError(
                  'conflict',
                  'Current Server Policy revision head could not be verified before restore.',
                  409,
                  { details: { reason: 'restore_choice_changed' } }
                );
              }
              const lostPolicyHistory =
                failedChecks.includes(DATABASE_CHECK) || failedChecks.includes(decisions.name);
              const lostGatewayHistory =
                failedChecks.includes(DATABASE_CHECK) ||
                failedChecks.includes(gatewayCopy[0]!.name);
              const loss: PolicyRestoreLoss = {
                finite: lostPolicyHistory
                  ? [{ kind: 'workspace', workspaceId: input.workspaceId }]
                  : [],
                writes: lostGatewayHistory ? [{ workspaceId: input.workspaceId }] : [],
              };
              const plan: PolicyRestorePlan =
                lostPolicyHistory || lostGatewayHistory
                  ? planPolicyRestoreNarrowing(policyAtStart.document, loss, input.workspaceId)
                  : { removed: [], blocked: [] };
              if (plan.blocked.length > 0) {
                throw new OperationError(
                  'conflict',
                  `Server Policy rules affecting this Workspace also cover another Workspace or the Server and cannot be narrowed by a single-Workspace restore (${plan.blocked.map((s) => s.id).join(', ')}).`,
                  409,
                  { details: { reason: 'policy_narrowing_blocked' } }
                );
              }
              startServerPolicyHeadId = policyAtStart.headRevisionId;
              startServerPolicyNarrowingDigest = workspaceRestoreServerPolicyNarrowingDigest(
                loss,
                plan
              );
            }
            budget.check();
            // Transition W7: Archived -> Restoring (retaining predecessor generation n).
            // Inside try/catch so a lost W7 reply triggers ordered Core inspection + live reversal.
            await input.recheck();
            budget.check();
            w7Dispatched = true;
            const restoring = await client.write(
              core,
              workspaceStorageOperations.ops.restoreStartCommit,
              {
                ...restorePrincipal(input),
                start: {
                  ...command,
                  dataRoot,
                  expectedRegistryRevision: preflight.record.registryRevision,
                  requestId,
                  sourceManifestDigest: verified.manifestDigest,
                  preservationBackupId,
                  preservationManifestDigest,
                  expectedServerPolicyHeadRevisionId: startServerPolicyHeadId,
                  serverPolicyNarrowingDigest: startServerPolicyNarrowingDigest,
                },
              }
            );
            const { registryRevision } = restoring.value;
            w7Revision = registryRevision;
            const placed = await placeRestore(dataRoot, {
              ...restorePrincipal(input),
              recheck: input.recheck,
              command,
              requestId,
              replaced: restoring.value,
              verified,
              preservationBackupId,
              preservationManifestDigest,
              failedChecks,
              channelsBlocked: input.channelsBlocked,
              fileAdmission: input.fileAdmission,
              budget,
            });
            committedW1 = { committedW7Rev: registryRevision, ...placed };
          } catch (error) {
            // Ordered Core readback behind the storage worker inside the SAME freeze for BOTH
            // uncertain W7 and uncertain W1 replies (review2-n1-b3b95754f A2).
            if (w7Dispatched) {
              const inspection = await client
                .read(core, workspaceStorageOperations.ops.restoreOriginalLookup, {
                  caller: CORE_CALLER,
                  query: {
                    workspaceId: input.workspaceId,
                    ...(w7Revision !== null ? { w7Revision } : {}),
                    restoreOriginalKey,
                    actorUserId: restoreCaller.userId,
                  },
                })
                .catch(() => null);
              // Preserve uncertainty when ordered inspection itself cannot decide.
              if (!inspection) {
                await notifyVaultEnding(dataRoot, {
                  kind: 'workspace-closed',
                  workspaceId: input.workspaceId,
                  reason: 'restored',
                  outcome: 'unknown',
                });
                throw error;
              }
              // NEVER roll back if W1 committed (including on lost W1 reply)!
              if (inspection.w1) {
                committedW1 = {
                  committedW7Rev:
                    w7Revision ?? inspection.w7?.toRevision ?? inspection.w1.toRevision - 1,
                  currentRevision: inspection.record?.registryRevision ?? inspection.w1.toRevision,
                  interruptedTurnIds: inspection.w1.interruptedTurnIds,
                  vault: inspection.w1.vault,
                  knowledgeSchemaChange: inspection.w1.knowledgeSchemaChange,
                };
              } else {
                // If our exact W7 committed and is still current in Core, reverse it LIVE under this freeze!
                if (
                  inspection.w7 &&
                  inspection.w7.originalKey === restoreOriginalKey &&
                  inspection.record?.lifecycleState === 'restoring' &&
                  inspection.record.registryRevision === inspection.w7.toRevision
                ) {
                  await reverseRestore(dataRoot, {
                    caller: CORE_CALLER,
                    workspaceId: input.workspaceId,
                    w7Revision: inspection.w7.toRevision,
                    predecessorGeneration: inspection.w7.fromGeneration,
                    reloadRecoveredWorkspace: input.reloadRecoveredWorkspace,
                  }).catch(() => undefined);
                }
                // If inspection.w7 is null, W7 never committed -> nothing to reverse.
                throw error;
              }
            } else {
              throw error;
            }
          }

          // Separate W1 commit resolution from post-W1 refresh (review2-n1-5f8803c28 A1):
          // once W1 is committed, open the restored Workspace ONCE and preserve recovery_required + scope fence on failure.
          await openRestored(dataRoot, {
            workspaceId: input.workspaceId,
            w7Revision: committedW1.committedW7Rev,
            reloadRecoveredWorkspace: input.reloadRecoveredWorkspace,
          });
          await notifyVaultEnding(dataRoot, {
            kind: 'workspace-closed',
            workspaceId: input.workspaceId,
            reason: 'restored',
            outcome: 'stored',
          });
          return buildSnapshotReport({
            command: 'restore',
            disposition: 'restored',
            manifest: verified.manifest,
            manifestDigest: verified.manifestDigest,
            currentRevision: committedW1.currentRevision,
            interruptedTurnIds: committedW1.interruptedTurnIds,
            vault: committedW1.vault,
            knowledgeSchemaChange: committedW1.knowledgeSchemaChange,
          });
        },
        { ...(input.signal ? { signal: input.signal } : {}), tolerateCorruptCold: true }
      );
      await recheckRestore(dataRoot, input);
      return report;
    } catch (error) {
      mapBackupWorkerError(error);
    }
  });
}
