import { stopAgent, stopAgentEffects } from '../history/agent-stop.js';
import {
  type HistoryReader,
  type HistoryWriter,
  refuseHistoryConflict,
} from '../history/history-events.js';
import { readThreadRow } from '../history/history-records.js';
import { StorageOperationRefusalError } from '../storage/core-write-operation-table.js';
import {
  type AgentRow,
  type GoalFact,
  type GoalRow,
  goalState,
  isOpenGoal,
  readAgent,
  readGoal,
} from '../storage/lifecycle-bindings-agents.js';
import {
  type LifecycleEffect,
  runLifecycleTransition,
  runObjectFactWrite,
} from '../storage/lifecycle-commit-p03.js';
import { mayReadThreadRecord, type StorageCaller } from '../storage/storage-caller.js';
import { changeCard, type GoalCard, readCard, readCards, readTaskLink } from './goal-cards.js';
import { readGoalItemFile } from './goal-evidence.js';
import { openTasks } from './goal-task-state.js';
import { settleTask, settleTaskEffects, stopTask, stopTaskEffects } from './goal-tasks.js';

/*
 * The end of a Goal, and of a card.
 *
 * Both first stop what works for them: the Coordinator, and the Workers of the Tasks. The end itself
 * is a later write when a Worker needs time to stop. That write only looks at what is stored, so it is
 * right after a crash and when it is repeated.
 */

type Completion = NonNullable<NonNullable<GoalFact['stopping']>['completion']>;
export type GoalEnding = { originalKey: string; actorId: string; reason: string } & (
  | { target: 'Cancelled' | 'Failed' }
  | { target: 'Completed'; completion: Completion }
);

const END_EDGES = { Completed: 'G5_', Failed: 'G6_', Cancelled: 'G7_' } as const;
const ENDS = ['Completed', 'Failed', 'Cancelled'];

/** The one Agent slot in which the Coordinator of a Goal runs. */
function coordinatorOf({ tx }: HistoryReader, { goal }: GoalRow): AgentRow {
  const { workspaceId, threadId, goalId } = goal;
  const scopes = tx.get<{ value: string }>(
    'SELECT agent_scopes_json AS value FROM control_threads WHERE id=? AND workspace_id=?',
    threadId,
    workspaceId
  )?.value;
  const found = Object.keys(JSON.parse(scopes ?? '{}') as object)
    .map((scopeKey) => readAgent(tx, { threadId, scopeKey }))
    .filter((agent) => agent?.fact.scope_kind === 'goal' && agent.fact.scope_ref === goalId);
  const [agent] = found;
  if (found.length !== 1 || !agent || agent.fact.workspaceId !== workspaceId)
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'History',
      check: 'goal-coordinator',
      stage: 'load',
    });
  return agent;
}

const deadlineOf = (now: string) => new Date(Date.parse(now) + 30_000).toISOString();

/** Lifecycle subjects of `stopGoal` for a Goal that is still open. */
export function stopGoalEffects(reader: HistoryReader, row: GoalRow): LifecycleEffect[] {
  const { workspaceId, goalId, changeRevision } = row.goal;
  return [
    {
      object: 'Goal',
      subjectKey: { workspaceId, goalId },
      expectedVersion: changeRevision,
      endsIn: ['Stopping', ...ENDS],
    },
    ...stopAgentEffects(reader, coordinatorOf(reader, row)),
    ...openTasks(reader.tx, row.goal).flatMap((task) => stopTaskEffects(reader, task)),
  ];
}

/**
 * Stops a Goal and everything that works for it. The Goal has ended when this returns, unless
 * something still works for it. Then `settleGoal` ends it. A drain of the whole Workspace takes the
 * same steps as the end of one Goal.
 */
export function stopGoal(writer: HistoryWriter, row: GoalRow, input: GoalEnding): void {
  const { tx, now } = writer;
  const { goal } = row;
  const coordinator = coordinatorOf(writer, row);
  if (!goal.stopping)
    moveGoal(writer, row, goalState(row) === 'Active' ? 'G3_' : 'G4_', input.originalKey, {
      stopping: {
        actorId: input.actorId,
        reason: input.reason,
        at: now,
        target_terminal: input.target,
        ...(input.target === 'Completed' ? { completion: input.completion } : {}),
      },
    });
  stopAgent(writer, coordinator, deadlineOf(now));
  for (const task of openTasks(tx, goal)) stopTask(writer, task, input);
  endStoppedGoal(writer, goal);
}

/** Lifecycle subjects of the stop of the Tasks of one card. */
export const stopCardEffects = (reader: HistoryReader, { goal }: GoalRow, cardId: string) =>
  openTasks(reader.tx, goal, cardId).flatMap((task) => stopTaskEffects(reader, task));

/** Cuts a card. It says that it is stopping as long as one of its Tasks has not ended. */
export function cancelCard(
  writer: HistoryWriter,
  { goal }: GoalRow,
  card: ReturnType<typeof readCard>,
  { actorId, reason }: { readonly actorId: string; readonly reason: string }
): void {
  const tasks = openTasks(writer.tx, goal, card.record.cardId);
  changeCard(
    writer.tx,
    card,
    writer.now,
    tasks.length === 0
      ? { disposition: 'cut', dispositionReason: reason }
      : { stopping: { reason, actorId, at: writer.now } }
  );
  for (const task of tasks) stopTask(writer, task, { actorId, reason });
}

/** What `settleGoal` finds. A Task that cannot end yet holds its card and its Goal. */
function settlementOf(reader: HistoryReader, row: GoalRow) {
  const tasks = openTasks(reader.tx, row.goal).map((task) => ({
    task,
    effects: settleTaskEffects(reader, task),
  }));
  const held = tasks.filter(({ effects }) => effects.length === 0).map(({ task }) => task);
  const cards = readCards(reader.tx, row.goal.goalId).filter(
    (card) => card.stopping && !held.some(({ fact }) => fact.parent.cardId === card.cardId)
  );
  const ends =
    !!row.goal.stopping && held.length === 0 && coordinatorOf(reader, row).fact.state === 'Stopped';
  return { tasks, cards, ends };
}

/** Lifecycle subjects of `settleGoal`. Without one there is nothing to settle now. */
export function settleGoalEffects(reader: HistoryReader, row: GoalRow): LifecycleEffect[] {
  if (row.goal.disposition) return [];
  const { workspaceId, goalId, changeRevision } = row.goal;
  const { tasks, cards, ends } = settlementOf(reader, row);
  return [
    ...tasks.flatMap(({ effects }) => effects),
    ...(ends || cards.length > 0
      ? [
          {
            object: 'Goal' as const,
            subjectKey: { workspaceId, goalId },
            expectedVersion: changeRevision,
            endsIn: ends ? ENDS : [goalState(row)],
          },
        ]
      : []),
  ];
}

/**
 * Ends what waited only for a Worker to stop: Tasks, then their cards, then the Goal. It changes
 * nothing while the Worker still works.
 */
export function settleGoal(writer: HistoryWriter, row: GoalRow): void {
  const { tx, now } = writer;
  const { goal } = row;
  if (goal.disposition) return;
  const { tasks, cards } = settlementOf(writer, row);
  const stops = new Map<string, GoalCard['stopping']>(
    readCards(tx, goal.goalId).map(({ cardId, stopping }) => [cardId, stopping])
  );
  for (const { task } of tasks) {
    const stop = goal.stopping ?? stops.get(task.fact.parent.cardId);
    settleTask(writer, task, stop?.actorId ?? goal.responsibleUserId);
  }
  for (const { cardId, stopping, replacedBy } of cards)
    changeCard(tx, readCard(tx, goal.goalId, cardId), now, {
      stopping: null,
      ...(replacedBy.length
        ? {}
        : { disposition: 'cut', dispositionReason: stopping?.reason ?? 'Card stopped.' }),
    });
  if (endStoppedGoal(writer, goal) || cards.length === 0) return;
  // The Coordinator learns that the card has ended.
  runObjectFactWrite(tx, {
    kind: 'fact',
    object: 'Goal',
    ownerModule: 'History',
    subjectKey: { workspaceId: goal.workspaceId, goalId: goal.goalId },
    expectedVersion: goal.changeRevision,
    originalKey: `goal-cards-ended:${goal.goalId}:${goal.changeRevision}`,
    committedAt: now,
    decide: () => ({
      authorized: true,
      patch: { ...goal, changeRevision: goal.changeRevision + 1, updatedAt: now },
    }),
  });
}

/** Ends a stopping Goal for which nothing works any more, and tells whether it did. */
function endStoppedGoal(
  writer: HistoryWriter,
  { workspaceId, goalId }: Pick<GoalFact, 'workspaceId' | 'goalId'>
): boolean {
  const { tx, now } = writer;
  const row = readGoal(tx, { workspaceId, goalId });
  const stop = row?.goal.stopping;
  if (
    !row ||
    !stop ||
    coordinatorOf(writer, row).fact.state !== 'Stopped' ||
    openTasks(tx, row.goal).length > 0
  )
    return false;
  const { target_terminal: target, completion, actorId, reason } = stop;
  if (!target || (target === 'Completed' && !completion))
    return refuseHistoryConflict('goal-stop-target');
  const ended = { actorId, at: now };
  const disposition: NonNullable<GoalFact['disposition']> =
    target === 'Completed' && completion
      ? { ...ended, ...completion, kind: 'accepted' }
      : { ...ended, reason, kind: target === 'Failed' ? 'failed' : 'cancelled' };
  moveGoal(writer, row, END_EDGES[target], `goal-${disposition.kind}:${goalId}`, {
    stopping: null,
    disposition,
  });
  return true;
}

function moveGoal(
  writer: HistoryWriter,
  row: GoalRow,
  edgeId: 'G3_' | 'G4_' | 'G5_' | 'G6_' | 'G7_',
  originalKey: string,
  change: Pick<GoalFact, 'stopping'> & Partial<Pick<GoalFact, 'disposition'>>
): void {
  const { goal } = row;
  const generation = coordinatorOf(writer, row).fact.dbGeneration;
  if (writer.generation && writer.generation !== generation)
    refuseHistoryConflict('goal-coordinator');
  runLifecycleTransition(writer.tx, {
    object: 'Goal',
    ownerModule: 'History',
    edgeId,
    subjectKey: { workspaceId: goal.workspaceId, goalId: goal.goalId },
    expectedVersion: goal.changeRevision,
    originalKey,
    requestId: writer.requestId,
    committedAt: writer.now,
    evidence: { generation },
    decide: () => ({
      authorized: true,
      patch: {
        ...goal,
        ...change,
        changeRevision: goal.changeRevision + 1,
        updatedAt: writer.now,
      },
    }),
  });
}

/** Internal cascade planner lookup for an open Goal target by goalId or threadId. */
export function readGoalCascadeTargetInTx(
  tx: HistoryReader['tx'],
  input: {
    readonly workspaceId: string;
    readonly threadId?: string | undefined;
    readonly goalId?: string | undefined;
  }
): GoalRow | null {
  if (input.goalId) {
    const row = readGoal(tx, { workspaceId: input.workspaceId, goalId: input.goalId });
    if (!row || !isOpenGoal(row)) return null;
    if (input.threadId && row.goal.threadId !== input.threadId) return null;
    return row;
  }
  if (!input.threadId) return null;
  const found = tx.get<{ readonly goalId: string }>(
    'SELECT goal_id AS goalId FROM goals WHERE thread_id = ?',
    input.threadId
  );
  if (!found) return null;
  const row = readGoal(tx, { workspaceId: input.workspaceId, goalId: found.goalId });
  return row && isOpenGoal(row) ? row : null;
}

/** Internal cascade planner summary for one Goal and its non-cancelled cards. */
export function readGoalCascadeSummaryInTx(
  tx: HistoryReader['tx'],
  workspaceId: string,
  goalId: string
): {
  readonly goalId: string;
  readonly threadId: string;
  readonly intent: string;
  readonly cards: readonly { readonly cardId: string; readonly description: string }[];
} | null {
  const row = readGoal(tx, { workspaceId, goalId });
  if (!row || !isOpenGoal(row)) return null;
  return {
    goalId: row.goal.goalId,
    threadId: row.goal.threadId,
    intent: row.goal.intent,
    cards: readCards(tx, row.goal.goalId)
      .filter((card) => !card.cancelled)
      .map((card) => ({ cardId: card.cardId, description: card.description })),
  };
}

/** Internal cascade planner lookup for one card targeted by `goal.card.cancel`. */
export function readGoalCascadeCardInTx(
  tx: HistoryReader['tx'],
  goalId: string,
  cardId: string
): {
  readonly cardId: string;
  readonly description: string;
  readonly active: boolean;
} {
  const card = readCard(tx, goalId, cardId).record;
  return {
    cardId: card.cardId,
    description: card.description,
    active: !card.cancelled && !card.stopping,
  };
}

/** Internal cascade planner lookup for the card ID linked to a Task Thread. */
export function readGoalTaskLinkCardIdInTx(
  tx: HistoryReader['tx'],
  threadId: string
): string | null {
  return readTaskLink(tx, threadId)?.cardId ?? null;
}

/** True when `address` resolves to a Goal whose Thread is visible to `caller`. */
export function hasVisibleGoalInTx(
  tx: HistoryReader['tx'],
  address: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly goalId?: string | undefined;
  },
  caller: StorageCaller
): boolean {
  const { workspaceId, threadId } = address;
  const thread = readThreadRow(tx, { kind: 'workspace', workspaceId }, threadId)?.thread;
  if (!thread || !mayReadThreadRecord(thread, caller))
    throw new StorageOperationRefusalError('not_found');
  const goalId =
    address.goalId ??
    tx.get<{ readonly id: string }>('SELECT goal_id AS id FROM goals WHERE thread_id=?', threadId)
      ?.id;
  if (!goalId) return false;
  const row = readGoal(tx, { workspaceId, goalId });
  if (!row || row.goal.threadId !== threadId) throw new StorageOperationRefusalError('not_found');
  return true;
}

/** Reads an externalized Goal item file during Workspace backup/copy verification. */
export function readGoalBackupItemFileInTx(
  tx: HistoryReader['tx'],
  workspaceId: string,
  itemId: string,
  contentRoot: string | null
) {
  return readGoalItemFile(tx, workspaceId, itemId, contentRoot);
}
