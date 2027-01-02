import type {
  SubmitConversationRequest,
  SubmitConversationResponse,
} from '@openkit/app-api-schemas';
import type { ActorRef, DelegatedBy, Item, Thread, Turn } from '@openkit/protocol';
import type { Actor } from '../auth/identity.js';
import type { CoreServices } from '../composition/core-module.js';
import { captureCoverageOf } from '../config/runtime-config.js';
import { openArtifactContent } from '../files/artifacts.js';
import type { ConversationMessage } from '../history/conversation-turns.js';
import { QUICK_CHAT_AGENT_ID } from '../history/core-agent-ids.js';
import { openTurnFile } from '../history/turn-files.js';
import type { WorkspaceHistoryScope } from '../history/work-history.js';
import { readArtifact } from '../history/workspace-artifacts.js';
import { type AssistantRun, assistantResultItem } from '../internal-agents/assistant-turn.js';
import { OperationError } from '../operation-error.js';
import { projectProductTurn } from '../turns/turn-error-presentation.js';

/*
 * One message of a person: what a receiver stores of it, the words that a receiver reads, and what
 * came of it when Core itself took it.
 */

/** How much of a selected Artifact a message shows. */
const PREVIEW = { bytes: 2048, lines: 50 } as const;
/** How much text of its files a message shows. No Tool reads the rest, so it is more than a preview. */
const FILE_TEXT_BYTES = 49_152;
/** How many files a message names one by one. */
const NAMED_FILES = 100;
/** Room for the line that counts the files which have no line of their own. */
const COUNT_LINE = 100;
const READABLE = /^(text\/(plain|markdown)|application\/json)$/;

/** The Turn that keeps the files of a message. */
type MessageTurn = Pick<AssistantRun['turn'], 'id' | 'threadId' | 'fileInputs'>;

/** A message of one person in one Thread, admitted. */
export interface PersonMessage {
  readonly request: SubmitConversationRequest & { readonly threadId: string };
  readonly thread: Thread;
  readonly history: WorkspaceHistoryScope;
  readonly actor: Actor;
  readonly actorRef: ActorRef;
  readonly delegatedBy?: DelegatedBy | undefined;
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

/** What a message to Core itself stores, and what a repeat of it must name again. */
export function submissionOf(
  { runtimeConfig }: CoreServices,
  {
    actor,
    actorRef,
    delegatedBy,
    authentication,
    history,
    ingress,
    request,
    thread,
  }: PersonMessage,
  /** Who answers it, or null when it goes to work that has a Turn of its own. */
  { agentId, name }: { readonly agentId: string | null; readonly name: string }
): ConversationMessage {
  return {
    userId: actor.userId,
    actor: actorRef,
    ...(delegatedBy === undefined ? {} : { delegatedBy }),
    authentication,
    ingress,
    requestId: request.requestId,
    entryPath: 'conversation',
    threadId: thread.id,
    name: thread.name ?? name,
    agentId,
    text: request.input,
    logicalModelId: request.logicalModelId ?? null,
    targetRef: request.targetRef,
    captureCoverage: captureCoverageOf(runtimeConfig.current(), history.owner.workspaceId),
    reasoningEffort: request.reasoningEffort,
    ...contentOf(request),
    conditions: conditionsOf(request),
  };
}

/** The words of the person, followed by the start of each Artifact that they point to. */
export async function wordsAndArtifacts(
  history: WorkspaceHistoryScope,
  { input, artifactRefs }: PersonMessage['request']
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
  return joined([input, ...previews]);
}

/** The same, followed by the text of the files that they sent, as far as `limit` characters have room. */
export async function messageText(
  history: WorkspaceHistoryScope,
  request: PersonMessage['request'],
  turn: MessageTurn,
  limit = Number.POSITIVE_INFINITY
): Promise<string> {
  const said = await wordsAndArtifacts(history, request);
  return joined([said, ...(await filesText(history, turn, limit - said.length))]);
}

/** The files of a message, with their text as far as there is room for it. */
async function filesText(
  history: WorkspaceHistoryScope,
  turn: MessageTurn,
  limit: number
): Promise<string[]> {
  const files = turn.fileInputs ?? [];
  let room = FILE_TEXT_BYTES;
  let left = limit - COUNT_LINE;
  const shown: string[] = [];
  for (const [ordinal, file] of files.slice(0, NAMED_FILES).entries()) {
    const { name, mediaType, sizeBytes } = file;
    const identity = `File ${JSON.stringify(name)} (${mediaType})`;
    left -= identity.length + COUNT_LINE;
    if (left < 0) break;
    const textRoom = Math.min(room, left);
    if (!READABLE.test(mediaType) || (textRoom === 0 && sizeBytes > 0)) {
      shown.push(`${identity}: ${sizeBytes} bytes that are not shown here.`);
      continue;
    }
    const parts: Buffer[] = [];
    let length = 0;
    for await (const part of await openTurnFile(history, turn, ordinal, file, history.signal)) {
      parts.push(part);
      length += part.byteLength;
      if (length >= textRoom) break;
    }
    const text = decoded(Buffer.concat(parts).subarray(0, textRoom));
    room -= Math.min(room, length);
    left -= text.length;
    shown.push(shownText(identity, text, sizeBytes));
  }
  if (files.length > shown.length)
    shown.push(`${files.length - shown.length} more files that are not shown here.`);
  return shown;
}

const joined = (parts: readonly string[]) => parts.filter(Boolean).join('\n\n');

/** The text of the first bytes. `stream` leaves out a character that the limit cuts in two. */
const decoded = (bytes: Uint8Array) => new TextDecoder().decode(bytes, { stream: true });

function shownText(identity: string, text: string, byteLength: number): string {
  const shown = Buffer.byteLength(text);
  return `${identity} (${shown < byteLength ? `the first ${shown} of ${byteLength} bytes` : 'complete text'}):\n${text}`;
}

/**
 * Builds the settled response for a stored Turn that ended without an answer (`failed`,
 * `interrupted`, or `cancelled`), so every caller sees both that Core recorded the message and the
 * recorded run outcome. A repeat of the same request returns this exact response.
 *
 * Preserves the explicit Assistant Stop refusal contract (`499 provider_call_aborted`) when the
 * person interrupted an Assistant Turn so the composer retains the draft and stopped guidance.
 * Throws `409 recovery_required` if a stored non-completed Turn is missing its recorded result Item.
 */
export function settledNonCompletedResponse(
  turn: Turn,
  workspaceId: string,
  targetRef: string
): SubmitConversationResponse {
  const code = turn.error?.code ?? 'internal_agent_aborted';
  if (
    turn.status === 'interrupted' &&
    turn.agentId === QUICK_CHAT_AGENT_ID &&
    (code === 'provider_call_aborted' || code === 'internal_agent_aborted')
  ) {
    throw new OperationError(
      'provider_call_aborted',
      turn.error?.message ?? 'The request ended without an answer.',
      499
    );
  }
  const item = assistantResultItem(turn);
  if (!item) {
    throw new OperationError(
      'recovery_required',
      'The result of this message is missing. Inspect its Thread before a new request.',
      409
    );
  }
  const projected = projectProductTurn(turn);
  return {
    outcome: 'refused',
    explanation: projected.error?.message?.trim() || 'The request ended without an answer.',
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

/**
 * The Item that ended a completed Turn of a message. Throws `409 recovery_required` if a stored
 * completed Turn is missing its recorded result Item.
 */
export function requireCompletedResult(turn: Turn): Item {
  const item = assistantResultItem(turn);
  if (turn.status === 'completed' && item) return item;
  throw new OperationError(
    'recovery_required',
    'The result of this message is missing. Inspect its Thread before a new request.',
    409
  );
}
