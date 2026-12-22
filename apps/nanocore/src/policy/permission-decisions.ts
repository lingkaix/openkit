import { isDeepStrictEqual } from 'node:util';
import type { PolicyDecision } from '@openkit/policy-kernel';
import {
  type AuditEvent,
  allocateEntityId,
  deriveEntityId,
  type PolicyDecisionV1,
  type PolicyInvocationV1,
  PolicyStatementReferenceV1Schema,
} from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import type { AuthorityDataRoot } from '../auth/operation-authorizer.js';
import type { BootPolicyKernel } from '../bootstrap/policy.js';
import { executionCallIdForGate, type PendingRequestRecord } from '../runtime/gate.js';
import { PendingRequestCommandError } from '../runtime/pending-request-error.js';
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
import { readAuditEventRowV1, readPermissionDecisionRowV1 } from './retained-records-v1.js';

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

interface PermissionDecisionRow {
  readonly schema_version: number;
  readonly decision_id: string;
  readonly owner_scope: string;
  readonly workspace_id: string | null;
  readonly policy_engine_version: string;
  readonly policy_snapshot_id: string;
  readonly subject_summary_json: string;
  readonly action: string;
  readonly resource_summary_json: string;
  readonly context_summary_json: string;
  readonly result: PermissionDecisionResult;
  readonly reason_code: string;
  readonly enforcement_point: string;
  readonly mediation_json: string | null;
  readonly required_approval_kind: string | null;
  readonly approval_id: string | null;
  readonly audit_event_id: string | null;
  readonly created_at: string;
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

/** Counts exact statement consumption from immutable final allows in this Workspace owner. */
export function readPolicyStatementUseCount(
  workspaceDb: Pick<WorkspaceDb, 'sqlite' | 'workspaceId'> | Pick<UserDb, 'sqlite' | 'userId'>,
  reference: PolicyDecisionV1['consumedStatements'][number]
): number {
  const statement = PolicyStatementReferenceV1Schema.parse(reference);
  const rows =
    'userId' in workspaceDb
      ? workspaceDb.sqlite
          .prepare(`SELECT * FROM permission_decisions
      WHERE owner_scope = 'user' AND workspace_id IS NULL AND result = 'allow'`)
          .all()
      : workspaceDb.sqlite
          .prepare(`SELECT * FROM permission_decisions
      WHERE owner_scope = 'workspace' AND workspace_id = ? AND result = 'allow'`)
          .all(workspaceDb.workspaceId);
  return rows
    .map(readPermissionDecisionRowV1)
    .filter(
      ({ mediation }) =>
        mediation?.role === 'final' &&
        mediation.kernel?.effect === 'allow' &&
        mediation.consumedStatements.some(
          ({ id, digest }) => id === statement.id && digest === statement.digest
        )
    ).length;
}

/** Exact final decision facts supplied only by the existing effect's native dispatch owner. */
export interface PolicyUseDecision {
  readonly decisionId: string;
  readonly proposalDigest: string;
  readonly policyRevision: string;
  readonly authorizationRevision: string;
}

/**
 * Lists workspace-scoped permission decisions for export.
 *
 * @param workspaceDb Open workspace-scope database handle.
 * @param workspaceId Workspace id.
 * @returns Exportable permission decisions in oldest-first order.
 */
export function listExportableWorkspacePermissionDecisions(
  workspaceDb: WorkspaceDb,
  workspaceId: string
): ExportedWorkspacePermissionDecision[] {
  return (
    workspaceDb.sqlite
      .prepare(
        `SELECT
          decision_id,
          schema_version,
          owner_scope,
          workspace_id,
          policy_engine_version,
          policy_snapshot_id,
          subject_summary_json,
          action,
          resource_summary_json,
          context_summary_json,
          result,
          reason_code,
          enforcement_point,
          mediation_json,
          required_approval_kind,
          approval_id,
          audit_event_id,
          created_at
        FROM permission_decisions
        WHERE owner_scope = 'workspace' AND workspace_id = ?
        ORDER BY created_at ASC, decision_id ASC`
      )
      .all(workspaceId) as PermissionDecisionRow[]
  ).map(mapPermissionDecisionRow);
}

/**
 * Maps one permission decision storage row to the export shape.
 *
 * @param row Permission decision storage row.
 * @returns Exportable workspace permission decision.
 */
function mapPermissionDecisionRow(row: PermissionDecisionRow): ExportedWorkspacePermissionDecision {
  const decision = readPermissionDecisionRowV1(row);
  if (decision.ownerScope !== 'workspace' || !decision.workspaceId) {
    throw new Error('Exported permission decision row must be workspace-scoped.');
  }
  return { ...decision, ownerScope: 'workspace', workspaceId: decision.workspaceId };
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

/** Original captured source authority on the actual Workspace connection. */
export function readCapturedMediationSource(
  record: PendingRequestRecord,
  sqlite: WorkspaceDb['sqlite']
): ReturnType<typeof readPermissionDecisionRowV1> | null {
  if (record.policyDecisionId === null) return null;
  const row = sqlite
    .prepare('SELECT * FROM permission_decisions WHERE decision_id = ?')
    .get(record.policyDecisionId);
  if (!row)
    throw new PendingRequestCommandError(
      'recovery_required',
      'Captured Policy source is missing.',
      409
    );
  const source = readPermissionDecisionRowV1(row);
  if (!source.mediation) return null;
  const target = source.resourceSummary as Record<string, unknown> | null;
  const context = source.contextSummary as Record<string, unknown> | null;
  const process = source.mediation.subject.process;
  if (
    source.ownerScope !== 'workspace' ||
    source.workspaceId !== record.workspaceId ||
    source.action !== 'tool.use' ||
    !['require_escalation', 'require_approval'].includes(source.result) ||
    source.mediation.role !== 'final' ||
    source.mediation.operation !== 'mcp.call-tool' ||
    source.mediation.stage !== 'decide' ||
    source.mediation.kernel?.effect !== 'allow' ||
    target?.serverId !== record.serverId ||
    target?.toolName !== record.toolName ||
    context?.threadId !== record.threadId ||
    context?.turnId !== record.raisingTurnId ||
    process?.workspaceId !== record.workspaceId ||
    process?.threadId !== record.threadId ||
    process?.turnId !== record.raisingTurnId ||
    source.mediation.subject.responsibleHumanId !== record.responsibleUserId
  )
    throw new PendingRequestCommandError(
      'recovery_required',
      'Captured Policy source does not match the request.',
      409
    );
  return source;
}

/** Original reviewed-decision and linked-Audit comparisons; Main checks current() before this pure body. */
export function readCapturedMediationAllowInDb(
  record: PendingRequestRecord,
  sqlite: WorkspaceDb['sqlite'],
  source: ReturnType<typeof readPermissionDecisionRowV1>,
  reviewed: { readonly decisionId: string } | undefined
) {
  if (!reviewed) return null;
  const row = sqlite
    .prepare('SELECT * FROM permission_decisions WHERE decision_id = ?')
    .get(reviewed.decisionId);
  if (!row) return null;
  const decision = readPermissionDecisionRowV1(row);
  const mediation = decision.mediation;
  const original = source.mediation!;
  const target = decision.resourceSummary as Record<string, unknown> | null;
  const context = decision.contextSummary as Record<string, unknown> | null;
  const capabilityCallId = executionCallIdForGate(record.requestId);
  if (
    decision.ownerScope !== 'workspace' ||
    decision.workspaceId !== record.workspaceId ||
    decision.action !== 'tool.use' ||
    decision.result !== 'allow' ||
    decision.approvalId !== null ||
    mediation?.role !== 'final' ||
    mediation.kernel?.effect !== 'allow' ||
    mediation.operation !== original.operation ||
    mediation.stage !== original.stage ||
    decision.policySnapshotId !== source.policySnapshotId ||
    mediation.authorizationRevision !== original.authorizationRevision ||
    mediation.proposalDigest !== original.proposalDigest ||
    !isDeepStrictEqual(mediation.subject, original.subject) ||
    target?.serverId !== record.serverId ||
    target?.toolName !== record.toolName ||
    context?.humanApprovalRequestId !== record.requestId ||
    context?.approvalSourceDecisionId !== record.policyDecisionId ||
    context?.capabilityCallId !== capabilityCallId ||
    context?.threadId !== record.threadId ||
    context?.turnId !== record.raisingTurnId ||
    !decision.auditEventId
  )
    return null;
  const auditRow = sqlite
    .prepare('SELECT * FROM audit_events WHERE audit_event_id = ?')
    .get(decision.auditEventId);
  if (!auditRow) return null;
  const audit = readAuditEventRowV1(auditRow);
  if (
    audit.actor?.kind !== 'user' ||
    context?.humanApprovalDeciderId !== audit.actor.id ||
    audit.permissionDecisionId !== decision.decisionId ||
    audit.workspaceId !== record.workspaceId ||
    audit.capabilityCallId !== capabilityCallId ||
    audit.threadId !== record.threadId ||
    audit.turnId !== record.raisingTurnId ||
    audit.action !== 'permission.decision' ||
    audit.resource !== 'permission:tool.use' ||
    audit.outcome !== 'succeeded'
  )
    return null;
  return { decision, actor: audit.actor };
}

/** Rebuilds a captured outcome; a later refusal has its own ID and cannot replace the Approval winner. */
export function prepareCapturedPermissionDecision(
  record: PendingRequestRecord,
  workspaceDb: WorkspaceDb,
  reviewed: ReturnType<typeof readCapturedMediationAllowInDb>,
  failure: string | undefined,
  now: Date,
  decisionId?: string
) {
  const callId = executionCallIdForGate(record.requestId);
  return prepareControlPermissionDecision({
    workspaceDb,
    now,
    workspaceId: record.workspaceId,
    ownerScope: 'workspace',
    decisionId: decisionId ?? deriveEntityId('pd', ['pending_execution', record.requestId]),
    action: 'tool.use',
    approvalId: decisionId === undefined ? record.requestId : null,
    auditActor: reviewed?.actor ?? { kind: 'user', id: record.responsibleUserId },
    subjectSummary: reviewed?.decision.subjectSummary ?? {
      responsibleUserId: record.responsibleUserId,
      agentId: record.agentId,
    },
    resourceSummary: { serverId: record.serverId, toolName: record.toolName },
    contextSummary: {
      capabilityCallId: callId,
      ...(decisionId === undefined ? {} : { humanApprovalRequestId: record.requestId }),
      threadId: record.threadId,
      turnId: record.raisingTurnId,
      packageSnapshotId: record.packageDigest,
      ...(failure ? { upstreamContacted: false, refusalReason: failure } : {}),
      ...(reviewed ? { originEvaluationDecisionId: reviewed.decision.decisionId } : {}),
    },
    ...(reviewed ? { mediation: { ...reviewed.decision.mediation!, consumedStatements: [] } } : {}),
    enforcementPoint: reviewed?.decision.enforcementPoint ?? 'approval.respond',
    policyEngineVersion:
      reviewed?.decision.policyEngineVersion ?? 'nanocore-workspace-role-policy:v1',
    policySnapshotId: reviewed?.decision.policySnapshotId ?? 'policy_snapshot_runtime',
    reasonCode: failure ? 'mcp_approval_submission_refused' : 'mcp_approval_grant_reauthorized',
    result: failure ? 'deny' : 'allow',
  });
}
