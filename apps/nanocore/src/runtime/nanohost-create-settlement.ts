import { isSealedTurnTerminal, TurnStatusSchema } from '@openkit/protocol';
import type Database from 'better-sqlite3';
import { FsStore } from '../lib/store.js';
import { readAppliedNanoHostPhysicalEpochFence } from '../storage/command-request-records.js';
import { readProduct } from '../storage/control-store-product-records.js';
import { getControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import {
  borrowAdmittedWorkspaceReadDb,
  type CoreDb,
  openAdmittedWorkspaceReadDb,
  readWorkspaceLifecycle,
  type WorkspaceDb,
} from '../storage/db.js';
import {
  readDurableOriginalCommitByKey,
  readDurableOriginalCommitByRequestId,
} from '../storage/lifecycle-commit-p03.js';
import { isSandboxReadyByBinding } from '../storage/sandbox-allocation-read.js';
import {
  findNamedAgentEnvironmentPackageSnapshot,
  findNamedAgentEnvironmentPackageSnapshotAtDataRootAsync,
} from './aep-snapshot-ledger.js';
import {
  acceptSchedulerExecutionObservation,
  listOpenSchedulerExecutionAttempts,
  markSchedulerExecutionAttemptClosing,
  requireSchedulerExecutionAttempt,
  type SchedulerExecutionAttemptRecord,
  schedulerExecutionCorrelation,
} from './execution-attempts.js';
import {
  type ControlExecutionJournalInput,
  hasGovernedWorkerTurnCleanup,
  readExecutionJournalInvocation,
  readExecutionJournalRoot,
  readRetainedExecutionJournalIntent,
} from './execution-journal.js';
import type { ExecutionJournalIntent } from './execution-step-journal.js';
import {
  createStorageReceiptMatches,
  prepareCreateJournalConsumption,
  readConsumption,
  readCreateOccurrence,
  readCreateOrReservationOccurrence,
  readCreateSettlementDecision,
} from './nanohost-create-journal.js';
import type {
  CreateReceiptOutcome,
  CreateReceiptRecoveryLookup,
  ReadCreateReceiptRecovery,
} from './nanohost-create-receipt.js';
import {
  createNanoHostInitialImageRequest,
  nanoHostIncarnationIdFromBackendSessionId,
} from './nanohost-effect-identity.js';
import {
  getWorkerBackendSession,
  readNanoHostCreatorForSession,
  readNanoHostOriginalPlacement,
} from './worker-backend-session-records.js';
import { getWorkerCheckpoint } from './worker-checkpoints.js';
import { endWorkerTurnJournalStep } from './worker-governance-turn-executor.js';
import {
  type AdmittedWorkerStorageAttachment,
  activateWorkerStorageAttachment,
  getWorkerStorageBinding,
  markWorkerStorageAttachmentUnknown,
  releaseWorkerStorageAttachment,
  type WorkerStorageBinding,
  type WriteNanoHostStorageAttachment,
  type WriteNanoHostStorageTransition,
} from './worker-storage-bindings.js';

type CreateOccurrence = NonNullable<ReturnType<typeof readCreateOccurrence>>;
type NativeRead = <Value>(read: (sqlite: Database.Database) => Value) => Value;
type CreateRecoveryStorage = {
  readonly workerStorageBinding: WriteNanoHostStorageTransition;
  readonly writeStorageAttachment: WriteNanoHostStorageAttachment;
};

/** Reads one exact Create receipt. Historical observation uses the physical creator's receipt after reuse. */
export function readCreateReceiptSubject(
  coreDb: CoreDb,
  attempt: SchedulerExecutionAttemptRecord,
  readNative: NativeRead,
  target: { readonly identityId: string; readonly targetId: string; readonly deploymentId: string },
  requireOriginalPlacement = false,
  deferPackageCheck?: DeferredCreatePackage
) {
  if (requireOriginalPlacement) {
    const creator = readNative((sqlite) => {
      const owner = { sqlite };
      const anchor = getWorkerBackendSession(owner, attempt.attemptId);
      if (
        !anchor ||
        anchor.workspaceId !== attempt.workspaceId ||
        anchor.threadId !== attempt.threadId ||
        anchor.turnId !== attempt.turnId ||
        anchor.launchId !== attempt.launchId ||
        anchor.sandboxBindingRef !== attempt.bindingRef ||
        anchor.packageSnapshotId !== attempt.inputRef
      )
        return null;
      return readNanoHostCreatorForSession(owner, anchor);
    });
    if (!creator) return null;
    if (creator.attemptId !== attempt.attemptId)
      attempt = requireSchedulerExecutionAttempt(coreDb, creator.attemptId);
  }
  const workspace = borrowAdmittedWorkspaceReadDb(coreDb.dataRoot, attempt.workspaceId);
  const anchor = readNative((sqlite) => getWorkerBackendSession({ sqlite }, attempt.attemptId));
  const placement = requireOriginalPlacement
    ? {
        generation: readWorkspaceLifecycle(coreDb.sqlite, attempt.workspaceId)?.generation,
        original: readNative((sqlite) =>
          readNanoHostOriginalPlacement({ sqlite }, `worker_backend_sessions:${attempt.attemptId}`)
        ),
      }
    : null;
  return readJournalCreateSubject(workspace, attempt, anchor, target, placement, deferPackageCheck);
}
type DeferredCreatePackage = {
  resolved?: SchedulerExecutionAttemptRecord;
  header?: {
    readonly create: NonNullable<ReturnType<typeof readCreateOccurrence>>;
    readonly anchor: NonNullable<ReturnType<typeof getWorkerBackendSession>>;
    readonly laterEffect: boolean;
  };
};

/** Verify the receipt against the selected Workspace journal and the exact physical session. */
export function readJournalCreateSubject(
  workspace: WorkspaceDb,
  attempt: SchedulerExecutionAttemptRecord,
  anchor: ReturnType<typeof getWorkerBackendSession>,
  target: { readonly identityId: string; readonly targetId: string; readonly deploymentId: string },
  placementProof: {
    readonly generation: number | null | undefined;
    readonly original: ReturnType<typeof readNanoHostOriginalPlacement>;
  } | null,
  deferPackageCheck?: DeferredCreatePackage
) {
  if (workspace.workspaceId !== attempt.workspaceId) return null;
  const create = readCreateOccurrence(workspace, attempt);
  if (!create || create.identityId !== target.identityId || create.targetId !== target.targetId)
    return null;
  if (
    !anchor ||
    anchor.workspaceId !== attempt.workspaceId ||
    anchor.threadId !== attempt.threadId ||
    anchor.turnId !== attempt.turnId ||
    anchor.launchId !== attempt.launchId ||
    anchor.sandboxBindingRef !== attempt.bindingRef ||
    anchor.packageSnapshotId !== create.packageSnapshotId ||
    anchor.deploymentId !== target.deploymentId ||
    anchor.runtimeTargetId !== target.targetId ||
    anchor.originPhysicalEpoch !== create.originPhysicalEpoch
  )
    return null;
  if (placementProof) {
    const { generation, original: placement } = placementProof;
    if (
      generation == null ||
      !placement ||
      placement.attachment.kind !== 'attached' ||
      placement.attachment.storageRef !== create.storageRef ||
      placement.attachment.attachmentGeneration !== create.generation ||
      placement.deploymentId !== target.deploymentId ||
      readCreateOrReservationOccurrence(workspace, generation, attempt, placement).create
        ?.requestId !== create.requestId
    )
      return null;
  }
  const laterEffect = workspace.sqlite
    .prepare(`
      SELECT 1 FROM control_execution_steps
      WHERE execution_id=? AND ordinal > ?
        AND json_extract(control_json,'$.attemptId')=?
        AND json_extract(control_json,'$.kind')<>'consume-receipt'
        AND json_extract(invocation_json,'$.carriage.operation') IN ('sandbox.create','bridge.open','sandbox.delete')
      LIMIT 1
    `)
    .get(create.original.ref.execution.executionId, create.ordinal, attempt.attemptId);
  if (deferPackageCheck) {
    deferPackageCheck.resolved = attempt;
    deferPackageCheck.header = { create, anchor, laterEffect: Boolean(laterEffect) };
    return null;
  }
  // A submitted Turn cannot be pre-grant. Its exact historical Create and placement
  // still prove the Stop subject without decoding its old package as a current input.
  const pkg =
    attempt.deadline === null
      ? findNamedAgentEnvironmentPackageSnapshot(
          workspace,
          workspace.workspaceId,
          anchor.launchId,
          anchor.packageSnapshotId
        )?.snapshot
      : undefined;
  const preGrant =
    !!pkg &&
    attempt.deadline === null &&
    !laterEffect &&
    (attempt.operationId === null ||
      createNanoHostInitialImageRequest(anchor, attempt.attemptId, pkg).requestId ===
        attempt.operationId);
  return {
    create,
    anchor,
    preGrant,
    sandboxId: nanoHostIncarnationIdFromBackendSessionId(anchor.backendSessionId),
  };
}

export type CreateReceiptSubject = NonNullable<ReturnType<typeof readCreateReceiptSubject>>;

/** Off-loop async variant of {@link readCreateReceiptSubject} for control-loop callers. */
export async function readCreateReceiptSubjectAsync(
  coreDb: CoreDb,
  attempt: SchedulerExecutionAttemptRecord,
  readNative: NativeRead,
  target: { readonly identityId: string; readonly targetId: string; readonly deploymentId: string },
  requireOriginalPlacement = false
): Promise<CreateReceiptSubject | null> {
  const deferred: Parameters<typeof readCreateReceiptSubject>[5] = {};
  readCreateReceiptSubject(coreDb, attempt, readNative, target, requireOriginalPlacement, deferred);
  if (!deferred.resolved || !deferred.header) return null;
  const { resolved, header } = deferred;
  const pkg =
    resolved.deadline === null
      ? (
          await findNamedAgentEnvironmentPackageSnapshotAtDataRootAsync(
            coreDb.dataRoot,
            resolved.workspaceId,
            header.anchor.launchId,
            header.anchor.packageSnapshotId
          )
        )?.snapshot
      : undefined;
  const preGrant =
    !!pkg &&
    resolved.deadline === null &&
    !header.laterEffect &&
    (resolved.operationId === null ||
      createNanoHostInitialImageRequest(header.anchor, resolved.attemptId, pkg).requestId ===
        resolved.operationId);
  return {
    create: header.create,
    anchor: header.anchor,
    preGrant,
    sandboxId: nanoHostIncarnationIdFromBackendSessionId(header.anchor.backendSessionId),
  };
}

/** Settles the original Create journal entry before any scheduler or Volume write. */
async function settleCreateJournal(
  coreDb: CoreDb,
  create: CreateOccurrence,
  outcome: CreateReceiptOutcome,
  sharedStore?: FsStore
): Promise<void> {
  const { ref } = create.original;
  if (ref.execution.owner.kind !== 'workspace')
    throw new Error('NanoHost Create journal scope conflicts.');
  const scope = { dataRoot: coreDb.dataRoot, workspaceId: ref.execution.owner.workspaceId };
  const store = sharedStore ?? new FsStore({ dataRoot: coreDb.dataRoot });
  const workspace = openAdmittedWorkspaceReadDb(scope.dataRoot, scope.workspaceId);
  let prepared: ReturnType<typeof prepareCreateJournalConsumption>;
  try {
    prepared = prepareCreateJournalConsumption(workspace, create, outcome);
  } finally {
    workspace.sqlite.close();
  }
  const { original, invocation, existing, consume, state } = prepared;
  if (invocation.state === 'intent') {
    await endWorkerTurnJournalStep(store, scope, original, state, [outcome.outcomeDigest], consume);
  } else if (invocation.state === 'unknown' && invocation.control.outputRefs.length === 0) {
    if (!existing) await store.writeWorkspaceExecutionJournalIntent(scope.workspaceId, consume);
  } else if (
    invocation.state !== state ||
    invocation.control.outputRefs[0] !== outcome.outcomeDigest
  ) {
    throw new Error('NanoHost Create receipt conflicts with its original journal entry.');
  }
  if (existing?.state !== 'completed') {
    await endWorkerTurnJournalStep(store, scope, consume, 'completed', [outcome.outcomeDigest]);
  }
}

type NativeCreateSubject = Pick<CreateReceiptSubject, 'anchor' | 'sandboxId'> & {
  readonly create: Pick<
    CreateOccurrence,
    'requestId' | 'originPhysicalEpoch' | 'storageRef' | 'generation' | 'connectionGeneration'
  >;
};

type NativeCreateSettlement = {
  readonly coreDb: CoreDb;
  readonly attemptId: string;
  readonly subject: NativeCreateSubject;
  readonly outcome: CreateReceiptOutcome;
  readonly currentPhysicalEpoch: string;
  readonly readNative: <Value>(read: (sqlite: Database.Database) => Value) => Value;
  readonly attachment?: AdmittedWorkerStorageAttachment;
  readonly transition?: WriteNanoHostStorageTransition | undefined;
  readonly recoveryStorage?: CreateRecoveryStorage;
  readonly store?: FsStore | undefined;
};

/** Settles the exact receipt on the original owners. Scope stays held on successor Epochs. */
export async function settleCreateReceipt(
  input: NativeCreateSettlement & { readonly subject: CreateReceiptSubject }
): Promise<void> {
  await settleCreateJournal(input.coreDb, input.subject.create, input.outcome, input.store);
  return applyAcknowledgedCreate(input);
}

async function applyAcknowledgedCreate(input: NativeCreateSettlement): Promise<void> {
  const { coreDb, subject, outcome, currentPhysicalEpoch, readNative } = input;
  const { create, anchor } = subject;
  const attempt = requireSchedulerExecutionAttempt(coreDb, input.attemptId);
  if (attempt.operationId !== create.requestId || attempt.phase === 'closed') return;
  const sameEpoch = currentPhysicalEpoch === create.originPhysicalEpoch;
  await acceptSchedulerExecutionObservation(coreDb, {
    ...schedulerExecutionCorrelation(attempt),
    disposition: outcome.kind === 'created' ? 'accepted' : attempt.disposition,
    execution: 'pending',
    fenceRef: null,
    outcomeRef: null,
  });
  const binding = readNative((sqlite) =>
    getWorkerStorageBinding({ sqlite }, { storageRef: create.storageRef })
  );
  if (binding?.attachmentGeneration === create.generation && binding.state === 'attached') {
    if (
      binding.workspaceId !== anchor.workspaceId ||
      binding.runtimeTargetId !== anchor.runtimeTargetId ||
      binding.deploymentId !== anchor.deploymentId ||
      binding.reservationLaunchId !== anchor.launchId ||
      binding.currentThreadId !== anchor.threadId ||
      binding.currentSandboxBindingRef !== anchor.sandboxBindingRef
    )
      throw new Error('NanoHost Create receipt Volume occupant conflicts.');
    await applyCreateStorage(input, attempt, binding, sameEpoch);
  } else if (!binding || binding.attachmentGeneration < create.generation) {
    throw new Error('NanoHost Create receipt has no original Volume reservation.');
  }
  if (!sameEpoch) await retainCreateEpochHold(coreDb, attempt, subject, currentPhysicalEpoch);
}

async function applyCreateStorage(
  input: NativeCreateSettlement,
  attempt: SchedulerExecutionAttemptRecord,
  binding: WorkerStorageBinding,
  sameEpoch: boolean
): Promise<void> {
  const { coreDb, outcome, subject, recoveryStorage } = input;
  const transition = input.transition ?? recoveryStorage?.workerStorageBinding;
  const exact = {
    attachmentGeneration: binding.attachmentGeneration,
    expectedRevision: binding.revision,
    storageRef: binding.storageRef,
  };
  const activeTargets = binding.targets
    .filter(({ active }) => active)
    .map((target) => ({ ...target, initialized: true }));
  const receiptMatches = createStorageReceiptMatches(binding, subject.sandboxId, outcome);
  if (
    !receiptMatches ||
    !sameEpoch ||
    (outcome.kind === 'effect_failed' && outcome.storageEvidence.kind === 'unusable')
  ) {
    await markWorkerStorageAttachmentUnknown(
      coreDb,
      {
        ...exact,
        hostLost: !sameEpoch,
        sandboxBindingRef: binding.currentSandboxBindingRef,
        ...(receiptMatches ? { receiptDigest: outcome.outcomeDigest } : {}),
      },
      transition
    );
  } else if (outcome.kind === 'created') {
    if (!subject.anchor.sandboxBindingRef)
      throw new Error('NanoHost Create receipt binding is unavailable.');
    const workspaceLifecycle = readWorkspaceLifecycle(coreDb.sqlite, attempt.workspaceId);
    const liveAuthorized =
      attempt.phase === 'open' &&
      attempt.terminalCause === null &&
      workspaceLifecycle?.state === 'active';
    const activation = {
      ...exact,
      sandboxBindingRef: subject.anchor.sandboxBindingRef,
      targets: activeTargets,
      createOriginPhysicalEpoch: subject.create.originPhysicalEpoch,
      receiptDigest: outcome.outcomeDigest,
      ...(liveAuthorized ? {} : { divertToStopping: true }),
    };
    if (recoveryStorage) {
      await recoveryStorage.writeStorageAttachment(
        { ...activation, kind: 'activate' },
        {
          attemptId: input.attemptId,
          precondition: {
            expectedAttemptOperationId: subject.create.requestId,
            expectedAttemptBindingRef: activation.sandboxBindingRef,
            expectedPriorRevision: exact.expectedRevision,
            expectedAttachmentGeneration: exact.attachmentGeneration,
            expectedSandboxBindingRef: activation.sandboxBindingRef,
          },
        }
      );
    } else await activateWorkerStorageAttachment(coreDb, activation, input.attachment);
  } else {
    // A6: Same-Epoch Create failure without StoppedAck transitions Sandbox to Stopping (S2)
    // and keeps Volume attached until authenticated DestroySandbox/StoppedAck settles S12 + V2.
    await releaseWorkerStorageAttachment(
      coreDb,
      {
        ...exact,
        cleanupProved: true,
        createOriginPhysicalEpoch: subject.create.originPhysicalEpoch,
        sandboxBindingRef: binding.currentSandboxBindingRef,
        sandboxStopPending: true,
        receiptDigest: outcome.outcomeDigest,
        ...(outcome.storageEvidence.kind === 'detached_available'
          ? { initializedTargets: activeTargets }
          : {}),
      },
      transition
    );
  }
}

/** Records the exact physical fence when available while preserving the covering-release hold. */
export async function retainCreateEpochHold(
  coreDb: CoreDb,
  attempt: SchedulerExecutionAttemptRecord,
  subject: NativeCreateSubject,
  currentPhysicalEpoch: string
): Promise<void> {
  if (currentPhysicalEpoch === subject.create.originPhysicalEpoch || attempt.phase === 'closed')
    return;
  if (attempt.phase === 'open') {
    await markSchedulerExecutionAttemptClosing(coreDb, {
      attemptId: attempt.attemptId,
      cause: 'turn-start-failed',
    });
  }
  const { deploymentId, runtimeTargetId, originPhysicalEpoch } = subject.anchor;
  const current = requireSchedulerExecutionAttempt(coreDb, attempt.attemptId);
  if (
    current.phase !== 'closing' ||
    !current.operationId ||
    current.operationId !== attempt.operationId ||
    current.bindingRef !== attempt.bindingRef
  )
    return;
  const fence = readAppliedNanoHostPhysicalEpochFence(
    coreDb,
    {
      deploymentId,
      runtimeTargetId,
      physicalEpoch: originPhysicalEpoch,
      minimumGeneration: subject.create.connectionGeneration,
    },
    current.fenceRef
  );
  if (!fence) return;
  const recordedFence = await acceptSchedulerExecutionObservation(coreDb, {
    ...schedulerExecutionCorrelation(current),
    disposition: current.disposition,
    execution: 'unknown',
    fenceRef: fence.receipt.receiptDigest,
    outcomeRef: null,
  });
  if (recordedFence?.fenceRef !== fence.receipt.receiptDigest)
    throw new Error('NanoHost Create attempt fence could not be read back.');
}

/** Resolves a retired key only from the exact consumed receipt or governed cleanup. */
function hasRetainedCreateDisposition(
  workspace: WorkspaceDb,
  occurrence: CreateOccurrence['original'],
  coreFenceRef: string | null
): boolean {
  return (
    readCreateSettlementDecision(workspace, occurrence) !== null ||
    (coreFenceRef !== null &&
      occurrence.state === 'unknown' &&
      occurrence.control.outputRefs.length === 0 &&
      !readConsumption(workspace, readRetainedExecutionJournalIntent(workspace, occurrence.ref)) &&
      hasGovernedWorkerTurnCleanup(workspace, occurrence.ref, coreFenceRef))
  );
}

/** Holds a granted occurrence without promoting absence or retirement to an effect outcome. */
async function holdUnprovedCreate(
  coreDb: CoreDb,
  attempt: SchedulerExecutionAttemptRecord,
  subject: CreateReceiptSubject,
  currentPhysicalEpoch: string,
  status: Parameters<CreateReceiptRecoveryLookup['hold']>[0]
): Promise<void> {
  const { ref } = subject.create.original;
  const current = requireSchedulerExecutionAttempt(coreDb, attempt.attemptId);
  if (current.phase === 'closed' || current.operationId !== subject.create.requestId) return;
  const workspace = openAdmittedWorkspaceReadDb(coreDb.dataRoot, attempt.workspaceId);
  let undecided: ExecutionJournalIntent | undefined;
  try {
    const original = readExecutionJournalInvocation(workspace, ref);
    if (status === 'retired' && hasRetainedCreateDisposition(workspace, original, current.fenceRef))
      return;
    if (
      original.state === 'intent' &&
      readExecutionJournalRoot(workspace, ref.execution).phase !== 'closed'
    )
      undecided = readRetainedExecutionJournalIntent(workspace, ref);
  } finally {
    workspace.sqlite.close();
  }
  if (undecided)
    await endWorkerTurnJournalStep(
      new FsStore({ dataRoot: coreDb.dataRoot }),
      { dataRoot: coreDb.dataRoot, workspaceId: attempt.workspaceId },
      undecided,
      'unknown'
    );
  await retainCreateEpochHold(coreDb, current, subject, currentPhysicalEpoch);
}

/** Reads an exact closed disposition before acknowledging retirement of a retained key. */
export function mayRetireCreateReceipt(
  coreDb: CoreDb,
  attempt: SchedulerExecutionAttemptRecord,
  subject: CreateReceiptSubject,
  readNative: <Value>(read: (sqlite: Database.Database) => Value) => Value
): boolean {
  if (attempt.phase !== 'closed' || subject.anchor.state !== 'cleaned') return false;
  const workspace = openAdmittedWorkspaceReadDb(coreDb.dataRoot, attempt.workspaceId);
  try {
    const occurrence = subject.create.original;
    const owner = occurrence.ref.execution.owner;
    const root = readExecutionJournalRoot(workspace, occurrence.ref.execution);
    const status = TurnStatusSchema.safeParse(
      readProduct(workspace.sqlite, owner, 'turn', attempt.turnId)?.record.status
    );
    if (
      root.phase !== 'closed' ||
      !status.success ||
      !isSealedTurnTerminal(status.data) ||
      getWorkerCheckpoint(workspace, attempt.workspaceId, attempt.threadId, attempt.turnId)
    )
      return false;
    if (!hasRetainedCreateDisposition(workspace, occurrence, attempt.fenceRef)) return false;
    const binding = readNative((sqlite) =>
      getWorkerStorageBinding({ sqlite }, { storageRef: subject.create.storageRef })
    );
    return (
      !!binding &&
      binding.workspaceId === subject.anchor.workspaceId &&
      binding.deploymentId === subject.anchor.deploymentId &&
      binding.runtimeTargetId === subject.anchor.runtimeTargetId &&
      (binding.attachmentGeneration > subject.create.generation ||
        (binding.attachmentGeneration === subject.create.generation &&
          (binding.state === 'idle' || binding.currentSandboxBindingRef !== attempt.bindingRef)))
    );
  } finally {
    workspace.sqlite.close();
  }
}

/** Resumes same-Epoch no-delivery retirement using the original reservation and immutable failed step. */
export async function retirePreGrantCreate(
  coreDb: CoreDb,
  attempt: SchedulerExecutionAttemptRecord,
  subject: CreateReceiptSubject,
  readSnapshot: import('../storage/core-write-reads.js').NanoHostSnapshotRead,
  transition: WriteNanoHostStorageTransition
): Promise<void> {
  const { create, anchor } = subject;
  if (!subject.preGrant || attempt.phase !== 'closing')
    throw new Error('NanoHost Create has no proved pre-grant occurrence.');
  const { ref } = create.original;
  if (
    ref.execution.owner.kind !== 'workspace' ||
    !['intent', 'failed'].includes(create.original.state) ||
    create.original.control.outputRefs.length !== 0
  )
    throw new Error('NanoHost Create pre-grant journal evidence conflicts.');
  const evidence = await readSnapshot('nanohost.storage-binding-by-ref', {
    storageRef: create.storageRef,
  });
  if (evidence.state !== 'ready')
    throw new Error('NanoHost Create pre-grant Volume is unavailable.');
  const binding = evidence.value;
  if (
    binding &&
    (binding.workspaceId !== anchor.workspaceId ||
      binding.runtimeTargetId !== anchor.runtimeTargetId ||
      binding.deploymentId !== anchor.deploymentId)
  )
    throw new Error('NanoHost Create pre-grant Volume lineage conflicts.');
  // Volume V1 + Sandbox(Allocating) committed atomically before any Create journal entry (r01, r03).
  if (binding?.attachmentGeneration === create.generation && binding.state !== 'idle') {
    if (
      binding.state !== 'attached' ||
      binding.reservationLaunchId !== anchor.launchId ||
      binding.currentThreadId !== anchor.threadId ||
      (binding.currentSandboxBindingRef !== null &&
        binding.currentSandboxBindingRef !== anchor.sandboxBindingRef)
    )
      throw new Error('NanoHost Create pre-grant reservation conflicts.');
    await releaseWorkerStorageAttachment(
      coreDb,
      {
        attachmentGeneration: binding.attachmentGeneration,
        expectedRevision: binding.revision,
        storageRef: binding.storageRef,
        sandboxBindingRef: binding.currentSandboxBindingRef ?? anchor.sandboxBindingRef,
        cleanupProved: true,
        createOriginPhysicalEpoch: create.originPhysicalEpoch,
      },
      transition
    );
  }
  if (create.original.state === 'intent') {
    const workspace = openAdmittedWorkspaceReadDb(coreDb.dataRoot, attempt.workspaceId);
    let intent: ExecutionJournalIntent;
    try {
      intent = readRetainedExecutionJournalIntent(workspace, ref);
    } finally {
      workspace.sqlite.close();
    }
    await endWorkerTurnJournalStep(
      new FsStore({ dataRoot: coreDb.dataRoot }),
      { dataRoot: coreDb.dataRoot, workspaceId: attempt.workspaceId },
      intent,
      'failed'
    );
  }
  if (!binding || binding.attachmentGeneration < create.generation) {
    // S10 / R1: A Core-only allocation decision with no Native storage reservation may retire once
    // its Core desired object is proved absent or withdrawn (read off-Main via bounded reader).
    const client = getControlStoreWorkerClient();
    const observedDesired = await client.readCoreSnapshotAtRoot(
      coreDb.dataRoot,
      'nanohost.desired-object',
      { targetId: anchor.runtimeTargetId, objectKey: anchor.backendSessionId },
      5_000
    );
    if (
      observedDesired.state === 'unavailable' ||
      observedDesired.state === 'failed-verification'
    ) {
      throw new Error('NanoHost Create pre-grant release is unproved.');
    }
    const desired = observedDesired.state === 'value' ? observedDesired.value : null;
    if (!desired || desired.want !== 'run') return;
    throw new Error('NanoHost Create pre-grant release is unproved.');
  }
}

/** Proves that the current Turn already consumed and applied this exact Create. */
function hasAppliedLiveCreate(
  coreDb: CoreDb,
  attempt: SchedulerExecutionAttemptRecord,
  subject: CreateReceiptSubject,
  currentPhysicalEpoch: string,
  readNative: NativeRead
): boolean {
  const { create, anchor } = subject;
  if (
    attempt.phase !== 'open' ||
    attempt.disposition !== 'accepted' ||
    create.originPhysicalEpoch !== currentPhysicalEpoch
  )
    return false;
  const { binding, sandboxReady } = readNative((sqlite) => ({
    binding: getWorkerStorageBinding({ sqlite }, { storageRef: create.storageRef }),
    sandboxReady:
      anchor.sandboxBindingRef !== null &&
      isSandboxReadyByBinding(sqlite, anchor.sandboxBindingRef),
  }));
  if (
    !sandboxReady ||
    binding?.state !== 'attached' ||
    binding.attachmentGeneration !== create.generation ||
    binding.workspaceId !== anchor.workspaceId ||
    binding.runtimeTargetId !== anchor.runtimeTargetId ||
    binding.deploymentId !== anchor.deploymentId ||
    binding.reservationLaunchId !== anchor.launchId ||
    binding.currentThreadId !== anchor.threadId ||
    binding.currentSandboxBindingRef !== anchor.sandboxBindingRef
  )
    return false;
  const workspace = openAdmittedWorkspaceReadDb(coreDb.dataRoot, attempt.workspaceId);
  try {
    const original = readExecutionJournalInvocation(workspace, create.original.ref);
    return readCreateSettlementDecision(workspace, original) === 'created';
  } finally {
    workspace.sqlite.close();
  }
}

/** Supplies bounded lookup correlation and exact retirement proof to authenticated transport. */
export const bindCreateReceiptRecovery =
  (
    storageOwner: () => CreateRecoveryStorage | undefined,
    isRestartHeld?: (attemptId: string) => boolean,
    journalOriginalCreate?: (
      scope: { dataRoot: string; attempt: SchedulerExecutionAttemptRecord },
      input: Extract<ControlExecutionJournalInput, { kind: 'retain-original-create' }>
    ) => Promise<string>
  ): ReadCreateReceiptRecovery =>
  async ({
    coreDb,
    target,
    currentPhysicalEpoch,
    readNative,
    retained,
    seen,
    budget,
    exactRequestId,
  }) => {
    if (exactRequestId) {
      if (!journalOriginalCreate) return { queries: [], ackRequestIds: [] };
      const intent = readNative((sqlite) => {
        const original = readDurableOriginalCommitByKey(sqlite, `create:${exactRequestId}`);
        if (!original) return null;
        const retained = JSON.parse(original.intentJson) as {
          attemptId?: string;
          originPhysicalEpoch?: string;
          sandboxRuntimeId?: string;
          storageRef?: string;
          attachmentGeneration?: number;
        };
        const placement = retained.attemptId
          ? getWorkerBackendSession({ sqlite }, retained.attemptId)?.originalPlacement
          : undefined;
        if (placement && placement.incarnationId !== retained.sandboxRuntimeId) return null;
        return retained;
      });
      if (
        !intent?.attemptId ||
        !intent.originPhysicalEpoch ||
        !intent.sandboxRuntimeId ||
        !intent.storageRef ||
        intent.attachmentGeneration === undefined
      )
        return { queries: [], ackRequestIds: [] };
      const { attemptId, originPhysicalEpoch, sandboxRuntimeId, storageRef, attachmentGeneration } =
        intent;
      return {
        ackRequestIds: [],
        queries: [
          {
            requestId: exactRequestId,
            attemptId,
            originPhysicalEpoch,
            sandboxId: nanoHostIncarnationIdFromBackendSessionId(sandboxRuntimeId),
            storageRef,
            attachmentGeneration,
            hold: async () => {},
            async accept(outcome) {
              const recoveryStorage = storageOwner();
              if (!recoveryStorage) throw new Error('NanoHost Create Volume owner is unavailable.');
              const attempt = requireSchedulerExecutionAttempt(coreDb, attemptId);
              const committed = await journalOriginalCreate(
                { dataRoot: coreDb.dataRoot, attempt },
                {
                  kind: 'retain-original-create',
                  attemptId,
                  turnId: attempt.turnId,
                  requestId: exactRequestId,
                  target: {
                    identityId: target.identityId,
                    deploymentId: target.deploymentId,
                    targetId: target.targetId,
                  },
                  outcome,
                }
              );
              const subject = JSON.parse(committed) as NativeCreateSubject;
              await applyAcknowledgedCreate({
                coreDb,
                attemptId,
                subject,
                outcome,
                currentPhysicalEpoch,
                readNative,
                recoveryStorage,
              });
            },
          },
        ],
      };
    }
    // C8 fast path: read the NanoHost ledger directly by original requestId BEFORE any attempt scan
    // or Workspace DB open (r27, standing rule: no sync Workspace DB open on settled receipts).
    const ackRequestIds: string[] = [];
    const unackedRetained: (typeof retained)[number][] = [];
    for (const key of retained) {
      try {
        const durableCommit = readNative((sqlite) =>
          readDurableOriginalCommitByRequestId(sqlite, key.requestId)
        );
        if (durableCommit?.originalKey.startsWith('create-settle:')) {
          ackRequestIds.push(key.requestId);
          continue;
        }
      } catch {
        // Unreadable NanoHost ledger falls through to ordinary retained verification below.
      }
      unackedRetained.push(key);
    }
    // A nonempty settled page is an ACK, not a request to discover unrelated attempts.
    if (retained.length > 0 && unackedRetained.length === 0) {
      return { queries: [], ackRequestIds };
    }
    const queries: CreateReceiptRecoveryLookup[] = [];
    for (const attempt of budget > 0 ? listOpenSchedulerExecutionAttempts(coreDb) : []) {
      if (queries.length >= budget) break;
      if (isRestartHeld?.(attempt.attemptId)) continue;
      if (attempt.backendId !== 'nanohost' || attempt.deadline !== null) continue;
      let subject: ReturnType<typeof readCreateReceiptSubject>;
      try {
        subject = readCreateReceiptSubject(coreDb, attempt, readNative, target);
        // A live producer can still be preparing Bridge Open after it acknowledges Create.
        // Leave the receipt retained for ordinary retirement once the Turn closes.
        if (
          subject &&
          subject.create.requestId === attempt.operationId &&
          hasAppliedLiveCreate(coreDb, attempt, subject, currentPhysicalEpoch, readNative)
        )
          continue;
      } catch {
        // This occurrence has no readable exact lineage. Other attempts retain their own lookup.
        continue;
      }
      if (!subject) continue;
      const { create, sandboxId } = subject;
      if (attempt.operationId !== create.requestId || seen.has(create.requestId)) {
        if (subject.preGrant && create.originPhysicalEpoch !== currentPhysicalEpoch)
          await retainCreateEpochHold(coreDb, attempt, subject, currentPhysicalEpoch);
        continue;
      }
      // A same-Epoch open intent can still belong to first delivery, even before the live
      // dispatcher has a pending command.
      // The dispatcher independently queries an accepted live command on a successor connection.
      if (
        attempt.phase === 'open' &&
        create.original.state === 'intent' &&
        create.originPhysicalEpoch === currentPhysicalEpoch
      )
        continue;
      let accepted:
        | {
            readonly digest: string;
            readonly kind: CreateReceiptOutcome['kind'];
            readonly settlement: Promise<void>;
          }
        | undefined;
      const accept = async (outcome: CreateReceiptOutcome) => {
        if (
          accepted &&
          (accepted.digest !== outcome.outcomeDigest || accepted.kind !== outcome.kind)
        )
          throw new Error('NanoHost Create lookup conflicts with its settlement.');
        const recoveryStorage = storageOwner();
        if (!recoveryStorage) throw new Error('NanoHost Create Volume owner is unavailable.');
        accepted ??= {
          digest: outcome.outcomeDigest,
          kind: outcome.kind,
          settlement: settleCreateReceipt({
            coreDb,
            attemptId: attempt.attemptId,
            subject,
            outcome,
            currentPhysicalEpoch,
            readNative,
            recoveryStorage,
          }),
        };
        try {
          await accepted.settlement;
        } catch (error) {
          accepted = undefined;
          throw error;
        }
      };
      queries.push({
        requestId: create.requestId,
        attemptId: attempt.attemptId,
        originPhysicalEpoch: create.originPhysicalEpoch,
        sandboxId,
        storageRef: create.storageRef,
        attachmentGeneration: create.generation,
        accept,
        hold: (status) =>
          holdUnprovedCreate(coreDb, attempt, subject, currentPhysicalEpoch, status),
      });
    }
    for (const key of unackedRetained) {
      if (!key.attemptId) continue;
      try {
        const attempt = requireSchedulerExecutionAttempt(coreDb, key.attemptId);
        if (attempt.phase !== 'closed' || attempt.backendId !== 'nanohost') continue;
        const subject = readCreateReceiptSubject(coreDb, attempt, readNative, target);
        if (
          subject?.create.requestId === key.requestId &&
          mayRetireCreateReceipt(coreDb, attempt, subject, readNative)
        )
          ackRequestIds.push(key.requestId);
      } catch {
        // A missing or unreadable retained owner cannot authorize deletion.
      }
    }
    return { queries, ackRequestIds };
  };
