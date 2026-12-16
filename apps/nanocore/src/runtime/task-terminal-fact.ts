import {
  isSealedTurnTerminal,
  readRetainedV1,
  type StopReason,
  type TurnSchema,
  workspaceIdForOwner,
} from '@openkit/protocol';
import type { z } from 'zod';
import type {
  ControlReceiptWriters,
  ScopedAgentStopOwner,
} from '../storage/control-product-writer.js';
import type { WorkspaceDb } from '../storage/db.js';
import {
  beginWorkspaceTaskStop,
  captureTaskWorkspaceObligations,
  readAdmittedTaskForTurn,
} from '../storage/workspace-task-native.js';
import { advanceGoalRevision } from './goal-native.js';
import { StoredGoalV1Schema } from './goal-retained-v1.js';

/**
 * Reads the Goal that a Thread's Task terminal facts advance, through its Task link and Goal owner,
 * without writing. A Boot walk runs it on a Thread whose new Turn it will close after its first write.
 *
 * @returns The linked Goal, or null when the Thread is not a Goal card Task.
 */
export function readTaskThreadGoal(
  db: Pick<WorkspaceDb, 'sqlite'>,
  threadId: string
): string | null {
  const link = db.sqlite
    .prepare(
      'SELECT schema_version AS schemaVersion,goal_id FROM goal_card_tasks WHERE thread_id=?'
    )
    .get(threadId) as { schemaVersion: unknown; goal_id: string } | undefined;
  if (!link) return null;
  const goalId = readRetainedV1(link, () => link.goal_id);
  const goal = db.sqlite
    .prepare('SELECT schema_version AS schemaVersion,payload_json FROM goals WHERE goal_id=?')
    .get(goalId) as { schemaVersion: unknown; payload_json: string } | undefined;
  if (!goal) throw new Error('Task terminal fact requires its linked Goal owner.');
  readRetainedV1(goal, () => StoredGoalV1Schema.parse(JSON.parse(goal.payload_json)));
  return goalId;
}
/** The first seal of the native Turn drives both Task stop and the linked Goal wake. */
export function applyTaskTerminalInTransaction(
  db: Pick<WorkspaceDb, 'sqlite'>,
  turn: z.infer<typeof TurnSchema>,
  receiptWriters: Pick<ControlReceiptWriters, 'recordDurableOriginalCommitInTransaction'>,
  agentStopOwner: ScopedAgentStopOwner | undefined,
  workerStop?: StopReason
): void {
  if (!db.sqlite.inTransaction || !isSealedTurnTerminal(turn.status))
    throw new Error('Task closeout requires the terminal Turn transaction.');
  if (workerStop && turn.completedAt) {
    const task = readAdmittedTaskForTurn(db.sqlite, workspaceIdForOwner(turn.owner), turn.id);
    if (task?.parent.kind === 'standalone' && task.state === 'Active') {
      const stop = {
        originalKey: turn.id,
        reason: workerStop,
        timestamp: turn.completedAt,
      };
      beginWorkspaceTaskStop(
        db.sqlite,
        task,
        {
          ...stop,
          target: workerStop === 'completed' ? 'Completed' : 'Failed',
          workspaceObligations: captureTaskWorkspaceObligations(db.sqlite, task),
        },
        receiptWriters
      );
      if (!agentStopOwner) throw new Error('Task closeout requires the Worker Agent stop owner.');
      agentStopOwner.stopAgent(db.sqlite, {
        ...stop,
        workspaceId: task.workspaceId,
        threadId: task.threadId,
        scopeKey: task.agentScopeKey,
      });
    }
  }
  const goalId = readTaskThreadGoal(db, turn.threadId);
  if (goalId) advanceGoalRevision(db, goalId);
}
