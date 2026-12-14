import { addAbortListener } from 'node:events';
import type { MonotonicMs } from './core-write-time.js';

/**
 * Closed 4-bit state encoding packed into the low nibble of one 64-bit atomic decision word (W4, D1-W4).
 * High 60 bits carry the monotonic non-wrapping generation, so `(generation, state)` always compare atomically.
 */
export const DECISION_WORD_STATE = {
  OPEN: 0n,
  REVOKED: 1n,
  DECIDING: 2n,
  COMMITTED: 3n,
  NOT_COMMITTED: 4n,
  UNKNOWN: 5n,
} as const;

export type DecisionWordStateCode = (typeof DECISION_WORD_STATE)[keyof typeof DECISION_WORD_STATE];

export type DecisionWordStateName = keyof typeof DECISION_WORD_STATE;

export type DecisionWordFinalStateName = 'COMMITTED' | 'NOT_COMMITTED' | 'UNKNOWN';

const STATE_MASK = 0x0fn;
const GENERATION_SHIFT = 4n;
const MAX_GENERATION = (1n << 60n) - 1n;

let nextDedicatedGeneration = 1n;

/** Byte size of one 64-bit atomic command decision cell. */
export const DECISION_CELL_BYTES = BigInt64Array.BYTES_PER_ELEMENT;

/** Wire-transferable reference to one command's 64-bit atomic decision cell (default: one dedicated cell per command). */
export interface DecisionCellRef {
  readonly buffer: SharedArrayBuffer;
  readonly index: number;
  readonly generation: bigint;
}

/** Decoded snapshot of a decision cell's 64-bit atomic word. */
export interface DecodedDecisionWord {
  readonly generation: bigint;
  readonly state: DecisionWordStateName;
  readonly raw: bigint;
}

/**
 * Every multi-stage commit boundary in the storage layer that may commit independently of the outer Core SQL COMMIT
 * (D1-W4, D1-W11). A later revoke never undoes an earlier committed stage.
 */
export type CoreWriteCommitStageKind =
  | 'outer-core-sql'
  | 'vault-tenant-sql'
  | 'app-candidate-commit'
  | 'app-final-file-replace'
  | 'migration'
  | 'history-publication'
  | 'policy-state'
  | 'refusal-audit'
  | 'nanohost-native-sql'
  | 'workspace-sql';

/** Definite or uncertain commit disposition of one stage inside a command. */
export type StageCommitDisposition = 'committed' | 'proved-not-committed' | 'unknown';

/** Per-stage commit outcome recorded for multi-stage flows and refusal-with-Audit flows (D1-W4). */
export interface StageCommitOutcome {
  readonly stage: CoreWriteCommitStageKind;
  readonly disposition: StageCommitDisposition;
  readonly originalKey: string;
  readonly evidenceDigest?: string | null | undefined;
}

/**
 * Correlated final ACK emitted by the owner worker once a command settles (D1-W4(c)/(d)).
 * Keeps product-write truth and refusal-Audit truth separate.
 */
export interface CommandFinalAck {
  readonly hostIncarnation: string;
  readonly commandId: string;
  readonly operation: string;
  readonly originalKey: string;
  readonly decisionState: DecisionWordFinalStateName;
  readonly stages: readonly StageCommitOutcome[];
  readonly productWritten: boolean | 'unknown';
  readonly auditWritten: boolean | 'unknown';
  readonly observedAtMs: MonotonicMs;
}

/** Packs a 60-bit non-wrapping generation and 4-bit state into one signed 64-bit word. */
export function packDecisionWord(generation: bigint, state: DecisionWordStateCode): bigint {
  if (generation <= 0n || generation > MAX_GENERATION) {
    throw new RangeError('Decision cell generation must be in [1, 2^60 - 1].');
  }
  return (generation << GENERATION_SHIFT) | (state & STATE_MASK);
}

/** Decodes a 64-bit decision word into its `(generation, state)` pair. */
export function unpackDecisionWord(raw: bigint): DecodedDecisionWord {
  const stateCode = raw & STATE_MASK;
  const generation = raw >> GENERATION_SHIFT;
  let state: DecisionWordStateName;
  switch (stateCode) {
    case DECISION_WORD_STATE.OPEN:
      state = 'OPEN';
      break;
    case DECISION_WORD_STATE.REVOKED:
      state = 'REVOKED';
      break;
    case DECISION_WORD_STATE.DECIDING:
      state = 'DECIDING';
      break;
    case DECISION_WORD_STATE.COMMITTED:
      state = 'COMMITTED';
      break;
    case DECISION_WORD_STATE.NOT_COMMITTED:
      state = 'NOT_COMMITTED';
      break;
    case DECISION_WORD_STATE.UNKNOWN:
      state = 'UNKNOWN';
      break;
    default:
      state = 'UNKNOWN';
      break;
  }
  return { generation, state, raw };
}

/** Allocates one dedicated 8-byte `SharedArrayBuffer` cell initialized to `(generation, OPEN)` (D1-W4(d) default). */
export function createCommandDecisionCell(generation?: bigint): DecisionCellRef {
  const gen = generation ?? nextDedicatedGeneration++;
  const buffer = new SharedArrayBuffer(DECISION_CELL_BYTES);
  const view = new BigInt64Array(buffer);
  Atomics.store(view, 0, packDecisionWord(gen, DECISION_WORD_STATE.OPEN));
  return Object.freeze({ buffer, index: 0, generation: gen });
}

/** Reads the current atomic `(generation, state)` snapshot of `cell`. */
export function readDecisionWord(cell: DecisionCellRef): DecodedDecisionWord {
  const view = new BigInt64Array(cell.buffer);
  return unpackDecisionWord(Atomics.load(view, cell.index));
}

/**
 * Main-thread revoke transition (`OPEN -> REVOKED`) matching both generation and state in one atomic CAS (W4, D1-W4).
 * Returning `true` proves this stage has not crossed its irrevocable point (for single-stage commands, proved not committed).
 */
export function tryMainRevoke(cell: DecisionCellRef): {
  readonly revoked: boolean;
  readonly observed: DecodedDecisionWord;
} {
  const view = new BigInt64Array(cell.buffer);
  const expected = packDecisionWord(cell.generation, DECISION_WORD_STATE.OPEN);
  const desired = packDecisionWord(cell.generation, DECISION_WORD_STATE.REVOKED);
  const previous = Atomics.compareExchange(view, cell.index, expected, desired);
  if (previous === expected) {
    return { revoked: true, observed: unpackDecisionWord(desired) };
  }
  return { revoked: false, observed: unpackDecisionWord(previous) };
}

/**
 * Worker-thread deciding transition (`OPEN -> DECIDING`) immediately before the first irrevocable decision point (W4, D1-W4).
 * Returning `false` means Main revoked the command (or generation mismatched) and the worker must roll back.
 */
export function tryWorkerDecide(cell: DecisionCellRef): {
  readonly won: boolean;
  readonly observed: DecodedDecisionWord;
} {
  const view = new BigInt64Array(cell.buffer);
  const expected = packDecisionWord(cell.generation, DECISION_WORD_STATE.OPEN);
  const desired = packDecisionWord(cell.generation, DECISION_WORD_STATE.DECIDING);
  const previous = Atomics.compareExchange(view, cell.index, expected, desired);
  if (previous === expected) {
    return { won: true, observed: unpackDecisionWord(desired) };
  }
  return { won: false, observed: unpackDecisionWord(previous) };
}

/**
 * Worker-thread finalization (`DECIDING -> COMMITTED | NOT_COMMITTED | UNKNOWN` or `REVOKED -> NOT_COMMITTED`).
 * Matches the exact cell generation atomically; returns `false` if the cell was never in the expected predecessor state.
 */
export function sealDecisionFinal(
  cell: DecisionCellRef,
  fromState: 'DECIDING' | 'REVOKED',
  finalState: DecisionWordFinalStateName
): boolean {
  if (fromState === 'REVOKED' && finalState !== 'NOT_COMMITTED') {
    throw new Error('A REVOKED decision cell can only finalize to NOT_COMMITTED.');
  }
  const view = new BigInt64Array(cell.buffer);
  const expected = packDecisionWord(cell.generation, DECISION_WORD_STATE[fromState]);
  const desired = packDecisionWord(cell.generation, DECISION_WORD_STATE[finalState]);
  return Atomics.compareExchange(view, cell.index, expected, desired) === expected;
}

/**
 * Subscribes a non-suppressible `events.addAbortListener` to revoke `cell` on abort, with both initial and
 * post-registration checks so no caller listener can suppress or race revocation (W4, D1-W4).
 */
export function attachNonSuppressibleAbortRevoke(
  signal: AbortSignal | undefined,
  cell: DecisionCellRef,
  onRevoked?: (observed: DecodedDecisionWord) => void
): () => void {
  if (!signal) return () => {};
  const trigger = () => {
    const result = tryMainRevoke(cell);
    if (result.revoked) {
      onRevoked?.(result.observed);
    }
  };
  if (signal.aborted) {
    trigger();
    return () => {};
  }
  const disposable = addAbortListener(signal, trigger);
  if (signal.aborted) {
    trigger();
    disposable[Symbol.dispose]();
    return () => {};
  }
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    disposable[Symbol.dispose]();
  };
}
