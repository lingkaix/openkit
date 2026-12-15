// openkit-test-platform: posix
/// <reference lib="es2024.promise" />
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { allocateEntityId } from '@openkit/protocol';
import type { HostSandboxObjectSpec } from '@openkit/worker-protocol';
import { expect, it, vi } from 'vitest';
import { publishCoreJournal } from '../runtime/core-journal-owner.js';
import { readExecutionJournalInvocation } from '../runtime/execution-journal.js';
import {
  build,
  identity,
  imageDigest,
  objectId,
  openImageSession as open,
  success,
} from '../test-support/core-write-witness-image.fixture.js';
import { writeOpenCoreIdleDeleteIntent } from '../test-support/open-core-idle-delete.js';
import { getControlStoreWorkerClient } from './control-store-worker-client.js';
import { physicalEpoch, targetId } from './core-write-witness-host.fixture.js';
import { journal, observe, within } from './core-write-witness-journal.fixture.js';

const makeSpec = (deleteRequestId = 'a'.repeat(64)): HostSandboxObjectSpec => {
  const incarnationId = allocateEntityId('sbxi');
  const attemptId = allocateEntityId('attempt');
  return {
    incarnationId,
    sandboxId: incarnationId,
    attemptId,
    leaseId: attemptId,
    packageSnapshotId: 'pkg_ds',
    backendSessionId: incarnationId,
    originPhysicalEpoch: physicalEpoch,
    createRequestId: createHash('sha256').update(incarnationId).digest('hex'),
    deleteRequestId,
    imageDigest,
    sandboxBindingRef: `bind-${incarnationId}`,
    sandboxIntegrationBindingRef: `int-${incarnationId}`,
    policyIntent: { additionalNetworkEndpoints: [], additionalFilesystemGrants: [] },
    storage: {
      attachmentGeneration: 1,
      layoutDigest: imageDigest,
      scopeDigest: imageDigest,
      storageRef: `wst_${incarnationId}`,
      targets: [{ target: '/openkit/threads', volumeRef: `vol_${incarnationId}` }],
    },
  };
};
const image = {
  id: objectId,
  kind: 'image',
  want: 'run',
  spec: { operation: 'acquire', imageReference: imageDigest },
} as const;

function buildSpec(body: Buffer) {
  return {
    operation: 'build' as const,
    contextRef: 'source',
    contextDigest: imageDigest,
    dockerfileDigest: `sha256:${createHash('sha256').update(body).digest('hex')}`,
    dockerfileByteLength: body.length,
    arguments: {},
    argumentsDigest: imageDigest,
    egress: [],
    layerLimit: 4,
    outputLimitBytes: 1048576,
    timeLimitSeconds: 60,
  };
}

it('[A-7] Q1 R6: a matching advanceRequestId must not reserve a future sibling admission key', async () => {
  const f = await open();
  const wire = journal(f, f.authority.connectionId!(f.peer.physical)!);
  await f.exchange.upsertDesiredObject(targetId, image);
  const sibling = '2'.repeat(64);
  const { options } = wire.admission(sibling);
  const advanced = await observe(
    publishCoreJournal(
      f.core,
      {
        kind: 'host-desired-objects',
        mutation: {
          kind: 'advance-want',
          advanceRequestId: sibling,
          targetId,
          objectId,
          want: 'absent',
        },
      },
      options
    )
  );
  const admitted = await observe(
    f.exchange.upsertDesiredObject(targetId, { ...image, id: sibling })
  );
  expect(
    { advanced: advanced.ok, sibling: admitted.ok },
    admitted.ok ? 'sibling admitted' : String(admitted.error)
  ).toEqual({
    advanced: expect.any(Boolean),
    sibling: true,
  });
});
it('[B-2] Q2 R8: unknown is not a release proof for an exposed storage object', async () => {
  const f = await open();
  await f.exchange.admitStorageObject({
    operation: 'storage.inspect',
    objectId,
    spec: { operation: 'inspect', storageRef: 'wst_u4', attachmentGeneration: 1 },
  });
  const first = await f.sync(1, 0);
  await f.exchange.withdrawStorageObject(objectId, targetId);
  expect(f.object(objectId)).toMatchObject({ want: 'absent', contactLevel: 1 });
  await f.sync(2, first.revision, {
    id: objectId,
    kind: 'storage',
    phase: 'unknown',
    what: 'effect',
    inspection: 'indeterminate',
    attempt: 1,
  });
  expect(f.object(objectId)?.want).toBe('absent');
});
it('[B-2] Q3 R8: a failed prepared build is not a release proof for an exposed, withdrawn Run', async () => {
  const f = await open();
  const admission = await build(f);
  const first = await f.sync(1, 0);
  expect(first.objects).toContainEqual(expect.objectContaining({ id: objectId, want: 'run' }));
  await f.exchange.withdrawImageObject(objectId, targetId);
  expect(f.object(objectId)).toMatchObject({ contactLevel: 1, want: 'absent' });
  await f.sync(2, first.revision, {
    id: objectId,
    kind: 'image',
    phase: 'failed',
    cause: 'effect_failed',
    residue: 'present',
    attempt: 1,
  });
  const row = f.object(objectId);
  const actual = {
    want: row?.want,
    completed: !!row?.settlementMeta?.completedNativeHandoff,
    native: (await f.receipt())?.outcome.kind,
    revision: admission.revision,
  };
  expect(row?.want, JSON.stringify(actual)).toBe('absent');
});
it('[B-3] Q4 R8: ignoring the sole unreferenced build blob delete must roll back tombstone closure', async () => {
  const f = await open();
  await build(f);
  const first = await f.sync(1, 0);
  const delivered = await f.sync(2, first.revision, success({ digest: imageDigest }));
  const forgotten = f.object(objectId)!;
  expect(forgotten.want).toBe('forget');
  let seq = 3;
  const sent =
    delivered.revision === forgotten.desiredRevision
      ? delivered
      : await f.sync(seq++, delivered.revision, success({ digest: imageDigest }));
  expect(sent.objects).toContainEqual(expect.objectContaining({ id: objectId, want: 'forget' }));
  const blobs = () => f.core.sqlite.prepare('SELECT count(*) FROM host_object_blobs').pluck().get();
  expect(blobs()).toBe(1);
  f.core.sqlite.exec(
    'CREATE TRIGGER skip_prune BEFORE DELETE ON host_object_blobs BEGIN SELECT RAISE(IGNORE); END'
  );
  const ack = await observe(f.sync(seq, sent.revision));
  f.core.sqlite.exec('DROP TRIGGER skip_prune');
  const closed = () =>
    f.core.sqlite
      .prepare('SELECT forgotten_at IS NOT NULL FROM host_desired_objects WHERE object_id=?')
      .pluck()
      .get(objectId);
  const actual = { accepted: ack.ok, closed: closed(), blobs: blobs() };
  expect(actual, JSON.stringify(actual)).toEqual({ accepted: false, closed: 0, blobs: 1 });
});
function buildInput() {
  const body = Buffer.from('FROM scratch\n');
  const spec = buildSpec(body);
  return {
    object: { id: objectId, kind: 'image', want: 'run', spec } as const,
    blob: {
      digest: spec.dockerfileDigest,
      byteLength: body.length,
      contentBase64: body.toString('base64'),
    },
  };
}
it('[B-4] Q5 R10: the typed journal cannot publish Run when the projection cannot pass Native validation', async () => {
  const f = await open();
  const wire = journal(f, f.authority.connectionId!(f.peer.physical)!);
  const { options } = wire.admission(objectId);
  const invalid = { ...identity, operation: 'image.build', inputDigest: 'not-a-digest' };
  const { object, blob } = buildInput();
  const publicAdmission = await observe(
    f.exchange.upsertDesiredObject(targetId, object, invalid, blob)
  );
  expect(publicAdmission.ok).toBe(false);
  const admitted = await observe(
    publishCoreJournal(
      f.core,
      {
        kind: 'host-desired-objects',
        mutation: { kind: 'upsert', targetId, object, blob, settlementMeta: invalid },
      },
      options
    )
  );
  const want = f.object(objectId)?.want;
  if (admitted.ok) {
    const emitted = await f.sync(1, 0);
    expect(emitted.objects).toContainEqual(expect.objectContaining({ id: objectId, want: 'run' }));
    await observe(f.sync(2, emitted.revision, success({ digest: imageDigest })));
  }
  const actual = {
    accepted: admitted.ok,
    want,
    native: !!(await f.receipt()),
    pending: !!f.object(objectId)?.settlementMeta?.pendingNativeHandoff,
  };
  expect(actual, JSON.stringify(actual)).toMatchObject({ accepted: false, want: undefined });
});
it('[B-4/B-5] Q6 R10: a real execution root does not authenticate a caller-invented image step', async () => {
  const f = await open();
  const spec = makeSpec(objectId);
  await writeOpenCoreIdleDeleteIntent(f.core, {
    ...spec,
    targetId,
    deploymentId: f.deploymentId,
    physicalEpoch,
  });
  const ref = { executionId: `idle-cleanup:${objectId}`, stepId: `effect:${objectId}` };
  const state = () =>
    readExecutionJournalInvocation(f.core, {
      execution: { owner: { kind: 'server' }, executionId: ref.executionId },
      stepId: ref.stepId,
    }).state;
  expect(state()).toBe('intent');
  const { object, blob } = buildInput();
  const admitted = await observe(
    f.exchange.upsertDesiredObject(
      targetId,
      object,
      {
        ...identity,
        operation: 'image.build',
        originalExecutionRef: { ...ref, stepId: 'not-a-real-step' },
      },
      blob
    )
  );
  if (!admitted.ok) return;
  const sent = await f.sync(1, 0);
  expect(sent.objects).toContainEqual(expect.objectContaining({ id: objectId, want: 'run' }));
  const result = await observe(f.sync(2, sent.revision, success({ digest: imageDigest })));
  const actual = {
    sync: result.ok,
    native: !!(await f.receipt()),
    completed: !!f.object(objectId)?.settlementMeta?.completedNativeHandoff,
    step: state(),
  };
  expect(actual, JSON.stringify(actual)).toMatchObject({
    native: false,
    completed: false,
    step: 'intent',
  });
});
it('[B-4/B-5] Q7 R10: admission must not leave a pending build with an unresolvable original execution', async () => {
  const f = await open();
  const { object, blob } = buildInput();
  const admitted = await observe(
    f.exchange.upsertDesiredObject(
      targetId,
      object,
      {
        ...identity,
        operation: 'image.build',
        originalExecutionRef: { executionId: randomUUID(), stepId: randomUUID() },
      },
      blob
    )
  );
  if (!admitted.ok) return;
  const sent = await f.sync(1, 0);
  expect(sent.objects).toContainEqual(expect.objectContaining({ id: objectId, want: 'run' }));
  const result = await observe(f.sync(2, sent.revision, success({ digest: imageDigest })));
  const actual = {
    admitted: admitted.ok,
    sync: result.ok,
    native: !!(await f.receipt()),
    pending: !!f.object(objectId)?.settlementMeta?.pendingNativeHandoff,
  };
  expect(actual, JSON.stringify(actual)).not.toMatchObject({
    admitted: true,
    native: false,
    pending: true,
  });
});
it('[A-6] Q8 R7: aborting the snapshot caller does not end a queued physical read at the backup boundary', async () => {
  const f = await open();
  await f.exchange.upsertDesiredObject(targetId, image);
  const db = `core:${f.core.sqlite.name}`;
  const client = getControlStoreWorkerClient();
  const entered = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<string>();
  const post = Worker.prototype.postMessage;
  let resume: (() => void) | undefined;
  const hook = vi.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (
    this: Worker,
    ...args
  ) {
    if (!resume && args[0]?.kind === 'read-snapshot' && args[0].request?.databaseKey === db) {
      const id = args[0].id;
      const listener = (m: { id: number; kind: string; result?: { state: string } }) => {
        if (m.id !== id || m.kind !== 'read-snapshot-reply') return;
        this.off('message', listener);
        reply.resolve(m.result?.state ?? m.kind);
      };
      this.on('message', listener);
      resume = () => post.apply(this, args);
      entered.resolve();
      return;
    }
    post.apply(this, args);
  });
  const caller = new AbortController();
  const read = observe(f.exchange.readDesiredObject(targetId, objectId, caller.signal));
  await within(entered.promise);
  hook.mockRestore();
  caller.abort();
  expect((await within(read)).ok).toBe(false);
  const hold = client.pauseForDataRootBackup(db);
  const before = await Promise.race([hold.then(() => 'held'), delay(100, 'draining')]);
  resume!();
  const result = await within(reply.promise);
  (await within(hold))();
  expect(before, JSON.stringify({ before, result })).toBe('draining');
});
