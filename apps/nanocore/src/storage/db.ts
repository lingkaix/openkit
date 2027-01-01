import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  assertCanonicalDirectory,
  copyFileForCut,
  createPrivateTree,
  readLayoutDirectory,
  removePrivateTree,
} from '@openkit/storage';
import Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { assertScopeAdmitted, isScopeAdmitted } from '../bootstrap/readiness.js';
import { BootConfigError } from '../config/mode.js';
import type { ReleaseWorkerImageResolution } from '../diagnostics/release-identity.js';
import { isSqliteLockError, OperationError } from '../operation-error-core.js';
import { closeVaultReaders } from '../vault/vault-home-readers.js';
import { configureOwnedSqlite } from './control-store-config.js';
import {
  bindWorkspaceGenerationReader,
  coreDbPath,
  ensureLayout,
  ensureLayoutDirectories,
  ensureUserLayout,
  ensureWorkspaceLayout,
  inspectServerOwnerFile,
  readDataRootLayoutMarker,
  resolveDataRootPath,
  serverStoragePath,
  userDbPath,
  workspaceDbPath,
  workspaceGenerationPath,
  workspaceLiveDir,
} from './fs-layout.js';
import {
  assertCurrentCoreSchema,
  assertCurrentServerOwnerSchema,
  assertNoSymlinkSegmentsInRoot,
  assertSupportedNativeLedger,
  readCoreJournal,
  readServerOwnerJournal,
  ServerOwnerAdmissionError,
  type SplitStorageOwner,
  type StorageMigrationScope,
  withPrivateReadOnlyDatabase,
  withStoppedSqliteInspection,
} from './migrate.js';
import * as schema from './schema/index.js';
import { readWorkspaceIdentityInTx } from './workspace-identity-read.js';

export { inspectServerOwnerFile, isScopeAdmitted, serverStoragePath, workspaceDbPath };

/** Returns absent only for a missing filesystem entry. */
async function serverOwnerMetadata(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

/**
 * Open NanoCore SQLite database handles.
 */
export interface CoreDb {
  /** Database ownership scope. */
  scope: 'core';
  /** One-use process-local proof captured before fresh deployment initialization; never inferred from an empty User lookup. */
  canInitializeLocalUser: boolean;
  /** Raw better-sqlite3 connection for low-level migration checks. */
  sqlite: Database.Database;
  /** Drizzle ORM database client bound to the NanoCore schema. */
  db: BetterSQLite3Database<typeof schema>;
  /** Absolute data root that owns the database file. */
  dataRoot: string;
}

/** Native User identity only. A database connection never travels with it. */
export interface UserScope {
  readonly scope: 'user';
  readonly dataRoot: string;
  readonly userId: string;
}

/**
 * Open user-scoped SQLite database handle.
 */
export interface UserDb {
  /** Database ownership scope. */
  scope: 'user';
  /** Raw better-sqlite3 connection for user-scope storage. */
  sqlite: Database.Database;
  /** Absolute data root that owns the database file. */
  dataRoot: string;
  /** User id that owns this database. */
  userId: string;
}

/**
 * Open workspace-scoped SQLite database handle.
 */
export interface WorkspaceDb {
  /** Database ownership scope. */
  scope: 'workspace';
  /** Raw better-sqlite3 connection for workspace-scope storage. */
  sqlite: Database.Database;
  /** Drizzle ORM database client bound to the NanoCore schema. */
  db: BetterSQLite3Database<typeof schema>;
  /** Absolute data root that owns the database file. */
  dataRoot: string;
  /** Workspace id that owns this database. */
  workspaceId: string;
}

/** Binds ORM access to the exact admitted Core connection; never opens, migrates, closes or grants fresh initialization. */
export function bindCoreSqlite(
  sqlite: Database.Database,
  dataRoot: string,
  canInitializeLocalUser = false
): CoreDb {
  return {
    scope: 'core',
    canInitializeLocalUser,
    sqlite,
    db: drizzle(sqlite, { schema }),
    dataRoot,
  };
}

/** Binds a supplied Workspace connection; raw-only readers avoid ORM construction, while the admitting caller owns identity and lifetime. */
export function bindWorkspaceSqlite(
  sqlite: Database.Database,
  dataRoot: string,
  workspaceId: string
): WorkspaceDb {
  let db: WorkspaceDb['db'] | undefined;
  return {
    scope: 'workspace',
    sqlite,
    get db() {
      db ??= drizzle(sqlite, { schema });
      return db;
    },
    dataRoot,
    workspaceId,
  };
}

/** Opens one connection; scoped admission and pure integrity inspection retain their separate policies. */
function openSqliteConnection(
  path: string,
  options: { fileMustExist?: boolean; readonly?: boolean },
  timeout = 5
): Database.Database {
  return new Database(path, { ...options, timeout });
}

/** Tests the same owned file presence for initialization and integrity admission. */
function sqlitePathExists(path: string): boolean {
  return existsSync(path);
}

/**
 * Opens owned authority and reapplies its connection-local read or durability policy.
 *
 * Read-only handles stay query-only and never configure WAL or schema. Writable handles require FULL synchronization on every open because that setting does not persist in the file. Close failed opens locally.
 *
 * @param path Owned database path.
 * @param scope Exact physical journal scope.
 * @param options Existing-file and read-only policy.
 * @param busyTimeoutMs Scope-owned lock wait, applied before writable configuration.
 * @returns Configured owned SQLite connection.
 * @throws When the file cannot open or its connection policy cannot be applied.
 */
function openOwnedSqlite(
  path: string,
  scope: StorageMigrationScope,
  options: { fileMustExist?: boolean; readonly?: boolean } = {},
  busyTimeoutMs = 5,
  dataRoot?: string
): Database.Database {
  // Even closing a writable connection can checkpoint a retained WAL. Admit existing
  // history through the stopped-inspection owner before any mutable connection can be constructed.
  if (!options.readonly && sqlitePathExists(path)) {
    withStoppedSqliteInspection(
      path,
      (inspection) => {
        assertSupportedNativeLedger(inspection, scope);
      },
      { timeoutMs: busyTimeoutMs, ...(dataRoot ? { dataRoot } : {}) }
    );
  } else if (dataRoot && sqlitePathExists(path)) {
    assertNoSymlinkSegmentsInRoot(path, dataRoot);
  }
  const sqlite = openSqliteConnection(path, options, busyTimeoutMs);
  try {
    if (busyTimeoutMs !== 5) sqlite.pragma(`busy_timeout = ${busyTimeoutMs}`);
    // A read-only open cannot rewrite the file. Admission still runs before any WAL switch.
    if (options.readonly) sqlite.pragma('query_only = ON');
    assertSupportedNativeLedger(sqlite, scope);
    if (!options.readonly) configureOwnedSqlite(sqlite);
    return sqlite;
  } catch (error) {
    sqlite.close();
    throw error;
  }
}

/**
 * Opens existing scope history or its private restore copy through the read-only admission owner.
 * The caller owns path admission and lifetime; this neither creates storage nor applies SQL.
 * @param path Existing admitted database path.
 * @param scope Exact journal scope supplied by the physical or restore owner.
 * @param busyTimeoutMs Existing owner lock-wait policy.
 * @returns Read-only, query-only connection after supported-ledger admission.
 */
export function openSupportedScopeReadOnlySqlite(
  path: string,
  scope: StorageMigrationScope,
  busyTimeoutMs = 5
): Database.Database {
  return openOwnedSqlite(path, scope, { fileMustExist: true, readonly: true }, busyTimeoutMs);
}

/** Checks the exact shipped journal and schema on an already selected owner connection. */
export function assertCurrentServerOwnerConnection(
  sqlite: Database.Database,
  owner: SplitStorageOwner
): void {
  assertCurrentServerOwnerSchema(sqlite, owner, () => openSqliteConnection(':memory:', {}));
}

/**
 * Checks a private backup or restore copy against its exact split owner's shipped journal.
 * Verify and restore accept an earlier valid prefix so the next start can upgrade it; live
 * backup sealing requires the complete shipped schema (`requireCurrent: true`).
 */
export function verifyServerOwnerRestoreCopy(
  path: string,
  owner: SplitStorageOwner,
  options?: { readonly requireCurrent?: boolean }
): void {
  withStoppedSqliteInspection(
    path,
    (sqlite) => {
      if (options?.requireCurrent) assertCurrentServerOwnerConnection(sqlite, owner);
      else readServerOwnerJournal(sqlite, owner, () => openSqliteConnection(':memory:', {}));
    },
    { allowReadOnlyRollbackFile: true }
  );
}

/**
 * Checks a private Core backup or restore copy against the shipped Core journal.
 * Verify and restore accept an earlier valid prefix so the next start can upgrade it; live
 * backup sealing requires the complete shipped schema (`requireCurrent: true`).
 */
export function verifyCoreRestoreCopy(
  path: string,
  options?: { readonly requireCurrent?: boolean }
): void {
  withStoppedSqliteInspection(
    path,
    (sqlite) => {
      if (options?.requireCurrent) {
        assertCurrentCoreSchema(sqlite, () => openSqliteConnection(':memory:', {}));
      } else {
        readCoreJournal(sqlite, () => openSqliteConnection(':memory:', {}));
      }
    },
    { allowReadOnlyRollbackFile: true }
  );
}

/** A new installation would give up the data, so a deployment that lost its database restores a backup first. */
const RESTORE_GUIDANCE =
  'Keep the deployment stopped and restore its latest deployment backup, as "Backup And Restore" in skills/openkit-ops/references/nanocore-operations.en.md describes. Install OpenKit again only when there is no backup.';

function lostCoreDatabaseMessage(state: 'empty in' | 'missing from'): string {
  return `Core database is ${state} an existing deployment, and Core created no new one. ${RESTORE_GUIDANCE}`;
}

/** Whether SQLite itself proved that the file is not an intact database. */
function isDamagedDatabase(error: unknown): boolean {
  const code = (error as { readonly code?: unknown } | null)?.code;
  return (
    typeof code === 'string' && (code === 'SQLITE_NOTADB' || code.startsWith('SQLITE_CORRUPT'))
  );
}

/** Inspects Core and its committed WAL without touching canonical SQLite sidecars. */
export async function verifyExistingCoreBaseline(
  dataRoot: string,
  options?: {
    readonly requireS2Spine?: boolean | undefined;
    readonly kind?: 'root' | 'backup' | undefined;
  }
): Promise<void> {
  const path = serverStoragePath(dataRoot, 'control-kernel');
  let present: Awaited<ReturnType<typeof inspectServerOwnerFile>>;
  try {
    present = await inspectServerOwnerFile(dataRoot, 'control-kernel');
  } catch (error) {
    if (!(error instanceof ServerOwnerAdmissionError)) throw error;
    // The inspection answers `corrupt` for an empty file and `recovery-required` for a journal without its database.
    if (error.reason === 'corrupt' || error.reason === 'recovery-required')
      throw new BootConfigError(
        'migration_unsupported_core',
        lostCoreDatabaseMessage(error.reason === 'corrupt' ? 'empty in' : 'missing from'),
        { cause: error }
      );
    throw new BootConfigError(
      'migration_unsupported_core',
      `OpenKit cannot open the Core database: its files are not ordinary files in the expected place. Core did not change them. ${RESTORE_GUIDANCE}`,
      { cause: error }
    );
  }
  if (!present)
    throw new BootConfigError(
      'migration_unsupported_core',
      lostCoreDatabaseMessage('missing from')
    );

  const [root, scratch] = await Promise.all([realpath(dataRoot), realpath(tmpdir())]);
  const relativeScratch = relative(root, scratch);
  if (
    relativeScratch === '' ||
    (!isAbsolute(relativeScratch) &&
      relativeScratch !== '..' &&
      !relativeScratch.startsWith(`..${sep}`))
  )
    throw new BootConfigError(
      'migration_core_inspection_unsafe',
      'Core inspection requires a temporary directory outside DATA_ROOT.'
    );

  const inspectionRoot = await createPrivateTree(scratch, 'openkit-core-admission-');
  const inspectionPath = join(inspectionRoot, 'core.sqlite');
  try {
    for (const suffix of ['', '-wal', '-journal']) {
      const sourcePath = `${path}${suffix}`;
      const metadata = suffix ? await serverOwnerMetadata(sourcePath) : present;
      if (!metadata) continue;
      await copyFileForCut({
        sourcePath,
        destinationPath: `${inspectionPath}${suffix}`,
        maxBytes: metadata.size,
        mode: 0o600,
      });
    }
    const sqlite = openSqliteConnection(inspectionPath, { fileMustExist: true, readonly: true });
    try {
      sqlite.pragma('query_only = ON');
      const journal = readCoreJournal(sqlite, () => openSqliteConnection(':memory:', {}));
      if (options?.requireS2Spine && journal.rows.length < S2_CORE_SPINE_APPLIED_COUNT) {
        throw new OperationError(
          'unconverted_root_requires_stopped_conversion',
          options.kind === 'backup'
            ? 'This whole-Server backup comes from an earlier release. This release supports a fresh install only. Nothing was changed. Install a fresh Data Root, or restore only a whole-Server backup made by this release.'
            : 'This Data Root comes from an earlier release. This release supports a fresh install only. Nothing was changed. Install a fresh Data Root, or restore only a whole-Server backup made by this release.',
          409
        );
      }
    } finally {
      sqlite.close();
    }
  } catch (error) {
    if (!isDamagedDatabase(error)) throw error;
    throw new BootConfigError(
      'migration_unsupported_core',
      `Core database is damaged, and Core did not change it. ${RESTORE_GUIDANCE}`,
      { cause: error }
    );
  } finally {
    await removePrivateTree(inspectionRoot);
  }
}

const RESTORE_STOPPED_HOLD_GUIDE =
  'See Recover A Stopped Restore Hold in the NanoCore operations guide.';

interface RestoreInProgressMarker {
  readonly dataRoot: string;
  readonly replacedRoot: string | null;
  readonly stagingRoot: string;
  readonly backupId: string;
}

function restorePathEntryExists(path: string): boolean | null {
  try {
    return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
  } catch {
    return null;
  }
}

function readRestoreInProgressMarker(path: string): RestoreInProgressMarker | null {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<RestoreInProgressMarker>;
    if (typeof parsed.dataRoot !== 'string' || typeof parsed.stagingRoot !== 'string') return null;
    return {
      dataRoot: parsed.dataRoot,
      replacedRoot: typeof parsed.replacedRoot === 'string' ? parsed.replacedRoot : null,
      stagingRoot: parsed.stagingRoot,
      backupId: typeof parsed.backupId === 'string' ? parsed.backupId : '',
    };
  } catch {
    return null;
  }
}

function describeRestoreHoldState(
  resolvedDataRoot: string,
  marker: RestoreInProgressMarker | null
): string | null {
  if (!marker) return null;
  const targetExists = restorePathEntryExists(marker.dataRoot || resolvedDataRoot);
  if (targetExists === null) return null;
  if (marker.replacedRoot) {
    const replacedExists = restorePathEntryExists(marker.replacedRoot);
    if (replacedExists === null) return null;
    if (targetExists && !replacedExists) {
      return 'State: target present, replaced Data Root absent (nothing was moved; remove the staging tree and marker, then start NanoCore or repeat openkit-restore).';
    }
    if (!targetExists && replacedExists) {
      return 'State: target absent, replaced Data Root present (move the replaced Data Root back to target or restore to a fresh sibling, then remove the marker).';
    }
    if (targetExists && replacedExists) {
      const stagingExists = restorePathEntryExists(marker.stagingRoot);
      if (stagingExists === null) return null;
      if (stagingExists) {
        return 'State: target present, replaced Data Root present, staging tree still present (the restore was not published; the target is not the restored deployment—leave the marker, move the target aside, and treat the hold as target absent / replaced Data Root present).';
      }
      return 'State: target present, replaced Data Root present, staging tree absent (restore was published; verify the target, then remove only the marker).';
    }
    return 'State: target absent, replaced Data Root absent (inspect both paths and the staging tree before proceeding).';
  }
  if (targetExists) {
    return 'State: target present, no replaced Data Root recorded (verify the target, remove the staging tree if unused, then remove the marker).';
  }
  return 'State: target absent, no replaced Data Root recorded (remove the staging tree and marker, then repeat openkit-restore).';
}

/**
 * Fails closed when an unfinished whole-deployment restore hold requires operator recovery.
 * Shared by NanoCore boot admission and `openkit-restore`.
 *
 * @param dataRoot Target data root whose stopped-restore markers must be absent.
 * @throws Error naming the kept predecessor or in-progress marker.
 */
export function assertDataRootRestoreRecoveryClear(dataRoot: string): void {
  const resolvedDataRoot = resolve(dataRoot);
  const targetParent = dirname(resolvedDataRoot);
  const previousRoot = `${dataRoot}.restore-previous`;
  const inProgressPath = `${dataRoot}.restore-in-progress`;
  const entries = readLayoutDirectory(targetParent);
  if (entries.some((entry) => entry.name === basename(previousRoot))) {
    throw new Error(
      `Restore predecessor already exists at ${previousRoot}. Recovery is required. ${RESTORE_STOPPED_HOLD_GUIDE}`
    );
  }
  if (entries.some((entry) => entry.name === basename(inProgressPath))) {
    const marker = readRestoreInProgressMarker(inProgressPath);
    const details: string[] = [];
    if (marker?.replacedRoot) {
      details.push(`Replaced Data Root: ${marker.replacedRoot}.`);
    }
    if (marker?.stagingRoot) {
      details.push(`Staging tree: ${marker.stagingRoot}.`);
    }
    const stateDescription = describeRestoreHoldState(resolvedDataRoot, marker);
    if (stateDescription) {
      details.push(stateDescription);
    }
    const suffix = details.length > 0 ? ` ${details.join(' ')}` : '';
    throw new Error(
      `A previous restore did not finish (marker ${inProgressPath}).${suffix} Recovery is required. ${RESTORE_STOPPED_HOLD_GUIDE}`
    );
  }
}

/** Standing S2 configuration begins at Core migration 0015. A shorter valid prefix is an earlier release. */
const S2_CORE_SPINE_APPLIED_COUNT = 16;

/**
 * Refuses a Core journal that stops before the S2 configuration spine.
 * Pending migrations after 0015 are ordinary upgrades, not an earlier release.
 */
export function assertCoreJournalSupportsThisRelease(
  path: string,
  kind: 'root' | 'backup' = 'root'
): void {
  withStoppedSqliteInspection(
    path,
    (sqlite) => {
      const journal = readCoreJournal(sqlite, () => openSqliteConnection(':memory:', {}));
      if (journal.rows.length < S2_CORE_SPINE_APPLIED_COUNT) {
        throw new OperationError(
          'unconverted_root_requires_stopped_conversion',
          kind === 'backup'
            ? 'This whole-Server backup comes from an earlier release. This release supports a fresh install only. Nothing was changed. Install a fresh Data Root, or restore only a whole-Server backup made by this release.'
            : 'This Data Root comes from an earlier release. This release supports a fresh install only. Nothing was changed. Install a fresh Data Root, or restore only a whole-Server backup made by this release.',
          409
        );
      }
    },
    { allowReadOnlyRollbackFile: true }
  );
}

/** Checks whether this root can be seeded or booted before either caller may write. */
export async function admitDataRootForBoot(dataRoot: string): Promise<boolean> {
  assertDataRootRestoreRecoveryClear(dataRoot);
  if (isFreshCoreInitializationScope(dataRoot)) return true;
  await verifyExistingCoreBaseline(dataRoot, { requireS2Spine: true, kind: 'root' });
  assertCanonicalDirectory(resolveDataRootPath(dataRoot, 'server'));
  readDataRootLayoutMarker(dataRoot);
  return false;
}

/** Durable Workspace state owned by the Core Instance Manager. */
export type WorkspaceLifecycleState = 'active' | 'archiving' | 'archived' | 'restoring' | 'deleted';

const lifecycleReads = new WeakMap<Database.Database, Database.Statement>();

/** Reuse the statement, never the selected generation or current archive intent. */
export function readWorkspaceLifecycle(sqlite: Database.Database, workspaceId: string) {
  let read = lifecycleReads.get(sqlite);
  if (!read) {
    read = sqlite.prepare(
      `SELECT lifecycle_state AS state, active_db_generation AS generation,
              delete_after AS deleteAfter, revision, owner_user_id AS ownerId
       FROM workspace_registry WHERE workspace_id = ?`
    );
    lifecycleReads.set(sqlite, read);
  }
  return read.get(workspaceId) as
    | {
        state: WorkspaceLifecycleState;
        generation: number | null;
        deleteAfter: 0 | 1;
        revision: number;
        ownerId: string;
      }
    | undefined;
}

export type WorkspaceLifecycleRow = NonNullable<ReturnType<typeof readWorkspaceLifecycle>>;

/** Reads the registry status (`active`, `deleting`, `deleted`, or `retired`) via Drizzle without raw SQL. */
export function readWorkspaceRegistryStatus(core: CoreDb, workspaceId: string) {
  return core.db
    .select({ status: schema.workspaceRegistry.status })
    .from(schema.workspaceRegistry)
    .where(eq(schema.workspaceRegistry.workspaceId, workspaceId))
    .get()?.status;
}

export interface WorkspaceLifecycleProjectionEntry extends WorkspaceLifecycleRow {
  readonly workspaceId: string;
}

const workspaceLifecycleProjection = new Map<string, Map<string, WorkspaceLifecycleRow>>();

/** Replaces the owner-fed lifecycle projection for one Data Root (Consensus Point 2 / D4). */
export function replaceWorkspaceLifecycleProjection(
  dataRoot: string,
  entries: readonly WorkspaceLifecycleProjectionEntry[]
): void {
  const corePath = resolve(coreDbPath(dataRoot));
  const next = new Map<string, WorkspaceLifecycleRow>();
  for (const { workspaceId, ...row } of entries) {
    next.set(workspaceId, row);
  }
  workspaceLifecycleProjection.set(corePath, next);
}

/** Hydrates the lifecycle projection from an already-open Core handle during boot preparation. */
export function hydrateWorkspaceLifecycleProjection(
  dataRoot: string,
  sqlite: Database.Database
): void {
  const rows = sqlite
    .prepare(
      `SELECT workspace_id AS workspaceId, lifecycle_state AS state,
              active_db_generation AS generation, delete_after AS deleteAfter,
              revision, owner_user_id AS ownerId
       FROM workspace_registry`
    )
    .all() as WorkspaceLifecycleProjectionEntry[];
  replaceWorkspaceLifecycleProjection(dataRoot, rows);
}

/** Evicts one Workspace or an entire Data Root from the Main-thread lifecycle projection. */
export function invalidateWorkspaceLifecycleProjection(
  dataRoot: string,
  workspaceId?: string
): void {
  closeVaultReaders(dataRoot);
  const corePath = resolve(coreDbPath(dataRoot));
  if (workspaceId === undefined) {
    workspaceLifecycleProjection.delete(corePath);
    return;
  }
  workspaceLifecycleProjection.get(corePath)?.delete(workspaceId);
}

/**
 * Selects the Workspace row from the owner-fed lifecycle projection without ever opening
 * `core.sqlite` on a cache miss (Consensus Point 2 / D4: a live miss is `undefined` / unknown).
 */
export function readWorkspaceLifecycleAtRoot(dataRoot: string, workspaceId: string) {
  const corePath = resolve(coreDbPath(dataRoot));
  return workspaceLifecycleProjection.get(corePath)?.get(workspaceId);
}

bindWorkspaceGenerationReader(readWorkspaceLifecycleAtRoot);

/**
 * Opens the boot or explicit setup Core writer; serving reads use openCoreReadDb.
 *
 * @param dataRoot Data root that will contain server/db/core.sqlite.
 * @param options Fresh-scope admission captured before boot writes layout metadata.
 * @returns Raw SQLite and Drizzle handles for the database.
 */
export function openCoreDb(
  dataRoot: string,
  options?: {
    readonly freshInitialization?: boolean;
    readonly releaseWorkerImage: ReleaseWorkerImageResolution;
  }
): CoreDb {
  const canInitializeLocalUser =
    !existsSync(coreDbPath(dataRoot)) &&
    (options?.freshInitialization ?? isFreshCoreInitializationScope(dataRoot));
  ensureLayoutDirectories(dataRoot, options);

  const sqlite = openOwnedSqlite(coreDbPath(dataRoot), 'core');

  return bindCoreSqlite(sqlite, dataRoot, canInitializeLocalUser);
}

/**
 * Opens the boot Core database after validating any existing authoritative file.
 *
 * @param dataRoot Data root that will contain server/db/core.sqlite.
 * @param options Fresh-scope admission captured before boot writes layout metadata.
 * @returns Open Core database.
 * @throws When expected authority is missing or the existing database fails SQLite integrity validation.
 */
export function openCoreDbWithIntegrityCheck(
  dataRoot: string,
  options: {
    readonly freshInitialization: boolean;
    readonly releaseWorkerImage: ReleaseWorkerImageResolution;
  }
): CoreDb {
  const { freshInitialization } = options;
  const path = serverStoragePath(dataRoot, 'control-kernel');
  // SQLite accepts a zero-byte file as new; an established deployment has no such initialization proof.
  const present = existsSync(path);
  if (!freshInitialization && (!present || statSync(path).size === 0)) {
    throw new Error('Core database is missing from an existing deployment.');
  }
  ensureLayout(dataRoot, options);
  if (!freshInitialization || present) return openExistingCoreDbWithIntegrityCheck(dataRoot);
  assertSqliteIntegrity(path);
  return openCoreDb(dataRoot, options);
}

/**
 * Opens an existing Core database after validating its authoritative file.
 *
 * @param dataRoot Data root that already contains server/db/core.sqlite.
 * @returns Open Core database.
 * @throws When the authoritative database is missing or fails SQLite integrity validation.
 */
export function openExistingCoreDbWithIntegrityCheck(dataRoot: string): CoreDb {
  readDataRootLayoutMarker(dataRoot);
  const path = coreDbPath(dataRoot);
  assertSqliteIntegrity(path);
  const sqlite = openOwnedSqlite(path, 'core', { fileMustExist: true });

  return bindCoreSqlite(sqlite, dataRoot);
}

/**
 * Opens one user-scope database under the provided data root.
 *
 * @param dataRoot Data root that contains the user tree.
 * @param userId User id that owns the database.
 * @returns Raw SQLite handle for the user-scope database.
 */
export function openUserDb(
  dataRoot: string,
  userId: string,
  options?: { readonly timeoutMs?: number | undefined }
): UserDb {
  ensureUserLayout(dataRoot, userId);

  const sqlite = openOwnedSqlite(
    userDbPath(dataRoot, userId),
    'user',
    {},
    options?.timeoutMs ?? 5,
    dataRoot
  );

  return { scope: 'user', sqlite, dataRoot, userId };
}

/** Enforces the retained writer fence on stopped and bootstrap Workspace maintenance open paths. */
export function assertSelectedWorkspaceWritable(dataRoot: string, workspaceId: string): void {
  const selected = readWorkspaceLifecycleAtRoot(dataRoot, workspaceId);
  if (selected && selected.state !== 'active')
    throw new Error('Workspace generation is not open for writes.');
}

/**
 * Opens one workspace-scope database under the provided data root.
 *
 * @param dataRoot Data root that contains the workspace tree.
 * @param workspaceId Workspace id that owns the database.
 * @returns Raw SQLite handle for the workspace-scope database.
 */
export function openWorkspaceDb(dataRoot: string, workspaceId: string): WorkspaceDb {
  assertSelectedWorkspaceWritable(dataRoot, workspaceId);
  ensureWorkspaceLayout(dataRoot, workspaceId);

  const sqlite = openOwnedSqlite(workspaceDbPath(dataRoot, workspaceId), 'workspace');

  return bindWorkspaceSqlite(sqlite, dataRoot, workspaceId);
}

/** Opens an existing Workspace database after the current boot already verified its layout. */
export function openBootVerifiedWorkspaceDb(
  dataRoot: string,
  workspaceId: string,
  options?: {
    readonly allowNonActiveForBootMigration?: boolean | undefined;
    readonly timeoutMs?: number | undefined;
  }
): WorkspaceDb {
  const selected = readWorkspaceLifecycleAtRoot(dataRoot, workspaceId);
  const allowedNonActive =
    options?.allowNonActiveForBootMigration === true &&
    (selected?.state === 'archiving' || selected?.state === 'archived');
  if (!allowedNonActive) {
    assertSelectedWorkspaceWritable(dataRoot, workspaceId);
  }
  assertScopeAdmitted(dataRoot, 'workspace', workspaceId);
  const sqlite = openOwnedSqlite(
    workspaceDbPath(dataRoot, workspaceId),
    'workspace',
    {
      fileMustExist: true,
    },
    options?.timeoutMs ?? 5,
    dataRoot
  );

  return bindWorkspaceSqlite(sqlite, dataRoot, workspaceId);
}

/**
 * Fails closed when an existing authoritative SQLite database is corrupt.
 *
 * @param path SQLite database path.
 * @param options Optional DATA_ROOT boundary and bounded wait timeout.
 * @throws When SQLite cannot open or validate the existing file.
 */
export function assertSqliteIntegrity(
  path: string,
  options?: { readonly dataRoot?: string | undefined; readonly timeoutMs?: number | undefined }
): void {
  if (!sqlitePathExists(path)) {
    return;
  }

  const integrity = checkSqliteIntegrity(path, options);
  if (integrity.ok) {
    return;
  }

  throw new Error(`SQLite integrity check failed for ${path}: ${integrity.detail}`);
}

/**
 * Lists Workspace directories without admitting the unpublished staging container as a scope.
 *
 * @param dataRoot Data root whose Workspace tree should be scanned.
 * @returns Workspace directory names in stable order, including scopes with missing databases.
 */
export function listWorkspaceDirectories(dataRoot: string): string[] {
  return listChildDirectories(join(dataRoot, 'workspaces')).filter(
    (name) => name !== '.staging' && name !== '.restore' && !name.startsWith('.')
  );
}

/**
 * Lists direct child directory names in stable order.
 *
 * @param path Parent path.
 * @returns Child directory names.
 */
export function listChildDirectories(path: string): string[] {
  if (!existsSync(path)) {
    return [];
  }

  return readdirSync(path)
    .filter((name) => statSync(join(path, name)).isDirectory())
    .sort();
}

/**
 * Runs SQLite's cheap integrity check against one database file.
 *
 * @param path SQLite database path.
 * @returns Integrity check result.
 * @throws The SQLite lock error when another connection holds the database.
 */
function checkSqliteIntegrity(
  path: string,
  options?: { readonly dataRoot?: string | undefined; readonly timeoutMs?: number | undefined }
): { ok: true } | { ok: false; detail: string } {
  try {
    const result = withStoppedSqliteInspection(
      path,
      (sqlite) => sqlite.prepare('PRAGMA quick_check').pluck().get(),
      {
        timeoutMs: options?.timeoutMs ?? 5000,
        ...(options?.dataRoot ? { dataRoot: options.dataRoot } : {}),
      }
    );

    return result === 'ok' ? { ok: true } : { ok: false, detail: String(result) };
  } catch (error) {
    // The check did not run, so it says nothing about the file.
    if (isSqliteLockError(error)) throw error;
    return { ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Proves a fresh owned deployment before layout creation. Existing markers, databases or owned data
 * exclude first User allocation even if an initialized User table is later empty.
 */
function directoryHasOnlyNames(path: string, allowed: ReadonlySet<string>): boolean {
  if (!existsSync(path)) return true;
  return readdirSync(path).every((name) => allowed.has(name));
}

/** Owned lock promotion may create `server/runtime` after fresh-scope admission. */
function serverDirectoryIsUninitialized(dataRoot: string): boolean {
  const server = join(dataRoot, 'server');
  if (!existsSync(server)) return true;
  if (!directoryHasOnlyNames(server, new Set(['runtime']))) return false;
  return directoryHasOnlyNames(join(server, 'runtime'), new Set(['nanocore.lock']));
}

export function isFreshCoreInitializationScope(dataRoot: string): boolean {
  if (existsSync(coreDbPath(dataRoot)) || existsSync(join(dataRoot, 'server', 'layout.json')))
    return false;
  const emptyOwnedDirectories =
    serverDirectoryIsUninitialized(dataRoot) &&
    ['users', 'workspaces', 'local', 'logs'].every((name) => {
      const path = join(dataRoot, name);
      return !existsSync(path) || readdirSync(path).length === 0;
    });
  return (
    emptyOwnedDirectories &&
    !readLayoutDirectory(dataRoot).some((entry) => entry.name === 'core.sqlite')
  );
}

/** Read-only summary of Workspaces and Users found in one stopped Data Root. */
export interface DataRootEntityListing {
  readonly workspaces: readonly {
    readonly id: string;
    readonly name: string | null;
    readonly lifecycleState: string;
  }[];
  readonly users: readonly {
    readonly id: string;
    readonly displayName: string;
    readonly status: string;
  }[];
}

/** Reads non-deleted Workspaces and Users from a private copy of a Data Root without writing to it. */
export async function listDataRootEntitiesReadOnly(
  dataRoot: string
): Promise<DataRootEntityListing | null> {
  try {
    return await withPrivateReadOnlyDatabase(
      coreDbPath(dataRoot),
      async (tx) => {
        const workspaceRows = tx.all<{
          readonly id: string;
          readonly lifecycleState: string;
          readonly activeDbGeneration: number | null;
        }>(
          `SELECT workspace_id AS id,
                  lifecycle_state AS lifecycleState,
                  active_db_generation AS activeDbGeneration
           FROM workspace_registry
           WHERE status <> 'deleted' AND lifecycle_state <> 'deleted'
           ORDER BY workspace_id`
        );

        const userRows = tx.all<{
          readonly id: string;
          readonly displayName: string;
          readonly status: string;
        }>(
          `SELECT id, display_name AS displayName, status
           FROM users
           ORDER BY id`
        );

        const workspaces: Array<{
          readonly id: string;
          readonly name: string | null;
          readonly lifecycleState: string;
        }> = [];
        for (const row of workspaceRows) {
          let name: string | null = null;
          if (row.activeDbGeneration !== null) {
            try {
              const workspaceRoot = workspaceLiveDir(dataRoot, row.id);
              const dbPath = workspaceGenerationPath(workspaceRoot, row.id, row.activeDbGeneration);
              const identity = await withPrivateReadOnlyDatabase(
                dbPath,
                (wsTx) => readWorkspaceIdentityInTx(wsTx, row.id, { dataRoot, workspaceRoot }),
                tmpdir(),
                'workspace'
              );
              name = identity?.name ?? null;
            } catch {
              name = null;
            }
          }
          workspaces.push({ id: row.id, name, lifecycleState: row.lifecycleState });
        }

        return { workspaces, users: userRows };
      },
      tmpdir(),
      'core'
    );
  } catch {
    return null;
  }
}

/** Reads the deployment ID from the existing Data Root layout. */
export function readDataRootDeploymentId(dataRoot: string): string {
  return readDataRootLayoutMarker(dataRoot).deploymentId;
}
