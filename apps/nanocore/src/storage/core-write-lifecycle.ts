import type { DecisionCellRef } from './core-write-decision-word.js';
import type { AbsoluteMonotonicDeadline } from './core-write-time.js';

/** Monotonic generation of one admitted database opening on its pinned worker host (W3, D1-W3). */
export type OpeningGeneration = number & { readonly __brand: 'OpeningGeneration' };

/** Monotonic generation tracking reader acquisitions so close drains readers before writer shutdown (check §1). */
export type ReaderGeneration = number & { readonly __brand: 'ReaderGeneration' };

/** Monotonic generation scoping a Workspace capture cut and its enrolled child Apps (D1-W3, check §1). */
export type CaptureGeneration = number & { readonly __brand: 'CaptureGeneration' };

/** Closed set of worker FIFO lifecycle barrier operations (W3, D1-W3). */
export type WorkerBarrierKind =
  | 'backup-pause'
  | 'capture-cut'
  | 'close'
  | 'open'
  | 'policy-publication'
  | 'checkpoint'
  | 'reclaim'
  | 'seal';

interface WorkerBarrierBase<Kind extends WorkerBarrierKind> {
  readonly commandClass: 'lifecycle-barrier';
  readonly barrierKind: Kind;
  readonly barrierId: string;
  readonly databaseKey: string;
  readonly openingGeneration: OpeningGeneration;
  readonly deadline: AbsoluteMonotonicDeadline;
  readonly decisionCell: DecisionCellRef;
}

/**
 * Worker FIFO barrier entries (W3, D1-W3).
 * A barrier waits for earlier entries in the database's worker FIFO; later entries wait behind it with their own cells.
 * A barrier holder must never submit or wait for a command that its own barrier excludes (D1-W11).
 */
export type WorkerBarrierEntry =
  | (WorkerBarrierBase<'backup-pause'> & {
      readonly rootScope: string;
      readonly pauseTokenId: string;
    })
  | (WorkerBarrierBase<'capture-cut'> & {
      readonly workspaceId: string;
      readonly captureGeneration: CaptureGeneration;
      readonly enrolledChildAppIds: readonly string[];
      readonly rawCaptureExcludesColdOpen: boolean;
    })
  | (WorkerBarrierBase<'close'> & {
      readonly expectedReaderGeneration: ReaderGeneration;
      readonly drainReadersBeforeClose: true;
      readonly childAppDatabaseKeys: readonly string[];
    })
  | (WorkerBarrierBase<'open'> & {
      readonly hostIndex: 0 | 1 | 2 | 3 | 4;
      readonly dbPath: string;
      readonly readOnlyProbeOnRefusal: boolean;
      readonly forbidSyntheticReplacement: true;
    })
  | (WorkerBarrierBase<'policy-publication'> & {
      readonly policyRevision: number;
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
