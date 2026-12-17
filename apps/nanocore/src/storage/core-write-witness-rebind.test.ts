import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { MessagePort } from 'node:worker_threads';
import { allocateEntityId } from '@openkit/protocol';
import { expect, it, vi } from 'vitest';
import { publishCoreJournal } from '../runtime/core-journal-owner.js';
import { readCoreIdleDeleteReceipt } from '../runtime/core-journal-records.js';
import {
  acceptSchedulerExecutionObservation,
  bindSchedulerExecutionAttemptSession,
  closeSchedulerExecutionAttemptWithFence,
  createSchedulerExecutionAttempt,
  finalizeSchedulerExecutionAttemptInput,
  markSchedulerExecutionAttemptClosing,
  requireSchedulerExecutionAttempt,
  schedulerExecutionCorrelation,
} from '../runtime/execution-attempt-records.js';
import {
  CORE_IDLE_CLEANUP_EXECUTION_DEFINITION,
  encodeExecutionJournalValue,
  executionJournalProcessWitness,
  readExecutionJournalInvocation,
} from '../runtime/execution-journal.js';
import type { ExecutionJournalIntent } from '../runtime/execution-step-journal.js';
import { createNanoHostEffectRequest } from '../runtime/nanohost-effect-identity.js';
import { restoreNanoHostSandboxAdmissionIfSafe } from '../runtime/nanohost-harness.js';
import { drainNanoHostSandboxAdmission } from '../runtime/nanohost-harness-records.js';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import {
  mutateAdmittedTestNanoHost,
  readAdmittedSandboxDrainState,
  readAdmittedSandboxRuntimeIdByBindingWhilePaused,
} from '../test-support/admitted-nanohost.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { retainPreparedTestNanoHostSubmission } from '../test-support/nanohost-worker-lease.js';
import { seedSandbox } from '../test-support/sandbox-setup.js';
import { createTestStore } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { commandInputHash } from './control-store-input.js';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import type { ControlCoreJournalInput } from './core-journal-codecs.js';
import {
  host,
  inventory,
  inventoryWithObjects,
  physicalEpoch,
  receiptStoreId,
  targetId,
} from './core-write-witness-host.fixture.js';
import { arm, observe, within } from './core-write-witness-journal.fixture.js';
import { transport } from './core-write-witness-transport.fixture.js';
import { readWorkspaceLifecycle, serverStoragePath } from './db.js';

// A retained delete is meaningful only if the exact same request can withdraw the original resident.
// Exercise both orderings through the real Core idle-intent transaction, not a later object upsert.
async function idleResident(existing?: Awaited<ReturnType<typeof host>>) {
  const f = existing ?? (await host());
  const { core, deploymentId } = f;
  const store = createTestStore({ dataRoot: core.dataRoot });
  const ownerUserId = ensureLocalUser(core);
  const triggerActor = { kind: 'user' as const, id: ownerUserId };
  const { id: workspaceId } = await store.createWorkspace('Idle resident');
  recordWorkspaceOwnerMembership({ coreDb: core, workspaceId, ownerUserId });
  const { id: threadId } = await store.createThread(workspaceId, 'Cleanup');
  const turnId = allocateEntityId('tu');
  const launchId = 'launch_01950000-0000-7000-8000-000000000015';
  const lineage = { workspaceId, threadId, turnId };
  const admission = createSchedulerAdmissionEntry(core, {
    ...lineage,
    queueEntryId: 'queue-witness',
    backendId: 'nanohost',
    triggerActor,
    inputRef: {
      owner: { kind: 'workspace', workspaceId },
      inputId: 'in_witness',
      digest: '1'.repeat(64),
    },
    requestedAgentId: 'agent_worker',
  });
  const { attemptId } = createSchedulerExecutionAttempt(core, {
    entry: admission,
    preparationInput: {},
  });
  const sandboxId = allocateEntityId('sbxi');
  const sandboxBindingRef = `binding-${sandboxId}`;
  const packageSnapshotId = 'pkg-idle';
  bindSchedulerExecutionAttemptSession(core, { attemptId, launchId });
  finalizeSchedulerExecutionAttemptInput(core, {
    attemptId,
    inputRef: packageSnapshotId,
    bindingRef: sandboxBindingRef,
  });
  const identity = {
    launchId,
    backendKind: 'openshell' as const,
    backendSessionId: sandboxId,
    deploymentId,
    packageSnapshotId,
    runtimeTargetId: targetId,
    stagingDirectoryRef: 'server/runtime/worker-backend-sessions/pkg-idle',
    transientProviderInstanceId: null,
  };
  const imageDigest = `sha256:${'a'.repeat(64)}`;
  const timestamp = new Date().toISOString();
  const dbGeneration = readWorkspaceLifecycle(core.sqlite, workspaceId)!.generation!;
  const allocation = {
    sandboxRuntimeId: sandboxId,
    runtimeTargetId: targetId,
    originPhysicalEpoch: physicalEpoch,
    sandboxBindingRef,
    sandboxIntegrationBindingRef: `integration-${sandboxId}`,
    sandboxCompatibilityKey: 'compute-only',
    imageDigest,
    createRequestId: 'a'.repeat(64),
    attemptId,
    allocDeadlineAt: new Date(Date.now() + 60000).toISOString(),
    maxActiveTurns: 1,
    timestamp,
  };
  const nativePath = serverStoragePath(core.dataRoot, 'nanohost');
  const creator = await seedSandbox(nativePath, {
    kind: 'resident',
    dataRoot: core.dataRoot,
    attemptId,
    allocation,
    session: {
      identity,
      backendVersion: 'test',
      backendLineage: { kind: 'reference', imageRef: imageDigest },
      lineage,
      sandboxBindingRef,
      originalReservation: {
        dbGeneration,
        incarnationId: sandboxId,
        sandboxId,
        attachment: { kind: 'compute-only' },
      },
    },
  });
  if (!creator) throw new Error('The original Sandbox creator was not retained.');
  const operation = 'sandbox.delete';
  const input = { attemptId, sandboxId };
  const { requestId } = createNanoHostEffectRequest(creator, attemptId, operation, input);
  await f.exchange.admitSandboxObject({
    spec: {
      incarnationId: sandboxId,
      sandboxId,
      attemptId,
      leaseId: attemptId,
      packageSnapshotId,
      backendSessionId: sandboxId,
      originPhysicalEpoch: physicalEpoch,
      createRequestId: allocation.createRequestId,
      deleteRequestId: requestId!,
      imageDigest,
      sandboxBindingRef,
      sandboxIntegrationBindingRef: allocation.sandboxIntegrationBindingRef,
      policyIntent: {},
      storage: {
        attachmentGeneration: 1,
        layoutDigest: imageDigest,
        scopeDigest: imageDigest,
        storageRef: `wst_${sandboxId}`,
        targets: [{ target: '/openkit/threads', volumeRef: `vol_${sandboxId}` }],
      },
    },
  });
  const emitted = await f.exchange.exchange(f.connection, inventory());
  expect(emitted.objects).toMatchObject([{ id: sandboxId, want: 'run' }]);
  await f.exchange.exchange(
    f.connection,
    inventoryWithObjects(2, emitted.revision, [
      {
        id: sandboxId,
        kind: 'sandbox',
        phase: 'running',
        attempt: 1,
        facts: {
          state: 'open',
          createState: 'created',
          outcomeDigest: imageDigest,
          receiptPhysicalEpoch: physicalEpoch,
          bridgeOpen: true,
          accepted: true,
          integrationReady: true,
        },
      },
    ])
  );
  retainPreparedTestNanoHostSubmission(core, {
    admission,
    attemptId,
    targetId,
    generation: '1',
    observedAt: timestamp,
  });
  const correlation = schedulerExecutionCorrelation(
    requireSchedulerExecutionAttempt(core, attemptId)
  );
  const fenceRef = `sha256:${'c'.repeat(64)}`;
  acceptSchedulerExecutionObservation(core, {
    ...correlation,
    disposition: 'not_accepted',
    execution: 'terminal',
    outcomeRef: null,
    fenceRef,
  });
  markSchedulerExecutionAttemptClosing(core, { attemptId, cause: 'declined' });
  const closed = closeSchedulerExecutionAttemptWithFence(core, {
    correlation,
    fenceRef,
    proof: {
      terminalHandoff: true,
      output: true,
      evidence: true,
      outsideWorkspaceCollection: true,
      integrationDrain: true,
      routesRevoked: true,
    },
  });
  expect(closed).toMatchObject({ phase: 'closed', fenceRef });
  await mutateAdmittedTestNanoHost(core, (sqlite) =>
    drainNanoHostSandboxAdmission(
      { sqlite },
      { sandboxBindingRef, originPhysicalEpoch: physicalEpoch }
    )
  );
  const original = f.object(sandboxId);
  expect(original?.contactLevel).toBe(2);
  expect(original?.want).toBe('run');
  const definitionVersion = CORE_IDLE_CLEANUP_EXECUTION_DEFINITION;
  const fingerprint = commandInputHash({
    definition: definitionVersion,
    requestId,
    operation,
    identity,
    attemptId,
    originPhysicalEpoch: physicalEpoch,
    sandboxBindingRef,
  });
  const span: ExecutionJournalIntent['span'] = {
    traceId: '1'.repeat(32),
    spanId: '2'.repeat(16),
    flags: 0,
    name: 'nanohost.idle-cleanup',
    kind: 'INTERNAL',
    startTimeUnixNano: BigInt(Date.now()) * 1000000n,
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
  const intent: ExecutionJournalIntent = {
    execution: {
      ref: { owner: { kind: 'server' }, executionId: `idle-cleanup:${requestId}` },
      definitionVersion,
      workId: requestId!,
      fingerprint,
      exclusionRefs: [sandboxBindingRef, physicalEpoch],
      span,
    },
    stepId: `effect:${requestId}`,
    parentStepId: null,
    parent: null,
    inspectedStep: null,
    control: {
      definitionVersion,
      kind: 'release',
      target: { backendKind: identity.backendKind, targetId, allocationRef: sandboxBindingRef },
      workId: requestId!,
      operationId: requestId!,
      attemptId,
      invocationId: randomUUID(),
      actor: triggerActor,
      inputRefs: [
        packageSnapshotId,
        launchId,
        sandboxBindingRef,
        physicalEpoch,
        commandInputHash(input),
      ],
      outputRefs: [],
      fingerprint,
      permittingDecisionRef: null,
      authorityRefs: [packageSnapshotId, sandboxBindingRef, physicalEpoch],
      retryDeclarationRef: null,
      retryPermitted: false,
      deadlineUnixNano: BigInt(Date.now() + 15000) * 1000000n,
      physicalFenceRefs: [physicalEpoch],
    },
    carriage: { operation, requestId: requestId!, sequence: null, bindingRef: sandboxBindingRef },
    span: { ...span, parentSpanId: span.spanId, spanId: '3'.repeat(16), name: operation },
  };
  const command: ControlCoreJournalInput = {
    kind: 'idle-intent',
    intentJson: encodeExecutionJournalValue(intent),
    processWitness: executionJournalProcessWitness(),
    backendId: 'nanohost',
    attemptId,
    identity,
    package: { ...lineage, launchId, triggerActor, snapshotId: packageSnapshotId },
    originPhysicalEpoch: physicalEpoch,
    sandboxBindingRef,
    sandboxId,
  };
  const currentDrain = async () => {
    const row = await readAdmittedSandboxDrainState(core, sandboxId, sandboxBindingRef);
    if (!row) throw new Error('Missing admitted Sandbox drain row.');
    return row;
  };
  // Capture the rollback authority at the original drain, before either writer runs.
  const before = await currentDrain();
  expect(before.drain).toBe('draining');
  async function restoreAdmission() {
    await restoreNanoHostSandboxAdmissionIfSafe(
      core,
      { sandboxRuntimeId: sandboxId },
      {
        write: f.storage.owner.writeIdleHarnessDrain,
        authority: {
          target: {
            targetId,
            identityId: targetId,
            deploymentId,
            connectionGeneration: 1,
            physicalEpoch,
          },
          rollback: { sandboxBindingRef, claimedAt: before.claimedAt },
        },
      }
    );
  }
  async function rebind() {
    const successor = allocateEntityId('sbxi');
    await seedSandbox(nativePath, {
      kind: 'rebind',
      predecessor: sandboxId,
      allocation: {
        ...allocation,
        sandboxRuntimeId: successor,
        sandboxIntegrationBindingRef: `integration-${successor}`,
        createRequestId: 'b'.repeat(64),
      },
    });
    // The writer is frozen at the withdraw decision here, so the readiness probe cannot
    // answer; the direct evidence read proves the rebind is committed before release.
    expect(await readAdmittedSandboxRuntimeIdByBindingWhilePaused(core, sandboxBindingRef)).toBe(
      successor
    );
  }
  const decision = () =>
    core.sqlite
      .prepare('SELECT id FROM control_executions WHERE id = ?')
      .get(intent.execution.ref.executionId);
  const readReceipt = () =>
    readCoreIdleDeleteReceipt(
      core,
      readExecutionJournalInvocation(core, {
        execution: intent.execution.ref,
        stepId: intent.stepId,
      })
    );
  return {
    ...f,
    command,
    rebind,
    restoreAdmission,
    currentDrain,
    decision,
    sandboxId,
    original,
    requestId: requestId!,
    readReceipt,
  };
}

async function resultPort() {
  const owner = await transport();
  const peer = await owner.connectPeer();
  expect(await peer.admit()).toMatchObject({ ok: true, connectionGeneration: 1 });
  await peer.ready(1);
  const connectionId = owner.authority.connectionId?.(peer.physical);
  if (!connectionId) throw new Error('The admitted peer has no connection ID.');
  const f = await idleResident({
    ...owner,
    exchange: owner.exchangeFor(peer.physical, { ...owner.readiness, connectionId }),
    connection: peer.physical,
  });
  const receipt = {
    observer: {
      targetId,
      identityId: targetId,
      deploymentId: f.deploymentId,
      connectionGeneration: 1,
      physicalEpoch,
    },
    result: { requestId: f.requestId, failureCode: 'effect_failed' as const },
  };
  const input = { kind: 'idle-delete-result' as const, receiptStoreId, receipt, resultOnly: false };
  const receive = f.storage.owner.receiveEffectResult!;
  const send = () =>
    receive(peer.physical, owner.authority, input, () =>
      expect(owner.authority.mayCarryWork(peer.physical)).toBe(true)
    );
  return { ...f, input, send };
}

it('X2 D1-W3 an admitted private result joins its original Workspace and persists only the observed receipt', async () => {
  const f = await resultPort();
  await publishCoreJournal(f.core, f.command);
  expect(f.readReceipt()).toBeNull();
  expect(await f.send()).toBe(true);
  expect(f.readReceipt()).toEqual(f.input.receipt);
});

it('X1 D1-W1 the private result port freezes the original scope, observer and receipt across the scope reply', async () => {
  const f = await resultPort();
  await publishCoreJournal(f.core, f.command);
  const prior = structuredClone(f.input.receipt);
  const post = vi.spyOn(MessagePort.prototype, 'postMessage');
  try {
    const pending = observe(f.send());
    f.input.receipt.result.requestId = 'd'.repeat(64);
    f.input.receipt.observer.connectionGeneration = 2;
    f.input.resultOnly = true;
    const result = await within(pending);
    const kinds = post.mock.calls
      .map(([message]) => (message?.command ?? message)?.input?.kind)
      .filter((kind) => kind === 'idle-delete-scope' || kind === 'idle-delete-result');
    expect.soft(kinds).toEqual(['idle-delete-scope', 'idle-delete-result']);
    expect.soft(result).toMatchObject({ ok: true, value: true });
    expect(f.readReceipt()).toEqual(prior);
  } finally {
    post.mockRestore();
  }
});

it('X2 D1-W3 private scope and result cannot overtake their ordinary-port idle intent', async () => {
  const f = await resultPort();
  const pause = arm((seams) =>
    seams.pauseWorkerAt('before-dequeue', {
      databaseKey: `core:${f.core.sqlite.name}`,
      operation: 'core-journal',
    })
  );
  const intent = observe(publishCoreJournal(f.core, f.command));
  let pending: ReturnType<typeof observe<boolean>> | undefined;
  try {
    await within(pause.reached);
    pending = observe(f.send());
    expect(await Promise.race([pending, delay(100, 'waiting')])).toBe('waiting');
    expect(f.decision()).toBeUndefined();
  } finally {
    pause.release();
    pause.disarm();
  }
  expect(await within(intent)).toMatchObject({ ok: true });
  expect(await within(pending!)).toMatchObject({ ok: true, value: true });
  expect(f.readReceipt()).toEqual(f.input.receipt);
});

it('X8 W11 rebind before the idle-intent decision refuses withdrawal and leaves A running through Sync', async () => {
  const f = await idleResident();
  // This control fixes the order before dispatch. The next witness races a posted command.
  await f.rebind();
  await expect(publishCoreJournal(f.core, f.command)).rejects.toThrow(
    /idle cleanup resident is stale/i
  );
  expect(f.decision()).toBeUndefined();
  expect(f.object(f.sandboxId)).toEqual(f.original);
  await f.exchange.exchange(f.connection, inventory(3));
  expect(f.object(f.sandboxId)?.want).toBe('run');
  expect(f.object(f.sandboxId)?.settlementMeta?.idleDeleteReceiptRequired).not.toBe(true);
});

it('X8 W11 rebind at the worker withdraw decision cannot add a receipt obligation to A', async () => {
  const f = await idleResident();
  const pause = arm((seams) =>
    seams.pauseWorkerAt('before-withdraw-decision', {
      operation: 'core-journal',
      databaseKey: `core:${f.core.sqlite.name}`,
    })
  );
  const pending = observe(publishCoreJournal(f.core, f.command));
  try {
    await within(pause.reached);
    expect(f.decision()).toBeUndefined();
    expect(f.object(f.sandboxId)).toEqual(f.original);
    await f.rebind();
  } finally {
    pause.release();
    pause.disarm();
  }
  expect(await within(pending)).toMatchObject({ ok: false });
  expect(f.decision()).toBeUndefined();
  expect(f.object(f.sandboxId)).toEqual(f.original);
  await f.exchange.exchange(f.connection, inventory(3));
  expect(f.object(f.sandboxId)?.want).toBe('run');
  expect(f.object(f.sandboxId)?.settlementMeta?.idleDeleteReceiptRequired).not.toBe(true);
});

it('X8 W11 withdrawal committed before rebind retains the original idle delete receipt obligation', async () => {
  const f = await idleResident();
  await publishCoreJournal(f.core, f.command);
  expect(f.decision()).toBeDefined();
  const expected = { want: 'absent', settlementMeta: { idleDeleteReceiptRequired: true } };
  expect(f.object(f.sandboxId)).toMatchObject(expected);
  await f.rebind();
  await f.exchange.exchange(f.connection, inventory(3));
  expect(f.object(f.sandboxId)).toMatchObject(expected);
});

it('X8 W11 real Native drain restoration before public idle intent refuses withdrawal without a pause', async () => {
  const f = await idleResident();
  await f.restoreAdmission();
  expect((await f.currentDrain()).drain).toBe('accepting');
  await expect(publishCoreJournal(f.core, f.command)).rejects.toThrow(
    /idle cleanup resident is stale/i
  );
  expect(f.decision()).toBeUndefined();
  expect(f.object(f.sandboxId)).toEqual(f.original);
  await f.exchange.exchange(f.connection, inventory(3));
  expect(f.object(f.sandboxId)?.want).toBe('run');
  expect(f.object(f.sandboxId)?.settlementMeta?.idleDeleteReceiptRequired).not.toBe(true);
});

it('X8 W11 a Native restore cannot reopen admission after the public idle decision commits', async () => {
  const f = await idleResident();
  await publishCoreJournal(f.core, f.command);
  const decision = f.decision();
  expect(decision).toBeDefined();
  const withdrawn = f.object(f.sandboxId);
  expect(withdrawn).toMatchObject({
    want: 'absent',
    settlementMeta: { idleDeleteReceiptRequired: true },
  });
  expect((await f.currentDrain()).drain).toBe('draining');
  // The same rollback authority succeeds in the opposite order above.
  const [restore] = await Promise.allSettled([f.restoreAdmission()]);
  expect.soft(restore).toMatchObject({
    status: 'rejected',
    reason: expect.any(ControlStoreWorkerError),
  });
  if (restore.status === 'rejected') {
    expect(restore.reason).toMatchObject({ code: 'precondition', commit: 'not-committed' });
  }
  expect(f.decision()).toEqual(decision);
  expect(f.object(f.sandboxId)).toEqual(withdrawn);
  expect((await f.currentDrain()).drain).toBe('draining');
});
