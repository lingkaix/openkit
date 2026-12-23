import { OPERATION_DEFINITIONS, type SubmitConversationRequest } from '@openkit/app-api-schemas';
import type { ActorRef, Thread, Turn } from '@openkit/protocol';
import { openArtifactContent, readArtifact } from '../artifacts.js';
import type { Actor } from '../auth/identity.js';
import { authorizeWorkspace } from '../auth/operation-authorizer.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import type { CoreServices } from '../composition/core-module.js';
import type { GatewayModule } from '../composition/gateway.js';
import { captureCoverageOf } from '../config/runtime-config.js';
import { findWorkspaceConfig } from '../config/workspace-config-lookup.js';
import {
  answerWithModel,
  lastAnswerText,
  refused,
  selectRoleModel,
} from '../internal-agents/assistant-answer.js';
import { createAssistantTools } from '../internal-agents/assistant-tools.js';
import type { AssistantRun, AssistantTurns } from '../internal-agents/assistant-turn.js';
import { assembleBuiltInSystemPrompt } from '../internal-agents/builtin-prompts.js';
import { createHistoryReader } from '../internal-agents/history-tool.js';
import { createSkillReadTool } from '../internal-agents/skill-tool.js';
import { admitRequest, workspaceAuthority } from '../operation-admission.js';
import { OperationError } from '../operation-error.js';
import { PolicyInterception } from '../policy/interception.js';
import { QUICK_CHAT_AGENT_ID } from '../quick-chat-agent.js';
import {
  type ConversationMessage,
  isConversationTurnSubmitted,
} from '../runtime/conversation-turns.js';
import { openTurnFile } from '../runtime/turn-files.js';
import {
  getThread,
  type WorkspaceHistoryScope,
  workspaceHistory,
} from '../runtime/work-history.js';
import type { AssistantHandoffs } from './assistant-handoffs.js';
import type { ReceivedFiles } from './message-files.js';

export const ASSISTANT_TARGET_REF = 'internal-role:assistant';
/** The role under which people and administrators choose the model of the Personal Assistant. */
export const ASSISTANT_ROLE_ID = 'assistant';
const NAME = 'The Assistant';

/** How much of a selected Artifact a question holds. The Assistant can read the rest with a Tool. */
const PREVIEW = { bytes: 2048, lines: 50 } as const;
/** How much text of its files a question holds. No Tool reads the rest, so it is more than a preview. */
const FILE_TEXT_BYTES = 49_152;
/** How many files a question names one by one. */
const NAMED_FILES = 100;
const READABLE = /^(text\/(plain|markdown)|application\/json)$/;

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

/** What a message carries besides words. A repeat must name the same. */
export const contentOf = ({ artifactRefs, fileInputs }: SubmitConversationRequest) => ({
  ...(artifactRefs.length > 0 ? { artifacts: artifactRefs } : {}),
  ...(fileInputs?.length ? { fileInputs } : {}),
});

/** What a person set for a message besides its content. A repeat must name the same. */
export const conditionsOf = ({
  fileHandoffConfirmed,
  workerStorageChoice,
}: SubmitConversationRequest): Readonly<Record<string, unknown>> => ({
  ...(fileHandoffConfirmed ? { fileHandoffConfirmed } : {}),
  ...(workerStorageChoice ? { workerStorageChoice } : {}),
});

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

  async function answer(message: AssistantMessage, run: AssistantRun) {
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
      text: await questionText({ ...history, signal }, request, turn),
      tools: createAssistantTools({
        workspaceId,
        threadId: thread.id,
        turnId: turn.id,
        privateConversation: thread.visibility === 'private',
        // Each call is admitted again, and never counts as one that a person made.
        invoke: (id, value, callSignal) => invoke(id, value, asPerson(callSignal)),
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
      },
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
      ...contentOf(request),
      conditions: conditionsOf(request),
    };
  }

  return {
    /**
     * Checks one message. The same request with other content is refused.
     *
     * @param required Checks a new message against what the Assistant offers now.
     */
    check: async (message: AssistantMessage, required: () => void) => {
      const isRepeat = await isConversationTurnSubmitted(message.history, submission(message));
      if (!isRepeat) required();
      await requireConversation(message.actor, message.thread);
      return {
        isRepeat,
        /** Answers the message. A repeat of the request returns the first Turn and asks no model. */
        reply: (files: ReceivedFiles | null): Promise<Turn> =>
          turns.submit(
            message.history,
            { ...submission(message), filesPath: files?.path },
            { name: NAME, answer: (run) => answer(message, run) },
            files?.stored
          ),
      };
    },
  };

  /** The words of the person, followed by the start of each Artifact and file that they sent. */
  async function questionText(
    history: WorkspaceHistoryScope,
    { input, artifactRefs }: AssistantMessage['request'],
    turn: AssistantRun['turn']
  ): Promise<string> {
    const previews = await Promise.all(
      artifactRefs.map(async ({ artifactId, artifactVersion }) => {
        const record = await readArtifact(history, artifactId, artifactVersion);
        const { id, title, version, contentDigest, content } = record.artifact;
        const identity = `Artifact ${title} (${id} v${version}, ${contentDigest})`;
        const bytes =
          content.format === 'file' ? content.byteLength : Buffer.byteLength(content.body);
        const readable =
          content.format !== 'file' || (READABLE.test(content.mediaType) && bytes <= PREVIEW.bytes);
        if (!readable) return `${identity}: a file of ${bytes} bytes.`;
        const body =
          content.format === 'file'
            ? Buffer.concat(await (await openArtifactContent(history, record)).toArray())
            : Buffer.from(content.body);
        const text = decoded(body.subarray(0, PREVIEW.bytes))
          .split('\n')
          .slice(0, PREVIEW.lines)
          .join('\n');
        return shownText(identity, text, bytes);
      })
    );
    return [input, ...previews, ...(await filesText(history, turn))].filter(Boolean).join('\n\n');
  }
}

/** The files of a message, with their text as far as a question has room for it. */
async function filesText(
  history: WorkspaceHistoryScope,
  turn: AssistantRun['turn']
): Promise<string[]> {
  const files = turn.fileInputs ?? [];
  let room = FILE_TEXT_BYTES;
  const shown: string[] = [];
  for (const [ordinal, file] of files.slice(0, NAMED_FILES).entries()) {
    const { name, mediaType, sizeBytes } = file;
    const identity = `File ${JSON.stringify(name)} (${mediaType})`;
    if (!READABLE.test(mediaType) || (room === 0 && sizeBytes > 0)) {
      shown.push(`${identity}: ${sizeBytes} bytes that are not shown here.`);
      continue;
    }
    const parts: Buffer[] = [];
    let length = 0;
    for await (const part of await openTurnFile(history, turn, ordinal, file, history.signal)) {
      parts.push(part);
      length += part.byteLength;
      if (length >= room) break;
    }
    const text = decoded(Buffer.concat(parts).subarray(0, room));
    room -= Math.min(room, length);
    shown.push(shownText(identity, text, sizeBytes));
  }
  if (files.length > shown.length)
    shown.push(`${files.length - shown.length} more files that are not shown here.`);
  return shown;
}

/** The text of the first bytes. `stream` leaves out a character that the limit cuts in two. */
const decoded = (bytes: Uint8Array) => new TextDecoder().decode(bytes, { stream: true });

function shownText(identity: string, text: string, byteLength: number): string {
  const shown = Buffer.byteLength(text);
  return `${identity} (${shown < byteLength ? `the first ${shown} of ${byteLength} bytes` : 'complete text'}):\n${text}`;
}
