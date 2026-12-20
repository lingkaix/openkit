import { lstat } from 'node:fs/promises';
import { allocateEntityId } from '@openkit/protocol';
import type { OpenKitAccessTokenScope } from '@openkit/protocol/retained';
import { OperationError } from '../operation-error.js';
import { getControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import type { CoreWriteReadQueryMap } from '../storage/core-write-reads.js';
import type { CoreDb } from '../storage/db.js';
import {
  ControlStoreWorkerError,
  executeRegisteredCommitWithReadback,
  LifecycleCommitUnknownError,
  serverStoragePath,
} from '../storage/lifecycle-commit-p03.js';
import type { AdmittedNanoHostTransportStorage } from '../storage/nanohost-transport-owner.js';
import type {
  OriginalAllocationReadbackKey,
  readCommittedAllocationByCreateKey,
} from '../storage/sandbox-allocation-read.js';
import { nativeProductScope } from '../storage/workspace-file-records.js';
import type { NanoHostRuntimeTargetRecord } from './nanohost-runtime-target-records.js';
import {
  prepareWorkerStorageContributor,
  resolveWorkerStorageWorkSlotRef,
  type WorkerStorageBinding,
  WorkerStorageBindingError,
  type WorkerStorageContributor,
  type WorkerStorageSelectionInput,
  type WorkerStorageTarget,
  wipeDeletedWorkspaceVolumes,
  workerStorageSchedulerRows,
} from './worker-storage-binding-records.js';

export { wipeDeletedWorkspaceVolumes };

type WorkerStorageAttachmentCommand = Extract<
  Parameters<ReturnType<typeof getControlStoreWorkerClient>['workerStorageBinding']>[1],
  { kind: 'create-and-reserve' | 'reserve-existing' | 'admit-contributor' | 'activate' }
>;

/** The owner evaluates the local guard just before posting the closed Native CAS command. */
export type { WorkerStorageInspector } from './worker-environment-runtime-effects.js';

type StorageAudience = CoreWriteReadQueryMap['nanohost.core-workspace-storage-audience']['result'];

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
        readonly proof: StorageAudience['proof'];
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

/** Binds ordinary preparation to one original attempt and the selected Native opening. */
export interface AdmittedWorkerStorageAttachment {
  readonly attemptId: string;
  /** Required by the Create path; a binding reserved without this cannot authorize Create. */
  readonly reservation?: { readonly incarnationId: string; readonly sandboxId: string };
  readonly target: NanoHostRuntimeTargetRecord;
  readonly readSnapshot: AdmittedNanoHostTransportStorage['owner']['readSnapshot'];
  readonly write: WriteNanoHostStorageAttachment;
  /** Durable Core attempt lineage checked inside the worker deciding transaction (class a). */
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
  authorizeAttachedWorkerStorageReplacement,
  getWorkerStorageBinding,
  getWorkerStorageBindingForSandbox,
  listWorkerStorageBindings,
  resolveWorkerStorageWorkSlotRef,
  selectWorkerStorageBinding,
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

/** Opens the existing Core writer before evaluating current caller-owned authority. */
async function bindingWriter(coreDb: CoreDb) {
  const scope = nativeProductScope(coreDb.dataRoot, { kind: 'server' });
  const database = `core:${scope.path}`;
  const client = getControlStoreWorkerClient();
  await client.open({
    database,
    path: scope.path,
    dataRoot: coreDb.dataRoot,
    create: false,
    initialize: 'core',
    productOwner: scope.owner,
    contentMount: scope.contentMount,
  });
  return { client, database };
}

/** The Native writer rechecks the ordered contributor prefix and audience proof with the binding revision. */
export type WorkerStorageAudienceSelection = Omit<
  WorkerStorageSelectionInput,
  'authorizeContributor'
> & {
  readonly authorizeContributors: (
    contributors: readonly WorkerStorageContributor[]
  ) => Promise<StorageAudience>;
};

/** Reuse requires authorization for the complete ordered set, including earlier contributors. */
export async function allowsWorkerStorageAudience(
  binding: WorkerStorageBinding,
  select: WorkerStorageAudienceSelection['authorizeContributors']
) {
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

/** Keep the selection and its consulted facts together through attachment admission. */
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

/** Uses the existing pre-post authority boundary. The Native transaction still decides the CAS. */
async function prepareAttachmentPublisher(
  coreDb: CoreDb,
  admitted: AdmittedWorkerStorageAttachment | undefined
) {
  if (!admitted) {
    const { client, database } = await bindingWriter(coreDb);
    return (input: WorkerStorageAttachmentCommand) => client.workerStorageBinding(database, input);
  }
  const { target, attemptId, expectedAttempt } = admitted;
  return async (
    input: WorkerStorageAttachmentCommand,
    prior: WorkerStorageBinding | null | undefined,
    contributors: readonly WorkerStorageContributor[],
    proof: StorageAudience['proof']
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

/** Captures the current selected revision on the same reader as the attachment writer. */
async function readAttachmentBinding(
  coreDb: CoreDb,
  storageRef: string,
  admitted?: AdmittedWorkerStorageAttachment
): Promise<WorkerStorageBinding> {
  const result = admitted
    ? await admitted.readSnapshot('nanohost.attachment-evidence', [storageRef])
    : await getControlStoreWorkerClient().readNanoHostSnapshot(
        coreDb.dataRoot,
        'nanohost.attachment-evidence',
        [storageRef]
      );
  if (result.state !== 'ready')
    throw new OperationError(
      'operation_storage_unavailable',
      'NanoHost runtime storage is unavailable.',
      503
    );
  const evidence = result.value;
  if (evidence.kind === 'unsupported') throw new TypeError('Unsupported retained record format.');
  if (evidence.kind === 'refused')
    throw new WorkerStorageBindingError(evidence.code, evidence.message);
  if (!evidence.binding)
    throw new WorkerStorageBindingError('not_found', 'Worker storage association was not found.');
  return evidence.binding;
}

export interface SandboxVolumeAllocationInput {
  readonly sandboxRuntimeId: string;
  readonly sandboxBindingRef: string;
  readonly sandboxIntegrationBindingRef: string;
  readonly sandboxCompatibilityKey: string;
  readonly originPhysicalEpoch: string;
  readonly imageDigest: string;
  readonly createRequestId: string;
  readonly allocDeadlineAt: string;
  readonly maxActiveTurns: number;
}

/** Executes a coupled V1 + Sandbox(Allocating) post via off-Main P03 original-key readback (A3, 15:28Z S5). */
async function publishAllocationWithReadback(
  coreDb: CoreDb,
  post: () => Promise<WorkerStorageBinding>,
  key: OriginalAllocationReadbackKey
): Promise<WorkerStorageBinding> {
  const file = await lstat(serverStoragePath(coreDb.dataRoot, 'nanohost')).catch(() => undefined);
  const readOriginalOffMain = async (): Promise<ReturnType<
    typeof readCommittedAllocationByCreateKey
  > | null> => {
    if (!file?.isFile() || file.nlink !== 1) return null;
    const { client, database } = await bindingWriter(coreDb);
    const outcome = await client.coreJournal(database, {
      kind: 'read-original-allocation',
      ownerIdentity: `${file.dev}:${file.ino}`,
      key: {
        storageRef: key.storageRef,
        runtimeTargetId: key.runtimeTargetId,
        originPhysicalEpoch: key.originPhysicalEpoch,
        createRequestId: key.createRequestId,
        sandboxRuntimeId: key.sandboxRuntimeId,
        sandboxBindingRef: key.sandboxBindingRef,
        expectedGeneration: key.expectedGeneration,
      },
    });
    const result = outcome.result;
    return result
      ? (JSON.parse(result) as ReturnType<typeof readCommittedAllocationByCreateKey>)
      : null;
  };
  // A replay does not ask for a new reservation or a current allocation grant (off-Main read).
  let original: ReturnType<typeof readCommittedAllocationByCreateKey> | null = null;
  try {
    original = await readOriginalOffMain();
  } catch {
    // An unreadable owner is not proof of the original. Preserve normal admission for a new post.
  }
  if (original?.kind === 'committed') return original.value;
  const outcome = await executeRegisteredCommitWithReadback({
    originalKey: `create:${key.createRequestId}`,
    postRegisteredMutation: post,
    readBackByOriginalKey: async () => {
      if (!file?.isFile() || file.nlink !== 1)
        return { kind: 'unknown', holdExit: 'allocation_file_not_pinned' };
      const observed = await readOriginalOffMain();
      // An ambiguous reply alone cannot prove that the original writer drained.
      return observed?.kind === 'committed' || observed?.kind === 'unknown'
        ? observed
        : { kind: 'unknown', holdExit: 'allocation_commit_not_proved' };
    },
  });
  if (outcome.status === 'committed') {
    return outcome.committed;
  }
  if (outcome.status === 'not_committed') {
    throw new ControlStoreWorkerError('unavailable', 'not-committed');
  }
  throw new LifecycleCommitUnknownError(outcome.originalKey, outcome.reason);
}

/** Creates and attaches the first Volume together with Sandbox(Allocating) in one atomic Deployment transaction. */
export async function createAndReserveWorkerStorageAttachment(
  coreDb: CoreDb,
  input: Omit<
    Parameters<typeof reserveWorkerStorageAttachment>[1],
    'storageRef' | 'expectedRevision'
  > & { readonly deploymentId: string; readonly storageRef?: string },
  owner?: AdmittedWorkerStorageAttachment
): Promise<WorkerStorageBinding> {
  const { authorizeContributors, ...facts } = input;
  const snapshot = { ...structuredClone(facts), authorizeContributors };
  return publishAllocationWithReadback(
    coreDb,
    async () => {
      const publish = await prepareAttachmentPublisher(coreDb, owner);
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
    },
    {
      ...snapshot.sandboxAllocation,
      ...(snapshot.storageRef !== undefined ? { storageRef: snapshot.storageRef } : {}),
      runtimeTargetId: snapshot.runtimeTargetId,
      expectedGeneration: 1,
    }
  );
}

/** Publishes the V1 (Ready -> Attached) Volume transition together with Sandbox(Allocating) in one FULL transaction. */
export async function reserveWorkerStorageAttachment(
  coreDb: CoreDb,
  input: WorkerStorageAudienceSelection & {
    readonly launchId: string;
    readonly now?: string;
    readonly reuseWorkSlotRef?: string;
    readonly runtimeTargetId: string;
    readonly sandboxBindingRef: string;
    readonly sandboxAllocation: SandboxVolumeAllocationInput;
  },
  owner?: AdmittedWorkerStorageAttachment
): Promise<WorkerStorageBinding> {
  const { authorizeContributors, ...facts } = input;
  const snapshot = { ...structuredClone(facts), authorizeContributors };
  return publishAllocationWithReadback(
    coreDb,
    async () => {
      const publish = await prepareAttachmentPublisher(coreDb, owner);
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
    },
    {
      ...snapshot.sandboxAllocation,
      storageRef: snapshot.storageRef,
      runtimeTargetId: snapshot.runtimeTargetId,
    }
  );
}

/** Publishes the existing exact admitWorkerStorageContributor transition after its covering FULL acknowledgement. */
export async function admitWorkerStorageContributor(
  coreDb: CoreDb,
  input: WorkerStorageAudienceSelection & { readonly reuseWorkSlotRef?: string },
  owner?: AdmittedWorkerStorageAttachment
): Promise<WorkerStorageBinding> {
  const { authorizeContributors, ...facts } = input;
  const snapshot = { ...structuredClone(facts), authorizeContributors };
  const publish = await prepareAttachmentPublisher(coreDb, owner);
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

/** Publishes the existing exact activateWorkerStorageAttachment transition after its covering FULL acknowledgement. */
export async function activateWorkerStorageAttachment(
  coreDb: CoreDb,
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
  const publish = await prepareAttachmentPublisher(coreDb, owner);
  const prior = owner ? await readAttachmentBinding(coreDb, snapshot.storageRef, owner) : undefined;
  return publish(
    {
      ...snapshot,
      targets: [...snapshot.targets],
      kind: 'activate',
    },
    prior,
    prior?.contributors ?? [],
    null
  );
}

/** Existing Native release CAS after the owning caller establishes Sandbox cleanup. */
export type WriteNanoHostStorageRelease = (
  input: Extract<
    Parameters<ReturnType<typeof getControlStoreWorkerClient>['workerStorageBinding']>[1],
    { kind: 'release' }
  >
) => Promise<WorkerStorageBinding>;

/** Existing Native CAS for one transition after the caller's cleanup, fence or purge decision. */
export type WriteNanoHostStorageTransition = (
  input: Extract<
    Parameters<ReturnType<typeof getControlStoreWorkerClient>['workerStorageBinding']>[1],
    { kind: 'release' | 'mark-unknown' | 'purge-settle' }
  >,
  purgeAuthority?: WorkerStoragePurgeAuthority
) => Promise<WorkerStorageBinding>;

/**
 * Existing Native purge reservation. The worker owner rechecks deployment admin, workspace
 * authority, and Core Scheduler census inside its deciding commit.
 */
export type WriteNanoHostStoragePurge = (
  input: Extract<
    Parameters<ReturnType<typeof getControlStoreWorkerClient>['workerStorageBinding']>[1],
    { kind: 'purge-pending' }
  >,
  purgeAuthority?: Pick<WorkerStoragePurgeAuthority, 'actor' | 'workspaceId'>
) => Promise<WorkerStorageBinding>;

/** Publishes the existing exact releaseWorkerStorageAttachment transition after its covering FULL acknowledgement. */
export async function releaseWorkerStorageAttachment(
  coreDb: CoreDb,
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
  if (admitted) {
    // Missing cleanup proof already refuses carriage, before the Native writer can report it.
    if (!snapshot.cleanupProved)
      throw new WorkerStorageBindingError(
        'storage_fenced',
        'Worker storage cleanup is not proved.'
      );
    return admitted({ ...snapshot, kind: 'release' });
  }
  const { client, database } = await bindingWriter(coreDb);
  return client.workerStorageBinding(database, { ...snapshot, kind: 'release' });
}

/** Publishes the V3 (Attached -> Lost) Volume transition after its covering FULL acknowledgement. */
export async function markWorkerStorageAttachmentUnknown(
  coreDb: CoreDb,
  input: {
    readonly attachmentGeneration: number;
    readonly clearOccupant?: boolean;
    readonly expectedRevision: number;
    readonly hostLost?: boolean;
    readonly receiptDigest?: string;
    readonly now?: string;
    readonly sandboxBindingRef?: string | null;
    readonly storageRef: string;
  },
  admitted?: WriteNanoHostStorageTransition
): Promise<WorkerStorageBinding> {
  const snapshot = structuredClone(input);
  if (admitted) return admitted({ ...snapshot, kind: 'mark-unknown' });
  const { client, database } = await bindingWriter(coreDb);
  return client.workerStorageBinding(database, { ...snapshot, kind: 'mark-unknown' });
}

/** Publishes the existing exact markWorkerStoragePurgePending transition after its covering FULL acknowledgement. */
export async function markWorkerStoragePurgePending(
  coreDb: CoreDb,
  input: {
    readonly authorizePurge: () => boolean | Promise<boolean>;
    readonly purgeAuthority?: Pick<WorkerStoragePurgeAuthority, 'actor' | 'workspaceId'>;
    readonly deleteDeadlineAt?: string;
    readonly deleteRequestId?: string;
    readonly expectedRevision: number;
    readonly hasSurvivingReferences: () => boolean;
    readonly now?: string;
    readonly storageRef: string;
  },
  admitted?: WriteNanoHostStoragePurge
): Promise<WorkerStorageBinding> {
  const { authorizePurge, hasSurvivingReferences, purgeAuthority, ...retained } = input;
  const snapshot = { ...structuredClone(retained), authorizePurge, hasSurvivingReferences };
  const writer = admitted ?? (await bindingWriter(coreDb));
  if (!(await snapshot.authorizePurge()))
    throw new WorkerStorageBindingError(
      'authorization_denied',
      'Worker storage purge is not authorized.'
    );
  // Bind the native comparison to the state observed before the caller's absence check.
  // A Scheduler admission committed during that check must invalidate purge.
  const binding = await readAttachmentBinding(coreDb, snapshot.storageRef);
  const schedulerRows = workerStorageSchedulerRows(
    coreDb,
    snapshot.storageRef,
    binding.workspaceId
  );
  if (snapshot.hasSurvivingReferences())
    throw new WorkerStorageBindingError(
      'purge_blocked',
      'Worker storage still has an attachment or surviving reference.'
    );
  const { authorizePurge: _authorize, hasSurvivingReferences: _references, ...facts } = snapshot;
  const command = { ...facts, kind: 'purge-pending' as const, schedulerRows };
  return typeof writer === 'function'
    ? writer(command, purgeAuthority)
    : writer.client.workerStorageBinding(writer.database, command);
}

/** Publishes the existing exact settleWorkerStoragePurge transition after its covering FULL acknowledgement. */
export async function settleWorkerStoragePurge(
  coreDb: CoreDb,
  input: {
    readonly expectedRevision: number;
    readonly now?: string;
    readonly outcome: 'purged' | 'retained' | 'unknown';
    readonly storageRef: string;
    /** Worker-decided durable purge authority and expected binding state. */
    readonly purgeAuthority?: WorkerStoragePurgeAuthority;
  },
  admitted?: WriteNanoHostStorageTransition
): Promise<WorkerStorageBinding> {
  const { purgeAuthority, ...facts } = input;
  const snapshot = structuredClone(facts);
  if (admitted) return admitted({ ...snapshot, kind: 'purge-settle' }, purgeAuthority);
  if (purgeAuthority)
    throw new WorkerStorageBindingError(
      'authorization_denied',
      'Guarded purge settlement requires the admitted Native writer.'
    );
  const { client, database } = await bindingWriter(coreDb);
  return client.workerStorageBinding(database, { ...snapshot, kind: 'purge-settle' });
}
