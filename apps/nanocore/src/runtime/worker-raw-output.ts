import { sha256Hex } from '@openkit/protocol/digest';
import type { z } from 'zod';
import {
  assertWorkerRawOutputFinalStatusOffMain,
  assertWorkerRawOutputPosition,
  checkWorkerRawOutputAdmissionOffMain,
  initializeWorkerRawOutputOffMain,
  invalidateWorkerRawOutputOffMain,
  MAX_WORKER_RAW_OUTPUT_BYTES,
  observeWorkerRawOutputOffMain,
  readWorkerRawOutputOffMain,
  settleWorkerRawOutputOffMain,
  WorkerRawOutputAuthorityError,
  WorkerRawOutputBudgetExceededError,
  WorkerRawOutputPendingError,
  type WorkerRawOutputPosition,
  type WorkerRawOutputScope,
  WorkerRawOutputStateSchema,
} from '../capability/gateway-storage.js';
import type { CapabilityLedgerOwner, StartedCapabilityCall } from '../capability/usage-ledger.js';
import { OperationError } from '../operation-error-core.js';

export {
  assertWorkerRawOutputFinalStatusOffMain,
  assertWorkerRawOutputPosition,
  checkWorkerRawOutputAdmissionOffMain,
  initializeWorkerRawOutputOffMain,
  invalidateWorkerRawOutputOffMain,
  MAX_WORKER_RAW_OUTPUT_BYTES,
  observeWorkerRawOutputOffMain,
  readWorkerRawOutputOffMain,
  settleWorkerRawOutputOffMain,
  WorkerRawOutputAuthorityError,
  WorkerRawOutputBudgetExceededError,
  WorkerRawOutputPendingError,
  type WorkerRawOutputPosition,
  type WorkerRawOutputScope,
  WorkerRawOutputStateSchema,
};

const POSITION_BYTES = 262_144;
type RawState = z.infer<typeof WorkerRawOutputStateSchema>;

/** Shared provisional Turn total, initialized from acknowledged canonical proof by the Gateway. */
export interface WorkerRawOutputTurnWatermark {
  rawOutputBytes: number;
  exhausted: boolean;
}

/** Coalesces one actual Call; sender resolution must mean its native outer FULL acknowledgement. */
export function createWorkerRawOutputCoalescer(
  initial: RawState,
  turn: WorkerRawOutputTurnWatermark,
  send: (positions: readonly WorkerRawOutputPosition[], force: boolean) => Promise<void>
) {
  const state = WorkerRawOutputStateSchema.parse(initial);
  if (
    state.coverage !== 'pending' ||
    !Number.isSafeInteger(turn.rawOutputBytes) ||
    turn.rawOutputBytes < state.byteLength ||
    turn.exhausted !== turn.rawOutputBytes > MAX_WORKER_RAW_OUTPUT_BYTES
  )
    throw new WorkerRawOutputAuthorityError();
  const positions = { ...state.positions };
  let keys = Object.keys(positions).length;
  let inventoryBytes = Buffer.byteLength(JSON.stringify(positions));
  const pending = new Map<string, WorkerRawOutputPosition>();
  let version = 0;
  let acknowledged = 0;
  let forcePending = false;
  let failure: { error: unknown } | undefined;
  let inFlight: Promise<void> | undefined;
  let scheduled: ReturnType<typeof setImmediate> | undefined;
  const schedule = () => {
    if (scheduled || inFlight || failure || !pending.size) return;
    scheduled = setImmediate(() => {
      scheduled = undefined;
      void flush();
    });
  };
  const flush = (): Promise<void> => {
    if (failure) return Promise.reject(failure.error);
    if (inFlight) return inFlight;
    if (!pending.size) return Promise.resolve();
    if (scheduled) clearImmediate(scheduled);
    scheduled = undefined;
    const batch = [...pending.values()];
    const target = version;
    const force = forcePending;
    forcePending = false;
    pending.clear();
    inFlight = Promise.resolve()
      .then(() => send(batch, force))
      .then(
        () => {
          acknowledged = target;
        },
        (error: unknown) => {
          failure = { error };
          throw error;
        }
      )
      .finally(() => {
        inFlight = undefined;
        schedule();
      });
    // Scheduled sends have no immediate waiter; retain their rejection for every later barrier.
    void inFlight.catch(() => {});
    return inFlight;
  };
  return {
    /** Runs synchronously before normalization; merge only after checking this exact source prefix. */
    observe(position: WorkerRawOutputPosition) {
      if (failure) throw failure.error;
      assertWorkerRawOutputPosition(position);
      const key = sha256Hex(JSON.stringify([position.attemptId, position.partId, position.field]));
      const previous = positions[key] ?? 0;
      if (position.fromBytePosition > previous) throw new WorkerRawOutputAuthorityError();
      const chargedBytes = Math.max(0, position.bytePosition - previous);
      if (chargedBytes) {
        // Canonical JSON adds quoted key, colon, digits and an optional comma.
        const bytes =
          inventoryBytes +
          (previous
            ? String(position.bytePosition).length - String(previous).length
            : key.length + 3 + String(position.bytePosition).length + (keys ? 1 : 0));
        const total = turn.rawOutputBytes + chargedBytes;
        if (bytes > POSITION_BYTES || !Number.isSafeInteger(total))
          throw new WorkerRawOutputAuthorityError();
        inventoryBytes = bytes;
        if (!previous) keys += 1;
        positions[key] = position.bytePosition;
        turn.rawOutputBytes = total;
        turn.exhausted = total > MAX_WORKER_RAW_OUTPUT_BYTES;
        const earlier = pending.get(key);
        pending.set(key, { ...position, fromBytePosition: earlier?.fromBytePosition ?? previous });
        version += 1;
        schedule();
      }
      return { rawOutputBytes: turn.rawOutputBytes, exhausted: turn.exhausted, chargedBytes };
    },
    /** Captures this immutable sufficient prefix; later arrivals cannot advance its ACK target. */
    cover(force = false): Promise<void> {
      const target = version;
      if (force && pending.size) forcePending = true;
      const wait = (): Promise<void> => {
        if (failure) return Promise.reject(failure.error);
        if (acknowledged >= target) return Promise.resolve();
        return flush().then(wait);
      };
      return wait();
    },
  };
}

function retiredSyncRawOutput(name: string): never {
  throw new OperationError(
    'storage_unavailable',
    `Synchronous Main raw-output call (${name}) is retired; use the off-Main Gateway reader/writer.`,
    503
  );
}

/** Retired sync helper: callers must use `initializeWorkerRawOutputOffMain`. */
export function initializeWorkerRawOutput(
  _db: CapabilityLedgerOwner,
  _call: StartedCapabilityCall,
  _scope: WorkerRawOutputScope
): void {
  retiredSyncRawOutput('initializeWorkerRawOutput');
}

/** Retired sync helper: callers must use `readWorkerRawOutputOffMain`. */
export function readWorkerRawOutput(
  _db: CapabilityLedgerOwner,
  _scope: WorkerRawOutputScope
): { rawOutputBytes: number; exhausted: boolean } {
  retiredSyncRawOutput('readWorkerRawOutput');
}

/** Retired sync helper: callers must use `readWorkerRawOutputOffMain(..., { requireAvailable: true })`. */
export function requireWorkerRawOutputAvailable(
  _db: CapabilityLedgerOwner,
  _scope: WorkerRawOutputScope
): void {
  retiredSyncRawOutput('requireWorkerRawOutputAvailable');
}

/** Retired sync helper: callers must use `invalidateWorkerRawOutputOffMain`. */
export function invalidateWorkerRawOutputProof(
  _db: CapabilityLedgerOwner,
  _scope: WorkerRawOutputScope,
  _callId: string
): void {
  retiredSyncRawOutput('invalidateWorkerRawOutputProof');
}

/** Retired sync helper: callers must use `settleWorkerRawOutputOffMain`. */
export function settleWorkerRawOutput(
  _db: CapabilityLedgerOwner,
  _scope: WorkerRawOutputScope,
  _callId: string,
  _complete: boolean
): void {
  retiredSyncRawOutput('settleWorkerRawOutput');
}

/** Retired sync helper: callers must use `assertWorkerRawOutputFinalStatusOffMain`. */
export function assertWorkerRawOutputFinalStatus(
  _db: CapabilityLedgerOwner,
  _scope: WorkerRawOutputScope,
  _completion: boolean
): void {
  retiredSyncRawOutput('assertWorkerRawOutputFinalStatus');
}

/** Retired sync helper: callers must use `observeWorkerRawOutputOffMain`. */
export function observeWorkerRawOutput(
  _db: CapabilityLedgerOwner,
  _input: WorkerRawOutputScope & { readonly callId: string } & WorkerRawOutputPosition
): { rawOutputBytes: number; exhausted: boolean; chargedBytes: number } {
  retiredSyncRawOutput('observeWorkerRawOutput');
}
