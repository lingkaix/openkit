import { setTimeout as delay } from 'node:timers/promises';
import { OperationError } from '../operation-error-core.js';
import { ControlStoreBusyError, ControlStoreNoSpaceError } from './control-store-config.js';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import {
  type AbsoluteMonotonicDeadline,
  type MonotonicMs,
  nowMonotonicMs,
  remainingTimeMs,
} from './core-write-time.js';
import type { ControlWorkerFailureCode } from './core-write-types.js';

const FIRST_WAIT_MS = 100;
const LONGEST_WAIT_MS = 5_000;

/**
 * Why the storage did not take a write that is correct.
 *
 * `passing`: only now, so that a repeat helps. `database`: the file of the database is gone or is not the
 * one that the storage opened, so that a repeat helps only after somebody put the right file back.
 */
export type StorageRefusal = 'passing' | 'database';

const REFUSALS: Partial<Record<ControlWorkerFailureCode, StorageRefusal>> = {
  busy: 'passing',
  'commit-unknown': 'passing',
  frozen: 'passing',
  'no-space': 'passing',
  unavailable: 'passing',
  'not-open': 'database',
  precondition: 'database',
  replaced: 'database',
};

/** Tells why the storage did not take a write, or null when it decided about the content of the write. */
export function refusalOf(error: unknown): StorageRefusal | null {
  if (error instanceof ControlStoreWorkerError)
    return error.commit === 'unknown' ? 'passing' : (REFUSALS[error.code] ?? null);
  const isPassing =
    error instanceof ControlStoreBusyError ||
    error instanceof ControlStoreNoSpaceError ||
    (error instanceof OperationError && error.code === 'workspace_frozen');
  return isPassing ? 'passing' : null;
}

/**
 * Repeats one write until the storage takes it. The write must give the same result when it is repeated,
 * because an earlier attempt can be stored although its answer was lost.
 *
 * @param write Gets how many milliseconds are left before the deadline, for each of its storage calls.
 * @param mayRepeat Decides after each failure whether another attempt can help.
 * @throws The last error, when a repeat cannot help, the signal ends the wait, or the time is over.
 */
export async function untilStored<T>(
  write: (timeLeft: () => number | undefined) => Promise<T>,
  mayRepeat: (error: unknown) => boolean,
  {
    signal,
    deadline,
    now = nowMonotonicMs,
    sleep = (ms, ended) =>
      delay(ms, undefined, { signal: ended }).then(
        () => undefined,
        () => undefined
      ),
  }: {
    signal: AbortSignal;
    deadline?: AbsoluteMonotonicDeadline | undefined;
    now?: (() => MonotonicMs) | undefined;
    sleep?: ((ms: number, signal: AbortSignal) => Promise<void>) | undefined;
  }
): Promise<T> {
  const timeLeft = () => deadline && remainingTimeMs(deadline, now());
  const isOver = () => signal.aborted || timeLeft() === 0;
  for (let waitMs = FIRST_WAIT_MS; ; waitMs = Math.min(waitMs * 2, LONGEST_WAIT_MS)) {
    try {
      return await write(timeLeft);
    } catch (error) {
      if (!mayRepeat(error) || isOver()) throw error;
      await sleep(Math.min(waitMs, timeLeft() ?? waitMs), signal);
      if (isOver()) throw error;
    }
  }
}
