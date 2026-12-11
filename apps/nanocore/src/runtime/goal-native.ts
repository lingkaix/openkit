import { readRetainedV1, verifyLifecycleGate, writeRetainedV1 } from '@openkit/protocol';
import { StoredGoalV1Schema } from './goal-retained-v1.js';

/** Shared Goal clock. Each call reads the live process Date as an ISO timestamp. */
export const now = () => new Date().toISOString();
/**
 * Advances Goals addressed by this Thread or linked to its ordinary Task, inside the source commit.
 * `stop-barrier` commits G7_ only when Stopping has no active Turn, and does not bump other Goals.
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
              ) AS has_active_turn
       FROM goals
       WHERE thread_id=? OR goal_id IN (SELECT goal_id FROM goal_card_tasks WHERE thread_id=?)`
    )
    .all(threadId, threadId) as {
    schemaVersion: unknown;
    goal_id: string;
    payload_json: string;
    has_active_turn: number;
  }[]) {
    const goal = readRetainedV1(row, () => StoredGoalV1Schema.parse(JSON.parse(row.payload_json)));
    const settling = Boolean(goal.stopping && !goal.disposition && row.has_active_turn === 0);
    if (purpose === 'stop-barrier' && !settling) continue;
    let nextGoal = { ...goal, changeRevision: goal.changeRevision + 1, updatedAt: now() };
    // G7_: settle durable Stopping -> Cancelled only after coordinator and all child Turns are terminal.
    if (settling && goal.stopping) {
      verifyLifecycleGate({
        ownerModule: 'History',
        object: 'Goal',
        edgeId: 'G7_',
        originalKey: row.goal_id,
        currentState: 'Stopping',
        nextState: 'Cancelled',
        versionEvidence: {
          kind: 'revision',
          expected: goal.changeRevision,
          actual: goal.changeRevision,
        },
        liveAuthority: true,
      });
      nextGoal = {
        ...nextGoal,
        stopping: null,
        disposition: {
          kind: 'cancelled',
          reason: goal.stopping.reason,
          actorId: goal.stopping.actorId,
          at: now(),
        },
      };
    }
    sqlite
      .prepare('UPDATE goals SET payload_json=?,schema_version=? WHERE goal_id=?')
      .run(JSON.stringify(nextGoal), writeRetainedV1({}).schemaVersion, row.goal_id);
  }
}
