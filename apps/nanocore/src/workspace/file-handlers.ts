import { createHash, type Hash, randomUUID } from 'node:crypto';
import { type BigIntStats, closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { join, sep } from 'node:path';
import { compareCodeUnits, WorkspaceIdSchema } from '@openkit/protocol';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { assertCanonicalDirectory } from '@openkit/storage';
import { projectEffectiveWorkspaceMcpCatalog } from '../catalog/resource-catalog.js';
import {
  readSupplyCatalogDocumentInTx,
  supplyCatalogKindDescriptor,
} from '../catalog/supply-catalog-sql.js';
import { projectSupplyToolResetInTx } from '../catalog/supply-copy.js';
import { workspaceDataSourcesKindDescriptor } from '../config/config-kind-descriptors.js';
import type { ConfigSqlHandle } from '../config/config-spine-contract.js';
import { readConfigHeadInTx } from '../config/config-spine-sql.js';
import { WorkerTaskError } from '../storage/file-worker-error.js';
import {
  findUnsupportedWorkspaceRecord,
  readDataRootLayoutMarker,
  workspaceGenerationPath,
  workspaceLiveDir,
} from '../storage/fs-layout.js';
import { withPrivateReadOnlyDatabase } from '../storage/migrate.js';
import { readWorkspaceIdentityInTx } from '../storage/workspace-identity-read.js';
import {
  sealDataRootBackup,
  summarizeDataRootBackups,
  verifyDataRootBackup,
} from './data-root-backup.js';
import { captureDataRoot } from './data-root-capture.js';
import type {
  FileWorkerBackupDownloadChunkResult,
  FileWorkerBackupDownloadPlan,
  FileWorkerKeptWorkspace,
  FileWorkerRestoredWorkspaceSqlConfigResult,
  FileWorkerRetireRestoreSlotInput,
} from './file-operations.js';
import {
  verifyServerWorkspaceBackupSealSync,
  WORKSPACE_BACKUP_MANIFEST_FILE,
  WORKSPACE_BACKUP_SEAL_FILE,
  workspaceBackupDir,
} from './workspace-backup-bundle.js';
import {
  captureWorkspaceBackupAsync,
  estimateWorkspaceBackupSync,
  verifyWorkspaceBackup,
} from './workspace-backup-files.js';
import {
  backupsOf,
  inspectWorkspaceBackupPosture,
  listWorkspaceBackups,
  removeBundle,
} from './workspace-backup-shelf.js';
import {
  findWorkspaceDamage,
  keepWorkspaceAsFound,
  verifyKeptWorkspace,
} from './workspace-damage.js';
import {
  removeDeletedWorkspace,
  removeUnusedDeletionCopies,
  sealWorkspaceDeletionClosure,
} from './workspace-deletion-files.js';
import {
  copyWorkspaceForExport,
  listStagedWorkspaceExports,
  measureWorkspaceExport,
  openWorkspaceExport,
  removeStagedWorkspaceExport,
  writeWorkspaceExport,
} from './workspace-export-files.js';
import {
  inspectAndReverseWorkspaceRestoreSync,
  listWorkspaceRestoreSlotsSync,
  retireWorkspaceRestoreSlot,
  scanWorkspaceRestoreSlotsSync,
  stageWorkspaceRestoreTreeAsync,
  swapWorkspaceRestoreRootsSync,
  verifyPlacedWorkspaceRestore,
} from './workspace-restore-files.js';
import {
  type ClosedWorkspaceInput,
  type RestoreCopyInput,
  readClosedWorkspaceInventory,
  readRestoreCopy,
} from './workspace-restore-inventory.js';

interface BackupDownloadFileMember {
  readonly path: string;
  readonly fullPath: string;
  readonly bytes: number;
  readonly mode: number;
  readonly sha256: string;
}

interface ActiveBackupDownloadStream {
  files: readonly BackupDownloadFileMember[];
  openFileIndex: number | null;
  fd: number | null;
  before: BigIntStats | null;
  hash: Hash | null;
  remaining: number;
  readTotal: number;
}

const activeBackupDownloadStreams = new Map<string, ActiveBackupDownloadStream>();
const MAX_ACTIVE_BACKUP_DOWNLOAD_STREAMS = 64;

function closeBackupDownloadStreamSync(streamId: string): void {
  const session = activeBackupDownloadStreams.get(streamId);
  if (!session) return;
  activeBackupDownloadStreams.delete(streamId);
  if (session.fd !== null) {
    try {
      closeSync(session.fd);
    } catch {
      // Ignore close failure during teardown.
    }
    session.fd = null;
  }
}

/**
 * Verifies a backup bundle, sorts directories top-down, and registers an off-Main streaming read
 * session so Main never opens bundle files, hashes bytes, or sorts inventories (review2-n1-8e7dd44fa A2).
 */
async function prepareBackupDownloadStream(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly backupId: string;
  readonly streamId?: string | undefined;
}): Promise<FileWorkerBackupDownloadPlan> {
  if (activeBackupDownloadStreams.size >= MAX_ACTIVE_BACKUP_DOWNLOAD_STREAMS) {
    throw new WorkerTaskError(
      'recovery_required',
      'Too many concurrent Workspace backup download streams.'
    );
  }
  const streamId = input.streamId ?? randomUUID();
  if (activeBackupDownloadStreams.has(streamId)) {
    throw new WorkerTaskError(
      'recovery_required',
      'Duplicate Workspace backup download stream identifier.'
    );
  }
  // The caller may close the stream while the bundle is still being verified.
  const session: ActiveBackupDownloadStream = {
    files: [],
    openFileIndex: null,
    fd: null,
    before: null,
    hash: null,
    remaining: 0,
    readTotal: 0,
  };
  activeBackupDownloadStreams.set(streamId, session);
  const verified = await verifyWorkspaceBackup({
    dataRoot: input.dataRoot,
    workspaceId: input.workspaceId,
    backupId: input.backupId,
  }).catch((error: unknown) => {
    closeBackupDownloadStreamSync(streamId);
    throw error;
  });
  if (activeBackupDownloadStreams.get(streamId) !== session)
    throw new WorkerTaskError('recovery_required', 'Workspace backup download stream is closed.');
  const orderedDirs = [...verified.manifest.directories]
    .sort(
      (a, b) =>
        a.path.split('/').length - b.path.split('/').length || compareCodeUnits(a.path, b.path)
    )
    .map((dir) => ({ path: dir.path, mode: dir.mode }));
  const files: BackupDownloadFileMember[] = [
    {
      path: WORKSPACE_BACKUP_MANIFEST_FILE,
      fullPath: join(verified.bundleDir, WORKSPACE_BACKUP_MANIFEST_FILE),
      bytes: verified.manifestByteLength,
      mode: 0o600,
      sha256: verified.manifestSha256,
    },
    {
      path: WORKSPACE_BACKUP_SEAL_FILE,
      fullPath: join(verified.bundleDir, WORKSPACE_BACKUP_SEAL_FILE),
      bytes: verified.sealByteLength,
      mode: 0o600,
      sha256: verified.sealSha256,
    },
    ...verified.manifest.inventory.map((entry) => ({
      path: entry.path,
      fullPath: join(verified.bundleDir, ...entry.path.split('/')),
      bytes: entry.bytes,
      mode: entry.mode,
      sha256: entry.sha256,
    })),
  ];
  session.files = files;
  return {
    streamId,
    orderedDirs,
    files: files.map(({ path, bytes, mode }) => ({ path, bytes, mode })),
  };
}

/** Reads one bounded chunk and verifies consumed bytes against the pinned SHA-256 off-Main. */
function readBackupDownloadChunkSync(input: {
  readonly streamId: string;
  readonly fileIndex: number;
  readonly maxBytes: number;
}): FileWorkerBackupDownloadChunkResult {
  const session = activeBackupDownloadStreams.get(input.streamId);
  if (!session) {
    throw new WorkerTaskError('recovery_required', 'Workspace backup download stream is closed.');
  }
  const member = session.files[input.fileIndex];
  if (!member) {
    closeBackupDownloadStreamSync(input.streamId);
    throw new WorkerTaskError('invalid_request', 'Workspace backup download member out of range.');
  }
  const maxBytes = Math.max(1, Math.min(262_144, Math.floor(input.maxBytes)));
  try {
    if (session.openFileIndex !== input.fileIndex) {
      if (session.fd !== null) {
        closeSync(session.fd);
        session.fd = null;
      }
      const fd = openSync(
        member.fullPath,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
      );
      const before = fstatSync(fd, { bigint: true });
      if (!before.isFile() || before.nlink !== 1n || before.size !== BigInt(member.bytes)) {
        closeSync(fd);
        throw new WorkerTaskError(
          'recovery_required',
          `Workspace backup member changed before stream: ${member.path}`
        );
      }
      session.openFileIndex = input.fileIndex;
      session.fd = fd;
      session.before = before;
      session.hash = createHash('sha256');
      session.remaining = member.bytes;
      session.readTotal = 0;
    }

    const fd = session.fd!;
    const before = session.before!;
    const hash = session.hash!;
    let chunk: Uint8Array;
    if (session.remaining > 0) {
      const toRead = Math.min(maxBytes, session.remaining);
      const buf = Buffer.allocUnsafe(toRead);
      const bytesRead = readSync(fd, buf, 0, toRead, null);
      if (bytesRead === 0) {
        throw new WorkerTaskError(
          'recovery_required',
          `Workspace backup member truncated during stream: ${member.path}`
        );
      }
      const slice = bytesRead === toRead ? buf : buf.subarray(0, bytesRead);
      hash.update(slice);
      session.readTotal += bytesRead;
      session.remaining -= bytesRead;
      chunk = new Uint8Array(slice.buffer, slice.byteOffset, slice.byteLength);
    } else {
      chunk = new Uint8Array(0);
    }

    const done = session.remaining === 0;
    if (done) {
      const after = fstatSync(fd, { bigint: true });
      closeSync(fd);
      session.fd = null;
      session.openFileIndex = null;
      const digest = `sha256:${hash.digest('hex')}`;
      if (
        session.readTotal !== member.bytes ||
        before.dev !== after.dev ||
        before.ino !== after.ino ||
        before.mtimeNs !== after.mtimeNs ||
        before.ctimeNs !== after.ctimeNs ||
        before.size !== after.size ||
        after.nlink !== 1n ||
        digest !== member.sha256
      ) {
        throw new WorkerTaskError(
          'recovery_required',
          `Workspace backup member changed during stream: ${member.path}`
        );
      }
    }
    return { chunk, done };
  } catch (error) {
    closeBackupDownloadStreamSync(input.streamId);
    if (error instanceof WorkerTaskError) throw error;
    logRedactedErrorCause('workspace_backup_stream_failed', error);
    throw new WorkerTaskError(
      'recovery_required',
      error instanceof Error ? error.message : `Workspace backup stream failed: ${member.path}`,
      { cause: error }
    );
  }
}

/**
 * Reads the restored Workspace's active SQLite `workspace.settings/default`,
 * `workspace.data-sources/default`, and validates `supply.catalog/default` off-Main from the exact
 * placed generation database while the Storage Worker holds `withWorkspaceFreeze` (`537b87c3`).
 * Never accepts arbitrary paths and returns only the typed configuration documents needed to
 * install the live `RuntimeConfigSnapshot`.
 */
async function readRestoredWorkspaceSqlConfigAsync(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly generation: number;
}): Promise<FileWorkerRestoredWorkspaceSqlConfigResult> {
  const workspaceId = WorkspaceIdSchema.parse(input.workspaceId);
  if (!Number.isSafeInteger(input.generation) || input.generation < 1) {
    throw new WorkerTaskError(
      'recovery_required',
      'Restored Workspace SQLite configuration read requires a valid positive generation.'
    );
  }
  const liveRoot = workspaceLiveDir(input.dataRoot, workspaceId);
  assertCanonicalDirectory(liveRoot);
  const dbPath = workspaceGenerationPath(liveRoot, workspaceId, input.generation);
  try {
    return await withPrivateReadOnlyDatabase(dbPath, (tx) => {
      const readSql: ConfigSqlHandle = {
        get: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
          tx.get<T>(sql, ...params),
        all: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
          tx.all<T>(sql, ...params),
        run: () => {
          throw new WorkerTaskError(
            'recovery_required',
            'Restored Workspace SQLite configuration read is read-only.'
          );
        },
      };
      const identity = readWorkspaceIdentityInTx(tx, workspaceId);
      if (!identity || !identity.settingsHead) {
        throw new WorkerTaskError(
          'recovery_required',
          `Restored Workspace ${workspaceId} is missing an active SQLite identity or workspace.settings/default head.`
        );
      }
      const settingsHead = identity.settingsHead;
      const dataSourcesHead = readConfigHeadInTx(readSql, workspaceDataSourcesKindDescriptor, {
        scopeKind: 'workspace',
        ownerId: workspaceId,
        kind: 'workspace.data-sources',
        instanceId: 'default',
      });
      if (dataSourcesHead && (dataSourcesHead.removed || !dataSourcesHead.document)) {
        throw new WorkerTaskError(
          'recovery_required',
          `Restored Workspace ${workspaceId} has an invalid SQLite workspace.data-sources/default head.`
        );
      }
      const supplyProjection = projectSupplyToolResetInTx(tx, {
        kind: 'workspace',
        workspaceId,
      });
      if (!supplyProjection.available) {
        throw new WorkerTaskError(
          'recovery_required',
          `Restored Workspace ${workspaceId} has an unreadable SQLite supply.catalog/default head.`
        );
      }
      const supplyHead = readConfigHeadInTx(readSql, supplyCatalogKindDescriptor, {
        scopeKind: 'workspace',
        ownerId: workspaceId,
        kind: 'supply.catalog',
        instanceId: 'default',
      });
      if (supplyHead && (supplyHead.removed || !supplyHead.document)) {
        throw new WorkerTaskError(
          'recovery_required',
          `Restored Workspace ${workspaceId} has an invalid SQLite supply.catalog/default head.`
        );
      }
      let workspaceMcpCatalog: FileWorkerRestoredWorkspaceSqlConfigResult['workspaceMcpCatalog'] =
        null;
      if (supplyHead?.document) {
        const resourceCatalog = readSupplyCatalogDocumentInTx(readSql, {
          kind: 'workspace',
          workspaceId,
        });
        const bindings = new Map(
          resourceCatalog.mcp.bindings.map(({ entryId, revision }) => [entryId, revision])
        );
        const entryIdentities = new Map(
          resourceCatalog.mcp.entries.map(({ id, availability, currentVersionDigest }) => [
            id,
            { availability, currentVersionDigest, bindingRevision: bindings.get(id) ?? null },
          ])
        );
        workspaceMcpCatalog = {
          revisionId: supplyHead.revisionId,
          documentDigest: supplyHead.documentDigest,
          catalog: projectEffectiveWorkspaceMcpCatalog(resourceCatalog),
          entryIdentities,
        };
      }
      return {
        workspaceId,
        workspaceName: identity.name,
        generation: input.generation,
        workspaceSettings: {
          revisionId: settingsHead.revisionId,
          documentDigest: settingsHead.documentDigest,
          document: settingsHead.document,
        },
        workspaceDataSources: dataSourcesHead?.document
          ? {
              revisionId: dataSourcesHead.revisionId,
              documentDigest: dataSourcesHead.documentDigest,
              document: dataSourcesHead.document,
            }
          : null,
        workspaceMcpCatalog,
      };
    });
  } catch (error) {
    if (error instanceof WorkerTaskError) throw error;
    throw new WorkerTaskError(
      'recovery_required',
      error instanceof Error
        ? error.message
        : `Restored Workspace ${workspaceId} SQLite configuration could not be read.`,
      { cause: error }
    );
  }
}

export const workspaceFileHandlers = {
  'copy-workspace-for-export': copyWorkspaceForExport,
  'measure-workspace-export': measureWorkspaceExport,
  'write-workspace-export': writeWorkspaceExport,
  'open-workspace-export': openWorkspaceExport,
  'remove-staged-workspace-export': removeStagedWorkspaceExport,
  'list-staged-workspace-exports': listStagedWorkspaceExports,
  'estimate-workspace-backup': estimateWorkspaceBackupSync,
  'capture-workspace-backup': captureWorkspaceBackupAsync,
  'list-workspace-backups': listWorkspaceBackups,

  'remove-workspace-backup'(request: {
    readonly dataRoot: string;
    readonly workspaceId: string;
    readonly backupId: string;
  }) {
    const { dataRoot, workspaceId, backupId } = request;
    const bundle = `${workspaceBackupDir(dataRoot, workspaceId, backupId)}${sep}`;
    for (const { files } of activeBackupDownloadStreams.values())
      if (files.some(({ fullPath }) => fullPath.startsWith(bundle)))
        throw new WorkerTaskError('conflict', `Somebody is downloading the backup ${backupId}.`);
    removeBundle(backupsOf(dataRoot, workspaceId), backupId);
    return null;
  },

  'capture-data-root': captureDataRoot,
  'seal-data-root-backup': sealDataRootBackup,

  'verify-data-root-backup'(request: { readonly backupRoot: string }) {
    return verifyDataRootBackup(request.backupRoot);
  },

  'read-workspace-restore-copy'(request: { readonly input: RestoreCopyInput }) {
    return readRestoreCopy(request.input);
  },

  'read-closed-workspace-inventory'(request: { readonly input: ClosedWorkspaceInput }) {
    return readClosedWorkspaceInventory(request.input);
  },

  'find-workspace-damage'(request: {
    readonly includeWorkerLoss?: boolean;
    readonly dataRoot: string;
    readonly workspaceId: string;
    readonly sourceGeneration: number;
  }) {
    return findWorkspaceDamage(request);
  },

  'keep-workspace-as-found': keepWorkspaceAsFound,
  'verify-workspace-backup': verifyWorkspaceBackup,
  'stage-workspace-restore-tree': stageWorkspaceRestoreTreeAsync,
  'swap-workspace-restore-roots': swapWorkspaceRestoreRootsSync,
  'inspect-and-reverse-workspace-restore': inspectAndReverseWorkspaceRestoreSync,

  async 'verify-kept-workspace'(request: {
    readonly dataRoot: string;
    readonly workspaceId: string;
    readonly kept: FileWorkerKeptWorkspace;
  }) {
    const { dataRoot, workspaceId, kept } = request;
    // Before W1, only a kept copy bound to W7 can supply a temporary verification pin.
    if (!kept.admission)
      throw new WorkerTaskError('recovery_required', 'Missing restore admission.');
    const manifestDigest =
      kept.manifestDigest ??
      verifyServerWorkspaceBackupSealSync({
        bundleDir: workspaceBackupDir(dataRoot, workspaceId, kept.backupId),
        expectedBackupId: kept.backupId,
        expectedWorkspaceId: workspaceId,
        expectedDeploymentId: readDataRootLayoutMarker(dataRoot).deploymentId,
        expectedSourceGeneration: kept.sourceGeneration,
        expectedRequest: kept.admission.request,
        expectedPurposes: ['preservation'],
        mayBeAsFound: true,
      }).manifestDigest;
    await verifyKeptWorkspace({ dataRoot, workspaceId, kept: { ...kept, manifestDigest } });
    return { manifestDigest };
  },

  async 'retire-workspace-restore-slot'(request: FileWorkerRetireRestoreSlotInput) {
    await retireWorkspaceRestoreSlot(request);
    return { ok: true };
  },

  'scan-workspace-restore-slots'(request: { readonly dataRoot: string }) {
    return scanWorkspaceRestoreSlotsSync(request.dataRoot);
  },

  'list-workspace-restore-slots': listWorkspaceRestoreSlotsSync,
  'verify-placed-workspace-restore': verifyPlacedWorkspaceRestore,

  'find-unsupported-workspace-record'(request: {
    readonly dataRoot: string;
    readonly workspaceId: string;
  }) {
    return findUnsupportedWorkspaceRecord(request.dataRoot, request.workspaceId);
  },

  'read-restored-workspace-sql-config': readRestoredWorkspaceSqlConfigAsync,
  'prepare-backup-download-stream': prepareBackupDownloadStream,
  'read-backup-download-chunk': readBackupDownloadChunkSync,

  'close-backup-download-stream'(request: { readonly streamId: string }) {
    closeBackupDownloadStreamSync(request.streamId);
    return { ok: true };
  },

  'remove-unused-deletion-copies': removeUnusedDeletionCopies,
  'seal-workspace-deletion-closure': sealWorkspaceDeletionClosure,
  'remove-deleted-workspace': removeDeletedWorkspace,

  'inspect-data-root-backup-posture'(request: {
    readonly dataRoot: string;
    readonly deploymentId: string;
  }) {
    return summarizeDataRootBackups(request.dataRoot, request.deploymentId);
  },

  'inspect-workspace-backup-posture'(request: {
    readonly dataRoot: string;
    readonly workspaceId: string;
  }) {
    return inspectWorkspaceBackupPosture(request.dataRoot, request.workspaceId);
  },
};
