import { setTimeout as delay } from 'node:timers/promises';
import { expect, it, onTestFinished, vi } from 'vitest';
import { getControlStoreWorkerClient } from './control-store-worker-client.js';
import { getCoreWriteTestSeams } from './core-write-test-seams.js';
import { host, targetId } from './core-write-witness-host.fixture.js';
import { arm, journal, observe, within } from './core-write-witness-journal.fixture.js';
import { openWorkspaceDb } from './db.js';
import { applyScopedMigrations } from './migrate.js';
import { ControlWorkspaceCaptureSchema } from './workspace-capture-codecs.js';
import { nativeProductScope } from './workspace-file-records.js';

async function setup() {
  const h = await host();
  const client = getControlStoreWorkerClient();
  await client.runtimePolicyPublication(h.core, { kind: 'inspect' });
  const f = journal(h, h.readiness.connectionId);
  return { h, client, f };
}

async function captureFixture() {
  const { h, client } = await setup();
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
  return { h, client, identity, database, claim };
}

import { randomUUID } from 'node:crypto';
import {
  imageDigest,
  objectId,
  success,
} from '../test-support/core-write-witness-image.fixture.js';
import { deadlineFromTimeoutMs } from './core-write-time.js';
import { inventory, physicalEpoch, receiptStoreId } from './core-write-witness-host.fixture.js';

it('UR01 [A2ii] Sync reads the original bytes even when the transport reuses the receive buffer', async () => {
  const { h, client, f } = await setup();
  const body = inventory(1);
  const first = h.exchange.exchange(h.connection, body);
  body.set(inventory(7));
  await first;
  expect((await client.readHostCensus({ databaseKey: f.database, targetId }))?.lastSync.seq).toBe(
    1
  );
}, 15000);

it('UR02 [A2iv] a waiting Workspace claim holds neither of its peer databases', async () => {
  const { h, client, database, claim } = await captureFixture();
  const resume = await client.pauseForDataRootBackup(database);
  const waiting = observe(client.workspaceCapture(database, claim));
  try {
    const independent = await observe(
      client.pauseForDataRootBackup(`core:${h.core.sqlite.name}`, {
        deadline: deadlineFromTimeoutMs(700),
      })
    );
    if (independent.ok) independent.value();
    expect(independent.ok).toBe(true);
  } finally {
    resume();
    await waiting;
  }
}, 15000);

it('UR03 [A3] after closing the current connection an unissued id cannot submit a live Run', async () => {
  const { h, client, f } = await setup();
  const { input, options } = f.admission('after-close');
  const barrier = h.storage.publicationBarrier!;
  const current = options.expectedTenure;
  barrier.registerActiveConnection(current);
  barrier.revokeSessionSynchronously(current, {
    entry: 'session-close',
    originalOccurrenceKey: `session-close:${targetId}:1:${randomUUID()}`,
    closedGeneration: 1,
    observedAuthorityGeneration: null,
  });
  expect(barrier.isOriginalConnectionCurrent(current)).toBe(false);
  const { result } = await client.coreJournalClassified(f.database, input, {
    ...options,
    expectedTenure: { ...current, connectionId: randomUUID() },
  });
  expect({ ok: result.ok, row: f.object(input.mutation.object.id)?.want }).toEqual({
    ok: false,
    row: undefined,
  });
}, 15000);

it('UR04 [A1a A3] a persisted Sync reply cannot restore the volatile session cursor after a restart', async () => {
  const { h, client, f } = await setup();
  const sync = (seq: number) => h.exchange.exchange(h.connection, inventory(seq));
  await sync(1);
  await sync(2);
  expect((await client.readHostCensus({ databaseKey: f.database, targetId }))?.lastSync.seq).toBe(
    2
  );
  h.renew.mockClear();
  const stop = arm((s) =>
    s.armKillAfterCommitBeforeReply({ databaseKey: f.database, operation: 'core-journal' })
  );
  try {
    const other = f.submit('restart-marker');
    const ended = await within(stop.killed, 5000);
    stop.disarm();
    await other;
    await getCoreWriteTestSeams().awaitWorkerExit(ended.hostIncarnation);
    await vi.waitFor(() => expect(getCoreWriteTestSeams().isHostIsolated(0)).toBe(false), {
      timeout: 5000,
    });
    await observe(sync(1));
    const next = await observe(sync(3));
    expect({ accepted: next.ok, renewals: h.renew.mock.calls.length }).toEqual({
      accepted: false,
      renewals: 0,
    });
  } finally {
    stop.disarm();
  }
}, 25000);

it('UR05 [A3] after an unconfirmed Sync the same connection loses live Run permission', async () => {
  const { h, f } = await setup();
  h.storage.publicationBarrier!.registerActiveConnection(
    f.admission('live').options.expectedTenure
  );
  const stop = arm((s) =>
    s.armKillAfterCommitBeforeReply({ databaseKey: f.database, operation: 'core-journal' })
  );
  try {
    const sync = observe(h.exchange.exchange(h.connection, inventory(1)));
    const ended = await within(stop.killed, 5000);
    stop.disarm();
    expect((await sync).ok).toBe(false);
    await getCoreWriteTestSeams().awaitWorkerExit(ended.hostIncarnation);
    await vi.waitFor(() => expect(getCoreWriteTestSeams().isHostIsolated(0)).toBe(false), {
      timeout: 5000,
    });
    const live = await observe(
      h.exchange.upsertDesiredObject(targetId, {
        id: objectId,
        kind: 'image',
        want: 'run',
        spec: { operation: 'acquire', imageReference: imageDigest },
      })
    );
    expect({ ok: live.ok, row: h.object(objectId)?.want }).toEqual({ ok: false, row: undefined });
  } finally {
    stop.disarm();
  }
}, 25000);

it('UR06 [A2ii] Sync makes no accessor reads before the byte copy', async () => {
  const h = await host();
  const bytes = inventory(1);
  const length = bytes.byteLength;
  let reads = 0;
  Object.defineProperty(bytes, 'byteLength', {
    get() {
      reads++;
      return length;
    },
  });
  await observe(h.exchange.exchange(h.connection, bytes));
  expect(reads).toBe(0);
});

it('UR07 [A2v] joined close honours its own stop even when another listener ends event delivery', async () => {
  const h = await host();
  const f = journal(h, h.readiness.connectionId);
  const client = getControlStoreWorkerClient();
  const release = await f.pause();
  const first = observe(client.close(f.database));
  const controller = new AbortController();
  controller.signal.addEventListener('abort', (event) => event.stopImmediatePropagation(), {
    once: true,
  });
  const next = observe(
    client.close(f.database, undefined, undefined, { signal: controller.signal })
  );
  controller.abort();
  const before = await Promise.race([next, delay(350, 'waiting')]);
  release();
  expect((await first).ok).toBe(true);
  const after = await next;
  expect({ before, after }).toMatchObject({ before: { ok: false }, after: { ok: false } });
});

it('UR08 [A3] switching the active connection before the decision ends pending work from the previous connection', async () => {
  const h = await host();
  const f = journal(h, h.readiness.connectionId);
  const id = 'switch-before-decision';
  const a = f.admission(id);
  const barrier = h.storage.publicationBarrier!;
  barrier.registerActiveConnection(a.options.expectedTenure);
  const pause = arm((s) => s.pauseWorkerAt('before-deciding-cas', f.target(id)));
  const pending = a.send();
  try {
    await within(pause.reached);
    barrier.registerActiveConnection({ ...a.options.expectedTenure, connectionId: randomUUID() });
    expect(barrier.isOriginalConnectionCurrent(a.options.expectedTenure)).toBe(false);
    pause.release();
    const r = await pending;
    expect({ ok: r.ok, row: f.object(id)?.want }).toEqual({ ok: false, row: undefined });
  } finally {
    pause.release();
    pause.disarm();
    await pending;
  }
});

async function statusFixture() {
  const h = await host();
  const revision = await h.exchange.upsertDesiredObject(targetId, {
    id: objectId,
    kind: 'image',
    want: 'run',
    spec: { operation: 'acquire', imageReference: imageDigest },
  });
  const frame = (seq: number) => {
    const body = JSON.parse(inventory(seq).toString()) as {
      appliedRevision: number;
      objects: unknown[];
    };
    // Seq 1 is the original revision. Core refuses an applied revision before it has
    // committed a Sync reply. The apply status is a later seq.
    if (seq > 1) {
      body.appliedRevision = revision;
      body.objects = [success({ digest: imageDigest })];
    }
    return Buffer.from(JSON.stringify(body));
  };
  return { h, frame };
}

it('UR09 [A3] two exchange instances share the same physical Sync turn until renewal', async () => {
  const { h, frame } = await statusFixture();
  const setup = await observe(h.exchange.exchange(h.connection, frame(1)));
  expect(setup.ok).toBe(true);
  const renewalsAtSetup = h.renew.mock.calls.length;
  const second = h.exchangeFor(h.connection, h.readiness);
  const entered = Promise.withResolvers<void>();
  const leave = Promise.withResolvers<void>();
  h.exchange.registerStatusConsumer('image', async () => {
    entered.resolve();
    await leave.promise;
  });
  const first = observe(h.exchange.exchange(h.connection, frame(2)));
  try {
    await within(entered.promise);
    const next = observe(second.exchange(h.connection, frame(3)));
    const before = await Promise.race([
      next.then((r) => (r.ok ? 'accepted' : 'declined')),
      delay(600, 'waiting'),
    ]);
    const cursor = (await h.exchange.readHostCensus(targetId))?.lastSync?.seq;
    const renewed = h.renew.mock.calls.length - renewalsAtSetup;
    leave.resolve();
    expect((await first).ok).toBe(true);
    await next;
    expect({ before, cursor, renewed }).toEqual({
      before: expect.stringMatching(/waiting|declined/),
      cursor: 2,
      renewed: 0,
    });
  } finally {
    leave.resolve();
    await first;
  }
});

it('UR10 [A5] a worker commit through the typed Core journal wakes an exchange subscription', async () => {
  const { h, frame } = await statusFixture();
  const client = getControlStoreWorkerClient();
  const f = journal(h, h.readiness.connectionId);
  const setup = await observe(h.exchange.exchange(h.connection, frame(1)));
  expect(setup.ok).toBe(true);
  const controller = new AbortController();
  const wait = () =>
    h.exchange.waitForObjectStatus(
      targetId,
      objectId,
      (status) => status.phase === 'succeeded',
      controller.signal
    );
  const pending = observe(wait());
  try {
    await delay(400);
    const posted = await client.coreJournalClassified(
      f.database,
      {
        kind: 'host-desired-objects',
        mutation: {
          kind: 'apply-sync',
          targetId,
          inventory: JSON.parse(frame(2).toString()),
          observer: {
            identityId: h.readiness.identityId,
            deploymentId: h.deploymentId,
            receiptStoreId,
          },
        },
      },
      {
        ...f.admission('sync').options,
        originalKey: { kind: 'revision', scope: targetId, key: `sync:${physicalEpoch}:1:2` },
      },
      { observedAt: new Date().toISOString() }
    );
    expect(posted.result.ok).toBe(true);
    expect((await within(wait())).phase).toBe('succeeded');
    expect(await Promise.race([pending.then((r) => r.ok), delay(800, 'waiting')])).toBe(true);
  } finally {
    controller.abort();
    await pending;
  }
});

for (const [caseId, prefix, entry] of [
  ['UR11', 'close-disconnected', 'close-disconnected'],
  ['UR12', 'close-allocated', 'session-close'],
] as const) {
  it(`${caseId} [A4] ${prefix} checks the original allocation target`, async () => {
    const h = await host();
    const res = await h.storage.v2!.submitTargetClose({
      targetId,
      expectedTenure: null,
      deadline: deadlineFromTimeoutMs(5000),
      closeIdentity: {
        entry,
        originalOccurrenceKey: `${prefix}:allocate:host-2:${randomUUID()}`,
        closedGeneration: 1,
        observedAuthorityGeneration: null,
      },
    });
    expect({ ok: res.ok, ready: h.target()?.ready }).toEqual({ ok: false, ready: true });
  });
}

it('UR13 [A1b A4] an original close can be retried with the original tenure after completion', async () => {
  const h = await host();
  const f = journal(h, h.readiness.connectionId);
  const expectedTenure = f.admission('close').options.expectedTenure;
  h.storage.publicationBarrier!.registerActiveConnection(expectedTenure);
  const closeIdentity = {
    entry: 'session-close' as const,
    originalOccurrenceKey: `session-close:${targetId}:1:${randomUUID()}`,
    closedGeneration: 1,
    observedAuthorityGeneration: null,
  };
  const submit = () =>
    h.storage.v2!.submitTargetClose({
      targetId,
      expectedTenure,
      deadline: deadlineFromTimeoutMs(5000),
      closeIdentity,
    });
  const first = await submit();
  expect(first.ok).toBe(true);
  expect(h.target()?.ready).toBe(false);
  const again = await submit();
  expect(again.ok ? 'committed' : again.outcome).toBe('committed');
});

it('UR14 [A2ii] retirement inspection copies its input before reading workspaceId', async () => {
  const h = await host();
  let reads = 0;
  await observe(
    h.storage.owner.admitRetirementInspection({
      get workspaceId() {
        reads++;
        return 'ws_01950000-0000-7000-8000-000000000002';
      },
      incarnationId: 'sbxi_01950000-0000-7000-8000-000000000003',
      targetId,
      originPhysicalEpoch: physicalEpoch,
      timestamp: new Date().toISOString(),
    })
  );
  expect(reads).toBe(0);
});

it('UR15 [A6] cleanup inspection waits for the in-flight Core hold before reading attempt workspace', async () => {
  const h = await host();
  const f = journal(h, h.readiness.connectionId);
  const reads: string[] = [];
  const stopObserving = getCoreWriteTestSeams().observeCoreSnapshot(
    (read: { readonly queryName: string }) => {
      reads.push(read.queryName);
    }
  );
  onTestFinished(stopObserving);
  const release = await f.pause();
  const pending = observe(
    h.storage.owner.commitCleanupOnly({
      attemptId: 'attempt_01950000-0000-7000-8000-000000000004',
      observationHash: `sha256:${'0'.repeat(64)}`,
      target: h.target()!,
      classification: { kind: 'retire-unused' },
      observedAt: new Date().toISOString(),
    })
  );
  const snapshotReads = () => reads.filter((name) => name === 'core.attempt-workspace-id').length;
  const before = await Promise.race([pending.then(() => 'returned'), delay(500, 'waiting')]);
  const atHold = snapshotReads();
  release();
  await within(pending);
  expect({ before, atHold, after: snapshotReads() }).toEqual({
    before: 'waiting',
    atHold: 0,
    after: 1,
  });
});

it('UR16 [A5] an accepted image status wakes its waiter even if the worker stops before the reply', async () => {
  const { h, frame } = await statusFixture();
  const f = journal(h, h.readiness.connectionId);
  const setup = await observe(h.exchange.exchange(h.connection, frame(1)));
  expect(setup.ok).toBe(true);
  const controller = new AbortController();
  const wait = () =>
    h.exchange.waitForObjectStatus(
      targetId,
      objectId,
      (status) => status.phase === 'succeeded',
      controller.signal
    );
  const pending = observe(wait());
  await delay(400);
  const stop = arm((s) =>
    s.armKillAfterCommitBeforeReply({
      databaseKey: f.database,
      operation: 'core-journal',
      originalKey: { kind: 'revision', scope: targetId, key: `sync:${physicalEpoch}:1:2` },
    })
  );
  try {
    const sync = observe(h.exchange.exchange(h.connection, frame(2)));
    const ended = await within(stop.killed, 7000);
    await getCoreWriteTestSeams().awaitWorkerExit(ended.hostIncarnation);
    expect((await sync).ok).toBe(false);
    await vi.waitFor(() => expect(getCoreWriteTestSeams().isHostIsolated(0)).toBe(false), {
      timeout: 12000,
    });
    // After restart the original reader still names the previous opening.
    // Check the committed record through the fixture's independent database handle.
    expect(h.object(objectId)?.lastStatus?.phase).toBe('succeeded');
    expect(await Promise.race([pending.then((r) => r.ok), delay(800, 'waiting')])).toBe(true);
  } finally {
    stop.disarm();
    controller.abort();
    await pending;
  }
});
