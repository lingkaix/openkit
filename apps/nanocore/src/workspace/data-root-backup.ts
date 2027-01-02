import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import {
  DATA_ROOT_BACKUP_FORMAT_VERSION,
  type DataRootBackupManifest,
  parseDataRootBackupManifest,
} from '@openkit/config-schema';
import { compareCodeUnits } from '@openkit/protocol';
import {
  assertCanonicalRegularFile,
  copyPortableOriginalFile,
  createPrivateTree,
  measureCanonicalFile,
  measureCanonicalFileAsync,
  readLayoutDirectory,
  removePrivateTree,
  syncCanonicalDirectory,
  syncCanonicalTreeAsync,
} from '@openkit/storage';
import type Database from 'better-sqlite3';
import { assertEarlierReleaseRootRefused } from '../config/boot-config.js';
import { OperationError } from '../operation-error-core.js';
import { writeFileAtomic } from '../storage/atomic-file-write.js';
import {
  buildDataRootBackupOmissions,
  inventoryContainsForbiddenChannelState,
} from '../storage/backup-set.js';
import { canonicalDatabasesAreAtRest } from '../storage/cold-databases.js';
import {
  assertCoreJournalSupportsThisRelease,
  inspectServerOwnerFile,
  openSupportedScopeReadOnlySqlite,
  verifyCoreRestoreCopy,
  verifyExistingCoreBaseline,
  verifyServerOwnerRestoreCopy,
} from '../storage/db.js';
import { WorkerTaskError } from '../storage/file-worker-error.js';
import {
  readDataRootLayoutMarker,
  serverOwnerRelativePath,
  workspaceGenerationPath,
  workspaceLiveDir,
} from '../storage/fs-layout.js';
import {
  assertNativeBaseline,
  backupVersionMismatchMessage,
  isCapturedWorkspaceDatabasePath,
  readWorkspaceLegalHoldIdsInGenerationReadOnly,
  SPLIT_STORAGE_JOURNALS,
  type SplitStorageOwner,
  type StorageMigrationScope,
  scrubCapturedWorkspaceCopy,
  upgradeRestoreCopy,
  verifyPortableSqliteIntegrity,
  withReadOnlySqliteInWorker,
} from '../storage/migrate.js';
import type { CapturedDataRoot } from './data-root-capture.js';

/** File name for the data-root backup manifest. */
export const DATA_ROOT_BACKUP_MANIFEST_FILE = 'openkit-data-root-backup.json';

export type DataRootInventory = DataRootBackupManifest['contentInventory'];

/** A backup whose files and databases were checked. */
export interface VerifiedDataRootBackup {
  readonly manifest: DataRootBackupManifest;
  /** Inventory files whose bytes and digests were checked. */
  readonly checkedFiles: string[];
}

export interface SealDataRootBackupInput {
  readonly backupRoot: string;
  readonly backupId: string;
  readonly startedAt: string;
  readonly captured: CapturedDataRoot;
}

/** This release cannot read a database of the copy. */
class DatabaseNotAdmittedError extends Error {
  constructor(
    readonly path: string,
    options: { cause: unknown }
  ) {
    super(
      backupVersionMismatchMessage(options.cause) ??
        (options.cause instanceof Error ? options.cause.message : 'The database is not admitted.'),
      options
    );
  }
}

/** A Server owner database recorded in `core.sqlite` is absent from the backup inventory. */
class MissingRecordedServerOwnerError extends Error {
  constructor(readonly ownerPath: string) {
    super(`Restore backup is missing its recorded Server owner: ${ownerPath}.`);
  }
}

/** Non-deleted Workspace registry row required from a captured Core database. */
export interface CapturedWorkspaceRegistryRow {
  readonly workspace_id: string;
  readonly owner_user_id: string;
  readonly status: string;
  readonly lifecycle_state: string;
  readonly active_db_generation: number | null;
  readonly revision: number;
}

/**
 * Single owner of the non-deleted Workspace registry selection for backup admission and staged
 * whole-deployment restore reconciliation (`ENG-UNIFIED-MECHANISM-1229`).
 */
export function selectCapturedWorkspaceRegistryRows(
  readAll: (sql: string) => readonly CapturedWorkspaceRegistryRow[]
): readonly CapturedWorkspaceRegistryRow[] {
  return readAll(
    `SELECT workspace_id, owner_user_id, status, lifecycle_state, active_db_generation, revision
     FROM workspace_registry
     WHERE status <> 'deleted' AND lifecycle_state <> 'deleted'
     ORDER BY workspace_id`
  );
}

/**
 * Resolves the inventory-normalized relative path of one captured Workspace generation through the
 * `storage/fs-layout.ts` path and generation-validity owner.
 */
function capturedWorkspaceGenerationInventoryPath(
  root: string,
  workspaceId: string,
  generation: number
): string {
  const absolutePath = workspaceGenerationPath(
    workspaceLiveDir(root, workspaceId),
    workspaceId,
    generation
  );
  return relative(resolve(root), absolutePath).split(sep).join('/');
}

/** A non-deleted Workspace recorded in `core.sqlite` is missing its selected generation database in the backup inventory. */
class MissingRecordedWorkspaceError extends Error {
  constructor(
    readonly workspaceId: string,
    readonly databasePath: string | null,
    options?: ErrorOptions
  ) {
    super(
      databasePath
        ? `Restore backup is missing its recorded Workspace database: ${databasePath}.`
        : `Restore backup Workspace ${workspaceId} has no selected database generation.`,
      options
    );
  }
}

const digestText = (text: string) => `sha256:${createHash('sha256').update(text).digest('hex')}`;

/** Finishes a captured copy: it checks that a restore would admit it, and writes the manifest last. */
export async function sealDataRootBackup({
  backupId,
  backupRoot,
  captured,
  startedAt,
}: SealDataRootBackupInput): Promise<VerifiedDataRootBackup> {
  let contentInventory = [...captured.files]
    .map(([path, { bytes, digest }]) => ({ bytes, digest, path }))
    .sort((left, right) => compareCodeUnits(left.path, right.path));
  const legalHoldWorkspaceIds = new Set<string>();
  const retainedWorkerVolumes: string[] = [];
  const excludedWorkspaceIds = new Set(Object.keys(captured.excludedWorkspaceBackups.byWorkspace));
  try {
    if (!(await canonicalDatabasesAreAtRest(backupRoot))) {
      throw new WorkerTaskError(
        'recovery_required',
        'databases not proved closed at rest; the next start recovers them'
      );
    }
    assertEarlierReleaseRootRefused(backupRoot);
    await assertDatabasesAdmitted(backupRoot, contentInventory, 'seal', {
      captured,
      excludedWorkspaceIds,
      legalHoldWorkspaceIds,
      retainedWorkerVolumes,
    });
  } catch (cause) {
    if (cause instanceof WorkerTaskError) throw cause;
    if (cause instanceof OperationError) {
      throw new WorkerTaskError('recovery_required', cause.message, { cause });
    }
    if (cause instanceof MissingRecordedServerOwnerError) {
      throw new WorkerTaskError(
        'recovery_required',
        `Backup copy is missing its recorded Server database ${cause.ownerPath}.`,
        { cause }
      );
    }
    if (cause instanceof MissingRecordedWorkspaceError) {
      throw new WorkerTaskError(
        'recovery_required',
        cause.databasePath
          ? `Backup copy is missing its recorded Workspace database ${cause.databasePath}.`
          : `Backup copy Workspace ${cause.workspaceId} has no selected database generation.`,
        { cause }
      );
    }
    if (!(cause instanceof DatabaseNotAdmittedError)) throw cause;
    throw new WorkerTaskError(
      'recovery_required',
      `Core cannot read the database ${cause.path} of the copy.`,
      { cause }
    );
  }
  // Remove temporary desktop Channel message text once, only after every database passed
  // admission and integrity checks, so a damaged Workspace always reports recovery_required
  // with its exact database path (A-STO-30, A-STO-34, A-STO-123).
  const droppedSidecars = new Set<string>();
  const scrubbedEntries = new Map<string, { readonly bytes: number; readonly digest: string }>();
  for (const entry of contentInventory) {
    if (!isCapturedWorkspaceDatabasePath(entry.path)) continue;
    const copy = join(backupRoot, entry.path);
    let scrubbed: boolean;
    try {
      scrubbed = scrubCapturedWorkspaceCopy(copy);
    } catch (cause) {
      throw new WorkerTaskError(
        'recovery_required',
        `Core cannot read the database ${entry.path} of the copy.`,
        { cause }
      );
    }
    if (scrubbed) {
      const { byteLength: bytes, contentDigest: digest } = await measureCanonicalFileAsync(copy);
      scrubbedEntries.set(entry.path, { bytes, digest });
      droppedSidecars.add(`${entry.path}-wal`);
      droppedSidecars.add(`${entry.path}-shm`);
    }
  }
  if (scrubbedEntries.size > 0) {
    contentInventory = contentInventory
      .filter((entry) => !droppedSidecars.has(entry.path))
      .map((entry) => {
        const next = scrubbedEntries.get(entry.path);
        return next ? { bytes: next.bytes, digest: next.digest, path: entry.path } : entry;
      });
  }
  // The thread also serves secrets, so it does other work between two files.
  await syncCanonicalTreeAsync(backupRoot);
  const omissions = buildDataRootBackupOmissions({
    excludedBackups: captured.excludedWorkspaceBackups,
    legalHoldWorkspaceIds,
    retainedWorkerVolumes,
  });
  const completedAt = new Date().toISOString();
  const manifest: DataRootBackupManifest = {
    schemaVersion: 1,
    recordType: 'data-root-backup',
    id: backupId,
    ownerScope: 'server',
    lineage: {},
    createdAt: completedAt,
    updatedAt: completedAt,
    contentDigest: digestText(JSON.stringify(contentInventory)),
    redactionLevel: 'metadata',
    sensitivity: 'internal',
    requiredFeatures: [],
    extensions: {},
    sourceDeploymentId: readDataRootLayoutMarker(backupRoot).deploymentId,
    backupStartedAt: startedAt,
    backupCompletedAt: completedAt,
    backupMode: 'hot',
    consistency: 'crash-consistent',
    backupFormatVersion: DATA_ROOT_BACKUP_FORMAT_VERSION,
    contentInventory,
    omissions,
  };
  const path = join(backupRoot, DATA_ROOT_BACKUP_MANIFEST_FILE);
  writeFileAtomic(path, `${JSON.stringify(manifest, null, 2)}\n`);
  syncCanonicalDirectory(dirname(backupRoot));
  return { manifest, checkedFiles: contentInventory.map((entry) => entry.path) };
}

/**
 * Verifies a backup's Core database baseline before verification or restore touches any target,
 * classifying proved ledger version mismatches through `backupVersionMismatchMessage` while
 * preserving native causes, marker/pre-spine refusals, local damage, and scratch errors.
 */
export async function verifyBackupCoreBaseline(backupRoot: string): Promise<void> {
  try {
    await verifyExistingCoreBaseline(backupRoot, { requireS2Spine: true, kind: 'backup' });
  } catch (error) {
    if (backupVersionMismatchMessage(error) !== null) {
      throw new DatabaseNotAdmittedError(CORE_DB_BACKUP_PATH, { cause: error });
    }
    throw error;
  }
}

/** Checks a stored backup as a restore does, without changing it. */
export async function verifyDataRootBackup(backupRoot: string): Promise<VerifiedDataRootBackup> {
  const verified = await verifyDataRootInventory(backupRoot);
  assertEarlierReleaseRootRefused(backupRoot, 'backup');
  await verifyBackupCoreBaseline(backupRoot);
  await assertDatabasesAdmitted(backupRoot, verified.manifest.contentInventory, 'verify');
  return verified;
}

/** Checks that a backup holds exactly the files that its manifest names, byte for byte. */
export async function verifyDataRootInventory(backupRoot: string): Promise<VerifiedDataRootBackup> {
  const original = JSON.parse(
    await readFile(join(backupRoot, DATA_ROOT_BACKUP_MANIFEST_FILE), 'utf8')
  );
  const manifest = parseDataRootBackupManifest(original, { supportedFeatures: [] });
  // The writer hashes its stored field order, which the schema parser can change.
  if (manifest.contentDigest !== digestText(JSON.stringify(original.contentInventory)))
    throw new Error('Backup manifest content digest does not match its inventory.');
  if (inventoryContainsForbiddenChannelState(manifest.contentInventory))
    throw new Error('Cannot restore a backup that contains Channel state.');
  const expected = new Set(manifest.contentInventory.map(({ path }) => path));
  for (const entry of await readdir(backupRoot, { recursive: true, withFileTypes: true })) {
    const path = relative(backupRoot, join(entry.parentPath, entry.name)).split(sep).join('/');
    if (entry.isDirectory() || path === DATA_ROOT_BACKUP_MANIFEST_FILE) continue;
    if (!entry.isFile()) throw new Error(`Backup tree contains unsupported file type: ${path}`);
    if (!expected.has(path)) throw new Error(`Backup file missing from inventory: ${path}`);
  }
  for (const { bytes, digest, path } of manifest.contentInventory) {
    const found = await measureCanonicalFileAsync(join(backupRoot, path));
    if (found.byteLength !== bytes) throw new Error(`Size mismatch for backup file ${path}`);
    if (found.contentDigest !== digest) throw new Error(`Digest mismatch for backup file ${path}`);
  }
  if (readDataRootLayoutMarker(backupRoot).deploymentId !== manifest.sourceDeploymentId) {
    throw new Error('Backup manifest deployment does not match the backup Data Root.');
  }
  return { manifest, checkedFiles: [...expected].sort() };
}

/** Checks the same retained definition bytes for standalone verification and private restore inspection. */
function assertCapturedAppDefinition(
  root: string,
  appPath: string,
  row: { schemaDigest: string } | undefined
): void {
  if (!row?.schemaDigest?.startsWith('sha256:')) {
    throw new Error(`Captured Light App is missing schema digest: ${appPath}`);
  }
  const hex = row.schemaDigest.slice('sha256:'.length);
  const definitionPath = join(root, appPath, 'definitions', `${hex}.json`);
  if (!existsSync(definitionPath)) {
    throw new Error(`Captured Light App is missing definition bytes: ${appPath}`);
  }
  if (measureCanonicalFile(definitionPath).contentDigest !== row.schemaDigest) {
    throw new Error(`Captured Light App definition digest mismatch: ${appPath}`);
  }
}

/** Non-secret deployment data-root backup posture summary read from `<dataRoot>.backups`. */
export interface DataRootBackupPostureSummary {
  readonly latestBackupAt: string | null;
  /** Unreadable or unadmitted backups newer than `latestBackupAt`, or all when none is admitted. */
  readonly unreadableNewerCount: number;
}

const CORE_DB_BACKUP_PATH = 'server/db/core.sqlite';
const ENVIRONMENT_ERROR_CODES = new Set([
  'ENOSPC',
  'EDQUOT',
  'EROFS',
  'EACCES',
  'EPERM',
  'EMFILE',
  'ENFILE',
  'ENOMEM',
  'EIO',
  'SQLITE_FULL',
  'SQLITE_NOMEM',
  'SQLITE_IOERR',
]);

/** Whether an error reflects host capacity, permissions, or temp-copy failure rather than a bad backup. */
export function isBackupInspectionEnvironmentError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current !== null && current !== undefined; depth += 1) {
    const code = (current as { readonly code?: unknown } | null)?.code;
    if (
      code === 'migration_core_inspection_unsafe' ||
      (typeof code === 'string' &&
        (ENVIRONMENT_ERROR_CODES.has(code) ||
          code.startsWith('SQLITE_IOERR') ||
          code.startsWith('SQLITE_CANTOPEN')))
    ) {
      return true;
    }
    current = (current as { readonly cause?: unknown }).cause;
  }
  return false;
}

/**
 * Inspects `<dataRoot>.backups` newest-first and stops at the first backup Core admits, using the
 * same manifest rules and boot's async `tmpdir()` Core baseline check without writing into the
 * backup directory. Backups older than the newest admitted one are ignored; temp-copy/disk errors
 * propagate so posture reports `backup_state_unknown`.
 */
export async function summarizeDataRootBackups(
  dataRoot: string,
  deploymentId: string
): Promise<DataRootBackupPostureSummary> {
  const backupParent = `${dataRoot}.backups`;
  let parentStats: Awaited<ReturnType<typeof lstat>>;
  try {
    parentStats = await lstat(backupParent);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
      return { latestBackupAt: null, unreadableNewerCount: 0 };
    }
    throw error;
  }
  if (!parentStats.isDirectory() || parentStats.isSymbolicLink()) {
    throw new Error('Data-root backup directory is not a regular directory.');
  }

  const dirEntries = await readdir(backupParent, { withFileTypes: true });
  const items: Array<
    | {
        readonly kind: 'candidate';
        readonly sortAt: string;
        readonly backupRoot: string;
        readonly entries: Map<string, DataRootInventory[number]>;
      }
    | { readonly kind: 'invalid'; readonly sortAt: string }
  > = [];

  for (const entry of dirEntries) {
    if (entry.name.startsWith('.')) continue;
    const backupRoot = join(backupParent, entry.name);
    const stats = await lstat(backupRoot);
    const fallbackSortAt = new Date(stats.mtimeMs).toISOString();
    if (!entry.isDirectory()) {
      items.push({ kind: 'invalid', sortAt: fallbackSortAt });
      continue;
    }
    try {
      const original = JSON.parse(
        await readFile(join(backupRoot, DATA_ROOT_BACKUP_MANIFEST_FILE), 'utf8')
      ) as { contentInventory?: unknown };
      const manifest = parseDataRootBackupManifest(original, { supportedFeatures: [] });
      const entries = new Map(manifest.contentInventory.map((item) => [item.path, item]));
      if (
        manifest.contentDigest !== digestText(JSON.stringify(original.contentInventory)) ||
        manifest.sourceDeploymentId !== deploymentId ||
        readDataRootLayoutMarker(backupRoot).deploymentId !== manifest.sourceDeploymentId ||
        inventoryContainsForbiddenChannelState(manifest.contentInventory) ||
        !entries.has(CORE_DB_BACKUP_PATH)
      ) {
        items.push({ kind: 'invalid', sortAt: manifest.backupCompletedAt || fallbackSortAt });
        continue;
      }
      items.push({
        kind: 'candidate',
        sortAt: manifest.backupCompletedAt,
        backupRoot,
        entries,
      });
    } catch (error) {
      if (isBackupInspectionEnvironmentError(error)) throw error;
      items.push({ kind: 'invalid', sortAt: fallbackSortAt });
    }
  }

  items.sort((left, right) => compareCodeUnits(right.sortAt, left.sortAt));
  let unreadableNewerCount = 0;
  let latestBackupAt: string | null = null;
  for (const item of items) {
    if (item.kind === 'invalid') {
      unreadableNewerCount += 1;
      continue;
    }
    try {
      for (const suffix of ['', '-wal', '-journal']) {
        const entry = item.entries.get(`${CORE_DB_BACKUP_PATH}${suffix}`);
        if (!entry) continue;
        const measured = await measureCanonicalFileAsync(join(item.backupRoot, entry.path));
        if (measured.byteLength !== entry.bytes || measured.contentDigest !== entry.digest) {
          throw new Error(`Backup database member mismatch: ${entry.path}.`);
        }
      }
      await verifyExistingCoreBaseline(item.backupRoot);
      latestBackupAt = item.sortAt;
      break;
    } catch (error) {
      if (isBackupInspectionEnvironmentError(error)) throw error;
      unreadableNewerCount += 1;
    }
  }

  return { latestBackupAt, unreadableNewerCount };
}

/** Only the unpublished restore tree may keep the migrations used to inspect an earlier capture. */
export function prepareStagedDatabases(
  stagingRoot: string,
  inventory: DataRootInventory
): Promise<void> {
  return assertDatabasesAdmitted(stagingRoot, inventory, 'restore');
}

/**
 * Checks that each database of a copy is whole, that this release can read it, and that each Light
 * App has the definition that its database names.
 *
 * SQLite can create files next to a database that it only reads. So each database and its log are
 * read in a private copy beside the tree, one at a time.
 */
async function assertDatabasesAdmitted(
  root: string,
  inventory: DataRootInventory,
  purpose: 'seal' | 'verify' | 'restore',
  sealContext?: {
    readonly captured: CapturedDataRoot;
    readonly excludedWorkspaceIds: ReadonlySet<string>;
    readonly legalHoldWorkspaceIds: Set<string>;
    readonly retainedWorkerVolumes: string[];
  }
): Promise<void> {
  const options = { requireCurrent: purpose === 'seal' };
  const entries = new Map(inventory.map((entry) => [entry.path, entry]));
  if (!entries.has(CORE_DB_BACKUP_PATH))
    throw new Error('Restore backup is missing its canonical Core database.');
  for (const { path } of inventory) {
    const basePath = path.replace(/-(?:wal|shm|journal)$/, '');
    const binding = databaseBinding(basePath);
    if (!binding) continue;
    if (path !== basePath) {
      if (!entries.has(basePath))
        throw new Error(`Restore backup has a SQLite sidecar without its database: ${basePath}.`);
      continue;
    }
    const inspectionRoot = await createPrivateTree(
      purpose === 'verify' ? tmpdir() : dirname(root),
      '.ledger-admission-'
    );
    const dbPath = join(inspectionRoot, basename(path));
    let sqlite: Database.Database | undefined;
    try {
      // SHM is disposable cache. Journal and committed WAL bytes can affect admission.
      for (const suffix of ['', '-wal', '-journal']) {
        const entry = entries.get(`${path}${suffix}`);
        if (!entry) continue;
        const source = join(root, entry.path);
        const copy = `${dbPath}${suffix}`;
        const metadata = assertCanonicalRegularFile(source);
        if (metadata.nlink !== 1 || metadata.size !== entry.bytes)
          throw new Error(`Restore database member changed: ${entry.path}.`);
        // This unpublished stage can sit below a search-only ancestor. Check the copy
        // against the sealed inventory before giving any bytes to SQLite.
        copyPortableOriginalFile(source, copy, entry.bytes);
        if (
          assertCanonicalRegularFile(copy).size !== entry.bytes ||
          measureCanonicalFile(copy).contentDigest !== entry.digest
        )
          throw new Error(`Restore database copy does not match the backup: ${entry.path}.`);
      }
      verifyPortableSqliteIntegrity(dbPath);
      if ('owner' in binding) verifyServerOwnerRestoreCopy(dbPath, binding.owner, options);
      else if (binding.scope === 'core') {
        verifyCoreRestoreCopy(dbPath, options);
        // Preserve the captured journal before any upgrade. A prefix that stops before 0015 is an
        // earlier release; pending migrations after 0015 remain ordinary upgrades.
        if (purpose !== 'seal') assertCoreJournalSupportsThisRelease(dbPath, 'backup');
      }

      // Authenticate the captured bytes before migration. Never update an immutable App snapshot.
      const scope = 'owner' in binding ? SPLIT_STORAGE_JOURNALS[binding.owner] : binding.scope;
      const live = scope !== 'app' || path.endsWith('/data.sqlite');
      if (purpose !== 'seal') {
        upgradeRestoreCopy(dbPath, scope);
        if (purpose === 'restore' && live) upgradeRestoreCopy(join(root, path), scope);
      }
      if ('owner' in binding) {
        if (sealContext && binding.owner === 'nanohost') {
          withReadOnlySqliteInWorker(dbPath, (nhSqlite) => {
            const hasVolumes =
              nhSqlite
                .prepare(
                  "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'worker_storage_bindings'"
                )
                .get() !== undefined;
            if (!hasVolumes) return;
            const rows = nhSqlite
              .prepare(
                "SELECT storage_ref AS storageRef FROM worker_storage_bindings WHERE state <> 'purged' ORDER BY storage_ref"
              )
              .all() as Array<{ readonly storageRef: string }>;
            for (const row of rows) sealContext.retainedWorkerVolumes.push(row.storageRef);
          });
        }
        continue;
      }
      // Read-only SQLite opens can leave -wal/-shm beside a WAL-mode database, so inspect only the private copy.
      sqlite = openSupportedScopeReadOnlySqlite(dbPath, binding.scope);
      if (binding.scope === 'core') {
        for (const owner of Object.keys(SPLIT_STORAGE_JOURNALS) as SplitStorageOwner[]) {
          const recorded = sqlite
            .prepare('SELECT 1 FROM server_settings WHERE key = ?')
            .get(`storage.server-owner:${owner}`);
          const ownerPath = serverOwnerRelativePath(owner);
          if (recorded && !entries.has(ownerPath)) {
            throw new MissingRecordedServerOwnerError(ownerPath);
          }
        }
        if (sealContext) {
          const deletedRows = sqlite
            .prepare(
              "SELECT workspace_id FROM workspace_registry WHERE status = 'deleted' OR lifecycle_state = 'deleted'"
            )
            .all() as Array<{ readonly workspace_id: string }>;
          for (const { workspace_id: deletedWorkspaceId } of deletedRows) {
            const prefix = `workspaces/${deletedWorkspaceId}`;
            const hasUncleanedDir =
              sealContext.captured.directories.has(prefix) ||
              [...sealContext.captured.files.keys()].some((filePath) =>
                filePath.startsWith(`${prefix}/`)
              );
            if (hasUncleanedDir) {
              throw new WorkerTaskError(
                'recovery_required',
                `Backup copy contains an uncleaned deleted Workspace directory: ${prefix}.`
              );
            }
          }
        }
        // Consume the single shared non-deleted Workspace registry selection and fs-layout path owner.
        const requiredWorkspaces = selectCapturedWorkspaceRegistryRows(
          (sql) => sqlite!.prepare(sql).all() as CapturedWorkspaceRegistryRow[]
        );
        for (const {
          workspace_id: workspaceId,
          active_db_generation: activeDbGeneration,
        } of requiredWorkspaces) {
          if (activeDbGeneration === null) {
            throw new MissingRecordedWorkspaceError(workspaceId, null);
          }
          let workspacePath: string;
          try {
            workspacePath = capturedWorkspaceGenerationInventoryPath(
              root,
              workspaceId,
              activeDbGeneration
            );
          } catch (error) {
            throw new MissingRecordedWorkspaceError(workspaceId, null, { cause: error });
          }
          if (!entries.has(workspacePath)) {
            throw new MissingRecordedWorkspaceError(workspaceId, workspacePath);
          }
        }
        continue;
      }
      assertNativeBaseline(sqlite, binding.scope);
      if (sealContext && binding.scope === 'workspace') {
        const wsMatch = /^workspaces\/([^/]+)\/db\//.exec(path);
        const workspaceId = wsMatch?.[1];
        if (
          workspaceId &&
          sealContext.excludedWorkspaceIds.has(workspaceId) &&
          readWorkspaceLegalHoldIdsInGenerationReadOnly(dbPath, workspaceId).length > 0
        ) {
          sealContext.legalHoldWorkspaceIds.add(workspaceId);
        }
      }
      if (binding.scope !== 'app' || !path.endsWith('/data.sqlite')) continue;
      const appPath = dirname(path);
      const row = sqlite
        .prepare('SELECT schema_digest AS schemaDigest FROM app_metadata LIMIT 1')
        .get() as { schemaDigest: string } | undefined;
      assertCapturedAppDefinition(root, appPath, row);
    } catch (error) {
      if (
        error instanceof WorkerTaskError ||
        error instanceof MissingRecordedServerOwnerError ||
        error instanceof MissingRecordedWorkspaceError
      ) {
        throw error;
      }
      throw new DatabaseNotAdmittedError(path, { cause: error });
    } finally {
      try {
        sqlite?.close();
      } finally {
        await removePrivateTree(inspectionRoot);
      }
    }
  }
}

/** Refuses a backup without a database of a Server owner that the target already has. */
export async function assertTargetOwnersCovered(
  inventory: DataRootInventory,
  targetRoot: string
): Promise<void> {
  const entries = new Set(inventory.map(({ path }) => path));
  for (const owner of Object.keys(SPLIT_STORAGE_JOURNALS) as SplitStorageOwner[]) {
    // For Server Knowledge, the backup's Core database records whether the store existed then;
    // restoring a backup taken before first use cleanly restores it as unused.
    if (owner === 'server-knowledge') continue;
    const path = serverOwnerRelativePath(owner);
    if (!entries.has(path) && (await inspectServerOwnerFile(targetRoot, owner)))
      throw new Error(`Restore backup is missing the target's existing Server owner: ${path}.`);
  }
  const targetServer = join(targetRoot, 'server');
  for (const { name: kind } of readLayoutDirectory(targetServer)) {
    if (kind !== 'services' && kind !== 'extensions') continue;
    const ownerRoot = join(targetServer, kind);
    for (const owner of readLayoutDirectory(ownerRoot)) {
      if (!owner.isDirectory()) continue;
      const hasDatabase = readLayoutDirectory(join(ownerRoot, owner.name)).some(({ name }) =>
        /^state\.sqlite(?:-(?:wal|shm|journal))?$/.test(name)
      );
      if (!hasDatabase) continue;
      const path = `server/${kind}/${owner.name}/state.sqlite`;
      databaseBinding(path, 'target');
      if (!entries.has(path))
        throw new Error(`Restore backup is missing the target's existing Server owner: ${path}.`);
    }
  }
}

/** Whether a Data Root path is one of the canonical SQLite databases admitted by OpenKit. */
export function isAdmittedDataRootDatabasePath(path: string): boolean {
  try {
    return databaseBinding(path) !== undefined;
  } catch {
    return false;
  }
}

/** Maps a canonical database path to the journal that owns its bytes. */
function databaseBinding(
  path: string,
  location: 'backup' | 'target' = 'backup'
): { scope: StorageMigrationScope } | { owner: SplitStorageOwner } | undefined {
  if (path === CORE_DB_BACKUP_PATH) return { scope: 'core' };
  if (path === 'server/knowledge/knowledge.sqlite') return { owner: 'server-knowledge' };
  if (/^users\/[^/]+\/db\/user\.sqlite$/.test(path)) return { scope: 'user' };
  if (/^workspaces\/([^/]+)\/db\/ws_\1\.gen_[1-9]\d*\.sqlite$/.test(path))
    return { scope: 'workspace' };
  if (
    /^workspaces\/[^/]+\/light-apps\/[^/]+\/(?:data\.sqlite|snapshots\/[^/]+\.sqlite)$/.test(path)
  )
    return { scope: 'app' };
  if (!/^server\/(?:services|extensions)\/[^/]+\/state\.sqlite$/.test(path)) return undefined;
  const owner = (Object.keys(SPLIT_STORAGE_JOURNALS) as SplitStorageOwner[]).find(
    (id) => path === serverOwnerRelativePath(id)
  );
  if (!owner) throw new Error(`Restore ${location} has an unsupported Server owner: ${path}.`);
  return { owner };
}
