import { realpathSync, statSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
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

/** Options bounding one synchronous single-file write transaction inside `ControlStore.write`. */
export interface ControlStoreWriteOptions {
  readonly deadline?: AbsoluteMonotonicDeadline | undefined;
  readonly localLockCapMs?: number | undefined;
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
 * Callers must use the callback connection for all transaction statements.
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
  const store = new ControlStore(sqlite, budget);
  if (key === null) memoryWriters.set(sqlite, store);
  else fileWriters.set(key, store);
  return store;
}

/**
 * Synchronous single-file SQLite transaction primitive with WAL backpressure.
 *
 * Derived from `apps/nanocore/src/storage/control-store.ts` at `ref/pre-clean-20261222`,
 * without SharedArrayBuffer in-process lost-reply machinery. Runs exclusively on the off-Main
 * storage worker thread so the NanoCore main loop stays within its p99 <= 20 ms / p99.9 <= 50 ms
 * budget.
 */
export class ControlStore {
  private active = false;
  private completeCheckpointAt: number | null = null;
  private successfulCommitMs = 0;
  private uncheckpointedSince: number | null = null;

  constructor(
    private readonly sqlite: Database.Database,
    private readonly budget: ControlStoreBudget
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

  /** Whether the externally owned connection remains usable. */
  get isOpen(): boolean {
    return this.sqlite.open;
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
   * Returns only after durable `COMMIT` (WAL + `synchronous=FULL`). Any thrown error or thenable
   * callback return rolls back before rethrowing. Capacity failures throw `ControlStoreNoSpaceError`;
   * WAL backpressure or expired deadlines before `BEGIN IMMEDIATE` throw `ControlStoreBusyError`.
   */
  write<T>(
    apply: (sqlite: Database.Database) => SyncValue<T>,
    options: ControlStoreWriteOptions = {}
  ): SyncValue<T> {
    this.assertIdle();
    const { deadline, localLockCapMs = 5_000 } = options;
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

    this.active = true;
    try {
      this.sqlite.pragma(`busy_timeout = ${busyTimeoutMs}`);
      this.sqlite.exec('BEGIN IMMEDIATE');
      const result = apply(this.sqlite);
      assertSynchronousValue(result);
      this.uncheckpointedSince ??= performance.now();
      const enteredCommit = performance.now();
      this.sqlite.exec('COMMIT');
      this.successfulCommitMs = performance.now() - enteredCommit;
      return result;
    } catch (error) {
      if (this.sqlite.inTransaction) {
        try {
          this.sqlite.exec('ROLLBACK');
        } catch {
          // Preserve original failure if rollback also throws.
        }
      }
      if (isNoSpace(error)) {
        throw new ControlStoreNoSpaceError(error);
      }
      const driverCode = controlStoreDriverFailure(error);
      if (typeof driverCode === 'string' && /^SQLITE_(BUSY|LOCKED)(_|$)/.test(driverCode)) {
        throw new ControlStoreBusyError();
      }
      throw error;
    } finally {
      if (this.sqlite.open) {
        try {
          this.sqlite.pragma(`busy_timeout = ${previousBusyTimeout}`);
        } catch {
          // Ignore if handle closed during error handling.
        }
      }
      this.active = false;
    }
  }

  /**
   * Executes one bounded synchronous read transaction with `query_only = ON`.
   */
  read<T>(
    select: (sqlite: Database.Database) => SyncValue<T>,
    options: ControlStoreReadOptions = {}
  ): SyncValue<T> {
    this.assertIdle();
    if (options.deadline && !hasRemainingTime(options.deadline)) {
      throw new ControlStoreBusyError();
    }
    const queryOnly = this.sqlite.pragma('query_only', { simple: true });
    this.active = true;
    const started = performance.now();
    try {
      this.sqlite.pragma('query_only = ON');
      this.sqlite.exec('BEGIN');
      const result = select(this.sqlite);
      assertSynchronousValue(result);
      if (performance.now() - started > this.budget.maxReadMs) {
        throw new Error('Control database read exceeded its page budget.');
      }
      this.sqlite.exec('COMMIT');
      return result;
    } finally {
      if (this.sqlite.inTransaction) this.sqlite.exec('ROLLBACK');
      this.sqlite.pragma(`query_only = ${queryOnly === 1 ? 'ON' : 'OFF'}`);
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

  /** Reclaims at most 64 freelist pages and attempts a deletion checkpoint. */
  reclaim(): boolean {
    this.assertIdle();
    if (this.checkpoint().walBytes !== 0) return false;
    this.sqlite.pragma('incremental_vacuum(64)');
    this.uncheckpointedSince ??= performance.now();
    const pressure = this.checkpoint();
    return pressure.walBytes === 0 && this.sqlite.pragma('freelist_count', { simple: true }) === 0;
  }

  private assertIdle(): void {
    if (this.active || this.sqlite.inTransaction) {
      throw new Error('Control database operation cannot nest an existing transaction.');
    }
  }
}
