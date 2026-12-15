import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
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
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { readCoreImageAcquisitionRef } from '../storage/core-journal-native.js';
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
import { transitionAdmittedNanoHostRuntimeTarget } from '../storage/nanohost-transport-owner.js';
import {
  mutateAdmittedTestNanoHost,
  openAdmittedTestNanoHost,
  readAdmittedTestNanoHost,
  testNanoHostRecoveryJoins,
} from '../test-support/admitted-nanohost.js';
import { recordTestAgentEnvironmentPackage } from '../test-support/agent-environment.js';
import { openRejectedSyncSession } from '../test-support/core-write-witness-image.fixture.js';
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
  const imageExecution = { actor, workId: turn.id };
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

it('B01 S4 S8 a conflicting same-sequence Sync cannot publish a Native build receipt', async () => {
  const f = await open();
  await build(f);
  const first = await f.sync(1, 0);
  expect(first.objects).toContainEqual(expect.objectContaining({ id: objectId, want: 'run' }));
  expect(await f.receipt()).toBeNull();
  await expect(f.sync(1, first.revision, success({ digest: imageDigest }))).rejects.toThrow();
  expect(f.object(objectId)?.want).toBe('run');
  expect(await f.receipt()).toBeNull();
});

it('B02 A9 image success without a digest rejects the Sync and preserves the acquisition intent', async () => {
  const f = await openRejectedSyncSession();
  const a = await acquire(f);
  const admitted = await a.send();
  expect(a.steps()).toMatchObject([{ state: 'intent' }]);
  await f.rejectSync(1, admitted.revision, success({}));
  expect(a.steps()).toMatchObject([{ state: 'intent' }]);
  expect(f.object(objectId)).toMatchObject({
    want: 'run',
    lastStatus: null,
    lastObservedSeq: null,
  });
});

it('B03 S3 an unknown image report cannot forget an open acquisition step', async () => {
  const f = await open();
  const a = await acquire(f);
  const admitted = await a.send();
  expect(a.steps()).toMatchObject([{ state: 'intent' }]);
  await f.sync(1, admitted.revision, {
    id: objectId,
    kind: 'image',
    phase: 'unknown',
    attempt: 1,
    what: 'pull',
    inspection: 'missing',
  });
  expect({ want: f.object(objectId)?.want, steps: a.steps() }).not.toMatchObject({
    want: 'forget',
    steps: [{ state: 'intent' }],
  });
});

it('B04 W1 the image intent keeps the original Turn after the caller mutates imageExecution', async () => {
  const a = await acquire(await open());
  const original = a.turn.id;
  const pending = a.send();
  a.imageExecution.workId = allocateEntityId('tu');
  await pending;
  expect(a.steps()).toMatchObject([{ state: 'intent', work: original }]);
});

it('B05 A9 wrong-incarnation exact Stop rejects the whole authenticated exchange', async () => {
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
});

it('B06 S4 an idle-delete receipt requirement without an occurrence is refused at admission', async () => {
  const f = await open();
  const spec = makeSandboxSpec(sandbox, '2'.repeat(64));
  await expect(
    f.exchange.upsertDesiredObject(
      targetId,
      { kind: 'sandbox', want: 'absent', id: sandbox, spec },
      { idleDeleteReceiptRequired: true }
    )
  ).rejects.toThrow();
  expect(f.object(sandbox)).toBeNull();
});

it('B07 S8 an aborted Native image acquisition handoff must not expose Forget or lose the replay', async () => {
  const f = await open();
  const a = await acquire(f);
  const admitted = await a.send();
  const send = () => f.sync(1, admitted.revision, success({ digest: imageDigest }));
  expect(await f.receipt()).toBeNull();
  await mutateAdmittedTestNanoHost(f.core, (sqlite) =>
    sqlite.exec(
      "CREATE TRIGGER stop_image BEFORE INSERT ON worker_image_settlements BEGIN SELECT RAISE(ABORT,'U4 handoff fault'); END"
    )
  );
  try {
    await expect(send()).rejects.toThrow();
    expect(await f.receipt()).toBeNull();
    expect.soft(f.object(objectId)?.want).not.toBe('forget');
  } finally {
    await mutateAdmittedTestNanoHost(f.core, (sqlite) => sqlite.exec('DROP TRIGGER stop_image'));
  }
  const replay = await send();
  expect(replay.objects).toContainEqual(expect.objectContaining({ id: objectId, want: 'forget' }));
  expect(await f.receipt()).toMatchObject({ outcome: { kind: 'success', imageDigest } });
});

it('B08 S5 physical object admission never adopts an invented or null Epoch', async () => {
  const f = await open();
  expect(f.target()).toMatchObject({ ready: true, physicalEpoch });
  const id = 'e'.repeat(64);
  const transfer = await observe(
    f.exchange.upsertDesiredObject(targetId, {
      id,
      kind: 'transfer',
      want: 'run',
      spec: exportSpec,
    })
  );
  if (transfer.ok) expect.soft(f.object(id)?.originEpochId).toBe(physicalEpoch);
  else expect(f.object(id)).toBeNull();
  const spec = { ...makeSandboxSpec(sandbox, '2'.repeat(64)), originPhysicalEpoch: prior };
  const admission = await observe(
    f.exchange.upsertDesiredObject(targetId, { id: sandbox, kind: 'sandbox', want: 'run', spec })
  );
  if (admission.ok) expect.soft(f.object(sandbox)?.originEpochId).toBe(physicalEpoch);
  else expect(f.object(sandbox)).toBeNull();
});

it('B09 W5 a Ready binding for one target cannot authorize a mutation of another target', async () => {
  const f = await open();
  const foreign = 'host-other';
  await expect
    .soft(
      f.exchange.upsertDesiredObject(foreign, {
        id: objectId,
        kind: 'image',
        want: 'run',
        spec: { operation: 'acquire', imageReference: imageDigest },
      })
    )
    .rejects.toThrow();
  expect(await f.exchange.readDesiredObject(foreign, objectId)).toBeNull();
});

it('B10 W8 an aborted advance-want must not read back as committed merely because Run exists', async () => {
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
    await expect(f.exchange.advanceDesiredWant(targetId, objectId, 'absent')).rejects.toThrow();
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

it('B11 W8 after real worker exit a committed first Sync is recoverable by its exact posted key', async () => {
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
    await vi.waitFor(
      async () => {
        const read = await getCoreWriteTestSeams().readbackByOriginalKey({
          databaseKey,
          originalKey,
          inputDigest: post!.inputDigest,
        });
        expect(read).toMatchObject({ kind: 'committed', originalKey, historyComplete: true });
      },
      { timeout: 5000 }
    );
  } finally {
    kill.disarm();
    await result;
  }
}, 20000);

it('B12 S7 a contradictory final export must not be returned as success to its durable consumer', async () => {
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

it('B13 W6 ordinary image exchange must not read the Core SQLite file on the serving thread', async () => {
  const f = await open();
  const admitted = await build(f);
  // Observe actual calls to the file-backed driver, not an exchange or storage mock.
  const sql = vi.spyOn(f.core.sqlite, 'prepare');
  let reads: string[];
  try {
    await f.sync(1, admitted.revision, success({ digest: imageDigest }));
    reads = sql.mock.calls
      .map(([statement]) => statement)
      .filter((statement) => /SELECT.*host_desired_objects/is.test(statement));
  } finally {
    sql.mockRestore();
  }
  expect(await f.receipt()).toMatchObject({ outcome: { kind: 'success', imageDigest } });
  expect(reads).toEqual([]);
});

it('B14 W7 Turn continuity waits for publication before inspecting idle capacity', async () => {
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
  const inspect = () =>
    backend.prepareHarnessContinuity!({
      workspaceId: DEMO_WORKSPACE_ID,
      threadId: DEMO_THREAD_ID,
      launchId: environmentPackage.scope.launchId!,
      reuseAllowed: true,
      environmentPackage,
    });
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

it('B15 FORMAT-02 a retained spec that disagrees with its immutable digest cannot be emitted', async () => {
  const f = await open();
  await f.exchange.upsertDesiredObject(targetId, {
    kind: 'image',
    id: objectId,
    want: 'run',
    spec: { operation: 'acquire', imageReference: imageDigest },
  });
  // Legal SQL values but corrupted correspondence between retained fields, after valid admission.
  const changed = f.core.sqlite
    .prepare(
      "UPDATE host_desired_objects SET spec_json = json_set(spec_json, '$.imageReference', ?) WHERE object_id=?"
    )
    .run(`sha256:${'a'.repeat(64)}`, objectId);
  expect(changed.changes).toBe(1);
  await expect(f.sync(1, 0)).rejects.toThrow();
  expect(
    f.core.sqlite.prepare('SELECT ever_contacted FROM host_desired_objects').pluck().get()
  ).toBe(0);
});

it('B16 S6 a late Delete cannot use an exact Stop from a different origin Epoch', async () => {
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
    f.exchange.stopSandboxObject({ ...exact, originPhysicalEpoch: prior })
  ).rejects.toThrow();
  expect(f.object(sandbox)).toEqual(original);
});

it('B17 S3 a later report cannot replace the settled acquisition result while Forget is outstanding', async () => {
  const f = await open();
  const a = await acquire(f);
  const admitted = await a.send();
  const first = await f.sync(1, admitted.revision, success({ digest: imageDigest }));
  expect(first.objects).toContainEqual(expect.objectContaining({ id: objectId, want: 'forget' }));
  expect(await f.receipt()).toMatchObject({ outcome: { kind: 'success', imageDigest } });
  const changed = `sha256:${'f'.repeat(64)}`;
  await f.sync(2, admitted.revision, success({ digest: changed }));
  expect(await f.receipt()).toMatchObject({ outcome: { kind: 'success', imageDigest } });
  const observed = await f.exchange.waitForImageObject({
    targetId,
    objectId,
    requireDurableSettlement: true,
    signal: AbortSignal.timeout(1000),
  });
  expect(observed).toMatchObject({ digest: imageDigest });
});

it('B18 S2 image cancellation before first exposure advances directly to Forget', async () => {
  const f = await open();
  const a = await acquire(f);
  await a.send();
  expect(f.object(objectId)?.contactLevel).toBe(0);
  const ref = readCoreImageAcquisitionRef(f.core, objectId);
  expect(ref).not.toBeNull();
  await publishCoreJournal(f.core, { kind: 'image-abandon', ref: ref!, accepted: false });
  expect(a.steps()).toMatchObject([{ state: 'cancelled' }]);
  expect(f.object(objectId)?.contactLevel).toBe(0);
  expect(f.object(objectId)?.want).toBe('forget');
});

it('B19 S2 never_started cannot discharge an image before the Host applies Absent', async () => {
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
});

it('B20 S3 S10 a Core-only Sandbox withdrawal cannot leave its bound allocation open at Forget', async () => {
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
  await f.exchange.admitSandboxObject({ spec });
  const step = () =>
    core.sqlite
      .prepare(
        'SELECT phase,state FROM control_execution_steps JOIN control_executions ON id=execution_id WHERE execution_id=?'
      )
      .get(`sandbox-allocation:${spec.createRequestId}`);
  expect(step()).toEqual({ phase: 'open', state: 'intent' });
  expect(f.object(sandboxId)).toMatchObject({ want: 'run', contactLevel: 0 });
  // Same Core-only withdrawal as the Turn allocation error path, no Native reservation exists.
  await publishCoreJournal(core, {
    kind: 'host-desired-objects',
    mutation: {
      kind: 'advance-want',
      advanceRequestId: 'withdraw-core-only-sandbox',
      targetId,
      objectId: sandboxId,
      want: 'absent',
    },
  });
  const withdrawn = f.object(sandboxId)!;
  if (withdrawn.want === 'absent') {
    await f.sync(1, 0);
    await f.sync(2, withdrawn.desiredRevision, {
      id: sandboxId,
      kind: 'sandbox',
      phase: 'absent',
      proof: { kind: 'never_started' },
    });
  }
  expect(f.object(sandboxId)?.want).toBe('forget');
  expect(step()).toMatchObject({ phase: 'closed', state: expect.not.stringMatching(/^intent$/) });
});

it('B21 D1-W5 a delayed transfer cannot silently adopt a replacement connection', async () => {
  const f = await open();
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const admission = observe(
    f.exchange.admitTransferObject({
      operation: 'file.export',
      objectId,
      spec: exportSpec,
      beforeDelivery: async () => {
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
  expect(f.object(objectId)).toBeNull();
});

it('B22 D1-W4 cancellation before transfer delivery prevents its later commit', async () => {
  const f = await open();
  const caller = new AbortController();
  const admission = observe(
    f.exchange.admitTransferObject({
      operation: 'file.export',
      objectId,
      signal: caller.signal,
      spec: exportSpec,
      beforeDelivery: async () => {
        caller.abort();
      },
    })
  );
  const result = await within(admission);
  expect(caller.signal.aborted).toBe(true);
  expect.soft(result).toMatchObject({ ok: false });
  expect(f.object(objectId)).toBeNull();
});
