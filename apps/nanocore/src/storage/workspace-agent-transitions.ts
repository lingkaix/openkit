import { verifyLifecycleGate } from '@openkit/protocol';
import type Database from 'better-sqlite3';
import { and, eq, inArray, or, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { ControlProductPreconditionError } from './control-product-writer.js';
import type { ControlAgentStart } from './control-store-product-records.js';
import { readProduct } from './control-store-product-records.js';
import { readDurableOriginalCommitByKey } from './lifecycle-commit-p03.js';
import {
  commitInSingleFileTransaction,
  recordDurableOriginalCommitInTransaction,
} from './receipt-table-writes.js';
import { controlProductEntries, controlTurns } from './schema/work-product.js';
import type {
  transitionTurnLifecycleInTransaction,
  WorkTurnLifecycleEdgeId,
} from './work-turn-transition-native.js';
import {
  agentScopeKey,
  chatAgentScopeThread,
  readAgentScopes,
  workspaceAgentsToDrain,
  writeAgentScopes,
} from './workspace-agent-native.js';

/** A4 consumes either a user command or one original W6 delivery after writer admission. */
export function startRetainedChatAgent(
  sqlite: Database.Database,
  workspaceId: string,
  input: ControlAgentStart
): void {
  const threadId = chatAgentScopeThread(workspaceId, input.scopeKey);
  if (!threadId || !sqlite.inTransaction) throw new ControlProductPreconditionError();
  const owner = { kind: 'workspace', workspaceId } as const;
  const thread = readProduct(sqlite, owner, 'thread', threadId);
  if (
    !thread ||
    thread.record.status !== 'active' ||
    (thread.record.visibility === 'private' && thread.record.privateOwnerUserId !== input.actorId)
  )
    throw new ControlProductPreconditionError();
  const originalKey = `agent-start:${input.actorId}:${input.requestId}`;
  const intent = { scopeKey: input.scopeKey, expectedRevision: input.expectedRevision };
  const replay = readDurableOriginalCommitByKey(sqlite, originalKey);
  if (replay) {
    if (replay.edgeId !== 'A4' || replay.intentJson !== JSON.stringify(intent))
      throw new ControlProductPreconditionError();
    return;
  }
  const scopes = readAgentScopes(sqlite, threadId, workspaceId);
  const agent = scopes[input.scopeKey];
  const generationKey = agentScopeKey(sqlite, workspaceId, 'chat', threadId);
  const competing = drizzle(sqlite)
    .select({ id: controlTurns.id })
    .from(controlTurns)
    .where(
      and(
        inArray(controlTurns.status, ['Queued', 'Running', 'Waiting', 'Cancelling']),
        or(
          sql`${controlTurns.threadId} = ${threadId}`,
          sql`json_extract(${controlTurns.recordJson}, '$.agentScope.scopeKey') = ${input.scopeKey}`
        )
      )
    )
    .get();
  if (
    generationKey !== input.scopeKey ||
    !agent ||
    agent.state !== 'Stopped' ||
    agent.scope_kind !== 'chat' ||
    agent.scope_ref !== threadId ||
    agent.revision !== input.expectedRevision ||
    agent.active_turn_id !== null ||
    competing
  )
    throw new ControlProductPreconditionError();
  verifyLifecycleGate({
    ownerModule: 'History',
    object: 'Agent',
    edgeId: 'A4',
    originalKey,
    currentState: 'Stopped',
    nextState: 'Active',
    liveAuthority: true,
    versionEvidence: { kind: 'revision', expected: input.expectedRevision, actual: agent.revision },
  });
  writeAgentScopes(sqlite, threadId, workspaceId, {
    ...scopes,
    [input.scopeKey]: { ...agent, state: 'Active', revision: agent.revision + 1 },
  });
  recordDurableOriginalCommitInTransaction(sqlite, {
    originalKey,
    ownerModule: 'History',
    objectName: 'Agent',
    edgeId: 'A4',
    requestId: input.requestId,
    committedState: 'Active',
    intent,
    committedAt: input.timestamp,
  });
}

export type ScopedAgentTurnOwner = {
  readonly transitionTurn: typeof transitionTurnLifecycleInTransaction;
};

/** A1/A2 and the Turn edge run under the same Workspace transaction. */
export function stopWorkspaceAgent(
  sqlite: Database.Database,
  workOwner: ScopedAgentTurnOwner | undefined,
  input: {
    workspaceId: string;
    scopeKey: string;
    threadId: string;
    originalKey: string;
    reason: string;
    timestamp: string;
  }
): void {
  const { workspaceId, threadId, scopeKey, timestamp } = input;
  const scopes = readAgentScopes(sqlite, threadId, workspaceId);
  const agent = scopes[scopeKey];
  if (!agent || agent.state !== 'Active') return;
  const activeTurnId = agent.active_turn_id;
  const edgeId = activeTurnId ? 'A2' : 'A1';
  const nextState = activeTurnId ? 'Stopping' : 'Stopped';
  const originalKey = `agent-stop:${scopeKey}:${input.originalKey}`;
  verifyLifecycleGate({
    ownerModule: 'History',
    object: 'Agent',
    edgeId,
    originalKey,
    currentState: 'Active',
    nextState,
    liveAuthority: true,
    versionEvidence: { kind: 'revision', expected: agent.revision, actual: agent.revision },
  });
  writeAgentScopes(sqlite, threadId, workspaceId, {
    ...scopes,
    [scopeKey]: { ...agent, state: nextState, revision: agent.revision + 1 },
  });
  recordDurableOriginalCommitInTransaction(sqlite, {
    originalKey,
    ownerModule: 'History',
    objectName: 'Agent',
    edgeId,
    committedState: nextState,
    intent: { scopeKey, activeTurnId, reason: input.reason },
    committedAt: timestamp,
  });
  if (!activeTurnId || !workOwner) return;

  const db = drizzle(sqlite);
  const turn = db.select().from(controlTurns).where(eq(controlTurns.id, activeTurnId)).get();
  if (!turn) throw new ControlProductPreconditionError();
  const record = JSON.parse(turn.recordJson) as Record<string, unknown>;
  const binding = record.agentScope as { scopeKey?: string; scopeThreadId?: string } | undefined;
  if (binding?.scopeKey !== scopeKey || binding.scopeThreadId !== threadId)
    throw new ControlProductPreconditionError();
  const from = turn.status;
  let turnEdge: WorkTurnLifecycleEdgeId;
  if (from === 'Queued') turnEdge = 'T3';
  else if (from === 'Waiting') turnEdge = 'T7';
  else if (from === 'Running') {
    const items = db
      .select()
      .from(controlProductEntries)
      .where(
        and(
          eq(controlProductEntries.turnId, turn.id),
          eq(controlProductEntries.kind, 'item'),
          eq(controlProductEntries.isCurrent, 1)
        )
      )
      .all();
    const effects: { itemId: string; effect: object }[] = [];
    for (const item of items) {
      if (!item.readMetadataJson) return; // A legacy gap cannot certify zero effects.
      const { status, effect } = JSON.parse(item.readMetadataJson);
      if (status !== 'in_progress' && status !== 'open' && status !== 'streaming') continue;
      const { type } = JSON.parse(item.identityJson);
      if (type !== 'tool-call' && type !== 'command-execution') continue;
      if (effect?.kind === 'none') continue;
      if (effect?.kind !== 'P3' && effect?.kind !== 'P4') return;
      effects.push({ itemId: item.id, effect });
    }
    if (effects.length > 1) return;
    const effect = effects[0];
    // An incomplete Task effect ledger cannot establish zero external effects.
    if (!effect && agent.scope_kind === 'task' && record.effectLedgerComplete !== true) return;
    turnEdge = effect ? 'T12' : 'T11';
    if (effect) {
      record.cancel_reason = input.reason;
      record.abort_deadline_at = new Date(Date.parse(timestamp) + 10_000).toISOString();
      record.effectItemRef = effect;
    }
  } else return;
  workOwner.transitionTurn(sqlite, {
    threadId: turn.threadId,
    turnId: turn.id,
    edgeId: turnEdge,
    expectedTurnRevision: turn.revision,
    liveAuthority: true,
    timestamp,
    recordOverride: record,
    terminalReason: input.reason,
  });
}

/** The archive freeze or private restore owns this writer. Never infer a stop from a launch. */
export function drainWorkspaceAgents(sqlite: Database.Database, workspaceId: string) {
  commitInSingleFileTransaction(
    sqlite,
    (db) => ({ kind: 'proceed', evidence: workspaceAgentsToDrain(db, workspaceId) }),
    (agents) => {
      if (agents.some((agent) => !agent.idle)) throw new ControlProductPreconditionError();
    },
    (db, agents) => {
      const timestamp = new Date().toISOString();
      for (const agent of agents) {
        stopWorkspaceAgent(db, undefined, {
          workspaceId,
          scopeKey: agent.scopeKey,
          threadId: agent.threadId,
          originalKey: `workspace-drain:${agent.revision}`,
          reason: 'Workspace drain',
          timestamp,
        });
      }
    }
  );
}
