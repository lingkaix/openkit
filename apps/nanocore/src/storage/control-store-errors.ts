import { registerOperatorCauseProjector } from '@openkit/protocol/operator-cause-log';
import { isSqliteLockError } from '../operation-error-core.js';
import { ControlStoreWorkerError } from './control-store-worker-error.js';

/** Closed set of limiting conditions for a non-committed ControlStoreBusyError refusal (NC6). */
export type ControlStoreBusyLimitingCondition =
  | 'wal_pressure_bytes'
  | 'wal_pressure_age'
  | 'deadline_exceeded'
  | 'sqlite_lock_busy'
  | 'unknown';

/** Content-free checkpoint progress measured at refusal time, or explicitly unavailable. */
export type ControlStoreBusyCheckpointProgress =
  | {
      readonly available: true;
      readonly walBytes: number;
      readonly walAgeMs: number;
      readonly busy: boolean | null;
      readonly loggedFrames: number | null;
      readonly copiedFrames: number | null;
    }
  | {
      readonly available: false;
    };

/** Content-free refusal diagnostic carried on ControlStoreBusyError across the storage boundary. */
export interface ControlStoreBusyDiagnostic {
  readonly operation?: string | undefined;
  readonly mode: 'read' | 'write' | 'unknown';
  readonly limitingCondition: ControlStoreBusyLimitingCondition;
  readonly actualValue: number | null;
  readonly configuredBound: number | null;
  readonly checkpointProgress: ControlStoreBusyCheckpointProgress;
}

const DEFAULT_BUSY_DIAGNOSTIC: ControlStoreBusyDiagnostic = Object.freeze({
  mode: 'unknown',
  limitingCondition: 'unknown',
  actualValue: null,
  configuredBound: null,
  checkpointProgress: Object.freeze({ available: false }),
});

const BUSY_MESSAGES: Record<ControlStoreBusyLimitingCondition, string> = {
  wal_pressure_bytes: 'Control database admission is blocked by checkpoint pressure.',
  wal_pressure_age: 'Control database admission is blocked by checkpoint pressure.',
  deadline_exceeded: 'Control database admission exceeded its remaining call deadline.',
  sqlite_lock_busy: 'Control database admission is blocked by lock contention.',
  unknown: 'Control database admission is temporarily unavailable.',
};

/** Fixed safe message for one closed ControlStoreBusyLimitingCondition. */
export function controlStoreBusyMessage(condition: ControlStoreBusyLimitingCondition): string {
  return BUSY_MESSAGES[condition];
}

/** Scope-local overload; no transition was admitted when this error is thrown. */
export class ControlStoreBusyError extends Error {
  readonly diagnostic: ControlStoreBusyDiagnostic;

  constructor(
    options?: ErrorOptions & { readonly diagnostic?: ControlStoreBusyDiagnostic | undefined }
  ) {
    const diagnostic = options?.diagnostic ?? DEFAULT_BUSY_DIAGNOSTIC;
    super(controlStoreBusyMessage(diagnostic.limitingCondition), options);
    this.name = 'ControlStoreBusyError';
    this.diagnostic = diagnostic;
  }
}

/** A physical-capacity refusal with proved rollback; the original failure remains private. */
export class ControlStoreNoSpaceError extends Error {
  /** Only the owning transaction can establish this definite non-commit classification. */
  constructor(cause: unknown, options?: ErrorOptions) {
    super('Control database storage capacity is unavailable.', options ?? { cause });
    this.name = 'ControlStoreNoSpaceError';
  }
}

/** True for the failure that the file system or SQLite itself reports when there is no room. */
export function isNoSpaceFailure(error: unknown): boolean {
  return (
    error instanceof Error &&
    'code' in error &&
    (error.code === 'ENOSPC' || error.code === 'SQLITE_FULL')
  );
}

/** True when storage says that it had no room, also when nobody knows whether the write was stored. */
export function isStorageFullError(error: unknown): boolean {
  return (
    error instanceof ControlStoreNoSpaceError ||
    (error instanceof ControlStoreWorkerError && error.code === 'no-space')
  );
}

/**
 * The code for a write when nobody knows whether it was stored. That storage had no room is a second
 * fact, and a person can act on it, so the code keeps it.
 */
export function unknownCommitCode(cause: unknown): 'no-space' | 'commit-unknown' {
  return isStorageFullError(cause) || isNoSpaceFailure(cause) ? 'no-space' : 'commit-unknown';
}

/** True when `error` is a typed off-Main or control-store busy or unavailable refusal, without loading a native SQLite driver. */
export function isControlStoreUnavailableError(
  error: unknown
): error is ControlStoreBusyError | ControlStoreWorkerError {
  return (
    error instanceof ControlStoreBusyError ||
    (error instanceof ControlStoreWorkerError &&
      (error.code === 'busy' || error.code === 'unavailable' || error.commit === 'unknown'))
  );
}

/**
 * True when storage changed nothing and refused only because it was busy: another process used the
 * database, or the work waited too long for its turn. The condition passes, so it is never evidence
 * of damage. A code that translates failures passes this one on instead of replacing it. An unknown
 * result of a commit is not one of these.
 */
export function isTemporaryStorageRefusal(error: unknown): boolean {
  return (
    isSqliteLockError(error) ||
    error instanceof ControlStoreBusyError ||
    (error instanceof ControlStoreWorkerError &&
      error.code === 'busy' &&
      error.commit === 'not-committed')
  );
}

/**
 * True when storage did not do its work in time, or nobody knows whether it did: it was busy, gave no
 * answer or had no space. The callers of storage wrap such an error, so the whole chain of causes
 * counts. It says nothing about the thing that the caller asked for.
 */
export function storageGaveNoAnswer(error: unknown): boolean {
  const seen = new Set<unknown>();
  for (let cause = error; cause instanceof Error && !seen.has(cause); cause = cause.cause) {
    if (
      isControlStoreUnavailableError(cause) ||
      isSqliteLockError(cause) ||
      isStorageFullError(cause)
    )
      return true;
    seen.add(cause);
  }
  return false;
}

registerOperatorCauseProjector(ControlStoreBusyError, (error) => {
  const diagnostic =
    error instanceof ControlStoreBusyError ? error.diagnostic : DEFAULT_BUSY_DIAGNOSTIC;
  return {
    class: 'ControlStoreBusyError',
    code: diagnostic.limitingCondition,
    message: controlStoreBusyMessage(diagnostic.limitingCondition),
  };
});

registerOperatorCauseProjector(ControlStoreNoSpaceError, () => ({
  class: 'ControlStoreNoSpaceError',
  code: 'no_space',
  message: 'Control database storage capacity is unavailable.',
}));
