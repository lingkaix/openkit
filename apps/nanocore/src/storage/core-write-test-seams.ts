import type { CommandFinalAck, DecodedDecisionWord } from './core-write-decision-word.js';
import type { CoreWriteOriginalKey } from './core-write-original-key.js';
import type { MonotonicMs } from './core-write-time.js';

/** Named deterministic cutpoints where independent witnesses (X1-X8) may pause a worker host (c0-brief item 4). */
export type WorkerPauseCutpoint =
  | 'before-dequeue'
  | 'after-lock-before-handler'
  | 'before-deciding-cas'
  | 'after-deciding-before-commit'
  | 'after-commit-before-reply';

/** Filter selecting which command triggers a pause or post-commit kill seam. */
export interface WorkerSeamTarget {
  readonly hostIndex?: 0 | 1 | 2 | 3 | 4 | undefined;
  readonly databaseKey?: string | undefined;
  readonly operation?: string | undefined;
  readonly originalKey?: CoreWriteOriginalKey | undefined;
}

/** Observation delivered when a paused worker reaches its armed cutpoint. */
export interface WorkerPauseObservation {
  readonly hostIndex: 0 | 1 | 2 | 3 | 4;
  readonly hostIncarnation: string;
  readonly databaseKey: string;
  readonly commandId: string;
  readonly operation: string;
  readonly cutpoint: WorkerPauseCutpoint;
  readonly decisionWord: DecodedDecisionWord;
  readonly observedAtMs: MonotonicMs;
}

/** Handle returned when arming one worker pause cutpoint. */
export interface WorkerPauseHandle {
  readonly reached: Promise<WorkerPauseObservation>;
  release(): void;
  disarm(): void;
}

/** Observation delivered when the worker process/thread is killed strictly after COMMIT and before reply. */
export interface PostCommitKillObservation {
  readonly hostIndex: 0 | 1 | 2 | 3 | 4;
  readonly hostIncarnation: string;
  readonly databaseKey: string;
  readonly commandId: string;
  readonly originalKey: CoreWriteOriginalKey;
  readonly committedAtMs: MonotonicMs;
}

/** Handle returned when arming one deterministic post-COMMIT / pre-reply worker termination (X6). */
export interface PostCommitKillHandle {
  readonly killed: Promise<PostCommitKillObservation>;
  disarm(): void;
}

/** SQLite lock modes supported by the external lock-holder seam for X3 lock-wait expiry and X6 recovery witnesses. */
export type SqliteExternalLockMode = 'immediate' | 'exclusive';

/** Handle keeping an external SQLite write lock open until `release()` is called. */
export interface SqliteExternalLockHandle {
  readonly dbPath: string;
  readonly mode: SqliteExternalLockMode;
  release(): void;
}

/**
 * Unified test-seam contract for the independent witness author (X1-X8) (c0-brief item 4).
 * C0 defines types and an inert default; C1/C2 wire the live test-only implementations behind explicit test flags.
 */
export interface CoreWriteTestSeams {
  /** Arms a deterministic pause at a named worker cutpoint. */
  pauseWorkerAt(cutpoint: WorkerPauseCutpoint, target?: WorkerSeamTarget): WorkerPauseHandle;

  /** Subscribes to every correlated `CommandFinalAck` emitted across worker hosts. */
  observeAck(listener: (ack: CommandFinalAck) => void): () => void;

  /** Arms a one-shot worker process/thread kill strictly after SQLite COMMIT and before sending the ACK reply. */
  armKillAfterCommitBeforeReply(target: WorkerSeamTarget): PostCommitKillHandle;

  /** Acquires an external SQLite write lock on `dbPath` so tests can deterministically exercise lock-wait expiry. */
  holdSqliteLock(dbPath: string, mode?: SqliteExternalLockMode): Promise<SqliteExternalLockHandle>;
}

/** Inert C0 placeholder implementation throwing on activation until C1/C2 wire the live test harness. */
export function createInertCoreWriteTestSeams(): CoreWriteTestSeams {
  const unavailable = (name: string): never => {
    throw new Error(`CoreWriteTestSeams.${name} is not wired yet (implemented in C1/C2).`);
  };
  return Object.freeze({
    pauseWorkerAt: () => unavailable('pauseWorkerAt'),
    observeAck: () => unavailable('observeAck'),
    armKillAfterCommitBeforeReply: () => unavailable('armKillAfterCommitBeforeReply'),
    holdSqliteLock: async () => unavailable('holdSqliteLock'),
  });
}
