import { scheduler } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { isEntityId, type NanoHostClaimedCleanupResult } from '@openkit/protocol';
import { requireSchedulerExecutionAttemptAdmissionContext } from '../scheduler-records.js';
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
  createExecutionStepJournalReader,
  type ExecutionCandidate,
  listExecutionCandidates,
  readExecutionJournalEndedStep,
  readExecutionJournalInvocation,
  readExecutionJournalRoot,
} from './execution-journal.js';
import {
  createNanoHostEffectRequest,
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
  readonly action: 'retire-refusal' | 'result-only' | 'delete' | 'release';
  readonly originPhysicalEpoch: string;
  readonly sandboxBindingRef: string;
}

/** Reads the creator that keys the incarnation's idle Delete; a missing creator never falls back. */
async function readIdleCreator(
  nanoHost: NanoHostSnapshotRead,
  session: WorkerBackendSessionRecord
): Promise<NanoHostCreatorSession> {
  const creator = await nanoHost('nanohost.idle-creator', [session]);
  if (creator.state !== 'ready') throw new NanoHostCleanupFencePendingError();
  if (!creator.value) throw new Error('NanoHost Delete has no original Sandbox creator.');
  return creator.value;
}

/** Reads the positive delete from the exact idle journal and its original linked consumption. */
export function readConsumedIdleDelete(
  db: CoreDb,
  session: WorkerBackendSessionRecord,
  creator: NanoHostCreatorSession
) {
  const { requestId } = createNanoHostEffectRequest(creator, creator.attemptId, 'sandbox.delete', {
    attemptId: creator.attemptId,
    sandboxId: nanoHostIncarnationIdFromBackendSessionId(creator.backendSessionId),
  });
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
    root.phase !== 'closed' ||
    original.state !== 'completed' ||
    original.control.kind !== 'release' ||
    original.control.attemptId !== session.attemptId ||
    original.carriage.operation !== 'sandbox.delete' ||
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

  /** Uses the owning connection and physical lifecycle; it creates no timer, transport or queue. */
  constructor(
    private readonly input: {
      readonly coreDb: CoreDb;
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
          const page = listExecutionCandidates(
            this.input.coreDb,
            cursor,
            await nanoHost('nanohost.draining-residents', [cursor])
          );
          for (const candidate of page.candidates) {
            if (this.stopped) break;
            try {
              const selected = await this.selectIdleCleanup(candidate, nanoHost);
              if (selected) await this.input.advanceIdleCleanup(selected);
            } catch (error) {
              errors.push(error);
            }
          }
          cursor = page.next;
          // Each SQL read is bounded; yield between pages rather than monopolizing Main with history.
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
    const db = this.input.coreDb;
    const originalSession = await nanoHost('nanohost.backend-session', {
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
    const creator = await readIdleCreator(nanoHost, session);
    for (const operation of ['bridge.close', 'sandbox.delete'] as const) {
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
      const original = await createExecutionStepJournalReader(db, {
        kind: 'server',
      }).readInvocation({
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
      if (operation === 'sandbox.delete')
        deleted = readConsumedIdleDelete(db, session, creator) ?? undefined;
    }
    if (residentBinding !== undefined && deleted) {
      const stop = await nanoHost('nanohost.idle-stop', [deleted.requestId]);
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
      const resident = await nanoHost('nanohost.idle-resident', [residentBinding]);
      if (resident.state === 'ready' && resident.value === null) return deleted;
    }
    return null;
  }

  /** Suppresses new selection and joins accepted physical work before its dependencies close. */
  stop(): Promise<void> {
    this.stopped = true;
    return this.active ?? Promise.resolve();
  }

  /** Reinterprets exact current rows; a candidate projection is never dispatch authority. */
  private async selectIdleCleanup(
    candidate: ExecutionCandidate,
    nanoHost: NanoHostSnapshotRead
  ): Promise<IdleCleanupSelection | undefined> {
    const db = this.input.coreDb;
    const reader = createExecutionStepJournalReader(db, { kind: 'server' });
    const root = await reader.readExecution(candidate.ref.execution);
    const original = await reader.readInvocation(candidate.ref);
    const operation = original.carriage.operation;
    const startsRefusal = operation === 'sandbox.release-refusal';
    if (operation !== 'bridge.close' && operation !== 'sandbox.delete' && !startsRefusal) return;
    const originalSession = original.control.attemptId
      ? await nanoHost('nanohost.backend-session', { attemptId: original.control.attemptId })
      : null;
    const session = originalSession?.state === 'ready' ? originalSession.value : null;
    if (!session) throw new Error('Idle cleanup has no original backend anchor.');
    if (this.input.isRestartHeld?.(session.attemptId)) return;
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
    const observed = await nanoHost('nanohost.idle-resident', [original.carriage.bindingRef]);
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
    const selected: Omit<IdleCleanupSelection, 'action'> = {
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
      sandboxBindingRef: resident.binding,
    };
    const currentTarget = await nanoHost('nanohost.runtime-target', {
      targetId: session.runtimeTargetId,
    });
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
    const creator = await readIdleCreator(nanoHost, session);
    const consumed = hasCoreIdleCleanupConsumption(db, original);
    if (original.state === 'completed' && consumed) {
      if (operation === 'sandbox.delete') {
        if (!readConsumedIdleDelete(db, session, creator))
          throw new NanoHostCleanupFencePendingError();
        return { ...selected, action: 'release' };
      }
      const next = createNanoHostEffectRequest(creator, creator.attemptId, 'sandbox.delete', {
        attemptId: creator.attemptId,
        sandboxId: nanoHostIncarnationIdFromBackendSessionId(creator.backendSessionId),
      });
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
}
