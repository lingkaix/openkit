import type {
  SchedulerAdmissionDenialReason,
  SchedulerAdmissionStatus,
} from '../storage/schema/index.js';
import type { CoreSchedulerQueueEntry } from './scheduler-records.js';

/*
 * Scheduler admission transitions (`#990`).
 *
 * Enqueue, denial and cancellation use these decisions before their SQLite
 * writes. Execution owns the order of claims.
 */

/** Transitions accepted by queue commands. Execution settles attempts separately, including cancellation after admission. */
export const SCHEDULER_QUEUE_TRANSITIONS: Readonly<
  Record<SchedulerAdmissionStatus, readonly SchedulerAdmissionStatus[]>
> = Object.freeze({
  queued: ['admitted', 'denied', 'cancelled', 'expired'],
  admitted: ['expired'],
  denied: ['cancelled'],
  cancelled: [],
  expired: [],
});

/** Whether a scheduler admission entry may move from `from` to `to`. */
export function canTransitionSchedulerAdmission(
  from: SchedulerAdmissionStatus,
  to: SchedulerAdmissionStatus
): boolean {
  return SCHEDULER_QUEUE_TRANSITIONS[from]?.includes(to) ?? false;
}

/** Command evaluated against an existing scheduler admission row before SQL mutation. */
export type SchedulerQueueTransitionCommand =
  | { readonly action: 'admit' }
  | { readonly action: 'deny'; readonly denialReason: SchedulerAdmissionDenialReason }
  | { readonly action: 'cancel' }
  | { readonly action: 'expire' };

/** Outcome of validating a queue status transition. */
export type SchedulerQueueTransitionDecision =
  | {
      readonly ok: true;
      readonly from: SchedulerAdmissionStatus;
      readonly to: SchedulerAdmissionStatus;
      readonly denialReason: SchedulerAdmissionDenialReason | null;
    }
  | {
      readonly ok: false;
      readonly code: 'scheduler_admission_not_found' | 'scheduler_admission_conflict';
      readonly check: string;
    };

/** Decides whether `command` is legal for `entry` and returns the exact target columns. */
export function decideSchedulerQueueTransition(
  entry: Pick<CoreSchedulerQueueEntry, 'status'> | null,
  command: SchedulerQueueTransitionCommand
): SchedulerQueueTransitionDecision {
  if (!entry) {
    return {
      ok: false,
      code: 'scheduler_admission_not_found',
      check: `${command.action}-present`,
    };
  }
  const target: SchedulerAdmissionStatus =
    command.action === 'admit'
      ? 'admitted'
      : command.action === 'deny'
        ? 'denied'
        : command.action === 'cancel'
          ? 'cancelled'
          : 'expired';
  if (!canTransitionSchedulerAdmission(entry.status, target)) {
    return {
      ok: false,
      code: 'scheduler_admission_conflict',
      check: `${command.action}-status`,
    };
  }
  return {
    ok: true,
    from: entry.status,
    to: target,
    denialReason: command.action === 'deny' ? command.denialReason : null,
  };
}

/** Pure admission decision for `scheduler.enqueue`: replay, conflict, capacity refusal, or insert. */
export type SchedulerEnqueueDecision =
  | { readonly kind: 'replay'; readonly entry: CoreSchedulerQueueEntry }
  | { readonly kind: 'insert' }
  | {
      readonly kind: 'refuse';
      readonly code: 'scheduler_admission_conflict' | 'scheduler_queue_full';
      readonly check: string;
    };

/**
 * Decides whether an enqueue request replays an existing admission, conflicts with an existing
 * admission, hits the waiting bound, or inserts a new queued entry.
 */
export function decideSchedulerEnqueue(input: {
  readonly existing: CoreSchedulerQueueEntry | null;
  readonly queueEntryId: string;
  readonly inputHash: string;
  readonly queuedCount: number;
  readonly othersWaiting: number;
  readonly waitingLimit: number;
}): SchedulerEnqueueDecision {
  const { existing, queueEntryId, inputHash, queuedCount, othersWaiting, waitingLimit } = input;
  if (existing) {
    if (existing.queueEntryId !== queueEntryId || existing.inputHash !== inputHash) {
      return {
        kind: 'refuse',
        code: 'scheduler_admission_conflict',
        check: 'enqueue-conflict',
      };
    }
    return { kind: 'replay', entry: existing };
  }
  if (queuedCount + othersWaiting >= waitingLimit) {
    return {
      kind: 'refuse',
      code: 'scheduler_queue_full',
      check: 'queue-bound',
    };
  }
  return { kind: 'insert' };
}
