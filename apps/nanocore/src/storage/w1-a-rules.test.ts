// A-F2 and A-F7. Real Worker and SQLite through the public exchange and transport entry.
import { expect, it } from 'vitest';
import { NanoHostObjectExchangeError } from '../runtime/nanohost-object-exchange.js';
import { host, inventory, targetId } from './core-write-witness-host.fixture.js';
import { observe } from './core-write-witness-journal.fixture.js';
import { transport } from './core-write-witness-transport.fixture.js';

function message(error: unknown): string {
  return error instanceof Error ? error.message : 'refused';
}

it('[A-F2] an earlier Sync receipt replays after the live cursor moves and does not rewrite that cursor', async () => {
  const h = await host();
  const sync = (seq: number, lag = 50) => h.exchange.exchange(h.connection, inventory(seq, 1, lag));
  const first = await sync(1);
  await sync(2, 51);
  const census = () => h.exchange.readHostCensus(targetId);
  expect((await census())?.lastSync?.seq).toBe(2);
  h.renew.mockClear();
  const replay = await observe(sync(1));
  if (!replay.ok) expect.fail(message(replay.error));
  expect({ revision: replay.value.revision, objects: replay.value.objects }).toEqual({
    revision: first.revision,
    objects: first.objects,
  });
  expect((await census())?.lastSync?.seq).toBe(2);
  expect(h.renew).not.toHaveBeenCalled();
  const again = await observe(sync(2, 51));
  if (!again.ok) expect.fail(message(again.error));
  expect(again.value.revision).toBe(first.revision);
  expect(h.renew).not.toHaveBeenCalled();
  expect((await census())?.lastSync?.seq).toBe(2);
});

it('[A-F2] a different body for an earlier Sync is an input conflict before the live cursor is consulted', async () => {
  const h = await host();
  const sync = (seq: number, lag = 50) => h.exchange.exchange(h.connection, inventory(seq, 1, lag));
  await sync(1);
  await sync(2, 51);
  h.renew.mockClear();
  const changed = await observe(sync(1, 77));
  expect(changed.ok).toBe(false);
  if (changed.ok || !(changed.error instanceof NanoHostObjectExchangeError)) {
    expect.fail(changed.ok ? 'changed body was accepted' : message(changed.error));
  }
  expect(changed.error.code).toBe('input-conflict');
  expect((await h.exchange.readHostCensus(targetId))?.lastSync?.seq).toBe(2);
  expect(h.renew).not.toHaveBeenCalled();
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
