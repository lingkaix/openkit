import type { OperationOutput } from '@openkit/app-api-schemas';
import type { ActorRef } from '@openkit/protocol';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import type { ActionAuthorityDecision, ActionAuthorityTarget } from '../policy/policy-port.js';

export type ActionEffectiveDecisionView = NonNullable<
  OperationOutput<'action.describe'>['authority']
>;
type Operation = ActionAuthorityDecision['invalidatingFacts']['operation'];

const operations = {
  'action.discover': 'discover',
  'action.describe': 'describe',
  'action.read': 'read',
  'action.execute': 'write',
} as const;

/** Neither the credential nor the internal Policy subject and evaluation trace are public. */
export function projectActionDecisionForSurface(
  operation: Operation,
  raw: ActionAuthorityDecision
): ActionEffectiveDecisionView {
  const { policyRevision, policyWrites, matchedExceptionStatementId, matchedConditionIds } =
    raw.decisionEvidence;
  const {
    workspaceId,
    actionOrigin,
    connectionId,
    connectionRevision,
    actionId,
    actionVersion,
    effect,
    responsibleUserId,
    actualActorId,
    accountId,
    credentialVersion,
  } = raw.invalidatingFacts;
  return {
    operation: operations[operation],
    decision: raw.decision,
    reasons: raw.reasons.map(({ code, message, statementId }) => ({
      code,
      message,
      ...(statementId === undefined ? {} : { statementId }),
    })),
    requiredApprover: raw.requiredApprover && {
      kind: raw.requiredApprover.kind,
      responsibleUserId: raw.requiredApprover.responsibleUserId,
    },
    policyRevision,
    policyWrites,
    matchedExceptionStatementId,
    matchedConditionIds: [...matchedConditionIds],
    exceptionApplied:
      raw.decision === 'allow' &&
      operation === 'action.execute' &&
      matchedExceptionStatementId !== null &&
      raw.reasons.some((reason) => reason.code === 'allowed_by_write_exception'),
    defaultOutsideWrite: raw.approvalRequirement?.defaultOutsideWrite === true,
    invalidatingFacts: {
      workspaceId,
      actionOrigin,
      connectionId,
      connectionRevision,
      actionId,
      actionVersion,
      effect,
      operation: raw.invalidatingFacts.operation,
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

export type CredentialPin = {
  grantId: string;
  referenceId: string;
  field: string;
  secretVersion: number;
};

/** Re-admit the original principal and use the Policy owner's decision, including its default. */
export async function decideAction(
  context: AdmittedOperationContext,
  target: ActionAuthorityTarget,
  operation: Operation
) {
  if (!context.checkAction)
    throw new OperationError(
      'internal_error',
      'Admission did not supply an Action authority check.',
      500
    );
  const decision = await context.checkAction({ target, operation });
  if (decision.decision === 'unknown')
    throw new OperationError(
      'action_unavailable',
      'Current Action authority cannot be established.',
      503
    );
  if (decision.decision === 'deny') throw new OperationError('not_found', 'Action not found.', 404);
  if ((decision.decision === 'ask') !== (decision.approvalRequirement !== null))
    throw new OperationError(
      'action_unavailable',
      'Policy returned an incomplete Action decision.',
      503
    );
  return decision;
}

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

function auditActor(actor: ActorRef): ActorRef {
  if (actor.kind === 'user') return { kind: actor.kind, id: actor.id };
  return { kind: actor.kind, id: actor.id, responsibleUserId: actor.responsibleUserId };
}

/** Only explicit metadata survives, even if the producer supplies a richer object. */
export function buildActionAuditLink(input: ActionAuditLinkView): ActionAuditLinkView {
  const { origin, sourceId, actionId, endpointOrigin, accountId, targetKeys } = input.safeTarget;
  return {
    requestId: input.requestId,
    capabilityCallId: input.capabilityCallId,
    approvalRequestId: input.approvalRequestId,
    actor: auditActor(input.actor),
    representedPerson: input.representedPerson,
    decider: input.decider && auditActor(input.decider),
    safeTarget: {
      origin,
      sourceId,
      actionId,
      endpointOrigin: endpointOrigin && new URL(endpointOrigin).origin,
      accountId,
      targetKeys: [...targetKeys],
    },
    version: input.version,
    bindingRevision: input.bindingRevision,
    effect: input.effect,
    state: input.state,
    reason: input.reason,
    auditEventIds: [...input.auditEventIds],
  };
}
