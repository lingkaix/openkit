import { constants, existsSync } from 'node:fs';
import { chmod, copyFile, mkdir, open, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createZstdCompress } from 'node:zlib';
import { RequestIdSchema } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import {
  type WorkspaceSnapshotReport,
  WorkspaceSnapshotReportSchema,
} from '@openkit/protocol/retained';
import { syncCanonicalDirectory, syncCanonicalTree } from '@openkit/storage';
import { invalidateWorkspaceMembershipSnapshot } from './auth/identity-port.js';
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
  fileWorkerVerifyWorkspaceBackup,
} from './storage/file-worker-client.js';
import { resolveDataRootPath, workspaceGenerationPath } from './storage/fs-layout.js';
import {
  isSqliteDatabasePath,
  PORTABLE_WORKSPACE_DB_RELATIVE_PATH,
  removeUnpublishedWorkspaceGeneration,
} from './storage/migrate.js';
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
import { coreTarget, workspaceTarget } from './storage/workspace-target.js';
import {
  readCoreWorkspaceRegistryOffMain,
  workspaceStorageOperations,
} from './storage-operations/workspace.js';
import {
  cleanupWorkspaceRestoreStagingIfPresent,
  PORTABLE_WORKSPACE_SUBDIRS,
  restorePredecessorDirPath,
  restoreStageDirPath,
  rollbackWorkspaceRestoreFilesIfPresent,
  throwWorkspaceError,
  withWorkspaceMembershipGate,
} from './workspace-provisioning.js';

const STREAM_CHUNK_BYTES = 65_536;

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
  return WorkspaceSnapshotReportSchema.parse({
    command: input.command,
    disposition: input.disposition,
    workspaceId: input.manifest.workspaceId,
    ...(input.currentRevision !== undefined ? { currentRevision: input.currentRevision } : {}),
    capture: {
      workspaceId: input.manifest.workspaceId,
      backupId: input.manifest.backupId,
      sourceDeploymentId: input.manifest.sourceDeploymentId,
      knowledgeBaseIds: [],
      capturedRevision: input.manifest.capturedRevision,
      manifestDigest: input.manifestDigest,
      fileCount: input.manifest.inventory.length,
      totalBytes,
      coverage: {
        includedAuthorities: ['workspace-db', 'workspace-files'],
        snapshotRoots: [...topRoots].sort(),
        omittedProjections,
        omittedVolumes: [],
        externalDependencies: [],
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
          const reg = await readCoreWorkspaceRegistryOffMain(dataRoot, {
            kind: 'registry',
            workspaceId: input.workspaceId,
          });
          if (
            reg.kind !== 'registry' ||
            !reg.record ||
            (reg.record.lifecycleState !== 'active' &&
              reg.record.lifecycleState !== 'archived' &&
              !(input.purpose === 'preservation' && reg.record.lifecycleState === 'restoring')) ||
            reg.record.activeDbGeneration === null
          ) {
            throw new OperationError(
              'workspace_lifecycle_conflict',
              'Workspace state does not permit backup capture.',
              409
            );
          }
          const sourceGeneration = reg.record.activeDbGeneration;
          const capturedRevision = reg.record.registryRevision;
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
    }> = [
      { path: WORKSPACE_BACKUP_MANIFEST_FILE, bytes: verified.manifestByteLength, mode: 0o600 },
      { path: WORKSPACE_BACKUP_SEAL_FILE, bytes: verified.sealByteLength, mode: 0o600 },
      ...manifest.inventory.map((entry) => ({
        path: entry.path,
        bytes: entry.bytes,
        mode: entry.mode,
      })),
    ];

    const chunks = async function* (): AsyncGenerator<Buffer> {
      const emittedDirs = new Set<string>();
      for (const dir of manifest.directories) {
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
          const dirTar = `${parts.slice(0, i).join('/')}/`;
          if (!emittedDirs.has(dirTar)) {
            emittedDirs.add(dirTar);
            yield workspaceArchiveHeader(dirTar, 'directory', 0);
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
            after.nlink !== 1n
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
 * Restores an Archived Workspace into a fresh database generation from its verified local backup
 * (`workspace.backup-restore`): reconciles live membership (A-POL-35), pauses restored schedules
 * (A-STO-22), restores portable files including Light Apps (RG-TA-5), and commits W7 -> W1 atomically.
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

      // Consult the restore receipt BEFORE checking Archived or entering W7
      // so exact repeats succeed while Active or after re-archive, and mismatched repeats refuse 409.
      const existingReceipt = await client.read(
        core,
        workspaceStorageOperations.ops.restoreReceiptRead,
        {
          caller: restoreCaller,
          query: {
            workspaceId: input.workspaceId,
            backupId: input.backupId,
            requestId: input.requestId,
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

      const reg = await readCoreWorkspaceRegistryOffMain(dataRoot, {
        kind: 'registry',
        workspaceId: input.workspaceId,
      });
      if (reg.kind !== 'registry' || !reg.record) {
        throw new OperationError('not_found', 'Workspace not found.', 404);
      }
      if (reg.record.lifecycleState !== 'archived') {
        throw new OperationError(
          'workspace_lifecycle_conflict',
          'Workspace must be archived before restore.',
          409
        );
      }

      // Verify the entire backup off-Main BEFORE entering W7 (rejecting MOVE/final bundles).
      const verified = await fileWorkerVerifyWorkspaceBackup(
        {
          dataRoot,
          workspaceId: input.workspaceId,
          backupId: input.backupId,
          expectedPurposes: ['backup', 'preservation'],
        },
        input.signal
      );
      const currentTarget = await workspaceTarget(dataRoot, input.workspaceId, { access: 'read' });

      // Refuse restore when predecessor holds an active legal hold (RG-A3).
      const holds = await client.read(
        currentTarget,
        workspaceStorageOperations.ops.deletionHoldCheck,
        { workspaceId: input.workspaceId, caller: CORE_CALLER }
      );
      if (holds.holdRecordIds.length > 0) {
        throw new OperationError(
          'workspace_deletion_blocked',
          'Workspace restore is blocked by active legal holds.',
          409,
          { details: { holdRecordIds: holds.holdRecordIds } }
        );
      }

      // Capture current live membership and invitation authority before replacing generation (A-POL-26/35).
      const currentMembers = await client.read(
        currentTarget,
        workspaceStorageOperations.ops.memberRowsRead,
        { workspaceId: input.workspaceId, caller: restoreCaller }
      );
      const currentInvitations = await client.read(
        currentTarget,
        workspaceStorageOperations.ops.invitationRowsRead,
        { workspaceId: input.workspaceId, caller: restoreCaller }
      );

      // Transition W7: Archived -> Restoring.
      const restoring = await client.write(
        core,
        workspaceStorageOperations.ops.restoreStartCommit,
        {
          caller: restoreCaller,
          start: {
            dataRoot,
            workspaceId: input.workspaceId,
            expectedRegistryRevision: reg.record.registryRevision,
            requestId: input.requestId,
          },
        }
      );
      const restoringRecord = restoring.value;
      const previousGeneration = restoringRecord.activeDbGeneration;
      if (previousGeneration === null) {
        throw new OperationError(
          'recovery_required',
          'Archived Workspace has no predecessor generation.',
          500
        );
      }
      const nextGeneration = previousGeneration + 1;
      const workspaceRoot = resolveDataRootPath(dataRoot, 'workspaces', input.workspaceId);
      const nextGenPath = workspaceGenerationPath(workspaceRoot, input.workspaceId, nextGeneration);
      const stageRoot = restoreStageDirPath(workspaceRoot, nextGeneration);
      const predecessorRoot = restorePredecessorDirPath(workspaceRoot, previousGeneration);

      try {
        // Stage fresh generation off-Main with reconciled invitations/members, paused schedules,
        // and interrupted captured Turns (A3, B1).
        const stagedDb = await client.write(
          core,
          workspaceStorageOperations.ops.backupSnapshotWorkerStage,
          {
            caller: CORE_CALLER,
            task: {
              kind: 'stage-restore',
              actorUserId: restoreCaller.userId,
              sourcePortablePath: join(verified.bundleDir, PORTABLE_WORKSPACE_DB_RELATIVE_PATH),
              targetGenPath: nextGenPath,
              bundleDir: verified.bundleDir,
              workspaceId: input.workspaceId,
              currentMembers,
              currentInvitations,
              pauseAutomations: true,
            },
          }
        );

        await rm(stageRoot, { recursive: true, force: true });
        await mkdir(stageRoot, { recursive: true });
        for (const entry of verified.manifest.inventory) {
          if (entry.path === PORTABLE_WORKSPACE_DB_RELATIVE_PATH) continue;
          const srcFile = join(verified.bundleDir, entry.path);
          const dstFile = join(stageRoot, entry.path);
          await mkdir(dirname(dstFile), { recursive: true });
          await copyFile(srcFile, dstFile);
          await chmod(dstFile, isSqliteDatabasePath(entry.path) ? 0o600 : entry.mode);
        }
        for (const dir of verified.manifest.directories) {
          const dstDir = join(stageRoot, dir.path);
          await mkdir(dstDir, { recursive: true });
          await chmod(dstDir, dir.mode);
        }
        syncCanonicalTree(stageRoot);

        // Hold existing Workspace + Light App DB handles before swapping files & publishing W1.
        const activated = await client.withWorkspaceFreeze(input.workspaceId, async () => {
          await rm(predecessorRoot, { recursive: true, force: true });
          await mkdir(predecessorRoot, { recursive: true });
          try {
            for (const subdir of PORTABLE_WORKSPACE_SUBDIRS) {
              const livePath = join(workspaceRoot, subdir);
              if (existsSync(livePath)) {
                await rename(livePath, join(predecessorRoot, subdir));
              }
            }
            for (const subdir of PORTABLE_WORKSPACE_SUBDIRS) {
              const stagedPath = join(stageRoot, subdir);
              if (existsSync(stagedPath)) {
                await rename(stagedPath, join(workspaceRoot, subdir));
              }
            }
            syncCanonicalDirectory(workspaceRoot);

            return await client.write(core, workspaceStorageOperations.ops.restoreActivateCommit, {
              caller: restoreCaller,
              activate: {
                dataRoot,
                workspaceId: input.workspaceId,
                backupId: input.backupId,
                generation: nextGeneration,
                expectedRegistryRevision: restoringRecord.registryRevision,
                requestId: input.requestId,
                interruptedTurnIds: [...(stagedDb.value.interruptedTurnIds ?? [])],
              },
            });
          } catch (swapOrCommitError) {
            await rollbackWorkspaceRestoreFilesIfPresent(
              workspaceRoot,
              previousGeneration,
              nextGeneration
            );
            throw swapOrCommitError;
          }
        });

        invalidateWorkspaceMembershipSnapshot(dataRoot, input.workspaceId);
        await cleanupWorkspaceRestoreStagingIfPresent(workspaceRoot);
        if (previousGeneration !== nextGeneration) {
          removeUnpublishedWorkspaceGeneration(
            workspaceGenerationPath(workspaceRoot, input.workspaceId, previousGeneration)
          );
        }
        return buildSnapshotReport({
          command: 'restore',
          disposition: 'restored',
          manifest: verified.manifest,
          manifestDigest: verified.manifestDigest,
          currentRevision: activated.value.registryRevision,
          interruptedTurnIds: stagedDb.value.interruptedTurnIds,
        });
      } catch (error) {
        await rollbackWorkspaceRestoreFilesIfPresent(
          workspaceRoot,
          previousGeneration,
          nextGeneration
        ).catch(() => undefined);
        await client
          .write(core, workspaceStorageOperations.ops.lifecycleAbortCreate, {
            caller: CORE_CALLER,
            abort: {
              dataRoot,
              workspaceId: input.workspaceId,
              expectedRegistryRevision: restoringRecord.registryRevision,
            },
          })
          .catch(() => undefined);
        invalidateWorkspaceMembershipSnapshot(dataRoot, input.workspaceId);
        throw error;
      }
    } catch (error) {
      mapBackupWorkerError(error);
    }
  });
}
