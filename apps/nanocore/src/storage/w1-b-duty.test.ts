// openkit-test-platform: posix
import { expect, it } from 'vitest';
import {
  imageDigest,
  objectId,
  success,
} from '../test-support/core-write-witness-image.fixture.js';
import { writeOpenCoreIdleDeleteIntent } from '../test-support/open-core-idle-delete.js';
import { physicalEpoch, targetId } from './core-write-witness-host.fixture.js';
import { admitImageIntent, buildInput, failed, owner, sandboxSpec } from './w1-b-owner.fixture.js';

type Fixture = Awaited<ReturnType<typeof owner>>;
function outbox(f: Fixture, id = objectId) {
  return f.core.sqlite
    .prepare('SELECT * FROM host_native_handoff_outbox WHERE object_id=?')
    .get(id);
}
function step(f: Fixture, requestId = objectId) {
  return f.core.sqlite
    .prepare(`SELECT phase,state FROM control_executions JOIN control_execution_steps ON id=execution_id
 WHERE json_extract(invocation_json,'$.carriage.requestId')=?`)
    .get(requestId);
}

it('[B-F7] no Forget while the live outbox row is pending', async () => {
  const f = await owner();
  await f.send(buildInput);
  const sent = await f.sync(0);
  await f.sync(sent.revision, failed);
  expect(f.object(objectId)?.want).toBe('absent');
  const retained = outbox(f);
  expect(retained).toMatchObject({ state: 'pending', completed_at: null });
  expect(f.object(objectId)?.settlementMeta).not.toHaveProperty('pendingNativeHandoff');
  const result = await f.request(
    f.inventory(sent.revision, {
      id: objectId,
      kind: 'image',
      phase: 'absent',
      proof: { kind: 'operator_fence', attestationRef: 'operator/1' },
    })
  );
  expect(outbox(f)).toStrictEqual(retained);
  // The same fence report must not bypass the duty, even if it is accepted.
  if (result.ok) expect(result.value?.pendingNativeHandoffs).toHaveLength(1);
  expect
    .soft(result.value?.objects)
    .not.toContainEqual(expect.objectContaining({ id: objectId, want: 'forget' }));
  expect(f.object(objectId)?.want).toBe('absent');
});

it('[B-F7] the next mutation cannot erase completed outbox identity', async () => {
  const f = await owner();
  await f.send(buildInput);
  const sent = await f.sync(0);
  await f.sync(sent.revision, success({ digest: imageDigest }));
  const pumped = await f.pump(true);
  expect(pumped.ok, pumped.error).toBe(true);
  expect(pumped.value).not.toBeNull();
  const retained = outbox(f);
  expect(retained).toMatchObject({
    state: 'completed',
    completed_at: expect.any(String),
    result_digest: imageDigest,
  });
  const next = await f.request(f.inventory(0));
  expect(next.ok, next.error).toBe(true);
  expect(outbox(f)).toStrictEqual(retained);
  expect(f.object(objectId)?.settlementMeta).not.toHaveProperty('completedNativeHandoff');
});

it.each(['decidedStepOutcome', 'releaseProved'] as const)(
  '[B-F7] no inferred %s from a retained Forget timestamp',
  async (key) => {
    const f = await owner();
    await f.send(buildInput);
    const sent = await f.sync(0);
    await f.sync(sent.revision, success({ digest: imageDigest }));
    expect((await f.pump(true)).value).not.toBeNull();
    expect(f.object(objectId)).toMatchObject({
      want: 'forget',
      contactLevel: 2,
      settledAt: expect.any(String),
    });
    // A contact-2 row with no Host status is not a legal stored record. The next command refuses it.
    if (key === 'decidedStepOutcome') {
      expect(
        f.core.sqlite
          .prepare('UPDATE host_desired_objects SET last_status_json=NULL WHERE object_id=?')
          .run(objectId).changes
      ).toBe(1);
      const desired = () =>
        f.core.sqlite.prepare('SELECT * FROM host_desired_objects WHERE object_id=?').get(objectId);
      const revision = () => f.core.sqlite.prepare('SELECT * FROM host_desired_revisions').all();
      const beforeDesired = desired();
      const beforeRevision = revision();
      const beforeOutbox = outbox(f);
      expect(beforeDesired).toMatchObject({ want: 'forget', last_status_json: null });
      const next = await f.request(f.inventory(0));
      expect(next.ok, next.error).toBe(false);
      expect(next.code).toBe('nanohost_object_protocol_fault');
      expect(desired()).toEqual(beforeDesired);
      expect(revision()).toEqual(beforeRevision);
      expect(outbox(f)).toStrictEqual(beforeOutbox);
      return;
    }
    const retained = outbox(f);
    expect(retained).toMatchObject({
      state: 'completed',
      completed_at: expect.any(String),
      result_digest: imageDigest,
    });
    const next = await f.request(f.inventory(0));
    expect(next.ok, next.error).toBe(true);
    expect(outbox(f)).toStrictEqual(retained);
    const row = f.object(objectId);
    expect(row?.settlementMeta).not.toHaveProperty(key);
    expect(row?.want).toBe('forget');
  }
);

it('[B-F7] an uncommitted acquire step stops desired and outbox persistence', async () => {
  const f = await owner();
  await admitImageIntent(f);
  const sent = await f.sync(0);
  const before = f.object(objectId);
  expect(step(f)).toMatchObject({ phase: 'open', state: 'intent' });
  const result = await f.request(f.inventory(sent.revision, success({ digest: imageDigest })), {
    noImageWriter: true,
  });
  expect(result.ok).toBe(false);
  expect(result.code).toBe('nanohost_object_protocol_fault');
  expect(result.calls.unsettled).toBe(0);
  expect(step(f)).toMatchObject({ phase: 'open', state: 'intent' });
  expect(outbox(f)).toBeUndefined();
  expect(f.object(objectId)).toStrictEqual(before);
});

it.each(['failure', 'success'])(
  '[B-F11] bound acquire: pump the legitimate %s phase with Native evidence',
  async (outcome) => {
    const f = await owner();
    await admitImageIntent(f);
    const sent = await f.sync(0);
    await f.sync(sent.revision, outcome === 'failure' ? failed : success({ digest: imageDigest }));
    const terminal =
      outcome === 'failure'
        ? { phase: 'closing', state: 'failed' }
        : { phase: 'closed', state: 'completed' };
    expect(step(f)).toEqual(terminal);
    expect(outbox(f)).toMatchObject({ completed_at: null });
    const denied = await f.pump(false);
    expect(denied.calls.native).toBe(1);
    expect(outbox(f)).toMatchObject({ completed_at: null });
    const allowed = await f.pump(true);
    expect(allowed.calls.native).toBe(1);
    expect(step(f)).toEqual(terminal);
    expect(outbox(f)).toMatchObject({
      state: 'completed',
      completed_at: expect.any(String),
      result_digest: outcome === 'failure' ? 'failure:effect_failed' : imageDigest,
    });
    expect(f.object(objectId)?.settlementMeta).not.toHaveProperty('completedNativeHandoff');
  }
);

it.each([false, true])(
  '[B-F12] exact idle Delete does not substitute for Native evidence (%s)',
  async (verified) => {
    const f = await owner();
    const spec = sandboxSpec();
    const id = spec.incarnationId;
    await writeOpenCoreIdleDeleteIntent(f.core, {
      ...spec,
      targetId,
      physicalEpoch,
      deploymentId: f.deploymentId,
    });
    const admitted = await f.send({
      kind: 'upsert',
      targetId,
      object: { id, kind: 'sandbox', want: 'absent', spec },
    });
    const sent = await f.sync(0);
    expect(sent.revision).toBe(admitted.revision);
    expect(sent.objects).toMatchObject([{ id, want: 'absent' }]);
    await f.sync(sent.revision, {
      id,
      kind: 'sandbox',
      phase: 'absent',
      proof: {
        kind: 'exact_stop',
        sandboxId: id,
        incarnationId: id,
        originPhysicalEpoch: physicalEpoch,
        observingPhysicalEpoch: physicalEpoch,
        writerObservation: {},
      },
    });
    expect(step(f, spec.deleteRequestId)).toMatchObject({ state: 'intent' });
    expect(outbox(f, id)).toMatchObject({ completed_at: null });
    expect(f.object(id)?.want).toBe('absent');
    const result = await f.pump(verified, id);
    if (verified) {
      expect(step(f, spec.deleteRequestId)).toMatchObject({ state: 'completed' });
      expect(outbox(f, id)).toMatchObject({ completed_at: expect.any(String) });
      expect(f.object(id)?.want).toBe('forget');
    } else {
      expect.soft(result.calls.native).toBe(1);
      expect.soft(outbox(f, id)).toMatchObject({ completed_at: null });
      expect(f.object(id)?.want).toBe('absent');
    }
  }
);
