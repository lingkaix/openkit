import { isDeepStrictEqual } from 'node:util';
import { isEntityId } from '@openkit/protocol';
import { findNamedAgentEnvironmentPackageSnapshot } from '../runtime/aep-snapshot-ledger.js';
import {
  requireSchedulerExecutionAttempt,
  type SchedulerExecutionAttemptRecord,
} from '../runtime/execution-attempt-records.js';
import {
  commitClosingSchedulerAttemptFence,
  schedulerExecutionCorrelation,
} from '../runtime/execution-attempts.js';
import type { AdmittedNanoHostAttemptRecovery } from '../runtime/nanohost-attempt-recovery.js';
import {
  createNanoHostCleanupContinuation,
  type NanoHostClaimedCleanupResult,
  type NanoHostCleanupClaim,
  NanoHostCleanupFinalWon,
  type NanoHostCleanupSelection,
  type NanoHostUndispatchedCleanupClaim,
} from '../runtime/nanohost-cleanup-continuation.js';
import {
  readCreateReceiptSubject,
  recordOriginalNanoHostInspectionNoSend,
  retainCreateEpochHold,
  retainOriginalNanoHostRetirementProof,
  retirePreGrantCreate,
} from '../runtime/nanohost-create-settlement.js';
import {
  createNanoHostEffectRequest,
  nanoHostIncarnationIdFromBackendSessionId,
  nanoHostSandboxIdFromBackendSessionId,
} from '../runtime/nanohost-effect-identity.js';
import { readNanoHostReadyBindingCleanup } from '../runtime/nanohost-harness-records.js';
import {
  getNanoHostRuntimeTarget,
  NanoHostCleanupFencePendingError,
} from '../runtime/nanohost-runtime-target-records.js';
import type { WorkerBackendSessionRecord } from '../runtime/worker-backend-session-records.js';
import type { WorkerGovernanceBackendSessionIdentity } from '../runtime/worker-governance-backend.js';
import {
  getWorkerStorageBinding,
  releaseWorkerStorageAttachment,
  type WorkerStorageInspector,
  type WriteNanoHostStorageTransition,
} from '../runtime/worker-storage-bindings.js';
import { commandInputHash } from '../storage/control-store-input.js';
import { ControlProductPreconditionError } from '../storage/control-store-product-records.js';
import type { NanoHostOwnerBinding } from '../storage/control-store-worker-client.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { hashNanoHostRecoveryObservation } from '../storage/control-store-worker-protocol.js';
import type { ControlNanoHostOrphanRetirementInput } from '../storage/core-journal-codecs.js';
import {
  inspectAcceptedNanoHostFinalInDb,
  inspectCoreNanoHostOrphanAudit,
  type NanoHostAcceptedFinalCommitment,
  type NanoHostFinalCloseDecision,
  readNanoHostFinalCloseDecision,
  verifyNanoHostCleanupSubmitPlacement,
} from '../storage/core-journal-native.js';
import { type CoreDb, openAdmittedWorkspaceReadDb } from '../storage/db.js';
import type {
  NanoHostCleanupOccurrence,
  NanoHostRetirementProof,
  NanoHostUnenqueuedTurnStart,
} from '../storage/nanohost-recovery-codecs.js';
import {
  hasExclusiveNanoHostCleanupOnly,
  type NanoHostPhysicalCleanupReceipt,
  type NanoHostRecoveryMutation,
  NanoHostRecoveryRefusal,
  prepareNanoHostCleanupOccurrence,
  readNanoHostCleanupOnly,
  readNanoHostInitialImageDecision,
  readNanoHostOrphanCleanup,
  readNanoHostPreparationOccurrence,
  readNanoHostRecoveryLease,
  readRestartUnusedNanoHostPreparation,
  readUnenqueuedNanoHostCleanup,
} from '../storage/nanohost-recovery-native.js';
import { readRetainedNanoHostSubmission } from '../storage/nanohost-submitted-lease.js';
import type { StorageResult } from '../storage/storage-owner.js';

/** The existing restart closeout owner. Its guarded read rechecks the same commitment. */
export interface BootNanoHostAcceptedFinalCloseout {
  readonly coreDb: CoreDb;
  readonly reconcileAcceptedFinalStatus: (
    session: WorkerBackendSessionRecord,
    commitment: NanoHostAcceptedFinalCommitment,
    undispatchedClaim?: NanoHostUndispatchedCleanupClaim
  ) => Promise<unknown>;
}

type RecoveryWriteResult = Awaited<ReturnType<AdmittedNanoHostAttemptRecovery['commit']>>;
type PhysicalTransition = Extract<NanoHostRecoveryMutation, { kind: 'transition' }>;
type OrphanRetirement = Extract<NanoHostRecoveryMutation, { kind: 'retire-orphan' }>;
type OrphanAudit = NonNullable<ReturnType<typeof inspectCoreNanoHostOrphanAudit>>;

/** Application-owned ports to the configured transport and admitted Core and Native writers. */
export interface BootNanoHostCleanupOwners {
  readonly inspectDetachedStorage?: WorkerStorageInspector;
  readonly isTurnExecutionActive: (turnId: string) => boolean;
  readonly cleanupClaimedBackendSession: (
    identity: WorkerGovernanceBackendSessionIdentity,
    carriage: NanoHostCleanupSelection
  ) => Promise<NanoHostClaimedCleanupResult>;
  readonly restoreClaimedCleanupResult: (
    session: WorkerBackendSessionRecord,
    occurrence: NanoHostCleanupOccurrence,
    accept: (proof: Extract<NanoHostClaimedCleanupResult, { kind: 'deleted' }>) => Promise<void>,
    observeUnknown?: () => Promise<void>
  ) => Promise<void>;
  readonly inspectIdleCleanup: (
    identity: WorkerGovernanceBackendSessionIdentity
  ) => Promise<Exclude<NanoHostClaimedCleanupResult, { kind: 'deleted' }> | null>;
  readonly commitPhysicalTransition: (
    input: PhysicalTransition,
    authorize?: () => boolean
  ) => Promise<RecoveryWriteResult>;
  readonly commitOrphanAudit: (input: ControlNanoHostOrphanRetirementInput) => Promise<void>;
  readonly commitOrphanRetirement: (
    input: OrphanRetirement,
    audit: OrphanAudit
  ) => Promise<RecoveryWriteResult>;
}

/** The original close authority and pre-claim Native observation. */
export interface BootNanoHostCleanupRequest
  extends Omit<NanoHostCleanupClaim, 'firstCommand' | 'deleteRequestId'> {
  readonly identity: WorkerGovernanceBackendSessionIdentity;
  /** Closed orphan cleanup has no final-publication decision. */
  readonly finalDecision: NanoHostFinalCloseDecision | null;
  readonly now: () => string;
}

/** The first command selected by the physical owner before the claim is posted. */
export interface BootNanoHostFirstCleanup extends BootNanoHostCleanupRequest {
  readonly firstOperation: NanoHostCleanupOccurrence['firstOperation'];
  /** Runs in the writer's existing posting hold against the original close decision. */
  readonly authorize: () => boolean;
}

type BootCleanupResult = StorageResult<
  'nanohost' | 'control-kernel',
  NanoHostPhysicalCleanupReceipt | 'delegated-final'
>;

/** Adds the claim-winner entry without granting old readers dispatch authority on a pending row. */
export interface BootNanoHostRecovery extends AdmittedNanoHostAttemptRecovery {
  /** Posts a new claim and owns its sole live continuation after the FULL ACK. */
  claimCleanup(request: BootNanoHostFirstCleanup): Promise<BootCleanupResult>;
  /** Registers a retained result receiver during Boot and returns its post-listen continuation. */
  restoreClaimResult(lease: NanoHostCleanupClaim['lease'], now: () => string): Promise<void>;
  /** Registers an original cleanup-only result without constructing a Worker submission. */
  restorePreparationResult(
    attempt: SchedulerExecutionAttemptRecord,
    now: () => string
  ): Promise<void>;
  /** Replays retained proof, or observes the original absence on a later fresh Epoch. */
  settleClaimAbsence(
    claim: Omit<BootNanoHostCleanupRequest, 'finalDecision'>,
    retainedOnly?: boolean
  ): Promise<BootCleanupResult>;
  /** Reads the existing idle result and settles its original claim without entering the dispatcher. */
  settleIdleClaimResult(
    claim: Omit<BootNanoHostCleanupRequest, 'finalDecision'>
  ): Promise<BootCleanupResult>;
}

/** A live or maintenance preparation joins this same original admitted cleanup entry. */
export async function cleanupNanoHostPreparation(
  coreDb: CoreDb,
  owner: Pick<NanoHostOwnerBinding, 'read' | 'readWorkerCompletion' | 'commitCleanupOnly'> &
    Partial<Pick<NanoHostOwnerBinding, 'readCleanupOnly' | 'withCleanupOnlyCarriage'>> & {
      readonly writeStorageTransition: WriteNanoHostStorageTransition;
    },
  attempt: SchedulerExecutionAttemptRecord,
  selectOperation: (
    identity: WorkerGovernanceBackendSessionIdentity
  ) =>
    | NanoHostCleanupOccurrence['firstOperation']
    | Promise<NanoHostCleanupOccurrence['firstOperation']>,
  dispatch: BootNanoHostCleanupOwners['cleanupClaimedBackendSession'],
  authorize: () => boolean,
  now: () => string,
  finish = false,
  readyBinding?: true,
  unenqueued?: NanoHostUnenqueuedTurnStart
): Promise<WorkerBackendSessionRecord> {
  if (attempt.terminalCause === 'restart-before-effects') {
    const observeUnused = async () => {
      if (owner.readCleanupOnly) {
        const evidence = await owner.readCleanupOnly(attempt, true);
        if (evidence.state !== 'ready')
          throw new ControlStoreWorkerError('owner-recovery-required', 'unknown');
        if (!evidence.value?.target)
          throw new NanoHostRecoveryRefusal('unused-preparation-unproved');
        return { ...evidence.value, target: evidence.value.target };
      }
      const workspace = openAdmittedWorkspaceReadDb(coreDb.dataRoot, attempt.workspaceId);
      try {
        const actual = requireSchedulerExecutionAttempt(coreDb, attempt.attemptId);
        const pkg =
          attempt.agentSessionId &&
          attempt.inputRef &&
          findNamedAgentEnvironmentPackageSnapshot(
            workspace,
            attempt.workspaceId,
            attempt.agentSessionId,
            attempt.inputRef
          )?.snapshot;
        if (!isDeepStrictEqual(actual, attempt) || !pkg)
          throw new NanoHostRecoveryRefusal('unused-preparation-unproved');
        const evidence = owner.readWorkerCompletion((sqlite) =>
          readRestartUnusedNanoHostPreparation(coreDb, sqlite, workspace, pkg, actual)
        );
        if (evidence.state !== 'ready')
          throw new ControlStoreWorkerError('owner-recovery-required', 'unknown');
        if (!evidence.value) throw new NanoHostRecoveryRefusal('unused-preparation-unproved');
        return evidence.value;
      } finally {
        workspace.sqlite.close();
      }
    };
    const before = await observeUnused();
    if (before.session.state === 'cleaned') return before.session;
    const ack = await owner.commitCleanupOnly(
      {
        attemptId: attempt.attemptId,
        observationHash: commandInputHash({
          attempt,
          session: before.session,
          proof: before.proof,
        }),
        classification: { kind: 'retire-unused' },
        target: before.target,
        observedAt: now(),
      },
      authorize
    );
    if (ack.state === 'ready' && ack.value.state === 'cleaned') return ack.value;
    const after = await observeUnused();
    if (after.session.state === 'cleaned') return after.session;
    if (ack.state === 'unavailable' && ack.reason !== 'recovery-required')
      throw new ControlStoreWorkerError('owner-recovery-required', 'unknown');
    throw new NanoHostRecoveryRefusal('unused-preparation-unproved');
  }
  const preparation = { readyBinding, unenqueued };
  const observeFixture = () => {
    const read = owner.readWorkerCompletion((sqlite) => {
      const actual = requireSchedulerExecutionAttempt(coreDb, attempt.attemptId);
      const original = readNanoHostCleanupOnly(sqlite, actual);
      const target =
        original && getNanoHostRuntimeTarget({ sqlite }, original.session.runtimeTargetId);
      if (
        !original ||
        !target ||
        !target.ready ||
        !target.freshEmpty ||
        !target.predecessorFenced ||
        !target.physicalEpoch ||
        !isDeepStrictEqual(actual, attempt) ||
        coreDb.sqlite
          .prepare(`SELECT 1 FROM scheduler_execution_attempts
          WHERE attempt_id<>? AND phase<>'closed' AND
            (turn_id=? OR agent_session_id=? OR binding_ref=?) LIMIT 1`)
          .get(attempt.attemptId, attempt.turnId, attempt.agentSessionId, attempt.bindingRef) ||
        (unenqueued
          ? !readUnenqueuedNanoHostCleanup(sqlite, actual, original, target, unenqueued)
          : !readyBinding && !hasExclusiveNanoHostCleanupOnly(sqlite, original.session))
      )
        throw new ControlProductPreconditionError();
      if (readyBinding) {
        const workspace = openAdmittedWorkspaceReadDb(coreDb.dataRoot, actual.workspaceId);
        try {
          const pkg = findNamedAgentEnvironmentPackageSnapshot(
            workspace,
            actual.workspaceId,
            original.session.agentSessionId,
            original.session.packageSnapshotId
          );
          if (
            !pkg ||
            !readNanoHostReadyBindingCleanup(
              coreDb,
              sqlite,
              workspace,
              pkg.snapshot,
              actual,
              original,
              target
            )
          )
            throw new ControlProductPreconditionError();
        } finally {
          workspace.sqlite.close();
        }
      }
      return { ...original, target };
    });
    if (read.state !== 'ready') throw new ControlProductPreconditionError();
    return read.value;
  };
  const observe = async () => {
    if (!owner.readCleanupOnly) return observeFixture();
    const read = await owner.readCleanupOnly(attempt, preparation);
    if (read.state !== 'ready' || !read.value?.target) throw new ControlProductPreconditionError();
    const { session, proof, target } = read.value;
    return { session, proof, target };
  };
  const post = (
    before: Awaited<ReturnType<typeof observe>>,
    classification: Parameters<NanoHostOwnerBinding['commitCleanupOnly']>[0]['classification'],
    observedAt = now()
  ) =>
    owner.commitCleanupOnly(
      {
        attemptId: attempt.attemptId,
        observationHash: commandInputHash({
          attempt,
          session: before.session,
          proof: before.proof,
        }),
        target: before.target,
        ...(readyBinding ? { readyBinding } : {}),
        ...(unenqueued ? { unenqueued } : {}),
        observedAt,
        classification,
      },
      authorize
    );
  const initial = await observe();
  const readNative = <Value>(read: (sqlite: CoreDb['sqlite']) => Value): Value => {
    const result = owner.readWorkerCompletion(read);
    if (result.state !== 'ready') throw new ControlProductPreconditionError();
    return result.value;
  };
  const observeCreate = async () => {
    if (!owner.readCleanupOnly)
      return readCreateReceiptSubject(coreDb, attempt, readNative, initial.target);
    const read = await owner.readCleanupOnly(attempt, { ...preparation, originalCreate: true });
    if (
      read.state !== 'ready' ||
      !read.value ||
      !isDeepStrictEqual(read.value.session, initial.session) ||
      !isDeepStrictEqual(read.value.proof, initial.proof) ||
      !isDeepStrictEqual(read.value.target, initial.target)
    )
      throw new ControlProductPreconditionError();
    const create = read.value.createProof;
    return create && { anchor: read.value.session, create, preGrant: create.preGrant };
  };
  const create = attempt.deadline === null ? await observeCreate() : null;
  if (create && initial.target.physicalEpoch !== create.create.originPhysicalEpoch) {
    await retainCreateEpochHold(coreDb, attempt, create, initial.target.physicalEpoch!);
    throw new ControlProductPreconditionError();
  }
  if (initial.proof?.physicalCleanup) {
    if (initial.proof.physicalCleanup.observedAt !== initial.session.physicalCleanedAt)
      throw new ControlProductPreconditionError();
    const { occurrence, physicalCleanup } = initial.proof;
    if (
      create &&
      occurrence?.physicalEpoch === create.create.originPhysicalEpoch &&
      occurrence.connectionGeneration === physicalCleanup.connectionGeneration &&
      physicalCleanup.physicalEpoch === create.create.originPhysicalEpoch
    ) {
      const binding =
        'binding' in create.create
          ? create.create.binding
          : readNative((sqlite) =>
              getWorkerStorageBinding({ sqlite }, { storageRef: create.create.storageRef })
            );
      const generation = create.create.generation;
      if (
        !binding ||
        binding.runtimeTargetId !== initial.session.runtimeTargetId ||
        binding.deploymentId !== initial.session.deploymentId ||
        binding.workspaceId !== attempt.workspaceId ||
        binding.attachmentGeneration < generation
      )
        throw new ControlProductPreconditionError();
      if (binding.attachmentGeneration === generation && binding.state !== 'idle') {
        if (
          binding.state !== 'attached' ||
          binding.currentSandboxBindingRef !== attempt.bindingRef ||
          binding.currentAgentSessionId !== attempt.agentSessionId ||
          binding.currentThreadId !== attempt.threadId
        )
          throw new ControlProductPreconditionError();
        await releaseWorkerStorageAttachment(
          coreDb,
          {
            attachmentGeneration: binding.attachmentGeneration,
            cleanupProved: true,
            createOriginPhysicalEpoch: create.create.originPhysicalEpoch,
            expectedRevision: binding.revision,
            sandboxBindingRef: attempt.bindingRef,
            storageRef: binding.storageRef,
          },
          owner.writeStorageTransition
        );
      }
    }
    if (!finish || initial.session.state === 'cleaned') return initial.session;
    const acknowledged = await post(initial, { kind: 'finish' });
    if (acknowledged.state !== 'ready' || acknowledged.value.state !== 'cleaned')
      throw new ControlProductPreconditionError();
    return acknowledged.value;
  }
  if (finish) throw new ControlProductPreconditionError();
  if (!readyBinding && attempt.operationId !== null && attempt.deadline === null) {
    const observedAt = now();
    const observeFixtureClassification = () => {
      const workspace = openAdmittedWorkspaceReadDb(coreDb.dataRoot, initial.session.workspaceId);
      try {
        const pkg = findNamedAgentEnvironmentPackageSnapshot(
          workspace,
          workspace.workspaceId,
          initial.session.agentSessionId,
          initial.session.packageSnapshotId
        )?.snapshot;
        if (!pkg) throw new ControlProductPreconditionError();
        const preparation = owner.readWorkerCompletion((sqlite) =>
          readNanoHostPreparationOccurrence(
            workspace,
            sqlite,
            pkg,
            attempt,
            initial.session,
            initial.target,
            initial
          )
        );
        if (preparation.state !== 'ready' || !preparation.value)
          throw new ControlProductPreconditionError();
        const occurrence = preparation.value;
        const imageDecision =
          occurrence === 'image'
            ? readNanoHostInitialImageDecision(
                workspace,
                pkg,
                attempt,
                initial.session,
                initial.target,
                observedAt
              )
            : undefined;
        return { occurrence, imageDecision };
      } finally {
        workspace.sqlite.close();
      }
    };
    const classification = owner.readCleanupOnly
      ? await owner.readCleanupOnly(attempt, { ...preparation, observedAt }).then((read) => {
          if (
            read.state !== 'ready' ||
            !read.value?.preparation ||
            !isDeepStrictEqual(read.value.session, initial.session) ||
            !isDeepStrictEqual(read.value.proof, initial.proof) ||
            !isDeepStrictEqual(read.value.target, initial.target)
          )
            throw new ControlProductPreconditionError();
          return read.value.preparation;
        })
      : observeFixtureClassification();
    const { occurrence, imageDecision: decision } = classification;
    if (occurrence === 'create-failed') {
      const acknowledged = await post(initial, { kind: 'create-failed' }, observedAt);
      if (acknowledged.state !== 'ready' || acknowledged.value.state !== 'physical-cleaned')
        throw new ControlProductPreconditionError();
      return acknowledged.value;
    }
    if (occurrence === 'image') {
      if (create?.preGrant && decision === 'result-consumed')
        await retirePreGrantCreate(
          coreDb,
          attempt,
          create,
          owner.readCleanupOnly ? undefined : readNative,
          owner.writeStorageTransition
        );
      if (decision === 'unknown-hold') throw new NanoHostRecoveryRefusal('image-outcome-unknown');
      if (!decision) throw new ControlProductPreconditionError();
      await post(initial, { kind: 'image', decision }, observedAt).catch(() => null);
      const retained = await observe();
      if (
        retained.session.state !== 'physical-cleaned' ||
        retained.proof?.imageDecision !== decision ||
        retained.proof.physicalCleanup?.observedAt !== observedAt
      )
        throw new ControlProductPreconditionError();
      return retained.session;
    }
  }
  const identity = cleanupIdentity(initial.session);
  let before = initial;
  const canClaim = ['materializing', 'materialized'].includes(initial.session.state);
  const occurrence = canClaim
    ? prepareNanoHostCleanupOccurrence(
        initial.session,
        initial.target,
        await selectOperation(identity)
      )
    : initial.proof?.occurrence;
  if (canClaim) {
    if (!occurrence) throw new ControlProductPreconditionError();
    const ack = await post(initial, { kind: 'claim', occurrence });
    if (ack.state !== 'ready') throw new ControlProductPreconditionError();
    before = await observe();
    if (
      !isDeepStrictEqual(before.session, ack.value) ||
      !isDeepStrictEqual(before.proof?.occurrence, occurrence)
    )
      throw new ControlProductPreconditionError();
  } else if (initial.target.physicalEpoch === initial.session.originPhysicalEpoch) {
    // A reopened same-Epoch claim can only settle its retained result, never issue a new command.
    throw new ControlProductPreconditionError();
  }
  const continuation =
    canClaim && occurrence
      ? createNanoHostCleanupContinuation(owner, {
          firstCommand: { kind: occurrence.firstOperation, requestId: occurrence.firstRequestId },
          deleteRequestId: occurrence.deleteRequestId,
        })
      : null;
  const assertCurrent = () => {
    if (
      !authorize() ||
      (!owner.withCleanupOnlyCarriage && !isDeepStrictEqual(observeFixture(), before))
    )
      throw new ControlProductPreconditionError();
  };
  const withAdmission = <Value>(commit: () => Value) => {
    const admit = () => {
      assertCurrent();
      if (!continuation) throw new ControlProductPreconditionError();
      return continuation.withAdmission(commit);
    };
    return owner.withCleanupOnlyCarriage
      ? owner.withCleanupOnlyCarriage(attempt, preparation, (current) => {
          if (!isDeepStrictEqual(current, before)) throw new ControlProductPreconditionError();
          return admit();
        })
      : Promise.resolve(admit());
  };
  let result: NanoHostClaimedCleanupResult;
  try {
    assertCurrent();
    result = await dispatch(identity, {
      target: before.target,
      assertCurrent,
      withAdmission,
      cleanupOnly: true,
      captureReadOnly: true,
      ...(occurrence ? { stopOccurrence: occurrence } : {}),
      admit: (command) => {
        assertCurrent();
        if (!continuation) throw new ControlProductPreconditionError();
        continuation.admit(command);
      },
    });
    if (result.kind !== 'deleted' || !continuation?.admittedDelete(result.requestId))
      throw new ControlProductPreconditionError();
  } catch (error) {
    if (canClaim && !(error instanceof ControlProductPreconditionError))
      await post(before, { kind: 'failed' }).catch(() => null);
    throw error;
  }
  const settledAt = now();
  await post(before, { kind: 'result', result }, settledAt).catch(() => null);
  const settled = await observe();
  if (
    settled.session.state !== 'physical-cleaned' ||
    settled.proof?.physicalCleanup?.observedAt !== settledAt ||
    !isDeepStrictEqual(settled.proof.occurrence, before.proof?.occurrence ?? null)
  )
    throw new ControlProductPreconditionError();
  return settled.session;
}

/** Both live dispatch and recovered absence address the same original backend. */
function cleanupIdentity(
  session: WorkerBackendSessionRecord
): WorkerGovernanceBackendSessionIdentity {
  if (session.backendKind !== 'openshell') throw new ControlProductPreconditionError();
  return {
    agentSessionId: session.agentSessionId,
    backendKind: session.backendKind,
    backendSessionId: session.backendSessionId,
    deploymentId: session.deploymentId,
    packageSnapshotId: session.packageSnapshotId,
    runtimeTargetId: session.runtimeTargetId,
    stagingDirectoryRef: session.stagingDirectoryRef,
    transientProviderInstanceId: session.transientProviderInstanceId,
  };
}

/** Uses the same acknowledged owner that fenced the RuntimeTarget before serving. */
export function bindBootNanoHostAttemptRecovery(
  owner: NanoHostOwnerBinding,
  closeout: BootNanoHostAcceptedFinalCloseout,
  cleanupOwners?: BootNanoHostCleanupOwners
): BootNanoHostRecovery {
  const hold = { state: 'unavailable', owner: 'nanohost', reason: 'recovery-required' } as const;
  const { coreDb } = closeout;

  /** Reads the saved original fence through the same owner used by the transport. */
  const readOriginalAppliedFence = (older: NanoHostCleanupOccurrence, fenceRef: string) =>
    owner.readStopObservation({
      original: {
        targetId: older.targetId,
        identityId: older.identityId,
        deploymentId: older.deploymentId,
        physicalEpoch: older.physicalEpoch,
        connectionGeneration: older.connectionGeneration,
      },
      fenceRef,
    });

  const settleCleanup = async (
    input: PhysicalTransition,
    authorize?: () => boolean
  ): Promise<BootCleanupResult> => {
    if (!cleanupOwners) return hold;
    const { target, expectedSession: session, expectedRecovery: proof } = input;
    const lease =
      input.cleanupResult?.kind === 'worker-retirement-covered'
        ? input.lease
        : readRetainedNanoHostSubmission(coreDb, input.lease.grant.attemptId)?.lease;
    if (
      !lease ||
      lease.attempt.phase === 'open' ||
      hashNanoHostRecoveryObservation({ lease, session, proof }) !==
        hashNanoHostRecoveryObservation({ lease: input.lease, session, proof })
    )
      return hold;
    // A late final can advance the Core attempt. It cannot replace this claim or its original result.
    const settled = await cleanupOwners
      .commitPhysicalTransition({ ...input, lease }, authorize)
      .catch(() => null);
    const selected = await owner.readRetirementCover(lease.grant.attemptId, {
      cleanupTarget: target,
    });
    const receipt = selected.state === 'ready' ? selected.value.cleanup : null;
    if (
      !receipt ||
      !isDeepStrictEqual(cleanupIdentity(receipt.session), cleanupIdentity(session)) ||
      !isDeepStrictEqual(receipt.occurrence, proof.cleanupOccurrence ?? null) ||
      (settled?.state === 'ready' && !isDeepStrictEqual(settled.value, receipt.session))
    )
      return hold;
    return { state: 'ready', value: { ...receipt, grant: lease.grant } };
  };

  const retireOrphan = async (input: OrphanRetirement): Promise<RecoveryWriteResult> => {
    if (!cleanupOwners || cleanupOwners.isTurnExecutionActive(input.lease.grant.turnId))
      return hold;
    const { lease, expectedSession: session, expectedRecovery: proof } = input;
    const observation = hashNanoHostRecoveryObservation({ lease, session, proof });
    const readOrphan = async () => {
      if (owner.readOrphanRetirement) {
        const read = await owner.readOrphanRetirement(lease.grant.attemptId, observation);
        return read.state === 'ready' ? read.value : null;
      }
      const read = owner.read((sqlite) =>
        readNanoHostOrphanCleanup(sqlite, input, observation, (original) =>
          verifyNanoHostCleanupSubmitPlacement(coreDb, sqlite, lease, original)
        )
      );
      const cleanup = read.state === 'ready' ? read.value : null;
      return cleanup && { cleanup, audit: inspectCoreNanoHostOrphanAudit(coreDb, cleanup) };
    };
    const observed = await readOrphan();
    if (!observed) return hold;
    let { audit } = observed;
    if (!audit) {
      // A durable original can already exist when the Core acknowledgement is lost.
      await cleanupOwners
        .commitOrphanAudit({ ...observed.cleanup, observedAt: input.observedAt })
        .catch(() => undefined);
      const recovered = await readOrphan();
      if (!recovered || !isDeepStrictEqual(recovered.cleanup, observed.cleanup)) return hold;
      audit = recovered.audit;
    }
    if (!audit || !isEntityId('aud', audit.auditEventId)) return hold;
    return cleanupOwners.commitOrphanRetirement(
      { ...input, observedAt: audit.acceptedAt },
      { ...audit, auditEventId: audit.auditEventId }
    );
  };

  const recovery = {
    owner,
    recoverUndeliveredSuccessor: owner.recoverUndeliveredSuccessor,
    close: owner.closeRecovery,
    commit: async (input, cleanup) => {
      if (input.kind === 'retire-orphan') return retireOrphan(input);
      return owner.classifyRecovery(input, cleanup);
    },
    reconcileFinal: async (lease, session) => {
      // K8b: one inspect-only join of the Native final pair with the original Core intake and receipt.
      const read = owner.readPredecessorFinal
        ? await owner.readPredecessorFinal(lease.grant.attemptId)
        : owner.read((sqlite) =>
            inspectAcceptedNanoHostFinalInDb(closeout.coreDb, sqlite, lease.grant.attemptId)
          );
      // Unavailable, missing, duplicate or contradictory proof holds with the recovery diagnostic.
      if (read.state !== 'ready' || read.value.state === 'held')
        throw new ControlProductPreconditionError();
      if (read.value.state === 'native-only') return read.value;
      await closeout.reconcileAcceptedFinalStatus(session, read.value);
      return 'closed';
    },
    cleanup: async () => hold,
    restorePreparationResult: async (attempt, now) => {
      if (!cleanupOwners) return;
      const read = await owner.readCleanupOnly(attempt);
      if (read.state !== 'ready') throw new ControlProductPreconditionError();
      const original = read.value;
      const occurrence = original?.proof?.occurrence;
      if (
        !original ||
        !occurrence ||
        original.proof?.physicalCleanup ||
        !['cleanup-pending', 'cleanup-failed'].includes(original.session.state)
      )
        return;
      await cleanupOwners.restoreClaimedCleanupResult(
        original.session,
        occurrence,
        async (result) => {
          const target = await owner.readRuntimeTargetOffMain(original.session.runtimeTargetId);
          if (target.state !== 'ready' || !target.value)
            throw new ControlProductPreconditionError();
          const observedAt = now();
          await owner
            .commitCleanupOnly(
              {
                attemptId: attempt.attemptId,
                observationHash: commandInputHash({ attempt, ...original }),
                target: target.value,
                ...(original.proof?.readyBindingProof ? { readyBinding: true as const } : {}),
                observedAt,
                classification: { kind: 'result', result },
              },
              () => !cleanupOwners.isTurnExecutionActive(attempt.turnId)
            )
            .catch(() => null);
          const receipt = await owner.readCleanupOnly(attempt);
          if (
            receipt.state !== 'ready' ||
            !receipt.value ||
            receipt.value.session.state !== 'physical-cleaned' ||
            receipt.value.proof?.physicalCleanup?.observedAt !== observedAt ||
            !isDeepStrictEqual(receipt.value.proof.occurrence, occurrence)
          )
            throw new ControlProductPreconditionError();
        }
      );
    },
    settleIdleClaimResult: async ({ lease, session, proof, target, identity }) => {
      if (
        !cleanupOwners ||
        !isDeepStrictEqual(identity, cleanupIdentity(session)) ||
        lease.attempt.phase !== 'closed'
      )
        return hold;
      if (session.state === 'physical-cleaned' || session.state === 'cleaned') {
        const read = await owner.readRetirementCover(lease.grant.attemptId, {
          cleanupTarget: target,
        });
        const receipt = read.state === 'ready' ? read.value.cleanup : null;
        return receipt && isDeepStrictEqual(receipt.session, session)
          ? { state: 'ready', value: { ...receipt, grant: lease.grant } }
          : hold;
      }
      if (!['cleanup-pending', 'cleanup-failed'].includes(session.state)) return hold;
      const cleanupResult = await cleanupOwners.inspectIdleCleanup(identity);
      if (cleanupResult?.kind !== 'idle-deleted') return hold;
      return settleCleanup({
        kind: 'transition',
        toState: 'physical-cleaned',
        lease,
        expectedSession: session,
        expectedRecovery: proof,
        target,
        observedAt: cleanupResult.observedAt,
        cleanupResult,
      });
    },
    settleClaimAbsence: async ({ lease, session, proof, target, identity, now }, retainedOnly) => {
      if (!cleanupOwners || !isDeepStrictEqual(identity, cleanupIdentity(session))) return hold;
      // The submitted member owns the Stop. Its retained creator, not its own row, owns Create.
      const original = await owner.readRetirementCover(lease.attempt.attemptId);
      if (original.state !== 'ready') return hold;
      if (
        original.value.hasCreator &&
        lease.attempt.phase === 'closing' &&
        lease.attempt.fenceRef &&
        !proof.physicalCleanup
      ) {
        if (original.value.cover)
          return settleCleanup(
            {
              kind: 'transition',
              toState: 'physical-cleaned',
              lease,
              expectedSession: session,
              expectedRecovery: proof,
              target,
              observedAt: now(),
              cleanupResult: original.value.cover,
            },
            () => !cleanupOwners.isTurnExecutionActive(lease.grant.turnId)
          );
      }
      const occurrence = proof.cleanupOccurrence;
      const committedFence = lease.attempt.phase === 'closing' ? lease.attempt.fenceRef : null;
      if (
        original.value.hasCreator &&
        lease.attempt.phase === 'closing' &&
        occurrence &&
        !proof.physicalCleanup &&
        (await recovery.restoreClaimResult(lease, now, true))
      ) {
        const selected = await owner.readRetirementCover(lease.grant.attemptId, {
          cleanupTarget: target,
        });
        const receipt = selected.state === 'ready' ? selected.value.cleanup : null;
        return receipt ? { state: 'ready', value: { ...receipt, grant: lease.grant } } : hold;
      }
      if (retainedOnly) return hold;
      if (committedFence !== null && occurrence) {
        const retainedFence = await readOriginalAppliedFence(occurrence, committedFence);
        if (retainedFence.state !== 'ready' || !retainedFence.value) return hold;
      }
      if (
        occurrence
          ? target.physicalEpoch === session.originPhysicalEpoch ||
            (proof.cleanupUnknownAt !== undefined && target.observedAt <= proof.cleanupUnknownAt)
          : lease.attempt.phase !== 'closing'
      )
        return hold;

      const readClaim = (inspectClose: boolean) =>
        owner.readCleanupAbsence({
          attemptId: lease.attempt.attemptId,
          sessionDigest: commandInputHash(session),
          recoveryDigest: commandInputHash(proof),
          target,
          inspectClose,
        });
      const inspectFencedResult = async (
        observed: NanoHostClaimedCleanupResult,
        requestId: string,
        pinnedFence: string | null,
        releaseProof?: Pick<NanoHostRetirementProof, 'createRequestId'>
      ) => {
        const current = readRetainedNanoHostSubmission(coreDb, session.attemptId)?.lease;
        if (
          observed.kind !== 'epoch-fenced' ||
          !observed.proof.writerObservation ||
          !current?.attempt.fenceRef
        )
          return hold;
        if (
          !isDeepStrictEqual(current.grant, lease.grant) ||
          (pinnedFence !== null && current.attempt.fenceRef !== pinnedFence) ||
          observed.proof.requestId !== requestId ||
          observed.proof.proofKind !== 'epoch-fenced' ||
          observed.proof.originPhysicalEpoch !== session.originPhysicalEpoch ||
          (!releaseProof &&
            (observed.proof.observingPhysicalEpoch !== target.physicalEpoch ||
              observed.observer.connectionGeneration !== target.connectionGeneration)) ||
          observed.observer.identityId !== target.identityId ||
          observed.observer.deploymentId !== target.deploymentId ||
          observed.observer.targetId !== target.targetId ||
          observed.proof.sandboxId !==
            nanoHostSandboxIdFromBackendSessionId(session.backendSessionId) ||
          observed.proof.incarnationId !==
            nanoHostIncarnationIdFromBackendSessionId(session.backendSessionId)
        )
          throw new ControlProductPreconditionError();
        const seal = {
          kind: 'sandbox.seal-stopped-ingress' as const,
          attemptId: current.attempt.attemptId,
          fenceRef: current.attempt.fenceRef,
          observingGeneration: observed.observer.connectionGeneration,
          ...(releaseProof ? { retainedReleaseProof: true as const } : {}),
          stop: observed.proof,
          timestamp: now(),
        };
        await owner.harnessLifecycle(seal);
        if (releaseProof && !cleanupOwners.isTurnExecutionActive(lease.grant.turnId)) {
          const noSendInspection = await recordOriginalNanoHostInspectionNoSend(
            coreDb.dataRoot,
            current.attempt
          );
          if (noSendInspection && !cleanupOwners.isTurnExecutionActive(lease.grant.turnId))
            await owner.harnessLifecycle({ ...seal, noSendInspection });
        }
        // A sealed Harness is not proof of completed Workspace closure or covering release.
        return hold;
      };
      const closeRead = occurrence ? null : await readClaim(true);
      const close = closeRead?.state === 'ready' ? closeRead.value?.close : null;
      if (
        !occurrence &&
        (!close || close.absence) &&
        target.physicalEpoch &&
        target.physicalEpoch !== session.originPhysicalEpoch
      ) {
        // A transient observation derives only from the submitted original. It never makes a
        // cleanup occurrence or passes a first-command capability to the transport.
        const readPin = async () => {
          if (cleanupOwners.isTurnExecutionActive(lease.grant.turnId)) return null;
          const read = await owner.readRetirementPredecessorPin({
            attemptId: lease.attempt.attemptId,
            sessionDigest: commandInputHash(session),
            recoveryDigest: commandInputHash(proof),
            target,
          });
          return read.state === 'ready' ? read.value : null;
        };
        const selected = await readPin();
        if (!selected) return hold;
        const { saved: retainedProof, ...pin } = selected;
        const assertPin = async () => {
          const latest = await readPin();
          if (!latest) throw new ControlProductPreconditionError();
          const { saved: _saved, ...current } = latest;
          if (!isDeepStrictEqual(current, pin)) throw new ControlProductPreconditionError();
        };
        if (retainedProof && retainedProof.stop.proofKind !== 'epoch-fenced') return hold;
        const observed = retainedProof
          ? {
              kind: 'epoch-fenced' as const,
              proof: { ...retainedProof.stop, proofKind: 'epoch-fenced' as const },
              observer: retainedProof.observer,
            }
          : await cleanupOwners.cleanupClaimedBackendSession(identity, {
              kind: 'transient-predecessor-inspection',
              target,
              predecessor: pin.predecessor,
              originalStorage: {
                storageRef: pin.writer.storageRef,
                scopeDigest: pin.writer.scopeDigest,
                attachmentGeneration: pin.writer.attachmentGeneration,
              },
              assertCurrent: () => {
                if (cleanupOwners.isTurnExecutionActive(lease.grant.turnId))
                  throw new ControlProductPreconditionError();
              },
              verifyCurrent: assertPin,
            });
        const requestId = createNanoHostEffectRequest(
          session,
          session.attemptId,
          'sandbox.delete',
          {
            attemptId: session.attemptId,
            sandboxId: nanoHostSandboxIdFromBackendSessionId(session.backendSessionId),
          }
        ).requestId!;
        if (
          observed.kind !== 'epoch-fenced' ||
          observed.proof.requestId !== requestId ||
          observed.proof.originPhysicalEpoch !== pin.predecessor.physicalEpoch ||
          observed.proof.originPhysicalEpoch === observed.proof.observingPhysicalEpoch ||
          observed.proof.incarnationId !== pin.claim.sandboxIncarnation ||
          observed.proof.sandboxId !==
            nanoHostSandboxIdFromBackendSessionId(session.backendSessionId) ||
          observed.observer.deploymentId !== pin.predecessor.deploymentId ||
          observed.observer.identityId !== pin.predecessor.identityId ||
          observed.observer.targetId !== pin.predecessor.targetId ||
          !isDeepStrictEqual(observed.proof.writerObservation, pin.writer)
        )
          return hold;
        const currentObserver =
          observed.observer.connectionGeneration === target.connectionGeneration &&
          observed.proof.observingPhysicalEpoch === target.physicalEpoch;
        if (!retainedProof && !currentObserver) return hold;
        const exact = {
          attemptId: session.attemptId,
          createRequestId: pin.createRequestId,
          placementDigest: pin.placementDigest,
          fenceRef: pin.fenceRef,
          claim: pin.claim,
          ...(!retainedProof || retainedProof.membership ? { membership: pin.membership } : {}),
          stop: observed.proof,
          observer: observed.observer,
        };
        if (retainedProof && !isDeepStrictEqual(retainedProof, exact)) return hold;
        await assertPin();
        await retainOriginalNanoHostRetirementProof(coreDb.dataRoot, lease.attempt, exact);
        await assertPin();
        await commitClosingSchedulerAttemptFence(
          coreDb,
          schedulerExecutionCorrelation(lease.attempt),
          exact.fenceRef
        );
        // The Native writer rereads O35 before sealing even when the original observer is gone.
        return inspectFencedResult(observed, requestId, exact.fenceRef, exact);
      }
      if (!occurrence && (!close || committedFence)) return hold;

      const assertCurrent = () => {
        if (cleanupOwners.isTurnExecutionActive(lease.grant.turnId))
          throw new ControlProductPreconditionError();
      };
      const verifyCurrent = async () => {
        assertCurrent();
        const read = await readClaim(Boolean(close));
        if (
          read.state !== 'ready' ||
          !read.value ||
          (close && !isDeepStrictEqual(read.value.close, close))
        )
          throw new ControlProductPreconditionError();
        assertCurrent();
      };
      await verifyCurrent();
      if (proof.cleanupOccurrence) {
        const observed = await cleanupOwners
          .cleanupClaimedBackendSession(identity, {
            target,
            assertCurrent,
            verifyCurrent,
            admit: () => {
              throw new ControlProductPreconditionError();
            },
            stopOccurrence: proof.cleanupOccurrence,
          })
          .catch((error: unknown) => {
            if (error instanceof NanoHostCleanupFencePendingError && !error.reasonCode) return null;
            throw error;
          });
        if (!observed) return hold;
        return inspectFencedResult(
          observed,
          proof.cleanupOccurrence.deleteRequestId,
          committedFence
        );
      }
      if (!close || close.absence) return hold;
      return settleCleanup(
        {
          lease,
          expectedSession: session,
          expectedRecovery: proof,
          kind: 'transition',
          target,
          toState: 'physical-cleaned',
          cleanupResult: {
            kind: 'harness-close',
            operationId: close.operationId,
            sequence: close.sequence,
          },
          observedAt: now(),
        },
        close ? () => !cleanupOwners.isTurnExecutionActive(lease.grant.turnId) : undefined
      );
    },
    restoreClaimResult: async (lease, now, savedOnly = false): Promise<boolean> => {
      if (!cleanupOwners || lease.attempt.phase === 'open')
        throw new ControlProductPreconditionError();
      const committedFence = lease.attempt.phase === 'closing' ? lease.attempt.fenceRef : null;
      if (committedFence !== null && !/^sha256:[0-9a-f]{64}$/.test(committedFence))
        throw new ControlProductPreconditionError();
      const retained = await owner.readRetirementCover(lease.attempt.attemptId, {
        restoreOriginal: true,
      });
      if (retained.state !== 'ready' || !retained.value.claim)
        throw new ControlProductPreconditionError();
      const { session, proof, occurrence, hasCreator } = retained.value.claim;
      if (committedFence && hasCreator) {
        const { cover, target } = retained.value;
        if (cover) {
          if (target?.ready)
            await settleCleanup(
              {
                kind: 'transition',
                toState: 'physical-cleaned',
                lease,
                expectedSession: session,
                expectedRecovery: proof,
                target,
                observedAt: now(),
                cleanupResult: cover,
              },
              () => !cleanupOwners.isTurnExecutionActive(lease.grant.turnId)
            );
          return true; // Already covered: no replacement result registration.
        }
      }
      if (committedFence) {
        const originalFence = await readOriginalAppliedFence(occurrence, committedFence);
        if (originalFence.state !== 'ready') throw new ControlProductPreconditionError();
        if (originalFence.value) return false; // The successor joins this fence at settleClaimAbsence.
      }
      const finishExactStop = async (
        exact: NanoHostRetirementProof['stop'],
        newResult: boolean
      ) => {
        if (
          !exact.writerObservation ||
          exact.proofKind !== 'exact' ||
          exact.requestId !== occurrence.deleteRequestId ||
          exact.sandboxId !== nanoHostSandboxIdFromBackendSessionId(session.backendSessionId) ||
          exact.incarnationId !==
            nanoHostIncarnationIdFromBackendSessionId(session.backendSessionId) ||
          exact.originPhysicalEpoch !== occurrence.physicalEpoch ||
          exact.observingPhysicalEpoch !== occurrence.physicalEpoch ||
          lease.attempt.phase !== 'closing' ||
          cleanupOwners.isTurnExecutionActive(lease.grant.turnId)
        )
          throw new ControlProductPreconditionError();
        const readPin = () =>
          owner.readRetirementExactPin({
            attemptId: session.attemptId,
            sessionDigest: commandInputHash(session),
            recoveryDigest: commandInputHash(proof),
            newResult,
            stop: exact,
          });
        const initial = await readPin();
        const fenceRef = commandInputHash(exact);
        if (
          initial.state !== 'ready' ||
          !initial.value ||
          !initial.value.target ||
          (committedFence !== null && committedFence !== fenceRef)
        )
          throw new ControlProductPreconditionError();
        const subject = initial.value;
        const originalProof = subject.proof;
        await retainOriginalNanoHostRetirementProof(coreDb.dataRoot, lease.attempt, originalProof);
        if (
          !isDeepStrictEqual(initial, await readPin()) ||
          cleanupOwners.isTurnExecutionActive(lease.grant.turnId)
        )
          throw new ControlProductPreconditionError();
        const fencedAttempt = await commitClosingSchedulerAttemptFence(
          coreDb,
          schedulerExecutionCorrelation(lease.attempt),
          fenceRef
        );
        await owner.harnessLifecycle({
          kind: 'sandbox.seal-stopped-ingress',
          attemptId: session.attemptId,
          fenceRef,
          observingGeneration: occurrence.connectionGeneration,
          retainedReleaseProof: true,
          stop: exact,
          timestamp: now(),
        });
        const expectedRevision = subject.expectedRevision;
        const pendingCover = await owner.readRetirementCover(session.attemptId, {
          expectedRevision,
        });
        if (pendingCover.state !== 'ready' || !pendingCover.value.requestDigest) return; // Unsettled Workspace obligations keep the original exclusion.
        // ACK the retained Delete before asking that peer for a separate read-only effect.
        if (newResult && cleanupOwners.inspectDetachedStorage) return;
        if (cleanupOwners.inspectDetachedStorage) {
          const inspection = await owner.admitRetirementInspection({
            workspaceId: session.workspaceId,
            attemptId: session.attemptId,
            expectedRevision,
            timestamp: now(),
          });
          if (inspection) {
            // Native posting authority has ended. The cover rereads the revision at use.
            await cleanupOwners
              .inspectDetachedStorage({
                binding: inspection,
                retirementInspection: inspection,
                commandRequestId: exact.incarnationId,
                authorize: () => !cleanupOwners.isTurnExecutionActive(lease.grant.turnId),
                signal: AbortSignal.timeout(2000),
              })
              .catch(() => undefined);
          }
        }
        await owner.harnessLifecycle({
          kind: 'worker-retirement.cover',
          attemptId: session.attemptId,
          expectedRevision,
          requestDigest: pendingCover.value.requestDigest,
          timestamp: now(),
        });
        const fenced = {
          ...lease,
          attempt: {
            ...lease.attempt,
            fenceRef: fencedAttempt.fenceRef,
            updatedAt: fencedAttempt.updatedAt,
          },
        };
        const covered = await owner.readRetirementCover(fencedAttempt.attemptId);
        if (covered.state !== 'ready') throw new ControlProductPreconditionError();
        const { cover, target: coveringTarget } = covered.value;
        const selectedTarget = initial.value.target;
        if (
          !cover ||
          !coveringTarget?.ready ||
          coveringTarget.targetId !== selectedTarget.targetId ||
          coveringTarget.identityId !== selectedTarget.identityId ||
          coveringTarget.deploymentId !== selectedTarget.deploymentId ||
          coveringTarget.connectionGeneration < selectedTarget.connectionGeneration
        )
          throw new ControlProductPreconditionError();
        const joined = await settleCleanup(
          {
            kind: 'transition',
            toState: 'physical-cleaned',
            lease: fenced,
            target: coveringTarget,
            expectedSession: session,
            expectedRecovery: proof,
            cleanupResult: cover,
            observedAt: now(),
          },
          () => !cleanupOwners.isTurnExecutionActive(lease.grant.turnId)
        );
        if (joined.state !== 'ready') throw new ControlProductPreconditionError();
      };
      // An occurrence without a provable physical creator can only read its legacy result.
      const { savedStop, target: savedTarget } = retained.value;
      if (savedStop?.proofKind === 'exact') {
        if (savedTarget?.ready) await finishExactStop(savedStop, false);
        return true;
      }
      if (savedOnly) return false;
      await cleanupOwners.restoreClaimedCleanupResult(
        session,
        occurrence,
        async (cleanupResult) => {
          const exact = cleanupResult.exactStop;
          if (exact || committedFence) {
            if (!exact || cleanupResult.requestId !== occurrence.deleteRequestId)
              throw new ControlProductPreconditionError();
            await finishExactStop(exact, true);
            return;
          }
          const target = await owner.readRuntimeTargetOffMain(session.runtimeTargetId);
          if (target.state !== 'ready' || !target.value)
            throw new ControlProductPreconditionError();
          const settled = await settleCleanup({
            lease,
            expectedSession: session,
            expectedRecovery: proof,
            kind: 'transition',
            target: target.value,
            toState: 'physical-cleaned',
            cleanupResult,
            observedAt: now(),
          });
          if (settled.state !== 'ready') throw new ControlProductPreconditionError();
        },
        async () => {
          if (committedFence) return; // Poll-first is not new evidence about a fenced original.
          const observedAt = now();
          const retained = await owner.readRetirementCover(session.attemptId, {
            restoreOriginal: true,
          });
          const currentLease = readRetainedNanoHostSubmission(coreDb, session.attemptId)?.lease;
          const claim = retained.state === 'ready' ? retained.value.claim : null;
          const target = retained.state === 'ready' ? retained.value.target : null;
          if (
            !currentLease ||
            !claim ||
            !target ||
            !isDeepStrictEqual(claim.occurrence, occurrence) ||
            !isDeepStrictEqual(cleanupIdentity(claim.session), cleanupIdentity(session))
          )
            throw new ControlProductPreconditionError();
          const result = await cleanupOwners.commitPhysicalTransition({
            lease: currentLease,
            target,
            expectedSession: claim.session,
            expectedRecovery: claim.proof,
            kind: 'transition',
            toState: 'cleanup-pending',
            cleanupUnknownRequestId: occurrence.deleteRequestId,
            observedAt,
          });
          if (result.state !== 'ready') throw new ControlProductPreconditionError();
        }
      );
      return false;
    },
    claimCleanup: async (input) => {
      if (!cleanupOwners) return hold;
      const { session: before, proof: beforeProof, lease, target, identity } = input;
      if (
        !isDeepStrictEqual(identity, cleanupIdentity(before)) ||
        (lease.attempt.phase === 'closing' && lease.attempt.fenceRef !== null) ||
        !['materializing', 'materialized', 'launching'].includes(before.state) ||
        beforeProof.cleanupOccurrence ||
        beforeProof.physicalCleanup
      )
        return hold;
      const attemptId = lease.grant.attemptId;
      const occurrence = prepareNanoHostCleanupOccurrence(before, target, input.firstOperation);
      const acknowledged = await cleanupOwners
        .commitPhysicalTransition(
          {
            kind: 'transition',
            toState: 'cleanup-pending',
            lease,
            expectedSession: before,
            expectedRecovery: beforeProof,
            observedAt: input.now(),
            target,
            cleanupOccurrence: occurrence,
          },
          input.authorize
        )
        .catch(() => null);
      // Only this request's FULL ACK supplies the live right. A readback cannot replace a lost ACK.
      if (
        acknowledged?.state !== 'ready' ||
        acknowledged.value.state !== 'cleanup-pending' ||
        !isDeepStrictEqual(identity, cleanupIdentity(acknowledged.value))
      )
        return hold;
      const session = acknowledged.value;
      const proof = { ...beforeProof, cleanupOccurrence: occurrence };
      const claim = {
        session,
        proof,
        lease,
        target,
        firstCommand: { kind: occurrence.firstOperation, requestId: occurrence.firstRequestId },
        deleteRequestId: occurrence.deleteRequestId,
      };
      const continuation = createNanoHostCleanupContinuation(owner, claim);
      const assertProcess = () => {
        if (cleanupOwners.isTurnExecutionActive(lease.grant.turnId))
          throw new ControlProductPreconditionError();
      };
      const acceptClaimDecision = (
        decision: 'dispatch' | NanoHostAcceptedFinalCommitment | null
      ) => {
        assertProcess();
        if (decision === 'dispatch') return;
        if (!decision) throw new ControlProductPreconditionError();
        const undispatchedClaim = continuation.withdraw(decision);
        if (!undispatchedClaim) throw new ControlProductPreconditionError();
        throw new NanoHostCleanupFinalWon(decision, undispatchedClaim);
      };
      const verifyFixtureClaim = () => {
        if (cleanupOwners.isTurnExecutionActive(lease.grant.turnId))
          throw new ControlProductPreconditionError();
        const read = owner.readWorkerCompletion((sqlite) =>
          sqlite
            .transaction(() => {
              const current = readNanoHostRecoveryLease(sqlite, lease);
              if (
                session.state !== 'cleanup-pending' ||
                proof.physicalCleanup ||
                !isDeepStrictEqual(current.session, session) ||
                !isDeepStrictEqual(current.proof, proof) ||
                !isDeepStrictEqual(
                  getNanoHostRuntimeTarget({ sqlite }, session.runtimeTargetId),
                  target
                ) ||
                !target.ready ||
                !target.freshEmpty ||
                !target.predecessorFenced ||
                !target.physicalEpoch ||
                !isEntityId('hepoch', target.physicalEpoch) ||
                target.deploymentId !== session.deploymentId ||
                Number(lease.grant.generation) > target.connectionGeneration ||
                (Number(lease.grant.generation) === target.connectionGeneration &&
                  target.physicalEpoch !== session.originPhysicalEpoch) ||
                !verifyNanoHostCleanupSubmitPlacement(coreDb, sqlite, lease, session)
              )
                return null;
              if (continuation.hasAdmittedCommand()) return 'dispatch';
              if (lease.attempt.phase === 'closed' && input.finalDecision === null)
                return 'dispatch';
              if (
                lease.attempt.phase !== 'closing' ||
                lease.attempt.fenceRef ||
                !input.finalDecision
              )
                return null;
              const final = inspectAcceptedNanoHostFinalInDb(coreDb, sqlite, attemptId);
              if (final.state === 'settled') return final;
              const decision = readNanoHostFinalCloseDecision(coreDb, sqlite, attemptId, session);
              if (
                !isDeepStrictEqual(decision, input.finalDecision) ||
                (decision.state === 'native-only' && input.now() < lease.grant.deadline)
              )
                return null;
              return 'dispatch';
            })
            .deferred()
        );
        acceptClaimDecision(read.state === 'ready' ? read.value : null);
      };
      const withClaim = owner.withCleanupCarriage
        ? <Value>(commit: () => Value) =>
            owner.withCleanupCarriage(
              {
                attemptId,
                sessionDigest: commandInputHash(session),
                recoveryDigest: commandInputHash(proof),
                target,
                finalDigest: input.finalDecision ? commandInputHash(input.finalDecision) : null,
                admittedCommand: continuation.hasAdmittedCommand(),
              },
              (decision) => {
                acceptClaimDecision(decision);
                return continuation.withAdmission(commit);
              }
            )
        : undefined;
      const withFixtureClaim = <Value>(commit: () => Value) => {
        verifyFixtureClaim();
        return Promise.resolve(continuation.withAdmission(commit));
      };
      const verifyClaim = () => (withClaim ? withClaim(() => undefined) : verifyFixtureClaim());
      const expected = { lease, expectedSession: session, expectedRecovery: proof, target };
      let result: NanoHostClaimedCleanupResult;
      try {
        await owner.afterWorkerControlAcknowledgement(verifyClaim);
        result = await cleanupOwners.cleanupClaimedBackendSession(identity, {
          target,
          admit: continuation.admit,
          assertCurrent: withClaim ? assertProcess : verifyFixtureClaim,
          withAdmission: withClaim ?? withFixtureClaim,
          captureReadOnly: input.finalDecision?.state === 'native-only',
        });
        if (
          (result.kind === 'deleted' && !continuation.admittedDelete(result.requestId)) ||
          result.kind === 'epoch-fenced'
        )
          return hold;
      } catch (error) {
        // A Core final post can be in flight at the synchronous queue guard. Read its ACK
        // before deciding, while the same unadmitted continuation can still be withdrawn.
        const winner =
          error instanceof ControlProductPreconditionError
            ? await owner.afterWorkerControlAcknowledgement(verifyClaim).then(
                () => null,
                (cause: unknown) => cause
              )
            : error;
        if (winner instanceof NanoHostCleanupFinalWon) {
          await closeout.reconcileAcceptedFinalStatus(
            session,
            winner.final,
            winner.undispatchedClaim
          );
          return { state: 'ready', value: 'delegated-final' };
        }
        if (error instanceof ControlProductPreconditionError) return hold;
        // A failed classification cannot replace the original failure or imply that cleanup succeeded.
        await cleanupOwners
          .commitPhysicalTransition({
            ...expected,
            kind: 'transition',
            toState: 'cleanup-failed',
            observedAt: input.now(),
          })
          .catch(() => undefined);
        throw error;
      }
      return settleCleanup({
        ...expected,
        kind: 'transition',
        toState: 'physical-cleaned',
        cleanupResult: result,
        observedAt: result.kind === 'idle-deleted' ? result.observedAt : input.now(),
      });
    },
  } satisfies Omit<BootNanoHostRecovery, 'restoreClaimResult'> & {
    restoreClaimResult(
      lease: NanoHostCleanupClaim['lease'],
      now: () => string,
      savedOnly?: boolean
    ): Promise<boolean>;
  };
  return {
    ...recovery,
    restoreClaimResult: async (lease, now) => {
      await recovery.restoreClaimResult(lease, now);
    },
  };
}
