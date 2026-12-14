import { allocateEntityId } from '@openkit/protocol';
import type Database from 'better-sqlite3';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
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
import {
  getWorkerBackendSessionByPackage,
  type WorkerBackendSessionRecord,
} from './worker-backend-session-records.js';
import type { WorkerGovernanceBackendSessionIdentity } from './worker-governance-backend.js';

/**
 * First Turn production read entry (X5, W7): awaits any active per-target publication on
 * `TargetPublicationBarrier` within the caller's remaining deadline before reading the admitted
 * NanoHost RuntimeTarget snapshot.
 */
export async function readTurnNanoHostRuntimeTarget(
  ownerOrStorage:
    | AdmittedNanoHostTransportStorage
    | Pick<AdmittedNanoHostTransportStorage['owner'], 'read'>,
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
  const result = owner.read((sqlite) =>
    targetId
      ? drizzle(sqlite).get<{ readonly deploymentId: string; readonly targetId: string }>(sql`
          SELECT target_id AS targetId, deployment_id AS deploymentId
          FROM nanohost_runtime_targets
          WHERE target_id = ${targetId}
        `)
      : drizzle(sqlite).get<{ readonly deploymentId: string; readonly targetId: string }>(sql`
          SELECT target_id AS targetId, deployment_id AS deploymentId
          FROM nanohost_runtime_targets
          LIMIT 1
        `)
  );
  if (result.state !== 'ready') {
    throw new OperationError(
      'operation_storage_unavailable',
      'NanoHost runtime storage is unavailable.',
      503
    );
  }
  return result.value ?? null;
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
    | Pick<AdmittedNanoHostTransportStorage['owner'], 'read'>
    | undefined;
  readonly readNanoHost: <Value>(read: (owner: { sqlite: Database.Database }) => Value) => Value;
  readonly durableBackendSessionIdentity: (
    session: WorkerBackendSessionRecord
  ) => WorkerGovernanceBackendSessionIdentity;
}

export async function waitForNanoHostTargetPublicationHelper(
  ownerOrStorage:
    | AdmittedNanoHostTransportStorage
    | Pick<AdmittedNanoHostTransportStorage['owner'], 'read'>
    | undefined
): Promise<void> {
  const barrier = resolveTargetPublicationBarrier(ownerOrStorage);
  if (ownerOrStorage && barrier?.hasActivePublication()) {
    await readTurnNanoHostRuntimeTarget(ownerOrStorage, undefined, deadlineFromTimeoutMs(10_000));
  }
}

export function planNanoHostSessionSyncHelper(
  deps: NanoHostSessionPlanningDeps,
  environmentPackage: AgentEnvironmentPackagePreview
): WorkerGovernanceBackendSessionIdentity {
  const restored = deps.getRestoredSession(environmentPackage.snapshotId);
  if (restored) return restored;
  const original = deps.readNanoHost((native) =>
    getWorkerBackendSessionByPackage(native, environmentPackage.snapshotId)
  );
  if (original) return deps.durableBackendSessionIdentity(original);
  const target = deps.readNanoHost(({ sqlite }) =>
    drizzle(sqlite).get<{ readonly deploymentId: string; readonly targetId: string }>(sql`
      SELECT target_id AS targetId, deployment_id AS deploymentId
      FROM nanohost_runtime_targets
      LIMIT 1
    `)
  );
  return buildPlannedNanoHostSessionIdentity(environmentPackage, target);
}

export async function planNanoHostSessionAsyncHelper(
  deps: NanoHostSessionPlanningDeps,
  environmentPackage: AgentEnvironmentPackagePreview
): Promise<WorkerGovernanceBackendSessionIdentity> {
  const ownerOrStorage = deps.readOwnerOrStorage();
  await waitForNanoHostTargetPublicationHelper(ownerOrStorage);
  const restored = deps.getRestoredSession(environmentPackage.snapshotId);
  if (restored) return restored;
  const barrier = resolveTargetPublicationBarrier(ownerOrStorage);
  if (ownerOrStorage && barrier?.hasActivePublication()) {
    const target = await readTurnNanoHostRuntimeTarget(
      ownerOrStorage,
      undefined,
      deadlineFromTimeoutMs(10_000)
    );
    const original = deps.readNanoHost((native) =>
      getWorkerBackendSessionByPackage(native, environmentPackage.snapshotId)
    );
    if (original) return deps.durableBackendSessionIdentity(original);
    return buildPlannedNanoHostSessionIdentity(environmentPackage, target);
  }
  return planNanoHostSessionSyncHelper(deps, environmentPackage);
}
