import { readRetainedV1, ThreadIdSchema, TurnIdSchema, WorkspaceIdSchema } from '@openkit/protocol';
import { z } from 'zod';
import { readActiveTurnRow, readItemEntry, readThreadRow } from '../history/history-records.js';
import { mayUseThreadForDestination } from '../history/source-lineage-read.js';
import {
  ANSWERS_NO_RECORD,
  defineOwnerStorageOperations,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteContext,
  type StorageWriteTx,
} from '../storage/core-write-operation-table.js';
import {
  authorizeWorkspaceCaller,
  mayReadThreadRecord,
  parseStorageCaller,
  type StorageCaller,
} from '../storage/storage-caller.js';
import {
  type AgentDeliveryReceipt,
  AgentDeliveryReceiptSchema,
  type AgentDeliveryRequest,
  AgentDeliveryRequestSchema,
  type AgentDeliveryStateSchema,
  agentDeliveryRequestDigest,
  agentDeliveryTextDigest,
} from './agent-delivery.js';

type DeliveryRow = {
  readonly schemaVersion: number;
  readonly occurrenceId: string;
  readonly requestDigest: string;
  readonly payloadJson: string;
};

function decodeDeliveryRow(row: DeliveryRow): AgentDeliveryReceipt {
  const receipt = readRetainedV1(row, () =>
    AgentDeliveryReceiptSchema.parse(JSON.parse(row.payloadJson))
  );
  if (
    receipt.occurrenceId !== row.occurrenceId ||
    agentDeliveryRequestDigest(receipt) !== row.requestDigest
  )
    throw new StorageOperationRefusalError('recovery_required');
  return receipt;
}

/** Resolve only the occurrences selected by the sender's current authorized projection. */
export function readAgentDeliveriesInTx(
  tx: StorageReadTx,
  occurrenceIds: readonly string[]
): ReadonlyMap<string, AgentDeliveryReceipt> {
  const rows = tx.all<DeliveryRow>(
    `SELECT schema_version AS schemaVersion, occurrence_id AS occurrenceId,
            request_digest AS requestDigest, payload_json AS payloadJson
     FROM agent_deliveries WHERE occurrence_id IN (SELECT value FROM json_each(?))`,
    JSON.stringify(occurrenceIds)
  );
  return new Map(rows.map((row) => [row.occurrenceId, decodeDeliveryRow(row)]));
}

/** Reads one durable agent delivery receipt by producer `occurrenceId`. */
export function readAgentDeliveryInTx(
  tx: StorageReadTx,
  occurrenceId: string
): AgentDeliveryReceipt | null {
  const row = tx.get<DeliveryRow>(
    `SELECT schema_version AS schemaVersion, occurrence_id AS occurrenceId,
            request_digest AS requestDigest, payload_json AS payloadJson
     FROM agent_deliveries WHERE occurrence_id = ?`,
    occurrenceId
  );
  return row ? decodeDeliveryRow(row) : null;
}

/** Resolve the actual receiving Turn and source audience at release, not at enqueue. */
function listQueuedAgentDeliveriesInTx(
  tx: StorageReadTx,
  {
    workspaceId,
    recipientThreadId,
    recipientTurnId,
    caller,
  }: {
    workspaceId: string;
    recipientThreadId: string;
    recipientTurnId: string;
    caller: StorageCaller;
  },
  generation: StorageReadContext['generation']
): AgentDeliveryReceipt[] {
  const owner = { kind: 'workspace' as const, workspaceId };
  const output = readThreadRow(tx, owner, recipientThreadId)?.thread;
  const turn = readActiveTurnRow(tx, owner, recipientThreadId)?.turn;
  if (
    !output ||
    !mayReadThreadRecord(output, caller) ||
    !turn?.agentId ||
    turn.id !== recipientTurnId
  )
    return [];
  return tx
    .all<DeliveryRow>(
      `SELECT schema_version AS schemaVersion, occurrence_id AS occurrenceId,
              request_digest AS requestDigest, payload_json AS payloadJson
       FROM agent_deliveries
       WHERE recipient_thread_id = ? AND state = 'queued'
       ORDER BY rowid`,
      recipientThreadId
    )
    .map(decodeDeliveryRow)
    .filter((entry) => {
      if (
        entry.workspaceId !== workspaceId ||
        entry.recipientThreadId !== recipientThreadId ||
        entry.recipientAgentId !== turn.agentId ||
        entry.expectedGeneration !== generation ||
        entry.state !== 'queued'
      )
        return false;
      const { ownerKind, targetId } = entry.authorizationRef;
      if (
        ownerKind !== 'work-item' ||
        entry.source.sourceRef !== `item:${targetId}` ||
        entry.contentRef !== entry.source.sourceRef
      )
        return false;
      const item = readItemEntry(tx, owner, targetId);
      const source = item && readThreadRow(tx, owner, item.threadId)?.thread;
      return !!source && mayUseThreadForDestination(source, caller, { output });
    });
}

/** Checks whether any receipt already recorded delivery for a logical `(sourceKind, sourceRef, recipientThreadId?)` pair. */
export function hasDeliveredForSourceInTx(
  tx: StorageReadTx,
  sourceKind: string,
  sourceRef: string
): boolean {
  return (
    tx.get(
      `SELECT 1 FROM agent_deliveries
       WHERE state = 'delivered'
         AND json_extract(payload_json, '$.source.kind') = ?
         AND json_extract(payload_json, '$.source.sourceRef') = ?`,
      sourceKind,
      sourceRef
    ) !== undefined
  );
}

/**
 * Records one idempotent agent delivery receipt in `agent_deliveries`.
 * Replays return the existing receipt when the canonical request digest matches; changed input
 * under the same `occurrenceId` refuses with `idempotency_key_conflict`.
 */
export function recordAgentDeliveryInTx(
  tx: StorageWriteTx,
  now: string,
  request: AgentDeliveryRequest,
  outcome: {
    readonly state: z.output<typeof AgentDeliveryStateSchema>;
    readonly deliveryMode?: 'immediate-steer' | 'next-input' | null;
    readonly recipientTurnId?: string | null;
    readonly consumedInputDigest?: string | null;
    readonly refusalReason?: string | null;
  }
): { readonly receipt: AgentDeliveryReceipt; readonly replayed: boolean } {
  const parsed = AgentDeliveryRequestSchema.parse(request);
  const digest = agentDeliveryRequestDigest(parsed);
  const existing = tx.get<DeliveryRow>(
    `SELECT schema_version AS schemaVersion, occurrence_id AS occurrenceId,
            request_digest AS requestDigest, payload_json AS payloadJson
     FROM agent_deliveries WHERE occurrence_id = ?`,
    parsed.occurrenceId
  );
  if (existing) {
    if (existing.requestDigest !== digest)
      throw new StorageOperationRefusalError('idempotency_key_conflict');
    return { receipt: decodeDeliveryRow(existing), replayed: true };
  }
  // A next-input receipt can only transition from the queue when its consumer confirms it.
  if (outcome.state === 'delivered') {
    const turn = readActiveTurnRow(
      tx,
      { kind: 'workspace', workspaceId: parsed.workspaceId },
      parsed.recipientThreadId
    )?.turn;
    if (
      outcome.deliveryMode !== 'immediate-steer' ||
      !turn ||
      turn.id !== outcome.recipientTurnId ||
      turn.agentId !== parsed.recipientAgentId
    )
      throw new StorageOperationRefusalError('revision_conflict');
  }
  const contentTextDigest = agentDeliveryTextDigest(parsed.contentText);
  const receipt = AgentDeliveryReceiptSchema.parse({
    occurrenceId: parsed.occurrenceId,
    workspaceId: parsed.workspaceId,
    recipientThreadId: parsed.recipientThreadId,
    recipientAgentId: parsed.recipientAgentId,
    expectedGeneration: parsed.expectedGeneration,
    source: parsed.source,
    contentRef: parsed.contentRef,
    contentDigest: parsed.contentDigest,
    contentTextDigest,
    untrustedContext: parsed.untrustedContext,
    authorizationRef: parsed.authorizationRef,
    state: outcome.state,
    deliveryMode: outcome.deliveryMode ?? (outcome.state === 'queued' ? 'next-input' : null),
    recipientTurnId: outcome.recipientTurnId ?? null,
    consumedInputDigest: outcome.consumedInputDigest ?? null,
    refusalReason: outcome.refusalReason ?? null,
    queuedContentText: outcome.state === 'queued' ? parsed.contentText : null,
    recordedAt: now,
    updatedAt: now,
  });
  tx.run(
    `INSERT INTO agent_deliveries(schema_version, occurrence_id, recipient_thread_id, state, request_digest, payload_json)
     VALUES(1, ?, ?, ?, ?, ?)`,
    receipt.occurrenceId,
    receipt.recipientThreadId,
    receipt.state,
    digest,
    JSON.stringify(receipt)
  );
  return { receipt, replayed: false };
}

/** Confirms the exact batch after Worker input consumption or the first model reply. */
function markAgentDeliveriesConsumedInTx(
  { tx, now, generation }: StorageWriteContext,
  input: z.output<typeof markConsumedInputSchema>
): null {
  // Additional messages may have arrived during the model call. Only the submitted batch was read.
  const requested = new Set(input.occurrenceIds);
  const released = listQueuedAgentDeliveriesInTx(tx, input, generation).filter((entry) =>
    requested.has(entry.occurrenceId)
  );
  if (
    released.length !== input.occurrenceIds.length ||
    released.some((entry, index) => entry.occurrenceId !== input.occurrenceIds[index])
  )
    throw new StorageOperationRefusalError('revision_conflict');
  for (const existing of released) {
    const { occurrenceId } = existing;
    const next = AgentDeliveryReceiptSchema.parse({
      ...existing,
      state: 'delivered',
      deliveryMode: 'next-input',
      recipientTurnId: input.recipientTurnId,
      consumedInputDigest: input.consumedInputDigest,
      queuedContentText: null,
      updatedAt: now,
    });
    tx.run(
      `UPDATE agent_deliveries SET state = 'delivered', payload_json = ? WHERE occurrence_id = ? AND state = 'queued'`,
      JSON.stringify(next),
      occurrenceId
    );
  }
  return null;
}

/** Transitions a queued delivery to refused when fresh authorization fails or the recipient stops before consuming. */
export function markAgentDeliveryRefusedInTx(
  tx: StorageWriteTx,
  now: string,
  occurrenceId: string,
  reason: string
): AgentDeliveryReceipt | null {
  const existing = readAgentDeliveryInTx(tx, occurrenceId);
  if (!existing || existing.state !== 'queued') return existing;
  const next = AgentDeliveryReceiptSchema.parse({
    ...existing,
    state: 'refused',
    deliveryMode: null,
    recipientTurnId: null,
    consumedInputDigest: null,
    refusalReason: reason,
    queuedContentText: null,
    updatedAt: now,
  });
  tx.run(
    `UPDATE agent_deliveries SET state = 'refused', payload_json = ? WHERE occurrence_id = ? AND state = 'queued'`,
    JSON.stringify(next),
    occurrenceId
  );
  return next;
}

/**
 * Re-binds an unconsumed queued delivery to a new active holder Thread/Agent after role handoff,
 * preserving the single stable `occurrenceId` so a mention is delivered once across handoffs.
 */
export function rebindQueuedAgentDeliveryInTx(
  tx: StorageWriteTx,
  now: string,
  occurrenceId: string,
  nextRecipient: {
    readonly recipientThreadId: string;
    readonly recipientAgentId: string;
    readonly expectedGeneration: number;
  }
): AgentDeliveryReceipt | null {
  const existing = readAgentDeliveryInTx(tx, occurrenceId);
  if (!existing || existing.state !== 'queued') return existing;
  const next = AgentDeliveryReceiptSchema.parse({
    ...existing,
    recipientThreadId: nextRecipient.recipientThreadId,
    recipientAgentId: nextRecipient.recipientAgentId,
    expectedGeneration: nextRecipient.expectedGeneration,
    updatedAt: now,
  });
  const nextDigest = agentDeliveryRequestDigest(next);
  tx.run(
    `UPDATE agent_deliveries
     SET recipient_thread_id = ?, request_digest = ?, payload_json = ?
     WHERE occurrence_id = ? AND state = 'queued'`,
    next.recipientThreadId,
    nextDigest,
    JSON.stringify(next),
    occurrenceId
  );
  return next;
}

const callerSchema = z.unknown().transform(parseStorageCaller);

const recordInputSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  caller: callerSchema,
  request: AgentDeliveryRequestSchema,
  state: z.enum(['delivered', 'queued', 'refused', 'unknown']),
  deliveryMode: z.enum(['immediate-steer', 'next-input']).nullable().optional(),
  recipientTurnId: TurnIdSchema.nullable().optional(),
  consumedInputDigest: z
    .string()
    .regex(/^sha256:[a-f0-9]{64}$/)
    .nullable()
    .optional(),
  refusalReason: z.string().min(1).max(1_000).nullable().optional(),
});

const readInputSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  caller: callerSchema,
  occurrenceId: z.string().min(1).max(256),
});

const listQueuedInputSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  caller: callerSchema,
  recipientThreadId: ThreadIdSchema,
  recipientTurnId: TurnIdSchema,
});

const markConsumedInputSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  caller: callerSchema,
  recipientThreadId: ThreadIdSchema,
  recipientTurnId: TurnIdSchema,
  occurrenceIds: z.array(z.string().min(1).max(256)).min(1),
  consumedInputDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
});

export const agentDeliveryOperations = defineOwnerStorageOperations('History', {
  record: {
    kind: 'write',
    op: 'history.agent-delivery.record',
    families: ['workspace'],
    receipt: { mode: 'none' },
    answer: {
      requested: (_ctx, input: z.output<typeof recordInputSchema>) => input.request.occurrenceId,
      key: (out: { receipt: AgentDeliveryReceipt }) => out.receipt.occurrenceId,
    },
    bindSubject: (input: z.output<typeof recordInputSchema>) => `workspace:${input.workspaceId}`,
    validateInput: (payload: unknown) => recordInputSchema.parse(payload),
    validateOutput: (value: unknown) =>
      z.strictObject({ receipt: AgentDeliveryReceiptSchema, replayed: z.boolean() }).parse(value),
    authorize: (ctx: StorageReadContext, input: z.output<typeof recordInputSchema>) =>
      authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    handler: (ctx: StorageWriteContext, input: z.output<typeof recordInputSchema>) => {
      if (input.caller.kind !== 'core') throw new StorageOperationRefusalError('forbidden');
      if (
        input.workspaceId !== input.request.workspaceId ||
        input.request.expectedGeneration !== ctx.generation
      )
        throw new StorageOperationRefusalError('revision_conflict');
      return recordAgentDeliveryInTx(ctx.tx, ctx.now, input.request, {
        state: input.state,
        deliveryMode: input.deliveryMode ?? null,
        recipientTurnId: input.recipientTurnId ?? null,
        consumedInputDigest: input.consumedInputDigest ?? null,
        refusalReason: input.refusalReason ?? null,
      });
    },
  },
  read: {
    kind: 'read',
    op: 'history.agent-delivery.read',
    families: ['workspace'],
    bindSubject: (input: z.output<typeof readInputSchema>) => `workspace:${input.workspaceId}`,
    validateInput: (payload: unknown) => readInputSchema.parse(payload),
    validateOutput: (value: unknown) => AgentDeliveryReceiptSchema.nullable().parse(value),
    authorize: (ctx: StorageReadContext, input: z.output<typeof readInputSchema>) =>
      authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    handler: (ctx: StorageReadContext, input: z.output<typeof readInputSchema>) => {
      if (input.caller.kind !== 'core') throw new StorageOperationRefusalError('forbidden');
      return readAgentDeliveryInTx(ctx.tx, input.occurrenceId);
    },
  },
  listQueued: {
    kind: 'read',
    op: 'history.agent-delivery.list-queued',
    families: ['workspace'],
    bindSubject: (input: z.output<typeof listQueuedInputSchema>) =>
      `workspace:${input.workspaceId}`,
    validateInput: (payload: unknown) => listQueuedInputSchema.parse(payload),
    validateOutput: (value: unknown) => z.array(AgentDeliveryReceiptSchema).parse(value),
    authorize: (ctx: StorageReadContext, input: z.output<typeof listQueuedInputSchema>) =>
      authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    handler: (ctx: StorageReadContext, input: z.output<typeof listQueuedInputSchema>) =>
      listQueuedAgentDeliveriesInTx(ctx.tx, input, ctx.generation),
  },
  markConsumed: {
    kind: 'write',
    op: 'history.agent-delivery.mark-consumed',
    families: ['workspace'],
    receipt: { mode: 'none' },
    answer: ANSWERS_NO_RECORD,
    bindSubject: (input: z.output<typeof markConsumedInputSchema>) =>
      `workspace:${input.workspaceId}`,
    validateInput: (payload: unknown) => markConsumedInputSchema.parse(payload),
    validateOutput: (value: unknown) => z.null().parse(value),
    authorize: (ctx: StorageReadContext, input: z.output<typeof markConsumedInputSchema>) =>
      authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    handler: (ctx: StorageWriteContext, input: z.output<typeof markConsumedInputSchema>) =>
      markAgentDeliveriesConsumedInTx(ctx, input),
  },
});
