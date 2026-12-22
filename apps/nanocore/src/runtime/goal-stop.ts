import {
  type AgentKey,
  type GoalRow,
  goalState,
  readAgent,
} from '../storage/lifecycle-bindings-agents.js';
import { runLifecycleTransition } from '../storage/lifecycle-commit-p03.js';
import { stopAgent } from './agent-stop.js';
import { type HistoryWriter, refuseHistoryConflict } from './history-events.js';

/** A parent drain uses the same G3_/G4_ and G6_/G7_ steps as an individual Goal stop. */
export function stopGoal(
  writer: HistoryWriter,
  row: GoalRow,
  key: AgentKey,
  input: { originalKey: string; actorId: string; reason: string; target: 'Cancelled' | 'Failed' }
) {
  const { tx, now, requestId } = writer;
  const { goal } = row;
  const { workspaceId, goalId } = goal;
  const agent = readAgent(tx, key);
  if (
    !agent ||
    agent.threadId !== goal.threadId ||
    agent.fact.scope_kind !== 'goal' ||
    agent.fact.scope_ref !== goalId ||
    agent.fact.workspaceId !== workspaceId ||
    (writer.generation && writer.generation !== agent.fact.dbGeneration)
  )
    return refuseHistoryConflict('goal-coordinator');
  const common = {
    object: 'Goal' as const,
    ownerModule: 'History' as const,
    requestId,
    committedAt: now,
    subjectKey: { workspaceId, goalId },
    evidence: { generation: agent.fact.dbGeneration },
  };
  let stopping = goal;
  if (!goal.stopping) {
    stopping = {
      ...goal,
      changeRevision: goal.changeRevision + 1,
      updatedAt: now,
      stopping: {
        actorId: input.actorId,
        reason: input.reason,
        at: now,
        target_terminal: input.target,
      },
    };
    runLifecycleTransition(tx, {
      ...common,
      originalKey: input.originalKey,
      expectedVersion: goal.changeRevision,
      edgeId: goalState(row) === 'Active' ? 'G3_' : 'G4_',
      decide: () => ({ authorized: true, patch: stopping }),
    });
  }
  stopAgent(writer, key, new Date(Date.parse(now) + 30000).toISOString());
  if (readAgent(tx, key)?.fact.state !== 'Stopped') return;
  const stop = stopping.stopping;
  if (!stop || (stop.target_terminal !== 'Failed' && stop.target_terminal !== 'Cancelled'))
    return refuseHistoryConflict('goal-stop-target');
  const failed = stop.target_terminal === 'Failed';
  runLifecycleTransition(tx, {
    ...common,
    originalKey: `goal-${failed ? 'failed' : 'cancelled'}:${goalId}`,
    expectedVersion: stopping.changeRevision,
    edgeId: failed ? 'G6_' : 'G7_',
    decide: () => ({
      authorized: true,
      patch: {
        ...stopping,
        stopping: null,
        changeRevision: stopping.changeRevision + 1,
        updatedAt: now,
        disposition: {
          actorId: stop.actorId,
          reason: stop.reason,
          at: now,
          kind: failed ? 'failed' : 'cancelled',
        },
      },
    }),
  });
}
