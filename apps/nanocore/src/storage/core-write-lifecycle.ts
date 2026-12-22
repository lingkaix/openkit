import type { DecisionCellRef } from './core-write-decision-word.js';
import type { AbsoluteMonotonicDeadline } from './core-write-time.js';
import type { CoreWriteOpenCommand } from './core-write-types.js';

/** Monotonic generation of one admitted database opening on its pinned worker host (W3, D1-W3). */
export type OpeningGeneration = number & { readonly __brand: 'OpeningGeneration' };

/** Monotonic generation tracking reader acquisitions so close drains readers before writer shutdown (check §1). */
export type ReaderGeneration = number & { readonly __brand: 'ReaderGeneration' };

/** Monotonic generation scoping a Workspace capture cut and its enrolled child Apps (D1-W3, check §1). */
export type CaptureGeneration = number & { readonly __brand: 'CaptureGeneration' };

/** Real OPEN command payload from `control-store-worker-protocol.ts` preserving create, initialize, and migrateServerOwner (A5). */
export type CoreWriteOpenBarrierInput = CoreWriteOpenCommand;

/** Closed set of worker FIFO lifecycle barrier operations still carried on the wire (`open` only; pause/cut/close/checkpoint/reclaim/seal/policy-publication moved to Main holds or ordinary command envelopes). */
export type WorkerBarrierKind = 'open';

/**
 * Shared cross-port barrier ordering coordinate aligned with `CoreWriteCrossPortOrder.barrierEpoch` (A2).
 * Ensures ordinary-port and `nanohost-result`-port commands observe the exact same barrier boundary and predecessors.
 */
export interface WorkerBarrierSequenceOrder {
  readonly barrierEpoch: number;
  readonly requiredPredecessorCommandIds?: readonly number[] | undefined;
}

interface WorkerBarrierBase<Kind extends WorkerBarrierKind> {
  readonly commandClass: 'lifecycle-barrier';
  readonly barrierKind: Kind;
  readonly barrierId: string;
  readonly databaseKey: string;
  readonly openingGeneration: OpeningGeneration;
  /** Monotonic barrier epoch & predecessor ids shared across ordinary and `nanohost-result` ports (A2). */
  readonly crossPortOrder: WorkerBarrierSequenceOrder;
  readonly deadline: AbsoluteMonotonicDeadline;
  readonly decisionCell: DecisionCellRef;
}

/**
 * Worker FIFO open barrier entry carried on the wire (W3, D1-W3, A2, A5).
 */
export type WorkerBarrierEntry = WorkerBarrierBase<'open'> & {
  readonly hostIndex: 0 | 1 | 2 | 3 | 4;
  readonly openInput: CoreWriteOpenBarrierInput;
  readonly readOnlyProbeOnRefusal: boolean;
  readonly forbidSyntheticReplacement: true;
};

interface WorkerBarrierOkReplyBase<Kind extends WorkerBarrierKind> {
  readonly ok: true;
  readonly barrierId: string;
  readonly barrierKind: Kind;
  readonly databaseKey: string;
  readonly openingGeneration: OpeningGeneration;
  readonly barrierEpoch: number;
}

type WorkerBarrierOkReplyUnion = WorkerBarrierOkReplyBase<'open'>;

/**
 * Typed worker reply discriminated by `barrierKind` (A2, A5).
 */
export type WorkerBarrierOkReply<Kind extends WorkerBarrierKind = WorkerBarrierKind> = Extract<
  WorkerBarrierOkReplyUnion,
  { readonly barrierKind: Kind }
>;

export interface WorkerBarrierErrorReply<Kind extends WorkerBarrierKind = WorkerBarrierKind> {
  readonly ok: false;
  readonly barrierId: string;
  readonly barrierKind: Kind;
  readonly databaseKey: string;
  readonly code: 'generation-mismatch' | 'busy' | 'unavailable' | 'precondition' | 'expired';
  readonly reason: string;
}

export type WorkerBarrierReply<Kind extends WorkerBarrierKind = WorkerBarrierKind> =
  | WorkerBarrierOkReply<Kind>
  | WorkerBarrierErrorReply<Kind>;

/**
 * Main-side cross-participant constraint owners retained per Delta 1 D1-W3 and check §1.
 * These owners manage resources, accepted work, and lifecycle cuts across participants; they never choose next SQL order.
 */
export type MainCrossParticipantOwnerKind =
  | 'physical-capacity'
  | 'file-publication'
  | 'whole-root-backup'
  | 'workspace-capture-cut'
  | 'communication-pairing'
  | 'server-work-producers'
  | 'turn-production-limits'
  | 'physical-registry'
  | 'workspace-lifecycle'
  | 'policy-publication-order'
  | 'publication-guards-disclosure';

/** Registration handle for one active bounded reader, released upon read completion or failure. */
export interface ReaderAcquisitionHandle {
  readonly databaseKey: string;
  readonly openingGeneration: OpeningGeneration;
  readonly readerGeneration: ReaderGeneration;
  release(): void;
}
