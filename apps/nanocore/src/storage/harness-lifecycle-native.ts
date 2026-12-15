import { isEntityId, readRetainedV1 } from '@openkit/protocol';
import type Database from 'better-sqlite3';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { requireAgentEnvironmentPackageSnapshot } from '../runtime/aep-snapshot-ledger.js';
import {
  isSandboxReleaseRefusalFenced,
  sandboxReleaseRefusalExecutionId,
} from '../runtime/core-journal-records.js';
import { nonClosedSandboxAttempts } from '../runtime/idle-cleanup-records.js';
import { readNanoHostWorkspaceCaptureAnchors } from '../runtime/nanohost-capture-anchors.js';
import type { NanoHostIdleSandboxAuthority } from '../runtime/nanohost-harness.js';
import * as records from '../runtime/nanohost-harness-records.js';
import { getNanoHostRuntimeTarget } from '../runtime/nanohost-runtime-target-records.js';
import {
  getWorkerStorageBinding,
  resolveWorkerStorageWorkSlotRef,
  wipeDeletedWorkspaceVolumes,
  workerStorageDefaultWorkSlotRef,
} from '../runtime/worker-storage-bindings.js';

import {
  listWorkspaceReconciliationRecords,
  verifyWorkspaceCaptureAtGateInDb,
} from '../runtime/workspace-reconciliation-read.js';
import {
  assertControlProductWriter,
  ControlProductPreconditionError,
} from './control-product-writer.js';
import { controlStoreDriverFailure } from './control-store-config.js';
import { presentControlFacts } from './control-store-input.js';
import { openControlStoreProductReadHandle } from './control-store-product-records.js';
import { bindWorkspaceSqlite, type CoreDb, readWorkspaceLifecycle } from './db.js';
import { workspaceDbPath } from './fs-layout.js';
import {
  type ControlHarnessLifecycleInput,
  ControlHarnessLifecycleInputSchema,
  HarnessLifecycleRefusal,
} from './harness-lifecycle-codecs.js';
import { runSingleFileTransaction } from './lifecycle-commit-p03.js';
import { readNanoHostDesiredObject } from './nanohost-desired-objects-native.js';
import { matchesNanoHostCleanupInspection } from './nanohost-recovery-native.js';
import { recordDurableOriginalCommitInTransaction } from './receipt-table-writes.js';
import {
  expireAllocatingSandboxesInTransaction,
  listEligibleSandboxDeleteRepeats,
  pinBusySurvivingSandboxesAtBootInTransaction,
  reserveSandboxDeleteRepeatInTransaction,
  resolveWorkerStorageWriterHoldInTransaction,
} from './sandbox-allocation-native.js';
import {
  adoptIdleSandboxInTransaction,
  bindIdleParticipantInTransaction,
  closeSandboxParticipantInTransaction,
  joinSandboxParticipantInTransaction,
  settleP3UnknownOperationInTransaction,
  settleParticipantRun,
  withdrawOrContradictP3InspectionInTransaction,
} from './sandbox-participant-native.js';
import {
  beginSandboxStopInTransaction,
  completeSandboxStopAtomicInTransaction,
} from './sandbox-stop-atomic.js';
import { recordSandboxTurnAdmission, recordSandboxTurnSession } from './sandbox-turn-admission.js';

export const PARTICIPANT_OWNER: records.NanoHostParticipantOwner =
  Object.freeze<records.NanoHostParticipantOwner>({
    bindParticipant: bindIdleParticipantInTransaction,
    settleParticipantRun,
    joinParticipant: (sqlite, input) => joinSandboxParticipantInTransaction(sqlite, input),
    closeParticipant: (sqlite, input) => closeSandboxParticipantInTransaction(sqlite, input),
    withdrawP3Inspection: (sqlite, input) =>
      withdrawOrContradictP3InspectionInTransaction(sqlite, input),
    settleP3Operation: (sqlite, input) => settleP3UnknownOperationInTransaction(sqlite, input),
    beginSandboxStop: (sqlite, input) => beginSandboxStopInTransaction(sqlite, input),
    completeSandboxStop: (sqlite, input) => completeSandboxStopAtomicInTransaction(sqlite, input),
    recordTurnAdmission: (sqlite, input, participantId, timestamp) =>
      recordSandboxTurnAdmission(sqlite, input, participantId, timestamp),
    recordTurnSession: (sqlite, input) => recordSandboxTurnSession(sqlite, input),
  });

/** Applies a Harness tuple on the admitted owner. Mixed decisions require the Core binding. */
export function applyControlHarnessLifecycle(
  owner: CoreDb | { readonly scope?: never; readonly sqlite: Database.Database },
  input: ControlHarnessLifecycleInput,
  admitted?: {
    readonly coreDb: CoreDb;
    readonly idleSandbox?: NanoHostIdleSandboxAuthority;
    readonly releaseWorkspace?: ReturnType<typeof bindWorkspaceSqlite>;
    readonly readReleaseHostProof?: (
      originals: readonly NonNullable<ReturnType<typeof records.getWorkerBackendSession>>[],
      proof: records.NanoHostHeldSandboxRelease
    ) => false | { readonly storageOutcome?: 'available' | 'lost' | 'inspect_unreadable' };
  }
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
      case 'harness.claim-idle-capture-drain':
        if (owner.scope === 'core' || !admitted) break;
        owner.sqlite.transaction(() => claimIdleCaptureDrain(admitted.coreDb, input, owner))();
        return null;
      case 'operation.queue':
        if (admitted)
          return records.queueNanoHostHarnessOperation(
            admitted.coreDb,
            input,
            owner,
            PARTICIPANT_OWNER
          );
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
              { owner, participantOwner: PARTICIPANT_OWNER }
            )
          )();
        break;
      case 'operation.settle':
        if (admitted)
          return records.settleNanoHostHarnessOperation(
            admitted.coreDb,
            input,
            owner,
            PARTICIPANT_OWNER
          );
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
      case 'sandbox.remove-by-binding': {
        const workspace = admitted?.releaseWorkspace;
        const readHost = admitted?.readReleaseHostProof;
        const first = input.proof?.workspaceCleanupReceipts[0];
        if (!first || !workspace?.sqlite.inTransaction || !readHost) return 'incomplete';
        return runSingleFileTransaction(
          owner.sqlite,
          () => ({ kind: 'proceed', evidence: input }),
          () => {},
          (_, original) => {
            const readBack = (bindingRef: string, proof: records.NanoHostHeldSandboxRelease) => {
              const anchors = readNanoHostWorkspaceCaptureAnchors(owner, bindingRef);
              const receipts = new Map(
                proof.workspaceCleanupReceipts.map((x) => [x.attemptId, x.receipt])
              );
              if (
                !anchors.length ||
                anchors.length !== receipts.size ||
                receipts.size !== proof.workspaceCleanupReceipts.length
              )
                return false;
              const originals: NonNullable<ReturnType<typeof records.getWorkerBackendSession>>[] =
                [];
              for (const anchor of anchors) {
                const session = records.getWorkerBackendSession(owner, anchor.attemptId);
                const receipt = receipts.get(anchor.attemptId);
                if (!session || !receipt || session.workspaceId !== workspace.workspaceId)
                  return false;
                if (!matchesNanoHostCleanupInspection(workspace, receipt, session, 'completed'))
                  return false;
                originals.push(session);
              }
              return readHost(originals, proof);
            };
            return original.kind === 'sandbox.remove-by-binding'
              ? records.removeNanoHostSandboxRuntimeByBinding(
                  owner,
                  original.sandboxBindingRef,
                  PARTICIPANT_OWNER,
                  original.proof,
                  readBack
                )
              : records.removeNanoHostSandboxRuntimeForHarness(
                  owner,
                  original.harnessInstanceId,
                  PARTICIPANT_OWNER,
                  original.proof,
                  readBack,
                  records.getWorkerBackendSession(owner, first.attemptId)?.sandboxBindingRef
                );
          }
        );
      }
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
        records.fenceNanoHostSandboxRuntime(owner, presentControlFacts(input), PARTICIPANT_OWNER);
        return null;
      case 'sandbox.pin-boot-busy':
        pinBusySurvivingSandboxesAtBootInTransaction(owner.sqlite, { timestamp: input.timestamp });
        return null;
      case 'sandbox.expire-allocating':
        expireAllocatingSandboxesInTransaction(owner.sqlite, {
          runtimeTargetId: input.runtimeTargetId,
          now: input.timestamp,
        });
        return null;
      case 'sandbox.resolve-writer-hold':
        resolveWorkerStorageWriterHoldInTransaction(owner.sqlite, input, (binding) => {
          const { observer } = input;
          const target = getNanoHostRuntimeTarget(owner, binding.runtimeTargetId);
          if (
            !target?.ready ||
            !target.predecessorFenced ||
            target.deploymentId !== binding.deploymentId ||
            target.targetId !== observer.targetId ||
            target.physicalEpoch !== observer.physicalEpoch ||
            target.connectionGeneration !== observer.connectionGeneration
          )
            throw new Error('D13 inspection observer changed.');
        });
        return null;
      case 'sandbox.adopt-idle':
        adoptIdleSandboxInTransaction(
          owner.sqlite,
          {
            sandboxRuntimeId: input.sandboxRuntimeId,
            storageRef: input.storageRef,
            expectedStorageRevision: input.expectedStorageRevision,
            expectedAttachmentGeneration: input.expectedAttachmentGeneration,
            bootId: input.bootId,
            witness: input.witness,
            timestamp: input.timestamp,
          },
          () =>
            beginSandboxStopInTransaction(owner.sqlite, {
              sandboxRuntimeId: input.sandboxRuntimeId,
              stopRequestId: `stop-adoption-unproved:${input.sandboxRuntimeId}`,
              timestamp: input.timestamp,
            })
        );
        return null;
      case 'sandbox.reserve-delete-repeat': {
        // Read without a cutoff: the deciding writer must see the original even at expiry.
        const subject = listEligibleSandboxDeleteRepeats(owner.sqlite, input).find(
          (row) => row.stopRequestId === input.stopRequestId
        );
        if (!subject) return 'inactive';
        const decision = reserveSandboxDeleteRepeatInTransaction(owner.sqlite, {
          sandboxRuntimeId: subject.sandboxRuntimeId,
          deleteRepeatSupported: input.deleteRepeatSupported,
          now: input.timestamp,
        });
        return decision.kind;
      }
      case 'volume.wipe-deleted-workspace':
        wipeDeletedWorkspaceVolumes(owner, {
          workspaceId: input.workspaceId,
          ...(input.volumeRefs ? { volumeRefs: input.volumeRefs } : {}),
          now: input.timestamp,
        });
        return null;
      case 'session-binding.open':
        if (
          admitted &&
          records.isNanoHostHarnessIngressClosed(admitted.coreDb, owner, input.harnessInstanceId)
        )
          throw new Error('NanoHost Harness is not accepting new work.');
        records.openNanoHostHarnessHandle(owner, presentControlFacts(input));
        return null;
      case 'measured-identity.copy':
        records.copyNanoHostMeasuredHarnessIdentity(owner, input);
        return null;
      case 'operation.expire':
        records.expireNanoHostHarnessQueuedOperation(owner, input, PARTICIPANT_OWNER);
        return null;
      case 'operation.unknown':
        records.markNanoHostHarnessOperationUnknown(owner, input, PARTICIPANT_OWNER);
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
        return records.queueNanoHostHarnessOperation(owner, input, owner, PARTICIPANT_OWNER);
      case 'operation.dispatch':
        return records.dispatchNanoHostHarnessOperation(
          owner,
          {
            sandboxIntegrationBindingRef: input.sandboxIntegrationBindingRef,
            ...(input.sandboxBindingRef === undefined
              ? {}
              : { sandboxBindingRef: input.sandboxBindingRef }),
            ...(input.observedAt === undefined ? {} : { now: () => input.observedAt! }),
          },
          { owner, participantOwner: PARTICIPANT_OWNER }
        );
      case 'operation.settle':
        return records.settleNanoHostHarnessOperation(owner, input, owner, PARTICIPANT_OWNER);
      case 'result.acknowledge':
        records.acknowledgeNanoHostHarnessResult(owner, input);
        return null;
    }
  } catch (error) {
    refuseHarnessLifecycle(error);
  }
}

/** Quiesces the sole original participant. This changes no Volume or attempt disposition. */
function refuseHarnessLifecycle(error: unknown): never {
  // Preserve domain messages and the existing capacity facts, never SQL text or bound values.
  if (
    error instanceof Error &&
    !(error instanceof ControlProductPreconditionError) &&
    controlStoreDriverFailure(error) === undefined &&
    (!('code' in error) ||
      error.name === 'TurnStartValidationError' ||
      error.name === 'ExecutionAttemptRefusal')
  ) {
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
  const desired = readNanoHostDesiredObject(coreDb.sqlite, sandbox.targetId, sandboxRuntimeId);
  const hasIdleCleanupExecution =
    coreDb.sqlite
      .prepare(
        `SELECT 1 FROM control_executions
         WHERE id LIKE 'idle-cleanup:%' AND exclusion_refs_json = ? LIMIT 1`
      )
      .get(JSON.stringify([sandbox.binding, sandbox.epoch])) !== undefined;
  if (desired?.want === 'absent' || desired?.want === 'forget' || hasIdleCleanupExecution) {
    throw new ControlProductPreconditionError();
  }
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
  records.restoreIdleSandboxDrainRecords(owner, {
    kind: 'allow-idle-restore',
    sandboxRuntimeId,
    requireIdleBindings: authority !== undefined,
  });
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
    sandbox_compatibility_key AS compatibility, origin_physical_epoch AS epoch, drain_state AS drainState
    FROM sandbox_runtime_records WHERE runtime_target_id=? AND lifecycle_state <> 'stopped'`)
    .all(input.runtimeTargetId) as Array<{
    id: string;
    binding: string;
    compatibility: string;
    epoch: string;
    drainState: string;
  }>;
  const sandbox = targets.find((row) => row.id === input.sandboxRuntimeId);
  const target = owner.sqlite
    .prepare(`SELECT predecessor_fenced AS fenced, ready, fresh_empty AS fresh,
    physical_epoch AS epoch FROM nanohost_runtime_targets WHERE target_id=?`)
    .get(input.runtimeTargetId) as
    | { fenced: number; ready: number; fresh: number; epoch: string | null }
    | undefined;
  if (
    !sandbox ||
    sandbox.binding !== input.sandboxBindingRef ||
    sandbox.compatibility !== input.sandboxCompatibilityKey ||
    sandbox.epoch !== input.originPhysicalEpoch ||
    !target ||
    target.fenced !== 1 ||
    target.ready !== 1 ||
    (input.physicalAbsent && target.fresh !== 1) ||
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
  const bindings = drizzle(owner.sqlite).all(sql`SELECT b.launch_id AS launchId,
    b.harness_handle_id AS harnessHandleId, b.harness_instance_id AS harnessInstanceId,
    h.harness_binding_ref AS harnessBindingRef,h.harness_compatibility_key AS harnessCompatibilityKey,
    b.participant_state AS participantState,b.occupied_turn_id AS currentTurnId,b.occupied_attempt_id AS currentAttemptId,
    b.cleanup_state AS cleanupState,b.native_handle_state AS nativeHandleState,b.native_handle_digest AS nativeHandleDigest
    FROM harness_residency b JOIN harness_instance_records h ON h.harness_instance_id=b.harness_instance_id
    WHERE h.sandbox_runtime_id=${input.sandboxRuntimeId}`) as Array<{
    launchId: string;
    harnessHandleId: string;
    harnessInstanceId: string;
    harnessBindingRef: string;
    harnessCompatibilityKey: string;
    participantState: string | null;
    currentTurnId: string | null;
    currentAttemptId: string | null;
    cleanupState: string;
    nativeHandleState: string;
    nativeHandleDigest: string | null;
  }>;
  const harnesses = records.readIdleSandboxHarnesses(owner, input.sandboxRuntimeId);
  const warmClose = harnesses.find((harness) => harness.warmCloseCleanup)?.harnessInstanceId;
  if (
    bindings.length !== input.bindings.length ||
    new Set(input.bindings.map((b) => b.harnessHandleId)).size !== bindings.length
  )
    refuse();
  for (const binding of bindings) {
    const expected = input.bindings.find((row) => row.harnessHandleId === binding.harnessHandleId);
    if (
      !expected ||
      expected.launchId !== binding.launchId ||
      expected.harnessInstanceId !== binding.harnessInstanceId ||
      expected.harnessBindingRef !== binding.harnessBindingRef ||
      expected.harnessCompatibilityKey !== binding.harnessCompatibilityKey ||
      expected.participantState !== binding.participantState ||
      expected.nativeHandleDigest !==
        (binding.nativeHandleState === 'ready' ? binding.nativeHandleDigest : null) ||
      binding.currentTurnId !== null ||
      binding.currentAttemptId !== null ||
      (!input.physicalAbsent &&
        ((binding.participantState !== 'claimed' &&
          !(binding.participantState === 'closing' && binding.harnessInstanceId === warmClose)) ||
          binding.cleanupState !== 'clean'))
    )
      refuse();
    if (
      coreDb.sqlite
        .prepare(`SELECT 1 FROM scheduler_execution_attempts a
      LEFT JOIN scheduler_admission_entries q ON q.queue_entry_id=a.queue_entry_id
        AND q.workspace_id=a.workspace_id AND q.thread_id=a.thread_id AND q.turn_id=a.turn_id
      WHERE a.launch_id=? AND a.phase<>'closed'
      AND NOT (a.workspace_id=? AND a.thread_id=? AND a.turn_id=? AND q.backend_id IS ?
        AND a.phase='open' AND a.operation_id IS NULL) LIMIT 1`)
        .get(
          binding.launchId,
          input.incoming.workspaceId,
          input.incoming.threadId,
          input.incoming.turnId,
          input.incoming.backendId
        )
    )
      refuse();
  }
  const alreadyDraining = sandbox.drainState === 'draining';
  if (
    (!input.physicalAbsent && harnesses.length === 0) ||
    harnesses.some(
      (h) =>
        h.activeTurnCount !== 0 ||
        (!input.physicalAbsent &&
          ((h.harnessInstanceId !== warmClose && !['idle', 'settled'].includes(h.operationState)) ||
            ((h.lifecycleState !== 'open' ||
              (h.drainState !== 'accepting' &&
                !(alreadyDraining && h.drainState === 'draining'))) &&
              !h.closeCleanupRequired)))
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
  records.assertCurrentSchedulerRetirementSelection(coreDb, {
    attemptId: input.incoming.attemptId,
    stage: 'seal',
    expectedBackendId: input.incoming.backendId,
    expectedPackageSnapshotId: input.incoming.packageSnapshotId,
    expectedScope: input.incoming,
    selectedStorageRevision: (storageRef) =>
      getWorkerStorageBinding(owner, { storageRef })?.revision,
    actualWorkSlotRef: (slot) => nativeWorkSlotRef(owner, slot),
  });
  if (
    !records.claimIdleSandboxDrainRecords(
      owner,
      input.sandboxRuntimeId,
      input.timestamp,
      input.physicalAbsent,
      warmClose,
      alreadyDraining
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
  const binding = drizzle(
    owner.sqlite
  ).get(sql`SELECT workspace_id AS workspaceId, thread_id AS threadId FROM harness_residency
    WHERE harness_handle_id=${input.harnessHandleId} AND launch_id=${input.launchId} AND harness_instance_id=${input.harnessInstanceId}
    AND occupied_attempt_id IS NULL AND occupied_turn_id IS NULL`) as
    | { workspaceId: string; threadId: string }
    | undefined;
  const closed =
    binding &&
    coreDb.sqlite
      .prepare(`SELECT 1 FROM scheduler_execution_attempts WHERE attempt_id=? AND phase='closed'
      AND launch_id=? AND workspace_id=? AND thread_id=?`)
      .get(input.attemptId, input.launchId, binding.workspaceId, binding.threadId);
  if (!closed) throw new Error('Idle capture drain ownership changed.');
  if (!input.memberHandoff) {
    if (!records.claimIdleCaptureDrainRecord(owner, input))
      throw new Error('Idle capture drain ownership changed.');
    return;
  }
  const workspace = readWorkspaceLifecycle(coreDb.sqlite, binding.workspaceId);
  const participant = drizzle(
    owner.sqlite
  ).get(sql`SELECT p.participant_id AS id, p.sandbox_incarnation AS incarnationId
    FROM participant_launches p JOIN sandbox_runtime_records s ON s.sandbox_runtime_id=p.sandbox_incarnation
    WHERE s.sandbox_binding_ref=${input.sandboxBindingRef} AND s.origin_physical_epoch=${input.originPhysicalEpoch} AND s.drain_state='accepting'
    AND s.lifecycle_state='open' AND s.health_state='ready' AND s.cleanup_state='clean'
    AND p.workspace_id=${binding.workspaceId} AND p.db_generation=${workspace?.generation ?? null} AND p.thread_id=${binding.threadId} AND p.launch_id=${input.launchId}
    AND p.harness_instance_id=${input.harnessInstanceId} AND p.harness_handle_id=${input.harnessHandleId} AND p.state='claimed' AND p.schema_version=1
    AND NOT EXISTS (SELECT 1 FROM sandbox_participants peer WHERE peer.sandbox_incarnation=p.sandbox_incarnation
      AND peer.participant_id<>p.participant_id AND peer.state IN ('claimed','closing'))`) as
    | { id: string; incarnationId: string }
    | undefined;
  const anchor = records.getWorkerBackendSession(owner, input.attemptId);
  const residentStorage = records.getWorkerStorageBindingForSandbox(owner, {
    sandboxBindingRef: input.sandboxBindingRef,
  });
  if (
    !participant ||
    workspace?.state !== 'active' ||
    !isEntityId('sp', participant.id) ||
    !anchor ||
    !residentStorage ||
    residentStorage.state !== 'attached'
  )
    throw new Error('Warm handoff does not match the exact idle participant.');
  let workspaceReader: ReturnType<typeof openControlStoreProductReadHandle> | undefined;
  let residentCapabilityIds: readonly string[];
  let collectionIds: readonly string[];
  try {
    workspaceReader = openControlStoreProductReadHandle(
      workspaceDbPath(coreDb.dataRoot, binding.workspaceId),
      { kind: 'workspace', workspaceId: binding.workspaceId }
    );
    const workspaceDb = bindWorkspaceSqlite(
      workspaceReader.sqlite,
      coreDb.dataRoot,
      binding.workspaceId
    );
    collectionIds = verifyWorkspaceCaptureAtGateInDb(
      workspaceDb,
      anchor,
      'successor',
      input.successorAttemptId
    ).map(({ identity }) => identity.collectionId);
    residentCapabilityIds = requireAgentEnvironmentPackageSnapshot(
      workspaceDb,
      binding.workspaceId,
      anchor.packageSnapshotId
    ).snapshot.backend.requiredCapabilities;
  } finally {
    workspaceReader?.sqlite.close();
  }
  records.assertCurrentSchedulerRetirementSelection(coreDb, {
    attemptId: input.successorAttemptId!,
    stage: 'seal',
    expectedWorkspaceId: binding.workspaceId,
    warmHandoff: true,
    residentStorage: {
      workspaceId: residentStorage.workspaceId,
      storageRef: residentStorage.storageRef,
    },
    actualWorkSlotRef: (slot) => nativeWorkSlotRef(owner, slot),
    residentCapabilityIds,
  });
  if (!records.claimIdleCaptureDrainRecord(owner, input))
    throw new Error('Idle capture drain ownership changed.');
  recordDurableOriginalCommitInTransaction(owner.sqlite, {
    originalKey: `participant-output:${participant.id}`,
    ownerModule: 'Execution',
    objectName: 'SandboxParticipant',
    committedState: 'Captured',
    intent: {
      participantId: participant.id,
      incarnationId: participant.incarnationId,
      harnessInstanceId: input.harnessInstanceId,
      collectionIds,
    },
    committedAt: new Date().toISOString(),
  });
  closeSandboxParticipantInTransaction(owner.sqlite, {
    sandboxRuntimeId: participant.incarnationId,
    participantId: participant.id,
    phase: 'begin',
    timestamp: new Date().toISOString(),
  });
}

/** Derives the work slot that a sealed successor actually gets from the seal owner's storage bindings. */
function nativeWorkSlotRef(
  owner: Parameters<typeof getWorkerStorageBinding>[0],
  slot: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly responsibleUserId: string;
    readonly storageRef?: string;
    readonly reuseWorkSlotRef?: string;
  }
): string {
  const storage =
    slot.storageRef && getWorkerStorageBinding(owner, { storageRef: slot.storageRef });
  return storage
    ? resolveWorkerStorageWorkSlotRef(storage, {
        threadId: slot.threadId,
        responsibleUserId: slot.responsibleUserId,
        ...(slot.reuseWorkSlotRef ? { reuseWorkSlotRef: slot.reuseWorkSlotRef } : {}),
      })
    : workerStorageDefaultWorkSlotRef(slot.workspaceId, slot.threadId);
}

/** Retains the two original environment-lineage stages, exact current value and original binding identities inside the native deciding section. */
function publishRuntimeCheckVersion(
  owner: { readonly sqlite: Database.Database },
  input: Extract<
    ControlHarnessLifecycleInput,
    { kind: 'session-binding.initialize-check-versions' | 'session-binding.append-check-version' }
  >
): void {
  const row = drizzle(
    owner.sqlite
  ).get(sql`SELECT schema_version AS schemaVersion,runtime_env_check_versions_json AS versions
    FROM harness_handles WHERE harness_handle_id=${input.harnessHandleId} AND harness_instance_id=${input.harnessInstanceId} AND launch_id=${input.launchId}`) as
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
