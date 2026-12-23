import { deriveEntityId, type Item } from '@openkit/protocol';
import {
  defineOwnerStorageOperations,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteContext,
} from '../storage/core-write-operation-table.js';
import type { LifecycleEffect } from '../storage/lifecycle-commit-p03.js';
import { authorizeHistoryCaller, historyDbKey } from './history-operations.js';
import { readItemEntry, readTurnRow } from './history-records.js';
import { createTurn, endTurn } from './history-turns.js';
import {
  audit,
  parseCommand,
  type ThreadCommandRequest,
  text,
  visibleThread,
  writerOf,
} from './thread-command-operations.js';

/** One message about work that is done already. */
export interface AppendThreadMessageInput extends ThreadCommandRequest {
  readonly threadId: string;
  readonly text: string;
}

const COMMAND = 'thread.message-append';
const PREVIEW_CHARACTERS = 120;

/** The beginning of a message, without half a character at its end. */
const previewOf = (words: string): string =>
  Array.from(words.slice(0, 2 * PREVIEW_CHARACTERS))
    .slice(0, PREVIEW_CHARACTERS)
    .join('');

/** The records of one message. They follow from its sender and request, so it is stored once. */
function idsOf({ actor, owner, threadId, requestId }: AppendThreadMessageInput) {
  const turnId = deriveEntityId('tu', [actor, owner.workspaceId, threadId, COMMAND, requestId]);
  return { threadId, turnId, itemId: deriveEntityId('it', ['thread-message', turnId]) };
}

export const threadMessageOperations = defineOwnerStorageOperations('History', {
  /**
   * Records a message in an idle Thread as a Turn that ends in the same transaction. The Turn names no
   * Agent, so nothing answers it and no reader takes it for the work of one.
   */
  append: {
    kind: 'write',
    op: 'history.thread.append-message',
    families: ['workspace'],
    lifecycleObjects: ['Turn', 'Item'],
    bindSubject: (input: AppendThreadMessageInput) => historyDbKey(input.owner),
    effects: (_ctx: StorageReadContext, input: AppendThreadMessageInput): LifecycleEffect[] => {
      const { turnId, itemId } = idsOf(input);
      return [
        { object: 'Turn', subjectKey: { id: turnId }, endsIn: ['Completed'] },
        { object: 'Item', subjectKey: { id: itemId }, endsIn: ['Complete'] },
      ];
    },
    validateInput: (payload: unknown): AppendThreadMessageInput => ({
      ...parseCommand(payload),
      threadId: text(payload, 'threadId'),
      text: text(payload, 'text'),
    }),
    authorize: authorizeHistoryCaller,
    validateOutput: (value: unknown) => value as ReturnType<typeof idsOf>,
    answer: {
      requested: (_ctx: StorageReadContext, input: AppendThreadMessageInput) => idsOf(input).turnId,
      key: ({ turnId }: ReturnType<typeof idsOf>) => turnId,
      project: (tx: StorageReadTx, input: AppendThreadMessageInput) => {
        visibleThread(tx, input, input.threadId);
        return idsOf(input);
      },
    },
    receipt: {
      mode: 'required',
      commandName: COMMAND,
      keyFromInput: (input: AppendThreadMessageInput) => ({
        requestId: input.requestId,
        scope: {
          actor: input.actor,
          workspaceId: input.owner.workspaceId,
          threadId: input.threadId,
        },
        semanticInput: { text: input.text },
        responseKind: 'turn',
        responseId: idsOf(input).turnId,
      }),
      authorizeReplay: authorizeHistoryCaller,
      checkPriorEffectOnMiss: (tx: StorageReadTx, input: AppendThreadMessageInput) => {
        const { turnId, itemId } = idsOf(input);
        if (!readTurnRow(tx, input.owner, turnId)) return 'never-happened';
        const entry = readItemEntry(tx, input.owner, itemId)?.entry;
        const stored = entry && 'value' in entry ? entry.value : null;
        return stored?.type === 'user-message' && stored.text === input.text
          ? { repeats: turnId }
          : 'key-used';
      },
    },
    handler: (ctx: StorageWriteContext, input: AppendThreadMessageInput): void => {
      const { now, tx } = ctx;
      const { actor, ingress, owner, text: words } = input;
      const { threadId, turnId, itemId } = idsOf(input);
      const writer = writerOf(ctx, input);
      createTurn(writer, visibleThread(tx, input, threadId), {
        turn: {
          id: turnId,
          owner,
          threadId,
          triggerActor: actor,
          triggerSource: { kind: 'user-input', summary: null },
          error: null,
          agentId: null,
          agentProfileId: null,
          configVersion: null,
          externallyInfluenced: ingress === 'remote-mcp',
          startedAt: now,
          completedAt: null,
          durationMs: null,
        },
        preview: previewOf(words),
        start: true,
        captureCoverage: null,
      });
      const message: Item = {
        id: itemId,
        owner,
        threadId,
        turnId,
        type: 'user-message',
        ingress: ingress ?? 'api',
        status: 'completed',
        actor,
        text: words,
        createdAt: now,
        completedAt: now,
      };
      endTurn(writer, turnId, { outcome: 'completed', completedAt: now, items: [message] });
      audit(ctx, input, COMMAND, threadId, 'Message recorded.', turnId);
    },
  },
});
