import { isEntityId } from '@openkit/protocol';
import type Database from 'better-sqlite3';
import { onTestFinished } from 'vitest';
import { type CoreDb, openUserDb, openWorkspaceDb } from '../db.js';
import { applyScopedMigrations } from '../migrate.js';

/** Open a direct test-owned handle, not a product writer or a synthetic record. */
export function vaultFixtureFile(core: CoreDb, id: string): Database.Database {
  const db = isEntityId('usr', id)
    ? openUserDb(core.dataRoot, id)
    : openWorkspaceDb(core.dataRoot, id);
  applyScopedMigrations(db);
  onTestFinished(() => {
    if (db.sqlite.open) db.sqlite.close();
  });
  return db.sqlite;
}

/** The reader gets these identity columns from the selected file, not the retained row. */
export function userFixtureSql(core: CoreDb, userId: string): (sql: string) => Database.Statement {
  if (!isEntityId('usr', userId)) throw new Error('Invalid fixture User.');
  const sqlite = vaultFixtureFile(core, userId);
  return (sql: string) =>
    sqlite.prepare(
      sql.replace(
        'SELECT * FROM vault_references',
        `SELECT *, 'user' AS owner_scope, '${userId}' AS user_id, NULL AS workspace_id FROM vault_references`
      )
    );
}

/** Perturb the actual owner after admission, without retaining an alternate source row. */
export function moveVaultFixtureRow(core: CoreDb, source: string, destination: string, id: string) {
  const a = vaultFixtureFile(core, source);
  const b = vaultFixtureFile(core, destination);
  const [table, key] = isEntityId('grant', id)
    ? ['vault_grants', 'grant_id']
    : ['vault_references', 'reference_id'];
  const row = a.prepare(`SELECT * FROM ${table} WHERE ${key}=?`).raw().get(id) as unknown[];
  b.prepare(`INSERT INTO ${table} VALUES (${row.map(() => '?').join(',')})`).run(...row);
  a.prepare(`DELETE FROM ${table} WHERE ${key}=?`).run(id);
}
