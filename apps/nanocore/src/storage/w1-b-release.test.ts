// openkit-test-platform: posix
// SUP-W1-TESTS-B-1215 B-2 / R8. T17–T21 separate joining an effect, release and omission.
import { expect, it } from 'vitest';
import {
  acquire,
  build,
  imageDigest,
  objectId,
  openImageSession as open,
  success,
} from '../test-support/core-write-witness-image.fixture.js';
import { inventory, targetId } from './core-write-witness-host.fixture.js';

const attempt = { id: objectId, kind: 'image', attempt: 1 };
async function settlement(f: Awaited<ReturnType<typeof open>>) {
  const settled = await f.storage.owner.readSnapshot('nanohost.image-settlement', {
    requestId: objectId,
  });
  if (settled.state !== 'ready') {
    throw new Error(`NanoHost image settlement read is ${settled.state}`);
  }
  return settled.value;
}
function handoff(f: Awaited<ReturnType<typeof open>>) {
  return f.core.sqlite
    .prepare(
      'SELECT handoff_kind, state, completed_at FROM host_native_handoff_outbox WHERE object_id=?'
    )
    .get(objectId) as
    | { handoff_kind: string; state: string; completed_at: string | null }
    | undefined;
}
const reports = [
  { label: 'succeeded', status: success({ digest: imageDigest }) },
  ...['none', 'present', 'unknown'].map((residue) => ({
    label: `failed/${residue}`,
    status: { ...attempt, phase: 'failed', cause: 'effect_failed', residue },
  })),
  {
    label: 'unknown',
    status: { ...attempt, phase: 'unknown', what: 'effect', inspection: 'indeterminate' },
  },
  // T19 cancellation joins the attempt but does not yet prove T20 absence.
  {
    label: 'cancelled',
    status: {
      ...attempt,
      phase: 'releasing',
      step: 'cancelled_join',
      startedAtMs: 1,
      deadlineMs: 60000,
    },
  },
];
it('[B-2] omission cannot acknowledge an unsent post-pump Forget', async () => {
  const f = await open();
  const admitted = await build(f);
  const first = await f.sync(1, 0);
  expect(first.objects).toMatchObject([{ id: objectId, want: 'run' }]);
  const reply = await f.sync(2, admitted.revision, success({ digest: imageDigest }));
  expect(reply.objects).toMatchObject([{ id: objectId, want: 'run' }]);
  const row = f.object(objectId)!;
  expect(row.want).toBe('forget');
  expect(row.desiredRevision).toBeGreaterThan(reply.revision);
  expect(row.forgottenAt).toBeNull();
  // A Host can guess the next revision. It cannot have received it in either Run reply.
  const next = await f.sync(3, row.desiredRevision).catch((error: unknown) => {
    expect(error).toMatchObject({ code: 'nanohost_object_protocol_fault' });
    return null;
  });
  expect(f.object(objectId)).toMatchObject({ want: 'forget', forgottenAt: null });
  if (next) expect(next.objects).toMatchObject([{ id: objectId, want: 'forget' }]);
});

const matrix = [0, 1, 2].flatMap((contact) =>
  [false, true].flatMap((withdrawn) => reports.map((report) => ({ contact, withdrawn, ...report })))
);

it.each(matrix)(
  '[B-2] contact=$contact withdrawn=$withdrawn build $label',
  async ({ contact, withdrawn, status }) => {
    const f = await open();
    const admitted = await build(f);
    let seq = 1;
    if (contact >= 1) {
      const sent = await f.sync(seq++, 0);
      expect(sent.objects).toMatchObject([{ id: objectId, want: 'run' }]);
    }
    if (contact === 2) {
      await f.sync(seq++, admitted.revision, {
        ...attempt,
        phase: 'attempting',
        step: 'building',
        startedAtMs: 1,
        deadlineMs: 60000,
      });
    }
    expect(f.object(objectId)).toMatchObject({ contactLevel: contact, want: 'run' });
    if (withdrawn) {
      await f.exchange.withdrawImageObject(objectId, targetId);
      expect(f.object(objectId)).toMatchObject({
        contactLevel: contact,
        want: contact === 0 ? 'forget' : 'absent',
      });
    }

    // A mark-zero cancellation has already retired locally. A late report cannot revive or settle it.
    if (withdrawn && contact === 0) {
      const late = await f.sync(seq, 0, status);
      expect(late.objects).not.toContainEqual(
        expect.objectContaining({ id: objectId, want: 'run' })
      );
      expect(f.object(objectId)?.want).toBe('forget');
      expect(await settlement(f)).toBeNull();
      return;
    }
    // Contact 0 has not emitted. Claiming the local revision is a protocol fault (B-R3).
    if (contact === 0) {
      await expect(f.sync(seq, admitted.revision, status)).rejects.toMatchObject({
        code: 'nanohost_object_protocol_fault',
      });
      expect(f.object(objectId)).toMatchObject({ contactLevel: 0, want: 'run' });
      const settled = await f.storage.owner.readSnapshot('nanohost.image-settlement', {
        requestId: objectId,
      });
      expect(settled).toMatchObject({ state: 'ready', value: null });
      return;
    }
    const reply = await f.sync(seq++, admitted.revision, status);
    const row = f.object(objectId)!;
    expect(row.contactLevel).toBe(2);
    expect(row.forgottenAt).toBeNull();
    if (status.phase === 'failed') {
      expect((await settlement(f))?.outcome).toEqual({
        kind: 'failure',
        failureCode: 'effect_failed',
      });
      expect(handoff(f)).toMatchObject({ state: 'completed', completed_at: expect.any(String) });
      expect(row.settlementMeta).not.toHaveProperty('completedNativeHandoff');
    } else if (status.phase === 'succeeded') {
      expect((await settlement(f))?.outcome).toEqual({ kind: 'success', imageDigest });
    } else {
      expect(await settlement(f)).toBeNull();
    }
    if (status.phase === 'succeeded' && !withdrawn) {
      // The only normal build completion exception. The first reply still predates the pump.
      expect(reply.objects).toMatchObject([{ id: objectId, want: 'run' }]);
      expect(row.want).toBe('forget');
      expect(handoff(f)?.state).not.toBe('pending');
      expect(row.settlementMeta).not.toHaveProperty('pendingNativeHandoff');
      const sent = await f.sync(seq++, reply.revision, status);
      expect(sent.objects).toMatchObject([{ id: objectId, want: 'forget' }]);
      expect(f.object(objectId)?.forgottenAt).toBeNull();
      const closed = await f.sync(seq, sent.revision);
      expect(closed.objects).toEqual([]);
      expect(closed.revision).toBeGreaterThan(sent.revision);
      expect(f.object(objectId)?.forgottenAt).not.toBeNull();
      return;
    }

    // A failed build needs release even without explicit withdrawal. Unknown cannot discharge.
    expect(reply.objects).not.toContainEqual(
      expect.objectContaining({ id: objectId, want: 'forget' })
    );
    if (withdrawn || status.phase === 'failed') expect(row.want).toBe('absent');
    else expect(row.want).not.toBe('forget');
    const next = await f.sync(seq, reply.revision, status);
    expect(next.objects).toMatchObject([{ id: objectId, want: row.want }]);
    expect(f.object(objectId)?.forgottenAt).toBeNull();
  }
);

it.each([
  { ...success({ digest: imageDigest }), residue: 'none' },
  { ...attempt, phase: 'unknown', what: 'effect', inspection: 'indeterminate', residue: 'present' },
  {
    ...attempt,
    phase: 'releasing',
    step: 'cancelled_join',
    startedAtMs: 1,
    deadlineMs: 60000,
    residue: 'unknown',
  },
  { ...attempt, phase: 'cancelled' },
])('[B-2] the wire refuses an unrepresentable $phase report', async (status) => {
  const f = await open();
  await build(f);
  const before = f.object(objectId);
  // Bypass the fixture's validating encoder, not the real exchange decoder.
  const raw = Buffer.from(
    JSON.stringify({ ...JSON.parse(inventory().toString()), objects: [status] })
  );
  await expect(f.exchange.exchange(f.peer.physical, raw)).rejects.toMatchObject({
    status: 400,
    code: 'nanohost_object_sync_invalid',
  });
  expect(f.object(objectId)).toEqual(before);
  expect(await settlement(f)).toBeNull();
});

it('[B-2] an open acquisition duty survives an ambiguous release', async () => {
  const f = await open();
  const a = await acquire(f);
  const admitted = await a.send();
  await f.sync(1, 0);
  await f.exchange.withdrawImageObject(objectId, targetId);
  await f.sync(2, admitted.revision, {
    ...attempt,
    phase: 'unknown',
    what: 'pull',
    inspection: 'indeterminate',
  });
  expect(a.steps()).toMatchObject([{ state: 'intent' }]);
  expect(f.object(objectId)).toMatchObject({ want: 'absent', forgottenAt: null });
  expect(await settlement(f)).toBeNull();
});

it('[B-2] never_started cancels the matching unstarted acquisition before Forget', async () => {
  const f = await open();
  const a = await acquire(f);
  await a.send();
  await f.sync(1, 0);
  const revision = await f.exchange.withdrawImageObject(objectId, targetId);
  expect(f.object(objectId)).toMatchObject({ contactLevel: 1, want: 'absent' });
  const proof = { id: objectId, kind: 'image', phase: 'absent', proof: { kind: 'never_started' } };
  const reply = await f.sync(2, revision, proof);
  expect(a.steps()).toMatchObject([{ state: 'cancelled' }]);
  expect(reply.objects).toMatchObject([{ id: objectId, want: 'forget' }]);
  expect(f.object(objectId)?.forgottenAt).toBeNull();
  expect(await settlement(f)).toBeNull();
});

it('[B-2] even a successful build cannot Forget while Native handoff is pending', async () => {
  let entered = false;
  const f = await open(async () => {
    entered = true;
    throw new Error('interrupt before Native');
  });
  const admitted = await build(f);
  await f.sync(1, 0);
  await expect(f.sync(2, admitted.revision, success({ digest: imageDigest }))).rejects.toThrow();
  expect(entered).toBe(true);
  expect(await settlement(f)).toBeNull();
  expect(f.object(objectId)).toMatchObject({ want: 'run', forgottenAt: null });
  expect(f.object(objectId)?.settlementMeta).not.toHaveProperty('pendingNativeHandoff');
  expect(handoff(f)).toMatchObject({ handoff_kind: 'image-prepared', state: 'pending' });
});
