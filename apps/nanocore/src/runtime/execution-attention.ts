import {
  type HumanAttentionAction,
  type HumanAttentionRow,
  operationHttpPath,
} from '@openkit/app-api-schemas';
import { type AttentionSource, openThreadAction } from '../attention.js';
import type { CoreSchedulerQueueEntry } from '../scheduler-records.js';
import { listOpenWorkerAttemptsOffMain } from '../storage/execution-turn-storage-ops.js';
import { listWorkspaceSchedulerAdmissionsOffMain } from '../storage/scheduler-storage-ops.js';
import { listWorkspaceWorkerRecoveryOffMain } from '../storage/worker-checkpoint-storage-ops.js';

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
  const actions: HumanAttentionAction[] = [openThreadAction(entry.threadId)];
  if (entry.status === 'denied') {
    actions.push({
      kind: 'retry_work',
      label: 'Retry',
      method: 'POST',
      href: operationHttpPath('scheduler.retry'),
    });
  }
  actions.push({
    kind: 'abort',
    label: 'Cancel',
    method: 'POST',
    href: operationHttpPath('scheduler.cancel'),
  });
  return actions;
}

/**
 * Execution-owned human attention rows for one Workspace:
 * queued/denied scheduler admissions, unresolved closing/unknown execution attempts,
 * and recoverable worker checkpoints (offering retry only when the retry command accepts it).
 *
 * `presentAttention` hides Threads the caller may not see, adds Turn origin, bounds texts, and sorts.
 */
export function createExecutionAttentionSource(dataRoot: string): AttentionSource {
  return async ({ workspaceId, threadId, context }) => {
    const [admissions, attempts, checkpoints] = await Promise.all([
      listWorkspaceSchedulerAdmissionsOffMain(dataRoot, {
        workspaceId,
        statuses: ['queued', 'denied'],
      }),
      listOpenWorkerAttemptsOffMain(dataRoot, context.signal),
      listWorkspaceWorkerRecoveryOffMain(dataRoot, workspaceId, context.caller, context.signal),
    ]);

    const rows: HumanAttentionRow[] = [];

    for (const entry of admissions) {
      if (threadId && entry.threadId !== threadId) continue;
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
            ? 'Open the thread and resolve the scheduler blocker before retrying.'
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
      if (threadId && attempt.threadId !== threadId) continue;
      if (attempt.phase !== 'closing' && attempt.disposition !== 'unknown') continue;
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
      if (threadId && checkpoint.threadId !== threadId) continue;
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
