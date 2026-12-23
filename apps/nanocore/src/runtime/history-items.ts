import { isDeepStrictEqual } from 'node:util';
import { type Item, ItemSchema, writeRetainedV1 } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import { receivedItemInfluences } from '../security/context-influence.js';
import { type ContentBody, storeContentBody } from '../storage/content-body.js';
import type { StorageReadTx } from '../storage/control-store.js';
import { runLifecycleTransition, runObjectFactWrite } from '../storage/lifecycle-commit-p03.js';
import { retainedItemState } from '../storage/retained-work-items-v1.js';
import {
  decodeStoredItem,
  type HistoryReader,
  type HistoryWriter,
  publishItemRevision,
  readStoredItem,
  readStoredItemBody,
  refuseHistoryConflict,
  requireReadable,
  type StoredItemColumns,
} from './history-events.js';
import { decodeItemBody, readTurnRow } from './history-records.js';

interface CurrentItemColumns {
  readonly turn_id: string;
  readonly revision: number;
  readonly content_json: string;
  readonly identity_json: string;
  readonly read_metadata_json: string | null;
}

const itemDigest = (item: Item) => `sha256:${sha256Hex(itemBodyText(item))}`;

/** Whether the current revision of an Item is exactly this one. */
export function isRecordedItem(tx: StorageReadTx, item: Item): boolean {
  const current = readCurrentItem(tx, item.id);
  if (!current || current.turn_id !== item.turnId) return false;
  const { reference } = JSON.parse(current.content_json) as Partial<ContentBody>;
  return reference?.contentDigest === itemDigest(item);
}

/**
 * The given Item revisions that are not stored yet, in order. Only the others may be left out.
 *
 * Revisions of one Item count as stored when they are, one after the other, its latest stored
 * revisions. A match of the last one alone says nothing about those before it.
 */
export function unrecordedItems(tx: StorageReadTx, items: readonly Item[]): Item[] {
  const revisions = new Map<string, Item[]>();
  for (const item of items) {
    const given = revisions.get(item.id) ?? [];
    if (given.length === 0 || itemDigest(given.at(-1)!) !== itemDigest(item)) given.push(item);
    revisions.set(item.id, given);
  }
  const missing = new Set<Item>();
  for (const [id, given] of revisions) {
    const stored = tx
      .all<{ turn_id: string; digest: string }>(
        `SELECT turn_id, json_extract(content_json, '$.reference.contentDigest') AS digest
         FROM control_product_entries WHERE kind = 'item' AND id = ?
         ORDER BY revision DESC LIMIT ?`,
        id,
        given.length
      )
      .reverse();
    const isTail = (count: number) =>
      stored.slice(stored.length - count).every((row, index) => {
        const item = given[index]!;
        return row.turn_id === item.turnId && row.digest === itemDigest(item);
      });
    let recorded = Math.min(given.length, stored.length);
    while (recorded > 0 && !isTail(recorded)) recorded -= 1;
    for (const item of given.slice(recorded)) missing.add(item);
  }
  return items.filter((item) => missing.has(item));
}

/** Records Items in the given order. One write may carry several revisions of an Item. */
export function putItems(writer: HistoryWriter, turnId: string, items: readonly Item[]): void {
  if (items.some((item) => item.turnId !== turnId)) refuseHistoryConflict('item-turn');
  for (const item of unrecordedItems(writer.tx, items)) putItem(writer, item);
}

/**
 * Records one Item as given: creates it, or appends its next revision.
 *
 * An identical repeat changes nothing. A sealed Item never changes, and no revision may change who
 * or what the Item is. An ended Turn takes no new Item. Work is open only while the Turn runs or
 * stops: a Turn that is queued or waits holds sealed Items only.
 */
export function putItem(writer: HistoryWriter, item: Item): void {
  const { tx, owner, now } = writer;
  const turn = readTurnRow(tx, owner, item.turnId);
  if (!turn || turn.turn.threadId !== item.threadId) refuseHistoryConflict('item-turn');
  if (isRecordedItem(tx, item)) return;
  if (['Completed', 'Failed', 'Cancelled'].includes(turn.state)) {
    refuseHistoryConflict('turn-ended');
  }
  if (turn.state !== 'Running' && turn.state !== 'Cancelling') {
    const stored = readCurrentItem(tx, item.id);
    const open = [item.status, stored && JSON.parse(stored.content_json).status];
    if (open.some((status) => status && retainedItemState[status as Item['status']] === 'Open')) {
      refuseHistoryConflict('open-item-turn-state');
    }
  }
  writeItemRevision(writer, item);
  if (
    turn.turn.externallyInfluenced === false &&
    receivedItemInfluences(item, turn.turn.triggerActor)
  ) {
    runObjectFactWrite(tx, {
      kind: 'fact',
      object: 'Turn',
      ownerModule: 'History',
      subjectKey: { id: item.turnId },
      expectedVersion: turn.revision,
      originalKey: `turn-influenced:${item.turnId}`,
      recordOriginalCommit: false,
      committedAt: now,
      decide: () => ({
        authorized: true,
        patch: { record: { ...turn.record, externallyInfluenced: true } },
      }),
    });
  }
}

function itemBodyText(item: Item): string {
  return JSON.stringify(writeRetainedV1(item));
}

function readCurrentItem(tx: StorageReadTx, itemId: string): CurrentItemColumns | undefined {
  return tx.get<CurrentItemColumns>(
    `SELECT turn_id, revision, content_json, identity_json, read_metadata_json
     FROM control_product_entries WHERE kind = 'item' AND id = ? AND is_current = 1`,
    itemId
  );
}

/** Stores one revision and publishes it. */
function writeItemRevision(writer: HistoryWriter, item: Item): void {
  const { tx, now } = writer;
  requireReadableItem(writer, item);
  const target = retainedItemState[item.status];
  const current = readCurrentItem(tx, item.id);
  if (!current && target === 'Incomplete') {
    // An Item starts open or complete. One that is first heard of as failed was open before that.
    writeItemRevision(writer, { ...item, status: 'in_progress', completedAt: null } as Item);
    writeItemRevision(writer, item);
    return;
  }
  if (current) {
    const createdAt = (JSON.parse(current.read_metadata_json ?? '{}') as { createdAt?: string })
      .createdAt;
    if (
      !isDeepStrictEqual(JSON.parse(current.identity_json), itemIdentity(item)) ||
      createdAt !== item.createdAt
    ) {
      refuseHistoryConflict('item-attribution');
    }
    const { status } = JSON.parse(current.content_json) as { status: Item['status'] };
    if (retainedItemState[status] !== 'Open') refuseHistoryConflict('item-sealed');
  }

  // The bytes are the only effect outside the transaction, so everything that can refuse comes first.
  const data = storeItemContent(writer, item);
  const common = {
    object: 'Item',
    ownerModule: 'History',
    subjectKey: { id: item.id },
    recordOriginalCommit: false,
    committedAt: now,
  } as const;
  if (!current) {
    runObjectFactWrite(tx, {
      ...common,
      kind: 'create',
      initialState: target as 'Open' | 'Complete',
      originalKey: `item-create:${item.id}`,
      decide: () => ({
        authorized: true,
        data: { ...data, ...(target === 'Complete' ? { completeStatus: sealed(item) } : {}) },
      }),
    });
  } else if (target === 'Open') {
    runObjectFactWrite(tx, {
      ...common,
      kind: 'fact',
      expectedVersion: current.revision,
      originalKey: `item-revise:${item.id}:${current.revision}`,
      decide: () => ({ authorized: true, patch: { ...data, status: item.status } }),
    });
  } else {
    runLifecycleTransition(tx, {
      ...common,
      edgeId: target === 'Complete' ? 'I1' : 'I2',
      expectedVersion: current.revision,
      originalKey: `item-seal:${item.id}`,
      decide: () => ({
        authorized: true,
        patch: {
          ...data,
          ...(target === 'Complete'
            ? { completeStatus: sealed(item) }
            : { incompleteStatus: 'failed' as const }),
        },
      }),
    });
  }
  publishItemRevision(writer, item.id);
}

/**
 * Adds private evidence to an Item that is sealed as Incomplete, for example what a Worker reported
 * after its Turn had ended. Everything that a reader sees of the Item stays, so nothing is published.
 */
export function addItemEvidence(writer: HistoryWriter, item: Item): void {
  requireReadableItem(writer, item);
  const current = readCurrentItem(writer.tx, item.id);
  if (!current || retainedItemState[item.status] !== 'Incomplete')
    refuseHistoryConflict('item-evidence');
  const stored = decodeStoredItem(writer, readStoredItem(writer.tx, item.id)!);
  if (!isDeepStrictEqual(ItemSchema.parse(item), ItemSchema.parse(stored)))
    refuseHistoryConflict('item-sealed');
  runObjectFactWrite(writer.tx, {
    kind: 'fact',
    object: 'Item',
    ownerModule: 'History',
    subjectKey: { id: item.id },
    expectedVersion: current.revision,
    originalKey: `item-evidence:${item.id}:${current.revision}`,
    recordOriginalCommit: false,
    committedAt: writer.now,
    decide: () => ({
      authorized: true,
      patch: { ...storeItemContent(writer, item), status: item.status },
    }),
  });
}

function requireReadableItem({ owner }: HistoryWriter, item: Item): void {
  requireReadable('item', () =>
    decodeItemBody(owner, itemBodyText(item), { ...item, sequence: 0 })
  );
}

/** Stores the bytes of one revision, and gives what its row holds. */
function storeItemContent({ contentRoot, owner }: HistoryWriter, item: Item) {
  return {
    turnId: item.turnId,
    content: { ...storeContentBody(contentRoot, owner, itemBodyText(item)) },
    identity: itemIdentity(item),
    readMetadata: itemReadMetadata(item),
  };
}

function sealed(item: Item): 'completed' | 'declined' {
  return item.status === 'declined' ? 'declined' : 'completed';
}

/** Facts that no later revision of an Item may change. */
function itemIdentity(item: Item): Record<string, unknown> {
  return {
    id: item.id,
    ...(item.owner.kind === 'workspace' ? { workspaceId: item.owner.workspaceId } : {}),
    threadId: item.threadId,
    turnId: item.turnId,
    type: item.type,
    ...('actor' in item ? { actor: item.actor } : {}),
    ...(item.causationId ? { causationId: item.causationId } : {}),
  };
}

/** Derived facts for indexed reads; the body stays the only content. */
function itemReadMetadata(item: Item): Record<string, unknown> {
  return {
    status: item.status,
    failed:
      item.status === 'failed' ||
      (item.type === 'command-execution' && item.exitCode !== null && item.exitCode !== 0) ||
      (item.type === 'tool-call' && Boolean(item.error)),
    createdAt: item.createdAt,
    completedAt: item.completedAt,
    requestId:
      'approvalRequestId' in item
        ? item.approvalRequestId
        : 'userInputRequestId' in item
          ? item.userInputRequestId
          : null,
  };
}

/** Item types that act on something outside Core, so an unfinished one has an unknown outcome. */
const EFFECT_ITEM_TYPES: ReadonlySet<Item['type']> = new Set([
  'tool-call',
  'command-execution',
  'file-change',
]);

/** Reads a Turn's Items that are still open, with their content. */
export function readOpenItems(reader: HistoryReader, turnId: string): Item[] {
  return reader.tx
    .all<StoredItemColumns>(
      `SELECT e.id, e.turn_id, t.thread_id, e.content_json
       FROM control_product_entries e JOIN control_turns t ON t.id = e.turn_id
       WHERE e.kind = 'item' AND e.is_current = 1 AND e.turn_id = ?
         AND json_extract(e.read_metadata_json, '$.status') = 'in_progress'
       ORDER BY e.item_order`,
      turnId
    )
    .map((row) => decodeStoredItem(reader, row));
}

/** Whether an open Item may already have acted outside Core. */
export function isOpenEffect(item: Item): boolean {
  return EFFECT_ITEM_TYPES.has(item.type);
}

const STEER_MEMBERS = ['steerDisposition', 'steerDelivery', 'steerReport'] as const;
/** What the Item of an instruction keeps beside its public content. */
export type StoredSteerMembers = { readonly [K in (typeof STEER_MEMBERS)[number]]?: unknown };

/** Reads those members. Every new revision of the Item has to carry them on. */
export function readSteerMembers(reader: HistoryReader, itemId: string): StoredSteerMembers {
  const row = readStoredItem(reader.tx, itemId);
  if (!row) return {};
  const stored = JSON.parse(readStoredItemBody(reader, row)) as StoredSteerMembers;
  return Object.fromEntries(
    STEER_MEMBERS.flatMap((key) => (stored[key] === undefined ? [] : [[key, stored[key]]]))
  );
}

/** Seals an open Item whose Turn ends before its result was recorded. The result stays unknown. */
export function sealInterruptedItem(writer: HistoryWriter, item: Item): void {
  writeItemRevision(writer, {
    ...item,
    ...(item.type === 'user-message' ? readSteerMembers(writer, item.id) : {}),
    status: 'failed',
    completedAt: writer.now,
    ...(item.type === 'tool-call' && !item.error
      ? { error: 'The Turn ended before a result was recorded. The outcome is unknown.' }
      : {}),
  } as Item);
}
