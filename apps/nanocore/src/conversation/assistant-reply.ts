import type { SubmitConversationRequest } from '@openkit/app-api-schemas';
import type { ActorRef, Thread, Turn } from '@openkit/protocol';
import { openArtifactContent, readArtifact } from '../artifacts.js';
import type { Actor } from '../auth/identity.js';
import { authorizeWorkspace } from '../auth/operation-authorizer.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import type { CoreServices } from '../composition/core-module.js';
import type { GatewayModule } from '../composition/gateway.js';
import { captureCoverageOf } from '../config/runtime-config.js';
import { answerWithModel, refused, selectRoleModel } from '../internal-agents/assistant-answer.js';
import { createAssistantTools } from '../internal-agents/assistant-tools.js';
import type { AssistantRun, AssistantTurns } from '../internal-agents/assistant-turn.js';
import { assembleBuiltInSystemPrompt } from '../internal-agents/builtin-prompts.js';
import { workspaceAuthority } from '../operation-admission.js';
import { OperationError } from '../operation-error.js';
import { PolicyInterception } from '../policy/interception.js';
import { QUICK_CHAT_AGENT_ID } from '../quick-chat-agent.js';
import {
  type ConversationMessage,
  isConversationTurnSubmitted,
} from '../runtime/conversation-turns.js';
import { getThread, type WorkspaceHistoryScope } from '../runtime/work-history.js';

export const ASSISTANT_TARGET_REF = 'internal-role:assistant';
/** The role under which people and administrators choose the model of the Personal Assistant. */
export const ASSISTANT_ROLE_ID = 'assistant';
const NAME = 'The Assistant';

/** How much of a selected Artifact a question holds. The Assistant can read the rest with a Tool. */
const PREVIEW = { bytes: 2048, lines: 50 } as const;

/** A message to the Personal Assistant, admitted for one person in one Thread. */
export interface AssistantMessage {
  readonly request: SubmitConversationRequest & { readonly threadId: string };
  readonly thread: Thread;
  readonly history: WorkspaceHistoryScope;
  readonly actor: Actor;
  readonly actorRef: ActorRef;
  readonly authentication: ConversationMessage['authentication'];
  readonly ingress?: ConversationMessage['ingress'];
}

/** What a person set for a message besides its content. A repeat must name the same. */
export const conditionsOf = ({
  fileInputs,
  fileHandoffConfirmed,
  workerStorageChoice,
}: SubmitConversationRequest): Readonly<Record<string, unknown>> => ({
  ...(fileInputs?.length ? { fileInputs } : {}),
  ...(fileHandoffConfirmed ? { fileHandoffConfirmed } : {}),
  ...(workerStorageChoice ? { workerStorageChoice } : {}),
});

/** The Personal Assistant: it answers in the private conversation, or in a shared one that exists. */
export function createAssistantReplies(
  services: CoreServices,
  gateway: GatewayModule,
  turns: AssistantTurns
) {
  const { admission, invoke, runtimeConfig } = services;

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

  async function answer(message: AssistantMessage, run: AssistantRun) {
    const { actor, actorRef, authentication, history, request, thread } = message;
    const { workspaceId } = history.owner;
    const { turn, signal } = run;
    return answerWithModel(services, gateway, run, {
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
      text: await questionText({ ...history, signal }, request),
      tools: createAssistantTools({
        workspaceId,
        threadId: thread.id,
        turnId: turn.id,
        privateConversation: thread.visibility === 'private',
        // Each call is admitted again, and never counts as one that a person made.
        invoke: (id, value, callSignal) =>
          invoke(id, value, {
            kind: 'public',
            actor,
            delivery: 'model',
            signal: callSignal,
            queryContext: { threadId: thread.id, turnId: turn.id },
          }),
      }),
      assertCurrent: async () => requireConversation(actor, await getThread(history, thread.id)),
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
  }

  /** What a message stores, and what a repeat of it must name again. */
  function submission({
    actor,
    actorRef,
    authentication,
    history,
    ingress,
    request,
    thread,
  }: AssistantMessage): ConversationMessage {
    return {
      userId: actor.userId,
      actor: actorRef,
      authentication,
      ingress,
      requestId: request.requestId,
      entryPath: 'conversation',
      threadId: thread.id,
      name: thread.name ?? NAME,
      agentId: QUICK_CHAT_AGENT_ID,
      text: request.input,
      logicalModelId: request.logicalModelId ?? null,
      targetRef: request.targetRef,
      captureCoverage: captureCoverageOf(runtimeConfig.current(), history.owner.workspaceId),
      reasoningEffort: request.reasoningEffort,
      ...(request.artifactRefs.length > 0 ? { artifacts: request.artifactRefs } : {}),
      conditions: conditionsOf(request),
    };
  }

  return {
    /** Whether this message was accepted before. The same request with other content is refused. */
    isRepeat: (message: AssistantMessage): Promise<boolean> =>
      isConversationTurnSubmitted(message.history, submission(message)),
    /** Answers one message. A repeat of the request returns the first Turn and asks no model. */
    reply: async (message: AssistantMessage): Promise<Turn> => {
      await requireConversation(message.actor, message.thread);
      return await turns.submit(message.history, submission(message), {
        name: NAME,
        answer: (run) => answer(message, run),
      });
    },
  };

  /** The words of the person, followed by the start of each Artifact that they point to. */
  async function questionText(
    history: WorkspaceHistoryScope,
    { input, artifactRefs }: AssistantMessage['request']
  ): Promise<string> {
    const previews = await Promise.all(
      artifactRefs.map(async ({ artifactId, artifactVersion }) => {
        const record = await readArtifact(history, artifactId, artifactVersion);
        const { id, title, version, contentDigest, content } = record.artifact;
        const identity = `Artifact ${title} (${id} v${version}, ${contentDigest})`;
        const bytes =
          content.format === 'file' ? content.byteLength : Buffer.byteLength(content.body);
        const readable =
          content.format !== 'file' ||
          (/^(text\/(plain|markdown)|application\/json)$/.test(content.mediaType) &&
            bytes <= PREVIEW.bytes);
        if (!readable) return `${identity}: a file of ${bytes} bytes.`;
        const body =
          content.format === 'file'
            ? Buffer.concat(await (await openArtifactContent(history, record)).toArray())
            : Buffer.from(content.body);
        // `stream` leaves out a character that the limit cuts in two.
        const text = new TextDecoder()
          .decode(body.subarray(0, PREVIEW.bytes), { stream: true })
          .split('\n')
          .slice(0, PREVIEW.lines)
          .join('\n');
        const shown = Buffer.byteLength(text);
        return `${identity} (${shown < bytes ? `the first ${shown} of ${bytes} bytes` : 'complete text'}):\n${text}`;
      })
    );
    return [input, ...previews].filter(Boolean).join('\n\n');
  }
}
