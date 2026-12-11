import { basename } from 'node:path';
import { verifyObjectFactGate } from '@openkit/protocol';
import type Database from 'better-sqlite3';
import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { workspaceThreadAgentScopes } from './schema/work-product.js';

export interface WorkspaceAgentAdmission {
  readonly threadId: string;
  readonly scopeKind: 'chat' | 'task' | 'goal';
  readonly scopeRef: string;
  readonly originalKey?: string | undefined;
}

interface RetainedAgentScope {
  readonly workspaceId: string;
  readonly dbGeneration: number;
  readonly scope_kind: WorkspaceAgentAdmission['scopeKind'];
  readonly scope_ref: string;
  readonly original_key: string;
  readonly state: 'Active' | 'Stopping' | 'Stopped';
  readonly revision: number;
  readonly active_turn_id: string | null;
}

function agentScopeKey(
  sqlite: Database.Database,
  workspaceId: string,
  scopeKind: WorkspaceAgentAdmission['scopeKind'],
  scopeRef: string
): string {
  const file = basename(sqlite.name).match(/^ws_(.+)\.gen_([1-9]\d*)\.sqlite$/);
  const dbGeneration = Number(file?.[2]);
  if (file?.[1] !== workspaceId || !Number.isSafeInteger(dbGeneration))
    throw new Error('Agent scope requires its admitted Workspace generation.');
  return JSON.stringify([workspaceId, dbGeneration, scopeKind, scopeRef]);
}

/** Initial History fact for explicit admission or for a stopped private bootstrap. */
export function initialWorkspaceAgentScope(
  sqlite: Database.Database,
  workspaceId: string,
  admission: WorkspaceAgentAdmission,
  state: 'Active' | 'Stopped'
): { key: string; fact: RetainedAgentScope } {
  const key = agentScopeKey(sqlite, workspaceId, admission.scopeKind, admission.scopeRef);
  const [, dbGeneration] = JSON.parse(key) as [string, number];
  const originalKey = admission.originalKey ?? key;
  verifyObjectFactGate({
    ownerModule: 'History',
    object: 'Agent',
    originalKey,
    versionEvidence: { kind: 'initial', existingRowPresent: false },
    liveAuthority: true,
  });
  return {
    key,
    fact: {
      workspaceId,
      dbGeneration,
      scope_kind: admission.scopeKind,
      scope_ref: admission.scopeRef,
      original_key: originalKey,
      state,
      revision: 1,
      active_turn_id: null,
    },
  };
}

function readAgentScopes(sqlite: Database.Database, threadId: string, workspaceId: string) {
  const table = workspaceThreadAgentScopes;
  const row = drizzle(sqlite)
    .select({ scopesJson: table.scopesJson })
    .from(table)
    .where(and(eq(table.id, threadId), eq(table.workspaceId, workspaceId)))
    .get();
  if (!row) throw new Error('Agent scope requires its admitted main Thread.');
  return JSON.parse(row.scopesJson) as Record<string, RetainedAgentScope>;
}

export function writeAgentScopes(
  sqlite: Database.Database,
  threadId: string,
  workspaceId: string,
  scopes: Record<string, RetainedAgentScope>
) {
  const table = workspaceThreadAgentScopes;
  const result = drizzle(sqlite)
    .update(table)
    .set({ scopesJson: JSON.stringify(scopes) })
    .where(and(eq(table.id, threadId), eq(table.workspaceId, workspaceId)))
    .run();
  if (result.changes !== 1) throw new Error('Agent scope main Thread no longer exists.');
}

/** Reserves the sole Turn slot before publication, in the same Workspace transaction. */
export function claimWorkspaceAgentTurn(
  sqlite: Database.Database,
  workspaceId: string,
  admission: WorkspaceAgentAdmission,
  turnId: string
): { scopeKey: string; scopeThreadId: string } {
  if (!sqlite.inTransaction) throw new Error('Agent Turn claim requires a Workspace transaction.');
  const { threadId, scopeKind, scopeRef, originalKey } = admission;
  if (scopeKind === 'chat' && scopeRef !== threadId)
    throw new Error('Chat Agent scope must name its admitted main Thread.');
  const key = agentScopeKey(sqlite, workspaceId, scopeKind, scopeRef);
  const scopes = readAgentScopes(sqlite, threadId, workspaceId);
  const existing = scopes[key];
  if (!existing && (scopeKind === 'goal' || !originalKey))
    throw new Error('No Agent was admitted for this scope.');
  const fact =
    existing ?? initialWorkspaceAgentScope(sqlite, workspaceId, admission, 'Active').fact;
  if (fact.state !== 'Active' || fact.active_turn_id !== null)
    throw new Error('Agent is not Active with a free Turn slot.');
  writeAgentScopes(sqlite, threadId, workspaceId, {
    ...scopes,
    [key]: { ...fact, revision: existing ? fact.revision + 1 : 1, active_turn_id: turnId },
  });
  return { scopeKey: key, scopeThreadId: threadId };
}

export function retainedTurnAgent(sqlite: Database.Database, turnRecord: Record<string, unknown>) {
  const binding = turnRecord.agentScope;
  if (!binding || typeof binding !== 'object') return null;
  const { scopeKey, scopeThreadId } = binding as { scopeKey: string; scopeThreadId: string };
  const [workspaceId, , kind, ref] = JSON.parse(scopeKey) as [
    string,
    number,
    RetainedAgentScope['scope_kind'],
    string,
  ];
  if (scopeKey !== agentScopeKey(sqlite, workspaceId, kind, ref))
    throw new Error('Turn Agent belongs to another Workspace generation.');
  const scopes = readAgentScopes(sqlite, scopeThreadId, workspaceId);
  const fact = scopes[scopeKey];
  if (!fact) throw new Error('No Agent was admitted for this Turn.');
  return { fact, scopes, scopeKey, scopeThreadId, workspaceId };
}
