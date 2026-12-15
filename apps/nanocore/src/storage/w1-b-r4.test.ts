// openkit-test-platform: posix
import { allocateEntityId } from '@openkit/protocol';
import { expect, it } from 'vitest';
import { objectId } from '../test-support/core-write-witness-image.fixture.js';
import { acquireInput, admitImageIntent, owner } from './w1-b-owner.fixture.js';

it('[R4 B-F8] a stale pin cannot publish a Run in a fresh Sync', async () => {
  const f = await owner();
  const admitted = await f.request(acquireInput);
  expect(admitted.ok, admitted.error).toBe(true);
  expect(admitted.changes).toBeGreaterThan(0);
  const before = f.object(objectId);
  expect(before?.contactLevel).toBe(0);
  const result = await f.request(f.inventory(0), { stalePin: true });
  expect.soft(result.ok).toBe(false);
  expect.soft(result.code).toBe('nanohost_object_sync_rejected');
  expect.soft(result.changes).toBe(0);
  if (result.ok) {
    expect
      .soft(result.value?.objects)
      .not.toContainEqual(expect.objectContaining({ id: objectId, want: 'run' }));
  }
  expect(f.object(objectId)?.contactLevel).toBe(0);
  expect(f.object(objectId)).toStrictEqual(before);
});

it.each([2, 3])(
  '[R4 B-F3] first inventory on successor: last committed reply r2, applied r%i',
  async (applied) => {
    const f = await owner();
    await f.send(acquireInput);
    await f.advance();
    const sent = await f.sync(0);
    expect(sent.revision).toBe(2);
    expect(sent.objects).toMatchObject([{ id: objectId, want: 'forget' }]);
    // Two owner-only revisions. No row still has desiredRevision=3; Host never saw it.
    const other = '4'.repeat(64);
    expect(
      (await f.send({ ...acquireInput, object: { ...acquireInput.object, id: other } })).revision
    ).toBe(3);
    expect((await f.advance(other)).revision).toBe(4);
    f.current.connectionGeneration++;
    const result = await f.request(f.inventory(applied));
    if (applied === sent.revision) {
      expect(result.ok, result.error).toBe(true);
      expect(f.object(objectId)?.forgottenAt).toEqual(expect.any(String));
    } else {
      expect(f.object(objectId)?.forgottenAt).toBeNull();
    }
  }
);

it('[R4 B-F7] a lost execution ref must not erase the still-open acquire obligation', async () => {
  const f = await owner();
  await admitImageIntent(f);
  const db = f.core.sqlite;
  const step = () =>
    db
      .prepare(
        "SELECT state FROM control_execution_steps WHERE json_extract(invocation_json,'$.carriage.requestId')=?"
      )
      .get(objectId);
  expect(step()).toEqual({ state: 'intent' });
  expect(
    db
      .prepare(
        "UPDATE host_desired_objects SET settlement_meta_json=json_remove(settlement_meta_json,'$.originalExecutionRef') WHERE object_id=?"
      )
      .run(objectId).changes
  ).toBe(1);
  const wantBefore = f.core.sqlite
    .prepare('SELECT want, forgotten_at FROM host_desired_objects WHERE object_id=?')
    .get(objectId);
  const result = await f.request({
    kind: 'advance-want',
    targetId: acquireInput.targetId,
    objectId,
    want: 'absent',
    advanceRequestId: 'withdraw-r4',
  });
  expect(result.ok).toBe(false);
  expect(result.code).toBe('nanohost_object_protocol_fault');
  expect(step()).toEqual({ state: 'intent' });
  expect(
    f.core.sqlite
      .prepare('SELECT want, forgotten_at FROM host_desired_objects WHERE object_id=?')
      .get(objectId)
  ).toEqual(wantBefore);
});

it('[R4 B-F8] two incomplete Ready observations cannot authorize a fresh Run', async () => {
  const f = await owner();
  const result = await f.request(acquireInput, { missingConnectionId: true });
  expect.soft(result.ok).toBe(false);
  expect(f.object(objectId)).toBeNull();
});

it.each(['lost reference', 'different target epoch'])(
  '[R4 B-F9] a bound image intent cannot be readmitted with %s',
  async (fault) => {
    const f = await owner();
    const meta = await admitImageIntent(f);
    expect(
      f.core.sqlite.prepare('DELETE FROM host_desired_objects WHERE object_id=?').run(objectId)
        .changes
    ).toBe(1);
    const settlementMeta = { ...meta };
    if (fault === 'lost reference') delete settlementMeta.originalExecutionRef;
    else {
      f.current.physicalEpoch = allocateEntityId('hepoch');
      f.current.connectionGeneration++;
    }
    const result = await f.request({ ...acquireInput, settlementMeta });
    expect.soft(result.ok).toBe(false);
    expect(f.object(objectId)).toBeNull();
  }
);
