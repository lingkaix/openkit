import type { PortOutcome, PortReadBackKey, PortRefusal } from '@openkit/protocol';
import type { WorkerStopDeclaration } from './adapter-registry.js';
import type { LifecycleDeadline } from './lifecycle-deadline.js';

/** One authenticated carrier. A reconnect advances the generation within the same incarnation. */
export interface WorkerShimSession {
  readonly sandboxIncarnationId: string;
  readonly connectionGeneration: number;
}

/** One Core-authorized Worker start, with the exact retained native reference when resuming. */
export interface WorkerShimStart {
  readonly workerId: string;
  readonly adapterId: string;
  readonly agentSessionId: string;
  readonly workSlotRef: string;
  readonly resume: { readonly locator: string; readonly digest: string } | null;
}

/** Monotonic desired state for an immutable Worker lifetime. */
export type WorkerShimDesiredWorker =
  | { readonly state: 'run'; readonly worker: WorkerShimStart }
  | { readonly state: 'stop'; readonly workerId: string };

/** Correlation of a one-shot operation. Payload changes cannot replace the original outcome. */
export interface WorkerShimOperationKey {
  readonly operationId: string;
  readonly workerId: string;
  readonly payloadDigest: string;
}

/** Exact attempt target, shared by input, steer and desired interrupt. */
export interface WorkerShimTurn {
  readonly workerId: string;
  readonly attemptId: string;
  readonly turnId: string;
}

/** Original one-shot work against the addressed Turn. */
export interface WorkerShimKeyedWork extends WorkerShimOperationKey, WorkerShimTurn {
  readonly inputRef: string;
}

/** Initial Turn input with the admitted route grant. */
export interface WorkerShimTurnInput extends WorkerShimKeyedWork {
  /** Opaque correlation to the already admitted route grant. */
  readonly routeGrant: string;
}

/** Desired interruption carrying the original request for settlement. */
export interface WorkerShimInterrupt extends WorkerShimTurn {
  readonly requestId: string;
  /** The governed collection cutoff, when this is a system stop. */
  readonly cause?: 'observation_limit_reached';
}

/** Native intake result. Acceptance alone conveys no processing or absence proof. */
export type WorkerShimDisposition = 'accepted' | 'refused' | 'unknown';

/** Original input or steer evidence carried until Core acknowledges it. */
export interface WorkerShimReceipt {
  readonly kind: 'input' | 'steer';
  readonly key: WorkerShimOperationKey;
  readonly disposition: WorkerShimDisposition;
}

/** Original settlement for an admitted desired interruption. */
export interface WorkerShimInterruptReceipt extends WorkerShimInterrupt {
  readonly disposition: 'cancelled' | 'refused' | 'unknown';
}

/** Local Worker observation. Direct-child exit is independent of whole-tree proof. */
export interface WorkerShimObservation {
  readonly workerId: string;
  readonly state: 'running' | 'stopping' | 'exited';
  readonly stop: WorkerStopDeclaration;
  readonly absence?: Extract<WorkerShimAbsence, { state: 'absent' }>;
}

/** Scoped absence after ingress closure and the join of accepted work, or a held claim. */
export type WorkerShimAbsence =
  | { readonly state: 'held' }
  | { readonly state: 'absent'; readonly workerId: string; readonly proofKind: string };

/** Complete upward inventory for the current authenticated shim session. */
export interface WorkerShimInventory {
  readonly session: WorkerShimSession;
  readonly workers: readonly WorkerShimObservation[];
  readonly receipts: readonly WorkerShimReceipt[];
  readonly interrupts: readonly WorkerShimInterruptReceipt[];
}

/** Complete downward desired set, with a revision local to the current session. */
export interface WorkerShimDesiredSet {
  readonly session: WorkerShimSession;
  readonly revision: number;
  readonly workers: readonly WorkerShimDesiredWorker[];
  readonly inputs: readonly WorkerShimTurnInput[];
  readonly steers: readonly WorkerShimKeyedWork[];
  readonly interrupts: readonly WorkerShimInterrupt[];
  readonly acknowledgedOperations: readonly WorkerShimOperationKey[];
}

/** Worker Shim boundary for environments with incarnation-scoped supervision. */
export interface WorkerShimPort {
  /** Realizes one authorized Worker ID at most once. */
  start(worker: WorkerShimStart): Promise<WorkerShimDisposition>;

  /** Applies durable desired stop to the exact Worker. Acknowledgement is not absence. */
  stop(workerId: string): Promise<'stopping' | 'exited' | 'unknown'>;

  /** Observes qualified absence within the original stop budget. Expiry supplies no proof. */
  waitUntilAbsent(workerId: string, deadline: LifecycleDeadline): Promise<WorkerShimAbsence>;

  /** Applies original Turn input at most once and preserves the outcome for the poll. */
  keyedTurnInput(input: WorkerShimTurnInput): Promise<WorkerShimDisposition>;

  /** Applies original steer to the active attempt and preserves uncertain delivery. */
  keyedSteer(input: WorkerShimKeyedWork): Promise<WorkerShimDisposition>;

  /** Publishes full inventory and applies only the current session's newer desired set. */
  poll(
    session: WorkerShimSession,
    exchange: (inventory: WorkerShimInventory) => Promise<WorkerShimDesiredSet>
  ): Promise<'applied' | 'stale'>;
}

/** Closed refusal codes returned by P19 `GovernedWorkerShimPort`. */
export type WorkerShimRefusalCode =
  | 'obsolete_desired_set'
  | 'whole_host_release_forbidden'
  | 'worker_start_refused'
  | 'work_intake_refused';

/**
 * Outcome-typed P19 Worker Shim port wrapping `WorkerShimPort` with `PortOutcome` semantics,
 * refusing obsolete desired sets and refusing whole-host/Sandbox release claims from inside an incarnation.
 */
export interface GovernedWorkerShimPort {
  startWorker(
    worker: WorkerShimStart
  ): Promise<PortOutcome<{ readonly workerId: string }, WorkerShimRefusalCode>>;

  stopWorker(input: {
    readonly workerId: string;
    readonly claimWholeHostRelease?: boolean;
  }): Promise<PortOutcome<{ readonly state: 'stopping' | 'exited' }, WorkerShimRefusalCode>>;

  waitWorkerAbsent(input: {
    readonly workerId: string;
    readonly deadline: LifecycleDeadline;
    readonly claimWholeHostRelease?: boolean;
  }): Promise<PortOutcome<WorkerShimAbsence, WorkerShimRefusalCode>>;

  submitTurnInput(
    input: WorkerShimTurnInput
  ): Promise<PortOutcome<{ readonly operationId: string }, WorkerShimRefusalCode>>;

  submitSteer(
    input: WorkerShimKeyedWork
  ): Promise<PortOutcome<{ readonly operationId: string }, WorkerShimRefusalCode>>;

  reconcileInventory(input: {
    readonly session: WorkerShimSession;
    readonly exchange: (inventory: WorkerShimInventory) => Promise<WorkerShimDesiredSet>;
  }): Promise<PortOutcome<{ readonly applied: true }, WorkerShimRefusalCode>>;
}

function makeShimRefusal(
  code: WorkerShimRefusalCode,
  message: string,
  requestId?: string
): PortRefusal<WorkerShimRefusalCode> {
  return {
    code,
    message,
    owner: 'worker-shim',
    ...(requestId !== undefined ? { requestId } : {}),
  };
}

function makeShimReadBackKey(
  operation: string,
  requestId: string,
  correlationId?: string
): PortReadBackKey {
  return {
    owner: 'worker-shim',
    scope: { kind: 'server' },
    operation,
    requestId,
    ...(correlationId !== undefined ? { correlationId } : {}),
  };
}

/** Binds P19 `WorkerShimPort` (`WorkerShim`) to `GovernedWorkerShimPort`. */
export function bindWorkerShimPort(shim: WorkerShimPort): GovernedWorkerShimPort {
  return {
    async startWorker(worker) {
      const disposition = await shim.start(worker);
      if (disposition === 'refused') {
        return {
          status: 'refused-before-post',
          refusal: makeShimRefusal(
            'worker_start_refused',
            `WorkerShim refused start for worker ${worker.workerId}.`,
            worker.workerId
          ),
        };
      }
      if (disposition === 'unknown') {
        return {
          status: 'unknown-after-post',
          readBackKey: makeShimReadBackKey(
            'worker-shim.startWorker',
            worker.workerId,
            worker.agentSessionId
          ),
          reason: 'Worker start intake disposition is unknown; inspect upward inventory.',
        };
      }
      return { status: 'committed', value: { workerId: worker.workerId } };
    },

    async stopWorker({ workerId, claimWholeHostRelease }) {
      if (claimWholeHostRelease === true) {
        return {
          status: 'refused-before-post',
          refusal: makeShimRefusal(
            'whole_host_release_forbidden',
            'WorkerShim supervises members of one incarnation and never proves whole-host or Sandbox release.',
            workerId
          ),
        };
      }
      const state = await shim.stop(workerId);
      if (state === 'unknown') {
        return {
          status: 'unknown-after-post',
          readBackKey: makeShimReadBackKey('worker-shim.stopWorker', workerId, workerId),
          reason: 'Worker stop target was unobserved; inspect upward inventory.',
        };
      }
      return { status: 'committed', value: { state } };
    },

    async waitWorkerAbsent({ workerId, deadline, claimWholeHostRelease }) {
      if (claimWholeHostRelease === true) {
        return {
          status: 'refused-before-post',
          refusal: makeShimRefusal(
            'whole_host_release_forbidden',
            'Local Worker absence never authorizes whole-host or Sandbox release.',
            workerId
          ),
        };
      }
      const absence = await shim.waitUntilAbsent(workerId, deadline);
      return { status: 'committed', value: absence };
    },

    async submitTurnInput(input) {
      const disposition = await shim.keyedTurnInput(input);
      if (disposition === 'refused') {
        return {
          status: 'refused-before-post',
          refusal: makeShimRefusal(
            'work_intake_refused',
            `WorkerShim refused Turn input ${input.operationId}.`,
            input.operationId
          ),
        };
      }
      if (disposition === 'unknown') {
        return {
          status: 'unknown-after-post',
          readBackKey: makeShimReadBackKey(
            'worker-shim.submitTurnInput',
            input.operationId,
            input.turnId
          ),
          reason: 'Turn input intake acknowledgement was lost; inspect poll receipts.',
        };
      }
      return { status: 'committed', value: { operationId: input.operationId } };
    },

    async submitSteer(input) {
      const disposition = await shim.keyedSteer(input);
      if (disposition === 'refused') {
        return {
          status: 'refused-before-post',
          refusal: makeShimRefusal(
            'work_intake_refused',
            `WorkerShim refused steer ${input.operationId}.`,
            input.operationId
          ),
        };
      }
      if (disposition === 'unknown') {
        return {
          status: 'unknown-after-post',
          readBackKey: makeShimReadBackKey(
            'worker-shim.submitSteer',
            input.operationId,
            input.turnId
          ),
          reason: 'Steer intake acknowledgement was lost; inspect poll receipts.',
        };
      }
      return { status: 'committed', value: { operationId: input.operationId } };
    },

    async reconcileInventory({ session, exchange }) {
      const outcome = await shim.poll(session, exchange);
      if (outcome === 'stale') {
        return {
          status: 'refused-before-post',
          refusal: makeShimRefusal(
            'obsolete_desired_set',
            `Desired set for incarnation ${session.sandboxIncarnationId} generation ${session.connectionGeneration} is stale.`
          ),
        };
      }
      return { status: 'committed', value: { applied: true } };
    },
  };
}
