import { existsSync, realpathSync, statSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import type { CoreObjectName, CoreOwnerModuleId } from '@openkit/protocol';
import type Database from 'better-sqlite3';
import {
  CONTROL_STORE_BUDGET,
  type ControlCheckpoint,
  type ControlStoreBudget,
  ControlStoreBusyError,
  ControlStoreNoSpaceError,
  type ControlStorePressure,
  configureOwnedSqlite,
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
  ControlStoreBusyError,
  ControlStoreNoSpaceError,
  type ControlStorePressure,
  configureOwnedSqlite,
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

/** Owner and object binding attached by the sealed registry to an active write transaction. */
export interface StorageTxBinding {
  readonly ownerModule: CoreOwnerModuleId;
  readonly scope: 'core' | 'workspace' | 'user' | 'app' | 'nanohost';
  readonly allowedObjects?: readonly CoreObjectName[] | undefined;
}

interface InternalTxState {
  readonly sqlite: Database.Database;
  readonly mode: 'read' | 'write';
  readonly guardedObjects: ReadonlySet<CoreObjectName>;
  expired: boolean;
  aborted: boolean;
  mutationCount: number;
  binding?: StorageTxBinding | undefined;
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

/** Internal TEMP guard identifiers forbidden in participant SQL so handlers cannot tamper with guards. */
const FORBIDDEN_GUARD_IDENTIFIERS = /_openkit_lifecycle_guard|_openkit_lg_/i;

interface LifecycleTableGuardSpec {
  readonly object: CoreObjectName;
  readonly table: string;
  readonly pk: string;
  /** SQLite expression over `OLD` / `NEW` computing canonical contract state name. */
  readonly stateExpr: (row: 'OLD' | 'NEW') => string;
  /** Extra condition for UPDATE firing (default: canonical state OR primary key changed). */
  readonly updateWatchExpr?: string | undefined;
  /** Whether INSERT of a row requires an active `create` guard from `runObjectFactWrite`. */
  readonly guardInsert: boolean;
  /** Whether DELETE of a lifecycle row is forbidden inside ordinary write transactions. */
  readonly forbidDelete: boolean;
}

/**
 * Stateful entity tables guarded by connection-private SQLite TEMP triggers (CR-STORAGE-INV-1222 #4, A5).
 *
 * Uses SQLite's own native trigger engine — no SQL parser, no per-statement allowlist, and no second
 * transition matrix. `docs/core/lifecycle-contract.json` (`verifyLifecycleGate`) remains the single
 * authority over permitted edges; these triggers verify that every lifecycle-state mutation hits ONLY
 * the exact `(object, subjectId, expectedFrom, expectedTo)` row authorized by `runLifecycleTransition`
 * or `runObjectFactWrite`.
 */
const LIFECYCLE_TABLE_GUARDS: readonly LifecycleTableGuardSpec[] = [
  {
    object: 'Gate',
    table: 'pending_requests',
    pk: 'request_id',
    stateExpr: (r) =>
      `CASE WHEN ${r}.state = 'pending' THEN 'Pending' WHEN ${r}.state = 'resolved' AND ${r}.resolution IN ('granted', 'answered') THEN 'Approved' ELSE 'Denied' END`,
    updateWatchExpr:
      'OLD.state IS NOT NEW.state OR OLD.resolution IS NOT NEW.resolution OR OLD.ending IS NOT NEW.ending OR OLD.request_id IS NOT NEW.request_id',
    guardInsert: true,
    forbidDelete: true,
  },
  {
    object: 'Turn',
    table: 'control_turns',
    pk: 'id',
    stateExpr: (r) => `${r}.status`,
    updateWatchExpr: 'OLD.status IS NOT NEW.status OR OLD.id IS NOT NEW.id',
    guardInsert: true,
    forbidDelete: true,
  },
  {
    object: 'Workspace',
    table: 'workspace_registry',
    pk: 'workspace_id',
    stateExpr: (r) =>
      `CASE ${r}.lifecycle_state WHEN 'active' THEN 'Active' WHEN 'restoring' THEN 'Restoring' WHEN 'archiving' THEN 'Archiving' WHEN 'archived' THEN 'Archived' WHEN 'deleted' THEN 'Deleted' ELSE ${r}.lifecycle_state END`,
    updateWatchExpr:
      'OLD.lifecycle_state IS NOT NEW.lifecycle_state OR OLD.workspace_id IS NOT NEW.workspace_id',
    guardInsert: true,
    forbidDelete: false,
  },
  {
    object: 'Host',
    table: 'nanohost_runtime_targets',
    pk: 'target_id',
    stateExpr: (r) => `${r}.lifecycle_state`,
    updateWatchExpr:
      'OLD.lifecycle_state IS NOT NEW.lifecycle_state OR OLD.target_id IS NOT NEW.target_id',
    guardInsert: true,
    forbidDelete: false,
  },
  {
    object: 'Sandbox',
    table: 'sandbox_runtime_records',
    pk: 'sandbox_runtime_id',
    stateExpr: (r) =>
      `CASE ${r}.lifecycle_state WHEN 'allocating' THEN 'Allocating' WHEN 'ready' THEN 'Ready' WHEN 'in_use' THEN 'InUse' WHEN 'stopping' THEN 'Stopping' WHEN 'lost' THEN 'Lost' WHEN 'stopped' THEN 'Stopped' ELSE ${r}.lifecycle_state END`,
    updateWatchExpr:
      'OLD.lifecycle_state IS NOT NEW.lifecycle_state OR OLD.sandbox_runtime_id IS NOT NEW.sandbox_runtime_id',
    guardInsert: true,
    forbidDelete: false,
  },
  {
    object: 'SandboxParticipant',
    table: 'sandbox_participants',
    pk: 'participant_id',
    stateExpr: (r) =>
      `CASE ${r}.state WHEN 'claimed' THEN 'Claimed' WHEN 'closing' THEN 'Closing' WHEN 'disposed' THEN 'Disposed' ELSE ${r}.state END`,
    updateWatchExpr: 'OLD.state IS NOT NEW.state OR OLD.participant_id IS NOT NEW.participant_id',
    guardInsert: true,
    forbidDelete: false,
  },
  {
    object: 'Volume',
    table: 'worker_storage_bindings',
    pk: 'storage_ref',
    stateExpr: (r) =>
      `CASE ${r}.state WHEN 'ready' THEN 'Ready' WHEN 'attached' THEN 'Attached' WHEN 'deleting' THEN 'Deleting' WHEN 'deleted' THEN 'Deleted' WHEN 'lost' THEN 'Lost' ELSE ${r}.state END`,
    updateWatchExpr: 'OLD.state IS NOT NEW.state OR OLD.storage_ref IS NOT NEW.storage_ref',
    guardInsert: true,
    forbidDelete: false,
  },
];

/**
 * Closed set of lifecycle objects that have enforceable SQLite subject guards installed.
 * Lifecycle objects outside this set (e.g. Goal, Task, Agent until their owners migrate) are
 * refused at both registration and invocation time — never certified by mutation counts alone.
 */
const GUARDED_LIFECYCLE_OBJECTS: ReadonlySet<CoreObjectName> = new Set<CoreObjectName>([
  ...LIFECYCLE_TABLE_GUARDS.map((spec) => spec.object),
  'Item',
]);

/** Internal Database helper: reports whether `object` has an enforceable subject guard binding. */
export function hasEnforceableLifecycleGuard(object: CoreObjectName): boolean {
  return GUARDED_LIFECYCLE_OBJECTS.has(object);
}

function itemJsonStatusToCanonicalState(jsonExpr: string): string {
  return `CASE json_extract(${jsonExpr}, '$.status') WHEN 'in_progress' THEN 'Open' WHEN 'open' THEN 'Open' WHEN 'streaming' THEN 'Open' WHEN 'completed' THEN 'Complete' WHEN 'complete' THEN 'Complete' WHEN 'failed' THEN 'Incomplete' WHEN 'declined' THEN 'Incomplete' WHEN 'incomplete' THEN 'Incomplete' WHEN 'cancelled' THEN 'Incomplete' ELSE NULL END`;
}

/**
 * Installs append-only logical prior/current revision triggers on `control_product_entries` for
 * `Item` (`kind = 'item'`). Preserves append-only history, permits legitimate first-revision
 * creation (including instant completed request Items) through `runObjectFactWrite(create)`,
 * enforces `runLifecycleTransition` (`I1`/`I2`) on state-changing revision inserts, enforces
 * `runObjectFactWrite(fact)` on same-state appends (`Open`/`Incomplete`), and blocks any mutation
 * of terminal `Complete` Items, in-place payload updates, `is_current` reversion, or deletes.
 */
function installAppendOnlyItemGuards(sqlite: Database.Database): void {
  const newItemState = itemJsonStatusToCanonicalState('NEW.content_json');
  const newItemMetaState = itemJsonStatusToCanonicalState('NEW.read_metadata_json');
  const priorCurrentState = `(SELECT ${itemJsonStatusToCanonicalState('e.content_json')} FROM control_product_entries e WHERE e.kind = 'item' AND e.id = NEW.id AND e.is_current = 1)`;
  const priorBeforeNewState = `(SELECT ${itemJsonStatusToCanonicalState('e.content_json')} FROM control_product_entries e WHERE e.kind = 'item' AND e.id = NEW.id AND e.revision < NEW.revision ORDER BY e.revision DESC LIMIT 1)`;
  const priorMaxRev = `(SELECT MAX(e.revision) FROM control_product_entries e WHERE e.kind = 'item' AND e.id = NEW.id)`;
  const priorCurrentRev = `(SELECT e.revision FROM control_product_entries e WHERE e.kind = 'item' AND e.id = NEW.id AND e.is_current = 1)`;
  const priorCurrentTurn = `(SELECT e.turn_id FROM control_product_entries e WHERE e.kind = 'item' AND e.id = NEW.id AND e.is_current = 1)`;

  sqlite.exec(
    `CREATE TEMP TRIGGER IF NOT EXISTS _openkit_lg_ins_item_valid
     BEFORE INSERT ON "control_product_entries"
     WHEN NEW.kind = 'item'
       AND (
         (${newItemState}) IS NULL
         OR (
           NEW.read_metadata_json IS NOT NULL
           AND json_extract(NEW.read_metadata_json, '$.status') IS NOT NULL
           AND (${newItemMetaState}) IS NOT (${newItemState})
         )
       )
     BEGIN
       SELECT RAISE(ABORT, 'LIFECYCLE_GUARD:Item:invalid_state');
     END`
  );

  sqlite.exec(
    `CREATE TEMP TRIGGER IF NOT EXISTS _openkit_lg_ins_item_create
     BEFORE INSERT ON "control_product_entries"
     WHEN NEW.kind = 'item'
       AND NOT EXISTS (
         SELECT 1 FROM control_product_entries
         WHERE kind = 'item' AND id = NEW.id
       )
       AND (
         NEW.revision != 1
         OR NOT EXISTS (
           SELECT 1 FROM temp._openkit_lifecycle_guard
           WHERE object_name = 'Item'
             AND mode = 'create'
             AND subject_id = NEW.id
             AND expected_to = (${newItemState})
         )
       )
     BEGIN
       SELECT RAISE(ABORT, 'LIFECYCLE_GUARD:Item:unregistered_create');
     END`
  );

  sqlite.exec(
    `CREATE TEMP TRIGGER IF NOT EXISTS _openkit_lg_ins_item_append
     BEFORE INSERT ON "control_product_entries"
     WHEN NEW.kind = 'item'
       AND EXISTS (
         SELECT 1 FROM control_product_entries
         WHERE kind = 'item' AND id = NEW.id
       )
       AND (
         (${priorCurrentRev}) IS NULL
         OR (${priorCurrentRev}) != (${priorMaxRev})
         OR NEW.revision <= (${priorMaxRev})
         OR NEW.turn_id IS NOT (${priorCurrentTurn})
         OR (${priorCurrentState}) IS NULL
         OR (${priorCurrentState}) = 'Complete'
         OR (
           (${newItemState}) IS NOT (${priorCurrentState})
           AND NOT EXISTS (
             SELECT 1 FROM temp._openkit_lifecycle_guard
             WHERE object_name = 'Item'
               AND mode = 'transition'
               AND subject_id = NEW.id
               AND expected_from = (${priorCurrentState})
               AND expected_to = (${newItemState})
           )
         )
         OR (
           (${newItemState}) = (${priorCurrentState})
           AND NOT EXISTS (
             SELECT 1 FROM temp._openkit_lifecycle_guard
             WHERE object_name = 'Item'
               AND mode = 'fact'
               AND subject_id = NEW.id
               AND expected_from = (${priorCurrentState})
               AND expected_to = (${newItemState})
           )
         )
       )
     BEGIN
       SELECT RAISE(ABORT, 'LIFECYCLE_GUARD:Item:unregistered_transition');
     END`
  );

  sqlite.exec(
    `CREATE TEMP TRIGGER IF NOT EXISTS _openkit_lg_ains_item
     AFTER INSERT ON "control_product_entries"
     WHEN NEW.kind = 'item'
     BEGIN
       UPDATE temp._openkit_lifecycle_guard
       SET touched = touched + 1
       WHERE object_name = 'Item'
         AND subject_id = NEW.id
         AND expected_to = (${newItemState})
         AND (
           (mode = 'create' AND (${priorBeforeNewState}) IS NULL)
           OR (mode = 'transition' AND (${priorBeforeNewState}) IS NOT NULL AND expected_from = (${priorBeforeNewState}) AND expected_from IS NOT expected_to)
           OR (mode = 'fact' AND (${priorBeforeNewState}) IS NOT NULL AND expected_from = (${priorBeforeNewState}) AND expected_from = expected_to)
         );
     END`
  );

  sqlite.exec(
    `CREATE TEMP TRIGGER IF NOT EXISTS _openkit_lg_upd_item
     BEFORE UPDATE ON "control_product_entries"
     WHEN (OLD.kind = 'item' OR NEW.kind = 'item')
       AND (
         OLD.kind IS NOT NEW.kind
         OR OLD.turn_id IS NOT NEW.turn_id
         OR OLD.sequence IS NOT NEW.sequence
         OR OLD.id IS NOT NEW.id
         OR OLD.revision IS NOT NEW.revision
         OR OLD.schema_version IS NOT NEW.schema_version
         OR OLD.content_json IS NOT NEW.content_json
         OR OLD.identity_json IS NOT NEW.identity_json
         OR OLD.read_metadata_json IS NOT NEW.read_metadata_json
         OR (
           NEW.is_current = 1
           AND NEW.revision < (
             SELECT MAX(e.revision) FROM control_product_entries e
             WHERE e.kind = 'item' AND e.id = NEW.id
           )
         )
         OR (
           OLD.is_current = 1
           AND NEW.is_current = 0
           AND OLD.revision = (
             SELECT MAX(e.revision) FROM control_product_entries e
             WHERE e.kind = 'item' AND e.id = OLD.id
           )
           AND NOT EXISTS (
             SELECT 1 FROM temp._openkit_lifecycle_guard
             WHERE object_name = 'Item'
               AND mode = 'create'
               AND subject_id = OLD.id
           )
         )
       )
     BEGIN
       SELECT RAISE(ABORT, 'LIFECYCLE_GUARD:Item:append_only_immutable');
     END`
  );

  sqlite.exec(
    `CREATE TEMP TRIGGER IF NOT EXISTS _openkit_lg_del_item
     BEFORE DELETE ON "control_product_entries"
     WHEN OLD.kind = 'item'
     BEGIN
       SELECT RAISE(ABORT, 'LIFECYCLE_GUARD:Item:delete_forbidden');
     END`
  );
}

function installLifecycleTempGuards(sqlite: Database.Database): ReadonlySet<CoreObjectName> {
  sqlite.exec(
    `CREATE TEMP TABLE IF NOT EXISTS _openkit_lifecycle_guard (
       guard_id INTEGER PRIMARY KEY AUTOINCREMENT,
       object_name TEXT NOT NULL,
       subject_id TEXT NOT NULL,
       expected_from TEXT,
       expected_to TEXT NOT NULL,
       mode TEXT NOT NULL CHECK (mode IN ('create', 'transition', 'fact')),
       touched INTEGER NOT NULL DEFAULT 0
     )`
  );
  const existingTables = new Set(
    (
      sqlite.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as Array<{
        readonly name: string;
      }>
    ).map((r) => r.name)
  );
  const guarded = new Set<CoreObjectName>();
  for (const spec of LIFECYCLE_TABLE_GUARDS) {
    if (!existingTables.has(spec.table)) continue;
    guarded.add(spec.object);
    const oldState = spec.stateExpr('OLD');
    const newState = spec.stateExpr('NEW');
    const updateWhen =
      spec.updateWatchExpr ??
      `((${oldState}) IS NOT (${newState}) OR OLD.${spec.pk} IS NOT NEW.${spec.pk})`;

    if (spec.guardInsert) {
      sqlite.exec(
        `CREATE TEMP TRIGGER IF NOT EXISTS _openkit_lg_ins_${spec.table}
         BEFORE INSERT ON "${spec.table}"
         WHEN NOT EXISTS (
           SELECT 1 FROM temp._openkit_lifecycle_guard
           WHERE object_name = '${spec.object}'
             AND mode = 'create'
             AND subject_id = NEW."${spec.pk}"
             AND expected_to = (${newState})
         )
         BEGIN
           SELECT RAISE(ABORT, 'LIFECYCLE_GUARD:${spec.object}:unregistered_create');
         END`
      );
      sqlite.exec(
        `CREATE TEMP TRIGGER IF NOT EXISTS _openkit_lg_ains_${spec.table}
         AFTER INSERT ON "${spec.table}"
         BEGIN
           UPDATE temp._openkit_lifecycle_guard
           SET touched = touched + 1
           WHERE object_name = '${spec.object}'
             AND mode = 'create'
             AND subject_id = NEW."${spec.pk}"
             AND expected_to = (${newState});
         END`
      );
    }

    sqlite.exec(
      `CREATE TEMP TRIGGER IF NOT EXISTS _openkit_lg_upd_${spec.table}
       BEFORE UPDATE ON "${spec.table}"
       WHEN (${updateWhen})
         AND NOT EXISTS (
           SELECT 1 FROM temp._openkit_lifecycle_guard
           WHERE object_name = '${spec.object}'
             AND mode = 'transition'
             AND subject_id = OLD."${spec.pk}"
             AND subject_id = NEW."${spec.pk}"
             AND expected_from = (${oldState})
             AND expected_to = (${newState})
         )
       BEGIN
         SELECT RAISE(ABORT, 'LIFECYCLE_GUARD:${spec.object}:unregistered_transition');
       END`
    );
    sqlite.exec(
      `CREATE TEMP TRIGGER IF NOT EXISTS _openkit_lg_aupd_${spec.table}
       AFTER UPDATE ON "${spec.table}"
       WHEN (${updateWhen})
       BEGIN
         UPDATE temp._openkit_lifecycle_guard
         SET touched = touched + 1
         WHERE object_name = '${spec.object}'
           AND mode = 'transition'
           AND subject_id = NEW."${spec.pk}"
           AND expected_from = (${oldState})
           AND expected_to = (${newState});
       END`
    );

    if (spec.forbidDelete) {
      sqlite.exec(
        `CREATE TEMP TRIGGER IF NOT EXISTS _openkit_lg_del_${spec.table}
         BEFORE DELETE ON "${spec.table}"
         BEGIN
           SELECT RAISE(ABORT, 'LIFECYCLE_GUARD:${spec.object}:delete_forbidden');
         END`
      );
    }
  }
  if (existingTables.has('control_product_entries')) {
    installAppendOnlyItemGuards(sqlite);
    guarded.add('Item');
  }
  return guarded;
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
  guardedObjects: ReadonlySet<CoreObjectName>,
  binding?: StorageTxBinding
): { readonly tx: StorageWriteTx; readonly state: InternalTxState } {
  const state: InternalTxState = {
    sqlite,
    mode: 'write',
    guardedObjects,
    expired: false,
    aborted: false,
    mutationCount: 0,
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
        // Any statement failure (including SQLITE_CONSTRAINT_*, LIFECYCLE_GUARD aborts, syntax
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
    guardedObjects: new Set<CoreObjectName>(),
    expired: false,
    aborted: false,
    mutationCount: 0,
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

/** Reads the registry-attached owner/scope/object binding for an active write transaction. */
export function getStorageTxBinding(tx: StorageWriteTx): StorageTxBinding | undefined {
  return readInternalTxState(tx)?.binding;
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

/** Returns cumulative SQL row changes committed into the active write transaction so far. */
export function getStorageTxMutationCount(tx: StorageWriteTx): number {
  const state = readInternalTxState(tx);
  if (!state || state.mode !== 'write') {
    throw new ControlStoreWorkerError('precondition', 'not-committed');
  }
  return state.mutationCount;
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

/**
 * Internal Database-only helper: reports whether `object` has active SQLite subject guard triggers
 * installed on `tx`'s live database connection (never true for unguarded objects or missing tables).
 */
export function isLifecycleObjectGuardedOnTx(tx: StorageWriteTx, object: CoreObjectName): boolean {
  const state = readInternalTxState(tx);
  return state !== undefined && state.mode === 'write' && state.guardedObjects.has(object);
}

/**
 * Internal Database-only helper: acquires one connection-private SQLite TEMP guard row for a
 * verified lifecycle create, transition, or append-only fact write inside `runLifecycleTransition`
 * or `runObjectFactWrite`. Fails closed if `object` has no installed guard on this connection or
 * if an overlapping guard for `(object, subjectId)` is already active.
 */
export function enterLifecycleGuard(
  tx: StorageWriteTx,
  guard: {
    readonly object: CoreObjectName;
    readonly subjectId: string;
    readonly expectedFrom: string | null;
    readonly expectedTo: string;
    readonly mode: 'create' | 'transition' | 'fact';
  }
): { readonly guardId: number | bigint } {
  const state = readInternalTxState(tx);
  if (!state || state.mode !== 'write') {
    throw new ControlStoreWorkerError('precondition', 'not-committed');
  }
  assertTxStateAlive(state);
  if (!state.guardedObjects.has(guard.object)) {
    throw new ControlStoreWorkerError('precondition', 'not-committed');
  }
  if (
    (guard.mode === 'create' && guard.expectedFrom !== null) ||
    (guard.mode === 'transition' &&
      (guard.expectedFrom === null || guard.expectedFrom === guard.expectedTo)) ||
    (guard.mode === 'fact' &&
      (guard.expectedFrom === null || guard.expectedFrom !== guard.expectedTo))
  ) {
    throw new ControlStoreWorkerError('precondition', 'not-committed');
  }
  const active = state.sqlite
    .prepare(
      `SELECT 1 FROM temp._openkit_lifecycle_guard
       WHERE object_name = ? AND subject_id = ? LIMIT 1`
    )
    .get(guard.object, guard.subjectId);
  if (active !== undefined) {
    throw new ControlStoreWorkerError('precondition', 'not-committed');
  }
  const info = state.sqlite
    .prepare(
      `INSERT INTO temp._openkit_lifecycle_guard (
         object_name, subject_id, expected_from, expected_to, mode, touched
       ) VALUES (?, ?, ?, ?, ?, 0)`
    )
    .run(guard.object, guard.subjectId, guard.expectedFrom, guard.expectedTo, guard.mode);
  return { guardId: info.lastInsertRowid };
}

/**
 * Internal Database-only helper: reads the actual SQLite trigger-verified `touched` count for a
 * lifecycle guard row and removes the guard row cleanly.
 */
export function exitLifecycleGuard(tx: StorageWriteTx, guardId: number | bigint): number {
  const state = readInternalTxState(tx);
  if (!state || state.mode !== 'write' || !state.sqlite.open || !state.sqlite.inTransaction) {
    return 0;
  }
  const row = state.sqlite
    .prepare(`SELECT touched FROM temp._openkit_lifecycle_guard WHERE guard_id = ?`)
    .get(guardId) as { readonly touched: number } | undefined;
  state.sqlite.prepare(`DELETE FROM temp._openkit_lifecycle_guard WHERE guard_id = ?`).run(guardId);
  return row?.touched ?? 0;
}

/** Options bounding one synchronous single-file write transaction inside `ControlStore.write`. */
export interface ControlStoreWriteOptions {
  readonly deadline?: AbsoluteMonotonicDeadline | undefined;
  readonly localLockCapMs?: number | undefined;
  readonly binding?: StorageTxBinding | undefined;
}

/** Options bounding one synchronous single-file read transaction inside `ControlStore.read`. */
export interface ControlStoreReadOptions {
  readonly deadline?: AbsoluteMonotonicDeadline | undefined;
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
  private guardedObjects: ReadonlySet<CoreObjectName> | undefined;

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

  get lastCommitMs(): number {
    return this.successfulCommitMs;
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
      throw new ControlStoreBusyError();
    }

    let pressure = this.pressure();
    if (
      pressure.walBytes >= this.budget.checkpointBytes ||
      pressure.walAgeMs >= this.budget.checkpointAgeMs
    ) {
      pressure = this.checkpoint();
    }
    if (deadline && !hasRemainingTime(deadline)) {
      throw new ControlStoreBusyError();
    }
    if (
      pressure.walBytes >= this.budget.maxWalBytes ||
      pressure.walAgeMs >= this.budget.maxWalAgeMs
    ) {
      throw new ControlStoreBusyError();
    }

    const busyTimeoutMs = deadline
      ? Math.max(0, Math.floor(clampRemainingMs(deadline, localLockCapMs)))
      : Math.max(0, Math.floor(localLockCapMs));
    const previousBusyTimeout = this.sqlite.pragma('busy_timeout', { simple: true }) as number;
    this.guardedObjects ??= installLifecycleTempGuards(this.sqlite);

    const { tx, state } = createWriteTx(this.sqlite, this.guardedObjects, binding);
    let enteredTx = false;
    let enteredCommit = false;
    this.active = true;
    try {
      this.sqlite.pragma(`busy_timeout = ${busyTimeoutMs}`);
      this.sqlite.exec('BEGIN IMMEDIATE');
      enteredTx = true;

      const result = apply(tx);
      assertSynchronousValue(result);

      if (state.aborted || !this.sqlite.open || !this.sqlite.inTransaction) {
        throw new ControlStoreWorkerError('precondition', 'not-committed');
      }
      const leakedGuards = this.sqlite
        .prepare(`SELECT COUNT(*) AS count FROM temp._openkit_lifecycle_guard`)
        .get() as { readonly count: number };
      if (leakedGuards.count !== 0) {
        throw new ControlStoreWorkerError('precondition', 'not-committed');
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
        throw new ControlStoreBusyError({ cause: error });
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
      throw new ControlStoreBusyError();
    }
    const queryOnly = this.sqlite.pragma('query_only', { simple: true });
    const { tx, state } = createReadTx(this.sqlite);
    this.active = true;
    const started = performance.now();
    try {
      this.sqlite.pragma('query_only = ON');
      this.sqlite.exec('BEGIN');
      const result = select(tx);
      assertSynchronousValue(result);
      if (state.aborted || !this.sqlite.open || !this.sqlite.inTransaction) {
        throw new ControlStoreWorkerError('precondition', 'not-committed');
      }
      if (performance.now() - started > this.budget.maxReadMs) {
        throw new Error('Control database read exceeded its page budget.');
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
    const progress = (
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
        this.sqlite.pragma('wal_checkpoint(TRUNCATE)');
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
