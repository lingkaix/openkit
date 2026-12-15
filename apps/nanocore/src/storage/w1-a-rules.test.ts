// A-F2 and A-F7. Real Worker and SQLite through the public exchange and transport entry.
import { canonicalJsonText } from '@openkit/protocol';
import { expect, it } from 'vitest';
import {
  createNanoHostObjectExchange,
  NanoHostObjectExchangeError,
} from '../runtime/nanohost-object-exchange.js';
import { reopenAdmittedTestNanoHost } from '../test-support/admitted-nanohost.js';
import { shutdownControlStoreWorkerClient } from './control-store-worker-client.js';
import type { AdmittedNanoHostOwnerV2 } from './core-write-ports.js';
import { deadlineFromTimeoutMs } from './core-write-time.js';
import { host, inventory, targetId } from './core-write-witness-host.fixture.js';
import { observe } from './core-write-witness-journal.fixture.js';
import { transport } from './core-write-witness-transport.fixture.js';

function message(error: unknown): string {
  return error instanceof Error ? error.message : 'refused';
}

function owner(storage: {
  readonly v2?: AdmittedNanoHostOwnerV2 | undefined;
}): AdmittedNanoHostOwnerV2 {
  const reader = storage.v2;
  if (!reader) expect.fail('durable Sync reader is unavailable');
  return reader;
}

async function durableSeq(reader: AdmittedNanoHostOwnerV2): Promise<number | null> {
  const observed = await reader.readCoreSnapshot(
    'nanohost.desired-set',
    { targetId },
    deadlineFromTimeoutMs(10_000)
  );
  if (observed.state === 'value') return observed.value.lastSync?.seq ?? null;
  if (observed.state === 'proved-absent') return null;
  expect.fail(`durable desired set is ${observed.state}`);
}

function refusalCode(error: unknown): string {
  return error instanceof NanoHostObjectExchangeError ? error.code : 'other';
}

function exchangeOn(
  live: Awaited<ReturnType<typeof host>>,
  storage: Awaited<ReturnType<typeof host>>['storage']
) {
  const readiness = { ...live.readiness, nativeStorage: storage };
  return createNanoHostObjectExchange({
    requireExchangeReadiness: (current) => {
      expect(current).toBe(live.connection);
      return readiness;
    },
    readCurrentReadiness: () => readiness,
    readFallbackTargetId: () => targetId,
    readNativeStorage: () => storage,
    readCoreDb: () => live.core,
    onHealthySync: live.renew,
    readSettledPreparedImage: async () => null,
    settlePreparedImage: async () => {},
    createNotEnqueuedError: (_operation, _objectId, text) => new Error(text),
  });
}

async function restartWriter(live: Awaited<ReturnType<typeof host>>) {
  await shutdownControlStoreWorkerClient();
  const storage = (await reopenAdmittedTestNanoHost(live.core)).value;
  const barrier = storage.publicationBarrier;
  const connectionId = live.readiness.connectionId;
  if (!barrier || connectionId === undefined)
    expect.fail('restarted session has no live Ready binding');
  barrier.registerActiveConnection({
    targetId: live.readiness.targetId,
    identityId: live.readiness.identityId,
    deploymentId: live.readiness.deploymentId,
    physicalEpoch: live.readiness.physicalEpoch,
    connectionGeneration: live.readiness.connectionGeneration,
    receiptStoreId: live.readiness.receiptStoreId,
    connectionId,
  });
  return { storage, exchange: exchangeOn(live, storage) };
}

it('[A-F2] Sync 1, heartbeat 2, then Sync 1 is refused as an older durable sequence', async () => {
  const h = await host();
  const sync = (seq: number, lag = 50) => h.exchange.exchange(h.connection, inventory(seq, 1, lag));
  await sync(1);
  await sync(2, 51);
  const cursor = (await h.exchange.readHostCensus(targetId))?.lastSync ?? null;
  const durable = await durableSeq(owner(h.storage));
  h.renew.mockClear();
  const older = await observe(sync(1));
  expect({
    code: older.ok ? 'accepted' : refusalCode(older.error),
    renewals: h.renew.mock.calls.length,
    durable,
    durableAfter: await durableSeq(owner(h.storage)),
    cursorSeq: cursor?.seq ?? null,
    cursorAfter: (await h.exchange.readHostCensus(targetId))?.lastSync ?? null,
  }).toEqual({
    code: 'nanohost_object_sync_rejected',
    renewals: 0,
    durable: 2,
    durableAfter: 2,
    cursorSeq: 2,
    cursorAfter: cursor,
  });
});

it('[A-F2] an equal Sync replays the original reply and writes nothing', async () => {
  const h = await host();
  const body = inventory(1);
  const first = await h.exchange.exchange(h.connection, body);
  const cursor = (await h.exchange.readHostCensus(targetId))?.lastSync ?? null;
  const durable = await durableSeq(owner(h.storage));
  h.renew.mockClear();
  const replay = await observe(h.exchange.exchange(h.connection, body));
  if (!replay.ok) expect.fail(message(replay.error));
  expect({
    reply: canonicalJsonText(replay.value),
    renewals: h.renew.mock.calls.length,
    durable: await durableSeq(owner(h.storage)),
    cursor: (await h.exchange.readHostCensus(targetId))?.lastSync ?? null,
  }).toEqual({
    reply: canonicalJsonText(first),
    renewals: 0,
    durable,
    cursor,
  });
});

it('[A-F2] an equal Sync after a writer restart replays the original reply and writes nothing', async () => {
  const h = await host();
  const body = inventory(1);
  const first = await h.exchange.exchange(h.connection, body);
  const durable = await durableSeq(owner(h.storage));
  const restarted = await restartWriter(h);
  h.renew.mockClear();
  const replay = await observe(restarted.exchange.exchange(h.connection, body));
  if (!replay.ok) expect.fail(message(replay.error));
  expect({
    reply: canonicalJsonText(replay.value),
    renewals: h.renew.mock.calls.length,
    durable: await durableSeq(owner(restarted.storage)),
    cursor: await restarted.exchange.readHostCensus(targetId),
  }).toEqual({
    reply: canonicalJsonText(first),
    renewals: 0,
    durable,
    cursor: null,
  });
});

it('[A-F2] the same Sync sequence with a different input is an input conflict', async () => {
  const h = await host();
  await h.exchange.exchange(h.connection, inventory(1));
  const cursor = (await h.exchange.readHostCensus(targetId))?.lastSync ?? null;
  const durable = await durableSeq(owner(h.storage));
  h.renew.mockClear();
  const changed = await observe(h.exchange.exchange(h.connection, inventory(1, 1, 77)));
  expect({
    code: changed.ok ? 'accepted' : refusalCode(changed.error),
    renewals: h.renew.mock.calls.length,
    durable: await durableSeq(owner(h.storage)),
    cursor: (await h.exchange.readHostCensus(targetId))?.lastSync ?? null,
  }).toEqual({
    code: 'input-conflict',
    renewals: 0,
    durable,
    cursor,
  });
});

it('[A-F7] a second Ready on the same physical connection is refused', async () => {
  const f = await transport();
  const peer = await f.connectPeer();
  expect(await peer.admit()).toMatchObject({ ok: true, connectionGeneration: 1 });
  await peer.ready(1);
  const second = await observe(peer.ready(2));
  expect(second.ok).toBe(false);
  expect(await peer.sync(inventory(1))).toBe(200);
});

it('[A-F7] a Sync on a replaced connection is refused', async () => {
  const f = await transport();
  const first = await f.connectPeer();
  expect(await first.admit()).toMatchObject({ ok: true, connectionGeneration: 1 });
  await first.ready(1);
  expect(await first.sync(inventory(1))).toBe(200);
  const next = await f.connectPeer();
  expect(await next.admit()).toMatchObject({ ok: true, connectionGeneration: 2 });
  await first.close();
  expect(f.authority.mayCarryWork(first.physical)).toBe(false);
  expect(f.authority.mayCarryWork(next.physical)).toBe(true);
  await next.ready(2);
  const stale = await observe(first.sync(inventory(2)));
  expect(stale.ok ? stale.value : 0).not.toBe(200);
  expect(await next.sync(inventory(1, 2))).toBe(200);
});
