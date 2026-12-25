import {
  createLifecycleDeadline,
  LIFECYCLE_DEFAULTS,
  type LifecycleDeadline,
  SYSTEM_WORKER_CLOCK,
  type WorkerClock,
} from './lifecycle-deadline.js';
import { nativeStartupAdmission } from './native-startup.js';

const controlClocks = new WeakMap<NativeOpenControl, WorkerClock>();

/** Internal expiry marker; each wait still names the phase it was performing. */
class NativeOpenExpiryError extends Error {}

/** One interruption owner and monotonic deadline for a single native session open. */
export interface NativeOpenControl {
  /** Original total open allowance; `workRemainingMs` reserves the cleanup tail. */
  readonly deadline: LifecycleDeadline;
  /** Aborted at the ordinary-work boundary or by the owner that withdraws the open. */
  readonly signal: AbortSignal;
  /** Withdraws this open with an owner-supplied reason. */
  abort(reason?: unknown): void;
  /** Aborts ordinary work because the deadline's own work boundary has been reached. */
  expire(): void;
  /** Releases the unused deadline sleeper once the open has an outcome. */
  disarm(): void;
}

/** Creates the sole open controller; the reserved tail remains available only to cleanup. */
export function createNativeOpenControl(
  allowanceMs: number,
  cleanupTailMs: number = LIFECYCLE_DEFAULTS.nativeStopCleanupTailMs,
  clock: WorkerClock = SYSTEM_WORKER_CLOCK
): NativeOpenControl {
  const deadline = createLifecycleDeadline(allowanceMs, cleanupTailMs, clock);
  const controller = new AbortController();
  const sleeper = new AbortController();
  let disarmed = false;
  const expire = () => {
    if (!controller.signal.aborted) {
      controller.abort(new NativeOpenExpiryError('Native session open deadline expired.'));
    }
  };
  controller.signal.addEventListener('abort', () => sleeper.abort(), { once: true });
  const workMs = deadline.workRemainingMs();
  if (workMs <= 0) {
    expire();
  } else {
    void clock.sleep(workMs, sleeper.signal).then(
      () => {
        if (!disarmed && !sleeper.signal.aborted) expire();
      },
      () => undefined
    );
  }
  const control: NativeOpenControl = {
    deadline,
    signal: controller.signal,
    abort(reason) {
      if (!controller.signal.aborted) controller.abort(reason);
    },
    expire,
    disarm() {
      disarmed = true;
      sleeper.abort();
    },
  };
  controlClocks.set(control, clock);
  return control;
}

/** One owner refusal for the current interruption or exhausted ordinary-work allowance. */
function openRefusal(control: NativeOpenControl, failure: () => Error): Error {
  if (control.signal.aborted) {
    const reason: unknown = control.signal.reason;
    if (reason instanceof Error && !(reason instanceof NativeOpenExpiryError)) return reason;
  }
  return failure();
}

/** Throws before an effect starts when the open's one owner has already ended ordinary work. */
export function throwIfNativeOpenInterrupted(
  control: NativeOpenControl,
  failure: () => Error
): void {
  if (control.signal.aborted) throw openRefusal(control, failure);
  if (control.deadline.workRemainingMs() <= 0) {
    control.expire();
    throw openRefusal(control, failure);
  }
}

/**
 * Races one wait with the open's single interruption owner. The wait starts lazily only after
 * the pre-check, and a result that arrives after the allowance is still refused.
 */
export async function raceNativeOpenWait<T>(
  control: NativeOpenControl,
  start: () => Promise<T>,
  failure: () => Error,
  options?: { readonly cleanup?: boolean }
): Promise<T> {
  if (options?.cleanup) {
    // Cleanup does not re-enter ordinary work when the interruption signal is already aborted,
    // but it still cannot use time beyond the original open.
    const remaining = control.deadline.remainingMs();
    if (remaining <= 0) throw failure();
    const clock = controlClocks.get(control) ?? SYSTEM_WORKER_CLOCK;
    const sleeper = new AbortController();
    const expired = new Promise<never>((_resolve, reject) => {
      void clock.sleep(remaining, sleeper.signal).then(
        () => {
          if (!sleeper.signal.aborted) reject(failure());
        },
        () => undefined
      );
    });
    try {
      const value = await Promise.race([start(), expired]);
      if (control.deadline.remainingMs() <= 0) throw failure();
      return value;
    } finally {
      sleeper.abort();
      void expired.catch(() => undefined);
    }
  }
  throwIfNativeOpenInterrupted(control, failure);
  let abort: (() => void) | undefined;
  const interrupted = new Promise<never>((_resolve, reject) => {
    abort = () => reject(openRefusal(control, failure));
    if (control.signal.aborted) abort();
    else control.signal.addEventListener('abort', abort, { once: true });
  });
  try {
    try {
      const value = await Promise.race([start(), interrupted]);
      throwIfNativeOpenInterrupted(control, failure);
      return value;
    } catch (error) {
      throwIfNativeOpenInterrupted(control, failure);
      throw error;
    }
  } finally {
    if (abort) control.signal.removeEventListener('abort', abort);
    void interrupted.catch(() => undefined);
  }
}

/** Runs one adapter open inside the shared startup gate using the open's one controller. */
export async function runNativeOpenAdmission<T>(
  supplied: NativeOpenControl | undefined,
  clock: WorkerClock,
  work: (control: NativeOpenControl) => Promise<T>
): Promise<T> {
  const control =
    supplied ?? createNativeOpenControl(LIFECYCLE_DEFAULTS.nativeOpenMs, undefined, clock);
  try {
    return await nativeStartupAdmission.run(() => work(control), control.signal);
  } finally {
    if (!supplied) control.disarm();
  }
}
