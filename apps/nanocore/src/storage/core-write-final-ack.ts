import type { ControlWorkerCommand } from './control-store-worker-protocol.js';
import type {
  CommandFinalAck,
  CoreWriteCommitStageKind,
  StageCommitOutcome,
} from './core-write-decision-word.js';
import type { OpeningGeneration } from './core-write-lifecycle.js';
import type { CoreWriteOriginalKey } from './core-write-original-key.js';
import type { CoreWriteClassifiedOutcome, UnknownOutcomeReason } from './core-write-outcomes.js';
import type { CoreWriteSubmitResult } from './core-write-ports.js';
import type { AbsoluteMonotonicDeadline, MonotonicMs } from './core-write-time.js';

/**
 * Unique settlement identity of one posted write attempt (A-P4).
 * Settlement is keyed per posted attempt (`hostIncarnation` + `openingGeneration` + `attemptId`),
 * never collapsed into a single slot per business key.
 */
export interface CoreWriteAttemptIdentity<
  Op extends ControlWorkerCommand['operation'] = ControlWorkerCommand['operation'],
> {
  readonly hostIndex: 0 | 1 | 2 | 3 | 4;
  readonly hostIncarnation: string;
  readonly databaseKey: string;
  readonly openingGeneration: OpeningGeneration;
  readonly attemptId: number;
  readonly commandId: number;
  readonly operation: Op;
  readonly originalKey: CoreWriteOriginalKey;
  readonly inputDigest: string;
}

/** Discriminant over all legal worker final ACK dispositions (A-P4, D16, A14). */
export type CoreWriteFinalAckKind =
  | 'product-committed'
  | 'audit-only-committed'
  | 'refusal-with-audit'
  | 'no-change'
  | 'exact-replay'
  | 'refused-no-write'
  | 'unknown';

interface CoreWriteFinalAckBase<
  Kind extends CoreWriteFinalAckKind,
  Op extends ControlWorkerCommand['operation'],
> {
  readonly ackKind: Kind;
  readonly attempt: CoreWriteAttemptIdentity<Op>;
  readonly stages: readonly StageCommitOutcome[];
  readonly observedAtMs: MonotonicMs;
}

/**
 * Exhaustive typed final ACK union constructed solely by the owner worker from actual stage outcomes (A-P4).
 * Eliminates unsafe `as CommandFinalAck` casts and separates product writes, Audit-only commits,
 * refusal-with-Audit, verified no-change Syncs, exact replays, clean refusals, and unknown outcomes.
 */
export type CoreWriteFinalAck<
  Op extends ControlWorkerCommand['operation'] = ControlWorkerCommand['operation'],
> =
  | (CoreWriteFinalAckBase<'product-committed', Op> & {
      readonly decisionState: 'COMMITTED';
      readonly productWritten: true;
      readonly auditWritten: boolean;
      readonly receiptRecorded: boolean;
      readonly revision?: number | undefined;
    })
  | (CoreWriteFinalAckBase<'audit-only-committed', Op> & {
      readonly decisionState: 'COMMITTED';
      readonly productWritten: false;
      readonly auditWritten: true;
      readonly auditEventId?: string | undefined;
    })
  | (CoreWriteFinalAckBase<'refusal-with-audit', Op> & {
      readonly decisionState: 'NOT_COMMITTED';
      readonly productWritten: false;
      readonly auditWritten: true;
      readonly domainCode: string;
      readonly message: string;
      readonly auditEventId?: string | undefined;
    })
  | (CoreWriteFinalAckBase<'no-change', Op> & {
      readonly decisionState: 'NOT_COMMITTED';
      readonly productWritten: false;
      readonly auditWritten: false;
    })
  | (CoreWriteFinalAckBase<'exact-replay', Op> & {
      readonly decisionState: 'COMMITTED';
      readonly productWritten: false;
      readonly auditWritten: false;
      readonly originalReceiptKey: string;
      readonly originalInputDigest: string;
    })
  | (CoreWriteFinalAckBase<'refused-no-write', Op> & {
      readonly decisionState: 'NOT_COMMITTED';
      readonly productWritten: false;
      readonly auditWritten: false;
      readonly provedNotStarted: boolean;
      readonly domainCode: string;
      readonly message: string;
    })
  | (CoreWriteFinalAckBase<'unknown', Op> & {
      readonly decisionState: 'UNKNOWN';
      readonly productWritten: boolean | 'unknown';
      readonly auditWritten: boolean | 'unknown';
      readonly reason: UnknownOutcomeReason;
      readonly failedStage?: CoreWriteCommitStageKind | undefined;
      readonly driverCode?: string | undefined;
    });

/**
 * Single typed settlement result returned to Main callers from the settlement owner (A-P4, Static Rule 2).
 * Only the settlement module constructs success variants; no `as` cast to a success ACK type.
 */
export type CoreWriteSettlementResult<
  Value,
  Op extends ControlWorkerCommand['operation'] = ControlWorkerCommand['operation'],
> =
  | {
      readonly ok: true;
      readonly disposition: 'product-committed';
      readonly ack: Extract<CoreWriteFinalAck<Op>, { readonly ackKind: 'product-committed' }>;
      readonly value: Value;
    }
  | {
      readonly ok: true;
      readonly disposition: 'audit-only-committed';
      readonly ack: Extract<CoreWriteFinalAck<Op>, { readonly ackKind: 'audit-only-committed' }>;
      readonly value: Value;
    }
  | {
      readonly ok: true;
      readonly disposition: 'no-change';
      readonly ack: Extract<CoreWriteFinalAck<Op>, { readonly ackKind: 'no-change' }>;
      readonly value: Value;
    }
  | {
      readonly ok: true;
      readonly disposition: 'exact-replay';
      readonly ack: Extract<CoreWriteFinalAck<Op>, { readonly ackKind: 'exact-replay' }>;
      readonly value: Value;
    }
  | {
      readonly ok: false;
      readonly ack: Extract<
        CoreWriteFinalAck<Op>,
        { readonly ackKind: 'refusal-with-audit' | 'refused-no-write' | 'unknown' }
      > | null;
      readonly outcome: CoreWriteClassifiedOutcome;
    };

/**
 * Unforgeable proof minted ONLY by the observed-exit owner after a worker host incarnation has
 * genuinely emitted `'exit'` (A-P4, A-P5, Static Rule 6).
 * Readback may prove absence (`proved-not-committed`) ONLY when presented with this proof.
 */
export interface ObservedIncarnationExitProof {
  readonly kind: 'observed-incarnation-exit';
  readonly hostIndex: 0 | 1 | 2 | 3 | 4;
  readonly hostIncarnation: string;
  readonly exitCode: number | null;
  readonly observedAtMs: MonotonicMs;
}

/**
 * Host-owner supervision state for a missing reply or deadline expiry after post (A-P4, F200).
 * Callers leave at their own deadline while the host owner freezes deliveries, stops the worker,
 * observes real exit, and then runs recovery.
 */
export type HostSupervisionPhase =
  | 'healthy'
  | 'deliveries-frozen'
  | 'stopping-worker'
  | 'exit-observed'
  | 'reattaching'
  | 'reattach-failed-boot-required';

export interface HostIncarnationSupervisionState {
  readonly hostIndex: 0 | 1 | 2 | 3 | 4;
  readonly hostIncarnation: string;
  readonly phase: HostSupervisionPhase;
  readonly triggerReason: string | null;
  readonly triggerDeadline: AbsoluteMonotonicDeadline | null;
  readonly exitProof: ObservedIncarnationExitProof | null;
}

/** Host-owner F200 supervisor contract wired in F1. */
export interface HostIncarnationSupervisor {
  inspectHost(hostIndex: 0 | 1 | 2 | 3 | 4): HostIncarnationSupervisionState;
  superviseMissingReply(input: {
    readonly hostIndex: 0 | 1 | 2 | 3 | 4;
    readonly hostIncarnation: string;
    readonly attemptId: number;
    readonly originalDeadline: AbsoluteMonotonicDeadline;
    readonly reason: string;
  }): Promise<ObservedIncarnationExitProof>;
  readExitProof(hostIncarnation: string): ObservedIncarnationExitProof | null;
  hasLiveWriterForDatabase(databaseKey: string): boolean;
}

function isExactReplayCommandAck(ack: CommandFinalAck): ack is CommandFinalAck & {
  readonly decisionState: 'COMMITTED';
  readonly productWritten: false;
  readonly exactReplay: true;
} {
  return (
    ack.decisionState === 'COMMITTED' && ack.productWritten === false && ack.exactReplay === true
  );
}

function isCommittedProductCommandAck(
  ack: CommandFinalAck
): ack is CommandFinalAck & { readonly decisionState: 'COMMITTED'; readonly productWritten: true } {
  return (
    ack.decisionState === 'COMMITTED' && ack.productWritten === true && ack.exactReplay !== true
  );
}

function isAuditOnlyCommittedCommandAck(ack: CommandFinalAck): ack is CommandFinalAck & {
  readonly decisionState: 'COMMITTED';
  readonly productWritten: false;
  readonly auditWritten: true;
} {
  return (
    ack.decisionState === 'COMMITTED' && ack.productWritten === false && ack.auditWritten === true
  );
}

function isNoWriteVerifiedCommandAck(ack: CommandFinalAck): ack is CommandFinalAck & {
  readonly decisionState: 'NOT_COMMITTED';
  readonly productWritten: false;
} {
  return ack.decisionState === 'NOT_COMMITTED' && ack.productWritten === false;
}

/**
 * Single authoritative settlement constructor mapping a verified worker `CoreWriteFinalAck`
 * into `CoreWriteSettlementResult` (A-P4, Static Rule 2).
 */
export function settleAttemptFromFinalAck<
  Value,
  Op extends ControlWorkerCommand['operation'] = ControlWorkerCommand['operation'],
>(ack: CoreWriteFinalAck<Op>, value?: Value): CoreWriteSettlementResult<Value, Op>;
export function settleAttemptFromFinalAck<Value>(
  ack: { readonly kind: 'command-final-ack'; readonly ack: CommandFinalAck },
  value: Value
): Extract<CoreWriteSubmitResult<Value>, { readonly ok: true }> | null;
export function settleAttemptFromFinalAck<
  Value,
  Op extends ControlWorkerCommand['operation'] = ControlWorkerCommand['operation'],
>(
  ack:
    | CoreWriteFinalAck<Op>
    | { readonly kind: 'command-final-ack'; readonly ack: CommandFinalAck },
  value?: Value
):
  | CoreWriteSettlementResult<Value, Op>
  | Extract<CoreWriteSubmitResult<Value>, { readonly ok: true }>
  | null {
  if (!('ackKind' in ack)) {
    const commandAck = ack.ack;
    if (value === undefined) return null;
    if (isExactReplayCommandAck(commandAck)) {
      return {
        ok: true,
        writeDisposition: 'exact-replay',
        ack: commandAck,
        value,
      };
    }
    if (isCommittedProductCommandAck(commandAck)) {
      return {
        ok: true,
        writeDisposition: 'committed',
        ack: commandAck,
        value,
      };
    }
    if (isAuditOnlyCommittedCommandAck(commandAck)) {
      return {
        ok: true,
        writeDisposition: 'audit-only-committed',
        ack: commandAck,
        value,
      };
    }
    if (isNoWriteVerifiedCommandAck(commandAck)) {
      return {
        ok: true,
        writeDisposition: 'no-write-verified',
        ack: commandAck,
        value,
      };
    }
    return null;
  }
  switch (ack.ackKind) {
    case 'product-committed':
      if (value === undefined) {
        return {
          ok: false,
          ack: null,
          outcome: {
            outcomeClass: 'unknown',
            reason: 'partial-stage-unknown',
            originalKey: ack.attempt.originalKey,
            stages: [...ack.stages],
            productWritten: 'unknown',
            auditWritten: ack.auditWritten,
          },
        };
      }
      return { ok: true, disposition: 'product-committed', ack, value };
    case 'audit-only-committed':
      if (value === undefined) {
        return {
          ok: false,
          ack: null,
          outcome: {
            outcomeClass: 'unknown',
            reason: 'partial-stage-unknown',
            originalKey: ack.attempt.originalKey,
            stages: [...ack.stages],
            productWritten: false,
            auditWritten: 'unknown',
          },
        };
      }
      return { ok: true, disposition: 'audit-only-committed', ack, value };
    case 'no-change':
      if (value === undefined) {
        return {
          ok: false,
          ack: null,
          outcome: {
            outcomeClass: 'unknown',
            reason: 'partial-stage-unknown',
            originalKey: ack.attempt.originalKey,
            stages: [...ack.stages],
            productWritten: false,
            auditWritten: false,
          },
        };
      }
      return { ok: true, disposition: 'no-change', ack, value };
    case 'exact-replay':
      if (value === undefined) {
        return {
          ok: false,
          ack: null,
          outcome: {
            outcomeClass: 'unknown',
            reason: 'partial-stage-unknown',
            originalKey: ack.attempt.originalKey,
            stages: [...ack.stages],
            productWritten: 'unknown',
            auditWritten: false,
          },
        };
      }
      return { ok: true, disposition: 'exact-replay', ack, value };
    case 'refusal-with-audit':
      return {
        ok: false,
        ack,
        outcome: {
          outcomeClass: 'refused',
          provedNotCommitted: true,
          productWritten: false,
          auditWritten: true,
          domainCode: ack.domainCode,
          message: ack.message,
        },
      };
    case 'refused-no-write':
      return {
        ok: false,
        ack,
        outcome: {
          outcomeClass: 'refused',
          provedNotCommitted: true,
          productWritten: false,
          auditWritten: false,
          domainCode: ack.domainCode,
          message: ack.message,
        },
      };
    case 'unknown':
      return {
        ok: false,
        ack,
        outcome: {
          outcomeClass: 'unknown',
          reason: ack.reason,
          originalKey: ack.attempt.originalKey,
          stages: [...ack.stages],
          productWritten: ack.productWritten,
          auditWritten: ack.auditWritten,
        },
      };
  }
}
