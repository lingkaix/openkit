import type {
  AppUpdatePreflightResponse,
  BootReadinessSnapshot,
  OperationalReadiness,
} from '@openkit/app-api-schemas';
import type { OpenKitNanoHostConfig } from '@openkit/config-schema';
import type { AppUpdateHostTransport } from '../app-update/host-transport.js';
import type { CoreMode } from '../config/mode.js';
import { OperationError } from '../operation-error.js';
import {
  type NanoHostRuntimeTargetReadResult,
  readConfiguredNanoHostRuntimeTargetStatusAsync,
} from '../runtime/nanohost-runtime-target-status.js';
import type { StorageCaller } from '../storage/storage-caller.js';

/** Live ports needed to project independent operational readiness dimensions off Main. */
export interface OperationalReadinessPorts {
  readonly mode: CoreMode;
  readonly nanoHostConfig?: Pick<OpenKitNanoHostConfig, 'identityId' | 'deploymentId'> | undefined;
  readonly readNanoHostTargetAsync?:
    | ((targetId: string, signal?: AbortSignal) => Promise<NanoHostRuntimeTargetReadResult>)
    | undefined;
  readonly appUpdateTransport?: AppUpdateHostTransport | null | undefined;
  readonly observeAppUpdatePreflight?:
    | ((options: {
        readonly caller?: StorageCaller | undefined;
        readonly now?: (() => number) | undefined;
        readonly signal?: AbortSignal | undefined;
      }) => Promise<AppUpdatePreflightResponse>)
    | undefined;
}

/** Projects independent readiness dimensions without claiming helper eligibility or a live host probe. */
export async function observeOperationalReadiness(
  ports: OperationalReadinessPorts,
  boot: BootReadinessSnapshot,
  options: {
    readonly caller?: StorageCaller | undefined;
    readonly now?: (() => number) | undefined;
    readonly signal?: AbortSignal | undefined;
  } = {}
): Promise<OperationalReadiness> {
  const now = options.now ?? Date.now;
  let observation: OperationalReadiness['maintenanceSafety']['observation'] = null;
  if (ports.observeAppUpdatePreflight) {
    try {
      observation = await ports.observeAppUpdatePreflight({
        caller: options.caller,
        now,
        signal: options.signal,
      });
    } catch (error) {
      if (!(error instanceof OperationError) || error.code !== 'app_update_unavailable') {
        throw error;
      }
    }
  }

  let executionHost: OperationalReadiness['executionHost'] = {
    state: ports.nanoHostConfig ? 'unknown' : 'unconfigured',
    observedAt: null,
    observationAgeMs: null,
    liveProbe: false,
    freshEmpty: null,
  };
  const config = ports.nanoHostConfig;
  if (config) {
    try {
      options.signal?.throwIfAborted();
      // Readiness reads independent snapshots and never waits behind a publication barrier.
      const read = ports.readNanoHostTargetAsync;
      const result = await readConfiguredNanoHostRuntimeTargetStatusAsync({
        mode: ports.mode,
        nanoHostConfig: config,
        ...(read ? { readSnapshot: (targetId: string) => read(targetId, options.signal) } : {}),
      });
      if (result.ok) {
        const age = now() - Date.parse(result.status.observedAt);
        const knownAge = Number.isFinite(age) && age >= 0;
        executionHost = {
          state: knownAge ? (result.status.ready ? 'ready' : 'not-ready') : 'unknown',
          observedAt: result.status.observedAt,
          observationAgeMs: knownAge ? Math.trunc(age) : null,
          liveProbe: false,
          freshEmpty: knownAge ? result.status.freshEmpty : null,
        };
      }
    } catch (error) {
      if (
        !(error instanceof OperationError) ||
        error.code !== 'nanohost_transport_storage_unavailable'
      ) {
        throw error;
      }
    }
  }

  const transport = ports.appUpdateTransport;
  return {
    serviceAvailability: 'available',
    productWork: boot.acceptingProductWork ? 'ready' : 'blocked',
    update: {
      state: transport && transport.configured !== false ? 'configured' : 'unconfigured',
      qualification: 'prepare-required',
    },
    maintenanceSafety: { state: observation?.state ?? 'unknown', observation },
    executionHost,
  };
}
