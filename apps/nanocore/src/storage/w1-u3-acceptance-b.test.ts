// openkit-test-platform: posix

import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { connect as connectHttp2, createServer as createHttp2Server } from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { getRequestListener } from '@hono/node-server';
import { allocateEntityId } from '@openkit/protocol';
import { HostObjectInventorySchema, type HostSandboxObjectSpec } from '@openkit/worker-protocol';
import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { expect, it, onTestFinished, vi } from 'vitest';
import { settlePreparedNanoHostImage } from '../app.js';
import type { AuthVariables } from '../auth/middleware.js';
import {
  createNanoHostTransportSessionAuthority,
  readNanoHostPhysicalConnectionContext,
} from '../auth/nanohost-transport-session.js';
import {
  createInMemoryRuntimeConfigSnapshot,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import { ProviderRegistry } from '../providers/registry.js';
import { publishCoreJournal } from '../runtime/core-journal-owner.js';
import {
  bindSchedulerExecutionAttemptSession,
  createSchedulerExecutionAttempt,
  finalizeSchedulerExecutionAttemptInput,
} from '../runtime/execution-attempt-records.js';
import {
  encodeExecutionJournalValue,
  executionJournalProcessWitness,
  readExecutionJournalInvocation,
} from '../runtime/execution-journal.js';
import {
  createNanoHostSessionDispatch,
  type NanoHostSessionDispatch,
  registerNanoHostSessionEffectRoutes,
} from '../runtime/nanohost-session-dispatch.js';
import { waitForNanoHostTargetPublicationHelper } from '../runtime/turn-nanohost-target-read.js';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import {
  currentAdmittedTestNanoHostStorage,
  mutateAdmittedTestNanoHost,
  readAdmittedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import {
  createTestAgentSetup,
  createTestGatewayConfig,
} from '../test-support/agent-environment.js';
import { createDemoStore, DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { testNanoHostReadiness } from '../test-support/nanohost-readiness.js';
import {
  admitTestNativeEnvironmentForRoot,
  recordTestNativeRuntimeTarget,
} from '../test-support/native-environment.js';
import {
  createNativeCommandTurn,
  createNativeTaskAdmissionFixture,
} from '../test-support/native-task-admission.js';
import { writeOpenCoreIdleDeleteIntent } from '../test-support/open-core-idle-delete.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import {
  postStockNanoHost,
  TEST_CREATE_RECEIPT_STORE_ID,
} from '../test-support/stock-nanohost-peer.js';
import { createTestStore } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import { readCoreImageAcquisitionRef } from './core-journal-native.js';
import { refuseIdleReceipt } from './core-write-idle-receipt.fixture.js';
import {
  type CoreWriteEntryObservation,
  observeCoreWriteEntry,
  readCoreWriteWorkerCounters,
} from './core-write-test-points.js';
import { getCoreWriteTestSeams, type PostCommitKillHandle } from './core-write-test-seams.js';
import {
  host,
  inventory,
  physicalEpoch,
  receiptStoreId,
  targetId,
} from './core-write-witness-host.fixture.js';
import { arm, journal, observe, within } from './core-write-witness-journal.fixture.js';
import { transport } from './core-write-witness-transport.fixture.js';
import { openCoreDb } from './db.js';
import { readDataRootLayoutMarker } from './fs-layout.js';
import { applyMigrations } from './migrate.js';
import { resolveTargetPublicationBarrier } from './nanohost-transport-owner.js';

function observeEntries() {
  const events: CoreWriteEntryObservation[] = [];
  onTestFinished(
    observeCoreWriteEntry((e) => {
      events.push(e);
    })
  );
  const posted = (id: string) =>
    events.filter(
      (e) => e.kind === 'post' && e.originalKey.key === id && e.originalKey.scope === targetId
    );
  return { events, posted };
}

import {
  acquire,
  build,
  identity,
  imageDigest,
  objectId,
  openImageSession as open,
  success,
} from '../test-support/core-write-witness-image.fixture.js';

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

type Fx = Awaited<ReturnType<typeof open>>;

function simpleImage(id = objectId) {
  return {
    id,
    kind: 'image',
    want: 'run',
    spec: { operation: 'acquire', imageReference: imageDigest },
  } as const;
}

/**
 * Seeds the durable scheduler lineage a Sandbox admission resolves against and returns
 * the spec carrying it, mirroring allocationData for a caller-chosen Sandbox id.
 */
async function sandboxLineageSpec(f: Fx, sandboxId: string, deleteRequestId: string) {
  const store = createTestStore({ dataRoot: f.core.dataRoot });
  const ownerUserId = ensureLocalUser(f.core);
  const { id: workspaceId } = await store.createWorkspace('Lineage');
  recordWorkspaceOwnerMembership({ coreDb: f.core, workspaceId, ownerUserId });
  const { id: threadId } = await store.createThread(workspaceId, 'Lineage');
  const admission = createSchedulerAdmissionEntry(f.core, {
    workspaceId,
    threadId,
    turnId: allocateEntityId('tu'),
    queueEntryId: `queue-${sandboxId}`,
    backendId: 'nanohost',
    triggerActor: { kind: 'user', id: ownerUserId },
    inputRef: {
      owner: { kind: 'workspace', workspaceId },
      inputId: `in_${sandboxId}`,
      digest: '1'.repeat(64),
    },
    requestedAgentId: 'agent_worker',
  });
  const { attemptId } = createSchedulerExecutionAttempt(f.core, {
    entry: admission,
    preparationInput: {},
  });
  bindSchedulerExecutionAttemptSession(f.core, {
    attemptId,
    launchId: 'launch_01950000-0000-7000-8000-000000000015',
  });
  finalizeSchedulerExecutionAttemptInput(f.core, {
    attemptId,
    inputRef: 'pkg_ds',
    bindingRef: `bind-${sandboxId}`,
  });
  return {
    ...makeSandboxSpec(sandboxId, deleteRequestId),
    attemptId,
    leaseId: attemptId,
  };
}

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

it('RB09 WB5 retry replays the same Turn receipt without a Main allocation snapshot', async () => {
  const { f, spec, sandboxId, step } = await allocationRequest();
  const wire = observeEntries();
  const first = await f.dispatch.admitSandboxAllocation!({ spec });
  expect(step()).toEqual({ phase: 'open', state: 'intent' });
  await delay(10);
  const client = f.storage.v2!.client;
  const spyNano = vi
    .spyOn(client, 'readNanoHostSnapshot')
    .mockRejectedValueOnce(new Error('snapshot unavailable'));
  const spyCore = vi
    .spyOn(client, 'readCoreSnapshotAtRoot')
    .mockRejectedValueOnce(new Error('snapshot unavailable'));
  try {
    const replay = await observe(f.exchange.admitSandboxObject({ spec }));
    const posts = wire.posted(sandboxId);
    expect(posts).toHaveLength(2);
    const [a, b] = posts;
    expect(a!.originalKey).toEqual(b!.originalKey);
    expect.soft(b!.inputDigest).toBe(a!.inputDigest);
    expect(spyNano).not.toHaveBeenCalled();
    expect(spyCore).not.toHaveBeenCalled();
    expect(replay).toEqual({ ok: true, value: first });
  } finally {
    spyNano.mockRestore();
    spyCore.mockRestore();
  }
});

it('RB10 WB5 identical upsert input can be retried at a later wall time', async () => {
  const f = await open();
  const wire = observeEntries();
  const send = () => f.exchange.upsertDesiredObject(targetId, simpleImage());
  const first = await send();
  await delay(10);
  const second = await observe(send());
  const [a, b] = wire.posted(objectId);
  expect(a).toBeDefined();
  if (b) {
    expect(a!.originalKey).toEqual(b.originalKey);
    expect.soft(b.inputDigest).toBe(a!.inputDigest);
  }
  expect(second).toEqual({ ok: true, value: first });
});

it('RB16 WB5 the public upsert reports input-conflict for different input on the same key', async () => {
  const f = await open();
  const wire = observeEntries();
  const object = {
    kind: 'sandbox',
    id: sandbox,
    want: 'run',
    spec: makeSandboxSpec(sandbox, '2'.repeat(64)),
  } as const;
  await f.exchange.upsertDesiredObject(targetId, object, { stopMode: 'live' });
  const second = await observe(
    f.exchange.upsertDesiredObject(targetId, object, { stopMode: 'idle' })
  );
  const [a, b] = wire.posted(sandbox);
  expect(a).toBeDefined();
  expect(b).toBeDefined();
  expect(a!.originalKey).toEqual(b!.originalKey);
  expect(a!.inputDigest).not.toBe(b!.inputDigest);
  expect(second.ok).toBe(false);
  if (!second.ok) {
    const error = second.error;
    const summary = [String(error), JSON.stringify(error)].join(' ');
    expect
      .soft(second)
      .not.toMatchObject({ ok: false, error: { outcome: { outcomeClass: 'unknown' } } });
    expect(summary).toMatch(/input[-_ ]?conflict/i);
  }
});

it('RB17 WB5 a journal advance with no advanceRequestId cannot use the admission receipt key', async () => {
  const f = await open();
  const wire = observeEntries();
  await f.exchange.upsertDesiredObject(targetId, simpleImage());
  await f.sync(1, 0);
  const before = f.object(objectId);
  const [a] = wire.posted(objectId);
  expect(a).toBeDefined();
  const connectionId = f.authority.connectionId?.(f.peer.physical);
  if (!connectionId) throw new Error('Missing authenticated connection');
  const applied = await observe(
    publishCoreJournal(
      f.core,
      {
        kind: 'host-desired-objects',
        // @ts-expect-error RB17 also sends this missing-ID input to the live journal.
        mutation: {
          kind: 'advance-want',
          targetId,
          objectId,
          want: 'absent',
        },
      },
      {
        originalKey: a!.originalKey,
        expectedTenure: {
          targetId,
          identityId: targetId,
          deploymentId: f.deploymentId,
          connectionGeneration: 1,
          connectionId,
          physicalEpoch,
          receiptStoreId,
        },
      }
    )
  );
  const [, b] = wire.posted(objectId);
  expect(b).toBeDefined();
  expect(a!.inputDigest).not.toBe(b!.inputDigest);
  expect.soft(applied.ok).toBe(false);
  expect(f.object(objectId)).toEqual(before);
});

it('RB24 WB1 a no-op advance of an absent object produces no extra receipt', async () => {
  const f = await open();
  await f.sync(1, 0);
  const receipts = () =>
    f.core.sqlite
      .prepare('SELECT request_key FROM idempotency_requests ORDER BY request_key')
      .pluck()
      .all();
  const counters = growthCounters(f);
  const initial = counters();
  const before = receipts();
  expect(f.object(objectId)).toBeNull();
  await observe(f.exchange.advanceDesiredWant(targetId, objectId, 'absent'));
  expect(f.object(objectId)).toBeNull();
  expect(receipts()).toEqual(before);
  expect(counters()).toEqual(initial);
  await verifyGrowthControl(f);
});

function admittedReadinessTarget<Target extends { readonly coreDb: ReturnType<typeof openCoreDb> }>(
  target: Target
) {
  const nativeStorage = currentAdmittedTestNanoHostStorage(target.coreDb);
  return nativeStorage ? { ...target, nativeStorage } : target;
}

// Same H2, stock transport and actual Turn entry as the S10 lost ACK witness.
it('RB26 WB5 lost Turn allocation ACK must query W8 with the deciding input digest', async () => {
  const root = mkdtempSync(join(tmpdir(), 'resident-replacement-'));
  const coreDb = openCoreDb(root);
  let h2client: ReturnType<typeof connectHttp2> | undefined;

  const authority = createNanoHostTransportSessionAuthority();
  const connected = Promise.withResolvers<object>();
  let effectListener: ReturnType<typeof getRequestListener> | undefined;
  const server = createHttp2Server((request, response) => {
    if (request.url !== '/' && effectListener) {
      void effectListener(request, response);
      return;
    }
    const physical = readNanoHostPhysicalConnectionContext(request);
    if (!physical) connected.reject(new Error('Actual native H2 identity is unavailable.'));
    else connected.resolve(physical);
    response.writeHead(204).end();
  });
  const stockTransport = (dispatch: NanoHostSessionDispatch) => {
    const app = new Hono<{ Variables: AuthVariables }>();
    registerNanoHostSessionEffectRoutes({ app, dispatch });
    effectListener = getRequestListener(app.fetch);
    return {
      dispatch,
      post: (path: string, body: Readonly<Record<string, unknown>>) =>
        postStockNanoHost(h2client!, path, body),
    };
  };
  const readyStock = async (dispatch: NanoHostSessionDispatch) => {
    const target = await recordTestNativeRuntimeTarget(coreDb);
    if (!h2client) {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('H2 fixture has no address.');
      h2client = connectHttp2(`http://127.0.0.1:${address.port}`);
      const stream = h2client.request({ ':method': 'POST', ':path': '/' });
      const ended = once(stream, 'end');
      stream.resume();
      stream.end();
      const physical = await connected.promise;
      await ended;
      authority.admit({
        identityId: target.identityId,
        connectionGeneration: target.connectionGeneration,
        physicalConnection: physical,
      });
    }
    const physical = await connected.promise;
    if (!dispatch.readiness) throw new Error('Actual dispatcher readiness is unavailable.');
    await dispatch.readiness(
      physical,
      Buffer.from(
        JSON.stringify(
          testNanoHostReadiness(
            target.physicalEpoch!,
            target.connectionGeneration + 1,
            TEST_CREATE_RECEIPT_STORE_ID
          )
        )
      ),
      admittedReadinessTarget({
        coreDb,
        targetId: target.targetId,
        deploymentId: target.deploymentId,
        identityId: target.identityId,
      })
    );
    return { target, physical };
  };

  let native: Awaited<ReturnType<typeof createNativeTaskAdmissionFixture>> | undefined;
  try {
    applyMigrations(coreDb);
    const userId = ensureLocalUser(coreDb);
    const actor = { kind: 'user', id: userId } as const;
    const manifests = ['agent_original', 'agent_successor'].map(
      (agentId) =>
        createTestAgentSetup({
          agentId,
          // An Agent name alone no longer requires physical retirement under custody.
          imageRef: `sha256:${('a').repeat(64)}`,
          requiredCapabilities: ['trusted-worker-inference-relay'],
        }).manifest
    );
    for (const manifest of manifests) await admitTestNativeEnvironmentForRoot(coreDb, manifest);

    const workspaceId = DEMO_WORKSPACE_ID;
    const threadId = DEMO_THREAD_ID;
    const store = await createDemoStore({ dataRoot: root, knowledge: [] });
    await shutdownControlStoreWorkerClient();
    recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId: userId });
    const configuration = createInMemoryRuntimeConfigSnapshot({
      ...loadRuntimeConfig(root),
      dataRoot: root,
      agentManifests: manifests,
      gatewayConfig: createTestGatewayConfig(),
      providerRegistry: new ProviderRegistry([
        {
          id: 'agent-openrouter',
          displayName: 'Resident replacement fixture',
          kind: 'local',
          models: ['openai/gpt-5.2'],
        },
      ]),
    });
    const dispatch = createNanoHostSessionDispatch({ coreDb, sessionAuthority: authority });
    native = await createNativeTaskAdmissionFixture(coreDb, store, {
      readRuntimeConfig: () => configuration,
      stockCreateTransport: stockTransport(dispatch),
    });
    await readyStock(dispatch);

    const publish = async (label: string, agentId: string) => {
      const text = `Ordinary ${label} Turn in the same Thread.`;
      const requestId = testEntityId('tu', `resident-${label}-request`).slice(3);
      const { turn } = await createNativeCommandTurn(
        store,
        { requestId, agentId },
        workspaceId,
        threadId,
        text,
        actor,
        undefined,
        { status: 'pending', executorKind: 'worker' }
      );
      const entry = await createTestQueueEntry(coreDb, {
        backendId: 'nanohost',
        requestId,
        queueEntryId: `resident-${label}`,
        requestedAgentId: agentId,
        workspaceId,
        threadId,
        turnId: turn.id,
        text,
        triggerActor: actor,
      });
      return {
        entry,
        attemptId: testEntityId('attempt', `resident-${label}`),
        launchId: testEntityId('launch', `resident-${label}`),
      };
    };
    const first = await publish('original', manifests[0]!.id);

    const client = getControlStoreWorkerClient(),
      publishCore = client.coreJournal.bind(client);

    const { events } = observeEntries();
    let id: string | undefined;
    let loss: PostCommitKillHandle | undefined;
    const spy = vi.spyOn(client, 'coreJournal').mockImplementation(async (...args) => {
      const input = args[1];
      if (
        !id &&
        input.kind === 'host-desired-objects' &&
        input.mutation.kind === 'admit-sandbox-allocation'
      ) {
        id = input.mutation.spec.incarnationId;
        loss = arm((s) =>
          s.armKillAfterCommitBeforeReply({
            databaseKey: args[0],
            operation: 'core-journal',
            originalKey: args[2]?.originalKey,
          })
        );
      }
      return publishCore(...args);
    });
    try {
      await observe(native.admitTurn(first.entry, { ...first, candidateLaunchId: first.launchId }));
      expect(id).toBeDefined();
      if (!loss) throw new Error('no allocation was submitted');
      const ended = await within(loss.killed);
      expect(ended.originalKey.key).toBe(id);
      await getCoreWriteTestSeams().awaitWorkerExit(ended.hostIncarnation);
      const write = events.find((e) => e.kind === 'post' && e.originalKey.key === id);
      expect(write).toBeDefined();
      const reads = events.filter((e) => e.kind === 'readback' && e.originalKey.key === id);
      expect(reads).toHaveLength(1);
      const [recovery] = reads;
      expect(recovery?.originalKey).toEqual(write!.originalKey);
      expect(recovery?.inputDigest).toEqual(write!.inputDigest);
    } finally {
      loss?.disarm();
      spy.mockRestore();
    }
  } finally {
    h2client?.destroy();
    server.close();
    await native?.restore();
    await shutdownControlStoreWorkerClient();
    coreDb.sqlite.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);

const inspection = {
  operation: 'storage.inspect' as const,
  objectId,
  spec: { operation: 'inspect' as const, storageRef: 'wst_u4', attachmentGeneration: 1 },
};

it('RB07 WB4 an existing matching Run cannot admit a caller without connection identity', async () => {
  const f = await host();
  const spec = await sandboxLineageSpec(f, sandbox, '2'.repeat(64));
  await f.exchange.admitSandboxObject({ spec });
  const { connectionId: _, ...missing } = f.readiness;
  const other = f.exchangeFor({}, missing);
  const got = await observe(other.admitSandboxObject({ spec }));
  expect(got.ok).toBe(false);
});

it('RB08 WB4 an abort before the worker reads an existing Run must stop Start admission', async () => {
  const f = await open();
  const spec = await sandboxLineageSpec(f, sandbox, '2'.repeat(64));
  await f.exchange.admitSandboxObject({ spec });
  const caller = new AbortController();
  const pause = arm((s) => s.pauseWorkerAt('before-dequeue', journal(f).target(sandbox)));
  const pending = observe(f.exchange.admitSandboxObject({ spec, signal: caller.signal }));
  try {
    await within(pause.reached);
    caller.abort();
    pause.release();
    const got = await within(pending);
    expect(caller.signal.aborted).toBe(true);
    expect(got.ok).toBe(false);
  } finally {
    pause.release();
    pause.disarm();
    await pending;
  }
});

it('RB11 WB6 Turn must follow the admitted V2 barrier even on a wrapper with a top-level barrier', async () => {
  const f = await open();
  const owner = { ...f.storage.owner };
  const initial = resolveTargetPublicationBarrier({
    ...f.storage,
    owner,
    publicationBarrier: undefined,
    v2: undefined,
  });
  const storage = { ...f.storage, owner, publicationBarrier: initial };
  const active = storage.v2!.publicationBarrier;
  const token = active.beginPublication(targetId, 'ready-during-forward', 'ready-committing');
  const waiting = observe(waitForNanoHostTargetPublicationHelper(storage));
  try {
    expect(await Promise.race([waiting, delay(100, 'waiting')])).toBe('waiting');
  } finally {
    active.completePublication(token, 1);
    await waiting;
  }
});

it('RB21 WB4 advance-want Run cannot update Sandbox metadata without a live connection', async () => {
  const f = await host();
  await f.exchange.admitSandboxObject({
    spec: await sandboxLineageSpec(f, sandbox, '2'.repeat(64)),
  });
  const before = f.object(sandbox);
  expect(before?.want).toBe('run');
  const { connectionId: _, ...missing } = f.readiness;
  const other = f.exchangeFor({}, missing);
  await observe(other.advanceDesiredWant(targetId, sandbox, 'run', { stopMode: 'idle' }));
  expect(f.object(sandbox)).toEqual(before);
});

it('RB22 WB4 matching Storage Run requires an authenticated connection at admission', async () => {
  const f = await host();
  await f.exchange.admitStorageObject(inspection);
  const { connectionId: _, ...missing } = f.readiness;
  const other = f.exchangeFor({}, missing);
  expect((await observe(other.admitStorageObject(inspection))).ok).toBe(false);
});

it('RB29 WB4 transfer withdrawal cannot adopt the successor after a snapshot wait', async () => {
  const f = await open();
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
  await f.exchange.admitTransferObject({ operation: 'file.export', objectId, spec: exportSpec });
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
  const wire = observeEntries();
  const withdrawal = observe(f.exchange.withdrawTransferObject(objectId, targetId));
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
    await within(withdrawal);
    expect(hook).toHaveBeenCalled();
    const generations = wire.events.flatMap((e) =>
      e.kind === 'post' && e.originalKey.key.startsWith('advance-want:')
        ? [e.connectionGeneration]
        : []
    );
    expect(wire.events.some((e) => e.kind === 'post')).toBe(true);
    expect.soft(generations).not.toContain(2);
    expect(f.object(objectId)?.want).toBe('run');
  } finally {
    resume.resolve();
    await withdrawal;
    hook.mockRestore();
  }
}, 20000);

function growthCounters(f: Awaited<ReturnType<typeof open>>) {
  const databaseKey = journal(f).database;
  return () => readCoreWriteWorkerCounters(databaseKey);
}
async function verifyGrowthControl(f: Awaited<ReturnType<typeof open>>) {
  const counters = growthCounters(f);
  const before = counters();
  await f.exchange.upsertDesiredObject(targetId, simpleImage('9'.repeat(64)));
  const after = counters();
  expect(after.coreWrites).toBeGreaterThan(before.coreWrites);
  expect(after.receiptInserts).toBeGreaterThan(before.receiptInserts);
  expect(after.fullTransactions).toBeGreaterThan(before.fullTransactions);
}

it('unchanged heartbeat Sync adds no Core write, receipt or FULL transaction', async () => {
  const f = await open();
  await f.sync(1, 0);
  const counters = growthCounters(f);
  const before = counters();
  const receipts = () =>
    f.core.sqlite
      .prepare('SELECT request_key FROM idempotency_requests ORDER BY request_key')
      .pluck()
      .all();
  const prior = receipts();
  await f.sync(2, 0);
  expect(counters()).toEqual(before);
  expect(receipts()).toEqual(prior);

  // T25 changes only the worker's latest observation, even when the next Sync clears it.
  const untracked = {
    id: 'c25'.padEnd(64, '0'),
    kind: 'sandbox',
    phase: 'running',
    attempt: 1,
    facts: {},
  };
  await f.sync(3, 0, untracked);
  expect((await f.exchange.readHostCensus(targetId))?.untrackedObjects).toEqual([untracked]);
  expect(counters()).toEqual(before);
  expect(receipts()).toEqual(prior);
  await f.sync(4, 0);
  expect((await f.exchange.readHostCensus(targetId))?.untrackedObjects).toEqual([]);
  expect(counters()).toEqual(before);
  expect(receipts()).toEqual(prior);
  await verifyGrowthControl(f);
});

it('RB30 WB5 loss of a committed withdrawal receipt does not prove non-commit', async () => {
  const f = await open();
  await f.exchange.upsertDesiredObject(targetId, simpleImage());
  await f.sync(1, 0);
  const client = getControlStoreWorkerClient();
  const wire = journal(f).observePosts();
  const databaseKey = journal(f).database;
  const kill = arm((s) =>
    s.armKillAfterCommitBeforeReply({ databaseKey, operation: 'core-journal' })
  );
  const pending = observe(f.exchange.withdrawImageObject(objectId, targetId));
  try {
    const { originalKey, hostIncarnation } = await within(kill.killed);
    await within(pending);
    expect(wire.posted(originalKey.key)).toHaveLength(1);
    const [post] = wire.posted(originalKey.key);
    await getCoreWriteTestSeams().awaitWorkerExit(hostIncarnation);
    expect(wire.writer(originalKey.key).threadId).toBe(-1);
    await vi.waitFor(() => expect(client.reconciler.isHostIsolated(0)).toBe(false), {
      timeout: 5000,
    });
    const read = (inputDigest: string) =>
      client.reconciler.readbackByOriginalKey({ databaseKey, originalKey, inputDigest });
    expect((await read(post!.inputDigest)).kind).toBe('committed');
    const other = post!.inputDigest.replace(/[a-f0-9]$/, (c) => (c === 'a' ? 'b' : 'a'));
    expect((await read(other)).kind).toBe('input-conflict');
    expect(f.object(objectId)?.want).toBe('absent');
    expect(
      f.core.sqlite
        .prepare(
          "DELETE FROM idempotency_requests WHERE command_name='core-write.receipt' AND request_id=? AND input_hash=?"
        )
        .run(originalKey.key, post!.inputDigest).changes
    ).toBe(1);
    const missing = await read(post!.inputDigest);
    expect(missing.kind).toBe('still-unknown');
    expect(missing).toMatchObject({ reason: 'decided-without-receipt' });
  } finally {
    kill.disarm();
    await pending;
  }
}, 20000);

it('RB23 WB5 an existing Run under a different admission digest cannot prove a Turn allocation', async () => {
  const { f, spec, sandboxId, step } = await allocationRequest();
  const wire = journal(f).observePosts();
  await f.exchange.upsertDesiredObject(
    targetId,
    { kind: 'sandbox', id: sandboxId, want: 'run', spec },
    { stopMode: 'idle' }
  );
  expect(wire.posted(sandboxId)).toHaveLength(1);
  const [original] = wire.posted(sandboxId);
  expect(original!.command).toMatchObject({ input: { mutation: { kind: 'upsert' } } });
  expect(step()).toMatchObject({ state: 'intent' });
  const result = await observe(f.dispatch.admitSandboxAllocation!({ spec }));
  expect(result.ok).toBe(false);
});

function target(f: Fx) {
  return {
    targetId,
    identityId: targetId,
    deploymentId: f.deploymentId,
    physicalEpoch,
    connectionGeneration: 1,
  };
}

it('RB04 WB3 no Native build success when the Core decision is missing entirely', async () => {
  const f = await open();
  expect(f.object(objectId)).toBeNull();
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
  expect(await f.receipt()).toBeNull();
});

async function pending(f: Fx) {
  const admitted = await build(f);
  await mutateAdmittedTestNanoHost(f.core, (db) =>
    db.exec(
      "CREATE TRIGGER stop_image BEFORE INSERT ON worker_image_settlements BEGIN SELECT RAISE(ABORT,'Native unavailable'); END"
    )
  );
  try {
    await expect(f.sync(1, admitted.revision, success({ digest: imageDigest }))).rejects.toThrow();
  } finally {
    await mutateAdmittedTestNanoHost(f.core, (db) => db.exec('DROP TRIGGER stop_image'));
  }
  expect(f.object(objectId)?.settlementMeta?.pendingNativeHandoff).toMatchObject({
    resultDigest: imageDigest,
  });
  expect(await f.receipt()).toBeNull();
}

it('RB05 WB3 the right digest cannot bind a different prepared build input', async () => {
  const f = await open();
  await pending(f);
  await observe(
    settlePreparedNanoHostImage(
      f.core,
      { state: 'ready', value: f.storage },
      {
        target: target(f),
        settlement: {
          ...identity,
          inputDigest: `sha256:${'f'.repeat(64)}`,
          operation: 'image.build',
          requestId: objectId,
          outcome: { kind: 'success', imageDigest },
        },
      }
    )
  );
  expect(await f.receipt()).toBeNull();
});

it('RB18 WB3 complete-handoff must match the pending build input as well as the output', async () => {
  let before: ReturnType<Fx['object']> | undefined;
  let attempts = 0;
  const f = await open(async (input): Promise<void> => {
    attempts++;
    if (attempts > 1) return;
    before = f.object(objectId);
    expect(before?.settlementMeta?.pendingNativeHandoff).toMatchObject({
      originalKey: objectId,
      resultDigest: imageDigest,
    });
    // At the real delivery boundary substitute only the prepared input.
    await settlePreparedNanoHostImage(
      f.core,
      { state: 'ready', value: f.storage },
      {
        ...input,
        settlement: { ...input.settlement, inputDigest: 'sha256:' + 'f'.repeat(64) },
      }
    );
    expect.fail('Native accepted a different prepared input');
  });
  const admitted = await build(f);
  const status = success({ digest: imageDigest });
  const done = await observe(f.sync(1, admitted.revision, status));
  expect(attempts).toBe(1);
  expect(before).toBeDefined();
  expect.soft(done.ok).toBe(false);
  expect(await f.receipt()).toBeNull();
  expect.soft(f.object(objectId)?.want).not.toBe('forget');
  expect(f.object(objectId)).toEqual(before);
  await f.sync(2, admitted.revision, status);
  expect(attempts).toBeGreaterThan(1);
  expect(await f.receipt()).toMatchObject({ outcome: { kind: 'success', imageDigest } });
  expect(f.object(objectId)?.want).toBe('forget');
}, 15000);

async function refusedStop() {
  const f = await host();
  const exchange = f.exchange;
  const deleteRequestId = 'a'.repeat(64);
  const attemptId = 'attempt_01950000-0000-7000-8000-000000000301';
  const spec = { ...makeSandboxSpec(sandbox, deleteRequestId), attemptId, leaseId: attemptId };
  const intent = await writeOpenCoreIdleDeleteIntent(f.core, {
    ...spec,
    targetId,
    deploymentId: readDataRootLayoutMarker(f.core.dataRoot).deploymentId,
    physicalEpoch,
  });
  const rev = await exchange.upsertDesiredObject(targetId, {
    kind: 'sandbox',
    id: sandbox,
    want: 'absent',
    spec,
  });
  const proof = {
    kind: 'exact_stop',
    incarnationId: sandbox,
    sandboxId: sandbox,
    originPhysicalEpoch: physicalEpoch,
    observingPhysicalEpoch: physicalEpoch,
    writerObservation: {},
  };
  const frame = (seq: number) =>
    Buffer.from(
      JSON.stringify({
        ...JSON.parse(inventory(seq).toString()),
        appliedRevision: rev,
        objects: [{ kind: 'sandbox', id: sandbox, phase: 'absent', proof }],
      })
    );
  const refusal = refuseIdleReceipt(f.core, deleteRequestId);
  await refusal.reject(exchange.exchange(f.connection, frame(1)));
  expect(f.renew).not.toHaveBeenCalled();
  expect(refusal.attempts()).toBe(1);
  refusal.pending();
  const before = f.object(sandbox);
  expect(before?.settlementMeta?.pendingNativeHandoff).toMatchObject({
    handoffKind: 'sandbox-runtime',
    originalKey: deleteRequestId,
  });
  const outbox = () =>
    f.core.sqlite
      .prepare(
        "SELECT state,completed_at FROM host_native_handoff_outbox WHERE target_id=? AND object_id=? AND handoff_kind='sandbox-runtime' AND original_key=?"
      )
      .get(targetId, sandbox, deleteRequestId);
  expect(outbox()).toEqual({ state: 'pending', completed_at: null });
  return { f, intent, exchange, frame, before, outbox, refusal, deleteRequestId };
}

it('RB19 WB3 a refused external stop receipt cannot be completed by replaying the pending tuple', async () => {
  const { f, exchange, frame, before, outbox, refusal } = await refusedStop();
  await refusal.reject(exchange.exchange(f.connection, frame(1)));
  expect(f.renew).not.toHaveBeenCalled();
  expect.soft(f.object(sandbox)?.settlementMeta?.completedNativeHandoff).toBeUndefined();
  expect(f.object(sandbox)).toEqual(before);
  refusal.pending();
  expect(outbox()).toEqual({ state: 'pending', completed_at: null });
  const attempts = refusal.attempts();
  await refusal.reject(exchange.exchange(f.connection, frame(2)));
  expect(f.renew).not.toHaveBeenCalled();
  expect(refusal.attempts()).toBeGreaterThan(attempts);
  refusal.pending();
  expect(outbox()).toEqual({ state: 'pending', completed_at: null });
  expect(f.object(sandbox)?.settlementMeta?.completedNativeHandoff).toBeUndefined();
  refusal.release();
  await exchange.exchange(f.connection, frame(3));
  const receipt = refusal.settled();
  expect(outbox()).toMatchObject({ state: 'completed', completed_at: expect.any(String) });
  expect(f.object(sandbox)?.want).toBe('forget');
  await exchange.exchange(f.connection, frame(3));
  expect(refusal.settled()).toEqual(receipt);
});

it('a pending sandbox handoff without Native evidence or an open idle delete stays pending on Sync', async () => {
  const { f, frame, intent, outbox, deleteRequestId, refusal } = await refusedStop();
  refusal.release();
  // Mirror the Turn failure path, which ends the intent without a Native delete result.
  await publishCoreJournal(f.core, {
    kind: 'idle-settle',
    intentJson: encodeExecutionJournalValue(intent),
    state: 'failed',
    processWitness: executionJournalProcessWitness(),
  });
  const stopped = () =>
    readAdmittedTestNanoHost(f.core, (sqlite) =>
      sqlite
        .prepare(
          "SELECT count(*) FROM sandbox_runtime_records WHERE sandbox_runtime_id=? AND lifecycle_state='stopped'"
        )
        .pluck()
        .get(sandbox)
    );
  expect(stopped()).toBe(0);
  const open = () =>
    f.core.sqlite
      .prepare(
        "SELECT count(*) FROM control_execution_steps WHERE execution_id=? AND state='intent'"
      )
      .pluck()
      .get('idle-cleanup:' + deleteRequestId);
  expect(open()).toBe(0);
  expect(outbox()).toEqual({ state: 'pending', completed_at: null });
  // The receipt failure is no longer injected. Only the missing authority holds the handoff.
  const wire = observeEntries();
  for (const seq of [2, 3]) {
    await observe(f.exchange.exchange(f.connection, frame(seq)));
    expect.soft(outbox()).toEqual({ state: 'pending', completed_at: null });
    expect.soft(f.object(sandbox)?.settlementMeta?.completedNativeHandoff).toBeUndefined();
  }
  expect(stopped()).toBe(0);
  expect(wire.events.some((e) => e.kind === 'post' && e.operation === 'core-journal')).toBe(true);
  expect(open()).toBe(0);
});

it('RB20 WB3 a missing Sync option cannot erase the Native handoff for an admitted build', async () => {
  const f = await open();
  const wire = journal(f).observePosts();
  const admitted = await build(f);
  const [admission] = wire.posted(objectId);
  expect(admission?.expectedTenure).toBeDefined();
  const payload = HostObjectInventorySchema.parse({
    ...JSON.parse(inventory().toString()),
    appliedRevision: admitted.revision,
    objects: [success({ digest: imageDigest })],
  });
  await observe(
    publishCoreJournal(
      f.core,
      {
        kind: 'host-desired-objects',
        mutation: {
          kind: 'apply-sync',
          targetId,
          inventory: payload,
          observer: { identityId: targetId, deploymentId: f.deploymentId, receiptStoreId },
        },
      },
      {
        originalKey: { kind: 'revision', scope: targetId, key: `sync:${physicalEpoch}:1:1` },
        expectedTenure: admission!.expectedTenure,
      }
    )
  );
  expect(await f.receipt()).toBeNull();
  expect(f.object(objectId)?.want).not.toBe('forget');
});

it('RB02 WB1 storage withdrawal at mark zero cancels just like image withdrawal', async () => {
  const f = await host();
  await f.exchange.admitStorageObject(inspection);
  expect(f.object(objectId)).toMatchObject({ want: 'run', contactLevel: 0 });
  await f.exchange.withdrawStorageObject(objectId, targetId);
  expect(f.object(objectId)).toMatchObject({ want: 'forget', settledAt: expect.any(String) });
});

it('RB03 WB2 a mark-zero sibling cannot cancel an exposed Sandbox idle-delete step', async () => {
  const f = await open();
  const deleteRequestId = 'a'.repeat(64);
  const attemptId = 'attempt_01950000-0000-7000-8000-000000000301';
  const spec = { ...makeSandboxSpec(sandbox, deleteRequestId), attemptId, leaseId: attemptId };
  await writeOpenCoreIdleDeleteIntent(f.core, {
    ...spec,
    targetId,
    deploymentId: readDataRootLayoutMarker(f.core.dataRoot).deploymentId,
    physicalEpoch,
  });
  await f.exchange.upsertDesiredObject(targetId, {
    kind: 'sandbox',
    id: sandbox,
    want: 'absent',
    spec,
  });
  await f.sync(1, 0);
  expect(f.object(sandbox)?.contactLevel).toBe(1);
  const original = () =>
    readExecutionJournalInvocation(f.core, {
      execution: { owner: { kind: 'server' }, executionId: `idle-cleanup:${deleteRequestId}` },
      stepId: `effect:${deleteRequestId}`,
    }).state;
  expect(original()).toBe('intent');
  const sibling = allocateEntityId('sbxi');
  const claimed = await observe(
    f.exchange.admitSandboxObject({
      spec: { ...makeSandboxSpec(sibling, deleteRequestId), createRequestId: '3'.repeat(64) },
    })
  );
  if (claimed.ok) {
    expect(f.object(sibling)?.contactLevel).toBe(0);
    await observe(f.exchange.advanceDesiredWant(targetId, sibling, 'absent'));
  }
  expect(original()).toBe('intent');
});

it('RB06 WB4 caller metadata cannot exempt a real Turn allocation from journal duty', async () => {
  const { f, spec, sandboxId, step } = await allocationRequest();
  const result = await observe(
    f.exchange.upsertDesiredObject(
      targetId,
      { id: sandboxId, kind: 'sandbox', want: 'run', spec },
      { originalExecutionRef: { executionId: 'other', stepId: 'unrelated' } }
    )
  );
  if (!result.ok) {
    expect(f.object(sandboxId)).toBeNull();
    return;
  }
  expect(f.object(sandboxId)?.want).toBe('run');
  expect(step()).toEqual({ phase: 'open', state: 'intent' });
});

it('RB14 WB1 WB6 exact stop after a locked creation failure still satisfies a late Delete', async () => {
  const f = await open();
  const spec = await sandboxLineageSpec(f, sandbox, '2'.repeat(64));
  const { revision } = await f.exchange.admitSandboxObject({ spec });
  await f.sync(1, 0);
  const first = await f.sync(2, revision, {
    id: sandbox,
    kind: 'sandbox',
    phase: 'failed',
    cause: 'create_failed',
    residue: 'present',
    attempt: 1,
  });
  expect(f.object(sandbox)?.lastStatus?.phase).toBe('failed');
  await f.sync(3, first.revision, {
    id: sandbox,
    kind: 'sandbox',
    phase: 'absent',
    proof: {
      kind: 'exact_stop',
      incarnationId: sandbox,
      sandboxId: sandbox,
      originPhysicalEpoch: physicalEpoch,
      observingPhysicalEpoch: physicalEpoch,
      writerObservation: {},
    },
  });
  expect(f.object(sandbox)?.want).toBe('forget');
  const late = await observe(
    f.exchange.stopSandboxObject({
      incarnationId: sandbox,
      sandboxId: sandbox,
      deleteRequestId: spec.deleteRequestId,
      originPhysicalEpoch: physicalEpoch,
    })
  );
  expect(late).toMatchObject({ ok: true, value: { state: 'deleted', proofKind: 'exact' } });
});

it('RB15 WB4 mismatched Sandbox delete occurrence may not withdraw a live Sandbox', async () => {
  const f = await open();
  const spec = await sandboxLineageSpec(f, sandbox, '2'.repeat(64));
  await f.exchange.admitSandboxObject({ spec });
  await f.sync(1, 0);
  const before = f.object(sandbox);
  expect(before).toMatchObject({ want: 'run', contactLevel: 1 });
  const wrongSpec = { ...spec, deleteRequestId: '9'.repeat(64) };
  await observe(
    f.exchange.withdrawSandboxObject({
      incarnationId: sandbox,
      spec: wrongSpec,
      sandboxId: sandbox,
      deleteRequestId: wrongSpec.deleteRequestId,
      originPhysicalEpoch: physicalEpoch,
    })
  );
  expect.soft(f.object(sandbox)?.want).toBe('run');
  expect(f.object(sandbox)).toEqual(before);
});

it('RB31 WB1 image-abandon cannot settle an exposed acquisition on local withdrawal alone', async () => {
  const f = await open();
  const a = await acquire(f);
  await a.send();
  await f.sync(1, 0);
  expect(f.object(objectId)?.contactLevel).toBe(1);
  expect(a.steps()).toMatchObject([{ state: 'intent' }]);
  const ref = readCoreImageAcquisitionRef(f.core, objectId)!;
  await observe(
    publishCoreJournal(
      f.core,
      { kind: 'image-abandon', ref, accepted: false },
      {
        originalKey: {
          kind: 'execution-step',
          scope: ref.execution.executionId,
          key: `${ref.execution.executionId}:${ref.stepId}:abandon`,
        },
      }
    )
  );
  expect(f.object(objectId)?.settledAt).toBeNull();
  expect(a.steps()).toMatchObject([{ state: 'intent' }]);
});

it.each([0, 1, 2])(
  'a key-only pump completes exactly once after %i triggers without Native evidence',
  async (early) => {
    const f = await open();
    await pending(f);
    const client = getControlStoreWorkerClient();
    const databaseKey = journal(f).database;
    const trigger = (handoffKind: 'image-prepared' | 'sandbox-runtime') =>
      client.pumpNativeHandoffOutbox({ databaseKey, targetId, objectId, handoffKind });
    const snapshot = () => ({
      record: f.object(objectId),
      row: f.core.sqlite
        .prepare(
          "SELECT * FROM host_native_handoff_outbox WHERE target_id=? AND object_id=? AND handoff_kind='image-prepared'"
        )
        .get(targetId, objectId),
    });
    const counters = growthCounters(f);
    const initial = counters();
    const before = snapshot();
    expect(before.row).toMatchObject({ state: 'pending', completed_at: null });
    for (let i = 0; i < early; i++) {
      await expect(trigger('image-prepared')).resolves.toBeNull();
      expect(snapshot()).toEqual(before);
    }
    expect
      .soft(counters())
      .toMatchObject({ coreWrites: initial.coreWrites, receiptInserts: initial.receiptInserts });
    expect(snapshot()).toEqual(before);
    expect(await f.receipt()).toBeNull();

    await settlePreparedNanoHostImage(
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
    );
    const native = await f.receipt();
    expect(native).toMatchObject({ outcome: { kind: 'success', imageDigest } });
    expect(snapshot()).toEqual(before);
    const written = counters();
    await expect(trigger('sandbox-runtime')).resolves.toBeNull();
    expect(snapshot()).toEqual(before);
    expect
      .soft(counters())
      .toMatchObject({ coreWrites: written.coreWrites, receiptInserts: written.receiptInserts });
    await trigger('image-prepared');
    const first = snapshot();
    expect(first.row).toMatchObject({ state: 'completed', completed_at: expect.any(String) });
    expect(first.record).toMatchObject({
      want: 'forget',
      settlementMeta: {
        completedNativeHandoff: { handoffKind: 'image-prepared', originalKey: objectId },
      },
    });
    expect(first.record?.settlementMeta?.pendingNativeHandoff).toBeUndefined();
    const completedCounts = counters();
    expect.soft(completedCounts.coreWrites).toBeGreaterThan(written.coreWrites);
    expect.soft(completedCounts.receiptInserts).toBe(written.receiptInserts);
    await trigger('image-prepared');
    expect(counters()).toMatchObject({
      coreWrites: completedCounts.coreWrites,
      receiptInserts: completedCounts.receiptInserts,
    });
    expect(snapshot()).toEqual(first);
    expect(await f.receipt()).toEqual(native);
  },
  15000
);

it('RB01 WB1 a write-free heartbeat still advances the per-connection replay cursor', async () => {
  const f = await open();
  await f.sync(1, 0);
  await f.sync(2, 0);
  const retry = await observe(f.exchange.exchange(f.peer.physical, inventory(2, 1, 51)));
  expect(retry.ok).toBe(false);
});

it('RB12 WB6 a second exchange sharing Core cannot strand a durable waiter on its cached Run', async () => {
  const f = await host();
  const other = f.exchangeFor(f.connection, f.readiness);
  await f.exchange.upsertDesiredObject(targetId, simpleImage());
  await other.exchange(
    f.connection,
    Buffer.from(JSON.stringify(JSON.parse(inventory().toString())))
  );
  await other.exchange(
    f.connection,
    Buffer.from(
      JSON.stringify({
        ...JSON.parse(inventory(2).toString()),
        appliedRevision: 1,
        objects: [success({ digest: imageDigest })],
      })
    )
  );
  expect(f.object(objectId)?.lastStatus?.phase).toBe('succeeded');
  const caller = new AbortController();
  const answer = observe(
    f.exchange.waitForImageObject({
      targetId,
      objectId,
      requireDurableSettlement: true,
      signal: caller.signal,
    })
  );
  try {
    expect(await Promise.race([answer, delay(1000, 'waiting')])).toMatchObject({
      ok: true,
      value: { digest: imageDigest },
    });
  } finally {
    caller.abort();
    await answer;
  }
});

it('RB13 WB6 a status consumer cannot replace the answer to a durable waiter', async () => {
  const f = await open();
  const revision = await f.exchange.upsertDesiredObject(targetId, simpleImage());
  const caller = new AbortController();
  const request = { targetId, objectId, requireDurableSettlement: true, signal: caller.signal };
  const answer = observe(f.exchange.waitForImageObject(request));
  let attempted = 0;
  f.exchange.registerStatusConsumer('image', async (record) => {
    if (
      record.lastStatus &&
      'result' in record.lastStatus &&
      record.lastStatus.result &&
      typeof record.lastStatus.result === 'object'
    ) {
      attempted++;
      Reflect.set(record.lastStatus.result, 'digest', `sha256:${'a'.repeat(64)}`);
    }
  });
  try {
    await f.sync(1, 0);
    await f.sync(2, revision, success({ digest: imageDigest }));
    expect(attempted).toBeGreaterThan(0);
    expect(f.object(objectId)?.lastStatus).toMatchObject(success({ digest: imageDigest }));
    expect(await Promise.race([answer, delay(1000, 'waiting')])).toMatchObject({
      ok: true,
      value: { digest: imageDigest },
    });
  } finally {
    caller.abort();
    await answer;
  }
});

it('RB25 WB6 a failed create with residue does not prove bridge closure', async () => {
  const f = await open();
  const spec = await sandboxLineageSpec(f, sandbox, '2'.repeat(64));
  const { revision } = await f.exchange.admitSandboxObject({ spec });
  await f.sync(1, 0);
  await f.sync(2, revision, {
    id: sandbox,
    kind: 'sandbox',
    phase: 'failed',
    cause: 'create_failed',
    residue: 'present',
    attempt: 1,
  });
  expect(f.object(sandbox)?.lastStatus?.phase).toBe('failed');
  const caller = new AbortController();
  const result = observe(
    f.exchange.closeSandboxBridge({
      incarnationId: sandbox,
      sandboxId: sandbox,
      signal: caller.signal,
    })
  );
  try {
    expect(await Promise.race([result, delay(350, 'waiting')])).not.toMatchObject({
      ok: true,
      value: { state: 'closed' },
    });
  } finally {
    caller.abort();
    await result;
  }
});

function targetQueries(core: ReturnType<typeof openCoreDb>) {
  const sql = vi.spyOn(Database.prototype, 'prepare');
  onTestFinished(() => {
    sql.mockRestore();
  });
  core.sqlite.prepare('SELECT 1');
  expect(sql).toHaveBeenCalledWith('SELECT 1');
  sql.mockClear();
  return {
    read: () =>
      sql.mock.calls
        .map(([stmt]) => stmt)
        .filter((stmt) => /SELECT[\s\S]*nanohost_runtime_targets/i.test(stmt)),
  };
}
it('RB27 WB6 WA5 V2 storage admission must not synchronously select RuntimeTarget on Main', async () => {
  const f = await open();
  const sql = targetQueries(f.core);
  await f.exchange.admitStorageObject(inspection);
  expect(sql.read()).toEqual([]);
});
it('RB28 WB6 WA5 dispatch readiness must not synchronously select RuntimeTarget on Main', async () => {
  const f = await transport();
  const barrier = f.storage.v2!.publicationBarrier;
  f.authority.bindPublicationBarrier!(barrier);
  const peer = await f.connectPeer();
  expect(await peer.admit()).toMatchObject({ ok: true, connectionGeneration: 1 });
  const dispatch = createNanoHostSessionDispatch({
    coreDb: f.core,
    nativeStorage: { state: 'ready', value: f.storage },
    sessionAuthority: f.authority,
  });
  const sql = targetQueries(f.core);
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
  expect(sql.read()).toEqual([]);
});

it.each(['importPayload', 'body'] as const)(
  'R2 transfer import rejects the %s accessor without reading it',
  async (field) => {
    const f = await host();
    const body = Buffer.from('fixture data');
    const initial = Buffer.from(body);
    const payload = {
      entryKind: 'file' as const,
      executable: false,
      byteLength: body.byteLength,
      sha256: imageDigest,
      body,
    };
    const id = 'f'.repeat(64);
    const request = {
      objectId: id,
      operation: 'reference.import' as const,
      spec: {
        operation: 'import' as const,
        incarnationId: sandbox,
        sandboxId: sandbox,
        attachmentGeneration: 1,
        slot: 'runtime-credential',
        relativePath: 'fixture.json',
        entryKind: 'file' as const,
        executable: false,
        byteLength: body.byteLength,
        credentialSlot: true,
        hasProviderBinding: false,
      },
      importPayload: payload,
    };
    let reads = 0;
    Object.defineProperty(field === 'body' ? payload : request, field, {
      enumerable: true,
      get() {
        reads++;
        return field === 'body' ? body : payload;
      },
    });
    const wire = observeEntries();
    await expect(f.exchange.runTransferObject(request)).rejects.toMatchObject({
      code: 'accessor_or_proxy',
    });
    expect(reads).toBe(0);
    expect(body).toEqual(initial);
    expect(
      wire.events.filter((e) => e.kind === 'post' && e.operation === 'core-journal')
    ).toHaveLength(0);
    expect(f.object(id)).toBeNull();
  }
);
