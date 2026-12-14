import type { ControlCheckpoint } from './control-store.js';
import type { ControlWorkerCommand } from './control-store-worker-protocol.js';
import type { DecisionCellRef } from './core-write-decision-word.js';
import type { AbsoluteMonotonicDeadline } from './core-write-time.js';
import type {
  RuntimePolicyPublicationInput,
  RuntimePolicyPublicationResult,
} from './runtime-policy-publication.js';

/** Monotonic generation of one admitted database opening on its pinned worker host (W3, D1-W3). */
export type OpeningGeneration = number & { readonly __brand: 'OpeningGeneration' };

/** Monotonic generation tracking reader acquisitions so close drains readers before writer shutdown (check §1). */
export type ReaderGeneration = number & { readonly __brand: 'ReaderGeneration' };

/** Monotonic generation scoping a Workspace capture cut and its enrolled child Apps (D1-W3, check §1). */
export type CaptureGeneration = number & { readonly __brand: 'CaptureGeneration' };

/** Real OPEN command payload from `control-store-worker-protocol.ts` preserving create, initialize, and migrateServerOwner (A5). */
export type CoreWriteOpenBarrierInput = Extract<ControlWorkerCommand, { operation: 'open' }>;

/** Closed set of worker FIFO lifecycle barrier operations (W3, D1-W3, A5). */
export type WorkerBarrierKind =
  | 'backup-pause'
  | 'backup-resume'
  | 'capture-cut'
  | 'capture-cut-action'
  | 'capture-cut-release'
  | 'close'
  | 'open'
  | 'policy-publication'
  | 'checkpoint'
  | 'reclaim'
  | 'seal';

/**
 * Exact bounded actions permitted inside an active Workspace capture cut for its ORIGINAL `(openingGeneration, cutId, captureGeneration)` (A5, D1-W11-7).
 * Executed on the cut's bypass channel so they NEVER queue behind their own pause barrier.
 */
export type CaptureCutScopedActionKind =
  | 'pin'
  | 'authorized-open'
  | 'recovery'
  | 'cleanup'
  | 'finish';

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
 * Worker FIFO barrier entries and generation-matched release / in-cut operations (W3, D1-W3, A2, A5).
 * - Ordinary entries queue behind an active pause/capture barrier with their own decision cells.
 * - `capture-cut-action`, `capture-cut-release`, and `backup-resume` match `(barrierId, captureGeneration / pauseTokenId)`
 *   and execute without queueing behind the pause they hold; an older generation can NEVER release a newer cut.
 * - A barrier holder never submits or waits for a command that its own barrier excludes (D1-W11-7).
 */
export type WorkerBarrierEntry =
  | (WorkerBarrierBase<'backup-pause'> & {
      readonly rootScope: string;
      readonly pauseTokenId: string;
    })
  | (WorkerBarrierBase<'backup-resume'> & {
      readonly rootScope: string;
      readonly pauseTokenId: string;
      readonly reason: 'completed' | 'failed';
    })
  | (WorkerBarrierBase<'capture-cut'> & {
      readonly cutId: string;
      readonly workspaceId: string;
      readonly captureGeneration: CaptureGeneration;
      readonly enrolledChildAppIds: readonly string[];
      readonly rawCaptureExcludesColdOpen: boolean;
    })
  | (WorkerBarrierBase<'capture-cut-action'> & {
      readonly cutId: string;
      readonly workspaceId: string;
      readonly captureGeneration: CaptureGeneration;
      readonly action: CaptureCutScopedActionKind;
      readonly bypassesOwnPause: true;
      readonly openInput?: CoreWriteOpenBarrierInput | undefined;
    })
  | (WorkerBarrierBase<'capture-cut-release'> & {
      readonly cutId: string;
      readonly workspaceId: string;
      readonly captureGeneration: CaptureGeneration;
      readonly reason: 'completed' | 'failed';
      readonly bypassesOwnPause: true;
    })
  | (WorkerBarrierBase<'close'> & {
      readonly expectedReaderGeneration: ReaderGeneration;
      readonly drainReadersBeforeClose: true;
      readonly childAppDatabaseKeys: readonly string[];
    })
  | (WorkerBarrierBase<'open'> & {
      readonly hostIndex: 0 | 1 | 2 | 3 | 4;
      readonly openInput: CoreWriteOpenBarrierInput;
      readonly readOnlyProbeOnRefusal: boolean;
      readonly forbidSyntheticReplacement: true;
    })
  | (WorkerBarrierBase<'policy-publication'> & {
      readonly input: RuntimePolicyPublicationInput;
    })
  | (WorkerBarrierBase<'checkpoint'> & {
      readonly mode: 'PASSIVE' | 'TRUNCATE' | 'RESTART';
    })
  | (WorkerBarrierBase<'reclaim'> & {
      readonly maxPages: number;
    })
  | (WorkerBarrierBase<'seal'> & {
      readonly reason: string;
    });

interface WorkerBarrierOkReplyBase<Kind extends WorkerBarrierKind> {
  readonly ok: true;
  readonly barrierId: string;
  readonly barrierKind: Kind;
  readonly databaseKey: string;
  readonly openingGeneration: OpeningGeneration;
  readonly barrierEpoch: number;
}

type WorkerBarrierOkReplyUnion =
  | WorkerBarrierOkReplyBase<'backup-pause'>
  | WorkerBarrierOkReplyBase<'backup-resume'>
  | WorkerBarrierOkReplyBase<'open'>
  | WorkerBarrierOkReplyBase<'close'>
  | (WorkerBarrierOkReplyBase<'capture-cut'> & {
      readonly cutId: string;
      readonly captureGeneration: CaptureGeneration;
    })
  | (WorkerBarrierOkReplyBase<'capture-cut-action'> & {
      readonly cutId: string;
      readonly captureGeneration: CaptureGeneration;
    })
  | (WorkerBarrierOkReplyBase<'capture-cut-release'> & {
      readonly cutId: string;
      readonly captureGeneration: CaptureGeneration;
    })
  | (WorkerBarrierOkReplyBase<'policy-publication'> & {
      readonly result: RuntimePolicyPublicationResult;
    })
  | (WorkerBarrierOkReplyBase<'checkpoint'> & {
      readonly checkpoint: ControlCheckpoint;
    })
  | (WorkerBarrierOkReplyBase<'reclaim'> & {
      readonly complete: boolean;
    })
  | (WorkerBarrierOkReplyBase<'seal'> & {
      readonly digest: string | null;
    });

/**
 * Typed worker reply discriminated by `barrierKind` (A2, A5).
 * Preserves per-barrier results: `policy-publication` carries `RuntimePolicyPublicationResult` (`Q:1964-1968`),
 * `checkpoint` carries `ControlCheckpoint`, `reclaim` carries `complete: boolean`, and `seal` carries `digest: string | null`.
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
