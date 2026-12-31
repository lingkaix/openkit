import {
  goalIdOfThreadInTx,
  requireTaskTakesWork,
  taskAgentKey,
} from '../goals/goal-task-state.js';
import type { StorageReadTx } from '../storage/control-store.js';
import {
  type AgentKey,
  agentScopeKey,
  readAgent,
  requiresAgent,
} from '../storage/lifecycle-bindings-agents.js';
import {
  type LifecycleEffect,
  runLifecycleTransition,
  runObjectFactWrite,
} from '../storage/lifecycle-commit-p03.js';
import { isCoordinatorTurn } from './core-run-turns.js';
import { type HistoryReader, type HistoryWriter, refuseHistoryConflict } from './history-events.js';
import type { TurnMetadata, TurnRow } from './history-records.js';

type TurnIdentity = Pick<TurnMetadata, 'id' | 'owner' | 'threadId' | 'agentId'>;
function initialKey(
  tx: StorageReadTx,
  turn: TurnIdentity,
  generation: number | undefined
): AgentKey | null {
  const { owner, threadId, agentId } = turn;
  if (owner.kind !== 'workspace' || !requiresAgent(tx, turn.id, agentId)) return null;
  if (!generation) return refuseHistoryConflict('agent-generation');
  const goalId = isCoordinatorTurn(tx, turn.id) ? goalIdOfThreadInTx(tx, threadId) : undefined;
  if (goalId)
    return { threadId, scopeKey: agentScopeKey(owner.workspaceId, generation, 'goal', goalId) };
  // The Agent of a Task exists since the Task does, and it stops with the Task.
  return (
    taskAgentKey(tx, owner.workspaceId, threadId) ?? {
      threadId,
      scopeKey: agentScopeKey(owner.workspaceId, generation, 'chat', threadId),
    }
  );
}

export function claimEffects(
  tx: StorageReadTx,
  turn: TurnIdentity,
  generation: number | undefined
): LifecycleEffect[] {
  const subjectKey = initialKey(tx, turn, generation);
  return subjectKey ? [{ object: 'Agent', subjectKey, endsIn: ['Active'] }] : [];
}

/** The first T1 claims the slot. A resumed Turn still owns it while queued after T5. */
export function claimAgent(writer: HistoryWriter, row: TurnRow) {
  if (row.stored.agentScope) return row.stored.agentScope;
  const key = initialKey(writer.tx, row.turn, writer.generation);
  if (!key) return undefined;
  const { tx, now } = writer;
  const turnId = row.turn.id;
  // The Goal can have stopped to give out work since the Turn was queued. The Turn then says why.
  if (row.turn.owner.kind === 'workspace' && !isCoordinatorTurn(tx, turnId))
    requireTaskTakesWork(tx, row.turn.owner.workspaceId, row.turn.threadId);
  let previous = readAgent(tx, key);
  const common = {
    object: 'Agent' as const,
    ownerModule: 'History' as const,
    subjectKey: key,
    committedAt: now,
    originalKey: `agent-claim:${turnId}`,
  };
  if (!previous) {
    runObjectFactWrite(tx, {
      ...common,
      kind: 'create',
      initialState: 'Active',
      decide: () => ({ authorized: true, data: { turnId, originalKey: common.originalKey } }),
    });
  } else {
    if (previous.fact.state === 'Stopped' && previous.fact.scope_kind === 'chat') {
      // Use the revision returned by A4 for the slot write in this same T1 transaction.
      const { scopeKey } = key;
      const expectedRevision = previous.fact.revision;
      previous = runLifecycleTransition(tx, {
        ...common,
        edgeId: 'A4',
        expectedVersion: expectedRevision,
        originalKey: JSON.stringify([
          'agent-activate-for-turn',
          scopeKey,
          expectedRevision,
          turnId,
        ]),
        requestId: writer.requestId,
        evidence: {
          workspaceId: previous.fact.workspaceId,
          generation: writer.generation ?? refuseHistoryConflict('agent-generation'),
          scopeKey,
          permitted: true,
          claimingTurnId: turnId,
        },
        decide: () => ({ authorized: true, patch: null }),
        intent: () => ({ scopeKey, expectedRevision, turnId }),
      }).after;
    }
    if (previous.fact.state !== 'Active' || previous.fact.active_turn_id)
      refuseHistoryConflict('agent-not-idle');
    runObjectFactWrite(tx, {
      ...common,
      kind: 'fact',
      expectedVersion: previous.fact.revision,
      decide: () => ({ authorized: true, patch: { turnId } }),
    });
  }
  return { scopeThreadId: key.threadId, scopeKey: key.scopeKey };
}

function held(reader: HistoryReader, row: TurnRow) {
  const binding = row.stored.agentScope;
  if (!binding) return null;
  const key = { threadId: binding.scopeThreadId, scopeKey: binding.scopeKey };
  const current = readAgent(reader.tx, key);
  if (
    !current ||
    current.fact.active_turn_id !== row.turn.id ||
    row.turn.owner.kind !== 'workspace' ||
    row.turn.owner.workspaceId !== current.fact.workspaceId
  )
    return refuseHistoryConflict('agent-slot-owner');
  return { key, fact: current.fact };
}
export function releaseEffects(reader: HistoryReader, row: TurnRow): LifecycleEffect[] {
  const slot = held(reader, row);
  return slot
    ? [
        {
          object: 'Agent',
          subjectKey: slot.key,
          endsIn: [slot.fact.state === 'Stopping' ? 'Stopped' : 'Active'],
          expectedVersion: slot.fact.revision,
        },
      ]
    : [];
}

/** Every terminal Turn edge releases the exact claim, including the last Turn of a stopping Agent. */
export function releaseAgent(writer: HistoryWriter, row: TurnRow) {
  const slot = held(writer, row);
  if (!slot) return;
  const { key, fact } = slot;
  const common = {
    object: 'Agent' as const,
    ownerModule: 'History' as const,
    subjectKey: key,
    expectedVersion: fact.revision,
    committedAt: writer.now,
    originalKey: `agent-release:${row.turn.id}`,
  };
  if (fact.state === 'Stopping') {
    runLifecycleTransition(writer.tx, {
      ...common,
      edgeId: 'A3',
      decide: () => ({ authorized: true, patch: null }),
      intent: () => ({ turnId: row.turn.id }),
    });
  } else {
    runObjectFactWrite(writer.tx, {
      ...common,
      kind: 'fact',
      decide: () => ({ authorized: true, patch: { turnId: null } }),
    });
  }
}
