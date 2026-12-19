import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalJsonText } from '@openkit/protocol';
import { sha256CanonicalJson, sha256Hex } from '@openkit/protocol/digest';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createDefaultWorkerControlGateway } from '../app.js';
import { readRetainedNanoHostSubmission } from '../storage/nanohost-submitted-lease.js';
import { nanoHostWorkerLineage } from '../storage/nanohost-worker-binding.js';
import { storageRequestId } from '../storage/storage-owner.js';
import { currentAdmittedTestNanoHostStorage } from '../test-support/admitted-nanohost.js';
import {
  createTestAgentSetup,
  recordTestAgentEnvironmentPackage,
} from '../test-support/agent-environment.js';
import {
  createDemoStore,
  DEMO_THREAD_ID as threadId,
  DEMO_WORKSPACE_ID as workspaceId,
} from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { recordTestExecutionAttempt } from '../test-support/execution-attempt.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import {
  materializeTestNanoHostWorker,
  seedTestNanoHostWorkerLaunch,
} from '../test-support/nanohost-worker-lease.js';
import { recordTestNativeRuntimeTarget } from '../test-support/native-environment.js';
import { observeNativeTaskStartup } from '../test-support/native-task-admission.js';
import { createPendingRequestFixture } from '../test-support/pending-request.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import {
  closeTestCoreDb,
  createTestCoreDb,
  createTestWorkspaceDb,
  disposeTestStore,
} from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { schedulerExecutionCorrelation } from './execution-attempt-records.js';
import {
  commitKernelInputProofInDb,
  inspectKernelInputDisposition,
  readExecutionJournalEndedSteps,
  readExecutionJournalInvocation,
  readExecutionJournalRoot,
  readRetainedExecutionJournalIntent,
} from './execution-journal.js';
import {
  inspectPendingWorkerDelivery,
  resumeFrozenPendingDeliveryAtStartup,
} from './pending-request-flow.js';
import { readFrozenSchedulerInputForTurn } from './scheduler-dispatch-input.js';
import { withPreparedWorkerSubmission } from './worker-governance-turn-executor.js';
import {
  readWorkerInputFinding,
  requireWorkerOutcomeReceiver,
  submitWorkerInput,
} from './worker-outcome-delivery.js';

const now = () => new Date().toISOString();
const requestIds = ['first-question', 'second-question'];

async function prepareWorkerBatch(reverse = false) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-worker-outcomes-'));
  const coreDb = createTestCoreDb(dataRoot);
  onTestFinished(() => disposeTestStore(dataRoot, coreDb));
  const userId = ensureLocalUser(coreDb);
  const triggerActor = { kind: 'user' as const, id: userId };
  const store = await createDemoStore({ dataRoot });
  recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId: userId });
  const target = await recordTestNativeRuntimeTarget(coreDb);
  const openWorkspace = (id: string) => createTestWorkspaceDb(dataRoot, id);
  const workspace = openWorkspace(workspaceId);
  onTestFinished(() => closeTestCoreDb(workspace));
  const turnId = testEntityId('tu', 'turn_worker_delivery');
  const agentId = createTestAgentSetup().manifest.id;
  const pending = createPendingRequestFixture({ coreDb, store, workspaceId });
  onTestFinished(pending.close);
  const raising = await store.createTurn(
    workspaceId,
    threadId,
    'Ask for input',
    triggerActor,
    null,
    { agentId }
  );
  for (const requestId of requestIds) {
    const questions = [
      {
        id: 'tone',
        header: 'Tone',
        question: 'Which tone?',
        options: [],
        isOther: true,
        isSecret: false,
      },
    ];
    const requestItemId = testEntityId('it', requestId);
    const record = await pending.raise(
      {
        workspaceId,
        threadId,
        raisingTurnId: raising.id,
        requestId,
        requestItemId,
        kind: 'user-input',
        requesterKind: 'worker',
        agentId,
        responsibleUserId: userId,
        questions,
        now: now(),
      },
      {
        id: requestItemId,
        owner: raising.owner,
        threadId,
        turnId: raising.id,
        type: 'user-input-request',
        responsibleUserId: userId,
        userInputRequestId: requestId,
        prompt: 'Which tone?',
        questions,
        status: 'completed',
        createdAt: now(),
        completedAt: now(),
      }
    );
    await pending.answer(record, { kind: 'local', userId }, { tone: ['Detailed'] });
  }
  await store.updateTurn(raising.id, { status: 'completed', completedAt: now() });
  store.startPendingRequestDelivery({ coreDb, openWorkspace });
  await store.startupPendingDeliveryDecisions();
  const text = 'Process both answers';
  const turn = await store.createTurn(workspaceId, threadId, text, triggerActor, null, {
    turnId,
    agentId,
    executorKind: 'worker',
  });
  const scope = { workspaceId, threadId, turnId };
  const before = readFrozenSchedulerInputForTurn(dataRoot, scope);
  expect(before).toHaveLength(requestIds.length);
  for (const id of requestIds)
    expect(pending.read(id)).toMatchObject({ delivery: 'frozen', deliveryTurnId: turnId });
  const admission = await createTestQueueEntry(coreDb, {
    ...scope,
    backendId: 'nanohost',
    triggerActor,
    queueEntryId: 'worker-outcomes',
    requestId: 'request_worker_delivery',
    requestedAgentId: agentId,
    text,
    now,
  });
  const attemptId = testEntityId('attempt', turnId);
  const rendered =
    JSON.stringify({
      triggerInput: text,
      pendingOutcomes: (reverse ? [...before!].reverse() : before!).map(({ text }) =>
        JSON.parse(text)
      ),
    }) +
    '\n\nRead knowledge-overview.md\n\nOpenKit submission ' +
    sha256Hex(attemptId);
  const pkg = await recordTestAgentEnvironmentPackage(workspace, {
    coreDb,
    suffix: 'worker_delivery',
    triggerActor,
    threadId,
    workspaceInputIds: [],
    configurePackage: (pkg) => ({
      ...pkg,
      extensions: {
        ...pkg.extensions,
        openkit: { ...(pkg.extensions?.openkit as object), turnInput: rendered },
      },
    }),
  });
  const { launchId } = pkg.scope;
  const bindingRef = 'worker-outcomes-sandbox';
  const inputRef = pkg.snapshotId;
  recordTestExecutionAttempt(coreDb, {
    entry: admission,
    attemptId,
    launchId,
    inputRef,
    bindingRef,
    now,
  });
  const { owner } = await materializeTestNanoHostWorker(coreDb, {
    admission,
    attemptId,
    target,
    imageDigest: 'registry.example/worker',
    now,
    backendSessionId: testEntityId('sbxi', attemptId),
  });
  await owner.backendSession({ kind: 'handoff', attemptId });
  const preparation = {
    coreDb,
    attemptId,
    inputRef,
    bindingRef,
    now,
    native: {
      admit: () => owner.firstSubmission({ attemptId, observedAt: now() }),
    },
  };
  return {
    owner,
    pkg,
    rendered,
    store,
    coreDb,
    turn,
    scope,
    before,
    pending,
    workspace,
    preparation,
    attemptId,
    openWorkspace,
  };
}

it.each(['neither', 'predecessor', 'current'] as const)(
  'joins a single accepted submission across overlapping startup observers (restored=%s)',
  async (restored) => {
    const { store, coreDb, turn, preparation, pending } = await prepareWorkerBatch();
    const predecessor = observeNativeTaskStartup(store);
    onTestFinished(predecessor.restore);
    const current = observeNativeTaskStartup(store);
    onTestFinished(current.restore);
    if (restored === 'predecessor') predecessor.restore();
    if (restored === 'current') current.restore();
    const started = vi.fn();
    const contact = vi.fn();
    const remaining = restored === 'current' ? predecessor : current;
    void remaining.waitFor(turn.id).then(started);
    await withPreparedWorkerSubmission(preparation, (submission) =>
      submitWorkerInput(coreDb, submission, store, now, async () => {
        contact();
        return {
          ...schedulerExecutionCorrelation(submission),
          disposition: 'accepted',
          execution: 'pending',
          fenceRef: null,
          outcomeRef: null,
        };
      })
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(contact).toHaveBeenCalledOnce();
    expect(started).toHaveBeenCalledOnce();
    for (const id of requestIds) expect(pending.read(id)?.delivery).toBe('delivery-unknown');
  }
);

it('acknowledges startup for the accepted Turn while its batch is still unknown', async () => {
  const { store, coreDb, turn, preparation, pending } = await prepareWorkerBatch();
  const startup = observeNativeTaskStartup(store);
  onTestFinished(startup.restore);
  const started = vi.fn();
  const unrelated = vi.fn();
  void startup.waitFor(turn.id).then(started);
  void startup.waitFor(testEntityId('tu', 'other')).then(unrelated);
  await withPreparedWorkerSubmission(preparation, (submission) =>
    submitWorkerInput(coreDb, submission, store, now, async () => {
      expect(started).not.toHaveBeenCalled();
      return {
        ...schedulerExecutionCorrelation(submission),
        disposition: 'accepted',
        execution: 'pending',
        fenceRef: null,
        outcomeRef: null,
      };
    })
  );
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(started).toHaveBeenCalledOnce();
  expect(unrelated).not.toHaveBeenCalled();
  for (const id of requestIds) expect(pending.read(id)?.delivery).toBe('delivery-unknown');
});

it.each([
  'crash',
  'exact',
  'other batch',
  'other Turn',
  'refused',
  'restart after proof',
  'lost intake reply',
  'intake evidence only',
  'unverified evidence',
] as const)(
  'settles a frozen Worker batch only from its receiver evidence (%s)',
  async (scenario) => {
    const {
      store,
      coreDb,
      turn,
      scope,
      before,
      pending,
      workspace,
      preparation,
      attemptId,
      openWorkspace,
    } = await prepareWorkerBatch();
    const readObligation = () => {
      const { grant } = readRetainedNanoHostSubmission(coreDb, attemptId)!.lease;
      const steps = readExecutionJournalEndedSteps(
        coreDb,
        readExecutionJournalRoot(coreDb, grant.execution)
      );
      const step = steps.find(
        ({ ref }) =>
          readExecutionJournalInvocation(coreDb, ref).carriage.kernelInput?.kind ===
          'input-obligation'
      );
      if (!step) throw new Error('Missing original frozen input obligation');
      const original = readRetainedExecutionJournalIntent(coreDb, step.ref);
      const fact = original.carriage.kernelInput;
      if (fact?.kind !== 'input-obligation') throw new Error('Missing selection');
      expect(fact.selected.grant).toEqual(grant);
      expect(fact.selected.originalInvocationId).toBe(turn.id);
      expect(fact.selected.input).toEqual({
        owner: turn.owner,
        inputId: turn.id,
        digest: sha256Hex(
          JSON.stringify(before!.map(({ input: { inputId, digest } }) => ({ inputId, digest })))
        ),
      });
      return { grant, step, original, selected: structuredClone(fact.selected) };
    };
    const wait = vi.fn(async () => {
      for (const id of requestIds) expect.soft(pending.read(id)?.delivery).toBe('delivery-unknown');
      if (scenario === 'crash') throw new Error('Worker stopped after intake');
      const { grant, step, original, selected } = readObligation();
      if (scenario === 'other batch') selected.input.digest = 'b'.repeat(64);
      if (scenario === 'other Turn') selected.grant.turnId = testEntityId('tu', 'another-turn');
      const proof = {
        kind: 'intake',
        finding: scenario === 'intake evidence only' ? 'accepted' : 'consumed',
        selected,
        obligation: step.ref,
        boundary: 'receiver-read-back',
        evidence: {
          backendId: grant.backendId,
          ref: 'worker-observation',
          digest: sha256CanonicalJson(selected),
        },
      } as const;
      const occurrence = {
        deploymentId: 'fixture-deployment',
        sourceOwner: grant.backendId,
        verb: 'apply-execution-proof',
        occurrenceKey: 'worker-read-back',
      } as const;
      const result = coreDb.db.transaction(() =>
        commitKernelInputProofInDb(
          coreDb,
          {
            ...original,
            carriage: {
              operation: 'submit',
              requestId: grant.operationId,
              sequence: null,
              bindingRef: grant.bindingRef,
            },
            inspectedStep: step.ref,
            control: { ...original.control, kind: 'observe' },
            span: {
              ...original.span,
              spanId: '1234567890abcdef',
              links: [
                {
                  traceId: step.span.traceId,
                  spanId: step.span.spanId,
                  flags: 0,
                  attributes: [],
                  droppedAttributesCount: 0,
                },
              ],
            },
          },
          {
            ...occurrence,
            requestId: storageRequestId(occurrence),
            target: selected.grant,
            expectedGeneration: grant.generation,
            inputDigest: sha256CanonicalJson(proof),
          },
          proof,
          true,
          (evidence, received) =>
            scenario !== 'unverified evidence' &&
            evidence.boundary === 'receiver-read-back' &&
            evidence.evidence?.digest === sha256CanonicalJson(selected) &&
            received.operationId === grant.operationId
        )
      );
      expect(result.state).toBe(
        scenario === 'other Turn' || scenario === 'other batch'
          ? 'conflict'
          : scenario === 'unverified evidence'
            ? 'unknown'
            : 'settled'
      );
      if (scenario === 'restart after proof') throw new Error('Lost Workspace projection');
    });
    const submit = vi.fn(async (correlation: ReturnType<typeof schedulerExecutionCorrelation>) => {
      readObligation();
      for (const id of requestIds) expect.soft(pending.read(id)?.delivery).toBe('delivery-unknown');
      if (scenario === 'lost intake reply') throw new Error('Lost intake reply');
      return {
        ...correlation,
        disposition: scenario === 'refused' ? ('not_accepted' as const) : ('accepted' as const),
        execution: scenario === 'refused' ? ('terminal' as const) : ('pending' as const),
        fenceRef: null,
        outcomeRef: null,
      };
    });
    const inspect = () =>
      inspectPendingWorkerDelivery(
        store,
        coreDb,
        workspace,
        threadId,
        attemptId,
        now(),
        readWorkerInputFinding
      );
    const run = async () => {
      await withPreparedWorkerSubmission(preparation, (submission) =>
        submitWorkerInput(coreDb, submission, store, now, () =>
          submit(schedulerExecutionCorrelation(submission))
        )
      );
      await inspect();
      await wait();
      await inspect();
    };
    if (scenario === 'crash') await expect(run()).rejects.toThrow('Worker stopped after intake');
    else if (scenario === 'refused')
      await expect(run()).rejects.toThrow('Native submission is unresolved');
    else if (scenario === 'lost intake reply')
      await expect(run()).rejects.toThrow('Lost intake reply');
    else if (scenario === 'restart after proof')
      await expect(run()).rejects.toThrow('Lost Workspace projection');
    else await run();
    expect(submit).toHaveBeenCalledOnce();
    expect(wait).toHaveBeenCalledTimes(
      scenario === 'refused' || scenario === 'lost intake reply' ? 0 : 1
    );
    const reopened = createPendingRequestFixture({ coreDb, store, workspaceId });
    onTestFinished(reopened.close);
    const check = (delivery: string) => {
      for (const id of requestIds)
        expect(reopened.read(id)).toMatchObject({
          delivery,
          deliveryTurnId: scenario === 'refused' ? null : turn.id,
          publicationTurnId: turn.id,
        });
    };
    check(
      scenario === 'exact'
        ? 'delivered'
        : scenario === 'refused'
          ? 'undelivered'
          : 'delivery-unknown'
    );
    if (scenario === 'refused') {
      expect(inspectKernelInputDisposition(coreDb, readObligation().step.ref)).toBe(
        'non-submission'
      );
    }
    if (scenario !== 'refused') {
      readObligation();
      expect(readFrozenSchedulerInputForTurn(coreDb.dataRoot, scope)).toEqual(before);
      const startTurn = vi.fn(async () => {});
      await resumeFrozenPendingDeliveryAtStartup(store, {
        readWorkerInputFinding,
        coreDb,
        openWorkspace,
        workerDelivery: { startTurn },
      });
      expect(startTurn).not.toHaveBeenCalled();
      check(
        scenario === 'exact' || scenario === 'restart after proof'
          ? 'delivered'
          : 'delivery-unknown'
      );
      await expect(run()).rejects.toThrow('Inspect the original NanoHost submission');
      expect(submit).toHaveBeenCalledOnce();
    }
  }
);

it.each(['exact retry', 'stale identity', 'omitted navigation', 'missing sequence'] as const)(
  'requires an authenticated Worker receipt before acknowledging consumption (%s)',
  async (scenario) => {
    const { coreDb, store, pending, attemptId, preparation, workspace, owner, pkg, rendered } =
      await prepareWorkerBatch();
    const gateway = createDefaultWorkerControlGateway(
      coreDb,
      undefined,
      { state: 'ready', value: currentAdmittedTestNanoHostStorage(coreDb)! },
      undefined,
      store
    );
    await gateway.waitForRestore();
    const registration = gateway.registerSession(pkg, {
      sandboxBindingRef: preparation.bindingRef,
    });
    const tokenHash = registration.workerControlTokenHash;
    await withPreparedWorkerSubmission(preparation, async (submission) => {
      await seedTestNanoHostWorkerLaunch(coreDb, attemptId, registration, now());
      return submitWorkerInput(coreDb, submission, store, now, async () => ({
        ...schedulerExecutionCorrelation(submission),
        disposition: 'accepted',
        execution: 'pending',
        outcomeRef: null,
        fenceRef: null,
      }));
    });
    const original = readRetainedNanoHostSubmission(coreDb, attemptId)!;
    const lineage = nanoHostWorkerLineage(original);
    const coordinates = { lineage, tokenHash, sandboxBindingRef: preparation.bindingRef };
    const sequence = 1;
    const record = {
      schemaVersion: 1,
      kind: 'event',
      sequence,
      lineage,
      event: {
        type: 'input.consumed',
        data: {
          submissionId: sha256Hex(scenario === 'stale identity' ? 'previous attempt' : attemptId),
          inputDigest: sha256Hex(
            scenario === 'omitted navigation' ? rendered.split('\n')[0]! : rendered
          ),
        },
      },
    } as const;
    const accept = () =>
      owner.workerControlRecord({
        ...coordinates,
        payload: {
          kind: 'sequence',
          operation: 'event_append',
          sequence,
          fingerprint: canonicalJsonText(record),
        },
      });
    const receipt = () =>
      owner.workerControlRecord({
        ...coordinates,
        payload: {
          kind: 'record',
          operation: 'event_append',
          record,
          sequence,
          recordKey: String(sequence),
          acceptedAt: now(),
        },
      });
    const proofs = () =>
      readExecutionJournalEndedSteps(
        coreDb,
        readExecutionJournalRoot(coreDb, original.lease.grant.execution)
      ).filter(
        ({ ref }) =>
          readExecutionJournalInvocation(coreDb, ref).carriage.kernelInput?.kind === 'input-proof'
      );
    if (scenario !== 'missing sequence')
      expect(await accept()).toMatchObject({ kind: 'sequence', duplicate: false });
    expect(proofs()).toHaveLength(0);
    if (scenario === 'exact retry') {
      expect(await receipt()).toEqual({ kind: 'record' });
      expect(proofs()).toHaveLength(1);
      expect(await accept()).toMatchObject({ kind: 'sequence', duplicate: true });
      expect(await receipt()).toEqual({ kind: 'record' });
      expect(proofs()).toHaveLength(1);
      // A lost reply after the Core decision must finish Workspace projection on gateway replay.
      const result = await gateway.appendEvent({
        authorization: `Bearer ${registration.token}`,
        lineage,
        record,
      });
      expect(result.accepted).toBe(true);
      for (const id of requestIds) expect(pending.read(id)?.delivery).toBe('delivered');
      expect(proofs()).toHaveLength(1);
    } else {
      await expect(receipt()).rejects.toThrow();
      expect(proofs()).toHaveLength(0);
    }
    await inspectPendingWorkerDelivery(
      store,
      coreDb,
      workspace,
      threadId,
      attemptId,
      now(),
      readWorkerInputFinding
    );
    for (const id of requestIds)
      expect(pending.read(id)?.delivery).toBe(
        scenario === 'exact retry' ? 'delivered' : 'delivery-unknown'
      );
  }
);

it('refuses direct Login before admitting or contacting a Worker with an outcome batch', async () => {
  const { store, turn, pkg, pending, preparation } = await prepareWorkerBatch();
  const admit = vi.fn(preparation.native.admit);
  await expect(
    requireWorkerOutcomeReceiver(
      store,
      turn,
      { control: pkg.control, llm: { ...pkg.llm, mode: 'harness' } },
      admit,
      now()
    )
  ).rejects.toMatchObject({ code: 'worker_input_read_back_unavailable' });
  expect(admit).not.toHaveBeenCalled();
  for (const id of requestIds)
    expect(pending.read(id)).toMatchObject({
      delivery: 'undelivered',
      deliveryTurnId: null,
      publicationTurnId: turn.id,
    });
});

it('rejects a rendered Worker batch in the wrong order before contact', async () => {
  const { preparation, attemptId, coreDb, pending } = await prepareWorkerBatch(true);
  const submit = vi.fn(async () => {});
  await expect(withPreparedWorkerSubmission(preparation, submit)).rejects.toThrow(
    'Inspect the original NanoHost submission'
  );
  expect(submit).not.toHaveBeenCalled();
  expect(readRetainedNanoHostSubmission(coreDb, attemptId)).toBeNull();
  for (const id of requestIds) expect(pending.read(id)?.delivery).toBe('frozen');
});
