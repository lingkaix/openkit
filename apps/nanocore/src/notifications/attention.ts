import { randomUUID } from 'node:crypto';
import { canonicalIdentifierName, RequestIdSchema } from '@openkit/protocol';
import { z } from 'zod';
import { authorizePerson, selected } from '../channels/discord-storage.js';
import {
  ANSWERS_NO_RECORD,
  defineOwnerStorageOperations,
  StorageOperationRefusalError,
  type StorageReadTx,
  type StorageWriteContext,
} from '../storage/core-write-operation-table.js';
import { parseStorageCaller } from '../storage/storage-caller.js';
import { AttentionDeliverySchema, RowSchema, SourceSchema } from './attention-codecs.js';

export type AttentionDelivery = z.output<typeof AttentionDeliverySchema>;

const SELECT = `SELECT a.id, a.workspace_id AS workspaceId, a.thread_id AS threadId,
  a.source_kind AS sourceKind, a.request_id AS requestId, a.recipient_user_id AS recipientUserId,
  a.channel, a.created_at AS createdAt, t.id AS attemptId, t.channel AS attemptChannel,
  t.status, t.failure_code AS failureCode, t.started_at AS startedAt, t.finished_at AS finishedAt,
  EXISTS (SELECT 1 FROM notification_delivery_attempts p WHERE p.attention_id = a.id
    AND (p.channel != a.channel OR (p.id < t.id AND (p.status != 'failed-no-send'
      OR p.finished_at IS NULL OR p.failure_code IS NULL
      OR p.failure_code NOT IN ('authority-unavailable', 'transport-refused'))))) AS invalidHistory
  FROM notification_attention a LEFT JOIN notification_delivery_attempts t
  ON t.id = (SELECT MAX(id) FROM notification_delivery_attempts WHERE attention_id = a.id)`;

function decode(value: unknown): AttentionDelivery {
  const parsed = RowSchema.safeParse(value);
  if (
    !parsed.success ||
    parsed.data.invalidHistory !== 0 ||
    parsed.data.channel !== parsed.data.attemptChannel
  )
    throw new StorageOperationRefusalError('recovery_required');
  const {
    id,
    workspaceId,
    threadId,
    requestId,
    sourceKind,
    recipientUserId,
    channel,
    createdAt,
    attemptId,
    status,
    startedAt,
    finishedAt,
    failureCode,
  } = parsed.data;
  const result = AttentionDeliverySchema.safeParse({
    id,
    source: { workspaceId, threadId, requestId, kind: sourceKind },
    recipientUserId,
    channel,
    createdAt,
    status: status ?? 'queued',
    attempt:
      attemptId === null ? null : { id: attemptId, status, startedAt, finishedAt, failureCode },
  });
  if (!result.success) throw new StorageOperationRefusalError('recovery_required');
  return result.data;
}

function get(tx: StorageReadTx, id: string, userId: string) {
  const row = tx.get(`${SELECT} WHERE a.id=? AND a.recipient_user_id=?`, id, userId);
  if (!row) throw new StorageOperationRefusalError('not_found');
  return decode(row);
}

const person = z.strictObject({ caller: z.unknown().transform(parseStorageCaller) });
const one = person.extend({ deliveryId: RequestIdSchema });
const page = person.extend({ cursor: RequestIdSchema.nullable(), limit: z.int().min(1).max(100) });
const enqueue = person.extend({
  source: SourceSchema.extend({ kind: z.enum(['approval-request', 'user-input-request']) }),
});
const claim = one.extend({ expectedAttemptId: z.int().positive().nullable(), revision: z.uuid() });
const complete = z.strictObject({
  deliveryId: RequestIdSchema,
  attemptId: z.int().positive(),
  outcome: z.enum(['sent', 'authority-unavailable', 'transport-refused', 'transport-unknown']),
});
const parse =
  <T>(schema: z.ZodType<T>) =>
  (value: unknown) => {
    const result = schema.safeParse(value);
    if (!result.success) throw new StorageOperationRefusalError('invalid_request');
    return result.data;
  };
const identity = {
  families: ['core'] as const,
  bindSubject: () => 'core',
  authorize: authorizePerson,
};
const write = {
  ...identity,
  kind: 'write' as const,
  receipt: { mode: 'none' as const },
  answer: ANSWERS_NO_RECORD,
};
const internal = () => ({ allowed: true as const, grant: null });
const output = (value: unknown) => AttentionDeliverySchema.parse(value);
const deliveryAnswer = {
  requested: (_ctx: unknown, { deliveryId }: { deliveryId: string }) => deliveryId,
  key: (row: AttentionDelivery) => row.id,
};
function occurrence(source: AttentionDelivery['source'], userId: string) {
  return canonicalIdentifierName([
    source.workspaceId,
    source.threadId,
    source.kind,
    source.requestId,
    userId,
  ]);
}

/** Delivery attempts observe transport only. Their exact identities fence every retry and completion. */
export const attentionStorage = defineOwnerStorageOperations('Channels', {
  get: {
    ...identity,
    kind: 'read',
    op: 'notification.get',
    validateInput: parse(one),
    validateOutput: output,
    handler: ({ tx }, { deliveryId }, userId) => get(tx, deliveryId, userId),
  },
  list: {
    ...identity,
    kind: 'read',
    op: 'notification.list',
    validateInput: parse(page),
    validateOutput: (v: unknown) => AttentionDeliverySchema.array().parse(v),
    handler: ({ tx }, { cursor, limit }, userId) => {
      const previous = cursor ? get(tx, cursor, userId) : null;
      return tx
        .all(
          `${SELECT} WHERE a.recipient_user_id=? AND (? IS NULL OR (a.created_at,a.id)<(?,?)) ORDER BY a.created_at DESC,a.id DESC LIMIT ?`,
          userId,
          cursor,
          previous?.createdAt ?? null,
          cursor,
          limit
        )
        .map(decode);
    },
  },
  enqueue: {
    ...write,
    op: 'notification.enqueue',
    answer: {
      requested: (_ctx, input: z.output<typeof enqueue>) =>
        input.caller.kind === 'user' ? occurrence(input.source, input.caller.userId) : null,
      key: (row: AttentionDelivery) => occurrence(row.source, row.recipientUserId),
    },
    validateInput: parse(enqueue),
    validateOutput: output,
    handler: (
      { tx, now }: StorageWriteContext,
      { source }: z.output<typeof enqueue>,
      userId: string
    ) => {
      const args = [source.workspaceId, source.threadId, source.kind, source.requestId, userId];
      tx.run(
        `INSERT INTO notification_attention (id,workspace_id,thread_id,source_kind,request_id,recipient_user_id,created_at) VALUES (?,?,?,?,?,?,?) ON CONFLICT(workspace_id,thread_id,source_kind,request_id,recipient_user_id) DO NOTHING`,
        randomUUID(),
        ...args,
        now
      );
      return decode(
        tx.get(
          `${SELECT} WHERE a.workspace_id=? AND a.thread_id=? AND a.source_kind=? AND a.request_id=? AND a.recipient_user_id=?`,
          ...args
        )
      );
    },
  },
  claim: {
    ...write,
    op: 'notification.claim',
    answer: deliveryAnswer,
    validateInput: parse(claim),
    validateOutput: output,
    handler: ({ tx, now }: StorageWriteContext, input: z.output<typeof claim>, userId: string) => {
      const current = get(tx, input.deliveryId, userId);
      if (selected(tx, 'user_id', userId)?.revision !== input.revision)
        throw new StorageOperationRefusalError('forbidden');
      if (
        (current.attempt?.id ?? null) !== input.expectedAttemptId ||
        current.channel === 'email' ||
        (current.status !== 'queued' && current.status !== 'failed-no-send')
      )
        throw new StorageOperationRefusalError('conflict');
      tx.run(
        "UPDATE notification_attention SET channel='discord' WHERE id=? AND channel IS NULL",
        current.id
      );
      tx.run(
        "INSERT INTO notification_delivery_attempts(attention_id,channel,status,started_at) VALUES (?,'discord','sending',?)",
        current.id,
        now
      );
      return get(tx, current.id, userId);
    },
  },
  complete: {
    ...write,
    op: 'notification.complete',
    answer: deliveryAnswer,
    authorize: internal,
    validateInput: parse(complete),
    validateOutput: output,
    handler: (
      { tx, now }: StorageWriteContext,
      { deliveryId, attemptId, outcome }: z.output<typeof complete>
    ) => {
      const status =
        outcome === 'sent'
          ? 'sent'
          : outcome === 'transport-unknown'
            ? 'delivery-unknown'
            : 'failed-no-send';
      if (
        tx.run(
          "UPDATE notification_delivery_attempts SET status=?,failure_code=?,finished_at=? WHERE id=? AND attention_id=? AND channel='discord' AND status='sending'",
          status,
          status === 'sent' ? null : outcome,
          now,
          attemptId,
          deliveryId
        ).changes !== 1
      )
        throw new StorageOperationRefusalError('conflict');
      return decode(tx.get(`${SELECT} WHERE a.id=?`, deliveryId));
    },
  },
  reconcile: {
    ...write,
    op: 'notification.reconcile',
    authorize: internal,
    validateInput: parse(z.null()),
    validateOutput: (v: unknown) => z.int().nonnegative().parse(v),
    handler: ({ tx, now }: StorageWriteContext) => {
      for (const row of tx.all(`${SELECT} WHERE t.status='sending'`)) decode(row);
      return tx.run(
        "UPDATE notification_delivery_attempts SET status='delivery-unknown',failure_code='restart',finished_at=? WHERE status='sending'",
        now
      ).changes;
    },
  },
});
