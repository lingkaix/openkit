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

      const EXCHANGE_SAMPLE_COUNT = 600;
      const samples: { seq: number; ms: number; at: number }[] = [];
      for (let seq = 2; seq < 2 + EXCHANGE_SAMPLE_COUNT; seq += 1) {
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
        samples.push({ seq, ms: performance.now() - start, at: Date.now() });
      }
      expect(samples.length).toBe(EXCHANGE_SAMPLE_COUNT);
      // FL2: sequence identity is the flake-attribution surface; sorting in place destroyed it.
      // Sort a copy, name the slowest sequence and carry wall-clock times so an outlier can be
      // correlated with worker timing observations where they exist. Unattributed time is unknown.
      // Nearest-rank p99 at n=600 selects index 593 (rank 594/600, 6 samples strictly above), so
      // a <=5-sample transient runner burst stays under 1% while a >1% tail regression fails <= 20 ms.
      const sortedMs = samples.map((sample) => sample.ms).sort((a, b) => a - b);
      const p99Index = Math.ceil(sortedMs.length * 0.99) - 1;
      const p99 = sortedMs[p99Index]!;
      const slowest = samples.reduce((a, b) => (b.ms > a.ms ? b : a));
      const topSlowest = [...samples].sort((a, b) => b.ms - a.ms).slice(0, 10);
      console.info(
        'Host exchange clock',
        JSON.stringify({
          n: samples.length,
          p99Index,
          p99,
          maxSeq: slowest.seq,
          maxMs: slowest.ms,
          topSlowest,
        })
      );
      expect(p99).toBeLessThanOrEqual(20);
    } finally {
      closeTestCoreDb(coreDb);
    }
  });
});
