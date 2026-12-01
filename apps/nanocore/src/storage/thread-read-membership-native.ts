import {
  ItemIdSchema,
  readRetainedV1,
  ThreadIdSchema,
  WorkspaceIdSchema,
  writeRetainedV1,
} from '@openkit/protocol';
import { assertControlProductWriter } from './control-store-products.js';
import type { UserDb } from './db.js';
import { THREAD_READ_RECEIPT_INVALID } from './thread-read-membership-codecs.js';

const itemIdsSchema = ItemIdSchema.array();
const selectedChunkSize = 200;

type ReceiptRow = { schemaVersion: unknown; itemId: unknown };

/** Decodes one exact retained membership row after its closed format marker. */
function decodeReceiptRow(row: ReceiptRow): string {
  return readRetainedV1(row, () => ItemIdSchema.parse(row.itemId));
}

/** Decodes rows in deterministic identity order and keeps malformed required content fail-closed. */
function decodeReceiptRows(rows: readonly ReceiptRow[]): string[] {
  try {
    return rows.map((row) => decodeReceiptRow(row)).sort();
  } catch (cause) {
    throw new Error(THREAD_READ_RECEIPT_INVALID, { cause });
  }
}

/** Metadata-only receipt preflight. The caller retains the same User transaction through decoding. */
export function readThreadReadReceiptByteSize(
  userDb: UserDb,
  workspaceId: string,
  threadId: string
): number {
  WorkspaceIdSchema.parse(workspaceId);
  ThreadIdSchema.parse(threadId);
  const row = userDb.sqlite
    .prepare(
      `SELECT coalesce(sum(octet_length(item_id)), 0) AS bytes
       FROM (
         SELECT item_id FROM thread_read_receipts
         WHERE workspace_id=? AND thread_id=? LIMIT 65538
       )`
    )
    .get(workspaceId, threadId) as { bytes: number } | undefined;
  return row?.bytes ?? 0;
}

/**
 * Reads the User-owned recorded read message identities without advancing them.
 * A selection uses indexed point lookups for those exact Items; omitting it reads the Thread
 * membership for callers whose contract requires that history. Callers enforce current
 * Workspace/Thread access and message eligibility.
 *
 * @param userDb Existing database of the authenticated User.
 * @param workspaceId Workspace that contains the Thread.
 * @param threadId Thread whose read receipt is requested.
 * @param itemIds Optional exact Item selection to point-query.
 * @returns Recorded Item membership in deterministic serialization order, or an empty set.
 * @throws When required receipt content is invalid or SQLite cannot read it.
 */
export function readThreadReadReceipt(
  userDb: UserDb,
  workspaceId: string,
  threadId: string,
  itemIds?: readonly string[]
): string[] {
  WorkspaceIdSchema.parse(workspaceId);
  ThreadIdSchema.parse(threadId);
  const selected =
    itemIds === undefined ? undefined : [...new Set(itemIdsSchema.parse(itemIds))].sort();
  if (selected?.length === 0) return [];

  if (selected === undefined)
    return decodeReceiptRows(
      userDb.sqlite
        .prepare(
          `SELECT schema_version AS schemaVersion, item_id AS itemId
           FROM thread_read_receipts
           WHERE workspace_id = ? AND thread_id = ?
           ORDER BY item_id`
        )
        .all(workspaceId, threadId) as ReceiptRow[]
    );

  let rows: ReceiptRow[] = [];
  for (let offset = 0; offset < selected.length; offset += selectedChunkSize) {
    const chunk = selected.slice(offset, offset + selectedChunkSize);
    rows = rows.concat(
      userDb.sqlite
        .prepare(
          `SELECT schema_version AS schemaVersion, item_id AS itemId
           FROM thread_read_receipts
           WHERE workspace_id = ? AND thread_id = ?
             AND item_id IN (${chunk.map(() => '?').join(',')})
           ORDER BY item_id`
        )
        .all(workspaceId, threadId, ...chunk) as ReceiptRow[]
    );
  }
  return decodeReceiptRows(rows);
}

/**
 * Inserts admitted read Item identities idempotently under the User-owned native transaction.
 * The bridge acknowledges commit without returning membership. Identifier order is storage
 * only and has no chronological meaning.
 *
 * @param userDb Existing database of the authenticated User.
 * @param workspaceId Workspace that contains the Thread.
 * @param threadId Thread whose receipt advances.
 * @param itemIds Eligible completed message identities validated by the caller.
 * @returns Nothing; the FULL acknowledgement is the commit proof.
 * @throws When identifiers or required stored content are invalid, or SQLite fails.
 */
export function applyControlThreadReadReceipt(
  userDb: UserDb,
  workspaceId: string,
  threadId: string,
  itemIds: readonly string[]
): void {
  assertControlProductWriter(userDb.sqlite);
  WorkspaceIdSchema.parse(workspaceId);
  ThreadIdSchema.parse(threadId);
  const selected = [...new Set(itemIdsSchema.parse(itemIds))].sort();
  if (selected.length === 0) return;

  const insert = userDb.sqlite.prepare(
    `INSERT OR IGNORE INTO thread_read_receipts (workspace_id, thread_id, item_id, schema_version)
     VALUES (?, ?, ?, ?)`
  );
  const schemaVersion = writeRetainedV1({}).schemaVersion;
  for (const itemId of selected) insert.run(workspaceId, threadId, itemId, schemaVersion);

  const stored = readThreadReadReceipt(userDb, workspaceId, threadId, selected);
  if (
    stored.length !== selected.length ||
    stored.some((itemId, index) => itemId !== selected[index])
  )
    throw new Error(THREAD_READ_RECEIPT_INVALID);
}
