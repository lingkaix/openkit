import type { PolicyDecision } from '@openkit/policy-kernel';
import {
  type AuditEvent,
  allocateEntityId,
  type PolicyDecisionV1,
  type PolicyInvocationV1,
} from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import type { AuthorityDataRoot } from '../auth/operation-authorizer.js';
import type { BootPolicyKernel } from '../bootstrap/policy.js';
import type { CoreDb, UserDb, WorkspaceDb } from '../storage/db.js';
import type { PermissionDecisionResult } from '../storage/schema/index.js';
import type { UserScope } from '../storage/user-memory-records.js';
import { coreTarget, userTarget, workspaceTarget } from '../storage/workspace-target.js';
import {
  listServerPermissionDecisionsOffMain,
  listWorkspacePermissionDecisionsOffMain,
  type PermissionDecisionPage,
  type PreparedControlPermissionDecision,
  readPolicyStatementUseCountOffMain,
  readServerPermissionDecisionsPageOffMain,
  readWorkspacePermissionDecisionsPageOffMain,
  recordBootPolicySelfCheckDecisionsInTx,
  recordBootPolicySelfCheckOffMain,
  recordPermissionDecisionOffMain,
  recordProductPermissionDecisionInTx,
  type StoredPermissionDecisionRecord,
} from './policy-storage.js';

export {
  listServerPermissionDecisionsOffMain,
  listWorkspacePermissionDecisionsOffMain,
  type PermissionDecisionPage,
  type PreparedControlPermissionDecision,
  readPolicyStatementUseCountOffMain,
  readServerPermissionDecisionsPageOffMain,
  readWorkspacePermissionDecisionsPageOffMain,
  recordBootPolicySelfCheckDecisionsInTx,
  recordProductPermissionDecisionInTx,
  type StoredPermissionDecisionRecord,
};

/** Supported storage owner scopes for the first permission decision recorder. */
export type PermissionDecisionOwnerScope = 'server' | 'workspace' | 'user';

/** First durable policy snapshot id used by bounded worker-turn launches. */
export const WORKER_TURN_LAUNCH_POLICY_SNAPSHOT_ID = 'worker_turn_launch_policy';

/** Input for recording one product-level permission decision. */
export interface RecordPermissionDecisionInput {
  /** Server-scope database handle when recording a server-owned decision. */
  coreDb?: CoreDb;
  /** Workspace-scope database handle or scope coordinates when recording a workspace-owned decision. */
  workspaceDb?: Pick<WorkspaceDb, 'scope' | 'dataRoot' | 'workspaceId'>;
  /** User database for an actual User-owned decision. */
  userDb?: UserScope;
  /** Stable decision id. */
  decisionId: string;
  /** Owner scope for this decision. */
  ownerScope: PermissionDecisionOwnerScope;
  /** Workspace id when this decision is workspace-scoped. */
  workspaceId?: string | null;
  /** Low-level policy-kernel decision being projected. */
  policyDecision: PolicyDecision;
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
  /** Redacted context fields extended with the actual Kernel match IDs. */
  contextSummary: Readonly<Record<string, unknown>>;
  /** Enforcement point that produced this row. */
  enforcementPoint: string;
  /** Approval kind required when applicable. */
  requiredApprovalKind?: string | null;
  /** Linked approval id when present. */
  approvalId?: string | null;
  /** Linked audit event id when present. */
  auditEventId?: string | null;
  /** Actor stored on an automatically linked audit event when available. */
  auditActor?: AuditEvent['actor'];
  /** Creation time. */
  now?: Date;
}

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
  /** Creation time. */
  now?: Date;
}

/** Exportable workspace-scoped permission decision row. */
export interface ExportedWorkspacePermissionDecision {
  /** Stable permission decision id. */
  readonly decisionId: string;
  /** Storage ownership scope. */
  readonly ownerScope: 'workspace';
  /** Workspace that owns this decision. */
  readonly workspaceId: string;
  /** Policy engine and version label. */
  readonly policyEngineVersion: string;
  /** Stable policy snapshot id. */
  readonly policySnapshotId: string;
  /** Redacted subject summary. */
  readonly subjectSummary: unknown;
  /** Product action or operation. */
  readonly action: string;
  /** Redacted resource summary. */
  readonly resourceSummary: unknown;
  /** Redacted context summary. */
  readonly contextSummary: unknown;
  /** Product-level permission decision result. */
  readonly result: PermissionDecisionResult;
  /** Machine-readable reason code. */
  readonly reasonCode: string;
  /** Enforcement point that produced this row. */
  readonly enforcementPoint: string;
  /** Exact mediated evaluation when the producer supplies it. */
  readonly mediation?: PolicyDecisionV1 | undefined;
  /** Approval kind required when applicable. */
  readonly requiredApprovalKind: string | null;
  /** Linked approval id when present. */
  readonly approvalId: string | null;
  /** Linked audit event id when present. */
  readonly auditEventId: string | null;
  /** Creation time. */
  readonly createdAt: string;
}

/** Public server-scoped permission decision row. */
export interface ServerPermissionDecisionRecord {
  /** Stable permission decision id. */
  readonly decisionId: string;
  /** Storage ownership scope. */
  readonly ownerScope: 'server';
  /** Server decisions do not belong to a workspace. */
  readonly workspaceId: null;
  /** Policy engine and version label. */
  readonly policyEngineVersion: string;
  /** Stable policy snapshot id. */
  readonly policySnapshotId: string;
  /** Redacted subject summary. */
  readonly subjectSummary: unknown;
  /** Product action or operation. */
  readonly action: string;
  /** Redacted resource summary. */
  readonly resourceSummary: unknown;
  /** Redacted context summary. */
  readonly contextSummary: unknown;
  /** Product-level permission decision result. */
  readonly result: PermissionDecisionResult;
  /** Machine-readable reason code. */
  readonly reasonCode: string;
  /** Enforcement point that produced this row. */
  readonly enforcementPoint: string;
  /** Exact mediated evaluation when the producer supplies it. */
  readonly mediation?: PolicyDecisionV1 | undefined;
  /** Approval kind required when applicable. */
  readonly requiredApprovalKind: string | null;
  /** Linked approval id when present. */
  readonly approvalId: string | null;
  /** Linked audit event id when present. */
  readonly auditEventId: string | null;
  /** Creation time. */
  readonly createdAt: string;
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

/**
 * Records one immutable product-level permission decision row.
 *
 * @param input Permission decision record input.
 */
export function recordPermissionDecision(input: RecordPermissionDecisionInput): Promise<void> {
  const { kernelTrace, ...facts } = projectKernelDecision(input.policyDecision);
  return recordProductPermissionDecision({
    ...(input.coreDb ? { coreDb: input.coreDb } : {}),
    ...(input.workspaceDb ? { workspaceDb: input.workspaceDb } : {}),
    ...(input.userDb ? { userDb: input.userDb } : {}),
    decisionId: input.decisionId,
    ownerScope: input.ownerScope,
    ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
    policyEngineVersion: input.policyEngineVersion,
    policySnapshotId: input.policySnapshotId,
    subjectSummary: input.subjectSummary,
    action: input.action,
    resourceSummary: input.resourceSummary,
    contextSummary: {
      ...input.contextSummary,
      kernelTrace,
    },
    ...facts,
    enforcementPoint: input.enforcementPoint,
    ...(input.requiredApprovalKind ? { requiredApprovalKind: input.requiredApprovalKind } : {}),
    ...(input.approvalId ? { approvalId: input.approvalId } : {}),
    ...(input.auditEventId ? { auditEventId: input.auditEventId } : {}),
    ...(input.auditActor ? { auditActor: input.auditActor } : {}),
    ...(input.now ? { now: input.now } : {}),
  });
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

/** Exact final decision facts supplied only by the existing effect's native dispatch owner. */
export interface PolicyUseDecision {
  readonly decisionId: string;
  readonly proposalDigest: string;
  readonly policyRevision: string;
  readonly authorizationRevision: string;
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
