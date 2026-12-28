import type { Thread } from '@openkit/protocol';
import { readThreadRow } from '../history/history-records.js';
import {
  StorageOperationRefusalError,
  type StorageReadTx,
} from '../storage/core-write-operation-table.js';
import {
  type GoalFact,
  type GoalRow,
  goalState,
  isOpenGoal,
  readGoal,
  readGoalOfThread,
} from '../storage/lifecycle-bindings-agents.js';
import {
  isTaskEnded,
  readTask,
  type TaskRow,
  taskAgent,
} from '../storage/lifecycle-bindings-tasks.js';
import { mayReadThreadRecord, type StorageCaller } from '../storage/storage-caller.js';
import { readTaskLink, readTaskLinks } from './goal-cards.js';
import { isThreadAvailableOnGoalInTx } from './goal-evidence.js';

/*
 * What the Tasks of a Goal allow now. `goal-tasks.ts` changes them.
 */

type GoalKey = Pick<GoalFact, 'workspaceId' | 'goalId'>;
/** A Task has the ID of its Thread. */
export const taskKey = (workspaceId: string, threadId: string) => ({
  workspaceId,
  threadId,
  taskId: threadId,
});

function requireTask(tx: StorageReadTx, workspaceId: string, threadId: string): TaskRow {
  const task = readTask(tx, taskKey(workspaceId, threadId));
  if (!task)
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'History',
      check: 'goal-task',
      stage: 'load',
    });
  return task;
}

/** The Tasks of a Goal that have not ended, or those of one of its cards. */
export function openTasks(
  tx: StorageReadTx,
  { workspaceId, goalId }: GoalKey,
  cardId?: string
): TaskRow[] {
  return readTaskLinks(tx, goalId)
    .filter((link) => cardId === undefined || link.cardId === cardId)
    .map(({ threadId }) => requireTask(tx, workspaceId, threadId))
    .filter((task) => !isTaskEnded(task));
}

/**
 * Refuses a Turn of a Worker in a Task Thread whose Goal gives out no work now. Any other Thread is
 * no concern of a Goal.
 */
export function requireTaskTakesWork(
  tx: StorageReadTx,
  workspaceId: string,
  threadId: string
): void {
  const refusal = whyNoTaskWork(tx, workspaceId, threadId);
  if (refusal)
    throw new StorageOperationRefusalError(refusal, { owner: 'History', check: 'goal-task' });
}

/** Why a Task Thread takes no work now, or null for one that does and for any other Thread. */
export function whyNoTaskWork(
  tx: StorageReadTx,
  workspaceId: string,
  threadId: string
): 'goal_not_active' | 'task_ended' | null {
  const link = readTaskLink(tx, threadId);
  if (!link) return null;
  if (requireTask(tx, workspaceId, threadId).fact.state !== 'Active') return 'task_ended';
  const goal = readGoal(tx, { workspaceId, goalId: link.goalId });
  return goal && goalState(goal) === 'Active' ? null : 'goal_not_active';
}

/** The Agent slot of a Worker Turn in a Task Thread, or null for any other Thread. */
export function taskAgentKey(tx: StorageReadTx, workspaceId: string, threadId: string) {
  return readTaskLink(tx, threadId) ? taskAgent(requireTask(tx, workspaceId, threadId)) : null;
}

/** Resolves the Goal ID owned by `threadId`, or undefined when `threadId` is not a Goal Thread. */
export function goalIdOfThreadInTx(tx: StorageReadTx, threadId: string): string | undefined {
  return tx.get<{ readonly id: string }>(
    'SELECT goal_id AS id FROM goals WHERE thread_id=?',
    threadId
  )?.id;
}

/** True when `userId` is the responsible person of the Goal owning `threadId` or its Task link. */
export function isViewerResponsibleForGoalThreadInTx(
  tx: StorageReadTx,
  workspaceId: string,
  threadId: string,
  userId: string
): boolean {
  const goalRow =
    tx.get<{ readonly goalId: string }>(
      'SELECT goal_id AS goalId FROM goals WHERE thread_id = ?',
      threadId
    ) ??
    (() => {
      const link = readTaskLink(tx, threadId);
      return link ? { goalId: link.goalId } : null;
    })();
  if (!goalRow) return false;
  const loaded = readGoal(tx, { workspaceId, goalId: goalRow.goalId });
  return loaded?.goal.responsibleUserId === userId;
}

/** Caller-filtered Goal summary for dashboard and conversation-activity reads inside a tx. */
export function readGoalThreadSummaryInTx(
  tx: StorageReadTx,
  workspaceId: string,
  threadId: string,
  caller: StorageCaller
): {
  readonly open: boolean;
  readonly updatedAt: string;
  readonly taskThreadIds: readonly string[];
} | null {
  const work = readGoalOfThread(tx, { workspaceId, threadId });
  if (!work) return null;
  const owner = { kind: 'workspace' as const, workspaceId };
  const goalThread = readThreadRow(tx, owner, work.goal.threadId)?.thread;
  if (!goalThread || !mayReadThreadRecord(goalThread, caller)) return null;
  const taskThreadIds = work.taskThreadIds.filter((tid) =>
    isThreadAvailableOnGoalInTx(tx, workspaceId, goalThread, tid, caller)
  );
  return {
    open: work.goal.disposition === null,
    updatedAt: work.goal.updatedAt,
    taskThreadIds,
  };
}

/** Loads a Goal row only when the caller may read its Thread (keeps RC8 restricted Goals closed). */
export function visibleGoalInTx(
  tx: StorageReadTx,
  address: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly goalId?: string | undefined;
  },
  caller: StorageCaller
): GoalRow | null {
  const { threadId, workspaceId } = address;
  const thread = readThreadRow(tx, { kind: 'workspace', workspaceId }, threadId)?.thread;
  if (!thread || !mayReadThreadRecord(thread, caller))
    throw new StorageOperationRefusalError('not_found');
  const goalId = address.goalId ?? goalIdOfThreadInTx(tx, threadId);
  if (!goalId) return null;
  const row = readGoal(tx, { workspaceId, goalId });
  if (!row || row.goal.threadId !== threadId) throw new StorageOperationRefusalError('not_found');
  return row;
}

/** Caller-checked link from a conversation Thread to its open Goal inside a tx. */
export function readConversationGoalLinkInTx(
  tx: StorageReadTx,
  workspaceId: string,
  thread: Pick<Thread, 'id' | 'threadSource' | 'parentThreadId'>,
  caller: StorageCaller
): {
  readonly goalId: string;
  readonly intentRevision: number;
  readonly goalThreadId: string;
  readonly isLinkedConversation: boolean;
} | null {
  const directGoal = visibleGoalInTx(tx, { workspaceId, threadId: thread.id }, caller);
  const linkedGoal =
    !directGoal && thread.threadSource === 'conversation' && thread.parentThreadId
      ? (() => {
          try {
            return visibleGoalInTx(tx, { workspaceId, threadId: thread.parentThreadId }, caller);
          } catch {
            return null;
          }
        })()
      : null;
  const row = directGoal ?? linkedGoal;
  if (!row || !isOpenGoal(row)) return null;
  return {
    goalId: row.goal.goalId,
    intentRevision: row.goal.intentRevision,
    goalThreadId: row.goal.threadId,
    isLinkedConversation: directGoal === null,
  };
}
