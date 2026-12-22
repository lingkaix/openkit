import {
  type SubmitAdministrationConversationRequest,
  type SubmitAdministrationConversationResponse,
  SubmitAdministrationConversationResponseSchema,
} from '@openkit/app-api-schemas';
import { ASSISTANT_RUN_DEADLINE_MS } from '@openkit/config-schema';
import { type ActorRef, allocateEntityId, type Turn } from '@openkit/protocol';
import { outputArtifact } from '../artifacts.js';
import type { Actor } from '../auth/identity.js';
import {
  DeploymentAdminRequiredError,
  requireAdministratorOperation,
} from '../auth/operation-authorizer.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import type { CoreServices } from '../composition/core-module.js';
import type { GatewayModule } from '../composition/gateway.js';
import { captureCoverageOf } from '../config/runtime-config.js';
import { RuntimeConfigFileService } from '../config/runtime-config-files.js';
import { findWorkspaceConfig } from '../config/workspace-config-lookup.js';
import {
  type AssistantOutcome,
  type AssistantRun,
  type AssistantTurns,
  assistantResultItem,
} from '../internal-agents/assistant-turn.js';
import { assembleBuiltInSystemPrompt } from '../internal-agents/builtin-prompts.js';
import { createInternalAgentGatewayProvider } from '../internal-agents/gateway-provider.js';
import { type AgentMessage, runInternalAgentLoop } from '../internal-agents/internal-agent-loop.js';
import {
  type ResolvedInternalRoleProfile,
  resolveInternalRoleProfile,
} from '../internal-agents/profile-resolver.js';
import {
  internalContextFailure,
  prepareInternalAgentContext,
} from '../internal-agents/rolling-context.js';
import { StoreRecordNotFoundError } from '../lib/store-errors.js';
import { resolveLogicalModelSupply } from '../llm/logical-models.js';
import { recordTurnEnvironment } from '../llm/model-capture.js';
import { workspaceAuthority } from '../operation-admission.js';
import { OperationError } from '../operation-error.js';
import { ADMINISTRATION_AGENT_ID } from '../runtime/conversation-identity.js';
import type { ConversationMessage } from '../runtime/conversation-turns.js';
import { getThread, type WorkspaceHistoryScope } from '../runtime/work-history.js';
import { assertAgentWorkNotPaused } from '../security/agent-work-pause.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import {
  type AdministrationEnvironmentTools,
  createAdministrationTools,
} from './administration-tools.js';
import {
  createAdministrationConfigurationTools,
  POLICY_SELF_WIDENING_REFUSAL,
} from './configuration-tools.js';
import {
  createAdministrationEnvironmentCandidateTools,
  createAdministrationEnvironmentTools,
} from './environment-tools.js';
import { createAdministrationNanoHostRuntimeTargetTool } from './nanohost-runtime-target-tool.js';

const TARGET_REF = 'internal-role:administration';
const DEFAULT_LIMITS = {
  maxModelTurns: 16,
  maxToolCalls: 48,
  deadlineMs: ASSISTANT_RUN_DEADLINE_MS,
} as const;

/** One administrator's message, admitted for the person's own Workspace. */
export interface AdministrationMessage {
  readonly request: SubmitAdministrationConversationRequest;
  readonly history: WorkspaceHistoryScope;
  readonly actor: Actor;
  readonly actorRef: ActorRef;
  readonly authentication: ConversationMessage['authentication'];
}

type Refusal = Extract<AssistantOutcome, { kind: 'refused' }>;

const refused = (code: string, explanation: string): Refusal => ({
  kind: 'refused',
  code,
  explanation,
});

/**
 * The private conversation in which an administrator inspects the server and prepares changes.
 *
 * It lives in the person's own Workspace and nobody else can continue it. A model never gains
 * authority: each of its calls runs with what the person may do at that moment.
 */
export function createAdministrationConversation(
  services: CoreServices,
  gateway: GatewayModule,
  turns: AssistantTurns
) {
  const { admission, dataRoot, runtimeConfig, invoke } = services;

  /** Runs `use` with the current authority of the person, who must be an administrator now. */
  const asAdministrator = <T>(actor: Actor, use: () => Promise<T>): Promise<T> =>
    withWorkerWorkspaceMembership(
      admission,
      { ...workspaceAuthority(admission, actor), mode: 'all' },
      async () => {
        requireAdministratorOperation(admission, actor, 'turn.run');
        return await use();
      }
    );

  /** Refuses a request before anything of it is recorded. */
  const requireAdministrator = (actor: Actor) =>
    asAdministrator(actor, async () => {}).catch((error: unknown) => {
      if (!(error instanceof DeploymentAdminRequiredError)) throw error;
      throw new OperationError(
        'deployment_admin_required',
        'Current deployment administrator authority is required.',
        403,
        { cause: error }
      );
    });

  const assertNotPaused = () =>
    assertAgentWorkNotPaused(runtimeConfig.current().openKitConfig.security?.pauseAgentWork);

  function selectModel(message: AdministrationMessage) {
    const { actor, history, request } = message;
    const snapshot = runtimeConfig.current();
    const { workspaceId } = history.owner;
    const workspaceConfig = findWorkspaceConfig(snapshot, workspaceId)?.config;
    const userConfig = snapshot.userConfigs.find(({ userId }) => userId === actor.userId)?.config;
    return resolveInternalRoleProfile({
      roleId: ADMINISTRATION_AGENT_ID,
      workspaceId,
      gatewayConfig: snapshot.gatewayConfig,
      profilesConfig: snapshot.internalRoleProfiles,
      providerRegistry: snapshot.providerRegistry,
      providerSubscriptionAccountManager: gateway.providerSubscriptionAccountManager,
      providerCredentialConfigured: gateway.providerCredentialConfigured,
      ...(request.logicalModelId ? { requestedLogicalModelId: request.logicalModelId } : {}),
      ...(workspaceConfig ? { workspaceConfig } : {}),
      ...(userConfig ? { userConfig } : {}),
    });
  }

  function environmentTools(actor: Actor, run: AssistantRun): AdministrationEnvironmentTools {
    // The operations admit each call again; a model's call never counts as one that a person made.
    const entry = { kind: 'public', actor, delivery: 'model', signal: run.signal } as const;
    return createAdministrationEnvironmentTools({
      actor,
      operations: {
        list: ({ workspaceId }, input) =>
          invoke('worker-environment.list', { ...input, workspaceId }, entry),
        status: ({ workspaceId }, input) =>
          invoke('worker-environment.status', { ...input, workspaceId }, entry),
      },
      candidateTools: createAdministrationEnvironmentCandidateTools({
        actor,
        administrationThreadId: run.turn.threadId,
        administrationTurnId: run.turn.id,
        // The operation accepts the preparation and answers with its Turn, which the model can inspect.
        prepare: (_context, { mode, ...input }) =>
          invoke(`worker-environment.${mode}`, input as never, entry),
      }),
    });
  }

  function createTools(message: AdministrationMessage, run: AssistantRun) {
    const { actor, request, history } = message;
    const { turn } = run;
    return createAdministrationTools({
      asAdministrator: (use) => asAdministrator(actor, use),
      configurationTools: createAdministrationConfigurationTools({
        dataRoot,
        actor,
        snapshot: runtimeConfig.current(),
        runtimeConfig: () => runtimeConfig.current(),
        files: new RuntimeConfigFileService({
          dataRoot,
          workspaceIds: [],
          userId: actor.userId,
          runtimeConfigManager: runtimeConfig,
          readRuntimeConfigStatus: () => runtimeConfig.status(),
        }),
        publish: async (body) => {
          const { id, contentDigest } = await outputArtifact(
            { ...history, caller: CORE_CALLER, signal: run.signal },
            {
              turnId: turn.id,
              requestId: request.requestId,
              artifactId: allocateEntityId('ar'),
              kind: 'report',
              title: 'Configuration candidate and outcome',
              content: { format: 'json', body },
            }
          );
          return { artifactId: id, artifactVersion: 1, contentDigest };
        },
      }),
      environmentTools: environmentTools(actor, run),
      runtimeTargetTool: createAdministrationNanoHostRuntimeTargetTool({
        actor,
        invoke,
        lineage: {
          workspaceId: history.owner.workspaceId,
          threadId: turn.threadId,
          turnId: turn.id,
        },
      }),
    });
  }

  function createProvider(
    { history, actorRef }: AdministrationMessage,
    { turn }: AssistantRun,
    { logicalModel, profile }: ResolvedInternalRoleProfile
  ) {
    const { workspaceId } = history.owner;
    const { dispatcher, resolveGatewayProvider } = gateway;
    const { providerSubscriptionAccountManager, providerCredentialConfigured } = gateway;
    return createInternalAgentGatewayProvider({
      assertExecutionAvailable: assertNotPaused,
      capture: {
        owner: { scope: 'workspace', dataRoot, workspaceId },
        threadId: turn.threadId,
        turnId: turn.id,
      },
      logicalModel,
      ...(profile?.reasoningEffort === undefined
        ? {}
        : { reasoningEffort: profile.reasoningEffort }),
      resolveLogicalModelSupply: (logicalModelId) =>
        resolveLogicalModelSupply(
          runtimeConfig.current(),
          logicalModelId,
          providerSubscriptionAccountManager,
          providerCredentialConfigured
        ),
      dispatcher,
      resolveGatewayProvider,
      providerSubscriptionAccountManager,
      promptCacheScope: { sessionId: `administration:${turn.threadId}`, workspaceId },
      usageEndpoint: 'responses',
      callContext: {
        authorityActor: actorRef,
        agentId: ADMINISTRATION_AGENT_ID,
        workspaceId,
        family: 'llm',
        operation: 'administration',
        capabilityId: 'inference.local.administration',
        providerRef: null,
        requestId: null,
        serviceRef: 'llm-gateway',
        redactionClass: 'metadata-only',
        summary: 'Private administration Assistant LLM call.',
      },
    });
  }

  async function answer(
    message: AdministrationMessage,
    run: AssistantRun
  ): Promise<AssistantOutcome> {
    const { actor, history, request } = message;
    const { turn, signal } = run;
    let answering = false;
    try {
      assertNotPaused();
      const selection = selectModel(message);
      if (!selection)
        return refused(
          'administration_execution_failed',
          'Administration has no admitted logical model for this request.'
        );
      const { logicalModel, profile } = selection;
      if (
        !logicalModel.capabilities.includes('responses') ||
        !logicalModel.capabilities.includes('tool-calling')
      )
        return refused(
          'administration_execution_failed',
          'Administration requires an admitted logical model with responses and tool-calling capabilities.'
        );
      const tools = createTools(message, run);
      const systemPrompt = assembleBuiltInSystemPrompt('administration', {
        workspaceId: history.owner.workspaceId,
        threadId: turn.threadId,
        workspaceKind: 'personal',
      });
      await recordTurnEnvironment({ ...history, caller: CORE_CALLER }, turn.id, {
        systemPrompt,
        tools,
      });
      const provider = createProvider(message, run, selection);
      const model = {
        logicalModelId: logicalModel.id,
        capabilities: logicalModel.capabilities,
        modelFamilyId: logicalModel.modelFamilyId,
      };
      const window = await prepareInternalAgentContext({
        history,
        turn,
        systemPrompt,
        tools,
        model,
        bounds: logicalModel.contract ?? { context: undefined, output: undefined },
        requiredMessages: [{ role: 'user', content: [{ type: 'text', text: request.input }] }],
        profileId: profile?.id ?? null,
        limits: profile?.limits ?? DEFAULT_LIMITS,
        signal,
        assertCurrent: () => asAdministrator(actor, async () => {}),
        callProvider: provider,
      });
      answering = true;
      const exit = await runInternalAgentLoop(
        {
          systemPrompt,
          tools,
          model,
          messages: window.messages,
          limits: window.limits,
          signal: window.signal,
        },
        async (call) => {
          await window.assertCurrent();
          return provider(call);
        }
      );
      // The answer is shown only to somebody who is still an administrator.
      await window.assertCurrent();
      if (exit.kind === 'quiescent') {
        const text = answerText(exit.messages);
        return text
          ? { kind: 'answered', text }
          : refused(
              'internal_agent_empty_answer',
              'Administration returned no publishable answer.'
            );
      }
      return refused(
        exit.kind === 'failed'
          ? exit.code
          : exit.kind === 'limit_reached'
            ? `internal_agent_${exit.limit}_limit`
            : 'internal_agent_aborted',
        'Administration could not complete this bounded run.'
      );
    } catch (error) {
      if (signal.aborted)
        return refused('internal_agent_aborted', 'Administration was interrupted.');
      if (error instanceof DeploymentAdminRequiredError)
        return refused(
          'deployment_admin_required',
          'Current deployment administrator authority was lost before publication.'
        );
      const failure = internalContextFailure(error);
      if (!failure) throw error;
      return answering && failure.code === 'internal_agent_context_deadline'
        ? refused(
            'internal_agent_deadline_limit',
            'The admitted deadline expired during Administration answer production.'
          )
        : refused(failure.code, failure.message);
    }
  }

  /** Answers one message. A repeat of the request returns the first answer. */
  return async (
    message: AdministrationMessage
  ): Promise<SubmitAdministrationConversationResponse> => {
    const { request, history, actor, actorRef, authentication } = message;
    assertNotPaused();
    await requireAdministrator(actor);
    if (request.threadId) await requireOwnThread(history, request.threadId, actor.userId);
    const turn = await turns.submit(
      history,
      {
        userId: actor.userId,
        actor: actorRef,
        authentication,
        requestId: request.requestId,
        entryPath: 'administration',
        threadId: request.threadId ?? null,
        name: request.input.split(/\r?\n/, 1)[0]?.trim().slice(0, 120) || 'Administration',
        agentId: ADMINISTRATION_AGENT_ID,
        text: request.input,
        logicalModelId: request.logicalModelId ?? null,
        targetRef: TARGET_REF,
        captureCoverage: captureCoverageOf(runtimeConfig.current(), history.owner.workspaceId),
      },
      { name: 'Administration', answer: (run) => answer(message, run) }
    );
    return response(turn, history.owner.workspaceId);
  };
}

/** A Thread of somebody else is reported like one that does not exist. */
async function requireOwnThread(
  history: WorkspaceHistoryScope,
  threadId: string,
  userId: string
): Promise<void> {
  const thread = await getThread(history, threadId).catch((error: unknown) => {
    if (error instanceof StoreRecordNotFoundError) return null;
    throw error;
  });
  if (!thread || (thread.visibility === 'private' && thread.privateOwnerUserId !== userId))
    throw new OperationError('target_missing', 'Administration Thread is unavailable.', 409);
  if (thread.entryPath !== 'administration')
    throw new OperationError(
      'thread_entry_path_mismatch',
      'Administration submission cannot continue this Thread.',
      409
    );
}

/** Builds the response from the stored Turn, so that a repeat gives the same one. */
function response(turn: Turn, workspaceId: string): SubmitAdministrationConversationResponse {
  const item = assistantResultItem(turn);
  const answered = turn.status === 'completed';
  return SubmitAdministrationConversationResponseSchema.parse({
    outcome: answered ? 'answered' : 'refused',
    explanation: answered
      ? 'The private administration Assistant answered through the bounded Tool set.'
      : (turn.error?.message ?? 'Administration was explicitly interrupted.'),
    turn,
    item,
    handoff: null,
    originatingWorkspaceId: workspaceId,
    originatingThreadId: turn.threadId,
    receivingWorkspaceId: workspaceId,
    receivingThreadId: turn.threadId,
    targetRef: TARGET_REF,
    logicalModelId: answered ? (turn.internalExecution?.logicalModelId ?? null) : null,
  });
}

/** The text of the answer. A refusal to widen one's own authority is always part of it. */
function answerText(messages: readonly AgentMessage[]): string {
  const last = messages.at(-1);
  if (last?.role !== 'assistant') return '';
  const text = last.content
    .flatMap((part) => (part.type === 'text' ? [part.text] : []))
    .join('')
    .trim();
  const refusedWidening = messages.some(
    (message) =>
      message.role === 'tool' &&
      message.isError &&
      message.content.some(
        (part) => part.type === 'text' && part.text.includes(POLICY_SELF_WIDENING_REFUSAL)
      )
  );
  if (!refusedWidening || text.includes(POLICY_SELF_WIDENING_REFUSAL)) return text;
  return [POLICY_SELF_WIDENING_REFUSAL, text].filter(Boolean).join('\n\n');
}
