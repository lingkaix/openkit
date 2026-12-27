import { isDeepStrictEqual } from 'node:util';
import { ActorRefSchema, VaultReferenceIdSchema } from '@openkit/protocol';
import { z } from 'zod';
import {
  DEFAULT_IDEMPOTENCY_TTL_MS,
  StorageOperationRefusalError,
  type StorageReadTx,
  type StorageWriteTx,
  type StoredIdempotencyReceipt,
  storageIdempotencyKey,
} from '../storage/core-write-operation-table.js';

export const ROTATE_SERVER = 'vault.server-mcp-secret-rotate';
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const proof = z.strictObject({ requestKey: digest, inputHash: digest });
const scopeFields = {
  owner: z.literal('core'),
  actorKind: z.string().min(1),
  actorId: z.string().min(1),
};
const rotationScope = z.strictObject({ ...scopeFields, referenceId: VaultReferenceIdSchema });
const creationScope = z.strictObject({
  ...scopeFields,
  commandName: z.literal('vault.server-mcp-secret-create'),
});

export function invalidHistory(): never {
  throw new StorageOperationRefusalError('recovery_required', {
    owner: 'Vault',
    stage: 'replay',
    check: 'server-rotation-history',
  });
}

export type RotationRow = {
  referenceId: string;
  version: number;
  requestKey: string | null;
  inputHash: string | null;
  createdAt: string | null;
};

export function appendServerRotation(tx: StorageWriteTx, row: RotationRow) {
  tx.run(
    'INSERT INTO vault_server_rotations(reference_id,material_version,request_key,input_hash,created_at) VALUES(?,?,?,?,?)',
    row.referenceId,
    row.version,
    row.requestKey,
    row.inputHash,
    row.createdAt
  );
}

function instant(value: string) {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || new Date(ms).toISOString() !== value) invalidHistory();
  return ms;
}

/** Read from the reference, so a missing first or only transition cannot look like a fresh key. */
export function serverRotationHistory(tx: StorageReadTx, id: string) {
  const head = tx.get<{ version: number; status: string; material: number | null }>(
    `SELECT r.current_version AS version, r.status, m.material_version AS material
     FROM vault_references r LEFT JOIN vault_material m ON m.reference_id=r.reference_id
     WHERE r.reference_id=? AND r.owner_scope='server' AND r.secret_kind='mcp-credential' AND r.workspace_id IS NULL AND r.user_id IS NULL`,
    id
  );
  if (
    !head ||
    !Number.isSafeInteger(head.version) ||
    head.version < 1 ||
    (head.status === 'active'
      ? head.material !== head.version
      : head.status !== 'revoked' || head.material !== null)
  )
    invalidHistory();
  const rows = tx.all<RotationRow>(
    `SELECT reference_id AS referenceId, material_version AS version, request_key AS requestKey,
      input_hash AS inputHash, created_at AS createdAt FROM vault_server_rotations
     WHERE reference_id=? ORDER BY material_version`,
    id
  );
  let version = 1;
  for (const row of rows) {
    if (!Number.isSafeInteger(row.version) || row.version <= version) invalidHistory();
    if (row.requestKey === null) {
      if (version !== 1 || row.inputHash !== null || row.createdAt !== null) invalidHistory();
    } else {
      if (
        row.version !== version + 1 ||
        !digest.safeParse(row.requestKey).success ||
        !digest.safeParse(row.inputHash).success ||
        !row.createdAt
      )
        invalidHistory();
      instant(row.createdAt);
    }
    version = row.version;
  }
  if (version !== head.version) invalidHistory();
  return rows;
}

/** Only the ordinary live pair is transferable. No new evidence is constructed from an expired row. */
function livePair(
  tx: StorageReadTx,
  id: string,
  command: string,
  key: string,
  hash: string,
  start: string,
  nowMs: number
): StoredIdempotencyReceipt | null {
  const until = instant(start) + DEFAULT_IDEMPOTENCY_TTL_MS;
  if (!Number.isSafeInteger(nowMs)) invalidHistory();
  if (nowMs >= until) return null;
  const receipt = tx.get<StoredIdempotencyReceipt>(
    `SELECT request_key AS requestKey, command_name AS commandName, request_id AS requestId,
       scope_json AS scopeJson, input_hash AS inputHash, response_kind AS responseKind,
       response_id AS responseId, created_at AS createdAt, expires_at AS expiresAt
     FROM idempotency_requests WHERE request_key=? AND schema_version=1
       AND response_json IS NULL AND acknowledged_at IS NULL`,
    key
  );
  if (
    !receipt ||
    receipt.commandName !== command ||
    receipt.responseId !== id ||
    receipt.responseKind !== 'vault-reference' ||
    receipt.inputHash !== hash ||
    !z.uuid().safeParse(receipt.requestId).success ||
    instant(receipt.createdAt) !== instant(start) ||
    !receipt.expiresAt ||
    instant(receipt.expiresAt) !== until
  )
    invalidHistory();
  let scope: unknown;
  try {
    scope = JSON.parse(receipt.scopeJson);
  } catch {
    invalidHistory();
  }
  const parsed = (command === ROTATE_SERVER ? rotationScope : creationScope).safeParse(scope);
  if (
    !parsed.success ||
    !ActorRefSchema.safeParse({
      kind: parsed.data.actorKind,
      id: parsed.data.actorId,
      ...(parsed.data.actorKind === 'user' ? {} : { responsibleUserId: null }),
    }).success ||
    ('referenceId' in parsed.data && parsed.data.referenceId !== id) ||
    storageIdempotencyKey(command, receipt.requestId, parsed.data) !== key
  )
    invalidHistory();
  return receipt;
}

export function checkRotationReceipt(
  tx: StorageReadTx,
  row: RotationRow,
  receipt: StoredIdempotencyReceipt
) {
  if (
    !row.requestKey ||
    !row.inputHash ||
    !row.createdAt ||
    !isDeepStrictEqual(
      livePair(
        tx,
        row.referenceId,
        ROTATE_SERVER,
        row.requestKey,
        row.inputHash,
        row.createdAt,
        instant(receipt.createdAt)
      ),
      receipt
    )
  )
    invalidHistory();
}

export function serverRotationEvidence(tx: StorageReadTx, id: string, nowMs?: number) {
  const rows = serverRotationHistory(tx, id);
  const receipts: StoredIdempotencyReceipt[] = [];
  if (nowMs !== undefined) {
    for (const row of rows) {
      if (row.requestKey === null) continue;
      if (!row.inputHash || !row.createdAt) invalidHistory();
      const pair = livePair(
        tx,
        id,
        ROTATE_SERVER,
        row.requestKey,
        row.inputHash,
        row.createdAt,
        nowMs
      );
      if (pair) receipts.push(pair);
    }
  }
  return { rows, receipts };
}

export function serverCreationReceipt(
  tx: StorageReadTx,
  id: string,
  json: string | null,
  createdAt: string,
  nowMs: number
) {
  if (json === null) return null;
  let input: unknown;
  try {
    input = JSON.parse(json);
  } catch {
    invalidHistory();
  }
  const parsed = proof.safeParse(input);
  if (!parsed.success) invalidHistory();
  return livePair(
    tx,
    id,
    'vault.reference.create',
    parsed.data.requestKey,
    parsed.data.inputHash,
    createdAt,
    nowMs
  );
}

export function assertServerRotationHistory(tx: StorageReadTx, nowMs?: number): void {
  if (
    tx.get(`SELECT 1 FROM vault_server_rotations h LEFT JOIN vault_references r
    ON r.reference_id=h.reference_id AND r.owner_scope='server' AND r.secret_kind='mcp-credential'
    WHERE r.reference_id IS NULL LIMIT 1`)
  )
    invalidHistory();
  for (const { id } of tx.all<{ id: string }>(
    "SELECT reference_id AS id FROM vault_references WHERE secret_kind='mcp-credential' AND owner_scope='server'"
  )) {
    if (!VaultReferenceIdSchema.safeParse(id).success) invalidHistory();
    serverRotationEvidence(tx, id, nowMs);
  }
}
