// openkit-test-platform: posix
// Install the SQLite attempt counter before any owner imports Worker.
import './w1-b-store.fixture.js';
// SUP-W1-TESTS-B-1215 B-3: a single ignored row invalidates the entire physical command.
import { HostDesiredObjectSchema } from '@openkit/worker-protocol';
import { expect, it } from 'vitest';
import { settlePreparedNanoHostImage } from '../app.js';
import { mutateAdmittedTestNanoHost } from '../test-support/admitted-nanohost.js';
import {
  acquire,
  build,
  imageDigest,
  objectId,
  openImageSession as open,
  success,
} from '../test-support/core-write-witness-image.fixture.js';
import { getControlStoreWorkerClient } from './control-store-worker-client.js';
import { targetId } from './core-write-witness-host.fixture.js';
import { observe } from './core-write-witness-journal.fixture.js';
import { countWrites, removeCounters, type Session, snapshot } from './w1-b-store.fixture.js';

const succeeded = success({ digest: imageDigest });
async function settlement(f: Awaited<ReturnType<typeof open>>) {
  const settled = await f.storage.owner.readSnapshot('nanohost.image-settlement', {
    requestId: objectId,
  });
  if (settled.state !== 'ready') {
    throw new Error(`NanoHost image settlement read is ${settled.state}`);
  }
  return settled.value;
}
async function shortCore(f: Session, event: string, command: () => Promise<unknown>) {
  const db = f.core.sqlite;
  const before = snapshot(db);
  const hits = countWrites(db, [event], true);
  try {
    const result = await observe(command());
    expect(hits(), event).toBeGreaterThan(0);
    expect.soft(result.ok, event).toBe(false);
    expect(snapshot(db)).toStrictEqual(before);
  } finally {
    removeCounters(db, [event]);
  }
}

it.each([
  'INSERT ON host_desired_objects',
  'INSERT ON host_desired_revisions',
  'INSERT ON host_object_blobs',
  'INSERT ON idempotency_requests',
])('[B-3] admission rolls back a short %s', async (event) => {
  const f = await open();
  await shortCore(f, event, () => build(f));
  expect(await settlement(f)).toBeNull();
});

it.each(['UPDATE ON host_desired_objects', 'UPDATE OF revision ON host_desired_revisions'])(
  '[B-3] withdrawal rolls back a short %s',
  async (event) => {
    const f = await open();
    await build(f);
    await shortCore(f, event, () => f.exchange.withdrawImageObject(objectId, targetId));
  }
);

it.each(['INSERT ON host_native_handoff_outbox', 'UPDATE OF state ON control_execution_steps'])(
  '[B-3] acquisition settlement rolls back a short %s',
  async (event) => {
    const f = await open();
    const a = await acquire(f);
    const admitted = await a.send();
    const emitted = await f.sync(1, 0);
    expect(emitted.revision).toBe(admitted.revision);
    await shortCore(f, event, () => f.sync(2, emitted.revision, succeeded));
    expect(await settlement(f)).toBeNull();
    expect(a.steps()).toMatchObject([{ state: 'intent' }]);
  }
);

it('[B-3] a short final blob delete rolls back cursor, closure, revision and receipt', async () => {
  const f = await open();
  const admitted = await build(f);
  const emitted = await f.sync(1, 0);
  expect(emitted.revision).toBe(admitted.revision);
  const reply = await f.sync(2, emitted.revision, succeeded);
  const sent = await f.sync(3, reply.revision, succeeded);
  expect(sent.objects).toMatchObject([{ id: objectId, want: 'forget' }]);
  await shortCore(f, 'DELETE ON host_object_blobs', () => f.sync(4, sent.revision));
});

it('[B-3] short Native settlement leaves Native unchanged and the earlier Core decision pending', async () => {
  const f = await open();
  const admitted = await build(f);
  const event = ['INSERT ON worker_image_settlements'];
  const before = await settlement(f);
  const hits = await mutateAdmittedTestNanoHost(f.core, (db) => countWrites(db, event, true));
  try {
    const emitted = await f.sync(1, 0);
    expect(emitted.revision).toBe(admitted.revision);
    const result = await observe(f.sync(2, emitted.revision, succeeded));
    expect(hits()).toBe(1);
    expect.soft(result.ok).toBe(false);
    expect(await settlement(f)).toStrictEqual(before);
    expect(f.object(objectId)).toMatchObject({ want: 'run' });
    expect(f.object(objectId)?.settlementMeta).not.toHaveProperty('pendingNativeHandoff');
    expect(
      f.core.sqlite
        .prepare('SELECT handoff_kind, state FROM host_native_handoff_outbox WHERE object_id=?')
        .get(objectId)
    ).toMatchObject({ handoff_kind: 'image-prepared', state: 'pending' });
  } finally {
    await mutateAdmittedTestNanoHost(f.core, (db) => removeCounters(db, event));
  }
});

it('[B-3] completion short by one rolls back only the final Core command', async () => {
  const f = await open(async (input) => {
    await settlePreparedNanoHostImage(f.core, { state: 'ready', value: f.storage }, input);
    throw new Error('stop after Native commit');
  });
  const admitted = await build(f);
  const emitted = await f.sync(1, 0);
  expect(emitted.revision).toBe(admitted.revision);
  await expect(f.sync(2, emitted.revision, succeeded)).rejects.toThrow();
  const receipt = await settlement(f);
  expect(receipt?.outcome).toEqual({ kind: 'success', imageDigest });
  expect(
    f.core.sqlite
      .prepare('SELECT state FROM host_native_handoff_outbox WHERE object_id=?')
      .get(objectId)
  ).toMatchObject({ state: 'pending' });
  expect(f.object(objectId)?.settlementMeta).not.toHaveProperty('pendingNativeHandoff');
  await shortCore(f, 'UPDATE ON host_native_handoff_outbox', () =>
    getControlStoreWorkerClient().pumpNativeHandoffOutbox({
      databaseKey: `core:${f.core.sqlite.name}`,
      targetId,
      objectId,
      handoffKind: 'image-prepared',
    })
  );
  expect(await settlement(f)).toStrictEqual(receipt);
});

it('[B-3] closing one tombstone must not even attempt a delete of a shared blob', async () => {
  const f = await open();
  await build(f);
  const row = f.object(objectId)!;
  const sibling = '2'.repeat(64);
  const object = HostDesiredObjectSchema.parse({
    id: sibling,
    kind: 'image',
    want: 'run',
    spec: row.spec,
  });
  const db = f.core.sqlite;
  const blob = db
    .prepare(
      'SELECT digest,byte_length AS byteLength,content_base64 AS contentBase64 FROM host_object_blobs'
    )
    .get() as { digest: string; byteLength: number; contentBase64: string };
  await f.exchange.upsertDesiredObject(targetId, object, row.settlementMeta!, blob);
  const live = { kind: 'image', id: sibling, phase: 'queued', waitsFor: [] };
  const emitted = await f.sync(1, 0);
  const reply = await f.sync(2, emitted.revision, succeeded, live);
  const sent = await f.sync(3, reply.revision, succeeded, live);
  expect(sent.objects).toContainEqual(expect.objectContaining({ id: objectId, want: 'forget' }));
  const event = ['DELETE ON host_object_blobs'];
  const count = countWrites(db, event);
  try {
    const remaining = await f.sync(4, sent.revision, live);
    expect(remaining.objects).toStrictEqual([object]);
    expect(count()).toBe(0);
    expect(db.prepare('SELECT digest FROM host_object_blobs').pluck().all()).toEqual([blob.digest]);
  } finally {
    removeCounters(db, event);
  }
});

it.each(['DELETE ON idempotency_requests', 'INSERT ON receipt_prune_horizon'])(
  '[B-3] pruning rolls back a short %s',
  async (event) => {
    const f = await open();
    const client = getControlStoreWorkerClient();
    const key = `core:${f.core.sqlite.name}`;
    const sql = [
      {
        mode: 'run' as const,
        sql: 'UPDATE host_desired_revisions SET revision=revision WHERE 0',
        parameters: [],
      },
    ];
    const originalKey = { kind: 'receipt' as const, scope: key, key: 'b3-prune' };
    expect((await client.write(key, sql, undefined, { originalKey })).disposition).toBe(
      'committed'
    );
    // Flush the first ACK without creating a second receipt or changing a product row.
    expect((await client.write(key, sql)).disposition).toBe('committed');
    expect(
      f.core.sqlite
        .prepare(
          "SELECT expires_at FROM idempotency_requests WHERE request_id='b3-prune' AND acknowledged_at IS NOT NULL"
        )
        .pluck()
        .get()
    ).toEqual(expect.any(String));
    await shortCore(f, event, () =>
      client.transition(key, {
        kind: 'command-receipt',
        stage: 'maintenance',
        scope: { coreId: 'server' },
        referenceTime: new Date(Date.now() + 90 * 86400000).toISOString(),
      })
    );
  }
);
