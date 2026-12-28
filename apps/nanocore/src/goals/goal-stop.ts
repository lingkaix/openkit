import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { stopAgent, stopAgentEffects } from '../history/agent-stop.js';
import {
  type HistoryReader,
  type HistoryWriter,
  refuseHistoryConflict,
} from '../history/history-events.js';
import {
  endWorkGrantsForOwnerInTx,
  hasWorkPolicyTablesInTx,
} from '../policy/work-policy-grants.js';
import { StorageOperationRefusalError } from '../storage/core-write-operation-table.js';
import {
  type AgentRow,
  type GoalFact,
  type GoalRow,
  goalState,
  readAgent,
  readGoal,
} from '../storage/lifecycle-bindings-agents.js';
import {
  type LifecycleEffect,
  runLifecycleTransition,
  runObjectFactWrite,
} from '../storage/lifecycle-commit-p03.js';
import { changeCard, type GoalCard, readCard, readCards } from './goal-cards.js';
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

function closeGoalWorkGrants(
  writer: HistoryWriter,
  goal: Pick<GoalFact, 'workspaceId' | 'threadId' | 'goalId'>,
  actorId: string,
  target: 'Completed' | 'Failed' | 'Cancelled'
): void {
  if (!hasWorkPolicyTablesInTx(writer.tx)) return;
  const actor = { kind: 'user' as const, id: actorId };
  const closeAudit = prepareAuditEvent({
    workspaceId: goal.workspaceId,
    threadId: goal.threadId,
    requestId: writer.requestId,
    actor,
    category: 'system',
    action: 'work_policy.grant.end',
    resource: `goal:${goal.goalId}`,
    outcome: 'succeeded',
    summary: `Closed work grants for Goal ${goal.goalId} (${target}).`,
    now: new Date(writer.now),
  });
  const closed = endWorkGrantsForOwnerInTx(writer.tx, {
    anchorKind: 'goal',
    anchorId: goal.goalId,
    cause: target === 'Cancelled' ? 'cancelled' : 'container_closed',
    effectiveAt: writer.now,
    auditEventId: closeAudit.id,
    actor,
    preserveRestrictions: true,
  });
  if (closed.length > 0) {
    appendAuditEvent(writer.tx, closeAudit);
  }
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
  closeGoalWorkGrants(writer, goal, input.actorId, input.target);
  stopAgent(writer, coordinator, deadlineOf(now));
  for (const task of openTasks(tx, goal)) stopTask(writer, task, input);
  endStoppedGoal(writer, goal);
}

/** Lifecycle subjects of the stop of the Tasks of one card. */
export const stopCardEffects = (reader: HistoryReader, { goal }: GoalRow, cardId: string) =>
  openTasks(reader.tx, goal, cardId).flatMap((task) => stopTaskEffects(reader, task));

/** Cancels a card. It says that it is stopping as long as one of its Tasks has not ended. */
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
      ? { cancelled: true, cancellationReason: reason }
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
    ({ cardId, stopping, cancelled }) =>
      stopping && !cancelled && !held.some(({ fact }) => fact.parent.cardId === cardId)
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
  for (const { cardId, stopping } of cards)
    changeCard(tx, readCard(tx, goal.goalId, cardId), now, {
      stopping: null,
      cancelled: true,
      cancellationReason: stopping?.reason ?? null,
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
  closeGoalWorkGrants(writer, row.goal, actorId, target);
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
