import { isDeepStrictEqual } from 'node:util';
import { readAppliedNanoHostPhysicalEpochFence } from '../storage/command-request-records.js';
import { type CoreDb, readWorkspaceLifecycle, type WorkspaceDb } from '../storage/db.js';
import { requireSchedulerExecutionAttempt } from './execution-attempts.js';
import { readJournalCreateSubject } from './nanohost-create-settlement.js';
import { workerEnvironmentEffectRequestId } from './nanohost-effect-identity.js';
import type { NanoHostObjectExchange } from './nanohost-object-exchange.js';
import type { WorkerBackendSessionRecord } from './worker-backend-session-records.js';
import {
  getWorkerBackendSession,
  readNanoHostCreatorForSession,
  readNanoHostOriginalPlacement,
} from './worker-backend-session-records.js';
import { requireStorageInspection } from './worker-environment-runtime-effects.js';
import { WorkerGovernanceCapacityUnavailableError } from './worker-governance-backend.js';
import type { WorkerStorageBinding } from './worker-storage-binding-records.js';

/** The qualified successor that proves one older-origin resident physically absent. */
export interface PriorEpochQualification {
  readonly fenceRef: string;
  readonly coveredGeneration: number;
  readonly observingGeneration: number;
}

/** The ready target that observes an older-origin resident. */
export interface PriorEpochObserver {
  readonly identityId: string;
  readonly targetId: string;
  readonly deploymentId: string;
  readonly physicalEpoch: string | null;
  readonly connectionGeneration: number;
}

/**
 * Reads the qualified replacement for one older-origin resident on its own target.
 * The origin Epoch's closure must cover the resident's Create and precede the observer.
 */
export function readPriorEpochQualification(
  {
    core,
    sqlite,
    workspaceDb,
  }: { core: CoreDb; sqlite: CoreDb['sqlite']; workspaceDb: WorkspaceDb },
  workspaceId: string,
  creator: WorkerBackendSessionRecord,
  observer: PriorEpochObserver
): PriorEpochQualification | null {
  if (
    workspaceId !== creator.workspaceId ||
    workspaceId !== workspaceDb.workspaceId ||
    !isDeepStrictEqual(getWorkerBackendSession({ sqlite }, creator.attemptId), creator) ||
    readNanoHostCreatorForSession({ sqlite }, creator)?.attemptId !== creator.attemptId
  )
    return null;
  if (
    creator.originPhysicalEpoch === observer.physicalEpoch ||
    creator.runtimeTargetId !== observer.targetId ||
    creator.deploymentId !== observer.deploymentId
  )
    return null;
  const fence = readAppliedNanoHostPhysicalEpochFence(
    core,
    {
      deploymentId: observer.deploymentId,
      runtimeTargetId: observer.targetId,
      physicalEpoch: creator.originPhysicalEpoch,
      minimumGeneration: 1,
    },
    null,
    sqlite
  );
  if (!fence || fence.coveredGeneration >= observer.connectionGeneration) return null;
  const attempt = requireSchedulerExecutionAttempt(core, creator.attemptId);
  const { create } =
    readJournalCreateSubject(workspaceDb, attempt, creator, observer, {
      generation: readWorkspaceLifecycle(core.sqlite, workspaceId)?.generation,
      original: readNanoHostOriginalPlacement(
        { sqlite },
        `worker_backend_sessions:${creator.attemptId}`
      ),
    }) ?? {};
  if (!create || create.connectionGeneration > fence.coveredGeneration) return null;
  return {
    fenceRef: fence.receipt.receiptDigest,
    coveredGeneration: fence.coveredGeneration,
    observingGeneration: observer.connectionGeneration,
  };
}

/** The current-Host read this check needs; structural, so Execution uses no Hosts internals. */
interface StorageInspectDispatch {
  readonly objectExchange?: Pick<NanoHostObjectExchange, 'runStorageObject'> | undefined;
}

/**
 * Re-reads the original writer on the current Host before its attachment is released.
 * Only an available Volume with no attachment and the same layout proves the writer gone.
 */
export async function requireReleasedPriorEpochWriter(
  dispatch: StorageInspectDispatch,
  binding: WorkerStorageBinding,
  admission: { readonly sandboxRuntimeId: string; readonly admissionAttemptId: string },
  assertCurrent: () => void | Promise<void>
): Promise<void> {
  const unproved = () =>
    new WorkerGovernanceCapacityUnavailableError(
      'Retained Worker storage has no released writer on the current NanoHost.'
    );
  // One read per incoming admission; a later admission reads again.
  const requestId = workerEnvironmentEffectRequestId(
    `prior-epoch-writer\0${admission.sandboxRuntimeId}\0${admission.admissionAttemptId}`,
    'storage.inspect'
  );
  let observed: ReturnType<typeof requireStorageInspection>;
  try {
    if (!dispatch.objectExchange) throw unproved();
    await assertCurrent();
    observed = requireStorageInspection(
      await dispatch.objectExchange.runStorageObject({
        operation: 'storage.inspect',
        objectId: requestId,
        spec: {
          operation: 'inspect',
          storageRef: binding.storageRef,
          attachmentGeneration: binding.attachmentGeneration,
        },
        // The object exchange admits only with an owner check; this admission must still be current.
        beforeDelivery: () => assertCurrent,
        signal: AbortSignal.timeout(15_000),
      })
    );
  } catch {
    throw unproved();
  }
  await assertCurrent();
  if (
    observed.storageRef !== binding.storageRef ||
    observed.state !== 'available' ||
    observed.attachment !== null ||
    observed.scopeDigest !== binding.scopeDigest ||
    observed.layoutDigest !== binding.layoutDigest ||
    // The Host keeps every stored target, including targets that a later layout made inactive.
    !isDeepStrictEqual(volumeTargets(observed.targets), volumeTargets(binding.targets))
  )
    throw unproved();
}

/** Order-free target and volume identities of one storage association, active or not. */
function volumeTargets(
  targets: readonly { readonly target: string; readonly volumeRef: string }[]
): string[] {
  return targets.map(({ target, volumeRef }) => `${target}\0${volumeRef}`).sort();
}
