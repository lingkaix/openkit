import { addAbortListener } from 'node:events';
import type { CoreWriteOriginalKey } from './core-write-original-key.js';
import { emitCoreWriteDecisionTransition } from './core-write-test-seams.js';
import type { MonotonicMs } from './core-write-time.js';

/**
 * Closed 4-bit state encoding packed into the low nibble of one unsigned 64-bit atomic decision word (W4, D1-W4, A7).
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
export const MAX_DECISION_GENERATION = (1n << 60n) - 1n;

let nextDedicatedGeneration = 1n;

interface DecisionCellObserverState {
  readonly attemptId: number;
  readonly operation: string;
  readonly databaseKey: string;
  readonly originalKey: CoreWriteOriginalKey;
  revokedEmitted: boolean;
  decidingEmitted: boolean;
  finalEmitted: boolean;
}

const cellObserverMetadata = new WeakMap<
  SharedArrayBuffer,
  Map<number, DecisionCellObserverState>
>();

function readCellObserverState(cell: DecisionCellRef): DecisionCellObserverState | undefined {
  return cellObserverMetadata.get(cell.buffer)?.get(cell.index);
}

function emitObservedTransition(
  state: DecisionCellObserverState | undefined,
  nextState: 'OPEN' | 'DECIDING' | 'REVOKED' | 'COMMITTED' | 'NOT_COMMITTED',
  reason?: string
): void {
  if (!state) return;
  if (nextState === 'REVOKED') {
    if (state.revokedEmitted) return;
    state.revokedEmitted = true;
  } else if (nextState === 'DECIDING') {
    if (state.decidingEmitted) return;
    state.decidingEmitted = true;
  } else if (nextState === 'COMMITTED' || nextState === 'NOT_COMMITTED') {
    if (state.finalEmitted) return;
    state.finalEmitted = true;
  }
  emitCoreWriteDecisionTransition({
    attemptId: state.attemptId,
    operation: state.operation,
    databaseKey: state.databaseKey,
    originalKey: state.originalKey,
    state: nextState,
    ...(reason !== undefined ? { reason } : {}),
  });
}

/**
 * Binds read-only attempt metadata to an owner-created decision cell or multi-stage plan and emits the initial `OPEN`
 * transition from the decision-cell owner (`core-write-decision-word.ts`).
 */
export function attachDecisionCellObserverMetadata(
  target: DecisionCellRef | MultiStageDecisionPlan,
  meta: {
    readonly attemptId: number;
    readonly operation: string;
    readonly databaseKey: string;
    readonly originalKey: CoreWriteOriginalKey;
  }
): void {
  const state: DecisionCellObserverState = {
    attemptId: meta.attemptId,
    operation: meta.operation,
    databaseKey: meta.databaseKey,
    originalKey: meta.originalKey,
    revokedEmitted: false,
    decidingEmitted: false,
    finalEmitted: false,
  };
  const cells = 'stages' in target ? target.stages.map((entry) => entry.cell) : [target];
  for (const cell of cells) {
    let byIndex = cellObserverMetadata.get(cell.buffer);
    if (!byIndex) {
      byIndex = new Map();
      cellObserverMetadata.set(cell.buffer, byIndex);
    }
    byIndex.set(cell.index, state);
  }
  emitObservedTransition(state, 'OPEN');
}

/**
 * Records worker-thread settlement (`DECIDING` when crossed, then `COMMITTED | NOT_COMMITTED`) on Main from the
 * correlated `CommandFinalAck`, emitted by the decision-cell owner without double-firing.
 */
export function observeDecisionCellWorkerSettlement(
  target: DecisionCellRef | MultiStageDecisionPlan,
  ack: CommandFinalAck
): void {
  const primaryCell = 'stages' in target ? target.stages[0]?.cell : target;
  if (!primaryCell) return;
  const state = readCellObserverState(primaryCell);
  if (!state) return;
  const enteredDeciding =
    ack.decisionState === 'COMMITTED' ||
    ack.stages.some((stage) => stage.disposition === 'committed');
  if (enteredDeciding) {
    emitObservedTransition(state, 'DECIDING');
  }
  emitObservedTransition(state, ack.decisionState === 'COMMITTED' ? 'COMMITTED' : 'NOT_COMMITTED');
  cellObserverMetadata.delete(primaryCell.buffer);
}

/** Byte size of one unsigned 64-bit atomic command decision cell. */
export const DECISION_CELL_BYTES = BigUint64Array.BYTES_PER_ELEMENT;

/** Wire-transferable reference to one command's unsigned 64-bit atomic decision cell (default: one dedicated cell per command). */
export interface DecisionCellRef {
  readonly buffer: SharedArrayBuffer;
  readonly index: number;
  readonly generation: bigint;
}

/** Decoded snapshot of a decision cell's unsigned 64-bit atomic word. */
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
  readonly originalKey: CoreWriteOriginalKey;
  readonly evidenceDigest?: string | null | undefined;
}

/**
 * Multi-stage atomic decision plan for flows with more than one irrevocable boundary (Vault tenant + outer Core,
 * App candidate + App final file replace, migration, history publication, Policy, refusal Audit) (D1-W4, A6).
 * Each stage owns its own unsigned 64-bit decision cell inside one shared buffer so Main can revoke all still-OPEN
 * subsequent stages without overwriting earlier committed or deciding stages.
 */
export interface MultiStageDecisionPlan {
  readonly buffer: SharedArrayBuffer;
  readonly stages: readonly {
    readonly stage: CoreWriteCommitStageKind;
    readonly cell: DecisionCellRef;
  }[];
}

/** Result of revoking all still-OPEN stages in a multi-stage decision plan (A6). */
export interface MultiStageRevokeResult {
  readonly revokedStages: readonly CoreWriteCommitStageKind[];
  readonly alreadyPastOpenStages: readonly {
    readonly stage: CoreWriteCommitStageKind;
    readonly observed: DecodedDecisionWord;
  }[];
  readonly stageStates: readonly {
    readonly stage: CoreWriteCommitStageKind;
    readonly observed: DecodedDecisionWord;
  }[];
}

/**
 * Correlated final ACK emitted by the owner worker once a command settles (D1-W4(c)/(d), A2).
 * Keeps product-write truth and refusal-Audit truth separate and carries the structured `CoreWriteOriginalKey`.
 */
export interface CommandFinalAck {
  readonly hostIncarnation: string;
  readonly commandId: number;
  readonly operation: string;
  readonly originalKey: CoreWriteOriginalKey;
  readonly decisionState: DecisionWordFinalStateName;
  readonly stages: readonly StageCommitOutcome[];
  readonly productWritten: boolean | 'unknown';
  readonly auditWritten: boolean | 'unknown';
  readonly exactReplay?: boolean | undefined;
  readonly replyNotRetained?: boolean | undefined;
  readonly acknowledgedReceiptsCommitted?: boolean | undefined;
  readonly observedAtMs: MonotonicMs;
}

/** Packs a 60-bit non-wrapping positive generation and 4-bit state into one unsigned 64-bit word (A7). */
export function packDecisionWord(generation: bigint, state: DecisionWordStateCode): bigint {
  if (generation <= 0n || generation > MAX_DECISION_GENERATION) {
    throw new RangeError('Decision cell generation must be in [1, 2^60 - 1].');
  }
  return BigInt.asUintN(64, (generation << GENERATION_SHIFT) | (state & STATE_MASK));
}

/** Decodes an unsigned 64-bit decision word into its `(generation, state)` pair (A7). */
export function unpackDecisionWord(raw: bigint): DecodedDecisionWord {
  const unsigned = BigInt.asUintN(64, raw);
  const stateCode = unsigned & STATE_MASK;
  const generation = unsigned >> GENERATION_SHIFT;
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
  return { generation, state, raw: unsigned };
}

/** Allocates one dedicated 8-byte `SharedArrayBuffer` cell initialized to `(generation, OPEN)` (D1-W4(d), A7). */
export function createCommandDecisionCell(generation?: bigint): DecisionCellRef {
  const gen = generation ?? nextDedicatedGeneration++;
  const buffer = new SharedArrayBuffer(DECISION_CELL_BYTES);
  const view = new BigUint64Array(buffer);
  Atomics.store(view, 0, packDecisionWord(gen, DECISION_WORD_STATE.OPEN));
  return Object.freeze({ buffer, index: 0, generation: gen });
}

/**
 * Allocates one contiguous `SharedArrayBuffer` with one unsigned 64-bit decision cell per declared stage (A6).
 * Each stage receives a distinct monotonic generation and starts in `OPEN`.
 */
export function createMultiStageDecisionPlan(
  stageKinds: readonly CoreWriteCommitStageKind[],
  startingGeneration?: bigint
): MultiStageDecisionPlan {
  if (stageKinds.length === 0) {
    throw new RangeError('Multi-stage decision plan requires at least one commit stage.');
  }
  const buffer = new SharedArrayBuffer(DECISION_CELL_BYTES * stageKinds.length);
  const view = new BigUint64Array(buffer);
  let cursor = startingGeneration ?? nextDedicatedGeneration;
  const stages = stageKinds.map((stage, index) => {
    const gen = cursor;
    cursor += 1n;
    Atomics.store(view, index, packDecisionWord(gen, DECISION_WORD_STATE.OPEN));
    const cell: DecisionCellRef = Object.freeze({ buffer, index, generation: gen });
    return Object.freeze({ stage, cell });
  });
  if (startingGeneration === undefined) {
    nextDedicatedGeneration = cursor;
  }
  return Object.freeze({ buffer, stages: Object.freeze(stages) });
}

/** Reads the current atomic `(generation, state)` snapshot of `cell` using unsigned 64-bit loads (A7). */
export function readDecisionWord(cell: DecisionCellRef): DecodedDecisionWord {
  const view = new BigUint64Array(cell.buffer);
  return unpackDecisionWord(Atomics.load(view, cell.index));
}

/**
 * Main-thread revoke transition (`OPEN -> REVOKED`) matching both generation and state in one unsigned 64-bit CAS (W4, A7).
 * Returning `true` proves this stage has not crossed its irrevocable point.
 */
export function tryMainRevoke(
  cell: DecisionCellRef,
  reason?: string
): {
  readonly revoked: boolean;
  readonly observed: DecodedDecisionWord;
} {
  const view = new BigUint64Array(cell.buffer);
  const expected = packDecisionWord(cell.generation, DECISION_WORD_STATE.OPEN);
  const desired = packDecisionWord(cell.generation, DECISION_WORD_STATE.REVOKED);
  const previous = Atomics.compareExchange(view, cell.index, expected, desired);
  if (previous === expected) {
    emitObservedTransition(readCellObserverState(cell), 'REVOKED', reason);
    return { revoked: true, observed: unpackDecisionWord(desired) };
  }
  return { revoked: false, observed: unpackDecisionWord(previous) };
}

/**
 * Revokes every still-OPEN stage in a multi-stage plan in stage order (A6).
 * Earlier stages already in `DECIDING` / `COMMITTED` / `UNKNOWN` are preserved intact; later still-OPEN stages
 * close immediately so they cannot cross their irrevocable points after Main revokes.
 */
export function tryMainRevokeStagePlan(
  plan: MultiStageDecisionPlan,
  reason?: string
): MultiStageRevokeResult {
  const revokedStages: CoreWriteCommitStageKind[] = [];
  const alreadyPastOpenStages: {
    readonly stage: CoreWriteCommitStageKind;
    readonly observed: DecodedDecisionWord;
  }[] = [];
  const stageStates: {
    readonly stage: CoreWriteCommitStageKind;
    readonly observed: DecodedDecisionWord;
  }[] = [];
  for (const entry of plan.stages) {
    const result = tryMainRevoke(entry.cell, reason);
    stageStates.push({ stage: entry.stage, observed: result.observed });
    if (result.revoked) {
      revokedStages.push(entry.stage);
    } else if (result.observed.state !== 'REVOKED') {
      alreadyPastOpenStages.push({ stage: entry.stage, observed: result.observed });
    }
  }
  return Object.freeze({
    revokedStages: Object.freeze(revokedStages),
    alreadyPastOpenStages: Object.freeze(alreadyPastOpenStages),
    stageStates: Object.freeze(stageStates),
  });
}

/**
 * Worker-thread deciding transition (`OPEN -> DECIDING`) immediately before a stage's first irrevocable decision point (W4, A7).
 * Returning `false` means Main revoked this stage (or generation mismatched) and the worker must roll back.
 */
export function tryWorkerDecide(cell: DecisionCellRef): {
  readonly won: boolean;
  readonly observed: DecodedDecisionWord;
} {
  const view = new BigUint64Array(cell.buffer);
  const expected = packDecisionWord(cell.generation, DECISION_WORD_STATE.OPEN);
  const desired = packDecisionWord(cell.generation, DECISION_WORD_STATE.DECIDING);
  const previous = Atomics.compareExchange(view, cell.index, expected, desired);
  if (previous === expected) {
    emitObservedTransition(readCellObserverState(cell), 'DECIDING');
    return { won: true, observed: unpackDecisionWord(desired) };
  }
  return { won: false, observed: unpackDecisionWord(previous) };
}

/**
 * Worker-thread finalization:
 * - From `DECIDING` -> `COMMITTED | NOT_COMMITTED | UNKNOWN`.
 * - From `OPEN` or `REVOKED` -> ONLY `NOT_COMMITTED` (pre-DECIDING failure or clean revoke without entering DECIDING).
 *   If rollback is unproved or an earlier stage is unknown, the command/stage outcome reports `UNKNOWN` on
 *   `StageCommitOutcome` / `CommandFinalAck.decisionState` rather than mutating an `OPEN`/`REVOKED` cell to `UNKNOWN`.
 * Matches `(generation, fromState)` atomically via unsigned 64-bit CAS (A6, A7, C2a #2).
 */
export function sealDecisionFinal(
  cell: DecisionCellRef,
  fromState: 'OPEN' | 'REVOKED' | 'DECIDING',
  finalState: DecisionWordFinalStateName,
  reason?: string
): boolean {
  if ((fromState === 'OPEN' || fromState === 'REVOKED') && finalState !== 'NOT_COMMITTED') {
    throw new Error(`A ${fromState} decision cell can only finalize to NOT_COMMITTED.`);
  }
  const view = new BigUint64Array(cell.buffer);
  const expected = packDecisionWord(cell.generation, DECISION_WORD_STATE[fromState]);
  const desired = packDecisionWord(cell.generation, DECISION_WORD_STATE[finalState]);
  const won = Atomics.compareExchange(view, cell.index, expected, desired) === expected;
  if (won && (finalState === 'COMMITTED' || finalState === 'NOT_COMMITTED')) {
    emitObservedTransition(readCellObserverState(cell), finalState, reason);
  }
  return won;
}

/**
 * Subscribes a non-suppressible `events.addAbortListener` to revoke `cell` (or all remaining OPEN stages of a
 * `MultiStageDecisionPlan`) on abort, with both initial and post-registration checks (W4, D1-W4, A6).
 */
export function attachNonSuppressibleAbortRevoke(
  signal: AbortSignal | undefined,
  target: DecisionCellRef | MultiStageDecisionPlan,
  onRevoked?: (observed: DecodedDecisionWord | MultiStageRevokeResult) => void
): () => void {
  if (!signal) return () => {};
  const trigger = () => {
    if ('stages' in target) {
      const result = tryMainRevokeStagePlan(target, 'aborted');
      if (result.revokedStages.length > 0) {
        onRevoked?.(result);
      }
      return;
    }
    const result = tryMainRevoke(target, 'aborted');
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
