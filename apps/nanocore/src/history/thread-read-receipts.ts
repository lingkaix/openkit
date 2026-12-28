import type { Item } from '@openkit/protocol';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import {
  ANSWERS_NO_RECORD,
  defineOwnerStorageOperations,
  type StorageAuthorityDecision,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteContext,
  type StorageWriteTx,
} from '../storage/core-write-operation-table.js';
import { RECEIPT_PRUNE_BATCH_LIMIT } from '../storage/receipt-pruning.js';
import { parseStorageCaller, type StorageCaller } from '../storage/storage-caller.js';
import { userTarget } from '../storage/workspace-target.js';

/** Exact `server_settings` key written by Core only after proved physical Workspace absence (S3 §4.5). */
const goneWorkspaceSettingKey = (workspaceId: string) => `storage.workspace-gone:${workspaceId}`;

/**
 * Removes User `thread_read_receipts` ONLY for Workspaces that Core proves physically gone via the
 * exact `storage.workspace-gone:<workspaceId>` setting key (S3 §4.5).
 *
 * A cold, archived, or still-cleaning Workspace without that exact key is never pruned.
 */
export function pruneGoneWorkspaceReadReceiptsInTx(
  tx: StorageWriteTx,
  coreTx: StorageReadTx,
  limit: number = RECEIPT_PRUNE_BATCH_LIMIT
): readonly string[] {
  const candidates = tx.all<{ readonly workspaceId: string }>(
    `SELECT DISTINCT workspace_id AS workspaceId
     FROM thread_read_receipts
     ORDER BY workspace_id ASC
     LIMIT ?`,
    limit
  );
  const pruned: string[] = [];
  for (const { workspaceId } of candidates) {
    const gone = coreTx.get<{ readonly present: number }>(
      'SELECT 1 AS present FROM server_settings WHERE key = ?',
      goneWorkspaceSettingKey(workspaceId)
    );
    if (!gone) continue;
    tx.run('DELETE FROM thread_read_receipts WHERE workspace_id = ?', workspaceId);
    pruned.push(workspaceId);
  }
  return pruned;
}

/** Which messages of one Thread its reader has seen. The record lives in the reader's own database. */
interface ReceiptScope {
  readonly caller: StorageCaller;
  readonly workspaceId: string;
  readonly threadId: string;
}

interface ReceiptItems extends ReceiptScope {
  readonly itemIds: readonly string[];
}

/** A message that was seen, and the stored size of the receipt that says so. */
interface SeenMessage {
  readonly id: string;
  readonly bytes: number;
}

/** Messages of several Threads of one Workspace, each as its Thread and its Item. */
interface MessagesOfThreads extends Omit<ReceiptScope, 'threadId'> {
  readonly messages: readonly (readonly [threadId: string, itemId: string])[];
}

function refuseInvalid(): never {
  throw new StorageOperationRefusalError('invalid_request', {
    owner: 'History',
    check: 'read-receipt',
    stage: 'validate',
  });
}

function parseReceiptScope(payload: unknown): ReceiptScope {
  const { workspaceId, threadId, caller } = (payload ?? {}) as Partial<ReceiptScope>;
  if (typeof workspaceId !== 'string' || typeof threadId !== 'string') refuseInvalid();
  return { workspaceId, threadId, caller: parseStorageCaller(caller) };
}

function parseReceiptItems(payload: unknown): ReceiptItems {
  const { itemIds } = (payload ?? {}) as Partial<ReceiptItems>;
  if (!Array.isArray(itemIds) || !itemIds.every((id) => typeof id === 'string' && id.length > 0)) {
    refuseInvalid();
  }
  return { ...parseReceiptScope(payload), itemIds };
}

/** Each person reads and changes only their own receipts; an administrator role adds nothing. */
function ownReceipts(
  _ctx: StorageReadContext,
  { caller }: Pick<ReceiptScope, 'caller'>
): StorageAuthorityDecision<StorageCaller> {
  return caller.kind === 'user'
    ? { allowed: true, grant: caller }
    : { allowed: false, refusal: 'forbidden' };
}

const shared = {
  families: ['user'] as const,
  bindSubject: ({ caller }: ReceiptScope) =>
    `user:${caller.kind === 'user' ? caller.userId : 'none'}`,
  authorize: ownReceipts,
};

function readSeen(tx: StorageReadTx, input: ReceiptItems): string[] {
  return tx
    .all<{ readonly id: string }>(
      `SELECT item_id AS id FROM thread_read_receipts
       WHERE workspace_id = ? AND thread_id = ? AND item_id IN (SELECT value FROM json_each(?))`,
      input.workspaceId,
      input.threadId,
      JSON.stringify(input.itemIds)
    )
    .map(({ id }) => id);
}

export const threadReceiptOperations = defineOwnerStorageOperations('History', {
  seen: {
    ...shared,
    kind: 'read',
    op: 'history.read-receipt.seen',
    validateInput: parseReceiptItems,
    validateOutput: (value: unknown) => value as string[],
    handler: (ctx: StorageReadContext, input: ReceiptItems) => readSeen(ctx.tx, input),
  },
  seenInThread: {
    ...shared,
    kind: 'read',
    op: 'history.read-receipt.seen-in-thread',
    validateInput: parseReceiptScope,
    validateOutput: (value: unknown) => value as string[],
    handler: ({ tx }: StorageReadContext, { workspaceId, threadId }: ReceiptScope): string[] =>
      tx
        .all<{ readonly id: string }>(
          `SELECT item_id AS id FROM thread_read_receipts WHERE workspace_id = ? AND thread_id = ?`,
          workspaceId,
          threadId
        )
        .map(({ id }) => id),
  },
  seenAcross: {
    ...shared,
    kind: 'read',
    op: 'history.read-receipt.seen-across',
    bindSubject: ({ caller }: MessagesOfThreads) =>
      `user:${caller.kind === 'user' ? caller.userId : 'none'}`,
    validateInput: (payload: unknown): MessagesOfThreads => {
      const { workspaceId, caller, messages } = (payload ?? {}) as Partial<MessagesOfThreads>;
      if (typeof workspaceId !== 'string' || !Array.isArray(messages)) refuseInvalid();
      return { workspaceId, caller: parseStorageCaller(caller), messages };
    },
    validateOutput: (value: unknown) => value as SeenMessage[],
    handler: (
      { tx }: StorageReadContext,
      { workspaceId, messages }: MessagesOfThreads
    ): SeenMessage[] =>
      tx.all<SeenMessage>(
        `SELECT receipt.item_id AS id, octet_length(receipt.workspace_id)
             + octet_length(receipt.thread_id) + octet_length(receipt.item_id) AS bytes
           FROM json_each(?) AS message
           JOIN thread_read_receipts receipt ON receipt.workspace_id = ?
             AND receipt.thread_id = json_extract(message.value, '$[0]')
             AND receipt.item_id = json_extract(message.value, '$[1]')`,
        JSON.stringify(messages),
        workspaceId
      ),
  },
  mark: {
    ...shared,
    kind: 'write',
    op: 'history.read-receipt.mark',
    readsCore: true,
    validateInput: parseReceiptItems,
    // Marking a message again changes nothing, so a repeated request needs no receipt of its own.
    receipt: { mode: 'none' },
    answer: ANSWERS_NO_RECORD,
    validateOutput: (value: unknown) => value as null,
    handler: (ctx: StorageWriteContext, input: ReceiptItems): null => {
      ctx.tx.run(
        `INSERT INTO thread_read_receipts (workspace_id, thread_id, item_id)
         SELECT ?, ?, value FROM json_each(?) WHERE true
         ON CONFLICT DO NOTHING`,
        input.workspaceId,
        input.threadId,
        JSON.stringify(input.itemIds)
      );
      if (ctx.coreTx) {
        pruneGoneWorkspaceReadReceiptsInTx(ctx.tx, ctx.coreTx);
      }
      return null;
    },
  },
  pruneGone: {
    ...shared,
    kind: 'write',
    op: 'history.read-receipt.prune-gone',
    readsCore: true,
    bindSubject: ({ caller }: { readonly caller: StorageCaller }) =>
      `user:${caller.kind === 'user' ? caller.userId : 'none'}`,
    validateInput: (payload: unknown) => ({
      caller: parseStorageCaller((payload as { caller?: unknown } | null)?.caller),
    }),
    receipt: { mode: 'none' },
    answer: ANSWERS_NO_RECORD,
    validateOutput: (value: unknown) => value as readonly string[],
    handler: (ctx: StorageWriteContext): readonly string[] =>
      ctx.coreTx ? pruneGoneWorkspaceReadReceiptsInTx(ctx.tx, ctx.coreTx) : [],
  },
});

type PersonCaller = Extract<StorageCaller, { kind: 'user' }>;

/** Tells which of the given messages this person has seen. */
export function readSeenItemIds(
  dataRoot: string,
  caller: PersonCaller,
  input: Omit<ReceiptItems, 'caller'>
): Promise<string[]> {
  return getCoreStorageClient(dataRoot).read(
    userTarget(dataRoot, caller.userId),
    threadReceiptOperations.ops.seen,
    { ...input, caller }
  );
}

/** Lists every message of one Thread that this person has seen. */
export function readAllSeenItemIds(
  dataRoot: string,
  caller: PersonCaller,
  input: Omit<ReceiptScope, 'caller'>
): Promise<string[]> {
  return getCoreStorageClient(dataRoot).read(
    userTarget(dataRoot, caller.userId),
    threadReceiptOperations.ops.seenInThread,
    { ...input, caller }
  );
}

/** Tells which of these messages this person has seen, each with the size of its receipt. */
export async function readSeenAcross(
  dataRoot: string,
  caller: PersonCaller,
  input: Omit<MessagesOfThreads, 'caller'>
): Promise<ReadonlyMap<string, number>> {
  if (input.messages.length === 0) return new Map();
  const seen = await getCoreStorageClient(dataRoot).read(
    userTarget(dataRoot, caller.userId),
    threadReceiptOperations.ops.seenAcross,
    { ...input, caller }
  );
  return new Map(seen.map(({ id, bytes }) => [id, bytes]));
}

/** Records that this person has seen the given messages. */
export async function markItemsSeen(
  dataRoot: string,
  caller: PersonCaller,
  input: Omit<ReceiptItems, 'caller'>
): Promise<void> {
  if (input.itemIds.length === 0) return;
  await getCoreStorageClient(dataRoot).write(
    userTarget(dataRoot, caller.userId),
    threadReceiptOperations.ops.mark,
    { ...input, caller }
  );
}

/** Whether an Item is a finished message that this person did not write. Only these can be unread. */
export function isReadableMessage(item: Item, userId: string): boolean {
  if (item.status !== 'completed') return false;
  if (item.type === 'assistant-message') return item.text.trim().length > 0;
  return (
    item.type === 'user-message' &&
    item.text.trim().length > 0 &&
    !(item.actor.kind === 'user' && item.actor.id === userId) &&
    !(item.actor.kind === 'system' && item.actor.id === 'nanocore-pending-request')
  );
}
