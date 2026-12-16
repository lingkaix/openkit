import { scheduler } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { isEntityId, type NanoHostClaimedCleanupResult } from '@openkit/protocol';
import { requireSchedulerExecutionAttemptAdmissionContext } from '../scheduler-records.js';
import type { NanoHostCoreReads } from '../storage/core-write-ports.js';
import type { NanoHostSnapshotRead } from '../storage/core-write-reads.js';
import type { CoreDb } from '../storage/db.js';
import {
  hasCoreIdleCleanupConsumption,
  readCoreIdleDeleteReceipt,
  readSandboxReleaseRefusalFence,
} from './core-journal-records.js';
import { requireSchedulerExecutionAttempt } from './execution-attempt-records.js';
import {
  CORE_IDLE_CLEANUP_EXECUTION_DEFINITION,
  type ExecutionCandidate,
  type listExecutionCandidates,
  readExecutionJournalEndedStep,
  readExecutionJournalInvocation,
  readExecutionJournalRoot,
} from './execution-journal.js';
import {
  createNanoHostEffectRequest,
  NANOHOST_SANDBOX_DELETE_OPERATION,
  type NanoHostCreatorSession,
  nanoHostIncarnationIdFromBackendSessionId,
} from './nanohost-effect-identity.js';
import { NanoHostCleanupFencePendingError } from './nanohost-runtime-target-records.js';
import { logRecoveryMaintenanceFailure } from './scheduler-attempt-maintenance-service.js';
import {
  getWorkerBackendSession,
  readNanoHostCreatorForSession,
  type WorkerBackendSessionRecord,
} from './worker-backend-session-records.js';
import type { WorkerGovernanceBackendSessionIdentity } from './worker-governance-backend.js';

/** Transient selected action; its physical owner rechecks the addressed revision and provenance. */
export interface IdleCleanupSelection {
  readonly candidate: ExecutionCandidate;
  readonly identity: WorkerGovernanceBackendSessionIdentity;
  readonly action: 'retire-refusal' | 'result-only' | 'delete' | 'release' | 'pump';
  readonly originPhysicalEpoch: string;
  readonly sandboxBindingRef: string;
}

/** Reads the creator that keys the incarnation's idle Delete; a missing creator never falls back. */
function readIdleCreator(
  nanoHost: NanoHostCoreReads,
  session: WorkerBackendSessionRecord
): NanoHostCreatorSession {
  const creator = nanoHost.readCreator(session);
  if (creator.state !== 'ready') throw new NanoHostCleanupFencePendingError();
  if (!creator.value) throw new Error('NanoHost Delete has no original Sandbox creator.');
  return creator.value;
}

/** The creator keys Delete even when a later member owns the journal step. */
function readIdleDeleteOccurrence(
  db: CoreDb,
  session: WorkerBackendSessionRecord,
  creator: NanoHostCreatorSession
) {
  const { requestId } = createNanoHostEffectRequest(
    creator,
    creator.attemptId,
    NANOHOST_SANDBOX_DELETE_OPERATION,
    {
      attemptId: creator.attemptId,
      sandboxId: nanoHostIncarnationIdFromBackendSessionId(creator.backendSessionId),
    }
  );
  const execution = {
    owner: { kind: 'server' as const },
    executionId: `idle-cleanup:${requestId}`,
  };
  if (
    !db.sqlite.prepare('SELECT 1 FROM control_executions WHERE id = ?').get(execution.executionId)
  )
    return null;
  const root = readExecutionJournalRoot(db, execution);
  const ref = { execution, stepId: `effect:${requestId}` };
  const original = readExecutionJournalInvocation(db, ref);
  if (
    !requestId ||
    root.definitionVersion !== CORE_IDLE_CLEANUP_EXECUTION_DEFINITION ||
    root.workId !== requestId ||
    original.control.kind !== 'release' ||
    original.control.attemptId !== session.attemptId ||
    original.carriage.operation !== NANOHOST_SANDBOX_DELETE_OPERATION ||
    original.carriage.requestId !== requestId ||
    original.control.operationId !== requestId ||
    original.control.target?.targetId !== session.runtimeTargetId ||
    original.control.target.backendKind !== session.backendKind ||
    !original.carriage.bindingRef ||
    original.control.target.allocationRef !== original.carriage.bindingRef ||
    !original.control.authorityRefs.includes(session.sandboxBindingRef) ||
    !original.control.physicalFenceRefs.includes(session.originPhysicalEpoch)
  )
    return null;
  return { root, original, requestId, ref };
}

/** The pending authority and a completed receipt must refer to the same checked occurrence. */
export function readIdleDeleteEvidence(
  db: CoreDb,
  session: WorkerBackendSessionRecord,
  creator: NanoHostCreatorSession
) {
  const occurrence = readIdleDeleteOccurrence(db, session, creator);
  if (!occurrence) return null;
  return { ...occurrence, consumed: readIdleCompletion(db, session, occurrence) };
}

function readIdleCompletion(
  db: CoreDb,
  session: WorkerBackendSessionRecord,
  occurrence: NonNullable<ReturnType<typeof readIdleDeleteOccurrence>>
) {
  if (occurrence.root.phase !== 'closed' || occurrence.original.state !== 'completed') return null;
  const { original, requestId, ref } = occurrence;
  const receipt = readCoreIdleDeleteReceipt(db, original);
  if (
    !receipt ||
    !('state' in receipt.result) ||
    receipt.result.incarnationId !==
      nanoHostIncarnationIdFromBackendSessionId(session.backendSessionId) ||
    receipt.observer.deploymentId !== session.deploymentId
  )
    return null;
  const ended = readExecutionJournalEndedStep(db, ref);
  return {
    kind: 'idle-deleted' as const,
    requestId,
    observedAt: new Date(Number(ended.span.endTimeUnixNano / 1_000_000n)).toISOString(),
    observer: receipt.observer,
    result: receipt.result,
  };
}

/** Only the linked Core consumption completes idle cleanup. */
export function readConsumedIdleDelete(
  db: CoreDb,
  session: WorkerBackendSessionRecord,
  creator: NanoHostCreatorSession
) {
  return readIdleDeleteEvidence(db, session, creator)?.consumed ?? null;
}

/**
 * Reads the idle authority that stands in for a closing fence on the M6 retirement chain: the
 * attempt is closed, its original idle journal consumed the creator-keyed Delete, and every member
 * of the incarnation is disposed. No fence is committed and the attempt is never reopened.
 */
export function readIdleDeleteAuthority(
  core: CoreDb,
  native: Parameters<typeof getWorkerBackendSession>[0],
  attemptId: string
) {
  const attempt = requireSchedulerExecutionAttempt(core, attemptId);
  const session = getWorkerBackendSession(native, attemptId);
  const creator = session && readNanoHostCreatorForSession(native, session);
  const consumed =
    attempt.phase === 'closed' && creator && readConsumedIdleDelete(core, session, creator);
  if (!consumed) return null;
  const members = native.sqlite
    .prepare('SELECT state FROM sandbox_participants WHERE sandbox_incarnation = ?')
    .pluck()
    .all(nanoHostIncarnationIdFromBackendSessionId(creator.backendSessionId));
  return members.length > 0 && members.every((state) => state === 'disposed') ? consumed : null;
}

/** One ordinary next-step owner for the existing Core idle-cleanup definition. */
export class ExecutionReconciler {
  private active: Promise<void> | undefined;
  private invalidated = true;
  private stopped = false;

  /** The admitted reader owns the Core and Native openings. Selection grants no dispatch authority. */
  constructor(
    private readonly input: {
      readonly nanoHost?: NanoHostSnapshotRead;
      readonly advanceIdleCleanup: (selection: IdleCleanupSelection) => Promise<void>;
      /** Restart-held attempts keep their resources; no cleanup or refusal retirement starts. */
      readonly isRestartHeld?: (attemptId: string) => boolean;
    }
  ) {}

  /** Records a committed change without joining the physical result consumer that made it. */
  wake(): void {
    if (this.stopped) return;
    this.invalidated = true;
    void this.runOnce().catch(() => logRecoveryMaintenanceFailure('native'));
  }

  /** Pages current residents; commits during the pass force rediscovery from its first key. */
  runOnce(): Promise<void> {
    const nanoHost = this.input.nanoHost;
    if (this.stopped || !nanoHost) return Promise.resolve();
    if (this.active) return this.active;
    const operation = Promise.resolve().then(async () => {
      const errors: unknown[] = [];
      do {
        this.invalidated = false;
        let cursor: string | null = null;
        do {
          const result = await nanoHost('nanohost.core-idle-candidates', [cursor]);
          if (result.state !== 'ready') throw new NanoHostCleanupFencePendingError();
          const page: ReturnType<typeof listExecutionCandidates> = result.value;
          for (const candidate of page.candidates) {
            if (this.stopped) break;
            try {
              const observed = await nanoHost('nanohost.core-idle-selection', [candidate]);
              if (observed.state !== 'ready') throw new NanoHostCleanupFencePendingError();
              const selected = observed.value;
              if (selected && !this.stopped && !this.input.isRestartHeld?.(selected.attemptId))
                await this.input.advanceIdleCleanup(selected);
            } catch (error) {
              errors.push(error);
            }
          }
          cursor = page.next;
          // Yield between bounded candidate pages so active sessions can make progress.
          if (cursor !== null) await scheduler.yield();
        } while (cursor !== null && !this.stopped);
      } while (this.invalidated && !this.stopped);
      if (errors.length) throw new AggregateError(errors, 'Execution reconciliation failed.');
    });
    this.active = operation;
    void operation
      .finally(() => {
        if (this.active === operation) {
          this.active = undefined;
          if (this.invalidated && !this.stopped) this.wake();
        }
      })
      .catch(() => {});
    return operation;
  }

  /** Joins only selected work, then checks this exact resident's durable disposition. */
  async reconcileIdleCleanup(identity: WorkerGovernanceBackendSessionIdentity): Promise<void> {
    const nanoHost = this.input.nanoHost;
    if (this.stopped || !nanoHost) throw new NanoHostCleanupFencePendingError();
    this.invalidated = true;
    let failure: unknown;
    try {
      await this.runOnce();
    } catch (error) {
      failure = error;
    }
    if (await this.inspectIdleCleanup(identity)) return;
    throw failure ?? new NanoHostCleanupFencePendingError();
  }

  /** Inspects a consumed original delete or later scoped absence without advancing the idle owner. */
  async inspectIdleCleanup(
    identity: WorkerGovernanceBackendSessionIdentity
  ): Promise<Exclude<NanoHostClaimedCleanupResult, { kind: 'deleted' }> | null> {
    const nanoHost = this.input.nanoHost;
    if (this.stopped || !nanoHost) return null;
    const result = await nanoHost('nanohost.core-idle-disposition', [identity]);
    if (result.state !== 'ready') throw new NanoHostCleanupFencePendingError();
    return result.value;
  }

  /** Suppresses new selection and joins accepted physical work before its dependencies close. */
  stop(): Promise<void> {
    this.stopped = true;
    return this.active ?? Promise.resolve();
  }
}

/** Only the paired read Worker may join the consumed Core receipt and exact Native stop. */
export function inspectIdleDisposition(
  db: CoreDb,
  nanoHost: NanoHostCoreReads,
  identity: WorkerGovernanceBackendSessionIdentity
) {
  const originalSession = nanoHost.readBackendSession({
    packageSnapshotId: identity.packageSnapshotId,
  });
  const session = originalSession.state === 'ready' ? originalSession.value : null;
  if (
    !session ||
    !isDeepStrictEqual(identity, {
      launchId: session.launchId,
      backendKind: session.backendKind,
      backendSessionId: session.backendSessionId,
      deploymentId: session.deploymentId,
      packageSnapshotId: session.packageSnapshotId,
      runtimeTargetId: session.runtimeTargetId,
      stagingDirectoryRef: session.stagingDirectoryRef,
      transientProviderInstanceId: session.transientProviderInstanceId,
    })
  )
    throw new Error('Idle cleanup join has no exact retained backend owner.');
  let deleted: NonNullable<ReturnType<typeof readConsumedIdleDelete>> | undefined;
  let residentBinding: string | undefined;
  const creator = readIdleCreator(nanoHost, session);
  for (const operation of ['bridge.close', NANOHOST_SANDBOX_DELETE_OPERATION] as const) {
    const request =
      operation === 'bridge.close'
        ? createNanoHostEffectRequest(session, session.attemptId, operation, {
            attemptId: session.attemptId,
            sandboxId: nanoHostIncarnationIdFromBackendSessionId(session.backendSessionId),
          })
        : createNanoHostEffectRequest(creator, creator.attemptId, operation, {
            attemptId: creator.attemptId,
            sandboxId: nanoHostIncarnationIdFromBackendSessionId(creator.backendSessionId),
          });
    const executionId = `idle-cleanup:${request.requestId}`;
    if (!db.sqlite.prepare('SELECT 1 FROM control_executions WHERE id = ?').get(executionId))
      continue;
    const original = readExecutionJournalInvocation(db, {
      execution: { owner: { kind: 'server' }, executionId },
      stepId: `effect:${request.requestId}`,
    });
    if (
      original.control.attemptId !== session.attemptId ||
      original.carriage.operation !== operation ||
      original.carriage.requestId !== request.requestId ||
      original.control.operationId !== request.requestId ||
      original.control.target?.targetId !== session.runtimeTargetId ||
      !original.carriage.bindingRef ||
      original.control.target.allocationRef !== original.carriage.bindingRef ||
      (residentBinding !== undefined && residentBinding !== original.carriage.bindingRef) ||
      !original.control.authorityRefs.includes(session.sandboxBindingRef) ||
      !original.control.physicalFenceRefs.includes(session.originPhysicalEpoch)
    )
      throw new Error('Idle cleanup completion conflicts with its retained owner.');
    residentBinding = original.carriage.bindingRef;
    if (operation === NANOHOST_SANDBOX_DELETE_OPERATION)
      deleted = readConsumedIdleDelete(db, session, creator) ?? undefined;
  }
  if (residentBinding !== undefined && deleted) {
    const stop = nanoHost.readOriginalStop(deleted.requestId);
    if (
      stop.state === 'ready' &&
      stop.value?.ownerModule === 'Execution' &&
      stop.value.objectName === 'Sandbox' &&
      stop.value.committedState === 'Stopped' &&
      stop.value.requestId === deleted.requestId &&
      (stop.value.edgeId === 'S12' || stop.value.edgeId === 'S13')
    ) {
      const exact = JSON.parse(stop.value.intentJson);
      if (
        exact.sandboxBindingRef === residentBinding &&
        exact.sandboxRuntimeId === deleted.result.incarnationId &&
        exact.originPhysicalEpoch === session.originPhysicalEpoch &&
        exact.proofKind === 'stopped_ack'
      )
        return deleted;
    }
    const resident = nanoHost.readResident(residentBinding);
    if (resident.state === 'ready' && resident.value === null) return deleted;
  }
  return null;
}

/** Reinterpret exact current rows on the Worker. Selection is not dispatch authority. */
export function selectIdleCleanup(
  db: CoreDb,
  nanoHost: NanoHostCoreReads,
  candidate: ExecutionCandidate,
  releaseState: (
    session: WorkerBackendSessionRecord
  ) => { stopped: boolean; pending: boolean } | null
): (IdleCleanupSelection & { readonly attemptId: string }) | undefined {
  const root = readExecutionJournalRoot(db, candidate.ref.execution);
  const original = readExecutionJournalInvocation(db, candidate.ref);
  const operation = original.carriage.operation;
  const startsRefusal = operation === 'sandbox.release-refusal';
  if (
    operation !== 'bridge.close' &&
    operation !== NANOHOST_SANDBOX_DELETE_OPERATION &&
    !startsRefusal
  )
    return;
  const originalSession = original.control.attemptId
    ? nanoHost.readBackendSession({ attemptId: original.control.attemptId })
    : null;
  const session = originalSession?.state === 'ready' ? originalSession.value : null;
  if (!session) throw new Error('Idle cleanup has no original backend anchor.');

  const attempt = requireSchedulerExecutionAttempt(db, session.attemptId);
  const admission = requireSchedulerExecutionAttemptAdmissionContext(db, session.attemptId);
  const binding = original.carriage.bindingRef;
  const refusal =
    binding &&
    readSandboxReleaseRefusalFence(
      db,
      binding,
      session.runtimeTargetId,
      session.originPhysicalEpoch,
      attempt.attemptId
    );
  if (
    (startsRefusal
      ? !refusal || !isDeepStrictEqual(refusal.ref, candidate.ref)
      : root.definitionVersion !== CORE_IDLE_CLEANUP_EXECUTION_DEFINITION ||
        root.workId !== original.carriage.requestId ||
        (!refusal && (attempt.phase !== 'closed' || !attempt.fenceRef))) ||
    session.backendKind !== 'openshell' ||
    session.workspaceId !== attempt.workspaceId ||
    session.threadId !== attempt.threadId ||
    session.turnId !== attempt.turnId ||
    session.launchId !== attempt.launchId ||
    session.packageSnapshotId !== attempt.inputRef ||
    session.sandboxBindingRef !== attempt.bindingRef ||
    original.control.operationId !== original.carriage.requestId ||
    original.control.target?.targetId !== session.runtimeTargetId ||
    original.control.target.allocationRef !== original.carriage.bindingRef ||
    (!startsRefusal && !original.control.authorityRefs.includes(session.sandboxBindingRef)) ||
    !original.control.physicalFenceRefs.includes(session.originPhysicalEpoch) ||
    (!startsRefusal && !isDeepStrictEqual(original.control.actor, admission.triggerActor))
  )
    throw new Error('Idle cleanup selection conflicts with original authority.');
  if (!original.carriage.bindingRef) throw new NanoHostCleanupFencePendingError();
  const selected = {
    attemptId: session.attemptId,
    candidate: { ...candidate, revision: root.revision },
    identity: {
      launchId: session.launchId,
      backendKind: session.backendKind,
      backendSessionId: session.backendSessionId,
      deploymentId: session.deploymentId,
      packageSnapshotId: session.packageSnapshotId,
      runtimeTargetId: session.runtimeTargetId,
      stagingDirectoryRef: session.stagingDirectoryRef,
      transientProviderInstanceId: session.transientProviderInstanceId,
    },
    originPhysicalEpoch: session.originPhysicalEpoch,
    sandboxBindingRef: original.carriage.bindingRef,
  } as const;
  const release = operation === NANOHOST_SANDBOX_DELETE_OPERATION ? releaseState(session) : null;
  // A stopped refusal still owes its scheduler handoff even if Sync already pumped the receipt.
  if (release?.stopped && !refusal)
    return release.pending ? { ...selected, action: 'pump' } : undefined;
  const observed = nanoHost.readResident(original.carriage.bindingRef);
  if (observed.state !== 'ready') throw new NanoHostCleanupFencePendingError();
  const resident = observed.value;
  if (!resident) return;
  if (
    resident.origin !== session.originPhysicalEpoch ||
    resident.target !== session.runtimeTargetId
  )
    throw new Error('Idle cleanup selected a different resident incarnation.');
  if (
    resident.drain !== 'draining' ||
    (refusal && !resident.refusalDrained && session.state !== 'cleaned')
  )
    return;
  const currentTarget = nanoHost.readTarget(session.runtimeTargetId);
  if (currentTarget.state !== 'ready' || !currentTarget.value)
    throw new NanoHostCleanupFencePendingError();
  const target = currentTarget.value;
  if (
    !target.ready ||
    !target.predecessorFenced ||
    !target.freshEmpty ||
    target.deploymentId !== session.deploymentId ||
    !target.physicalEpoch ||
    !isEntityId('hepoch', target.physicalEpoch)
  )
    throw new NanoHostCleanupFencePendingError();
  if (target.physicalEpoch !== session.originPhysicalEpoch)
    throw new NanoHostCleanupFencePendingError();
  if (startsRefusal) return { ...selected, action: 'retire-refusal' };
  if (release) return { ...selected, action: 'release' };
  const consumed = hasCoreIdleCleanupConsumption(db, original);
  if (original.state === 'completed' && consumed) {
    if (operation === NANOHOST_SANDBOX_DELETE_OPERATION)
      throw new NanoHostCleanupFencePendingError();
    const creator = readIdleCreator(nanoHost, session);
    const next = createNanoHostEffectRequest(
      creator,
      creator.attemptId,
      NANOHOST_SANDBOX_DELETE_OPERATION,
      {
        attemptId: creator.attemptId,
        sandboxId: nanoHostIncarnationIdFromBackendSessionId(creator.backendSessionId),
      }
    );
    if (
      !db.sqlite
        .prepare('SELECT 1 FROM control_executions WHERE id = ?')
        .get(`idle-cleanup:${next.requestId}`)
    )
      return { ...selected, action: 'delete' };
    return;
  }
  // Late consumption ends the result-only wait. The original unknown and its exclusion stay held.
  if (original.state === 'unknown' && consumed) return;
  if (
    original.state === 'intent' ||
    (original.state === 'unknown' && original.control.outputRefs.length === 0 && !consumed)
  )
    return { ...selected, action: 'result-only' };
  throw new NanoHostCleanupFencePendingError();
}
