import { isDeepStrictEqual } from 'node:util';
import { requireSchedulerExecutionAttempt } from './execution-attempts.js';
import { readCreateReceiptSubject } from './nanohost-create-settlement.js';
import { workerEnvironmentEffectRequestId } from './nanohost-effect-identity.js';
import type { WorkerBackendSessionRecord } from './worker-backend-session-records.js';
import { requireStorageInspection } from './worker-environment-runtime-effects.js';
import { WorkerGovernanceCapacityUnavailableError } from './worker-governance-backend.js';
import type { WorkerStorageBinding } from './worker-storage-binding-records.js';

/** The Core database handle that the Execution readers below accept. */
type CoreDbHandle = Parameters<typeof readCreateReceiptSubject>[0];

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

/** Reads the applied closure of one origin Epoch from the Native RuntimeTarget owner. */
export type AppliedEpochFenceReader = (
  db: CoreDbHandle,
  placement: {
    deploymentId: string;
    runtimeTargetId: string;
    physicalEpoch: string;
    minimumGeneration: number;
  },
  fenceRef: string | null
) => {
  readonly receipt: { readonly receiptDigest: string };
  readonly coveredGeneration: number;
} | null;

export interface PriorEpochReads {
  readonly coreDb: CoreDbHandle;
  readonly readFence: AppliedEpochFenceReader;
  readonly readNanoHost: <Value>(
    read: (owner: { readonly sqlite: CoreDbHandle['sqlite'] }) => Value
  ) => Value;
}

/**
 * Reads the qualified replacement for one older-origin resident on its own target.
 * The origin Epoch's closure must cover the resident's Create and precede the observer.
 */
export function readPriorEpochQualification(
  reads: PriorEpochReads,
  creator: WorkerBackendSessionRecord,
  observer: PriorEpochObserver
): PriorEpochQualification | null {
  if (
    creator.originPhysicalEpoch === observer.physicalEpoch ||
    creator.runtimeTargetId !== observer.targetId ||
    creator.deploymentId !== observer.deploymentId
  )
    return null;
  const fence = reads.readFence(
    reads.coreDb,
    {
      deploymentId: observer.deploymentId,
      runtimeTargetId: observer.targetId,
      physicalEpoch: creator.originPhysicalEpoch,
      minimumGeneration: 1,
    },
    null
  );
  if (!fence || fence.coveredGeneration >= observer.connectionGeneration) return null;
  const attempt = requireSchedulerExecutionAttempt(reads.coreDb, creator.attemptId);
  const { create } =
    reads.readNanoHost((owner) =>
      readCreateReceiptSubject(reads.coreDb, attempt, (read) => read(owner.sqlite), observer, true)
    ) ?? {};
  if (!create || create.connectionGeneration > fence.coveredGeneration) return null;
  return {
    fenceRef: fence.receipt.receiptDigest,
    coveredGeneration: fence.coveredGeneration,
    observingGeneration: observer.connectionGeneration,
  };
}

/** The current-Host read this check needs; structural, so Execution uses no Hosts internals. */
interface StorageInspectDispatch {
  effect(request: {
    readonly kind: 'storage.inspect';
    readonly requestId: string;
    readonly input: { readonly storageRef: string; readonly attachmentGeneration: number };
    readonly beforeDelivery: () => () => void;
    readonly signal: AbortSignal;
  }): Promise<unknown>;
}

/**
 * Re-reads the original writer on the current Host before its attachment is released.
 * Only an available Volume with no attachment and the same layout proves the writer gone.
 */
export async function requireReleasedPriorEpochWriter(
  dispatch: StorageInspectDispatch,
  binding: WorkerStorageBinding,
  admission: { readonly sandboxRuntimeId: string; readonly admissionAttemptId: string },
  assertCurrent: () => void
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
    observed = requireStorageInspection(
      await dispatch.effect({
        kind: 'storage.inspect',
        requestId,
        input: {
          storageRef: binding.storageRef,
          attachmentGeneration: binding.attachmentGeneration,
        },
        // The transport delivers a command only with an owner check; this admission must still be current.
        beforeDelivery: () => {
          assertCurrent();
          return assertCurrent;
        },
        signal: AbortSignal.timeout(15_000),
      })
    );
  } catch {
    throw unproved();
  }
  assertCurrent();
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
