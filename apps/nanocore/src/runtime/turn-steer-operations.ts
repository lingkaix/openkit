import { isDeepStrictEqual } from 'node:util';
import {
  ActorRefSchema,
  deriveEntityId,
  type Item,
  ItemIdSchema,
  type UserMessageItemSchema,
} from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import type { z } from 'zod';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { commandInputHash } from '../storage/control-store-input.js';
import {
  defineOwnerStorageOperations,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteContext,
} from '../storage/core-write-operation-table.js';
import { agentMayRun } from '../storage/lifecycle-bindings-agents.js';
import type { LifecycleEffect } from '../storage/lifecycle-commit-p03.js';
import {
  StoredTaskSteerDeliveryV1Schema,
  StoredTaskSteerDispositionV1ReaderSchema,
  StoredTaskSteerDispositionV1Schema,
  type TaskSteerDelivery,
  type TaskSteerDisposition,
} from '../storage/retained-work-items-v1.js';
import { decodeStoredItem, readStoredItem, readStoredItemBody } from './history-events.js';
import { putItem } from './history-items.js';
import { authorizeHistoryCaller, historyDbKey } from './history-operations.js';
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
 * stored before anything reaches the Worker. Then it takes the exact command that carries it, also
 * before the Worker is contacted. It is sealed together with what became of the instruction. An Item
 * that has no such result, and that nobody delivers any more, is unknown; it still names the command.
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
  /** The command that carried it, or null when Core never chose one. It says nothing about arrival. */
  readonly delivery: TaskSteerDelivery | null;
}

/** The command that is about to carry an instruction. */
export type SteerCommand = Omit<TaskSteerDelivery, 'inputDigest'>;

/** The exact text of an instruction for its Worker, and its SHA-256. */
export interface SteerText {
  readonly text: string;
  readonly inputDigest: string;
}

type DispatchSteerInput = SteerInput & { readonly command: SteerCommand };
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
  const { steerDisposition, steerDelivery } = JSON.parse(readStoredItemBody(reader, row)) as {
    readonly steerDisposition?: unknown;
    readonly steerDelivery?: unknown;
  };
  const delivery =
    steerDelivery === undefined
      ? null
      : StoredTaskSteerDeliveryV1Schema.strip().parse(steerDelivery);
  if (steerDisposition === undefined) return { item, record: { itemId, result: null, delivery } };
  const { inputHash: _hash, ...result } =
    StoredTaskSteerDispositionV1ReaderSchema.parse(steerDisposition);
  return { item, record: { itemId, result, delivery } };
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

/** Requires that this Turn still runs, and that its Agent, its Task and its Goal still want it to. */
function requireRunningTurn(ctx: StorageReadContext, input: SteerInput): void {
  const { state, record } = visibleTurn(ctx.tx, input, input.turnId);
  if (state !== 'Running') refuse('steer_target_stale', 'steer-turn-state');
  if (agentMayRun(ctx.tx, input.turnId, input.threadId, record, ctx.generation))
    refuse('steer_target_stale', 'steer-turn-parents');
}

const deliveryOf = ({ command, text: input }: DispatchSteerInput): TaskSteerDelivery => ({
  ...command,
  inputDigest: sha256Hex(input),
});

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
      if (readSteer(ctx.tx, input)) return false;
      requireRunningTurn(ctx, input);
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
   * Gives the text to the command that is about to carry it, and stores that command first. It
   * decides again whether this person may still do so and whether this Turn still wants work, because
   * the instruction may have waited for a Worker that was out of reach. The same command can ask again.
   */
  dispatch: {
    ...common,
    kind: 'write',
    op: 'history.turn-steer.dispatch',
    lifecycleObjects: ['Item', 'Turn'],
    receipt: { mode: 'none' },
    validateInput: (payload: unknown): DispatchSteerInput => {
      const command = StoredTaskSteerDeliveryV1Schema.omit({ inputDigest: true }).safeParse(
        (payload as Partial<DispatchSteerInput>).command
      );
      if (!command.success) return refuse('invalid_request', 'steer-command');
      return { ...parseSteer(payload), command: command.data };
    },
    validateOutput: (value: unknown) => value as SteerText & { readonly itemId: string },
    answer: {
      requested: (_ctx: StorageReadContext, input: DispatchSteerInput) => steerItemId(input),
      key: ({ itemId }: { readonly itemId: string }) => itemId,
      project: (tx: StorageReadTx, input: DispatchSteerInput) => {
        const { itemId, delivery } = requireSteer(tx, input).record;
        if (!delivery) return refuse('recovery_required', 'steer-delivery');
        return { itemId, text: input.text, inputDigest: delivery.inputDigest };
      },
    },
    effects: ({ tx }: StorageReadContext, input: DispatchSteerInput): LifecycleEffect[] =>
      requireSteer(tx, input).record.delivery
        ? []
        : [{ object: 'Item', subjectKey: { id: steerItemId(input) }, endsIn: ['Open'] }],
    handler: (ctx: StorageWriteContext, input: DispatchSteerInput): boolean => {
      requireRunningTurn(ctx, input);
      const { item, record } = requireSteer(ctx.tx, input);
      const steerDelivery = deliveryOf(input);
      if (record.result || (record.delivery && !isDeepStrictEqual(record.delivery, steerDelivery)))
        refuse('steer_target_stale', 'steer-delivery');
      if (record.delivery) return false;
      const carried = { ...item, steerDelivery };
      putItem(writerOf(ctx, input), carried as Item);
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
      const { item, record } = requireSteer(ctx.tx, input);
      const sealed = {
        ...item,
        ...(record.delivery ? { steerDelivery: record.delivery } : {}),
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
