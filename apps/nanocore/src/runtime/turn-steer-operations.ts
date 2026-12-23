import {
  ActorRefSchema,
  deriveEntityId,
  type Item,
  ItemIdSchema,
  type UserMessageItemSchema,
} from '@openkit/protocol';
import type { z } from 'zod';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { commandInputHash } from '../storage/control-store-input.js';
import {
  defineOwnerStorageOperations,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteContext,
} from '../storage/core-write-operation-table.js';
import type { LifecycleEffect } from '../storage/lifecycle-commit-p03.js';
import {
  StoredTaskSteerDispositionV1ReaderSchema,
  StoredTaskSteerDispositionV1Schema,
  type TaskSteerDisposition,
} from '../storage/retained-work-items-v1.js';
import { decodeStoredItem, readStoredItem, readStoredItemBody } from './history-events.js';
import { putItem } from './history-items.js';
import { authorizeHistoryCaller, historyDbKey } from './history-operations.js';
import type { TurnRow } from './history-records.js';
import {
  parseCommand,
  refuse,
  type ThreadCommandRequest,
  text,
  writerOf,
} from './thread-command-operations.js';
import { visibleTurn } from './turn-command-operations.js';

/*
 * An instruction that a person sends into a running Worker Turn.
 *
 * One Item of the Turn holds it. The Item is open while the instruction is on its way, and it is
 * stored before anything reaches the Worker. It is sealed together with what became of the
 * instruction. An Item that has no such result, and that nobody delivers any more, is unknown.
 */

/** What identifies one instruction, and what it says. */
export interface SteerInput extends ThreadCommandRequest {
  readonly threadId: string;
  readonly turnId: string;
  readonly text: string;
}

/** What became of an instruction, as its Item keeps it. */
export type SteerResult = Omit<TaskSteerDisposition, 'inputHash'>;

export interface SteerRecord {
  readonly itemId: string;
  /** Null while the instruction is on its way, and for ever when its delivery was cut off. */
  readonly result: SteerResult | null;
}

type SettleSteerInput = SteerInput & { readonly result: SteerResult };

/** The Item of an instruction. It follows from the request only, so changed text finds the same Item. */
export function steerItemId({
  actor,
  owner,
  threadId,
  requestId,
}: Pick<SteerInput, 'actor' | 'owner' | 'threadId' | 'requestId'>): string {
  return deriveEntityId('it', {
    command: 'task.steer',
    actorId: actor.id,
    workspaceId: owner.workspaceId,
    threadId,
    requestId,
  });
}

/** Tells a repeat of an instruction from another one with the same request id. */
const steerInputHash = ({ owner, threadId, turnId, text: input }: SteerInput): string =>
  commandInputHash({ workspaceId: owner.workspaceId, threadId, turnId, input });

/** The Item of this request, or null when there is none. Another instruction under its id is refused. */
function readSteer(
  tx: StorageReadTx,
  input: SteerInput
): { readonly item: Item; readonly record: SteerRecord } | null {
  const itemId = steerItemId(input);
  const row = readStoredItem(tx, itemId);
  if (!row) return null;
  const reader = { tx, owner: input.owner, contentRoot: input.contentRoot };
  const item = decodeStoredItem(reader, row);
  if (item.type !== 'user-message' || item.turnId !== input.turnId || item.text !== input.text)
    return refuse('idempotency_key_conflict', 'steer-input');
  const { steerDisposition } = JSON.parse(readStoredItemBody(reader, row)) as {
    readonly steerDisposition?: unknown;
  };
  if (steerDisposition === undefined) return { item, record: { itemId, result: null } };
  const { inputHash: _hash, ...result } =
    StoredTaskSteerDispositionV1ReaderSchema.parse(steerDisposition);
  return { item, record: { itemId, result } };
}

const requireSteer = (tx: StorageReadTx, input: SteerInput) =>
  readSteer(tx, input) ?? refuse('not_found', 'steer-item');

function parseSteer(payload: unknown): SteerInput {
  const request = parseCommand(payload);
  if (request.actor.kind !== 'user') refuse('invalid_request', 'actor');
  return {
    ...request,
    threadId: text(payload, 'threadId'),
    turnId: text(payload, 'turnId'),
    text: text(payload, 'text'),
  };
}

const sealedAs = ({ disposition }: SteerResult) =>
  disposition === 'accepted' ? 'completed' : 'failed';

const common = {
  families: ['workspace'],
  bindSubject: (input: SteerInput) => historyDbKey(input.owner),
  authorize: authorizeHistoryCaller,
} as const;

export const turnSteerOperations = defineOwnerStorageOperations('History', {
  /** What is known about an instruction. Null when its request is new. */
  find: {
    ...common,
    kind: 'read',
    op: 'history.turn-steer.find',
    validateInput: parseSteer,
    validateOutput: (value: unknown) => value as SteerRecord | null,
    handler: ({ tx }: StorageReadContext, input: SteerInput): SteerRecord | null => {
      visibleTurn(tx, input, input.turnId);
      return readSteer(tx, input)?.record ?? null;
    },
  },
  /**
   * Stores a new instruction before anything is sent. The answer tells whether this call stored it:
   * only then may the caller send it.
   */
  open: {
    ...common,
    kind: 'write',
    op: 'history.turn-steer.open',
    lifecycleObjects: ['Item', 'Turn'],
    receipt: { mode: 'none' },
    validateInput: parseSteer,
    validateOutput: (value: unknown) => value as { itemId: string; isNew: boolean },
    answer: {
      requested: (_ctx: StorageReadContext, input: SteerInput) => steerItemId(input),
      key: ({ itemId }: { itemId: string; isNew: boolean }) => itemId,
      project: (
        tx: StorageReadTx,
        input: SteerInput,
        { written }: { readonly written: boolean }
      ) => ({ itemId: requireSteer(tx, input).record.itemId, isNew: written }),
    },
    effects: ({ tx }: StorageReadContext, input: SteerInput): LifecycleEffect[] =>
      readSteer(tx, input)
        ? []
        : [{ object: 'Item', subjectKey: { id: steerItemId(input) }, endsIn: ['Open'] }],
    handler: (ctx: StorageWriteContext, input: SteerInput): boolean => {
      const row: TurnRow = visibleTurn(ctx.tx, input, input.turnId);
      if (readSteer(ctx.tx, input)) return false;
      if (row.state !== 'Running') refuse('steer_target_stale', 'steer-turn-state');
      const { owner, threadId, turnId, actor, requestId } = input;
      const message: z.infer<typeof UserMessageItemSchema> = {
        id: ItemIdSchema.parse(steerItemId(input)),
        owner,
        threadId,
        turnId,
        type: 'user-message',
        ingress: 'api',
        status: 'in_progress',
        actor,
        text: input.text,
        createdAt: ctx.now,
        completedAt: null,
        causationId: `task.steer:${requestId}`,
      };
      putItem(writerOf(ctx, input), message as Item);
      return true;
    },
  },
  /**
   * Records what became of an instruction, once. Execution knows it, so Core writes it: a person who
   * lost access in the meantime changes nothing about what the Worker took.
   */
  settle: {
    ...common,
    kind: 'write',
    op: 'history.turn-steer.settle',
    lifecycleObjects: ['Item', 'Turn'],
    authorize: (_ctx: StorageReadContext, { caller }: SettleSteerInput) =>
      caller.kind === 'core'
        ? { allowed: true as const, grant: caller }
        : { allowed: false as const, refusal: 'forbidden' as const },
    validateInput: (payload: unknown): SettleSteerInput => {
      const result = StoredTaskSteerDispositionV1Schema.omit({ inputHash: true }).safeParse(
        (payload as Partial<SettleSteerInput>).result
      );
      if (!result.success) return refuse('invalid_request', 'steer-result');
      return { ...parseSteer(payload), result: result.data };
    },
    validateOutput: (value: unknown) => value as SteerRecord,
    answer: {
      requested: (_ctx: StorageReadContext, input: SettleSteerInput) => steerItemId(input),
      key: ({ itemId }: SteerRecord) => itemId,
      project: (tx: StorageReadTx, input: SettleSteerInput) => requireSteer(tx, input).record,
    },
    receipt: {
      mode: 'required',
      commandName: 'task.steer',
      keyFromInput: ({ requestId, owner, actor, threadId, turnId, text }: SettleSteerInput) => ({
        requestId,
        scope: { workspaceId: owner.workspaceId, threadId, actorId: actor.id },
        semanticInput: { turnId, input: text },
        responseKind: 'item',
        responseId: steerItemId({ actor, owner, threadId, requestId }),
      }),
      authorizeReplay: authorizeHistoryCaller,
      // The Item itself keeps the result, also after its receipt has expired.
      checkPriorEffectOnMiss: (tx: StorageReadTx, input: SettleSteerInput) => {
        const known = readSteer(tx, input)?.record;
        return known?.result ? { repeats: known.itemId } : 'never-happened';
      },
    },
    effects: (_ctx: StorageReadContext, input: SettleSteerInput): LifecycleEffect[] => [
      {
        object: 'Item',
        subjectKey: { id: steerItemId(input) },
        endsIn: [sealedAs(input.result) === 'completed' ? 'Complete' : 'Incomplete'],
      },
    ],
    handler: (ctx: StorageWriteContext, input: SettleSteerInput): void => {
      const { result, owner, threadId, turnId, requestId, actor, authentication } = input;
      const { item } = requireSteer(ctx.tx, input);
      const sealed = {
        ...item,
        status: sealedAs(result),
        completedAt: ctx.now,
        steerDisposition: { inputHash: steerInputHash(input), ...result },
      };
      putItem(writerOf(ctx, input), sealed as Item);
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          workspaceId: owner.workspaceId,
          threadId,
          turnId,
          itemId: item.id,
          requestId,
          actor: ActorRefSchema.parse(actor),
          ...(authentication ? { authentication } : {}),
          category: 'command',
          action: 'task.steer',
          resource: `turn:${turnId}`,
          outcome: result.disposition === 'accepted' ? 'succeeded' : 'failed',
          summary: `Instruction to a running Worker: ${result.disposition}.`,
          now: new Date(ctx.now),
        })
      );
    },
  },
});
