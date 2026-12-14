import type { NanoHostTransportTokenRecord } from '../auth/nanohost-transport-token-store.js';
import type { NanoHostRuntimeTargetRecord } from '../runtime/nanohost-runtime-target-records.js';
import type { VerifiedWorkspaceCapture } from '../runtime/workspace-reconciliation-read.js';
import type { NanoHostCaptureGateInput } from './control-store-worker-protocol.js';
import type { OpeningGeneration, ReaderGeneration } from './core-write-lifecycle.js';
import type { CoreWriteOriginalKey } from './core-write-original-key.js';
import type { AbsoluteMonotonicDeadline } from './core-write-time.js';
import type { NanoHostEpochPlacement } from './nanohost-epoch-invalidation.js';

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

/**
 * Closed typed catalog of off-Main NanoHost/Core bounded snapshot queries linking query name -> (params, result) (A1, W6).
 * Prevents C1 and C3 from disagreeing on parameter or return shapes across a query name.
 */
export interface CoreWriteReadQueryMap {
  readonly 'nanohost.runtime-target': {
    readonly params: { readonly targetId: string };
    readonly result: NanoHostRuntimeTargetRecord | null;
  };
  readonly 'nanohost.ingress-sealed': {
    readonly params: { readonly incarnationId: string };
    readonly result: boolean;
  };
  readonly 'nanohost.pending-epoch-retirement': {
    readonly params: Record<string, never>;
    readonly result: NanoHostEpochPlacement | null;
  };
  readonly 'nanohost.transport-tokens': {
    readonly params: Record<string, never>;
    readonly result: readonly NanoHostTransportTokenRecord[];
  };
  readonly 'nanohost.capture-gate': {
    readonly params: NanoHostCaptureGateInput;
    readonly result: readonly VerifiedWorkspaceCapture[];
  };
  readonly 'nanohost.worker-completion': {
    readonly params: { readonly attemptId: string };
    readonly result: unknown;
  };
  readonly 'nanohost.observation-projection': {
    readonly params: { readonly projectionKind: string; readonly key: string };
    readonly result: unknown;
  };
}

export type CoreWriteReadQueryName = keyof CoreWriteReadQueryMap;

/** Bounded off-Main read descriptor targeting an admitted opening's query-only WAL snapshot pool (W6, A1). */
export interface BoundedSnapshotReadRequest<
  QueryName extends CoreWriteReadQueryName = CoreWriteReadQueryName,
> {
  readonly commandClass: 'read';
  readonly databaseKey: string;
  readonly expectedOpeningGeneration: OpeningGeneration;
  readonly queryName: QueryName;
  readonly params: Readonly<CoreWriteReadQueryMap[QueryName]['params']>;
  readonly deadline: AbsoluteMonotonicDeadline;
}

/**
 * Capture-gate read request directly reusing `NanoHostCaptureGateInput` (`attemptId + requiredBoundary + optional successorAttemptId`
 * OR `sandboxBindingRef`) (A4, W6).
 * Preserves `runtime/nanohost-capture-anchors.ts:76-84`: no resident and no hint returns `{ state: 'value', value: [] }`;
 * missing required attempt returns `proved-absent`; verification mismatch returns `failed-verification`.
 */
export interface CaptureGateReadRequest {
  readonly commandClass: 'read';
  readonly databaseKey: string;
  readonly expectedOpeningGeneration: OpeningGeneration;
  readonly input: NanoHostCaptureGateInput;
  readonly deadline: AbsoluteMonotonicDeadline;
}

/**
 * Off-Main bounded WAL snapshot reader contract implemented across C1 (posting) and C2 (execution).
 * Reads execute on dedicated bounded query-only connections bound to verified openings and drained on close.
 */
export interface BoundedSnapshotReader {
  readSnapshot<QueryName extends CoreWriteReadQueryName>(
    request: BoundedSnapshotReadRequest<QueryName>,
    signal?: AbortSignal
  ): Promise<AsyncReadResult<CoreWriteReadQueryMap[QueryName]['result']>>;

  readCaptureGate(
    request: CaptureGateReadRequest,
    signal?: AbortSignal
  ): Promise<AsyncReadResult<readonly VerifiedWorkspaceCapture[]>>;
}
