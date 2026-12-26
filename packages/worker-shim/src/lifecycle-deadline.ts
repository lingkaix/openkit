import { readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';

/** Monotonic and diagnostic clock surface for worker-control schedules and deadlines. */
export interface WorkerClock {
  /** Current monotonic time in milliseconds. */
  now(): number;
  /** Current Unix epoch time in milliseconds. */
  epochMs(): number;
  /** Waits for the requested duration unless cancelled by signal. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

/** Production clock backed by the process monotonic timer, epoch clock, and Node timers. */
export const SYSTEM_WORKER_CLOCK: WorkerClock = {
  now: () => performance.now(),
  epochMs: () => Date.now(),
  sleep: (ms, signal) =>
    new Promise<void>((resolve, reject) => {
      const abortError = () =>
        signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError');
      if (signal?.aborted) {
        reject(abortError());
        return;
      }
      const cleanup = () => signal?.removeEventListener('abort', abort);
      const timer = setTimeout(() => {
        cleanup();
        resolve();
      }, ms);
      const abort = () => {
        clearTimeout(timer);
        cleanup();
        reject(abortError());
      };
      signal?.addEventListener('abort', abort, { once: true });
    }),
};

/** Shared lifecycle defaults; adapter-specific limits stay in their owners until adoption. */
export const LIFECYCLE_DEFAULTS = {
  /**
   * Minimum monotonic wait in milliseconds after an empty (`204`) Harness poll, with at most one
   * early poll per completed command (commands that finish before the next poll coalesce into one
   * early wake; subsequent empty polls with no newly completed command wait the full minimum).
   * Replaces the exception-free empty-poll cadence in `legacy:docs/specs/20260703-worker_control_protocol.md`;
   * see `docs/decisions/20261226-worker_shim_poll_cadence_on_command_completion.md`.
   */
  harnessPollMinimumMs: 250,
  /** Experience default: loaded-host startup missed the former 8s listen ceiling, and the controlled slow-listen regression takes 8.25s. The former listen/session/MCP windows total 24s plus 4s cleanup; 60s leaves loading and preparation margin. */
  nativeOpenMs: 60_000,
  /** Experience default: at most two cold starts, reduced by Sandbox CPU quota and affinity (#245). */
  nativeStartupConcurrency: nativeStartupConcurrency(),
  /** Preserves the existing eight-second native control exchange ceiling. */
  nativeRequestMs: 8_000,
  nativeStopMs: 10_000,
  /** Two existing two-second dedicated-process signal windows belong to cleanup. */
  nativeStopCleanupTailMs: 4_000,
  workerControlRequestMs: 10_000,
  workerControlRetryMs: 250,
  workerControlReadinessMs: 10_000,
  workerHeartbeatIntervalMs: 1_000,
} as const;

/** Caps startup by whole CPUs in the Sandbox's mounted cgroup v2 quota and scheduler affinity. */
function nativeStartupConcurrency(): number {
  let quotaCpus = Number.POSITIVE_INFINITY;
  try {
    const fields = /^(max|[1-9]\d*)\s+([1-9]\d*)$/.exec(
      readFileSync('/sys/fs/cgroup/cpu.max', 'utf8').trim()
    );
    if (!fields) return 1;
    const period = Number(fields[2]);
    if (!Number.isFinite(period)) return 1;
    if (fields[1] !== 'max') {
      const quota = Number(fields[1]);
      if (!Number.isFinite(quota)) return 1;
      quotaCpus = quota / period;
    }
  } catch (error) {
    // A missing controller has no quota. An unreadable quota must not allow an extra cold start.
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') return 1;
  }
  return Math.max(1, Math.min(2, availableParallelism(), Math.floor(quotaCpus)));
}

let injectedDeadlineClock: WorkerClock | undefined;

/** Package-internal factory that binds a LifecycleDeadline to an explicit WorkerClock. */
export function createLifecycleDeadline(
  budgetMs: number,
  cleanupTailMs = 0,
  clock: WorkerClock = SYSTEM_WORKER_CLOCK
): LifecycleDeadline {
  if (clock === SYSTEM_WORKER_CLOCK) {
    return new LifecycleDeadline(budgetMs, cleanupTailMs);
  }
  injectedDeadlineClock = clock;
  try {
    return new LifecycleDeadline(budgetMs, cleanupTailMs);
  } finally {
    injectedDeadlineClock = undefined;
  }
}

/** One local monotonic budget, independent of Core lease authority and native progress. */
export class LifecycleDeadline {
  private readonly clock: WorkerClock;
  private readonly endsAt: number;
  private readonly cleanupTailMs: number;

  /** Starts one operation budget, reserving its final portion for cleanup and escalation. */
  public constructor(budgetMs: number, cleanupTailMs = 0) {
    const clock = injectedDeadlineClock ?? SYSTEM_WORKER_CLOCK;
    injectedDeadlineClock = undefined;
    this.clock = clock;
    this.endsAt = clock.now() + budgetMs;
    this.cleanupTailMs = Math.min(budgetMs, cleanupTailMs);
  }

  /** Remaining total time, optionally capped by a local exchange ceiling; never a new budget. */
  public remainingMs(maximumMs = Number.POSITIVE_INFINITY): number {
    return Math.max(0, Math.min(maximumMs, this.endsAt - this.clock.now()));
  }

  /** Remaining ordinary-work time; the reserved tail is available only through remainingMs. */
  public workRemainingMs(maximumMs = Number.POSITIVE_INFINITY): number {
    return Math.max(0, Math.min(maximumMs, this.remainingMs() - this.cleanupTailMs));
  }
}
