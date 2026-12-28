import { execFile } from 'node:child_process';
import { createHash, type Hash, randomUUID } from 'node:crypto';
import {
  type BigIntStats,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  writeSync,
} from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { parentPort } from 'node:worker_threads';
import {
  parseWorkspaceDataSourceCatalog,
  UserConfigSchema,
  WorkspaceConfigSchema,
} from '@openkit/config-schema';
import {
  allocateEntityId,
  compareCodeUnits,
  KnowledgeBaseIdSchema,
  readRetainedV1,
  WorkspaceIdSchema,
  writeRetainedV1,
} from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import {
  assertCanonicalDirectory,
  createPrivateMetadataDirectory,
  makePrivateTreeDirectory,
  measureCanonicalFile,
  measureDerivedTreeBytes,
  readCanonicalTextFile,
  removeKnowledgePackageFilesSync,
  removePrivateTree,
  STORAGE_LIMITS,
  syncCanonicalDirectory,
  syncCanonicalTreeAsync,
  writeCanonicalFileAtomic,
  writePrivateMetadataText,
  writePrivateTreeFile,
} from '@openkit/storage';
import { applyEdits, modify } from 'jsonc-parser';
import { ZodError } from 'zod';
import {
  parseLoadedResourceCatalogText,
  projectEffectiveWorkspaceMcpCatalog,
} from '../catalog/resource-catalog.js';
import {
  readSupplyCatalogDocumentInTx,
  supplyCatalogKindDescriptor,
} from '../catalog/supply-catalog-sql.js';
import { projectSupplyToolResetInTx } from '../catalog/supply-copy.js';
import { classifyDataRootConfigAuthority } from '../config/boot-config.js';
import { workspaceDataSourcesKindDescriptor } from '../config/config-kind-descriptors.js';
import type { ConfigSqlHandle } from '../config/config-spine-contract.js';
import { readConfigHeadInTx } from '../config/config-spine-sql.js';
import { parseJsoncObject } from '../config/jsonc.js';
import { creationManagedKnowledgeMount, readKnowledgeMounts } from '../config/knowledge-base.js';
import {
  deleteConfigFileSync,
  listConfigFilesSync,
  readConfigFileSync,
  readConfigTreeSync,
  saveConfigFileSync,
} from '../config/runtime-config-file-ops.js';
import { projectExcerptMessage, projectToolMessage } from '../history/history-message-search.js';
import { decodeItemBody } from '../history/history-records.js';
import type { WorkSources } from '../history/source-lineage-read.js';
import { pageBytesContainCredentialPattern } from '../knowledge/credential-review.js';
import {
  isKnowledgePackagePath,
  type KnowledgePackageFile,
  verifyKnowledgePackageFormat,
  writeKnowledgePackageFormat,
} from '../knowledge/knowledge-package/format.js';
import { remintKnowledgePackage } from '../knowledge/knowledge-package-remint.js';
import { admitMemoryPageSources } from '../knowledge/memory-page-sources.js';
import {
  findIntroducingCommitsStreaming,
  KnowledgeNotebook,
  validateNotebookFiles,
} from '../knowledge/notebook.js';
import { attributeNotebookPages } from '../knowledge/notebook-edit.js';
import { NotebookError } from '../knowledge/notebook-error.js';
import { type NotebookIdentity, readNotebookOrigins } from '../knowledge/notebook-origins.js';
import { readNotebookPage } from '../knowledge/notebook-page-read.js';
import {
  pageDigest,
  validateNotebookCandidate,
  validateNotebookCandidateAsync,
} from '../knowledge/notebook-validation.js';
import {
  extractOkfGenerated,
  extractOkfSourceReferences,
  parseOkfDocument,
  parseScopeKnowledgeSchema,
} from '../knowledge/okf.js';
import { computeSuppressionImpact } from '../knowledge/suppression-impact.js';
import {
  findAgentEnvironmentPackageSnapshotInWorker,
  listExportableAgentEnvironmentPackageSnapshotsInWorker,
  readAgentEnvironmentPackageSnapshotByIdInWorker,
  recordAgentEnvironmentPackageSnapshotInWorker,
  serializeAepSnapshotRecord,
} from '../runtime/aep-snapshot-worker-ops.js';
import {
  AgentEnvironmentSnapshotPreparationError,
  AgentEnvironmentSnapshotReadError,
} from '../runtime/agent-environment-snapshot-errors.js';
import { readWorkerTranscript } from '../runtime/worker-transcript-reading.js';
import { containsQueryInFields, parseSearchQuery } from '../search-text.js';
import { runVaultStep, type VaultStepAnswer } from '../vault/vault-steps.js';
import {
  sealDataRootBackup,
  summarizeDataRootBackups,
  verifyDataRootBackup,
} from '../workspace/data-root-backup.js';
import { captureDataRoot } from '../workspace/data-root-capture.js';
import {
  verifyServerWorkspaceBackupSealSync,
  WORKSPACE_BACKUP_MANIFEST_FILE,
  WORKSPACE_BACKUP_SEAL_FILE,
  workspaceBackupDir,
} from '../workspace/workspace-backup-bundle.js';
import {
  captureWorkspaceBackupAsync,
  estimateWorkspaceBackupSync,
  verifyWorkspaceBackup,
} from '../workspace/workspace-backup-files.js';
import {
  backupsOf,
  inspectWorkspaceBackupPosture,
  listWorkspaceBackups,
  removeBundle,
} from '../workspace/workspace-backup-shelf.js';
import {
  findWorkspaceDamage,
  keepWorkspaceAsFound,
  verifyKeptWorkspace,
} from '../workspace/workspace-damage.js';
import {
  removeDeletedWorkspace,
  removeUnusedDeletionCopies,
  sealWorkspaceDeletionClosure,
} from '../workspace/workspace-deletion-files.js';
import {
  copyWorkspaceForExport,
  listStagedWorkspaceExports,
  measureWorkspaceExport,
  openWorkspaceExport,
  removeStagedWorkspaceExport,
  writeWorkspaceExport,
} from '../workspace/workspace-export-files.js';
import {
  inspectAndReverseWorkspaceRestoreSync,
  listWorkspaceRestoreSlotsSync,
  retireWorkspaceRestoreSlot,
  scanWorkspaceRestoreSlotsSync,
  stageWorkspaceRestoreTreeAsync,
  swapWorkspaceRestoreRootsSync,
  verifyPlacedWorkspaceRestore,
} from '../workspace/workspace-restore-files.js';
import {
  readClosedWorkspaceInventory,
  readRestoreCopy,
} from '../workspace/workspace-restore-inventory.js';
import { CONTENT_BODY_LIMITS, contentMount } from './content-body.js';
import { WorkerTaskError } from './file-worker-error.js';
import type {
  FileWorkerBackupDownloadChunkResult,
  FileWorkerBackupDownloadPlan,
  FileWorkerDerivedTextInput,
  FileWorkerDerivedTextOutcome,
  FileWorkerInstallPackageFilesResult,
  FileWorkerKnowledgeSearchMatch,
  FileWorkerMatchedHistoryItem,
  FileWorkerMessage,
  FileWorkerNotebookListPage,
  FileWorkerNotebookRefusal,
  FileWorkerNotebookValidation,
  FileWorkerReply,
  FileWorkerRequest,
  FileWorkerRestoredWorkspaceSqlConfigResult,
  FileWorkerStoredNotebook,
  FileWorkerStoredNotebookPage,
  FileWorkerSyncWorkspaceConfigResult,
  RawWorkspaceConfigFiles,
} from './file-worker-protocol.js';
import {
  findUnsupportedWorkspaceRecord,
  readDataRootLayoutMarker,
  workspaceGenerationPath,
  workspaceLiveDir,
} from './fs-layout.js';
import { readImmutableContentBytes } from './immutable-content-read.js';
import { withPrivateReadOnlyDatabase } from './migrate.js';
import { atomicWrite, syncInstalledFile } from './stored-trees.js';
import { readWorkspaceIdentityInTx } from './workspace-identity-read.js';
import {
  editWorkspaceSettings,
  readWorkspaceSettings,
  type WorkspaceSettingsEdit,
} from './workspace-settings-file.js';

const WORKER_STORAGE_ERRNO_CODES = new Set([
  'EACCES',
  'EAGAIN',
  'EBUSY',
  'EDQUOT',
  'EIO',
  'EMFILE',
  'ENFILE',
  'ENOENT',
  'ENOMEM',
  'ENOSPC',
  'EPERM',
  'EROFS',
]);

function isWorkerLocalStorageFailure(error: unknown): boolean {
  if (error instanceof AggregateError) return true;
  if (!error || typeof error !== 'object') return false;
  const code = (error as NodeJS.ErrnoException).code;
  return typeof code === 'string' && WORKER_STORAGE_ERRNO_CODES.has(code);
}

/**
 * Copies, verifies, and durably syncs Knowledge package raw originals plus their full newly
 * created ancestor directory chain and existing parent directory before SQLite publication.
 */
export function installPackageFilesSync(
  request: {
    readonly workspaceRoot: string;
    readonly files: readonly {
      readonly relativePath: string;
      readonly sourcePath: string;
      readonly expectedByteLength: number;
      readonly expectedDigest: string;
    }[];
  },
  ops?: {
    readonly syncFile?: (filePath: string) => void;
    readonly syncDirectory?: (dirPath: string) => void;
  }
): FileWorkerInstallPackageFilesResult {
  const syncFile = ops?.syncFile ?? syncInstalledFile;
  const syncDirectory =
    ops?.syncDirectory ?? ((dirPath: string) => syncCanonicalDirectory(dirPath));
  const copied: string[] = [];
  const createdDirectories = new Set<string>();
  const dirsToSync = new Set<string>();
  let totalBytesWritten = 0;
  const rootResolved = resolve(request.workspaceRoot);
  try {
    for (const item of request.files) {
      const target = resolve(rootResolved, item.relativePath);
      const rel = relative(rootResolved, target);
      if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
        return {
          ok: false,
          copied,
          createdDirectories: [...createdDirectories],
          totalBytesWritten,
          code: 'invalid_request',
          message: 'Package file target escapes Workspace root.',
        };
      }
      let parent = dirname(target);
      while (!existsSync(parent)) {
        createdDirectories.add(parent);
        parent = dirname(parent);
      }
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      copyFileSync(item.sourcePath, target, constants.COPYFILE_EXCL);
      copied.push(target);
      const measured = measureCanonicalFile(target);
      totalBytesWritten += measured.byteLength;
      if (
        measured.byteLength !== item.expectedByteLength ||
        measured.contentDigest !== item.expectedDigest
      ) {
        return {
          ok: false,
          copied,
          createdDirectories: [...createdDirectories],
          totalBytesWritten,
          code: 'invalid_request',
          message: 'Installed Knowledge package original failed integrity check.',
        };
      }
      syncFile(target);
      dirsToSync.add(dirname(target));
    }
    for (const dir of createdDirectories) {
      dirsToSync.add(dir);
      dirsToSync.add(dirname(dir));
    }
    const orderedDirs = [...dirsToSync].sort(
      (a, b) => b.length - a.length || compareCodeUnits(a, b)
    );
    for (const dir of orderedDirs) {
      syncDirectory(dir);
    }
    return {
      ok: true,
      copied,
      createdDirectories: [...createdDirectories],
      totalBytesWritten,
    };
  } catch (error: unknown) {
    return {
      ok: false,
      copied,
      createdDirectories: [...createdDirectories],
      totalBytesWritten,
      code: 'io_error',
      message: error instanceof Error ? error.message : 'Package original install failed.',
    };
  }
}

function digestOf(bytes: Uint8Array): string {
  return `sha256:${sha256Hex(bytes)}`;
}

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
 * Reads and validates one Workspace's configuration and catalog files strictly off-Main
 * (review2-n1-b3b95754f A1) so Main-thread restore refresh performs zero filesystem I/O.
 */
function readWorkspaceConfigFilesSync(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly rootDir?: string | undefined;
}): RawWorkspaceConfigFiles {
  const workspaceId = WorkspaceIdSchema.parse(input.workspaceId);
  const sourceRoot = input.rootDir ?? workspaceLiveDir(input.dataRoot, workspaceId);
  const liveRoot = workspaceLiveDir(input.dataRoot, workspaceId);
  assertCanonicalDirectory(sourceRoot);

  const configDir = join(sourceRoot, 'config');
  assertCanonicalDirectory(configDir);
  const wsConfigAbs = join(configDir, 'workspace.jsonc');
  const wsConfigStat = lstatSync(wsConfigAbs, { throwIfNoEntry: false });
  if (!wsConfigStat || !wsConfigStat.isFile() || wsConfigStat.isSymbolicLink()) {
    throw new WorkerTaskError(
      'recovery_required',
      'Restored Workspace configuration file is missing or unsafe.'
    );
  }
  const wsConfigText = readCanonicalTextFile(wsConfigAbs);
  const parsedWs = parseJsoncObject(wsConfigText, wsConfigAbs);
  const validatedWs = readRetainedV1(parsedWs, (record) => WorkspaceConfigSchema.safeParse(record));
  if (!validatedWs.success) {
    throw new WorkerTaskError(
      'recovery_required',
      'Restored Workspace configuration failed schema validation.'
    );
  }

  let dataSources: RawWorkspaceConfigFiles['dataSources'] = null;
  const dsAbs = join(configDir, 'data-sources.jsonc');
  const dsStat = lstatSync(dsAbs, { throwIfNoEntry: false });
  if (dsStat) {
    if (!dsStat.isFile() || dsStat.isSymbolicLink()) {
      throw new WorkerTaskError(
        'recovery_required',
        'Restored Workspace data-sources configuration is unsafe.'
      );
    }
    const dsText = readCanonicalTextFile(dsAbs);
    parseWorkspaceDataSourceCatalog(parseJsoncObject(dsText, dsAbs));
    dataSources = {
      path: join(liveRoot, 'config', 'data-sources.jsonc'),
      content: dsText,
    };
  }

  let resourceCatalog: RawWorkspaceConfigFiles['resourceCatalog'] = null;
  const catalogDir = join(sourceRoot, 'catalog');
  const catalogDirStat = lstatSync(catalogDir, { throwIfNoEntry: false });
  if (catalogDirStat) {
    if (!catalogDirStat.isDirectory() || catalogDirStat.isSymbolicLink()) {
      throw new WorkerTaskError(
        'recovery_required',
        'Restored Workspace catalog directory is unsafe.'
      );
    }
    assertCanonicalDirectory(catalogDir);
    const catalogAbs = join(catalogDir, 'catalog.json');
    const catalogStat = lstatSync(catalogAbs, { throwIfNoEntry: false });
    if (catalogStat) {
      if (!catalogStat.isFile() || catalogStat.isSymbolicLink()) {
        throw new WorkerTaskError(
          'recovery_required',
          'Restored Workspace catalog document is unsafe.'
        );
      }
      const catalogText = readCanonicalTextFile(catalogAbs);
      parseLoadedResourceCatalogText(catalogText, { kind: 'workspace', workspaceId });
      resourceCatalog = {
        path: join(liveRoot, 'catalog', 'catalog.json'),
        content: catalogText,
      };
    }
  }

  return {
    workspaceId,
    workspaceConfig: {
      path: join(liveRoot, 'config', 'workspace.jsonc'),
      content: wsConfigText,
    },
    dataSources,
    resourceCatalog,
  };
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

/**
 * Projects the settings that a committed `workspace.update` changed into `config/workspace.jsonc` strictly AFTER
 * SQLite commits the Workspace row and receipt (review2-primary-509540216 A1, S-5). Uses a
 * compare-and-swap check on `expectedBaseDigest` so a stale caller can never overwrite a later
 * update or direct authored configuration edit.
 */
function syncWorkspaceConfigSync(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly edit: WorkspaceSettingsEdit;
  readonly expectedBaseDigest: string;
}): FileWorkerSyncWorkspaceConfigResult {
  const workspaceId = WorkspaceIdSchema.parse(input.workspaceId);
  const wsRoot = workspaceLiveDir(input.dataRoot, workspaceId);
  assertCanonicalDirectory(wsRoot);
  const settings = readWorkspaceSettings(wsRoot);
  if (sha256Hex(settings.text) !== input.expectedBaseDigest)
    return { synced: false, reason: 'base-changed' };
  return { synced: true, changed: editWorkspaceSettings(settings, input.edit) };
}

/** Makes a directory, and makes each new entry on the way to it durable. */
function makeDirectory(directory: string): void {
  const created = mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (created === undefined) return;
  const last = dirname(created);
  for (let current = directory; current !== last; ) {
    current = dirname(current);
    syncCanonicalDirectory(current);
  }
}

/** Stores a file that must not exist yet. */
function createFile(path: string, content: Uint8Array): void {
  try {
    writeCanonicalFileAtomic(path, content, content.byteLength, undefined, undefined, 'create');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    throw new WorkerTaskError('conflict', 'A file with this name is stored already.', {
      cause: error,
    });
  }
}

/** The failure of a derived tree that holds something else than plain files and directories. */
class DerivedTreeError extends WorkerTaskError {
  constructor() {
    super('recovery_required', 'Derived files could not be measured safely.');
  }
}

/** One part of a derived text. No text lies in memory a second time as a whole. */
const DERIVED_TEXT_PART_BYTES = 16 * 1024;

/** The parts of a text as UTF-8. A character of two code units stays in one part. */
function* derivedTextParts(text: string): Generator<Buffer> {
  for (let offset = 0; offset < text.length; ) {
    let end = Math.min(text.length, offset + DERIVED_TEXT_PART_BYTES / 4);
    const last = text.charCodeAt(end - 1);
    if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--;
    const part = text.slice(offset, end);
    const bytes = Buffer.from(part);
    if (bytes.toString('utf8') !== part)
      throw new WorkerTaskError('invalid_request', 'The text has no UTF-8 form.');
    yield bytes;
    offset = end;
  }
}

/** The disk or the process has no room for the file. A name that is taken counts as no room, too. */
const NO_ROOM = ['ENOSPC', 'EDQUOT', 'EFBIG', 'EMFILE', 'ENFILE', 'EEXIST'];

/** Writes and verifies one derived text file inside an already-created private directory. */
async function writeOneDerivedText(
  directory: string,
  file: FileWorkerDerivedTextInput,
  deadlineAt: number,
  signal: AbortSignal
): Promise<void> {
  signal.throwIfAborted();
  if (Date.now() > deadlineAt)
    throw new WorkerTaskError('storage_capacity_unavailable', 'The write took too long.');
  const digest = createHash('sha256');
  let written = 0;
  try {
    await writePrivateTreeFile({
      path: join(directory, file.name),
      source: Readable.from(derivedTextParts(file.text), { objectMode: true, highWaterMark: 1 }),
      signal,
      cancellationMessage: 'The write of a derived text was stopped.',
      onChunk: (bytes) => {
        if (Date.now() > deadlineAt)
          throw new WorkerTaskError('storage_capacity_unavailable', 'The write took too long.');
        digest.update(bytes);
      },
      onWritten: (count) => {
        written += count;
      },
      validate: () => {
        if (written !== file.byteLength || digest.digest('hex') !== file.contentDigest)
          throw new WorkerTaskError('conflict', 'The text is not the one that was named.');
      },
    });
  } catch (error) {
    signal.throwIfAborted();
    if (NO_ROOM.includes((error as NodeJS.ErrnoException).code ?? '')) {
      throw new WorkerTaskError('storage_capacity_unavailable', 'There is no room for the text.', {
        cause: error,
      });
    }
    throw error;
  }
}

async function writeDerivedText(
  request: Extract<FileWorkerRequest, { kind: 'write-derived-text' }>
): Promise<void> {
  try {
    await makePrivateTreeDirectory(request.directory);
  } catch (error) {
    if (NO_ROOM.includes((error as NodeJS.ErrnoException).code ?? '')) {
      throw new WorkerTaskError('storage_capacity_unavailable', 'There is no room for the text.', {
        cause: error,
      });
    }
    throw error;
  }
  await writeOneDerivedText(
    request.directory,
    request,
    request.deadlineAt,
    new AbortController().signal
  );
}

async function writeDerivedTexts(
  request: Extract<FileWorkerRequest, { kind: 'write-derived-texts' }>,
  signal: AbortSignal
): Promise<{ readonly results: readonly FileWorkerDerivedTextOutcome[] }> {
  signal.throwIfAborted();
  if (request.files.length === 0) return { results: [] };
  try {
    await makePrivateTreeDirectory(request.directory);
  } catch (error) {
    if (NO_ROOM.includes((error as NodeJS.ErrnoException).code ?? '')) {
      return {
        results: request.files.map(() => ({
          ok: false as const,
          code: 'storage_capacity_unavailable' as const,
        })),
      };
    }
    throw error;
  }
  const results: FileWorkerDerivedTextOutcome[] = [];
  for (let index = 0; index < request.files.length; index++) {
    signal.throwIfAborted();
    const file = request.files[index]!;
    try {
      await writeOneDerivedText(request.directory, file, request.deadlineAt, signal);
      results.push({ ok: true });
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof WorkerTaskError && error.code === 'storage_capacity_unavailable') {
        results.push({ ok: false, code: 'storage_capacity_unavailable' });
      } else {
        throw error;
      }
    }
    if (index % 16 === 15) {
      await setImmediate();
      signal.throwIfAborted();
    }
  }
  return { results };
}

async function readRegularFileNoFollow(filePath: string, maxBytes?: number): Promise<Buffer> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === 'ENOENT') {
      throw new WorkerTaskError('not_found', 'File not found.', { cause: error });
    }
    logRedactedErrorCause('file_open_failed', error);
    throw new WorkerTaskError('recovery_required', 'File could not be opened safely.', {
      cause: error,
    });
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) {
      throw new WorkerTaskError('recovery_required', 'Target is not a regular file.');
    }
    if (maxBytes !== undefined && stats.size > maxBytes) {
      throw new WorkerTaskError('recovery_required', 'File exceeds maximum allowed size.');
    }
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

const PAGE_ORIGIN_CACHE_LIMIT = 128;
const PINNED_PAGE_REVISION_LIMIT = 100;
const NO_WORK: WorkSources = { threadIds: [], turnIds: [], itemIds: [] };

type ListedPageOrigins = readonly { readonly path: string; readonly origins: WorkSources }[];

const pageOriginCache = new Map<string, ListedPageOrigins>();
const pageOriginReads = new Map<string, Promise<ListedPageOrigins>>();

/** A page id, as the notebook stores it: the path without `.md`. */
function isNotebookPageId(id: string): boolean {
  return (
    Buffer.byteLength(id) <= 240 &&
    id.split('/').every((part) => /^[a-z0-9][a-z0-9._-]{0,63}$/.test(part))
  );
}

function pageOriginKey(repoPath: string, revision: string, identity: NotebookIdentity): string {
  const scope = createHash('sha256').update(identity.scopeSchemaText).digest('hex');
  const owner = JSON.stringify(identity.ownerScope);
  return `${resolve(repoPath)}\0${revision}\0${identity.knowledgeBaseId}\0${owner}\0${scope}`;
}

/** The same pages `list-notebook-pages` returns, without their bytes or digests. */
async function readListedPageOrigins(input: {
  readonly repoPath: string;
  readonly revision: string;
  readonly identity: NotebookIdentity;
}): Promise<ListedPageOrigins> {
  const notebook = new KnowledgeNotebook({
    repositoryPath: input.repoPath,
    selectedRevision: input.revision,
  });
  const objects = await notebook.objectsAsync(input.revision);
  const paths = Object.keys(objects).filter(
    (path) => !path.startsWith('@sources/') && !['index.md', 'log.md'].includes(basename(path))
  );
  const [listed] = await readNotebookOrigins(notebook, input.identity, [
    { before: null, after: input.revision, paths },
  ]);
  const origins = new Map((listed?.texts ?? []).map(({ path, after }) => [path, after]));
  return paths
    .map((path) => ({ path, origins: origins.get(path) ?? NO_WORK }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/**
 * Paths and origins of one published revision. They never change, so a later call reuses them
 * after a check that the revision is still in the repository. A failed read is not kept.
 */
function listedPageOrigins(input: {
  readonly repoPath: string;
  readonly revision: string;
  readonly identity: NotebookIdentity;
}): Promise<ListedPageOrigins> {
  const key = pageOriginKey(input.repoPath, input.revision, input.identity);
  const cached = pageOriginCache.get(key);
  if (cached) {
    const notebook = new KnowledgeNotebook({
      repositoryPath: input.repoPath,
      selectedRevision: input.revision,
    });
    return notebook.inspectRevisionAsync(input.revision).then(
      () => {
        pageOriginCache.delete(key);
        pageOriginCache.set(key, cached);
        return cached;
      },
      (error: unknown) => {
        pageOriginCache.delete(key);
        throw error;
      }
    );
  }
  const pending = pageOriginReads.get(key);
  if (pending) return pending;
  const read = readListedPageOrigins(input).then((pages) => {
    pageOriginCache.set(key, pages);
    while (pageOriginCache.size > PAGE_ORIGIN_CACHE_LIMIT) {
      const oldest = pageOriginCache.keys().next().value;
      if (oldest === undefined) break;
      pageOriginCache.delete(oldest);
    }
    return pages;
  });
  pageOriginReads.set(key, read);
  return read.finally(() => {
    pageOriginReads.delete(key);
  });
}

/** The newest matching text of one page, without the other pages of those revisions. */
async function readPinnedNotebookPage(input: {
  readonly repoPath: string;
  readonly revision: string;
  readonly identity: NotebookIdentity;
  readonly objectId: string;
  readonly contentDigest: string;
}): Promise<{ readonly content: string | null; readonly origins: WorkSources | null }> {
  if (!isNotebookPageId(input.objectId)) return { content: null, origins: null };
  const path = `${input.objectId}.md`;
  const notebook = new KnowledgeNotebook({
    repositoryPath: input.repoPath,
    selectedRevision: input.revision,
  });
  const revisions = (await notebook.revisionsOfPageAsync(input.revision, path)).slice(
    0,
    PINNED_PAGE_REVISION_LIMIT
  );
  for (const revision of revisions) {
    const content = (await notebook.readContentAsync(revision, [path]))[path];
    if (content === undefined || pageDigest(content) !== input.contentDigest) continue;
    const [listed] = await readNotebookOrigins(notebook, input.identity, [
      { before: null, after: revision, paths: [path] },
    ]);
    const text = listed?.texts.find((item) => item.path === path);
    return { content, origins: text?.after ?? NO_WORK };
  }
  return { content: null, origins: null };
}

/** Keeps the refusal of an owner apart from a failure of this worker. */
function orRefusal<T>(work: () => T): T | FileWorkerNotebookRefusal {
  try {
    return work();
  } catch (error) {
    if (error instanceof NotebookError) return { refused: error.code };
    if (error instanceof ZodError) return { refused: 'invalid_request' };
    throw error;
  }
}

async function handleRequest(request: FileWorkerRequest, signal: AbortSignal): Promise<unknown> {
  switch (request.kind) {
    case 'exists':
      return { exists: existsSync(request.path) };

    case 'sync-tree':
      await syncCanonicalTreeAsync(request.path);
      return { ok: true };

    case 'read-text': {
      if (request.optional && !existsSync(request.path)) {
        return { exists: false, text: null };
      }
      const bytes = await readRegularFileNoFollow(request.path, STORAGE_LIMITS.contentBytes);
      try {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        return { exists: true, text };
      } catch (error) {
        throw new WorkerTaskError('recovery_required', 'File is not valid UTF-8.', {
          cause: error,
        });
      }
    }

    case 'read-verified': {
      const contentRoot = resolve(request.root);
      if (isAbsolute(request.relativePath)) {
        throw new WorkerTaskError(
          'recovery_required',
          'Relative content path must not be absolute.'
        );
      }
      const filePath = resolve(contentRoot, request.relativePath);
      const rel = relative(contentRoot, filePath);
      if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
        throw new WorkerTaskError('recovery_required', 'Content path escapes root.');
      }
      const parentDir = dirname(filePath);
      let resolvedRoot: string;
      let resolvedParent: string;
      try {
        [resolvedRoot, resolvedParent] = await Promise.all([
          realpath(contentRoot),
          realpath(parentDir),
        ]);
      } catch (error) {
        logRedactedErrorCause('content_directory_unverified', error);
        throw new WorkerTaskError('recovery_required', 'Content directory cannot be verified.', {
          cause: error,
        });
      }
      if (resolvedRoot !== contentRoot || resolvedParent !== parentDir) {
        throw new WorkerTaskError('recovery_required', 'Content directory symlink mismatch.');
      }
      const bytes = await readRegularFileNoFollow(
        filePath,
        request.maxBytes ?? STORAGE_LIMITS.contentBytes
      );
      if (
        request.expectedByteLength !== undefined &&
        bytes.byteLength !== request.expectedByteLength
      ) {
        throw new WorkerTaskError('recovery_required', 'Content byte length mismatch.');
      }
      if (request.expectedDigest !== undefined && digestOf(bytes) !== request.expectedDigest) {
        throw new WorkerTaskError('recovery_required', 'Content digest mismatch.');
      }
      return { bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) };
    }

    case 'write-atomic': {
      const targetDir = dirname(request.path);
      if (request.createDirs !== false) {
        makeDirectory(targetDir);
      }
      if (request.createOnly) createFile(request.path, request.bytes);
      else atomicWrite(request.path, request.bytes);
      if (request.dirSync !== false) {
        syncCanonicalDirectory(targetDir);
      }
      return { byteLength: request.bytes.byteLength, digest: digestOf(request.bytes) };
    }

    case 'write-content-verified': {
      const targetDir = dirname(request.path);
      if (request.createDirs !== false) {
        makeDirectory(targetDir);
      }
      if (existsSync(request.path)) {
        const existing = await readRegularFileNoFollow(request.path, STORAGE_LIMITS.contentBytes);
        if (digestOf(existing) !== request.expectedDigest) {
          throw new WorkerTaskError(
            'recovery_required',
            'Existing immutable content digest mismatch.'
          );
        }
        return { existed: true, byteLength: existing.byteLength, digest: request.expectedDigest };
      }
      atomicWrite(request.path, request.bytes);
      syncCanonicalDirectory(targetDir);
      return {
        existed: false,
        byteLength: request.bytes.byteLength,
        digest: request.expectedDigest,
      };
    }

    case 'ensure-workspace-kb-config': {
      const { workspaceRoot, workspaceId, preferredKnowledgeBaseId } = request;
      const configPath = join(workspaceRoot, 'config', 'workspace.jsonc');
      const repoPath = join(workspaceRoot, 'knowledge', 'notebook.git');
      const dataRoot = dirname(dirname(workspaceRoot));
      const rootAuthority = classifyDataRootConfigAuthority(dataRoot);
      if (rootAuthority === 'unconverted-mixed') {
        throw new WorkerTaskError(
          'recovery_required',
          'Refusing Workspace Knowledge configuration update on an unconverted mixed Data Root.'
        );
      }
      if (!existsSync(configPath)) {
        const kbId =
          preferredKnowledgeBaseId !== undefined
            ? KnowledgeBaseIdSchema.parse(preferredKnowledgeBaseId)
            : allocateEntityId('kb');
        if (rootAuthority === 's2-sqlite') {
          return { knowledgeBaseId: kbId };
        }
        const configDir = dirname(configPath);
        mkdirSync(configDir, { recursive: true, mode: 0o700 });
        const document = writeRetainedV1({
          workspace: {
            name: workspaceId,
            defaultKnowledgeBaseId: kbId,
            knowledgeMounts: [creationManagedKnowledgeMount(kbId)],
          },
        });
        atomicWrite(configPath, `${JSON.stringify(document, null, 2)}\n`);
        syncCanonicalDirectory(configDir);
        return { knowledgeBaseId: kbId };
      }
      const raw = readCanonicalTextFile(configPath);
      const parsed = readRetainedV1(parseJsoncObject(raw, configPath), (record) =>
        WorkspaceConfigSchema.parse(record)
      );
      const existingId = parsed.workspace.defaultKnowledgeBaseId;
      const existingMounts = parsed.workspace.knowledgeMounts;
      if (existingId !== undefined) {
        const retained = KnowledgeBaseIdSchema.parse(existingId);
        if (existingMounts !== undefined) {
          return { knowledgeBaseId: retained };
        }
        const sourcesRoot = join(workspaceRoot, 'sources');
        const hasLegacySources = existsSync(sourcesRoot) && readdirSync(sourcesRoot).length > 0;
        if (existsSync(repoPath) || hasLegacySources) {
          throw new WorkerTaskError(
            'recovery_required',
            'Orphaned Knowledge storage without mounts.'
          );
        }
        const mounted = applyEdits(
          raw,
          modify(raw, ['workspace', 'knowledgeMounts'], [creationManagedKnowledgeMount(retained)], {
            formattingOptions: { insertSpaces: true, tabSize: 2 },
          })
        );
        readRetainedV1(parseJsoncObject(mounted, configPath), (record) =>
          WorkspaceConfigSchema.parse(record)
        );
        atomicWrite(configPath, mounted);
        syncCanonicalDirectory(dirname(configPath));
        return { knowledgeBaseId: retained };
      }
      const sourcesRoot = join(workspaceRoot, 'sources');
      const hasLegacySources = existsSync(sourcesRoot) && readdirSync(sourcesRoot).length > 0;
      if (existsSync(repoPath) || hasLegacySources) {
        throw new WorkerTaskError(
          'recovery_required',
          'Orphaned Knowledge storage without defaultKnowledgeBaseId.'
        );
      }
      const kbId =
        preferredKnowledgeBaseId !== undefined
          ? KnowledgeBaseIdSchema.parse(preferredKnowledgeBaseId)
          : allocateEntityId('kb');
      const bound = applyEdits(
        raw,
        modify(raw, ['workspace', 'defaultKnowledgeBaseId'], kbId, {
          formattingOptions: { insertSpaces: true, tabSize: 2 },
        })
      );
      const updated = applyEdits(
        bound,
        modify(bound, ['workspace', 'knowledgeMounts'], [creationManagedKnowledgeMount(kbId)], {
          formattingOptions: { insertSpaces: true, tabSize: 2 },
        })
      );
      readRetainedV1(parseJsoncObject(updated, configPath), (record) =>
        WorkspaceConfigSchema.parse(record)
      );
      atomicWrite(configPath, updated);
      syncCanonicalDirectory(dirname(configPath));
      return { knowledgeBaseId: kbId };
    }

    case 'search-knowledge-pages': {
      signal.throwIfAborted();
      if (!existsSync(request.repoPath)) {
        return { matches: [] satisfies readonly FileWorkerKnowledgeSearchMatch[] };
      }
      const parsedQuery = parseSearchQuery(request.query);
      if (!parsedQuery.ok || parsedQuery.query.terms.length === 0) {
        return { matches: [] satisfies readonly FileWorkerKnowledgeSearchMatch[] };
      }
      const notebook = await new KnowledgeNotebook({
        repositoryPath: request.repoPath,
        selectedRevision: request.revision,
      }).withPreparedReadsAsync([request.revision], { sources: true }, signal);
      signal.throwIfAborted();
      const snapshot = await notebook.readRevisionWithSourcesAsync(request.revision, {
        sources: false,
      });
      const searchable: {
        readonly id: string;
        readonly title: string;
        readonly matched: boolean;
      }[] = [];
      const preloadedSources = new Map<string, readonly string[]>();
      let scanned = 0;
      for (const [pagePath, content] of Object.entries(snapshot.files)) {
        if (scanned > 0 && scanned % 16 === 0) {
          await setImmediate();
          signal.throwIfAborted();
        }
        scanned += 1;
        if (!pagePath.endsWith('.md')) continue;
        const id = pagePath.slice(0, -3);
        const parsed = parseOkfDocument({ path: pagePath, content });
        if (!parsed.ok) {
          throw new WorkerTaskError(
            'recovery_required',
            `Workspace Knowledge page "${pagePath}" cannot be parsed safely.`
          );
        }
        if (parsed.document.reserved) continue;
        if (
          typeof parsed.document.frontmatter.status === 'string' &&
          parsed.document.frontmatter.status !== 'stable'
        ) {
          const draftSources =
            parsed.document.frontmatter.sources !== undefined
              ? extractOkfSourceReferences(parsed.document)
              : [];
          if (draftSources !== null) {
            preloadedSources.set(`${request.revision}\0${pagePath}`, draftSources);
          }
          continue;
        }
        const rawSources = parsed.document.frontmatter.sources;
        const parsedSources =
          rawSources !== undefined ? extractOkfSourceReferences(parsed.document) : [];
        if (parsedSources === null) {
          throw new WorkerTaskError(
            'recovery_required',
            `Workspace Knowledge page "${pagePath}" has invalid sources metadata.`
          );
        }
        preloadedSources.set(`${request.revision}\0${pagePath}`, parsedSources);
        const rawTitle =
          typeof parsed.document.frontmatter.title === 'string'
            ? parsed.document.frontmatter.title.trim()
            : '';
        const title = rawTitle || id;
        const body = parsed.document.body;
        searchable.push({
          id,
          title,
          matched: containsQueryInFields([title, id, body], parsedQuery.query),
        });
      }
      searchable.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      if (searchable.length === 0) {
        return { matches: [] satisfies readonly FileWorkerKnowledgeSearchMatch[] };
      }
      signal.throwIfAborted();
      // Search checks the same pages for every word before filtering by match.
      const [listed] = await readNotebookOrigins(
        notebook,
        request.identity,
        [{ before: null, after: request.revision, paths: searchable.map(({ id }) => `${id}.md`) }],
        { preloadedSources, signal }
      );
      const originsByPath = new Map((listed?.texts ?? []).map(({ path, after }) => [path, after]));
      const matches: FileWorkerKnowledgeSearchMatch[] = searchable.map(
        ({ id, title, matched }) => ({
          id,
          title,
          matched,
          origins: originsByPath.get(`${id}.md`) ?? NO_WORK,
        })
      );
      return { matches };
    }

    case 'list-notebook-pages': {
      // knowledge.notebook.list used to parse and hash every page on Main; 300 pages held Main ~80-120 ms.
      const notebook = new KnowledgeNotebook({
        repositoryPath: request.repoPath,
        selectedRevision: request.revision,
      });
      const snapshot = await notebook.readRevisionWithSourcesAsync(request.revision, {
        sources: false,
      });
      const [listed] = await readNotebookOrigins(notebook, request.identity, [
        { before: null, after: request.revision, paths: Object.keys(snapshot.files) },
      ]);
      const origins = new Map(listed?.texts.map(({ path, after }) => [path, after]));
      const pages: FileWorkerNotebookListPage[] = [];
      for (const [path, content] of Object.entries(snapshot.files)) {
        if (pages.length > 0 && pages.length % 16 === 0) await setImmediate();
        const id = path.slice(0, -3);
        const parsed = parseOkfDocument({ path, content });
        const updatedAt = parsed.ok ? (extractOkfGenerated(parsed.document)?.at ?? null) : null;
        pages.push({
          id,
          path,
          content,
          contentDigest: pageDigest(content),
          updatedAt,
          origins: origins.get(path) as WorkSources,
        });
      }
      pages.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      const answer: {
        readonly pages: readonly FileWorkerNotebookListPage[];
        readonly parentRevision: string | null;
      } = { pages, parentRevision: snapshot.parentRevision };
      return answer;
    }

    case 'list-notebook-page-origins':
      return { pages: await listedPageOrigins(request) };

    case 'read-pinned-notebook-page':
      return readPinnedNotebookPage(request);

    case 'read-notebook-origins':
      return readNotebookOrigins(
        new KnowledgeNotebook({ repositoryPath: request.repoPath }),
        request.identity,
        request.comparisons,
        { signal }
      );

    case 'read-notebook-pages': {
      // knowledge.retrieval and memory history parse pages off-Main here so Main never parses YAML/OKF.
      const notebook = new KnowledgeNotebook({
        repositoryPath: request.repoPath,
        selectedRevision: request.revision,
      });
      const scopeSchema = parseScopeKnowledgeSchema(request.scopeSchemaText);
      const isNavigation = (id: string) => {
        const base = id.slice(id.lastIndexOf('/') + 1);
        return base === 'index' || base === 'log';
      };
      if (request.paths !== undefined) {
        const snapshot = await notebook.readRevisionAsync(request.revision, request.paths);
        let filesValid = true;
        try {
          validateNotebookFiles(snapshot.files, true);
        } catch {
          filesValid = false;
        }
        const pages: FileWorkerStoredNotebookPage[] = [];
        for (const [path, content] of Object.entries(snapshot.files)) {
          const id = path.endsWith('.md') ? path.slice(0, -3) : path;
          pages.push(
            readNotebookPage(id, content, request.ownerKind, scopeSchema, request.ownerScope)
          );
        }
        const answer: FileWorkerStoredNotebook = {
          pages,
          pointerTexts: {},
          metadata: snapshot.metadata,
          navigationIds: pages.map(({ id }) => id).filter(isNavigation),
          filesValid,
        };
        return answer;
      }
      const { entries } = await notebook.inspectRevisionAsync(request.revision);
      const allIds = Object.keys(entries).map((path) => path.slice(0, -3));
      const pageIds = allIds.filter((id) => id === 'index' || !isNavigation(id));
      const snapshot = await notebook.readRevisionWithSourcesAsync(request.revision, {
        pageIds,
        sources: true,
      });
      const pages: FileWorkerStoredNotebookPage[] = [];
      // Retrieval used to validate every candidate page on Main after the parse moved here.
      for (const id of pageIds)
        pages.push(
          readNotebookPage(
            id,
            snapshot.files[`${id}.md`] as string,
            request.ownerKind,
            scopeSchema,
            request.ownerScope
          )
        );
      const answer: FileWorkerStoredNotebook = {
        pages,
        pointerTexts: snapshot.sources ?? {},
        metadata: snapshot.metadata,
        navigationIds: allIds.filter(isNavigation),
      };
      return answer;
    }

    case 'parse-scope-schema': {
      // loadNotebookForHead and Source decode used to parse the Scope Schema YAML on Main.
      return parseScopeKnowledgeSchema(request.scopeSchemaText);
    }

    case 'attribute-notebook-pages':
      return attributeNotebookPages(request).catch(() => {
        throw new WorkerTaskError('io_error', 'Notebook page attribution failed.');
      });

    case 'validate-notebook-candidate': {
      // knowledge.notebook.create used to parse every candidate page on Main; 300 pages held Main ~100 ms.
      const registeredSources = new Map<string, string | null>();
      for (const [id, digest] of Object.entries(request.registeredSources))
        registeredSources.set(id, digest);
      const resolvedReferences = new Map<string, ReadonlySet<string>>();
      for (const [pageId, references] of Object.entries(request.resolvedReferences))
        resolvedReferences.set(pageId, new Set(references));
      const answer: FileWorkerNotebookValidation = await validateNotebookCandidateAsync({
        ownerScope: request.ownerScope,
        ...(request.pageScopeId === undefined ? {} : { pageScopeId: request.pageScopeId }),
        base: { files: request.baseFiles },
        candidate: { files: request.candidateFiles },
        scopeSchemaText: request.scopeSchemaText,
        registeredSources,
        resolvedReferences,
        ...(request.suppressedPageIds === undefined
          ? {}
          : { suppressedPageIds: request.suppressedPageIds }),
      });
      if (request.checkCredentials && answer.errors.length === 0) {
        const reviewRequired = answer.changedPaths.some((path) => {
          const text = request.candidateFiles[path];
          return text !== undefined && pageBytesContainCredentialPattern(text);
        });
        return { ...answer, reviewRequired };
      }
      return answer;
    }

    case 'validate-memory-candidate':
      return orRefusal((): FileWorkerNotebookValidation => {
        const { userId, pageScopeId, baseFiles, candidateFiles, scopeSchemaText } = request;
        const changed = Object.fromEntries(
          Object.entries(candidateFiles).filter(([path, content]) => baseFiles[path] !== content)
        );
        const { registeredSources, resolvedReferences } = admitMemoryPageSources(
          changed,
          request.sourceDigests
        );
        const allowed = new Set(request.allowedItemIds);
        for (const [pageId, references] of resolvedReferences) {
          for (const target of references) {
            if (!allowed.has(target.slice('item:'.length)))
              return {
                changedPaths: Object.keys(changed),
                removedPaths: [],
                sourceReferences: [],
                errors: [{ pageId, code: 'source_not_available', target }],
                diagnosticsTruncated: false,
              };
          }
        }
        return validateNotebookCandidate({
          ownerScope: { kind: 'user', userId },
          pageScopeId,
          base: { files: baseFiles },
          candidate: { files: candidateFiles },
          scopeSchemaText,
          registeredSources,
          resolvedReferences,
          ...(request.suppressedPageIds?.length
            ? { suppressedPageIds: request.suppressedPageIds }
            : {}),
        });
      });

    case 'compute-suppression-impact':
      return computeSuppressionImpact({
        action: request.action,
        pageId: request.pageId,
        lastRevision: request.lastRevision,
        pageDigest: request.pageDigest,
        files: request.files,
        pageScopeId: request.pageScopeId,
      });

    case 'remint-knowledge-package':
      return orRefusal(() => remintKnowledgePackage(request.content));

    case 'config-list':
      return listConfigFilesSync(request.input);

    case 'config-read':
      return readConfigFileSync(request.input);

    case 'config-read-tree':
      return readConfigTreeSync(request.input);

    case 'config-save':
      return saveConfigFileSync(request.input);

    case 'config-delete':
      return deleteConfigFileSync(request.input);

    case 'append-text-durable': {
      assertCanonicalDirectory(request.parentDir);
      if (!lstatSync(request.dir, { throwIfNoEntry: false })) {
        mkdirSync(request.dir, { mode: 0o700 });
      }
      assertCanonicalDirectory(request.dir);
      const targetPath = join(request.dir, request.fileName);
      const flags =
        constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0);
      const fd = openSync(targetPath, flags, 0o600);
      try {
        writeSync(fd, request.text, undefined, 'utf8');
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      syncCanonicalDirectory(request.dir);
      return { ok: true };
    }

    case 'read-jsonl-dir': {
      if (!lstatSync(request.parentDir, { throwIfNoEntry: false })) {
        return { files: [] };
      }
      assertCanonicalDirectory(request.parentDir);
      if (!lstatSync(request.dir, { throwIfNoEntry: false })) {
        return { files: [] };
      }
      assertCanonicalDirectory(request.dir);
      const pattern = new RegExp(request.filePattern);
      const entries = readdirSync(request.dir, { withFileTypes: true }).sort((a, b) =>
        compareCodeUnits(a.name, b.name)
      );
      const files: Array<{ readonly name: string; readonly text: string }> = [];
      for (const entry of entries) {
        if (!entry.isFile() || !pattern.test(entry.name)) {
          throw new WorkerTaskError('recovery_required', 'Unexpected file in durable ledger dir.');
        }
        files.push({
          name: entry.name,
          text: readCanonicalTextFile(join(request.dir, entry.name)),
        });
      }
      return { files };
    }

    case 'user-kb-config': {
      const { configPath, memoryRoot, ensure } = request;
      const readExisting = (): string | null => {
        if (!lstatSync(configPath, { throwIfNoEntry: false })) return null;
        try {
          const parsed = readRetainedV1(
            parseJsoncObject(readCanonicalTextFile(configPath)),
            (val) => UserConfigSchema.parse(val)
          );
          return parsed.defaultKnowledgeBaseId ?? null;
        } catch (error) {
          logRedactedErrorCause('user_config_unreadable', error);
          throw new WorkerTaskError('recovery_required', 'User config is unreadable.', {
            cause: error,
          });
        }
      };
      const existing = readExisting();
      if (!ensure) {
        return { knowledgeBaseId: existing };
      }
      if (existing) {
        if (!lstatSync(memoryRoot, { throwIfNoEntry: false })) {
          throw new WorkerTaskError('recovery_required', 'Orphaned user Knowledge Base config.');
        }
        return { knowledgeBaseId: KnowledgeBaseIdSchema.parse(existing) };
      }
      const knowledgeBaseId = allocateEntityId('kb');
      const mount = creationManagedKnowledgeMount(knowledgeBaseId);
      const configDir = dirname(configPath);
      mkdirSync(configDir, { recursive: true, mode: 0o700 });
      const rawText = existsSync(configPath)
        ? readCanonicalTextFile(configPath)
        : `${JSON.stringify(writeRetainedV1({}))}\n`;
      const options = { formattingOptions: { insertSpaces: true, tabSize: 2 } };
      let updated = applyEdits(
        rawText,
        modify(rawText, ['defaultKnowledgeBaseId'], knowledgeBaseId, options)
      );
      updated = applyEdits(updated, modify(updated, ['knowledgeMounts'], [mount], options));
      readRetainedV1(parseJsoncObject(updated), (value) => UserConfigSchema.parse(value));
      atomicWrite(configPath, updated);
      syncCanonicalDirectory(configDir);
      return { knowledgeBaseId };
    }

    case 'read-workspace-knowledge-mounts': {
      try {
        const mounts = readKnowledgeMounts({
          dataRoot: request.dataRoot,
          scope: { kind: 'workspace', workspaceId: request.workspaceId },
        });
        return { mounts };
      } catch (error) {
        logRedactedErrorCause('workspace_knowledge_mounts_unreadable', error);
        throw new WorkerTaskError(
          'recovery_required',
          'Workspace Knowledge mounts are unreadable.',
          { cause: error }
        );
      }
    }

    case 'dir-is-empty': {
      const stat = lstatSync(request.path, { throwIfNoEntry: false });
      if (!stat) return { empty: true };
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw new WorkerTaskError('recovery_required', 'Target path is not a canonical directory.');
      }
      return { empty: readdirSync(request.path).length === 0 };
    }

    case 'assert-canonical-dirs': {
      for (const dirPath of request.paths) {
        try {
          assertCanonicalDirectory(dirPath);
        } catch (error) {
          logRedactedErrorCause('directory_canonical_check_failed', error);
          throw new WorkerTaskError('recovery_required', 'Directory failed canonical check.', {
            cause: error,
          });
        }
      }
      return { ok: true };
    }

    case 'measure-derived-tree':
      if (request.ensure) await makePrivateTreeDirectory(request.root);
      return {
        byteLength: await measureDerivedTreeBytes(
          request.root,
          request.stopAfterBytes,
          DerivedTreeError
        ),
      };

    case 'write-derived-text':
      await writeDerivedText(request);
      return { ok: true };

    case 'write-derived-texts':
      return writeDerivedTexts(request, signal);

    case 'remove-derived-tree':
      await removePrivateTree(request.path);
      return { ok: true };

    case 'measure-files': {
      const measurements: Array<{ readonly byteLength: number; readonly contentDigest: string }> =
        [];
      for (const filePath of request.paths) {
        try {
          const measured = measureCanonicalFile(filePath);
          measurements.push({
            byteLength: measured.byteLength,
            contentDigest: measured.contentDigest,
          });
        } catch (error) {
          logRedactedErrorCause('file_measurement_failed', error);
          throw new WorkerTaskError('recovery_required', 'File could not be measured safely.', {
            cause: error,
          });
        }
      }
      return { measurements };
    }

    case 'install-package-files': {
      return installPackageFilesSync(request);
    }

    case 'remove-package-files': {
      const existingDirs = new Set(request.createdDirectories.filter((dir) => existsSync(dir)));
      removeKnowledgePackageFilesSync(request.copied, existingDirs);
      return { ok: true };
    }

    case 'exec-notebook-git': {
      if (!request.mutating) signal.throwIfAborted();
      const root = lstatSync(request.repositoryPath, { throwIfNoEntry: false });
      if (root && (!root.isDirectory() || root.isSymbolicLink())) {
        throw new WorkerTaskError(
          'recovery_required',
          'Notebook repository root is not canonical.'
        );
      }
      const gitArgs = [
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'core.fsmonitor=false',
        '-c',
        'core.fsync=all',
        '-c',
        'core.fsyncMethod=fsync',
        '-c',
        'core.logAllRefUpdates=false',
        '-c',
        'gc.auto=0',
        '-c',
        'maintenance.auto=false',
        '-c',
        'protocol.allow=never',
        '-c',
        'commit.gpgSign=false',
        '-c',
        'core.attributesFile=/dev/null',
        `--git-dir=${request.repositoryPath}`,
        ...request.args,
      ];
      try {
        const stdout = await new Promise<Buffer>((resolveStdout, rejectStdout) => {
          const child = execFile(
            'git',
            gitArgs,
            {
              encoding: 'buffer',
              maxBuffer: request.maxBuffer,
              ...(request.mutating ? {} : { signal }),
              env: {
                PATH: process.env.PATH,
                LANG: 'C',
                GIT_CONFIG_NOSYSTEM: '1',
                GIT_CONFIG_GLOBAL: '/dev/null',
                GIT_TERMINAL_PROMPT: '0',
                GIT_NO_REPLACE_OBJECTS: '1',
                GIT_AUTHOR_NAME: request.author,
                GIT_AUTHOR_EMAIL: 'openkit',
                GIT_COMMITTER_NAME: 'OpenKit',
                GIT_COMMITTER_EMAIL: 'openkit',
              },
            },
            (error, out) => {
              if (error) rejectStdout(error);
              else resolveStdout(out);
            }
          );
          child.stdin?.on('error', rejectStdout);
          child.stdin?.end(request.input === undefined ? undefined : Buffer.from(request.input));
        });
        return { bytes: new Uint8Array(stdout.buffer, stdout.byteOffset, stdout.byteLength) };
      } catch (error) {
        if (!request.mutating) signal.throwIfAborted();
        logRedactedErrorCause('notebook_git_plumbing_failed', error);
        throw new WorkerTaskError('recovery_required', 'Notebook Git plumbing command failed.', {
          cause: error,
        });
      }
    }

    case 'find-notebook-introducing-commits': {
      signal.throwIfAborted();
      try {
        const commits = await findIntroducingCommitsStreaming({
          repositoryPath: request.repositoryPath,
          revision: request.revision,
          expectedBlobs: new Map(Object.entries(request.expectedBlobs)),
          signal,
        });
        return { commits: Object.fromEntries(commits) };
      } catch (error) {
        signal.throwIfAborted();
        logRedactedErrorCause('notebook_git_plumbing_failed', error);
        throw new WorkerTaskError('recovery_required', 'Notebook Git history walk failed.', {
          cause: error,
        });
      }
    }

    case 'write-knowledge-package-format': {
      for (const dirPath of request.canonicalDirs) {
        try {
          assertCanonicalDirectory(dirPath);
        } catch (error) {
          logRedactedErrorCause('directory_canonical_check_failed', error);
          throw new WorkerTaskError('recovery_required', 'Directory failed canonical check.', {
            cause: error,
          });
        }
      }
      const metadataDirectory = `${request.directory}-metadata`;
      await createPrivateMetadataDirectory(metadataDirectory);
      try {
        const files: KnowledgePackageFile[] = [];
        for (const item of request.inlineFiles) {
          if (!isKnowledgePackagePath(item.path)) {
            throw new WorkerTaskError('recovery_required', 'Invalid Knowledge package path.');
          }
          const sourcePath = join(metadataDirectory, item.path);
          await writePrivateMetadataText(sourcePath, item.content);
          files.push({
            path: item.path,
            sourcePath,
            contentDigest: `sha256:${sha256Hex(item.content)}`,
            byteLength: Buffer.byteLength(item.content),
          });
        }
        for (const raw of request.rawFiles) {
          files.push(raw);
        }
        const manifest = await writeKnowledgePackageFormat({
          directory: request.directory,
          limits: request.limits,
          files,
          metadata: request.metadata,
        });
        return { manifest };
      } catch (error) {
        if (error instanceof WorkerTaskError) throw error;
        logRedactedErrorCause('knowledge_package_capture_failed', error);
        throw new WorkerTaskError(
          'recovery_required',
          error instanceof Error ? error.message : 'Knowledge package capture failed.',
          { cause: error }
        );
      } finally {
        await removePrivateTree(metadataDirectory).catch(() => undefined);
      }
    }

    case 'verify-knowledge-package-format': {
      try {
        const manifest = await verifyKnowledgePackageFormat({
          directory: request.directory,
          limits: request.limits,
        });
        return { manifest };
      } catch (error) {
        const err = error as NodeJS.ErrnoException | null;
        const missingManifest =
          err?.code === 'ENOENT' &&
          typeof err.path === 'string' &&
          resolve(err.path) === resolve(join(request.directory, 'manifest.json'));
        if (!missingManifest && isWorkerLocalStorageFailure(error)) {
          logRedactedErrorCause('knowledge_package_verification_io_failed', error);
          throw new WorkerTaskError(
            'io_error',
            error instanceof Error ? error.message : 'Knowledge package verification I/O failed.',
            { cause: error }
          );
        }
        throw new WorkerTaskError(
          'invalid_request',
          error instanceof Error ? error.message : 'Invalid Knowledge package format.',
          { cause: error }
        );
      }
    }

    case 'copy-workspace-for-export':
      return copyWorkspaceForExport(request);

    case 'measure-workspace-export':
      return measureWorkspaceExport(request);

    case 'write-workspace-export':
      return writeWorkspaceExport(request);

    case 'open-workspace-export':
      return openWorkspaceExport(request);

    case 'remove-staged-workspace-export':
      return removeStagedWorkspaceExport(request);

    case 'list-staged-workspace-exports':
      return listStagedWorkspaceExports(request);

    case 'estimate-workspace-backup': {
      return estimateWorkspaceBackupSync(request);
    }

    case 'capture-workspace-backup': {
      return captureWorkspaceBackupAsync(request);
    }

    case 'list-workspace-backups': {
      return listWorkspaceBackups(request);
    }

    case 'remove-workspace-backup': {
      const { dataRoot, workspaceId, backupId } = request;
      const bundle = `${workspaceBackupDir(dataRoot, workspaceId, backupId)}${sep}`;
      for (const { files } of activeBackupDownloadStreams.values())
        if (files.some(({ fullPath }) => fullPath.startsWith(bundle)))
          throw new WorkerTaskError('conflict', `Somebody is downloading the backup ${backupId}.`);
      removeBundle(backupsOf(dataRoot, workspaceId), backupId);
      return null;
    }

    case 'capture-data-root': {
      return captureDataRoot(request);
    }

    case 'seal-data-root-backup': {
      return sealDataRootBackup(request);
    }

    case 'verify-data-root-backup': {
      return verifyDataRootBackup(request.backupRoot);
    }

    case 'read-workspace-restore-copy':
      return readRestoreCopy(request.input);
    case 'read-closed-workspace-inventory':
      return readClosedWorkspaceInventory(request.input);
    case 'find-workspace-damage': {
      return findWorkspaceDamage(request);
    }

    case 'keep-workspace-as-found': {
      return keepWorkspaceAsFound(request);
    }

    case 'verify-workspace-backup': {
      return await verifyWorkspaceBackup(request);
    }

    case 'stage-workspace-restore-tree': {
      return stageWorkspaceRestoreTreeAsync(request);
    }

    case 'swap-workspace-restore-roots': {
      return swapWorkspaceRestoreRootsSync(request);
    }

    case 'inspect-and-reverse-workspace-restore': {
      return inspectAndReverseWorkspaceRestoreSync(request);
    }

    case 'verify-kept-workspace': {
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
    }

    case 'retire-workspace-restore-slot': {
      await retireWorkspaceRestoreSlot(request);
      return { ok: true };
    }

    case 'scan-workspace-restore-slots': {
      return scanWorkspaceRestoreSlotsSync(request.dataRoot);
    }

    case 'list-workspace-restore-slots': {
      return listWorkspaceRestoreSlotsSync(request);
    }

    case 'verify-placed-workspace-restore': {
      return await verifyPlacedWorkspaceRestore(request);
    }

    case 'find-unsupported-workspace-record': {
      return findUnsupportedWorkspaceRecord(request.dataRoot, request.workspaceId);
    }

    case 'read-workspace-config-files': {
      return readWorkspaceConfigFilesSync(request);
    }

    case 'read-restored-workspace-sql-config': {
      return await readRestoredWorkspaceSqlConfigAsync(request);
    }

    case 'prepare-backup-download-stream': {
      return await prepareBackupDownloadStream(request);
    }

    case 'read-backup-download-chunk': {
      return readBackupDownloadChunkSync(request);
    }

    case 'close-backup-download-stream': {
      closeBackupDownloadStreamSync(request.streamId);
      return { ok: true };
    }

    case 'record-aep-snapshot': {
      try {
        const record = await recordAgentEnvironmentPackageSnapshotInWorker(
          { workspaceId: request.workspaceId, databasePath: request.databasePath },
          { environmentPackage: request.environmentPackage, createdAt: request.createdAt }
        );
        return serializeAepSnapshotRecord(record);
      } catch (error) {
        if (error instanceof AgentEnvironmentSnapshotPreparationError) {
          throw new WorkerTaskError('invalid_request', 'aep_snapshot_preparation_error', {
            cause: error,
          });
        }
        if (error instanceof AgentEnvironmentSnapshotReadError) {
          throw new WorkerTaskError('not_found', 'aep_snapshot_read_error', { cause: error });
        }
        throw error;
      }
    }

    case 'find-aep-snapshot': {
      try {
        const record = await findAgentEnvironmentPackageSnapshotInWorker(
          { workspaceId: request.workspaceId, databasePath: request.databasePath },
          { launchId: request.launchId, snapshotId: request.snapshotId }
        );
        return record ? serializeAepSnapshotRecord(record) : null;
      } catch (error) {
        if (error instanceof AgentEnvironmentSnapshotReadError) {
          throw new WorkerTaskError('not_found', 'aep_snapshot_read_error', { cause: error });
        }
        throw error;
      }
    }

    case 'list-aep-snapshots': {
      try {
        const records = await listExportableAgentEnvironmentPackageSnapshotsInWorker({
          workspaceId: request.workspaceId,
          databasePath: request.databasePath,
          threadIds: request.threadIds,
          turnId: request.turnId,
        });
        return records.map(serializeAepSnapshotRecord);
      } catch (error) {
        if (error instanceof AgentEnvironmentSnapshotReadError) {
          throw new WorkerTaskError('not_found', 'aep_snapshot_read_error', { cause: error });
        }
        throw error;
      }
    }

    case 'read-aep-snapshot-by-id': {
      try {
        const record = await readAgentEnvironmentPackageSnapshotByIdInWorker(
          {
            workspaceId: request.workspaceId,
            databasePath: request.databasePath,
            threadIds: request.threadIds,
          },
          request.snapshotId
        );
        return record ? serializeAepSnapshotRecord(record) : null;
      } catch (error) {
        if (error instanceof AgentEnvironmentSnapshotReadError) {
          throw new WorkerTaskError('not_found', 'aep_snapshot_read_error', { cause: error });
        }
        throw error;
      }
    }

    case 'sync-workspace-config': {
      return syncWorkspaceConfigSync(request);
    }

    case 'remove-unused-deletion-copies': {
      return removeUnusedDeletionCopies(request);
    }

    case 'seal-workspace-deletion-closure': {
      return sealWorkspaceDeletionClosure(request);
    }

    case 'remove-deleted-workspace': {
      return removeDeletedWorkspace(request);
    }

    case 'read-worker-transcript':
      return readWorkerTranscript(request.transcript);

    case 'vault':
      return runVaultStep(request.step);

    case 'inspect-data-root-backup-posture':
      return summarizeDataRootBackups(request.dataRoot, request.deploymentId);

    case 'inspect-workspace-backup-posture':
      return inspectWorkspaceBackupPosture(request.dataRoot, request.workspaceId);

    case 'match-history-items': {
      const parsed = parseSearchQuery(request.query);
      if (!parsed.ok || parsed.query.terms.length === 0) {
        return { matches: [] satisfies readonly FileWorkerMatchedHistoryItem[] };
      }
      const mount = contentMount(request.dataRoot, request.owner);
      const decoder = new TextDecoder('utf-8', { fatal: true });
      const matches: FileWorkerMatchedHistoryItem[] = [];
      for (let index = 0; index < request.entries.length; index += 1) {
        const file = request.entries[index]!;
        if (request.excludeTurnId && file.turnId === request.excludeTurnId) continue;
        let rawText: string;
        try {
          const bytes = readImmutableContentBytes(
            mount,
            request.owner,
            file.content,
            CONTENT_BODY_LIMITS.fileBytes
          );
          rawText = decoder.decode(bytes);
        } catch (error) {
          throw new WorkerTaskError(
            'recovery_required',
            'Control product immutable file cannot be verified.',
            { cause: error }
          );
        }
        const item = decodeItemBody(request.owner, rawText, file);
        if (request.projection === 'excerpt') {
          const match = projectExcerptMessage(item, parsed.query);
          if (match) matches.push({ index, kind: 'excerpt', match });
        } else {
          const match = projectToolMessage(item, parsed.query, request.maxTextBytes);
          if (match) matches.push({ index, kind: 'tool', match });
        }
        if (request.limit !== undefined && matches.length >= request.limit) break;
      }
      return { matches };
    }
  }
}

/** What failed. The text of a file system error ends with its call and its paths, and an answer shows no path (A-PRT-122). */
function messageOf(error: unknown): string {
  if (!(error instanceof Error)) return 'File worker operation failed.';
  const { syscall } = error as NodeJS.ErrnoException;
  return syscall ? (error.message.split(`, ${syscall}`)[0] ?? '') : error.message;
}

if (parentPort) {
  const port = parentPort;
  const activeTaskControllers = new Map<number, AbortController>();
  port.on('message', (message: FileWorkerMessage) => {
    if (message.kind === 'cancel-task') {
      activeTaskControllers.get(message.targetId)?.abort();
      return;
    }
    const controller = new AbortController();
    activeTaskControllers.set(message.id, controller);
    void handleRequest(message, controller.signal)
      .then((value) => {
        const reply: FileWorkerReply = { id: message.id, ok: true, value };
        // A secret moves to the asking thread, and no copy of it stays here.
        const secret = message.kind === 'vault' ? (value as VaultStepAnswer).secret : undefined;
        port.postMessage(reply, secret ? [secret.buffer] : []);
      })
      .catch((error: unknown) => {
        const reply: FileWorkerReply = controller.signal.aborted
          ? { id: message.id, ok: false, code: 'io_error', message: 'File operation aborted.' }
          : error instanceof WorkerTaskError
            ? { id: message.id, ok: false, code: error.code, message: error.message }
            : {
                id: message.id,
                ok: false,
                code: 'io_error',
                message: messageOf(error),
              };
        port.postMessage(reply);
      })
      .finally(() => {
        activeTaskControllers.delete(message.id);
      });
  });
}
