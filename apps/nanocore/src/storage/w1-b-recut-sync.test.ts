// openkit-test-platform: posix
import { expect, it } from 'vitest';
import { objectId } from '../test-support/core-write-witness-image.fixture.js';
import { targetId } from './core-write-witness-host.fixture.js';
import { observe } from './core-write-witness-journal.fixture.js';
import { acquireInput } from './w1-b-inputs.fixture.js';
import { type Journal, openJournal, snapshot } from './w1-b-recut.fixture.js';

const absent = { id: objectId, kind: 'image', phase: 'absent', proof: { kind: 'never_started' } };
function durable(f: Journal) {
  return f.db.prepare('SELECT * FROM host_desired_revisions WHERE target_id=?').get(targetId);
}
it('[B-R2] empty 1, 2, duplicate 2, 3: original bytes, no replay changes and durable progress', async () => {
  const f = await openJournal();
  expect(await f.sync(1)).toMatchObject({ objects: [] });
  expect(durable(f)).toMatchObject({ last_sync_seq: 1 });
  const command = f.report(2);
  const first = await f.raw(command);
  expect(JSON.parse(first.result!)).toMatchObject({ objects: [] });
  expect.soft(durable(f)).toMatchObject({ last_sync_seq: 2 });
  const before = snapshot(f.db);
  const replay = await f.raw(command);
  expect(replay.result).toBe(first.result);
  expect(snapshot(f.db)).toStrictEqual(before);
  expect(await f.sync(3)).toMatchObject({ objects: [] });
  expect(durable(f)).toMatchObject({ last_sync_seq: 3 });
});

it.each(['last_sync_epoch', 'last_sync_generation', 'last_sync_seq', 'last_sync_digest'])(
  '[B-R1] refuse partial coordinate: missing %s',
  async (column) => {
    const f = await openJournal();
    await f.sync(1);
    expect(durable(f)).toMatchObject({ [column]: expect.anything() });
    expect(
      f.db
        .prepare(`UPDATE host_desired_revisions SET ${column}=NULL WHERE target_id=?`)
        .run(targetId).changes
    ).toBe(1);
    await f.refuse(f.report(2));
  }
);

it('[B-R4] same Epoch, new generation, empty set: advance the reply revision', async () => {
  const f = await openJournal();
  const first = await f.sync(1);
  expect(first.objects).toEqual([]);
  await f.reconnect();
  const next = await f.sync(1);
  expect(next.objects).toEqual([]);
  expect(next.revision).toBeGreaterThan(first.revision);
  expect(durable(f)).toMatchObject({ revision: next.revision, last_sync_generation: 2 });
});

it('[B-R3] Epoch 2 cannot borrow r2 sent only on Epoch 1', async () => {
  const f = await openJournal();
  await f.send(acquireInput);
  await f.withdraw(objectId);
  expect(await f.sync(1)).toMatchObject({ revision: 2 });
  await f.reconnect('hepoch_01950000-0000-7000-8000-000000000002');
  await f.refuse(f.report(1, 2));
  expect(await f.sync(1, 0)).toMatchObject({ kind: 'apply-sync' });
});

async function withdrawAfterRun(f: Journal) {
  await f.send(acquireInput);
  expect(await f.sync(1)).toMatchObject({ revision: 1, objects: [{ id: objectId, want: 'run' }] });
  expect(await f.withdraw(objectId)).toMatchObject({ revision: 2 });
}

it('[B-R3] all closed: empty r4 remains acknowledgeable on reconnect', async () => {
  const f = await openJournal();
  await withdrawAfterRun(f);
  // The Run was sent at r1. An empty inventory may claim only applied 0 until that Run is reported.
  expect(await f.sync(2, 0)).toMatchObject({ revision: 2, objects: [{ want: 'absent' }] });
  expect(f.object(objectId)?.want).not.toBe('forget');
  expect(await f.sync(3, 2, absent)).toMatchObject({ revision: 3, objects: [{ want: 'forget' }] });
  expect(await f.sync(4, 3)).toMatchObject({ revision: 4, objects: [] });
  expect(f.object(objectId)?.forgottenAt).toEqual(expect.any(String));
  const sent = durable(f);
  await f.reconnect();
  expect(await f.sync(1, 4)).toMatchObject({ objects: [] });
  expect(sent).toMatchObject({ last_sent_revision: 4, last_sync_seq: 4 });
  expect(durable(f)).toMatchObject({ last_sync_seq: 1, last_sync_generation: 2 });
});

it('[V-5] never_started requires appliedDesiredRevision on the raw inventory', async () => {
  const f = await openJournal();
  await withdrawAfterRun(f);
  expect(await f.sync(2, 0)).toMatchObject({ revision: 2, objects: [{ want: 'absent' }] });
  const request = f.report(3, 2, absent);
  const { appliedRevision: _, ...inventory } = request.inventory;
  await f.refuse({ ...request, inventory });
  expect(f.object(objectId)?.want).toBe('absent');
  expect(await f.sync(3, 2, absent)).toMatchObject({ objects: [{ want: 'forget' }] });
});

it.each([2, 4])(
  '[B-R3] local withdrawal r2, first Absent sent r4, never_started applied r%i',
  async (applied) => {
    const f = await openJournal();
    await withdrawAfterRun(f);
    const id = '4'.repeat(64);
    await f.send({ ...acquireInput, object: { ...acquireInput.object, id } });
    await f.withdraw(id);
    // applied 0 emits both Absents. The first Absent is sent here, at reply revision 4.
    const sent = await f.sync(2, 0);
    expect(sent.revision).toBe(4);
    expect(sent.objects).toContainEqual(expect.objectContaining({ id: objectId, want: 'absent' }));
    const before = snapshot(f.db);
    const sibling = { id, kind: 'image' as const, phase: 'queued' as const, waitsFor: [] };
    const result = await observe(f.sync(3, applied, absent, sibling));
    if (!result.ok) {
      expect(applied).toBe(2);
      expect(result.error).toMatchObject({ code: 'nanohost_object_sync_rejected' });
      expect(snapshot(f.db)).toStrictEqual(before);
    } else {
      expect(result.value.objects).toContainEqual(
        expect.objectContaining({ id: objectId, want: applied === 4 ? 'forget' : 'absent' })
      );
    }
    expect(f.object(objectId)?.want).toBe(applied === 4 ? 'forget' : 'absent');
  }
);

it('[B-R3] omitting an applied active Run is a protocol fault', async () => {
  const f = await openJournal();
  await f.send(acquireInput);
  const sent = await f.sync(1, 0);
  expect(sent.objects).toContainEqual(expect.objectContaining({ id: objectId, want: 'run' }));
  expect(sent.revision).toBeGreaterThan(0);
  const before = snapshot(f.db);
  await f.refuse(f.report(2, sent.revision));
  expect(snapshot(f.db)).toStrictEqual(before);
  expect(f.object(objectId)?.want).toBe('run');
});
