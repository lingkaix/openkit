import type { PolicyDecision } from '@openkit/policy-kernel';
import {
  allocateEntityId,
  PolicyAgentGateOutputV1Schema,
  type PolicyApprovalBindingV1Schema,
  type PolicyBindingV1,
  type PolicyDecisionV1,
  type PolicyDocumentV1,
  type PolicyInvocationV1,
  type PolicyPermissionV1Schema,
} from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import { z } from 'zod';
import { prepareAuditEvent } from '../audit-events.js';
import {
  evaluateProductAuthorization,
  isCurrentServerPolicyAuthor,
} from '../auth/operation-authorizer.js';
import type { ThreadVisibilityReadPort } from '../auth/thread-visibility.js';
import type { GatewayDecisionAction, GatewayDecisionResult } from '../llm/gateway-decision.js';
import { requireNativeCoordinatorGoal } from '../runtime/goal-owner.js';
import type { GoalTaskPolicyReadPort } from '../runtime/goal-task-policy-context.js';
import { readVaultRequesterAuthority } from '../runtime/worker-credential-authority.js';
import type { SchedulerExecutionLineage } from '../scheduler-records.js';
import { getControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import type { CoreDb, WorkspaceDb } from '../storage/db.js';
import type { PermissionDecisionResult } from '../storage/schema/permission-decisions.js';
import type { UserScope } from '../storage/user-memory-records.js';
import type { VaultBindingRequester } from '../storage/vault-native-codecs.js';
import { readAdmittedPolicyDocument } from './configuration.js';
import { createGoalTaskPolicyService } from './goal-task-policy.js';
import {
  type PolicyUseDecision,
  type RecordProductPermissionDecisionInput,
  readPolicyStatementUseCount,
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
import { compilePolicyGraph } from './workspace-access.js';

const GateOutput = z.object({ decision: z.enum(['allow', 'deny', 'escalate']) }).strict();
const ObservationOutput = z.object({ observed: z.literal(true) }).strict();
/** Closed S11 result; its native probability and bridge confidence are distinct evidence. */
const SecurityReviewOutput: z.ZodType<GatewayDecisionResult> = z
  .object({
    decision: z.enum(['allow', 'block', 'escalate']),
    reasonCode: z.enum(['no_objection', 'policy_risk', 'insufficient_evidence', 'review_failed']),
    metric: z.discriminatedUnion('kind', [
      z
        .object({
          kind: z.literal('native_probability'),
          allowProbability: z.number().min(0).max(1),
          confidence: z.number().min(0).max(1),
        })
        .strict(),
      z
        .object({
          kind: z.literal('bridge_confidence'),
          confidence: z.number().min(0).max(1),
        })
        .strict(),
      z
        .object({
          kind: z.literal('failure'),
          code: z.enum([
            'invalid_input',
            'unsupported',
            'unavailable',
            'refusal',
            'incomplete',
            'invalid_output',
            'timeout',
            'cancelled',
            'usage_unavailable',
          ]),
        })
        .strict(),
    ]),
    usageRecordIds: z.array(z.string().min(1)),
    capabilityCallId: z.string().min(1),
    route: z
      .object({
        logicalModelId: z.string().min(1),
        routeId: z.string().min(1),
        mode: z.enum(['native', 'bridged']),
      })
      .strict(),
  })
  .strict()
  .refine((review) =>
    review.metric.kind === 'failure'
      ? review.decision === 'escalate' && review.reasonCode === 'review_failed'
      : review.reasonCode !== 'review_failed' &&
        review.route.mode === (review.metric.kind === 'native_probability' ? 'native' : 'bridged')
  );

/** A confident no-objection is neutral; only the final Kernel can authorize the effect. */
function securityReviewContribution(review: GatewayDecisionResult): PermissionDecisionResult {
  if (review.metric.kind === 'failure' || review.decision === 'escalate')
    return 'require_escalation';
  if (review.decision === 'block') return 'deny';
  const confidence =
    review.metric.kind === 'native_probability'
      ? review.metric.allowProbability
      : review.metric.confidence;
  return confidence >= 0.9 ? 'not_applicable' : 'require_escalation';
}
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
    readonly action?: GatewayDecisionAction;
    readonly deadline?: number;
  }): Promise<unknown>;
}

/** A single bounded native agent runner; optional selectors are useful for isolated transport fakes. */
export interface AgentPolicyParticipant {
  readonly id?: string;
  readonly version?: string;
  invoke: DeterministicPolicyParticipant['invoke'];
}

/** Current owner facts and existing durable owner used by the I16 pilot. */
interface InterceptionFacts {
  readonly document: PolicyDocumentV1;
  readonly proposal: PolicyProposal;
  /** Transient, native-source action only; never a retained summary or public operation input. */
  readonly securityReviewAction?: GatewayDecisionAction;
  readonly authorizationRevision: string;
  /** Current conditions selected by the operation's existing resource owner. */
  readonly permissions?: readonly z.infer<typeof PolicyPermissionV1Schema>[];
  /** Explicit safe evidence projections retained by the existing decision owner. */
  readonly resourceSummary?: Readonly<Record<string, unknown>>;
  readonly contextSummary?: Readonly<Record<string, unknown>>;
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
    | { readonly workspaceDb: WorkspaceDb; readonly userDb?: never }
    | { readonly userDb: UserScope; readonly workspaceDb?: never }
  );

/** A final allow is permission to attempt the effect, not an effect result. */
export interface InterceptionDecision {
  readonly result: PermissionDecisionResult;
  readonly decisionId: string;
  readonly proposalDigest: string;
  readonly policyRevision: string;
  readonly authorizationRevision: string;
  /** Present only for the current Goal Task association gap, never a human/participant refusal. */
  readonly escalation?: GoalTaskAccessResult['escalation'];
}

/** Bounded process-local availability state; restart never replays participant work. */
export class PolicyInterception {
  private readonly circuits = new Map<
    string,
    { failures: number; retryAt: number; probing: boolean }
  >();

  constructor(
    private readonly participant?: DeterministicPolicyParticipant,
    private readonly agentParticipant?: AgentPolicyParticipant
  ) {}

  /** Resource availability only: an open group supplies no caller or Kernel authority. */
  static isExposureAvailable(input: {
    readonly coreDb: CoreDb | undefined;
    readonly policy: unknown;
    readonly exposure:
      | { readonly kind: 'switchable'; readonly owner: string; readonly group: string }
      | { readonly kind: 'independent'; readonly owner: string }
      | undefined;
  }): boolean {
    const exposure = input.exposure;
    if (!exposure?.owner.trim()) throw new Error('Operation exposure owner is unavailable.');
    if (exposure.kind === 'independent') return true;
    if (exposure.kind !== 'switchable' || !exposure.group.trim())
      throw new Error('Operation exposure group is unavailable.');
    const document = validatePolicyDocument(input.policy ?? EMPTY_POLICY_DOCUMENT);
    const { policy } = compilePolicyGraph({ exposure: { group: exposure.group, document } });
    if (!policy.prohibitions?.length) return true;
    // A control's author identifies its native admission, not the evaluated caller.
    // Losing that author's current authority never restores shared availability.
    if (input.coreDb) readAdmittedPolicyDocument(input.coreDb, document);
    return false;
  }

  /** Native requested conversation only; fixed activation adds a required, narrowing Kernel class. */
  static isConversationAvailable(input: {
    readonly coreDb: CoreDb | undefined;
    readonly policy: unknown;
    readonly store: Pick<ThreadVisibilityReadPort, 'getThread'>;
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
        now: now.getTime(),
        authorCurrent: (id) => isCurrentServerPolicyAuthor(input.coreDb!, id),
      }
    );
    if (decision.effect !== 'allow') return false;
    // File presence is not human admission. Only the original confirmed native change enables it.
    readAdmittedPolicyDocument(input.coreDb, document);
    return true;
  }

  /** Repeats the actual caller, Coordinator and optional Task composition for all governed Vault operations. */
  static readVaultAuthority(input: {
    readonly coreDb: CoreDb;
    readonly store: GoalTaskPolicyReadPort;
    readonly workspaceDb: WorkspaceDb;
    readonly workspaceId: string;
    readonly requester: VaultBindingRequester;
    readonly coordinator: Parameters<typeof requireNativeCoordinatorGoal>[1] | null;
    readonly worker: {
      readonly lineage: SchedulerExecutionLineage;
      readonly goalLinked: boolean;
    } | null;
    readonly subject: PolicyProposal['subject'];
    readonly resource: PolicyProposal['resource'];
    readonly operation: string;
    readonly mutating: boolean;
    readonly taskPolicy:
      | Pick<ReturnType<typeof createGoalTaskPolicyService>, 'evaluateTask' | 'readTaskDecision'>
      | null
      | undefined;
    readonly decision?: PolicyUseDecision;
  }): {
    kernel: PolicyDecision;
    goal: GoalTaskAccessResult | null;
    revision: string;
    authorizationUses: InterceptionInput['authorizationUses'];
    callerRevision: string;
    coordinator: ReturnType<typeof requireNativeCoordinatorGoal> | null;
  } {
    const evaluated = readVaultRequesterAuthority(
      input.coreDb,
      input.workspaceId,
      input.requester,
      input.operation,
      input.mutating
    );
    const currentCoordinator = input.coordinator
      ? requireNativeCoordinatorGoal(input.workspaceDb, input.coordinator)
      : null;
    const goalInput = input.worker
      ? {
          workspaceDb: input.workspaceDb,
          lineage: input.worker.lineage,
          subject: input.subject,
          operation: input.operation,
          resource: input.resource,
          humanKernel: evaluated.decision,
        }
      : null;
    const taskPolicy =
      input.worker && !input.worker.goalLinked && input.subject.principal.kind === 'agent'
        ? createGoalTaskPolicyService({ coreDb: input.coreDb, store: input.store })
        : input.taskPolicy;
    let goal: GoalTaskAccessResult | null = null;
    let authorizationUses: InterceptionInput['authorizationUses'] = [];
    if (taskPolicy && goalInput) {
      if (input.decision)
        goal = taskPolicy.readTaskDecision({ ...goalInput, decision: input.decision });
      else {
        const evaluatedTask = taskPolicy.evaluateTask(goalInput);
        goal = evaluatedTask;
        authorizationUses = evaluatedTask?.authorizationUses ?? [];
      }
    }
    if (
      input.worker &&
      (input.worker.goalLinked || input.subject.principal.kind === 'agent') &&
      !goal
    )
      throw new Error('Current Goal Task authority is unavailable.');
    return {
      kernel: goal?.kernel ?? evaluated.decision,
      goal,
      revision: policyDigest({
        caller: evaluated,
        goalTask: goal?.authorizationRevision ?? null,
        coordinator: currentCoordinator,
      }),
      authorizationUses,
      callerRevision: policyDigest(evaluated),
      coordinator: currentCoordinator,
    };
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
        policyDigest(current) !== statement.digest ||
        current.lifetime.uses !== limit
      )
        throw new Error('Finite authorization must match the current Policy statement and limit.');
    }
    const bindings = selectPolicyBindings({ ...input, stage: 'decide', now: Date.now() });
    const invocations: InvocationReference[] = [];
    const advice: unknown[] = [];
    const results: PermissionDecisionResult[] = [];
    const used: PolicyBindingV1[] = [];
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
      policyRevision,
      proposalDigest,
      humanApproved,
    };
  }

  /** Runs the supported pilot modes and retains evidence before releasing a result. */
  async decide(input: InterceptionInput): Promise<InterceptionDecision> {
    const prepared = this.prepareDecision(input);
    const { bindings, advice, invocations, results, used, humanApproved } = prepared;
    const { policyRevision, proposalDigest } = prepared;
    for (const binding of bindings.filter((value) => value.mode === 'gate')) {
      if (binding.lifetime.uses !== undefined) {
        const reference = { id: binding.id, digest: policyDigest(binding) };
        let count: number;
        if (input.userDb) {
          const result = await getControlStoreWorkerClient().readUserSnapshot(
            input.userDb.dataRoot,
            input.userDb.userId,
            'user.statement-uses',
            [reference]
          );
          if (result.state !== 'ready' || !input.stillCurrent())
            throw new Error('Policy statement authority is unavailable.');
          count = result.value;
        } else count = readPolicyStatementUseCount(input.workspaceDb, reference);
        if (count >= binding.lifetime.uses) continue;
      }
      const evaluated = await this.invoke(input, binding, advice, policyRevision, proposalDigest);
      invocations.push(evaluated.reference);
      if (binding.state === 'shadow') continue;
      used.push(binding);
      results.push(
        evaluated.result === 'require_escalation' && humanApproved
          ? 'not_applicable'
          : evaluated.result
      );
    }
    const preparedDecision = this.prepareFinalDecision(input, prepared);
    await recordProductPermissionDecision(preparedDecision.record);
    return preparedDecision.decision;
  }

  /** Prepares a participant-free decision for the native admission tuple without writing. */
  prepareSynchronousDecision(input: InterceptionInput) {
    const prepared = this.prepareDecision(input);
    if (prepared.bindings.some((binding) => binding.mode !== 'observe')) return undefined;
    return this.prepareFinalDecision(input, prepared);
  }

  /** Prepares current Kernel facts; the native owner decides finite-use consumption and Audit. */
  private prepareFinalDecision(
    input: InterceptionInput,
    prepared: ReturnType<PolicyInterception['prepareDecision']>
  ): {
    readonly record: RecordProductPermissionDecisionInput<UserScope>;
    readonly decision: InterceptionDecision;
  } {
    const { results, used, advice, policyRevision, proposalDigest, invocations } = prepared;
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
                    statement: { id: binding.id, digest: policyDigest(binding) },
                    limit: binding.lifetime.uses!,
                  })),
              ].map((value) => [value.statement.id, value])
            ).values(),
          ]
        : [];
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
    return {
      record,
      decision: {
        result,
        decisionId,
        proposalDigest,
        policyRevision,
        authorizationRevision: input.authorizationRevision,
        ...(result === 'require_escalation' && escalation ? { escalation } : {}),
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
    const bindingRef = { id: binding.id, digest: policyDigest(binding) };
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
          policyScopeIncludesProposal(
            binding.inputDisclosure,
            input.proposal,
            binding.mode === 'gate'
          ) && input.participantAuthorized(binding);
    } catch {
      authorityError = true;
    }
    const participant =
      binding.participant.kind === 'agent' ? this.agentParticipant : this.participant;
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
      (binding.participant.kind === 'agent' ||
        (participant.id === binding.participant.id &&
          participant.version === binding.participant.version)) &&
      (participant.id === undefined || participant.id === binding.participant.id) &&
      (participant.version === undefined || participant.version === binding.participant.version)
    ) {
      const securityReview =
        binding.mode === 'gate' &&
        binding.participant.kind === 'agent' &&
        binding.participant.id === 'security-review';
      const controller = new AbortController();
      // E9's invocation budget is independent of a generic binding's longer requested timeout.
      const timeoutMs =
        binding.participant.kind === 'agent' && binding.participant.id === 'security-review'
          ? Math.min(binding.timeoutMs, 2_000)
          : binding.timeoutMs;
      const deadline = Date.parse(startedAt) + timeoutMs;
      let timer: ReturnType<typeof setTimeout> | undefined;
      circuit.probing = circuit.retryAt > 0;
      this.circuits.set(key, circuit);
      try {
        if (securityReview && Date.now() >= deadline) throw new ParticipantTimeout();
        const timeout = new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => {
              controller.abort();
              reject(new ParticipantTimeout());
            },
            securityReview ? Math.max(0, deadline - Date.now()) : timeoutMs
          );
        });
        output = await Promise.race([
          participant.invoke({
            binding: structuredClone(binding),
            proposal: structuredClone(input.proposal),
            advice: structuredClone(advice),
            signal: controller.signal,
            ...(securityReview
              ? {
                  deadline,
                  ...(input.securityReviewAction
                    ? { action: structuredClone(input.securityReviewAction) }
                    : {}),
                }
              : {}),
          }),
          timeout,
        ]);
        if (securityReview && Date.now() >= deadline) throw new ParticipantTimeout();
        const parsed =
          binding.mode === 'gate'
            ? (securityReview
                ? SecurityReviewOutput
                : binding.participant.kind === 'agent'
                  ? PolicyAgentGateOutputV1Schema
                  : GateOutput
              ).safeParse(output)
            : ObservationOutput.safeParse(output);
        const review =
          securityReview && parsed.success ? SecurityReviewOutput.parse(parsed.data) : undefined;
        const gate =
          parsed.success && binding.mode === 'gate'
            ? review
              ? review.decision === 'block'
                ? 'deny'
                : review.decision
              : binding.participant.kind === 'agent'
                ? PolicyAgentGateOutputV1Schema.parse(parsed.data).decision
                : GateOutput.parse(parsed.data).decision
            : undefined;
        if (
          !parsed.success ||
          (gate !== undefined &&
            !policyOperationDefinition(input.proposal.operation).points.gateResults.includes(gate))
        )
          outcome = 'malformed';
        else if (!input.stillCurrent()) outcome = 'stale';
        else {
          if (binding.participant.kind === 'agent') {
            try {
              agent = readPolicyAgentPrincipal({
                ...input,
                participant: binding.participant,
                operation: policyOperationDefinition(input.proposal.operation).policyOperation,
                now: Date.now(),
              });
              if (!input.participantAuthorized(binding))
                throw new Error('Agent disclosure authority changed.');
            } catch (cause) {
              authorityError = true;
              throw new Error('Agent authority changed during review.', { cause });
            }
          }
          outcome = 'completed';
          output = parsed.data;
          if (binding.mode === 'gate') {
            if (review) result = securityReviewContribution(review);
            else {
              const gate =
                binding.participant.kind === 'agent'
                  ? PolicyAgentGateOutputV1Schema.parse(parsed.data).decision
                  : GateOutput.parse(parsed.data).decision;
              result = gate === 'escalate' ? 'require_escalation' : gate;
            }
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
    const event = {
      ...prepareAuditEvent({
        workspaceId: input.proposal.workspaceId,
        auditEventId,
        actor: input.proposal.subject.actor,
        category: 'system',
        action: 'policy.participant',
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
        outcome: outcome === 'completed' ? 'succeeded' : 'failed',
        summary: `Policy participant ${binding.id}: ${outcome}.`,
      }),
      action: 'policy.participant' as const,
    };
    if (input.userDb) {
      await getControlStoreWorkerClient().userCapability(input.userDb, {
        kind: 'user-participant-audit',
        userId: input.userDb.userId,
        event: { ...event, workspaceId: null },
      });
    } else {
      await getControlStoreWorkerClient().workspaceCapability(input.workspaceDb, {
        kind: 'participant-audit',
        workspaceId: input.workspaceDb.workspaceId,
        event,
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
  };
}
