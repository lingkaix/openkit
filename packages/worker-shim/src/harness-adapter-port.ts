import type { PortOutcome, PortReadBackKey, PortRefusal, PortResult } from '@openkit/protocol';
import type {
  WorkerNativeEvidence,
  WorkerNativeHandle,
  WorkerResidentAdapter,
  WorkerResidentOpenInput,
  WorkerResidentSession,
  WorkerResidentSteerInput,
  WorkerResidentSteerResult,
  WorkerResidentTurn,
  WorkerResidentTurnInput,
  WorkerStopDeclaration,
} from './adapter-registry.js';
import type { LifecycleDeadline } from './lifecycle-deadline.js';

/** Closed refusal codes returned by P18 `HarnessAdapterPort`. */
export type HarnessAdapterRefusalCode =
  | 'adapter_unregistered'
  | 'unknown_intake_replay_forbidden'
  | 'host_release_claim_forbidden'
  | 'session_open_refused'
  | 'turn_intake_refused'
  | 'steer_unsupported'
  | 'steer_refused'
  | 'interrupt_unproved'
  | 'session_close_failed';

/** Registered resident adapter descriptor carrying its qualified stop declaration. */
export type RegisteredWorkerResidentAdapter = WorkerResidentAdapter & {
  readonly stop: WorkerStopDeclaration;
};

/** Safe child-process and handle observation returned by `HarnessAdapterPort.inspectSession`. */
export interface HarnessSessionInspection {
  readonly childState: ReturnType<WorkerResidentSession['childState']>;
  readonly handle: WorkerNativeHandle;
  readonly nativeEvidence?: WorkerNativeEvidence;
}

/**
 * P18 Harness adapter public port (`packages/worker-shim/src/adapter-registry.ts`).
 * Wraps vendor-neutral resident adapter intake, safe output, steer, interrupt, and child exit
 * observations while refusing unknown-intake replay and whole-host/Sandbox release claims.
 */
export interface HarnessAdapterPort {
  resolveAdapter(input: {
    readonly adapterId: string;
  }): PortResult<RegisteredWorkerResidentAdapter, HarnessAdapterRefusalCode>;

  openResidentSession(input: {
    readonly adapterId: string;
    readonly openInput: WorkerResidentOpenInput;
    readonly requestId?: string;
  }): Promise<PortOutcome<WorkerResidentSession, HarnessAdapterRefusalCode>>;

  startTurn(input: {
    readonly session: WorkerResidentSession;
    readonly agentSessionId: string;
    readonly turnInput: WorkerResidentTurnInput;
    readonly priorIntakeState?: 'none' | 'refused' | 'unknown';
  }): Promise<PortOutcome<WorkerResidentTurn, HarnessAdapterRefusalCode>>;

  steerTurn(input: {
    readonly turn: WorkerResidentTurn;
    readonly turnId: string;
    readonly steerInput: WorkerResidentSteerInput;
    readonly priorIntakeState?: 'none' | 'refused' | 'unknown';
    readonly deadline?: LifecycleDeadline;
  }): Promise<PortOutcome<WorkerResidentSteerResult, HarnessAdapterRefusalCode>>;

  interruptTurn(input: {
    readonly turn: WorkerResidentTurn;
    readonly turnId: string;
    readonly requestId: string;
    readonly claimHostRelease?: boolean;
    readonly deadline?: LifecycleDeadline;
  }): Promise<PortOutcome<{ readonly interrupted: true }, HarnessAdapterRefusalCode>>;

  inspectSession(input: {
    readonly session: WorkerResidentSession;
    readonly agentSessionId: string;
    readonly claimHostRelease?: boolean;
  }): Promise<PortOutcome<HarnessSessionInspection, HarnessAdapterRefusalCode>>;

  closeSession(input: {
    readonly session: WorkerResidentSession;
    readonly agentSessionId: string;
    readonly claimHostRelease?: boolean;
  }): Promise<PortOutcome<{ readonly closed: true }, HarnessAdapterRefusalCode>>;
}

function makeAdapterRefusal(
  code: HarnessAdapterRefusalCode,
  message: string,
  requestId?: string
): PortRefusal<HarnessAdapterRefusalCode> {
  return {
    code,
    message,
    owner: 'harness-adapter',
    ...(requestId !== undefined ? { requestId } : {}),
  };
}

function makeAdapterReadBackKey(
  operation: string,
  requestId: string,
  correlationId?: string
): PortReadBackKey {
  return {
    owner: 'harness-adapter',
    scope: { kind: 'server' },
    operation,
    requestId,
    ...(correlationId !== undefined ? { correlationId } : {}),
  };
}

/** Binds P18 `HarnessAdapterPort` to a `WorkerResidentAdapter` registry. */
export function bindHarnessAdapterPort(
  adapters: Readonly<Record<string, RegisteredWorkerResidentAdapter>>
): HarnessAdapterPort {
  return {
    resolveAdapter({ adapterId }) {
      if (!Object.hasOwn(adapters, adapterId)) {
        return {
          ok: false,
          refusal: makeAdapterRefusal(
            'adapter_unregistered',
            `Worker resident adapter ${adapterId} is not registered.`
          ),
        };
      }
      const adapter = adapters[adapterId];
      if (!adapter) {
        return {
          ok: false,
          refusal: makeAdapterRefusal(
            'adapter_unregistered',
            `Worker resident adapter ${adapterId} is not registered.`
          ),
        };
      }
      return { ok: true, value: adapter };
    },

    async openResidentSession({ adapterId, openInput, requestId }) {
      const adapter = Object.hasOwn(adapters, adapterId) ? adapters[adapterId] : undefined;
      if (!adapter) {
        return {
          status: 'refused-before-post',
          refusal: makeAdapterRefusal(
            'adapter_unregistered',
            `Worker resident adapter ${adapterId} is not registered.`,
            requestId
          ),
        };
      }
      try {
        const session = await adapter.openSession(openInput);
        return { status: 'committed', value: session };
      } catch (error) {
        return {
          status: 'refused-before-post',
          refusal: makeAdapterRefusal(
            'session_open_refused',
            error instanceof Error ? error.message : 'Resident session open failed.',
            requestId
          ),
        };
      }
    },

    async startTurn({ session, agentSessionId, turnInput, priorIntakeState }) {
      if (priorIntakeState === 'unknown') {
        return {
          status: 'refused-before-post',
          refusal: makeAdapterRefusal(
            'unknown_intake_replay_forbidden',
            'Cannot replay Turn intake after an unknown native intake acknowledgement.',
            turnInput.turnId
          ),
        };
      }
      try {
        const turn = await session.startTurn(turnInput);
        return { status: 'committed', value: turn };
      } catch (error) {
        return {
          status: 'refused-before-post',
          refusal: makeAdapterRefusal(
            'turn_intake_refused',
            error instanceof Error
              ? error.message
              : `Native runtime refused Turn ${turnInput.turnId} on ${agentSessionId}.`,
            turnInput.turnId
          ),
        };
      }
    },

    async steerTurn({ turn, turnId, steerInput, priorIntakeState, deadline }) {
      if (priorIntakeState === 'unknown') {
        return {
          status: 'refused-before-post',
          refusal: makeAdapterRefusal(
            'unknown_intake_replay_forbidden',
            'Cannot replay steer input after an unknown native intake acknowledgement.',
            steerInput.inputItemId
          ),
        };
      }
      if (!turn.steer) {
        return {
          status: 'refused-before-post',
          refusal: makeAdapterRefusal(
            'steer_unsupported',
            'Bound resident adapter does not support live Turn steering.',
            steerInput.inputItemId
          ),
        };
      }
      const result = await turn.steer(steerInput, deadline);
      if (result.disposition === 'unknown') {
        return {
          status: 'unknown-after-post',
          readBackKey: makeAdapterReadBackKey(
            'harness-adapter.steerTurn',
            steerInput.inputItemId,
            turnId
          ),
          reason: 'Native steer intake acknowledgement was lost.',
        };
      }
      if (result.disposition === 'refused') {
        return {
          status: 'refused-before-post',
          refusal: makeAdapterRefusal(
            'steer_refused',
            `Native steer refused (${result.reasonCode}).`,
            steerInput.inputItemId
          ),
        };
      }
      return { status: 'committed', value: result };
    },

    async interruptTurn({ turn, turnId, requestId, claimHostRelease, deadline }) {
      if (claimHostRelease === true) {
        return {
          status: 'refused-before-post',
          refusal: makeAdapterRefusal(
            'host_release_claim_forbidden',
            'Harness adapters stop addressed native work only and never prove Sandbox or host release.',
            requestId
          ),
        };
      }
      try {
        await turn.interrupt(deadline);
        return { status: 'committed', value: { interrupted: true } };
      } catch (error) {
        return {
          status: 'unknown-after-post',
          readBackKey: makeAdapterReadBackKey('harness-adapter.interruptTurn', requestId, turnId),
          reason:
            error instanceof Error
              ? error.message
              : 'Native interruption did not prove addressed Turn settlement.',
        };
      }
    },

    async inspectSession({ session, agentSessionId, claimHostRelease }) {
      if (claimHostRelease === true) {
        return {
          status: 'refused-before-post',
          refusal: makeAdapterRefusal(
            'host_release_claim_forbidden',
            'Child exit or handle inspection never proves whole-Sandbox or host release.',
            agentSessionId
          ),
        };
      }
      const handle = await session.nativeHandle();
      const nativeEvidence = session.nativeEvidence?.();
      return {
        status: 'committed',
        value: {
          childState: session.childState(),
          handle,
          ...(nativeEvidence !== undefined ? { nativeEvidence } : {}),
        },
      };
    },

    async closeSession({ session, agentSessionId, claimHostRelease }) {
      if (claimHostRelease === true) {
        return {
          status: 'refused-before-post',
          refusal: makeAdapterRefusal(
            'host_release_claim_forbidden',
            'Closing a resident adapter session never claims whole-host or Sandbox release.',
            agentSessionId
          ),
        };
      }
      try {
        await session.close();
        return { status: 'committed', value: { closed: true } };
      } catch (error) {
        return {
          status: 'unknown-after-post',
          readBackKey: makeAdapterReadBackKey(
            'harness-adapter.closeSession',
            agentSessionId,
            agentSessionId
          ),
          reason:
            error instanceof Error ? error.message : 'Resident session close outcome unknown.',
        };
      }
    },
  };
}
