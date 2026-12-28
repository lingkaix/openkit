import type { ConversationTargetCatalog } from '@openkit/app-api-schemas';
import {
  findWorkerMessage,
  giveToWorker,
  type WorkerMessage,
} from '../history/conversation-turns.js';
import { workerInputId } from '../history/turn-command-operations.js';
import { getTurn } from '../history/work-history.js';
import type { NameNewThread } from '../llm/title-generation.js';
import { OperationError } from '../operation-error.js';
import type { TurnAdmission } from '../turns/turn-admission.js';
import { projectProductTurn } from '../turns/turn-error-presentation.js';
import type { CheckedMessage } from './message-files.js';
import { conditionsOf, contentOf, type PersonMessage } from './person-message.js';
import { agentOfWorkspaceWorker, isThreadWorker } from './targets.js';

type Target = ConversationTargetCatalog['targets'][number];

/**
 * The messages of people to Workers.
 *
 * It answers when the Worker Turn is stored and Execution has it, not when the work ends. The Turn
 * then shows the work. A repeat gets the same Turn and starts nothing.
 */
export function createWorkerMessages(admission: TurnAdmission, nameNewThread: NameNewThread) {
  return {
    /**
     * Checks one message. The same request with other content is refused.
     *
     * @param requireTarget Checks a new message and says what its target offers now.
     */
    check: async (
      message: PersonMessage,
      threadAgentId: string | null,
      requireTarget: () => Target
    ): Promise<CheckedMessage> => {
      const { actor, history, request, thread } = message;
      const { workspaceId } = history.owner;
      const { input, logicalModelId, reasoningEffort, requestId, targetRef } = request;
      const newTask = !isThreadWorker(targetRef);
      const sent: WorkerMessage = {
        userId: actor.userId,
        actor: message.actorRef,
        ...(message.delegatedBy === undefined ? {} : { delegatedBy: message.delegatedBy }),
        authentication: message.authentication,
        ingress: message.ingress,
        requestId,
        threadId: thread.id,
        newTask,
        text: input,
        logicalModelId: logicalModelId ?? null,
        targetRef,
        reasoningEffort,
        ...contentOf(request),
        conditions: conditionsOf(request),
      };
      /** What the admission decides about a new message. */
      const admitted = () => {
        const target = requireTarget();
        // The whole Workspace sees a Task, so nothing leaves a private conversation unasked (`A-POL-53`).
        const leaves = newTask && thread.visibility === 'private';
        const handsOver = request.fileInputs?.length && target.requiresFileHandoffConfirmation;
        if ((leaves || handsOver) && !request.fileHandoffConfirmed)
          throw new OperationError(
            'file_handoff_confirmation_required',
            leaves
              ? 'The whole Workspace can see a Task. Confirm that this message may leave your private conversation.'
              : 'A Worker gets these files in a new Task. Confirm the message and its files.',
            403
          );
        const agentId = newTask ? agentOfWorkspaceWorker(targetRef) : threadAgentId;
        return admission.checkWorkerTurn('turn.start', actor, workspaceId, {
          input,
          ...(agentId ? { agentId } : {}),
          ...(agentId && target.profileId ? { profileId: target.profileId } : {}),
          ...(logicalModelId ? { modelId: logicalModelId } : {}),
          ...(reasoningEffort ? { reasoningEffort } : {}),
        });
      };
      const earlier = await findWorkerMessage(history, sent);
      const facts = earlier ? null : admitted();
      if (facts && !newTask) {
        await admission.checkGoalTaskContinuation(
          actor,
          workspaceId,
          thread.id,
          facts.agentId,
          history.caller
        );
      }
      const send: CheckedMessage['send'] = async (files) => {
        const work = facts
          ? await giveToWorker(history, { ...sent, filesPath: files?.path }, facts)
          : earlier!;
        files?.stored();
        if (facts && newTask)
          nameNewThread({
            ...{ workspaceId, threadId: work.threadId, words: input },
            actor: message.actorRef,
            requestActor: actor,
          });
        // A repeat hands over a Turn that the first request stored and could not hand over.
        if (facts || work.status === 'pending')
          await admission.begin({ workspaceId, threadId: work.threadId, turnId: work.id }, actor, {
            requestId,
            modelId: work.logicalModelId ?? logicalModelId,
            ...(request.workerStorageChoice
              ? { workerStorageChoice: request.workerStorageChoice }
              : {}),
          });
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
          logicalModelId: turn.logicalModelId ?? logicalModelId ?? null,
        };
      };
      return { isRepeat: earlier !== null, send };
    },
  };
}
