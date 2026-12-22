import type { CommandFinalAck, StageCommitOutcome } from './core-write-decision-word.js';
import type { AbsoluteMonotonicDeadline } from './core-write-time.js';

/** Closed taxonomy of original durable keys used to correlate writes and W8 lost-ACK readbacks. */
export type CoreWriteOriginalKeyKind =
  | 'receipt'
  | 'business-key'
  | 'revision'
  | 'execution-step'
  | 'host-desired-object'
  | 'host-desired-object-advance'
  | 'transport-occurrence';

/** Immutable original key carried on every frozen command and used for W8 product readback (W1, W8). */
export interface CoreWriteOriginalKey {
  readonly kind: CoreWriteOriginalKeyKind;
  readonly scope: string;
  readonly key: string;
}

/** Encodes the one receipt address (`idempotency_requests.request_key` / Native `original_key`) for an original key (A-7). */
export function formatCoreWriteReceiptKey(originalKey: CoreWriteOriginalKey): string {
  return `core-write.receipt:${JSON.stringify([originalKey.kind, originalKey.scope, originalKey.key])}`;
}

/** True when both original keys name the same receipt address. */
export function sameCoreWriteOriginalKey(
  a: CoreWriteOriginalKey,
  b: CoreWriteOriginalKey
): boolean {
  return a.kind === b.kind && a.scope === b.scope && a.key === b.key;
}

/** Reasons why W8 readback cannot yet establish committed or proved-not-committed (F200-F204, D1-W8). */
export type ReadbackUnknownReason =
  | 'worker-alive'
  | 'attempt-running'
  | 'incomplete-history'
  | 'pruned-history'
  | 'decided-without-receipt'
  | 'reattach-failed'
  | 'unproved-rollback'
  | 'prior-stage-unknown';

/**
 * Typed product readback evidence returned by W8 reconciliation.
 * Same key with a changed input digest is always `input-conflict`, never mistaken for idempotent success (check §6).
 */
export type CoreWriteReadbackEvidence =
  | {
      readonly kind: 'committed';
      readonly originalKey: CoreWriteOriginalKey;
      readonly inputDigest: string;
      readonly historyComplete: true;
      readonly receiptRef?: string | undefined;
      readonly revision?: number | undefined;
      readonly stages: readonly StageCommitOutcome[];
    }
  | {
      readonly kind: 'proved-not-committed';
      readonly originalKey: CoreWriteOriginalKey;
      readonly inputDigest: string;
      readonly historyComplete: true;
    }
  | {
      readonly kind: 'input-conflict';
      readonly originalKey: CoreWriteOriginalKey;
      readonly expectedDigest: string;
      readonly observedDigest: string;
    }
  | {
      readonly kind: 'still-unknown';
      readonly originalKey: CoreWriteOriginalKey;
      readonly reason: ReadbackUnknownReason;
      readonly stages?: readonly StageCommitOutcome[] | undefined;
    };

/** Host-level isolation record created when a worker loses an ACK or stops responding (W8, D1-W8). */
export interface IsolatedHostRecord {
  readonly hostIndex: number;
  readonly hostIncarnation: string;
  readonly isolatedAtMs: number;
  readonly possiblyDeliveredCommandIds: readonly string[];
}

/**
 * Contract for W8 lost-ACK isolation, process-exit observation, replacement, and original-key product readback.
 * Physical resources return only after actual worker exit; business holds remain until readback proves disposition.
 * One unknown write never ends a remote Host Epoch.
 */
export interface CoreWriteLostAckReconciler {
  /** Stops new conflicting posts on `hostIndex` and records all possibly-delivered commands. */
  isolateHost(hostIndex: number, reason: string): IsolatedHostRecord;
  /** Resolves only after the isolated worker process/thread has genuinely exited. */
  awaitWorkerExit(hostIncarnation: string): Promise<void>;
  /** Executes product readback by original key + digest against complete durable history after reattach. */
  readbackByOriginalKey(input: {
    readonly databaseKey: string;
    readonly originalKey: CoreWriteOriginalKey;
    readonly inputDigest: string;
    /** Remaining allowance of the answered operation; without one, no product read starts. */
    readonly deadline?: AbsoluteMonotonicDeadline | undefined;
  }): Promise<CoreWriteReadbackEvidence>;
  /** Settles a late valid ACK at most once; duplicate late ACKs return `false`. */
  settleLateAckOnce(ack: CommandFinalAck): boolean;
}
