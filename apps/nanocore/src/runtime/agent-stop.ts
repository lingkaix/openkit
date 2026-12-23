import { type AgentKey, readAgent } from '../storage/lifecycle-bindings-agents.js';
import { type LifecycleEffect, runLifecycleTransition } from '../storage/lifecycle-commit-p03.js';
import { type HistoryReader, type HistoryWriter, refuseHistoryConflict } from './history-events.js';
import { readTurnRow } from './history-records.js';
import { cancelTurn, cancelTurnEffects } from './history-turns.js';

function subject(reader: HistoryReader, key: AgentKey) {
  const row = readAgent(reader.tx, key);
  if (
    !row ||
    reader.owner.kind !== 'workspace' ||
    row.fact.workspaceId !== reader.owner.workspaceId
  )
    return refuseHistoryConflict('stop-agent-subject');
  const turnId = row.fact.active_turn_id;
  if (turnId) {
    const turn = readTurnRow(reader.tx, reader.owner, turnId);
    const scope = turn?.stored.agentScope;
    if (scope?.scopeThreadId !== key.threadId || scope.scopeKey !== key.scopeKey)
      refuseHistoryConflict('stop-agent-turn');
  }
  return row.fact;
}

/** Parent drains declare this Agent once even if A2 and A3 both commit with the cancellation. */
export function stopAgentEffects(
  reader: HistoryReader,
  key: AgentKey,
  leavesTurn = false
): LifecycleEffect[] {
  const fact = subject(reader, key);
  if (fact.state !== 'Active') return [];
  const turn =
    fact.active_turn_id && !leavesTurn
      ? cancelTurnEffects(reader, fact.active_turn_id, 'cancelled')
      : [];
  const waits =
    leavesTurn ||
    turn.some((effect) => effect.object === 'Turn' && effect.endsIn.includes('Cancelling'));
  return [
    {
      object: 'Agent',
      subjectKey: key,
      expectedVersion: fact.revision,
      endsIn: [waits ? 'Stopping' : 'Stopped'],
    },
    ...turn.filter((effect) => effect.object !== 'Agent'),
  ];
}

/**
 * Stop one Agent inside the owning drain. An outstanding external effect keeps its Turn slot.
 *
 * @param leavesTurn Its executor still works on the Turn. The Agent takes no other one, and it has
 * stopped when the executor ends this one.
 */
export function stopAgent(
  writer: HistoryWriter,
  key: AgentKey,
  abortDeadlineAt: string,
  leavesTurn = false
) {
  const fact = subject(writer, key);
  if (fact.state !== 'Active') return;
  const turnId = fact.active_turn_id;
  runLifecycleTransition(writer.tx, {
    object: 'Agent',
    ownerModule: 'History',
    edgeId: turnId ? 'A2' : 'A1',
    subjectKey: key,
    expectedVersion: fact.revision,
    originalKey: JSON.stringify(['agent-stop', key.scopeKey, fact.revision]),
    requestId: writer.requestId,
    committedAt: writer.now,
    decide: () => ({ authorized: true, patch: null }),
    intent: () => ({ scopeKey: key.scopeKey, turnId }),
  });
  if (turnId && !leavesTurn) cancelTurn(writer, turnId, { outcome: 'cancelled', abortDeadlineAt });
}
