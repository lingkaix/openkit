import { ThreadIdSchema, TurnIdSchema } from '@openkit/protocol';
import { z } from 'zod';
import type { HistoryReader } from '../history/history-events.js';
import {
  type HistoryRequest,
  historyDbKey,
  parseHistoryRequest,
} from '../history/history-operations.js';
import { readActiveTurnRow } from '../history/history-records.js';
import { hasOutcomeForWorker } from '../runtime/worker-outcomes.js';
import {
  ANSWERS_NO_RECORD,
  defineOwnerStorageOperations,
  type StorageAuthorityDecision,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteContext,
} from '../storage/core-write-operation-table.js';
import { type GoalRow, readGoal } from '../storage/lifecycle-bindings-agents.js';
import type { LifecycleEffect } from '../storage/lifecycle-commit-p03.js';
import type { StorageCaller } from '../storage/storage-caller.js';
import { openGoalIds } from './goal-cards.js';
import { settleGoal, settleGoalEffects } from './goal-stop.js';
import { openTasks, whyNoTaskWork } from './goal-task-state.js';

/*
 * What Core still has to do after somebody stopped a Goal, a card or a Worker.
 *
 * It follows from the stored records alone. Core asks each time that a Thread may be idle, and once
 * for every Goal when it starts, so a crash between two steps loses none of them.
 */

interface UnsettledRequest extends HistoryRequest {
  /** The Thread of a Goal or of one of its Tasks, or null for every Goal of the Workspace. */
  readonly threadId: string | null;
}
interface SettleRequest extends HistoryRequest {
  readonly goalId: string;
  readonly contentRoot: string;
}

const unsettled = z.strictObject({
  /** Goals that `settle` would change now. */
  goalIds: z.array(z.string().min(1)),
  /** Turns of stopped Tasks on which a Worker still works. Execution has to stop them. */
  running: z.array(z.strictObject({ threadId: ThreadIdSchema, turnId: TurnIdSchema })),
  /** Task Threads whose Worker can take an outcome that it could not take before the Goal changed. */
  waiting: z.array(ThreadIdSchema),
});
export type UnsettledGoals = z.output<typeof unsettled>;

const authorize = (
  _ctx: unknown,
  { caller }: HistoryRequest
): StorageAuthorityDecision<StorageCaller> =>
  caller.kind === 'core'
    ? { allowed: true, grant: caller }
    : { allowed: false, refusal: 'forbidden' };

const reader = (tx: StorageReadTx, { owner }: HistoryRequest, contentRoot: string | null) =>
  ({ tx, owner, contentRoot }) satisfies HistoryReader;

const goalOf = (tx: StorageReadTx, { owner }: HistoryRequest, goalId: string): GoalRow | null =>
  owner.kind === 'workspace' ? readGoal(tx, { workspaceId: owner.workspaceId, goalId }) : null;

export const goalSettleOperations = defineOwnerStorageOperations('History', {
  unsettled: {
    kind: 'read',
    op: 'history.goal.unsettled',
    families: ['workspace'],
    bindSubject: (input: UnsettledRequest) => historyDbKey(input.owner),
    authorize,
    validateInput: (payload: unknown): UnsettledRequest => ({
      ...parseHistoryRequest(payload),
      threadId: z.looseObject({ threadId: ThreadIdSchema.nullable() }).parse(payload).threadId,
    }),
    validateOutput: (value: unknown) => unsettled.parse(value),
    handler: ({ tx }: StorageReadContext, input: UnsettledRequest): UnsettledGoals => {
      const rows = openGoalIds(tx, input.threadId).flatMap((id) => goalOf(tx, input, id) ?? []);
      return {
        goalIds: rows
          .filter((row) => settleGoalEffects(reader(tx, input, null), row).length > 0)
          .map(({ goal }) => goal.goalId),
        running: rows.flatMap(({ goal }) =>
          openTasks(tx, goal).flatMap(({ fact: { state, threadId } }) => {
            const turn = state === 'Stopping' && readActiveTurnRow(tx, input.owner, threadId);
            return turn ? [{ threadId, turnId: turn.turn.id }] : [];
          })
        ),
        // An event of the Task Thread itself already offers the outcome.
        waiting: rows
          .filter(({ goal }) => input.threadId === null || input.threadId === goal.threadId)
          .flatMap(({ goal: { workspaceId, goalId } }) =>
            openTasks(tx, { workspaceId, goalId }).map(({ fact }) => fact.threadId)
          )
          .filter(
            (threadId) =>
              hasOutcomeForWorker(tx, threadId) &&
              !readActiveTurnRow(tx, input.owner, threadId) &&
              input.owner.kind === 'workspace' &&
              !whyNoTaskWork(tx, input.owner.workspaceId, threadId)
          ),
      };
    },
  },
  settle: {
    kind: 'write',
    op: 'history.goal.settle',
    families: ['workspace'],
    lifecycleObjects: ['Goal', 'Task', 'Turn', 'Item', 'Gate'],
    bindSubject: (input: SettleRequest) => historyDbKey(input.owner),
    authorize,
    receipt: { mode: 'none' },
    answer: ANSWERS_NO_RECORD,
    validateInput: (payload: unknown): SettleRequest => ({
      ...parseHistoryRequest(payload),
      ...z
        .looseObject({ goalId: z.string().min(1), contentRoot: z.string().min(1) })
        .parse(payload),
    }),
    validateOutput: (value: unknown) => z.null().parse(value),
    effects: ({ tx }: StorageReadContext, input: SettleRequest): LifecycleEffect[] => {
      const row = goalOf(tx, input, input.goalId);
      return row ? settleGoalEffects(reader(tx, input, input.contentRoot), row) : [];
    },
    handler: ({ tx, now, generation }: StorageWriteContext, input: SettleRequest): null => {
      const row = goalOf(tx, input, input.goalId);
      const { owner, contentRoot } = input;
      if (row) settleGoal({ tx, now, owner, contentRoot, requestId: null, generation }, row);
      return null;
    },
  },
});
