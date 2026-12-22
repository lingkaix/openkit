import {
  type AgentKey,
  type GoalFact,
  type GoalRow,
  goalState,
  readAgent,
} from '../storage/lifecycle-bindings-agents.js';
import { runLifecycleTransition } from '../storage/lifecycle-commit-p03.js';
import { stopAgent } from './agent-stop.js';
import { type HistoryWriter, refuseHistoryConflict } from './history-events.js';

type Completion = NonNullable<NonNullable<GoalFact['stopping']>['completion']>;
type GoalEnding = { originalKey: string; actorId: string; reason: string } & (
  | { target: 'Cancelled' | 'Failed' }
  | { target: 'Completed'; completion: Completion }
);

const END_EDGES = { Completed: 'G5_', Failed: 'G6_', Cancelled: 'G7_' } as const;

/** A parent drain uses the same G3_/G4_ and G5_/G6_/G7_ steps as an individual Goal stop. */
export function stopGoal(writer: HistoryWriter, row: GoalRow, key: AgentKey, input: GoalEnding) {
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
        ...(input.target === 'Completed' ? { completion: input.completion } : {}),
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
  const target = stop?.target_terminal;
  if (!stop || !target) return refuseHistoryConflict('goal-stop-target');
  const { actorId, reason, completion } = stop;
  const ended = { actorId, at: now };
  let disposition: NonNullable<GoalFact['disposition']>;
  if (target === 'Completed') {
    if (!completion) return refuseHistoryConflict('goal-stop-target');
    disposition = { ...ended, ...completion, kind: 'accepted' };
  } else disposition = { ...ended, reason, kind: target === 'Failed' ? 'failed' : 'cancelled' };
  runLifecycleTransition(tx, {
    ...common,
    originalKey: `goal-${disposition.kind}:${goalId}`,
    expectedVersion: stopping.changeRevision,
    edgeId: END_EDGES[target],
    decide: () => ({
      authorized: true,
      patch: {
        ...stopping,
        stopping: null,
        changeRevision: stopping.changeRevision + 1,
        updatedAt: now,
        disposition,
      },
    }),
  });
}
