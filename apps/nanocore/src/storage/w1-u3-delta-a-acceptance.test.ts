import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { expect, it, onTestFinished, vi } from 'vitest';
import { prepareCommunicationOwner } from '../app.js';
import {
  imageDigest,
  objectId,
  success,
} from '../test-support/core-write-witness-image.fixture.js';
import { communicationOwner } from './communication-owner.js';
import { getControlStoreWorkerClient } from './control-store-worker-client.js';
import { type CoreWriteEntryObservation, observeCoreWriteEntry } from './core-write-test-points.js';
import { getCoreWriteTestSeams } from './core-write-test-seams.js';
import { deadlineFromTimeoutMs } from './core-write-time.js';
import { host, inventory, targetId } from './core-write-witness-host.fixture.js';
import { arm, journal, observe, within } from './core-write-witness-journal.fixture.js';
import { openWorkspaceDb, serverStoragePath } from './db.js';
import { applyScopedMigrations } from './migrate.js';
import { createTargetPublicationBarrier } from './nanohost-transport-owner.js';
import { ControlWorkspaceCaptureSchema } from './workspace-capture-codecs.js';
import { nativeProductScope } from './workspace-file-records.js';

async function setup() {
  const h = await host();
  const client = getControlStoreWorkerClient();
  await client.runtimePolicyPublication(h.core, { kind: 'inspect' });
  const f = journal(h, h.readiness.connectionId);
  return { h, client, f };
}

it('UA01 SQL byte parameters cannot run an own accessor while being copied', async () => {
  const { client, f } = await setup();
  const data = Uint8Array.of(1, 2, 3);
  const buffer = data.buffer;
  let reads = 0;
  Object.defineProperty(data, 'buffer', {
    get() {
      reads++;
      return buffer;
    },
  });
  await observe(
    client.write(f.database, [{ mode: 'get', sql: 'SELECT hex(?) AS data', parameters: [data] }])
  );
  expect(reads).toBe(0);
});

it('UA02 overlapping copies of one heartbeat renew the same lease at most once', async () => {
  const { h } = await setup();
  const sync = (seq: number) => h.exchange.exchange(h.connection, inventory(seq));
  await sync(1);
  h.renew.mockClear();
  const a = observe(sync(2));
  const b = observe(sync(2));
  const replies = await Promise.all([a, b]);
  expect(replies.some((r) => r.ok)).toBe(true);
  expect(h.renew).toHaveBeenCalledTimes(1);
});

it('UA03 a rejected newer Sync cannot erase the last accepted write-free heartbeat', async () => {
  const { h } = await setup();
  const sync = (seq: number, lag = 50) => h.exchange.exchange(h.connection, inventory(seq, 1, lag));
  await sync(1);
  await sync(2);
  h.renew.mockClear();
  const invalid = Buffer.from(
    JSON.stringify({ ...JSON.parse(inventory(3).toString()), appliedRevision: 1 })
  );
  expect((await observe(h.exchange.exchange(h.connection, invalid))).ok).toBe(false);
  // Only the health measurement changes under the already accepted seq 2.
  const replay = await observe(sync(2, 51));
  expect({ accepted: replay.ok, renewals: h.renew.mock.calls.length }).toEqual({
    accepted: false,
    renewals: 0,
  });
});

it('UA04 a live admission may not substitute another physical connection for the registered Ready', async () => {
  const { h, f } = await setup();
  const native = h.storage.v2;
  if (!native) throw new Error('Native V2 must be ready');
  const { input, options } = f.admission('connection-substitution');
  const bound = { ...options.expectedTenure, connectionId: randomUUID() };
  h.storage.publicationBarrier!.registerActiveConnection(bound);
  expect(native.publicationBarrier.isOriginalConnectionCurrent(bound)).toBe(true);
  const different = { ...bound, connectionId: randomUUID() };
  expect(native.publicationBarrier.isOriginalConnectionCurrent(different)).toBe(false);
  const { result } = await native.client.coreJournalClassified(f.database, input, {
    ...options,
    expectedTenure: different,
  });
  expect({ ok: result.ok, row: f.object(input.mutation.object.id)?.want }).toEqual({
    ok: false,
    row: undefined,
  });
});

it('UA05 abort before the deciding CAS cannot cancel physical worker supervision', async () => {
  const { f } = await setup();
  const wire = f.observePosts();
  const id = 'abort-before-cas';
  const caller = new AbortController();
  const pause = arm((s) => s.pauseWorkerAt('before-deciding-cas', f.target(id)));
  const pending = f.submit(id, caller.signal, 1200);
  try {
    await within(pause.reached);
    const writer = wire.writer(id);
    caller.abort();
    expect(await pending).toMatchObject({ ok: false, error: { commit: 'not-committed' } });
    await vi.waitFor(() => expect(writer.threadId).toBe(-1), { timeout: 4000 });
  } finally {
    pause.release();
    pause.disarm();
  }
}, 15000);

it('UA06 a caller joining a close can still abort its own wait', async () => {
  const { client, f } = await setup();
  const resume = await f.pause();
  const first = observe(client.close(f.database));
  const caller = new AbortController();
  const second = observe(client.close(f.database, undefined, undefined, { signal: caller.signal }));
  caller.abort();
  const observed = await Promise.race([second, delay(250, 'still pending')]);
  resume();
  await first;
  const final = await second;
  expect({ observed, final }).toMatchObject({ observed: { ok: false }, final: { ok: false } });
});

it('UA07 Workspace claim waiting for Native cannot hold Core', async () => {
  const { h, client, f } = await setup();
  const dataRoot = h.core.dataRoot;
  const identity = {
    workspaceId: 'ws_00000000-0000-72e6-b64c-541357b6c42e',
    storageRef: 'wst_01890f3e-0000-7000-8000-000000000001',
    scopeDigest: `sha256:${'1'.repeat(64)}`,
    attachmentGeneration: 1,
    sandboxId: 'sbxi_01890f3e-0000-7000-8000-000000000001',
    workSlot: 'slot',
    collectionId: 'baseline',
    launchId: 'launch_01890f3e-0000-7000-8000-000000000001',
    threadId: 'th_01890f3e-0000-7000-8000-000000000001',
    turnId: 'tu_01890f3e-0000-7000-8000-000000000001',
    packageSnapshotId: 'package',
  };
  const workspace = openWorkspaceDb(dataRoot, identity.workspaceId);
  applyScopedMigrations(workspace);
  workspace.sqlite.close();
  const scope = nativeProductScope(dataRoot, {
    kind: 'workspace',
    workspaceId: identity.workspaceId,
  });
  const database = `workspace:${scope.path}`;
  await client.open({
    database,
    path: scope.path,
    dataRoot,
    create: false,
    initialize: 'workspace',
    productOwner: scope.owner,
    contentMount: scope.contentMount,
  });
  const { workspaceId, threadId, turnId, launchId, packageSnapshotId, sandboxId } = identity;
  const claim = ControlWorkspaceCaptureSchema.parse({
    action: 'claim',
    identity,
    anchor: {
      workspaceId,
      threadId,
      turnId,
      launchId,
      packageSnapshotId,
      attemptId: 'claim',
      backendKind: 'nanohost',
      backendSessionId: sandboxId,
      sandboxBindingRef: 'original',
      state: 'materialized',
    },
  });
  const native = `server-owner:${serverStoragePath(dataRoot, 'nanohost')}`;
  const admitted = h.storage.v2?.nanoHostOpening;
  expect(admitted?.databaseKey === native ? admitted : null).not.toBeNull();
  const resume = await client.pauseForDataRootBackup(native);
  // Claim needs Core and Native before it can check the anchor in the worker.
  const waiting = observe(client.workspaceCapture(database, claim));
  try {
    const independent = await observe(
      client.pauseForDataRootBackup(f.database, { deadline: deadlineFromTimeoutMs(500) })
    );
    if (independent.ok) independent.value();
    expect(independent.ok).toBe(true);
  } finally {
    resume();
    await waiting;
  }
}, 15000);

async function nativeSetup() {
  const context = await setup();
  const { client, h } = context;
  const bind = async () => {
    const publicationBarrier = createTargetPublicationBarrier({
      revokeConnectionCommands: (id) => client.revokeConnectionCommands(id),
    });
    const result = await client.bindAdmittedNanoHostOwnerV2({
      dataRoot: h.core.dataRoot,
      publicationBarrier,
    });
    if (result.state !== 'ready') throw new Error('Native must be ready');
    return result.value;
  };
  const native = await bind();
  const closeIdentity = {
    entry: 'session-close' as const,
    originalOccurrenceKey: `session-close:${targetId}:1:${randomUUID()}`,
    closedGeneration: 1,
    observedAuthorityGeneration: null,
  };
  const close = () =>
    native.submitTargetClose({
      targetId,
      expectedTenure: null,
      deadline: deadlineFromTimeoutMs(5000),
      closeIdentity,
    });
  return { ...context, bind, native, close, closeIdentity };
}

it('UA08 retrying one physical session close keeps the digest of that occurrence', async () => {
  const { close, closeIdentity, h } = await nativeSetup();
  const events: CoreWriteEntryObservation[] = [];
  onTestFinished(
    observeCoreWriteEntry((e) => {
      events.push(e);
    })
  );
  expect((await close()).ok).toBe(true);
  expect(h.target()?.ready).toBe(false);
  await delay(20);
  const again = await close();
  const digests = events.flatMap((e) =>
    e.kind === 'post' && e.originalKey.key === closeIdentity.originalOccurrenceKey
      ? [e.inputDigest]
      : []
  );
  expect({ ok: again.ok, distinct: new Set(digests).size }).toEqual({ ok: true, distinct: 1 });
}, 15000);

it('UA09 an explicitly closed Native opening cannot close a target through its successor', async () => {
  const { client, native, bind, h, close } = await nativeSetup();
  await client.close(native.nanoHostOpening.databaseKey);
  const next = await bind();
  expect(next.nanoHostOpening.openingGeneration).not.toBe(native.nanoHostOpening.openingGeneration);
  expect(h.target()?.ready).toBe(true);
  const result = await close();
  expect({ ok: result.ok, ready: h.target()?.ready }).toEqual({ ok: false, ready: true });
}, 15000);

it('UA10 a held workspace-scope read cannot extend the caller deadline', async () => {
  const { client, f } = await setup();
  const released = Promise.withResolvers<void>();
  const reached = Promise.withResolvers<void>();
  const scopeReadIds = new WeakMap<Worker, Set<number>>();
  const postMessage = Worker.prototype.postMessage;
  const emit = Worker.prototype.emit;
  const postSpy = vi.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (
    this: Worker,
    message,
    ...rest
  ) {
    const frame = message as {
      kind?: string;
      id?: number;
      request?: { queryName?: string };
    };
    if (
      frame?.kind === 'read-snapshot' &&
      typeof frame.id === 'number' &&
      frame.request?.queryName === 'core.journal-workspace-scope'
    ) {
      const ids = scopeReadIds.get(this) ?? new Set<number>();
      ids.add(frame.id);
      scopeReadIds.set(this, ids);
    }
    return Reflect.apply(postMessage, this, [message, ...rest]);
  });
  const emitSpy = vi.spyOn(Worker.prototype, 'emit').mockImplementation(function (
    this: Worker,
    event,
    ...args
  ) {
    const reply = args[0] as { kind?: string; id?: number };
    if (
      event === 'message' &&
      reply?.kind === 'read-snapshot-reply' &&
      typeof reply.id === 'number' &&
      scopeReadIds.get(this)?.has(reply.id)
    ) {
      reached.resolve();
      void released.promise.then(() => {
        Reflect.apply(emit, this, [event, ...args]);
      });
      return true;
    }
    return Reflect.apply(emit, this, [event, ...args]);
  });
  const pending = observe(
    client.coreJournal(
      f.database,
      {
        kind: 'containment-check',
        policy: { schemaVersion: 1, statements: [] },
        ref: {
          execution: { owner: { kind: 'server' }, executionId: 'absent-original' },
          stepId: 'quarantine',
        },
      },
      { deadline: deadlineFromTimeoutMs(1000) }
    )
  );
  try {
    await within(reached.promise);
    expect(await Promise.race([pending, delay(1500, 'still pending')])).toMatchObject({
      ok: false,
    });
  } finally {
    released.resolve();
    await pending;
    emitSpy.mockRestore();
    postSpy.mockRestore();
  }
}, 15000);

it('UA11 a waiting exchange observes a committed image even if a status consumer fails', async () => {
  const { h } = await setup();
  const exchange = h.exchange;
  const revision = await exchange.upsertDesiredObject(targetId, {
    id: objectId,
    kind: 'image',
    want: 'run',
    spec: { operation: 'acquire', imageReference: imageDigest },
  });
  // B-R3: expose revision to the Host in a prior Sync before reporting appliedRevision.
  await exchange.exchange(h.connection, inventory(1));
  const caller = new AbortController();
  const consumer = vi.fn(async () => {
    throw new Error('consumer unavailable');
  });
  exchange.registerStatusConsumer('image', consumer);
  const post = vi.spyOn(Worker.prototype, 'postMessage');
  const emit = vi.spyOn(Worker.prototype, 'emit');
  const snapshotCounts = () => {
    const posted = new Map<Worker, Set<number>>();
    const replied = new Map<Worker, Set<number>>();
    post.mock.calls.forEach((args, index) => {
      const worker = post.mock.contexts[index];
      const frame = args[0] as {
        kind?: string;
        id?: number;
        request?: { queryName?: string };
      };
      if (
        worker instanceof Worker &&
        frame?.kind === 'read-snapshot' &&
        typeof frame.id === 'number' &&
        frame.request?.queryName === 'nanohost.desired-object'
      ) {
        const ids = posted.get(worker) ?? new Set<number>();
        ids.add(frame.id);
        posted.set(worker, ids);
      }
    });
    emit.mock.calls.forEach((args, index) => {
      const worker = emit.mock.contexts[index];
      const frame = args[1] as { kind?: string; id?: number };
      if (
        worker instanceof Worker &&
        args[0] === 'message' &&
        frame?.kind === 'read-snapshot-reply' &&
        typeof frame.id === 'number' &&
        posted.get(worker)?.has(frame.id)
      ) {
        const ids = replied.get(worker) ?? new Set<number>();
        ids.add(frame.id);
        replied.set(worker, ids);
      }
    });
    let posts = 0;
    let replies = 0;
    for (const ids of posted.values()) posts += ids.size;
    for (const ids of replied.values()) replies += ids.size;
    return { posts, replies };
  };
  const pending = observe(
    exchange.waitForImageObject({
      targetId,
      objectId,
      requireDurableSettlement: true,
      signal: caller.signal,
    })
  );
  try {
    await vi.waitFor(
      () => {
        const { posts, replies } = snapshotCounts();
        expect(posts).toBeGreaterThanOrEqual(2);
        expect(replies).toBe(posts);
      },
      { timeout: 2000 }
    );
    // Finish the subscription recheck before publishing the new status.
    await delay(0);
    const sync = Buffer.from(
      JSON.stringify({
        ...JSON.parse(inventory(2).toString()),
        appliedRevision: revision,
        objects: [success({ digest: imageDigest })],
      })
    );
    await observe(exchange.exchange(h.connection, sync));
    expect(consumer).toHaveBeenCalled();
    expect(h.object(objectId)?.lastStatus?.phase).toBe('succeeded');
    expect(await Promise.race([pending, delay(1000, 'still pending')])).toMatchObject({
      ok: true,
      value: { digest: imageDigest },
    });
  } finally {
    caller.abort();
    await pending;
    emit.mockRestore();
    post.mockRestore();
  }
}, 15000);

it('UA12 root backup must recheck holds acquired while Communication drains', async () => {
  const { h, client, f } = await setup();
  const provisioned = await client.provisionServerOwner(h.core.dataRoot, communicationOwner);
  expect(provisioned.state).toBe('ready');
  const binding = await prepareCommunicationOwner({
    coreDb: h.core,
    mode: 'local',
    kernel: client.communicationKernel(h.core),
  });
  if (binding.state !== 'ready') throw new Error(binding.reason);
  const entered = Promise.withResolvers<void>();
  const leave = Promise.withResolvers<void>();
  const producer = binding.value.withProducer(async () => {
    entered.resolve();
    await leave.promise;
  });
  await within(entered.promise);
  const root = observe(
    client.pauseForDataRootBackup(undefined, { deadline: deadlineFromTimeoutMs(5000) })
  );
  let resume: (() => void) | undefined;
  let overlap = false;
  try {
    resume = await within(f.pause());
    leave.resolve();
    await producer;
    overlap = await Promise.race([root.then((x) => x.ok), delay(500, false)]);
  } finally {
    leave.resolve();
    resume?.();
    const result = await root;
    if (result.ok) result.value();
    await producer;
  }
  expect(overlap).toBe(false);
}, 15000);

it('UA13 after losing the Sync ACK the old session needs a new Ready', async () => {
  const { h, f } = await setup();
  const kill = arm((s) =>
    s.armKillAfterCommitBeforeReply({ databaseKey: f.database, operation: 'core-journal' })
  );
  try {
    const first = observe(h.exchange.exchange(h.connection, inventory(1)));
    const ended = await within(kill.killed, 5000);
    kill.disarm();
    expect((await first).ok).toBe(false);
    await getCoreWriteTestSeams().awaitWorkerExit(ended.hostIncarnation);
    await vi.waitFor(() => expect(getCoreWriteTestSeams().isHostIsolated(0)).toBe(false), {
      timeout: 5000,
    });
    const next = await observe(h.exchange.exchange(h.connection, inventory(2)));
    expect({ accepted: next.ok, renewals: h.renew.mock.calls.length }).toEqual({
      accepted: false,
      renewals: 0,
    });
  } finally {
    kill.disarm();
  }
}, 25000);

it('UA14 close must check the target of the original occurrence', async () => {
  const { h, native, closeIdentity } = await nativeSetup();
  const result = await native.submitTargetClose({
    targetId,
    expectedTenure: null,
    deadline: deadlineFromTimeoutMs(5000),
    closeIdentity: {
      ...closeIdentity,
      originalOccurrenceKey: `session-close:host-2:1:${randomUUID()}`,
    },
  });
  expect({ ok: result.ok, ready: h.target()?.ready }).toEqual({ ok: false, ready: true });
});

it('UA15 the public exchange cannot execute desired-object accessors before entry', async () => {
  const { h } = await setup();
  let calls = 0;
  const object = {
    id: objectId,
    kind: 'image' as const,
    want: 'run' as const,
    get spec() {
      calls++;
      return { operation: 'acquire' as const, imageReference: imageDigest };
    },
  };
  await observe(h.exchange.upsertDesiredObject(targetId, object));
  expect(calls).toBe(0);
});

it('UA16 classified journal freezes both input and key before selection', async () => {
  const { client, f } = await setup();
  const { input, options } = f.admission('classified-descriptor');
  const calls = { input: 0, key: 0 };
  const payload = {
    ...input,
    get mutation() {
      calls.input++;
      return input.mutation;
    },
  };
  const meta = {
    ...options,
    get originalKey() {
      calls.key++;
      return options.originalKey;
    },
  };
  await observe(client.coreJournalClassified(f.database, payload, options));
  await observe(client.coreJournalClassified(f.database, input, meta));
  expect(calls).toEqual({ input: 0, key: 0 });
});

it('UA17 the census reader checks descriptors before destructuring', async () => {
  const { client, f } = await setup();
  let calls = 0;
  await observe(
    client.readHostCensus({
      databaseKey: f.database,
      get targetId() {
        calls++;
        return targetId;
      },
    })
  );
  expect(calls).toBe(0);
});

it('UA18 the outbox pump checks descriptors before destructuring', async () => {
  const { client, f } = await setup();
  let calls = 0;
  await observe(
    client.pumpNativeHandoffOutbox({
      databaseKey: f.database,
      targetId,
      get objectId() {
        calls++;
        return objectId;
      },
      handoffKind: 'image-prepared',
    })
  );
  expect(calls).toBe(0);
});

it('UA19 losing the exchange cursor cannot revive an older sequence on the same connection', async () => {
  const { h, client, f } = await setup();
  await h.exchange.exchange(h.connection, inventory(1));
  await h.exchange.exchange(h.connection, inventory(2));
  const census = () => client.readHostCensus({ databaseKey: f.database, targetId });
  expect((await census())?.lastSync.seq).toBe(2);
  h.renew.mockClear();
  const replacement = h.exchangeFor(h.connection, h.readiness);
  const response = await observe(replacement.exchange(h.connection, inventory(1)));
  expect({
    accepted: response.ok,
    renewals: h.renew.mock.calls.length,
    seq: (await census())?.lastSync.seq,
  }).toEqual({ accepted: false, renewals: 0, seq: 2 });
});
