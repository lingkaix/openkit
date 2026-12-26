import { requireTaskTakesWork, taskAgentKey } from '../goals/goal-task-state.js';
import type { StorageReadTx, StorageWriteTx } from '../storage/control-store.js';
import {
  type AgentKey,
  type AgentRow,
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
import { readActiveTurnRow, type TurnMetadata, type TurnRow } from './history-records.js';

type TurnIdentity = Pick<TurnMetadata, 'id' | 'owner' | 'threadId' | 'agentId'>;
function initialKey(
  tx: StorageReadTx,
  turn: TurnIdentity,
  generation: number | undefined
): AgentKey | null {
  const { owner, threadId, agentId } = turn;
  if (owner.kind !== 'workspace' || !requiresAgent(tx, turn.id, agentId)) return null;
  if (!generation) return refuseHistoryConflict('agent-generation');
  const goalId = isCoordinatorTurn(tx, turn.id)
    ? tx.get<{ id: string }>('SELECT goal_id AS id FROM goals WHERE thread_id=?', threadId)?.id
    : undefined;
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
  const previous = readAgent(tx, key);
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

/** One retained chat Agent stopped by a W4 Workspace archive before the Workspace returned to Active. */
export interface ArchiveStoppedChatAgent {
  readonly agent: AgentRow;
  readonly archiveRequestId: string;
}

interface ActiveWorkspaceRegistryFact {
  readonly revision: number;
}

function readActiveWorkspaceGenerationInCore(
  coreTx: StorageReadTx | undefined,
  workspaceId: string,
  generation: number | undefined
): ActiveWorkspaceRegistryFact | null {
  if (!coreTx || !generation) return null;
  const row = coreTx.get<{
    readonly lifecycle_state: string;
    readonly active_db_generation: number | null;
    readonly revision: number;
  }>(
    'SELECT lifecycle_state, active_db_generation, revision FROM workspace_registry WHERE workspace_id = ?',
    workspaceId
  );
  if (!row || row.lifecycle_state !== 'active' || row.active_db_generation !== generation) {
    return null;
  }
  return { revision: row.revision };
}

/**
 * Returns the W4 archive request id that moved this exact chat Agent revision to `Stopped` before
 * the same Workspace generation returned to `Active`, or `null` when stopped outside a W4 archive.
 */
function archiveStopRequestIdForAgent(
  tx: StorageReadTx,
  coreTx: StorageReadTx,
  workspaceId: string,
  generation: number,
  currentRegistryRevision: number,
  agent: AgentRow
): string | null {
  const { fact, scopeKey } = agent;
  if (
    fact.state !== 'Stopped' ||
    fact.active_turn_id !== null ||
    fact.scope_kind !== 'chat' ||
    fact.workspaceId !== workspaceId ||
    fact.dbGeneration !== generation
  ) {
    return null;
  }

  let stopRequestId: string | null = null;
  if (fact.revision >= 2) {
    const a1 = tx.get<{ readonly request_id: string | null }>(
      `SELECT request_id FROM lifecycle_original_commits
       WHERE original_key = ? AND object_name = 'Agent' AND edge_id = 'A1' AND committed_state = 'Stopped'`,
      JSON.stringify(['agent-stop', scopeKey, fact.revision - 1])
    );
    if (a1?.request_id) stopRequestId = a1.request_id;
  }
  if (!stopRequestId && fact.revision >= 3) {
    const a2 = tx.get<{ readonly request_id: string | null; readonly intent_json: string }>(
      `SELECT request_id, intent_json FROM lifecycle_original_commits
       WHERE original_key = ? AND object_name = 'Agent' AND edge_id = 'A2' AND committed_state = 'Stopping'`,
      JSON.stringify(['agent-stop', scopeKey, fact.revision - 2])
    );
    if (a2?.request_id) {
      let turnId: string | null = null;
      try {
        const parsed = JSON.parse(a2.intent_json) as { readonly turnId?: unknown };
        if (typeof parsed.turnId === 'string' && parsed.turnId.length > 0) turnId = parsed.turnId;
      } catch {
        turnId = null;
      }
      if (turnId) {
        const a3 = tx.get<{ readonly ok: number }>(
          `SELECT 1 AS ok FROM lifecycle_original_commits
           WHERE original_key = ? AND object_name = 'Agent' AND edge_id = 'A3' AND committed_state = 'Stopped'`,
          `agent-release:${turnId}`
        );
        if (a3) stopRequestId = a2.request_id;
      }
    }
  }
  if (!stopRequestId) return null;

  const w4Rows = coreTx.all<{ readonly intent_json: string }>(
    `SELECT intent_json FROM lifecycle_original_commits
     WHERE request_id = ? AND object_name = 'Workspace' AND edge_id = 'W4' AND committed_state = 'Archiving'`,
    stopRequestId
  );
  for (const row of w4Rows) {
    try {
      const intent = JSON.parse(row.intent_json) as {
        readonly subjectId?: unknown;
        readonly fromGeneration?: unknown;
        readonly toGeneration?: unknown;
        readonly toRevision?: unknown;
      };
      if (
        intent.subjectId === workspaceId &&
        intent.fromGeneration === generation &&
        intent.toGeneration === generation &&
        typeof intent.toRevision === 'number' &&
        currentRegistryRevision > intent.toRevision
      ) {
        return stopRequestId;
      }
    } catch {}
  }
  return null;
}

function inspectArchiveStoppedChatAgentInThread(
  tx: StorageReadTx,
  coreTx: StorageReadTx,
  workspaceId: string,
  generation: number,
  currentRegistryRevision: number,
  threadId: string
): ArchiveStoppedChatAgent | null {
  if (
    !tx.get(
      "SELECT 1 FROM control_threads WHERE id = ? AND workspace_id = ? AND status = 'active'",
      threadId,
      workspaceId
    )
  ) {
    return null;
  }
  if (taskAgentKey(tx, workspaceId, threadId) !== null) return null;
  if (readActiveTurnRow(tx, { kind: 'workspace', workspaceId }, threadId) !== null) return null;
  const scopeKey = agentScopeKey(workspaceId, generation, 'chat', threadId);
  const agent = readAgent(tx, { threadId, scopeKey });
  if (!agent) return null;
  const archiveRequestId = archiveStopRequestIdForAgent(
    tx,
    coreTx,
    workspaceId,
    generation,
    currentRegistryRevision,
    agent
  );
  return archiveRequestId ? { agent, archiveRequestId } : null;
}

/** Finds every active Thread's retained chat Agent stopped by a W4 archive in an unarchived Workspace. */
export function findArchiveStoppedChatAgents(
  tx: StorageReadTx,
  coreTx: StorageReadTx | undefined,
  workspaceId: string,
  generation: number | undefined
): ArchiveStoppedChatAgent[] {
  const reg = readActiveWorkspaceGenerationInCore(coreTx, workspaceId, generation);
  if (!reg || !coreTx || !generation) return [];
  const rows = tx.all<{ readonly threadId: string }>(
    "SELECT id AS threadId FROM control_threads WHERE workspace_id = ? AND status = 'active' AND agent_scopes_json <> '{}'",
    workspaceId
  );
  const eligible: ArchiveStoppedChatAgent[] = [];
  for (const { threadId } of rows) {
    const found = inspectArchiveStoppedChatAgentInThread(
      tx,
      coreTx,
      workspaceId,
      generation,
      reg.revision,
      threadId
    );
    if (found) eligible.push(found);
  }
  return eligible;
}

/** Finds one active Thread's archive-stopped retained chat Agent without touching Core when not Stopped. */
export function findArchiveStoppedChatAgentForThread(
  tx: StorageReadTx,
  coreTx: StorageReadTx | undefined,
  workspaceId: string,
  generation: number | undefined,
  threadId: string
): ArchiveStoppedChatAgent | null {
  if (!coreTx || !generation) return null;
  const scopeKey = agentScopeKey(workspaceId, generation, 'chat', threadId);
  const agent = readAgent(tx, { threadId, scopeKey });
  if (!agent || agent.fact.state !== 'Stopped') return null;
  const reg = readActiveWorkspaceGenerationInCore(coreTx, workspaceId, generation);
  if (!reg) return null;
  return inspectArchiveStoppedChatAgentInThread(
    tx,
    coreTx,
    workspaceId,
    generation,
    reg.revision,
    threadId
  );
}

/** Transitions one archive-stopped retained chat Agent back to idle `Active` through lifecycle edge `A4`. */
export function reopenArchiveStoppedChatAgent(
  tx: StorageWriteTx,
  input: {
    readonly workspaceId: string;
    readonly generation: number;
    readonly now: string;
    readonly requestId: string | null;
    readonly target: ArchiveStoppedChatAgent;
  }
): void {
  const { workspaceId, generation, now, requestId, target } = input;
  const { agent, archiveRequestId } = target;
  const { scopeKey, threadId, fact } = agent;
  runLifecycleTransition(tx, {
    object: 'Agent',
    ownerModule: 'History',
    edgeId: 'A4',
    subjectKey: { threadId, scopeKey },
    expectedVersion: fact.revision,
    originalKey: JSON.stringify(['agent-unarchive', scopeKey, fact.revision]),
    requestId,
    committedAt: now,
    evidence: { workspaceId, generation, scopeKey, permitted: true },
    decide: () => ({ authorized: true, patch: null }),
    intent: () => ({ scopeKey, expectedRevision: fact.revision, archiveRequestId }),
  });
}

/** Declared A4 effect when admitting a Worker Turn on a Thread whose chat Agent stayed Stopped across crash or W9. */
export function reopenArchiveStoppedChatAgentEffects(
  reader: HistoryReader,
  threadId: string
): LifecycleEffect[] {
  if (reader.owner.kind !== 'workspace') return [];
  const found = findArchiveStoppedChatAgentForThread(
    reader.tx,
    reader.coreTx,
    reader.owner.workspaceId,
    reader.generation,
    threadId
  );
  if (!found) return [];
  return [
    {
      object: 'Agent',
      subjectKey: { threadId: found.agent.threadId, scopeKey: found.agent.scopeKey },
      expectedVersion: found.agent.fact.revision,
      endsIn: ['Active'],
    },
  ];
}

/** Completes A4 before inserting a new Queued Turn when a crash or late A3 left an archive-stopped chat Agent Stopped. */
export function reopenArchiveStoppedChatAgentInThread(
  writer: HistoryWriter,
  threadId: string
): void {
  if (writer.owner.kind !== 'workspace' || !writer.generation) return;
  const found = findArchiveStoppedChatAgentForThread(
    writer.tx,
    writer.coreTx,
    writer.owner.workspaceId,
    writer.generation,
    threadId
  );
  if (!found) return;
  reopenArchiveStoppedChatAgent(writer.tx, {
    workspaceId: writer.owner.workspaceId,
    generation: writer.generation,
    now: writer.now,
    requestId: writer.requestId,
    target: found,
  });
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
