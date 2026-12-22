import { isDeepStrictEqual } from 'node:util';

import type { WorkerCredentialFileBinding } from '@openkit/config-schema';
import { allocateEntityId } from '@openkit/protocol';
import { OperationError } from '../operation-error.js';
import type { CoreWriteReadQueryMap, NanoHostSnapshotQuery } from '../storage/core-write-reads.js';
import {
  type AbsoluteMonotonicDeadline,
  deadlineFromTimeoutMs,
} from '../storage/core-write-time.js';
import { requireNanoHostSnapshot } from '../storage/nanohost-observation.js';
import {
  type AdmittedNanoHostTransportStorage,
  resolveTargetPublicationBarrier,
} from '../storage/nanohost-transport-owner.js';
import type { StorageResult } from '../storage/storage-owner.js';
import type { AgentEnvironmentPackagePreview } from './agent-environment.js';
import type { InspectNanoHostHarnessContinuityInput } from './nanohost-harness-records.js';
import type {
  WorkerProviderAccessShapeReader,
  WorkerProviderCredentialBinding,
} from './provider-credential-binding.js';
import type { TaskSteerRunTarget } from './types.js';
import type { WorkerBackendSessionRecord } from './worker-backend-session-records.js';
import type { WorkerGovernanceBackendSessionIdentity } from './worker-governance-backend.js';
import type { WorkerStorageBinding } from './worker-storage-binding-records.js';
import type { WorkspaceCollectionIdentity } from './workspace-snapshot-chain.js';

interface TurnHarnessSubject {
  readonly environmentPackage: AgentEnvironmentPackagePreview;
  readonly attemptId: string;
  readonly harnessHandleId: string;
  readonly harnessInstanceId: string;
}

/** Authority needs the reference declarations and the consumer identity, never supplied values. */
export function turnCredentialConsumer(pkg: AgentEnvironmentPackagePreview) {
  return {
    scope: pkg.scope,
    snapshotId: pkg.snapshotId,
    agent: { agentId: pkg.agent.agentId },
    credentials: pkg.credentials,
  };
}

/** Recheck the live profile and expiry after the durable observation, including at enqueue. */
export function assertProviderDelivery(
  bindings: readonly WorkerProviderCredentialBinding[],
  expiries: readonly (string | null)[],
  readShape: WorkerProviderAccessShapeReader | undefined
) {
  if (
    bindings.length !== expiries.length ||
    bindings.some((binding, index) => {
      const expiry = expiries[index];
      return (
        expiry === undefined ||
        (expiry !== null && !(Date.parse(expiry) > Date.now())) ||
        (readShape && !isDeepStrictEqual(readShape(binding.profileId), binding.accessShape))
      );
    })
  )
    throw new Error(
      'Provider supply has no current exact grant, generation and network authority.'
    );
}

/** Read the named, verified snapshots for this Turn. Never substitute the root for a refused owner. */
export class TurnNanoHostReads {
  constructor(
    private readonly dataRoot: string,
    private readonly nanoHostOwner:
      | StorageResult<'nanohost', Pick<AdmittedNanoHostTransportStorage['owner'], 'readSnapshot'>>
      | undefined
  ) {}
  snapshot<Name extends NanoHostSnapshotQuery>(
    name: Name,
    params: Readonly<CoreWriteReadQueryMap[Name]['params']>
  ) {
    const owner = this.nanoHostOwner;
    if (owner?.state === 'unavailable')
      throw new OperationError(
        'operation_storage_unavailable',
        'NanoHost runtime storage is unavailable.',
        503
      );
    return requireNanoHostSnapshot(
      { dataRoot: this.dataRoot },
      name,
      params,
      owner?.value.readSnapshot
    );
  }
  /** Pin the original file grant cutoff, not the secret or a reusable authorization result. */
  async prepareRuntimeFileCarriage(
    session: TurnHarnessSubject,
    isCurrent: () => boolean,
    binding: WorkerCredentialFileBinding,
    checkAll = false
  ) {
    const consumer = structuredClone(turnCredentialConsumer(session.environmentPackage));
    const file = {
      declarationId: binding.declarationId,
      targetPath: binding.target.path,
      referenceId: binding.material.referenceId,
      version: binding.material.version,
    };
    const { attempt, expiresAt, expiries } = (await this.snapshot(
      'nanohost.core-workspace-file-authority',
      [consumer.scope.workspaceId, session.attemptId, consumer, file, checkAll]
    )) as {
      readonly attempt: { readonly attemptId: string };
      readonly expiresAt: string | null;
      readonly expiries: readonly (string | null)[];
    };
    const assertCurrent = (expiry: string | null) => {
      if (
        !isCurrent() ||
        session.attemptId !== attempt.attemptId ||
        !isDeepStrictEqual(consumer, turnCredentialConsumer(session.environmentPackage)) ||
        binding.declarationId !== file.declarationId ||
        binding.target.path !== file.targetPath ||
        binding.material.referenceId !== file.referenceId ||
        binding.material.version !== file.version ||
        [expiry, ...expiries].some((value) => value !== null && !(Date.parse(value) > Date.now()))
      )
        throw new Error('Credential carriage lost its current session or material authority.');
    };
    assertCurrent(expiresAt);
    return {
      attempt,
      consumer,
      file,
      assertCurrent,
      deadlineUnixMs: expiresAt === null ? undefined : Date.parse(expiresAt),
    };
  }

  async requirePackageAttempt(packageSnapshotId: string) {
    const attempt = await this.snapshot('nanohost.core-package-attempt', [packageSnapshotId]);
    if (!attempt) throw new Error('NanoHost effect lineage has no durable execution attempt.');
    return attempt;
  }
  private handleIdentity(session: TurnHarnessSubject) {
    const { workspaceId, threadId, launchId } = session.environmentPackage.scope;
    return {
      harnessHandleId: session.harnessHandleId,
      harnessInstanceId: session.harnessInstanceId,
      workspaceId,
      threadId,
      launchId,
    };
  }
  readHandleEvidence(session: TurnHarnessSubject) {
    return this.snapshot('nanohost.core-handle-evidence', [this.handleIdentity(session)]);
  }
  async readCollectionAuthority(session: TurnHarnessSubject) {
    const handle = this.handleIdentity(session);
    const consumer = structuredClone(turnCredentialConsumer(session.environmentPackage));
    const result = (await this.snapshot('nanohost.core-workspace-comparison', [
      handle.workspaceId,
      handle,
      consumer,
    ])) as { readonly evidence: readonly { readonly expiresAt: string | null }[] };
    if (
      !isDeepStrictEqual(handle, this.handleIdentity(session)) ||
      !isDeepStrictEqual(consumer, turnCredentialConsumer(session.environmentPackage)) ||
      result.evidence.some(
        (item) => item.expiresAt !== null && !(Date.parse(item.expiresAt) > Date.now())
      )
    )
      throw new Error('Credential comparison owner changed.');
    return result;
  }
  inspectHarnessContinuity(input: InspectNanoHostHarnessContinuityInput, requireCurrent: boolean) {
    return this.snapshot('nanohost.core-continuity', [
      {
        workspaceId: input.workspaceId,
        threadId: input.threadId,
        launchId: input.launchId,
        ...(input.admissionAttemptId !== undefined
          ? { admissionAttemptId: input.admissionAttemptId }
          : {}),
        ...(input.admissionLaunchId !== undefined
          ? { admissionLaunchId: input.admissionLaunchId }
          : {}),
        ...(input.sessionCompatibilityKey !== undefined
          ? { sessionCompatibilityKey: input.sessionCompatibilityKey }
          : {}),
      },
      requireCurrent,
    ]);
  }
  /** Same exact native binding read used by delivery; no operation is prepared or reserved. */
  async readSteerEvidence(
    session: TurnHarnessSubject,
    target: TaskSteerRunTarget,
    inspectSlot: boolean,
    delivery?: { inputItemId: string; inputDigest: string }
  ) {
    const consumer = structuredClone(turnCredentialConsumer(session.environmentPackage));
    const result = (await this.snapshot('nanohost.core-workspace-steer', [
      target.workspaceId,
      {
        workspaceId: target.workspaceId,
        threadId: target.threadId,
        turnId: target.turnId,
        attemptId: session.attemptId,
        launchId: session.environmentPackage.scope.launchId,
        harnessInstanceId: session.harnessInstanceId,
        harnessHandleId: session.harnessHandleId,
      },
      inspectSlot,
      consumer,
      delivery ?? null,
    ])) as { readonly credentials: readonly { readonly expiresAt: string | null }[] };
    if (
      !isDeepStrictEqual(consumer, turnCredentialConsumer(session.environmentPackage)) ||
      result.credentials.some(
        (value) => value.expiresAt && !(Date.parse(value.expiresAt) > Date.now())
      )
    )
      throw new Error('Steer credential authority changed.');
    return result;
  }
}

/** Reads the exact work slot already validated into one Agent Environment Package. */
export function packageWorkerStorageWorkSlotRef(
  environmentPackage: AgentEnvironmentPackagePreview
): string {
  return (
    environmentPackage.extensions.openkit as {
      workerStorage: { workSlotRef: string };
    }
  ).workerStorage.workSlotRef;
}

/** Compare the current attachment against the exact materialized Sandbox and contributor. */
export function collectionIdentityFromBinding(
  session: {
    readonly environmentPackage: AgentEnvironmentPackagePreview;
    readonly identity: WorkerGovernanceBackendSessionIdentity;
    readonly sharedHarness: {
      readonly sandbox: {
        readonly workerStorageBinding: WorkerStorageBinding;
        readonly sandboxBindingRef: string;
        readonly sandboxId: string;
      };
    };
  },
  collectionId: string,
  current: WorkerStorageBinding | null | undefined
): WorkspaceCollectionIdentity {
  const storage = session.sharedHarness.sandbox.workerStorageBinding;
  if (
    !current ||
    current.state !== 'attached' ||
    current.storageRef !== storage.storageRef ||
    current.workspaceId !== session.environmentPackage.scope.workspaceId ||
    current.runtimeTargetId !== session.identity.runtimeTargetId ||
    current.deploymentId !== session.identity.deploymentId ||
    !current.contributors.some(
      (item) =>
        item.workSlotRef === packageWorkerStorageWorkSlotRef(session.environmentPackage) &&
        item.threadId === session.environmentPackage.scope.threadId &&
        item.attachmentGeneration === storage.attachmentGeneration
    ) ||
    current.scopeDigest !== storage.scopeDigest ||
    current.attachmentGeneration !== storage.attachmentGeneration ||
    current.currentSandboxBindingRef !== session.sharedHarness.sandbox.sandboxBindingRef
  )
    throw new Error('Workspace collection attachment association is unavailable.');
  return {
    workspaceId: session.environmentPackage.scope.workspaceId,
    storageRef: storage.storageRef,
    scopeDigest: storage.scopeDigest,
    attachmentGeneration: storage.attachmentGeneration,
    sandboxId: session.sharedHarness.sandbox.sandboxId,
    workSlot: packageWorkerStorageWorkSlotRef(session.environmentPackage),
    collectionId,
    launchId: session.environmentPackage.scope.launchId,
    threadId: session.environmentPackage.scope.threadId,
    turnId: session.environmentPackage.scope.turnId,
    packageSnapshotId: session.environmentPackage.snapshotId,
  };
}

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
