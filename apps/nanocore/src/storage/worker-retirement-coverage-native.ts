import { isDeepStrictEqual } from 'node:util';
import { canonicalJsonText, isEntityId, readRetainedV1 } from '@openkit/protocol';
import type Database from 'better-sqlite3';
import {
  requireSchedulerExecutionAttempt,
  type SchedulerExecutionAttemptRecord,
} from '../runtime/execution-attempt-records.js';
import type { ExecutionStepRef } from '../runtime/execution-step-journal.js';
import { readOriginalNanoHostEffectCensus } from '../runtime/nanohost-create-journal.js';
import {
  type NanoHostRetirementProof,
  readOriginalNanoHostRetirementProof,
} from '../runtime/nanohost-retirement-proof-records.js';
import {
  getWorkerBackendSession,
  type WorkerBackendSessionRecord,
} from '../runtime/worker-backend-session-records.js';
import type { WorkerEnvironmentStorageInspection } from '../runtime/worker-environment-runtime-effects.js';
import {
  getWorkerStorageBinding,
  releaseWorkerStorageAttachment,
} from '../runtime/worker-storage-binding-records.js';
import { readAppliedNanoHostPhysicalEpochFence } from './command-request-records.js';
import { commandInputHash } from './control-store-input.js';
import { ControlProductPreconditionError } from './control-store-product-records.js';
import { assertControlProductWriter } from './control-store-products.js';
import { type CoreDb, openAdmittedWorkspaceReadDb, type WorkspaceDb } from './db.js';
import { NanoHostWorkerRetirementCoveredSchema } from './nanohost-recovery-codecs.js';

type NativeDb = { readonly sqlite: Database.Database };

export interface WorkerRetirementCoverRequest {
  readonly retirementRef: ExecutionStepRef;
  readonly proof: NanoHostRetirementProof;
  readonly closedIngressDigest: string;
  readonly expectedRevision: number;
}

/** Rereads the sole charged original and binding before a qualified Stop can be retained. */
export function readOriginalWorkerRetirementPin(
  db: NativeDb,
  session: WorkerBackendSessionRecord,
  writer: NonNullable<NanoHostRetirementProof['stop']['writerObservation']>
) {
  const placement = session.originalPlacement;
  const volume = getWorkerStorageBinding(db, { storageRef: writer.storageRef });
  if (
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
  const rows = db.sqlite
    .prepare(`SELECT participant_id AS participantId, original_launch_ref AS originalLaunchRef,
    sandbox_incarnation AS sandboxIncarnation, db_generation AS dbGeneration FROM sandbox_participants original
    WHERE workspace_id=? AND db_generation=? AND sandbox_id=? AND sandbox_incarnation=? AND attempt_id=?
    AND agent_session_id=? AND thread_id=? AND turn_id=? AND role='worker' AND original_placement_ref=?
    AND storage_ref=? AND attachment_generation=? AND work_slot_ref=? AND state IN ('claimed','closing') AND schema_version=1
    AND NOT EXISTS (SELECT 1 FROM sandbox_participants peer WHERE peer.sandbox_incarnation=original.sandbox_incarnation
      AND peer.participant_id<>original.participant_id AND peer.state IN ('claimed','closing')) LIMIT 2`)
    .all(
      session.workspaceId,
      placement.dbGeneration,
      placement.sandboxId,
      placement.incarnationId,
      session.attemptId,
      session.agentSessionId,
      session.threadId,
      session.turnId,
      `worker_backend_sessions:${session.attemptId}`,
      volume.storageRef,
      volume.attachmentGeneration,
      volume.currentWorkSlotRef
    ) as NanoHostRetirementProof['claim'][];
  const claim = rows[0];
  if (
    rows.length !== 1 ||
    !claim ||
    !isEntityId('sp', claim.participantId) ||
    !/^[0-9a-f]{64}$/.test(claim.originalLaunchRef)
  )
    return null;
  return { placementDigest: commandInputHash(placement), claim, expectedRevision: volume.revision };
}

/** The sole original Workspace owner supplies the closure snapshot, not a live current placement. */
export function readWorkerRetirementCoverRequest(
  coreDb: CoreDb,
  attemptId: string,
  expectedRevision: number
) {
  const attempt = requireSchedulerExecutionAttempt(coreDb, attemptId);
  if (attempt.phase === 'open' || !attempt.fenceRef) return null;
  const workspace = openAdmittedWorkspaceReadDb(coreDb.dataRoot, attempt.workspaceId);
  try {
    return workspace.sqlite
      .transaction(() => {
        const original = readOriginalNanoHostRetirementProof(workspace, attempt);
        if (original?.state !== 'completed' || original.proof.fenceRef !== attempt.fenceRef)
          return null;
        const census = readOriginalNanoHostEffectCensus(workspace, attempt);
        if (
          !census ||
          census.create.requestId !== original.proof.createRequestId ||
          (original.proof.stop.proofKind === 'exact'
            ? commandInputHash(original.proof.stop) !== original.proof.fenceRef
            : !readAppliedNanoHostPhysicalEpochFence(
                coreDb,
                {
                  deploymentId: original.proof.observer.deploymentId,
                  runtimeTargetId: original.proof.observer.targetId,
                  physicalEpoch: original.proof.stop.originPhysicalEpoch,
                  minimumGeneration: census.create.connectionGeneration,
                },
                original.proof.fenceRef
              ))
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
        return {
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
      })
      .deferred();
  } finally {
    workspace.sqlite.close();
  }
}

type StoredOriginal = WorkerRetirementCoverRequest & {
  readonly memberDigest: string;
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

/** Reads the original cover before inspecting any mutable generation or runtime row. */
export function readWorkerRetirementCoverage(db: NativeDb, request: WorkerRetirementCoverRequest) {
  const { retirementKey, physicalKey } = coordinate(request);
  const rows = db.sqlite
    .prepare(`SELECT member_key AS memberKey, physical_key AS physicalKey,
    record_json AS recordJson, schema_version AS schemaVersion FROM worker_retirement_coverage
    WHERE retirement_ref=? ORDER BY member_key LIMIT 3`)
    .all(retirementKey) as {
    memberKey: string;
    physicalKey: string;
    recordJson: string;
    schemaVersion: number;
  }[];
  if (rows.length === 0) return null;
  const [original, member] = rows;
  if (
    rows.length !== 2 ||
    original?.memberKey !== 'original' ||
    member?.memberKey !== `participant:${request.proof.claim.participantId}` ||
    rows.some((row) => row.physicalKey !== physicalKey)
  )
    throw new ControlProductPreconditionError();
  const retained = readRetainedV1(
    original,
    () => JSON.parse(original.recordJson) as StoredOriginal
  );
  const participant = readRetainedV1(member, () => JSON.parse(member.recordJson) as unknown);
  const { disposition, releaseRevision, memberDigest, ...identity } = retained;
  if (
    !isDeepStrictEqual(identity, request) ||
    commandInputHash(participant) !== memberDigest ||
    !['idle', 'detached-unknown'].includes(disposition) ||
    releaseRevision !== request.expectedRevision + 1
  )
    throw new ControlProductPreconditionError();
  return { retirementRef: request.retirementRef, disposition, releaseRevision };
}

/** Joins the committed original receipt, with no lookup of the live Sandbox or the current Volume. */
export function readOriginalWorkerRetirementCover(
  db: NativeDb,
  workspace: WorkspaceDb,
  attempt: SchedulerExecutionAttemptRecord
) {
  const original = readOriginalNanoHostRetirementProof(workspace, attempt);
  if (
    attempt.phase === 'open' ||
    original?.state !== 'completed' ||
    original.proof.fenceRef !== attempt.fenceRef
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
    ...request
  } = stored;
  if (!readWorkerRetirementCoverage(db, request)) return null;
  const acknowledgement = NanoHostWorkerRetirementCoveredSchema.parse({
    kind: 'worker-retirement-covered',
    retirementRef: request.retirementRef,
    coverDigest: commandInputHash(request),
  });
  return { acknowledgement, proof: original.proof };
}

export function readOriginalWorkerRetirementCoverOnRoot(
  db: NativeDb,
  dataRoot: string,
  attempt: SchedulerExecutionAttemptRecord
) {
  const workspace = openAdmittedWorkspaceReadDb(dataRoot, attempt.workspaceId);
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
export function applyWorkerRetirementCoverage(
  db: NativeDb,
  request: WorkerRetirementCoverRequest,
  authority: {
    verifyRelease(kind: 'first' | 'replay'): void;
    readonly inspectDetachedBytes?: WorkerEnvironmentStorageInspection;
  },
  observedAt: string
) {
  assertControlProductWriter(db.sqlite);
  const { retirementKey, physicalKey, writer, workspaceId } = coordinate(request);
  return db.sqlite.transaction(() => {
    const previous = readWorkerRetirementCoverage(db, request);
    authority.verifyRelease(previous ? 'replay' : 'first');
    if (previous) return { kind: 'already-covered' as const, ...previous };
    const { proof } = request;
    const original = getWorkerBackendSession(db, proof.attemptId);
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
      storage.currentThreadId !== original.threadId ||
      storage.currentAgentSessionId !== original.agentSessionId ||
      storage.runtimeTargetId !== original.runtimeTargetId ||
      storage.deploymentId !== original.deploymentId ||
      !['attached', 'unknown'].includes(storage.state)
    )
      throw new ControlProductPreconditionError();
    const member = db.sqlite
      .prepare(`SELECT workspace_id, db_generation, sandbox_id, sandbox_incarnation,
      participant_id, original_launch_ref, original_placement_ref, attempt_id, role, thread_id,
      turn_id, agent_session_id, work_slot_ref, agent_session_runtime_binding_id, harness_instance_id,
      harness_sequence, volume_id, volume_generation, storage_ref, attachment_generation FROM sandbox_participants p
      WHERE workspace_id=? AND db_generation=? AND sandbox_id=? AND sandbox_incarnation=?
      AND participant_id=? AND original_launch_ref=? AND original_placement_ref=? AND attempt_id=?
      AND agent_session_id=? AND thread_id=? AND turn_id=? AND work_slot_ref=? AND role='worker'
      AND storage_ref=? AND attachment_generation=? AND volume_id=? AND volume_generation=?
      AND state='closing' AND schema_version=1
      AND NOT EXISTS (SELECT 1 FROM sandbox_participants peer WHERE peer.sandbox_incarnation=p.sandbox_incarnation
        AND peer.participant_id<>p.participant_id AND peer.state IN ('claimed','closing'))`)
      .get(
        workspaceId,
        proof.claim.dbGeneration,
        placement.sandboxId,
        placement.incarnationId,
        proof.claim.participantId,
        proof.claim.originalLaunchRef,
        `worker_backend_sessions:${proof.attemptId}`,
        proof.attemptId,
        original.agentSessionId,
        original.threadId,
        original.turnId,
        storage.currentWorkSlotRef,
        storage.storageRef,
        storage.attachmentGeneration,
        placement.attachment.volumeId,
        placement.attachment.volumeGeneration
      );
    if (
      !member ||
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
    const bytes = authority.inspectDetachedBytes;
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
    if (idle) {
      releaseWorkerStorageAttachment(db, {
        cleanupProved: true,
        expectedRevision: storage.revision,
        attachmentGeneration: storage.attachmentGeneration,
        storageRef: storage.storageRef,
        sandboxBindingRef: original.sandboxBindingRef,
        now: observedAt,
        initializedTargets: activeTargets.map((target) => ({ ...target, initialized: true })),
      });
    } else {
      const detached = db.sqlite
        .prepare(`UPDATE worker_storage_bindings SET state='unknown', revision=revision+1,
        current_agent_session_id=NULL, current_thread_id=NULL, current_work_slot_ref=NULL,
        current_sandbox_binding_ref=NULL, updated_at=? WHERE storage_ref=? AND revision=?
        AND attachment_generation=? AND current_sandbox_binding_ref=? AND state IN ('attached','unknown')`)
        .run(
          observedAt,
          storage.storageRef,
          storage.revision,
          storage.attachmentGeneration,
          original.sandboxBindingRef
        );
      if (detached.changes !== 1) throw new ControlProductPreconditionError();
    }
    if (
      db.sqlite
        .prepare(`UPDATE sandbox_participants SET state='disposed' WHERE participant_id=?
      AND sandbox_incarnation=? AND state='closing'`)
        .run(proof.claim.participantId, placement.incarnationId).changes !== 1
    )
      throw new ControlProductPreconditionError();
    db.sqlite
      .prepare(`DELETE FROM sandbox_runtime_records WHERE sandbox_runtime_id=?
      AND sandbox_binding_ref=? AND runtime_target_id=? AND origin_physical_epoch=?`)
      .run(
        placement.incarnationId,
        original.sandboxBindingRef,
        original.runtimeTargetId,
        original.originPhysicalEpoch
      );
    const receipt: StoredOriginal = {
      ...request,
      disposition: idle ? 'idle' : 'detached-unknown',
      releaseRevision: storage.revision + 1,
      memberDigest: commandInputHash(member),
    };
    const insert = db.sqlite.prepare(`INSERT INTO worker_retirement_coverage
      (retirement_ref, member_key, physical_key, record_json, schema_version) VALUES (?, ?, ?, ?, 1)`);
    insert.run(retirementKey, 'original', physicalKey, canonicalJsonText(receipt));
    insert.run(
      retirementKey,
      `participant:${proof.claim.participantId}`,
      physicalKey,
      canonicalJsonText(member)
    );
    const readback = readWorkerRetirementCoverage(db, request);
    if (!readback) throw new ControlProductPreconditionError();
    return { kind: 'covered' as const, ...readback };
  })();
}
