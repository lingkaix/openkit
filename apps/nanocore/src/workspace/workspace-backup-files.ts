import { randomUUID } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readdirSync, renameSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { compareCodeUnits } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import {
  assertCanonicalDirectory,
  ensureCanonicalDirectory,
  measureCanonicalFile,
  syncCanonicalDirectory,
  verifyPrivateFileCopy,
} from '@openkit/storage';
import {
  admitSealedWorkspaceBackupPath,
  classifyWorkspaceBackupPath,
} from '../storage/backup-set.js';
import { WorkerTaskError } from '../storage/file-worker-error.js';
import {
  readDataRootLayoutMarker,
  resolveDataRootPath,
  workspaceGenerationPath,
} from '../storage/fs-layout.js';
import {
  backupVersionMismatchMessage,
  isProvenSqliteSidecarPath,
  PORTABLE_WORKSPACE_DB_RELATIVE_PATH,
  readWorkspaceCopyDatabase,
  snapshotSqliteToPortableCopy,
  verifyPortableSqliteIntegrity,
} from '../storage/migrate.js';
import {
  atomicWrite,
  ensureDirectoriesTrackingCreated,
  fileState,
  type MeasuredTree,
  measureTree,
  removeTree,
  syncInstalledFile,
  syncTreeBottomUpSync,
} from '../storage/stored-trees.js';
import {
  type LostWorkerFile,
  removeUnacceptedFiles,
  UnreadableWorkspaceRecordsError,
  verifyWorkspaceCopy,
  WorkspaceCopy,
} from '../storage/workspace-copy.js';
import { makeVaultHistoryInert } from '../vault/vault-portable.js';
import { WORKSPACE_RECORDS } from '../workspace-record-families.js';
import type {
  FileWorkerWorkspaceBackupEstimateResult,
  FileWorkerWorkspaceBackupVerifyResult,
} from './file-operations.js';
import { assertWorkspaceArchiveFilePath } from './workspace-archive.js';
import {
  isLiveLightAppBackupDbPath,
  omissionOfWorkerFile,
  type ServerWorkspaceBackupManifest,
  ServerWorkspaceBackupManifestSchema,
  type ServerWorkspaceBackupOmission,
  type ServerWorkspaceBackupPurpose,
  type ServerWorkspaceBackupRequestBinding,
  ServerWorkspaceBackupSealSchema,
  verifyServerWorkspaceBackupBundleSync,
  verifyServerWorkspaceBackupSealSync,
  WORKSPACE_BACKUP_MANIFEST_FILE,
  WORKSPACE_BACKUP_SEAL_FILE,
  workspaceBackupDir,
} from './workspace-backup-bundle.js';

export interface WalkedWorkspaceBackupSource {
  readonly workspaceRoot: string;
  readonly selectedWorkspaceDbPath: string;
  readonly selectedWorkspaceDbBytes: number;
  readonly liveLightAppDbs: readonly {
    readonly relPath: string;
    readonly sourcePath: string;
    readonly bytes: number;
  }[];
  readonly regularFiles: readonly {
    readonly relPath: string;
    readonly sourcePath: string;
    readonly bytes: number;
    readonly mode: number;
  }[];
  readonly directories: readonly { readonly path: string; readonly mode: number }[];
  readonly omissions: readonly ServerWorkspaceBackupOmission[];
  readonly totalBytes: number;
  readonly maxFileBytes: number;
}

/**
 * Reads the place of a Workspace for a copy, once what nobody accepted is gone. Nobody writes to it.
 *
 * The first walk refuses links and other filesystems, so the removal stays inside this place.
 */
export async function walkClosedWorkspace(
  input: Parameters<typeof walkWorkspaceSourceForBackupSync>[0]
): Promise<WalkedWorkspaceBackupSource> {
  const { workspaceRoot, selectedWorkspaceDbPath } = walkWorkspaceSourceForBackupSync(input);
  await readWorkspaceCopyDatabase(selectedWorkspaceDbPath, async (tx) =>
    removeUnacceptedFiles(WORKSPACE_RECORDS, tx, workspaceRoot)
  );
  return walkWorkspaceSourceForBackupSync(input);
}

export function walkWorkspaceSourceForBackupSync(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly sourceGeneration: number;
}): WalkedWorkspaceBackupSource {
  const workspaceRoot = resolveDataRootPath(input.dataRoot, 'workspaces', input.workspaceId);
  const rootStat = lstatSync(workspaceRoot, { throwIfNoEntry: false });
  if (!rootStat || !rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new WorkerTaskError(
      'recovery_required',
      'Workspace root directory is missing or unsafe.'
    );
  }
  assertCanonicalDirectory(workspaceRoot);
  const rootDev = rootStat.dev;

  const selectedWsDbAbs = workspaceGenerationPath(
    workspaceRoot,
    input.workspaceId,
    input.sourceGeneration
  );
  const selectedWsDbRel = relative(workspaceRoot, selectedWsDbAbs).split(sep).join('/');
  const selectedWsDbStat = lstatSync(selectedWsDbAbs, { throwIfNoEntry: false });
  if (!selectedWsDbStat || !selectedWsDbStat.isFile() || selectedWsDbStat.isSymbolicLink()) {
    throw new WorkerTaskError(
      'recovery_required',
      'Selected Workspace database generation is missing.'
    );
  }
  const selectedWsDbSet = new Set<string>([selectedWsDbRel]);

  // First pass: discover live Light App databases and validate the entire Workspace tree strictly.
  const knownLightAppDbs = new Set<string>();
  const rawRegulars: Array<{
    readonly relPath: string;
    readonly sourcePath: string;
    readonly bytes: number;
    readonly mode: number;
  }> = [];
  const directories: Array<{ readonly path: string; readonly mode: number }> = [];
  const omissions: ServerWorkspaceBackupOmission[] = [];

  const visit = (dirAbs: string, relPrefix: string): void => {
    const entries = readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) =>
      compareCodeUnits(a.name, b.name)
    );
    for (const entry of entries) {
      const childAbs = join(dirAbs, entry.name);
      const childRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const meta = lstatSync(childAbs);
      if (meta.dev !== rootDev) {
        throw new WorkerTaskError(
          'recovery_required',
          `Workspace tree crosses a filesystem mount at ${childRel}.`
        );
      }
      if (meta.isSymbolicLink()) {
        throw new WorkerTaskError(
          'recovery_required',
          `Workspace tree contains a symbolic link: ${childRel}.`
        );
      }
      if (!meta.isDirectory() && !meta.isFile()) {
        throw new WorkerTaskError(
          'recovery_required',
          `Workspace tree contains unsupported special file: ${childRel}.`
        );
      }
      // Unresolved restore/staging and rebuildable exclusions via the single backup-set owner.
      const decision = classifyWorkspaceBackupPath(childRel, {
        kind: meta.isDirectory() ? 'directory' : 'file',
        admittedDatabases: selectedWsDbSet,
      });
      if (decision.action === 'refuse') {
        throw new WorkerTaskError(
          'recovery_required',
          `Workspace contains unresolved restore staging directory: ${entry.name}.`
        );
      }
      if (decision.action === 'exclude') {
        if (decision.omission) omissions.push(decision.omission);
        continue;
      }
      // Strict `db/` ownership: only the selected generation file and its exact SQLite sidecars.
      if (relPrefix === 'db' || childRel.startsWith('db/')) {
        if (meta.isDirectory()) {
          throw new WorkerTaskError(
            'recovery_required',
            `Workspace db directory contains unexpected subdirectory: ${childRel}.`
          );
        }
        if (!meta.isFile()) {
          throw new WorkerTaskError(
            'recovery_required',
            `Workspace db directory contains unsupported entry: ${childRel}.`
          );
        }
        if (childRel === selectedWsDbRel) {
          continue;
        }
        if (
          isProvenSqliteSidecarPath(childRel, selectedWsDbSet) &&
          !childRel.includes('.creating')
        ) {
          continue;
        }
        throw new WorkerTaskError(
          'recovery_required',
          `Workspace db directory contains unselected generation or staging debris: ${childRel}.`
        );
      }

      if (meta.isDirectory()) {
        assertWorkspaceArchiveFilePath(childRel);
        directories.push({ path: childRel, mode: meta.mode & 0o777 });
        visit(childAbs, childRel);
      } else if (meta.isFile()) {
        assertWorkspaceArchiveFilePath(childRel);
        if (isLiveLightAppBackupDbPath(childRel)) {
          knownLightAppDbs.add(childRel);
        }
        rawRegulars.push({
          relPath: childRel,
          sourcePath: childAbs,
          bytes: meta.size,
          mode: meta.mode & 0o777,
        });
      } else {
        throw new WorkerTaskError(
          'recovery_required',
          `Workspace tree contains unsupported special file: ${childRel}.`
        );
      }
    }
  };
  visit(workspaceRoot, '');

  const liveLightAppDbs: Array<{
    readonly relPath: string;
    readonly sourcePath: string;
    readonly bytes: number;
  }> = [];
  const regularFiles: Array<{
    readonly relPath: string;
    readonly sourcePath: string;
    readonly bytes: number;
    readonly mode: number;
  }> = [];
  let totalBytes = selectedWsDbStat.size;
  let maxFileBytes = selectedWsDbStat.size;

  for (const item of rawRegulars) {
    if (knownLightAppDbs.has(item.relPath)) {
      liveLightAppDbs.push({
        relPath: item.relPath,
        sourcePath: item.sourcePath,
        bytes: item.bytes,
      });
      totalBytes += item.bytes;
      if (item.bytes > maxFileBytes) maxFileBytes = item.bytes;
      continue;
    }
    if (isProvenSqliteSidecarPath(item.relPath, knownLightAppDbs)) {
      if (item.relPath.includes('.creating')) {
        throw new WorkerTaskError(
          'recovery_required',
          `Light App contains unresolved staging debris: ${item.relPath}.`
        );
      }
      // Sidecar of an admitted Light App DB is accounted for through SQLite's consistent snapshot.
      continue;
    }
    regularFiles.push(item);
    totalBytes += item.bytes;
    if (item.bytes > maxFileBytes) maxFileBytes = item.bytes;
  }

  return {
    workspaceRoot,
    selectedWorkspaceDbPath: selectedWsDbAbs,
    selectedWorkspaceDbBytes: selectedWsDbStat.size,
    liveLightAppDbs,
    regularFiles,
    directories: directories.sort((a, b) => compareCodeUnits(a.path, b.path)),
    omissions,
    totalBytes,
    maxFileBytes,
  };
}

export function estimateWorkspaceBackupSync(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly sourceGeneration: number;
}): FileWorkerWorkspaceBackupEstimateResult {
  const walked = walkWorkspaceSourceForBackupSync(input);
  // Account for WAL pages folded into SQLite snapshots + manifest/seal metadata overhead.
  const totalFiles = 1 + walked.liveLightAppDbs.length + walked.regularFiles.length;
  const manifestOverhead = (totalFiles + walked.directories.length) * 512 + 65_536;
  const walSlack = Math.max(
    4 * 1024 * 1024,
    walked.selectedWorkspaceDbBytes +
      walked.liveLightAppDbs.reduce((sum, entry) => sum + entry.bytes, 0)
  );
  return {
    totalPublicationBytes: walked.totalBytes + walSlack + manifestOverhead,
    maxFileBytes: Math.max(walked.maxFileBytes, manifestOverhead),
  };
}

/** A closed copy of a Workspace, and every file in it relative to its root. */
export interface ClosedCopy {
  readonly workspaceId: string;
  readonly root: string;
  readonly databasePath: string;
  readonly files: Iterable<string>;
  readonly restored?: boolean | undefined;
  /** Files that the disk did not give back, so the copy does not have them. */
  readonly unreadable?: ReadonlySet<string> | undefined;
}

/** A copy with its database at the place where every backup has it. */
const portableCopy = (
  workspaceId: string,
  root: string,
  files: Iterable<string>,
  unreadable?: ReadonlySet<string>
): ClosedCopy => ({
  workspaceId,
  root,
  databasePath: join(root, ...PORTABLE_WORKSPACE_DB_RELATIVE_PATH.split('/')),
  files,
  unreadable,
});

export function readClosedCopy<T>(
  input: ClosedCopy,
  read: (copy: WorkspaceCopy) => Promise<T>
): Promise<T> {
  const files = new Set(input.files);
  files.delete(relative(input.root, input.databasePath).replaceAll(sep, '/'));
  return readWorkspaceCopyDatabase(input.databasePath, (tx) =>
    read(
      new WorkspaceCopy(input.workspaceId, input.root, files, tx, input.restored, input.unreadable)
    )
  );
}

/**
 * Reads a closed copy of a Workspace with the owners of its records. It refuses a copy with records
 * that nobody can read, and names the files of finished Workers that are lost.
 */
async function findLostWorkerFiles(input: ClosedCopy): Promise<readonly LostWorkerFile[]> {
  try {
    return await readClosedCopy(input, (copy) => verifyWorkspaceCopy(WORKSPACE_RECORDS, copy));
  } catch (error) {
    if (!(error instanceof UnreadableWorkspaceRecordsError)) throw error;
    // The person who asked learns which records are damaged. Only the operator sees the details.
    console.warn(`Workspace ${input.workspaceId}: ${error.message}`, error.cause);
    throw new WorkerTaskError('recovery_required', error.message, { cause: error });
  }
}

/** Refuses a copy that lost something, unless its manifest already names the loss. */
export async function requireReadableCopy(
  input: ClosedCopy,
  omissions: readonly ServerWorkspaceBackupOmission[] = []
): Promise<void> {
  const named = new Set(omissions.map(({ what, reason }) => `${reason} ${what}`));
  for (const file of await findLostWorkerFiles(input)) {
    const { what, reason } = omissionOfWorkerFile(file);
    if (named.has(`${reason} ${what}`)) continue;
    throw new WorkerTaskError(
      'recovery_required',
      `A file that a Worker of this Workspace used is ${file.state}: ${file.path} of the Turn ${file.turnId}.`
    );
  }
}

/** Proves that a sealed bundle is whole and that Core can read every record in it. */
export async function verifyReadableBackup(
  input: Omit<Parameters<typeof verifyServerWorkspaceBackupBundleSync>[0], 'verifySqlite'>
): Promise<ReturnType<typeof verifyServerWorkspaceBackupBundleSync>> {
  try {
    const verified = verifyServerWorkspaceBackupBundleSync({
      ...input,
      verifySqlite: verifyPortableSqliteIntegrity,
    });
    const { inventory, omissions } = verified.manifest;
    const admittedDatabases = new Set<string>([
      PORTABLE_WORKSPACE_DB_RELATIVE_PATH,
      ...inventory.map(({ path }) => path).filter(isLiveLightAppBackupDbPath),
    ]);
    const readableInventoryPaths = inventory
      .map(({ path }) => path)
      .filter((path) => admitSealedWorkspaceBackupPath(path, { kind: 'file', admittedDatabases }));
    await requireReadableCopy(
      portableCopy(input.expectedWorkspaceId, verified.bundleDir, readableInventoryPaths),
      omissions
    );
    return verified;
  } catch (error) {
    const versionMessage = backupVersionMismatchMessage(error);
    if (versionMessage) {
      throw new WorkerTaskError('recovery_required', versionMessage, {
        cause: error,
      });
    }
    throw error;
  }
}

/** What identifies a copy in its manifest. */
export interface BackupIdentity {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly backupId: string;
  readonly sourceGeneration: number;
  readonly capturedRevision: number;
  readonly purpose: ServerWorkspaceBackupPurpose;
  readonly request: ServerWorkspaceBackupRequestBinding | null;
  readonly createdAt: string;
  readonly maxAllowedBytes?: number | undefined;
}

type BackupContent = Pick<
  ServerWorkspaceBackupManifest,
  'inventory' | 'directories' | 'omissions' | 'asFound'
> & { readonly knowledgeBaseIds?: readonly string[] | undefined };

/**
 * Publishes a copy as a whole or not at all. `write` fills a private directory, and `verify` reads
 * it with its manifest and seal, before it gets its place.
 */
export async function publishWorkspaceBackup<T extends { readonly manifestDigest: string }>(
  input: BackupIdentity,
  write: (stageDir: string) => Promise<BackupContent>,
  verify: (stageDir: string) => Promise<T>
): Promise<T> {
  const { dataRoot, workspaceId, backupId } = input;
  const backupsRoot = resolveDataRootPath(dataRoot, 'server', 'backups');
  const createdAncestors = ensureDirectoriesTrackingCreated(dataRoot, [
    'server',
    'backups',
    'workspaces',
    workspaceId,
  ]);
  const backupParent = join(backupsRoot, 'workspaces', workspaceId);
  const bundleDir = join(backupParent, backupId);
  const requireAbsent = () => {
    if (lstatSync(bundleDir, { throwIfNoEntry: false }))
      throw new WorkerTaskError('conflict', 'Workspace backup target already exists.');
  };
  requireAbsent();

  // A crash leaves only a private directory, which Core removes when it starts.
  ensureDirectoriesTrackingCreated(backupsRoot, ['.staging', 'workspaces', workspaceId]);
  const stagingParent = join(backupsRoot, '.staging', 'workspaces', workspaceId);
  const stageDir = join(stagingParent, `stage-${randomUUID()}`);
  mkdirSync(stageDir, { mode: 0o700 });
  try {
    const content = await write(stageDir);
    const manifest = ServerWorkspaceBackupManifestSchema.parse({
      schemaVersion: 1,
      workspaceId,
      backupId,
      sourceDeploymentId: readDataRootLayoutMarker(dataRoot).deploymentId,
      sourceGeneration: input.sourceGeneration,
      purpose: input.purpose,
      capturedRevision: input.capturedRevision,
      createdAt: input.createdAt,
      request: input.request,
      ...content,
    });
    const seal = ServerWorkspaceBackupSealSchema.parse({
      schemaVersion: 1,
      workspaceId,
      backupId,
      manifestDigest: `sha256:${sha256CanonicalJson(manifest)}`,
      sealedAt: input.createdAt,
    });
    const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
    const sealText = `${JSON.stringify(seal, null, 2)}\n`;
    const bytes =
      content.inventory.reduce((total, file) => total + file.bytes, 0) +
      (content.asFound?.archive.bytes ?? 0) +
      Buffer.byteLength(manifestText) +
      Buffer.byteLength(sealText);
    if (input.maxAllowedBytes !== undefined && bytes > input.maxAllowedBytes) {
      throw new WorkerTaskError(
        'storage_capacity_unavailable',
        'Workspace backup exceeded admitted destination capacity.'
      );
    }
    atomicWrite(join(stageDir, WORKSPACE_BACKUP_MANIFEST_FILE), manifestText);
    atomicWrite(join(stageDir, WORKSPACE_BACKUP_SEAL_FILE), sealText);

    const verified = await verify(stageDir);
    syncTreeBottomUpSync(stageDir);
    requireAbsent();
    renameSync(stageDir, bundleDir);
    syncCanonicalDirectory(backupParent);
    for (const ancestor of [...createdAncestors].reverse())
      syncCanonicalDirectory(dirname(ancestor));
    return verified;
  } catch (error) {
    try {
      removeTree(stageDir);
      syncCanonicalDirectory(stagingParent);
    } catch {
      // The first error says what happened. Core removes the rest when it starts.
    }
    if (error instanceof WorkerTaskError) throw error;
    throw new WorkerTaskError(
      'recovery_required',
      error instanceof Error ? error.message : 'Workspace backup capture failed.',
      { cause: error }
    );
  }
}

/**
 * Finds the backup that an earlier attempt of the same request sealed before a crash took its
 * answer. The manifest names the request, the person and the input, so the backup is the result of
 * that request and of no other. A backup that Core cannot read stops the search, because it could
 * be the one.
 */
function findBackupOfRequest(
  dataRoot: string,
  workspaceId: string,
  request: ServerWorkspaceBackupRequestBinding
): string | null {
  const parent = resolveDataRootPath(dataRoot, 'server', 'backups', 'workspaces', workspaceId);
  if (!lstatSync(parent, { throwIfNoEntry: false })) return null;
  const { deploymentId } = readDataRootLayoutMarker(dataRoot);
  for (const backupId of readdirSync(parent).sort(compareCodeUnits)) {
    let earlier: ServerWorkspaceBackupRequestBinding | null;
    try {
      earlier = verifyServerWorkspaceBackupSealSync({
        bundleDir: join(parent, backupId),
        expectedWorkspaceId: workspaceId,
        expectedBackupId: backupId,
        expectedDeploymentId: deploymentId,
        mayBeAsFound: true,
      }).manifest.request;
    } catch (error) {
      throw new WorkerTaskError(
        'recovery_required',
        `Existing backup "${backupId}" failed manifest/seal inspection and requires recovery: ${error instanceof Error ? error.message : 'invalid bundle metadata'}`,
        { cause: error }
      );
    }
    if (
      earlier?.command !== request.command ||
      earlier.requestId !== request.requestId ||
      earlier.actorId !== request.actorId
    )
      continue;
    if (earlier.inputHash !== request.inputHash)
      throw new WorkerTaskError(
        'idempotency_key_conflict',
        'A sealed backup already exists for this requestId with different input.'
      );
    return backupId;
  }
  return null;
}

/** What the system says when a disk or a file system does not give the bytes of a file back. */
const UNREADABLE = new Set([
  'EIO',
  'ENODATA',
  'EBADMSG',
  'EUCLEAN',
  'EILSEQ',
  'EREMOTEIO',
  'EACCES',
  'EPERM',
]);

/** Only failures to read source bytes can be submitted to the record owners as losses. */
export function isUnreadableSource(error: unknown): boolean {
  return UNREADABLE.has((error as NodeJS.ErrnoException).code ?? '');
}

/** A read failure is tolerable only when the owner independently named that loss. */
export function requireNamedWorkerLosses(
  unreadable: ReadonlyMap<string, UnreadableSourceFile>,
  lost: readonly LostWorkerFile[]
): void {
  const named = new Set(lost.map(({ path }) => path));
  for (const [path, { cause }] of unreadable)
    if (!named.has(path))
      throw new WorkerTaskError(
        'recovery_required',
        `A file of this Workspace cannot be read: ${path}`,
        { cause }
      );
}

export interface UnreadableSourceFile {
  readonly state: string;
  readonly cause: unknown;
}

/**
 * Bind the owners' omissions and the evidence behind them. During preservation the bytes
 * come from the verified copy, but file identities always come from the original Workspace.
 */
export function workerLossDigest(
  root: string,
  tree: MeasuredTree,
  unreadable: ReadonlyMap<string, UnreadableSourceFile>,
  lost: readonly LostWorkerFile[]
): string | null {
  if (!lost.length) return null;
  const losses = [...lost].sort((a, b) => compareCodeUnits(a.path, b.path));
  const paths = new Set(losses.map(({ path }) => path));
  // When neither description proves the other, the owner names the whole Context Package.
  // Keep both descriptions in the comparison without attributing the damage to either.
  for (const { path } of tree.directories) {
    if (!paths.has(path)) continue;
    paths.add(`${path}.json`);
    paths.add(`${path}/package.json`);
  }
  const measured = tree.files
    .filter(({ path }) => paths.has(path))
    .map(({ path, sha256 }) => ({
      path,
      sha256,
      state: fileState(lstatSync(join(root, path), { bigint: true })),
    }));
  const observations = losses.map((loss) => ({
    ...loss,
    unreadable: unreadable.get(loss.path)?.state ?? null,
  }));
  return sha256CanonicalJson({ observations, measured });
}

function keepsValues(purpose: ServerWorkspaceBackupPurpose | 'export') {
  return purpose === 'backup' || purpose === 'preservation';
}

/**
 * Copies the databases, files and directories of a Workspace that nobody writes to.
 *
 * With `unreadable`, a file that the disk does not give back is left out and named there with the
 * error. The caller decides what its loss means. Any other failure ends the copy.
 */
export async function copyWorkspaceTree(
  walked: WalkedWorkspaceBackupSource,
  stageDir: string,
  unreadable?: Map<string, UnreadableSourceFile>,
  purpose: ServerWorkspaceBackupPurpose | 'export' = 'export'
): Promise<ReturnType<typeof measureTree>> {
  const target = (path: string) => {
    const absolute = join(stageDir, ...path.split('/'));
    ensureCanonicalDirectory(dirname(absolute));
    return absolute;
  };
  // SQLite copies each database that can still change, so the copy holds one committed state.
  const databases = [
    {
      relPath: PORTABLE_WORKSPACE_DB_RELATIVE_PATH,
      sourcePath: walked.selectedWorkspaceDbPath,
      scrubVault: keepsValues(purpose) ? undefined : makeVaultHistoryInert,
    },
    ...walked.liveLightAppDbs.map((database) => ({ ...database, scrubVault: undefined })),
  ];
  for (const { relPath, sourcePath, scrubVault } of databases) {
    const copy = target(relPath);
    snapshotSqliteToPortableCopy(sourcePath, copy, { scrubVault });
    syncInstalledFile(copy);
  }
  for (const { relPath, sourcePath, bytes, mode } of walked.regularFiles) {
    let measured: ReturnType<typeof measureCanonicalFile>;
    try {
      // This only reads the source, so its failure says nothing about the destination.
      measured = measureCanonicalFile(sourcePath);
    } catch (error) {
      if (!unreadable || !isUnreadableSource(error)) throw error;
      const stat = lstatSync(sourcePath, { bigint: true });
      if (!stat.isFile() || Number(stat.size) !== bytes) throw error;
      unreadable.set(relPath, { state: fileState(stat), cause: error });
      continue;
    }
    if (measured.byteLength !== bytes) {
      throw new WorkerTaskError(
        'recovery_required',
        `Source file changed during Workspace capture: ${relPath}`
      );
    }
    const copy = target(relPath);
    await verifyPrivateFileCopy(sourcePath, measured, copy);
    chmodSync(copy, mode);
    syncInstalledFile(copy);
  }
  for (const { path } of walked.directories)
    ensureCanonicalDirectory(join(stageDir, ...path.split('/')));
  // The deepest directories come first, because a directory of the person can be read-only.
  for (const { path, mode } of [...walked.directories].sort(
    (a, b) => b.path.length - a.path.length
  ))
    chmodSync(join(stageDir, ...path.split('/')), mode);

  const staged = measureTree(stageDir);
  const expected = new Set(
    [...databases, ...walked.regularFiles]
      .map(({ relPath }) => relPath)
      .filter((path) => !unreadable?.has(path))
  );
  if (
    staged.files.length !== expected.size ||
    staged.files.some(({ path }) => !expected.has(path))
  ) {
    throw new WorkerTaskError(
      'recovery_required',
      'Workspace capture staged files do not match the walked source.'
    );
  }
  return staged;
}

export async function captureWorkspaceBackupAsync(
  input: BackupIdentity & {
    readonly expectedWorkerLossDigest?: string | null | undefined;
    readonly knowledgeBaseIds?: readonly string[] | undefined;
    readonly omittedVolumes?: readonly string[] | undefined;
  }
): Promise<FileWorkerWorkspaceBackupVerifyResult> {
  const { dataRoot, workspaceId, sourceGeneration, purpose, request } = input;
  if (request && (purpose === 'backup' || purpose === 'move')) {
    const backupId = findBackupOfRequest(dataRoot, workspaceId, request);
    if (backupId)
      return verifyWorkspaceBackup({
        dataRoot,
        workspaceId,
        backupId,
        expectedPurposes: [purpose],
        expectedRequest: request,
      });
  }
  const walked = await walkClosedWorkspace({ dataRoot, workspaceId, sourceGeneration });

  const verified = await publishWorkspaceBackup(
    input,
    async (stageDir) => {
      const unreadable = new Map<string, UnreadableSourceFile>();
      const staged = await copyWorkspaceTree(walked, stageDir, unreadable, purpose);
      for (const [path, { cause: error }] of unreadable)
        console.warn(`Workspace ${workspaceId}: the disk did not give back ${path}.`, error);
      // The owners read the copy before its manifest is written, so the manifest names every loss.
      const lost = await findLostWorkerFiles(
        portableCopy(
          workspaceId,
          stageDir,
          staged.files.map(({ path }) => path),
          new Set(unreadable.keys())
        )
      );
      requireNamedWorkerLosses(unreadable, lost);
      if (
        input.expectedWorkerLossDigest !== undefined &&
        workerLossDigest(walked.workspaceRoot, staged, unreadable, lost) !==
          input.expectedWorkerLossDigest
      )
        throw new WorkerTaskError(
          'restore_choice_changed',
          'The files lost from finished Workers changed after review. Review the updated comparison.'
        );
      return {
        knowledgeBaseIds: input.knowledgeBaseIds,
        inventory: [...staged.files],
        directories: [...walked.directories],
        omissions: [
          ...walked.omissions,
          ...(keepsValues(purpose)
            ? []
            : [{ what: 'vault-secret-material', reason: 'vault-scrubbed-on-copy' } as const]),
          ...(input.omittedVolumes ?? []).map((volumeRef) => ({
            what: `worker-volume:${volumeRef}`,
            reason: 'host-retained-volume-not-in-backup',
          })),
          ...lost.map(omissionOfWorkerFile),
        ],
      };
    },
    // The bundle still holds the bytes that the owners read.
    async (stageDir) =>
      verifyServerWorkspaceBackupBundleSync({
        bundleDir: stageDir,
        expectedWorkspaceId: workspaceId,
        expectedBackupId: input.backupId,
        expectedDeploymentId: readDataRootLayoutMarker(dataRoot).deploymentId,
        expectedPurposes: [purpose],
        expectedSourceGeneration: sourceGeneration,
        expectedRequest: request,
        verifySqlite: verifyPortableSqliteIntegrity,
      })
  );
  return {
    bundleDir: workspaceBackupDir(dataRoot, workspaceId, input.backupId),
    manifest: verified.manifest,
    manifestDigest: verified.manifestDigest,
    manifestSha256: verified.manifestSha256,
    sealSha256: verified.sealSha256,
    manifestByteLength: verified.manifestByteLength,
    sealByteLength: verified.sealByteLength,
    fileCount: verified.fileCount,
    totalBytes: verified.totalBytes,
  };
}

export async function verifyWorkspaceBackup(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly backupId: string;
  readonly expectedPurposes?: readonly ServerWorkspaceBackupPurpose[] | undefined;
  readonly expectedSourceGeneration?: number | undefined;
  readonly expectedRequest?: ServerWorkspaceBackupRequestBinding | null | undefined;
}): Promise<FileWorkerWorkspaceBackupVerifyResult> {
  const marker = readDataRootLayoutMarker(input.dataRoot);
  const bundleDir = workspaceBackupDir(input.dataRoot, input.workspaceId, input.backupId);
  if (
    !lstatSync(bundleDir, { throwIfNoEntry: false }) ||
    !lstatSync(join(bundleDir, WORKSPACE_BACKUP_MANIFEST_FILE), { throwIfNoEntry: false }) ||
    !lstatSync(join(bundleDir, WORKSPACE_BACKUP_SEAL_FILE), { throwIfNoEntry: false })
  ) {
    throw new WorkerTaskError('not_found', 'Workspace backup was not found.');
  }
  try {
    const verified = await verifyReadableBackup({
      bundleDir,
      expectedWorkspaceId: input.workspaceId,
      expectedBackupId: input.backupId,
      expectedDeploymentId: marker.deploymentId,
      expectedPurposes: input.expectedPurposes,
      expectedSourceGeneration: input.expectedSourceGeneration,
      expectedRequest: input.expectedRequest,
    });
    return {
      bundleDir: verified.bundleDir,
      manifest: verified.manifest,
      manifestDigest: verified.manifestDigest,
      manifestSha256: verified.manifestSha256,
      sealSha256: verified.sealSha256,
      manifestByteLength: verified.manifestByteLength,
      sealByteLength: verified.sealByteLength,
      fileCount: verified.fileCount,
      totalBytes: verified.totalBytes,
    };
  } catch (error) {
    if (error instanceof WorkerTaskError) throw error;
    throw new WorkerTaskError(
      'invalid_request',
      error instanceof Error ? error.message : 'Workspace backup verification failed.',
      { cause: error }
    );
  }
}
