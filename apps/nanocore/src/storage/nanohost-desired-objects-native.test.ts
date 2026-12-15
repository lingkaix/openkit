import { once } from 'node:events';
import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';
import { expect, it, onTestFinished } from 'vitest';
import { publishCoreJournal } from '../runtime/core-journal-owner.js';
import {
  host,
  physicalEpoch,
  receiptStoreId,
  targetId,
} from './core-write-witness-host.fixture.js';
import { ControlNanoHostDesiredObjectsResultSchema } from './nanohost-desired-objects-codecs.js';
import { readNanoHostDesiredSet } from './nanohost-desired-objects-native.js';

it('increments the persisted Core revision in the transaction closing a forgotten Host object', async () => {
  const f = await host();
  const objectId = 'obj-1';
  const upserted = await f.exchange.admitImageObject({
    objectId,
    operation: 'image.acquire',
    spec: {
      operation: 'acquire',
      imageReference: `ghcr.io/openkit/worker@sha256:${'a'.repeat(64)}`,
    },
  });
  expect(upserted.revision).toBe(1);
  expect(await f.exchange.withdrawImageObject(objectId, targetId)).toBe(2);
  expect(f.object(objectId)?.want).toBe('forget');
  const { nativeStorage: _storage, ...expectedTenure } = f.readiness;
  async function sync(seq: number, appliedRevision: number, observedAt: string) {
    const result = await publishCoreJournal(
      f.core,
      {
        kind: 'host-desired-objects',
        mutation: {
          kind: 'apply-sync',
          targetId,
          observer: { identityId: targetId, deploymentId: f.deploymentId, receiptStoreId },
          inventory: {
            schemaVersion: 1,
            session: { physicalEpoch, connectionGeneration: 1, receiptStoreId },
            seq,
            appliedRevision,
            health: { status: 'healthy', ownerReviewLagMs: 10 },
            objects: [],
          },
        },
      },
      { expectedTenure },
      { observedAt }
    );
    const value = ControlNanoHostDesiredObjectsResultSchema.parse(JSON.parse(result!));
    if (value.kind !== 'apply-sync') throw new Error('Unexpected Sync result');
    return value;
  }
  // B-2: local mark-zero withdrawal is not evidence that this Host received Forget.
  const sent = await sync(1, 0, '2026-12-13T00:00:02.000Z');
  expect(sent.revision).toBe(2);
  expect(sent.objects).toMatchObject([{ id: objectId, want: 'forget' }]);
  expect(f.object(objectId)?.forgottenAt).toBeNull();
  const closureSync = await sync(2, sent.revision, '2026-12-13T00:00:03.000Z');
  expect(closureSync.objects).toEqual([]);
  expect(closureSync.revision).toBe(3);
  const persistedSet = readNanoHostDesiredSet(f.core.sqlite, targetId);
  expect(persistedSet.revision).toBe(3);
  expect(persistedSet.objects).toEqual([]);
  expect(f.object(objectId)?.forgottenAt).toBe('2026-12-13T00:00:03.000Z');
  const steadySync = await sync(3, 3, '2026-12-13T00:00:04.000Z');
  expect(steadySync.revision).toBe(3);
});

// Internal B-1/B-2 cursor witness. The public bridge normally supplies a cursor;
// exercise an omitted argument at the real writer boundary, on a native thread.
it('[B-2] omitting the worker cursor cannot close a sent Forget or reprocess a duplicate', async () => {
  const f = await host();
  const { nativeStorage: _storage, ...pin } = f.readiness;
  const stored = f.target()!;
  expect(stored).toMatchObject({
    ready: true,
    targetId,
    physicalEpoch,
    receiptStoreId,
    connectionGeneration: 1,
  });
  const worker = new Worker(
    `
    const {parentPort, workerData} = require('node:worker_threads');
    const {root, pin, stored, owner, hooks, dbModule, loader} = workerData;
    (async () => {
      require(loader).register();
      const {applyNanoHostDesiredObjectsMutation: apply, readNanoHostDesiredObject: read} = await import(owner);
      const {createCoreHostObligationHooks} = await import(hooks);
      const {openCoreDb} = await import(dbModule);
      const core = openCoreDb(root);
      const db = core.sqlite;
      try {
        const writers = createCoreHostObligationHooks(core, {
          readAuthoritativeReadyFacts: () => ({...stored, connectionId:pin.connectionId}),
        });
        const {targetId,physicalEpoch,connectionGeneration,receiptStoreId,deploymentId,identityId} = pin;
        const objectId = 'obj-1';
        const observedAt = '2026-12-13T00:00:03.000Z';
        const admit = {kind:'upsert',targetId,object:{id:objectId,kind:'image',want:'run',
          spec:{operation:'acquire',imageReference:'ghcr.io/openkit/worker@sha256:'+'a'.repeat(64)}}};
        const sync = (seq,appliedRevision) => ({kind:'apply-sync',targetId,
          observer:{deploymentId,identityId,receiptStoreId},inventory:{schemaVersion:1,
            session:{physicalEpoch,connectionGeneration,receiptStoreId},seq,appliedRevision,
            health:{status:'healthy',ownerReviewLagMs:10},objects:[]}});
        const run = db.transaction((input,...args) => apply(db,input,writers,...args));
        // Every variant starts from the same committed rows. Inspect before rollback.
        function probe(...args) {
          db.exec('SAVEPOINT cursor_probe');
          try {
            const value = run(...args);
            const row = read(db,targetId,objectId);
            return {revision:value.revision, replay:value.exactCursorReplay, want:row?.want,
              forgottenAt:row?.forgottenAt};
          } catch (e) {
            if (e.name !== 'NanoHostDesiredObjectsRefusal') throw e;
            return {refused:e.code,forgottenAt:read(db,targetId,objectId)?.forgottenAt};
          } finally {
            db.exec('ROLLBACK TO cursor_probe; RELEASE cursor_probe');
          }
        }
        const noPin = probe(admit,null);
        const timed = probe(admit,pin,observedAt);
        const admitted = run(admit,pin);
        const withdrawal = run({kind:'advance-want',targetId,objectId,want:'absent',
          advanceRequestId:'withdraw-1'},pin);
        const unsent = probe(sync(1,withdrawal.revision),pin,observedAt,null);
        const first = sync(1,0);
        const sent = run(first,pin,'2026-12-13T00:00:02.000Z',null);
        const cursor = {...sent.lastSync,replyJson:JSON.stringify(sent)};
        const next = sync(2,sent.revision);
        parentPort.postMessage({
          noPin,timed,admitted:admitted.revision,unsent,sent:sent.objects,
          lost:probe(next,pin,observedAt,null),
          omitted:probe(next,pin,observedAt),
          full:probe(next,pin,observedAt,cursor),
          clock:probe(next,pin,undefined,cursor),
          replay:probe(first,pin,observedAt,cursor),
          duplicate:probe(first,pin,observedAt),
        });
      } finally { db.close(); }
    })().catch(error => { throw error; });
  `,
    {
      eval: true,
      workerData: {
        root: f.core.dataRoot,
        pin,
        stored,
        loader: createRequire(import.meta.url).resolve('tsx/esm/api'),
        owner: new URL('./nanohost-desired-objects-native.ts', import.meta.url).href,
        hooks: new URL('./host-desired-obligations.ts', import.meta.url).href,
        dbModule: new URL('./db.ts', import.meta.url).href,
      },
    }
  );
  onTestFinished(async () => {
    await worker.terminate();
  });
  const [result] = await once(worker, 'message');
  expect(result.noPin).toMatchObject({ refused: 'nanohost_object_protocol_fault' });
  expect(result.timed).toMatchObject({ revision: 1, want: 'run' });
  expect(result.admitted).toBe(1);
  expect(result.unsent).toMatchObject({
    refused: 'nanohost_object_protocol_fault',
    forgottenAt: null,
  });
  expect(result.sent).toMatchObject([{ id: 'obj-1', want: 'forget' }]);
  expect(result.full).toMatchObject({ revision: 3, forgottenAt: '2026-12-13T00:00:03.000Z' });
  expect(result.clock).toMatchObject({ revision: 3, forgottenAt: expect.any(String) });
  expect(result.replay).toMatchObject({ revision: 2, replay: true, forgottenAt: null });
  const lost = { refused: 'nanohost_object_sync_rejected', forgottenAt: null };
  expect(result.lost).toMatchObject(lost);
  expect.soft(result.omitted).toMatchObject(lost);
  expect(result.duplicate).toMatchObject(lost);
}, 30000);
