import { ThreadIdSchema, TurnIdSchema } from '@openkit/protocol';
import { z } from 'zod';
import type { HistoryReader } from '../history/history-events.js';
import {
  type HistoryRequest,
  historyDbKey,
  parseHistoryRequest,
} from '../history/history-operations.js';
import { readActiveTurnRow } from '../history/history-records.js';
import { waitingGate } from '../runtime/worker-outcomes.js';
import {
  ANSWERS_NO_RECORD,
  defineOwnerStorageOperations,
  type StorageAuthorityDecision,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteContext,
} from '../storage/core-write-operation-table.js';
import { type GoalRow, readGoal } from '../storage/lifecycle-bindings-agents.js';
import type { LifecycleEffect } from '../storage/lifecycle-commit-p03.js';
import type { StorageCaller } from '../storage/storage-caller.js';
import { openGoalIds } from './goal-cards.js';
import { settleGoal, settleGoalEffects } from './goal-stop.js';
import { openTasks, taskHasLiveWork, whyNoTaskWork } from './goal-task-state.js';

/*
 * What Core still has to do after somebody stopped a Goal, a card or a Worker.
 *
 * It follows from the stored records alone. Core asks each time that a Thread may be idle, and once
 * for every Goal when it starts, so a crash between two steps loses none of them.
 */

interface UnsettledRequest extends HistoryRequest {
  /** The Thread of a Goal or of one of its Tasks, or null for every Goal of the Workspace. */
  readonly threadId: string | null;
  readonly deliverWaiting: boolean;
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

const readerOf = (
  ctx: Pick<
    StorageReadContext,
    'tx' | 'coreTx' | 'nanohostTx' | 'nanohostUnavailable' | 'dataRoot'
  > & { readonly now?: string | undefined },
  { owner }: HistoryRequest,
  contentRoot: string | null
) =>
  ({
    tx: ctx.tx,
    coreTx: ctx.coreTx,
    nanohostTx: ctx.nanohostTx,
    nanohostUnavailable: ctx.nanohostUnavailable,
    dataRoot: ctx.dataRoot,
    now: ctx.now,
    owner,
    contentRoot,
  }) satisfies HistoryReader;

const goalOf = (tx: StorageReadTx, { owner }: HistoryRequest, goalId: string): GoalRow | null =>
  owner.kind === 'workspace' ? readGoal(tx, { workspaceId: owner.workspaceId, goalId }) : null;

export const goalSettleOperations = defineOwnerStorageOperations('History', {
  unsettled: {
    kind: 'read',
    op: 'history.goal.unsettled',
    families: ['workspace'],
    readsCore: true,
    readsNanoHost: 'optional',
    bindSubject: (input: UnsettledRequest) => historyDbKey(input.owner),
    authorize,
    validateInput: (payload: unknown): UnsettledRequest => ({
      ...parseHistoryRequest(payload),
      ...z
        .object({ threadId: ThreadIdSchema.nullable(), deliverWaiting: z.boolean() })
        .parse(payload),
    }),
    validateOutput: (value: unknown) => unsettled.parse(value),
    handler: (ctx: StorageReadContext, input: UnsettledRequest): UnsettledGoals => {
      const { tx } = ctx;
      const rows = openGoalIds(tx, input.threadId).flatMap((id) => goalOf(tx, input, id) ?? []);
      const scanReader = readerOf(ctx, input, null);
      const isSettleable = (row: GoalRow): boolean => {
        try {
          return settleGoalEffects(scanReader, row).length > 0;
        } catch (error) {
          if (error instanceof StorageOperationRefusalError && error.code === 'recovery_required')
            return false;
          throw error;
        }
      };
      return {
        goalIds: rows.filter(isSettleable).map(({ goal }) => goal.goalId),
        running: rows.flatMap(({ goal }) =>
          openTasks(tx, goal).flatMap(({ fact: { state, threadId } }) => {
            const turn = state === 'Stopping' && readActiveTurnRow(tx, input.owner, threadId);
            return turn ? [{ threadId, turnId: turn.turn.id }] : [];
          })
        ),
        // Only a Task's own events or recovery can offer an outcome that a Turn already showed.
        waiting: rows
          .filter(
            ({ goal }) =>
              input.deliverWaiting && (input.threadId === null || input.threadId === goal.threadId)
          )
          .flatMap(({ goal: { workspaceId, goalId } }) => openTasks(tx, { workspaceId, goalId }))
          .filter(
            (task) =>
              waitingGate(tx, task.fact.threadId, true) &&
              !taskHasLiveWork(scanReader, task, { onProofUnavailable: 'unknown' }) &&
              input.owner.kind === 'workspace' &&
              !whyNoTaskWork(tx, input.owner.workspaceId, task.fact.threadId)
          )
          .map(({ fact }) => fact.threadId),
      };
    },
  },
  settle: {
    kind: 'write',
    op: 'history.goal.settle',
    families: ['workspace'],
    readsCore: true,
    readsNanoHost: 'optional',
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
    effects: (ctx: StorageReadContext, input: SettleRequest): LifecycleEffect[] => {
      const row = goalOf(ctx.tx, input, input.goalId);
      return row ? settleGoalEffects(readerOf(ctx, input, input.contentRoot), row) : [];
    },
    handler: (ctx: StorageWriteContext, input: SettleRequest): null => {
      const row = goalOf(ctx.tx, input, input.goalId);
      const { owner, contentRoot } = input;
      if (row)
        settleGoal(
          {
            tx: ctx.tx,
            coreTx: ctx.coreTx,
            nanohostTx: ctx.nanohostTx,
            nanohostUnavailable: ctx.nanohostUnavailable,
            dataRoot: ctx.dataRoot,
            now: ctx.now,
            owner,
            contentRoot,
            requestId: null,
            generation: ctx.generation,
          },
          row
        );
      return null;
    },
  },
});
