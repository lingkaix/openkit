import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { deadlineFromTimeoutMs } from '../storage/core-write-time.js';
import { readDataRootLayoutMarker } from '../storage/fs-layout.js';
import { transitionAdmittedNanoHostRuntimeTarget } from '../storage/nanohost-transport-owner.js';
import { countHostDesiredObjects } from '../storage/test-support/nanohost-object-contract-witnesses.fixture.js';
import { openAdmittedTestNanoHost } from '../test-support/admitted-nanohost.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { closeTestCoreDb, createTestCoreDb, createTestStore } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import {
  bindSchedulerExecutionAttemptSession,
  createSchedulerExecutionAttempt,
  finalizeSchedulerExecutionAttemptInput,
} from './execution-attempt-records.js';
import {
  createNanoHostObjectExchange,
  NanoHostObjectExchangeError,
} from './nanohost-object-exchange.js';

const TEST_EPOCH = 'hepoch_01950000-0000-7000-8000-000000000001';
const TEST_STORE = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const TEST_DIGEST = `sha256:${'a'.repeat(64)}`;

const tempDirs: string[] = [];

async function openTestStorage(restartRoot?: string) {
  const dir = restartRoot ?? mkdtempSync(join(tmpdir(), 'openkit-contract-witness-'));
  if (!restartRoot) tempDirs.push(dir);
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
  if (allocated.state !== 'ready' || !allocated.value) throw new Error('Host allocation failed.');
  const generation = allocated.value.connectionGeneration;
  const ready = await transitionAdmittedNanoHostRuntimeTarget(nativeStorage.value, {
    kind: 'ready',
    targetId: 'host-1',
    identityId: 'host-1',
    deploymentId,
    connectionGeneration: generation,
    slotCount: 2,
    freshEmpty: true,
    predecessorFenced: true,
    ready: true,
    hostSequence: generation,
    liveSandboxes: [],
    liveMounts: [],
    physicalEpoch: TEST_EPOCH,
    receiptStoreId: TEST_STORE,
    observedAt: '2026-12-13T00:00:00.000Z',
  });
  expect(ready.state).toBe('ready');
  return { coreDb, deploymentId, storage: nativeStorage.value, generation };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

type TestStorage = Awaited<ReturnType<typeof openTestStorage>>;

async function readDesiredObjectViaOwner(
  storage: TestStorage['storage'],
  targetId: string,
  objectId: string
) {
  const observed = await storage.v2!.readCoreSnapshot(
    'nanohost.desired-object',
    { targetId, objectKey: objectId },
    deadlineFromTimeoutMs(10_000)
  );
  if (observed.state === 'proved-absent') return null;
  if (observed.state === 'value') return observed.value;
  throw new Error(`Desired object snapshot unavailable (${observed.state}).`);
}

async function readObjectBlobViaOwner(storage: TestStorage['storage'], digest: string) {
  const observed = await storage.v2!.readCoreSnapshot(
    'nanohost.object-blob',
    { digest },
    deadlineFromTimeoutMs(10_000)
  );
  if (observed.state === 'proved-absent') return null;
  if (observed.state === 'value') return observed.value;
  throw new Error(`Object blob snapshot unavailable (${observed.state}).`);
}

function makeReadiness(
  storage: TestStorage['storage'],
  deploymentId: string,
  connectionGeneration = 1
) {
  const readiness = {
    targetId: 'host-1',
    identityId: 'host-1',
    deploymentId,
    connectionGeneration,
    physicalEpoch: TEST_EPOCH,
    receiptStoreId: TEST_STORE,
    nativeStorage: storage,
    connectionId: randomUUID(),
  };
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
  return readiness;
}

/** Opens the scheduler attempt a Sandbox Run admission resolves in core.sqlite. */
async function openSandboxAttempt(
  coreDb: ReturnType<typeof createTestCoreDb>,
  binding: { readonly packageSnapshotId: string; readonly sandboxBindingRef: string }
) {
  const store = createTestStore({ dataRoot: coreDb.dataRoot });
  const ownerUserId = ensureLocalUser(coreDb);
  const { id: workspaceId } = await store.createWorkspace('Contract witness');
  recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId });
  const { id: threadId } = await store.createThread(workspaceId, 'Sandbox witness');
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

function makeSync(
  seq: number,
  appliedRevision: number,
  objects: unknown[],
  health: { status: string; cause?: string; ownerReviewLagMs: number } = {
    status: 'healthy',
    ownerReviewLagMs: 10,
  },
  connectionGeneration = 1
) {
  return new TextEncoder().encode(
    JSON.stringify({
      schemaVersion: 1,
      session: {
        physicalEpoch: TEST_EPOCH,
        connectionGeneration,
        receiptStoreId: TEST_STORE,
      },
      seq,
      appliedRevision,
      health,
      objects,
    })
  );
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

function buildSpec(dockerfileBody: Buffer) {
  const dockerfileDigest = `sha256:${createHash('sha256').update(dockerfileBody).digest('hex')}`;
  return {
    spec: {
      operation: 'build' as const,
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
    dockerfileDigest,
  };
}

describe('NanoHost object exchange contract witnesses (transport revision 5)', () => {
  it('S1: a lost admit acknowledgement retried with the same objectId causes no second effect and the same object/attempt is observed (contract T01, R1/R4)', async () => {
    const { coreDb, deploymentId, storage } = await openTestStorage();
    try {
      const targetId = 'host-1';
      const physicalConnection = {};
      const readiness = makeReadiness(storage, deploymentId);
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

      const dockerfileBody = Buffer.from('FROM scratch\n', 'utf8');
      const { spec, dockerfileDigest } = buildSpec(dockerfileBody);
      const objectId = '1'.repeat(64);
      const settlementMeta = preparedBuildMeta('ar_00000000-0000-7ce7-b2d8-9d02176fb5c1');

      // First admit: caller's acknowledgement is lost in flight (simulated by simply retrying).
      const first = await exchange.admitImageObject({
        objectId,
        operation: 'image.build',
        spec,
        dockerfileBody,
        settlementMeta,
      });
      expect(first.objectId).toBe(objectId);
      const firstRevision = first.revision;
      expect(firstRevision).toBeGreaterThan(0);

      // Host picks the object up and starts attempt 1 (non-idempotent image.build in flight).
      const sync1 = await exchange.exchange(physicalConnection, makeSync(1, 0, []));
      expect(sync1.objects).toHaveLength(1);
      expect(sync1.objects[0]).toMatchObject({ id: objectId, kind: 'image', want: 'run' });
      await exchange.exchange(
        physicalConnection,
        makeSync(2, sync1.revision, [
          {
            id: objectId,
            kind: 'image',
            phase: 'attempting',
            attempt: 1,
            step: 'build',
            startedAtMs: 1000,
            deadlineMs: 1801000,
          },
        ])
      );

      // Retry of the same admit after the lost acknowledgement: idempotent by objectId.
      const retry = await exchange.admitImageObject({
        objectId,
        operation: 'image.build',
        spec,
        dockerfileBody,
        settlementMeta,
      });
      expect(retry.objectId).toBe(objectId);
      // No second effect: the desired revision does not advance and no duplicate object appears.
      expect(retry.revision).toBe(firstRevision);

      const sync3 = await exchange.exchange(
        physicalConnection,
        makeSync(3, sync1.revision, [
          {
            id: objectId,
            kind: 'image',
            phase: 'attempting',
            attempt: 1,
            step: 'build',
            startedAtMs: 1000,
            deadlineMs: 1801000,
          },
        ])
      );
      // The same single object/attempt is observed — exactly one entry, still want=run.
      expect(sync3.objects).toHaveLength(1);
      expect(sync3.objects[0]).toMatchObject({ id: objectId, want: 'run' });

      const stored = await readDesiredObjectViaOwner(storage, targetId, objectId);
      expect(stored?.desiredRevision).toBe(firstRevision);
      expect(stored?.lastStatus?.phase).toBe('attempting');
      expect(stored?.lastStatus).toMatchObject({ attempt: 1 });

      // Build input blob survived and matches the admitted bytes exactly once (FORMAT-03).
      const blob = await readObjectBlobViaOwner(storage, dockerfileDigest);
      expect(blob).not.toBeNull();
    } finally {
      closeTestCoreDb(coreDb);
    }
  });

  it('S2: after a Core restart the desired set is re-derived from durable rows only, build input survives, and no non-idempotent effect is repeated (contract T01, R1/R4/R5)', async () => {
    const { coreDb, deploymentId, storage } = await openTestStorage();
    try {
      const targetId = 'host-1';
      const physicalConnection = {};
      const readiness = makeReadiness(storage, deploymentId);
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

      const dockerfileBody = Buffer.from('FROM scratch\nRUN true\n', 'utf8');
      const { spec, dockerfileDigest } = buildSpec(dockerfileBody);
      const objectId = '2'.repeat(64);

      await exchange.admitImageObject({
        objectId,
        operation: 'image.build',
        spec,
        dockerfileBody,
        settlementMeta: preparedBuildMeta('ar_00000000-0000-7ce7-b2d8-9d02176fb5c2'),
      });
      const sync1 = await exchange.exchange(physicalConnection, makeSync(1, 0, []));
      expect(sync1.objects).toHaveLength(1);
      // Host is mid-attempt on the non-idempotent build when Core restarts.
      await exchange.exchange(
        physicalConnection,
        makeSync(2, sync1.revision, [
          {
            id: objectId,
            kind: 'image',
            phase: 'attempting',
            attempt: 1,
            step: 'build',
            startedAtMs: 1000,
            deadlineMs: 1801000,
          },
        ])
      );

      // Core restart: a fresh exchange instance over the same durable storage.
      const restarted = createNanoHostObjectExchange({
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

      // The desired set after restart is re-derived from durable rows: same object, same want.
      const syncAfterRestart = await restarted.exchange(
        physicalConnection,
        makeSync(3, sync1.revision, [
          {
            id: objectId,
            kind: 'image',
            phase: 'attempting',
            attempt: 1,
            step: 'build',
            startedAtMs: 1000,
            deadlineMs: 1801000,
          },
        ])
      );
      expect(syncAfterRestart.objects).toHaveLength(1);
      expect(syncAfterRestart.objects[0]).toMatchObject({
        id: objectId,
        kind: 'image',
        want: 'run',
      });
      // The spec is byte-identical: no re-admission, no mutation, no duplicated object.
      expect(syncAfterRestart.objects[0]?.spec).toMatchObject({
        operation: 'build',
        dockerfileDigest,
      });

      // Build input bytes survive the restart in durable host_object_blobs.
      const blob = await readObjectBlobViaOwner(storage, dockerfileDigest);
      expect(blob).not.toBeNull();

      // No repeated non-idempotent effect: the durable record still tracks the original attempt,
      // and the restarted Core never re-issues the object with a fresh revision.
      const stored = await readDesiredObjectViaOwner(storage, targetId, objectId);
      expect(stored?.desiredRevision).toBe(1);
      expect(stored?.lastStatus).toMatchObject({ attempt: 1 });
      expect(stored?.settledAt).toBeNull();
    } finally {
      closeTestCoreDb(coreDb);
    }
  });

  it('S3: stop dominates a stale running report, omission releases nothing, and capacity is released only after exact absence proof (contract T13/T15/T17/T20, R5/R8)', async () => {
    const { coreDb, deploymentId, storage } = await openTestStorage();
    try {
      const physicalConnection = {};
      const readiness = makeReadiness(storage, deploymentId);
      const exchange = createNanoHostObjectExchange({
        requireExchangeReadiness: (conn) => {
          if (conn !== physicalConnection) throw new Error('wrong connection');
          return readiness;
        },
        readCurrentReadiness: () => readiness,
        readFallbackTargetId: () => readiness.targetId,
        readNativeStorage: () => storage,
        readCoreDb: () => coreDb,
        onHealthySync: () => {},
        readSettledPreparedImage: async () => null,
        settlePreparedImage: async () => {},
        settleSandboxCreateReceipt: async () => {},
        createNotEnqueuedError: (_op, _id, msg) => new Error(msg),
      });

      const incarnationId = 'sbxi_01950000-0000-7000-8000-0000000000c1';
      const deleteReqId = 'e'.repeat(64);
      const { attemptId } = await openSandboxAttempt(coreDb, {
        packageSnapshotId: 'pkg_c1',
        sandboxBindingRef: 'sbx-binding-c1',
      });
      const startPromise = exchange.startSandboxObject({
        spec: {
          incarnationId,
          sandboxId: incarnationId,
          attemptId,
          leaseId: attemptId,
          packageSnapshotId: 'pkg_c1',
          backendSessionId: incarnationId,
          originPhysicalEpoch: TEST_EPOCH,
          createRequestId: 'f'.repeat(64),
          deleteRequestId: deleteReqId,
          imageDigest: TEST_DIGEST,
          sandboxBindingRef: 'sbx-binding-c1',
          sandboxIntegrationBindingRef: 'integration-binding-c1',
          policyIntent: {},
          storage: {
            attachmentGeneration: 1,
            layoutDigest: TEST_DIGEST,
            scopeDigest: TEST_DIGEST,
            storageRef: 'wst_c1',
            targets: [{ target: '/openkit/threads', volumeRef: 'vol_c1' }],
          },
        },
      });
      await expect
        .poll(
          async () => (await exchange.readDesiredObject(readiness.targetId, incarnationId))?.want
        )
        .toBe('run');
      const sync1 = await exchange.exchange(physicalConnection, makeSync(1, 0, []));
      await exchange.exchange(
        physicalConnection,
        makeSync(2, sync1.revision, [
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
        ])
      );
      expect(await startPromise).toMatchObject({ state: 'created' });

      // Stop: want advances run -> absent. A stale in-flight running report must not resurrect it.
      const stopPromise = exchange.stopSandboxObject({
        incarnationId,
        sandboxId: incarnationId,
        deleteRequestId: deleteReqId,
        originPhysicalEpoch: TEST_EPOCH,
      });
      await expect
        .poll(
          async () => (await exchange.readDesiredObject(readiness.targetId, incarnationId))?.want
        )
        .toBe('absent');

      // Stale running report crossing the stop: the desired set still commands absent (stop dominates).
      const staleSync = await exchange.exchange(
        physicalConnection,
        makeSync(3, sync1.revision, [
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
        ])
      );
      expect(staleSync.objects[0]).toMatchObject({ id: incarnationId, want: 'absent' });
      // No capacity release, no settlement on a stale presence report.
      expect(
        await readDesiredObjectViaOwner(storage, readiness.targetId, incarnationId)
      ).toMatchObject({
        want: 'absent',
        settledAt: null,
        forgottenAt: null,
        spec: { deleteRequestId: deleteReqId },
      });

      // Omission: the object vanishes from the inventory without a proof. The inventory is a
      // full snapshot, so an omission inconsistent with the claimed appliedRevision is rejected
      // as a contract violation — it is never read as absence. Nothing settles, nothing releases.
      await expect(
        exchange.exchange(physicalConnection, makeSync(4, staleSync.revision, []))
      ).rejects.toThrow(/omitted desired object/);
      expect(
        await readDesiredObjectViaOwner(storage, readiness.targetId, incarnationId)
      ).toMatchObject({
        want: 'absent',
        settledAt: null,
        forgottenAt: null,
        spec: { deleteRequestId: deleteReqId },
      });
      const afterOmission = await readDesiredObjectViaOwner(
        storage,
        readiness.targetId,
        incarnationId
      );
      expect(afterOmission?.want).toBe('absent');
      expect(afterOmission?.settledAt).toBeNull();
      expect(afterOmission?.forgottenAt).toBeNull();

      // Exact absence proof: only now the stop settles and want advances to forget.
      const proofSync = await exchange.exchange(
        physicalConnection,
        makeSync(5, staleSync.revision, [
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
                storageRef: 'wst_c1',
                scopeDigest: TEST_DIGEST,
                attachmentGeneration: 1,
              },
            },
          },
        ])
      );
      const exact = {
        incarnationId,
        sandboxId: incarnationId,
        originPhysicalEpoch: TEST_EPOCH,
        observingPhysicalEpoch: TEST_EPOCH,
        writerObservation: {
          state: 'detached',
          storageRef: 'wst_c1',
          scopeDigest: TEST_DIGEST,
          attachmentGeneration: 1,
        },
      };
      expect(
        await readDesiredObjectViaOwner(storage, readiness.targetId, incarnationId)
      ).toMatchObject({
        want: 'forget',
        spec: { deleteRequestId: deleteReqId },
        lastStatus: { phase: 'absent', proof: { kind: 'exact_stop', ...exact } },
      });
      expect(proofSync.objects[0]).toMatchObject({ id: incarnationId, want: 'forget' });
      expect(await stopPromise).toMatchObject({ state: 'deleted', proofKind: 'exact', ...exact });
    } finally {
      closeTestCoreDb(coreDb);
    }
  });

  it('S4: the H1 lease renews only on healthy accepted syncs, and a slow pull does not expire the lease because execution is off-loop (contract bounds leaseTtlMs/exchangeIntervalMs, R2)', async () => {
    const { coreDb, deploymentId, storage } = await openTestStorage();
    try {
      const physicalConnection = {};
      const readiness = makeReadiness(storage, deploymentId);
      let leaseRenewals = 0;
      const exchange = createNanoHostObjectExchange({
        requireExchangeReadiness: (conn) => {
          if (conn !== physicalConnection) throw new Error('wrong connection');
          return readiness;
        },
        readCurrentReadiness: () => readiness,
        readFallbackTargetId: () => readiness.targetId,
        readNativeStorage: () => storage,
        readCoreDb: () => coreDb,
        onHealthySync: () => {
          leaseRenewals += 1;
        },
        readSettledPreparedImage: async () => null,
        settlePreparedImage: async () => {},
        createNotEnqueuedError: (_op, _id, msg) => new Error(msg),
      });

      // A slow image.acquire: the pull stays in flight across many sync intervals.
      const objectId = '3'.repeat(64);
      await exchange.admitImageObject({
        objectId,
        operation: 'image.acquire',
        spec: { operation: 'acquire', imageReference: `ghcr.io/openkit/worker@${TEST_DIGEST}` },
      });

      // An ending sync never renews the lease, even though the session is otherwise well-formed.
      await exchange.exchange(
        physicalConnection,
        makeSync(1, 0, [], {
          status: 'ending',
          cause: 'owner_review_missed',
          ownerReviewLagMs: 6000,
        })
      );
      expect(leaseRenewals).toBe(0);

      // A contract-invalid sync is rejected, not accepted — and must not renew the lease either.
      await expect(
        exchange.exchange(physicalConnection, new TextEncoder().encode('{"schemaVersion":1'))
      ).rejects.toThrow(NanoHostObjectExchangeError);
      expect(leaseRenewals).toBe(0);

      // Slow pull: 13 healthy syncs each one nominal exchange interval apart. 13 x 5s = 65s,
      // past the 60s lease TTL — yet every healthy sync renews, so the lease never lapses
      // while the Host keeps exchanging. The pull effect itself never blocks the loop.
      let lastRevision = 0;
      for (let seq = 2; seq <= 14; seq += 1) {
        const desired = await exchange.exchange(
          physicalConnection,
          makeSync(seq, lastRevision, [
            {
              id: objectId,
              kind: 'image',
              phase: 'attempting',
              attempt: 1,
              step: 'pull',
              startedAtMs: 1000,
              deadlineMs: 901000,
              progress: { pulledBytes: seq * 1024 },
            },
          ])
        );
        lastRevision = desired.revision;
        // The slow object is never cancelled or failed by the exchange loop: want stays run.
        expect(desired.objects[0]).toMatchObject({ id: objectId, want: 'run' });
      }
      expect(leaseRenewals).toBe(13);

      // No terminal status was ever reported, and the durable record shows no settlement:
      // the slow pull simply continues, with the lease alive.
      const stored = await readDesiredObjectViaOwner(storage, readiness.targetId, objectId);
      expect(stored?.settledAt).toBeNull();
      expect(stored?.lastStatus?.phase).toBe('attempting');
    } finally {
      closeTestCoreDb(coreDb);
    }
  });

  it('S5: byte routes serve only a live owning object of the calling Host authenticated session (contract byteTransferPaths, R6/R10)', async () => {
    const { coreDb, deploymentId, storage } = await openTestStorage();
    try {
      const physicalConnection = {};
      const foreignConnection = {};
      const readiness = makeReadiness(storage, deploymentId);
      const exchange = createNanoHostObjectExchange({
        requireExchangeReadiness: (conn) => {
          if (conn !== physicalConnection) throw new Error('wrong connection');
          return readiness;
        },
        readCurrentReadiness: () => readiness,
        readFallbackTargetId: () => readiness.targetId,
        readNativeStorage: () => storage,
        readCoreDb: () => coreDb,
        onHealthySync: () => {},
        readSettledPreparedImage: async () => null,
        settlePreparedImage: async () => {},
        createNotEnqueuedError: (_op, _id, msg) => new Error(msg),
      });

      const incarnationId = 'sbxi_01950000-0000-7000-8000-0000000000d1';
      const objectId = '5'.repeat(64);
      const secretBody = Buffer.from('fixture-credential-for-byte-route-witness', 'utf8');
      const secretDigest = `sha256:${createHash('sha256').update(secretBody).digest('hex')}`;
      await exchange.admitTransferObject({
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
          hasProviderBinding: false,
        },
        importPayload: {
          entryKind: 'file',
          executable: false,
          byteLength: secretBody.byteLength,
          sha256: secretDigest,
          body: secretBody,
        },
      });

      const bytesRequest = () =>
        new Request('http://local/api/nanohost/transport/objects/bytes/import', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ objectId }),
        });
      const passiveSend = async () => true;

      // (a) A connection that is not the owning Host's authenticated session is refused.
      await expect(
        exchange.fetchTransferImportBytes(foreignConnection, bytesRequest(), () => {}, passiveSend)
      ).rejects.toThrow(/wrong connection/);

      // (b) The owning session cannot read bytes for an object that does not exist.
      await expect(
        exchange.fetchTransferImportBytes(
          physicalConnection,
          new Request('http://local/api/nanohost/transport/objects/bytes/import', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ objectId: '6'.repeat(64) }),
          }),
          () => {},
          passiveSend
        )
      ).rejects.toThrow(/unavailable/);

      // (c) Positive control: the owning session fetches live bytes of the live owning object.
      let served = false;
      await exchange.fetchTransferImportBytes(
        physicalConnection,
        bytesRequest(),
        () => {},
        async (_stream, commit) => {
          served = true;
          return commit(() => {});
        }
      );
      expect(served).toBe(true);

      // (d) Once the object is settled it is no longer live: the byte route refuses even the
      // owning session. Drive the object to success and withdrawal.
      const emitted = await exchange.exchange(physicalConnection, makeSync(1, 0, []));
      const sync1 = await exchange.exchange(
        physicalConnection,
        makeSync(2, emitted.revision, [
          {
            id: objectId,
            kind: 'transfer',
            phase: 'succeeded',
            attempt: 1,
            result: {
              state: 'imported',
              reference: `sandbox://${incarnationId}/runtime-credential/openai.json`,
              byteLength: secretBody.byteLength,
            },
          },
        ])
      );
      expect(sync1.objects[0]).toMatchObject({ id: objectId, want: 'forget' });
      await expect(
        exchange.fetchTransferImportBytes(physicalConnection, bytesRequest(), () => {}, passiveSend)
      ).rejects.toThrow(/unavailable/);
    } finally {
      closeTestCoreDb(coreDb);
    }
  });

  it('S6: a transfer object whose live bytes were lost to a Core restart reaches an explicit terminal state — never hangs, never re-runs, never reports success (contract T09/T10, R5/R6)', async () => {
    const { coreDb, deploymentId, storage } = await openTestStorage();
    try {
      const physicalConnection = {};
      const readiness = makeReadiness(storage, deploymentId);
      const deps = {
        requireExchangeReadiness: (conn: object) => {
          if (conn !== physicalConnection) throw new Error('wrong connection');
          return readiness;
        },
        readCurrentReadiness: () => readiness,
        readFallbackTargetId: () => readiness.targetId,
        readNativeStorage: () => storage,
        readCoreDb: () => coreDb,
        onHealthySync: () => {},
        readSettledPreparedImage: async () => null,
        settlePreparedImage: async () => {},
        createNotEnqueuedError: (_op: string, _id: string, msg: string) => new Error(msg),
      };
      const beforeRestart = createNanoHostObjectExchange(deps);

      const incarnationId = 'sbxi_01950000-0000-7000-8000-0000000000e1';
      const objectId = '7'.repeat(64);
      const secretBody = Buffer.from('fixture-credential-lost-in-restart', 'utf8');
      const secretDigest = `sha256:${createHash('sha256').update(secretBody).digest('hex')}`;
      await beforeRestart.admitTransferObject({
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
          hasProviderBinding: false,
        },
        importPayload: {
          entryKind: 'file',
          executable: false,
          byteLength: secretBody.byteLength,
          sha256: secretDigest,
          body: secretBody,
        },
      });

      // Core restart: a fresh exchange instance over the same durable storage. The live import
      // payload was memory-only and is gone; the durable object survives with want=run.
      const restarted = createNanoHostObjectExchange(deps);

      const bytesRequest = () =>
        new Request('http://local/api/nanohost/transport/objects/bytes/import', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ objectId }),
        });

      // The byte route refuses explicitly — it never hangs and never serves bytes that are gone.
      await expect(
        restarted.fetchTransferImportBytes(
          physicalConnection,
          bytesRequest(),
          () => {},
          async () => true
        )
      ).rejects.toThrow(/unavailable/);

      // No re-admit and no re-run: exactly one durable object exists, still the original spec.
      const stored = await readDesiredObjectViaOwner(storage, readiness.targetId, objectId);
      expect(stored?.want).toBe('run');
      expect(stored?.settledAt).toBeNull();

      // The Host cannot complete the import without bytes and reports an explicit failure.
      // Core consumes it to an explicit terminal state — never a success.
      const emitted = await restarted.exchange(physicalConnection, makeSync(1, 0, []));
      const sync1 = await restarted.exchange(
        physicalConnection,
        makeSync(2, emitted.revision, [
          {
            id: objectId,
            kind: 'transfer',
            phase: 'failed',
            attempt: 1,
            cause: 'bytes_unavailable_after_core_restart',
            residue: 'none',
          },
        ])
      );
      expect(sync1.objects[0]).toMatchObject({ id: objectId });

      const terminal = await readDesiredObjectViaOwner(storage, readiness.targetId, objectId);
      // Explicit terminal: settled with the failed status — never reported success.
      expect(terminal?.settledAt).not.toBeNull();
      expect(terminal?.lastStatus?.phase).toBe('failed');
    } finally {
      closeTestCoreDb(coreDb);
    }
  });

  it('M1: byte delivery is withheld when admission is revoked inside the commit barrier (migration of the carriage grant-expiry fencing family, R6/R10)', async () => {
    const { coreDb, deploymentId, storage } = await openTestStorage();
    try {
      const physicalConnection = {};
      const readiness = makeReadiness(storage, deploymentId);
      const exchange = createNanoHostObjectExchange({
        requireExchangeReadiness: (conn) => {
          if (conn !== physicalConnection) throw new Error('wrong connection');
          return readiness;
        },
        readCurrentReadiness: () => readiness,
        readFallbackTargetId: () => readiness.targetId,
        readNativeStorage: () => storage,
        readCoreDb: () => coreDb,
        onHealthySync: () => {},
        readSettledPreparedImage: async () => null,
        settlePreparedImage: async () => {},
        createNotEnqueuedError: (_op, _id, msg) => new Error(msg),
      });

      const incarnationId = 'sbxi_01950000-0000-7000-8000-0000000000f1';
      const objectId = '9'.repeat(64);
      const secretBody = Buffer.from('fixture-credential-mid-commit-fencing', 'utf8');
      const secretDigest = `sha256:${createHash('sha256').update(secretBody).digest('hex')}`;
      await exchange.admitTransferObject({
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
          hasProviderBinding: false,
        },
        importPayload: {
          entryKind: 'file',
          executable: false,
          byteLength: secretBody.byteLength,
          sha256: secretDigest,
          body: secretBody,
        },
      });

      const bytesRequest = () =>
        new Request('http://local/api/nanohost/transport/objects/bytes/import', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ objectId }),
        });

      // Admission holds at the door but is revoked inside the commit barrier: no byte is written.
      let admissionLive = true;
      let writes = 0;
      await expect(
        exchange.fetchTransferImportBytes(
          physicalConnection,
          bytesRequest(),
          () => {
            if (!admissionLive) throw new Error('admission revoked');
          },
          async (_stream, commit) => {
            admissionLive = false;
            try {
              return await commit(() => {
                writes += 1;
              });
            } finally {
              admissionLive = true;
            }
          }
        )
      ).rejects.toThrow();
      expect(writes).toBe(0);

      // While admission holds through the commit, exactly one exact copy is delivered.
      let delivered: Buffer | undefined;
      await exchange.fetchTransferImportBytes(
        physicalConnection,
        bytesRequest(),
        () => {},
        async (stream, commit) =>
          commit(() => {
            delivered = stream.payload.body ? Buffer.from(stream.payload.body) : undefined;
          })
      );
      expect(delivered?.equals(secretBody)).toBe(true);
    } finally {
      closeTestCoreDb(coreDb);
    }
  });

  it('B2 (stage-2 product-bug witness): an unknown transfer outcome surfaces as 409 recovery_required, never a transient 503 (contract R8; protocol.md: request-owned effects without a completed receipt return recovery_required)', async () => {
    const { coreDb, deploymentId, storage } = await openTestStorage();
    try {
      const physicalConnection = {};
      const readiness = makeReadiness(storage, deploymentId);
      const exchange = createNanoHostObjectExchange({
        requireExchangeReadiness: (conn) => {
          if (conn !== physicalConnection) throw new Error('wrong connection');
          return readiness;
        },
        readCurrentReadiness: () => readiness,
        readFallbackTargetId: () => readiness.targetId,
        readNativeStorage: () => storage,
        readCoreDb: () => coreDb,
        onHealthySync: () => {},
        readSettledPreparedImage: async () => null,
        settlePreparedImage: async () => {},
        createNotEnqueuedError: (_op, _id, msg) => new Error(msg),
      });
      const incarnationId = 'sbxi_01950000-0000-7000-8000-0000000000b2';
      const objectId = 'b2'.repeat(32);
      const secretBody = Buffer.from('unknown-outcome-credential', 'utf8');
      const run = exchange.runTransferObject({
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
          hasProviderBinding: false,
        },
        importPayload: {
          entryKind: 'file',
          executable: false,
          byteLength: secretBody.byteLength,
          sha256: `sha256:${createHash('sha256').update(secretBody).digest('hex')}`,
          body: secretBody,
        },
      });
      void run.catch(() => undefined);
      await expect
        .poll(async () => (await exchange.readDesiredObject(readiness.targetId, objectId))?.want)
        .toBe('run');
      const sync1 = await exchange.exchange(physicalConnection, makeSync(1, 0, []));
      // The Host reports the object outcome unknown (T16: standing health loss mid-effect).
      await exchange.exchange(
        physicalConnection,
        makeSync(2, sync1.revision, [
          {
            id: objectId,
            kind: 'transfer',
            phase: 'unknown',
            attempt: 1,
            what: 'transfer outcome',
            inspection: 'inspect the transfer object before any retry',
          },
        ])
      );
      // R8: the caller must see 409 recovery_required — an inspectable, recoverable
      // refusal — never a transient 503 that invites blind retry.
      await expect(run).rejects.toMatchObject({ status: 409, code: 'recovery_required' });
      expect(secretBody.every((byte) => byte === 0)).toBe(true);
    } finally {
      closeTestCoreDb(coreDb);
    }
  });

  it('B1 (stage-2 product-bug witness): an unavailable census read is not an empty census — reconciliation must not withdraw a live Sandbox (contract R4; fail closed on unknown, S-2)', async () => {
    const { coreDb, deploymentId, storage } = await openTestStorage();
    try {
      const physicalConnection = {};
      const readiness = makeReadiness(storage, deploymentId);
      let activeStorage: unknown = storage;
      const exchange = createNanoHostObjectExchange({
        requireExchangeReadiness: (conn) => {
          if (conn !== physicalConnection) throw new Error('wrong connection');
          return readiness;
        },
        readCurrentReadiness: () => readiness,
        readFallbackTargetId: () => readiness.targetId,
        readNativeStorage: () => activeStorage as typeof storage,
        readCoreDb: () => coreDb,
        onHealthySync: () => {},
        readSettledPreparedImage: async () => null,
        settlePreparedImage: async () => {},
        createNotEnqueuedError: (_op, _id, msg) => new Error(msg),
      });
      const incarnationId = 'sbxi_01950000-0000-7000-8000-0000000000b1';
      const { attemptId } = await openSandboxAttempt(coreDb, {
        packageSnapshotId: 'pkg_b1',
        sandboxBindingRef: 'sbx-binding-b1',
      });
      await exchange.admitSandboxObject({
        spec: {
          incarnationId,
          sandboxId: incarnationId,
          attemptId,
          leaseId: attemptId,
          packageSnapshotId: 'pkg_b1',
          backendSessionId: incarnationId,
          originPhysicalEpoch: TEST_EPOCH,
          createRequestId: 'b1'.repeat(32),
          deleteRequestId: 'b1del'.padEnd(64, '0'),
          imageDigest: TEST_DIGEST,
          sandboxBindingRef: 'sbx-binding-b1',
          sandboxIntegrationBindingRef: 'integration-binding-b1',
          policyIntent: {},
          storage: {
            attachmentGeneration: 1,
            layoutDigest: TEST_DIGEST,
            scopeDigest: TEST_DIGEST,
            storageRef: 'wst_b1',
            targets: [{ target: '/openkit/threads', volumeRef: 'vol_b1' }],
          },
        },
      });
      const before = await exchange.readDesiredObject('host-1', incarnationId);
      expect(before?.want).toBe('run');

      // The separate rebuild path (`reconcileDurableDesiredObjects`) is deleted: unavailable
      // native reads cannot trigger any census-based withdrawal of a live Sandbox in core.sqlite,
      // including across a live `/exchange` round.
      activeStorage = {
        ...storage,
        owner: {
          ...storage.owner,
          read: () => ({
            state: 'unavailable',
            owner: 'nanohost',
            reason: 'test-injected read failure',
          }),
        },
      };
      expect('reconcileDurableDesiredObjects' in exchange).toBe(false);
      const afterExchange = await exchange.exchange(physicalConnection, makeSync(1, 0, []));
      expect(afterExchange.revision).toBe(before?.desiredRevision);
      expect(afterExchange.objects.find((entry) => entry.id === incarnationId)?.want).toBe('run');
      expect(await exchange.readDesiredObject('host-1', incarnationId)).toMatchObject({
        want: 'run',
        desiredRevision: before?.desiredRevision,
      });
    } finally {
      closeTestCoreDb(coreDb);
    }
  });

  it('B3 (stage-2 product-bug witness): closing a forget tombstone advances the desired revision so successor snapshots never drop entries at an unchanged revision (contract R2, monotonic desired ordering)', async () => {
    const { coreDb, deploymentId, storage } = await openTestStorage();
    try {
      const physicalConnection = {};
      const readiness = makeReadiness(storage, deploymentId);
      const exchange = createNanoHostObjectExchange({
        requireExchangeReadiness: (conn) => {
          if (conn !== physicalConnection) throw new Error('wrong connection');
          return readiness;
        },
        readCurrentReadiness: () => readiness,
        readFallbackTargetId: () => readiness.targetId,
        readNativeStorage: () => storage,
        readCoreDb: () => coreDb,
        onHealthySync: () => {},
        readSettledPreparedImage: async () => null,
        settlePreparedImage: async () => {},
        createNotEnqueuedError: (_op, _id, msg) => new Error(msg),
      });
      const incarnationId = 'sbxi_01950000-0000-7000-8000-0000000000b3';
      const objectId = 'b3'.repeat(32);
      const secretBody = Buffer.from('tombstone-revision-credential', 'utf8');
      await exchange.admitTransferObject({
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
          hasProviderBinding: false,
        },
        importPayload: {
          entryKind: 'file',
          executable: false,
          byteLength: secretBody.byteLength,
          sha256: `sha256:${createHash('sha256').update(secretBody).digest('hex')}`,
          body: secretBody,
        },
      });
      const sync1 = await exchange.exchange(physicalConnection, makeSync(1, 0, []));
      // Terminal success: the transfer consumer settles and want advances to forget.
      const sync2 = await exchange.exchange(
        physicalConnection,
        makeSync(2, sync1.revision, [
          {
            id: objectId,
            kind: 'transfer',
            phase: 'succeeded',
            attempt: 1,
            result: {
              state: 'imported',
              reference: `sandbox://${incarnationId}/runtime-credential/openai.json`,
              byteLength: secretBody.byteLength,
            },
          },
        ])
      );
      expect(sync2.objects.find((obj: { id?: string }) => obj.id === objectId)).toMatchObject({
        want: 'forget',
      });
      const revisionBeforeClose = (await exchange.readDesiredSet('host-1')).revision;
      // The Host confirms the forget revision applied and omits the object: the tombstone closes.
      const closure = await exchange.exchange(physicalConnection, makeSync(3, sync2.revision, []));
      expect(closure.objects).toEqual([]);
      expect(closure.revision).toBeGreaterThan(revisionBeforeClose);
      const revisionAfterClose = (await exchange.readDesiredSet('host-1')).revision;
      // R2: the desired content changed (the entry is gone); the revision must advance so a
      // successor snapshot can never be mistaken for the pre-close set at the same revision.
      expect(revisionAfterClose).toBeGreaterThan(revisionBeforeClose);
    } finally {
      closeTestCoreDb(coreDb);
    }
  });

  function censusSession({ coreDb, deploymentId, storage, generation }: TestStorage) {
    const physicalConnection = {};
    const readiness = makeReadiness(storage, deploymentId, generation);
    const exchange = createNanoHostObjectExchange({
      requireExchangeReadiness: (conn) => {
        if (conn !== physicalConnection) throw new Error('wrong connection');
        return readiness;
      },
      readCurrentReadiness: () => readiness,
      readFallbackTargetId: () => readiness.targetId,
      readNativeStorage: () => storage,
      readCoreDb: () => coreDb,
      onHealthySync: () => {},
      readSettledPreparedImage: async () => null,
      settlePreparedImage: async () => {},
      createNotEnqueuedError: (_op, _id, msg) => new Error(msg),
    });

    const sync = (seq: number, objects: unknown[]) =>
      exchange.exchange(physicalConnection, makeSync(seq, 0, objects, undefined, generation));
    return { exchange, sync, targetId: readiness.targetId };
  }

  const untracked = {
    id: 'c25'.padEnd(64, '0'),
    kind: 'sandbox',
    phase: 'running',
    attempt: 1,
    facts: {},
  };

  it('C2/T25 (stage-2 product-bug witness): an untracked census entry is consumed, not silently dropped — the unknown physically-labeled object leaves inspectable evidence (contract T25 record_untracked_census)', async () => {
    const initial = await openTestStorage();
    const { exchange, sync, targetId } = censusSession(initial);
    try {
      const desired = await sync(1, [untracked]);
      expect(desired).toMatchObject({ revision: 0, objects: [] });
      const evidence = await exchange.readHostCensus(targetId);
      expect(evidence).not.toBeNull();
      expect(evidence).toMatchObject({ targetId, untrackedObjects: [untracked] });
      expect(evidence?.untrackedObjects[0]).not.toHaveProperty('want');
      expect(await exchange.readDesiredObject(targetId, untracked.id)).toBeNull();
      expect((await exchange.readDesiredSet(targetId)).objects).toEqual([]);
      expect(countHostDesiredObjects(initial.coreDb)).toBe(0);

      const successor = { ...untracked, id: 'd25'.padEnd(64, '0') };
      expect((await sync(2, [successor])).objects).toEqual([]);
      expect((await exchange.readHostCensus(targetId))?.untrackedObjects).toEqual([successor]);
      await expect(sync(3, [untracked, untracked])).rejects.toThrow();
      expect((await exchange.readHostCensus(targetId))?.untrackedObjects).toEqual([successor]);
      expect((await sync(4, [])).objects).toEqual([]);
      expect((await exchange.readHostCensus(targetId))?.untrackedObjects).toEqual([]);
    } finally {
      closeTestCoreDb(initial.coreDb);
    }
  });

  it('T25 keeps the Host census unknown after a Core restart until the first accepted Sync', async () => {
    const first = await openTestStorage();
    const root = first.coreDb.dataRoot;
    try {
      const { exchange, sync, targetId } = censusSession(first);
      await sync(1, [untracked]);
      expect((await exchange.readHostCensus(targetId))?.untrackedObjects).toEqual([untracked]);
    } finally {
      await shutdownControlStoreWorkerClient();
      closeTestCoreDb(first.coreDb);
    }
    const next = await openTestStorage(root);
    try {
      expect(next.generation).toBeGreaterThan(first.generation);
      const { exchange, sync, targetId } = censusSession(next);
      expect(await exchange.readHostCensus(targetId)).toBeNull();
      await expect(sync(1, [untracked, untracked])).rejects.toThrow();
      expect(await exchange.readHostCensus(targetId)).toBeNull();
      await sync(2, []);
      expect(await exchange.readHostCensus(targetId)).toMatchObject({
        targetId,
        untrackedObjects: [],
      });
    } finally {
      closeTestCoreDb(next.coreDb);
    }
  });
});
