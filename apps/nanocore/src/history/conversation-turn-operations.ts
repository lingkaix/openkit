import type { Item, Thread, Turn, UserMessageItemSchema } from '@openkit/protocol';
import { deriveEntityId } from '@openkit/protocol';
import type { z } from 'zod';
import { QUICK_CHAT_AGENT_ID } from '../conversation/quick-chat-agent.js';
import { visibleGoal } from '../goals/goal-owner.js';
import {
  defineOwnerStorageOperations,
  type ReceiptDescriptor,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteContext,
} from '../storage/core-write-operation-table.js';
import { isOpenGoal } from '../storage/lifecycle-bindings-agents.js';
import type { LifecycleEffect } from '../storage/lifecycle-commit-p03.js';
import { artifactReferenceItemId } from './artifact-reference-id.js';
import {
  artifactReference,
  requireArtifactVersion,
  requireSharable,
} from './artifact-storage-operations.js';
import {
  conversationMessageId,
  hasAssistantAnswer,
  isAnsweredByCore,
  isCoordinatorTurn,
} from './core-run-turns.js';
import { putItems } from './history-items.js';
import {
  authorizeHistoryCaller,
  type HistoryRequest,
  historyDbKey,
  parseHistoryRequest,
} from './history-operations.js';
import {
  listThreadTurnRows,
  listTurnRowsBefore,
  readActiveTurnRow,
  readThreadRow,
  readTurnRow,
  readUnfinishedTurns,
  type ThreadRow,
  type TurnMetadata,
} from './history-records.js';
import { createThread, createTurn, startTurn } from './history-turns.js';
import {
  StoredCaptureCoverageV1Schema,
  StoredTurnPayloadV1Shape,
} from './retained-work-metadata-v1.js';
import {
  audit,
  parseCommand,
  refuse,
  type ThreadCommandRequest,
  text,
  visibleThread,
  writerOf,
} from './thread-command-operations.js';
import { DEFAULT_THREAD_SEGMENTATION } from './thread-segmentation.js';
import { publishTurnFiles } from './turn-files.js';
import type { DamagedTurn } from './turn-record.js';

type CaptureCoverage = z.infer<typeof StoredCaptureCoverageV1Schema>;

/** What a person sends in a conversation, whoever receives it. */
export interface ConversationMessageContent {
  readonly text: string;
  readonly logicalModelId: string | null;
  readonly targetRef: string;
  readonly reasoningEffort?: Turn['reasoningEffort'];
  /** The Artifact versions that the person points to. The Turn shows each of them. */
  readonly artifacts?: readonly ArtifactSelection[] | undefined;
  /** The files that the person sends, in order. The Turn that gets the message keeps them. */
  readonly fileInputs?: Turn['fileInputs'];
  /** Where the uploaded files are until the message is stored. A repeat does not need them. */
  readonly filesPath?: string | undefined;
  /** What else the person asked for. It is not stored, but a repeat must ask for the same. */
  readonly conditions?: Readonly<Record<string, unknown>> | undefined;
  /** Directory of the Workspace's files, in which the versions are kept. */
  readonly workspaceRoot: string;
}

/** One message of a person to an Assistant that Core itself runs. */
export interface SubmitConversationInput extends ThreadCommandRequest, ConversationMessageContent {
  readonly userId: string;
  /** The kind of conversation. A Thread of another kind cannot take this message. */
  readonly entryPath: Thread['entryPath'];
  /** The Thread that continues. Without one, a private Thread of this person opens. */
  readonly threadId: string | null;
  /** Name of the Thread, if one opens. */
  readonly name: string;
  /** Who answers, or null when no Agent does: the Turn only shows what became of the message. */
  readonly agentId: string | null;
  readonly captureCoverage: CaptureCoverage;
}

export interface ArtifactSelection {
  readonly artifactId: string;
  readonly artifactVersion: number;
}

/** Turns that Core runs itself and that have not ended, and those of which nobody can read the record. */
export interface UnfinishedCoreTurns {
  readonly turns: readonly TurnMetadata[];
  readonly damaged: readonly DamagedTurn[];
}

interface ReadPlaceInput extends HistoryRequest {
  readonly threadId: string;
}

/** A Thread, and whether the Personal Assistant has answered in it before. */
export interface ConversationPlace {
  readonly thread: Thread;
  readonly assistantAnswered: boolean;
  /** The Turn that has not ended, when there is one. */
  readonly activeTurn: TurnMetadata | null;
  /** The last Turn of a Worker. Its Agent is the Worker of this Thread. */
  readonly workerTurn: TurnMetadata | null;
  /** The open Goal that this Thread belongs to (either the Goal work Thread or a linked conversation Thread). */
  readonly goal: {
    readonly goalId: string;
    readonly intentRevision: number;
    readonly goalThreadId: string;
    readonly isLinkedConversation: boolean;
  } | null;
}

/** What identifies one message, wherever it is asked for. */
type MessageIdentity = Pick<
  SubmitConversationInput,
  'userId' | 'entryPath' | 'threadId' | 'requestId'
>;

/** The Thread that a message belongs to. */
export function conversationThreadId(input: MessageIdentity): string {
  return input.threadId ?? deriveEntityId('th', [input.entryPath, input.userId, input.requestId]);
}

/** The Turn that answers a message. */
export function conversationTurnId(input: MessageIdentity): string {
  const { entryPath, userId, requestId } = input;
  return deriveEntityId('tu', [entryPath, userId, conversationThreadId(input), requestId]);
}

/** Reads what a person sends. */
export function parseMessageContent(payload: unknown): ConversationMessageContent {
  const { logicalModelId, reasoningEffort, artifacts, fileInputs, filesPath, conditions } =
    payload as Partial<ConversationMessageContent>;
  const effort = StoredTurnPayloadV1Shape.reasoningEffort.safeParse(reasoningEffort);
  if (!effort.success) return refuse('invalid_request', 'reasoning-effort');
  const files = StoredTurnPayloadV1Shape.fileInputs.safeParse(fileInputs);
  if (!files.success) return refuse('invalid_request', 'file-inputs');
  const ids = (artifacts ?? []).map((one) => `${one.artifactId}:${one.artifactVersion}`);
  if (new Set(ids).size !== ids.length) return refuse('invalid_request', 'artifacts');
  return {
    text: String((payload as { text?: unknown }).text ?? ''),
    logicalModelId: logicalModelId == null ? null : text(payload, 'logicalModelId'),
    targetRef: text(payload, 'targetRef'),
    workspaceRoot: text(payload, 'workspaceRoot'),
    ...(effort.data === undefined ? {} : { reasoningEffort: effort.data }),
    ...(ids.length > 0 ? { artifacts } : {}),
    ...(files.data?.length ? { fileInputs: files.data } : {}),
    ...(filesPath === undefined ? {} : { filesPath: text(payload, 'filesPath') }),
    ...(conditions && Object.keys(conditions).length > 0 ? { conditions } : {}),
  };
}

/** What a repeat of a message must name again. It is one form, so another target is another message. */
export const messageSemantics = (message: ConversationMessageContent) => ({
  input: message.text,
  logicalModelId: message.logicalModelId,
  targetRef: message.targetRef,
  ...(message.reasoningEffort ? { reasoningEffort: message.reasoningEffort } : {}),
  ...(message.artifacts ? { artifacts: message.artifacts } : {}),
  ...(message.fileInputs ? { fileInputs: message.fileInputs } : {}),
  ...(message.conditions ? { conditions: message.conditions } : {}),
});

/** The Item that holds the words of a person in a Turn that Core itself runs. */
export function personMessage(
  { owner, actor, ingress, text: words }: ThreadCommandRequest & ConversationMessageContent,
  { threadId, turnId, at }: ItemPlace
): z.infer<typeof UserMessageItemSchema> {
  return {
    id: conversationMessageId(turnId),
    owner,
    threadId,
    turnId,
    type: 'user-message',
    ingress: ingress ?? 'api',
    status: 'completed',
    actor,
    text: words,
    createdAt: at,
    completedAt: at,
  };
}

interface ItemPlace {
  readonly threadId: string;
  readonly turnId: string;
  readonly at: string;
}

/** The Item that shows a selected version. Two versions of one Artifact have an Item each. */
export function selectionItemIds(
  input: Pick<ConversationMessageContent, 'artifacts'>,
  turnId: string
): string[] {
  const selections = input.artifacts ?? [];
  return selections.map(({ artifactId, artifactVersion }, index) =>
    selections.findIndex((selection) => selection.artifactId === artifactId) === index
      ? artifactReferenceItemId(artifactId, turnId)
      : deriveEntityId('it', [artifactId, turnId, String(artifactVersion)])
  );
}

/** The Items that show the selected versions in a Turn. */
export function selectionItems(
  input: ThreadCommandRequest & ConversationMessageContent,
  artifacts: ReturnType<typeof selectedArtifacts>,
  place: ItemPlace
): Item[] {
  const ids = selectionItemIds(input, place.turnId);
  return artifacts.map((artifact, index) => ({
    ...artifactReference(artifact, { owner: input.owner, ...place }),
    id: ids[index]!,
  }));
}

/** The Thread of a message. A private one takes messages of its own person only. */
function conversationThread(tx: StorageReadTx, input: SubmitConversationInput): ThreadRow {
  const row = visibleThread(tx, input, conversationThreadId(input));
  const { visibility, privateOwnerUserId, entryPath } = row.thread;
  if (visibility === 'private' && privateOwnerUserId !== input.userId) {
    return refuse('not_found', 'thread-owner');
  }
  if (entryPath !== input.entryPath) return refuse('invalid_request', 'thread-entry-path');
  // Nobody opens a shared conversation with the Assistant. One that exists can continue.
  if (
    input.agentId === QUICK_CHAT_AGENT_ID &&
    visibility === 'workspace' &&
    !hasAssistantAnswer(tx, listThreadTurnRows(tx, input.owner, row.thread.id))
  )
    return refuse('invalid_request', 'private-conversation');
  return row;
}

/** The last Turn that a Worker had in a Thread. Core runs every Turn that it has words for itself. */
function lastWorkerTurn(
  tx: StorageReadTx,
  owner: HistoryRequest['owner'],
  threadId: string
): TurnMetadata | null {
  let before = Number.MAX_SAFE_INTEGER;
  for (;;) {
    const rows = listTurnRowsBefore(tx, owner, threadId, before, 20);
    for (const { turn } of rows.toReversed())
      if (turn.agentId && !isAnsweredByCore(tx, turn.id) && !isCoordinatorTurn(tx, turn.id))
        return turn;
    if (!rows[0]) return null;
    before = rows[0].admissionOrder;
  }
}

/** Addresses the Artifacts of the Workspace in which a person writes, for that person. */
export const artifactRequestOf = ({
  owner,
  caller,
  workspaceRoot,
}: ThreadCommandRequest & Pick<ConversationMessageContent, 'workspaceRoot'>) => ({
  workspaceId: owner.workspaceId,
  caller,
  workspaceRoot,
});

/** Reads the selected versions. One that this person may not see is reported as missing. */
export function selectedArtifacts(
  tx: StorageReadTx,
  input: ThreadCommandRequest & ConversationMessageContent
) {
  const request = artifactRequestOf(input);
  return (input.artifacts ?? []).map(
    ({ artifactId, artifactVersion }) =>
      requireArtifactVersion(tx, request, artifactId, artifactVersion).artifact
  );
}

/** What names a message that a person sent without words: the first thing that it carries. */
export const messageTitle = (
  { text: words, fileInputs }: ConversationMessageContent,
  artifacts: ReturnType<typeof selectedArtifacts>
): string | undefined => (words.trim() ? words : (artifacts[0]?.title ?? fileInputs?.[0]?.name));

/** Gives the files of a message to its Turn. Nothing can refuse the message after this. */
export function publishMessageFiles(
  input: ConversationMessageContent,
  turn: { readonly threadId: string; readonly turnId: string }
): void {
  if (Boolean(input.fileInputs) !== Boolean(input.filesPath))
    refuse('invalid_request', 'message-files');
  publishTurnFiles(input, turn);
}

/**
 * Accepts the message of a person and starts the Turn that answers it.
 *
 * The Thread, the running Turn, the message and the receipt commit together, so a Turn that exists
 * always shows what it was asked. The answer is not part of the command: a repeat finds the Turn.
 */
export const conversationTurnOperations = defineOwnerStorageOperations('History', {
  submit: {
    kind: 'write',
    op: 'history.conversation.submit',
    families: ['workspace'],
    lifecycleObjects: ['Turn', 'Item'],
    bindSubject: (input: SubmitConversationInput) => historyDbKey(input.owner),
    effects: (_ctx: StorageReadContext, input: SubmitConversationInput): LifecycleEffect[] => {
      const turnId = conversationTurnId(input);
      return [
        { object: 'Turn', subjectKey: { id: turnId }, endsIn: ['Running'] },
        ...[conversationMessageId(turnId), ...selectionItemIds(input, turnId)].map((id) => ({
          object: 'Item' as const,
          subjectKey: { id },
          endsIn: ['Complete'] as const,
        })),
      ];
    },
    validateInput: (payload: unknown): SubmitConversationInput => {
      const request = parseCommand(payload);
      const { threadId, captureCoverage } = payload as Partial<SubmitConversationInput>;
      const userId = text(payload, 'userId');
      if (request.caller.kind !== 'user' || request.caller.userId !== userId) {
        refuse('invalid_request', 'user');
      }
      const coverage = StoredCaptureCoverageV1Schema.safeParse(captureCoverage);
      if (!coverage.success) return refuse('invalid_request', 'capture-coverage');
      return {
        ...request,
        ...parseMessageContent(payload),
        userId,
        entryPath: text(payload, 'entryPath') as Thread['entryPath'],
        threadId: threadId == null ? null : text(payload, 'threadId'),
        name: text(payload, 'name'),
        agentId:
          (payload as Partial<SubmitConversationInput>).agentId === null
            ? null
            : text(payload, 'agentId'),
        captureCoverage: coverage.data,
      };
    },
    authorize: authorizeHistoryCaller,
    validateOutput: (value: unknown) => value as TurnMetadata,
    answer: {
      requested: (_ctx: StorageReadContext, input: SubmitConversationInput) =>
        conversationTurnId(input),
      key: (turn: TurnMetadata) => turn.id,
      project: (tx: StorageReadTx, input: SubmitConversationInput) => {
        conversationThread(tx, input);
        const row = readTurnRow(tx, input.owner, conversationTurnId(input));
        // A receipt names this Turn. A missing row is lost evidence, not an unknown Turn.
        return row ? row.turn : refuse('recovery_required', 'turn-receipt');
      },
    },
    receipt: {
      mode: 'required',
      commandName: 'conversation.submit',
      keyFromInput: (input: SubmitConversationInput): ReceiptDescriptor => ({
        requestId: input.requestId,
        scope: {
          actorId: input.userId,
          workspaceId: input.owner.workspaceId,
          threadId: conversationThreadId(input),
        },
        semanticInput: messageSemantics(input),
        responseKind: 'turn',
        responseId: conversationTurnId(input),
      }),
      authorizeReplay: authorizeHistoryCaller,
      checkPriorEffectOnMiss: (tx: StorageReadTx, input: SubmitConversationInput) => {
        // The Turn shows the message, not every condition that the person set for it.
        if (readTurnRow(tx, input.owner, conversationTurnId(input))) return 'key-used';

        return 'never-happened';
      },
    },
    handler: (ctx: StorageWriteContext, input: SubmitConversationInput): void => {
      const { now } = ctx;
      const { owner, actor, userId } = input;
      const writer = writerOf(ctx, input);
      const threadId = conversationThreadId(input);
      if (input.threadId === null && !readThreadRow(ctx.tx, owner, threadId)) {
        createThread(writer, {
          id: threadId,
          owner,
          name: input.name,
          preview: input.name,
          status: 'active',
          entryPath: input.entryPath,
          threadSource: 'conversation',
          visibility: 'private',
          privateOwnerUserId: userId,
          segment: 0,
          segmentation: DEFAULT_THREAD_SEGMENTATION,
          createdAt: now,
          updatedAt: now,
        });
      }
      const turnId = conversationTurnId(input);
      const artifacts = selectedArtifacts(ctx.tx, input);
      const row = conversationThread(ctx.tx, input);
      requireSharable(ctx.tx, artifactRequestOf(input), artifacts, row.thread);
      createTurn(writer, row, {
        turn: {
          id: turnId,
          owner,
          threadId,
          triggerActor: actor,
          ...(input.delegatedBy === undefined ? {} : { delegatedBy: input.delegatedBy }),
          triggerSource: { kind: 'user-input', summary: null },
          error: null,
          agentId: input.agentId,
          ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
          ...(input.fileInputs ? { fileInputs: input.fileInputs } : {}),
          agentProfileId: null,
          configVersion: null,
          // The person's own words start it. What it reads later can only add to this.
          externallyInfluenced: false,
          startedAt: now,
          completedAt: null,
          durationMs: null,
        },
        preview: (messageTitle(input, artifacts) || input.name).slice(0, 120),
        start: false,
        captureCoverage: input.captureCoverage,
      });
      const place = { threadId, turnId, at: now };
      // The message goes first: it is what tells that Core runs this Turn.
      putItems(writer, turnId, [
        personMessage(input, place),
        ...selectionItems(input, artifacts, place),
      ]);
      startTurn(writer, turnId);
      audit(ctx, input, 'conversation.submit', threadId, 'Message accepted.', turnId);
      publishMessageFiles(input, { threadId, turnId });
    },
  },
  place: {
    kind: 'read',
    op: 'history.conversation.place',
    families: ['workspace'],
    bindSubject: (input: ReadPlaceInput) => historyDbKey(input.owner),
    authorize: authorizeHistoryCaller,
    validateInput: (payload: unknown): ReadPlaceInput => ({
      ...parseHistoryRequest(payload),
      threadId: text(payload, 'threadId'),
    }),
    validateOutput: (value: unknown) => value as ConversationPlace,
    handler: ({ tx }: StorageReadContext, input: ReadPlaceInput): ConversationPlace => {
      const { owner, caller } = input;
      const { thread } = visibleThread(tx, input, input.threadId);
      const directGoal =
        owner.kind === 'workspace'
          ? visibleGoal(tx, { workspaceId: owner.workspaceId, threadId: thread.id }, caller)
          : null;
      const linkedGoal =
        !directGoal &&
        owner.kind === 'workspace' &&
        thread.threadSource === 'conversation' &&
        thread.parentThreadId
          ? (() => {
              try {
                return visibleGoal(
                  tx,
                  { workspaceId: owner.workspaceId, threadId: thread.parentThreadId },
                  caller
                );
              } catch {
                return null;
              }
            })()
          : null;
      const goal = directGoal ?? linkedGoal;
      return {
        thread,
        assistantAnswered: hasAssistantAnswer(tx, listThreadTurnRows(tx, owner, thread.id)),
        activeTurn: readActiveTurnRow(tx, owner, thread.id)?.turn ?? null,
        workerTurn: lastWorkerTurn(tx, owner, thread.id),
        goal:
          goal && isOpenGoal(goal)
            ? {
                goalId: goal.goal.goalId,
                intentRevision: goal.goal.intentRevision,
                goalThreadId: goal.goal.threadId,
                isLinkedConversation: directGoal === null,
              }
            : null,
      };
    },
  },
  /** Turns that Core runs itself and that have not ended. An earlier process can have left them. */
  unfinished: {
    kind: 'read',
    op: 'history.conversation.unfinished',
    families: ['workspace', 'core'],
    bindSubject: (input: HistoryRequest) => historyDbKey(input.owner),
    authorize: (_ctx: StorageReadContext, { caller }: HistoryRequest) =>
      caller.kind === 'core'
        ? { allowed: true as const, grant: caller }
        : { allowed: false as const, refusal: 'forbidden' as const },
    validateInput: (payload: unknown) => parseHistoryRequest(payload),
    validateOutput: (value: unknown) => value as UnfinishedCoreTurns,
    handler: (ctx: StorageReadContext, { owner }: HistoryRequest): UnfinishedCoreTurns => {
      const { turns, damaged } = readUnfinishedTurns(
        ctx.tx,
        owner,
        (id) => isAnsweredByCore(ctx.tx, id) || isCoordinatorTurn(ctx.tx, id)
      );
      return { turns: turns.map(({ turn }) => turn), damaged };
    },
  },
});
