import { existsSync, lstatSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isMainThread } from 'node:worker_threads';
import { isEntityId } from '@openkit/protocol';
import {
  assertCanonicalDirectory,
  copyFileForCut,
  createPrivateTree,
  readLayoutDirectory,
  removePrivateTree,
  replaceExistingFileText,
} from '@openkit/storage';
import Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { type DataRootLock, retainDataRootLock } from '../bootstrap/lock.js';
import { assertScopeAdmitted, isScopeAdmitted } from '../bootstrap/readiness.js';
import { resolveDataRoot } from '../config/data-root.js';
import { BootConfigError } from '../config/mode.js';
import { configureOwnedSqlite } from './control-store-config.js';
import {
  bindWorkspaceProductReaderResetHook,
  getWorkspaceProductReadHandle,
  openControlStoreProductReadHandle,
  ownMainScopeReadHandle,
} from './control-store-product-records.js';
import {
  bindWorkspaceGenerationReader,
  coreDbPath,
  type DataRootLayoutMarker,
  ensureLayout,
  ensureLayoutDirectories,
  ensureUserLayout,
  ensureWorkspaceLayout,
  ensureWorkspaceLayoutRoot,
  readDataRootLayoutMarker,
  resolveDataRootPath,
  userDbPath,
  workspaceDbPath,
} from './fs-layout.js';
import {
  assertCurrentCoreBaseline,
  assertCurrentServerOwnerSchema,
  assertSupportedNativeLedger,
  ServerOwnerAdmissionError,
  SPLIT_STORAGE_JOURNALS,
  type SplitStorageOwner,
  type StorageMigrationScope,
} from './migrate.js';
import * as schema from './schema/index.js';
import { closeVaultReaders } from './vault-home-readers.js';

export { isScopeAdmitted, workspaceDbPath };

/** Resolves an installed Server owner to its canonical SQLite path. */
export function serverStoragePath(
  dataRoot: string,
  owner: 'control-kernel' | SplitStorageOwner
): string {
  return owner === 'control-kernel'
    ? coreDbPath(dataRoot)
    : resolveDataRootPath(dataRoot, 'server', SPLIT_STORAGE_JOURNALS[owner], 'state.sqlite');
}

/** Inspects a Server owner path without creating it or following owner-directory/file aliases. */
export async function inspectServerOwnerFile(
  dataRoot: string,
  owner: 'control-kernel' | SplitStorageOwner
) {
  const path = serverStoragePath(dataRoot, owner);
  let directory = dataRoot;
  for (const part of relative(dataRoot, dirname(path)).split(sep)) {
    directory = join(directory, part);
    const metadata = await serverOwnerMetadata(directory);
    if (!metadata) return undefined;
    if (!metadata.isDirectory()) throw new ServerOwnerAdmissionError('unsupported');
  }
  const file = await serverOwnerMetadata(path);
  if (file && (!file.isFile() || file.nlink !== 1))
    throw new ServerOwnerAdmissionError('unsupported');
  for (const suffix of ['-wal', '-shm', '-journal']) {
    const sidecar = await serverOwnerMetadata(`${path}${suffix}`);
    if (sidecar && (!sidecar.isFile() || sidecar.nlink !== 1))
      throw new ServerOwnerAdmissionError('unsupported');
    if (sidecar && !file) throw new ServerOwnerAdmissionError('recovery-required');
  }
  if (file?.size === 0) throw new ServerOwnerAdmissionError('corrupt');
  return file;
}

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
 * Opens the bounded query-only connection while the native client owns the reader acquisition.
 */
export async function openServerOwnerReadConnection(
  dataRoot: string,
  owner: SplitStorageOwner,
  assertCurrent: (identity: string) => void
): Promise<Database.Database> {
  const path = serverStoragePath(dataRoot, owner);
  const file = await inspectServerOwnerFile(dataRoot, owner);
  if (!file) throw new ServerOwnerAdmissionError('recovery-required');
  assertCurrent(`${file.dev}:${file.ino}`);
  return openServerOwnerQueryOnly(path);
}

/** Reads existing owner history while the caller holds this stopped root exclusively. */
export async function withStoppedServerOwnerReadConnection<Value>(
  dataRoot: string,
  owner: SplitStorageOwner,
  lock: DataRootLock,
  read: (sqlite: Database.Database) => Value
): Promise<Awaited<Value>> {
  const release = retainDataRootLock(lock, dataRoot);
  if (!release) throw new ServerOwnerAdmissionError('recovery-required');
  let sqlite: Database.Database | undefined;
  try {
    if (!(await inspectServerOwnerFile(dataRoot, owner)))
      throw new ServerOwnerAdmissionError('recovery-required');
    sqlite = openServerOwnerQueryOnly(serverStoragePath(dataRoot, owner));
    assertCurrentServerOwnerConnection(sqlite, owner);
    return await read(sqlite);
  } finally {
    try {
      sqlite?.close();
    } finally {
      release();
    }
  }
}

function openServerOwnerQueryOnly(path: string): Database.Database {
  const sqlite = openSqliteConnection(path, { fileMustExist: true, readonly: true });
  try {
    sqlite.pragma('query_only = ON');
    return ownMainScopeReadHandle(sqlite);
  } catch (error) {
    sqlite.close();
    throw error;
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

let singleton: CoreDb | undefined;

/** Opens one connection; scoped admission and pure integrity inspection retain their separate policies. */
function openSqliteConnection(
  path: string,
  options: { fileMustExist?: boolean; readonly?: boolean }
): Database.Database {
  return new Database(path, { ...options, timeout: 5 });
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
  busyTimeoutMs = 5
): Database.Database {
  // Even closing a writable connection can checkpoint a retained WAL. Admit existing
  // history through a read-only handle before any mutable connection can be constructed.
  if (!options.readonly && sqlitePathExists(path)) {
    const inspection = openOwnedSqlite(
      path,
      scope,
      { fileMustExist: true, readonly: true },
      busyTimeoutMs
    );
    inspection.close();
  }
  const sqlite = openSqliteConnection(path, options);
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

/** Opens an admitted writable User SQLite handle for the database worker's cold-Vault close. */
export function openAdmittedUserWritableSqliteForWorker(path: string): Database.Database {
  if (isMainThread) throw new Error('Cold Vault User close requires the database Worker.');
  return openOwnedSqlite(path, 'user', { fileMustExist: true });
}

/** Supplies SQLite's writable last close for an admitted cold User on the database Worker. */
export function closeAdmittedUserSqliteForWorker(
  dataRoot: string,
  userId: string,
  path: string
): void {
  if (isMainThread) throw new Error('Cold Vault User close requires the database Worker.');
  assertScopeAdmitted(dataRoot, 'user', userId);
  openOwnedSqlite(path, 'user', { fileMustExist: true }).close();
}

/**
 * Opens an admitted Workspace generation SQLite connection for Worker-only Identity operations.
 * Read-only handles stay query-only; writable handles apply FULL durability through Database ownership.
 */
export function openWorkspaceGenerationSqliteForWorker(
  path: string,
  options: { readonly readonly: boolean; readonly busyTimeoutMs?: number }
): Database.Database {
  return openOwnedSqlite(
    path,
    'workspace',
    { fileMustExist: true, readonly: options.readonly },
    options.busyTimeoutMs ?? (options.readonly ? 5 : 5000)
  );
}

/** Checks the exact shipped journal and schema on an already selected owner connection. */
export function assertCurrentServerOwnerConnection(
  sqlite: Database.Database,
  owner: SplitStorageOwner
): void {
  assertCurrentServerOwnerSchema(sqlite, owner, () => openSqliteConnection(':memory:', {}));
}

/** Checks a private restore copy against its exact split owner's shipped journal and schema. */
export function verifyServerOwnerRestoreCopy(path: string, owner: SplitStorageOwner): void {
  const sqlite = openSqliteConnection(path, { fileMustExist: true, readonly: true });
  try {
    assertCurrentServerOwnerConnection(sqlite, owner);
  } finally {
    sqlite.close();
  }
}

/** Checks the Core authority on an admitted read-only copy before it can enter service. */
export function assertCoreBaseline(sqlite: Database.Database): void {
  assertCurrentCoreBaseline(sqlite, () => openSqliteConnection(':memory:', {}));
}

/** Inspects Core and its committed WAL without touching canonical SQLite sidecars. */
export async function verifyExistingCoreBaseline(dataRoot: string): Promise<void> {
  const path = serverStoragePath(dataRoot, 'control-kernel');
  let present: Awaited<ReturnType<typeof inspectServerOwnerFile>>;
  try {
    present = await inspectServerOwnerFile(dataRoot, 'control-kernel');
  } catch (error) {
    if (!(error instanceof ServerOwnerAdmissionError)) throw error;
    throw new BootConfigError(
      'migration_unsupported_core',
      'Unsupported Core database. A fresh v0.2.0 installation is required.'
    );
  }
  if (!present)
    throw new BootConfigError(
      'migration_unsupported_core',
      'Core database is missing from an existing deployment. A fresh v0.2.0 installation is required.'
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
      assertCoreBaseline(sqlite);
    } finally {
      sqlite.close();
    }
  } finally {
    await removePrivateTree(inspectionRoot);
  }
}

/** Checks whether this root can be seeded or booted before either caller may write. */
export async function admitDataRootForBoot(dataRoot: string): Promise<boolean> {
  try {
    if (isFreshCoreInitializationScope(dataRoot)) return true;
    await verifyExistingCoreBaseline(dataRoot);
    assertCanonicalDirectory(resolveDataRootPath(dataRoot, 'server'));
    readDataRootLayoutMarker(dataRoot);
    return false;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `${message} Follow the v0.2.0 Storage Reinstall procedure in docs/cookbooks/persistent-live-acceptance.md#v020-storage-reinstall.`,
      { cause: error }
    );
  }
}

/** Records deployment lineage only on an admitted existing Core and marker. */
export async function recordDataRootDeploymentMove(
  root: string,
  deploymentId: string
): Promise<DataRootLayoutMarker> {
  if (!isEntityId('dep', deploymentId)) {
    throw new Error('DATA_ROOT deployment id must not be empty.');
  }

  await verifyExistingCoreBaseline(root);
  const current = readDataRootLayoutMarker(root);
  const predecessorDeploymentId =
    current.deploymentId === deploymentId ? current.predecessorDeploymentId : current.deploymentId;

  if (predecessorDeploymentId === deploymentId) {
    throw new Error('DATA_ROOT predecessor deployment id must differ from deployment id.');
  }

  const marker: DataRootLayoutMarker = {
    schemaVersion: 1,
    layoutVersion: current.layoutVersion,
    deploymentId,
    ...(predecessorDeploymentId ? { predecessorDeploymentId } : {}),
  };
  const markerPath = resolveDataRootPath(root, 'server', 'layout.json');
  await replaceExistingFileText(markerPath, `${JSON.stringify(marker, null, 2)}\n`);
  return marker;
}

/** Opens an existing Core reader without layout creation or migration; the caller owns its lifetime. */
export function openCoreReadDb(dataRoot: string): CoreDb {
  const reader = openControlStoreProductReadHandle(coreDbPath(dataRoot), { kind: 'server' });
  return bindCoreSqlite(reader.sqlite, dataRoot);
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

const workspaceLifecycleProjection = new Map<string, Map<string, WorkspaceLifecycleRow>>();
const activeWorkspaceLifecycleTransitions = new Map<string, number>();

function lifecycleTransitionKey(corePath: string, workspaceId: string): string {
  return `${corePath}\0${workspaceId}`;
}

/** Evicts one Workspace or an entire Data Root from the Main-thread lifecycle projection. */
export function invalidateWorkspaceLifecycleProjection(
  dataRoot: string,
  workspaceId?: string
): void {
  const corePath = resolve(coreDbPath(dataRoot));
  if (workspaceId === undefined) {
    workspaceLifecycleProjection.delete(corePath);
    return;
  }
  workspaceLifecycleProjection.get(corePath)?.delete(workspaceId);
}

/** Holds one Workspace uncached in the Main projection across an M2 lifecycle or registration transition. */
export function enterWorkspaceLifecycleTransition(
  dataRoot: string,
  workspaceId: string
): () => void {
  const corePath = resolve(coreDbPath(dataRoot));
  const key = lifecycleTransitionKey(corePath, workspaceId);
  workspaceLifecycleProjection.get(corePath)?.delete(workspaceId);
  activeWorkspaceLifecycleTransitions.set(
    key,
    (activeWorkspaceLifecycleTransitions.get(key) ?? 0) + 1
  );
  let released = false;
  return () => {
    if (released) return;
    released = true;
    workspaceLifecycleProjection.get(corePath)?.delete(workspaceId);
    const remaining = (activeWorkspaceLifecycleTransitions.get(key) ?? 1) - 1;
    if (remaining <= 0) activeWorkspaceLifecycleTransitions.delete(key);
    else activeWorkspaceLifecycleTransitions.set(key, remaining);
  };
}

bindWorkspaceProductReaderResetHook((selected) => {
  closeVaultReaders(selected);
  if (selected === undefined) {
    workspaceLifecycleProjection.clear();
    return;
  }
  for (const corePath of workspaceLifecycleProjection.keys()) {
    if (
      corePath === selected ||
      corePath.startsWith(`${selected}${sep}`) ||
      selected.startsWith(`${dirname(dirname(corePath))}${sep}`)
    ) {
      workspaceLifecycleProjection.delete(corePath);
    }
  }
});

/** Selects the Workspace row from M2's transition-maintained Main projection, hydrating once on cold miss. */
export function readWorkspaceLifecycleAtRoot(dataRoot: string, workspaceId: string) {
  const path = coreDbPath(dataRoot);
  if (!sqlitePathExists(path)) {
    if (isMainThread) workspaceLifecycleProjection.delete(resolve(path));
    return undefined;
  }
  if (!isMainThread) {
    const core = openControlStoreProductReadHandle(path, { kind: 'server' });
    try {
      return readWorkspaceLifecycle(core.sqlite, workspaceId);
    } finally {
      core.close();
    }
  }
  const corePath = resolve(path);
  const transitioning =
    (activeWorkspaceLifecycleTransitions.get(lifecycleTransitionKey(corePath, workspaceId)) ?? 0) >
    0;
  if (!transitioning) {
    const projected = workspaceLifecycleProjection.get(corePath)?.get(workspaceId);
    if (projected !== undefined) return projected;
  }
  // Generation selection uses raw SQL on cold miss; steady-state reads hit the transition projection.
  const core = openControlStoreProductReadHandle(path, { kind: 'server' });
  try {
    const row = readWorkspaceLifecycle(core.sqlite, workspaceId);
    if (row !== undefined && !transitioning) {
      let byWorkspace = workspaceLifecycleProjection.get(corePath);
      if (!byWorkspace) {
        byWorkspace = new Map();
        workspaceLifecycleProjection.set(corePath, byWorkspace);
      }
      byWorkspace.set(workspaceId, row);
    }
    return row;
  } finally {
    core.close();
  }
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
  options: { readonly freshInitialization?: boolean } = {}
): CoreDb {
  const canInitializeLocalUser =
    !existsSync(coreDbPath(dataRoot)) &&
    (options.freshInitialization ?? isFreshCoreInitializationScope(dataRoot));
  ensureLayoutDirectories(dataRoot);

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
  options: { readonly freshInitialization?: boolean } = {}
): CoreDb {
  const freshInitialization =
    options.freshInitialization ?? isFreshCoreInitializationScope(dataRoot);
  const path = serverStoragePath(dataRoot, 'control-kernel');
  // SQLite accepts a zero-byte file as new; an established deployment has no such initialization proof.
  const present = existsSync(path);
  if (!freshInitialization && (!present || statSync(path).size === 0)) {
    throw new Error('Core database is missing from an existing deployment.');
  }
  ensureLayout(dataRoot);
  if (!freshInitialization || present) return openExistingCoreDbWithIntegrityCheck(dataRoot);
  assertSqliteIntegrity(path);
  return openCoreDb(dataRoot, { freshInitialization });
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
 * Lists admitted existing Workspace scopes for ordinary scans, excluding staging and boot quarantine.
 *
 * @param dataRoot Data root whose existing workspace directories should be scanned.
 * @returns Workspace ids for every existing workspace scope.
 * @throws When a required layout directory or marker is unsafe or incompatible.
 */
export function listExistingWorkspaceDatabaseScopes(
  dataRoot: string
): Array<{ readonly workspaceId: string }> {
  ensureLayoutDirectories(dataRoot);
  return listWorkspaceDirectories(dataRoot)
    .filter((workspaceId) => isScopeAdmitted(dataRoot, 'workspace', workspaceId))
    .map((workspaceId) => ({ workspaceId }));
}

/**
 * Opens one user-scope database under the provided data root.
 *
 * @param dataRoot Data root that contains the user tree.
 * @param userId User id that owns the database.
 * @returns Raw SQLite handle for the user-scope database.
 */
export function openUserDb(dataRoot: string, userId: string): UserDb {
  ensureUserLayout(dataRoot, userId);

  const sqlite = openOwnedSqlite(userDbPath(dataRoot, userId), 'user');

  return { scope: 'user', sqlite, dataRoot, userId };
}

/**
 * Opens an existing User database for a short read without layout creation or migration.
 * Callers retain current authority and physical-path checks and close the owned connection.
 * @param dataRoot Data root that contains the existing User database.
 * @param userId Exact User owner.
 * @returns Read-only, query-only User connection under the existing Main busy policy.
 */
export function openUserReadDb(dataRoot: string, userId: string): UserDb {
  const path = userDbPath(dataRoot, userId);
  if (!lstatSync(path).isFile() || realpathSync(dirname(path)) !== dirname(path))
    throw new Error('User database path is not canonical.');
  const sqlite = openOwnedSqlite(path, 'user', {
    readonly: true,
    fileMustExist: true,
  });
  try {
    ownMainScopeReadHandle(sqlite);
    return { scope: 'user', sqlite, dataRoot, userId };
  } catch (error) {
    sqlite.close();
    throw error;
  }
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

/**
 * Opens an existing Workspace through the native product owner's read-only, query-only connection.
 * No layout or schema is created. Main lock waiting is bounded to 5 ms. Callers own closure; synchronous reads leave no transaction across an await.
 * @param dataRoot Data root that owns the existing Workspace.
 * @param workspaceId Exact Workspace owner.
 * @returns Scoped raw SQLite and ORM read views on the same connection.
 */
export function openWorkspaceReadDb(dataRoot: string, workspaceId: string): WorkspaceDb {
  const reader = openControlStoreProductReadHandle(workspaceDbPath(dataRoot, workspaceId), {
    kind: 'workspace',
    workspaceId,
  });
  return bindWorkspaceSqlite(reader.sqlite, dataRoot, workspaceId);
}

/**
 * Opens the checkpointed Archived generation for retention inspection without WAL or SHM writes.
 * The caller has already verified the selected physical location under the Workspace freeze.
 */
export function tryOpenImmutableArchivedWorkspaceDb(
  dataRoot: string,
  workspaceId: string
): WorkspaceDb | undefined {
  if (readWorkspaceLifecycleAtRoot(dataRoot, workspaceId)?.state !== 'archived')
    throw new Error('Workspace retention inspection requires an Archived generation.');
  const path = workspaceDbPath(dataRoot, workspaceId);
  const uri = pathToFileURL(path);
  uri.search = 'mode=ro&immutable=1';
  let sqlite: Database.Database;
  try {
    sqlite = openSqliteConnection(uri.href, { readonly: true, fileMustExist: true });
  } catch (error) {
    // The shipped better-sqlite3 build can have URI handling disabled. The deletion owner
    // can use the already required operational backup cut without another full database copy.
    if (error instanceof Database.SqliteError && error.code === 'SQLITE_CANTOPEN') return undefined;
    throw error;
  }
  try {
    if (
      !(sqlite.pragma('database_list') as { name: string; file: string }[]).some(
        (db) => db.name === 'main' && db.file === path
      )
    )
      throw new Error('Workspace immutable database identity changed.');
    assertSupportedNativeLedger(sqlite, 'workspace');
    sqlite.pragma('query_only = ON');
    return bindWorkspaceSqlite(sqlite, dataRoot, workspaceId);
  } catch (error) {
    sqlite.close();
    throw error;
  }
}

/** Opens a current admitted Workspace for observation, without layout creation or migration. */
export function openAdmittedWorkspaceReadDb(dataRoot: string, workspaceId: string): WorkspaceDb {
  assertScopeAdmitted(dataRoot, 'workspace', workspaceId);
  return openWorkspaceReadDb(dataRoot, workspaceId);
}

/** Borrows the retained Main Workspace product read handle for one synchronous read; never close it. */
export function borrowWorkspaceReadDb(dataRoot: string, workspaceId: string): WorkspaceDb {
  const reader = getWorkspaceProductReadHandle(workspaceDbPath(dataRoot, workspaceId), {
    kind: 'workspace',
    workspaceId,
  });
  return bindWorkspaceSqlite(reader.sqlite, dataRoot, workspaceId);
}

/** Borrows an exact Workspace generation's retained Main product reader, or null when unavailable. */
export function tryBorrowWorkspaceGenerationSqliteOnMain(
  path: string,
  workspaceId: string
): Database.Database | null {
  if (!isMainThread) return null;
  try {
    return getWorkspaceProductReadHandle(path, { kind: 'workspace', workspaceId }).sqlite;
  } catch {
    return null;
  }
}

/** Borrows the retained Main Workspace product read handle for one synchronous admitted read; never close it. */
export function borrowAdmittedWorkspaceReadDb(dataRoot: string, workspaceId: string): WorkspaceDb {
  assertScopeAdmitted(dataRoot, 'workspace', workspaceId);
  return borrowWorkspaceReadDb(dataRoot, workspaceId);
}

/** Opens an existing Workspace database after the current boot already verified its layout. */
export function openBootVerifiedWorkspaceDb(dataRoot: string, workspaceId: string): WorkspaceDb {
  assertSelectedWorkspaceWritable(dataRoot, workspaceId);
  assertScopeAdmitted(dataRoot, 'workspace', workspaceId);
  const sqlite = openOwnedSqlite(workspaceDbPath(dataRoot, workspaceId), 'workspace', {
    fileMustExist: true,
  });

  return bindWorkspaceSqlite(sqlite, dataRoot, workspaceId);
}

/**
 * Opens one workspace-scope database under an already resolved workspace root.
 *
 * @param input Data root, Workspace id, and resolved workspace root.
 * @returns Raw SQLite and Drizzle handles for the selected generation or private staged image.
 */
export function openWorkspaceDbAtRoot(input: {
  dataRoot: string;
  workspaceId: string;
  workspaceRoot: string;
}): WorkspaceDb {
  if (
    resolve(input.workspaceRoot) ===
    resolveDataRootPath(input.dataRoot, 'workspaces', input.workspaceId)
  )
    return openWorkspaceDb(input.dataRoot, input.workspaceId);
  ensureWorkspaceLayoutRoot(input.workspaceRoot);

  const sqlite = openOwnedSqlite(join(input.workspaceRoot, 'db', 'workspace.sqlite'), 'workspace');

  return bindWorkspaceSqlite(sqlite, input.dataRoot, input.workspaceId);
}

/**
 * Returns the existing read-only process Core view without creating storage or migrating.
 *
 * @param env Environment variables used to resolve the data root.
 * @returns Singleton raw SQLite and Drizzle handles.
 */
export function getCoreDb(env: NodeJS.ProcessEnv = process.env): CoreDb {
  if (!singleton) {
    singleton = openCoreReadDb(resolveDataRoot(env));
  }

  return singleton;
}

/**
 * Fails closed when an existing authoritative SQLite database is corrupt.
 *
 * @param path SQLite database path.
 * @throws When SQLite cannot open or validate the existing file.
 */
export function assertSqliteIntegrity(path: string): void {
  if (!sqlitePathExists(path)) {
    return;
  }

  const integrity = checkSqliteIntegrity(path);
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
  return listChildDirectories(join(dataRoot, 'workspaces')).filter((name) => name !== '.staging');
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
 */
function checkSqliteIntegrity(path: string): { ok: true } | { ok: false; detail: string } {
  let sqlite: Database.Database | undefined;

  try {
    sqlite = openSqliteConnection(path, { fileMustExist: true, readonly: true });
    // Preserve the integrity reader's original driver-default wait without granting write access.
    sqlite.pragma('busy_timeout = 5000');
    const result = sqlite.prepare('PRAGMA quick_check').pluck().get();

    return result === 'ok' ? { ok: true } : { ok: false, detail: String(result) };
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) };
  } finally {
    sqlite?.close();
  }
}

/**
 * Proves a fresh owned deployment before layout creation. Existing markers, databases or owned data
 * exclude first User allocation even if an initialized User table is later empty.
 */
export function isFreshCoreInitializationScope(dataRoot: string): boolean {
  if (existsSync(coreDbPath(dataRoot)) || existsSync(join(dataRoot, 'server', 'layout.json')))
    return false;
  const emptyOwnedDirectories = ['server', 'users', 'workspaces', 'local', 'logs'].every((name) => {
    const path = join(dataRoot, name);
    return !existsSync(path) || readdirSync(path).length === 0;
  });
  return (
    emptyOwnedDirectories &&
    !readLayoutDirectory(dataRoot).some((entry) => entry.name === 'core.sqlite')
  );
}

/** Reads the deployment ID from the existing Data Root layout. */
export function readDataRootDeploymentId(dataRoot: string): string {
  return readDataRootLayoutMarker(dataRoot).deploymentId;
}
