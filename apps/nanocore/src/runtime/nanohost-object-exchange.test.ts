import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  HostDesiredSetSchema,
  HostObjectInventorySchema,
  NANOHOST_OBJECT_EXCHANGE_MAX_OBJECTS,
} from '@openkit/worker-protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { openCoreDb } from '../storage/db.js';
import { readDataRootLayoutMarker } from '../storage/fs-layout.js';
import { applyMigrations } from '../storage/migrate.js';
import {
  NanoHostDesiredObjectsRefusal,
  readNanoHostDesiredObject,
  readNanoHostDesiredSet,
  readNanoHostObjectBlob,
} from '../storage/nanohost-desired-objects-native.js';
import { transitionAdmittedNanoHostRuntimeTarget } from '../storage/nanohost-transport-owner.js';
import { openAdmittedTestNanoHost } from '../test-support/admitted-nanohost.js';
import {
  createNanoHostObjectExchange,
  NanoHostObjectExchangeError,
} from './nanohost-object-exchange.js';

const TEST_EPOCH = 'hepoch_01950000-0000-7000-8000-000000000001';
const TEST_STORE = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const TEST_DIGEST = `sha256:${'a'.repeat(64)}`;

const tempDirs: string[] = [];

async function openTestStorage() {
  const dir = mkdtempSync(join(tmpdir(), 'openkit-desired-objects-'));
  tempDirs.push(dir);
  const coreDb = openCoreDb(dir);
  applyMigrations(coreDb);
  const { deploymentId } = readDataRootLayoutMarker(dir);
  const nativeStorage = await openAdmittedTestNanoHost(coreDb);
  const allocated = await transitionAdmittedNanoHostRuntimeTarget(nativeStorage.value, {
    kind: 'allocate',
    targetId: 'host-1',
    identityId: 'host-1',
    deploymentId,
    observedAt: '2026-12-13T00:00:00.000Z',
  });
  expect(allocated.state).toBe('ready');
  const ready = await transitionAdmittedNanoHostRuntimeTarget(nativeStorage.value, {
    kind: 'ready',
    targetId: 'host-1',
    identityId: 'host-1',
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
    observedAt: '2026-12-13T00:00:00.000Z',
  });
  expect(ready.state).toBe('ready');
  return { coreDb, deploymentId, storage: nativeStorage.value };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('nanohost desired objects store and exchange', () => {
  it('enforces immutable specs, monotonic wants, and 64-object snapshot bound via control-store worker', async () => {
    const { coreDb, storage } = await openTestStorage();
    try {
      const owner = storage.owner.desiredObjects!;
      const targetId = 'host-1';
      const now = '2026-12-13T00:00:00.000Z';

      const r1 = await owner.mutate({
        kind: 'upsert',
        targetId,
        object: {
          id: 'img-1',
          kind: 'image',
          want: 'run',
          spec: { operation: 'acquire', imageReference: `ghcr.io/openkit/worker@${TEST_DIGEST}` },
        },
        observedAt: now,
      });
      expect(r1.revision).toBe(1);

      // Idempotent upsert with identical spec does not fail or bump revision.
      const r1Repeat = await owner.mutate({
        kind: 'upsert',
        targetId,
        object: {
          id: 'img-1',
          kind: 'image',
          want: 'run',
          spec: { operation: 'acquire', imageReference: `ghcr.io/openkit/worker@${TEST_DIGEST}` },
        },
        observedAt: now,
      });
      expect(r1Repeat.revision).toBe(1);

      // Mutating spec for an existing ID fails closed with 409.
      await expect(
        owner.mutate({
          kind: 'upsert',
          targetId,
          object: {
            id: 'img-1',
            kind: 'image',
            want: 'run',
            spec: { operation: 'inspect', imageDigest: TEST_DIGEST },
          },
          observedAt: now,
        })
      ).rejects.toThrow(NanoHostDesiredObjectsRefusal);

      // Monotonic want transition run -> absent succeeds, absent -> run fails closed.
      const r2 = await owner.mutate({
        kind: 'advance-want',
        targetId,
        objectId: 'img-1',
        want: 'absent',
        observedAt: now,
      });
      expect(r2.revision).toBe(2);
      await expect(
        owner.mutate({
          kind: 'advance-want',
          targetId,
          objectId: 'img-1',
          want: 'run',
          observedAt: now,
        })
      ).rejects.toThrow(NanoHostDesiredObjectsRefusal);

      // Fill up to 64 active objects; the 65th fails closed with nanohost_object_set_bound_exceeded.
      for (let i = 2; i <= NANOHOST_OBJECT_EXCHANGE_MAX_OBJECTS; i += 1) {
        await owner.mutate({
          kind: 'upsert',
          targetId,
          object: {
            id: `img-${i}`,
            kind: 'image',
            want: 'run',
            spec: { operation: 'inspect', imageDigest: TEST_DIGEST },
          },
          observedAt: now,
        });
      }
      await expect(
        owner.mutate({
          kind: 'upsert',
          targetId,
          object: {
            id: 'img-65',
            kind: 'image',
            want: 'run',
            spec: { operation: 'inspect', imageDigest: TEST_DIGEST },
          },
          observedAt: now,
        })
      ).rejects.toThrow(/exceeds/i);

      const read = storage.owner.read((sqlite) => readNanoHostDesiredSet(sqlite, targetId));
      expect(read.state).toBe('ready');
      if (read.state === 'ready') {
        expect(read.value.objects).toHaveLength(NANOHOST_OBJECT_EXCHANGE_MAX_OBJECTS);
      }
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('renews H1 lease only on healthy Sync and settles image objects end to end', async () => {
    const { coreDb, deploymentId, storage } = await openTestStorage();
    try {
      const targetId = 'host-1';
      const physicalConnection = {};
      let leaseRenewals = 0;
      const settledImages: Array<{ objectId: string; digest?: string; failed?: boolean }> = [];

      const readiness = {
        targetId,
        identityId: targetId,
        deploymentId,
        connectionGeneration: 1,
        physicalEpoch: TEST_EPOCH,
        receiptStoreId: TEST_STORE,
        nativeStorage: storage,
      };

      const exchange = createNanoHostObjectExchange({
        requireExchangeReadiness: (conn) => {
          if (conn !== physicalConnection) throw new Error('wrong connection');
          return readiness;
        },
        readCurrentReadiness: () => readiness,
        readFallbackTargetId: () => targetId,
        readNativeStorage: () => storage,
        onHealthySync: () => {
          leaseRenewals += 1;
        },
        readSettledPreparedImage: async () => null,
        settlePreparedImage: async ({ objectId, outcome }) => {
          settledImages.push(
            outcome.kind === 'success'
              ? { objectId, digest: outcome.imageDigest }
              : { objectId, failed: true }
          );
        },
        createNotEnqueuedError: (_op, _id, msg) => new Error(msg),
      });

      // Ending/unhealthy Sync must NOT renew H1 lease.
      const endingSync = HostObjectInventorySchema.parse({
        schemaVersion: 1,
        session: {
          physicalEpoch: TEST_EPOCH,
          connectionGeneration: 1,
          receiptStoreId: TEST_STORE,
        },
        seq: 1,
        appliedRevision: 0,
        health: { status: 'ending', cause: 'owner_review_missed', ownerReviewLagMs: 6000 },
        objects: [],
      });
      await exchange.exchange(
        physicalConnection,
        new TextEncoder().encode(JSON.stringify(endingSync))
      );
      expect(leaseRenewals).toBe(0);

      // Start an image.build object concurrently while Host exchanges.
      const dockerfile = 'FROM scratch\n';
      const dockerfileBody = Buffer.from(dockerfile, 'utf8');
      const dockerfileDigest = `sha256:${createHash('sha256').update(dockerfileBody).digest('hex')}`;
      const runPromise = exchange.runImageObject({
        objectId: 'build-1',
        operation: 'image.build',
        dockerfileBody,
        spec: {
          operation: 'build',
          contextRef: 'build-context://empty/v1',
          contextDigest: `sha256:${'b'.repeat(64)}`,
          dockerfileDigest,
          dockerfileByteLength: dockerfileBody.byteLength,
          arguments: {},
          argumentsDigest: `sha256:${'c'.repeat(64)}`,
          egress: [],
          layerLimit: 10,
          outputLimitBytes: 1024,
          timeLimitSeconds: 60,
        },
        settlementMeta: {
          operation: 'image.build',
          authoredArtifactId: 'ar_1',
          authoredArtifactVersion: 1,
          authoredContentDigest: TEST_DIGEST,
          inputDigest: TEST_DIGEST,
        },
      });

      // Allow upsert to commit before Host syncs.
      await new Promise((resolve) => setTimeout(resolve, 20));

      // Healthy Sync #1 picks up build-1 and renews H1 lease.
      const healthySync1 = HostObjectInventorySchema.parse({
        schemaVersion: 1,
        session: {
          physicalEpoch: TEST_EPOCH,
          connectionGeneration: 1,
          receiptStoreId: TEST_STORE,
        },
        seq: 2,
        appliedRevision: 0,
        health: { status: 'healthy', ownerReviewLagMs: 50 },
        objects: [],
      });
      const desired1 = HostDesiredSetSchema.parse(
        await exchange.exchange(
          physicalConnection,
          new TextEncoder().encode(JSON.stringify(healthySync1))
        )
      );
      expect(leaseRenewals).toBe(1);
      expect(desired1.objects).toHaveLength(1);
      expect(desired1.objects[0]?.id).toBe('build-1');

      // Healthy Sync #2 reports Succeeded -> settles image and advances want to forget.
      const healthySync2 = HostObjectInventorySchema.parse({
        schemaVersion: 1,
        session: {
          physicalEpoch: TEST_EPOCH,
          connectionGeneration: 1,
          receiptStoreId: TEST_STORE,
        },
        seq: 3,
        appliedRevision: desired1.revision,
        health: { status: 'healthy', ownerReviewLagMs: 40 },
        objects: [
          {
            id: 'build-1',
            kind: 'image',
            phase: 'succeeded',
            attempt: 1,
            result: { digest: TEST_DIGEST },
          },
        ],
      });
      const desired2 = HostDesiredSetSchema.parse(
        await exchange.exchange(
          physicalConnection,
          new TextEncoder().encode(JSON.stringify(healthySync2))
        )
      );
      expect(leaseRenewals).toBe(2);
      expect(settledImages).toEqual([{ objectId: 'build-1', digest: TEST_DIGEST }]);
      // Core explicitly sends want='forget' so Host deletes the retained terminal object.
      expect(desired2.objects).toHaveLength(1);
      expect(desired2.objects[0]).toMatchObject({ id: 'build-1', want: 'forget' });

      // Healthy Sync #3 confirms Host applied desired2.revision and dropped build-1 -> forgotten!
      const healthySync3 = HostObjectInventorySchema.parse({
        schemaVersion: 1,
        session: {
          physicalEpoch: TEST_EPOCH,
          connectionGeneration: 1,
          receiptStoreId: TEST_STORE,
        },
        seq: 4,
        appliedRevision: desired2.revision,
        health: { status: 'healthy', ownerReviewLagMs: 20 },
        objects: [],
      });
      const desired3 = HostDesiredSetSchema.parse(
        await exchange.exchange(
          physicalConnection,
          new TextEncoder().encode(JSON.stringify(healthySync3))
        )
      );
      expect(desired3.objects).toEqual([]);

      const stored = storage.owner.read((sqlite) =>
        readNanoHostDesiredObject(sqlite, targetId, 'build-1')
      );
      expect(stored.state).toBe('ready');
      if (stored.state === 'ready') {
        expect(stored.value?.want).toBe('forget');
        expect(stored.value?.forgottenAt).not.toBeNull();
      }

      const result = await runPromise;
      expect(result).toEqual({ digest: TEST_DIGEST });

      // Oversized body fails closed with 409 nanohost_object_set_bound_exceeded.
      await expect(exchange.exchange(physicalConnection, new Uint8Array(524_289))).rejects.toThrow(
        NanoHostObjectExchangeError
      );
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('drives Sandbox standing lifecycle (Create, Bridge Open, Close, ExactStop, Forget) through durable objects', async () => {
    const { coreDb, deploymentId, storage } = await openTestStorage();
    try {
      const targetId = 'host-1';
      const physicalConnection = {};
      const createReceipts: string[] = [];
      const stopReceipts: string[] = [];
      const readiness = {
        targetId,
        identityId: 'host-1',
        deploymentId,
        connectionGeneration: 1,
        physicalEpoch: TEST_EPOCH,
        receiptStoreId: TEST_STORE,
        nativeStorage: storage,
      };
      const exchange = createNanoHostObjectExchange({
        requireExchangeReadiness: (conn) => {
          if (conn !== physicalConnection) throw new Error('wrong connection');
          return readiness;
        },
        readCurrentReadiness: () => readiness,
        readFallbackTargetId: () => targetId,
        readNativeStorage: () => storage,
        onHealthySync: () => {},
        readSettledPreparedImage: async () => null,
        settlePreparedImage: async () => {},
        settleSandboxCreateReceipt: async ({ spec, outcome }) => {
          if (outcome) createReceipts.push(`${spec.createRequestId}:${outcome.kind}`);
        },
        settleSandboxStopReceipt: async ({ result }) => {
          stopReceipts.push(String(result.requestId));
          return true;
        },
        createNotEnqueuedError: (_op, _id, msg) => new Error(msg),
      });

      const incarnationId = 'sbxi_01950000-0000-7000-8000-000000000001';
      const createReqId = '3'.repeat(64);
      const deleteReqId = '4'.repeat(64);
      const startPromise = exchange.startSandboxObject({
        spec: {
          incarnationId,
          sandboxId: incarnationId,
          attemptId: 'att_1',
          leaseId: 'att_1',
          packageSnapshotId: 'pkg_1',
          backendSessionId: incarnationId,
          originPhysicalEpoch: TEST_EPOCH,
          createRequestId: createReqId,
          deleteRequestId: deleteReqId,
          imageDigest: TEST_DIGEST,
          sandboxBindingRef: 'sbx-binding-1',
          sandboxIntegrationBindingRef: 'integration-binding-1',
          policyIntent: {},
          storage: {
            attachmentGeneration: 1,
            layoutDigest: TEST_DIGEST,
            scopeDigest: TEST_DIGEST,
            storageRef: 'wst_1',
            targets: [{ target: '/openkit/threads', volumeRef: 'vol_1' }],
          },
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 20));

      const sync1 = await exchange.exchange(
        physicalConnection,
        new TextEncoder().encode(
          JSON.stringify({
            schemaVersion: 1,
            session: {
              physicalEpoch: TEST_EPOCH,
              connectionGeneration: 1,
              receiptStoreId: TEST_STORE,
            },
            seq: 1,
            appliedRevision: 0,
            health: { status: 'healthy', ownerReviewLagMs: 10 },
            objects: [],
          })
        )
      );
      expect(sync1.objects).toHaveLength(1);
      expect(sync1.objects[0]).toMatchObject({ id: incarnationId, kind: 'sandbox', want: 'run' });

      // Host reports Running (Create settled + Worker Shim bridge open).
      const sync2 = await exchange.exchange(
        physicalConnection,
        new TextEncoder().encode(
          JSON.stringify({
            schemaVersion: 1,
            session: {
              physicalEpoch: TEST_EPOCH,
              connectionGeneration: 1,
              receiptStoreId: TEST_STORE,
            },
            seq: 2,
            appliedRevision: sync1.revision,
            health: { status: 'healthy', ownerReviewLagMs: 10 },
            objects: [
              {
                id: incarnationId,
                kind: 'sandbox',
                phase: 'running',
                attempt: 1,
                facts: {
                  state: 'open',
                  createState: 'created',
                  outcomeDigest: TEST_DIGEST,
                  receiptPhysicalEpoch: TEST_EPOCH,
                  bridgeOpen: true,
                  accepted: true,
                  integrationReady: true,
                },
              },
            ],
          })
        )
      );
      expect(sync2.objects[0]).toMatchObject({ id: incarnationId, want: 'run' });
      expect(createReceipts).toContain(`${createReqId}:created`);
      expect(await startPromise).toMatchObject({ state: 'created', outcomeDigest: TEST_DIGEST });
      expect(await exchange.awaitSandboxBridgeOpen({ incarnationId })).toEqual({
        accepted: true,
        integrationReady: true,
        state: 'open',
      });

      // Explicit withdrawal via want=absent -> Host reports ExactStop -> Core settles and sends want=forget.
      const stopPromise = exchange.stopSandboxObject({
        incarnationId,
        sandboxId: incarnationId,
        deleteRequestId: deleteReqId,
        originPhysicalEpoch: TEST_EPOCH,
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      const sync3 = await exchange.exchange(
        physicalConnection,
        new TextEncoder().encode(
          JSON.stringify({
            schemaVersion: 1,
            session: {
              physicalEpoch: TEST_EPOCH,
              connectionGeneration: 1,
              receiptStoreId: TEST_STORE,
            },
            seq: 3,
            appliedRevision: sync2.revision,
            health: { status: 'healthy', ownerReviewLagMs: 10 },
            objects: [
              {
                id: incarnationId,
                kind: 'sandbox',
                phase: 'absent',
                proof: {
                  kind: 'exact_stop',
                  incarnationId,
                  sandboxId: incarnationId,
                  originPhysicalEpoch: TEST_EPOCH,
                  observingPhysicalEpoch: TEST_EPOCH,
                  writerObservation: {
                    state: 'detached',
                    storageRef: 'wst_1',
                    scopeDigest: TEST_DIGEST,
                    attachmentGeneration: 1,
                  },
                },
              },
            ],
          })
        )
      );
      expect(stopReceipts).toContain(deleteReqId);
      expect(sync3.objects[0]).toMatchObject({ id: incarnationId, want: 'forget' });
      expect(await stopPromise).toMatchObject({
        state: 'deleted',
        proofKind: 'exact',
        incarnationId,
        sandboxId: incarnationId,
      });
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('executes storage.inspect (with writer-hold settlement) and storage.purge end to end', async () => {
    const { coreDb, deploymentId, storage } = await openTestStorage();
    try {
      const targetId = 'host-1';
      const physicalConnection = {};
      const settledHolds: string[] = [];
      const readiness = {
        targetId,
        identityId: 'host-1',
        deploymentId,
        connectionGeneration: 1,
        physicalEpoch: TEST_EPOCH,
        receiptStoreId: TEST_STORE,
        nativeStorage: storage,
      };
      const exchange = createNanoHostObjectExchange({
        requireExchangeReadiness: (conn) => {
          if (conn !== physicalConnection) throw new Error('wrong connection');
          return readiness;
        },
        readCurrentReadiness: () => readiness,
        readFallbackTargetId: () => targetId,
        readNativeStorage: () => storage,
        onHealthySync: () => {},
        readSettledPreparedImage: async () => null,
        settlePreparedImage: async () => {},
        verifyStorageAdmission: ({ operation, objectId, spec, volumeTarget }) => {
          if (volumeTarget && volumeTarget.hostStoreId !== readiness.receiptStoreId) {
            throw new Error(`not enqueued: ${operation}:${objectId}`);
          }
          return operation === 'storage.inspect'
            ? {
                writerHold: {
                  storageRef: spec.storageRef,
                  revision: 1,
                  attachmentGeneration: spec.attachmentGeneration,
                  sandboxBindingRef: 'sbx-binding-1',
                  targetId,
                  deploymentId,
                  physicalEpoch: TEST_EPOCH,
                  connectionGeneration: 1,
                  scopeDigest: TEST_DIGEST,
                  layoutDigest: TEST_DIGEST,
                  targets: [{ target: '/openkit/threads', volumeRef: 'vol_1' }],
                },
              }
            : {};
        },
        resolveStorageWriterHold: async ({ writerHold }) => {
          settledHolds.push(writerHold.storageRef);
        },
        createNotEnqueuedError: (_op, _id, msg) => new Error(msg),
      });

      const inspectId = '5'.repeat(64);
      const inspectPromise = exchange.runStorageObject({
        operation: 'storage.inspect',
        objectId: inspectId,
        spec: { operation: 'inspect', storageRef: 'wst_1', attachmentGeneration: 1 },
      });
      const purgeId = '6'.repeat(64);
      const purgePromise = exchange.runStorageObject({
        operation: 'storage.purge',
        objectId: purgeId,
        spec: { operation: 'purge', storageRef: 'wst_2', attachmentGeneration: 2 },
        volumeTarget: {
          targetId,
          identityId: 'host-1',
          deploymentId,
          connectionGeneration: 1,
          physicalEpoch: TEST_EPOCH,
          hostStoreId: TEST_STORE,
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 20));

      const sync1 = await exchange.exchange(
        physicalConnection,
        new TextEncoder().encode(
          JSON.stringify({
            schemaVersion: 1,
            session: {
              physicalEpoch: TEST_EPOCH,
              connectionGeneration: 1,
              receiptStoreId: TEST_STORE,
            },
            seq: 1,
            appliedRevision: 0,
            health: { status: 'healthy', ownerReviewLagMs: 10 },
            objects: [],
          })
        )
      );
      expect(sync1.objects).toHaveLength(2);
      expect(sync1.objects.map((o) => `${o.kind}:${o.id}:${o.want}`)).toEqual([
        `storage:${inspectId}:run`,
        `storage:${purgeId}:run`,
      ]);

      const sync2 = await exchange.exchange(
        physicalConnection,
        new TextEncoder().encode(
          JSON.stringify({
            schemaVersion: 1,
            session: {
              physicalEpoch: TEST_EPOCH,
              connectionGeneration: 1,
              receiptStoreId: TEST_STORE,
            },
            seq: 2,
            appliedRevision: sync1.revision,
            health: { status: 'healthy', ownerReviewLagMs: 10 },
            objects: [
              {
                id: inspectId,
                kind: 'storage',
                phase: 'succeeded',
                attempt: 1,
                result: {
                  storageRef: 'wst_1',
                  state: 'available',
                  layoutDigest: TEST_DIGEST,
                  scopeDigest: TEST_DIGEST,
                  attachment: null,
                  capacity: { availableBytes: 1000, totalBytes: 2000 },
                  targets: [{ target: '/openkit/threads', volumeRef: 'vol_1', initialized: true }],
                },
              },
              {
                id: purgeId,
                kind: 'storage',
                phase: 'succeeded',
                attempt: 1,
                result: { state: 'purged', storageRef: 'wst_2' },
              },
            ],
          })
        )
      );
      expect(settledHolds).toEqual(['wst_1']);
      expect(sync2.objects.every((o) => o.want === 'forget')).toBe(true);
      expect(await inspectPromise).toMatchObject({ storageRef: 'wst_1', state: 'available' });
      expect(await purgePromise).toEqual({ state: 'purged', storageRef: 'wst_2' });
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('serves image.build input bytes from durable nanohost_object_blobs after Core restart and prunes on forget', async () => {
    const { coreDb, deploymentId, storage } = await openTestStorage();
    try {
      const targetId = 'host-1';
      const physicalConnection = {};
      const readiness = {
        targetId,
        identityId: 'host-1',
        deploymentId,
        connectionGeneration: 1,
        physicalEpoch: TEST_EPOCH,
        receiptStoreId: TEST_STORE,
        nativeStorage: storage,
      };
      const makeExchange = () =>
        createNanoHostObjectExchange({
          requireExchangeReadiness: (conn) => {
            if (conn !== physicalConnection) throw new Error('wrong connection');
            return readiness;
          },
          readCurrentReadiness: () => readiness,
          readFallbackTargetId: () => targetId,
          readNativeStorage: () => storage,
          onHealthySync: () => {},
          readSettledPreparedImage: async () => null,
          settlePreparedImage: async () => {},
          createNotEnqueuedError: (_op, _id, msg) => new Error(msg),
        });

      const dockerfileBody = Buffer.from('FROM scratch\nCOPY . /\n', 'utf8');
      const dockerfileDigest = `sha256:${createHash('sha256').update(dockerfileBody).digest('hex')}`;
      const objectId = '7'.repeat(64);
      const spec = {
        operation: 'build' as const,
        contextRef: 'empty',
        contextDigest: TEST_DIGEST,
        dockerfileDigest,
        dockerfileByteLength: dockerfileBody.byteLength,
        arguments: {},
        argumentsDigest: TEST_DIGEST,
        egress: [],
        layerLimit: 8,
        outputLimitBytes: 1024 * 1024,
        timeLimitSeconds: 120,
      };

      // Instance 1 admits image.build non-blockingly and drops out of memory (simulating restart).
      const instance1 = makeExchange();
      const admitted = await instance1.admitImageObject({
        objectId,
        operation: 'image.build',
        spec,
        dockerfileBody,
      });
      expect(admitted.objectId).toBe(objectId);

      // Instance 2 (fresh process, zero in-memory state) serves fetchBuildInput from SQLite blob.
      const instance2 = makeExchange();
      let deliveredBytes: Buffer | null = null;
      await instance2.fetchBuildInput(
        physicalConnection,
        new Request('http://local/api/nanohost/transport/objects/bytes/build-input', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ objectId, dockerfileDigest }),
        }),
        () => {},
        async (file, commit) => {
          return commit(() => {
            deliveredBytes = file.body;
          });
        }
      );
      expect(deliveredBytes).toEqual(dockerfileBody);

      // Host succeeds, Core advances want -> forget, Host drops object -> durable blob pruned.
      const sync1 = await instance2.exchange(
        physicalConnection,
        new TextEncoder().encode(
          JSON.stringify({
            schemaVersion: 1,
            session: {
              physicalEpoch: TEST_EPOCH,
              connectionGeneration: 1,
              receiptStoreId: TEST_STORE,
            },
            seq: 1,
            appliedRevision: admitted.revision,
            health: { status: 'healthy', ownerReviewLagMs: 10 },
            objects: [
              {
                id: objectId,
                kind: 'image',
                phase: 'succeeded',
                attempt: 1,
                result: { digest: TEST_DIGEST },
              },
            ],
          })
        )
      );
      expect(sync1.objects[0]).toMatchObject({ id: objectId, want: 'forget' });

      await instance2.exchange(
        physicalConnection,
        new TextEncoder().encode(
          JSON.stringify({
            schemaVersion: 1,
            session: {
              physicalEpoch: TEST_EPOCH,
              connectionGeneration: 1,
              receiptStoreId: TEST_STORE,
            },
            seq: 2,
            appliedRevision: sync1.revision,
            health: { status: 'healthy', ownerReviewLagMs: 10 },
            objects: [],
          })
        )
      );
      const afterPrune = storage.owner.read((sqlite) =>
        readNanoHostObjectBlob(sqlite, dockerfileDigest)
      );
      expect(afterPrune.state).toBe('ready');
      if (afterPrune.state === 'ready') expect(afterPrune.value).toBeNull();
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('splits admit/read/withdraw cleanly and never withdraws on wait failure', async () => {
    const { coreDb, deploymentId, storage } = await openTestStorage();
    try {
      const targetId = 'host-1';
      const readiness = {
        targetId,
        identityId: 'host-1',
        deploymentId,
        connectionGeneration: 1,
        physicalEpoch: TEST_EPOCH,
        receiptStoreId: TEST_STORE,
        nativeStorage: storage,
      };
      const exchange = createNanoHostObjectExchange({
        requireExchangeReadiness: () => readiness,
        readCurrentReadiness: () => readiness,
        readFallbackTargetId: () => targetId,
        readNativeStorage: () => storage,
        onHealthySync: () => {},
        readSettledPreparedImage: async () => null,
        settlePreparedImage: async () => {},
        createNotEnqueuedError: (_op, _id, msg) => new Error(msg),
      });

      const objectId = '8'.repeat(64);
      const spec = { operation: 'acquire' as const, imageReference: 'ghcr.io/openkit/a:1' };
      const first = await exchange.admitImageObject({
        objectId,
        operation: 'image.acquire',
        spec,
      });
      // Idempotent repeat with identical spec is a no-op.
      const second = await exchange.admitImageObject({
        objectId,
        operation: 'image.acquire',
        spec,
      });
      expect(second.revision).toBe(first.revision);
      // Different spec for same objectId conflicts (409).
      await expect(
        exchange.admitImageObject({
          objectId,
          operation: 'image.acquire',
          spec: { operation: 'acquire', imageReference: 'ghcr.io/openkit/b:2' },
        })
      ).rejects.toMatchObject({ status: 409, code: 'nanohost_object_spec_conflict' });

      // Aborted wait NEVER withdraws the durable want.
      const abort = new AbortController();
      abort.abort(new Error('caller disconnected'));
      await expect(exchange.waitForImageObject({ objectId, signal: abort.signal })).rejects.toThrow(
        'caller disconnected'
      );
      expect(exchange.readImageObjectStatus(objectId)?.want).toBe('run');

      // Explicit withdraw advances want -> absent.
      await exchange.withdrawImageObject(objectId);
      expect(exchange.readImageObjectStatus(objectId)?.want).toBe('absent');
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('re-derives missing Image, Sandbox, and Storage wants from durable records on boot', async () => {
    const { coreDb, deploymentId, storage } = await openTestStorage();
    try {
      const targetId = 'host-1';
      const imageObjId = '9'.repeat(64);
      const inspectObjId = 'a'.repeat(64);
      const activeSbxi = 'sbxi_01950000-0000-7000-8000-000000000099';
      const deleteReqId = 'b'.repeat(64);

      const readiness = {
        targetId,
        identityId: 'host-1',
        deploymentId,
        connectionGeneration: 1,
        physicalEpoch: TEST_EPOCH,
        receiptStoreId: TEST_STORE,
        nativeStorage: storage,
      };
      const exchange = createNanoHostObjectExchange({
        requireExchangeReadiness: () => readiness,
        readCurrentReadiness: () => readiness,
        readFallbackTargetId: () => targetId,
        readNativeStorage: () => storage,
        onHealthySync: () => {},
        readSettledPreparedImage: async () => null,
        settlePreparedImage: async () => {},
        readCoreJournalReconcileSources: () => ({
          openImageAcquires: [
            {
              objectId: imageObjId,
              imageReference: 'ghcr.io/openkit/recovered:1',
              settlementMeta: {
                operation: 'image.acquire',
                authoredArtifactId: 'art_1',
                authoredArtifactVersion: 1,
                authoredContentDigest: TEST_DIGEST,
                inputDigest: TEST_DIGEST,
              },
              originalExecutionRef: { executionId: 'exec_1', stepId: 'step_1' },
            },
          ],
          openIdleSandboxDeletes: [
            {
              incarnationId: activeSbxi,
              sandboxBindingRef: 'sbx-binding-99',
              deleteRequestId: deleteReqId,
            },
          ],
          openRetirementInspections: [
            {
              requestId: inspectObjId,
              storageRef: 'wst_99',
              attachmentGeneration: 3,
            },
          ],
        }),
        createNotEnqueuedError: (_op, _id, msg) => new Error(msg),
      });

      // Pre-seed a running Sandbox desired object whose runtime record is already gone / idle-delete open.
      await exchange.admitSandboxObject({
        spec: {
          incarnationId: activeSbxi,
          sandboxId: activeSbxi,
          attemptId: 'att_99',
          leaseId: 'att_99',
          packageSnapshotId: 'pkg_99',
          backendSessionId: activeSbxi,
          originPhysicalEpoch: TEST_EPOCH,
          createRequestId: 'c'.repeat(64),
          deleteRequestId: deleteReqId,
          imageDigest: TEST_DIGEST,
          sandboxBindingRef: 'sbx-binding-99',
          sandboxIntegrationBindingRef: 'integration-binding-99',
          policyIntent: {},
          storage: {
            attachmentGeneration: 1,
            layoutDigest: TEST_DIGEST,
            scopeDigest: TEST_DIGEST,
            storageRef: 'wst_99',
            targets: [{ target: '/openkit/threads', volumeRef: 'vol_99' }],
          },
        },
      });

      const reconciled = await exchange.reconcileDurableDesiredObjects(targetId);
      expect(reconciled).toEqual({ derived: 2, withdrawn: 1, forgotten: 0 });
      expect(exchange.readImageObjectStatus(imageObjId)).toMatchObject({
        want: 'run',
        spec: { operation: 'acquire', imageReference: 'ghcr.io/openkit/recovered:1' },
      });
      expect(exchange.readSandboxObjectStatus(activeSbxi)).toMatchObject({
        want: 'absent',
        settlementMeta: { stopMode: 'idle', idleDeleteReceiptRequired: true },
      });
      expect(exchange.readStorageObjectStatus(inspectObjId)).toMatchObject({
        want: 'run',
        spec: { operation: 'inspect', storageRef: 'wst_99', attachmentGeneration: 3 },
        settlementMeta: { retirementInspection: true },
      });
    } finally {
      coreDb.sqlite.close();
    }
  });
});
