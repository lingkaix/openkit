import { currentSchedulerAdmissionWorkspaceAuthority } from '../auth/operation-authorizer.js';
import type { BootPhaseOutcome } from '../bootstrap/phases.js';
import { isScopeAdmitted } from '../bootstrap/readiness.js';
import type { FsStore } from '../lib/store.js';
import { requireSchedulerAdmissionEntry } from '../scheduler-records.js';
import type { CoreDb } from '../storage/db.js';
import { readParticipantRunReservation } from '../storage/sandbox-turn-admission.js';
import { readWorkspaceObservationCutoff } from '../storage/work-observations.js';
import {
  acceptSchedulerExecutionObservation,
  closeSchedulerExecutionAttemptWithFence,
  closeSchedulerExecutionAttemptWithoutEffects,
  EXECUTION_ATTEMPT_BUDGET_MS,
  listOpenSchedulerExecutionAttempts,
  markSchedulerExecutionAttemptClosing,
  requireSchedulerExecutionAttempt,
  type SchedulerExecutionAttemptRecord,
  schedulerExecutionCorrelation,
} from './execution-attempts.js';
import type { ExecutionBackendPort } from './execution-backend.js';
import { hasNanoHostAttemptPreEffectProof } from './nanohost-attempt-recovery.js';
import { logRecoveryMaintenanceFailure } from './scheduler-attempt-maintenance-service.js';
import { releaseExpiredSchedulerPreparation } from './scheduler-dispatch-loop.js';

/** Product outcome established by its existing recovery owner. */
export type RecoveredTurnStatus = 'completed' | 'failed' | 'interrupted' | 'cancelled' | 'missing';
/** Exact preparation lineage; a queued or failed pre-effect Turn may have no AgentSession. */
export interface PreAnchorRecoveryContext {
  readonly attemptId: string;
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly agentSessionId: string | null;
  readonly packageSnapshotId: string | null;
  readonly terminalCause?: string | null;
  /** Set for an unfinished Turn whose attempt may have had effects; it ends interrupted. */
  readonly interrupted?: true;
}
/** Boot recovery uses the admitted Native reader and the Workspace publication owner. */
export interface RunSchedulerRestartRecoveryInput {
  readonly store?: FsStore;
  readonly executionBackend: ExecutionBackendPort;
  /** Returns true only when the admitted NanoHost owner confirms the evidence read. */
  readonly readNanoHostPreEffectEvidence?: (read: (sqlite: CoreDb['sqlite']) => boolean) => boolean;
  /** Boot S7 PIN hook (r13): pins busy surviving Sandboxes before BIND/JOIN/J2 admission. */
  readonly pinBusySurvivingSandboxes?: (timestamp: string) => Promise<void> | void;
  /** Retires the unused JOIN claim or only the unused BIND session under the Core fence. */
  readonly retireUnusedSandboxTurn?: (attempt: SchedulerExecutionAttemptRecord) => Promise<boolean>;
  readonly isTurnExecutionActive?: (turnId: string) => boolean;
  readonly now?: () => string;
  readonly projectRecoveredTurn: (
    subject: PreAnchorRecoveryContext
  ) => Promise<{ readonly status: RecoveredTurnStatus }>;
}
/**
 * Attempts kept `closing` by restart recovery. Revoked run authority prevents preceding work
 * from resuming. Resources stay occupied until the original cleanup proves their release.
 * The value records whether the terminal Turn is published.
 */
export type RestartHeldAttempts = Map<string, 'published' | 'unpublished'>;

/** Fences unfinished attempts before classifying their original Native and Workspace evidence. */
export async function runSchedulerRestartRecovery(
  coreDb: CoreDb,
  input: RunSchedulerRestartRecoveryInput
): Promise<{ readonly held: RestartHeldAttempts; readonly failedAttemptIds: string[] }> {
  // r13: pin busy surviving Sandboxes (S7 -> Stopping + J1) before any BIND/JOIN/J2 or turn recovery.
  if (input.pinBusySurvivingSandboxes) {
    await input.pinBusySurvivingSandboxes(input.now?.() ?? new Date().toISOString());
  }
  const held: RestartHeldAttempts = new Map();
  const failedAttemptIds: string[] = [];
  for (const attempt of listOpenSchedulerExecutionAttempts(coreDb)) {
    const admitted = isScopeAdmitted(coreDb.dataRoot, 'workspace', attempt.workspaceId);
    if (
      admitted &&
      attempt.phase === 'open' &&
      attempt.operationId === null &&
      attempt.disposition !== 'accepted' &&
      attempt.backendId === input.executionBackend.id
    ) {
      let closed: SchedulerExecutionAttemptRecord | undefined;
      try {
        const noOutstandingEffects = input.readNanoHostPreEffectEvidence?.((sqlite) =>
          hasNanoHostAttemptPreEffectProof(coreDb, attempt.attemptId, { sqlite })
        );
        if (noOutstandingEffects) {
          closed = await closeSchedulerExecutionAttemptWithoutEffects(coreDb, {
            attemptId: attempt.attemptId,
            noOutstandingEffects,
            cause: readWorkspaceObservationCutoff(coreDb.dataRoot, attempt)
              ? 'observation_limit_reached'
              : 'restart-before-effects',
            ...(input.now ? { now: input.now } : {}),
          });
        }
      } catch {
        // Unreadable or contradictory evidence holds the attempt below.
      }
      if (closed?.phase === 'closed') {
        try {
          await input.projectRecoveredTurn({ ...closed, packageSnapshotId: attempt.inputRef });
        } catch {
          // Maintenance retries publication of this definite no-effect closure.
          logRecoveryMaintenanceFailure('attempt-recovery', attempt);
          failedAttemptIds.push(attempt.attemptId);
        }
        continue;
      }
    }
    // The Core hold must commit before this process serves; a failure stops boot.
    const current = await markSchedulerExecutionAttemptClosing(coreDb, {
      attemptId: attempt.attemptId,
      cause: 'restart-interrupted',
      ...(input.now ? { now: input.now } : {}),
    });
    held.set(attempt.attemptId, 'unpublished');
    if (!admitted) continue;
    if (!(await publishHeldTurn(coreDb, input, current, held)))
      failedAttemptIds.push(attempt.attemptId);
  }
  return { held, failedAttemptIds };
}

/** Keep the Core fence until Native cleanup and Workspace publication are both durable. */
async function publishHeldTurn(
  coreDb: CoreDb,
  input: RunSchedulerRestartRecoveryInput,
  attempt: SchedulerExecutionAttemptRecord,
  held: RestartHeldAttempts
): Promise<boolean> {
  try {
    const unused =
      attempt.terminalCause === 'restart-interrupted' &&
      attempt.deadline === null &&
      (await input.retireUnusedSandboxTurn?.(attempt));
    const releasedBind =
      unused &&
      attempt.operationId !== null &&
      attempt.disposition === 'accepted' &&
      input.readNanoHostPreEffectEvidence?.(
        (sqlite) => readParticipantRunReservation(sqlite, attempt.attemptId)?.kind === 'bind'
      );
    const { status } = await input.projectRecoveredTurn({
      ...attempt,
      packageSnapshotId: attempt.inputRef,
      ...(unused ? {} : { interrupted: true }),
    });
    if (releasedBind && (status === 'failed' || status === 'cancelled')) {
      // T1 never granted this run output, collection, integration or route authority.
      const proof = {
        terminalHandoff: true,
        output: true,
        evidence: true,
        outsideWorkspaceCollection: true,
        integrationDrain: true,
        routesRevoked: true,
      };
      const correlation = schedulerExecutionCorrelation(attempt);
      const release = await input.executionBackend.release({ ...correlation, proof });
      if (
        release.state !== 'released' ||
        !release.fenceRef ||
        release.attemptId !== correlation.attemptId ||
        release.operationId !== correlation.operationId ||
        release.backendId !== correlation.backendId ||
        release.bindingRef !== correlation.bindingRef ||
        release.inputRef !== correlation.inputRef
      )
        throw new Error('Unused BIND has no exact preparation release.');
      await closeSchedulerExecutionAttemptWithFence(coreDb, {
        correlation,
        proof,
        fenceRef: release.fenceRef,
        ...(input.now ? { now: input.now } : {}),
      });
      held.delete(attempt.attemptId);
    } else held.set(attempt.attemptId, 'published');
    return true;
  } catch {
    logRecoveryMaintenanceFailure('attempt-recovery', attempt);
    return false;
  }
}

/** Reports unpublished restart outcomes without blocking unrelated product work or duplicating an attempt. */
export function schedulerRestartRecoveryOutcome(
  failedAttemptIds: readonly string[]
): BootPhaseOutcome {
  const failedAttemptCount = new Set(failedAttemptIds).size;
  if (failedAttemptCount === 0) return { status: 'ok' };
  return {
    status: 'degraded',
    reason: {
      code: 'scheduler.attempt_recovery_failed',
      message: `${failedAttemptCount} execution attempt(s) require inspection.`,
      blocks: [],
    },
  };
}

/** Checks the reply against the request before the writer checks the current retained operation. */
async function observeRecoveryOperation(
  coreDb: CoreDb,
  backend: ExecutionBackendPort,
  method: 'inspect' | 'cancel',
  attempt: SchedulerExecutionAttemptRecord
): Promise<void> {
  const request = schedulerExecutionCorrelation(attempt);
  const observation = await backend[method](request);
  if (
    !observation ||
    observation.attemptId !== request.attemptId ||
    observation.backendId !== request.backendId ||
    observation.bindingRef !== request.bindingRef ||
    observation.inputRef !== request.inputRef ||
    observation.operationId !== request.operationId
  )
    return;
  await acceptSchedulerExecutionObservation(coreDb, observation);
}

/** After listen, inspect the original operation and revoke expired authority without replay. */
export async function runSchedulerRecoveryMaintenance(
  coreDb: CoreDb,
  input: RunSchedulerRestartRecoveryInput & { readonly held: RestartHeldAttempts }
): Promise<void> {
  const errors: unknown[] = [];
  const timestamp = input.now?.() ?? new Date().toISOString();
  for (const attempt of listOpenSchedulerExecutionAttempts(coreDb)) {
    if (!isScopeAdmitted(coreDb.dataRoot, 'workspace', attempt.workspaceId)) continue;
    const hold = input.held.get(attempt.attemptId);
    if (hold !== undefined) {
      // Retry the original publication and release, never inspect or cancel a held attempt.
      if (hold === 'unpublished') await publishHeldTurn(coreDb, input, attempt, input.held);
      continue;
    }
    try {
      if (attempt.backendId !== input.executionBackend.id)
        throw new Error('Attempt backend identity changed.');
      const entry = requireSchedulerAdmissionEntry(coreDb, attempt.queueEntryId);
      const revoked = !currentSchedulerAdmissionWorkspaceAuthority(
        coreDb,
        entry,
        'runtime.launch',
        true
      );
      const preparationExpired =
        attempt.deadline === null &&
        Date.parse(timestamp) - Date.parse(attempt.createdAt) >= EXECUTION_ATTEMPT_BUDGET_MS;
      const executionExpired = attempt.deadline !== null && attempt.deadline <= timestamp;
      const cutoff =
        attempt.phase === 'open' && readWorkspaceObservationCutoff(coreDb.dataRoot, attempt);
      let current = attempt;
      if (
        attempt.phase === 'open' &&
        (cutoff || revoked || executionExpired || preparationExpired)
      ) {
        const preparationFence = preparationExpired && !revoked && !cutoff;
        current = await markSchedulerExecutionAttemptClosing(coreDb, {
          attemptId: attempt.attemptId,
          cause: cutoff
            ? 'observation_limit_reached'
            : revoked
              ? 'authority-revoked'
              : preparationFence
                ? 'preparation-deadline'
                : 'execution-deadline',
          ...(preparationFence ? { requireUnsubmitted: true } : {}),
          ...(input.now ? { now: input.now } : {}),
        });
        // The native submission intent might have won while the expiry check awaited the writer.
        if (preparationFence && current.terminalCause !== 'preparation-deadline') continue;
        if (current.operationId)
          await observeRecoveryOperation(coreDb, input.executionBackend, 'cancel', current);
        else if (!preparationFence) {
          await closeSchedulerExecutionAttemptWithoutEffects(coreDb, {
            attemptId: current.attemptId,
            noOutstandingEffects: true,
            cause: current.terminalCause!,
            ...(input.now ? { now: input.now } : {}),
          });
          await input.projectRecoveredTurn({ ...current, packageSnapshotId: current.inputRef });
        }
      }
      if (current.operationId)
        await observeRecoveryOperation(coreDb, input.executionBackend, 'inspect', current);
      else if (current.phase === 'closing' && current.terminalCause === 'preparation-deadline')
        await closeSchedulerExecutionAttemptWithoutEffects(coreDb, {
          attemptId: current.attemptId,
          noOutstandingEffects: true,
          cause: 'preparation-deadline',
          ...(input.now ? { now: input.now } : {}),
        });
    } catch (error) {
      logRecoveryMaintenanceFailure('attempt-recovery', attempt);
      errors.push(error);
    }
  }
  // A crash may leave definite no-effect closure ahead of product publication. Retry only
  // that existing publication owner, without requesting a never-published AEP snapshot.
  const failures = coreDb.sqlite
    .prepare(`SELECT attempt_id AS attemptId, workspace_id AS workspaceId, thread_id AS threadId,
      turn_id AS turnId, agent_session_id AS agentSessionId FROM scheduler_execution_attempts
    WHERE phase = 'closed' AND disposition = 'not_accepted' AND operation_id IS NULL
      AND terminal_cause IN ('restart-before-effects', 'authority-revoked', 'execution-deadline', 'preparation-deadline', 'observation_limit_reached')
    ORDER BY rowid`)
    .all() as Array<
    Pick<
      SchedulerExecutionAttemptRecord,
      'attemptId' | 'workspaceId' | 'threadId' | 'turnId' | 'agentSessionId'
    >
  >;
  for (const failure of failures) {
    try {
      const attempt = requireSchedulerExecutionAttempt(coreDb, failure.attemptId);
      if (attempt.backendId !== input.executionBackend.id) continue;
      // Readback also releases a waiter whose native close committed with a lost reply.
      if (attempt.terminalCause === 'preparation-deadline')
        releaseExpiredSchedulerPreparation(coreDb, attempt.attemptId);
      if (input.isTurnExecutionActive?.(attempt.turnId)) continue;
      await input.projectRecoveredTurn({ ...attempt, packageSnapshotId: attempt.inputRef });
    } catch (error) {
      logRecoveryMaintenanceFailure('failed-publication', failure);
      errors.push(error);
    }
  }
  if (errors.length)
    throw new AggregateError(errors, 'Execution attempt recovery requires inspection.');
}
