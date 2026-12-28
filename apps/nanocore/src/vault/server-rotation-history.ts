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

export function invalidHistory(
  check: 'server-rotation-history' | 'server-rotation-transfer-size' = 'server-rotation-history'
): never {
  throw new StorageOperationRefusalError('recovery_required', {
    owner: 'Vault',
    stage: 'replay',
    check,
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
  if (!VaultReferenceIdSchema.safeParse(id).success) invalidHistory();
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
  const keys = new Set<string>();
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
      if (keys.has(row.requestKey)) invalidHistory();
      keys.add(row.requestKey);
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
  if (nowMs >= until) {
    // An earlier owner timestamp cannot expire a still-live receipt.
    const retained = tx.get<{ expiresAt: string }>(
      'SELECT expires_at AS expiresAt FROM idempotency_requests WHERE request_key=?',
      key
    );
    if (retained && instant(retained.expiresAt) > nowMs) invalidHistory();
    return null;
  }
  const receipt = tx.get<StoredIdempotencyReceipt>(
    `SELECT request_key AS requestKey, command_name AS commandName, request_id AS requestId,
       scope_json AS scopeJson, input_hash AS inputHash, response_kind AS responseKind,
       response_id AS responseId, created_at AS createdAt, expires_at AS expiresAt
     FROM idempotency_requests WHERE request_key=? AND schema_version=1
       AND response_json IS NULL AND acknowledged_at IS NULL
       AND command_name=? AND response_id=? AND expires_at=?`,
    key,
    command,
    id,
    new Date(until).toISOString()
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
  createdBy: string | null,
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
  const pair = livePair(
    tx,
    id,
    'vault.reference.create',
    parsed.data.requestKey,
    parsed.data.inputHash,
    createdAt,
    nowMs
  );
  if (pair) {
    if (!createdBy) invalidHistory();
    try {
      const creator = ActorRefSchema.parse(JSON.parse(createdBy));
      const scope = creationScope.parse(JSON.parse(pair.scopeJson));
      if (creator.kind !== scope.actorKind || creator.id !== scope.actorId) invalidHistory();
    } catch {
      invalidHistory();
    }
  }
  return pair;
}

/** A migration boundary cannot account for a receipt from a proof-bearing writer. */
export function assertLiveRotationLinks(tx: StorageReadTx, nowMs: number, referenceId?: string) {
  if (!Number.isSafeInteger(nowMs)) invalidHistory();
  if (
    tx.get(
      `SELECT 1 FROM idempotency_requests r LEFT JOIN vault_server_rotations h
       ON h.request_key=r.request_key AND h.reference_id=r.response_id
       WHERE r.command_name=? AND r.expires_at>? AND h.request_key IS NULL
       ${referenceId === undefined ? '' : 'AND r.response_id=?'} LIMIT 1`,
      ROTATE_SERVER,
      new Date(nowMs).toISOString(),
      ...(referenceId === undefined ? [] : [referenceId])
    )
  )
    invalidHistory();
}

export function assertServerRotationIndex(tx: StorageReadTx, nowMs?: number): void {
  if (nowMs !== undefined) {
    assertLiveRotationLinks(tx, nowMs);
    // A withdrawn version-one item has neither material nor rotation history. Start at the
    // receipt so losing the reference cannot hide its creation. Either Server scope field
    // requires a match. An unreadable scope cannot establish that the receipt is unrelated.
    if (
      tx.get(
        `SELECT 1 FROM idempotency_requests i LEFT JOIN vault_references r
           ON r.reference_id=i.response_id AND r.owner_scope='server' AND r.secret_kind='mcp-credential'
         WHERE i.command_name='vault.reference.create' AND i.expires_at>?
           AND (r.reference_id IS NOT NULL OR CASE WHEN json_valid(i.scope_json) THEN
             coalesce(json_extract(i.scope_json,'$.owner')=? OR json_extract(i.scope_json,'$.commandName')=?, 1)
             ELSE 1 END)
           AND i.request_key IS NOT CASE WHEN json_valid(r.creation_request_json)
             THEN json_extract(r.creation_request_json,'$.requestKey') END LIMIT 1`,
        new Date(nowMs).toISOString(),
        creationScope.shape.owner.value,
        creationScope.shape.commandName.value
      )
    )
      invalidHistory();
  }
  if (
    tx.get(`SELECT 1 FROM vault_server_rotations h LEFT JOIN vault_references r
    ON r.reference_id=h.reference_id AND r.owner_scope='server' AND r.secret_kind='mcp-credential'
    WHERE r.reference_id IS NULL LIMIT 1`)
  )
    invalidHistory();
  if (
    tx.get(`SELECT 1 FROM vault_server_rotations WHERE request_key IS NOT NULL
        GROUP BY request_key HAVING count(*)>1 LIMIT 1`)
  )
    invalidHistory();
}

export function assertServerRotationHistory(tx: StorageReadTx, nowMs?: number): void {
  assertServerRotationIndex(tx, nowMs);
  for (const row of tx.all<{
    id: string;
    creation: string | null;
    creator: string | null;
    createdAt: string;
  }>(
    `SELECT reference_id AS id, creation_request_json AS creation, created_by_json AS creator,
       created_at AS createdAt FROM vault_references WHERE secret_kind='mcp-credential' AND owner_scope='server'`
  )) {
    serverRotationEvidence(tx, row.id, nowMs);
    if (nowMs !== undefined)
      serverCreationReceipt(tx, row.id, row.creation, row.creator, row.createdAt, nowMs);
  }
}
