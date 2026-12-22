import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import { type Turn, workspaceIdForOwner } from '@openkit/protocol';
import type { CoreDb } from '../storage/db.js';
import { readRetainedNanoHostSubmission } from '../storage/nanohost-submitted-lease.js';
import type { WorkInputRef } from '../storage/workspace-work-inputs-storage-ops.js';
import {
  acceptSchedulerExecutionObservation,
  type recordSchedulerExecutionOperation,
  schedulerExecutionCorrelation,
} from './execution-attempts.js';
import { inspectKernelInputDisposition, readKernelInputObligation } from './execution-journal.js';
import { TurnStartValidationError } from './orchestrator.js';
import type { WorkerGovernanceBackend } from './worker-governance-backend.js';
import { supportsWorkerInputReadBack } from './worker-outcome-input.js';

/** Proof from the original owner that a Turn submission stopped before entering the Harness queue. */
export interface NanoHostUnenqueuedTurnStart {
  readonly operationId: string;
  readonly reason?: string | undefined;
}

/** Structural pending-request delivery command owner used by Worker outcome delivery. */
export interface WorkerOutcomeStore {
  applyPendingRequestCommand(
    workspaceId: string,
    command:
      | {
          readonly action: 'delivery-release' | 'delivery-unknown';
          readonly workspaceId: string;
          readonly turnId: string;
          readonly now: string;
        }
      | {
          readonly action: 'delivery-consumed' | 'delivery-non-submission';
          readonly workspaceId: string;
          readonly threadId: string;
          readonly turnId: string;
          readonly input: WorkInputRef;
          readonly now: string;
        }
  ): Promise<{ readonly requestIds: readonly string[] }>;
}

async function projectWorkerInputFinding(
  store: WorkerOutcomeStore,
  coreDb: CoreDb,
  submission: WorkerSubmissionAttempt,
  now: string,
  readFinding: typeof readWorkerInputFinding
): Promise<void> {
  const finding = readFinding(coreDb, submission.attemptId);
  if (!finding) return;
  await store.applyPendingRequestCommand(finding.workspaceId, {
    action: finding.disposition === 'consumed' ? 'delivery-consumed' : 'delivery-non-submission',
    workspaceId: finding.workspaceId,
    threadId: finding.threadId,
    turnId: finding.turnId,
    input: finding.input,
    now,
  });
}

export type WorkerSubmissionAttempt = Awaited<ReturnType<typeof recordSchedulerExecutionOperation>>;

/** The first FULL Core decision permits dispatch. An original inspection carries no new authority. */
export type AdmitNanoHostSubmission = (input: {
  readonly attemptId: string;
  readonly observedAt?: string;
}) => Promise<{
  readonly state: 'admitted-now' | 'inspect-original';
  readonly attempt: WorkerSubmissionAttempt;
}>;

/** Recovery owns an unresolved original submission. This invocation has no cleanup authority. */
export class NanoHostSubmissionHeld extends TurnStartValidationError {
  constructor() {
    super('recovery_required', 'Inspect the original NanoHost submission before continuing.', 503);
  }
}

/** Carries proof from the original owner that this submission stopped before the Harness queue. */
export class NanoHostStartupRefused extends Error {
  constructor(readonly unenqueued: NanoHostUnenqueuedTurnStart) {
    super('Native submission liveness or adoption proof is unavailable.');
  }
}

/** Fail before requesting capacity or contacting a Worker whose inference cannot be observed. */
export async function requireWorkerOutcomeReceiver(
  store: WorkerOutcomeStore,
  turn: Turn,
  pkg: Pick<AgentEnvironmentPackage, 'llm' | 'control'>,
  admit: AdmitNanoHostSubmission | undefined,
  now: string
) {
  if (admit && supportsWorkerInputReadBack(pkg)) return;
  const workspaceId = workspaceIdForOwner(turn.owner);
  await store.applyPendingRequestCommand(workspaceId, {
    action: 'delivery-release',
    workspaceId,
    turnId: turn.id,
    now,
  });
  throw new TurnStartValidationError(
    'worker_input_read_back_unavailable',
    'This Worker cannot prove processing of Pending Request outcomes.',
    409
  );
}

/**
 * Resolves startup only after the Scheduler records acceptance of this submission.
 * A frozen batch still requires a separate receiver proof.
 */
export async function submitWorkerInput(
  coreDb: CoreDb,
  submission: WorkerSubmissionAttempt,
  pendingStore: WorkerOutcomeStore | undefined,
  now: () => string,
  submit: () => ReturnType<WorkerGovernanceBackend['submit']>
) {
  // A crash inside submit cannot leave the batch eligible for another contact.
  if (pendingStore) {
    const moved = await pendingStore.applyPendingRequestCommand(submission.workspaceId, {
      action: 'delivery-unknown',
      workspaceId: submission.workspaceId,
      turnId: submission.turnId,
      now: now(),
    });
    if (!moved.requestIds.length) throw new NanoHostSubmissionHeld();
  }
  let observed: Awaited<ReturnType<typeof submit>>;
  try {
    observed = await submit();
  } catch (error) {
    if (
      pendingStore &&
      error instanceof NanoHostStartupRefused &&
      error.unenqueued.operationId === submission.operationId
    ) {
      await acceptSchedulerExecutionObservation(coreDb, {
        ...schedulerExecutionCorrelation(submission),
        disposition: 'not_accepted',
        execution: 'terminal',
        fenceRef: null,
        outcomeRef: null,
      });
      await projectWorkerInputFinding(
        pendingStore,
        coreDb,
        submission,
        now(),
        readWorkerInputFinding
      );
    }
    throw error;
  }
  const accepted = await acceptSchedulerExecutionObservation(coreDb, observed);
  if (
    pendingStore &&
    accepted?.attemptId === submission.attemptId &&
    accepted.disposition === 'not_accepted'
  )
    await projectWorkerInputFinding(
      pendingStore,
      coreDb,
      submission,
      now(),
      readWorkerInputFinding
    );
  if (
    !accepted ||
    accepted.attemptId !== submission.attemptId ||
    accepted.turnId !== submission.turnId ||
    accepted.operationId !== submission.operationId ||
    accepted.disposition !== 'accepted' ||
    observed.disposition !== 'accepted'
  )
    throw new Error(
      'Native submission is unresolved; inspect its original operation without replay.'
    );
  return observed;
}

/** Returns only a committed finding for the original attempt and ordered selection. */
export function readWorkerInputFinding(db: CoreDb, attemptId: string) {
  const original = readRetainedNanoHostSubmission(db, attemptId);
  if (!original) return;
  const { attempt, grant } = original.lease;
  const { workspaceId, threadId, turnId } = attempt;
  const obligation = readKernelInputObligation(db, grant, {
    owner: { kind: 'workspace', workspaceId },
    inputId: turnId,
  });
  if (
    !obligation ||
    obligation.selected.order !== 0 ||
    obligation.selected.originalInvocationId !== turnId
  )
    return;
  const disposition = inspectKernelInputDisposition(db, obligation.ref);
  if (
    disposition !== 'consumed' &&
    !(disposition === 'non-submission' && attempt.disposition === 'not_accepted')
  )
    return;
  return { workspaceId, threadId, turnId, input: obligation.selected.input, disposition } as const;
}
