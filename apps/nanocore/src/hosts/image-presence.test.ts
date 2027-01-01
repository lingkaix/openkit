// openkit-test-platform: posix
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import {
  HostImageAcquireSpecSchema,
  HostImageBuildSpecSchema,
  HostImageInspectSpecSchema,
  HostImagePresenceResultSchema,
  type HostObjectStatus,
} from '@openkit/worker-protocol';
import { afterEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createWorkerEnvironmentRuntimeEffects } from '../runtime/worker-environment-runtime-effects.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import {
  getCoreStorageClient,
  shutdownAllCoreStorageClients,
} from '../storage/core-write-entry.js';
import { deadlineFromTimeoutMs } from '../storage/core-write-time.js';
import { sealDataRootBackup } from '../workspace/data-root-backup.js';
import { captureDataRoot } from '../workspace/data-root-capture.js';
import { restoreDataRootBackup } from '../workspace/data-root-restore.js';
import {
  readNanoHostDesiredObjectOffMain,
  readNanoHostDesiredSetOffMain,
} from './nanohost-desired-objects-storage-ops.js';
import { workerEnvironmentEffectRequestId } from './nanohost-effect-identity.js';
import {
  answeringHost,
  closeImageHosts,
  connectedHost,
  digest,
  imageHostRoot,
  noAnswer,
  targetId,
} from './test-support/image-host.js';

afterEach(closeImageHosts);

const presence = (objectId: string) => ({
  targetId,
  objectId,
  operation: 'image.presence' as const,
  spec: { operation: 'presence' as const, imageDigest: digest },
});
const answer = (id: string): HostObjectStatus => ({
  id,
  kind: 'image',
  phase: 'succeeded',
  attempt: 1,
  result: { digest, presence: 'present' },
});

// A-EVO-83 and FORMAT-02. Preserve the closed set recognized before the presence operation.
const earlierImage = z.discriminatedUnion('operation', [
  HostImageAcquireSpecSchema,
  HostImageBuildSpecSchema,
  HostImageInspectSpecSchema,
]);

it('keeps earlier rows and requires the matching reader from the first presence write through Forget and whole-root restore', async () => {
  const { root, dataRoot, exchange, sync, read } = await connectedHost();
  const oldId = 'a'.repeat(64);
  await exchange.admitImageObject({
    targetId,
    objectId: oldId,
    operation: 'image.inspect',
    spec: { operation: 'inspect', imageDigest: digest },
  });
  const prior = await read(oldId);
  expect(earlierImage.safeParse(prior?.spec).success).toBe(true);
  const id = 'b'.repeat(64);
  await exchange.admitImageObject(presence(id));
  const unsent = await read(id);
  expect(unsent).toMatchObject({
    want: 'run',
    contactLevel: 0,
    forgottenAt: null,
    spec: presence(id).spec,
  });
  expect(earlierImage.safeParse(unsent?.spec).success).toBe(false);
  await sync();
  const inspect: HostObjectStatus = {
    id: oldId,
    kind: 'image',
    phase: 'queued',
    waitsFor: ['exec:aggregate'],
  };
  const reply = await sync(inspect, answer(id));
  expect(reply).toContainEqual(expect.objectContaining({ id, want: 'forget' }));
  expect((await read(id))?.forgottenAt).toBeNull();
  await sync(inspect);
  const forgotten = await read(id);
  expect(forgotten?.forgottenAt).toEqual(expect.any(String));
  expect(forgotten?.lastStatus).toEqual(answer(id));
  expect(forgotten?.specDigest).toBe(unsent?.specDigest);
  expect(earlierImage.safeParse(forgotten?.spec).success).toBe(false);
  await expect(exchange.runImageObject(presence(id))).rejects.toMatchObject({
    code: 'recovery_required',
  });
  const activeId = 'c'.repeat(64);
  await exchange.admitImageObject(presence(activeId));
  const active = await read(activeId);
  expect(active).toMatchObject({ want: 'run', contactLevel: 0 });
  const old = await read(oldId);
  expect(old?.specDigest).toBe(prior?.specDigest);
  await shutdownAllCoreStorageClients();
  const backupRoot = join(root, 'backup');
  const destination = imageHostRoot();
  const restored = join(destination, 'restored');
  const captured = await captureDataRoot({ dataRoot, backupRoot, earlier: null, isHeld: true });
  await sealDataRootBackup({
    backupRoot,
    captured,
    backupId: 'drb_00000000-0000-72d0-89a7-67474a8170dc',
    startedAt: new Date().toISOString(),
  });
  await restoreDataRootBackup({ backupRoot, dataRoot: restored, replaces: 'none' });
  for (const copy of [dataRoot, restored]) {
    const list = await readNanoHostDesiredSetOffMain(copy, targetId);
    expect(list.records.map((r) => r.objectId).sort()).toEqual([oldId, activeId]);
    expect(await readNanoHostDesiredObjectOffMain(copy, targetId, id)).toEqual(forgotten);
    expect(await readNanoHostDesiredObjectOffMain(copy, targetId, activeId)).toEqual(active);
    expect(await readNanoHostDesiredObjectOffMain(copy, targetId, oldId)).toEqual(old);
  }
});

it('requires a fresh synchronized connection through acknowledged Forget and rejects replay in the next generation', async () => {
  const { exchange, sync, connect, read } = await connectedHost();
  const id = 'd'.repeat(64);
  const running = exchange.runImageObject(presence(id));
  const refusal = expect(running).rejects.toMatchObject({ code: 'recovery_required' });
  await expect.poll(() => read(id)).toMatchObject({ want: 'run', contactLevel: 0 });
  await sync();
  const wanted = await sync(answer(id));
  expect(wanted).toContainEqual(expect.objectContaining({ id, want: 'forget' }));
  await connect();
  expect(exchange.isTargetSessionSyncReady(targetId)).toBe(false);
  await expect(exchange.runImageObject(presence('e'.repeat(64)))).rejects.toThrow('synchronized');
  await sync(answer(id));
  await refusal;
  await sync();
  await expect(exchange.runImageObject(presence(id))).rejects.toMatchObject({
    code: 'recovery_required',
  });
  const fresh = 'f'.repeat(64);
  const next = exchange.runImageObject(presence(fresh));
  await expect.poll(() => read(fresh)).toMatchObject({ want: 'run' });
  await sync();
  await sync(answer(fresh));
  await sync();
  await expect(next).resolves.toEqual({ digest, presence: 'present' });
});

it('withdraws a delivered probe after cancellation and never uses a late answer as an acquisition', async () => {
  const { exchange, sync, read } = await connectedHost();
  const id = '1'.repeat(64);
  const stop = new AbortController();
  const running = exchange.runImageObject({ ...presence(id), signal: stop.signal });
  const refusal = expect(running).rejects.toThrow('cancelled');
  await expect.poll(() => read(id)).toMatchObject({ want: 'run' });
  await sync();
  await sync({ id, kind: 'image', phase: 'queued', waitsFor: ['exec:aggregate'] });
  expect(await read(id)).toMatchObject({ contactLevel: 2, lastStatus: { phase: 'queued' } });
  stop.abort(new Error('cancelled'));
  await refusal;
  expect(await read(id)).toMatchObject({ want: 'absent', forgottenAt: null });
  await sync(answer(id));
  await expect(exchange.runImageObject(presence(id))).rejects.toMatchObject({
    code: 'recovery_required',
  });
  expect((await read(id))?.settlementMeta).not.toHaveProperty('operation');
});

it('rejects malformed read results and prepared metadata for a presence query', async () => {
  const { exchange, read } = await connectedHost();
  const id = '2'.repeat(64);
  for (const result of [
    { digest },
    { digest, presence: 'unknown' },
    { digest, presence: 'absent', requestId: id },
  ]) {
    expect(HostImagePresenceResultSchema.safeParse(result).success).toBe(false);
  }
  await expect(
    exchange.upsertDesiredObject(
      targetId,
      { id, kind: 'image', want: 'run', spec: presence(id).spec },
      { operation: 'image.acquire' }
    )
  ).rejects.toThrow();
  expect(await read(id)).toBeNull();
});

it('accepts a prepared identity on acquire and refuses it on presence before any write', async () => {
  const { exchange, read } = await connectedHost();
  const prepared = {
    operation: 'image.acquire',
    authoredArtifactId: 'ar_00000000-0000-7ce7-b2d8-9d02176fb5b5',
    authoredArtifactVersion: 1,
    authoredContentDigest: digest,
    inputDigest: digest,
  };
  const acquire = '3'.repeat(64);
  await exchange.upsertDesiredObject(
    targetId,
    {
      id: acquire,
      kind: 'image',
      want: 'run',
      spec: { operation: 'acquire', imageReference: digest },
    },
    prepared
  );
  expect((await read(acquire))?.settlementMeta).toMatchObject(prepared);
  const id = '4'.repeat(64);
  await expect(
    exchange.upsertDesiredObject(
      targetId,
      { id, kind: 'image', want: 'run', spec: presence(id).spec },
      prepared
    )
  ).rejects.toMatchObject({ code: 'nanohost_object_protocol_fault' });
  expect(await read(id)).toBeNull();
});

it.each(['lost before delivery', 'lost after delivery', 'caller stopped'] as const)(
  'classifies an admitted archive read after %s',
  async (scenario) => {
    const loss = new AbortController();
    const stop = new AbortController();
    const { exchange, sync, read, readiness } = await connectedHost(loss.signal);
    const id = '5'.repeat(64);
    const request = presence(id);
    const session = readiness();
    expect(exchange.isTargetSessionSyncReady(targetId)).toBe(true);
    const running = exchange.runImageObject({ ...request, signal: stop.signal });
    const result = running.catch((error: unknown) => error);
    const identity = {
      targetId,
      objectId: id,
      kind: 'image',
      originEpochId: session.physicalEpoch,
      spec: request.spec,
      lastStatus: null,
      forgottenAt: null,
    };
    await expect.poll(() => read(id)).toMatchObject({ ...identity, want: 'run', contactLevel: 0 });
    const admitted = await read(id);
    expect(admitted?.specDigest).toEqual(expect.any(String));
    const delivered = scenario === 'lost after delivery';
    if (delivered) {
      expect(await sync()).toContainEqual(
        expect.objectContaining({ id, kind: 'image', want: 'run', spec: request.spec })
      );
      expect(await read(id)).toMatchObject({ ...identity, want: 'run', contactLevel: 1 });
    }
    expect(readiness()).toEqual(session);
    const stopped = new Error('caller stopped');
    if (scenario === 'caller stopped') stop.abort(stopped);
    else loss.abort();
    const outcome = await result;
    expect(exchange.isTargetSessionSyncReady(targetId)).toBe(scenario === 'caller stopped');
    expect(await read(id)).toMatchObject({
      ...identity,
      specDigest: admitted?.specDigest,
      contactLevel: delivered ? 1 : 0,
      want: delivered ? 'absent' : 'forget',
    });
    await expect(running).rejects.toBe(outcome);
    if (scenario === 'caller stopped') expect(outcome).toBe(stopped);
    else if (delivered) expect(outcome).toMatchObject({ code: 'recovery_required' });
    else expect(outcome).toMatchObject({ code: 'image_presence_cancelled_before_contact' });
  }
);

// A-FLT-95/96. A stop withdraws only this preparation's Run. A sent request still needs proof.
for (const operation of ['image.acquire', 'image.inspect', 'storage.inspect'] as const) {
  it.each(['unsent', 'queued'] as const)(
    `withdraws %s Worker preparation for ${operation}`,
    async (stage) => {
      const { exchange, sync, read } = await connectedHost();
      const effects = createWorkerEnvironmentRuntimeEffects({
        objectExchange: {
          ...exchange,
          runImageObject: async (request) => {
            if (request.operation === 'image.presence') return { digest, presence: 'present' };
            if (operation === 'image.inspect' && request.operation === 'image.acquire')
              return { digest };
            return exchange.runImageObject(request);
          },
        },
      });
      const requestId = 'preparation';
      const id = workerEnvironmentEffectRequestId(requestId, operation);
      const stop = new AbortController();
      const common = { signal: stop.signal, authorize: () => true };
      const running =
        operation === 'storage.inspect'
          ? effects.inspectStorage({
              ...common,
              commandRequestId: requestId,
              preparationDeadline: deadlineFromTimeoutMs(60_000),
              binding: {
                storageRef: allocateEntityId('wst'),
                attachmentGeneration: 1,
                layoutDigest: digest,
                scopeDigest: digest,
                runtimeTargetId: targetId,
              },
            })
          : effects.inspectImage({
              ...common,
              requestId,
              targetId,
              imageDigest: digest,
              placement: { isCurrent: () => true },
            });
      void running.catch(() => {});
      const kind = operation === 'storage.inspect' ? 'storage' : 'image';
      const identity = { targetId, objectId: id, kind, forgottenAt: null };
      await expect
        .poll(() => read(id))
        .toMatchObject({ ...identity, want: 'run', contactLevel: 0 });
      const queued = stage === 'queued';
      if (queued) {
        expect(await sync()).toContainEqual(expect.objectContaining({ id, kind, want: 'run' }));
        await sync({ id, kind, phase: 'queued', waitsFor: ['exec:aggregate'] });
        expect(await read(id)).toMatchObject({ ...identity, want: 'run', contactLevel: 2 });
      }
      const reason = new Error('Preparation stopped');
      stop.abort(reason);
      await running.catch(() => {});
      expect.soft((await read(id))?.want).toBe(queued ? 'absent' : 'forget');
      await expect(running).rejects.toBe(reason);
      expect(await read(id)).toMatchObject({
        ...identity,
        want: queued ? 'absent' : 'forget',
        contactLevel: queued ? 2 : 0,
        lastStatus: queued ? { phase: 'queued' } : null,
      });
    }
  );
}

// A-FLT-95/96. An inspection has two requests to the Host, and each has one identity for good.
/** The two requests of one inspection over the real exchange. `before` may throw instead of a request, `after` instead of its answer. */
async function inspecting() {
  const parts = await connectedHost();
  const host = answeringHost(parts);
  const fault = { before: '', after: '' };
  const { inspectImage } = createWorkerEnvironmentRuntimeEffects(
    {
      objectExchange: {
        ...parts.exchange,
        runImageObject: async (request) => {
          if (request.operation === fault.before) throw noAnswer();
          const answered = await parts.exchange.runImageObject(request);
          if (request.operation === fault.after) throw noAnswer();
          return answered;
        },
      },
    },
    { imageAnswerMs: 10_000 }
  );
  const inspect = (imageDigest = digest, answerDeadline?: AbortSignal) =>
    host.work(
      inspectImage({
        ...{ authorize: () => true, requestId: 'preparation', imageDigest, signal: undefined },
        answerDeadline,
      })
    );
  return { ...parts, fault, host, inspect };
}

it.each([
  ['asks for the inspection', { before: 'image.inspect' }, ['acquire']],
  ['has the inspection', { after: 'image.inspect' }, ['acquire', 'inspect']],
] as const)(
  'goes on with what the Host already did when storage gives no answer as Core %s',
  async (_step, stop, done) => {
    for (const dropped of [false, true]) {
      const { fault, host, inspect, read } = await inspecting();
      Object.assign(fault, stop);
      await expect(inspect()).rejects.toMatchObject({ code: 'busy' });
      expect(host.asked).toEqual(done);
      // The stored request stays the same proof after the Host dropped the object.
      if (dropped) await host.forgets();
      const image = workerEnvironmentEffectRequestId('preparation', 'image.acquire');
      const before = await read(image);
      expect(before).toMatchObject({ want: 'forget', lastStatus: { phase: 'succeeded' } });

      Object.assign(fault, { before: '', after: '' });
      await expect(inspect()).resolves.toMatchObject({ imageDigest: digest });
      // The Host does each part once, and what it has done stays as it was stored.
      expect(host.asked).toEqual(['acquire', 'inspect']);
      expect(await read(image)).toMatchObject({
        ...{
          want: 'forget',
          desiredRevision: before?.desiredRevision,
          settledAt: before?.settledAt,
        },
        lastStatus: before?.lastStatus,
      });
    }
  }
);

it.each(['storage gives no answer', 'the Host is silent'] as const)(
  'says in the error of a late image whether %s',
  async (reason) => {
    // A-FLT-39: the end of the time alone says nothing about storage, and storage nothing about the Host.
    const { dataRoot, exchange, host, read } = await inspecting();
    const id = workerEnvironmentEffectRequestId('preparation', 'image.acquire');
    const { inspectImage } = createWorkerEnvironmentRuntimeEffects(
      { objectExchange: exchange },
      { imageAnswerMs: 2_000 }
    );
    const input = { authorize: () => true, requestId: 'preparation', imageDigest: digest };
    const late = inspectImage({ ...input, signal: undefined }).catch((error: unknown) => error);
    let waits = true;
    void late.then(() => {
      waits = false;
    });
    await expect.poll(() => read(id)).toMatchObject({ want: 'run' });
    await host.exchange();
    await new Promise((resolve) => setTimeout(resolve, 200));
    if (reason === 'storage gives no answer') {
      // Core stores that the Host has the image, and then cannot read it.
      let failed = 0;
      const client = getCoreStorageClient(dataRoot);
      const ordinary = client.read.bind(client);
      vi.spyOn(client, 'read').mockImplementation((async (...args: Parameters<typeof ordinary>) => {
        if (args[1].op === 'hosts.desired-objects.get') {
          failed += 1;
          throw noAnswer();
        }
        return ordinary(...args);
      }) as typeof client.read);
      await host.exchange();
      await expect.poll(() => failed).toBeGreaterThan(0);
    }
    expect(waits).toBe(true);
    const causes: unknown[] = [];
    for (let error = await late; error instanceof Error; error = error.cause) causes.push(error);
    vi.restoreAllMocks();
    expect(causes.length).toBeGreaterThan(0);
    expect(causes.some((cause) => cause instanceof ControlStoreWorkerError)).toBe(
      reason === 'storage gives no answer'
    );
  }
);

it('waits for the same request when the image is still on its way', async () => {
  const { exchange, host, read } = await inspecting();
  const id = workerEnvironmentEffectRequestId('preparation', 'image.acquire');
  host.holds = 'acquire';
  const { inspectImage } = createWorkerEnvironmentRuntimeEffects({ objectExchange: exchange });
  const stop = new AbortController();
  const input = { authorize: () => true, requestId: 'preparation', imageDigest: digest };
  const first = inspectImage({ ...input, signal: stop.signal });
  void first.catch(() => {});
  await expect.poll(() => read(id)).toMatchObject({ want: 'run' });
  await host.exchange();
  await host.exchange();
  expect(await read(id)).toMatchObject({ contactLevel: 2, lastStatus: { phase: 'queued' } });
  stop.abort(new Error('Core stops'));
  await expect(first).rejects.toThrow();
  expect(await read(id)).toMatchObject({ want: 'run' });

  const second = inspectImage({ ...input, signal: undefined });
  host.holds = undefined;
  await expect(host.work(second)).resolves.toMatchObject({ imageDigest: digest });
  expect(host.asked).toEqual(['acquire', 'inspect']);
});

it('does not take what the Host did for one image as the answer for another one', async () => {
  const { host, inspect } = await inspecting();
  await inspect();
  await expect(inspect(`sha256:${'0'.repeat(64)}`)).rejects.toThrow();
  expect(host.asked).toEqual(['acquire', 'inspect']);
});

it('still uses what is stored after the time for the image, and asks for nothing new then', async () => {
  // A-FLT-39, A-FLT-57
  const over = () => AbortSignal.abort(new DOMException('The time is over.', 'TimeoutError'));
  const complete = await inspecting();
  complete.fault.after = 'image.inspect';
  await expect(complete.inspect()).rejects.toMatchObject({ code: 'busy' });
  complete.fault.after = '';
  await expect(complete.inspect(digest, over())).resolves.toMatchObject({ imageDigest: digest });
  expect(complete.host.asked).toEqual(['acquire', 'inspect']);

  const half = await inspecting();
  half.fault.before = 'image.inspect';
  await expect(half.inspect()).rejects.toMatchObject({ code: 'busy' });
  half.fault.before = '';
  await expect(half.inspect(digest, over())).rejects.toMatchObject({
    cause: { name: 'TimeoutError' },
  });
  await half.host.forgets();
  expect(half.host.asked).toEqual(['acquire']);
  const inspection = workerEnvironmentEffectRequestId('preparation', 'image.inspect');
  expect(await half.read(inspection)).toBeNull();
});

it('does not take what an earlier process of the Host did as something that the present one has', async () => {
  // A-FLT-95
  const { fault, host, inspect, replaceProcess } = await inspecting();
  fault.before = 'image.inspect';
  await expect(inspect()).rejects.toMatchObject({ code: 'busy' });
  await replaceProcess();
  fault.before = '';
  await expect(inspect()).rejects.toMatchObject({ code: 'recovery_required' });
  await host.forgets();
  expect(host.asked).toEqual(['acquire']);
});
