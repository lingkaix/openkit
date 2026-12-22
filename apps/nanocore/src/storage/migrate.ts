import { spawn } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { digestOpenKitTree, parseResourceCatalogDocument } from '@openkit/config-schema';
import {
  assertCanonicalDirectory,
  measureCanonicalFile,
  readCanonicalTextFile,
} from '@openkit/storage';
import Database from 'better-sqlite3';
import { BetterSQLiteSession } from 'drizzle-orm/better-sqlite3';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { SQLiteSyncDialect } from 'drizzle-orm/sqlite-core';
import { BootConfigError } from '../config/mode.js';
import { controlStoreFor, type StorageReadTx, type StorageWriteTx } from './control-store.js';
import { configureOwnedSqlite } from './control-store-config.js';
import type { CoreDb, UserDb, WorkspaceDb } from './db.js';
import type { StorageOwner, StorageUnavailable } from './storage-owner.js';
import { makeVaultHistoryInert } from './vault-portable.js';

/** Ownership scope for one native Drizzle journal. */
export type StorageMigrationScope = 'core' | 'user' | 'workspace' | 'app';

/** Server files with independent service or extension journals. */
export type SplitStorageOwner = Exclude<StorageOwner, 'control-kernel'> | 'discord';

/** The deployed journal and Data Root directory use the same flat owner path. */
export const SPLIT_STORAGE_JOURNALS = {
  'server-work': 'services/server-work',
  communication: 'services/communication',
  'security-trigger': 'services/security-trigger',
  nanohost: 'extensions/nanohost',
  'openai-agents': 'extensions/openai-agents',
  discord: 'extensions/discord',
} as const satisfies Record<SplitStorageOwner, string>;

type NativeMigrationScope =
  | StorageMigrationScope
  | (typeof SPLIT_STORAGE_JOURNALS)[SplitStorageOwner];

/** Stable owner admission result with no file contents or SQL in its message. */
export class ServerOwnerAdmissionError extends Error {
  constructor(readonly reason: Exclude<StorageUnavailable<StorageOwner>['reason'], 'disabled'>) {
    super(`Server owner storage admission failed (${reason}).`);
  }
}

/** Database handle that can apply a scoped native journal. */
type SetupDb = {
  readonly scope: StorageMigrationScope;
  readonly sqlite: Database.Database;
};

const NATIVE_LEDGER_TABLE = '__drizzle_migrations';
const shippedLedgerCache = new Map<
  string,
  {
    readonly folder: string;
    readonly journal: ReturnType<typeof readJournal>;
    readonly supported: ReadonlySet<number>;
    readonly baselineWhen: number | undefined;
    readonly baselineTag: string | undefined;
    readonly baselineHash: string | undefined;
    readonly baselineTables: readonly string[];
    readonly sequence: readonly { readonly when: number; readonly hash: string | undefined }[];
  }
>();

function parseBaselineTableNames(statements: readonly string[] | undefined): readonly string[] {
  const names = new Set<string>([NATIVE_LEDGER_TABLE]);
  for (const statement of statements ?? []) {
    const match =
      /^\s*CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:`([^`]+)`|"([^"]+)"|([A-Za-z0-9_]+))/i.exec(
        statement
      );
    const name = match?.[1] ?? match?.[2] ?? match?.[3];
    if (name) names.add(name);
  }
  return Object.freeze([...names]);
}

function readShippedNativeLedgerMetadata(scope: NativeMigrationScope) {
  const key = `${scope}\0${process.cwd()}`;
  const cached = shippedLedgerCache.get(key);
  if (cached) return cached;
  const folder = findMigrationsFolder(scope);
  const journal = readJournal(folder);
  const baseline = journal.entries[0];
  const migrations = readMigrationFiles({ migrationsFolder: folder });
  const baselineMigration = baseline ? migrations[0] : undefined;
  const entry = {
    folder,
    journal,
    supported: new Set(journal.entries.map((item) => item.when)),
    baselineWhen: baseline?.when,
    baselineTag: baseline?.tag,
    baselineHash: baselineMigration?.hash,
    baselineTables: parseBaselineTableNames(baselineMigration?.sql),
    sequence: migrations.map((migration) => ({
      when: migration.folderMillis,
      hash: migration.hash,
    })),
  };
  shippedLedgerCache.set(key, entry);
  return entry;
}
/**
 * Applies the native Core Drizzle journal.
 *
 * @param coreDb Open Core database handles.
 * @throws BootConfigError when the journal is missing or fails to apply.
 */
export function applyMigrations(coreDb: CoreDb): void {
  applyNativeScopeMigrations(coreDb.sqlite, 'core');
}

/**
 * Applies the native User, Workspace, or App Drizzle journal.
 *
 * @param scopedDb Open User, Workspace, or App database.
 * @throws BootConfigError when the journal is missing or fails to apply.
 */
export function applyScopedMigrations(
  scopedDb: UserDb | WorkspaceDb | { readonly scope: 'app'; readonly sqlite: SetupDb['sqlite'] }
): void {
  applyNativeScopeMigrations(scopedDb.sqlite, scopedDb.scope);
}

/**
 * Applies the app-scope native Drizzle journal.
 *
 * Native migrate opens its own BEGIN/COMMIT. Callers must not invoke this while the
 * connection already has an open transaction.
 *
 * @param sqlite Open app SQLite connection.
 * @param beforePendingMigration Synchronous recovery copy before pending app DDL.
 * @throws BootConfigError when the journal is missing or fails to apply.
 */
export function applyAppMigrations(
  sqlite: SetupDb['sqlite'],
  beforePendingMigration?: () => void
): void {
  const migrationsFolder = findMigrationsFolder('app');
  assertSupportedNativeLedger(sqlite, 'app', migrationsFolder);
  if (hasPendingAppMigrations(sqlite)) beforePendingMigration?.();
  applyNativeScopeMigrations(sqlite, 'app', migrationsFolder);
}

/**
 * Refuses unsupported retained journal identities before migration or ordinary scope use.
 *
 * Every actual row must name a timestamp in the selected scope journal. Supported sparse
 * histories remain valid. A ledger that already has a row must contain exactly one 0000 row
 * whose created_at and hash equal that journal's baseline. An empty ledger stays the fresh path.
 * This read-only admission neither creates a ledger nor upgrades or repairs its contents.
 *
 * @param sqlite Existing or genuinely fresh scope connection.
 * @param scope Exact physical ownership scope supplied by its opening owner.
 * @param migrationsFolder Optional scope journal folder for explicit setup callers.
 * @throws BootConfigError when the journal is missing, a predecessor ledger exists, a retained identity is unsupported, or an existing baseline hash does not match.
 */
export function assertSupportedNativeLedger(
  sqlite: SetupDb['sqlite'],
  scope: NativeMigrationScope,
  migrationsFolder?: string
): void {
  const shipped = migrationsFolder === undefined ? readShippedNativeLedgerMetadata(scope) : null;
  const supported = shipped
    ? shipped.supported
    : new Set(readJournal(migrationsFolder!).entries.map((entry) => entry.when));
  if (hasSqliteTable(sqlite, 'schema_migrations')) {
    throw new BootConfigError(
      'migration_failed',
      `Predecessor ${scope} migration ledger requires offline handling.`
    );
  }
  if (!hasSqliteTable(sqlite, NATIVE_LEDGER_TABLE)) return;
  let retainedRows = 0;
  const rows = sqlite
    .prepare(`SELECT created_at FROM ${NATIVE_LEDGER_TABLE}`)
    .iterate() as Iterable<{
    created_at: number | string | null;
  }>;
  for (const row of rows) {
    retainedRows += 1;
    if (!supported.has(Number(row.created_at))) {
      throw new BootConfigError(
        `migration_unsupported_${scope}`,
        `Unsupported ${scope} native Drizzle ledger identity.`
      );
    }
  }
  if (retainedRows === 0) return;
  assertNativeBaseline(sqlite, scope, migrationsFolder);
}

/**
 * Verifies that one portable database's ledger carries exactly the shipped migration sequence:
 * every shipped migration in order, nothing unknown, nothing out of order, and no migration
 * missing. Each row must carry the migration's exact stored integer timestamp and hash —
 * no coerced TEXT or BLOB representation stands in for a shipped identity. Portable capture
 * never upgrades source data, so an incomplete sequence is refused.
 * Returns the baseline table names.
 */
/** Reads the exact stored native ledger rows in shipped order; no coercion, no interpretation. */
function readNativeLedgerRows(sqlite: Database.Database): { created_at: unknown; hash: unknown }[] {
  return sqlite
    .prepare(`SELECT created_at, hash FROM ${NATIVE_LEDGER_TABLE} ORDER BY created_at`)
    .all() as { created_at: unknown; hash: unknown }[];
}

export function assertPortableNativeLedger(
  sqlite: Database.Database,
  scope: NativeMigrationScope
): readonly string[] {
  assertSupportedNativeLedger(sqlite, scope);
  const baselineTables = assertNativeBaseline(sqlite, scope);
  const sequence = readShippedNativeLedgerMetadata(scope).sequence;
  const rows = readNativeLedgerRows(sqlite);
  if (
    rows.length !== sequence.length ||
    rows.some(
      (row, index) => row.created_at !== sequence[index]?.when || row.hash !== sequence[index]?.hash
    )
  )
    throw new BootConfigError(
      `migration_unsupported_${scope}`,
      `Unsupported ${scope} portable ledger sequence.`
    );
  return baselineTables;
}

/** Requires the selected journal's index-zero row before portable storage replaces live authority. */
export function assertNativeBaseline(
  sqlite: Database.Database,
  scope: NativeMigrationScope,
  migrationsFolder?: string
): readonly string[] {
  const shipped = migrationsFolder === undefined ? readShippedNativeLedgerMetadata(scope) : null;
  const baselineWhen = shipped
    ? shipped.baselineWhen
    : readJournal(migrationsFolder!).entries[0]?.when;
  const baselineTag = shipped
    ? shipped.baselineTag
    : readJournal(migrationsFolder!).entries[0]?.tag;
  if (
    baselineWhen === undefined ||
    (migrationsFolder === undefined && baselineTag !== '0000_baseline')
  )
    throw new BootConfigError(
      'migration_failed',
      `Missing frozen ${scope} baseline at index zero.`
    );
  const baselineMigration = shipped
    ? null
    : readMigrationFiles({ migrationsFolder: migrationsFolder! })[0];
  const hash = shipped ? shipped.baselineHash : baselineMigration?.hash;
  const rows = hasSqliteTable(sqlite, NATIVE_LEDGER_TABLE)
    ? (sqlite
        .prepare(`SELECT hash FROM ${NATIVE_LEDGER_TABLE} WHERE created_at = ?`)
        .all(baselineWhen) as { hash: string }[])
    : [];
  if (rows.length !== 1 || rows[0]?.hash !== hash)
    throw new BootConfigError(
      `migration_unsupported_${scope}`,
      `Unsupported ${scope} baseline. A fresh v0.2.0 installation is required.`
    );
  return shipped ? shipped.baselineTables : parseBaselineTableNames(baselineMigration?.sql);
}

/** Requires the shipped Core baseline and its required schema before boot or restore can admit it. */
export function assertCurrentCoreBaseline(
  sqlite: Database.Database,
  openReference: () => Database.Database
): void {
  const folder = findMigrationsFolder('core');
  assertSupportedNativeLedger(sqlite, 'core', folder);
  assertNativeBaseline(sqlite, 'core');
  try {
    assertNativeSchemaMatches(
      sqlite,
      readMigrationFiles({ migrationsFolder: folder }),
      folder,
      openReference
    );
  } catch (error) {
    if (!(error instanceof ServerOwnerAdmissionError)) throw error;
    if (error.reason === 'migration-failed')
      throw new BootConfigError(
        'migration_failed',
        'Cannot verify the shipped Core baseline schema.',
        { cause: error }
      );
    throw new BootConfigError(
      'migration_unsupported_core',
      'Unsupported Core schema. A fresh v0.2.0 installation is required.',
      { cause: error }
    );
  }
}

/** Reads the existing App journal before its recovery copy and native DDL are prepared. */
export function hasPendingAppMigrations(sqlite: SetupDb['sqlite']): boolean {
  const migrationsFolder = findMigrationsFolder('app');
  assertSupportedNativeLedger(sqlite, 'app', migrationsFolder);
  const journal = readJournal(migrationsFolder);
  const applied = listAppliedNativeMigrationIds(sqlite, 'app', migrationsFolder);
  return journal.entries.some((entry) => !applied.includes(`app_${entry.tag}`));
}

/** Reads User readiness with the same artifact, predecessor-ledger and latest-row rules as native apply. */
export function hasPendingUserMigrations(sqlite: SetupDb['sqlite']): boolean {
  let failure: string | undefined;
  try {
    if (hasSqliteTable(sqlite, 'schema_migrations')) {
      failure =
        'schema_migrations already exists; refuse native startup apply and handle the predecessor ledger offline.';
      throw new BootConfigError('migration_failed', failure);
    }
    const migrationsFolder = findMigrationsFolder('user');
    assertSupportedNativeLedger(sqlite, 'user', migrationsFolder);
    const migrations = readMigrationFiles({ migrationsFolder });
    const latest = hasSqliteTable(sqlite, NATIVE_LEDGER_TABLE)
      ? (sqlite
          .prepare(`SELECT created_at FROM ${NATIVE_LEDGER_TABLE} ORDER BY created_at DESC LIMIT 1`)
          .get() as { created_at: number | string } | undefined)
      : undefined;
    return migrations.some(
      (migration) => !latest || Number(latest.created_at) < migration.folderMillis
    );
  } catch (error) {
    if (error instanceof BootConfigError && error.code === 'migration_unsupported_user')
      throw error;
    const message = error instanceof Error ? error.message : '';
    if (
      (error instanceof BootConfigError && error.code === 'migration_missing') ||
      isMissingNativeSqlError(message)
    )
      throw new BootConfigError('migration_missing', 'Missing user native Drizzle SQL.', {
        cause: error,
      });
    throw new BootConfigError(
      'migration_failed',
      `Failed to apply user native Drizzle migrations: ${failure ?? `sqlite_code=${migrationSqliteCode(error)}; migration=unavailable; statement_index=unavailable`}`,
      { cause: error }
    );
  }
}

/**
 * Lists applied Core migration ids as `core_<tag>` names from exact native ledger matches.
 *
 * @param coreDb Open Core database handles.
 * @returns Applied setup ids in stable order.
 */
export function listAppliedMigrationIds(coreDb: CoreDb): string[] {
  return listAppliedNativeMigrationIds(coreDb.sqlite, 'core');
}

/**
 * Applies one scope's native Drizzle Kit journal through its synchronous SQLite dialect.
 * Admission refuses a stale selected-journal baseline before WAL or migration SQL.
 *
 * @param sqlite Open SQLite connection.
 * @param scope Journal scope.
 * @param migrationsFolder Optional explicit journal folder; product paths are discovered when omitted.
 * @throws BootConfigError when the journal or a referenced SQL file is missing, the baseline hash does not match, or apply fails.
 */
export function applyNativeScopeMigrations(
  sqlite: Database.Database,
  scope: NativeMigrationScope,
  migrationsFolder = findMigrationsFolder(scope)
): void {
  let failure: string | undefined;
  let rollbackCode: string | undefined;
  try {
    if (hasSqliteTable(sqlite, 'schema_migrations')) {
      failure =
        'schema_migrations already exists; refuse native startup apply and handle the predecessor ledger offline.';
      throw new BootConfigError('migration_failed', failure);
    }
    assertSupportedNativeLedger(sqlite, scope, migrationsFolder);
    configureOwnedSqlite(sqlite);
    const config = { migrationsFolder };
    const journal = readJournal(migrationsFolder);
    const migrations = readMigrationFiles(config);
    // Use the same latest-row predicate as the native dialect, including sparse ledgers.
    const latest = hasSqliteTable(sqlite, NATIVE_LEDGER_TABLE)
      ? (sqlite
          .prepare(`SELECT created_at FROM ${NATIVE_LEDGER_TABLE} ORDER BY created_at DESC LIMIT 1`)
          .get() as { created_at: number | string } | undefined)
      : undefined;
    const statements = migrations.flatMap((migration, migrationIndex) =>
      !latest || Number(latest.created_at) < migration.folderMillis
        ? migration.sql.map((text, index) => ({
            text,
            tag: journal.entries[migrationIndex]?.tag,
            index: index + 1,
          }))
        : []
    );
    const dialect = new SQLiteSyncDialect();
    const session = new BetterSQLiteSession(sqlite, dialect, undefined);
    const run = session.run.bind(session);
    let statementIndex = 0;
    let started = false;
    // Capture before Drizzle's cleanup can replace the initiating exception. Its
    // native dialect still owns every statement, ledger write and transaction.
    session.run = (query) => {
      const compiled = dialect.sqlToQuery(query);
      const text = compiled.sql;
      const next = statements[statementIndex];
      const statement =
        started && compiled.params.length === 0 && next?.text === text ? next : undefined;
      if (statement) statementIndex += 1;
      try {
        const result = run(query);
        if (!started && text === 'BEGIN') started = true;
        return result;
      } catch (error) {
        if (failure === undefined) {
          const tag = statement?.tag;
          const migration =
            tag && /^[0-9]{4}_[a-z0-9_]{1,96}$/.test(tag) ? `${scope}_${tag}` : 'unavailable';
          failure = `sqlite_code=${migrationSqliteCode(error)}; migration=${migration}; statement_index=${statement?.index ?? 'unavailable'}`;
        } else if (text === 'ROLLBACK') {
          rollbackCode = migrationSqliteCode(error);
        }
        throw error;
      }
    };
    dialect.migrate(migrations, session, config);
  } catch (error) {
    if (scope.includes('/') && migrationSqliteCode(error) === 'SQLITE_FULL')
      throw new ServerOwnerAdmissionError('full');
    if (error instanceof BootConfigError && error.code === `migration_unsupported_${scope}`)
      throw error;
    const message = error instanceof Error ? error.message : '';
    if (
      (error instanceof BootConfigError && error.code === 'migration_missing') ||
      isMissingNativeSqlError(message)
    ) {
      throw new BootConfigError('migration_missing', `Missing ${scope} native Drizzle SQL.`, {
        cause: error,
      });
    }
    throw new BootConfigError(
      'migration_failed',
      `Failed to apply ${scope} native Drizzle migrations: ${failure ?? `sqlite_code=${migrationSqliteCode(error)}; migration=unavailable; statement_index=unavailable`}${rollbackCode ? `; rollback_code=${rollbackCode}` : ''}`,
      { cause: error }
    );
  }
}

/** Checks exact owner journal history and the schema produced by its applied statements. */
export function readServerOwnerJournal(
  sqlite: Database.Database,
  owner: SplitStorageOwner,
  openReference: () => Database.Database
): { readonly current: boolean; readonly rows: readonly { created_at: number; hash: string }[] } {
  const folder = findMigrationsFolder(SPLIT_STORAGE_JOURNALS[owner]);
  const journal = readJournal(folder);
  if (journal.entries[0]?.tag !== '0000_baseline')
    throw new BootConfigError('migration_failed', 'Owner journal has no baseline at index zero.');
  let expected: ReturnType<typeof readMigrationFiles>;
  try {
    expected = readMigrationFiles({ migrationsFolder: folder });
  } catch {
    throw new ServerOwnerAdmissionError('migration-failed');
  }
  if (hasSqliteTable(sqlite, 'schema_migrations') || !hasSqliteTable(sqlite, NATIVE_LEDGER_TABLE))
    throw new ServerOwnerAdmissionError('unsupported');
  const applied = readNativeLedgerRows(sqlite) as { created_at: number; hash: string }[];
  if (
    !applied.length ||
    applied.some(
      (row, i) => row.created_at !== expected[i]?.folderMillis || row.hash !== expected[i]?.hash
    )
  )
    throw new ServerOwnerAdmissionError('unsupported');
  assertNativeSchemaMatches(sqlite, expected.slice(0, applied.length), folder, openReference);
  return { current: applied.length === expected.length, rows: applied };
}

/** The ledger proves reported history. The shipped owner's DDL proves the current schema. */
function assertNativeSchemaMatches(
  sqlite: Database.Database,
  migrations: ReturnType<typeof readMigrationFiles>,
  migrationsFolder: string,
  openReference: () => Database.Database
): void {
  const reference = openReference();
  try {
    configureOwnedSqlite(reference);
    const dialect = new SQLiteSyncDialect();
    try {
      dialect.migrate(migrations, new BetterSQLiteSession(reference, dialect, undefined), {
        migrationsFolder,
      });
    } catch {
      throw new ServerOwnerAdmissionError('migration-failed');
    }
    const query = `SELECT type, name, tbl_name, sql FROM sqlite_master
      WHERE type IN ('table', 'index', 'trigger')
        AND name NOT GLOB 'sqlite_*' AND name <> ? ORDER BY type, name`;
    if (
      !isDeepStrictEqual(
        sqlite.prepare(query).all(NATIVE_LEDGER_TABLE),
        reference.prepare(query).all(NATIVE_LEDGER_TABLE)
      )
    )
      throw new ServerOwnerAdmissionError('unsupported');
  } finally {
    reference.close();
  }
}

/** Ordinary owners cannot serve until the exact shipped journal and schema are installed. */
export function assertCurrentServerOwnerSchema(
  sqlite: Database.Database,
  owner: SplitStorageOwner,
  openReference: () => Database.Database
): void {
  if (!readServerOwnerJournal(sqlite, owner, openReference).current)
    throw new ServerOwnerAdmissionError('recovery-required');
}

/** Installs an owner's journal in private provisioning storage before its file is published. */
export function applyServerOwnerJournal(
  sqlite: Database.Database,
  owner: SplitStorageOwner,
  openReference: () => Database.Database
): void {
  applyNativeScopeMigrations(sqlite, SPLIT_STORAGE_JOURNALS[owner]);
  assertCurrentServerOwnerSchema(sqlite, owner, openReference);
}

/**
 * Lists applied migration ids as `<scope>_<tag>` for journal entries whose `when`
 * exactly matches a native `__drizzle_migrations.created_at` row.
 *
 * This does not treat every journal entry at or below the maximum ledger timestamp as applied.
 *
 * @param sqlite Open SQLite connection.
 * @param scope Journal scope used as the id prefix.
 * @param migrationsFolder Optional explicit journal folder; product paths are discovered when omitted.
 * @returns Applied ids in stable order.
 */
export function listAppliedNativeMigrationIds(
  sqlite: Database.Database,
  scope: StorageMigrationScope,
  migrationsFolder = findMigrationsFolder(scope)
): string[] {
  const journal = readJournal(migrationsFolder);
  if (!hasSqliteTable(sqlite, NATIVE_LEDGER_TABLE)) {
    return [];
  }

  const appliedWhen = new Set(
    (
      sqlite.prepare(`SELECT created_at FROM ${NATIVE_LEDGER_TABLE}`).all() as Array<{
        created_at: number | string;
      }>
    ).map((row) => Number(row.created_at))
  );

  return journal.entries
    .filter((entry) => appliedWhen.has(entry.when))
    .map((entry) => `${scope}_${entry.tag}`)
    .sort();
}

/** One native Drizzle Kit journal entry. */
interface NativeJournalEntry {
  readonly tag: string;
  readonly when: number;
}

/** Reads one native journal or fails closed on missing or corrupt metadata. */
function readJournal(migrationsFolder: string): { entries: NativeJournalEntry[] } {
  const journalPath = join(migrationsFolder, 'meta', '_journal.json');
  if (!existsSync(journalPath)) {
    throw new BootConfigError(
      'migration_missing',
      `Missing native Drizzle journal ${journalPath}.`
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(journalPath, 'utf8'));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new BootConfigError(
      'migration_failed',
      `Corrupt native Drizzle journal ${journalPath}: ${message}`,
      { cause: error }
    );
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !('entries' in parsed)) {
    throw new BootConfigError(
      'migration_failed',
      `Corrupt native Drizzle journal ${journalPath}: missing entries.`
    );
  }

  const { entries } = parsed as { entries: unknown };
  if (!Array.isArray(entries)) {
    throw new BootConfigError(
      'migration_failed',
      `Corrupt native Drizzle journal ${journalPath}: missing entries.`
    );
  }

  return {
    entries: entries.map((entry, index) => {
      if (
        !entry ||
        typeof entry !== 'object' ||
        Array.isArray(entry) ||
        typeof (entry as { tag?: unknown }).tag !== 'string' ||
        typeof (entry as { when?: unknown }).when !== 'number'
      ) {
        throw new BootConfigError(
          'migration_failed',
          `Corrupt native Drizzle journal ${journalPath}: malformed entry ${index}.`
        );
      }
      return {
        tag: (entry as { tag: string }).tag,
        when: (entry as { when: number }).when,
      };
    }),
  };
}

/** Returns whether one SQLite table exists. */
function hasSqliteTable(sqlite: Database.Database, name: string): boolean {
  return Boolean(
    sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)
  );
}

/** Finds one scope's native journal folder from source, app, or built runtime paths. */
function findMigrationsFolder(scope: NativeMigrationScope): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(process.cwd(), 'apps', 'nanocore', 'drizzle', scope),
    join(process.cwd(), 'drizzle', scope),
    join(here, '..', '..', 'drizzle', scope),
    join(here, '..', 'drizzle', scope),
  ];
  const found = candidates.find((path) => existsSync(join(path, 'meta', '_journal.json')));

  if (!found) {
    throw new BootConfigError(
      'migration_missing',
      `Missing ${scope} native Drizzle journal under drizzle/${scope}.`
    );
  }

  return found;
}

/** Returns whether a native migrator error means a journal or SQL file is missing. */
function isMissingNativeSqlError(message: string): boolean {
  return (
    message.includes("Can't find meta/_journal.json file") ||
    /^No file .+ found in .+ folder$/.test(message)
  );
}

function syncPathFs(path: string): void {
  const fd = openSync(path, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function createStagingReadTx(sqlite: Database.Database): StorageReadTx {
  return {
    get: <TRow = unknown>(sql: string, ...params: unknown[]) =>
      sqlite.prepare(sql).get(...params) as TRow | undefined,
    all: <TRow = unknown>(sql: string, ...params: unknown[]) =>
      sqlite.prepare(sql).all(...params) as TRow[],
  };
}

function createStagingWriteTx(sqlite: Database.Database): StorageWriteTx {
  const read = createStagingReadTx(sqlite);
  return {
    ...read,
    run: (sql: string, ...params: unknown[]) => {
      const info = sqlite.prepare(sql).run(...params);
      return { changes: info.changes, lastInsertRowid: info.lastInsertRowid };
    },
  };
}

/**
 * Atomically creates, migrates, and seeds one unpublished Workspace database generation off-Main.
 *
 * The caller resolves and creates the canonical parent directory first (`ensureWorkspaceLayout` +
 * `workspaceGenerationPath`). The final generation file appears under its canonical name only
 * after schema migration, owner seeding, `wal_checkpoint(TRUNCATE)`, and fsync complete. If the
 * file already exists from a prior interrupted attempt before `W1`, it is verified read-only
 * instead of overwritten.
 */
export function stageNewWorkspaceGeneration(
  targetPath: string,
  seed: (tx: StorageWriteTx) => void,
  verifyExisting: (tx: StorageReadTx) => void
): { readonly dbPath: string; readonly reused: boolean } {
  if (!targetPath) {
    throw new Error('Workspace generation target path is required.');
  }

  if (existsSync(targetPath)) {
    if (statSync(targetPath).size === 0) {
      throw new Error('Existing staged Workspace database generation is empty.');
    }
    const existing = new Database(targetPath, { fileMustExist: true, readonly: true });
    try {
      const check = existing.pragma('quick_check', { simple: true });
      if (check !== 'ok') {
        throw new Error('Existing staged Workspace database generation failed integrity check.');
      }
      assertSupportedNativeLedger(existing, 'workspace');
      verifyExisting(createStagingReadTx(existing));
    } finally {
      existing.close();
    }
    return { dbPath: targetPath, reused: true };
  }

  const unfinished = `${targetPath}.creating`;
  for (const file of [unfinished, `${unfinished}-wal`, `${unfinished}-shm`]) {
    rmSync(file, { force: true });
  }
  const sqlite = new Database(unfinished);
  try {
    configureOwnedSqlite(sqlite);
    applyNativeScopeMigrations(sqlite, 'workspace');
    sqlite
      .transaction(() => {
        seed(createStagingWriteTx(sqlite));
      })
      .immediate();
    const checkpoint = sqlite.pragma('wal_checkpoint(TRUNCATE)') as Array<{
      readonly busy: number;
      readonly log: number;
      readonly checkpointed: number;
    }>;
    if (
      !Array.isArray(checkpoint) ||
      checkpoint.length !== 1 ||
      checkpoint[0]!.busy !== 0 ||
      checkpoint[0]!.log !== checkpoint[0]!.checkpointed
    ) {
      throw new Error('Staged Workspace generation failed truncating WAL checkpoint.');
    }
    if (sqlite.pragma('journal_mode = DELETE', { simple: true }) !== 'delete') {
      throw new Error('Staged Workspace generation requires clean DELETE journal closure.');
    }
  } catch (error) {
    try {
      sqlite.close();
    } catch {
      // Preserve original creation error.
    }
    for (const file of [
      unfinished,
      `${unfinished}-wal`,
      `${unfinished}-shm`,
      `${unfinished}-journal`,
    ]) {
      rmSync(file, { force: true });
    }
    throw error;
  }
  sqlite.close();
  for (const sidecar of [`${unfinished}-wal`, `${unfinished}-shm`, `${unfinished}-journal`]) {
    if (existsSync(sidecar)) {
      throw new Error(`Staged Workspace generation left unclean SQLite sidecar: ${sidecar}`);
    }
  }
  syncPathFs(unfinished);
  renameSync(unfinished, targetPath);
  syncPathFs(dirname(targetPath));
  return { dbPath: targetPath, reused: false };
}

/** Verifies an unpublished staged Workspace generation read-only without creating any file. */
export function verifyExistingWorkspaceGeneration(
  targetPath: string,
  verifyExisting: (tx: StorageReadTx) => void
): boolean {
  if (!targetPath || !existsSync(targetPath)) return false;
  try {
    if (statSync(targetPath).size === 0) return false;
    const existing = new Database(targetPath, { fileMustExist: true, readonly: true });
    try {
      const check = existing.pragma('quick_check', { simple: true });
      if (check !== 'ok') return false;
      assertSupportedNativeLedger(existing, 'workspace');
      verifyExisting(createStagingReadTx(existing));
      return true;
    } finally {
      existing.close();
    }
  } catch {
    return false;
  }
}

/** Idempotently unlinks an unpublished staged Workspace generation after W3/W2 abort. */
export function removeUnpublishedWorkspaceGeneration(targetPath: string): void {
  for (const file of [
    targetPath,
    `${targetPath}-wal`,
    `${targetPath}-shm`,
    `${targetPath}-journal`,
    `${targetPath}.creating`,
    `${targetPath}.creating-wal`,
    `${targetPath}.creating-shm`,
    `${targetPath}.creating-journal`,
  ]) {
    rmSync(file, { force: true });
  }
}

/** Relative path of the portable Workspace SQLite image inside a Workspace backup bundle. */
export const PORTABLE_WORKSPACE_DB_RELATIVE_PATH = 'db/workspace.sqlite';

/** Basename of a live Light App SQLite file under `light-apps/<appId>/`. */
export const LIGHT_APP_DB_BASENAME = 'data.sqlite';

/**
 * Checks whether `relPath` is a proven SQLite sidecar (`-wal`, `-shm`, `-journal`, `.creating`, or
 * `.creating-*`) belonging to one of the known database files in `knownDbPaths` (review2-n1-40603bb73 A4).
 *
 * Ordinary user files whose names happen to end in `-journal`, `-wal`, `-shm`, or `.creating` with
 * no matching known database file always return `false`.
 */
export function isProvenSqliteSidecarPath(
  relPath: string,
  knownDbPaths: ReadonlySet<string>
): boolean {
  if (knownDbPaths.size === 0) return false;
  for (const suffix of [
    '-wal',
    '-shm',
    '-journal',
    '.creating',
    '.creating-wal',
    '.creating-shm',
    '.creating-journal',
  ]) {
    if (relPath.endsWith(suffix)) {
      const base = relPath.slice(0, -suffix.length);
      if (knownDbPaths.has(base)) return true;
    }
  }
  return false;
}

/** Checks whether a path ends with the SQLite database extension. */
export function isSqliteDatabasePath(relPath: string): boolean {
  return relPath.endsWith('.sqlite');
}

/** Current live membership row carried forward into a restored Workspace generation (A-POL-35). */
export interface RestoredWorkspaceMemberSeed {
  readonly workspace_id: string;
  readonly user_id: string;
  readonly status: 'active' | 'removed';
  readonly invitation_id: string | null;
  readonly joined_at: string;
  readonly removed_at: string | null;
  readonly revision: number;
  readonly created_at: string;
  readonly updated_at: string;
}

/** Current live invitation row carried forward into a restored Workspace generation (A-POL-26/35). */
export interface RestoredWorkspaceInvitationSeed {
  readonly invitation_id: string;
  readonly workspace_id: string;
  readonly invitee_user_id: string | null;
  readonly inviter_user_id: string;
  readonly code_digest: string | null;
  readonly status: 'pending' | 'accepted' | 'declined' | 'revoked';
  readonly expires_at: string;
  readonly accepted_at: string | null;
  readonly declined_at: string | null;
  readonly revoked_at: string | null;
  readonly revision: number;
  readonly created_at: string;
  readonly updated_at: string;
}

/**
 * Captures one SQLite database into a standalone DELETE-journal portable file using `VACUUM INTO`.
 * Runs off-Main inside the storage worker while the source database handle is held/checkpointed.
 */
export function snapshotSqliteToPortableCopy(
  sourcePath: string,
  destinationPath: string,
  options?: { readonly scrubVault?: boolean | undefined }
): void {
  mkdirSync(dirname(destinationPath), { recursive: true });
  rmSync(destinationPath, { force: true });
  const source = new Database(sourcePath, { fileMustExist: true, readonly: true });
  try {
    source.prepare('VACUUM INTO ?').run(destinationPath);
  } finally {
    source.close();
  }
  chmodSync(destinationPath, 0o600);
  if (options?.scrubVault) {
    const dest = new Database(destinationPath, { fileMustExist: true });
    try {
      dest.pragma('secure_delete = ON');
      dest
        .transaction(() => {
          makeVaultHistoryInert(dest);
        })
        .immediate();
      dest.exec('VACUUM');
      if (dest.pragma('journal_mode = DELETE', { simple: true }) !== 'delete') {
        throw new Error('Portable SQLite copy requires DELETE journal mode.');
      }
      if (dest.pragma('integrity_check', { simple: true }) !== 'ok') {
        throw new Error('Portable SQLite copy failed integrity check.');
      }
    } finally {
      dest.close();
    }
  } else {
    const dest = new Database(destinationPath, { fileMustExist: true });
    try {
      if (dest.pragma('journal_mode = DELETE', { simple: true }) !== 'delete') {
        throw new Error('Portable SQLite copy requires DELETE journal mode.');
      }
      if (dest.pragma('integrity_check', { simple: true }) !== 'ok') {
        throw new Error('Portable SQLite copy failed integrity check.');
      }
    } finally {
      dest.close();
    }
  }
  for (const sidecar of [`${destinationPath}-wal`, `${destinationPath}-shm`]) {
    rmSync(sidecar, { force: true });
  }
  syncPathFs(destinationPath);
  syncPathFs(dirname(destinationPath));
}

/** Verifies one portable SQLite file read-only without mutating or leaving WAL sidecars. */
export function verifyPortableSqliteIntegrity(
  sqlitePath: string,
  expectedScope?: 'workspace' | 'app'
): void {
  if (!existsSync(sqlitePath) || statSync(sqlitePath).size === 0) {
    throw new Error('Portable SQLite file is missing or empty.');
  }
  const db = new Database(sqlitePath, { fileMustExist: true, readonly: true });
  try {
    if (db.pragma('integrity_check', { simple: true }) !== 'ok') {
      throw new Error('Portable SQLite file failed integrity check.');
    }
    if (expectedScope) {
      assertSupportedNativeLedger(db, expectedScope);
    }
  } finally {
    db.close();
  }
}

/**
 * Stages a brand-new unpublished Workspace generation from a verified portable backup DB:
 * applies live invitation revocation and membership reconciliation (A-POL-26/35), pauses active
 * recurring schedules (A-STO-22), and interrupts captured non-terminal Turns (A-STO-32) off-Main
 * before publishing the generation file.
 */
export function stageRestoredWorkspaceGeneration(input: {
  readonly sourcePortablePath: string;
  readonly targetGenPath: string;
  readonly workspaceId: string;
  readonly currentMembers: readonly RestoredWorkspaceMemberSeed[];
  readonly currentInvitations: readonly RestoredWorkspaceInvitationSeed[];
  readonly pauseAutomations: boolean;
  readonly preCopiedUnfinished?: boolean | undefined;
  readonly afterStage?: ((tx: StorageWriteTx, nowIso: string) => readonly string[]) | undefined;
}): { readonly interruptedTurnIds: readonly string[] } {
  mkdirSync(dirname(input.targetGenPath), { recursive: true });
  const unfinished = `${input.targetGenPath}.creating`;
  // Exclusive destination: never overwrite an existing generation file or leftover staging artifact (gaps-ws-restore-1222.md).
  const forbiddenPaths = [
    input.targetGenPath,
    `${input.targetGenPath}-wal`,
    `${input.targetGenPath}-shm`,
    `${input.targetGenPath}-journal`,
    ...(input.preCopiedUnfinished ? [] : [unfinished]),
    `${unfinished}-wal`,
    `${unfinished}-shm`,
    `${unfinished}-journal`,
  ];
  for (const existing of forbiddenPaths) {
    if (existsSync(existing)) {
      throw new Error(`Staged restore destination collision: ${existing}`);
    }
  }
  if (input.preCopiedUnfinished) {
    const preStat = lstatSync(unfinished, { throwIfNoEntry: false });
    if (!preStat || !preStat.isFile() || preStat.isSymbolicLink() || preStat.size === 0) {
      throw new Error(`Pre-copied staged Workspace database is missing or invalid: ${unfinished}`);
    }
    chmodSync(unfinished, 0o600);
  } else {
    copyFileSync(input.sourcePortablePath, unfinished);
    chmodSync(unfinished, 0o600);
  }
  const sqlite = new Database(unfinished, { fileMustExist: true });
  let interruptedTurnIds: readonly string[] = [];
  const nowIso = new Date().toISOString();
  try {
    configureOwnedSqlite(sqlite);
    assertSupportedNativeLedger(sqlite, 'workspace');
    sqlite
      .transaction(() => {
        // Carry current live invitation revocations and decisions forward (A-POL-26/35).
        const currentInvById = new Map(
          input.currentInvitations.map((inv) => [inv.invitation_id, inv])
        );
        const existingInvs = sqlite
          .prepare(
            `SELECT invitation_id, status, revision
             FROM workspace_invitations
             WHERE workspace_id = ?`
          )
          .all(input.workspaceId) as Array<{
          readonly invitation_id: string;
          readonly status: string;
          readonly revision: number;
        }>;
        const revokeMissingInv = sqlite.prepare(
          `UPDATE workspace_invitations
           SET status = 'revoked', revoked_at = ?, revision = revision + 1, updated_at = ?
           WHERE workspace_id = ? AND invitation_id = ? AND status = 'pending'`
        );
        const reconcileExistingInv = sqlite.prepare(
          `UPDATE workspace_invitations
           SET invitee_user_id = ?,
               status = ?,
               expires_at = ?,
               accepted_at = ?,
               declined_at = ?,
               revoked_at = ?,
               revision = ?,
               updated_at = ?
           WHERE workspace_id = ? AND invitation_id = ?`
        );
        for (const existing of existingInvs) {
          const current = currentInvById.get(existing.invitation_id);
          if (!current) {
            if (existing.status === 'pending') {
              revokeMissingInv.run(nowIso, nowIso, input.workspaceId, existing.invitation_id);
            }
            continue;
          }
          if (current.status !== existing.status || current.revision > existing.revision) {
            reconcileExistingInv.run(
              current.invitee_user_id,
              current.status,
              current.expires_at,
              current.accepted_at,
              current.declined_at,
              current.revoked_at,
              Math.max(current.revision, existing.revision),
              current.updated_at,
              input.workspaceId,
              existing.invitation_id
            );
          }
        }
        const insertMissingInv = sqlite.prepare(
          `INSERT OR IGNORE INTO workspace_invitations (
             invitation_id, workspace_id, invitee_user_id, inviter_user_id, code_digest,
             status, expires_at, accepted_at, declined_at, revoked_at, revision, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        );
        for (const current of input.currentInvitations) {
          if (current.status === 'pending') continue;
          insertMissingInv.run(
            current.invitation_id,
            current.workspace_id,
            current.invitee_user_id,
            current.inviter_user_id,
            current.code_digest,
            current.status,
            current.expires_at,
            current.accepted_at,
            current.declined_at,
            current.revoked_at,
            current.revision,
            current.created_at,
            current.updated_at
          );
        }

        // Carry current live membership forward without deleting tombstones (A-POL-35, workspace_member_tombstone_delete_guard).
        const currentByUser = new Map(
          input.currentMembers.map((member) => [member.user_id, member])
        );
        const existingRows = sqlite
          .prepare('SELECT user_id, status FROM workspace_members WHERE workspace_id = ?')
          .all(input.workspaceId) as Array<{ readonly user_id: string; readonly status: string }>;
        const markRemoved = sqlite.prepare(
          `UPDATE workspace_members
           SET status = 'removed', removed_at = ?, revision = revision + 1, updated_at = ?
           WHERE workspace_id = ? AND user_id = ?`
        );
        for (const existing of existingRows) {
          if (!currentByUser.has(existing.user_id) && existing.status === 'active') {
            markRemoved.run(nowIso, nowIso, input.workspaceId, existing.user_id);
          }
        }
        const hasInvitation = sqlite.prepare(
          'SELECT 1 FROM workspace_invitations WHERE invitation_id = ? LIMIT 1'
        );
        const upsertMember = sqlite.prepare(
          `INSERT INTO workspace_members (
             workspace_id, user_id, status, invitation_id, joined_at, removed_at, revision, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(workspace_id, user_id) DO UPDATE SET
             status = excluded.status,
             invitation_id = COALESCE(excluded.invitation_id, workspace_members.invitation_id),
             joined_at = excluded.joined_at,
             removed_at = excluded.removed_at,
             revision = CASE
               WHEN excluded.revision > workspace_members.revision THEN excluded.revision
               ELSE workspace_members.revision
             END,
             updated_at = excluded.updated_at`
        );
        for (const member of input.currentMembers) {
          const safeInvitationId =
            member.invitation_id && hasInvitation.get(member.invitation_id)
              ? member.invitation_id
              : null;
          upsertMember.run(
            member.workspace_id,
            member.user_id,
            member.status,
            safeInvitationId,
            member.joined_at,
            member.removed_at,
            member.revision,
            member.created_at,
            member.updated_at
          );
        }
        // Restored schedules require explicit human re-enablement before running again; clear EVERY
        // enable authorization (including on already-paused rows) per design-ws-restore-1222.md (A-STO-22, A-POL-35).
        if (input.pauseAutomations) {
          sqlite
            .prepare(
              `UPDATE recurring_schedules
               SET status = CASE WHEN status = 'active' THEN 'paused' ELSE status END,
                   revision = revision + 1,
                   next_scheduled_at = NULL,
                   record_json = json_set(
                     record_json,
                     '$.authorization', NULL,
                     '$.status', CASE WHEN status = 'active' THEN 'paused' ELSE status END,
                     '$.revision', revision + 1,
                     '$.nextScheduledAt', NULL
                   )
               WHERE status = 'active' OR json_extract(record_json, '$.authorization') IS NOT NULL`
            )
            .run();
        }
      })
      .immediate();
    if (input.afterStage) {
      const store = controlStoreFor(sqlite);
      interruptedTurnIds = store.write((tx) => input.afterStage!(tx, nowIso));
    }
    const checkpoint = sqlite.pragma('wal_checkpoint(TRUNCATE)') as Array<{
      readonly busy: number;
      readonly log: number;
      readonly checkpointed: number;
    }>;
    if (
      !Array.isArray(checkpoint) ||
      checkpoint.length !== 1 ||
      checkpoint[0]!.busy !== 0 ||
      checkpoint[0]!.log !== checkpoint[0]!.checkpointed
    ) {
      throw new Error('Staged restored Workspace generation failed truncating WAL checkpoint.');
    }
    if (sqlite.pragma('journal_mode = DELETE', { simple: true }) !== 'delete') {
      throw new Error(
        'Staged restored Workspace generation requires clean DELETE journal closure.'
      );
    }
    if (sqlite.pragma('integrity_check', { simple: true }) !== 'ok') {
      throw new Error('Staged restored Workspace generation failed integrity check.');
    }
  } catch (error) {
    try {
      sqlite.close();
    } catch {
      // Preserve original staging error.
    }
    for (const file of [
      unfinished,
      `${unfinished}-wal`,
      `${unfinished}-shm`,
      `${unfinished}-journal`,
    ]) {
      rmSync(file, { force: true });
    }
    throw error;
  }
  sqlite.close();
  for (const sidecar of [`${unfinished}-wal`, `${unfinished}-shm`, `${unfinished}-journal`]) {
    if (existsSync(sidecar)) {
      throw new Error(`Staged restored Workspace generation left unclean sidecar: ${sidecar}`);
    }
  }
  syncPathFs(unfinished);
  renameSync(unfinished, input.targetGenPath);
  syncPathFs(dirname(input.targetGenPath));
  verifyPortableSqliteIntegrity(input.targetGenPath, 'workspace');
  return { interruptedTurnIds };
}

/**
 * Reads `app_metadata.schema_digest` for each captured Light App database inside a short-lived
 * read-only child process so serving `backup.create` and `backup.verify` run zero SQLite statements
 * on the NanoCore Main loop (A-STO-10).
 */
export async function inspectLightAppSchemaDigestsOffMain(
  root: string,
  appPaths: readonly string[]
): Promise<Array<{ readonly appPath: string; readonly schemaDigest: string | null }>> {
  if (appPaths.length === 0) return [];
  const payload = JSON.stringify({
    nativeModule: createRequire(import.meta.url).resolve('better-sqlite3'),
    entries: appPaths.map((appPath) => ({
      appPath,
      dbPath: join(root, appPath, LIGHT_APP_DB_BASENAME),
    })),
  });
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks: Buffer[] = [];
    const child = spawn(
      process.execPath,
      [
        '--input-type=commonjs',
        '-e',
        `const { readFileSync } = require('node:fs');
const { nativeModule, entries } = JSON.parse(readFileSync(0, 'utf8'));
const Database = require(nativeModule);
const results = [];
for (const { appPath, dbPath } of entries) {
  const sqlite = new Database(dbPath, { fileMustExist: true, readonly: true });
  try {
    sqlite.pragma('query_only = ON');
    const row = sqlite.prepare('SELECT schema_digest AS schemaDigest FROM app_metadata LIMIT 1').get();
    results.push({ appPath, schemaDigest: row && typeof row.schemaDigest === 'string' ? row.schemaDigest : null });
  } finally {
    sqlite.close();
  }
}
process.stdout.write(JSON.stringify(results));`,
      ],
      {
        env: { LANG: 'C', LC_ALL: 'C', TZ: 'UTC' },
        stdio: ['pipe', 'pipe', 'ignore'],
      }
    );
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.once('error', () => rejectPromise(new Error('Light App definition inspection failed.')));
    child.once('close', (code, signal) => {
      if (signal || code !== 0) {
        rejectPromise(new Error('Light App definition inspection failed.'));
        return;
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Array<{
          readonly appPath: string;
          readonly schemaDigest: string | null;
        }>;
        resolvePromise(parsed);
      } catch {
        rejectPromise(new Error('Light App definition inspection returned invalid JSON.'));
      }
    });
    child.stdin.end(payload);
  });
}

/**
 * Runs one strictly read-only (`query_only = ON`) inspection against a closed SQLite file inside
 * the single-threaded storage worker and closes the handle immediately in `finally`.
 */
export function withReadOnlySqliteInWorker<T>(
  sqlitePath: string,
  fn: (sqlite: Database.Database) => T
): T {
  if (!existsSync(sqlitePath) || statSync(sqlitePath).size === 0) {
    throw new Error('SQLite file is missing or empty.');
  }
  const sqlite = new Database(sqlitePath, { fileMustExist: true, readonly: true, timeout: 5 });
  try {
    sqlite.pragma('query_only = ON');
    return fn(sqlite);
  } finally {
    sqlite.close();
  }
}

/**
 * Runs one strictly read-only (`StorageReadTx`) query callback against a closed SQLite file inside
 * the single-threaded storage worker and closes the handle immediately in `finally`.
 */
export function withReadOnlyTxInWorker<T>(sqlitePath: string, fn: (tx: StorageReadTx) => T): T {
  return withReadOnlySqliteInWorker(sqlitePath, (sqlite) => fn(createStagingReadTx(sqlite)));
}

/**
 * Reads all active legal-hold record IDs (`evidence_bundles` + `workspace_quarantine_records`)
 * from a specific Workspace generation DB strictly read-only inside the storage worker (RG-A3).
 */
export function readWorkspaceLegalHoldIdsInGenerationReadOnly(
  generationDbPath: string,
  workspaceId: string
): string[] {
  return withReadOnlySqliteInWorker(generationDbPath, (sqlite) => {
    const evidenceIds = (
      sqlite
        .prepare(
          `SELECT evidence_bundle_id
           FROM evidence_bundles
           WHERE workspace_id = ? AND retention_class = 'legal-hold'
           ORDER BY evidence_bundle_id`
        )
        .all(workspaceId) as Array<{ readonly evidence_bundle_id: string }>
    ).map((row) => row.evidence_bundle_id);
    const hasQuarantine =
      sqlite
        .prepare(
          `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'workspace_quarantine_records'`
        )
        .get() !== undefined;
    const quarantineIds: string[] = [];
    if (hasQuarantine) {
      const qRows = sqlite
        .prepare(
          `SELECT quarantine_record_id AS id, payload_json AS payloadJson
           FROM workspace_quarantine_records
           WHERE workspace_id = ?
           ORDER BY quarantine_record_id`
        )
        .all(workspaceId) as Array<{ readonly id: string; readonly payloadJson: string }>;
      for (const row of qRows) {
        const parsed = JSON.parse(row.payloadJson) as { readonly retentionClass?: unknown };
        if (parsed.retentionClass === 'legal-hold') {
          quarantineIds.push(row.id);
        }
      }
    }
    return [...new Set([...evidenceIds, ...quarantineIds])].sort();
  });
}

/**
 * Reads one User's authoritative membership status from a specific selected Workspace generation
 * strictly read-only (`query_only = ON`). Used inside single-threaded storage-worker Core
 * ownership-transfer operations so A-IDN-22 cannot be bypassed by direct registered calls.
 */
export function readWorkspaceMemberStatusInGenerationReadOnly(
  generationDbPath: string,
  workspaceId: string,
  userId: string
): { readonly status: 'active' | 'removed'; readonly revision: number } | null {
  if (!existsSync(generationDbPath) || statSync(generationDbPath).size === 0) return null;
  const sqlite = new Database(generationDbPath, {
    fileMustExist: true,
    readonly: true,
    timeout: 5,
  });
  try {
    sqlite.pragma('query_only = ON');
    const row = sqlite
      .prepare(
        `SELECT status, revision
         FROM workspace_members
         WHERE workspace_id = ? AND user_id = ?`
      )
      .get(workspaceId, userId) as
      | { readonly status: 'active' | 'removed'; readonly revision: number }
      | undefined;
    return row ?? null;
  } finally {
    sqlite.close();
  }
}

/**
 * Shared local reference closure verifier for both server Workspace backup bundles and placed
 * restored Workspace roots (review2-n1-93062c5e2 A1, review2-n1-b3b95754f A3, A-STO-30/57):
 * every installed Light App (`light-apps/<appId>/` and `generative_presentations`) MUST include
 * its verified `data.sqlite` with matching `(workspace_id, app_id)` identity and intact
 * `snapshots/` pairs; every retained Catalog Skill/Plugin version MUST include its verified
 * snapshot tree matching digest and inventory; every committed Artifact version head, Knowledge
 * Notebook head, and file-backed content body MUST be present in `filePathSet`.
 */
export function verifyWorkspaceTreeLocalReferenceClosureSync(input: {
  readonly treeDir: string;
  readonly workspaceDbPath: string;
  readonly workspaceId: string;
  readonly filePathSet: ReadonlySet<string>;
}): void {
  const {
    treeDir: bundleDir,
    workspaceDbPath: wsDbPath,
    workspaceId,
    filePathSet: inventoryPathSet,
  } = input;
  const requiredLightAppIds = new Set<string>();

  // 1. Every entry under bundleDir/light-apps/ represents an installed Light App directory whose
  //    live database (and any recovery snapshot pair) must be present in the backup.
  const lightAppsDir = join(bundleDir, 'light-apps');
  const lightAppsStat = lstatSync(lightAppsDir, { throwIfNoEntry: false });
  if (lightAppsStat) {
    if (!lightAppsStat.isDirectory() || lightAppsStat.isSymbolicLink()) {
      throw new Error('Workspace backup light-apps entry is not a directory.');
    }
    for (const entry of readdirSync(lightAppsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) {
        throw new Error(`Workspace backup light-apps contains invalid entry: ${entry.name}`);
      }
      requiredLightAppIds.add(entry.name);
    }
  }

  // 2. If catalog/catalog.json is present, verify every retained Skill/Plugin snapshot tree.
  if (inventoryPathSet.has('catalog/catalog.json')) {
    const catalogPath = join(bundleDir, 'catalog', 'catalog.json');
    const catalog = parseResourceCatalogDocument(JSON.parse(readCanonicalTextFile(catalogPath)));
    for (const version of catalog.skills.versions) {
      if (version.contentState !== 'retained') continue;
      const digestHex = version.digest.startsWith('sha256:')
        ? version.digest.slice('sha256:'.length)
        : version.digest;
      const snapshotRelPrefix = `catalog/skill-snapshots/${version.entryId}/${digestHex}`;
      const snapshotDir = join(bundleDir, 'catalog', 'skill-snapshots', version.entryId, digestHex);
      const snapshotStat = lstatSync(snapshotDir, { throwIfNoEntry: false });
      if (!snapshotStat || !snapshotStat.isDirectory() || snapshotStat.isSymbolicLink()) {
        throw new Error(
          `Workspace backup omits retained Skill snapshot: ${version.entryId}/${version.digest}`
        );
      }
      assertCanonicalDirectory(snapshotDir);
      const tree = digestOpenKitTree(snapshotDir);
      if (tree.digest !== version.digest) {
        throw new Error(
          `Workspace backup Skill snapshot digest mismatch: ${version.entryId}/${version.digest}`
        );
      }
      for (const item of version.inventory) {
        if (item.kind === 'file') {
          const itemRel = `${snapshotRelPrefix}/${item.path}`;
          if (!inventoryPathSet.has(itemRel)) {
            throw new Error(`Workspace backup inventory omits Skill file: ${itemRel}`);
          }
        }
      }
    }
    for (const version of catalog.plugins.versions) {
      if (version.contentState !== 'retained' || !version.packageRootDigest) continue;
      const digestHex = version.packageRootDigest.startsWith('sha256:')
        ? version.packageRootDigest.slice('sha256:'.length)
        : version.packageRootDigest;
      const snapshotDir = join(
        bundleDir,
        'catalog',
        'plugin-snapshots',
        version.entryId,
        digestHex
      );
      const snapshotStat = lstatSync(snapshotDir, { throwIfNoEntry: false });
      if (!snapshotStat || !snapshotStat.isDirectory() || snapshotStat.isSymbolicLink()) {
        throw new Error(
          `Workspace backup omits retained Plugin snapshot: ${version.entryId}/${version.packageRootDigest}`
        );
      }
      assertCanonicalDirectory(snapshotDir);
      const tree = digestOpenKitTree(snapshotDir, { maxBytes: 64 * 1024 * 1024, maxEntries: 4096 });
      if (tree.digest !== version.packageRootDigest) {
        throw new Error(
          `Workspace backup Plugin snapshot digest mismatch: ${version.entryId}/${version.packageRootDigest}`
        );
      }
    }
  }

  // 3. Inspect the selected Workspace DB read-only for every local owner reference closure.
  withReadOnlySqliteInWorker(wsDbPath, (sqlite) => {
    const wsRow = sqlite
      .prepare('SELECT id FROM control_workspaces WHERE id = ?')
      .get(workspaceId) as { readonly id: string } | undefined;
    if (!wsRow) {
      throw new Error('Workspace backup database does not belong to the declared Workspace.');
    }

    // 3a. Presentations referencing Light Apps.
    const presentations = sqlite
      .prepare('SELECT source_json FROM generative_presentations WHERE workspace_id = ?')
      .all(workspaceId) as Array<{ readonly source_json: string }>;
    for (const row of presentations) {
      const parsed = JSON.parse(row.source_json) as { readonly appId?: unknown };
      if (typeof parsed.appId === 'string' && parsed.appId.length > 0) {
        requiredLightAppIds.add(parsed.appId);
      }
    }

    // 3b. Committed Artifact version heads -> payload + version-record.json.
    const artifactHeads = sqlite
      .prepare('SELECT artifact_id, accepted_version_id FROM artifact_version_heads')
      .all() as Array<{ readonly artifact_id: string; readonly accepted_version_id: number }>;
    for (const head of artifactHeads) {
      const payloadRel = `artifacts/${head.artifact_id}/versions/${head.accepted_version_id}/payload`;
      const recordRel = `artifacts/${head.artifact_id}/versions/${head.accepted_version_id}/version-record.json`;
      if (!inventoryPathSet.has(payloadRel) || !inventoryPathSet.has(recordRel)) {
        throw new Error(
          `Workspace backup omits committed Artifact version files: ${head.artifact_id} v${head.accepted_version_id}`
        );
      }
    }

    // 3c. Knowledge Notebook heads -> notebook.git/HEAD + schema content file.
    const knowledgeHeads = sqlite
      .prepare(
        'SELECT knowledge_base_id, record_json FROM knowledge_notebook_heads WHERE workspace_id = ?'
      )
      .all(workspaceId) as Array<{
      readonly knowledge_base_id: string;
      readonly record_json: string;
    }>;
    for (const row of knowledgeHeads) {
      if (!inventoryPathSet.has('knowledge/notebook.git/HEAD')) {
        throw new Error(
          `Workspace backup omits Knowledge Notebook repository for ${row.knowledge_base_id}.`
        );
      }
      const parsed = JSON.parse(row.record_json) as {
        readonly schemaContent?: {
          readonly reference?: { readonly locator?: { readonly path?: unknown } };
        };
      };
      const schemaRel = parsed.schemaContent?.reference?.locator?.path;
      if (typeof schemaRel !== 'string' || schemaRel.length === 0) {
        throw new Error(
          `Workspace backup Knowledge head ${row.knowledge_base_id} has invalid schema locator.`
        );
      }
      const fullSchemaRel = `knowledge/content/${schemaRel}`;
      if (!inventoryPathSet.has(fullSchemaRel)) {
        throw new Error(`Workspace backup omits Knowledge schema content: ${fullSchemaRel}`);
      }
    }

    // 3d. File-backed content bodies in control_product_entries and control_work_observations.
    const checkContentBodyRef = (rawJson: string): void => {
      const parsed = JSON.parse(rawJson) as {
        readonly reference?: {
          readonly representation?: unknown;
          readonly availability?: unknown;
          readonly locator?: {
            readonly mount?: unknown;
            readonly path?: unknown;
            readonly ownerScope?: { readonly kind?: unknown; readonly workspaceId?: unknown };
          };
        };
        readonly body?: {
          readonly reference?: {
            readonly representation?: unknown;
            readonly availability?: unknown;
            readonly locator?: {
              readonly mount?: unknown;
              readonly path?: unknown;
              readonly ownerScope?: { readonly kind?: unknown; readonly workspaceId?: unknown };
            };
          };
        };
      };
      const ref = parsed.reference ?? parsed.body?.reference;
      if (
        ref &&
        ref.representation === undefined &&
        ref.availability === 'available' &&
        ref.locator?.mount === 'backend-evidence' &&
        ref.locator.ownerScope?.kind === 'workspace' &&
        ref.locator.ownerScope.workspaceId === workspaceId &&
        typeof ref.locator.path === 'string' &&
        ref.locator.path.length > 0
      ) {
        const expectedRel = `evidence/backend/${ref.locator.path}`;
        if (!inventoryPathSet.has(expectedRel)) {
          throw new Error(`Workspace backup omits file-backed work content: ${expectedRel}`);
        }
      }
    };
    const productEntries = sqlite
      .prepare('SELECT content_json FROM control_product_entries')
      .all() as Array<{ readonly content_json: string }>;
    for (const row of productEntries) {
      checkContentBodyRef(row.content_json);
    }
    const observations = sqlite
      .prepare('SELECT record_json FROM control_work_observations')
      .all() as Array<{ readonly record_json: string }>;
    for (const row of observations) {
      checkContentBodyRef(row.record_json);
    }
  });

  // 4. Verify every collected Light App has its live database in inventory, matching app_metadata
  //    identity, and intact snapshot metadata/database pairs.
  for (const appId of requiredLightAppIds) {
    const appDbRel = `light-apps/${appId}/${LIGHT_APP_DB_BASENAME}`;
    if (!inventoryPathSet.has(appDbRel)) {
      throw new Error(`Workspace backup omits required Light App database: ${appDbRel}`);
    }
    const appDbPath = join(bundleDir, 'light-apps', appId, LIGHT_APP_DB_BASENAME);
    withReadOnlySqliteInWorker(appDbPath, (appSqlite) => {
      const meta = appSqlite
        .prepare('SELECT workspace_id, app_id FROM app_metadata LIMIT 1')
        .get() as { readonly workspace_id: string; readonly app_id: string } | undefined;
      if (!meta || meta.workspace_id !== workspaceId || meta.app_id !== appId) {
        throw new Error(`Workspace backup Light App database identity mismatch: ${appId}`);
      }
    });
    const snapshotsDir = join(bundleDir, 'light-apps', appId, 'snapshots');
    const snapshotsStat = lstatSync(snapshotsDir, { throwIfNoEntry: false });
    if (snapshotsStat && snapshotsStat.isDirectory() && !snapshotsStat.isSymbolicLink()) {
      for (const snapEntry of readdirSync(snapshotsDir, { withFileTypes: true })) {
        if (!snapEntry.isFile() || snapEntry.isSymbolicLink()) continue;
        if (/^[a-f0-9-]{36}\.json$/.test(snapEntry.name)) {
          const snapMeta = JSON.parse(
            readCanonicalTextFile(join(snapshotsDir, snapEntry.name))
          ) as { readonly snapshotId?: unknown; readonly digest?: unknown };
          if (
            typeof snapMeta.snapshotId !== 'string' ||
            `${snapMeta.snapshotId}.json` !== snapEntry.name ||
            typeof snapMeta.digest !== 'string'
          ) {
            throw new Error(
              `Workspace backup Light App snapshot metadata is invalid: ${appId}/${snapEntry.name}`
            );
          }
          const snapDbRel = `light-apps/${appId}/snapshots/${snapMeta.snapshotId}.sqlite`;
          if (!inventoryPathSet.has(snapDbRel)) {
            throw new Error(`Workspace backup omits Light App snapshot database: ${snapDbRel}`);
          }
          const measured = measureCanonicalFile(
            join(snapshotsDir, `${snapMeta.snapshotId}.sqlite`)
          );
          if (measured.contentDigest !== snapMeta.digest) {
            throw new Error(`Workspace backup Light App snapshot digest mismatch: ${snapDbRel}`);
          }
        } else if (/^[a-f0-9-]{36}\.sqlite$/.test(snapEntry.name)) {
          const snapMetaRel = `light-apps/${appId}/snapshots/${snapEntry.name.slice(0, -'.sqlite'.length)}.json`;
          if (!inventoryPathSet.has(snapMetaRel)) {
            throw new Error(`Workspace backup omits Light App snapshot metadata: ${snapMetaRel}`);
          }
        }
      }
    }
  }
}

/** Verifies complete local reference closure of one sealed or staged server Workspace backup bundle. */
export function verifyWorkspaceBackupLocalReferenceClosureSync(input: {
  readonly bundleDir: string;
  readonly workspaceId: string;
  readonly inventoryPathSet: ReadonlySet<string>;
}): void {
  verifyWorkspaceTreeLocalReferenceClosureSync({
    treeDir: input.bundleDir,
    workspaceDbPath: join(input.bundleDir, ...PORTABLE_WORKSPACE_DB_RELATIVE_PATH.split('/')),
    workspaceId: input.workspaceId,
    filePathSet: input.inventoryPathSet,
  });
}

/** Extracts only a bounded SQLite code, never native SQL, parameters or error text. */
function migrationSqliteCode(error: unknown): string {
  for (let depth = 0; depth < 4 && error && typeof error === 'object'; depth += 1) {
    const { code, cause } = error as { code?: unknown; cause?: unknown };
    if (typeof code === 'string' && /^SQLITE_[A-Z0-9_]{1,60}$/.test(code)) return code;
    error = cause;
  }
  return 'unavailable';
}
