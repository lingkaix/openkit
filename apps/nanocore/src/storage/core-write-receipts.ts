import type Database from 'better-sqlite3';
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

/** Input to record a deciding receipt in the SAME transaction as the write (A-P5, B-P4). */
export interface RecordDecidingReceiptInput {
  readonly ownerKind: CoreWriteReceiptOwnerKind;
  readonly originalKey: CoreWriteOriginalKey;
  readonly inputDigest: string;
  readonly disposition: CoreWriteReceiptDisposition;
  readonly revision?: number | null | undefined;
  readonly stages: readonly StageCommitOutcome[];
  readonly responseJson?: string | null | undefined;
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

/** Synchronous in-transaction receipt store contract implemented by F2/F3 over existing receipt owners. */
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

/** Encodes a canonical `idempotency_requests.request_key` under the internal verb scope. */
export function formatCoreWriteReceiptKey(_originalKey: CoreWriteOriginalKey): string {
  throw new Error('not built');
}

/** Looks up an existing deciding receipt inside the active writer SQLite transaction (F2/F3). */
export function lookupDecidingReceiptInTx(
  _sqlite: Database.Database,
  _ownerKind: CoreWriteReceiptOwnerKind,
  _originalKey: CoreWriteOriginalKey,
  _inputDigest: string
): CoreWriteReceiptLookupResult {
  throw new Error('not built');
}

/** Persists a deciding receipt inside the same SQLite transaction as the write (F2/F3). */
export function recordDecidingReceiptInTx(
  _sqlite: Database.Database,
  _input: RecordDecidingReceiptInput
): CoreWriteReceiptRecord {
  throw new Error('not built');
}

/** Prunes only settled, acknowledged receipts whose replay window has ended (F2/F3). */
export function pruneSettledDecidingReceiptsInTx(
  _sqlite: Database.Database,
  _input: PruneDecidingReceiptsInput
): number {
  throw new Error('not built');
}

/** Reads deciding receipt evidence completely off Main (F1/F2). */
export function readbackReceiptOffMain(
  _input: OffMainReceiptReadbackInput
): Promise<CoreWriteReadbackEvidence> {
  throw new Error('not built');
}
