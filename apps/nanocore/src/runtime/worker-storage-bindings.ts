import { allocateEntityId } from '@openkit/protocol';
import type { NanoHostRuntimeTargetRecord } from '../hosts/nanohost-lifecycle.js';
import type { AdmittedNanoHostTransportStorage } from '../hosts/nanohost-transport-owner.js';
import { OperationError } from '../operation-error.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { type AbsoluteMonotonicDeadline, remainingTimeMs } from '../storage/core-write-time.js';
import type { CoreDb } from '../storage/db.js';
import {
  nextWorkerStorageTargets,
  normalizeWorkerStorageLayout,
  prepareWorkerStorageContributor,
  type WorkerStorageBinding,
  WorkerStorageBindingError,
  type WorkerStorageCarriage,
  type WorkerStorageContributor,
  type WorkerStorageLayout,
  type WorkerStorageOnHost,
  type WorkerStorageSelectionInput,
  type WorkerStorageTarget,
  workerStorageCarriage,
  workerStorageLayoutDigest,
  workerStorageRevisionConflict,
  workerStorageScopeDigest,
} from './worker-storage-binding-records.js';
import {
  mutateWorkerStorageBindingOffMain,
  readWorkerStorageBindingOffMain,
  type VolumeSandboxAllocationInput,
  type WorkerStorageBindingCommand,
} from './worker-storage-binding-storage-ops.js';

/** The owner evaluates the local guard just before posting the closed Volume command. */
export type { WorkerStorageInspector } from './worker-environment-runtime-effects.js';

/** The Sandbox that a reservation allocates together with its storage. */
export type SandboxVolumeAllocationInput = Omit<VolumeSandboxAllocationInput, 'createRequestId'> & {
  /**
   * Names the request that creates this Sandbox. The Host recomputes the name from the whole request,
   * and the request holds the storage, so only the reservation can ask for it.
   */
  readonly requestCreate: (storage: WorkerStorageCarriage) => string;
};

/** Settles the name of the Create for the exact storage that the reservation is going to write. */
function allocationFor(
  { requestCreate, ...allocation }: SandboxVolumeAllocationInput,
  prior: Pick<
    WorkerStorageBinding,
    'attachmentGeneration' | 'storageRef' | 'targets' | 'workspaceId'
  >,
  requestedLayout: WorkerStorageLayout,
  onHost?: WorkerStorageOnHost
): VolumeSandboxAllocationInput {
  const layout = normalizeWorkerStorageLayout(requestedLayout);
  const { storageRef } = prior;
  const createRequestId = requestCreate(
    workerStorageCarriage({
      storageRef,
      attachmentGeneration: prior.attachmentGeneration + 1,
      scopeDigest: workerStorageScopeDigest(prior.workspaceId),
      layoutDigest: workerStorageLayoutDigest(layout),
      targets: nextWorkerStorageTargets(prior, onHost, layout),
    })
  );
  return { ...allocation, createRequestId };
}

export interface WorkerStorageAudienceProof {
  readonly authorizedContributorRefs: readonly string[];
  readonly proof: unknown;
}

type WorkerStorageAttachmentCommand = Extract<
  WorkerStorageBindingCommand,
  { kind: 'create-and-reserve' | 'reserve-existing' | 'admit-contributor' | 'activate' }
>;

export interface WorkerStorageAttachmentPrecondition {
  readonly expectedAttemptOperationId?: string | undefined;
  readonly expectedAttemptBindingRef?: string | undefined;
  readonly expectedAttemptInputRef?: string | undefined;
  readonly expectedAttemptLaunchId?: string | undefined;
  readonly expectedAttemptBackendId?: string | undefined;
  readonly expectedTarget?:
    | {
        readonly targetId: string;
        readonly connectionGeneration: number;
        readonly deploymentId: string;
        readonly identityId: string;
        readonly physicalEpoch: string | null;
      }
    | undefined;
  readonly expectedPriorRevision?: number | null | undefined;
  readonly expectedAttachmentGeneration?: number | undefined;
  readonly expectedSandboxBindingRef?: string | undefined;
  readonly expectedContributors?:
    | {
        readonly contributors: readonly Pick<
          WorkerStorageContributor,
          'contributorRef' | 'workspaceId' | 'responsibleUserId' | 'threadId'
        >[];
        readonly proof: unknown;
      }
    | undefined;
}

export type WriteNanoHostStorageAttachment = (
  command: WorkerStorageAttachmentCommand,
  authority: {
    readonly attemptId: string;
    readonly reservation?: { readonly incarnationId: string; readonly sandboxId: string };
    readonly precondition?: WorkerStorageAttachmentPrecondition | undefined;
  }
) => Promise<WorkerStorageBinding>;

/** Binds ordinary preparation to one original attempt and the selected NanoHost storage path. */
export interface AdmittedWorkerStorageAttachment {
  readonly attemptId: string;
  /** Required by the Create path; a binding reserved without this cannot authorize Create. */
  readonly reservation?: { readonly incarnationId: string; readonly sandboxId: string };
  readonly target: NanoHostRuntimeTargetRecord;
  readonly readSnapshot: AdmittedNanoHostTransportStorage['owner']['readSnapshot'];
  readonly write: WriteNanoHostStorageAttachment;
  /** Durable Core attempt lineage checked inside the worker deciding transaction. */
  readonly expectedAttempt?:
    | Pick<
        WorkerStorageAttachmentPrecondition,
        | 'expectedAttemptBackendId'
        | 'expectedAttemptBindingRef'
        | 'expectedAttemptInputRef'
        | 'expectedAttemptLaunchId'
      >
    | undefined;
}

export {
  type AuthorizeWorkerStorageContributor,
  getWorkerStorageBindingForSandbox,
  resolveWorkerStorageWorkSlotRef,
  type WorkerStorageBinding,
  WorkerStorageBindingError,
  type WorkerStorageContributor,
  type WorkerStorageLayout,
  type WorkerStorageSelectionInput,
  type WorkerStorageTarget,
  workerStorageDefaultWorkSlotRef,
  workerStorageLayoutDigest,
  workerStorageScopeDigest,
} from './worker-storage-binding-records.js';

/** The off-Main writer rechecks the ordered contributor prefix and audience proof with the binding revision. */
export type WorkerStorageAudienceSelection = Omit<
  WorkerStorageSelectionInput,
  'authorizeContributor'
> & {
  readonly authorizeContributors: (
    contributors: readonly WorkerStorageContributor[]
  ) => Promise<WorkerStorageAudienceProof>;
};

/** Keeps the selection and its consulted facts together through attachment admission. */
async function admittedSelection<
  T extends Omit<WorkerStorageAudienceSelection, 'storageRef' | 'expectedRevision'> & {
    readonly reuseWorkSlotRef?: string;
  },
>(
  binding: Pick<
    WorkerStorageBinding,
    'storageRef' | 'workspaceId' | 'contributors' | 'attachmentGeneration'
  >,
  input: T,
  now: string,
  generation: number
) {
  const proposed = prepareWorkerStorageContributor(binding, input, now, generation);
  const contributors = [...binding.contributors, proposed];
  const { authorizedContributorRefs, proof } = await input.authorizeContributors(contributors);
  const { authorizeContributors: _callback, ...facts } = input;
  return {
    proposed,
    contributors,
    proof,
    input: {
      ...facts,
      now,
      layout: { ...input.layout, targets: [...input.layout.targets] },
      ...(input.adjudicatedThreadIds
        ? { adjudicatedThreadIds: [...input.adjudicatedThreadIds] }
        : {}),
      authorizedContributorRefs,
    },
  };
}

interface Preparation {
  readonly deadline: AbsoluteMonotonicDeadline;
  readonly signal: AbortSignal;
}

/** Uses the admitted attachment publisher or falls back to the shared off-Main storage operation. */
function prepareAttachmentPublisher(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  admitted: AdmittedWorkerStorageAttachment | undefined,
  preparation?: Preparation
) {
  if (!admitted) {
    return (input: WorkerStorageAttachmentCommand) =>
      mutateWorkerStorageBindingOffMain(
        coreDb.dataRoot,
        input,
        preparation?.deadline,
        preparation?.signal
      );
  }
  const { target, attemptId, expectedAttempt } = admitted;
  return async (
    input: WorkerStorageAttachmentCommand,
    prior: WorkerStorageBinding | null | undefined,
    contributors: readonly WorkerStorageContributor[],
    proof: unknown
  ) => {
    if (
      ('runtimeTargetId' in input && input.runtimeTargetId !== target.targetId) ||
      ('deploymentId' in input && input.deploymentId !== target.deploymentId) ||
      (prior &&
        (prior.runtimeTargetId !== target.targetId || prior.deploymentId !== target.deploymentId))
    ) {
      throw new WorkerStorageBindingError(
        'revision_conflict',
        'Worker storage attachment authority changed.'
      );
    }
    return admitted.write(input, {
      attemptId,
      ...(admitted.reservation ? { reservation: admitted.reservation } : {}),
      precondition: {
        ...expectedAttempt,
        expectedTarget: {
          targetId: target.targetId,
          connectionGeneration: target.connectionGeneration,
          deploymentId: target.deploymentId,
          identityId: target.identityId,
          physicalEpoch: target.physicalEpoch,
        },
        expectedPriorRevision: prior ? prior.revision : null,
        expectedContributors: {
          proof,
          contributors: contributors.map((contributor) => ({
            contributorRef: contributor.contributorRef,
            workspaceId: contributor.workspaceId,
            responsibleUserId: contributor.responsibleUserId,
            threadId: contributor.threadId,
          })),
        },
      },
    });
  };
}

/** Captures the current selected revision off-Main on the shared NanoHost storage path. */
async function readAttachmentBinding(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  storageRef: string,
  admitted?: AdmittedWorkerStorageAttachment,
  signal?: AbortSignal
): Promise<WorkerStorageBinding> {
  if (admitted) {
    const result = await admitted.readSnapshot('nanohost.attachment-evidence', [storageRef]);
    if (result.state !== 'ready') {
      throw new OperationError(
        'operation_storage_unavailable',
        'NanoHost runtime storage is unavailable.',
        503
      );
    }
    const evidence = result.value as
      | { readonly kind: 'unsupported' }
      | {
          readonly kind: 'refused';
          readonly code: WorkerStorageBindingError['code'];
          readonly message: string;
        }
      | { readonly kind: 'ok'; readonly binding: WorkerStorageBinding | null };
    if (evidence.kind === 'unsupported') throw new TypeError('Unsupported retained record format.');
    if (evidence.kind === 'refused') {
      throw new WorkerStorageBindingError(evidence.code, evidence.message);
    }
    if (!evidence.binding) {
      throw new WorkerStorageBindingError('not_found', 'Worker storage association was not found.');
    }
    return evidence.binding;
  }
  const binding = await readWorkerStorageBindingOffMain(coreDb.dataRoot, storageRef, signal);
  if (!binding) {
    throw new WorkerStorageBindingError('not_found', 'Worker storage association was not found.');
  }
  return binding;
}

/** Creates and attaches the first Volume together with Sandbox(Allocating) in one atomic Deployment transaction. */
export async function createAndReserveWorkerStorageAttachment(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  input: Omit<
    Parameters<typeof reserveWorkerStorageAttachment>[1],
    'storageRef' | 'expectedRevision' | 'inspect'
  > & { readonly deploymentId: string; readonly storageRef?: string },
  owner?: AdmittedWorkerStorageAttachment
): Promise<WorkerStorageBinding> {
  const { authorizeContributors, sandboxAllocation, beforePublish, preparation, ...facts } = input;
  const snapshot = { ...structuredClone(facts), authorizeContributors };
  const publish = prepareAttachmentPublisher(coreDb, owner, preparation);
  const storageRef = snapshot.storageRef ?? allocateEntityId('wst');
  const now = snapshot.now ?? new Date().toISOString();
  const { workspaceId, layout } = snapshot;
  const unborn = { storageRef, workspaceId, contributors: [], attachmentGeneration: 0 };
  const allocation = allocationFor(sandboxAllocation, { ...unborn, targets: [] }, layout);
  const admitted = await admittedSelection(unborn, snapshot, now, 1);
  const runPublish = () =>
    publish(
      {
        ...admitted.input,
        sandboxAllocation: allocation,
        storageRef,
        expectedRevision: 1,
        kind: 'create-and-reserve',
      },
      null,
      admitted.contributors,
      admitted.proof
    );
  return beforePublish ? beforePublish(runPublish) : runPublish();
}

/** Publishes the V1 (Ready -> Attached) Volume transition together with Sandbox(Allocating) in one atomic transaction. */
export async function reserveWorkerStorageAttachment(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  input: WorkerStorageAudienceSelection & {
    readonly launchId: string;
    readonly now?: string;
    readonly reuseWorkSlotRef?: string;
    readonly runtimeTargetId: string;
    readonly sandboxBindingRef: string;
    readonly sandboxAllocation: SandboxVolumeAllocationInput;
    /** Asks the current Host for a storage that it had before. */
    readonly inspect: (binding: WorkerStorageBinding) => Promise<WorkerStorageOnHost>;
    readonly preparation?: Preparation;
    /** Optional critical-section wrapper around ONLY the final SQLite publication after inspect completes. */
    readonly beforePublish?: <T>(commit: () => Promise<T>) => Promise<T>;
  },
  owner?: AdmittedWorkerStorageAttachment
): Promise<WorkerStorageBinding> {
  const {
    authorizeContributors,
    sandboxAllocation,
    inspect,
    beforePublish,
    preparation,
    ...facts
  } = input;
  const snapshot = { ...structuredClone(facts), authorizeContributors };
  const publish = prepareAttachmentPublisher(coreDb, owner, preparation);
  const binding = await readAttachmentBinding(
    coreDb,
    snapshot.storageRef,
    owner,
    preparation?.signal
  );
  const now = snapshot.now ?? new Date().toISOString();
  const admitted = await admittedSelection(
    binding,
    snapshot,
    now,
    binding.attachmentGeneration + 1
  );
  const onHost = binding.hostStoreId ? await inspect(binding) : undefined;
  const allocation = allocationFor(sandboxAllocation, binding, snapshot.layout, onHost);
  const runPublish = () =>
    publish(
      { ...admitted.input, sandboxAllocation: allocation, onHost, kind: 'reserve-existing' },
      binding,
      admitted.contributors,
      admitted.proof
    );
  return beforePublish ? beforePublish(runPublish) : runPublish();
}

/** Admits a joining Worker as a contributor on an already-attached Volume without altering its reservation. */
export async function admitWorkerStorageContributor(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  input: Omit<WorkerStorageAudienceSelection, 'expectedRevision'> & {
    readonly expectedRevision?: number | undefined;
    readonly preparation?: Preparation;
    readonly now?: string;
    readonly reuseWorkSlotRef?: string;
  },
  owner?: AdmittedWorkerStorageAttachment
): Promise<WorkerStorageBinding> {
  const { authorizeContributors, expectedRevision, preparation, ...facts } = input;
  const snapshot = { ...structuredClone(facts), authorizeContributors };
  const publish = prepareAttachmentPublisher(coreDb, owner, preparation);
  const binding = await readAttachmentBinding(
    coreDb,
    snapshot.storageRef,
    owner,
    preparation?.signal
  );
  const effectiveExpectedRevision = expectedRevision ?? binding.revision;
  if (binding.revision !== effectiveExpectedRevision) {
    throw workerStorageRevisionConflict();
  }
  const now = snapshot.now ?? new Date().toISOString();
  const admitted = await admittedSelection(binding, snapshot, now, binding.attachmentGeneration);
  try {
    return await publish(
      {
        ...admitted.input,
        storageRef: binding.storageRef,
        expectedRevision: effectiveExpectedRevision,
        kind: 'admit-contributor',
      },
      binding,
      admitted.contributors,
      admitted.proof
    );
  } catch (error) {
    if (
      !(error instanceof ControlStoreWorkerError && error.commit === 'unknown') ||
      !preparation ||
      preparation.signal.aborted ||
      remainingTimeMs(preparation.deadline) <= 0
    )
      throw error;
    // The same storage worker orders this read after the posted write. Only the original
    // attachment and contributor (including its work slot) can authorize this attempt.
    const current = await readAttachmentBinding(
      coreDb,
      binding.storageRef,
      owner,
      preparation.signal
    ).catch(() => null);
    if (
      current?.state === 'attached' &&
      current.storageRef === binding.storageRef &&
      current.workspaceId === snapshot.workspaceId &&
      current.attachmentGeneration === binding.attachmentGeneration &&
      current.currentSandboxBindingRef === binding.currentSandboxBindingRef &&
      current.contributors.some(
        (one) =>
          one.contributorRef === admitted.proposed.contributorRef &&
          one.workSlotRef === admitted.proposed.workSlotRef
      )
    )
      return current;
    throw error;
  }
}

/** Publishes the exact activateWorkerStorageAttachment fact write off-Main. */
export async function activateWorkerStorageAttachment(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  input: {
    readonly attachmentGeneration: number;
    readonly expectedRevision: number;
    readonly now?: string;
    readonly sandboxBindingRef: string;
    readonly storageRef: string;
    readonly createOriginPhysicalEpoch?: string;
    readonly divertToStopping?: boolean;
    readonly idleExpiresAt?: string;
    readonly receiptDigest?: string;
    readonly targets: readonly WorkerStorageTarget[];
  },
  owner?: AdmittedWorkerStorageAttachment
): Promise<WorkerStorageBinding> {
  const snapshot = structuredClone(input);
  if (
    typeof snapshot.createOriginPhysicalEpoch !== 'string' ||
    snapshot.createOriginPhysicalEpoch.trim().length === 0
  ) {
    throw new WorkerStorageBindingError(
      'storage_fenced',
      'Worker storage activation requires the live Host physical Epoch.'
    );
  }
  const publish = prepareAttachmentPublisher(coreDb, owner);
  const prior = owner ? await readAttachmentBinding(coreDb, snapshot.storageRef, owner) : undefined;
  return publish(
    {
      ...snapshot,
      createOriginPhysicalEpoch: snapshot.createOriginPhysicalEpoch,
      targets: [...snapshot.targets],
      kind: 'activate',
    },
    prior,
    prior?.contributors ?? [],
    null
  );
}
