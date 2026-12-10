import type { NanoHostRuntimeTargetStatusResponse } from '@openkit/app-api-schemas';
import type { OpenKitNanoHostConfig } from '@openkit/config-schema';
import type { PortOutcome, PortReadBackKey, PortRefusal, PortResult } from '@openkit/protocol';
import type { CoreMode } from '../config/mode.js';
import type {
  AllocateNanoHostRuntimeTargetConnectionGenerationInput,
  NanoHostRuntimeTargetRecord,
  RecordNanoHostRuntimeTargetConnectionCloseInput,
  UpsertNanoHostRuntimeTargetInput,
} from '../runtime/nanohost-runtime-target.js';

/** Closed refusal codes returned by P07 `HostsPort`. */
export type HostsRefusalCode =
  | 'stored_flag_cannot_admit_work'
  | 'heartbeat_accumulation_forbidden'
  | 'stale_epoch_or_generation'
  | 'invalid_physical_epoch'
  | 'server_mode_required'
  | 'config_unavailable'
  | 'target_not_found'
  | 'cleanup_fence_pending'
  | 'physical_authority_unavailable'
  | 'storage_unavailable';

/** Host eligibility observation result distinguishing fresh live-session proof from stored status. */
export interface HostEligibilityObservation {
  readonly status: NanoHostRuntimeTargetStatusResponse;
  readonly targetRecord: NanoHostRuntimeTargetRecord | null;
  readonly workAdmissionEligible: boolean;
}

/**
 * P07 Hosts public port (`apps/nanocore/src/hosts/index.ts`).
 * Owns compute-host connection generation allocation, Runtime Epoch readiness, connection close
 * fencing, restart fencing, and fresh-session work eligibility (never admitting work from a stored
 * connected flag or persisting recurring heartbeat rows in Core DB).
 */
export interface HostsPort {
  allocateConnectionGeneration(
    input: AllocateNanoHostRuntimeTargetConnectionGenerationInput & { readonly requestId?: string }
  ): Promise<PortOutcome<NanoHostRuntimeTargetRecord, HostsRefusalCode>>;

  recordEpochReadiness(
    input: UpsertNanoHostRuntimeTargetInput & {
      readonly requestId?: string;
      readonly persistHeartbeatHistory?: boolean;
    }
  ): Promise<PortOutcome<NanoHostRuntimeTargetRecord, HostsRefusalCode>>;

  recordConnectionClose(
    input: RecordNanoHostRuntimeTargetConnectionCloseInput & { readonly requestId?: string }
  ): Promise<PortOutcome<NanoHostRuntimeTargetRecord, HostsRefusalCode>>;

  fenceAfterRestart(input: {
    readonly observedAt: string;
    readonly requestId?: string;
  }): Promise<PortOutcome<NanoHostRuntimeTargetRecord | null, HostsRefusalCode>>;

  observeEligibility(input: {
    readonly mode: CoreMode;
    readonly nanoHostConfig?: Pick<OpenKitNanoHostConfig, 'identityId' | 'deploymentId'>;
    readonly targetId?: string;
    readonly forWorkAdmission?: boolean;
    readonly liveAuthenticatedGeneration?: number | null;
  }): PortResult<HostEligibilityObservation, HostsRefusalCode>;

  validatePhysicalEpoch(input: {
    readonly physicalEpoch: string;
    readonly allowPreWitness?: boolean;
  }): PortResult<string, HostsRefusalCode>;
}

/** Handle-free narrow dependencies used to bind P07 `HostsPort`. */
export interface HostsPortDependencies {
  allocateGeneration(
    input: AllocateNanoHostRuntimeTargetConnectionGenerationInput
  ): Promise<NanoHostRuntimeTargetRecord>;
  upsertReadiness(input: UpsertNanoHostRuntimeTargetInput): Promise<NanoHostRuntimeTargetRecord>;
  recordClose(
    input: RecordNanoHostRuntimeTargetConnectionCloseInput
  ): Promise<NanoHostRuntimeTargetRecord>;
  fenceRestart(observedAt: string): Promise<NanoHostRuntimeTargetRecord | null>;
  readStatus(input: {
    readonly mode: CoreMode;
    readonly nanoHostConfig?: Pick<OpenKitNanoHostConfig, 'identityId' | 'deploymentId'>;
  }):
    | { readonly ok: true; readonly status: NanoHostRuntimeTargetStatusResponse }
    | { readonly ok: false; readonly code: string; readonly message: string };
  readTarget(targetId: string): NanoHostRuntimeTargetRecord | null;
  requireEpoch(physicalEpoch: string, allowPreWitness: boolean): string;
  classifyFailure(error: unknown): {
    readonly status: 'refused-before-post' | 'unknown-after-post';
    readonly code: HostsRefusalCode;
    readonly message: string;
  };
}

function makeHostsRefusal(
  code: HostsRefusalCode,
  message: string,
  requestId?: string
): PortRefusal<HostsRefusalCode> {
  return {
    code,
    message,
    owner: 'hosts',
    ...(requestId !== undefined ? { requestId } : {}),
  };
}

function makeHostsReadBackKey(
  operation: string,
  requestId: string,
  targetId?: string
): PortReadBackKey {
  return {
    owner: 'hosts',
    scope: { kind: 'server' },
    operation,
    requestId,
    ...(targetId !== undefined ? { correlationId: targetId } : {}),
  };
}

/** Binds P07 `HostsPort` to NanoCore's runtime-target observation and connection-close owners. */
export function bindHostsPort(dependencies: HostsPortDependencies): HostsPort {
  const settle = async <T>(
    operation: string,
    requestId: string,
    run: () => Promise<T>,
    targetId?: string
  ): Promise<PortOutcome<T, HostsRefusalCode>> => {
    try {
      const value = await run();
      return { status: 'committed', value };
    } catch (error) {
      const classified = dependencies.classifyFailure(error);
      if (classified.status === 'unknown-after-post') {
        return {
          status: 'unknown-after-post',
          readBackKey: makeHostsReadBackKey(operation, requestId, targetId),
          reason: classified.message,
        };
      }
      return {
        status: 'refused-before-post',
        refusal: makeHostsRefusal(classified.code, classified.message, requestId),
      };
    }
  };

  return {
    allocateConnectionGeneration({ requestId, ...input }) {
      return settle(
        'hosts.allocateConnectionGeneration',
        requestId ?? `${input.targetId}:alloc:${input.observedAt}`,
        () => dependencies.allocateGeneration(input),
        input.targetId
      );
    },

    async recordEpochReadiness({ requestId, persistHeartbeatHistory, ...input }) {
      if (persistHeartbeatHistory === true) {
        return {
          status: 'refused-before-post',
          refusal: makeHostsRefusal(
            'heartbeat_accumulation_forbidden',
            'HostsPort stores only current epoch/generation readiness and never accumulates heartbeat rows in Core DB.',
            requestId
          ),
        };
      }
      return settle(
        'hosts.recordEpochReadiness',
        requestId ?? `${input.targetId}:ready:${input.connectionGeneration}`,
        () => dependencies.upsertReadiness(input),
        input.targetId
      );
    },

    recordConnectionClose({ requestId, ...input }) {
      return settle(
        'hosts.recordConnectionClose',
        requestId ?? `${input.targetId}:close:${input.closedGeneration}`,
        () => dependencies.recordClose(input),
        input.targetId
      );
    },

    fenceAfterRestart({ observedAt, requestId }) {
      return settle('hosts.fenceAfterRestart', requestId ?? `restart:${observedAt}`, () =>
        dependencies.fenceRestart(observedAt)
      );
    },

    observeEligibility(input) {
      const observed = dependencies.readStatus({
        mode: input.mode,
        ...(input.nanoHostConfig !== undefined ? { nanoHostConfig: input.nanoHostConfig } : {}),
      });
      if (!observed.ok) {
        const code: HostsRefusalCode =
          observed.code === 'nanohost_transport_admin_server_mode_required'
            ? 'server_mode_required'
            : observed.code === 'nanohost_transport_config_unavailable'
              ? 'config_unavailable'
              : observed.code === 'nanohost_runtime_target_not_found'
                ? 'target_not_found'
                : 'storage_unavailable';
        return {
          ok: false,
          refusal: makeHostsRefusal(code, observed.message),
        };
      }
      const targetRecord = input.targetId ? dependencies.readTarget(input.targetId) : null;
      const liveMatches =
        input.liveAuthenticatedGeneration !== undefined &&
        input.liveAuthenticatedGeneration !== null &&
        (targetRecord === null ||
          targetRecord.connectionGeneration === input.liveAuthenticatedGeneration);
      const workAdmissionEligible = Boolean(
        liveMatches &&
          (targetRecord
            ? targetRecord.ready &&
              targetRecord.predecessorFenced &&
              targetRecord.physicalEpoch !== null
            : true)
      );
      if (input.forWorkAdmission === true && !workAdmissionEligible) {
        return {
          ok: false,
          refusal: makeHostsRefusal(
            'stored_flag_cannot_admit_work',
            'A stored connected/ready flag cannot admit work without a live authenticated session matching the current connection generation.'
          ),
        };
      }
      return {
        ok: true,
        value: {
          status: observed.status,
          targetRecord,
          workAdmissionEligible,
        },
      };
    },

    validatePhysicalEpoch({ physicalEpoch, allowPreWitness = false }) {
      try {
        return { ok: true, value: dependencies.requireEpoch(physicalEpoch, allowPreWitness) };
      } catch (error) {
        const classified = dependencies.classifyFailure(error);
        return {
          ok: false,
          refusal: makeHostsRefusal('invalid_physical_epoch', classified.message),
        };
      }
    },
  };
}
