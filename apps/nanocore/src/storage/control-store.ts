import { existsSync, realpathSync, statSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import type { CoreObjectName, CoreOwnerModuleId } from '@openkit/protocol';
import type Database from 'better-sqlite3';
import {
  CONTROL_STORE_BUDGET,
  type ControlCheckpoint,
  type ControlStoreBudget,
  type ControlStoreBusyCheckpointProgress,
  type ControlStoreBusyDiagnostic,
  ControlStoreBusyError,
  type ControlStoreBusyLimitingCondition,
  ControlStoreNoSpaceError,
  type ControlStorePressure,
  configureOwnedSqlite,
  controlStoreBusyMessage,
  controlStoreDriverFailure,
} from './control-store-config.js';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import {
  type AbsoluteMonotonicDeadline,
  clampRemainingMs,
  hasRemainingTime,
} from './core-write-time.js';

export {
  CONTROL_STORE_BUDGET,
  type ControlCheckpoint,
  type ControlStoreBudget,
  type ControlStoreBusyCheckpointProgress,
  type ControlStoreBusyDiagnostic,
  ControlStoreBusyError,
  type ControlStoreBusyLimitingCondition,
  ControlStoreNoSpaceError,
  type ControlStorePressure,
  configureOwnedSqlite,
  controlStoreBusyMessage,
  controlStoreDriverFailure,
};

/** Excludes Promise / thenable values from synchronous SQLite callback return types (A-STO-10/12). */
export type SyncValue<T> = T extends PromiseLike<unknown> ? never : T;

/** Rejects async functions even when a callback signature allows `void` (CR-STORAGE-INV-1222 #3). */
export type RejectAsync<TFn> = TFn extends (...args: never[]) => PromiseLike<unknown> ? never : TFn;

/** Runtime detector for Promises or custom thenables returned from synchronous SQLite callbacks. */
export function isThenable(value: unknown): boolean {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    'then' in value &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

/** Throws if a synchronous SQLite callback returned a Promise or thenable. */
export function assertSynchronousValue(value: unknown): void {
  if (isThenable(value)) {
    throw new Error('Control database callbacks must be synchronous.');
  }
}

/** Result metadata returned by one restricted write statement execution. */
export interface StorageStatementRunResult {
  readonly changes: number;
  readonly lastInsertRowid: number | bigint;
}

/**
 * Expiring, transaction-bound read-only SQLite view (CR-STORAGE-INV-1222 #3).
 *
 * Exposes no raw connection, no `exec`, no `pragma`, no `transaction`, and no `Statement` object.
 * Every statement is verified `stmt.readonly === true` before execution and rejected after the
 * enclosing snapshot ends.
 */
export interface StorageReadTx {
  readonly get: <TRow = unknown>(sql: string, ...params: unknown[]) => TRow | undefined;
  readonly all: <TRow = unknown>(sql: string, ...params: unknown[]) => TRow[];
}

/**
 * Expiring, transaction-bound write participant view (CR-STORAGE-INV-1222 #3).
 *
 * Participates strictly inside `ControlStore.write`'s single `BEGIN IMMEDIATE ... COMMIT`
 * transaction. Transaction control (`BEGIN`/`COMMIT`/`ROLLBACK`/`SAVEPOINT`/`RELEASE`),
 * connection settings (`PRAGMA`), cross-database attachment (`ATTACH`/`DETACH`), and `VACUUM`
 * are forbidden before compilation/execution. Any escaped or post-abort call throws immediately.
 */
export interface StorageWriteTx extends StorageReadTx {
  readonly run: (sql: string, ...params: unknown[]) => StorageStatementRunResult;
}

/** Closed set of SQLite database ownership scopes served by the single storage worker. */
export type StorageScope = 'core' | 'workspace' | 'user' | 'app' | 'nanohost' | 'server-knowledge';

/** Owner and object binding attached by the sealed registry to an active write transaction. */
export interface StorageTxBinding {
  readonly ownerModule: CoreOwnerModuleId;
  readonly scope: StorageScope;
  readonly allowedObjects?: readonly CoreObjectName[] | undefined;
  /** The operation may change the tables of its database with `changeTables`. */
  readonly changesTables?: boolean | undefined;
}

/** SQLite primitive parameter types permitted in runner-generated protected statements. */
export type SqlPrimitive = string | number | bigint | Uint8Array | null;

/** Exclusive runner write actions permitted on protected tables (DELETE is never permitted). */
export type RunnerWriteAction = 'INSERT' | 'UPDATE';

/** Narrow per-statement table/action permit opened ONLY around one fixed runner statement. */
export interface RunnerWritePermit {
  readonly table: string;
  readonly action: RunnerWriteAction;
}

interface ConnectionBarrier {
  readonly protectedTables: ReadonlySet<string>;
  readonly getActivePermits: () => readonly RunnerWritePermit[] | null;
  readonly setActivePermits: (permits: readonly RunnerWritePermit[] | null) => void;
  readonly isReceiptDeletePermitted: () => boolean;
  readonly setReceiptDeletePermitted: (permitted: boolean) => void;
}

interface InternalTxState {
  readonly sqlite: Database.Database;
  readonly mode: 'read' | 'write';
  readonly barrier: ConnectionBarrier | null;
  expired: boolean;
  aborted: boolean;
  mutationCount: number;
  binding?: StorageTxBinding | undefined;
  /** Turns whose event stream grew in this transaction. */
  readonly grownTurnStreams: Set<string>;
  readonly readOnlyView: StorageReadTx;
}

const TX_STATE = Symbol('ControlStore.txState');

interface BrandedTx {
  readonly [TX_STATE]: InternalTxState;
}

/** Leading SQL verbs forbidden inside every participant callback (no raw tx/connection/DDL control). */
const FORBIDDEN_PARTICIPANT_SQL_VERBS = new Set([
  'BEGIN',
  'COMMIT',
  'END',
  'ROLLBACK',
  'SAVEPOINT',
  'RELEASE',
  'PRAGMA',
  'ATTACH',
  'DETACH',
  'VACUUM',
  'REINDEX',
  'CREATE',
  'DROP',
  'ALTER',
]);

/** Internal barrier identifiers forbidden in participant SQL so handlers cannot touch barrier internals. */
const FORBIDDEN_GUARD_IDENTIFIERS = /_openkit_lp_|_openkit_lifecycle_guard|_openkit_lg_/i;

/**
 * Protected-relation inventory across all stores (CR-LIFECYCLE-ENF-1222 Cut 1).
 *
 * Owner SQL receives ZERO INSERT/UPDATE/DELETE authority on every table in this inventory:
 * - Bound stateful lifecycle tables (`pending_requests`, `control_turns`, `control_product_entries` in full)
 * - Reserved unbound lifecycle tables (`workspace_registry`, `nanohost_runtime_targets`,
 *   `sandbox_runtime_records`, `sandbox_participants`, `worker_storage_bindings`,
 *   `goals`, `goal_card_tasks`, `control_threads`)
 * - Success evidence & receipt tables (`lifecycle_original_commits`, `idempotency_requests`)
 */
export const PROTECTED_LIFECYCLE_TABLES: readonly string[] = Object.freeze([
  'pending_requests',
  'control_turns',
  'control_product_entries',
  'workspace_registry',
  'nanohost_runtime_targets',
  'sandbox_runtime_records',
  'sandbox_participants',
  'worker_storage_bindings',
  'goals',
  'goal_card_tasks',
  'control_threads',
  'lifecycle_original_commits',
  'idempotency_requests',
]);

const PROTECTED_LIFECYCLE_TABLE_SET: ReadonlySet<string> = new Set(PROTECTED_LIFECYCLE_TABLES);

function normalizeTriggerSql(sql: string): string {
  return sql.replace(/[`"]/g, '').replace(/\s+/g, ' ').replace(/;\s*$/, '').trim();
}

/**
 * Audited main-schema maintenance triggers permitted on protected tables (CR-LIFECYCLE-ENF-1222 Cut 2).
 * Verified by BOTH `(table, name)` AND exact normalized SQL definition; any unknown or tampered
 * main trigger attached to a protected table fails closed on connection admission.
 */
const AUDITED_PROTECTED_MAIN_TRIGGERS: ReadonlyMap<string, ReadonlyMap<string, string>> = new Map([
  [
    'control_product_entries',
    new Map([
      [
        'control_product_read_index_insert',
        normalizeTriggerSql(
          `CREATE TRIGGER control_product_read_index_insert AFTER INSERT ON control_product_entries BEGIN
             UPDATE control_product_entries SET is_current=0 WHERE kind=NEW.kind AND id=NEW.id AND is_current=1;
             UPDATE control_product_entries SET is_current=1,
               turn_admission_order=(SELECT admission_order FROM control_turns WHERE id=NEW.turn_id),
               item_order=(SELECT sequence FROM control_product_entries WHERE kind=NEW.kind AND id=NEW.id AND revision=1)
               WHERE rowid=NEW.rowid;
           END`
        ),
      ],
    ]),
  ],
  [
    'control_turns',
    new Map([
      [
        'control_turns_assign_admission_order',
        normalizeTriggerSql(
          `CREATE TRIGGER control_turns_assign_admission_order AFTER INSERT ON control_turns
           WHEN NEW.admission_order = 0
           BEGIN
             UPDATE control_turns SET admission_order = (SELECT max(admission_order) + 1 FROM control_turns) WHERE id = NEW.id;
           END`
        ),
      ],
      [
        'control_turns_keep_admission_order',
        normalizeTriggerSql(
          `CREATE TRIGGER control_turns_keep_admission_order BEFORE UPDATE OF admission_order ON control_turns
           WHEN OLD.admission_order > 0 AND NEW.admission_order != OLD.admission_order
           BEGIN
             SELECT RAISE(ABORT, 'Turn admission order is immutable');
           END`
        ),
      ],
      [
        'control_turns_read_order_delete',
        normalizeTriggerSql(
          `CREATE TRIGGER control_turns_read_order_delete AFTER DELETE ON control_turns BEGIN
             UPDATE control_turns SET thread_read_order=thread_read_order-1 WHERE thread_id=OLD.thread_id AND thread_read_order>OLD.thread_read_order;
           END`
        ),
      ],
      [
        'control_turns_read_order_insert',
        normalizeTriggerSql(
          `CREATE TRIGGER control_turns_read_order_insert AFTER INSERT ON control_turns BEGIN
             UPDATE control_turns SET thread_read_order=(SELECT coalesce(max(thread_read_order),0)+1 FROM control_turns WHERE thread_id=NEW.thread_id AND id<>NEW.id) WHERE id=NEW.id;
           END`
        ),
      ],
    ]),
  ],
  [
    'pending_requests',
    new Map([
      [
        'pending_requests_goal_scope_insert',
        normalizeTriggerSql(
          `CREATE TRIGGER pending_requests_goal_scope_insert AFTER INSERT ON pending_requests BEGIN
             UPDATE pending_requests SET read_goal_id=(SELECT goal_id FROM goals WHERE thread_id=NEW.thread_id UNION ALL SELECT goal_id FROM goal_card_tasks WHERE thread_id=NEW.thread_id LIMIT 1) WHERE request_id=NEW.request_id;
           END`
        ),
      ],
      [
        'pending_requests_goal_scope_update',
        normalizeTriggerSql(
          `CREATE TRIGGER pending_requests_goal_scope_update AFTER UPDATE OF thread_id ON pending_requests BEGIN
             UPDATE pending_requests SET read_goal_id=(SELECT goal_id FROM goals WHERE thread_id=NEW.thread_id UNION ALL SELECT goal_id FROM goal_card_tasks WHERE thread_id=NEW.thread_id LIMIT 1) WHERE request_id=NEW.request_id;
           END`
        ),
      ],
    ]),
  ],
  [
    'goals',
    new Map([
      [
        'goals_attention_scope_delete',
        normalizeTriggerSql(
          `CREATE TRIGGER goals_attention_scope_delete AFTER DELETE ON goals BEGIN
             UPDATE pending_requests SET read_goal_id=(SELECT goal_id FROM goals WHERE thread_id=pending_requests.thread_id UNION ALL SELECT goal_id FROM goal_card_tasks WHERE thread_id=pending_requests.thread_id LIMIT 1) WHERE thread_id=OLD.thread_id;
             UPDATE artifact_reviews SET read_goal_id=(SELECT goal_id FROM goals WHERE thread_id=artifact_reviews.source_thread_id UNION ALL SELECT goal_id FROM goal_card_tasks WHERE thread_id=artifact_reviews.source_thread_id LIMIT 1) WHERE source_thread_id=OLD.thread_id;
           END`
        ),
      ],
      [
        'goals_attention_scope_insert',
        normalizeTriggerSql(
          `CREATE TRIGGER goals_attention_scope_insert AFTER INSERT ON goals BEGIN
             UPDATE pending_requests SET read_goal_id=(SELECT goal_id FROM goals WHERE thread_id=pending_requests.thread_id UNION ALL SELECT goal_id FROM goal_card_tasks WHERE thread_id=pending_requests.thread_id LIMIT 1) WHERE thread_id=NEW.thread_id;
             UPDATE artifact_reviews SET read_goal_id=(SELECT goal_id FROM goals WHERE thread_id=artifact_reviews.source_thread_id UNION ALL SELECT goal_id FROM goal_card_tasks WHERE thread_id=artifact_reviews.source_thread_id LIMIT 1) WHERE source_thread_id=NEW.thread_id;
           END`
        ),
      ],
    ]),
  ],
  [
    'goal_card_tasks',
    new Map([
      [
        'goal_card_tasks_attention_scope_delete',
        normalizeTriggerSql(
          `CREATE TRIGGER goal_card_tasks_attention_scope_delete AFTER DELETE ON goal_card_tasks BEGIN
             UPDATE pending_requests SET read_goal_id=(SELECT goal_id FROM goals WHERE thread_id=pending_requests.thread_id UNION ALL SELECT goal_id FROM goal_card_tasks WHERE thread_id=pending_requests.thread_id LIMIT 1) WHERE thread_id=OLD.thread_id;
             UPDATE artifact_reviews SET read_goal_id=(SELECT goal_id FROM goals WHERE thread_id=artifact_reviews.source_thread_id UNION ALL SELECT goal_id FROM goal_card_tasks WHERE thread_id=artifact_reviews.source_thread_id LIMIT 1) WHERE source_thread_id=OLD.thread_id;
           END`
        ),
      ],
      [
        'goal_card_tasks_attention_scope_insert',
        normalizeTriggerSql(
          `CREATE TRIGGER goal_card_tasks_attention_scope_insert AFTER INSERT ON goal_card_tasks BEGIN
             UPDATE pending_requests SET read_goal_id=(SELECT goal_id FROM goals WHERE thread_id=pending_requests.thread_id UNION ALL SELECT goal_id FROM goal_card_tasks WHERE thread_id=pending_requests.thread_id LIMIT 1) WHERE thread_id=NEW.thread_id;
             UPDATE artifact_reviews SET read_goal_id=(SELECT goal_id FROM goals WHERE thread_id=artifact_reviews.source_thread_id UNION ALL SELECT goal_id FROM goal_card_tasks WHERE thread_id=artifact_reviews.source_thread_id LIMIT 1) WHERE source_thread_id=NEW.thread_id;
           END`
        ),
      ],
    ]),
  ],
]);

/** Audits every `main` trigger attached to a protected table against the reviewed baseline definitions. */
function auditProtectedMainTriggers(sqlite: Database.Database): void {
  const triggers = sqlite
    .prepare(`SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'trigger'`)
    .all() as Array<{
    readonly name: string;
    readonly tbl_name: string;
    readonly sql: string | null;
  }>;
  for (const trigger of triggers) {
    if (!PROTECTED_LIFECYCLE_TABLE_SET.has(trigger.tbl_name)) continue;
    const expectedByName = AUDITED_PROTECTED_MAIN_TRIGGERS.get(trigger.tbl_name);
    const expectedSql = expectedByName?.get(trigger.name);
    if (!expectedSql || !trigger.sql || normalizeTriggerSql(trigger.sql) !== expectedSql) {
      throw new ControlStoreWorkerError('integrity', 'not-committed');
    }
  }
}

/**
 * Installs ONE blanket mechanical write barrier on all existing protected `main` tables
 * (CR-LIFECYCLE-ENF-1222 Cuts 1 & 2).
 *
 * Registers a connection-private, non-deterministic read-only SQLite scalar function
 * `_openkit_lp_allow(table, action)` backed by closure-private permit state that SQL cannot set.
 * Default closed (`null` -> `0`). Every `BEFORE INSERT`, `BEFORE UPDATE`, and `BEFORE DELETE` on a
 * protected table aborts before conflict resolution unless the runner explicitly opened the exact
 * `(table, action)` permit around ONE fixed runner statement. `DELETE` is never permitted.
 */
function installConnectionLifecycleBarrier(sqlite: Database.Database): ConnectionBarrier {
  auditProtectedMainTriggers(sqlite);

  let activePermits: readonly RunnerWritePermit[] | null = null;
  let receiptDeletePermitted = false;
  sqlite.function(
    '_openkit_lp_allow',
    { deterministic: false, varargs: false },
    (table: unknown, action: unknown): number => {
      if (typeof table !== 'string' || typeof action !== 'string') return 0;
      if (action === 'DELETE') {
        // S3 §4.5 #4: ONLY the private runner receipt-pruning statement may delete from
        // `idempotency_requests`. No other table (including `lifecycle_original_commits`) is
        // ever permitted a DELETE through this barrier.
        return table === 'idempotency_requests' && receiptDeletePermitted ? 1 : 0;
      }
      if (activePermits === null) return 0;
      if (action !== 'INSERT' && action !== 'UPDATE') return 0;
      for (const permit of activePermits) {
        if (permit.table === table && permit.action === action) {
          return 1;
        }
      }
      return 0;
    }
  );

  const existingTables = new Set(
    (
      sqlite.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as Array<{
        readonly name: string;
      }>
    ).map((r) => r.name)
  );
  const protectedTables = new Set<string>();
  for (const table of PROTECTED_LIFECYCLE_TABLES) {
    if (!existingTables.has(table)) continue;
    protectedTables.add(table);
    sqlite.exec(
      `CREATE TEMP TRIGGER IF NOT EXISTS "_openkit_lp_ins_${table}"
       BEFORE INSERT ON main."${table}"
       WHEN _openkit_lp_allow('${table}', 'INSERT') != 1
       BEGIN
         SELECT RAISE(ABORT, 'LIFECYCLE_BARRIER:${table}:INSERT');
       END`
    );
    sqlite.exec(
      `CREATE TEMP TRIGGER IF NOT EXISTS "_openkit_lp_upd_${table}"
       BEFORE UPDATE ON main."${table}"
       WHEN _openkit_lp_allow('${table}', 'UPDATE') != 1
       BEGIN
         SELECT RAISE(ABORT, 'LIFECYCLE_BARRIER:${table}:UPDATE');
       END`
    );
    sqlite.exec(
      `CREATE TEMP TRIGGER IF NOT EXISTS "_openkit_lp_del_${table}"
       BEFORE DELETE ON main."${table}"
       WHEN _openkit_lp_allow('${table}', 'DELETE') != 1
       BEGIN
         SELECT RAISE(ABORT, 'LIFECYCLE_BARRIER:${table}:DELETE');
       END`
    );
  }

  return {
    protectedTables,
    getActivePermits: () => activePermits,
    setActivePermits: (permits) => {
      activePermits = permits;
    },
    isReceiptDeletePermitted: () => receiptDeletePermitted,
    setReceiptDeletePermitted: (permitted) => {
      receiptDeletePermitted = permitted;
    },
  };
}

/** Extracts the leading SQL keyword after skipping whitespace and SQL comments. */
function leadingSqlVerb(sql: string): string {
  let index = 0;
  const len = sql.length;
  while (index < len) {
    const ch = sql[index]!;
    if (ch <= ' ') {
      index += 1;
      continue;
    }
    if (ch === '-' && sql[index + 1] === '-') {
      const nl = sql.indexOf('\n', index + 2);
      index = nl === -1 ? len : nl + 1;
      continue;
    }
    if (ch === '/' && sql[index + 1] === '*') {
      const end = sql.indexOf('*/', index + 2);
      index = end === -1 ? len : end + 2;
      continue;
    }
    break;
  }
  const start = index;
  while (index < len) {
    const code = sql.charCodeAt(index);
    if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95) {
      index += 1;
    } else {
      break;
    }
  }
  return sql.slice(start, index).toUpperCase();
}

function assertParticipantSqlAllowed(sql: string): void {
  if (typeof sql !== 'string' || sql.trim().length === 0) {
    throw new ControlStoreWorkerError('invalid-request', 'not-committed');
  }
  if (FORBIDDEN_GUARD_IDENTIFIERS.test(sql)) {
    throw new ControlStoreWorkerError('invalid-request', 'not-committed');
  }
  const verb = leadingSqlVerb(sql);
  if (!verb || FORBIDDEN_PARTICIPANT_SQL_VERBS.has(verb)) {
    throw new ControlStoreWorkerError('invalid-request', 'not-committed');
  }
}

function assertTxStateAlive(state: InternalTxState): void {
  if (state.expired || state.aborted || !state.sqlite.open || !state.sqlite.inTransaction) {
    throw new ControlStoreWorkerError('precondition', 'not-committed');
  }
}

function createReadOnlyView(state: InternalTxState): StorageReadTx {
  const executeRead = (method: 'get' | 'all', sql: string, params: readonly unknown[]): unknown => {
    assertTxStateAlive(state);
    try {
      assertParticipantSqlAllowed(sql);
      const stmt = state.sqlite.prepare(sql);
      if (!stmt.readonly) {
        throw new ControlStoreWorkerError('invalid-request', 'not-committed');
      }
      const result = method === 'get' ? stmt.get(...params) : stmt.all(...params);
      if (!state.sqlite.inTransaction) {
        state.aborted = true;
        state.expired = true;
        throw new ControlStoreWorkerError('sql-failed', 'not-committed');
      }
      return result;
    } catch (error) {
      // Any statement failure (including SQLite constraint/runtime errors) ends the transaction;
      // handlers cannot catch it and still commit partial work (CR-STORAGE-INV-1222 #3, A4).
      state.aborted = true;
      throw error;
    }
  };
  const view: StorageReadTx & BrandedTx = {
    get: <TRow = unknown>(sql: string, ...params: unknown[]): TRow | undefined =>
      executeRead('get', sql, params) as TRow | undefined,
    all: <TRow = unknown>(sql: string, ...params: unknown[]): TRow[] =>
      executeRead('all', sql, params) as TRow[],
    [TX_STATE]: state,
  };
  return Object.freeze(view);
}

function createWriteTx(
  sqlite: Database.Database,
  barrier: ConnectionBarrier,
  binding?: StorageTxBinding
): { readonly tx: StorageWriteTx; readonly state: InternalTxState } {
  const state: InternalTxState = {
    sqlite,
    mode: 'write',
    barrier,
    expired: false,
    aborted: false,
    mutationCount: 0,
    grownTurnStreams: new Set(),
    binding,
    readOnlyView: undefined as unknown as StorageReadTx,
  };
  const readOnlyView = createReadOnlyView(state);
  (state as { readOnlyView: StorageReadTx }).readOnlyView = readOnlyView;

  const tx: StorageWriteTx & BrandedTx = {
    get: readOnlyView.get,
    all: readOnlyView.all,
    run: (sql: string, ...params: unknown[]): StorageStatementRunResult => {
      assertTxStateAlive(state);
      try {
        assertParticipantSqlAllowed(sql);
        const stmt = sqlite.prepare(sql);
        const info = stmt.run(...params);
        state.mutationCount += info.changes;
        if (!sqlite.inTransaction) {
          // SQLite exited the transaction (e.g., ON CONFLICT ROLLBACK or engine abort).
          // Never allow subsequent statements to run in autocommit mode.
          state.aborted = true;
          state.expired = true;
          throw new ControlStoreWorkerError('sql-failed', 'not-committed');
        }
        return { changes: info.changes, lastInsertRowid: info.lastInsertRowid };
      } catch (error) {
        // Any statement failure (including SQLITE_CONSTRAINT_*, LIFECYCLE_BARRIER aborts, syntax
        // errors, or forbidden commands) poisons the enclosing transaction immediately (A4).
        state.aborted = true;
        throw error;
      }
    },
    [TX_STATE]: state,
  };
  return { tx: Object.freeze(tx), state };
}

function createReadTx(sqlite: Database.Database): {
  readonly tx: StorageReadTx;
  readonly state: InternalTxState;
} {
  const state: InternalTxState = {
    sqlite,
    mode: 'read',
    barrier: null,
    expired: false,
    aborted: false,
    mutationCount: 0,
    grownTurnStreams: new Set(),
    readOnlyView: undefined as unknown as StorageReadTx,
  };
  const readOnlyView = createReadOnlyView(state);
  (state as { readOnlyView: StorageReadTx }).readOnlyView = readOnlyView;
  return { tx: readOnlyView, state };
}

function readInternalTxState(tx: unknown): InternalTxState | undefined {
  if (tx === null || typeof tx !== 'object') return undefined;
  return (tx as Partial<BrandedTx>)[TX_STATE];
}

/** Verifies `tx` is an active write participant created by `ControlStore.write`. */
export function isActiveStorageWriteTx(tx: unknown): tx is StorageWriteTx {
  const state = readInternalTxState(tx);
  return (
    state !== undefined &&
    state.mode === 'write' &&
    !state.expired &&
    !state.aborted &&
    state.sqlite.open &&
    state.sqlite.inTransaction
  );
}

/** Asserts `tx` is still an active, unaborted write transaction participant. */
export function assertStorageTxAlive(tx: StorageWriteTx): void {
  const state = readInternalTxState(tx);
  if (!state || state.mode !== 'write') {
    throw new ControlStoreWorkerError('precondition', 'not-committed');
  }
  assertTxStateAlive(state);
}

const TABLE_CHANGE =
  /^\s*(CREATE\s+(TABLE|(UNIQUE\s+)?INDEX)|ALTER\s+TABLE|DROP\s+(TABLE|INDEX))\s/i;

/**
 * Changes tables inside the transaction of an operation that declares `changesTables`.
 *
 * SQLite undoes these statements together with every other effect when the transaction does not
 * commit. References between tables are checked at the commit, so a table can be rebuilt.
 */
export function changeTables(tx: StorageWriteTx, statements: readonly string[]): void {
  const state = readInternalTxState(tx);
  if (!state || state.binding?.changesTables !== true)
    throw new ControlStoreWorkerError('invalid-request', 'not-committed');
  assertTxStateAlive(state);
  try {
    state.sqlite.pragma('defer_foreign_keys = ON');
    for (const sql of statements) {
      if (!TABLE_CHANGE.test(sql) || FORBIDDEN_GUARD_IDENTIFIERS.test(sql))
        throw new ControlStoreWorkerError('invalid-request', 'not-committed');
      state.sqlite.prepare(sql).run();
    }
    assertTxStateAlive(state);
  } catch (error) {
    state.aborted = true;
    throw error;
  }
}

/** Reads the registry-attached owner/scope/object binding for an active write transaction. */
export function getStorageTxBinding(tx: StorageWriteTx): StorageTxBinding | undefined {
  return readInternalTxState(tx)?.binding;
}

/** Notes that a Turn's event stream grew, so that the committed write can wake its live readers. */
export function noteGrownTurnStream(tx: StorageWriteTx, turnId: string): void {
  readInternalTxState(tx)?.grownTurnStreams.add(turnId);
}

/** Turns whose event stream grew in this transaction. */
export function grownTurnStreams(tx: StorageWriteTx): readonly string[] {
  return [...(readInternalTxState(tx)?.grownTurnStreams ?? [])];
}

/** Attaches registry-owned metadata to an active write transaction (once per write). */
export function bindStorageTxOwner(tx: StorageWriteTx, binding: StorageTxBinding): void {
  const state = readInternalTxState(tx);
  if (!state || state.mode !== 'write') {
    throw new ControlStoreWorkerError('precondition', 'not-committed');
  }
  if (state.binding) {
    throw new ControlStoreWorkerError('precondition', 'not-committed');
  }
  state.binding = Object.freeze({
    ownerModule: binding.ownerModule,
    scope: binding.scope,
    ...(binding.allowedObjects
      ? { allowedObjects: Object.freeze([...binding.allowedObjects]) }
      : {}),
  });
}

/**
 * Poisons the active write transaction after a failed required step (CR-STORAGE-INV-1222 #3).
 * Even if an enclosing handler catches the thrown error, no further statements can execute and
 * `ControlStore.write` forces rollback rather than committing partial state.
 */
export function markStorageTxAborted(tx: StorageWriteTx): void {
  const state = readInternalTxState(tx);
  if (!state || state.mode !== 'write') return;
  state.aborted = true;
}

/** Returns a read-only participant view sharing the exact lifetime and abort token of `tx`. */
export function asReadOnlyTx(tx: StorageWriteTx): StorageReadTx {
  const state = readInternalTxState(tx);
  if (!state) {
    throw new ControlStoreWorkerError('precondition', 'not-committed');
  }
  return state.readOnlyView;
}

function materializeSqlPrimitives(params: readonly SqlPrimitive[]): SqlPrimitive[] {
  const out: SqlPrimitive[] = new Array(params.length);
  for (let i = 0; i < params.length; i += 1) {
    const value = params[i];
    if (
      value !== null &&
      typeof value !== 'string' &&
      typeof value !== 'number' &&
      typeof value !== 'bigint' &&
      !(value instanceof Uint8Array)
    ) {
      throw new ControlStoreWorkerError('invalid-request', 'not-committed');
    }
    if (typeof value === 'number' && !Number.isFinite(value)) {
      throw new ControlStoreWorkerError('invalid-request', 'not-committed');
    }
    out[i] = value;
  }
  return out;
}

/**
 * Internal Database-only helper: reports whether `table` exists in `main` and is protected by the
 * connection's blanket write barrier.
 */
export function isProtectedTableOnTx(tx: StorageWriteTx, table: string): boolean {
  const state = readInternalTxState(tx);
  return (
    state !== undefined &&
    state.mode === 'write' &&
    state.barrier !== null &&
    state.barrier.protectedTables.has(table)
  );
}

/**
 * Internal Database-only helper (CR-LIFECYCLE-ENF-1222 Cut 2): executes ONE fixed runner-generated
 * protected DML statement with already-materialized primitive parameters.
 *
 * Sets the narrow `(table, action)` connection-private permit ONLY around that single `stmt.run`,
 * with ZERO owner callbacks or SQL inside, and unconditionally clears the permit in `finally`.
 * Never grants `DELETE`. Never exposed on `StorageWriteTx` or any port outside `Database`.
 */
export function executeRunnerStatement(
  tx: StorageWriteTx,
  permits: readonly RunnerWritePermit[],
  sql: string,
  params: readonly SqlPrimitive[]
): StorageStatementRunResult {
  const state = readInternalTxState(tx);
  if (!state || state.mode !== 'write' || !state.barrier) {
    throw new ControlStoreWorkerError('precondition', 'not-committed');
  }
  assertTxStateAlive(state);
  if (state.barrier.getActivePermits() !== null) {
    state.aborted = true;
    throw new ControlStoreWorkerError('precondition', 'not-committed');
  }
  if (!Array.isArray(permits) || permits.length === 0) {
    state.aborted = true;
    throw new ControlStoreWorkerError('precondition', 'not-committed');
  }
  for (const permit of permits) {
    if (
      (permit.action !== 'INSERT' && permit.action !== 'UPDATE') ||
      !state.barrier.protectedTables.has(permit.table)
    ) {
      state.aborted = true;
      throw new ControlStoreWorkerError('precondition', 'not-committed');
    }
  }
  const materialized = materializeSqlPrimitives(params);
  try {
    const stmt = state.sqlite.prepare(sql);
    state.barrier.setActivePermits(permits);
    let info: Database.RunResult;
    try {
      info = stmt.run(...materialized);
    } finally {
      state.barrier.setActivePermits(null);
    }
    state.mutationCount += info.changes;
    if (!state.sqlite.inTransaction) {
      state.aborted = true;
      state.expired = true;
      throw new ControlStoreWorkerError('sql-failed', 'not-committed');
    }
    return { changes: info.changes, lastInsertRowid: info.lastInsertRowid };
  } catch (error) {
    state.aborted = true;
    throw error;
  }
}

/**
 * Private runner-only parameterized DELETE on `idempotency_requests` (S3 §4.5 #4).
 *
 * Accepts NO arbitrary SQL and NO table name. Opens the narrow `idempotency_requests` DELETE
 * permit ONLY around the single fixed `stmt.run`, clears it unconditionally in `finally`, and
 * marks the transaction aborted on any failure so the permit can never be reused after error.
 */
/**
 * Runs a fixed runner-owned idempotency receipt cleanup callback under the exclusive
 * `receiptDeletePermitted` barrier (S3 §4.5). Only `core-write-operation-table.ts` (the single
 * writer of `idempotency_requests`) calls this helper to execute the fixed DELETE statement.
 */
export function runUnderRunnerReceiptDeleteBarrier(
  tx: StorageWriteTx,
  runDelete: (sqlite: Database.Database) => Database.RunResult
): StorageStatementRunResult {
  const state = readInternalTxState(tx);
  if (!state || state.mode !== 'write' || !state.barrier) {
    throw new ControlStoreWorkerError('precondition', 'not-committed');
  }
  assertTxStateAlive(state);
  if (
    state.barrier.getActivePermits() !== null ||
    state.barrier.isReceiptDeletePermitted() ||
    !state.barrier.protectedTables.has('idempotency_requests')
  ) {
    state.aborted = true;
    throw new ControlStoreWorkerError('precondition', 'not-committed');
  }
  try {
    state.barrier.setReceiptDeletePermitted(true);
    let info: Database.RunResult;
    try {
      info = runDelete(state.sqlite);
    } finally {
      state.barrier.setReceiptDeletePermitted(false);
    }
    state.mutationCount += info.changes;
    if (!state.sqlite.inTransaction) {
      state.aborted = true;
      state.expired = true;
      throw new ControlStoreWorkerError('sql-failed', 'not-committed');
    }
    return { changes: info.changes, lastInsertRowid: info.lastInsertRowid };
  } catch (error) {
    state.aborted = true;
    throw error;
  }
}

/** Options bounding one synchronous single-file write transaction inside `ControlStore.write`. */
export interface ControlStoreWriteOptions {
  readonly deadline?: AbsoluteMonotonicDeadline | undefined;
  readonly localLockCapMs?: number | undefined;
  readonly binding?: StorageTxBinding | undefined;
  readonly dependsOn?: readonly (StorageReadTx | undefined)[] | undefined;
  /**
   * Synchronous final check invoked after the handler, receipt write, and answer projection,
   * immediately before `COMMIT`. Throwing rolls back the transaction before any visible commit.
   */
  readonly beforeCommit?: (() => void) | undefined;
}

/** Options bounding one synchronous single-file read transaction inside `ControlStore.read`. */
export interface ControlStoreReadOptions {
  readonly deadline?: AbsoluteMonotonicDeadline | undefined;
  /**
   * Views of other databases that the operation decides from. A failed statement in one of them ends
   * the operation, also when the operation caught the error.
   */
  readonly dependsOn?: readonly (StorageReadTx | undefined)[] | undefined;
}

/** Whether a statement of this view failed. */
function hasFailed(view: StorageReadTx | undefined): boolean {
  return readInternalTxState(view)?.aborted === true;
}

/** Recognizes only actual filesystem or SQLite capacity failures, without causal inference. */
function isNoSpace(error: unknown): boolean {
  return (
    error instanceof Error &&
    'code' in error &&
    (error.code === 'ENOSPC' || error.code === 'SQLITE_FULL')
  );
}

const fileWriters = new Map<string, ControlStore>();
const memoryWriters = new WeakMap<Database.Database, ControlStore>();

/**
 * Returns the single process-local writer for an existing physical SQLite database.
 *
 * Duplicate handles resolve to the original writer's connection, not parallel writers.
 * Callers must use the restricted callback transaction handle for all statements.
 */
export function controlStoreFor(
  sqlite: Database.Database,
  budget: ControlStoreBudget = CONTROL_STORE_BUDGET
): ControlStore {
  if (!sqlite.open || sqlite.readonly) {
    throw new Error('Control writer requires writable authority.');
  }
  const key = sqlite.name === ':memory:' || sqlite.name === '' ? null : realpathSync(sqlite.name);
  const previous = key === null ? memoryWriters.get(sqlite) : fileWriters.get(key);
  if (previous?.isOpen) return previous;
  configureOwnedSqlite(sqlite);
  sqlite.pragma('wal_autocheckpoint = 0');
  const store = new ControlStore(sqlite, budget, key);
  if (key === null) memoryWriters.set(sqlite, store);
  else fileWriters.set(key, store);
  return store;
}

/**
 * Synchronous single-file SQLite transaction owner with WAL backpressure and confined handles.
 *
 * Sole holder of the raw `Database.Database` connection and transaction controls
 * (`BEGIN IMMEDIATE ... COMMIT / ROLLBACK`). Callbacks receive only expiring, restricted
 * `StorageWriteTx` / `StorageReadTx` views and can never commit early, change connection PRAGMAs,
 * attach other databases, or escape after abort/completion.
 */
export class ControlStore {
  private active = false;
  private retired = false;
  private completeCheckpointAt: number | null = null;
  private successfulCommitMs = 0;
  private uncheckpointedSince: number | null = null;
  private barrier: ConnectionBarrier | undefined;

  constructor(
    private readonly sqlite: Database.Database,
    private readonly budget: ControlStoreBudget,
    private readonly canonicalKey: string | null = null
  ) {
    if (
      !Object.values(budget).every((value) => Number.isFinite(value) && value > 0) ||
      budget.checkpointBytes > budget.maxWalBytes ||
      budget.checkpointAgeMs > budget.maxWalAgeMs
    ) {
      throw new Error('Control database budgets are invalid.');
    }
    if (this.pressure().walBytes > 0) {
      this.uncheckpointedSince = performance.now() - budget.maxWalAgeMs;
      this.checkpoint();
    }
  }

  /** Whether the externally owned connection remains usable and unretired. */
  get isOpen(): boolean {
    return !this.retired && this.sqlite.open;
  }

  get checkpointAgeMs(): number | null {
    return this.completeCheckpointAt === null
      ? null
      : performance.now() - this.completeCheckpointAt;
  }

  /** Reads WAL pressure without holding a SQL read transaction or using wall-clock time. */
  pressure(): ControlStorePressure {
    const walBytes =
      this.sqlite.name === ':memory:' || this.sqlite.name === ''
        ? 0
        : (statSync(`${this.sqlite.name}-wal`, { throwIfNoEntry: false })?.size ?? 0);
    return {
      walBytes,
      walAgeMs:
        this.uncheckpointedSince === null ? 0 : performance.now() - this.uncheckpointedSince,
    };
  }

  /**
   * Executes one bounded synchronous `BEGIN IMMEDIATE` ... `COMMIT` transaction on this SQLite file.
   *
   * Returns only after durable `COMMIT` (WAL + `synchronous=FULL`). Proved rollbacks propagate
   * definite non-commit refusals; any failure during `COMMIT` or unproved rollback retires the
   * handle and throws typed `commit: 'unknown'` (CR-STORAGE-INV-1222 #3, #6).
   */
  write<T>(
    apply: (tx: StorageWriteTx) => SyncValue<T>,
    options: ControlStoreWriteOptions = {}
  ): SyncValue<T> {
    this.assertIdle();
    const { deadline, localLockCapMs = 5_000, binding } = options;
    if (deadline && !hasRemainingTime(deadline)) {
      throw new ControlStoreBusyError({
        diagnostic: {
          mode: 'write',
          limitingCondition: 'deadline_exceeded',
          actualValue: 0,
          // An absolute deadline does not carry the caller's original timeout.
          configuredBound: null,
          checkpointProgress: { available: false },
        },
      });
    }

    let pressure = this.pressure();
    let lastCheckpoint: ControlCheckpoint | null = null;
    if (
      pressure.walBytes >= this.budget.checkpointBytes ||
      pressure.walAgeMs >= this.budget.checkpointAgeMs
    ) {
      lastCheckpoint = this.checkpoint();
      pressure = lastCheckpoint;
    }
    const writeCheckpointProgress = (): ControlStoreBusyDiagnostic['checkpointProgress'] => ({
      available: true,
      walBytes: pressure.walBytes,
      walAgeMs: Math.round(pressure.walAgeMs),
      busy: lastCheckpoint ? lastCheckpoint.busy !== 0 : null,
      loggedFrames: lastCheckpoint ? lastCheckpoint.log : null,
      copiedFrames: lastCheckpoint ? lastCheckpoint.checkpointed : null,
    });
    if (deadline && !hasRemainingTime(deadline)) {
      throw new ControlStoreBusyError({
        diagnostic: {
          mode: 'write',
          limitingCondition: 'deadline_exceeded',
          actualValue: 0,
          configuredBound: null,
          checkpointProgress: writeCheckpointProgress(),
        },
      });
    }
    if (pressure.walBytes >= this.budget.maxWalBytes) {
      throw new ControlStoreBusyError({
        diagnostic: {
          mode: 'write',
          limitingCondition: 'wal_pressure_bytes',
          actualValue: pressure.walBytes,
          configuredBound: this.budget.maxWalBytes,
          checkpointProgress: writeCheckpointProgress(),
        },
      });
    }
    if (pressure.walAgeMs >= this.budget.maxWalAgeMs) {
      throw new ControlStoreBusyError({
        diagnostic: {
          mode: 'write',
          limitingCondition: 'wal_pressure_age',
          actualValue: Math.round(pressure.walAgeMs),
          configuredBound: this.budget.maxWalAgeMs,
          checkpointProgress: writeCheckpointProgress(),
        },
      });
    }

    const busyTimeoutMs = deadline
      ? Math.max(0, Math.floor(clampRemainingMs(deadline, localLockCapMs)))
      : Math.max(0, Math.floor(localLockCapMs));
    const previousBusyTimeout = this.sqlite.pragma('busy_timeout', { simple: true }) as number;
    this.barrier ??= installConnectionLifecycleBarrier(this.sqlite);

    const { tx, state } = createWriteTx(this.sqlite, this.barrier, binding);
    let enteredTx = false;
    let enteredCommit = false;
    this.active = true;
    try {
      this.sqlite.pragma(`busy_timeout = ${busyTimeoutMs}`);
      this.sqlite.exec('BEGIN IMMEDIATE');
      enteredTx = true;
      if (deadline && !hasRemainingTime(deadline)) {
        throw new ControlStoreBusyError({
          diagnostic: {
            mode: 'write',
            limitingCondition: 'deadline_exceeded',
            actualValue: 0,
            configuredBound: null,
            checkpointProgress: writeCheckpointProgress(),
          },
        });
      }

      const result = apply(tx);
      assertSynchronousValue(result);

      if (
        state.aborted ||
        options.dependsOn?.some(hasFailed) ||
        !this.sqlite.open ||
        !this.sqlite.inTransaction
      ) {
        throw new ControlStoreWorkerError('precondition', 'not-committed');
      }
      if (this.barrier.getActivePermits() !== null || this.barrier.isReceiptDeletePermitted()) {
        throw new ControlStoreWorkerError('precondition', 'not-committed');
      }

      if (options.beforeCommit) {
        assertSynchronousValue(options.beforeCommit());
        if (
          state.aborted ||
          options.dependsOn?.some(hasFailed) ||
          !this.sqlite.open ||
          !this.sqlite.inTransaction ||
          this.barrier.getActivePermits() !== null ||
          this.barrier.isReceiptDeletePermitted()
        ) {
          throw new ControlStoreWorkerError('precondition', 'not-committed');
        }
      }

      // Freeze participant handle before COMMIT so no callback side-channel can touch it during commit.
      state.expired = true;
      this.uncheckpointedSince ??= performance.now();
      const enteredCommitAt = performance.now();
      enteredCommit = true;
      this.sqlite.exec('COMMIT');
      this.successfulCommitMs = performance.now() - enteredCommitAt;
      return result;
    } catch (error) {
      state.aborted = true;
      state.expired = true;

      let rollbackProved = false;
      if (!enteredTx) {
        rollbackProved = true;
      } else if (enteredCommit) {
        // COMMIT threw: per SQLite C API semantics, an exception from COMMIT does not prove
        // non-commit unless the handle is still inside the transaction and ROLLBACK succeeds.
        if (this.sqlite.open && this.sqlite.inTransaction) {
          try {
            this.sqlite.exec('ROLLBACK');
            rollbackProved = !this.sqlite.inTransaction;
          } catch {
            rollbackProved = false;
          }
        } else {
          rollbackProved = false;
        }
      } else if (this.sqlite.open && this.sqlite.inTransaction) {
        try {
          this.sqlite.exec('ROLLBACK');
          rollbackProved = !this.sqlite.inTransaction;
        } catch {
          rollbackProved = false;
        }
      } else if (this.sqlite.open && !this.sqlite.inTransaction) {
        // SQLite auto-rolled-back before COMMIT was ever attempted (e.g. SQLITE_FULL / ABORT).
        rollbackProved = true;
      } else {
        rollbackProved = false;
      }

      if (!rollbackProved) {
        this.retireUncertainHandle();
        throw new ControlStoreWorkerError('commit-unknown', 'unknown', undefined, undefined, null, {
          cause: error,
        });
      }

      if (isNoSpace(error)) {
        throw new ControlStoreNoSpaceError(error, { cause: error });
      }
      const driverCode = controlStoreDriverFailure(error);
      if (typeof driverCode === 'string' && /^SQLITE_(BUSY|LOCKED)(_|$)/.test(driverCode)) {
        const currentPressure = this.pressure();
        throw new ControlStoreBusyError({
          cause: error,
          diagnostic: {
            mode: 'write',
            limitingCondition: 'sqlite_lock_busy',
            actualValue: null,
            configuredBound: busyTimeoutMs,
            checkpointProgress: {
              available: true,
              walBytes: currentPressure.walBytes,
              walAgeMs: Math.round(currentPressure.walAgeMs),
              busy: null,
              loggedFrames: null,
              copiedFrames: null,
            },
          },
        });
      }
      throw error;
    } finally {
      state.expired = true;
      if (!this.retired && this.sqlite.open) {
        try {
          this.sqlite.pragma(`busy_timeout = ${previousBusyTimeout}`);
        } catch {
          this.retireUncertainHandle();
        }
      }
      this.active = false;
    }
  }

  /**
   * Executes one bounded synchronous read snapshot with `query_only = ON` and a read-only handle.
   */
  read<T>(
    select: (tx: StorageReadTx) => SyncValue<T>,
    options: ControlStoreReadOptions = {}
  ): SyncValue<T> {
    this.assertIdle();
    if (options.deadline && !hasRemainingTime(options.deadline)) {
      throw new ControlStoreBusyError({
        diagnostic: {
          mode: 'read',
          limitingCondition: 'deadline_exceeded',
          actualValue: 0,
          configuredBound: null,
          checkpointProgress: { available: false },
        },
      });
    }
    const queryOnly = this.sqlite.pragma('query_only', { simple: true });
    const { tx, state } = createReadTx(this.sqlite);
    this.active = true;
    const started = performance.now();
    try {
      this.sqlite.pragma('query_only = ON');
      this.sqlite.exec('BEGIN');
      if (options.deadline && !hasRemainingTime(options.deadline)) {
        throw new ControlStoreBusyError({
          diagnostic: {
            mode: 'read',
            limitingCondition: 'deadline_exceeded',
            actualValue: 0,
            configuredBound: null,
            checkpointProgress: { available: false },
          },
        });
      }
      const result = select(tx);
      assertSynchronousValue(result);
      if (
        state.aborted ||
        options.dependsOn?.some(hasFailed) ||
        !this.sqlite.open ||
        !this.sqlite.inTransaction
      ) {
        throw new ControlStoreWorkerError('precondition', 'not-committed');
      }
      const elapsedMs = performance.now() - started;
      if (elapsedMs > this.budget.maxReadMs) {
        throw new ControlStoreBusyError({
          cause: new Error('Control database read exceeded its page budget.'),
          diagnostic: {
            mode: 'read',
            limitingCondition: 'read_budget_exceeded',
            actualValue: Math.round(elapsedMs),
            configuredBound: this.budget.maxReadMs,
            checkpointProgress: { available: false },
          },
        });
      }
      state.expired = true;
      this.sqlite.exec('COMMIT');
      return result;
    } finally {
      state.expired = true;
      if (this.sqlite.open && this.sqlite.inTransaction) {
        try {
          this.sqlite.exec('ROLLBACK');
        } catch {
          this.retireUncertainHandle();
        }
      }
      if (!this.retired && this.sqlite.open) {
        try {
          this.sqlite.pragma(`query_only = ${queryOnly === 1 ? 'ON' : 'OFF'}`);
        } catch {
          this.retireUncertainHandle();
        }
      }
      this.active = false;
    }
  }

  /** Makes bounded checkpoint progress without busy-waiting on pinned readers. */
  checkpoint(): ControlCheckpoint {
    this.assertIdle();
    let progress = (
      this.sqlite.pragma('wal_checkpoint(PASSIVE)') as [
        { busy: number; log: number; checkpointed: number },
      ]
    )[0];
    if (progress.busy === 0 && progress.checkpointed >= progress.log) {
      this.uncheckpointedSince = null;
      this.completeCheckpointAt = performance.now();
      const timeout = this.sqlite.pragma('busy_timeout', { simple: true });
      try {
        this.sqlite.pragma('busy_timeout = 0');
        // A reader can still pin the log after PASSIVE copied every frame.
        [progress] = this.sqlite.pragma('wal_checkpoint(TRUNCATE)') as [typeof progress];
      } finally {
        this.sqlite.pragma(`busy_timeout = ${timeout}`);
      }
    }
    return { ...progress, ...this.pressure() };
  }

  /**
   * Performs the owned writable close and verifies the main-file-only at-rest condition
   * (CR-STORAGE-INV-1222 #1). Never deletes WAL/SHM sidecars manually to simulate success.
   */
  closeClean(options: { readonly requireCleanAtRest?: boolean | undefined } = {}): void {
    const requireClean = options.requireCleanAtRest !== false;
    const filePath =
      this.sqlite.name === ':memory:' || this.sqlite.name === '' ? null : this.sqlite.name;
    let checkpointProgress: ControlCheckpoint | undefined;
    let closeError: unknown;
    try {
      if (!this.retired && this.sqlite.open) {
        this.assertIdle();
        if (requireClean) {
          checkpointProgress = this.checkpoint();
          if (
            checkpointProgress.busy !== 0 ||
            checkpointProgress.checkpointed < checkpointProgress.log
          ) {
            throw new ControlStoreWorkerError('busy', 'not-committed');
          }
        }
      }
    } catch (error) {
      closeError = error;
    } finally {
      this.retireUncertainHandle();
    }
    if (closeError !== undefined) {
      throw closeError;
    }
    if (requireClean && filePath !== null) {
      if (existsSync(`${filePath}-wal`) || existsSync(`${filePath}-shm`)) {
        throw new ControlStoreWorkerError('busy', 'not-committed');
      }
    }
  }

  /** Reclaims at most 64 freelist pages and attempts a deletion checkpoint. */
  reclaim(): boolean {
    this.assertIdle();
    if (this.checkpoint().walBytes !== 0) return false;
    this.sqlite.pragma('incremental_vacuum(64)');
    this.uncheckpointedSince ??= performance.now();
    const pressure = this.checkpoint();
    return pressure.walBytes === 0 && this.sqlite.pragma('freelist_count', { simple: true }) === 0;
  }

  private retireUncertainHandle(): void {
    this.retired = true;
    if (this.canonicalKey !== null && fileWriters.get(this.canonicalKey) === this) {
      fileWriters.delete(this.canonicalKey);
    }
    if (this.sqlite.open) {
      try {
        this.sqlite.close();
      } catch {
        // Handle already closed or unreadable.
      }
    }
  }

  private assertIdle(): void {
    if (this.retired || !this.sqlite.open) {
      throw new ControlStoreWorkerError('not-open', 'not-committed');
    }
    if (this.active || this.sqlite.inTransaction) {
      throw new Error('Control database operation cannot nest an existing transaction.');
    }
  }
}
