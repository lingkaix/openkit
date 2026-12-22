import type { WorkspaceDataSourceCatalog, WorkspaceMcpServerCatalog } from '@openkit/config-schema';
import type {
  ActorRef,
  AgentSchema,
  ApprovalRequestSchema,
  TurnSchema,
  UserInputResponseItemSchema,
} from '@openkit/protocol';
import type { MaterializedWorkspaceRoot } from '@openkit/protocol/retained';
import type { z } from 'zod';
import type { ResolvedAgentSetup } from '../agents/setup-resolver.js';
import type { SchedulerWorkerStorageChoice } from '../scheduler-records.js';
import type { PreparedHarnessLoginSelection } from './harness-login-selection.js';
import type { ExecutableThreadSessionPlan } from './native-resume-selection.js';

/** Minimal structural store reference accepted by TurnExecutor methods during migration. */
export interface RuntimeStoreRef {
  readonly getDataRoot?: () => string | null;
}

/** Optional client-command attribution metadata carried on terminal turn commands. */
export interface TurnCommandPublicationMeta {
  readonly receipt?: unknown;
  readonly audit?: unknown;
}

type Agent = z.infer<typeof AgentSchema>;

/** Product agent record selected before resolving its separate AgentManifest. */
export type RuntimeAgent = Agent;

/**
 * Product-visible capability flags exposed by `/api/meta`.
 */
export interface RuntimeCapabilities {
  approvals: boolean;
  interrupts: boolean;
  artifacts: boolean;
  workspaceConfig: boolean;
  workspaceKnowledgeEditing: boolean;
  questions: boolean;
}

/**
 * Supported nanocore SSE event family names.
 */
export type RuntimeEventFamily =
  | 'workspace.updated'
  | 'thread.created'
  | 'thread.updated'
  | 'turn.started'
  | 'turn.updated'
  | 'item.created'
  | 'item.delta'
  | 'item.completed'
  | 'approval.requested'
  | 'approval.resolved'
  | 'artifact.created'
  | 'artifact.updated'
  | 'turn.completed'
  | 'error';

/**
 * Protocol item types that a runtime may emit.
 */
export type RuntimeItemType =
  | 'user-message'
  | 'assistant-message'
  | 'reasoning'
  | 'artifact-reference'
  | 'command-execution'
  | 'approval-request'
  | 'approval-decision'
  | 'user-input-request'
  | 'user-input-response'
  | 'file-change'
  | 'tool-call'
  | 'agent-handoff'
  | 'status'
  | 'plan'
  | 'knowledge-injection'
  | 'generative-ui-reference';

/**
 * Protocol item delta kinds that a runtime may emit.
 */
export type RuntimeItemDeltaKind =
  | 'text-delta'
  | 'indexed-text-delta'
  | 'part-started'
  | 'output-delta'
  | 'snapshot-updated'
  | 'progress-updated'
  | 'request-started'
  | 'request-resolved'
  | 'interaction-delta'
  | 'artifact-updated'
  | 'knowledge-injection-updated';

/**
 * UI approval decision forwarded to an agent runtime.
 */
export type ApprovalDecision = 'granted' | 'denied';

/** Existing public Item and receipt producer callbacks inside one exact private operation. */
export interface TaskSteerControl {
  /** Current caller and Task authority; called again before authenticated native dispatch. */
  readonly recheck: () => Promise<void>;
  /** FULL Item commit before private enqueue, using its original operation and execution identities. */
  readonly admit: (correlation: {
    readonly operationId: string;
    readonly executionId: string;
  }) => Promise<void>;
  /** FULL immutable receipt commit before the existing private result consumption acknowledgement. */
  readonly complete: (
    result: Pick<
      import('../storage/retained-work-items-v1.js').TaskSteerDisposition,
      'disposition' | 'reason' | 'refusal'
    >
  ) => Promise<void>;
}

/** Reference-only exact work selected by the public Item producer; never caller-selected native authority. */
export interface TaskSteerTarget {
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly inputItemId: string;
  readonly inputDigest: string;
}

/** Advisory existing-owner facts, never a dispatch or readiness authority. */
export interface TaskSteerAvailability {
  readonly availability: 'available' | 'busy' | 'unsupported' | 'unavailable';
  readonly reason: string | null;
}
/** Exact existing run; unlike a command this carries no new input or execution authority. */
export type TaskSteerRunTarget = Pick<TaskSteerTarget, 'workspaceId' | 'threadId' | 'turnId'>;

/** Retained exposure selected by the grant owner before the runtime contains it. */
export interface RuntimeCredentialWithdrawal {
  readonly grantIds: readonly string[];
  readonly unacknowledged: readonly {
    readonly launchId: string;
    readonly planId: string | null;
    readonly grantId: string;
  }[];
}

/** HTTP layer interface for executing and interrupting Turns. */
export interface TurnExecutor {
  readonly usesSandboxTurnAdmission?: boolean;
  /** Reads actual support/pin and live ownership without preparing an operation or reserving a slot. */
  readSteerAvailability?(
    store: RuntimeStoreRef,
    target: TaskSteerRunTarget
  ): TaskSteerAvailability | Promise<TaskSteerAvailability>;
  /** Uses the existing private slot for qualified native same-Turn input; absence is unsupported. */
  steerTurn?(
    store: RuntimeStoreRef,
    target: TaskSteerTarget,
    control: TaskSteerControl
  ): Promise<void>;
  /** Existing Vault operations are the sole caller of reference-only binding lifecycle effects. */
  credentialBindingOperation?(
    store: RuntimeStoreRef,
    input: {
      readonly action: 'deliver' | 'replace' | 'revoke';
      /** Original request identity/current Core evaluation, never a permission grant. */
      readonly coreAuthority: import('../storage/vault-native-codecs.js').VaultBindingCoreAuthority;
      /** Audit lookup identity for completed revocation, never an authorization predicate. */
      readonly auditActor: import('@openkit/protocol').ActorRef;
      readonly workspaceId: string;
      readonly threadId: string;
      readonly planId: string;
      readonly receiptId?: string;
      readonly expectedReceiptId?: string;
      readonly materialVersion?: number;
      readonly requestId: string;
      /** Original operation cancellation; it never supplies authority. */
      readonly signal?: AbortSignal;
    },
    recheckAuthority: () => Promise<void>
  ): Promise<
    | import('@openkit/config-schema').WorkerCredentialReceipt
    | import('@openkit/app-api-schemas').WorkspaceVaultInjectionReceipt
    | import('./provider-credential-binding.js').WorkerProviderProtectionProof
    | {
        readonly planId: string;
        readonly receiptId: string;
        readonly state: 'removed';
        readonly fenceRef: string | null;
      }
  >;
  /** Configured four-operation execution boundary supplied by runtime composition. */
  readonly executionBackend?: import('./execution-backend.js').ExecutionBackend;
  /**
   * Product-visible capability flags for the bound runtime.
   */
  readonly capabilities: RuntimeCapabilities;

  /**
   * SSE event families that this runtime may emit.
   */
  readonly eventFamilies: readonly RuntimeEventFamily[];

  /**
   * Protocol item types that this runtime may emit.
   */
  readonly itemTypes?: readonly RuntimeItemType[];

  /**
   * Protocol item delta kinds that this runtime may emit.
   */
  readonly itemDeltaKinds?: readonly RuntimeItemDeltaKind[];

  /** Previews exact AgentSession reuse or replacement without Store or backend effects. */
  prepareLaunchForTurn?(
    store: RuntimeStoreRef,
    input: PrepareLaunchForTurnInput
  ): Promise<PreparedLaunchForTurn>;

  /** Revalidates a prepared AgentSession decision after lease acquisition and commits replacement. */
  commitPreparedLaunchForTurn?(
    store: RuntimeStoreRef,
    input: CommitPreparedLaunchForTurnInput
  ): Promise<SchedulerWorkerStorageChoice | CommittedHarnessLoginPreparation | undefined>;

  /**
   * Starts executing one turn.
   */
  startTurn(
    store: RuntimeStoreRef,
    turnId: string,
    input: string,
    context?: TurnStartRuntimeContext
  ): Promise<void>;

  /**
   * Interrupts one active turn.
   */
  interruptTurn(
    store: RuntimeStoreRef,
    turnId: string,
    context?: TurnCommandRuntimeContext
  ): Promise<void>;

  /** Stops and closes credential-exposed resident bindings through their current runtime owners. */
  revokeCredentialBindings?(
    store: RuntimeStoreRef,
    launchIds: readonly string[],
    scope?: 'grant',
    withdrawal?: RuntimeCredentialWithdrawal
  ): Promise<void>;

  /**
   * Sends one approval decision back to the active agent runtime.
   */
  respondApproval?(
    store: RuntimeStoreRef,
    approvalRequestId: string,
    decision: ApprovalDecision,
    context: HumanResponseCommandRuntimeContext
  ): Promise<z.infer<typeof ApprovalRequestSchema>>;

  /**
   * Sends one user-input answer back to the active agent runtime.
   */
  respondUserInput?(
    store: RuntimeStoreRef,
    turnId: string,
    answers: z.infer<typeof UserInputResponseItemSchema>['answers'],
    context: HumanResponseCommandRuntimeContext
  ): Promise<unknown>;
}

/** Static future-Turn inputs required for pre-lease AgentSession preparation. */
export interface PrepareLaunchForTurnInput {
  /** Transient exact Login proposal; not part of retained or public shapes. */
  readonly harnessLoginSelection?: PreparedHarnessLoginSelection;
  /** Exact attempt persisted before preparation effects. */
  readonly attemptId?: string;
  /** Complete selected agent setup used by the final AEP resolution. */
  readonly agentSetup: ResolvedAgentSetup;
  /** Fresh launch ID reserved for replacement or first creation. */
  readonly freshLaunchId: string;
  /** Client request id associated with the future Turn. */
  readonly requestId: string | null;
  /** Non-durable future Turn scope used by static AEP planning. */
  readonly turn: z.infer<typeof TurnSchema>;
  /** Exact input that the future Turn will execute. */
  readonly turnInput: string;
  /** Exact retained-storage choice captured with scheduler admission. */
  readonly workerStorageChoice?: SchedulerWorkerStorageChoice;
  /** Host-local cwd selected for the future worker. */
  readonly workspaceCwd: string | null;
  /** Materialized roots captured by scheduler admission. */
  readonly workspaceRoots: MaterializedWorkspaceRoot[];
  /** Optional data-source catalog for sourceRef-backed roots. */
  readonly workspaceDataSourceCatalog?: WorkspaceDataSourceCatalog;
  /** Optional MCP server catalog captured for the selected Agent. */
  readonly workspaceMcpServerCatalog?: WorkspaceMcpServerCatalog;
  /** Optional sourceRef bindings captured by admission. */
  readonly workspaceSourceRefs?: Record<string, string>;
}

/** Exact released participant and immutable package compared again after dispatch. */
export type ReleasedResident = NonNullable<
  Awaited<ReturnType<typeof import('./nanohost-attempt-records.js').readReleasedResidentAsync>>
>;

/** Runtime-owned launch ID and exact key accepted before lease acquisition. */
export interface PreparedLaunchForTurn {
  /** Transient exact Login proposal; not part of retained or public shapes. */
  readonly harnessLoginSelection?: PreparedHarnessLoginSelection;
  /** Reused or fresh launch ID authorized for the future Turn. */
  readonly launchId: string;
  /** Exact authored or native-continuation selection captured before slot planning. */
  readonly workerStorageChoice?: SchedulerWorkerStorageChoice;
  /** Current predecessor snapshot, or null when the Thread had no current AgentSession. */
  readonly currentResident: Pick<ReleasedResident, 'agentId' | 'id'> | null;
  /** Whether post-dispatch commit must close the current predecessor before starting the Turn. */
  readonly replacementRequired: boolean;
  /** Exact SessionCompatibilityKey that the lease and final AEP must retain. */
  readonly sessionCompatibilityKey: string;
  /** Single Thread session plan frozen from one Workspace read snapshot. */
  readonly sessionPlan?: ExecutableThreadSessionPlan;
}

/** Post-dispatch input for exact AgentSession revalidation and replacement commit. */
export interface CommitPreparedLaunchForTurnInput {
  /** Exact scheduler attempt acquired from the prepared identity and key. */
  readonly attemptId: string;
  /** Read-only decision and compare-and-set token produced before dispatch. */
  readonly prepared: PreparedLaunchForTurn;
  /** Original static inputs whose compatibility key must remain unchanged. */
  readonly preparation: PrepareLaunchForTurnInput;
}

/** Carries the original Login proposal after its own predecessor departure ACK. */
export interface CommittedHarnessLoginPreparation {
  readonly kind: 'login-departure';
  readonly harnessLoginSelection: PreparedHarnessLoginSelection;
  readonly workerStorageChoice: SchedulerWorkerStorageChoice | undefined;
}

/**
 * Runtime context captured when one turn is accepted.
 */
export interface TurnStartRuntimeContext {
  /** Transient exact Login proposal; not part of retained or public shapes. */
  readonly harnessLoginSelection?: PreparedHarnessLoginSelection;
  /** Exact attempt that owns preparation and native submission. */
  /** Ends the existing preparation claim after the exact submit operation settles. */
  readonly onSubmissionSettled?: () => Promise<void>;
  /** Fences capacity retry before the first published materialization effect. */
  readonly onMaterialization?: () => void;
  readonly attemptId?: string;
  /** Scheduler-owned launch ID used when a lease already reserved lineage. */
  launchId?: string;
  /** Complete selected manifest and resolved provider inputs for governed workers. */
  agentSetup?: ResolvedAgentSetup;
  /** Materialized workspace roots captured from the effective config snapshot. */
  workspaceRoots: MaterializedWorkspaceRoot[];
  /** Optional workspace data source catalog captured for sourceRef-backed roots. */
  workspaceDataSourceCatalog?: WorkspaceDataSourceCatalog;
  /** Optional Workspace MCP server catalog captured for the selected Agent. */
  workspaceMcpServerCatalog?: WorkspaceMcpServerCatalog;
  /** Optional root-id to sourceRef bindings captured for sourceRef-backed roots. */
  workspaceSourceRefs?: Record<string, string>;
  /** Scheduler-owned non-secret sandbox binding reference for worker-control auth. */
  sandboxBindingRef?: string;
  /** Exact preparation SessionCompatibilityKey committed to the execution attempt. */
  sessionCompatibilityKey?: string;
  /** Single Thread session plan carried by value from preparation to materialization. */
  sessionPlan?: ExecutableThreadSessionPlan;
  /** Host-local worker working directory selected for this turn. */
  workspaceCwd?: string | null;
  /** Exact retained-storage choice captured with scheduler admission. */
  workerStorageChoice?: SchedulerWorkerStorageChoice;
  /** Request id for the client command that accepted this turn. */
  requestId?: string | null;
  /** Exact actor whose action triggered this turn. */
  triggerActor: ActorRef;
}

/**
 * Runtime context captured for one turn-scoped command.
 */
export interface TurnCommandRuntimeContext {
  /** Original client command receipt and local Audit for the first native publication. */
  command?: TurnCommandPublicationMeta;
  /** Request id for the client command that caused the emitted events. */
  requestId: string | null;
  /** Private Core stop cause; public interruption commands cannot set this field. */
  stopReason?: 'budget_exhausted' | 'error' | 'observation_limit_reached';
  observationLineage?: {
    workspaceId: string;
    threadId: string;
    launchId: string;
    packageSnapshotId: string;
  };
}

/** Runtime context for one human response that must retain the authenticated user actor. */
export interface HumanResponseCommandRuntimeContext extends TurnCommandRuntimeContext {
  /** Exact authenticated human who submitted the decision or answer. */
  actor: Extract<ActorRef, { readonly kind: 'user' }>;
}
