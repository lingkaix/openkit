import {
  accessSync,
  chmodSync,
  closeSync,
  existsSync,
  constants as fsConstants,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  type Stats,
  statSync,
} from 'node:fs';
import { access, lstat, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { copyFileForCut, createPrivateTree, removePrivateTree } from '@openkit/storage';
import Database from 'better-sqlite3';
import { BetterSQLiteSession } from 'drizzle-orm/better-sqlite3';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { SQLiteSyncDialect } from 'drizzle-orm/sqlite-core';
import {
  clearCopiedChannelMessageSources,
  hasTransientChannelMessageSources,
} from '../channels/channel-message-sources-sql.js';
import { BootConfigError } from '../config/mode.js';
import { readPolicyHeadIdInTx } from '../policy/policy-head-read.js';
import { RestoreSourceUnreadableError } from '../workspace/data-root-restore-record.js';
import {
  controlStoreFor,
  type StorageReadTx,
  type StorageWriteTx,
  type SyncValue,
} from './control-store.js';
import { configureOwnedSqlite } from './control-store-config.js';
import { ControlStoreNoSpaceError, isTemporaryStorageRefusal } from './control-store-errors.js';
import type { CoreDb, UserDb, WorkspaceDb } from './db.js';
import { StorageOperationRefusalError } from './storage-operation-refusal.js';
import type { StorageOwner, StorageUnavailable } from './storage-owner.js';

/** Ownership scope for one native Drizzle journal. */
export type StorageMigrationScope = 'core' | 'user' | 'workspace' | 'app';

/** Server files with independent service or extension journals. */
export type SplitStorageOwner = Exclude<StorageOwner, 'control-kernel'>;

/** The deployed journal and Data Root directory use the same flat owner path. */
export const SPLIT_STORAGE_JOURNALS = {
  'server-knowledge': 'services/server-knowledge',
  nanohost: 'extensions/nanohost',
} as const satisfies Record<SplitStorageOwner, string>;

/** Relative path under `dataRoot` for each split Server owner's SQLite database. */
export const SPLIT_STORAGE_DB_PATHS = {
  'server-knowledge': 'server/knowledge/knowledge.sqlite',
  nanohost: 'server/extensions/nanohost/state.sqlite',
} as const satisfies Record<SplitStorageOwner, string>;

type NativeMigrationScope =
  | StorageMigrationScope
  | (typeof SPLIT_STORAGE_JOURNALS)[SplitStorageOwner];

/** Stable owner admission result with no file contents or SQL in its message. */
export class ServerOwnerAdmissionError extends Error {
  constructor(
    readonly reason: Exclude<StorageUnavailable<StorageOwner>['reason'], 'disabled'>,
    detail?: string,
    options?: ErrorOptions
  ) {
    super(
      detail
        ? `Server owner storage admission failed (${reason}): ${detail}`
        : `Server owner storage admission failed (${reason}).`,
      options
    );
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

/** Plain message shown when a backup's migration ledger belongs to an earlier or unknown version. */
export const DIFFERENT_VERSION_BACKUP_MESSAGE =
  'This backup was made by a different version of OpenKit and this version cannot restore it.';

/** Plain message shown when a backup's migration ledger is known to come from a newer version. */
export const NEWER_VERSION_BACKUP_MESSAGE =
  'This backup was made by a newer version of OpenKit and this version cannot restore it.';

const mismatchKinds = new WeakMap<Error, JournalPrefixMismatch>();

function tagMismatch<T extends Error>(error: T, kind: JournalPrefixMismatch): T {
  mismatchKinds.set(error, kind);
  return error;
}

/**
 * Returns the plain version-mismatch refusal when an error proves the backup belongs to another
 * OpenKit version (`newer-version`, `predecessor`, `unsupported-baseline`, or `unknown-migration`),
 * and `null` for local damage or altered-schema/migration defects so those keep their exact reason.
 */
export function backupVersionMismatchMessage(error: unknown): string | null {
  const kind = error instanceof Error ? mismatchKinds.get(error) : undefined;
  if (kind === 'newer-version') return NEWER_VERSION_BACKUP_MESSAGE;
  if (kind === 'predecessor' || kind === 'unsupported-baseline' || kind === 'unknown-migration') {
    return DIFFERENT_VERSION_BACKUP_MESSAGE;
  }
  return null;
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
  const journalEntries = shipped ? shipped.journal.entries : readJournal(migrationsFolder!).entries;
  const supported = shipped
    ? shipped.supported
    : new Set(journalEntries.map((entry) => entry.when));
  const latestShippedWhen = journalEntries.at(-1)?.when ?? Number.NEGATIVE_INFINITY;
  if (hasSqliteTable(sqlite, 'schema_migrations')) {
    throw tagMismatch(
      new BootConfigError(
        'migration_predecessor_ledger',
        `Predecessor ${scope} migration ledger requires offline handling.`
      ),
      'predecessor'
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
    const createdAt = Number(row.created_at);
    if (!supported.has(createdAt)) {
      const kind: JournalPrefixMismatch =
        Number.isFinite(createdAt) && createdAt > latestShippedWhen
          ? 'newer-version'
          : 'unknown-migration';
      throw tagMismatch(
        new BootConfigError(
          `migration_unsupported_${scope}`,
          `Unsupported ${scope} native Drizzle ledger identity.`
        ),
        kind
      );
    }
  }
  if (retainedRows === 0) return;
  assertNativeBaseline(sqlite, scope, migrationsFolder);
}

/** Reads the exact stored native ledger rows in shipped order; no coercion, no interpretation. */
function readNativeLedgerRows(sqlite: Database.Database): { created_at: unknown; hash: unknown }[] {
  return sqlite
    .prepare(`SELECT created_at, hash FROM ${NATIVE_LEDGER_TABLE} ORDER BY created_at`)
    .all() as { created_at: unknown; hash: unknown }[];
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
    throw tagMismatch(
      new BootConfigError(`migration_unsupported_${scope}`, unopenableDatabaseRefusal(scope)),
      'unsupported-baseline'
    );
  return shipped ? shipped.baselineTables : parseBaselineTableNames(baselineMigration?.sql);
}

const referenceSchemaCache = new Map<string, readonly unknown[]>();

type JournalPrefixMismatch =
  | 'predecessor'
  | 'missing-ledger'
  | 'unsupported-baseline'
  | 'newer-version'
  | 'unknown-migration'
  | 'changed-migration'
  | 'migration-gap'
  | 'duplicate-migration'
  | 'schema-mismatch';

type JournalPrefixInspection =
  | {
      readonly ok: true;
      readonly current: boolean;
      readonly rows: readonly { created_at: number; hash: string }[];
    }
  | { readonly ok: false; readonly kind: JournalPrefixMismatch };

/**
 * Checks that an existing database holds an exact contiguous prefix of its shipped Drizzle journal
 * (at least the frozen `0000_baseline`, no unknown, changed, duplicated, gapped, or later-version
 * rows). Owners with a fixed schema also compare `sqlite_master` with that applied prefix.
 */
function inspectNativeJournalPrefix(
  sqlite: Database.Database,
  scope: NativeMigrationScope,
  openReference: (() => Database.Database) | null
): JournalPrefixInspection {
  const folder = findMigrationsFolder(scope);
  const journal = readJournal(folder);
  if (journal.entries[0]?.tag !== '0000_baseline')
    throw new BootConfigError(
      'migration_failed',
      `${scope} journal has no baseline at index zero.`
    );
  let expected: ReturnType<typeof readMigrationFiles>;
  try {
    expected = readMigrationFiles({ migrationsFolder: folder });
  } catch (error) {
    throw new ServerOwnerAdmissionError('migration-failed', undefined, { cause: error });
  }
  if (hasSqliteTable(sqlite, 'schema_migrations')) return { ok: false, kind: 'predecessor' };
  if (!hasSqliteTable(sqlite, NATIVE_LEDGER_TABLE)) return { ok: false, kind: 'missing-ledger' };
  const applied = readNativeLedgerRows(sqlite);
  if (applied.length === 0) return { ok: false, kind: 'missing-ledger' };

  const expectedByWhen = new Map<number, number>(
    expected.map((migration, index) => [migration.folderMillis, index])
  );
  const baselineWhen = expected[0]?.folderMillis;
  const hasBaselineWhen = applied.some((row) => row.created_at === baselineWhen);

  for (let i = 0; i < applied.length; i += 1) {
    const row = applied[i]!;
    if (
      typeof row.created_at !== 'number' ||
      !Number.isSafeInteger(row.created_at) ||
      typeof row.hash !== 'string'
    ) {
      return {
        ok: false,
        kind: i === 0 && !hasBaselineWhen ? 'unsupported-baseline' : 'unknown-migration',
      };
    }
    if (i > 0 && row.created_at === applied[i - 1]!.created_at) {
      return { ok: false, kind: 'duplicate-migration' };
    }
    if (i >= expected.length) {
      return { ok: false, kind: 'newer-version' };
    }
    const shipped = expected[i]!;
    if (row.created_at === shipped.folderMillis && row.hash === shipped.hash) continue;
    if (row.created_at === shipped.folderMillis && row.hash !== shipped.hash) {
      return { ok: false, kind: i === 0 ? 'unsupported-baseline' : 'changed-migration' };
    }
    if (expectedByWhen.has(row.created_at)) return { ok: false, kind: 'migration-gap' };
    if (i === 0 && !hasBaselineWhen) return { ok: false, kind: 'unsupported-baseline' };
    return { ok: false, kind: 'unknown-migration' };
  }

  if (
    openReference &&
    !matchesNativeSchema(sqlite, expected.slice(0, applied.length), folder, openReference)
  ) {
    return { ok: false, kind: 'schema-mismatch' };
  }
  return {
    ok: true,
    current: applied.length === expected.length,
    rows: applied as { created_at: number; hash: string }[],
  };
}

/**
 * The owner-facing guidance at every boundary where this release cannot open a database.
 * The code cannot tell data of an earlier release from a damaged database, so the text claims neither:
 * it says only that this database was not changed, then the way back for data of 0.1.x or a release
 * candidate up to rc.7, then the restore path for anything else. The manual owns both procedures.
 */
const UNOPENABLE_DATABASE_GUIDANCE =
  'This database was not changed. ' +
  'If the data is from 0.1.x or a v0.2.0 release candidate up to rc.7, stop this container and start the release you used before, or install this release with an empty Data Root, as "Upgrade From 0.1.x Or A Release Candidate By Fresh Installation" in Getting Started describes. ' +
  'If it is not, the database may be damaged: keep the deployment stopped and restore the latest backup, as "Backup And Restore" in the operations reference describes.';

/** The database of each migration scope as the owner knows it. */
const DATABASE_NAME: Record<NativeMigrationScope, string> = {
  core: 'the Core database',
  user: 'the User database',
  workspace: 'a Workspace database',
  app: 'the App database',
  'services/server-knowledge': 'the Knowledge database',
  'extensions/nanohost': 'the NanoHost database',
};

/**
 * Owner-facing refusal for a database whose migration baseline this release cannot open.
 * One text from one place at every boundary; the scope names which database is meant.
 */
export function unopenableDatabaseRefusal(scope: NativeMigrationScope): string {
  return `OpenKit cannot open ${DATABASE_NAME[scope]}. ${UNOPENABLE_DATABASE_GUIDANCE}`;
}

/**
 * Owner-facing refusal when the Core database carries no migration ledger.
 * The missing ledger is named as what was found; the guidance stays the shared one.
 */
export const MISSING_CORE_LEDGER_REFUSAL = `OpenKit cannot open the Core database: it has no migration ledger. ${UNOPENABLE_DATABASE_GUIDANCE}`;

function coreMismatchError(kind: JournalPrefixMismatch): BootConfigError {
  switch (kind) {
    case 'predecessor':
      return tagMismatch(
        new BootConfigError(
          'migration_predecessor_ledger',
          'Predecessor core migration ledger requires offline handling.'
        ),
        kind
      );
    case 'missing-ledger':
      return tagMismatch(
        new BootConfigError('migration_unsupported_core', MISSING_CORE_LEDGER_REFUSAL),
        kind
      );
    case 'unsupported-baseline':
      return tagMismatch(
        new BootConfigError('migration_unsupported_core', unopenableDatabaseRefusal('core')),
        kind
      );
    case 'newer-version':
      return tagMismatch(
        new BootConfigError(
          'migration_unsupported_core',
          'Core database was created by a newer version of OpenKit (or contains a migration beyond this release) and cannot be opened by this release.'
        ),
        kind
      );
    case 'unknown-migration':
      return tagMismatch(
        new BootConfigError(
          'migration_unsupported_core',
          'Core database contains an unknown migration that is not part of this release.'
        ),
        kind
      );
    case 'changed-migration':
      return tagMismatch(
        new BootConfigError(
          'migration_unsupported_core',
          'Core database contains a modified migration whose digest does not match this release.'
        ),
        kind
      );
    case 'migration-gap':
      return tagMismatch(
        new BootConfigError(
          'migration_unsupported_core',
          'Core database migration ledger has a gap in the shipped migration order.'
        ),
        kind
      );
    case 'duplicate-migration':
      return tagMismatch(
        new BootConfigError(
          'migration_unsupported_core',
          'Core database migration ledger contains a duplicate migration entry.'
        ),
        kind
      );
    case 'schema-mismatch':
      return tagMismatch(
        new BootConfigError(
          'migration_unsupported_core',
          'Core database schema does not match the migrations recorded in its ledger.'
        ),
        kind
      );
  }
}

function ownerMismatchDetail(kind: JournalPrefixMismatch): string {
  switch (kind) {
    case 'predecessor':
      return 'Predecessor migration ledger requires offline handling.';
    case 'missing-ledger':
      return 'Missing native migration ledger.';
    case 'unsupported-baseline':
      return 'Unsupported baseline migration digest or identity.';
    case 'newer-version':
      return 'Database was created by a newer version of OpenKit (or contains a migration beyond this release) and cannot be opened by this release.';
    case 'unknown-migration':
      return 'Database contains an unknown migration that is not part of this release.';
    case 'changed-migration':
      return 'Database contains a modified migration whose digest does not match this release.';
    case 'migration-gap':
      return 'Migration ledger has a gap in the shipped migration order.';
    case 'duplicate-migration':
      return 'Migration ledger contains a duplicate migration entry.';
    case 'schema-mismatch':
      return 'Database schema does not match the migrations recorded in its ledger.';
  }
}

/** Checks exact Core journal history and the schema produced by its applied migrations. */
export function readCoreJournal(
  sqlite: Database.Database,
  openReference: () => Database.Database
): { readonly current: boolean; readonly rows: readonly { created_at: number; hash: string }[] } {
  let result: JournalPrefixInspection;
  try {
    result = inspectNativeJournalPrefix(sqlite, 'core', openReference);
  } catch (error) {
    if (error instanceof ServerOwnerAdmissionError && error.reason === 'migration-failed') {
      throw new BootConfigError(
        'migration_failed',
        'Cannot verify the shipped Core baseline schema.',
        { cause: error }
      );
    }
    throw error;
  }
  if (!result.ok) throw coreMismatchError(result.kind);
  return { current: result.current, rows: result.rows };
}

/** Core cannot serve until the complete shipped Core journal and schema are installed. */
export function assertCurrentCoreSchema(
  sqlite: Database.Database,
  openReference: () => Database.Database
): void {
  if (!readCoreJournal(sqlite, openReference).current) {
    throw new BootConfigError(
      'migration_unsupported_core',
      'Core database is behind the shipped schema and must be migrated at start before use.'
    );
  }
}

/** Returns whether one scoped database still has unapplied entries in its shipped native journal. */
export function hasPendingScopedMigrations(
  sqlite: SetupDb['sqlite'],
  scope: StorageMigrationScope,
  migrationsFolder = findMigrationsFolder(scope)
): boolean {
  assertSupportedNativeLedger(sqlite, scope, migrationsFolder);
  const journal = readJournal(migrationsFolder);
  const applied = listAppliedNativeMigrationIds(sqlite, scope, migrationsFolder);
  return journal.entries.some((entry) => !applied.includes(`${scope}_${entry.tag}`));
}

/** Reads the existing App journal before its recovery copy and native DDL are prepared. */
export function hasPendingAppMigrations(sqlite: SetupDb['sqlite']): boolean {
  return hasPendingScopedMigrations(sqlite, 'app');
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
  let firstError: unknown;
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
          firstError = error;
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
    // The start of Core stops with the migration named; every other scope says that it had no room.
    // SQLite ends the transaction itself then, so the error of the later ROLLBACK does not show it.
    const first = firstError ?? error;
    if (scope !== 'core' && migrationSqliteCode(first) === 'SQLITE_FULL')
      throw scope.includes('/')
        ? new ServerOwnerAdmissionError('full', undefined, { cause: first })
        : new ControlStoreNoSpaceError(first);
    if (error instanceof BootConfigError && error.code === `migration_unsupported_${scope}`)
      throw error;
    // A lock with nothing left behind says that the database is in use, not that the migration failed.
    // Core has no scope that could stay closed alone, so its start stops with the migration named.
    if (scope !== 'core' && rollbackCode === undefined && isTemporaryStorageRefusal(error))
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
  const result = inspectNativeJournalPrefix(sqlite, SPLIT_STORAGE_JOURNALS[owner], openReference);
  if (!result.ok) {
    throw tagMismatch(
      new ServerOwnerAdmissionError('unsupported', ownerMismatchDetail(result.kind)),
      result.kind
    );
  }
  return { current: result.current, rows: result.rows };
}

/** The ledger proves reported history. The shipped owner's DDL proves the schema for that prefix. */
function matchesNativeSchema(
  sqlite: Database.Database,
  migrations: ReturnType<typeof readMigrationFiles>,
  migrationsFolder: string,
  openReference: () => Database.Database
): boolean {
  const query = `SELECT type, name, tbl_name, sql FROM sqlite_master
    WHERE type IN ('table', 'index', 'trigger')
      AND name NOT GLOB 'sqlite_*' AND name <> ? ORDER BY type, name`;
  const cacheKey = `${migrationsFolder}\0${migrations.map((m) => `${m.folderMillis}:${m.hash}`).join(',')}`;
  let expectedSchema = referenceSchemaCache.get(cacheKey);
  if (!expectedSchema) {
    const reference = openReference();
    try {
      configureOwnedSqlite(reference);
      const dialect = new SQLiteSyncDialect();
      try {
        dialect.migrate(migrations, new BetterSQLiteSession(reference, dialect, undefined), {
          migrationsFolder,
        });
      } catch (error) {
        throw new ServerOwnerAdmissionError('migration-failed', undefined, { cause: error });
      }
      expectedSchema = Object.freeze(reference.prepare(query).all(NATIVE_LEDGER_TABLE));
      referenceSchemaCache.set(cacheKey, expectedSchema);
    } finally {
      reference.close();
    }
  }
  return isDeepStrictEqual(sqlite.prepare(query).all(NATIVE_LEDGER_TABLE), expectedSchema);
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

export function createStagingReadTx(sqlite: Database.Database): StorageReadTx {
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
    if (lstatSync(targetPath).size === 0) {
      throw new Error('Existing staged Workspace database generation is empty.');
    }
    withStoppedSqliteInspection(
      targetPath,
      (existing) => {
        const check = existing.pragma('quick_check', { simple: true });
        if (check !== 'ok') {
          throw new Error('Existing staged Workspace database generation failed integrity check.');
        }
        assertSupportedNativeLedger(existing, 'workspace');
        verifyExisting(createStagingReadTx(existing));
      },
      { exclusive: true }
    );
    return { dbPath: targetPath, reused: true };
  }

  for (const journalPath of [`${targetPath}-journal`, `${targetPath}.creating-journal`]) {
    if (lstatSync(journalPath, { throwIfNoEntry: false }) !== undefined) {
      throw new StoppedSqliteInspectionUnavailableError(
        'journal-present',
        `SQLite rollback journal is present on unpublished candidate; keeping files unchanged: ${journalPath}`
      );
    }
  }
  const unfinished = `${targetPath}.creating`;
  for (const file of [unfinished, `${unfinished}-wal`, `${unfinished}-shm`]) {
    rmSync(file, { force: true });
  }
  finishWorkspaceGeneration(targetPath, new Database(unfinished), (sqlite) => {
    sqlite
      .transaction(() => {
        seed(createStagingWriteTx(sqlite));
      })
      .immediate();
  });
  return { dbPath: targetPath, reused: false };
}

/**
 * Changes the copy of a backup database at `<targetPath>.creating` and gives it its final name.
 * A backup of an older Core gets the current form first. Each `write` is one transaction.
 */
export function finishRestoredWorkspaceGeneration(
  targetPath: string,
  change: (write: (work: (tx: StorageWriteTx) => void) => void) => void
): void {
  for (const suffix of [
    '',
    '-wal',
    '-shm',
    '-journal',
    '.creating-wal',
    '.creating-shm',
    '.creating-journal',
  ])
    if (existsSync(`${targetPath}${suffix}`))
      throw new Error(`Another database is at the place of the restore: ${targetPath}${suffix}`);
  const copied = new Database(`${targetPath}.creating`, { fileMustExist: true });
  finishWorkspaceGeneration(targetPath, copied, (sqlite) => {
    sqlite.pragma('secure_delete = ON');
    const store = controlStoreFor(sqlite);
    change((work) => store.write(work));
    // Rebuild the private file before the final checkpoint removes the previous pages.
    sqlite.exec('VACUUM');
  });
}

/** Builds one database at `<targetPath>.creating` and publishes it whole, or leaves nothing. */
function finishWorkspaceGeneration(
  targetPath: string,
  sqlite: Database.Database,
  build: (sqlite: Database.Database) => void
): void {
  const unfinished = `${targetPath}.creating`;
  const sidecars = [`${unfinished}-wal`, `${unfinished}-shm`, `${unfinished}-journal`];
  try {
    configureOwnedSqlite(sqlite);
    applyNativeScopeMigrations(sqlite, 'workspace');
    build(sqlite);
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
    if (sqlite.pragma('integrity_check', { simple: true }) !== 'ok') {
      throw new Error('Staged Workspace generation failed integrity check.');
    }
  } catch (error) {
    try {
      sqlite.close();
    } catch {
      // Preserve original creation error.
    }
    for (const file of [unfinished, ...sidecars]) rmSync(file, { force: true });
    throw error;
  }
  sqlite.close();
  for (const sidecar of sidecars) {
    if (existsSync(sidecar)) {
      throw new Error(`Staged Workspace generation left unclean SQLite sidecar: ${sidecar}`);
    }
  }
  syncPathFs(unfinished);
  renameSync(unfinished, targetPath);
  syncPathFs(dirname(targetPath));
}

/** Error thrown by a candidate verification callback when required records are proven absent or invalid. */
export class IncompleteWorkspaceGenerationError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'IncompleteWorkspaceGenerationError';
  }
}

/** Three-way verification outcome for an unpublished Workspace candidate database (A-STO-58). */
export type WorkspaceGenerationInspection =
  | { readonly status: 'verified' }
  | { readonly status: 'incomplete' }
  | {
      readonly status: 'unverifiable';
      readonly reasonCategory: 'unreadable' | 'unsupported';
      readonly cause: unknown;
    };

function isProvenIncompleteWorkspaceDbError(error: unknown): boolean {
  if (error instanceof IncompleteWorkspaceGenerationError) return true;
  const code = (error as { readonly code?: unknown } | null)?.code;
  if (typeof code !== 'string') return false;
  if (code === 'SQLITE_NOTADB' || code === 'SQLITE_FORMAT') return true;
  if (code === 'SQLITE_CORRUPT' || code.startsWith('SQLITE_CORRUPT_')) return true;
  if (code === 'SQLITE_ERROR') {
    const message = error instanceof Error ? error.message : '';
    return /^(no such table|no such column):/i.test(message);
  }
  return false;
}

const WORKSPACE_BASELINE_MIGRATION_ID = 'workspace_0000_baseline';
const WORKSPACE_POLICY_MIGRATION_ID = 'workspace_0012_policy_revisions';

/** Read-only context supplied to `inspectExistingWorkspaceGeneration` callbacks. */
export interface WorkspaceGenerationVerifyContext {
  /**
   * True when the database carries a supported native Workspace baseline ledger predating
   * `0012_policy_revisions` (so Policy tables do not exist yet, while seeded reservation rows
   * must still be verified before preserving the candidate as `unsupported`).
   */
  readonly prePolicyLedger: boolean;
}

/** Read-only classification of a Workspace database's active Policy head state. */
export type WorkspacePolicyHeadReadState =
  | 'present'
  | 'pre-policy-ledger'
  | 'missing-table'
  | 'missing-head';

/**
 * Inspects a Workspace SQLite database read-only to classify its Policy head without mutating any
 * bytes or requiring migrations to have run first (`A-FLT-64`, `A-FLT-65`, `A-FLT-68`, `A-STO-58`).
 * Uses the supported native migration ledger to distinguish a genuine pre-`0012_policy_revisions`
 * database from post-`0012` damage, and propagates inconclusive SQLite read errors.
 */
export function inspectWorkspacePolicyHeadReadOnly(
  sqlite: Database.Database,
  workspaceId: string
): WorkspacePolicyHeadReadState {
  if (typeof workspaceId !== 'string' || workspaceId.trim().length === 0) {
    throw new Error('Expected Workspace ID is required to inspect Workspace Policy head.');
  }
  assertSupportedNativeLedger(sqlite, 'workspace');
  assertNativeBaseline(sqlite, 'workspace');
  const appliedIds = new Set(listAppliedNativeMigrationIds(sqlite, 'workspace'));
  if (!appliedIds.has(WORKSPACE_POLICY_MIGRATION_ID)) {
    return 'pre-policy-ledger';
  }
  if (!hasSqliteTable(sqlite, 'policy_heads')) {
    return 'missing-table';
  }
  try {
    const headId = readPolicyHeadIdInTx(createStagingReadTx(sqlite), {
      kind: 'workspace',
      workspaceId,
    });
    return headId ? 'present' : 'missing-head';
  } catch (error) {
    if (error instanceof StorageOperationRefusalError && error.code === 'recovery_required') {
      return 'missing-head';
    }
    if (isProvenIncompleteWorkspaceDbError(error)) {
      return 'missing-table';
    }
    throw error;
  }
}

/**
 * Inspects an unpublished staged Workspace generation read-only without creating any file.
 * Distinguishes a candidate proven missing, empty, corrupt, or incomplete from one that could not
 * be checked (permission denied, busy, read error, newer format, or an intact pre-Policy creation
 * candidate whose seeded reservation rows pass verification while awaiting stopped conversion).
 */
export function inspectExistingWorkspaceGeneration(
  targetPath: string,
  verifyExisting: (tx: StorageReadTx, context: WorkspaceGenerationVerifyContext) => void,
  options?: { readonly exclusive?: boolean | undefined }
): WorkspaceGenerationInspection {
  if (!targetPath) return { status: 'incomplete' };
  // D3 / B.4: never treat an unpublished candidate with an accompanying crash journal (either on
  // the final file or on its `.creating` staging path) as incomplete or deletable, even when the
  // final file is missing or zero-length.
  for (const journalPath of [`${targetPath}-journal`, `${targetPath}.creating-journal`]) {
    let journalStat: ReturnType<typeof lstatSync>;
    try {
      journalStat = lstatSync(journalPath, { throwIfNoEntry: false });
    } catch (error) {
      return { status: 'unverifiable', reasonCategory: 'unreadable', cause: error };
    }
    if (journalStat !== undefined) {
      return {
        status: 'unverifiable',
        reasonCategory: 'unreadable',
        cause: new StoppedSqliteInspectionUnavailableError(
          'journal-present',
          `SQLite rollback journal is present on unpublished candidate; keeping files unchanged: ${journalPath}`
        ),
      };
    }
  }
  let stats: ReturnType<typeof lstatSync>;
  try {
    stats = lstatSync(targetPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { status: 'incomplete' };
    return { status: 'unverifiable', reasonCategory: 'unreadable', cause: error };
  }
  if (!stats.isFile()) {
    return {
      status: 'unverifiable',
      reasonCategory: 'unreadable',
      cause: new Error('Staged Workspace candidate path is not a regular file.'),
    };
  }
  if (stats.size === 0) return { status: 'incomplete' };
  try {
    // Consensus B.4 / D3: refuse if a rollback journal is present and read inside BEGIN EXCLUSIVE
    // so a stranger's small uncommitted write cannot slip past a plain read.
    return withStoppedSqliteInspection(
      targetPath,
      (existing) => {
        const check = existing.pragma('quick_check', { simple: true });
        if (check !== 'ok') return { status: 'incomplete' } as const;
        assertSupportedNativeLedger(existing, 'workspace');
        const appliedIds = new Set(listAppliedNativeMigrationIds(existing, 'workspace'));
        const hasBaseline = appliedIds.has(WORKSPACE_BASELINE_MIGRATION_ID);
        const hasPolicyMigration = appliedIds.has(WORKSPACE_POLICY_MIGRATION_ID);
        if (hasPolicyMigration && !hasSqliteTable(existing, 'policy_heads')) {
          return { status: 'incomplete' } as const;
        }
        const prePolicyLedger = hasBaseline && !hasPolicyMigration;
        verifyExisting(createStagingReadTx(existing), { prePolicyLedger });
        // A-STO-58: an intact pending creation staged on a supported release predating Policy
        // revisions (`0012_policy_revisions`) whose reservation checks pass is NOT proven incomplete
        // and must never be discarded; keep its files as unsupported until stopped conversion runs.
        if (prePolicyLedger) {
          return {
            status: 'unverifiable',
            reasonCategory: 'unsupported',
            cause: new BootConfigError(
              'policy_upgrade_required',
              'Staged Workspace candidate predates Policy revisions and requires stopped conversion before publication.'
            ),
          } as const;
        }
        return { status: 'verified' } as const;
      },
      { exclusive: options?.exclusive ?? true }
    );
  } catch (error) {
    if (isTemporaryStorageRefusal(error)) throw error;
    if (isProvenIncompleteWorkspaceDbError(error)) return { status: 'incomplete' };
    if (
      error instanceof BootConfigError &&
      (error.code.startsWith('migration_unsupported_') ||
        error.code === 'migration_predecessor_ledger')
    ) {
      return { status: 'unverifiable', reasonCategory: 'unsupported', cause: error };
    }
    return { status: 'unverifiable', reasonCategory: 'unreadable', cause: error };
  }
}

/**
 * Migrates an existing Workspace generation database to the current Workspace journal if pending
 * migrations remain, and closes it clean at rest when requested.
 *
 * Checks integrity, native journal admission, and active Policy head for the caller-supplied
 * Workspace ID read-only before opening a writable handle so a corrupt, empty, unsupported, or
 * wrong-Workspace database is never modified.
 */
export function migrateWorkspaceGenerationFile(
  targetPath: string,
  options: {
    readonly workspaceId: string;
    readonly requireCleanAtRest?: boolean | undefined;
  }
): void {
  if (!existsSync(targetPath) || statSync(targetPath).size === 0) {
    throw new Error('Workspace generation database is missing or empty.');
  }
  if (typeof options?.workspaceId !== 'string' || options.workspaceId.trim().length === 0) {
    throw new Error('Expected Workspace ID is required to migrate a Workspace generation.');
  }
  const { pending, hasWalBytes } = withStoppedSqliteInspection(
    targetPath,
    (inspect, info) => {
      if (inspect.pragma('quick_check', { simple: true }) !== 'ok') {
        throw new Error('Workspace generation database failed integrity check.');
      }
      assertSupportedNativeLedger(inspect, 'workspace');
      assertNativeBaseline(inspect, 'workspace');
      // Refuse returned or activated Workspace generations lacking an active Policy head for the
      // expected Workspace ID read-only before mutating any database bytes so recovery holds only
      // this Workspace instead of admitting another Workspace's file or serving an empty Thread
      // list (`A-FLT-64`, `A-FLT-65`, `A-FLT-68`).
      const policyState = inspectWorkspacePolicyHeadReadOnly(inspect, options.workspaceId);
      if (policyState !== 'present') {
        throw new BootConfigError(
          policyState === 'pre-policy-ledger' ? 'policy_upgrade_required' : 'policy_head_missing',
          policyState === 'pre-policy-ledger'
            ? 'Workspace Policy has no active revision. Verify the stopped Policy conversion before startup.'
            : `Workspace Policy head is missing or does not belong to Workspace ${options.workspaceId}.`
        );
      }
      return {
        pending: hasPendingScopedMigrations(inspect, 'workspace'),
        hasWalBytes: info.hasWalBytes,
      };
    },
    { timeoutMs: 5 }
  );
  const requireCleanAtRest = options.requireCleanAtRest === true;
  if (!pending && (!requireCleanAtRest || !hasWalBytes)) {
    return;
  }
  const sqlite = new Database(targetPath, { fileMustExist: true, timeout: 5 });
  try {
    configureOwnedSqlite(sqlite);
    if (pending) {
      applyNativeScopeMigrations(sqlite, 'workspace');
    }
    controlStoreFor(sqlite).closeClean({ requireCleanAtRest });
  } finally {
    if (sqlite.open) sqlite.close();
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

const CAPTURED_WORKSPACE_DB_PATH = /^workspaces\/[^/]+\/db\/[^/]+\.sqlite$/u;

/** Identifies a Workspace SQLite database relative path inside a Data Root backup capture. */
export function isCapturedWorkspaceDatabasePath(relativePath: string): boolean {
  return CAPTURED_WORKSPACE_DB_PATH.test(relativePath);
}

/**
 * Scrubs temporary desktop Channel text from one settled Workspace SQLite backup copy (A-STO-123)
 * and removes WAL sidecars after compaction.
 */
export function scrubCapturedWorkspaceCopy(copyPath: string): boolean {
  const db = new Database(copyPath, { fileMustExist: true });
  let scrubbed = false;
  try {
    if (hasTransientChannelMessageSources(db)) {
      db.pragma('secure_delete = ON');
      db.transaction(() => {
        clearCopiedChannelMessageSources(db);
      }).immediate();
      db.exec('VACUUM');
      if (db.pragma('journal_mode = DELETE', { simple: true }) !== 'delete') {
        throw new Error('Backup SQLite copy requires DELETE journal mode.');
      }
      if (db.pragma('integrity_check', { simple: true }) !== 'ok') {
        throw new Error('Backup SQLite copy failed integrity check.');
      }
      scrubbed = true;
    }
  } finally {
    db.close();
  }
  if (scrubbed) {
    for (const sidecar of [`${copyPath}-wal`, `${copyPath}-shm`]) {
      rmSync(sidecar, { force: true });
    }
  }
  return scrubbed;
}

/** Typed `unknown` refusal for stopped SQLite inspection (never coerced to absent or incomplete). */
export class StoppedSqliteInspectionUnavailableError extends Error {
  constructor(
    readonly reason: 'nonregular' | 'journal-present' | 'wal-present' | 'unreadable',
    message: string,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = 'StoppedSqliteInspectionUnavailableError';
  }
}

/** Facts observed by `lstat` before opening a stopped SQLite database. */
export interface StoppedSqliteInspectionInfo {
  readonly hasWalBytes: boolean;
}

/** Options for the single owner-internal stopped SQLite inspection procedure. */
export interface StoppedSqliteInspectionOptions {
  /** Single wait budget in milliseconds for SQLite lock acquisition (`busy_timeout`). Defaults to 5. */
  readonly timeoutMs?: number | undefined;
  /** Optional DATA_ROOT boundary: rejects any symlinked directory or file segment inside DATA_ROOT (D1). */
  readonly dataRoot?: string | undefined;
  /** Runs the read inside `BEGIN EXCLUSIVE` (staged candidate exclusion, Consensus B.4). */
  readonly exclusive?: boolean | undefined;
  /** Defaults to `true`. Set `false` only for `VACUUM INTO` on a portable snapshot. */
  readonly queryOnly?: boolean | undefined;
  /**
   * Defaults to `true` when `queryOnly !== false`. Set `false` for operations that cannot run
   * inside a SQLite transaction (such as `VACUUM INTO`).
   */
  readonly inTransaction?: boolean | undefined;
  /**
   * Allows opening a read-only portable backup copy (`0o444` / read-only media) with `{ readonly: true }`
   * when it has no WAL bytes and no journal.
   */
  readonly allowReadOnlyRollbackFile?: boolean | undefined;
}

/**
 * Verifies that `targetPath` lies inside `dataRoot` with no symlinked directory or file segment
 * anywhere below `dataRoot` (Consensus Point 7 / D1).
 */
export function assertNoSymlinkSegmentsInRoot(targetPath: string, dataRoot: string): void {
  const lexicalRoot = resolve(dataRoot);
  const lexicalTarget = resolve(targetPath);
  const rel = relative(lexicalRoot, lexicalTarget);
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new StoppedSqliteInspectionUnavailableError(
      'nonregular',
      `SQLite path escapes DATA_ROOT: ${targetPath}`
    );
  }
  const parts = rel.split(sep).filter((segment) => segment.length > 0);
  let cursor = lexicalRoot;
  for (let i = 0; i < parts.length; i += 1) {
    cursor = join(cursor, parts[i]!);
    const meta = lstatSync(cursor);
    if (meta.isSymbolicLink()) {
      throw new StoppedSqliteInspectionUnavailableError(
        'nonregular',
        `SQLite path traverses symbolic link inside DATA_ROOT: ${cursor}`
      );
    }
    if (i < parts.length - 1 ? !meta.isDirectory() : !meta.isFile()) {
      throw new StoppedSqliteInspectionUnavailableError(
        'nonregular',
        `SQLite path has nonregular entry inside DATA_ROOT: ${cursor}`
      );
    }
  }
  const canonicalRoot = realpathSync(lexicalRoot);
  const canonicalTarget = realpathSync(lexicalTarget);
  if (canonicalTarget !== join(canonicalRoot, rel)) {
    throw new StoppedSqliteInspectionUnavailableError(
      'nonregular',
      `SQLite path resolves outside its canonical DATA_ROOT location: ${targetPath}`
    );
  }
}

function openStoppedSqliteForInspection(
  sqlitePath: string,
  options?: StoppedSqliteInspectionOptions
): {
  readonly sqlite: Database.Database;
  readonly info: StoppedSqliteInspectionInfo;
  readonly beganTransaction: boolean;
} {
  if (options?.dataRoot) {
    assertNoSymlinkSegmentsInRoot(sqlitePath, options.dataRoot);
  }
  const mainStat = lstatSync(sqlitePath);
  if (!mainStat.isFile()) {
    throw new StoppedSqliteInspectionUnavailableError(
      'nonregular',
      `SQLite path is not a regular file: ${sqlitePath}`
    );
  }
  const walStat = lstatSync(`${sqlitePath}-wal`, { throwIfNoEntry: false });
  if (walStat !== undefined && !walStat.isFile()) {
    throw new StoppedSqliteInspectionUnavailableError(
      'nonregular',
      `SQLite WAL sidecar is not a regular file: ${sqlitePath}-wal`
    );
  }
  const shmStat = lstatSync(`${sqlitePath}-shm`, { throwIfNoEntry: false });
  if (shmStat !== undefined && !shmStat.isFile()) {
    throw new StoppedSqliteInspectionUnavailableError(
      'nonregular',
      `SQLite SHM sidecar is not a regular file: ${sqlitePath}-shm`
    );
  }
  const journalStat = lstatSync(`${sqlitePath}-journal`, { throwIfNoEntry: false });
  if (journalStat !== undefined) {
    if (!journalStat.isFile()) {
      throw new StoppedSqliteInspectionUnavailableError(
        'nonregular',
        `SQLite journal sidecar is not a regular file: ${sqlitePath}-journal`
      );
    }
    throw new StoppedSqliteInspectionUnavailableError(
      'journal-present',
      `SQLite rollback journal is present; keeping files unchanged: ${sqlitePath}-journal`
    );
  }

  const hasWalBytes = walStat !== undefined && walStat.size > 0;
  if (hasWalBytes && options?.exclusive === true) {
    throw new StoppedSqliteInspectionUnavailableError(
      'wal-present',
      `SQLite WAL has uncommitted or uncheckpointed bytes; exclusive staged inspection refuses while keeping files unchanged: ${sqlitePath}-wal`
    );
  }
  const timeout = options?.timeoutMs ?? 5;
  let openReadOnly = hasWalBytes;
  if (!openReadOnly && options?.allowReadOnlyRollbackFile === true) {
    try {
      accessSync(sqlitePath, fsConstants.W_OK);
      accessSync(dirname(sqlitePath), fsConstants.W_OK);
    } catch {
      openReadOnly = true;
    }
  }

  const sqlite = new Database(sqlitePath, {
    fileMustExist: true,
    readonly: openReadOnly,
    timeout,
  });
  let beganTransaction = false;
  try {
    const useQueryOnly = options?.queryOnly !== false;
    const useExclusive = options?.exclusive === true && !openReadOnly;
    const useTransaction = useExclusive || (options?.inTransaction !== false && useQueryOnly);
    if (useExclusive) {
      sqlite.exec('BEGIN EXCLUSIVE');
      beganTransaction = true;
      if (useQueryOnly) sqlite.pragma('query_only = ON');
    } else {
      if (useQueryOnly) sqlite.pragma('query_only = ON');
      if (useTransaction) {
        sqlite.exec('BEGIN');
        beganTransaction = true;
      }
    }
    return { sqlite, info: { hasWalBytes }, beganTransaction };
  } catch (error) {
    try {
      if (beganTransaction && sqlite.open && sqlite.inTransaction) sqlite.exec('ROLLBACK');
    } finally {
      if (sqlite.open) sqlite.close();
    }
    throw error;
  }
}

function closeStoppedSqliteInspection(sqlite: Database.Database, beganTransaction: boolean): void {
  try {
    if (beganTransaction && sqlite.open && sqlite.inTransaction) {
      sqlite.exec('ROLLBACK');
    }
  } finally {
    if (sqlite.open) sqlite.close();
  }
}

/**
 * Single owner-internal stopped SQLite inspection procedure under exclusion (Consensus Point 5):
 * - Nonregular main file or sidecar refuses (D1).
 * - Rollback journal present refuses as `unknown` and leaves all files unchanged (D3).
 * - Real WAL bytes (`-wal` size > 0): opens read-only (not immutable) so SQLite rebuilds SHM and
 *   shows the committed view without altering main or WAL bytes.
 * - No WAL bytes and no journal: opens writable (`fileMustExist: true`, no writing pragmas), reads
 *   in one transaction under `query_only = ON`, and closes normally so SQLite removes empty
 *   WAL/SHM sidecars without altering a single main-file byte.
 */
export function withStoppedSqliteInspection<T>(
  sqlitePath: string,
  read: (sqlite: Database.Database, info: StoppedSqliteInspectionInfo) => T,
  options?: StoppedSqliteInspectionOptions
): T {
  const { sqlite, info, beganTransaction } = openStoppedSqliteForInspection(sqlitePath, options);
  try {
    return read(sqlite, info);
  } finally {
    closeStoppedSqliteInspection(sqlite, beganTransaction);
  }
}

/** Asynchronous counterpart of `withStoppedSqliteInspection`. */
export async function withStoppedSqliteInspectionAsync<T>(
  sqlitePath: string,
  read: (sqlite: Database.Database, info: StoppedSqliteInspectionInfo) => Promise<T>,
  options?: StoppedSqliteInspectionOptions
): Promise<T> {
  const { sqlite, info, beganTransaction } = openStoppedSqliteForInspection(sqlitePath, options);
  try {
    return await read(sqlite, info);
  } finally {
    closeStoppedSqliteInspection(sqlite, beganTransaction);
  }
}

/**
 * Captures one SQLite database into a standalone DELETE-journal portable file using `VACUUM INTO`.
 * Runs off-Main inside the storage worker while the source database handle is held/checkpointed.
 */
export function snapshotSqliteToPortableCopy(
  sourcePath: string,
  destinationPath: string,
  options?: { readonly scrubVault?: ((copy: Database.Database) => void) | undefined }
): void {
  mkdirSync(dirname(destinationPath), { recursive: true });
  rmSync(destinationPath, { force: true });
  withStoppedSqliteInspection(
    sourcePath,
    (source) => {
      source.prepare('VACUUM INTO ?').run(destinationPath);
    },
    { queryOnly: false, inTransaction: false }
  );
  chmodSync(destinationPath, 0o600);
  const scrubVault = options?.scrubVault;
  const dest = new Database(destinationPath, { fileMustExist: true });
  try {
    const scrubChannelText = hasTransientChannelMessageSources(dest);
    if (scrubVault || scrubChannelText) {
      dest.pragma('secure_delete = ON');
      dest
        .transaction(() => {
          scrubVault?.(dest);
          if (scrubChannelText) clearCopiedChannelMessageSources(dest);
        })
        .immediate();
      dest.exec('VACUUM');
    }
    if (dest.pragma('journal_mode = DELETE', { simple: true }) !== 'delete') {
      throw new Error('Portable SQLite copy requires DELETE journal mode.');
    }
    if (dest.pragma('integrity_check', { simple: true }) !== 'ok') {
      throw new Error('Portable SQLite copy failed integrity check.');
    }
  } finally {
    dest.close();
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
  if (!existsSync(sqlitePath) || lstatSync(sqlitePath).size === 0) {
    throw new Error('Portable SQLite file is missing or empty.');
  }
  withStoppedSqliteInspection(
    sqlitePath,
    (db) => {
      if (db.pragma('integrity_check', { simple: true }) !== 'ok') {
        throw new Error('Portable SQLite file failed integrity check.');
      }
      if (expectedScope) restoreNeedsMigration(db, expectedScope);
    },
    { allowReadOnlyRollbackFile: true }
  );
}

/**
 * Runs one strictly read-only (`query_only = ON`) inspection against a stopped SQLite file through
 * the single stopped-inspection owner and closes the handle cleanly in `finally`.
 */
export function withReadOnlySqliteInWorker<T>(
  sqlitePath: string,
  fn: (sqlite: Database.Database) => T
): T {
  if (!existsSync(sqlitePath) || lstatSync(sqlitePath).size === 0) {
    throw new Error('SQLite file is missing or empty.');
  }
  return withStoppedSqliteInspection(sqlitePath, (sqlite) => fn(sqlite), { timeoutMs: 5 });
}

/**
 * Runs one strictly read-only (`StorageReadTx`) query callback against a stopped SQLite file
 * through the single stopped-inspection owner and closes the handle cleanly in `finally`.
 */
export function withReadOnlyTxInWorker<T>(sqlitePath: string, fn: (tx: StorageReadTx) => T): T {
  return withReadOnlySqliteInWorker(sqlitePath, (sqlite) => fn(createStagingReadTx(sqlite)));
}

const SQLITE_HEADER_MAGIC = Buffer.from('SQLite format 3\0', 'utf8');

/**
 * Reads the database of a closed Workspace copy.
 *
 * An older Core may have written it. Core then reads it in its current form from memory, and the
 * file stays as it is.
 */
export async function readWorkspaceCopyDatabase<T>(
  path: string,
  read: (tx: StorageReadTx) => Promise<T>
): Promise<T> {
  return withStoppedSqliteInspectionAsync(
    path,
    async (initial) => {
      let sqlite = initial;
      let migrated: Database.Database | undefined;
      try {
        if (restoreNeedsMigration(sqlite, 'workspace')) {
          const serialized = sqlite.serialize();
          // sqlite3_deserialize rejects WAL (2/2) with SQLITE_CANTOPEN; set rollback (1/1) in memory.
          if (
            serialized.byteLength >= 100 &&
            serialized.subarray(0, 16).equals(SQLITE_HEADER_MAGIC) &&
            serialized[18] === 2 &&
            serialized[19] === 2
          ) {
            serialized[18] = 1;
            serialized[19] = 1;
          }
          migrated = new Database(serialized);
          applyNativeScopeMigrations(migrated, 'workspace');
          sqlite = migrated;
        }
        return await read(createStagingReadTx(sqlite));
      } finally {
        migrated?.close();
      }
    },
    { allowReadOnlyRollbackFile: true }
  );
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

// A missing entry is a fact about the directory. A failed lookup alone proves nothing.
export async function restoreFileStat(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException)?.code !== 'ENOENT') throw cause;
    const parent = dirname(path);
    if (parent === path) throw cause;
    const directory = await restoreFileStat(parent);
    if (directory && (await readdir(parent)).includes(basename(path))) throw cause;
    return undefined;
  }
}

function checkRestoreIntegrity(sqlite: Database.Database): void {
  let result: unknown;
  try {
    result = sqlite.pragma('integrity_check', { simple: true });
  } catch (cause) {
    if (
      cause instanceof Database.SqliteError &&
      (cause.code === 'SQLITE_NOTADB' || cause.code === 'SQLITE_CORRUPT')
    ) {
      throw new RestoreSourceUnreadableError(`SQLite error (${cause.code})`, { cause });
    }
    throw cause;
  }
  if (typeof result !== 'string' || !result.trim())
    throw new Error('SQLite returned no integrity result.');
  if (result !== 'ok') throw new RestoreSourceUnreadableError('SQLite integrity check failed');
}

/**
 * Measures the largest SQLite database family (base + optional WAL/journal sidecars) in a Data Root
 * so restore free-space checks account for peak private read-only inspection copies.
 */
export function measurePeakSqliteFamilyBytes(root: string | null): bigint {
  if (!root) return 0n;
  let peak = 0n;
  const familyBytes = (sqlitePath: string): bigint => {
    let total = 0n;
    for (const candidate of [sqlitePath, `${sqlitePath}-wal`, `${sqlitePath}-journal`]) {
      const stat = lstatSync(candidate, { throwIfNoEntry: false });
      if (stat?.isFile()) total += BigInt(stat.size);
    }
    return total;
  };
  const scan = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        scan(fullPath);
      } else if (entry.isFile() && entry.name.endsWith('.sqlite')) {
        const bytes = familyBytes(fullPath);
        if (bytes > peak) peak = bytes;
      }
    }
  };
  for (const sub of ['server', 'workspaces', 'users']) {
    const path = join(root, sub);
    if (lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) scan(path);
  }
  return peak;
}

/** Check history separately from the owner's checks on tables and records. */
function restoreNeedsMigration(sqlite: Database.Database, scope: NativeMigrationScope): boolean {
  assertSupportedNativeLedger(sqlite, scope);
  const history = inspectNativeJournalPrefix(sqlite, scope, null);
  if (!history.ok) {
    throw tagMismatch(
      new BootConfigError(
        `migration_unsupported_${scope}`,
        `Invalid ${scope} migration history: ${history.kind}.`
      ),
      history.kind
    );
  }
  return !history.current;
}

function upgradePrivateDatabase(sqlite: Database.Database, scope: NativeMigrationScope): void {
  if (!restoreNeedsMigration(sqlite, scope)) return;
  applyNativeScopeMigrations(sqlite, scope);
  finishStagedWrite(sqlite, scope);
}

/** Bring only a private, unpublished copy to the schema used by restore readers and writers. */
export function upgradeRestoreCopy(path: string, scope: NativeMigrationScope): void {
  const sqlite = new Database(path, { fileMustExist: true });
  try {
    upgradePrivateDatabase(sqlite, scope);
  } finally {
    sqlite.close();
  }
}

/**
 * Copies one SQLite database and any committed WAL/journal sidecars into a private temporary
 * directory, verifies SQLite integrity without ever writing to the source directory (so read-only
 * disks are accepted), and runs `read` inside a `query_only = ON` read view.
 *
 * Only a verified missing or invalid file, a failed integrity check, or explicit record
 * rejection establishes damage. Access, copy and query failures stop the inspection.
 */
export async function withPrivateReadOnlyDatabase<T>(
  sourceDbPath: string,
  read: (tx: StorageReadTx) => T | Promise<T>,
  scratchParentDir: string = tmpdir(),
  restoreScope?: NativeMigrationScope
): Promise<T> {
  const files: { path: string; suffix: string; size: number }[] = [];
  for (const suffix of ['', '-wal', '-journal']) {
    const path = sourceDbPath + suffix;
    const stat = await restoreFileStat(path);
    if (!stat) {
      if (suffix) continue;
      throw new RestoreSourceUnreadableError('database: file is missing');
    }
    if (!stat.isFile()) {
      const subject = suffix ? `database ${suffix} sidecar` : 'database path';
      throw new RestoreSourceUnreadableError(`${subject} is not a regular file`);
    }
    if (!suffix && stat.size === 0)
      throw new RestoreSourceUnreadableError('database file is empty');
    await access(path, fsConstants.R_OK);
    files.push({ path, suffix, size: stat.size });
  }

  // Creating the private copy tree and copying bytes into it are local staging operations:
  // ENOSPC, EROFS, or destination permission errors must NOT be masked as an unreadable source.
  const inspectionRoot = await createPrivateTree(scratchParentDir, '.openkit-restore-ro-');
  const copiedPath = join(inspectionRoot, basename(sourceDbPath));
  let sqlite: Database.Database | undefined;
  try {
    for (const file of files) {
      await copyFileForCut({
        sourcePath: file.path,
        destinationPath: copiedPath + file.suffix,
        maxBytes: file.size,
      });
    }

    sqlite = new Database(copiedPath, {
      fileMustExist: true,
      readonly: !restoreScope && files.length === 1,
    });
    checkRestoreIntegrity(sqlite);
    if (restoreScope) upgradePrivateDatabase(sqlite, restoreScope);
    sqlite.pragma('query_only = ON');
    return await read(createStagingReadTx(sqlite));
  } finally {
    try {
      sqlite?.close();
    } finally {
      await removePrivateTree(inspectionRoot);
    }
  }
}

/**
 * Runs one atomic `ControlStore.write` transaction against a staged, stopped-server SQLite
 * database without altering its migration ledger, then checkpoints and returns it to clean
 * `DELETE` journal mode.
 */
export function withStagedDatabaseWrite<T>(
  stagedDbPath: string,
  scope: 'core' | 'workspace' | 'user' | 'nanohost',
  write: (tx: StorageWriteTx) => SyncValue<T>
): SyncValue<T> {
  const sqlite = new Database(stagedDbPath, { fileMustExist: true });
  try {
    sqlite.pragma('secure_delete = ON');
    const store = controlStoreFor(sqlite);
    const binding =
      scope === 'core'
        ? ({ ownerModule: 'Workspace', scope: 'core', allowedObjects: ['Workspace'] } as const)
        : undefined;
    const result = store.write(write, binding ? { binding } : undefined);
    finishStagedWrite(sqlite, scope);
    return result;
  } finally {
    sqlite.close();
  }
}

function finishStagedWrite(sqlite: Database.Database, scope: string): void {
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
    throw new Error(`Staged ${scope} database failed truncating WAL checkpoint.`);
  }
  if (sqlite.pragma('journal_mode = DELETE', { simple: true }) !== 'delete') {
    throw new Error(`Staged ${scope} database requires clean DELETE journal closure.`);
  }
  if (sqlite.pragma('integrity_check', { simple: true }) !== 'ok') {
    throw new Error(`Staged ${scope} database failed integrity check.`);
  }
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
