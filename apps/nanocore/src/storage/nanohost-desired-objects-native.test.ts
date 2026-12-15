import { expect, it } from 'vitest';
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
