import {
  readExecutionJournalInvocation,
  readExecutionJournalRoot,
  readRetainedExecutionJournalIntent,
  settleExecutionJournalStep,
  writeExecutionJournalIntent,
} from '../runtime/execution-journal.js';
import {
  encodeWorkerCollectionLoss,
  type WorkerCollectionOperation,
  workerCollectionLossKind,
  workerCollectionLossStepId,
  workerCollectionOperations,
} from '../runtime/worker-collection-outcome.js';
import { commandInputHash } from './control-store-input.js';
import { ControlProductPreconditionError } from './control-store-product-records.js';
import { readCoveredInterruptedCollectionAuthority } from './core-journal-native.js';
import type { WorkspaceDb } from './db.js';
import {
  applyControlWorkObservation,
  readControlWorkObservationTurnBinding,
} from './work-observations.js';

/** Settles missing collection without converting any original collect occurrence to success. */
export function applyWorkerCollectionLoss(
  workspace: WorkspaceDb,
  input: { readonly attemptId: string; readonly turnId: string; readonly fenceRef: string },
  peers: {
    readonly core: Parameters<typeof readCoveredInterruptedCollectionAuthority>[0];
    readonly native: Parameters<typeof readCoveredInterruptedCollectionAuthority>[1];
  }
): boolean {
  if (!workspace.sqlite.inTransaction || workspace.sqlite.readonly)
    throw new ControlProductPreconditionError();
  const authority = readCoveredInterruptedCollectionAuthority(
    peers.core,
    peers.native,
    workspace,
    input.attemptId,
    input.fenceRef
  );
  if (!authority || authority.attempt.turnId !== input.turnId) return false;
  const { retirementRef, coverDigest, fenceRef, attempt } = authority;
  const release = readRetainedExecutionJournalIntent(workspace, retirementRef);
  const execution = retirementRef.execution;
  const missing: WorkerCollectionOperation[] = [];
  for (const operation of workerCollectionOperations) {
    const steps = workspace.sqlite
      .prepare(`SELECT step_id AS id FROM control_execution_steps
      WHERE execution_id=? AND json_extract(control_json,'$.attemptId')=?
        AND json_extract(invocation_json,'$.carriage.operation')=?`)
      .all(execution.executionId, attempt.attemptId, operation) as { id: string }[];
    const original = steps.map(({ id }) =>
      readExecutionJournalInvocation(workspace, { execution, stepId: id })
    );
    const successes = original.filter(
      (step) => step.state === 'completed' && step.control.kind === 'collect'
    );
    if (successes.length > 1 || original.some((step) => step.state === 'intent'))
      throw new ControlProductPreconditionError();
    const stepId = workerCollectionLossStepId(retirementRef, operation);
    const ref = { execution, stepId };
    const loss = encodeWorkerCollectionLoss({
      kind: workerCollectionLossKind,
      operation,
      fenceRef,
      coverDigest,
    });
    const retained = original.filter((step) => step.control.kind === 'inspect-cleanup');
    if (
      retained.length &&
      (successes.length ||
        retained.length !== 1 ||
        retained[0]!.ref.stepId !== stepId ||
        retained[0]!.state !== 'completed' ||
        retained[0]!.control.outputRefs.length !== 1 ||
        retained[0]!.control.outputRefs[0] !== loss)
    )
      throw new ControlProductPreconditionError();
    if (successes.length) continue;
    missing.push(operation);
    if (retained.length) continue;
    const root = readExecutionJournalRoot(workspace, execution);
    const clock = BigInt(Date.now()) * 1_000_000n;
    const span = {
      ...release.span,
      spanId: commandInputHash(ref).slice(7, 23),
      parentSpanId: release.execution.span.spanId,
      name: operation,
      startTimeUnixNano: clock,
      endTimeUnixNano: null,
      status: { code: 'UNSET' as const },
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
    };
    writeExecutionJournalIntent(workspace, {
      execution: { ...release.execution, exclusionRefs: root.exclusionRefs },
      stepId,
      parentStepId: null,
      parent: null,
      inspectedStep: retirementRef,
      carriage: { ...release.carriage, requestId: stepId, sequence: null, operation },
      control: {
        ...release.control,
        kind: 'inspect-cleanup',
        target: null,
        operationId: null,
        deadlineUnixNano: null,
        invocationId: stepId,
        inputRefs: [attempt.turnId, attempt.inputRef],
        outputRefs: [],
        fingerprint: commandInputHash({ ref, loss }),
        retryPermitted: false,
      },
      span,
    });
    settleExecutionJournalStep(workspace, {
      ref,
      expectedExecutionRevision: readExecutionJournalRoot(workspace, execution).revision,
      state: 'completed',
      outputRefs: [loss],
      span: { ...span, endTimeUnixNano: clock, status: { code: 'OK' } },
      nextPhase: root.phase,
      terminalCause: root.terminalCause,
      exclusionRefs: root.exclusionRefs,
    });
  }
  if (missing.length === 0) return true;
  const owner = { kind: 'workspace' as const, workspaceId: workspace.workspaceId };
  const work = { turnId: attempt.turnId, threadId: attempt.threadId };
  const binding = readControlWorkObservationTurnBinding(workspace.sqlite, owner, work);
  if (!binding.coverage || !binding.turn.completedAt) throw new ControlProductPreconditionError();
  applyControlWorkObservation(
    workspace.sqlite,
    owner,
    {
      ...work,
      bodies: [],
      observation: {
        id: `worker.collection-lost:${attempt.turnId}`,
        type: 'worker.collection-lost',
        ts: new Date(binding.turn.completedAt).toISOString(),
        obs: 'nanocore',
        ret: 'turn-evidence',
        payload: { kind: workerCollectionLossKind, uncollected: missing },
      },
    },
    'worker-collection-loss'
  );
  return true;
}
