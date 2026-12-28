// openkit-test-platform: posix
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import {
  HostImageAcquireSpecSchema,
  HostImageBuildSpecSchema,
  HostImageInspectSpecSchema,
  HostImagePresenceResultSchema,
  type HostObjectStatus,
} from '@openkit/worker-protocol';
import { afterEach, expect, it } from 'vitest';
import { z } from 'zod';
import { SOURCE_BUILD_WORKER_IMAGE } from '../diagnostics/release-identity.js';
import { createWorkerEnvironmentRuntimeEffects } from '../runtime/worker-environment-runtime-effects.js';
import { prepareDatabases } from '../storage/boot-preparation.js';
import { shutdownAllCoreStorageClients } from '../storage/core-write-entry.js';
import { deadlineFromTimeoutMs } from '../storage/core-write-time.js';
import { sealDataRootBackup } from '../workspace/data-root-backup.js';
import { captureDataRoot } from '../workspace/data-root-capture.js';
import { restoreDataRootBackup } from '../workspace/data-root-restore.js';
import {
  readNanoHostDesiredObjectOffMain,
  readNanoHostDesiredSetOffMain,
} from './nanohost-desired-objects-storage-ops.js';
import { workerEnvironmentEffectRequestId } from './nanohost-effect-identity.js';
import { mutateNanoHostRuntimeTargetOffMain } from './nanohost-lifecycle.js';
import { createNanoHostObjectExchange } from './nanohost-object-exchange.js';

const roots: string[] = [];
afterEach(async () => {
  await shutdownAllCoreStorageClients();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const targetId = 'archive-peer';
const digest = `sha256:${'f'.repeat(64)}`;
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

async function setup(loss?: AbortSignal) {
  const root = mkdtempSync(join(tmpdir(), 'openkit-presence-'));
  roots.push(root);
  const dataRoot = join(root, 'source');
  await prepareDatabases(dataRoot, {
    freshInitialization: true,
    releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
  });
  const owner = { targetId, identityId: targetId, deploymentId: allocateEntityId('dep') };
  const physicalEpoch = allocateEntityId('hepoch');
  const receiptStoreId = 'e'.repeat(64);
  let generation = 0;
  let connection = {};
  let seq = 0;
  let appliedRevision = 0;
  const session = () => ({ physicalEpoch, receiptStoreId, connectionGeneration: generation });
  const readiness = () => ({ ...owner, ...session(), connectionId: `conn_${generation}` });
  const connect = async () => {
    generation++;
    connection = {};
    seq = 0;
    const observedAt = new Date().toISOString();
    await mutateNanoHostRuntimeTargetOffMain(dataRoot, { kind: 'allocate', ...owner, observedAt });
    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'ready',
      ...owner,
      ...session(),
      observedAt,
      ready: true,
      slotCount: 1,
      hostSequence: generation,
      freshEmpty: true,
      predecessorFenced: true,
      liveSandboxes: [],
      liveMounts: [],
    });
  };
  const exchange = createNanoHostObjectExchange({
    now: () => new Date().toISOString(),
    requireExchangeReadiness: readiness,
    readCurrentReadiness: readiness,
    ...(loss && {
      readCurrentReadiness: () => (loss.aborted ? null : readiness()),
      readHostLease: (target: string) =>
        target === targetId ? { physicalEpoch, loss } : undefined,
    }),
    readFallbackTargetId: () => targetId,
    readNativeStorage: () => undefined,
    readCoreDb: () => ({ dataRoot }),
    onReport: () => {},
    readSettledPreparedImage: async () => null,
    settlePreparedImage: async () => {
      throw new Error('Unexpected prepared image settlement');
    },
  });
  const sync = async (...objects: HostObjectStatus[]) => {
    const reply = await exchange.exchange(
      connection,
      Buffer.from(
        JSON.stringify({
          schemaVersion: 1,
          session: session(),
          seq: ++seq,
          appliedRevision,
          health: { status: 'healthy', ownerReviewLagMs: 0 },
          objects,
        })
      )
    );
    appliedRevision = reply.revision;
    return reply.objects;
  };
  const read = (id: string) => exchange.readDesiredObject(targetId, id);
  await connect();
  await sync();
  return { root, dataRoot, exchange, sync, connect, read, readiness };
}

// A-EVO-83 and FORMAT-02. Preserve the closed set recognized before the presence operation.
const earlierImage = z.discriminatedUnion('operation', [
  HostImageAcquireSpecSchema,
  HostImageBuildSpecSchema,
  HostImageInspectSpecSchema,
]);

it('keeps earlier rows and requires the matching reader from the first presence write through Forget and whole-root restore', async () => {
  const { root, dataRoot, exchange, sync, read } = await setup();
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
  const destination = mkdtempSync(join(tmpdir(), 'openkit-presence-restore-'));
  roots.push(destination);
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
  const { exchange, sync, connect, read } = await setup();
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
  const { exchange, sync, read } = await setup();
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
  const { exchange, read } = await setup();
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
  const { exchange, read } = await setup();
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
    const { exchange, sync, read, readiness } = await setup(loss.signal);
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
      const { exchange, sync, read } = await setup();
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
