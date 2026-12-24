import { type JsonOperationId, OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import type { Item, Thread, Turn } from '@openkit/protocol';
import type { Actor } from '../auth/identity.js';
import { authorizeWorkspace } from '../auth/operation-authorizer.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import type { CoreServices } from '../composition/core-module.js';
import type { GatewayModule } from '../composition/gateway.js';
import { findWorkspaceConfig } from '../config/workspace-config-lookup.js';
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
import { createHistoryReader } from '../internal-agents/history-tool.js';
import { InternalAgentProviderError } from '../internal-agents/internal-agent-loop.js';
import {
  type ContextEvidence,
  internalContextDigest,
  internalContextSourceUnavailable,
} from '../internal-agents/rolling-context.js';
import { createSkillReadTool } from '../internal-agents/skill-tool.js';
import {
  type GivenPage,
  openGivenKnowledge,
  recordGivenPages,
  type TurnPlace,
} from '../knowledge/knowledge-given.js';
import { admitRequest, workspaceAuthority } from '../operation-admission.js';
import { OperationError } from '../operation-error.js';
import { PolicyInterception } from '../policy/interception.js';
import { QUICK_CHAT_AGENT_ID } from '../quick-chat-agent.js';
import { isConversationTurnSubmitted } from '../runtime/conversation-turns.js';
import { getThread, workspaceHistory } from '../runtime/work-history.js';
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
    const work = handoffs.toolsFor(actor, workspaceId);
    const asPerson = (callSignal: AbortSignal) => ({
      kind: 'public' as const,
      actor,
      delivery: 'model' as const,
      signal: callSignal,
      queryContext: { threadId: thread.id, turnId: turn.id },
    });
    const reader = createHistoryReader({
      turnId: turn.id,
      outputThreadId: thread.id,
      readAs: (use, callSignal) => {
        const { policyOperation, mutating } = OPERATION_DEFINITIONS['thread.items'];
        const access = { workspaceId, policyOperation, mutating };
        return admitRequest(admission, actor, access, (caller) =>
          use({ ...workspaceHistory(dataRoot, workspaceId, caller), signal: callSignal })
        );
      },
      openGiven: (readable) => openGivenKnowledge(readable, thread.id, actor.userId),
      recordGiven: (query, pages) =>
        recordGivenPages(
          {
            scope: { ...history, signal },
            actor: actorRef,
            serverId: services.deploymentId,
            caller: 'assistant',
            work: { threadId: thread.id, turnId: turn.id },
          },
          query,
          pages
        ),
    });
    const knowledge = openGivenKnowledge({ ...history, signal }, thread.id, actor.userId);
    /** Checks what these Turns were given of Knowledge. */
    const evidenceOf = async (places: Iterable<TurnPlace>): Promise<ContextEvidence> => {
      try {
        const pages: GivenPage[] = [];
        for (const place of places) {
          const given = await knowledge.givenTo(place);
          if (!given) return { lapsed: 'unknown' };
          pages.push(...given);
        }
        return (await knowledge.withdrawn(pages)).size > 0
          ? { lapsed: 'withdrawn' }
          : { digest: internalContextDigest({ version: 2, entries: pages }) };
      } catch (error) {
        throw new InternalAgentProviderError(
          'internal_agent_context_source_unavailable',
          error instanceof OperationError
            ? 'Required internal context source verification failed: assertKnowledgeRetrievalTraceReadable.'
            : 'Required internal context source verification failed: readTurnRetrievalTraces.',
          { cause: error }
        );
      }
    };
    const invokeAsPerson = async (id: JsonOperationId, value: unknown, callSignal: AbortSignal) => {
      const result = await invoke(id, value, asPerson(callSignal));
      const told = id === 'knowledge.tell' ? 'workspace' : id === 'memory.tell' ? 'user' : null;
      if (told) {
        const { notebookRevision, outcome } = result as MaintenanceOutcome;
        // What this run changed itself was not withdrawn from it.
        if (outcome === 'published') knowledge.published(told, notebookRevision);
      }
      return result;
    };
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
      tools: createAssistantTools({
        workspaceId,
        threadId: thread.id,
        turnId: turn.id,
        privateConversation: thread.visibility === 'private',
        // Each call is admitted again, and never counts as one that a person made.
        invoke: invokeAsPerson,
        history: reader.tool,
        handoff: work.tools,
        skill: createSkillReadTool({
          workspaceId,
          skillIds:
            findWorkspaceConfig(runtimeConfig.current(), workspaceId)?.config.workspace.assistant
              ?.resources?.skillIds ?? [],
          invoke: (id, value, callSignal) => invoke(id, value, asPerson(callSignal)),
        }),
      }),
      // The question says it all when the model adds nothing to its proposal.
      readAnswer: (messages) =>
        lastAnswerText(messages) ||
        (work.proposed() ? 'I propose this work. It starts when you confirm it.' : ''),
      assertCurrent: async () => {
        await requireConversation(actor, await getThread(history, thread.id));
        if (!(await reader.mayStillUse(signal)))
          throw new OperationError(
            'context_permission_denied',
            'Earlier messages that the Assistant read may not be shown here any more.',
            403
          );
        // The answer can rest on all that this run was given until now.
        if ('lapsed' in (await evidenceOf([{ threadId: thread.id, turnId: turn.id }])))
          throw internalContextSourceUnavailable('assertKnowledgeRetrievalSelectionReadable');
      },
      readEvidence: async (items: readonly Item[]) =>
        evidenceOf(
          new Map(items.map(({ threadId, turnId }) => [turnId, { threadId, turnId }])).values()
        ),
      refusalOf: (error) =>
        error instanceof OperationError && error.code === 'context_permission_denied'
          ? refused(error.code, error.message)
          : null,
      usage: {
        agentId: QUICK_CHAT_AGENT_ID,
        operation: 'quick_chat',
        summary: 'Personal Assistant LLM call.',
        endpoint: 'quick_chat',
      },
    });
    return outcome.kind === 'answered' ? { ...outcome, proposal: work.proposed() } : outcome;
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
