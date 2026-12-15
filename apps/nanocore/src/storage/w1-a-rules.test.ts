// A-F2 and A-F7. Real Worker and SQLite through the public exchange and transport entry.
import { canonicalJsonText } from '@openkit/protocol';
import { expect, it } from 'vitest';
import {
  createNanoHostObjectExchange,
  NanoHostObjectExchangeError,
} from '../runtime/nanohost-object-exchange.js';
import { reopenAdmittedTestNanoHost } from '../test-support/admitted-nanohost.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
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

const quietSql = [
  {
    mode: 'run' as const,
    sql: 'UPDATE host_desired_revisions SET revision=revision WHERE 0',
    parameters: [],
  },
];

function arm(db: { exec(sql: string): unknown }, event: string) {
  db.exec(`CREATE TRIGGER a_f2_short BEFORE ${event} BEGIN SELECT RAISE(IGNORE); END`);
  return () => db.exec('DROP TRIGGER IF EXISTS a_f2_short');
}

function scalar(db: Awaited<ReturnType<typeof host>>['core']['sqlite'], sql: string, id?: string) {
  const query = db.prepare(sql).pluck();
  return id === undefined ? query.get() : query.get(id);
}

it('[A-F2] Sync 1, heartbeat 2, then Sync 1 is refused as an older durable sequence', async () => {
  const h = await host();
  const beat = inventory(2, 1, 51);
  const sync = (seq: number) => h.exchange.exchange(h.connection, inventory(seq));
  const first = await sync(1);
  const heartbeat = await h.exchange.exchange(h.connection, beat);
  const durableBefore = await durableSeq(owner(h.storage));
  h.renew.mockClear();
  const older = await observe(sync(1));
  expect({
    code: older.ok ? 'accepted' : refusalCode(older.error),
    renewals: h.renew.mock.calls.length,
    durableBefore,
    durableAfter: await durableSeq(owner(h.storage)),
  }).toEqual({
    code: 'nanohost_object_sync_rejected',
    renewals: 0,
    durableBefore: 2,
    durableAfter: 2,
  });
  const again = await observe(h.exchange.exchange(h.connection, beat));
  if (!again.ok) expect.fail(message(again.error));
  expect({
    reply: canonicalJsonText(again.value),
    revision: again.value.revision,
    renewals: h.renew.mock.calls.length,
    durable: await durableSeq(owner(h.storage)),
  }).toEqual({
    reply: canonicalJsonText(heartbeat),
    revision: first.revision,
    renewals: 0,
    durable: 2,
  });
});

it('[A-F2] an equal Sync replays the original reply and the next seq commits', async () => {
  const h = await host();
  const body = inventory(1);
  const first = await h.exchange.exchange(h.connection, body);
  expect(await durableSeq(owner(h.storage))).toBe(1);
  h.renew.mockClear();
  const replay = await observe(h.exchange.exchange(h.connection, body));
  if (!replay.ok) expect.fail(message(replay.error));
  expect({
    reply: canonicalJsonText(replay.value),
    renewals: h.renew.mock.calls.length,
    durable: await durableSeq(owner(h.storage)),
  }).toEqual({
    reply: canonicalJsonText(first),
    renewals: 0,
    durable: 1,
  });
  await h.exchange.exchange(h.connection, inventory(2));
  expect(await durableSeq(owner(h.storage))).toBe(2);
});

it('[A-F2] an equal Sync after a writer restart replays, then the next seq commits', async () => {
  const h = await host();
  const body = inventory(1);
  const first = await h.exchange.exchange(h.connection, body);
  const restarted = await restartWriter(h);
  expect(await durableSeq(owner(restarted.storage))).toBe(1);
  h.renew.mockClear();
  const replay = await observe(restarted.exchange.exchange(h.connection, body));
  if (!replay.ok) expect.fail(message(replay.error));
  expect({
    reply: canonicalJsonText(replay.value),
    renewals: h.renew.mock.calls.length,
    durable: await durableSeq(owner(restarted.storage)),
  }).toEqual({
    reply: canonicalJsonText(first),
    renewals: 0,
    durable: 1,
  });
  await restarted.exchange.exchange(h.connection, inventory(2));
  expect(await durableSeq(owner(restarted.storage))).toBe(2);
});

it('[A-F2] the same Sync sequence with a different input is an input conflict', async () => {
  const h = await host();
  await h.exchange.exchange(h.connection, inventory(1));
  expect(await durableSeq(owner(h.storage))).toBe(1);
  h.renew.mockClear();
  const changed = await observe(h.exchange.exchange(h.connection, inventory(1, 1, 77)));
  expect({
    code: changed.ok ? 'accepted' : refusalCode(changed.error),
    renewals: h.renew.mock.calls.length,
    durable: await durableSeq(owner(h.storage)),
  }).toEqual({
    code: 'input-conflict',
    renewals: 0,
    durable: 1,
  });
});

it.each(['insert', 'ack', 'prune', 'horizon'] as const)(
  '[A-F2] a short receipt %s rolls back the Core command',
  async (kind) => {
    const h = await host();
    const client = getControlStoreWorkerClient();
    const key = `core:${h.core.sqlite.name}`;
    if (kind === 'insert') {
      expect(
        (
          await client.write(key, [
            { mode: 'run', sql: 'CREATE TABLE receipt_effect(n INTEGER)', parameters: [] },
          ])
        ).disposition
      ).toBe('committed');
      const drop = arm(h.core.sqlite, 'INSERT ON idempotency_requests');
      try {
        const wrote = await observe(
          client.write(
            key,
            [{ mode: 'run', sql: 'INSERT INTO receipt_effect(n) VALUES (1)', parameters: [] }],
            undefined,
            { originalKey: { kind: 'receipt', scope: key, key: 'short-insert' } }
          )
        );
        expect({
          accepted: wrote.ok,
          rows: scalar(h.core.sqlite, 'SELECT count(*) FROM receipt_effect'),
          receipt: scalar(
            h.core.sqlite,
            "SELECT count(*) FROM idempotency_requests WHERE request_id='short-insert'"
          ),
        }).toEqual({ accepted: false, rows: 0, receipt: 0 });
      } finally {
        drop();
      }
      return;
    }
    if (kind === 'ack') {
      expect(
        (
          await client.write(
            key,
            [{ mode: 'run', sql: 'CREATE TABLE ack_effect(n INTEGER)', parameters: [] }],
            undefined,
            { originalKey: { kind: 'receipt', scope: key, key: 'short-ack' } }
          )
        ).disposition
      ).toBe('committed');
      expect(
        scalar(
          h.core.sqlite,
          'SELECT acknowledged_at FROM idempotency_requests WHERE request_id=?',
          'short-ack'
        )
      ).toBeNull();
      const drop = arm(h.core.sqlite, 'UPDATE OF acknowledged_at ON idempotency_requests');
      try {
        const wrote = await observe(
          client.write(key, [
            { mode: 'run', sql: 'INSERT INTO ack_effect(n) VALUES (1)', parameters: [] },
          ])
        );
        expect({
          accepted: wrote.ok,
          rows: scalar(h.core.sqlite, 'SELECT count(*) FROM ack_effect'),
          acknowledged: scalar(
            h.core.sqlite,
            'SELECT acknowledged_at FROM idempotency_requests WHERE request_id=?',
            'short-ack'
          ),
        }).toEqual({ accepted: false, rows: 0, acknowledged: null });
      } finally {
        drop();
      }
      return;
    }
    const requestId = kind === 'prune' ? 'short-prune' : 'short-horizon';
    const originalKey = { kind: 'receipt' as const, scope: key, key: requestId };
    expect((await client.write(key, quietSql, undefined, { originalKey })).disposition).toBe(
      'committed'
    );
    expect((await client.write(key, quietSql)).disposition).toBe('committed');
    expect(
      scalar(
        h.core.sqlite,
        'SELECT expires_at FROM idempotency_requests WHERE request_id=? AND acknowledged_at IS NOT NULL',
        requestId
      )
    ).toEqual(expect.any(String));
    const drop = arm(
      h.core.sqlite,
      kind === 'prune' ? 'DELETE ON idempotency_requests' : 'INSERT ON receipt_prune_horizon'
    );
    try {
      const pruned = await observe(
        client.transition(key, {
          kind: 'command-receipt',
          stage: 'maintenance',
          scope: { coreId: 'server' },
          referenceTime: new Date(Date.now() + 90 * 86400000).toISOString(),
        })
      );
      expect({
        accepted: pruned.ok,
        rows: scalar(
          h.core.sqlite,
          'SELECT count(*) FROM idempotency_requests WHERE request_id=?',
          requestId
        ),
        horizon: scalar(
          h.core.sqlite,
          'SELECT count(*) FROM receipt_prune_horizon WHERE prune_generation>0'
        ),
      }).toEqual({ accepted: false, rows: 1, horizon: 0 });
    } finally {
      drop();
    }
  }
);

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
