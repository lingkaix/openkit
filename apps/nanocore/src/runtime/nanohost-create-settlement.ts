import { isDeepStrictEqual } from 'node:util';
import { isSealedTurnTerminal, TurnStatusSchema } from '@openkit/protocol';
import type Database from 'better-sqlite3';
import { FsStore } from '../lib/store.js';

import { readProduct } from '../storage/control-store-product-records.js';
import { getControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import {
  borrowAdmittedWorkspaceReadDb,
  type CoreDb,
  openAdmittedWorkspaceReadDb,
  readWorkspaceLifecycle,
  type WorkspaceDb,
} from '../storage/db.js';
import { currentScopeLifetime } from '../storage/main-read-handles.js';
import { requireNanoHostSnapshot } from '../storage/nanohost-observation.js';

import { isSandboxReadyByBinding } from '../storage/sandbox-allocation-read.js';
import { findNamedAgentEnvironmentPackageSnapshot } from './aep-snapshot-ledger.js';
import {
  acceptSchedulerExecutionObservation,
  listOpenSchedulerExecutionAttempts,
  markSchedulerExecutionAttemptClosing,
  requireSchedulerExecutionAttempt,
  requireSchedulerExecutionAttemptAsync,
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
import type {
  getWorkerBackendSession,
  readNanoHostOriginalPlacement,
} from './worker-backend-session-records.js';
import { getWorkerCheckpoint } from './worker-checkpoints.js';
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

type CreateRecoveryStorage = {
  readonly workerStorageBinding: WriteNanoHostStorageTransition;
  readonly writeStorageAttachment: WriteNanoHostStorageAttachment;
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
  } | null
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

export type CreateReceiptSubject = NonNullable<ReturnType<typeof readJournalCreateSubject>>;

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

  readonly attachment?: AdmittedWorkerStorageAttachment;
  readonly transition?: WriteNanoHostStorageTransition | undefined;
  readonly recoveryStorage?: CreateRecoveryStorage;
};

/** Settles the exact receipt on the original owners. Scope stays held on successor Epochs. */
export async function settleCreateReceipt(
  input: NativeCreateSettlement & { readonly subject: CreateReceiptSubject }
): Promise<void> {
  const { create, anchor } = input.subject;
  await settleOriginalCreate(
    input,
    create.requestId,
    { identityId: create.identityId, deploymentId: anchor.deploymentId, targetId: create.targetId },
    (scope, command) => getControlStoreWorkerClient().journal(scope, command)
  );
}

type JournalOriginalCreate = (
  scope: { dataRoot: string; attempt: SchedulerExecutionAttemptRecord },
  input: Extract<ControlExecutionJournalInput, { kind: 'retain-original-create' }>
) => Promise<string>;

const applyingCreate = new Map<string, Promise<void>>();

/** Both the live waiter and Sync can observe the same commit. Only the Workspace writer selects the current journal revision. */
async function settleOriginalCreate(
  input: Omit<NativeCreateSettlement, 'subject'>,
  requestId: string,
  target: Parameters<ReadCreateReceiptRecovery>[0]['target'],
  journal: JournalOriginalCreate
): Promise<void> {
  const { coreDb, attemptId, outcome } = input;
  const attempt = await requireSchedulerExecutionAttemptAsync(coreDb, attemptId);
  const committed = await journal(
    { dataRoot: coreDb.dataRoot, attempt },
    {
      kind: 'retain-original-create',
      attemptId,
      turnId: attempt.turnId,
      requestId,
      target: {
        identityId: target.identityId,
        deploymentId: target.deploymentId,
        targetId: target.targetId,
      },
      outcome,
    }
  );
  const subject = JSON.parse(committed) as NativeCreateSubject;

  // Do not let two acknowledged deliveries race the same Volume revision. Each uses its own authority.
  const key = JSON.stringify([coreDb.dataRoot, requestId]);
  const prior = applyingCreate.get(key);
  const turn = Promise.withResolvers<void>();
  applyingCreate.set(key, turn.promise);
  try {
    await prior;
    await applyAcknowledgedCreate({ ...input, subject });
  } finally {
    if (applyingCreate.get(key) === turn.promise) applyingCreate.delete(key);
    turn.resolve();
  }
}

async function applyAcknowledgedCreate(input: NativeCreateSettlement): Promise<void> {
  const { coreDb, subject, outcome, currentPhysicalEpoch } = input;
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
  const binding = await requireNanoHostSnapshot(coreDb, 'nanohost.storage-binding-by-ref', {
    storageRef: create.storageRef,
  });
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
  const fence = await requireNanoHostSnapshot(coreDb, 'nanohost.physical-epoch-fence', [
    {
      deploymentId,
      runtimeTargetId,
      physicalEpoch: originPhysicalEpoch,
      minimumGeneration: subject.create.connectionGeneration,
    },
    current.fenceRef,
  ]);
  if (
    !fence ||
    !isDeepStrictEqual(requireSchedulerExecutionAttempt(coreDb, attempt.attemptId), current)
  )
    return;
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
  workspace: WorkspaceDb,
  attempt: SchedulerExecutionAttemptRecord,
  subject: CreateReceiptSubject,
  sqlite: Database.Database
): boolean {
  if (attempt.phase !== 'closed' || subject.anchor.state !== 'cleaned') return false;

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
  const binding = getWorkerStorageBinding({ sqlite }, { storageRef: subject.create.storageRef });
  return (
    !!binding &&
    binding.workspaceId === subject.anchor.workspaceId &&
    binding.deploymentId === subject.anchor.deploymentId &&
    binding.runtimeTargetId === subject.anchor.runtimeTargetId &&
    (binding.attachmentGeneration > subject.create.generation ||
      (binding.attachmentGeneration === subject.create.generation &&
        (binding.state === 'idle' || binding.currentSandboxBindingRef !== attempt.bindingRef)))
  );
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
export function hasAppliedLiveCreate(
  workspace: WorkspaceDb,
  attempt: SchedulerExecutionAttemptRecord,
  subject: CreateReceiptSubject,
  currentPhysicalEpoch: string,
  sqlite: Database.Database
): boolean {
  const { create, anchor } = subject;
  if (
    attempt.phase !== 'open' ||
    attempt.disposition !== 'accepted' ||
    create.originPhysicalEpoch !== currentPhysicalEpoch
  )
    return false;
  const { binding, sandboxReady } = {
    binding: getWorkerStorageBinding({ sqlite }, { storageRef: create.storageRef }),
    sandboxReady:
      anchor.sandboxBindingRef !== null &&
      isSandboxReadyByBinding(sqlite, anchor.sandboxBindingRef),
  };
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

  const original = readExecutionJournalInvocation(workspace, create.original.ref);
  return readCreateSettlementDecision(workspace, original) === 'created';
}

/** Supplies bounded lookup correlation and exact retirement proof to authenticated transport. */
export const bindCreateReceiptRecovery =
  (
    storageOwner: () => CreateRecoveryStorage | undefined,
    isRestartHeld?: (attemptId: string) => boolean,
    journalOriginalCreate?: JournalOriginalCreate
  ): ReadCreateReceiptRecovery =>
  async ({
    coreDb,
    target,
    currentPhysicalEpoch,

    retained,
    seen,
    budget,
    exactRequestId,
  }) => {
    if (exactRequestId) {
      if (!journalOriginalCreate) return { queries: [], ackRequestIds: [] };
      const intent = await requireNanoHostSnapshot(coreDb, 'nanohost.create-intent', [
        exactRequestId,
      ]);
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
              await settleOriginalCreate(
                { coreDb, attemptId, outcome, currentPhysicalEpoch, recoveryStorage },
                exactRequestId,
                target,
                journalOriginalCreate
              );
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
        if (await requireNanoHostSnapshot(coreDb, 'nanohost.create-settled', [key.requestId])) {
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
      let subject: CreateReceiptSubject | null;
      try {
        const proof = await requireNanoHostSnapshot(
          coreDb,
          'nanohost.core-workspace-create-proof',
          [attempt.workspaceId, attempt, target.targetId, currentPhysicalEpoch, 'applied']
        );
        if (
          !proof ||
          proof.subject.anchor.deploymentId !== target.deploymentId ||
          proof.subject.create.identityId !== target.identityId ||
          isRestartHeld?.(attempt.attemptId) ||
          !isDeepStrictEqual(requireSchedulerExecutionAttempt(coreDb, attempt.attemptId), attempt)
        )
          continue;
        subject = proof.subject;
        // A live producer can still be preparing Bridge Open after it acknowledges Create.
        // Leave the receipt retained for ordinary retirement once the Turn closes.
        if (subject && subject.create.requestId === attempt.operationId && proof.applied) continue;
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
        const proof = await requireNanoHostSnapshot(
          coreDb,
          'nanohost.core-workspace-create-proof',
          [attempt.workspaceId, attempt, target.targetId, currentPhysicalEpoch, 'retire']
        );
        if (
          proof?.retired &&
          proof.subject.anchor.deploymentId === target.deploymentId &&
          proof.subject.create.identityId === target.identityId &&
          proof.subject.create.requestId === key.requestId &&
          isDeepStrictEqual(requireSchedulerExecutionAttempt(coreDb, attempt.attemptId), attempt)
        )
          ackRequestIds.push(key.requestId);
      } catch {
        // A missing or unreadable retained owner cannot authorize deletion.
      }
    }
    return { queries, ackRequestIds };
  };

export async function readWorkerTurnJournal(
  workspaceDb: WorkspaceDb,
  turnId: string,
  selection: import('../storage/core-write-reads.js').CoreWriteReadQueryMap['workspace.worker-turn-journal']['params']['selection'],
  generation?: number
) {
  const opening = currentScopeLifetime(workspaceDb, true);
  if (!opening) throw new Error('Worker Turn Workspace is unavailable.');
  const { dataRoot, workspaceId } = workspaceDb;
  const result = await getControlStoreWorkerClient().readWorkspaceSnapshotAtRoot(
    dataRoot,
    workspaceId,
    'workspace.worker-turn-journal',
    { workspaceId, turnId, path: opening.path, selection }
  );
  if (
    result.state !== 'value' ||
    currentScopeLifetime(workspaceDb, true) !== opening ||
    (generation !== undefined && result.openingGeneration !== generation)
  )
    throw new Error('Worker Turn journal is unavailable.');
  return { ...result.value, generation: result.openingGeneration };
}

export async function endWorkerTurnJournalStep(
  store: FsStore,
  workspaceScope: Pick<WorkspaceDb, 'dataRoot' | 'workspaceId'>,
  intent: ExecutionJournalIntent,
  state: 'completed' | 'failed' | 'unknown' | 'cancelled',
  outputRefs: readonly string[] = [],
  consumeIntent?: ExecutionJournalIntent
): Promise<void> {
  const workspaceDb = borrowAdmittedWorkspaceReadDb(
    workspaceScope.dataRoot,
    workspaceScope.workspaceId
  );
  const journal = await readWorkerTurnJournal(workspaceDb, intent.execution.workId, {
    kind: 'root',
  });
  if (journal.kind !== 'root') throw new Error('Worker Turn root is unavailable.');
  const { root } = journal;
  const { control, parent, carriage, inspectedStep } = intent;
  const ref = { execution: root.ref, stepId: intent.stepId };
  // A reservation request advancing after this read makes the settlement revision stale.
  if (control.kind === 'materialize' && carriage.operation === 'sandbox.create') {
    const selected = await readWorkerTurnJournal(
      workspaceDb,
      intent.execution.workId,
      { kind: 'invocation', ref },
      journal.generation
    );
    if (
      selected.kind !== 'invocation' ||
      !isDeepStrictEqual(control.authorityRefs, selected.invocation.control.authorityRefs)
    )
      throw new Error('NanoHost Create reservation changed before settlement.');
  }
  const acknowledgedHarnessWait =
    control.operationId === null &&
    parent === null &&
    inspectedStep === null &&
    state === 'completed' &&
    outputRefs.length === 1 &&
    /^worker\.(?:session\.(?:open|inspect|close)|turn\.(?:start|steer|interrupt))\.wait$/.test(
      carriage.operation
    );
  const observedCommand =
    control.operationId !== null &&
    [
      'open-session',
      'inspect-session',
      'deliver-start',
      'deliver-steer',
      'collect',
      'consume-receipt',
    ].includes(control.kind);
  const observedChild =
    root.phase === 'open' &&
    control.attemptId !== null &&
    (observedCommand || acknowledgedHarnessWait)
      ? { control, parent, carriage, inspectedStep }
      : undefined;
  const settlement: Parameters<FsStore['settleWorkspaceExecutionJournalStep']>[1] = {
    ref,
    expectedExecutionRevision: root.revision,
    state,
    outputRefs,
    span: {
      ...intent.span,
      endTimeUnixNano: BigInt(Date.now()) * 1_000_000n,
      status: { code: state === 'completed' ? 'OK' : 'ERROR' },
    },
    nextPhase: root.phase,
    terminalCause: root.terminalCause,
    exclusionRefs: root.exclusionRefs,
    ...(observedChild ? { observedChild } : {}),
  };
  await store.settleWorkspaceExecutionJournalStep(
    workspaceScope.workspaceId,
    settlement,
    consumeIntent
  );
}
