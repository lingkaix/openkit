import { isDeepStrictEqual } from 'node:util';
import { findNamedAgentEnvironmentPackageSnapshot } from '../runtime/aep-snapshot-ledger.js';
import {
  requireSchedulerExecutionAttempt,
  type SchedulerExecutionAttemptRecord,
} from '../runtime/execution-attempts.js';
import { commandInputHash } from '../runtime/idempotent-command.js';
import type { AdmittedNanoHostAttemptRecovery } from '../runtime/nanohost-attempt-recovery.js';
import {
  createNanoHostCleanupContinuation,
  type NanoHostClaimedCleanupResult,
  type NanoHostCleanupClaim,
  type NanoHostCleanupSelection,
} from '../runtime/nanohost-cleanup-continuation.js';
import {
  readCreateReceiptSubject,
  retainCreateEpochHold,
  retirePreGrantCreate,
} from '../runtime/nanohost-create-settlement.js';
import { readNanoHostReadyBindingCleanup } from '../runtime/nanohost-harness-records.js';
import { getNanoHostRuntimeTarget } from '../runtime/nanohost-runtime-target-records.js';
import {
  readNanoHostCreatorForSession,
  type WorkerBackendSessionRecord,
} from '../runtime/worker-backend-session-records.js';
import {
  getWorkerStorageBinding,
  releaseWorkerStorageAttachment,
  type WorkerStorageInspector,
  type WriteNanoHostStorageTransition,
} from '../runtime/worker-storage-bindings.js';
import { ControlProductPreconditionError } from '../storage/control-store-product-records.js';
import type { NanoHostOwnerBinding } from '../storage/control-store-worker-client.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import type { ControlNanoHostOrphanRetirementInput } from '../storage/core-journal-codecs.js';
import type {
  inspectCoreNanoHostOrphanAudit,
  NanoHostFinalCloseDecision,
} from '../storage/core-journal-native.js';
import { type CoreDb, openAdmittedWorkspaceReadDb } from '../storage/db.js';
import type {
  NanoHostCleanupOccurrence,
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
  readNanoHostPreparationOccurrence,
  readRestartUnusedNanoHostPreparation,
  readUnenqueuedNanoHostCleanup,
} from '../storage/nanohost-recovery-native.js';
import type { StorageResult } from '../storage/storage-owner.js';

type RecoveryWriteResult = Awaited<ReturnType<AdmittedNanoHostAttemptRecovery['commit']>>;
type PhysicalTransition = Extract<NanoHostRecoveryMutation, { kind: 'transition' }>;
type OrphanRetirement = Extract<NanoHostRecoveryMutation, { kind: 'retire-orphan' }>;
type OrphanAudit = NonNullable<ReturnType<typeof inspectCoreNanoHostOrphanAudit>>;
type WorkerGovernanceBackendSessionIdentity = Parameters<
  AdmittedNanoHostAttemptRecovery['cleanup']
>[0];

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
  owner: Pick<NanoHostOwnerBinding, 'read' | 'readWorkerCompletion' | 'commitCleanupOnly'> & {
    readonly writeStorageTransition: WriteNanoHostStorageTransition;
  },
  attempt: SchedulerExecutionAttemptRecord,
  selectOperation: (
    identity: WorkerGovernanceBackendSessionIdentity
  ) => NanoHostCleanupOccurrence['firstOperation'],
  dispatch: BootNanoHostCleanupOwners['cleanupClaimedBackendSession'],
  authorize: () => boolean,
  now: () => string,
  finish = false,
  readyBinding?: true,
  unenqueued?: NanoHostUnenqueuedTurnStart
): Promise<WorkerBackendSessionRecord> {
  if (attempt.terminalCause === 'restart-before-effects') {
    const observeUnused = () => {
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
    const before = observeUnused();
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
    const after = observeUnused();
    if (after.session.state === 'cleaned') return after.session;
    if (ack.state === 'unavailable' && ack.reason !== 'recovery-required')
      throw new ControlStoreWorkerError('owner-recovery-required', 'unknown');
    throw new NanoHostRecoveryRefusal('unused-preparation-unproved');
  }
  const observe = () => {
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
  const post = (
    before: ReturnType<typeof observe>,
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
  const initial = observe();
  const readNative = <Value>(read: (sqlite: CoreDb['sqlite']) => Value): Value => {
    const result = owner.readWorkerCompletion(read);
    if (result.state !== 'ready') throw new ControlProductPreconditionError();
    return result.value;
  };
  const create =
    attempt.deadline === null
      ? readCreateReceiptSubject(coreDb, attempt, readNative, initial.target)
      : null;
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
      const binding = readNative((sqlite) =>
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
    const workspace = openAdmittedWorkspaceReadDb(coreDb.dataRoot, initial.session.workspaceId);
    const observedAt = now();
    let occurrence: ReturnType<typeof readNanoHostPreparationOccurrence>;
    let decision: ReturnType<typeof readNanoHostInitialImageDecision>;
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
      occurrence = preparation.value;
      if (occurrence === 'image')
        decision = readNanoHostInitialImageDecision(
          workspace,
          pkg,
          attempt,
          initial.session,
          initial.target,
          observedAt
        );
    } finally {
      workspace.sqlite.close();
    }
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
          readNative,
          owner.writeStorageTransition
        );
      if (decision === 'unknown-hold') throw new NanoHostRecoveryRefusal('image-outcome-unknown');
      if (!decision) throw new ControlProductPreconditionError();
      await post(initial, { kind: 'image', decision }, observedAt).catch(() => null);
      const retained = observe();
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
        readNative((sqlite) => readNanoHostCreatorForSession({ sqlite }, initial.session)),
        initial.target,
        selectOperation(identity)
      )
    : initial.proof?.occurrence;
  if (canClaim) {
    if (!occurrence) throw new ControlProductPreconditionError();
    const ack = await post(initial, { kind: 'claim', occurrence });
    if (ack.state !== 'ready') throw new ControlProductPreconditionError();
    before = observe();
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
    if (!authorize() || !isDeepStrictEqual(observe(), before))
      throw new ControlProductPreconditionError();
  };
  let result: NanoHostClaimedCleanupResult;
  try {
    assertCurrent();
    result = await dispatch(identity, {
      target: before.target,
      assertCurrent,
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
  const settled = observe();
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
