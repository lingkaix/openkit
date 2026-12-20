import { readRetainedV1, verifyLifecycleGate, writeRetainedV1 } from '@openkit/protocol';
import type { GoalRecord } from '@openkit/protocol/retained';
import type Database from 'better-sqlite3';
import { eq, getTableColumns, gt, or, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import type { z } from 'zod';
import type { WorkspaceDb } from '../storage/db.js';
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

/** Reads a validated record without using any historical Goal store. */
export function readRecord<T>(
  db: Pick<WorkspaceDb, 'sqlite'>,
  table: string,
  key: string,
  id: string,
  schema: z.ZodType<T>
): T | null {
  const row = db.sqlite
    .prepare(`SELECT schema_version AS schemaVersion,payload_json FROM ${table} WHERE ${key} = ?`)
    .get(id) as { schemaVersion: unknown; payload_json: string } | undefined;
  return row ? readRetainedV1(row, () => schema.parse(JSON.parse(row.payload_json))) : null;
}

/** Writes the merged retained Goal in its owner transaction. */
export function saveGoal(db: Pick<WorkspaceDb, 'sqlite'>, goal: GoalRecord): void {
  const previous = readRecord(db, 'goals', 'goal_id', goal.goalId, StoredGoalV1Schema);
  db.sqlite
    .prepare(
      'INSERT INTO goals (goal_id,thread_id,payload_json,schema_version) VALUES (?, ?, ?, ?) ON CONFLICT(goal_id) DO UPDATE SET payload_json=excluded.payload_json,schema_version=excluded.schema_version'
    )
    .run(
      goal.goalId,
      goal.threadId,
      JSON.stringify(StoredGoalV1Schema.parse({ ...previous, ...goal })),
      writeRetainedV1({}).schemaVersion
    );
}
/** Advances the existing two-field marker in the caller's fact transaction. */
export function advanceGoalRevision(db: Pick<WorkspaceDb, 'sqlite'>, goalId: string): void {
  const goal = readRecord(db, 'goals', 'goal_id', goalId, StoredGoalV1Schema);
  if (goal) saveGoal(db, { ...goal, changeRevision: goal.changeRevision + 1, updatedAt: now() });
}

/** Only a Gate on the Coordinator's own Thread blocks the Goal. A child Task has its own Gates. */
function goalRows(sqlite: Database.Database, workspaceId: string) {
  return drizzle(sqlite)
    .select({
      ...getTableColumns(goals),
      pendingGate: sql<number>`EXISTS (SELECT 1 FROM pending_requests AS p
     WHERE p.workspace_id = ${workspaceId} AND p.thread_id = goals.thread_id AND p.state = 'pending'
       AND p.kind = 'approval' AND p.server_id IS NULL
       AND json_extract(p.governed_intent_json,'$.goalId') = goals.goal_id)`,
    })
    .from(goals);
}

function goalSnapshot(
  row: typeof goals.$inferSelect & { pendingGate: number },
  workspaceId: string
) {
  const goal = readRetainedV1(row, () => StoredGoalV1Schema.parse(JSON.parse(row.payloadJson)));
  if (
    goal.workspaceId !== workspaceId ||
    goal.goalId !== row.goalId ||
    goal.threadId !== row.threadId
  )
    throw new TypeError('Goal state scope lineage mismatch.');
  return { goal, state: goalStateOf(goal, row.pendingGate) };
}

function goalStateOf(goal: StoredGoal, pendingGate: number) {
  if (goal.disposition?.kind === 'accepted') return 'Completed';
  if (goal.disposition?.kind === 'failed') return 'Failed';
  if (goal.disposition?.kind === 'cancelled') return 'Cancelled';
  if (goal.stopping) return 'Stopping';
  return !goal.activePlanVersionId || pendingGate ? 'Blocked' : 'Active';
}

/** Read the record and its pending Gate in the same Workspace snapshot. */
export function readGoalState(sqlite: Database.Database, workspaceId: string, goalId: string) {
  const row = goalRows(sqlite, workspaceId).where(eq(goals.goalId, goalId)).get();
  return row && goalSnapshot(row, workspaceId).state;
}

/** W5 and its cancellation plan must agree on which Goals have settled. */
export function readUnsettledWorkspaceGoals(sqlite: Database.Database, workspaceId: string) {
  const result: {
    goalId: string;
    threadId: string;
    expectedRevision: number;
    state: 'Active' | 'Blocked' | 'Stopping';
  }[] = [];
  let after: string | undefined;
  for (;;) {
    const rows = goalRows(sqlite, workspaceId)
      .where(after === undefined ? undefined : gt(goals.goalId, after))
      .orderBy(goals.goalId)
      .limit(64)
      .all();
    for (const row of rows) {
      after = row.goalId;
      const { goal, state } = goalSnapshot(row, workspaceId);
      if (state === 'Active' || state === 'Blocked' || state === 'Stopping') {
        result.push({
          goalId: row.goalId,
          threadId: row.threadId,
          expectedRevision: goal.changeRevision,
          state,
        });
      }
    }
    if (rows.length < 64) return result;
  }
}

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
