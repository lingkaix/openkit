// openkit-test-platform: posix

import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { connect as connectHttp2, createServer as createHttp2Server } from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { getRequestListener } from '@hono/node-server';
import { allocateEntityId } from '@openkit/protocol';
import { HostObjectInventorySchema, type HostSandboxObjectSpec } from '@openkit/worker-protocol';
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
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from '../storage/control-store-worker-client.js';
import {
  type CoreWriteEntryObservation,
  observeCoreWriteEntry,
  readCoreWriteWorkerCounters,
} from '../storage/core-write-test-points.js';
import type { PostCommitKillHandle } from '../storage/core-write-test-seams.js';
import {
  host,
  inventory,
  physicalEpoch,
  receiptStoreId,
  targetId,
} from '../storage/core-write-witness-host.fixture.js';
import { arm, journal, observe, within } from '../storage/core-write-witness-journal.fixture.js';
import { transport } from '../storage/core-write-witness-transport.fixture.js';
import { openCoreDb } from '../storage/db.js';
import { readDataRootLayoutMarker } from '../storage/fs-layout.js';
import { applyMigrations } from '../storage/migrate.js';
import { resolveTargetPublicationBarrier } from '../storage/nanohost-transport-owner.js';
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
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import {
  postStockNanoHost,
  TEST_CREATE_RECEIPT_STORE_ID,
} from '../test-support/stock-nanohost-peer.js';
import { createTestStore } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { publishCoreJournal } from './core-journal-owner.js';
import {
  bindSchedulerExecutionAttemptSession,
  createSchedulerExecutionAttempt,
  finalizeSchedulerExecutionAttemptInput,
} from './execution-attempt-records.js';
import {
  CORE_IDLE_CLEANUP_EXECUTION_DEFINITION,
  executionJournalProcessWitness,
  writeExecutionJournalIntent,
} from './execution-journal.js';
import type { ExecutionJournalIntent } from './execution-step-journal.js';
import { commandInputHash } from './idempotent-command.js';
import { createNanoHostObjectExchange } from './nanohost-object-exchange.js';
import {
  createNanoHostSessionDispatch,
  type NanoHostSessionDispatch,
  registerNanoHostSessionEffectRoutes,
} from './nanohost-session-dispatch.js';
import { waitForNanoHostTargetPublicationHelper } from './turn-nanohost-target-read.js';
import { readWorkerImageSettlement } from './worker-image-settlements.js';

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

const objectId = '1'.repeat(64);
const imageDigest = `sha256:${'d'.repeat(64)}`;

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
    settlePreparedImage: async (input) => {
      await settlePreparedNanoHostImage(f.core, nativeStorage, input);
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

function simpleImage(id = objectId) {
  return {
    id,
    kind: 'image',
    want: 'run',
    spec: { operation: 'acquire', imageReference: imageDigest },
  } as const;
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
  const spy = vi
    .spyOn(f.storage.v2!.client.reader, 'readSnapshot')
    .mockRejectedValueOnce(new Error('snapshot unavailable'));
  try {
    const replay = await observe(f.exchange.admitSandboxObject({ spec }));
    const posts = wire.posted(sandboxId);
    expect(posts).toHaveLength(2);
    const [a, b] = posts;
    expect(a!.originalKey).toEqual(b!.originalKey);
    expect.soft(b!.inputDigest).toBe(a!.inputDigest);
    expect(spy).not.toHaveBeenCalled();
    expect(replay).toEqual({ ok: true, value: first });
  } finally {
    spy.mockRestore();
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
        mutation: {
          kind: 'advance-want',
          targetId,
          objectId,
          want: 'absent',
          observedAt: new Date().toISOString(),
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
// The modeled effect adapter has no readDesiredObjectAsync, so the Turn uses W8.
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
      await client.reconciler.awaitWorkerExit(ended.hostIncarnation);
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
  const spec = makeSandboxSpec(sandbox, '2'.repeat(64));
  await f.exchange.admitSandboxObject({ spec });
  const { connectionId: _, ...missing } = f.readiness;
  const other = f.exchangeFor({}, missing);
  const got = await observe(other.admitSandboxObject({ spec }));
  expect(got.ok).toBe(false);
});

it('RB08 WB4 an abort before the worker reads an existing Run must stop Start admission', async () => {
  const f = await open();
  const spec = makeSandboxSpec(sandbox, '2'.repeat(64));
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
  await f.exchange.admitSandboxObject({ spec: makeSandboxSpec(sandbox, '2'.repeat(64)) });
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
    await client.reconciler.awaitWorkerExit(hostIncarnation);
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

const identity = {
  authoredArtifactId: 'ar_00000000-0000-7ce7-b2d8-9d02176fb5b5',
  authoredArtifactVersion: 1 as const,
  authoredContentDigest: `sha256:${'a'.repeat(64)}`,
  inputDigest: `sha256:${'b'.repeat(64)}`,
};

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

const success = (result: object) => ({
  id: objectId,
  kind: 'image',
  phase: 'succeeded',
  attempt: 1,
  result,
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

async function openReceiverIdleDelete(
  coreDb: ReturnType<typeof openCoreDb>,
  targetId: string,
  spec: HostSandboxObjectSpec
) {
  const { incarnationId, attemptId, deleteRequestId, sandboxBindingRef } = spec;
  const { deploymentId } = readDataRootLayoutMarker(coreDb.dataRoot);
  const ownerUserId = ensureLocalUser(coreDb);
  const store = createTestStore({ dataRoot: coreDb.dataRoot });
  const workspace = await store.createWorkspace('S7 idle delete witness');
  const thread = await store.createThread(workspace.id, 'S7 idle delete thread');
  recordWorkspaceOwnerMembership({ coreDb, workspaceId: workspace.id, ownerUserId });
  const turnId = 'tu_01950000-0000-7000-8000-000000000301';
  const queueEntryId = 'q_01950000-0000-7000-8000-000000000301';
  const entry = createSchedulerAdmissionEntry(coreDb, {
    queueEntryId,
    requestId: 'req_s7_test',
    workspaceId: workspace.id,
    threadId: thread.id,
    turnId,
    backendId: 'nanohost',
    requestedAgentId: 'agent_s7_test',
    inputRef: {
      owner: { kind: 'workspace', workspaceId: workspace.id },
      inputId: 'in_s7_test',
      digest: '1'.repeat(64),
    },
    triggerActor: { kind: 'user', id: ownerUserId },
  });
  createSchedulerExecutionAttempt(coreDb, {
    entry,
    attemptId,
    preparationInput: { admission: entry },
  });
  const nowNs = BigInt(Date.now()) * 1_000_000n;
  const makeSpan = (spanId: string, name: string, parentSpanId?: string) => ({
    traceId: '1'.repeat(32),
    spanId,
    ...(parentSpanId ? { parentSpanId } : {}),
    flags: 0,
    name,
    kind: 'INTERNAL' as const,
    startTimeUnixNano: nowNs,
    endTimeUnixNano: null,
    status: { code: 'UNSET' as const },
    attributes: [],
    droppedAttributesCount: 0,
    events: [],
    droppedEventsCount: 0,
    links: [],
    droppedLinksCount: 0,
    instrumentationScope: {
      name: 'openkit.execution',
      version: CORE_IDLE_CLEANUP_EXECUTION_DEFINITION,
      attributes: [],
      droppedAttributesCount: 0,
    },
    resource: { attributes: [], droppedAttributesCount: 0 },
  });
  const fingerprint = commandInputHash({
    operation: 'sandbox.delete',
    requestId: deleteRequestId,
    incarnationId,
  });
  const intent: ExecutionJournalIntent = {
    execution: {
      ref: { owner: { kind: 'server' }, executionId: `idle-cleanup:${deleteRequestId}` },
      definitionVersion: CORE_IDLE_CLEANUP_EXECUTION_DEFINITION,
      workId: deleteRequestId,
      fingerprint,
      exclusionRefs: [],
      span: makeSpan('2'.repeat(16), 'Core idle cleanup'),
    },
    stepId: `effect:${deleteRequestId}`,
    parentStepId: null,
    parent: null,
    inspectedStep: null,
    carriage: {
      operation: 'sandbox.delete',
      requestId: deleteRequestId,
      sequence: null,
      bindingRef: sandboxBindingRef,
    },
    control: {
      definitionVersion: CORE_IDLE_CLEANUP_EXECUTION_DEFINITION,
      kind: 'release',
      target: {
        backendKind: 'nanohost',
        targetId,
        allocationRef: sandboxBindingRef,
      },
      workId: deleteRequestId,
      operationId: deleteRequestId,
      attemptId,
      invocationId: `inv:${deleteRequestId}`,
      actor: { kind: 'user', id: ownerUserId },
      inputRefs: [commandInputHash({ attemptId, sandboxId: incarnationId })],
      outputRefs: [],
      fingerprint,
      permittingDecisionRef: null,
      authorityRefs: [`nanohost-target/v1:${deploymentId}:${targetId}:1:${physicalEpoch}`],
      retryDeclarationRef: CORE_IDLE_CLEANUP_EXECUTION_DEFINITION,
      retryPermitted: false,
      deadlineUnixNano: nowNs + 900_000_000_000n,
      physicalFenceRefs: [physicalEpoch],
    },
    span: makeSpan('3'.repeat(16), 'sandbox.delete', '2'.repeat(16)),
  };
  coreDb.sqlite.transaction(() => {
    writeExecutionJournalIntent(coreDb, intent, executionJournalProcessWitness());
  })();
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
  expect(f.receipt()).toBeNull();
});

async function pending(f: Fx) {
  const admitted = await build(f);
  mutateAdmittedTestNanoHost(f.core, (db) =>
    db.exec(
      "CREATE TRIGGER stop_image BEFORE INSERT ON worker_image_settlements BEGIN SELECT RAISE(ABORT,'Native unavailable'); END"
    )
  );
  try {
    await expect(f.sync(1, admitted.revision, success({ digest: imageDigest }))).rejects.toThrow();
  } finally {
    mutateAdmittedTestNanoHost(f.core, (db) => db.exec('DROP TRIGGER stop_image'));
  }
  expect(f.object(objectId)?.settlementMeta?.pendingNativeHandoff).toMatchObject({
    resultDigest: imageDigest,
  });
  expect(f.receipt()).toBeNull();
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
  expect(f.receipt()).toBeNull();
});

it('RB18 WB3 complete-handoff must match the pending build input as well as the output', async () => {
  const f = await open();
  const wire = journal(f).observePosts();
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
  const [admission] = wire.posted(objectId);
  expect(admission?.expectedTenure).toBeDefined();
  const before = f.object(objectId);
  const done = await observe(
    publishCoreJournal(
      f.core,
      {
        kind: 'complete-native-handoff-outbox',
        outbox: {
          targetId,
          objectId,
          handoffKind: 'image-prepared',
          originalKey: objectId,
          resultDigest: imageDigest,
          observedAt: new Date().toISOString(),
        },
      },
      {
        expectedTenure: admission!.expectedTenure,
        originalKey: {
          kind: 'host-desired-object',
          scope: targetId,
          key: `complete-handoff:${objectId}:image-prepared`,
        },
      }
    )
  );
  expect.soft(done.ok).toBe(false);
  expect.soft(f.object(objectId)?.want).not.toBe('forget');
  expect(f.object(objectId)).toEqual(before);
});

it('RB19 WB3 a refused external stop receipt cannot be completed by replaying the pending tuple', async () => {
  const f = await host();
  const receiver = vi.fn(async () => false);
  const exchange = createNanoHostObjectExchange({
    requireExchangeReadiness: () => f.readiness,
    readCurrentReadiness: () => f.readiness,
    readFallbackTargetId: () => targetId,
    readNativeStorage: () => f.storage,
    readCoreDb: () => f.core,
    onHealthySync: f.renew,
    readSettledPreparedImage: async () => null,
    settlePreparedImage: async () => {},
    createNotEnqueuedError: (_op, _id, msg) => new Error(msg),
    settleSandboxStopReceipt: receiver,
  });
  const deleteRequestId = 'a'.repeat(64);
  const attemptId = 'attempt_01950000-0000-7000-8000-000000000301';
  const spec = { ...makeSandboxSpec(sandbox, deleteRequestId), attemptId, leaseId: attemptId };
  await openReceiverIdleDelete(f.core, targetId, spec);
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
  await exchange.exchange(
    f.connection,
    Buffer.from(
      JSON.stringify({
        ...JSON.parse(inventory().toString()),
        appliedRevision: rev,
        objects: [{ kind: 'sandbox', id: sandbox, phase: 'absent', proof }],
      })
    )
  );
  expect(receiver).toHaveBeenCalledOnce();
  const before = f.object(sandbox);
  const h = before?.settlementMeta?.pendingNativeHandoff as {
    originalKey: string;
    resultDigest: string;
  };
  expect(h).toMatchObject({ handoffKind: 'sandbox-runtime', originalKey: deleteRequestId });
  const done = await observe(
    publishCoreJournal(
      f.core,
      {
        kind: 'complete-native-handoff-outbox',
        outbox: {
          targetId,
          objectId: sandbox,
          handoffKind: 'sandbox-runtime',
          originalKey: h.originalKey,
          resultDigest: h.resultDigest,
          observedAt: new Date().toISOString(),
        },
      },
      {
        expectedTenure: journal(f, f.readiness.connectionId).admission(sandbox).options
          .expectedTenure,
        originalKey: {
          kind: 'host-desired-object',
          scope: targetId,
          key: `complete-handoff:${sandbox}:sandbox-runtime`,
        },
      }
    )
  );
  expect.soft(done.ok).toBe(false);
  expect.soft(f.object(sandbox)?.settlementMeta?.completedNativeHandoff).toBeUndefined();
  expect(f.object(sandbox)).toEqual(before);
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
          observedAt: new Date().toISOString(),
        },
      },
      {
        originalKey: { kind: 'revision', scope: targetId, key: `sync:${physicalEpoch}:1:1` },
        expectedTenure: admission!.expectedTenure,
      }
    )
  );
  expect(f.receipt()).toBeNull();
  expect(f.object(objectId)?.want).not.toBe('forget');
});
