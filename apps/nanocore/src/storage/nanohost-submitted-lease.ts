import {
  requireSchedulerExecutionAttempt,
  type SchedulerExecutionAttemptRecord,
} from '../runtime/execution-attempt-records.js';
import { readKernelSchedulerGrantInDb } from '../runtime/execution-journal.js';
import type {
  ControlWorkerFinalStatusCommand,
  SubmittedNanoHostGrant,
} from '../runtime/execution-step-journal.js';
import { requireSchedulerExecutionAttemptAdmissionContext } from '../scheduler-records.js';
import { commandInputHash } from './control-store-input.js';
import type { CoreDb } from './db.js';

export type { SubmittedNanoHostGrant };

/** Adapter-private native liveness and credentials extend the generic attempt, never its phases. */
export interface NanoHostExecutionAttemptRecord extends SchedulerExecutionAttemptRecord {
  readonly launchId: string;
  readonly inputRef: string;
  readonly bindingRef: string;
  readonly deadline: string | null;
  readonly sessionCompatibilityKey: string | null;
  readonly heartbeatTimeoutMs: number;
  readonly heartbeatDeadline: string;
  readonly startupDeadline: string;
  readonly lastAcceptedHeartbeatAt: string | null;
  readonly lastWorkerSequence: number | null;
  readonly recoveryState: string | null;
  readonly recoveryDeadline: string | null;
  readonly workerProcessKeyHash: string | null;
  readonly workerControlTokenHash: string | null;
  readonly workerInferenceTokenHash: string | null;
  readonly workerCapabilityTokenHash: string | null;
}

/** Retained Core grant + non-secret attempt coordinates bound to a NanoHost worker submission. */
export interface NanoHostRecoveryLease {
  readonly grant: SubmittedNanoHostGrant;
  readonly attempt: Omit<
    NanoHostExecutionAttemptRecord,
    | 'sessionCompatibilityKey'
    | 'heartbeatTimeoutMs'
    | 'heartbeatDeadline'
    | 'startupDeadline'
    | 'lastAcceptedHeartbeatAt'
    | 'lastWorkerSequence'
    | 'recoveryState'
    | 'recoveryDeadline'
    | 'workerProcessKeyHash'
    | 'workerControlTokenHash'
    | 'workerInferenceTokenHash'
    | 'workerCapabilityTokenHash'
  >;
}

/** Original Core correlation to carry from the deciding connection into the Native savepoint. */
export interface NanoHostWorkerCoordinates {
  readonly lease: NanoHostRecoveryLease;
  readonly requestId: string | null;
}

export function readRetainedNanoHostSubmission(
  coreDb: CoreDb,
  attemptId: string
): NanoHostWorkerCoordinates | null {
  const attempt = requireSchedulerExecutionAttempt(coreDb, attemptId);
  if (
    attempt.backendId !== 'nanohost' ||
    !attempt.launchId ||
    !attempt.inputRef ||
    !attempt.bindingRef ||
    !attempt.deadline ||
    attempt.operationId !==
      commandInputHash({ attemptId, inputRef: attempt.inputRef, operation: 'submit' })
  )
    return null;
  const grant = readKernelSchedulerGrantInDb(
    coreDb,
    { owner: { kind: 'server' }, executionId: attemptId },
    attempt.operationId
  );
  if (
    !grant?.deadline ||
    grant.backendId !== attempt.backendId ||
    grant.attemptId !== attemptId ||
    grant.turnId !== attempt.turnId ||
    grant.operationId !== attempt.operationId ||
    grant.inputRef !== attempt.inputRef ||
    grant.bindingRef !== attempt.bindingRef ||
    grant.deadline !== attempt.deadline
  )
    return null;
  const admission = requireSchedulerExecutionAttemptAdmissionContext(coreDb, attemptId);
  if (admission.backendId !== grant.backendId) return null;
  return {
    requestId: admission.requestId ?? null,
    lease: {
      grant,
      attempt: {
        ...attempt,
        launchId: attempt.launchId,
        inputRef: attempt.inputRef,
        bindingRef: attempt.bindingRef,
      },
    },
  };
}

/** Authenticated by the Core writer under the original submitted grant before carriage. */
export interface NanoHostWorkerFinalDecision {
  readonly kind: 'decided' | 'cancellation-decided' | 'replay';
  readonly grant: SubmittedNanoHostGrant;
  readonly fingerprint: string;
  readonly acceptedAt: string;
  readonly eventAcceptedAt: string;
}

/** The Core receipt binds this exact semantic final, including its Worker sequence. */
export function nanoHostWorkerFinalDecisionFingerprint(
  input: ControlWorkerFinalStatusCommand
): string {
  return commandInputHash({
    lineage: input.lineage,
    sandboxBindingRef: input.sandboxBindingRef,
    tokenHash: input.tokenHash,
    sequence: input.payload.sequence,
    terminalData: input.payload.terminalData,
  });
}
