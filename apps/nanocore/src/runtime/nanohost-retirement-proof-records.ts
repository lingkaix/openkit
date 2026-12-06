import { isDeepStrictEqual } from 'node:util';
import { canonicalJsonText, SandboxPhysicalStopResultSchema } from '@openkit/protocol';
import { z } from 'zod';
import { commandInputHash } from '../storage/control-store-input.js';
import type { WorkspaceDb } from '../storage/db.js';
import type { SchedulerExecutionAttemptRecord } from './execution-attempt-records.js';
import {
  readExecutionJournalInvocation,
  readRetainedExecutionJournalIntent,
} from './execution-journal.js';
import type { ExecutionStepRef } from './execution-step-journal.js';
import { readConsumption, readCreateOccurrence } from './nanohost-create-journal.js';
import type { NanoHostSealedInspectionSlot } from './nanohost-harness-records.js';

export const nanoHostRetirementProofOperation = 'worker.inspect-original-stop';
const text = z.string().min(1);
const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const committedStop = SandboxPhysicalStopResultSchema.refine(
  (
    value
  ): value is Extract<z.output<typeof SandboxPhysicalStopResultSchema>, { state: 'deleted' }> =>
    value.state === 'deleted' &&
    value.writerObservation !== undefined &&
    (value.proofKind === 'exact'
      ? value.originPhysicalEpoch === value.observingPhysicalEpoch
      : value.originPhysicalEpoch !== value.observingPhysicalEpoch)
);
const claimRef = z.strictObject({
  participantId: text,
  originalLaunchRef: text,
  sandboxIncarnation: text,
  dbGeneration: z.number().int().positive().safe(),
});
export const NanoHostRetirementProofSchema = z.strictObject({
  attemptId: text,
  createRequestId: text,
  placementDigest: digest,
  fenceRef: digest,
  claim: claimRef,
  stop: committedStop,
  observer: z.strictObject({
    targetId: text,
    identityId: text,
    deploymentId: text,
    connectionGeneration: z.number().int().positive().safe(),
  }),
});
export type NanoHostRetirementProof = z.output<typeof NanoHostRetirementProofSchema>;

export function readOriginalNanoHostReleaseSubject(
  workspace: WorkspaceDb,
  attempt: SchedulerExecutionAttemptRecord
) {
  const create = readCreateOccurrence(workspace, attempt);
  if (!create) return null;
  const execution = create.original.ref.execution;
  const rows = workspace.sqlite
    .prepare(`SELECT step_id AS stepId FROM control_execution_steps
    WHERE execution_id=? AND json_extract(control_json,'$.kind')='release'
      AND json_extract(control_json,'$.attemptId')=?
      AND json_extract(invocation_json,'$.carriage.operation')='worker.release'
    LIMIT 2`)
    .all(execution.executionId, attempt.attemptId) as { stepId: string }[];
  if (rows.length !== 1) return null;
  const ref = { execution, stepId: rows[0]!.stepId };
  const release = readRetainedExecutionJournalIntent(workspace, ref);
  if (release.carriage.bindingRef !== attempt.bindingRef) return null;
  return { ref, release, create };
}

export function nanoHostRetirementProofRef(release: ExecutionStepRef): ExecutionStepRef {
  return { execution: release.execution, stepId: `s5-stop:${commandInputHash(release).slice(7)}` };
}

/** Reads one local proof under the original owner-scoped release; this is never a command intent. */
export function readOriginalNanoHostRetirementProof(
  workspace: WorkspaceDb,
  attempt: SchedulerExecutionAttemptRecord
) {
  const subject = readOriginalNanoHostReleaseSubject(workspace, attempt);
  if (!subject) return null;
  const ref = nanoHostRetirementProofRef(subject.ref);
  const exists = workspace.sqlite
    .prepare(`SELECT 1 FROM control_execution_steps
    WHERE execution_id=? AND step_id=?`)
    .get(ref.execution.executionId, ref.stepId);
  if (!exists) return null;
  const intent = readRetainedExecutionJournalIntent(workspace, ref);
  const invocation = readExecutionJournalInvocation(workspace, ref);
  const { control, carriage } = intent;
  const proof = NanoHostRetirementProofSchema.parse(JSON.parse(control.inputRefs[0] ?? 'null'));
  const fingerprint = commandInputHash(proof);
  if (
    control.kind !== 'inspect-cleanup' ||
    control.attemptId !== attempt.attemptId ||
    control.fingerprint !== fingerprint ||
    control.inputRefs.length !== 1 ||
    control.operationId !== null ||
    control.deadlineUnixNano !== null ||
    !isDeepStrictEqual(carriage, {
      operation: nanoHostRetirementProofOperation,
      requestId: ref.stepId,
      sequence: null,
      bindingRef: attempt.bindingRef,
    }) ||
    !isDeepStrictEqual(intent.inspectedStep, subject.ref) ||
    intent.parent !== null ||
    proof.attemptId !== attempt.attemptId ||
    proof.createRequestId !== subject.create.requestId ||
    (invocation.state === 'completed'
      ? !isDeepStrictEqual(control.outputRefs, [fingerprint])
      : invocation.state !== 'intent' || control.outputRefs.length !== 0)
  )
    throw new Error('NanoHost original release has conflicting retained Stop proof.');
  return { retirementRef: subject.ref, ref, proof, intent, state: invocation.state };
}

/** Only the exact queued inspection can end with this no-send disposition. */
export function readOriginalNanoHostInspectionNoSend(
  workspace: WorkspaceDb,
  attempt: SchedulerExecutionAttemptRecord,
  slot: NanoHostSealedInspectionSlot
) {
  const retained = readOriginalNanoHostRetirementProof(workspace, attempt);
  if (retained?.state !== 'completed' || retained.proof.fenceRef !== attempt.fenceRef) return null;
  const execution = retained.retirementRef.execution;
  const rows = workspace.sqlite
    .prepare(`SELECT step_id AS stepId FROM control_execution_steps
    WHERE execution_id=? AND json_extract(control_json,'$.attemptId')=?
    AND json_extract(invocation_json,'$.carriage.operation')='session.inspect'
    AND json_extract(invocation_json,'$.carriage.requestId')=?
    AND json_extract(invocation_json,'$.carriage.sequence')=?
    AND json_extract(invocation_json,'$.carriage.bindingRef')=? LIMIT 2`)
    .all(
      execution.executionId,
      attempt.attemptId,
      slot.operationId,
      slot.sequence,
      slot.bindingRef
    ) as { stepId: string }[];
  if (rows.length !== 1) return null;
  const childRef = { execution, stepId: rows[0]!.stepId };
  const child = readExecutionJournalInvocation(workspace, childRef);
  const parent = child.parent;
  if (
    child.control.kind !== 'inspect-session' ||
    child.control.operationId !== slot.operationId ||
    !parent ||
    !isDeepStrictEqual(parent.ref.execution, execution)
  )
    return null;
  const wait = readExecutionJournalInvocation(workspace, parent.ref);
  if (
    wait.control.kind !== 'inspect-session' ||
    wait.control.attemptId !== attempt.attemptId ||
    wait.carriage.operation !== 'worker.session.inspect.wait' ||
    wait.carriage.sequence !== null ||
    wait.carriage.bindingRef !== slot.bindingRef ||
    wait.parent !== null
  )
    return null;
  const childIntent = readRetainedExecutionJournalIntent(workspace, childRef);
  if (readConsumption(workspace, childIntent)) return null;
  const childCount = workspace.sqlite
    .prepare(`SELECT COUNT(*) FROM control_execution_steps
    WHERE execution_id=? AND parent_step_id=?`)
    .pluck()
    .get(execution.executionId, wait.ref.stepId);
  if (childCount !== 1) return null;
  const noSendRef = `worker.no-send/v1:${canonicalJsonText({
    retirementRef: retained.retirementRef,
    fenceRef: retained.proof.fenceRef,
    slot,
    child: childRef,
    wait: wait.ref,
  })}`;
  if (
    ![child, wait].every((step) =>
      step.state === 'intent'
        ? step.control.outputRefs.length === 0
        : step.state === 'cancelled' && isDeepStrictEqual(step.control.outputRefs, [noSendRef])
    )
  )
    return null;
  return {
    noSendRef,
    child,
    childIntent,
    wait,
    waitIntent: readRetainedExecutionJournalIntent(workspace, wait.ref),
  };
}
