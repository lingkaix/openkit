import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import type Database from 'better-sqlite3';
import { BetterSQLiteSession } from 'drizzle-orm/better-sqlite3';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { SQLiteSyncDialect } from 'drizzle-orm/sqlite-core';
import { prepareAuditEventStatement } from '../audit-events.js';
import { BootConfigError } from '../config/mode.js';
import { configureOwnedSqlite } from './control-store-config.js';
import type { PreparedKnowledgeAuthorityTransfer } from './control-store-knowledge.js';
import type { CoreDb, UserDb, WorkspaceDb } from './db.js';
import type { StorageOwner, StorageUnavailable } from './storage-owner.js';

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
 * @param knowledgeTransfer Exact prepared initial Knowledge authority for a private fresh Workspace.
 * @throws BootConfigError when the journal is missing or fails to apply.
 */
export function applyScopedMigrations(
  scopedDb: UserDb | WorkspaceDb | { readonly scope: 'app'; readonly sqlite: SetupDb['sqlite'] },
  knowledgeTransfer?: PreparedKnowledgeAuthorityTransfer
): void {
  applyNativeScopeMigrations(scopedDb.sqlite, scopedDb.scope, undefined, knowledgeTransfer);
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
 * @param knowledgeTransfer Prepared immutable facts bound to this exact Workspace connection.
 * @throws BootConfigError when the journal or a referenced SQL file is missing, the baseline hash does not match, or apply fails.
 */
export function applyNativeScopeMigrations(
  sqlite: Database.Database,
  scope: NativeMigrationScope,
  migrationsFolder = findMigrationsFolder(scope),
  knowledgeTransfer?: PreparedKnowledgeAuthorityTransfer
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
    if (
      knowledgeTransfer &&
      (scope !== 'workspace' ||
        knowledgeTransfer.workspaceDb.scope !== 'workspace' ||
        knowledgeTransfer.workspaceDb.sqlite !== sqlite ||
        knowledgeTransfer.heads.length === 0 ||
        statements.length === 0 ||
        !sqlite.open ||
        sqlite.inTransaction)
    ) {
      failure =
        'Initial Knowledge authority requires its exact fresh Workspace baseline transaction.';
      throw new BootConfigError('migration_failed', failure);
    }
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
        if (knowledgeTransfer && statement && statementIndex === statements.length) {
          // The complete fresh baseline, original head and initial Audits share
          // Drizzle's transaction and ledger publication. Immutable bytes precede SQL.
          // No asynchronous work, separate transaction or file mutation is allowed.
          if (!sqlite.inTransaction || !knowledgeTransfer)
            throw new TypeError('Knowledge authority transfer is outside its native transaction.');
          const existing = sqlite
            .prepare(`SELECT 1 FROM knowledge_notebook_heads
                      UNION ALL SELECT 1 FROM knowledge_notebook_proposals LIMIT 1`)
            .get();
          if (existing)
            throw new TypeError(
              'Knowledge authority transfer cannot replace existing native authority.'
            );
          const insertHead = sqlite.prepare(
            `INSERT INTO knowledge_notebook_heads (workspace_id, knowledge_base_id, record_json)
             VALUES (?, ?, ?)`
          );
          const insertProposal = sqlite.prepare(
            `INSERT INTO knowledge_notebook_proposals
               (workspace_id, knowledge_base_id, proposal_id, record_json, reviews_json)
             VALUES (?, ?, ?, ?, ?)`
          );
          for (const head of knowledgeTransfer.heads) {
            const applied = insertHead.run(
              knowledgeTransfer.workspaceDb.workspaceId,
              head.knowledgeBaseId,
              head.recordJson
            );
            if (applied.changes !== 1)
              throw new TypeError('Knowledge authority transfer refused its original head.');
          }
          for (const event of knowledgeTransfer.initialAudits ?? []) {
            const audit = prepareAuditEventStatement(event);
            if (sqlite.prepare(audit.sql).run(...audit.parameters).changes !== 1)
              throw new TypeError('Knowledge initialization Audit was not committed.');
          }
          for (const proposal of knowledgeTransfer.proposals) {
            const applied = insertProposal.run(
              knowledgeTransfer.workspaceDb.workspaceId,
              proposal.knowledgeBaseId,
              proposal.proposalId,
              proposal.recordJson,
              proposal.reviewsJson
            );
            if (applied.changes !== 1)
              throw new TypeError('Knowledge authority transfer refused its original Proposal.');
          }
        }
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

/** Extracts only a bounded SQLite code, never native SQL, parameters or error text. */
function migrationSqliteCode(error: unknown): string {
  for (let depth = 0; depth < 4 && error && typeof error === 'object'; depth += 1) {
    const { code, cause } = error as { code?: unknown; cause?: unknown };
    if (typeof code === 'string' && /^SQLITE_[A-Z0-9_]{1,60}$/.test(code)) return code;
    error = cause;
  }
  return 'unavailable';
}
