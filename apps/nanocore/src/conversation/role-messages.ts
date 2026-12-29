import { isDeepStrictEqual } from 'node:util';
import { OPERATION_DEFINITIONS, type SubmitConversationResponse } from '@openkit/app-api-schemas';
import type { Turn } from '@openkit/protocol';
import type { CoreServices } from '../composition/core-module.js';
import type { GoalCoordinator } from '../goals/index.js';
import type { ConversationPlace } from '../history/conversation-turn-operations.js';
import { isConversationTurnSubmitted } from '../history/conversation-turns.js';
import {
  GOAL_COORDINATOR_AGENT_ID,
  KNOWLEDGE_MANAGER_AGENT_ID,
} from '../history/core-run-turns.js';
import { getTurn, getTurnFilesKeeper } from '../history/work-history.js';
import { refused } from '../internal-agents/assistant-answer.js';
import {
  type AssistantOutcome,
  type AssistantRun,
  type AssistantTurns,
  acceptedTurnResponse,
  assistantResultItem,
  isTurnRunning,
} from '../internal-agents/assistant-turn.js';
import { uuidv5 } from '../lib/uuid.js';
import { OperationError, projectOperationError } from '../operation-error.js';
import { projectProductTurn } from '../turns/turn-error-presentation.js';
import type { CheckedMessage } from './message-files.js';
import {
  messageText,
  type PersonMessage,
  requireCompletedResult,
  settledNonCompletedResponse,
  submissionOf,
  wordsAndArtifacts,
} from './person-message.js';

/** The most characters that each owner takes. */
const QUESTION_LENGTH =
  OPERATION_DEFINITIONS['knowledge.ask'].inputSchema.shape.question.maxLength ?? 0;
const INTENT_LENGTH =
  OPERATION_DEFINITIONS['goal.intent.revise'].inputSchema.shape.intent.maxLength ?? 0;
/** What a question keeps free for the line that counts its files. */
const FILES_LINE = 200;

/** Who takes a message to a role of Core. */
interface Receiver {
  /** The Agent that answers, or null when the message changes something and has no answer. */
  readonly agentId: string | null;
  readonly name: string;
  /** Throws when the owner cannot take the message as it is. */
  readonly requireFit: () => Promise<void>;
  /** Calls the owner of what the message asks for, as the person, and says what came of it. */
  readonly passOn: (run: AssistantRun) => Promise<AssistantOutcome>;
}

/**
 * The messages of people to the Knowledge Manager, and to the Coordinator of a Goal.
 *
 * Neither has a second way to its effect here: a question is `knowledge.ask` and a changed intent is
 * `goal.intent.revise`, called as the person. The conversation keeps the message in a Turn that shows
 * where it went. A repeat finds that Turn and calls nothing.
 */
export function createRoleMessages(
  services: CoreServices,
  turns: AssistantTurns,
  answerGoalConversation?: GoalCoordinator['answerConversation']
) {
  const { invoke } = services;

  /** Checks one message. The same request with other content is refused. */
  async function check(
    message: PersonMessage,
    receiver: Receiver,
    required: () => void,
    respond: (turn: Turn) => Promise<SubmitConversationResponse>
  ): Promise<CheckedMessage> {
    const { history } = message;
    const { name } = receiver;
    const sent = submissionOf(services, message, receiver);
    const isRepeat = await isConversationTurnSubmitted(history, sent);
    if (!isRepeat) {
      required();
      await receiver.requireFit();
    }
    const answer = async (run: AssistantRun): Promise<AssistantOutcome> => {
      try {
        return await receiver.passOn(run);
      } catch (error) {
        const known = run.signal.aborted
          ? { code: 'internal_agent_aborted', message: 'The request was stopped.' }
          : projectOperationError(error);
        if (!known) throw error;
        return refused(known.code, known.message);
      }
    };
    return {
      isRepeat,
      send: async (files) =>
        respond(
          await turns.submit(
            history,
            { ...sent, filesPath: files?.path },
            { name, answer },
            files?.stored
          )
        ),
    };
  }

  const requireLength = (text: string, limit: number, receiver: string): void => {
    if (text.length > limit)
      throw new OperationError(
        'message_too_long',
        `${receiver} takes at most ${limit} characters, with the start of each selected Artifact. Send a shorter message.`,
        400
      );
  };

  return {
    /** Asks the Knowledge Manager. It answers in a Thread of its own, which the response names. */
    checkQuestion: (message: PersonMessage, required: () => void): Promise<CheckedMessage> => {
      const { actor, history, ingress, request, thread } = message;
      const { workspaceId } = history.owner;
      return check(
        message,
        {
          agentId: KNOWLEDGE_MANAGER_AGENT_ID,
          name: 'The Knowledge Manager',
          requireFit: async () =>
            requireLength(
              await wordsAndArtifacts(history, request),
              QUESTION_LENGTH - FILES_LINE,
              'The Knowledge Manager'
            ),
          passOn: async ({ turn, signal }) => {
            const question = await messageText(
              { ...history, signal },
              request,
              turn,
              QUESTION_LENGTH
            );
            const asked = await invoke(
              'knowledge.ask',
              { workspaceId, question },
              // The question belongs to this conversation, so its answer has no more readers than that.
              {
                kind: 'public',
                actor,
                signal,
                ...(ingress ? { ingress } : {}),
                queryContext: { threadId: thread.id, turnId: turn.id, givesFiles: true },
              }
            );
            return {
              kind: 'passed-on',
              title: 'Knowledge Manager handoff',
              text: `The Knowledge Manager answered in Thread ${asked.threadId}.`,
              causationId: asked.turnId,
            };
          },
        },
        required,
        async (turn) => {
          if (isTurnRunning(turn))
            return acceptedTurnResponse(turn, workspaceId, request.targetRef);
          if (turn.status !== 'completed')
            return settledNonCompletedResponse(turn, workspaceId, request.targetRef);
          const line = requireCompletedResult(turn);
          const answer =
            line.type === 'status' && line.causationId
              ? await getTurn(history, line.causationId)
              : null;
          const item = answer && assistantResultItem(answer);
          // Core proved the files of this Turn, so the answer has them when it names the same ones here.
          const keeper = request.fileInputs?.length ? { threadId: thread.id, id: turn.id } : null;
          if (
            !item ||
            answer.status !== 'completed' ||
            !isDeepStrictEqual(answer.fileInputs ?? [], request.fileInputs ?? []) ||
            !isDeepStrictEqual(await getTurnFilesKeeper(history, answer.id), keeper)
          )
            throw new OperationError(
              'recovery_required',
              'The answer to this message is missing. Inspect its Thread before a new request.',
              409
            );
          const projected = projectProductTurn(answer);
          return {
            outcome: 'answered',
            explanation: 'The Knowledge Manager answered in its own Thread.',
            turn: projected,
            item,
            handoff: null,
            originatingWorkspaceId: workspaceId,
            originatingThreadId: thread.id,
            receivingWorkspaceId: workspaceId,
            receivingThreadId: projected.threadId,
            targetRef: request.targetRef,
            logicalModelId: projected.internalExecution?.logicalModelId ?? null,
          };
        }
      );
    },

    /** Talks with the Goal Coordinator in a linked conversation Thread, in parallel with work Turns (Point 11). */
    checkGoalConversation: (
      message: PersonMessage,
      goal: ConversationPlace['goal'],
      required: () => void
    ): Promise<CheckedMessage> => {
      const { actor, history, request, thread } = message;
      const { workspaceId } = history.owner;
      return check(
        message,
        {
          agentId: GOAL_COORDINATOR_AGENT_ID,
          name: 'The Goal Coordinator',
          requireFit: async () => {
            requireLength(
              await wordsAndArtifacts(history, request),
              INTENT_LENGTH,
              'The Goal Coordinator'
            );
          },
          passOn: async (run) => {
            if (!goal || !answerGoalConversation) {
              throw new OperationError(
                'target_unavailable',
                'Goal Coordinator conversation handler is unavailable.',
                409
              );
            }
            const userMessage = await messageText(
              { ...history, signal: run.signal },
              request,
              run.turn,
              INTENT_LENGTH
            );
            return answerGoalConversation(
              {
                workspaceId,
                goalId: goal.goalId,
                goalThreadId: goal.goalThreadId,
                conversationThreadId: thread.id,
                turnId: run.turn.id,
                userMessage,
              },
              actor,
              run
            );
          },
        },
        required,
        async (turn) => {
          if (isTurnRunning(turn))
            return acceptedTurnResponse(turn, workspaceId, request.targetRef);
          if (turn.status !== 'completed')
            return settledNonCompletedResponse(turn, workspaceId, request.targetRef);
          const projected = projectProductTurn(turn);
          return {
            outcome: 'answered',
            explanation: 'The Goal Coordinator answered in this conversation Thread.',
            turn: projected,
            item: requireCompletedResult(turn),
            handoff: null,
            originatingWorkspaceId: workspaceId,
            originatingThreadId: thread.id,
            receivingWorkspaceId: workspaceId,
            receivingThreadId: thread.id,
            targetRef: request.targetRef,
            logicalModelId: projected.internalExecution?.logicalModelId ?? null,
          };
        }
      );
    },

    /** Gives a Goal the message as its new intent. The Coordinator considers it when it works next. */
    checkIntent: (
      message: PersonMessage,
      goal: ConversationPlace['goal'],
      required: () => void
    ): Promise<CheckedMessage> => {
      const { actor, history, ingress, request, thread } = message;
      const { workspaceId } = history.owner;
      return check(
        message,
        {
          agentId: null,
          name: 'The Goal',
          requireFit: async () => {
            if (request.fileInputs?.length)
              throw new OperationError(
                'file_inputs_not_applicable',
                'A Goal cannot keep files. Add them to the files of the Workspace, and name them in the message.',
                409
              );
            requireLength(await wordsAndArtifacts(history, request), INTENT_LENGTH, 'A Goal');
          },
          passOn: async ({ turn }) => {
            if (!goal) throw new Error('A new message to a Goal was checked against its Goal.');
            // The run may not be stopped here: nobody could tell then whether the Goal has the intent.
            await invoke(
              'goal.intent.revise',
              {
                workspaceId,
                threadId: thread.id,
                goalId: goal.goalId,
                requestId: uuidv5(JSON.stringify(['conversation-goal-intent', turn.id])),
                expectedRevision: goal.intentRevision,
                intent: await wordsAndArtifacts(history, request),
              },
              { kind: 'public', actor, ...(ingress ? { ingress } : {}) }
            );
            return {
              kind: 'passed-on',
              title: 'Goal intent revised',
              text: 'This message became the intent of the Goal.',
              causationId: goal.goalId,
            };
          },
        },
        required,
        async (turn) => {
          if (isTurnRunning(turn))
            return acceptedTurnResponse(turn, workspaceId, request.targetRef);
          if (turn.status !== 'completed')
            return settledNonCompletedResponse(turn, workspaceId, request.targetRef);
          const projected = projectProductTurn(turn);
          return {
            outcome: 'accepted',
            // A repeat says the same, also when the Goal has another intent by then or is closed.
            explanation: 'The Goal took this message as its intent.',
            turn: projected,
            item: requireCompletedResult(turn),
            handoff: null,
            originatingWorkspaceId: workspaceId,
            originatingThreadId: thread.id,
            receivingWorkspaceId: workspaceId,
            receivingThreadId: thread.id,
            targetRef: request.targetRef,
            logicalModelId: null,
          };
        }
      );
    },
  };
}
