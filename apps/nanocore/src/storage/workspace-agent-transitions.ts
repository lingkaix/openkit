import { verifyLifecycleGate } from '@openkit/protocol';
import type Database from 'better-sqlite3';
import { and, inArray, or, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import type { ControlAgentStart } from './control-store-product-records.js';
import { ControlProductPreconditionError, readProduct } from './control-store-product-records.js';
import {
  readDurableOriginalCommitByKey,
  recordDurableOriginalCommitInTransaction,
} from './lifecycle-commit-p03.js';
import { controlTurns } from './schema/work-product.js';
import {
  agentScopeKey,
  chatAgentScopeThread,
  readAgentScopes,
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
        inArray(controlTurns.status, ['pending', 'running']),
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
