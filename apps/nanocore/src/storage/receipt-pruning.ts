import {
  type ExpiredWorkGrantCleanupResult,
  pruneExpiredWorkGrantsInTx,
} from '../policy/work-policy-grants.js';
import type { StorageReadTx, StorageScope } from './control-store.js';
import { assertAggregateSchemaVersion } from './retained-format-codec.js';
import { StorageOperationRefusalError } from './storage-operation-refusal.js';

export { type ExpiredWorkGrantCleanupResult, pruneExpiredWorkGrantsInTx };

/** Fixed bounded cleanup batch size for due receipts and expired work grants (S3 §4.5). */
export const RECEIPT_PRUNE_BATCH_LIMIT = 256;

/** Non-terminal Turn lifecycle states that pin an original `worker_environment.prepare` receipt (A-PRT-117). */
const NON_TERMINAL_TURN_STATES: ReadonlySet<string> = new Set([
  'queued',
  'running',
  'waiting',
  'cancelling',
]);

/** Candidate due receipt row evaluated before taking the bounded eligible batch. */
interface DueReceiptCandidateRow {
  readonly requestKey: string;
  readonly commandName: string;
  readonly responseKind: string;
  readonly responseId: string;
  readonly inputHash: string | null;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly schemaVersion: number;
}

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

/** The three Vault creation families whose owner rows hold durable `creation_request_json` proof. */
const VAULT_CREATION_FAMILIES: Readonly<
  Record<
    string,
    {
      readonly table: 'vault_references' | 'vault_grants' | 'vault_shares';
      readonly idColumn: 'reference_id' | 'grant_id' | 'share_id';
      readonly responseKind: 'vault-reference' | 'vault-grant' | 'vault-share';
    }
  >
> = {
  'vault.reference.create': {
    table: 'vault_references',
    idColumn: 'reference_id',
    responseKind: 'vault-reference',
  },
  'vault.grant.create': {
    table: 'vault_grants',
    idColumn: 'grant_id',
    responseKind: 'vault-grant',
  },
  'vault.share-create': {
    table: 'vault_shares',
    idColumn: 'share_id',
    responseKind: 'vault-share',
  },
};

/**
 * Distinguishes a malformed or contradictory receipt time interval from ordinary expiry
 * (A-PRT-106, S3 §4.5). Contradictory rows must never be deleted by pruning before replay checks
 * can refuse them with `recovery_required`.
 */
function hasMalformedReceiptInterval(
  candidate: Pick<DueReceiptCandidateRow, 'createdAt' | 'expiresAt'>,
  nowMs: number
): boolean {
  const createdAtMs = Date.parse(candidate.createdAt);
  const expiresAtMs = Date.parse(candidate.expiresAt);
  if (!Number.isFinite(createdAtMs) || !Number.isFinite(expiresAtMs)) return true;
  if (expiresAtMs <= createdAtMs) return true;
  if (expiresAtMs > nowMs) return true;
  return false;
}

function parseVaultCreationProof(
  raw: string | null
): { readonly requestKey: string; readonly inputHash: string } | null {
  if (typeof raw !== 'string') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== 2) return null;
  const { requestKey, inputHash } = record;
  if (
    typeof requestKey !== 'string' ||
    !SHA256_HEX_PATTERN.test(requestKey) ||
    typeof inputHash !== 'string' ||
    !SHA256_HEX_PATTERN.test(inputHash)
  ) {
    return null;
  }
  return { requestKey, inputHash };
}

/**
 * Pins any Vault creation receipt (`vault.reference.create`, `vault.grant.create`,
 * `vault.share-create`) unless its owner row unambiguously carries the matching, unique
 * `creation_request_json` proof and creation timestamp (A-PRT-103/106/109, S3 §4.5).
 *
 * Without surviving owner proof, the expired receipt is the last evidence of the creation and
 * deleting it would let a repeat create a duplicate secret, grant, or share.
 */
function isVaultCreationReceiptPinnedInTx(
  tx: StorageReadTx,
  candidate: DueReceiptCandidateRow
): boolean {
  const family = VAULT_CREATION_FAMILIES[candidate.commandName];
  if (!family) return false;
  if (candidate.responseKind !== family.responseKind || candidate.inputHash === null) {
    return true;
  }
  const hasProofColumn =
    tx.get(
      `SELECT 1 FROM pragma_table_info('${family.table}') WHERE name = 'creation_request_json'`
    ) !== undefined;
  if (!hasProofColumn) return true;

  const ownerRow = tx.get<{
    readonly createdAt: string;
    readonly creationRequestJson: string | null;
  }>(
    `SELECT created_at AS createdAt, creation_request_json AS creationRequestJson
     FROM ${family.table}
     WHERE ${family.idColumn} = ?`,
    candidate.responseId
  );
  if (!ownerRow) return true;

  const proof = parseVaultCreationProof(ownerRow.creationRequestJson);
  if (
    !proof ||
    proof.requestKey !== candidate.requestKey ||
    proof.inputHash !== candidate.inputHash
  ) {
    return true;
  }
  const receiptCreatedAtMs = Date.parse(candidate.createdAt);
  const ownerCreatedAtMs = Date.parse(ownerRow.createdAt);
  if (
    !Number.isFinite(receiptCreatedAtMs) ||
    !Number.isFinite(ownerCreatedAtMs) ||
    ownerCreatedAtMs !== receiptCreatedAtMs
  ) {
    return true;
  }
  const matchingOrMalformed = tx.get<{ readonly count: number }>(
    `SELECT count(*) AS count
     FROM ${family.table}
     WHERE creation_request_json IS NOT NULL
       AND (
         NOT json_valid(creation_request_json)
         OR json_extract(creation_request_json, '$.requestKey') = ?
       )`,
    candidate.requestKey
  );
  return matchingOrMalformed?.count !== 1;
}

/** Result of one bounded receipt-pruning pass inside a serialized owner transaction. */
export interface ReceiptPrunePassResult {
  readonly deletedKeys: readonly string[];
  readonly skippedPinnedCount: number;
  readonly hasMoreEligible: boolean;
}

/**
 * Checks whether the current store holds an active `legal-hold` that blocks physical deletion and
 * compaction (never expiry or revocation, S3 §4.5).
 */
export function hasActiveLegalHoldInTx(tx: StorageReadTx, scope: StorageScope): boolean {
  if (scope !== 'core' && scope !== 'workspace') return false;
  const heldBundle = tx.get<{ readonly present: number }>(
    `SELECT 1 AS present
     FROM evidence_bundles
     WHERE retention_class = 'legal-hold'
     LIMIT 1`
  );
  if (heldBundle) return true;
  if (scope === 'workspace') {
    const hasQuarantineTable =
      tx.get(
        `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'workspace_quarantine_records'`
      ) !== undefined;
    if (hasQuarantineTable) {
      const hasPayloadJson =
        tx.get(
          `SELECT 1 FROM pragma_table_info('workspace_quarantine_records') WHERE name = 'payload_json'`
        ) !== undefined;
      if (hasPayloadJson) {
        const qRows = tx.all<{ readonly payloadJson: string }>(
          `SELECT payload_json AS payloadJson
           FROM workspace_quarantine_records
           WHERE resolved_at IS NULL`
        );
        for (const row of qRows) {
          try {
            const parsed = JSON.parse(row.payloadJson) as { readonly retentionClass?: unknown };
            if (parsed.retentionClass === 'legal-hold') return true;
          } catch {
            // Fail closed: damaged quarantine proof blocks physical deletion.
            return true;
          }
        }
      } else {
        const heldQuarantine = tx.get<{ readonly present: number }>(
          `SELECT 1 AS present
           FROM workspace_quarantine_records
           WHERE resolved_at IS NULL
             AND retention_class = 'legal-hold'
           LIMIT 1`
        );
        if (heldQuarantine) return true;
      }
    }
  }
  return false;
}

/**
 * Checks whether a `worker_environment.prepare` receipt is pinned by its exact original non-terminal
 * direct publication Turn (A-PRT-117, S3 §4.5).
 *
 * Throws `recovery_required` when a referenced Turn proof is damaged or missing so a damaged proof
 * is never silently skipped as eligible.
 */
function isPreparationReceiptPinnedInTx(
  tx: StorageReadTx,
  scope: StorageScope,
  candidate: DueReceiptCandidateRow
): boolean {
  if (candidate.commandName !== 'worker_environment.prepare') return false;
  if (scope !== 'workspace' || candidate.responseKind !== 'turn') {
    throw new StorageOperationRefusalError('recovery_required', {
      check: 'receipt-prepare-pin-proof',
      stage: 'validate',
    });
  }
  const turn = tx.get<{ readonly status: string }>(
    `SELECT status FROM control_turns WHERE id = ?`,
    candidate.responseId
  );
  if (!turn) {
    throw new StorageOperationRefusalError('recovery_required', {
      check: 'receipt-prepare-turn-missing',
      stage: 'validate',
    });
  }
  return NON_TERMINAL_TURN_STATES.has(turn.status);
}

/**
 * Selects up to `limit` (default 256) eligible expired `idempotency_requests` keys in indexed
 * `(expires_at, request_key)` order, filtering held, pinned, and otherwise ineligible rows BEFORE
 * taking the batch limit so an old pinned prefix can never starve newer eligible rows (S3 §4.5).
 */
export function selectEligibleExpiredReceiptKeysInTx(
  tx: StorageReadTx,
  input: {
    readonly scope: StorageScope;
    readonly nowIso: string;
    readonly limit?: number | undefined;
    readonly legalHold?: boolean | undefined;
    /** Optional extra predicate for owner-pinned receipts (returns true to keep pinned). */
    readonly isPinned?: ((candidate: DueReceiptCandidateRow) => boolean) | undefined;
  }
): {
  readonly eligibleKeys: readonly string[];
  readonly skippedPinnedCount: number;
  readonly hasMoreEligible: boolean;
} {
  const limit = input.limit ?? RECEIPT_PRUNE_BATCH_LIMIT;
  if (limit <= 0) return { eligibleKeys: [], skippedPinnedCount: 0, hasMoreEligible: false };
  const nowMs = Date.parse(input.nowIso);
  if (!Number.isFinite(nowMs)) {
    throw new StorageOperationRefusalError('invalid_request', {
      check: 'receipt-prune-now',
      stage: 'validate',
    });
  }
  const legalHold = input.legalHold ?? hasActiveLegalHoldInTx(tx, input.scope);
  if (legalHold) {
    return { eligibleKeys: [], skippedPinnedCount: 0, hasMoreEligible: false };
  }

  const hasInputHashColumn =
    tx.get(`SELECT 1 FROM pragma_table_info('idempotency_requests') WHERE name = 'input_hash'`) !==
    undefined;
  const inputHashSelect = hasInputHashColumn ? 'input_hash AS inputHash' : 'NULL AS inputHash';

  const eligibleKeys: string[] = [];
  let skippedPinnedCount = 0;
  let hasMoreEligible = false;
  let cursorExpiresAt: string | null = null;
  let cursorKey: string | null = null;
  const pageSize = Math.max(limit, RECEIPT_PRUNE_BATCH_LIMIT);

  for (;;) {
    const rows: DueReceiptCandidateRow[] =
      cursorExpiresAt === null
        ? tx.all<DueReceiptCandidateRow>(
            `SELECT
               request_key AS requestKey,
               command_name AS commandName,
               response_kind AS responseKind,
               response_id AS responseId,
               ${inputHashSelect},
               created_at AS createdAt,
               expires_at AS expiresAt,
               schema_version AS schemaVersion
             FROM idempotency_requests
             WHERE expires_at IS NOT NULL AND expires_at <= ?
             ORDER BY expires_at ASC, request_key ASC
             LIMIT ?`,
            input.nowIso,
            pageSize
          )
        : tx.all<DueReceiptCandidateRow>(
            `SELECT
               request_key AS requestKey,
               command_name AS commandName,
               response_kind AS responseKind,
               response_id AS responseId,
               ${inputHashSelect},
               created_at AS createdAt,
               expires_at AS expiresAt,
               schema_version AS schemaVersion
             FROM idempotency_requests
             WHERE expires_at IS NOT NULL AND expires_at <= ?
               AND (expires_at > ? OR (expires_at = ? AND request_key > ?))
             ORDER BY expires_at ASC, request_key ASC
             LIMIT ?`,
            input.nowIso,
            cursorExpiresAt,
            cursorExpiresAt,
            cursorKey,
            pageSize
          );

    if (rows.length === 0) break;

    for (const row of rows) {
      assertAggregateSchemaVersion(row.schemaVersion, 1);
      const pinned =
        hasMalformedReceiptInterval(row, nowMs) ||
        isPreparationReceiptPinnedInTx(tx, input.scope, row) ||
        isVaultCreationReceiptPinnedInTx(tx, row) ||
        (input.isPinned ? input.isPinned(row) : false);
      if (pinned) {
        skippedPinnedCount += 1;
        continue;
      }
      if (eligibleKeys.length < limit) {
        eligibleKeys.push(row.requestKey);
      } else {
        hasMoreEligible = true;
        return { eligibleKeys, skippedPinnedCount, hasMoreEligible };
      }
    }

    if (rows.length < pageSize) break;
    const last = rows[rows.length - 1]!;
    cursorExpiresAt = last.expiresAt;
    cursorKey = last.requestKey;
  }

  return { eligibleKeys, skippedPinnedCount, hasMoreEligible };
}

/**
 * Executes one bounded receipt-pruning batch through the runner-supplied private delete callback
 * (never participant SQL, S3 §4.5).
 */
export function pruneExpiredReceiptsInTx(
  tx: StorageReadTx,
  input: {
    readonly scope: StorageScope;
    readonly nowIso: string;
    readonly limit?: number | undefined;
    readonly legalHold?: boolean | undefined;
    readonly isPinned?: ((candidate: DueReceiptCandidateRow) => boolean) | undefined;
    readonly executePrivateDelete: (nowIso: string, keys: readonly string[]) => number;
  }
): ReceiptPrunePassResult {
  const selection = selectEligibleExpiredReceiptKeysInTx(tx, input);
  if (selection.eligibleKeys.length === 0) {
    return {
      deletedKeys: [],
      skippedPinnedCount: selection.skippedPinnedCount,
      hasMoreEligible: false,
    };
  }
  const deletedCount = input.executePrivateDelete(input.nowIso, selection.eligibleKeys);
  if (deletedCount !== selection.eligibleKeys.length) {
    throw new StorageOperationRefusalError('recovery_required', {
      check: 'receipt-prune-count',
      stage: 'apply',
    });
  }
  return {
    deletedKeys: selection.eligibleKeys,
    skippedPinnedCount: selection.skippedPinnedCount,
    hasMoreEligible: selection.hasMoreEligible,
  };
}
