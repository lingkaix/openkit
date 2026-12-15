// W1-FIX2 half B delta. Run from apps/nanocore/src/runtime with the B2 transport fixture.

import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { allocateEntityId, canonicalJsonText } from '@openkit/protocol';
import { HostObjectInventorySchema, type HostSandboxObjectSpec } from '@openkit/worker-protocol';
import Database from 'better-sqlite3';
import { expect, it, onTestFinished, vi } from 'vitest';
import { settlePreparedNanoHostImage } from '../app.js';
import { publishCoreJournal } from '../runtime/core-journal-owner.js';
import {
  bindSchedulerExecutionAttemptSession,
  createSchedulerExecutionAttempt,
  finalizeSchedulerExecutionAttemptInput,
} from '../runtime/execution-attempt-records.js';
import { commandInputHash } from '../runtime/idempotent-command.js';
import { createNanoHostSessionDispatch } from '../runtime/nanohost-session-dispatch.js';
import { waitForNanoHostTargetPublicationHelper } from '../runtime/turn-nanohost-target-read.js';
import { readWorkerImageSettlement } from '../runtime/worker-image-settlements.js';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import {
  mutateAdmittedTestNanoHost,
  readAdmittedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { testNanoHostReadiness } from '../test-support/nanohost-readiness.js';
import {
  createTestServerThread,
  createTestServerWorkStore,
} from '../test-support/server-work-store.js';
import { createTestStore } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { FileStorageAdmission } from './artifacts/file-admission.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import { ControlCoreJournalInputSchema } from './core-journal-codecs.js';
import type { OpeningGeneration } from './core-write-lifecycle.js';
import type { CoreWriteOriginalKey } from './core-write-original-key.js';
import { isCoreWriteWireCommandEnvelope } from './core-write-ports.js';
import { getCoreWriteTestSeams } from './core-write-test-seams.js';
import {
  host,
  inventory,
  physicalEpoch,
  receiptStoreId,
  targetId,
} from './core-write-witness-host.fixture.js';
import { journal, observe, within } from './core-write-witness-journal.fixture.js';
import { transport } from './core-write-witness-transport.fixture.js';
import { openCoreDb, serverStoragePath } from './db.js';
import { applyMigrations } from './migrate.js';

const objectId = '1'.repeat(64);
const imageDigest = `sha256:${'d'.repeat(64)}`;
const identity = {
  authoredArtifactId: 'ar_00000000-0000-7ce7-b2d8-9d02176fb5b5',
  authoredArtifactVersion: 1 as const,
  authoredContentDigest: `sha256:${'a'.repeat(64)}`,
  inputDigest: `sha256:${'b'.repeat(64)}`,
};
const sandbox = 'sbxi_01950000-0000-7000-8000-000000000303';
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

async function open(onBuildCommit?: () => Promise<void>) {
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
    settlePreparedImage: async (input) => {
      await settlePreparedNanoHostImage(f.core, nativeStorage, input);
      if (input.settlement.operation === 'image.build') await onBuildCommit?.();
    },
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

async function acquire(f: Fx, objectId = '1'.repeat(64)) {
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

// Address exactly the persisted deciding receipt in the missing-history fixtures.
function receiptKey({ kind, scope, key }: CoreWriteOriginalKey) {
  return `core-write.receipt:${JSON.stringify([kind, scope, key])}`;
}

function simpleImage(id = objectId) {
  return {
    id,
    kind: 'image',
    want: 'run',
    spec: { operation: 'acquire', imageReference: imageDigest },
  } as const;
}

it('DB01 B-P1 S2 mark-zero image without a journal step follows the same withdrawal decision', async () => {
  const f = await open();
  await f.exchange.upsertDesiredObject(targetId, simpleImage());
  expect(f.object(objectId)?.contactLevel).toBe(0);
  await f.exchange.withdrawImageObject(objectId, targetId);
  expect(f.object(objectId)).toMatchObject({ want: 'forget', settledAt: expect.any(String) });
});

it('DB02 B-P1 S9 only the heartbeat sequence changed', async () => {
  const f = await open();
  const snapshot = () =>
    f.core.sqlite
      .prepare(
        'SELECT revision,last_sync_seq AS seq,(SELECT count(*) FROM idempotency_requests) AS receipts FROM host_desired_revisions WHERE target_id=?'
      )
      .get(targetId);
  await f.sync(1, 0);
  const before = snapshot();
  expect(before).toMatchObject({ seq: 1 });
  await f.sync(2, 0);
  expect(snapshot()).toEqual(before);
});

it('DB03 B-P2 B-P3 S5 withdrawing B cannot cancel the exposed step of A', async () => {
  const f = await open();
  const a = await acquire(f);
  await a.send();
  await f.sync(1, 0);
  const ref = f.object(objectId)?.settlementMeta?.originalExecutionRef;
  expect(ref).toMatchObject({ stepId: expect.any(String) });
  expect(f.object(objectId)?.contactLevel).toBe(1);
  const sibling = '2'.repeat(64);
  await f.exchange.upsertDesiredObject(targetId, simpleImage(sibling));
  await observe(
    f.exchange.advanceDesiredWant(targetId, sibling, 'run', { originalExecutionRef: ref })
  );
  await observe(f.exchange.withdrawImageObject(sibling, targetId));
  expect(f.object(objectId)?.want).toBe('run');
  expect(a.steps()).toMatchObject([{ state: 'intent' }]);
});

it('DB04 B-P3 W4 abort at bridge.close readback prevents the withdrawal', async () => {
  const f = await open();
  await f.exchange.admitSandboxObject({ spec: makeSandboxSpec(sandbox, '2'.repeat(64)) });
  const caller = new AbortController();
  const before = f.object(sandbox);
  expect(before?.want).toBe('run');
  const reader = f.storage.v2!.client.reader;
  const read = reader.readSnapshot.bind(reader);
  const hook = vi.spyOn(reader, 'readSnapshot').mockImplementationOnce(async (request, signal) => {
    const value = await read(request, signal);
    caller.abort();
    return value;
  });
  const result = await observe(
    f.exchange.closeSandboxBridge({
      incarnationId: sandbox,
      sandboxId: sandbox,
      signal: caller.signal,
    })
  ).finally(() => hook.mockRestore());
  expect(caller.signal.aborted).toBe(true);
  expect(result.ok).toBe(false);
  expect(f.object(sandbox)).toEqual(before);
});

it('DB05 B-P4 a different upsert cannot commit under the original Run receipt', async () => {
  const f = await open();
  const wire = journal(f).observePosts();
  const object = {
    kind: 'sandbox',
    id: sandbox,
    want: 'run',
    spec: makeSandboxSpec(sandbox, '2'.repeat(64)),
  } as const;
  await f.exchange.upsertDesiredObject(targetId, object, { stopMode: 'live' });
  const before = f.object(sandbox);
  const result = await observe(
    f.exchange.upsertDesiredObject(targetId, object, { stopMode: 'idle' })
  );
  const [one, two] = wire.posted(sandbox);
  if (!two && !result.ok) {
    expect(f.object(sandbox)).toEqual(before);
    return;
  }
  expect(one?.originalKey).toEqual(two?.originalKey);
  expect(one?.inputDigest).not.toBe(two?.inputDigest);
  expect.soft(result.ok).toBe(false);
  expect(f.object(sandbox)).toEqual(before);
});

it('DB06 B-P4 W8 Sync coordinates plus an unrelated digest cannot prove commit without the receipt', async () => {
  const f = await open();
  const wire = journal(f).observePosts();
  const kill = getCoreWriteTestSeams().armKillAfterCommitBeforeReply({
    databaseKey: opening(f.core).databaseKey,
    operation: 'core-journal',
  });
  const pending = observe(f.sync(1, 0));
  try {
    const { originalKey } = await within(kill.killed);
    await within(pending);
    const [post] = wire.posted(originalKey.key);
    await vi.waitFor(() => expect(wire.writer(originalKey.key).threadId).toBe(-1));
    await waitForRestart();
    const read = (inputDigest: string) =>
      getControlStoreWorkerClient().reconciler.readbackByOriginalKey({
        databaseKey: opening(f.core).databaseKey,
        originalKey,
        inputDigest,
      });
    expect((await read(post!.inputDigest)).kind).toBe('committed');
    const other = post!.inputDigest.replace(/[a-f0-9]$/, (c) => (c === 'a' ? 'b' : 'a'));
    expect((await read(other)).kind).toBe('input-conflict');
    // D23 missing-history variant. Leave the real Sync digest intact, remove only the deciding receipt.
    expect(
      f.core.sqlite
        .prepare('DELETE FROM idempotency_requests WHERE request_key=?')
        .run(receiptKey(originalKey)).changes
    ).toBe(1);
    expect((await read(other)).kind).toBe('still-unknown');
  } finally {
    kill.disarm();
    await pending;
  }
}, 20000);

it('DB07 B-P5 S8 a pending Core build is insufficient proof of Native completion', async () => {
  const f = await open();
  const admitted = await build(f);
  mutateAdmittedTestNanoHost(f.core, (db) =>
    db.exec(
      "CREATE TRIGGER stop_image BEFORE INSERT ON worker_image_settlements BEGIN SELECT RAISE(ABORT,'Native unavailable'); END"
    )
  );
  try {
    await expect(f.sync(1, admitted.revision, success({ digest: imageDigest }))).rejects.toThrow();
    expect(f.object(objectId)).toMatchObject({
      want: 'run',
      settlementMeta: {
        pendingNativeHandoff: {
          originalKey: objectId,
          resultDigest: imageDigest,
          handoffKind: 'image-prepared',
        },
      },
    });
    expect(f.receipt()).toBeNull();
    const result = await observe(f.sync(2, admitted.revision, success({ digest: imageDigest })));
    expect(f.receipt()).toBeNull();
    expect.soft(result.ok).toBe(false);
    expect(f.object(objectId)?.want).toBe('run');
  } finally {
    mutateAdmittedTestNanoHost(f.core, (db) => db.exec('DROP TRIGGER stop_image'));
  }
  await f.sync(3, admitted.revision, success({ digest: imageDigest }));
  expect(f.receipt()).toMatchObject({ outcome: { kind: 'success', imageDigest } });
  expect(f.object(objectId)?.want).toBe('forget');
});

it('DB08 B-P5 a durable waiter receives the committed mark-zero cancellation without a Host report', async () => {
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
  try {
    await f.exchange.withdrawImageObject(objectId, targetId);
    expect(a.steps()).toMatchObject([{ state: 'cancelled' }]);
    expect(f.object(objectId)).toMatchObject({ want: 'forget', lastStatus: null });
    expect(await Promise.race([waiter, delay(500, 'waiting')])).toMatchObject({ ok: false });
  } finally {
    caller.abort();
    await waiter;
  }
});

it('DB09 B-P6 Turn must honor the V2 Ready barrier when optional top-level barrier is absent', async () => {
  const f = await open();
  // A forwarded owner, as in the transport fixture. The admitted V2 binding is unchanged.
  const storage = { ...f.storage, owner: { ...f.storage.owner }, publicationBarrier: undefined };
  const barrier = storage.v2!.publicationBarrier;
  const token = barrier.beginPublication(targetId, 'delta-ready', 'ready-committing');
  const waiting = observe(waitForNanoHostTargetPublicationHelper(storage));
  try {
    expect(await Promise.race([waiting, delay(100, 'waiting')])).toBe('waiting');
  } finally {
    barrier.completePublication(token, 1);
    await waiting;
  }
});

it('DB10 B-P1 S2 matching never_started after applied withdrawal closes the bound acquisition', async () => {
  const f = await open();
  const a = await acquire(f);
  await a.send();
  await f.sync(1, 0);
  const rev = await f.exchange.withdrawImageObject(objectId, targetId);
  expect(f.object(objectId)).toMatchObject({
    want: 'absent',
    contactLevel: 1,
    desiredRevision: rev,
    originEpochId: physicalEpoch,
  });
  await f.sync(2, rev, {
    id: objectId,
    kind: 'image',
    phase: 'absent',
    proof: { kind: 'never_started' },
  });
  expect.soft(a.steps()).toMatchObject([{ state: 'cancelled' }]);
  expect(f.object(objectId)?.want).toBe('forget');
});

it('DB11 B-P5 mutating a public observation cannot change an already committed waiter answer', async () => {
  const f = await open();
  await f.exchange.upsertDesiredObject(targetId, simpleImage());
  await f.sync(1, 1, success({ digest: imageDigest }));
  const cached = await f.exchange.readDesiredObject(targetId, objectId);
  expect(cached?.lastStatus?.phase).toBe('succeeded');
  const other = `sha256:${'a'.repeat(64)}`;
  if (cached?.lastStatus?.phase === 'succeeded')
    Reflect.set(cached.lastStatus.result, 'digest', other);
  expect(f.object(objectId)?.lastStatus).toMatchObject({ result: { digest: imageDigest } });
  expect(
    await f.exchange.waitForImageObject({ objectId, targetId, requireDurableSettlement: true })
  ).toMatchObject({ digest: imageDigest });
});
async function allocationRequest() {
  const f = await open();
  return { f, ...(await allocationData(f.core)) };
}
async function allocationData(core: Fx['core']) {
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
  return { spec, sandboxId, step };
}
async function allocation() {
  const { f, spec, sandboxId, step } = await allocationRequest();
  await f.exchange.admitSandboxObject({ spec });
  expect(step()).toEqual({ phase: 'open', state: 'intent' });
  expect(f.object(sandboxId)).toMatchObject({ want: 'run', contactLevel: 0 });
  return { f, spec, sandboxId, step };
}

function target(f: Fx) {
  return {
    targetId,
    identityId: targetId,
    deploymentId: f.deploymentId,
    physicalEpoch,
    connectionGeneration: 1,
  };
}

it('DB12 B-P1 B-P2 a standalone image result cannot settle a step independently of its object', async () => {
  const f = await open();
  const a = await acquire(f);
  await a.send();
  await f.sync(1, 0);
  const meta = f.object(objectId)!.settlementMeta!;
  const ref = meta.originalExecutionRef as { stepId: string; executionId: string };
  const result = await observe(
    publishCoreJournal(f.core, {
      kind: 'image-result',
      ref: {
        execution: { owner: { kind: 'server' }, executionId: ref.executionId },
        stepId: ref.stepId,
      },
      target: target(f),
      settlement: {
        ...identity,
        inputDigest: String(meta.inputDigest),
        operation: 'image.acquire',
        requestId: objectId,
        outcome: { kind: 'success', imageDigest },
      },
    })
  );
  if (!result.ok) {
    expect(a.steps()).toMatchObject([{ state: 'intent' }]);
    return;
  }
  expect(a.steps()).toMatchObject([{ state: 'completed' }]);
  expect(f.object(objectId)).toMatchObject({
    settledAt: expect.any(String),
    settlementMeta: {
      pendingNativeHandoff: { originalKey: objectId, resultDigest: imageDigest },
    },
  });
});

it('DB13 B-P1 S2 S10 a valid never_started proof cancels an exposed allocation', async () => {
  const { f, sandboxId, step } = await allocation();
  await f.sync(1, 0);
  const rev = await f.exchange.advanceDesiredWant(targetId, sandboxId, 'absent');
  expect(step()).toEqual({ phase: 'open', state: 'intent' });
  await f.sync(2, rev, {
    id: sandboxId,
    kind: 'sandbox',
    phase: 'absent',
    proof: { kind: 'never_started' },
  });
  expect(f.object(sandboxId)?.want).toBe('forget');
  expect(step()).toEqual({ phase: 'closed', state: 'cancelled' });
});

it('DB14 B-P5 S8 Native build settlement requires a committed Core result', async () => {
  const f = await open();
  await build(f);
  expect(f.object(objectId)).toMatchObject({ want: 'run', lastStatus: null, settledAt: null });
  expect(f.receipt()).toBeNull();
  await observe(
    settlePreparedNanoHostImage(
      f.core,
      { state: 'ready', value: f.storage },
      {
        target: target(f),
        settlement: {
          ...identity,
          operation: 'image.build',
          requestId: objectId,
          outcome: { kind: 'success', imageDigest },
        },
      }
    )
  );
  expect(f.object(objectId)?.settledAt).toBeNull();
  expect(f.receipt()).toBeNull();
});

it('DB15 B-P2 a terminal Sandbox failure cannot turn into Running while residue is present', async () => {
  const f = await open();
  const { revision } = await f.exchange.admitSandboxObject({
    spec: makeSandboxSpec(sandbox, '2'.repeat(64)),
  });
  const first = await f.sync(1, revision, {
    id: sandbox,
    kind: 'sandbox',
    phase: 'failed',
    cause: 'create_failed',
    residue: 'present',
    attempt: 1,
  });
  expect(f.object(sandbox)?.lastStatus?.phase).toBe('failed');
  await observe(
    f.sync(2, first.revision, {
      id: sandbox,
      kind: 'sandbox',
      phase: 'running',
      attempt: 1,
      facts: { bridgeOpen: true, outcomeDigest: imageDigest },
    })
  );
  expect(f.object(sandbox)).toMatchObject({
    want: 'absent',
    settledAt: expect.any(String),
    lastStatus: { phase: 'failed' },
  });
});

it('DB16 B-P3 D05 an admitted Turn allocation always has a journal obligation', async () => {
  const { f, spec, sandboxId, step } = await allocationRequest();
  const result = await observe(f.exchange.admitSandboxObject({ spec }));
  if (!result.ok) {
    expect(f.object(sandboxId)).toBeNull();
    return;
  }
  expect(f.object(sandboxId)?.want).toBe('run');
  expect(step()).toEqual({ phase: 'open', state: 'intent' });
});

it('DB17 B-P4 same original advance and same input replay without the live connection', async () => {
  const f = await open();
  await f.exchange.admitSandboxObject({ spec: makeSandboxSpec(sandbox, '2'.repeat(64)) });
  await f.sync(1, 0);
  const port = vi.spyOn(Worker.prototype, 'postMessage');
  try {
    await f.exchange.advanceDesiredWant(targetId, sandbox, 'absent', { stopMode: 'live' });
    const [post] = port.mock.calls
      .map(([msg]) => msg)
      .filter(isCoreWriteWireCommandEnvelope)
      .filter((m) => m.operation === 'core-journal');
    expect(post!.expectedTenure).toMatchObject({ targetId, physicalEpoch });
    const input = ControlCoreJournalInputSchema.parse(post!.command.input);
    const context = post!.command.context;
    if (
      !context ||
      typeof context !== 'object' ||
      !('observedAt' in context) ||
      typeof context.observedAt !== 'string'
    )
      throw new Error('Missing original observation time');
    const { observedAt } = context;
    const replay = (tenure: NonNullable<typeof post>['expectedTenure']) =>
      publishCoreJournal(
        f.core,
        input,
        { originalKey: post!.originalKey, expectedTenure: tenure },
        { observedAt }
      );
    await replay(post!.expectedTenure);
    const before = f.object(sandbox);
    const again = await observe(replay(null));
    const messages = port.mock.calls
      .map(([msg]) => msg)
      .filter(isCoreWriteWireCommandEnvelope)
      .filter((m) => m.originalKey.key === post!.originalKey.key);
    expect(messages.at(-1)?.command).toEqual(post!.command);
    expect.soft(messages.at(-1)?.inputDigest).toEqual(post!.inputDigest);
    expect.soft(again.ok).toBe(true);
    expect(f.object(sandbox)).toEqual(before);
  } finally {
    port.mockRestore();
  }
});

it('DB18 B-P5 W6 an ordinary empty Sync must not query Native RuntimeTarget on Main', async () => {
  const f = await open();
  const sql = vi.spyOn(Database.prototype, 'prepare');
  try {
    await f.sync(1, 0);
    const reads = sql.mock.calls
      .map(([stmt]) => stmt)
      .filter((stmt) => /SELECT[\s\S]*nanohost_runtime_targets/i.test(stmt));
    expect(reads).toEqual([]);
  } finally {
    sql.mockRestore();
  }
});

it('DB19 B-P4 retry of one withdrawal after rollback must not get a new process-counter key', async () => {
  const f = await open();
  await f.exchange.upsertDesiredObject(targetId, simpleImage());
  await f.sync(1, 0);
  const port = vi.spyOn(Worker.prototype, 'postMessage');
  try {
    const send = () => f.exchange.withdrawImageObject(objectId, targetId);
    f.core.sqlite.exec(
      "CREATE TRIGGER abort_withdraw BEFORE UPDATE OF want ON host_desired_objects BEGIN SELECT RAISE(ABORT,'withdraw rollback'); END"
    );
    try {
      await expect(send()).rejects.toThrow();
    } finally {
      f.core.sqlite.exec('DROP TRIGGER abort_withdraw');
    }
    expect(f.object(objectId)?.want).toBe('run');
    await send();
    expect(f.object(objectId)?.want).toBe('absent');
    const posts = port.mock.calls
      .map(([msg]) => msg)
      .filter(isCoreWriteWireCommandEnvelope)
      .filter((m) => m.operation === 'core-journal');
    expect(posts).toHaveLength(2);
    expect(posts[1]!.originalKey).toEqual(posts[0]!.originalKey);
  } finally {
    port.mockRestore();
  }
});

const lateSibling = '2'.repeat(64);
const buildReport = () => success({ digest: imageDigest });

async function syncDuringLateAdmission(firstRound = false) {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const f = await open(async () => {
    entered.resolve();
    await release.promise;
  });
  const a = await acquire(f, lateSibling);
  const admitted = await build(f);
  const initial = firstRound ? await f.sync(1, 0) : undefined;
  if (initial) {
    expect(initial.revision).toBe(admitted.revision);
    expect(initial.objects).toContainEqual(expect.objectContaining({ id: objectId, want: 'run' }));
  }
  const response = observe(f.sync(initial ? 2 : 1, admitted.revision, buildReport()));
  try {
    await within(entered.promise);
    await a.send();
    expect(f.object(lateSibling)?.contactLevel).toBe(0);
  } finally {
    release.resolve();
  }
  const result = await within(response);
  if (!result.ok) throw result.error;
  expect(f.receipt()).toMatchObject({ outcome: { kind: 'success', imageDigest } });
  return { f, a, initial, reply: result.value };
}

it('DB20 B-P1 B-P5 S1 a Run added during Native handoff may not be emitted at contact level zero', async () => {
  const { f, a, reply } = await syncDuringLateAdmission();
  expect.soft(reply.objects.some((o) => o.id === lateSibling)).toBe(false);
  if (reply.objects.some((o) => o.id === lateSibling && o.want === 'run')) {
    expect.soft(f.object(lateSibling)?.contactLevel).toBeGreaterThanOrEqual(1);
    await f.exchange.withdrawImageObject(lateSibling, targetId);
    expect.soft(a.steps()).toMatchObject([{ state: 'intent' }]);
    expect(f.object(lateSibling)?.want).toBe('absent');
  }
  expect(f.object(lateSibling)).toMatchObject({ want: 'run', contactLevel: 0 });
});

async function receiveSettlement(f: Fx, seq: number, revision: number) {
  const next = await f.sync(seq, revision, buildReport());
  expect(next.revision).toBeGreaterThan(revision);
  expect(next.objects).toContainEqual(expect.objectContaining({ id: objectId, want: 'forget' }));
  expect(next.objects).toContainEqual(expect.objectContaining({ id: lateSibling, want: 'run' }));
  expect(f.object(lateSibling)?.contactLevel).toBeGreaterThanOrEqual(1);
  return next;
}

it('DB20b the next Sync can acknowledge the exact desired set served after a late admission', async () => {
  const { f, reply } = await syncDuringLateAdmission();
  expect(reply.objects.some((o) => o.id === lateSibling)).toBe(false);
  await receiveSettlement(f, 2, reply.revision);
});

it('DB20c equal revisions have identical canonical bytes before the third Sync delivers settlement', async () => {
  const { f, initial, reply } = await syncDuringLateAdmission(true);
  // HostKernel::handle_desired rejects different canonical bytes at the same revision.
  expect(reply.revision).toBe(initial!.revision);
  expect(canonicalJsonText(reply)).toBe(canonicalJsonText(initial!));
  expect(f.object(lateSibling)?.contactLevel).toBe(0);
  await receiveSettlement(f, 3, reply.revision);
});

it('DB20d replaying the exact cursor after settlement returns the same reply bytes', async () => {
  const f = await open();
  const { revision } = await build(f);
  const send = () => f.sync(1, revision, buildReport());
  const first = await send();
  const settled = f.object(objectId);
  expect(settled).toMatchObject({ want: 'forget' });
  expect(settled!.desiredRevision).toBeGreaterThan(revision);
  const replay = await send();
  expect(canonicalJsonText(replay)).toBe(canonicalJsonText(first));
  expect(JSON.stringify(replay)).toBe(JSON.stringify(first));
  expect(first.revision).toBe(revision);
  expect(first.objects).toContainEqual(expect.objectContaining({ id: objectId, want: 'run' }));
  expect(f.object(objectId)).toEqual(settled);
});

it('DB20e the settlement commit wakes the next Sync without a periodic tick or another admission', async () => {
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const f = await open(async () => {
    entered.resolve();
    await resume.promise;
  });
  const { revision } = await build(f);
  const initial = await f.sync(1, 0);
  expect(initial.revision).toBe(revision);
  const response = observe(f.sync(2, revision, buildReport()));
  const abort = new AbortController();
  onTestFinished(() => abort.abort());
  const armed = Promise.withResolvers<void>();
  const notices: number[] = [];
  let reads = 0;
  try {
    await within(entered.promise);
    // Hold the Native ACK until the public waiter has read both sides of its subscription.
    const wake = f.exchange.waitForObjectStatus(
      targetId,
      objectId,
      (_status, record) => {
        if (record.want === 'forget') {
          notices.push(record.desiredRevision);
          return true;
        }
        if (++reads === 2) armed.resolve();
        return false;
      },
      abort.signal
    );
    const next = observe(
      Promise.all([wake, response]).then(([, result]) => {
        if (!result.ok) throw result.error;
        return f.sync(3, result.value.revision, buildReport());
      })
    );
    await within(armed.promise);
    expect(notices).toEqual([]);
    resume.resolve();
    const result = await response;
    if (!result.ok) throw result.error;
    expect(notices).toHaveLength(1);
    expect(notices[0]).toBeGreaterThan(revision);
    const following = await next;
    if (!following.ok) throw following.error;
    expect(following.value.revision).toBe(notices[0]);
    expect(following.value.objects).toContainEqual(
      expect.objectContaining({ id: objectId, want: 'forget' })
    );
    expect(canonicalJsonText(result.value)).toBe(canonicalJsonText(initial));
  } finally {
    resume.resolve();
    abort.abort();
    await response;
  }
});

it('DB20f reporting the third revision without its sibling still gives a whole-Sync 409', async () => {
  const { f, reply } = await syncDuringLateAdmission(true);
  const third = await receiveSettlement(f, 3, reply.revision);
  const before = f.object(lateSibling);
  await expect(f.sync(4, third.revision)).rejects.toMatchObject({
    status: 409,
    code: 'nanohost_object_protocol_fault',
  });
  expect(f.object(lateSibling)).toEqual(before);
});

it('DB21 B-P3 a missing original connection cannot become a synthetic live Run binding', async () => {
  const f = await host();
  const readiness = {
    targetId,
    identityId: targetId,
    deploymentId: f.deploymentId,
    physicalEpoch,
    receiptStoreId,
    connectionGeneration: 1,
    nativeStorage: f.storage,
  };
  const exchange = f.exchangeFor(f.connection, readiness);
  const wire = journal(f).observePosts();
  await observe(exchange.upsertDesiredObject(targetId, simpleImage()));
  const [post] = wire.posted(objectId);
  expect.soft(post?.expectedTenure?.connectionId).not.toBe([targetId, physicalEpoch, 1].join(':'));
  expect(f.object(objectId)).toBeNull();
});

it('DB22 B-P4 W8 the spec digest cannot prove a different upsert under missing receipt history', async () => {
  const f = await open();
  const wire = journal(f).observePosts();
  f.core.sqlite.exec(
    "CREATE TRIGGER abort_object BEFORE INSERT ON host_desired_objects BEGIN SELECT RAISE(ABORT,'admission rollback'); END"
  );
  try {
    await expect(
      f.exchange.upsertDesiredObject(targetId, simpleImage(), {
        ...identity,
        operation: 'image.acquire',
      })
    ).rejects.toThrow();
  } finally {
    f.core.sqlite.exec('DROP TRIGGER abort_object');
  }
  expect(f.object(objectId)).toBeNull();
  const [aborted] = wire.posted(objectId);
  expect(aborted).toBeDefined();
  const kill = getCoreWriteTestSeams().armKillAfterCommitBeforeReply({
    databaseKey: opening(f.core).databaseKey,
    operation: 'core-journal',
  });
  const pending = observe(f.exchange.upsertDesiredObject(targetId, simpleImage()));
  try {
    const { originalKey } = await within(kill.killed);
    await within(pending);
    await vi.waitFor(() => expect(wire.writer(originalKey.key).threadId).toBe(-1));
    await waitForRestart();
    expect(f.object(objectId)?.want).toBe('run');
    expect(wire.posted(objectId)).toHaveLength(2);
    const read = (inputDigest: string) =>
      getControlStoreWorkerClient().reconciler.readbackByOriginalKey({
        databaseKey: opening(f.core).databaseKey,
        originalKey,
        inputDigest,
      });
    expect((await read(aborted!.inputDigest)).kind).toBe('input-conflict');
    expect(
      f.core.sqlite
        .prepare('DELETE FROM idempotency_requests WHERE request_key=?')
        .run(receiptKey(originalKey)).changes
    ).toBe(1);
    expect((await read(aborted!.inputDigest)).kind).toBe('still-unknown');
  } finally {
    kill.disarm();
    await pending;
  }
}, 20000);

it('DB23 B-P3 D06 stop must not adopt the next Ready while checking retained proof', async () => {
  const f = await open();
  const spec = makeSandboxSpec(sandbox, '2'.repeat(64));
  await f.exchange.admitSandboxObject({ spec });
  await f.sync(1, 0);
  const reader = f.storage.v2!.client.reader;
  const read = reader.readSnapshot.bind(reader);
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const hook = vi.spyOn(reader, 'readSnapshot').mockImplementationOnce(async (request, signal) => {
    const result = await read(request, signal);
    entered.resolve();
    await resume.promise;
    return result;
  });
  const caller = new AbortController();
  const port = vi.spyOn(Worker.prototype, 'postMessage');
  const stopped = observe(
    f.exchange.stopSandboxObject({
      incarnationId: sandbox,
      sandboxId: sandbox,
      originPhysicalEpoch: physicalEpoch,
      deleteRequestId: spec.deleteRequestId,
      signal: caller.signal,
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
    expect(f.target()).toMatchObject({ ready: true, connectionGeneration: 2 });
    resume.resolve();
    await vi.waitFor(
      async () => {
        if (f.object(sandbox)?.want !== 'run') return;
        expect(await Promise.race([stopped, delay(30, 'waiting')])).not.toBe('waiting');
      },
      { timeout: 3000 }
    );
    const advances = port.mock.calls
      .map(([msg]) => msg)
      .filter(isCoreWriteWireCommandEnvelope)
      .filter((m) => m.originalKey.key.startsWith('advance-want:'));
    expect.soft(advances.map((m) => m.expectedTenure?.connectionGeneration)).not.toContain(2);
    expect(f.object(sandbox)?.want).toBe('run');
  } finally {
    hook.mockRestore();
    port.mockRestore();
    resume.resolve();
    caller.abort();
    await within(stopped);
  }
}, 15000);

it('DB24 B-P3 S5 allocation cannot create Run from a caller Epoch with no Native database', async () => {
  const root = mkdtempSync(join(tmpdir(), 'delta-epoch-'));
  const core = openCoreDb(root);
  onTestFinished(async () => {
    await shutdownControlStoreWorkerClient();
    core.sqlite.close();
    rmSync(root, { recursive: true, force: true });
  });
  applyMigrations(core);
  const { spec, sandboxId } = await allocationData(core);
  expect(existsSync(serverStoragePath(root, 'nanohost'))).toBe(false);
  await observe(
    publishCoreJournal(
      core,
      {
        kind: 'host-desired-objects',
        mutation: {
          kind: 'admit-sandbox-allocation',
          targetId,
          spec,
        },
      },
      { originalKey: { kind: 'host-desired-object', scope: targetId, key: sandboxId } }
    )
  );
  expect(
    core.sqlite
      .prepare('SELECT want,origin_epoch_id FROM host_desired_objects WHERE object_id=?')
      .get(sandboxId)
  ).toBeUndefined();
});
