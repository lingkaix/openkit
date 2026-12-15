import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId, canonicalJsonText } from '@openkit/protocol';
import {
  HostDesiredSetSchema,
  HostObjectInventorySchema,
  NANOHOST_OBJECT_EXCHANGE_MAX_OBJECTS,
} from '@openkit/worker-protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { settlePreparedNanoHostImage } from '../app.js';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import { observeHostLeaseRenewals } from '../storage/core-write-witness-transport.fixture.js';
import { readDataRootLayoutMarker } from '../storage/fs-layout.js';
import {
  ControlNanoHostDesiredObjectsResultSchema,
  NanoHostDesiredObjectsRefusal,
} from '../storage/nanohost-desired-objects-codecs.js';
import {
  readNanoHostDesiredObject,
  readNanoHostDesiredSet,
  readNanoHostObjectBlob,
} from '../storage/nanohost-desired-objects-native.js';
import { transitionAdmittedNanoHostRuntimeTarget } from '../storage/nanohost-transport-owner.js';
import {
  mutateAdmittedTestNanoHost,
  openAdmittedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import {
  acquire,
  openImageSession,
  objectId as preparedId,
  success,
} from '../test-support/core-write-witness-image.fixture.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { writeOpenCoreIdleDeleteIntent } from '../test-support/open-core-idle-delete.js';
import { closeTestCoreDb, createTestCoreDb, createTestStore } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { publishCoreJournal } from './core-journal-owner.js';
import {
  bindSchedulerExecutionAttemptSession,
  createSchedulerExecutionAttempt,
  finalizeSchedulerExecutionAttemptInput,
} from './execution-attempt-records.js';
import {
  createNanoHostObjectExchange,
  NanoHostObjectExchangeError,
} from './nanohost-object-exchange.js';
import { WorkerImageSettlementSchema } from './worker-image-settlements.js';

const TEST_EPOCH = 'hepoch_01950000-0000-7000-8000-000000000001';
const TEST_STORE = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const TEST_DIGEST = `sha256:${'a'.repeat(64)}`;

const tempDirs: string[] = [];

async function openTestStorage() {
  const dir = mkdtempSync(join(tmpdir(), 'openkit-desired-objects-'));
  tempDirs.push(dir);
  const coreDb = createTestCoreDb(dir);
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

/** Registers the live Ready connection the real session admission publishes before a transfer upsert. */
function admitReadyConnection(
  storage: Awaited<ReturnType<typeof openTestStorage>>['storage'],
  readiness: {
    readonly connectionId: string;
    readonly targetId: string;
    readonly identityId: string;
    readonly deploymentId: string;
    readonly connectionGeneration: number;
    readonly physicalEpoch: string;
    readonly receiptStoreId: string;
  }
) {
  const barrier = storage.publicationBarrier;
  if (!barrier) throw new Error('Ready Host admission has no publication barrier.');
  barrier.registerActiveConnection({
    connectionId: readiness.connectionId,
    targetId: readiness.targetId,
    identityId: readiness.identityId,
    deploymentId: readiness.deploymentId,
    connectionGeneration: readiness.connectionGeneration,
    physicalEpoch: readiness.physicalEpoch,
    receiptStoreId: readiness.receiptStoreId,
  });
}

/** Opens the scheduler attempt a Sandbox Run admission resolves. The spec must use the returned attempt. */
async function openSandboxAttempt(
  coreDb: ReturnType<typeof createTestCoreDb>,
  binding: { readonly packageSnapshotId: string; readonly sandboxBindingRef: string }
) {
  const store = createTestStore({ dataRoot: coreDb.dataRoot });
  const ownerUserId = ensureLocalUser(coreDb);
  const { id: workspaceId } = await store.createWorkspace('Idle resident');
  recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId });
  const { id: threadId } = await store.createThread(workspaceId, 'Cleanup');
  const admission = createSchedulerAdmissionEntry(coreDb, {
    workspaceId,
    threadId,
    turnId: allocateEntityId('tu'),
    queueEntryId: `queue-${workspaceId}`,
    backendId: 'nanohost',
    triggerActor: { kind: 'user', id: ownerUserId },
    inputRef: {
      owner: { kind: 'workspace', workspaceId },
      inputId: 'in_witness',
      digest: '1'.repeat(64),
    },
    requestedAgentId: 'agent_worker',
  });
  const { attemptId } = createSchedulerExecutionAttempt(coreDb, {
    entry: admission,
    preparationInput: {},
  });
  bindSchedulerExecutionAttemptSession(coreDb, {
    attemptId,
    launchId: allocateEntityId('launch'),
  });
  finalizeSchedulerExecutionAttemptInput(coreDb, {
    attemptId,
    inputRef: binding.packageSnapshotId,
    bindingRef: binding.sandboxBindingRef,
  });
  return { attemptId };
}

function preparedBuildMeta(authoredArtifactId: string) {
  return {
    operation: 'image.build' as const,
    authoredArtifactId,
    authoredArtifactVersion: 1 as const,
    authoredContentDigest: TEST_DIGEST,
    inputDigest: TEST_DIGEST,
  };
}

/** Records the Epoch sent bound a Ready session publishes before a Host claims an applied revision. */
async function publishEpochSentBound(
  exchange: ReturnType<typeof createNanoHostObjectExchange>,
  physicalConnection: object
) {
  await exchange.exchange(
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
        health: { status: 'healthy', ownerReviewLagMs: 5 },
        objects: [],
      })
    )
  );
}

function imageSettlement(
  coreDb: ReturnType<typeof createTestCoreDb>,
  storage: Awaited<ReturnType<typeof openTestStorage>>['storage']
): Parameters<typeof createNanoHostObjectExchange>[0]['settlePreparedImage'] {
  return ({ objectId, meta, outcome, readiness }) => {
    const { targetId, identityId, deploymentId, physicalEpoch, connectionGeneration } = readiness;
    return settlePreparedNanoHostImage(
      coreDb,
      { state: 'ready', value: storage },
      {
        target: { targetId, identityId, deploymentId, physicalEpoch, connectionGeneration },
        settlement: WorkerImageSettlementSchema.parse({ ...meta, requestId: objectId, outcome }),
      }
    );
  };
}

async function emitSandbox(
  exchange: ReturnType<typeof createNanoHostObjectExchange>,
  physicalConnection: object,
  id: string
) {
  const emitted = await exchange.exchange(
    physicalConnection,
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
      )
    )
  );
  expect(emitted.objects).toMatchObject([{ id, kind: 'sandbox', want: 'run' }]);
  return emitted;
}

/** Binds an attempt the idle-delete witness already inserted, so admission can resolve it. */
function finishSandboxAttempt(
  coreDb: ReturnType<typeof createTestCoreDb>,
  attemptId: string,
  binding: { readonly packageSnapshotId: string; readonly sandboxBindingRef: string }
) {
  bindSchedulerExecutionAttemptSession(coreDb, {
    attemptId,
    launchId: allocateEntityId('launch'),
  });
  finalizeSchedulerExecutionAttemptInput(coreDb, {
    attemptId,
    inputRef: binding.packageSnapshotId,
    bindingRef: binding.sandboxBindingRef,
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('nanohost desired objects store and exchange', () => {
  it('enforces immutable specs, monotonic wants, and 64-object snapshot bound via control-store worker', async () => {
    const { coreDb, deploymentId, storage } = await openTestStorage();
    try {
      const targetId = 'host-1';
      const expectedTenure = {
        targetId,
        identityId: targetId,
        deploymentId,
        connectionGeneration: 1,
        physicalEpoch: TEST_EPOCH,
        receiptStoreId: TEST_STORE,
        connectionId: randomUUID(),
      };
      admitReadyConnection(storage, expectedTenure);
      const mutateHostDesiredObjects = async (
        db: typeof coreDb,
        mutation: Extract<
          Parameters<typeof publishCoreJournal>[1],
          { kind: 'host-desired-objects' }
        >['mutation']
      ) => {
        const raw = await publishCoreJournal(
          db,
          { kind: 'host-desired-objects', mutation },
          { expectedTenure },
          { observedAt: '2026-12-13T00:00:00.000Z' }
        );
        return ControlNanoHostDesiredObjectsResultSchema.parse(JSON.parse(raw!));
      };

      const r1 = await mutateHostDesiredObjects(coreDb, {
        kind: 'upsert',
        targetId,
        object: {
          id: 'img-1',
          kind: 'image',
          want: 'run',
          spec: { operation: 'acquire', imageReference: `ghcr.io/openkit/worker@${TEST_DIGEST}` },
        },
      });
      expect(r1.revision).toBe(1);

      // Idempotent upsert with identical spec does not fail or bump revision.
      const r1Repeat = await mutateHostDesiredObjects(coreDb, {
        kind: 'upsert',
        targetId,
        object: {
          id: 'img-1',
          kind: 'image',
          want: 'run',
          spec: { operation: 'acquire', imageReference: `ghcr.io/openkit/worker@${TEST_DIGEST}` },
        },
      });
      expect(r1Repeat.revision).toBe(1);

      // Mutating spec for an existing ID fails closed with 409.
      await expect(
        mutateHostDesiredObjects(coreDb, {
          kind: 'upsert',
          targetId,
          object: {
            id: 'img-1',
            kind: 'image',
            want: 'run',
            spec: { operation: 'inspect', imageDigest: TEST_DIGEST },
          },
        })
      ).rejects.toThrow(NanoHostDesiredObjectsRefusal);

      // Monotonic want transition run -> absent succeeds, absent -> run fails closed.
      const r2 = await mutateHostDesiredObjects(coreDb, {
        kind: 'advance-want',
        advanceRequestId: 'image-1-withdraw',
        targetId,
        objectId: 'img-1',
        want: 'absent',
      });
      expect(r2.revision).toBe(2);
      await expect(
        mutateHostDesiredObjects(coreDb, {
          kind: 'advance-want',
          advanceRequestId: 'image-1-reverse',
          targetId,
          objectId: 'img-1',
          want: 'run',
        })
      ).rejects.toThrow(NanoHostDesiredObjectsRefusal);

      // Fill up to 64 active objects; the 65th fails closed with nanohost_object_set_bound_exceeded.
      for (let i = 2; i <= NANOHOST_OBJECT_EXCHANGE_MAX_OBJECTS; i += 1) {
        await mutateHostDesiredObjects(coreDb, {
          kind: 'upsert',
          targetId,
          object: {
            id: `img-${i}`,
            kind: 'image',
            want: 'run',
            spec: { operation: 'inspect', imageDigest: TEST_DIGEST },
          },
        });
      }
      await expect(
        mutateHostDesiredObjects(coreDb, {
          kind: 'upsert',
          targetId,
          object: {
            id: 'img-65',
            kind: 'image',
            want: 'run',
            spec: { operation: 'inspect', imageDigest: TEST_DIGEST },
          },
        })
      ).rejects.toThrow(/exceeds/i);

      const read = readNanoHostDesiredSet(coreDb.sqlite, targetId);
      expect(read.objects).toHaveLength(NANOHOST_OBJECT_EXCHANGE_MAX_OBJECTS);
    } finally {
      closeTestCoreDb(coreDb);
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
        connectionId: randomUUID(),
        targetId,
        identityId: targetId,
        deploymentId,
        connectionGeneration: 1,
        physicalEpoch: TEST_EPOCH,
        receiptStoreId: TEST_STORE,
        nativeStorage: storage,
      };
      admitReadyConnection(storage, readiness);

      const exchange = createNanoHostObjectExchange({
        requireExchangeReadiness: (conn) => {
          if (conn !== physicalConnection) throw new Error('wrong connection');
          return readiness;
        },
        readCurrentReadiness: () => readiness,
        readFallbackTargetId: () => targetId,
        readNativeStorage: () => storage,
        readCoreDb: () => coreDb,
        onHealthySync: () => {
          leaseRenewals += 1;
        },
        readSettledPreparedImage: async () => null,
        settlePreparedImage: async (input) => {
          await imageSettlement(coreDb, storage)(input);
          const { objectId, outcome } = input;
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
      const buildId = '1'.repeat(64);
      const runPromise = exchange.runImageObject({
        objectId: buildId,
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
        settlementMeta: preparedBuildMeta('ar_00000000-0000-7ce7-b2d8-9d02176fb5b5'),
      });

      // Allow upsert to commit before Host syncs.
      await expect
        .poll(async () => (await exchange.readDesiredObject(targetId, buildId))?.want)
        .toBe('run');

      // Healthy Sync #1 picks up the build and renews H1 lease.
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
      expect(desired1.objects[0]?.id).toBe(buildId);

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
            id: buildId,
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
      expect(settledImages).toEqual([{ objectId: buildId, digest: TEST_DIGEST }]);
      // The success reply is the committed Run. Forget is emitted on the next Sync, after the
      // prepared-image handoff matches that desired metadata.
      expect(desired2.objects).toHaveLength(1);
      expect(desired2.objects[0]).toMatchObject({ id: buildId, want: 'run' });

      const forgetSync = HostObjectInventorySchema.parse({
        schemaVersion: 1,
        session: {
          physicalEpoch: TEST_EPOCH,
          connectionGeneration: 1,
          receiptStoreId: TEST_STORE,
        },
        seq: 4,
        appliedRevision: desired2.revision,
        health: { status: 'healthy', ownerReviewLagMs: 20 },
        objects: [
          {
            id: buildId,
            kind: 'image',
            phase: 'succeeded',
            attempt: 1,
            result: { digest: TEST_DIGEST },
          },
        ],
      });
      const desiredForget = HostDesiredSetSchema.parse(
        await exchange.exchange(
          physicalConnection,
          new TextEncoder().encode(JSON.stringify(forgetSync))
        )
      );
      expect(desiredForget.objects).toHaveLength(1);
      expect(desiredForget.objects[0]).toMatchObject({ id: buildId, want: 'forget' });

      // The following Sync confirms Host applied that Forget and dropped the build.
      const healthySync3 = HostObjectInventorySchema.parse({
        schemaVersion: 1,
        session: {
          physicalEpoch: TEST_EPOCH,
          connectionGeneration: 1,
          receiptStoreId: TEST_STORE,
        },
        seq: 5,
        appliedRevision: desiredForget.revision,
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
      expect(desired3.revision).toBeGreaterThan(desiredForget.revision);

      const stored = readNanoHostDesiredObject(coreDb.sqlite, targetId, buildId);
      expect(stored?.want).toBe('forget');
      expect(stored?.forgottenAt).not.toBeNull();

      const result = await runPromise;
      expect(result).toEqual({ digest: TEST_DIGEST });

      // Oversized body fails closed with 409 nanohost_object_set_bound_exceeded.
      await expect(exchange.exchange(physicalConnection, new Uint8Array(524_289))).rejects.toThrow(
        NanoHostObjectExchangeError
      );
    } finally {
      closeTestCoreDb(coreDb);
    }
  });

  it('drives Sandbox standing lifecycle (Create, Bridge Open, Close, ExactStop, Forget) through durable objects', async () => {
    const { coreDb, deploymentId, storage } = await openTestStorage();
    try {
      const targetId = 'host-1';
      const physicalConnection = {};
      const createReceipts: string[] = [];
      const readiness = {
        connectionId: randomUUID(),
        targetId,
        identityId: 'host-1',
        deploymentId,
        connectionGeneration: 1,
        physicalEpoch: TEST_EPOCH,
        receiptStoreId: TEST_STORE,
        nativeStorage: storage,
      };
      admitReadyConnection(storage, readiness);
      const exchange = createNanoHostObjectExchange({
        requireExchangeReadiness: (conn) => {
          if (conn !== physicalConnection) throw new Error('wrong connection');
          return readiness;
        },
        readCurrentReadiness: () => readiness,
        readFallbackTargetId: () => targetId,
        readNativeStorage: () => storage,
        readCoreDb: () => coreDb,
        onHealthySync: () => {},
        readSettledPreparedImage: async () => null,
        settlePreparedImage: async () => {},
        settleSandboxCreateReceipt: async ({ spec, outcome }) => {
          if (outcome) createReceipts.push(`${spec.createRequestId}:${outcome.kind}`);
        },
        createNotEnqueuedError: (_op, _id, msg) => new Error(msg),
      });

      const incarnationId = 'sbxi_01950000-0000-7000-8000-000000000001';
      const createReqId = '3'.repeat(64);
      const deleteReqId = '4'.repeat(64);
      const packageSnapshotId = 'pkg_1';
      const sandboxBindingRef = 'sbx-binding-1';
      const { attemptId } = await openSandboxAttempt(coreDb, {
        packageSnapshotId,
        sandboxBindingRef,
      });
      const startPromise = exchange.startSandboxObject({
        spec: {
          incarnationId,
          sandboxId: incarnationId,
          attemptId,
          leaseId: attemptId,
          packageSnapshotId,
          backendSessionId: incarnationId,
          originPhysicalEpoch: TEST_EPOCH,
          createRequestId: createReqId,
          deleteRequestId: deleteReqId,
          imageDigest: TEST_DIGEST,
          sandboxBindingRef,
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
      await expect
        .poll(async () => (await exchange.readDesiredObject(targetId, incarnationId))?.want)
        .toBe('run');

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
      await expect
        .poll(async () => (await exchange.readDesiredObject(targetId, incarnationId))?.want)
        .toBe('absent');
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
      const exact = {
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
      };
      expect(
        readNanoHostDesiredObject(coreDb.sqlite, readiness.targetId, incarnationId)
      ).toMatchObject({
        want: 'forget',
        spec: { deleteRequestId: deleteReqId },
        lastStatus: { phase: 'absent', proof: { kind: 'exact_stop', ...exact } },
      });
      expect(sync3.objects[0]).toMatchObject({ id: incarnationId, want: 'forget' });
      expect(await stopPromise).toMatchObject({ state: 'deleted', proofKind: 'exact', ...exact });
    } finally {
      closeTestCoreDb(coreDb);
    }
  });

  it('executes storage.inspect (with writer-hold settlement) and storage.purge end to end', async () => {
    const { coreDb, deploymentId, storage } = await openTestStorage();
    try {
      const targetId = 'host-1';
      const physicalConnection = {};
      const settledHolds: string[] = [];
      const readiness = {
        connectionId: randomUUID(),
        targetId,
        identityId: 'host-1',
        deploymentId,
        connectionGeneration: 1,
        physicalEpoch: TEST_EPOCH,
        receiptStoreId: TEST_STORE,
        nativeStorage: storage,
      };
      admitReadyConnection(storage, readiness);
      const exchange = createNanoHostObjectExchange({
        requireExchangeReadiness: (conn) => {
          if (conn !== physicalConnection) throw new Error('wrong connection');
          return readiness;
        },
        readCurrentReadiness: () => readiness,
        readFallbackTargetId: () => targetId,
        readNativeStorage: () => storage,
        readCoreDb: () => coreDb,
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
      await expect
        .poll(async () => (await exchange.readDesiredObject(targetId, purgeId))?.want)
        .toBe('run');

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
      closeTestCoreDb(coreDb);
    }
  });

  it('serves image.build input bytes from durable host_object_blobs after Core restart and prunes on forget', async () => {
    const { coreDb, deploymentId, storage } = await openTestStorage();
    try {
      const targetId = 'host-1';
      const physicalConnection = {};
      const readiness = {
        connectionId: randomUUID(),
        targetId,
        identityId: 'host-1',
        deploymentId,
        connectionGeneration: 1,
        physicalEpoch: TEST_EPOCH,
        receiptStoreId: TEST_STORE,
        nativeStorage: storage,
      };
      admitReadyConnection(storage, readiness);
      const makeExchange = () =>
        createNanoHostObjectExchange({
          requireExchangeReadiness: (conn) => {
            if (conn !== physicalConnection) throw new Error('wrong connection');
            return readiness;
          },
          readCurrentReadiness: () => readiness,
          readFallbackTargetId: () => targetId,
          readNativeStorage: () => storage,
          readCoreDb: () => coreDb,
          onHealthySync: () => {},
          readSettledPreparedImage: async () => null,
          settlePreparedImage: imageSettlement(coreDb, storage),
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
        settlementMeta: preparedBuildMeta('ar_00000000-0000-7ce7-b2d8-9d02176fb5b7'),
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
      await publishEpochSentBound(instance2, physicalConnection);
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
            seq: 2,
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
      expect(sync1.objects[0]).toMatchObject({ id: objectId, want: 'run' });
      const syncForget = await instance2.exchange(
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
            appliedRevision: sync1.revision,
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
      expect(syncForget.objects[0]).toMatchObject({ id: objectId, want: 'forget' });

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
            seq: 4,
            appliedRevision: syncForget.revision,
            health: { status: 'healthy', ownerReviewLagMs: 10 },
            objects: [],
          })
        )
      );
      const afterPrune = readNanoHostObjectBlob(coreDb.sqlite, dockerfileDigest);
      expect(afterPrune).toBeNull();
    } finally {
      closeTestCoreDb(coreDb);
    }
  });

  it('splits admit/read/withdraw cleanly and never withdraws on wait failure', async () => {
    const { coreDb, deploymentId, storage } = await openTestStorage();
    try {
      const targetId = 'host-1';
      const readiness = {
        connectionId: randomUUID(),
        targetId,
        identityId: 'host-1',
        deploymentId,
        connectionGeneration: 1,
        physicalEpoch: TEST_EPOCH,
        receiptStoreId: TEST_STORE,
        nativeStorage: storage,
      };
      admitReadyConnection(storage, readiness);
      const exchange = createNanoHostObjectExchange({
        requireExchangeReadiness: () => readiness,
        readCurrentReadiness: () => readiness,
        readFallbackTargetId: () => targetId,
        readNativeStorage: () => storage,
        readCoreDb: () => coreDb,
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
      expect((await exchange.readImageObjectStatus(objectId))?.want).toBe('run');

      // A withdrawal before any emission has no Host obligation to hold.
      await exchange.withdrawImageObject(objectId);
      expect((await exchange.readImageObjectStatus(objectId))?.want).toBe('forget');
    } finally {
      closeTestCoreDb(coreDb);
    }
  });

  it('keeps desired-object state in core.sqlite with zero separate rebuild path', async () => {
    const { coreDb, deploymentId, storage } = await openTestStorage();
    try {
      const targetId = 'host-1';
      const activeSbxi = 'sbxi_01950000-0000-7000-8000-000000000099';
      const deleteReqId = 'b'.repeat(64);

      const readiness = {
        connectionId: randomUUID(),
        targetId,
        identityId: 'host-1',
        deploymentId,
        connectionGeneration: 1,
        physicalEpoch: TEST_EPOCH,
        receiptStoreId: TEST_STORE,
        nativeStorage: storage,
      };
      admitReadyConnection(storage, readiness);
      const exchange = createNanoHostObjectExchange({
        requireExchangeReadiness: () => readiness,
        readCurrentReadiness: () => readiness,
        readFallbackTargetId: () => targetId,
        readNativeStorage: () => storage,
        readCoreDb: () => coreDb,
        onHealthySync: () => {},
        readSettledPreparedImage: async () => null,
        settlePreparedImage: async () => {},
        createNotEnqueuedError: (_op, _id, msg) => new Error(msg),
      });

      expect('reconcileDurableDesiredObjects' in exchange).toBe(false);
      const packageSnapshotId = 'pkg_99';
      const sandboxBindingRef = 'sbx-binding-99';
      const attemptId = allocateEntityId('attempt');
      await writeOpenCoreIdleDeleteIntent(coreDb, {
        physicalEpoch: TEST_EPOCH,
        targetId,
        deploymentId,
        incarnationId: activeSbxi,
        deleteRequestId: deleteReqId,
        attemptId,
        sandboxBindingRef,
      });
      finishSandboxAttempt(coreDb, attemptId, { packageSnapshotId, sandboxBindingRef });
      await exchange.admitSandboxObject({
        spec: {
          incarnationId: activeSbxi,
          sandboxId: activeSbxi,
          attemptId,
          leaseId: attemptId,
          packageSnapshotId,
          backendSessionId: activeSbxi,
          originPhysicalEpoch: TEST_EPOCH,
          createRequestId: 'c'.repeat(64),
          deleteRequestId: deleteReqId,
          imageDigest: TEST_DIGEST,
          sandboxBindingRef,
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
      await exchange.withdrawSandboxObject({
        incarnationId: activeSbxi,
        stopMode: 'idle',
        idleDeleteReceiptRequired: true,
        deleteRequestId: deleteReqId,
      });
      expect(await exchange.readSandboxObjectStatus(activeSbxi)).toMatchObject({
        want: 'forget',
        originEpochId: TEST_EPOCH,
        everContacted: false,
        settlementMeta: { stopMode: 'idle', idleDeleteReceiptRequired: true },
      });
    } finally {
      closeTestCoreDb(coreDb);
    }
  });

  it('executes transfer reference.import for credentials with zero secrets in SQLite and zeroes live buffers (R6)', async () => {
    const { coreDb, deploymentId, storage } = await openTestStorage();
    try {
      const targetId = 'host-1';
      const physicalConnection = {};
      const readiness = {
        connectionId: randomUUID(),
        targetId,
        identityId: 'host-1',
        deploymentId,
        connectionGeneration: 1,
        physicalEpoch: TEST_EPOCH,
        receiptStoreId: TEST_STORE,
        nativeStorage: storage,
      };
      admitReadyConnection(storage, readiness);
      const exchange = createNanoHostObjectExchange({
        requireExchangeReadiness: (conn) => {
          if (conn !== physicalConnection) throw new Error('wrong connection');
          return readiness;
        },
        readCurrentReadiness: () => readiness,
        readFallbackTargetId: () => targetId,
        readNativeStorage: () => storage,
        readCoreDb: () => coreDb,
        onHealthySync: () => {},
        readSettledPreparedImage: async () => null,
        settlePreparedImage: async () => {},
        createNotEnqueuedError: (_op, _id, msg) => new Error(msg),
      });

      const incarnationId = 'sbxi_01950000-0000-7000-8000-0000000000aa';
      const objectId = 'd'.repeat(64);
      const secretText = 'fixture-ephemeral-credential-payload-999';
      const secretBody = Buffer.from(secretText, 'utf8');
      const secretDigest = `sha256:${createHash('sha256').update(secretBody).digest('hex')}`;
      const providerBinding = {
        providerName: 'openai',
        secretRef: 'vault_secret_marker_xyz',
      };

      const importPromise = exchange.runTransferObject({
        operation: 'reference.import',
        objectId,
        spec: {
          operation: 'import',
          incarnationId,
          sandboxId: incarnationId,
          attachmentGeneration: 1,
          slot: 'runtime-credential',
          relativePath: 'openai.json',
          entryKind: 'file',
          executable: false,
          byteLength: secretBody.byteLength,
          credentialSlot: true,
          hasProviderBinding: true,
        },
        importPayload: {
          entryKind: 'file',
          executable: false,
          byteLength: secretBody.byteLength,
          sha256: secretDigest,
          body: secretBody,
          providerBinding,
        },
      });
      await expect
        .poll(async () => (await exchange.readDesiredObject(targetId, objectId))?.want)
        .toBe('run');

      // Verify zero secrets, digests, or providerBinding entered SQLite desired objects or blobs (R6).
      const row = coreDb.sqlite
        .prepare(
          'SELECT spec_json, settlement_meta_json FROM host_desired_objects WHERE object_id = ?'
        )
        .get(objectId) as { spec_json: string; settlement_meta_json: string | null } | undefined;
      const blobCount = (
        coreDb.sqlite.prepare('SELECT COUNT(*) AS c FROM host_object_blobs').get() as { c: number }
      ).c;
      expect(blobCount).toBe(0);
      const serialized = `${row?.spec_json ?? ''}${row?.settlement_meta_json ?? ''}`;
      expect(serialized).not.toContain(secretText);
      expect(serialized).not.toContain(secretDigest);
      expect(serialized).not.toContain('vault_secret_marker_xyz');

      // Host fetches live credential bytes over the object-bound bytes/import route.
      let fetchedBody: Buffer | undefined;
      let fetchedProvider: Readonly<Record<string, unknown>> | undefined;
      await exchange.fetchTransferImportBytes(
        physicalConnection,
        new Request('http://local/api/nanohost/transport/objects/bytes/import', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ objectId }),
        }),
        () => {},
        async (stream, commit) =>
          commit(() => {
            fetchedBody = stream.payload.body ? Buffer.from(stream.payload.body) : undefined;
            fetchedProvider = stream.payload.providerBinding;
          })
      );
      expect(fetchedBody?.toString('utf8')).toBe(secretText);
      expect(fetchedProvider).toEqual(providerBinding);

      // Host settles transfer.import -> Core returns result, advances want=forget, and wipes secret buffer.
      await publishEpochSentBound(exchange, physicalConnection);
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
            seq: 2,
            appliedRevision: 1,
            health: { status: 'healthy', ownerReviewLagMs: 5 },
            objects: [
              {
                id: objectId,
                kind: 'transfer',
                phase: 'succeeded',
                attempt: 1,
                result: {
                  state: 'imported',
                  reference: `sandbox://${incarnationId}/runtime-credential/openai.json`,
                  byteLength: secretBody.byteLength,
                  credentialProtection: {
                    ephemeral: true,
                    outsideRetainedStorage: true,
                    excludedFromCapture: true,
                    excludedFromExport: true,
                  },
                },
              },
            ],
          })
        )
      );
      expect(sync1.objects[0]).toMatchObject({ id: objectId, want: 'forget' });
      expect(await importPromise).toMatchObject({
        state: 'imported',
        reference: `sandbox://${incarnationId}/runtime-credential/openai.json`,
        byteLength: secretBody.byteLength,
      });
      // Secret buffer must be zeroed after completion.
      expect(secretBody.every((byte) => byte === 0)).toBe(true);
    } finally {
      closeTestCoreDb(coreDb);
    }
  });

  it('executes transfer file.export and workspace.collect with object-bound byte streams and zero secret check persistence', async () => {
    const { coreDb, deploymentId, storage } = await openTestStorage();
    try {
      const targetId = 'host-1';
      const physicalConnection = {};
      const readiness = {
        connectionId: randomUUID(),
        targetId,
        identityId: 'host-1',
        deploymentId,
        connectionGeneration: 1,
        physicalEpoch: TEST_EPOCH,
        receiptStoreId: TEST_STORE,
        nativeStorage: storage,
      };
      admitReadyConnection(storage, readiness);
      const head = { tree: '1'.repeat(40), manifest: '2'.repeat(40) };
      const previousHead = { tree: '3'.repeat(40), manifest: '4'.repeat(40) };
      const acceptedBase = { tree: '5'.repeat(40), manifest: '6'.repeat(40) };
      const exportBytes = Buffer.from('{"event":"completed"}\n', 'utf8');
      const exportDigest = `sha256:${createHash('sha256').update(exportBytes).digest('hex')}`;
      const collectArchive = Buffer.from('candidate-diff-bytes', 'utf8');
      const collectDigest = `sha256:${createHash('sha256').update(collectArchive).digest('hex')}`;

      const exchange = createNanoHostObjectExchange({
        requireExchangeReadiness: (conn) => {
          if (conn !== physicalConnection) throw new Error('wrong connection');
          return readiness;
        },
        readCurrentReadiness: () => readiness,
        readFallbackTargetId: () => targetId,
        readNativeStorage: () => storage,
        readCoreDb: () => coreDb,
        onHealthySync: () => {},
        readSettledPreparedImage: async () => null,
        settlePreparedImage: async () => {},
        stageTransferExport: async (spec, objectId) => ({
          stagingPath: `/tmp/staged-export-${objectId}`,
          byteLength: exportBytes.byteLength,
          sha256: exportDigest,
          relativePath: spec.relativePath,
          slot: spec.slot,
        }),
        stageTransferCollectCandidate: async (_spec, objectId) => ({
          stagingPath: `/tmp/staged-collect-${objectId}`,
          byteLength: collectArchive.byteLength,
          sha256: collectDigest,
          head,
          previousHead,
          acceptedBase,
          unstable: false,
        }),
        createNotEnqueuedError: (_op, _id, msg) => new Error(msg),
      });

      const incarnationId = 'sbxi_01950000-0000-7000-8000-0000000000bb';
      const exportId = 'e'.repeat(64);
      const collectId = 'f'.repeat(64);
      const secretEnvValue = 'SECRET_API_KEY_VALUE_DO_NOT_PERSIST';

      const exportPromise = exchange.runTransferObject({
        operation: 'file.export',
        objectId: exportId,
        spec: {
          operation: 'export',
          incarnationId,
          sandboxId: incarnationId,
          slot: 'capture',
          relativePath: 'events.jsonl',
          presence: 'required',
          purpose: 'terminal',
          maxByteLength: 256 * 1024 * 1024,
          terminalBarrierProved: true,
        },
      });
      const collectPromise = exchange.runTransferObject({
        operation: 'workspace.collect',
        objectId: collectId,
        spec: {
          operation: 'collect',
          incarnationId,
          sandboxId: incarnationId,
          mode: 'capture',
          storageRef: 'wst_collect',
          scopeDigest: TEST_DIGEST,
          attachmentGeneration: 1,
          workSlot: 'default',
          collectionId: 'col_1',
          acceptedBase,
          lastCaptured: previousHead,
          hasCredentialChecks: true,
          attemptNonce: 'att_collect',
        },
        collectChecks: {
          runtimeEnv: [secretEnvValue],
          loopbackDigests: ['a'.repeat(64)],
        },
      });
      await expect
        .poll(async () => (await exchange.readDesiredObject(targetId, collectId))?.want)
        .toBe('run');

      // Verify collectChecks never entered durable SQLite spec_json (R6).
      const collectRow = coreDb.sqlite
        .prepare('SELECT spec_json FROM host_desired_objects WHERE object_id = ?')
        .get(collectId) as { spec_json: string } | undefined;
      expect(collectRow?.spec_json ?? '').not.toContain(secretEnvValue);

      // Host fetches ephemeral collect-checks, uploads export bytes and collect candidate archive.
      const checksResp = await exchange.fetchTransferCollectChecks(
        physicalConnection,
        new Request('http://local/api/nanohost/transport/objects/bytes/collect-checks', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ objectId: collectId }),
        }),
        () => {}
      );
      expect(checksResp).toEqual({
        objectId: collectId,
        checks: { runtimeEnv: [secretEnvValue], loopbackDigests: ['a'.repeat(64)] },
      });

      await exchange.receiveTransferExportBytes(
        physicalConnection,
        new Request('http://local/api/nanohost/transport/objects/bytes/export', {
          method: 'POST',
          headers: {
            'content-type': 'application/octet-stream',
            'x-openkit-object-id': exportId,
            'x-openkit-request-id': exportId,
          },
          body: exportBytes,
        })
      );
      await exchange.receiveTransferCollectCandidate(
        physicalConnection,
        new Request('http://local/api/nanohost/transport/objects/bytes/collect', {
          method: 'POST',
          headers: {
            'content-type': 'application/octet-stream',
            'x-openkit-object-id': collectId,
            'x-openkit-request-id': collectId,
          },
          body: collectArchive,
        })
      );

      // Host reports both Succeeded on Sync -> Core merges durable stagingPath and advances want=forget.
      await publishEpochSentBound(exchange, physicalConnection);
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
            seq: 2,
            appliedRevision: 2,
            health: { status: 'healthy', ownerReviewLagMs: 5 },
            objects: [
              {
                id: exportId,
                kind: 'transfer',
                phase: 'succeeded',
                attempt: 1,
                result: {
                  state: 'exported',
                  slot: 'capture',
                  relativePath: 'events.jsonl',
                  byteLength: exportBytes.byteLength,
                  sha256: exportDigest,
                },
              },
              {
                id: collectId,
                kind: 'transfer',
                phase: 'succeeded',
                attempt: 1,
                result: {
                  outcome: 'candidate',
                  head,
                  previousHead,
                  acceptedBase,
                  unstable: false,
                  byteLength: collectArchive.byteLength,
                  sha256: collectDigest,
                },
              },
            ],
          })
        )
      );
      expect(sync1.objects.every((o) => o.want === 'forget')).toBe(true);
      expect(await exportPromise).toMatchObject({
        slot: 'capture',
        relativePath: 'events.jsonl',
        stagingPath: `/tmp/staged-export-${exportId}`,
        byteLength: exportBytes.byteLength,
        sha256: exportDigest,
      });
      expect(await collectPromise).toMatchObject({
        outcome: 'candidate',
        stagingPath: `/tmp/staged-collect-${collectId}`,
        head,
        previousHead,
        acceptedBase,
        unstable: false,
        byteLength: collectArchive.byteLength,
        sha256: collectDigest,
      });
      // Ephemeral collectChecks are discarded on settlement; refetching must fail closed (409).
      await expect(
        exchange.fetchTransferCollectChecks(
          physicalConnection,
          new Request('http://local/api/nanohost/transport/objects/bytes/collect-checks', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ objectId: collectId }),
          }),
          () => {}
        )
      ).rejects.toMatchObject({ status: 409 });
    } finally {
      closeTestCoreDb(coreDb);
    }
  });

  it('bumps desired revision when closing want=forget tombstones so Host kernel sees no same-revision canonical-byte mismatch', async () => {
    const { coreDb, deploymentId, storage } = await openTestStorage();
    try {
      const targetId = 'host-1';
      const physicalConnection = {};
      const readiness = {
        connectionId: randomUUID(),
        targetId,
        identityId: targetId,
        deploymentId,
        connectionGeneration: 1,
        physicalEpoch: TEST_EPOCH,
        receiptStoreId: TEST_STORE,
        nativeStorage: storage,
      };
      admitReadyConnection(storage, readiness);
      const exchange = createNanoHostObjectExchange({
        requireExchangeReadiness: (conn) => {
          if (conn !== physicalConnection) throw new Error('wrong connection');
          return readiness;
        },
        readCurrentReadiness: () => readiness,
        readFallbackTargetId: () => targetId,
        readNativeStorage: () => storage,
        readCoreDb: () => coreDb,
        onHealthySync: () => {},
        readSettledPreparedImage: async () => null,
        settlePreparedImage: imageSettlement(coreDb, storage),
        createNotEnqueuedError: (_op, _id, msg) => new Error(msg),
      });

      // Mirror apps/nanohost/src/host_kernel.rs handle_desired equal-revision canonical-bytes check.
      let appliedRevision = 0;
      let lastDesiredCanonical: string | null = null;
      const applyDesiredOnHostKernel = (desired: ReturnType<typeof HostDesiredSetSchema.parse>) => {
        const canonical = canonicalJsonText(desired);
        if (desired.revision === appliedRevision && lastDesiredCanonical !== null) {
          expect(canonical).toBe(lastDesiredCanonical);
        }
        if (desired.revision >= appliedRevision) {
          appliedRevision = desired.revision;
          lastDesiredCanonical = canonical;
        }
      };

      const dockerfileBody = Buffer.from('FROM scratch\n', 'utf8');
      const dockerfileDigest = `sha256:${createHash('sha256').update(dockerfileBody).digest('hex')}`;
      const buildId = '2'.repeat(64);
      const runPromise = exchange.runImageObject({
        objectId: buildId,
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
        settlementMeta: preparedBuildMeta('ar_00000000-0000-7ce7-b2d8-9d02176fb5b6'),
      });
      await expect
        .poll(async () => (await exchange.readDesiredObject(targetId, buildId))?.want)
        .toBe('run');

      const sync1 = HostDesiredSetSchema.parse(
        await exchange.exchange(
          physicalConnection,
          new TextEncoder().encode(
            JSON.stringify(
              HostObjectInventorySchema.parse({
                schemaVersion: 1,
                session: {
                  physicalEpoch: TEST_EPOCH,
                  connectionGeneration: 1,
                  receiptStoreId: TEST_STORE,
                },
                seq: 1,
                appliedRevision,
                health: { status: 'healthy', ownerReviewLagMs: 10 },
                objects: [],
              })
            )
          )
        )
      );
      expect(sync1.objects).toMatchObject([{ id: buildId, want: 'run' }]);
      applyDesiredOnHostKernel(sync1);

      // Report terminal image build -> Core advances want to 'forget'.
      const desiredForget = HostDesiredSetSchema.parse(
        await exchange.exchange(
          physicalConnection,
          new TextEncoder().encode(
            JSON.stringify(
              HostObjectInventorySchema.parse({
                schemaVersion: 1,
                session: {
                  physicalEpoch: TEST_EPOCH,
                  connectionGeneration: 1,
                  receiptStoreId: TEST_STORE,
                },
                seq: 2,
                appliedRevision,
                health: { status: 'healthy', ownerReviewLagMs: 10 },
                objects: [
                  {
                    id: buildId,
                    kind: 'image',
                    phase: 'succeeded',
                    attempt: 1,
                    result: { digest: TEST_DIGEST },
                  },
                ],
              })
            )
          )
        )
      );
      expect(desiredForget.objects).toMatchObject([{ id: buildId, want: 'run' }]);
      applyDesiredOnHostKernel(desiredForget);
      const emittedForget = HostDesiredSetSchema.parse(
        await exchange.exchange(
          physicalConnection,
          new TextEncoder().encode(
            JSON.stringify(
              HostObjectInventorySchema.parse({
                schemaVersion: 1,
                session: {
                  physicalEpoch: TEST_EPOCH,
                  connectionGeneration: 1,
                  receiptStoreId: TEST_STORE,
                },
                seq: 3,
                appliedRevision,
                health: { status: 'healthy', ownerReviewLagMs: 10 },
                objects: [
                  {
                    id: buildId,
                    kind: 'image',
                    phase: 'succeeded',
                    attempt: 1,
                    result: { digest: TEST_DIGEST },
                  },
                ],
              })
            )
          )
        )
      );
      expect(emittedForget.revision).toBeGreaterThan(sync1.revision);
      expect(emittedForget.objects).toMatchObject([{ id: buildId, want: 'forget' }]);
      applyDesiredOnHostKernel(emittedForget);

      // Host applies the Forget revision and omits the object -> Core closes the tombstone.
      const desiredAfterClosure = HostDesiredSetSchema.parse(
        await exchange.exchange(
          physicalConnection,
          new TextEncoder().encode(
            JSON.stringify(
              HostObjectInventorySchema.parse({
                schemaVersion: 1,
                session: {
                  physicalEpoch: TEST_EPOCH,
                  connectionGeneration: 1,
                  receiptStoreId: TEST_STORE,
                },
                seq: 4,
                appliedRevision,
                health: { status: 'healthy', ownerReviewLagMs: 10 },
                objects: [],
              })
            )
          )
        )
      );
      expect(desiredAfterClosure.objects).toEqual([]);
      // Verify the Host kernel sees no same-revision canonical-byte mismatch before revision assertion.
      applyDesiredOnHostKernel(desiredAfterClosure);
      expect(desiredAfterClosure.revision).toBeGreaterThan(emittedForget.revision);
      expect(canonicalJsonText(desiredAfterClosure)).not.toBe(canonicalJsonText(emittedForget));

      // Steady-state follow-up Sync with no tombstone closed keeps revision and canonical bytes identical.
      const desiredSteady = HostDesiredSetSchema.parse(
        await exchange.exchange(
          physicalConnection,
          new TextEncoder().encode(
            JSON.stringify(
              HostObjectInventorySchema.parse({
                schemaVersion: 1,
                session: {
                  physicalEpoch: TEST_EPOCH,
                  connectionGeneration: 1,
                  receiptStoreId: TEST_STORE,
                },
                seq: 5,
                appliedRevision,
                health: { status: 'healthy', ownerReviewLagMs: 10 },
                objects: [],
              })
            )
          )
        )
      );
      expect(desiredSteady.revision).toBe(desiredAfterClosure.revision);
      expect(canonicalJsonText(desiredSteady)).toBe(canonicalJsonText(desiredAfterClosure));
      applyDesiredOnHostKernel(desiredSteady);

      await expect(runPromise).resolves.toEqual({ digest: TEST_DIGEST });
    } finally {
      closeTestCoreDb(coreDb);
    }
  });

  it('rejects a wrong-object exact_stop proof atomically without persisting lastStatus or advancing revision', async () => {
    const { coreDb, deploymentId, storage } = await openTestStorage();
    try {
      const targetId = 'host-1';
      const physicalConnection = {};
      let leaseRenewals = 0;
      const readiness = {
        connectionId: randomUUID(),
        targetId,
        identityId: targetId,
        deploymentId,
        connectionGeneration: 1,
        physicalEpoch: TEST_EPOCH,
        receiptStoreId: TEST_STORE,
        nativeStorage: storage,
      };
      admitReadyConnection(storage, readiness);
      const exchange = createNanoHostObjectExchange({
        requireExchangeReadiness: () => readiness,
        readCurrentReadiness: () => readiness,
        readFallbackTargetId: () => targetId,
        readNativeStorage: () => storage,
        readCoreDb: () => coreDb,
        onHealthySync: () => {
          leaseRenewals += 1;
        },
        readSettledPreparedImage: async () => null,
        settlePreparedImage: async () => {},
        createNotEnqueuedError: (_op, _id, msg) => new Error(msg),
      });

      const s1 = 'sbxi_01950000-0000-7000-8000-0000000000a1';
      const s2 = 'sbxi_01950000-0000-7000-8000-0000000000a2';
      const packageSnapshotId = 'pkg-wrong-proof';
      const sandboxBindingRef = 'bind-wrong-proof';
      const { attemptId } = await openSandboxAttempt(coreDb, {
        packageSnapshotId,
        sandboxBindingRef,
      });
      await exchange.admitSandboxObject({
        spec: {
          incarnationId: s1,
          sandboxId: s1,
          attemptId,
          leaseId: attemptId,
          packageSnapshotId,
          backendSessionId: s1,
          originPhysicalEpoch: TEST_EPOCH,
          createRequestId: '6'.repeat(64),
          deleteRequestId: '7'.repeat(64),
          imageDigest: TEST_DIGEST,
          sandboxBindingRef,
          sandboxIntegrationBindingRef: 'int-wrong-proof',
          policyIntent: {},
          storage: {
            attachmentGeneration: 1,
            layoutDigest: TEST_DIGEST,
            scopeDigest: TEST_DIGEST,
            storageRef: 'storage-wrong-proof',
            targets: [{ target: '/openkit/threads', volumeRef: 'vol-wrong-proof' }],
          },
        },
      });
      const emitted = await emitSandbox(exchange, physicalConnection, s1);
      expect(leaseRenewals).toBe(1);
      leaseRenewals = 0;
      await exchange.withdrawSandboxObject({
        incarnationId: s1,
        deleteRequestId: '7'.repeat(64),
      });

      // Establish pre-post status (`unknown`) on S1 at seq=2. appliedRevision stays inside the sent bound.
      const observed = await exchange.exchange(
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
            appliedRevision: emitted.revision,
            health: { status: 'healthy', ownerReviewLagMs: 0 },
            objects: [
              {
                id: s1,
                kind: 'sandbox',
                phase: 'unknown',
                attempt: 1,
                what: 'teardown_pending',
                inspection: 'sandbox.delete',
              },
            ],
          })
        )
      );
      const before = await exchange.readDesiredObject(targetId, s1);
      const beforeSet = await exchange.readDesiredSet(targetId);
      expect(before?.lastStatus?.phase).toBe('unknown');
      expect(beforeSet.revision).toBe(2);
      expect(leaseRenewals).toBe(1);

      // Post { id: S1, phase: 'absent', proof: exact_stop(S2) } -> must fail 409 atomically.
      await expect(
        exchange.exchange(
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
              appliedRevision: observed.revision,
              health: { status: 'healthy', ownerReviewLagMs: 0 },
              objects: [
                {
                  id: s1,
                  kind: 'sandbox',
                  phase: 'absent',
                  proof: {
                    kind: 'exact_stop',
                    incarnationId: s2,
                    sandboxId: s2,
                    originPhysicalEpoch: TEST_EPOCH,
                    observingPhysicalEpoch: TEST_EPOCH,
                    writerObservation: {},
                  },
                },
              ],
            })
          )
        )
      ).rejects.toMatchObject({ status: 409, code: 'nanohost_object_protocol_fault' });

      // Rejected post must leave zero durable trace: pre-post lastStatus, revision, seq, and lease untouched.
      const after = await exchange.readDesiredObject(targetId, s1);
      expect(after?.lastStatus).toEqual(before?.lastStatus);
      expect(after?.want).toBe('absent');
      expect(after?.settledAt).toBeNull();
      expect(after?.desiredRevision).toBe(before?.desiredRevision);
      expect(after?.lastObservedSeq).toBe(2);
      expect((await exchange.readDesiredSet(targetId)).revision).toBe(beforeSet.revision);
      expect(leaseRenewals).toBe(1);

      // recoverSandboxObject(S1) observes pre-post state (unknown -> 409 recovery_required), never S2's proof.
      let consumed = 0;
      await expect(
        exchange.recoverSandboxObject({
          incarnationId: s1,
          sandboxId: s1,
          operation: 'sandbox.delete',
          originPhysicalEpoch: TEST_EPOCH,
          deleteRequestId: '7'.repeat(64),
          consumeResult: async () => {
            consumed += 1;
          },
        })
      ).rejects.toMatchObject({ status: 409, code: 'recovery_required' });
      expect(consumed).toBe(0);
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('A3-a: rejects upsert whose outer sandbox id disagrees with spec incarnationId/sandboxId', async () => {
    const { coreDb, deploymentId, storage } = await openTestStorage();
    try {
      const targetId = 'host-1';
      const readiness = {
        connectionId: randomUUID(),
        targetId,
        identityId: targetId,
        deploymentId,
        connectionGeneration: 1,
        physicalEpoch: TEST_EPOCH,
        receiptStoreId: TEST_STORE,
        nativeStorage: storage,
      };
      admitReadyConnection(storage, readiness);
      const exchange = createNanoHostObjectExchange({
        requireExchangeReadiness: () => readiness,
        readCurrentReadiness: () => readiness,
        readFallbackTargetId: () => targetId,
        readNativeStorage: () => storage,
        readCoreDb: () => coreDb,
        onHealthySync: () => {},
        readSettledPreparedImage: async () => null,
        settlePreparedImage: async () => {},
        createNotEnqueuedError: (_op, _id, msg) => new Error(msg),
      });

      const s1 = 'sbxi_01950000-0000-7000-8000-0000000000b1';
      const s2 = 'sbxi_01950000-0000-7000-8000-0000000000b2';
      await expect(
        exchange.upsertDesiredObject(targetId, {
          id: s1,
          kind: 'sandbox',
          want: 'absent',
          spec: {
            incarnationId: s2,
            sandboxId: s2,
            attemptId: 'attempt-a3a',
            leaseId: 'attempt-a3a',
            packageSnapshotId: 'pkg-a3a',
            backendSessionId: s2,
            originPhysicalEpoch: TEST_EPOCH,
            createRequestId: 'create-a3a',
            deleteRequestId: 'd'.repeat(64),
            imageDigest: TEST_DIGEST,
            sandboxBindingRef: 'bind-a3a',
            sandboxIntegrationBindingRef: 'int-a3a',
            policyIntent: {},
            storage: {
              attachmentGeneration: 1,
              layoutDigest: TEST_DIGEST,
              scopeDigest: TEST_DIGEST,
              storageRef: 'storage-a3a',
              targets: [{ target: '/openkit/threads', volumeRef: 'vol-a3a' }],
            },
          },
        })
      ).rejects.toMatchObject({ status: 409, code: 'nanohost_object_protocol_fault' });
      expect(await exchange.readDesiredObject(targetId, s1)).toBeNull();
      expect((await exchange.readDesiredSet(targetId)).revision).toBe(0);
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('A3-b: rejects exact_stop proof whose originPhysicalEpoch differs from admitted spec and session Epoch', async () => {
    const { coreDb, deploymentId, storage } = await openTestStorage();
    try {
      const targetId = 'host-1';
      const physicalConnection = {};
      let leaseRenewals = 0;
      const readiness = {
        connectionId: randomUUID(),
        targetId,
        identityId: targetId,
        deploymentId,
        connectionGeneration: 1,
        physicalEpoch: TEST_EPOCH,
        receiptStoreId: TEST_STORE,
        nativeStorage: storage,
      };
      admitReadyConnection(storage, readiness);
      const exchange = createNanoHostObjectExchange({
        requireExchangeReadiness: () => readiness,
        readCurrentReadiness: () => readiness,
        readFallbackTargetId: () => targetId,
        readNativeStorage: () => storage,
        readCoreDb: () => coreDb,
        onHealthySync: () => {
          leaseRenewals += 1;
        },
        readSettledPreparedImage: async () => null,
        settlePreparedImage: async () => {},
        createNotEnqueuedError: (_op, _id, msg) => new Error(msg),
      });

      const s1 = 'sbxi_01950000-0000-7000-8000-0000000000b3';
      const otherEpoch = 'hepoch_01950000-0000-7000-8000-000000000099';
      const packageSnapshotId = 'pkg-a3b';
      const sandboxBindingRef = 'bind-a3b';
      const { attemptId } = await openSandboxAttempt(coreDb, {
        packageSnapshotId,
        sandboxBindingRef,
      });
      await exchange.admitSandboxObject({
        spec: {
          incarnationId: s1,
          sandboxId: s1,
          attemptId,
          leaseId: attemptId,
          packageSnapshotId,
          backendSessionId: s1,
          originPhysicalEpoch: TEST_EPOCH,
          createRequestId: 'create-a3b',
          deleteRequestId: 'e'.repeat(64),
          imageDigest: TEST_DIGEST,
          sandboxBindingRef,
          sandboxIntegrationBindingRef: 'int-a3b',
          policyIntent: {},
          storage: {
            attachmentGeneration: 1,
            layoutDigest: TEST_DIGEST,
            scopeDigest: TEST_DIGEST,
            storageRef: 'storage-a3b',
            targets: [{ target: '/openkit/threads', volumeRef: 'vol-a3b' }],
          },
        },
      });
      const emitted = await emitSandbox(exchange, physicalConnection, s1);
      expect(leaseRenewals).toBe(1);
      leaseRenewals = 0;
      await exchange.withdrawSandboxObject({
        incarnationId: s1,
        deleteRequestId: 'e'.repeat(64),
      });

      await expect(
        exchange.exchange(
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
              appliedRevision: emitted.revision,
              health: { status: 'healthy', ownerReviewLagMs: 0 },
              objects: [
                {
                  id: s1,
                  kind: 'sandbox',
                  phase: 'absent',
                  proof: {
                    kind: 'exact_stop',
                    incarnationId: s1,
                    sandboxId: s1,
                    originPhysicalEpoch: otherEpoch,
                    observingPhysicalEpoch: TEST_EPOCH,
                    writerObservation: {},
                  },
                },
              ],
            })
          )
        )
      ).rejects.toMatchObject({ status: 409, code: 'nanohost_object_protocol_fault' });

      const after = await exchange.readDesiredObject(targetId, s1);
      expect(after?.lastStatus).toBeNull();
      expect(after?.want).toBe('absent');
      expect(after?.settledAt).toBeNull();
      expect(after?.lastObservedSeq).toBeNull();
      expect((await exchange.readDesiredSet(targetId)).revision).toBe(2);
      expect(leaseRenewals).toBe(0);
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('A9-a: a malformed image success is a per-object contradictory final and the Sync is accepted', async () => {
    const ttl = 79129;
    const renewals = observeHostLeaseRenewals(ttl);
    const f = await openImageSession(undefined, ttl);
    const { send } = await acquire(f);
    const admitted = await send();
    await f.sync(1, 0);
    const baseline = renewals();
    expect(baseline).toBeGreaterThan(0);
    const isolated = await f.sync(2, admitted.revision, success({ digest: 'not-a-digest' }));
    expect(isolated.objects[0]).toMatchObject({ id: preparedId, want: 'absent' });
    expect(f.object(preparedId)).toMatchObject({
      want: 'absent',
      lastObservedSeq: 2,
      lastStatus: { phase: 'failed', cause: 'contradictory_final' },
    });
    expect(await f.receipt()).toMatchObject({
      outcome: { kind: 'failure', failureCode: 'effect_failed' },
    });
    expect(renewals() - baseline).toBe(1);
    // The accepted Sync published the Epoch sent bound. The corrected report is the next seq inside it.
    const corrected = await f.sync(3, isolated.revision, success({ digest: TEST_DIGEST }));
    expect(corrected.revision).toBeGreaterThanOrEqual(isolated.revision);
    expect(f.object(preparedId)).toMatchObject({
      want: 'absent',
      lastStatus: { phase: 'failed' },
    });
    expect(await f.receipt()).toMatchObject({
      outcome: { kind: 'failure', failureCode: 'effect_failed' },
    });
    expect(renewals() - baseline).toBe(2);
  });

  it('A9-b: rejects idle Delete exact_stop with incomplete writerObservation atomically without leaving lastStatus, seq, or health callback', async () => {
    const { coreDb, deploymentId, storage } = await openTestStorage();
    try {
      const targetId = 'host-1';
      const physicalConnection = {};
      let leaseRenewals = 0;
      const readiness = {
        connectionId: randomUUID(),
        targetId,
        identityId: targetId,
        deploymentId,
        connectionGeneration: 1,
        physicalEpoch: TEST_EPOCH,
        receiptStoreId: TEST_STORE,
        nativeStorage: storage,
      };
      admitReadyConnection(storage, readiness);
      const exchange = createNanoHostObjectExchange({
        requireExchangeReadiness: () => readiness,
        readCurrentReadiness: () => readiness,
        readFallbackTargetId: () => targetId,
        readNativeStorage: () => storage,
        readCoreDb: () => coreDb,
        onHealthySync: () => {
          leaseRenewals += 1;
        },
        readSettledPreparedImage: async () => null,
        settlePreparedImage: async () => {},
        createNotEnqueuedError: (_op, _id, msg) => new Error(msg),
      });

      const s1 = 'sbxi_01950000-0000-7000-8000-0000000000b4';
      const deleteReqId = 'f'.repeat(64);
      const packageSnapshotId = 'pkg-a9b';
      const sandboxBindingRef = 'bind-a9b';
      const attemptId = allocateEntityId('attempt');
      await writeOpenCoreIdleDeleteIntent(coreDb, {
        physicalEpoch: TEST_EPOCH,
        targetId,
        deploymentId,
        incarnationId: s1,
        deleteRequestId: deleteReqId,
        attemptId,
        sandboxBindingRef,
      });
      finishSandboxAttempt(coreDb, attemptId, { packageSnapshotId, sandboxBindingRef });
      await exchange.admitSandboxObject({
        spec: {
          incarnationId: s1,
          sandboxId: s1,
          attemptId,
          leaseId: attemptId,
          packageSnapshotId,
          backendSessionId: s1,
          originPhysicalEpoch: TEST_EPOCH,
          createRequestId: 'create-a9b',
          deleteRequestId: deleteReqId,
          imageDigest: TEST_DIGEST,
          sandboxBindingRef,
          sandboxIntegrationBindingRef: 'int-a9b',
          policyIntent: {},
          storage: {
            attachmentGeneration: 1,
            layoutDigest: TEST_DIGEST,
            scopeDigest: TEST_DIGEST,
            storageRef: 'storage-a9b',
            targets: [{ target: '/openkit/threads', volumeRef: 'vol-a9b' }],
          },
        },
      });
      const emitted = await emitSandbox(exchange, physicalConnection, s1);
      expect(leaseRenewals).toBe(1);
      leaseRenewals = 0;
      await exchange.withdrawSandboxObject({
        incarnationId: s1,
        deleteRequestId: deleteReqId,
        idleDeleteReceiptRequired: true,
      });

      await expect(
        exchange.exchange(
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
              appliedRevision: emitted.revision,
              health: { status: 'healthy', ownerReviewLagMs: 0 },
              objects: [
                {
                  id: s1,
                  kind: 'sandbox',
                  phase: 'absent',
                  proof: {
                    kind: 'exact_stop',
                    incarnationId: s1,
                    sandboxId: s1,
                    originPhysicalEpoch: TEST_EPOCH,
                    observingPhysicalEpoch: TEST_EPOCH,
                    writerObservation: { state: 'detached' },
                  },
                },
              ],
            })
          )
        )
      ).rejects.toMatchObject({ status: 409, code: 'nanohost_object_protocol_fault' });

      const afterBad = await exchange.readDesiredObject(targetId, s1);
      expect(afterBad?.lastStatus).toBeNull();
      expect(afterBad?.want).toBe('absent');
      expect(afterBad?.settledAt).toBeNull();
      expect(afterBad?.lastObservedSeq).toBeNull();
      expect((await exchange.readDesiredSet(targetId)).revision).toBe(2);
      expect(leaseRenewals).toBe(0);

      const stoppedAt = '2026-12-13T00:00:00.000Z';
      await mutateAdmittedTestNanoHost(coreDb, (sqlite) => {
        sqlite
          .prepare(
            `INSERT INTO sandbox_runtime_records (
              sandbox_runtime_id, runtime_target_id, origin_physical_epoch, sandbox_binding_ref,
              sandbox_integration_binding_ref, sandbox_compatibility_key, image_digest, environment_class,
              max_open_sessions, max_harnesses, max_active_turns, lifecycle_state, health_state,
              drain_state, cleanup_state, created_at, updated_at, idle_expires_at, stop_request_id
            ) VALUES (?, 'host-1', ?, ?, 'int-a9b', 'compat', ?, 'shared-worker',
              2, 2, 1, 'stopped', 'ready', 'accepting', 'clean', ?, ?, ?, ?)`
          )
          .run(
            s1,
            TEST_EPOCH,
            sandboxBindingRef,
            TEST_DIGEST,
            stoppedAt,
            stoppedAt,
            stoppedAt,
            deleteReqId
          );
      });

      // A corrected resend with the same seq=2 and complete writerObservation must succeed.
      const corrected = await exchange.exchange(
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
            appliedRevision: emitted.revision,
            health: { status: 'healthy', ownerReviewLagMs: 0 },
            objects: [
              {
                id: s1,
                kind: 'sandbox',
                phase: 'absent',
                proof: {
                  kind: 'exact_stop',
                  incarnationId: s1,
                  sandboxId: s1,
                  originPhysicalEpoch: TEST_EPOCH,
                  observingPhysicalEpoch: TEST_EPOCH,
                  writerObservation: {
                    state: 'detached',
                    storageRef: 'storage-a9b',
                    scopeDigest: TEST_DIGEST,
                    attachmentGeneration: 1,
                  },
                },
              },
            ],
          })
        )
      );
      expect(corrected.objects[0]?.want).toBe('absent');
      expect(leaseRenewals).toBe(1);
      const forgotten = await exchange.exchange(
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
            appliedRevision: corrected.revision,
            health: { status: 'healthy', ownerReviewLagMs: 0 },
            objects: [
              {
                id: s1,
                kind: 'sandbox',
                phase: 'absent',
                proof: {
                  kind: 'exact_stop',
                  incarnationId: s1,
                  sandboxId: s1,
                  originPhysicalEpoch: TEST_EPOCH,
                  observingPhysicalEpoch: TEST_EPOCH,
                  writerObservation: {
                    state: 'detached',
                    storageRef: 'storage-a9b',
                    scopeDigest: TEST_DIGEST,
                    attachmentGeneration: 1,
                  },
                },
              },
            ],
          })
        )
      );
      expect(forgotten.objects[0]?.want).toBe('forget');
    } finally {
      coreDb.sqlite.close();
    }
  });
});
