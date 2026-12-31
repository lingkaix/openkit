import { execFile } from 'node:child_process';
import { createHash, type Hash, randomUUID } from 'node:crypto';
import {
  type BigIntStats,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
} from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { parentPort } from 'node:worker_threads';
import type { KnowledgeMount } from '@openkit/config-schema';
import {
  allocateEntityId,
  compareCodeUnits,
  KnowledgeBaseIdSchema,
  WorkspaceIdSchema,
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
import { ZodError } from 'zod';
import { projectEffectiveWorkspaceMcpCatalog } from '../catalog/resource-catalog.js';
import {
  readSupplyCatalogDocumentInTx,
  supplyCatalogKindDescriptor,
} from '../catalog/supply-catalog-sql.js';
import { projectSupplyToolResetInTx } from '../catalog/supply-copy.js';
import { classifyDataRootConfigAuthority, compareBootLaunchView } from '../config/boot-config.js';
import { workspaceDataSourcesKindDescriptor } from '../config/config-kind-descriptors.js';
import type { ConfigSqlHandle } from '../config/config-spine-contract.js';
import { readConfigHeadInTx } from '../config/config-spine-sql.js';
import { assertKnowledgeMountNamespaces } from '../config/knowledge-base.js';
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
