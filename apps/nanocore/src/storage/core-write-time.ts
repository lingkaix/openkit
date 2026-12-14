/** Monotonic timestamp in milliseconds sourced from the process-wide `process.hrtime.bigint()` clock shared across Main and all worker threads. */
export type MonotonicMs = number & { readonly __brand: 'MonotonicMs' };

/** Non-negative remaining budget in milliseconds derived from an absolute monotonic deadline. */
export type RemainingTimeMs = number & { readonly __brand: 'RemainingTimeMs' };

/** Absolute monotonic deadline propagated end-to-end across Main, worker threads, and SQLite waits (W1, D1-W4). */
export interface AbsoluteMonotonicDeadline {
  readonly deadlineMs: MonotonicMs;
  readonly originBudgetMs: number;
}

/**
 * Reads the current process-wide monotonic clock in milliseconds.
 * Uses `process.hrtime.bigint()` (rather than per-thread `performance.now()`) so absolute deadlines stay valid across `worker_threads`.
 */
export function nowMonotonicMs(): MonotonicMs {
  return (Number(process.hrtime.bigint()) / 1_000_000) as MonotonicMs;
}

/** Constructs an absolute monotonic deadline from a caller-supplied non-negative timeout budget. */
export function deadlineFromTimeoutMs(
  timeoutMs: number,
  nowMs: MonotonicMs = nowMonotonicMs()
): AbsoluteMonotonicDeadline {
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
    throw new RangeError('Command timeout budget must be a finite non-negative number.');
  }
  return Object.freeze({
    deadlineMs: (nowMs + timeoutMs) as MonotonicMs,
    originBudgetMs: timeoutMs,
  });
}

/** Computes remaining monotonic time; returns `0` once expired so callers never wait when no time is left (D1-W4). */
export function remainingTimeMs(
  deadline: AbsoluteMonotonicDeadline,
  nowMs: MonotonicMs = nowMonotonicMs()
): RemainingTimeMs {
  const remaining = deadline.deadlineMs - nowMs;
  return Math.max(remaining, 0) as RemainingTimeMs;
}

/** Returns whether strictly positive monotonic budget remains before `deadline`. */
export function hasRemainingTime(
  deadline: AbsoluteMonotonicDeadline,
  nowMs: MonotonicMs = nowMonotonicMs()
): boolean {
  return remainingTimeMs(deadline, nowMs) > 0;
}

/** Bounds a local wait (such as a SQLite busy timeout) by both the command's remaining deadline and a local cap. */
export function clampRemainingMs(
  deadline: AbsoluteMonotonicDeadline,
  capMs: number,
  nowMs: MonotonicMs = nowMonotonicMs()
): RemainingTimeMs {
  if (!Number.isFinite(capMs) || capMs < 0) {
    throw new RangeError('Wait cap must be a finite non-negative number.');
  }
  const remaining = remainingTimeMs(deadline, nowMs);
  return Math.min(remaining, capMs) as RemainingTimeMs;
}

/** Narrows a child deadline so a dependent step can never outlive its parent deadline (W2, A3). */
export function narrowDeadline(
  parent: AbsoluteMonotonicDeadline,
  child: AbsoluteMonotonicDeadline
): AbsoluteMonotonicDeadline {
  return child.deadlineMs <= parent.deadlineMs ? child : parent;
}
