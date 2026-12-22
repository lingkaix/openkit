import { composeOperationTables } from '@openkit/app-api-schemas';
import type { OpenKitNanoHostConfig } from '@openkit/config-schema';
import type {
  ConnectorAction,
  ConnectorSelection,
} from '@openkit/config-schema/action-declaration';
import type { ActorRef } from '@openkit/protocol';
import { createActionOperations } from './action-operations.js';
import { createAdministrationOperationImplementations } from './administration/administration-operations.js';
import { createServerMcpOperationImplementations } from './administration/server-mcp-operations.js';
import { createAdministratorCleanupOperationImplementations } from './administrator-cleanup-operations.js';
import { createAgentOperationImplementations } from './agents/agent-operations.js';
import { createWorkerOperationImplementations } from './agents/workspace-workers.js';
import { createAppSearchOperationImplementations } from './app-search-operation-implementations.js';
import { createAppUpdateOperationImplementations } from './app-update/app-update-operations.js';
import { createArtifactOperationImplementations } from './artifact-operations.js';
import { createCommunicationCredentialOperationImplementations } from './auth/credential-operations.js';
import { createNanoHostOperationImplementations } from './auth/nanohost-operations.js';
import type { NanoHostTransportSessionAuthority } from './auth/nanohost-transport-session.js';
import { createAutomationOperationImplementations } from './automation-operations.js';
import {
  refuseScope,
  scopeAuthorityFailure,
  settleWorkspaceRecoveryScope,
} from './bootstrap/readiness.js';
import { createCallerOperationImplementations } from './caller-operation-implementations.js';
import {
  createCatalogOperationImplementations,
  prepareCatalogSkillDecision,
} from './catalog/catalog-operations.js';
import { type ChannelServices, createChannelOperationImplementations } from './channel-services.js';
import { createComposerOperationImplementations } from './composer-transcribe-operations.js';
import type { CoreMode } from './config/mode.js';
import type { RuntimeConfigManager } from './config/runtime-config.js';
import { createRuntimeConfigOperationImplementations } from './config/runtime-config-operation-implementations.js';
import { createTaskConversationOperationImplementations } from './conversation-operation-implementations.js';
import { createDiagnosticsOperationImplementations } from './diagnostics/diagnostics-operations.js';
import { createEvaluationJudgementOperationImplementations } from './evaluation-judgement-operations.js';
import { createEvaluationOperationImplementations } from './evaluation-operations.js';
import { createExternalTriggerOperationImplementations } from './external-trigger-operations.js';
import {
  createGenerativeUiOperationImplementations,
  createRemainingKernelOperationImplementations,
} from './generative-operations.js';
import { createGoalOperationImplementations } from './goal-operation-implementations.js';
import { createGovernanceOperationImplementations } from './governance-operation-implementations.js';
import {
  ASSISTANT_SKILL_OPERATION_DEFINITIONS,
  type AssistantSkillResources,
} from './internal-agents/assistant-skill-resources.js';
import type { ToolExecutionContext } from './internal-agents/internal-agent-loop.js';
import { createKernelOperationImplementations } from './kernel-operation-implementations.js';
import { createKnowledgeProposalPreviewOperationImplementations } from './knowledge/notebook-proposal-preview.js';
import { createKnowledgeOperationImplementations } from './knowledge-operations.js';
import type { AutomationStore } from './lib/automation-store.js';
import type { FsStore } from './lib/store.js';
import { createLightAppDefinitionOperationImplementations } from './light-app-definition-operations.js';
import type { ProviderSubscriptionAccountManager } from './llm/provider-subscription-accounts.js';
import { createProviderSubscriptionOperationImplementations } from './llm/provider-subscription-operation-implementations.js';
import { createLocalAiOperationImplementations } from './local-ai/operations.js';
import { createMaterialOperationImplementations } from './material-operation-implementations.js';
import { createMemoryOperationImplementations } from './memory-operations.js';
import type { createConversationService, createTaskStartOperation } from './mode-entry-routes.js';
import type {
  AdmittedOperationContext,
  AssistantOperationInvocationContext,
  OperationImplementations,
} from './operation-contract.js';
import { OperationError } from './operation-error.js';
import {
  createInternalOperationEngine,
  createOperationEngine,
  type EntryPort,
} from './operation-invocation.js';
import { createPendingRequestOperationImplementations } from './pending-request-operations.js';
import { createResourcePolicyOperationImplementations } from './policy/resource-policy-operations.js';
import { isResourcePolicyRequest } from './policy/resource-policy-requests.js';
import type { RegistryGatewayProviderResolver } from './providers/llm-config.js';
import type { ProviderCredentialConfigured } from './providers/registry.js';
import { createEnvironmentOperationImplementations } from './runtime/environment-operation-implementations.js';
import type { GoalOwnerServices } from './runtime/goal-owner.js';
import type { InflightIdempotentCommand } from './runtime/idempotent-command.js';
import { listResidentWorkers } from './runtime/nanohost-attempt-records.js';
import type { NanoHostRuntimeTargetRecord } from './runtime/nanohost-runtime-target.js';
import { createSchedulerAdmissionOperationImplementations } from './runtime/scheduler-admission-operations.js';
import type { TurnExecutor } from './runtime/types.js';
import { createRecoveryOperationImplementations } from './runtime/worker-recovery-operations.js';
import { createWorkspaceSyncOperationImplementations } from './runtime/workspace-sync-operations.js';
import { createServerThreadOperations } from './server-thread-operations.js';
import type { FileStorageAdmission } from './storage/artifacts/file-admission.js';
import type { AsyncReadResult } from './storage/core-write-reads.js';
import { createDataRootAdminOperationImplementations } from './storage/data-root-admin-operations.js';
import type { CoreDb, WorkspaceDb } from './storage/db.js';
import { createWorkspaceSnapshotOperationImplementations } from './storage/workspace-backup.js';
import { createWorkspaceRestoreOperationImplementations } from './storage/workspace-restore.js';
import { createWorkspaceTransferOperationImplementations } from './storage/workspace-transfer-operations.js';
import { createThreadOperationImplementations } from './thread-operation-implementations.js';
import { createTurnOperationImplementations } from './turn-operation-implementations.js';
import type { TurnStartDependencies } from './turn-routes.js';
import { isVaultGrantRequest } from './vault/vault-grant-requests.js';
import { createVaultOperationImplementations } from './vault/vault-operation-implementations.js';
import type { VaultUnlockState } from './vault/vault-unlock-state.js';
import { createWorkerEnvironmentOperationImplementations } from './worker-environments/worker-environment-operation-implementations.js';
import { createWorkspaceRepositoryOperations } from './workspace/repository-supply.js';
import { createWorkspaceDeletionOperationImplementations } from './workspace-deletion-operations.js';
import { createWorkspaceOperationImplementations } from './workspace-operation-implementations.js';
import { createWorkspaceSharingOperationImplementations } from './workspace-sharing-operations.js';
export type CommunicationCredentialBinding = Pick<
  Parameters<typeof createCommunicationCredentialOperationImplementations>[0],
  'communicationCredentials' | 'listNanoHostTransportTokens' | 'revokeNanoHostTransportToken'
>;

/** Existing process and record owners used by native invocation. */
export interface OperationInvocationDependencies {
  /** Absent until the administrator and exact grant owners admit this selection. */
  readonly authorizeConnectorSelection?: (
    selection: ConnectorSelection,
    context: AdmittedOperationContext
  ) => boolean;
  readonly discoverConnectorAction?: (
    descriptor: ConnectorAction,
    context: AdmittedOperationContext
  ) => boolean;
  /** The App-selected reader used by the Administrator cleanup operation. */
  readonly nanoHostCleanupOwner?: NonNullable<
    import('./runtime/administrator-cleanup-view.js').ReadRuntimeCleanupViewInput['nanoHostCleanupOwner']
  >;
  /** Original live Worker credential owner used by human credential management. */
  readonly workerControlGateway?: import('./runtime/worker-control-gateway.js').WorkerControlGateway;
  /** App-owned capacity admission, shared by Artifact, ZIP and Workspace file transfers. */
  readonly fileAdmission?: FileStorageAdmission;
  /** Bounded Knowledge Manager role supplied by application assembly. */
  readonly knowledgeAgent?:
    | {
        readonly ask: (
          input: import('./knowledge/knowledge-agent.js').KnowledgeAgentQuestion
        ) => Promise<import('@openkit/app-api-schemas').OperationOutput<'knowledge.ask'>>;
        /** Same bounded role, with the current User database and private Memory owner. */
        readonly maintainMemory?: (
          input: import('./knowledge/user-memory-agent-maintenance.js').UserMemoryMaintenanceInput,
          userDb: import('./storage/user-memory-records.js').MemoryUser
        ) => Promise<import('@openkit/app-api-schemas').OperationOutput<'memory.maintain'>>;
        readonly maintain: (
          input: import('./knowledge/knowledge-agent-maintenance.js').KnowledgeMaintenanceInput
        ) => Promise<import('@openkit/app-api-schemas').OperationOutput<'knowledge.maintain'>>;
      }
    | undefined;
  /** Shared Server KM execution, publisher and Core evidence owners. */
  readonly serverKnowledgeMaintenance?: import('./knowledge/server-knowledge-maintenance.js').ServerKnowledgeMaintenanceDependencies;
  readonly coreDb: CoreDb | undefined;
  /** Shared deployment-local channel and notification owners. */
  readonly channelServices?: ChannelServices;
  /** Independently admitted Communication and NanoHost credential owners. */
  readonly communicationCredentialBinding?: CommunicationCredentialBinding;
  /** Current process and configuration owners for admitted product diagnostics. */
  readonly diagnosticsServices?: Parameters<typeof createDiagnosticsOperationImplementations>[0];
  /** Existing deployment configuration family services. */
  readonly runtimeConfigOperations?: Parameters<
    typeof createRuntimeConfigOperationImplementations
  >[0];
  /** Existing pair-scoped subscription account and observation services. */
  readonly providerSubscriptionOperations?: Parameters<
    typeof createProviderSubscriptionOperationImplementations
  >[0];
  /** Boot-bound environment owners. Standalone idle-stop is not a v0.2.0 operation. */
  readonly workerEnvironmentServices?: Parameters<
    typeof createWorkerEnvironmentOperationImplementations
  >[0];
  /** Private administration tools and configuration services; invocation supplies its store. */
  readonly administrationServices?: Omit<
    Parameters<typeof createAdministrationOperationImplementations>[0],
    'createOperationInvocation' | 'store' | 'repositoryWorkspaceDb'
  > & {
    /** Narrow admitted owner method used only by administrator scoped abandonment. */
    readonly attemptAbandonment?: import('./storage/control-store-worker-client.js').NanoHostOwnerBinding['abandonTerminalScopes'];
  };
  /** Restricted App-update host adapter and audit database. */
  readonly appUpdateServices?: Parameters<typeof createAppUpdateOperationImplementations>[0];

  /** Durable recurrence owner sharing Core storage and the application's mutation fence. */
  readonly automationStore?: AutomationStore;
  /** Closes existing Worker MCP sessions when deletion fences a Workspace. */
  /** Closes only Server-origin MCP connections across consuming Workspaces. */
  readonly closeServerMcpSessions?: (workspaceId?: string, mcpId?: string) => Promise<void>;
  readonly closeWorkspaceMcpSessions?: (workspaceId: string) => Promise<void>;
  /** Joins the existing Gateway's physical closure for exact revoked Vault grants. */
  readonly closeMcpCredentialGrants?: (grantIds: readonly string[]) => Promise<void>;
  /** Reconciles existing deletion fences after canonical user disable commits. */
  readonly afterUserDisabled?: (userId: string) => Promise<void> | void;
  /** Existing conversation owner, including process-local interruption handles. */
  readonly conversationService?: ReturnType<typeof createConversationService>;
  /** Existing native worker Turn admission inputs. */
  readonly turnStartServices?: TurnStartDependencies;
  /** Existing interrupt executor; invocation creates no lifecycle. */
  readonly turnExecutor?: TurnExecutor;
  /** Existing bounded Task admission command. */
  readonly taskStart?: ReturnType<typeof createTaskStartOperation>;
  /** Existing captured-call and pending outcome delivery dependencies. */
  readonly pendingRequestServices?: Parameters<
    typeof createPendingRequestOperationImplementations
  >[0];
  readonly goalServices?: GoalOwnerServices;
  readonly runtimeConfigManager?: RuntimeConfigManager;
  /** The app-owned operation interception owner, shared with MCP and default callers. */
  readonly policyInterception?: import('./policy/interception.js').PolicyInterception;
  /** Current loaded Policy, supplied by the existing runtime configuration owner. */
  readonly readRuntimePolicy?: () => unknown;
  /** Existing current Goal/Task Policy reader, shared with other Worker effects. */
  readonly goalTaskPolicy?: (
    db: WorkspaceDb,
    responsibleUserId: string
  ) => import('./policy/goal-task-policy.js').GoalTaskPolicyService;
  /** Existing app-owned process-local Vault backend unlock state. */
  readonly vaultUnlockState?: VaultUnlockState;
  readonly repositoryWorkspaceDb?: (workspaceId: string) => WorkspaceDb;
  /** Existing Gateway provider resolver. Uses the registry of the admitted logical route. */
  readonly resolveGatewayProvider?: RegistryGatewayProviderResolver;
  /** Presence check shared with logical-model routes. Transcription resolves the secret later. */
  readonly providerCredentialConfigured?: ProviderCredentialConfigured;
  /** Subscription supply checker shared with logical-model routes. */
  readonly providerSubscriptionAccountManager?: Pick<
    ProviderSubscriptionAccountManager,
    'gatewayUnavailableReason'
  >;
  /** Authenticated User coordinates after native first-use initialization. */
  readonly repositoryUserDb?: (
    userId: string
  ) =>
    | import('./storage/user-memory-records.js').UserScope
    | Promise<import('./storage/user-memory-records.js').UserScope>;
  readonly store?: FsStore;
  readonly inflightCommands?: WeakMap<FsStore, Map<string, InflightIdempotentCommand>>;
  /** Existing app-owned worker starter used only by Artifact Review refinement and redo. */
  readonly startModeWorkerTurn?: (input: {
    readonly store: FsStore;
    readonly triggerActor: ActorRef;
    /** Native initiating cause supplied by its existing producer. */
    readonly triggerSource?: ReturnType<FsStore['getTurnById']>['triggerSource'];
    readonly requestActor?: import('./auth/identity.js').Actor;
    readonly workspaceId: string;
    readonly threadId: string;
    readonly prompt: string;
    readonly requestId: string;
    readonly requestedAgentId: string;
    readonly reservedTurnId?: string | undefined;
    /** Observes durable admission so the command owner can publish its receipt before dispatch. */
    readonly onTurnCreated?: (
      turn: ReturnType<FsStore['getTurnById']>,
      launchId: string | null
    ) => void;
  }) => Promise<ReturnType<FsStore['getTurnById']>>;
  /** Existing NanoHost lifecycle and configured RuntimeTarget observation owner inputs. */
  readonly mode?: CoreMode;
  readonly nanoHostConfig?: Pick<OpenKitNanoHostConfig, 'identityId' | 'deploymentId'> &
    Partial<OpenKitNanoHostConfig>;

  /** Independent off-Main async NanoHost target reader (W6). */
  readonly readNanoHostTargetAsync?: (
    targetId: string,
    signal?: AbortSignal
  ) => Promise<AsyncReadResult<NanoHostRuntimeTargetRecord | null>>;
  readonly nanoHostEnrollment?: Parameters<
    typeof createNanoHostOperationImplementations
  >[0]['nanoHostEnrollment'];
  /** The acknowledged Native and Core writers for administrator Token stages after enrollment. */
  readonly nanoHostAdministratorTransport?: Parameters<
    typeof createNanoHostOperationImplementations
  >[0]['administratorTransport'];
  /** Trusted deployment storage path and process-local transport fencing owner. */
  readonly dataRoot?: string | null;
  readonly nanoHostSessionAuthority?: NanoHostTransportSessionAuthority;
}
/** Supplies only executable bindings, with no repeated declarative contract facts. */
export function createOperationImplementations(dependencies: OperationInvocationDependencies) {
  const snapshot = createWorkspaceSnapshotOperationImplementations(dependencies);
  const workspace = createWorkspaceOperationImplementations(dependencies);
  const repository = createWorkspaceRepositoryOperations(dependencies);
  const credentialOwners = {
    coreDb: dependencies.coreDb,
    mode: dependencies.mode ?? 'local',
    ...(dependencies.store ? { store: dependencies.store } : {}),
    ...(dependencies.workerControlGateway
      ? { workerControlGateway: dependencies.workerControlGateway }
      : {}),
    ...(dependencies.turnExecutor ? { turnExecutor: dependencies.turnExecutor } : {}),
    ...(dependencies.inflightCommands ? { inflightCommands: dependencies.inflightCommands } : {}),
  };
  return composeOperationTables(
    {
      'workspace.backup-capture': snapshot['workspace.backup-capture'],
      'workspace.backup-verify': snapshot['workspace.backup-verify'],
    },
    createWorkspaceRestoreOperationImplementations(dependencies, {
      refuseScope,
      scopeAuthorityFailure,
      settleWorkspaceRecoveryScope,
    }),
    createCallerOperationImplementations(dependencies),
    createChannelOperationImplementations(dependencies.channelServices),
    createMaterialOperationImplementations({
      coreDb: dependencies.coreDb,
      store: dependencies.store!,
      inflightCommands: dependencies.inflightCommands!,
      repositoryWorkspaceDb: dependencies.repositoryWorkspaceDb!,
    }),
    createCommunicationCredentialOperationImplementations({
      ...credentialOwners,
      ...dependencies.communicationCredentialBinding,
    }),
    createDiagnosticsOperationImplementations(dependencies.diagnosticsServices, dependencies),
    createRuntimeConfigOperationImplementations(dependencies.runtimeConfigOperations),
    createProviderSubscriptionOperationImplementations(dependencies.providerSubscriptionOperations),
    createAgentOperationImplementations(dependencies),
    createWorkerOperationImplementations(dependencies, listResidentWorkers),
    createCatalogOperationImplementations(dependencies, {
      prepareSkillDecision: (input, context) =>
        prepareCatalogSkillDecision(dependencies, input, context),
    }),
    createServerMcpOperationImplementations(dependencies),
    createActionOperations(dependencies),
    createVaultOperationImplementations(dependencies),
    createAppSearchOperationImplementations(dependencies),
    createEnvironmentOperationImplementations(dependencies),
    createGovernanceOperationImplementations(dependencies),
    createAdministratorCleanupOperationImplementations(dependencies),
    createWorkerEnvironmentOperationImplementations(
      dependencies.workerEnvironmentServices ?? { operations: null }
    ),
    createAdministrationOperationImplementations({
      ...dependencies.administrationServices!,
      createOperationInvocation: (input) =>
        createOperationInvocation({
          ...input,

          ...(dependencies.readNanoHostTargetAsync
            ? { readNanoHostTargetAsync: dependencies.readNanoHostTargetAsync }
            : {}),
        }),
      store: dependencies.store!,
      repositoryWorkspaceDb: dependencies.repositoryWorkspaceDb!,
    }),
    createAppUpdateOperationImplementations({
      ...(dependencies.appUpdateServices ?? { transport: null }),
      observation: dependencies,
    }),
    createAutomationOperationImplementations(dependencies),
    createExternalTriggerOperationImplementations(dependencies),
    createSchedulerAdmissionOperationImplementations(dependencies),
    createRecoveryOperationImplementations(dependencies),
    createWorkspaceSyncOperationImplementations({
      coreDb: dependencies.coreDb,
      store: dependencies.store!,
      inflightCommands: dependencies.inflightCommands!,
      repositoryWorkspaceDb: dependencies.repositoryWorkspaceDb!,
    }),
    createKernelOperationImplementations(dependencies),
    createRemainingKernelOperationImplementations(dependencies),
    createLightAppDefinitionOperationImplementations(dependencies),
    createGenerativeUiOperationImplementations(dependencies),
    {
      ...workspace,
      'workspace.read': async (
        ...[input, context]: Parameters<(typeof workspace)['workspace.read']>
      ) => {
        const view = await workspace['workspace.read'](input, context);
        const repositorySupply = repository.read(input.workspaceId, context);
        return repositorySupply === undefined ? view : { ...view, repositorySupply };
      },
    },
    repository.operations,
    createResourcePolicyOperationImplementations(dependencies),
    createWorkspaceTransferOperationImplementations(dependencies),
    createWorkspaceSharingOperationImplementations(dependencies),
    createWorkspaceDeletionOperationImplementations(dependencies),
    createThreadOperationImplementations(dependencies),
    createTurnOperationImplementations(dependencies),
    createKnowledgeOperationImplementations(dependencies),
    createServerThreadOperations(dependencies),
    createKnowledgeProposalPreviewOperationImplementations(dependencies),
    createMemoryOperationImplementations(dependencies),
    createArtifactOperationImplementations(dependencies),
    createEvaluationOperationImplementations(dependencies),
    createEvaluationJudgementOperationImplementations(dependencies),
    createGoalOperationImplementations(dependencies),
    createTaskConversationOperationImplementations(dependencies),
    createComposerOperationImplementations(dependencies),
    createLocalAiOperationImplementations(),
    createPendingRequestOperationImplementations({
      ...dependencies.pendingRequestServices!,
      checkCommandIntent: async (record, actor) => {
        // The Vault and Policy owners check these at approval. Their checks still read SQLite on the
        // main thread, so approval stays closed until each owner supplies its asynchronous check.
        if (isVaultGrantRequest(record as never) || isResourcePolicyRequest(record as never)) {
          throw new OperationError(
            'pending_request_check_unavailable',
            'This request cannot be approved yet.',
            503
          );
        }
        await dependencies.pendingRequestServices?.checkCommandIntent?.(record, actor);
      },
    }),
    createNanoHostOperationImplementations({
      coreDb: dependencies.coreDb,
      mode: dependencies.mode ?? 'local',
      ...(dependencies.nanoHostConfig ? { nanoHostConfig: dependencies.nanoHostConfig } : {}),
      ...(dependencies.nanoHostEnrollment
        ? { nanoHostEnrollment: dependencies.nanoHostEnrollment }
        : {}),

      ...(dependencies.readNanoHostTargetAsync
        ? { readNanoHostTargetAsync: dependencies.readNanoHostTargetAsync }
        : {}),
      ...(dependencies.nanoHostSessionAuthority
        ? { sessionAuthority: dependencies.nanoHostSessionAuthority }
        : {}),
      ...(dependencies.nanoHostAdministratorTransport
        ? { administratorTransport: dependencies.nanoHostAdministratorTransport }
        : {}),
    }),
    createDataRootAdminOperationImplementations(
      dependencies.dataRoot ?? null,
      dependencies.fileAdmission
    )
  ) satisfies OperationImplementations;
}

/** Composes at the caller's existing store lifetime; request status, cancellation and delivery travel only in entry context. */
export function createOperationInvocation(
  dependencies: OperationInvocationDependencies
): EntryPort {
  return createOperationEngine(createOperationImplementations(dependencies), dependencies);
}

/** Joins the static private definition to this admitted command's exact retained Skill handler. */
export function createAssistantSkillReadInvocation(input: {
  readonly coreDb: CoreDb;
  readonly store: FsStore;
  readonly resources: AssistantSkillResources;
  readonly context: AssistantOperationInvocationContext;
}) {
  const context = { ...input.context, actor: structuredClone(input.context.actor) };
  const invoke = createInternalOperationEngine(
    ASSISTANT_SKILL_OPERATION_DEFINITIONS,
    { 'skill.read': input.resources.read.bind(input.resources) },
    { coreDb: input.coreDb, store: input.store },
    context
  );
  return (value: unknown, tool: ToolExecutionContext) =>
    invoke('skill.read', value, {
      ...context,
      signal: AbortSignal.any([context.signal, tool.signal]),
    });
}
