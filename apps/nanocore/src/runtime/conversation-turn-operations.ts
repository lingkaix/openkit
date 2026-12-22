import type { Thread, UserMessageItemSchema } from '@openkit/protocol';
import { deriveEntityId } from '@openkit/protocol';
import type { z } from 'zod';
import {
  defineOwnerStorageOperations,
  type ReceiptDescriptor,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteContext,
} from '../storage/core-write-operation-table.js';
import type { LifecycleEffect } from '../storage/lifecycle-commit-p03.js';
import { StoredCaptureCoverageV1Schema } from '../storage/retained-work-metadata-v1.js';
import { DEFAULT_THREAD_SEGMENTATION } from '../storage/thread-segmentation.js';
import { conversationMessageId, isCoreRunTurn } from './core-run-turns.js';
import { putItems } from './history-items.js';
import {
  authorizeHistoryCaller,
  type HistoryRequest,
  historyDbKey,
  parseHistoryRequest,
} from './history-operations.js';
import {
  listUnfinishedTurnRows,
  readThreadRow,
  readTurnRow,
  type ThreadRow,
  type TurnMetadata,
} from './history-records.js';
import { createThread, createTurn, startTurn } from './history-turns.js';
import {
  audit,
  parseCommand,
  refuse,
  type ThreadCommandRequest,
  text,
  visibleThread,
  writerOf,
} from './thread-command-operations.js';

type CaptureCoverage = z.infer<typeof StoredCaptureCoverageV1Schema>;

/** One message of a person to an Assistant that Core itself runs. */
export interface SubmitConversationInput extends ThreadCommandRequest {
  readonly userId: string;
  /** The kind of conversation. A Thread of another kind cannot take this message. */
  readonly entryPath: Thread['entryPath'];
  /** The Thread that continues. Without one, a private Thread of this person opens. */
  readonly threadId: string | null;
  /** Name of the Thread, if one opens. */
  readonly name: string;
  readonly agentId: string;
  readonly text: string;
  readonly logicalModelId: string | null;
  readonly targetRef: string;
  readonly captureCoverage: CaptureCoverage;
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

/** The Thread of a message. A private one takes messages of its own person only. */
function conversationThread(tx: StorageReadTx, input: SubmitConversationInput): ThreadRow {
  const row = visibleThread(tx, input, conversationThreadId(input));
  const { visibility, privateOwnerUserId, entryPath } = row.thread;
  if (visibility === 'private' && privateOwnerUserId !== input.userId) {
    return refuse('not_found', 'thread-owner');
  }
  return entryPath === input.entryPath ? row : refuse('invalid_request', 'thread-entry-path');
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
        { object: 'Item', subjectKey: { id: conversationMessageId(turnId) }, endsIn: ['Complete'] },
      ];
    },
    validateInput: (payload: unknown): SubmitConversationInput => {
      const request = parseCommand(payload);
      const { threadId, logicalModelId, captureCoverage } =
        payload as Partial<SubmitConversationInput>;
      const userId = text(payload, 'userId');
      if (request.caller.kind !== 'user' || request.caller.userId !== userId) {
        refuse('invalid_request', 'user');
      }
      const coverage = StoredCaptureCoverageV1Schema.safeParse(captureCoverage);
      if (!coverage.success) return refuse('invalid_request', 'capture-coverage');
      return {
        ...request,
        userId,
        entryPath: text(payload, 'entryPath') as Thread['entryPath'],
        threadId: threadId == null ? null : text(payload, 'threadId'),
        name: text(payload, 'name'),
        agentId: text(payload, 'agentId'),
        text: text(payload, 'text'),
        logicalModelId: logicalModelId == null ? null : text(payload, 'logicalModelId'),
        targetRef: text(payload, 'targetRef'),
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
        return row ? row.turn : refuse('not_found', 'turn');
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
        semanticInput: {
          input: input.text,
          logicalModelId: input.logicalModelId,
          targetRef: input.targetRef,
        },
        responseKind: 'turn',
        responseId: conversationTurnId(input),
      }),
      authorizeReplay: authorizeHistoryCaller,
      checkPriorEffectOnMiss: (tx: StorageReadTx, input: SubmitConversationInput) => {
        if (readTurnRow(tx, input.owner, conversationTurnId(input))) {
          refuse('recovery_required', 'expired-receipt');
        }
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
      createTurn(writer, conversationThread(ctx.tx, input), {
        turn: {
          id: turnId,
          owner,
          threadId,
          triggerActor: actor,
          triggerSource: { kind: 'user-input', summary: null },
          error: null,
          agentId: input.agentId,
          agentProfileId: null,
          configVersion: null,
          // The person's own words start it. What it reads later can only add to this.
          externallyInfluenced: false,
          startedAt: now,
          completedAt: null,
          durationMs: null,
        },
        preview: input.text.slice(0, 120),
        start: false,
        captureCoverage: input.captureCoverage,
      });
      const message: z.infer<typeof UserMessageItemSchema> = {
        id: conversationMessageId(turnId),
        owner,
        threadId,
        turnId,
        type: 'user-message',
        ingress: 'api',
        status: 'completed',
        actor,
        text: input.text,
        createdAt: now,
        completedAt: now,
      };
      // The message goes first: it is what tells that Core runs this Turn.
      putItems(writer, turnId, [message]);
      startTurn(writer, turnId);
      audit(ctx, input, 'conversation.submit', threadId, 'Message accepted.', turnId);
    },
  },
  /** Turns of messages that have not ended. An earlier process can have left them. */
  unfinished: {
    kind: 'read',
    op: 'history.conversation.unfinished',
    families: ['workspace'],
    bindSubject: (input: HistoryRequest) => historyDbKey(input.owner),
    authorize: (_ctx: StorageReadContext, { caller }: HistoryRequest) =>
      caller.kind === 'core'
        ? { allowed: true as const, grant: caller }
        : { allowed: false as const, refusal: 'forbidden' as const },
    validateInput: (payload: unknown) => parseHistoryRequest(payload),
    validateOutput: (value: unknown) => value as readonly TurnMetadata[],
    handler: (ctx: StorageReadContext, { owner }: HistoryRequest): readonly TurnMetadata[] =>
      listUnfinishedTurnRows(ctx.tx, owner)
        .filter((row) => isCoreRunTurn(ctx.tx, row.turn.id))
        .map((row) => row.turn),
  },
});
