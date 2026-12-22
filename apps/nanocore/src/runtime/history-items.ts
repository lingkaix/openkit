import { isDeepStrictEqual } from 'node:util';
import { type Item, ItemSchema, PROTOCOL_VERSION, writeRetainedV1 } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import { receivedItemInfluences } from '../security/context-influence.js';
import {
  CONTENT_BODY_LIMITS,
  type ContentBody,
  ContentBodySchema,
  type ContentOwner,
  readInlineContentBody,
  storeContentBody,
} from '../storage/content-body.js';
import type { StorageReadTx, StorageWriteTx } from '../storage/control-store.js';
import { StorageOperationRefusalError } from '../storage/core-write-operation-table.js';
import { readImmutableContentBytes } from '../storage/immutable-content-read.js';
import {
  appendControlProductEvent,
  runLifecycleTransition,
  runObjectFactWrite,
} from '../storage/lifecycle-commit-p03.js';
import { projectTurnEventRequestId } from '../storage/retained-work-events-v1.js';
import { retainedItemState } from '../storage/retained-work-items-v1.js';
import {
  decodeEventBody,
  decodeItemBody,
  historyIntegrityError,
  type RetainedTurnEvent,
  readTurnEventHead,
  readTurnRow,
} from './history-records.js';

/** One owner's History inside one storage transaction. */
export interface HistoryReader {
  readonly tx: StorageReadTx;
  readonly owner: ContentOwner;
  /** Directory of the owner's immutable work bytes, or null when every body fits in its row. */
  readonly contentRoot: string | null;
}

/** The same History, open for changes. */
export interface HistoryWriter extends HistoryReader {
  readonly tx: StorageWriteTx;
  readonly now: string;
}

/** Refuses a History write that contradicts the current records. */
export function refuseHistoryConflict(check: string): never {
  throw new StorageOperationRefusalError('conflict', { owner: 'History', check, stage: 'apply' });
}

/** Reads back the exact bytes that will be stored. What cannot be read again is never stored. */
function requireReadable<T>(check: string, decode: () => T): T {
  try {
    return decode();
  } catch (cause) {
    throw new StorageOperationRefusalError(
      'invalid_request',
      { owner: 'History', check, stage: 'validate' },
      { cause }
    );
  }
}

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

function writeItemRevision(writer: HistoryWriter, item: Item): void {
  const { tx, owner, now } = writer;
  const body = itemBodyText(item);
  requireReadable('item', () => decodeItemBody(owner, body, { ...item, sequence: 0 }));
  const content = storeContentBody(writer.contentRoot, owner, body);
  const identity = itemIdentity(item);
  const readMetadata = itemReadMetadata(item);
  const data = { turnId: item.turnId, content: { ...content }, identity, readMetadata };
  const target = retainedItemState[item.status];
  const common = {
    object: 'Item',
    ownerModule: 'History',
    subjectKey: { id: item.id },
    recordOriginalCommit: false,
    committedAt: now,
  } as const;

  const current = readCurrentItem(tx, item.id);
  if (!current) {
    if (target === 'Incomplete') {
      // An Item starts open or complete. One that is first heard of as failed was open before that.
      writeItemRevision(writer, { ...item, status: 'in_progress', completedAt: null } as Item);
      writeItemRevision(writer, item);
      return;
    }
    runObjectFactWrite(tx, {
      ...common,
      kind: 'create',
      initialState: target,
      originalKey: `item-create:${item.id}`,
      decide: () => ({
        authorized: true,
        data: { ...data, ...(target === 'Complete' ? { completeStatus: sealed(item) } : {}) },
      }),
    });
    return;
  }

  const before = JSON.parse(current.content_json) as Partial<ContentBody> & { status?: string };
  if (before.reference?.contentDigest === content.reference.contentDigest) return;
  const createdAt = (JSON.parse(current.read_metadata_json ?? '{}') as { createdAt?: string })
    .createdAt;
  if (
    !isDeepStrictEqual(JSON.parse(current.identity_json), identity) ||
    createdAt !== item.createdAt
  ) {
    refuseHistoryConflict('item-attribution');
  }
  const from = retainedItemState[before.status as Item['status']];
  if (from === target && from !== 'Complete') {
    runObjectFactWrite(tx, {
      ...common,
      kind: 'fact',
      expectedVersion: current.revision,
      originalKey: `item-revise:${item.id}:${current.revision}`,
      decide: () => ({ authorized: true, patch: { ...data, status: item.status } }),
    });
    return;
  }
  if (from !== 'Open') refuseHistoryConflict('item-sealed');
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
  const rows = reader.tx.all<{ id: string; thread_id: string; content_json: string }>(
    `SELECT e.id, t.thread_id, e.content_json
     FROM control_product_entries e JOIN control_turns t ON t.id = e.turn_id
     WHERE e.kind = 'item' AND e.is_current = 1 AND e.turn_id = ?
       AND json_extract(e.read_metadata_json, '$.status') = 'in_progress'
     ORDER BY e.item_order`,
    turnId
  );
  return rows.map((row) => {
    const { status: _status, ...descriptor } = JSON.parse(row.content_json) as Record<
      string,
      unknown
    >;
    const content = ContentBodySchema.safeParse(descriptor);
    if (!content.success) throw historyIntegrityError('open-item-body');
    const inline = readInlineContentBody(reader.owner, content.data);
    if (inline === undefined && reader.contentRoot === null) {
      throw historyIntegrityError('open-item-root');
    }
    const body =
      inline ??
      new TextDecoder('utf-8', { fatal: true }).decode(
        readImmutableContentBytes(
          { root: reader.contentRoot as string, knowledgeBaseId: null, mount: 'backend-evidence' },
          reader.owner,
          content.data,
          CONTENT_BODY_LIMITS.fileBytes
        )
      );
    return decodeItemBody(reader.owner, body, {
      id: row.id,
      turnId,
      threadId: row.thread_id,
      sequence: 0,
    });
  });
}

/** Whether an open Item may already have acted outside Core. */
export function isOpenEffect(item: Item): boolean {
  return EFFECT_ITEM_TYPES.has(item.type);
}

/** Seals an open Item whose Turn ends before its result was recorded. The result stays unknown. */
export function sealInterruptedItem(writer: HistoryWriter, item: Item): void {
  writeItemRevision(writer, {
    ...item,
    status: 'failed',
    completedAt: writer.now,
    ...(item.type === 'tool-call' && !item.error
      ? { error: 'The Turn ended before a result was recorded. The outcome is unknown.' }
      : {}),
  } as Item);
}

/** One Turn event before it has its place in the stream. */
export interface TurnEventDraft {
  readonly turnId: string;
  readonly threadId: string;
  readonly requestId: string | null;
  readonly timestamp?: string | undefined;
  readonly data: { readonly type: string } & Readonly<Record<string, unknown>>;
}

/**
 * Refuses an event about an Item that the Turn does not hold. An event that shows an Item shows one
 * of its stored revisions, so record the Item first, in the same write.
 */
function requireStoredItem(tx: StorageReadTx, draft: TurnEventDraft): void {
  const { item: shown, itemId } = draft.data;
  if (shown === undefined && itemId === undefined) return;
  const item =
    shown === undefined ? undefined : requireReadable('event', () => ItemSchema.parse(shown));
  if (item && itemId !== undefined && itemId !== item.id) refuseHistoryConflict('event-item');
  const stored = tx.get(
    `SELECT 1 FROM control_product_entries WHERE kind = 'item' AND id = ? AND turn_id = ?
       AND (? IS NULL OR json_extract(content_json, '$.reference.contentDigest') = ?) LIMIT 1`,
    item?.id ?? itemId,
    draft.turnId,
    ...(item ? [itemDigest(item), itemDigest(item)] : [null, null])
  );
  if (!stored) refuseHistoryConflict('event-item');
}

/** Appends one event to its Turn's stream and returns it as stored. */
export function appendTurnEvent(writer: HistoryWriter, draft: TurnEventDraft): RetainedTurnEvent {
  const { tx, owner } = writer;
  requireStoredItem(tx, draft);
  const sequence = readTurnEventHead(tx, draft.turnId) + 1;
  const timestamp = draft.timestamp ?? writer.now;
  const id = `${draft.turnId}:${sequence}`;
  const body = JSON.stringify(
    writeRetainedV1({
      protocolVersion: PROTOCOL_VERSION,
      event: draft.data.type.replaceAll('-', '.'),
      sequence,
      requestId:
        owner.kind === 'workspace'
          ? projectTurnEventRequestId(draft.requestId, owner.workspaceId, draft.threadId)
          : draft.requestId,
      timestamp,
      ...(owner.kind === 'workspace' ? { workspaceId: owner.workspaceId } : { owner }),
      threadId: draft.threadId,
      turnId: draft.turnId,
      data: draft.data,
    })
  );
  const position = { id, turnId: draft.turnId, threadId: draft.threadId, sequence };
  const event = requireReadable('event', () => decodeEventBody(owner, body, position));
  appendControlProductEvent(tx, {
    turnId: draft.turnId,
    eventId: id,
    sequence,
    content: { ...storeContentBody(writer.contentRoot, owner, body) },
    identity: {
      id,
      ...(owner.kind === 'workspace' ? { workspaceId: owner.workspaceId } : {}),
      threadId: draft.threadId,
      turnId: draft.turnId,
      type: draft.data.type,
    },
    readMetadata: { timestamp },
  });
  return event;
}
