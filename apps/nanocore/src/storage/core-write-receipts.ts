import type Database from 'better-sqlite3';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import type { StageCommitOutcome } from './core-write-decision-word.js';
import type {
  CoreWriteFinalAckKind,
  ObservedIncarnationExitProof,
} from './core-write-final-ack.js';
import type { CoreWriteOriginalKey, CoreWriteReadbackEvidence } from './core-write-original-key.js';
import type { AbsoluteMonotonicDeadline } from './core-write-time.js';

/**
 * Internal verb scope stored in `idempotency_requests.command_name` for deciding write receipts
 * (SUP-W1-RECEIPTS-1214, A-P5, B-P4). No new receipt table is added; caller channels cannot write
 * or collide with this internal verb scope.
 */
export const CORE_WRITE_RECEIPT_COMMAND_NAME = 'core-write.receipt' as const;

/** Default replay retention window for settled deciding receipts (24 hours; unresolved writes are never pruned). */
export const DEFAULT_CORE_WRITE_RECEIPT_RETENTION_MS = 24 * 60 * 60 * 1000;

/** Existing durable receipt owner table in each database (SUP-W1-RECEIPTS-1214). */
export type CoreWriteReceiptOwnerKind =
  | 'core-idempotency-requests'
  | 'workspace-idempotency-requests'
  | 'user-idempotency-requests'
  | 'nanohost-native-original-owner';

/** Terminal commit dispositions persisted on deciding command receipts (A-P5, B-P4). */
export type CoreWriteReceiptDisposition = Exclude<
  CoreWriteFinalAckKind,
  'refused-no-write' | 'unknown'
>;

/** Durable deciding receipt projected from an existing receipt owner row (`idempotency_requests` / Native). */
export interface CoreWriteReceiptRecord {
  readonly ownerKind: CoreWriteReceiptOwnerKind;
  readonly requestKey: string;
  readonly commandName: typeof CORE_WRITE_RECEIPT_COMMAND_NAME;
  readonly originalKey: CoreWriteOriginalKey;
  readonly inputDigest: string;
  readonly disposition: CoreWriteReceiptDisposition;
  readonly revision: number | null;
  readonly stages: readonly StageCommitOutcome[];
  readonly responseJson: string | null;
  readonly createdAt: string;
  readonly expiresAt: string;
}

/** Exact in-transaction receipt lookup outcome before mutating domain rows (A-P5, B-P4, D4, I6). */
export type CoreWriteReceiptLookupResult =
  | {
      readonly status: 'match';
      readonly receipt: CoreWriteReceiptRecord;
    }
  | {
      readonly status: 'input-conflict';
      readonly expectedDigest: string;
      readonly observedDigest: string;
      readonly receipt: CoreWriteReceiptRecord;
    }
  | {
      readonly status: 'absent';
    };

/** Typed refusal thrown inside a writer transaction when a conflicting digest tries to reuse a committed original key (D4, D24). */
export class CoreWriteReceiptConflictError extends Error {
  constructor(
    readonly originalKey: CoreWriteOriginalKey,
    readonly expectedDigest: string,
    readonly observedDigest: string
  ) {
    super(
      `Deciding receipt key ${originalKey.kind}:${originalKey.scope}:${originalKey.key} already committed with a different input digest.`
    );
    this.name = 'CoreWriteReceiptConflictError';
  }
}

/** Input to record a deciding receipt in the SAME transaction as the write (A-P5, B-P4). */
export interface RecordDecidingReceiptInput {
  readonly ownerKind: CoreWriteReceiptOwnerKind;
  readonly originalKey: CoreWriteOriginalKey;
  readonly inputDigest: string;
  readonly disposition: CoreWriteReceiptDisposition;
  readonly revision?: number | null | undefined;
  readonly stages: readonly StageCommitOutcome[];
  readonly responseJson?: string | null | undefined;
  readonly replayReply?: unknown;
  readonly observedAt: string;
  readonly replayRetentionMs: number;
}

/**
 * Input for bounded pruning of deciding receipts (SUP-W1-RECEIPTS-1214 delete rule).
 * Receipts are kept until the original operation is settled and acknowledged and its replay window
 * ends; unresolved writes are NEVER pruned.
 */
export interface PruneDecidingReceiptsInput {
  readonly ownerKind: CoreWriteReceiptOwnerKind;
  readonly nowIso: string;
  readonly maxDeleteRows: number;
  readonly excludeOriginalKeys?: readonly string[] | undefined;
}

/** Input for off-Main receipt readback after a lost ACK or worker exit (A-P5, B-P4, D3, D6, D15). */
export interface OffMainReceiptReadbackInput {
  readonly databaseKey: string;
  readonly originalKey: CoreWriteOriginalKey;
  readonly inputDigest: string;
  readonly deadline: AbsoluteMonotonicDeadline;
  /**
   * Proof that the original writer incarnation has genuinely exited (Static Rule 6).
   * When `null`, an absent receipt MUST return `{ kind: 'still-unknown', reason: 'worker-alive' }`
   * and can NEVER prove non-commit (`D3`, `D15`).
   */
  readonly writerExitProof: ObservedIncarnationExitProof | null;
}

/** Synchronous in-transaction receipt store contract implemented over existing receipt owners. */
export interface CoreWriteReceiptStore {
  lookupInTx(
    sqlite: Database.Database,
    ownerKind: CoreWriteReceiptOwnerKind,
    originalKey: CoreWriteOriginalKey,
    inputDigest: string
  ): CoreWriteReceiptLookupResult;

  recordInTx(sqlite: Database.Database, input: RecordDecidingReceiptInput): CoreWriteReceiptRecord;

  pruneSettledInTx(sqlite: Database.Database, input: PruneDecidingReceiptsInput): number;
}

interface StoredReceiptMeta {
  readonly originalKey?: CoreWriteOriginalKey | undefined;
  readonly disposition?: CoreWriteReceiptDisposition | undefined;
  readonly revision?: number | null | undefined;
  readonly stages?: readonly StageCommitOutcome[] | undefined;
  readonly expiresAt?: string | undefined;
  readonly replayReply?: unknown;
}

const REPLAY_BIGINT_TAG = '__coreWriteBigInt' as const;

function encodeJsonSafeReplayValue(
  value: unknown,
  depth = 0
): { ok: true; value: unknown } | { ok: false } {
  if (depth > 24) return { ok: false };
  if (value === null || value === undefined) return { ok: true, value };
  const kind = typeof value;
  if (kind === 'string' || kind === 'number' || kind === 'boolean') return { ok: true, value };
  if (kind === 'bigint')
    return { ok: true, value: { [REPLAY_BIGINT_TAG]: (value as bigint).toString() } };
  if (kind !== 'object') return { ok: false };
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return { ok: false };
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      const encoded = encodeJsonSafeReplayValue(item, depth + 1);
      if (!encoded.ok) return { ok: false };
      out.push(encoded.value);
    }
    return { ok: true, value: out };
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return { ok: false };
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (k === REPLAY_BIGINT_TAG) return { ok: false };
    const encoded = encodeJsonSafeReplayValue(v, depth + 1);
    if (!encoded.ok) return { ok: false };
    out[k] = encoded.value;
  }
  return { ok: true, value: out };
}

function decodeJsonSafeReplayValue(value: unknown, depth = 0): unknown {
  if (depth > 24 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map((item) => decodeJsonSafeReplayValue(item, depth + 1));
  }
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec);
  if (
    keys.length === 1 &&
    keys[0] === REPLAY_BIGINT_TAG &&
    typeof rec[REPLAY_BIGINT_TAG] === 'string'
  ) {
    return BigInt(rec[REPLAY_BIGINT_TAG]);
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) {
    out[k] = decodeJsonSafeReplayValue(v, depth + 1);
  }
  return out;
}

/** Extracts a persisted exact-replay worker reply from a deciding receipt, if present (WA4/DA10). */
export function extractReplayReplyFromReceipt(receipt: CoreWriteReceiptRecord): unknown {
  const meta = parseReceiptMeta(receipt.responseJson);
  return meta.replayReply === undefined ? undefined : decodeJsonSafeReplayValue(meta.replayReply);
}

function hasReceiptOwnerTable(sqlite: Database.Database, tableName: string): boolean {
  return (
    drizzle(sqlite).get(
      sql`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ${tableName}`
    ) !== undefined
  );
}

function parseReceiptMeta(rawJson: string | null): StoredReceiptMeta {
  if (!rawJson) return {};
  try {
    const parsed = JSON.parse(rawJson) as unknown;
    if (parsed !== null && typeof parsed === 'object') {
      return parsed as StoredReceiptMeta;
    }
  } catch {
    // Ignore malformed metadata; fall back to row columns.
  }
  return {};
}

function normalizeDisposition(raw: string): CoreWriteReceiptDisposition {
  if (
    raw === 'product-committed' ||
    raw === 'audit-only-committed' ||
    raw === 'refusal-with-audit' ||
    raw === 'no-change' ||
    raw === 'exact-replay'
  ) {
    return raw;
  }
  return 'product-committed';
}

function computeExpiresAtIso(observedAt: string, replayRetentionMs: number): string {
  const baseMs = Date.parse(observedAt);
  const effectiveBase = Number.isFinite(baseMs) ? baseMs : Date.now();
  const safeRetention = Math.max(1_000, Math.floor(replayRetentionMs));
  return new Date(effectiveBase + safeRetention).toISOString();
}

function originalKeysEqual(a: CoreWriteOriginalKey, b: CoreWriteOriginalKey): boolean {
  return a.kind === b.kind && a.scope === b.scope && a.key === b.key;
}

/** Encodes a collision-free canonical `idempotency_requests.request_key` / Native `original_key` under the internal verb scope (WA1/DA18). */
export function formatCoreWriteReceiptKey(originalKey: CoreWriteOriginalKey): string {
  return `${CORE_WRITE_RECEIPT_COMMAND_NAME}:${JSON.stringify([originalKey.kind, originalKey.scope, originalKey.key])}`;
}

/** Reads an existing deciding receipt row from the database's existing receipt owner without requiring a write transaction. */
export function readDecidingReceiptRow(
  sqlite: Database.Database,
  ownerKind: CoreWriteReceiptOwnerKind,
  originalKey: CoreWriteOriginalKey
): CoreWriteReceiptRecord | null {
  const requestKey = formatCoreWriteReceiptKey(originalKey);
  if (ownerKind === 'nanohost-native-original-owner') {
    if (!hasReceiptOwnerTable(sqlite, 'lifecycle_original_commits')) {
      return null;
    }
    const row = drizzle(sqlite).get<{
      readonly originalKey: string;
      readonly committedState: string;
      readonly intentJson: string;
      readonly receiptDigest: string;
      readonly committedAt: string;
    }>(sql`
      SELECT original_key AS originalKey, committed_state AS committedState,
             intent_json AS intentJson, receipt_digest AS receiptDigest,
             committed_at AS committedAt
      FROM lifecycle_original_commits
      WHERE original_key = ${requestKey}
      LIMIT 1
    `);
    if (!row) return null;
    const meta = parseReceiptMeta(row.intentJson);
    if (meta.originalKey && !originalKeysEqual(meta.originalKey, originalKey)) {
      return null;
    }
    return {
      ownerKind,
      requestKey: row.originalKey,
      commandName: CORE_WRITE_RECEIPT_COMMAND_NAME,
      originalKey: meta.originalKey ?? originalKey,
      inputDigest: row.receiptDigest,
      disposition: normalizeDisposition(meta.disposition ?? row.committedState),
      revision: typeof meta.revision === 'number' ? meta.revision : null,
      stages: Array.isArray(meta.stages) ? meta.stages : [],
      responseJson: row.intentJson,
      createdAt: row.committedAt,
      expiresAt: meta.expiresAt ?? row.committedAt,
    };
  }

  if (!hasReceiptOwnerTable(sqlite, 'idempotency_requests')) {
    return null;
  }
  const row = drizzle(sqlite).get<{
    readonly requestKey: string;
    readonly commandName: string;
    readonly inputHash: string;
    readonly responseKind: string;
    readonly responseJson: string | null;
    readonly createdAt: string;
    readonly expiresAt: string | null;
  }>(sql`
    SELECT request_key AS requestKey, command_name AS commandName,
           input_hash AS inputHash, response_kind AS responseKind,
           response_json AS responseJson, created_at AS createdAt,
           expires_at AS expiresAt
    FROM idempotency_requests
    WHERE request_key = ${requestKey} AND command_name = ${CORE_WRITE_RECEIPT_COMMAND_NAME}
    LIMIT 1
  `);
  if (!row) return null;
  const meta = parseReceiptMeta(row.responseJson);
  if (meta.originalKey && !originalKeysEqual(meta.originalKey, originalKey)) {
    return null;
  }
  return {
    ownerKind,
    requestKey: row.requestKey,
    commandName: CORE_WRITE_RECEIPT_COMMAND_NAME,
    originalKey: meta.originalKey ?? originalKey,
    inputDigest: row.inputHash,
    disposition: normalizeDisposition(meta.disposition ?? row.responseKind),
    revision: typeof meta.revision === 'number' ? meta.revision : null,
    stages: Array.isArray(meta.stages) ? meta.stages : [],
    responseJson: row.responseJson,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt ?? row.createdAt,
  };
}

/** Looks up an existing deciding receipt inside the active writer SQLite transaction (A-P5, B-P4, D4, D24). */
export function lookupDecidingReceiptInTx(
  sqlite: Database.Database,
  ownerKind: CoreWriteReceiptOwnerKind,
  originalKey: CoreWriteOriginalKey,
  inputDigest: string
): CoreWriteReceiptLookupResult {
  const receipt = readDecidingReceiptRow(sqlite, ownerKind, originalKey);
  if (!receipt) {
    return { status: 'absent' };
  }
  if (receipt.inputDigest !== inputDigest) {
    return {
      status: 'input-conflict',
      expectedDigest: inputDigest,
      observedDigest: receipt.inputDigest,
      receipt,
    };
  }
  return { status: 'match', receipt };
}

/** Persists a deciding receipt inside the same SQLite transaction as the write (A-P5, B-P4, D4, D6, D22, D24). */
export function recordDecidingReceiptInTx(
  sqlite: Database.Database,
  input: RecordDecidingReceiptInput
): CoreWriteReceiptRecord {
  const existing = lookupDecidingReceiptInTx(
    sqlite,
    input.ownerKind,
    input.originalKey,
    input.inputDigest
  );
  if (existing.status === 'match') {
    return existing.receipt;
  }
  if (existing.status === 'input-conflict') {
    throw new CoreWriteReceiptConflictError(
      input.originalKey,
      input.inputDigest,
      existing.observedDigest
    );
  }

  const requestKey = formatCoreWriteReceiptKey(input.originalKey);
  const expiresAt = computeExpiresAtIso(input.observedAt, input.replayRetentionMs);
  let serializedMeta = input.responseJson ?? null;
  if (serializedMeta === null) {
    const encodedReply =
      input.replayReply !== undefined
        ? encodeJsonSafeReplayValue(input.replayReply)
        : { ok: false as const };
    let includeReplayReply = encodedReply.ok;
    const buildMetaJson = (withReply: boolean) =>
      JSON.stringify({
        originalKey: input.originalKey,
        disposition: input.disposition,
        revision: input.revision ?? null,
        stages: input.stages,
        expiresAt,
        ...(withReply && encodedReply.ok
          ? { replayReply: encodedReply.value }
          : { replyNotRetained: true }),
      });
    let candidate = buildMetaJson(includeReplayReply);
    if (includeReplayReply && candidate.length > 16_384) {
      includeReplayReply = false;
      candidate = buildMetaJson(false);
    }
    serializedMeta = candidate;
  }
  const responseJson = serializedMeta;

  if (input.ownerKind === 'nanohost-native-original-owner') {
    if (hasReceiptOwnerTable(sqlite, 'lifecycle_original_commits')) {
      drizzle(sqlite).run(sql`
        INSERT INTO lifecycle_original_commits (
          original_key, owner_module, object_name, edge_id, request_id,
          committed_state, intent_json, receipt_digest, committed_at
        ) VALUES (
          ${requestKey}, 'NanoHost', 'CoreWriteReceipt', NULL, ${input.originalKey.key},
          ${input.disposition}, ${responseJson}, ${input.inputDigest}, ${input.observedAt}
        )
      `);
    }
  } else if (hasReceiptOwnerTable(sqlite, 'idempotency_requests')) {
    const scopeJson = JSON.stringify(input.originalKey);
    drizzle(sqlite).run(sql`
      INSERT INTO idempotency_requests (
        request_key, command_name, request_id, scope_json, input_hash,
        response_kind, response_id, response_json, created_at, expires_at
      ) VALUES (
        ${requestKey}, ${CORE_WRITE_RECEIPT_COMMAND_NAME}, ${input.originalKey.key}, ${scopeJson},
        ${input.inputDigest}, ${input.disposition}, ${input.originalKey.key}, ${responseJson},
        ${input.observedAt}, ${expiresAt}
      )
    `);
  }

  return {
    ownerKind: input.ownerKind,
    requestKey,
    commandName: CORE_WRITE_RECEIPT_COMMAND_NAME,
    originalKey: input.originalKey,
    inputDigest: input.inputDigest,
    disposition: input.disposition,
    revision: input.revision ?? null,
    stages: [...input.stages],
    responseJson,
    createdAt: input.observedAt,
    expiresAt,
  };
}

/** Prunes only settled, acknowledged receipts whose replay window has ended (SUP-W1-RECEIPTS-1214). */
export function pruneSettledDecidingReceiptsInTx(
  sqlite: Database.Database,
  input: PruneDecidingReceiptsInput
): number {
  const limit = Math.max(0, Math.floor(input.maxDeleteRows));
  if (limit === 0) return 0;
  const excluded = new Set(input.excludeOriginalKeys ?? []);

  if (input.ownerKind === 'nanohost-native-original-owner') {
    if (!hasReceiptOwnerTable(sqlite, 'lifecycle_original_commits')) return 0;
    const orm = drizzle(sqlite);
    const rows = orm.all<{ readonly requestKey: string; readonly intentJson: string }>(sql`
      SELECT original_key AS requestKey, intent_json AS intentJson
      FROM lifecycle_original_commits
      WHERE object_name = 'CoreWriteReceipt'
      ORDER BY committed_at ASC
      LIMIT ${limit * 2}
    `);
    let deleted = 0;
    for (const row of rows) {
      if (deleted >= limit) break;
      if (excluded.has(row.requestKey)) continue;
      const meta = parseReceiptMeta(row.intentJson);
      if (meta.expiresAt && meta.expiresAt <= input.nowIso) {
        deleted += orm.run(
          sql`DELETE FROM lifecycle_original_commits WHERE original_key = ${row.requestKey}`
        ).changes;
      }
    }
    return deleted;
  }

  if (!hasReceiptOwnerTable(sqlite, 'idempotency_requests')) return 0;
  const orm = drizzle(sqlite);
  const rows = orm.all<{ readonly requestKey: string }>(sql`
    SELECT request_key AS requestKey
    FROM idempotency_requests
    WHERE command_name = ${CORE_WRITE_RECEIPT_COMMAND_NAME}
      AND expires_at IS NOT NULL
      AND expires_at <= ${input.nowIso}
    ORDER BY expires_at ASC
    LIMIT ${limit * 2}
  `);
  let deleted = 0;
  for (const row of rows) {
    if (deleted >= limit) break;
    if (excluded.has(row.requestKey)) continue;
    deleted += orm.run(
      sql`DELETE FROM idempotency_requests WHERE request_key = ${row.requestKey} AND command_name = ${CORE_WRITE_RECEIPT_COMMAND_NAME}`
    ).changes;
  }
  return deleted;
}

/** Projects a deciding receipt lookup into `CoreWriteReadbackEvidence` (A-P5, B-P4, D3, D4, D6, D15, WA1/DA22). */
export function readDecidingReceiptAsEvidence(
  sqlite: Database.Database,
  ownerKind: CoreWriteReceiptOwnerKind,
  originalKey: CoreWriteOriginalKey,
  expectedDigest?: string | undefined
): CoreWriteReadbackEvidence | null {
  if (typeof expectedDigest !== 'string' || expectedDigest.trim().length === 0) {
    return {
      kind: 'still-unknown',
      originalKey,
      reason: 'incomplete-history',
    };
  }
  const receipt = readDecidingReceiptRow(sqlite, ownerKind, originalKey);
  if (!receipt) return null;
  if (receipt.inputDigest !== expectedDigest) {
    return {
      kind: 'input-conflict',
      originalKey,
      expectedDigest,
      observedDigest: receipt.inputDigest,
    };
  }
  return {
    kind: 'committed',
    originalKey,
    inputDigest: receipt.inputDigest,
    historyComplete: true,
    ...(receipt.revision !== null ? { revision: receipt.revision } : {}),
    receiptRef: receipt.requestKey,
    stages: [...receipt.stages],
  };
}

/** Creates the concrete `CoreWriteReceiptStore` over existing database receipt owners. */
export function createCoreWriteReceiptStore(): CoreWriteReceiptStore {
  return Object.freeze({
    lookupInTx: lookupDecidingReceiptInTx,
    recordInTx: recordDecidingReceiptInTx,
    pruneSettledInTx: pruneSettledDecidingReceiptsInTx,
  });
}

/** Reads deciding receipt evidence off Main via a supplied readback executor, enforcing Static Rule 6 (`writerExitProof`). */
export async function readbackReceiptOffMain(
  input: OffMainReceiptReadbackInput,
  executor?: (params: {
    readonly databaseKey: string;
    readonly originalKey: CoreWriteOriginalKey;
    readonly inputDigest: string;
    readonly writerRealEndObserved: boolean;
  }) => Promise<CoreWriteReadbackEvidence>
): Promise<CoreWriteReadbackEvidence> {
  if (!executor) {
    return {
      kind: 'still-unknown',
      originalKey: input.originalKey,
      reason: input.writerExitProof === null ? 'worker-alive' : 'incomplete-history',
    };
  }
  const writerRealEndObserved = input.writerExitProof !== null;
  const evidence = await executor({
    databaseKey: input.databaseKey,
    originalKey: input.originalKey,
    inputDigest: input.inputDigest,
    writerRealEndObserved,
  });
  if (evidence.kind === 'proved-not-committed' && !writerRealEndObserved) {
    return {
      kind: 'still-unknown',
      originalKey: input.originalKey,
      reason: 'worker-alive',
    };
  }
  return evidence;
}
