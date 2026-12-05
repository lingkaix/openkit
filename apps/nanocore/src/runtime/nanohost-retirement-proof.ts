import { isDeepStrictEqual } from 'node:util';
import { SandboxPhysicalStopResultSchema } from '@openkit/protocol';
import { z } from 'zod';
import { FsStore } from '../lib/store.js';
import { commandInputHash } from '../storage/control-store-input.js';
import { openAdmittedWorkspaceReadDb, type WorkspaceDb } from '../storage/db.js';
import type { SchedulerExecutionAttemptRecord } from './execution-attempt-records.js';
import {
  readExecutionJournalInvocation,
  readExecutionJournalRoot,
  readRetainedExecutionJournalIntent,
} from './execution-journal.js';
import type { ExecutionJournalIntent, ExecutionStepRef } from './execution-step-journal.js';
import type { NanoHostClaimedCleanupResult } from './nanohost-cleanup-continuation.js';
import { readCreateOccurrence } from './nanohost-create-journal.js';

const operation = 'worker.inspect-original-stop';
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
const proofSchema = z.strictObject({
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
export type NanoHostRetirementProof = z.output<typeof proofSchema>;

function originalRelease(workspace: WorkspaceDb, attempt: SchedulerExecutionAttemptRecord) {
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

function proofRef(release: ExecutionStepRef): ExecutionStepRef {
  return { execution: release.execution, stepId: `s5-stop:${commandInputHash(release).slice(7)}` };
}

/** Reads one local proof under the original owner-scoped release; this is never a command intent. */
export function readOriginalNanoHostRetirementProof(
  workspace: WorkspaceDb,
  attempt: SchedulerExecutionAttemptRecord
) {
  const subject = originalRelease(workspace, attempt);
  if (!subject) return null;
  const ref = proofRef(subject.ref);
  const exists = workspace.sqlite
    .prepare(`SELECT 1 FROM control_execution_steps
    WHERE execution_id=? AND step_id=?`)
    .get(ref.execution.executionId, ref.stepId);
  if (!exists) return null;
  const intent = readRetainedExecutionJournalIntent(workspace, ref);
  const invocation = readExecutionJournalInvocation(workspace, ref);
  const { control, carriage } = intent;
  const proof = proofSchema.parse(JSON.parse(control.inputRefs[0] ?? 'null'));
  const fingerprint = commandInputHash(proof);
  if (
    control.kind !== 'inspect-cleanup' ||
    control.attemptId !== attempt.attemptId ||
    control.fingerprint !== fingerprint ||
    control.inputRefs.length !== 1 ||
    control.operationId !== null ||
    control.deadlineUnixNano !== null ||
    !isDeepStrictEqual(carriage, {
      operation,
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

/** Writes one linked, local observation and checks its original ACK before M4 may fence. */
export async function retainOriginalNanoHostRetirementProof(
  dataRoot: string,
  attempt: SchedulerExecutionAttemptRecord,
  input: NanoHostRetirementProof
) {
  const proof = proofSchema.parse(input);
  const store = new FsStore({ dataRoot });
  const read = <T>(inspect: (workspace: WorkspaceDb) => T) => {
    const workspace = openAdmittedWorkspaceReadDb(dataRoot, attempt.workspaceId);
    try {
      return inspect(workspace);
    } finally {
      workspace.sqlite.close();
    }
  };
  const retained = () =>
    read((workspace) => readOriginalNanoHostRetirementProof(workspace, attempt));
  const fingerprint = commandInputHash(proof);
  let stored = retained();
  if (!stored) {
    const intent = read((workspace): ExecutionJournalIntent => {
      const subject = originalRelease(workspace, attempt);
      if (
        !subject ||
        subject.create.requestId !== proof.createRequestId ||
        attempt.attemptId !== proof.attemptId
      )
        throw new Error('NanoHost Stop has no original release obligation.');
      const { ref, release } = subject;
      const step = proofRef(ref);
      return {
        execution: release.execution,
        stepId: step.stepId,
        parentStepId: null,
        parent: null,
        inspectedStep: ref,
        carriage: {
          operation,
          requestId: step.stepId,
          sequence: null,
          bindingRef: release.carriage.bindingRef,
        },
        control: {
          ...release.control,
          kind: 'inspect-cleanup',
          target: null,
          operationId: null,
          deadlineUnixNano: null,
          invocationId: step.stepId,
          inputRefs: [JSON.stringify(proof)],
          outputRefs: [],
          fingerprint,
          retryPermitted: false,
        },
        span: {
          ...release.span,
          spanId: commandInputHash(step).slice(7, 23),
          parentSpanId: release.execution.span.spanId,
          name: operation,
          startTimeUnixNano: BigInt(Date.now()) * 1_000_000n,
          endTimeUnixNano: null,
          status: { code: 'UNSET' },
          events: [],
          links: [
            {
              traceId: release.span.traceId,
              spanId: release.span.spanId,
              flags: release.span.flags,
              attributes: [],
              droppedAttributesCount: 0,
            },
          ],
        },
      };
    });
    await store
      .writeWorkspaceExecutionJournalIntent(attempt.workspaceId, intent)
      .catch(() => undefined);
    stored = retained();
  }
  if (!stored || !isDeepStrictEqual(stored.proof, proof))
    throw new Error('NanoHost original release cannot acknowledge the same Stop proof.');
  if (stored.state === 'intent') {
    const ref = stored.ref;
    const { current, root } = read((workspace) =>
      workspace.sqlite
        .transaction(() => ({
          current: readExecutionJournalInvocation(workspace, ref),
          root: readExecutionJournalRoot(workspace, ref.execution),
        }))
        .deferred()
    );
    if (current.state === 'intent' && root.phase !== 'closed') {
      await store
        .settleWorkspaceExecutionJournalStep(attempt.workspaceId, {
          ref: stored.ref,
          expectedExecutionRevision: root.revision,
          state: 'completed',
          outputRefs: [fingerprint],
          span: {
            ...stored.intent.span,
            endTimeUnixNano: BigInt(Date.now()) * 1_000_000n,
            status: { code: 'OK' },
          },
          nextPhase: root.phase,
          terminalCause: root.terminalCause,
          exclusionRefs: root.exclusionRefs,
        })
        .catch(() => undefined);
    }
  }
  const result = retained();
  if (result?.state !== 'completed' || !isDeepStrictEqual(result.proof, proof))
    throw new Error('NanoHost original release lacks its committed Stop proof.');
  return result;
}
