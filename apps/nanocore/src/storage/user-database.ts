import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { dirname } from 'node:path';
import Database from 'better-sqlite3';
import type { StorageWriteTx } from './control-store.js';
import { coreDbPath, serverStoragePath, userDbPath } from './fs-layout.js';
import {
  applyScopedMigrations,
  applyServerOwnerJournal,
  type SplitStorageOwner,
} from './migrate.js';

/**
 * Tells a User database that was never created from one that was lost.
 *
 * A person gets their database on first use, so an absent file alone proves nothing. Core therefore
 * records every User database once it exists. A recorded database that is absent or empty is lost:
 * nothing creates a new one in its place. Only boot preparation and the storage worker call this.
 */
export const userDatabaseRecordPrefix = 'storage.user-database:';
const recordKey = (userId: string) => userDatabaseRecordPrefix + userId;
const serverOwnerRecordKey = (owner: SplitStorageOwner) => `storage.server-owner:${owner}`;

/** `lost` also covers an empty file: this module never leaves one behind. */
export function userDatabaseState(
  core: Database.Database,
  dataRoot: string,
  userId: string
): 'present' | 'lost' | 'never-created' {
  const path = userDbPath(dataRoot, userId);
  if (existsSync(path)) return statSync(path).size > 0 ? 'present' : 'lost';
  return isRecorded(core, userId) ? 'lost' : 'never-created';
}

/** Records that this person's database exists, so that its later absence is a loss. */
export function recordUserDatabase(core: Database.Database, userId: string): void {
  if (isRecorded(core, userId)) return;
  core
    .prepare(
      `INSERT INTO server_settings (key, value, updated_at, schema_version) VALUES (?, '{}', ?, 1)`
    )
    .run(recordKey(userId), new Date().toISOString());
}

/**
 * Creates the database of a known person who has none, and records it.
 *
 * The file appears under its final name only when it is complete. A crash before the record leaves a
 * complete file, which the next open records.
 */
export function createUserDatabase(
  core: Database.Database,
  dataRoot: string,
  userId: string
): boolean {
  if (!core.prepare('SELECT 1 FROM users WHERE id = ?').get(userId)) return false;
  const path = userDbPath(dataRoot, userId);
  const unfinished = `${path}.creating`;
  mkdirSync(dirname(path), { recursive: true });
  for (const file of [unfinished, `${unfinished}-wal`, `${unfinished}-shm`])
    rmSync(file, { force: true });
  const sqlite = new Database(unfinished);
  try {
    applyScopedMigrations({ scope: 'user', sqlite, dataRoot, userId });
    sqlite.pragma('wal_checkpoint(TRUNCATE)');
  } finally {
    sqlite.close();
  }
  sync(unfinished);
  renameSync(unfinished, path);
  sync(dirname(path));
  recordUserDatabase(core, userId);
  return true;
}

/** A captured User may first have used their Vault after capture. Never replace a lost store. */
export function createRestoredUserDatabase(stagingRoot: string, userId: string): void {
  const core = new Database(coreDbPath(stagingRoot), { fileMustExist: true });
  try {
    if (
      userDatabaseState(core, stagingRoot, userId) !== 'never-created' ||
      !createUserDatabase(core, stagingRoot, userId)
    )
      throw new Error(`User database restore: cannot create a new store for ${userId}.`);
  } finally {
    core.close();
  }
}

function isRecorded(core: Database.Database, userId: string): boolean {
  return Boolean(
    core.prepare('SELECT 1 FROM server_settings WHERE key = ?').get(recordKey(userId))
  );
}

/** Tells a split Server owner database that was never created from one that was lost. */
function splitServerDatabaseState(
  core: Database.Database,
  dataRoot: string,
  owner: SplitStorageOwner
): 'present' | 'lost' | 'never-created' {
  const path = serverStoragePath(dataRoot, owner);
  if (existsSync(path)) {
    if (statSync(path).size === 0) return 'lost';
    // A store reduced to an empty SQLite shell (0 tables) is lost, never a fresh DB to re-migrate.
    if (isEmptySqliteShell(path)) return 'lost';
    return 'present';
  }
  for (const suffix of ['-wal', '-shm', '-journal']) {
    if (existsSync(`${path}${suffix}`)) return 'lost';
  }
  return isServerOwnerRecorded(core, owner) ? 'lost' : 'never-created';
}

/** Tells a NanoHost extension database that was never created from one that was lost. */
export function nanoHostDatabaseState(
  core: Database.Database,
  dataRoot: string
): 'present' | 'lost' | 'never-created' {
  return splitServerDatabaseState(core, dataRoot, 'nanohost');
}

/** Tells the Server Knowledge database that was never created from one that was lost. */
export function serverKnowledgeDatabaseState(
  core: Database.Database,
  dataRoot: string
): 'present' | 'lost' | 'never-created' {
  return splitServerDatabaseState(core, dataRoot, 'server-knowledge');
}

function isEmptySqliteShell(path: string): boolean {
  let inspect: Database.Database | undefined;
  try {
    inspect = new Database(path, { fileMustExist: true, readonly: true, timeout: 5 });
    inspect.pragma('query_only = ON');
    return (
      inspect
        .prepare(
          `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name NOT GLOB 'sqlite_*' LIMIT 1`
        )
        .get() === undefined
    );
  } catch {
    // Damaged files are not empty shells; let integrity inspection diagnose and hold them with cause.
    return false;
  } finally {
    if (inspect?.open) inspect.close();
  }
}

function recordServerOwnerDatabase(core: Database.Database, owner: SplitStorageOwner): void {
  if (isServerOwnerRecorded(core, owner)) return;
  core
    .prepare(
      `INSERT INTO server_settings (key, value, updated_at, schema_version) VALUES (?, '{}', ?, 1)`
    )
    .run(serverOwnerRecordKey(owner), new Date().toISOString());
}

/** Records that the NanoHost extension database exists, so its later absence is a loss. */
export function recordNanoHostDatabase(core: Database.Database): void {
  recordServerOwnerDatabase(core, 'nanohost');
}

/** Records that the Server Knowledge database exists, so its later absence is a loss. */
export function recordServerKnowledgeDatabase(core: Database.Database): void {
  recordServerOwnerDatabase(core, 'server-knowledge');
}

function createServerOwnerDatabase(
  core: Database.Database,
  dataRoot: string,
  owner: SplitStorageOwner
): void {
  const path = serverStoragePath(dataRoot, owner);
  const unfinished = `${path}.creating`;
  mkdirSync(dirname(path), { recursive: true });
  for (const file of [unfinished, `${unfinished}-wal`, `${unfinished}-shm`])
    rmSync(file, { force: true });
  const sqlite = new Database(unfinished);
  try {
    applyServerOwnerJournal(sqlite, owner, () => new Database(':memory:'));
    sqlite.pragma('wal_checkpoint(TRUNCATE)');
  } finally {
    sqlite.close();
  }
  sync(unfinished);
  renameSync(unfinished, path);
  sync(dirname(path));
  recordServerOwnerDatabase(core, owner);
}

/** Creates the NanoHost extension database atomically when it has never existed, and records it. */
export function createNanoHostDatabase(core: Database.Database, dataRoot: string): void {
  createServerOwnerDatabase(core, dataRoot, 'nanohost');
}

/** Creates the Server Knowledge database atomically when it has never existed, and records it. */
export function createServerKnowledgeDatabase(core: Database.Database, dataRoot: string): void {
  createServerOwnerDatabase(core, dataRoot, 'server-knowledge');
}

/** Upserts a Storage-owned scalar key in Core `server_settings` inside an active write tx. */
export function upsertStorageServerSettingInTx(
  coreTx: StorageWriteTx,
  key: string,
  value: string,
  now: string
): void {
  coreTx.run(
    `INSERT INTO server_settings (key, value, updated_at, schema_version)
     VALUES (?, ?, ?, 1)
     ON CONFLICT(key) DO UPDATE SET
       value = excluded.value,
       updated_at = excluded.updated_at,
       schema_version = 1`,
    key,
    value,
    now
  );
}

function isServerOwnerRecorded(core: Database.Database, owner: SplitStorageOwner): boolean {
  return Boolean(
    core.prepare('SELECT 1 FROM server_settings WHERE key = ?').get(serverOwnerRecordKey(owner))
  );
}

function sync(path: string): void {
  const descriptor = openSync(path, 'r');
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}
