import type { ActorRef } from '@openkit/protocol';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { stopAgent, stopAgentEffects } from '../history/agent-stop.js';
import {
  type HistoryReader,
  type HistoryWriter,
  refuseHistoryConflict,
} from '../history/history-events.js';
import { readThreadRow } from '../history/history-records.js';
import {
  endWorkGrantsForOwnerInTx,
  hasWorkPolicyTablesInTx,
} from '../policy/work-policy-grants.js';
import {
  StorageOperationRefusalError,
  type StorageReadTx,
} from '../storage/core-write-operation-table.js';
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

type HumanGoalStopping = Extract<NonNullable<GoalFact['stopping']>, { actorId: string }>;
type SystemGoalStopping = Extract<NonNullable<GoalFact['stopping']>, { actor: RestoreSystemActor }>;
type Completion = NonNullable<HumanGoalStopping['completion']>;
type RestoreSystemActor = {
  readonly kind: 'system';
  readonly id: 'openkit-restore';
  readonly responsibleUserId: null;
};
export interface GoalDrainContext {
  readonly actor: ActorRef;
  readonly reason: string;
}

export type GoalEnding = { originalKey: string; actor: ActorRef; reason: string } & (
  | { target: 'Cancelled' | 'Failed' }
  | { target: 'Completed'; completion: Completion }
);

function isHumanStopping(stop: NonNullable<GoalFact['stopping']>): stop is HumanGoalStopping {
  return typeof (stop as { actorId?: unknown }).actorId === 'string';
}

function isSystemStopping(stop: NonNullable<GoalFact['stopping']>): stop is SystemGoalStopping {
  const actor = (stop as { actor?: unknown }).actor;
  return (
    typeof actor === 'object' &&
    actor !== null &&
    (actor as { kind?: unknown }).kind === 'system' &&
    (actor as { id?: unknown }).id === 'openkit-restore'
  );
}

function requireRestoreSystemActor(actor: ActorRef): RestoreSystemActor {
  if (
    actor.kind !== 'system' ||
    actor.id !== 'openkit-restore' ||
    (actor.responsibleUserId ?? null) !== null
  )
    return refuseHistoryConflict('goal-stop-actor');
  return { kind: 'system', id: 'openkit-restore', responsibleUserId: null };
}

function actorOfStopping(stop: NonNullable<GoalFact['stopping']>): ActorRef {
  if (isSystemStopping(stop)) return stop.actor;
  if (isHumanStopping(stop)) return { kind: 'user', id: stop.actorId };
  return refuseHistoryConflict('goal-stop-actor');
}

function unresolvedChildIds(
  tx: StorageReadTx,
  goal: Pick<GoalFact, 'workspaceId' | 'goalId'>
): string[] {
  const children = tx.all<{ entry: string | null }>(
    `SELECT j.value AS entry
     FROM goal_card_tasks AS link
     LEFT JOIN control_threads t ON t.id = link.thread_id AND t.workspace_id = ?
     LEFT JOIN json_each(t.task_instances_json) j ON j.key = link.thread_id
     WHERE link.goal_id = ?`,
    goal.workspaceId,
    goal.goalId
  );
  const unresolved: string[] = [];
  for (const child of children) {
    if (!child.entry) continue;
    const parsed = JSON.parse(child.entry) as {
      cleanup_unresolved?: unknown;
      unresolvedIds?: unknown;
    };
    if (parsed.cleanup_unresolved === true && Array.isArray(parsed.unresolvedIds)) {
      for (const entryId of parsed.unresolvedIds) {
        if (typeof entryId === 'string' && entryId.length > 0) unresolved.push(entryId);
      }
    }
  }
  return unresolved;
}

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
  actor: ActorRef,
  target: 'Completed' | 'Failed' | 'Cancelled'
): void {
  if (!hasWorkPolicyTablesInTx(writer.tx)) return;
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
  if (!goal.stopping) {
    let stopping: NonNullable<GoalFact['stopping']>;
    if (input.actor.kind === 'system') {
      if (input.target !== 'Failed' || input.reason !== 'restored_from_snapshot')
        refuseHistoryConflict('goal-stop-actor');
      stopping = {
        actor: requireRestoreSystemActor(input.actor),
        reason: 'restored_from_snapshot',
        at: now,
        target_terminal: 'Failed',
      };
    } else if (input.actor.kind === 'user') {
      stopping = {
        actorId: input.actor.id,
        reason: input.reason,
        at: now,
        target_terminal: input.target,
        ...(input.target === 'Completed' ? { completion: input.completion } : {}),
      };
    } else {
      refuseHistoryConflict('goal-stop-actor');
    }
    moveGoal(writer, row, goalState(row) === 'Active' ? 'G3_' : 'G4_', input.originalKey, {
      stopping,
    });
    closeGoalWorkGrants(writer, goal, input.actor, input.target);
  }
  stopAgent(writer, coordinator, deadlineOf(now));
  for (const task of openTasks(tx, goal)) stopTask(writer, task, input);
  endStoppedGoal(writer, goal, { actor: input.actor, reason: input.reason });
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
  const actor: ActorRef = { kind: 'user', id: actorId };
  for (const task of tasks) stopTask(writer, task, { actor, reason });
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
export function settleGoal(writer: HistoryWriter, row: GoalRow, drain?: GoalDrainContext): void {
  const { tx, now } = writer;
  const { goal } = row;
  if (goal.disposition) return;
  const { tasks, cards } = settlementOf(writer, row);
  const stops = new Map<string, GoalCard['stopping']>(
    readCards(tx, goal.goalId).map(({ cardId, stopping }) => [cardId, stopping])
  );
  const drainActor = drain?.actor;
  for (const { task } of tasks) {
    const cardStop = stops.get(task.fact.parent.cardId);
    const taskActor: ActorRef =
      drainActor ??
      (goal.stopping
        ? actorOfStopping(goal.stopping)
        : cardStop
          ? { kind: 'user', id: cardStop.actorId }
          : { kind: 'user', id: goal.responsibleUserId });
    settleTask(writer, task, taskActor);
  }
  for (const { cardId, stopping, replacedBy } of cards)
    changeCard(tx, readCard(tx, goal.goalId, cardId), now, {
      stopping: null,
      ...(replacedBy.length
        ? {}
        : { disposition: 'cut', dispositionReason: stopping?.reason ?? 'Card stopped.' }),
    });
  if (endStoppedGoal(writer, goal, drain) || cards.length === 0) return;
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
  { workspaceId, goalId }: Pick<GoalFact, 'workspaceId' | 'goalId'>,
  forcedDrain?: GoalDrainContext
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
  const unresolved = unresolvedChildIds(tx, row.goal);
  if (unresolved.length > 0) {
    const failActor = forcedDrain?.actor ?? actorOfStopping(stop);
    const failReason = forcedDrain?.reason ?? stop.reason;
    let disposition: NonNullable<GoalFact['disposition']>;
    if (failActor.kind === 'system') {
      if (failReason !== 'restored_from_snapshot') refuseHistoryConflict('goal-stop-actor');
      disposition = {
        kind: 'failed',
        reason: 'restored_from_snapshot',
        actor: requireRestoreSystemActor(failActor),
        at: now,
        unresolvedIds: unresolved,
      };
    } else if (failActor.kind === 'user') {
      disposition = {
        kind: 'failed',
        reason: failReason,
        actorId: failActor.id,
        at: now,
        unresolvedIds: unresolved,
      };
    } else {
      return refuseHistoryConflict('goal-stop-actor');
    }
    moveGoal(writer, row, 'G6_', `goal-failed:${goalId}`, {
      stopping: null,
      disposition,
    });
    return true;
  }
  const target = stop.target_terminal;
  if (!target) return refuseHistoryConflict('goal-stop-target');
  let disposition: NonNullable<GoalFact['disposition']>;
  if (target === 'Completed') {
    if (!isHumanStopping(stop) || !stop.completion)
      return refuseHistoryConflict('goal-stop-target');
    disposition = { actorId: stop.actorId, at: now, ...stop.completion, kind: 'accepted' };
  } else if (target === 'Cancelled') {
    if (!isHumanStopping(stop)) return refuseHistoryConflict('goal-stop-actor');
    disposition = { actorId: stop.actorId, at: now, reason: stop.reason, kind: 'cancelled' };
  } else if (isSystemStopping(stop)) {
    disposition = {
      actor: requireRestoreSystemActor(stop.actor),
      at: now,
      reason: 'restored_from_snapshot',
      kind: 'failed',
    };
  } else if (isHumanStopping(stop)) {
    disposition = { actorId: stop.actorId, at: now, reason: stop.reason, kind: 'failed' };
  } else {
    return refuseHistoryConflict('goal-stop-actor');
  }
  moveGoal(writer, row, END_EDGES[target], `goal-${disposition.kind}:${goalId}`, {
    stopping: null,
    disposition,
  });
  closeGoalWorkGrants(writer, row.goal, actorOfStopping(stop), target);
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
