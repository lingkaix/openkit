import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { allocateEntityId } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import type { HostSandboxObjectSpec } from '@openkit/worker-protocol';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from '../storage/control-store-worker-client.js';
import { ControlCoreJournalInputSchema } from '../storage/core-journal-codecs.js';
import { isCoreWriteWireCommandEnvelope } from '../storage/core-write-ports.js';
import { executeProductReadback } from '../storage/core-write-readback-worker.js';
import { readCoreWriteWorkerCounters } from '../storage/core-write-test-points.js';
import { getCoreWriteTestSeams } from '../storage/core-write-test-seams.js';
import {
  inventory,
  physicalEpoch,
  receiptStoreId,
  targetId,
} from '../storage/core-write-witness-host.fixture.js';
import { arm, journal, observe, within } from '../storage/core-write-witness-journal.fixture.js';
import { transport } from '../storage/core-write-witness-transport.fixture.js';
import { openWorkspaceReadDb } from '../storage/db.js';
import { transitionAdmittedNanoHostRuntimeTarget } from '../storage/nanohost-transport-owner.js';
import {
  clearLastSyncDigest,
  coreOpening,
  deleteCoreWriteReceipt,
  dropNativeImageSettlementFault,
  dropRejectCursorTrigger,
  dropStopAbsentTrigger,
  installNativeImageSettlementFault,
  installRejectCursorTrigger,
  installStopAbsentTrigger,
  observeCorePreparedStatements,
  readHandoffOutboxRow,
  readImageAcquisitionPhases,
  readLastSyncCoordinates,
  readLastSyncDigest,
  readLastSyncSeq,
  readObjectEverContacted,
  readSandboxAllocationStep,
  setRetainedOriginEpoch,
} from '../storage/test-support/u4-acceptance-b2.fixture.js';
import {
  openAdmittedTestNanoHost,
  testNanoHostRecoveryJoins,
} from '../test-support/admitted-nanohost.js';
import { recordTestAgentEnvironmentPackage } from '../test-support/agent-environment.js';
import {
  acquire,
  build,
  imageDigest,
  objectId,
  openImageSession as open,
  openRejectedSyncSession,
  success,
} from '../test-support/core-write-witness-image.fixture.js';
import { createDemoStore, DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { testNanoHostReadiness } from '../test-support/nanohost-readiness.js';
import { closeTestCoreDb, createTestCoreDb, createTestStore } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { publishCoreJournal } from './core-journal-owner.js';
import {
  bindSchedulerExecutionAttemptSession,
  createSchedulerExecutionAttempt,
  finalizeSchedulerExecutionAttemptInput,
} from './execution-attempt-records.js';
import { NanoHostObjectExchangeError } from './nanohost-object-exchange.js';
import { NanoHostEffectNotEnqueuedError } from './nanohost-session-dispatch.js';
import { createConfiguredWorkerLifecycleRuntime } from './turn-executor-factory.js';
import type { WorkerGovernanceBackend } from './worker-governance-backend.js';

const sandbox = 'sbxi_01950000-0000-7000-8000-000000000303';
const prior = 'hepoch_01950000-0000-7000-8000-000000000091';
const exportSpec = {
  operation: 'export',
  incarnationId: sandbox,
  sandboxId: sandbox,
  slot: 'workspace',
  relativePath: 'out.txt',
  presence: 'required',
  purpose: 'terminal',
  terminalBarrierProved: true,
  maxByteLength: 1024,
} as const;
function makeSandboxSpec(incarnationId: string, deleteRequestId: string): HostSandboxObjectSpec {
  return {
    incarnationId,
    sandboxId: incarnationId,
    attemptId: 'att_ds_1',
    leaseId: 'att_ds_1',
    packageSnapshotId: 'pkg_ds',
    backendSessionId: incarnationId,
    originPhysicalEpoch: physicalEpoch,
    createRequestId: '1'.repeat(64),
    deleteRequestId,
    imageDigest: imageDigest,
    sandboxBindingRef: `bind-${incarnationId}`,
    sandboxIntegrationBindingRef: `int-${incarnationId}`,
    policyIntent: { additionalNetworkEndpoints: [], additionalFilesystemGrants: [] },
    storage: {
      attachmentGeneration: 1,
      layoutDigest: imageDigest,
      scopeDigest: imageDigest,
      storageRef: `wst_${incarnationId}`,
      targets: [{ target: '/openkit/threads', volumeRef: `vol_${incarnationId}` }],
    },
  };
}

type Fx = Awaited<ReturnType<typeof open>>;

async function allocationRequest() {
  const f = await open();
  const { core } = f;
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
  const spec = {
    ...makeSandboxSpec(sandboxId, '2'.repeat(64)),
    attemptId,
    leaseId: attemptId,
    sandboxBindingRef,
    packageSnapshotId,
  };

  const step = () => readSandboxAllocationStep(core, `sandbox-allocation:${spec.createRequestId}`);
  return { f, spec, sandboxId, step };
}
async function allocation() {
  const { f, spec, sandboxId, step } = await allocationRequest();
  await f.exchange.admitSandboxObject({ spec });
  expect(step()).toEqual({ phase: 'open', state: 'intent' });
  expect(f.object(sandboxId)).toMatchObject({ want: 'run', contactLevel: 0 });
  return { f, spec, sandboxId, step };
}

it('D01 B01 S8 a Core decision abort cannot publish a Native build success', async () => {
  const f = await open();
  await build(f);
  const first = await f.sync(1, 0);
  expect(await f.receipt()).toBeNull();
  const send = () => f.sync(2, first.revision, success({ digest: imageDigest }));
  installRejectCursorTrigger(f.core);
  try {
    await expect(send()).rejects.toThrow();
  } finally {
    dropRejectCursorTrigger(f.core);
  }
  expect(f.object(objectId)).toMatchObject({ want: 'run', lastStatus: null });
  expect(readLastSyncSeq(f.core)).toBe(1);
  expect.soft(await f.receipt()).toBeNull();
  await send();
  expect(await f.receipt()).toMatchObject({ outcome: { kind: 'success', imageDigest } });
});

it('D02 B07 S8 pending acquisition cannot be displaced by a later unknown', async () => {
  const f = await open();
  const a = await acquire(f);
  const admitted = await a.send();
  const send = () => f.sync(1, admitted.revision, success({ digest: imageDigest }));
  expect(await f.receipt()).toBeNull();
  await installNativeImageSettlementFault(f.core);
  try {
    await expect(send()).rejects.toThrow();
    expect(await f.receipt()).toBeNull();
    expect(f.object(objectId)?.want).not.toBe('forget');
  } finally {
    await dropNativeImageSettlementFault(f.core);
  }
  await observe(
    f.sync(2, admitted.revision, {
      id: objectId,
      kind: 'image',
      phase: 'unknown',
      attempt: 1,
      what: 'pull',
      inspection: 'missing',
    })
  );
  if (!(await f.receipt())) expect(f.object(objectId)?.want).not.toBe('forget');
});

it('D03 B06 S4 advancing a live Sandbox cannot invent an idle-delete obligation', async () => {
  const { f, spec, sandboxId: sandbox } = await allocationRequest();
  await f.exchange.admitSandboxObject({ spec });
  await f.sync(1, 0);
  const before = f.object(sandbox);
  const result = await observe(
    f.exchange.withdrawSandboxObject({
      incarnationId: sandbox,
      spec,
      deleteRequestId: spec.deleteRequestId,
      stopMode: 'idle',
      idleDeleteReceiptRequired: true,
    })
  );
  expect.soft(result).toMatchObject({ ok: false });
  expect(f.object(sandbox)).toEqual(before);
});

it('D04 B20 S2 an upsert withdrawal must settle an unexposed allocation like advance-want', async () => {
  const { f, spec, sandboxId, step } = await allocation();
  await f.exchange.upsertDesiredObject(targetId, {
    kind: 'sandbox',
    id: sandboxId,
    want: 'absent',
    spec,
  });
  expect.soft(f.object(sandboxId)).toMatchObject({ want: 'forget', contactLevel: 0 });
  expect(step()).toEqual({ phase: 'closed', state: 'cancelled' });
});

it('D05 B04 W1 Turn allocation retains its journal obligation across an admission delay', async () => {
  const { f, spec, sandboxId, step } = await allocationRequest();
  const pause = arm((s) => s.pauseWorkerAt('before-dequeue', journal(f).target(sandboxId)));
  const pending = observe(f.exchange.admitSandboxObject({ spec }));
  try {
    await within(pause.reached);
    expect(f.object(sandboxId)).toBeNull();
  } finally {
    pause.release();
    pause.disarm();
  }
  expect(await within(pending)).toMatchObject({ ok: true });
  expect(f.object(sandboxId)).toMatchObject({ want: 'run', contactLevel: 0 });
  expect(step()).toEqual({ phase: 'open', state: 'intent' });
});

it('D06 B21 W5 delayed Sandbox withdrawal cannot adopt a successor Ready', async () => {
  const { f, spec, sandboxId: sandbox } = await allocationRequest();
  await f.exchange.admitSandboxObject({ spec });
  await f.sync(1, 0);
  const owner = f.storage;
  const v2 = owner.v2;
  if (!v2) throw new Error('Missing admitted storage reader');
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let held = false;
  const wrapped = {
    ...v2,
    readCoreSnapshot: async (
      ...args: Parameters<typeof v2.readCoreSnapshot>
    ): ReturnType<typeof v2.readCoreSnapshot> => {
      const result = await v2.readCoreSnapshot(...args);
      const [name, key] = args;
      if (
        !held &&
        name === 'nanohost.desired-object' &&
        typeof key === 'object' &&
        key !== null &&
        'objectKey' in key &&
        key.objectKey === sandbox
      ) {
        held = true;
        Object.defineProperty(owner, 'v2', { value: v2, configurable: true });
        entered.resolve();
        await resume.promise;
      }
      return result;
    },
  };
  Object.defineProperty(owner, 'v2', { value: wrapped, configurable: true });
  const admission = observe(f.exchange.withdrawSandboxObject({ incarnationId: sandbox, spec }));
  try {
    await within(entered.promise);
    await f.peer.close();
    const next = await f.connectPeer();
    expect(await next.admit()).toMatchObject({ ok: true, connectionGeneration: 2 });
    await f.dispatch.readiness!(
      next.physical,
      Buffer.from(JSON.stringify(testNanoHostReadiness(physicalEpoch, 2, receiptStoreId))),
      {
        coreDb: f.core,
        nativeStorage: f.storage,
        deploymentId: f.deploymentId,
        identityId: targetId,
        targetId,
      }
    );
    expect(f.authority.mayCarryWork(f.peer.physical)).toBe(false);
    expect(f.target()).toMatchObject({ ready: true, connectionGeneration: 2 });
  } finally {
    Object.defineProperty(owner, 'v2', { value: v2, configurable: true });
    resume.resolve();
  }
  expect.soft(await within(admission)).toMatchObject({ ok: false });
  expect(f.object(sandbox)?.want).toBe('run');
});

it('D07 B08 S5 image admission cannot adopt a caller Epoch', async () => {
  const f = await open();
  const admitted = await observe(
    f.exchange.upsertDesiredObject(
      targetId,
      {
        id: objectId,
        kind: 'image',
        want: 'run',
        spec: { operation: 'acquire', imageReference: imageDigest },
      },
      null,
      undefined,
      prior
    )
  );
  if (admitted.ok) expect(f.object(objectId)?.originEpochId).toBe(physicalEpoch);
  else expect(f.object(objectId)).toBeNull();
});

it('D08 B04 W1 transfer admission never switches object ID across delivery', async () => {
  const f = await open();
  const other = '3'.repeat(64);
  const request = {
    operation: 'file.export' as const,
    objectId,
    spec: exportSpec,
    beforeDelivery: async () => {
      await Promise.resolve();
    },
  };
  const admission = f.exchange.admitTransferObject(request);
  request.objectId = other;
  expect.soft((await admission).objectId).toBe(objectId);
  expect.soft(f.object(other)).toBeNull();
  expect(f.object(objectId)?.want).toBe('run');
});

const inspection = {
  operation: 'storage.inspect' as const,
  objectId,
  spec: { operation: 'inspect' as const, storageRef: 'wst_u4', attachmentGeneration: 1 },
};

it('D09 B22 D1-W4 a storage admission aborted before delivery cannot commit', async () => {
  const f = await open();
  const caller = new AbortController();
  const result = await observe(
    f.exchange.admitStorageObject({
      ...inspection,
      signal: caller.signal,
      beforeDelivery: () => {
        caller.abort();
        return undefined;
      },
    })
  );
  expect(caller.signal.aborted).toBe(true);
  expect.soft(result).toMatchObject({ ok: false });
  expect(f.object(objectId)).toBeNull();
});

it('D10 B02 S7 a semantically invalid inspect success must not roll back a healthy sibling', async () => {
  const f = await open();
  const sibling = '3'.repeat(64);
  await f.exchange.upsertDesiredObject(targetId, {
    id: objectId,
    kind: 'storage',
    want: 'run',
    spec: inspection.spec,
  });
  await f.exchange.upsertDesiredObject(targetId, {
    id: sibling,
    kind: 'image',
    want: 'run',
    spec: { operation: 'acquire', imageReference: imageDigest },
  });
  const emitted = await f.sync(1, 0);
  const result = await observe(
    f.sync(
      2,
      emitted.revision,
      { ...success({ digest: imageDigest }), id: sibling },
      { ...success({}), kind: 'storage' }
    )
  );
  expect.soft(result.ok, result.ok ? '' : String(result.error)).toBe(true);
  expect.soft(f.object(sibling)?.want).toBe('forget');
  expect(f.object(objectId)).toMatchObject({ want: 'absent', lastStatus: { phase: 'failed' } });
});

it('D11 B12 S7 a later export report cannot reverse a contradictory final while cleanup is pending', async () => {
  const f = await open();
  const exportId = 'e'.repeat(64);
  const request = { objectId: exportId, operation: 'file.export' as const, spec: exportSpec };
  await f.exchange.admitTransferObject(request);
  const data = 'hello';
  const sha256 = `sha256:${createHash('sha256').update(data).digest('hex')}`;
  await f.exchange.receiveTransferExportBytes(
    f.peer.physical,
    new Request('http://nano/export', {
      method: 'POST',
      body: data,
      headers: {
        'content-type': 'application/octet-stream',
        'x-openkit-request-id': exportId,
        'x-openkit-object-id': exportId,
        'x-openkit-byte-length': '5',
        'content-length': '5',
        'x-openkit-relative-path': 'out.txt',
        'x-openkit-slot': 'workspace',
        'x-openkit-sha256': sha256,
      },
    })
  );
  expect(f.object(exportId)?.settlementMeta).toMatchObject({ stagedExport: { sha256 } });
  const sent = await f.sync(1, 0);
  await f.sync(2, sent.revision, {
    id: exportId,
    kind: 'transfer',
    phase: 'succeeded',
    attempt: 1,
    result: { state: 'exported', byteLength: 5, sha256: imageDigest },
  });
  expect(f.object(exportId)?.want).toBe('absent');
  expect(f.object(exportId)?.lastStatus?.phase).toBe('failed');
  await observe(
    f.sync(3, sent.revision, {
      id: exportId,
      kind: 'transfer',
      phase: 'succeeded',
      attempt: 1,
      result: { state: 'exported', byteLength: 5, sha256 },
    })
  );
  const delivered: unknown[] = [];
  const replay = await observe(
    f.exchange.runTransferObject({
      ...request,
      deliveryDeadlineUnixMs: Date.now() + 1500,
      consumeResult: async (v) => {
        delivered.push(v);
      },
    })
  );
  expect.soft(replay.ok).toBe(false);
  expect(delivered).toEqual([]);
});

it('D12 B10 W8 existing Run does not prove a rolled-back upsert withdrawal', async () => {
  const f = await open();
  const rev = await f.exchange.upsertDesiredObject(targetId, {
    id: objectId,
    kind: 'image',
    want: 'run',
    spec: { operation: 'acquire', imageReference: imageDigest },
  });
  await f.sync(1, 0);
  expect(f.object(objectId)).toMatchObject({ want: 'run', desiredRevision: rev });
  const port = vi.spyOn(Worker.prototype, 'postMessage');
  onTestFinished(() => {
    port.mockRestore();
  });
  installStopAbsentTrigger(f.core);
  try {
    await expect(
      f.exchange.upsertDesiredObject(targetId, {
        id: objectId,
        kind: 'image',
        want: 'absent',
        spec: { operation: 'acquire', imageReference: imageDigest },
      })
    ).rejects.toThrow();
  } finally {
    dropStopAbsentTrigger(f.core);
  }
  expect(f.object(objectId)?.want).toBe('run');
  const posts = port.mock.calls
    .map(([message]) => message)
    .filter(isCoreWriteWireCommandEnvelope)
    .filter((m) => m.operation === 'core-journal');
  expect(posts).toHaveLength(1);
  const result = await getCoreWriteTestSeams().readbackByOriginalKey({
    databaseKey: journal(f).database,
    originalKey: posts[0]!.originalKey,
    inputDigest: posts[0]!.inputDigest,
  });
  expect(result.kind).not.toBe('committed');
});

it('D13 B05 S7 invalid Sandbox failure evidence cannot abort an authenticated inventory', async () => {
  const { f, sandboxId: sandbox, step } = await allocation();
  const sent = await f.sync(1, 0);
  await expect(
    f.sync(2, sent.revision, {
      id: sandbox,
      kind: 'sandbox',
      phase: 'failed',
      cause: 'create_failed',
      residue: 'none',
      attempt: 1,
      detail: { failureCode: 'effect_failed', outcomeDigest: imageDigest, storageEvidence: {} },
    })
  ).resolves.toHaveProperty('objects');
  // 20:59Z ruling item 6 (bc5d759c4): a contradictory final leaves the object absent.
  expect(f.object(sandbox)).toMatchObject({
    want: 'absent',
    lastStatus: { phase: 'failed', cause: 'contradictory_final' },
  });
  expect(step()).toEqual({ phase: 'closed', state: 'failed' });
});

it('D14 B14 W7 capacity inspection must await an in-flight Ready before reading idle slots', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'u4-continuity-'));
  await createDemoStore({ dataRoot, knowledge: [] });
  const core = createTestCoreDb(dataRoot);
  const workspace = openWorkspaceReadDb(dataRoot, DEMO_WORKSPACE_ID);
  onTestFinished(async () => {
    closeTestCoreDb(workspace);
    await shutdownControlStoreWorkerClient();
    closeTestCoreDb(core);
    rmSync(dataRoot, { recursive: true, force: true });
  });
  const storage = await openAdmittedTestNanoHost(core);
  const environmentPackage = await recordTestAgentEnvironmentPackage(workspace, {
    coreDb: core,
    suffix: 'u4',
    triggerActor: { kind: 'user', id: ensureLocalUser(core) },
    workspaceInputIds: [],
    threadId: DEMO_THREAD_ID,
  });
  const runtime = createConfiguredWorkerLifecycleRuntime({
    coreDb: core,
    env: {},
    nanoHostRecovery: testNanoHostRecoveryJoins(storage),
  });
  const { backend } = runtime.turnExecutor as unknown as { backend: WorkerGovernanceBackend };
  const { readDataRootLayoutMarker } = await import('../storage/fs-layout.js');
  const scope = {
    targetId,
    identityId: targetId,
    deploymentId: readDataRootLayoutMarker(dataRoot).deploymentId,
  };
  const allocate = () =>
    transitionAdmittedNanoHostRuntimeTarget(storage.value, {
      kind: 'allocate',
      ...scope,
      observedAt: new Date().toISOString(),
    });
  const ready = (generation: number) =>
    transitionAdmittedNanoHostRuntimeTarget(storage.value, {
      kind: 'ready',
      ...scope,
      observedAt: new Date().toISOString(),
      physicalEpoch,
      receiptStoreId,
      connectionGeneration: generation,
      slotCount: 2,
      freshEmpty: true,
      predecessorFenced: true,
      ready: true,
      hostSequence: generation,
      liveSandboxes: [],
      liveMounts: [],
    });
  expect(await allocate()).toMatchObject({ state: 'ready' });
  expect(await ready(1)).toMatchObject({ state: 'ready' });
  const inspect = async () => backend.inspectMaterializationCapacity!(environmentPackage);
  const control = await inspect();
  expect(await allocate()).toMatchObject({ state: 'ready' });
  const hold = getCoreWriteTestSeams().pauseWorkerAt('after-commit-before-reply', {
    operation: 'nanohost-owner',
  });
  const publication = ready(2);
  let waiting: ReturnType<typeof observe<typeof control>>;
  try {
    await within(hold.reached);
    expect(storage.value.publicationBarrier!.hasActivePublication()).toBe(true);
    waiting = observe(inspect());
    expect.soft(await Promise.race([waiting, delay(75, 'waiting')])).toBe('waiting');
  } finally {
    hold.release();
    hold.disarm();
    expect(await publication).toMatchObject({ state: 'ready' });
  }
  expect(await within(waiting)).toMatchObject({ ok: true, value: control });
  expect(await inspect()).toEqual(control);
});

it('D15 B15 FORMAT-02 a retained Sandbox origin in conflict with its digested spec cannot be emitted', async () => {
  const { f, spec, sandboxId: sandbox } = await allocationRequest();
  await f.exchange.admitSandboxObject({ spec });
  expect(f.object(sandbox)).toMatchObject({ originEpochId: physicalEpoch, contactLevel: 0 });
  expect(setRetainedOriginEpoch(f.core, prior, sandbox).changes).toBe(1);
  const result = await observe(f.sync(1, 0));
  expect.soft(result.ok).toBe(false);
  expect(readObjectEverContacted(f.core, sandbox)).toBe(0);
});

it('D16 B22 D1-W4 a cancelled image command does not submit its first Run at worker dequeue', async () => {
  const f = await open();
  const caller = new AbortController();
  const pause = arm((s) => s.pauseWorkerAt('before-dequeue', journal(f).target(objectId)));
  const pending = observe(
    f.exchange.runImageObject({
      operation: 'image.acquire',
      objectId,
      spec: { operation: 'acquire', imageReference: imageDigest },
      signal: caller.signal,
    })
  );
  try {
    await within(pause.reached);
    caller.abort();
  } finally {
    pause.release();
    pause.disarm();
  }
  const result = await within(pending);
  expect(caller.signal.aborted).toBe(true);
  expect(result.ok).toBe(false);
  expect(f.object(objectId)).toBeNull();
});

it('D17 B20 S3 S5 a mark-zero sibling cannot cancel the allocation of an exposed Sandbox', async () => {
  const { f, spec, sandboxId, step } = await allocation();
  await f.sync(1, 0);
  expect(f.object(sandboxId)?.contactLevel).toBe(1);
  const secondId = allocateEntityId('sbxi');
  const second = {
    ...makeSandboxSpec(secondId, '9'.repeat(64)),
    createRequestId: spec.createRequestId,
  };
  const result = await observe(f.exchange.admitSandboxObject({ spec: second }));
  if (result.ok) {
    expect(f.object(secondId)?.contactLevel).toBe(0);
    await observe(f.exchange.withdrawSandboxObject({ incarnationId: secondId, spec: second }));
  }
  expect(f.object(sandboxId)?.want).toBe('run');
  expect(step()).toEqual({ phase: 'open', state: 'intent' });
});

it('D18 B20 S2 S10 dedicated withdrawal cannot close a possibly delivered allocation without proof', async () => {
  const { f, spec, sandboxId, step } = await allocation();
  await f.sync(1, 0);
  expect(f.object(sandboxId)?.contactLevel).toBe(1);
  await publishCoreJournal(f.core, {
    kind: 'host-desired-objects',
    mutation: {
      kind: 'withdraw-core-sandbox-allocation',
      targetId,
      createRequestId: spec.createRequestId,
    },
  });
  expect(f.object(sandboxId)?.want).toBe('absent');
  expect(step()).toEqual({ phase: 'open', state: 'intent' });
});

it('D19 B20 S3 a dedicated withdrawal cannot publish Forget at the former Run revision', async () => {
  const { f, spec, sandboxId, step } = await allocation();
  const old = f.object(sandboxId)!.desiredRevision;
  await publishCoreJournal(f.core, {
    kind: 'host-desired-objects',
    mutation: {
      kind: 'withdraw-core-sandbox-allocation',
      targetId,
      createRequestId: spec.createRequestId,
    },
  });
  expect(step()).toEqual({ phase: 'closed', state: 'cancelled' });
  expect(f.object(sandboxId)?.want).toBe('forget');
  const first = await f.sync(1, 0);
  expect(first.objects).toContainEqual(expect.objectContaining({ id: sandboxId, want: 'forget' }));
  expect(first.revision).toBeGreaterThan(old);
});

it('D20 B02 A9 invalid success cannot finish the image waiter before a corrected report', async () => {
  const f = await openRejectedSyncSession();
  const a = await acquire(f);
  await a.send();
  const sibling = '2'.repeat(64);
  await f.exchange.upsertDesiredObject(targetId, {
    id: sibling,
    kind: 'image',
    want: 'run',
    spec: { operation: 'acquire', imageReference: imageDigest },
  });
  expect(a.steps()).toMatchObject([{ state: 'intent' }]);
  const caller = new AbortController();
  const waiter = observe(
    f.exchange.waitForImageObject({
      targetId,
      objectId,
      requireDurableSettlement: true,
      signal: caller.signal,
    })
  );
  try {
    const sent = await f.sync(1, 0);
    // The waiter does not finish before any report.
    expect(await Promise.race([waiter, delay(100, 'waiting')])).toBe('waiting');
    // A malformed image success is a per-object contradictory final. The Sync commits.
    const accepted = await f.sync(2, sent.revision, success({}), {
      ...success({ digest: imageDigest }),
      id: sibling,
    });
    expect(accepted).toHaveProperty('objects');
    expect(f.object(objectId)).toMatchObject({
      want: 'absent',
      lastStatus: { phase: 'failed' },
    });
    expect(f.object(sibling)?.want).toBe('forget');
    // A failed acquisition terminal step is failed with its root closing; only a success closes it.
    expect(readImageAcquisitionPhases(f.core)).toEqual([{ phase: 'closing', state: 'failed' }]);
    // The durable contradictory final settles the waiter with the exact failed outcome, not a
    // success, another error or a hung waiter.
    const outcome = await within(waiter);
    expect(outcome).toMatchObject({
      ok: false,
      error: { name: 'NanoHostObjectExchangeError', status: 500, code: 'effect_failed' },
    });
    const before = f.renewals();
    await f.sync(3, accepted.revision, success({ digest: imageDigest }));
    expect(f.renewals()).toBe(before + 1);
    expect(f.object(objectId)).toMatchObject({
      want: 'absent',
      lastStatus: { phase: 'failed' },
    });
    expect(await within(waiter)).toMatchObject({
      ok: false,
      error: {
        status: 500,
        code: 'effect_failed',
        message: expect.stringContaining('contradictory_final'),
      },
    });
  } finally {
    caller.abort();
    await waiter;
  }
});

it('D21 B09 W5 an allocation withdrawal cannot mutate a target other than its declared one', async () => {
  const { f, spec, sandboxId, step } = await allocation();
  await observe(
    publishCoreJournal(f.core, {
      kind: 'host-desired-objects',
      mutation: {
        kind: 'withdraw-core-sandbox-allocation',
        targetId: 'host-other',
        createRequestId: spec.createRequestId,
      },
    })
  );
  expect.soft(f.object(sandboxId)?.want).toBe('run');
  expect(step()).toEqual({ phase: 'open', state: 'intent' });
});

async function waitForRestart() {
  // Cleanup must not ask an isolated worker to close the peer.
  await vi.waitFor(() => expect(getCoreWriteTestSeams().isHostIsolated(0)).toBe(false), {
    timeout: 5000,
  });
}
function opening(core: Fx['core']) {
  return coreOpening(core);
}

it('D22 B07 W8 the posted handoff completion remains recoverable after the writer ends', async () => {
  const f = await open();
  const a = await acquire(f);
  await a.send();
  const databaseKey = opening(f.core).databaseKey;
  const key = { databaseKey, targetId, objectId, handoffKind: 'image-prepared' as const };
  const outbox = () => readHandoffOutboxRow(f.core, targetId, objectId, key.handoffKind);
  const storage = f.storage.v2;
  if (!storage) throw new Error('Missing admitted storage');
  const pump = vi.spyOn(storage.client, 'pumpNativeHandoffOutbox');
  const port = vi.spyOn(Worker.prototype, 'postMessage');
  onTestFinished(() => {
    port.mockRestore();
    pump.mockRestore();
  });
  const sent = await f.sync(1, 0);
  const first = await f.sync(2, sent.revision, success({ digest: imageDigest }));
  expect(f.object(objectId)?.want).toBe('forget');
  expect(pump).toHaveBeenCalledWith(key);
  const completed = outbox();
  expect(completed).toMatchObject({ state: 'completed', completed_at: expect.any(String) });
  const index = port.mock.calls.findIndex(
    ([msg], i) =>
      port.mock.invocationCallOrder[i]! > pump.mock.invocationCallOrder[0]! &&
      isCoreWriteWireCommandEnvelope(msg) &&
      msg.operation === 'core-journal'
  );
  expect(index).toBeGreaterThanOrEqual(0);
  const writer = port.mock.contexts[index];
  expect(writer).toBeInstanceOf(Worker);
  const end = getCoreWriteTestSeams().armKillAfterCommitBeforeReply({
    databaseKey: opening(f.core).databaseKey,
    operation: 'core-journal',
  });
  const pending = observe(f.sync(3, first.revision, success({ digest: imageDigest })));
  try {
    await within(end.killed);
    await within(pending);
    if (!(writer instanceof Worker)) throw new Error('Missing Core writer');
    await vi.waitFor(() => expect(writer.threadId).toBe(-1));
    await waitForRestart();
    expect(await f.receipt()).toMatchObject({ outcome: { kind: 'success', imageDigest } });
    expect(f.object(objectId)?.want).toBe('forget');
    expect(outbox()).toEqual(completed);
    const counts = readCoreWriteWorkerCounters(databaseKey);
    await getControlStoreWorkerClient().pumpNativeHandoffOutbox(key);
    expect(readCoreWriteWorkerCounters(databaseKey)).toMatchObject({
      coreWrites: counts.coreWrites,
      receiptInserts: counts.receiptInserts,
    });
    expect(outbox()).toEqual(completed);
  } finally {
    end.disarm();
    await pending;
  }
}, 20000);

it('D23 B11 W8 a committed Sync receipt survives cursor loss; coordinates alone are insufficient', async () => {
  const f = await transport();
  f.authority.bindPublicationBarrier!(f.storage.v2!.publicationBarrier);
  const peer = await f.connectPeer();
  expect(await peer.admit()).toMatchObject({ ok: true });
  await peer.ready(1);
  const witness = journal(f);
  const databaseKey = witness.database;
  const wire = witness.observePosts();
  const kill = getCoreWriteTestSeams().armKillAfterCommitBeforeReply({
    databaseKey,
    operation: 'core-journal',
  });
  const result = observe(peer.sync(inventory()));
  try {
    const { originalKey } = await within(kill.killed);
    await within(result);
    expect(readLastSyncDigest(f.core)).toBe(
      sha256CanonicalJson(JSON.parse(inventory().toString()))
    );
    expect(readLastSyncCoordinates(f.core)).toMatchObject({
      last_sync_epoch: physicalEpoch,
      last_sync_generation: 1,
      last_sync_seq: 1,
    });
    const [post] = wire.posted(originalKey.key);
    expect(post?.originalKey).toEqual(originalKey);
    await vi.waitFor(() => expect(wire.writer(originalKey.key).threadId).toBe(-1));
    await waitForRestart();
    const read = () =>
      getCoreWriteTestSeams().readbackByOriginalKey({
        databaseKey,
        originalKey,
        inputDigest: post!.inputDigest,
      });
    const committed = { kind: 'committed', originalKey, inputDigest: post!.inputDigest };
    expect(await read()).toMatchObject(committed);
    expect(clearLastSyncDigest(f.core, targetId).changes).toBe(1);
    // SUP-W1-READBACK-1214: the cursor is a projection, not the deciding receipt.
    expect.soft(await read()).toMatchObject(committed);
    expect(deleteCoreWriteReceipt(f.core, originalKey.key, post!.inputDigest).changes).toBe(1);
    expect(await read()).toMatchObject({
      kind: 'still-unknown',
      reason: 'decided-without-receipt',
      originalKey,
    });
  } finally {
    kill.disarm();
    await result;
  }
}, 20000);

it('D24 B10 W8 repeating a committed advance key with different metadata cannot reuse its receipt', async () => {
  const { f, spec, sandboxId: sandbox } = await allocationRequest();
  await f.exchange.admitSandboxObject({ spec });
  await f.sync(1, 0);
  const port = vi.spyOn(Worker.prototype, 'postMessage');
  onTestFinished(() => {
    port.mockRestore();
  });
  await f.exchange.advanceDesiredWant(targetId, sandbox, 'absent', { stopMode: 'live' });
  const [post] = port.mock.calls
    .map(([msg]) => msg)
    .filter(isCoreWriteWireCommandEnvelope)
    .filter((m) => m.operation === 'core-journal');
  expect(post).toBeDefined();
  const before = f.object(sandbox);
  expect(before).toMatchObject({ want: 'absent', settlementMeta: { stopMode: 'live' } });
  expect(post!.expectedTenure).toMatchObject({ targetId, physicalEpoch, connectionGeneration: 1 });
  const input = ControlCoreJournalInputSchema.parse(post!.command.input);
  if (input.kind !== 'host-desired-objects' || input.mutation.kind !== 'advance-want')
    throw new Error('Expected advance-want');
  const original = input.mutation;
  const replay = (stopMode: 'live' | 'idle') =>
    publishCoreJournal(
      f.core,
      {
        kind: 'host-desired-objects',
        mutation: {
          kind: 'advance-want',
          advanceRequestId: original.advanceRequestId,
          targetId,
          objectId: sandbox,
          want: 'absent',
          settlementMetaPatch: { stopMode },
        },
      },
      { expectedTenure: post!.expectedTenure, originalKey: post!.originalKey }
    );
  await replay('live');
  expect(f.object(sandbox)).toEqual(before);
  const change = await observe(replay('idle'));
  expect.soft(change.ok).toBe(false);
  expect(f.object(sandbox)).toEqual(before);
});

it('D25 B10 W8 a caller metadata patch cannot assert that another aborted advance completed', async () => {
  const { f, spec, sandboxId: sandbox } = await allocationRequest();
  await f.exchange.admitSandboxObject({ spec });
  await f.sync(1, 0);
  const port = vi.spyOn(Worker.prototype, 'postMessage');
  onTestFinished(() => {
    port.mockRestore();
  });
  installStopAbsentTrigger(f.core);
  try {
    await expect(
      f.exchange.advanceDesiredWant(targetId, sandbox, 'absent', { stopMode: 'idle' })
    ).rejects.toThrow();
  } finally {
    dropStopAbsentTrigger(f.core);
  }
  const [post] = port.mock.calls
    .map(([msg]) => msg)
    .filter(isCoreWriteWireCommandEnvelope)
    .filter((m) => m.operation === 'core-journal');
  expect(post).toBeDefined();
  expect(f.object(sandbox)?.want).toBe('run');
  await observe(
    f.exchange.advanceDesiredWant(targetId, sandbox, 'absent', {
      stopMode: 'live',
      appliedAdvanceKeys: [post!.originalKey.key],
    })
  );
  const { originalKey, inputDigest, command } = post!;
  expect(
    executeProductReadback(opening(f.core), {
      originalKey,
      inputDigest,
      frozenCommand: command,
      writerRealEndObserved: false,
    }).kind
  ).not.toBe('committed');
});

it('D26 B05 B16 S6 rejected exact Stop cannot become a successful Delete via the waiter', async () => {
  const f = await openRejectedSyncSession();
  const spec = makeSandboxSpec(sandbox, '2'.repeat(64));
  const rev = await f.exchange.upsertDesiredObject(targetId, {
    kind: 'sandbox',
    want: 'absent',
    id: sandbox,
    spec,
  });
  const other = 'sbxi_01950000-0000-7000-8000-000000000304';
  await f.rejectSync(1, rev, {
    id: sandbox,
    kind: 'sandbox',
    phase: 'absent',
    proof: {
      kind: 'exact_stop',
      sandboxId: other,
      incarnationId: other,
      originPhysicalEpoch: physicalEpoch,
      observingPhysicalEpoch: physicalEpoch,
      writerObservation: {},
    },
  });
  expect(f.object(sandbox)?.want).toBe('absent');
  const signal = AbortSignal.timeout(400);
  const deleted = await observe(
    f.exchange.stopSandboxObject({
      incarnationId: sandbox,
      sandboxId: sandbox,
      deleteRequestId: spec.deleteRequestId,
      originPhysicalEpoch: physicalEpoch,
      signal,
    })
  );
  expect(deleted).not.toMatchObject({ ok: true, value: { state: 'deleted' } });
});

it('D27 B06 B16 S4 a late idle Delete cannot bypass the original occurrence requirement', async () => {
  const f = await open();
  const spec = makeSandboxSpec(sandbox, '2'.repeat(64));
  await f.exchange.upsertDesiredObject(targetId, {
    kind: 'sandbox',
    want: 'absent',
    id: sandbox,
    spec,
  });
  const sent = await f.sync(1, 0);
  await f.sync(2, sent.revision, {
    id: sandbox,
    kind: 'sandbox',
    phase: 'absent',
    proof: {
      kind: 'exact_stop',
      sandboxId: sandbox,
      incarnationId: sandbox,
      originPhysicalEpoch: physicalEpoch,
      observingPhysicalEpoch: physicalEpoch,
      writerObservation: {},
    },
  });
  const original = f.object(sandbox);
  expect(original?.want).toBe('forget');
  const exact = {
    incarnationId: sandbox,
    sandboxId: sandbox,
    deleteRequestId: spec.deleteRequestId,
    originPhysicalEpoch: physicalEpoch,
  };
  await expect(f.exchange.stopSandboxObject(exact)).resolves.toMatchObject({
    state: 'deleted',
    proofKind: 'exact',
  });
  await expect(
    f.exchange.stopSandboxObject({
      ...exact,
      idleDeleteReceiptRequired: true,
      signal: AbortSignal.timeout(400),
    })
  ).rejects.toThrow();
  expect(f.object(sandbox)).toEqual(original);
});

it('D28 B19 S7 refused early never_started is not a terminal result for image waiters', async () => {
  const f = await open();
  const a = await acquire(f);
  const admitted = await a.send();
  await f.sync(1, 0);
  expect(f.object(objectId)?.contactLevel).toBe(1);
  const withdrawn = await f.exchange.withdrawImageObject(objectId, targetId);
  expect(withdrawn).toBeGreaterThan(admitted.revision);
  await f.sync(2, admitted.revision, {
    id: objectId,
    kind: 'image',
    phase: 'absent',
    proof: { kind: 'never_started' },
  });
  expect.soft(f.object(objectId)?.want).toBe('absent');
  expect(a.steps()).toMatchObject([{ state: 'intent' }]);
  const caller = new AbortController();
  const waiter = observe(
    f.exchange.waitForImageObject({
      targetId,
      objectId,
      requireDurableSettlement: true,
      signal: caller.signal,
    })
  );
  try {
    expect(await Promise.race([waiter, delay(200, 'waiting')])).not.toMatchObject({
      ok: false,
      error: { code: 'nanohost_object_absent' },
    });
  } finally {
    caller.abort();
    await waiter;
  }
});

it('D29 B18 S2 explicit image withdrawal at zero contact settles the bound acquisition', async () => {
  const f = await open();
  const a = await acquire(f);
  await a.send();
  expect(f.object(objectId)?.contactLevel).toBe(0);
  await f.exchange.withdrawImageObject(objectId, targetId);
  expect.soft(f.object(objectId)?.want).toBe('forget');
  expect(a.steps()).toMatchObject([{ state: 'cancelled' }]);
});

it('D30 B13 W6 accepted Sync never reads desired objects on Main when an image caller is waiting', async () => {
  const f = await open();
  const a = await acquire(f);
  await a.send();
  const caller = new AbortController();
  const waiter = observe(
    f.exchange.waitForImageObject({
      targetId,
      objectId,
      requireDurableSettlement: true,
      signal: caller.signal,
    })
  );
  const sent = await f.sync(1, 0);
  const sql = observeCorePreparedStatements(f.core);
  try {
    await f.sync(2, sent.revision, success({ digest: imageDigest }));
    expect(await within(waiter)).toMatchObject({ ok: true, value: { digest: imageDigest } });
    const reads = sql
      .statements()
      .filter((stmt) => /SELECT[\s\S]*host_desired_objects/i.test(stmt));
    expect(reads).toEqual([]);
  } finally {
    sql.restore();
    caller.abort();
    await waiter;
  }
});

it('R4 15e live Delete after live bridge withdrawal survives exact_stop to Forget without 409 regression', async () => {
  const { f, spec, sandboxId: sandbox } = await allocationRequest();
  await f.exchange.admitSandboxObject({ spec });
  await f.sync(1, 0);
  await f.exchange.withdrawSandboxObject({
    incarnationId: sandbox,
    bridgeCloseObligationRegistered: true,
    operationLabel: 'bridge.close',
    stopMode: 'live',
  });
  const sent = await f.sync(2, 0);
  const exact = {
    incarnationId: sandbox,
    sandboxId: sandbox,
    deleteRequestId: spec.deleteRequestId,
    originPhysicalEpoch: physicalEpoch,
  };
  const releasing = await f.sync(3, sent.revision, {
    id: sandbox,
    kind: 'sandbox',
    phase: 'releasing',
    step: 'bridge.close',
    attempt: 1,
    startedAtMs: 0,
    deadlineMs: 0,
  });
  const owner = f.storage;
  const v2 = owner.v2;
  if (!v2) throw new Error('Missing admitted storage reader');
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let held = false;
  let reads = 0;
  const wrapped = {
    ...v2,
    readCoreSnapshot: async (
      ...args: Parameters<typeof v2.readCoreSnapshot>
    ): ReturnType<typeof v2.readCoreSnapshot> => {
      const result = await v2.readCoreSnapshot(...args);
      const [name, key] = args;
      if (
        !held &&
        name === 'nanohost.desired-object' &&
        typeof key === 'object' &&
        key !== null &&
        'objectKey' in key &&
        key.objectKey === sandbox &&
        ++reads === 2
      ) {
        held = true;
        Object.defineProperty(owner, 'v2', { value: v2, configurable: true });
        entered.resolve();
        await resume.promise;
      }
      return result;
    },
  };
  Object.defineProperty(owner, 'v2', { value: wrapped, configurable: true });
  const pending = observe(f.exchange.stopSandboxObject(exact));
  try {
    await within(entered.promise);
    await f.sync(4, releasing.revision, {
      id: sandbox,
      kind: 'sandbox',
      phase: 'absent',
      proof: {
        kind: 'exact_stop',
        sandboxId: sandbox,
        incarnationId: sandbox,
        originPhysicalEpoch: physicalEpoch,
        observingPhysicalEpoch: physicalEpoch,
        writerObservation: {},
      },
    });
    expect(f.object(sandbox)?.want).toBe('forget');
  } finally {
    resume.resolve();
  }
  await expect(f.exchange.stopSandboxObject(exact)).resolves.toMatchObject({
    state: 'deleted',
    proofKind: 'exact',
  });
  expect(await within(pending)).toMatchObject({
    ok: true,
    value: { state: 'deleted', proofKind: 'exact' },
  });
}, 20_000);

it("R4 15b' covered late idle bridge on Forget succeeds under alreadyWithdrawn without idle flags", async () => {
  const { f, spec, sandboxId } = await allocationRequest();
  await f.exchange.admitSandboxObject({ spec });
  await f.sync(1, 0);
  await f.exchange.withdrawSandboxObject({
    incarnationId: sandboxId,
    bridgeCloseObligationRegistered: true,
    operationLabel: 'bridge.close',
    stopMode: 'live',
  });
  const sent = await f.sync(2, 0);
  await f.sync(3, sent.revision, {
    id: sandboxId,
    kind: 'sandbox',
    phase: 'absent',
    proof: {
      kind: 'exact_stop',
      sandboxId,
      incarnationId: sandboxId,
      originPhysicalEpoch: physicalEpoch,
      observingPhysicalEpoch: physicalEpoch,
      writerObservation: {},
    },
  });
  expect(f.object(sandboxId)).toMatchObject({
    want: 'forget',
    settlementMeta: expect.objectContaining({
      stopMode: 'live',
    }),
  });
  expect(f.object(sandboxId)?.settlementMeta?.deleteObligationRegistered).not.toBe(true);
  await expect(
    f.exchange.closeSandboxBridge({
      incarnationId: sandboxId,
      sandboxId,
      originPhysicalEpoch: physicalEpoch,
      alreadyWithdrawn: true,
    })
  ).resolves.toEqual({ sandboxId, state: 'closed' });
}, 20_000);

it('R4 15f alreadyWithdrawn rejects live-only withdrawal, missing receipt marker before live shortcut, and malformed idle calls', async () => {
  const { f, spec, sandboxId } = await allocationRequest();
  await f.exchange.admitSandboxObject({ spec });
  await f.sync(1, 0);

  // want='run' is rejected by both alreadyWithdrawn bridge and stop without mutating desired state.
  await expect(
    f.exchange.closeSandboxBridge({
      incarnationId: sandboxId,
      sandboxId,
      originPhysicalEpoch: physicalEpoch,
      alreadyWithdrawn: true,
    })
  ).rejects.toBeInstanceOf(NanoHostEffectNotEnqueuedError);
  await expect(
    f.exchange.stopSandboxObject({
      incarnationId: sandboxId,
      sandboxId,
      deleteRequestId: spec.deleteRequestId,
      originPhysicalEpoch: physicalEpoch,
      idleDeleteReceiptRequired: true,
      alreadyWithdrawn: true,
    })
  ).rejects.toBeInstanceOf(NanoHostEffectNotEnqueuedError);
  expect(f.object(sandboxId)?.want).toBe('run');

  // Live-only withdrawal (stopMode='live', deleteObligationRegistered=false) with releasing bridge.close
  // must NEVER be admitted under alreadyWithdrawn idle bridge.close.
  await f.exchange.withdrawSandboxObject({
    incarnationId: sandboxId,
    bridgeCloseObligationRegistered: true,
    operationLabel: 'bridge.close',
    stopMode: 'live',
  });
  const sent = await f.sync(2, 0);
  const releasing = await f.sync(3, sent.revision, {
    id: sandboxId,
    kind: 'sandbox',
    phase: 'releasing',
    step: 'bridge.close',
    attempt: 1,
    startedAtMs: 0,
    deadlineMs: 0,
  });
  const liveSnapshot = f.object(sandboxId);
  await expect(
    f.exchange.closeSandboxBridge({
      incarnationId: sandboxId,
      sandboxId,
      originPhysicalEpoch: physicalEpoch,
      alreadyWithdrawn: true,
    })
  ).rejects.toBeInstanceOf(NanoHostEffectNotEnqueuedError);
  // Missing originPhysicalEpoch is rejected on alreadyWithdrawn bridge.close.
  await expect(
    f.exchange.closeSandboxBridge({
      incarnationId: sandboxId,
      sandboxId,
      alreadyWithdrawn: true,
    })
  ).rejects.toBeInstanceOf(NanoHostEffectNotEnqueuedError);
  expect(f.object(sandboxId)).toEqual(liveSnapshot);

  // Move to Forget with covering exact_stop (still live-only, no idleDeleteReceiptRequired).
  await f.sync(4, releasing.revision, {
    id: sandboxId,
    kind: 'sandbox',
    phase: 'absent',
    proof: {
      kind: 'exact_stop',
      sandboxId,
      incarnationId: sandboxId,
      originPhysicalEpoch: physicalEpoch,
      observingPhysicalEpoch: physicalEpoch,
      writerObservation: {},
    },
  });
  expect(f.object(sandboxId)?.want).toBe('forget');

  // Omitting idleDeleteReceiptRequired on alreadyWithdrawn stop must reject BEFORE the live shortcut.
  await expect(
    f.exchange.stopSandboxObject({
      incarnationId: sandboxId,
      sandboxId,
      deleteRequestId: spec.deleteRequestId,
      originPhysicalEpoch: physicalEpoch,
      alreadyWithdrawn: true,
    })
  ).rejects.toBeInstanceOf(NanoHostEffectNotEnqueuedError);
  // Including idleDeleteReceiptRequired on a live-only Forget row (missing stored receipt marker) rejects.
  await expect(
    f.exchange.stopSandboxObject({
      incarnationId: sandboxId,
      sandboxId,
      deleteRequestId: spec.deleteRequestId,
      originPhysicalEpoch: physicalEpoch,
      idleDeleteReceiptRequired: true,
      alreadyWithdrawn: true,
    })
  ).rejects.toBeInstanceOf(NanoHostEffectNotEnqueuedError);
  // Mismatched immutable pins (sandboxId / originPhysicalEpoch / deleteRequestId) reject with 409 spec conflict.
  const wrongSandboxId = 'sbxi_01950000-0000-7000-8000-000000008888';
  await expect(
    f.exchange.closeSandboxBridge({
      incarnationId: sandboxId,
      sandboxId: wrongSandboxId,
      originPhysicalEpoch: physicalEpoch,
      alreadyWithdrawn: true,
    })
  ).rejects.toSatisfy(
    (err: unknown) =>
      err instanceof NanoHostObjectExchangeError &&
      err.status === 409 &&
      err.code === 'nanohost_object_spec_conflict'
  );
  await expect(
    f.exchange.stopSandboxObject({
      incarnationId: sandboxId,
      sandboxId: wrongSandboxId,
      deleteRequestId: spec.deleteRequestId,
      originPhysicalEpoch: physicalEpoch,
      idleDeleteReceiptRequired: true,
      alreadyWithdrawn: true,
    })
  ).rejects.toSatisfy(
    (err: unknown) =>
      err instanceof NanoHostObjectExchangeError &&
      err.status === 409 &&
      err.code === 'nanohost_object_spec_conflict'
  );
  await expect(
    f.exchange.closeSandboxBridge({
      incarnationId: sandboxId,
      sandboxId,
      originPhysicalEpoch: prior,
      alreadyWithdrawn: true,
    })
  ).rejects.toSatisfy(
    (err: unknown) =>
      err instanceof NanoHostObjectExchangeError &&
      err.status === 409 &&
      err.code === 'nanohost_object_spec_conflict'
  );
  await expect(
    f.exchange.stopSandboxObject({
      incarnationId: sandboxId,
      sandboxId,
      deleteRequestId: 'f'.repeat(64),
      originPhysicalEpoch: physicalEpoch,
      idleDeleteReceiptRequired: true,
      alreadyWithdrawn: true,
    })
  ).rejects.toSatisfy(
    (err: unknown) =>
      err instanceof NanoHostObjectExchangeError &&
      err.status === 409 &&
      err.code === 'nanohost_object_spec_conflict'
  );
  // Missing object rejects without writing any row.
  const missingSandbox = 'sbxi_01950000-0000-7000-8000-000000009999';
  await expect(
    f.exchange.closeSandboxBridge({
      incarnationId: missingSandbox,
      sandboxId: missingSandbox,
      originPhysicalEpoch: physicalEpoch,
      alreadyWithdrawn: true,
    })
  ).rejects.toBeInstanceOf(NanoHostEffectNotEnqueuedError);
  expect(f.object(missingSandbox)).toBeNull();
}, 20_000);

it('R4 15f alreadyWithdrawn rejects idle-mode stored row missing stored idleDeleteReceiptRequired', async () => {
  // C1: Idle-mode stored row WITHOUT stored idleDeleteReceiptRequired, with a matching request carrying
  // idleDeleteReceiptRequired=true and matching pins, must reject specifically on the stored receipt marker check.
  const { f, spec, sandboxId } = await allocationRequest();
  await f.exchange.admitSandboxObject({ spec });
  await f.sync(1, 0);
  await f.exchange.withdrawSandboxObject({
    incarnationId: sandboxId,
    bridgeCloseObligationRegistered: true,
    deleteObligationRegistered: true,
    operationLabel: 'bridge.close',
    stopMode: 'idle',
  });
  const idleSent = await f.sync(2, 0);
  await f.sync(3, idleSent.revision, {
    id: sandboxId,
    kind: 'sandbox',
    phase: 'absent',
    proof: {
      kind: 'exact_stop',
      sandboxId,
      incarnationId: sandboxId,
      originPhysicalEpoch: physicalEpoch,
      observingPhysicalEpoch: physicalEpoch,
      writerObservation: {},
    },
  });
  const idleWithoutReceiptRow = f.object(sandboxId);
  expect(idleWithoutReceiptRow).toMatchObject({
    want: 'absent',
    settlementMeta: expect.objectContaining({
      stopMode: 'idle',
      bridgeCloseObligationRegistered: true,
      deleteObligationRegistered: true,
    }),
  });
  expect(idleWithoutReceiptRow?.settlementMeta?.idleDeleteReceiptRequired).not.toBe(true);
  await expect(
    f.exchange.stopSandboxObject({
      incarnationId: sandboxId,
      sandboxId,
      deleteRequestId: spec.deleteRequestId,
      originPhysicalEpoch: physicalEpoch,
      idleDeleteReceiptRequired: true,
      alreadyWithdrawn: true,
    })
  ).rejects.toBeInstanceOf(NanoHostEffectNotEnqueuedError);
  expect(f.object(sandboxId)).toEqual(idleWithoutReceiptRow);
}, 20_000);
