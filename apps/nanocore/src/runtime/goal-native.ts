import { readRetainedV1, verifyLifecycleGate, writeRetainedV1 } from '@openkit/protocol';
import { StoredGoalPlanVersionV1Schema, StoredGoalV1Schema } from './goal-retained-v1.js';

/** Shared Goal clock. Each call reads the live process Date as an ISO timestamp. */
export const now = () => new Date().toISOString();
type GoalStopTarget = 'Completed' | 'Failed' | 'Cancelled';
type GoalStopEdge = 'G5_' | 'G6_' | 'G7_';

/**
 * Advances Goals addressed by this Thread or linked to its ordinary Task, inside the source commit.
 * `stop-barrier` commits G5_, G6_, or G7_ from the stored Stopping facts, and does not bump other Goals.
 */
export function advanceGoalForThread(
  sqlite: import('better-sqlite3').Database,
  threadId: string,
  purpose: 'advance' | 'stop-barrier' = 'advance'
): void {
  for (const row of sqlite
    .prepare('SELECT schema_version AS schemaVersion FROM goal_card_tasks WHERE thread_id=?')
    .all(threadId)) {
    readRetainedV1(row, () => undefined);
  }
  for (const row of sqlite
    .prepare(
      `SELECT schema_version AS schemaVersion, goal_id, payload_json,
              EXISTS(
                SELECT 1 FROM control_turns t
                WHERE t.status IN ('pending', 'running')
                  AND (t.thread_id = goals.thread_id
                    OR t.thread_id IN (SELECT thread_id FROM goal_card_tasks WHERE goal_id = goals.goal_id))
              ) AS has_active_turn,
              EXISTS(
                SELECT 1 FROM control_agent_sessions s
                WHERE s.thread_id = goals.thread_id
                  AND s.status NOT IN ('closed', 'interrupted', 'failed')
              ) AS agent_open,
              EXISTS(
                SELECT 1 FROM goal_card_tasks c
                WHERE c.goal_id = goals.goal_id
                  AND (
                    NOT EXISTS (SELECT 1 FROM control_turns t WHERE t.thread_id = c.thread_id)
                    OR EXISTS (
                      SELECT 1 FROM control_turns t
                      WHERE t.thread_id = c.thread_id
                        AND t.status NOT IN ('completed', 'failed', 'interrupted', 'cancelled')
                    )
                  )
              ) AS child_open,
              EXISTS(
                SELECT 1 FROM goal_card_tasks c
                WHERE c.goal_id = goals.goal_id
                  AND json_extract(c.payload_json, '$.cleanup_unresolved') = 1
              ) AS child_cleanup,
              (
                SELECT json_object('schemaVersion', schema_version, 'payloadJson', payload_json)
                FROM goal_plan_versions
                WHERE plan_version_id = json_extract(goals.payload_json, '$.activePlanVersionId')
              ) AS plan_row
       FROM goals
       WHERE thread_id=? OR goal_id IN (SELECT goal_id FROM goal_card_tasks WHERE thread_id=?)`
    )
    .all(threadId, threadId) as {
    schemaVersion: unknown;
    goal_id: string;
    payload_json: string;
    has_active_turn: number;
    agent_open: number;
    child_open: number;
    child_cleanup: number;
    plan_row: string | null;
  }[]) {
    const goal = readRetainedV1(row, () => StoredGoalV1Schema.parse(JSON.parse(row.payload_json)));
    const barrier = goalStopBarrier(goal, row);
    const settling = barrier !== null;
    if (purpose === 'stop-barrier' && !settling) continue;
    let nextGoal = { ...goal, changeRevision: goal.changeRevision + 1, updatedAt: now() };
    if (barrier && goal.stopping) {
      verifyLifecycleGate({
        ownerModule: 'History',
        object: 'Goal',
        edgeId: barrier.edgeId,
        originalKey: row.goal_id,
        currentState: 'Stopping',
        nextState: barrier.nextState,
        versionEvidence: {
          kind: 'revision',
          expected: goal.changeRevision,
          actual: goal.changeRevision,
        },
        liveAuthority: true,
      });
      nextGoal = { ...nextGoal, stopping: null, disposition: barrier.disposition };
    }
    sqlite
      .prepare('UPDATE goals SET payload_json=?,schema_version=? WHERE goal_id=?')
      .run(JSON.stringify(nextGoal), writeRetainedV1({}).schemaVersion, row.goal_id);
  }
}

type StoredGoal = ReturnType<typeof StoredGoalV1Schema.parse>;

/** Frozen G5_/G6_/G7_ from the Goal row written at Stopping. Returns null while the barrier is open. */
function goalStopBarrier(
  goal: StoredGoal,
  row: {
    has_active_turn: number;
    agent_open: number;
    child_open: number;
    child_cleanup: number;
    plan_row: string | null;
  }
): {
  edgeId: GoalStopEdge;
  nextState: GoalStopTarget;
  disposition: NonNullable<StoredGoal['disposition']>;
} | null {
  if (!goal.stopping || goal.disposition || row.has_active_turn !== 0) return null;
  if (row.agent_open !== 0 || row.child_open !== 0) return null;
  const cleanup =
    row.child_cleanup !== 0 ||
    (goal.stopping as { cleanup_unresolved?: unknown }).cleanup_unresolved === true;
  const target = stopTarget(goal.stopping);
  const edgeId: GoalStopEdge =
    target === 'Failed' || cleanup ? 'G6_' : target === 'Completed' ? 'G5_' : 'G7_';
  const nextState: GoalStopTarget =
    edgeId === 'G6_' ? 'Failed' : edgeId === 'G5_' ? 'Completed' : 'Cancelled';
  const disposition =
    edgeId === 'G5_'
      ? completedDisposition(goal, row.plan_row, goal.stopping.reason, goal.stopping.actorId)
      : edgeId === 'G6_'
        ? {
            kind: 'failed' as const,
            reason: goal.stopping.reason,
            actorId: goal.stopping.actorId,
            at: now(),
          }
        : {
            kind: 'cancelled' as const,
            reason: goal.stopping.reason,
            actorId: goal.stopping.actorId,
            at: now(),
          };
  return disposition ? { edgeId, nextState, disposition } : null;
}

function stopTarget(stopping: object): GoalStopTarget {
  const value = (stopping as { target_terminal?: unknown }).target_terminal;
  return value === 'Completed' || value === 'Failed' || value === 'Cancelled' ? value : 'Cancelled';
}

function completedDisposition(
  goal: StoredGoal,
  planRow: string | null,
  reason: string,
  actorId: string
): NonNullable<StoredGoal['disposition']> | null {
  if (!goal.activePlanVersionId || !planRow) return null;
  const packed = JSON.parse(planRow) as { schemaVersion: unknown; payloadJson: string };
  const plan = readRetainedV1(packed, () =>
    StoredGoalPlanVersionV1Schema.parse(JSON.parse(packed.payloadJson))
  );
  return {
    kind: 'accepted',
    candidate: {
      intentRevision: goal.intentRevision,
      intent: goal.intent,
      planVersionId: plan.planVersionId,
      evidence: [],
      unresolvedWork: [],
      summary: reason,
    },
    pendingRequestId: plan.pendingRequestId,
    actorId,
    at: now(),
  };
}
