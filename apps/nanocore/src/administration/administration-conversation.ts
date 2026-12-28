import {
  type SubmitAdministrationConversationRequest,
  type SubmitAdministrationConversationResponse,
  SubmitAdministrationConversationResponseSchema,
} from '@openkit/app-api-schemas';
import { type ActorRef, allocateEntityId, type Turn } from '@openkit/protocol';
import type { Actor } from '../auth/identity.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import type { CoreServices } from '../composition/core-module.js';
import type { GatewayModule } from '../composition/gateway.js';
import { applyDelegatedConfiguration } from '../config/configuration-apply.js';
import { captureCoverageOf } from '../config/runtime-config.js';
import { RuntimeConfigFileService } from '../config/runtime-config-files.js';
import { outputArtifact } from '../files/artifacts.js';
import type { ConversationMessage } from '../history/conversation-turns.js';
import { getThread, type WorkspaceHistoryScope } from '../history/work-history.js';
import {
  answerWithModel,
  lastAnswerText,
  refused,
  selectRoleModel,
} from '../internal-agents/assistant-answer.js';
import {
  type AssistantOutcome,
  type AssistantRun,
  type AssistantTurns,
  acceptedTurnResponse,
  assistantResultItem,
  isTurnRunning,
} from '../internal-agents/assistant-turn.js';
import { assembleBuiltInSystemPrompt } from '../internal-agents/builtin-prompts.js';
import type { AgentMessage } from '../internal-agents/internal-agent-loop.js';
import { StoreRecordNotFoundError } from '../lib/store-errors.js';
import { workspaceAuthority } from '../operation-admission.js';
import { OperationError } from '../operation-error.js';
import { POLICY_ADMIN_LOCKOUT_REFUSAL } from '../policy/default-policy.js';
import {
  DeploymentAdminRequiredError,
  requireAdministratorOperation,
} from '../policy/operation-authorizer.js';
import { assertAgentWorkNotPaused } from '../runtime/agent-work-pause.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import {
  type AdministrationEnvironmentTools,
  createAdministrationTools,
} from './administration-tools.js';
import {
  createAdministrationConfigurationTools,
  POLICY_SELF_WIDENING_REFUSAL,
} from './configuration-tools.js';
import { ADMINISTRATION_AGENT_ID } from './conversation-identity.js';
import {
  createAdministrationEnvironmentCandidateTools,
  createAdministrationEnvironmentTools,
} from './environment-tools.js';
import { createAdministrationNanoHostRuntimeTargetTool } from './nanohost-runtime-target-tool.js';

const TARGET_REF = 'internal-role:administration';

/** One administrator's message, admitted for the person's own Workspace. */
export interface AdministrationMessage {
  readonly request: SubmitAdministrationConversationRequest;
  readonly history: WorkspaceHistoryScope;
  readonly actor: Actor;
  readonly actorRef: ActorRef;
  readonly authentication: ConversationMessage['authentication'];
}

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
        requireAdministratorOperation(admission, actor, 'llm.gateway.use');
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
        history,
        threadId: turn.threadId,
        turnId: turn.id,
        assertCurrent: () => asAdministrator(actor, async () => {}),
        actor,
        mode: services.mode,
        snapshot: runtimeConfig.current(),
        runtimeConfig: () => runtimeConfig.current(),
        files: new RuntimeConfigFileService({
          dataRoot,
          workspaceIds: [],
          userId: actor.userId,
          runtimeConfigManager: runtimeConfig,
          readRuntimeConfigStatus: () => runtimeConfig.status(),
          releaseWorkerImage: services.releaseWorkerImage,
        }).asyncView(),
        readTurn: (failed) =>
          invoke('turn.read', failed, { kind: 'public', actor, signal: run.signal }),
        dispatch: (candidate) =>
          applyDelegatedConfiguration(
            services,
            candidate,
            {
              actor,
              actorRef: message.actorRef,
              authentication: message.authentication ?? undefined,
              caller: history.caller,
              workspaceId: history.owner.workspaceId,
              signal: run.signal,
            },
            { threadId: turn.threadId, turnId: turn.id }
          ),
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
              authentication: message.authentication ?? undefined,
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

  function answer(message: AdministrationMessage, run: AssistantRun): Promise<AssistantOutcome> {
    const { actor, actorRef, authentication, history, request } = message;
    const { workspaceId } = history.owner;
    return answerWithModel(services, gateway, run, {
      name: 'Administration',
      actorRef,
      authentication,
      selection: selectRoleModel(services, gateway, {
        roleId: ADMINISTRATION_AGENT_ID,
        userId: actor.userId,
        workspaceId,
        logicalModelId: request.logicalModelId,
      }),
      systemPrompt: assembleBuiltInSystemPrompt('administration', {
        workspaceId,
        threadId: run.turn.threadId,
        workspaceKind: 'personal',
      }),
      text: request.input,
      tools: createTools(message, run),
      assertCurrent: () => asAdministrator(actor, async () => {}),
      refusalOf: (error) =>
        error instanceof DeploymentAdminRequiredError
          ? refused(
              'deployment_admin_required',
              'Current deployment administrator authority was lost before publication.'
            )
          : null,
      readAnswer: answerText,
      usage: {
        agentId: ADMINISTRATION_AGENT_ID,
        operation: 'administration',
        summary: 'Private administration Assistant LLM call.',
        endpoint: 'responses',
      },
    });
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
  if (isTurnRunning(turn)) {
    return SubmitAdministrationConversationResponseSchema.parse(
      acceptedTurnResponse(turn, workspaceId, TARGET_REF)
    );
  }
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

/** The text of the answer. A mandatory Policy refusal is always part of it. */
function answerText(messages: readonly AgentMessage[]): string {
  const text = lastAnswerText(messages);
  for (const mandatory of [POLICY_SELF_WIDENING_REFUSAL, POLICY_ADMIN_LOCKOUT_REFUSAL]) {
    const refused = messages.some(
      (message) =>
        message.role === 'tool' &&
        message.isError &&
        message.content.some((part) => part.type === 'text' && part.text.includes(mandatory))
    );
    if (refused && !text.includes(mandatory)) return [mandatory, text].filter(Boolean).join('\n\n');
  }
  return text;
}
