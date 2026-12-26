import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

export type DrizzleRewindScope = 'core' | 'user' | 'workspace';

export interface RewindSqliteDatabaseOptions {
  /** Migration directory name under `apps/nanocore/drizzle/`. */
  readonly scope: DrizzleRewindScope;
  /** Keep all journal entries up through this tag (exact tag or `_suffix`). */
  readonly throughTag?: string | undefined;
  /** Keep all journal entries strictly before the first tag matching this tag or `_suffix`. */
  readonly beforeTagSuffix?: string | undefined;
  /**
   * Optional values for NOT NULL columns that existed in the target schema without a SQL default
   * and were dropped by a later migration (for example `{ backend_kind: 'encrypted-file' }`).
   */
  readonly droppedColumnDefaults?: Readonly<Record<string, string | number | null>> | undefined;
}

interface JournalEntry {
  readonly idx: number;
  readonly when: number;
  readonly tag: string;
}

interface TableColumnInfo {
  readonly name: string;
  readonly notnull: number;
  readonly dflt_value: string | null;
}

function quoteIdent(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

function sqlLiteral(value: string | number | null): string {
  if (value === null) return 'NULL';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error(`Non-finite numeric default in drizzle rewind: ${value}`);
    }
    return String(value);
  }
  return `'${value.replaceAll("'", "''")}'`;
}

function matchesTag(tag: string, target: string): boolean {
  return tag === target || tag.endsWith(`_${target}`);
}

function resolveTargetEntryIndex(
  entries: readonly JournalEntry[],
  options: RewindSqliteDatabaseOptions
): number {
  if (options.throughTag !== undefined && options.beforeTagSuffix !== undefined) {
    throw new Error('Specify only one of throughTag or beforeTagSuffix.');
  }
  if (options.throughTag !== undefined) {
    const idx = entries.findIndex((entry) => matchesTag(entry.tag, options.throughTag!));
    if (idx < 0) {
      throw new Error(
        `Migration tag "${options.throughTag}" not found in ${options.scope} journal.`
      );
    }
    return idx;
  }
  if (options.beforeTagSuffix !== undefined) {
    const idx = entries.findIndex((entry) => matchesTag(entry.tag, options.beforeTagSuffix!));
    if (idx <= 0) {
      throw new Error(
        `No predecessor migration before "${options.beforeTagSuffix}" in ${options.scope} journal.`
      );
    }
    return idx - 1;
  }
  throw new Error('Specify either throughTag or beforeTagSuffix.');
}

function removeSidecars(dbPath: string): void {
  for (const suffix of ['-wal', '-shm']) {
    const sidecar = `${dbPath}${suffix}`;
    if (existsSync(sidecar)) rmSync(sidecar, { force: true });
  }
}

/**
 * Rewinds one stopped SQLite database to the exact schema produced by the real Drizzle SQL
 * migrations up to the named target entry, copying all surviving rows across matching columns
 * and checkpointing cleanly into the main database file.
 */
export function rewindSqliteDatabaseToMigration(
  dbPath: string,
  options: RewindSqliteDatabaseOptions
): { readonly targetTag: string; readonly targetWhen: number; readonly migrationCount: number } {
  const drizzleDir = fileURLToPath(new URL(`../../../drizzle/${options.scope}/`, import.meta.url));
  const journal = JSON.parse(readFileSync(join(drizzleDir, 'meta', '_journal.json'), 'utf8')) as {
    readonly entries: readonly JournalEntry[];
  };
  const targetIdx = resolveTargetEntryIndex(journal.entries, options);
  const keptEntries = journal.entries.slice(0, targetIdx + 1);
  const targetEntry = keptEntries.at(-1)!;

  // Build the exact target schema in memory from the shipped SQL files.
  const refDb = new Database(':memory:');
  let targetTables: Array<{
    readonly name: string;
    readonly sql: string;
    readonly columns: readonly TableColumnInfo[];
  }>;
  let targetIndexes: string[];
  let targetTriggers: string[];
  try {
    refDb.pragma('foreign_keys = OFF');
    for (const entry of keptEntries) {
      const sql = readFileSync(join(drizzleDir, `${entry.tag}.sql`), 'utf8');
      for (const statement of sql.split('--> statement-breakpoint')) {
        const trimmed = statement.trim();
        if (trimmed.length > 0) refDb.exec(trimmed);
      }
    }
    const rawTables = refDb
      .prepare(
        "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name != '__drizzle_migrations' AND sql IS NOT NULL ORDER BY rowid"
      )
      .all() as Array<{ readonly name: string; readonly sql: string }>;
    targetTables = rawTables.map((table) => ({
      name: table.name,
      sql: table.sql,
      columns: refDb
        .prepare(`PRAGMA table_info(${quoteIdent(table.name)})`)
        .all() as TableColumnInfo[],
    }));
    targetIndexes = refDb
      .prepare(
        "SELECT sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL ORDER BY rowid"
      )
      .pluck()
      .all() as string[];
    targetTriggers = refDb
      .prepare(
        "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND sql IS NOT NULL ORDER BY rowid"
      )
      .pluck()
      .all() as string[];
  } finally {
    refDb.close();
  }

  // Checkpoint source DB cleanly and read its __drizzle_migrations DDL before attaching.
  let migrationsDdl: string | null = null;
  let sourceJournalMode = 'wal';
  const sourceDb = new Database(dbPath, { fileMustExist: true });
  try {
    sourceDb.pragma('busy_timeout = 5000');
    sourceJournalMode = String(sourceDb.pragma('journal_mode', { simple: true }) ?? 'wal');
    sourceDb.pragma('wal_checkpoint(TRUNCATE)');
    const row = sourceDb
      .prepare(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = '__drizzle_migrations'"
      )
      .get() as { readonly sql: string } | undefined;
    migrationsDdl = row?.sql ?? null;
  } finally {
    sourceDb.close();
  }

  const tmpPath = join(dirname(dbPath), `.rewind-${randomUUID()}.sqlite`);
  const targetDb = new Database(tmpPath);
  let committed = false;
  try {
    targetDb.pragma('busy_timeout = 5000');
    targetDb.pragma(`journal_mode = ${sourceJournalMode}`);
    targetDb.pragma('synchronous = FULL');
    targetDb.pragma('foreign_keys = OFF');

    for (const table of targetTables) {
      targetDb.exec(table.sql);
    }
    if (migrationsDdl) {
      targetDb.exec(migrationsDdl);
    }

    targetDb.prepare('ATTACH DATABASE ? AS src').run(dbPath);
    try {
      targetDb.exec('BEGIN');
      const srcTables = new Set(
        targetDb
          .prepare("SELECT name FROM src.sqlite_master WHERE type = 'table'")
          .pluck()
          .all() as string[]
      );

      for (const table of targetTables) {
        if (!srcTables.has(table.name)) continue;
        const srcCols = new Set(
          (
            targetDb.prepare(`PRAGMA src.table_info(${quoteIdent(table.name)})`).all() as Array<{
              readonly name: string;
            }>
          ).map((col) => col.name)
        );
        const insertCols: string[] = [];
        const selectExprs: string[] = [];
        for (const col of table.columns) {
          if (srcCols.has(col.name)) {
            insertCols.push(quoteIdent(col.name));
            selectExprs.push(quoteIdent(col.name));
          } else if (
            options.droppedColumnDefaults !== undefined &&
            Object.hasOwn(options.droppedColumnDefaults, col.name)
          ) {
            insertCols.push(quoteIdent(col.name));
            selectExprs.push(sqlLiteral(options.droppedColumnDefaults[col.name]!));
          } else if (col.dflt_value !== null || col.notnull === 0) {
          } else {
            throw new Error(
              `Cannot rewind ${options.scope} table ${table.name} to ${targetEntry.tag}: NOT NULL column ${col.name} has no SQL default and is absent from the source database.`
            );
          }
        }
        if (insertCols.length > 0) {
          targetDb.exec(
            `INSERT INTO main.${quoteIdent(table.name)} (${insertCols.join(', ')}) SELECT ${selectExprs.join(', ')} FROM src.${quoteIdent(table.name)}`
          );
        }
      }

      if (migrationsDdl && srcTables.has('__drizzle_migrations')) {
        targetDb
          .prepare(
            'INSERT INTO main.__drizzle_migrations SELECT * FROM src.__drizzle_migrations WHERE created_at <= ?'
          )
          .run(targetEntry.when);
      }

      for (const indexSql of targetIndexes) {
        targetDb.exec(indexSql);
      }
      for (const triggerSql of targetTriggers) {
        targetDb.exec(triggerSql);
      }
      targetDb.exec('COMMIT');
    } catch (error) {
      if (targetDb.inTransaction) targetDb.exec('ROLLBACK');
      throw error;
    } finally {
      targetDb.exec('DETACH DATABASE src');
    }

    targetDb.pragma('wal_checkpoint(TRUNCATE)');
    committed = true;
  } finally {
    targetDb.close();
    removeSidecars(tmpPath);
    if (!committed && existsSync(tmpPath)) {
      rmSync(tmpPath, { force: true });
    }
  }

  removeSidecars(dbPath);
  renameSync(tmpPath, dbPath);
  return {
    targetTag: targetEntry.tag,
    targetWhen: targetEntry.when,
    migrationCount: keptEntries.length,
  };
}
