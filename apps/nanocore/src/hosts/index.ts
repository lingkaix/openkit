import {
  allocateNanoHostRuntimeTargetConnectionGeneration,
  fenceNanoHostRuntimeTargetAfterRestart,
  getNanoHostRuntimeTarget,
  NanoHostCleanupFencePendingError,
  NanoHostPhysicalAuthorityUnavailableError,
  readConfiguredNanoHostRuntimeTargetStatus,
  recordNanoHostRuntimeTargetConnectionClose,
  requireNanoHostPhysicalEpoch,
  requireStoredNanoHostPhysicalEpoch,
  upsertNanoHostRuntimeTarget,
} from '../runtime/nanohost-runtime-target.js';
import type { NanoHostCoreReads } from '../storage/control-kernel-port.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-client.js';
import type { CoreDb } from '../storage/db.js';
import { bindHostsPort, type HostsPort, type HostsRefusalCode } from './hosts-port.js';

export * from './hosts-port.js';

/** Composition wiring inputs for NanoCore's production P07 `HostsPort`. */
export interface ProductionHostsPortOptions {
  readonly coreDb: CoreDb;
  readonly readNanoHostTarget?: NanoHostCoreReads['readTarget'];
}

function classifyHostsError(error: unknown): {
  readonly status: 'refused-before-post' | 'unknown-after-post';
  readonly code: HostsRefusalCode;
  readonly message: string;
} {
  if (error instanceof ControlStoreWorkerError) {
    return {
      status: error.commit === 'unknown' ? 'unknown-after-post' : 'refused-before-post',
      code: 'storage_unavailable',
      message: error.message,
    };
  }
  if (error instanceof NanoHostCleanupFencePendingError) {
    return {
      status: 'refused-before-post',
      code: 'cleanup_fence_pending',
      message: error.message,
    };
  }
  if (error instanceof NanoHostPhysicalAuthorityUnavailableError) {
    return {
      status: 'refused-before-post',
      code: 'physical_authority_unavailable',
      message: error.message,
    };
  }
  const message = error instanceof Error ? error.message : 'Host target operation failed.';
  if (message.includes('physical Epoch witness is invalid')) {
    return { status: 'refused-before-post', code: 'invalid_physical_epoch', message };
  }
  if (message.includes('not configured') || message.includes('not found')) {
    return { status: 'refused-before-post', code: 'target_not_found', message };
  }
  return { status: 'refused-before-post', code: 'stale_epoch_or_generation', message };
}

/** Creates the production P07 `HostsPort` bound to runtime-target observation and connection-close owners. */
export function createProductionHostsPort(options: ProductionHostsPortOptions): HostsPort {
  return bindHostsPort({
    allocateGeneration: (input) =>
      allocateNanoHostRuntimeTargetConnectionGeneration(options.coreDb, input),
    upsertReadiness: (input) => upsertNanoHostRuntimeTarget(options.coreDb, input),
    recordClose: (input) => recordNanoHostRuntimeTargetConnectionClose(options.coreDb, input),
    fenceRestart: (observedAt) =>
      fenceNanoHostRuntimeTargetAfterRestart(options.coreDb, observedAt),
    readStatus: (input) =>
      readConfiguredNanoHostRuntimeTargetStatus({
        coreDb: options.coreDb,
        mode: input.mode,
        ...(input.nanoHostConfig !== undefined ? { nanoHostConfig: input.nanoHostConfig } : {}),
        ...(options.readNanoHostTarget !== undefined
          ? { readNanoHostTarget: options.readNanoHostTarget }
          : {}),
      }),
    readTarget: (targetId) => getNanoHostRuntimeTarget(options.coreDb, targetId),
    requireEpoch: (physicalEpoch, allowPreWitness) =>
      allowPreWitness
        ? requireStoredNanoHostPhysicalEpoch(physicalEpoch)
        : requireNanoHostPhysicalEpoch(physicalEpoch),
    classifyFailure: classifyHostsError,
  });
}
