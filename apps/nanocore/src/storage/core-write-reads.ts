import type { OpeningGeneration, ReaderGeneration } from './core-write-lifecycle.js';
import type { CoreWriteOriginalKey } from './core-write-original-key.js';
import type { AbsoluteMonotonicDeadline } from './core-write-time.js';

/** Closed reasons why an off-Main bounded snapshot read could not produce a verified value or proved absence (W6). */
export type AsyncReadUnavailableKind =
  | 'not-open'
  | 'closing'
  | 'busy-timeout'
  | 'reader-pool-exhausted'
  | 'opening-mismatch'
  | 'recovery-required';

/**
 * Exhaustive typed result union for off-Main bounded WAL snapshot reads (W6, c0-brief item 1).
 * An in-flight write or held ACK never causes a read to wait behind a blocked writer or fabricate emptiness.
 */
export type AsyncReadResult<Value> =
  | {
      readonly state: 'value';
      readonly value: Value;
      readonly openingGeneration: OpeningGeneration;
      readonly readerGeneration: ReaderGeneration;
    }
  | {
      readonly state: 'proved-absent';
      readonly openingGeneration: OpeningGeneration;
      readonly readerGeneration: ReaderGeneration;
    }
  | {
      readonly state: 'unavailable';
      readonly kind: AsyncReadUnavailableKind;
      readonly reason: string;
    }
  | {
      readonly state: 'failed-verification';
      readonly reason: string;
      readonly originalKey?: CoreWriteOriginalKey | undefined;
    };

/** Bounded off-Main read descriptor targeting an admitted opening's query-only WAL snapshot pool (W6, check §1). */
export interface BoundedSnapshotReadRequest<QueryName extends string = string, Params = unknown> {
  readonly commandClass: 'read';
  readonly databaseKey: string;
  readonly expectedOpeningGeneration: OpeningGeneration;
  readonly queryName: QueryName;
  readonly params: Readonly<Params>;
  readonly deadline: AbsoluteMonotonicDeadline;
}

/** One capture-gate anchor row projected by the read-only capture-gate query (W6). */
export interface CaptureGateAnchor {
  readonly workspaceId: string;
  readonly sandboxBindingRef: string;
  readonly incarnationId: string;
  readonly originPhysicalEpoch: string;
}

/** Capture-gate read request preserving the original anchor rule: no resident and no hint returns `[]` (W6). */
export interface CaptureGateReadRequest {
  readonly databaseKey: string;
  readonly expectedOpeningGeneration: OpeningGeneration;
  readonly workspaceId: string;
  readonly hintSandboxBindingRef?: string | null | undefined;
  readonly deadline: AbsoluteMonotonicDeadline;
}

/**
 * Off-Main bounded WAL snapshot reader contract implemented across C1 (posting) and C2 (execution).
 * Reads execute on dedicated bounded query-only connections bound to verified openings and drained on close.
 */
export interface BoundedSnapshotReader {
  readSnapshot<Value, QueryName extends string = string, Params = unknown>(
    request: BoundedSnapshotReadRequest<QueryName, Params>,
    signal?: AbortSignal
  ): Promise<AsyncReadResult<Value>>;

  readCaptureGateAnchors(
    request: CaptureGateReadRequest,
    signal?: AbortSignal
  ): Promise<AsyncReadResult<readonly CaptureGateAnchor[]>>;
}
