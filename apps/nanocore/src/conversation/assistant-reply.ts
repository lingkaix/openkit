import { type JsonOperationId, OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import type { Thread, Turn } from '@openkit/protocol';
import type { Actor } from '../auth/identity.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import type { CoreServices } from '../composition/core-module.js';
import type { GatewayModule } from '../composition/gateway.js';
import { projectedWorkspaceSettings } from '../config/workspace-config-lookup.js';
import { isConversationTurnSubmitted } from '../history/conversation-turns.js';
import { QUICK_CHAT_AGENT_ID } from '../history/core-agent-ids.js';
import { getThread, workspaceHistory } from '../history/work-history.js';
import {
  answerWithModel,
  lastAnswerText,
  refused,
  selectRoleModel,
} from '../internal-agents/assistant-answer.js';
import { createAssistantTools } from '../internal-agents/assistant-tools.js';
import type {
  AssistantRun,
  AssistantTurns,
  MaintenanceOutcome,
} from '../internal-agents/assistant-turn.js';
import { assembleBuiltInSystemPrompt } from '../internal-agents/builtin-prompts.js';
import type { AgentTool } from '../internal-agents/internal-agent-loop.js';
import { prepareAssistantNavigationOverview } from '../knowledge/assistant-overview.js';
import { openGivenKnowledge, recordGivenPages } from '../knowledge/knowledge-given.js';
import { OVERVIEW_PAGE_ID } from '../knowledge/notebook-pages.js';
import { admitRequest, workspaceAuthority } from '../operation-admission.js';
import { OperationError } from '../operation-error.js';
import { PolicyInterception } from '../policy/interception.js';
import { authorizeWorkspace } from '../policy/operation-authorizer.js';
import type { AssistantHandoffs } from './assistant-handoffs.js';
import type { ReceivedFiles } from './message-files.js';
import { messageText, type PersonMessage, submissionOf } from './person-message.js';

export const ASSISTANT_TARGET_REF = 'internal-role:assistant';
/** The role under which people and administrators choose the model of the Personal Assistant. */
export const ASSISTANT_ROLE_ID = 'assistant';
const NAME = 'The Assistant';

/** The Personal Assistant: it answers in the private conversation, or in a shared one that exists. */
export function createAssistantReplies(
  services: CoreServices,
  gateway: GatewayModule,
  turns: AssistantTurns,
  handoffs: AssistantHandoffs
) {
  const { admission, dataRoot, invoke, runtimeConfig } = services;

  /** Throws unless the person may talk to the Assistant in this Thread by the facts of this moment. */
  const requireConversation = (actor: Actor, thread: Thread): Promise<void> => {
    if (thread.owner.kind !== 'workspace')
      throw new Error('A conversation belongs to a Workspace.');
    const { workspaceId } = thread.owner;
    return withWorkerWorkspaceMembership(
      admission,
      workspaceAuthority(admission, actor, workspaceId),
      () => {
        const allowed =
          authorizeWorkspace(admission, actor, workspaceId, {
            mutating: true,
            policyOperation: 'turn.run',
          }) !== null &&
          authorizeWorkspace(admission, actor, workspaceId, {
            mutating: true,
            policyOperation: 'llm.gateway.use',
          }) !== null &&
          PolicyInterception.isConversationAvailable({
            coreDb: admission,
            policy: runtimeConfig.current().openKitConfig.policy?.mediation,
            store: { getThread: () => thread },
            actor,
            workspaceId,
            threadId: thread.id,
          });
        if (!allowed)
          throw new OperationError(
            'context_permission_denied',
            'The Policy of this server does not let the Assistant answer here.',
            403
          );
      }
    );
  };

  async function answer(message: PersonMessage, run: AssistantRun) {
    const { actor, actorRef, authentication, history, request, thread } = message;
    const { workspaceId } = history.owner;
    const { turn, signal } = run;
    const asPerson = (callSignal: AbortSignal) => ({
      kind: 'public' as const,
      actor,
      delivery: 'model' as const,
      signal: callSignal,
      queryContext: { threadId: thread.id, turnId: turn.id },
    });
    const knowledge = openGivenKnowledge({ ...history, signal }, thread.id, actor.userId);
    const running = knowledge.follow({ threadId: thread.id, turnId: turn.id });
    const invokeAsPerson = async (id: JsonOperationId, value: unknown, callSignal: AbortSignal) => {
      const result = await invoke(id, value, asPerson(callSignal));
      const told = id === 'knowledge.tell' ? 'workspace' : id === 'memory.tell' ? 'user' : null;
      if (told) {
        const { notebookRevision, outcome } = result as MaintenanceOutcome;
        if (outcome === 'published') running.published(told, notebookRevision);
      }
      return result;
    };
    const assistant = createAssistantTools({
      workspaceId,
      threadId: thread.id,
      turnId: turn.id,
      privateConversation: thread.visibility === 'private',
      // Each call is admitted again, and never counts as one that a person made.
      invoke: invokeAsPerson,
      history: {
        readAs: (use, callSignal) => {
          const { policyOperation, mutating } = OPERATION_DEFINITIONS['thread.items'];
          const access = { workspaceId, policyOperation, mutating };
          return admitRequest(admission, actor, access, (caller) =>
            use({ ...workspaceHistory(dataRoot, workspaceId, caller), signal: callSignal })
          );
        },
        openGiven: (readable) => openGivenKnowledge(readable, thread.id, actor.userId),
        recordGiven: async (query, pages) => {
          const asker = {
            scope: { ...history, signal },
            actor: actorRef,
            serverId: services.deploymentId,
            caller: 'assistant' as const,
            work: { threadId: thread.id, turnId: turn.id },
          };
          // The answers that rest on them are published already.
          running.ignore(await recordGivenPages(asker, query, pages));
        },
      },
      admitHandoff: (handoff, callSignal) => handoffs.admitProposal(actor, handoff, callSignal),
      skill: {
        skillIds:
          projectedWorkspaceSettings(runtimeConfig.current(), workspaceId)?.config.workspace
            .assistant?.resources?.skillIds ?? [],
        invoke: (id, value, callSignal) => invoke(id, value, asPerson(callSignal)),
      },
    });
    const overview = await prepareAssistantNavigationOverview({
      services,
      actor,
      actorRef,
      history,
      thread,
      turnId: turn.id,
      signal,
    });
    const outcome = await answerWithModel(services, gateway, run, {
      name: NAME,
      actorRef,
      authentication,
      selection: selectRoleModel(services, gateway, {
        roleId: ASSISTANT_ROLE_ID,
        userId: actor.userId,
        workspaceId,
        logicalModelId: request.logicalModelId,
      }),
      reasoningEffort: request.reasoningEffort,
      systemPrompt: assembleBuiltInSystemPrompt('quick-chat'),
      text: await messageText({ ...history, signal }, request, turn),
      prefixMessages: overview.prefixMessages,
      tools: assistant.tools.map(
        (tool): AgentTool => ({
          ...tool,
          execute: (value, options) => running.call(() => tool.execute(value, options)),
        })
      ),
      // The question says it all when the model adds nothing to its proposal.
      readAnswer: (messages) =>
        lastAnswerText(messages) ||
        (assistant.proposedHandoff() ? 'I propose this work. It starts when you confirm it.' : ''),
      assertCurrent: async () => {
        await requireConversation(actor, await getThread(history, thread.id));
        await overview.assertCurrent(signal);
        if (!(await assistant.mayStillUseHistory(signal)))
          throw new OperationError(
            'context_permission_denied',
            'Earlier messages that the Assistant read may not be shown here any more.',
            403
          );
      },
      staleAnswer: async () => {
        const changes = await running.stale();
        if (changes.length === 0) return null;
        const named = changes.slice(0, 10);
        const names = named
          .map(({ pageId }) => (pageId === OVERVIEW_PAGE_ID ? 'the overview' : `"${pageId}"`))
          .join(', ');
        return {
          // A page that is gone cannot be read again.
          remind: changes.some(({ state }) => state === 'withdrawn')
            ? null
            : () => {
                running.told(named);
                return `These Knowledge pages were changed after you got them: ${names}. Ask Knowledge or Memory about them again. Then answer from what they say now.`;
              },
          refusal: refused(
            'knowledge_changed',
            `Knowledge behind this answer was changed or removed while the Assistant wrote it: ${names}. Send the message again.`
          ),
        };
      },
      readEvidence: async (items) => {
        const places = new Map(
          items.map(({ threadId, turnId }) => [turnId, { threadId, turnId }] as const)
        );
        const known = await knowledge.knowledgeOf(places.values());
        return [...known].map(([turnId, given]) => ({ turnId, ...given }));
      },
      refusalOf: (error) =>
        error instanceof OperationError &&
        (error.code === 'context_permission_denied' || error.code === 'knowledge_changed')
          ? refused(error.code, error.message)
          : null,
      usage: {
        agentId: QUICK_CHAT_AGENT_ID,
        operation: 'quick_chat',
        summary: 'Personal Assistant LLM call.',
        endpoint: 'quick_chat',
      },
    });
    return outcome.kind === 'answered'
      ? { ...outcome, proposal: assistant.proposedHandoff() }
      : outcome;
  }

  return {
    /**
     * Checks one message. The same request with other content is refused.
     *
     * @param required Checks a new message against what the Assistant offers now.
     */
    check: async (message: PersonMessage, required: () => void) => {
      const sent = submissionOf(services, message, { agentId: QUICK_CHAT_AGENT_ID, name: NAME });
      const isRepeat = await isConversationTurnSubmitted(message.history, sent);
      if (!isRepeat) required();
      await requireConversation(message.actor, message.thread);
      return {
        isRepeat,
        /** Answers the message. A repeat of the request returns the first Turn and asks no model. */
        reply: (files: ReceivedFiles | null): Promise<Turn> =>
          turns.submit(
            message.history,
            { ...sent, filesPath: files?.path },
            { name: NAME, answer: (run) => answer(message, run) },
            files?.stored
          ),
      };
    },
  };
}
