import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { allocateEntityId } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { HostObjectInventorySchema, type HostSandboxObjectSpec } from '@openkit/worker-protocol';
import { expect, it, onTestFinished, vi } from 'vitest';
import { settlePreparedNanoHostImage } from '../app.js';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from '../storage/control-store-worker-client.js';
import { ControlCoreJournalInputSchema } from '../storage/core-journal-codecs.js';
import type { OpeningGeneration } from '../storage/core-write-lifecycle.js';
import { isCoreWriteWireCommandEnvelope } from '../storage/core-write-ports.js';
import { getCoreWriteTestSeams } from '../storage/core-write-test-seams.js';
import {
  inventory,
  physicalEpoch,
  receiptStoreId,
  targetId,
} from '../storage/core-write-witness-host.fixture.js';
import { journal, observe, within } from '../storage/core-write-witness-journal.fixture.js';
import { transport } from '../storage/core-write-witness-transport.fixture.js';
import { openCoreDb, openWorkspaceReadDb } from '../storage/db.js';
import { executeProductReadback } from '../storage/nanohost-core-reads.js';
import { transitionAdmittedNanoHostRuntimeTarget } from '../storage/nanohost-transport-owner.js';
import {
  mutateAdmittedTestNanoHost,
  openAdmittedTestNanoHost,
  readAdmittedTestNanoHost,
  testNanoHostRecoveryJoins,
} from '../test-support/admitted-nanohost.js';
import { recordTestAgentEnvironmentPackage } from '../test-support/agent-environment.js';
import { createDemoStore, DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { testNanoHostReadiness } from '../test-support/nanohost-readiness.js';
import {
  createTestServerThread,
  createTestServerWorkStore,
} from '../test-support/server-work-store.js';
import { createTestStore } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { publishCoreJournal } from './core-journal-owner.js';
import {
  bindSchedulerExecutionAttemptSession,
  createSchedulerExecutionAttempt,
  finalizeSchedulerExecutionAttemptInput,
} from './execution-attempt-records.js';
import { commandInputHash } from './idempotent-command.js';
import { createNanoHostSessionDispatch } from './nanohost-session-dispatch.js';
import { createConfiguredWorkerLifecycleRuntime } from './turn-executor-factory.js';
import type { WorkerGovernanceBackend } from './worker-governance-backend.js';
import { readWorkerImageSettlement } from './worker-image-settlements.js';

const objectId = '1'.repeat(64);
const imageDigest = `sha256:${'d'.repeat(64)}`;
const identity = {
  authoredArtifactId: 'ar_00000000-0000-7ce7-b2d8-9d02176fb5b5',
  authoredArtifactVersion: 1 as const,
  authoredContentDigest: `sha256:${'a'.repeat(64)}`,
  inputDigest: `sha256:${'b'.repeat(64)}`,
};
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

async function open() {
  const f = await transport();
  // app.ts attaches the production publication barrier before binding the physical session.
  const barrier = f.storage.v2?.publicationBarrier ?? f.storage.publicationBarrier;
  if (!barrier) throw new Error('Missing publication barrier');
  f.authority.bindPublicationBarrier!(barrier);
  const peer = await f.connectPeer();
  expect(await peer.admit()).toMatchObject({ ok: true, connectionGeneration: 1 });
  const nativeStorage = { state: 'ready' as const, value: f.storage };
  const dispatch = createNanoHostSessionDispatch({
    coreDb: f.core,
    nativeStorage,
    sessionAuthority: f.authority,
    fileAdmission: new FileStorageAdmission(f.core.dataRoot, () => 0n),
    settlePreparedImage: (input) => settlePreparedNanoHostImage(f.core, nativeStorage, input),
  });
  await dispatch.readiness!(
    peer.physical,
    Buffer.from(JSON.stringify(testNanoHostReadiness(physicalEpoch, 1, receiptStoreId))),
    {
      coreDb: f.core,
      nativeStorage: f.storage,
      deploymentId: f.deploymentId,
      identityId: targetId,
      targetId,
    }
  );
  const exchange = dispatch.objectExchange!;
  const sync = (seq: number, appliedRevision: number, ...objects: unknown[]) =>
    exchange.exchange(
      peer.physical,
      Buffer.from(
        JSON.stringify(
          HostObjectInventorySchema.parse({
            ...JSON.parse(inventory(seq).toString()),
            appliedRevision,
            objects,
          })
        )
      )
    );
  const receipt = () =>
    readAdmittedTestNanoHost(f.core, (sqlite) => readWorkerImageSettlement({ sqlite }, objectId));
  return { ...f, dispatch, peer, exchange, sync, receipt };
}
type Fx = Awaited<ReturnType<typeof open>>;

async function build({ exchange }: Fx) {
  const dockerfileBody = Buffer.from('FROM scratch\n');
  const dockerfileDigest = `sha256:${createHash('sha256').update(dockerfileBody).digest('hex')}`;
  return exchange.admitImageObject({
    objectId,
    operation: 'image.build',
    dockerfileBody,
    spec: {
      operation: 'build',
      contextRef: 'source',
      contextDigest: imageDigest,
      dockerfileDigest,
      dockerfileByteLength: dockerfileBody.length,
      arguments: {},
      argumentsDigest: imageDigest,
      egress: [],
      layerLimit: 4,
      outputLimitBytes: 1048576,
      timeLimitSeconds: 60,
    },
    settlementMeta: { ...identity, operation: 'image.build' },
  });
}

async function acquire(f: Fx) {
  const { exchange } = f;
  const actor = { kind: 'user' as const, id: ensureLocalUser(f.core) };
  const store = await createTestServerWorkStore(f.core);
  const thread = await createTestServerThread(store, f.core, 'U4', 'conversation');
  const turn = await store.createServerTurn(thread.id, 'Original image', actor);
  const imageExecution = { actor, workId: turn.id, authorize: () => true };
  const send = () =>
    exchange.admitImageObject({
      objectId,
      operation: 'image.acquire',
      spec: { operation: 'acquire', imageReference: imageDigest },
      settlementMeta: {
        ...identity,
        operation: 'image.acquire',
        inputDigest: commandInputHash({
          kind: 'reference',
          pullPolicy: 'never',
          ref: imageDigest,
        }),
      },
      imageExecution,
    });
  const steps = () =>
    f.core.sqlite
      .prepare(
        "SELECT state, work_id AS work FROM control_execution_steps JOIN control_executions ON id=execution_id WHERE json_extract(invocation_json, '$.carriage.operation') = 'image.acquire'"
      )
      .all();
  return { send, steps, imageExecution, turn };
}
const success = (result: object) => ({
  id: objectId,
  kind: 'image',
  phase: 'succeeded',
  attempt: 1,
  result,
});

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

  const step = () =>
    core.sqlite
      .prepare(
        'SELECT phase,state FROM control_execution_steps JOIN control_executions ON id=execution_id WHERE execution_id=?'
      )
      .get(`sandbox-allocation:${spec.createRequestId}`);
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
  expect(f.receipt()).toBeNull();
  const send = () => f.sync(2, first.revision, success({ digest: imageDigest }));
  f.core.sqlite.exec(
    "CREATE TRIGGER reject_cursor BEFORE UPDATE OF last_sync_seq ON host_desired_revisions BEGIN SELECT RAISE(ABORT,'U4 Core Sync rollback'); END"
  );
  try {
    await expect(send()).rejects.toThrow();
  } finally {
    f.core.sqlite.exec('DROP TRIGGER reject_cursor');
  }
  expect(f.object(objectId)).toMatchObject({ want: 'run', lastStatus: null });
  expect(
    f.core.sqlite.prepare('SELECT last_sync_seq FROM host_desired_revisions').pluck().get()
  ).toBe(1);
  expect.soft(f.receipt()).toBeNull();
  await send();
  expect(f.receipt()).toMatchObject({ outcome: { kind: 'success', imageDigest } });
});

it('D02 B07 S8 pending acquisition cannot be displaced by a later unknown', async () => {
  const f = await open();
  const a = await acquire(f);
  const admitted = await a.send();
  const send = () => f.sync(1, admitted.revision, success({ digest: imageDigest }));
  expect(f.receipt()).toBeNull();
  mutateAdmittedTestNanoHost(f.core, (sqlite) =>
    sqlite.exec(
      "CREATE TRIGGER stop_image BEFORE INSERT ON worker_image_settlements BEGIN SELECT RAISE(ABORT,'U4 handoff fault'); END"
    )
  );
  try {
    await expect(send()).rejects.toThrow();
    expect(f.receipt()).toBeNull();
    expect(f.object(objectId)?.want).not.toBe('forget');
  } finally {
    mutateAdmittedTestNanoHost(f.core, (sqlite) => sqlite.exec('DROP TRIGGER stop_image'));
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
  if (!f.receipt()) expect(f.object(objectId)?.want).not.toBe('forget');
});

it('D03 B06 S4 advancing a live Sandbox cannot invent an idle-delete obligation', async () => {
  const f = await open();
  const spec = makeSandboxSpec(sandbox, '2'.repeat(64));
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

it('D05 B04 W1 Turn allocation retains its journal obligation across authorization', async () => {
  const { f, spec, sandboxId, step } = await allocationRequest();
  const request = {
    spec,
    authorize: async () => {
      await Promise.resolve();
    },
  };
  await f.exchange.admitSandboxObject(request);
  expect(f.object(sandboxId)).toMatchObject({ want: 'run', contactLevel: 0 });
  expect(step()).toEqual({ phase: 'open', state: 'intent' });
});

it('D06 B21 W5 delayed Sandbox withdrawal cannot adopt a successor Ready', async () => {
  const f = await open();
  const spec = makeSandboxSpec(sandbox, '2'.repeat(64));
  await f.exchange.admitSandboxObject({ spec });
  await f.sync(1, 0);
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const admission = observe(
    f.exchange.withdrawSandboxObject({
      incarnationId: sandbox,
      spec,
      authorize: async () => {
        entered.resolve();
        await resume.promise;
      },
    })
  );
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

it('D08 B04 W1 transfer admission never switches object ID across authorize', async () => {
  const f = await open();
  const other = '3'.repeat(64);
  const request = {
    operation: 'file.export' as const,
    objectId,
    spec: exportSpec,
    authorize: async () => {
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

it('D09 B22 D1-W4 a storage admission aborted by authorization cannot commit', async () => {
  const f = await open();
  const caller = new AbortController();
  const result = await observe(
    f.exchange.admitStorageObject({
      ...inspection,
      signal: caller.signal,
      authorize: () => caller.abort(),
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
  const rev = await f.exchange.upsertDesiredObject(targetId, {
    id: sibling,
    kind: 'image',
    want: 'run',
    spec: { operation: 'acquire', imageReference: imageDigest },
  });
  const result = await observe(
    f.sync(
      1,
      rev,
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
  const admitted = await f.exchange.admitTransferObject(request);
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
  await f.sync(1, admitted.revision, {
    id: exportId,
    kind: 'transfer',
    phase: 'succeeded',
    attempt: 1,
    result: { state: 'exported', byteLength: 5, sha256: imageDigest },
  });
  expect(f.object(exportId)?.want).toBe('absent');
  expect(f.object(exportId)?.lastStatus?.phase).toBe('failed');
  await observe(
    f.sync(2, admitted.revision, {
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
  f.core.sqlite.exec(
    "CREATE TRIGGER stop_absent BEFORE UPDATE OF want ON host_desired_objects BEGIN SELECT RAISE(ABORT,'U4 rollback before Absent'); END"
  );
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
    f.core.sqlite.exec('DROP TRIGGER stop_absent');
  }
  expect(f.object(objectId)?.want).toBe('run');
  const posts = port.mock.calls
    .map(([message]) => message)
    .filter(isCoreWriteWireCommandEnvelope)
    .filter((m) => m.operation === 'core-journal');
  expect(posts).toHaveLength(1);
  const result = await getCoreWriteTestSeams().readbackByOriginalKey({
    databaseKey: `core:${f.core.sqlite.name}`,
    originalKey: posts[0]!.originalKey,
    inputDigest: posts[0]!.inputDigest,
  });
  expect(result.kind).not.toBe('committed');
});

it('D13 B05 S7 invalid Sandbox failure evidence cannot abort an authenticated inventory', async () => {
  const f = await open();
  const spec = makeSandboxSpec(sandbox, '2'.repeat(64));
  const admitted = await f.exchange.admitSandboxObject({ spec });
  await expect(
    f.sync(1, admitted.revision, {
      id: sandbox,
      kind: 'sandbox',
      phase: 'failed',
      cause: 'create_failed',
      residue: 'none',
      attempt: 1,
      detail: { failureCode: 'effect_failed', outcomeDigest: imageDigest, storageEvidence: {} },
    })
  ).resolves.toHaveProperty('objects');
  expect(f.object(sandbox)?.want).toBe('absent');
});

it('D14 B14 W7 capacity inspection must await an in-flight Ready before reading idle slots', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'u4-continuity-'));
  await createDemoStore({ dataRoot, knowledge: [] });
  const core = openCoreDb(dataRoot);
  const workspace = openWorkspaceReadDb(dataRoot, DEMO_WORKSPACE_ID);
  onTestFinished(async () => {
    workspace.sqlite.close();
    await shutdownControlStoreWorkerClient();
    core.sqlite.close();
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
  const f = await open();
  const spec = makeSandboxSpec(sandbox, '2'.repeat(64));
  await f.exchange.admitSandboxObject({ spec });
  expect(f.object(sandbox)).toMatchObject({ originEpochId: physicalEpoch, contactLevel: 0 });
  const db = f.core.sqlite;
  expect(
    db
      .prepare('UPDATE host_desired_objects SET origin_epoch_id=? WHERE object_id=?')
      .run(prior, sandbox).changes
  ).toBe(1);
  const result = await observe(f.sync(1, 0));
  expect.soft(result.ok).toBe(false);
  expect(
    db
      .prepare('SELECT ever_contacted FROM host_desired_objects WHERE object_id=?')
      .pluck()
      .get(sandbox)
  ).toBe(0);
});

it('D16 B22 D1-W4 a cancelled image command does not submit its first Run after authorization', async () => {
  const f = await open();
  const caller = new AbortController();
  const result = await observe(
    f.exchange.runImageObject({
      operation: 'image.acquire',
      objectId,
      spec: { operation: 'acquire', imageReference: imageDigest },
      signal: caller.signal,
      authorize: async () => {
        caller.abort();
      },
    })
  );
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
      observedAt: new Date().toISOString(),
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
      observedAt: new Date().toISOString(),
    },
  });
  expect(step()).toEqual({ phase: 'closed', state: 'cancelled' });
  expect(f.object(sandboxId)?.want).toBe('forget');
  const first = await f.sync(1, 0);
  expect(first.objects).toContainEqual(expect.objectContaining({ id: sandboxId, want: 'forget' }));
  expect(first.revision).toBeGreaterThan(old);
});

it('D20 B02 S7 consumers must see the adjudicated image failure rather than wait for another report', async () => {
  const f = await open();
  const a = await acquire(f);
  const admitted = await a.send();
  expect(a.steps()).toMatchObject([{ state: 'intent' }]);
  await expect(f.sync(1, admitted.revision, success({}))).resolves.toHaveProperty('objects');
  expect(a.steps()).toMatchObject([{ state: 'failed' }]);
  expect(f.object(objectId)?.want).toBe('absent');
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
    expect(await Promise.race([waiter, delay(1000, 'waiting')])).toMatchObject({
      ok: false,
      error: { code: 'effect_failed' },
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
        observedAt: new Date().toISOString(),
      },
    })
  );
  expect.soft(f.object(sandboxId)?.want).toBe('run');
  expect(step()).toEqual({ phase: 'open', state: 'intent' });
});

async function waitForRestart() {
  // Cleanup must not ask an isolated worker to close the peer.
  await vi.waitFor(
    () => expect(getControlStoreWorkerClient().reconciler.isHostIsolated(0)).toBe(false),
    { timeout: 5000 }
  );
}
function opening(core: Fx['core']) {
  const path = core.sqlite.name;
  const stat = statSync(path);
  return {
    databaseKey: `core:${path}`,
    path,
    dataRoot: core.dataRoot,
    identity: `${stat.dev}:${stat.ino}`,
    openingGeneration: 1 as OpeningGeneration,
  };
}

it('D22 B07 W8 the posted handoff completion remains recoverable after the writer ends', async () => {
  const f = await open();
  const a = await acquire(f);
  const admitted = await a.send();
  const port = vi.spyOn(Worker.prototype, 'postMessage');
  onTestFinished(() => {
    port.mockRestore();
  });
  const first = await f.sync(1, admitted.revision, success({ digest: imageDigest }));
  expect(f.object(objectId)).toMatchObject({
    want: 'forget',
    settlementMeta: { completedNativeHandoff: { handoffKind: 'image-prepared' } },
  });
  const posts = port.mock.calls
    .map(([msg]) => msg)
    .filter(isCoreWriteWireCommandEnvelope)
    .filter((m) => m.operation === 'core-journal');
  const completion = posts.find(
    (m) =>
      m.originalKey.key === 'complete-handoff:' + objectId + ':image-prepared' &&
      m.originalKey.scope === targetId
  );
  expect(completion).toBeDefined();
  const writer = port.mock.contexts[port.mock.calls.findIndex(([msg]) => msg === completion)];
  expect(writer).toBeInstanceOf(Worker);
  const end = getCoreWriteTestSeams().armKillAfterCommitBeforeReply({
    databaseKey: opening(f.core).databaseKey,
    operation: 'core-journal',
  });
  const pending = observe(f.sync(2, first.revision));
  try {
    await within(end.killed);
    await within(pending);
    if (!(writer instanceof Worker)) throw new Error('Missing Core writer');
    await vi.waitFor(() => expect(writer.threadId).toBe(-1));
    await waitForRestart();
    expect(f.receipt()).toMatchObject({ outcome: { kind: 'success', imageDigest } });
    expect(f.object(objectId)).toMatchObject({
      want: 'forget',
      settlementMeta: { completedNativeHandoff: { handoffKind: 'image-prepared' } },
    });
    const { originalKey, inputDigest } = completion!;
    const evidence = await getControlStoreWorkerClient().reconciler.readbackByOriginalKey({
      databaseKey: opening(f.core).databaseKey,
      originalKey,
      inputDigest,
    });
    expect(evidence).toMatchObject({ kind: 'committed', originalKey, historyComplete: true });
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
  const databaseKey = `core:${f.core.sqlite.name}`;
  const wire = journal(f).observePosts();
  const kill = getCoreWriteTestSeams().armKillAfterCommitBeforeReply({
    databaseKey,
    operation: 'core-journal',
  });
  const result = observe(peer.sync(inventory()));
  try {
    const { originalKey } = await within(kill.killed);
    await within(result);
    expect(
      f.core.sqlite.prepare('SELECT last_sync_digest FROM host_desired_revisions').pluck().get()
    ).toBe(sha256CanonicalJson(JSON.parse(inventory().toString())));
    expect(
      f.core.sqlite
        .prepare(
          'SELECT last_sync_epoch, last_sync_generation, last_sync_seq FROM host_desired_revisions'
        )
        .get()
    ).toMatchObject({ last_sync_epoch: physicalEpoch, last_sync_generation: 1, last_sync_seq: 1 });
    const [post] = wire.posted(originalKey.key);
    expect(post?.originalKey).toEqual(originalKey);
    await vi.waitFor(() => expect(wire.writer(originalKey.key).threadId).toBe(-1));
    await waitForRestart();
    const read = () =>
      getControlStoreWorkerClient().reconciler.readbackByOriginalKey({
        databaseKey,
        originalKey,
        inputDigest: post!.inputDigest,
      });
    const committed = { kind: 'committed', originalKey, inputDigest: post!.inputDigest };
    expect(await read()).toMatchObject(committed);
    expect(
      f.core.sqlite
        .prepare('UPDATE host_desired_revisions SET last_sync_digest=NULL WHERE target_id=?')
        .run(targetId).changes
    ).toBe(1);
    // SUP-W1-READBACK-1214: the cursor is a projection, not the deciding receipt.
    expect.soft(await read()).toMatchObject(committed);
    expect(
      f.core.sqlite
        .prepare(
          "DELETE FROM idempotency_requests WHERE command_name='core-write.receipt' AND request_id=? AND input_hash=?"
        )
        .run(originalKey.key, post!.inputDigest).changes
    ).toBe(1);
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
  const f = await open();
  const spec = makeSandboxSpec(sandbox, '2'.repeat(64));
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
          advanceRequestId: post!.originalKey.key,
          targetId,
          objectId: sandbox,
          want: 'absent',
          settlementMetaPatch: { stopMode },
          observedAt: original.observedAt,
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
  const f = await open();
  const spec = makeSandboxSpec(sandbox, '2'.repeat(64));
  await f.exchange.admitSandboxObject({ spec });
  await f.sync(1, 0);
  const port = vi.spyOn(Worker.prototype, 'postMessage');
  onTestFinished(() => {
    port.mockRestore();
  });
  f.core.sqlite.exec(
    "CREATE TRIGGER stop_absent BEFORE UPDATE OF want ON host_desired_objects BEGIN SELECT RAISE(ABORT,'U4 rollback before Absent'); END"
  );
  try {
    await expect(
      f.exchange.advanceDesiredWant(targetId, sandbox, 'absent', { stopMode: 'idle' })
    ).rejects.toThrow();
  } finally {
    f.core.sqlite.exec('DROP TRIGGER stop_absent');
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
  const f = await open();
  const spec = makeSandboxSpec(sandbox, '2'.repeat(64));
  const rev = await f.exchange.upsertDesiredObject(targetId, {
    kind: 'sandbox',
    want: 'absent',
    id: sandbox,
    spec,
  });
  const other = 'sbxi_01950000-0000-7000-8000-000000000304';
  await expect(
    f.sync(1, rev, {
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
    })
  ).resolves.toHaveProperty('objects');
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
  const rev = await f.exchange.upsertDesiredObject(targetId, {
    kind: 'sandbox',
    want: 'absent',
    id: sandbox,
    spec,
  });
  await f.sync(1, rev, {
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
  const admitted = await a.send();
  const caller = new AbortController();
  const waiter = observe(
    f.exchange.waitForImageObject({
      targetId,
      objectId,
      requireDurableSettlement: true,
      signal: caller.signal,
    })
  );
  const sql = vi.spyOn(f.core.sqlite, 'prepare');
  try {
    await f.sync(1, admitted.revision, success({ digest: imageDigest }));
    expect(await within(waiter)).toMatchObject({ ok: true, value: { digest: imageDigest } });
    const reads = sql.mock.calls
      .map(([stmt]) => stmt)
      .filter((stmt) => /SELECT[\s\S]*host_desired_objects/i.test(stmt));
    expect(reads).toEqual([]);
  } finally {
    sql.mockRestore();
    caller.abort();
    await waiter;
  }
});
