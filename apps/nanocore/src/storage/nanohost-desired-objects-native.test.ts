import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HostObjectInventorySchema } from '@openkit/worker-protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { openAdmittedTestNanoHost } from '../test-support/admitted-nanohost.js';
import { closeTestCoreDb, createTestCoreDb } from '../test-support/store.js';
import { readDataRootLayoutMarker } from './fs-layout.js';
import {
  readNanoHostDesiredObject,
  readNanoHostDesiredSet,
} from './nanohost-desired-objects-native.js';
import { transitionAdmittedNanoHostRuntimeTarget } from './nanohost-transport-owner.js';

const TEST_EPOCH = 'hepoch_01950000-0000-7000-8000-000000000002';
const TEST_STORE = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('nanohost-desired-objects-native tombstone closure revision bump', () => {
  it('increments nanohost_desired_revisions.revision in the same transaction when closing a want=forget tombstone', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'openkit-desired-native-'));
    tempDirs.push(dir);
    const coreDb = createTestCoreDb(dir);
    try {
      const { deploymentId } = readDataRootLayoutMarker(dir);
      const nativeStorage = await openAdmittedTestNanoHost(coreDb);
      const owner = nativeStorage.value.owner.desiredObjects!;
      const targetId = 'host-native-1';
      const allocated = await transitionAdmittedNanoHostRuntimeTarget(nativeStorage.value, {
        kind: 'allocate',
        targetId,
        identityId: targetId,
        deploymentId,
        observedAt: '2026-12-13T00:00:00.000Z',
      });
      expect(allocated.state).toBe('ready');

      const upserted = await owner.mutate({
        kind: 'upsert',
        targetId,
        observedAt: '2026-12-13T00:00:01.000Z',
        object: {
          id: 'obj-1',
          kind: 'image',
          want: 'run',
          spec: {
            operation: 'acquire',
            imageReference: `ghcr.io/openkit/worker@sha256:${'a'.repeat(64)}`,
          },
        },
      });
      expect(upserted.revision).toBe(1);

      const forgotten = await owner.mutate({
        kind: 'advance-want',
        targetId,
        objectId: 'obj-1',
        want: 'forget',
        observedAt: '2026-12-13T00:00:02.000Z',
        settledAt: '2026-12-13T00:00:02.000Z',
      });
      expect(forgotten.revision).toBe(2);

      // Host confirms appliedRevision=2 and omits obj-1 -> tombstone closes and revision must increment.
      const closureSync = await owner.mutate({
        kind: 'apply-sync',
        targetId,
        observedAt: '2026-12-13T00:00:03.000Z',
        inventory: HostObjectInventorySchema.parse({
          schemaVersion: 1,
          session: {
            physicalEpoch: TEST_EPOCH,
            connectionGeneration: 1,
            receiptStoreId: TEST_STORE,
          },
          seq: 1,
          appliedRevision: 2,
          health: { status: 'healthy', ownerReviewLagMs: 10 },
          objects: [],
        }),
      });
      expect(closureSync.objects).toEqual([]);
      expect(closureSync.revision).toBe(3);

      const persistedSet = nativeStorage.value.owner.read((sqlite) =>
        readNanoHostDesiredSet(sqlite, targetId)
      );
      expect(persistedSet.state).toBe('ready');
      if (persistedSet.state === 'ready') {
        expect(persistedSet.value.revision).toBe(3);
        expect(persistedSet.value.objects).toEqual([]);
      }

      const persistedObject = nativeStorage.value.owner.read((sqlite) =>
        readNanoHostDesiredObject(sqlite, targetId, 'obj-1')
      );
      expect(persistedObject.state).toBe('ready');
      if (persistedObject.state === 'ready') {
        expect(persistedObject.value?.forgottenAt).toBe('2026-12-13T00:00:03.000Z');
      }

      // Subsequent Sync with no tombstone closed must not spuriously increment revision.
      const steadySync = await owner.mutate({
        kind: 'apply-sync',
        targetId,
        observedAt: '2026-12-13T00:00:04.000Z',
        inventory: HostObjectInventorySchema.parse({
          schemaVersion: 1,
          session: {
            physicalEpoch: TEST_EPOCH,
            connectionGeneration: 1,
            receiptStoreId: TEST_STORE,
          },
          seq: 2,
          appliedRevision: 3,
          health: { status: 'healthy', ownerReviewLagMs: 10 },
          objects: [],
        }),
      });
      expect(steadySync.revision).toBe(3);
    } finally {
      closeTestCoreDb(coreDb);
    }
  });
});
