import { isDeepStrictEqual } from 'node:util';
import { type Item, readRetainedV1, type Thread, ThreadSchema } from '@openkit/protocol';
import {
  type ContentBody,
  ContentBodySchema,
  type ContentOwner,
  readInlineContentBody,
} from '../storage/content-body.js';
import {
  StorageOperationRefusalError,
  type StorageReadTx,
} from '../storage/core-write-operation-table.js';
import {
  NATIVE_THREAD_LOGIN_FEATURE,
  type NativeThreadLogin,
  StoredNativeThreadSnapshotV1Schema,
} from '../vault/native-thread-login.js';
import { StoredServerEventV1Schema } from './retained-server-work-v1.js';
import { StoredEventV1Schema, StoredThreadSnapshotV1Schema } from './retained-work-events-v1.js';
import { StoredItemPayloadV1Schema } from './retained-work-items-v1.js';
import {
  type DamagedTurn,
  decodeStoredTurnRow,
  decodeTurnRow,
  historyIntegrityError,
  readEachTurn,
  type StoredTurnColumns,
  type TurnRow,
} from './turn-record.js';

export {
  decodeStoredTurnRow,
  decodeTurnRow,
  historyIntegrityError,
  type StoredTurnColumns,
  type TurnMetadata,
  type TurnRow,
} from './turn-record.js';

/** One Thread row. `record` is the stored JSON, including fields that this version does not know. */
export interface ThreadRow {
  readonly revision: number;
  readonly thread: Thread;
  readonly login: NativeThreadLogin | undefined;
  readonly record: Readonly<Record<string, unknown>>;
}

/** Stored Item or event whose body is an immutable file; Main reads the file. */
export interface FileBackedEntry {
  readonly turnId: string;
  readonly threadId: string;
  readonly id: string;
  readonly sequence: number;
  readonly content: ContentBody;
}

/** One stored entry: decoded in the worker, or a file for Main to read. */
export type HistoryEntry<T> = { readonly value: T } | { readonly file: FileBackedEntry };

/** Retained event of a Workspace Turn or of a server Turn. */
export type RetainedTurnEvent =
  | Omit<ReturnType<typeof StoredEventV1Schema.parse>, 'schemaVersion'>
  | Omit<ReturnType<typeof StoredServerEventV1Schema.parse>, 'schemaVersion'>;

function checked<T>(check: string, read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof StorageOperationRefusalError) throw error;
    throw new StorageOperationRefusalError(
      'recovery_required',
      { owner: 'History', check, stage: 'read' },
      { cause: error }
    );
  }
}

/** Reads and validates one Thread of the given owner. */
export function readThreadRow(
  tx: StorageReadTx,
  owner: ContentOwner,
  threadId: string
): ThreadRow | null {
  const row = tx.get<StoredThreadColumns>(`${SELECT_THREAD} WHERE id = ?`, threadId);
  return row ? decodeThreadRow(owner, row) : null;
}

/** Reads the named Threads that exist, and every Thread below them. */
export function listThreadFamilyRows(
  tx: StorageReadTx,
  owner: ContentOwner,
  threadIds: readonly string[]
): ThreadRow[] {
  return tx
    .all<StoredThreadColumns>(
      `WITH RECURSIVE family(id) AS (
         SELECT value FROM json_each(?)
         UNION
         SELECT child.id FROM control_threads child
           JOIN family ON json_extract(child.record_json, '$.parentThreadId') = family.id
       )
       ${SELECT_THREAD} WHERE id IN (SELECT id FROM family) ORDER BY id`,
      JSON.stringify(threadIds)
    )
    .map((row) => decodeThreadRow(owner, row));
}

interface StoredThreadColumns {
  readonly id: string;
  readonly workspace_id: string | null;
  readonly status: string;
  readonly schema_version: number;
  readonly revision: number;
  readonly record_json: string;
}

const SELECT_THREAD = `SELECT id, workspace_id, status, schema_version, revision, record_json
  FROM control_threads`;

/** Keyed read of one person's private conversations using `control_threads_private_conversation_idx`. */
export const SELECT_PRIVATE_CONVERSATION_THREADS = `${SELECT_THREAD}
  WHERE json_extract(record_json, '$.entryPath') = 'conversation'
    AND json_extract(record_json, '$.visibility') = 'private'
    AND json_extract(record_json, '$.privateOwnerUserId') = ?
  ORDER BY id`;

/**
 * Recursive segment-only walk from one or more Thread IDs using `control_threads_parent_segment_idx`.
 * Follows only `segment > 0` edges so Tasks, Goals, Goal tasks, and Automations are never visited or decoded.
 */
export const SELECT_THREAD_SEGMENT_CHAIN = `WITH RECURSIVE chain(id) AS (
    SELECT value FROM json_each(?)
    UNION
    SELECT child.id FROM control_threads child
      JOIN chain ON json_extract(child.record_json, '$.parentThreadId') = chain.id
      WHERE json_extract(child.record_json, '$.parentThreadId') IS NOT NULL
        AND json_extract(child.record_json, '$.segment') > 0
  )
  ${SELECT_THREAD} WHERE id IN (SELECT id FROM chain) ORDER BY id`;

/** Reads every private conversation Thread owned by one person in a Workspace. */
export function listPrivateConversationRows(
  tx: StorageReadTx,
  owner: ContentOwner,
  userId: string
): ThreadRow[] {
  return tx
    .all<StoredThreadColumns>(SELECT_PRIVATE_CONVERSATION_THREADS, userId)
    .map((row) => decodeThreadRow(owner, row));
}

/** Reads the named Threads that exist and only the Threads joined to them by segment edges (`segment > 0`). */
export function listThreadSegmentChainRows(
  tx: StorageReadTx,
  owner: ContentOwner,
  threadIds: readonly string[]
): ThreadRow[] {
  return tx
    .all<StoredThreadColumns>(SELECT_THREAD_SEGMENT_CHAIN, JSON.stringify(threadIds))
    .map((row) => decodeThreadRow(owner, row));
}

export function decodeThreadRow(owner: ContentOwner, row: StoredThreadColumns): ThreadRow {
  return checked('thread-record', () => {
    const record = JSON.parse(row.record_json) as Record<string, unknown>;
    const features = record.requiredFeatures;
    const hasLogin = Object.hasOwn(record, 'login');
    if (
      hasLogin !== (Array.isArray(features) && features.includes(NATIVE_THREAD_LOGIN_FEATURE)) ||
      row.schema_version !== 1
    ) {
      throw historyIntegrityError('thread-format');
    }
    const login = hasLogin
      ? readRetainedV1(record, (value) => StoredNativeThreadSnapshotV1Schema.parse(value)).login
      : undefined;
    if (!hasLogin) readRetainedV1(record, (value) => StoredThreadSnapshotV1Schema.parse(value));
    const thread = ThreadSchema.parse(record);
    if (
      thread.id !== row.id ||
      thread.status !== row.status ||
      row.workspace_id !== (owner.kind === 'workspace' ? owner.workspaceId : null) ||
      !isDeepStrictEqual(thread.owner, owner)
    ) {
      throw historyIntegrityError('thread-identity');
    }
    return { revision: row.revision, thread, login, record };
  });
}

/** Reads one page of the owner's Threads in identity order. */
export function listThreadRows(
  tx: StorageReadTx,
  owner: ContentOwner,
  afterId: string,
  limit: number
): ThreadRow[] {
  return tx
    .all<StoredThreadColumns>(`${SELECT_THREAD} WHERE id > ? ORDER BY id LIMIT ?`, afterId, limit)
    .map((row) => decodeThreadRow(owner, row));
}

/** Reads one page of the owner's Threads in primary-key rowid order without sorting. */
export function listThreadRowsAfterRowid(
  tx: StorageReadTx,
  owner: ContentOwner,
  afterRowid: number,
  limit: number
): (ThreadRow & { readonly rowid: number })[] {
  const rows = tx.all<StoredThreadColumns & { readonly rowid: number }>(
    `SELECT rowid, id, workspace_id, status, schema_version, revision, record_json
     FROM control_threads
     WHERE rowid > ?
     ORDER BY rowid ASC
     LIMIT ?`,
    afterRowid,
    limit
  );
  return rows.map((row) => ({ ...decodeThreadRow(owner, row), rowid: row.rowid }));
}

const SELECT_TURN = `SELECT id, thread_id, status, schema_version, revision, record_json, admission_order
  FROM control_turns`;

/** One Turn of a Thread, with the rank that orders a conversation list. */
export interface ThreadTurnRow extends TurnRow {
  readonly threadReadOrder: number;
}

/** Reads and validates one Turn of the given owner. */
export function readTurnRow(
  tx: StorageReadTx,
  owner: ContentOwner,
  turnId: string
): TurnRow | null {
  const row = tx.get<StoredTurnColumns>(`${SELECT_TURN} WHERE id = ?`, turnId);
  return row ? decodeTurnRow(owner, row) : null;
}

/**
 * Reads one Turn and takes its owner from the record. A damaged record is `recovery_required`.
 * Callers that already know the owner use `readTurnRow`.
 */
export function readStoredTurnRow(tx: StorageReadTx, turnId: string): TurnRow | null {
  const row = tx.get<StoredTurnColumns>(`${SELECT_TURN} WHERE id = ?`, turnId);
  return row ? decodeStoredTurnRow(row) : null;
}

/** Reads every Turn of a Thread in admission order. */
export function listThreadTurnRows(
  tx: StorageReadTx,
  owner: ContentOwner,
  threadId: string
): ThreadTurnRow[] {
  return tx
    .all<StoredTurnColumns & { readonly thread_read_order: number }>(
      `SELECT id, thread_id, status, schema_version, revision, record_json, admission_order,
         thread_read_order
       FROM control_turns WHERE thread_id = ? ORDER BY admission_order`,
      threadId
    )
    .map((row) => ({ ...decodeTurnRow(owner, row), threadReadOrder: row.thread_read_order }));
}

/** Reads the one Turn of a Thread that is not terminal, if any. */
export function readActiveTurnRow(
  tx: StorageReadTx,
  owner: ContentOwner,
  threadId: string
): TurnRow | null {
  const row = tx.get<StoredTurnColumns>(
    `${SELECT_TURN} WHERE thread_id = ?
     AND status IN ('Queued', 'Running', 'Waiting', 'Cancelling') LIMIT 1`,
    threadId
  );
  return row ? decodeTurnRow(owner, row) : null;
}

const SELECT_UNFINISHED_TURNS = `${SELECT_TURN}
  WHERE status IN ('Queued', 'Running', 'Waiting', 'Cancelling') ORDER BY admission_order`;

/** Reads every Turn that has not ended. A damaged one refuses the list. */
export function listUnfinishedTurnRows(tx: StorageReadTx, owner: ContentOwner): TurnRow[] {
  return tx.all<StoredTurnColumns>(SELECT_UNFINISHED_TURNS).map((row) => decodeTurnRow(owner, row));
}

/** Reads every Turn that has not ended and passes `isWanted`, and names those that are damaged. */
export function readUnfinishedTurns(
  tx: StorageReadTx,
  owner: ContentOwner,
  isWanted: (turnId: string) => boolean
): { readonly turns: readonly TurnRow[]; readonly damaged: readonly DamagedTurn[] } {
  const rows = tx.all<StoredTurnColumns>(SELECT_UNFINISHED_TURNS);
  return readEachTurn(
    rows.filter(({ id }) => isWanted(id)),
    (row) => decodeTurnRow(owner, row)
  );
}

/** Reads one page of a Thread's Turns in admission order. */
export function listTurnRows(
  tx: StorageReadTx,
  owner: ContentOwner,
  threadId: string,
  afterAdmissionOrder: number,
  limit: number
): TurnRow[] {
  return tx
    .all<StoredTurnColumns>(
      `${SELECT_TURN} WHERE thread_id = ? AND admission_order > ?
       ORDER BY admission_order LIMIT ?`,
      threadId,
      afterAdmissionOrder,
      limit
    )
    .map((row) => decodeTurnRow(owner, row));
}

/** Reads the Turns that a Thread admitted last before a position, in admission order. */
export function listTurnRowsBefore(
  tx: StorageReadTx,
  owner: ContentOwner,
  threadId: string,
  beforeAdmissionOrder: number,
  limit: number
): TurnRow[] {
  return tx
    .all<StoredTurnColumns>(
      `${SELECT_TURN} WHERE thread_id = ? AND admission_order < ?
       ORDER BY admission_order DESC LIMIT ?`,
      threadId,
      beforeAdmissionOrder,
      limit
    )
    .reverse()
    .map((row) => decodeTurnRow(owner, row));
}

interface StoredEntryColumns {
  readonly turn_id: string;
  readonly thread_id: string;
  readonly sequence: number;
  readonly id: string;
  readonly revision: number;
  readonly schema_version: number;
  readonly content_json: string;
}

/** Current revision of one Item with the position of its first revision. */
export interface ItemPage {
  readonly items: readonly HistoryEntry<Item>[];
  /** Position to continue after, or null at the end. */
  readonly next: number | null;
}

/** Most rows and stored bytes that one page returns. A page always holds at least one row. */
const PAGE = { rows: 128, bytes: 1024 * 1024 } as const;

/** Reads the current revision of a Turn's Items in the order in which the Items were created. */
export function listTurnItems(
  tx: StorageReadTx,
  owner: ContentOwner,
  turnId: string,
  after: number
): ItemPage {
  const positions = tx.all<{ rowid: number; position: number; bytes: number }>(
    `SELECT current.rowid AS rowid, first.sequence AS position,
            octet_length(current.content_json) AS bytes
     FROM control_product_entries first
     JOIN control_product_entries current
       ON current.kind = 'item' AND current.id = first.id AND current.is_current = 1
     WHERE first.kind = 'item' AND first.turn_id = ? AND first.revision = 1 AND first.sequence > ?
     ORDER BY first.sequence LIMIT ?`,
    turnId,
    after,
    PAGE.rows
  );
  const { selected, more } = boundPage(positions);
  return {
    items: selected.map(({ rowid }) => decodeItemEntry(owner, requireEntry(tx, rowid))),
    next: more ? selected.at(-1)!.position : null,
  };
}

function boundPage<T extends { readonly bytes: number }>(rows: readonly T[]) {
  let bytes = 0;
  let count = 0;
  for (const row of rows) {
    bytes += row.bytes;
    if (count > 0 && bytes > PAGE.bytes) break;
    count += 1;
  }
  return { selected: rows.slice(0, count), more: count < rows.length || rows.length === PAGE.rows };
}

const SELECT_ENTRY = `SELECT e.turn_id, t.thread_id, e.sequence, e.id, e.revision,
    e.schema_version, e.content_json
  FROM control_product_entries e JOIN control_turns t ON t.id = e.turn_id`;

function requireEntry(tx: StorageReadTx, rowid: number): StoredEntryColumns {
  const row = tx.get<StoredEntryColumns>(`${SELECT_ENTRY} WHERE e.rowid = ?`, rowid);
  if (!row) throw historyIntegrityError('entry-row');
  return row;
}

/** Reads the current revision of one Item. */
export function readItemEntry(
  tx: StorageReadTx,
  owner: ContentOwner,
  itemId: string
): {
  readonly entry: HistoryEntry<Item>;
  readonly turnId: string;
  readonly threadId: string;
  readonly contentBytes: number;
} | null {
  const row = tx.get<StoredEntryColumns>(
    `${SELECT_ENTRY} WHERE e.kind = 'item' AND e.id = ? AND e.is_current = 1`,
    itemId
  );
  return row
    ? {
        entry: decodeItemEntry(owner, row),
        turnId: row.turn_id,
        threadId: row.thread_id,
        contentBytes: Buffer.byteLength(row.content_json, 'utf8'),
      }
    : null;
}

/** The digest of the bytes that are stored for one Item now, and its Thread. */
export function readItemDigest(
  tx: StorageReadTx,
  itemId: string
): { readonly digest: string; readonly threadId: string } | null {
  const row = tx.get<{ readonly digest: string; readonly threadId: string }>(
    `SELECT json_extract(e.content_json, '$.reference.contentDigest') AS digest,
            t.thread_id AS threadId
     FROM control_product_entries e JOIN control_turns t ON t.id = e.turn_id
     WHERE e.kind = 'item' AND e.id = ? AND e.is_current = 1`,
    itemId
  );
  return row ?? null;
}

function decodeItemEntry(owner: ContentOwner, row: StoredEntryColumns): HistoryEntry<Item> {
  return decodeEntry(owner, row, (body, identity) => decodeItemBody(owner, body, identity));
}

function decodeEntry<T>(
  owner: ContentOwner,
  row: StoredEntryColumns,
  decode: (body: string, identity: Omit<FileBackedEntry, 'content'>) => T
): HistoryEntry<T> {
  return checked('entry-content', () => {
    if (row.schema_version !== 1) throw historyIntegrityError('entry-format');
    // The row adds the Item status beside the descriptor so that SQL can check it.
    const { status: _status, ...descriptor } = JSON.parse(row.content_json) as Record<
      string,
      unknown
    >;
    const content = ContentBodySchema.parse(descriptor);
    const identity = {
      turnId: row.turn_id,
      threadId: row.thread_id,
      id: row.id,
      sequence: row.sequence,
    };
    const body = readInlineContentBody(owner, content);
    return body === undefined
      ? { file: { ...identity, content } }
      : { value: decode(body, identity) };
  });
}

/**
 * Strips protected card references (`upstreamInputs`, `designatedKnowledgePages`) from shared
 * `goalBoardChange.operations` so neither new audit records nor existing stored history can
 * disclose withheld inputs or Knowledge page IDs outside the per-reader Goal projection.
 */
export function stripProtectedBoardAuditOperations<T extends Readonly<Record<string, unknown>>>(
  operations: readonly T[]
): Omit<T, 'upstreamInputs' | 'designatedKnowledgePages'>[] {
  return operations.map(
    ({ upstreamInputs: _inputs, designatedKnowledgePages: _pages, ...op }) => op
  );
}

/** Guards existing stored Goal board-change status Items on read so protected refs stay withheld. */
function sanitizeGoalBoardChangeItem(item: Item): Item {
  if (item.type !== 'status' || !item.goalBoardChange) return item;
  const hasProtectedRef = item.goalBoardChange.operations.some(
    (op) => 'designatedKnowledgePages' in op || 'upstreamInputs' in op
  );
  if (!hasProtectedRef) return item;
  return {
    ...item,
    goalBoardChange: {
      ...item.goalBoardChange,
      operations: stripProtectedBoardAuditOperations(
        item.goalBoardChange.operations as readonly Record<string, unknown>[]
      ) as typeof item.goalBoardChange.operations,
    },
  };
}

/** Guards existing stored Goal board-change events on read so protected refs stay withheld. */
function sanitizeGoalBoardChangeEvent(event: RetainedTurnEvent): RetainedTurnEvent {
  const { data } = event;
  if (data.type === 'item-created' || data.type === 'item-completed') {
    const sanitized = sanitizeGoalBoardChangeItem(data.item);
    if (sanitized === data.item) return event;
    return { ...event, data: { ...data, item: sanitized } } as RetainedTurnEvent;
  }
  if (
    data.type === 'item-delta' &&
    data.deltaKind === 'snapshot-updated' &&
    data.snapshot &&
    typeof data.snapshot === 'object' &&
    'goalBoardChange' in data.snapshot
  ) {
    const snap = data.snapshot as Record<string, unknown>;
    const change = snap.goalBoardChange as {
      operations?: readonly Record<string, unknown>[];
    } | null;
    if (
      change &&
      typeof change === 'object' &&
      Array.isArray(change.operations) &&
      change.operations.some((op) => 'designatedKnowledgePages' in op || 'upstreamInputs' in op)
    ) {
      return {
        ...event,
        data: {
          ...data,
          snapshot: {
            ...snap,
            goalBoardChange: {
              ...change,
              operations: stripProtectedBoardAuditOperations(change.operations),
            },
          },
        },
      } as RetainedTurnEvent;
    }
  }
  return event;
}

/** Decodes the exact stored bytes of one Item and checks them against its row. */
export function decodeItemBody(
  owner: ContentOwner,
  body: string,
  row: Omit<FileBackedEntry, 'content'>
): Item {
  return checked('item-body', () => {
    const value = parseBody(body);
    const item = readRetainedV1(value, (record) => StoredItemPayloadV1Schema.parse(record));
    if (
      item.id !== row.id ||
      item.turnId !== row.turnId ||
      item.threadId !== row.threadId ||
      !isDeepStrictEqual(item.owner, owner)
    ) {
      throw historyIntegrityError('item-lineage');
    }
    return sanitizeGoalBoardChangeItem(item as Item);
  });
}

/** Decodes the exact stored bytes of one Turn event and checks them against its row. */
export function decodeEventBody(
  owner: ContentOwner,
  body: string,
  row: Omit<FileBackedEntry, 'content'>
): RetainedTurnEvent {
  return checked('event-body', () => {
    const value = parseBody(body);
    const { schemaVersion: _version, ...event } =
      owner.kind === 'server'
        ? readRetainedV1(value, (record) => StoredServerEventV1Schema.parse(record))
        : readRetainedV1(value, (record) => StoredEventV1Schema.parse(record));
    if (
      event.turnId !== row.turnId ||
      event.threadId !== row.threadId ||
      event.sequence !== row.sequence ||
      row.id !== `${row.turnId}:${row.sequence}` ||
      event.event !== event.data.type.replaceAll('-', '.') ||
      (owner.kind === 'workspace' && event.workspaceId !== owner.workspaceId)
    ) {
      throw historyIntegrityError('event-lineage');
    }
    return sanitizeGoalBoardChangeEvent(event);
  });
}

/** Refuses a body that names required semantics that this version does not know. */
function parseBody(body: string): unknown {
  const value = JSON.parse(body) as { requiredFeatures?: unknown } | null;
  const features = value?.requiredFeatures;
  if (features !== undefined && (!Array.isArray(features) || features.length > 0)) {
    throw historyIntegrityError('required-features');
  }
  return value;
}

/** Reads a Turn's events after one sequence. */
export function listTurnEvents(
  tx: StorageReadTx,
  owner: ContentOwner,
  turnId: string,
  after: number
): { readonly events: readonly HistoryEntry<RetainedTurnEvent>[]; readonly next: number | null } {
  const positions = tx.all<{ rowid: number; position: number; bytes: number }>(
    `SELECT rowid, sequence AS position, octet_length(content_json) AS bytes
     FROM control_product_entries
     WHERE kind = 'event' AND turn_id = ? AND sequence > ? ORDER BY sequence LIMIT ?`,
    turnId,
    after,
    PAGE.rows
  );
  const { selected, more } = boundPage(positions);
  return {
    events: selected.map(({ rowid }) =>
      decodeEntry(owner, requireEntry(tx, rowid), (body, identity) =>
        decodeEventBody(owner, body, identity)
      )
    ),
    next: more ? selected.at(-1)!.position : null,
  };
}

/** Last event sequence of a Turn, or 0. */
export function readTurnEventHead(tx: StorageReadTx, turnId: string): number {
  return (
    tx.get<{ head: number }>(
      `SELECT coalesce(max(sequence), 0) AS head FROM control_product_entries
       WHERE kind = 'event' AND turn_id = ?`,
      turnId
    )?.head ?? 0
  );
}
