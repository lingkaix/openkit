import { allocateEntityId } from '@openkit/protocol';
import type { OpenKitAccessTokenScope } from '@openkit/protocol/retained';
import { OperationError } from '../operation-error.js';
import type { CoreDb } from '../storage/db.js';
import type { AdmittedNanoHostTransportStorage } from '../storage/nanohost-transport-owner.js';
import { listWorkspaceSchedulerAdmissionsOffMain } from '../storage/scheduler-storage-ops.js';
import {
  mutateWorkerStorageBindingOffMain,
  readWorkerStorageBindingOffMain,
  type VolumeSandboxAllocationInput,
  type WorkerStorageBindingCommand,
  wipeDeletedWorkspaceVolumesOffMain,
} from '../storage/worker-storage-binding-storage-ops.js';
import type { NanoHostRuntimeTargetRecord } from './nanohost-runtime-target-records.js';
import {
  prepareWorkerStorageContributor,
  resolveWorkerStorageWorkSlotRef,
  type WorkerStorageBinding,
  WorkerStorageBindingError,
  type WorkerStorageContributor,
  type WorkerStorageSelectionInput,
  type WorkerStorageTarget,
} from './worker-storage-binding-records.js';

/** The owner evaluates the local guard just before posting the closed Volume command. */
export type { WorkerStorageInspector } from './worker-environment-runtime-effects.js';

export type SandboxVolumeAllocationInput = VolumeSandboxAllocationInput;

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

export interface WorkerStoragePurgeActor {
  readonly kind: 'local' | 'session' | 'token';
  readonly userId: string;
  readonly adminTokenId?: string | null | undefined;
  readonly tokenId?: string | undefined;
  readonly tokenScope?: OpenKitAccessTokenScope | undefined;
  readonly tokenWorkspaceIds?: readonly string[] | undefined;
}

export interface WorkerStoragePurgeAuthority {
  readonly actor: WorkerStoragePurgeActor;
  readonly workspaceId: string;
  readonly expectedBinding?: {
    readonly revision: number;
    readonly attachmentGeneration: number;
    readonly runtimeTargetId: string;
    readonly deploymentId: string;
    readonly scopeDigest: string;
    readonly layoutDigest: string;
  };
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
  getWorkerStorageBinding,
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

/** Starts per-Volume deletion (V6 hostless, V5 materialized) for a Deleted Workspace off-Main. */
export async function wipeDeletedWorkspaceVolumes(
  owner: Pick<CoreDb, 'dataRoot'>,
  input: {
    readonly workspaceId: string;
    readonly volumeRefs?: readonly string[] | undefined;
    readonly now?: string | undefined;
  }
): Promise<number> {
  return wipeDeletedWorkspaceVolumesOffMain(owner.dataRoot, input);
}

/** The off-Main writer rechecks the ordered contributor prefix and audience proof with the binding revision. */
export type WorkerStorageAudienceSelection = Omit<
  WorkerStorageSelectionInput,
  'authorizeContributor'
> & {
  readonly authorizeContributors: (
    contributors: readonly WorkerStorageContributor[]
  ) => Promise<WorkerStorageAudienceProof>;
};

/** Reuse requires authorization for the complete ordered set, including earlier contributors. */
export async function allowsWorkerStorageAudience(
  binding: WorkerStorageBinding,
  select: WorkerStorageAudienceSelection['authorizeContributors']
): Promise<boolean> {
  const { authorizedContributorRefs } = await select(binding.contributors);
  return binding.contributors.every(
    (contributor, index) => authorizedContributorRefs[index] === contributor.contributorRef
  );
}

/** An explicit reattachment to a different slot needs a new Sandbox, not a warm member. */
export function selectsResidentWorkerStorageSlot(
  binding: WorkerStorageBinding,
  selection: Parameters<typeof resolveWorkerStorageWorkSlotRef>[1]
): boolean {
  const { responsibleUserId, threadId } = selection;
  return (
    resolveWorkerStorageWorkSlotRef(binding, selection) ===
    resolveWorkerStorageWorkSlotRef(binding, { responsibleUserId, threadId })
  );
}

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

/** Uses the admitted attachment publisher or falls back to the shared off-Main storage operation. */
function prepareAttachmentPublisher(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  admitted: AdmittedWorkerStorageAttachment | undefined
) {
  if (!admitted) {
    return (input: WorkerStorageAttachmentCommand) =>
      mutateWorkerStorageBindingOffMain(coreDb.dataRoot, input);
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
  admitted?: AdmittedWorkerStorageAttachment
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
  const binding = await readWorkerStorageBindingOffMain(coreDb.dataRoot, storageRef);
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
    'storageRef' | 'expectedRevision'
  > & { readonly deploymentId: string; readonly storageRef?: string },
  owner?: AdmittedWorkerStorageAttachment
): Promise<WorkerStorageBinding> {
  const { authorizeContributors, ...facts } = input;
  const snapshot = { ...structuredClone(facts), authorizeContributors };
  const publish = prepareAttachmentPublisher(coreDb, owner);
  const storageRef = snapshot.storageRef ?? allocateEntityId('wst');
  const now = snapshot.now ?? new Date().toISOString();
  const admitted = await admittedSelection(
    {
      storageRef,
      workspaceId: snapshot.workspaceId,
      contributors: [],
      attachmentGeneration: 0,
    },
    snapshot,
    now,
    1
  );
  return publish(
    { ...admitted.input, storageRef, expectedRevision: 1, kind: 'create-and-reserve' },
    null,
    admitted.contributors,
    admitted.proof
  );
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
    readonly inspectedClean?: boolean;
  },
  owner?: AdmittedWorkerStorageAttachment
): Promise<WorkerStorageBinding> {
  const { authorizeContributors, ...facts } = input;
  const snapshot = { ...structuredClone(facts), authorizeContributors };
  const publish = prepareAttachmentPublisher(coreDb, owner);
  const binding = await readAttachmentBinding(coreDb, snapshot.storageRef, owner);
  const now = snapshot.now ?? new Date().toISOString();
  const admitted = await admittedSelection(
    binding,
    snapshot,
    now,
    binding.attachmentGeneration + 1
  );
  return publish(
    { ...admitted.input, kind: 'reserve-existing' },
    binding,
    admitted.contributors,
    admitted.proof
  );
}

/** Publishes the exact admitWorkerStorageContributor fact write off-Main. */
export async function admitWorkerStorageContributor(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  input: WorkerStorageAudienceSelection & { readonly reuseWorkSlotRef?: string },
  owner?: AdmittedWorkerStorageAttachment
): Promise<WorkerStorageBinding> {
  const { authorizeContributors, ...facts } = input;
  const snapshot = { ...structuredClone(facts), authorizeContributors };
  const publish = prepareAttachmentPublisher(coreDb, owner);
  const binding = await readAttachmentBinding(coreDb, snapshot.storageRef, owner);
  const now = new Date().toISOString();
  const admitted = await admittedSelection(binding, snapshot, now, binding.attachmentGeneration);
  return publish(
    { ...admitted.input, kind: 'admit-contributor' },
    binding,
    admitted.contributors,
    admitted.proof
  );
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

/** Admitted release writer after the owning caller establishes Sandbox cleanup. */
export type WriteNanoHostStorageRelease = (
  input: Extract<WorkerStorageBindingCommand, { kind: 'release' }>
) => Promise<WorkerStorageBinding>;

/** Admitted transition writer after the caller's cleanup, fence, or purge decision. */
export type WriteNanoHostStorageTransition = (
  input: Extract<
    WorkerStorageBindingCommand,
    { kind: 'release' | 'mark-unknown' | 'purge-settle' }
  >,
  purgeAuthority?: WorkerStoragePurgeAuthority
) => Promise<WorkerStorageBinding>;

/** Admitted purge reservation writer rechecking authority and active Scheduler census. */
export type WriteNanoHostStoragePurge = (
  input: Extract<WorkerStorageBindingCommand, { kind: 'purge-pending' }>,
  purgeAuthority?: Pick<WorkerStoragePurgeAuthority, 'actor' | 'workspaceId'>
) => Promise<WorkerStorageBinding>;

/** Publishes the V2 (Attached -> Ready) Volume transition off-Main. */
export async function releaseWorkerStorageAttachment(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  input: {
    readonly attachmentGeneration: number;
    readonly cleanupProved: boolean;
    readonly expectedRevision: number;
    readonly now?: string;
    readonly sandboxBindingRef?: string | null;
    readonly sandboxStopPending?: boolean;
    readonly receiptDigest?: string;
    readonly storageRef: string;
    readonly createOriginPhysicalEpoch?: string;
    readonly receiptStoreId?: string;
    readonly initializedTargets?: readonly WorkerStorageTarget[];
    readonly workspaceCleanupReadbackVerified?: boolean;
    readonly proofKind?: 'stopped_ack' | 'host_fence_or_watermark';
  },
  admitted?: WriteNanoHostStorageRelease
): Promise<WorkerStorageBinding> {
  const { initializedTargets, ...facts } = input;
  const snapshot = {
    ...structuredClone(facts),
    ...(initializedTargets ? { initializedTargets: structuredClone([...initializedTargets]) } : {}),
  };
  if (!snapshot.cleanupProved) {
    throw new WorkerStorageBindingError('storage_fenced', 'Worker storage cleanup is not proved.');
  }
  if (
    typeof snapshot.createOriginPhysicalEpoch !== 'string' ||
    snapshot.createOriginPhysicalEpoch.trim().length === 0 ||
    typeof snapshot.sandboxBindingRef !== 'string' ||
    snapshot.sandboxBindingRef.trim().length === 0
  ) {
    throw new WorkerStorageBindingError(
      'storage_fenced',
      'Worker storage release requires the attached Sandbox binding and live Host physical Epoch.'
    );
  }
  const command = {
    ...snapshot,
    sandboxBindingRef: snapshot.sandboxBindingRef,
    createOriginPhysicalEpoch: snapshot.createOriginPhysicalEpoch,
    kind: 'release' as const,
  };
  if (admitted) {
    return admitted(command);
  }
  return mutateWorkerStorageBindingOffMain(coreDb.dataRoot, command);
}

/** Publishes the V3/V4 (Attached/Ready -> Lost) Volume transition off-Main. */
export async function markWorkerStorageAttachmentUnknown(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  input: {
    readonly attachmentGeneration: number;
    readonly clearOccupant?: boolean;
    readonly expectedRevision: number;
    readonly hostLost?: boolean;
    readonly physicalEpoch?: string;
    readonly receiptStoreId?: string;
    readonly receiptDigest?: string;
    readonly now?: string;
    readonly sandboxBindingRef?: string | null;
    readonly storageRef: string;
  },
  admitted?: WriteNanoHostStorageTransition
): Promise<WorkerStorageBinding> {
  const snapshot = structuredClone(input);
  if (admitted) return admitted({ ...snapshot, kind: 'mark-unknown' });
  return mutateWorkerStorageBindingOffMain(coreDb.dataRoot, { ...snapshot, kind: 'mark-unknown' });
}

/** Publishes the V5/V6 Volume purge reservation transition off-Main. */
export async function markWorkerStoragePurgePending(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  input: {
    readonly authorizePurge: () => boolean | Promise<boolean>;
    readonly purgeAuthority?: Pick<WorkerStoragePurgeAuthority, 'actor' | 'workspaceId'>;
    readonly deleteDeadlineAt?: string;
    readonly deleteRequestId?: string;
    readonly expectedRevision: number;
    readonly hasSurvivingReferences: () => boolean;
    readonly hostless?: boolean;
    readonly now?: string;
    readonly storageRef: string;
  },
  admitted?: WriteNanoHostStoragePurge
): Promise<WorkerStorageBinding> {
  const { authorizePurge, hasSurvivingReferences, purgeAuthority, ...retained } = input;
  const snapshot = { ...structuredClone(retained), authorizePurge, hasSurvivingReferences };
  if (!(await snapshot.authorizePurge())) {
    throw new WorkerStorageBindingError(
      'authorization_denied',
      'Worker storage purge is not authorized.'
    );
  }
  const binding = await readAttachmentBinding(coreDb, snapshot.storageRef);
  const activeAdmissions = await listWorkspaceSchedulerAdmissionsOffMain(coreDb.dataRoot, {
    workspaceId: binding.workspaceId,
    statuses: ['queued', 'denied', 'admitted'],
  });
  const schedulerRows = activeAdmissions
    .filter(
      (entry) =>
        entry.workerStorageChoice?.kind === 'selected' &&
        entry.workerStorageChoice.storageRef === snapshot.storageRef
    )
    .map((entry) => ({
      queueEntryId: entry.queueEntryId,
      status: entry.status,
      turnId: entry.turnId,
      choice: JSON.stringify(entry.workerStorageChoice),
    }));
  if (snapshot.hasSurvivingReferences()) {
    throw new WorkerStorageBindingError(
      'purge_blocked',
      'Worker storage still has an attachment or surviving reference.'
    );
  }
  const { authorizePurge: _authorize, hasSurvivingReferences: _references, ...facts } = snapshot;
  const command = { ...facts, kind: 'purge-pending' as const, schedulerRows };
  if (admitted) {
    return admitted(command, purgeAuthority);
  }
  return mutateWorkerStorageBindingOffMain(coreDb.dataRoot, command);
}

/** Publishes the V7/V8 Volume purge settlement transition off-Main. */
export async function settleWorkerStoragePurge(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  input: {
    readonly expectedRevision: number;
    readonly now?: string;
    readonly outcome: 'purged' | 'retained' | 'unknown';
    readonly erasureProof?: {
      readonly kind: 'storage_purge_ack' | 'erasure_tombstone';
      readonly storageRef: string;
      readonly attachmentGeneration: number;
      readonly deleteRequestId: string;
      readonly physicalEpoch: string;
      readonly receiptStoreId: string;
      readonly observedAt: string;
    };
    readonly settlementRequestId?: string;
    readonly physicalEpoch?: string;
    readonly receiptStoreId?: string;
    readonly deleteRequestId?: string;
    readonly storageRef: string;
    /** Worker-decided durable purge authority and expected binding state. */
    readonly purgeAuthority?: WorkerStoragePurgeAuthority;
  },
  admitted?: WriteNanoHostStorageTransition
): Promise<WorkerStorageBinding> {
  const { purgeAuthority, ...facts } = input;
  const snapshot = structuredClone(facts);
  if (admitted) return admitted({ ...snapshot, kind: 'purge-settle' }, purgeAuthority);
  if (purgeAuthority) {
    throw new WorkerStorageBindingError(
      'authorization_denied',
      'Guarded purge settlement requires the admitted Volume writer.'
    );
  }
  return mutateWorkerStorageBindingOffMain(coreDb.dataRoot, { ...snapshot, kind: 'purge-settle' });
}
