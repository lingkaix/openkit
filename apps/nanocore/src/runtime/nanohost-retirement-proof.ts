import { isDeepStrictEqual } from 'node:util';
import { FsStore } from '../lib/store.js';
import { commandInputHash } from '../storage/control-store-input.js';
import { openAdmittedWorkspaceReadDb, type WorkspaceDb } from '../storage/db.js';
import type { SchedulerExecutionAttemptRecord } from './execution-attempt-records.js';
import { readExecutionJournalInvocation, readExecutionJournalRoot } from './execution-journal.js';
import type { ExecutionJournalIntent } from './execution-step-journal.js';
import type { NanoHostSealedInspectionSlot } from './nanohost-harness-records.js';
import {
  type NanoHostRetirementProof,
  NanoHostRetirementProofSchema,
  nanoHostRetirementProofOperation as operation,
  readOriginalNanoHostReleaseSubject as originalRelease,
  nanoHostRetirementProofRef as proofRef,
  readOriginalNanoHostInspectionNoSend,
  readOriginalNanoHostRetirementProof,
} from './nanohost-retirement-proof-records.js';
import { endWorkerTurnJournalStep } from './worker-governance-turn-executor.js';

export {
  type NanoHostRetirementProof,
  readOriginalNanoHostRetirementProof,
} from './nanohost-retirement-proof-records.js';

/** Writes one linked, local observation and checks its original ACK before M4 may fence. */
export async function retainOriginalNanoHostRetirementProof(
  dataRoot: string,
  attempt: SchedulerExecutionAttemptRecord,
  input: NanoHostRetirementProof
) {
  const proof = NanoHostRetirementProofSchema.parse(input);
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

/** Accounts for both original intents before the Native writer may expire the retained slot. */
export async function recordOriginalNanoHostInspectionNoSend(
  dataRoot: string,
  attempt: SchedulerExecutionAttemptRecord,
  slot: NanoHostSealedInspectionSlot,
  assertStillQueued: () => void
): Promise<boolean> {
  const store = new FsStore({ dataRoot });
  const scope = { dataRoot, workspaceId: attempt.workspaceId };
  const read = () => {
    const workspace = openAdmittedWorkspaceReadDb(dataRoot, attempt.workspaceId);
    try {
      return workspace.sqlite
        .transaction(() => readOriginalNanoHostInspectionNoSend(workspace, attempt, slot))
        .deferred();
    } finally {
      workspace.sqlite.close();
    }
  };
  for (const role of ['child', 'wait'] as const) {
    const plan = read();
    if (!plan) return false;
    if (plan[role].state === 'cancelled') continue;
    assertStillQueued();
    await endWorkerTurnJournalStep(store, scope, plan[`${role}Intent`], 'cancelled', [
      plan.noSendRef,
    ]);
  }
  const result = read();
  return result?.child.state === 'cancelled' && result.wait.state === 'cancelled';
}
