import { LifecycleGateError, type Thread } from '@openkit/protocol';
import { ZodError } from 'zod';
import { hasExecutingRequest } from '../history/gate-records.js';
import type { HistoryReader } from '../history/history-events.js';
import { readActiveTurnRow, readThreadRow } from '../history/history-records.js';
import { readThreadExecutionBarrierInTx } from '../runtime/execution-barrier.js';
import {
  StorageOperationRefusalError,
  type StorageReadTx,
} from '../storage/core-write-operation-table.js';
import {
  type GoalFact,
  type GoalRow,
  goalState,
  isOpenGoal,
  readAgent,
  readGoal,
  readGoalOfThread,
} from '../storage/lifecycle-bindings-agents.js';
import {
  isTaskEnded,
  readTask,
  type TaskRow,
  type TaskSettlementEvidence,
  taskAgent,
} from '../storage/lifecycle-bindings-tasks.js';
import { mayReadThreadRecord, type StorageCaller } from '../storage/storage-caller.js';
import {
  isCardArchived,
  isCardClosed,
  readTaskLink,
  readTaskLinks,
  tryReadCard,
} from './goal-cards.js';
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

/**
 * Reads a linked Task for authorized Goal views without throwing on missing or malformed Task
 * records (Condition 6). Mutating paths keep strict `readTask` / `requireTask`.
 */
export function tryReadTaskForGoalView(
  tx: StorageReadTx,
  workspaceId: string,
  threadId: string
): { readonly ok: true; readonly task: TaskRow } | { readonly ok: false } {
  try {
    const task = readTask(tx, taskKey(workspaceId, threadId));
    return task ? { ok: true, task } : { ok: false };
  } catch (error) {
    if (
      error instanceof ZodError ||
      error instanceof SyntaxError ||
      error instanceof LifecycleGateError
    ) {
      return { ok: false };
    }
    throw error;
  }
}

/** Combined Workspace and Execution work-state verdict owned here for one Goal Task. */
export interface TaskWorkState {
  readonly terminal: boolean;
  readonly hasLiveWork: boolean;
  readonly hasHeldClaims: boolean;
  readonly unknown: boolean;
  readonly settleEvidence: TaskSettlementEvidence | null;
}

/**
 * Single Goal Task work-state owner: joins Workspace facts (Task, Agent, Turn, executing Gate)
 * with Execution's cleanup barrier (`readThreadExecutionBarrierInTx`).
 */
export function readTaskWorkState(
  reader: HistoryReader,
  task: TaskRow,
  options?: {
    readonly onProofUnavailable?: 'throw' | 'unknown' | undefined;
    readonly includeExecutionForTerminal?: boolean | undefined;
  }
): TaskWorkState {
  const { tx, owner } = reader;
  const { workspaceId, threadId, dbGeneration, state } = task.fact;
  const terminal = isTaskEnded(task);
  const onProofUnavailable = options?.onProofUnavailable ?? 'throw';
  if (terminal && !options?.includeExecutionForTerminal) {
    return {
      terminal: true,
      hasLiveWork: false,
      hasHeldClaims: false,
      unknown: false,
      settleEvidence: null,
    };
  }
  const hasTurn = !terminal && readActiveTurnRow(tx, owner, threadId) !== null;
  const hasGate = !terminal && hasExecutingRequest(tx, threadId);
  const workspaceBusy = hasTurn || hasGate;
  if (
    onProofUnavailable === 'unknown' &&
    reader.coreTx === undefined &&
    !reader.nanohostUnavailable
  ) {
    if (terminal) {
      return {
        terminal: true,
        hasLiveWork: false,
        hasHeldClaims: task.fact.cleanup_unresolved,
        unknown: false,
        settleEvidence: null,
      };
    }
    const busy = workspaceBusy || state === 'Stopping';
    return {
      terminal: false,
      hasLiveWork: busy,
      hasHeldClaims: busy,
      unknown: false,
      settleEvidence: null,
    };
  }
  const mode = reader.restoreExecutionMode ?? 'live';
  const barrier = readThreadExecutionBarrierInTx(reader, {
    workspaceId,
    dbGeneration,
    threadId,
    now: reader.now ?? new Date().toISOString(),
    mode,
    onProofUnavailable,
  });
  if (terminal) {
    return {
      terminal: true,
      hasLiveWork: false,
      hasHeldClaims: barrier.hasHeldClaims,
      unknown: barrier.status === 'unknown',
      settleEvidence: null,
    };
  }
  const unknown = barrier.status === 'unknown';
  const hasLiveWork = workspaceBusy || barrier.hasLiveWork || state === 'Stopping';
  const agentStopped = readAgent(tx, taskAgent(task))?.fact.state === 'Stopped';
  let settleEvidence: TaskSettlementEvidence | null = null;
  if (state === 'Stopping' && agentStopped && !workspaceBusy && !unknown) {
    if (mode === 'whole-deployment-restore') {
      settleEvidence = { kind: 'whole-deployment-restore', unresolvedIds: barrier.unresolvedIds };
    } else if (barrier.status === 'clean' || barrier.status === 'quarantined') {
      settleEvidence = {
        kind: 'live',
        status: barrier.status,
        unresolvedIds: barrier.unresolvedIds,
      };
    }
  }
  return {
    terminal: false,
    hasLiveWork,
    hasHeldClaims: workspaceBusy || barrier.hasHeldClaims,
    unknown,
    settleEvidence,
  };
}

/** True when a non-terminal Task still has live Workspace work, Execution claims, or is Stopping. */
export function taskHasLiveWork(
  reader: HistoryReader,
  task: TaskRow,
  options?: { readonly onProofUnavailable?: 'throw' | 'unknown' | undefined }
): boolean {
  return readTaskWorkState(reader, task, options).hasLiveWork;
}

/** True when a card cannot be archived: live/stopping/unproved Task work or any pending Gate. */
export function cardHasBlockingWorkForArchive(
  reader: HistoryReader,
  goal: GoalKey,
  cardId: string
): boolean {
  const links = readTaskLinks(reader.tx, goal.goalId).filter((link) => link.cardId === cardId);
  for (const { threadId } of links) {
    const task = requireTask(reader.tx, goal.workspaceId, threadId);
    if (!isTaskEnded(task) && taskHasLiveWork(reader, task)) return true;
    if (
      reader.tx.get(
        `SELECT 1 FROM pending_requests WHERE workspace_id = ? AND thread_id = ? AND state = 'pending' LIMIT 1`,
        goal.workspaceId,
        threadId
      ) !== undefined
    )
      return true;
  }
  return false;
}

/** Verified settlement evidence when a Stopping Task can enter K5/K6/K7 now, or null while waiting. */
export function taskCanSettle(reader: HistoryReader, task: TaskRow): TaskSettlementEvidence | null {
  return readTaskWorkState(reader, task).settleEvidence;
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
  const card = tryReadCard(tx, link.goalId, link.cardId)?.record;
  if (!card || isCardClosed(card) || isCardArchived(card) || card.stopping) return 'task_ended';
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
