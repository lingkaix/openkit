import { isDeepStrictEqual } from 'node:util';
import { allocateEntityId } from '@openkit/protocol';
import type Database from 'better-sqlite3';
import {
  getControlStoreWorkerClient,
  type NanoHostOwnerBinding,
} from '../storage/control-store-worker-client.js';
import type { CoreDb } from '../storage/db.js';
import { requireNanoHostObservation } from '../storage/nanohost-observation.js';
import type { AdmittedNanoHostTransportStorage } from '../storage/nanohost-transport-owner.js';
import { nativeProductScope } from '../storage/workspace-file-records.js';
import {
  getNanoHostRuntimeTarget,
  type NanoHostRuntimeTargetRecord,
} from './nanohost-runtime-target-records.js';
import {
  type AuthorizeWorkerStorageContributor,
  getWorkerStorageBinding,
  getWorkerStoragePlacement,
  prepareWorkerStorageContributor,
  projectWorkerStorageReservation,
  projectWorkerStorageResult,
  type WorkerStorageBinding,
  WorkerStorageBindingError,
  type WorkerStorageContributor,
  type WorkerStoragePlacementInput,
  type WorkerStoragePlacementRecord,
  type WorkerStorageReservationAcknowledgement,
  type WorkerStorageReservationProjection,
  type WorkerStorageSelectionInput,
  type WorkerStorageTarget,
  workerStorageSchedulerRows,
} from './worker-storage-binding-records.js';

type WorkerStorageAttachmentCommand = Extract<
  Parameters<ReturnType<typeof getControlStoreWorkerClient>['workerStorageBinding']>[1],
  {
    kind:
      | 'create-and-reserve'
      | 'reserve-existing'
      | 'admit-contributor'
      | 'activate'
      | 'bind-placement-native-id';
  }
>;

/** The owner evaluates the local guard just before posting the closed Native CAS command. */
export type WriteNanoHostStorageAttachment = (
  command: WorkerStorageAttachmentCommand,
  authority: {
    readonly attemptId: string;
    readonly verifyBeforePost: (sqlite: Database.Database) => boolean;
  }
) => Promise<WorkerStorageBinding>;

/** Binds ordinary preparation to one original attempt and the selected Native opening. */
export interface AdmittedWorkerStorageAttachment {
  readonly attemptId: string;
  readonly target: NanoHostRuntimeTargetRecord;
  readonly read: AdmittedNanoHostTransportStorage['owner']['read'];
  readonly write: WriteNanoHostStorageAttachment;
  /** Native per-call provenance is required for C1; metadata-only recovery does not need this port. */
  readonly writeReservation?: NanoHostOwnerBinding['writeStorageReservation'];
  /** Gives this preparation the exact Native first-commit acknowledgement, never a read-back. */
  readonly acceptFirstReservation?: (receipt: WorkerStorageReservationAcknowledgement) => void;
  readonly authorizeContributor: AuthorizeWorkerStorageContributor;
  /** Original resolved create facts supplied by the placement owner; absence refuses v1 reservation. */
  readonly placement?: Omit<WorkerStoragePlacementInput, 'createAttemptId' | 'target'>;
  isCurrentAttempt(): boolean;
}

export {
  type AuthorizeWorkerStorageContributor,
  authorizeAttachedWorkerStorageReplacement,
  getHeldWorkerStorageParticipant,
  getWorkerStorageBinding,
  getWorkerStorageBindingForSandbox,
  getWorkerStorageParticipant,
  getWorkerStoragePlacement,
  hasOtherHeldWorkerStorageParticipants,
  listHeldWorkerStoragePlacements,
  listWorkerStorageBindings,
  resolveWorkerStorageWorkSlotRef,
  selectWorkerStorageBinding,
  type WorkerStorageBinding,
  WorkerStorageBindingError,
  type WorkerStorageContributor,
  type WorkerStorageLayout,
  type WorkerStorageParticipant,
  type WorkerStoragePlacementInput,
  type WorkerStoragePlacementRecord,
  type WorkerStorageSelectionInput,
  type WorkerStorageTarget,
  workerStorageDefaultWorkSlotRef,
  workerStorageLayoutDigest,
  workerStorageProviderAddress,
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

/** Freezes only the exact contributor identities admitted by the existing current-authority callback. */
function admittedSelection<
  T extends Omit<WorkerStorageSelectionInput, 'storageRef' | 'expectedRevision'> & {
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
  const authorizedContributorRefs: string[] = [];
  // Preserve the original first-denied predicate order without replacing its native refusal.
  for (const contributor of contributors) {
    if (!input.authorizeContributor(contributor)) break;
    authorizedContributorRefs.push(contributor.contributorRef);
  }
  const { authorizeContributor: _callback, ...facts } = input;
  return {
    contributors,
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

/** Uses the existing pre-post guard; only a Native first-commit acknowledgement grants C1 success. */
async function prepareAttachmentPublisher(
  coreDb: CoreDb,
  admitted: AdmittedWorkerStorageAttachment | undefined,
  authorizeContributor: AuthorizeWorkerStorageContributor | undefined,
  requireFirstCommit = false
) {
  if (!admitted) {
    if (requireFirstCommit)
      throw new WorkerStorageBindingError(
        'authorization_denied',
        'Original Create requires its admitted Native reservation writer.'
      );
    const { client, database } = await bindingWriter(coreDb);
    return (input: WorkerStorageAttachmentCommand) => client.workerStorageBinding(database, input);
  }
  const { target, attemptId } = admitted;
  const authorize = authorizeContributor ?? admitted.authorizeContributor;
  return async (
    input: Exclude<WorkerStorageAttachmentCommand, { kind: 'bind-placement-native-id' }>,
    prior?: WorkerStorageBinding | null,
    contributors: readonly WorkerStorageContributor[] = []
  ) => {
    let authorityRefused = false;
    try {
      const authority = {
        attemptId,
        verifyBeforePost: (sqlite: Database.Database) =>
          sqlite
            .transaction(() => {
              const owner = { sqlite };
              // Recovery is an original-key decision. A changed prior or connection cannot prove an earlier post failed.
              if (
                (input.kind === 'create-and-reserve' || input.kind === 'reserve-existing') &&
                getWorkerStoragePlacement(owner, {
                  createAttemptId: input.placement.createAttemptId,
                })
              )
                return true;
              const current = getNanoHostRuntimeTarget(owner, target.targetId);
              if (
                !current?.ready ||
                !current.freshEmpty ||
                !current.predecessorFenced ||
                current.connectionGeneration !== target.connectionGeneration ||
                current.deploymentId !== target.deploymentId ||
                current.identityId !== target.identityId ||
                current.physicalEpoch !== target.physicalEpoch ||
                ('runtimeTargetId' in input && input.runtimeTargetId !== target.targetId) ||
                ('deploymentId' in input && input.deploymentId !== target.deploymentId) ||
                (prior &&
                  (prior.runtimeTargetId !== target.targetId ||
                    prior.deploymentId !== target.deploymentId)) ||
                !admitted.isCurrentAttempt() ||
                !isDeepStrictEqual(getWorkerStorageBinding(owner, input), prior)
              )
                return false;
              authorityRefused =
                ('authorizedContributorRefs' in input &&
                  input.authorizedContributorRefs.length !== contributors.length) ||
                !contributors.every(authorize);
              return !authorityRefused;
            })
            .deferred(),
      };
      if (requireFirstCommit) {
        if (
          !admitted.writeReservation ||
          (input.kind !== 'create-and-reserve' && input.kind !== 'reserve-existing')
        )
          throw new WorkerStorageBindingError(
            'storage_fenced',
            'Original Create requires its Native first-commit acknowledgement.'
          );
        const acknowledged = await admitted.writeReservation(input, authority);
        if (acknowledged?.firstCommit !== true)
          throw new WorkerStorageBindingError(
            'storage_fenced',
            'Original Create reservation is historical or lacks first-commit provenance.'
          );
        admitted.acceptFirstReservation?.(acknowledged);
        return acknowledged.binding;
      }
      return await admitted.write(input, authority);
    } catch (error) {
      if (authorityRefused)
        throw new WorkerStorageBindingError(
          'authorization_denied',
          'Worker storage contributor is not currently authorized.'
        );
      throw error;
    }
  };
}

/** Captures the current selected revision on the same reader as the attachment writer. */
function readAttachmentBinding(
  coreDb: CoreDb,
  storageRef: string,
  admitted?: AdmittedWorkerStorageAttachment
): WorkerStorageBinding {
  const binding = requireNanoHostObservation(
    coreDb,
    (sqlite) => {
      try {
        return getWorkerStorageBinding({ sqlite }, { storageRef });
      } catch (error) {
        if (
          error instanceof WorkerStorageBindingError ||
          (error instanceof TypeError && error.message === 'Unsupported retained record format.')
        )
          return error;
        throw error;
      }
    },
    admitted?.read
  );
  if (binding instanceof Error) throw binding;
  if (!binding)
    throw new WorkerStorageBindingError('not_found', 'Worker storage association was not found.');
  return binding;
}

/** Keeps a retained origin distinct from the current admission target when recovering the original attempt. */
function originalPlacement(
  coreDb: CoreDb,
  owner: AdmittedWorkerStorageAttachment | undefined
): WorkerStoragePlacementInput {
  if (!owner?.placement || !owner.target.physicalEpoch)
    throw new WorkerStorageBindingError(
      'authorization_denied',
      'Worker storage original create handoff is required.'
    );
  const original = requireNanoHostObservation(
    coreDb,
    (sqlite) => getWorkerStoragePlacement({ sqlite }, { createAttemptId: owner.attemptId }),
    owner.read
  );
  return {
    ...structuredClone(owner.placement),
    createAttemptId: owner.attemptId,
    target: {
      identityId: owner.target.identityId,
      deploymentId: owner.target.deploymentId,
      connectionGeneration: owner.target.connectionGeneration,
      originHostEpochId: original?.originHostEpochId ?? owner.target.physicalEpoch,
    },
  };
}

/** Reads one original attempt and its exact held binding in the caller's admitted Native snapshot; metadata grants no first delivery or retry. */
export function readOriginalWorkerStorageAttachment(
  owner: Parameters<typeof getWorkerStoragePlacement>[0],
  createAttemptId: string
) {
  const placement = getWorkerStoragePlacement(owner, { createAttemptId });
  if (!placement) return null;
  const binding = getWorkerStorageBinding(owner, { storageRef: placement.storageRef });
  if (!binding || placement.releaseProofRef !== null)
    throw new WorkerStorageBindingError(
      'storage_fenced',
      'Worker storage original claim is missing or released.'
    );
  return { placement, binding, storage: projectWorkerStorageResult(binding) };
}

/** Binds inspected original-object evidence after FULL acknowledgement; read-back grants no provider effect. */
export async function bindWorkerStoragePlacementNativeId(
  coreDb: CoreDb,
  input: { readonly original: WorkerStoragePlacementRecord; readonly providerNativeId: string },
  owner: AdmittedWorkerStorageAttachment
): Promise<WorkerStoragePlacementRecord> {
  const snapshot = structuredClone(input);
  if (owner.attemptId !== snapshot.original.createAttemptId)
    throw new WorkerStorageBindingError(
      'authorization_denied',
      'Worker storage original attempt does not match.'
    );
  await owner.write(
    { kind: 'bind-placement-native-id', ...snapshot },
    {
      attemptId: snapshot.original.createAttemptId,
      verifyBeforePost: (sqlite) =>
        getWorkerStoragePlacement(
          { sqlite },
          {
            sandboxRuntimeId: snapshot.original.sandboxRuntimeId,
          }
        ) !== null,
    }
  );
  const record = requireNanoHostObservation(
    coreDb,
    (sqlite) =>
      getWorkerStoragePlacement(
        { sqlite },
        {
          sandboxRuntimeId: snapshot.original.sandboxRuntimeId,
        }
      ),
    owner.read
  );
  if (!record)
    throw new WorkerStorageBindingError(
      'not_found',
      'Worker storage original placement was not found.'
    );
  return record;
}

/** Prepares Create before Native FULL; C1 returns only for this call's first commit, while frozen metadata callers retain original-key recovery. */
export async function createAndReserveWorkerStorageAttachment(
  coreDb: CoreDb,
  input: Omit<
    Parameters<typeof reserveWorkerStorageAttachment>[1],
    'storageRef' | 'expectedRevision'
  > & { readonly deploymentId: string },
  owner?: AdmittedWorkerStorageAttachment
): Promise<WorkerStorageBinding> {
  const { authorizeContributor, prepareCreate, ...facts } = input;
  const snapshot = { ...structuredClone(facts), authorizeContributor };
  const original = owner
    ? requireNanoHostObservation(
        coreDb,
        (sqlite) => readOriginalWorkerStorageAttachment({ sqlite }, owner.attemptId),
        owner.read
      )
    : null;
  if (original && prepareCreate)
    throw new WorkerStorageBindingError(
      'storage_fenced',
      'Original Create reservation requires inspection before any new preparation.'
    );
  const publish = await prepareAttachmentPublisher(
    coreDb,
    owner,
    authorizeContributor,
    prepareCreate !== undefined
  );
  // Already frozen callers recover through A4's original-intent comparator, without another identity or preview.
  const storageRef = original?.placement.storageRef ?? allocateEntityId('wst');
  prepareCreate?.(
    projectWorkerStorageReservation(
      { storageRef, workspaceId: snapshot.workspaceId, attachmentGeneration: 0, targets: [] },
      snapshot.layout
    ).storage
  );
  const now = snapshot.now ?? new Date().toISOString();
  const admitted = admittedSelection(
    { storageRef, workspaceId: snapshot.workspaceId, contributors: [], attachmentGeneration: 0 },
    snapshot,
    now,
    1
  );
  return publish(
    {
      ...admitted.input,
      storageRef,
      expectedRevision: 1,
      kind: 'create-and-reserve',
      placement: originalPlacement(coreDb, owner),
    },
    null,
    admitted.contributors
  );
}

/** Prepares from the selected binding; only an affirmative call-local Native commit permits C1 success, never a historical readback. */
export async function reserveWorkerStorageAttachment(
  coreDb: CoreDb,
  input: WorkerStorageSelectionInput & {
    readonly agentSessionId: string;
    readonly now?: string;
    readonly reuseWorkSlotRef?: string;
    readonly runtimeTargetId: string;
    /** Synchronous Core preparation only; resolved placement facts remain mandatory at the Native boundary. */
    readonly prepareCreate?: (storage: WorkerStorageReservationProjection) => void;
  },
  owner?: AdmittedWorkerStorageAttachment
): Promise<WorkerStorageBinding> {
  const { authorizeContributor, prepareCreate, ...facts } = input;
  const snapshot = { ...structuredClone(facts), authorizeContributor };
  const original = owner
    ? requireNanoHostObservation(
        coreDb,
        (sqlite) => readOriginalWorkerStorageAttachment({ sqlite }, owner.attemptId),
        owner.read
      )
    : null;
  if (original && prepareCreate)
    throw new WorkerStorageBindingError(
      'storage_fenced',
      'Original Create reservation requires inspection before any new preparation.'
    );
  const publish = await prepareAttachmentPublisher(
    coreDb,
    owner,
    authorizeContributor,
    prepareCreate !== undefined
  );
  const binding = readAttachmentBinding(coreDb, snapshot.storageRef, owner);
  prepareCreate?.(projectWorkerStorageReservation(binding, snapshot.layout).storage);
  const now = snapshot.now ?? new Date().toISOString();
  const admitted = admittedSelection(binding, snapshot, now, binding.attachmentGeneration + 1);
  return publish(
    { ...admitted.input, kind: 'reserve-existing', placement: originalPlacement(coreDb, owner) },
    binding,
    admitted.contributors
  );
}

/** Publishes the existing exact admitWorkerStorageContributor transition after its covering FULL acknowledgement. */
export async function admitWorkerStorageContributor(
  coreDb: CoreDb,
  input: WorkerStorageSelectionInput & {
    readonly agentSessionId: string;
    readonly reuseWorkSlotRef?: string;
  },
  owner?: AdmittedWorkerStorageAttachment
): Promise<WorkerStorageBinding> {
  if (!owner)
    throw new WorkerStorageBindingError(
      'authorization_denied',
      'Worker storage participant admission requires the admitted owner.'
    );
  const { authorizeContributor, ...facts } = input;
  const snapshot = { ...structuredClone(facts), authorizeContributor };
  const publish = await prepareAttachmentPublisher(coreDb, owner, authorizeContributor);
  const binding = readAttachmentBinding(coreDb, snapshot.storageRef, owner);
  const now = new Date().toISOString();
  const admitted = admittedSelection(binding, snapshot, now, binding.attachmentGeneration);
  return publish(
    { ...admitted.input, kind: 'admit-contributor', admissionAttemptId: owner.attemptId },
    binding,
    admitted.contributors
  );
}

/** Publishes the existing exact activateWorkerStorageAttachment transition after its covering FULL acknowledgement. */
export async function activateWorkerStorageAttachment(
  coreDb: CoreDb,
  input: {
    readonly attachmentGeneration: number;
    /** Only the original Create consumer supplies this evidence; Native decides whether to promote. */
    readonly createSuccess?: NonNullable<
      Extract<WorkerStorageAttachmentCommand, { kind: 'activate' }>['createSuccess']
    >;
    readonly expectedRevision: number;
    readonly now?: string;
    readonly sandboxBindingRef: string;
    readonly storageRef: string;
    readonly targets: readonly WorkerStorageTarget[];
  },
  owner?: AdmittedWorkerStorageAttachment
): Promise<WorkerStorageBinding> {
  const snapshot = structuredClone(input);
  const publish = await prepareAttachmentPublisher(coreDb, owner, undefined);
  const prior = owner ? readAttachmentBinding(coreDb, snapshot.storageRef, owner) : undefined;
  if (owner) {
    const original = requireNanoHostObservation(
      coreDb,
      (sqlite) => getWorkerStoragePlacement({ sqlite }, { createAttemptId: owner.attemptId }),
      owner.read
    );
    if (
      !original ||
      original.releaseProofRef !== null ||
      original.storageRef !== snapshot.storageRef ||
      original.writerGeneration !== snapshot.attachmentGeneration
    ) {
      throw new WorkerStorageBindingError(
        'storage_fenced',
        'Worker storage activation does not match its original attempt.'
      );
    }
  }
  return publish(
    {
      ...snapshot,
      targets: [...snapshot.targets],
      kind: 'activate',
    },
    prior,
    prior?.contributors
  );
}

/** Existing Native release entry; ordinary cleanup alone does not establish qualified retirement. */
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
  >
) => Promise<WorkerStorageBinding>;

/**
 * Existing Native purge reservation. Under the acquired Core hold it rechecks the caller's
 * original authority, and the owner rechecks the Core Scheduler census in its commit.
 */
export type WriteNanoHostStoragePurge = (
  input: Extract<
    Parameters<ReturnType<typeof getControlStoreWorkerClient>['workerStorageBinding']>[1],
    { kind: 'purge-pending' }
  >,
  authorizePurge: () => boolean
) => Promise<WorkerStorageBinding>;

/** Sends legacy cleanup to the Native guard; positive release requires the qualified retirement handoff. */
export async function releaseWorkerStorageAttachment(
  coreDb: CoreDb,
  input: {
    readonly attachmentGeneration: number;
    readonly cleanupProved: boolean;
    readonly expectedRevision: number;
    readonly now?: string;
    readonly sandboxBindingRef?: string | null;
    readonly storageRef: string;
  },
  admitted?: WriteNanoHostStorageRelease
): Promise<WorkerStorageBinding> {
  const snapshot = structuredClone(input);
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

/** Publishes the existing exact markWorkerStorageAttachmentUnknown transition after its covering FULL acknowledgement. */
export async function markWorkerStorageAttachmentUnknown(
  coreDb: CoreDb,
  input: {
    readonly attachmentGeneration: number;
    readonly expectedRevision: number;
    readonly now?: string;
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
    readonly authorizePurge: () => boolean;
    readonly expectedRevision: number;
    readonly hasSurvivingReferences: () => boolean;
    readonly now?: string;
    readonly storageRef: string;
  },
  admitted?: WriteNanoHostStoragePurge
): Promise<WorkerStorageBinding> {
  const { authorizePurge, hasSurvivingReferences, ...retained } = input;
  const snapshot = { ...structuredClone(retained), authorizePurge, hasSurvivingReferences };
  const writer = admitted ?? (await bindingWriter(coreDb));
  if (!snapshot.authorizePurge())
    throw new WorkerStorageBindingError(
      'authorization_denied',
      'Worker storage purge is not authorized.'
    );
  // Bind the native comparison to the state observed before the caller's absence check.
  // A Scheduler admission committed during that check must invalidate purge.
  const binding = requireNanoHostObservation(coreDb, (sqlite) =>
    getWorkerStorageBinding({ sqlite }, { storageRef: snapshot.storageRef })
  );
  if (!binding)
    throw new WorkerStorageBindingError('not_found', 'Worker storage association was not found.');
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
    ? writer(command, snapshot.authorizePurge)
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
  },
  admitted?: WriteNanoHostStorageTransition
): Promise<WorkerStorageBinding> {
  const snapshot = structuredClone(input);
  if (admitted) return admitted({ ...snapshot, kind: 'purge-settle' });
  const { client, database } = await bindingWriter(coreDb);
  return client.workerStorageBinding(database, { ...snapshot, kind: 'purge-settle' });
}
