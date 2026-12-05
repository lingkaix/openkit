import { isDeepStrictEqual } from 'node:util';
import { SandboxPhysicalStopResultSchema } from '@openkit/protocol';
import { z } from 'zod';
import { commandInputHash } from '../storage/control-store-input.js';
import type { WorkspaceDb } from '../storage/db.js';
import type { SchedulerExecutionAttemptRecord } from './execution-attempt-records.js';
import {
  readExecutionJournalInvocation,
  readRetainedExecutionJournalIntent,
} from './execution-journal.js';
import type { ExecutionStepRef } from './execution-step-journal.js';
import type { NanoHostClaimedCleanupResult } from './nanohost-cleanup-continuation.js';
import { readCreateOccurrence } from './nanohost-create-journal.js';

export const nanoHostRetirementProofOperation = 'worker.inspect-original-stop';
const text = z.string().min(1);
const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const committedStop = SandboxPhysicalStopResultSchema.refine(
  (value): value is Extract<NanoHostClaimedCleanupResult, { kind: 'epoch-fenced' }>['proof'] =>
    value.state === 'deleted' &&
    value.proofKind === 'epoch-fenced' &&
    value.writerObservation !== undefined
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
