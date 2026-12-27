import { isDeepStrictEqual } from 'node:util';
import type {
  StorageReadTx,
  StorageWriteTx,
  StoredIdempotencyReceipt,
} from '../storage/core-write-operation-table.js';
import { isServerMcpReference } from './server-mcp-authority.js';
import {
  appendServerRotation,
  assertServerRotationHistory,
  invalidHistory,
  type RotationRow,
  serverCreationReceipt,
  serverRotationEvidence,
} from './server-rotation-history.js';
import {
  mapVaultReferenceRow,
  type SealedValue,
  SealedValueSchema,
  type VaultReferenceRow,
} from './vault-native-codecs.js';
import { writeRestoredVaultRow } from './vault-storage.js';
import { deleteVaultValue, writeVaultValue } from './vault-value-rows.js';

type Reference = VaultReferenceRow &
  Record<string, unknown> & { creation_request_json: string | null };
type Item<T> = {
  reference: Reference;
  sealed: { value: SealedValue; createdAt: string } | null;
  rows: RotationRow[];
  receipts: Map<string, { expected: StoredIdempotencyReceipt; original: T }>;
};

// This copy lives only until the next private transaction in the stopped process. Fail before allocating
// an unbounded inventory. The limit is a memory budget for this transfer, not a retained format limit.
const MAX_TRANSFER_BYTES = 64 * 1024 * 1024;
function inventory<T>(
  tx: StorageReadTx,
  nowMs: number,
  readReceipt: (expected: StoredIdempotencyReceipt) => T
) {
  if (!Number.isSafeInteger(nowMs)) invalidHistory();
  const size = tx.get<{ bytes: number }>(`SELECT
    (SELECT COALESCE(sum(2048+length(display_name)+length(COALESCE(fields_json,''))+length(COALESCE(destinations_json,''))),0)
     FROM vault_references WHERE owner_scope='server' AND secret_kind='mcp-credential') +
    (SELECT COALESCE(sum(length(ciphertext)),0) FROM vault_material JOIN vault_references USING(reference_id)
     WHERE owner_scope='server' AND secret_kind='mcp-credential') +
    (SELECT count(*)*2048 FROM vault_server_rotations) AS bytes`);
  if (!size || !Number.isSafeInteger(size.bytes) || size.bytes > MAX_TRANSFER_BYTES)
    invalidHistory();
  assertServerRotationHistory(tx, nowMs);
  const items = new Map<string, Item<T>>();
  const keys = new Set<string>();
  for (const reference of tx.all<Reference>(
    "SELECT * FROM vault_references WHERE owner_scope='server' AND secret_kind='mcp-credential'"
  )) {
    const id = reference.reference_id;
    if (!isServerMcpReference(mapVaultReferenceRow(reference)) || items.has(id)) invalidHistory();
    const material = tx.get<SealedValue & { createdAt: string }>(
      `SELECT format_version AS formatVersion,nonce,ciphertext,created_at AS createdAt
        FROM vault_material WHERE reference_id=?`,
      id
    );
    let sealed: Item<T>['sealed'] = null;
    if (material) {
      const { createdAt, ...value } = material;
      if (!Number.isFinite(Date.parse(createdAt)) || !SealedValueSchema.safeParse(value).success)
        invalidHistory();
      sealed = { value, createdAt };
    }
    const { rows, receipts } = serverRotationEvidence(tx, id, nowMs);
    const creation = serverCreationReceipt(
      tx,
      id,
      reference.creation_request_json,
      reference.created_at,
      nowMs
    );
    if (creation) receipts.push(creation);
    const originals: Item<T>['receipts'] = new Map();
    for (const expected of receipts) {
      if (keys.has(expected.requestKey)) invalidHistory();
      keys.add(expected.requestKey);
      originals.set(expected.requestKey, { expected, original: readReceipt(expected) });
    }
    items.set(id, { reference, sealed, rows, receipts: originals });
  }
  return items;
}

class Source<T> {
  #items: Map<string, Item<T>> | undefined;
  constructor(
    private readonly nowMs: number,
    items: Map<string, Item<T>>
  ) {
    this.#items = items;
  }
  static take<T>(source: Source<T>, nowMs: number) {
    const items = source.#items;
    source.#items = undefined;
    if (!items || nowMs !== source.nowMs) invalidHistory();
    return items;
  }
  toJSON(): never {
    return invalidHistory();
  }
}
export type ServerRotationSource<T> = Source<T>;

/** Called only on the private comparison copy before its reader closes. */
export function readServerRotationSource<T>(
  tx: StorageReadTx,
  nowMs: number,
  readReceipt: (expected: StoredIdempotencyReceipt) => T
): ServerRotationSource<T> {
  return new Source(nowMs, inventory(tx, nowMs, readReceipt));
}

function compatible<T>(source: Item<T>, stage: Item<null>) {
  const a = source.reference;
  const b = stage.reference;
  if (
    a.created_at !== b.created_at ||
    a.created_by_json !== b.created_by_json ||
    a.creation_request_json !== b.creation_request_json ||
    a.fields_json !== b.fields_json
  )
    invalidHistory();
  const count = Math.min(source.rows.length, stage.rows.length);
  for (let i = 0; i < count; i++)
    if (!isDeepStrictEqual(source.rows[i], stage.rows[i])) invalidHistory();
  for (const [key, receipt] of source.receipts) {
    const other = stage.receipts.get(key);
    if (other && !isDeepStrictEqual(receipt.expected, other.expected)) invalidHistory();
  }
  if (a.current_version === b.current_version) {
    if (a.status === b.status) {
      if (!isDeepStrictEqual(source.sealed, stage.sealed) || !isDeepStrictEqual(a, b))
        invalidHistory();
      return false;
    }
    return a.status === 'revoked';
  }
  const newer = a.current_version > b.current_version;
  if ((newer ? b : a).status === 'revoked') invalidHistory();
  return newer;
}

/** The stopped restore owner proves lineage and exclusion before this single staged Core write. */
export function reconcileServerRotations<T>(
  tx: StorageWriteTx,
  source: ServerRotationSource<T>,
  options: { nowMs: number; transferReceipt: (original: T) => void }
): void {
  const replaced = Source.take(source, options.nowMs);
  const stage = inventory(tx, options.nowMs, () => null);
  for (const [id, item] of replaced) {
    const other = stage.get(id);
    if (other && !compatible(item, other)) continue;
    if (!other && tx.get('SELECT 1 FROM vault_references WHERE reference_id=?', id))
      invalidHistory();
    writeRestoredVaultRow(tx, 'vault_references', item.reference);
    if (item.sealed)
      writeVaultValue(
        tx,
        id,
        item.reference.current_version,
        item.sealed.value,
        item.sealed.createdAt
      );
    else deleteVaultValue(tx, id);
    for (const row of item.rows.slice(other?.rows.length ?? 0)) {
      appendServerRotation(tx, row);
    }
    for (const [key, { original }] of item.receipts)
      if (!other?.receipts.has(key)) options.transferReceipt(original);
  }
  // Reject partial receipt transfers and collisions inside this same transaction.
  inventory(tx, options.nowMs, () => null);
}
