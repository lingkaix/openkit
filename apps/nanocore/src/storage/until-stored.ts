import { setTimeout as delay } from 'node:timers/promises';
import { OperationError } from '../operation-error-core.js';
import { ControlStoreBusyError, ControlStoreNoSpaceError } from './control-store-config.js';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import { type AbsoluteMonotonicDeadline, remainingTimeMs } from './core-write-time.js';
import type { ControlWorkerFailureCode } from './core-write-types.js';

const FIRST_WAIT_MS = 100;
const LONGEST_WAIT_MS = 5_000;

/** Failures that say something about the storage at one moment, and nothing about the write. */
const PASSING_FAILURES: ReadonlySet<ControlWorkerFailureCode> = new Set([
  'busy',
  'commit-unknown',
  'frozen',
  'no-space',
  'not-open',
  'precondition',
  'unavailable',
]);

/** Whether the storage can take the same write later. A decision about its content stays the same. */
export function canStoreLater(error: unknown): boolean {
  if (error instanceof ControlStoreWorkerError)
    return error.commit === 'unknown' || PASSING_FAILURES.has(error.code);
  return (
    error instanceof ControlStoreBusyError ||
    error instanceof ControlStoreNoSpaceError ||
    (error instanceof OperationError && error.code === 'workspace_frozen')
  );
}

/**
 * Repeats one write until the storage takes it. The write must give the same result when it is repeated,
 * because an earlier attempt can be stored although its answer was lost.
 *
 * @throws The last error, when a repeat cannot help, the signal ends the wait, or the time is over.
 */
export async function untilStored<T>(
  write: () => Promise<T>,
  signal: AbortSignal,
  deadline?: AbsoluteMonotonicDeadline
): Promise<T> {
  for (let waitMs = FIRST_WAIT_MS; ; waitMs = Math.min(waitMs * 2, LONGEST_WAIT_MS)) {
    try {
      return await write();
    } catch (error) {
      const isOver = signal.aborted || (deadline && remainingTimeMs(deadline) <= waitMs);
      if (isOver || !canStoreLater(error)) throw error;
      await delay(waitMs, undefined, { signal }).catch(() => {});
    }
  }
}
