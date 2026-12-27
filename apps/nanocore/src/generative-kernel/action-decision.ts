import type { OperationInput } from '@openkit/app-api-schemas';
import type { ActorRef } from '@openkit/protocol';
import type { ApprovalRequirement } from '../operation-contract.js';

/**
 * Consumer-side contract matching M2's `policy/policy-port.ts` `ActionAuthorityDecision`
 * returned by `policy/action-conditions.ts` `evaluateActionAuthority(owner, { caller, target, operation, now? })`.
 * M3 holds zero Policy evaluator of its own and consumes only M2's decision.
 */
export interface M2ActionAuthorityDecision {
  readonly decision: 'allow' | 'ask' | 'deny' | 'unknown';
  readonly reasons: readonly { readonly code: string; readonly message: string }[];
  readonly requiredApprover:
    | 'responsible-person'
    | 'workspace-administrator'
    | 'deployment-administrator'
    | null;
  readonly decisionEvidence: {
    readonly decisionId: string;
    readonly policyWrites: number;
    readonly statementIds: readonly string[];
    readonly exceptionStatementId?: string | null | undefined;
  };
  readonly invalidatingFacts: {
    readonly principalId: string;
    readonly starterUserId: string | null;
    readonly workspaceId: string;
    readonly actionKey: OperationInput<'action.describe'>['key'];
    readonly version: string;
    readonly bindingRevision: number;
    readonly endpoint: string | null;
    readonly accountId: string | null;
    readonly credentialVersions: readonly {
      readonly grantId: string;
      readonly field: string;
      readonly secretVersion: number;
    }[];
    readonly policyWrites: number;
  };
  readonly approvalRequirement?: ApprovalRequirement | undefined;
  readonly unknownReason?: string | null | undefined;
}

/** Input passed by M3 to M2's single `evaluateActionAuthority` entry. */
export interface M2ActionAuthorityRequest {
  readonly caller: {
    readonly actorRef: ActorRef;
    readonly starterUserId: string | null;
    readonly workerAgentId?: string | null | undefined;
    readonly workerTurnId?: string | null | undefined;
    readonly entryKind: 'public' | 'worker';
  };
  readonly target: {
    readonly workspaceId: string;
    readonly actionKey: OperationInput<'action.describe'>['key'];
    readonly version: string;
    readonly bindingRevision: number;
    readonly effect: 'read' | 'write';
    readonly endpoint: string | null;
    readonly accountId: string | null;
    readonly credentialVersions: readonly {
      readonly grantId: string;
      readonly field: string;
      readonly secretVersion: number;
    }[];
  };
  readonly operation: 'action.discover' | 'action.describe' | 'action.read' | 'action.execute';
  readonly now?: string | undefined;
}

/** Injectable port for M2's `evaluateActionAuthority`. */
export type EvaluateActionAuthorityPort = (
  request: M2ActionAuthorityRequest
) => Promise<M2ActionAuthorityDecision> | M2ActionAuthorityDecision;

/**
 * Effective Action decision projected to Line P (`sprint-C-open-rules-1227.md` group 2).
 * Always derived strictly from M2's `M2ActionAuthorityDecision`; never computed locally in M3 or P.
 */
export interface ActionEffectiveDecisionView {
  readonly operation: 'discover' | 'describe' | 'read' | 'write';
  readonly decision: 'allow' | 'ask' | 'deny' | 'unknown';
  readonly reasons: readonly { readonly code: string; readonly message: string }[];
  readonly requiredApprover: M2ActionAuthorityDecision['requiredApprover'];
  readonly decisionId: string;
  readonly policyWrites: number;
  readonly statementIds: readonly string[];
  readonly exceptionApplied: boolean;
  readonly invalidatingFacts: M2ActionAuthorityDecision['invalidatingFacts'];
  readonly unknownReason: string | null;
}

const OP_MAP = {
  'action.discover': 'discover',
  'action.describe': 'describe',
  'action.read': 'read',
  'action.execute': 'write',
} as const;

/** Projects M2's Policy decision into the surface-ready `ActionEffectiveDecisionView` for Line P. */
export function projectActionDecisionForSurface(
  operation: M2ActionAuthorityRequest['operation'],
  raw: M2ActionAuthorityDecision
): ActionEffectiveDecisionView {
  return {
    operation: OP_MAP[operation],
    decision: raw.decision,
    reasons: raw.reasons,
    requiredApprover: raw.requiredApprover,
    decisionId: raw.decisionEvidence.decisionId,
    policyWrites: raw.decisionEvidence.policyWrites,
    statementIds: raw.decisionEvidence.statementIds,
    exceptionApplied:
      raw.decision === 'allow' &&
      operation === 'action.execute' &&
      typeof raw.decisionEvidence.exceptionStatementId === 'string' &&
      raw.decisionEvidence.exceptionStatementId.length > 0,
    invalidatingFacts: raw.invalidatingFacts,
    unknownReason: raw.unknownReason ?? null,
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
