import { basename } from 'node:path';
import { readRetainedV1, ThreadIdSchema, verifyObjectFactGate } from '@openkit/protocol';
import type Database from 'better-sqlite3';
import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { StoredGoalCardTaskV1Schema } from '../runtime/goal-retained-v1.js';
import { goalCardTasks } from './schema/goals.js';
import { workspaceThreadAgentScopes } from './schema/work-product.js';

export interface WorkspaceAgentAdmission {
  readonly threadId: string;
  readonly scopeKind: 'chat' | 'task' | 'goal';
  readonly scopeRef: string;
  readonly originalKey?: string | undefined;
}

export interface RetainedAgentScope {
  readonly workspaceId: string;
  readonly dbGeneration: number;
  readonly scope_kind: WorkspaceAgentAdmission['scopeKind'];
  readonly scope_ref: string;
  readonly original_key: string;
  readonly state: 'Active' | 'Stopping' | 'Stopped';
  readonly revision: number;
  readonly active_turn_id: string | null;
}

export function agentScopeKey(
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
  state: 'Active' | 'Stopped',
  privateGeneration?: 1
): { key: string; fact: RetainedAgentScope } {
  const key =
    state === 'Stopped' && privateGeneration === 1
      ? JSON.stringify([workspaceId, privateGeneration, admission.scopeKind, admission.scopeRef])
      : agentScopeKey(sqlite, workspaceId, admission.scopeKind, admission.scopeRef);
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

export function readAgentScopes(sqlite: Database.Database, threadId: string, workspaceId: string) {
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

/** Binds a checked, retained Goal admission or the exact standalone command, never a session hint. */
export function taskAgentAdmission(
  sqlite: Database.Database,
  workspaceId: string,
  threadId: string,
  requestKey?: string,
  goalTaskScope?: true
): WorkspaceAgentAdmission | undefined {
  const linkRow =
    goalTaskScope || !requestKey
      ? drizzle(sqlite)
          .select()
          .from(goalCardTasks)
          .where(eq(goalCardTasks.threadId, threadId))
          .get()
      : undefined;
  if (linkRow) {
    const link = readRetainedV1(linkRow, () =>
      StoredGoalCardTaskV1Schema.safeParse(JSON.parse(linkRow.payloadJson))
    );
    if (
      link.success &&
      link.data.threadId === threadId &&
      link.data.goalId === linkRow.goalId &&
      link.data.cardId === linkRow.cardId
    ) {
      return {
        threadId,
        scopeKind: 'task',
        scopeRef: threadId,
        originalKey: JSON.stringify([
          'goal-task-citation',
          link.data.goalId,
          link.data.cardId,
          link.data.planVersionId,
          threadId,
        ]),
      };
    }
  }
  if (goalTaskScope) throw new Error('Task Agent requires its original Goal admission citation.');
  if (!requestKey) return undefined;
  const [, generation] = JSON.parse(agentScopeKey(sqlite, workspaceId, 'task', threadId)) as [
    string,
    number,
  ];
  return {
    threadId,
    scopeKind: 'task',
    scopeRef: JSON.stringify([workspaceId, generation, requestKey]),
    originalKey: requestKey,
  };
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

/** Parses only the canonical chat identity. This read grants no authority. */
export function chatAgentScopeThread(workspaceId: string, scopeKey: string): string | null {
  try {
    const key: unknown = JSON.parse(scopeKey);
    if (
      !Array.isArray(key) ||
      key.length !== 4 ||
      key[0] !== workspaceId ||
      !Number.isSafeInteger(key[1]) ||
      key[1] < 1 ||
      key[2] !== 'chat' ||
      !ThreadIdSchema.safeParse(key[3]).success ||
      JSON.stringify(key) !== scopeKey
    )
      return null;
    return key[3] as string;
  } catch {
    return null;
  }
}

/** W4 can stop idle Agents. W5 requires every scope to have reached Stopped. */
export function workspaceAgentsToDrain(sqlite: Database.Database, workspaceId: string) {
  const table = workspaceThreadAgentScopes;
  return drizzle(sqlite)
    .select()
    .from(table)
    .where(eq(table.workspaceId, workspaceId))
    .all()
    .flatMap(({ id, scopesJson }) =>
      Object.entries(JSON.parse(scopesJson) as Record<string, RetainedAgentScope>).flatMap(
        ([scopeKey, fact]) => {
          if (
            fact.workspaceId !== workspaceId ||
            scopeKey !==
              JSON.stringify([workspaceId, fact.dbGeneration, fact.scope_kind, fact.scope_ref])
          )
            throw new Error('Invalid Workspace Agent identity.');
          if (fact.state === 'Stopped' && fact.active_turn_id === null) return [];
          return [
            {
              scopeKey,
              threadId: id,
              revision: fact.revision,
              idle: fact.state === 'Active' && fact.active_turn_id === null,
            },
          ];
        }
      )
    );
}

/** Lists only stopped chat Agents in the exact Workspace generation. */
export function stoppedChatAgentScopes(sqlite: Database.Database, workspaceId: string) {
  const table = workspaceThreadAgentScopes;
  return drizzle(sqlite)
    .select()
    .from(table)
    .where(eq(table.workspaceId, workspaceId))
    .all()
    .flatMap(({ id, scopesJson }) =>
      Object.entries(JSON.parse(scopesJson) as Record<string, RetainedAgentScope>).flatMap(
        ([scopeKey, fact]) =>
          fact.state === 'Stopped' &&
          chatAgentScopeThread(workspaceId, scopeKey) === id &&
          scopeKey === agentScopeKey(sqlite, workspaceId, 'chat', id)
            ? [{ scopeKey, expectedRevision: fact.revision, threadId: id }]
            : []
      )
    );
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
