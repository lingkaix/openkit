import { isDeepStrictEqual } from 'node:util';
import {
  ActorRefSchema,
  UserIdSchema,
  VaultReferenceIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { z } from 'zod';
import {
  DEFAULT_IDEMPOTENCY_TTL_MS,
  StorageOperationRefusalError,
  type StorageReadTx,
  type StorageWriteTx,
  type StoredIdempotencyReceipt,
  storageIdempotencyKey,
} from '../storage/core-write-operation-table.js';

// Private allocation bound shared with the stopped inventory's payload preflight.
export const MAX_TRANSFER_BYTES = 64 * 1024 * 1024;
const CREATE_REFERENCE = 'vault.reference.create';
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

const otherCreationScope = creationScope
  .extend({
    owner: z.string(),
    commandName: z.enum(['vault.secret-create', 'vault.user-secret-create']),
  })
  .refine(({ owner, commandName }) =>
    commandName === 'vault.secret-create'
      ? owner.startsWith('workspace:') &&
        WorkspaceIdSchema.safeParse(owner.slice('workspace:'.length)).success
      : owner.startsWith('user:') && UserIdSchema.safeParse(owner.slice('user:'.length)).success
  );
const referenceScopes = z.union([creationScope, otherCreationScope]);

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

/** Reconstruct the admitted scope before trusting it to identify a different owner. */
function receiptOwner(receipt: StoredIdempotencyReceipt, referenceId?: string) {
  if (
    !z.uuid().safeParse(receipt.requestId).success ||
    receipt.responseKind !== 'vault-reference' ||
    !VaultReferenceIdSchema.safeParse(receipt.responseId).success ||
    !digest.safeParse(receipt.requestKey).success
  )
    invalidHistory();
  let scope: unknown;
  try {
    scope = JSON.parse(receipt.scopeJson);
  } catch {
    invalidHistory();
  }
  const parsed = (
    receipt.commandName === ROTATE_SERVER ? rotationScope : referenceScopes
  ).safeParse(scope);
  if (
    !parsed.success ||
    !ActorRefSchema.safeParse({
      kind: parsed.data.actorKind,
      id: parsed.data.actorId,
      ...(parsed.data.actorKind === 'user' ? {} : { responsibleUserId: null }),
    }).success ||
    storageIdempotencyKey(receipt.commandName, receipt.requestId, parsed.data) !==
      receipt.requestKey
  )
    invalidHistory();
  if ('referenceId' in parsed.data) {
    // A fresh command concerns either end of a broken link. Only the stopped
    // inventory needs to check links wholly outside the requested reference.
    if (
      referenceId !== undefined &&
      parsed.data.referenceId !== referenceId &&
      receipt.responseId !== referenceId
    )
      return null;
    if (parsed.data.referenceId !== receipt.responseId) invalidHistory();
  }
  return parsed.data.owner;
}

const timestamp = z.iso.datetime({ offset: true });
function ordinaryExpiry(start: string, end: string | null) {
  if (!end || !timestamp.safeParse(start).success || !timestamp.safeParse(end).success)
    invalidHistory();
  const expiry = Date.parse(end);
  if (expiry - Date.parse(start) !== DEFAULT_IDEMPOTENCY_TTL_MS) invalidHistory();
  return expiry;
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
    const retained = tx.get<{ createdAt: string; expiresAt: string | null }>(
      'SELECT created_at AS createdAt, expires_at AS expiresAt FROM idempotency_requests WHERE request_key=?',
      key
    );
    if (retained && ordinaryExpiry(retained.createdAt, retained.expiresAt) > nowMs)
      invalidHistory();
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
    instant(receipt.createdAt) !== instant(start) ||
    !receipt.expiresAt ||
    instant(receipt.expiresAt) !== until
  )
    invalidHistory();
  if (receiptOwner(receipt) !== 'core') invalidHistory();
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
    CREATE_REFERENCE,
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

// Neither the inventory size query nor an owner-first walk covers orphaned or apparently
// expired rows. Bound the descriptor before projecting it and keep only one row at a time.
function assertReceiptLinks(
  tx: StorageReadTx,
  command: string,
  nowMs: number,
  referenceId?: string
) {
  if (!Number.isSafeInteger(nowMs)) invalidHistory();
  if (
    tx.get(
      `SELECT 1 FROM idempotency_requests WHERE command_name=? AND
    2048 + 2 * (octet_length(request_key)+octet_length(command_name)+octet_length(request_id)
      +octet_length(scope_json)+octet_length(input_hash)+octet_length(response_kind)
      +octet_length(response_id)+octet_length(created_at)+coalesce(octet_length(expires_at),0)) > ? LIMIT 1`,
      command,
      MAX_TRANSFER_BYTES
    )
  )
    invalidHistory('server-rotation-transfer-size');
  let after: string | undefined;
  for (;;) {
    const receipt: StoredIdempotencyReceipt | undefined = tx.get<StoredIdempotencyReceipt>(
      `SELECT request_key AS requestKey, command_name AS commandName, request_id AS requestId,
        scope_json AS scopeJson, input_hash AS inputHash, response_kind AS responseKind,
        response_id AS responseId, created_at AS createdAt, expires_at AS expiresAt
       FROM idempotency_requests WHERE command_name=? ${after === undefined ? '' : 'AND request_key>?'}
       ORDER BY request_key LIMIT 1`,
      command,
      ...(after === undefined ? [] : [after])
    );
    if (!receipt) return;
    const owner = receiptOwner(receipt, referenceId);
    after = receipt.requestKey;
    if (owner === null) continue;
    if (owner !== 'core') {
      if (
        tx.get(
          "SELECT 1 FROM vault_references WHERE reference_id=? AND owner_scope='server' AND secret_kind='mcp-credential'",
          receipt.responseId
        )
      )
        invalidHistory();
      continue;
    }
    if (ordinaryExpiry(receipt.createdAt, receipt.expiresAt) <= nowMs) continue;
    // Only proved expiry permits other timestamp spellings. Live transfer retains the
    // original canonical pair and still requires the forward owner checks below.
    instant(receipt.createdAt);
    instant(receipt.expiresAt!);
    const link =
      command === ROTATE_SERVER
        ? 'SELECT 1 FROM vault_server_rotations WHERE reference_id=? AND request_key=?'
        : `SELECT 1 FROM vault_references WHERE reference_id=? AND owner_scope='server'
          AND secret_kind='mcp-credential' AND CASE WHEN json_valid(creation_request_json)
          THEN json_extract(creation_request_json,'$.requestKey') END=?`;
    if (!tx.get(link, receipt.responseId, receipt.requestKey)) invalidHistory();
  }
}

export function assertLiveRotationLinks(tx: StorageReadTx, nowMs: number, referenceId?: string) {
  assertReceiptLinks(tx, ROTATE_SERVER, nowMs, referenceId);
}

export function assertServerRotationIndex(tx: StorageReadTx, nowMs?: number): void {
  if (nowMs !== undefined) {
    assertLiveRotationLinks(tx, nowMs);
    assertReceiptLinks(tx, CREATE_REFERENCE, nowMs);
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
