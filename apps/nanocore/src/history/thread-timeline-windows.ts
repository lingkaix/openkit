import { type Item, type ItemType, ItemTypeSchema } from '@openkit/protocol';
import type { StorageReadTx } from '../storage/core-write-operation-table.js';
import type { ActorNames } from './actor-names.js';
import {
  decodeStoredItem,
  type HistoryReader,
  readStoredItem,
  type StoredItemColumns,
} from './history-events.js';
import { historyIntegrityError } from './history-records.js';

/**
 * The public shape that Main asks for. The storage worker does not contain the App API, so these
 * values come with the request.
 */
export interface TimelineShape {
  readonly placement: Readonly<Record<ItemType, 'narrative' | 'step'>>;
  readonly limits: {
    readonly bytes: number;
    readonly previewBytes: number;
    readonly digestRuns: number;
    readonly digestRevisions: number;
  };
}

/** The Items of the instructions whose delivery to a Worker was awaited at one moment. */
export interface ItemsOnTheirWay {
  readonly itemIds: readonly string[];
  /** An open Item that is younger than this moment is on its way too. */
  readonly asOf: string;
}

/** One visible Thread in one read transaction, and what its reader may see of it. */
export interface TimelineReader extends HistoryReader {
  readonly coreTx?: StorageReadTx | undefined;
  readonly nanohostTx?: StorageReadTx | undefined;
  readonly nanohostUnavailable?: boolean | undefined;
  readonly owner: { readonly kind: 'workspace'; readonly workspaceId: string };
  readonly threadId: string;
  /** Whether the caller may see an Item. One that names another record can be hidden. */
  readonly mayRead: (item: Item) => boolean;
  /** Whether the caller may read another Thread in this Workspace (for shared-slot counts). */
  readonly canReadThread: (threadId: string) => boolean;
  readonly mayReadAudit: boolean;
  readonly itemsOnTheirWay: ItemsOnTheirWay;
  readonly shape: TimelineShape;
  /** Items already decoded in this read. Unread counting and the run page ask for the same ones. */
  readonly placedItems: Map<string, Item>;
  /** Everybody whom the answer names so far. */
  readonly names: ActorNames;
}

/**
 * Where an Item stands in its Thread. The place is that of the first revision, so a later revision
 * never moves an Item.
 */
export interface ItemPlace {
  readonly itemId: string;
  readonly turnId: string;
  readonly type: ItemType;
  readonly admissionOrder: number;
  readonly sequence: number;
}

/** Rows on one side of a position, nearest first in the query and in Thread order in the answer. */
export interface Side {
  readonly side: 'before' | 'after';
  readonly boundary: number;
  readonly limit: number;
}

/** A boundary that lies after every record. */
export const END = Number.MAX_SAFE_INTEGER;

/** Item types that tell the story of a run, those that show the work behind it, or all of them. */
export function typesOf(
  { shape }: TimelineReader,
  placement: 'all' | 'narrative' | 'step'
): readonly ItemType[] {
  const types = ItemTypeSchema.options;
  return placement === 'all' ? types : types.filter((type) => shape.placement[type] === placement);
}

const SELECT_PLACE = `SELECT e.id AS itemId, e.turn_id AS turnId, e.sequence AS sequence,
    t.admission_order AS admissionOrder, json_extract(e.identity_json, '$.type') AS type
  FROM control_product_entries e JOIN control_turns t ON t.id = e.turn_id`;

/** Finds one Item of the Thread. An Item of another Thread is not found. */
export function readItemPlace(reader: TimelineReader, itemId: string): ItemPlace | undefined {
  return reader.tx.get<ItemPlace>(
    `${SELECT_PLACE} WHERE e.kind = 'item' AND e.id = ? AND e.revision = 1 AND t.thread_id = ?`,
    itemId,
    reader.threadId
  );
}

/** Reads a bounded number of a Turn's Items on one side of a position, in creation order. */
export function readItemPlaces(
  { tx }: TimelineReader,
  turnId: string,
  types: readonly ItemType[],
  { side, boundary, limit }: Side
): ItemPlace[] {
  const [compare, order] = side === 'before' ? ['<', 'DESC'] : ['>', 'ASC'];
  // One read of the named types. One seek for each type held a 31-run timeline for 90 ms.
  const found = tx.all<ItemPlace>(
    `${SELECT_PLACE} WHERE e.kind = 'item' AND e.revision = 1 AND e.turn_id = ?
       AND json_extract(e.identity_json, '$.type') IN (SELECT value FROM json_each(?))
       AND e.sequence ${compare} ?
     ORDER BY e.sequence ${order} LIMIT ?`,
    turnId,
    JSON.stringify(types),
    boundary,
    limit
  );
  found.sort((left, right) => left.sequence - right.sequence);
  return found;
}

/** Tells on which sides of a window a Turn has more Items. */
export function itemsAround(
  reader: TimelineReader,
  turnId: string,
  types: readonly ItemType[],
  window: readonly ItemPlace[]
): { readonly before: number | null; readonly after: number | null } {
  const [first, last] = [window[0]?.sequence, window.at(-1)?.sequence];
  const more = (side: Side['side'], boundary: number | undefined) =>
    boundary !== undefined &&
    readItemPlaces(reader, turnId, types, { side, boundary, limit: 1 }).length > 0
      ? boundary
      : null;
  return { before: more('before', first), after: more('after', last) };
}

/** Number of Items of each type in one Turn, and how many of them failed. */
export function countItems(
  { tx }: TimelineReader,
  turnId: string
): {
  readonly all: ReadonlyMap<ItemType, number>;
  readonly failed: ReadonlyMap<ItemType, number>;
} {
  const count = (condition: string) =>
    new Map(
      tx
        .all<{ readonly type: ItemType; readonly count: number }>(
          `SELECT json_extract(identity_json, '$.type') AS type, count(*) AS count
           FROM control_product_entries WHERE kind = 'item' AND turn_id = ? AND ${condition}
           GROUP BY json_extract(identity_json, '$.type')`,
          turnId
        )
        .map((row) => [ItemTypeSchema.parse(row.type), row.count])
    );
  return {
    all: count('revision = 1'),
    failed: count(`is_current = 1 AND json_extract(read_metadata_json, '$.failed') = 1`),
  };
}

/** Number of steps that a Turn started after one position and before another one. */
export function countSteps(
  { tx }: TimelineReader,
  turnId: string,
  after: number,
  before: number | null,
  types: readonly ItemType[]
): number {
  return tx.get<{ readonly count: number }>(
    `SELECT count(*) AS count FROM control_product_entries
     WHERE kind = 'item' AND revision = 1 AND turn_id = ? AND sequence > ? AND sequence < ?
       AND json_extract(identity_json, '$.type') IN (SELECT value FROM json_each(?))`,
    turnId,
    after,
    before ?? END,
    JSON.stringify(types)
  )!.count;
}

function requireBody({ tx, threadId }: TimelineReader, itemId: string): StoredItemColumns {
  const row = readStoredItem(tx, itemId);
  if (row?.thread_id !== threadId) throw historyIntegrityError('timeline-item');
  return row;
}

/** Reads the current revision of an Item that a place names. */
export function readPlacedItem(reader: TimelineReader, itemId: string): Item {
  const held = reader.placedItems.get(itemId);
  if (held) return held;
  const item = decodeStoredItem(reader, requireBody(reader, itemId));
  reader.placedItems.set(itemId, item);
  return item;
}

/** One stored revision of a plan, at its own position. */
export interface PlanRevision {
  readonly sequence: number;
  readonly revision: number;
  readonly plan: Extract<Item, { type: 'plan' }>;
}

/** Reads the newest plan revisions of a Turn that were stored before a position, oldest first. */
export function readPlanRevisions(
  reader: TimelineReader,
  turnId: string,
  { before = END, itemId = null, limit }: { before?: number; itemId?: string | null; limit: number }
): PlanRevision[] {
  return reader.tx
    .all<StoredItemColumns & { readonly sequence: number; readonly revision: number }>(
      `SELECT e.id, e.turn_id, t.thread_id, e.content_json, e.sequence, e.revision
       FROM control_product_entries e JOIN control_turns t ON t.id = e.turn_id
       WHERE e.kind = 'item' AND e.turn_id = ? AND json_extract(e.identity_json, '$.type') = 'plan'
         AND e.sequence < ? AND (? IS NULL OR e.id = ?)
       ORDER BY e.sequence DESC LIMIT ?`,
      turnId,
      before,
      itemId,
      itemId,
      limit
    )
    .reverse()
    .map((row) => {
      const plan = decodeStoredItem(reader, row);
      if (plan.type !== 'plan') throw historyIntegrityError('plan-type');
      return { sequence: row.sequence, revision: row.revision, plan };
    });
}

/**
 * The last message that a person wrote or has seen in the Thread. What stands after it is new to
 * them.
 */
export function readCatchUpPlace(
  { tx, threadId }: TimelineReader,
  userId: string,
  seenItemIds: readonly string[]
): ItemPlace | undefined {
  const newest = 'ORDER BY t.admission_order DESC, e.sequence DESC LIMIT 1';
  const own = tx.get<ItemPlace>(
    `${SELECT_PLACE} WHERE e.kind = 'item' AND e.revision = 1 AND t.thread_id = ?
       AND json_extract(e.identity_json, '$.threadId') = ?
       AND json_extract(e.identity_json, '$.actor.id') = ? ${newest}`,
    threadId,
    threadId,
    userId
  );
  const seen = tx.get<ItemPlace>(
    `${SELECT_PLACE} WHERE e.kind = 'item' AND e.revision = 1 AND t.thread_id = ?
       AND e.id IN (SELECT value FROM json_each(?)) ${newest}`,
    threadId,
    JSON.stringify(seenItemIds)
  );
  return own && seen ? (isAfter(seen, own) ? seen : own) : (own ?? seen);
}

/** Whether one place comes later in the Thread than another one. */
export function isAfter(
  place: Pick<ItemPlace, 'admissionOrder' | 'sequence'>,
  other: Pick<ItemPlace, 'admissionOrder' | 'sequence'>
): boolean {
  return (
    place.admissionOrder > other.admissionOrder ||
    (place.admissionOrder === other.admissionOrder && place.sequence > other.sequence)
  );
}
