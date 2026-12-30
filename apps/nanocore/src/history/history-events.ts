import { isDeepStrictEqual } from 'node:util';
import { type Item, PROTOCOL_VERSION, writeRetainedV1 } from '@openkit/protocol';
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
import { appendControlProductEvent } from '../storage/lifecycle-commit-p03.js';
import {
  decodeEventBody,
  decodeItemBody,
  historyIntegrityError,
  readTurnEventHead,
  readTurnRow,
  type TurnRow,
} from './history-records.js';
import { projectTurnEventRequestId } from './retained-work-events-v1.js';
import { retainedItemState } from './retained-work-items-v1.js';

/*
 * A Turn's event stream says what the Turn stored, so nobody passes an event in. Each function here
 * takes the identity of a record that the same transaction just wrote, reads that record, and
 * appends what it shows. A change that is not stored cannot be published, and a refused write takes
 * its events back with everything else.
 *
 * | Stored change                       | Events                                             |
 * |-------------------------------------|----------------------------------------------------|
 * | Turn runs for the first time        | `turn-started`                                     |
 * | Item created open                   | `item-created`                                     |
 * | Item created complete               | `item-created`, `item-completed`                   |
 * | Open Item revised                   | `item-delta` with the difference                   |
 * | Item sealed                         | `item-completed`                                   |
 * | Turn ended                          | `turn-completed`, last                             |
 *
 * Other event types of the protocol have no source here, so no write can produce them.
 */

/** One owner's History inside one storage transaction. */
export interface HistoryReader {
  readonly tx: StorageReadTx;
  /** Read-only view of Core when the operation declares `readsCore: true`. */
  readonly coreTx?: StorageReadTx | undefined;
  /** Read-only view of NanoHost when the operation declares `readsNanoHost: 'optional'`. */
  readonly nanohostTx?: StorageReadTx | undefined;
  /** True when `readsNanoHost: 'optional'` observed an unreadable NanoHost store. */
  readonly nanohostUnavailable?: boolean | undefined;
  /** Data Root path from the Storage Worker or offline staged restore root. */
  readonly dataRoot?: string | undefined;
  /** Deciding transaction clock ISO timestamp (`ctx.now`) when settling. */
  readonly now?: string | undefined;
  /** Set only by offline whole-deployment restore (`data-root-restore-endings.ts`) with staged DB views. */
  readonly restoreExecutionMode?: 'whole-deployment-restore' | undefined;
  readonly generation?: number | undefined;
  readonly owner: ContentOwner;
  /** Directory of the owner's immutable work bytes, or null when every body fits in its row. */
  readonly contentRoot: string | null;
}

/** The same History, open for changes. */
export interface HistoryWriter extends HistoryReader {
  readonly tx: StorageWriteTx;
  readonly now: string;
  /** Request that caused the write. Its events carry it. */
  readonly requestId: string | null;
}

/** Refuses a History write that contradicts the current records. */
export function refuseHistoryConflict(check: string): never {
  throw new StorageOperationRefusalError('conflict', { owner: 'History', check, stage: 'apply' });
}

/** Reads back the exact bytes that will be stored. What cannot be read again is never stored. */
export function requireReadable<T>(check: string, decode: () => T): T {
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

/** Stored columns that identify and hold one Item revision. */
export interface StoredItemColumns {
  readonly id: string;
  readonly turn_id: string;
  readonly thread_id: string;
  readonly content_json: string;
}

/** Reads the columns of an Item's current revision. */
export function readStoredItem(tx: StorageReadTx, itemId: string): StoredItemColumns | undefined {
  return tx.get<StoredItemColumns>(
    `SELECT e.id, e.turn_id, t.thread_id, e.content_json
     FROM control_product_entries e JOIN control_turns t ON t.id = e.turn_id
     WHERE e.kind = 'item' AND e.is_current = 1 AND e.id = ?`,
    itemId
  );
}

/** Decodes one stored Item revision, including a body that is kept in a file. */
export function decodeStoredItem(reader: HistoryReader, row: StoredItemColumns): Item {
  return decodeItemBody(reader.owner, readStoredItemBody(reader, row), {
    id: row.id,
    turnId: row.turn_id,
    threadId: row.thread_id,
    sequence: 0,
  });
}

/** Reads the exact stored text of one Item revision, from its row or from its file. */
export function readStoredItemBody(reader: HistoryReader, row: StoredItemColumns): string {
  const { status: _status, ...descriptor } = JSON.parse(row.content_json) as Record<
    string,
    unknown
  >;
  const content = ContentBodySchema.safeParse(descriptor);
  if (!content.success) throw historyIntegrityError('item-body');
  return readBody(reader, content.data);
}

/** Reads the exact text of one stored body, from its row or from its file. */
export function readBody(reader: HistoryReader, content: ContentBody): string {
  const inline = readInlineContentBody(reader.owner, content);
  if (inline === undefined && reader.contentRoot === null) {
    throw historyIntegrityError('item-body-root');
  }
  return (
    inline ??
    new TextDecoder('utf-8', { fatal: true }).decode(
      readImmutableContentBytes(
        { root: reader.contentRoot as string, knowledgeBaseId: null, mount: 'backend-evidence' },
        reader.owner,
        content,
        CONTENT_BODY_LIMITS.fileBytes
      )
    )
  );
}

/** Publishes the newest stored revision of one Item. Call it once for each stored revision. */
export function publishItemRevision(writer: HistoryWriter, itemId: string): void {
  const [current, before] = writer.tx
    .all<StoredItemColumns>(
      `SELECT e.id, e.turn_id, t.thread_id, e.content_json
       FROM control_product_entries e JOIN control_turns t ON t.id = e.turn_id
       WHERE e.kind = 'item' AND e.id = ? ORDER BY e.revision DESC LIMIT 2`,
      itemId
    )
    .map((row) => decodeStoredItem(writer, row));
  if (!current) throw historyIntegrityError('published-item');
  const { turnId } = current;
  if (!before) append(writer, turnId, { type: 'item-created', item: current });
  if (retainedItemState[current.status] !== 'Open') {
    append(writer, turnId, { type: 'item-completed', itemId, item: current });
  } else if (before) {
    const difference = itemDifference(before, current);
    if (!difference) return;
    append(writer, turnId, {
      type: 'item-delta',
      itemId,
      itemType: current.type,
      ...difference,
    });
  }
}

/** The text field of each Item type that grows by appending, with the delta that carries it. */
const GROWING_TEXT: Partial<
  Record<Item['type'], { readonly field: string; readonly kind: string }>
> = {
  'assistant-message': { field: 'text', kind: 'text-delta' },
  'command-execution': { field: 'output', kind: 'output-delta' },
};

/** What changed between two stored revisions of an open Item, or null when nothing did. */
function itemDifference(before: Item, after: Item): Readonly<Record<string, unknown>> | null {
  const old = before as unknown as Readonly<Record<string, unknown>>;
  const next = after as unknown as Readonly<Record<string, unknown>>;
  const changed = Object.keys(next).filter((key) => !isDeepStrictEqual(next[key], old[key]));
  const removed = Object.keys(old).some((key) => !(key in next));
  if (changed.length === 0 && !removed) return null;
  const growing = GROWING_TEXT[after.type];
  if (growing && !removed && changed.length === 1 && changed[0] === growing.field) {
    const [from, to] = [String(old[growing.field]), String(next[growing.field])];
    if (to.startsWith(from)) {
      return { deltaKind: growing.kind, delta: to.slice(from.length) };
    }
  }
  // A field that is gone can only be shown by the whole record without it.
  const snapshot = removed ? next : Object.fromEntries(changed.map((key) => [key, next[key]]));
  return { deltaKind: 'snapshot-updated', snapshot };
}

/** Publishes that a Turn runs. A Turn that runs again after it waited has already started. */
export function publishTurnStart(writer: HistoryWriter, turnId: string): void {
  const started = writer.tx.get(
    `SELECT 1 FROM control_product_entries WHERE kind = 'event' AND turn_id = ?
       AND json_extract(identity_json, '$.type') = 'turn-started' LIMIT 1`,
    turnId
  );
  if (started) return;
  const { turn } = requirePublishedTurn(writer, turnId);
  append(writer, turnId, { type: 'turn-started', turnId, status: turn.status });
}

/** Publishes the end of a Turn, as its stored record tells it. Nothing follows this event. */
export function publishTurnEnd(writer: HistoryWriter, turnId: string): void {
  const row = requirePublishedTurn(writer, turnId);
  append(
    writer,
    turnId,
    {
      type: 'turn-completed',
      stopReason: stopReasonOf(row),
      // The Items have their own records; a reader joins them.
      turn: { ...row.turn, items: [] },
    },
    row.turn.completedAt ?? undefined
  );
}

function stopReasonOf({ state, stored }: TurnRow): string {
  if (state === 'Failed') return 'error';
  if (state === 'Cancelled') return 'aborted';
  if (state !== 'Completed') throw historyIntegrityError('turn-end-state');
  const reason = stored.terminalReason;
  return reason === 'length' || reason === 'budget_exhausted' ? reason : 'completed';
}

function requirePublishedTurn(reader: HistoryReader, turnId: string): TurnRow {
  const row = readTurnRow(reader.tx, reader.owner, turnId);
  if (!row) throw historyIntegrityError('published-turn');
  return row;
}

function append(
  writer: HistoryWriter,
  turnId: string,
  data: { readonly type: string } & Readonly<Record<string, unknown>>,
  timestamp: string = writer.now
): void {
  const { tx, owner, requestId } = writer;
  const { threadId } = requirePublishedTurn(writer, turnId).turn;
  const sequence = readTurnEventHead(tx, turnId) + 1;
  const id = `${turnId}:${sequence}`;
  const body = JSON.stringify(
    writeRetainedV1({
      protocolVersion: PROTOCOL_VERSION,
      event: data.type.replaceAll('-', '.'),
      sequence,
      requestId:
        owner.kind === 'workspace'
          ? projectTurnEventRequestId(requestId, owner.workspaceId, threadId)
          : requestId,
      timestamp,
      ...(owner.kind === 'workspace' ? { workspaceId: owner.workspaceId } : { owner }),
      threadId,
      turnId,
      data,
    })
  );
  requireReadable('event', () => decodeEventBody(owner, body, { id, turnId, threadId, sequence }));
  appendControlProductEvent(tx, {
    turnId,
    eventId: id,
    sequence,
    content: { ...storeContentBody(writer.contentRoot, owner, body) },
    identity: {
      id,
      ...(owner.kind === 'workspace' ? { workspaceId: owner.workspaceId } : {}),
      threadId,
      turnId,
      type: data.type,
    },
    readMetadata: { timestamp },
  });
}
