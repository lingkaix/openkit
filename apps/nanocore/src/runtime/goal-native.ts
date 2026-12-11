import { readRetainedV1, verifyLifecycleGate, writeRetainedV1 } from '@openkit/protocol';
import type Database from 'better-sqlite3';
import { eq, or } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { goalCards, goalCardTasks, goals } from '../storage/schema/goals.js';
import { agentScopeKey, readAgentScopes } from '../storage/workspace-agent-native.js';
import {
  isTaskTerminal,
  readWorkspaceTasks,
  type WorkspaceTask,
} from '../storage/workspace-task-native.js';
import { StoredGoalCardV1Schema, StoredGoalV1Schema } from './goal-retained-v1.js';

/** Shared Goal clock. Each call reads the live process Date as an ISO timestamp. */
export const now = () => new Date().toISOString();
type StoredGoal = ReturnType<typeof StoredGoalV1Schema.parse>;

function taskFacts(
  sqlite: Database.Database,
  goal: StoredGoal,
  links: readonly (typeof goalCardTasks.$inferSelect)[]
): WorkspaceTask[] | null {
  const tasks: WorkspaceTask[] = [];
  for (const link of links) {
    readRetainedV1(link, () => undefined);
    const linked = readWorkspaceTasks(sqlite, goal.workspaceId, link.threadId).filter(
      (task) =>
        task.parent.kind === 'goal' &&
        task.parent.goalId === goal.goalId &&
        task.parent.cardId === link.cardId
    );
    // The link is not proof of a Task's state. Missing rows or unterminated Tasks hold the barrier.
    if (!linked.length || linked.some((task) => !isTaskTerminal(task) || !task.terminalReceiptKey))
      return null;
    tasks.push(...linked);
  }
  return tasks;
}

/** Advances only addressed Goals and card projections, consuming the actual Agent and Task owner facts. */
export function advanceGoalForThread(
  sqlite: Database.Database,
  threadId: string,
  purpose: 'advance' | 'stop-barrier' = 'advance'
): void {
  const db = drizzle(sqlite);
  const link = db.select().from(goalCardTasks).where(eq(goalCardTasks.threadId, threadId)).get();
  if (link) readRetainedV1(link, () => undefined);
  const addressed = db
    .select()
    .from(goals)
    .where(or(eq(goals.threadId, threadId), link ? eq(goals.goalId, link.goalId) : undefined))
    .all();
  for (const row of addressed) {
    const goal = readRetainedV1(row, () => StoredGoalV1Schema.parse(JSON.parse(row.payloadJson)));
    const links = db
      .select()
      .from(goalCardTasks)
      .where(eq(goalCardTasks.goalId, goal.goalId))
      .all();
    let cardChanged = false;
    if (link?.goalId === goal.goalId) {
      const cardRow = db.select().from(goalCards).where(eq(goalCards.cardId, link.cardId)).get();
      const card =
        cardRow &&
        readRetainedV1(cardRow, () =>
          StoredGoalCardV1Schema.parse(JSON.parse(cardRow.payloadJson))
        );
      if (
        card?.stopping &&
        taskFacts(
          sqlite,
          goal,
          links.filter((entry) => entry.cardId === link.cardId)
        )
      ) {
        db.update(goalCards)
          .set({
            payloadJson: JSON.stringify({
              ...card,
              cancelled: true,
              cancellationReason: card.stopping.reason,
              stopping: null,
              revision: card.revision + 1,
              updatedAt: now(),
            }),
          })
          .where(eq(goalCards.cardId, card.cardId))
          .run();
        cardChanged = true;
      }
    }
    const barrier = goalStopBarrier(sqlite, goal, links);
    if (purpose === 'stop-barrier' && !barrier && !cardChanged) continue;
    const next = {
      ...goal,
      changeRevision: goal.changeRevision + 1,
      updatedAt: now(),
      ...(barrier ? { stopping: null, disposition: barrier } : {}),
    };
    db.update(goals)
      .set({ payloadJson: JSON.stringify(next), schemaVersion: writeRetainedV1({}).schemaVersion })
      .where(eq(goals.goalId, goal.goalId))
      .run();
  }
}

function goalStopBarrier(
  sqlite: Database.Database,
  goal: StoredGoal,
  links: readonly (typeof goalCardTasks.$inferSelect)[]
) {
  const stop = goal.stopping;
  if (!stop?.target_terminal || goal.disposition) return null;
  const scopeKey = agentScopeKey(sqlite, goal.workspaceId, 'goal', goal.goalId);
  const agent = readAgentScopes(sqlite, goal.threadId, goal.workspaceId)[scopeKey];
  if (agent?.state !== 'Stopped' || agent.active_turn_id !== null) return null;
  const tasks = taskFacts(sqlite, goal, links);
  if (!tasks) return null;
  const unresolvedIds = [
    ...new Set(tasks.flatMap((task) => (task.cleanup_unresolved ? task.unresolvedIds : []))),
  ].sort();
  const hasUnresolved = tasks.some((task) => task.cleanup_unresolved);
  const next = hasUnresolved ? 'Failed' : stop.target_terminal;
  if (next === 'Completed' && !stop.completion) return null;
  const edgeId = next === 'Completed' ? 'G5_' : next === 'Failed' ? 'G6_' : 'G7_';
  verifyLifecycleGate({
    ownerModule: 'History',
    object: 'Goal',
    edgeId,
    originalKey: goal.goalId,
    currentState: 'Stopping',
    nextState: next,
    liveAuthority: true,
    versionEvidence: {
      kind: 'revision',
      expected: goal.changeRevision,
      actual: goal.changeRevision,
    },
  });
  const base = { reason: stop.reason, actorId: stop.actorId, at: now() };
  if (next === 'Failed') return { ...base, kind: 'failed' as const, unresolvedIds };
  if (next === 'Cancelled') return { ...base, kind: 'cancelled' as const };
  return { kind: 'accepted' as const, actorId: stop.actorId, at: base.at, ...stop.completion! };
}
