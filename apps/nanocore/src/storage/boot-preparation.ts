import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { isScopeAdmitted, refuseScope, type ScopeFailureCategory } from '../bootstrap/readiness.js';
import { BootConfigError } from '../config/mode.js';
import { WORKSPACE_RECORDS } from '../workspace-record-families.js';
import { UPLOAD_PREFIX } from './artifacts/file-payload.js';
import {
  assertSqliteIntegrity,
  type CoreDb,
  openBootVerifiedWorkspaceDb,
  openCoreDbWithIntegrityCheck,
  openUserDb,
  verifyExistingCoreBaseline,
} from './db.js';
import { serverStoragePath, userDbPath, workspaceDbPath, workspaceLiveDir } from './fs-layout.js';
import {
  applyMigrations,
  applyNativeScopeMigrations,
  applyScopedMigrations,
  assertCurrentCoreSchema,
  assertCurrentServerOwnerSchema,
  listAppliedMigrationIds,
  readServerOwnerJournal,
  readWorkspaceCopyDatabase,
  ServerOwnerAdmissionError,
} from './migrate.js';
import { removeTree } from './stored-trees.js';
import {
  createNanoHostDatabase,
  nanoHostDatabaseState,
  recordNanoHostDatabase,
  recordServerKnowledgeDatabase,
  recordUserDatabase,
  serverKnowledgeDatabaseState,
  userDatabaseState,
} from './user-database.js';
import { removeUnacceptedFiles } from './workspace-copy.js';

/**
 * Checks and migrates every database of the data root.
 *
 * This is the only database work that the main thread does itself. It runs under the data-root lock,
 * before the storage worker and the listeners exist, and closes every handle that it opened. A
 * damaged Core stops the start; a damaged User or Workspace is held and the others start.
 */
export async function prepareDatabases(
  dataRoot: string,
  options: { readonly freshInitialization: boolean }
): Promise<{ readonly migrationIds: string[] }> {
  reapInterruptedWorkspaceCopies(dataRoot);
  removeInterruptedUploads(dataRoot);
  if (!options.freshInitialization) await verifyExistingCoreBaseline(dataRoot);
  const core = openCoreDbWithIntegrityCheck(dataRoot, options);
  try {
    applyMigrations(core);
    assertCurrentCoreSchema(core.sqlite, () => new Database(':memory:'));
    prepareNanoHostDatabase(core, options);
    prepareServerKnowledgeDatabase(core);
    holdUnusableWorkspaces(core);
    for (const userId of knownUsers(core)) {
      const state = userDatabaseState(core.sqlite, dataRoot, userId);
      if (state === 'lost') refuseScope(dataRoot, { scope: 'user', id: userId, check: 'database' });
      if (state !== 'present') continue;
      recordUserDatabase(core.sqlite, userId);
      prepareScope(dataRoot, 'user', userId, () => openUserDb(dataRoot, userId));
    }
    for (const { workspaceId } of registeredWorkspaces(core)) {
      prepareScope(dataRoot, 'workspace', workspaceId, () =>
        openBootVerifiedWorkspaceDb(dataRoot, workspaceId)
      );
      if (isScopeAdmitted(dataRoot, 'workspace', workspaceId))
        await removeUnacceptedOf(dataRoot, workspaceId);
    }
    return { migrationIds: listAppliedMigrationIds(core) };
  } finally {
    core.sqlite.close();
  }
}

function classifyExtensionFailure(error: unknown): ScopeFailureCategory {
  if (error instanceof ServerOwnerAdmissionError) {
    switch (error.reason) {
      case 'missing':
      case 'corrupt':
      case 'unsupported':
      case 'full':
      case 'migration-failed':
        return error.reason;
      default:
        return 'unsupported';
    }
  }
  if (error instanceof BootConfigError) {
    return error.code.startsWith('migration_unsupported_') ? 'unsupported' : 'migration-failed';
  }
  return 'corrupt';
}

/**
 * Prepares the NanoHost extension database without recreating a lost one (A-STO-24), without
 * provisioning on an existing unmarked root when `freshInitialization` is false, verifying the
 * exact owner journal and schema read-only before any migration or writable open, and containing
 * extension failures so independent Core services still boot (A-STO-25).
 */
function prepareNanoHostDatabase(
  core: CoreDb,
  options: { readonly freshInitialization: boolean }
): void {
  const { dataRoot } = core;
  const state = nanoHostDatabaseState(core.sqlite, dataRoot);
  if (state === 'lost') {
    refuseScope(dataRoot, {
      scope: 'extension',
      id: 'nanohost',
      check: 'database',
      reasonCategory: 'missing',
    });
    return;
  }
  if (state === 'never-created') {
    if (!options.freshInitialization) return;
    try {
      createNanoHostDatabase(core.sqlite, dataRoot);
    } catch (error) {
      refuseScope(dataRoot, {
        scope: 'extension',
        id: 'nanohost',
        check: 'database',
        reasonCategory: classifyExtensionFailure(error),
        cause: error,
      });
    }
    return;
  }
  const path = serverStoragePath(dataRoot, 'nanohost');
  try {
    assertSqliteIntegrity(path);
    let journalCurrent = false;
    const inspect = new Database(path, { fileMustExist: true, readonly: true, timeout: 5 });
    try {
      inspect.pragma('query_only = ON');
      journalCurrent = readServerOwnerJournal(
        inspect,
        'nanohost',
        () => new Database(':memory:')
      ).current;
    } finally {
      inspect.close();
    }
    if (!journalCurrent) {
      const sqlite = new Database(path, { fileMustExist: true, timeout: 5 });
      try {
        applyNativeScopeMigrations(sqlite, 'extensions/nanohost');
        assertCurrentServerOwnerSchema(sqlite, 'nanohost', () => new Database(':memory:'));
        sqlite.pragma('wal_checkpoint(TRUNCATE)');
      } finally {
        sqlite.close();
      }
    }
    recordNanoHostDatabase(core.sqlite);
  } catch (error) {
    refuseScope(dataRoot, {
      scope: 'extension',
      id: 'nanohost',
      check: 'database',
      reasonCategory: classifyExtensionFailure(error),
      cause: error,
    });
  }
}

/**
 * Prepares the Server Knowledge database when present, holds only Server Knowledge on loss or
 * damage (Case 15, A-STO-25), and leaves an unused deployment without creating the file.
 */
function prepareServerKnowledgeDatabase(core: CoreDb): void {
  const { dataRoot } = core;
  const state = serverKnowledgeDatabaseState(core.sqlite, dataRoot);
  if (state === 'lost') {
    refuseScope(dataRoot, {
      scope: 'service',
      id: 'server-knowledge',
      check: 'database',
      reasonCategory: 'missing',
    });
    return;
  }
  if (state === 'never-created') return;
  const path = serverStoragePath(dataRoot, 'server-knowledge');
  try {
    assertSqliteIntegrity(path);
    let journalCurrent = false;
    const inspect = new Database(path, { fileMustExist: true, readonly: true, timeout: 5 });
    try {
      inspect.pragma('query_only = ON');
      journalCurrent = readServerOwnerJournal(
        inspect,
        'server-knowledge',
        () => new Database(':memory:')
      ).current;
    } finally {
      inspect.close();
    }
    if (!journalCurrent) {
      const sqlite = new Database(path, { fileMustExist: true, timeout: 5 });
      try {
        applyNativeScopeMigrations(sqlite, 'services/server-knowledge');
        assertCurrentServerOwnerSchema(sqlite, 'server-knowledge', () => new Database(':memory:'));
        sqlite.pragma('wal_checkpoint(TRUNCATE)');
      } finally {
        sqlite.close();
      }
    }
    recordServerKnowledgeDatabase(core.sqlite);
  } catch (error) {
    refuseScope(dataRoot, {
      scope: 'service',
      id: 'server-knowledge',
      check: 'database',
      reasonCategory: classifyExtensionFailure(error),
      cause: error,
    });
  }
}

function knownUsers(core: CoreDb): string[] {
  return core.sqlite.prepare('SELECT id FROM users ORDER BY id').pluck().all() as string[];
}

/** Active Workspaces in use with a selected database. An archived one is read as it was stored. */
function registeredWorkspaces(core: CoreDb): Array<{ readonly workspaceId: string }> {
  return core.sqlite
    .prepare(
      `SELECT workspace_id AS workspaceId FROM workspace_registry
       WHERE lifecycle_state = 'active' AND status <> 'retired'
         AND active_db_generation IS NOT NULL
       ORDER BY workspace_id`
    )
    .all() as Array<{ workspaceId: string }>;
}

/** Holds a deleted or retired Workspace, and a registered one whose database is gone. */
function holdUnusableWorkspaces(core: CoreDb): void {
  const { dataRoot } = core;
  const closed = new Set(
    core.sqlite
      .prepare(
        "SELECT workspace_id FROM workspace_registry WHERE lifecycle_state = 'deleted' OR status = 'retired'"
      )
      .pluck()
      .all() as string[]
  );
  for (const workspaceId of closed)
    refuseScope(dataRoot, { scope: 'workspace', id: workspaceId, check: 'retired' });
  for (const { workspaceId } of registeredWorkspaces(core))
    if (!hasContent(workspaceDbPath(dataRoot, workspaceId)))
      refuseScope(dataRoot, { scope: 'workspace', id: workspaceId, check: 'database' });
}

function hasContent(path: string): boolean {
  return existsSync(path) && statSync(path).size > 0;
}

/** Checks and migrates one User or Workspace database, and holds that scope when it fails. */
function prepareScope(
  dataRoot: string,
  scope: 'user' | 'workspace',
  id: string,
  open: () => Parameters<typeof applyScopedMigrations>[0]
): void {
  if (!isScopeAdmitted(dataRoot, scope, id)) return;
  try {
    assertSqliteIntegrity(
      scope === 'user' ? userDbPath(dataRoot, id) : workspaceDbPath(dataRoot, id)
    );
    const database = open();
    try {
      applyScopedMigrations(database);
    } finally {
      database.sqlite.close();
    }
  } catch {
    refuseScope(dataRoot, { scope, id, check: 'database' });
  }
}

/**
 * Removes the private copies of Workspaces that a crash left behind while Core made a backup, an
 * export, or the last copy before a deletion (RG-TA-6). It runs only while Core holds the Data Root
 * lock, and it never touches a finished backup, export, or closure. Core opens no database of these
 * copies, so they go before the layout check meets them.
 */
function reapInterruptedWorkspaceCopies(dataRoot: string): void {
  const server = join(dataRoot, 'server');
  const childrenOf = (path: string) =>
    existsSync(path)
      ? readdirSync(path, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map(({ name }) => join(path, name))
      : [];
  for (const workspace of [
    ...childrenOf(join(server, 'backups', '.staging', 'workspaces')),
    ...childrenOf(join(server, 'exports', 'workspace-closures', '.staging')),
  ])
    for (const name of readdirSync(workspace)) removeTree(join(workspace, name));
  // The record of an export says later whether what was written from the copy stays.
  for (const workspace of childrenOf(join(server, 'exports', '.staging', 'workspaces')))
    for (const staged of childrenOf(workspace)) {
      const copy = join(staged, 'source');
      if (existsSync(copy)) removeTree(copy);
    }
  const backupsRoot = join(dataRoot, 'server', 'backups', 'workspaces');
  if (!existsSync(backupsRoot)) return;
  for (const wsEntry of readdirSync(backupsRoot, { withFileTypes: true })) {
    if (!wsEntry.isDirectory()) continue;
    const wsBackupsDir = join(backupsRoot, wsEntry.name);
    for (const entry of readdirSync(wsBackupsDir, { withFileTypes: true })) {
      if (entry.name.startsWith('workspace-capture-')) {
        removeTree(join(wsBackupsDir, entry.name));
      }
    }
  }
}

/** Removes the files that a crash left at the place of a Workspace. A copy of it does this again. */
async function removeUnacceptedOf(dataRoot: string, workspaceId: string): Promise<void> {
  try {
    await readWorkspaceCopyDatabase(workspaceDbPath(dataRoot, workspaceId), async (tx) =>
      removeUnacceptedFiles(WORKSPACE_RECORDS, tx, workspaceLiveDir(dataRoot, workspaceId))
    );
  } catch (error) {
    console.warn(`Workspace ${workspaceId}: files that nobody accepted are still there.`, error);
  }
}

/**
 * Removes the files of uploads that a crash cut off. No record names them: an accepted file has left
 * this directory. What a Host sends lies here too, and its owner finds it again after a start.
 */
function removeInterruptedUploads(dataRoot: string): void {
  const staging = join(dataRoot, 'workspaces', '.staging');
  if (!existsSync(staging)) return;
  for (const name of readdirSync(staging))
    if (name.startsWith(UPLOAD_PREFIX) || name.startsWith('artifact-version-'))
      removeTree(join(staging, name));
}
