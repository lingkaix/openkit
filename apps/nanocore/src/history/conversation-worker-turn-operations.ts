import type { Item, Thread } from '@openkit/protocol';
import { deriveEntityId } from '@openkit/protocol';
import { WORKER_TURN_ADMISSION_READS, workerTurnAdmission } from '../goals/goal-task-admission.js';
import {
  defineOwnerStorageOperations,
  type ReceiptDescriptor,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteContext,
} from '../storage/core-write-operation-table.js';
import type { LifecycleEffect } from '../storage/lifecycle-commit-p03.js';
import { requireSharable } from './artifact-storage-operations.js';
import {
  artifactRequestOf,
  type ConversationMessageContent,
  messageSemantics,
  messageTitle,
  parseMessageContent,
  personMessage,
  publishMessageFiles,
  selectedArtifacts,
  selectionItemIds,
  selectionItems,
} from './conversation-turn-operations.js';
import { conversationHandoffItemId, conversationMessageId } from './core-run-turns.js';
import { putItems } from './history-items.js';
import { authorizeHistoryCaller, historyDbKey } from './history-operations.js';
import { readTurnRow, type ThreadRow, type TurnMetadata } from './history-records.js';
import { createThread, createTurn, endTurn } from './history-turns.js';
import {
  audit,
  parseCommand,
  refuse,
  type ThreadCommandRequest,
  text,
  visibleThread,
} from './thread-command-operations.js';
import { DEFAULT_THREAD_SEGMENTATION } from './thread-segmentation.js';
import {
  admitWorkerTurn,
  admitWorkerTurnEffects,
  parseWorkerTurnFacts,
  type WorkerTurnFacts,
} from './turn-command-operations.js';

/** The message of a person to a Worker, sent from a conversation. */
export interface GiveToWorkerInput extends ThreadCommandRequest, ConversationMessageContent {
  readonly userId: string;
  /** The Thread that the person writes in. */
  readonly threadId: string;
  /** A new Task has a Thread of its own. Without it, the Worker of this Thread goes on. */
  readonly newTask: boolean;
  /** What the admission decided, or null to ask only whether this message was sent before. */
  readonly facts: WorkerTurnFacts | null;
}

/** The name of a Task shows how it begins. */
const NAME_LENGTH = 120;

/**
 * What identifies the records of one message, wherever it is asked for.
 *
 * The Thread that gets the message is a part of the identity of its Turn. One Turn ID then has one
 * place for its files, whatever became of an attempt to send the same request to another target.
 */
function placesOf({ userId, threadId, requestId, newTask }: GiveToWorkerInput) {
  const id = (kind: 'th' | 'tu', ...parts: string[]) =>
    deriveEntityId(kind, ['conversation-worker', userId, threadId, requestId, ...parts]);
  const receiver = newTask ? id('th', 'task') : threadId;
  return {
    threadId: receiver,
    turnId: id('tu', 'work', receiver),
    /** The Turn that shows in the conversation where the work went. */
    originTurnId: newTask ? id('tu', 'origin') : null,
  };
}

const completeItem = (id: string): LifecycleEffect => ({
  object: 'Item',
  subjectKey: { id },
  endsIn: ['Complete'],
});

/** The Thread that the person writes in. A private one takes messages of its own person only. */
function writtenThread(tx: StorageReadTx, input: GiveToWorkerInput): ThreadRow {
  const row = visibleThread(tx, input, input.threadId);
  const { visibility, privateOwnerUserId, entryPath } = row.thread;
  if (visibility === 'private' && privateOwnerUserId !== input.userId)
    return refuse('not_found', 'thread-owner');
  return entryPath === 'conversation' ? row : refuse('invalid_request', 'thread-entry-path');
}

/**
 * Accepts the message of a person to a Worker.
 *
 * A new Task gets a shared Thread of its own, linked to the conversation, and the conversation shows
 * where the work went. Everything commits together with the queued Worker Turn, so no Task exists that
 * its conversation does not know. Nothing runs yet: Execution takes the Turn over after the commit.
 */
export const conversationWorkerTurnOperations = defineOwnerStorageOperations('History', {
  give: {
    kind: 'write',
    op: 'history.conversation.give-to-worker',
    families: ['workspace'],
    ...WORKER_TURN_ADMISSION_READS,
    lifecycleObjects: ['Turn', 'Item', 'Gate', 'Agent'],
    bindSubject: (input: GiveToWorkerInput) => historyDbKey(input.owner),
    effects: (
      { tx, coreTx, generation }: StorageReadContext,
      input: GiveToWorkerInput
    ): LifecycleEffect[] => {
      const { threadId, turnId, originTurnId } = placesOf(input);
      if (!input.facts) return [];
      return [
        ...(originTurnId
          ? [
              {
                object: 'Turn',
                subjectKey: { id: originTurnId },
                endsIn: ['Completed'],
              } satisfies LifecycleEffect,
              completeItem(conversationMessageId(originTurnId)),
              completeItem(conversationHandoffItemId(originTurnId)),
            ]
          : []),
        ...admitWorkerTurnEffects(
          { ...input, tx, coreTx, generation },
          { id: turnId, threadId, triggerActor: input.actor },
          input.facts
        ),
        ...selectionItemIds(input, turnId).map(completeItem),
      ];
    },
    validateInput: (payload: unknown): GiveToWorkerInput => {
      const request = parseCommand(payload);
      const userId = text(payload, 'userId');
      if (request.caller.kind !== 'user' || request.caller.userId !== userId)
        refuse('invalid_request', 'user');
      const { facts, newTask } = payload as Partial<GiveToWorkerInput>;
      return {
        ...request,
        ...parseMessageContent(payload),
        userId,
        threadId: text(payload, 'threadId'),
        newTask: newTask === true,
        facts: facts
          ? parseWorkerTurnFacts({ ...facts, text: parseMessageContent(payload).text })
          : null,
      };
    },
    authorize: authorizeHistoryCaller,
    validateOutput: (value: unknown) => value as TurnMetadata,
    answer: {
      requested: (_ctx: StorageReadContext, input: GiveToWorkerInput) => placesOf(input).turnId,
      key: (turn: TurnMetadata) => turn.id,
      project: (tx: StorageReadTx, input: GiveToWorkerInput) => {
        writtenThread(tx, input);
        const { threadId, turnId } = placesOf(input);
        visibleThread(tx, input, threadId);
        // A receipt names this Turn. A missing row is lost evidence, not an unknown Turn.
        return (
          readTurnRow(tx, input.owner, turnId)?.turn ?? refuse('recovery_required', 'turn-receipt')
        );
      },
    },
    receipt: {
      mode: 'required',
      // The same command as a message to the Assistant: one request has one target.
      commandName: 'conversation.submit',
      keyFromInput: (input: GiveToWorkerInput): ReceiptDescriptor => ({
        requestId: input.requestId,
        scope: {
          actorId: input.userId,
          workspaceId: input.owner.workspaceId,
          threadId: input.threadId,
        },
        semanticInput: messageSemantics(input),
        responseKind: 'turn',
        responseId: placesOf(input).turnId,
      }),
      authorizeReplay: authorizeHistoryCaller,
      checkPriorEffectOnMiss: (tx: StorageReadTx, input: GiveToWorkerInput) =>
        // The Turn shows the message, not every condition that the person set for it.
        [true, false].some((newTask) =>
          readTurnRow(tx, input.owner, placesOf({ ...input, newTask }).turnId)
        )
          ? 'key-used'
          : 'never-happened',
    },
    handler: (ctx: StorageWriteContext, input: GiveToWorkerInput): void => {
      const { tx, now } = ctx;
      const { owner, actor, facts } = input;
      if (!facts) refuse('invalid_request', 'facts');
      const writer = workerTurnAdmission(ctx, input);
      const written = writtenThread(tx, input);
      const { threadId, turnId, originTurnId } = placesOf(input);
      const artifacts = selectedArtifacts(tx, input);
      requireSharable(
        tx,
        artifactRequestOf(input),
        artifacts,
        originTurnId
          ? taskThread(owner, undefined, written.thread.id, threadId, now)
          : written.thread
      );

      if (originTurnId) {
        createTurn(writer, written, {
          turn: {
            id: originTurnId,
            owner,
            threadId: input.threadId,
            triggerActor: actor,
            ...(input.delegatedBy === undefined ? {} : { delegatedBy: input.delegatedBy }),
            triggerSource: { kind: 'user-input', summary: null },
            error: null,
            agentId: null,
            agentProfileId: null,
            configVersion: null,
            startedAt: now,
            completedAt: null,
            durationMs: null,
          },
          preview: (messageTitle(input, artifacts) || written.thread.name || 'Task').slice(
            0,
            NAME_LENGTH
          ),
          start: true,
          captureCoverage: facts.captureCoverage,
        });
        const handoff: Item = {
          id: conversationHandoffItemId(originTurnId),
          owner,
          threadId: input.threadId,
          turnId: originTurnId,
          type: 'status',
          status: 'completed',
          level: 'info',
          // The Web app finds the Task of this Item by its title and its cause.
          title: 'Task Mode handoff',
          summary: `Work directed to Thread ${threadId}.`,
          causationId: turnId,
          createdAt: now,
          completedAt: now,
        };
        endTurn(writer, originTurnId, {
          outcome: 'completed',
          completedAt: now,
          items: [
            personMessage(input, { threadId: input.threadId, turnId: originTurnId, at: now }),
            handoff,
          ],
        });
        createThread(
          writer,
          taskThread(owner, messageTitle(input, artifacts), written.thread.id, threadId, now)
        );
      }

      admitWorkerTurn(
        writer,
        visibleThread(tx, input, threadId),
        {
          id: turnId,
          triggerActor: actor,
          ...(input.delegatedBy === undefined ? {} : { delegatedBy: input.delegatedBy }),
          triggerSource: { kind: 'handoff', summary: 'Task Worker handoff.' },
          ...(input.fileInputs ? { fileInputs: input.fileInputs } : {}),
        },
        facts,
        input.ingress
      );
      putItems(writer, turnId, selectionItems(input, artifacts, { threadId, turnId, at: now }));
      audit(ctx, input, 'conversation.submit', threadId, 'Message accepted.', turnId);
      publishMessageFiles(input, { threadId, turnId });
    },
  },
});

/** The Thread of a new Task. The whole Workspace sees it, whoever started it (`A-POL-53`). */
export function taskThread(
  owner: GiveToWorkerInput['owner'],
  /** The words of the work, or what names it when there are none. */
  title: string | undefined,
  parentThreadId: string | null,
  id: string,
  now: string
): Thread {
  const name = (title ?? '').trim().split(/\r?\n/, 1)[0]!.slice(0, NAME_LENGTH);
  return {
    id,
    owner,
    name,
    preview: name,
    status: 'active',
    entryPath: 'conversation',
    threadSource: 'worker',
    ...(parentThreadId ? { parentThreadId } : {}),
    visibility: 'workspace',
    segment: 0,
    segmentation: DEFAULT_THREAD_SEGMENTATION,
    createdAt: now,
    updatedAt: now,
  };
}
