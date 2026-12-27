import type { PolicyDecision } from '@openkit/policy-kernel';
import {
  type ActorRef,
  type PolicyDocumentV1,
  PolicyDocumentV1Schema,
  type PolicyEvaluatedRulesV1,
  type PolicyExternalActionResourceV1,
  type PolicyPermissionV1Schema,
  ThreadSchema,
  workspaceIdForOwner,
} from '@openkit/protocol';
import { effectivePolicyStatementDigest } from '@openkit/protocol/digest';
import type { z } from 'zod';
import { getValidatedPolicyDocument, registerCompiledPolicyDocument } from './compiled-policy.js';
import { readThreadPolicyAncestors } from './thread-policy-ancestors.js';
import {
  buildEvaluatedRulesOrUndefined,
  evaluatedRulesOfKernelDecision,
  evaluatePolicyKernel,
  selectThreadBoundaries,
} from './workspace-access.js';

export { evaluatePolicyKernel, selectThreadBoundaries };

/** Admission belongs to the Server reader. A worker copy needs its own immutable index, not a new admission. */
export function indexAdmittedServerPolicy(document: PolicyDocumentV1): PolicyDocumentV1 | null {
  if (getValidatedPolicyDocument(document)) return document;
  const parsed = PolicyDocumentV1Schema.safeParse(document);
  return parsed.success ? registerCompiledPolicyDocument(parsed.data) : null;
}

type Thread = import('zod').infer<typeof ThreadSchema>;
type ThreadPolicyActor = Extract<
  Parameters<typeof evaluatePolicyKernel>[0],
  { readonly thread: unknown }
>['thread']['actor'];
type ActionPermissionStatement = z.infer<typeof PolicyPermissionV1Schema>;

/** Exact Action target evaluated by `evaluateActionAuthority` (M2 -> M3 contract). */
export interface ActionAuthorityTarget {
  readonly workspaceId: string;
  readonly origin: 'light-app' | PolicyExternalActionResourceV1['actionOrigin'];
  readonly connectionId: string;
  readonly connectionRevision: number;
  readonly actionId: string;
  readonly actionVersion: string;
  readonly effect: 'read' | 'write';
  readonly accountId?: string | null | undefined;
  readonly credentialVersion?: number | null | undefined;
}

/** Typed safe reason returned by `evaluateActionAuthority` (contains no secrets or payloads). */
export interface ActionAuthorityReason {
  readonly code:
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
  readonly message: string;
  readonly statementId?: string | undefined;
}

/** Non-secret subject summary distinguishing actual actor, issuer, session, original person, and nonmember audience. */
export interface ActionAuthoritySubjectEvidence {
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

/** Exact facts that invalidate a cached/pending decision when any one changes. */
export interface ActionAuthorityInvalidatingFacts {
  readonly workspaceId: string;
  readonly actionOrigin: ActionAuthorityTarget['origin'];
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

/** Closed decision result of `evaluateActionAuthority` (M2 -> M3 and P). */
export interface ActionAuthorityDecision {
  readonly decision: 'allow' | 'ask' | 'deny' | 'unknown';
  readonly reasons: readonly ActionAuthorityReason[];
  readonly requiredApprover: {
    readonly kind: 'responsible-person-or-admin';
    readonly responsibleUserId: string;
  } | null;
  readonly decisionEvidence: {
    readonly policyRevision: string | null;
    readonly policyWrites: number | null;
    readonly evaluatedRules: PolicyEvaluatedRulesV1 | null;
    readonly kernelEffect: PolicyDecision['effect'] | null;
    readonly matchedExceptionStatementId: string | null;
    readonly matchedConditionIds: readonly string[];
    readonly subject: ActionAuthoritySubjectEvidence;
  };
  readonly invalidatingFacts: ActionAuthorityInvalidatingFacts;
  readonly approvalRequirement: {
    readonly policyWrites: number;
    readonly conditions: readonly { readonly id: string; readonly digest: string }[];
    readonly defaultOutsideWrite: boolean;
  } | null;
  readonly unknownReason: string | null;
}

/**
 * Pure worker-safe Policy Kernel evaluator for an Action once current ordinary rights, Policy
 * conditions and outside-write exceptions have been collected by the caller's authority reader.
 */
export function evaluateActionAuthorityWithFacts(input: {
  readonly target: ActionAuthorityTarget;
  readonly operation: 'action.discover' | 'action.describe' | 'action.read' | 'action.execute';
  readonly conditionRight: 'action.discover' | 'action.read' | 'action.execute';
  readonly subject: ActionAuthoritySubjectEvidence;
  readonly responsibleUserId: string;
  readonly processId?: string | undefined;
  readonly ordinaryKernel: PolicyDecision;
  readonly workerGrantAllowed?: boolean | undefined;
  readonly policyDocument: PolicyDocumentV1;
  readonly policyRevision: string;
  readonly policyWrites: number;
  readonly conditions: readonly ActionPermissionStatement[];
  readonly writeExceptions: readonly ActionPermissionStatement[];
  readonly invalidatingFacts: ActionAuthorityInvalidatingFacts;
}): ActionAuthorityDecision {
  const {
    target,
    conditionRight,
    subject,
    responsibleUserId,
    processId,
    ordinaryKernel,
    workerGrantAllowed,
    policyDocument,
    policyRevision,
    policyWrites,
    conditions,
    writeExceptions,
    invalidatingFacts,
  } = input;

  const kernelDecision = evaluatePolicyKernel({
    actionExecution: {
      workspaceId: target.workspaceId,
      userId: subject.responsibleUserId ?? responsibleUserId,
      processId,
      operation: conditionRight,
      origin: target.origin,
      connectionId: target.connectionId,
      actionId: target.actionId,
      actionVersion: target.actionVersion,
      effect: target.effect,
      ordinaryKernel,
      workerGrantAllowed,
      policyDocument,
      conditions,
      writeExceptions,
    },
  });

  const evaluatedRules =
    buildEvaluatedRulesOrUndefined(evaluatedRulesOfKernelDecision(kernelDecision)) ?? null;
  const matchedConditionIds = conditions.map((c) => c.id);
  const matchedExceptionStatementId = writeExceptions[0]?.id ?? null;

  if (kernelDecision.effect === 'allow') {
    const usedException =
      conditionRight === 'action.execute' &&
      target.effect === 'write' &&
      target.origin !== 'light-app' &&
      matchedExceptionStatementId !== null;
    return {
      decision: 'allow',
      reasons: [
        usedException
          ? {
              code: 'allowed_by_write_exception',
              message:
                'Permitted by an active scoped Policy statement matching this person, Workspace, Action version and Connection.',
              statementId: matchedExceptionStatementId,
            }
          : {
              code: 'allowed_by_policy',
              message: 'Permitted by current Policy and authority.',
            },
      ],
      requiredApprover: null,
      decisionEvidence: {
        policyRevision,
        policyWrites,
        evaluatedRules,
        kernelEffect: 'allow',
        matchedExceptionStatementId: usedException ? matchedExceptionStatementId : null,
        matchedConditionIds,
        subject,
      },
      invalidatingFacts,
      approvalRequirement: null,
      unknownReason: null,
    };
  }

  const firstReason = kernelDecision.reasons[0];
  if (firstReason?.code === 'restriction') {
    const statementId = firstReason.prohibitionId.startsWith('action-prohibit:')
      ? firstReason.prohibitionId.slice('action-prohibit:'.length)
      : undefined;
    return {
      decision: 'deny',
      reasons: [
        {
          code: 'denied_by_policy_prohibition',
          message: 'Prohibited by current Policy.',
          statementId,
        },
      ],
      requiredApprover: null,
      decisionEvidence: {
        policyRevision,
        policyWrites,
        evaluatedRules,
        kernelEffect: 'deny',
        matchedExceptionStatementId: null,
        matchedConditionIds,
        subject,
      },
      invalidatingFacts,
      approvalRequirement: null,
      unknownReason: null,
    };
  }

  if (
    firstReason?.code === 'missing-privilege' &&
    (firstReason.accessRight === 'ar:ordinary' || firstReason.accessRight === 'ar:worker-grant')
  ) {
    const isWorkerGrantFailure = firstReason.accessRight === 'ar:worker-grant';
    return {
      decision: 'deny',
      reasons: [
        isWorkerGrantFailure
          ? {
              code: 'denied_worker_grant',
              message: 'Worker lacks an active grant for this Action.',
            }
          : {
              code: 'denied_ordinary_rights',
              message: 'Caller lacks current ordinary authority for this Workspace Action.',
            },
      ],
      requiredApprover: null,
      decisionEvidence: {
        policyRevision,
        policyWrites,
        evaluatedRules,
        kernelEffect: 'deny',
        matchedExceptionStatementId: null,
        matchedConditionIds,
        subject,
      },
      invalidatingFacts,
      approvalRequirement: null,
      unknownReason: null,
    };
  }

  const approvalConditions = conditions.filter((c) => c.effect === 'require_approval');
  if (
    firstReason?.code === 'missing-privilege' &&
    (firstReason.accessRight === 'ar:no-approval-condition' ||
      firstReason.accessRight === 'ar:external-write-exception')
  ) {
    const approverUserId = subject.responsibleUserId ?? responsibleUserId;
    const conditionEntries = approvalConditions.map((condition) => ({
      id: condition.id,
      digest: effectivePolicyStatementDigest(condition, policyDocument),
    }));
    const byCondition = firstReason.accessRight === 'ar:no-approval-condition';
    return {
      decision: 'ask',
      reasons: [
        byCondition
          ? {
              code: 'approval_required_by_policy_condition',
              message: 'Current Policy requires explicit human approval before this Action runs.',
              statementId: approvalConditions[0]?.id,
            }
          : {
              code: 'approval_required_default_outside_write',
              message:
                'Outside writes require explicit human confirmation by default unless an exact Policy exception applies.',
            },
      ],
      requiredApprover: {
        kind: 'responsible-person-or-admin',
        responsibleUserId: approverUserId,
      },
      decisionEvidence: {
        policyRevision,
        policyWrites,
        evaluatedRules,
        kernelEffect: 'deny',
        matchedExceptionStatementId: null,
        matchedConditionIds,
        subject,
      },
      invalidatingFacts,
      approvalRequirement: {
        policyWrites,
        conditions: conditionEntries,
        defaultOutsideWrite: !byCondition,
      },
      unknownReason: null,
    };
  }

  return {
    decision: 'deny',
    reasons: [
      {
        code: 'denied_ordinary_rights',
        message: 'Caller lacks current authority for this Action.',
      },
    ],
    requiredApprover: null,
    decisionEvidence: {
      policyRevision,
      policyWrites,
      evaluatedRules,
      kernelEffect: 'deny',
      matchedExceptionStatementId: null,
      matchedConditionIds,
      subject,
    },
    invalidatingFacts,
    approvalRequirement: null,
    unknownReason: null,
  };
}

/** Collects validated native Thread facts; the shared Kernel alone evaluates them. */
export function readThreadPolicyFacts(input: {
  readonly thread: Thread;
  readonly workspaceId: string;
  readonly userId: string;
  readonly administrator: boolean;
  readonly personalWorkspaceId?: string | undefined;
  readonly policy: unknown;
  readonly operation: string;
  readonly actor?: ThreadPolicyActor | undefined;
  /** Same-Workspace ancestors restored by the native Thread reader, nearest first. */
  readonly ancestorThreadIds?: readonly string[];
  /** Exact current native MCP conditions; these ids can only restrict Tool use. */
  readonly toolProhibitions?: readonly string[];
}): Extract<Parameters<typeof evaluatePolicyKernel>[0], { readonly thread: unknown }> {
  if (
    !input.userId ||
    !ThreadSchema.safeParse(input.thread).success ||
    input.thread.visibility === 'server' ||
    input.thread.owner.kind !== 'workspace' ||
    workspaceIdForOwner(input.thread.owner) !== input.workspaceId ||
    (input.actor && input.actor.userId !== input.userId)
  )
    throw new Error('Thread authorization requires exact current audience and actor facts.');
  const ancestors = input.ancestorThreadIds ?? [];
  if (
    (input.thread.parentThreadId ?? undefined) !== ancestors[0] ||
    new Set([input.thread.id, ...ancestors]).size !== ancestors.length + 1
  )
    throw new Error('Thread Policy lineage is unavailable.');
  return {
    thread: {
      workspaceId: input.workspaceId,
      actor: input.actor ?? { kind: 'user', userId: input.userId },
      administrator: input.administrator,
      visibility: input.thread.visibility,
      privateOwnerUserId: input.thread.privateOwnerUserId,
      personalWorkspaceId: input.personalWorkspaceId,
      policy: input.policy,
      resource: { family: 'thread', id: input.thread.id, ancestors },
      operation: input.operation,
      toolProhibitions: input.toolProhibitions ?? [],
    },
  };
}

/** Pure Policy Kernel Thread visibility predicate shared by Main and Storage Read Worker projections. */
export function evaluateThreadVisibility(input: {
  readonly thread: Thread;
  readonly workspaceId: string;
  readonly userId: string | undefined;
  readonly administratorEligible?: boolean | undefined;
  readonly personalWorkspaceId?: string | undefined;
  readonly policy: unknown;
  /** Set false when that side's Workspace Policy is unreadable so callers fail closed instead of treating missing policy as unrestricted. */
  readonly policyReadable?: boolean | undefined;
  readonly operation?: string | undefined;
  readonly actor?: ThreadPolicyActor | undefined;
  readonly getThread?: ((workspaceId: string, threadId: string) => Thread) | undefined;
}): boolean {
  if (!input.userId || input.policyReadable === false) return false;
  try {
    if (input.thread.owner.kind !== 'workspace') return false;
    if (workspaceIdForOwner(input.thread.owner) !== input.workspaceId) return false;
    return (
      evaluatePolicyKernel(
        readThreadPolicyFacts({
          thread: input.thread,
          ancestorThreadIds: readThreadPolicyAncestors(
            input.getThread ? { getThread: input.getThread } : {},
            input.thread
          ),
          workspaceId: input.workspaceId,
          userId: input.userId,
          administrator: Boolean(input.administratorEligible),
          personalWorkspaceId: input.personalWorkspaceId,
          operation: input.operation ?? 'thread.read',
          policy: input.policy,
          actor: input.actor,
        })
      ).effect === 'allow'
    );
  } catch {
    return false;
  }
}
