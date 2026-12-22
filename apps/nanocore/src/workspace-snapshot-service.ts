import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createZstdCompress } from 'node:zlib';
import { allocateEntityId, compareCodeUnits, RequestIdSchema } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import {
  type WorkspaceSnapshotReport,
  WorkspaceSnapshotReportSchema,
} from '@openkit/protocol/retained';
import { invalidateWorkspaceMembershipSnapshot } from './auth/identity-port.js';
import { refuseScope } from './bootstrap/readiness.js';
import { OperationError } from './operation-error.js';
import {
  FileAdmissionError,
  type FileStorageAdmission,
} from './storage/artifacts/file-admission.js';
import { getCoreStorageClient, type WorkspaceFreeze } from './storage/core-write-entry.js';
import {
  FileWorkerError,
  fileWorkerCaptureWorkspaceBackup,
  fileWorkerEstimateWorkspaceBackup,
  fileWorkerInspectAndReverseWorkspaceRestore,
  fileWorkerReadWorkspaceConfigFiles,
  fileWorkerRetireWorkspaceRestoreSlot,
  fileWorkerStageWorkspaceRestoreTree,
  fileWorkerSwapWorkspaceRestoreRoots,
  fileWorkerVerifyPlacedWorkspaceRestore,
  fileWorkerVerifyWorkspaceBackup,
} from './storage/file-worker-client.js';
import type { RawWorkspaceConfigFiles } from './storage/file-worker-protocol.js';
import { resolveDataRootPath, workspaceRestoreSlotDir } from './storage/fs-layout.js';
import { PORTABLE_WORKSPACE_DB_RELATIVE_PATH } from './storage/migrate.js';
import { CORE_CALLER, type StorageCaller } from './storage/storage-caller.js';
import {
  assertWorkspaceArchiveFilePath,
  workspaceArchiveHeader,
} from './storage/workspace-archive.js';
import {
  type ServerWorkspaceBackupManifest,
  type ServerWorkspaceBackupPurpose,
  type ServerWorkspaceBackupRequestBinding,
  WORKSPACE_BACKUP_MANIFEST_FILE,
  WORKSPACE_BACKUP_SEAL_FILE,
} from './storage/workspace-backup-bundle.js';
import { coreTarget } from './storage/workspace-target.js';
import {
  readCoreWorkspaceRegistryOffMain,
  workspaceRestoreW7OriginalKey,
  workspaceStorageOperations,
} from './storage-operations/workspace.js';
import { throwWorkspaceError, withWorkspaceMembershipGate } from './workspace-provisioning.js';

const STREAM_CHUNK_BYTES = 65_536;
const DEFAULT_WORKSPACE_RESTORE_BUDGET_MS = 120_000;

const dataRootPublisherGates = new Map<string, Promise<void>>();

/**
 * Serializes Data Root hot backups against Workspace backup/restore/lifecycle publishers so
 * `backup.create` (RG-TA-10) observes a clean quiescent filesystem & database boundary.
 */
export async function pauseDataRootWorkspacePublishers(dataRoot: string): Promise<() => void> {
  const key = resolveDataRootPath(dataRoot);
  const previous = dataRootPublisherGates.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = previous.then(() => current);
  dataRootPublisherGates.set(key, chained);
  await previous;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    release();
    if (dataRootPublisherGates.get(key) === chained) {
      dataRootPublisherGates.delete(key);
    }
  };
}

/** Runs one Workspace backup/restore publisher while participating in the Data Root pause gate. */
export async function withWorkspacePublisherGate<T>(
  dataRoot: string,
  workspaceId: string,
  fn: () => Promise<T>
): Promise<T> {
  const releaseGlobal = await pauseDataRootWorkspacePublishers(dataRoot);
  try {
    return await withWorkspaceMembershipGate(dataRoot, workspaceId, fn);
  } finally {
    releaseGlobal();
  }
}

function requireAdministratorCaller(caller: StorageCaller): void {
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

export function workspaceBackupBundleDir(
  dataRoot: string,
  workspaceId: string,
  backupId: string
): string {
  return join(workspaceBackupParentDir(dataRoot, workspaceId), backupId);
}

function mapBackupWorkerError(error: unknown): never {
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
  throwWorkspaceError(error);
}

function buildSnapshotReport(input: {
  readonly command: WorkspaceSnapshotReport['command'];
  readonly disposition: WorkspaceSnapshotReport['disposition'];
  readonly manifest: ServerWorkspaceBackupManifest;
  readonly manifestDigest: string;
  readonly currentRevision?: number | undefined;
  readonly interruptedTurnIds?: readonly string[] | undefined;
}): WorkspaceSnapshotReport {
  const totalBytes = input.manifest.inventory.reduce((sum, entry) => sum + entry.bytes, 0);
  const topRoots = new Set<string>(['db']);
  for (const entry of input.manifest.inventory) {
    const first = entry.path.split('/')[0];
    if (first) topRoots.add(first);
  }
  for (const dir of input.manifest.directories) {
    const first = dir.path.split('/')[0];
    if (first) topRoots.add(first);
  }
  const omittedProjections = input.manifest.omissions
    .filter((entry) => entry.what.startsWith('projection:'))
    .map((entry) => entry.what.slice('projection:'.length));
  const omittedVolumes = input.manifest.omissions
    .filter((entry) => entry.what.startsWith('worker-volume:'))
    .map((entry) => entry.what.slice('worker-volume:'.length));
  const externalDependencies: Array<{
    readonly kind: 'vault' | 'worker-volume';
    readonly reference: string;
    readonly availability: 'omitted';
  }> = [];
  for (const omission of input.manifest.omissions) {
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
    workspaceId: input.manifest.workspaceId,
    ...(input.currentRevision !== undefined ? { currentRevision: input.currentRevision } : {}),
    capture: {
      workspaceId: input.manifest.workspaceId,
      backupId: input.manifest.backupId,
      sourceDeploymentId: input.manifest.sourceDeploymentId,
      knowledgeBaseIds: [...(input.manifest.knowledgeBaseIds ?? [])],
      capturedRevision: input.manifest.capturedRevision,
      manifestDigest: input.manifestDigest,
      fileCount: input.manifest.inventory.length,
      totalBytes,
      coverage: {
        includedAuthorities: ['workspace-db', 'workspace-files'],
        snapshotRoots: [...topRoots].sort(),
        omittedProjections,
        omittedVolumes,
        externalDependencies,
      },
      source: { kind: 'live-workspace' },
      interruptedTurnIds: [...(input.interruptedTurnIds ?? [])],
      unknownEffectTurnIds: [],
    },
    droppedSourceMemberIds: [],
    restrictedRecovery: false,
    nextAction: 'none',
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
    readonly requestBinding?: ServerWorkspaceBackupRequestBinding | null | undefined;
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

/** Streams a verified sealed Workspace backup bundle incrementally as Zstd tar (`workspace.backup-download`). */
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
    const verified = await fileWorkerVerifyWorkspaceBackup(
      { dataRoot, workspaceId: input.workspaceId, backupId: input.backupId },
      input.signal
    );
    const { bundleDir, manifest } = verified;
    const signal = input.signal;
    const filesToStream: ReadonlyArray<{
      readonly path: string;
      readonly bytes: number;
      readonly mode: number;
      readonly sha256: string;
    }> = [
      {
        path: WORKSPACE_BACKUP_MANIFEST_FILE,
        bytes: verified.manifestByteLength,
        mode: 0o600,
        sha256: verified.manifestSha256,
      },
      {
        path: WORKSPACE_BACKUP_SEAL_FILE,
        bytes: verified.sealByteLength,
        mode: 0o600,
        sha256: verified.sealSha256,
      },
      ...manifest.inventory.map((entry) => ({
        path: entry.path,
        bytes: entry.bytes,
        mode: entry.mode,
        sha256: entry.sha256,
      })),
    ];

    const dirModeByPath = new Map(manifest.directories.map((dir) => [dir.path, dir.mode]));
    const orderedDirs = [...manifest.directories].sort(
      (a, b) =>
        a.path.split('/').length - b.path.split('/').length || compareCodeUnits(a.path, b.path)
    );

    const chunks = async function* (): AsyncGenerator<Buffer> {
      const emittedDirs = new Set<string>();
      for (const dir of orderedDirs) {
        if (signal?.aborted) throw new Error('Workspace backup stream aborted.');
        assertWorkspaceArchiveFilePath(dir.path);
        const dirTar = `${dir.path}/`;
        if (!emittedDirs.has(dirTar)) {
          emittedDirs.add(dirTar);
          yield workspaceArchiveHeader(dirTar, 'directory', 0, dir.mode);
        }
      }
      for (const entry of filesToStream) {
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
        const fullPath = join(bundleDir, ...parts);
        const handle = await open(
          fullPath,
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
        );
        try {
          const before = await handle.stat({ bigint: true });
          if (!before.isFile() || before.nlink !== 1n || before.size !== BigInt(entry.bytes)) {
            throw new Error(`Workspace backup member changed before stream: ${entry.path}`);
          }
          const memberHash = createHash('sha256');
          yield workspaceArchiveHeader(entry.path, 'file', entry.bytes, entry.mode);
          let remaining = entry.bytes;
          let readTotal = 0;
          while (remaining > 0) {
            if (signal?.aborted) throw new Error('Workspace backup stream aborted.');
            const chunkBuf = Buffer.allocUnsafe(Math.min(STREAM_CHUNK_BYTES, remaining));
            const { bytesRead } = await handle.read(chunkBuf, 0, chunkBuf.byteLength, null);
            if (bytesRead === 0) break;
            const slice =
              bytesRead === chunkBuf.byteLength ? chunkBuf : chunkBuf.subarray(0, bytesRead);
            memberHash.update(slice);
            readTotal += bytesRead;
            remaining -= bytesRead;
            yield slice;
          }
          const after = await handle.stat({ bigint: true });
          if (
            readTotal !== entry.bytes ||
            before.dev !== after.dev ||
            before.ino !== after.ino ||
            before.mtimeNs !== after.mtimeNs ||
            before.ctimeNs !== after.ctimeNs ||
            before.size !== after.size ||
            after.nlink !== 1n ||
            `sha256:${memberHash.digest('hex')}` !== entry.sha256
          ) {
            throw new Error(`Workspace backup member changed during stream: ${entry.path}`);
          }
          const pad = (512 - (entry.bytes % 512)) % 512;
          if (pad > 0) yield Buffer.alloc(pad);
        } finally {
          await handle.close();
        }
      }
      yield Buffer.alloc(1024);
    };

    const archive = Readable.from(chunks(), {
      objectMode: false,
      highWaterMark: STREAM_CHUNK_BYTES,
    });
    const compressed = createZstdCompress();
    const onAbort = () => {
      archive.destroy(new Error('Workspace backup stream aborted.'));
      compressed.destroy(new Error('Workspace backup stream aborted.'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    void pipeline(archive, compressed)
      .catch(() => undefined)
      .finally(() => {
        signal?.removeEventListener('abort', onAbort);
      });
    compressed.once('close', () => {
      archive.destroy();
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
 * Restores an Archived Workspace into generation `n + 1` from its verified local backup
 * (`workspace.backup-restore`) using whole-root three-layout placement under
 * `workspaces/.restore/<id>/<W7-revision>/`, one uninterrupted `WorkspaceFreeze`, a fresh
 * preservation backup of predecessor `n`, off-Main staging & sanitation, and deterministic
 * pre-W1 reversal (never rolling back after W1 commits; `design-ws-restore-1222.md`).
 */
export async function restoreWorkspaceBackupOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly workspaceId: string;
    readonly backupId: string;
    readonly requestId: string;
    readonly acknowledgeLostSafety: boolean;
    readonly fileAdmission?: FileStorageAdmission | undefined;
    readonly reloadRecoveredWorkspace?:
      | ((workspaceId: string, configFiles: RawWorkspaceConfigFiles) => void | Promise<void>)
      | undefined;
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
      const client = getCoreStorageClient(dataRoot);
      const core = coreTarget(dataRoot);

      const lookupAndReplayRestoreReceipt = async (): Promise<WorkspaceSnapshotReport | null> => {
        const existingReceipt = await client.read(
          core,
          workspaceStorageOperations.ops.restoreReceiptRead,
          {
            caller: restoreCaller,
            query: {
              workspaceId: input.workspaceId,
              backupId: input.backupId,
              requestId,
              acknowledgeLostSafety: true,
            },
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
          const verified = await fileWorkerVerifyWorkspaceBackup(
            {
              dataRoot,
              workspaceId: input.workspaceId,
              backupId: input.backupId,
              expectedPurposes: ['backup', 'preservation'],
            },
            input.signal
          );
          return buildSnapshotReport({
            command: 'restore',
            disposition: 'restored',
            manifest: verified.manifest,
            manifestDigest: verified.manifestDigest,
            currentRevision: existingReceipt.record.registryRevision,
            interruptedTurnIds: existingReceipt.interruptedTurnIds,
          });
        }
        return null;
      };

      // 1. Check completed restore receipt & prior W1 effects BEFORE acquiring freeze or touching files.
      const earlyReplay = await lookupAndReplayRestoreReceipt();
      if (earlyReplay) return earlyReplay;

      // 2. Run preflight, W7, preservation backup, staging, whole-root swap, W1 (or deterministic
      //    three-layout reversal + W2) inside ONE uninterrupted Workspace freeze.
      const report = await client.withWorkspaceFreeze(
        input.workspaceId,
        async (freeze) => {
          const racedReplay = await lookupAndReplayRestoreReceipt();
          if (racedReplay) return racedReplay;

          // Read-only preflight under freeze: checks Archived + delete_after=0 + reads predecessor holds/members/invitations.
          const preflight = await client.read(
            core,
            workspaceStorageOperations.ops.restorePreflightRead,
            {
              caller: restoreCaller,
              preflight: { dataRoot, workspaceId: input.workspaceId },
            }
          );
          if (preflight.holdRecordIds.length > 0) {
            throw new OperationError(
              'workspace_deletion_blocked',
              'Workspace restore is blocked by active legal holds.',
              409,
              { details: { holdRecordIds: preflight.holdRecordIds } }
            );
          }

          // Verify the entire source backup off-Main BEFORE entering W7 (rejecting MOVE/final bundles).
          const verified = await fileWorkerVerifyWorkspaceBackup(
            {
              dataRoot,
              workspaceId: input.workspaceId,
              backupId: input.backupId,
              expectedPurposes: ['backup', 'preservation'],
            },
            input.signal
          );

          const preservationBackupId = allocateEntityId('wsbak');
          const restoreInputHash = sha256CanonicalJson({
            workspaceId: input.workspaceId,
            backupId: input.backupId,
            acknowledgeLostSafety: true,
          });
          const restoreOriginalKey = workspaceRestoreW7OriginalKey(
            input.workspaceId,
            restoreCaller.userId,
            requestId
          );

          // Enforce one monotonic elapsed budget from W7 through W1 (review2-n1-b3b95754f A2).
          const budgetMs = input.restoreBudgetMs ?? DEFAULT_WORKSPACE_RESTORE_BUDGET_MS;
          const restoreDeadlineMonoMs = performance.now() + budgetMs;
          const assertBudgetRemaining = (): number => {
            const remaining = Math.floor(restoreDeadlineMonoMs - performance.now());
            if (remaining <= 0) {
              throw new OperationError(
                'recovery_required',
                'Workspace restore exceeded its monotonic budget before W1 commit.',
                409
              );
            }
            return remaining;
          };
          const budgetedSignal = (): AbortSignal => {
            const remaining = assertBudgetRemaining();
            const timeoutSignal = AbortSignal.timeout(remaining);
            return input.signal ? AbortSignal.any([input.signal, timeoutSignal]) : timeoutSignal;
          };

          let w7Dispatched = false;
          let w7Revision: number | null = null;
          let previousGeneration: number | null = preflight.record.activeDbGeneration;
          let w1Dispatched = false;
          let stagedInterruptedTurnIds: readonly string[] = [];

          const finishCommittedW1 = async (
            committedW7Rev: number,
            committedPrevGen: number,
            currentRevision: number,
            interruptedTurnIds: readonly string[]
          ): Promise<WorkspaceSnapshotReport> => {
            // Retire ONLY P after W1 commits; a retirement failure NEVER reverses W1 (boot finishes P).
            await fileWorkerRetireWorkspaceRestoreSlot({
              dataRoot,
              workspaceId: input.workspaceId,
              w7Revision: committedW7Rev,
              victim: 'predecessor',
              expectedGeneration: committedPrevGen,
            }).catch(() => undefined);
            invalidateWorkspaceMembershipSnapshot(dataRoot, input.workspaceId);
            // Load restored Workspace config & catalog strictly off-Main (review2-n1-b3b95754f A1).
            // Never swallow a post-W1 reload failure: keep committed W1, fence ONLY this Workspace,
            // and return an explicit recovery outcome so stale in-memory config cannot stay in service.
            try {
              const configFiles = await fileWorkerReadWorkspaceConfigFiles({
                dataRoot,
                workspaceId: input.workspaceId,
              });
              if (input.reloadRecoveredWorkspace) {
                await input.reloadRecoveredWorkspace(input.workspaceId, configFiles);
              }
            } catch (reloadError) {
              refuseScope(dataRoot, {
                scope: 'workspace',
                id: input.workspaceId,
                check: 'recovery',
                cause: reloadError,
              });
              throw new OperationError(
                'recovery_required',
                'Workspace restored, but runtime configuration refresh failed; scope is fenced until recovery.',
                409,
                { cause: reloadError }
              );
            }
            return buildSnapshotReport({
              command: 'restore',
              disposition: 'restored',
              manifest: verified.manifest,
              manifestDigest: verified.manifestDigest,
              currentRevision,
              interruptedTurnIds,
            });
          };

          const reverseUncommittedW7 = async (
            targetW7Rev: number,
            targetPrevGen: number
          ): Promise<void> => {
            const targetNextGen = targetPrevGen + 1;
            await fileWorkerInspectAndReverseWorkspaceRestore({
              dataRoot,
              workspaceId: input.workspaceId,
              w7Revision: targetW7Rev,
              predecessorGeneration: targetPrevGen,
              candidateGeneration: targetNextGen,
            });
            await client.write(core, workspaceStorageOperations.ops.lifecycleAbortCreate, {
              caller: CORE_CALLER,
              abort: {
                dataRoot,
                workspaceId: input.workspaceId,
                expectedRegistryRevision: targetW7Rev,
              },
            });
            // Retire ONLY private candidate S AFTER W2 commits.
            await fileWorkerRetireWorkspaceRestoreSlot({
              dataRoot,
              workspaceId: input.workspaceId,
              w7Revision: targetW7Rev,
              victim: 'candidate',
              expectedGeneration: targetNextGen,
            }).catch(() => undefined);
            invalidateWorkspaceMembershipSnapshot(dataRoot, input.workspaceId);
          };

          try {
            assertBudgetRemaining();
            // Transition W7: Archived -> Restoring (retaining predecessor generation n).
            // Inside try/catch so a lost W7 reply triggers ordered Core inspection + live reversal.
            w7Dispatched = true;
            const restoring = await client.write(
              core,
              workspaceStorageOperations.ops.restoreStartCommit,
              {
                caller: restoreCaller,
                start: {
                  dataRoot,
                  workspaceId: input.workspaceId,
                  expectedRegistryRevision: preflight.record.registryRevision,
                  requestId,
                  sourceBackupId: input.backupId,
                  sourceManifestDigest: verified.manifestDigest,
                  preservationBackupId,
                },
              }
            );
            const restoringRecord = restoring.value;
            previousGeneration = restoringRecord.activeDbGeneration;
            if (previousGeneration === null) {
              throw new OperationError(
                'recovery_required',
                'Archived Workspace has no predecessor generation.',
                500
              );
            }
            w7Revision = restoringRecord.registryRevision;
            const nextGeneration = previousGeneration + 1;

            // Step A: Capture a fresh verified preservation backup of predecessor n BEFORE moving L.
            const preservation = await captureWorkspaceBackupOffMain(dataRoot, {
              caller: CORE_CALLER,
              workspaceId: input.workspaceId,
              backupId: preservationBackupId,
              purpose: 'preservation',
              requestBinding: {
                command: 'workspace.backup-restore',
                requestId,
                actorId: restoreCaller.userId,
                inputHash: restoreInputHash,
              },
              fileAdmission: input.fileAdmission,
              withinFreeze: freeze,
              signal: budgetedSignal(),
            });
            const preservationManifestDigest = preservation.capture?.manifestDigest;
            if (!preservationManifestDigest) {
              throw new OperationError(
                'recovery_required',
                'Preservation backup did not return a verified manifest digest.',
                500
              );
            }

            // Step B + C: Reserve destination capacity covering ALL files INCLUDING portable DB copy
            // and keep reservation held through actual DB placement & sanitation (review2-n1-b3b95754f B1).
            assertBudgetRemaining();
            const slotDir = workspaceRestoreSlotDir(dataRoot, input.workspaceId, w7Revision);
            const dbReserveSlack = Math.max(4 * 1024 * 1024, verified.totalBytes);
            const reservation = input.fileAdmission
              ? await input.fileAdmission.forPath(slotDir).reserveAsync(
                  {
                    stagingBytes: BigInt(verified.totalBytes),
                    extractionBytes: 0n,
                    derivativeBytes: 0n,
                    publicationBytes: BigInt(verified.totalBytes + dbReserveSlack),
                  },
                  { signal: budgetedSignal() }
                )
              : null;
            let stagedTree: Awaited<ReturnType<typeof fileWorkerStageWorkspaceRestoreTree>>;
            try {
              stagedTree = await fileWorkerStageWorkspaceRestoreTree(
                {
                  dataRoot,
                  workspaceId: input.workspaceId,
                  backupId: input.backupId,
                  w7Revision,
                  nextGeneration,
                  expectedPurposes: ['backup', 'preservation'],
                  ...(reservation ? { maxAllowedBytes: verified.totalBytes + dbReserveSlack } : {}),
                },
                budgetedSignal()
              );
              reservation?.recordWritten(stagedTree.totalBytes);

              // Step C: Sanitize the file-worker pre-copied candidate DB using ONLY S/content (no bulk copy on storage worker).
              assertBudgetRemaining();
              const stagedDb = await client.write(
                core,
                workspaceStorageOperations.ops.backupSnapshotWorkerStage,
                {
                  caller: CORE_CALLER,
                  task: {
                    kind: 'stage-restore',
                    actorUserId: restoreCaller.userId,
                    sourcePortablePath: join(
                      verified.bundleDir,
                      PORTABLE_WORKSPACE_DB_RELATIVE_PATH
                    ),
                    targetGenPath: stagedTree.targetGenPath,
                    stageDir: stagedTree.stageDir,
                    workspaceId: input.workspaceId,
                    currentMembers: preflight.currentMembers,
                    currentInvitations: preflight.currentInvitations,
                    pauseAutomations: true,
                    preCopiedUnfinished: true,
                  },
                }
              );
              stagedInterruptedTurnIds = [...(stagedDb.value.interruptedTurnIds ?? [])];
            } finally {
              reservation?.release();
            }

            // Pre-validate candidate Workspace configuration & catalog off-Main BEFORE touching live L (A1).
            await fileWorkerReadWorkspaceConfigFiles(
              {
                dataRoot,
                workspaceId: input.workspaceId,
                rootDir: stagedTree.stageDir,
              },
              budgetedSignal()
            );

            // Step D: Atomic whole-root swap off-Main (L -> P, sync both; S -> L, sync both).
            assertBudgetRemaining();
            await fileWorkerSwapWorkspaceRestoreRoots(
              {
                dataRoot,
                workspaceId: input.workspaceId,
                w7Revision,
                previousGeneration,
                nextGeneration,
              },
              budgetedSignal()
            );

            // Step D2: Verify complete placed inventory & reference closure at L off-Main before W1 (A3).
            const placedProof = await fileWorkerVerifyPlacedWorkspaceRestore(
              {
                dataRoot,
                workspaceId: input.workspaceId,
                backupId: input.backupId,
                nextGeneration,
                expectedManifestDigest: verified.manifestDigest,
                expectedPurposes: ['backup', 'preservation'],
              },
              budgetedSignal()
            );

            // Step E: Enforce remaining monotonic budget immediately before publishing W1 atomically.
            assertBudgetRemaining();
            w1Dispatched = true;
            const activated = await client.write(
              core,
              workspaceStorageOperations.ops.restoreActivateCommit,
              {
                caller: restoreCaller,
                activate: {
                  dataRoot,
                  workspaceId: input.workspaceId,
                  backupId: input.backupId,
                  sourceManifestDigest: verified.manifestDigest,
                  preservationBackupId,
                  preservationManifestDigest,
                  restoreOriginalKey,
                  placedInventoryDigest: placedProof.placedInventoryDigest,
                  acknowledgeLostSafety: true,
                  generation: nextGeneration,
                  expectedRegistryRevision: w7Revision,
                  requestId,
                  interruptedTurnIds: [...stagedInterruptedTurnIds],
                },
              }
            );
            return await finishCommittedW1(
              w7Revision,
              previousGeneration,
              activated.value.registryRevision,
              stagedInterruptedTurnIds
            );
          } catch (error) {
            // Ordered Core readback behind the storage worker inside the SAME freeze for BOTH
            // uncertain W7 and uncertain W1 replies (review2-n1-b3b95754f A2).
            if (w1Dispatched || w7Dispatched) {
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
                throw error;
              }
              // NEVER roll back if W1 committed (including on lost W1 reply)!
              if (inspection.w1) {
                const committedW7Rev =
                  w7Revision ?? inspection.w7?.toRevision ?? inspection.w1.toRevision - 1;
                const committedPrevGen = previousGeneration ?? inspection.w1.fromGeneration;
                return await finishCommittedW1(
                  committedW7Rev,
                  committedPrevGen,
                  inspection.record?.registryRevision ?? inspection.w1.toRevision,
                  inspection.w1.interruptedTurnIds
                );
              }
              // If our exact W7 committed and is still current in Core, reverse it LIVE under this freeze!
              if (
                inspection.w7 &&
                inspection.w7.originalKey === restoreOriginalKey &&
                inspection.record?.lifecycleState === 'restoring' &&
                inspection.record.registryRevision === inspection.w7.toRevision
              ) {
                await reverseUncommittedW7(
                  inspection.w7.toRevision,
                  inspection.w7.fromGeneration
                ).catch(() => undefined);
              }
              // If inspection.w7 is null, W7 never committed -> nothing to reverse.
            }
            throw error;
          }
        },
        { ...(input.signal ? { signal: input.signal } : {}) }
      );
      return report;
    } catch (error) {
      mapBackupWorkerError(error);
    }
  });
}
