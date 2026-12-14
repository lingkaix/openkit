import { realpathSync, statSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import type Database from 'better-sqlite3';
import {
  type CoreWriteCommitStageKind,
  type DecisionCellRef,
  readDecisionWord,
  type StageCommitOutcome,
  sealDecisionFinal,
  tryWorkerDecide,
} from './core-write-decision-word.js';
import type { CoreWriteOriginalKey } from './core-write-original-key.js';
import type { CoreWriteControlStoreDecisionPort } from './core-write-ports.js';
import {
  type AbsoluteMonotonicDeadline,
  clampRemainingMs,
  hasRemainingTime,
} from './core-write-time.js';

/** Cutpoints invoked synchronously inside `ControlStore.commitWithDecisionWord` for deterministic witnesses (X3, C0 R1/R2). */
export type ControlStoreDecisionCutpoint =
  | 'after-lock-before-handler'
  | 'before-deciding-cas'
  | 'after-deciding-before-commit';

/** Definite non-commit or failure classification returned alongside `StageCommitOutcome` from `commitWithDecisionWord`. */
export type ControlStoreDecisionReason =
  | 'committed'
  | 'no-write-verified'
  | 'revoked'
  | 'expired'
  | 'authority-revoked'
  | 'checkpoint-pressure'
  | 'busy-before-start'
  | 'no-space'
  | 'error';

/** Input accepted by `ControlStore.commitWithDecisionWord`, extending `CoreWriteControlStoreDecisionPort` with optional worker hooks. */
export interface ControlStoreDecisionCommitInput<Result> {
  readonly cell: DecisionCellRef;
  readonly deadline: AbsoluteMonotonicDeadline;
  readonly stage: CoreWriteCommitStageKind;
  readonly originalKey: CoreWriteOriginalKey;
  readonly apply: (sqlite: Database.Database) => Result;
  readonly recheckStillRevocableAuthority?: (() => boolean) | undefined;
  readonly localLockCapMs?: number | undefined;
  readonly isVerifiedNoWrite?: ((value: Result) => boolean) | undefined;
  readonly onCutpoint?: ((cutpoint: ControlStoreDecisionCutpoint) => void) | undefined;
}

/** Result returned by `ControlStore.commitWithDecisionWord`, preserving exact stage truth and failure cause. */
export interface ControlStoreDecisionCommitResult<Result> {
  readonly stageOutcome: StageCommitOutcome;
  readonly value?: Result | undefined;
  readonly reason: ControlStoreDecisionReason;
  readonly provedNotStarted: boolean;
  readonly error?: unknown;
}

/** Measured admission and checkpoint budgets for one owning control database. */
export interface ControlStoreBudget {
  readonly checkpointBytes: number;
  readonly checkpointAgeMs: number;
  readonly maxWalBytes: number;
  readonly maxWalAgeMs: number;
  readonly maxReadMs: number;
}

/** Initial qualification profile; final limits require the concurrent-load evidence. */
export const CONTROL_STORE_BUDGET: ControlStoreBudget = {
  checkpointBytes: 8 * 1024 * 1024,
  checkpointAgeMs: 1000,
  maxWalBytes: 32 * 1024 * 1024,
  maxWalAgeMs: 5000,
  maxReadMs: 250,
};

/** Scope-local overload; no transition was admitted when this error is thrown. */
export class ControlStoreBusyError extends Error {
  constructor() {
    super('Control database admission is blocked by checkpoint pressure.');
    this.name = 'ControlStoreBusyError';
  }
}

/** A physical-capacity refusal with proved rollback; the original failure remains private. */
export class ControlStoreNoSpaceError extends Error {
  /** Only the owning transaction can establish this definite non-commit classification. */
  constructor(cause: unknown) {
    super('Control database storage capacity is unavailable.', { cause });
    this.name = 'ControlStoreNoSpaceError';
  }
}

/** Keep driver failures out of domain refusals. A wrapper's own application code
 * cannot hide the first SQLite code, including an unrecognized extended code. */
export function controlStoreDriverFailure(
  error: unknown
): ControlStoreBusyError | ControlStoreNoSpaceError | string | undefined {
  const seen = new Set<object>();
  let cause = error;
  while (cause !== null && typeof cause === 'object' && seen.size < 8 && !seen.has(cause)) {
    seen.add(cause);
    if (cause instanceof ControlStoreBusyError || cause instanceof ControlStoreNoSpaceError)
      return cause;
    const code = 'code' in cause ? cause.code : undefined;
    if (typeof code === 'string' && (code.startsWith('SQLITE_') || code === 'ENOSPC')) return code;
    cause = 'cause' in cause ? cause.cause : undefined;
  }
  return undefined;
}

/** Recognizes only actual filesystem or SQLite capacity failures, without causal inference. */
function isNoSpace(error: unknown): boolean {
  return (
    error instanceof Error &&
    'code' in error &&
    (error.code === 'ENOSPC' || error.code === 'SQLITE_FULL')
  );
}

/** Current physical WAL size and conservative age since its last complete checkpoint. */
export interface ControlStorePressure {
  readonly walBytes: number;
  readonly walAgeMs: number;
}

/** SQLite's observed checkpoint progress, not proof that an external effect completed. */
export interface ControlCheckpoint extends ControlStorePressure {
  readonly busy: number;
  readonly log: number;
  readonly checkpointed: number;
}

const fileWriters = new Map<string, ControlStore>();
const memoryWriters = new WeakMap<Database.Database, ControlStore>();

/**
 * Applies owned-connection durability without converting an existing database.
 *
 * Incremental auto-vacuum must precede the first schema page. Existing authority
 * keeps its format; the authorized reset supplies fresh databases at cutover.
 *
 * @param sqlite Owned writable connection outside a transaction.
 */
export function configureOwnedSqlite(sqlite: Database.Database): void {
  if (sqlite.inTransaction) throw new Error('Database configuration requires no transaction.');
  if (sqlite.pragma('page_count', { simple: true }) === 0) {
    sqlite.pragma('auto_vacuum = INCREMENTAL');
  }
  sqlite.pragma('secure_delete = ON');
  sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('synchronous = FULL');
  sqlite.pragma('foreign_keys = ON');
}

/**
 * Returns the single process-local writer for an existing physical database.
 *
 * Duplicate handles resolve to the original writer's connection, not parallel
 * writers. Callers must use the callback connection for all transaction statements.
 * Scope opening, integrity, authority and handle lifetime remain with db.ts.
 *
 * @param sqlite Existing admitted writable connection.
 * @param budget Scope's qualified resource limits.
 * @returns Synchronous owning writer; this does not switch existing raw callers.
 */
export function controlStoreFor(
  sqlite: Database.Database,
  budget: ControlStoreBudget = CONTROL_STORE_BUDGET
): ControlStore {
  if (!sqlite.open || sqlite.readonly)
    throw new Error('Control writer requires writable authority.');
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
 * Synchronous transaction primitive with scope-local WAL backpressure.
 *
 * Callbacks contain bounded local SQL only. The database worker commits one request per transaction. File synchronization, external effects, notifications and waits belong outside SQL. A write returns only after COMMIT; uncertain acknowledgement uses the original receipt.
 */
class ControlStore implements CoreWriteControlStoreDecisionPort {
  private active = false;
  private completeCheckpointAt: number | null = null;
  private successfulCommitMs = 0;
  private uncheckpointedSince: number | null = null;

  /** Creates the owner through controlStoreFor, not from a second caller handle. */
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
      // Unknown pre-open WAL age cannot receive a fresh admission allowance.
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

  /** Reads pressure without holding a SQL read transaction or using wall-clock time. */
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
   * Synchronous worker transaction decision point (W4, D1-W4, A6, A7).
   *
   * Skips REVOKED cells before work, refuses expired deadlines with zero SQLite lock wait,
   * clamps `busy_timeout` to remaining monotonic budget, runs `tryWorkerDecide(cell)` immediately
   * before `COMMIT`, rechecks clock and still-revocable authority after winning `DECIDING`, and
   * returns the exact `StageCommitOutcome`. After `DECIDING`, errors never report `'aborted'`.
   */
  commitWithDecisionWord<Result>(
    input: ControlStoreDecisionCommitInput<Result>
  ): ControlStoreDecisionCommitResult<Result> {
    this.assertIdle();
    const { cell, deadline, stage, originalKey, apply, recheckStillRevocableAuthority } = input;
    const finalizePreDecidingNotCommitted = (): void => {
      if (!sealDecisionFinal(cell, 'OPEN', 'NOT_COMMITTED')) {
        sealDecisionFinal(cell, 'REVOKED', 'NOT_COMMITTED');
      }
    };

    const preWord = readDecisionWord(cell);
    if (preWord.generation !== cell.generation || preWord.state === 'REVOKED') {
      if (preWord.generation === cell.generation && preWord.state === 'REVOKED') {
        sealDecisionFinal(cell, 'REVOKED', 'NOT_COMMITTED');
      }
      return {
        stageOutcome: { stage, disposition: 'proved-not-committed', originalKey },
        reason: 'revoked',
        provedNotStarted: true,
      };
    }
    if (!hasRemainingTime(deadline)) {
      finalizePreDecidingNotCommitted();
      return {
        stageOutcome: { stage, disposition: 'proved-not-committed', originalKey },
        reason: 'expired',
        provedNotStarted: true,
      };
    }

    let pressure = this.pressure();
    if (
      pressure.walBytes >= this.budget.checkpointBytes ||
      pressure.walAgeMs >= this.budget.checkpointAgeMs
    ) {
      pressure = this.checkpoint();
    }
    if (
      pressure.walBytes >= this.budget.maxWalBytes ||
      pressure.walAgeMs >= this.budget.maxWalAgeMs
    ) {
      finalizePreDecidingNotCommitted();
      return {
        stageOutcome: { stage, disposition: 'proved-not-committed', originalKey },
        reason: 'checkpoint-pressure',
        provedNotStarted: true,
        error: new ControlStoreBusyError(),
      };
    }

    const postPressureWord = readDecisionWord(cell);
    if (postPressureWord.generation !== cell.generation || postPressureWord.state === 'REVOKED') {
      if (postPressureWord.generation === cell.generation && postPressureWord.state === 'REVOKED') {
        sealDecisionFinal(cell, 'REVOKED', 'NOT_COMMITTED');
      }
      return {
        stageOutcome: { stage, disposition: 'proved-not-committed', originalKey },
        reason: 'revoked',
        provedNotStarted: true,
      };
    }
    if (!hasRemainingTime(deadline)) {
      finalizePreDecidingNotCommitted();
      return {
        stageOutcome: { stage, disposition: 'proved-not-committed', originalKey },
        reason: 'expired',
        provedNotStarted: true,
      };
    }

    const lockCapMs = input.localLockCapMs ?? 5_000;
    const clampedLockMs = clampRemainingMs(deadline, lockCapMs);
    const busyTimeoutMs = Math.floor(clampedLockMs);
    const previousBusyTimeout = this.sqlite.pragma('busy_timeout', { simple: true }) as number;

    this.active = true;
    let handlerStarted = false;
    let decided = false;
    let committing = false;
    try {
      this.sqlite.pragma(`busy_timeout = ${busyTimeoutMs}`);
      try {
        this.sqlite.exec('BEGIN IMMEDIATE');
      } catch (lockError) {
        const afterLockFailWord = readDecisionWord(cell);
        if (
          afterLockFailWord.generation === cell.generation &&
          afterLockFailWord.state === 'REVOKED'
        ) {
          sealDecisionFinal(cell, 'REVOKED', 'NOT_COMMITTED');
          return {
            stageOutcome: { stage, disposition: 'proved-not-committed', originalKey },
            reason: 'revoked',
            provedNotStarted: true,
          };
        }
        finalizePreDecidingNotCommitted();
        const driverCode = controlStoreDriverFailure(lockError);
        if (!hasRemainingTime(deadline)) {
          return {
            stageOutcome: { stage, disposition: 'proved-not-committed', originalKey },
            reason: 'expired',
            provedNotStarted: true,
            error: lockError,
          };
        }
        if (typeof driverCode === 'string' && /^SQLITE_(BUSY|LOCKED)(_|$)/.test(driverCode)) {
          return {
            stageOutcome: { stage, disposition: 'proved-not-committed', originalKey },
            reason: 'busy-before-start',
            provedNotStarted: true,
            error: lockError,
          };
        }
        if (isNoSpace(lockError)) {
          return {
            stageOutcome: { stage, disposition: 'proved-not-committed', originalKey },
            reason: 'no-space',
            provedNotStarted: true,
            error: new ControlStoreNoSpaceError(lockError),
          };
        }
        return {
          stageOutcome: { stage, disposition: 'proved-not-committed', originalKey },
          reason: 'error',
          provedNotStarted: true,
          error: lockError,
        };
      }

      input.onCutpoint?.('after-lock-before-handler');

      const afterLockWord = readDecisionWord(cell);
      if (afterLockWord.generation !== cell.generation || afterLockWord.state === 'REVOKED') {
        this.sqlite.exec('ROLLBACK');
        if (afterLockWord.generation === cell.generation && afterLockWord.state === 'REVOKED') {
          sealDecisionFinal(cell, 'REVOKED', 'NOT_COMMITTED');
        }
        return {
          stageOutcome: { stage, disposition: 'proved-not-committed', originalKey },
          reason: 'revoked',
          provedNotStarted: true,
        };
      }
      if (!hasRemainingTime(deadline)) {
        this.sqlite.exec('ROLLBACK');
        finalizePreDecidingNotCommitted();
        return {
          stageOutcome: { stage, disposition: 'proved-not-committed', originalKey },
          reason: 'expired',
          provedNotStarted: true,
        };
      }

      const changesBefore = input.isVerifiedNoWrite
        ? ((this.sqlite.prepare('SELECT total_changes()').pluck().get() as number | undefined) ?? 0)
        : 0;
      handlerStarted = true;
      const result = apply(this.sqlite);
      this.assertSynchronous(result);

      if (input.isVerifiedNoWrite?.(result)) {
        const changesAfter =
          (this.sqlite.prepare('SELECT total_changes()').pluck().get() as number | undefined) ?? 0;
        if (changesAfter === changesBefore) {
          this.sqlite.exec('ROLLBACK');
          finalizePreDecidingNotCommitted();
          return {
            stageOutcome: { stage, disposition: 'proved-not-committed', originalKey },
            value: result,
            reason: 'no-write-verified',
            provedNotStarted: false,
          };
        }
      }

      input.onCutpoint?.('before-deciding-cas');

      const decision = tryWorkerDecide(cell);
      if (!decision.won) {
        this.sqlite.exec('ROLLBACK');
        if (
          decision.observed.generation === cell.generation &&
          decision.observed.state === 'REVOKED'
        ) {
          sealDecisionFinal(cell, 'REVOKED', 'NOT_COMMITTED');
        }
        return {
          stageOutcome: { stage, disposition: 'proved-not-committed', originalKey },
          reason: 'revoked',
          provedNotStarted: false,
        };
      }
      decided = true;

      // Recheck monotonic clock and still-revocable authority AFTER winning DECIDING and BEFORE COMMIT (D1-W4).
      if (!hasRemainingTime(deadline)) {
        this.sqlite.exec('ROLLBACK');
        const rolledBack = !this.sqlite.inTransaction;
        sealDecisionFinal(cell, 'DECIDING', rolledBack ? 'NOT_COMMITTED' : 'UNKNOWN');
        return {
          stageOutcome: {
            stage,
            disposition: rolledBack ? 'proved-not-committed' : 'unknown',
            originalKey,
          },
          reason: 'expired',
          provedNotStarted: false,
        };
      }
      if (recheckStillRevocableAuthority && !recheckStillRevocableAuthority()) {
        this.sqlite.exec('ROLLBACK');
        const rolledBack = !this.sqlite.inTransaction;
        sealDecisionFinal(cell, 'DECIDING', rolledBack ? 'NOT_COMMITTED' : 'UNKNOWN');
        return {
          stageOutcome: {
            stage,
            disposition: rolledBack ? 'proved-not-committed' : 'unknown',
            originalKey,
          },
          reason: 'authority-revoked',
          provedNotStarted: false,
        };
      }

      input.onCutpoint?.('after-deciding-before-commit');

      // D1-W4 final clock check right before COMMIT (also covers deadline expiry while paused at after-deciding-before-commit).
      if (!hasRemainingTime(deadline)) {
        this.sqlite.exec('ROLLBACK');
        const rolledBack = !this.sqlite.inTransaction;
        sealDecisionFinal(cell, 'DECIDING', rolledBack ? 'NOT_COMMITTED' : 'UNKNOWN');
        return {
          stageOutcome: {
            stage,
            disposition: rolledBack ? 'proved-not-committed' : 'unknown',
            originalKey,
          },
          reason: 'expired',
          provedNotStarted: false,
        };
      }

      // COMMIT can apply even when acknowledgement fails; retain conservative age first.
      this.uncheckpointedSince ??= performance.now();
      committing = true;
      const enteredCommit = performance.now();
      this.sqlite.exec('COMMIT');
      this.successfulCommitMs = performance.now() - enteredCommit;
      sealDecisionFinal(cell, 'DECIDING', 'COMMITTED');
      return {
        stageOutcome: { stage, disposition: 'committed', originalKey },
        value: result,
        reason: 'committed',
        provedNotStarted: false,
      };
    } catch (error) {
      let rolledBack = !committing && !this.sqlite.inTransaction;
      if (this.sqlite.inTransaction) {
        try {
          this.sqlite.exec('ROLLBACK');
          rolledBack = !this.sqlite.inTransaction;
        } catch {
          rolledBack = false;
        }
      }
      if (decided) {
        const finalDisposition =
          rolledBack && isNoSpace(error) ? 'proved-not-committed' : 'unknown';
        sealDecisionFinal(
          cell,
          'DECIDING',
          finalDisposition === 'unknown' ? 'UNKNOWN' : 'NOT_COMMITTED'
        );
        return {
          stageOutcome: { stage, disposition: finalDisposition, originalKey },
          reason: isNoSpace(error) && rolledBack ? 'no-space' : 'error',
          provedNotStarted: false,
          error: isNoSpace(error) && rolledBack ? new ControlStoreNoSpaceError(error) : error,
        };
      }
      if (rolledBack) {
        finalizePreDecidingNotCommitted();
      }
      return {
        stageOutcome: {
          stage,
          disposition: rolledBack ? 'proved-not-committed' : 'unknown',
          originalKey,
        },
        reason: isNoSpace(error) && rolledBack ? 'no-space' : 'error',
        provedNotStarted: !handlerStarted && rolledBack,
        error: isNoSpace(error) && rolledBack ? new ControlStoreNoSpaceError(error) : error,
      };
    } finally {
      if (this.sqlite.open) {
        try {
          this.sqlite.pragma(`busy_timeout = ${previousBusyTimeout}`);
        } catch {
          // Restore best-effort if handle was poisoned/closed during commit failure.
        }
      }
      this.active = false;
    }
  }

  // CORE-WRITE-DELETE-AT-MERGE: legacy write entry kept until runtime/worker-image-settlements-records.ts migrates off direct ControlStore.write().
  /**
   * Commits one bounded SQL body and its receipts, or rolls the whole body back.
   *
   * @param apply Bounded synchronous statements on the owning connection.
   * @returns Committed result; callers may publish disposable projections afterward.
   */
  write<T>(apply: (sqlite: Database.Database) => T): T {
    this.assertIdle();
    let pressure = this.pressure();
    if (
      pressure.walBytes >= this.budget.checkpointBytes ||
      pressure.walAgeMs >= this.budget.checkpointAgeMs
    ) {
      pressure = this.checkpoint();
    }
    if (
      pressure.walBytes >= this.budget.maxWalBytes ||
      pressure.walAgeMs >= this.budget.maxWalAgeMs
    ) {
      throw new ControlStoreBusyError();
    }
    this.active = true;
    let committing = false;
    try {
      this.sqlite.exec('BEGIN IMMEDIATE');
      const result = apply(this.sqlite);
      this.assertSynchronous(result);
      // COMMIT can apply even when acknowledgement fails; retain conservative age first.
      this.uncheckpointedSince ??= performance.now();
      committing = true;
      const enteredCommit = performance.now();
      this.sqlite.exec('COMMIT');
      this.successfulCommitMs = performance.now() - enteredCommit;
      return result;
    } catch (error) {
      let rolledBack = !committing && !this.sqlite.inTransaction;
      if (this.sqlite.inTransaction) {
        try {
          this.sqlite.exec('ROLLBACK');
          rolledBack = !this.sqlite.inTransaction;
        } catch {
          // Cleanup cannot replace the primary failure or establish non-commit.
        }
      }
      if (isNoSpace(error) && rolledBack) throw new ControlStoreNoSpaceError(error);
      throw error;
    } finally {
      this.active = false;
    }
  }

  /**
   * Reads one bounded page without retaining a transaction across caller waits.
   *
   * The caller must bound SQL work and result size; JavaScript cannot preempt a
   * synchronous query. Over-budget pages fail rather than return a usable cursor.
   *
   * @param select Bounded synchronous query; writes are disabled for this callback.
   * @returns Materialized page after its read transaction has ended.
   */
  read<T>(select: (sqlite: Database.Database) => T): T {
    this.assertIdle();
    const queryOnly = this.sqlite.pragma('query_only', { simple: true });
    this.active = true;
    const started = performance.now();
    try {
      this.sqlite.pragma('query_only = ON');
      this.sqlite.exec('BEGIN');
      const result = select(this.sqlite);
      this.assertSynchronous(result);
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

  /**
   * Makes bounded checkpoint progress; a pinned reader never causes a busy wait.
   *
   * Truncation follows complete PASSIVE progress, with zero busy timeout for the
   * possible reader race. A failed/blocked truncation retains pressure and bytes.
   *
   * @returns Actual progress and remaining pressure for admission/diagnosis.
   */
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
   * Reclaims at most 64 freelist pages and attempts the deletion checkpoint.
   *
   * @returns True only when no freelist pages or WAL bytes remain; blocked work is retryable.
   */
  reclaim(): boolean {
    this.assertIdle();
    if (this.checkpoint().walBytes !== 0) return false;
    this.sqlite.pragma('incremental_vacuum(64)');
    this.uncheckpointedSince ??= performance.now();
    const pressure = this.checkpoint();
    return pressure.walBytes === 0 && this.sqlite.pragma('freelist_count', { simple: true }) === 0;
  }

  /** Rejects nesting so one transition cannot acknowledge an enclosing uncommitted write. */
  private assertIdle(): void {
    if (this.active || this.sqlite.inTransaction) {
      throw new Error('Control database operation cannot nest an existing transaction.');
    }
  }

  /** Refuses accidental async callbacks before committing their synchronous prefix. */
  private assertSynchronous(value: unknown): void {
    if (value !== null && typeof value === 'object' && 'then' in value) {
      throw new Error('Control database callbacks must be synchronous.');
    }
  }
}

export type { DatabasePort } from './control-store-worker-client.js';
