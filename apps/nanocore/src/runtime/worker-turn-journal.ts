import { randomBytes, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import { getControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { borrowAdmittedWorkspaceReadDb, type WorkspaceDb } from '../storage/db.js';
import { currentScopeLifetime } from '../storage/main-read-handles.js';
import type { requireSchedulerExecutionAttempt } from './execution-attempts.js';
import {
  decodeExecutionJournalSpan,
  WORKSPACE_WORKER_TURN_EXECUTION_DEFINITION,
} from './execution-journal.js';
import type {
  EndedExecutionStep,
  ExecutionInvocation,
  ExecutionJournalAdmission,
  ExecutionJournalIntent,
  ExecutionJournalSettlement,
  ExecutionStepControl,
  ExecutionStepRef,
} from './execution-step-journal.js';
import { commandInputHash } from './idempotent-command.js';
import { endWorkerTurnJournalStep, readWorkerTurnJournal } from './nanohost-create-settlement.js';
import type { WorkerBackendSessionRecord } from './worker-backend-session-records.js';

/** Minimal structural writer required by Worker Turn journal operations without a runtime Store import. */
export interface WorkerTurnJournalWriter {
  writeWorkspaceExecutionJournalIntent(
    workspaceId: string,
    input: ExecutionJournalIntent
  ): Promise<ExecutionInvocation>;
  settleWorkspaceExecutionJournalStep(
    workspaceId: string,
    input: ExecutionJournalSettlement,
    consumeIntent?: ExecutionJournalIntent
  ): Promise<EndedExecutionStep>;
}

/** Creates only actual pre-effect obligations; the first Turn binding commits these intents atomically. */
export async function prepareWorkerTurnJournalIntents(
  workspaceDb: WorkspaceDb,
  environmentPackage: AgentEnvironmentPackage,
  attempt: ReturnType<typeof requireSchedulerExecutionAttempt>,
  target: ExecutionStepControl['target'],
  predecessor?: ReturnType<typeof requireSchedulerExecutionAttempt>
): Promise<ExecutionJournalIntent[]> {
  const turnId = environmentPackage.scope.turnId;
  if (
    attempt.turnId !== turnId ||
    attempt.workspaceId !== workspaceDb.workspaceId ||
    attempt.launchId !== environmentPackage.scope.launchId ||
    !attempt.bindingRef ||
    attempt.phase !== 'open'
  )
    throw new Error('Worker journal requires its original unexecuted admission.');
  const opening = currentScopeLifetime(workspaceDb, true);
  if (!opening || (predecessor && !predecessor.fenceRef))
    throw new Error('Worker journal requires its original Workspace and predecessor fence.');
  const { dataRoot, workspaceId } = workspaceDb;
  const result = await getControlStoreWorkerClient().readWorkspaceSnapshotAtRoot(
    dataRoot,
    workspaceId,
    'workspace.worker-turn-root',
    {
      workspaceId,
      path: opening.path,
      turnId,
      predecessor: predecessor
        ? { attemptId: predecessor.attemptId, fenceRef: predecessor.fenceRef! }
        : null,
    }
  );
  if (result.state !== 'value' || currentScopeLifetime(workspaceDb, true) !== opening)
    throw new Error('Worker Turn journal admission is unavailable.');
  const original = result.value;
  const startTimeUnixNano = BigInt(Date.now()) * 1_000_000n;
  const newSpan: ExecutionJournalAdmission['span'] = {
    traceId: randomBytes(16).toString('hex'),
    spanId: randomBytes(8).toString('hex'),
    flags: 0,
    name: 'worker.turn',
    kind: 'INTERNAL',
    startTimeUnixNano,
    endTimeUnixNano: null,
    status: { code: 'UNSET' },
    attributes: [],
    droppedAttributesCount: 0,
    events: [],
    droppedEventsCount: 0,
    links: [],
    droppedLinksCount: 0,
    instrumentationScope: {
      name: 'openkit.nanocore.runtime',
      attributes: [],
      droppedAttributesCount: 0,
    },
    resource: { attributes: [], droppedAttributesCount: 0 },
  };
  const span: ExecutionJournalAdmission['span'] = original
    ? { ...original.span, endTimeUnixNano: null }
    : newSpan;
  const admission: ExecutionJournalAdmission = {
    ref: original?.ref ?? {
      owner: { kind: 'workspace', workspaceId: workspaceDb.workspaceId },
      executionId: randomUUID(),
    },
    definitionVersion: WORKSPACE_WORKER_TURN_EXECUTION_DEFINITION,
    workId: turnId,
    fingerprint:
      original?.fingerprint ??
      commandInputHash({
        turnId,
        attemptId: attempt.attemptId,
        bindingRef: attempt.bindingRef,
        packageSnapshotId: environmentPackage.snapshotId,
      }),
    exclusionRefs: original?.exclusionRefs ?? [attempt.attemptId, attempt.bindingRef],
    span,
  };
  const control: ExecutionStepControl = {
    definitionVersion: admission.definitionVersion,
    kind: 'materialize',
    target,
    workId: turnId,
    operationId: attempt.operationId,
    attemptId: attempt.attemptId,
    invocationId: randomUUID(),
    actor: environmentPackage.scope.triggerActor,
    inputRefs: [turnId, environmentPackage.snapshotId],
    outputRefs: [],
    fingerprint: admission.fingerprint,
    // A Policy snapshot is not a PermissionDecision identity.
    permittingDecisionRef: null,
    authorityRefs: [turnId, environmentPackage.scope.launchId, attempt.attemptId],
    retryDeclarationRef: null,
    retryPermitted: false,
    deadlineUnixNano:
      attempt.deadline === null ? null : BigInt(Date.parse(attempt.deadline)) * 1_000_000n,
    physicalFenceRefs: [],
  };
  return (['materialize', 'terminal-publication', 'release'] as const).map((kind) => ({
    execution: admission,
    stepId: randomUUID(),
    parentStepId: null,
    control: {
      ...control,
      kind,
      invocationId: randomUUID(),
      target: kind === 'terminal-publication' ? null : control.target,
    },
    parent: null,
    carriage: {
      operation: `worker.${kind}`,
      requestId: environmentPackage.scope.requestId ?? turnId,
      sequence: null,
      bindingRef: attempt.bindingRef,
    },
    inspectedStep: null,
    span: {
      ...span,
      spanId: randomBytes(8).toString('hex'),
      parentSpanId: span.spanId,
      name: `worker.${kind}`,
    },
  }));
}

/** Reads this attempt's acknowledged output prefix; terminality or physical absence supplies no substitute. */
export async function hasCompletedWorkerTurnCollection(
  workspaceDb: WorkspaceDb,
  session: Pick<
    WorkerBackendSessionRecord,
    'turnId' | 'attemptId' | 'sandboxBindingRef' | 'packageSnapshotId'
  >
): Promise<boolean> {
  const journal = await readWorkerTurnJournal(workspaceDb, session.turnId, { kind: 'root' });
  if (journal.kind !== 'root') throw new Error('Worker Turn root is unavailable.');
  const { root, generation } = journal;
  const client = getControlStoreWorkerClient();
  const stepRead = await client.readWorkspaceSnapshotAtRoot(
    workspaceDb.dataRoot,
    workspaceDb.workspaceId,
    'workspace.worker-turn-collection-steps',
    { executionId: root.ref.executionId }
  );
  if (stepRead.state !== 'value' || stepRead.openingGeneration !== generation) {
    throw new Error('Workspace execution step collection read is unavailable.');
  }
  const rows = stepRead.value;
  const operations = [
    'worker.collect.transcript',
    'worker.collect.capture',
    'worker.collect.publication',
  ];
  let prefix = 0;
  for (const { stepId } of rows) {
    const read = await readWorkerTurnJournal(
      workspaceDb,
      session.turnId,
      { kind: 'invocation', ref: { execution: root.ref, stepId } },
      generation
    );
    if (read.kind !== 'invocation') throw new Error('Worker Turn collection step is unavailable.');
    const { invocation } = read;
    if (
      invocation.state === 'completed' &&
      invocation.control.attemptId === session.attemptId &&
      invocation.carriage.bindingRef === session.sandboxBindingRef &&
      invocation.control.inputRefs.includes(session.packageSnapshotId) &&
      invocation.carriage.operation === operations[prefix]
    )
      prefix += 1;
    if (prefix === operations.length) return true;
  }
  return false;
}

/** Retrieves one original planned obligation; absent or duplicate rows require recovery. */
async function readWorkerTurnJournalObligation(
  workspaceDb: WorkspaceDb,
  turnId: string,
  kind: 'materialize' | 'terminal-publication' | 'release',
  selector?: { attemptId?: string; bindingRef?: string }
) {
  const journal = await readWorkerTurnJournal(workspaceDb, turnId, { kind: 'root' });
  if (journal.kind !== 'root') throw new Error('Worker Turn root is unavailable.');
  const client = getControlStoreWorkerClient();
  const stepRead = await client.readWorkspaceSnapshotAtRoot(
    workspaceDb.dataRoot,
    workspaceDb.workspaceId,
    'workspace.worker-turn-obligation-steps',
    {
      executionId: journal.root.ref.executionId,
      kind,
      operation: `worker.${kind}`,
    }
  );
  if (stepRead.state !== 'value' || stepRead.openingGeneration !== journal.generation) {
    throw new Error('Workspace execution step obligation read is unavailable.');
  }
  const candidates = stepRead.value;
  const rows =
    selector && (selector.attemptId !== undefined || candidates.length > 1)
      ? candidates.filter(
          (row) =>
            (selector.attemptId === undefined ||
              JSON.parse(row.control_json).attemptId === selector.attemptId) &&
            (selector.bindingRef === undefined ||
              JSON.parse(row.invocation_json).carriage.bindingRef === selector.bindingRef)
        )
      : candidates;
  if (rows.length !== 1) throw new Error('Worker journal requires its original unique obligation.');
  const selected = await readWorkerTurnJournal(
    workspaceDb,
    turnId,
    { kind: 'invocation', ref: { execution: journal.root.ref, stepId: rows[0]!.step_id } },
    journal.generation
  );
  if (selected.kind !== 'invocation') throw new Error('Worker Turn obligation is unavailable.');
  const { invocation } = selected;
  return {
    ...journal,
    invocation,
    span: decodeExecutionJournalSpan(JSON.parse(rows[0]!.span_json)),
  };
}

/** Admits one real runtime invocation before its effect, retaining the original root and authority. */
export async function beginWorkerTurnJournalStep(
  store: WorkerTurnJournalWriter,
  workspaceScope: Pick<WorkspaceDb, 'dataRoot' | 'workspaceId'>,
  turnId: string,
  kind:
    | 'open-session'
    | 'inspect-session'
    | 'deliver-start'
    | 'deliver-steer'
    | 'collect'
    | 'cancel'
    | 'inspect-cleanup'
    | 'resolve-setup'
    | 'validate-setup'
    | 'materialize'
    | 'consume-receipt',
  carriage?: ExecutionJournalIntent['carriage'],
  correlation?: {
    attemptId?: string;
    operationId: string | null;
    deadline: string | null;
    parent?: ExecutionJournalIntent;
    inspectedStep?: ExecutionStepRef;
    target?: ExecutionStepControl['target'];
    inputRefs?: ExecutionStepControl['inputRefs'];
    additionalAuthorityRef?: string;
  }
): Promise<ExecutionJournalIntent> {
  const workspaceDb = borrowAdmittedWorkspaceReadDb(
    workspaceScope.dataRoot,
    workspaceScope.workspaceId
  );
  const original = await readWorkerTurnJournalObligation(
    workspaceDb,
    turnId,
    'materialize',
    correlation?.attemptId
      ? { attemptId: correlation.attemptId }
      : carriage?.bindingRef
        ? { bindingRef: carriage.bindingRef }
        : undefined
  );
  const { root, invocation } = original;
  if (root.phase === 'closed') throw new Error('Worker journal execution is already closed.');
  const parent = correlation?.parent;
  let inspectedSpan: ReturnType<typeof decodeExecutionJournalSpan> | undefined;
  if (correlation?.inspectedStep) {
    const inspected = await readWorkerTurnJournal(
      workspaceDb,
      turnId,
      { kind: 'invocation', ref: correlation.inspectedStep },
      original.generation
    );
    if (
      inspected.kind !== 'invocation' ||
      !isDeepStrictEqual(inspected.invocation.ref.execution, root.ref)
    )
      throw new Error('Worker Turn inspection owner changed.');
    const ended = await readWorkerTurnJournal(
      workspaceDb,
      turnId,
      { kind: 'ended', executionId: root.ref.executionId },
      original.generation
    );
    if (ended.kind !== 'ended') throw new Error('Worker Turn inspection steps unavailable.');
    inspectedSpan = ended.steps.find(
      (step) => step.ref.stepId === inspected.invocation.ref.stepId
    )?.span;
  }
  const selectedCarriage = carriage ?? { ...invocation.carriage, operation: `worker.${kind}` };
  let deadlineUnixNano = correlation
    ? correlation.deadline === null
      ? null
      : BigInt(Date.parse(correlation.deadline)) * 1_000_000n
    : invocation.control.deadlineUnixNano;
  // Execution work cannot acquire a later expiry than its originally admitted Turn.
  // Cleanup and receipt consumption have their separately bounded invocation allowance.
  if (
    !['inspect-cleanup', 'consume-receipt', 'cancel'].includes(kind) &&
    invocation.control.deadlineUnixNano !== null &&
    (deadlineUnixNano === null || deadlineUnixNano > invocation.control.deadlineUnixNano)
  )
    deadlineUnixNano = invocation.control.deadlineUnixNano;
  const span = {
    ...original.span,
    spanId: randomBytes(8).toString('hex'),
    startTimeUnixNano: BigInt(Date.now()) * 1_000_000n,
    endTimeUnixNano: null,
    name: `worker.${kind}`,
    parentSpanId: parent?.span.spanId ?? root.span.spanId,
    status: { code: 'UNSET' as const },
    events: [],
    links: inspectedSpan
      ? [
          {
            traceId: inspectedSpan.traceId,
            spanId: inspectedSpan.spanId,
            flags: inspectedSpan.flags,
            attributes: [],
            droppedAttributesCount: 0,
          },
        ]
      : [],
  };
  const intent: ExecutionJournalIntent = {
    execution: {
      ref: root.ref,
      definitionVersion: root.definitionVersion,
      workId: root.workId,
      fingerprint: root.fingerprint,
      exclusionRefs: root.exclusionRefs,
      span: { ...root.span, endTimeUnixNano: null },
    },
    stepId: randomUUID(),
    parentStepId: parent?.stepId ?? null,
    control: {
      ...invocation.control,
      kind,
      operationId: selectedCarriage.requestId,
      fingerprint: commandInputHash({
        execution: root.fingerprint,
        kind,
        carriage: selectedCarriage,
      }),
      ...(correlation?.target !== undefined ? { target: correlation.target } : {}),
      ...(correlation?.inputRefs === undefined ? {} : { inputRefs: correlation.inputRefs }),
      ...(correlation?.additionalAuthorityRef === undefined
        ? {}
        : {
            authorityRefs: [
              ...invocation.control.authorityRefs,
              correlation.additionalAuthorityRef,
            ],
          }),
      invocationId: randomUUID(),
      outputRefs: [],
      ...(correlation
        ? {
            operationId: correlation.operationId,
            deadlineUnixNano,
          }
        : {}),
    },
    parent: parent
      ? {
          ref: { execution: parent.execution.ref, stepId: parent.stepId },
          deadlineUnixNano: parent.control.deadlineUnixNano,
        }
      : null,
    carriage: selectedCarriage,
    inspectedStep: correlation?.inspectedStep ?? null,
    span,
  };
  if (
    parent?.control.deadlineUnixNano !== null &&
    parent?.control.deadlineUnixNano !== undefined &&
    (intent.control.deadlineUnixNano === null ||
      intent.control.deadlineUnixNano > parent.control.deadlineUnixNano)
  )
    throw new Error('Worker child invocation cannot renew its original parent allowance.');
  await store.writeWorkspaceExecutionJournalIntent(workspaceScope.workspaceId, intent);
  return intent;
}

/** Ends actual materialization only after its owner acknowledged the real result. */
export async function endWorkerTurnMaterialization(
  store: WorkerTurnJournalWriter,
  workspaceDb: WorkspaceDb,
  turnId: string,
  state: 'completed' | 'unknown',
  outputRefs: readonly string[] = [],
  attemptId?: string
): Promise<void> {
  const original = await readWorkerTurnJournalObligation(
    workspaceDb,
    turnId,
    'materialize',
    attemptId ? { attemptId } : undefined
  );
  if (original.invocation.state !== 'intent')
    throw new Error('Worker materialization obligation is already ended.');
  await store.settleWorkspaceExecutionJournalStep(workspaceDb.workspaceId, {
    ref: original.invocation.ref,
    expectedExecutionRevision: original.root.revision,
    state,
    outputRefs,
    span: {
      ...original.span,
      endTimeUnixNano: BigInt(Date.now()) * 1_000_000n,
      status: { code: state === 'completed' ? 'OK' : 'ERROR' },
    },
    nextPhase: original.root.phase,
    terminalCause: original.root.terminalCause,
    exclusionRefs: original.root.exclusionRefs,
  });
}

/** Records this owner's complete-domain release proof without changing historical unknown outcomes. */
export async function endWorkerTurnJournalRelease(
  store: WorkerTurnJournalWriter,
  workspaceDb: WorkspaceDb,
  turnId: string,
  fenceRef: string,
  selection?: { attemptId: string; keepOpen?: true }
): Promise<void> {
  let release = await readWorkerTurnJournalObligation(workspaceDb, turnId, 'release', selection);
  if (release.invocation.state === 'completed') {
    if (!isDeepStrictEqual(release.invocation.control.outputRefs, [fenceRef]))
      throw new Error('Worker release fence conflicts with its retained result.');
    if (release.root.phase === 'closed' || selection?.keepOpen) return;
  } else if (release.invocation.state !== 'intent')
    throw new Error('Worker release obligation conflicts with its result.');
  const steps = await readWorkerTurnJournal(
    workspaceDb,
    turnId,
    { kind: 'ended', executionId: release.root.ref.executionId },
    release.generation
  );
  if (steps.kind !== 'ended') throw new Error('Worker release steps unavailable.');
  const ended = steps.steps;
  // This entry is reached only after releaseTerminalAttempt verifies output, collection,
  // drain, route revocation and the exact backend fence. Link that later proof separately.
  for (const unknown of ended.filter(
    (step) =>
      step.state === 'unknown' &&
      (selection === undefined || step.control.attemptId === selection.attemptId)
  )) {
    const inspections = await readWorkerTurnJournal(
      workspaceDb,
      turnId,
      { kind: 'linked', ref: unknown.ref },
      release.generation
    );
    if (inspections.kind !== 'linked') throw new Error('Worker release inspections unavailable.');
    const linked = inspections.links;
    if (
      linked.some(
        ({ inspection }) =>
          inspection.state === 'completed' &&
          inspection.control.kind === 'inspect-cleanup' &&
          isDeepStrictEqual(inspection.control.outputRefs, [fenceRef])
      )
    )
      continue;
    const inspection = await beginWorkerTurnJournalStep(
      store,
      workspaceDb,
      turnId,
      'inspect-cleanup',
      {
        ...release.invocation.carriage,
        operation: 'worker.release-inspection',
        requestId: fenceRef,
      },
      { ...selection, operationId: fenceRef, deadline: null, inspectedStep: unknown.ref }
    );
    await endWorkerTurnJournalStep(store, workspaceDb, inspection, 'completed', [fenceRef]);
  }
  release = await readWorkerTurnJournalObligation(workspaceDb, turnId, 'release', selection);
  let ref = release.invocation.ref;
  let span = release.span;
  if (release.invocation.state === 'completed') {
    const inspection = await beginWorkerTurnJournalStep(
      store,
      workspaceDb,
      turnId,
      'inspect-cleanup',
      {
        ...release.invocation.carriage,
        operation: 'worker.release-inspection',
        requestId: fenceRef,
      },
      { ...selection, operationId: fenceRef, deadline: null, inspectedStep: release.invocation.ref }
    );
    ref = { execution: inspection.execution.ref, stepId: inspection.stepId };
    span = inspection.span;
    release = await readWorkerTurnJournalObligation(workspaceDb, turnId, 'release', selection);
  }
  const canClose =
    !selection?.keepOpen && release.root.openSteps.every((step) => step.stepId === ref.stepId);
  await store.settleWorkspaceExecutionJournalStep(workspaceDb.workspaceId, {
    ref,
    expectedExecutionRevision: release.root.revision,
    state: 'completed',
    outputRefs: [fenceRef],
    span: {
      ...span,
      endTimeUnixNano: BigInt(Date.now()) * 1_000_000n,
      status: { code: 'OK' },
    },
    nextPhase: selection?.keepOpen ? 'open' : canClose ? 'closed' : 'closing',
    terminalCause: release.root.terminalCause,
    exclusionRefs: canClose ? [] : release.root.exclusionRefs,
  });
}
