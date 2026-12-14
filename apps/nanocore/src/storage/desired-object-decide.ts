import type { HostObjectStatus } from '@openkit/worker-protocol';
import type { CoreWriteOriginalKey } from './core-write-original-key.js';
import type {
  CoreWriteReceiptDisposition,
  CoreWriteReceiptLookupResult,
} from './core-write-receipts.js';

/** Closed set of Core desired Host object kinds (B-P1..B-P5). */
export type DesiredObjectKind = 'image' | 'sandbox' | 'storage' | 'transfer';

/** Monotonic desired-object want lattice (`run -> absent -> forget`; `run -> forget` iff `contactLevel === 0`). */
export type DesiredObjectWant = 'run' | 'absent' | 'forget';

/** Monotonic exposure level (`0` = never emitted, `1` = emitted in committed Sync, `2` = Host reported). */
export type DesiredContactLevel = 0 | 1 | 2;

/** Cross-database handoff kinds started strictly from a committed Core decision (B-P5). */
export type DesiredHandoffKind = 'image-prepared' | 'sandbox-runtime' | 'storage-binding';

/**
 * Write-once absorbing step outcome lock, strictly SEPARATE from `want === 'forget'` (B-P2).
 * Once terminal, later Host reports can NEVER displace or overwrite this outcome.
 */
export type DesiredStepOutcome =
  | { readonly state: 'open' }
  | {
      readonly state: 'succeeded';
      readonly imageDigest?: string | undefined;
      readonly settledAt: string;
    }
  | {
      readonly state: 'failed';
      readonly owner: 'core' | 'host';
      readonly reason: string;
      readonly failedCheck?: string | undefined;
      readonly settledAt: string;
    }
  | {
      readonly state: 'cancelled';
      readonly reason: string;
      readonly settledAt: string;
    }
  | {
      readonly state: 'unknown';
      readonly reason: string;
      readonly settledAt: string;
    };

/** Separate cross-store handoff coordinate preventing `forget` until handoff completes (B-P2, B-P5). */
export type DesiredHandoffState =
  | { readonly state: 'none' }
  | {
      readonly state: 'pending';
      readonly handoffKind: DesiredHandoffKind;
      readonly originalKey: string;
      readonly resultDigest: string;
    }
  | {
      readonly state: 'completed';
      readonly handoffKind: DesiredHandoffKind;
      readonly originalKey: string;
      readonly resultDigest: string;
      readonly completedAt: string;
    };

/** Bound Core Sandbox allocation state conserved alongside desired-object want (B-P1, B-P3, I2.4). */
export type DesiredAllocationState =
  | 'none'
  | 'open'
  | 'settled-ready'
  | 'closed-cancelled'
  | 'closed-failed'
  | 'released';

/** Explicit durable obligation attached to a desired object (idle Delete, image acquire, allocation, etc.). */
export interface DesiredBoundObligation {
  readonly kind:
    | 'image-acquire'
    | 'sandbox-allocation'
    | 'idle-delete'
    | 'retirement-inspection'
    | 'storage-step'
    | 'transfer-step';
  readonly obligationId: string;
  readonly occurrenceId: string | null;
  readonly open: boolean;
  readonly receiptRequired: boolean;
}

/**
 * Refused Host evidence record attached to the object's refusal log ONLY — NEVER written into `lastStatus` (B-P2).
 */
export interface DesiredRefusalRecord {
  readonly objectId: string;
  readonly seq: number;
  readonly disposition: 'non-proof' | 'contradictory-final';
  readonly reason: string;
  readonly observedAt: string;
}

/** Authoritative Ready Host context read synchronously inside the deciding Core transaction (B-P3). */
export interface DesiredAuthoritativeReadyContext {
  readonly deploymentId: string;
  readonly identityId: string;
  readonly targetId: string;
  readonly physicalEpoch: string;
  readonly connectionGeneration: number;
  readonly receiptStoreId: string;
  readonly connectionId: string;
}

/** Complete pure snapshot of one Core desired object row and its bound duties for the decide step (B-P1, B-P2). */
export interface DesiredObjectRecordState {
  readonly targetId: string;
  readonly objectId: string;
  readonly kind: DesiredObjectKind;
  readonly want: DesiredObjectWant;
  readonly spec: Readonly<Record<string, unknown>>;
  readonly specDigest: string;
  readonly desiredRevision: number;
  readonly contactLevel: DesiredContactLevel;
  readonly originEpochId: string;
  readonly incarnationId: string | null;
  readonly createRequestId: string | null;
  readonly stepOutcome: DesiredStepOutcome;
  readonly handoff: DesiredHandoffState;
  readonly allocationState: DesiredAllocationState;
  readonly obligations: readonly DesiredBoundObligation[];
  readonly lastStatus: HostObjectStatus | null;
  readonly refusalRecords: readonly DesiredRefusalRecord[];
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly settledAt: string | null;
  readonly forgottenAt: string | null;
}

/** Input state to the single pure desired-object decide step (B-P1, FW table-driven test target). */
export interface DesiredObjectDecisionState {
  readonly targetId: string;
  readonly objectId: string;
  readonly kind: DesiredObjectKind;
  readonly currentRevision: number;
  readonly existing: DesiredObjectRecordState | null;
  readonly authoritativeReady: DesiredAuthoritativeReadyContext | null;
  readonly existingReceipt: CoreWriteReceiptLookupResult;
}

/**
 * Closed event union covering EVERY change reason for a desired object (B-P1..B-P5).
 * Every caller entry builds one frozen event and invokes `decideDesiredObjectTransition` inside the writer tx.
 */
export type DesiredObjectDecideEvent =
  | {
      readonly kind: 'admit';
      readonly originalKey: CoreWriteOriginalKey;
      readonly inputDigest: string;
      readonly spec: Readonly<Record<string, unknown>>;
      readonly specDigest: string;
      readonly incarnationId?: string | null | undefined;
      readonly createRequestId?: string | null | undefined;
      readonly pinnedReady: DesiredAuthoritativeReadyContext | null;
      readonly initialObligations: readonly DesiredBoundObligation[];
      readonly admitAllocation: boolean;
      readonly observedAt: string;
    }
  | {
      readonly kind: 'withdraw';
      readonly originalKey: CoreWriteOriginalKey;
      readonly inputDigest: string;
      readonly reason:
        | 'advance-want'
        | 'turn-cancel'
        | 'image-abandon'
        | 'withdraw-allocation'
        | 'idle-delete'
        | 'turn-cleanup';
      readonly targetWant: 'absent';
      readonly explicitObligation?: DesiredBoundObligation | null | undefined;
      readonly observedAt: string;
    }
  | {
      readonly kind: 'sync-report';
      readonly originalKey: CoreWriteOriginalKey;
      readonly inputDigest: string;
      readonly syncEpoch: string;
      readonly connectionGeneration: number;
      readonly syncSeq: number;
      readonly appliedDesiredRevision: number;
      readonly status: HostObjectStatus | null;
      readonly requiresPreparedImageHandoff: boolean;
      readonly observedAt: string;
    }
  | {
      readonly kind: 'sync-emit';
      readonly syncEpoch: string;
      readonly syncSeq: number;
      readonly observedAt: string;
    }
  | {
      readonly kind: 'complete-handoff';
      readonly originalKey: CoreWriteOriginalKey;
      readonly inputDigest: string;
      readonly handoffKind: DesiredHandoffKind;
      readonly handoffOriginalKey: string;
      readonly resultDigest: string;
      readonly receiverDecision: 'committed' | 'refused';
      readonly refusalReason?: string | undefined;
      readonly observedAt: string;
    }
  | {
      readonly kind: 'qualify-epoch-closure';
      readonly originalKey: CoreWriteOriginalKey;
      readonly inputDigest: string;
      readonly closedEpochId: string;
      readonly closedGeneration: number;
      readonly successorEpochId: string;
      readonly successorGeneration: number;
      readonly observedAt: string;
    };

/** Journal step transition emitted by the decide step for same-tx persistence (B-P1, B-P2). */
export interface DesiredStepTransition {
  readonly obligationId: string;
  readonly obligationKind: DesiredBoundObligation['kind'];
  readonly outcome: Exclude<DesiredStepOutcome, { readonly state: 'open' }>;
}

/** Bound Sandbox allocation transition emitted by the decide step for same-tx persistence (B-P1, B-P3). */
export interface DesiredAllocationTransition {
  readonly createRequestId: string;
  readonly nextState: Exclude<DesiredAllocationState, 'none' | 'open'>;
  readonly observedAt: string;
}

/** Deciding receipt row to persist in `idempotency_requests` in the same tx (B-P4, SUP-W1-RECEIPTS-1214). */
export interface DesiredReceiptMutation {
  readonly originalKey: CoreWriteOriginalKey;
  readonly inputDigest: string;
  readonly disposition: CoreWriteReceiptDisposition;
  readonly revision: number;
}

/** Downstream cross-store handoff to start ONLY after the Core transaction commits (B-P5). */
export interface DesiredHandoffStart {
  readonly objectId: string;
  readonly handoffKind: DesiredHandoffKind;
  readonly originalKey: string;
  readonly resultDigest: string;
}

/** Post-commit waiter answer delivered strictly from committed results, never from `lastStatus` or Main SQLite (B-P5). */
export interface DesiredWaiterAnswer {
  readonly objectId: string;
  readonly obligationId: string | null;
  readonly outcome: Exclude<DesiredStepOutcome, { readonly state: 'open' }>;
  readonly revision: number;
}

/** Closed domain refusal codes returned when an event cannot legally be admitted or applied. */
export type DesiredDecideRefusalCode =
  | 'missing_authoritative_epoch'
  | 'epoch_mismatch'
  | 'connection_mismatch'
  | 'spec_digest_mismatch'
  | 'input_digest_conflict'
  | 'missing_occurrence_id'
  | 'object_not_found'
  | 'already_forgotten'
  | 'handoff_mismatch';

/** Complete deterministic output of one call to `decideDesiredObjectTransition` (B-P1..B-P5). */
export interface DesiredObjectDecideOutput {
  readonly disposition: 'mutated' | 'no-change' | 'exact-replay' | 'refused';
  readonly nextRevision: number;
  readonly nextObject: DesiredObjectRecordState | null;
  readonly stepTransitions: readonly DesiredStepTransition[];
  readonly allocationTransitions: readonly DesiredAllocationTransition[];
  readonly receiptsToRecord: readonly DesiredReceiptMutation[];
  readonly handoffsToStart: readonly DesiredHandoffStart[];
  readonly waiterAnswers: readonly DesiredWaiterAnswer[];
  readonly refusalRecord: DesiredRefusalRecord | null;
  readonly refusalError?:
    | {
        readonly code: DesiredDecideRefusalCode;
        readonly reason: string;
      }
    | undefined;
}

/**
 * Single pure, deterministic, zero-I/O desired-object decide step (B-P1, FW table-driven test target).
 * Every change reason builds a frozen `DesiredObjectDecideEvent` and calls this function inside the
 * Core writer transaction. Implemented in F3; tested exhaustively against I1–I6 in FW.
 */
export function decideDesiredObjectTransition(
  _state: DesiredObjectDecisionState,
  _event: DesiredObjectDecideEvent
): DesiredObjectDecideOutput {
  throw new Error('not built');
}
