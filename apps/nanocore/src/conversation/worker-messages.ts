import type {
  ConversationTargetCatalog,
  SubmitConversationResponse,
} from '@openkit/app-api-schemas';
import { OperationError } from '../operation-error.js';
import {
  findWorkerMessage,
  giveToWorker,
  type WorkerMessage,
} from '../runtime/conversation-turns.js';
import type { TurnAdmission } from '../runtime/turn-admission.js';
import { workerInputId } from '../runtime/turn-command-operations.js';
import { getTurn } from '../runtime/work-history.js';
import { projectProductTurn } from '../turn-error-presentation.js';
import { type AssistantMessage, conditionsOf } from './assistant-reply.js';
import { agentOfWorkspaceWorker, isThreadWorker } from './targets.js';

type Target = ConversationTargetCatalog['targets'][number];

/**
 * The messages of people to Workers.
 *
 * It answers when the Worker Turn is stored and Execution has it, not when the work ends. The Turn
 * then shows the work. A repeat gets the same Turn and starts nothing.
 */
export function createWorkerMessages(admission: TurnAdmission) {
  return {
    /** @param requireTarget Checks a new message and says what its target offers now. */
    give: async (
      message: AssistantMessage,
      threadAgentId: string | null,
      requireTarget: () => Target
    ): Promise<SubmitConversationResponse> => {
      const { actor, history, request, thread } = message;
      const { workspaceId } = history.owner;
      const { input, logicalModelId, reasoningEffort, requestId, targetRef } = request;
      const newTask = !isThreadWorker(targetRef);
      const sent: WorkerMessage = {
        userId: actor.userId,
        actor: message.actorRef,
        authentication: message.authentication,
        ingress: message.ingress,
        requestId,
        threadId: thread.id,
        newTask,
        text: input,
        logicalModelId: logicalModelId ?? null,
        targetRef,
        reasoningEffort,
        ...(request.artifactRefs.length > 0 ? { artifacts: request.artifactRefs } : {}),
        conditions: conditionsOf(request),
      };
      let work = await findWorkerMessage(history, sent);
      if (!work || work.status === 'pending') {
        if (!work) {
          const target = requireTarget();
          if (!input.trim())
            throw new OperationError('invalid_request', 'Tell the Worker what it shall do.', 400);
          // The whole Workspace sees a Task, so nothing leaves a private conversation unasked (`A-POL-53`).
          if (newTask && thread.visibility === 'private' && !request.fileHandoffConfirmed)
            throw new OperationError(
              'file_handoff_confirmation_required',
              'The whole Workspace can see a Task. Confirm that this message may leave your private conversation.',
              403
            );
          const agentId = newTask ? agentOfWorkspaceWorker(targetRef) : threadAgentId;
          const facts = admission.checkWorkerTurn('turn.start', actor, workspaceId, {
            input,
            ...(agentId ? { agentId } : {}),
            ...(agentId && target.profileId ? { profileId: target.profileId } : {}),
            ...(logicalModelId ? { modelId: logicalModelId } : {}),
            ...(reasoningEffort ? { reasoningEffort } : {}),
          });
          work = await giveToWorker(history, sent, facts);
        }
        // A repeat hands over a Turn that the first request stored and could not hand over.
        await admission.begin({ workspaceId, threadId: work.threadId, turnId: work.id }, actor, {
          requestId,
          ...(logicalModelId ? { modelId: logicalModelId } : {}),
          ...(request.workerStorageChoice
            ? { workerStorageChoice: request.workerStorageChoice }
            : {}),
        });
      }
      const turn = await getTurn(history, work.id);
      const item = turn.items.find(({ id }) => id === workerInputId(turn.id));
      if (!item) throw new Error('A Worker Turn has the message that started it.');
      return {
        outcome: 'accepted',
        explanation: newTask
          ? 'A Worker does this as a new Task in its own Thread.'
          : 'The Worker of this Thread goes on with this message.',
        turn: projectProductTurn(turn),
        item,
        handoff: null,
        originatingWorkspaceId: workspaceId,
        originatingThreadId: thread.id,
        receivingWorkspaceId: workspaceId,
        receivingThreadId: turn.threadId,
        targetRef,
        logicalModelId: logicalModelId ?? null,
      };
    },
  };
}
