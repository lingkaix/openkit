import {
  type HumanAttentionAction,
  type HumanAttentionRow,
  operationHttpPath,
} from '@openkit/app-api-schemas';
import { type AttentionSource, openThreadAction } from '../entry/attention.js';
import {
  listOpenWorkerAttemptsOffMain,
  type OpenWorkerAttemptSummary,
} from './execution-turn-storage-ops.js';
import type { CoreSchedulerQueueEntry } from './scheduler-records.js';
import { listWorkspaceSchedulerAdmissionsOffMain } from './scheduler-storage-ops.js';
import { listWorkspaceWorkerRecoveryOffMain } from './worker-checkpoint-storage-ops.js';

function schedulerAdmissionTitle(entry: CoreSchedulerQueueEntry): string {
  return entry.status === 'denied' ? 'Worker scheduling is blocked' : 'Worker turn is queued';
}

function schedulerAdmissionSummary(entry: CoreSchedulerQueueEntry): string {
  if (entry.denialReason === 'queue-full') return 'The worker admission queue is full.';
  if (entry.denialReason === 'authority-denied') {
    return 'Current launch authority is unavailable for this Turn.';
  }
  if (entry.status === 'denied') return 'The scheduler denied this worker turn.';
  return 'The worker turn is waiting for scheduler capacity.';
}

function schedulerAdmissionActions(entry: CoreSchedulerQueueEntry): HumanAttentionAction[] {
  // No Retry for a denied entry: its Turn has ended, and an ended Turn never runs again.
  return [
    openThreadAction(entry.threadId),
    {
      kind: 'abort',
      label: 'Cancel',
      method: 'POST',
      href: operationHttpPath('scheduler.cancel'),
    },
  ];
}

function needsRecovery(
  attempt: OpenWorkerAttemptSummary,
  deadline: number | null | undefined
): boolean {
  if (attempt.phase === 'open') {
    if (attempt.terminalCause !== null) return true;
    // Only a queued or preparing claim can still be waiting for its first limit.
    if (deadline === null && attempt.disposition === 'not_accepted') return false;
  } else if (attempt.disposition === 'unknown') {
    // After a failed close, the runner may still be cleaning up an unconfirmed result.
    return true;
  }
  // An earlier Core's attempt has no live owner, even when its limit has not passed.
  return deadline == null || Date.now() >= deadline;
}

/**
 * Execution-owned human attention rows for one Workspace:
 * queued/denied scheduler admissions, overdue or unresolved execution attempts,
 * and recoverable worker checkpoints (offering retry only when the retry command accepts it).
 *
 * `presentAttention` hides Threads the caller may not see, adds Turn origin, bounds texts, and sorts.
 */
export function createExecutionAttentionSource(
  dataRoot: string,
  attemptDeadlines?: () => ReadonlyMap<string, number | null>
): AttentionSource {
  return async ({ workspaceId, threadIds, context }) => {
    const before = attemptDeadlines?.();
    const [admissions, attempts, checkpoints] = await Promise.all([
      listWorkspaceSchedulerAdmissionsOffMain(dataRoot, {
        workspaceId,
        statuses: ['queued', 'denied'],
      }),
      listOpenWorkerAttemptsOffMain(dataRoot, context.signal).then((open) => {
        const after = attemptDeadlines?.();
        return open.filter((attempt) => {
          // The stored row can outlive its job in this read. Prefer the current limit, including a capacity wait.
          const id = attempt.attemptId;
          return needsRecovery(attempt, after?.has(id) ? after.get(id) : before?.get(id));
        });
      }),
      listWorkspaceWorkerRecoveryOffMain(dataRoot, workspaceId, context.caller, context.signal),
    ]);

    const rows: HumanAttentionRow[] = [];

    for (const entry of admissions) {
      if (threadIds && !threadIds.includes(entry.threadId)) continue;
      const status = entry.status === 'denied' ? 'denied' : 'queued';
      rows.push({
        id: `scheduler-admission:${entry.queueEntryId}`,
        kind: status === 'denied' ? 'blocked_turn' : 'pending_input',
        workspaceId: entry.workspaceId,
        threadId: entry.threadId,
        turnId: entry.turnId,
        title: schedulerAdmissionTitle(entry),
        summary: schedulerAdmissionSummary(entry),
        severity: status === 'denied' ? 'blocked' : 'info',
        createdAt: entry.enqueuedAt,
        recommendedAction:
          status === 'denied'
            ? 'Open the thread, resolve the cause, and send the work again.'
            : 'Open the thread to review the queued worker turn.',
        source: {
          type: 'scheduler_admission',
          queueEntryId: entry.queueEntryId,
          status,
          ...(entry.denialReason ? { denialReason: entry.denialReason } : {}),
          workspaceId: entry.workspaceId,
          threadId: entry.threadId,
          turnId: entry.turnId,
          requestedAgentId: entry.requestedAgentId,
        },
        actions: schedulerAdmissionActions(entry),
      });
    }

    for (const attempt of attempts) {
      if (attempt.workspaceId !== workspaceId) continue;
      if (threadIds && !threadIds.includes(attempt.threadId)) continue;
      rows.push({
        id: `execution-attempt:${attempt.attemptId}`,
        kind: 'blocked_turn',
        workspaceId,
        threadId: attempt.threadId,
        turnId: attempt.turnId,
        title: 'Worker attempt needs recovery review',
        summary: `Execution attempt is ${attempt.phase} with ${attempt.disposition} acceptance.`,
        severity: 'risk',
        createdAt: attempt.createdAt,
        recommendedAction: 'Open the thread and inspect the original execution attempt.',
        source: {
          type: 'execution_attempt',
          attemptId: attempt.attemptId,
          backendId: attempt.backendId,
          phase: attempt.phase,
          disposition: attempt.disposition,
          workspaceId,
          threadId: attempt.threadId,
          turnId: attempt.turnId,
        },
        actions: [openThreadAction(attempt.threadId)],
      });
    }

    for (const { checkpoint, retryEligible } of checkpoints) {
      if (threadIds && !threadIds.includes(checkpoint.threadId)) continue;
      rows.push({
        id: `checkpoint:${checkpoint.checkpointId}`,
        kind: 'checkpoint_recovery',
        workspaceId,
        threadId: checkpoint.threadId,
        turnId: checkpoint.turnId,
        ...(checkpoint.goalId ? { goalId: checkpoint.goalId } : {}),
        ...(checkpoint.taskId ? { taskId: checkpoint.taskId } : {}),
        title: 'Worker checkpoint needs review',
        summary: checkpoint.diagnosticsSummary ?? `Interrupted during ${checkpoint.stage}.`,
        severity: 'blocked',
        createdAt: checkpoint.updatedAt,
        recommendedAction: 'Review the interrupted worker checkpoint before continuing.',
        source: {
          type: 'worker_checkpoint',
          checkpointId: checkpoint.checkpointId,
          workspaceId,
          threadId: checkpoint.threadId,
          turnId: checkpoint.turnId,
          stage: checkpoint.stage,
          stopReason: checkpoint.stopReason,
        },
        actions: retryEligible
          ? [
              openThreadAction(checkpoint.threadId),
              {
                kind: 'retry_from_checkpoint',
                label: 'Retry',
                method: 'POST',
                href: operationHttpPath('recovery.checkpoint-retry'),
              },
            ]
          : [openThreadAction(checkpoint.threadId)],
      });
    }

    return rows;
  };
}
