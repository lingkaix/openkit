// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { settlePreparedNanoHostImage } from '../app.js';
import { controlStoreFor } from './control-store.js';
import { getControlStoreWorkerClient } from './control-store-worker-client.js';
import {
  CONTROL_WORKER_VERSION,
  type CoreWriteWireBarrierMessage,
  type CoreWriteWireBarrierReplyMessage,
} from './control-store-worker-protocol.js';
import { createCommandDecisionCell, readDecisionWord } from './core-write-decision-word.js';
import type { OpeningGeneration } from './core-write-lifecycle.js';
import type { CoreWriteOriginalKey } from './core-write-original-key.js';
import type {
  CoreWriteWireCommandEnvelope,
  CoreWriteWireReplyEnvelope,
} from './core-write-ports.js';
import {
  type CurrentHostReadyFacts,
  HOST_AUTHORITY_OPERATION_DISCIPLINE,
  HOST_AUTHORITY_WRITE_FAMILIES,
  type HostTenureBinding,
} from './core-write-tenure.js';
import { deadlineFromTimeoutMs } from './core-write-time.js';
import { host, inventory, physicalEpoch, targetId } from './core-write-witness-host.fixture.js';
import {
  acquire,
  imageDigest,
  objectId,
  openImageSession,
  success,
} from './core-write-witness-image.fixture.js';
import {
  arm,
  journal,
  observe,
  watchDecision,
  within,
} from './core-write-witness-journal.fixture.js';
import { openCoreDb, serverStoragePath } from './db.js';
import { ensureLayout } from './fs-layout.js';
import { evaluateRetainedExactStopForIdleDelete } from './host-desired-obligations.js';
import { applyMigrations, applyServerOwnerJournal } from './migrate.js';
import {
  NanoHostDesiredObjectsRefusal,
  readNanoHostDesiredObject,
  validateHostDesiredObjectAdmission,
  validateHostObjectStatusForObject,
} from './nanohost-desired-objects-native.js';
import { HOST_TENURE_PREDICATE_REGISTRY } from './nanohost-epoch-invalidation-native.js';
import {
  readbackNativeSandboxAllocationByCreateKey,
  resumeNativeSandboxAllocationFromCoreDecisionInTransaction,
} from './sandbox-allocation-native.js';
import { nativeProductScope } from './workspace-file-records.js';

const tempDirs: string[] = [];
const activeWorkers: Worker[] = [];

afterEach(async () => {
  while (activeWorkers.length > 0) {
    const worker = activeWorkers.pop()!;
    await worker.terminate().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function compiledWorkerUrl(): URL {
  return pathToFileURL(
    join(tmpdir(), 'nanocore-worker', 'dist', 'storage', 'control-store-worker.mjs')
  );
}

function spawnWriterWorker() {
  const hostIncarnation = `c2b-inc-${randomUUID()}`;
  const worker = new Worker(compiledWorkerUrl(), {
    workerData: {
      hostIndex: 0,
      hostIncarnation,
    },
  });
  activeWorkers.push(worker);
  const queue: unknown[] = [];
  const waiters: Array<{
    readonly predicate: (msg: unknown) => boolean;
    readonly resolve: (msg: unknown) => void;
  }> = [];
  worker.on('message', (msg: unknown) => {
    const idx = waiters.findIndex((w) => w.predicate(msg));
    if (idx >= 0) {
      const [waiter] = waiters.splice(idx, 1);
      waiter!.resolve(msg);
    } else {
      queue.push(msg);
    }
  });
  function nextMessage<T>(predicate: (msg: unknown) => boolean, timeoutMs = 5_000): Promise<T> {
    const idx = queue.findIndex(predicate);
    if (idx >= 0) {
      const [found] = queue.splice(idx, 1);
      return Promise.resolve(found as T);
    }
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        const wIdx = waiters.findIndex((w) => w.resolve === wrappedResolve);
        if (wIdx >= 0) waiters.splice(wIdx, 1);
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for worker message.`));
      }, timeoutMs);
      const wrappedResolve = (msg: unknown) => {
        clearTimeout(timer);
        resolve(msg as T);
      };
      waiters.push({ predicate, resolve: wrappedResolve });
    });
  }
  return { worker, hostIncarnation, nextMessage };
}

const TEST_EPOCH = 'hepoch_01950000-0000-7000-8000-000000000099';
const OTHER_EPOCH = 'hepoch_01950000-0000-7000-8000-000000000088';
const TEST_STORE = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';
const TEST_DIGEST = `sha256:${'a'.repeat(64)}`;

describe('Lane C2b — W5 / A11 / D1-W11-5 exhaustive 44-op HOST_TENURE_PREDICATE_REGISTRY', () => {
  it('registers every HostAuthorityWriteFamily explicitly and enforces current-ready vs original-record disciplines', () => {
    // SUP-W1-FAMILIES-1214: 39 families at a6bb5c530 plus the five approved write paths.
    const approved = [
      'core-journal.containment-intent',
      'core-journal.containment-stop-outcome',
      'core-journal.host-desired-objects.admit-sandbox-allocation',
      'core-journal.host-desired-objects.advance-want',
      'core-journal.host-desired-objects.apply-sync',
      'core-journal.host-desired-objects.upsert',
      'core-journal.host-desired-objects.withdraw-core-sandbox-allocation',
      'core-journal.idle-delete-result',
      'core-journal.idle-delete-scope',
      'core-journal.idle-intent',
      'core-journal.idle-settle',
      'core-journal.image-abandon',
      'core-journal.image-intent',
      'core-journal.image-result',
      'core-journal.retirement-inspection-intent',
      'core-journal.retirement-inspection-result',
      'core-journal.retirement-inspection-scope',
      'core-journal.sandbox-release-refusal',
      'core-journal.sandbox-release-refusal-handoff',
      'nanohost-epoch-kernel.transition',
      'nanohost-owner.backend-session',
      'nanohost-owner.backend-session-materialize',
      'nanohost-owner.begin-retirement',
      'nanohost-owner.cleanup-only-classification',
      'nanohost-owner.harness-idle-sandbox',
      'nanohost-owner.harness-lifecycle',
      'nanohost-owner.harness-turn-lifecycle',
      'nanohost-owner.prepared-image-result',
      'nanohost-owner.recovery-classification',
      'nanohost-owner.runtime-target',
      'nanohost-owner.runtime-target.close',
      'nanohost-owner.sandbox-release-refusal-detach',
      'nanohost-owner.sandbox-release-refusal-drain',
      'nanohost-owner.settle-invalidation',
      'nanohost-owner.stage-invalidation',
      'nanohost-owner.task-ingress-close',
      'nanohost-owner.transport',
      'nanohost-owner.undelivered-refusal-successor',
      'nanohost-owner.worker-image',
      'nanohost-owner.worker-storage-binding',
      'nanohost-owner.worker-storage-purge',
      'worker-control-final-status',
      'worker-control-heartbeat',
      'worker-control-record',
    ];
    expect([...HOST_AUTHORITY_WRITE_FAMILIES].sort()).toEqual(approved);
    expect(Object.keys(HOST_TENURE_PREDICATE_REGISTRY).sort()).toEqual(approved);
    const expected: HostTenureBinding = {
      deploymentId: 'dep-1',
      identityId: 'host-1',
      targetId: 'host-1',
      physicalEpoch: TEST_EPOCH,
      connectionGeneration: 1,
      receiptStoreId: TEST_STORE,
      connectionId: 'conn-1',
    };
    const readyGen1: CurrentHostReadyFacts = {
      deploymentId: 'dep-1',
      identityId: 'host-1',
      targetId: 'host-1',
      physicalEpoch: TEST_EPOCH,
      ready: true,
      predecessorFenced: true,
      connectionGeneration: 1,
      receiptStoreId: TEST_STORE,
    };
    const readyGen2: CurrentHostReadyFacts = {
      ...readyGen1,
      connectionGeneration: 2,
    };

    for (const family of HOST_AUTHORITY_WRITE_FAMILIES) {
      expect(Object.hasOwn(HOST_TENURE_PREDICATE_REGISTRY, family)).toBe(true);
      const discipline = HOST_AUTHORITY_OPERATION_DISCIPLINE[family];
      const predicate = HOST_TENURE_PREDICATE_REGISTRY[family];
      if (family === 'core-journal.idle-intent') {
        // 02:12Z SUP-ANSWER INT1 (2): server-side cleanup write (no connection binding required),
        // enforces exact Ready + predecessorFenced + physicalEpoch.
        expect(
          predicate({ family, discipline, expected: null, current: readyGen1 } as never)
        ).toEqual({
          ok: true,
        });
        expect(
          predicate({ family, discipline, expected: null, current: readyGen2 } as never)
        ).toEqual({
          ok: true,
        });
        expect(
          predicate({
            family,
            discipline,
            expected: null,
            current: { ...readyGen1, ready: false },
          } as never)
        ).toMatchObject({ ok: false, code: 'target_not_ready' });
        expect(
          predicate({
            family,
            discipline,
            expected: null,
            current: { ...readyGen1, predecessorFenced: false },
          } as never)
        ).toMatchObject({ ok: false, code: 'target_not_ready' });
        expect(
          predicate({
            family,
            discipline,
            expected: null,
            current: { ...readyGen1, physicalEpoch: null },
          } as never)
        ).toMatchObject({ ok: false, code: 'target_not_ready' });
        expect(
          predicate({ family, discipline, expected: null, current: null } as never)
        ).toMatchObject({ ok: false, code: 'target_not_ready' });
      } else if (family === 'nanohost-owner.runtime-target.close') {
        expect(discipline).toBe('original-connection-close');
        const close = HOST_TENURE_PREDICATE_REGISTRY[family];
        expect(
          close({
            family,
            discipline: HOST_AUTHORITY_OPERATION_DISCIPLINE[family],
            expected,
            current: readyGen1,
          })
        ).toEqual({
          ok: true,
        });
        expect(
          close({
            family,
            discipline: HOST_AUTHORITY_OPERATION_DISCIPLINE[family],
            expected,
            current: readyGen2,
          })
        ).toMatchObject({
          ok: false,
          code: 'tenure_mismatch',
        });
      } else if (discipline === 'current-ready-and-connection') {
        expect(predicate({ family, discipline, expected, current: readyGen1 } as never)).toEqual({
          ok: true,
        });
        // X4: stale gen-1 refused when Native committed Ready gen-2.
        expect(
          predicate({ family, discipline, expected, current: readyGen2 } as never)
        ).toMatchObject({ ok: false, code: 'tenure_mismatch' });
        // Missing binding refused.
        expect(
          predicate({ family, discipline, expected: null, current: readyGen1 } as never)
        ).toMatchObject({ ok: false, code: 'tenure_mismatch' });
        // Different physicalEpoch refused as epoch_fenced.
        expect(
          predicate({
            family,
            discipline,
            expected,
            current: { ...readyGen1, physicalEpoch: OTHER_EPOCH },
          } as never)
        ).toMatchObject({ ok: false, code: 'epoch_fenced' });
        // Non-ready target refused as target_not_ready.
        expect(
          predicate({
            family,
            discipline,
            expected,
            current: { ...readyGen1, ready: false },
          } as never)
        ).toMatchObject({ ok: false, code: 'target_not_ready' });
        // Mismatched receiptStoreId refused.
        expect(
          predicate({
            family,
            discipline,
            expected,
            current: { ...readyGen1, receiptStoreId: '0'.repeat(64) },
          } as never)
        ).toMatchObject({ ok: false, code: 'receipt_store_mismatch' });
      } else {
        // Original-record/allocation writes succeed even when Host advanced to gen 2 or is offline.
        expect(predicate({ family, discipline, expected, current: readyGen2 } as never)).toEqual({
          ok: true,
        });
        expect(predicate({ family, discipline, expected: null, current: null } as never)).toEqual({
          ok: true,
        });
        // Cross-target identity mismatch still fails closed.
        expect(
          predicate({
            family,
            discipline,
            expected,
            current: { ...readyGen2, targetId: 'other-host' },
          } as never)
        ).toMatchObject({ ok: false, code: 'tenure_mismatch' });
      }
    }
  });

  it('rejects a stale gen-1 empty first Sync in-tx on the real worker when Native has Ready gen-2, leaving zero cursor rows (X4)', async () => {
    const dataRoot = makeTempDir('c2b-x4-tenure-');
    ensureLayout(dataRoot);
    const coreDb = openCoreDb(dataRoot);
    applyMigrations(coreDb);
    const corePath = coreDb.sqlite.name;
    coreDb.sqlite.close();

    // Provision Native DB at host 0 with Ready gen-2 committed.
    const nativePath = serverStoragePath(dataRoot, 'nanohost');
    mkdirSync(join(dataRoot, 'server', 'extensions', 'nanohost'), { recursive: true });
    const nativeDb = new Database(nativePath);
    applyServerOwnerJournal(nativeDb, 'nanohost', () => new Database(':memory:'));
    const now = '2026-12-14T00:00:00.000Z';
    nativeDb
      .prepare(
        `INSERT INTO nanohost_runtime_targets
         (target_id, identity_id, deployment_id, connection_generation, predecessor_fenced,
          ready, fresh_empty, physical_epoch, receipt_store_id, observed_at, slot_count,
          lifecycle_state, reattach_pending)
         VALUES ('host-x4', 'host-x4', 'dep-x4', 2, 1, 1, 1, ?, ?, ?, 2, 'Online', 0)`
      )
      .run(TEST_EPOCH, TEST_STORE, now);
    nativeDb.close();

    const scope = nativeProductScope(dataRoot, { kind: 'server' });
    const dbKey = `core:${scope.path}`;
    const { worker, hostIncarnation, nextMessage } = spawnWriterWorker();

    worker.postMessage({
      kind: 'core-write-barrier',
      protocolVersion: CONTROL_WORKER_VERSION,
      hostIncarnation,
      barrier: {
        commandClass: 'lifecycle-barrier',
        barrierKind: 'open',
        barrierId: 'x4-open-core',
        databaseKey: dbKey,
        openingGeneration: 1 as OpeningGeneration,
        crossPortOrder: { barrierEpoch: 0 },
        deadline: deadlineFromTimeoutMs(5_000),
        decisionCell: createCommandDecisionCell(),
        hostIndex: 0,
        openInput: {
          database: dbKey,
          operation: 'open',
          path: corePath,
          create: false,
          initialize: 'core',
          dataRoot,
          productOwner: scope.owner,
          contentMount: scope.contentMount,
        },
        readOnlyProbeOnRefusal: false,
        forbidSyntheticReplacement: true,
      },
    } satisfies CoreWriteWireBarrierMessage);
    const openReply = await nextMessage<CoreWriteWireBarrierReplyMessage>(
      (m) => (m as CoreWriteWireBarrierReplyMessage)?.reply?.barrierId === 'x4-open-core'
    );
    expect(openReply.reply.ok).toBe(true);

    // Send v101 apply-sync carrying stale connectionGeneration = 1 while Native already committed gen 2!
    const syncCell = createCommandDecisionCell();
    worker.postMessage({
      kind: 'core-write-command',
      protocolVersion: CONTROL_WORKER_VERSION,
      hostIncarnation,
      id: 201,
      operation: 'core-journal',
      portKind: 'ordinary',
      crossPortOrder: { causalLaneKey: 'sync-lane', barrierEpoch: 0 },
      originalKey: { kind: 'host-desired-object', scope: 'host-x4', key: 'sync-1' },
      inputDigest: 'sha256:sync-1',
      expectedTenure: {
        deploymentId: 'dep-x4',
        identityId: 'host-x4',
        targetId: 'host-x4',
        physicalEpoch: TEST_EPOCH,
        connectionGeneration: 1,
        receiptStoreId: TEST_STORE,
        connectionId: 'conn-old-1',
      },
      deadline: deadlineFromTimeoutMs(5_000),
      decisionCell: syncCell,
      stagePlan: null,
      command: {
        database: dbKey,
        operation: 'core-journal',
        input: {
          kind: 'host-desired-objects',
          mutation: {
            kind: 'apply-sync',
            targetId: 'host-x4',
            inventory: {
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
            },
            observedAt: now,
          },
        },
      },
    } satisfies CoreWriteWireCommandEnvelope<'core-journal'>);

    const syncReply = await nextMessage<CoreWriteWireReplyEnvelope>(
      (m) =>
        (m as CoreWriteWireReplyEnvelope)?.kind === 'core-write-reply' &&
        (m as CoreWriteWireReplyEnvelope).id === 201
    );
    expect(syncReply.reply).toMatchObject({ status: 'error' });
    expect(syncReply.outcome).toMatchObject({
      outcomeClass: 'refused',
      domainCode: 'tenure_mismatch',
      provedNotCommitted: true,
    });

    // Zero host_desired_revisions cursor row was created!
    const checkCore = new Database(corePath, { readonly: true });
    expect(checkCore.prepare('SELECT COUNT(*) AS n FROM host_desired_revisions').get()).toEqual({
      n: 0,
    });
    checkCore.close();
  });
});

describe('Lane C2b — S1 FORMAT-02, S4/S5 validators, S6 retained exact_stop, and S8 Native handoff', () => {
  it('enforces FORMAT-02 ever_contacted domain {0, 1, 2} in SQLite CHECK constraint', () => {
    const dir = makeTempDir('c2b-format02-');
    ensureLayout(dir);
    const coreDb = openCoreDb(dir);
    applyMigrations(coreDb);
    const now = '2026-12-14T00:00:00.000Z';
    const emptySpecDigest = sha256CanonicalJson({});
    const insert = coreDb.sqlite.prepare(
      `INSERT INTO host_desired_objects
       (target_id, object_id, kind, want, spec_json, spec_digest, desired_revision, ever_contacted, created_at, updated_at, schema_version)
       VALUES ('t1', ?, 'image', 'run', '{}', ?, 1, ?, ?, ?, 1)`
    );
    insert.run('obj-0', emptySpecDigest, 0, now, now);
    insert.run('obj-1', emptySpecDigest, 1, now, now);
    insert.run('obj-2', emptySpecDigest, 2, now, now);
    expect(() => insert.run('obj-3', emptySpecDigest, 3, now, now)).toThrow();
    expect(readNanoHostDesiredObject(coreDb.sqlite, 't1', 'obj-0')).toMatchObject({
      everContacted: false,
      contactLevel: 0,
      hostReported: false,
    });
    expect(readNanoHostDesiredObject(coreDb.sqlite, 't1', 'obj-1')).toMatchObject({
      everContacted: true,
      contactLevel: 1,
      hostReported: false,
    });
    expect(readNanoHostDesiredObject(coreDb.sqlite, 't1', 'obj-2')).toMatchObject({
      everContacted: true,
      contactLevel: 2,
      hostReported: true,
    });
    coreDb.sqlite.close();
  });

  it('enforces S4 shared admission/status validators and S5 exact_stop kind binding', () => {
    // S4: short build ID refused at admission.
    expect(() =>
      validateHostDesiredObjectAdmission(
        {
          id: 'short',
          kind: 'image',
          want: 'run',
          spec: { operation: 'build' } as never,
        },
        null
      )
    ).toThrow(NanoHostDesiredObjectsRefusal);

    // S5: exact_stop on non-sandbox is a protocol-fault.
    const imgRecord = {
      targetId: 't1',
      objectId: '1'.repeat(64),
      kind: 'image' as const,
      want: 'absent' as const,
      spec: { operation: 'acquire' },
      specDigest: TEST_DIGEST,
      desiredRevision: 1,
      everContacted: true,
      contactLevel: 1 as const,
      hostReported: false,
      originEpochId: TEST_EPOCH,
      settlementMeta: null,
      createdAt: '2026-12-14T00:00:00.000Z',
      updatedAt: '2026-12-14T00:00:00.000Z',
      lastObservedEpoch: null,
      lastObservedSeq: null,
      lastObservedAttempt: null,
      lastStatus: null,
      settledAt: null,
      forgottenAt: null,
    };
    const res = validateHostObjectStatusForObject(
      imgRecord,
      {
        id: imgRecord.objectId,
        kind: 'image',
        phase: 'absent',
        proof: {
          kind: 'exact_stop',
          incarnationId: 'sbxi_01950000-0000-7000-8000-0000000000a3',
          sandboxId: 'sbxi_01950000-0000-7000-8000-0000000000a3',
          originPhysicalEpoch: TEST_EPOCH,
          observingPhysicalEpoch: TEST_EPOCH,
          writerObservation: {},
        },
      },
      { physicalEpoch: TEST_EPOCH, appliedRevision: 1 }
    );
    expect(res.disposition).toBe('non-proof');
  });

  it('evaluates S6 retained exact_stop evidence for late sandbox.delete without Host contact', () => {
    const sbxi = 'sbxi_01950000-0000-7000-8000-000000000501';
    const delId = 'd'.repeat(64);
    const existing = {
      targetId: 'host-s6',
      objectId: sbxi,
      kind: 'sandbox' as const,
      want: 'forget' as const,
      spec: {
        incarnationId: sbxi,
        sandboxId: sbxi,
        attemptId: 'att_s6',
        leaseId: 'att_s6',
        packageSnapshotId: 'pkg_s6',
        backendSessionId: sbxi,
        originPhysicalEpoch: TEST_EPOCH,
        createRequestId: '1'.repeat(64),
        deleteRequestId: delId,
        imageDigest: TEST_DIGEST,
        sandboxBindingRef: `bind-${sbxi}`,
        sandboxIntegrationBindingRef: `int-${sbxi}`,
        policyIntent: {},
        storage: {
          attachmentGeneration: 1,
          layoutDigest: TEST_DIGEST,
          scopeDigest: TEST_DIGEST,
          storageRef: `wst_${sbxi}`,
          targets: [{ target: '/openkit/threads', volumeRef: `vol_${sbxi}` }],
        },
      },
      specDigest: TEST_DIGEST,
      desiredRevision: 2,
      everContacted: true,
      contactLevel: 2 as const,
      hostReported: true,
      originEpochId: TEST_EPOCH,
      settlementMeta: null,
      createdAt: '2026-12-14T00:00:00.000Z',
      updatedAt: '2026-12-14T00:00:00.000Z',
      lastObservedEpoch: TEST_EPOCH,
      lastObservedSeq: 1,
      lastObservedAttempt: null,
      lastStatus: {
        id: sbxi,
        kind: 'sandbox' as const,
        phase: 'absent' as const,
        proof: {
          kind: 'exact_stop' as const,
          incarnationId: sbxi,
          sandboxId: sbxi,
          originPhysicalEpoch: TEST_EPOCH,
          observingPhysicalEpoch: TEST_EPOCH,
          writerObservation: {},
        },
      },
      settledAt: '2026-12-14T00:00:00.000Z',
      forgottenAt: null,
    };
    const covered = evaluateRetainedExactStopForIdleDelete(existing, {
      deleteRequestId: delId,
      sandboxId: sbxi,
      originPhysicalEpoch: TEST_EPOCH,
      observer: {
        targetId: 'host-s6',
        identityId: 'host-s6',
        deploymentId: 'dep-s6',
        physicalEpoch: TEST_EPOCH,
        connectionGeneration: 1,
      },
    });
    expect(covered).not.toBeNull();
    expect(covered?.result).toMatchObject({
      requestId: delId,
      state: 'deleted',
      proofKind: 'exact',
      incarnationId: sbxi,
    });
    // Wrong Epoch does NOT cover the late obligation.
    const wrongEpoch = evaluateRetainedExactStopForIdleDelete(existing, {
      deleteRequestId: delId,
      sandboxId: sbxi,
      originPhysicalEpoch: OTHER_EPOCH,
      observer: {
        targetId: 'host-s6',
        identityId: 'host-s6',
        deploymentId: 'dep-s6',
        physicalEpoch: TEST_EPOCH,
        connectionGeneration: 1,
      },
    });
    expect(wrongEpoch).toBeNull();
  });

  it('gates S8 cross-store Native handoff on the committed projection before Forget', async () => {
    let delivery: Parameters<typeof settlePreparedNanoHostImage>[2] | undefined;
    const f = await openImageSession(async (input): Promise<void> => {
      delivery = input;
      expect(f.object(objectId)).toMatchObject({
        objectId,
        want: 'run',
        settlementMeta: {
          pendingNativeHandoff: {
            handoffKind: 'image-prepared',
            originalKey: objectId,
            resultDigest: imageDigest,
          },
        },
      });
      expect(f.receipt()).toBeNull();
      const bad = await observe(
        settlePreparedNanoHostImage(
          f.core,
          { state: 'ready', value: f.storage },
          {
            ...input,
            settlement: {
              ...input.settlement,
              outcome: { kind: 'success', imageDigest: 'sha256:' + 'f'.repeat(64) },
            },
          }
        )
      );
      expect(bad.ok).toBe(false);
      expect(f.receipt()).toBeNull();
      expect(f.object(objectId)?.want).toBe('run');
    });
    const request = await acquire(f);
    const admission = await request.send();
    await f.sync(1, admission.revision, success({ digest: imageDigest }));
    if (!delivery) throw new Error('Native delivery was never attempted');
    const expected = f.object(objectId);
    expect(expected?.want).toBe('forget');
    const receipt = f.receipt();
    expect(receipt).toMatchObject({ outcome: { kind: 'success', imageDigest } });
    // Replay the original delivery. It cannot create a second effect or change the revision.
    await settlePreparedNanoHostImage(f.core, { state: 'ready', value: f.storage }, delivery);
    expect(f.receipt()).toEqual(receipt);
    expect(f.object(objectId)).toEqual(expected);
  }, 20000);
});

describe('Lane C2b — S10 Native allocation resume & W8/X6 unified product readback', () => {
  it('resumes absent Native Sandbox allocation idempotently and refuses incarnation conflict (S10)', () => {
    const dir = makeTempDir('c2b-s10-native-');
    const nativePath = join(dir, 'state.sqlite');
    const nativeDb = new Database(nativePath);
    applyServerOwnerJournal(nativeDb, 'nanohost', () => new Database(':memory:'));
    const now = '2026-12-14T00:00:00.000Z';
    nativeDb
      .prepare(
        `INSERT INTO nanohost_runtime_targets
         (target_id, identity_id, deployment_id, connection_generation, predecessor_fenced,
          ready, fresh_empty, physical_epoch, receipt_store_id, observed_at, slot_count,
          lifecycle_state, reattach_pending)
         VALUES ('host-s10', 'host-s10', 'dep-s10', 1, 1, 1, 1, ?, ?, ?, 2, 'Online', 0)`
      )
      .run(TEST_EPOCH, TEST_STORE, now);

    const createRequestId = '3'.repeat(64);
    const sbxi = 'sbxi_01950000-0000-7000-8000-000000000601';
    expect(readbackNativeSandboxAllocationByCreateKey(nativeDb, createRequestId)).toEqual({
      state: 'absent',
    });

    const input = {
      sandboxRuntimeId: sbxi,
      runtimeTargetId: 'host-s10',
      originPhysicalEpoch: TEST_EPOCH,
      sandboxBindingRef: `bind-${sbxi}`,
      sandboxIntegrationBindingRef: `int-${sbxi}`,
      sandboxCompatibilityKey: 'compat-1',
      imageDigest: TEST_DIGEST,
      createRequestId,
      allocDeadlineAt: '2026-12-14T01:00:00.000Z',
      maxActiveTurns: 1,
      timestamp: now,
    };

    const first = nativeDb
      .transaction(() =>
        resumeNativeSandboxAllocationFromCoreDecisionInTransaction(nativeDb, input)
      )
      .immediate();
    expect(first).toEqual({ resumed: true, alreadyCommitted: false });

    const second = nativeDb
      .transaction(() =>
        resumeNativeSandboxAllocationFromCoreDecisionInTransaction(nativeDb, input)
      )
      .immediate();
    expect(second).toEqual({ resumed: false, alreadyCommitted: true });

    expect(
      readbackNativeSandboxAllocationByCreateKey(nativeDb, createRequestId, {
        sandboxRuntimeId: sbxi,
      })
    ).toMatchObject({ state: 'committed', sandboxRuntimeId: sbxi });

    expect(() =>
      nativeDb
        .transaction(() =>
          resumeNativeSandboxAllocationFromCoreDecisionInTransaction(nativeDb, {
            ...input,
            sandboxRuntimeId: 'sbxi_01950000-0000-7000-8000-000000000602',
          })
        )
        .immediate()
    ).toThrow();
    nativeDb.close();
  });

  it('executes unified W8/X6 readback using the posted digest even after the object is gone', async () => {
    const h = await host();
    const f = journal(h);
    const wire = f.observePosts();
    const id = '4'.repeat(64);
    expect((await f.submit(id)).ok).toBe(true);
    expect(h.object(id)?.desiredRevision).toBe(1);
    expect(wire.posted(id)).toHaveLength(1);
    const [original] = wire.posted(id);
    const read = async (digest = original!.inputDigest) =>
      getControlStoreWorkerClient().reconciler.readbackByOriginalKey({
        databaseKey: f.database,
        originalKey: original!.originalKey,
        inputDigest: digest,
      });
    const committed = {
      kind: 'committed',
      originalKey: f.target(id).originalKey,
      inputDigest: original!.inputDigest,
    };
    expect(await read()).toMatchObject(committed);
    const changed = await f.submit(id, undefined, 5000, 'b');
    expect(changed.ok).toBe(false);
    const conflict = wire.posted(id)[1]!;
    expect(conflict.inputDigest).not.toBe(original!.inputDigest);
    expect(await read(conflict.inputDigest)).toMatchObject({
      kind: 'input-conflict',
      observedDigest: original!.inputDigest,
    });
    expect(
      h.core.sqlite.prepare('DELETE FROM host_desired_objects WHERE object_id=?').run(id).changes
    ).toBe(1);
    expect(h.object(id)).toBeNull();
    expect(await read()).toMatchObject(committed);

    // Missing receipt, first while OPEN, then after rollback and actual writer exit.
    const other = 'empty-history';
    const controller = new AbortController();
    const pause = arm((s) => s.pauseWorkerAt('before-deciding-cas', f.target(other)));
    const pending = f.submit(other, controller.signal, 10000);
    try {
      await within(pause.reached);
      expect(await wire.readback(other)).toMatchObject({
        kind: 'still-unknown',
        reason: 'attempt-running',
      });
    } finally {
      controller.abort();
      pause.release();
      pause.disarm();
      await within(pending);
    }
    expect((await pending).ok).toBe(false);
    const kill = arm((s) => s.armKillAfterCommitBeforeReply(f.target('writer-exit')));
    const ending = f.submit('writer-exit');
    try {
      const { hostIncarnation } = await within(kill.killed);
      await within(ending);
      const client = getControlStoreWorkerClient();
      await client.reconciler.awaitWorkerExit(hostIncarnation);
      await vi.waitFor(() => expect(client.reconciler.isHostIsolated(0)).toBe(false), {
        timeout: 5000,
      });
      expect(await wire.readback(other)).toMatchObject({
        kind: 'proved-not-committed',
        historyComplete: true,
      });
    } finally {
      kill.disarm();
      await ending;
    }
  }, 20000);

  it('rolls back and seals DECIDING -> NOT_COMMITTED when deadline expires at after-deciding-before-commit (D1-W4 Witness #25)', () => {
    const dir = makeTempDir('c2b-w25-clock-');
    const sqlite = new Database(join(dir, 'work.sqlite'));
    sqlite.pragma('journal_mode = WAL');
    sqlite.exec('CREATE TABLE items (id TEXT PRIMARY KEY)');
    const store = controlStoreFor(sqlite);
    const cell = createCommandDecisionCell();
    const key: CoreWriteOriginalKey = { kind: 'business-key', scope: 'work', key: 'w25' };
    const outcome = store.commitWithDecisionWord({
      cell,
      deadline: deadlineFromTimeoutMs(25),
      stage: 'outer-core-sql',
      originalKey: key,
      onCutpoint: (cutpoint) => {
        if (cutpoint === 'after-deciding-before-commit') {
          // Wait past the 25 ms monotonic deadline while paused between DECIDING and COMMIT.
          const until = process.hrtime.bigint() + 40_000_000n;
          while (process.hrtime.bigint() < until) {
            // busy-wait 40 ms inside synchronous cutpoint
          }
        }
      },
      apply: (db) => {
        db.prepare('INSERT INTO items VALUES (?)').run('must-not-commit');
      },
    });
    expect(outcome.reason).toBe('expired');
    expect(outcome.stageOutcome.disposition).toBe('proved-not-committed');
    expect(readDecisionWord(cell).state).toBe('NOT_COMMITTED');
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM items').get()).toEqual({ n: 0 });
    sqlite.close();
  });

  it('recovers committed Host Sync by exact revision key and rejects aborted advance-want readback (W8 B10/B11)', async () => {
    const h = await host();
    const f = journal(h, h.readiness.connectionId);
    const wire = f.observePosts();
    const client = getControlStoreWorkerClient();
    const id = '1'.repeat(64);
    expect((await f.submit(id)).ok).toBe(true);
    // A real exposure gives Sync an effect and a deciding receipt.
    await h.exchange.exchange(h.connection, inventory(1));
    const syncKey = {
      kind: 'revision' as const,
      scope: targetId,
      key: 'sync:' + physicalEpoch + ':1:1',
    };
    expect(wire.posted(syncKey.key)).toHaveLength(1);
    const [sync] = wire.posted(syncKey.key);
    const readSync = (inputDigest: string) =>
      client.reconciler.readbackByOriginalKey({
        databaseKey: f.database,
        originalKey: syncKey,
        inputDigest,
      });
    expect(await readSync(sync!.inputDigest)).toMatchObject({
      kind: 'committed',
      originalKey: syncKey,
      historyComplete: true,
    });
    const different = sync!.inputDigest.replace(/[a-f0-9]$/, (c) => (c === 'a' ? 'b' : 'a'));
    expect((await readSync(different)).kind).toBe('input-conflict');

    const key = 'advance-want:' + id + ':absent:999';
    const target = f.target(key);
    const pause = arm((s) => s.pauseWorkerAt('before-deciding-cas', target));
    const controller = new AbortController();
    const verify = watchDecision(f.database, 'core-journal');
    const write = observe(
      client.coreJournal(
        f.database,
        {
          kind: 'host-desired-objects',
          mutation: {
            kind: 'advance-want',
            targetId,
            objectId: id,
            want: 'absent',
            advanceRequestId: key,
            observedAt: new Date().toISOString(),
          },
        },
        f.admission(key, controller.signal, 12000).options
      )
    );
    try {
      const reached = await within(pause.reached);
      expect(h.object(id)?.want).toBe('run');
      expect(await wire.readback(key)).toMatchObject({
        kind: 'still-unknown',
        reason: 'attempt-running',
      });
      controller.abort();
      pause.release();
      expect((await within(write)).ok).toBe(false);
      await verify(reached.commandId);
      expect((await wire.readback(key)).kind).toBe('proved-not-committed');
      expect(h.object(id)?.want).toBe('run');
    } finally {
      controller.abort();
      pause.release();
      pause.disarm();
      await write;
    }
  }, 20000);
});
