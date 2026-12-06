import { isDeepStrictEqual } from 'node:util';
import { isEntityId, readRetainedV1 } from '@openkit/protocol';
import type Database from 'better-sqlite3';
import {
  isSandboxReleaseRefusalFenced,
  sandboxReleaseRefusalExecutionId,
} from '../runtime/core-journal-records.js';
import { requireSchedulerExecutionAttempt } from '../runtime/execution-attempt-records.js';
import { readNanoHostCreateReservationState } from '../runtime/execution-journal.js';
import { nonClosedSandboxAttempts } from '../runtime/idle-cleanup-records.js';
import { readNanoHostWorkspaceCaptureAnchors } from '../runtime/nanohost-capture-anchors.js';
import {
  readCreateOccurrence,
  readCreateOrReservationOccurrence,
} from '../runtime/nanohost-create-journal.js';
import { createNanoHostEffectRequest } from '../runtime/nanohost-effect-identity.js';
import type { NanoHostIdleSandboxAuthority } from '../runtime/nanohost-harness.js';
import * as records from '../runtime/nanohost-harness-records.js';
import {
  readOriginalNanoHostInspectionNoSend,
  readOriginalNanoHostRetirementProof,
} from '../runtime/nanohost-retirement-proof-records.js';
import { getNanoHostRuntimeTarget } from '../runtime/nanohost-runtime-target-records.js';
import {
  getWorkerBackendSession,
  readNanoHostOriginalPlacement,
} from '../runtime/worker-backend-session-records.js';
import { getWorkerStorageBinding } from '../runtime/worker-storage-binding-records.js';
import { listWorkspaceReconciliationRecords } from '../runtime/workspace-reconciliation-read.js';
import { readAppliedNanoHostPhysicalEpochFence } from './command-request-records.js';
import { commandInputHash, presentControlFacts } from './control-store-input.js';
import {
  ControlProductPreconditionError,
  openControlStoreProductReadHandle,
} from './control-store-product-records.js';
import { assertControlProductWriter } from './control-store-products.js';
import { type CoreDb, openAdmittedWorkspaceReadDb, readWorkspaceLifecycle } from './db.js';
import { workspaceDbPath } from './fs-layout.js';
import {
  type ControlHarnessLifecycleInput,
  ControlHarnessLifecycleInputSchema,
  HarnessLifecycleRefusal,
} from './harness-lifecycle-codecs.js';
import { readNanoHostRecoveryLease } from './nanohost-recovery-native.js';
import { readRetainedNanoHostSubmission } from './nanohost-submitted-lease.js';
import {
  applyWorkerRetirementCoverage,
  readWorkerRetirementCoverRequest,
} from './worker-retirement-coverage-native.js';

/** Applies a Harness tuple on the admitted owner. Mixed decisions require the Core binding. */
export function applyControlHarnessLifecycle(
  owner: CoreDb | { readonly scope?: never; readonly sqlite: Database.Database },
  input: ControlHarnessLifecycleInput,
  admitted?: { readonly coreDb: CoreDb; readonly idleSandbox?: NanoHostIdleSandboxAuthority }
) {
  assertControlProductWriter(owner.sqlite);
  if (
    owner.scope === 'core' &&
    !owner.sqlite
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='harness_instance_records'")
      .get()
  )
    throw new ControlProductPreconditionError();
  try {
    switch (input.kind) {
      case 'sandbox.claim-idle-drain':
      case 'sandbox.restore-admission': {
        if (owner.scope === 'core' || !admitted?.idleSandbox) break;
        const authority = admitted.idleSandbox;
        return owner.sqlite.transaction(() => {
          const target = getNanoHostRuntimeTarget(owner, authority.target.targetId);
          if (
            !target?.ready ||
            !target.predecessorFenced ||
            !target.freshEmpty ||
            target.identityId !== authority.target.identityId ||
            target.deploymentId !== authority.target.deploymentId ||
            target.connectionGeneration !== authority.target.connectionGeneration ||
            target.physicalEpoch !== authority.target.physicalEpoch
          ) {
            if (input.kind === 'sandbox.restore-admission') return null;
            throw new Error('NanoHost idle Sandbox eviction changed before drain claim.');
          }
          if (input.kind === 'sandbox.claim-idle-drain') {
            if (input.runtimeTargetId !== target.targetId)
              throw new Error('NanoHost idle Sandbox eviction changed before drain claim.');
            claimIdleSandboxDrain(admitted.coreDb, input, owner);
          } else if (authority.rollback) {
            restoreSandboxAdmission(admitted.coreDb, input.sandboxRuntimeId, owner, authority);
          }
          return null;
        })();
      }
      case 'worker-retirement.cover': {
        if (owner.scope === 'core' || !admitted) break;
        const core = admitted.coreDb;
        const read = () =>
          readWorkerRetirementCoverRequest(core, input.attemptId, input.expectedRevision);
        const request = read();
        if (!request || commandInputHash(request) !== input.requestDigest)
          throw new ControlProductPreconditionError();
        applyWorkerRetirementCoverage(
          owner,
          request,
          {
            verifyRelease: (kind) => {
              if (!isDeepStrictEqual(read(), request)) throw new ControlProductPreconditionError();
              if (kind === 'replay') return;
              if (request.proof.stop.proofKind === 'exact') {
                const lease = readRetainedNanoHostSubmission(core, input.attemptId)?.lease;
                const occurrence =
                  lease && readNanoHostRecoveryLease(owner.sqlite, lease).proof.cleanupOccurrence;
                if (
                  !occurrence ||
                  occurrence.deleteRequestId !== request.proof.stop.requestId ||
                  occurrence.physicalEpoch !== request.proof.stop.originPhysicalEpoch ||
                  occurrence.connectionGeneration !== request.proof.observer.connectionGeneration ||
                  occurrence.identityId !== request.proof.observer.identityId ||
                  occurrence.deploymentId !== request.proof.observer.deploymentId ||
                  occurrence.targetId !== request.proof.observer.targetId
                )
                  throw new ControlProductPreconditionError();
              }
              const attempt = requireSchedulerExecutionAttempt(core, input.attemptId);
              const session = getWorkerBackendSession(owner, attempt.attemptId);
              if (
                attempt.phase !== 'closing' ||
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
            },
            ...(input.storageInspection ? { inspectDetachedBytes: input.storageInspection } : {}),
          },
          input.timestamp
        );
        return null;
      }
      case 'sandbox.seal-stopped-ingress':
        if (owner.scope === 'core' || !admitted) break;
        owner.sqlite.transaction(() => sealStoppedSandboxIngress(admitted.coreDb, owner, input))();
        return null;
      case 'harness.claim-idle-capture-drain':
        if (owner.scope === 'core' || !admitted) break;
        owner.sqlite.transaction(() => claimIdleCaptureDrain(admitted.coreDb, input, owner))();
        return null;
      case 'operation.queue':
        if (admitted) return records.queueNanoHostHarnessOperation(admitted.coreDb, input, owner);
        break;
      case 'operation.dispatch':
        if (admitted)
          return owner.sqlite.transaction(() =>
            records.dispatchNanoHostHarnessOperation(
              admitted.coreDb,
              {
                sandboxIntegrationBindingRef: input.sandboxIntegrationBindingRef,
                ...(input.sandboxBindingRef === undefined
                  ? {}
                  : { sandboxBindingRef: input.sandboxBindingRef }),
                ...(input.observedAt === undefined ? {} : { now: () => input.observedAt! }),
              },
              { owner }
            )
          )();
        break;
      case 'operation.settle':
        if (admitted) return records.settleNanoHostHarnessOperation(admitted.coreDb, input, owner);
        break;
      case 'runtime.create':
        if (
          admitted &&
          (records.isRc2SandboxIngressSealed(owner, input.sandboxRuntimeId) ||
            isSandboxReleaseRefusalFenced(
              admitted.coreDb,
              sandboxReleaseRefusalExecutionId(
                input.runtimeTargetId,
                input.originPhysicalEpoch,
                input.sandboxBindingRef
              )
            ))
        )
          throw new Error('NanoHost retained Sandbox is not admitting a new Harness.');
        records.createNanoHostHarnessRuntime(owner, presentControlFacts(input));
        return null;
      case 'sandbox.remove-for-harness':
        records.removeNanoHostSandboxRuntimeForHarness(owner, input.harnessInstanceId);
        return null;
      case 'sandbox.remove-by-binding':
        records.removeNanoHostSandboxRuntimeByBinding(owner, input.sandboxBindingRef);
        return null;
      case 'harness.drain':
        records.drainNanoHostHarnessAdmission(owner, input);
        return null;
      case 'session-binding.initialize-check-versions':
      case 'session-binding.append-check-version':
        publishRuntimeCheckVersion(owner, input);
        return null;
      case 'sandbox.drain':
        records.drainNanoHostSandboxAdmission(owner, input);
        return null;
      case 'sandbox.fence':
        records.fenceNanoHostSandboxRuntime(owner, presentControlFacts(input));
        return null;
      case 'session-binding.open':
        if (
          admitted &&
          records.isNanoHostHarnessIngressClosed(admitted.coreDb, owner, input.harnessInstanceId)
        )
          throw new Error('NanoHost Harness is not accepting new work.');
        records.openNanoHostAgentSessionBinding(owner, presentControlFacts(input));
        return null;
      case 'measured-identity.copy':
        records.copyNanoHostMeasuredHarnessIdentity(owner, input);
        return null;
      case 'operation.expire':
        records.expireNanoHostHarnessQueuedOperation(owner, input);
        return null;
      case 'operation.unknown':
        records.markNanoHostHarnessOperationUnknown(owner, input);
        return null;
    }
  } catch (error) {
    refuseHarnessLifecycle(error);
  }

  if (owner.scope !== 'core') throw new ControlProductPreconditionError();
  try {
    switch (input.kind) {
      case 'sandbox.claim-idle-drain':
        claimIdleSandboxDrain(owner, input);
        return null;
      case 'harness.claim-idle-capture-drain':
        claimIdleCaptureDrain(owner, input);
        return null;
      case 'sandbox.restore-admission':
        restoreSandboxAdmission(owner, input.sandboxRuntimeId);
        return null;
      case 'operation.queue':
        return records.queueNanoHostHarnessOperation(owner, input);
      case 'operation.dispatch':
        return records.dispatchNanoHostHarnessOperation(owner, {
          sandboxIntegrationBindingRef: input.sandboxIntegrationBindingRef,
          ...(input.sandboxBindingRef === undefined
            ? {}
            : { sandboxBindingRef: input.sandboxBindingRef }),
          ...(input.observedAt === undefined ? {} : { now: () => input.observedAt! }),
        });
      case 'operation.settle':
        return records.settleNanoHostHarnessOperation(owner, input);
      case 'result.acknowledge':
        records.acknowledgeNanoHostHarnessResult(owner, input);
        return null;
    }
  } catch (error) {
    refuseHarnessLifecycle(error);
  }
}

/** Quiesces the sole original participant. This changes no Volume or attempt disposition. */
function sealStoppedSandboxIngress(
  coreDb: CoreDb,
  owner: { sqlite: Database.Database },
  input: Extract<ControlHarnessLifecycleInput, { kind: 'sandbox.seal-stopped-ingress' }>
): void {
  const attempt = requireSchedulerExecutionAttempt(coreDb, input.attemptId);
  const anchor = getWorkerBackendSession(owner, input.attemptId);
  const placement = readNanoHostOriginalPlacement(
    owner,
    `worker_backend_sessions:${input.attemptId}`
  );
  const stop = input.stop;
  if (
    attempt.phase !== 'closing' ||
    !attempt.backendId ||
    attempt.fenceRef !== input.fenceRef ||
    !anchor ||
    !placement ||
    placement.attachment.kind !== 'attached' ||
    stop.state !== 'deleted' ||
    !stop.writerObservation ||
    stop.sandboxId !== placement.sandboxId ||
    stop.incarnationId !== placement.incarnationId ||
    stop.originPhysicalEpoch !== placement.originalEpoch ||
    stop.requestId !==
      createNanoHostEffectRequest(anchor, input.attemptId, 'sandbox.delete', {
        attemptId: input.attemptId,
        sandboxId: placement.sandboxId,
      }).requestId
  )
    throw new ControlProductPreconditionError();

  const target = getNanoHostRuntimeTarget(owner, placement.targetId);
  const generation = readWorkspaceLifecycle(coreDb.sqlite, attempt.workspaceId)?.generation;
  if (
    generation == null ||
    anchor.agentSessionId !== attempt.agentSessionId ||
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
          const pin = readCreateOrReservationOccurrence(workspace, generation, attempt, placement);
          const occurrence = readCreateOccurrence(workspace, attempt);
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
      recorded.placementDigest !== commandInputHash(anchor.originalPlacement) ||
      recorded.claim.sandboxIncarnation !== placement.incarnationId ||
      recorded.claim.dbGeneration !== generation ||
      recorded.observer.targetId !== placement.targetId ||
      recorded.observer.identityId !== placement.hostId ||
      recorded.observer.deploymentId !== placement.deploymentId ||
      recorded.observer.connectionGeneration !== input.observingGeneration ||
      !isDeepStrictEqual(recorded.stop, stop))
  )
    throw new ControlProductPreconditionError();
  if (
    !create ||
    readNanoHostCreateReservationState(create.original.control, create.original.carriage) !==
      'requested' ||
    !target?.ready ||
    !target.physicalEpoch ||
    target.identityId !== placement.hostId ||
    target.deploymentId !== placement.deploymentId ||
    (recorded && target.connectionGeneration > input.observingGeneration
      ? stop.proofKind === 'epoch-fenced' && target.physicalEpoch === stop.originPhysicalEpoch
      : target.physicalEpoch !== stop.observingPhysicalEpoch ||
        target.connectionGeneration !== input.observingGeneration) ||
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
          input.fenceRef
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
  records.sealRc2SandboxHarnessIngress(owner, {
    incarnationId: placement.incarnationId,
    workspaceId: attempt.workspaceId,
    dbGeneration: placement.dbGeneration,
    creatorAttemptId: attempt.attemptId,
    agentSessionId: anchor.agentSessionId,
    threadId: attempt.threadId,
    turnId: attempt.turnId,
    placementRef: `worker_backend_sessions:${attempt.attemptId}`,
    storageRef,
    generation: attachmentGeneration,
    workSlotRef: binding.currentWorkSlotRef,
    ...(recorded ? { expectedClaim: recorded.claim } : {}),
  });
  if (input.noSendInspection && recorded)
    records.expireNanoHostSealedInspectionSlot(
      owner,
      recorded.claim,
      input.noSendInspection,
      input.timestamp
    );
}

function refuseHarnessLifecycle(error: unknown): never {
  // Preserve domain messages and the existing capacity facts, never SQL text or bound values.
  if (error instanceof Error && !('code' in error)) {
    const capacity =
      'reasonCode' in error &&
      error.reasonCode === 'busy' &&
      'exhaustedBound' in error &&
      error.exhaustedBound === 'sandbox.activeTurns';
    throw new HarnessLifecycleRefusal(error.message, capacity ? 'sandbox.activeTurns' : undefined);
  }
  throw error;
}

/** Restores the exact two-table admission tuple while its current Core proof remains inside the native savepoint. */
function restoreSandboxAdmission(
  coreDb: CoreDb,
  sandboxRuntimeId: string,
  owner: { readonly sqlite: Database.Database } = coreDb,
  authority?: NanoHostIdleSandboxAuthority
): void {
  const sandbox = owner.sqlite
    .prepare(`SELECT sandbox_binding_ref AS binding, runtime_target_id AS targetId,
      origin_physical_epoch AS epoch, drain_state AS drain, updated_at AS updatedAt
      FROM sandbox_runtime_records WHERE sandbox_runtime_id=?`)
    .get(sandboxRuntimeId) as
    | { binding: string; targetId: string; epoch: string; drain: string; updatedAt: string }
    | undefined;
  if (
    !sandbox ||
    (authority &&
      (sandbox.targetId !== authority.target.targetId ||
        sandbox.epoch !== authority.target.physicalEpoch ||
        sandbox.binding !== authority.rollback?.sandboxBindingRef ||
        sandbox.updatedAt !== authority.rollback.claimedAt ||
        sandbox.drain !== 'draining'))
  )
    return;
  const anchors = readNanoHostWorkspaceCaptureAnchors(owner, sandbox.binding);
  const attempts = new Set(anchors.map((anchor) => anchor.attemptId));
  // Capture dispositions are observations, never Workspace writes or a retained Main authorization boolean.
  for (const workspaceId of new Set(anchors.map((anchor) => anchor.workspaceId))) {
    let reader: ReturnType<typeof openControlStoreProductReadHandle> | undefined;
    try {
      reader = openControlStoreProductReadHandle(workspaceDbPath(coreDb.dataRoot, workspaceId), {
        kind: 'workspace',
        workspaceId,
      });
      if (
        listWorkspaceReconciliationRecords(reader, workspaceId).some(
          (record) =>
            record.id.startsWith('wrr_capture_') &&
            attempts.has(String(record.backendHandleSummary.attemptId)) &&
            record.stateAfter !== 'recovered'
        )
      )
        return;
    } catch {
      // Optional restoration fails closed when its anchored Workspace disposition cannot be read.
      return;
    } finally {
      reader?.sqlite.close();
    }
  }
  records.restoreIdleSandboxDrainRecords(owner, sandboxRuntimeId, authority !== undefined);
}

/** Rechecks current physical residency, occupancy and exact handed-off bindings before the original reversible two-table claim. */
function claimIdleSandboxDrain(
  coreDb: CoreDb,
  input: Extract<ControlHarnessLifecycleInput, { kind: 'sandbox.claim-idle-drain' }>,
  owner: { readonly sqlite: Database.Database } = coreDb
): void {
  function refuse(): never {
    throw new Error('NanoHost idle Sandbox eviction changed before drain claim.');
  }
  const targets = owner.sqlite
    .prepare(`SELECT sandbox_runtime_id AS id, sandbox_binding_ref AS binding,
    sandbox_compatibility_key AS compatibility, origin_physical_epoch AS epoch
    FROM sandbox_runtime_records WHERE runtime_target_id=?`)
    .all(input.runtimeTargetId) as Array<{
    id: string;
    binding: string;
    compatibility: string;
    epoch: string;
  }>;
  const sandbox = targets[0];
  const target = owner.sqlite
    .prepare(`SELECT predecessor_fenced AS fenced, ready, fresh_empty AS fresh,
    physical_epoch AS epoch FROM nanohost_runtime_targets WHERE target_id=?`)
    .get(input.runtimeTargetId) as
    | { fenced: number; ready: number; fresh: number; epoch: string | null }
    | undefined;
  if (
    targets.length !== 1 ||
    !sandbox ||
    sandbox.id !== input.sandboxRuntimeId ||
    sandbox.binding !== input.sandboxBindingRef ||
    sandbox.compatibility !== input.sandboxCompatibilityKey ||
    sandbox.epoch !== input.originPhysicalEpoch ||
    !target ||
    target.fenced !== 1 ||
    target.ready !== 1 ||
    target.fresh !== 1 ||
    !target.epoch ||
    !isEntityId('hepoch', target.epoch) ||
    (target.epoch !== sandbox.epoch) !== input.physicalAbsent
  )
    refuse();
  if (
    nonClosedSandboxAttempts(
      coreDb,
      input.incoming.backendId,
      { scope: input.incoming, snapshotId: input.incoming.packageSnapshotId },
      input.runtimeTargetId,
      input.originPhysicalEpoch,
      sandbox.id,
      owner
    ).length > 0
  )
    refuse();
  if (
    input.physicalAbsent &&
    coreDb.sqlite
      .prepare(
        "SELECT 1 FROM scheduler_execution_attempts WHERE binding_ref=? AND phase<>'closed' LIMIT 1"
      )
      .get(input.sandboxBindingRef)
  )
    refuse();
  const bindings = owner.sqlite
    .prepare(`SELECT b.agent_session_id AS agentSessionId,
    b.agent_session_runtime_binding_id AS agentSessionRuntimeBindingId, b.harness_instance_id AS harnessInstanceId,
    h.harness_binding_ref AS harnessBindingRef,h.harness_compatibility_key AS harnessCompatibilityKey,
    b.lifecycle_state AS lifecycleState,b.current_turn_id AS currentTurnId,b.current_attempt_id AS currentAttemptId,
    b.cleanup_state AS cleanupState,b.native_handle_state AS nativeHandleState,b.native_handle_digest AS nativeHandleDigest
    FROM agent_session_runtime_bindings b JOIN harness_instance_records h ON h.harness_instance_id=b.harness_instance_id
    WHERE h.sandbox_runtime_id=?`)
    .all(input.sandboxRuntimeId) as Array<{
    agentSessionId: string;
    agentSessionRuntimeBindingId: string;
    harnessInstanceId: string;
    harnessBindingRef: string;
    harnessCompatibilityKey: string;
    lifecycleState: string;
    currentTurnId: string | null;
    currentAttemptId: string | null;
    cleanupState: string;
    nativeHandleState: string;
    nativeHandleDigest: string | null;
  }>;
  if (
    bindings.length !== input.bindings.length ||
    new Set(input.bindings.map((b) => b.agentSessionRuntimeBindingId)).size !== bindings.length
  )
    refuse();
  for (const binding of bindings) {
    const expected = input.bindings.find(
      (row) => row.agentSessionRuntimeBindingId === binding.agentSessionRuntimeBindingId
    );
    if (
      !expected ||
      expected.agentSessionId !== binding.agentSessionId ||
      expected.harnessInstanceId !== binding.harnessInstanceId ||
      expected.harnessBindingRef !== binding.harnessBindingRef ||
      expected.harnessCompatibilityKey !== binding.harnessCompatibilityKey ||
      expected.lifecycleState !== binding.lifecycleState ||
      expected.nativeHandleDigest !==
        (binding.nativeHandleState === 'ready' ? binding.nativeHandleDigest : null) ||
      binding.currentTurnId !== null ||
      binding.currentAttemptId !== null ||
      (!input.physicalAbsent &&
        binding.lifecycleState !== 'closed' &&
        (binding.lifecycleState !== 'open' || binding.cleanupState !== 'clean'))
    )
      refuse();
    if (
      coreDb.sqlite
        .prepare(`SELECT 1 FROM scheduler_execution_attempts a
      LEFT JOIN scheduler_admission_entries q ON q.queue_entry_id=a.queue_entry_id
        AND q.workspace_id=a.workspace_id AND q.thread_id=a.thread_id AND q.turn_id=a.turn_id
      WHERE a.agent_session_id=? AND a.phase<>'closed'
      AND NOT (a.workspace_id=? AND a.thread_id=? AND a.turn_id=? AND q.backend_id IS ?
        AND a.phase='open' AND a.operation_id IS NULL) LIMIT 1`)
        .get(
          binding.agentSessionId,
          input.incoming.workspaceId,
          input.incoming.threadId,
          input.incoming.turnId,
          input.incoming.backendId
        )
    )
      refuse();
  }
  const harnesses = owner.sqlite
    .prepare(`SELECT active_turn_count AS active,operation_state AS operationState,
    lifecycle_state AS lifecycle,drain_state AS drain,
    (lifecycle_state='failed' AND drain_state='draining' AND operation='session.close' AND operation_state='settled'
    AND json_extract(result_json,'$.disposition')='refused' AND json_extract(result_json,'$.body.reasonCode')='cleanup_required'
    AND EXISTS(SELECT 1 FROM agent_session_runtime_bindings b WHERE b.harness_instance_id=harness_instance_records.harness_instance_id
    AND b.agent_session_id=json_extract(command_body_json,'$.agentSessionId')
    AND b.agent_session_runtime_binding_id=json_extract(command_body_json,'$.agentSessionRuntimeBindingId'))) AS cleanup
    FROM harness_instance_records WHERE sandbox_runtime_id=?`)
    .all(input.sandboxRuntimeId) as Array<{
    active: number;
    operationState: string;
    lifecycle: string;
    drain: string;
    cleanup: number | null;
  }>;
  if (
    (!input.physicalAbsent && harnesses.length === 0) ||
    harnesses.some(
      (h) =>
        h.active !== 0 ||
        (!input.physicalAbsent &&
          (!['idle', 'settled'].includes(h.operationState) ||
            ((h.lifecycle !== 'open' || h.drain !== 'accepting') && h.cleanup !== 1)))
    )
  )
    refuse();
  if (
    input.replacementStorage &&
    !owner.sqlite
      .prepare('SELECT 1 FROM worker_storage_bindings WHERE storage_ref=? AND revision=?')
      .get(input.replacementStorage.storageRef, input.replacementStorage.revision)
  )
    refuse();
  if (
    !records.claimIdleSandboxDrainRecords(
      owner,
      input.sandboxRuntimeId,
      input.timestamp,
      input.physicalAbsent
    )
  )
    refuse();
}

/** Retains the original Workspace-first, Core-second idle capture drain with its current healthy physical binding checks. */
function claimIdleCaptureDrain(
  coreDb: CoreDb,
  input: Extract<ControlHarnessLifecycleInput, { kind: 'harness.claim-idle-capture-drain' }>,
  owner: { readonly sqlite: Database.Database } = coreDb
): void {
  // The binding is Native and the closed attempt is Core: compare both inside the deciding commit.
  const binding = owner.sqlite
    .prepare(`SELECT workspace_id AS workspaceId, thread_id AS threadId FROM agent_session_runtime_bindings
    WHERE agent_session_runtime_binding_id=? AND agent_session_id=? AND harness_instance_id=?
    AND current_attempt_id IS NULL AND current_turn_id IS NULL`)
    .get(input.agentSessionRuntimeBindingId, input.agentSessionId, input.harnessInstanceId) as
    | { workspaceId: string; threadId: string }
    | undefined;
  const closed =
    binding &&
    coreDb.sqlite
      .prepare(`SELECT 1 FROM scheduler_execution_attempts WHERE attempt_id=? AND phase='closed'
      AND agent_session_id=? AND workspace_id=? AND thread_id=?`)
      .get(input.attemptId, input.agentSessionId, binding.workspaceId, binding.threadId);
  if (!closed || !records.claimIdleCaptureDrainRecord(owner, input))
    throw new Error('Idle capture drain ownership changed.');
}

/** Retains the two original environment-lineage stages, exact current value and original binding identities inside the native deciding section. */
function publishRuntimeCheckVersion(
  owner: { readonly sqlite: Database.Database },
  input: Extract<
    ControlHarnessLifecycleInput,
    { kind: 'session-binding.initialize-check-versions' | 'session-binding.append-check-version' }
  >
): void {
  const row = owner.sqlite
    .prepare(`SELECT schema_version AS schemaVersion,runtime_env_check_versions_json AS versions
    FROM agent_session_runtime_bindings WHERE agent_session_runtime_binding_id=? AND harness_instance_id=? AND agent_session_id=?`)
    .get(input.agentSessionRuntimeBindingId, input.harnessInstanceId, input.agentSessionId) as
    | { schemaVersion: unknown; versions: string | null }
    | undefined;
  if (!row || row.versions !== input.expectedVersionsJson)
    throw new Error('Original credential binding lineage is unavailable.');
  readRetainedV1(row, () => row);
  let next: string | null;
  if (input.kind === 'session-binding.initialize-check-versions') {
    next = input.versions === null ? null : JSON.stringify(input.versions);
  } else {
    let versions: unknown;
    try {
      versions = JSON.parse(row.versions!);
      if (!Array.isArray(versions)) throw new Error('Invalid comparison lineage.');
      for (const version of versions)
        ControlHarnessLifecycleInputSchema.retainedRuntimeEnvCheckVersion.parse(version);
    } catch {
      throw new Error('Original credential binding lineage is unavailable.');
    }
    if (!Array.isArray(versions))
      throw new Error('Original credential binding lineage is unavailable.');
    versions.push(input.version);
    next = JSON.stringify(versions);
  }
  if (!records.writeHarnessEnvCheckVersions(owner, input, next))
    throw new Error('Credential replacement lineage changed.');
}
