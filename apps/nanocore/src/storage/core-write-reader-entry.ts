import type { VerifiedWorkspaceCapture } from '../runtime/workspace-reconciliation-read.js';
import type { OpeningGeneration } from './core-write-lifecycle.js';
import type { CoreWriteReadbackEvidence } from './core-write-original-key.js';
import type {
  AsyncReadResult,
  BoundedSnapshotReadRequest,
  CaptureGateReadRequest,
  CoreWriteReadQueryMap,
  CoreWriteReadQueryName,
} from './core-write-reads.js';
import type { OffMainReceiptReadbackInput } from './core-write-receipts.js';
import type { AbsoluteMonotonicDeadline } from './core-write-time.js';

/**
 * Immutable opening reference owned by the opening state machine (A-P2).
 * Carries database key, root path, physical file identity, opening generation, and host incarnation.
 */
export interface CoreWriteOpeningRef {
  readonly databaseKey: string;
  readonly dataRoot: string | null;
  readonly path: string;
  readonly fileIdentity: string;
  readonly openingGeneration: OpeningGeneration;
  readonly hostIndex: 0 | 1 | 2 | 3 | 4;
  readonly hostIncarnation: string;
}

/**
 * Lifecycle states of one immutable backup pause ticket (A-P2, D2, D8, D9, D17, A20).
 * A waiting ticket holds nothing; cancel removes ONLY its own ticket; release removes ONLY the current ticket.
 */
export type CoreWriteBackupTicketState = 'waiting' | 'draining' | 'held' | 'released' | 'cancelled';

/** Immutable backup pause ticket minted per request before any `await` (A-P2). */
export interface CoreWriteBackupPauseTicket {
  readonly pauseTokenId: string;
  readonly rootScope: string;
  readonly databaseKey: string;
  readonly openingGeneration: OpeningGeneration;
  readonly deadline: AbsoluteMonotonicDeadline;
  readonly state: CoreWriteBackupTicketState;
}

/** Result of acquiring or releasing an immutable backup pause ticket (A-P2). */
export type CoreWriteBackupTicketAcquireResult =
  | {
      readonly ok: true;
      readonly ticket: CoreWriteBackupPauseTicket & { readonly state: 'held' };
    }
  | {
      readonly ok: false;
      readonly code: 'generation-mismatch' | 'expired' | 'cancelled' | 'precondition';
      readonly reason: string;
    };

/**
 * Single Main-side backup pause ticket controller replacing shared mutable `PostingHold` chaining
 * and duplicate worker backup-pause state (A-P2). Implemented in F1.
 */
export interface CoreWriteBackupTicketController {
  acquire(input: {
    readonly pauseTokenId: string;
    readonly rootScope: string;
    readonly databaseKey: string;
    readonly openingGeneration: OpeningGeneration;
    readonly deadline: AbsoluteMonotonicDeadline;
    readonly signal?: AbortSignal | undefined;
    readonly awaitDrain: (signal: AbortSignal) => Promise<void>;
  }): Promise<CoreWriteBackupTicketAcquireResult>;

  release(input: {
    readonly pauseTokenId: string;
    readonly rootScope: string;
    readonly databaseKey: string;
    readonly openingGeneration: OpeningGeneration;
  }):
    | { readonly ok: true }
    | { readonly ok: false; readonly code: 'generation-mismatch'; readonly reason: string };

  cancel(pauseTokenId: string): boolean;

  isScopePaused(databaseKey: string): boolean;

  activeTickets(databaseKey?: string): readonly CoreWriteBackupPauseTicket[];
}

/**
 * Single bounded off-Main reader entry for normal snapshot reads, capture-gate reads, and
 * post-exit receipt readback (A-P2, A-P5, Static Rule 5).
 * No Main-thread SQLite reads outside this entry.
 */
export interface CoreWriteReaderEntry {
  registerOpening(opening: CoreWriteOpeningRef, deadline: AbsoluteMonotonicDeadline): Promise<void>;

  readSnapshot<QueryName extends CoreWriteReadQueryName>(
    request: BoundedSnapshotReadRequest<QueryName>,
    signal?: AbortSignal
  ): Promise<AsyncReadResult<CoreWriteReadQueryMap[QueryName]['result']>>;

  readCaptureGate(
    request: CaptureGateReadRequest,
    signal?: AbortSignal
  ): Promise<AsyncReadResult<readonly VerifiedWorkspaceCapture[]>>;

  readReceipt(
    request: OffMainReceiptReadbackInput,
    signal?: AbortSignal
  ): Promise<CoreWriteReadbackEvidence>;

  drainAndRetireOpening(opening: CoreWriteOpeningRef): Promise<void>;

  shutdown(): Promise<void>;
}

/** Factory stub for the single bounded off-Main reader entry (implemented in F1/F2). */
export function createCoreWriteReaderEntry(): CoreWriteReaderEntry {
  throw new Error('not built');
}

/** Factory stub for the immutable backup pause ticket controller (implemented in F1). */
export function createCoreWriteBackupTicketController(): CoreWriteBackupTicketController {
  throw new Error('not built');
}
