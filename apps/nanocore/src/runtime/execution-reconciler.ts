import { scheduler } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { requireSchedulerExecutionAttemptAdmissionContext } from '../scheduler-records.js';
import type { NanoHostCoreReads } from '../storage/control-kernel-port.js';
import { hasRetirementAttemptFence } from '../storage/core-journal-native.js';
import type { CoreDb } from '../storage/db.js';
import { readNanoHostObservation } from '../storage/nanohost-observation-reader.js';
import {
  hasCoreIdleCleanupConsumption,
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
  readExecutionJournalLinkedInspections,
  readExecutionJournalRoot,
} from './execution-journal.js';
import type { NanoHostClaimedCleanupResult } from './nanohost-cleanup-continuation.js';
import {
  createNanoHostEffectRequest,
  nanoHostCleanupEffectInput,
} from './nanohost-effect-identity.js';
import { matchConsumedNanoHostDelete } from './nanohost-harness-records.js';
import { readOriginalNanoHostDeleteAddress } from './nanohost-original-placement.js';
import { isNanoHostPhysicalEpoch } from './nanohost-physical-epoch.js';
import { NanoHostCleanupFencePendingError } from './nanohost-runtime-target-records.js';
import { logRecoveryMaintenanceFailure } from './scheduler-attempt-maintenance-service.js';
import type { WorkerBackendSessionRecord } from './worker-backend-session-records.js';
import type { WorkerGovernanceBackendSessionIdentity } from './worker-governance-backend.js';

/** Transient selected action; its physical owner rechecks the addressed revision and provenance. */
export interface IdleCleanupSelection {
  readonly candidate: ExecutionCandidate;
  readonly identity: WorkerGovernanceBackendSessionIdentity;
  readonly action: 'retire-refusal' | 'result-only' | 'delete' | 'release';
  readonly originPhysicalEpoch: string;
  readonly sandboxBindingRef: string;
}

/** Reads the positive delete from the exact idle journal and its original linked consumption. */
export function readConsumedIdleDelete(
  db: CoreDb,
  session: WorkerBackendSessionRecord,
  native?: { readonly sqlite: CoreDb['sqlite'] }
): Extract<NanoHostClaimedCleanupResult, { kind: 'idle-deleted' }> | null {
  const { requestId } = createNanoHostEffectRequest(
    session,
    session.attemptId,
    'sandbox.delete',
    nanoHostCleanupEffectInput(session, session.attemptId)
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
    !original.control.physicalFenceRefs.includes(session.originPhysicalEpoch) ||
    !matchConsumedNanoHostDelete(
      original,
      readExecutionJournalLinkedInspections(db, original.ref),
      session,
      () => {
        if (native) return readOriginalNanoHostDeleteAddress(native, session);
        const read = readNanoHostObservation(db.dataRoot, (sqlite) =>
          readOriginalNanoHostDeleteAddress({ sqlite }, session)
        );
        return read.state === 'ready' ? read.value : undefined;
      }
    )
  )
    return null;
  const ended = readExecutionJournalEndedStep(db, ref);
  return {
    kind: 'idle-deleted',
    requestId,
    observedAt: new Date(Number(ended.span.endTimeUnixNano / 1_000_000n)).toISOString(),
  };
}

/** One ordinary next-step owner for the existing Core idle-cleanup definition. */
export class ExecutionReconciler {
  private active: Promise<void> | undefined;
  private invalidated = true;
  private wakeRevision = 0;
  private stopped = false;

  /** Uses the owning connection and physical lifecycle; it creates no timer, transport or queue. */
  constructor(
    private readonly input: {
      readonly coreDb: CoreDb;
      readonly nanoHost?: NanoHostCoreReads;
      readonly advanceIdleCleanup: (selection: IdleCleanupSelection) => Promise<void>;
      readonly advanceStrandedClose?: (binding: string, classifyOnly?: true) => Promise<boolean>;
    }
  ) {}

  /** Records a committed change without joining the physical result consumer that made it. */
  wake(): void {
    if (this.stopped) return;
    this.wakeRevision += 1;
    this.invalidated = true;
    void this.runOnce().catch(() => logRecoveryMaintenanceFailure('native'));
  }

  /** Classifies held closes before admission. The next authenticated wake rereads the retained claims. */
  async classifyStrandedClosesAtBoot(): Promise<readonly string[]> {
    const { coreDb, nanoHost, advanceStrandedClose } = this.input;
    if (!nanoHost || !advanceStrandedClose) return [];
    let candidates: string[];
    let revision: number;
    do {
      candidates = [];
      revision = this.wakeRevision;
      let cursor: string | null = null;
      do {
        const page: ReturnType<typeof listExecutionCandidates> = listExecutionCandidates(
          coreDb,
          cursor,
          nanoHost
        );
        for (const binding of page.unmarked) {
          if (this.stopped) return [];
          if (await advanceStrandedClose(binding, true)) candidates.push(binding);
        }
        cursor = page.next;
        if (cursor !== null) await scheduler.yield();
      } while (cursor !== null && !this.stopped);
    } while (revision !== this.wakeRevision && !this.stopped);
    if (candidates.length > 0) this.invalidated = true;
    return candidates;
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
          let page: ReturnType<typeof listExecutionCandidates>;
          try {
            page = listExecutionCandidates(this.input.coreDb, cursor, nanoHost);
          } catch (error) {
            if (errors.length === 0) throw error;
            // A reread blocked by the transport transition does not erase a leaf outcome.
            throw new AggregateError([...errors, error], 'Execution reconciliation failed.');
          }
          for (const candidate of page.candidates) {
            if (this.stopped) break;
            try {
              const selected = await this.selectIdleCleanup(candidate, nanoHost);
              if (selected) await this.input.advanceIdleCleanup(selected);
            } catch (error) {
              errors.push(error);
            }
          }
          for (const binding of page.unmarked) {
            if (this.stopped) break;
            try {
              if (await this.input.advanceStrandedClose?.(binding)) this.invalidated = true;
            } catch (error) {
              errors.push(error);
            }
          }
          cursor = page.next;
          // Each SQL read is bounded; yield between pages rather than monopolizing Main with history.
          if (cursor !== null) await scheduler.yield();
        } while (cursor !== null && !this.stopped);
        // A covered placement leaves the Native draining-resident page. The fenced Core
        // attempt remains the owner of its close, including after a process restart.
        let attemptCursor = '';
        while (this.input.advanceStrandedClose && !this.stopped) {
          const attempts = this.input.coreDb.sqlite
            .prepare(`SELECT attempt_id AS id,
            binding_ref AS binding FROM scheduler_execution_attempts
            WHERE phase='closing' AND disposition='accepted'
              AND attempt_id>? ORDER BY attempt_id LIMIT 128`)
            .all(attemptCursor) as { id: string; binding: string }[];
          for (const attempt of attempts) {
            if (this.stopped) break;
            try {
              const original = requireSchedulerExecutionAttempt(this.input.coreDb, attempt.id);
              if (original.backendId !== 'nanohost' || !hasRetirementAttemptFence(original))
                continue;
              if (await this.input.advanceStrandedClose(attempt.binding)) this.invalidated = true;
            } catch (error) {
              errors.push(error);
            }
          }
          if (attempts.length < 128) break;
          attemptCursor = attempts[127]!.id;
          await scheduler.yield();
        }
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
    try {
      if (await this.inspectIdleCleanup(identity)) return;
    } catch (error) {
      if (!(error instanceof NanoHostCleanupFencePendingError) || failure === undefined)
        throw error;
    }
    throw failure ?? new NanoHostCleanupFencePendingError();
  }

  /** Inspects a consumed original delete or later scoped absence without advancing the idle owner. */
  async inspectIdleCleanup(
    identity: WorkerGovernanceBackendSessionIdentity
  ): Promise<Exclude<NanoHostClaimedCleanupResult, { kind: 'deleted' }> | null> {
    const nanoHost = this.input.nanoHost;
    if (this.stopped || !nanoHost) return null;
    const db = this.input.coreDb;
    const originalSession = nanoHost.readBackendSession({
      packageSnapshotId: identity.packageSnapshotId,
    });
    if (originalSession.state !== 'ready') throw new NanoHostCleanupFencePendingError();
    const session = originalSession.value;
    if (
      !session ||
      !isDeepStrictEqual(identity, {
        agentSessionId: session.agentSessionId,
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
    let deleted: Extract<NanoHostClaimedCleanupResult, { kind: 'idle-deleted' }> | undefined;
    let residentBinding: string | undefined;
    for (const operation of ['bridge.close', 'sandbox.delete'] as const) {
      const request = createNanoHostEffectRequest(
        session,
        session.attemptId,
        operation,
        nanoHostCleanupEffectInput(session, session.attemptId)
      );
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
        deleted = readConsumedIdleDelete(db, session) ?? undefined;
    }
    const currentTarget = nanoHost.readTarget(session.runtimeTargetId);
    const target = currentTarget.state === 'ready' ? currentTarget.value : null;
    const absent =
      target?.deploymentId === session.deploymentId &&
      target.predecessorFenced &&
      target.ready &&
      target.freshEmpty &&
      target.physicalEpoch &&
      isNanoHostPhysicalEpoch(target.physicalEpoch) &&
      target.physicalEpoch !== session.originPhysicalEpoch;
    if (residentBinding !== undefined && (deleted || absent)) {
      const resident = nanoHost.readResident(residentBinding);
      if (resident.state === 'ready' && resident.value === null)
        return absent
          ? { kind: 'fenced-absence', originPhysicalEpoch: session.originPhysicalEpoch }
          : (deleted ?? null);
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
    nanoHost: NanoHostCoreReads
  ): Promise<IdleCleanupSelection | undefined> {
    const db = this.input.coreDb;
    const reader = createExecutionStepJournalReader(db, { kind: 'server' });
    const root = await reader.readExecution(candidate.ref.execution);
    const original = await reader.readInvocation(candidate.ref);
    const operation = original.carriage.operation;
    const startsRefusal = operation === 'sandbox.release-refusal';
    if (operation !== 'bridge.close' && operation !== 'sandbox.delete' && !startsRefusal) return;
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
          (!refusal && !hasRetirementAttemptFence(attempt))) ||
      session.backendKind !== 'openshell' ||
      session.workspaceId !== attempt.workspaceId ||
      session.threadId !== attempt.threadId ||
      session.turnId !== attempt.turnId ||
      session.agentSessionId !== attempt.agentSessionId ||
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
    const selected: Omit<IdleCleanupSelection, 'action'> = {
      candidate: { ...candidate, revision: root.revision },
      identity: {
        agentSessionId: session.agentSessionId,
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
      !isNanoHostPhysicalEpoch(target.physicalEpoch)
    )
      throw new NanoHostCleanupFencePendingError();
    if (target.physicalEpoch !== session.originPhysicalEpoch)
      return { ...selected, action: 'release' };
    // Closing attempts can only resume through a later, applied Epoch fence in v0.2.0.
    if (!refusal && attempt.phase !== 'closed') throw new NanoHostCleanupFencePendingError();
    if (startsRefusal) return { ...selected, action: 'retire-refusal' };
    const consumed = hasCoreIdleCleanupConsumption(db, original);
    if (original.state === 'completed' && consumed) {
      if (operation === 'sandbox.delete') return { ...selected, action: 'release' };
      const next = createNanoHostEffectRequest(
        session,
        session.attemptId,
        'sandbox.delete',
        nanoHostCleanupEffectInput(session, session.attemptId)
      );
      if (
        !db.sqlite
          .prepare('SELECT 1 FROM control_executions WHERE id = ?')
          .get(`idle-cleanup:${next.requestId}`)
      )
        return { ...selected, action: 'delete' };
      return;
    }
    if (
      original.state === 'intent' ||
      (original.state === 'unknown' && original.control.outputRefs.length === 0 && !consumed)
    )
      return { ...selected, action: 'result-only' };
    throw new NanoHostCleanupFencePendingError();
  }
}
