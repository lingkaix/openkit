import { randomBytes, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { compareCodeUnits, isSealedTurnTerminal, TurnStatusSchema } from '@openkit/protocol';
import type Database from 'better-sqlite3';
import { FsStore } from '../lib/store.js';
import { readAppliedNanoHostPhysicalEpochFence } from '../storage/command-request-records.js';
import { commandInputHash } from '../storage/control-store-input.js';
import { readProduct } from '../storage/control-store-product-records.js';
import {
  type CoreDb,
  openAdmittedWorkspaceReadDb,
  readWorkspaceLifecycle,
  type WorkspaceDb,
} from '../storage/db.js';
import { findNamedAgentEnvironmentPackageSnapshot } from './aep-snapshot-ledger.js';
import {
  acceptSchedulerExecutionObservation,
  listOpenSchedulerExecutionAttempts,
  markSchedulerExecutionAttemptClosing,
  requireSchedulerExecutionAttempt,
  type SchedulerExecutionAttemptRecord,
  schedulerExecutionCorrelation,
} from './execution-attempts.js';
import {
  hasGovernedWorkerTurnCleanup,
  readExecutionJournalInvocation,
  readExecutionJournalRoot,
  readNanoHostCreateReservationState,
  readRetainedExecutionJournalIntent,
} from './execution-journal.js';
import type { ExecutionJournalIntent } from './execution-step-journal.js';
import {
  createConsumptionFingerprint,
  type NanoHostRetirementProof,
  NanoHostRetirementProofSchema,
  nanoHostRetirementProofOperation as operation,
  readOriginalNanoHostReleaseSubject as originalRelease,
  nanoHostRetirementProofRef as proofRef,
  readConsumption,
  readCreateOccurrence,
  readCreateOrReservationOccurrence,
  readCreateSettlementDecision,
  readOriginalNanoHostInspectionNoSend,
  readOriginalNanoHostRetirementProof,
} from './nanohost-create-journal.js';
import type {
  CreateReceiptOutcome,
  CreateReceiptRecoveryLookup,
  ReadCreateReceiptRecovery,
} from './nanohost-create-receipt.js';
import {
  createNanoHostInitialImageRequest,
  nanoHostSandboxIdFromBackendSessionId,
} from './nanohost-effect-identity.js';
import type { NanoHostSealedInspectionSlot } from './nanohost-harness-records.js';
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

function consumptionIntent(
  original: ExecutionJournalIntent,
  outcome: CreateReceiptOutcome
): ExecutionJournalIntent {
  const reservation = readNanoHostCreateReservationState(original.control, original.carriage);
  return {
    ...original,
    stepId: randomUUID(),
    parentStepId: null,
    parent: null,
    inspectedStep: { execution: original.execution.ref, stepId: original.stepId },
    control: {
      ...original.control,
      kind: 'consume-receipt',
      target: null,
      invocationId: randomUUID(),
      inputRefs: [outcome.outcomeDigest],
      outputRefs: [],
      // The write-ahead reference belongs to Create. Receipt consumption keeps its own carried authority.
      authorityRefs: reservation
        ? original.control.authorityRefs.slice(0, -1)
        : original.control.authorityRefs,
      fingerprint: createConsumptionFingerprint(
        original.control.fingerprint,
        outcome.outcomeDigest,
        outcome.kind
      ),
      deadlineUnixNano: null,
    },
    span: {
      ...original.span,
      spanId: randomBytes(8).toString('hex'),
      parentSpanId: original.execution.span.spanId,
      startTimeUnixNano: BigInt(Date.now()) * 1_000_000n,
      name: 'worker.consume-receipt',
      links: [
        {
          traceId: original.span.traceId,
          spanId: original.span.spanId,
          flags: original.span.flags,
          attributes: [],
          droppedAttributesCount: 0,
        },
      ],
    },
  };
}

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
  requireOriginalPlacement = false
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
        anchor.agentSessionId !== attempt.agentSessionId ||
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
  const workspace = openAdmittedWorkspaceReadDb(coreDb.dataRoot, attempt.workspaceId);
  try {
    const create = readCreateOccurrence(workspace, attempt);
    if (!create || create.identityId !== target.identityId || create.targetId !== target.targetId)
      return null;
    const anchor = readNative((sqlite) => getWorkerBackendSession({ sqlite }, attempt.attemptId));
    if (
      !anchor ||
      anchor.workspaceId !== attempt.workspaceId ||
      anchor.threadId !== attempt.threadId ||
      anchor.turnId !== attempt.turnId ||
      anchor.agentSessionId !== attempt.agentSessionId ||
      anchor.sandboxBindingRef !== attempt.bindingRef ||
      anchor.packageSnapshotId !== create.packageSnapshotId ||
      anchor.deploymentId !== target.deploymentId ||
      anchor.runtimeTargetId !== target.targetId ||
      anchor.originPhysicalEpoch !== create.originPhysicalEpoch
    )
      return null;
    if (requireOriginalPlacement) {
      const generation = readWorkspaceLifecycle(coreDb.sqlite, attempt.workspaceId)?.generation;
      const placement = readNative((sqlite) =>
        readNanoHostOriginalPlacement({ sqlite }, `worker_backend_sessions:${attempt.attemptId}`)
      );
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
    // A submitted Turn cannot be pre-grant. Its exact historical Create and placement
    // still prove the Stop subject without decoding its old package as a current input.
    const pkg =
      attempt.deadline === null
        ? findNamedAgentEnvironmentPackageSnapshot(
            workspace,
            workspace.workspaceId,
            anchor.agentSessionId,
            anchor.packageSnapshotId
          )?.snapshot
        : undefined;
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
      sandboxId: nanoHostSandboxIdFromBackendSessionId(anchor.backendSessionId),
    };
  } finally {
    workspace.sqlite.close();
  }
}

export type CreateReceiptSubject = NonNullable<ReturnType<typeof readCreateReceiptSubject>>;

/** Settles the original Create journal entry before any scheduler or Volume write. */
async function settleCreateJournal(
  coreDb: CoreDb,
  create: CreateOccurrence,
  outcome: CreateReceiptOutcome
): Promise<void> {
  const { ref } = create.original;
  if (ref.execution.owner.kind !== 'workspace')
    throw new Error('NanoHost Create journal scope conflicts.');
  const scope = { dataRoot: coreDb.dataRoot, workspaceId: ref.execution.owner.workspaceId };
  const store = new FsStore({ dataRoot: coreDb.dataRoot });
  const workspace = openAdmittedWorkspaceReadDb(scope.dataRoot, scope.workspaceId);
  const state = outcome.kind === 'created' ? 'completed' : 'failed';
  let original: ExecutionJournalIntent;
  let invocation: ReturnType<typeof readExecutionJournalInvocation>;
  let existing: ReturnType<typeof readConsumption>;
  let consume: ExecutionJournalIntent;
  try {
    original = readRetainedExecutionJournalIntent(workspace, ref);
    invocation = readExecutionJournalInvocation(workspace, ref);
    existing = readConsumption(workspace, original);
    if (
      readExecutionJournalRoot(workspace, ref.execution).phase === 'closed' &&
      !readCreateSettlementDecision(workspace, invocation)
    )
      throw new Error('NanoHost Create journal closed without this receipt.');
    consume = existing
      ? readRetainedExecutionJournalIntent(workspace, existing.ref)
      : consumptionIntent(original, outcome);
  } finally {
    workspace.sqlite.close();
  }
  if (
    existing &&
    (existing.carriage.requestId !== create.requestId ||
      existing.control.attemptId !== create.original.control.attemptId ||
      existing.control.inputRefs[0] !== outcome.outcomeDigest ||
      existing.control.fingerprint !==
        createConsumptionFingerprint(
          original.control.fingerprint,
          outcome.outcomeDigest,
          outcome.kind
        ) ||
      (existing.state !== 'intent' &&
        (existing.state !== 'completed' ||
          existing.control.outputRefs[0] !== outcome.outcomeDigest)))
  )
    throw new Error('NanoHost Create receipt contradicts the retained disposition.');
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

/** Settles the exact receipt on the original owners. Scope stays held on successor Epochs. */
export async function settleCreateReceipt(input: {
  readonly coreDb: CoreDb;
  readonly attemptId: string;
  readonly subject: CreateReceiptSubject;
  readonly outcome: CreateReceiptOutcome;
  readonly currentPhysicalEpoch: string;
  readonly readNative: <Value>(read: (sqlite: Database.Database) => Value) => Value;
  readonly attachment?: AdmittedWorkerStorageAttachment;
  readonly transition?: WriteNanoHostStorageTransition | undefined;
  readonly recoveryStorage?: CreateRecoveryStorage;
}): Promise<void> {
  const { coreDb, subject, outcome, currentPhysicalEpoch, readNative } = input;
  const { create, anchor } = subject;
  await settleCreateJournal(coreDb, create, outcome);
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
  if (binding?.attachmentGeneration === create.generation && binding.state === 'reserved') {
    if (
      binding.workspaceId !== anchor.workspaceId ||
      binding.runtimeTargetId !== anchor.runtimeTargetId ||
      binding.deploymentId !== anchor.deploymentId ||
      binding.currentAgentSessionId !== anchor.agentSessionId ||
      binding.currentThreadId !== anchor.threadId ||
      binding.currentSandboxBindingRef !== null
    )
      throw new Error('NanoHost Create receipt Volume occupant conflicts.');
    await applyCreateStorage(input, binding, sameEpoch);
  } else if (!binding || binding.attachmentGeneration < create.generation) {
    throw new Error('NanoHost Create receipt has no original Volume reservation.');
  }
  if (!sameEpoch) await retainCreateEpochHold(coreDb, attempt, subject, currentPhysicalEpoch);
}

async function applyCreateStorage(
  input: Parameters<typeof settleCreateReceipt>[0],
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
    .map((target) => ({
      ...target,
      initialized: true,
    }));
  const priorAvailable =
    outcome.kind === 'effect_failed' && outcome.storageEvidence.kind === 'prior_available';
  const storage = {
    storageRef: binding.storageRef,
    attachmentGeneration: binding.attachmentGeneration - Number(priorAvailable),
    layoutDigest: binding.layoutDigest,
    scopeDigest: binding.scopeDigest,
    targets: binding.targets
      .map(({ active, initialized, target, volumeRef }) => ({
        target,
        volumeRef,
        initialized: initialized || (!priorAvailable && active),
      }))
      .sort((left, right) => compareCodeUnits(left.target, right.target)),
  };
  const candidate =
    outcome.kind === 'created'
      ? { sandboxId: subject.sandboxId, state: 'created', storage }
      : {
          failureCode: 'effect_failed',
          storageEvidence:
            priorAvailable || outcome.storageEvidence.kind === 'detached_available'
              ? { kind: outcome.storageEvidence.kind, storage }
              : outcome.storageEvidence,
        };
  if (
    outcome.outcomeDigest !== commandInputHash(candidate) ||
    (priorAvailable &&
      (binding.attachmentGeneration === 1 ||
        binding.targets.some(({ initialized }) => !initialized))) ||
    !sameEpoch ||
    (outcome.kind === 'effect_failed' && outcome.storageEvidence.kind === 'unusable')
  ) {
    await markWorkerStorageAttachmentUnknown(coreDb, exact, transition);
  } else if (outcome.kind === 'created') {
    if (!subject.anchor.sandboxBindingRef)
      throw new Error('NanoHost Create receipt binding is unavailable.');
    const activation = {
      ...exact,
      sandboxBindingRef: subject.anchor.sandboxBindingRef,
      targets: activeTargets,
      createOriginPhysicalEpoch: subject.create.originPhysicalEpoch,
    };
    if (recoveryStorage) {
      await recoveryStorage.writeStorageAttachment(
        { ...activation, kind: 'activate' },
        {
          attemptId: input.attemptId,
          verifyBeforePost: (sqlite) => {
            const current = requireSchedulerExecutionAttempt(coreDb, input.attemptId);
            const retained = getWorkerStorageBinding({ sqlite }, exact);
            return (
              current.phase !== 'closed' &&
              current.operationId === subject.create.requestId &&
              current.bindingRef === activation.sandboxBindingRef &&
              retained?.revision === exact.expectedRevision &&
              retained.attachmentGeneration === exact.attachmentGeneration &&
              retained.state === 'reserved'
            );
          },
        }
      );
    } else await activateWorkerStorageAttachment(coreDb, activation, input.attachment);
  } else {
    await releaseWorkerStorageAttachment(
      coreDb,
      {
        ...exact,
        cleanupProved: true,
        createOriginPhysicalEpoch: subject.create.originPhysicalEpoch,
        ...(outcome.storageEvidence.kind === 'detached_available'
          ? { initializedTargets: activeTargets }
          : {}),
      },
      transition
    );
  }
}

/** Ends abandoned preparation obligations after the same-Epoch cleanup owner proves absence. */
export async function settleCreatePreparationForCloseout(
  store: FsStore,
  workspace: WorkspaceDb,
  attempt: SchedulerExecutionAttemptRecord
): Promise<void> {
  const create = readCreateOccurrence(workspace, attempt);
  if (!create) return;
  const root = readExecutionJournalRoot(workspace, create.original.ref.execution);
  for (const ref of root.openSteps) {
    const intent = readRetainedExecutionJournalIntent(workspace, ref);
    if (
      intent.control.attemptId === attempt.attemptId &&
      intent.carriage.bindingRef === attempt.bindingRef &&
      (intent.carriage.operation === 'worker.materialize' ||
        (intent.carriage.operation === 'bridge.open' &&
          intent.control.operationId === attempt.operationId &&
          intent.carriage.requestId === attempt.operationId))
    )
      await endWorkerTurnJournalStep(store, workspace, intent, 'unknown');
  }
}

/** Records the exact physical fence when available while preserving the covering-release hold. */
export async function retainCreateEpochHold(
  coreDb: CoreDb,
  attempt: SchedulerExecutionAttemptRecord,
  subject: CreateReceiptSubject,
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
          binding.state !== 'reserved' &&
          binding.currentSandboxBindingRef !== attempt.bindingRef))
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
  readNative: NativeRead,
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
  const reservation = readNanoHostCreateReservationState(
    create.original.control,
    create.original.carriage
  );
  const binding = readNative((sqlite) =>
    getWorkerStorageBinding({ sqlite }, { storageRef: create.storageRef })
  );
  if (
    binding &&
    (binding.workspaceId !== anchor.workspaceId ||
      binding.runtimeTargetId !== anchor.runtimeTargetId ||
      binding.deploymentId !== anchor.deploymentId)
  )
    throw new Error('NanoHost Create pre-grant Volume lineage conflicts.');
  const compatibleUnreservedState = binding
    ? binding.state === 'idle' &&
      binding.attachmentGeneration === create.generation - 1 &&
      binding.contributors.every(
        ({ attachmentGeneration }) => attachmentGeneration < create.generation
      )
    : create.generation === 1;
  if (reservation === 'prepared' && !compatibleUnreservedState)
    throw new Error('NanoHost Create pre-grant reservation history conflicts.');
  // Missing or older Native evidence cannot discharge a recorded request. Even when Q has
  // failed, its release still needs positive readback or the exact reservation to release.
  if (binding?.attachmentGeneration === create.generation && binding.state !== 'idle') {
    if (
      binding.state !== 'reserved' ||
      binding.currentAgentSessionId !== anchor.agentSessionId ||
      binding.currentThreadId !== anchor.threadId ||
      binding.currentSandboxBindingRef !== null
    )
      throw new Error('NanoHost Create pre-grant reservation conflicts.');
    await releaseWorkerStorageAttachment(
      coreDb,
      {
        attachmentGeneration: binding.attachmentGeneration,
        expectedRevision: binding.revision,
        storageRef: binding.storageRef,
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
      if (readNanoHostCreateReservationState(intent.control, intent.carriage) !== reservation)
        throw new Error('NanoHost Create reservation changed before recovery settlement.');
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
  if (reservation !== 'prepared' && (!binding || binding.attachmentGeneration < create.generation))
    throw new Error('NanoHost Create pre-grant release is unproved.');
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
  const binding = readNative((sqlite) =>
    getWorkerStorageBinding({ sqlite }, { storageRef: create.storageRef })
  );
  if (
    binding?.state !== 'attached' ||
    binding.attachmentGeneration !== create.generation ||
    binding.workspaceId !== anchor.workspaceId ||
    binding.runtimeTargetId !== anchor.runtimeTargetId ||
    binding.deploymentId !== anchor.deploymentId ||
    binding.currentAgentSessionId !== anchor.agentSessionId ||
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
  (storageOwner: () => CreateRecoveryStorage | undefined): ReadCreateReceiptRecovery =>
  async ({ coreDb, target, currentPhysicalEpoch, readNative, retained, seen, budget }) => {
    const queries: CreateReceiptRecoveryLookup[] = [];
    for (const attempt of listOpenSchedulerExecutionAttempts(coreDb)) {
      if (queries.length >= budget) break;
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
      // dispatcher has a pending command. Boot marks surviving Create attempts closing.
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
    const ackRequestIds: string[] = [];
    for (const key of retained) {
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

/** Writes one linked, local observation and checks its original ACK before M4 may fence. */
export async function retainOriginalNanoHostRetirementProof(
  dataRoot: string,
  attempt: SchedulerExecutionAttemptRecord,
  input: NanoHostRetirementProof
) {
  const proof = NanoHostRetirementProofSchema.parse(input);
  const store = new FsStore({ dataRoot });
  const read = <T>(inspect: (workspace: WorkspaceDb) => T) => {
    const workspace = openAdmittedWorkspaceReadDb(dataRoot, attempt.workspaceId);
    try {
      return inspect(workspace);
    } finally {
      workspace.sqlite.close();
    }
  };
  const retained = () =>
    read((workspace) => readOriginalNanoHostRetirementProof(workspace, attempt));
  const fingerprint = commandInputHash(proof);
  let stored = retained();
  if (!stored) {
    const intent = read((workspace): ExecutionJournalIntent => {
      const subject = originalRelease(workspace, attempt);
      if (
        !subject ||
        (subject.create !== null && subject.create.requestId !== proof.createRequestId) ||
        attempt.attemptId !== proof.attemptId
      )
        throw new Error('NanoHost Stop has no original release obligation.');
      const { ref, release } = subject;
      const step = proofRef(ref);
      return {
        execution: release.execution,
        stepId: step.stepId,
        parentStepId: null,
        parent: null,
        inspectedStep: ref,
        carriage: {
          operation,
          requestId: step.stepId,
          sequence: null,
          bindingRef: release.carriage.bindingRef,
        },
        control: {
          ...release.control,
          kind: 'inspect-cleanup',
          target: null,
          operationId: null,
          deadlineUnixNano: null,
          invocationId: step.stepId,
          inputRefs: [JSON.stringify(proof)],
          outputRefs: [],
          fingerprint,
          retryPermitted: false,
        },
        span: {
          ...release.span,
          spanId: commandInputHash(step).slice(7, 23),
          parentSpanId: release.execution.span.spanId,
          name: operation,
          startTimeUnixNano: BigInt(Date.now()) * 1_000_000n,
          endTimeUnixNano: null,
          status: { code: 'UNSET' },
          events: [],
          links: [
            {
              traceId: release.span.traceId,
              spanId: release.span.spanId,
              flags: release.span.flags,
              attributes: [],
              droppedAttributesCount: 0,
            },
          ],
        },
      };
    });
    await store
      .writeWorkspaceExecutionJournalIntent(attempt.workspaceId, intent)
      .catch(() => undefined);
    stored = retained();
  }
  if (!stored || !isDeepStrictEqual(stored.proof, proof))
    throw new Error('NanoHost original release cannot acknowledge the same Stop proof.');
  if (stored.state === 'intent') {
    const ref = stored.ref;
    const { current, root } = read((workspace) =>
      workspace.sqlite
        .transaction(() => ({
          current: readExecutionJournalInvocation(workspace, ref),
          root: readExecutionJournalRoot(workspace, ref.execution),
        }))
        .deferred()
    );
    if (current.state === 'intent' && root.phase !== 'closed') {
      await store
        .settleWorkspaceExecutionJournalStep(attempt.workspaceId, {
          ref: stored.ref,
          expectedExecutionRevision: root.revision,
          state: 'completed',
          outputRefs: [fingerprint],
          span: {
            ...stored.intent.span,
            endTimeUnixNano: BigInt(Date.now()) * 1_000_000n,
            status: { code: 'OK' },
          },
          nextPhase: root.phase,
          terminalCause: root.terminalCause,
          exclusionRefs: root.exclusionRefs,
        })
        .catch(() => undefined);
    }
  }
  const result = retained();
  if (result?.state !== 'completed' || !isDeepStrictEqual(result.proof, proof))
    throw new Error('NanoHost original release lacks its committed Stop proof.');
  return result;
}

/** Accounts for both original intents before the Native writer may expire the retained slot. */
export async function recordOriginalNanoHostInspectionNoSend(
  dataRoot: string,
  attempt: SchedulerExecutionAttemptRecord,
  slot: NanoHostSealedInspectionSlot,
  assertStillQueued: () => void
): Promise<boolean> {
  const store = new FsStore({ dataRoot });
  const scope = { dataRoot, workspaceId: attempt.workspaceId };
  const read = () => {
    const workspace = openAdmittedWorkspaceReadDb(dataRoot, attempt.workspaceId);
    try {
      return workspace.sqlite
        .transaction(() => readOriginalNanoHostInspectionNoSend(workspace, attempt, slot))
        .deferred();
    } finally {
      workspace.sqlite.close();
    }
  };
  for (const role of ['child', 'wait'] as const) {
    const plan = read();
    if (!plan) return false;
    if (plan[role].state === 'cancelled') continue;
    assertStillQueued();
    await endWorkerTurnJournalStep(store, scope, plan[`${role}Intent`], 'cancelled', [
      plan.noSendRef,
    ]);
  }
  const result = read();
  return result?.child.state === 'cancelled' && result.wait.state === 'cancelled';
}
