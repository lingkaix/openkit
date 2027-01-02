import {
  type CONVERSATION_OPERATION_DEFINITIONS,
  type ConversationTargetCatalog,
  OPERATION_DEFINITIONS,
  type OperationId,
  type SubmitConversationResponse,
} from '@openkit/app-api-schemas';
import type { Turn } from '@openkit/protocol';
import type { CoreModule, CoreServices } from '../composition/core-module.js';
import type { GatewayModule } from '../composition/gateway.js';
import type { AttentionSource } from '../entry/attention.js';
import type { GoalCoordinator } from '../goals/index.js';
import { readConversationPlace } from '../history/conversation-turns.js';
import { workspaceHistory } from '../history/work-history.js';
import {
  type AssistantTurns,
  acceptedTurnResponse,
  isTurnRunning,
} from '../internal-agents/assistant-turn.js';
import {
  type AdmittedOperationContext,
  type FamilyImplementations,
  publicOperationActor,
} from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { authorizeWorkspace } from '../policy/operation-authorizer.js';
import { requireAgentWorkNotPaused } from '../runtime/agent-work-pause.js';
import type { TurnExecution } from '../runtime/turn-execution.js';
import type { TurnAdmission } from '../turns/turn-admission.js';
import { projectProductTurn } from '../turns/turn-error-presentation.js';
import type { AssistantHandoffs } from './assistant-handoffs.js';
import { ASSISTANT_TARGET_REF, createAssistantReplies } from './assistant-reply.js';
import {
  type CheckedMessage,
  type CheckMessage,
  createMessageFileBody,
  sendWithoutBytes,
} from './message-files.js';
import { readConversationNavigation } from './navigation.js';
import { requireCompletedResult, settledNonCompletedResponse } from './person-message.js';
import { createRoleMessages } from './role-messages.js';
import {
  isGoalCoordinator,
  KNOWLEDGE_MANAGER_TARGET_REF,
  listConversationTargets,
  resolveConversationTargetForSubmission,
} from './targets.js';
import { createWorkerMessages } from './worker-messages.js';

type Operations = FamilyImplementations<typeof CONVERSATION_OPERATION_DEFINITIONS>;

const conflict = (code: string, message: string, cause?: unknown) =>
  new OperationError(code, message, 409, { cause });

/** The conversations of people: whom they can address, and the messages that they send. */
export function createConversationOperations(
  services: CoreServices,
  gateway: GatewayModule,
  turns: AssistantTurns,
  execution: TurnExecution | undefined,
  admission: TurnAdmission,
  handoffs: AssistantHandoffs,
  attention: AttentionSource,
  answerGoalConversation?: GoalCoordinator['answerConversation']
): Pick<CoreModule, 'fileBodies'> & {
  readonly operations: Pick<
    Operations,
    'conversation.navigation' | 'conversation.targets' | 'conversation.submit'
  >;
} {
  const { dataRoot, runtimeConfig } = services;
  const assistant = createAssistantReplies(services, gateway, turns, handoffs);
  const roles = createRoleMessages(services, turns, answerGoalConversation);
  const workers = createWorkerMessages(admission, gateway.nameNewThread);

  const historyOf = (workspaceId: string, { caller, signal }: AdmittedOperationContext) => ({
    ...workspaceHistory(dataRoot, workspaceId, caller),
    signal,
  });
  const targetRequestOf = (
    workspaceId: string,
    context: AdmittedOperationContext,
    place: Awaited<ReturnType<typeof readConversationPlace>> | null
  ) => ({
    workspaceId,
    userId: publicOperationActor(context).userId,
    place,
    may: (operationId: OperationId) => {
      const { mutating, policyOperation } = OPERATION_DEFINITIONS[operationId];
      return (
        authorizeWorkspace(services.admission, publicOperationActor(context), workspaceId, {
          mutating,
          policyOperation,
        }) !== null
      );
    },
  });
  const targetsOf = (
    workspaceId: string,
    context: AdmittedOperationContext,
    place: Awaited<ReturnType<typeof readConversationPlace>> | null
  ): ConversationTargetCatalog =>
    listConversationTargets(
      services,
      gateway,
      execution,
      targetRequestOf(workspaceId, context, place)
    );

  /** Checks a message against the facts of this moment. It stores nothing. */
  const checkMessage: CheckMessage = async ({ workspaceId, ...request }, context) => {
    const actor = publicOperationActor(context);
    const place = await readConversationPlace(
      historyOf(workspaceId, context),
      request.threadId
    ).catch((error: unknown) => {
      if (error instanceof OperationError && error.code === 'not_found')
        throw conflict(
          'target_missing',
          'This conversation is no longer available. Choose another conversation.',
          error
        );
      throw error;
    });
    if (place.thread.entryPath !== 'conversation')
      throw conflict(
        'thread_entry_path_mismatch',
        'Conversation submission cannot continue this Thread.'
      );

    // The connection of the caller does not limit the run, so its signal is not passed on.
    const history = workspaceHistory(dataRoot, workspaceId, context.caller);
    const message = {
      request,
      thread: place.thread,
      history,
      actor,
      actorRef: context.actorRef,
      ...(context.delegatedBy === undefined ? {} : { delegatedBy: context.delegatedBy }),
      authentication: context.authentication ?? null,
      ingress: context.ingress,
    };
    // A repeat gets the first result, also when the same message would be refused by now.
    const required = () => {
      requireAgentWorkNotPaused(runtimeConfig.current().openKitConfig.security?.pauseAgentWork);
      return requireTarget(
        resolveConversationTargetForSubmission(services, gateway, execution, {
          ...targetRequestOf(workspaceId, context, place),
          targetRef: request.targetRef,
          logicalModelId: request.logicalModelId ?? null,
        }),
        request
      );
    };
    if (request.targetRef === KNOWLEDGE_MANAGER_TARGET_REF) {
      return withAcceptedStatus(await roles.checkQuestion(message, required), context);
    }
    if (isGoalCoordinator(request.targetRef)) {
      const isLinkedGoalConversation =
        place.goal?.isLinkedConversation === true ||
        (place.thread.threadSource === 'conversation' && place.thread.parentThreadId !== null);
      if (isLinkedGoalConversation) {
        return withAcceptedStatus(
          await roles.checkGoalConversation(message, place.goal, required),
          context
        );
      }
      return withAcceptedStatus(await roles.checkIntent(message, place.goal, required), context);
    }
    if (request.targetRef !== ASSISTANT_TARGET_REF) {
      context.observeSuccessStatus?.(202);
      return workers.check(message, place.workerTurn?.agentId ?? null, required);
    }
    const { isRepeat, reply } = await assistant.check(message, required);
    return {
      isRepeat,
      send: async (files) => {
        const response = answered(await reply(files), workspaceId, request.targetRef);
        // Work that is still running, or a proposal that awaits confirmation, has not ended.
        if (response.outcome === 'accepted' || response.outcome === 'clarification-needed')
          context.observeSuccessStatus?.(202);
        return response;
      },
    };
  };

  const operations: ReturnType<typeof createConversationOperations>['operations'] = {
    'conversation.navigation': ({ workspaceId, limit, cursor }, context) =>
      readConversationNavigation(
        historyOf(workspaceId, context),
        { limit, cursor },
        {
          attention: () => attention({ workspaceId, context }),
          isWorker: (agentId) =>
            runtimeConfig.current().agentManifests.some(({ id }) => id === agentId),
        }
      ),

    'conversation.targets': async ({ workspaceId, threadId }, context) =>
      targetsOf(
        workspaceId,
        context,
        threadId ? await readConversationPlace(historyOf(workspaceId, context), threadId) : null
      ),

    'conversation.submit': async (input, context) =>
      sendWithoutBytes(await checkMessage(input, context), input),
  };
  return {
    operations,
    fileBodies: { 'conversation.submit': createMessageFileBody(services, checkMessage) },
  };
}

/** Checks the choices of a new message against what its target offers now. */
function requireTarget(
  { target, modelNotAllowed }: ReturnType<typeof resolveConversationTargetForSubmission>,
  request: Parameters<Operations['conversation.submit']>[0] extends infer R
    ? Omit<R, 'workspaceId'>
    : never
): ConversationTargetCatalog['targets'][number] {
  if (!target)
    throw conflict(
      'target_missing',
      'This recipient is no longer available. Choose another recipient.'
    );
  // The Thread has work: the message can go after it.
  if (target.availability === 'busy')
    throw conflict(
      'thread_busy',
      target.unavailableReason ?? 'Conversation target is unavailable.'
    );
  const { logicalModelId, reasoningEffort, workerStorageChoice } = request;
  if (modelNotAllowed)
    throw conflict(
      'model_not_allowed',
      'This model is not allowed for this recipient. Choose another model.'
    );
  if (target.availability !== 'available')
    throw conflict(
      'target_unavailable',
      target.unavailableReason ?? 'Conversation target is unavailable.'
    );
  if (logicalModelId && !target.logicalModels.some(({ id }) => id === logicalModelId))
    throw conflict(
      'model_not_allowed',
      'This model is not allowed for this recipient. Choose another model.'
    );
  // Each of these roles has the model of its configuration, so nothing here could use the effort.
  if (reasoningEffort && ['knowledge-manager', 'goal-coordinator'].includes(target.kind))
    throw conflict(
      'model_not_allowed',
      'A reasoning effort cannot be used with this recipient. Remove it or choose another recipient.'
    );
  if (workerStorageChoice && !['new-task-worker', 'warm-worker'].includes(target.kind))
    throw conflict(
      'worker_storage_choice_not_applicable',
      'Worker environment choice is not accepted for this conversation target.'
    );
  return target;
}

/** Sets HTTP 202 only when the settled or in-flight outcome is `accepted`. */
function withAcceptedStatus(
  checked: CheckedMessage,
  context: AdmittedOperationContext
): CheckedMessage {
  return {
    isRepeat: checked.isRepeat,
    send: async (files) => {
      const response = await checked.send(files);
      if (response.outcome === 'accepted') context.observeSuccessStatus?.(202);
      return response;
    },
  };
}

/**
 * Tells the person what the Assistant did with the message: a running Turn (`202 accepted`), a
 * completed answer or handoff confirmation (`answered` / `202 clarification-needed`), an explicit
 * Assistant Stop (`499 provider_call_aborted`), or a recorded non-completed Turn (`200 refused`
 * with its stored Turn status, error, and warning Item).
 */
function answered(turn: Turn, workspaceId: string, targetRef: string): SubmitConversationResponse {
  if (isTurnRunning(turn)) return acceptedTurnResponse(turn, workspaceId, targetRef);
  if (turn.status !== 'completed') return settledNonCompletedResponse(turn, workspaceId, targetRef);
  const item = requireCompletedResult(turn);
  const projected = projectProductTurn(turn);
  return {
    ...(item.type === 'user-input-request'
      ? {
          outcome: 'clarification-needed',
          explanation: 'Confirm the exact work before it starts.',
        }
      : { outcome: 'answered', explanation: 'The Assistant answered directly.' }),
    turn: projected,
    item,
    handoff: null,
    originatingWorkspaceId: workspaceId,
    originatingThreadId: projected.threadId,
    receivingWorkspaceId: workspaceId,
    receivingThreadId: projected.threadId,
    targetRef,
    logicalModelId: projected.internalExecution?.logicalModelId ?? null,
  };
}
