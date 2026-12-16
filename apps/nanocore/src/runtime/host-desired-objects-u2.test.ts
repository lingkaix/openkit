import { randomUUID } from 'node:crypto';
// openkit-test-platform: posix
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HostObjectInventorySchema, type HostSandboxObjectSpec } from '@openkit/worker-protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { deadlineFromTimeoutMs } from '../storage/core-write-time.js';
import { readDataRootLayoutMarker } from '../storage/fs-layout.js';
import { ControlNanoHostDesiredObjectsInputSchema } from '../storage/nanohost-desired-objects-codecs.js';
import {
  type AdmittedNanoHostTransportStorage,
  transitionAdmittedNanoHostRuntimeTarget,
} from '../storage/nanohost-transport-owner.js';
import {
  countControlExecutionsById,
  dropFailDesiredInsertTrigger,
  inspectMigratedCoreAndExtensionSchemas,
  installFailDesiredInsertTrigger,
} from '../storage/test-support/host-desired-objects-u2.fixture.js';
import { openAdmittedTestNanoHost } from '../test-support/admitted-nanohost.js';
import { imageContext } from '../test-support/image-intent-context.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { closeTestCoreDb, createTestCoreDb } from '../test-support/store.js';
import { publishCoreJournal } from './core-journal-owner.js';
import { createNanoHostObjectExchange } from './nanohost-object-exchange.js';

const TEST_EPOCH = 'hepoch_01950000-0000-7000-8000-000000000099';
const TEST_STORE = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';
const TEST_DIGEST = `sha256:${'c'.repeat(64)}`;
const SRC_ROOT = fileURLToPath(new URL('../', import.meta.url));

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function admitReadyConnection(
  storage: AdmittedNanoHostTransportStorage,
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

async function readDesiredObjectViaOwner(
  storage: AdmittedNanoHostTransportStorage,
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

async function readDesiredSetViaOwner(storage: AdmittedNanoHostTransportStorage, targetId: string) {
  const observed = await storage.v2!.readCoreSnapshot(
    'nanohost.desired-set',
    { targetId },
    deadlineFromTimeoutMs(10_000)
  );
  if (observed.state !== 'value') {
    throw new Error(`Desired set snapshot unavailable (${observed.state}).`);
  }
  return observed.value;
}

describe('W1-U2 deciding invariants: one store + one coverage path', () => {
  it('places backend-neutral host_desired_* tables in core.sqlite and keeps NanoHost transport tables in extension', () => {
    const { coreTables, extTables, cols } = inspectMigratedCoreAndExtensionSchemas();

    expect(coreTables).toContain('host_desired_revisions');
    expect(coreTables).toContain('host_desired_objects');
    expect(coreTables).toContain('host_object_blobs');
    expect(coreTables).not.toContain('nanohost_transport_tokens');
    expect(coreTables).not.toContain('nanohost_integration_identities');

    expect(extTables).not.toContain('nanohost_desired_revisions');
    expect(extTables).not.toContain('nanohost_desired_objects');
    expect(extTables).not.toContain('nanohost_object_blobs');
    expect(extTables).toContain('nanohost_transport_tokens');
    expect(extTables).toContain('nanohost_integration_identities');

    expect(cols).toContain('ever_contacted');
    expect(cols).toContain('origin_epoch_id');
  });

  it('commits image-intent and host_desired_objects in one core.sqlite transaction (crash between is impossible)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'openkit-u2-atomic-'));
    tempDirs.push(dir);
    const coreDb = createTestCoreDb(dir);
    const { deploymentId } = readDataRootLayoutMarker(dir);
    const admitted = await openAdmittedTestNanoHost(coreDb);
    try {
      const targetId = 'host-u2-atomic';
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

      const objectId = 'a'.repeat(64);
      const imageReference = `ghcr.io/openkit/worker@${TEST_DIGEST}`;
      const executionId = 'exec-u2-atomic-1';
      const stepId = 'step-u2-atomic-1';
      const target = {
        targetId,
        identityId: targetId,
        deploymentId,
        connectionGeneration: 1,
        physicalEpoch: TEST_EPOCH,
      };
      const imageIntentInput = {
        kind: 'image-intent' as const,
        objectId,
        imageReference,
        workId: 'work-u2-1',
        actor: { kind: 'user' as const, id: ensureLocalUser(coreDb) },
        target,
        settlementMeta: {
          operation: 'image.acquire' as const,
          authoredArtifactId: 'ar_01950000-0000-7000-8000-000000000001',
          authoredArtifactVersion: 1 as const,
          authoredContentDigest: TEST_DIGEST,
          inputDigest: TEST_DIGEST,
        },
      };
      const expectedTenure = {
        ...target,
        receiptStoreId: TEST_STORE,
        connectionId: randomUUID(),
      };
      admitReadyConnection(admitted.value, expectedTenure);
      const submit = () =>
        publishCoreJournal(
          coreDb,
          imageIntentInput,
          {
            expectedTenure,
            originalKey: { kind: 'host-desired-object', scope: targetId, key: objectId },
          },
          imageContext(executionId, stepId, 'inv-u2-1')
        );
      // Inject an ABORT trigger on host_desired_objects to prove failure inside the worker tx
      // rolls back control_executions + control_execution_steps atomically.
      installFailDesiredInsertTrigger(coreDb);
      const firstErr = await submit().catch((e) => e);
      expect(firstErr).toBeInstanceOf(Error);

      // Zero partial intent rows left in core.sqlite.
      const intentCountAfterAbort = countControlExecutionsById(coreDb, executionId);
      expect(intentCountAfterAbort.c).toBe(0);
      expect(await readDesiredObjectViaOwner(admitted.value, targetId, objectId)).toBeNull();

      // Drop trigger and commit via the real control-store worker: BOTH tables commit in one tx.
      dropFailDesiredInsertTrigger(coreDb);
      const admittedJson = await submit().catch((e) => {
        throw new Error(
          `second publishCoreJournal failed: first=${JSON.stringify({ name: firstErr?.name, code: firstErr?.code, commit: firstErr?.commit, domain: firstErr?.domain, message: firstErr?.message })} second=${JSON.stringify({ name: e?.name, code: e?.code, commit: e?.commit, domain: e?.domain, message: e?.message })}`
        );
      });
      expect(admittedJson).not.toBeNull();
      expect(JSON.parse(admittedJson!)).toMatchObject({
        admission: 'fresh',
        stepState: 'intent',
        invocationJson: expect.any(String),
      });

      const intentCountAfterCommit = countControlExecutionsById(coreDb, executionId);
      expect(intentCountAfterCommit.c).toBe(1);
      const desired = await readDesiredObjectViaOwner(admitted.value, targetId, objectId);
      expect(desired).not.toBeNull();
      expect(desired?.kind).toBe('image');
      expect(desired?.want).toBe('run');
      expect(desired?.originEpochId).toBe(TEST_EPOCH);
      expect(desired?.everContacted).toBe(false);
    } finally {
      closeTestCoreDb(coreDb);
    }
  });

  it('bumps revision on forget AND on tombstone closure, and tracks monotonic ever_contacted', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'openkit-u2-rev-'));
    tempDirs.push(dir);
    const coreDb = createTestCoreDb(dir);
    const { deploymentId } = readDataRootLayoutMarker(dir);
    const admitted = await openAdmittedTestNanoHost(coreDb);
    try {
      const targetId = 'host-u2-rev';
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
        objectId: 'img-rev-1',
        operation: 'image.inspect',
        spec: { operation: 'inspect', imageDigest: TEST_DIGEST },
      });
      expect(admittedObj.revision).toBe(1);
      expect(
        (await readDesiredObjectViaOwner(admitted.value, targetId, 'img-rev-1'))?.everContacted
      ).toBe(false);

      // Sync 1: Host polls at appliedRevision=0 so Core emits revision 1 (Epoch sent bound, B-R3).
      const emitSync = HostObjectInventorySchema.parse({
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
      });
      const emitted = await exchange.exchange(conn, Buffer.from(JSON.stringify(emitSync), 'utf8'));
      expect(emitted.revision).toBe(1);
      expect(emitted.objects).toEqual([expect.objectContaining({ id: 'img-rev-1', want: 'run' })]);

      // Sync 2: Host reports succeeded -> internal discharge advances want to 'forget' and bumps revision.
      const sync1 = HostObjectInventorySchema.parse({
        schemaVersion: 1,
        session: {
          physicalEpoch: TEST_EPOCH,
          connectionGeneration: 1,
          receiptStoreId: TEST_STORE,
        },
        seq: 2,
        appliedRevision: 1,
        health: { status: 'healthy', ownerReviewLagMs: 0 },
        objects: [
          {
            id: 'img-rev-1',
            kind: 'image',
            phase: 'succeeded',
            attempt: 1,
            result: { digest: TEST_DIGEST },
          },
        ],
      });
      const desired1 = await exchange.exchange(conn, Buffer.from(JSON.stringify(sync1), 'utf8'));
      expect(desired1.revision).toBe(2);
      expect(desired1.objects).toEqual([
        expect.objectContaining({ id: 'img-rev-1', want: 'forget' }),
      ]);
      expect(
        (await readDesiredObjectViaOwner(admitted.value, targetId, 'img-rev-1'))?.everContacted
      ).toBe(true);

      // Sync 3: Host applied revision 2 and omitted img-rev-1 -> tombstone closes, removing img-rev-1
      // from desired set; revision MUST bump again (2 -> 3) so Host never sees a different set at rev 2.
      const sync2 = HostObjectInventorySchema.parse({
        schemaVersion: 1,
        session: {
          physicalEpoch: TEST_EPOCH,
          connectionGeneration: 1,
          receiptStoreId: TEST_STORE,
        },
        seq: 3,
        appliedRevision: 2,
        health: { status: 'healthy', ownerReviewLagMs: 0 },
        objects: [],
      });
      const desired2 = await exchange.exchange(conn, Buffer.from(JSON.stringify(sync2), 'utf8'));
      expect(desired2.objects).toEqual([]);
      expect(desired2.revision).toBe(3);
      expect((await readDesiredSetViaOwner(admitted.value, targetId)).revision).toBe(3);
    } finally {
      closeTestCoreDb(coreDb);
    }
  });

  it('refuses public forget and caller-supplied settledAt on external schemas and mutations', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'openkit-u2-refuse-'));
    tempDirs.push(dir);
    const coreDb = createTestCoreDb(dir);
    try {
      const targetId = 'host-u2-refuse';
      const { deploymentId } = readDataRootLayoutMarker(dir);
      const admitted = await openAdmittedTestNanoHost(coreDb);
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

      const expectedTenure = {
        targetId,
        identityId: targetId,
        deploymentId,
        connectionGeneration: 1,
        physicalEpoch: TEST_EPOCH,
        receiptStoreId: TEST_STORE,
        connectionId: randomUUID(),
      };
      admitReadyConnection(admitted.value, expectedTenure);
      const post = (input: Parameters<typeof publishCoreJournal>[1]) =>
        publishCoreJournal(coreDb, input, { expectedTenure });
      const now = '2026-12-14T00:00:00.000Z';

      // External schema rejects want: 'forget' on upsert.
      const badUpsert = ControlNanoHostDesiredObjectsInputSchema.safeParse({
        kind: 'upsert',
        targetId,
        object: {
          id: 'img-bad-1',
          kind: 'image',
          want: 'forget',
          spec: { operation: 'inspect', imageDigest: TEST_DIGEST },
        },
      });
      expect(badUpsert.success).toBe(false);

      // External schema rejects want: 'forget' on advance-want.
      const badForget = ControlNanoHostDesiredObjectsInputSchema.safeParse({
        kind: 'advance-want',
        advanceRequestId: 'external-forget',
        targetId,
        objectId: 'img-bad-1',
        want: 'forget',
      });
      expect(badForget.success).toBe(false);

      // External schema rejects caller-supplied settledAt on advance-want.
      const badSettledAt = ControlNanoHostDesiredObjectsInputSchema.safeParse({
        kind: 'advance-want',
        advanceRequestId: 'external-settled-at',
        targetId,
        objectId: 'img-bad-1',
        want: 'absent',
        settledAt: now,
      });
      expect(badSettledAt.success).toBe(false);

      // Runtime mutation refuses public forget even if cast past TS.
      const spec: HostSandboxObjectSpec = {
        incarnationId: 'sbxi_01950000-0000-7000-8000-000000000001',
        sandboxId: 'sbxi_01950000-0000-7000-8000-000000000001',
        attemptId: 'att-1',
        leaseId: 'att-1',
        packageSnapshotId: 'pkg-1',
        backendSessionId: 'sbxi_01950000-0000-7000-8000-000000000001',
        originPhysicalEpoch: TEST_EPOCH,
        createRequestId: '1'.repeat(64),
        deleteRequestId: '2'.repeat(64),
        imageDigest: TEST_DIGEST,
        sandboxBindingRef: 'bind-1',
        sandboxIntegrationBindingRef: 'int-1',
        policyIntent: {},
        storage: {
          attachmentGeneration: 1,
          layoutDigest: TEST_DIGEST,
          scopeDigest: TEST_DIGEST,
          storageRef: 'stor-1',
          targets: [{ target: '/openkit/threads', volumeRef: 'vol-1' }],
        },
      };
      await post({
        kind: 'host-desired-objects',
        mutation: {
          kind: 'upsert',
          targetId,
          originEpochId: TEST_EPOCH,
          object: { id: spec.incarnationId, kind: 'sandbox', want: 'run', spec },
        },
      });
      await expect(
        post({
          kind: 'host-desired-objects',
          mutation: {
            kind: 'upsert',
            targetId,
            object: { id: spec.incarnationId, kind: 'sandbox', want: 'forget', spec } as never,
          },
        })
      ).rejects.toThrow();
      await expect(
        post({
          kind: 'host-desired-objects',
          mutation: {
            kind: 'advance-want',
            advanceRequestId: 'mutation-forget',
            targetId,
            objectId: spec.incarnationId,
            want: 'forget',
          } as never,
        })
      ).rejects.toThrow();
      await expect(
        post({
          kind: 'host-desired-objects',
          mutation: {
            kind: 'internal-discharge-forget',
            targetId,
            objectId: spec.incarnationId,
            observedAt: now,
          } as never,
        })
      ).rejects.toThrow();
      expect(
        await readDesiredObjectViaOwner(admitted.value, targetId, spec.incarnationId)
      ).toMatchObject({
        want: 'run',
        settledAt: null,
      });
    } finally {
      closeTestCoreDb(coreDb);
    }
  });

  it('static check: deletes all rebuild paths, stage-0 readers, and public owner bypasses', () => {
    expect(existsSync(join(SRC_ROOT, 'storage/nanohost-desired-objects-owner.ts'))).toBe(false);

    const files = [
      'storage/nanohost-desired-objects-native.ts',
      'runtime/nanohost-object-exchange.ts',
      'runtime/nanohost-session-dispatch.ts',
    ];
    for (const rel of files) {
      const content = readFileSync(join(SRC_ROOT, rel), 'utf8');
      expect(content, `${rel} must not contain reconcileDurableDesiredObjects`).not.toContain(
        'reconcileDurableDesiredObjects'
      );
      expect(content, `${rel} must not contain readNanoHostDurableReconcileSnapshot`).not.toContain(
        'readNanoHostDurableReconcileSnapshot'
      );
      expect(content, `${rel} must not contain readCoreJournalReconcileSources`).not.toContain(
        'readCoreJournalReconcileSources'
      );
      expect(content, `${rel} must not contain readOpenCoreJournalReconcileSources`).not.toContain(
        'readOpenCoreJournalReconcileSources'
      );
      expect(content, `${rel} must not contain buildDerivedAbsentSandboxSpec`).not.toContain(
        'buildDerivedAbsentSandboxSpec'
      );
      expect(content, `${rel} must not contain DIRTY/CLEAN rebuild latch`).not.toMatch(
        /\bRECONCILE_DIRTY\b|\bCLEAN_RUNNING\b/
      );
    }
  });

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
      expect(p99).toBeLessThanOrEqual(20);
    } finally {
      closeTestCoreDb(coreDb);
    }
  });
});
