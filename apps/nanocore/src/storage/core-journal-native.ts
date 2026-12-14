import { randomBytes, randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import {
  type ServerEvidenceBundleRecord,
  ServerEvidenceBundleRecordSchema,
} from '@openkit/app-api-schemas';
import { PRODUCT_OPERATION_ACCESS_RIGHTS } from '@openkit/config-schema';
import {
  type ActorRef,
  canonicalJsonText,
  compareCodeUnits,
  deriveEntityId,
  isEntityId,
  type KernelAuditEvent,
  readRetainedV1,
} from '@openkit/protocol';
import { policyDigest, sha256CanonicalJson, sha256Hex } from '@openkit/protocol/digest';
import {
  buildWorkerCanonicalTerminalEventRecord,
  WorkerCanonicalTerminalEventDataSchema,
} from '@openkit/worker-protocol';
import Database from 'better-sqlite3';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import type { z } from 'zod';
import { auditEventFromRow, recordServerAuditEvent } from '../audit-events.js';
import { requireCurrentDeploymentAdmin } from '../auth/access-token-store.js';
import type { Actor } from '../auth/identity.js';
import { validatePolicyDocument } from '../policy/statements.js';
import { findNamedAgentEnvironmentPackageSnapshot } from '../runtime/aep-snapshot-ledger.js';
import {
  abandonCoreImageJournal,
  hasCoreIdleCleanupConsumption,
  isIdleDeleteReceiptFor,
  isSandboxReleaseRefusalFenced,
  localCoreJournalIntent,
  readCoreHarnessConsumption,
  readCoreIdleDeleteReceipt,
  readSandboxReleaseRefusalFence,
  readSandboxReleaseRefusalOrder,
  sandboxReleaseRefusalExecutionId,
  settleCoreIdleDeleteReceipt,
  settleCoreIdleJournal,
} from '../runtime/core-journal-records.js';
import {
  acceptSchedulerExecutionObservation,
  closeSchedulerExecutionAttemptWithFence,
  closeSchedulerExecutionAttemptWithoutEffects,
  EXECUTION_ATTEMPT_BUDGET_MS,
  markSchedulerExecutionAttemptClosing,
  readReleasedSandboxRefusalPredecessor,
  recordSchedulerExecutionGrantInDb,
  requireSchedulerExecutionAttempt,
  type SchedulerExecutionAttemptRecord,
  schedulerExecutionCorrelation,
} from '../runtime/execution-attempt-records.js';
import {
  applyOriginalWorkspaceStop,
  CORE_CONTAINMENT_EXECUTION_DEFINITION,
  CORE_IDLE_CLEANUP_EXECUTION_DEFINITION,
  CORE_IMAGE_ACQUIRE_EXECUTION_DEFINITION,
  CORE_SCHEDULER_EXECUTION_DEFINITION,
  CORE_SCHEDULER_LIFECYCLE_DEFINITION,
  CORE_WORKSPACE_RECOVERY_EXECUTION_DEFINITION,
  type ControlExecutionJournalInput,
  commitKernelExecutionEvidenceInDb,
  decodeExecutionJournalIntent,
  decodeExecutionJournalSpan,
  encodeExecutionJournalValue,
  executionJournalProcessWitness,
  inspectKernelExecutionEvidence,
  inspectKernelExecutionReleaseInDb,
  inspectKernelProofReceipt,
  readExecutionJournalEndedStep,
  readExecutionJournalInvocation,
  readExecutionJournalLinkedInspections,
  readExecutionJournalRoot,
  readKernelSchedulerGrantInDb,
  readNanoHostCreateReservationState,
  readRetainedExecutionJournalIntent,
  releaseKernelExecutionScopesInDb,
  retirementInspectionRef,
  schedulerPreparationClockAllowsOperation,
  settleExecutionJournalStep,
  settleRetirementInspectionResult,
  WORKSPACE_WORKER_TURN_EXECUTION_DEFINITION,
  workerCollectionLossStepId,
  writeExecutionJournalIntent,
  writeRetirementInspectionStep,
} from '../runtime/execution-journal.js';
import {
  readConsumedIdleDelete,
  readIdleDeleteAuthority,
} from '../runtime/execution-reconciler.js';
import type {
  EndedExecutionStep,
  ExecutionInvocationCarriage,
  ExecutionJournalExecution,
  ExecutionJournalIntent,
  ExecutionStepRef,
} from '../runtime/execution-step-journal.js';
import { nonClosedSandboxAttempts } from '../runtime/idle-cleanup-records.js';
import { nanoHostStartupDeadline } from '../runtime/nanohost-attempt-clocks.js';
import {
  type NanoHostRetirementProof,
  NanoHostRetirementProofSchema,
  nanoHostRetirementProofOperation as operation,
  readOriginalNanoHostReleaseSubject as originalRelease,
  nanoHostRetirementProofRef as proofRef,
  readCreateOccurrence,
  readCreateOrReservationOccurrence,
  readOriginalNanoHostEffectCensus,
  readOriginalNanoHostInspectionNoSend,
  readOriginalNanoHostRetirementProof,
  retainOriginalCreateInWorkspace,
} from '../runtime/nanohost-create-journal.js';
import {
  createNanoHostEffectRequest,
  type NanoHostCreatorSession,
  nanoHostIncarnationIdFromBackendSessionId,
  workerEnvironmentEffectRequestId,
} from '../runtime/nanohost-effect-identity.js';
import {
  claimIdleSandboxDrainRecords,
  expireNanoHostSealedInspectionSlot,
  readIdleSandboxHarnesses,
  readNanoHostReadyBindingCleanup,
  sealRc2SandboxHarnessIngress,
  transitionNanoHostParticipantClaims,
} from '../runtime/nanohost-harness-records.js';
import { getNanoHostRuntimeTarget } from '../runtime/nanohost-runtime-target-records.js';
import {
  listWorkspaceRuntimeEvidence,
  workerBackendTeardownEvidenceId,
} from '../runtime/runtime-evidence.js';
import {
  getWorkerBackendSession,
  getWorkerBackendSessionByPackage,
  markWorkerBackendWorkspaceHandoffComplete,
  readNanoHostCreatorForSession,
  readNanoHostOriginalPlacement,
  readNanoHostOriginalPlacementForSandbox,
  readNanoHostSubmissionPlacement,
  readNanoHostWorkerLease,
  readNanoHostWorkerRouteBinding,
  transitionWorkerBackendSessionState,
  type WorkerBackendSessionRecord,
} from '../runtime/worker-backend-session-records.js';
import { isWorkerCancellationFinalCause } from '../runtime/worker-control-final-receipt.js';
import {
  canonicalStopReasonForAcceptedWorkerFinalStatus,
  getWorkerControlAcceptedFinalStatus,
  turnStatusForCanonicalWorkerStopReason,
} from '../runtime/worker-control-records.js';
import {
  inspectNanoHostWorkerFinalSequences,
  matchesAcceptedWorkerControlSequence,
} from '../runtime/worker-control-sequences.js';
import type { WorkerEnvironmentStorageInspection } from '../runtime/worker-environment-runtime-effects.js';
import {
  getWorkerStorageBinding,
  getWorkerStorageBindingForSandbox,
  releaseWorkerStorageAttachment,
} from '../runtime/worker-storage-binding-records.js';
import { listWorkspaceReconciliationRecords } from '../runtime/workspace-reconciliation-read.js';
import {
  type CoreSchedulerQueueEntry,
  requireSchedulerAdmissionEntry,
  requireSchedulerExecutionAttemptAdmissionContext,
  transitionClaimedSchedulerAdmission,
} from '../scheduler-records.js';
import { readAppliedNanoHostPhysicalEpochFence } from './command-request-records.js';
import type {
  ExecutionGrant,
  ExecutionHandoff,
  ExecutionProofIntent,
  ExecutionProofReceipt,
  NanoHostCoreReads,
} from './control-kernel-port.js';
import type { KernelExecutionEvidence } from './control-kernel-proof-codecs.js';
import { commandInputHash, readWorkerCollectionLoss } from './control-store-input.js';
import { ControlProductPreconditionError, readProduct } from './control-store-product-records.js';
import {
  assertControlProductWriter,
  terminalEventMatchesTerminal,
} from './control-store-products.js';
import {
  type ControlCoreIdleDeleteResult,
  type ControlCoreImageResult,
  type ControlCoreJournalInput,
  type ControlCoreNanoHostAcceptedFinalResult,
  ControlCoreNanoHostAcceptedFinalResultSchema,
  type ControlCoreRetirementInspectionIntent,
  type ControlCoreRetirementInspectionResult,
  type ControlNanoHostAttemptAbandonmentInput,
  type ControlNanoHostFirstSubmissionInput,
  type ControlNanoHostFirstSubmissionResult,
  ControlNanoHostFirstSubmissionResultSchema,
  type ControlNanoHostMaterializationPreparationInput,
  type ControlNanoHostPreparationReleaseInput,
  type ControlNanoHostReadyBindingPreparationReleaseInput,
  type ControlNanoHostTerminalReleaseInput,
  type ControlNanoHostUnusedPreparationReleaseInput,
  CoreJournalRefusal,
  CoreNanoHostFinalIntakeSchema,
  type RetirementInspectionIntent,
  RetirementInspectionIntentSchema,
  RetirementInspectionReceiptSchema,
  readCoreJournalLineage,
  type SandboxReleaseRefusalAttachmentSchema,
  SECURITY_CONTAINMENT_LIMITS,
  type UndeliveredRefusalSuccessorSchema,
} from './core-journal-codecs.js';
import type { CoreWriteOriginalKey, CoreWriteReadbackEvidence } from './core-write-original-key.js';
import {
  type CoreDb,
  openAdmittedWorkspaceReadDb,
  readWorkspaceLifecycle,
  serverStoragePath,
  type WorkspaceDb,
} from './db.js';
import type { DesiredStepTransition } from './desired-object-decide.js';
import { ExecutionAttemptRefusal } from './execution-attempt-codecs.js';
import type { ControlHarnessLifecycleInput } from './harness-lifecycle-codecs.js';
import {
  commitRetirementInspectionSettlementInDb,
  createCoreHostObligationHooks,
  evaluateRetainedExactStopForIdleDelete,
  isImageDesiredObjectAlreadyObservable,
  readbackSandboxAllocationByOriginalKey,
  withdrawCancelledImageDesiredObject,
} from './host-desired-obligations.js';
import { createNanoHostCoreReads } from './nanohost-core-reads.js';
import {
  applyNanoHostDesiredObjectsMutation,
  readNanoHostDesiredObject,
} from './nanohost-desired-objects-native.js';
import {
  NanoHostWorkerRetirementCoveredSchema,
  nanoHostPhysicalCleanupFenceRef,
} from './nanohost-recovery-codecs.js';
import {
  type NanoHostPhysicalCleanupReceipt,
  type NanoHostRecoveryLease,
  readNanoHostCleanupOnly,
  readNanoHostInitialImageDecision,
  readNanoHostPhysicalCleanupReceipt,
  readNanoHostPreparationOccurrence,
  readNanoHostRecoveryLease,
  verifyNanoHostPreparationCleanupPlacement,
  verifyNanoHostTerminalDrainAndRevocation,
} from './nanohost-recovery-native.js';
import {
  idleRetirementMemberIds,
  indexRetirementSessions,
  matchesDetachedRetirementTargets,
  readHeldRetirementStop,
} from './nanohost-retirement-native.js';
import {
  type NanoHostWorkerFinalDecision,
  nanoHostWorkerFinalDecisionFingerprint,
  readRetainedNanoHostSubmission,
} from './nanohost-submitted-lease.js';
import {
  inspectNanoHostWorkerBinding,
  matchesNanoHostWorkerLineage,
  nanoHostWorkerBindingLiveness,
  nanoHostWorkerCancellationFinalEligible,
  nanoHostWorkerLineage,
} from './nanohost-worker-binding.js';
import { StoredEventV1Schema } from './retained-work-events-v1.js';
import { StoredItemPayloadV1Schema } from './retained-work-items-v1.js';
import type { NativeRuntimePolicyPublication } from './runtime-policy-publication.js';
import { readCommittedAllocationByCreateKey } from './sandbox-allocation-read.js';
import { completeSandboxStopAtomicInTransaction } from './sandbox-stop-atomic.js';
import { recordContainmentGapInDb } from './security-canary-audit-native.js';
import type {
  ControlStandaloneAuditInput,
  SecurityCanaryAuditObservation,
} from './standalone-audit-codecs.js';
import {
  type StorageDecision,
  type StorageReceiptLookup,
  type StorageResult,
  storageRequestId,
} from './storage-owner.js';
import { readOriginalTurnRun, readTurnSandboxRun } from './turn-launch-records.js';
import { BackendSessionRefusal } from './worker-backend-session-codecs.js';
import {
  type ControlWorkerFinalStatusCommand,
  type ControlWorkerFinalStatusResult,
  readWorkerFinalEvidenceOrNull,
  refuseWorkerFinalEvidence,
  WorkerFinalStatusRefusal,
} from './worker-control-final-status-codecs.js';
import { nativeProductScope, readNativeProductEntries } from './workspace-file-records.js';
import {
  listBackendWorkspaceHandles,
  listWorkspaceMaterializationRecords,
  requireCompleteBackendWorkspaceHandleHandoff,
} from './workspace-handoff-read.js';

function requireNanoHostEvidence<T>(result: StorageResult<'nanohost', T> | undefined): T {
  if (result?.state !== 'ready')
    throw new CoreJournalRefusal('Admitted NanoHost evidence is unavailable.');
  return result.value;
}

function requireCoreImageTarget(
  target: ControlCoreImageResult['target'],
  nanoHost?: NanoHostCoreReads
) {
  const admitted = requireNanoHostEvidence(nanoHost?.readTarget(target.targetId));
  if (
    !admitted?.predecessorFenced ||
    !admitted.ready ||
    admitted.targetId !== target.targetId ||
    admitted.identityId !== target.identityId ||
    admitted.deploymentId !== target.deploymentId ||
    admitted.connectionGeneration !== target.connectionGeneration ||
    admitted.physicalEpoch !== target.physicalEpoch
  )
    throw new CoreJournalRefusal('Image execution provenance is unavailable.');
}

function imageTargetBinding(target: ControlCoreImageResult['target']): string {
  return `nanohost-target/v1:${target.deploymentId}:${target.targetId}:${target.connectionGeneration}:${target.physicalEpoch}`;
}

const imageTargetAuthorityPrefix = 'image-acquire-target/v1:';

function imageTargetAuthority({
  targetId,
  identityId,
  deploymentId,
  physicalEpoch,
}: ControlCoreImageResult['target']): string {
  // A re-admitted connection can return the original result from the same live Runtime Epoch.
  return (
    imageTargetAuthorityPrefix +
    commandInputHash({ targetId, identityId, deploymentId, physicalEpoch })
  );
}

/** Resolves the original acquisition by request ID, without granting permission to send it. */
export function readCoreImageAcquisitionRef(
  db: CoreDb,
  requestId: string
): ControlCoreImageResult['ref'] | null {
  const rows = db.sqlite
    .prepare(`SELECT s.execution_id, s.step_id FROM control_execution_steps s
      JOIN control_executions r ON r.id = s.execution_id
      WHERE r.definition_version = ?
        AND json_extract(s.invocation_json, '$.carriage.operation') = 'image.acquire'
        AND json_extract(s.invocation_json, '$.carriage.requestId') = ?
        AND json_extract(s.control_json, '$.kind') = 'resolve-setup'
      LIMIT 2`)
    .all(CORE_IMAGE_ACQUIRE_EXECUTION_DEFINITION, requestId) as {
    execution_id: string;
    step_id: string;
  }[];
  if (rows.length > 1) throw new CoreJournalRefusal('Original image invocation is ambiguous.');
  const row = rows[0];
  return row
    ? {
        execution: { owner: { kind: 'server' }, executionId: row.execution_id },
        stepId: row.step_id,
      }
    : null;
}

/** Out-of-band worker runtime hooks for Core journal execution (never placed inside frozen commands, D1-W11-3). */
export interface CoreJournalWorkerHooks {
  readonly beforeWithdrawDecision?: (() => void) | undefined;
}

/**
 * Settles an admitted image result inside the active `core.sqlite` writer transaction (S3 / S8).
 * Called directly from `apply-sync` (with `skipNanoHostPeerCheck: true` because the Sync observer is
 * already authenticated) as well as from standalone `applyControlCoreImageResult`.
 */
export function applyCoreImageResultInDb(
  db: CoreDb,
  { ref, settlement, target }: ControlCoreImageResult,
  nanoHost: NanoHostCoreReads | undefined,
  options?: { readonly skipNanoHostPeerCheck?: boolean | undefined },
  _decision?: DesiredStepTransition
): string {
  if (!db.sqlite.inTransaction || db.sqlite.readonly)
    throw new CoreJournalRefusal('Image result requires the Core writer transaction.');
  if (!options?.skipNanoHostPeerCheck) {
    requireCoreImageTarget(target, nanoHost);
  }
  const occurrence = readCoreImageAcquisitionRef(db, settlement.requestId);
  if (!occurrence) throw new CoreJournalRefusal('Original image invocation is unavailable.');
  if (!isDeepStrictEqual(occurrence, ref))
    throw new CoreJournalRefusal('Original image invocation conflicts.', 'image_result_conflict');
  const original = readExecutionJournalInvocation(db, ref);
  const candidate = [
    `artifact/v1:${settlement.authoredArtifactId}:${settlement.authoredArtifactVersion}:${settlement.authoredContentDigest}`,
    `image-input/v1:${settlement.inputDigest}`,
  ];
  if (
    !isDeepStrictEqual(
      original.control.authorityRefs.filter((value) =>
        value.startsWith(imageTargetAuthorityPrefix)
      ),
      [imageTargetAuthority(target)]
    ) ||
    !isDeepStrictEqual(original.control.inputRefs, candidate) ||
    !isDeepStrictEqual(original.control.target, {
      backendKind: 'nanohost',
      targetId: target.targetId,
      allocationRef: null,
    })
  )
    throw new CoreJournalRefusal(
      'Image result conflicts with its admitted candidate or target.',
      'image_result_conflict'
    );

  const digest = commandInputHash(settlement);
  const success = settlement.outcome.kind === 'success';
  const state = success ? 'completed' : 'failed';
  const late = original.state === 'unknown' && original.control.outputRefs.length === 0;
  const consumeId = `${ref.stepId}:consume`;
  if (late) {
    const receipts = readExecutionJournalLinkedInspections(db, ref)
      .map(({ inspection }) => inspection)
      .filter((inspection) => inspection.control.kind === 'consume-receipt');
    if (receipts.length > 0) {
      const receipt = receipts[0]!;
      if (
        receipts.length !== 1 ||
        receipt.ref.execution.executionId !== ref.execution.executionId ||
        receipt.ref.stepId !== consumeId ||
        receipt.state !== state ||
        receipt.control.fingerprint !== digest ||
        !isDeepStrictEqual(receipt.control.outputRefs, [digest])
      )
        throw new CoreJournalRefusal('Image result replay conflicts.', 'image_result_conflict');
      return digest;
    }
  } else if (original.state !== 'intent') {
    if (original.state !== state || !isDeepStrictEqual(original.control.outputRefs, [digest]))
      throw new CoreJournalRefusal('Image result replay conflicts.', 'image_result_conflict');
    return digest;
  }

  let root = readExecutionJournalRoot(db, ref.execution);
  const row = db.sqlite
    .prepare('SELECT span_json FROM control_execution_steps WHERE execution_id = ? AND step_id = ?')
    .get(ref.execution.executionId, ref.stepId) as { span_json: string };
  let span = decodeExecutionJournalSpan(JSON.parse(row.span_json));
  const now = BigInt(Date.now()) * 1_000_000n;
  const earliestEnd = span.endTimeUnixNano ?? span.startTimeUnixNano;
  // biome-ignore lint/complexity/useMathMinMax: nanosecond clocks use bigint.
  const endedAt = now < earliestEnd ? earliestEnd : now;
  let decidingRef: ExecutionStepRef = ref;
  if (late) {
    // A result after abandonment acknowledges the receiver receipt and leaves the original hold.
    const consumeSpan = {
      ...span,
      spanId: randomBytes(8).toString('hex'),
      parentSpanId: root.span.spanId,
      name: 'image.acquire result reconciliation',
      startTimeUnixNano: endedAt,
      endTimeUnixNano: null,
      status: { code: 'UNSET' },
      attributes: [],
      events: [],
      links: [
        {
          traceId: span.traceId,
          spanId: span.spanId,
          flags: span.flags,
          attributes: [],
          droppedAttributesCount: 0,
        },
      ],
    } as const;
    decidingRef = writeExecutionJournalIntent(db, {
      execution: { ...root, span: { ...root.span, endTimeUnixNano: null } },
      stepId: consumeId,
      parentStepId: null,
      parent: null,
      inspectedStep: ref,
      carriage: original.carriage,
      control: {
        ...original.control,
        kind: 'consume-receipt',
        target: null,
        invocationId: `${original.control.invocationId}:consume`,
        outputRefs: [],
        fingerprint: digest,
        retryPermitted: false,
        deadlineUnixNano: null,
      },
      span: consumeSpan,
    }).ref;
    span = consumeSpan;
    root = readExecutionJournalRoot(db, ref.execution);
  }
  const closes = success && !late;
  settleExecutionJournalStep(db, {
    ref: decidingRef,
    expectedExecutionRevision: root.revision,
    state,
    outputRefs: [digest],
    span: { ...span, endTimeUnixNano: endedAt, status: { code: success ? 'OK' : 'ERROR' } },
    nextPhase: closes ? 'closed' : 'closing',
    terminalCause: root.terminalCause ?? (success ? null : 'Image acquisition failed.'),
    exclusionRefs: closes ? [] : root.exclusionRefs,
  });
  return digest;
}

/** Settles an admitted result or inspects its original decision within the Core writer frame. */
export function applyControlCoreImageResult(
  db: CoreDb,
  input: ControlCoreImageResult,
  nanoHost: NanoHostCoreReads | undefined,
  decision?: DesiredStepTransition
): string {
  return applyCoreImageResultInDb(db, input, nanoHost, undefined, decision);
}

/** Qualifies one Native anchor against the original Core preparation under pinned owner reads. */
export function requireCoreNanoHostMaterializationPreparation(
  db: CoreDb,
  input: ControlNanoHostMaterializationPreparationInput,
  readers: {
    readonly nanoHost: Pick<NanoHostCoreReads, 'readTarget'>;
    readonly readSelectedInput: (admission: CoreSchedulerQueueEntry) => boolean;
  }
) {
  if (!db.sqlite.inTransaction)
    throw new ExecutionAttemptRefusal('Native materialization requires its Core snapshot.');
  const attempt = requireSchedulerExecutionAttempt(db, input.attemptId);
  const admission = requireSchedulerExecutionAttemptAdmissionContext(db, attempt.attemptId);
  if (
    attempt.backendId !== 'nanohost' ||
    attempt.phase !== 'open' ||
    attempt.deadline !== null ||
    attempt.terminalCause !== null ||
    attempt.outcomeRef !== null ||
    attempt.fenceRef !== null ||
    admission.status !== 'admitted' ||
    attempt.queueEntryId !== input.queueEntryId ||
    admission.inputHash !== input.admissionHash ||
    !isDeepStrictEqual(admission.inputRef, input.selectedInput) ||
    attempt.workspaceId !== input.workspaceId ||
    attempt.threadId !== input.threadId ||
    attempt.turnId !== input.turnId ||
    attempt.launchId !== input.launchId ||
    attempt.inputRef !== input.inputRef ||
    attempt.bindingRef !== input.bindingRef
  )
    throw new ExecutionAttemptRefusal('Native materialization has no exact original Core claim.');

  const startupDeadline = nanoHostStartupDeadline(attempt);
  const observed = Date.parse(input.observedAt ?? new Date().toISOString());
  if (!(observed >= Date.parse(attempt.updatedAt) && observed < Date.parse(startupDeadline)))
    throw new ExecutionAttemptRefusal('Native materialization has no original startup allowance.');
  const operationId = attempt.operationId;
  const grant = db.sqlite
    .prepare('SELECT 1 FROM control_executions WHERE id = ?')
    .get(attempt.attemptId);
  if (
    grant ||
    attempt.disposition !== (operationId === null ? 'not_accepted' : 'accepted') ||
    !schedulerPreparationClockAllowsOperation(
      db,
      attempt.attemptId,
      {
        operationId,
        turnId: attempt.turnId,
        admissionHash: admission.inputHash,
        actor: admission.triggerActor,
        started: BigInt(Date.parse(attempt.createdAt)) * 1_000_000n,
        startupDeadline: BigInt(Date.parse(startupDeadline)) * 1_000_000n,
      },
      BigInt(observed) * 1_000_000n
    )
  )
    throw new ExecutionAttemptRefusal(
      'Native materialization has no acknowledged preparation operation.'
    );

  if (!readers.readSelectedInput(admission))
    throw new ExecutionAttemptRefusal(
      'Native materialization has no exact selected Workspace input.'
    );
  const result = readers.nanoHost.readTarget(input.target.targetId);
  const target = result.state === 'ready' ? result.value : null;
  if (
    !target?.predecessorFenced ||
    !target.ready ||
    target.targetId !== input.target.targetId ||
    target.identityId !== input.target.identityId ||
    target.deploymentId !== input.target.deploymentId ||
    target.connectionGeneration !== input.target.connectionGeneration ||
    target.physicalEpoch !== input.target.physicalEpoch
  )
    throw new ExecutionAttemptRefusal('Native materialization has no exact Native placement.');
  return { attempt, preparationOperation: operationId, startupDeadline, target: input.target };
}

/** Decides the ordinary NanoHost submit under the pinned Core, Native and Workspace owners. */
export function admitNanoHostFirstSubmissionInDb(
  coreDb: CoreDb,
  input: ControlNanoHostFirstSubmissionInput,
  readers: {
    readonly nanoHost: Parameters<typeof readNanoHostSubmissionPlacement>[0] | null;
    readonly workspace: WorkspaceDb | null;
  }
): ControlNanoHostFirstSubmissionResult {
  if (!coreDb.sqlite.inTransaction || coreDb.sqlite.readonly)
    throw new ExecutionAttemptRefusal('Execution grant requires the Core writer transaction.');
  return coreDb.sqlite.transaction(() => {
    const attempt = requireSchedulerExecutionAttempt(coreDb, input.attemptId);
    const admission = requireSchedulerExecutionAttemptAdmissionContext(coreDb, input.attemptId);
    const { attemptId, launchId, inputRef, bindingRef, workspaceId, threadId, turnId } = attempt;
    if (attempt.backendId !== 'nanohost' || !launchId || !inputRef || !bindingRef)
      throw new ExecutionAttemptRefusal('Submission has no finalized package or assigned binding.');
    const operationId = commandInputHash({ attemptId, inputRef, operation: 'submit' });
    const execution = { owner: { kind: 'server' as const }, executionId: attemptId };
    const original = readKernelSchedulerGrantInDb(coreDb, execution, operationId);
    if (
      original &&
      (original.deadline === null ||
        attempt.operationId !== operationId ||
        attempt.deadline !== original.deadline)
    )
      throw new ExecutionAttemptRefusal('Execution grant conflicts with its original operation.');

    const observedAt = input.observedAt ?? new Date().toISOString();
    const observed = Date.parse(observedAt);
    if (
      !original &&
      (admission.status !== 'admitted' ||
        !(
          observed >= Date.parse(attempt.updatedAt) &&
          observed < Date.parse(nanoHostStartupDeadline(attempt))
        ))
    )
      throw new ExecutionAttemptRefusal('Original execution clock or admission is unavailable.');
    // The original deadline recovers the first decision clock even when a replay arrives much later.
    const submittedAt =
      original && original.deadline
        ? Date.parse(original.deadline) - EXECUTION_ATTEMPT_BUDGET_MS
        : observed;
    const traceId = sha256Hex(attemptId).slice(0, 32);
    const rootSpan: ExecutionJournalIntent['span'] = {
      traceId,
      spanId: sha256Hex(`${attemptId}:submission`).slice(0, 16),
      flags: 0,
      name: 'NanoHost Worker submission',
      kind: 'INTERNAL',
      startTimeUnixNano: BigInt(Date.parse(attempt.createdAt)) * 1_000_000n,
      endTimeUnixNano: null,
      status: { code: 'UNSET' },
      attributes: [],
      droppedAttributesCount: 0,
      events: [],
      droppedEventsCount: 0,
      links: [],
      droppedLinksCount: 0,
      instrumentationScope: {
        name: 'openkit.nanocore.runtime',
        attributes: [],
        droppedAttributesCount: 0,
      },
      resource: { attributes: [], droppedAttributesCount: 0 },
    };
    const storage = admission.workerStorageChoice;
    const placement = { ...input.placement, workspaceId, threadId, launchId };
    const proposal: ExecutionJournalIntent = {
      execution: {
        ref: execution,
        definitionVersion: CORE_SCHEDULER_EXECUTION_DEFINITION,
        workId: turnId,
        fingerprint: admission.inputHash,
        exclusionRefs: [
          `workspace:${workspaceId}`,
          `thread:${threadId}`,
          `turn:${turnId}`,
          `session:${launchId}`,
          ...(storage?.kind === 'selected' ? [storage.storageRef] : []),
        ],
        span: rootSpan,
      },
      stepId: 'submit',
      parentStepId: null,
      parent: null,
      inspectedStep: null,
      carriage: { operation: 'submit', requestId: operationId, sequence: null, bindingRef },
      control: {
        definitionVersion: CORE_SCHEDULER_EXECUTION_DEFINITION,
        kind: 'admit',
        target: {
          backendKind: 'nanohost',
          targetId: placement.runtimeTargetId,
          allocationRef: bindingRef,
        },
        workId: turnId,
        operationId,
        invocationId: operationId,
        attemptId,
        actor: admission.triggerActor,
        inputRefs: [inputRef],
        outputRefs: [],
        fingerprint: admission.inputHash,
        permittingDecisionRef: null,
        authorityRefs: [admission.queueEntryId, commandInputHash(placement)],
        retryDeclarationRef: null,
        retryPermitted: false,
        deadlineUnixNano: null,
        physicalFenceRefs: [],
      },
      span: {
        ...rootSpan,
        spanId: sha256Hex(operationId).slice(0, 16),
        parentSpanId: rootSpan.spanId,
        startTimeUnixNano: BigInt(submittedAt) * 1_000_000n,
      },
    };
    const { state } = recordSchedulerExecutionGrantInDb(
      coreDb,
      {
        attemptId,
        operationId,
        generation: String(placement.connectionGeneration),
        proposal,
        submission: true,
        now: () => observedAt,
      },
      (grant) => {
        const { nanoHost, workspace } = readers;
        if (
          !nanoHost ||
          workspace?.workspaceId !== workspaceId ||
          workspace.dataRoot !== coreDb.dataRoot
        )
          return false;
        try {
          const session = readNanoHostSubmissionPlacement(nanoHost, grant, placement);
          if (
            !session ||
            (!original &&
              isSandboxReleaseRefusalFenced(
                coreDb,
                sandboxReleaseRefusalExecutionId(
                  session.runtimeTargetId,
                  session.originPhysicalEpoch,
                  session.sandboxBindingRef
                )
              ))
          )
            return false;
          const pkg = findNamedAgentEnvironmentPackageSnapshot(
            workspace,
            workspaceId,
            launchId,
            inputRef
          )?.snapshot;
          if (pkg?.scope.turnId !== turnId || pkg.scope.threadId !== threadId) return false;
          requireCompleteBackendWorkspaceHandleHandoff(workspace, pkg, {
            backendKind: session.backendKind,
            backendVersion: session.backendVersion,
            workerSessionId: session.backendSessionId,
          });
          return true;
        } catch {
          return false;
        }
      }
    );
    return ControlNanoHostFirstSubmissionResultSchema.parse({
      state,
      attempt: requireSchedulerExecutionAttempt(coreDb, attemptId),
    });
  })();
}

type FailedStartCoordinates = Pick<
  SchedulerExecutionAttemptRecord,
  'attemptId' | 'queueEntryId' | 'launchId' | 'inputRef' | 'bindingRef'
>;

/** Closes the exact never-submitted attempt only after its pinned peer evidence agrees. */
export function closeNanoHostFailedStartInDb(
  db: CoreDb,
  input: FailedStartCoordinates & { readonly observedAt?: string },
  verifyNoEffects: (original: SchedulerExecutionAttemptRecord) => boolean
): SchedulerExecutionAttemptRecord {
  if (!db.sqlite.inTransaction || db.sqlite.readonly)
    throw new ExecutionAttemptRefusal('Failed-start closure requires the Core writer transaction.');
  return db.sqlite.transaction(() => {
    const attempt = requireSchedulerExecutionAttempt(db, input.attemptId);
    const admission = requireSchedulerExecutionAttemptAdmissionContext(db, attempt.attemptId);
    if (
      attempt.backendId !== 'nanohost' ||
      admission.status !== 'admitted' ||
      attempt.queueEntryId !== input.queueEntryId ||
      attempt.launchId !== input.launchId ||
      attempt.inputRef !== input.inputRef ||
      attempt.bindingRef !== input.bindingRef ||
      attempt.disposition !== 'not_accepted' ||
      attempt.operationId !== null ||
      attempt.deadline !== null ||
      attempt.outcomeRef !== null ||
      attempt.fenceRef !== null ||
      (attempt.terminalCause !== null && attempt.terminalCause !== 'turn-start-failed') ||
      (attempt.phase === 'closed' && attempt.terminalCause !== 'turn-start-failed')
    )
      throw new ExecutionAttemptRefusal(
        'Failed-start closure conflicts with the original attempt.'
      );
    const successor = db.sqlite
      .prepare(`SELECT 1 FROM scheduler_execution_attempts AS other
        JOIN scheduler_execution_attempts AS original ON original.attempt_id = ?
        WHERE other.attempt_id <> original.attempt_id AND (
          (other.turn_id = original.turn_id AND other.rowid > original.rowid) OR
          (other.launch_id = original.launch_id AND other.phase <> 'closed')
        ) LIMIT 1`)
      .get(attempt.attemptId);
    const grantRoot = db.sqlite
      .prepare('SELECT 1 FROM control_executions WHERE id = ?')
      .get(attempt.attemptId);
    if (successor || grantRoot)
      throw new ExecutionAttemptRefusal('Failed-start closure has competing execution authority.');

    // Unused-anchor inspection reads the closed phase. Refusal rolls back this uncommitted CAS.
    const closed = closeSchedulerExecutionAttemptWithoutEffects(db, {
      attemptId: attempt.attemptId,
      noOutstandingEffects: true,
      cause: 'turn-start-failed',
      ...(input.observedAt === undefined ? {} : { now: () => input.observedAt! }),
    });
    if (!verifyNoEffects(closed))
      throw new ExecutionAttemptRefusal('Failed-start closure has no positive peer proof.');
    return closed;
  })();
}

type FinalCommand = ControlWorkerFinalStatusCommand;
type FinalNativeReader = Parameters<typeof inspectNanoHostWorkerBinding>[0];
/** Reads both immutable facts left by the Core failure close on one snapshot. */
export function readCoreWorkerFailureClose(db: CoreDb, attemptId: string) {
  return db.sqlite
    .transaction(() => {
      const attempt = requireSchedulerExecutionAttempt(db, attemptId);
      if (
        attempt.phase === 'open' ||
        (attempt.phase === 'closing' && isWorkerCancellationFinalCause(attempt.terminalCause)) ||
        hasCoreWorkerFinalIntake(db, attemptId)
      )
        return null;
      return attempt;
    })
    .deferred();
}

const finalIntakeStepId = 'worker-final-intake';

/** A retained final intake keeps generic failure writers off this exact attempt. It supplies no outcome. */
export function hasCoreWorkerFinalIntake(db: CoreDb, attemptId: string): boolean {
  return Boolean(
    db.sqlite
      .prepare('SELECT 1 FROM control_execution_steps WHERE execution_id=? AND step_id=?')
      .get(attemptId, finalIntakeStepId)
  );
}

function workerFinalBindingRefusal(
  reason: 'binding-not-found' | 'lineage-mismatch' | 'reconnect-required' | 'attempt-not-live'
): never {
  if (reason === 'binding-not-found')
    throw new WorkerFinalStatusRefusal(
      'worker_control_unauthorized',
      'Worker control request is missing a valid sandbox token.',
      401
    );
  if (reason === 'lineage-mismatch')
    throw new WorkerFinalStatusRefusal(
      'worker_control_lineage_mismatch',
      'Worker control request lineage does not match the durable lease binding.',
      403
    );
  if (reason === 'reconnect-required')
    throw new WorkerFinalStatusRefusal(
      'worker_control_reconnect_required',
      'Worker control session must reconnect after NanoCore restart.',
      503
    );
  throw new WorkerFinalStatusRefusal(
    'worker_control_lease_not_live',
    'Worker control request lease is not live.',
    403
  );
}

function workerFinalConflict(): never {
  throw new WorkerFinalStatusRefusal(
    'worker_control_sequence_conflict',
    'Worker final conflicts with its retained original.',
    409
  );
}

function readOriginalWorkerFinalBinding(
  db: CoreDb,
  sqlite: FinalNativeReader,
  input: FinalCommand
) {
  if (!sqlite.readonly)
    throw new CoreJournalRefusal('Worker final requires the admitted NanoHost reader.');
  const owner = { sqlite };
  const session = getWorkerBackendSessionByPackage(owner, input.lineage.packageSnapshotId);
  const original = session && readRetainedNanoHostSubmission(db, session.attemptId);
  if (!original) workerFinalBindingRefusal('binding-not-found');
  const native = inspectNanoHostWorkerBinding(sqlite, original, {
    lineage: input.lineage,
    sandboxBindingRef: input.sandboxBindingRef,
    tokenHash: input.tokenHash,
    tokenFamily: 'worker-control',
  });
  if (native.status === 'rejected') workerFinalBindingRefusal(native.reason);
  return { native, grant: original.lease.grant };
}

/** Reads both independently accepted Native records and their exact stored sequence receipts. */
function hasExactNativeWorkerFinal(
  sqlite: FinalNativeReader,
  input: FinalCommand,
  decision: NanoHostWorkerFinalDecision
): boolean {
  const {
    lineage,
    payload: { sequence, terminalData },
  } = input;
  const event = buildWorkerCanonicalTerminalEventRecord({ data: terminalData, lineage, sequence });
  const rows = sqlite
    .prepare(`SELECT operation, schema_version AS schemaVersion,
    record_json AS recordJson, accepted_at AS acceptedAt
    FROM worker_control_records
    WHERE workspace_id=? AND thread_id=? AND turn_id=? AND launch_id=?
      AND package_snapshot_id=? AND request_id IS ? AND record_key=? AND sequence=?
      AND operation IN ('final_status', 'event_append') LIMIT 3`)
    .all(
      lineage.workspaceId,
      lineage.threadId,
      lineage.turnId,
      lineage.launchId,
      lineage.packageSnapshotId,
      lineage.requestId ?? null,
      String(sequence),
      sequence
    ) as {
    operation: string;
    schemaVersion: unknown;
    recordJson: string;
    acceptedAt: string;
  }[];
  const final = rows.find((row) => row.operation === 'final_status');
  const terminal = rows.find((row) => row.operation === 'event_append');
  return (
    rows.length === 2 &&
    final?.acceptedAt === decision.acceptedAt &&
    terminal?.acceptedAt === decision.eventAcceptedAt &&
    readRetainedV1(final, () =>
      isDeepStrictEqual(JSON.parse(final.recordJson), {
        ...terminalData,
        acceptedAt: decision.acceptedAt,
        sequence,
      })
    ) &&
    readRetainedV1(terminal, () => isDeepStrictEqual(JSON.parse(terminal.recordJson), event)) &&
    matchesAcceptedWorkerControlSequence(
      { sqlite },
      {
        lineage,
        operation: 'final_status',
        sequence,
        fingerprint: canonicalJsonText({ ...terminalData, lineage, sequence }),
      }
    ) === true &&
    matchesAcceptedWorkerControlSequence(
      { sqlite },
      {
        lineage,
        operation: 'event_append',
        sequence,
        fingerprint: canonicalJsonText(event),
      }
    ) === true
  );
}

function readCoreWorkerFinalIntake(
  db: CoreDb,
  grant: NanoHostWorkerFinalDecision['grant'],
  input: FinalCommand
): NanoHostWorkerFinalDecision | null {
  const ref = { execution: grant.execution, stepId: finalIntakeStepId };
  if (!hasCoreWorkerFinalIntake(db, grant.execution.executionId)) return null;
  const step = readExecutionJournalInvocation(db, ref);
  const [kind, acceptedAt, eventAcceptedAt] = step.control.outputRefs;
  if (
    step.state !== 'completed' ||
    step.control.kind !== 'observe' ||
    step.control.attemptId !== grant.attemptId ||
    step.control.operationId !== grant.operationId ||
    step.control.fingerprint !== nanoHostWorkerFinalDecisionFingerprint(input) ||
    !isDeepStrictEqual(step.control.authorityRefs, [commandInputHash(grant)]) ||
    !isDeepStrictEqual(step.carriage, {
      operation: finalIntakeStepId,
      requestId: grant.operationId,
      sequence: input.payload.sequence,
      bindingRef: grant.bindingRef,
    }) ||
    step.control.outputRefs.length !== 3
  )
    workerFinalConflict();
  const original = CoreNanoHostFinalIntakeSchema.parse({
    kind,
    acceptedAt,
    eventAcceptedAt,
    fingerprint: step.control.fingerprint,
  });
  return { ...original, grant };
}

function coreWorkerFinalProposal(
  db: CoreDb,
  decision: NanoHostWorkerFinalDecision,
  stepId: string,
  sequence: number
): ExecutionJournalIntent {
  const { grant, fingerprint, acceptedAt } = decision;
  const root = readExecutionJournalRoot(db, grant.execution);
  const admission = requireSchedulerExecutionAttemptAdmissionContext(db, grant.attemptId);
  const invocationId = `${grant.attemptId}:${stepId}`;
  const clock = BigInt(Date.parse(acceptedAt)) * 1_000_000n;
  return {
    execution: { ...root, span: { ...root.span, endTimeUnixNano: null } },
    stepId,
    parentStepId: null,
    parent: null,
    inspectedStep: null,
    carriage: {
      operation: stepId,
      requestId: grant.operationId,
      sequence,
      bindingRef: grant.bindingRef,
    },
    control: {
      definitionVersion: CORE_SCHEDULER_EXECUTION_DEFINITION,
      kind: 'observe',
      target: null,
      workId: grant.turnId,
      operationId: grant.operationId,
      attemptId: grant.attemptId,
      invocationId,
      actor: admission.triggerActor,
      inputRefs: [],
      outputRefs: [],
      fingerprint,
      permittingDecisionRef: grant.operationId,
      authorityRefs: [commandInputHash(grant)],
      retryDeclarationRef: null,
      retryPermitted: false,
      deadlineUnixNano: null,
      physicalFenceRefs: [],
    },
    span: {
      ...root.span,
      name: stepId,
      spanId: sha256Hex(invocationId).slice(0, 16),
      parentSpanId: root.span.spanId,
      // biome-ignore lint/complexity/useMathMinMax: nanosecond clocks use bigint.
      startTimeUnixNano: clock >= root.span.startTimeUnixNano ? clock : root.span.startTimeUnixNano,
      endTimeUnixNano: null,
      status: { code: 'UNSET' },
      events: [],
      links: [],
    },
  };
}

type WorkerFinalInspection =
  | { readonly kind: 'new' }
  | { readonly kind: 'applied'; readonly result: ControlWorkerFinalStatusResult };

/** Checks a pinned pair before post, or rechecks it in the deciding Core writer transaction. */
export function admitNanoHostWorkerFinalInDb(
  db: CoreDb,
  input: FinalCommand,
  sqlite: FinalNativeReader
): NanoHostWorkerFinalDecision;
export function admitNanoHostWorkerFinalInDb(
  db: CoreDb,
  input: FinalCommand,
  sqlite: FinalNativeReader,
  mode: 'inspect'
): WorkerFinalInspection;
export function admitNanoHostWorkerFinalInDb(
  db: CoreDb,
  input: FinalCommand,
  sqlite: FinalNativeReader,
  mode?: 'inspect'
): NanoHostWorkerFinalDecision | WorkerFinalInspection {
  if (
    !db.sqlite.inTransaction ||
    db.sqlite.readonly !== (mode === 'inspect') ||
    !sqlite.readonly ||
    !sqlite.inTransaction
  )
    refuseWorkerFinalEvidence();
  return db.sqlite.transaction((): NanoHostWorkerFinalDecision | WorkerFinalInspection => {
    const { native, grant } = readOriginalWorkerFinalBinding(db, sqlite, input);
    const { acceptedAt: now, eventAcceptedAt, terminalData } = input.payload;
    const observedAt = new Date(now).toISOString();
    if (grant.deadline <= observedAt) workerFinalBindingRefusal('attempt-not-live');
    const prior = readCoreWorkerFinalIntake(db, grant, input);
    if (getWorkerControlAcceptedFinalStatus({ sqlite }, input.lineage)) {
      if (!prior || !hasExactNativeWorkerFinal(sqlite, input, prior)) workerFinalConflict();
      const applied = inspectAcceptedNanoHostFinalInDb(db, sqlite, grant.attemptId);
      if (applied.state !== 'settled' || mode !== 'inspect') refuseWorkerFinalEvidence();
      const sequences = inspectNanoHostWorkerFinalSequences(
        { sqlite },
        input.lineage,
        input.payload
      );
      if (
        sequences.status !== 'accepted' ||
        !sequences.finalStatusDuplicate ||
        !sequences.eventDuplicate
      )
        workerFinalConflict();
      const { status: _status, ...result } = sequences;
      return { kind: 'applied', result };
    }
    // A decided intake without its applied outcome does not authorize replay.
    if (prior || hasSurvivingNanoHostFinalEvidence(db, sqlite, grant.attemptId, native.session))
      refuseWorkerFinalEvidence();
    const live = nanoHostWorkerBindingLiveness(native, observedAt);
    const cancellation = nanoHostWorkerCancellationFinalEligible(sqlite, native, observedAt);
    if (live.status === 'rejected' && !cancellation) workerFinalBindingRefusal(live.reason);
    if (
      cancellation &&
      !(
        (terminalData.status === 'cancelled' || terminalData.status === 'interrupted') &&
        terminalData.stopReason === 'aborted'
      )
    )
      throw new WorkerFinalStatusRefusal(
        'worker_control_lease_not_live',
        'A closing cancelled Turn accepts only a cancellation or interruption final with aborted StopReason.',
        403
      );
    let sequences: ReturnType<typeof inspectNanoHostWorkerFinalSequences>;
    try {
      sequences = inspectNanoHostWorkerFinalSequences(
        { sqlite },
        input.lineage,
        native.attempt.terminalCause === 'observation_limit_reached'
          ? { ...input.payload, requireContinuous: true }
          : input.payload
      );
    } catch {
      throw new ControlProductPreconditionError();
    }
    if (sequences.status !== 'accepted')
      throw new WorkerFinalStatusRefusal(sequences.code, sequences.message, 409);
    if (sequences.finalStatusDuplicate || sequences.eventDuplicate) refuseWorkerFinalEvidence();
    if (mode === 'inspect') return { kind: 'new' };
    const decision: NanoHostWorkerFinalDecision = {
      kind: cancellation ? 'cancellation-decided' : 'decided',
      grant,
      fingerprint: nanoHostWorkerFinalDecisionFingerprint(input),
      acceptedAt: now,
      eventAcceptedAt,
    };
    const proposal = coreWorkerFinalProposal(
      db,
      decision,
      finalIntakeStepId,
      input.payload.sequence
    );
    const entry = writeExecutionJournalIntent(db, proposal);
    const attempt = markSchedulerExecutionAttemptClosing(db, {
      attemptId: grant.attemptId,
      cause: 'worker-final-status',
      now: () => decision.acceptedAt,
    });
    const root = readExecutionJournalRoot(db, grant.execution);
    settleExecutionJournalStep(db, {
      ref: entry.ref,
      expectedExecutionRevision: root.revision,
      state: 'completed',
      outputRefs: [decision.kind, decision.acceptedAt, decision.eventAcceptedAt],
      span: {
        ...proposal.span,
        endTimeUnixNano: proposal.span.startTimeUnixNano,
        status: { code: 'OK' },
      },
      nextPhase: 'closing',
      terminalCause: attempt.terminalCause,
      exclusionRefs: root.exclusionRefs,
    });
    return decision;
  })();
}

/** The receipt occurrence depends only on the session deployment and the original submit operation. */
function acceptedNanoHostFinalReceiptOccurrence(deploymentId: string, operationId: string) {
  return {
    deploymentId,
    sourceOwner: 'nanohost',
    verb: 'apply-execution-proof',
    occurrenceKey: `worker-final-accepted:${operationId}`,
  } as const;
}

/** The deterministic `worker-final-accepted` receipt identity for one original Core intake. */
function acceptedNanoHostFinalReceiptIntent(
  deploymentId: string,
  intake: NanoHostWorkerFinalDecision,
  sequence: number
) {
  const { grant } = intake;
  const proof = {
    kind: 'submission',
    disposition: 'accepted',
    evidence: {
      backendId: 'nanohost',
      ref: `native-final/v1:${grant.attemptId}:${sequence}`,
      digest: commandInputHash({
        fingerprint: intake.fingerprint,
        acceptedAt: intake.acceptedAt,
        eventAcceptedAt: intake.eventAcceptedAt,
      }),
    },
  } as const;
  const occurrence = acceptedNanoHostFinalReceiptOccurrence(deploymentId, grant.operationId);
  const intent: ExecutionProofIntent = {
    ...occurrence,
    requestId: storageRequestId(occurrence),
    target: grant,
    expectedGeneration: grant.generation,
    inputDigest: sha256CanonicalJson(proof),
  };
  return { proof, intent };
}

/** Observes the exact accepted Native final after FULL independently of intake, handoff and release. */
export function observeAcceptedNanoHostFinalInDb(
  db: CoreDb,
  input: FinalCommand,
  sqlite: FinalNativeReader
): ControlCoreNanoHostAcceptedFinalResult {
  if (!db.sqlite.inTransaction || db.sqlite.readonly)
    throw new ExecutionAttemptRefusal('Worker final requires the Core writer transaction.');
  return db.sqlite.transaction((): ControlCoreNanoHostAcceptedFinalResult => {
    const { native, grant } = readOriginalWorkerFinalBinding(db, sqlite, input);
    const intake = readCoreWorkerFinalIntake(db, grant, input);
    if (!intake) return { state: 'unknown' };
    const verifyNative = () => hasExactNativeWorkerFinal(sqlite, input, intake);
    const { proof, intent } = acceptedNanoHostFinalReceiptIntent(
      native.session.deploymentId,
      intake,
      input.payload.sequence
    );
    const original = inspectKernelProofReceipt(db, intent, true);
    if (original.state === 'settled')
      return verifyNative()
        ? ControlCoreNanoHostAcceptedFinalResultSchema.parse({
            state: 'inspect-original',
            receipt: original.receipt,
          })
        : { state: 'unknown' };
    if (original.state !== 'absent') return { state: original.state };
    const result = commitKernelExecutionEvidenceInDb(
      db,
      coreWorkerFinalProposal(db, intake, 'worker-final-accepted', input.payload.sequence),
      { version: 1, kind: 'submission', intent, proof },
      true,
      verifyNative,
      // The cancellation receipt observes the final envelope while the closing attempt
      // retains its original submission disposition and recovery clock.
      () =>
        intake.kind === 'cancellation-decided' ||
        acceptSchedulerExecutionObservation(db, {
          ...grant,
          disposition: 'accepted',
          execution: 'terminal',
          outcomeRef: null,
          fenceRef: null,
        }) !== null
    );
    return result.state === 'settled'
      ? ControlCoreNanoHostAcceptedFinalResultSchema.parse({
          state: 'applied',
          receipt: result.receipt,
        })
      : { state: result.state };
  })();
}

/** The original proof that one accepted Native final carries across restart. */
interface NanoHostAcceptedFinalProof {
  readonly grant: NanoHostWorkerFinalDecision['grant'];
  /** Lineage as carried by the accepted canonical terminal event. */
  readonly lineage: ControlWorkerFinalStatusCommand['lineage'];
  readonly sandboxBindingRef: string;
  readonly sequence: number;
  /** Terminal facts verified against both Native records and the original Core intake. */
  readonly terminalData: FinalCommand['payload']['terminalData'];
  /** Original Core intake fingerprint, which binds the historical route hash and terminal data. */
  readonly fingerprint: string;
  /** Fingerprints held by the two Native sequence receipts. */
  readonly finalFingerprint: string;
  readonly eventFingerprint: string;
  readonly acceptedAt: string;
  readonly eventAcceptedAt: string;
  /** Original physical session placement. The guarded re-read compares it in its own snapshot. */
  readonly session: {
    readonly runtimeTargetId: string;
    readonly deploymentId: string;
    readonly originPhysicalEpoch: string;
    readonly backendSessionId: string;
  };
}

/** Lineage columns of one Native record or sequence receipt. */
interface NativeLineageColumns {
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly requestId: string | null;
}

function hasNativeLineageColumns(
  row: NativeLineageColumns,
  lineage: ControlWorkerFinalStatusCommand['lineage']
): boolean {
  return (
    row.workspaceId === lineage.workspaceId &&
    row.threadId === lineage.threadId &&
    row.turnId === lineage.turnId &&
    row.requestId === (lineage.requestId ?? null)
  );
}

/** Opening sets revision 1, and each step insert and each settlement add one. A gap is unknown history. */
function hasCompleteExecutionHistory(
  db: CoreDb,
  execution: NanoHostWorkerFinalDecision['grant']['execution']
): boolean {
  const { revision } = readExecutionJournalRoot(db, execution);
  const { steps, ended } = db.sqlite
    .prepare(`SELECT COUNT(*) AS steps, COALESCE(SUM(state <> 'intent'), 0) AS ended
    FROM control_execution_steps WHERE execution_id=?`)
    .get(execution.executionId) as { steps: number; ended: number };
  return revision === 1 + steps + ended;
}

/**
 * The Core submission retains its runtime target and the digest of its exact placement (`authorityRefs[1]`).
 * The digest uses the original grant generation and origin Epoch, so a successor Epoch keeps the readback.
 */
function hasOriginalSubmissionPlacement(
  db: CoreDb,
  sqlite: FinalNativeReader,
  grant: NanoHostWorkerFinalDecision['grant'],
  lineage: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly launchId: string;
  },
  session: NanoHostAcceptedFinalProof['session']
): boolean {
  const step = db.sqlite
    .prepare(
      'SELECT step_id AS stepId FROM control_execution_steps WHERE execution_id=? AND invocation_id=?'
    )
    .get(grant.execution.executionId, grant.operationId) as { stepId: string } | undefined;
  if (!step) return false;
  const submit = readExecutionJournalInvocation(db, {
    execution: grant.execution,
    stepId: step.stepId,
  });
  const target = getNanoHostRuntimeTarget({ sqlite }, session.runtimeTargetId);
  if (
    !target ||
    submit.control.target?.targetId !== session.runtimeTargetId ||
    target.deploymentId !== session.deploymentId
  )
    return false;
  const placement = {
    runtimeTargetId: session.runtimeTargetId,
    identityId: target.identityId,
    deploymentId: session.deploymentId,
    physicalEpoch: session.originPhysicalEpoch,
    connectionGeneration: Number(grant.generation),
    workspaceId: lineage.workspaceId,
    threadId: lineage.threadId,
    launchId: lineage.launchId,
  };
  return (
    submit.control.authorityRefs.length === 2 &&
    submit.control.authorityRefs[1] === commandInputHash(placement)
  );
}

/** Verifies that a retained physical result belongs to the original submitted operation. */
export function verifyNanoHostCleanupSubmitPlacement(
  db: CoreDb,
  sqlite: FinalNativeReader,
  lease: NanoHostRecoveryLease,
  session: NanoHostAcceptedFinalProof['session']
): boolean {
  const original = readRetainedNanoHostSubmission(db, lease.grant.attemptId);
  return (
    original !== null &&
    isDeepStrictEqual(original.lease, lease) &&
    hasCompleteExecutionHistory(db, lease.grant.execution) &&
    hasOriginalSubmissionPlacement(
      db,
      sqlite,
      lease.grant,
      nanoHostWorkerLineage(original),
      session
    )
  );
}

/** The verified commitment that K8b hands to the guarded closeout read. */
export type NanoHostAcceptedFinalCommitment = NanoHostAcceptedFinalProof & {
  readonly state: 'settled';
  readonly receipt: Extract<
    StorageReceiptLookup<ExecutionProofReceipt>,
    { state: 'settled' }
  >['receipt'];
};

/**
 * One inspect-only K8b readback of an accepted Native final.
 * `settled` is the only result that permits closeout. `native-only` means that the Native pair matches the
 * original Core intake and that complete Core history proves the `worker-final-accepted` receipt absent.
 */
export type NanoHostAcceptedFinalReadback =
  | NanoHostAcceptedFinalCommitment
  | (NanoHostAcceptedFinalProof & { readonly state: 'native-only'; readonly receipt: null })
  | { readonly state: 'no-native-final' };

/**
 * Joins the original accepted Native final to its original Core intake and receipt without writing.
 * `no-native-final` says only that the Native final row is absent. Inconsistent evidence refuses the read.
 *
 * @param db Core snapshot that holds the original submitted grant, intake and receipt.
 * @param sqlite Admitted read-only NanoHost snapshot.
 * @param attemptId Original submitted attempt.
 */
export function inspectAcceptedNanoHostFinalInDb(
  db: CoreDb,
  sqlite: FinalNativeReader,
  attemptId: string
): NanoHostAcceptedFinalReadback {
  if (!sqlite.readonly) refuseWorkerFinalEvidence();
  try {
    const inspect = () =>
      db.sqlite
        .transaction((): NanoHostAcceptedFinalReadback => {
          const original = readRetainedNanoHostSubmission(db, attemptId);
          const route =
            original && readNanoHostWorkerRouteBinding({ sqlite }, original.lease.grant);
          if (!original || !route) refuseWorkerFinalEvidence();
          const { grant } = original.lease;
          const expected = nanoHostWorkerLineage(original);
          const records = sqlite
            .prepare(`SELECT record_key AS recordKey, sequence, schema_version AS schemaVersion,
          record_json AS recordJson, accepted_at AS acceptedAt
          FROM worker_control_records
          WHERE workspace_id=? AND thread_id=? AND turn_id=? AND launch_id=?
            AND package_snapshot_id=? AND request_id IS ? AND operation='final_status'`)
            .all(
              expected.workspaceId,
              expected.threadId,
              expected.turnId,
              expected.launchId,
              expected.packageSnapshotId,
              expected.requestId ?? null
            ) as {
            recordKey: string;
            sequence: number;
            schemaVersion: unknown;
            recordJson: string;
            acceptedAt: string;
          }[];
          if (records.length === 0) return { state: 'no-native-final' };
          if (records.length !== 1) refuseWorkerFinalEvidence();
          const [final] = records as [(typeof records)[number]];
          const { sequence } = final;
          // Uniqueness is checked at the original terminal sequence, then its lineage and canonical key.
          const events = sqlite
            .prepare(`SELECT workspace_id AS workspaceId, thread_id AS threadId, turn_id AS turnId,
          request_id AS requestId, record_key AS recordKey, schema_version AS schemaVersion,
          record_json AS recordJson, accepted_at AS acceptedAt FROM worker_control_records
          WHERE launch_id=? AND package_snapshot_id=? AND operation='event_append'
            AND sequence=?`)
            .all(
              expected.launchId,
              expected.packageSnapshotId,
              sequence
            ) as (NativeLineageColumns & {
            recordKey: string;
            schemaVersion: unknown;
            recordJson: string;
            acceptedAt: string;
          })[];
          if (events.length !== 1) refuseWorkerFinalEvidence();
          const [terminal] = events as [(typeof events)[number]];
          if (
            !hasNativeLineageColumns(terminal, expected) ||
            terminal.recordKey !== String(sequence)
          )
            refuseWorkerFinalEvidence();
          // The Native pair verifier below rechecks both records, both receipts and both clocks.
          const {
            acceptedAt: _acceptedAt,
            sequence: _sequence,
            ...terminalData
          } = readRetainedV1(final, () => JSON.parse(final.recordJson)) as Record<string, unknown>;
          const event = readRetainedV1(terminal, () => JSON.parse(terminal.recordJson)) as {
            readonly lineage?: ControlWorkerFinalStatusCommand['lineage'];
          };
          if (
            final.recordKey !== String(sequence) ||
            !event.lineage ||
            !matchesNanoHostWorkerLineage(original, event.lineage)
          )
            refuseWorkerFinalEvidence();
          // The carried lineage and the historical control route hash rebuild the original intake fingerprint.
          const command: FinalCommand = {
            lineage: event.lineage,
            sandboxBindingRef: original.lease.attempt.bindingRef,
            tokenHash: route.control,
            payload: {
              terminalData: WorkerCanonicalTerminalEventDataSchema.parse(terminalData),
              sequence,
              acceptedAt: final.acceptedAt,
              eventAcceptedAt: terminal.acceptedAt,
            },
          };
          const { native } = readOriginalWorkerFinalBinding(db, sqlite, command);
          const session = {
            runtimeTargetId: native.session.runtimeTargetId,
            deploymentId: native.session.deploymentId,
            originPhysicalEpoch: native.session.originPhysicalEpoch,
            backendSessionId: native.session.backendSessionId,
          };
          // The receipt key uses the session deployment, so the original submission placement comes first.
          if (!hasOriginalSubmissionPlacement(db, sqlite, grant, expected, session))
            refuseWorkerFinalEvidence();
          const intake = readCoreWorkerFinalIntake(db, grant, command);
          if (!intake || !hasExactNativeWorkerFinal(sqlite, command, intake))
            refuseWorkerFinalEvidence();
          // Both Native sequence receipts must carry the original lineage, not only its fingerprints.
          const receipts = sqlite
            .prepare(`SELECT workspace_id AS workspaceId, thread_id AS threadId, turn_id AS turnId,
          request_id AS requestId FROM worker_control_sequence_fingerprints
          WHERE launch_id=? AND package_snapshot_id=? AND sequence=?
            AND operation IN ('final_status', 'event_append')`)
            .all(expected.launchId, expected.packageSnapshotId, sequence) as NativeLineageColumns[];
          if (
            receipts.length !== 2 ||
            !receipts.every((row) => hasNativeLineageColumns(row, expected))
          )
            refuseWorkerFinalEvidence();
          const { intent } = acceptedNanoHostFinalReceiptIntent(
            session.deploymentId,
            intake,
            sequence
          );
          // Absence counts only when the retained steps account for every revision of the execution.
          const receipt = inspectKernelProofReceipt(
            db,
            intent,
            hasCompleteExecutionHistory(db, grant.execution)
          );
          if (receipt.state !== 'settled' && receipt.state !== 'absent')
            refuseWorkerFinalEvidence();
          const { terminalData: data } = command.payload;
          const proof: NanoHostAcceptedFinalProof = {
            grant,
            lineage: command.lineage,
            sandboxBindingRef: command.sandboxBindingRef,
            sequence,
            terminalData: data,
            fingerprint: intake.fingerprint,
            finalFingerprint: canonicalJsonText({ ...data, lineage: command.lineage, sequence }),
            eventFingerprint: canonicalJsonText(
              buildWorkerCanonicalTerminalEventRecord({ data, lineage: command.lineage, sequence })
            ),
            acceptedAt: intake.acceptedAt,
            eventAcceptedAt: intake.eventAcceptedAt,
            session,
          };
          return receipt.state === 'settled'
            ? { ...proof, state: 'settled', receipt: receipt.receipt }
            : { ...proof, state: 'native-only', receipt: null };
        })
        .deferred();
    // One deferred Native read transaction pins every Native record and receipt of this readback.
    return sqlite.inTransaction ? inspect() : sqlite.transaction(inspect).deferred();
  } catch {
    return refuseWorkerFinalEvidence();
  }
}

/**
 * K8b: a missing Native final counts as absent only when no other accepted-final evidence survives.
 * That evidence is a canonical terminal event, its sequence receipt, or the original Core
 * `worker-final-accepted` receipt. A Core intake alone is a genuine crash before Native FULL.
 * The receipt key uses the session deployment, so the original submit placement and complete Core
 * history come first. Without them the receipt absence is not proved, and this returns true.
 *
 * @param db Core snapshot that holds the original submitted grant and its receipt steps.
 * @param sqlite Admitted NanoHost snapshot of the original session.
 * @param attemptId Original submitted attempt.
 * @param session Candidate Native coordinates of the original session.
 * @returns Whether accepted-final evidence survives, or its absence is unproved, without its Native final.
 */
export function hasSurvivingNanoHostFinalEvidence(
  db: CoreDb,
  sqlite: FinalNativeReader,
  attemptId: string,
  session: NanoHostAcceptedFinalProof['session']
): boolean {
  const original = readRetainedNanoHostSubmission(db, attemptId);
  if (!original) return true;
  const lineage = nanoHostWorkerLineage(original);
  const { launchId, packageSnapshotId } = lineage;
  const terminal = (column: string) => `CASE WHEN json_valid(${column})
    THEN json_extract(${column}, '$.event.type') END IN ('turn.completed', 'turn.failed')`;
  if (
    sqlite
      .prepare(`SELECT 1 FROM worker_control_records
      WHERE launch_id=? AND package_snapshot_id=?
        AND (operation='final_status' OR (operation='event_append' AND ${terminal('record_json')}))
      UNION ALL SELECT 1 FROM worker_control_sequence_fingerprints
      WHERE launch_id=? AND package_snapshot_id=?
        AND (operation='final_status' OR (operation='event_append' AND ${terminal('fingerprint')}))`)
      .get(launchId, packageSnapshotId, launchId, packageSnapshotId)
  )
    return true;
  const { grant } = original.lease;
  if (
    !hasOriginalSubmissionPlacement(db, sqlite, grant, lineage, session) ||
    !hasCompleteExecutionHistory(db, grant.execution)
  )
    return true;
  return !!db.sqlite
    .prepare('SELECT 1 FROM control_execution_steps WHERE execution_id=? AND step_id=?')
    .get(
      grant.execution.executionId,
      storageRequestId(
        acceptedNanoHostFinalReceiptOccurrence(session.deploymentId, grant.operationId)
      )
    );
}

/**
 * K8b: the final decision that one recovery close consumes. `native-only` is the proved Native-only final.
 * `absent` is a proved absence: no final record or final receipt of the original session survives, and
 * no other accepted-final evidence survives under the original placement and complete Core history.
 */
export type NanoHostFinalCloseDecision =
  | Extract<NanoHostAcceptedFinalReadback, { readonly state: 'native-only' }>
  | { readonly state: 'absent' };

/**
 * Recomputes the close decision from one Core snapshot and one admitted Native snapshot.
 * Applied finals use their own closeout. Contradictory or unreadable evidence refuses this route.
 *
 * @param db Core snapshot that holds the original submitted grant, intake and receipt.
 * @param sqlite Admitted read-only NanoHost snapshot.
 * @param attemptId Original submitted attempt.
 * @param session Native coordinates of the original session.
 */
export function readNanoHostFinalCloseDecision(
  db: CoreDb,
  sqlite: FinalNativeReader,
  attemptId: string,
  session: NanoHostAcceptedFinalProof['session']
): NanoHostFinalCloseDecision {
  const readback = inspectAcceptedNanoHostFinalInDb(db, sqlite, attemptId);
  if (readback.state === 'native-only') return readback;
  if (
    readback.state !== 'no-native-final' ||
    hasSurvivingNanoHostFinalEvidence(db, sqlite, attemptId, session)
  )
    refuseWorkerFinalEvidence();
  return { state: 'absent' };
}

/** Reads the exact currently live route under the admitted Core and Native snapshots. */
export function captureSecurityCanaryAuditObservation(
  coreDb: CoreDb,
  native: CoreDb['sqlite'],
  lineage: NonNullable<ControlStandaloneAuditInput['canaryLineage']>,
  authenticatedCapabilityHash?: string
): SecurityCanaryAuditObservation | null {
  if (!coreDb.sqlite.inTransaction || !native.readonly || !native.inTransaction) return null;
  try {
    const owner = { sqlite: native };
    const session = getWorkerBackendSessionByPackage(owner, lineage.packageSnapshotId);
    if (!session) return null;
    const original = readRetainedNanoHostSubmission(coreDb, session.attemptId);
    if (!original) return null;
    const binding = inspectNanoHostWorkerBinding(native, original, {
      sandboxBindingRef: session.sandboxBindingRef,
      lineage,
      ...(authenticatedCapabilityHash === undefined
        ? {}
        : { tokenFamily: 'capability', tokenHash: authenticatedCapabilityHash }),
    });
    if (
      binding.status !== 'accepted' ||
      nanoHostWorkerBindingLiveness(binding, new Date().toISOString()).status !== 'accepted'
    )
      return null;

    const { grant, attempt } = original.lease;
    const route = readNanoHostWorkerRouteBinding(owner, grant);
    const target = getNanoHostRuntimeTarget(owner, session.runtimeTargetId);
    if (!route || !target) return null;
    return {
      attemptId: attempt.attemptId,
      sandboxBindingRef: session.sandboxBindingRef,
      observationHash: commandInputHash({
        grant,
        queueEntryId: attempt.queueEntryId,
        lineage,
        session,
        route,
        target,
        recovery: binding.proof,
      }),
    };
  } catch {
    return null;
  }
}

const terminalReleaseStepId = 'worker-terminal-release';
const abandonmentAction = 'scheduler.scoped-abandonment';
type TerminalReleaseInput = ControlNanoHostTerminalReleaseInput;

/** The peer commitments expected when Core closes the original recovery attempt. */
export type NanoHostRecoveryReleaseInput = Pick<
  TerminalReleaseInput,
  'attemptId' | 'target' | 'fenceRef' | 'coveredScopeRefs'
> & {
  readonly grant: ExecutionGrant;
  readonly expectedRevision: number;
  readonly firstCause: string;
  readonly abandonment?: {
    readonly actor: Actor;
    /** Server-validated public request identity; internal proof replay remains input-bound. */
    readonly requestId?: string;
    readonly missing: readonly {
      readonly kind: ExecutionHandoff['kind'];
      readonly scopeRef: string;
    }[];
    /** Complete normalized public selection, including every raw handoff reference per scope. */
    readonly selection?: readonly {
      readonly scopeRef: string;
      readonly missingHandoffRefs: readonly string[];
    }[];
    readonly transcriptLoss?: { readonly stepId: string; readonly digest: string };
    readonly residual: {
      readonly remoteCleanup: 'pending' | 'complete' | 'unknown';
      readonly cost: 'none' | 'pending' | 'unknown';
    };
  };
  readonly acceptedWorkspace?: Pick<
    TerminalReleaseInput,
    'workspaceExecutionId' | 'workspaceSteps'
  >;
  readonly proof: {
    readonly outcomeRef: string;
    readonly inputDisposition?: {
      readonly kind: 'consumed' | 'non-submission';
      readonly digest: string;
    };
    readonly cleanupDigest: string;
    readonly drainAndRevocationDigest: string;
    readonly handoffs: readonly ExecutionHandoff[];
  };
};

const workerHandoffSteps = [
  ['terminal', 'terminal-publication', 'terminal-publication', 'worker.terminal-publication'],
  ['output', 'output', 'collect', 'worker.collect.publication'],
  ['evidence', 'evidence', 'collect', 'worker.collect.transcript'],
  ['collection', 'outside-workspace-collection', 'collect', 'worker.collect.capture'],
] as const;

/** Names and hashes an immutable Workspace occurrence without carrying transcript or artifact bytes. */
export function nanoHostTerminalReleaseWorkspaceStep(
  ended: EndedExecutionStep,
  carriage: ExecutionInvocationCarriage
): { readonly stepId: string; readonly digest: string } {
  const digest = sha256CanonicalJson(
    JSON.parse(
      encodeExecutionJournalValue({
        ref: ended.ref,
        state: ended.state,
        control: ended.control,
        carriage,
        endedAt: ended.span.endTimeUnixNano,
      })
    )
  );
  return { stepId: ended.ref.stepId, digest: `sha256:${digest}` };
}

function matchesOriginalRetirementCover(
  native: FinalNativeReader,
  workspace: WorkspaceDb,
  attempt: SchedulerExecutionAttemptRecord,
  cleanup: NanoHostPhysicalCleanupReceipt['cleanup']
): boolean {
  if (!('proofKind' in cleanup) || cleanup.proofKind !== 'worker-retirement-coverage') return true;
  const cover = readOriginalWorkerRetirementCover({ sqlite: native }, workspace, attempt);
  return (
    cover?.acknowledgement.coverDigest === cleanup.coverDigest &&
    isDeepStrictEqual(cover.acknowledgement.retirementRef, cleanup.retirementRef)
  );
}

/** The covered, interrupted original can account for loss, never assert collected bytes. */
export function readCoveredInterruptedCollectionAuthority(
  db: CoreDb,
  native: FinalNativeReader,
  workspace: WorkspaceDb,
  attemptId: string,
  fenceRef: string
) {
  const original = readRetainedNanoHostSubmission(db, attemptId);
  if (!original) return null;
  const { attempt, grant } = original.lease;
  if (
    attempt.phase === 'open' ||
    attempt.fenceRef !== fenceRef ||
    attempt.disposition !== 'accepted' ||
    workspace.workspaceId !== attempt.workspaceId ||
    workspace.dataRoot !== db.dataRoot
  )
    return null;
  const worker = readNanoHostWorkerLease({ sqlite: native }, grant, attempt);
  if (
    !worker ||
    worker.session.state !== 'cleaned' ||
    worker.session.workspaceHandoffState !== 'complete'
  )
    return null;
  const physical = readNanoHostRecoveryLease(native, original.lease).proof.physicalCleanup;
  if (
    !physical ||
    !('proofKind' in physical) ||
    physical.proofKind !== 'worker-retirement-coverage' ||
    !matchesOriginalRetirementCover(native, workspace, attempt, physical) ||
    physical.observedAt !== worker.session.physicalCleanedAt ||
    readWorkerFinalEvidenceOrNull(
      readNanoHostFinalCloseDecision,
      db,
      native,
      attemptId,
      worker.session
    )?.state !== 'absent'
  )
    return null;
  const execution = physical.retirementRef.execution;
  const turn = readProduct(workspace.sqlite, execution.owner, 'turn', attempt.turnId)?.record;
  if (
    !turn ||
    turn.status !== 'interrupted' ||
    readTurnSandboxRun(workspace.sqlite, attempt)?.reservation.attemptId !== attempt.attemptId ||
    turn.threadId !== attempt.threadId ||
    !turn.completedAt
  )
    return null;
  const starts = readOriginalNanoHostEffectCensus(workspace, attempt)?.leaves.filter(
    ({ original }) => original.carriage.operation === 'turn.start'
  );
  if (starts?.length !== 1) return null;
  const { original: start, consumption: consume } = starts[0]!;
  if (
    start.state !== 'completed' ||
    consume?.state !== 'completed' ||
    !isDeepStrictEqual(consume.carriage, start.carriage) ||
    !isDeepStrictEqual(consume.ref.execution, execution) ||
    consume.control.attemptId !== attemptId
  )
    return null;
  const { bindingRef, requestId, sequence } = consume.carriage;
  const [fingerprint] = consume.control.inputRefs;
  if (
    !bindingRef ||
    !fingerprint ||
    sequence === null ||
    requestId !== worker.binding.harnessOperationId ||
    sequence !== worker.binding.harnessSequence ||
    consume.control.workId !== grant.turnId ||
    !isDeepStrictEqual(consume.control.inputRefs, [fingerprint]) ||
    !isDeepStrictEqual(consume.control.outputRefs, [fingerprint])
  )
    return null;
  const consumer = readCoreHarnessConsumption(db, {
    harnessBindingRef: bindingRef,
    operationId: requestId,
    sequence,
    resultFingerprint: fingerprint,
  });
  if (
    !consumer ||
    !isDeepStrictEqual(JSON.parse(consumer), {
      workspaceId: attempt.workspaceId,
      turnId: attempt.turnId,
      executionId: execution.executionId,
      stepId: consume.ref.stepId,
    })
  )
    return null;
  return {
    attempt,
    retirementRef: physical.retirementRef,
    coverDigest: physical.coverDigest,
    fenceRef,
  };
}

function readTerminalReleaseWorkspace(
  db: CoreDb,
  workspace: WorkspaceDb,
  input: Pick<TerminalReleaseInput, 'workspaceExecutionId' | 'workspaceSteps' | 'fenceRef'>,
  lease: NanoHostRecoveryLease,
  abandonment?: NonNullable<NanoHostRecoveryReleaseInput['abandonment']>,
  nativeForLoss?: FinalNativeReader
) {
  const { attempt, grant } = lease;
  const owner = { kind: 'workspace' as const, workspaceId: attempt.workspaceId };
  const execution = { owner, executionId: input.workspaceExecutionId };
  const root = readExecutionJournalRoot(workspace, execution);
  const admission = requireSchedulerExecutionAttemptAdmissionContext(db, attempt.attemptId);
  const rootFingerprint = (
    identity: Pick<SchedulerExecutionAttemptRecord, 'attemptId' | 'bindingRef' | 'inputRef'>
  ) =>
    commandInputHash({
      turnId: grant.turnId,
      attemptId: identity.attemptId,
      bindingRef: identity.bindingRef,
      packageSnapshotId: identity.inputRef,
    });
  // Same-Turn handoff keeps its original Workspace root. Only its exact released predecessor
  // can provide the root fingerprint; all deciding steps below still belong to this attempt.
  const predecessor =
    root.fingerprint === rootFingerprint(attempt)
      ? null
      : readReleasedSandboxRefusalPredecessor(db, attempt, attempt.attemptId);
  if (
    workspace.dataRoot !== db.dataRoot ||
    workspace.workspaceId !== attempt.workspaceId ||
    root.definitionVersion !== WORKSPACE_WORKER_TURN_EXECUTION_DEFINITION ||
    root.workId !== grant.turnId ||
    root.phase !== 'closed' ||
    root.openSteps.length !== 0 ||
    root.exclusionRefs.length !== 0 ||
    root.fingerprint !== rootFingerprint(predecessor ?? attempt)
  )
    throw new CoreJournalRefusal('Original Workspace release is unresolved.');
  let lossAuthority: ReturnType<typeof readCoveredInterruptedCollectionAuthority> | undefined;
  const inspect = (
    key: keyof TerminalReleaseInput['workspaceSteps'],
    kind: EndedExecutionStep['control']['kind'],
    operation: string
  ) => {
    const expected = input.workspaceSteps[key];
    const ref = { execution, stepId: expected.stepId };
    const ended = readExecutionJournalEndedStep(workspace, ref);
    const invocation = readExecutionJournalInvocation(workspace, ref);
    const loss = kind === 'collect' && readWorkerCollectionLoss(ended.control.outputRefs);
    if (loss) {
      if (!nativeForLoss || ended.control.kind !== 'inspect-cleanup')
        throw new CoreJournalRefusal('Collection loss is not a successful collection.');
      lossAuthority ??= readCoveredInterruptedCollectionAuthority(
        db,
        nativeForLoss,
        workspace,
        attempt.attemptId,
        input.fenceRef
      );
      const authority = lossAuthority;
      if (
        !authority ||
        loss.operation !== operation ||
        loss.fenceRef !== authority.fenceRef ||
        loss.coverDigest !== authority.coverDigest ||
        !isDeepStrictEqual(authority.retirementRef, {
          execution,
          stepId: input.workspaceSteps.release.stepId,
        }) ||
        ref.stepId !== workerCollectionLossStepId(authority.retirementRef, loss.operation) ||
        invocation.carriage.requestId !== ref.stepId ||
        workspace.sqlite
          .prepare(`SELECT 1 FROM control_execution_steps
          WHERE execution_id=? AND step_id<>? AND json_extract(control_json,'$.attemptId')=?
            AND json_extract(invocation_json,'$.carriage.operation')=? LIMIT 1`)
          .get(execution.executionId, ref.stepId, attempt.attemptId, operation) ||
        !readExecutionJournalLinkedInspections(workspace, authority.retirementRef).some(
          ({ inspection }) => isDeepStrictEqual(inspection.ref, ended.ref)
        )
      )
        throw new CoreJournalRefusal(
          'Original Workspace collection loss conflicts with its cover.'
        );
    }
    if (
      ended.state !== 'completed' ||
      (ended.control.kind !== kind && !(loss && nativeForLoss)) ||
      ended.control.attemptId !== grant.attemptId ||
      ended.control.workId !== grant.turnId ||
      !isDeepStrictEqual(ended.control.actor, admission.triggerActor) ||
      !isDeepStrictEqual(ended.control.authorityRefs, [
        grant.turnId,
        attempt.launchId,
        grant.attemptId,
      ]) ||
      invocation.carriage.operation !== operation ||
      nanoHostTerminalReleaseWorkspaceStep(ended, invocation.carriage).digest !== expected.digest
    )
      throw new CoreJournalRefusal('Original Workspace release step conflicts.');
    return { ended, carriage: invocation.carriage };
  };
  const handoffs: ExecutionHandoff[] = [];
  for (const [key, kind, stepKind, operation] of workerHandoffSteps) {
    if (abandonment?.missing.some((gap) => gap.kind === kind)) {
      // Accepted work can waive only the original transcript after an explicit Workspace loss.
      if (key !== 'evidence' || !abandonment.transcriptLoss)
        throw new CoreJournalRefusal('Original Workspace handoff cannot be waived.');
      const originalRef = { execution, stepId: input.workspaceSteps.evidence.stepId };
      const original = readExecutionJournalEndedStep(workspace, originalRef);
      const originalInvocation = readExecutionJournalInvocation(workspace, originalRef);
      const lossRef = { execution, stepId: abandonment.transcriptLoss.stepId };
      const loss = readExecutionJournalEndedStep(workspace, lossRef);
      const lossInvocation = readExecutionJournalInvocation(workspace, lossRef);
      if (
        original.state !== 'unknown' ||
        original.control.kind !== stepKind ||
        original.control.attemptId !== grant.attemptId ||
        original.control.workId !== grant.turnId ||
        !isDeepStrictEqual(original.control.actor, admission.triggerActor) ||
        !isDeepStrictEqual(original.control.inputRefs, [grant.turnId, grant.inputRef]) ||
        originalInvocation.carriage.operation !== operation ||
        originalInvocation.carriage.bindingRef !== grant.bindingRef ||
        nanoHostTerminalReleaseWorkspaceStep(original, originalInvocation.carriage).digest !==
          input.workspaceSteps.evidence.digest ||
        loss.state !== 'completed' ||
        loss.control.kind !== 'inspect-cleanup' ||
        loss.control.attemptId !== grant.attemptId ||
        loss.control.workId !== grant.turnId ||
        !readExecutionJournalLinkedInspections(workspace, originalRef).some(({ inspection }) =>
          isDeepStrictEqual(inspection.ref, lossRef)
        ) ||
        lossInvocation.carriage.operation !== 'worker.collect.transcript.loss' ||
        lossInvocation.carriage.bindingRef !== grant.bindingRef ||
        !isDeepStrictEqual(loss.control.outputRefs, [input.fenceRef]) ||
        nanoHostTerminalReleaseWorkspaceStep(loss, lossInvocation.carriage).digest !==
          abandonment.transcriptLoss.digest
      )
        throw new CoreJournalRefusal('Original Workspace transcript loss is unavailable.');
      continue;
    }
    const { ended, carriage } = inspect(key, stepKind, operation);
    if (
      carriage.bindingRef !== grant.bindingRef ||
      !isDeepStrictEqual(ended.control.inputRefs, [grant.turnId, grant.inputRef])
    )
      throw new CoreJournalRefusal('Original Workspace handoff binding conflicts.');
    handoffs.push({
      kind,
      owner,
      ref: `workspace-step/v1:${owner.workspaceId}:${execution.executionId}:${ended.ref.stepId}`,
      digest: input.workspaceSteps[key].digest,
    });
  }
  const release = inspect('release', 'release', 'worker.release');
  if (
    release.carriage.bindingRef !== grant.bindingRef ||
    !isDeepStrictEqual(release.ended.control.outputRefs, [input.fenceRef])
  )
    throw new CoreJournalRefusal('Original Workspace release fence conflicts.');
  const consume = inspect('consume', 'consume-receipt', 'turn.start');
  const [fingerprint] = consume.ended.control.inputRefs;
  if (
    !fingerprint ||
    !consume.carriage.bindingRef ||
    consume.carriage.sequence === null ||
    !isDeepStrictEqual(consume.ended.control.inputRefs, [fingerprint]) ||
    !isDeepStrictEqual(consume.ended.control.outputRefs, [fingerprint])
  )
    throw new CoreJournalRefusal('Original Workspace consume acknowledgement conflicts.');
  const consumer = readCoreHarnessConsumption(db, {
    harnessBindingRef: consume.carriage.bindingRef,
    operationId: consume.carriage.requestId,
    sequence: consume.carriage.sequence,
    resultFingerprint: fingerprint,
  });
  if (
    !consumer ||
    !isDeepStrictEqual(JSON.parse(consumer), {
      workspaceId: attempt.workspaceId,
      turnId: grant.turnId,
      executionId: execution.executionId,
      stepId: consume.ended.ref.stepId,
    })
  )
    throw new CoreJournalRefusal('Original Core consume acknowledgement is unavailable.');
  return { handoffs, consume: consume.carriage };
}

function terminalReleaseProposal(
  db: CoreDb,
  grant: ExecutionGrant,
  root: ExecutionJournalExecution,
  input: TerminalReleaseInput | NanoHostRecoveryReleaseInput,
  revision: number
): ExecutionJournalIntent {
  const span = { ...root.span, endTimeUnixNano: null, status: { code: 'UNSET' as const } };
  const auditId = recoveryAbandonmentAuditId(input);
  const stepId = auditId ? `${terminalReleaseStepId}:${auditId}` : terminalReleaseStepId;
  const invocationId = `${grant.attemptId}:${stepId}`;
  const fingerprint = commandInputHash(input);
  // The closed root's mutable revision, exclusions and diagnostic end clock do not enter replay.
  return {
    execution: {
      ref: root.ref,
      definitionVersion: root.definitionVersion,
      workId: root.workId,
      fingerprint: root.fingerprint,
      exclusionRefs: [],
      span,
    },
    stepId,
    parentStepId: null,
    parent: null,
    inspectedStep: null,
    carriage: {
      operation: terminalReleaseStepId,
      requestId: grant.operationId,
      sequence: null,
      bindingRef: grant.bindingRef,
    },
    control: {
      definitionVersion: root.definitionVersion,
      kind: 'release',
      target: null,
      workId: grant.turnId,
      operationId: grant.operationId,
      invocationId,
      attemptId: grant.attemptId,
      actor:
        'abandonment' in input && input.abandonment
          ? { kind: 'user', id: input.abandonment.actor.userId }
          : requireSchedulerExecutionAttemptAdmissionContext(db, grant.attemptId).triggerActor,
      inputRefs: [fingerprint],
      outputRefs: [],
      fingerprint,
      permittingDecisionRef: auditId ?? grant.operationId,
      authorityRefs: [String(revision)],
      retryDeclarationRef: null,
      retryPermitted: false,
      deadlineUnixNano: null,
      physicalFenceRefs: [],
    },
    span: {
      ...span,
      name: terminalReleaseStepId,
      spanId: sha256Hex(invocationId).slice(0, 16),
      parentSpanId: span.spanId,
    },
  };
}

/** Original revision addresses a distinct decision and makes changed same-revision replay conflict. */
function recoveryAbandonmentAuditId(input: TerminalReleaseInput | NanoHostRecoveryReleaseInput) {
  if (!('abandonment' in input) || !input.abandonment) return undefined;
  return deriveEntityId(
    'aud',
    input.abandonment.requestId
      ? [abandonmentAction, input.attemptId, input.abandonment.requestId]
      : [abandonmentAction, input.attemptId, String(input.expectedRevision)]
  );
}

/** Inspects the stable release proposal against the original completed step without releasing again. */
export function inspectCoreNanoHostTerminalRelease(
  db: CoreDb,
  input: TerminalReleaseInput | NanoHostRecoveryReleaseInput
): StorageReceiptLookup<ExecutionStepRef> {
  const original = readRetainedNanoHostSubmission(db, input.attemptId);
  if (!original) return { state: 'unknown' };
  const { grant } = original.lease;
  const abandonment = 'abandonment' in input ? input.abandonment : undefined;
  const publicKey = abandonment?.requestId && abandonment.selection ? abandonment : undefined;
  const keyConflict = {
    state: 'conflict' as const,
    refusal: 'idempotency_key_conflict' as const,
  };
  const auditId = recoveryAbandonmentAuditId(input);
  const auditRow = auditId
    ? db.sqlite.prepare('SELECT * FROM audit_events WHERE audit_event_id=?').get(auditId)
    : undefined;
  const stepId = auditId ? `${terminalReleaseStepId}:${auditId}` : terminalReleaseStepId;
  const ref = { execution: grant.execution, stepId };
  if (
    !db.sqlite
      .prepare('SELECT 1 FROM control_execution_steps WHERE execution_id=? AND step_id=?')
      .get(ref.execution.executionId, ref.stepId)
  )
    return publicKey && auditRow ? keyConflict : { state: 'absent' };
  const classified = <State extends 'conflict' | 'unknown'>(
    state: State
  ): { readonly state: State } | typeof keyConflict => (publicKey ? keyConflict : { state });
  const step = readExecutionJournalInvocation(db, ref);
  const [revision] = step.control.authorityRefs;
  if (!revision || !/^[1-9][0-9]*$/.test(revision) || !Number.isSafeInteger(Number(revision)))
    return classified('conflict');
  const root = readExecutionJournalRoot(db, grant.execution);
  const proposal = terminalReleaseProposal(db, grant, root, input, Number(revision));
  const inspected = inspectKernelExecutionReleaseInDb(db, proposal, grant, Number(revision));
  if (inspected.state !== 'settled') return publicKey ? keyConflict : inspected;
  const stepIdForFence = storageRequestId(
    terminalReleaseFenceOccurrence(input.target.deploymentId, grant.operationId, auditId)
  );
  if (
    !db.sqlite
      .prepare('SELECT 1 FROM control_execution_steps WHERE execution_id=? AND step_id=?')
      .get(grant.execution.executionId, stepIdForFence)
  )
    return classified('unknown');
  const fence = readExecutionJournalInvocation(db, {
    execution: grant.execution,
    stepId: stepIdForFence,
  }).carriage.kernelEvidence;
  if (
    fence?.kind !== 'fence' ||
    !isDeepStrictEqual(fence.intent.target, grant) ||
    fence.proof.fence.ref !== input.fenceRef ||
    !isDeepStrictEqual(fence.proof.coveredScopeRefs, input.coveredScopeRefs)
  )
    return classified('conflict');
  const fenced = inspectKernelExecutionEvidence(db, fence.intent, false);
  if (fenced.state !== 'settled' || !step.control.outputRefs.includes(fenced.receipt.receiptDigest))
    return classified('unknown');
  if (!auditId) return inspected;
  const row =
    auditRow ?? db.sqlite.prepare('SELECT * FROM audit_events WHERE audit_event_id=?').get(auditId);
  if (!row || !step.control.outputRefs.includes(auditId)) return classified('unknown');
  const audit = auditEventFromRow(row);
  const linked =
    audit.action === abandonmentAction &&
    audit.requestId ===
      (('abandonment' in input ? input.abandonment?.requestId : undefined) ??
        abandonmentRequestId(input)) &&
    audit.resource === grant.execution.executionId &&
    step.control.outputRefs.includes(commandInputHash(audit)) &&
    isDeepStrictEqual(audit.actor, proposal.control.actor);
  if (!linked) return classified('conflict');
  if (publicKey) {
    try {
      const summary = JSON.parse(audit.summary) as {
        attemptId?: unknown;
        released?: unknown;
        selection?: unknown;
      };
      if (
        summary.attemptId !== input.attemptId ||
        !('expectedRevision' in input) ||
        audit.resourceRevision !== input.expectedRevision ||
        !isDeepStrictEqual(summary.selection, publicKey.selection) ||
        !isDeepStrictEqual(summary.released, input.coveredScopeRefs)
      )
        return keyConflict;
    } catch {
      return keyConflict;
    }
  }
  return inspected;
}

/** Addresses the original fence within this release occurrence. */
function terminalReleaseFenceOccurrence(
  deploymentId: string,
  operationId: string,
  auditId?: string
) {
  return {
    deploymentId,
    sourceOwner: 'nanohost',
    verb: 'apply-execution-proof',
    occurrenceKey: `worker-terminal-release:${operationId}:${auditId ?? 'fence'}`,
  } as const;
}

function abandonmentRequestId(input: TerminalReleaseInput | NanoHostRecoveryReleaseInput) {
  return storageRequestId({
    deploymentId: input.target.deploymentId,
    sourceOwner: 'control-kernel',
    verb: abandonmentAction,
    occurrenceKey: commandInputHash(input),
  });
}

function commitTerminalReleaseEvidence(
  db: CoreDb,
  input: TerminalReleaseInput | NanoHostRecoveryReleaseInput,
  lease: NanoHostRecoveryLease,
  handoffs: readonly ExecutionHandoff[],
  physicalDigest: string,
  recoveryCause?: string,
  abandonment?: NonNullable<Parameters<typeof releaseKernelExecutionScopesInDb>[5]>['abandonment']
): StorageDecision<ExecutionStepRef> {
  const { grant } = lease;
  const root = readExecutionJournalRoot(db, grant.execution);
  const proposal = terminalReleaseProposal(db, grant, root, input, root.revision);
  const fence = {
    kind: 'fence' as const,
    fence: { backendId: 'nanohost', ref: input.fenceRef, digest: physicalDigest },
    coveredScopeRefs: input.coveredScopeRefs,
  };
  const evidence = [
    ...handoffs.map((handoff) => ({
      kind: 'handoff' as const,
      handoff,
    })),
    { kind: 'fence' as const, proof: fence },
  ];
  for (const fact of evidence) {
    const occurrence =
      fact.kind === 'fence'
        ? terminalReleaseFenceOccurrence(
            input.target.deploymentId,
            grant.operationId,
            abandonment?.auditId
          )
        : ({
            deploymentId: input.target.deploymentId,
            sourceOwner: 'workspace',
            verb: 'apply-execution-proof',
            occurrenceKey: `worker-terminal-release:${grant.operationId}:${fact.handoff.kind}`,
          } as const);
    const intent: ExecutionProofIntent = {
      ...occurrence,
      requestId: storageRequestId(occurrence),
      target: grant,
      expectedGeneration: grant.generation,
      inputDigest: sha256CanonicalJson(fact.kind === 'handoff' ? fact.handoff : fact.proof),
    };
    const retained: KernelExecutionEvidence = { version: 1, intent, ...fact };
    const kind =
      fact.kind === 'fence'
        ? 'fence'
        : fact.handoff.kind === 'terminal-publication'
          ? 'terminal-publication'
          : 'collect';
    // The admitted peer readers already verified each fact in this same deciding savepoint.
    const result = commitKernelExecutionEvidenceInDb(
      db,
      {
        ...proposal,
        stepId: intent.requestId,
        carriage: { ...proposal.carriage, operation: kind, requestId: intent.requestId },
        control: { ...proposal.control, kind },
        span: { ...proposal.span, spanId: sha256Hex(intent.requestId).slice(0, 16) },
      },
      retained,
      true,
      () => true
    );
    if (result.state !== 'settled') return { state: result.state };
  }
  const revision = readExecutionJournalRoot(db, grant.execution).revision;
  return releaseKernelExecutionScopesInDb(
    db,
    terminalReleaseProposal(db, grant, root, input, revision),
    grant,
    revision,
    () => true,
    {
      ...(recoveryCause === undefined ? {} : { firstCause: recoveryCause }),
      coveredScopeRefs: fence.coveredScopeRefs,
      ...(abandonment ? { abandonment } : {}),
    }
  );
}

/** Joins the original package and contributor to the exact Native attachment being fenced. */
function provesSelectedVolumeRelease(
  db: CoreDb,
  lease: NanoHostRecoveryLease,
  root: ExecutionJournalExecution,
  storageRef: string,
  readers: { readonly native: FinalNativeReader; readonly workspace: WorkspaceDb },
  session: NonNullable<ReturnType<typeof getWorkerBackendSession>>
): boolean {
  const { attempt, grant } = lease;
  const { native, workspace } = readers;
  const admission = requireSchedulerExecutionAttemptAdmissionContext(db, attempt.attemptId);
  const choice = admission.workerStorageChoice;
  if (
    choice?.kind !== 'selected' ||
    choice.storageRef !== storageRef ||
    !isDeepStrictEqual(root.ref, grant.execution) ||
    root.definitionVersion !== CORE_SCHEDULER_EXECUTION_DEFINITION ||
    root.workId !== grant.turnId ||
    root.fingerprint !== admission.inputHash ||
    !root.exclusionRefs.includes(storageRef) ||
    !workspace.sqlite.readonly ||
    !native.readonly ||
    workspace.dataRoot !== db.dataRoot ||
    workspace.workspaceId !== attempt.workspaceId ||
    session.attemptId !== grant.attemptId ||
    session.workspaceId !== attempt.workspaceId ||
    session.threadId !== attempt.threadId ||
    session.turnId !== grant.turnId ||
    session.launchId !== attempt.launchId ||
    session.packageSnapshotId !== grant.inputRef ||
    session.sandboxBindingRef !== grant.bindingRef
  )
    return false;

  const owner = { kind: 'workspace' as const, workspaceId: attempt.workspaceId };
  const turn = readProduct(workspace.sqlite, owner, 'turn', grant.turnId)?.record;
  const run = readTurnSandboxRun(workspace.sqlite, attempt);
  const pkg = findNamedAgentEnvironmentPackageSnapshot(
    workspace,
    attempt.workspaceId,
    attempt.launchId,
    grant.inputRef
  )?.snapshot;
  const memberWorkSlotRef = (
    pkg?.extensions.openkit as { workerStorage?: { workSlotRef?: string } } | undefined
  )?.workerStorage?.workSlotRef;
  const retained = run?.launch.retainedStorage;
  const originalScopeMatches =
    turn?.threadId === attempt.threadId &&
    run?.reservation.attemptId === attempt.attemptId &&
    run.launch.launchId === attempt.launchId &&
    turn.agentId === admission.requestedAgentId &&
    run.launch.packageSnapshotId === grant.inputRef &&
    pkg?.scope.turnId === grant.turnId &&
    pkg.scope.threadId === attempt.threadId &&
    pkg.scope.launchId === attempt.launchId &&
    pkg.agent.agentId === admission.requestedAgentId &&
    isDeepStrictEqual(pkg.scope.triggerActor, admission.triggerActor) &&
    !!memberWorkSlotRef &&
    (choice.reuseWorkSlotRef === undefined || choice.reuseWorkSlotRef === memberWorkSlotRef) &&
    retained?.storageRef === storageRef &&
    retained.workSlotRef === memberWorkSlotRef;
  if (!originalScopeMatches) return false;
  const cleanup = readNanoHostWorkerLease({ sqlite: native }, grant, attempt)
    ? readNanoHostRecoveryLease(native, lease).proof.physicalCleanup
    : undefined;
  if (cleanup && 'proofKind' in cleanup && cleanup.proofKind === 'worker-retirement-coverage') {
    const cover = readOriginalWorkerRetirementCover({ sqlite: native }, workspace, attempt);
    return (
      !!cover &&
      'coverDigest' in cleanup &&
      'retirementRef' in cleanup &&
      cover.acknowledgement.coverDigest === cleanup.coverDigest &&
      isDeepStrictEqual(cover.acknowledgement.retirementRef, cleanup.retirementRef) &&
      cover.proof.stop.writerObservation?.storageRef === storageRef &&
      cover.proof.stop.writerObservation.attachmentGeneration === retained?.attachmentGeneration &&
      // The Stop covers the creator's writer; the receipt must cover this member's package slot.
      cover.workSlotRef === memberWorkSlotRef &&
      (cover.disposition === 'idle' || cover.disposition === 'detached-unknown')
    );
  }
  const storage = getWorkerStorageBinding({ sqlite: native }, { storageRef });
  const responsibleUserId =
    admission.triggerActor.kind === 'user'
      ? admission.triggerActor.id
      : admission.triggerActor.responsibleUserId;
  return (
    !!storage &&
    storage.workspaceId === attempt.workspaceId &&
    storage.runtimeTargetId === session.runtimeTargetId &&
    storage.deploymentId === session.deploymentId &&
    storage.attachmentGeneration === retained?.attachmentGeneration &&
    storage.contributors.some(
      (contributor) =>
        contributor.workspaceId === attempt.workspaceId &&
        contributor.threadId === attempt.threadId &&
        contributor.responsibleUserId === responsibleUserId &&
        contributor.purpose === choice.purpose &&
        contributor.goalId === choice.goalId &&
        contributor.taskId === choice.taskId &&
        contributor.workSlotRef === memberWorkSlotRef &&
        contributor.attachmentGeneration === retained?.attachmentGeneration
    ) &&
    (storage.state === 'attached'
      ? provesCurrentVolumeAttachment(native, lease, session, storage.currentSandboxBindingRef)
      : storage.state === 'idle' &&
        storage.currentSandboxBindingRef === null &&
        !getWorkerStorageBindingForSandbox({ sqlite: native }, session))
  );
}

/** Confirms the original physical Sandbox, including when a new grant reuses its attachment. */
function provesCurrentVolumeAttachment(
  sqlite: FinalNativeReader,
  { grant, attempt }: NanoHostRecoveryLease,
  session: NonNullable<ReturnType<typeof getWorkerBackendSession>>,
  sandboxBindingRef: string | null
): boolean {
  if (!sandboxBindingRef) return false;
  // A reused resident keeps its physical binding when a new Turn receives a new grant binding.
  const route =
    sandboxBindingRef === session.sandboxBindingRef
      ? null
      : readNanoHostWorkerLease({ sqlite }, grant, attempt);
  return (
    drizzle(sqlite).get(sql`SELECT 1
       FROM sandbox_runtime_records s
       WHERE s.sandbox_binding_ref = ${sandboxBindingRef} AND s.runtime_target_id = ${session.runtimeTargetId}
         AND s.origin_physical_epoch = ${session.originPhysicalEpoch}
         AND s.sandbox_runtime_id = ${nanoHostIncarnationIdFromBackendSessionId(session.backendSessionId)}
         AND (s.sandbox_binding_ref = ${session.sandboxBindingRef} OR EXISTS (
           SELECT 1 FROM harness_instance_records h
           JOIN harness_handles b ON b.harness_instance_id = h.harness_instance_id
           WHERE h.sandbox_runtime_id = s.sandbox_runtime_id AND h.harness_instance_id = ${route?.binding.harnessInstanceId ?? null}
             AND b.launch_id = ${attempt.launchId} AND b.workspace_id = ${attempt.workspaceId}
             AND b.thread_id = ${attempt.threadId} AND b.schema_version = 1 AND h.schema_version = 1
         ))`) !== undefined
  );
}

/** Commits the ordinary terminal Worker's exact scoped release from its pinned peer evidence. */
export function releaseCoreNanoHostTerminalInDb(
  db: CoreDb,
  input: TerminalReleaseInput,
  readers: {
    readonly workspace: WorkspaceDb;
    readonly native: Parameters<typeof readNanoHostPhysicalCleanupReceipt>[0];
    readonly verifyDrainAndRevocation: (lease: NanoHostRecoveryLease) => boolean;
  }
): StorageDecision<ExecutionStepRef> {
  if (!db.sqlite.inTransaction || db.sqlite.readonly)
    throw new ExecutionAttemptRefusal(
      'Worker terminal release requires the Core writer transaction.'
    );
  const prior = inspectCoreNanoHostTerminalRelease(db, input);
  if (prior.state !== 'absent') return prior;
  const original = readRetainedNanoHostSubmission(db, input.attemptId);
  if (!original || !readers.native.readonly) return { state: 'unknown' };
  const { lease } = original;
  const { grant, attempt } = lease;
  const selected = requireSchedulerExecutionAttemptAdmissionContext(
    db,
    attempt.attemptId
  ).workerStorageChoice;
  const volume = selected?.kind === 'selected' ? selected.storageRef : undefined;
  const root = readExecutionJournalRoot(db, grant.execution);
  const allowedScopes = [
    `workspace:${attempt.workspaceId}`,
    `thread:${attempt.threadId}`,
    `turn:${attempt.turnId}`,
    `session:${attempt.launchId}`,
    ...(volume ? [volume] : []),
  ];
  if (
    attempt.phase !== 'closed' ||
    attempt.disposition !== 'accepted' ||
    attempt.fenceRef !== input.fenceRef ||
    (volume !== undefined &&
      allowedScopes.some((scope) => !input.coveredScopeRefs.includes(scope))) ||
    new Set(input.coveredScopeRefs).size !== input.coveredScopeRefs.length ||
    input.coveredScopeRefs.some((scope) => !allowedScopes.includes(scope))
  )
    return { state: 'conflict' };
  return db.sqlite.transaction((): StorageDecision<ExecutionStepRef> => {
    const target = getNanoHostRuntimeTarget({ sqlite: readers.native }, input.target.targetId);
    const physical =
      target &&
      readNanoHostPhysicalCleanupReceipt(readers.native, lease, target, (session) =>
        verifyNanoHostCleanupSubmitPlacement(db, readers.native, lease, session)
      );
    if (
      !target ||
      !physical ||
      physical.session.state !== 'cleaned' ||
      physical.session.workspaceHandoffState !== 'complete' ||
      target.identityId !== input.target.identityId ||
      target.deploymentId !== input.target.deploymentId ||
      target.connectionGeneration !== input.target.connectionGeneration ||
      target.physicalEpoch !== input.target.physicalEpoch ||
      input.fenceRef !== nanoHostPhysicalCleanupFenceRef(attempt, physical.cleanup) ||
      !matchesOriginalRetirementCover(readers.native, readers.workspace, attempt, physical.cleanup)
    )
      return { state: 'unknown' };
    const native = readNanoHostWorkerLease({ sqlite: readers.native }, grant, attempt);
    const workspace = readTerminalReleaseWorkspace(db, readers.workspace, input, lease);
    if (
      !native ||
      native.binding.harnessOperationId !== workspace.consume.requestId ||
      native.binding.harnessSequence !== workspace.consume.sequence ||
      !readers.verifyDrainAndRevocation(lease) ||
      (volume !== undefined &&
        !provesSelectedVolumeRelease(db, lease, root, volume, readers, physical.session))
    )
      return { state: 'unknown' };
    const digest = commandInputHash({
      grant,
      backendSessionId: physical.session.backendSessionId,
      target: input.target,
      cleanedAt: physical.observedAt,
      coveredScopeRefs: input.coveredScopeRefs,
    });
    return commitTerminalReleaseEvidence(db, input, lease, workspace.handoffs, digest);
  })();
}

/** Reads one original Workspace occurrence by its owner-declared kind and operation. */
function readAbandonmentWorkspaceStep(
  workspace: WorkspaceDb,
  execution: { owner: { kind: 'workspace'; workspaceId: string }; executionId: string },
  kind: string,
  operation: string
) {
  const rows = workspace.sqlite
    .prepare(`SELECT step_id AS stepId FROM control_execution_steps
      WHERE execution_id=? AND json_extract(control_json,'$.kind')=?
        AND json_extract(invocation_json,'$.carriage.operation')=? LIMIT 2`)
    .all(execution.executionId, kind, operation) as { stepId: string }[];
  if (rows.length !== 1) return null;
  const ref = { execution, stepId: rows[0]!.stepId };
  const ended = readExecutionJournalEndedStep(workspace, ref);
  const carriage = readExecutionJournalInvocation(workspace, ref).carriage;
  return { ended, carriage, descriptor: nanoHostTerminalReleaseWorkspaceStep(ended, carriage) };
}

/** Normalizes the complete public selection without dropping refs outside the original exclusion. */
function normalizedAttemptAbandonmentSelection(input: ControlNanoHostAttemptAbandonmentInput) {
  const byScope = new Map(input.scopes.map((scope) => [scope.scopeRef, scope]));
  if (byScope.size !== input.scopes.length) return null;
  return input.scopes
    .map(({ scopeRef }) => scopeRef)
    .sort()
    .map((scopeRef) => ({
      scopeRef,
      missingHandoffRefs: [...byScope.get(scopeRef)!.missingHandoffRefs].sort(),
    }));
}

type AttemptAbandonmentKeyInspection =
  | { readonly state: 'absent' | 'conflict' }
  | {
      readonly state: 'exact';
      readonly receipt: ExecutionStepRef;
    };

/** Checks the complete public key and its committed Audit, fence, and release links without live peer proof. */
function inspectAttemptAbandonmentRequestKey(
  db: CoreDb,
  input: ControlNanoHostAttemptAbandonmentInput
): AttemptAbandonmentKeyInspection {
  const retained = readRetainedNanoHostSubmission(db, input.attemptId);
  if (!retained) return { state: 'absent' };
  const auditId = deriveEntityId('aud', [abandonmentAction, input.attemptId, input.requestId]);
  const rows = db.sqlite
    .prepare('SELECT * FROM audit_events WHERE request_id=? AND action=?')
    .all(input.requestId, abandonmentAction);
  if (rows.length === 0) return { state: 'absent' };
  if (rows.length !== 1) return { state: 'conflict' };
  try {
    const audit = auditEventFromRow(rows[0]);
    if (
      audit.id !== auditId ||
      audit.action !== abandonmentAction ||
      audit.requestId !== input.requestId ||
      audit.resource !== retained.lease.grant.execution.executionId ||
      !isDeepStrictEqual(audit.actor, { kind: 'user', id: input.actor.userId })
    )
      return { state: 'conflict' };
    const selection = normalizedAttemptAbandonmentSelection(input);
    const summary = JSON.parse(audit.summary) as {
      attemptId?: unknown;
      selection?: unknown;
      released?: unknown;
      remaining?: unknown;
    };
    const stringArray = (value: unknown) =>
      Array.isArray(value) && value.every((scopeRef) => typeof scopeRef === 'string');
    if (
      !selection ||
      summary.attemptId !== input.attemptId ||
      audit.resourceRevision !== input.expectedRevision ||
      !isDeepStrictEqual(summary.selection, selection) ||
      !stringArray(summary.released) ||
      !stringArray(summary.remaining)
    )
      return { state: 'conflict' };
    const released = summary.released as string[];
    const remaining = summary.remaining as string[];
    if (new Set([...released, ...remaining]).size !== released.length + remaining.length)
      return { state: 'conflict' };
    const { grant } = retained.lease;
    const receipt = { execution: grant.execution, stepId: `${terminalReleaseStepId}:${auditId}` };
    const release = readExecutionJournalInvocation(db, receipt);
    const ended = readExecutionJournalEndedStep(db, receipt);
    if (
      ended.state !== 'completed' ||
      release.control.kind !== 'release' ||
      release.control.attemptId !== grant.attemptId ||
      release.control.operationId !== grant.operationId ||
      release.control.workId !== grant.turnId ||
      release.carriage.bindingRef !== grant.bindingRef ||
      release.control.permittingDecisionRef !== auditId ||
      !isDeepStrictEqual(release.control.actor, audit.actor) ||
      !ended.control.outputRefs.includes(auditId) ||
      !ended.control.outputRefs.includes(commandInputHash(audit))
    )
      return { state: 'conflict' };
    // An Audit alone is not a release receipt. Require the original settled fence in its outputs.
    const fences = db.sqlite
      .prepare(`SELECT step_id AS stepId FROM control_execution_steps
        WHERE execution_id=? AND json_extract(invocation_json,'$.carriage.kernelEvidence.kind')='fence'
          AND json_extract(invocation_json,'$.carriage.kernelEvidence.intent.occurrenceKey')=? LIMIT 2`)
      .all(
        grant.execution.executionId,
        `worker-terminal-release:${grant.operationId}:${auditId}`
      ) as {
      stepId: string;
    }[];
    if (fences.length !== 1) return { state: 'conflict' };
    const fence = readExecutionJournalInvocation(db, {
      execution: grant.execution,
      stepId: fences[0]!.stepId,
    }).carriage.kernelEvidence;
    if (
      fence?.kind !== 'fence' ||
      !isDeepStrictEqual(fence.intent.target, grant) ||
      !isDeepStrictEqual(fence.proof.coveredScopeRefs, released) ||
      fence.intent.requestId !== fences[0]!.stepId
    )
      return { state: 'conflict' };
    const fenced = inspectKernelExecutionEvidence(db, fence.intent, false);
    if (
      fenced.state !== 'settled' ||
      !ended.control.outputRefs.includes(fenced.receipt.receiptDigest)
    )
      return { state: 'conflict' };
    return { state: 'exact', receipt };
  } catch {
    return { state: 'conflict' };
  }
}

/** Rebuilds the administrator command only from the pinned original Core, Workspace, and Native owners. */
function readCoreNanoHostAttemptAbandonment(
  db: CoreDb,
  input: ControlNanoHostAttemptAbandonmentInput,
  readers: { readonly native: FinalNativeReader; readonly workspace: WorkspaceDb }
): {
  input: NanoHostRecoveryReleaseInput;
  readProof: () => NanoHostRecoveryReleaseInput['proof'] | null;
} | null {
  const original = readRetainedNanoHostSubmission(db, input.attemptId);
  if (!original) return null;
  const { lease } = original;
  const { attempt, grant } = lease;
  if (
    !attempt.terminalCause ||
    !attempt.outcomeRef ||
    !readers.native.readonly ||
    !readers.workspace.sqlite.readonly ||
    readers.workspace.dataRoot !== db.dataRoot ||
    readers.workspace.workspaceId !== attempt.workspaceId
  )
    return null;
  const root = readExecutionJournalRoot(db, grant.execution);
  const requested = input.scopes.map(({ scopeRef }) => scopeRef);
  const ownedScopeRefs = root.exclusionRefs;
  if (
    new Set(requested).size !== requested.length ||
    requested.some((scopeRef) => !ownedScopeRefs.includes(scopeRef))
  )
    return null;
  const coveredScopeRefs = root.exclusionRefs.filter((scopeRef) => requested.includes(scopeRef));
  const selection = normalizedAttemptAbandonmentSelection(input);
  if (!selection) return null;
  const session = getWorkerBackendSession({ sqlite: readers.native }, attempt.attemptId);
  const currentTarget =
    session && getNanoHostRuntimeTarget({ sqlite: readers.native }, session.runtimeTargetId);
  if (!session || !currentTarget) return null;
  const nativeLease = readNanoHostRecoveryLease(readers.native, lease);
  const cleanup = nativeLease.proof.physicalCleanup;
  if (!cleanup) return null;
  const target = {
    targetId: currentTarget.targetId,
    identityId: currentTarget.identityId,
    deploymentId: currentTarget.deploymentId,
    connectionGeneration: cleanup.connectionGeneration,
    physicalEpoch: cleanup.physicalEpoch,
  };
  const fenceRef = `worker-backend:${attempt.attemptId}:${cleanup.observedAt}`;
  if (!verifyNanoHostTerminalDrainAndRevocation(readers.native, lease, fenceRef)) return null;

  const executions = readers.workspace.sqlite
    .prepare('SELECT id FROM control_executions WHERE work_id=? LIMIT 2')
    .all(attempt.turnId) as { id: string }[];
  if (executions.length !== 1) return null;
  const execution = {
    owner: { kind: 'workspace' as const, workspaceId: attempt.workspaceId },
    executionId: executions[0]!.id,
  };
  const terminal = readAbandonmentWorkspaceStep(
    readers.workspace,
    execution,
    'terminal-publication',
    'worker.terminal-publication'
  );
  const output = readAbandonmentWorkspaceStep(
    readers.workspace,
    execution,
    'collect',
    'worker.collect.publication'
  );
  const evidence = readAbandonmentWorkspaceStep(
    readers.workspace,
    execution,
    'collect',
    'worker.collect.transcript'
  );
  const collection = readAbandonmentWorkspaceStep(
    readers.workspace,
    execution,
    'collect',
    'worker.collect.capture'
  );
  const consume = readAbandonmentWorkspaceStep(
    readers.workspace,
    execution,
    'consume-receipt',
    'turn.start'
  );
  const release = readAbandonmentWorkspaceStep(
    readers.workspace,
    execution,
    'release',
    'worker.release'
  );
  const loss = readAbandonmentWorkspaceStep(
    readers.workspace,
    execution,
    'inspect-cleanup',
    'worker.collect.transcript.loss'
  );
  const missingDigest = `sha256:${'0'.repeat(64)}` as const;
  const missingStep = { stepId: 'missing-original-proof', digest: missingDigest };
  const workspaceSteps = {
    terminal: terminal?.descriptor ?? missingStep,
    output: output?.descriptor ?? missingStep,
    evidence: evidence?.descriptor ?? missingStep,
    collection: collection?.descriptor ?? missingStep,
    consume: consume?.descriptor ?? missingStep,
    release: release?.descriptor ?? missingStep,
  };
  const refs = new Map<ExecutionHandoff['kind'], string>();
  for (const [kind, step] of [
    ['terminal-publication', terminal],
    ['output', output],
    ['evidence', evidence],
    ['outside-workspace-collection', collection],
  ] as const) {
    if (step)
      refs.set(
        kind,
        `workspace-step/v1:${attempt.workspaceId}:${execution.executionId}:${step.ended.ref.stepId}`
      );
  }
  const missing: {
    kind: 'evidence' | 'output' | 'outside-workspace-collection' | 'terminal-publication';
    scopeRef: string;
  }[] = [];
  for (const scope of selection) {
    for (const reference of scope.missingHandoffRefs) {
      const kind = [...refs].find(([, value]) => value === reference)?.[0];
      if (!kind) return null;
      missing.push({ kind, scopeRef: scope.scopeRef });
    }
  }
  const actor = Object.fromEntries(
    Object.entries(input.actor).filter(([, value]) => value !== undefined)
  ) as unknown as Actor;
  const abandonment = {
    actor,
    requestId: input.requestId,
    missing,
    selection,
    ...(missing.some((gap) => gap.kind === 'evidence') && loss
      ? { transcriptLoss: loss.descriptor }
      : {}),
    residual: { remoteCleanup: 'pending' as const, cost: 'unknown' as const },
  };
  const acceptedWorkspace = {
    workspaceExecutionId: execution.executionId,
    workspaceSteps,
  };
  let workspaceHandoffs: ExecutionHandoff[];
  try {
    workspaceHandoffs = readTerminalReleaseWorkspace(
      db,
      readers.workspace,
      { ...acceptedWorkspace, fenceRef },
      lease,
      abandonment
    ).handoffs;
  } catch {
    return null;
  }
  const consumeFingerprint = consume?.ended.control.inputRefs[0];
  if (!consumeFingerprint) return null;
  const physicalTarget = getNanoHostRuntimeTarget({ sqlite: readers.native }, target.targetId);
  const physical =
    physicalTarget &&
    readNanoHostPhysicalCleanupReceipt(readers.native, lease, physicalTarget, (current) =>
      verifyNanoHostCleanupSubmitPlacement(db, readers.native, lease, current)
    );
  if (!physical) return null;
  const proof: NanoHostRecoveryReleaseInput['proof'] = {
    outcomeRef: attempt.outcomeRef,
    inputDisposition: { kind: 'consumed', digest: consumeFingerprint },
    cleanupDigest: commandInputHash({
      grant,
      backendSessionId: physical.session.backendSessionId,
      cleanup: physical.cleanup,
      occurrence: physical.occurrence,
    }),
    drainAndRevocationDigest: commandInputHash({
      operation: grant.operationId,
      fence: fenceRef,
    }),
    handoffs: workspaceHandoffs,
  };
  return {
    input: {
      attemptId: input.attemptId,
      target,
      fenceRef,
      coveredScopeRefs,
      grant,
      expectedRevision: input.expectedRevision,
      firstCause: attempt.terminalCause,
      abandonment,
      acceptedWorkspace,
      proof,
    },
    readProof: () => proof,
  };
}

/** Applies the publicly admitted scoped-abandonment choice through the original Core writer. */
export function applyCoreNanoHostAttemptAbandonmentInDb(
  db: CoreDb,
  input: ControlNanoHostAttemptAbandonmentInput,
  readers: { readonly native: FinalNativeReader; readonly workspace: WorkspaceDb }
): StorageDecision<ExecutionStepRef> {
  const authorityActor = Object.fromEntries(
    Object.entries(input.actor).filter(([, value]) => value !== undefined)
  ) as unknown as Actor;
  requireCurrentDeploymentAdmin(db, authorityActor);
  const key = inspectAttemptAbandonmentRequestKey(db, input);
  if (key.state === 'conflict') return { state: 'conflict', refusal: 'idempotency_key_conflict' };
  if (key.state === 'exact') return { state: 'settled', receipt: key.receipt };
  const retained = readRetainedNanoHostSubmission(db, input.attemptId);
  if (!retained) return { state: 'unknown' };
  if (
    readExecutionJournalRoot(db, retained.lease.grant.execution).revision !== input.expectedRevision
  )
    return { state: 'conflict', refusal: 'revision_conflict' };
  const original = readCoreNanoHostAttemptAbandonment(db, input, readers);
  if (!original) return { state: 'unknown' };
  return releaseCoreNanoHostRecoveryInDb(db, original.input, original.readProof, readers);
}

/** Builds the recovery decision only from the pinned peers of the existing release command. */
export function applyCoreNanoHostRecoveryReleaseInDb(
  db: CoreDb,
  input:
    | TerminalReleaseInput
    | ControlNanoHostPreparationReleaseInput
    | ControlNanoHostUnusedPreparationReleaseInput
    | ControlNanoHostReadyBindingPreparationReleaseInput,
  readers: { readonly native: FinalNativeReader; readonly workspace: WorkspaceDb }
): StorageDecision<ExecutionStepRef> {
  if ('unusedPreparation' in input || 'readyBindingPreparation' in input)
    return closeCoreNanoHostUnsubmittedPreparation(db, input, readers);
  const original = readCoreNanoHostRecoveryRelease(db, input, readers);
  if (!original) return { state: 'unknown' };
  return releaseCoreNanoHostRecoveryInDb(db, original.input, original.readProof, readers);
}

/** Inspects a lost recovery release acknowledgement using the same original command and peer proof. */
export function inspectCoreNanoHostRecoveryRelease(
  db: CoreDb,
  input:
    | TerminalReleaseInput
    | ControlNanoHostPreparationReleaseInput
    | ControlNanoHostUnusedPreparationReleaseInput
    | ControlNanoHostReadyBindingPreparationReleaseInput,
  readers: { readonly native: FinalNativeReader; readonly workspace: WorkspaceDb }
): StorageReceiptLookup<ExecutionStepRef> {
  if ('unusedPreparation' in input || 'readyBindingPreparation' in input) {
    const receipt = readCoreNanoHostUnsubmittedRelease(db, input, readers)?.committedRelease;
    return receipt ? { state: 'settled', receipt } : { state: 'unknown' };
  }
  const original = readCoreNanoHostRecoveryRelease(db, input, readers);
  return original ? inspectCoreNanoHostTerminalRelease(db, original.input) : { state: 'unknown' };
}

/** Joins the proved original preparation to its Workspace release obligation. */
function readCoreNanoHostUnsubmittedRelease(
  db: CoreDb,
  input:
    | ControlNanoHostUnusedPreparationReleaseInput
    | ControlNanoHostReadyBindingPreparationReleaseInput,
  { native, workspace }: { readonly native: FinalNativeReader; readonly workspace: WorkspaceDb }
) {
  const attempt = requireSchedulerExecutionAttempt(db, input.attemptId);
  const retained = readNanoHostCleanupOnly(native, attempt);
  const session = retained?.session;
  const receipt = retained?.proof?.physicalCleanup;
  const readyBinding = 'readyBindingPreparation' in input;
  const cleanup = retained?.proof?.occurrence;
  const decision = retained?.proof?.readyBindingProof
    ? 'binding-cleaned'
    : (retained?.proof?.imageDecision ??
      (cleanup ? 'sandbox-cleaned' : receipt ? 'create-failed' : undefined));
  if (
    !session ||
    !receipt ||
    !decision ||
    (decision === 'binding-cleaned') !== readyBinding ||
    attempt.deadline !== null ||
    !attempt.operationId ||
    !native.readonly ||
    !workspace.sqlite.readonly ||
    workspace.dataRoot !== db.dataRoot ||
    workspace.workspaceId !== attempt.workspaceId ||
    session.state !== 'cleaned' ||
    session.workspaceHandoffState !== 'complete' ||
    session.physicalCleanedAt !== receipt.observedAt ||
    receipt.connectionGeneration !== input.target.connectionGeneration ||
    receipt.physicalEpoch !== input.target.physicalEpoch ||
    session.runtimeTargetId !== input.target.targetId ||
    session.deploymentId !== input.target.deploymentId ||
    input.fenceRef !== `worker-backend:${attempt.attemptId}:${receipt.observedAt}` ||
    !isDeepStrictEqual(input.coveredScopeRefs, [
      `workspace:${attempt.workspaceId}`,
      `thread:${attempt.threadId}`,
      `turn:${attempt.turnId}`,
      `session:${attempt.launchId}`,
    ]) ||
    db.sqlite.prepare('SELECT 1 FROM control_executions WHERE id=?').get(attempt.attemptId)
  )
    return null;
  if (
    attempt.phase === 'closed' &&
    attempt.fenceRef !== (decision === 'not-enqueued' ? null : input.fenceRef)
  )
    return null;
  const target = getNanoHostRuntimeTarget({ sqlite: native }, session.runtimeTargetId);
  const pkg = findNamedAgentEnvironmentPackageSnapshot(
    workspace,
    attempt.workspaceId,
    session.launchId,
    session.packageSnapshotId
  );
  if (
    !target ||
    target.identityId !== input.target.identityId ||
    target.connectionGeneration < receipt.connectionGeneration ||
    !pkg
  )
    return null;
  const committedRelease =
    attempt.phase === 'closed' ? readCoreUnsubmittedReleaseReceipt(db, attempt) : null;
  if (attempt.phase === 'closed' && !committedRelease) return null;
  if (readyBinding) {
    if (
      !readNanoHostReadyBindingCleanup(
        db,
        native,
        workspace,
        pkg.snapshot,
        attempt,
        retained,
        target
      )
    )
      return null;
  } else if (decision === 'create-failed') {
    if (
      readNanoHostPreparationOccurrence(
        workspace,
        native,
        pkg.snapshot,
        attempt,
        session,
        target,
        retained,
        committedRelease ? 'committed-release' : 'current'
      ) !== 'create-failed' ||
      !listWorkspaceRuntimeEvidence(workspace, attempt.workspaceId).some(
        (evidence) =>
          evidence.id === workerBackendTeardownEvidenceId(session.packageSnapshotId) &&
          evidence.phase === 'teardown' &&
          evidence.turnId === attempt.turnId &&
          evidence.launchId === attempt.launchId &&
          evidence.outcome === 'succeeded' &&
          evidence.completedAt === receipt.observedAt
      )
    )
      return null;
  } else if (decision === 'sandbox-cleaned') {
    // The cleanup ACK is keyed to the original create and target, before the Workspace release.
    if (
      !cleanup ||
      cleanup.targetId !== target.targetId ||
      cleanup.identityId !== target.identityId ||
      cleanup.deploymentId !== target.deploymentId ||
      cleanup.physicalEpoch !== session.originPhysicalEpoch ||
      (receipt.physicalEpoch === cleanup.physicalEpoch
        ? receipt.connectionGeneration !== cleanup.connectionGeneration
        : receipt.connectionGeneration <= cleanup.connectionGeneration) ||
      (target.connectionGeneration === receipt.connectionGeneration &&
        target.physicalEpoch !== receipt.physicalEpoch) ||
      readNanoHostPreparationOccurrence(
        workspace,
        native,
        pkg.snapshot,
        attempt,
        session,
        target,
        retained,
        committedRelease ? 'committed-release' : 'current'
      ) !== 'sandbox-create' ||
      !listWorkspaceRuntimeEvidence(workspace, attempt.workspaceId).some(
        (evidence) =>
          evidence.id === workerBackendTeardownEvidenceId(session.packageSnapshotId) &&
          evidence.phase === 'teardown' &&
          evidence.turnId === attempt.turnId &&
          evidence.launchId === attempt.launchId &&
          evidence.outcome === 'succeeded' &&
          evidence.completedAt === receipt.observedAt
      )
    )
      return null;
  } else if (
    readNanoHostInitialImageDecision(
      workspace,
      pkg.snapshot,
      attempt,
      session,
      { ...target, physicalEpoch: receipt.physicalEpoch },
      receipt.observedAt
    ) !== decision
  )
    return null;
  const owner = { kind: 'workspace' as const, workspaceId: attempt.workspaceId };
  const turn = readProduct(workspace.sqlite, owner, 'turn', attempt.turnId);
  if (!turn || !['failed', 'interrupted'].includes(String(turn.record.status))) return null;
  const rows = workspace.sqlite
    .prepare(`SELECT c.id AS executionId,s.step_id AS stepId
    FROM control_executions c JOIN control_execution_steps s ON s.execution_id=c.id
    WHERE c.work_id=? AND json_extract(s.invocation_json,'$.carriage.operation')='worker.release'`)
    .all(attempt.turnId) as { executionId: string; stepId: string }[];
  if (rows.length !== 1) return null;
  const { executionId, stepId } = rows[0]!;
  const release = { execution: { owner, executionId }, stepId };
  const root = readExecutionJournalRoot(workspace, release.execution);
  const ended = readExecutionJournalInvocation(workspace, release);
  if (
    root.phase !== 'closed' ||
    root.definitionVersion !== WORKSPACE_WORKER_TURN_EXECUTION_DEFINITION ||
    ended.state !== 'completed' ||
    ended.control.kind !== 'release' ||
    ended.control.attemptId !== attempt.attemptId ||
    ended.carriage.bindingRef !== attempt.bindingRef ||
    !isDeepStrictEqual(ended.control.inputRefs, [attempt.turnId, attempt.inputRef]) ||
    !isDeepStrictEqual(ended.control.outputRefs, [input.fenceRef])
  )
    return null;
  return {
    attempt,
    decision,
    committedRelease,
    outcomeRef: `turn:${attempt.turnId}:${turn.record.status}`,
  };
}

/** Finds the closed Core lifecycle receipt for this unsubmitted attempt. */
function readCoreUnsubmittedReleaseReceipt(db: CoreDb, attempt: SchedulerExecutionAttemptRecord) {
  const execution = {
    owner: { kind: 'server' as const },
    executionId: `scheduler-lifecycle:${attempt.attemptId}`,
  };
  const rows = db.sqlite
    .prepare(`SELECT step_id AS stepId FROM control_execution_steps
    WHERE execution_id=? AND json_extract(control_json,'$.kind')='release' AND state='completed'`)
    .all(execution.executionId) as { stepId: string }[];
  if (rows.length !== 1) return null;
  const root = readExecutionJournalRoot(db, execution);
  if (root.phase !== 'closed' || root.definitionVersion !== CORE_SCHEDULER_LIFECYCLE_DEFINITION)
    return null;
  const receipt = { execution, stepId: rows[0]!.stepId };
  const original = readExecutionJournalInvocation(db, receipt);
  return original.control.attemptId === attempt.attemptId &&
    original.control.operationId === attempt.operationId &&
    isDeepStrictEqual(
      original.control.outputRefs,
      attempt.fenceRef ? [`fence:${attempt.fenceRef}`] : []
    )
    ? receipt
    : null;
}

/** Verifies the committed no-enqueue release of the original image preparation. */
export function hasClosedNanoHostImageRefusalRelease(
  db: CoreDb,
  attempt: SchedulerExecutionAttemptRecord,
  readers: { readonly native: FinalNativeReader; readonly workspace: WorkspaceDb }
): boolean {
  if (attempt.phase !== 'closed' || attempt.fenceRef !== null || !attempt.operationId) return false;
  return db.sqlite
    .transaction(() => {
      const retained = readNanoHostCleanupOnly(readers.native, attempt);
      const receipt = retained?.proof?.physicalCleanup;
      if (!retained || !receipt || retained.proof?.imageDecision !== 'not-enqueued') return false;
      const { session } = retained;
      const target = getNanoHostRuntimeTarget({ sqlite: readers.native }, session.runtimeTargetId);
      if (!target) return false;
      return (
        readCoreNanoHostUnsubmittedRelease(
          db,
          {
            attemptId: attempt.attemptId,
            unusedPreparation: true,
            fenceRef: `worker-backend:${attempt.attemptId}:${receipt.observedAt}`,
            target: {
              targetId: target.targetId,
              identityId: target.identityId,
              deploymentId: target.deploymentId,
              connectionGeneration: receipt.connectionGeneration,
              physicalEpoch: receipt.physicalEpoch,
            },
            coveredScopeRefs: [
              `workspace:${attempt.workspaceId}`,
              `thread:${attempt.threadId}`,
              `turn:${attempt.turnId}`,
              `session:${attempt.launchId}`,
            ],
          },
          readers
        )?.committedRelease != null
      );
    })
    .deferred();
}

/** Applies the original unsubmitted preparation's Core close after its complete physical proof. */
function closeCoreNanoHostUnsubmittedPreparation(
  db: CoreDb,
  input:
    | ControlNanoHostUnusedPreparationReleaseInput
    | ControlNanoHostReadyBindingPreparationReleaseInput,
  readers: { readonly native: FinalNativeReader; readonly workspace: WorkspaceDb }
): StorageDecision<ExecutionStepRef> {
  if (!db.sqlite.inTransaction || db.sqlite.readonly)
    throw new ExecutionAttemptRefusal('Unsubmitted preparation release requires its Core writer.');
  return db.sqlite.transaction((): StorageDecision<ExecutionStepRef> => {
    const proved = readCoreNanoHostUnsubmittedRelease(db, input, readers);
    if (!proved) return { state: 'unknown' };
    if (proved.committedRelease) return { state: 'settled', receipt: proved.committedRelease };
    const { attempt, decision, outcomeRef } = proved;
    if (decision === 'not-enqueued') {
      closeSchedulerExecutionAttemptWithoutEffects(db, {
        attemptId: attempt.attemptId,
        noOutstandingEffects: true,
        cause: 'turn-start-failed',
      });
    } else {
      const correlation = schedulerExecutionCorrelation(attempt);
      if (
        !acceptSchedulerExecutionObservation(db, {
          ...correlation,
          disposition: attempt.disposition,
          execution: 'terminal',
          fenceRef: input.fenceRef,
          outcomeRef,
        })
      )
        throw new ExecutionAttemptRefusal('Unsubmitted preparation fence changed.');
      closeSchedulerExecutionAttemptWithFence(db, {
        correlation,
        fenceRef: input.fenceRef,
        proof: {
          terminalHandoff: true,
          output: true,
          evidence: true,
          outsideWorkspaceCollection: true,
          integrationDrain: true,
          routesRevoked: true,
        },
      });
    }
    const receipt = readCoreUnsubmittedReleaseReceipt(
      db,
      requireSchedulerExecutionAttempt(db, attempt.attemptId)
    );
    if (!receipt)
      throw new ExecutionAttemptRefusal(
        'Unsubmitted preparation has no exact Core release receipt.'
      );
    return { state: 'settled', receipt };
  })();
}

/** Reconstructs the exact deciding proposal from the request and the admitted peer evidence. */
function readCoreNanoHostRecoveryRelease(
  db: CoreDb,
  input: TerminalReleaseInput | ControlNanoHostPreparationReleaseInput,
  readers: { readonly native: FinalNativeReader; readonly workspace: WorkspaceDb }
): {
  input: NanoHostRecoveryReleaseInput;
  readProof: () => NanoHostRecoveryReleaseInput['proof'] | null;
} | null {
  const lease = readRetainedNanoHostSubmission(db, input.attemptId)?.lease;
  if (!lease || input.recoveryExpectedRevision === undefined) return null;
  const { attempt, grant } = lease;
  if (!attempt.terminalCause || !attempt.outcomeRef) return null;
  const receiptExists =
    db.sqlite
      .prepare('SELECT 1 FROM control_execution_steps WHERE execution_id=? AND step_id=?')
      .get(grant.execution.executionId, terminalReleaseStepId) !== undefined;
  const readProof = () => {
    if (!('workspaceSteps' in input)) {
      if (
        attempt.disposition === 'unknown' &&
        readNanoHostWorkerLease({ sqlite: readers.native }, grant, attempt)
      )
        return readCoreNanoHostSubmittedUnknownReleaseProof(
          db,
          input,
          lease,
          readers,
          receiptExists
        );
      return readCoreNanoHostPreparationReleaseProof(db, input, lease, readers);
    }
    if (attempt.disposition !== 'accepted') return null;
    const target = getNanoHostRuntimeTarget({ sqlite: readers.native }, input.target.targetId);
    const physical =
      target &&
      readNanoHostPhysicalCleanupReceipt(readers.native, lease, target, (session) =>
        verifyNanoHostCleanupSubmitPlacement(db, readers.native, lease, session)
      );
    if (
      !physical ||
      physical.target.identityId !== input.target.identityId ||
      physical.target.deploymentId !== input.target.deploymentId ||
      physical.cleanup.connectionGeneration !== input.target.connectionGeneration ||
      physical.cleanup.physicalEpoch !== input.target.physicalEpoch ||
      input.fenceRef !== nanoHostPhysicalCleanupFenceRef(attempt, physical.cleanup) ||
      !matchesOriginalRetirementCover(
        readers.native,
        readers.workspace,
        attempt,
        physical.cleanup
      ) ||
      (!receiptExists &&
        !verifyNanoHostTerminalDrainAndRevocation(readers.native, lease, input.fenceRef))
    )
      return null;
    const workspace = readTerminalReleaseWorkspace(
      db,
      readers.workspace,
      input,
      lease,
      undefined,
      readers.native
    );
    return {
      outcomeRef: attempt.outcomeRef!,
      inputDisposition: { kind: 'consumed' as const, digest: input.workspaceSteps.consume.digest },
      cleanupDigest: commandInputHash({
        grant,
        backendSessionId: physical.session.backendSessionId,
        cleanup: physical.cleanup,
        occurrence: physical.occurrence,
      }),
      drainAndRevocationDigest: commandInputHash({
        operation: grant.operationId,
        fence: input.fenceRef,
      }),
      handoffs: workspace.handoffs,
    };
  };
  const proof = readProof();
  if (!proof) return null;
  const acceptedWorkspace =
    'workspaceSteps' in input
      ? { workspaceExecutionId: input.workspaceExecutionId, workspaceSteps: input.workspaceSteps }
      : undefined;
  return {
    input: {
      attemptId: input.attemptId,
      target: input.target,
      fenceRef: input.fenceRef,
      coveredScopeRefs: input.coveredScopeRefs,
      grant,
      expectedRevision: input.recoveryExpectedRevision,
      firstCause: attempt.terminalCause,
      ...(acceptedWorkspace ? { acceptedWorkspace } : {}),
      proof,
    },
    readProof,
  };
}

/** Fences a submitted attempt without resolving its unknown Worker delivery or consuming input. */
function readCoreNanoHostSubmittedUnknownReleaseProof(
  db: CoreDb,
  input: Pick<ControlNanoHostPreparationReleaseInput, 'target' | 'fenceRef'>,
  lease: NanoHostRecoveryLease,
  { native, workspace }: { readonly native: FinalNativeReader; readonly workspace: WorkspaceDb },
  receiptExists: boolean
): NanoHostRecoveryReleaseInput['proof'] | null {
  const { attempt, grant } = lease;
  if (
    attempt.disposition !== 'unknown' ||
    !readNanoHostWorkerLease({ sqlite: native }, grant, attempt)
  )
    return null;
  const target = getNanoHostRuntimeTarget({ sqlite: native }, input.target.targetId);
  const physical =
    target &&
    readNanoHostPhysicalCleanupReceipt(native, lease, target, (session) =>
      verifyNanoHostCleanupSubmitPlacement(db, native, lease, session)
    );
  if (
    !physical ||
    physical.session.state !== 'cleaned' ||
    physical.session.workspaceHandoffState !== 'complete' ||
    physical.target.identityId !== input.target.identityId ||
    physical.target.deploymentId !== input.target.deploymentId ||
    physical.cleanup.connectionGeneration !== input.target.connectionGeneration ||
    physical.cleanup.physicalEpoch !== input.target.physicalEpoch ||
    input.fenceRef !== `worker-backend:${attempt.attemptId}:${physical.observedAt}` ||
    (!receiptExists &&
      !verifyNanoHostTerminalDrainAndRevocation(native, lease, input.fenceRef, true)) ||
    !native.readonly ||
    !workspace.sqlite.readonly ||
    workspace.workspaceId !== attempt.workspaceId ||
    workspace.dataRoot !== db.dataRoot
  )
    return null;

  const owner = { kind: 'workspace' as const, workspaceId: attempt.workspaceId };
  const turn = readProduct(workspace.sqlite, owner, 'turn', attempt.turnId);
  const teardown = listWorkspaceRuntimeEvidence(workspace, attempt.workspaceId).find(
    (evidence) => evidence.id === workerBackendTeardownEvidenceId(attempt.inputRef)
  );
  if (
    !turn ||
    turn.record.threadId !== attempt.threadId ||
    readTurnSandboxRun(workspace.sqlite, attempt)?.reservation.attemptId !== attempt.attemptId ||
    !['failed', 'interrupted'].includes(String(turn.record.status)) ||
    attempt.outcomeRef !== `turn:${attempt.turnId}:${turn.record.status}` ||
    !teardown ||
    teardown.phase !== 'teardown' ||
    teardown.turnId !== attempt.turnId ||
    teardown.launchId !== attempt.launchId ||
    teardown.outcome !== 'succeeded' ||
    teardown.completedAt !== physical.observedAt
  )
    return null;
  const scope = { ...nativeProductScope(db.dataRoot, owner), sqlite: workspace.sqlite };
  const terminal = readNativeProductEntries(scope, attempt.turnId, 'event')
    .map(({ value }) => StoredEventV1Schema.parse(value))
    .filter((event) => event.event === 'turn.completed' || event.data.type === 'turn-completed');
  const event = terminal[0];
  if (
    terminal.length !== 1 ||
    event?.event !== 'turn.completed' ||
    event.data.type !== 'turn-completed' ||
    event.timestamp !== turn.record.completedAt ||
    event.data.stopReason !== (turn.record.status === 'failed' ? 'error' : 'aborted') ||
    !terminalEventMatchesTerminal(event.data, attempt.turnId, turn.record, turn.record)
  )
    return null;

  const [execution, duplicate] = workspace.sqlite
    .prepare('SELECT id FROM control_executions WHERE work_id=? LIMIT 2')
    .all(attempt.turnId) as { id: string }[];
  if (!execution || duplicate) return null;
  const ref = { owner, executionId: execution.id };
  const root = readExecutionJournalRoot(workspace, ref);
  if (
    root.definitionVersion !== WORKSPACE_WORKER_TURN_EXECUTION_DEFINITION ||
    root.workId !== attempt.turnId ||
    root.openSteps.some((step) => {
      const { control, carriage } = readExecutionJournalInvocation(workspace, step);
      return (
        carriage.operation !== 'worker.release' ||
        control.kind !== 'release' ||
        carriage.bindingRef !== attempt.bindingRef ||
        control.attemptId !== attempt.attemptId ||
        control.workId !== attempt.turnId ||
        !isDeepStrictEqual(control.inputRefs, [attempt.turnId, attempt.inputRef])
      );
    }) ||
    root.fingerprint !==
      commandInputHash({
        turnId: attempt.turnId,
        attemptId: attempt.attemptId,
        bindingRef: attempt.bindingRef,
        packageSnapshotId: attempt.inputRef,
      })
  )
    return null;
  const admission = requireSchedulerExecutionAttemptAdmissionContext(db, attempt.attemptId);
  const hasWorkerOutput =
    native
      .prepare(`SELECT 1 FROM worker_control_records WHERE turn_id=? AND package_snapshot_id=?
    UNION ALL SELECT 1 FROM worker_control_sequence_fingerprints WHERE turn_id=? AND package_snapshot_id=? LIMIT 1`)
      .get(attempt.turnId, attempt.inputRef, attempt.turnId, attempt.inputRef) !== undefined ||
    readNativeProductEntries(scope, attempt.turnId, 'item').some(
      ({ value }) => readRetainedV1(value, StoredItemPayloadV1Schema.parse).type !== 'user-message'
    );
  const hasWorkspaceInputs =
    listBackendWorkspaceHandles(workspace, attempt.workspaceId).some(
      (handle) => handle.packageSnapshotId === attempt.inputRef
    ) ||
    listWorkspaceMaterializationRecords(workspace, attempt.workspaceId).some(
      (record) => record.packageSnapshotId === attempt.inputRef
    ) ||
    listWorkspaceReconciliationRecords(workspace, attempt.workspaceId).some(
      (record) =>
        record.affectedRecordIds.includes(attempt.attemptId) ||
        record.affectedRecordIds.includes(attempt.inputRef)
    );
  const handoffs: ExecutionHandoff[] = [];
  for (const [key, kind, stepKind, operation] of workerHandoffSteps) {
    const rows = workspace.sqlite
      .prepare(`SELECT step_id AS stepId FROM control_execution_steps
      WHERE execution_id=? AND json_extract(invocation_json,'$.carriage.operation')=? LIMIT 2`)
      .all(ref.executionId, operation) as { stepId: string }[];
    const [row] = rows;
    if (!row) {
      if (key === 'terminal' || hasWorkerOutput || (key === 'collection' && hasWorkspaceInputs))
        return null;
      handoffs.push({
        kind,
        owner,
        ref: teardown.id,
        digest: commandInputHash({ kind, grant, teardown }),
      });
      continue;
    }
    if (rows.length !== 1) return null;
    const step = { execution: ref, stepId: row.stepId };
    const ended = readExecutionJournalEndedStep(workspace, step);
    const { carriage } = readExecutionJournalInvocation(workspace, step);
    if (
      ended.state !== 'completed' ||
      ended.control.kind !== stepKind ||
      ended.control.attemptId !== attempt.attemptId ||
      ended.control.workId !== attempt.turnId ||
      !isDeepStrictEqual(ended.control.actor, admission.triggerActor) ||
      !isDeepStrictEqual(ended.control.authorityRefs, [
        attempt.turnId,
        attempt.launchId,
        attempt.attemptId,
      ]) ||
      carriage.bindingRef !== attempt.bindingRef ||
      !isDeepStrictEqual(ended.control.inputRefs, [attempt.turnId, attempt.inputRef])
    )
      return null;
    handoffs.push({
      kind,
      owner,
      ref: `workspace-step/v1:${owner.workspaceId}:${ref.executionId}:${row.stepId}`,
      digest: nanoHostTerminalReleaseWorkspaceStep(ended, carriage).digest,
    });
  }
  return {
    outcomeRef: attempt.outcomeRef,
    cleanupDigest: commandInputHash({
      grant,
      cleanup: physical.cleanup,
      occurrence: physical.occurrence,
    }),
    drainAndRevocationDigest: commandInputHash({
      operation: grant.operationId,
      fence: input.fenceRef,
    }),
    handoffs,
  };
}

/** Resolves the applicable Workspace handoffs from the non-submitted anchor and the original product outcome. */
function readCoreNanoHostPreparationReleaseProof(
  db: CoreDb,
  input: Pick<ControlNanoHostPreparationReleaseInput, 'target' | 'fenceRef'>,
  lease: NanoHostRecoveryLease,
  { native, workspace }: { readonly native: FinalNativeReader; readonly workspace: WorkspaceDb }
): NanoHostRecoveryReleaseInput['proof'] | null {
  const { attempt, grant } = lease;
  const retained = readNanoHostCleanupOnly(native, attempt);
  const session = retained?.session;
  const cleanup = retained?.proof?.physicalCleanup;
  const target = session && getNanoHostRuntimeTarget({ sqlite: native }, session.runtimeTargetId);
  const owner = { kind: 'workspace' as const, workspaceId: attempt.workspaceId };
  const turn = readProduct(workspace.sqlite, owner, 'turn', attempt.turnId);
  const teardown = listWorkspaceRuntimeEvidence(workspace, attempt.workspaceId).find(
    (evidence) => evidence.id === workerBackendTeardownEvidenceId(attempt.inputRef)
  );
  if (
    !session ||
    !cleanup ||
    !target ||
    !verifyNanoHostPreparationCleanupPlacement(lease, session, cleanup, target) ||
    target.targetId !== input.target.targetId ||
    target.identityId !== input.target.identityId ||
    target.deploymentId !== input.target.deploymentId ||
    cleanup.connectionGeneration !== input.target.connectionGeneration ||
    cleanup.physicalEpoch !== input.target.physicalEpoch ||
    !verifyNanoHostCleanupSubmitPlacement(db, native, lease, session) ||
    input.fenceRef !== `worker-backend:${attempt.attemptId}:${cleanup.observedAt}` ||
    !turn ||
    !['failed', 'interrupted'].includes(String(turn.record.status)) ||
    attempt.outcomeRef !== `turn:${attempt.turnId}:${turn.record.status}` ||
    !teardown ||
    teardown.phase !== 'teardown' ||
    teardown.turnId !== attempt.turnId ||
    teardown.launchId !== attempt.launchId ||
    teardown.outcome !== 'succeeded' ||
    teardown.completedAt !== cleanup.observedAt
  )
    return null;
  const placement = commandInputHash({ grant, session, cleanup });
  return {
    outcomeRef: attempt.outcomeRef!,
    inputDisposition: { kind: 'non-submission', digest: placement },
    cleanupDigest: commandInputHash({ grant, receipt: retained.proof, target: input.target }),
    drainAndRevocationDigest: commandInputHash({
      grant,
      phase: 'revoked-before-native-submission',
      placement,
    }),
    handoffs: workerHandoffSteps.map(([, kind]) => ({
      kind,
      owner,
      ref: kind === 'terminal-publication' ? attempt.turnId : teardown.id,
      digest: commandInputHash({ kind, outcome: attempt.outcomeRef, teardown, placement }),
    })),
  };
}

/** Releases a proved failed start or recovery close under the original Core grant. */
export function releaseCoreNanoHostRecoveryInDb(
  db: CoreDb,
  input: NanoHostRecoveryReleaseInput,
  // A2 holds both admitted peer openings through commit. A9 supplies the exact cleanup
  // and drain/revocation proof, and Workspace supplies the original applicable handoffs.
  readProof: (
    lease: NanoHostRecoveryLease,
    target: NanoHostRecoveryReleaseInput['target'],
    fenceRef: string,
    coveredScopeRefs: readonly string[]
  ) => NanoHostRecoveryReleaseInput['proof'] | null,
  readers?: { readonly workspace: WorkspaceDb; readonly native: FinalNativeReader }
): StorageDecision<ExecutionStepRef> {
  if (!db.sqlite.inTransaction || db.sqlite.readonly)
    throw new ExecutionAttemptRefusal('Recovery release requires the Core writer transaction.');
  const original = readRetainedNanoHostSubmission(db, input.attemptId);
  if (!original) return { state: 'unknown' };
  const { lease } = original;
  const { attempt, grant } = lease;
  if (!isDeepStrictEqual(grant, input.grant)) return { state: 'conflict' };
  const abandonment = input.abandonment;
  const administrator = abandonment && requireCurrentDeploymentAdmin(db, abandonment.actor);
  const auditId = recoveryAbandonmentAuditId(input);
  const prior = inspectCoreNanoHostTerminalRelease(db, input);
  if (prior.state !== 'absent') return prior;
  const root = readExecutionJournalRoot(db, grant.execution);
  const selected = requireSchedulerExecutionAttemptAdmissionContext(
    db,
    attempt.attemptId
  ).workerStorageChoice;
  const volume = selected?.kind === 'selected' ? selected.storageRef : undefined;
  const releasesVolume = volume !== undefined && input.coveredScopeRefs.includes(volume);
  const allowedScopes = [
    `workspace:${attempt.workspaceId}`,
    `thread:${attempt.threadId}`,
    `turn:${attempt.turnId}`,
    `session:${attempt.launchId}`,
    ...(volume ? [volume] : []),
  ];
  const firstCause = attempt.terminalCause;
  if (root.revision !== input.expectedRevision)
    return { state: 'conflict', refusal: 'revision_conflict' };
  if (
    root.phase === 'closed' ||
    attempt.phase === 'open' ||
    !firstCause ||
    firstCause !== input.firstCause ||
    (root.terminalCause !== null && root.terminalCause !== firstCause) ||
    (attempt.fenceRef !== null && attempt.fenceRef !== input.fenceRef) ||
    (attempt.phase === 'closed' && attempt.fenceRef !== input.fenceRef) ||
    (!abandonment &&
      volume !== undefined &&
      root.exclusionRefs.includes(volume) &&
      !releasesVolume) ||
    input.coveredScopeRefs.length === 0 ||
    new Set(input.coveredScopeRefs).size !== input.coveredScopeRefs.length ||
    input.coveredScopeRefs.some(
      (scope) => !allowedScopes.includes(scope) || !root.exclusionRefs.includes(scope)
    )
  )
    return { state: 'conflict' };
  // A granted final has its own closeout, including the original turn.start receipt.
  const hasFinal = hasCoreWorkerFinalIntake(db, attempt.attemptId);
  const handoffKinds = new Set(input.proof.handoffs.map((handoff) => handoff.kind));
  const missing = workerHandoffSteps.filter(([, kind]) => !handoffKinds.has(kind));
  if (
    (hasFinal && !abandonment) ||
    !hasCompleteExecutionHistory(db, grant.execution) ||
    attempt.outcomeRef !== input.proof.outcomeRef ||
    (firstCause === 'turn-start-failed' &&
      input.proof.inputDisposition?.kind !== 'non-submission') ||
    input.proof.handoffs.length !== handoffKinds.size ||
    input.proof.handoffs.length + missing.length !== workerHandoffSteps.length ||
    (abandonment
      ? !readers?.workspace.sqlite.readonly ||
        !readers.native.readonly ||
        readers.workspace.dataRoot !== db.dataRoot ||
        readers.workspace.workspaceId !== attempt.workspaceId ||
        missing.length === 0 ||
        abandonment.missing.length !== missing.length * input.coveredScopeRefs.length ||
        input.coveredScopeRefs.some((scopeRef) =>
          missing.some(
            ([, kind]) =>
              abandonment.missing.filter((gap) => gap.kind === kind && gap.scopeRef === scopeRef)
                .length !== 1
          )
        )
      : missing.length !== 0) ||
    input.proof.handoffs.some(
      (handoff) =>
        handoff.owner.kind !== 'workspace' || handoff.owner.workspaceId !== attempt.workspaceId
    ) ||
    !isDeepStrictEqual(
      input.proof.inputDisposition
        ? readProof(lease, input.target, input.fenceRef, input.coveredScopeRefs)
        : readers &&
            !abandonment &&
            readCoreNanoHostSubmittedUnknownReleaseProof(db, input, lease, readers, false),
      input.proof
    )
  )
    return { state: 'unknown' };
  if (hasFinal && abandonment && readers) {
    const final = readWorkerFinalEvidenceOrNull(
      inspectAcceptedNanoHostFinalInDb,
      db,
      readers.native,
      attempt.attemptId
    );
    if (final?.state !== 'settled' || !isDeepStrictEqual(final.grant, grant))
      return { state: 'unknown' };
    try {
      const stopReason = canonicalStopReasonForAcceptedWorkerFinalStatus(
        {
          status: final.terminalData.status,
          acceptedAt: final.acceptedAt,
          // Retained Worker completions can carry the original end_turn spelling.
          stopReason:
            final.terminalData.stopReason === 'end_turn'
              ? 'completed'
              : final.terminalData.stopReason,
        },
        firstCause
      );
      const status = turnStatusForCanonicalWorkerStopReason(stopReason);
      const { sqlite } = readers.workspace;
      const owner = { kind: 'workspace' as const, workspaceId: attempt.workspaceId };
      const matchesTerminalDecision = sqlite
        .transaction(() => {
          const turn = readProduct(sqlite, owner, 'turn', attempt.turnId);
          if (
            !turn ||
            turn.record.threadId !== attempt.threadId ||
            turn.record.status !== status ||
            attempt.outcomeRef !== `turn:${attempt.turnId}:${status}`
          )
            return false;
          // The original Turn and its immutable terminal event share this admitted read snapshot.
          const scope = { ...nativeProductScope(db.dataRoot, owner), sqlite };
          const terminalEvents = readNativeProductEntries(scope, attempt.turnId, 'event')
            .map(({ revision, value }) => ({ revision, event: StoredEventV1Schema.parse(value) }))
            .filter(
              ({ event }) =>
                event.event === 'turn.completed' || event.data.type === 'turn-completed'
            );
          const original = terminalEvents[0];
          if (!original || terminalEvents.length !== 1 || original.revision !== 1) return false;
          const { event, data, timestamp } = original.event;
          return (
            event === 'turn.completed' &&
            data.type === 'turn-completed' &&
            timestamp === turn.record.completedAt &&
            data.stopReason === stopReason &&
            data.turn.id === attempt.turnId &&
            data.turn.threadId === attempt.threadId &&
            isDeepStrictEqual(data.turn.owner, owner) &&
            terminalEventMatchesTerminal(data, attempt.turnId, turn.record, turn.record)
          );
        })
        .deferred();
      if (!matchesTerminalDecision) return { state: 'unknown' };
    } catch {
      return { state: 'unknown' };
    }
  }
  if (releasesVolume) {
    if (!readers || !volume) return { state: 'unknown' };
    const session = getWorkerBackendSession({ sqlite: readers.native }, attempt.attemptId);
    if (!session || !provesSelectedVolumeRelease(db, lease, root, volume, readers, session))
      return { state: 'unknown' };
    if (
      attempt.disposition !== 'accepted' &&
      input.proof.inputDisposition !== undefined &&
      !isDeepStrictEqual(
        readCoreNanoHostPreparationReleaseProof(db, input, lease, readers),
        input.proof
      )
    )
      return { state: 'unknown' };
  }
  if ((abandonment || (releasesVolume && attempt.disposition === 'accepted')) && readers) {
    const target = getNanoHostRuntimeTarget({ sqlite: readers.native }, input.target.targetId);
    const physical =
      target &&
      readNanoHostPhysicalCleanupReceipt(readers.native, lease, target, (session) =>
        verifyNanoHostCleanupSubmitPlacement(db, readers.native, lease, session)
      );
    if (
      !physical ||
      physical.session.state !== 'cleaned' ||
      physical.session.workspaceHandoffState !== 'complete' ||
      physical.target.identityId !== input.target.identityId ||
      physical.target.deploymentId !== input.target.deploymentId ||
      physical.cleanup.connectionGeneration !== input.target.connectionGeneration ||
      physical.cleanup.physicalEpoch !== input.target.physicalEpoch ||
      input.fenceRef !== nanoHostPhysicalCleanupFenceRef(attempt, physical.cleanup) ||
      !verifyNanoHostTerminalDrainAndRevocation(readers.native, lease, input.fenceRef)
    )
      return { state: 'unknown' };
  }
  // Backend acceptance requires the full Workspace release even before a Worker final is recorded.
  if (attempt.disposition === 'accepted') {
    if (
      !input.acceptedWorkspace ||
      !readers?.workspace.sqlite.readonly ||
      !readers.native.readonly ||
      input.proof.inputDisposition?.kind !== 'consumed'
    )
      return { state: 'unknown' };
    try {
      const workspace = readTerminalReleaseWorkspace(
        db,
        readers.workspace,
        { ...input.acceptedWorkspace, fenceRef: input.fenceRef },
        lease,
        abandonment,
        readers.native
      );
      const native = readNanoHostWorkerLease({ sqlite: readers.native }, grant, attempt);
      if (
        !native ||
        native.binding.harnessOperationId !== workspace.consume.requestId ||
        native.binding.harnessSequence !== workspace.consume.sequence ||
        !isDeepStrictEqual(workspace.handoffs, input.proof.handoffs)
      )
        return { state: 'unknown' };
    } catch {
      // A missing or unreadable original step leaves the original release unacknowledged.
      return { state: 'unknown' };
    }
  }
  const unresolved = new CoreJournalRefusal(
    'Recovery release has unresolved input or writer proof.'
  );
  try {
    return db.sqlite.transaction(() => {
      let auditDigest: string | undefined;
      if (abandonment && administrator && auditId) {
        const audit = recordServerAuditEvent({
          coreDb: db,
          auditEventId: auditId,
          requestId: abandonment.requestId ?? abandonmentRequestId(input),
          action: abandonmentAction,
          actor: { kind: 'user', id: administrator.userId },
          workspaceId: attempt.workspaceId,
          threadId: attempt.threadId,
          turnId: attempt.turnId,
          launchId: attempt.launchId,
          resource: grant.execution.executionId,
          resourceRevision: root.revision,
          category: 'system',
          outcome: 'succeeded',
          severity: 'warning',
          summary: canonicalJsonText({
            attemptId: attempt.attemptId,
            fenceRef: input.fenceRef,
            cleanup: input.proof.cleanupDigest,
            drainAndRevocation: input.proof.drainAndRevocationDigest,
            missing: abandonment.missing,
            transcriptLoss: abandonment.transcriptLoss ?? null,
            ...(abandonment.selection ? { selection: abandonment.selection } : {}),
            released: input.coveredScopeRefs,
            remaining: root.exclusionRefs.filter(
              (scope) => !input.coveredScopeRefs.includes(scope)
            ),
            residual: abandonment.residual,
          }),
        });
        auditDigest = commandInputHash(audit);
      }
      const released = commitTerminalReleaseEvidence(
        db,
        input,
        lease,
        input.proof.handoffs,
        input.proof.cleanupDigest,
        firstCause,
        abandonment && auditId && auditDigest
          ? { auditId, auditDigest, missing: abandonment.missing }
          : undefined
      );
      if (released.state !== 'settled') throw unresolved;
      closeSchedulerExecutionAttemptWithFence(db, {
        correlation: schedulerExecutionCorrelation(attempt),
        fenceRef: input.fenceRef,
        ...(auditId
          ? { abandonment: { receipt: released.receipt, auditId } }
          : {
              proof: {
                terminalHandoff: true,
                output: true,
                evidence: true,
                outsideWorkspaceCollection: true,
                integrationDrain: true,
                routesRevoked: true,
              } as const,
            }),
      });
      return released;
    })();
  } catch (error) {
    // A refused barrier rolls back both the staged proof steps and the attempted release.
    if (error !== unresolved) throw error;
    return { state: 'unknown' };
  }
}

const containmentEvidenceAction = 'security.containment-evidence';

function containmentEvidenceAuditId(evidenceId: string): string {
  return deriveEntityId('aud', [containmentEvidenceAction, evidenceId]);
}

/** Reads the exact redacted handoff for the independent Server work publisher. */
export function readContainmentEvidenceHandoff(
  db: CoreDb,
  evidenceId: string
): ServerEvidenceBundleRecord | null {
  const row = db.sqlite
    .prepare('SELECT * FROM audit_events WHERE audit_event_id=?')
    .get(containmentEvidenceAuditId(evidenceId));
  if (!row) return null;
  const event = auditEventFromRow(row);
  const evidence = event.kernelEvidence;
  if (
    event.action !== containmentEvidenceAction ||
    event.workspaceId !== null ||
    evidence?.kind !== containmentEvidenceAction ||
    evidence.evidenceId !== evidenceId
  )
    throw new CoreJournalRefusal('Original containment evidence conflicts.');
  return ServerEvidenceBundleRecordSchema.parse({
    id: evidenceId,
    owner: { kind: 'server' },
    threadId: event.threadId,
    turnId: event.turnId,
    launchId: event.launchId,
    goalId: null,
    backendType: evidence.backendType,
    sourceKind: evidence.sourceKind,
    summary: event.summary,
    rawEvidenceRefs: [],
    redactedEvidenceRefs: evidence.redactedEvidenceRefs,
    contentDigests: evidence.contentDigests,
    retentionClass: 'workspace-audit',
    sensitivityClass: 'restricted',
    importStatus: 'collected',
    requiredFeatures: [],
    createdAt: event.createdAt,
  });
}

type ContainmentAuditEvidence = Extract<
  NonNullable<KernelAuditEvent['kernelEvidence']>,
  { kind: 'security.containment-evidence' }
>;
type ContainmentEvidenceFacts = Pick<
  ServerEvidenceBundleRecord,
  'id' | 'threadId' | 'turnId' | 'launchId' | 'summary' | 'createdAt'
> &
  Pick<
    ContainmentAuditEvidence,
    'backendType' | 'sourceKind' | 'redactedEvidenceRefs' | 'contentDigests'
  >;

/** Keeps the kernel decision independent of the destination EvidenceBundle publisher. */
function appendContainmentEvidenceHandoff(
  db: CoreDb,
  actor: ActorRef,
  facts: ContainmentEvidenceFacts
): void {
  const now = new Date(facts.createdAt);
  recordServerAuditEvent({
    coreDb: db,
    auditEventId: containmentEvidenceAuditId(facts.id),
    action: containmentEvidenceAction,
    actor,
    category: 'system',
    outcome: 'succeeded',
    workspaceId: null,
    threadId: facts.threadId,
    turnId: facts.turnId,
    launchId: facts.launchId,
    resource: `evidence:${facts.id}`,
    summary: facts.summary,
    now,
    occurredAt: now,
    kernelEvidence: {
      kind: containmentEvidenceAction,
      evidenceId: facts.id,
      sourceKind: facts.sourceKind,
      backendType: facts.backendType,
      redactedEvidenceRefs: facts.redactedEvidenceRefs,
      contentDigests: facts.contentDigests,
    },
  });
}

type IdleCleanupIntent = Extract<ControlCoreJournalInput, { kind: 'idle-intent' }>;

function requireIdleDeletePredecessor(
  db: CoreDb,
  input: IdleCleanupIntent,
  sandboxId: string
): void {
  const request = createNanoHostEffectRequest(input.identity, input.attemptId, 'bridge.close', {
    attemptId: input.attemptId,
    sandboxId,
  });
  const ref: ExecutionStepRef = {
    execution: { owner: { kind: 'server' }, executionId: `idle-cleanup:${request.requestId}` },
    stepId: `effect:${request.requestId}`,
  };
  const present = db.sqlite
    .prepare('SELECT 1 FROM control_executions WHERE id = ?')
    .get(ref.execution.executionId);
  // The original direct delete is permitted when there is no bridge occurrence to continue.
  if (!present && !input.predecessor) return;
  const refusal = 'Idle cleanup predecessor changed before delete admission.';
  if (!present || !input.predecessor || !isDeepStrictEqual(input.predecessor.ref, ref))
    throw new CoreJournalRefusal(refusal);
  const root = readExecutionJournalRoot(db, ref.execution);
  const previous = readExecutionJournalInvocation(db, ref);
  if (
    root.definitionVersion !== CORE_IDLE_CLEANUP_EXECUTION_DEFINITION ||
    root.workId !== request.requestId ||
    root.revision !== input.predecessor.revision ||
    root.phase !== 'closed' ||
    previous.state !== 'completed' ||
    previous.carriage.operation !== 'bridge.close' ||
    previous.carriage.requestId !== request.requestId ||
    previous.carriage.bindingRef !== input.sandboxBindingRef ||
    previous.control.attemptId !== input.attemptId ||
    previous.control.target?.targetId !== input.identity.runtimeTargetId ||
    previous.control.target.allocationRef !== input.sandboxBindingRef ||
    !previous.control.physicalFenceRefs.includes(input.originPhysicalEpoch) ||
    !isDeepStrictEqual(previous.control.actor, input.package.triggerActor) ||
    !hasCoreIdleCleanupConsumption(db, previous)
  )
    throw new CoreJournalRefusal(refusal);
}

/** Reserves the original closed resident's physical scope against one pinned Native snapshot. */
export function reserveCoreIdleCleanupInDb(
  db: CoreDb,
  input: IdleCleanupIntent,
  native: CoreDb['sqlite'] | undefined,
  hooks?: CoreJournalWorkerHooks
): string {
  if (!db.sqlite.inTransaction || db.sqlite.readonly || !native?.readonly || !native.inTransaction)
    throw new CoreJournalRefusal('Idle cleanup requires an original Core scope reservation.');

  const intent = decodeExecutionJournalIntent(input.intentJson);
  const attempt = requireSchedulerExecutionAttempt(db, input.attemptId);
  const admission = requireSchedulerExecutionAttemptAdmissionContext(db, input.attemptId);
  const nanoHost = { sqlite: native };
  const anchor = getWorkerBackendSession(nanoHost, input.attemptId);
  const target = getNanoHostRuntimeTarget(nanoHost, input.identity.runtimeTargetId);
  const identity = anchor && {
    launchId: anchor.launchId,
    backendKind: anchor.backendKind,
    backendSessionId: anchor.backendSessionId,
    deploymentId: anchor.deploymentId,
    packageSnapshotId: anchor.packageSnapshotId,
    runtimeTargetId: anchor.runtimeTargetId,
    stagingDirectoryRef: anchor.stagingDirectoryRef,
    transientProviderInstanceId: anchor.transientProviderInstanceId,
  };
  const { operation, requestId } = intent.carriage;
  const cleanup = operation === 'bridge.close' || operation === 'sandbox.delete';
  const creator = anchor && readNanoHostCreatorForSession(nanoHost, anchor);
  // Only the original creator's idle withdrawal can use reference.import without an open Turn.
  const mountedWithdrawal =
    operation === 'reference.import' && input.incomingRetirementClaim !== undefined;
  const refusal =
    cleanup &&
    readSandboxReleaseRefusalFence(
      db,
      input.sandboxBindingRef,
      input.identity.runtimeTargetId,
      input.originPhysicalEpoch,
      attempt.attemptId
    );
  if (
    (!refusal && (attempt.phase !== 'closed' || !attempt.fenceRef)) ||
    attempt.backendId !== input.backendId ||
    !anchor ||
    !isDeepStrictEqual(identity, input.identity) ||
    anchor.workspaceId !== attempt.workspaceId ||
    anchor.threadId !== attempt.threadId ||
    anchor.turnId !== attempt.turnId ||
    anchor.launchId !== attempt.launchId ||
    anchor.packageSnapshotId !== attempt.inputRef ||
    anchor.sandboxBindingRef !== attempt.bindingRef ||
    anchor.originPhysicalEpoch !== input.originPhysicalEpoch ||
    !target?.predecessorFenced ||
    !target.ready ||
    !target.freshEmpty ||
    target.deploymentId !== anchor.deploymentId ||
    target.physicalEpoch !== input.originPhysicalEpoch ||
    !isEntityId('hepoch', input.originPhysicalEpoch)
  )
    throw new CoreJournalRefusal(
      'Core idle cleanup has no exact closed resident provenance or current Epoch.'
    );
  if (
    input.package.workspaceId !== anchor.workspaceId ||
    input.package.threadId !== anchor.threadId ||
    input.package.turnId !== anchor.turnId ||
    input.package.launchId !== anchor.launchId ||
    input.package.snapshotId !== anchor.packageSnapshotId ||
    !isDeepStrictEqual(input.package.triggerActor, admission.triggerActor) ||
    !isDeepStrictEqual(intent.control.actor, admission.triggerActor)
  )
    throw new CoreJournalRefusal(
      'Core idle cleanup immutable package actor or physical lineage conflicts.'
    );

  const sandboxId = nanoHostIncarnationIdFromBackendSessionId(anchor.backendSessionId);
  const resident = native
    .prepare(`SELECT sandbox_runtime_id AS id, drain_state AS drain FROM sandbox_runtime_records
      WHERE sandbox_binding_ref = ? AND runtime_target_id = ? AND origin_physical_epoch = ?
      AND sandbox_runtime_id = ?`)
    .get(
      input.sandboxBindingRef,
      target.targetId,
      input.originPhysicalEpoch,
      nanoHostIncarnationIdFromBackendSessionId(anchor.backendSessionId)
    ) as { id: string; drain: string } | undefined;
  const nativeRead = createNanoHostCoreReads({
    read: (query) => ({ state: 'ready', value: query(native) }),
  });
  const originalDrain = refusal ? nativeRead.readResident(input.sandboxBindingRef) : undefined;
  const idleCohort =
    cleanup && resident?.drain === 'draining'
      ? readIdleSandboxHarnesses({ sqlite: native }, resident.id)
      : [];
  const warmClose =
    idleCohort.find((harness) => harness.warmCloseCleanup)?.harnessInstanceId ?? null;
  if (
    !resident ||
    (cleanup && resident.drain !== 'draining') ||
    (mountedWithdrawal && (!anchor.originalPlacement || resident.drain !== 'accepting')) ||
    (refusal && (originalDrain?.state !== 'ready' || !originalDrain.value?.refusalDrained)) ||
    (input.sandboxId !== undefined && input.sandboxId !== sandboxId) ||
    nonClosedSandboxAttempts(
      db,
      input.backendId,
      { scope: input.package, snapshotId: input.package.snapshotId },
      target.targetId,
      input.originPhysicalEpoch,
      resident.id,
      nanoHost
    ).some((active) => !refusal || active.attemptId !== attempt.attemptId) ||
    (!refusal &&
      drizzle(
        native
      ).get(sql`SELECT 1 FROM harness_instance_records h WHERE h.sandbox_runtime_id = ${resident.id}
        AND (h.schema_version <> 1 OR h.active_turn_count <> 0
          OR (h.harness_instance_id IS NOT ${warmClose} AND h.operation_state NOT IN ('idle', 'settled'))
          OR EXISTS (SELECT 1 FROM harness_residency b
            WHERE b.harness_instance_id = h.harness_instance_id
            AND (b.schema_version <> 1 OR b.occupied_turn_id IS NOT NULL
              OR b.occupied_attempt_id IS NOT NULL))) LIMIT 1`))
  )
    throw new CoreJournalRefusal('Core idle cleanup resident is stale or has live work.');

  const expectedKind =
    operation === 'bridge.close' || mountedWithdrawal
      ? 'inspect-cleanup'
      : operation === 'sandbox.delete'
        ? 'release'
        : 'collect';
  if (
    intent.execution.ref.owner.kind !== 'server' ||
    intent.execution.definitionVersion !== CORE_IDLE_CLEANUP_EXECUTION_DEFINITION ||
    (!cleanup &&
      !mountedWithdrawal &&
      operation !== 'workspace.collect' &&
      operation !== 'file.export') ||
    intent.control.kind !== expectedKind ||
    intent.execution.ref.executionId !== `idle-cleanup:${requestId}` ||
    intent.execution.workId !== requestId ||
    intent.stepId !== `effect:${requestId}` ||
    intent.control.operationId !== requestId ||
    intent.carriage.bindingRef !== input.sandboxBindingRef ||
    intent.control.attemptId !== input.attemptId ||
    intent.control.target?.allocationRef !== input.sandboxBindingRef ||
    intent.control.target.targetId !== target.targetId ||
    !isDeepStrictEqual(intent.execution.exclusionRefs, [
      input.sandboxBindingRef,
      input.originPhysicalEpoch,
    ]) ||
    !intent.control.authorityRefs.includes(anchor.sandboxBindingRef) ||
    !intent.control.physicalFenceRefs.includes(input.originPhysicalEpoch) ||
    intent.control.deadlineUnixNano === null ||
    intent.control.deadlineUnixNano <= BigInt(Date.now()) * 1_000_000n ||
    (cleanup &&
      requestId !==
        (operation === 'bridge.close'
          ? createNanoHostEffectRequest(input.identity, input.attemptId, operation, {
              attemptId: input.attemptId,
              sandboxId,
            }).requestId
          : // The incarnation's Delete is keyed by its original creator; the bridge by this member.
            creator &&
            createNanoHostEffectRequest(creator, creator.attemptId, operation, {
              attemptId: creator.attemptId,
              sandboxId,
            }).requestId))
  )
    throw new CoreJournalRefusal('Core idle cleanup intent conflicts with its original scope.');
  if (
    db.sqlite
      .prepare('SELECT 1 FROM control_executions WHERE id = ?')
      .get(intent.execution.ref.executionId)
  )
    throw new CoreJournalRefusal(
      'Core idle cleanup key already exists; inspect retained result only.',
      'idle_cleanup_result_only'
    );
  if (operation === 'sandbox.delete') requireIdleDeletePredecessor(db, input, sandboxId);
  else if (
    input.predecessor &&
    !(operation === 'bridge.close' && refusal && isDeepStrictEqual(input.predecessor, refusal))
  )
    throw new CoreJournalRefusal('Idle cleanup predecessor changed before admission.');

  // Capture can wait after the refused close. Verify the incoming claim in the same
  // Core transaction that gives the original resident its first physical cleanup intent.
  const claim = input.incomingRetirementClaim;
  if (claim) {
    const incoming = requireSchedulerExecutionAttempt(db, claim.attemptId);
    if (
      (!cleanup && !mountedWithdrawal) ||
      input.predecessor !== undefined ||
      incoming.attemptId === attempt.attemptId ||
      incoming.backendId !== input.backendId ||
      incoming.workspaceId !== claim.workspaceId ||
      incoming.threadId !== claim.threadId ||
      incoming.turnId !== claim.turnId ||
      incoming.launchId !== claim.launchId ||
      incoming.phase !== 'open' ||
      incoming.disposition !== 'not_accepted' ||
      incoming.operationId !== null ||
      incoming.deadline !== null
    )
      throw new CoreJournalRefusal('Incoming retirement claim changed before idle cleanup.');
  }

  // X8 rebind cutpoint: strictly after identifying the old intent and before executing the withdraw decision.
  hooks?.beforeWithdrawDecision?.();

  // Re-verify fresh Native drain/residency state right before the withdraw decision so a concurrent rebind
  // committed before the decision refuses withdrawal without adding any receipt obligation (X8, W11).
  // `native` holds a deferred WAL snapshot from before `beforeWithdrawDecision`; open a short query-only
  // handle on the same Native file to observe any competing rebind commit that landed before the decision.
  if (hooks?.beforeWithdrawDecision && native.name && native.name !== ':memory:') {
    const freshNative = new Database(native.name, { readonly: true });
    let stillValid = false;
    try {
      freshNative.pragma('query_only = ON');
      const freshNanoHost = { sqlite: freshNative };
      stillValid = freshNative
        .transaction(() => {
          const freshResident = freshNative
            .prepare(`SELECT sandbox_runtime_id AS id, drain_state AS drain FROM sandbox_runtime_records
              WHERE sandbox_binding_ref = ? AND runtime_target_id = ? AND origin_physical_epoch = ?
              AND sandbox_runtime_id = ?`)
            .get(input.sandboxBindingRef, target.targetId, input.originPhysicalEpoch, sandboxId) as
            | { id: string; drain: string }
            | undefined;
          if (
            !freshResident ||
            (cleanup && freshResident.drain !== 'draining') ||
            (mountedWithdrawal &&
              (!anchor.originalPlacement || freshResident.drain !== 'accepting')) ||
            nonClosedSandboxAttempts(
              db,
              input.backendId,
              { scope: input.package, snapshotId: input.package.snapshotId },
              target.targetId,
              input.originPhysicalEpoch,
              freshResident.id,
              freshNanoHost
            ).some((active) => !refusal || active.attemptId !== attempt.attemptId) ||
            (!refusal &&
              drizzle(
                freshNative
              ).get(sql`SELECT 1 FROM harness_instance_records h WHERE h.sandbox_runtime_id = ${freshResident.id}
                AND (h.schema_version <> 1 OR h.active_turn_count <> 0
                  OR (h.harness_instance_id IS NOT ${warmClose} AND h.operation_state NOT IN ('idle', 'settled'))
                  OR EXISTS (SELECT 1 FROM harness_residency b
                    WHERE b.harness_instance_id = h.harness_instance_id
                    AND (b.schema_version <> 1 OR b.occupied_turn_id IS NOT NULL
                      OR b.occupied_attempt_id IS NOT NULL))) LIMIT 1`))
          ) {
            return false;
          }
          return true;
        })
        .deferred();
    } finally {
      freshNative.close();
    }
    if (!stillValid) {
      throw new CoreJournalRefusal('Core idle cleanup resident is stale or has live work.');
    }
  }

  if (cleanup) {
    const existingDesired = readNanoHostDesiredObject(db.sqlite, target.targetId, sandboxId);
    if (!existingDesired) {
      throw new CoreJournalRefusal(
        'Core idle cleanup has no durable Host desired Sandbox object to withdraw.'
      );
    }
    // S6 / R2: A late Delete (or bridge.close) after an early exact_stop or after want='forget'
    // evaluates retained evidence inside this admission transaction first.
    const checkRetained =
      existingDesired.want === 'forget' ||
      (expectedKind === 'release' &&
        existingDesired.lastStatus?.kind === 'sandbox' &&
        existingDesired.lastStatus.phase === 'absent' &&
        existingDesired.lastStatus.proof.kind === 'exact_stop');
    if (checkRetained) {
      const coveredReceipt = evaluateRetainedExactStopForIdleDelete(existingDesired, {
        deleteRequestId: requestId,
        sandboxId,
        originPhysicalEpoch: input.originPhysicalEpoch,
        observer: {
          targetId: target.targetId,
          identityId: target.identityId,
          deploymentId: target.deploymentId,
          physicalEpoch: target.physicalEpoch,
          connectionGeneration: target.connectionGeneration,
        },
      });
      const attachedPlacement =
        anchor.originalPlacement?.attachment.kind === 'attached'
          ? anchor.originalPlacement.attachment
          : null;
      const coversAttachedStorage =
        !attachedPlacement ||
        (coveredReceipt !== null &&
          'writerObservation' in coveredReceipt.result &&
          coveredReceipt.result.writerObservation?.state === 'detached' &&
          coveredReceipt.result.writerObservation.storageRef === attachedPlacement.storageRef &&
          coveredReceipt.result.writerObservation.attachmentGeneration ===
            attachedPlacement.attachmentGeneration);
      if (coveredReceipt && coversAttachedStorage) {
        const written = writeExecutionJournalIntent(db, intent, input.processWitness);
        if (expectedKind === 'release') {
          const { requestId: _ignoredReqId, ...outcome } = coveredReceipt.result;
          const settledAt = new Date().toISOString();
          const stepTransition: DesiredStepTransition = {
            obligationId: intent.carriage.requestId,
            obligationKind: 'idle-delete',
            outcome:
              'failureCode' in outcome
                ? { state: 'failed', owner: 'host', reason: outcome.failureCode, settledAt }
                : { state: 'succeeded', settledAt },
          };
          ((_decision: DesiredStepTransition) => {
            settleCoreIdleDeleteReceipt(
              db,
              { ...intent, control: { ...intent.control, outputRefs: [] } },
              'failureCode' in outcome ? 'failed' : 'completed',
              commandInputHash(outcome),
              executionJournalProcessWitness(),
              coveredReceipt
            );
          })(stepTransition);
        }
        return encodeExecutionJournalValue(written);
      }
      if (existingDesired.want === 'forget') {
        throw new CoreJournalRefusal(
          'Sandbox desired object is already forgotten without covering stop proof.'
        );
      }
    }
  }

  const written = writeExecutionJournalIntent(db, intent, input.processWitness);
  if (cleanup) {
    const withdrawn = applyNanoHostDesiredObjectsMutation(
      db.sqlite,
      {
        kind: 'advance-want',
        targetId: target.targetId,
        objectId: sandboxId,
        want: 'absent',
        settlementMetaPatch:
          expectedKind === 'release'
            ? { stopMode: 'idle', idleDeleteReceiptRequired: true }
            : { stopMode: 'idle' },
        observedAt: new Date().toISOString(),
      },
      buildCoreHostObligationHooks(db)
    );
    if (withdrawn.kind === 'advance-want' && withdrawn.record === null) {
      throw new CoreJournalRefusal(
        'Core idle cleanup has no durable Host desired Sandbox object to withdraw.'
      );
    }
  }
  return encodeExecutionJournalValue(written);
}

type ReleaseRefusalHandoff = Extract<
  ControlCoreJournalInput,
  { kind: 'sandbox-release-refusal-handoff' }
>;

/** Both writers address the order's original attempt, including after a lost ACK. */
function requireReleaseRefusalHandoff(
  db: CoreDb,
  native: CoreDb['sqlite'],
  workspace: WorkspaceDb,
  input: ReleaseRefusalHandoff
) {
  const executionId = input.ref.execution.executionId;
  const order = readSandboxReleaseRefusalOrder(db, executionId);
  if (
    !order?.attemptId ||
    input.ref.execution.owner.kind !== 'server' ||
    input.ref.stepId !== 'fence'
  )
    throw new CoreJournalRefusal('Sandbox handoff has no exact refusal order.');
  const attempt = requireSchedulerExecutionAttempt(db, order.attemptId);
  const anchor = getWorkerBackendSession({ sqlite: native }, attempt.attemptId);
  if (
    !anchor ||
    anchor.backendKind !== 'openshell' ||
    order.bindingRef !== anchor.sandboxBindingRef ||
    order.targetId !== anchor.runtimeTargetId ||
    order.physicalEpoch !== anchor.originPhysicalEpoch ||
    workspace.workspaceId !== input.workspaceFence.workspaceId ||
    workspace.workspaceId !== attempt.workspaceId ||
    anchor.workspaceId !== attempt.workspaceId ||
    anchor.threadId !== attempt.threadId ||
    anchor.turnId !== attempt.turnId ||
    anchor.launchId !== attempt.launchId ||
    anchor.packageSnapshotId !== attempt.inputRef ||
    anchor.sandboxBindingRef !== attempt.bindingRef ||
    workspace.dataRoot !== db.dataRoot
  )
    throw new CoreJournalRefusal('Sandbox handoff attempt lineage changed.');
  const execution = {
    owner: { kind: 'workspace' as const, workspaceId: workspace.workspaceId },
    executionId: input.workspaceFence.executionId,
  };
  const root = readExecutionJournalRoot(workspace, execution);
  const terminal = readExecutionJournalInvocation(workspace, {
    execution,
    stepId: input.workspaceFence.stepId,
  });
  if (
    root.definitionVersion !== WORKSPACE_WORKER_TURN_EXECUTION_DEFINITION ||
    root.workId !== attempt.turnId ||
    terminal.control.kind !== 'terminal-publication' ||
    terminal.state !== 'cancelled' ||
    terminal.control.attemptId !== attempt.attemptId ||
    !isDeepStrictEqual(terminal.control.outputRefs, [executionId])
  )
    throw new CoreJournalRefusal('Sandbox handoff lacks its original Workspace terminal fence.');
  if (
    attempt.phase === 'closed' &&
    attempt.terminalCause === 'sandbox-release-refusal' &&
    attempt.fenceRef === executionId &&
    anchor.state === 'cleaned'
  )
    return { state: 'replayed' } as const;
  const refusal = readSandboxReleaseRefusalFence(
    db,
    order.bindingRef,
    order.targetId,
    order.physicalEpoch,
    attempt.attemptId
  );
  const target = getNanoHostRuntimeTarget({ sqlite: native }, anchor.runtimeTargetId);
  const resident = native
    .prepare(`SELECT 1 FROM sandbox_runtime_records AS s
      WHERE sandbox_runtime_id=? AND sandbox_binding_ref=? AND runtime_target_id=?
        AND origin_physical_epoch=? AND drain_state='draining' AND NOT EXISTS (
          SELECT 1 FROM harness_instance_records h WHERE h.sandbox_runtime_id=s.sandbox_runtime_id
            AND (h.drain_state <> 'draining' OR h.lifecycle_state <> 'failed')
        )`)
    .get(order.runtimeId, order.bindingRef, order.targetId, order.physicalEpoch);
  if (
    !refusal ||
    !isDeepStrictEqual(refusal.ref, input.ref) ||
    !resident ||
    !target?.ready ||
    !target.freshEmpty ||
    !target.predecessorFenced ||
    target.deploymentId !== anchor.deploymentId ||
    !target.physicalEpoch ||
    !isEntityId('hepoch', target.physicalEpoch)
  )
    throw new CoreJournalRefusal('Sandbox handoff has no exact retirement authority.');
  if (target.physicalEpoch === anchor.originPhysicalEpoch) {
    const creator = readNanoHostCreatorForSession({ sqlite: native }, anchor);
    if (!creator) throw new CoreJournalRefusal('Sandbox handoff has no original Sandbox creator.');
    const request = createNanoHostEffectRequest(creator, creator.attemptId, 'sandbox.delete', {
      attemptId: creator.attemptId,
      sandboxId: nanoHostIncarnationIdFromBackendSessionId(creator.backendSessionId),
    });
    const original = readExecutionJournalInvocation(db, {
      execution: { owner: { kind: 'server' }, executionId: `idle-cleanup:${request.requestId}` },
      stepId: `effect:${request.requestId}`,
    });
    if (
      original.state !== 'completed' ||
      original.carriage.operation !== 'sandbox.delete' ||
      original.carriage.bindingRef !== order.bindingRef ||
      original.control.attemptId !== attempt.attemptId ||
      !isDeepStrictEqual(original.control.physicalFenceRefs, [anchor.originPhysicalEpoch]) ||
      !readConsumedIdleDelete(db, anchor, creator)
    )
      throw new CoreJournalRefusal('Sandbox handoff is missing the original Delete proof.');
  }
  const entry = requireSchedulerAdmissionEntry(db, attempt.queueEntryId, {
    workspaceId: attempt.workspaceId,
  });
  if (
    root.phase !== 'open' ||
    !workspace.db.get(sql`SELECT 1 FROM control_turns
      WHERE id=${attempt.turnId} AND thread_id=${attempt.threadId} AND json_extract(record_json,'$.runOccurrenceId')=${attempt.attemptId} AND status='Running'`) ||
    entry.status !== 'admitted' ||
    entry.threadId !== attempt.threadId ||
    entry.turnId !== attempt.turnId
  )
    throw new CoreJournalRefusal(
      'Sandbox handoff lacks its original Workspace fence and admission.'
    );
  return { state: 'ready', attempt, anchor } as const;
}

/** The only writer of the linked backend's terminal edge also clears the exact attachment. */
export function detachSandboxReleaseRefusalInDb(
  db: CoreDb,
  native: CoreDb['sqlite'],
  workspace: WorkspaceDb,
  input: ReleaseRefusalHandoff,
  expected: z.output<typeof SandboxReleaseRefusalAttachmentSchema> | null
): void {
  assertControlProductWriter(native);
  const proof = requireReleaseRefusalHandoff(db, native, workspace, input);
  if (proof.state === 'replayed' || proof.anchor.state === 'cleaned') return;
  const { anchor } = proof;
  const owner = { sqlite: native };
  const storage = getWorkerStorageBindingForSandbox(owner, anchor);
  const snapshot = findNamedAgentEnvironmentPackageSnapshot(
    workspace,
    anchor.workspaceId,
    anchor.launchId,
    anchor.packageSnapshotId
  )?.snapshot;
  const { launch } = readOriginalTurnRun(
    workspace.sqlite,
    anchor.workspaceId,
    anchor.threadId,
    anchor.turnId,
    anchor.attemptId
  );
  const workSlotRef = (
    snapshot?.extensions.openkit as { workerStorage?: { workSlotRef?: string } } | undefined
  )?.workerStorage?.workSlotRef;
  if (
    !expected ||
    !storage ||
    storage.state !== 'attached' ||
    storage.storageRef !== expected.storageRef ||
    launch.launchId !== anchor.launchId ||
    launch.packageSnapshotId !== anchor.packageSnapshotId ||
    launch.retainedStorage.storageRef !== expected.storageRef ||
    launch.retainedStorage.workSlotRef !== expected.workSlotRef ||
    storage.workspaceId !== anchor.workspaceId ||
    storage.runtimeTargetId !== anchor.runtimeTargetId ||
    storage.deploymentId !== anchor.deploymentId ||
    storage.reservationLaunchId !== anchor.launchId ||
    storage.currentThreadId !== anchor.threadId ||
    snapshot?.scope.turnId !== anchor.turnId ||
    snapshot.scope.threadId !== anchor.threadId ||
    !workSlotRef ||
    storage.currentWorkSlotRef !== workSlotRef ||
    workSlotRef !== expected.workSlotRef ||
    storage.attachmentGeneration !== expected.attachmentGeneration ||
    storage.revision !== expected.revision ||
    !storage.contributors.some(
      (contributor) =>
        contributor.threadId === anchor.threadId &&
        contributor.workSlotRef === workSlotRef &&
        contributor.attachmentGeneration === expected.attachmentGeneration
    )
  )
    throw new CoreJournalRefusal('Sandbox handoff has no exact attached writer.');
  releaseWorkerStorageAttachment(owner, {
    cleanupProved: true,
    storageRef: expected.storageRef,
    sandboxBindingRef: anchor.sandboxBindingRef,
    attachmentGeneration: expected.attachmentGeneration,
    expectedRevision: expected.revision,
  });
  let { state } = anchor;
  const transition = (toState: typeof state) =>
    transitionWorkerBackendSessionState(owner, {
      attemptId: anchor.attemptId,
      fromState: state,
      toState,
    }).state;
  if (state !== 'cleanup-pending' && state !== 'physical-cleaned')
    state = transition('cleanup-pending');
  if (state === 'cleanup-pending') state = transition('physical-cleaned');
  if (anchor.workspaceHandoffState === 'pending')
    markWorkerBackendWorkspaceHandoffComplete(owner, { attemptId: anchor.attemptId });
  transition('cleaned');
}

/** Replays the Native terminal edge by the original attempt, with both owner proofs pinned. */
export function handoffSandboxReleaseRefusalInDb(
  db: CoreDb,
  native: CoreDb['sqlite'],
  workspace: WorkspaceDb,
  input: ReleaseRefusalHandoff
): void {
  assertControlProductWriter(db.sqlite);
  const proof = requireReleaseRefusalHandoff(db, native, workspace, input);
  if (proof.state === 'replayed') return;
  if (proof.anchor.state !== 'cleaned')
    throw new CoreJournalRefusal('Exact Native refusal detach proof is unavailable.');
  const { attempt } = proof;
  closeSchedulerExecutionAttemptWithFence(db, {
    correlation: schedulerExecutionCorrelation(attempt),
    fenceRef: input.ref.execution.executionId,
    proof: {
      terminalHandoff: true,
      output: true,
      evidence: true,
      outsideWorkspaceCollection: true,
      integrationDrain: true,
      routesRevoked: true,
    },
  });
  if (!transitionClaimedSchedulerAdmission(db, attempt.queueEntryId, 'requeue'))
    throw new CoreJournalRefusal('Sandbox handoff lost its Core admission ownership.');
}

type UndeliveredSuccessor = z.output<typeof UndeliveredRefusalSuccessorSchema>;

function requireUndeliveredRefusalSuccessor(
  db: CoreDb,
  native: CoreDb['sqlite'],
  workspace: WorkspaceDb,
  { attemptId, workspaceId }: UndeliveredSuccessor
) {
  const held = (label: string) =>
    new CoreJournalRefusal(`Undelivered successor proof is unresolved (${label}).`);
  const attempt = requireSchedulerExecutionAttempt(db, attemptId);
  const admission = requireSchedulerExecutionAttemptAdmissionContext(db, attemptId);
  const predecessor = readReleasedSandboxRefusalPredecessor(db, attempt, attemptId);
  const order = predecessor?.fenceRef && readSandboxReleaseRefusalOrder(db, predecessor.fenceRef);
  const prior = predecessor && getWorkerBackendSession({ sqlite: native }, predecessor.attemptId);
  const session = getWorkerBackendSession({ sqlite: native }, attemptId);
  if (
    attempt.backendId !== 'nanohost' ||
    !attempt.operationId ||
    !attempt.inputRef ||
    !attempt.launchId ||
    attempt.disposition !== 'unknown' ||
    attempt.deadline !== null ||
    (attempt.phase === 'open'
      ? attempt.terminalCause !== null
      : attempt.terminalCause !== 'restart-native-recovery') ||
    db.sqlite.prepare('SELECT 1 FROM control_executions WHERE id=?').get(attemptId) ||
    !predecessor ||
    !order ||
    order.attemptId !== predecessor.attemptId ||
    !prior ||
    prior.state !== 'cleaned' ||
    !prior.physicalCleanedAt ||
    order.bindingRef !== prior.sandboxBindingRef ||
    order.targetId !== prior.runtimeTargetId ||
    order.physicalEpoch !== prior.originPhysicalEpoch ||
    predecessor.bindingRef !== prior.sandboxBindingRef ||
    predecessor.inputRef !== prior.packageSnapshotId ||
    predecessor.launchId !== attempt.launchId ||
    prior.workspaceId !== attempt.workspaceId ||
    prior.threadId !== attempt.threadId ||
    prior.turnId !== attempt.turnId ||
    prior.launchId !== attempt.launchId ||
    !session ||
    session.backendKind !== 'openshell' ||
    session.workspaceId !== attempt.workspaceId ||
    session.threadId !== attempt.threadId ||
    session.turnId !== attempt.turnId ||
    session.launchId !== attempt.launchId ||
    session.packageSnapshotId !== attempt.inputRef ||
    session.sandboxBindingRef !== attempt.bindingRef ||
    session.sandboxBindingRef === prior.sandboxBindingRef ||
    session.runtimeTargetId !== prior.runtimeTargetId ||
    session.deploymentId !== prior.deploymentId ||
    !['materializing', 'cleanup-pending', 'cleanup-failed', 'cleaned'].includes(session.state) ||
    (attempt.phase === 'open' && session.state !== 'materializing') ||
    (session.state === 'cleaned'
      ? session.workspaceHandoffState !== 'complete' || !session.physicalCleanedAt
      : session.workspaceHandoffState !== 'pending' || session.physicalCleanedAt !== null) ||
    workspace.dataRoot !== db.dataRoot ||
    workspace.workspaceId !== workspaceId ||
    attempt.workspaceId !== workspaceId ||
    admission.status !== 'admitted'
  )
    throw held('lineage');

  const lifecycle = {
    owner: { kind: 'server' as const },
    executionId: `scheduler-lifecycle:${attemptId}`,
  };
  const root = readExecutionJournalRoot(db, lifecycle);
  const claim = readExecutionJournalInvocation(db, { execution: lifecycle, stepId: 'claim' });
  const latestPost = db.sqlite
    .prepare(`SELECT step_id AS id FROM control_execution_steps
    WHERE execution_id=? AND json_extract(control_json,'$.kind')='deliver-start'
    ORDER BY ordinal DESC LIMIT 1`)
    .get(lifecycle.executionId) as { id: string } | undefined;
  const post =
    latestPost &&
    readExecutionJournalInvocation(db, { execution: lifecycle, stepId: latestPost.id });
  const creates = workspace.sqlite
    .prepare(`SELECT e.id AS executionId, s.step_id AS stepId
    FROM control_executions e JOIN control_execution_steps s ON e.id=s.execution_id
    WHERE e.work_id=? AND e.definition_version=?
      AND json_extract(s.control_json,'$.attemptId')=?
      AND json_extract(s.invocation_json,'$.carriage.operation')='sandbox.create'
      AND json_extract(s.invocation_json,'$.carriage.requestId')=? LIMIT 2`)
    .all(
      attempt.turnId,
      WORKSPACE_WORKER_TURN_EXECUTION_DEFINITION,
      attemptId,
      attempt.operationId
    ) as { executionId: string; stepId: string }[];
  const create =
    creates.length === 1 &&
    readExecutionJournalInvocation(workspace, {
      execution: {
        owner: { kind: 'workspace', workspaceId },
        executionId: creates[0]!.executionId,
      },
      stepId: creates[0]!.stepId,
    });
  if (
    root.definitionVersion !== CORE_SCHEDULER_LIFECYCLE_DEFINITION ||
    root.workId !== attempt.turnId ||
    root.fingerprint !== admission.inputHash ||
    (attempt.phase !== 'closed' && root.phase !== 'open') ||
    claim.state !== 'completed' ||
    claim.control.attemptId !== attemptId ||
    !claim.carriage.schedulerPreparation ||
    !post ||
    post.state !== 'completed' ||
    post.control.attemptId !== attemptId ||
    post.control.operationId !== attempt.operationId ||
    post.control.fingerprint !== admission.inputHash ||
    !isDeepStrictEqual(post.control.actor, admission.triggerActor) ||
    !create ||
    create.state !== 'intent' ||
    create.control.operationId !== attempt.operationId ||
    create.carriage.bindingRef !== attempt.bindingRef ||
    native
      .prepare(`SELECT 1 FROM worker_backend_sessions WHERE attempt_id=?
      AND (worker_route_binding_json IS NOT NULL OR worker_recovery_json IS NOT NULL)`)
      .get(attemptId) ||
    native
      .prepare(`SELECT 1 FROM worker_control_records WHERE package_snapshot_id=? UNION ALL
      SELECT 1 FROM worker_control_sequence_fingerprints WHERE package_snapshot_id=?`)
      .get(attempt.inputRef, attempt.inputRef) ||
    drizzle(native).get(sql`SELECT 1 FROM harness_residency
      WHERE occupied_attempt_id=${attemptId} OR occupied_turn_id=${attempt.turnId} OR launch_id=${attempt.launchId}`) ||
    native
      .prepare(
        "SELECT 1 FROM sandbox_runtime_records WHERE sandbox_binding_ref=? AND lifecycle_state NOT IN ('allocating', 'stopped')"
      )
      .get(attempt.bindingRef) ||
    workspace.sqlite
      .prepare(`SELECT 1 FROM workspace_materialization_records WHERE workspace_id=? AND package_snapshot_id=?
      UNION ALL SELECT 1 FROM backend_workspace_handles WHERE workspace_id=? AND package_snapshot_id=?`)
      .get(workspaceId, attempt.inputRef, workspaceId, attempt.inputRef)
  )
    throw held('operation');

  const run = readTurnSandboxRun(workspace.sqlite, attempt);
  const snapshot = findNamedAgentEnvironmentPackageSnapshot(
    workspace,
    workspaceId,
    attempt.launchId,
    attempt.inputRef
  )?.snapshot;
  const workSlotRef = (
    snapshot?.extensions.openkit as { workerStorage?: { workSlotRef?: string } } | undefined
  )?.workerStorage?.workSlotRef;
  const retained = run?.launch.retainedStorage;
  const storage = retained && getWorkerStorageBinding({ sqlite: native }, retained);
  const reservedGeneration =
    retained?.attachmentGeneration === undefined ? null : retained.attachmentGeneration + 1;
  if (
    !snapshot ||
    snapshot.scope.turnId !== attempt.turnId ||
    snapshot.scope.threadId !== attempt.threadId ||
    snapshot.agent.agentId !== admission.requestedAgentId ||
    !isDeepStrictEqual(snapshot.scope.triggerActor, admission.triggerActor) ||
    run?.reservation.attemptId !== predecessor.attemptId ||
    run.launch.launchId !== attempt.launchId ||
    run.launch.packageSnapshotId !== prior.packageSnapshotId ||
    !retained ||
    reservedGeneration === null ||
    !workSlotRef ||
    retained.workSlotRef !== workSlotRef ||
    !storage ||
    storage.workspaceId !== workspaceId ||
    storage.deploymentId !== session.deploymentId ||
    storage.runtimeTargetId !== session.runtimeTargetId ||
    !storage.contributors.some(
      (item) =>
        item.threadId === attempt.threadId &&
        item.workSlotRef === workSlotRef &&
        item.attachmentGeneration === reservedGeneration
    )
  )
    throw held('contributor');
  // A cleaned anchor can only come from the coupled detach. A later reservation
  // changes the current writer, while the contributor still identifies our original one.
  if (
    session.state !== 'cleaned' &&
    (storage.attachmentGeneration !== reservedGeneration ||
      storage.state !== 'attached' ||
      storage.reservationLaunchId !== attempt.launchId ||
      storage.currentThreadId !== attempt.threadId ||
      storage.currentWorkSlotRef !== workSlotRef ||
      (storage.currentSandboxBindingRef !== null &&
        storage.currentSandboxBindingRef !== attempt.bindingRef))
  )
    throw held('reservation');

  const turn = workspace.db.get<{
    status: string;
    reason: string | null;
    errorCode: string | null;
    completedAt: string | null;
  }>(
    sql`SELECT status, json_extract(record_json,'$.terminalReason') AS reason, json_extract(record_json,'$.error.code') AS errorCode,
    json_extract(record_json,'$.completedAt') AS completedAt FROM control_turns
    WHERE id=${attempt.turnId} AND thread_id=${attempt.threadId} AND json_extract(record_json,'$.runOccurrenceId')=${predecessor.attemptId}`
  );
  const interrupted =
    turn?.status === 'Cancelled' &&
    turn.reason === 'interrupted' &&
    turn.errorCode === 'worker_governance_restart_recovery' &&
    !!turn.completedAt;
  if ((!interrupted && turn?.status !== 'Running') || (interrupted && session.state !== 'cleaned'))
    throw held('turn');
  return { attempt, session, storage, reservedGeneration, interrupted };
}

/** Preserves Core authority until its own interruption is backed by the coupled Native release. */
export function decideUndeliveredRefusalSuccessorInDb(
  db: CoreDb,
  native: CoreDb['sqlite'],
  workspace: WorkspaceDb,
  input: UndeliveredSuccessor
): void {
  assertControlProductWriter(db.sqlite);
  const { attempt, session, interrupted } = requireUndeliveredRefusalSuccessor(
    db,
    native,
    workspace,
    input
  );
  if (input.stage === 'close') {
    if (attempt.phase === 'open')
      markSchedulerExecutionAttemptClosing(db, {
        attemptId: attempt.attemptId,
        cause: 'restart-native-recovery',
        requireUnsubmitted: true,
      });
    return;
  }
  if (input.stage !== 'release' || !interrupted || !session.physicalCleanedAt)
    throw new CoreJournalRefusal('Undelivered successor has no exact terminal release.');
  markSchedulerExecutionAttemptClosing(db, {
    attemptId: attempt.attemptId,
    cause: 'restart-native-recovery',
    outcomeRef: `turn:${attempt.turnId}:interrupted`,
  });
  closeSchedulerExecutionAttemptWithFence(db, {
    correlation: schedulerExecutionCorrelation(attempt),
    fenceRef: `worker-backend:${attempt.attemptId}:${session.physicalCleanedAt}`,
    proof: {
      terminalHandoff: true,
      output: true,
      evidence: true,
      outsideWorkspaceCollection: true,
      integrationDrain: true,
      routesRevoked: true,
    },
  });
}

/** Native keeps the original reservation until later teardown proves the old writer absent. */
export function applyUndeliveredRefusalSuccessorInDb(
  db: CoreDb,
  native: CoreDb['sqlite'],
  workspace: WorkspaceDb,
  input: UndeliveredSuccessor
): void {
  assertControlProductWriter(native);
  const { attempt, session, storage, reservedGeneration } = requireUndeliveredRefusalSuccessor(
    db,
    native,
    workspace,
    input
  );
  if (attempt.phase !== 'closing')
    throw new CoreJournalRefusal('Undelivered successor is missing its Core close.');
  const owner = { sqlite: native };
  const transition = (fromState: typeof session.state, toState: typeof session.state) =>
    transitionWorkerBackendSessionState(owner, {
      attemptId: session.attemptId,
      fromState,
      toState,
    });
  if (input.stage === 'hold') {
    if (session.state === 'materializing') transition('materializing', 'cleanup-pending');
    return;
  }
  if (session.state === 'cleaned' && input.stage === 'teardown') return;
  const target = getNanoHostRuntimeTarget(owner, session.runtimeTargetId);
  if (
    !target?.ready ||
    !target.freshEmpty ||
    !target.predecessorFenced ||
    target.deploymentId !== session.deploymentId ||
    !target.physicalEpoch ||
    !isEntityId('hepoch', target.physicalEpoch) ||
    target.physicalEpoch === session.originPhysicalEpoch
  )
    throw new ControlProductPreconditionError();
  if (input.stage === 'origin-ended' && session.state === 'cleanup-pending') {
    transition('cleanup-pending', 'cleanup-failed');
    return;
  }
  if (input.stage !== 'teardown' || !['cleanup-failed', 'cleanup-pending'].includes(session.state))
    throw new CoreJournalRefusal('Undelivered successor is missing its cleanup hold.');
  // A11: atomically settle Sandbox(Allocating -> Stopped) and Volume(Attached -> Ready) using exact sandboxBindingRef.
  completeSandboxStopAtomicInTransaction(owner.sqlite, {
    sandboxBindingRef: session.sandboxBindingRef ?? storage.currentSandboxBindingRef ?? '',
    originPhysicalEpoch: session.originPhysicalEpoch,
    workspaceCleanupReadbackVerified: true,
    proofKind: 'host_fence_or_watermark',
    storageSettlement: {
      storageRef: storage.storageRef,
      expectedRevision: storage.revision,
      attachmentGeneration: reservedGeneration,
      outcome: 'available',
    },
    timestamp: new Date().toISOString(),
  });
  if (session.state === 'cleanup-failed') transition('cleanup-failed', 'cleanup-pending');
  transition('cleanup-pending', 'physical-cleaned');
  markWorkerBackendWorkspaceHandoffComplete(owner, { attemptId: session.attemptId });
  transition('physical-cleaned', 'cleaned');
}

/** Ordinary finish callbacks cannot supply the cleaned edge used by the Core handoff. */
export function refuseOrdinaryLinkedBackendFinish(db: CoreDb, attemptId: string): void {
  const attempt = requireSchedulerExecutionAttempt(db, attemptId);
  if (
    attempt.terminalCause === 'sandbox-release-refusal' ||
    (attempt.terminalCause === 'restart-native-recovery' &&
      attempt.deadline === null &&
      readReleasedSandboxRefusalPredecessor(db, attempt, attemptId))
  )
    throw new BackendSessionRefusal('Sandbox release refusal owns the linked backend finish.');
}

/** Decides one original Core journal tuple against current rows inside its savepoint and FULL commit. */
function readCoreIdleDeleteOccurrence(db: CoreDb, requestId: string) {
  const execution = {
    owner: { kind: 'server' as const },
    executionId: `idle-cleanup:${requestId}`,
  };
  if (!db.sqlite.prepare('SELECT 1 FROM control_executions WHERE id=?').get(execution.executionId))
    return null;
  const root = readExecutionJournalRoot(db, execution);
  const original = readExecutionJournalInvocation(db, { execution, stepId: `effect:${requestId}` });
  if (
    root.definitionVersion !== CORE_IDLE_CLEANUP_EXECUTION_DEFINITION ||
    root.workId !== requestId ||
    original.control.kind !== 'release' ||
    original.carriage.operation !== 'sandbox.delete' ||
    original.carriage.requestId !== requestId ||
    !original.control.attemptId
  )
    throw new CoreJournalRefusal('The Core idle Delete occurrence conflicts.');
  const attempt = requireSchedulerExecutionAttempt(db, original.control.attemptId);
  return { original, workspaceId: attempt.workspaceId };
}

/** Selects the Workspace gate for this immutable original in the admitted Core worker. */
export function readCoreIdleDeleteScope(db: CoreDb, requestId: string): string | null {
  assertControlProductWriter(db.sqlite);
  return readCoreIdleDeleteOccurrence(db, requestId)?.workspaceId ?? null;
}

/** Consumes a normalized result received on the protected port with its held Native peer. */
export function applyCoreIdleDeleteResult(
  db: CoreDb,
  input: ControlCoreIdleDeleteResult,
  native: CoreDb['sqlite']
): 'consumed' {
  assertControlProductWriter(db.sqlite);
  if (!native.readonly || !native.inTransaction) throw new ControlProductPreconditionError();
  const { receipt } = input;
  const { requestId, ...outcome } = receipt.result;
  const { observer } = receipt;
  const occurrence = readCoreIdleDeleteOccurrence(db, requestId);
  if (
    !occurrence ||
    occurrence.workspaceId !== input.workspaceId ||
    !isIdleDeleteReceiptFor(occurrence.original, receipt)
  )
    throw new CoreJournalRefusal('Core idle Delete result does not match its admitted occurrence.');
  const target = getNanoHostRuntimeTarget({ sqlite: native }, observer.targetId);
  if (
    !target?.ready ||
    !target.predecessorFenced ||
    !target.freshEmpty ||
    target.identityId !== observer.identityId ||
    target.deploymentId !== observer.deploymentId ||
    target.physicalEpoch !== observer.physicalEpoch ||
    target.connectionGeneration !== observer.connectionGeneration ||
    target.receiptStoreId !== input.receiptStoreId
  )
    throw new CoreJournalRefusal('Core idle Delete delivering connection is unavailable.');
  const previous = readCoreIdleDeleteReceipt(db, occurrence.original);
  if (previous) {
    requireNanoHostJournalResultReplay(previous, receipt);
    return 'consumed';
  }
  if (input.resultOnly)
    throw new CoreJournalRefusal('Core idle Delete has no retained authenticated receipt.');
  const intent = readRetainedExecutionJournalIntent(db, occurrence.original.ref);
  const settledAt = new Date().toISOString();
  const stepTransition: DesiredStepTransition = {
    obligationId: intent.carriage.requestId,
    obligationKind: 'idle-delete',
    outcome:
      'failureCode' in outcome
        ? { state: 'failed', owner: 'host', reason: outcome.failureCode, settledAt }
        : { state: 'succeeded', settledAt },
  };
  ((_decision: DesiredStepTransition) => {
    settleCoreIdleDeleteReceipt(
      db,
      { ...intent, control: { ...intent.control, outputRefs: [] } },
      'failureCode' in outcome ? 'failed' : 'completed',
      commandInputHash(outcome),
      executionJournalProcessWitness(),
      receipt
    );
  })(stepTransition);
  return 'consumed';
}

/** Replays positive receipts and permits failure replay only on a later generation. */
function requireNanoHostJournalResultReplay(
  original: { result: object; observer: NanoHostRetirementProof['observer'] },
  received: { result: object; observer: NanoHostRetirementProof['observer'] }
): void {
  const { connectionGeneration, ...target } = original.observer;
  const { connectionGeneration: current, ...observed } = received.observer;
  if (
    !isDeepStrictEqual(target, observed) ||
    !isDeepStrictEqual(original.result, received.result) ||
    current < connectionGeneration ||
    ('failureCode' in original.result && current === connectionGeneration)
  )
    throw new CoreJournalRefusal('NanoHost effect receipt replay conflicts.');
}

/** Single Core obligation hook factory used by every internal Core journal desired-object write (B-P1). */
function buildCoreHostObligationHooks(db: CoreDb, nanoHost?: NanoHostCoreReads) {
  return createCoreHostObligationHooks(db, {
    settleIdleDelete: settleCoreIdleDeleteReceipt,
    settleImageResult: (coreDb, imageResultInput, decision?: DesiredStepTransition) =>
      applyCoreImageResultInDb(
        coreDb,
        imageResultInput,
        nanoHost,
        {
          skipNanoHostPeerCheck: true,
        },
        decision
      ),
    writeInspectionStep: writeRetirementInspectionStep,
    settleInspectionResult: settleRetirementInspectionResult,
    writeAllocationStep: writeExecutionJournalIntent,
    readWorkspaceLifecycle,
    readAuthoritativeTargetEpoch: (targetId: string) => {
      if (nanoHost) {
        const res = nanoHost.readTarget(targetId);
        if (res.state === 'ready') {
          return res.value && res.value.ready && res.value.physicalEpoch
            ? res.value.physicalEpoch
            : null;
        }
        return null;
      }
      const nativePath = serverStoragePath(db.dataRoot, 'nanohost');
      const stat = lstatSync(nativePath, { bigint: true, throwIfNoEntry: false });
      if (!stat?.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n) {
        return undefined;
      }
      const ro = new Database(nativePath, { readonly: true, fileMustExist: true });
      try {
        const target = getNanoHostRuntimeTarget({ sqlite: ro }, targetId);
        return target && target.ready && target.physicalEpoch ? target.physicalEpoch : null;
      } finally {
        ro.close();
      }
    },
  });
}

/** Decides one original Core journal tuple against current rows inside its savepoint and FULL commit. */
export function applyControlCoreJournal(
  db: CoreDb,
  input: ControlCoreJournalInput | ControlCoreImageResult,
  publication?: NativeRuntimePolicyPublication,
  nanoHost?: NanoHostCoreReads,
  idleCleanupNative?: CoreDb['sqlite'],
  hooks?: CoreJournalWorkerHooks
): string | null {
  assertControlProductWriter(db.sqlite);
  if (input.kind === 'read-original-allocation') {
    if (!idleCleanupNative) throw new CoreJournalRefusal('Allocation peer read is unavailable.');
    return JSON.stringify(readCommittedAllocationByCreateKey(idleCleanupNative, input.key));
  }
  if (input.kind === 'read-original-stop-workspace')
    throw new CoreJournalRefusal('Original Stop Workspace selection requires its worker entry.');
  if (input.kind === 'read-original-create-workspace')
    throw new CoreJournalRefusal('Original Create Workspace selection requires its worker entry.');
  if (input.kind === 'image-result') return applyControlCoreImageResult(db, input, nanoHost);
  if (input.kind === 'sandbox-release-refusal')
    throw new CoreJournalRefusal('Core Sandbox release refusal owner cannot create a fence.');
  if (
    input.kind === 'sandbox-release-refusal-handoff' ||
    input.kind === 'undelivered-refusal-successor'
  )
    throw new CoreJournalRefusal('Exact Native peer proof is unavailable.');
  if (
    input.kind === 'containment-inspect' ||
    input.kind === 'containment-intent' ||
    input.kind === 'containment-check' ||
    input.kind === 'containment-settle' ||
    input.kind === 'containment-cancel' ||
    input.kind === 'containment-outcome' ||
    input.kind === 'containment-review' ||
    input.kind === 'containment-stop' ||
    input.kind === 'containment-stop-outcome'
  ) {
    return applyContainmentJournal(db, input, publication, nanoHost);
  }
  if (input.kind === 'host-desired-objects') {
    return JSON.stringify(
      applyNanoHostDesiredObjectsMutation(
        db.sqlite,
        input.mutation,
        buildCoreHostObligationHooks(db, nanoHost)
      )
    );
  }
  if (input.kind === 'image-abandon') {
    const alreadyObservable =
      !input.accepted && isImageDesiredObjectAlreadyObservable(db, input.ref);
    const abandonAccepted = input.accepted || alreadyObservable;
    const settledAt = new Date().toISOString();
    const abandonDecision: DesiredStepTransition = {
      obligationId: input.ref.stepId,
      obligationKind: 'image-acquire',
      outcome: abandonAccepted
        ? { state: 'unknown', reason: 'Image acquisition outcome is unknown.', settledAt }
        : { state: 'cancelled', reason: 'Image acquisition was not delivered.', settledAt },
    };
    ((decision: DesiredStepTransition) => {
      abandonCoreImageJournal(db, input.ref, abandonAccepted, decision);
    })(abandonDecision);
    if (!input.accepted) {
      withdrawCancelledImageDesiredObject(
        db,
        input.ref,
        buildCoreHostObligationHooks(db, nanoHost)
      );
    }
    return null;
  }
  const intent = decodeExecutionJournalIntent(input.intentJson);
  if (intent.execution.ref.owner.kind !== 'server')
    throw new CoreJournalRefusal('Core journal owner conflicts.');
  if (input.kind === 'idle-settle') {
    if (intent.execution.definitionVersion !== CORE_IDLE_CLEANUP_EXECUTION_DEFINITION)
      throw new CoreJournalRefusal(
        'Core idle cleanup result does not match its admitted invocation.'
      );
    if (
      intent.carriage.operation === 'sandbox.delete' &&
      (input.resultFingerprint !== undefined || input.state === 'completed')
    )
      throw new CoreJournalRefusal('Core idle Delete result requires its authenticated receiver.');
    if (
      input.candidateDigest !== undefined &&
      (intent.carriage.operation !== 'workspace.collect' || input.resultFingerprint === undefined)
    )
      throw new CoreJournalRefusal('Core capture outcome has no original collection result.');
    settleCoreIdleJournal(
      db,
      intent,
      input.state,
      input.resultFingerprint,
      input.processWitness,
      input.candidateDigest
    );
    return null;
  }
  if (input.kind === 'image-intent') {
    requireCoreImageTarget(input.target, nanoHost);
    if (
      intent.execution.definitionVersion !== CORE_IMAGE_ACQUIRE_EXECUTION_DEFINITION ||
      intent.control.kind !== 'resolve-setup' ||
      intent.carriage.operation !== 'image.acquire' ||
      typeof intent.carriage.imageReference !== 'string' ||
      intent.carriage.imageReference.length === 0 ||
      intent.carriage.bindingRef !== imageTargetBinding(input.target) ||
      intent.control.target?.targetId !== input.target.targetId ||
      intent.control.authorityRefs.some((value) => value.startsWith(imageTargetAuthorityPrefix))
    )
      throw new CoreJournalRefusal('Image execution provenance is unavailable.');
    const existingRef = readCoreImageAcquisitionRef(db, intent.carriage.requestId);
    if (existingRef) {
      // B-P3: Idempotent compatible replay inside the Core tx eliminates Main-thread SQLite reads.
      const existingInvocation = readExecutionJournalInvocation(db, existingRef);
      const compatible =
        existingInvocation.control.definitionVersion === CORE_IMAGE_ACQUIRE_EXECUTION_DEFINITION &&
        existingInvocation.control.kind === 'resolve-setup' &&
        existingInvocation.carriage.operation === 'image.acquire' &&
        existingInvocation.carriage.requestId === intent.carriage.requestId &&
        existingInvocation.carriage.imageReference === intent.carriage.imageReference &&
        existingInvocation.carriage.bindingRef === intent.carriage.bindingRef &&
        existingInvocation.control.target?.targetId === input.target.targetId &&
        isDeepStrictEqual(existingInvocation.control.inputRefs, intent.control.inputRefs);
      if (!compatible) {
        throw new CoreJournalRefusal(
          'Image intent already exists; only result reconciliation is permitted.'
        );
      }
      return encodeExecutionJournalValue(existingInvocation);
    }
    const written = writeExecutionJournalIntent(
      db,
      {
        ...intent,
        control: {
          ...intent.control,
          authorityRefs: [...intent.control.authorityRefs, imageTargetAuthority(input.target)],
        },
      },
      input.processWitness
    );
    const originalExecutionRef = {
      executionId: written.ref.execution.executionId,
      stepId: written.ref.stepId,
    };
    applyNanoHostDesiredObjectsMutation(
      db.sqlite,
      {
        kind: 'upsert',
        targetId: input.target.targetId,
        originEpochId: input.target.physicalEpoch,
        object: {
          id: intent.carriage.requestId,
          kind: 'image',
          want: 'run',
          spec: {
            operation: 'acquire',
            imageReference: intent.carriage.imageReference,
          },
        },
        settlementMeta: input.settlementMeta
          ? { ...input.settlementMeta, originalExecutionRef }
          : { originalExecutionRef },
        observedAt: new Date().toISOString(),
      },
      buildCoreHostObligationHooks(db, nanoHost)
    );
    return encodeExecutionJournalValue(written);
  }
  if (input.kind === 'idle-intent')
    return reserveCoreIdleCleanupInDb(db, input, idleCleanupNative, hooks);
  throw new CoreJournalRefusal('Unknown Core journal operation.');
}

type ContainmentInput = Extract<
  ControlCoreJournalInput,
  {
    kind:
      | 'containment-inspect'
      | 'containment-intent'
      | 'containment-check'
      | 'containment-settle'
      | 'containment-cancel'
      | 'containment-outcome'
      | 'containment-review'
      | 'containment-stop'
      | 'containment-stop-outcome';
  }
>;

/** The loaded owner identity, not a packet's document or revision, admits these exact bytes. */
function applyContainmentJournal(
  db: CoreDb,
  input: ContainmentInput,
  publication: NativeRuntimePolicyPublication | undefined,
  nanoHost?: NanoHostCoreReads
): string | null {
  const document = validatePolicyDocument(input.policy);
  const revision = policyDigest(document);
  if (publication?.state !== 'active' || publication.identity?.serverRevision !== revision)
    throw new CoreJournalRefusal('Current containment Policy is unavailable.');
  if (input.kind === 'containment-stop-outcome') {
    const original = readExecutionJournalInvocation(db, input.ref);
    if (
      original.control.kind !== 'release' ||
      !original.control.attemptId ||
      original.control.definitionVersion !== 'containment'
    )
      throw new CoreJournalRefusal('Containment cleanup lost its original intent.');
    const attempt = requireSchedulerExecutionAttempt(db, original.control.attemptId);
    const anchor = requireNanoHostEvidence(
      nanoHost?.readBackendSession({ attemptId: attempt.attemptId })
    );
    if (
      !anchor ||
      attempt.operationId !== original.control.operationId ||
      original.carriage.requestId !== attempt.operationId ||
      !original.control.inputRefs.includes(`package:${attempt.inputRef}`) ||
      original.control.target?.targetId !== anchor.runtimeTargetId ||
      original.control.target?.allocationRef !== anchor.sandboxBindingRef ||
      !original.control.physicalFenceRefs.includes(anchor.originPhysicalEpoch)
    )
      throw new CoreJournalRefusal('Containment cleanup lost its original physical owner.');
    const resident = requireNanoHostEvidence(nanoHost?.readResident(anchor.sandboxBindingRef));
    const proved = !resident && anchor.state === 'cleaned' && anchor.physicalCleanedAt !== null;
    const root = readExecutionJournalRoot(db, original.ref.execution);
    if (original.state !== 'intent') {
      // Late original proof links an inspection; an immutable unknown outcome never becomes a retry.
      if (
        original.state === 'unknown' &&
        proved &&
        !db.sqlite
          .prepare('SELECT 1 FROM control_execution_steps WHERE execution_id=? AND step_id=?')
          .get(input.ref.execution.executionId, 'inspect-stop')
      ) {
        const rawSpan = db.sqlite
          .prepare(
            'SELECT span_json AS span FROM control_execution_steps WHERE execution_id=? AND step_id=?'
          )
          .get(input.ref.execution.executionId, input.ref.stepId) as { span: string };
        const previousSpan = decodeExecutionJournalSpan(JSON.parse(rawSpan.span));
        const span = {
          ...root.span,
          spanId: randomBytes(8).toString('hex'),
          name: 'containment cleanup inspection',
          endTimeUnixNano: null,
          links: [
            {
              traceId: previousSpan.traceId,
              spanId: previousSpan.spanId,
              flags: previousSpan.flags,
              attributes: [],
              droppedAttributesCount: 0,
            },
          ],
        };
        const inspection = writeExecutionJournalIntent(db, {
          execution: { ...root, span: { ...root.span, endTimeUnixNano: null } },
          stepId: 'inspect-stop',
          parentStepId: null,
          control: {
            ...original.control,
            kind: 'inspect-cleanup',
            invocationId: randomUUID(),
            outputRefs: [],
          },
          parent: null,
          carriage: original.carriage,
          inspectedStep: original.ref,
          span,
        });
        settleExecutionJournalStep(db, {
          ref: inspection.ref,
          expectedExecutionRevision: readExecutionJournalRoot(db, original.ref.execution).revision,
          state: 'completed',
          outputRefs: [
            `scheduler-attempt:${attempt.attemptId}`,
            `native-cleanup:${anchor.attemptId}@${anchor.physicalCleanedAt}`,
          ],
          span: {
            ...span,
            endTimeUnixNano: BigInt(Date.now()) * 1_000_000n,
            status: { code: 'OK' },
          },
          nextPhase: 'open',
          terminalCause: null,
          exclusionRefs: root.exclusionRefs,
        });
      }
      return encodeExecutionJournalValue(original);
    }
    const row = db.sqlite
      .prepare(
        'SELECT span_json AS span FROM control_execution_steps WHERE execution_id=? AND step_id=?'
      )
      .get(input.ref.execution.executionId, input.ref.stepId) as { span: string };
    settleExecutionJournalStep(db, {
      ref: original.ref,
      expectedExecutionRevision: root.revision,
      state: proved ? 'completed' : 'unknown',
      outputRefs: [
        `scheduler-attempt:${attempt.attemptId}`,
        ...(proved
          ? [`native-cleanup:${anchor.attemptId}@${anchor.physicalCleanedAt}`]
          : ['gap:physical-stop-unproved']),
      ],
      span: {
        ...decodeExecutionJournalSpan(JSON.parse(row.span)),
        endTimeUnixNano: BigInt(Date.now()) * 1_000_000n,
        status: { code: proved ? 'OK' : 'ERROR' },
      },
      nextPhase: 'open',
      terminalCause: null,
      exclusionRefs: root.exclusionRefs,
    });
    if (!proved)
      recordContainmentGapInDb(
        db,
        'control-unknown',
        attempt.workspaceId,
        original.control.workId,
        original.control.actor.kind === 'system' ? original.control.actor.responsibleUserId : null
      );
    return encodeExecutionJournalValue(readExecutionJournalInvocation(db, input.ref));
  }
  if (input.kind === 'containment-review') {
    const original = readExecutionJournalInvocation(db, { ...input.ref, stepId: 'quarantine' });
    applyContainmentJournal(
      db,
      { kind: 'containment-settle', policy: document, ref: { ...input.ref, stepId: 'quarantine' } },
      publication
    );
    const review = readExecutionJournalInvocation(db, { ...input.ref, stepId: 'review' });
    if (
      review.control.kind !== 'human-wait' ||
      review.control.workId !== original.control.workId ||
      review.control.deadlineUnixNano === null
    )
      throw new CoreJournalRefusal('Containment review provenance is unavailable.');
    const actionGapId = `containment-action-gap-${policyDigest(input.ref.execution)}`;
    const completedStop = db.sqlite
      .prepare(
        "SELECT 1 FROM control_execution_steps WHERE execution_id=? AND step_id IN ('stop','inspect-stop') AND state='completed' LIMIT 1"
      )
      .get(input.ref.execution.executionId);
    if (
      !completedStop &&
      (original.control.deadlineUnixNano === null ||
        original.control.deadlineUnixNano <= BigInt(Date.now()) * 1_000_000n ||
        original.clock.processWitness !== executionJournalProcessWitness()) &&
      !readContainmentEvidenceHandoff(db, actionGapId)
    ) {
      const actor = original.control.actor;
      const auditId = recordContainmentGapInDb(
        db,
        'control-unknown',
        null,
        original.control.workId,
        actor.kind === 'system' ? actor.responsibleUserId : null
      );
      appendContainmentEvidenceHandoff(db, actor, {
        id: actionGapId,
        threadId: null,
        turnId: null,
        launchId: null,
        backendType: null,
        sourceKind: 'security-containment-gap',
        summary:
          'Original action authority elapsed or its clock is unavailable. Inspect original operation outcomes. Quarantine remains; this gap grants no new effect.',
        redactedEvidenceRefs: [
          { kind: 'audit', ref: original.control.workId },
          { kind: 'policy', ref: revision },
          ...(auditId ? [{ kind: 'audit' as const, ref: auditId }] : []),
        ],
        contentDigests: [],
        createdAt: new Date().toISOString(),
      });
    }
    if (
      review.state !== 'intent' ||
      review.control.deadlineUnixNano > BigInt(Date.now()) * 1_000_000n
    )
      return null;
    const evidenceId = `containment-review-${policyDigest(input.ref.execution)}`;
    if (readContainmentEvidenceHandoff(db, evidenceId)) return null;
    const author = original.control.actor;
    const id = recordContainmentGapInDb(
      db,
      'review-overdue',
      null,
      original.control.workId,
      author.kind === 'system' ? author.responsibleUserId : null
    );
    appendContainmentEvidenceHandoff(db, author, {
      id: evidenceId,
      threadId: null,
      turnId: null,
      launchId: null,
      backendType: null,
      sourceKind: 'security-containment-review',
      summary:
        'The review deadline elapsed without recorded human review. Quarantine remains. Missing or saturated notice evidence is a gap.',
      redactedEvidenceRefs: [
        { kind: 'audit', ref: original.control.workId },
        { kind: 'policy', ref: revision },
        ...(id ? [{ kind: 'audit' as const, ref: id }] : []),
      ],
      contentDigests: [],
      createdAt: new Date().toISOString(),
    });
    return id;
  }
  if (input.kind === 'containment-outcome') {
    const original = readExecutionJournalInvocation(db, input.ref);
    if (
      original.control.definitionVersion !== 'containment' ||
      original.control.kind !== 'cancel' ||
      !original.control.attemptId ||
      original.carriage.operation !== 'turn.interrupt'
    )
      throw new CoreJournalRefusal('Containment outcome has no original cancellation.');
    const attempt = requireSchedulerExecutionAttempt(db, original.control.attemptId);
    if (
      attempt.operationId !== original.control.operationId ||
      attempt.bindingRef !== original.carriage.bindingRef ||
      !original.control.inputRefs.includes(`package:${attempt.inputRef}`)
    )
      throw new CoreJournalRefusal('Containment outcome conflicts with its original attempt.');
    // An interrupt ACK is not stop proof. The scheduler and physical owners retain all barriers.
    const root = readExecutionJournalRoot(db, original.ref.execution);
    if (original.state === 'intent') {
      const stored = db.sqlite
        .prepare(
          'SELECT span_json AS span FROM control_execution_steps WHERE execution_id=? AND step_id=?'
        )
        .get(input.ref.execution.executionId, input.ref.stepId) as { span: string };
      settleExecutionJournalStep(db, {
        ref: original.ref,
        expectedExecutionRevision: root.revision,
        state: 'unknown',
        outputRefs: [
          `scheduler-attempt:${attempt.attemptId}`,
          `phase:${attempt.phase}`,
          `disposition:${attempt.disposition}`,
          ...(attempt.outcomeRef ? [attempt.outcomeRef] : []),
          ...(attempt.fenceRef ? [attempt.fenceRef] : []),
        ],
        span: {
          ...decodeExecutionJournalSpan(JSON.parse(stored.span)),
          endTimeUnixNano: BigInt(Date.now()) * 1_000_000n,
          status: {
            code: 'ERROR',
            description: 'Original cancellation requires outcome inspection.',
          },
        },
        nextPhase: 'open',
        terminalCause: null,
        exclusionRefs: root.exclusionRefs,
      });
    }
    return encodeExecutionJournalValue(readExecutionJournalInvocation(db, input.ref));
  }
  if (input.kind === 'containment-settle') {
    const original = readExecutionJournalInvocation(db, input.ref);
    const control = original.control;
    const references = control.inputRefs.filter((ref) => ref.startsWith('lineage:'));
    if (
      control.definitionVersion !== 'containment' ||
      control.kind !== 'fence' ||
      original.carriage.operation !== 'policy.write' ||
      control.actor.kind !== 'system' ||
      control.actor.id !== 'security.containment' ||
      !control.actor.responsibleUserId ||
      references.length !== 1
    )
      throw new Error('Containment requires its original exact invocation.');
    const lineage = readCoreJournalLineage(control.inputRefs);
    const userId = control.actor.responsibleUserId;
    const expected = {
      id: original.ref.execution.executionId,
      kind: 'permission',
      state: 'active',
      effect: 'prohibit',
      grant: { kind: 'ordinary' },
      author: { kind: 'human', id: userId },
      authority: { kind: 'human', userId },
      authoredAt: new Date(Number(original.clock.admittedUnixNano / 1_000_000n)).toISOString(),
      scope: {
        subjects: [
          {
            kind: 'process',
            workspaceId: lineage.workspaceId,
            threadId: lineage.threadId,
            turnId: lineage.turnId,
          },
        ],
        actions: [...new Set([...Object.keys(PRODUCT_OPERATION_ACCESS_RIGHTS), 'tool.use'])].sort(
          compareCodeUnits
        ),
        resources: [
          {
            kind: 'container',
            container: {
              owner: { kind: 'workspace', workspaceId: lineage.workspaceId },
              kind: 'workspace',
              id: lineage.workspaceId,
            },
          },
        ],
      },
      lifetime: { anchor: { owner: { kind: 'server' }, kind: 'quarantine', id: control.workId } },
    };
    const actual = document.statements.find((statement) => statement.id === expected.id);
    if (!actual || policyDigest(actual) !== policyDigest(expected))
      throw new CoreJournalRefusal('The exact committed quarantine receipt is unavailable.');
    if (original.state === 'completed') return encodeExecutionJournalValue(original);
    if (original.state !== 'intent')
      throw new CoreJournalRefusal('An unknown original outcome requires inspection, not replay.');
    const row = db.sqlite
      .prepare(`SELECT r.revision,r.exclusion_refs_json AS exclusions,s.span_json AS span FROM control_executions r
      JOIN control_execution_steps s ON s.execution_id=r.id WHERE r.id=? AND s.step_id=?`)
      .get(input.ref.execution.executionId, input.ref.stepId) as {
      revision: number;
      exclusions: string;
      span: string;
    };
    settleExecutionJournalStep(db, {
      ref: input.ref,
      expectedExecutionRevision: row.revision,
      state: 'completed',
      outputRefs: [`policy:${revision}`, `quarantine:${expected.id}`],
      span: {
        ...decodeExecutionJournalSpan(JSON.parse(row.span)),
        endTimeUnixNano: BigInt(Date.now()) * 1_000_000n,
        status: { code: 'OK' },
      },
      nextPhase: 'open',
      terminalCause: null,
      exclusionRefs: JSON.parse(row.exclusions),
    });
    return encodeExecutionJournalValue(readExecutionJournalInvocation(db, input.ref));
  }
  // Automatic containment stays disabled in v0.2.0. Acknowledge effect requests
  // without admitting them, while retaining inspection and the closeout paths above.
  if (input.kind !== 'containment-inspect') return null;

  const currentTargets = new Set<string>();
  const currentWorkspace = new Map<string, Set<string>>();
  for (const statement of document.statements) {
    if (
      statement.kind !== 'permission' ||
      statement.state !== 'active' ||
      statement.effect !== 'prohibit' ||
      statement.lifetime.anchor.kind !== 'quarantine'
    )
      continue;
    for (const subject of statement.scope.subjects) {
      if (subject.kind !== 'process')
        throw new CoreJournalRefusal('Quarantine scope is uncertain.');
      const key = policyDigest(subject);
      currentTargets.add(key);
      const targets = currentWorkspace.get(subject.workspaceId) ?? new Set<string>();
      targets.add(key);
      currentWorkspace.set(subject.workspaceId, targets);
    }
  }
  const now = new Date();
  const windowStart =
    Math.floor(now.getTime() / (SECURITY_CONTAINMENT_LIMITS.windowSeconds * 1000)) *
    SECURITY_CONTAINMENT_LIMITS.windowSeconds *
    1000;
  const admissions = db.sqlite
    .prepare(`SELECT decision_id AS id,context_summary_json AS context FROM permission_decisions
    WHERE enforcement_point='security.containment@admit' AND result='allow' AND created_at>=? ORDER BY created_at LIMIT ?`)
    .all(new Date(windowStart).toISOString(), SECURITY_CONTAINMENT_LIMITS.cumulativeServer + 1) as {
    id: string;
    context: string;
  }[];
  if (admissions.length > SECURITY_CONTAINMENT_LIMITS.cumulativeServer)
    throw new CoreJournalRefusal('Containment admission census exceeds its static bound.');
  const accepted = admissions.map((row) => {
    const context = JSON.parse(row.context) as {
      executionId: string;
      workspaceId: string;
      process: string;
      sensorAuditEventId: string;
      template: string;
    };
    if (!context.executionId || !context.workspaceId || !context.process)
      throw new CoreJournalRefusal('Containment capacity history is uncertain.');
    const original = readExecutionJournalInvocation(db, {
      execution: { owner: { kind: 'server' }, executionId: context.executionId },
      stepId: 'quarantine',
    });
    if (
      original.control.definitionVersion !== CORE_CONTAINMENT_EXECUTION_DEFINITION ||
      original.control.permittingDecisionRef !== row.id ||
      original.control.workId !== context.sensorAuditEventId ||
      !original.control.inputRefs.includes(`workspace:${context.workspaceId}`) ||
      !original.control.inputRefs.includes(`process:${context.process}`) ||
      !original.control.authorityRefs.includes(context.template)
    )
      throw new CoreJournalRefusal('Containment capacity history is uncertain.');
    return context;
  });
  const windowNano = BigInt(windowStart) * 1_000_000n;
  // Clock rows and conservative root candidates form an independent reverse census.
  // Diagnostic span time can only add a candidate/refusal; it never grants spare capacity.
  const roots = db.sqlite
    .prepare(`SELECT id FROM control_executions WHERE definition_version='containment'
    AND CAST(json_extract(span_json,'$.startTimeUnixNano') AS INTEGER)>=? LIMIT ?`)
    .all(windowNano, SECURITY_CONTAINMENT_LIMITS.cumulativeServer + 1) as { id: string }[];
  const clocks = db.sqlite
    .prepare(`SELECT execution_id AS id FROM control_execution_steps
    WHERE json_extract(control_json,'$.definitionVersion')='containment' AND json_extract(control_json,'$.kind')='fence'
    AND CAST(json_extract(invocation_json,'$.clock.admittedUnixNano') AS INTEGER)>=? LIMIT ?`)
    .all(windowNano, SECURITY_CONTAINMENT_LIMITS.cumulativeServer + 1) as { id: string }[];
  if (
    roots.length > SECURITY_CONTAINMENT_LIMITS.cumulativeServer ||
    clocks.length > SECURITY_CONTAINMENT_LIMITS.cumulativeServer
  )
    throw new CoreJournalRefusal('Containment reverse census exceeds its static bound.');
  const acceptedIds = new Set(accepted.map((entry) => entry.executionId));
  for (const id of new Set([...roots, ...clocks].map((row) => row.id))) {
    const original = readExecutionJournalInvocation(db, {
      execution: { owner: { kind: 'server' }, executionId: id },
      stepId: 'quarantine',
    });
    if (
      original.control.definitionVersion !== CORE_CONTAINMENT_EXECUTION_DEFINITION ||
      !acceptedIds.has(id)
    )
      throw new CoreJournalRefusal('An original containment admission decision is missing.');
  }
  const pending = db.sqlite
    .prepare(`SELECT execution_id AS executionId,control_json AS control FROM control_execution_steps
    WHERE json_extract(control_json,'$.definitionVersion')='containment' AND json_extract(control_json,'$.kind')='fence'
    AND state IN ('intent','unknown') LIMIT ?`)
    .all(SECURITY_CONTAINMENT_LIMITS.pendingServer + 1) as {
    executionId: string;
    control: string;
  }[];
  if (pending.length > SECURITY_CONTAINMENT_LIMITS.pendingServer)
    throw new CoreJournalRefusal('Containment pending census exceeds its static bound.');
  const pendingTargets = new Map<string, string>();
  for (const row of pending) {
    const control = JSON.parse(row.control) as { inputRefs: string[] };
    const workspace = control.inputRefs.find((ref) => ref.startsWith('workspace:'))?.slice(10);
    const process = control.inputRefs.find((ref) => ref.startsWith('process:'))?.slice(8);
    if (!workspace || !process)
      throw new CoreJournalRefusal('Containment pending scope is uncertain.');
    pendingTargets.set(process, workspace);
  }
  const { workspaceId } = input;
  const usage = {
    currentServer: currentTargets.size,
    currentWorkspace: workspaceId ? (currentWorkspace.get(workspaceId)?.size ?? 0) : 0,
    cumulativeServer: new Set(accepted.map((entry) => entry.process)).size,
    cumulativeWorkspace: workspaceId
      ? new Set(
          accepted
            .filter((entry) => entry.workspaceId === workspaceId)
            .map((entry) => entry.process)
        ).size
      : 0,
    pendingServer: pendingTargets.size,
    pendingWorkspace: workspaceId
      ? [...pendingTargets.values()].filter((id) => id === workspaceId).length
      : 0,
    windowStart: new Date(windowStart).toISOString(),
  };
  const workspaces = new Set([
    ...currentWorkspace.keys(),
    ...accepted.map((entry) => entry.workspaceId),
    ...pendingTargets.values(),
  ]);
  if (
    workspaces.size >
    SECURITY_CONTAINMENT_LIMITS.currentServer +
      SECURITY_CONTAINMENT_LIMITS.cumulativeServer +
      SECURITY_CONTAINMENT_LIMITS.pendingServer
  )
    throw new CoreJournalRefusal('Containment review scope exceeds its static bound.');
  return JSON.stringify({
    ...usage,
    workspaces: [...workspaces].sort().map((id) => ({
      workspaceId: id,
      current: currentWorkspace.get(id)?.size ?? 0,
      cumulative: new Set(
        accepted.filter((entry) => entry.workspaceId === id).map((entry) => entry.process)
      ).size,
      pending: [...pendingTargets.values()].filter((ws) => ws === id).length,
    })),
  });
}

type NativeDb = { readonly sqlite: Database.Database };

interface WorkerRetirementCoverRequest {
  readonly retirementRef: ExecutionStepRef;
  readonly proof: NanoHostRetirementProof;
  readonly closedIngressDigest: string;
  readonly expectedRevision: number;
}

/** Reads the append-only participant roster for the physical creator's placement. */
function readRetirementMembers(
  db: NativeDb,
  original: WorkerBackendSessionRecord,
  runs?: ReadonlyMap<string, WorkerBackendSessionRecord>
) {
  const placement = original.originalPlacement;
  if (!placement || (!runs && placement.attachment.kind !== 'attached')) return null;
  const attachment = placement.attachment;
  const rows = drizzle(
    db.sqlite
  ).all(sql`SELECT workspace_id, db_generation, sandbox_id, sandbox_incarnation,
      participant_id, original_launch_ref, original_placement_ref, attempt_id, role, thread_id,
      turn_id, launch_id, work_slot_ref, principal_id, harness_handle_id,
      harness_instance_id, harness_sequence, volume_id, volume_generation, storage_ref,
      attachment_generation, state, schema_version
      FROM participant_launches WHERE sandbox_incarnation=${placement.incarnationId} ORDER BY participant_id`) as {
    workspace_id: string;
    db_generation: number;
    sandbox_id: string;
    sandbox_incarnation: string;
    participant_id: string;
    original_launch_ref: string;
    original_placement_ref: string;
    attempt_id: string;
    role: string;
    thread_id: string;
    turn_id: string;
    launch_id: string;
    work_slot_ref: string;
    principal_id: string;
    storage_ref: string;
    attachment_generation: number;
    volume_id: string;
    volume_generation: number;
    schema_version: number;
    state: 'claimed' | 'closing' | 'disposed';
  }[];
  const creator = rows.find((row) =>
    runs
      ? row.launch_id === original.launchId && row.thread_id === original.threadId
      : row.attempt_id === original.attemptId
  );
  if (
    !creator ||
    creator.launch_id !== original.launchId ||
    creator.thread_id !== original.threadId ||
    (!runs && creator.turn_id !== original.turnId) ||
    rows.some(
      (row) =>
        row.workspace_id !== original.workspaceId ||
        row.db_generation !== placement.dbGeneration ||
        row.sandbox_id !== placement.sandboxId ||
        row.original_placement_ref !== `worker_backend_sessions:${original.attemptId}` ||
        (runs &&
          (runs.get(row.attempt_id)?.launchId !== row.launch_id ||
            runs.get(row.attempt_id)?.threadId !== row.thread_id)) ||
        (attachment.kind === 'attached' &&
          (row.storage_ref !== attachment.storageRef ||
            row.attachment_generation !== attachment.attachmentGeneration ||
            row.volume_id !== attachment.volumeId ||
            row.volume_generation !== attachment.volumeGeneration)) ||
        row.role !== 'worker' ||
        row.schema_version !== 1 ||
        !isEntityId('sp', row.participant_id) ||
        !/^[0-9a-f]{64}$/.test(row.original_launch_ref) ||
        !['claimed', 'closing', 'disposed'].includes(row.state)
    )
  )
    return null;
  return {
    rows,
    claim: {
      participantId: creator.participant_id,
      originalLaunchRef: creator.original_launch_ref,
      sandboxIncarnation: creator.sandbox_incarnation,
      dbGeneration: creator.db_generation,
    },
    membership: {
      // Participant rows are retained for the incarnation, so each admission advances this revision once.
      membershipRevision: rows.length,
      originalMemberSet: rows.map((row) => row.participant_id),
    },
  };
}

/** Selects the releasing member's original claim from the creator's retained roster. */
export function readOriginalWorkerRetirementMemberClaim(
  db: NativeDb,
  session: WorkerBackendSessionRecord
) {
  const creator = readNanoHostCreatorForSession(db, session);
  const roster = creator && readRetirementMembers(db, creator);
  const member = roster?.rows.filter(
    (row) => row.launch_id === session.launchId && row.thread_id === session.threadId
  );
  if (member?.length !== 1) return null;
  const original = member[0]!;
  return {
    participantId: original.participant_id,
    originalLaunchRef: original.original_launch_ref,
    sandboxIncarnation: original.sandbox_incarnation,
    dbGeneration: original.db_generation,
  };
}

/** Rereads the physical creator's pin and frozen membership before retaining the exact Stop. */
export function readOriginalWorkerRetirementPin(
  db: NativeDb,
  session: WorkerBackendSessionRecord,
  writer: NonNullable<NanoHostRetirementProof['stop']['writerObservation']>
) {
  const creator = readNanoHostCreatorForSession(db, session);
  const placement = creator?.originalPlacement;
  const volume = getWorkerStorageBinding(db, { storageRef: writer.storageRef });
  if (
    !creator ||
    placement?.attachment.kind !== 'attached' ||
    placement.attachment.storageRef !== writer.storageRef ||
    placement.attachment.attachmentGeneration !== writer.attachmentGeneration ||
    !volume?.currentWorkSlotRef ||
    volume.currentSandboxBindingRef !== session.sandboxBindingRef ||
    volume.workspaceId !== session.workspaceId ||
    volume.deploymentId !== session.deploymentId ||
    volume.runtimeTargetId !== session.runtimeTargetId ||
    volume.scopeDigest !== writer.scopeDigest ||
    volume.attachmentGeneration !== writer.attachmentGeneration ||
    !['attached', 'unknown'].includes(volume.state)
  )
    return null;
  const roster = readRetirementMembers(db, creator);
  if (
    !roster ||
    // The Volume writer is A's attachment. An admitted successor can own a different work slot.
    !roster.rows.some(
      (row) =>
        row.attempt_id === creator.attemptId && row.work_slot_ref === volume.currentWorkSlotRef
    ) ||
    !roster.rows.some(
      (row) =>
        row.launch_id === session.launchId &&
        row.thread_id === session.threadId &&
        (row.attempt_id === creator.attemptId
          ? row.work_slot_ref === volume.currentWorkSlotRef
          : volume.contributors.some(
              (contributor) =>
                contributor.threadId === row.thread_id &&
                contributor.responsibleUserId === row.principal_id &&
                contributor.workSlotRef === row.work_slot_ref &&
                contributor.attachmentGeneration === volume.attachmentGeneration
            ))
    )
  )
    return null;
  return {
    placementDigest: commandInputHash(placement),
    claim: roster.claim,
    membership: roster.membership,
    expectedRevision: volume.revision,
  };
}

/** Rejoins the physical creator's requested Create and independently retained Native placement. */
function readRetirementCreate(
  core: CoreDb,
  native: NativeDb,
  session: WorkerBackendSessionRecord,
  target: { readonly identityId: string; readonly targetId: string; readonly deploymentId: string }
) {
  const creator = readNanoHostCreatorForSession(native, session);
  const placement =
    creator &&
    readNanoHostOriginalPlacement(native, `worker_backend_sessions:${creator.attemptId}`);
  if (!creator || !placement || placement.attachment.kind !== 'attached') return null;
  const attachment = placement.attachment;
  const attempt = requireSchedulerExecutionAttempt(core, creator.attemptId);
  const generation = readWorkspaceLifecycle(core.sqlite, attempt.workspaceId)?.generation;
  if (generation == null) return null;
  const workspace = openAdmittedWorkspaceReadDb(core.dataRoot, attempt.workspaceId);
  try {
    return workspace.sqlite
      .transaction(() => {
        const create = readCreateOccurrence(workspace, attempt);
        if (
          !create ||
          creator.workspaceId !== attempt.workspaceId ||
          creator.threadId !== attempt.threadId ||
          creator.turnId !== attempt.turnId ||
          creator.launchId !== attempt.launchId ||
          creator.sandboxBindingRef !== attempt.bindingRef ||
          creator.deploymentId !== target.deploymentId ||
          creator.runtimeTargetId !== target.targetId ||
          creator.originPhysicalEpoch !== create.originPhysicalEpoch ||
          placement.deploymentId !== target.deploymentId ||
          create.identityId !== target.identityId ||
          create.targetId !== target.targetId ||
          create.storageRef !== attachment.storageRef ||
          create.generation !== attachment.attachmentGeneration ||
          create.packageSnapshotId !== creator.packageSnapshotId ||
          readCreateOrReservationOccurrence(workspace, generation, attempt, placement).create
            ?.requestId !== create.requestId ||
          readNanoHostCreateReservationState(create.original.control, create.original.carriage) !==
            'requested'
        )
          return null;
        return { create, creator, placement };
      })
      .deferred();
  } finally {
    workspace.sqlite.close();
  }
}

/** Selects the original predecessor and saved proof before any read-only Stop observation. */
export function readOriginalPredecessorStopPin(
  core: CoreDb,
  native: NativeDb,
  input: {
    attemptId: string;
    sessionDigest: string;
    recoveryDigest: string;
    target: NonNullable<ReturnType<typeof getNanoHostRuntimeTarget>>;
  }
) {
  const { target } = input;
  const { sqlite } = native;
  const lease = readRetainedNanoHostSubmission(core, input.attemptId)?.lease;
  if (!lease || lease.attempt.phase !== 'closing') return null;
  const { session, proof } = readNanoHostRecoveryLease(sqlite, lease);
  if (
    !['materializing', 'materialized', 'launching', 'cleanup-pending', 'cleanup-failed'].includes(
      session.state
    ) ||
    commandInputHash(session) !== input.sessionDigest ||
    commandInputHash(proof) !== input.recoveryDigest ||
    proof.cleanupOccurrence ||
    proof.physicalCleanup ||
    readWorkerFinalEvidenceOrNull(
      readNanoHostFinalCloseDecision,
      core,
      sqlite,
      session.attemptId,
      session
    )?.state !== 'absent' ||
    !isDeepStrictEqual(getNanoHostRuntimeTarget(native, session.runtimeTargetId), target) ||
    !target.ready ||
    !target.predecessorFenced ||
    !target.freshEmpty ||
    !verifyNanoHostCleanupSubmitPlacement(core, sqlite, lease, session)
  )
    return null;
  const original = readRetirementCreate(core, native, session, target);
  if (!original) return null;
  if (
    nonClosedSandboxAttempts(
      core,
      lease.attempt.backendId,
      { scope: lease.attempt, snapshotId: session.packageSnapshotId },
      session.runtimeTargetId,
      session.originPhysicalEpoch,
      nanoHostIncarnationIdFromBackendSessionId(session.backendSessionId),
      native
    ).some((peer) => peer.attemptId !== session.attemptId)
  )
    return null;
  const predecessor = {
    targetId: original.create.targetId,
    deploymentId: original.creator.deploymentId,
    identityId: original.create.identityId,
    physicalEpoch: original.create.originPhysicalEpoch,
    connectionGeneration: original.create.connectionGeneration,
  };
  const fence = readAppliedNanoHostPhysicalEpochFence(
    core,
    {
      deploymentId: predecessor.deploymentId,
      runtimeTargetId: predecessor.targetId,
      physicalEpoch: predecessor.physicalEpoch,
      minimumGeneration: predecessor.connectionGeneration,
    },
    lease.attempt.fenceRef,
    sqlite
  );
  const { placement } = original;
  const binding = getWorkerStorageBinding(native, { storageRef: original.create.storageRef });
  if (
    !fence ||
    fence.coveredGeneration >= target.connectionGeneration ||
    !placement ||
    placement.attachment.kind !== 'attached' ||
    !binding?.currentWorkSlotRef ||
    binding.workspaceId !== session.workspaceId ||
    binding.runtimeTargetId !== session.runtimeTargetId ||
    binding.deploymentId !== session.deploymentId ||
    binding.currentSandboxBindingRef !== session.sandboxBindingRef ||
    binding.attachmentGeneration !== placement.attachment.attachmentGeneration ||
    !['attached', 'unknown'].includes(binding.state)
  )
    return null;
  const writer = {
    state: 'detached' as const,
    storageRef: binding.storageRef,
    scopeDigest: binding.scopeDigest,
    attachmentGeneration: binding.attachmentGeneration,
  };
  const pin = readOriginalWorkerRetirementPin(native, session, writer);
  if (!pin) return null;
  const workspace = openAdmittedWorkspaceReadDb(core.dataRoot, session.workspaceId);
  try {
    const saved = readOriginalNanoHostRetirementProof(workspace, lease.attempt)?.proof ?? null;
    if (!saved && fence.fencedByEpoch !== target.physicalEpoch) return null;
    return {
      predecessor,
      fenceRef: fence.receipt.receiptDigest,
      ...pin,
      createRequestId: original.create.requestId,
      writer,
      saved,
    };
  } finally {
    workspace.sqlite.close();
  }
}

/** Selects the original exact Stop pin from retained Core, Workspace and Native evidence. */
export function readOriginalExactStopPin(
  core: CoreDb,
  native: NativeDb,
  input: {
    attemptId: string;
    sessionDigest: string;
    recoveryDigest: string;
    newResult: boolean;
    stop: NanoHostRetirementProof['stop'];
  }
) {
  const lease = readRetainedNanoHostSubmission(core, input.attemptId)?.lease;
  const writer = input.stop.writerObservation;
  if (!lease || !writer || input.stop.proofKind !== 'exact') return null;
  // A closed idle attempt's consumed idle Delete stands in for the claimed cleanup occurrence.
  const idle =
    lease.attempt.phase === 'closing'
      ? null
      : readIdleDeleteAuthority(core, native, input.attemptId);
  if (lease.attempt.phase !== 'closing' && !idle) return null;
  const { session, proof } = readNanoHostRecoveryLease(native.sqlite, lease);
  const occurrence = idle
    ? { ...idle.observer, deleteRequestId: idle.requestId }
    : proof.cleanupOccurrence;
  if (
    !occurrence ||
    commandInputHash(session) !== input.sessionDigest ||
    commandInputHash(proof) !== input.recoveryDigest ||
    input.stop.requestId !== occurrence.deleteRequestId ||
    (lease.attempt.fenceRef && lease.attempt.fenceRef !== commandInputHash(input.stop)) ||
    !verifyNanoHostCleanupSubmitPlacement(core, native.sqlite, lease, session)
  )
    return null;
  const target = getNanoHostRuntimeTarget(native, session.runtimeTargetId);
  if (
    !target?.ready ||
    target.targetId !== occurrence.targetId ||
    target.identityId !== occurrence.identityId ||
    target.deploymentId !== occurrence.deploymentId ||
    target.connectionGeneration < occurrence.connectionGeneration ||
    (input.newResult && target.physicalEpoch !== occurrence.physicalEpoch)
  )
    return null;
  const original = readRetirementCreate(core, native, session, occurrence);
  const pin = readOriginalWorkerRetirementPin(native, session, writer);
  if (!original || !pin) return null;
  const { create, placement } = original;
  if (
    create.storageRef !== writer.storageRef ||
    create.generation !== writer.attachmentGeneration ||
    input.stop.incarnationId !== placement.incarnationId ||
    input.stop.sandboxId !== placement.sandboxId ||
    input.stop.originPhysicalEpoch !== placement.originalEpoch ||
    input.stop.observingPhysicalEpoch !== placement.originalEpoch
  )
    return null;
  return {
    target,
    expectedRevision: pin.expectedRevision,
    proof: {
      attemptId: input.attemptId,
      createRequestId: create.requestId,
      fenceRef: commandInputHash(input.stop),
      placementDigest: pin.placementDigest,
      claim: pin.claim,
      membership: pin.membership,
      stop: input.stop,
      observer: {
        targetId: occurrence.targetId,
        deploymentId: occurrence.deploymentId,
        identityId: occurrence.identityId,
        connectionGeneration: occurrence.connectionGeneration,
      },
    },
  };
}

/** Persists the original Stop through the Workspace writer and returns its committed readback. */
export function retainOriginalNanoHostStopInWorkspace(
  workspace: WorkspaceDb,
  core: CoreDb,
  native: NativeDb['sqlite'],
  requireOriginalWorkspaceTurnOwner: Parameters<typeof applyOriginalWorkspaceStop>[2],
  input: Extract<
    ControlExecutionJournalInput,
    { kind: 'retain-original-stop' | 'retain-original-create' }
  >
): string {
  const attempt = requireSchedulerExecutionAttempt(core, input.attemptId);
  if (input.kind === 'retain-original-create') {
    const generation = readWorkspaceLifecycle(core.sqlite, attempt.workspaceId)?.generation ?? null;
    return retainOriginalCreateInWorkspace(
      workspace,
      attempt,
      generation,
      native,
      requireOriginalWorkspaceTurnOwner,
      input
    );
  }
  const proof = NanoHostRetirementProofSchema.parse(JSON.parse(input.proofJson));
  if (
    (attempt.phase !== 'closing' &&
      !readIdleDeleteAuthority(core, { sqlite: native }, attempt.attemptId)) ||
    attempt.workspaceId !== workspace.workspaceId ||
    attempt.turnId !== input.turnId ||
    proof.attemptId !== attempt.attemptId
  )
    throw new ControlProductPreconditionError();
  const retained = () => readOriginalNanoHostRetirementProof(workspace, attempt);
  const fingerprint = commandInputHash(proof);
  let stored = retained();
  if (!stored) {
    const lease = readRetainedNanoHostSubmission(core, input.attemptId)?.lease;
    if (!lease) throw new ControlProductPreconditionError();
    const original = readNanoHostRecoveryLease(native, lease);
    const coordinates = {
      attemptId: input.attemptId,
      sessionDigest: commandInputHash(original.session),
      recoveryDigest: commandInputHash(original.proof),
    };
    if (proof.stop.proofKind === 'exact') {
      const selected = readOriginalExactStopPin(
        core,
        { sqlite: native },
        {
          ...coordinates,
          newResult: false,
          stop: proof.stop,
        }
      );
      if (!selected || !isDeepStrictEqual(selected.proof, proof))
        throw new ControlProductPreconditionError();
    } else {
      const target = getNanoHostRuntimeTarget({ sqlite: native }, original.session.runtimeTargetId);
      const sandboxId = nanoHostIncarnationIdFromBackendSessionId(
        original.session.backendSessionId
      );
      // A member's retained Stop names the incarnation's Delete, which its creator keys.
      const creator = readNanoHostCreatorForSession({ sqlite: native }, original.session);
      const selected =
        target &&
        readOriginalPredecessorStopPin(core, { sqlite: native }, { ...coordinates, target });
      if (
        !target ||
        !selected ||
        proof.stop.sandboxId !== sandboxId ||
        proof.stop.incarnationId !== selected.claim.sandboxIncarnation ||
        proof.stop.requestId !==
          (creator &&
            createNanoHostEffectRequest(creator, creator.attemptId, 'sandbox.delete', {
              attemptId: creator.attemptId,
              sandboxId,
            }).requestId) ||
        proof.createRequestId !== selected.createRequestId ||
        proof.fenceRef !== selected.fenceRef ||
        proof.placementDigest !== selected.placementDigest ||
        !isDeepStrictEqual(proof.claim, selected.claim) ||
        !isDeepStrictEqual(proof.membership, selected.membership) ||
        !isDeepStrictEqual(proof.stop.writerObservation, selected.writer) ||
        proof.stop.originPhysicalEpoch !== selected.predecessor.physicalEpoch ||
        proof.stop.observingPhysicalEpoch !== target.physicalEpoch ||
        proof.observer.targetId !== target.targetId ||
        proof.observer.identityId !== target.identityId ||
        proof.observer.deploymentId !== target.deploymentId ||
        proof.observer.connectionGeneration !== target.connectionGeneration
      )
        throw new ControlProductPreconditionError();
    }
    const intent: ExecutionJournalIntent = (() => {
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
    })();
    applyOriginalWorkspaceStop(
      workspace,
      { kind: 'intent', inputJson: encodeExecutionJournalValue(intent) },
      requireOriginalWorkspaceTurnOwner
    );
    stored = retained();
  }
  if (!stored || !isDeepStrictEqual(stored.proof, proof))
    throw new ControlProductPreconditionError();
  if (stored.state === 'intent') {
    const root = readExecutionJournalRoot(workspace, stored.ref.execution);
    if (root.phase === 'closed') throw new ControlProductPreconditionError();
    const start = stored.intent.span.startTimeUnixNano;
    const now = BigInt(Date.now()) * 1_000_000n;
    applyOriginalWorkspaceStop(
      workspace,
      {
        kind: 'settle',
        inputJson: encodeExecutionJournalValue({
          ref: stored.ref,
          expectedExecutionRevision: root.revision,
          state: 'completed',
          outputRefs: [fingerprint],
          span: {
            ...stored.intent.span,
            // biome-ignore lint/complexity/useMathMinMax: Journal times are bigints.
            endTimeUnixNano: now < start ? start : now,
            status: { code: 'OK' },
          },
          nextPhase: root.phase,
          terminalCause: root.terminalCause,
          exclusionRefs: root.exclusionRefs,
        }),
      },
      requireOriginalWorkspaceTurnOwner
    );
  }
  const committed = retained();
  if (committed?.state !== 'completed' || !isDeepStrictEqual(committed.proof, proof))
    throw new ControlProductPreconditionError();
  return 'true';
}

/** The sole original Workspace owner supplies the closure snapshot, not a live current placement. */
export function readWorkerRetirementCoverRequest(
  coreDb: CoreDb,
  attemptId: string,
  expectedRevision: number,
  native?: NativeDb['sqlite']
) {
  const attempt = requireSchedulerExecutionAttempt(coreDb, attemptId);
  // The consumed idle Delete stands in for the fence of a closed idle attempt.
  const idle =
    !attempt.fenceRef && native
      ? readIdleDeleteAuthority(coreDb, { sqlite: native }, attemptId)
      : null;
  if (attempt.phase === 'open' || (!attempt.fenceRef && !idle)) return null;
  const workspace = openAdmittedWorkspaceReadDb(coreDb.dataRoot, attempt.workspaceId);
  try {
    return workspace.sqlite
      .transaction(() => {
        const original = readOriginalNanoHostRetirementProof(workspace, attempt);
        if (
          original?.state !== 'completed' ||
          (idle
            ? original.proof.stop.requestId !== idle.requestId
            : original.proof.fenceRef !== attempt.fenceRef)
        )
          return null;
        const member = native && getWorkerBackendSession({ sqlite: native }, attempt.attemptId);
        const creator =
          member && native && readNanoHostCreatorForSession({ sqlite: native }, member);
        const census = readOriginalNanoHostEffectCensus(
          workspace,
          attempt,
          creator ? requireSchedulerExecutionAttempt(coreDb, creator.attemptId) : attempt
        );
        if (
          !census ||
          census.create.requestId !== original.proof.createRequestId ||
          (original.proof.stop.proofKind === 'exact' &&
            commandInputHash(original.proof.stop) !== original.proof.fenceRef)
        )
          return null;
        // Terminal publication and release are independent Core/Workspace obligations, not send grants.
        const sendLeaves = census.leaves.filter(
          ({ original: step }) =>
            !(step.control.kind === 'release' && step.carriage.operation === 'worker.release') &&
            !(
              step.control.kind === 'terminal-publication' &&
              step.carriage.operation === 'worker.terminal-publication'
            )
        );
        if (
          sendLeaves.some(
            ({ original: step, consumption }) =>
              !['completed', 'failed', 'cancelled'].includes(step.state) ||
              (['workspace.collect', 'file.export'].includes(step.carriage.operation) &&
                step.state !== 'completed') ||
              (consumption != null && consumption.state !== 'completed')
          )
        )
          return null;
        const request = {
          retirementRef: original.retirementRef,
          proof: original.proof,
          expectedRevision,
          closedIngressDigest: commandInputHash(
            sendLeaves.map(({ original: step, consumption }) => ({
              ref: step.ref,
              carriage: step.carriage,
              state: step.state,
              outputRefs: step.control.outputRefs,
              receipt: consumption?.control.fingerprint ?? null,
            }))
          ),
        } satisfies WorkerRetirementCoverRequest;
        // A settled cover is the immutable replay authority after its original close
        // acknowledgement is reaped. Only a first cover still needs the Epoch join.
        if (
          original.proof.stop.proofKind === 'epoch-fenced' &&
          !(native && readWorkerRetirementCoverage({ sqlite: native }, request)) &&
          !readAppliedNanoHostPhysicalEpochFence(
            coreDb,
            {
              deploymentId: original.proof.observer.deploymentId,
              runtimeTargetId: original.proof.observer.targetId,
              physicalEpoch: original.proof.stop.originPhysicalEpoch,
              minimumGeneration: census.create.connectionGeneration,
            },
            original.proof.fenceRef,
            native
          )
        )
          return null;
        return request;
      })
      .deferred();
  } finally {
    workspace.sqlite.close();
  }
}

type StoredOriginal = WorkerRetirementCoverRequest & {
  /** Old singleton readback uses its original digest. New covers bind each member key. */
  readonly memberDigest?: string;
  readonly memberDigests?: Readonly<Record<string, string>>;
  readonly disposition: 'idle' | 'detached-unknown';
  readonly releaseRevision: number;
};

function coordinate(request: WorkerRetirementCoverRequest) {
  const { retirementRef, proof, expectedRevision, closedIngressDigest } = request;
  const writer = proof.stop.writerObservation;
  if (
    retirementRef.execution.owner.kind !== 'workspace' ||
    !writer ||
    !Number.isSafeInteger(expectedRevision) ||
    expectedRevision < 1 ||
    !/^sha256:[0-9a-f]{64}$/.test(closedIngressDigest)
  )
    throw new ControlProductPreconditionError();
  const retirementKey = canonicalJsonText(retirementRef);
  const physicalKey = commandInputHash({
    workspaceId: retirementRef.execution.owner.workspaceId,
    incarnationId: proof.stop.incarnationId,
    epoch: proof.stop.originPhysicalEpoch,
    target: proof.observer.targetId,
    storageRef: writer.storageRef,
    generation: writer.attachmentGeneration,
  });
  return {
    retirementKey,
    physicalKey,
    writer,
    workspaceId: retirementRef.execution.owner.workspaceId,
  };
}

/** Reopens the recorded intent and verifies its command fingerprint. */
function readRetirementInspectionIntent(core: CoreDb, requestId: string) {
  const ref = retirementInspectionRef(requestId);
  if (
    !core.sqlite
      .prepare('SELECT 1 FROM control_executions WHERE id=?')
      .get(ref.execution.executionId)
  )
    return null;
  const root = readExecutionJournalRoot(core, ref.execution);
  const step = readExecutionJournalInvocation(core, ref);
  const reader = RetirementInspectionIntentSchema.safeParse(
    JSON.parse(step.control.inputRefs[0] ?? 'null')
  );
  if (
    root.definitionVersion !== CORE_WORKSPACE_RECOVERY_EXECUTION_DEFINITION ||
    root.workId !== requestId ||
    step.carriage.operation !== 'storage.inspect' ||
    step.carriage.requestId !== requestId ||
    step.control.inputRefs.length !== 1 ||
    !reader.success ||
    !isEntityId('sbxi', reader.data.incarnationId) ||
    workerEnvironmentEffectRequestId(reader.data.incarnationId, 'storage.inspect') !== requestId ||
    reader.data.requestId !== requestId ||
    reader.data.storageRef !== step.carriage.bindingRef ||
    step.control.fingerprint !== commandInputHash(reader.data)
  )
    throw new CoreJournalRefusal('Original NanoHost retirement inspection conflicts.');
  return { root, step, intent: reader.data };
}

/** Selects the Workspace lease from the retained inspection intent. */
export function readRetirementInspectionScope(core: CoreDb, requestId: string): string | null {
  return readRetirementInspectionIntent(core, requestId)?.intent.workspaceId ?? null;
}

/**
 * Reads either retained Stop owner for this physical incarnation. The optional
 * Workspace release is an address for its saved proof, not part of the inspection identity.
 */
function readRetirementInspectionStop(
  core: CoreDb,
  owner: NativeDb,
  creator: NanoHostCreatorSession,
  releaseAttemptId: string | undefined
) {
  if (!releaseAttemptId) {
    const attempt = requireSchedulerExecutionAttempt(core, creator.attemptId);
    if (attempt.phase !== 'closed' || attempt.bindingRef !== creator.sandboxBindingRef) return null;
    const retained = readConsumedIdleDelete(core, creator, creator);
    return retained && { stop: retained.result, observer: retained.observer };
  }

  const member = getWorkerBackendSession(owner, releaseAttemptId);
  if (!member || readNanoHostCreatorForSession(owner, member)?.attemptId !== creator.attemptId)
    return null;
  const attempt = requireSchedulerExecutionAttempt(core, releaseAttemptId);
  if (attempt.phase === 'open' || !attempt.fenceRef || attempt.workspaceId !== creator.workspaceId)
    return null;
  const workspace = openAdmittedWorkspaceReadDb(core.dataRoot, creator.workspaceId);
  try {
    const original = readOriginalNanoHostRetirementProof(workspace, attempt);
    const proof = original?.proof;
    if (
      original?.state !== 'completed' ||
      !proof ||
      proof.fenceRef !== attempt.fenceRef ||
      (proof.stop.proofKind === 'exact' && !hasExactRetirementOccurrence(core, owner.sqlite, proof))
    )
      return null;
    return { stop: proof.stop, observer: proof.observer };
  } finally {
    workspace.sqlite.close();
  }
}

/** Binds the detached bytes to the same physical Stop and its delivering observer. */
function detachedRetirementStopDigest({
  stop,
  observer,
}: {
  stop: NanoHostRetirementProof['stop'];
  observer: NanoHostRetirementProof['observer'];
}): string {
  const { targetId, deploymentId, identityId, connectionGeneration } = observer;
  return commandInputHash({
    stop,
    observer: { targetId, deploymentId, identityId, connectionGeneration },
  });
}

/** Admits one system read from a positively detached original, before transport work. */
export function admitRetirementInspectionInDb(
  core: CoreDb,
  native: NativeDb['sqlite'],
  input: ControlCoreRetirementInspectionIntent
): string | null {
  assertControlProductWriter(core.sqlite);
  if (!native.readonly || !native.inTransaction)
    throw new CoreJournalRefusal('Original Native inspection read is unavailable.');
  const owner = { sqlite: native };
  const placement = readNanoHostOriginalPlacementForSandbox(owner, {
    workspaceId: input.workspaceId,
    incarnationId: input.incarnationId,
    runtimeTargetId: input.targetId,
    originPhysicalEpoch: input.originPhysicalEpoch,
  });
  if (!placement || placement.attachment.kind !== 'attached') return null;
  const pinned = getWorkerBackendSession(owner, placement.originalCreatorAttemptId);
  const creator = pinned && readNanoHostCreatorForSession(owner, pinned);
  if (creator && creator.attemptId !== pinned?.attemptId) return null;
  const proof =
    creator && readRetirementInspectionStop(core, owner, creator, input.releaseAttemptId);
  if (!proof || !creator) return null;
  const { stop, observer } = proof;
  const writer = stop.writerObservation;
  if (
    writer?.state !== 'detached' ||
    writer.storageRef !== placement.attachment.storageRef ||
    writer.attachmentGeneration !== placement.attachment.attachmentGeneration ||
    stop.incarnationId !== placement.incarnationId ||
    stop.sandboxId !== placement.sandboxId ||
    stop.originPhysicalEpoch !== placement.originalEpoch
  )
    return null;
  const binding = getWorkerStorageBinding(owner, writer);
  const target = getNanoHostRuntimeTarget(owner, observer.targetId);
  if (
    !binding ||
    !['attached', 'unknown'].includes(binding.state) ||
    binding.workspaceId !== placement.workspaceId ||
    binding.currentSandboxBindingRef !== creator.sandboxBindingRef ||
    binding.runtimeTargetId !== input.targetId ||
    binding.deploymentId !== placement.deploymentId ||
    binding.attachmentGeneration !== writer.attachmentGeneration ||
    binding.scopeDigest !== writer.scopeDigest ||
    !target?.ready ||
    !target.predecessorFenced ||
    !target.freshEmpty ||
    !target.receiptStoreId ||
    target.targetId !== input.targetId ||
    target.receiptStoreId !== placement.hostStoreId ||
    target.physicalEpoch !== stop.observingPhysicalEpoch ||
    target.identityId !== observer.identityId ||
    target.deploymentId !== observer.deploymentId ||
    target.connectionGeneration < observer.connectionGeneration
  )
    return null;
  const requestId = workerEnvironmentEffectRequestId(placement.incarnationId, 'storage.inspect');
  // A retained intent may already have reached the Host. Its history grants no new carriage.
  if (readRetirementInspectionIntent(core, requestId)) return null;
  const detachedStopDigest = detachedRetirementStopDigest(proof);
  const intent: RetirementInspectionIntent = {
    requestId,
    incarnationId: placement.incarnationId,
    target: {
      targetId: target.targetId,
      deploymentId: target.deploymentId,
      identityId: target.identityId,
      connectionGeneration: target.connectionGeneration,
      physicalEpoch: target.physicalEpoch,
      receiptStoreId: target.receiptStoreId,
    },
    storageRef: binding.storageRef,
    workspaceId: placement.workspaceId,
    attachmentGeneration: binding.attachmentGeneration,
    revision: binding.revision,
    scopeDigest: binding.scopeDigest,
    layoutDigest: binding.layoutDigest,
    targets: binding.targets
      .filter((entry) => entry.active)
      .map(({ target, volumeRef }) => ({ target, volumeRef })),
    detachedStopDigest,
  };
  const ref = retirementInspectionRef(requestId);
  writeRetirementInspectionStep(
    core,
    localCoreJournalIntent({
      definitionVersion: CORE_WORKSPACE_RECOVERY_EXECUTION_DEFINITION,
      executionId: ref.execution.executionId,
      stepId: ref.stepId,
      workId: requestId,
      fingerprint: commandInputHash(intent),
      kind: 'inspect-cleanup',
      actorId: 'system:nanohost-storage-inspect',
      inputRefs: [canonicalJsonText(intent)],
      authorityRefs: [detachedStopDigest],
      carriage: {
        operation: 'storage.inspect',
        requestId,
        sequence: null,
        bindingRef: intent.storageRef,
      },
      timestamp: input.timestamp,
    })
  );
  applyNanoHostDesiredObjectsMutation(
    core.sqlite,
    {
      kind: 'upsert',
      targetId: intent.target.targetId,
      originEpochId: intent.target.physicalEpoch,
      object: {
        id: intent.requestId,
        kind: 'storage',
        want: 'run',
        spec: {
          operation: 'inspect',
          storageRef: intent.storageRef,
          attachmentGeneration: intent.attachmentGeneration,
        },
      },
      settlementMeta: { retirementInspection: true },
      observedAt: input.timestamp,
    },
    buildCoreHostObligationHooks(core)
  );
  return canonicalJsonText(intent);
}

/** Matches the acknowledged original exact Stop, independently of the current RuntimeTarget. */
function hasExactRetirementOccurrence(
  core: CoreDb,
  native: NativeDb['sqlite'],
  proof: WorkerRetirementCoverRequest['proof']
) {
  const lease = readRetainedNanoHostSubmission(core, proof.attemptId)?.lease;
  const occurrence = lease && readNanoHostRecoveryLease(native, lease).proof.cleanupOccurrence;
  return (
    occurrence !== undefined &&
    occurrence.deleteRequestId === proof.stop.requestId &&
    occurrence.physicalEpoch === proof.stop.originPhysicalEpoch &&
    occurrence.connectionGeneration === proof.observer.connectionGeneration &&
    occurrence.identityId === proof.observer.identityId &&
    occurrence.deploymentId === proof.observer.deploymentId &&
    occurrence.targetId === proof.observer.targetId
  );
}

/** Reads the protected consumption and binds its payload to the original outcome digest. */
function readRetirementInspectionReceipt(
  core: CoreDb,
  original: NonNullable<ReturnType<typeof readRetirementInspectionIntent>>
) {
  const { root, step, intent } = original;
  if (root.phase !== 'closed' || !['completed', 'failed'].includes(step.state)) return null;
  const linked = readExecutionJournalLinkedInspections(core, step.ref).find(
    ({ inspection }) =>
      isDeepStrictEqual(inspection.ref.execution, step.ref.execution) &&
      inspection.ref.stepId === `${step.ref.stepId}:consume` &&
      inspection.control.kind === 'consume-receipt' &&
      inspection.state === 'completed'
  );
  if (!linked)
    throw new CoreJournalRefusal('NanoHost retirement inspection consumption is missing.');
  const consumption = linked.inspection;
  const receipt = RetirementInspectionReceiptSchema.parse(
    JSON.parse(consumption.control.outputRefs[0] ?? 'null')
  );
  const resultDigest = commandInputHash(receipt.result);
  if (
    receipt.requestId !== intent.requestId ||
    step.state !== ('failureCode' in receipt.result ? 'failed' : 'completed') ||
    consumption.control.outputRefs.length !== 1 ||
    !isDeepStrictEqual(consumption.control.inputRefs, [resultDigest]) ||
    !isDeepStrictEqual(step.control.outputRefs, [resultDigest]) ||
    consumption.control.fingerprint !== commandInputHash(receipt)
  )
    throw new CoreJournalRefusal('NanoHost retirement inspection consumption conflicts.');
  return receipt;
}

/** Consumes the exact original result on the authenticated NanoHost receive path. */
export function receiveRetirementInspectionInDb(
  core: CoreDb,
  input: ControlCoreRetirementInspectionResult,
  native: NativeDb['sqlite']
) {
  assertControlProductWriter(core.sqlite);
  if (!native.readonly || !native.inTransaction)
    throw new CoreJournalRefusal('Original Native inspection read is unavailable.');
  const { receipt } = input;
  const original = readRetirementInspectionIntent(core, receipt.requestId);
  if (!original) return null;
  const { intent, root, step } = original;
  const observer = receipt.observer;
  const target = getNanoHostRuntimeTarget({ sqlite: native }, observer.targetId);
  if (
    input.workspaceId !== intent.workspaceId ||
    observer.targetId !== intent.target.targetId ||
    observer.identityId !== intent.target.identityId ||
    observer.deploymentId !== intent.target.deploymentId ||
    observer.physicalEpoch !== intent.target.physicalEpoch ||
    observer.receiptStoreId !== intent.target.receiptStoreId ||
    observer.connectionGeneration < intent.target.connectionGeneration ||
    !target?.ready ||
    !target.predecessorFenced ||
    !target.freshEmpty ||
    target.identityId !== observer.identityId ||
    target.deploymentId !== observer.deploymentId ||
    target.physicalEpoch !== observer.physicalEpoch ||
    target.receiptStoreId !== observer.receiptStoreId ||
    target.connectionGeneration !== observer.connectionGeneration ||
    ('storageRef' in receipt.result && receipt.result.storageRef !== intent.storageRef)
  )
    throw new CoreJournalRefusal(
      'NanoHost retirement inspection has no current original observer.'
    );
  const prior = readRetirementInspectionReceipt(core, original);
  if (prior) {
    requireNanoHostJournalResultReplay(prior, receipt);
    return 'consumed';
  }
  if (step.state !== 'intent' || root.phase === 'closed')
    throw new CoreJournalRefusal('NanoHost retirement inspection is no longer open.');
  commitRetirementInspectionSettlementInDb(core, original, receipt, {
    writeInspectionStep: writeRetirementInspectionStep,
    settleInspectionResult: settleRetirementInspectionResult,
  });
  return 'consumed';
}

/** Reads the original cover before inspecting any mutable generation or runtime row. */
function readWorkerRetirementCoverage(
  db: NativeDb,
  request: WorkerRetirementCoverRequest,
  launchId?: string
) {
  const { retirementKey, physicalKey } = coordinate(request);
  const rows = db.sqlite
    .prepare(`SELECT member_key AS memberKey, physical_key AS physicalKey,
    record_json AS recordJson, schema_version AS schemaVersion FROM worker_retirement_coverage
    WHERE retirement_ref=? ORDER BY member_key`)
    .all(retirementKey) as {
    memberKey: string;
    physicalKey: string;
    recordJson: string;
    schemaVersion: number;
  }[];
  if (rows.length === 0) return null;
  const { claim, membership } = request.proof;
  const memberIds = membership?.originalMemberSet ?? [claim.participantId];
  const [original, ...members] = rows;
  if (
    members.length !== memberIds.length ||
    original?.memberKey !== 'original' ||
    rows.some((row) => row.physicalKey !== physicalKey)
  )
    throw new ControlProductPreconditionError();
  const retained = readRetainedV1(
    original,
    () => JSON.parse(original.recordJson) as StoredOriginal
  );
  const { disposition, releaseRevision, memberDigest, memberDigests, ...identity } = retained;
  if (
    !isDeepStrictEqual(identity, request) ||
    (membership
      ? memberDigest !== undefined ||
        !memberDigests ||
        !isDeepStrictEqual(Object.keys(memberDigests).sort(), memberIds)
      : memberDigests !== undefined) ||
    !['idle', 'detached-unknown'].includes(disposition) ||
    releaseRevision !== request.expectedRevision + 1
  )
    throw new ControlProductPreconditionError();
  let workSlotRef: string | undefined;
  for (const [index, member] of members.entries()) {
    const id = memberIds[index];
    const participant = readRetainedV1(
      member,
      () =>
        JSON.parse(member.recordJson) as {
          participant_id: string;
          work_slot_ref: string;
          launch_id?: string;
          disposition?: string;
        }
    );
    if (
      !id ||
      member.memberKey !== `participant:${id}` ||
      participant.participant_id !== id ||
      typeof participant.work_slot_ref !== 'string' ||
      commandInputHash(participant) !== (membership ? memberDigests?.[id] : memberDigest) ||
      (membership && participant.disposition !== 'disposed')
    )
      throw new ControlProductPreconditionError();
    if (membership && launchId ? participant.launch_id === launchId : id === claim.participantId) {
      if (workSlotRef !== undefined) throw new ControlProductPreconditionError();
      workSlotRef = participant.work_slot_ref;
    }
  }
  if (!workSlotRef) throw new ControlProductPreconditionError();
  return { retirementRef: request.retirementRef, disposition, releaseRevision, workSlotRef };
}

/** Joins the committed original receipt, with no lookup of the live Sandbox or the current Volume. */
export function readOriginalWorkerRetirementCover(
  db: NativeDb,
  workspace: WorkspaceDb,
  attempt: SchedulerExecutionAttemptRecord
) {
  const original = readOriginalNanoHostRetirementProof(workspace, attempt);
  // A closed idle attempt has no fence; its retained Stop was admitted under the idle authority.
  if (
    attempt.phase === 'open' ||
    original?.state !== 'completed' ||
    original.proof.fenceRef !==
      (attempt.fenceRef ??
        (attempt.phase === 'closed' ? commandInputHash(original.proof.stop) : null))
  )
    return null;
  const row = db.sqlite
    .prepare(`SELECT record_json AS recordJson, schema_version AS schemaVersion
    FROM worker_retirement_coverage WHERE retirement_ref=? AND member_key='original'`)
    .get(canonicalJsonText(original.retirementRef)) as
    | { recordJson: string; schemaVersion: number }
    | undefined;
  if (!row) return null;
  const stored = readRetainedV1(row, () => JSON.parse(row.recordJson) as StoredOriginal);
  if (
    !isDeepStrictEqual(stored.proof, original.proof) ||
    !isDeepStrictEqual(stored.retirementRef, original.retirementRef)
  )
    return null;
  const {
    disposition: _disposition,
    releaseRevision: _revision,
    memberDigest: _member,
    memberDigests: _members,
    ...request
  } = stored;
  const cover = readWorkerRetirementCoverage(db, request, attempt.launchId ?? undefined);
  if (!cover) return null;
  const acknowledgement = NanoHostWorkerRetirementCoveredSchema.parse({
    kind: 'worker-retirement-covered',
    retirementRef: request.retirementRef,
    coverDigest: commandInputHash(request),
  });
  return {
    acknowledgement,
    proof: original.proof,
    disposition: cover.disposition,
    workSlotRef: cover.workSlotRef,
  };
}

/**
 * Reads the original cover through a caller-supplied Workspace handle: the admitted database, or
 * the pinned read-only handle when the Workspace scope is frozen for retirement.
 */
export function readOriginalWorkerRetirementCoverOnRoot(
  db: NativeDb,
  openWorkspace: (workspaceId: string) => WorkspaceDb,
  attempt: SchedulerExecutionAttemptRecord
) {
  const workspace = openWorkspace(attempt.workspaceId);
  try {
    return workspace.sqlite
      .transaction(() => readOriginalWorkerRetirementCover(db, workspace, attempt))
      .deferred();
  } finally {
    workspace.sqlite.close();
  }
}

/**
 * M6's transaction. The admitted caller rereads the Workspace authority and M4 fence in
 * `verifyRelease` on both paths. A first commit also requires the full original ingress proof.
 */
function applyWorkerRetirementCoverage(
  db: NativeDb,
  request: WorkerRetirementCoverRequest,
  authority: {
    /** Returns the release arm on a first commit: a closing fence or the idle authority. */
    verifyRelease(kind: 'first' | 'replay'): 'closing' | 'idle' | undefined;
    inspectDetachedBytes(
      storage: NonNullable<ReturnType<typeof getWorkerStorageBinding>>
    ): WorkerEnvironmentStorageInspection | undefined;
  },
  observedAt: string
) {
  assertControlProductWriter(db.sqlite);
  const { retirementKey, physicalKey, writer, workspaceId } = coordinate(request);
  return db.sqlite.transaction(() => {
    const previous = readWorkerRetirementCoverage(db, request);
    const arm = authority.verifyRelease(previous ? 'replay' : 'first');
    if (previous) return { kind: 'already-covered' as const, ...previous };
    const { proof } = request;
    const member = getWorkerBackendSession(db, proof.attemptId);
    const original = member && readNanoHostCreatorForSession(db, member);
    const placement = original?.originalPlacement;
    const storage = getWorkerStorageBinding(db, { storageRef: writer.storageRef });
    if (
      !original ||
      !placement ||
      commandInputHash(placement) !== proof.placementDigest ||
      placement.attachment.kind !== 'attached' ||
      placement.attachment.storageRef !== writer.storageRef ||
      placement.attachment.attachmentGeneration !== writer.attachmentGeneration ||
      placement.incarnationId !== proof.stop.incarnationId ||
      placement.sandboxId !== proof.stop.sandboxId ||
      placement.originalEpoch !== proof.stop.originPhysicalEpoch ||
      original.workspaceId !== workspaceId ||
      !storage?.currentWorkSlotRef ||
      storage.workspaceId !== workspaceId ||
      storage.scopeDigest !== writer.scopeDigest ||
      storage.revision !== request.expectedRevision ||
      storage.attachmentGeneration !== writer.attachmentGeneration ||
      storage.currentSandboxBindingRef !== original.sandboxBindingRef ||
      storage.runtimeTargetId !== original.runtimeTargetId ||
      storage.deploymentId !== original.deploymentId ||
      !['attached', 'unknown'].includes(storage.state)
    )
      throw new ControlProductPreconditionError();
    const roster = readRetirementMembers(db, original);
    if (
      !roster ||
      !isDeepStrictEqual(roster.claim, proof.claim) ||
      (proof.membership
        ? !isDeepStrictEqual(roster.membership, proof.membership)
        : roster.rows.length !== 1 ||
          roster.rows[0]?.state !== (arm === 'idle' ? 'disposed' : 'closing')) ||
      roster.rows.some((member) => member.state === 'claimed') ||
      !roster.rows.some(
        (member) =>
          member.thread_id === storage.currentThreadId &&
          member.launch_id === storage.reservationLaunchId &&
          member.work_slot_ref === storage.currentWorkSlotRef
      ) ||
      db.sqlite
        .prepare(`SELECT 1 FROM harness_instance_records WHERE sandbox_runtime_id=?
      AND operation_state IN ('queued','dispatched','unknown') LIMIT 1`)
        .get(placement.incarnationId)
    )
      throw new ControlProductPreconditionError();
    const inconsistentRuntime = db.sqlite
      .prepare(`SELECT 1 FROM sandbox_runtime_records
      WHERE sandbox_runtime_id=? AND (sandbox_binding_ref<>? OR runtime_target_id<>? OR origin_physical_epoch<>?)`)
      .get(
        placement.incarnationId,
        original.sandboxBindingRef,
        original.runtimeTargetId,
        original.originPhysicalEpoch
      );
    if (inconsistentRuntime) throw new ControlProductPreconditionError();
    const bytes = authority.inspectDetachedBytes(storage);
    if (
      bytes &&
      (bytes.attachment !== null ||
        bytes.state === 'attached' ||
        bytes.storageRef !== storage.storageRef)
    )
      throw new ControlProductPreconditionError();
    const activeTargets = storage.targets.filter((target) => target.active);
    const idle =
      !!bytes &&
      bytes.state === 'available' &&
      bytes.layoutDigest === storage.layoutDigest &&
      bytes.scopeDigest === storage.scopeDigest &&
      activeTargets.length > 0 &&
      activeTargets.every((wanted) =>
        bytes.targets.some(
          (seen) =>
            seen.target === wanted.target && seen.volumeRef === wanted.volumeRef && seen.initialized
        )
      ) &&
      bytes.targets.length === activeTargets.length;
    const storageOutcome = idle
      ? ('available' as const)
      : bytes === undefined
        ? ('inspect_unreadable' as const)
        : ('lost' as const);
    const { requestId: stopRequestId, ...stopReceipt } = proof.stop;
    completeSandboxStopAtomicInTransaction(db.sqlite, {
      sandboxBindingRef: original.sandboxBindingRef,
      sandboxRuntimeId: placement.incarnationId,
      originPhysicalEpoch: original.originPhysicalEpoch,
      workspaceCleanupReadbackVerified: true,
      proofKind: stopReceipt.proofKind === 'exact' ? 'stopped_ack' : 'host_fence_or_watermark',
      ...(stopReceipt.proofKind === 'exact'
        ? {
            stopRequestId,
            receiptDigest: commandInputHash(stopReceipt),
            workspaceStopJournalVerified: true,
          }
        : {}),
      storageSettlement: {
        storageRef: storage.storageRef,
        expectedRevision: storage.revision,
        attachmentGeneration: storage.attachmentGeneration,
        outcome: storageOutcome,
        ...(idle
          ? {
              initializedTargets: activeTargets.map((target) => ({
                ...target,
                initialized: true,
              })),
            }
          : {}),
      },
      timestamp: observedAt,
    });
    // Principal proves the live pin; it is not part of the retained coverage receipt.
    const members = roster.rows.map(
      ({ state: _state, schema_version: _version, principal_id: _principal, ...member }) =>
        proof.membership ? { ...member, disposition: 'disposed' } : member
    );
    const receipt: StoredOriginal = {
      ...request,
      disposition: idle ? 'idle' : 'detached-unknown',
      releaseRevision: storage.revision + 1,
      ...(proof.membership
        ? {
            memberDigests: Object.fromEntries(
              members.map((member) => [member.participant_id, commandInputHash(member)])
            ),
          }
        : { memberDigest: commandInputHash(members[0]!) }),
    };
    const insert = db.sqlite.prepare(`INSERT INTO worker_retirement_coverage
      (retirement_ref, member_key, physical_key, record_json, schema_version) VALUES (?, ?, ?, ?, 1)`);
    insert.run(retirementKey, 'original', physicalKey, canonicalJsonText(receipt));
    for (const member of members)
      insert.run(
        retirementKey,
        `participant:${member.participant_id}`,
        physicalKey,
        canonicalJsonText(member)
      );
    const readback = readWorkerRetirementCoverage(db, request);
    if (!readback) throw new ControlProductPreconditionError();
    return { kind: 'covered' as const, ...readback };
  })();
}

function sealStoppedSandboxIngress(
  coreDb: CoreDb,
  owner: { sqlite: Database.Database },
  input: Extract<ControlHarnessLifecycleInput, { kind: 'sandbox.seal-stopped-ingress' }>
): void {
  const attempt = requireSchedulerExecutionAttempt(coreDb, input.attemptId);
  const anchor = getWorkerBackendSession(owner, input.attemptId);
  const creator = anchor && readNanoHostCreatorForSession(owner, anchor);
  const placement =
    creator && readNanoHostOriginalPlacement(owner, `worker_backend_sessions:${creator.attemptId}`);
  const stop = input.stop;
  if (
    attempt.phase !== 'closing' ||
    !attempt.backendId ||
    attempt.fenceRef !== input.fenceRef ||
    !anchor ||
    !creator ||
    !placement ||
    placement.attachment.kind !== 'attached' ||
    stop.state !== 'deleted' ||
    !stop.writerObservation ||
    stop.sandboxId !== placement.sandboxId ||
    stop.incarnationId !== placement.incarnationId ||
    stop.originPhysicalEpoch !== placement.originalEpoch ||
    stop.requestId !==
      createNanoHostEffectRequest(creator, creator.attemptId, 'sandbox.delete', {
        attemptId: creator.attemptId,
        sandboxId: placement.sandboxId,
      }).requestId
  )
    throw new ControlProductPreconditionError();

  const target = getNanoHostRuntimeTarget(owner, placement.targetId);
  const generation = readWorkspaceLifecycle(coreDb.sqlite, attempt.workspaceId)?.generation;
  if (
    generation == null ||
    anchor.launchId !== attempt.launchId ||
    anchor.threadId !== attempt.threadId ||
    anchor.turnId !== attempt.turnId ||
    anchor.sandboxBindingRef !== attempt.bindingRef ||
    anchor.packageSnapshotId !== attempt.inputRef
  )
    throw new ControlProductPreconditionError();
  const workspace = openAdmittedWorkspaceReadDb(coreDb.dataRoot, attempt.workspaceId);
  const { create, retained, noSend } = (() => {
    try {
      return workspace.sqlite
        .transaction(() => {
          const creatorAttempt = requireSchedulerExecutionAttempt(coreDb, creator.attemptId);
          const pin = readCreateOrReservationOccurrence(
            workspace,
            generation,
            creatorAttempt,
            placement
          );
          const occurrence = readCreateOccurrence(workspace, creatorAttempt);
          if (stop.proofKind === 'epoch-fenced') {
            const census = readOriginalNanoHostEffectCensus(workspace, attempt, creatorAttempt);
            if (
              !census ||
              census.create.requestId !== occurrence?.requestId ||
              census.create.storageRef !== stop.writerObservation?.storageRef ||
              census.create.generation !== stop.writerObservation.attachmentGeneration
            )
              throw new ControlProductPreconditionError();
          }
          return {
            create: pin.create?.requestId === occurrence?.requestId ? occurrence : null,
            retained: input.retainedReleaseProof
              ? readOriginalNanoHostRetirementProof(workspace, attempt)
              : null,
            noSend: input.noSendInspection
              ? readOriginalNanoHostInspectionNoSend(workspace, attempt, input.noSendInspection)
              : null,
          };
        })
        .deferred();
    } finally {
      workspace.sqlite.close();
    }
  })();
  const recorded = retained?.state === 'completed' ? retained.proof : undefined;
  if (
    input.noSendInspection &&
    (!recorded || noSend?.child.state !== 'cancelled' || noSend.wait.state !== 'cancelled')
  )
    throw new ControlProductPreconditionError();
  if (
    input.retainedReleaseProof &&
    (!recorded ||
      recorded.fenceRef !== input.fenceRef ||
      recorded.createRequestId !== create?.requestId ||
      recorded.placementDigest !== commandInputHash(creator.originalPlacement) ||
      recorded.claim.sandboxIncarnation !== placement.incarnationId ||
      recorded.claim.dbGeneration !== generation ||
      recorded.observer.targetId !== placement.targetId ||
      recorded.observer.identityId !== placement.hostId ||
      recorded.observer.deploymentId !== placement.deploymentId ||
      recorded.observer.connectionGeneration !== input.observingGeneration ||
      !isDeepStrictEqual(recorded.stop, stop))
  )
    throw new ControlProductPreconditionError();
  // A recorded exact Stop is not a new result. A later Epoch must independently
  // prove the original Epoch fenced before continuing the original owner's seal.
  const exactReplayFence =
    recorded &&
    stop.proofKind === 'exact' &&
    target?.ready &&
    target.physicalEpoch !== stop.originPhysicalEpoch &&
    target.freshEmpty &&
    target.predecessorFenced
      ? readAppliedNanoHostPhysicalEpochFence(
          coreDb,
          {
            deploymentId: placement.deploymentId,
            runtimeTargetId: placement.targetId,
            physicalEpoch: placement.originalEpoch,
            minimumGeneration: input.observingGeneration,
          },
          null,
          owner.sqlite
        )
      : null;
  if (
    !create ||
    readNanoHostCreateReservationState(create.original.control, create.original.carriage) !==
      'requested' ||
    !target?.ready ||
    !target.physicalEpoch ||
    target.identityId !== placement.hostId ||
    target.deploymentId !== placement.deploymentId ||
    (recorded &&
    target.connectionGeneration > input.observingGeneration &&
    stop.proofKind === 'epoch-fenced'
      ? target.physicalEpoch === stop.originPhysicalEpoch
      : (target.physicalEpoch !== stop.observingPhysicalEpoch &&
          (!exactReplayFence ||
            exactReplayFence.coveredGeneration >= target.connectionGeneration)) ||
        (recorded
          ? target.connectionGeneration < input.observingGeneration
          : target.connectionGeneration !== input.observingGeneration)) ||
    (stop.proofKind === 'epoch-fenced'
      ? !target.freshEmpty ||
        !target.predecessorFenced ||
        stop.observingPhysicalEpoch === stop.originPhysicalEpoch ||
        !readAppliedNanoHostPhysicalEpochFence(
          coreDb,
          {
            deploymentId: placement.deploymentId,
            runtimeTargetId: placement.targetId,
            physicalEpoch: placement.originalEpoch,
            minimumGeneration: create.connectionGeneration,
          },
          input.fenceRef,
          owner.sqlite
        )
      : stop.proofKind !== 'exact' ||
        stop.observingPhysicalEpoch !== stop.originPhysicalEpoch ||
        commandInputHash(stop) !== input.fenceRef)
  )
    throw new ControlProductPreconditionError();

  const { storageRef, attachmentGeneration } = placement.attachment;
  const binding = getWorkerStorageBinding(owner, { storageRef });
  if (
    !binding?.currentWorkSlotRef ||
    !['attached', 'unknown'].includes(binding.state) ||
    binding.workspaceId !== attempt.workspaceId ||
    binding.runtimeTargetId !== placement.targetId ||
    binding.deploymentId !== placement.deploymentId ||
    binding.currentSandboxBindingRef !== anchor.sandboxBindingRef ||
    binding.attachmentGeneration !== attachmentGeneration ||
    stop.writerObservation.storageRef !== storageRef ||
    stop.writerObservation.attachmentGeneration !== attachmentGeneration ||
    stop.writerObservation.scopeDigest !== binding.scopeDigest ||
    nonClosedSandboxAttempts(
      coreDb,
      attempt.backendId,
      { scope: attempt, snapshotId: anchor.packageSnapshotId },
      placement.targetId,
      placement.originalEpoch,
      placement.incarnationId,
      owner
    ).some((peer) => peer.attemptId !== attempt.attemptId)
  )
    throw new ControlProductPreconditionError();
  const frozen =
    recorded?.membership || creator.attemptId !== anchor.attemptId
      ? readRetirementMembers(owner, creator)
      : null;
  if (
    (creator.attemptId !== anchor.attemptId && !frozen) ||
    (recorded?.membership &&
      (!frozen ||
        !isDeepStrictEqual(frozen.membership, recorded.membership) ||
        !isDeepStrictEqual(frozen.claim, recorded.claim)))
  )
    throw new ControlProductPreconditionError();
  if (
    frozen &&
    !claimIdleSandboxDrainRecords(owner, placement.incarnationId, input.timestamp, true)
  )
    throw new ControlProductPreconditionError();
  sealRc2SandboxHarnessIngress(owner, {
    incarnationId: placement.incarnationId,
    workspaceId: attempt.workspaceId,
    dbGeneration: placement.dbGeneration,
    creatorAttemptId: creator.attemptId,
    launchId: creator.launchId,
    threadId: creator.threadId,
    turnId: creator.turnId,
    placementRef: `worker_backend_sessions:${creator.attemptId}`,
    storageRef,
    generation: attachmentGeneration,
    workSlotRef: binding.currentWorkSlotRef,
    ...(recorded ? { expectedClaim: recorded.claim } : {}),
    ...(frozen
      ? {
          frozenClaimedIds: frozen.rows
            .filter((member) => member.state === 'claimed')
            .map((member) => member.participant_id),
        }
      : {}),
    timestamp: input.timestamp,
  });
  if (input.noSendInspection && recorded) {
    const member = readOriginalWorkerRetirementMemberClaim(owner, anchor);
    if (!member) throw new ControlProductPreconditionError();
    expireNanoHostSealedInspectionSlot(owner, member, input.noSendInspection, input.timestamp);
  }
}

/** Disposes the original idle incarnation's claims after exact Delete consumption or fenced writer absence. */
function disposeIdleRetirementMembers(
  core: CoreDb,
  owner: NativeDb,
  input: Extract<ControlHarnessLifecycleInput, { kind: 'sandbox.dispose-idle-members' }>
): void {
  const attempt = requireSchedulerExecutionAttempt(core, input.attemptId);
  const anchor = getWorkerBackendSession(owner, input.attemptId);
  if (
    !anchor ||
    attempt.phase !== 'closed' ||
    attempt.bindingRef !== anchor.sandboxBindingRef ||
    attempt.inputRef !== anchor.packageSnapshotId ||
    attempt.launchId !== anchor.launchId ||
    attempt.workspaceId !== anchor.workspaceId ||
    attempt.threadId !== anchor.threadId ||
    attempt.turnId !== anchor.turnId
  )
    throw new ControlProductPreconditionError();
  const incarnationId = nanoHostIncarnationIdFromBackendSessionId(anchor.backendSessionId);
  const placement = readNanoHostOriginalPlacementForSandbox(owner, {
    workspaceId: anchor.workspaceId,
    sandboxBindingRef: anchor.sandboxBindingRef,
    runtimeTargetId: anchor.runtimeTargetId,
    originPhysicalEpoch: anchor.originPhysicalEpoch,
    incarnationId,
  });
  const creator = placement && readNanoHostCreatorForSession(owner, anchor);
  const storage =
    creator &&
    getWorkerStorageBindingForSandbox(owner, { sandboxBindingRef: creator.sandboxBindingRef });
  const target = getNanoHostRuntimeTarget(owner, anchor.runtimeTargetId);
  if (
    !placement ||
    !creator ||
    !storage ||
    storage.revision !== input.expectedRevision ||
    placement.attachment.kind !== 'attached' ||
    storage.storageRef !== placement.attachment.storageRef ||
    storage.attachmentGeneration !== placement.attachment.attachmentGeneration ||
    storage.workspaceId !== placement.workspaceId ||
    storage.runtimeTargetId !== placement.targetId ||
    storage.deploymentId !== placement.deploymentId ||
    !target ||
    target.identityId !== placement.hostId ||
    target.deploymentId !== placement.deploymentId ||
    readWorkspaceLifecycle(core.sqlite, anchor.workspaceId)?.generation !== placement.dbGeneration
  )
    throw new ControlProductPreconditionError();
  const qualified = input.priorEpoch;
  if (qualified) {
    // The qualified replacement is the physical proof; Core read the released writer first.
    const fence = readAppliedNanoHostPhysicalEpochFence(
      core,
      {
        deploymentId: placement.deploymentId,
        runtimeTargetId: placement.targetId,
        physicalEpoch: placement.originalEpoch,
        minimumGeneration: 1,
      },
      qualified.fenceRef,
      owner.sqlite
    );
    if (
      creator.attemptId !== anchor.attemptId ||
      !fence ||
      fence.coveredGeneration !== qualified.coveredGeneration ||
      fence.coveredGeneration >= qualified.observingGeneration ||
      !target.ready ||
      !target.freshEmpty ||
      !target.predecessorFenced ||
      target.connectionGeneration !== qualified.observingGeneration ||
      target.physicalEpoch === placement.originalEpoch
    )
      throw new ControlProductPreconditionError();
  } else if (
    target.physicalEpoch !== placement.originalEpoch ||
    !readConsumedIdleDelete(core, anchor, creator)
  )
    throw new ControlProductPreconditionError();
  const roster = readRetirementMembers(owner, creator);
  if (!roster) {
    if (
      owner.sqlite
        .prepare('SELECT 1 FROM sandbox_participants WHERE sandbox_incarnation=? LIMIT 1')
        .get(incarnationId)
    )
      throw new ControlProductPreconditionError();
  } else {
    if (
      roster.rows.some(
        (member) => requireSchedulerExecutionAttempt(core, member.attempt_id).phase !== 'closed'
      )
    )
      throw new ControlProductPreconditionError();
    if (!qualified) {
      const timestamp = new Date().toISOString();
      const { claimed, retained } = idleRetirementMemberIds(roster.rows);
      transitionNanoHostParticipantClaims(owner, incarnationId, claimed, 'seal', timestamp);
      transitionNanoHostParticipantClaims(owner, incarnationId, retained, 'dispose', timestamp);
      return;
    }
  }
  if (!qualified) return;
  // S13: member disposal (J1/J2), Volume V2 release, and Stopped retention commit atomically.
  completeSandboxStopAtomicInTransaction(owner.sqlite, {
    sandboxRuntimeId: incarnationId,
    sandboxBindingRef: anchor.sandboxBindingRef,
    workspaceCleanupReadbackVerified: true,
    proofKind: 'host_fence_or_watermark',
    storageSettlement: {
      storageRef: storage.storageRef,
      expectedRevision: storage.revision,
      attachmentGeneration: storage.attachmentGeneration,
      outcome: 'available',
    },
    timestamp: new Date().toISOString(),
  });
}

/** Decides the original S5 join with the Native writer and its pinned read-only Core peer. */
export function applyOriginalNanoHostRetirement(
  core: CoreDb,
  owner: NativeDb,
  input:
    | Extract<
        ControlHarnessLifecycleInput,
        {
          kind:
            | 'worker-retirement.cover'
            | 'sandbox.seal-stopped-ingress'
            | 'sandbox.dispose-idle-members';
        }
      >
    | {
        readonly kind: 'sandbox.read-held-release';
        readonly workspace: WorkspaceDb;
        readonly sessions: readonly WorkerBackendSessionRecord[];
        readonly proof: Omit<
          NonNullable<
            Extract<ControlHarnessLifecycleInput, { kind: 'sandbox.remove-by-binding' }>['proof']
          >,
          'workspaceCleanupReceipts'
        >;
      }
): null | false | { readonly storageOutcome?: 'available' | 'lost' | 'inspect_unreadable' } {
  assertControlProductWriter(owner.sqlite);
  switch (input.kind) {
    case 'sandbox.read-held-release': {
      const native = owner;
      const { sqlite } = owner;
      const { sessions, proof, workspace } = input;
      const session = sessions[0];
      const creator = session && readNanoHostCreatorForSession(native, session);
      const host = proof.hostDeleteReceipt;
      const placement = creator?.originalPlacement;
      if (
        !creator ||
        !placement ||
        placement.incarnationId !== host.incarnationId ||
        placement.originalEpoch !== host.originPhysicalEpoch
      )
        return false;
      const attempts = indexRetirementSessions(sessions);
      if (!readRetirementMembers(owner, creator, attempts)) return false;
      const { covered, original } = readHeldRetirementStop(
        {
          core,
          workspace,
          sessions,
          creator,
          placement,
          proofKind: host.proofKind,
          qualifiedFenceRef: proof.qualifiedFenceRef,
        },
        {
          requireAttempt: requireSchedulerExecutionAttempt,
          readRetirementProof: readOriginalNanoHostRetirementProof,
          readConsumedDelete: readConsumedIdleDelete,
          hashPlacement: commandInputHash,
        }
      );
      if (
        !original ||
        !isDeepStrictEqual(original.result, host) ||
        original.observer.targetId !== placement.targetId ||
        original.observer.deploymentId !== placement.deploymentId ||
        original.observer.identityId !== placement.hostId ||
        ('physicalEpoch' in original.observer &&
          original.observer.physicalEpoch !== host.observingPhysicalEpoch)
      )
        return false;
      if (covered) {
        const create = readCreateOccurrence(
          workspace,
          requireSchedulerExecutionAttempt(core, creator.attemptId)
        );
        const fence =
          create &&
          readAppliedNanoHostPhysicalEpochFence(
            core,
            {
              deploymentId: placement.deploymentId,
              runtimeTargetId: placement.targetId,
              physicalEpoch: placement.originalEpoch,
              minimumGeneration: create.connectionGeneration,
            },
            covered.proof.fenceRef,
            sqlite
          );
        if (
          !fence ||
          covered.proof.createRequestId !== create?.requestId ||
          fence.fencedByEpoch !== host.observingPhysicalEpoch ||
          host.observingPhysicalEpoch === host.originPhysicalEpoch
        )
          return false;
      }
      if (placement.attachment.kind === 'compute-only') return {};
      const binding = getWorkerStorageBinding(native, placement.attachment);
      if (
        !binding ||
        binding.currentSandboxBindingRef !== creator.sandboxBindingRef ||
        binding.attachmentGeneration !== placement.attachment.attachmentGeneration ||
        binding.workspaceId !== creator.workspaceId ||
        !['attached', 'unknown'].includes(binding.state)
      )
        return false;
      if (covered)
        return binding.state === 'attached'
          ? { storageOutcome: 'inspect_unreadable' as const }
          : false;
      const inspection =
        proof.storageInspectionRequestId &&
        readRetirementInspectionIntent(core, proof.storageInspectionRequestId);
      if (!inspection) return false;
      const { intent } = inspection;
      if (
        !host.writerObservation ||
        intent.incarnationId !== host.incarnationId ||
        intent.detachedStopDigest !==
          detachedRetirementStopDigest({
            stop: host,
            observer: original.observer,
          }) ||
        intent.workspaceId !== binding.workspaceId ||
        intent.storageRef !== binding.storageRef ||
        intent.attachmentGeneration !== binding.attachmentGeneration ||
        intent.revision !== binding.revision ||
        intent.scopeDigest !== binding.scopeDigest ||
        intent.layoutDigest !== binding.layoutDigest
      )
        return false;
      const observed = readRetirementInspectionReceipt(core, inspection)?.result;
      if (!observed || 'failureCode' in observed) return false;
      if (observed.storageRef !== binding.storageRef || observed.attachment !== null) return false;
      if (observed.state === 'missing') return { storageOutcome: 'lost' as const };
      if (
        observed.state !== 'available' ||
        observed.scopeDigest !== binding.scopeDigest ||
        observed.layoutDigest !== binding.layoutDigest ||
        !matchesDetachedRetirementTargets(binding.targets, observed.targets)
      )
        return false;
      return { storageOutcome: 'available' as const };
    }
    case 'sandbox.dispose-idle-members':
      owner.sqlite.transaction(disposeIdleRetirementMembers)(core, owner, input);
      return null;
    case 'worker-retirement.cover': {
      const read = () =>
        readWorkerRetirementCoverRequest(
          core,
          input.attemptId,
          input.expectedRevision,
          owner.sqlite
        );
      const request = read();
      if (!request || commandInputHash(request) !== input.requestDigest)
        throw new ControlProductPreconditionError();
      applyWorkerRetirementCoverage(
        owner,
        request,
        {
          verifyRelease: (kind) => {
            if (!isDeepStrictEqual(read(), request)) throw new ControlProductPreconditionError();
            if (kind === 'replay') return undefined;
            if (
              request.proof.stop.proofKind === 'exact' &&
              !hasExactRetirementOccurrence(core, owner.sqlite, request.proof)
            )
              throw new ControlProductPreconditionError();
            const attempt = requireSchedulerExecutionAttempt(core, input.attemptId);
            const session = getWorkerBackendSession(owner, attempt.attemptId);
            const idle =
              attempt.phase === 'closing'
                ? null
                : readIdleDeleteAuthority(core, owner, attempt.attemptId);
            if (
              (attempt.phase !== 'closing' && !idle) ||
              !attempt.backendId ||
              !session ||
              nonClosedSandboxAttempts(
                core,
                attempt.backendId,
                { scope: attempt, snapshotId: session.packageSnapshotId },
                session.runtimeTargetId,
                session.originPhysicalEpoch,
                request.proof.stop.incarnationId,
                owner
              ).some((peer) => peer.attemptId !== attempt.attemptId)
            )
              throw new ControlProductPreconditionError();
            return idle ? 'idle' : 'closing';
          },
          inspectDetachedBytes: (storage) => {
            const requestId = workerEnvironmentEffectRequestId(
              request.proof.stop.incarnationId,
              'storage.inspect'
            );
            const original = readRetirementInspectionIntent(core, requestId);
            if (!original) return undefined;
            const { intent, root, step } = original;
            if (
              step.state !== 'completed' ||
              root.phase !== 'closed' ||
              intent.incarnationId !== request.proof.stop.incarnationId ||
              intent.detachedStopDigest !== detachedRetirementStopDigest(request.proof) ||
              intent.revision !== storage.revision ||
              intent.storageRef !== storage.storageRef ||
              intent.attachmentGeneration !== storage.attachmentGeneration ||
              intent.scopeDigest !== storage.scopeDigest ||
              intent.layoutDigest !== storage.layoutDigest ||
              !isDeepStrictEqual(
                intent.targets,
                storage.targets
                  .filter((entry) => entry.active)
                  .map(({ target, volumeRef }) => ({ target, volumeRef }))
              )
            )
              return undefined;
            const receipt = readRetirementInspectionReceipt(core, original);
            if (receipt && 'storageRef' in receipt.result) return receipt.result;
            return undefined;
          },
        },
        input.timestamp
      );
      return null;
    }
    case 'sandbox.seal-stopped-ingress':
      owner.sqlite.transaction(sealStoppedSandboxIngress)(core, owner, input);
      return null;
  }
}

/**
 * W8 product readback for Core journal executions, steps, receipts, and Sandbox allocation keys.
 * Returns `committed`, `input-conflict`, `proved-not-committed` (only when `writerRealEndObserved`
 * is true on complete history), or `still-unknown`.
 */
export function readbackCoreJournalByOriginalKey(
  coreDb: Pick<CoreDb, 'sqlite'>,
  originalKey: CoreWriteOriginalKey,
  options?: {
    readonly inputDigest?: string | undefined;
    readonly expectedDigest?: string | undefined;
    readonly frozenCommand?: unknown;
    readonly writerRealEndObserved?: boolean | undefined;
  }
): CoreWriteReadbackEvidence {
  const reportDigest = options?.expectedDigest ?? options?.inputDigest ?? '';
  if (originalKey.kind === 'business-key' && originalKey.key.startsWith('sandbox-allocation:')) {
    return readbackSandboxAllocationByOriginalKey(coreDb as CoreDb, originalKey, {
      inputDigest: options?.inputDigest,
      expectedSpecDigest: options?.expectedDigest,
      frozenCommand: options?.frozenCommand,
      writerRealEndObserved: options?.writerRealEndObserved,
    });
  }

  if (originalKey.kind === 'execution-step') {
    const colon = originalKey.key.indexOf(':');
    const hasScopedStep = colon > 0 && originalKey.scope.length > 0;
    const executionId = hasScopedStep ? originalKey.key.slice(0, colon) : originalKey.key;
    const stepId = hasScopedStep ? originalKey.key.slice(colon + 1) : null;
    const row = (
      stepId !== null
        ? coreDb.sqlite
            .prepare(
              `SELECT s.step_id AS stepId, s.state, s.control_json AS controlJson, e.revision
               FROM control_execution_steps s
               JOIN control_executions e ON e.id = s.execution_id
               WHERE s.execution_id = ? AND s.step_id = ?`
            )
            .get(executionId, stepId)
        : coreDb.sqlite
            .prepare(
              `SELECT s.step_id AS stepId, s.state, s.control_json AS controlJson, e.revision
               FROM control_executions e
               LEFT JOIN control_execution_steps s ON s.execution_id = e.id
               WHERE e.id = ?
               LIMIT 1`
            )
            .get(executionId)
    ) as
      | {
          stepId: string | null;
          state: string | null;
          controlJson: string | null;
          revision: number;
        }
      | undefined;
    if (row) {
      if (options?.expectedDigest !== undefined && row.controlJson) {
        const control = JSON.parse(row.controlJson) as { readonly fingerprint?: unknown };
        if (
          typeof control.fingerprint === 'string' &&
          control.fingerprint !== options.expectedDigest
        ) {
          return {
            kind: 'input-conflict',
            originalKey,
            expectedDigest: options.expectedDigest,
            observedDigest: control.fingerprint,
          };
        }
      }
      return {
        kind: 'committed',
        originalKey,
        inputDigest: reportDigest,
        historyComplete: true,
        revision: row.revision,
        receiptRef: row.stepId ? `${executionId}:${row.stepId}` : executionId,
        stages: [{ stage: 'outer-core-sql', disposition: 'committed', originalKey }],
      };
    }
    return options?.writerRealEndObserved === true
      ? {
          kind: 'proved-not-committed',
          originalKey,
          inputDigest: reportDigest,
          historyComplete: true,
        }
      : { kind: 'still-unknown', originalKey, reason: 'worker-alive' };
  }

  if (originalKey.kind === 'receipt' || originalKey.kind === 'business-key') {
    const row = coreDb.sqlite
      .prepare(
        `SELECT e.id, e.revision, s.step_id AS stepId, s.control_json AS controlJson
         FROM control_executions e
         LEFT JOIN control_execution_steps s ON s.execution_id = e.id
         WHERE e.id = ? OR e.work_id = ?
         ORDER BY s.step_id ASC
         LIMIT 1`
      )
      .get(originalKey.key, originalKey.key) as
      | { id: string; revision: number; stepId: string | null; controlJson: string | null }
      | undefined;
    if (row) {
      if (options?.expectedDigest !== undefined && row.controlJson) {
        const control = JSON.parse(row.controlJson) as {
          readonly fingerprint?: unknown;
          readonly outputRefs?: unknown;
        };
        const matchesFingerprint =
          typeof control.fingerprint === 'string' && control.fingerprint === options.expectedDigest;
        const matchesOutputRef =
          Array.isArray(control.outputRefs) && control.outputRefs.includes(options.expectedDigest);
        if (typeof control.fingerprint === 'string' && !matchesFingerprint && !matchesOutputRef) {
          return {
            kind: 'input-conflict',
            originalKey,
            expectedDigest: options.expectedDigest,
            observedDigest: control.fingerprint,
          };
        }
      }
      return {
        kind: 'committed',
        originalKey,
        inputDigest: reportDigest,
        historyComplete: true,
        revision: row.revision,
        receiptRef: row.stepId ? `${row.id}:${row.stepId}` : row.id,
        stages: [{ stage: 'outer-core-sql', disposition: 'committed', originalKey }],
      };
    }
    return options?.writerRealEndObserved === true
      ? {
          kind: 'proved-not-committed',
          originalKey,
          inputDigest: reportDigest,
          historyComplete: true,
        }
      : { kind: 'still-unknown', originalKey, reason: 'worker-alive' };
  }

  return {
    kind: 'still-unknown',
    originalKey,
    reason: 'incomplete-history',
  };
}
