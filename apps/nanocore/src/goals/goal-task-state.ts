import {
  StorageOperationRefusalError,
  type StorageReadTx,
} from '../storage/core-write-operation-table.js';
import { type GoalFact, goalState, readGoal } from '../storage/lifecycle-bindings-agents.js';
import {
  isTaskEnded,
  readTask,
  type TaskRow,
  taskAgent,
} from '../storage/lifecycle-bindings-tasks.js';
import { readTaskLink, readTaskLinks } from './goal-cards.js';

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
