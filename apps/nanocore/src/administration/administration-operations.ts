import {
  type ADMINISTRATION_ENTRY_OPERATION_DEFINITIONS,
  type SubmitAdministrationConversationResponse,
  SubmitAdministrationConversationResponseSchema,
} from '@openkit/app-api-schemas';
import { ASSISTANT_RUN_DEADLINE_MS, type OpenKitNanoHostConfig } from '@openkit/config-schema';
import type { ActorRef } from '@openkit/protocol';
import {
  allocateEntityId,
  deriveEntityId,
  responsibleUserIdForActor,
  workspaceIdForOwner,
} from '@openkit/protocol';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { z } from 'zod';
import { prepareAuditEvent } from '../audit-events.js';
import type { Actor } from '../auth/identity.js';
import {
  DeploymentAdminRequiredError,
  isCurrentDeploymentAdministrator,
  requireAdministratorOperation,
} from '../auth/operation-authorizer.js';
import { isThreadVisible } from '../auth/thread-visibility.js';
import { createAdministrationConfiguration } from '../config/administration-configuration.js';
import type { CoreMode } from '../config/mode.js';
import type { RuntimeConfigManager, RuntimeConfigSnapshot } from '../config/runtime-config.js';
import type { RuntimeConfigFileService } from '../config/runtime-config-files.js';
import { RuntimeConfigFileServiceError } from '../config/runtime-config-files.js';
import { findWorkspaceConfig } from '../config/workspace-config-lookup.js';
import { assembleBuiltInSystemPrompt } from '../internal-agents/builtin-prompts.js';
import { createInternalAgentGatewayProvider } from '../internal-agents/gateway-provider.js';
import { type AgentMessage, runInternalAgentLoop } from '../internal-agents/internal-agent-loop.js';
import { createInternalContextEvidenceSession } from '../internal-agents/internal-context-evidence.js';
import { resolveInternalRoleProfile } from '../internal-agents/profile-resolver.js';
import { redactInternalAgentText } from '../internal-agents/redaction.js';
import {
  internalContextFailure,
  prepareInternalAgentContext,
} from '../internal-agents/rolling-context.js';
import {
  type FsStore,
  StoreRecordNotFoundError,
  type TerminalTurnPublication,
} from '../lib/store.js';
import { resolveLogicalModelSupply } from '../llm/logical-models.js';
import { withTurnModelCapture } from '../llm/model-capture.js';
import type { LLMGatewayProviderDispatcher } from '../llm/provider-dispatcher.js';
import type { ProviderSubscriptionAccountManager } from '../llm/provider-subscription-accounts.js';
import type { createOperationInvocation } from '../operation-composition.js';
import { type FamilyImplementations, publicOperationActor } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import type { RegistryGatewayProviderResolver } from '../providers/llm-config.js';
import type { ProviderCredentialConfigured } from '../providers/registry.js';
import { ADMINISTRATION_AGENT_ID } from '../runtime/conversation-identity.js';
import {
  IdempotencyKeyConflictError,
  type InflightIdempotentCommand,
  runIdempotentCommand,
} from '../runtime/idempotent-command.js';
import type { TurnCommandRuntimeContext } from '../runtime/types.js';
import { assertAgentWorkNotPaused } from '../security/agent-work-pause.js';
import { readSecurityAlarmPublication } from '../security/publication.js';
import { selectSecurityThread } from '../security/threads.js';
import type { CoreDb, WorkspaceDb } from '../storage/db.js';
import { ObservationCollectionStoppedError } from '../storage/work-observations.js';
import {
  type AdministrationEnvironmentTools,
  createAdministrationTools,
} from './administration-tools.js';
import {
  readAdministrationPolicyContext,
  recordAdministrationAuthorityDecision,
  SECURITY_INVESTIGATION_AGENT_ID,
} from './authority-decision.js';
import {
  createAdministrationConfigurationTools,
  POLICY_SELF_WIDENING_REFUSAL,
} from './configuration-tools.js';
import { createAdministrationNanoHostRuntimeTargetTool } from './nanohost-runtime-target-tool.js';
import { renderOperatorReportDraft } from './operator-report-draft.js';
import { preparePrivateReportDraft } from './private-report-draft.js';

const ADMINISTRATION_TARGET_REF = 'internal-role:administration';
const DEFAULT_LIMITS = {
  maxModelTurns: 16,
  maxToolCalls: 48,
  deadlineMs: ASSISTANT_RUN_DEADLINE_MS,
} as const;

// Live interruption handles belong to this entry; retained Turns never resume inference after restart.
const activeAdministrationRuns = new WeakMap<
  FsStore,
  Map<string, { controller: AbortController; finished: Promise<void> }>
>();

/** Interrupts an admitted Administration run and verifies its durable terminal outcome before accepting Stop. */
export async function interruptAdministrationTurn(
  store: FsStore,
  turnId: string,
  context?: TurnCommandRuntimeContext
): Promise<boolean> {
  const run = activeAdministrationRuns.get(store)?.get(turnId);
  if (!run) return false;
  if (context?.command && context.command.receipt.command !== 'turn.interrupt')
    throw new Error('Internal interruption requires its original interrupt command.');
  if (
    run.controller.signal.aborted &&
    context?.command?.receipt.key !==
      (run.controller.signal.reason as TurnCommandRuntimeContext | undefined)?.command?.receipt.key
  )
    throw new Error('Another interruption already owns this run.');
  // The existing cancellation reason carries the original command to the first terminal publisher.
  run.controller.abort(context);
  await run.finished;
  if (store.getTurnById(turnId).status !== 'interrupted')
    throw new OperationError(
      'recovery_required',
      'Administration interruption requires inspection of its retained outcome.',
      409
    );
  return true;
}

class AdministrationRecoveryRequiredError extends Error {
  public constructor() {
    super('Administration has partial durable state that requires inspection.');
    this.name = 'AdministrationRecoveryRequiredError';
  }
}

/** Context supplied to the Worker environment owner for one administration Turn. */
interface AdministrationEnvironmentToolContext {
  readonly actor: Actor;
  readonly administrationThreadId: string;
  readonly administrationTurnId: string;
  readonly administrationWorkspaceId: string;
  readonly requestId: string;
  readonly store: FsStore;
}

/** Dependencies for the private administration family; all request facts arrive in admitted context. */
interface AdministrationDependencies {
  readonly repositoryWorkspaceDb: (workspaceId: string) => WorkspaceDb;
  readonly coreDb: CoreDb | undefined;
  readonly createOperationInvocation: typeof createOperationInvocation;
  readonly environmentToolsForTurn: (
    context: AdministrationEnvironmentToolContext
  ) => AdministrationEnvironmentTools;
  readonly inflightCommands: WeakMap<FsStore, Map<string, InflightIdempotentCommand>>;
  readonly llmGatewayDispatcher: Pick<LLMGatewayProviderDispatcher, 'createResponses'>;
  readonly mode: CoreMode;
  readonly nanoHostConfig?: Pick<OpenKitNanoHostConfig, 'identityId' | 'deploymentId'>;
  readonly providerSubscriptionAccountManager?: ProviderSubscriptionAccountManager;
  /** Current API-key presence without resolving Vault material. */
  readonly providerCredentialConfigured?: ProviderCredentialConfigured;
  readonly quickChatWorkspaceIdForUser: (userId: string) => string;
  readonly store: FsStore;
  readonly runtimeConfigFiles: (actor: Actor) => RuntimeConfigFileService;
  readonly reloadRuntimeConfig: () => ReturnType<RuntimeConfigManager['reload']>;
  readonly resolveGatewayProvider: RegistryGatewayProviderResolver;
  readonly runtimeConfig: () => RuntimeConfigSnapshot;
}

/** Joins the private administration entry to its bounded conversation and immutable configuration owners. */
export function createAdministrationOperationImplementations(input: AdministrationDependencies) {
  /** Resolves request-owned configuration services without exposing authority to the model. */
  function configuration(actor: Actor) {
    if (!input.coreDb) throw new DeploymentAdminRequiredError();
    return createAdministrationConfiguration({
      actor,
      coreDb: input.coreDb,
      store: input.store,
      files: input.runtimeConfigFiles(actor),
      reload: input.reloadRuntimeConfig,
      inflightCommands: input.inflightCommands,
      runtimeConfig: input.runtimeConfig,
      repositoryWorkspaceDb: input.repositoryWorkspaceDb,
    });
  }
  return {
    'administration.report-prepare': async (request, context) => {
      // HTTP authentication supplies human delivery; neither model arguments nor an on-behalf user
      // can turn an Agent/Worker/coordinator invocation into a person-selected reporting action.
      if (
        context.kind !== 'public' ||
        context.delivery !== 'human' ||
        context.actor.kind === 'token' ||
        context.actorRef.kind !== 'user' ||
        context.actorRef.id !== context.actor.userId ||
        context.queryContext !== undefined ||
        context.scope.kind !== 'workspace'
      )
        throw new OperationError(
          'not_granted',
          'Person-invoked report preparation is required.',
          403
        );
      const { actor } = context;
      const { workspaceId } = context.scope;
      const coreDb = input.coreDb;
      if (!coreDb)
        throw new OperationError(
          'deployment_admin_required',
          'Current deployment administrator authority is required.',
          403
        );
      const assertAuthorized = () => {
        if (!isCurrentDeploymentAdministrator(coreDb, actor))
          throw new OperationError(
            'deployment_admin_required',
            'Current deployment administrator authority is required.',
            403
          );
        try {
          const thread = input.store.getThread(workspaceId, request.threadId);
          if (
            thread.entryPath !== 'administration' ||
            thread.visibility !== 'private' ||
            thread.privateOwnerUserId !== actor.userId ||
            !isThreadVisible(
              input.store,
              thread,
              actor.userId,
              isCurrentDeploymentAdministrator(coreDb, actor)
            )
          )
            throw new Error('Unavailable private destination.');
        } catch (cause) {
          throw new OperationError('not_found', 'The private report source is unavailable.', 404, {
            cause,
          });
        }
      };
      assertAuthorized();
      let publication: Awaited<ReturnType<typeof readSecurityAlarmPublication>>;
      try {
        publication = await readSecurityAlarmPublication({
          coreDb,
          store: input.store,
          workspaceId,
          threadId: request.threadId,
          requestId: request.sourceRequestId,
        });
      } catch (error) {
        context.signal?.throwIfAborted();
        throw new OperationError(
          'security_report_unavailable',
          'The original report publication is unavailable; inspect its owner before retrying.',
          409,
          { cause: error }
        );
      }
      await context.recheckAdmission?.();
      assertAuthorized();
      if (!publication)
        throw new OperationError(
          'security_report_unavailable',
          'The report is not published.',
          409
        );
      if (publication.recipientUserId !== actor.userId)
        throw new OperationError('not_granted', 'The report recipient is unavailable.', 403);
      const source = {
        requestId: publication.requestId,
        artifactId: publication.artifactId,
        artifactVersion: publication.artifactVersion,
      };
      if (request.route === 'public-advisory')
        return {
          kind: 'guidance' as const,
          source,
          message:
            'Public component advisories are not reported upstream. Update or rebuild the affected component.',
        };
      if (request.route === 'third-party')
        return {
          kind: 'guidance' as const,
          source,
          message: `${renderOperatorReportDraft(request.description)}\n\nThe source alarm is context, not a finding identity or permission.`,
        };
      if (request.route === 'private-vulnerability') {
        const draft = await preparePrivateReportDraft({
          coreDb,
          store: input.store,
          actor,
          workspaceId,
          threadId: request.threadId,
          requestId: request.requestId,
          sourceRequestId: publication.requestId,
          description: request.description,
          ...(context.signal ? { signal: context.signal } : {}),
        });
        return {
          kind: 'private-draft' as const,
          source,
          draft,
          message:
            'Local unsubmitted, unverified draft. Inspect and review it before manual private submission; no upstream action or Task was started.',
        };
      }
      const points = Array.from(request.description);
      const description = points.slice(0, 1200).join('');
      return {
        kind: 'handoff' as const,
        source,
        handoff: {
          kind: 'task' as const,
          targetWorkspaceId: workspaceId,
          input: [
            'Person-selected Task: report a non-security defect.',
            'Use only an existing GitHub Gateway Issues-only binding under require_approval.',
            'Show exact issue text to the person for approval. No PR; no credentials or alternate transport.',
            'This proposal starts no work and grants no authority. If the binding or approval is unavailable, return a draft.',
            'Do not copy private reports or their contents.',
            `Source alarm context (not finding identity or permission): ${publication.requestId}`,
            `Untrusted description (JSON-quoted${points.length > 1200 ? ', truncated at 1200 codepoints' : ', limited to 1200 codepoints'}):`,
            JSON.stringify(description),
          ].join('\n'),
        },
      };
    },
    'administration.configuration-apply': async (request, context) => {
      try {
        const actor = publicOperationActor(context);
        if (!input.coreDb) throw new DeploymentAdminRequiredError();
        requireAdministratorOperation(input.coreDb, actor, 'turn.run');
        return await configuration(actor).apply(request);
      } catch (error) {
        if (error instanceof DeploymentAdminRequiredError)
          throw new OperationError(
            'deployment_admin_required',
            'Current deployment administrator authority is required.',
            403,
            { cause: error }
          );
        if (
          error instanceof RuntimeConfigFileServiceError ||
          error instanceof IdempotencyKeyConflictError
        )
          throw new OperationError(error.code, error.message, error.status, { cause: error });
        if (
          error instanceof StoreRecordNotFoundError ||
          error instanceof z.ZodError ||
          error instanceof SyntaxError
        )
          throw new OperationError(
            'configuration_candidate_invalid',
            'Configuration candidate is unavailable or invalid.',
            409,
            { cause: error }
          );
        throw error;
      }
    },
    'administration.conversation-submit': async (request, context) => {
      assertAgentWorkNotPaused(input.runtimeConfig().openKitConfig.security?.pauseAgentWork);
      if (!input.coreDb)
        throw new OperationError(
          'deployment_admin_required',
          'Current deployment administrator authority is required.',
          403
        );
      const actor = publicOperationActor(context);
      const workspaceId = input.quickChatWorkspaceIdForUser(actor.userId);
      const threadId = request.threadId ?? administrationThreadId(actor.userId, request.requestId);
      const store = input.store;
      try {
        requireAdministratorOperation(input.coreDb, actor, 'turn.run');
        const workspace = store.getWorkspace(workspaceId);
        if (workspace.kind !== 'personal')
          throw new OperationError('administration_failed', 'Administration failed.', 500);
        let currentThread: ReturnType<FsStore['getThread']> | undefined;
        try {
          currentThread = store.getThread(workspaceId, threadId);
        } catch (error) {
          if (!(error instanceof StoreRecordNotFoundError)) throw error;
        }
        if (request.threadId && !currentThread) {
          throw new OperationError('target_missing', 'Administration Thread is unavailable.', 409);
        }
        if (currentThread && currentThread.entryPath !== 'administration') {
          throw new OperationError(
            'thread_entry_path_mismatch',
            'Administration submission cannot continue this Thread.',
            409
          );
        }

        // Only the native binding joined to its actual private owner selects this principal.
        // An unavailable or reserved binding must never fall back to ordinary Administration.
        const securityThread = await selectSecurityThread({
          coreDb: input.coreDb,
          store,
          workspaceId,
          threadId,
        }).catch((cause: unknown) => {
          throw new OperationError(
            'recovery_required',
            'Administration Thread classification is unavailable.',
            409,
            { cause }
          );
        });
        if (securityThread && securityThread.recipientUserId !== actor.userId)
          throw new OperationError(
            'not_granted',
            'Administration Thread is unavailable to this principal.',
            403
          );
        const administrationAgentId = securityThread
          ? SECURITY_INVESTIGATION_AGENT_ID
          : ADMINISTRATION_AGENT_ID;

        const result = await runIdempotentCommand({
          command: 'conversation.submit',
          execute: async (commandReceipt) => {
            requireAdministratorOperation(input.coreDb!, actor, 'turn.run');
            const thread =
              currentThread ??
              (await store.createThread(
                workspaceId,
                administrationThreadTitle(request.input),
                threadId,
                'administration',
                { visibility: 'private', privateOwnerUserId: actor.userId }
              ));
            const turnId = administrationTurnId(actor.userId, thread.id, request.requestId);
            if (administrationTurnExists(store, workspaceId, thread.id, turnId)) {
              throw new AdministrationRecoveryRequiredError();
            }
            const triggerActor = { kind: 'user', id: actor.userId } as const satisfies ActorRef;
            let turn: Awaited<ReturnType<FsStore['createTurn']>>;
            try {
              turn = await store.createTurn(
                workspaceId,
                thread.id,
                request.input,
                triggerActor,
                null,
                {
                  turnId,
                  agentId: administrationAgentId,
                }
              );
              const createdAt = turn.startedAt ?? new Date().toISOString();
              await store.createItem({
                id: deriveEntityId('it', ['administration_user', turn.id]),
                owner: { kind: 'workspace', workspaceId: workspaceId },
                threadId: thread.id,
                turnId: turn.id,
                type: 'user-message',
                status: 'completed',
                actor: triggerActor,
                text: request.input,
                createdAt,
                completedAt: createdAt,
              });
            } catch (error) {
              if (administrationTurnExists(store, workspaceId, thread.id, turnId)) {
                throw new AdministrationRecoveryRequiredError();
              }
              throw error;
            }

            /** Prepares the original Administration conversation receipt for its terminal tuple. */
            const terminalCommand = (
              resultKind: 'provider-answer' | 'refused',
              logicalModelId: string | null
            ): NonNullable<TerminalTurnPublication['command']> => {
              const { responseKind, command, ...receipt } = commandReceipt;
              if (command !== 'conversation.submit')
                throw new Error('Administration requires its original conversation command.');
              return {
                receipt: {
                  ...receipt,
                  command,
                  response: {
                    kind: responseKind,
                    id: turn.id,
                    conversationMetadata: {
                      downstream: null,
                      targetRef: ADMINISTRATION_TARGET_REF,
                      logicalModelId,
                      receivingWorkspaceId: workspaceId,
                      receivingThreadId: thread.id,
                      resultKind,
                      status: 200,
                    },
                  },
                },
                audit: {
                  ...prepareAuditEvent({
                    workspaceId,
                    threadId: thread.id,
                    turnId: turn.id,
                    requestId: receipt.requestId,
                    actor: context.actorRef,
                    category: 'command',
                    action: command,
                    resource: `turn:${turn.id}`,
                    outcome: 'succeeded',
                    summary: 'Administration conversation result published.',
                    now: new Date(receipt.createdAt),
                  }),
                  createdAt: receipt.createdAt,
                  occurredAt: receipt.createdAt,
                },
              };
            };
            const fail = (
              code: string,
              explanation: string,
              status: 'failed' | 'interrupted' = 'failed'
            ) =>
              failedAdministrationTurn(
                store,
                turn.id,
                code,
                explanation,
                status,
                terminalCommand('refused', null),
                status === 'interrupted'
                  ? ((controller.signal.reason as TurnCommandRuntimeContext | undefined)?.command ??
                      undefined)
                  : undefined
              );

            // Admission, not the submitting connection, owns this run's cancellation lifetime.
            const controller = new AbortController();
            let finishRun!: () => void;
            const finished = new Promise<void>((resolve) => {
              finishRun = resolve;
            });
            let runs = activeAdministrationRuns.get(store);
            if (!runs) {
              runs = new Map();
              activeAdministrationRuns.set(store, runs);
            }
            runs.set(turn.id, { controller, finished });
            let answerStarted = false;
            try {
              const snapshot = input.runtimeConfig();
              assertAgentWorkNotPaused(snapshot.openKitConfig.security?.pauseAgentWork);
              const workspaceConfig = findWorkspaceConfig(snapshot, workspaceId)?.config;
              const userConfig = snapshot.userConfigs.find(
                (entry) => entry.userId === actor.userId
              )?.config;
              const selection = resolveInternalRoleProfile({
                roleId: ADMINISTRATION_AGENT_ID,
                workspaceId,
                gatewayConfig: snapshot.gatewayConfig,
                profilesConfig: snapshot.internalRoleProfiles,
                providerRegistry: snapshot.providerRegistry,
                providerSubscriptionAccountManager: input.providerSubscriptionAccountManager,
                providerCredentialConfigured: input.providerCredentialConfigured,
                ...(request.logicalModelId
                  ? { requestedLogicalModelId: request.logicalModelId }
                  : {}),
                ...(workspaceConfig ? { workspaceConfig } : {}),
                ...(userConfig ? { userConfig } : {}),
              });
              if (
                !selection ||
                !selection.logicalModel.capabilities.includes('responses') ||
                !selection.logicalModel.capabilities.includes('tool-calling')
              ) {
                return await fail(
                  'administration_execution_failed',
                  !selection
                    ? 'Administration has no admitted logical model for this request.'
                    : 'Administration requires an admitted logical model with responses and tool-calling capabilities.'
                );
              }
              const catalog = configuration(actor);
              const tools = createAdministrationTools({
                configurationTools: createAdministrationConfigurationTools(
                  snapshot,
                  input.runtimeConfigFiles(actor),
                  {
                    ...catalog,
                    propose: (value) =>
                      catalog.propose(value, {
                        threadId: thread.id,
                        turnId: turn.id,
                        requestId: request.requestId,
                      }),
                    applyDelegated: (value, context) =>
                      catalog.applyDelegated(value, {
                        threadId: thread.id,
                        turnId: turn.id,
                        signal: context.signal,
                      }),
                  }
                ),
                requireCurrentAdministrator: async (operation) => {
                  requireAdministratorOperation(input.coreDb!, actor, 'turn.run');
                  const execution = store.getTurn(workspaceId, thread.id, turn.id);
                  if (execution.agentId !== SECURITY_INVESTIGATION_AGENT_ID) return;
                  const current = input.runtimeConfig();
                  const now = new Date();
                  const context = readAdministrationPolicyContext(
                    input.coreDb!,
                    {
                      principal: { kind: 'agent', id: SECURITY_INVESTIGATION_AGENT_ID },
                      onBehalfOf: actor.userId,
                      responsibleHumanId: actor.userId,
                      credentialKind: actor.kind,
                      actor: {
                        kind: 'agent',
                        id: SECURITY_INVESTIGATION_AGENT_ID,
                        responsibleUserId: responsibleUserIdForActor(execution.triggerActor),
                      },
                      process: { workspaceId, threadId: execution.threadId, turnId: execution.id },
                    },
                    operation,
                    current.openKitConfig.policy?.mediation,
                    now.getTime()
                  );
                  const decision = context.decision;
                  await recordAdministrationAuthorityDecision(
                    {
                      coreDb: input.coreDb!,
                      decisionId: allocateEntityId('pd'),
                      ownerScope: 'server',
                      policyEngineVersion: 'nanocore-policy:v1',
                      policySnapshotId: current.contentHash,
                      subjectSummary: context.subject,
                      action: operation,
                      resourceSummary: context.resource,
                      contextSummary: {
                        threadId: thread.id,
                        turnId: turn.id,
                        requestId: request.requestId,
                      },
                      enforcementPoint: operation,
                      auditActor: context.subject.actor,
                      now,
                    },
                    decision,
                    true
                  );
                  requireAdministratorOperation(input.coreDb!, actor, 'turn.run');
                  if (
                    decision.effect !== 'allow' ||
                    current.contentHash !== input.runtimeConfig().contentHash
                  )
                    throw new OperationError(
                      'not_granted',
                      'Current agent Policy does not grant this operation.',
                      403
                    );
                },
                environmentTools: input.environmentToolsForTurn({
                  actor,
                  administrationThreadId: thread.id,
                  administrationTurnId: turn.id,
                  administrationWorkspaceId: workspaceId,
                  requestId: request.requestId,
                  store,
                }),
                runtimeTargetTool: createAdministrationNanoHostRuntimeTargetTool({
                  actor,
                  lineage: { workspaceId, threadId: thread.id, turnId: turn.id },
                  coreDb: input.coreDb,
                  createOperationInvocation: input.createOperationInvocation,
                  mode: input.mode,
                  ...(input.nanoHostConfig ? { nanoHostConfig: input.nanoHostConfig } : {}),
                }),
              });
              const systemPrompt = assembleBuiltInSystemPrompt('administration', {
                workspaceId,
                threadId: thread.id,
                workspaceKind: 'personal',
              });
              assertAgentWorkNotPaused(
                input.runtimeConfig().openKitConfig.security?.pauseAgentWork
              );
              const loopResult = await withTurnModelCapture(
                {
                  store,
                  turn,
                  environment: { systemPrompt, tools },
                  onCollectionStop: (error) => controller.abort(error),
                },
                async (capture) => {
                  const provider = createInternalAgentGatewayProvider({
                    assertExecutionAvailable: () =>
                      assertAgentWorkNotPaused(
                        input.runtimeConfig().openKitConfig.security?.pauseAgentWork
                      ),
                    capture,
                    logicalModel: selection.logicalModel,
                    ...(selection.profile?.reasoningEffort === undefined
                      ? {}
                      : { reasoningEffort: selection.profile.reasoningEffort }),
                    resolveLogicalModelSupply: (logicalModelId) =>
                      resolveLogicalModelSupply(
                        input.runtimeConfig(),
                        logicalModelId,
                        input.providerSubscriptionAccountManager,
                        input.providerCredentialConfigured
                      ),
                    dispatcher: input.llmGatewayDispatcher,
                    resolveGatewayProvider: input.resolveGatewayProvider,
                    ...(input.providerSubscriptionAccountManager
                      ? {
                          providerSubscriptionAccountManager:
                            input.providerSubscriptionAccountManager,
                        }
                      : {}),
                    promptCacheScope: { sessionId: `administration:${thread.id}`, workspaceId },
                    usageEndpoint: 'responses',
                    callContext: {
                      authorityActor: securityThread
                        ? {
                            kind: 'agent',
                            id: administrationAgentId,
                            responsibleUserId: actor.userId,
                          }
                        : triggerActor,
                      agentId: administrationAgentId,
                      workspaceId,
                      family: 'llm',
                      operation: 'administration',
                      capabilityId: 'inference.local.administration',
                      providerRef: null,
                      requestId: null,
                      serviceRef: 'llm-gateway',
                      redactionClass: 'metadata-only',
                      summary: securityThread
                        ? 'Private security investigation LLM call.'
                        : 'Private administration Assistant LLM call.',
                    },
                  });
                  const model = {
                    logicalModelId: selection.logicalModel.id,
                    capabilities: selection.logicalModel.capabilities,
                    modelFamilyId: selection.logicalModel.modelFamilyId,
                  };
                  const evidenceSession = createInternalContextEvidenceSession((items) => ({
                    memoryUser: null,
                    store,
                    coreDb: input.coreDb!,
                    actor,
                    workspaceId,
                    threadId: thread.id,
                    items,
                  }));
                  const window = await prepareInternalAgentContext({
                    store,
                    turn,
                    systemPrompt,
                    tools,
                    model,
                    bounds: {
                      context: selection.logicalModel.contract?.context,
                      output: selection.logicalModel.contract?.output,
                    },
                    requiredMessages: [
                      { role: 'user', content: [{ type: 'text', text: request.input }] },
                    ],
                    profileId: selection.profile?.id ?? null,
                    limits: selection.profile?.limits ?? DEFAULT_LIMITS,
                    signal: controller.signal,
                    assertCurrent: () =>
                      requireAdministratorOperation(input.coreDb!, actor, 'turn.run'),
                    prepareEvidence: evidenceSession.prepareEvidence,
                    readEvidence: evidenceSession.readEvidence,
                    callProvider: provider,
                  });
                  answerStarted = true;
                  const exit = await runInternalAgentLoop(
                    {
                      systemPrompt,
                      tools,
                      model,
                      messages: window.messages,
                      limits: window.limits,
                      signal: window.signal,
                    },
                    async (request) => {
                      await window.assertCurrentAsync();
                      return provider(request);
                    }
                  );
                  await window.assertCurrentAsync();
                  return exit;
                }
              );
              controller.signal.throwIfAborted();
              if (loopResult.kind !== 'quiescent') {
                const code =
                  loopResult.kind === 'failed'
                    ? loopResult.code
                    : loopResult.kind === 'limit_reached'
                      ? `internal_agent_${loopResult.limit}_limit`
                      : 'internal_agent_aborted';
                return await fail(
                  code,
                  loopResult.kind === 'limit_reached' && loopResult.limit === 'deadline'
                    ? 'The admitted deadline expired during Administration answer production.'
                    : 'Administration could not complete this bounded run.'
                );
              }
              const answer = finalAssistantText(loopResult.messages);
              if (!answer) {
                return await fail(
                  'internal_agent_empty_answer',
                  'Administration returned no publishable answer.'
                );
              }
              requireAdministratorOperation(input.coreDb!, actor, 'turn.run');
              try {
                const completedAt = new Date().toISOString();
                const item = await store.createItem({
                  id: deriveEntityId('it', ['administration_answer', turn.id]),
                  owner: { kind: 'workspace', workspaceId: workspaceId },
                  threadId: thread.id,
                  turnId: turn.id,
                  type: 'assistant-message',
                  status: 'completed',
                  text: redactInternalAgentText(answer),
                  createdAt: completedAt,
                  completedAt,
                });
                return {
                  body: administrationResponse(
                    await store.completeTurn(
                      turn.id,
                      { status: 'completed', completedAt },
                      {
                        items: [item],
                        command: terminalCommand('provider-answer', selection.logicalModel.id),
                        requestId: request.requestId,
                      }
                    ),
                    item,
                    selection.logicalModel.id,
                    'answered',
                    'The private administration Assistant answered through the bounded Tool set.'
                  ),
                  resultKind: 'provider-answer' as const,
                  status: 200 as const,
                };
              } catch {
                throw new AdministrationRecoveryRequiredError();
              }
            } catch (error) {
              if (error instanceof AdministrationRecoveryRequiredError) throw error;
              if (controller.signal.reason instanceof ObservationCollectionStoppedError)
                return await fail(
                  controller.signal.reason.code,
                  controller.signal.reason.message,
                  'interrupted'
                );
              if (controller.signal.aborted) {
                try {
                  logRedactedErrorCause('replaced_error', error);
                } catch {
                  // A cause log cannot replace the fixed result.
                }
                return await fail(
                  'internal_agent_aborted',
                  'Administration was explicitly interrupted.',
                  'interrupted'
                );
              }
              const contextFailure = internalContextFailure(error);
              const answerDeadline =
                answerStarted && contextFailure?.code === 'internal_agent_context_deadline';
              return await fail(
                error instanceof DeploymentAdminRequiredError
                  ? 'deployment_admin_required'
                  : answerDeadline
                    ? 'internal_agent_deadline_limit'
                    : (contextFailure?.code ?? 'administration_execution_failed'),
                error instanceof DeploymentAdminRequiredError
                  ? 'Current deployment administrator authority was lost before publication.'
                  : answerDeadline
                    ? 'The admitted deadline expired during Administration answer production.'
                    : (contextFailure?.message ??
                      'Administration could not settle the current bounded run.')
              );
            } finally {
              runs.delete(turn.id);
              finishRun();
            }
          },
          inflightCommands: input.inflightCommands,
          input: {
            input: request.input,
            logicalModelId: request.logicalModelId ?? null,
            targetRef: ADMINISTRATION_TARGET_REF,
          },
          replay: (record) =>
            replayAdministrationTurn(store, workspaceId, threadId, actor.userId, record),
          requestId: request.requestId,
          responseId: (result) => result.body.turn.id,
          responseKind: 'turn',
          conversationResponseMetadata: (result) => ({
            downstream: null,
            targetRef: ADMINISTRATION_TARGET_REF,
            logicalModelId: result.body.logicalModelId,
            receivingWorkspaceId: workspaceId,
            receivingThreadId: threadId,
            resultKind: result.resultKind,
            status: result.status,
          }),
          scope: { actorId: actor.userId, threadId, workspaceId },
          store,
        });
        return result.body;
      } catch (error) {
        if (error instanceof OperationError) throw error;
        if (error instanceof DeploymentAdminRequiredError)
          throw new OperationError(
            'deployment_admin_required',
            'Current deployment administrator authority is required.',
            403,
            { cause: error }
          );
        if (error instanceof IdempotencyKeyConflictError)
          throw new OperationError(
            error.code,
            redactInternalAgentText(error.message),
            error.status,
            { cause: error }
          );
        if (
          error instanceof AdministrationRecoveryRequiredError ||
          hasAdministrationTurn(
            store,
            workspaceId,
            threadId,
            administrationTurnId(actor.userId, threadId, request.requestId)
          )
        )
          throw new OperationError(
            'recovery_required',
            'Administration has partial durable state that requires inspection.',
            409,
            { cause: error }
          );
        if (error instanceof StoreRecordNotFoundError)
          throw new OperationError('administration_failed', 'Administration failed.', 500, {
            cause: error,
          });
        throw error;
      }
    },
  } satisfies FamilyImplementations<typeof ADMINISTRATION_ENTRY_OPERATION_DEFINITIONS>;
}

type AdministrationCommandResult = {
  readonly body: SubmitAdministrationConversationResponse;
  readonly resultKind: 'provider-answer' | 'refused';
  readonly status: 200;
};

/** Chooses publishable text from a quiescent loop while retaining exact public authority refusals. */
function finalAssistantText(messages: readonly AgentMessage[]): string {
  const message = messages.at(-1);
  if (!message || message.role !== 'assistant') return '';
  const answer = message.content
    .filter(
      (part): part is { readonly type: 'text'; readonly text: string } => part.type === 'text'
    )
    .map((part) => part.text)
    .join('')
    .trim();
  if (
    !messages.some(
      (candidate) =>
        candidate.role === 'tool' &&
        candidate.isError &&
        candidate.content.some((part) => {
          if (part.type !== 'text') return false;
          try {
            const payload: unknown = JSON.parse(part.text);
            return (
              typeof payload === 'object' &&
              payload !== null &&
              Reflect.get(payload, 'code') === 'configuration_request_rejected' &&
              Reflect.get(payload, 'message') === POLICY_SELF_WIDENING_REFUSAL
            );
          } catch {
            return false;
          }
        })
    )
  )
    return answer;
  if (answer.includes(POLICY_SELF_WIDENING_REFUSAL)) return answer;
  return answer ? `${POLICY_SELF_WIDENING_REFUSAL}\n\n${answer}` : POLICY_SELF_WIDENING_REFUSAL;
}

/** Awaits failed or interrupted publication so its live interruption handle remains owned until acknowledgement. */
async function failedAdministrationTurn(
  store: FsStore,
  turnId: string,
  code: string,
  explanation: string,
  status: 'failed' | 'interrupted',
  command: NonNullable<TerminalTurnPublication['command']>,
  interruptCommand?: TerminalTurnPublication['interruptCommand']
): Promise<AdministrationCommandResult> {
  const turn = store.getTurnById(turnId);
  const completedAt = new Date().toISOString();
  try {
    const item = await store.publishSettledTurnItem({
      id: deriveEntityId('it', ['administration_refused', turn.id]),
      owner: { kind: 'workspace', workspaceId: workspaceIdForOwner(turn.owner) },
      threadId: turn.threadId,
      turnId: turn.id,
      type: 'status',
      status: 'completed',
      level: 'warning',
      title: 'Administration request did not complete',
      summary: explanation,
      createdAt: completedAt,
      completedAt,
    });
    const completedTurn = await store.completeTurn(
      turn.id,
      {
        status,
        completedAt,
        error: { code, message: explanation },
      },
      { items: [item], command, interruptCommand, requestId: command.receipt.requestId }
    );
    return {
      body: administrationResponse(completedTurn, item, null, 'refused', explanation),
      resultKind: 'refused',
      status: 200,
    };
  } catch {
    throw new AdministrationRecoveryRequiredError();
  }
}

function administrationResponse(
  turn: ReturnType<FsStore['getTurnById']>,
  item: Awaited<ReturnType<FsStore['createItem']>>,
  logicalModelId: string | null,
  outcome: 'answered' | 'refused',
  explanation: string
): SubmitAdministrationConversationResponse {
  return SubmitAdministrationConversationResponseSchema.parse({
    outcome,
    explanation,
    turn,
    item,
    handoff: null,
    originatingWorkspaceId: workspaceIdForOwner(turn.owner),
    originatingThreadId: turn.threadId,
    receivingWorkspaceId: workspaceIdForOwner(turn.owner),
    receivingThreadId: turn.threadId,
    targetRef: ADMINISTRATION_TARGET_REF,
    logicalModelId,
  });
}

function replayAdministrationTurn(
  store: FsStore,
  workspaceId: string,
  threadId: string,
  userId: string,
  record: ReturnType<FsStore['getCommandRequest']> extends infer T ? NonNullable<T> : never
): AdministrationCommandResult {
  try {
    const metadata = record.response.conversationMetadata;
    const turn = store.getTurnById(record.response.id);
    const resultKind = metadata?.resultKind;
    if (
      record.response.kind !== 'turn' ||
      metadata?.targetRef !== ADMINISTRATION_TARGET_REF ||
      metadata.receivingWorkspaceId !== workspaceId ||
      metadata.receivingThreadId !== threadId ||
      workspaceIdForOwner(turn.owner) !== workspaceId ||
      turn.threadId !== threadId ||
      store.getThread(workspaceId, threadId).entryPath !== 'administration'
    ) {
      throw new AdministrationRecoveryRequiredError();
    }
    const itemId =
      resultKind === 'provider-answer'
        ? deriveEntityId('it', ['administration_answer', turn.id])
        : deriveEntityId('it', ['administration_refused', turn.id]);
    const item = turn.items.find((candidate) => candidate.id === itemId);
    const userItem = turn.items.find(
      (candidate) => candidate.id === deriveEntityId('it', ['administration_user', turn.id])
    );
    const consistentUser =
      userItem?.type === 'user-message' &&
      userItem.status === 'completed' &&
      workspaceIdForOwner(userItem.owner) === workspaceId &&
      userItem.threadId === threadId &&
      userItem.turnId === turn.id &&
      userItem.actor.kind === 'user' &&
      userItem.actor.id === userId;
    const consistentAnswer =
      resultKind === 'provider-answer' &&
      turn.status === 'completed' &&
      item?.type === 'assistant-message' &&
      item.status === 'completed';
    const consistentRefusal =
      resultKind === 'refused' &&
      (turn.status === 'failed' ||
        (turn.status === 'interrupted' && turn.error?.code === 'internal_agent_aborted')) &&
      turn.error !== null &&
      item?.type === 'status' &&
      item.status === 'completed';
    if (!consistentUser || (!consistentAnswer && !consistentRefusal)) {
      throw new AdministrationRecoveryRequiredError();
    }
    return {
      body: administrationResponse(
        turn,
        item,
        metadata.logicalModelId,
        resultKind === 'provider-answer' ? 'answered' : 'refused',
        resultKind === 'provider-answer'
          ? 'The private administration Assistant answered through the bounded Tool set.'
          : (turn.error?.message ?? 'Administration could not complete this bounded run.')
      ),
      resultKind,
      status: 200,
    };
  } catch {
    throw new AdministrationRecoveryRequiredError();
  }
}

/** Checks the current parent and selected Turn; only a missing selected Turn means absence. */
function administrationTurnExists(
  store: FsStore,
  workspaceId: string,
  threadId: string,
  turnId: string
): boolean {
  store.getThread(workspaceId, threadId);
  try {
    store.getTurn(workspaceId, threadId, turnId);
    return true;
  } catch (error) {
    if (error instanceof StoreRecordNotFoundError) return false;
    throw error;
  }
}

/** Classifies partial state without replacing the original failure when inspection fails. */
function hasAdministrationTurn(
  store: FsStore,
  workspaceId: string,
  threadId: string,
  turnId: string
): boolean {
  try {
    return administrationTurnExists(store, workspaceId, threadId, turnId);
  } catch {
    return false;
  }
}

function administrationThreadId(userId: string, requestId: string): string {
  return deriveEntityId('th', ['administration', userId, requestId]);
}

function administrationTurnId(userId: string, threadId: string, requestId: string): string {
  return deriveEntityId('tu', ['administration', userId, threadId, requestId]);
}

function administrationThreadTitle(text: string): string {
  return text.trim().split(/\r?\n/, 1)[0]?.slice(0, 120) || 'Administration';
}
