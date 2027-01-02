import type { PolicyDecision } from '@openkit/policy-kernel';
import {
  type AuditEvent,
  allocateEntityId,
  type PolicyDecisionV1,
  type PolicyEvaluatedRulesV1,
  type PolicyInvocationV1,
} from '@openkit/protocol';
import { policyDigest, sha256CanonicalJson } from '@openkit/protocol/digest';
import type { z } from 'zod';
import type { BootPolicyKernel } from '../bootstrap/policy.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import type { StorageReadTx } from '../storage/core-write-operation-table.js';
import type { CoreDb, UserDb, UserScope, WorkspaceDb } from '../storage/db.js';
import type { PermissionDecisionResult } from '../storage/schema/index.js';
import type { StorageCaller } from '../storage/storage-caller.js';
import { coreTarget, userTarget, workspaceTarget } from '../storage/workspace-target.js';
import type { AuthorityDataRoot } from './operation-authorizer.js';
import {
  type ConfigApplyFinishInput,
  type ConfigApplyScopeSchema,
  type ConfigApplySenderSchema,
  listServerPermissionDecisionsOffMain,
  listWorkspacePermissionDecisionsOffMain,
  PERMISSION_DECISION_COLUMNS,
  type PermissionDecisionPage,
  type PermissionDecisionRow,
  type PreparedControlPermissionDecision,
  policyStorageOperations,
  readPolicyStatementUseCountOffMain,
  readServerPermissionDecisionsPageOffMain,
  readWorkspacePermissionDecisionOffMain,
  readWorkspacePermissionDecisionsPageOffMain,
  recordBootPolicySelfCheckDecisionsInTx,
  recordBootPolicySelfCheckOffMain,
  recordPermissionDecisionOffMain,
  recordProductPermissionDecisionInTx,
  type StoredPermissionDecisionRecord,
} from './policy-storage.js';
import { readPermissionDecisionRowV1 } from './retained-records-v1.js';

export {
  admitPolicyWriteOffMain,
  computePolicyReviewedGenerationInTx,
  evaluatePolicyHistoryGuardInTx,
  type PolicyDecisionBinding,
  type PolicyHistoryGuard,
  PolicyHistoryGuardSchema,
  PolicyPublicationRefusalError,
  type PolicyWorkspaceRequirement,
  PreparedControlPermissionDecisionSchema,
  policyWritesInTx,
  readPolicyReviewedGenerationOffMain,
  type StoragePolicyActor,
  StoragePolicyActorSchema,
  toRuntimeActor,
  toStoragePolicyActor,
} from './policy-storage.js';

export {
  listServerPermissionDecisionsOffMain,
  listWorkspacePermissionDecisionsOffMain,
  type PermissionDecisionPage,
  type PreparedControlPermissionDecision,
  readPolicyStatementUseCountOffMain,
  readServerPermissionDecisionsPageOffMain,
  readWorkspacePermissionDecisionOffMain,
  readWorkspacePermissionDecisionsPageOffMain,
  recordBootPolicySelfCheckDecisionsInTx,
  recordPermissionDecisionOffMain,
  recordProductPermissionDecisionInTx,
  type StoredPermissionDecisionRecord,
};

/** Supported storage owner scopes for the first permission decision recorder. */
export type PermissionDecisionOwnerScope = 'server' | 'workspace' | 'user';

/** Input for recording one already-mapped product permission decision. */
export interface RecordProductPermissionDecisionInput<User extends UserScope = UserDb> {
  /** Server-scope database handle or dataRoot when recording a server-owned decision. */
  coreDb?: AuthorityDataRoot;
  /** Workspace-scope database handle or scope coordinates when recording a workspace-owned decision. */
  workspaceDb?: Pick<WorkspaceDb, 'scope' | 'dataRoot' | 'workspaceId'>;
  /** User database for an actual User-owned decision. */
  userDb?: User;
  /** Stable decision id. */
  decisionId: string;
  /** Owner scope for this decision. */
  ownerScope: PermissionDecisionOwnerScope;
  /** Workspace id when this decision is workspace-scoped. */
  workspaceId?: string | null;
  /** Policy engine and version label. */
  policyEngineVersion: string;
  /** Stable policy snapshot id. */
  policySnapshotId: string;
  /** Redacted subject summary. */
  subjectSummary: unknown;
  /** Product action or operation. */
  action: string;
  /** Redacted resource summary. */
  resourceSummary: unknown;
  /** Redacted context summary. */
  contextSummary: unknown;
  /** Product-level permission decision result. */
  result: PermissionDecisionResult;
  /** Machine-readable reason code. */
  reasonCode: string;
  /** Enforcement point that produced this row. */
  enforcementPoint: string;
  /** Exact mediated evaluation, absent on specialized records. */
  mediation?: PolicyDecisionV1;
  /** Bounded authored Policy statements evaluated for this decision. */
  evaluatedRules?: PolicyEvaluatedRulesV1;
  /** Gate participant evidence published on this decision's existing linked Audit. */
  policyInvocation?: PolicyInvocationV1;
  /** Ephemeral limits consumed by this final allowing Workspace decision. */
  uses?: readonly { statement: PolicyDecisionV1['consumedStatements'][number]; limit: number }[];
  /** Approval kind required when applicable. */
  requiredApprovalKind?: string | null;
  /** Linked approval id when present. */
  approvalId?: string | null;
  /** Linked audit event id when present. */
  auditEventId?: string | null;
  /** Actor stored on an automatically linked audit event when available. */
  auditActor?: AuditEvent['actor'];
  /** Delegation chain stored on an automatically linked audit event when available. */
  auditDelegatedBy?: AuditEvent['delegatedBy'];
  /** Creation time. */
  now?: Date;
}

/** Input for recording one LLM gateway policy decision. */
export interface RecordGatewayPolicyDecisionInput {
  /** Server-scope data root handle. */
  coreDb: Pick<CoreDb, 'dataRoot'>;
  /** Actual native-assigned call, when Gateway admission opened one. */
  capabilityCallId?: string;
  /** Gateway action evaluated. */
  action: 'llm.gateway.chat_completions' | 'llm.gateway.responses';
  /** Provider selected for routing, when known. */
  providerId?: string | null;
  /** Product-level permission decision result. */
  result: 'allow' | 'deny';
  /** Machine-readable reason code. */
  reasonCode: 'gateway_allowed' | 'gateway_disabled' | 'gateway_provider_not_allowed';
  /** OpenAI-compatible route being handled. */
  route: '/v1/chat/completions' | '/v1/responses';
  /** Creation time. */
  now?: Date;
}

/** Input for recording boot policy self-check decisions. */
export interface RecordBootPolicySelfCheckDecisionsInput {
  /** Server-scope database handle. */
  coreDb: Pick<CoreDb, 'dataRoot'>;
  /** Boot id that owns these decisions. */
  bootId: string;
  /** Loaded policy kernel. */
  kernel: BootPolicyKernel;
  /** Creation time. */
  now?: Date;
}

/** Publishes the immutable decision and linked Audit through the shared off-Main Policy path. */
export async function recordProductPermissionDecision(
  input: RecordProductPermissionDecisionInput<UserScope>
): Promise<void> {
  if (input.ownerScope === 'server') {
    if (!input.coreDb) throw new Error('Server-scoped permission decisions require coreDb.');
    await recordPermissionDecisionOffMain(
      input.coreDb.dataRoot,
      coreTarget(input.coreDb.dataRoot),
      {
        ownerScope: 'server',
        workspaceId: input.workspaceId ?? null,
        decision: prepareControlPermissionDecision(input),
      }
    );
    return;
  }
  if (input.ownerScope === 'user') {
    if (
      input.userDb?.scope !== 'user' ||
      input.workspaceDb ||
      input.coreDb ||
      input.workspaceId != null
    )
      throw new Error('User-scoped permission decisions require their exact User database.');
    await recordPermissionDecisionOffMain(
      input.userDb.dataRoot,
      userTarget(input.userDb.dataRoot, input.userDb.userId),
      {
        ownerScope: 'user',
        workspaceId: null,
        decision: prepareControlPermissionDecision(input),
      }
    );
    return;
  }
  if (!input.workspaceDb)
    throw new Error('Workspace-scoped permission decisions require workspaceDb.');
  if (input.workspaceId !== input.workspaceDb.workspaceId)
    throw new Error('Permission decision database owner mismatch.');
  const target = await workspaceTarget(input.workspaceDb.dataRoot, input.workspaceDb.workspaceId, {
    access: 'write',
  });
  await recordPermissionDecisionOffMain(input.workspaceDb.dataRoot, target, {
    ownerScope: 'workspace',
    workspaceId: input.workspaceDb.workspaceId,
    decision: prepareControlPermissionDecision(input),
  });
}

/** Projects only the Kernel facts retained by the original permission recorder. */
function projectKernelDecision(decision: PolicyDecision) {
  return {
    result: decision.effect,
    reasonCode: decision.reasons[0]?.code ?? 'unknown',
    kernelTrace: {
      matchedAssociations: [...decision.trace.matchedAssociations],
      matchedProhibitions: [...decision.trace.matchedProhibitions],
    },
  };
}

/** Normalizes descriptive JSON once; the existing native envelope validates the prepared decision. */
export function prepareControlPermissionDecision(
  input: RecordProductPermissionDecisionInput<UserScope>
): PreparedControlPermissionDecision {
  const {
    workspaceDb: _db,
    coreDb: _core,
    userDb: _user,
    workspaceId: _workspace,
    ownerScope: _scope,
    now,
    uses,
    subjectSummary,
    resourceSummary,
    contextSummary,
    ...decision
  } = input;
  // Original SQL JSON semantics omit undefined descriptive fields; authority facts are not JSON-cloned.
  const summaries = JSON.parse(JSON.stringify({ subjectSummary, resourceSummary, contextSummary }));
  return {
    ...decision,
    ...summaries,
    ...(uses === undefined ? {} : { uses: [...uses] }),
    now: (now ?? new Date()).toISOString(),
  };
}

/**
 * Records one LLM gateway policy decision.
 *
 * @param input Gateway policy decision input.
 */
export function recordGatewayPolicyDecision(
  input: RecordGatewayPolicyDecisionInput
): Promise<void> {
  return recordProductPermissionDecision({
    coreDb: input.coreDb,
    decisionId: allocateEntityId('pd'),
    ownerScope: 'server',
    policyEngineVersion: 'nanocore-gateway-policy:v1',
    policySnapshotId: 'runtime_config_gateway_policy',
    subjectSummary: { kind: 'gateway-client', id: 'openai-compatible' },
    action: input.action,
    resourceSummary: { kind: 'llm-provider', providerId: input.providerId ?? null },
    contextSummary: {
      route: input.route,
      ...(input.capabilityCallId === undefined ? {} : { capabilityCallId: input.capabilityCallId }),
    },
    result: input.result,
    reasonCode: input.reasonCode,
    enforcementPoint: 'llm.gateway.policy',
    evaluatedRules: { schemaVersion: 1, entries: [], truncated: false },
    ...(input.now ? { now: input.now } : {}),
  });
}

/** The boot owner alone fixes the two baseline actions and targets. */
const BOOT_POLICY_REQUESTS = [
  { operation: 'api.call', target: 'object:nanocore', resourceKind: 'core-api' },
  {
    operation: 'vault.use',
    target: 'object:baseline-vault-secret',
    resourceKind: 'vault-reference',
  },
] as const;

/** Publishes the finite Kernel projections as one off-Main boot decision/Audit tuple. */
export function recordBootPolicySelfCheckDecisions(
  input: RecordBootPolicySelfCheckDecisionsInput
): Promise<void> {
  const policySnapshotId = policyDigest(input.kernel.policy);
  const decisions = BOOT_POLICY_REQUESTS.map(({ operation, target }) =>
    projectKernelDecision(input.kernel.evaluate({ process: 'process:nanocore', operation, target }))
  );
  return recordBootPolicySelfCheckOffMain(input.coreDb.dataRoot, {
    bootId: input.bootId,
    policySnapshotId,
    decisions: [decisions[0]!, decisions[1]!],
    ...(input.now ? { now: input.now.toISOString() } : {}),
  });
}

/** The result of one decision about this Workspace, or null when no such decision is stored. */
export function readPermissionDecisionResultInTx(
  tx: StorageReadTx,
  workspaceId: string,
  decisionId: string
): PermissionDecisionResult | null {
  const row = tx.get<PermissionDecisionRow>(
    `SELECT ${PERMISSION_DECISION_COLUMNS} FROM permission_decisions
     WHERE decision_id = ? AND owner_scope = 'workspace' AND workspace_id = ?`,
    decisionId,
    workspaceId
  );
  return row ? readPermissionDecisionRowV1(row).result : null;
}

/**
 * Checks for an existing completed or interrupted configuration-apply command through the shared
 * `findReplay` path on `policy.config-apply.finish`, distinguishing replay, conflict, interrupted
 * start, and absent requests without duplicating receipt classification.
 */
export async function findConfigApplyReplayOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly sender: z.output<typeof ConfigApplySenderSchema>;
    readonly requestId: string;
    readonly scope: z.output<typeof ConfigApplyScopeSchema>;
    readonly semanticInput: Record<string, unknown>;
    readonly outcomeArtifactId: string;
    readonly action: 'policy.write' | 'administration.configuration.apply';
    readonly resource: string;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<{ readonly outcomeArtifactId: string } | null> {
  const replay = await getCoreStorageClient(dataRoot).findReplay(
    coreTarget(dataRoot),
    policyStorageOperations.ops.configApplyFinish,
    {
      caller: input.caller,
      sender: input.sender,
      startAuditEventId: null,
      requestId: input.requestId,
      scope: input.scope,
      semanticInput: input.semanticInput,
      outcomeArtifactId: input.outcomeArtifactId,
      action: input.action,
      resource: input.resource,
    },
    { signal: input.signal }
  );
  return replay?.value ?? null;
}

/** Records the start fence audit for a configuration apply before mutating authored files. */
export async function recordConfigApplyStartOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly sender: z.output<typeof ConfigApplySenderSchema>;
    readonly requestId: string;
    readonly scope: z.output<typeof ConfigApplyScopeSchema>;
    readonly semanticInput: Record<string, unknown>;
    readonly resource: string;
    readonly summary: string;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<{ readonly startAuditEventId: string }> {
  const startAuditEventId = allocateEntityId('aud');
  const { value } = await getCoreStorageClient(dataRoot).write(
    coreTarget(dataRoot),
    policyStorageOperations.ops.configApplyStart,
    {
      caller: input.caller,
      sender: input.sender,
      startAuditEventId,
      requestId: input.requestId,
      scope: input.scope,
      inputHash: sha256CanonicalJson(input.semanticInput),
      resource: input.resource,
      summary: input.summary,
    },
    { signal: input.signal }
  );
  return value;
}

/** Records the completion audit and command receipt for a configuration apply atomically on Core. */
export async function finishConfigApplyOffMain(
  dataRoot: string,
  input: Omit<ConfigApplyFinishInput, 'caller' | 'startAuditEventId' | 'outcome' | 'summary'> & {
    readonly caller: StorageCaller;
    readonly startAuditEventId: string;
    readonly outcome: 'succeeded' | 'failed' | 'unknown';
    readonly summary: string;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<{ readonly replayed: boolean; readonly value: { readonly outcomeArtifactId: string } }> {
  const { signal, ...payload } = input;
  return getCoreStorageClient(dataRoot).write(
    coreTarget(dataRoot),
    policyStorageOperations.ops.configApplyFinish,
    payload,
    { signal }
  );
}
