import type { BootReadinessSnapshot, OperationalReadiness } from '@openkit/app-api-schemas';
import { observeAppUpdatePreflight } from '../app-update/preflight.js';
import type { OperationInvocationDependencies } from '../operation-composition.js';
import { OperationError } from '../operation-error.js';

import { readConfiguredNanoHostRuntimeTargetStatusAsync } from '../runtime/nanohost-runtime-target-records.js';

/** Projects independent readiness dimensions without claiming helper eligibility or a live host probe. */
export async function observeOperationalReadiness(
  dependencies: Pick<
    OperationInvocationDependencies,
    | 'coreDb'
    | 'store'
    | 'inflightCommands'
    | 'nanoHostConfig'
    | 'mode'
    | 'appUpdateServices'
    | 'readNanoHostTargetAsync'
  >,
  boot: BootReadinessSnapshot,
  now: () => number = Date.now,
  signal?: AbortSignal
): Promise<OperationalReadiness> {
  let observation: OperationalReadiness['maintenanceSafety']['observation'] = null;
  try {
    observation = await observeAppUpdatePreflight(dependencies, now);
  } catch (error) {
    if (!(error instanceof OperationError) || error.code !== 'app_update_unavailable') throw error;
  }
  let executionHost: OperationalReadiness['executionHost'] = {
    state: dependencies.nanoHostConfig ? 'unknown' : 'unconfigured',
    observedAt: null,
    observationAgeMs: null,
    liveProbe: false,
    freshEmpty: null,
  };
  const config = dependencies.nanoHostConfig;
  if (config) {
    try {
      signal?.throwIfAborted();
      // W6: Readiness reads use independent snapshots and never wait behind an ACK barrier.
      const read = dependencies.readNanoHostTargetAsync;
      const result = await readConfiguredNanoHostRuntimeTargetStatusAsync({
        mode: dependencies.mode ?? 'local',
        nanoHostConfig: config,
        ...(read ? { readSnapshot: (targetId: string) => read(targetId, signal) } : {}),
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
      )
        throw error;
    }
  }
  const transport = dependencies.appUpdateServices?.transport;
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
