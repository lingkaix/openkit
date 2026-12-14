import { Worker } from 'node:worker_threads';
import { NANOHOST_OBJECT_EXCHANGE_MAX_BYTES } from '@openkit/worker-protocol';
import Database from 'better-sqlite3';
import { expect, it, vi } from 'vitest';
import { isCoreWriteWireCommandEnvelope } from './core-write-ports.js';
import { nowMonotonicMs } from './core-write-time.js';
import { inventory } from './core-write-witness-host.fixture.js';
import { channel } from './core-write-witness-transport.fixture.js';

it('X5 D1-W9 exchange refuses a real same-sequence digest conflict with 409 and no H1 renewal', async () => {
  const f = await channel();
  const initial = f.renewals();
  expect(await f.peer.sync(inventory())).toBe(200);
  expect(f.renewals()).toBeGreaterThan(initial);
  const before = f.renewals();
  const prior = f.rows();
  expect(prior).toMatchObject([{ last_sync_generation: 1, last_sync_seq: 1 }]);
  expect(await f.peer.sync(inventory(1, 1, 49))).toBe(409);
  expect(f.renewals()).toBe(before);
  expect(f.rows()).toEqual(prior);
});

it('X5 D1-W9 a pre-start SQLite lock expires as Temporary on exchange with 503 and no H1 renewal', async () => {
  const f = await channel();
  const prior = f.renewals();
  const exchange = vi.spyOn(f.dispatch.objectExchange!, 'exchange');
  const post = vi.spyOn(Worker.prototype, 'postMessage');
  const lock = new Database(f.core.sqlite.name, { fileMustExist: true, timeout: 1000 });
  lock.exec('BEGIN EXCLUSIVE');
  try {
    const result = await f.peer.sync(inventory());
    const ended = nowMonotonicMs();
    const posted = post.mock.calls
      .map(([request]) => request)
      .filter(isCoreWriteWireCommandEnvelope)
      .find((request) => request.operation === 'core-journal');
    expect.soft(result).toBe(503);
    const response = exchange.mock.results[0];
    expect(response?.type).toBe('return');
    await expect.soft(response!.value).rejects.toMatchObject({
      outcome: {
        outcomeClass: 'temporary',
        provedNotStarted: true,
        selfClearingCause: 'wal-busy-before-start',
      },
    });
    expect.soft(f.renewals()).toBe(prior);
    expect.soft(f.rows()).toEqual([]);
    expect(
      posted,
      'The exchange must carry the original absolute deadline to the Core writer.'
    ).toBeDefined();
    expect(ended).toBeGreaterThanOrEqual(posted!.deadline.deadlineMs);
  } finally {
    post.mockRestore();
    exchange.mockRestore();
    lock.close();
  }
  expect(f.rows()).toEqual([]);
}, 60000);

it('X1 D1-W1 rejects oversized inventory before parsing or entering Core', async () => {
  const f = await channel();
  const before = f.renewals();
  const post = vi.spyOn(Worker.prototype, 'postMessage');
  try {
    const body = Buffer.alloc(NANOHOST_OBJECT_EXCHANGE_MAX_BYTES + 1, ' ');
    inventory().copy(body);
    expect(await f.peer.sync(body)).toBe(413);
    expect(post.mock.calls.some(([message]) => message.operation === 'core-journal')).toBe(false);
    expect(f.rows()).toEqual([]);
    expect(f.renewals()).toBe(before);
  } finally {
    post.mockRestore();
  }
});
