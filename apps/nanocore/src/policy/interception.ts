import type { PolicyDecision } from '@openkit/policy-kernel';
import {
  allocateEntityId,
  buildPolicyEvaluatedRules,
  type DelegatedBy,
  type PolicyApprovalBindingV1Schema,
  type PolicyBindingV1,
  type PolicyDecisionV1,
  type PolicyDocumentScopeV1,
  type PolicyDocumentV1,
  type PolicyEvaluatedRulesV1,
  type PolicyEvaluatedRuleV1,
  type PolicyInvocationV1,
  type PolicyPermissionV1Schema,
  type Thread,
} from '@openkit/protocol';
import { effectivePolicyStatementDigest, policyDigest } from '@openkit/protocol/digest';
import { z } from 'zod';
import { recordUserAuditEvent, recordWorkspaceAuditEvent } from '../audit-events.js';
import { resolveDelegatedBy } from '../auth/audit-attribution.js';
import { OperationError } from '../operation-error-core.js';
import type { UserScope, WorkspaceDb } from '../storage/db.js';
import {
  readAdmittedPolicyDocument,
  shippedPolicyApplies,
  withAdmittedPolicySnapshot,
} from './admitted-document.js';
import { compiledPolicyDocument } from './compiled-policy.js';
import {
  type AuthorityDataRoot,
  evaluateProductAuthorization,
  isCurrentServerPolicyAuthor,
} from './operation-authorizer.js';
import {
  type RecordProductPermissionDecisionInput,
  readPolicyStatementUseCountOffMain,
  recordProductPermissionDecision,
} from './permission-decisions.js';
import {
  EMPTY_POLICY_DOCUMENT,
  type PolicyProposal,
  policyOperationDefinition,
  policyProposalDigest,
  policyResourceUser,
  policyResourceWorkspace,
  policyScopeIncludesProposal,
  readPolicyAgentPrincipal,
  selectPolicyBindings,
  validatePolicyDocument,
} from './statements.js';
import type { GoalTaskAccessResult } from './workspace-access.js';
import {
  buildEvaluatedRulesOrUndefined,
  evaluatedRulesOfKernelDecision,
} from './workspace-access.js';

type PermissionDecisionResult = RecordProductPermissionDecisionInput['result'];

const GateOutput = z.object({ decision: z.enum(['allow', 'deny', 'escalate']) }).strict();
const ObservationOutput = z.object({ observed: z.literal(true) }).strict();
type InvocationReference = PolicyDecisionV1['invocations'][number];

/** One injected deterministic participant; this is not a provider adapter or loader. */
export interface DeterministicPolicyParticipant {
  readonly id: string;
  readonly version: string;
  invoke(input: {
    readonly binding: PolicyBindingV1;
    readonly proposal: PolicyProposal;
    readonly advice: readonly unknown[];
    readonly signal: AbortSignal;
  }): Promise<unknown>;
}

/** Current owner facts and existing durable owner used by the I16 pilot. */
interface InterceptionFacts {
  readonly document: PolicyDocumentV1;
  /** Authored Policy document that supplied `document`. */
  readonly documentScope: PolicyDocumentScopeV1;
  readonly proposal: PolicyProposal;
  readonly authorizationRevision: string;
  /** Current conditions selected by the operation's existing resource owner. */
  readonly permissions?: readonly z.infer<typeof PolicyPermissionV1Schema>[];
  /** Explicit safe evidence projections retained by the existing decision owner. */
  readonly resourceSummary?: Readonly<Record<string, unknown>>;
  readonly contextSummary?: Readonly<Record<string, unknown>>;
  /** Verified hand-over chain carried alongside the proposal's acting actor; grants nothing. */
  readonly auditDelegatedBy?: DelegatedBy | undefined;
  /** Existing approved command lineage; this does not assert a mediated human-approval source. */
  readonly decisionLineage?: {
    readonly requestId: string;
    readonly approvalId: string;
  };
  /** Current finite grants used by the native mandatory Kernel adapter, not participant results. */
  readonly authorizationUses?: RecordProductPermissionDecisionInput<UserScope>['uses'];
  /** Exact human response context supplied only by the existing captured approval owner. */
  readonly humanApproval?: {
    readonly requestId: string;
    readonly sourceDecisionId: string;
    readonly deciderId: string;
    readonly binding: z.infer<typeof PolicyApprovalBindingV1Schema>;
  };
  /**
   * True ONLY when this evaluation directly admits a real capability call that will carry the
   * baseline `policy_snapshot_id` proof on `capability_calls` (S3 §4.4). An evaluated operation
   * without a call never uses the call exemption.
   */
  readonly forAdmittedCall?: boolean | undefined;
  /** True when the operation involves a managed exception or governed repair (requires decision row). */
  readonly requiresDecisionRow?: boolean | undefined;
  readonly authorCurrent: (userId: string) => boolean;
  readonly anchorCurrent: (anchor: PolicyBindingV1['lifetime']['anchor']) => boolean;
  /** Kernel-only participant admission: no bindings or investigative recursion. */
  readonly participantAuthorized: (binding: PolicyBindingV1) => boolean;
  /** A changed Policy, input, current authority or binding invalidates this attempt. */
  readonly stillCurrent: () => boolean;
  /** Actual pure synchronous Kernel evaluation is always last, including after a gate deny. */
  readonly finalKernel: (context: {
    readonly proposal: PolicyProposal;
    readonly advice: readonly unknown[];
  }) => PolicyDecision | GoalTaskAccessResult;
}

/** Same interception owners, with an explicit actual database home. */
export type InterceptionInput = InterceptionFacts &
  (
    | {
        readonly workspaceDb: Pick<WorkspaceDb, 'scope' | 'dataRoot' | 'workspaceId'>;
        readonly userDb?: never;
      }
    | { readonly userDb: UserScope; readonly workspaceDb?: never }
  );

/** A final allow is permission to attempt the effect, not an effect result. */
export interface InterceptionDecision {
  readonly result: PermissionDecisionResult;
  readonly decisionId: string;
  readonly proposalDigest: string;
  readonly policyRevision: string;
  readonly authorizationRevision: string;
  /** Evaluated rule digests recorded on this decision, or absent when not provably complete. */
  readonly evaluatedRules?: PolicyEvaluatedRulesV1 | undefined;
  /** Present only for the current Goal Task association gap, never a human/participant refusal. */
  readonly escalation?: GoalTaskAccessResult['escalation'];
  /**
   * True when this final allow qualified for the S3 §4.4 routine baseline call proof (no
   * `permission_decisions` row inserted; caller records `policy_snapshot_id` on `capability_calls`).
   */
  readonly routineBaselineCallAllow?: boolean | undefined;
  /** Policy snapshot ID that proved a routine baseline call allow or recorded decision. */
  readonly policySnapshotId?: string | undefined;
}

/**
 * Classifies whether a final Policy evaluation qualifies for the S3 §4.4 routine baseline call
 * proof exemption (direct `policy_snapshot_id` on `capability_calls`, no `permission_decisions`
 * row). Inspects actual contributors rather than a reason string, route, or display-array emptiness.
 */
export function isRoutineBaselineCallAllow(facts: {
  readonly forAdmittedCall: boolean;
  readonly requiresDecisionRow: boolean;
  readonly current: boolean;
  readonly result: PermissionDecisionResult;
  readonly kernelEvaluated: boolean;
  readonly evaluatedRules: PolicyEvaluatedRulesV1 | undefined;
  readonly participantCount: number;
  readonly consumedCount: number;
  readonly humanApproved: boolean;
  readonly hasDelegation: boolean;
  readonly hasApprovalLineage: boolean;
}): boolean {
  return (
    facts.forAdmittedCall &&
    !facts.requiresDecisionRow &&
    facts.current &&
    facts.result === 'allow' &&
    facts.kernelEvaluated &&
    facts.evaluatedRules !== undefined &&
    !facts.evaluatedRules.truncated &&
    facts.evaluatedRules.entries.length === 0 &&
    facts.participantCount === 0 &&
    facts.consumedCount === 0 &&
    !facts.humanApproved &&
    !facts.hasDelegation &&
    !facts.hasApprovalLineage
  );
}

/** Bounded process-local availability state; restart never replays participant work. */
export class PolicyInterception {
  private readonly circuits = new Map<
    string,
    { failures: number; retryAt: number; probing: boolean }
  >();

  constructor(private readonly participant?: DeterministicPolicyParticipant) {}

  /** Resource availability only: an open group supplies no caller or Kernel authority. */
  static isExposureAvailable(input: {
    readonly coreDb: AuthorityDataRoot | undefined;
    readonly policy: unknown;
    readonly exposure:
      | { readonly kind: 'switchable'; readonly owner: string; readonly group: string }
      | { readonly kind: 'independent'; readonly owner: string }
      | undefined;
  }): boolean {
    const validated = PolicyInterception.checkExposureOpen(input);
    if (validated.open) return true;
    // A control's author identifies its native admission, not the evaluated caller.
    // Losing that author's current authority never restores shared availability.
    if (!input.coreDb) {
      throw new OperationError(
        'policy_admission_unavailable',
        'Admitted Policy revision snapshot is unavailable.',
        503
      );
    }
    readAdmittedPolicyDocument(input.coreDb, validated.document);
    return false;
  }

  /** Whether the configured Policy has no control for this group, which needs no stored decision. */
  private static checkExposureOpen({
    exposure,
    policy: configured,
  }: Pick<Parameters<typeof PolicyInterception.isExposureAvailable>[0], 'exposure' | 'policy'>):
    | { readonly open: true }
    | { readonly open: false; readonly document: PolicyDocumentV1 } {
    if (!exposure?.owner.trim()) throw new Error('Operation exposure owner is unavailable.');
    if (exposure.kind === 'independent') return { open: true };
    if (exposure.kind !== 'switchable' || !exposure.group.trim())
      throw new Error('Operation exposure group is unavailable.');
    const document = validatePolicyDocument(configured ?? EMPTY_POLICY_DOCUMENT);
    if (!compiledPolicyDocument(document).closedExposureGroups.has(exposure.group)) {
      return { open: true };
    }
    return { open: false, document };
  }

  /** Async off-Main convenience wrapper for `isExposureAvailable` outside an active authority snapshot. */
  static async isExposureAvailableOffMain(input: {
    readonly coreDb: AuthorityDataRoot | undefined;
    readonly policy: unknown;
    readonly exposure:
      | { readonly kind: 'switchable'; readonly owner: string; readonly group: string }
      | { readonly kind: 'independent'; readonly owner: string }
      | undefined;
  }): Promise<boolean> {
    const validated = PolicyInterception.checkExposureOpen(input);
    if (validated.open) return true;
    if (!input.coreDb) return PolicyInterception.isExposureAvailable(input);
    return withAdmittedPolicySnapshot(input.coreDb.dataRoot, () =>
      PolicyInterception.isExposureAvailable({ ...input, policy: validated.document })
    );
  }

  /** Native requested conversation only; fixed activation adds a required, narrowing Kernel class. */
  static isConversationAvailable(input: {
    readonly coreDb: AuthorityDataRoot | undefined;
    readonly policy: unknown;
    readonly store: {
      getThread(workspaceId: string, threadId: string): Thread;
    };
    readonly actor: Parameters<typeof evaluateProductAuthorization>[1];
    readonly workspaceId: string;
    readonly threadId: string;
  }): boolean {
    if (!input.coreDb) return false;
    const thread = input.store.getThread(input.workspaceId, input.threadId);
    if (thread.visibility !== 'private' && thread.visibility !== 'workspace') return false;
    const document = validatePolicyDocument(input.policy ?? EMPTY_POLICY_DOCUMENT);
    const now = new Date();
    const decision = evaluateProductAuthorization(
      input.coreDb,
      input.actor,
      { kind: 'workspace', workspaceId: input.workspaceId },
      'thread.read',
      false,
      now,
      {
        preset: thread.visibility === 'private' ? 'owner-direct' : 'workspace-members',
        conversationId: thread.id,
        privateOwnerUserId: thread.privateOwnerUserId ?? null,
        document,
        shipped: shippedPolicyApplies(input.coreDb, document),
        now: now.getTime(),
        authorCurrent: (id) => isCurrentServerPolicyAuthor(input.coreDb!, id),
      }
    );
    if (decision.effect !== 'allow') return false;
    // File presence is not human admission. Only the original confirmed native change enables it.
    readAdmittedPolicyDocument(input.coreDb, document);
    return true;
  }

  /** Repeats the existing whole-volume audience meaning using actual native SQL readers. */
  private prepareDecision(input: InterceptionInput) {
    const { points } = policyOperationDefinition(input.proposal.operation);
    assertInterceptionOwner(input);
    if (!points.stages.includes('decide'))
      throw new Error('Policy deciding point or resource is unavailable.');
    if (
      input.document.statements.some(
        (statement) =>
          statement.kind === 'binding' &&
          statement.state !== 'inactive' &&
          (statement.mode === 'advise' || statement.mode === 'transform')
      )
    )
      throw new Error('I16 safe participant output reference is unavailable.');
    const policyRevision = policyDigest(input.document);
    const proposalDigest = policyProposalDigest(input.proposal);
    for (const { statement, limit } of input.authorizationUses ?? []) {
      const current = input.document.statements.find((value) => value.id === statement.id);
      if (
        !current ||
        current.state !== 'active' ||
        effectivePolicyStatementDigest(current, input.document) !== statement.digest ||
        current.lifetime.uses !== limit
      )
        throw new Error('Finite authorization must match the current Policy statement and limit.');
    }
    const bindings = selectPolicyBindings({ ...input, stage: 'decide', now: Date.now() });
    const invocations: InvocationReference[] = [];
    const advice: unknown[] = [];
    const results: PermissionDecisionResult[] = [];
    const used: PolicyBindingV1[] = [];
    const evaluatedGates: {
      readonly binding: PolicyBindingV1;
      readonly effectiveResult: PermissionDecisionResult;
      readonly shadow: boolean;
    }[] = [];
    const humanApproved =
      input.humanApproval &&
      input.humanApproval.binding.proposalDigest === proposalDigest &&
      input.humanApproval.binding.policyRevision === policyRevision &&
      input.humanApproval.binding.authorizationRevision === input.authorizationRevision;
    const conditions = input.permissions ?? [];
    if (conditions.some((statement) => statement.effect === 'require_approval') && !humanApproved)
      results.push('require_approval');
    return {
      bindings,
      advice,
      invocations,
      results,
      used,
      evaluatedGates,
      policyRevision,
      proposalDigest,
      humanApproved,
    };
  }

  /** Runs the supported pilot modes and retains evidence before releasing a result. */
  async decide(input: InterceptionInput): Promise<InterceptionDecision> {
    const prepared = this.prepareDecision(input);
    const { bindings, advice, invocations, results, used, evaluatedGates, humanApproved } =
      prepared;
    const { policyRevision, proposalDigest } = prepared;
    for (const binding of bindings.filter((value) => value.mode === 'gate')) {
      if (binding.lifetime.uses !== undefined) {
        const reference = {
          id: binding.id,
          digest: effectivePolicyStatementDigest(binding, input.document),
        };
        const count = input.userDb
          ? await readPolicyStatementUseCountOffMain(
              input.userDb.dataRoot,
              { kind: 'user', userId: input.userDb.userId },
              reference
            )
          : await readPolicyStatementUseCountOffMain(
              input.workspaceDb.dataRoot,
              { kind: 'workspace', workspaceId: input.workspaceDb.workspaceId },
              reference
            );
        if (!input.stillCurrent()) {
          throw new Error('Policy statement authority is unavailable.');
        }
        if (count >= binding.lifetime.uses) continue;
      }
      const evaluated = await this.invoke(input, binding, advice, policyRevision, proposalDigest);
      invocations.push(evaluated.reference);
      if (binding.state === 'shadow') {
        evaluatedGates.push({ binding, effectiveResult: evaluated.result, shadow: true });
        continue;
      }
      const effectiveResult =
        evaluated.result === 'require_escalation' && humanApproved
          ? 'not_applicable'
          : evaluated.result;
      used.push(binding);
      evaluatedGates.push({ binding, effectiveResult, shadow: false });
      results.push(effectiveResult);
    }
    const preparedDecision = this.prepareFinalDecision(input, prepared);
    if (!preparedDecision.decision.routineBaselineCallAllow) {
      await recordProductPermissionDecision(preparedDecision.record);
    }
    return preparedDecision.decision;
  }

  /** Prepares current Kernel facts; the native owner decides finite-use consumption and Audit. */
  private prepareFinalDecision(
    input: InterceptionInput,
    prepared: ReturnType<PolicyInterception['prepareDecision']>
  ): {
    readonly record: RecordProductPermissionDecisionInput<UserScope>;
    readonly decision: InterceptionDecision;
  } {
    const {
      results,
      used,
      evaluatedGates,
      advice,
      policyRevision,
      proposalDigest,
      invocations,
      humanApproved,
    } = prepared;
    let current = false;
    try {
      current = input.stillCurrent();
    } catch {
      /* Missing mandatory facts are an evaluation error. */
    }
    if (!current) results.push('error');
    // Recheck agent authority after participant work and before the final mandatory Kernel.
    // Only active gates decide; shadow failures remain evidence without a veto.
    for (const binding of used.filter((value) => value.participant.kind === 'agent')) {
      try {
        readPolicyAgentPrincipal({
          ...input,
          participant: binding.participant,
          operation: policyOperationDefinition(input.proposal.operation).policyOperation,
          now: Date.now(),
        });
        if (!input.participantAuthorized(binding))
          throw new Error('Agent disclosure authority changed.');
      } catch {
        results.push('error');
      }
    }
    let kernel: PolicyDecision | null = null;
    let escalation: GoalTaskAccessResult['escalation'];
    let inGoalEnvelope = false;
    try {
      const evaluated = input.finalKernel({ proposal: input.proposal, advice });
      const goal = 'kernel' in evaluated ? evaluated : undefined;
      inGoalEnvelope = goal?.inGoalEnvelope === true;
      kernel = 'kernel' in evaluated ? evaluated.kernel : evaluated;
      if (
        kernel.reasons.some(({ code }) =>
          ['invalid-policy', 'invalid-request', 'missing-operation'].includes(code)
        )
      ) {
        results.push('error');
      } else if (goal?.escalation && !kernel.reasons.some(({ code }) => code === 'restriction')) {
        if (
          input.proposal.workspaceId === null ||
          !goal.inGoalEnvelope ||
          kernel.effect !== 'deny' ||
          kernel.reasons.length === 0 ||
          kernel.reasons.some(({ code }) => code !== 'missing-privilege') ||
          goal.escalation.workspaceId !== input.proposal.workspaceId
        )
          throw new Error('Goal escalation contradicts the current mandatory Kernel evaluation.');
        // A Task association gap cannot redirect a human-only condition or a
        // participant failure. Keep their existing result and destination.
        if (!results.some((value) => value !== 'allow' && value !== 'not_applicable')) {
          results.push('require_escalation');
          escalation = goal.escalation;
        }
      } else {
        results.push(kernel.effect);
      }
    } catch {
      results.push('error');
    }
    const combined = combineResults(results);
    // An agent's own grant is not initiation. Keep existing refusals and review
    // destinations; only prevent an otherwise allowing, uninitiated release.
    const result =
      combined === 'allow' &&
      input.proposal.subject.principal.kind === 'agent' &&
      input.proposal.subject.onBehalfOf === null &&
      !inGoalEnvelope
        ? 'deny'
        : combined;
    const decisionId = allocateEntityId('pd');
    const consumed =
      result === 'allow'
        ? [
            ...new Map(
              [
                ...(input.authorizationUses ?? []),
                ...used
                  .filter((binding) => binding.lifetime.uses !== undefined)
                  .map((binding) => ({
                    statement: {
                      id: binding.id,
                      digest: effectivePolicyStatementDigest(binding, input.document),
                    },
                    limit: binding.lifetime.uses!,
                  })),
              ].map((value) => [value.statement.id, value])
            ).values(),
          ]
        : [];
    const kernelRules = kernel ? evaluatedRulesOfKernelDecision(kernel) : undefined;
    let evaluatedRules: PolicyEvaluatedRulesV1 | undefined;
    if (current && result !== 'error' && kernel && kernelRules !== undefined) {
      const evaluatedRuleEntries: PolicyEvaluatedRuleV1[] = [];
      for (const entry of kernelRules) {
        evaluatedRuleEntries.push({
          ...entry,
          role: entry.role === 'decided' && kernel.effect !== result ? 'matched' : entry.role,
        });
      }
      for (const gate of evaluatedGates) {
        evaluatedRuleEntries.push({
          document: input.documentScope,
          statementId: gate.binding.id,
          digest: effectivePolicyStatementDigest(gate.binding, input.document),
          role:
            !gate.shadow && result !== 'allow' && gate.effectiveResult === result
              ? 'decided'
              : 'matched',
        });
      }
      for (const condition of input.permissions ?? []) {
        const decidedByCondition =
          (condition.effect === 'prohibit' && result === 'deny') ||
          (condition.effect === 'require_approval' &&
            !humanApproved &&
            result === 'require_approval');
        evaluatedRuleEntries.push({
          document: input.documentScope,
          statementId: condition.id,
          digest: effectivePolicyStatementDigest(condition, input.document),
          role: decidedByCondition ? 'decided' : 'matched',
        });
      }
      for (const { statement } of input.authorizationUses ?? []) {
        const currentStatement = input.document.statements.find(
          (value) => value.id === statement.id
        );
        if (currentStatement) {
          evaluatedRuleEntries.push({
            document: input.documentScope,
            statementId: currentStatement.id,
            digest: effectivePolicyStatementDigest(currentStatement, input.document),
            role: 'matched',
          });
        }
      }
      evaluatedRules = buildEvaluatedRulesOrUndefined(evaluatedRuleEntries);
    }
    const finalInput = decisionInput(input, policyRevision);
    const record: RecordProductPermissionDecisionInput<UserScope> = {
      ...finalInput,
      contextSummary: {
        ...finalInput.contextSummary,
        ...(kernel
          ? {
              kernelTrace: {
                matchedAssociations: kernel.trace.matchedAssociations,
                matchedProhibitions: kernel.trace.matchedProhibitions,
              },
            }
          : {}),
      },
      decisionId,
      result,
      ...(result === 'require_approval' ? { requiredApprovalKind: 'permission' } : {}),
      reasonCode:
        result === 'deny'
          ? kernel?.effect === 'allow' || kernel?.reasons.some(({ code }) => code === 'restriction')
            ? 'prohibited'
            : 'not_granted'
          : result === 'require_escalation' || result === 'require_approval'
            ? 'require_approval'
            : result === 'allow'
              ? 'granted'
              : 'evaluation_error',
      ...(evaluatedRules !== undefined ? { evaluatedRules } : {}),
      mediation: {
        operation: input.proposal.operation,
        stage: 'decide',
        proposalDigest,
        authorizationRevision: input.authorizationRevision,
        subject: input.proposal.subject,
        role: 'final',
        kernel: kernel
          ? { effect: kernel.effect, reason: kernel.reasons[0]?.code ?? 'not_granted' }
          : null,
        invocations,
        consumedStatements: consumed.map(({ statement }) => statement),
      },
      ...(consumed.length
        ? {
            uses: consumed,
          }
        : {}),
    };
    const routineBaselineCallAllow = isRoutineBaselineCallAllow({
      forAdmittedCall: input.forAdmittedCall === true,
      requiresDecisionRow: input.requiresDecisionRow === true,
      current,
      result,
      kernelEvaluated: kernel !== null,
      evaluatedRules,
      participantCount: used.length + invocations.length + evaluatedGates.length,
      consumedCount: consumed.length,
      humanApproved: humanApproved === true,
      hasDelegation:
        (input.auditDelegatedBy !== undefined && input.auditDelegatedBy.length > 0) ||
        input.proposal.subject.onBehalfOf !== null,
      hasApprovalLineage: input.decisionLineage !== undefined,
    });
    return {
      record,
      decision: {
        result,
        decisionId,
        proposalDigest,
        policyRevision,
        authorizationRevision: input.authorizationRevision,
        ...(evaluatedRules !== undefined ? { evaluatedRules } : {}),
        ...(result === 'require_escalation' && escalation ? { escalation } : {}),
        ...(routineBaselineCallAllow ? { routineBaselineCallAllow: true } : {}),
        policySnapshotId: record.policySnapshotId,
      },
    };
  }

  /** Completed observations cannot change an already settled effect or authorize a retry. */
  async observe(input: InterceptionInput): Promise<void> {
    assertInterceptionOwner(input);
    if (!policyOperationDefinition(input.proposal.operation).points.stages.includes('completed'))
      throw new Error('Policy completed point is unavailable.');
    const bindings = selectPolicyBindings({ ...input, stage: 'completed', now: Date.now() });
    for (const binding of bindings.filter((value) => value.mode === 'observe'))
      await this.invoke(
        input,
        binding,
        [],
        policyDigest(input.document),
        policyProposalDigest(input.proposal)
      );
  }

  private async invoke(
    input: InterceptionInput,
    binding: PolicyBindingV1,
    advice: readonly unknown[],
    policyRevision: string,
    proposalDigest: string
  ): Promise<{
    reference: InvocationReference;
    result: PermissionDecisionResult;
  }> {
    const { points } = policyOperationDefinition(input.proposal.operation);
    if (
      binding.operation !== input.proposal.operation ||
      !points.stages.includes(binding.stage) ||
      !points.modes.includes(binding.mode) ||
      !points.participantKinds.includes(binding.participant.kind) ||
      (binding.mode === 'gate' &&
        !points.gateFailures.includes(binding.failure as 'error' | 'escalate-to-human'))
    )
      throw new Error('Policy participation is unavailable at this operation point.');
    const startedAt = new Date().toISOString();
    const bindingRef = {
      id: binding.id,
      digest: effectivePolicyStatementDigest(binding, input.document),
    };
    const key = bindingRef.digest;
    const circuit = this.circuits.get(key) ?? { failures: 0, retryAt: 0, probing: false };
    let outcome: PolicyInvocationV1['outcome'] = 'unavailable';
    let output: unknown = null;
    let result: PermissionDecisionResult =
      binding.failure === 'continue'
        ? 'not_applicable'
        : binding.failure === 'error'
          ? 'error'
          : 'require_escalation';
    let current = false;
    let participantAuthorized = false;
    let authorityError = false;
    let agent: ReturnType<typeof readPolicyAgentPrincipal> | undefined;
    try {
      if (binding.participant.kind === 'agent') {
        if (binding.author.kind !== 'human' || !input.authorCurrent(binding.author.id))
          throw new Error('Current agent activation authority is unavailable.');
        agent = readPolicyAgentPrincipal({
          ...input,
          participant: binding.participant,
          operation: policyOperationDefinition(input.proposal.operation).policyOperation,
          now: Date.now(),
        });
      }
      current = input.stillCurrent();
      if (current)
        participantAuthorized =
          policyScopeIncludesProposal(binding.inputDisclosure, input.proposal, binding.mode) &&
          input.participantAuthorized(binding);
    } catch {
      authorityError = true;
    }
    const participant = this.participant;
    if (authorityError) {
      outcome = 'error';
      result = 'error';
    } else if (!current) {
      outcome = 'stale';
      result = 'error';
    } else if (!participantAuthorized) outcome = 'unavailable';
    else if (circuit.probing || circuit.retryAt > Date.now()) outcome = 'open-circuit';
    else if (
      participant &&
      binding.participant.kind === 'deterministic' &&
      participant.id === binding.participant.id &&
      participant.version === binding.participant.version
    ) {
      const controller = new AbortController();
      const timeoutMs = binding.timeoutMs;
      let timer: ReturnType<typeof setTimeout> | undefined;
      circuit.probing = circuit.retryAt > 0;
      this.circuits.set(key, circuit);
      try {
        const timeout = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new ParticipantTimeout());
          }, timeoutMs);
        });
        output = await Promise.race([
          participant.invoke({
            binding: structuredClone(binding),
            proposal: structuredClone(input.proposal),
            advice: structuredClone(advice),
            signal: controller.signal,
          }),
          timeout,
        ]);
        const parsed =
          binding.mode === 'gate'
            ? GateOutput.safeParse(output)
            : ObservationOutput.safeParse(output);
        const gate =
          parsed.success && binding.mode === 'gate'
            ? GateOutput.parse(parsed.data).decision
            : undefined;
        if (
          !parsed.success ||
          (gate !== undefined &&
            !policyOperationDefinition(input.proposal.operation).points.gateResults.includes(gate))
        )
          outcome = 'malformed';
        else if (!input.stillCurrent()) outcome = 'stale';
        else {
          outcome = 'completed';
          output = parsed.data;
          if (binding.mode === 'gate') {
            const gate = GateOutput.parse(parsed.data).decision;
            result = gate === 'escalate' ? 'require_escalation' : gate;
          } else {
            result = 'not_applicable';
          }
        }
      } catch (error) {
        outcome = error instanceof ParticipantTimeout ? 'timeout' : 'error';
      } finally {
        if (timer) clearTimeout(timer);
        circuit.probing = false;
      }
      if (outcome === 'completed') {
        circuit.failures = 0;
        circuit.retryAt = 0;
      } else {
        circuit.failures += 1;
        if (circuit.failures >= binding.circuit.failures)
          circuit.retryAt = Date.now() + binding.circuit.recoveryAfterMs;
      }
    }
    if (authorityError) result = 'error';
    const subject = agent
      ? {
          ...input.proposal.subject,
          principal: { kind: 'agent' as const, id: agent.agentId },
          // E10 preserves the requester separately from the reviewer's accountability chain.
          onBehalfOf:
            input.proposal.subject.principal.kind === 'human'
              ? input.proposal.subject.principal.id
              : input.proposal.subject.onBehalfOf,
          actor: {
            kind: 'agent' as const,
            id: agent.agentId,
            responsibleUserId: agent.responsibleHumanId,
          },
          responsibleHumanId: agent.responsibleHumanId,
        }
      : input.proposal.subject;
    const invocation: PolicyInvocationV1 = {
      binding: bindingRef,
      operation: binding.operation,
      stage: binding.stage,
      mode: binding.mode,
      policyRevision,
      authorizationRevision: input.authorizationRevision,
      proposalDigest,
      subject,
      participant: { id: binding.participant.id, version: binding.participant.version },
      inputDigest: policyDigest({ proposal: input.proposal, advice }),
      outputDigest: outcome === 'completed' ? policyDigest(output) : null,
      outcome,
      startedAt,
      completedAt: new Date().toISOString(),
      capabilityCallId: input.proposal.capabilityCallId,
    };
    if (binding.mode === 'gate') {
      const decisionId = allocateEntityId('pd');
      await recordProductPermissionDecision({
        ...decisionInput(input, policyRevision),
        // Participant evidence cannot claim the approved command's final authorizer link.
        approvalId: null,
        ...(agent
          ? {
              subjectSummary: {
                principal: subject.principal,
                responsibleHumanId: subject.responsibleHumanId,
              },
              auditActor: subject.actor,
              auditDelegatedBy: resolveDelegatedBy({ kind: 'direct', actor: subject.actor }),
            }
          : {}),
        decisionId,
        result,
        reasonCode:
          outcome !== 'completed'
            ? 'participant_unavailable'
            : result === 'deny'
              ? 'prohibited'
              : result === 'require_escalation'
                ? 'require_approval'
                : 'granted',
        policyInvocation: invocation,
        evaluatedRules: buildPolicyEvaluatedRules([
          {
            document: input.documentScope,
            statementId: binding.id,
            digest: effectivePolicyStatementDigest(binding, input.document),
            role: 'decided',
          },
        ]),
        mediation: {
          operation: binding.operation,
          stage: binding.stage,
          authorizationRevision: input.authorizationRevision,
          proposalDigest,
          subject,
          role: 'gate',
          binding: bindingRef,
          invocations: [],
          consumedStatements: [],
        },
      });
      return { reference: { kind: 'decision', id: decisionId }, result };
    }
    const auditEventId = allocateEntityId('aud');
    const auditInput = {
      auditEventId,
      actor: input.proposal.subject.actor,
      ...(input.auditDelegatedBy && input.proposal.subject.actor.kind !== 'user'
        ? { delegatedBy: input.auditDelegatedBy }
        : {}),
      category: 'system' as const,
      action: 'policy.participant' as const,
      ...(input.proposal.capabilityCallId
        ? { capabilityCallId: input.proposal.capabilityCallId }
        : {}),
      ...(input.proposal.subject.process
        ? {
            threadId: input.proposal.subject.process.threadId,
            turnId: input.proposal.subject.process.turnId,
          }
        : {}),
      policyInvocation: invocation,
      outcome: outcome === 'completed' ? ('succeeded' as const) : ('failed' as const),
      summary: `Policy participant ${binding.id}: ${outcome}.`,
    };
    if (input.userDb) {
      await recordUserAuditEvent(input.userDb.dataRoot, input.userDb.userId, auditInput);
    } else {
      await recordWorkspaceAuditEvent(input.workspaceDb.dataRoot, {
        ...auditInput,
        workspaceId: input.workspaceDb.workspaceId,
      });
    }
    return {
      reference: { kind: 'audit', id: auditEventId },
      result,
    };
  }
}

/** Both deciding and completed points must match the actual database before disclosure. */
function assertInterceptionOwner(input: InterceptionInput): void {
  if ((input.userDb !== undefined) === (input.workspaceDb !== undefined))
    throw new Error('Policy resource database owner is unavailable.');
  if (input.userDb && input.userDb.scope !== 'user')
    throw new Error('Policy resource database owner is unavailable.');
  const matches = input.userDb
    ? input.proposal.workspaceId === null &&
      policyResourceUser(input.proposal.resource) === input.userDb.userId
    : input.workspaceDb.scope === 'workspace' &&
      input.workspaceDb.workspaceId === input.proposal.workspaceId &&
      policyResourceWorkspace(input.proposal.resource) === input.proposal.workspaceId;
  if (!matches) throw new Error('Policy resource database owner is unavailable.');
}

class ParticipantTimeout extends Error {}

/** Existing closed precedence; a neutral participant never supplies missing authority. */
function combineResults(results: readonly PermissionDecisionResult[]): PermissionDecisionResult {
  const applicable = results.some((value) => value !== 'not_applicable')
    ? results.filter((value) => value !== 'not_applicable')
    : results;
  return (
    (
      [
        'error',
        'deny',
        'require_escalation',
        'require_approval',
        'defer',
        'not_applicable',
        'allow',
      ] as const
    ).find((value) => applicable.includes(value)) ?? 'not_applicable'
  );
}

function decisionInput(input: InterceptionInput, policyRevision: string) {
  return {
    ...(input.userDb
      ? { userDb: input.userDb, workspaceId: null, ownerScope: 'user' as const }
      : {
          workspaceDb: input.workspaceDb,
          workspaceId: input.workspaceDb.workspaceId,
          ownerScope: 'workspace' as const,
        }),
    action: policyOperationDefinition(input.proposal.operation).policyOperation,
    enforcementPoint: `${input.proposal.operation}@decide`,
    policyEngineVersion: 'nanocore-policy:v1',
    policySnapshotId: policyRevision,
    ...(input.decisionLineage ? { approvalId: input.decisionLineage.approvalId } : {}),
    subjectSummary: {
      principal: input.proposal.subject.principal,
      responsibleHumanId: input.proposal.subject.responsibleHumanId,
    },
    resourceSummary: input.resourceSummary ?? input.proposal.resource,
    contextSummary: {
      capabilityCallId: input.proposal.capabilityCallId,
      ...input.contextSummary,
      ...(input.decisionLineage ? { requestId: input.decisionLineage.requestId } : {}),
      threadId: input.proposal.subject.process?.threadId ?? input.contextSummary?.threadId,
      turnId: input.proposal.subject.process?.turnId ?? input.contextSummary?.turnId,
      ...(input.humanApproval
        ? {
            humanApprovalRequestId: input.humanApproval.requestId,
            approvalSourceDecisionId: input.humanApproval.sourceDecisionId,
            humanApprovalDeciderId: input.humanApproval.deciderId,
          }
        : {}),
    },
    auditActor: input.humanApproval
      ? { kind: 'user' as const, id: input.humanApproval.deciderId }
      : input.proposal.subject.actor,
    ...(!input.humanApproval &&
    input.auditDelegatedBy &&
    input.proposal.subject.actor.kind !== 'user'
      ? { auditDelegatedBy: input.auditDelegatedBy }
      : {}),
  };
}
