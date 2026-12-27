import type { ActorRef, PolicyEvaluatedRulesV1 } from '@openkit/protocol';
import type { Actor } from '../auth/identity.js';
import type { OperationInvocationContext } from '../operation-contract.js';

/**
 * Exact consumer-side contract matching M2's published `policy/policy-port.ts:31-116` and
 * `policy/action-conditions.ts:55-209` (`origin/ag/m2-authority-1227`, commit `9afbd439c5`).
 * M3 holds zero Policy evaluator of its own and never fabricates decision fields.
 */
export interface M2ActionAuthorityTarget {
  readonly workspaceId: string;
  readonly origin: 'light-app' | 'mcp' | 'connector';
  readonly connectionId: string;
  readonly connectionRevision: number;
  readonly actionId: string;
  readonly actionVersion: string;
  readonly effect: 'read' | 'write';
  readonly accountId?: string | null | undefined;
  readonly credentialVersion?: number | null | undefined;
}

export type M2ActionAuthorityReasonCode =
  | 'allowed_by_policy'
  | 'allowed_by_write_exception'
  | 'approval_required_default_outside_write'
  | 'approval_required_by_policy_condition'
  | 'denied_by_policy_prohibition'
  | 'denied_ordinary_rights'
  | 'denied_worker_grant'
  | 'denied_nonmember_audience'
  | 'denied_effect_operation_mismatch'
  | 'unknown_authority_unavailable'
  | 'unknown_policy_unavailable';

export interface M2ActionAuthorityReason {
  readonly code: M2ActionAuthorityReasonCode;
  readonly message: string;
  readonly statementId?: string | undefined;
}

export interface M2ActionAuthoritySubjectEvidence {
  readonly callerKind: 'direct' | 'delegated' | 'worker' | 'scheduled' | 'nonmember';
  readonly actualActor: ActorRef;
  readonly responsibleUserId: string | null;
  readonly originalPersonId: string | null;
  readonly issuerUserIds: readonly string[];
  readonly credentialKind: 'local' | 'session' | 'token' | 'worker-package' | 'nonmember';
  readonly sessionId: string | null;
  readonly tokenId: string | null;
  readonly isNonmemberAudience: boolean;
  readonly isWorker: boolean;
}

export interface M2ActionAuthorityInvalidatingFacts {
  readonly workspaceId: string;
  readonly actionOrigin: M2ActionAuthorityTarget['origin'];
  readonly connectionId: string;
  readonly connectionRevision: number;
  readonly actionId: string;
  readonly actionVersion: string;
  readonly effect: 'read' | 'write';
  readonly operation: 'action.discover' | 'action.describe' | 'action.read' | 'action.execute';
  readonly policyRevision: string | null;
  readonly policyWrites: number | null;
  readonly responsibleUserId: string | null;
  readonly actualActorId: string;
  readonly credentialId: string | null;
  readonly accountId: string | null;
  readonly credentialVersion: number | null;
}

export interface M2ActionAuthorityDecision {
  readonly decision: 'allow' | 'ask' | 'deny' | 'unknown';
  readonly reasons: readonly M2ActionAuthorityReason[];
  readonly requiredApprover: {
    readonly kind: 'responsible-person-or-admin';
    readonly responsibleUserId: string;
  } | null;
  readonly decisionEvidence: {
    readonly policyRevision: string | null;
    readonly policyWrites: number | null;
    readonly evaluatedRules: PolicyEvaluatedRulesV1 | null;
    readonly kernelEffect: 'allow' | 'deny' | null;
    readonly matchedExceptionStatementId: string | null;
    readonly matchedConditionIds: readonly string[];
    readonly subject: M2ActionAuthoritySubjectEvidence;
  };
  readonly invalidatingFacts: M2ActionAuthorityInvalidatingFacts;
  readonly approvalRequirement: {
    readonly policyWrites: number;
    readonly conditions: readonly { readonly id: string; readonly digest: string }[];
    readonly defaultOutsideWrite: boolean;
  } | null;
  readonly unknownReason: string | null;
}

export type M2ActionAuthorityCaller =
  | {
      readonly kind: 'direct' | 'delegated';
      readonly actor: Actor;
      readonly actorRef: ActorRef;
      readonly entry?: Exclude<OperationInvocationContext, { kind: 'bootstrap' }> | undefined;
    }
  | {
      readonly kind: 'worker' | 'scheduled';
      readonly actorRef: ActorRef;
      readonly starterUserId: string;
      readonly issuerUserIds?: readonly string[] | undefined;
      readonly agentId: string;
      readonly processId?: string | undefined;
      readonly workerGrantAllowed: boolean;
      readonly occurrenceId?: string | undefined;
      readonly starterActor?: Actor | undefined;
    }
  | {
      readonly kind: 'nonmember';
      readonly actorRef: ActorRef;
      readonly shareId?: string | undefined;
      readonly audienceKind: 'named-user' | 'signed-in-user' | 'anonymous-link';
    };

export interface M2EvaluateActionAuthorityInput {
  readonly caller: M2ActionAuthorityCaller;
  readonly target: M2ActionAuthorityTarget;
  readonly operation: 'action.discover' | 'action.describe' | 'action.read' | 'action.execute';
  readonly now?: Date | undefined;
}

/** Injectable port for M2's synchronous `evaluateActionAuthority(owner, input)`. */
export type EvaluateActionAuthorityPort = (
  input: M2EvaluateActionAuthorityInput
) => M2ActionAuthorityDecision;

/**
 * Surface-safe subset of M2's `ActionAuthorityInvalidatingFacts` projected to Line P.
 * Omits internal `credentialId` (session/token identifier) and private subject evidence.
 */
export interface SurfaceActionInvalidatingFacts {
  readonly workspaceId: string;
  readonly actionOrigin: M2ActionAuthorityTarget['origin'];
  readonly connectionId: string;
  readonly connectionRevision: number;
  readonly actionId: string;
  readonly actionVersion: string;
  readonly effect: 'read' | 'write';
  readonly operation: M2EvaluateActionAuthorityInput['operation'];
  readonly policyRevision: string | null;
  readonly policyWrites: number | null;
  readonly responsibleUserId: string | null;
  readonly actualActorId: string;
  readonly accountId: string | null;
  readonly credentialVersion: number | null;
}

/**
 * Effective Action decision projected to Line P (`sprint-C-open-rules-1227.md` group 2).
 * Derived strictly from M2's `ActionAuthorityDecision`; carries no fabricated fields and strips
 * private subject/credential evidence (`sessionId`, `tokenId`, `issuerUserIds`, `credentialId`,
 * `evaluatedRules`).
 */
export interface ActionEffectiveDecisionView {
  readonly operation: 'discover' | 'describe' | 'read' | 'write';
  readonly decision: M2ActionAuthorityDecision['decision'];
  readonly reasons: readonly M2ActionAuthorityReason[];
  readonly requiredApprover: M2ActionAuthorityDecision['requiredApprover'];
  readonly policyRevision: string | null;
  readonly policyWrites: number | null;
  readonly matchedExceptionStatementId: string | null;
  readonly matchedConditionIds: readonly string[];
  readonly exceptionApplied: boolean;
  readonly defaultOutsideWrite: boolean;
  readonly invalidatingFacts: SurfaceActionInvalidatingFacts;
  readonly unknownReason: string | null;
}

const OP_MAP = {
  'action.discover': 'discover',
  'action.describe': 'describe',
  'action.read': 'read',
  'action.execute': 'write',
} as const;

/** Projects M2's `ActionAuthorityDecision` into the surface-safe `ActionEffectiveDecisionView` for Line P. */
export function projectActionDecisionForSurface(
  operation: M2EvaluateActionAuthorityInput['operation'],
  raw: M2ActionAuthorityDecision
): ActionEffectiveDecisionView {
  const matchedExceptionStatementId = raw.decisionEvidence.matchedExceptionStatementId;
  const exceptionApplied =
    raw.decision === 'allow' &&
    operation === 'action.execute' &&
    matchedExceptionStatementId !== null &&
    raw.reasons.some((reason) => reason.code === 'allowed_by_write_exception');

  const {
    workspaceId,
    actionOrigin,
    connectionId,
    connectionRevision,
    actionId,
    actionVersion,
    effect,
    operation: targetOperation,
    policyRevision,
    policyWrites,
    responsibleUserId,
    actualActorId,
    accountId,
    credentialVersion,
  } = raw.invalidatingFacts;

  return {
    operation: OP_MAP[operation],
    decision: raw.decision,
    reasons: raw.reasons.map((reason) => ({
      code: reason.code,
      message: reason.message,
      ...(reason.statementId !== undefined ? { statementId: reason.statementId } : {}),
    })),
    requiredApprover: raw.requiredApprover
      ? {
          kind: raw.requiredApprover.kind,
          responsibleUserId: raw.requiredApprover.responsibleUserId,
        }
      : null,
    policyRevision: raw.decisionEvidence.policyRevision,
    policyWrites: raw.decisionEvidence.policyWrites,
    matchedExceptionStatementId,
    matchedConditionIds: [...raw.decisionEvidence.matchedConditionIds],
    exceptionApplied,
    defaultOutsideWrite: raw.approvalRequirement?.defaultOutsideWrite === true,
    invalidatingFacts: {
      workspaceId,
      actionOrigin,
      connectionId,
      connectionRevision,
      actionId,
      actionVersion,
      effect,
      operation: targetOperation,
      policyRevision,
      policyWrites,
      responsibleUserId,
      actualActorId,
      accountId,
      credentialVersion,
    },
    unknownReason: raw.unknownReason,
  };
}

/**
 * Linked redacted outcome and Audit facts projected to Line P (`sprint-C-open-rules-1227.md` group 3).
 * Never carries raw payloads, arguments, or secrets.
 */
export interface ActionAuditLinkView {
  readonly requestId: string;
  readonly capabilityCallId: string | null;
  readonly approvalRequestId: string | null;
  readonly actor: ActorRef;
  readonly representedPerson: string | null;
  readonly decider: ActorRef | null;
  readonly safeTarget: {
    readonly origin: 'app' | 'mcp' | 'connector';
    readonly sourceId: string;
    readonly actionId: string;
    readonly endpointOrigin: string | null;
    readonly accountId: string | null;
    readonly targetKeys: readonly string[];
  };
  readonly version: string;
  readonly bindingRevision: number;
  readonly effect: 'read' | 'write';
  readonly state: 'pending' | 'running' | 'refused' | 'completed' | 'unknown';
  readonly reason: string | null;
  readonly auditEventIds: readonly string[];
}

/** Projects redacted outcome and Audit linkage without payloads or secrets. */
export function buildActionAuditLink(input: ActionAuditLinkView): ActionAuditLinkView {
  return {
    ...input,
    safeTarget: {
      ...input.safeTarget,
      targetKeys: [...input.safeTarget.targetKeys],
    },
    auditEventIds: [...input.auditEventIds],
  };
}
