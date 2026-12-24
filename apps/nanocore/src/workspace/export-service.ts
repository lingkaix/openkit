import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createZstdCompress } from 'node:zlib';
import { WorkspaceExportResponseSchema } from '@openkit/app-api-schemas';
import { allocateEntityId, isEntityId, RequestIdSchema } from '@openkit/protocol';
import { OperationError, WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import {
  FileAdmissionError,
  type FileStorageAdmission,
} from '../storage/artifacts/file-admission.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import {
  FileWorkerError,
  fileWorkerCopyWorkspaceForExport,
  fileWorkerEstimateWorkspaceBackup,
  fileWorkerListStagedWorkspaceExports,
  fileWorkerMeasureWorkspaceExport,
  fileWorkerOpenWorkspaceExport,
  fileWorkerRemoveStagedWorkspaceExport,
  fileWorkerWriteWorkspaceExport,
} from '../storage/file-worker-client.js';
import type { FileWorkerWorkspaceExportVerifyResult } from '../storage/file-worker-protocol.js';
import { resolveDataRootPath } from '../storage/fs-layout.js';
import { CORE_CALLER, type StorageCaller } from '../storage/storage-caller.js';
import {
  assertWorkspaceArchiveFilePath,
  WORKSPACE_EXPORT_ARCHIVE_MEDIA_TYPE,
  WORKSPACE_EXPORT_MANIFEST_FILE,
  workspaceArchiveHeader,
} from '../storage/workspace-archive.js';
import { sameInjectionExport } from '../storage/workspace-export-files.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import {
  readCoreWorkspaceRegistryOffMain,
  workspaceStorageOperations,
} from '../storage-operations/workspace.js';
import { listVaultInjectionExportOffMain } from '../vault/vault-storage.js';
import { withWorkspacePublisherGate } from '../workspace-snapshot-service.js';

const STREAM_CHUNK_BYTES = 65_536;

const denied = () =>
  new OperationError(
    WORKSPACE_ACCESS_DENIED.code,
    WORKSPACE_ACCESS_DENIED.message,
    WORKSPACE_ACCESS_DENIED.status
  );

const unavailable = (cause?: unknown) =>
  new OperationError(
    'workspace_export_unavailable',
    'Workspace export is unavailable or failed integrity verification.',
    503,
    { cause }
  );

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
    throw unavailable(error);
  }
  throw error;
}

/** The export that each Workspace is at. The next one of the same Workspace waits for it. */
const running = new Map<string, Promise<unknown>>();

async function oneAtATime<T>(key: string, work: () => Promise<T>): Promise<T> {
  const earlier = running.get(key);
  const mine = (async () => {
    await earlier?.catch(() => undefined);
    return work();
  })();
  running.set(key, mine);
  try {
    return await mine;
  } finally {
    if (running.get(key) === mine) running.delete(key);
  }
}

/** Reads what Core recorded of an export. Nobody gets an export that has no record. */
async function readExportRecord(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly workspaceId: string;
    readonly exportId: string;
  },
  signal?: AbortSignal
) {
  const target = await workspaceTarget(dataRoot, input.workspaceId, { access: 'read', signal });
  return getCoreStorageClient(dataRoot).read(
    target,
    workspaceStorageOperations.ops.exportRecord,
    input,
    { signal }
  );
}

/** Opens a recorded export, and proves that it is the one that Core recorded. */
async function openExport(
  place: {
    readonly dataRoot: string;
    readonly workspaceId: string;
    readonly exportId: string;
  },
  recorded: { readonly fileCount: number; readonly totalBytes: number },
  signal?: AbortSignal
): Promise<FileWorkerWorkspaceExportVerifyResult> {
  const found = await fileWorkerOpenWorkspaceExport(place, signal).catch((error) => {
    // Core recorded it, so an export that is not there is lost.
    if (error instanceof FileWorkerError && error.code === 'not_found') throw unavailable(error);
    throw error;
  });
  if (found.fileCount !== recorded.fileCount || found.totalBytes !== recorded.totalBytes)
    throw unavailable();
  const { sourceDeploymentId } = found.manifest;
  if (
    sourceDeploymentId !== found.deploymentId &&
    sourceDeploymentId !== found.predecessorDeploymentId
  )
    throw denied();
  return found;
}

/**
 * Finishes what an interrupted export left: one with a record gets its place, and everything else
 * goes, because nobody was told about it. An export whose record cannot be read stays for later.
 */
export async function settleInterruptedWorkspaceExports(
  dataRoot: string,
  workspaceId?: string
): Promise<void> {
  for (const staged of await fileWorkerListStagedWorkspaceExports({ dataRoot, workspaceId })) {
    const place = { dataRoot, ...staged };
    try {
      const registry = await readCoreWorkspaceRegistryOffMain(dataRoot, {
        kind: 'registry',
        workspaceId: staged.workspaceId,
      });
      const state = registry.kind === 'registry' ? registry.record?.lifecycleState : undefined;
      const hasRecords = state === 'active' || state === 'archived';
      if (state !== undefined && state !== 'deleted' && !hasRecords) continue;
      const isRecorded =
        hasRecords &&
        isEntityId('wsexp', staged.exportId) &&
        (await readExportRecord(dataRoot, { caller: CORE_CALLER, ...staged })) !== null;
      if (isRecorded) await fileWorkerOpenWorkspaceExport(place);
      else await fileWorkerRemoveStagedWorkspaceExport(place);
    } catch (error) {
      // One Workspace that cannot be read keeps its export, and no other work waits for it.
      console.warn('An interrupted Workspace export stays for later.', staged, error);
    }
  }
}

/**
 * Exports everything that a Workspace holds, for an administrator of this deployment.
 *
 * The record of the export is the only thing that makes it exist (`A-PRT-104`). A person who leaves
 * does not stop it: it goes on, and the same request gives it back.
 */
export async function exportWorkspaceOffMain(input: {
  readonly dataRoot: string;
  readonly fileAdmission: FileStorageAdmission;
  readonly workspaceId: string;
  readonly caller: StorageCaller;
  readonly requestId: string;
  /** Checks again that the person is still an administrator. */
  readonly recheck?: (() => Promise<void> | void) | undefined;
  readonly signal?: AbortSignal | undefined;
}) {
  const { dataRoot, workspaceId, caller } = input;
  if (caller.kind !== 'user' || !caller.isDeploymentAdministrator) throw denied();
  if (!RequestIdSchema.safeParse(input.requestId).success)
    throw new OperationError('invalid_request', 'Invalid request identifier.', 400);
  try {
    return await oneAtATime(`${dataRoot} ${workspaceId}`, async () => {
      input.signal?.throwIfAborted();
      const client = getCoreStorageClient(dataRoot);
      const target = await workspaceTarget(dataRoot, workspaceId, { access: 'write' });
      const command = {
        caller,
        workspaceId,
        exportId: allocateEntityId('wsexp'),
        requestId: input.requestId,
        fileCount: 0,
        totalBytes: 0,
      };
      const { exportRecordAccounting } = workspaceStorageOperations.ops;
      const earlier = await client.findReplay(target, exportRecordAccounting, command);
      let recorded = earlier?.value;
      if (!recorded) {
        await settleInterruptedWorkspaceExports(dataRoot, workspaceId);
        const written = await buildExport(input, command.exportId);
        try {
          await input.recheck?.();
          const { value } = await client.write(target, exportRecordAccounting, {
            ...command,
            ...written,
          });
          recorded = value;
        } catch (error) {
          // A record whose fate nobody knows decides later, for the same request or at the next start.
          if (!(error instanceof ControlStoreWorkerError && error.commit === 'unknown'))
            await removeStaged({ dataRoot, workspaceId, exportId: command.exportId });
          throw error;
        }
      }
      const { exportId } = recorded;
      const found = await openExport({ dataRoot, workspaceId, exportId }, recorded);
      const { manifest, fileCount, totalBytes, checkedFiles } = found;
      return WorkspaceExportResponseSchema.parse({
        exportId,
        workspaceId,
        manifest,
        fileCount,
        totalBytes,
        checkedFiles: [...checkedFiles],
      });
    });
  } catch (error) {
    mapExportError(error);
  }
}

type Place = Parameters<typeof fileWorkerRemoveStagedWorkspaceExport>[0];

/** The first error says what happened. The next export or start removes what stays. */
const removeStaged = (place: Place) =>
  fileWorkerRemoveStagedWorkspaceExport(place).catch(() => undefined);

/** Writes an export that nobody can see yet. The Workspace waits only while it is copied. */
async function buildExport(
  {
    dataRoot,
    fileAdmission,
    workspaceId,
  }: {
    readonly dataRoot: string;
    readonly fileAdmission: FileStorageAdmission;
    readonly workspaceId: string;
  },
  exportId: string
): Promise<{ readonly fileCount: number; readonly totalBytes: number }> {
  const place = { dataRoot, workspaceId, exportId };
  const exports = resolveDataRootPath(dataRoot, 'server', 'exports');
  const reserve = (bytes: number) =>
    fileAdmission.forPath(join(exports, 'workspaces', workspaceId)).reserveAsync({
      stagingBytes: 0n,
      extractionBytes: 0n,
      derivativeBytes: 0n,
      publicationBytes: BigInt(bytes),
    });
  const rooms: { release(): void }[] = [];
  try {
    const workspace = await withWorkspacePublisherGate(dataRoot, workspaceId, () =>
      getCoreStorageClient(dataRoot).withWorkspaceFreeze(workspaceId, async () => {
        const registry = await readCoreWorkspaceRegistryOffMain(dataRoot, {
          kind: 'registry',
          workspaceId,
        });
        const record = registry.kind === 'registry' ? registry.record : null;
        if (record?.lifecycleState !== 'active' || record.activeDbGeneration === null)
          throw denied();
        const source = { ...place, sourceGeneration: record.activeDbGeneration };
        const { totalPublicationBytes } = await fileWorkerEstimateWorkspaceBackup(source);
        const room = await reserve(totalPublicationBytes);
        rooms.push(room);
        const { bytes } = await fileWorkerCopyWorkspaceForExport({
          ...source,
          maxAllowedBytes: totalPublicationBytes,
        });
        room.recordWritten(bytes);
        return {
          lifecycleState: record.lifecycleState,
          ownerUserId: record.ownerUserId,
          copiedAt: new Date().toISOString(),
        };
      })
    );
    // Plans and receipts live in the server database. Reading them inside the freeze waits on
    // the same storage client that the freeze holds. Each read takes both, because a withdrawal
    // changes the plan and the receipt in one write. A change between the two reads refuses.
    const { copiedAt, lifecycleState, ownerUserId } = workspace;
    const atCopy = (history: Awaited<ReturnType<typeof listVaultInjectionExportOffMain>>) => ({
      plans: history.plans.filter((plan) => plan.createdAt <= copiedAt),
      receipts: history.receipts.filter((receipt) => receipt.injectedAt <= copiedAt),
    });
    const first = atCopy(await listVaultInjectionExportOffMain(dataRoot));
    const second = atCopy(await listVaultInjectionExportOffMain(dataRoot));
    if (!sameInjectionExport(first, second)) {
      throw new OperationError(
        'conflict',
        'A secret changed while this export was being taken. Export again.',
        409
      );
    }
    const writing = {
      ...place,
      workspace: { lifecycleState, ownerUserId },
      createdAt: new Date().toISOString(),
      copiedAt,
      vaultInjectionPlans: first.plans,
      vaultInjectionReceipts: first.receipts,
    };
    const { bytes } = await fileWorkerMeasureWorkspaceExport(writing);
    const room = await reserve(bytes);
    rooms.push(room);
    const written = await fileWorkerWriteWorkspaceExport({ ...writing, maxAllowedBytes: bytes });
    room.recordWritten(bytes);
    return written;
  } catch (error) {
    await removeStaged(place);
    throw error;
  } finally {
    for (const room of rooms) room.release();
  }
}

/**
 * Streams a recorded export as a `.tar.zst` archive to the person who asked for it. It checks every
 * file before the first byte, and keeps no more than one piece of a file in memory.
 */
export async function streamWorkspaceExportArchiveOffMain(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly exportId: string;
  readonly caller: StorageCaller;
  readonly signal?: AbortSignal | undefined;
}): Promise<Response> {
  const { dataRoot, workspaceId, exportId, caller, signal } = input;
  if (caller.kind !== 'user' || !caller.isDeploymentAdministrator) throw denied();
  if (!isEntityId('wsexp', exportId)) {
    throw new OperationError('invalid_request', 'Invalid Workspace export identifier.', 400);
  }
  try {
    const recorded = await readExportRecord(dataRoot, { caller, workspaceId, exportId }, signal);
    if (!recorded) throw denied();
    const verified = await openExport({ dataRoot, workspaceId, exportId }, recorded, signal);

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
