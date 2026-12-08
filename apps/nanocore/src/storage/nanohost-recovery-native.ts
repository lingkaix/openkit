import { timingSafeEqual } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import { canonicalJsonText, isEntityId, readRetainedV1 } from '@openkit/protocol';
import type Database from 'better-sqlite3';
import type { z } from 'zod';
import {
  isSchedulerExecutionBusyRefusal,
  listSchedulerExecutionAttemptsByTurnId,
  requireSchedulerExecutionAttempt,
  type SchedulerExecutionAttemptRecord,
} from '../runtime/execution-attempt-records.js';
import {
  readExecutionJournalInvocation,
  readExecutionJournalLinkedInspections,
  readExecutionJournalRoot,
  readKernelSchedulerGrantInDb,
  readUnusedWorkerTurnJournal,
  WORKSPACE_WORKER_TURN_EXECUTION_DEFINITION,
} from '../runtime/execution-journal.js';
import {
  NANO_HOST_HEARTBEAT_BUDGET_MS,
  nanoHostStartupDeadline,
} from '../runtime/nanohost-attempt-clocks.js';
import type { NanoHostExecutionAttemptRecord } from '../runtime/nanohost-attempt-records.js';
import type { NanoHostClaimedCleanupResult } from '../runtime/nanohost-cleanup-continuation.js';
import {
  readCreateOccurrence,
  readCreateSettlementDecision,
} from '../runtime/nanohost-create-journal.js';
import {
  createNanoHostEffectRequest,
  createNanoHostInitialImageRequest,
  nanoHostSandboxIdFromBackendSessionId,
} from '../runtime/nanohost-effect-identity.js';
import {
  getNanoHostRuntimeTarget,
  type NanoHostRuntimeTargetRecord,
} from '../runtime/nanohost-runtime-target-records.js';
import {
  bindNanoHostWorkerRoutes,
  compareAndSetWorkerBackendRecovery,
  compareAndSetWorkerBackendUpdatedAt,
  getWorkerBackendSession,
  getWorkerBackendSessionByPackage,
  markWorkerBackendWorkspaceHandoffComplete,
  type NanoHostSubmissionPlacement,
  readNanoHostSubmissionPlacement,
  readNanoHostWorkerLease,
  transitionWorkerBackendSessionState,
  type WorkerBackendSessionRecord,
  workerBackendLineageFromRuntimeImage,
  writeWorkerBackendCleanupRecovery,
} from '../runtime/worker-backend-session-records.js';
import {
  getWorkerStorageBinding,
  getWorkerStorageBindingForSandbox,
} from '../runtime/worker-storage-binding-records.js';
import { requireSchedulerExecutionAttemptAdmissionContext } from '../scheduler-records.js';
import type { ExecutionGrant } from './control-kernel-port.js';
import { commandInputHash } from './control-store-input.js';
import {
  assertControlProductWriter,
  ControlProductPreconditionError,
} from './control-store-product-records.js';
import type { ControlNanoHostOrphanRetirementInput } from './core-journal-codecs.js';
import type { CoreDb, WorkspaceDb } from './db.js';
import { ServerOwnerAdmissionError } from './migrate.js';
import {
  type NanoHostCleanupOccurrence,
  NanoHostCleanupOccurrenceSchema,
  type NanoHostCleanupOnlyRecovery,
  NanoHostCleanupOnlyRecoverySchema,
  type NanoHostHarnessCloseProofSchema,
  type NanoHostUnenqueuedTurnStart,
  NanoHostWorkerRecoveryState,
  type NanoHostWorkerRetirementCovered,
  type NanoHostWorkspaceCleanupProof,
  nanoHostPhysicalCleanupFenceRef,
  type nanoHostPhysicalCleanupSchema,
  nanoHostRecoveryClockSchema,
} from './nanohost-recovery-codecs.js';
import {
  listBackendWorkspaceHandles,
  listWorkspaceMaterializationRecords,
} from './workspace-handoff-read.js';

/** Selects the durable backend and Sandbox used by the original bridge cleanup. */
export function readNanoHostCleanupBackend(
  owner: { readonly sqlite: Database.Database },
  packageSnapshotId: string,
  incarnationId: string,
  includeBridge = true
) {
  const anchor = getWorkerBackendSessionByPackage(owner, packageSnapshotId);
  const sandbox = owner.sqlite
    .prepare(`SELECT s.sandbox_binding_ref AS sandboxBindingRef,
      s.sandbox_runtime_id AS sandboxRuntimeId, s.sandbox_compatibility_key AS sandboxCompatibilityKey,
      s.runtime_target_id AS runtimeTargetId, t.deployment_id AS deploymentId,
      s.lifecycle_state AS lifecycleState, s.health_state AS healthState,
      s.drain_state AS drainState, s.cleanup_state AS cleanupState,
      s.origin_physical_epoch AS originPhysicalEpoch, s.updated_at AS updatedAt
    FROM sandbox_runtime_records s
    LEFT JOIN nanohost_runtime_targets t ON t.target_id = s.runtime_target_id
    WHERE s.sandbox_runtime_id = ?`)
    .get(incarnationId) as
    | {
        cleanupState: string;
        deploymentId: string | null;
        drainState: string;
        healthState: string;
        lifecycleState: string;
        originPhysicalEpoch: string;
        runtimeTargetId: string;
        sandboxBindingRef: string;
        sandboxCompatibilityKey: string;
        sandboxRuntimeId: string;
        updatedAt: string;
      }
    | undefined;
  return {
    anchor,
    sandbox: sandbox ?? null,
    bridge: Boolean(
      includeBridge &&
        sandbox &&
        getWorkerStorageBindingForSandbox(owner, { sandboxBindingRef: sandbox.sandboxBindingRef })
    ),
  };
}

/** Reads the exact unused preparation and keeps unresolved prior claims inspectable. */
export function readNanoHostCleanupOnly(
  sqlite: Database.Database,
  attempt: SchedulerExecutionAttemptRecord
) {
  const session = getWorkerBackendSession({ sqlite }, attempt.attemptId);
  const row = sqlite
    .prepare(`SELECT worker_recovery_json AS proof,
    worker_route_binding_json AS route FROM worker_backend_sessions WHERE attempt_id=?`)
    .get(attempt.attemptId) as
    | { readonly proof: string | null; readonly route: string | null }
    | undefined;
  if (
    !session ||
    !row ||
    row.route !== null ||
    attempt.backendId !== 'nanohost' ||
    (attempt.disposition === 'accepted' && (attempt.deadline !== null || !attempt.operationId)) ||
    session.workspaceId !== attempt.workspaceId ||
    session.threadId !== attempt.threadId ||
    session.turnId !== attempt.turnId ||
    session.agentSessionId !== attempt.agentSessionId ||
    session.packageSnapshotId !== attempt.inputRef ||
    session.sandboxBindingRef !== attempt.bindingRef ||
    ![
      'materializing',
      'materialized',
      'cleanup-pending',
      'cleanup-failed',
      'physical-cleaned',
      'cleaned',
    ].includes(session.state) ||
    (attempt.phase === 'closed' &&
      (attempt.operationId === null
        ? attempt.deadline !== null ||
          !['turn-start-failed', 'restart-before-effects'].includes(attempt.terminalCause ?? '')
        : session.state !== 'cleaned' || (attempt.deadline !== null && !attempt.fenceRef))) ||
    (attempt.phase !== 'closed' && (attempt.phase !== 'closing' || !attempt.operationId)) ||
    sqlite
      .prepare(`SELECT 1 FROM worker_control_records WHERE turn_id=? AND package_snapshot_id=?
      UNION ALL SELECT 1 FROM worker_control_sequence_fingerprints WHERE turn_id=? AND package_snapshot_id=? LIMIT 1`)
      .get(attempt.turnId, attempt.inputRef, attempt.turnId, attempt.inputRef) ||
    sqlite
      .prepare(
        `SELECT 1 FROM agent_session_runtime_bindings WHERE current_attempt_id=? OR current_turn_id=? LIMIT 1`
      )
      .get(attempt.attemptId, attempt.turnId)
  )
    return null;
  const proof = row.proof
    ? NanoHostCleanupOnlyRecoverySchema.safeParse(JSON.parse(row.proof))
    : null;
  if (proof && !proof.success) return null;
  return { session, proof: proof?.data ?? null };
}

/** Selects the original Create for the same admitted preparation and its retained package. */
export function readNanoHostPreparationCreate(
  workspace: WorkspaceDb,
  attempt: SchedulerExecutionAttemptRecord,
  session: WorkerBackendSessionRecord,
  target: Pick<NanoHostRuntimeTargetRecord, 'identityId' | 'targetId' | 'deploymentId'>,
  readPackage: () => AgentEnvironmentPackage | undefined
) {
  const create = readCreateOccurrence(workspace, attempt);
  if (
    !create ||
    create.identityId !== target.identityId ||
    create.targetId !== target.targetId ||
    session.workspaceId !== attempt.workspaceId ||
    session.threadId !== attempt.threadId ||
    session.turnId !== attempt.turnId ||
    session.agentSessionId !== attempt.agentSessionId ||
    session.sandboxBindingRef !== attempt.bindingRef ||
    session.packageSnapshotId !== create.packageSnapshotId ||
    session.deploymentId !== target.deploymentId ||
    session.runtimeTargetId !== target.targetId ||
    session.originPhysicalEpoch !== create.originPhysicalEpoch
  )
    return null;
  const pkg = attempt.deadline === null ? readPackage() : undefined;
  const laterEffect = workspace.sqlite
    .prepare(`SELECT 1 FROM control_execution_steps
      WHERE execution_id=? AND ordinal > ?
        AND json_extract(control_json,'$.attemptId')=?
        AND json_extract(control_json,'$.kind')<>'consume-receipt'
        AND json_extract(invocation_json,'$.carriage.operation') IN ('sandbox.create','bridge.open','sandbox.delete')
      LIMIT 1`)
    .get(create.original.ref.execution.executionId, create.ordinal, attempt.attemptId);
  const preGrant =
    !!pkg &&
    attempt.deadline === null &&
    !laterEffect &&
    (attempt.operationId === null ||
      createNanoHostInitialImageRequest(session, attempt.attemptId, pkg).requestId ===
        attempt.operationId);
  return { create, anchor: session, preGrant };
}

/** Proves local retirement or its readback without deriving physical absence from a closed attempt. */
export function readRestartUnusedNanoHostPreparation(
  core: CoreDb,
  sqlite: Database.Database,
  workspace: WorkspaceDb,
  pkg: AgentEnvironmentPackage,
  attempt: SchedulerExecutionAttemptRecord
) {
  if (
    attempt.phase !== 'closed' ||
    attempt.disposition !== 'not_accepted' ||
    attempt.terminalCause !== 'restart-before-effects' ||
    attempt.operationId !== null ||
    attempt.deadline !== null ||
    attempt.fenceRef !== null ||
    attempt.outcomeRef !== null ||
    workspace.workspaceId !== attempt.workspaceId ||
    core.sqlite.prepare('SELECT 1 FROM control_executions WHERE id=?').get(attempt.attemptId)
  )
    return;
  const original = readNanoHostCleanupOnly(sqlite, attempt);
  if (!original || original.proof) return;
  const { session } = original;
  const target = getNanoHostRuntimeTarget({ sqlite }, session.runtimeTargetId);
  const admission = requireSchedulerExecutionAttemptAdmissionContext(core, attempt.attemptId);
  const journal = readUnusedWorkerTurnJournal(workspace, attempt, pkg);
  const { kind: _kind, ...expectedBackendLineage } = workerBackendLineageFromRuntimeImage(
    pkg.runtime.image,
    pkg.runtime.environment?.imageDigest
  );
  if (
    !target ||
    target.deploymentId !== session.deploymentId ||
    admission.status !== 'admitted' ||
    admission.requestedAgentId !== pkg.agent.agentId ||
    (admission.requestId ?? null) !== pkg.scope.requestId ||
    !isDeepStrictEqual(admission.triggerActor, pkg.scope.triggerActor) ||
    pkg.snapshotId !== session.packageSnapshotId ||
    pkg.scope.workspaceId !== session.workspaceId ||
    pkg.scope.threadId !== session.threadId ||
    pkg.scope.turnId !== session.turnId ||
    pkg.scope.agentSessionId !== session.agentSessionId ||
    pkg.backend.preferred !== session.backendKind ||
    !isDeepStrictEqual(session.backendLineage, expectedBackendLineage) ||
    !journal ||
    journal.materialize.control.target?.targetId !== target.targetId ||
    session.workspaceHandoffState !== 'pending' ||
    (session.state === 'materializing'
      ? !journal.untouched || session.physicalCleanedAt !== null
      : session.state !== 'cleaned' || !session.physicalCleanedAt) ||
    core.sqlite
      .prepare(`SELECT 1 FROM scheduler_execution_attempts
        WHERE attempt_id<>? AND phase<>'closed'
          AND (turn_id=? OR agent_session_id=? OR binding_ref=?) LIMIT 1`)
      .get(attempt.attemptId, session.turnId, session.agentSessionId, session.sandboxBindingRef) ||
    core.sqlite
      .prepare(
        'SELECT 1 FROM scheduler_admission_entries WHERE turn_id=? AND queue_entry_id<>? LIMIT 1'
      )
      .get(session.turnId, attempt.queueEntryId) ||
    sqlite
      .prepare(`SELECT 1 FROM worker_control_records WHERE turn_id=? OR package_snapshot_id=?
      UNION ALL SELECT 1 FROM worker_control_rejected_evidence WHERE turn_id=? OR package_snapshot_id=?
      UNION ALL SELECT 1 FROM worker_control_sequence_fingerprints WHERE turn_id=? OR package_snapshot_id=? LIMIT 1`)
      .get(
        session.turnId,
        session.packageSnapshotId,
        session.turnId,
        session.packageSnapshotId,
        session.turnId,
        session.packageSnapshotId
      ) ||
    listBackendWorkspaceHandles(workspace, session.workspaceId).some(
      (row) => row.packageSnapshotId === pkg.snapshotId
    ) ||
    listWorkspaceMaterializationRecords(workspace, session.workspaceId).some(
      (row) => row.packageSnapshotId === pkg.snapshotId
    )
  )
    return;
  const siblings = listSchedulerExecutionAttemptsByTurnId(core, session.turnId);
  const attemptIndex = siblings.findIndex((row) => row.attemptId === attempt.attemptId);
  const readSubmittedSibling = core.sqlite.prepare('SELECT 1 FROM control_executions WHERE id=?');
  const readSiblingBinding = sqlite.prepare(`SELECT 1 FROM agent_session_runtime_bindings
    WHERE current_attempt_id=? OR agent_session_id=? LIMIT 1`);
  if (
    siblings.some(
      (sibling, index) =>
        sibling.attemptId !== attempt.attemptId &&
        (!isSchedulerExecutionBusyRefusal(sibling) ||
          index >= attemptIndex ||
          sibling.createdAt > attempt.createdAt ||
          sibling.deadline !== null ||
          sibling.outcomeRef !== null ||
          sibling.fenceRef !== null ||
          readSubmittedSibling.get(sibling.attemptId) ||
          getWorkerBackendSession({ sqlite }, sibling.attemptId) ||
          readSiblingBinding.get(sibling.attemptId, sibling.agentSessionId))
    )
  )
    return;
  // Workspace ordering already excludes incoming image and storage effects. Verify retained
  // occupants independently, because a reservation under the same Session could still conflict.
  const residents = sqlite
    .prepare(`SELECT b.workspace_id AS workspaceId, b.thread_id AS threadId,
      s.sandbox_runtime_id AS sandboxRuntimeId, s.sandbox_binding_ref AS bindingRef,
      s.runtime_target_id AS targetId, s.origin_physical_epoch AS originPhysicalEpoch
    FROM agent_session_runtime_bindings b
    JOIN harness_instance_records h ON h.harness_instance_id=b.harness_instance_id
    JOIN sandbox_runtime_records s ON s.sandbox_runtime_id=h.sandbox_runtime_id
    WHERE b.agent_session_id=? AND b.current_attempt_id IS NULL AND b.current_turn_id IS NULL
      AND b.lifecycle_state='open' AND h.active_turn_count=0 LIMIT 2`)
    .all(session.agentSessionId) as {
    workspaceId: string;
    threadId: string;
    sandboxRuntimeId: string;
    bindingRef: string;
    targetId: string;
    originPhysicalEpoch: string;
  }[];
  const resident = residents[0];
  if (residents.length > 1) return;
  const predecessor =
    resident &&
    (sqlite
      .prepare(`SELECT attempt_id AS id FROM worker_backend_sessions
    WHERE sandbox_binding_ref=? AND workspace_id=? AND thread_id=? AND agent_session_id=?
      AND runtime_target_id=? AND deployment_id=? AND origin_physical_epoch=? AND state='cleaned' LIMIT 2`)
      .all(
        resident.bindingRef,
        session.workspaceId,
        session.threadId,
        session.agentSessionId,
        session.runtimeTargetId,
        session.deploymentId,
        session.originPhysicalEpoch
      ) as { id: string }[] | undefined);
  if (
    resident &&
    (resident.workspaceId !== session.workspaceId ||
      resident.threadId !== session.threadId ||
      resident.targetId !== session.runtimeTargetId ||
      resident.originPhysicalEpoch !== session.originPhysicalEpoch ||
      predecessor?.length !== 1 ||
      requireSchedulerExecutionAttempt(core, predecessor[0]!.id).phase !== 'closed')
  )
    return;
  const sharesVerifiedResidentBinding = Boolean(
    resident && session.sandboxBindingRef === resident.bindingRef
  );
  if (sharesVerifiedResidentBinding) {
    if (
      sqlite
        .prepare(`SELECT 1 FROM sandbox_runtime_records WHERE sandbox_binding_ref=? AND sandbox_runtime_id<>?
        UNION ALL SELECT 1 FROM worker_backend_sessions WHERE sandbox_binding_ref=? AND attempt_id<>? AND attempt_id<>?
        UNION ALL SELECT 1 FROM worker_storage_bindings WHERE current_sandbox_binding_ref=?
          AND (current_agent_session_id IS NOT ? OR state<>'attached') LIMIT 1`)
        .get(
          session.sandboxBindingRef,
          resident!.sandboxRuntimeId,
          session.sandboxBindingRef,
          session.attemptId,
          predecessor![0]!.id,
          session.sandboxBindingRef,
          session.agentSessionId
        )
    )
      return;
  } else if (
    sqlite
      .prepare(`SELECT 1 FROM sandbox_runtime_records WHERE sandbox_binding_ref=?
      UNION ALL SELECT 1 FROM worker_backend_sessions WHERE sandbox_binding_ref=? AND attempt_id<>?
      UNION ALL SELECT 1 FROM worker_storage_bindings WHERE current_sandbox_binding_ref=? LIMIT 1`)
      .get(
        session.sandboxBindingRef,
        session.sandboxBindingRef,
        session.attemptId,
        session.sandboxBindingRef
      )
  )
    return;
  if (
    sqlite
      .prepare(`SELECT 1 FROM agent_session_runtime_bindings
      WHERE current_attempt_id=? OR current_turn_id=? OR (?=0 AND agent_session_id=?) LIMIT 1`)
      .get(session.attemptId, session.turnId, residents.length, session.agentSessionId) ||
    sqlite
      .prepare(`SELECT 1 FROM worker_storage_bindings WHERE current_agent_session_id=?
      AND (state<>'attached' OR current_sandbox_binding_ref IS NULL OR current_sandbox_binding_ref IS NOT ?) LIMIT 1`)
      .get(session.agentSessionId, resident?.bindingRef ?? null)
  )
    return;
  return { ...original, target };
}

/**
 * Selects the original preparation from its retained Workspace occurrence and Native placement.
 * Committed-release inspection uses the original create after Core proves the release receipt.
 */
export function readNanoHostPreparationOccurrence(
  workspace: WorkspaceDb,
  sqlite: Database.Database,
  pkg: AgentEnvironmentPackage,
  attempt: SchedulerExecutionAttemptRecord,
  session: WorkerBackendSessionRecord,
  target: NanoHostRuntimeTargetRecord,
  cleanup: ReturnType<typeof readNanoHostCleanupOnly>,
  attachmentCheck:
    | 'current'
    | 'committed-release'
    | 'revoked-before-submit'
    | 'restart-before-submit' = 'current'
): 'image' | 'sandbox-create' | 'create-failed' | undefined {
  if (attempt.deadline !== null || !attempt.operationId) return;
  if (
    createNanoHostInitialImageRequest(session, attempt.attemptId, pkg).requestId ===
    attempt.operationId
  )
    return attachmentCheck === 'restart-before-submit' ? undefined : 'image';
  const create = readCreateOccurrence(workspace, attempt);
  if (!create) return;
  const { original } = create;
  const advanced = attempt.operationId !== create.requestId;
  if (attachmentCheck === 'restart-before-submit' && !advanced) return;
  if (advanced) {
    const rows = workspace.sqlite
      .prepare(`SELECT step_id AS stepId FROM control_execution_steps
        WHERE execution_id=? AND ordinal>?
          AND json_extract(control_json,'$.attemptId')=?
          AND json_extract(control_json,'$.kind')='materialize'
          AND json_extract(invocation_json,'$.carriage.operation')='bridge.open'
          AND json_extract(invocation_json,'$.carriage.requestId')=? LIMIT 2`)
      .all(
        original.ref.execution.executionId,
        create.ordinal,
        attempt.attemptId,
        attempt.operationId
      ) as {
      stepId: string;
    }[];
    if (rows.length !== 1) return;
    const bridge = readExecutionJournalInvocation(workspace, {
      execution: original.ref.execution,
      stepId: rows[0]!.stepId,
    });
    if (
      bridge.control.operationId !== attempt.operationId ||
      bridge.carriage.bindingRef !== attempt.bindingRef
    )
      return;
  }
  const completedHandoff =
    attachmentCheck === 'revoked-before-submit' || attachmentCheck === 'restart-before-submit';
  if (completedHandoff) {
    const root = readExecutionJournalRoot(workspace, original.ref.execution);
    if (
      root.phase !== 'open' ||
      !isDeepStrictEqual(root.exclusionRefs, [attempt.attemptId, attempt.bindingRef]) ||
      original.state !== 'completed' ||
      target.physicalEpoch !== session.originPhysicalEpoch ||
      sqlite
        .prepare(`SELECT 1 FROM harness_instance_records h
        JOIN sandbox_runtime_records s ON s.sandbox_runtime_id=h.sandbox_runtime_id
        LEFT JOIN agent_session_runtime_bindings b ON h.harness_instance_id=b.harness_instance_id
        WHERE s.sandbox_binding_ref=? AND (
          b.agent_session_runtime_binding_id IS NOT NULL OR h.active_turn_count>0
          OR h.operation_state IN ('queued','dispatched','unknown')
        ) LIMIT 1`)
        .get(session.sandboxBindingRef)
    )
      return;
  }
  const decision = readCreateSettlementDecision(workspace, original);
  const [
    turnId,
    packageSnapshotId,
    storageRef,
    generation,
    identityId,
    connectionGeneration,
    epoch,
  ] = original.control.inputRefs;
  if (
    original.control.kind !== 'materialize' ||
    decision === null ||
    original.control.attemptId !== attempt.attemptId ||
    original.control.workId !== attempt.turnId ||
    original.control.operationId !== create.requestId ||
    original.carriage.operation !== 'sandbox.create' ||
    original.carriage.requestId !== create.requestId ||
    original.carriage.bindingRef !== session.sandboxBindingRef ||
    original.control.target?.backendKind !== 'nanohost' ||
    original.control.target?.targetId !== target.targetId ||
    original.control.target?.allocationRef !== session.sandboxBindingRef ||
    original.control.inputRefs.length !== 7 ||
    turnId !== attempt.turnId ||
    packageSnapshotId !== pkg.snapshotId ||
    !storageRef ||
    !generation ||
    !/^[1-9][0-9]*$/.test(generation) ||
    !Number.isSafeInteger(Number(generation)) ||
    target.targetId !== session.runtimeTargetId ||
    target.deploymentId !== session.deploymentId ||
    identityId !== target.identityId ||
    !connectionGeneration ||
    !/^[1-9][0-9]*$/.test(connectionGeneration) ||
    !Number.isSafeInteger(Number(connectionGeneration)) ||
    Number(connectionGeneration) > target.connectionGeneration ||
    epoch !== session.originPhysicalEpoch ||
    ((!cleanup?.proof?.occurrence ||
      Number(connectionGeneration) === target.connectionGeneration) &&
      target.physicalEpoch !== epoch)
  )
    return;
  if (decision === 'effect_failed') {
    if (
      advanced ||
      target.physicalEpoch !== session.originPhysicalEpoch ||
      (attachmentCheck !== 'current' && attachmentCheck !== 'committed-release')
    )
      return;
    const binding = getWorkerStorageBinding({ sqlite }, { storageRef });
    if (
      !binding ||
      binding.runtimeTargetId !== session.runtimeTargetId ||
      binding.deploymentId !== session.deploymentId ||
      binding.workspaceId !== session.workspaceId ||
      binding.attachmentGeneration < Number(generation) ||
      (binding.attachmentGeneration === Number(generation) &&
        binding.state !== 'idle' &&
        (binding.state !== 'unknown' ||
          binding.currentAgentSessionId !== session.agentSessionId ||
          binding.currentThreadId !== session.threadId ||
          binding.currentSandboxBindingRef !== null))
    )
      return;
    return 'create-failed';
  }
  if (attachmentCheck === 'committed-release') return 'sandbox-create';
  const attachment = getWorkerStorageBinding({ sqlite }, { storageRef });
  if (
    !attachment ||
    attachment.workspaceId !== session.workspaceId ||
    attachment.deploymentId !== session.deploymentId ||
    attachment.runtimeTargetId !== session.runtimeTargetId ||
    attachment.attachmentGeneration < Number(generation)
  )
    return;
  const { occurrence, physicalCleanup } = cleanup?.proof ?? {};
  const sameEpochCleanup =
    occurrence?.physicalEpoch === epoch &&
    physicalCleanup?.physicalEpoch === epoch &&
    target.physicalEpoch === epoch &&
    occurrence.connectionGeneration === physicalCleanup.connectionGeneration &&
    physicalCleanup.observedAt === session.physicalCleanedAt &&
    occurrence.targetId === target.targetId &&
    occurrence.identityId === target.identityId &&
    occurrence.deploymentId === target.deploymentId;
  if (attachment.attachmentGeneration > Number(generation))
    return !completedHandoff && sameEpochCleanup ? 'sandbox-create' : undefined;
  if (
    completedHandoff &&
    (attachment.state !== 'attached' ||
      attachment.currentSandboxBindingRef !== session.sandboxBindingRef)
  )
    return;
  const retained = attachment.state === 'idle' && cleanup?.proof?.occurrence;
  if (
    !retained &&
    (!['reserved', 'attached', 'unknown'].includes(attachment.state) ||
      attachment.currentAgentSessionId !== session.agentSessionId ||
      attachment.currentThreadId !== session.threadId ||
      (attachment.currentSandboxBindingRef !== null &&
        attachment.currentSandboxBindingRef !== session.sandboxBindingRef))
  )
    return;
  return 'sandbox-create';
}

/** Reads the original image outcome before allowing a no-Sandbox preparation to settle. */
export function readNanoHostInitialImageDecision(
  workspace: WorkspaceDb,
  pkg: AgentEnvironmentPackage,
  attempt: SchedulerExecutionAttemptRecord,
  session: WorkerBackendSessionRecord,
  target: NanoHostRuntimeTargetRecord,
  observedAt: string
): NanoHostCleanupOnlyRecovery['imageDecision'] | 'unknown-hold' {
  if (attempt.deadline !== null || !attempt.operationId || !attempt.bindingRef) return;
  const { kind, requestId } = createNanoHostInitialImageRequest(session, attempt.attemptId, pkg);
  if (requestId !== attempt.operationId) return;
  const rows = workspace.sqlite
    .prepare(`SELECT c.id AS executionId, s.step_id AS stepId
      FROM control_executions c JOIN control_execution_steps s ON s.execution_id=c.id
      WHERE c.work_id=? AND json_extract(s.control_json,'$.kind')='resolve-setup'
      AND json_extract(s.control_json,'$.attemptId')=?
      AND json_extract(s.invocation_json,'$.carriage.operation')=?`)
    .all(attempt.turnId, attempt.attemptId, kind) as { executionId: string; stepId: string }[];
  if (rows.length !== 1) return;
  const { executionId, stepId } = rows[0]!;
  const execution = {
    owner: { kind: 'workspace' as const, workspaceId: workspace.workspaceId },
    executionId,
  };
  const root = readExecutionJournalRoot(workspace, execution);
  const original = readExecutionJournalInvocation(workspace, { execution, stepId });
  if (
    root.workId !== attempt.turnId ||
    root.definitionVersion !== WORKSPACE_WORKER_TURN_EXECUTION_DEFINITION ||
    original.control.workId !== attempt.turnId ||
    original.control.attemptId !== attempt.attemptId ||
    original.control.operationId !== requestId ||
    original.carriage.requestId !== requestId ||
    original.carriage.bindingRef !== attempt.bindingRef ||
    original.control.target?.targetId !== session.runtimeTargetId ||
    original.control.target?.allocationRef !== attempt.bindingRef ||
    !isDeepStrictEqual(original.control.inputRefs, [attempt.turnId, session.packageSnapshotId])
  )
    return;
  if (
    original.state === 'failed' &&
    original.control.outputRefs.length === 0 &&
    attempt.disposition === 'not_accepted'
  )
    return 'not-enqueued';
  const expiry = original.control.deadlineUnixNano;
  if (original.state === 'unknown' && expiry === null) return;
  const expired = expiry !== null && BigInt(Date.parse(observedAt)) * 1_000_000n >= expiry;
  const originalPlacement =
    target.targetId === session.runtimeTargetId &&
    target.deploymentId === session.deploymentId &&
    target.physicalEpoch === session.originPhysicalEpoch;
  if (original.state === 'unknown' && !expired)
    return originalPlacement ? 'unknown-hold' : undefined;
  if (
    (original.state === 'completed' || original.state === 'unknown') &&
    target.physicalEpoch === session.originPhysicalEpoch
  ) {
    const receipts = readExecutionJournalLinkedInspections(workspace, original.ref)
      .map(({ inspection }) => inspection)
      .filter((inspection) => {
        const [digest] = inspection.control.outputRefs;
        if (
          inspection.state !== 'completed' ||
          inspection.control.kind !== 'consume-receipt' ||
          inspection.control.operationId !== requestId ||
          inspection.control.attemptId !== attempt.attemptId ||
          !digest ||
          !/^sha256:[a-f0-9]{64}$/.test(digest) ||
          !isDeepStrictEqual(inspection.control.inputRefs, [digest]) ||
          !isDeepStrictEqual(inspection.control.outputRefs, [digest]) ||
          digest === commandInputHash({ failureCode: 'effect_failed' }) ||
          inspection.control.fingerprint !==
            commandInputHash({
              child: original.control.fingerprint,
              result: digest,
            }) ||
          (original.state === 'completed' &&
            !isDeepStrictEqual(original.control.outputRefs, [digest]))
        )
          return false;
        return isDeepStrictEqual(
          readExecutionJournalInvocation(workspace, inspection.ref).carriage,
          original.carriage
        );
      });
    if (receipts.length === 1) return 'result-consumed';
  }
  if (
    original.state === 'unknown' &&
    original.control.outputRefs.length === 0 &&
    expired &&
    target.ready &&
    target.freshEmpty &&
    target.predecessorFenced &&
    target.targetId === session.runtimeTargetId &&
    target.deploymentId === session.deploymentId &&
    target.physicalEpoch &&
    target.physicalEpoch !== session.originPhysicalEpoch
  )
    return 'origin-ended';
  if (original.state === 'unknown' && originalPlacement) return 'unknown-hold';
}

/** Checks exact resource exclusivity independently of whether the original attempt can submit. */
export function hasExclusiveNanoHostCleanupOnly(
  sqlite: Database.Database,
  session: WorkerBackendSessionRecord,
  originalBindingId?: string
): boolean {
  return (
    !sqlite
      .prepare(`SELECT 1 FROM worker_backend_sessions WHERE attempt_id<>?
    AND state NOT IN ('physical-cleaned','cleaned') AND
    (sandbox_binding_ref=? OR agent_session_id=? OR backend_session_id=?) LIMIT 1`)
      .get(
        session.attemptId,
        session.sandboxBindingRef,
        session.agentSessionId,
        session.backendSessionId
      ) &&
    !sqlite
      .prepare(`SELECT 1 FROM agent_session_runtime_bindings
      WHERE agent_session_id=? AND lifecycle_state IN ('open','opening','active')
      AND agent_session_runtime_binding_id IS NOT ? LIMIT 1`)
      .get(session.agentSessionId, originalBindingId ?? null)
  );
}

/** Rechecks the original open binding before claiming a refused, never-enqueued submission. */
export function readUnenqueuedNanoHostCleanup(
  sqlite: Database.Database,
  attempt: SchedulerExecutionAttemptRecord,
  original: NonNullable<ReturnType<typeof readNanoHostCleanupOnly>>,
  target: NanoHostRuntimeTargetRecord,
  refusal: NanoHostUnenqueuedTurnStart
): string | undefined {
  const { session, proof } = original;
  if (
    !attempt.deadline ||
    attempt.operationId !== refusal.operationId ||
    attempt.disposition !== 'unknown' ||
    nanoHostStartupDeadline(attempt) > refusal.refusedAt ||
    session.workspaceHandoffState !== 'complete' ||
    session.originPhysicalEpoch !== refusal.physicalEpoch ||
    target.physicalEpoch !== refusal.physicalEpoch ||
    target.connectionGeneration !== refusal.connectionGeneration ||
    !hasExclusiveNanoHostCleanupOnly(sqlite, session, refusal.runtimeBindingId) ||
    sqlite
      .prepare(`SELECT 1 FROM agent_session_runtime_bindings b
        JOIN harness_instance_records h ON h.harness_instance_id=b.harness_instance_id
        JOIN sandbox_runtime_records s ON s.sandbox_runtime_id=h.sandbox_runtime_id
        WHERE s.sandbox_binding_ref=? AND (
          (b.agent_session_runtime_binding_id<>? AND b.lifecycle_state IN ('opening','open','active'))
          OR b.current_attempt_id IS NOT NULL OR b.current_turn_id IS NOT NULL OR h.active_turn_count>0
        ) LIMIT 1`)
      .get(session.sandboxBindingRef, refusal.runtimeBindingId)
  )
    return;
  const digest = commandInputHash({
    attemptId: attempt.attemptId,
    package: session.packageSnapshotId,
    refusal,
  });
  if (proof?.readyBindingProof === digest) return digest;
  if (proof || session.state !== 'materialized') return;
  return sqlite
    .prepare(`SELECT 1 FROM agent_session_runtime_bindings b
      JOIN harness_instance_records h ON h.harness_instance_id=b.harness_instance_id
      JOIN sandbox_runtime_records s ON s.sandbox_runtime_id=h.sandbox_runtime_id
      WHERE b.agent_session_runtime_binding_id=? AND h.harness_instance_id=?
        AND b.agent_session_id=? AND b.workspace_id=? AND b.thread_id=?
        AND b.lifecycle_state='open' AND b.cleanup_state='clean'
        AND b.current_attempt_id IS NULL AND b.current_turn_id IS NULL
        AND h.active_turn_count=0 AND h.operation_state NOT IN ('queued','dispatched','unknown')
        AND s.sandbox_binding_ref=? AND s.runtime_target_id=? AND s.origin_physical_epoch=?`)
    .get(
      refusal.runtimeBindingId,
      refusal.harnessInstanceId,
      session.agentSessionId,
      session.workspaceId,
      session.threadId,
      session.sandboxBindingRef,
      session.runtimeTargetId,
      session.originPhysicalEpoch
    )
    ? digest
    : undefined;
}

/** The cleanup-only command uses the same Native row and fixed physical transport. */
export type CleanupOnlyNanoHostMutation =
  | { readonly kind: 'retire-unused' }
  | { readonly kind: 'claim'; readonly occurrence: NanoHostCleanupOccurrence }
  | { readonly kind: 'failed' }
  | { readonly kind: 'create-failed' }
  | {
      readonly kind: 'result';
      readonly result: Extract<NanoHostClaimedCleanupResult, { kind: 'deleted' }>;
    }
  | {
      readonly kind: 'image';
      readonly decision: NonNullable<NanoHostCleanupOnlyRecovery['imageDecision']>;
    }
  | { readonly kind: 'finish' };

/** Extends the existing classification write to the unused, non-submitted anchor. */
export function applyNanoHostCleanupOnlyMutation(
  sqlite: Database.Database,
  attempt: SchedulerExecutionAttemptRecord,
  mutation: CleanupOnlyNanoHostMutation,
  target: NanoHostRuntimeTargetRecord,
  observedAt: string,
  readyBindingProof?: string,
  handoffCleanup = false
): WorkerBackendSessionRecord {
  assertControlProductWriter(sqlite);
  const current = readNanoHostCleanupOnly(sqlite, attempt);
  if (mutation.kind === 'retire-unused') {
    if (
      !current ||
      current.proof ||
      attempt.terminalCause !== 'restart-before-effects' ||
      current.session.workspaceHandoffState !== 'pending' ||
      !isDeepStrictEqual(getNanoHostRuntimeTarget({ sqlite }, target.targetId), target)
    )
      throw new ControlProductPreconditionError();
    if (current.session.state === 'cleaned') return current.session;
    if (current.session.state !== 'materializing') throw new ControlProductPreconditionError();
    // These transitions retire a proved unused anchor in one commit, without a physical receipt.
    const owner = { sqlite };
    const key = {
      attemptId: attempt.attemptId,
      now: () => nanoHostRecoveryClockSchema.parse(observedAt),
    };
    transitionWorkerBackendSessionState(owner, {
      ...key,
      fromState: 'materializing',
      toState: 'cleanup-pending',
    });
    transitionWorkerBackendSessionState(owner, {
      ...key,
      fromState: 'cleanup-pending',
      toState: 'physical-cleaned',
    });
    return transitionWorkerBackendSessionState(owner, {
      ...key,
      fromState: 'physical-cleaned',
      toState: 'cleaned',
    });
  }
  if (
    !current ||
    (readyBindingProof
      ? Boolean(current.proof && current.proof.readyBindingProof !== readyBindingProof)
      : Boolean(current.proof?.readyBindingProof) ||
        !hasExclusiveNanoHostCleanupOnly(sqlite, current.session)) ||
    !isDeepStrictEqual(getNanoHostRuntimeTarget({ sqlite }, target.targetId), target) ||
    current.session.runtimeTargetId !== target.targetId ||
    current.session.deploymentId !== target.deploymentId ||
    !target.ready ||
    !target.freshEmpty ||
    !target.predecessorFenced ||
    !target.physicalEpoch
  )
    throw new Error('Unused NanoHost cleanup placement changed.');
  const { session, proof } = current;
  const owner = { sqlite };
  const key = {
    attemptId: attempt.attemptId,
    now: () => nanoHostRecoveryClockSchema.parse(observedAt),
  };
  const write = (value: NanoHostCleanupOnlyRecovery) => {
    writeWorkerBackendCleanupRecovery(owner, attempt.attemptId, canonicalJsonText(value));
  };
  if (mutation.kind === 'create-failed') {
    if (
      attempt.deadline !== null ||
      attempt.phase !== 'closing' ||
      proof ||
      session.state !== 'materializing' ||
      session.workspaceHandoffState !== 'pending' ||
      target.physicalEpoch !== session.originPhysicalEpoch ||
      sqlite
        .prepare('SELECT 1 FROM sandbox_runtime_records WHERE sandbox_binding_ref=?')
        .get(session.sandboxBindingRef)
    )
      throw new Error('Failed Create no longer owns the original preparation.');
    transitionWorkerBackendSessionState(owner, {
      ...key,
      fromState: 'materializing',
      toState: 'cleanup-pending',
    });
    const settled = transitionWorkerBackendSessionState(owner, {
      ...key,
      fromState: 'cleanup-pending',
      toState: 'physical-cleaned',
    });
    write({
      kind: 'cleanup-only',
      version: 1,
      occurrence: null,
      physicalCleanup: {
        connectionGeneration: target.connectionGeneration,
        physicalEpoch: target.physicalEpoch,
        observedAt,
      },
    });
    return settled;
  }
  if (mutation.kind === 'image') {
    if (
      attempt.deadline !== null ||
      attempt.phase !== 'closing' ||
      !attempt.operationId ||
      proof ||
      session.state !== 'materializing' ||
      session.workspaceHandoffState !== 'pending' ||
      sqlite
        .prepare('SELECT 1 FROM sandbox_runtime_records WHERE sandbox_binding_ref=?')
        .get(session.sandboxBindingRef) ||
      sqlite
        .prepare('SELECT 1 FROM worker_storage_bindings WHERE current_agent_session_id=?')
        .get(session.agentSessionId)
    )
      throw new Error('Image preparation still has a possible Worker effect.');
    transitionWorkerBackendSessionState(owner, {
      ...key,
      fromState: 'materializing',
      toState: 'cleanup-pending',
    });
    const settled = transitionWorkerBackendSessionState(owner, {
      ...key,
      fromState: 'cleanup-pending',
      toState: 'physical-cleaned',
    });
    write({
      kind: 'cleanup-only',
      version: 1,
      occurrence: null,
      imageDecision: mutation.decision,
      physicalCleanup: {
        connectionGeneration: target.connectionGeneration,
        physicalEpoch: target.physicalEpoch,
        observedAt,
      },
    });
    return settled;
  }
  if (mutation.kind === 'claim') {
    if (
      proof ||
      !['materializing', 'materialized'].includes(session.state) ||
      session.workspaceHandoffState !==
        (readyBindingProof || handoffCleanup ? 'complete' : 'pending') ||
      !isDeepStrictEqual(
        prepareNanoHostCleanupOccurrence(session, target, mutation.occurrence.firstOperation),
        mutation.occurrence
      )
    )
      throw new Error('Unused NanoHost cleanup has no first dispatch right.');
    const pending = transitionWorkerBackendSessionState(owner, {
      ...key,
      fromState: session.state,
      toState: 'cleanup-pending',
    });
    write({
      kind: 'cleanup-only',
      version: 1,
      occurrence: mutation.occurrence,
      ...(readyBindingProof ? { readyBindingProof } : {}),
    });
    return pending;
  }
  if (mutation.kind === 'failed') {
    if (!proof || session.state !== 'cleanup-pending')
      throw new Error('Unused NanoHost claim changed.');
    return transitionWorkerBackendSessionState(owner, {
      ...key,
      fromState: 'cleanup-pending',
      toState: 'cleanup-failed',
    });
  }
  if (mutation.kind === 'finish') {
    if (!proof?.physicalCleanup || session.state !== 'physical-cleaned')
      throw new Error('Unused NanoHost anchor has no original cleanup receipt.');
    if (session.workspaceHandoffState === 'pending')
      markWorkerBackendWorkspaceHandoffComplete(owner, key);
    return transitionWorkerBackendSessionState(owner, {
      ...key,
      fromState: 'physical-cleaned',
      toState: 'cleaned',
    });
  }
  const { result } = mutation;
  const deleted =
    result.kind === 'deleted' &&
    proof?.occurrence &&
    result.requestId === proof.occurrence.deleteRequestId &&
    proof.occurrence.targetId === target.targetId &&
    proof.occurrence.identityId === target.identityId &&
    proof.occurrence.deploymentId === target.deploymentId &&
    target.connectionGeneration >= proof.occurrence.connectionGeneration &&
    proof.occurrence.physicalEpoch === session.originPhysicalEpoch &&
    target.physicalEpoch === session.originPhysicalEpoch;
  if (
    !['cleanup-failed', 'cleanup-pending'].includes(session.state) ||
    proof?.physicalCleanup ||
    !deleted
  )
    throw new Error('Unused NanoHost claim has no original result.');
  if (session.state === 'cleanup-failed')
    transitionWorkerBackendSessionState(owner, {
      ...key,
      fromState: 'cleanup-failed',
      toState: 'cleanup-pending',
    });
  const physical = transitionWorkerBackendSessionState(owner, {
    ...key,
    fromState: 'cleanup-pending',
    toState: 'physical-cleaned',
  });
  write({
    kind: 'cleanup-only',
    version: 1,
    occurrence: proof?.occurrence ?? null,
    ...(readyBindingProof ? { readyBindingProof } : {}),
    physicalCleanup: {
      connectionGeneration: proof!.occurrence!.connectionGeneration,
      physicalEpoch: target.physicalEpoch,
      observedAt,
    },
  });
  return physical;
}

export type SubmittedNanoHostGrant = Extract<ExecutionGrant, { readonly deadline: string }>;

export interface NanoHostRecoveryLease {
  readonly grant: SubmittedNanoHostGrant;
  readonly attempt: Omit<
    NanoHostExecutionAttemptRecord,
    | keyof NanoHostWorkerRecoveryState
    | 'workerControlTokenHash'
    | 'workerInferenceTokenHash'
    | 'workerCapabilityTokenHash'
  >;
}

/** Reads only the original inspection in the caller's pinned Workspace snapshot. */
export function matchesNanoHostCleanupInspection(
  db: WorkspaceDb,
  proof: NanoHostWorkspaceCleanupProof,
  session: WorkerBackendSessionRecord,
  state: 'intent' | 'completed'
): boolean {
  if (
    !db.sqlite.readonly ||
    db.workspaceId !== session.workspaceId ||
    proof.step.execution.owner.workspaceId !== session.workspaceId
  )
    return false;
  const inspection = readExecutionJournalInvocation(db, proof.step);
  const { control, carriage } = inspection;
  return (
    inspection.state === state &&
    control.kind === 'inspect-cleanup' &&
    control.definitionVersion === WORKSPACE_WORKER_TURN_EXECUTION_DEFINITION &&
    control.workId === session.turnId &&
    control.attemptId === session.attemptId &&
    control.invocationId === proof.invocationId &&
    carriage.operation === 'worker.inspect-cleanup' &&
    carriage.bindingRef === session.sandboxBindingRef &&
    control.target?.targetId === session.runtimeTargetId &&
    control.target.backendKind === session.backendKind &&
    control.target.allocationRef === session.sandboxBindingRef &&
    isDeepStrictEqual(control.inputRefs, [session.turnId, session.packageSnapshotId]) &&
    isDeepStrictEqual(control.outputRefs, state === 'completed' ? [session.backendSessionId] : [])
  );
}

/** Readers on the pinned peer openings held through a first Native receipt write. */
export interface NanoHostCleanupProofReaders {
  readonly verifyHarnessClose?: () => boolean;
  readonly readIdleDelete?: (
    session: WorkerBackendSessionRecord
  ) => Extract<NanoHostClaimedCleanupResult, { kind: 'idle-deleted' }> | null;
  readonly readRetirementCover?: (acknowledgement: NanoHostWorkerRetirementCovered) => {
    readonly connectionGeneration: number;
    readonly physicalEpoch: string;
  } | null;
  readonly verifyWorkspaceCleanup?: (
    proof: NanoHostWorkspaceCleanupProof,
    session: WorkerBackendSessionRecord,
    target: NanoHostRuntimeTargetRecord
  ) => boolean;
}

export type NanoHostRecoveryMutation = {
  readonly lease: NanoHostRecoveryLease;
  readonly expectedSession: WorkerBackendSessionRecord;
  readonly expectedRecovery: NanoHostWorkerRecoveryState;
  readonly observedAt: string;
} & (
  | { readonly kind: 'arm-reconnect'; readonly classifiedAt: string }
  | { readonly kind: 'needs-evidence'; readonly failedReadOnlyRestore?: true | undefined }
  | {
      readonly kind: 'transition';
      readonly toState: 'cleanup-pending' | 'cleanup-failed' | 'physical-cleaned';
      readonly target: NanoHostRuntimeTargetRecord;
      /** First claim pins the occurrence. Settlement carries positive evidence from that owner. */
      readonly cleanupOccurrence?: NanoHostCleanupOccurrence | undefined;
      readonly cleanupUnknownRequestId?: string | undefined;
      readonly cleanupResult?:
        | Exclude<NanoHostClaimedCleanupResult, { kind: 'epoch-fenced' }>
        | NanoHostWorkspaceCleanupProof
        | z.output<typeof NanoHostHarnessCloseProofSchema>
        | NanoHostWorkerRetirementCovered
        | undefined;
    }
  | { readonly kind: 'finish-cleanup' }
  | { readonly kind: 'retire-orphan' }
  | { readonly kind: 'workspace-handoff' }
);

/** Identifies a definite recovery authority refusal with a fixed, safe diagnostic. */
export class NanoHostRecoveryRefusal extends Error {
  constructor(
    readonly reason:
      | 'missing-lease'
      | 'reconnect-authority'
      | 'image-outcome-unknown'
      | 'unused-preparation-unproved'
  ) {
    super(
      {
        'missing-lease': 'NanoHost recovery has no original native lease.',
        'reconnect-authority': 'NanoHost heartbeat has no exact reconnect authority.',
        'image-outcome-unknown': 'NanoHost original image outcome needs evidence.',
        'unused-preparation-unproved':
          'NanoHost unused preparation requires original no-effect evidence.',
      }[reason]
    );
  }
}

export function readNanoHostRecoveryLease(sqlite: Database.Database, lease: NanoHostRecoveryLease) {
  const { grant, attempt } = lease;
  if (
    grant.attemptId !== attempt.attemptId ||
    grant.turnId !== attempt.turnId ||
    grant.operationId !== attempt.operationId ||
    grant.inputRef !== attempt.inputRef ||
    grant.bindingRef !== attempt.bindingRef ||
    grant.deadline !== attempt.deadline ||
    grant.backendId !== attempt.backendId
  )
    throw new Error('NanoHost recovery grant does not cover the original attempt.');
  const native = readNanoHostWorkerLease({ sqlite }, grant, attempt);
  if (!native) throw new NanoHostRecoveryRefusal('missing-lease');
  const json = sqlite
    .prepare('SELECT worker_recovery_json FROM worker_backend_sessions WHERE attempt_id = ?')
    .pluck()
    .get(attempt.attemptId);
  if (typeof json !== 'string')
    throw new Error('NanoHost recovery has no original liveness proof.');
  const proof = NanoHostWorkerRecoveryState.parse(JSON.parse(json));
  if (canonicalJsonText(proof) !== json) throw new Error('NanoHost recovery proof is invalid.');
  const {
    version: _version,
    physicalCleanup: _physicalCleanup,
    cleanupUnknownAt: _cleanupUnknownAt,
    cleanupOccurrence: _cleanupOccurrence,
    ...liveness
  } = proof;
  return {
    session: native.session,
    proof,
    attempt: {
      ...attempt,
      ...liveness,
      workerControlTokenHash: native.binding.control,
      workerInferenceTokenHash: native.binding.inference,
      workerCapabilityTokenHash: native.binding.capability,
    } satisfies NanoHostExecutionAttemptRecord,
  };
}

/** Resolves the first submitted Core grant before reading its recovery evidence in NanoHost. */
export function readAdmittedNanoHostAttempt(
  core: CoreDb,
  sqlite: Database.Database,
  attempt: SchedulerExecutionAttemptRecord
) {
  const { attemptId, agentSessionId, inputRef, bindingRef, operationId } = attempt;
  if (!operationId || !agentSessionId || !inputRef || !bindingRef || !attempt.deadline)
    throw new ServerOwnerAdmissionError('recovery-required');
  const grant = readKernelSchedulerGrantInDb(
    core,
    { owner: { kind: 'server' }, executionId: attemptId },
    operationId
  );
  if (!grant?.deadline || grant.backendId !== 'nanohost')
    throw new ServerOwnerAdmissionError('recovery-required');
  const lease = { grant, attempt: { ...attempt, agentSessionId, inputRef, bindingRef } };
  return { lease, ...readNanoHostRecoveryLease(sqlite, lease) };
}

/**
 * Reads the original physical cleanup evidence while the caller holds the admitted Native read.
 * The unused preparation and the submitted lease retain different proof authorities.
 */
export function readNanoHostTerminalPhysicalCleanup(
  core: CoreDb,
  sqlite: Database.Database,
  attempt: SchedulerExecutionAttemptRecord
) {
  const preparation = readNanoHostCleanupOnly(sqlite, attempt);
  return preparation
    ? preparation.proof?.physicalCleanup
    : readAdmittedNanoHostAttempt(core, sqlite, attempt).proof.physicalCleanup;
}

/** Derives the original commands and pin before posting the Native claim. */
export function prepareNanoHostCleanupOccurrence(
  session: WorkerBackendSessionRecord,
  target: Pick<
    NanoHostRuntimeTargetRecord,
    'targetId' | 'identityId' | 'deploymentId' | 'connectionGeneration' | 'physicalEpoch'
  >,
  firstOperation: NanoHostCleanupOccurrence['firstOperation']
): NanoHostCleanupOccurrence {
  const { attemptId } = session;
  const input = {
    attemptId,
    sandboxId: nanoHostSandboxIdFromBackendSessionId(session.backendSessionId),
  };
  return NanoHostCleanupOccurrenceSchema.parse({
    targetId: target.targetId,
    identityId: target.identityId,
    deploymentId: target.deploymentId,
    connectionGeneration: target.connectionGeneration,
    physicalEpoch: target.physicalEpoch,
    firstOperation,
    firstRequestId: createNanoHostEffectRequest(session, attemptId, firstOperation, input)
      .requestId,
    deleteRequestId: createNanoHostEffectRequest(session, attemptId, 'sandbox.delete', input)
      .requestId,
  });
}

/** Consumes the verified original Core submission and the redacted queued turn.start. */
export function applyNanoHostWorkerSubmission(
  sqlite: Database.Database,
  input: {
    readonly lease: NanoHostRecoveryLease;
    readonly placement: NanoHostSubmissionPlacement;
    readonly command: Parameters<typeof bindNanoHostWorkerRoutes>[3];
    readonly observedAt: string;
    readonly sessionCompatibilityKey?: string;
  }
): WorkerBackendSessionRecord {
  assertControlProductWriter(sqlite);
  const { lease, placement } = input;
  const observedAt = nanoHostRecoveryClockSchema.parse(input.observedAt);
  const startupDeadline = nanoHostStartupDeadline(lease.attempt);
  if (
    lease.attempt.phase !== 'open' ||
    observedAt < lease.attempt.createdAt ||
    observedAt >= startupDeadline ||
    observedAt >= lease.grant.deadline ||
    placement.workspaceId !== lease.attempt.workspaceId ||
    placement.threadId !== lease.attempt.threadId ||
    placement.agentSessionId !== lease.attempt.agentSessionId
  )
    throw new Error('NanoHost submission has no current original startup authority.');
  // A caught Native refusal may never leave launch, route hashes or liveness partially published.
  return sqlite.transaction(() => {
    const owner = { sqlite };
    const session = getWorkerBackendSession(owner, lease.grant.attemptId);
    if (session?.state !== 'launching') {
      if (!readNanoHostSubmissionPlacement(owner, lease.grant, placement))
        throw new Error('NanoHost submission placement changed.');
      transitionWorkerBackendSessionState(owner, {
        attemptId: lease.grant.attemptId,
        fromState: 'materialized',
        toState: 'launching',
        now: () => observedAt,
      });
    }
    bindNanoHostWorkerRoutes(owner, lease.grant, placement, input.command);
    initializeNanoHostRecoveryLease(sqlite, lease, {
      version: 1,
      sessionCompatibilityKey: input.sessionCompatibilityKey ?? null,
      startupDeadline,
      heartbeatTimeoutMs: NANO_HOST_HEARTBEAT_BUDGET_MS,
      heartbeatDeadline: startupDeadline,
      lastAcceptedHeartbeatAt: null,
      lastWorkerSequence: null,
      workerProcessKeyHash: null,
      recoveryState: null,
      recoveryDeadline: null,
    });
    return readNanoHostRecoveryLease(sqlite, lease).session;
  })();
}

/** Compares the original submit coordinate with the coordinate of the physical result. */
function includesOriginalCleanupGeneration(
  lease: NanoHostRecoveryLease,
  session: WorkerBackendSessionRecord,
  coordinate: { readonly connectionGeneration: number; readonly physicalEpoch: string }
): boolean {
  const generation = Number(lease.grant.generation);
  return (
    Number.isSafeInteger(generation) &&
    generation >= 1 &&
    String(generation) === lease.grant.generation &&
    (generation < coordinate.connectionGeneration ||
      (generation === coordinate.connectionGeneration &&
        coordinate.physicalEpoch === session.originPhysicalEpoch))
  );
}

/** Checks the receipt between the original grant and the admitted target, including equal endpoints. */
function includesCleanupPlacement(
  lease: NanoHostRecoveryLease,
  session: WorkerBackendSessionRecord,
  receipt: z.output<typeof nanoHostPhysicalCleanupSchema>,
  target: NanoHostRuntimeTargetRecord
): boolean {
  return (
    includesOriginalCleanupGeneration(lease, session, receipt) &&
    (receipt.connectionGeneration < target.connectionGeneration ||
      (receipt.connectionGeneration === target.connectionGeneration &&
        receipt.physicalEpoch === target.physicalEpoch))
  );
}

/** Checks the non-submitted anchor's original cleanup receipt against the current fenced placement. */
export function verifyNanoHostPreparationCleanupPlacement(
  lease: NanoHostRecoveryLease,
  session: WorkerBackendSessionRecord,
  receipt: z.output<typeof nanoHostPhysicalCleanupSchema>,
  target: NanoHostRuntimeTargetRecord
): boolean {
  return (
    session.state === 'cleaned' &&
    session.workspaceHandoffState === 'complete' &&
    receipt.observedAt === session.physicalCleanedAt &&
    target.targetId === session.runtimeTargetId &&
    target.deploymentId === session.deploymentId &&
    target.ready &&
    target.freshEmpty &&
    target.predecessorFenced &&
    target.physicalEpoch !== null &&
    isEntityId('hepoch', target.physicalEpoch) &&
    includesCleanupPlacement(lease, session, receipt, target)
  );
}

/** Reads the original receipt under the current target pin. Historical carriage also needs the Core submit proof. */
export function readNanoHostPhysicalCleanupReceipt(
  sqlite: Database.Database,
  lease: NanoHostRecoveryLease,
  expectedTarget: NanoHostRuntimeTargetRecord,
  verifyOriginalPlacement?: (session: WorkerBackendSessionRecord) => boolean
) {
  const { session, proof, attempt } = readNanoHostRecoveryLease(sqlite, lease);
  const target = getNanoHostRuntimeTarget({ sqlite }, session.runtimeTargetId);
  const receipt = proof.physicalCleanup;
  if (
    attempt.phase === 'open' ||
    (session.state !== 'physical-cleaned' && session.state !== 'cleaned') ||
    !receipt ||
    receipt.observedAt !== session.physicalCleanedAt ||
    !target?.ready ||
    !target.freshEmpty ||
    !target.predecessorFenced ||
    !target.physicalEpoch ||
    !isEntityId('hepoch', target.physicalEpoch) ||
    target.deploymentId !== session.deploymentId ||
    !isDeepStrictEqual(target, expectedTarget)
  )
    return null;
  if (
    !includesCleanupPlacement(lease, session, receipt, target) ||
    (verifyOriginalPlacement
      ? !verifyOriginalPlacement(session)
      : receipt.connectionGeneration !== target.connectionGeneration)
  )
    return null;
  return {
    grant: lease.grant,
    session,
    target,
    cleanup: receipt,
    occurrence: proof.cleanupOccurrence ?? null,
    observedAt: receipt.observedAt,
  };
}

/** Type of the independent Native readback. Cleanup and current target coordinates can differ. */
export type NanoHostPhysicalCleanupReceipt = NonNullable<
  ReturnType<typeof readNanoHostPhysicalCleanupReceipt>
>;

/** The original Core attempt coordinates and Native occurrence consumed by the orphan Audit. */
export function readNanoHostOrphanCleanup(
  sqlite: Database.Database,
  input: Pick<NanoHostRecoveryMutation, 'lease' | 'expectedSession' | 'expectedRecovery'>,
  observationHash: string,
  verifyOriginalPlacement: (session: WorkerBackendSessionRecord) => boolean
): Omit<ControlNanoHostOrphanRetirementInput, 'observedAt'> | null {
  const { lease, expectedSession, expectedRecovery } = input;
  const { session, proof, attempt } = readNanoHostRecoveryLease(sqlite, lease);
  const target = getNanoHostRuntimeTarget({ sqlite }, session.runtimeTargetId);
  if (
    attempt.phase !== 'closed' ||
    session.state !== 'physical-cleaned' ||
    session.workspaceHandoffState !== 'complete' ||
    !isDeepStrictEqual(session, expectedSession) ||
    !isDeepStrictEqual(proof, expectedRecovery) ||
    !target
  )
    return null;
  const receipt = readNanoHostPhysicalCleanupReceipt(
    sqlite,
    lease,
    target,
    verifyOriginalPlacement
  );
  if (!receipt) return null;
  return {
    attemptId: attempt.attemptId,
    inputRef: session.packageSnapshotId,
    bindingRef: session.sandboxBindingRef,
    backendSessionId: session.backendSessionId,
    target: {
      targetId: target.targetId,
      identityId: target.identityId,
      deploymentId: target.deploymentId,
      connectionGeneration: receipt.cleanup.connectionGeneration,
      physicalEpoch: receipt.cleanup.physicalEpoch,
    },
    observationHash,
    physicalCleanedAt: receipt.observedAt,
  };
}

/** The original Core Audit acknowledgement authorizes the dependent Native CAS. */
export interface NanoHostOrphanAuditAcknowledgement {
  readonly auditEventId: string;
  readonly requestId: string;
  readonly acceptedAt: string;
}

/** Revalidates the original Audit and physical tuple inside the Native writer's deciding hold. */
export function applyNanoHostAuditedOrphanRetirement(
  sqlite: Database.Database,
  input: Extract<NanoHostRecoveryMutation, { kind: 'retire-orphan' }>,
  expected: NanoHostOrphanAuditAcknowledgement,
  observationHash: string,
  verifyOriginalPlacement: (session: WorkerBackendSessionRecord) => boolean,
  inspectAudit: (
    cleanup: NonNullable<ReturnType<typeof readNanoHostOrphanCleanup>>
  ) => NanoHostOrphanAuditAcknowledgement | null
): WorkerBackendSessionRecord {
  assertControlProductWriter(sqlite);
  const cleanup = readNanoHostOrphanCleanup(
    sqlite,
    input,
    observationHash,
    verifyOriginalPlacement
  );
  if (
    !cleanup ||
    input.observedAt !== expected.acceptedAt ||
    !isDeepStrictEqual(inspectAudit(cleanup), expected)
  )
    throw new Error('NanoHost retirement has no matching original orphan Audit acknowledgement.');
  return transitionWorkerBackendSessionState(
    { sqlite },
    {
      attemptId: input.lease.grant.attemptId,
      fromState: 'physical-cleaned',
      toState: 'cleaned',
      now: () => nanoHostRecoveryClockSchema.parse(input.observedAt),
    }
  );
}

/** Proves the original Integration is drained and the exact historical route grant is revoked. */
export function verifyNanoHostTerminalDrainAndRevocation(
  sqlite: Database.Database,
  lease: NanoHostRecoveryLease,
  recoveryFenceRef?: string,
  submittedUnknownRecovery?: true
): boolean {
  const { attempt, grant } = lease;
  const fenceRef = recoveryFenceRef ?? attempt.fenceRef;
  if (
    attempt.phase === 'open' ||
    (recoveryFenceRef === undefined && attempt.phase !== 'closed') ||
    (attempt.disposition !== 'accepted' &&
      !(submittedUnknownRecovery && recoveryFenceRef && attempt.disposition === 'unknown')) ||
    !fenceRef ||
    (attempt.fenceRef !== null && attempt.fenceRef !== fenceRef) ||
    (attempt.phase === 'closed' && attempt.fenceRef !== fenceRef) ||
    attempt.attemptId !== grant.attemptId ||
    attempt.turnId !== grant.turnId ||
    attempt.backendId !== grant.backendId ||
    attempt.operationId !== grant.operationId ||
    attempt.inputRef !== grant.inputRef ||
    attempt.bindingRef !== grant.bindingRef ||
    attempt.deadline !== grant.deadline
  )
    return false;
  const native = readNanoHostWorkerLease({ sqlite }, grant, attempt);
  if (
    !native ||
    native.session.state !== 'cleaned' ||
    native.session.workspaceHandoffState !== 'complete' ||
    !native.session.physicalCleanedAt
  )
    return false;
  if (fenceRef !== `worker-backend:${attempt.attemptId}:${native.session.physicalCleanedAt}`) {
    const physical = readNanoHostRecoveryLease(sqlite, lease).proof.physicalCleanup;
    if (
      !physical ||
      physical.observedAt !== native.session.physicalCleanedAt ||
      fenceRef !== nanoHostPhysicalCleanupFenceRef(attempt, physical)
    )
      return false;
  }

  // Historical route hashes remain evidence. Live route authorization requires the current open
  // Core phase and launching Native placement, both revoked for this exact retained tuple.
  if (
    sqlite
      .prepare(`SELECT 1 FROM agent_session_runtime_bindings
        WHERE current_attempt_id = ? OR current_turn_id = ? LIMIT 1`)
      .get(attempt.attemptId, attempt.turnId) ||
    sqlite
      .prepare(`SELECT 1 FROM harness_instance_records WHERE harness_instance_id = ?
        AND operation_id = ? AND operation_state IN ('queued', 'dispatched', 'unknown')`)
      .get(native.binding.harnessInstanceId, native.binding.harnessOperationId)
  )
    return false;
  const resident = sqlite
    .prepare(`SELECT b.schema_version AS bindingVersion, h.schema_version AS harnessVersion,
      (b.workspace_id = @workspaceId AND b.thread_id = @threadId AND
       b.harness_instance_id = @harnessInstanceId AND
       b.current_turn_id IS NULL AND b.current_attempt_id IS NULL AND
       b.lifecycle_state IN ('open', 'closed') AND b.cleanup_state = 'clean' AND
       h.lifecycle_state = 'open' AND h.drain_state = 'accepting' AND
       s.runtime_target_id = @targetId AND s.origin_physical_epoch = @physicalEpoch AND
       s.lifecycle_state = 'open' AND s.health_state = 'ready' AND
       s.drain_state = 'accepting' AND s.cleanup_state = 'clean') AS clean
      FROM agent_session_runtime_bindings b
      LEFT JOIN harness_instance_records h ON h.harness_instance_id = b.harness_instance_id
      LEFT JOIN sandbox_runtime_records s ON s.sandbox_runtime_id = h.sandbox_runtime_id
      WHERE b.agent_session_id = @agentSessionId`)
    .get({
      workspaceId: attempt.workspaceId,
      threadId: attempt.threadId,
      agentSessionId: attempt.agentSessionId,
      harnessInstanceId: native.binding.harnessInstanceId,
      targetId: native.session.runtimeTargetId,
      physicalEpoch: native.session.originPhysicalEpoch,
    }) as { bindingVersion: unknown; harnessVersion: unknown; clean: number | null } | undefined;
  if (!resident) return true;
  if (resident.clean !== 1) return false;
  return readRetainedV1({ schemaVersion: resident.bindingVersion }, () =>
    readRetainedV1({ schemaVersion: resident.harnessVersion }, () => true)
  );
}

/** The lifecycle writer supplies the first liveness tuple with the original granted route binding.
 * An exact repeat may inspect the retained tuple. It cannot reset an accepted heartbeat or window.
 */
export function initializeNanoHostRecoveryLease(
  sqlite: Database.Database,
  lease: NanoHostRecoveryLease,
  liveness: NanoHostWorkerRecoveryState
): void {
  assertControlProductWriter(sqlite);
  const native = readNanoHostWorkerLease({ sqlite }, lease.grant, lease.attempt);
  const state = NanoHostWorkerRecoveryState.parse(liveness);
  if (
    !native ||
    native.session.state !== 'launching' ||
    lease.attempt.phase !== 'open' ||
    state.recoveryState !== null ||
    state.recoveryDeadline !== null ||
    state.lastAcceptedHeartbeatAt !== null ||
    state.lastWorkerSequence !== null ||
    state.workerProcessKeyHash !== null ||
    state.physicalCleanup !== undefined ||
    state.cleanupOccurrence !== undefined ||
    state.heartbeatDeadline !== state.startupDeadline
  )
    throw new Error('NanoHost recovery initialization lacks its first granted placement.');
  if (
    !compareAndSetWorkerBackendRecovery(
      { sqlite },
      lease.grant.attemptId,
      null,
      canonicalJsonText(state)
    ) &&
    !isDeepStrictEqual(readNanoHostRecoveryLease(sqlite, lease).proof, state)
  )
    throw new Error('NanoHost recovery initialization already advanced.');
}

/** Applies a recovery decision against the exact Core observation and current Native proof. */
export function applyNanoHostRecoveryMutation(
  sqlite: Database.Database,
  input: NanoHostRecoveryMutation,
  verifyOriginalPlacement?: (session: WorkerBackendSessionRecord) => boolean,
  cleanupReaders?: NanoHostCleanupProofReaders
): WorkerBackendSessionRecord {
  assertControlProductWriter(sqlite);
  const observedAt = nanoHostRecoveryClockSchema.parse(input.observedAt);
  const { session, proof, attempt } = readNanoHostRecoveryLease(sqlite, input.lease);
  if (
    !isDeepStrictEqual(session, input.expectedSession) ||
    !isDeepStrictEqual(proof, input.expectedRecovery)
  )
    throw new Error('NanoHost recovery ownership changed.');
  const owner = { sqlite };
  const key = { attemptId: session.attemptId, now: () => observedAt };
  if (input.kind === 'retire-orphan')
    throw new Error('NanoHost orphan retirement requires the original Core Audit decision.');
  if (input.kind === 'finish-cleanup') {
    if (attempt.phase !== 'closing' || session.state !== 'physical-cleaned')
      throw new Error('NanoHost recovery has no completed physical cleanup.');
    if (session.workspaceHandoffState !== 'complete')
      throw new Error('NanoHost recovery Workspace handoff is incomplete.');
    const target = getNanoHostRuntimeTarget(owner, session.runtimeTargetId);
    if (
      !target ||
      !readNanoHostPhysicalCleanupReceipt(sqlite, input.lease, target, verifyOriginalPlacement)
    )
      throw new Error('NanoHost recovery physical cleanup receipt is unavailable.');
    return transitionWorkerBackendSessionState(owner, {
      ...key,
      fromState: 'physical-cleaned',
      toState: 'cleaned',
    });
  }
  if (input.kind === 'transition') {
    const target = getNanoHostRuntimeTarget(owner, session.runtimeTargetId);
    if (
      !target ||
      !isDeepStrictEqual(target, input.target) ||
      !target.ready ||
      !target.freshEmpty ||
      !target.predecessorFenced ||
      !target.physicalEpoch ||
      !isEntityId('hepoch', target.physicalEpoch) ||
      target.deploymentId !== session.deploymentId ||
      attempt.phase === 'open' ||
      !includesOriginalCleanupGeneration(input.lease, session, {
        connectionGeneration: target.connectionGeneration,
        physicalEpoch: target.physicalEpoch,
      })
    )
      throw new Error('NanoHost recovery placement changed.');
    if (input.cleanupResult?.kind === 'worker-retirement-covered') {
      const covered = input.cleanupResult;
      if (
        input.toState !== 'physical-cleaned' ||
        input.cleanupOccurrence ||
        input.cleanupUnknownRequestId ||
        attempt.phase !== 'closing' ||
        proof.physicalCleanup ||
        ![
          'materializing',
          'materialized',
          'launching',
          'cleanup-pending',
          'cleanup-failed',
        ].includes(session.state)
      )
        throw new Error('NanoHost retirement acknowledgement has no original closing owner.');
      return sqlite.transaction(() => {
        const coordinate = cleanupReaders?.readRetirementCover?.(covered);
        if (
          !coordinate ||
          !verifyOriginalPlacement?.(session) ||
          !includesCleanupPlacement(input.lease, session, { ...coordinate, observedAt }, target)
        )
          throw new Error('NanoHost retirement coverage cannot prove original cleanup.');
        if (session.state !== 'cleanup-pending') {
          transitionWorkerBackendSessionState(owner, {
            ...key,
            fromState: session.state,
            toState: 'cleanup-pending',
          });
        }
        const changed = transitionWorkerBackendSessionState(owner, {
          ...key,
          fromState: 'cleanup-pending',
          toState: 'physical-cleaned',
        });
        writeRecovery(sqlite, session, proof, {
          ...proof,
          physicalCleanup: {
            ...coordinate,
            observedAt,
            proofKind: 'worker-retirement-coverage',
            retirementRef: covered.retirementRef,
            coverDigest: covered.coverDigest,
          },
        });
        return changed;
      })();
    }
    const occurrence = input.cleanupOccurrence;
    if (
      occurrence &&
      (input.toState !== 'cleanup-pending' ||
        proof.cleanupOccurrence !== undefined ||
        !verifyOriginalPlacement?.(session) ||
        !isDeepStrictEqual(
          prepareNanoHostCleanupOccurrence(session, target, occurrence.firstOperation),
          occurrence
        ))
    )
      throw new Error('NanoHost recovery cleanup occurrence conflicts with its target.');
    // Boot can restore either outstanding claim state. An unknown result records only its clock.
    if (input.cleanupUnknownRequestId !== undefined) {
      const original = proof.cleanupOccurrence;
      if (
        input.toState !== 'cleanup-pending' ||
        (session.state !== 'cleanup-pending' && session.state !== 'cleanup-failed') ||
        occurrence ||
        input.cleanupResult ||
        proof.physicalCleanup ||
        !original ||
        input.cleanupUnknownRequestId !== original.deleteRequestId ||
        observedAt < target.observedAt ||
        !verifyOriginalPlacement?.(session) ||
        !isDeepStrictEqual(
          prepareNanoHostCleanupOccurrence(session, target, original.firstOperation),
          original
        )
      )
        throw new Error('NanoHost unknown cleanup observation conflicts with its original claim.');
      if (proof.cleanupUnknownAt) return session;
      if (observedAt < session.updatedAt)
        throw new Error('NanoHost unknown cleanup observation predates its original claim.');
      return sqlite.transaction(() => {
        if (!compareAndSetWorkerBackendUpdatedAt({ sqlite }, session, observedAt))
          throw new Error('NanoHost unknown cleanup claim changed before acknowledgement.');
        writeRecovery(sqlite, session, proof, { ...proof, cleanupUnknownAt: observedAt });
        return { ...session, updatedAt: observedAt };
      })();
    }
    if (input.toState === 'physical-cleaned') {
      const original = proof.cleanupOccurrence;
      const result = input.cleanupResult;
      const sameTarget =
        !original ||
        (target.identityId === original.identityId &&
          target.connectionGeneration >= original.connectionGeneration);
      let proved = false;
      switch (result?.kind) {
        case 'deleted':
          proved =
            !!original &&
            result.requestId === original.deleteRequestId &&
            target.physicalEpoch === session.originPhysicalEpoch &&
            isDeepStrictEqual(
              prepareNanoHostCleanupOccurrence(session, target, original.firstOperation),
              original
            );
          break;
        case 'idle-deleted':
          proved =
            attempt.phase === 'closed' &&
            sameTarget &&
            (!original || result.requestId === original.deleteRequestId) &&
            target.physicalEpoch === session.originPhysicalEpoch &&
            result.observedAt === observedAt &&
            isDeepStrictEqual(cleanupReaders?.readIdleDelete?.(session), result);
          break;
        case 'harness-close':
          proved =
            !original &&
            !proof.physicalCleanup &&
            attempt.phase === 'closing' &&
            cleanupReaders?.verifyHarnessClose?.() === true;
          break;
        case 'workspace-cleaned':
          proved =
            attempt.phase === 'closing' &&
            sameTarget &&
            cleanupReaders?.verifyWorkspaceCleanup?.(result, session, target) === true;
          break;
      }
      if (!proved || !verifyOriginalPlacement?.(session))
        throw new Error('NanoHost recovery cleanup has no exact original physical result.');
    }
    return sqlite.transaction(() => {
      const recovered =
        input.toState === 'physical-cleaned' &&
        input.cleanupResult &&
        session.state === 'cleanup-failed';
      if (recovered)
        transitionWorkerBackendSessionState(owner, {
          ...key,
          fromState: 'cleanup-failed',
          toState: 'cleanup-pending',
        });
      const changed = transitionWorkerBackendSessionState(owner, {
        ...key,
        fromState: recovered ? 'cleanup-pending' : session.state,
        toState: input.toState,
      });
      if (occurrence)
        writeRecovery(sqlite, session, proof, { ...proof, cleanupOccurrence: occurrence });
      if (input.toState === 'physical-cleaned') {
        writeRecovery(sqlite, session, proof, {
          ...proof,
          physicalCleanup: {
            observedAt,
            connectionGeneration: target.connectionGeneration,
            physicalEpoch: target.physicalEpoch!,
            ...(input.cleanupResult?.kind === 'deleted'
              ? { proofKind: 'cleanup-occurrence' as const }
              : {}),
          },
        });
      }
      return changed;
    })();
  }
  if (input.kind === 'workspace-handoff') {
    if (attempt.phase === 'open' || !session.physicalCleanedAt)
      throw new Error('NanoHost recovery handoff has no physical result.');
    return markWorkerBackendWorkspaceHandoffComplete(owner, key);
  }
  if (input.kind === 'needs-evidence') {
    // Boot can fence reconnect while Core still owns the open attempt and its exclusion.
    const expectedPhase = input.failedReadOnlyRestore ? 'open' : 'closing';
    if (
      attempt.phase !== expectedPhase ||
      (input.failedReadOnlyRestore &&
        (session.state !== 'launching' || session.workspaceHandoffState !== 'complete'))
    )
      throw new Error('NanoHost evidence hold does not match the observed attempt.');
    writeRecovery(sqlite, session, proof, { ...proof, recoveryState: 'needs-evidence' });
    return session;
  }
  if (input.kind !== 'arm-reconnect') throw new Error('Unknown NanoHost recovery stage.');
  const classifiedAt = nanoHostRecoveryClockSchema.parse(input.classifiedAt);
  const recoveryDeadline =
    proof.recoveryDeadline ??
    new Date(
      Math.min(Date.parse(input.lease.grant.deadline), Date.parse(classifiedAt) + 300_000)
    ).toISOString();
  if (
    attempt.phase !== 'open' ||
    session.state !== 'launching' ||
    session.workspaceHandoffState !== 'complete' ||
    proof.lastWorkerSequence === null ||
    proof.lastWorkerSequence < 1 ||
    proof.workerProcessKeyHash === null ||
    proof.recoveryState === 'needs-evidence' ||
    recoveryDeadline > input.lease.grant.deadline ||
    recoveryDeadline <= observedAt
  )
    throw new Error('NanoHost reconnect authority changed.');
  writeRecovery(sqlite, session, proof, {
    ...proof,
    recoveryState: 'awaiting-reconnect',
    recoveryDeadline,
  });
  return session;
}

/** Called inside the accepted Native heartbeat transaction after its original sequence decision. */
export function recordNanoHostRecoveryHeartbeat(
  sqlite: Database.Database,
  lease: NanoHostRecoveryLease,
  input: {
    readonly sequence: number;
    readonly acceptedAt: string;
    readonly processKeyHash?: string;
    readonly reconnectProcessKeyHash?: string;
  }
): void {
  assertControlProductWriter(sqlite);
  const { attempt, proof, session } = readNanoHostRecoveryLease(sqlite, lease);
  const acceptedAt = nanoHostRecoveryClockSchema.parse(input.acceptedAt);
  if (
    attempt.phase !== 'open' ||
    session.state !== 'launching' ||
    acceptedAt >= lease.grant.deadline ||
    (proof.lastAcceptedHeartbeatAt !== null && acceptedAt < proof.lastAcceptedHeartbeatAt) ||
    (proof.lastWorkerSequence !== null && input.sequence <= proof.lastWorkerSequence) ||
    (input.processKeyHash !== undefined &&
      (input.sequence !== 0 || proof.workerProcessKeyHash !== null))
  )
    throw new Error('NanoHost heartbeat liveness changed.');

  if (proof.recoveryState === 'awaiting-reconnect') {
    const target = getNanoHostRuntimeTarget({ sqlite }, session.runtimeTargetId);
    const presented = Buffer.from(input.reconnectProcessKeyHash ?? '');
    const retained = Buffer.from(proof.workerProcessKeyHash ?? '');
    if (
      !proof.recoveryDeadline ||
      proof.recoveryDeadline <= acceptedAt ||
      proof.lastWorkerSequence === null ||
      input.sequence !== proof.lastWorkerSequence + 1 ||
      presented.length !== 43 ||
      retained.length !== 43 ||
      !timingSafeEqual(presented, retained) ||
      session.workspaceHandoffState !== 'complete' ||
      !target ||
      !target.ready ||
      !target.freshEmpty ||
      !target.predecessorFenced ||
      target.deploymentId !== session.deploymentId ||
      target.physicalEpoch !== session.originPhysicalEpoch
    )
      throw new NanoHostRecoveryRefusal('reconnect-authority');
  } else if (
    proof.recoveryState !== null ||
    input.reconnectProcessKeyHash !== undefined ||
    acceptedAt >= proof.heartbeatDeadline
  ) {
    throw new Error('NanoHost heartbeat liveness changed.');
  }

  writeRecovery(
    sqlite,
    session,
    proof,
    NanoHostWorkerRecoveryState.parse({
      ...proof,
      heartbeatDeadline: new Date(Date.parse(acceptedAt) + proof.heartbeatTimeoutMs).toISOString(),
      lastAcceptedHeartbeatAt: acceptedAt,
      lastWorkerSequence: input.sequence,
      workerProcessKeyHash: input.processKeyHash ?? proof.workerProcessKeyHash,
      recoveryState: null,
      recoveryDeadline: null,
    })
  );
}

function writeRecovery(
  sqlite: Database.Database,
  session: WorkerBackendSessionRecord,
  expected: NanoHostWorkerRecoveryState,
  next: NanoHostWorkerRecoveryState
) {
  if (
    !compareAndSetWorkerBackendRecovery(
      { sqlite },
      session.attemptId,
      canonicalJsonText(expected),
      canonicalJsonText(next)
    )
  )
    throw new Error('NanoHost recovery liveness changed.');
}
