import { allocateEntityId } from '@openkit/protocol';

import { OperationError } from '../operation-error.js';
import {
  type AbsoluteMonotonicDeadline,
  deadlineFromTimeoutMs,
} from '../storage/core-write-ports.js';
import {
  type AdmittedNanoHostTransportStorage,
  resolveTargetPublicationBarrier,
} from '../storage/nanohost-transport-owner.js';
import type { AgentEnvironmentPackagePreview } from './agent-environment.js';
import type { WorkerBackendSessionRecord } from './worker-backend-session-records.js';
import type { WorkerGovernanceBackendSessionIdentity } from './worker-governance-backend.js';

/**
 * First Turn production read entry (X5, W7): awaits any active per-target publication on
 * `TargetPublicationBarrier` within the caller's remaining deadline before reading the admitted
 * NanoHost RuntimeTarget snapshot.
 */
export async function readTurnNanoHostRuntimeTarget(
  ownerOrStorage:
    | AdmittedNanoHostTransportStorage
    | Pick<AdmittedNanoHostTransportStorage['owner'], 'readSnapshot'>,
  targetId: string | undefined,
  deadline: AbsoluteMonotonicDeadline = deadlineFromTimeoutMs(10_000),
  signal?: AbortSignal
): Promise<{ readonly deploymentId: string; readonly targetId: string } | null> {
  const barrier = resolveTargetPublicationBarrier(ownerOrStorage);
  if (barrier) {
    const waited = targetId
      ? await barrier.awaitPublished(targetId, deadline, signal)
      : await barrier.awaitAnyActivePublication(deadline, signal);
    if (waited.state !== 'published') {
      throw new OperationError(
        'operation_storage_unavailable',
        `NanoHost RuntimeTarget publication unavailable (${waited.state}).`,
        503
      );
    }
  }
  if ('v2' in ownerOrStorage && ownerOrStorage.v2) {
    const observed = await ownerOrStorage.v2.readNanoHostSnapshot(
      'nanohost.runtime-target',
      targetId ? { targetId } : {},
      deadline,
      signal
    );
    if (observed.state === 'proved-absent') return null;
    if (observed.state !== 'value') {
      throw new OperationError(
        'operation_storage_unavailable',
        `NanoHost RuntimeTarget snapshot unavailable (${observed.state}).`,
        503
      );
    }
    return observed.value
      ? { deploymentId: observed.value.deploymentId, targetId: observed.value.targetId }
      : null;
  }
  const owner = 'owner' in ownerOrStorage ? ownerOrStorage.owner : ownerOrStorage;
  const result = await owner.readSnapshot(
    'nanohost.runtime-target',
    targetId ? { targetId } : {},
    signal
  );
  if (result.state !== 'ready') {
    throw new OperationError(
      'operation_storage_unavailable',
      'NanoHost runtime storage is unavailable.',
      503
    );
  }
  return result.value
    ? { deploymentId: result.value.deploymentId, targetId: result.value.targetId }
    : null;
}

export function buildPlannedNanoHostSessionIdentity(
  environmentPackage: AgentEnvironmentPackagePreview,
  target: { readonly deploymentId: string; readonly targetId: string } | null | undefined
): WorkerGovernanceBackendSessionIdentity {
  if (!target) {
    throw new Error('Configured NanoHost RuntimeTarget is unavailable.');
  }
  return {
    launchId: environmentPackage.scope.launchId,
    backendKind: 'openshell',
    backendSessionId: allocateEntityId('sbxi'),
    deploymentId: target.deploymentId,
    packageSnapshotId: environmentPackage.snapshotId,
    runtimeTargetId: target.targetId,
    stagingDirectoryRef: `server/runtime/worker-backend-sessions/${environmentPackage.snapshotId}`,
    transientProviderInstanceId: null,
  };
}

export interface NanoHostSessionPlanningDeps {
  readonly getRestoredSession: (
    snapshotId: string
  ) => WorkerGovernanceBackendSessionIdentity | undefined;
  readonly readOwnerOrStorage: () =>
    | AdmittedNanoHostTransportStorage
    | Pick<AdmittedNanoHostTransportStorage['owner'], 'readSnapshot'>
    | undefined;
  readonly durableBackendSessionIdentity: (
    session: WorkerBackendSessionRecord
  ) => WorkerGovernanceBackendSessionIdentity;
}

export async function waitForNanoHostTargetPublicationHelper(
  ownerOrStorage:
    | AdmittedNanoHostTransportStorage
    | Pick<AdmittedNanoHostTransportStorage['owner'], 'readSnapshot'>
    | undefined
): Promise<void> {
  const barrier = resolveTargetPublicationBarrier(ownerOrStorage);
  if (ownerOrStorage && barrier?.hasActivePublication()) {
    await readTurnNanoHostRuntimeTarget(ownerOrStorage, undefined, deadlineFromTimeoutMs(10_000));
  }
}

export async function planNanoHostSessionAsyncHelper(
  deps: NanoHostSessionPlanningDeps,
  environmentPackage: AgentEnvironmentPackagePreview
): Promise<WorkerGovernanceBackendSessionIdentity> {
  const { snapshotId } = environmentPackage;
  const storage = deps.readOwnerOrStorage();
  await waitForNanoHostTargetPublicationHelper(storage);
  const restored = deps.getRestoredSession(snapshotId);
  if (restored) return restored;
  if (!storage)
    throw new OperationError(
      'operation_storage_unavailable',
      'NanoHost session storage is unavailable.',
      503
    );
  const owner = 'owner' in storage ? storage.owner : storage;
  const read = await owner.readSnapshot('nanohost.backend-session', {
    packageSnapshotId: snapshotId,
  });
  if (read.state !== 'ready')
    throw new OperationError(
      'operation_storage_unavailable',
      'NanoHost session inspection is unavailable.',
      503
    );
  if (read.value) return deps.durableBackendSessionIdentity(read.value);
  const target = await readTurnNanoHostRuntimeTarget(storage, undefined);
  return (
    deps.getRestoredSession(snapshotId) ??
    buildPlannedNanoHostSessionIdentity(environmentPackage, target)
  );
}
