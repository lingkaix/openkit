import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createZstdCompress } from 'node:zlib';
import { WorkspaceExportResponseSchema } from '@openkit/app-api-schemas';
import { allocateEntityId, isEntityId, RequestIdSchema } from '@openkit/protocol';
import { scopeAuthorityFailure } from '../bootstrap/readiness.js';
import { kernelOperations } from '../generative-kernel/app-operations.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import {
  FileAdmissionError,
  type FileStorageAdmission,
} from '../storage/artifacts/file-admission.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { getCoreStorageClient, type StorageDbTarget } from '../storage/core-write-entry.js';
import {
  FileWorkerError,
  fileWorkerEstimateWorkspaceExport,
  fileWorkerPublishWorkspaceExport,
  fileWorkerRemoveWorkspaceExport,
  fileWorkerVerifyWorkspaceExport,
} from '../storage/file-worker-client.js';
import type { WorkspaceExportLightAppSnapshot } from '../storage/file-worker-protocol.js';
import { resolveDataRootPath } from '../storage/fs-layout.js';
import { CORE_CALLER, type StorageCaller } from '../storage/storage-caller.js';
import { listWorkspaceTurnBackendSessionsOffMain } from '../storage/worker-backend-session-storage-ops.js';
import {
  assertWorkspaceArchiveFilePath,
  WORKSPACE_EXPORT_ARCHIVE_MEDIA_TYPE,
  WORKSPACE_EXPORT_MANIFEST_FILE,
  workspaceArchiveHeader,
} from '../storage/workspace-archive.js';
import { lightAppTarget, workspaceTarget } from '../storage/workspace-target.js';
import {
  readCoreWorkspaceRegistryOffMain,
  type WorkspaceExportWorkerAdmission,
  workspaceStorageOperations,
} from '../storage-operations/workspace.js';

const STREAM_CHUNK_BYTES = 65_536;

function safeSegment(segment: string, label: string): void {
  if (
    !segment ||
    segment.includes('/') ||
    segment.includes('\\') ||
    segment === '.' ||
    segment === '..'
  ) {
    throw new OperationError('invalid_request', `Invalid ${label}.`, 400);
  }
}

function mapExportError(error: unknown): never {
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
      throw new OperationError('not_found', 'Workspace export not found.', 404, { cause: error });
    }
    if (error.code === 'invalid_request') {
      throw new OperationError('invalid_request', error.message, 400, { cause: error });
    }
    if (error.code === 'storage_capacity_unavailable') {
      throw new OperationError('storage_capacity_unavailable', error.message, 507, {
        cause: error,
      });
    }
    throw new OperationError(
      'workspace_export_unavailable',
      'Workspace export is unavailable or failed integrity verification.',
      503,
      { cause: error }
    );
  }
  throw error;
}

async function readPortableWorkerAdmissionsForExport(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly turnIds: readonly string[];
  readonly workspaceAdmissions: readonly WorkspaceExportWorkerAdmission[];
}): Promise<readonly WorkspaceExportWorkerAdmission[]> {
  const { dataRoot, workspaceId, turnIds, workspaceAdmissions } = input;
  const merged: WorkspaceExportWorkerAdmission[] = [...workspaceAdmissions];
  const seen = new Set(
    workspaceAdmissions.map(
      (entry) => `${entry.turnId}:${entry.launchId}:${entry.packageSnapshotId}`
    )
  );
  if (turnIds.length === 0) return merged;
  let sessions: Awaited<ReturnType<typeof listWorkspaceTurnBackendSessionsOffMain>>;
  try {
    sessions = await listWorkspaceTurnBackendSessionsOffMain(dataRoot, workspaceId, turnIds);
  } catch (error) {
    if (
      error instanceof ControlStoreWorkerError &&
      error.code === 'not-open' &&
      !scopeAuthorityFailure(dataRoot, 'extension', 'nanohost')
    ) {
      return merged;
    }
    throw error;
  }
  for (const session of sessions) {
    const key = `${session.turnId}:${session.launchId}:${session.packageSnapshotId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push({
      turnId: session.turnId,
      threadId: session.threadId,
      launchId: session.launchId,
      packageSnapshotId: session.packageSnapshotId,
    });
  }
  return merged;
}

async function verifyAndBuildReplayResponse(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly exportId: string;
  readonly caller: StorageCaller;
  readonly target: StorageDbTarget;
  readonly signal?: AbortSignal | undefined;
}) {
  const { dataRoot, workspaceId, exportId, caller, target, signal } = input;
  let verified: Awaited<ReturnType<typeof fileWorkerVerifyWorkspaceExport>>;
  try {
    verified = await fileWorkerVerifyWorkspaceExport({ dataRoot, workspaceId, exportId }, signal);
  } catch (error) {
    if (error instanceof FileWorkerError && error.code === 'not_found') {
      throw new OperationError(
        'workspace_export_unavailable',
        'Recorded Workspace export is missing on disk.',
        503,
        { cause: error }
      );
    }
    throw error;
  }
  if (
    verified.manifest.sourceDeploymentId !== verified.deploymentId &&
    verified.manifest.sourceDeploymentId !== verified.predecessorDeploymentId
  ) {
    throw new OperationError(
      WORKSPACE_ACCESS_DENIED.code,
      WORKSPACE_ACCESS_DENIED.message,
      WORKSPACE_ACCESS_DENIED.status
    );
  }
  const proof = await getCoreStorageClient(dataRoot).read(
    target,
    workspaceStorageOperations.ops.exportVerifyCreator,
    {
      caller,
      workspaceId,
      exportId,
      fileCount: verified.fileCount,
      totalBytes: verified.totalBytes,
    },
    { signal }
  );
  if (!proof.authorized) {
    throw new OperationError(
      WORKSPACE_ACCESS_DENIED.code,
      WORKSPACE_ACCESS_DENIED.message,
      WORKSPACE_ACCESS_DENIED.status
    );
  }
  return WorkspaceExportResponseSchema.parse({
    exportId,
    workspaceId,
    manifest: verified.manifest,
    fileCount: verified.fileCount,
    totalBytes: verified.totalBytes,
    checkedFiles: [...verified.checkedFiles],
  });
}

/**
 * Exports all durable content of one Workspace off the Main thread for a current deployment
 * administrator (`A-POL-25`, `A-STO-40/41`, `A-STO-95`, `A-STO-92`, `A-FLT-57`, `A-PRT-101..105`).
 *
 * Uses one atomic SQLite read transaction for Workspace history/records, one atomic read
 * transaction per Light App (including app-local audit), off-Main pre-flight sizing and
 * destination-filesystem capacity admission, off-Main file-worker publication and readback
 * verification, and receipt-backed storage accounting for idempotent replay and creator proof.
 */
export async function exportWorkspaceOffMain(input: {
  readonly dataRoot: string;
  readonly fileAdmission: FileStorageAdmission;
  readonly workspaceId: string;
  readonly caller: StorageCaller;
  readonly exportId?: string | undefined;
  readonly requestId?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}) {
  const { dataRoot, fileAdmission, workspaceId, caller, signal } = input;
  if (caller.kind !== 'user' || !caller.isDeploymentAdministrator) {
    throw new OperationError(
      WORKSPACE_ACCESS_DENIED.code,
      WORKSPACE_ACCESS_DENIED.message,
      WORKSPACE_ACCESS_DENIED.status
    );
  }
  const exportId = input.exportId ?? allocateEntityId('wsexp');
  if (!isEntityId('wsexp', exportId)) {
    throw new OperationError('invalid_request', 'Invalid Workspace export identifier.', 400);
  }
  let requestId: string;
  if (input.requestId !== undefined) {
    const parsedReq = RequestIdSchema.safeParse(input.requestId);
    if (!parsedReq.success) {
      throw new OperationError('invalid_request', 'Invalid request identifier.', 400);
    }
    requestId = parsedReq.data;
  } else {
    requestId = randomUUID();
  }
  safeSegment(workspaceId, 'Workspace id');
  safeSegment(exportId, 'Export id');

  try {
    const workspaceRoot = resolveDataRootPath(dataRoot, 'workspaces', workspaceId);
    const target = await workspaceTarget(dataRoot, workspaceId, { access: 'write', signal });
    const client = getCoreStorageClient(dataRoot);

    // 1. Capture the complete Workspace DB closure (and fast-path replay check) in ONE atomic read tx.
    const snapshot = await client.read(
      target,
      workspaceStorageOperations.ops.exportSnapshot,
      {
        caller,
        workspaceId,
        workspaceRoot,
        ...(input.requestId !== undefined ? { requestId } : {}),
      },
      { signal }
    );
    if (snapshot.existingExportId !== null) {
      return await verifyAndBuildReplayResponse({
        dataRoot,
        workspaceId,
        exportId: snapshot.existingExportId,
        caller,
        target,
        signal,
      });
    }

    // 2. Capture each Light App (metadata, snapshots, ALL records, AND app-local audit) in ONE
    //    atomic read transaction bound to the same Workspace generation.
    const lightApps: WorkspaceExportLightAppSnapshot[] = [];
    for (const appId of snapshot.lightAppIds) {
      const appTarget = lightAppTarget(dataRoot, target, appId);
      const appSnapshot = await client.read(
        appTarget,
        kernelOperations.ops.exportApp,
        { caller: CORE_CALLER, input: { workspaceId, appId } },
        { signal }
      );
      lightApps.push(appSnapshot as unknown as WorkspaceExportLightAppSnapshot);
    }

    // 3. Collect portable Worker Turn admission identities off-Main (zero local execution bindings).
    const workerAdmissions = await readPortableWorkerAdmissionsForExport({
      dataRoot,
      workspaceId,
      turnIds: snapshot.turns.map((turn) => turn.id),
      workspaceAdmissions: snapshot.workerAdmissions,
    });

    // 4. Pre-flight size ALL export families off-Main and fund the exact destination filesystem.
    const estimate = await fileWorkerEstimateWorkspaceExport(
      {
        dataRoot,
        workspaceId,
        databasePath: target.dbPath,
        snapshot,
        lightApps,
        workerAdmissions,
      },
      signal
    );
    const exportsWorkspaceDir = join(
      resolveDataRootPath(dataRoot, 'server', 'exports'),
      'workspaces',
      workspaceId
    );
    const reservation = await fileAdmission.forPath(exportsWorkspaceDir).reserveAsync(
      {
        stagingBytes: BigInt(estimate.maxFileBytes),
        extractionBytes: 0n,
        derivativeBytes: 0n,
        publicationBytes: BigInt(estimate.totalPublicationBytes),
      },
      signal ? { signal } : undefined
    );
    let published = false;
    try {
      const result = await fileWorkerPublishWorkspaceExport(
        {
          dataRoot,
          workspaceId,
          databasePath: target.dbPath,
          exportId,
          createdAt: new Date().toISOString(),
          snapshot,
          lightApps,
          workerAdmissions,
          maxAllowedBytes: estimate.totalPublicationBytes,
        },
        signal
      );
      published = true;
      reservation.recordWritten(result.totalBytes + result.manifestByteLength);

      // 5. Bind request identity, creator attribution, and exact inventory quantities atomically.
      const accounting = await client.write(
        target,
        workspaceStorageOperations.ops.exportRecordAccounting,
        {
          caller,
          workspaceId,
          exportId,
          requestId,
          fileCount: result.fileCount,
          totalBytes: result.totalBytes,
        },
        { signal }
      );

      // Concurrent duplicate request race: discard this unused copy and return the verified winner.
      if (accounting.replayed || accounting.value.exportId !== exportId) {
        await fileWorkerRemoveWorkspaceExport({ dataRoot, workspaceId, exportId }).catch(
          () => undefined
        );
        return await verifyAndBuildReplayResponse({
          dataRoot,
          workspaceId,
          exportId: accounting.value.exportId,
          caller,
          target,
          signal,
        });
      }

      return WorkspaceExportResponseSchema.parse({
        exportId,
        workspaceId,
        manifest: result.manifest,
        fileCount: result.fileCount,
        totalBytes: result.totalBytes,
        checkedFiles: [...result.checkedFiles],
      });
    } catch (error) {
      const unknownOutcome = error instanceof ControlStoreWorkerError && error.commit === 'unknown';
      if (!unknownOutcome && published) {
        await fileWorkerRemoveWorkspaceExport({ dataRoot, workspaceId, exportId }).catch(
          () => undefined
        );
      }
      throw error;
    } finally {
      reservation.release();
    }
  } catch (error) {
    mapExportError(error);
  }
}

/**
 * Verifies one server-managed Workspace export tree off-Main (complete inventory digest, exact
 * file set, supported features, creator attribution, and deployment lineage) and streams it
 * incrementally as a `.tar.zst` archive with bounded O(64 KiB) working memory.
 */
export async function streamWorkspaceExportArchiveOffMain(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly exportId: string;
  readonly caller: StorageCaller;
  readonly signal?: AbortSignal | undefined;
}): Promise<Response> {
  const { dataRoot, workspaceId, exportId, caller, signal } = input;
  if (caller.kind !== 'user' || !caller.isDeploymentAdministrator) {
    throw new OperationError(
      WORKSPACE_ACCESS_DENIED.code,
      WORKSPACE_ACCESS_DENIED.message,
      WORKSPACE_ACCESS_DENIED.status
    );
  }
  safeSegment(workspaceId, 'Workspace id');
  safeSegment(exportId, 'Export id');
  if (!isEntityId('wsexp', exportId)) {
    throw new OperationError('invalid_request', 'Invalid Workspace export identifier.', 400);
  }

  try {
    const reg = await readCoreWorkspaceRegistryOffMain(dataRoot, {
      kind: 'registry',
      workspaceId,
    });
    if (
      reg.kind !== 'registry' ||
      !reg.record ||
      (reg.record.lifecycleState !== 'active' && reg.record.lifecycleState !== 'archived')
    ) {
      throw new OperationError(
        WORKSPACE_ACCESS_DENIED.code,
        WORKSPACE_ACCESS_DENIED.message,
        WORKSPACE_ACCESS_DENIED.status
      );
    }

    // 1. Verify full export tree on disk off-Main without buffering any file payloads into Main.
    const verified = await fileWorkerVerifyWorkspaceExport(
      { dataRoot, workspaceId, exportId },
      signal
    );

    // 2. Enforce current or recorded predecessor deployment lineage.
    if (
      verified.manifest.sourceDeploymentId !== verified.deploymentId &&
      verified.manifest.sourceDeploymentId !== verified.predecessorDeploymentId
    ) {
      throw new OperationError(
        WORKSPACE_ACCESS_DENIED.code,
        WORKSPACE_ACCESS_DENIED.message,
        WORKSPACE_ACCESS_DENIED.status
      );
    }

    // 3. Enforce recorded creator proof and exact inventory quantities via registered storage path.
    const readTarget = await workspaceTarget(dataRoot, workspaceId, { access: 'read', signal });
    const proof = await getCoreStorageClient(dataRoot).read(
      readTarget,
      workspaceStorageOperations.ops.exportVerifyCreator,
      {
        caller,
        workspaceId,
        exportId,
        fileCount: verified.fileCount,
        totalBytes: verified.totalBytes,
      },
      { signal }
    );
    if (!proof.authorized) {
      throw new OperationError(
        WORKSPACE_ACCESS_DENIED.code,
        WORKSPACE_ACCESS_DENIED.message,
        WORKSPACE_ACCESS_DENIED.status
      );
    }

    // 4. Stream tar.zst incrementally in 64 KiB chunks directly from open no-follow file handles.
    const exportRoot = join(
      resolveDataRootPath(dataRoot, 'server', 'exports'),
      'workspaces',
      workspaceId,
      exportId
    );
    const entries: ReadonlyArray<{
      readonly path: string;
      readonly bytes: number;
      readonly digest: string;
    }> = [
      {
        path: WORKSPACE_EXPORT_MANIFEST_FILE,
        bytes: verified.manifestByteLength,
        digest: verified.manifestDigest,
      },
      ...verified.manifest.contentInventory,
    ];

    async function* archiveChunks() {
      const emittedDirs = new Set<string>();
      for (const entry of entries) {
        if (signal?.aborted) throw new Error('Workspace export stream aborted.');
        assertWorkspaceArchiveFilePath(entry.path);
        const parts = entry.path.split('/');
        for (let i = 1; i < parts.length; i += 1) {
          const dir = `${parts.slice(0, i).join('/')}/`;
          if (!emittedDirs.has(dir)) {
            emittedDirs.add(dir);
            yield workspaceArchiveHeader(dir, 'directory', 0);
          }
        }
        const fullPath = join(exportRoot, ...parts);
        const handle = await open(
          fullPath,
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
        );
        try {
          const before = await handle.stat({ bigint: true });
          if (!before.isFile() || before.nlink !== 1n || before.size !== BigInt(entry.bytes)) {
            throw new Error(`Workspace export member changed before stream: ${entry.path}`);
          }
          yield workspaceArchiveHeader(entry.path, 'file', entry.bytes);
          let remaining = entry.bytes;
          let readTotal = 0;
          while (remaining > 0) {
            if (signal?.aborted) throw new Error('Workspace export stream aborted.');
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
            throw new Error(`Workspace export member changed during stream: ${entry.path}`);
          }
          const pad = (512 - (entry.bytes % 512)) % 512;
          if (pad > 0) yield Buffer.alloc(pad);
        } finally {
          await handle.close();
        }
      }
      yield Buffer.alloc(1024);
    }

    const archive = Readable.from(archiveChunks(), {
      objectMode: false,
      highWaterMark: STREAM_CHUNK_BYTES,
    });
    const compressed = createZstdCompress();
    const onAbort = () => {
      archive.destroy(new Error('Workspace export stream aborted.'));
      compressed.destroy(new Error('Workspace export stream aborted.'));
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
      headers: {
        'content-disposition': `attachment; filename="${workspaceId}-${exportId}.openkit-workspace.tar.zst"`,
        'content-type': WORKSPACE_EXPORT_ARCHIVE_MEDIA_TYPE,
      },
    });
  } catch (error) {
    mapExportError(error);
  }
}
