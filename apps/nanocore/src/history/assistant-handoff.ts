import {
  type AssistantHandoff,
  assistantHandoffTaskThreadId,
  deriveEntityId,
} from '@openkit/protocol';
import { uuidv5 } from '../generative-kernel/uuid.js';

/*
 * The work that the Assistant proposes and a person confirms.
 *
 * A proposal is a request to a person (a Gate) that holds the exact work. The answer chooses that work
 * and gives no permission. Every identity here follows from the Turn that proposed, so the same
 * confirmation can start the work only once.
 */

/** The choice that starts the work. The Web app knows it by this text. */
const CONFIRM = 'Confirm exact handoff';
const QUESTION_ID = 'handoff';

/** A confirmed proposal. Its work may start, and its Thread does not show that yet. */
export const CONFIRMED_HANDOFF = `(
  requester_kind = 'assistant' AND assistant_handoff_json IS NOT NULL AND resolution IS 'answered'
  AND json_extract(answer_map_json, '$.${QUESTION_ID}[0]') IS '${CONFIRM}'
  AND delivery = 'undelivered'
)`;

/** The request of the one proposal that a Turn can make. */
export function handoffRequestId(turnId: string): string {
  return uuidv5(JSON.stringify(['assistant-handoff-confirmation', turnId]));
}

/** What a confirmed proposal creates. */
export function handoffIds(requestId: string) {
  return {
    requestItemId: deriveEntityId('it', [requestId, 'request']),
    /** The Task that starts, and its first Worker Turn. */
    taskThreadId: assistantHandoffTaskThreadId(requestId),
    taskTurnId: deriveEntityId('tu', ['assistant-handoff', requestId]),
    /** The command that creates the Goal. A person sees the request, but never gives this one. */
    goalRequestId: uuidv5(JSON.stringify(['assistant-handoff-goal', requestId])),
    /** What the conversation shows about it. */
    outcomeTurnId: deriveEntityId('tu', ['assistant-handoff-outcome', requestId]),
    outcomeItemId: deriveEntityId('it', ['assistant-handoff-outcome', requestId]),
  };
}

/** The words of the work, exactly as the person sees and confirms them. */
export const wordsOf = (handoff: AssistantHandoff): string =>
  handoff.kind === 'task' ? handoff.input : handoff.intent;

/** The question for a proposal. It holds everything that will leave the conversation. */
export function handoffQuestions(handoff: AssistantHandoff, workspaceName: string) {
  const choices =
    handoff.kind === 'task'
      ? [
          handoff.agentId && `Agent: ${handoff.agentId}`,
          handoff.modelId && `Model: ${handoff.modelId}`,
        ]
      : [];
  return [
    {
      id: QUESTION_ID,
      header: 'Confirm work',
      question: [
        `Start this ${handoff.kind === 'task' ? 'Task' : 'Goal'} in the Workspace ${workspaceName} (${handoff.targetWorkspaceId})?`,
        ...choices.filter(Boolean),
        '',
        wordsOf(handoff),
      ].join('\n'),
      options: [
        { label: CONFIRM, description: 'Start exactly this work. The whole Workspace can see it.' },
        { label: 'Do not start', description: 'Nothing starts.' },
      ],
      isOther: false,
      isSecret: false,
    },
  ];
}
