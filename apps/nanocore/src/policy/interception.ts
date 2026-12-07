import { isDeepStrictEqual } from 'node:util';
import { isMainThread } from 'node:worker_threads';
import {
  type RuntimeConfigFileReadResponse,
  VAULT_OPERATION_DEFINITIONS,
} from '@openkit/app-api-schemas';
import { type AgentEnvironmentPackage, WorkspaceConfigSchema } from '@openkit/config-schema';
import type { PolicyDecision } from '@openkit/policy-kernel';
import {
  allocateEntityId,
  isSealedTurnTerminal,
  POLICY_OPERATION_REFERENCE_INPUT_V1,
  PolicyAgentGateOutputV1Schema,
  type PolicyApprovalBindingV1Schema,
  type PolicyBindingV1,
  type PolicyDecisionV1,
  type PolicyDocumentV1,
  type PolicyInvocationV1,
  type PolicyPermissionV1Schema,
  PolicySubjectV1Schema,
  responsibleUserIdForActor,
  ThreadSchema,
} from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import { z } from 'zod';
import { prepareAuditEvent } from '../audit-events.js';
import {
  currentScheduledTurnWorkspaceAuthority,
  currentWorkerLineageWorkspaceAuthority,
  currentWorkspaceAuthority,
  evaluateCoreConfirmedLoginQuarantine,
  evaluateProductAuthorization,
  isCurrentServerPolicyAuthor,
  readCurrentWorkspacePolicy,
} from '../auth/operation-authorizer.js';
import {
  canDiscloseThreadToAudience,
  isThreadVisible,
  type ThreadVisibilityReadPort,
} from '../auth/thread-visibility.js';
import { parseJsoncObject } from '../config/jsonc.js';
import { RuntimeConfigFileServiceError } from '../config/runtime-config-files.js';
import type { GatewayDecisionAction, GatewayDecisionResult } from '../llm/gateway-decision.js';
import type { requireAgentEnvironmentPackageSnapshot } from '../runtime/aep-snapshot-ledger.js';
import { GoalCommandError } from '../runtime/goal-error.js';
import { requireNativeCoordinatorGoal } from '../runtime/goal-owner.js';
import {
  type GoalTaskPolicyReadPort,
  readGoalTaskPolicyContext,
} from '../runtime/goal-task-policy-context.js';
import type { NanoHostEnvironmentRead } from '../runtime/native-environment.js';
import { readVaultRequesterAuthority } from '../runtime/worker-credential-authority.js';
import { getWorkerStorageBindingForSandbox } from '../runtime/worker-storage-binding-records.js';
import type { SchedulerExecutionLineage } from '../scheduler-records.js';
import {
  ControlProductPreconditionError,
  readProduct,
} from '../storage/control-store-product-records.js';
import {
  getControlStoreWorkerClient,
  nativeUserDatabasePath,
} from '../storage/control-store-worker-client.js';
import type { ControlPolicyGrant } from '../storage/control-store-worker-protocol.js';
import type { CoreDb, UserDb, WorkspaceDb } from '../storage/db.js';
import { requireNanoHostObservation } from '../storage/nanohost-observation.js';
import type { PermissionDecisionResult } from '../storage/schema/permission-decisions.js';
import type {
  ControlVaultInput,
  VaultBindingPolicyProof,
  VaultBindingRequester,
} from '../storage/vault-native-codecs.js';
import { readAdmittedPolicyDocument } from './configuration.js';
import { createGoalDomainPolicyService } from './goal-domains.js';
import { createGoalTaskPolicyService } from './goal-task-policy.js';
import {
  type PolicyUseDecision,
  policyStatementUsedByDecision,
  type RecordProductPermissionDecisionInput,
  readPolicyStatementUseCount,
  recordProductPermissionDecision,
} from './permission-decisions.js';
import { readAuditEventRowV1, readPermissionDecisionRowV1 } from './retained-records-v1.js';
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
  readonly authorizationUses?: RecordProductPermissionDecisionInput['uses'];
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
    | { readonly userDb: UserDb; readonly workspaceDb?: never }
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

  /** Rechecks current human and process restrictions without opening a new Login use or Policy decision. */
  allowsRoutineLoginClose(input: {
    readonly coreDb: CoreDb;
    readonly pkg: AgentEnvironmentPackage;
    readonly store: Pick<GoalTaskPolicyReadPort, 'getTurn'>;
    readonly serverDocument: unknown;
    readonly workspaceDocument: unknown;
  }): boolean {
    const { coreDb, pkg, store } = input;
    const { scope } = pkg;
    const userId = responsibleUserIdForActor(scope.triggerActor);
    if (!userId) return false;
    const server = readAdmittedPolicyDocument(coreDb, input.serverDocument);
    const workspace = readCurrentWorkspacePolicy({
      coreDb,
      workspaceId: scope.workspaceId,
      policy: input.workspaceDocument ?? EMPTY_POLICY_DOCUMENT,
    });
    const now = Date.now();
    const subject = PolicySubjectV1Schema.parse({
      principal: { kind: 'human', id: userId },
      onBehalfOf: null,
      actor: { kind: 'agent', id: pkg.agent.agentId, responsibleUserId: userId },
      responsibleHumanId: userId,
      credentialKind: 'worker-package',
      process: { workspaceId: scope.workspaceId, threadId: scope.threadId, turnId: scope.turnId },
    });
    return [server, workspace].every(
      (document) =>
        currentWorkerLineageWorkspaceAuthority(
          coreDb,
          { ...scope, packageSnapshotId: pkg.snapshotId },
          'vault.use',
          true,
          {
            policy: {
              document,
              now,
              subject,
              authorCurrent: (id) =>
                document === server
                  ? isCurrentServerPolicyAuthor(coreDb, id)
                  : !!currentWorkspaceAuthority(
                      coreDb,
                      scope.workspaceId,
                      { kind: 'user', id },
                      'vault.use',
                      true,
                      undefined,
                      { retainedPolicyAuthor: true }
                    ),
              anchorCurrent: (anchor) => {
                if (anchor.owner.kind === 'server')
                  return anchor.kind === 'server' && anchor.id === 'server';
                if (
                  anchor.owner.kind !== 'workspace' ||
                  anchor.owner.workspaceId !== scope.workspaceId
                )
                  return false;
                if (anchor.kind === 'workspace') return anchor.id === scope.workspaceId;
                return (
                  anchor.kind === 'turn' &&
                  !isSealedTurnTerminal(
                    store.getTurn(scope.workspaceId, scope.threadId, anchor.id).status
                  )
                );
              },
            },
          }
        ) !== null
    );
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
  static assertVaultStorageAudience(
    coreDb: CoreDb,
    db: WorkspaceDb,
    pkg: AgentEnvironmentPackage,
    document: PolicyDocumentV1,
    readNanoHost?: NanoHostEnvironmentRead
  ): void {
    const workspaceId = pkg.scope.workspaceId;
    const userId = responsibleUserIdForActor(pkg.scope.triggerActor);
    const lineage = { ...pkg.scope, packageSnapshotId: pkg.snapshotId };
    if (
      !currentScheduledTurnWorkspaceAuthority(coreDb, lineage, 'runtime.launch', true) ||
      !currentWorkerLineageWorkspaceAuthority(coreDb, lineage, 'runtime.launch', true)
    )
      throw new ControlProductPreconditionError();
    if (!isMainThread && !readNanoHost) throw new ControlProductPreconditionError();
    const storage = requireNanoHostObservation(
      coreDb,
      (sqlite) => {
        const rows = sqlite
          .prepare(`SELECT s.sandbox_binding_ref AS bindingRef FROM agent_session_runtime_bindings b
      JOIN harness_instance_records h ON h.harness_instance_id=b.harness_instance_id
      JOIN sandbox_runtime_records s ON s.sandbox_runtime_id=h.sandbox_runtime_id
      WHERE b.workspace_id=? AND b.thread_id=? AND b.agent_session_id=?`)
          .all(workspaceId, pkg.scope.threadId, pkg.scope.agentSessionId);
        const row = rows.length === 1 ? z.object({ bindingRef: z.string() }).parse(rows[0]) : null;
        return row
          ? getWorkerStorageBindingForSandbox({ sqlite }, { sandboxBindingRef: row.bindingRef })
          : null;
      },
      readNanoHost
    );
    const workspace = readProduct(
      db.sqlite,
      { kind: 'workspace', workspaceId },
      'workspace',
      workspaceId
    );
    if (!userId || !storage || !workspace || db.workspaceId !== workspaceId)
      throw new ControlProductPreconditionError();
    const target = readProduct(
      db.sqlite,
      { kind: 'workspace', workspaceId },
      'thread',
      pkg.scope.threadId
    )?.record as ReturnType<ThreadVisibilityReadPort['getThread']> | undefined;
    const owner = {
      personalWorkspaceCore: coreDb,
      getDataRoot: () => coreDb.dataRoot,
      getWorkspace: () => workspace.record as ReturnType<ThreadVisibilityReadPort['getWorkspace']>,
      getThread(id: string, threadId: string) {
        if (id !== workspaceId) throw new ControlProductPreconditionError();
        return ThreadSchema.parse(
          readProduct(db.sqlite, { kind: 'workspace', workspaceId }, 'thread', threadId)?.record
        );
      },
      getWorkspaceResourceAccess(id: string) {
        if (id !== workspaceId) throw new ControlProductPreconditionError();
        return readCurrentWorkspacePolicy({ coreDb, workspaceId, policy: document });
      },
    };
    for (const contributor of storage.contributors) {
      const thread = readProduct(
        db.sqlite,
        { kind: 'workspace', workspaceId },
        'thread',
        contributor.threadId
      )?.record as ReturnType<ThreadVisibilityReadPort['getThread']> | undefined;
      if (
        contributor.workspaceId !== workspaceId ||
        contributor.responsibleUserId !== userId ||
        !thread ||
        !target ||
        !isThreadVisible(owner, thread, userId, false, 'thread.read', {
          kind: 'agent',
          userId,
          agentId: pkg.agent.agentId,
          processId: pkg.scope.agentSessionId,
        }) ||
        !canDiscloseThreadToAudience(owner, thread, target)
      )
        throw new ControlProductPreconditionError();
    }
  }

  /** Reads the original Login intent before native physical preparation, without granting an effect. */
  static readVaultBindingIntent(
    kind:
      | 'reference-advance'
      | 'receipt-create'
      | 'reference-login-state'
      | 'thread-login-activate',
    binding: NonNullable<
      Extract<ControlVaultInput, { kind: 'receipt-create' }>['record']['loginBinding']
    >
  ): { proof: VaultBindingPolicyProof; requester: VaultBindingRequester } {
    const proof = binding.policyProof;
    if (
      !proof ||
      (kind === 'thread-login-activate' && !binding.replacement) ||
      (kind === 'reference-login-state' && proof.caller.kind !== 'worker') ||
      binding.binding.declaration.visibility !== 'runtime-token' ||
      binding.binding.declaration.consumer !== 'codex-login'
    )
      throw new ControlProductPreconditionError();
    const consumer = binding.binding.consumer;
    const workspaceId = consumer.scope.workspaceId;
    const caller = proof.caller;
    const requester: VaultBindingRequester =
      caller.kind === 'worker'
        ? { kind: 'worker', actor: caller.actor, lineage: caller.lineage }
        : { kind: 'public', actor: caller.actor, actorRef: caller.actorRef };
    const proposal = proof.proposal;
    const originalVersion = proposal.inputAttributes.materialVersion;
    const refresh = binding.refreshContext;
    const replacement = binding.replacement;
    const successorOffset = kind === 'receipt-create' || kind === 'thread-login-activate' ? 1 : 0;
    // Delivery stages retain their original receipt; failed refresh remains at original X.
    if (
      typeof originalVersion !== 'number' ||
      !Number.isSafeInteger(originalVersion) ||
      originalVersion < 1 ||
      !Number.isSafeInteger(originalVersion + successorOffset) ||
      originalVersion + successorOffset !== binding.binding.materialVersion
    )
      throw new ControlProductPreconditionError();
    if (
      proof.proposal.operation !==
        (replacement ? 'vault.binding-replace' : 'vault.binding-deliver') ||
      proposal.workspaceId !== workspaceId ||
      binding.requester.workspaceId !== workspaceId ||
      !isDeepStrictEqual(requester, binding.requester.requester) ||
      proposal.resource.kind !== 'container' ||
      proposal.resource.container.kind !== 'workspace' ||
      proposal.resource.container.owner.kind !== 'workspace' ||
      proposal.resource.container.owner.workspaceId !== workspaceId ||
      proposal.resource.container.id !== workspaceId ||
      (proposal.inputReferences.replacementPreviousReceiptId ?? undefined) !==
        replacement?.previousReceiptId ||
      (proposal.inputReferences.replacementContextDigest ?? undefined) !==
        (replacement ? policyDigest(replacement) : undefined) ||
      (replacement &&
        (refresh !== undefined ||
          binding.previousReceiptId !== undefined ||
          caller.kind !== 'worker' ||
          replacement.context.leaseId !== binding.attemptId ||
          replacement.context.workspaceId !== workspaceId ||
          replacement.context.threadId !== consumer.scope.threadId ||
          replacement.context.turnId !== consumer.scope.turnId ||
          replacement.context.agentSessionId !== consumer.scope.agentSessionId ||
          replacement.context.packageSnapshotId !== consumer.snapshotId ||
          replacement.previousReceiptId === binding.receiptId ||
          replacement.clearedLogin.referenceId !== null)) ||
      proposal.inputReferences.planId !== binding.planId ||
      proposal.inputReferences.grantId !== binding.binding.declaration.vaultGrantId ||
      proposal.inputReferences.receiptId !== binding.receiptId ||
      (proposal.inputReferences.previousReceiptId ?? undefined) !== binding.previousReceiptId ||
      (binding.previousReceiptId !== undefined) !== (refresh !== undefined) ||
      (proposal.inputReferences.refreshContextDigest ?? undefined) !==
        (refresh ? policyDigest(refresh) : undefined) ||
      (refresh &&
        (caller.kind !== 'worker' ||
          typeof proposal.inputReferences.requestId !== 'string' ||
          binding.receiptId !== `receipt_${proposal.inputReferences.requestId}` ||
          binding.receiptId === binding.previousReceiptId ||
          refresh.leaseId !== binding.attemptId ||
          refresh.workspaceId !== workspaceId ||
          refresh.threadId !== consumer.scope.threadId ||
          refresh.turnId !== consumer.scope.turnId ||
          refresh.agentSessionId !== consumer.scope.agentSessionId ||
          refresh.packageSnapshotId !== consumer.snapshotId)) ||
      proposal.inputReferences.packageSnapshotId !== consumer.snapshotId ||
      proposal.inputAttributes.contract !== POLICY_OPERATION_REFERENCE_INPUT_V1 ||
      proposal.inputAttributes.format !== 'chatgptAuthTokens' ||
      proposal.inputAttributes.access !== 'access-token-only' ||
      proposal.inputAttributes.ephemeral !== true ||
      proposal.inputAttributes.outsideRetainedStorage !== true ||
      proposal.capabilityCallId !== null
    )
      throw new ControlProductPreconditionError();
    return { proof, requester };
  }

  /** Repeats Policy meaning from actual native read ports; never invokes participants or records another decision. */
  static assertVaultRead(input: {
    readonly coreDb: CoreDb;
    readonly workspaceDb: WorkspaceDb;
    readonly kind:
      | 'reference-advance'
      | 'receipt-create'
      | 'reference-login-state'
      | 'thread-login-activate';
    readonly binding: NonNullable<
      Extract<ControlVaultInput, { kind: 'receipt-create' }>['record']['loginBinding']
    >;
    readonly callerPackage:
      | ReturnType<typeof requireAgentEnvironmentPackageSnapshot>['snapshot']
      | null;
    readonly store: GoalTaskPolicyReadPort &
      Omit<ThreadVisibilityReadPort, 'getWorkspaceResourceAccess'> & {
        getTurnById(
          turnId: string
        ): Pick<
          ReturnType<GoalTaskPolicyReadPort['getTurnMetadata']>,
          'owner' | 'threadId' | 'status'
        >;
      };
    readonly sampled: {
      readonly server:
        | { readonly value: RuntimeConfigFileReadResponse }
        | { readonly error: unknown };
      readonly workspace:
        | { readonly value: RuntimeConfigFileReadResponse }
        | { readonly error: unknown };
    };
    /** Relevant identity from the actual active Core owner or this request's native grant, never allow. */
    readonly policyIdentity: ControlPolicyGrant['policy'];
    /** Actual owner User reader and distinct decision for the failed-refresh stage only. */
    readonly userDb?: UserDb;
    readonly quarantine?: Extract<
      Extract<ControlVaultInput, { kind: 'reference-login-state' }>['record'],
      { coreConfirmedQuarantine: unknown }
    >['coreConfirmedQuarantine'];
  }): void {
    const {
      coreDb: actualCore,
      workspaceDb,
      callerPackage,
      sampled,
      policyIdentity,
      binding,
    } = input;
    const { proof, requester } = PolicyInterception.readVaultBindingIntent(input.kind, binding);
    const consumer = binding.binding.consumer;
    const workspaceId = consumer.scope.workspaceId;
    const caller = proof.caller;
    const proposal = proof.proposal;
    if (policyIdentity.serverRevision !== policyDigest(proof.document))
      throw new ControlProductPreconditionError();
    if (policyIdentity.workspaceRevision !== null) {
      if (policyIdentity.workspaceRevision !== policyDigest(proof.workspaceDocument))
        throw new ControlProductPreconditionError();
    } else {
      if (policyDigest(proof.workspaceDocument) !== policyDigest(EMPTY_POLICY_DOCUMENT))
        throw new ControlProductPreconditionError();
      if ('error' in sampled.workspace) {
        if (
          !(sampled.workspace.error instanceof RuntimeConfigFileServiceError) ||
          sampled.workspace.error.code !== 'config_file_not_found'
        )
          throw sampled.workspace.error;
      } else {
        const authored = WorkspaceConfigSchema.parse(
          parseJsoncObject(sampled.workspace.value.content, sampled.workspace.value.file.id)
        );
        if ((authored.workspace.policy?.mediation ?? EMPTY_POLICY_DOCUMENT).statements.length)
          throw new ControlProductPreconditionError();
      }
    }
    readCurrentWorkspacePolicy({
      coreDb: actualCore,
      workspaceId,
      policy: proof.workspaceDocument,
    });
    const document = readAdmittedPolicyDocument(actualCore, proof.document);
    const original = PolicyInterception.originalVaultDecision(workspaceDb, proof);
    const store = {
      ...input.store,
      getWorkspaceResourceAccess(id: string) {
        if (id !== workspaceId) throw new ControlProductPreconditionError();
        return readCurrentWorkspacePolicy({
          coreDb: actualCore,
          workspaceId,
          policy: proof.workspaceDocument,
        });
      },
    };
    const context =
      caller.kind === 'worker'
        ? readGoalTaskPolicyContext({
            coreDb: actualCore,
            db: workspaceDb,
            store,
            lineage: caller.lineage,
          })
        : null;
    if (caller.kind === 'worker' && caller.goalLinked !== (context?.goalId != null))
      throw new ControlProductPreconditionError();
    const responsibleHumanId =
      context?.responsibleUserId ??
      responsibleUserIdForActor(caller.kind === 'worker' ? caller.actor : caller.actorRef);
    if (!responsibleHumanId) throw new ControlProductPreconditionError();
    const agentId =
      context?.agentId ??
      (caller.kind === 'coordinator' ? 'goal-coordinator' : callerPackage?.agent.agentId);
    const subject = PolicySubjectV1Schema.parse({
      principal: context
        ? { kind: 'agent', id: agentId }
        : { kind: 'human', id: responsibleHumanId },
      onBehalfOf: context && context.goalId === null ? responsibleHumanId : null,
      actor: agentId
        ? { kind: 'agent', id: agentId, responsibleUserId: responsibleHumanId }
        : caller.kind === 'worker'
          ? caller.actor
          : caller.actorRef,
      process:
        caller.kind === 'worker'
          ? {
              workspaceId: caller.lineage.workspaceId,
              threadId: caller.lineage.threadId,
              turnId: caller.lineage.turnId,
            }
          : caller.kind === 'coordinator'
            ? {
                workspaceId: caller.workspaceId,
                threadId: caller.threadId,
                turnId: caller.turnId,
              }
            : null,
      credentialKind: caller.kind === 'worker' ? 'worker-package' : caller.actor.kind,
      responsibleHumanId,
    });
    if (!isDeepStrictEqual(subject, proof.proposal.subject))
      throw new ControlProductPreconditionError();
    const domains = context?.goalId
      ? createGoalDomainPolicyService({
          mode: 'read',
          coreDb: actualCore,
          store,
          repositoryWorkspaceDb(id) {
            if (id !== workspaceId) throw new ControlProductPreconditionError();
            return workspaceDb;
          },
          files: {
            readFile(id) {
              if (id !== 'server.jsonc') throw new ControlProductPreconditionError();
              if ('error' in sampled.server) throw sampled.server.error;
              return structuredClone(sampled.server.value);
            },
          },
          currentPolicy: () => document,
        })
      : null;
    const coordinatorBinding =
      caller.kind === 'coordinator'
        ? {
            ...caller,
            actor: {
              kind: caller.actor.kind,
              userId: caller.actor.userId,
              ...(caller.actor.sessionId !== undefined
                ? { sessionId: caller.actor.sessionId }
                : {}),
              ...(caller.actor.tokenId !== undefined ? { tokenId: caller.actor.tokenId } : {}),
              ...(caller.actor.tokenScope !== undefined
                ? { tokenScope: caller.actor.tokenScope }
                : {}),
              ...(caller.actor.tokenWorkspaceIds !== undefined
                ? { tokenWorkspaceIds: caller.actor.tokenWorkspaceIds }
                : {}),
              ...(caller.actor.adminTokenId !== undefined
                ? { adminTokenId: caller.actor.adminTokenId }
                : {}),
            },
          }
        : null;
    const definition =
      VAULT_OPERATION_DEFINITIONS[
        binding.replacement ? 'vault.binding-replace' : 'vault.binding-deliver'
      ];
    let authority: ReturnType<typeof PolicyInterception.readVaultAuthority>;
    try {
      authority = PolicyInterception.readVaultAuthority({
        coreDb: actualCore,
        store,
        workspaceDb,
        workspaceId,
        requester,
        coordinator: coordinatorBinding,
        worker:
          caller.kind === 'worker'
            ? { lineage: caller.lineage, goalLinked: caller.goalLinked }
            : null,
        subject,
        resource: proposal.resource,
        operation: definition.policyOperation,
        mutating: definition.mutating,
        taskPolicy:
          context && domains
            ? createGoalTaskPolicyService({ coreDb: actualCore, store, domains })
            : null,
        decision: proof.decision,
      });
    } catch (error) {
      // Current Goal authority loss is a native precondition refusal, not an SQL failure.
      if (
        error instanceof GoalCommandError &&
        ['coordinator_authority_denied', 'goal_closed', 'not_found'].includes(error.code)
      )
        throw new ControlProductPreconditionError();
      throw error;
    }
    const coordinator = authority.coordinator;
    if (coordinator) {
      const target = readGoalTaskPolicyContext({
        coreDb: actualCore,
        db: workspaceDb,
        store,
        lineage: { ...consumer.scope, packageSnapshotId: consumer.snapshotId },
      });
      if (
        !target ||
        target.goalId !== coordinator.goalId ||
        target.planVersionId !== coordinator.activePlanVersionId ||
        target.responsibleUserId !== coordinator.responsibleUserId ||
        target.taskThreadId !== consumer.scope.threadId
      )
        throw new ControlProductPreconditionError();
    }
    if (
      (context && !authority.goal) ||
      authority.kernel.effect !== 'allow' ||
      authority.callerRevision !== binding.requester.revision ||
      authority.revision !== proof.decision.authorizationRevision
    )
      throw new ControlProductPreconditionError();
    const authorCurrent = (userId: string) =>
      !!currentWorkspaceAuthority(
        actualCore,
        workspaceId,
        { kind: 'user', id: userId },
        'vault.use',
        true,
        undefined,
        { retainedPolicyAuthor: true, dependencyFailure: 'throw', mutating: true }
      );
    const bindings = selectPolicyBindings({
      document,
      proposal,
      stage: 'decide',
      now: Date.now(),
      authorCurrent,
      anchorCurrent(anchor) {
        if (anchor.owner.kind !== 'workspace' || anchor.owner.workspaceId !== workspaceId)
          return false;
        if (anchor.kind === 'workspace') return anchor.id === workspaceId;
        return anchor.kind === 'turn' && !isSealedTurnTerminal(store.getTurnById(anchor.id).status);
      },
    });
    for (const reference of original.consumedStatements) {
      const statement = document.statements.find(
        (value) => value.id === reference.id && policyDigest(value) === reference.digest
      );
      if (
        !statement ||
        statement.state !== 'active' ||
        statement.lifetime.uses === undefined ||
        (statement.lifetime.notAfter && Date.parse(statement.lifetime.notAfter) <= Date.now()) ||
        !policyStatementUsedByDecision(workspaceDb, reference, proof.decision) ||
        readPolicyStatementUseCount(workspaceDb, reference) - 1 >= statement.lifetime.uses ||
        (statement.kind === 'binding' &&
          !bindings.some(
            (value) => value.id === statement.id && policyDigest(value) === reference.digest
          ))
      )
        throw new ControlProductPreconditionError();
    }
    if (input.kind === 'reference-login-state') {
      const { quarantine, userDb } = input;
      if (!quarantine || !userDb || !isDeepStrictEqual(quarantine.binding, binding))
        throw new ControlProductPreconditionError();
      PolicyInterception.assertLoginQuarantineDecision(actualCore, userDb, quarantine);
    }
  }

  /** Reads the distinct User decision without deciding, consuming or invoking Policy again. */
  private static assertLoginQuarantineDecision(
    coreDb: CoreDb,
    userDb: UserDb,
    authority: Extract<
      Extract<ControlVaultInput, { kind: 'reference-login-state' }>['record'],
      { coreConfirmedQuarantine: unknown }
    >['coreConfirmedQuarantine']
  ): void {
    const { binding, quarantine, failureClass } = authority;
    const originalProof = binding.policyProof;
    const selected = evaluateCoreConfirmedLoginQuarantine(coreDb, { binding, failureClass });
    const userId = selected.reference.userId;
    const proposal = quarantine.proposal;
    if (
      !userId ||
      userDb.scope !== 'user' ||
      userDb.userId !== userId ||
      userDb.dataRoot !== coreDb.dataRoot ||
      !userDb.sqlite.open ||
      proposal.operation !== 'vault.login-quarantine' ||
      proposal.workspaceId !== null ||
      proposal.capabilityCallId !== null ||
      proposal.resource.kind !== 'container' ||
      proposal.resource.container.kind !== 'user' ||
      proposal.resource.container.id !== userId ||
      proposal.resource.container.owner.kind !== 'user' ||
      proposal.resource.container.owner.userId !== userId ||
      !isDeepStrictEqual(proposal.subject, originalProof.proposal.subject) ||
      proposal.inputReferences.referenceId !== selected.reference.referenceId ||
      proposal.inputReferences.grantId !== selected.grant.grantId ||
      proposal.inputReferences.bindingDecisionId !== originalProof.decision.decisionId ||
      proposal.inputAttributes.contract !== POLICY_OPERATION_REFERENCE_INPUT_V1 ||
      proposal.inputAttributes.materialVersion !== binding.binding.materialVersion ||
      proposal.inputAttributes.failureClass !== failureClass ||
      policyDigest(quarantine.document) !== policyDigest(originalProof.document) ||
      quarantine.decision.authorizationRevision !== policyDigest({ ...selected, items: null }) ||
      selected.kernel.effect !== 'allow'
    )
      throw new ControlProductPreconditionError();
    const document = readAdmittedPolicyDocument(coreDb, quarantine.document);
    const decision = PolicyInterception.originalVaultDecision(userDb, quarantine);
    if (
      !isDeepStrictEqual(decision.kernel, {
        effect: selected.kernel.effect,
        reason: selected.kernel.reasons[0]?.code ?? 'not_granted',
      })
    )
      throw new ControlProductPreconditionError();
    const bindings = selectPolicyBindings({
      document,
      proposal,
      stage: 'decide',
      now: Date.now(),
      // The selected owner is already canonically active in the shared Auth read.
      authorCurrent: (id) => id === userId || isCurrentServerPolicyAuthor(coreDb, id),
      anchorCurrent: (anchor) =>
        anchor.owner.kind === 'user' &&
        anchor.owner.userId === userId &&
        anchor.kind === 'user' &&
        anchor.id === userId,
    });
    for (const reference of decision.consumedStatements) {
      const statement = document.statements.find(
        (value) => value.id === reference.id && policyDigest(value) === reference.digest
      );
      if (
        !statement ||
        statement.state !== 'active' ||
        statement.lifetime.uses === undefined ||
        (statement.lifetime.notAfter && Date.parse(statement.lifetime.notAfter) <= Date.now()) ||
        readPolicyStatementUseCount(userDb, reference) - 1 >= statement.lifetime.uses ||
        (statement.kind === 'binding' &&
          !bindings.some(
            (value) => value.id === statement.id && policyDigest(value) === reference.digest
          ))
      )
        throw new ControlProductPreconditionError();
    }
  }

  /** Reads an existing final allow and linked Audit on its actual Workspace or owner User connection. */
  private static originalVaultDecision(
    db: WorkspaceDb | UserDb,
    proof: Pick<VaultBindingPolicyProof, 'proposal' | 'decision' | 'document'>
  ) {
    const workspaceId = db.scope === 'workspace' ? db.workspaceId : null;
    const row =
      db.scope === 'workspace'
        ? db.sqlite
            .prepare(
              "SELECT * FROM permission_decisions WHERE decision_id=? AND owner_scope='workspace' AND workspace_id=?"
            )
            .get(proof.decision.decisionId, workspaceId)
        : db.sqlite
            .prepare(
              "SELECT * FROM permission_decisions WHERE decision_id=? AND owner_scope='user' AND workspace_id IS NULL"
            )
            .get(proof.decision.decisionId);
    if (!row) throw new ControlProductPreconditionError();
    const decision = readPermissionDecisionRowV1(row);
    const mediation = decision.mediation;
    const proposal = proof.proposal;
    const definition =
      VAULT_OPERATION_DEFINITIONS[
        db.scope === 'workspace'
          ? proposal.operation === 'vault.binding-replace'
            ? 'vault.binding-replace'
            : 'vault.binding-deliver'
          : 'vault.login-quarantine'
      ];
    const context = decision.contextSummary as Record<string, unknown> | null;
    const resource = decision.resourceSummary as Record<string, unknown> | null;
    if (
      decision.result !== 'allow' ||
      decision.action !== definition.policyOperation ||
      decision.policySnapshotId !== proof.decision.policyRevision ||
      mediation?.role !== 'final' ||
      mediation.stage !== 'decide' ||
      mediation.operation !== proposal.operation ||
      mediation.kernel?.effect !== 'allow' ||
      mediation.proposalDigest !== proof.decision.proposalDigest ||
      mediation.authorizationRevision !== proof.decision.authorizationRevision ||
      !isDeepStrictEqual(mediation.subject, proposal.subject) ||
      policyProposalDigest(proposal) !== proof.decision.proposalDigest ||
      policyDigest(proof.document) !== proof.decision.policyRevision ||
      (db.scope === 'workspace'
        ? resource?.selectionDigest !== proposal.inputReferences.selectionDigest ||
          context?.requestId !== proposal.inputReferences.requestId
        : !isDeepStrictEqual(resource, proposal.inputReferences) ||
          context?.threadId !== proposal.subject.process?.threadId ||
          context?.turnId !== proposal.subject.process?.turnId) ||
      context?.capabilityCallId !== proposal.capabilityCallId
    )
      throw new ControlProductPreconditionError();
    const auditRow = db.sqlite
      .prepare('SELECT * FROM audit_events WHERE audit_event_id=?')
      .get(decision.auditEventId);
    if (!auditRow) throw new ControlProductPreconditionError();
    const audit = readAuditEventRowV1(auditRow);
    if (
      audit.permissionDecisionId !== decision.decisionId ||
      audit.workspaceId !== workspaceId ||
      audit.action !== 'permission.decision' ||
      audit.outcome !== 'succeeded' ||
      audit.resource !== `permission:${decision.action}` ||
      audit.capabilityCallId !== proposal.capabilityCallId ||
      !isDeepStrictEqual(audit.actor, proposal.subject.actor) ||
      (proposal.subject.process !== null &&
        (audit.threadId !== proposal.subject.process.threadId ||
          audit.turnId !== proposal.subject.process.turnId))
    )
      throw new ControlProductPreconditionError();
    return mediation;
  }

  /** Shares exact invocation validation between synchronous and awaited decision entry points. */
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
      if (
        binding.lifetime.uses !== undefined &&
        readPolicyStatementUseCount(input.userDb ?? input.workspaceDb, {
          id: binding.id,
          digest: policyDigest(binding),
        }) >= binding.lifetime.uses
      )
        continue;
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
    readonly record: RecordProductPermissionDecisionInput;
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
    const record: RecordProductPermissionDecisionInput = {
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
            } catch {
              authorityError = true;
              throw new Error('Agent authority changed during review.');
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
  if (input.userDb) nativeUserDatabasePath(input.userDb);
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
