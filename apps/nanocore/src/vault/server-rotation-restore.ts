import { isDeepStrictEqual } from 'node:util';
import type {
  StorageReadTx,
  StorageWriteTx,
  StoredIdempotencyReceipt,
} from '../storage/core-write-operation-table.js';
import { isServerMcpReference } from './server-mcp-authority.js';
import {
  appendServerRotation,
  assertServerRotationIndex,
  invalidHistory,
  MAX_TRANSFER_BYTES,
  ROTATE_SERVER,
  type RotationRow,
  serverCreationReceipt,
  serverRotationEvidence,
} from './server-rotation-history.js';
import {
  mapVaultReferenceRow,
  type SealedValue,
  SealedValueSchema,
  type VaultReferenceRow,
  type VaultSession,
  type VaultSessionRow,
} from './vault-native-codecs.js';
import { writeRestoredVaultRow } from './vault-storage.js';
import {
  deleteVaultValue,
  readVaultSession,
  restoredSession,
  SESSION_COLUMNS,
  writeVaultValue,
} from './vault-value-rows.js';

type Reference = VaultReferenceRow &
  Record<string, unknown> & { creation_request_json: string | null };
type Item<T> = {
  reference: Reference;
  sealed: { value: SealedValue; createdAt: string } | null;
  session: VaultSession | null;
  rows: RotationRow[];
  receipts: Map<string, { expected: StoredIdempotencyReceipt; original: T }>;
};

// Private payload budget per pinned view, independent of any public inventory or backup limit.
// Two KiB per row bounds even empty records to 32,768 per view. Each text byte is charged twice
// for JS strings. The receipt projection and the receipt owner's original coexist during transfer.
const SERVER_ITEMS = "owner_scope='server' AND secret_kind='mcp-credential'";

function checkTransferSize(tx: StorageReadTx, nowMs: number) {
  if (!Number.isSafeInteger(nowMs)) invalidHistory();
  const now = new Date(nowMs).toISOString();
  let remaining = MAX_TRANSFER_BYTES;
  for (const table of [
    'vault_references',
    'vault_material',
    'vault_session_fields',
    'vault_server_rotations',
    'idempotency_requests',
  ] as const) {
    // Include additive columns of the complete reference. Only schema names and scalar totals
    // cross this boundary before admission. SQLite can size TEXT and BLOB without returning them.
    const columns = tx.all<{ name: string }>('SELECT name FROM pragma_table_info(?)', table);
    if (!columns.length) invalidHistory();
    const sizes = columns.map(({ name }) => {
      if (!/^[a-z][a-z0-9_]*$/.test(name)) invalidHistory();
      return `coalesce(octet_length(t."${name}"),0) * CASE WHEN typeof(t."${name}")='text' THEN 2 ELSE 1 END`;
    });
    const receipt = table === 'idempotency_requests';
    const filter =
      table === 'vault_references'
        ? SERVER_ITEMS
        : table === 'vault_server_rotations'
          ? '1'
          : `${receipt ? "t.command_name IN ('vault.reference.create',?) AND t.expires_at>? AND " : ''}
        EXISTS (SELECT 1 FROM vault_references r WHERE r.reference_id=t.${receipt ? 'response_id' : 'reference_id'} AND ${SERVER_ITEMS})`;
    const size = tx.get<{ bytes: number }>(
      `SELECT coalesce(sum(2048+${sizes.join('+')}),0) AS bytes FROM ${table} t WHERE ${filter}`,
      ...(receipt ? [ROTATE_SERVER, now] : [])
    );
    if (!size || !Number.isSafeInteger(size.bytes) || size.bytes < 0) invalidHistory();
    remaining -= size.bytes * (receipt ? 2 : 1);
    if (remaining < 0) invalidHistory('server-rotation-transfer-size');
  }
}

function inventory<T>(
  tx: StorageReadTx,
  nowMs: number,
  readReceipt: (expected: StoredIdempotencyReceipt) => T
) {
  checkTransferSize(tx, nowMs);
  assertServerRotationIndex(tx, nowMs);
  const items = new Map<string, Item<T>>();
  const keys = new Set<string>();
  for (const reference of tx.all<Reference>(
    "SELECT * FROM vault_references WHERE owner_scope='server' AND secret_kind='mcp-credential'"
  )) {
    const id = reference.reference_id;
    if (!isServerMcpReference(mapVaultReferenceRow(reference)) || items.has(id)) invalidHistory();
    const material = tx.get<SealedValue & VaultSessionRow & { createdAt: string }>(
      `SELECT material_version,format_version AS formatVersion,nonce,ciphertext,created_at AS createdAt, ${SESSION_COLUMNS}
        FROM vault_material m WHERE reference_id=?`,
      id
    );
    let sealed: Item<T>['sealed'] = null;
    if (material) {
      const { createdAt, formatVersion, nonce, ciphertext } = material;
      const value = { formatVersion, nonce, ciphertext };
      if (!Number.isFinite(Date.parse(createdAt)) || !SealedValueSchema.safeParse(value).success)
        invalidHistory();
      sealed = { value, createdAt };
    }
    const { rows, receipts } = serverRotationEvidence(tx, id, nowMs);
    const creation = serverCreationReceipt(
      tx,
      id,
      reference.creation_request_json,
      reference.created_by_json ?? null,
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
    items.set(id, {
      reference,
      sealed,
      session: material ? readVaultSession(tx, id, material) : null,
      rows,
      receipts: originals,
    });
  }
  return items;
}

let consume: <T>(source: Source<T>, nowMs: number) => Map<string, Item<T>>;
class Source<T> {
  #items: Map<string, Item<T>> | undefined;
  readonly #nowMs: number;
  constructor(nowMs: number, items: Map<string, Item<T>>) {
    this.#items = items;
    this.#nowMs = nowMs;
  }
  static {
    consume = <T>(source: Source<T>, nowMs: number) => {
      const items = source.#items;
      source.#items = undefined;
      if (!items || nowMs !== source.#nowMs) invalidHistory();
      return items;
    };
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
      return (
        restoredSession(source.session, stage.session)?.invalidatedAt !==
        stage.session?.invalidatedAt
      );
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
  const replaced = consume(source, options.nowMs);
  const stage = inventory(tx, options.nowMs, () => null);
  for (const [id, item] of replaced) {
    const other = stage.get(id);
    if (other && !compatible(item, other)) continue;
    if (!other && tx.get('SELECT 1 FROM vault_references WHERE reference_id=?', id))
      invalidHistory();
    // A live pair already present on the stage had to validate against its own reference.
    // Transferring the missing half would conceal an inconsistent earlier view.
    for (const key of item.receipts.keys()) {
      if (
        !other?.receipts.has(key) &&
        tx.get('SELECT 1 FROM idempotency_requests WHERE request_key=?', key)
      )
        invalidHistory();
    }
    writeRestoredVaultRow(tx, 'vault_references', item.reference);
    if (item.sealed)
      writeVaultValue(
        tx,
        id,
        item.reference.current_version,
        item.sealed.value,
        item.sealed.createdAt,
        item.session
      );
    else deleteVaultValue(tx, id);
    for (const row of item.rows.slice(other?.rows.length ?? 0)) {
      appendServerRotation(tx, row);
    }
    for (const [key, { original }] of item.receipts)
      if (!other?.receipts.has(key)) options.transferReceipt(original);
  }
  // Release both private maps before checking that no required transfer was omitted.
  replaced.clear();
  stage.clear();
  inventory(tx, options.nowMs, () => null);
}
