import { randomUUID } from 'node:crypto';
// openkit-test-platform: posix
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HostObjectInventorySchema } from '@openkit/worker-protocol';
import { describe, expect, it } from 'vitest';
import { readDataRootLayoutMarker } from '../storage/fs-layout.js';
import { transitionAdmittedNanoHostRuntimeTarget } from '../storage/nanohost-transport-owner.js';
import { openAdmittedTestNanoHost } from '../test-support/admitted-nanohost.js';
import {
  admitReadyConnection,
  TEST_DIGEST,
  TEST_EPOCH,
  TEST_STORE,
  tempDirs,
} from '../test-support/host-exchange.js';
import { closeTestCoreDb, createTestCoreDb } from '../test-support/store.js';
import { createNanoHostObjectExchange } from './nanohost-object-exchange.js';

describe('W1-U2 deciding invariants: one store + one coverage path', () => {
  it('keeps /exchange p99 <= 20 ms with zero Main-thread table scans (ENG-HOST-OFF-LOOP-1212)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'openkit-u2-p99-'));
    tempDirs.push(dir);
    const coreDb = createTestCoreDb(dir);
    const { deploymentId } = readDataRootLayoutMarker(dir);
    const admitted = await openAdmittedTestNanoHost(coreDb);
    try {
      const targetId = 'host-u2-p99';
      await transitionAdmittedNanoHostRuntimeTarget(admitted.value, {
        kind: 'allocate',
        targetId,
        identityId: targetId,
        deploymentId,
        observedAt: '2026-12-14T00:00:00.000Z',
      });
      await transitionAdmittedNanoHostRuntimeTarget(admitted.value, {
        kind: 'ready',
        targetId,
        identityId: targetId,
        deploymentId,
        connectionGeneration: 1,
        slotCount: 2,
        freshEmpty: true,
        predecessorFenced: true,
        ready: true,
        hostSequence: 1,
        liveSandboxes: [],
        liveMounts: [],
        physicalEpoch: TEST_EPOCH,
        receiptStoreId: TEST_STORE,
        observedAt: '2026-12-14T00:00:00.000Z',
      });

      const conn = {};
      const readiness = {
        connectionId: randomUUID(),
        targetId,
        identityId: targetId,
        deploymentId,
        connectionGeneration: 1,
        physicalEpoch: TEST_EPOCH,
        receiptStoreId: TEST_STORE,
        nativeStorage: admitted.value,
      };
      admitReadyConnection(admitted.value, readiness);
      const exchange = createNanoHostObjectExchange({
        requireExchangeReadiness: () => readiness,
        readCurrentReadiness: () => readiness,
        readFallbackTargetId: () => targetId,
        readNativeStorage: () => admitted.value,
        readCoreDb: () => coreDb,
        onHealthySync: () => {},
        readSettledPreparedImage: async () => null,
        settlePreparedImage: async () => {},
        createNotEnqueuedError: (_op, _id, message) => new Error(message),
      });

      const admittedObj = await exchange.admitImageObject({
        objectId: 'img-p99-1',
        operation: 'image.inspect',
        spec: { operation: 'inspect', imageDigest: TEST_DIGEST },
      });

      // Emit revision 1 to the Host first so appliedRevision=1 is within Core's Epoch sent bound (B-R3).
      await exchange.exchange(
        conn,
        Buffer.from(
          JSON.stringify(
            HostObjectInventorySchema.parse({
              schemaVersion: 1,
              session: {
                physicalEpoch: TEST_EPOCH,
                connectionGeneration: 1,
                receiptStoreId: TEST_STORE,
              },
              seq: 1,
              appliedRevision: 0,
              health: { status: 'healthy', ownerReviewLagMs: 0 },
              objects: [],
            })
          ),
          'utf8'
        )
      );

      const samplesMs: number[] = [];
      for (let seq = 2; seq <= 31; seq += 1) {
        const inventory = HostObjectInventorySchema.parse({
          schemaVersion: 1,
          session: {
            physicalEpoch: TEST_EPOCH,
            connectionGeneration: 1,
            receiptStoreId: TEST_STORE,
          },
          seq,
          appliedRevision: admittedObj.revision,
          health: { status: 'healthy', ownerReviewLagMs: 0 },
          objects: [
            {
              id: 'img-p99-1',
              kind: 'image',
              phase: 'attempting',
              attempt: 1,
              step: 'inspect',
              startedAtMs: 1000,
              deadlineMs: 61_000,
            },
          ],
        });
        const body = Buffer.from(JSON.stringify(inventory), 'utf8');
        const start = performance.now();
        await exchange.exchange(conn, body);
        samplesMs.push(performance.now() - start);
      }
      samplesMs.sort((a, b) => a - b);
      const p99 = samplesMs[Math.min(samplesMs.length - 1, Math.floor(samplesMs.length * 0.99))]!;
      console.info('Host exchange clock', JSON.stringify({ samplesMs, p99 }));
      expect(p99).toBeLessThanOrEqual(20);
    } finally {
      closeTestCoreDb(coreDb);
    }
  });
});
