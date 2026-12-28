import { isDeepStrictEqual } from 'node:util';
import { parseWorkspacePolicyDocument } from '@openkit/config-schema';
import {
  type ActorRef,
  type PolicyDocumentV1,
  PolicyDocumentV1Schema,
  PolicyExternalActionResourceV1Schema,
  type PolicyGroupV1,
  PolicyOwnerV1Schema,
  type PolicyPermissionScopeSubjectV1Schema,
  type PolicyResourceV1Schema,
  RequestIdSchema,
  UserIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { effectivePolicyStatementDigest, policyDigest } from '@openkit/protocol/digest';
import { z } from 'zod';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import type { RevisionScope, StoredRevisionRecord } from '../config/index.js';
import type { StorageReadTx, StorageWriteTx } from '../storage/core-write-operation-table.js';
import { readRevisionGenerationContextInTx } from '../storage/installation-audit.js';
import { StorageOperationRefusalError } from '../storage/storage-operation-refusal.js';
import { type CompiledPolicyDocument, compiledPolicyDocument } from './compiled-policy.js';
import { readAuditEventRowV1, readPermissionDecisionRowV1 } from './retained-records-v1.js';

/** All Workspace SQLite tables belonging to scoped Policy revisions (for WorkspaceRecords copy). */
export const WORKSPACE_POLICY_REVISION_TABLES = [
  'policy_heads',
  'policy_revisions',
  'policy_revision_groups',
  'policy_revision_group_members',
  'policy_revision_statements',
  'policy_revision_statement_subjects',
  'policy_revision_statement_actions',
  'policy_revision_statement_resources',
  'policy_revision_bindings',
  'policy_revision_permissions',
  'policy_revision_permission_values',
  'policy_revision_agent_principals',
] as const;

const POLICY_EXTENSIONS_V1_SCHEMA_VERSION = 1;
const MAX_COMPILED_CACHE_ENTRIES = 64;

const compiledPolicyCache = new Map<string, CompiledPolicyDocument>();

/**
 * Bounded worker-side cache for verified compiled Policy documents keyed by scope kind, schema
 * version, and canonical content digest. Reuses compilation only; never decides which revision is active.
 */
export function getCachedCompiledPolicyDocument(
  scopeKind: RevisionScope['kind'],
  schemaVersion: number,
  contentDigest: string,
  document: PolicyDocumentV1
): CompiledPolicyDocument {
  const cacheKey = `${scopeKind}:${schemaVersion}:${contentDigest}`;
  const existing = compiledPolicyCache.get(cacheKey);
  if (existing) {
    // Refresh recency in bounded FIFO/LRU map.
    compiledPolicyCache.delete(cacheKey);
    compiledPolicyCache.set(cacheKey, existing);
    return existing;
  }
  const compiled = compiledPolicyDocument(document);
  if (compiledPolicyCache.size >= MAX_COMPILED_CACHE_ENTRIES) {
    const oldestKey = compiledPolicyCache.keys().next().value;
    if (oldestKey !== undefined) compiledPolicyCache.delete(oldestKey);
  }
  compiledPolicyCache.set(cacheKey, compiled);
  return compiled;
}

/** Clears the bounded compiled-document cache (test/restore hygiene only). */
export function clearCompiledPolicyDocumentCache(): void {
  compiledPolicyCache.clear();
}

/** A restore successor must not revive shipped defaults when the last allowance is removed. */
export function countPublishedPolicyRevisionsInTx(tx: StorageReadTx, scope: RevisionScope): number {
  const { scopeKind, scopeId } = scopeKey(scope);
  const row = tx.get<{ readonly count: number }>(
    `SELECT COUNT(*) AS count
     FROM policy_revisions
     WHERE scope_kind = ? AND scope_id = ? AND origin IN ('publication','restore-authority-narrowing')`,
    scopeKind,
    scopeId
  );
  return row?.count ?? 0;
}

function scopeKey(scope: RevisionScope): { readonly scopeKind: string; readonly scopeId: string } {
  return scope.kind === 'server'
    ? { scopeKind: 'server', scopeId: 'server' }
    : { scopeKind: 'workspace', scopeId: scope.workspaceId };
}

function corruptPolicyError(check: string, cause?: unknown): StorageOperationRefusalError {
  return new StorageOperationRefusalError(
    'recovery_required',
    { owner: 'Policy', check, stage: 'validate' },
    cause === undefined ? undefined : { cause }
  );
}

/** Validates the bounded revision extensions envelope on write and read (v1 admits `{ schemaVersion: 1 }` only). */
export function validatePolicyRevisionExtensions(
  rawJson: string | null
): { readonly schemaVersion: 1 } | null {
  if (rawJson === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (error) {
    throw new StorageOperationRefusalError(
      'recovery_required',
      { owner: 'Policy', check: 'policy-revision-extensions-json', stage: 'validate' },
      { cause: error }
    );
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    Object.keys(parsed).length !== 1 ||
    (parsed as { schemaVersion?: unknown }).schemaVersion !== POLICY_EXTENSIONS_V1_SCHEMA_VERSION
  ) {
    throw corruptPolicyError('policy-revision-extensions-unsupported');
  }
  return { schemaVersion: 1 };
}

/** Goal commands own their delegations. They are not standing Policy statements. */
export function isStandingPolicyDocument(document: PolicyDocumentV1): boolean {
  return !document.statements.some((statement) => statement.kind === 'delegation');
}

const StandingServerPolicySchema = PolicyDocumentV1Schema.refine(
  isStandingPolicyDocument,
  'A Goal delegation belongs to its Goal command.'
);

/** Parses and validates a Policy document for its exact scope (Server vs Workspace subset). */
export function parsePolicyDocumentForScope(scope: RevisionScope, raw: unknown): PolicyDocumentV1 {
  return scope.kind === 'server'
    ? StandingServerPolicySchema.parse(raw)
    : parseWorkspacePolicyDocument(scope.workspaceId, raw);
}

/**
 * Reads the single active head revision ID for `scope` from `policy_heads`.
 * Fails closed when revisions exist in `policy_revisions` for this scope without a head row.
 */
export function readPolicyHeadIdInTx(tx: StorageReadTx, scope: RevisionScope): string | null {
  const { scopeKind, scopeId } = scopeKey(scope);
  const row = tx.get<{ readonly revision_id: string }>(
    `SELECT revision_id FROM policy_heads WHERE scope_kind = ? AND scope_id = ?`,
    scopeKind,
    scopeId
  );
  if (row) return row.revision_id;
  const anyRev = tx.get<{ readonly revision_id: string }>(
    `SELECT revision_id FROM policy_revisions WHERE scope_kind = ? AND scope_id = ? LIMIT 1`,
    scopeKind,
    scopeId
  );
  if (anyRev) {
    throw corruptPolicyError('policy-head-missing-with-revisions');
  }
  return null;
}

interface PolicyRevisionRow {
  readonly scope_kind: string;
  readonly scope_id: string;
  readonly revision_id: string;
  readonly predecessor_revision_id: string | null;
  readonly origin: StoredRevisionRecord<PolicyDocumentV1>['origin'];
  readonly content_digest: string;
  readonly document_schema_version: number;
  readonly required_format_version: number;
  readonly has_groups_field: number;
  readonly source_identity: string | null;
  readonly source_format: string | null;
  readonly source_digest: string | null;
  readonly source_reason: string | null;
  readonly source_actor_kind: ActorRef['kind'] | null;
  readonly source_actor_id: string | null;
  readonly source_decision_id: string | null;
  readonly proposer_kind: 'human' | 'agent' | null;
  readonly proposer_id: string | null;
  readonly rationale: string | null;
  readonly decision_id: string | null;
  readonly deciding_actor_kind: ActorRef['kind'] | null;
  readonly deciding_actor_id: string | null;
  readonly deciding_actor_responsible_user_id: string | null;
  readonly audit_event_id: string;
  readonly published_at: string;
  readonly request_key: string | null;
  readonly original_input_hash: string | null;
  readonly target_generation_digest: string | null;
  readonly candidate_artifact_id: string | null;
  readonly candidate_artifact_version: number | null;
  readonly candidate_content_digest: string | null;
  readonly approval_request_id: string | null;
  readonly rollback_source_revision_id: string | null;
  readonly extensions_json: string | null;
}

function decodeDecidingActor(row: PolicyRevisionRow): ActorRef {
  if (!row.deciding_actor_kind || !row.deciding_actor_id) {
    throw corruptPolicyError('policy-revision-deciding-actor-missing');
  }
  if (row.deciding_actor_kind === 'user') {
    return { kind: 'user', id: row.deciding_actor_id };
  }
  return {
    kind: row.deciding_actor_kind,
    id: row.deciding_actor_id,
    responsibleUserId: row.deciding_actor_responsible_user_id,
  };
}

function assertContiguousOrdinals(ordinals: readonly number[], check: string): void {
  for (let i = 0; i < ordinals.length; i++) {
    if (ordinals[i] !== i) throw corruptPolicyError(check);
  }
}

function reconstructRevisionRowInTx(
  tx: StorageReadTx,
  scope: RevisionScope,
  row: PolicyRevisionRow
): StoredRevisionRecord<PolicyDocumentV1> {
  const { scopeKind, scopeId } = scopeKey(scope);
  if (row.scope_kind !== scopeKind || row.scope_id !== scopeId) {
    throw corruptPolicyError('policy-revision-scope-mismatch');
  }
  if (row.document_schema_version !== 1 || row.required_format_version !== 1) {
    throw corruptPolicyError('policy-revision-unsupported-version');
  }
  const extensions = validatePolicyRevisionExtensions(row.extensions_json);

  // 1. Groups & members (preserving absent vs empty groups field)
  const groupRows = tx.all<{ readonly group_ordinal: number; readonly group_id: string }>(
    `SELECT group_ordinal, group_id
     FROM policy_revision_groups
     WHERE scope_kind = ? AND scope_id = ? AND revision_id = ?
     ORDER BY group_ordinal ASC`,
    scopeKind,
    scopeId,
    row.revision_id
  );
  assertContiguousOrdinals(
    groupRows.map((g) => g.group_ordinal),
    'policy-revision-group-ordinals'
  );
  if (row.has_groups_field === 0 && groupRows.length > 0) {
    throw corruptPolicyError('policy-revision-groups-flag-mismatch');
  }
  const memberRows = tx.all<{
    readonly group_ordinal: number;
    readonly member_ordinal: number;
    readonly user_id: string;
  }>(
    `SELECT group_ordinal, member_ordinal, user_id
     FROM policy_revision_group_members
     WHERE scope_kind = ? AND scope_id = ? AND revision_id = ?
     ORDER BY group_ordinal ASC, member_ordinal ASC`,
    scopeKind,
    scopeId,
    row.revision_id
  );
  const membersByGroup = new Map<number, { ordinal: number; userId: string }[]>();
  for (const m of memberRows) {
    let list = membersByGroup.get(m.group_ordinal);
    if (!list) {
      list = [];
      membersByGroup.set(m.group_ordinal, list);
    }
    list.push({ ordinal: m.member_ordinal, userId: m.user_id });
  }
  const groups: PolicyGroupV1[] | undefined =
    row.has_groups_field === 1
      ? groupRows.map((g) => {
          const members = membersByGroup.get(g.group_ordinal) ?? [];
          assertContiguousOrdinals(
            members.map((m) => m.ordinal),
            'policy-revision-group-member-ordinals'
          );
          return { id: g.group_id, members: members.map((m) => m.userId) };
        })
      : undefined;

  // 2. Core statements
  const stmtRows = tx.all<{
    readonly statement_ordinal: number;
    readonly statement_id: string;
    readonly kind: string;
    readonly state: string;
    readonly author_kind: 'human' | 'agent';
    readonly author_id: string;
    readonly authority_kind: 'human' | 'delegation';
    readonly authority_user_id: string | null;
    readonly authority_statement_id: string | null;
    readonly authority_statement_digest: string | null;
    readonly authored_at: string;
    readonly lifetime_anchor_owner_kind: 'server' | 'workspace' | 'user';
    readonly lifetime_anchor_owner_id: string | null;
    readonly lifetime_anchor_kind: string;
    readonly lifetime_anchor_id: string;
    readonly lifetime_not_after: string | null;
    readonly lifetime_uses: number | null;
  }>(
    `SELECT * FROM policy_revision_statements
     WHERE scope_kind = ? AND scope_id = ? AND revision_id = ?
     ORDER BY statement_ordinal ASC`,
    scopeKind,
    scopeId,
    row.revision_id
  );
  assertContiguousOrdinals(
    stmtRows.map((s) => s.statement_ordinal),
    'policy-revision-statement-ordinals'
  );

  // 3. Selectors
  const subjectRows = tx.all<{
    readonly statement_ordinal: number;
    readonly selector_role: 'scope' | 'input-disclosure';
    readonly item_ordinal: number;
    readonly subject_kind: 'human' | 'agent' | 'process' | 'group';
    readonly principal_id: string | null;
    readonly group_id: string | null;
    readonly process_workspace_id: string | null;
    readonly process_thread_id: string | null;
    readonly process_turn_id: string | null;
  }>(
    `SELECT * FROM policy_revision_statement_subjects
     WHERE scope_kind = ? AND scope_id = ? AND revision_id = ?
     ORDER BY statement_ordinal ASC, selector_role ASC, item_ordinal ASC`,
    scopeKind,
    scopeId,
    row.revision_id
  );
  const actionRows = tx.all<{
    readonly statement_ordinal: number;
    readonly selector_role: 'scope' | 'input-disclosure';
    readonly item_ordinal: number;
    readonly action_name: string;
  }>(
    `SELECT * FROM policy_revision_statement_actions
     WHERE scope_kind = ? AND scope_id = ? AND revision_id = ?
     ORDER BY statement_ordinal ASC, selector_role ASC, item_ordinal ASC`,
    scopeKind,
    scopeId,
    row.revision_id
  );
  const resourceRows = tx.all<{
    readonly statement_ordinal: number;
    readonly selector_role: 'scope' | 'input-disclosure';
    readonly item_ordinal: number;
    readonly resource_kind: 'container' | 'mcp-tool' | 'external-action' | 'action';
    readonly container_owner_kind: 'server' | 'workspace' | 'user' | null;
    readonly container_owner_id: string | null;
    readonly container_kind: string | null;
    readonly container_id: string | null;
    readonly mcp_workspace_id: string | null;
    readonly mcp_server_id: string | null;
    readonly mcp_tool_name: string | null;
    readonly ext_workspace_id: string | null;
    readonly ext_action_origin: 'connector' | 'mcp' | null;
    readonly ext_connection_id: string | null;
    readonly ext_action_id: string | null;
    readonly ext_action_version: string | null;
    readonly act_workspace_id: string | null;
    readonly act_source_kind: 'connector' | 'mcp' | 'app' | null;
    readonly act_source_scope: 'server' | 'workspace' | null;
    readonly act_source_id: string | null;
    readonly act_member_name: string | null;
  }>(
    `SELECT * FROM policy_revision_statement_resources
     WHERE scope_kind = ? AND scope_id = ? AND revision_id = ?
     ORDER BY statement_ordinal ASC, selector_role ASC, item_ordinal ASC`,
    scopeKind,
    scopeId,
    row.revision_id
  );

  // 4. Variant tables
  const bindingByOrd = new Map<number, Record<string, unknown>>();
  for (const b of tx.all<Record<string, unknown>>(
    `SELECT * FROM policy_revision_bindings
     WHERE scope_kind = ? AND scope_id = ? AND revision_id = ?`,
    scopeKind,
    scopeId,
    row.revision_id
  )) {
    bindingByOrd.set(Number(b.statement_ordinal), b);
  }

  const permByOrd = new Map<number, Record<string, unknown>>();
  for (const p of tx.all<Record<string, unknown>>(
    `SELECT * FROM policy_revision_permissions
     WHERE scope_kind = ? AND scope_id = ? AND revision_id = ?`,
    scopeKind,
    scopeId,
    row.revision_id
  )) {
    permByOrd.set(Number(p.statement_ordinal), p);
  }

  const permValRows = tx.all<{
    readonly statement_ordinal: number;
    readonly value_kind: 'repository-path' | 'binary' | 'agent-operation';
    readonly item_ordinal: number;
    readonly value_text: string;
  }>(
    `SELECT * FROM policy_revision_permission_values
     WHERE scope_kind = ? AND scope_id = ? AND revision_id = ?
     ORDER BY statement_ordinal ASC, value_kind ASC, item_ordinal ASC`,
    scopeKind,
    scopeId,
    row.revision_id
  );
  const permValsByKey = new Map<string, { ordinal: number; text: string }[]>();
  for (const v of permValRows) {
    const key = `${v.statement_ordinal}:${v.value_kind}`;
    let arr = permValsByKey.get(key);
    if (!arr) {
      arr = [];
      permValsByKey.set(key, arr);
    }
    arr.push({ ordinal: v.item_ordinal, text: v.value_text });
  }

  const agentByOrd = new Map<number, Record<string, unknown>>();
  for (const a of tx.all<Record<string, unknown>>(
    `SELECT * FROM policy_revision_agent_principals
     WHERE scope_kind = ? AND scope_id = ? AND revision_id = ?`,
    scopeKind,
    scopeId,
    row.revision_id
  )) {
    agentByOrd.set(Number(a.statement_ordinal), a);
  }

  const decodeOwner = (ownerKind: string | null, ownerId: string | null) => {
    if (ownerKind === 'server' && ownerId === null) return { kind: 'server' as const };
    if (ownerKind === 'workspace' && ownerId !== null)
      return { kind: 'workspace' as const, workspaceId: ownerId };
    if (ownerKind === 'user' && ownerId !== null) return { kind: 'user' as const, userId: ownerId };
    throw corruptPolicyError('policy-revision-owner-invalid');
  };

  const buildSelectors = (ordinal: number, role: 'scope' | 'input-disclosure') => {
    const subs = subjectRows.filter(
      (s) => s.statement_ordinal === ordinal && s.selector_role === role
    );
    assertContiguousOrdinals(
      subs.map((s) => s.item_ordinal),
      'policy-revision-subject-ordinals'
    );
    const acts = actionRows.filter(
      (a) => a.statement_ordinal === ordinal && a.selector_role === role
    );
    assertContiguousOrdinals(
      acts.map((a) => a.item_ordinal),
      'policy-revision-action-ordinals'
    );
    const ress = resourceRows.filter(
      (r) => r.statement_ordinal === ordinal && r.selector_role === role
    );
    assertContiguousOrdinals(
      ress.map((r) => r.item_ordinal),
      'policy-revision-resource-ordinals'
    );

    const subjects: z.infer<typeof PolicyPermissionScopeSubjectV1Schema>[] = subs.map((s) => {
      if (s.subject_kind === 'human' && s.principal_id) {
        return { kind: 'human', id: s.principal_id };
      }
      if (s.subject_kind === 'agent' && s.principal_id) {
        return { kind: 'agent', id: s.principal_id };
      }
      if (s.subject_kind === 'group' && s.group_id) {
        return { kind: 'group', id: s.group_id };
      }
      if (
        s.subject_kind === 'process' &&
        s.process_workspace_id &&
        s.process_thread_id &&
        s.process_turn_id
      ) {
        return {
          kind: 'process',
          workspaceId: s.process_workspace_id,
          threadId: s.process_thread_id,
          turnId: s.process_turn_id,
        };
      }
      throw corruptPolicyError('policy-revision-subject-branch');
    });

    const actions = acts.map((a) => a.action_name);

    const resources: z.infer<typeof PolicyResourceV1Schema>[] = ress.map((r) => {
      if (r.resource_kind === 'container' && r.container_kind && r.container_id) {
        return {
          kind: 'container',
          container: {
            owner: decodeOwner(r.container_owner_kind, r.container_owner_id),
            kind: r.container_kind,
            id: r.container_id,
          },
        };
      }
      if (
        r.resource_kind === 'mcp-tool' &&
        r.mcp_workspace_id &&
        r.mcp_server_id &&
        r.mcp_tool_name
      ) {
        return {
          kind: 'mcp-tool',
          workspaceId: r.mcp_workspace_id,
          serverId: r.mcp_server_id,
          toolName: r.mcp_tool_name,
        };
      }
      if (
        r.resource_kind === 'external-action' &&
        r.ext_workspace_id &&
        r.ext_action_origin &&
        r.ext_connection_id &&
        r.ext_action_id &&
        r.ext_action_version
      ) {
        if (r.ext_action_origin === 'connector') {
          return {
            kind: 'external-action',
            workspaceId: r.ext_workspace_id,
            actionOrigin: 'connector',
            connectionId: r.ext_connection_id,
            actionId: r.ext_action_id,
            actionVersion: r.ext_action_version,
          };
        }
        return {
          kind: 'external-action',
          workspaceId: r.ext_workspace_id,
          actionOrigin: 'mcp',
          connectionId: r.ext_connection_id,
          actionId: r.ext_action_id,
          actionVersion: r.ext_action_version,
        };
      }
      if (
        r.resource_kind === 'action' &&
        r.act_workspace_id &&
        r.act_source_kind &&
        r.act_source_id
      ) {
        if (r.act_source_kind === 'app') {
          return {
            kind: 'action',
            workspaceId: r.act_workspace_id,
            sourceKind: 'app',
            sourceId: r.act_source_id,
            memberName: r.act_member_name,
          };
        }
        if (!r.act_source_scope) throw corruptPolicyError('policy-revision-action-resource-scope');
        if (r.act_source_kind === 'mcp') {
          return {
            kind: 'action',
            workspaceId: r.act_workspace_id,
            sourceKind: 'mcp',
            sourceScope: r.act_source_scope,
            sourceId: r.act_source_id,
            memberName: r.act_member_name,
          };
        }
        return {
          kind: 'action',
          workspaceId: r.act_workspace_id,
          sourceKind: 'connector',
          sourceScope: r.act_source_scope,
          sourceId: r.act_source_id,
          memberName: r.act_member_name,
        };
      }
      throw corruptPolicyError('policy-revision-resource-branch');
    });

    return { subjects, actions, resources };
  };

  // Verify no orphaned variant rows exist beyond statement count.
  const validOrds = new Set(stmtRows.map((s) => s.statement_ordinal));
  for (const map of [bindingByOrd, permByOrd, agentByOrd]) {
    for (const ord of map.keys()) {
      if (!validOrds.has(ord)) throw corruptPolicyError('policy-revision-orphan-variant');
    }
  }

  const statements = stmtRows.map((s) => {
    const ord = s.statement_ordinal;
    const hasBinding = bindingByOrd.has(ord);
    const hasPerm = permByOrd.has(ord);
    const hasAgent = agentByOrd.has(ord);
    const branchCount = Number(hasBinding) + Number(hasPerm) + Number(hasAgent);

    const common = {
      id: s.statement_id,
      author: { kind: s.author_kind, id: s.author_id },
      authority:
        s.authority_kind === 'human'
          ? { kind: 'human' as const, userId: s.authority_user_id! }
          : {
              kind: 'delegation' as const,
              statement: {
                id: s.authority_statement_id!,
                digest: s.authority_statement_digest!,
              },
            },
      authoredAt: s.authored_at,
      scope: buildSelectors(ord, 'scope'),
      lifetime: {
        anchor: {
          owner: decodeOwner(s.lifetime_anchor_owner_kind, s.lifetime_anchor_owner_id),
          kind: s.lifetime_anchor_kind,
          id: s.lifetime_anchor_id,
        },
        ...(s.lifetime_not_after !== null ? { notAfter: s.lifetime_not_after } : {}),
        ...(s.lifetime_uses !== null ? { uses: s.lifetime_uses } : {}),
      },
    };

    if (s.kind === 'managed-boundary') {
      if (branchCount !== 0)
        throw corruptPolicyError('policy-revision-managed-boundary-extra-branch');
      const hasInputDisclosure =
        subjectRows.some(
          (r) => r.statement_ordinal === ord && r.selector_role === 'input-disclosure'
        ) ||
        actionRows.some(
          (r) => r.statement_ordinal === ord && r.selector_role === 'input-disclosure'
        ) ||
        resourceRows.some(
          (r) => r.statement_ordinal === ord && r.selector_role === 'input-disclosure'
        );
      if (hasInputDisclosure)
        throw corruptPolicyError('policy-revision-unexpected-input-disclosure');
      return {
        ...common,
        kind: 'managed-boundary' as const,
        state: s.state,
      };
    }

    if (branchCount !== 1) throw corruptPolicyError('policy-revision-variant-branch-count');

    if (s.kind === 'binding' && hasBinding) {
      const b = bindingByOrd.get(ord)!;
      return {
        ...common,
        kind: 'binding' as const,
        state: s.state,
        operation: b.operation,
        stage: b.stage,
        mode: b.mode,
        participant: {
          kind: b.participant_kind,
          id: b.participant_id,
          version: b.participant_version,
        },
        inputDisclosure: buildSelectors(ord, 'input-disclosure'),
        order: b.binding_order,
        timeoutMs: b.timeout_ms,
        failure: b.failure_mode,
        circuit: {
          failures: b.circuit_failures,
          recoveryAfterMs: b.circuit_recovery_after_ms,
        },
      };
    }

    const hasInputDisclosure =
      subjectRows.some(
        (r) => r.statement_ordinal === ord && r.selector_role === 'input-disclosure'
      ) ||
      actionRows.some(
        (r) => r.statement_ordinal === ord && r.selector_role === 'input-disclosure'
      ) ||
      resourceRows.some(
        (r) => r.statement_ordinal === ord && r.selector_role === 'input-disclosure'
      );
    if (hasInputDisclosure) throw corruptPolicyError('policy-revision-unexpected-input-disclosure');

    if (s.kind === 'permission' && hasPerm) {
      const p = permByOrd.get(ord)!;
      let grant: Record<string, unknown>;
      if (p.grant_kind === 'ordinary') {
        grant = { kind: 'ordinary' };
      } else if (p.grant_kind === 'agent-process') {
        grant = { kind: 'agent-process', agentId: p.grant_agent_id };
      } else if (p.grant_kind === 'worker-git-read-maintenance') {
        const repoVals = permValsByKey.get(`${ord}:repository-path`) ?? [];
        const binVals = permValsByKey.get(`${ord}:binary`) ?? [];
        assertContiguousOrdinals(
          repoVals.map((v) => v.ordinal),
          'policy-revision-repo-ordinals'
        );
        assertContiguousOrdinals(
          binVals.map((v) => v.ordinal),
          'policy-revision-binary-ordinals'
        );
        grant = {
          kind: 'worker-git-read-maintenance',
          networkGrantId: p.grant_network_grant_id,
          host: p.grant_host,
          port: p.grant_port,
          protocol: p.grant_protocol,
          repositoryPaths: repoVals.map((v) => v.text),
          binaries: binVals.map((v) => v.text),
          validFrom: p.grant_valid_from,
        };
      } else if (p.grant_kind === 'worker-environment-maintenance') {
        const opVals = permValsByKey.get(`${ord}:agent-operation`) ?? [];
        assertContiguousOrdinals(
          opVals.map((v) => v.ordinal),
          'policy-revision-agent-op-ordinals'
        );
        grant = {
          kind: 'worker-environment-maintenance',
          ...(opVals.length > 0 ? { agentOperations: opVals.map((v) => v.text) } : {}),
        };
      } else if (p.grant_kind === 'repair.model-call') {
        grant = {
          kind: 'repair.model-call',
          scope: p.grant_repair_scope,
          unit: p.grant_repair_unit,
          window: p.grant_repair_window,
          limit: p.grant_repair_limit,
        };
      } else {
        throw corruptPolicyError('policy-revision-grant-kind');
      }
      return {
        ...common,
        kind: 'permission' as const,
        state: s.state,
        effect: p.effect,
        grant,
      };
    }

    if (s.kind === 'agent-principal' && hasAgent) {
      const a = agentByOrd.get(ord)!;
      return {
        ...common,
        kind: 'agent-principal' as const,
        state: s.state,
        agentId: a.agent_id,
        creator: { kind: a.creator_kind, id: a.creator_id },
        responsibleHumanId: a.responsible_human_id,
        responsibility: { kind: a.responsibility_kind, id: a.responsibility_id },
      };
    }

    throw corruptPolicyError('policy-revision-statement-variant-mismatch');
  });

  const rawDocument = {
    schemaVersion: 1 as const,
    ...(groups !== undefined ? { groups } : {}),
    statements,
  };

  let document: PolicyDocumentV1;
  try {
    document = parsePolicyDocumentForScope(scope, rawDocument);
  } catch (error) {
    throw new StorageOperationRefusalError(
      'recovery_required',
      { owner: 'Policy', check: 'policy-revision-document-validation', stage: 'validate' },
      { cause: error }
    );
  }
  const actualDigest = policyDigest(document);
  if (actualDigest !== row.content_digest) {
    throw corruptPolicyError('policy-revision-content-digest-mismatch');
  }

  const isInitial = row.origin === 'shipped-defaults' || row.origin === 'admitted-import';
  const isRestore = row.origin === 'restore-authority-narrowing';
  if (!isInitial && !isRestore && row.origin !== 'publication')
    throw corruptPolicyError('policy-revision-unknown-origin');
  if (row.origin === 'publication' && (!row.decision_id || !row.predecessor_revision_id))
    throw corruptPolicyError('policy-revision-publication-decision');
  return {
    scope,
    revisionId: row.revision_id,
    predecessorRevisionId: row.predecessor_revision_id,
    origin: row.origin,
    contentDigest: row.content_digest,
    documentSchemaVersion: row.document_schema_version,
    requiredFormatVersion: row.required_format_version,
    document,
    initial: isInitial
      ? {
          sourceIdentity: row.source_identity!,
          sourceFormat: row.source_format!,
          sourceDigest: row.source_digest!,
          sourceReason: row.source_reason,
          sourceActor:
            row.source_actor_kind && row.source_actor_id
              ? { kind: row.source_actor_kind, id: row.source_actor_id }
              : null,
          sourceDecisionId: row.source_decision_id,
        }
      : null,
    ...(isRestore ? { restore: readRestoreProvenance(tx, row) } : {}),
    publication:
      row.origin === 'publication'
        ? {
            proposer: { kind: row.proposer_kind!, id: row.proposer_id! },
            rationale: row.rationale!,
            decisionId: row.decision_id!,
            decidingActor: decodeDecidingActor(row),
            requestKey: row.request_key!,
            originalInputHash: row.original_input_hash!,
            targetGenerationDigest: row.target_generation_digest!,
            candidate:
              row.candidate_artifact_id &&
              row.candidate_artifact_version !== null &&
              row.candidate_content_digest
                ? {
                    artifactId: row.candidate_artifact_id,
                    artifactVersion: row.candidate_artifact_version,
                    contentDigest: row.candidate_content_digest,
                  }
                : null,
            approvalRequestId: row.approval_request_id,
            rollbackSourceRevisionId: row.rollback_source_revision_id,
          }
        : null,
    auditEventId: row.audit_event_id,
    publishedAt: row.published_at,
    extensions,
  };
}

/** Reads and fully verifies one Policy revision from normalized tables in `tx`. */
export function readPolicyRevisionInTx(
  tx: StorageReadTx,
  scope: RevisionScope,
  revisionId: string
): StoredRevisionRecord<PolicyDocumentV1> | null {
  const { scopeKind, scopeId } = scopeKey(scope);
  const row = tx.get<PolicyRevisionRow>(
    `SELECT * FROM policy_revisions WHERE scope_kind = ? AND scope_id = ? AND revision_id = ?`,
    scopeKind,
    scopeId,
    revisionId
  );
  if (!row) return null;
  return reconstructRevisionRowInTx(tx, scope, row);
}

/** Reads the initial revision of `scope` (`predecessor_revision_id IS NULL`) if present. */
export function readInitialPolicyRevisionInTx(
  tx: StorageReadTx,
  scope: RevisionScope
): StoredRevisionRecord<PolicyDocumentV1> | null {
  const { scopeKind, scopeId } = scopeKey(scope);
  const row = tx.get<PolicyRevisionRow>(
    `SELECT * FROM policy_revisions
     WHERE scope_kind = ? AND scope_id = ? AND predecessor_revision_id IS NULL`,
    scopeKind,
    scopeId
  );
  if (!row) return null;
  return reconstructRevisionRowInTx(tx, scope, row);
}

/** Lists Policy revisions newest-first with deterministic cursor pagination. */
export function listPolicyRevisionsInTx(
  tx: StorageReadTx,
  scope: RevisionScope,
  page: {
    readonly afterPublishedAt?: string | undefined;
    readonly afterRevisionId?: string | undefined;
    readonly limit: number;
  }
): { readonly items: readonly StoredRevisionRecord<PolicyDocumentV1>[]; readonly more: boolean } {
  const { scopeKind, scopeId } = scopeKey(scope);
  const rows =
    page.afterPublishedAt && page.afterRevisionId
      ? tx.all<PolicyRevisionRow>(
          `SELECT * FROM policy_revisions
           WHERE scope_kind = ? AND scope_id = ?
             AND (published_at < ? OR (published_at = ? AND revision_id < ?))
           ORDER BY published_at DESC, revision_id DESC
           LIMIT ?`,
          scopeKind,
          scopeId,
          page.afterPublishedAt,
          page.afterPublishedAt,
          page.afterRevisionId,
          page.limit + 1
        )
      : tx.all<PolicyRevisionRow>(
          `SELECT * FROM policy_revisions
           WHERE scope_kind = ? AND scope_id = ?
           ORDER BY published_at DESC, revision_id DESC
           LIMIT ?`,
          scopeKind,
          scopeId,
          page.limit + 1
        );
  const more = rows.length > page.limit;
  const slice = more ? rows.slice(0, page.limit) : rows;
  return {
    items: slice.map((row) => reconstructRevisionRowInTx(tx, scope, row)),
    more,
  };
}

/** Looks up one committed publication revision by its scoped `request_key`. */
export function findPolicyRevisionByRequestKeyInTx(
  tx: StorageReadTx,
  scope: RevisionScope,
  requestKey: string
): StoredRevisionRecord<PolicyDocumentV1> | null {
  const { scopeKind, scopeId } = scopeKey(scope);
  const row = tx.get<PolicyRevisionRow>(
    `SELECT * FROM policy_revisions
     WHERE scope_kind = ? AND scope_id = ? AND request_key = ?`,
    scopeKind,
    scopeId,
    requestKey
  );
  if (!row) return null;
  return reconstructRevisionRowInTx(tx, scope, row);
}

function insertRevisionAndMembersInTx(
  tx: StorageWriteTx,
  scope: RevisionScope,
  record: StoredRevisionRecord<PolicyDocumentV1>
): void {
  const { scopeKind, scopeId } = scopeKey(scope);
  const validatedDoc = parsePolicyDocumentForScope(scope, record.document);
  const actualDigest = policyDigest(validatedDoc);
  if (actualDigest !== record.contentDigest) {
    throw corruptPolicyError('policy-revision-write-digest-mismatch');
  }
  const extensionsJson = record.extensions === null ? null : JSON.stringify(record.extensions);
  validatePolicyRevisionExtensions(extensionsJson);

  const hasGroupsField =
    Object.hasOwn(validatedDoc, 'groups') && validatedDoc.groups !== undefined ? 1 : 0;
  const init = record.initial;
  const pub = record.publication;
  const provenance = pub ?? record.restore;
  const decidingActor = provenance?.decidingActor;

  tx.run(
    `INSERT INTO policy_revisions (
       scope_kind, scope_id, revision_id, predecessor_revision_id, origin,
       content_digest, document_schema_version, required_format_version, has_groups_field,
       source_identity, source_format, source_digest, source_reason,
       source_actor_kind, source_actor_id, source_decision_id,
       proposer_kind, proposer_id, rationale, decision_id,
       deciding_actor_kind, deciding_actor_id, deciding_actor_responsible_user_id,
       audit_event_id, published_at, request_key, original_input_hash,
       target_generation_digest, candidate_artifact_id, candidate_artifact_version,
       candidate_content_digest, approval_request_id, rollback_source_revision_id,
       extensions_json
     ) VALUES (
       ?, ?, ?, ?, ?,
       ?, ?, ?, ?,
       ?, ?, ?, ?,
       ?, ?, ?,
       ?, ?, ?, ?,
       ?, ?, ?,
       ?, ?, ?, ?,
       ?, ?, ?,
       ?, ?, ?,
       ?
     )`,
    scopeKind,
    scopeId,
    record.revisionId,
    record.predecessorRevisionId,
    record.origin,
    record.contentDigest,
    record.documentSchemaVersion,
    record.requiredFormatVersion,
    hasGroupsField,
    init?.sourceIdentity ?? null,
    init?.sourceFormat ?? null,
    init?.sourceDigest ?? null,
    init?.sourceReason ?? null,
    init?.sourceActor?.kind ?? null,
    init?.sourceActor?.id ?? null,
    init?.sourceDecisionId ?? null,
    pub?.proposer.kind ?? null,
    pub?.proposer.id ?? null,
    pub?.rationale ?? null,
    pub?.decisionId ?? null,
    decidingActor?.kind ?? null,
    decidingActor?.id ?? null,
    decidingActor && decidingActor.kind !== 'user' ? decidingActor.responsibleUserId : null,
    record.auditEventId,
    record.publishedAt,
    provenance?.requestKey ?? null,
    provenance?.originalInputHash ?? null,
    provenance?.targetGenerationDigest ?? null,
    pub?.candidate?.artifactId ?? null,
    pub?.candidate?.artifactVersion ?? null,
    pub?.candidate?.contentDigest ?? null,
    pub?.approvalRequestId ?? null,
    pub?.rollbackSourceRevisionId ?? null,
    extensionsJson
  );

  // Groups and group members
  for (const [groupOrdinal, group] of (validatedDoc.groups ?? []).entries()) {
    tx.run(
      `INSERT INTO policy_revision_groups (scope_kind, scope_id, revision_id, group_ordinal, group_id)
       VALUES (?, ?, ?, ?, ?)`,
      scopeKind,
      scopeId,
      record.revisionId,
      groupOrdinal,
      group.id
    );
    for (const [memberOrdinal, userId] of group.members.entries()) {
      tx.run(
        `INSERT INTO policy_revision_group_members (
           scope_kind, scope_id, revision_id, group_ordinal, member_ordinal, user_id
         ) VALUES (?, ?, ?, ?, ?, ?)`,
        scopeKind,
        scopeId,
        record.revisionId,
        groupOrdinal,
        memberOrdinal,
        userId
      );
    }
  }

  const encodeOwner = (
    owner:
      | { kind: 'server' }
      | { kind: 'workspace'; workspaceId: string }
      | { kind: 'user'; userId: string }
  ) => {
    if (owner.kind === 'server') return { kind: 'server', id: null };
    if (owner.kind === 'workspace') return { kind: 'workspace', id: owner.workspaceId };
    return { kind: 'user', id: owner.userId };
  };

  const insertSelectors = (
    statementOrdinal: number,
    selectorRole: 'scope' | 'input-disclosure',
    selector: {
      readonly subjects: readonly z.infer<typeof PolicyPermissionScopeSubjectV1Schema>[];
      readonly actions: readonly string[];
      readonly resources: readonly z.infer<typeof PolicyResourceV1Schema>[];
    }
  ) => {
    for (const [itemOrdinal, subject] of selector.subjects.entries()) {
      tx.run(
        `INSERT INTO policy_revision_statement_subjects (
           scope_kind, scope_id, revision_id, statement_ordinal, selector_role, item_ordinal,
           subject_kind, principal_id, group_id,
           process_workspace_id, process_thread_id, process_turn_id
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        scopeKind,
        scopeId,
        record.revisionId,
        statementOrdinal,
        selectorRole,
        itemOrdinal,
        subject.kind,
        subject.kind === 'human' || subject.kind === 'agent' ? subject.id : null,
        subject.kind === 'group' ? subject.id : null,
        subject.kind === 'process' ? subject.workspaceId : null,
        subject.kind === 'process' ? subject.threadId : null,
        subject.kind === 'process' ? subject.turnId : null
      );
    }
    for (const [itemOrdinal, actionName] of selector.actions.entries()) {
      tx.run(
        `INSERT INTO policy_revision_statement_actions (
           scope_kind, scope_id, revision_id, statement_ordinal, selector_role, item_ordinal, action_name
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        scopeKind,
        scopeId,
        record.revisionId,
        statementOrdinal,
        selectorRole,
        itemOrdinal,
        actionName
      );
    }
    for (const [itemOrdinal, resource] of selector.resources.entries()) {
      const containerOwner =
        resource.kind === 'container' ? encodeOwner(resource.container.owner) : null;
      tx.run(
        `INSERT INTO policy_revision_statement_resources (
           scope_kind, scope_id, revision_id, statement_ordinal, selector_role, item_ordinal,
           resource_kind,
           container_owner_kind, container_owner_id, container_kind, container_id,
           mcp_workspace_id, mcp_server_id, mcp_tool_name,
           ext_workspace_id, ext_action_origin, ext_connection_id, ext_action_id, ext_action_version,
           act_workspace_id, act_source_kind, act_source_scope, act_source_id, act_member_name
         ) VALUES (
           ?, ?, ?, ?, ?, ?,
           ?,
           ?, ?, ?, ?,
           ?, ?, ?,
           ?, ?, ?, ?, ?,
           ?, ?, ?, ?, ?
         )`,
        scopeKind,
        scopeId,
        record.revisionId,
        statementOrdinal,
        selectorRole,
        itemOrdinal,
        resource.kind,
        containerOwner?.kind ?? null,
        containerOwner?.id ?? null,
        resource.kind === 'container' ? resource.container.kind : null,
        resource.kind === 'container' ? resource.container.id : null,
        resource.kind === 'mcp-tool' ? resource.workspaceId : null,
        resource.kind === 'mcp-tool' ? resource.serverId : null,
        resource.kind === 'mcp-tool' ? resource.toolName : null,
        resource.kind === 'external-action' ? resource.workspaceId : null,
        resource.kind === 'external-action' ? resource.actionOrigin : null,
        resource.kind === 'external-action' ? resource.connectionId : null,
        resource.kind === 'external-action' ? resource.actionId : null,
        resource.kind === 'external-action' ? resource.actionVersion : null,
        resource.kind === 'action' ? resource.workspaceId : null,
        resource.kind === 'action' ? resource.sourceKind : null,
        resource.kind === 'action' && resource.sourceKind !== 'app' ? resource.sourceScope : null,
        resource.kind === 'action' ? resource.sourceId : null,
        resource.kind === 'action' ? resource.memberName : null
      );
    }
  };

  for (const [statementOrdinal, statement] of validatedDoc.statements.entries()) {
    const anchorOwner = encodeOwner(statement.lifetime.anchor.owner);
    tx.run(
      `INSERT INTO policy_revision_statements (
         scope_kind, scope_id, revision_id, statement_ordinal, statement_id,
         kind, state, author_kind, author_id,
         authority_kind, authority_user_id, authority_statement_id, authority_statement_digest,
         authored_at,
         lifetime_anchor_owner_kind, lifetime_anchor_owner_id,
         lifetime_anchor_kind, lifetime_anchor_id,
         lifetime_not_after, lifetime_uses
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      scopeKind,
      scopeId,
      record.revisionId,
      statementOrdinal,
      statement.id,
      statement.kind,
      statement.state,
      statement.author.kind,
      statement.author.id,
      statement.authority.kind,
      statement.authority.kind === 'human' ? statement.authority.userId : null,
      statement.authority.kind === 'delegation' ? statement.authority.statement.id : null,
      statement.authority.kind === 'delegation' ? statement.authority.statement.digest : null,
      statement.authoredAt,
      anchorOwner.kind,
      anchorOwner.id,
      statement.lifetime.anchor.kind,
      statement.lifetime.anchor.id,
      statement.lifetime.notAfter ?? null,
      statement.lifetime.uses ?? null
    );

    insertSelectors(statementOrdinal, 'scope', statement.scope);

    if (statement.kind === 'binding') {
      insertSelectors(statementOrdinal, 'input-disclosure', statement.inputDisclosure);
      tx.run(
        `INSERT INTO policy_revision_bindings (
           scope_kind, scope_id, revision_id, statement_ordinal,
           operation, stage, mode,
           participant_kind, participant_id, participant_version,
           binding_order, timeout_ms, failure_mode,
           circuit_failures, circuit_recovery_after_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        scopeKind,
        scopeId,
        record.revisionId,
        statementOrdinal,
        statement.operation,
        statement.stage,
        statement.mode,
        statement.participant.kind,
        statement.participant.id,
        statement.participant.version,
        statement.order,
        statement.timeoutMs,
        statement.failure,
        statement.circuit.failures,
        statement.circuit.recoveryAfterMs
      );
    } else if (statement.kind === 'permission') {
      const grant = statement.grant;
      if (scope.kind === 'server') {
        tx.run(
          `INSERT INTO policy_revision_permissions (
             scope_kind, scope_id, revision_id, statement_ordinal,
             effect, grant_kind, grant_agent_id,
             grant_network_grant_id, grant_host, grant_port, grant_protocol, grant_valid_from,
             grant_repair_scope, grant_repair_unit, grant_repair_window, grant_repair_limit
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          scopeKind,
          scopeId,
          record.revisionId,
          statementOrdinal,
          statement.effect,
          grant.kind,
          grant.kind === 'agent-process' ? grant.agentId : null,
          grant.kind === 'worker-git-read-maintenance' ? grant.networkGrantId : null,
          grant.kind === 'worker-git-read-maintenance' ? grant.host : null,
          grant.kind === 'worker-git-read-maintenance' ? grant.port : null,
          grant.kind === 'worker-git-read-maintenance' ? grant.protocol : null,
          grant.kind === 'worker-git-read-maintenance' ? grant.validFrom : null,
          grant.kind === 'repair.model-call' ? grant.scope : null,
          grant.kind === 'repair.model-call' ? grant.unit : null,
          grant.kind === 'repair.model-call' ? grant.window : null,
          grant.kind === 'repair.model-call' ? grant.limit : null
        );
      } else {
        tx.run(
          `INSERT INTO policy_revision_permissions (
             scope_kind, scope_id, revision_id, statement_ordinal,
             effect, grant_kind, grant_agent_id,
             grant_network_grant_id, grant_host, grant_port, grant_protocol, grant_valid_from
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          scopeKind,
          scopeId,
          record.revisionId,
          statementOrdinal,
          statement.effect,
          grant.kind,
          grant.kind === 'agent-process' ? grant.agentId : null,
          grant.kind === 'worker-git-read-maintenance' ? grant.networkGrantId : null,
          grant.kind === 'worker-git-read-maintenance' ? grant.host : null,
          grant.kind === 'worker-git-read-maintenance' ? grant.port : null,
          grant.kind === 'worker-git-read-maintenance' ? grant.protocol : null,
          grant.kind === 'worker-git-read-maintenance' ? grant.validFrom : null
        );
      }
      if (grant.kind === 'worker-git-read-maintenance') {
        for (const [itemOrdinal, valueText] of grant.repositoryPaths.entries()) {
          tx.run(
            `INSERT INTO policy_revision_permission_values (
               scope_kind, scope_id, revision_id, statement_ordinal, value_kind, item_ordinal, value_text
             ) VALUES (?, ?, ?, ?, 'repository-path', ?, ?)`,
            scopeKind,
            scopeId,
            record.revisionId,
            statementOrdinal,
            itemOrdinal,
            valueText
          );
        }
        for (const [itemOrdinal, valueText] of grant.binaries.entries()) {
          tx.run(
            `INSERT INTO policy_revision_permission_values (
               scope_kind, scope_id, revision_id, statement_ordinal, value_kind, item_ordinal, value_text
             ) VALUES (?, ?, ?, ?, 'binary', ?, ?)`,
            scopeKind,
            scopeId,
            record.revisionId,
            statementOrdinal,
            itemOrdinal,
            valueText
          );
        }
      } else if (grant.kind === 'worker-environment-maintenance' && grant.agentOperations) {
        for (const [itemOrdinal, valueText] of grant.agentOperations.entries()) {
          tx.run(
            `INSERT INTO policy_revision_permission_values (
               scope_kind, scope_id, revision_id, statement_ordinal, value_kind, item_ordinal, value_text
             ) VALUES (?, ?, ?, ?, 'agent-operation', ?, ?)`,
            scopeKind,
            scopeId,
            record.revisionId,
            statementOrdinal,
            itemOrdinal,
            valueText
          );
        }
      }
    } else if (statement.kind === 'agent-principal') {
      tx.run(
        `INSERT INTO policy_revision_agent_principals (
           scope_kind, scope_id, revision_id, statement_ordinal,
           agent_id, creator_kind, creator_id,
           responsible_human_id, responsibility_kind, responsibility_id
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        scopeKind,
        scopeId,
        record.revisionId,
        statementOrdinal,
        statement.agentId,
        statement.creator.kind,
        statement.creator.id,
        statement.responsibleHumanId,
        statement.responsibility.kind,
        statement.responsibility.id
      );
    }
  }
}

/** Loss is determined by the restore owners. A Workspace alone means its entire call history was lost. */
export interface PolicyRestoreLoss {
  readonly finite: readonly z.infer<typeof PolicyOwnerV1Schema>[];
  readonly writes: readonly {
    readonly workspaceId: string;
    readonly actionOrigin?: 'connector' | 'mcp';
    readonly connectionId?: string;
    readonly actionId?: string;
    readonly actionVersion?: string;
  }[];
}

type RestoreStatement = { readonly id: string; readonly digest: string };
export interface PolicyRestorePlan {
  readonly removed: readonly RestoreStatement[];
  readonly blocked: readonly RestoreStatement[];
}

/** Shared by preview and activation. A gate can restrict a call even if it has a use limit. */
export function planPolicyRestoreNarrowing(
  document: PolicyDocumentV1,
  loss: PolicyRestoreLoss,
  workspaceId: string | null
): PolicyRestorePlan {
  const removed: RestoreStatement[] = [];
  const blocked: RestoreStatement[] = [];
  const finite = loss.finite.map((owner) => PolicyOwnerV1Schema.parse(owner));
  const writes = loss.writes.map((binding) =>
    Object.keys(binding).length === 1
      ? z.strictObject({ workspaceId: WorkspaceIdSchema }).parse(binding)
      : PolicyExternalActionResourceV1Schema.parse({ kind: 'external-action', ...binding })
  );
  const exceptions = new Set<string>();
  for (const entries of compiledPolicyDocument(document).externalActionWriteExceptions.values()) {
    for (const { statement } of entries) {
      const resource = statement.scope.resources[0];
      if (
        resource?.kind === 'external-action' &&
        writes.some((binding) =>
          'kind' in binding
            ? isDeepStrictEqual(resource, binding)
            : resource.workspaceId === binding.workspaceId
        )
      )
        exceptions.add(statement.id);
    }
  }
  for (const statement of document.statements) {
    if (
      statement.kind !== 'permission' ||
      statement.state !== 'active' ||
      statement.effect !== 'allow'
    )
      continue;
    const owners = [
      statement.lifetime.anchor.owner,
      ...statement.scope.resources.map((resource) =>
        resource.kind === 'container'
          ? resource.container.owner
          : { kind: 'workspace' as const, workspaceId: resource.workspaceId }
      ),
    ];
    const affected =
      statement.lifetime.uses !== undefined &&
      owners.some((owner) => finite.some((lost) => isDeepStrictEqual(owner, lost)));
    if (!affected && !exceptions.has(statement.id)) continue;
    const isolated =
      workspaceId === null ||
      owners.every((owner) => owner.kind === 'workspace' && owner.workspaceId === workspaceId);
    (isolated ? removed : blocked).push({
      id: statement.id,
      digest: effectivePolicyStatementDigest(statement, document),
    });
  }
  return { removed, blocked };
}

type RestoreProvenance = NonNullable<StoredRevisionRecord<PolicyDocumentV1>['restore']>;
const restoreOrigin = 'restore-authority-narrowing';
const restoreAction = 'policy.restore-authority-narrowing';

function restoreRevisionId(
  predecessor: string,
  contentDigest: string,
  provenance: RestoreProvenance,
  audit: ReturnType<typeof readAuditEventRowV1>
) {
  return policyDigest([
    'openkit.policy-revision.restore-authority-narrowing.v1',
    'server',
    predecessor,
    contentDigest,
    provenance,
    audit.id,
    audit.resource,
    audit.resourceRevision,
    audit.requestId,
    audit.permissionDecisionId,
    audit.occurredAt,
  ]);
}

/** A decision for the restore is not a decision for this automatic revision. Follow the original Audit pair. */
function checkRestoreDecision(
  tx: StorageReadTx,
  event: ReturnType<typeof readAuditEventRowV1>
): void {
  if (event.permissionDecisionId === null) return;
  const decision = readPermissionDecisionRowV1(
    tx.get('SELECT * FROM permission_decisions WHERE decision_id = ?', event.permissionDecisionId)
  );
  const original = readAuditEventRowV1(
    tx.get('SELECT * FROM audit_events WHERE audit_event_id = ?', decision.auditEventId)
  );
  const action = event.requestId === null ? 'backup.restore' : 'workspace.backup-restore';
  if (
    decision.ownerScope !== 'server' ||
    decision.workspaceId !== null ||
    decision.result !== 'allow' ||
    original.workspaceId !== null ||
    original.permissionDecisionId !== decision.decisionId ||
    original.action !== action ||
    original.outcome !== 'succeeded' ||
    original.requestId !== event.requestId ||
    original.resource !== event.resource ||
    !isDeepStrictEqual(original.actor, event.subject ?? event.actor)
  )
    throw corruptPolicyError('policy-revision-restore-decision');
}

function readRestoreProvenance(tx: StorageReadTx, row: PolicyRevisionRow): RestoreProvenance {
  const actor = decodeDecidingActor(row);
  if (
    row.scope_kind !== 'server' ||
    !row.predecessor_revision_id ||
    row.decision_id !== null ||
    row.proposer_kind !== null ||
    row.proposer_id !== null ||
    row.rationale !== null ||
    row.source_identity !== null ||
    row.source_format !== null ||
    row.source_digest !== null ||
    row.source_reason !== null ||
    row.source_actor_kind !== null ||
    row.source_actor_id !== null ||
    row.source_decision_id !== null ||
    row.candidate_artifact_id !== null ||
    row.candidate_artifact_version !== null ||
    row.candidate_content_digest !== null ||
    row.approval_request_id !== null ||
    row.rollback_source_revision_id !== null ||
    actor.kind !== 'system' ||
    actor.id !== 'openkit-restore' ||
    !row.request_key ||
    !row.original_input_hash ||
    !row.target_generation_digest
  )
    throw corruptPolicyError('policy-revision-restore-provenance');
  const provenance: RestoreProvenance = {
    decidingActor: {
      kind: 'system',
      id: 'openkit-restore',
      responsibleUserId: actor.responsibleUserId,
    },
    requestKey: row.request_key,
    originalInputHash: row.original_input_hash,
    targetGenerationDigest: row.target_generation_digest,
  };
  try {
    const audit = readAuditEventRowV1(
      tx.get('SELECT * FROM audit_events WHERE audit_event_id = ?', row.audit_event_id)
    );
    const subject =
      actor.responsibleUserId === null ? null : { kind: 'user', id: actor.responsibleUserId };
    if (
      audit.category !== 'system' ||
      audit.action !== restoreAction ||
      audit.outcome !== 'succeeded' ||
      audit.workspaceId !== null ||
      audit.occurredAt !== row.published_at ||
      !isDeepStrictEqual(audit.actor, actor) ||
      !isDeepStrictEqual(audit.subject, subject) ||
      provenance.requestKey !== restoreRequestKey(audit) ||
      restoreRevisionId(row.predecessor_revision_id, row.content_digest, provenance, audit) !==
        row.revision_id
    )
      throw corruptPolicyError('policy-revision-restore-link');
    checkRestoreDecision(tx, audit);
  } catch (error) {
    throw new StorageOperationRefusalError(
      'recovery_required',
      { owner: 'Policy', check: 'policy-revision-restore-audit', stage: 'validate' },
      { cause: error }
    );
  }
  return provenance;
}

export function workspacePolicyRestoreRequestKey(
  workspaceId: string,
  requestedBy: string,
  requestId: string
): string {
  return `policy.restore:workspace:${workspaceId}:${requestedBy}:${requestId}`;
}

function restoreRequestKey(event: ReturnType<typeof readAuditEventRowV1>): string {
  if (
    event.subject?.kind === 'user' &&
    event.requestId &&
    event.resourceRevision &&
    event.resource?.startsWith('workspace:')
  )
    return workspacePolicyRestoreRequestKey(
      event.resource.slice('workspace:'.length),
      event.subject.id,
      event.requestId
    );
  if (
    event.subject === null &&
    event.requestId === null &&
    event.resourceRevision === null &&
    event.resource?.startsWith('backup:')
  )
    return `policy.restore:${event.resource}`;
  throw corruptPolicyError('policy-revision-restore-request');
}

interface WorkspacePolicyRestore {
  readonly kind: 'workspace';
  readonly workspaceId: string;
  readonly generation: number;
  readonly requestedBy: string;
  readonly requestId: string;
}

interface PolicyRestoreInput {
  readonly expectedHeadRevisionId: string;
  readonly loss: PolicyRestoreLoss;
  readonly plan: PolicyRestorePlan;
  readonly restore: WorkspacePolicyRestore | { readonly kind: 'server'; readonly backupId: string };
  readonly decisionId?: string | null;
}

export function policyRestoreInputHash(input: PolicyRestoreInput): string {
  return policyDigest([
    restoreOrigin,
    input.restore,
    input.expectedHeadRevisionId,
    input.loss,
    input.plan,
    input.decisionId ?? null,
  ]);
}

/** Verify the completed attempt, not today's head or a new evaluation of the loss. */
export function verifyPolicyRestoreProofInTx(
  tx: StorageReadTx,
  input: {
    readonly restore: WorkspacePolicyRestore;
    readonly expectedHeadRevisionId: string;
    readonly successorRevisionId: string | null;
    readonly originalInputHash: string | null;
  }
): void {
  const scope = { kind: 'server' } as const;
  const { workspaceId, requestedBy, requestId, generation } = input.restore;
  const key = workspacePolicyRestoreRequestKey(workspaceId, requestedBy, requestId);
  if (!readPolicyRevisionInTx(tx, scope, input.expectedHeadRevisionId))
    throw corruptPolicyError('policy-restore-predecessor-missing');
  // The revision reader verifies the immutable content, restore provenance and linked system Audit.
  const revision = findPolicyRevisionByRequestKeyInTx(tx, scope, key);
  const audits = tx.all(
    'SELECT * FROM audit_events WHERE request_id = ? AND action = ? AND resource = ?',
    requestId,
    restoreAction,
    `workspace:${workspaceId}`
  );
  let auditId: string | null = null;
  for (const row of audits) {
    let event: ReturnType<typeof readAuditEventRowV1>;
    try {
      event = readAuditEventRowV1(row);
    } catch (error) {
      throw corruptPolicyError('policy-restore-audit-unreadable', error);
    }
    if (event.subject?.kind !== 'user') throw corruptPolicyError('policy-restore-audit-subject');
    if (event.subject.id !== requestedBy) continue;
    if (auditId !== null || event.resourceRevision !== generation)
      throw corruptPolicyError('policy-restore-audit-attempt');
    auditId = event.id;
  }
  if (input.successorRevisionId === null) {
    if (revision || auditId !== null || input.originalInputHash !== null)
      throw corruptPolicyError('policy-restore-unexpected-narrowing');
    return;
  }
  if (
    !revision?.restore ||
    revision.revisionId !== input.successorRevisionId ||
    revision.predecessorRevisionId !== input.expectedHeadRevisionId ||
    revision.auditEventId !== auditId ||
    revision.restore.originalInputHash !== input.originalInputHash
  )
    throw corruptPolicyError('policy-restore-successor-mismatch');
}

/** Only the ordered restore owner supplies loss facts. There is no replacement document input. */
export function narrowPolicyOnRestoreInTx(
  tx: StorageWriteTx,
  input: PolicyRestoreInput & { readonly now: string }
): string | null {
  const scope = { kind: 'server' } as const;
  const { restore, expectedHeadRevisionId, loss, plan } = input;
  const workspaceId =
    restore.kind === 'workspace' ? WorkspaceIdSchema.parse(restore.workspaceId) : null;
  const requestedBy = restore.kind === 'workspace' ? UserIdSchema.parse(restore.requestedBy) : null;
  const decidingActor = {
    kind: 'system',
    id: 'openkit-restore',
    responsibleUserId: requestedBy,
  } as const;
  const event = prepareAuditEvent({
    actor: decidingActor,
    subject: requestedBy ? { kind: 'user', id: requestedBy } : null,
    category: 'system',
    action: restoreAction,
    outcome: 'succeeded',
    now: new Date(input.now),
    resource:
      restore.kind === 'workspace'
        ? `workspace:${workspaceId}`
        : `backup:${z.string().min(1).parse(restore.backupId)}`,
    resourceRevision: restore.kind === 'workspace' ? restore.generation : null,
    requestId: restore.kind === 'workspace' ? RequestIdSchema.parse(restore.requestId) : null,
    permissionDecisionId: input.decisionId ?? null,
    summary: 'Restore removed Server Policy allowances with unproved continuity.',
  });
  const requestKey = restoreRequestKey(event);
  const originalInputHash = policyRestoreInputHash(input);
  const prior = findPolicyRevisionByRequestKeyInTx(tx, scope, requestKey);
  if (prior) {
    if (!prior.restore) throw corruptPolicyError('policy-revision-restore-prior');
    if (prior.restore.originalInputHash !== originalInputHash)
      throw new StorageOperationRefusalError('idempotency_key_conflict', {
        owner: 'Policy',
        check: 'policy-revision-restore-input',
        stage: 'replay',
      });
    return prior.revisionId;
  }
  const headId = readPolicyHeadIdInTx(tx, scope);
  if (!headId || headId !== expectedHeadRevisionId)
    throw new StorageOperationRefusalError('conflict', {
      owner: 'Policy',
      check: 'policy-revision-restore-head',
      stage: 'apply',
    });
  const base = readPolicyRevisionInTx(tx, scope, headId);
  if (!base) throw corruptPolicyError('policy-revision-restore-predecessor');
  const current = planPolicyRestoreNarrowing(base.document, loss, workspaceId);
  if (current.blocked.length || !isDeepStrictEqual(current, plan))
    throw corruptPolicyError('policy-revision-restore-affected-set');
  if (!current.removed.length) return null;
  const generation = readRevisionGenerationContextInTx(tx, workspaceId ? [workspaceId] : []);
  if (restore.kind === 'workspace') {
    if (generation.workspaces[0]?.activeDbGeneration !== restore.generation)
      throw corruptPolicyError('policy-revision-restore-generation');
  } else if (
    !tx.get(
      "SELECT 1 FROM audit_events WHERE audit_event_id = ? AND action = 'backup.restore' AND resource = ?",
      generation.installationAuditId,
      event.resource
    )
  ) {
    throw corruptPolicyError('policy-revision-restore-installation');
  }
  const removed = new Set(current.removed.map((ref) => ref.id));
  const document = {
    ...base.document,
    statements: base.document.statements.filter((statement) => !removed.has(statement.id)),
  };
  const contentDigest = policyDigest(document);
  const provenance = {
    decidingActor,
    requestKey,
    originalInputHash,
    targetGenerationDigest: generation.generationDigest,
  };
  const revisionId = restoreRevisionId(headId, contentDigest, provenance, event);
  appendAuditEvent(tx, event);
  advancePolicyHeadInTx(tx, scope, headId, {
    scope,
    revisionId,
    predecessorRevisionId: headId,
    origin: restoreOrigin,
    contentDigest,
    documentSchemaVersion: 1,
    requiredFormatVersion: 1,
    document,
    initial: null,
    publication: null,
    restore: provenance,
    auditEventId: event.id,
    publishedAt: event.occurredAt,
    extensions: base.extensions,
  });
  if (!readPolicyRevisionInTx(tx, scope, revisionId)?.restore)
    throw corruptPolicyError('policy-revision-restore-readback');
  return revisionId;
}

/** Inserts an initial revision and creates its `policy_heads` pointer in one transaction. */
export function writeInitialPolicyRevisionInTx(
  tx: StorageWriteTx,
  scope: RevisionScope,
  record: StoredRevisionRecord<PolicyDocumentV1>
): void {
  if (
    record.restore ||
    (record.origin !== 'shipped-defaults' && record.origin !== 'admitted-import')
  )
    throw corruptPolicyError('policy-revision-initial-origin');
  const { scopeKind, scopeId } = scopeKey(scope);
  insertRevisionAndMembersInTx(tx, scope, record);
  tx.run(
    `INSERT INTO policy_heads (scope_kind, scope_id, revision_id) VALUES (?, ?, ?)`,
    scopeKind,
    scopeId,
    record.revisionId
  );
}

/** Inserts a published revision and conditionally advances `policy_heads` from `expectedHeadRevisionId`. */
export function writePublishedPolicyRevisionInTx(
  tx: StorageWriteTx,
  scope: RevisionScope,
  expectedHeadRevisionId: string,
  record: StoredRevisionRecord<PolicyDocumentV1>
): void {
  if (record.origin !== 'publication' || !record.publication?.decisionId || record.restore)
    throw corruptPolicyError('policy-revision-publication-origin');
  advancePolicyHeadInTx(tx, scope, expectedHeadRevisionId, record);
}

function advancePolicyHeadInTx(
  tx: StorageWriteTx,
  scope: RevisionScope,
  expectedHeadRevisionId: string,
  record: StoredRevisionRecord<PolicyDocumentV1>
): void {
  const { scopeKind, scopeId } = scopeKey(scope);
  insertRevisionAndMembersInTx(tx, scope, record);
  const updated = tx.run(
    `UPDATE policy_heads
     SET revision_id = ?
     WHERE scope_kind = ? AND scope_id = ? AND revision_id = ?`,
    record.revisionId,
    scopeKind,
    scopeId,
    expectedHeadRevisionId
  );
  if (updated.changes !== 1) {
    throw new StorageOperationRefusalError('conflict', {
      owner: 'Policy',
      check: 'policy-head-cas-lost',
      stage: 'apply',
    });
  }
}
