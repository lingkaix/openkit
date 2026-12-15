// openkit-test-platform: posix

import { allocateEntityId } from '@openkit/protocol';
import { expect, it } from 'vitest';
import { readAdmittedTestNanoHost } from '../test-support/admitted-nanohost.js';
import {
  imageDigest,
  objectId,
  success,
} from '../test-support/core-write-witness-image.fixture.js';
import { physicalEpoch, targetId } from './core-write-witness-host.fixture.js';
import { acquireInput, buildInput, failed, owner, sandboxSpec } from './w1-b-owner.fixture.js';

function handoff(f: Awaited<ReturnType<typeof owner>>) {
  return f.core.sqlite
    .prepare(
      'SELECT state, result_digest, completed_at FROM host_native_handoff_outbox WHERE object_id=?'
    )
    .get(objectId);
}

it('[B-F3] never_started cannot acknowledge an unsent withdrawal', async () => {
  const f = await owner();
  await f.send(acquireInput);
  const sent = await f.sync(0);
  expect(sent.objects).toMatchObject([{ id: objectId, want: 'run' }]);
  const withdrawn = await f.advance();
  expect(withdrawn.revision).toBeGreaterThan(sent.revision);
  expect(f.object(objectId)).toMatchObject({ want: 'absent', contactLevel: 1 });
  const report = { id: objectId, kind: 'image', phase: 'absent', proof: { kind: 'never_started' } };
  await f.request(f.inventory(withdrawn.revision, report));
  expect(f.object(objectId)).toMatchObject({ want: 'absent', forgottenAt: null });
});

it.each(['withdraw first', 'withdraw before pump', 'normal success', 'failed build'])(
  '[B-F5] success is not a release proof: %s',
  async (order) => {
    const f = await owner();
    await f.send(buildInput);
    const sent = await f.sync(0);
    expect(sent.objects).toMatchObject([{ want: 'run' }]);
    if (order === 'withdraw first') await f.advance();
    await f.sync(
      sent.revision,
      order === 'failed build' ? failed : success({ digest: imageDigest })
    );
    expect(handoff(f)).toMatchObject({
      state: 'pending',
      result_digest: order === 'failed build' ? 'failure:effect_failed' : imageDigest,
    });
    expect(f.object(objectId)?.settlementMeta).not.toHaveProperty('pendingNativeHandoff');
    if (order === 'withdraw before pump') {
      await f.advance();
      expect(f.object(objectId)?.want).toBe('absent');
    }
    const result = await f.pump(true);
    expect(result.calls.native).toBe(1);
    expect(result.value).not.toBeNull();
    expect(handoff(f)).toMatchObject({ state: 'completed', completed_at: expect.any(String) });
    expect(f.object(objectId)?.settlementMeta).not.toHaveProperty('completedNativeHandoff');
    expect(f.object(objectId)?.want).toBe(order === 'normal success' ? 'forget' : 'absent');
  }
);

it('[B-F6] an unresolved operator attestation cannot release a contacted object', async () => {
  const f = await owner();
  await f.send(acquireInput);
  const sent = await f.sync(0);
  await f.advance();
  expect(f.object(objectId)).toMatchObject({ want: 'absent', contactLevel: 1 });
  await f.request(
    f.inventory(sent.revision, {
      id: objectId,
      kind: 'image',
      phase: 'absent',
      proof: { kind: 'operator_fence', attestationRef: 'missing-attestation' },
    })
  );
  expect(f.object(objectId)?.want).toBe('absent');
});

it('[B-F6] replacement needs a durable fence of the originating physical epoch', async () => {
  const f = await owner();
  const spec = sandboxSpec();
  const id = spec.incarnationId;
  await f.send({ kind: 'upsert', targetId, object: { id, kind: 'sandbox', want: 'run', spec } });
  const sent = await f.sync(0);
  await f.advance(id);
  expect(f.object(id)).toMatchObject({ want: 'absent', contactLevel: 1 });
  const fence = readAdmittedTestNanoHost(f.core, (db) =>
    db
      .prepare(
        'SELECT fenced_by_epoch FROM nanohost_physical_epochs WHERE deployment_id=? AND runtime_target_id=? AND physical_epoch=?'
      )
      .get(f.deploymentId, targetId, physicalEpoch)
  );
  expect(fence).toEqual({ fenced_by_epoch: null });
  // Present the successor observation without adding the durable predecessor fence.
  const next = allocateEntityId('hepoch');
  f.current.physicalEpoch = next;
  f.current.connectionGeneration++;
  await f.request(
    f.inventory(sent.revision, {
      id,
      kind: 'sandbox',
      phase: 'absent',
      proof: {
        kind: 'epoch_replacement',
        originPhysicalEpoch: physicalEpoch,
        observingPhysicalEpoch: next,
        fenceRef: 'unverified',
      },
    })
  );
  expect(f.object(id)?.want).toBe('absent');
});
