import { isAbsolute } from 'node:path';
import { type Item, ItemSchema, type Thread, ThreadSchema, TurnSchema } from '@openkit/protocol';
import {
  defineOwnerStorageOperations,
  type StorageAnswerSource,
  type StorageAuthorityDecision,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteContext,
} from '../storage/core-write-operation-table.js';
import type { LifecycleEffect } from '../storage/lifecycle-commit-p03.js';
import { mayReadThreadRecord, type StorageCaller } from '../storage/storage-caller.js';
import {
  type HistoryWriter,
  isRecordedItem,
  putItems,
  refuseHistoryConflict,
} from './history-items.js';
import {
  authorizeHistoryCaller,
  type HistoryRequest,
  historyDbKey,
  parseHistoryRequest,
} from './history-operations.js';
import {
  type RetainedTurnEvent,
  readThreadRow,
  readTurnRow,
  type ThreadRow,
  type TurnMetadata,
  type TurnRow,
} from './history-records.js';
import {
  appendTurnEvents,
  cancelTurn,
  cancelTurnEffects,
  createThread,
  createTurn,
  endTurn,
  endTurnEffects,
  isEndedTurn,
  itemEffects,
  startTurn,
  type ThreadFacts,
  type TurnEnding,
  type TurnEventInput,
  type TurnFacts,
  updateThread,
  updateTurnFacts,
} from './history-turns.js';

/** A History write also names the directory that holds the owner's large bodies. */
interface HistoryWriteRequest extends HistoryRequest {
  readonly contentRoot: string;
}

/** The Turn after a write, with the events that the write appended. */
export interface TurnWritten {
  readonly turn: TurnMetadata;
  readonly events: readonly RetainedTurnEvent[];
}

function refuse(code: 'invalid_request' | 'forbidden' | 'not_found', check: string): never {
  throw new StorageOperationRefusalError(code, {
    owner: 'History',
    check,
    stage: code === 'invalid_request' ? 'validate' : 'load',
  });
}

/** Runs a field's schema and reports a mismatch as an invalid request, not as a storage failure. */
function parsed<T>(check: string, read: () => T): T {
  try {
    return read();
  } catch {
    return refuse('invalid_request', check);
  }
}

function parseWriteRequest(payload: unknown): HistoryWriteRequest {
  const contentRoot = (payload as { contentRoot?: unknown } | null)?.contentRoot;
  if (typeof contentRoot !== 'string' || !isAbsolute(contentRoot)) {
    refuse('invalid_request', 'content-root');
  }
  return { ...parseHistoryRequest(payload), contentRoot };
}

function writerOf(ctx: StorageWriteContext, input: HistoryWriteRequest): HistoryWriter {
  return { tx: ctx.tx, owner: input.owner, contentRoot: input.contentRoot, now: ctx.now };
}

function requireVisibleThread(
  ctx: StorageWriteContext,
  input: HistoryRequest,
  threadId: string
): ThreadRow {
  const row = readThreadRow(ctx.tx, input.owner, threadId);
  return row && mayReadThreadRecord(row.thread, input.caller) ? row : refuse('not_found', 'thread');
}

function requireVisibleTurn(
  ctx: StorageWriteContext,
  input: HistoryRequest,
  turnId: string
): TurnRow {
  const row = readTurnRow(ctx.tx, input.owner, turnId) ?? refuse('not_found', 'turn');
  requireVisibleThread(ctx, input, row.turn.threadId);
  return row;
}

/** Answers with the named Turn as stored, and with the events that the write appended to it. */
const turnAnswer = {
  requested: (_ctx: StorageReadContext, input: { readonly turnId: string }) => input.turnId,
  key: (result: TurnWritten) => result.turn.id,
  project: (
    tx: StorageReadTx,
    input: HistoryWriteRequest & { readonly turnId: string },
    { written }: StorageAnswerSource<readonly RetainedTurnEvent[]>
  ): TurnWritten => {
    if (written.some((event) => event.turnId !== input.turnId)) refuse('not_found', 'turn-event');
    return { turn: storedTurn(tx, input, input.turnId), events: written };
  },
};

function storedTurn(tx: StorageReadTx, input: HistoryRequest, turnId: string): TurnMetadata {
  return (readTurnRow(tx, input.owner, turnId) ?? refuse('not_found', 'turn')).turn;
}

/** Only Core records what an executor produced; a person submits, stops and answers. */
function authorizeCore(request: HistoryRequest): StorageAuthorityDecision<StorageCaller> {
  return request.caller.kind === 'core'
    ? { allowed: true, grant: request.caller }
    : { allowed: false, refusal: 'forbidden' };
}

const shared = {
  kind: 'write' as const,
  families: ['workspace', 'core'] as const,
  bindSubject: (request: HistoryWriteRequest) => historyDbKey(request.owner),
  receipt: { mode: 'none' as const },
};

interface CreateTurnInput extends HistoryWriteRequest {
  readonly turn: Omit<TurnMetadata, 'status'>;
  readonly preview: string;
  readonly start: boolean;
  readonly captureCoverage: TurnRow['stored']['captureCoverage'] | null;
}

interface RecordTurnInput extends HistoryWriteRequest {
  readonly turnId: string;
  readonly start: boolean;
  readonly facts: TurnFacts;
  readonly items: readonly Item[];
  readonly events: readonly TurnEventInput[];
}

function text(payload: unknown, field: string): string {
  const value = (payload as Record<string, unknown>)[field];
  return typeof value === 'string' && value.length > 0 ? value : refuse('invalid_request', field);
}

/** History writes. Each one decides on the records that it reads in its own transaction. */
export const historyWriteOperations = defineOwnerStorageOperations('History', {
  threadCreate: {
    ...shared,
    op: 'history.thread.create',
    validateInput: (payload: unknown) => ({
      ...parseWriteRequest(payload),
      thread: parsed('thread', () => ThreadSchema.parse((payload as { thread?: unknown }).thread)),
    }),
    authorize: authorizeHistoryCaller,
    validateOutput: (value: unknown) => value as Thread,
    answer: {
      requested: (_ctx: StorageReadContext, input: { readonly thread: Thread }) => input.thread.id,
      key: (thread: Thread) => thread.id,
    },
    handler: (
      ctx: StorageWriteContext,
      input: HistoryWriteRequest & { readonly thread: Thread }
    ): Thread => {
      const { thread, caller } = input;
      if (
        caller.kind === 'user' &&
        thread.visibility === 'private' &&
        thread.privateOwnerUserId !== caller.userId
      ) {
        refuse('forbidden', 'private-owner');
      }
      return createThread(writerOf(ctx, input), thread);
    },
  },
  threadUpdate: {
    ...shared,
    op: 'history.thread.update',
    validateInput: (payload: unknown) => ({
      ...parseWriteRequest(payload),
      threadId: text(payload, 'threadId'),
      facts: (payload as { facts: ThreadFacts }).facts,
    }),
    authorize: authorizeHistoryCaller,
    validateOutput: (value: unknown) => value as Thread,
    answer: {
      requested: (_ctx: StorageReadContext, input: { readonly threadId: string }) => input.threadId,
      key: (thread: Thread) => thread.id,
    },
    handler: (
      ctx: StorageWriteContext,
      input: HistoryWriteRequest & { readonly threadId: string; readonly facts: ThreadFacts }
    ): Thread =>
      updateThread(
        writerOf(ctx, input),
        requireVisibleThread(ctx, input, input.threadId),
        input.facts
      ),
  },
  turnCreate: {
    ...shared,
    op: 'history.turn.create',
    lifecycleObjects: ['Turn'],
    effects: (ctx: StorageReadContext, input: CreateTurnInput): LifecycleEffect[] => {
      const existing = readTurnRow(ctx.tx, input.owner, input.turn.id);
      const subjectKey = { id: input.turn.id };
      return existing
        ? [{ object: 'Turn', subjectKey, endsIn: [existing.state], optional: true }]
        : [{ object: 'Turn', subjectKey, endsIn: [input.start ? 'Running' : 'Queued'] }];
    },
    validateInput: (payload: unknown): CreateTurnInput => {
      const input = payload as CreateTurnInput;
      const {
        status: _status,
        items: _items,
        ...turn
      } = parsed('turn', () => TurnSchema.parse({ ...input.turn, items: [], status: 'pending' }));
      return {
        ...parseWriteRequest(payload),
        turn,
        preview: text(payload, 'preview'),
        start: input.start === true,
        captureCoverage: input.captureCoverage ?? null,
      };
    },
    authorize: authorizeHistoryCaller,
    validateOutput: (value: unknown) => value as TurnWritten,
    answer: {
      requested: (_ctx: StorageReadContext, input: CreateTurnInput) => input.turn.id,
      key: (result: TurnWritten) => result.turn.id,
      project: (tx: StorageReadTx, input: CreateTurnInput): TurnWritten => ({
        turn: storedTurn(tx, input, input.turn.id),
        events: [],
      }),
    },
    handler: (ctx: StorageWriteContext, input: CreateTurnInput): void => {
      const { turn, caller } = input;
      if (
        caller.kind === 'user' &&
        (turn.triggerActor.kind !== 'user' || turn.triggerActor.id !== caller.userId)
      ) {
        refuse('forbidden', 'trigger-actor');
      }
      const thread = requireVisibleThread(ctx, input, turn.threadId);
      const existing = readTurnRow(ctx.tx, input.owner, turn.id);
      if (existing) {
        if (existing.turn.threadId !== turn.threadId) refuseHistoryConflict('turn-identity');
        return;
      }
      createTurn(writerOf(ctx, input), thread, input);
    },
  },
  turnRecord: {
    ...shared,
    op: 'history.turn.record',
    lifecycleObjects: ['Turn', 'Item'],
    effects: (ctx: StorageReadContext, input: RecordTurnInput): LifecycleEffect[] => {
      const turn = readTurnRow(ctx.tx, input.owner, input.turnId);
      if (!turn) return [];
      return [
        {
          object: 'Turn',
          subjectKey: { id: input.turnId },
          endsIn: [input.start ? 'Running' : turn.state],
          // Received Items may also mark the Turn's source as external.
          optional: Object.keys(input.facts).length === 0,
        },
        ...itemEffects(ctx.tx, input.items),
      ];
    },
    validateInput: (payload: unknown): RecordTurnInput => {
      const input = payload as Partial<RecordTurnInput>;
      return {
        ...parseWriteRequest(payload),
        turnId: text(payload, 'turnId'),
        start: input.start === true,
        facts: input.facts ?? {},
        items: parsed('items', () => (input.items ?? []).map((item) => ItemSchema.parse(item))),
        events: input.events ?? [],
      };
    },
    authorize: (_ctx: unknown, input: RecordTurnInput) => authorizeCore(input),
    validateOutput: (value: unknown) => value as TurnWritten,
    answer: turnAnswer,
    handler: (ctx: StorageWriteContext, input: RecordTurnInput): readonly RetainedTurnEvent[] => {
      const writer = writerOf(ctx, input);
      const { turn, state } = requireVisibleTurn(ctx, input, input.turnId);
      const hasFacts = Object.keys(input.facts).length > 0;
      if (isEndedTurn(state)) {
        // An ended Turn is closed. Only a repeat of what it already holds is not a new write.
        const repeated =
          !input.start &&
          !hasFacts &&
          input.events.length === 0 &&
          input.items.every((item) => item.turnId === turn.id && isRecordedItem(ctx.tx, item));
        return repeated ? [] : refuseHistoryConflict('turn-ended');
      }
      if (input.start) startTurn(writer, turn.id);
      if (hasFacts) updateTurnFacts(writer, turn.id, input.facts);
      putItems(writer, turn.id, input.items);
      return appendTurnEvents(writer, turn.id, turn.threadId, input.events);
    },
  },
  turnCancel: {
    ...shared,
    op: 'history.turn.cancel',
    lifecycleObjects: ['Turn', 'Item', 'Gate'],
    effects: (
      ctx: StorageReadContext,
      input: HistoryWriteRequest & {
        readonly turnId: string;
        readonly outcome: 'cancelled' | 'interrupted';
      }
    ): LifecycleEffect[] =>
      cancelTurnEffects({ ...input, tx: ctx.tx }, input.turnId, input.outcome),
    validateInput: (payload: unknown) => {
      const input = payload as { outcome?: unknown; requestId?: string | null };
      return {
        ...parseWriteRequest(payload),
        turnId: text(payload, 'turnId'),
        outcome:
          input.outcome === 'interrupted' ? ('interrupted' as const) : ('cancelled' as const),
        abortDeadlineAt: text(payload, 'abortDeadlineAt'),
        requestId: input.requestId ?? null,
      };
    },
    authorize: authorizeHistoryCaller,
    validateOutput: (value: unknown) => value as TurnWritten,
    answer: turnAnswer,
    handler: (
      ctx: StorageWriteContext,
      input: HistoryWriteRequest & {
        readonly turnId: string;
        readonly outcome: 'cancelled' | 'interrupted';
        readonly abortDeadlineAt: string;
        readonly requestId: string | null;
      }
    ): readonly RetainedTurnEvent[] => {
      requireVisibleTurn(ctx, input, input.turnId);
      return cancelTurn(writerOf(ctx, input), input.turnId, input);
    },
  },
  turnEnd: {
    ...shared,
    op: 'history.turn.end',
    lifecycleObjects: ['Turn', 'Item', 'Gate'],
    effects: (
      ctx: StorageReadContext,
      input: HistoryWriteRequest & { readonly turnId: string; readonly ending: TurnEnding }
    ): LifecycleEffect[] => endTurnEffects({ ...input, tx: ctx.tx }, input.turnId, input.ending),
    validateInput: (payload: unknown) => {
      const { ending } = payload as { ending: TurnEnding };
      if (!['completed', 'failed', 'cancelled', 'interrupted'].includes(ending?.outcome)) {
        refuse('invalid_request', 'outcome');
      }
      // What is unfinished goes through `recordTurn`; the ending seals it with an unknown outcome.
      if (ending.items?.some((item) => item.status === 'in_progress')) {
        refuse('invalid_request', 'open-item');
      }
      return {
        ...parseWriteRequest(payload),
        turnId: text(payload, 'turnId'),
        ending: {
          ...ending,
          items: parsed('items', () => (ending.items ?? []).map((item) => ItemSchema.parse(item))),
        },
      };
    },
    authorize: (_ctx: unknown, input: HistoryRequest) => authorizeCore(input),
    validateOutput: (value: unknown) => value as TurnWritten,
    answer: turnAnswer,
    handler: (
      ctx: StorageWriteContext,
      input: HistoryWriteRequest & { readonly turnId: string; readonly ending: TurnEnding }
    ): readonly RetainedTurnEvent[] => {
      requireVisibleTurn(ctx, input, input.turnId);
      return endTurn(writerOf(ctx, input), input.turnId, input.ending);
    },
  },
});
