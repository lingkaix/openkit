import Database from 'better-sqlite3';
import type { CoreDb } from '../db.js';
import { applyNativeScopeMigrations } from '../migrate.js';

export function inspectMigratedCoreAndExtensionSchemas() {
  const core = new Database(':memory:');
  const ext = new Database(':memory:');
  try {
    applyNativeScopeMigrations(core, 'core');
    applyNativeScopeMigrations(ext, 'extensions/nanohost');

    const coreTables = core
      .prepare(
        "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*' AND name <> '__drizzle_migrations' ORDER BY name"
      )
      .pluck()
      .all() as string[];
    const extTables = ext
      .prepare(
        "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*' AND name <> '__drizzle_migrations' ORDER BY name"
      )
      .pluck()
      .all() as string[];
    const cols = (core.pragma('table_info(host_desired_objects)') as Array<{ name: string }>).map(
      (c) => c.name
    );
    return { coreTables, extTables, cols };
  } finally {
    core.close();
    ext.close();
  }
}

export function installFailDesiredInsertTrigger(coreDb: CoreDb): void {
  coreDb.sqlite.exec(`
        CREATE TRIGGER u2_fail_desired_insert BEFORE INSERT ON host_desired_objects
        BEGIN
          SELECT RAISE(ABORT, 'injected_desired_insert_failure');
        END;
      `);
}

export function dropFailDesiredInsertTrigger(coreDb: CoreDb): void {
  coreDb.sqlite.exec('DROP TRIGGER u2_fail_desired_insert;');
}

export function countControlExecutionsById(coreDb: CoreDb, executionId: string): { c: number } {
  return coreDb.sqlite
    .prepare('SELECT COUNT(*) AS c FROM control_executions WHERE id = ?')
    .get(executionId) as { c: number };
}
