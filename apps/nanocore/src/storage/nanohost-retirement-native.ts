import { isDeepStrictEqual } from 'node:util';
import { canonicalJsonText, isEntityId, readRetainedV1 } from '@openkit/protocol';
import type Database from 'better-sqlite3';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import {
  isIdleDeleteReceiptFor,
  localCoreJournalIntent,
  settleCoreIdleDeleteReceipt,
} from '../runtime/core-journal-records.js';
import {
  requireSchedulerExecutionAttempt,
  type SchedulerExecutionAttemptRecord,
} from '../runtime/execution-attempt-records.js';
import {
  CORE_WORKSPACE_RECOVERY_EXECUTION_DEFINITION,
  readExecutionJournalInvocation,
  readExecutionJournalLinkedInspections,
  readExecutionJournalRoot,
  readNanoHostCreateReservationState,
  retirementInspectionRef,
  settleRetirementInspectionResult,
  writeRetirementInspectionStep,
} from '../runtime/execution-journal.js';
import {
  readConsumedIdleDelete,
  readIdleDeleteAuthority,
  readIdleDeleteEvidence,
} from '../runtime/execution-reconciler.js';
import type { ExecutionStepRef } from '../runtime/execution-step-journal.js';
import { nonClosedSandboxAttempts } from '../runtime/idle-cleanup-records.js';
import {
  type NanoHostRetirementProof,
  readCreateOccurrence,
  readCreateOrReservationOccurrence,
  readOriginalNanoHostEffectCensus,
  readOriginalNanoHostInspectionNoSend,
  readOriginalNanoHostRetirementProof,
} from '../runtime/nanohost-create-journal.js';
import {
  deriveNanoHostSandboxDeleteRequestId,
  type NanoHostCreatorSession,
  nanoHostIncarnationIdFromBackendSessionId,
  workerEnvironmentEffectRequestId,
} from '../runtime/nanohost-effect-identity.js';
import {
  claimIdleSandboxDrainRecords,
  expireNanoHostSealedInspectionSlot,
  type NanoHostParticipantOwner,
  sealRc2SandboxHarnessIngress,
  transitionNanoHostParticipantClaims,
} from '../runtime/nanohost-harness-records.js';
import { getNanoHostRuntimeTarget } from '../runtime/nanohost-runtime-target-records.js';
import {
  getWorkerBackendSession,
  listWorkerBackendSessions,
  readNanoHostCreatorForSession,
  readNanoHostOriginalPlacement,
  readNanoHostOriginalPlacementForSandbox,
  type WorkerBackendSessionRecord,
} from '../runtime/worker-backend-session-records.js';
import type { WorkerEnvironmentStorageInspection } from '../runtime/worker-environment-runtime-effects.js';
import {
  getWorkerStorageBinding,
  getWorkerStorageBindingForSandbox,
} from '../runtime/worker-storage-binding-records.js';
import { readAppliedNanoHostPhysicalEpochFence } from './command-request-records.js';
import {
  assertControlProductWriter,
  ControlProductPreconditionError,
} from './control-product-writer.js';
import { commandInputHash } from './control-store-input.js';
import {
  type ControlCoreRetirementInspectionIntent,
  type ControlCoreRetirementInspectionResult,
  type CoreJournalDesiredBridge,
  CoreJournalRefusal,
  type CoreJournalWorkerHooks,
  type RetirementInspectionIntent,
  RetirementInspectionIntentSchema,
  RetirementInspectionReceiptSchema,
  requireNanoHostJournalResultReplay,
} from './core-journal-codecs.js';
import {
  type CoreDb,
  openAdmittedWorkspaceReadDb,
  readWorkspaceLifecycle,
  type WorkspaceDb,
} from './db.js';
import type { ControlHarnessLifecycleInput } from './harness-lifecycle-codecs.js';
import { evaluateRetainedExactStopForIdleDelete } from './host-desired-obligations.js';
import {
  readHostNativeHandoffOutboxRow,
  readNanoHostDesiredObject,
} from './nanohost-desired-objects-native.js';
import { NanoHostWorkerRetirementCoveredSchema } from './nanohost-recovery-codecs.js';
import { readNanoHostRecoveryLease } from './nanohost-recovery-native.js';
import { readRetainedNanoHostSubmission } from './nanohost-submitted-lease.js';

type OriginalPlacement = NonNullable<WorkerBackendSessionRecord['originalPlacement']>;

/** Authorize Native release from the original committed Host proof. Core consumption follows Native stop. */
export function readIdleReleaseAuthorization(
  core: CoreDb,
  session: WorkerBackendSessionRecord,
  creator: NanoHostCreatorSession
) {
  const occurrence = readIdleDeleteEvidence(core, session, creator);
  if (!occurrence) return null;
  const { root, original, requestId } = occurrence;
  if (root.phase === 'closed') {
    // Late Delete admission can already have consumed a retained stop.
    const completed = occurrence.consumed;
    return completed && { result: completed.result, observer: completed.observer, pending: false };
  }
  if (
    original.state !== 'intent' ||
    original.carriage.bindingRef !== session.sandboxBindingRef ||
    creator.sandboxBindingRef !== session.sandboxBindingRef
  )
    return null;
  const targetId = session.runtimeTargetId;
  const sandboxId = nanoHostIncarnationIdFromBackendSessionId(creator.backendSessionId);
  const handoff = readHostNativeHandoffOutboxRow(
    core.sqlite,
    targetId,
    sandboxId,
    'sandbox-runtime'
  );
  if (
    handoff?.state !== 'pending' ||
    handoff.originalKey !== requestId ||
    !handoff.projection.observer ||
    handoff.projection.observer.deploymentId !== session.deploymentId ||
    handoff.projection.observer.identityId !== creator.originalPlacement?.hostId
  )
    return null;
  const desired = readNanoHostDesiredObject(core.sqlite, targetId, sandboxId);
  if (
    desired?.kind !== 'sandbox' ||
    desired.spec.deleteRequestId !== requestId ||
    desired.spec.sandboxBindingRef !== session.sandboxBindingRef
  )
    return null;
  const stop = evaluateRetainedExactStopForIdleDelete(desired, {
    deleteRequestId: requestId,
    sandboxId,
    originPhysicalEpoch: session.originPhysicalEpoch,
    observer: handoff.projection.observer,
  });
  if (
    !stop ||
    !('state' in stop.result) ||
    !isIdleDeleteReceiptFor(original, stop) ||
    !isDeepStrictEqual(stop.result, handoff.projection.receiptResult)
  )
    return null;
  return { result: stop.result, observer: stop.observer, pending: true };
}

interface HeldRetirementReaders {
  readonly requireAttempt: typeof requireSchedulerExecutionAttempt;
  readonly readRetirementProof: typeof readOriginalNanoHostRetirementProof;
  readonly hashPlacement: (placement: OriginalPlacement) => string;
}

function idleRetirementMemberIds(
  rows: readonly {
    readonly state: 'claimed' | 'closing' | 'disposed';
    readonly participant_id: string;
  }[]
): { readonly claimed: string[]; readonly retained: string[] } {
  return {
    claimed: rows
      .filter((member) => member.state === 'claimed')
      .map((member) => member.participant_id),
    retained: rows
      .filter((member) => member.state !== 'disposed')
      .map((member) => member.participant_id),
  };
}

function indexRetirementSessions(
  sessions: readonly WorkerBackendSessionRecord[]
): ReadonlyMap<string, WorkerBackendSessionRecord> {
  return new Map(sessions.map((item) => [item.attemptId, item]));
}

/** Reads the exact original Stop or its qualified replacement evidence in session order. */
function readHeldRetirementStop(
  input: {
    readonly core: Parameters<typeof requireSchedulerExecutionAttempt>[0];
    readonly workspace: Parameters<typeof readOriginalNanoHostRetirementProof>[0];
    readonly sessions: readonly WorkerBackendSessionRecord[];
    readonly creator: Parameters<typeof readConsumedIdleDelete>[2];
    readonly placement: OriginalPlacement;
    readonly proofKind: NanoHostRetirementProof['stop']['proofKind'];
    readonly qualifiedFenceRef?: string | undefined;
  },
  readers: HeldRetirementReaders
) {
  const { core, workspace, sessions, creator, placement, proofKind, qualifiedFenceRef } = input;
  const covered =
    proofKind === 'epoch-fenced' && qualifiedFenceRef
      ? sessions
          .map((item) =>
            readers.readRetirementProof(workspace, readers.requireAttempt(core, item.attemptId))
          )
          .find(
            (item) =>
              item?.state === 'completed' &&
              item.proof.fenceRef === qualifiedFenceRef &&
              item.proof.placementDigest === readers.hashPlacement(placement)
          )
      : null;
  const original =
    proofKind === 'exact'
      ? sessions.map((item) => readIdleReleaseAuthorization(core, item, creator)).find(Boolean)
      : covered && {
          result: covered.proof.stop,
          observer: covered.proof.observer,
        };
  return { covered, original };
}

function matchesDetachedRetirementTargets(
  configured: readonly {
    readonly active: boolean;
    readonly target: string;
    readonly volumeRef: string;
  }[],
  observed: readonly {
    readonly initialized: boolean;
    readonly target: string;
    readonly volumeRef: string;
  }[]
): boolean {
  const targets = configured.filter(({ active }) => active);
  return (
    targets.length > 0 &&
    observed.length === targets.length &&
    targets.every((wanted) =>
      observed.some(
        (item) =>
          item.initialized && item.target === wanted.target && item.volumeRef === wanted.volumeRef
      )
    )
  );
}

export type NativeDb = { readonly sqlite: Database.Database };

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
          (!native ||
            !readAppliedNanoHostPhysicalEpochFence(
              {
                deploymentId: original.proof.observer.deploymentId,
                runtimeTargetId: original.proof.observer.targetId,
                physicalEpoch: original.proof.stop.originPhysicalEpoch,
                minimumGeneration: census.create.connectionGeneration,
              },
              original.proof.fenceRef,
              native
            ))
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
    for (const candidate of listWorkerBackendSessions(owner)) {
      if (
        candidate.sandboxBindingRef !== creator.sandboxBindingRef ||
        readNanoHostCreatorForSession(owner, candidate)?.attemptId !== creator.attemptId
      )
        continue;
      const attempt = requireSchedulerExecutionAttempt(core, candidate.attemptId);
      if (attempt.phase !== 'closed' || attempt.bindingRef !== creator.sandboxBindingRef) continue;
      const retained = readIdleReleaseAuthorization(core, candidate, creator);
      if (retained) return { stop: retained.result, observer: retained.observer };
    }
    return null;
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
  input: ControlCoreRetirementInspectionIntent,
  desiredBridge: CoreJournalDesiredBridge,
  hooks: CoreJournalWorkerHooks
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
  desiredBridge.applyDesiredObjectsMutation(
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
    },
    desiredBridge.buildObligationHooks(
      core,
      {
        settleIdleDelete: settleCoreIdleDeleteReceipt,
        writeInspectionStep: writeRetirementInspectionStep,
        settleInspectionResult: settleRetirementInspectionResult,
      },
      hooks
    ),
    input.timestamp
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
  native: NativeDb['sqlite'],
  desiredBridge: CoreJournalDesiredBridge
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
  desiredBridge.commitRetirementInspectionSettlement(core, original, receipt, {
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
  observedAt: string,
  participantOwner: NanoHostParticipantOwner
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
    participantOwner.completeSandboxStop(db.sqlite, {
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
  input: Extract<ControlHarnessLifecycleInput, { kind: 'sandbox.seal-stopped-ingress' }>,
  participantOwner: NanoHostParticipantOwner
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
    placement.sandboxId !== nanoHostIncarnationIdFromBackendSessionId(creator.backendSessionId) ||
    stop.requestId !==
      deriveNanoHostSandboxDeleteRequestId(creator, creator.attemptId, placement.sandboxId)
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
  sealRc2SandboxHarnessIngress(
    owner,
    {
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
    },
    participantOwner
  );
  if (input.noSendInspection && recorded) {
    const member = readOriginalWorkerRetirementMemberClaim(owner, anchor);
    if (!member) throw new ControlProductPreconditionError();
    expireNanoHostSealedInspectionSlot(
      owner,
      member,
      input.noSendInspection,
      input.timestamp,
      participantOwner
    );
  }
}

/** Disposes the original idle incarnation's claims after exact Delete consumption or fenced writer absence. */
function disposeIdleRetirementMembers(
  core: CoreDb,
  owner: NativeDb,
  input: Extract<ControlHarnessLifecycleInput, { kind: 'sandbox.dispose-idle-members' }>,
  participantOwner: NanoHostParticipantOwner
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
      transitionNanoHostParticipantClaims(
        owner,
        incarnationId,
        claimed,
        'seal',
        timestamp,
        participantOwner
      );
      transitionNanoHostParticipantClaims(
        owner,
        incarnationId,
        retained,
        'dispose',
        timestamp,
        participantOwner
      );
      return;
    }
  }
  if (!qualified) return;
  // S13: member disposal (J1/J2), Volume V2 release, and Stopped retention commit atomically.
  participantOwner.completeSandboxStop(owner.sqlite, {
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
      },
  participantOwner: NanoHostParticipantOwner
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
      owner.sqlite.transaction(disposeIdleRetirementMembers)(core, owner, input, participantOwner);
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
        input.timestamp,
        participantOwner
      );
      return null;
    }
    case 'sandbox.seal-stopped-ingress':
      owner.sqlite.transaction(sealStoppedSandboxIngress)(core, owner, input, participantOwner);
      return null;
  }
}
