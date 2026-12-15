// openkit-test-platform: posix

import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { settlePreparedNanoHostImage } from '../app.js';
import { publishCoreJournal } from '../runtime/core-journal-owner.js';
import { mutateAdmittedTestNanoHost, readTestEvidence } from '../test-support/admitted-nanohost.js';
import {
  acquire,
  build,
  identity,
  imageDigest,
  objectId,
  openImageSession,
  success,
} from '../test-support/core-write-witness-image.fixture.js';
import { testNanoHostReadiness } from '../test-support/nanohost-readiness.js';
import { controlStoreFor } from './control-store.js';
import { getControlStoreWorkerClient } from './control-store-worker-client.js';
import {
  CONTROL_WORKER_VERSION,
  type CoreWriteWireActiveConnectionMessage,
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
import { getCoreWriteTestSeams } from './core-write-test-seams.js';
import { deadlineFromTimeoutMs } from './core-write-time.js';
import {
  host,
  inventory,
  physicalEpoch,
  receiptStoreId,
  targetId,
} from './core-write-witness-host.fixture.js';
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
import { NanoHostDesiredObjectsRefusal } from './nanohost-desired-objects-codecs.js';
import { readNanoHostDesiredObject } from './nanohost-desired-objects-native.js';
import { HOST_TENURE_PREDICATE_REGISTRY } from './nanohost-epoch-invalidation-native.js';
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

describe('Lane C2b — W5 / A11 / D1-W11-5 exhaustive 43-op HOST_TENURE_PREDICATE_REGISTRY', () => {
  it('registers every HostAuthorityWriteFamily explicitly and enforces current-ready vs original-record disciplines', () => {
    // SUP-W1-FAMILIES-1214: 39 original + 5 approved - the removed containment-intent.
    const approved = [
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

    // Issue the gen-1 slot so the refusal is the Native generation, not a missing connection.
    const staleTenure: HostTenureBinding = {
      deploymentId: 'dep-x4',
      identityId: 'host-x4',
      targetId: 'host-x4',
      physicalEpoch: TEST_EPOCH,
      connectionGeneration: 1,
      receiptStoreId: TEST_STORE,
      connectionId: 'conn-old-1',
    };
    worker.postMessage({
      kind: 'core-write-active-connection',
      protocolVersion: CONTROL_WORKER_VERSION,
      action: 'register',
      dataRoot,
      binding: staleTenure,
    } satisfies CoreWriteWireActiveConnectionMessage);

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
      originalKey: {
        kind: 'revision',
        scope: 'host-x4',
        key: `sync:${TEST_EPOCH}:1:1`,
      },
      inputDigest: 'sha256:sync-1',
      expectedTenure: staleTenure,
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
    const spec = { operation: 'acquire' as const, imageReference: `sha256:${'b'.repeat(64)}` };
    const specJson = JSON.stringify(spec);
    const specDigest = sha256CanonicalJson(spec);
    const closedMeta = (runSentRevision: number | null) =>
      JSON.stringify({
        runSentRevision,
        absentSentRevision: null,
        forgetSentRevision: null,
        refusedEvidence: [],
      });
    const reported = JSON.stringify({
      id: 'obj-2',
      kind: 'image',
      phase: 'queued',
      waitsFor: [],
    });
    const insert = coreDb.sqlite.prepare(
      `INSERT INTO host_desired_objects
       (target_id, object_id, kind, want, spec_json, spec_digest, desired_revision, ever_contacted,
        settlement_meta_json, last_status_json, last_observed_epoch, last_observed_seq,
        created_at, updated_at, schema_version)
       VALUES ('t1', ?, 'image', 'run', ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, 1)`
    );
    insert.run('obj-0', specJson, specDigest, 0, closedMeta(null), null, null, null, now, now);
    insert.run('obj-1', specJson, specDigest, 1, closedMeta(1), null, null, null, now, now);
    insert.run('obj-2', specJson, specDigest, 2, closedMeta(1), reported, TEST_EPOCH, 1, now, now);
    expect(() =>
      insert.run('obj-3', specJson, specDigest, 3, closedMeta(null), null, null, null, now, now)
    ).toThrow();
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

  it('enforces S4 shared admission/status validators and S5 exact_stop kind binding', async () => {
    const f = await host();
    const { nativeStorage: _storage, ...expectedTenure } = f.readiness;
    // Submit a complete build spec so only the request ID fails the Worker admission check.
    const rejected = publishCoreJournal(
      f.core,
      {
        kind: 'host-desired-objects',
        mutation: {
          kind: 'upsert',
          targetId,
          object: {
            id: 'short',
            kind: 'image',
            want: 'run',
            spec: {
              operation: 'build',
              contextRef: 'source',
              contextDigest: imageDigest,
              dockerfileDigest: imageDigest,
              dockerfileByteLength: 13,
              arguments: {},
              argumentsDigest: imageDigest,
              egress: [],
              layerLimit: 4,
              outputLimitBytes: 1048576,
              timeLimitSeconds: 60,
            },
          },
          settlementMeta: {
            operation: 'image.build',
            authoredArtifactId: 'ar_00000000-0000-7ce7-b2d8-9d02176fb5b5',
            authoredArtifactVersion: 1,
            authoredContentDigest: imageDigest,
            inputDigest: imageDigest,
          },
        },
      },
      { expectedTenure }
    );
    await expect(rejected).rejects.toThrow(NanoHostDesiredObjectsRefusal);
    await expect(rejected).rejects.toMatchObject({
      code: 'nanohost_object_protocol_fault',
      message: expect.stringMatching(/64-character/),
    });
    expect(f.object('short')).toBeNull();

    await f.exchange.admitImageObject({
      objectId,
      operation: 'image.acquire',
      spec: { operation: 'acquire', imageReference: imageDigest },
    });
    await f.exchange.exchange(f.connection, inventory(1));
    await f.exchange.advanceDesiredWant(targetId, objectId, 'absent');
    // Publish the Absent emission. appliedRevision 0 does not claim the object Core just sent.
    await f.exchange.exchange(
      f.connection,
      Buffer.from(
        JSON.stringify({
          schemaVersion: 1,
          session: { physicalEpoch, connectionGeneration: 1, receiptStoreId },
          seq: 2,
          appliedRevision: 0,
          health: { status: 'healthy', ownerReviewLagMs: 0 },
          objects: [],
        })
      )
    );
    const withdrawn = f.object(objectId);
    expect(withdrawn).toMatchObject({
      kind: 'image',
      want: 'absent',
      contactLevel: 1,
      lastStatus: null,
    });
    const sandboxId = 'sbxi_01950000-0000-7000-8000-0000000000a3';
    await f.exchange.exchange(
      f.connection,
      Buffer.from(
        JSON.stringify({
          schemaVersion: 1,
          session: { physicalEpoch, connectionGeneration: 1, receiptStoreId },
          seq: 3,
          appliedRevision: withdrawn!.desiredRevision,
          health: { status: 'healthy', ownerReviewLagMs: 0 },
          objects: [
            {
              id: objectId,
              kind: 'image',
              phase: 'absent',
              proof: {
                kind: 'exact_stop',
                incarnationId: sandboxId,
                sandboxId,
                originPhysicalEpoch: physicalEpoch,
                observingPhysicalEpoch: physicalEpoch,
                writerObservation: {},
              },
            },
          ],
        })
      )
    );
    // A per-object non-proof is recorded separately, never as a status or discharge.
    expect(f.object(objectId)).toMatchObject({
      want: 'absent',
      settledAt: null,
      lastStatus: null,
      settlementMeta: {
        refusedEvidence: [
          { seq: 3, reason: expect.stringMatching(/exact stop proof cannot discharge .*image/i) },
        ],
      },
    });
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
      expect(f.object(objectId)).toMatchObject({ objectId, want: 'run' });
      expect(
        f.core.sqlite
          .prepare(
            `SELECT handoff_kind, original_key, result_digest, state
             FROM host_native_handoff_outbox WHERE object_id = ?`
          )
          .get(objectId)
      ).toMatchObject({
        handoff_kind: 'image-prepared',
        original_key: objectId,
        result_digest: imageDigest,
        state: 'pending',
      });
      expect(await f.receipt()).toBeNull();
      const bad = await observe(
        settlePreparedNanoHostImage(
          f.core,
          { state: 'ready', value: f.storage },
          {
            ...input,
            settlement: {
              ...input.settlement,
              outcome: { kind: 'success', imageDigest: `sha256:${'f'.repeat(64)}` },
            },
          }
        )
      );
      expect(bad.ok).toBe(false);
      expect(await f.receipt()).toBeNull();
      expect(f.object(objectId)?.want).toBe('run');
    });
    const request = await acquire(f);
    const admission = await request.send();
    await f.sync(1, 0);
    const sent = f.object(objectId)?.desiredRevision ?? admission.revision;
    const status = success({ digest: imageDigest });
    const reply = await f.sync(2, sent, status);
    if (!delivery) throw new Error('Native delivery was never attempted');
    const expected = f.object(objectId);
    expect(expected?.want).toBe('forget');
    const receipt = await f.receipt();
    expect(receipt).toMatchObject({ outcome: { kind: 'success', imageDigest } });
    const outbox = f.core.sqlite
      .prepare(
        `SELECT handoff_kind, original_key, result_digest, state
         FROM host_native_handoff_outbox WHERE object_id = ?`
      )
      .get(objectId);
    // The receipt owns this seq. The same public Sync returns the original reply and writes nothing.
    const replay = await f.sync(2, sent, status);
    expect(replay).toEqual(reply);
    expect(await f.receipt()).toEqual(receipt);
    expect(f.object(objectId)).toEqual(expected);
    expect(
      f.core.sqlite
        .prepare(
          `SELECT handoff_kind, original_key, result_digest, state
           FROM host_native_handoff_outbox WHERE object_id = ?`
        )
        .get(objectId)
    ).toEqual(outbox);
  }, 20000);

  it('delivers a prepared build when the acquire settlement insert is deferred, then finishes the acquire on the same Sync', async () => {
    const buildId = '2'.repeat(64);
    const f = await openImageSession();
    await (await acquire(f)).send();
    const dockerfileBody = Buffer.from('FROM scratch\n');
    const dockerfileDigest = `sha256:${createHash('sha256').update(dockerfileBody).digest('hex')}`;
    await f.exchange.admitImageObject({
      objectId: buildId,
      operation: 'image.build',
      dockerfileBody,
      spec: {
        operation: 'build',
        contextRef: 'source',
        contextDigest: imageDigest,
        dockerfileDigest,
        dockerfileByteLength: dockerfileBody.length,
        arguments: {},
        argumentsDigest: imageDigest,
        egress: [],
        layerLimit: 4,
        outputLimitBytes: 1048576,
        timeLimitSeconds: 60,
      },
      settlementMeta: { ...identity, operation: 'image.build' },
    });
    const emitted = await f.sync(1, 0);
    expect(emitted.objects).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: objectId, want: 'run' }),
        expect.objectContaining({ id: buildId, want: 'run' }),
      ])
    );
    const reported = (id: string) => ({ ...success({ digest: imageDigest }), id });
    const report = (seq: number, appliedRevision: number) =>
      f.sync(seq, appliedRevision, reported(objectId), reported(buildId));
    const coreRows = () =>
      f.core.sqlite
        .prepare(
          `SELECT object_id AS objectId, want, last_observed_seq AS seq,
                  json_extract(last_status_json, '$.phase') AS phase
           FROM host_desired_objects WHERE object_id IN (?, ?) ORDER BY object_id`
        )
        .all(objectId, buildId);
    const outbox = () =>
      f.core.sqlite
        .prepare(
          `SELECT object_id AS objectId, state
           FROM host_native_handoff_outbox WHERE object_id IN (?, ?) ORDER BY object_id`
        )
        .all(objectId, buildId);
    const settlement = (id: string) =>
      readTestEvidence(f.core, (sqlite) =>
        sqlite
          .prepare(
            'SELECT request_id AS requestId, outcome FROM worker_image_settlements WHERE request_id = ?'
          )
          .get(id)
      );
    await mutateAdmittedTestNanoHost(f.core, (sqlite) => {
      sqlite.exec(
        `CREATE TRIGGER reject_acquire_settlement BEFORE INSERT ON worker_image_settlements
         WHEN NEW.request_id = '${objectId}'
         BEGIN SELECT RAISE(ABORT, 'acquire settlement insert refused'); END`
      );
    });
    try {
      try {
        await report(2, emitted.revision);
      } catch {
        // A deferred acquire does not cancel the committed Sync or the build delivery.
      }
      expect(coreRows()).toEqual([
        { objectId, want: 'run', seq: 2, phase: 'succeeded' },
        { objectId: buildId, want: 'forget', seq: 2, phase: 'succeeded' },
      ]);
      expect(outbox()).toEqual([
        { objectId, state: 'pending' },
        { objectId: buildId, state: 'completed' },
      ]);
      expect(settlement(objectId)).toBeUndefined();
      expect(settlement(buildId)).toEqual({ requestId: buildId, outcome: 'success' });
    } finally {
      await mutateAdmittedTestNanoHost(f.core, (sqlite) => {
        sqlite.exec('DROP TRIGGER IF EXISTS reject_acquire_settlement');
      });
    }
    await report(2, emitted.revision);
    expect(coreRows()).toEqual([
      { objectId, want: 'forget', seq: 2, phase: 'succeeded' },
      { objectId: buildId, want: 'forget', seq: 2, phase: 'succeeded' },
    ]);
    expect(outbox()).toEqual([
      { objectId, state: 'completed' },
      { objectId: buildId, state: 'completed' },
    ]);
    expect(settlement(objectId)).toEqual({ requestId: objectId, outcome: 'success' });
    expect(
      f.core.sqlite.prepare('SELECT last_sync_seq FROM host_desired_revisions').pluck().get()
    ).toBe(2);
  }, 30000);

  it('a generation-2 Sync waits for a held generation-1 image drive and does not move the Core cursor backward', async () => {
    let releaseDrive!: () => void;
    const released = new Promise<void>((resolve) => {
      releaseDrive = resolve;
    });
    let calls = 0;
    let secondEntered = false;
    const held = Promise.withResolvers<void>();
    const f = await openImageSession(async () => {
      calls += 1;
      if (calls === 1) {
        held.resolve();
        await released;
        return;
      }
      secondEntered = true;
    });
    await build(f);
    const emitted = await f.sync(1, 0);
    const first = f.sync(2, emitted.revision, success({ digest: imageDigest }));
    await Promise.race([
      held.promise,
      delay(5_000).then(() => {
        throw new Error('Generation 1 did not reach the image callback.');
      }),
    ]);
    await f.peer.close();
    const next = await f.connectPeer();
    expect(await next.admit()).toMatchObject({ ok: true, connectionGeneration: 2 });
    await f.dispatch.readiness!(
      next.physical,
      Buffer.from(JSON.stringify(testNanoHostReadiness(physicalEpoch, 2, receiptStoreId))),
      {
        coreDb: f.core,
        nativeStorage: f.storage,
        deploymentId: f.deploymentId,
        identityId: targetId,
        targetId,
      }
    );
    let secondSettled = false;
    const second = f.exchange.exchange(next.physical, inventory(1, 2)).then(
      (reply) => {
        secondSettled = true;
        return { ok: true as const, reply };
      },
      (error: unknown) => {
        secondSettled = true;
        return { ok: false as const, error };
      }
    );
    void first.catch(() => undefined);
    const cursor = () => {
      const sqlite = new Database(f.core.sqlite.name, { readonly: true, fileMustExist: true });
      try {
        return sqlite
          .prepare(
            `SELECT last_sync_generation AS generation, last_sync_seq AS seq
             FROM host_desired_revisions WHERE target_id = ?`
          )
          .get(targetId) as { generation: number; seq: number };
      } finally {
        sqlite.close();
      }
    };
    const whileHeld: { generation: number; seq: number }[] = [];
    const until = Date.now() + 900;
    while (Date.now() < until) {
      whileHeld.push(cursor());
      if (secondEntered || secondSettled) break;
      await delay(50);
    }
    let secondResult: Awaited<typeof second> | undefined;
    try {
      expect(secondEntered).toBe(false);
      expect(secondSettled).toBe(false);
      expect(whileHeld.length).toBeGreaterThan(0);
      expect(whileHeld).toEqual(whileHeld.map(() => ({ generation: 1, seq: 2 })));
    } finally {
      releaseDrive();
      secondResult = await second;
    }
    expect(secondResult.ok).toBe(true);
    expect(cursor()).not.toEqual({ generation: 1, seq: 1 });
  }, 30000);
});

describe('Lane C2b — W8/X6 unified product readback', () => {
  function submitDigestImage(
    f: ReturnType<typeof journal>,
    id: string,
    digit = 'a',
    signal?: AbortSignal,
    budget = 5000
  ) {
    const prepared = f.admission(id, signal, budget, digit);
    const mutation = prepared.input.mutation;
    if (mutation.kind !== 'upsert' || mutation.object.kind !== 'image') {
      throw new Error('Readback admission must be an image upsert.');
    }
    return observe(
      getControlStoreWorkerClient().coreJournal(
        f.database,
        {
          ...prepared.input,
          mutation: {
            ...mutation,
            object: {
              ...mutation.object,
              spec: { operation: 'acquire', imageReference: `sha256:${digit.repeat(64)}` },
            },
          },
        },
        prepared.options
      )
    );
  }

  it('executes unified W8/X6 readback using the posted digest even after the object is gone', async () => {
    const h = await host();
    const f = journal(h, h.readiness.connectionId);
    const wire = f.observePosts();
    const id = '4'.repeat(64);
    expect((await submitDigestImage(f, id)).ok).toBe(true);
    expect(h.object(id)?.desiredRevision).toBe(1);
    expect(wire.posted(id)).toHaveLength(1);
    const [original] = wire.posted(id);
    const read = async (digest = original!.inputDigest) =>
      getCoreWriteTestSeams().readbackByOriginalKey({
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
    const changed = await submitDigestImage(f, id, 'b', undefined, 5000);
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
    const pending = submitDigestImage(f, other, 'a', controller.signal, 10000);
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
    const ending = submitDigestImage(f, 'writer-exit');
    try {
      const { hostIncarnation } = await within(kill.killed);
      await within(ending);
      await getCoreWriteTestSeams().awaitWorkerExit(hostIncarnation);
      await vi.waitFor(() => expect(getCoreWriteTestSeams().isHostIsolated(0)).toBe(false), {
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
    expect((await submitDigestImage(f, id)).ok).toBe(true);
    // A real exposure gives Sync an effect and a deciding receipt.
    await h.exchange.exchange(h.connection, inventory(1));
    const syncKey = {
      kind: 'revision' as const,
      scope: targetId,
      key: `sync:${physicalEpoch}:1:1`,
    };
    expect(wire.posted(syncKey.key)).toHaveLength(1);
    const [sync] = wire.posted(syncKey.key);
    const readSync = (inputDigest: string) =>
      getCoreWriteTestSeams().readbackByOriginalKey({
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

    const key = `advance-want:${id}:absent:999`;
    const advanceKey: CoreWriteOriginalKey = {
      kind: 'host-desired-object-advance',
      scope: targetId,
      key: JSON.stringify(['advance', id, key]),
    };
    const target = { databaseKey: f.database, originalKey: advanceKey, operation: 'core-journal' };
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
          },
        },
        { ...f.admission(key, controller.signal, 12000).options, originalKey: advanceKey }
      )
    );
    const readAdvance = (inputDigest: string) =>
      getCoreWriteTestSeams().readbackByOriginalKey({
        databaseKey: f.database,
        originalKey: advanceKey,
        inputDigest,
      });
    try {
      const reached = await within(pause.reached);
      expect(h.object(id)?.want).toBe('run');
      const [advancePost] = wire.posted(advanceKey.key);
      expect(await readAdvance(advancePost!.inputDigest)).toMatchObject({
        kind: 'still-unknown',
        reason: 'attempt-running',
      });
      controller.abort();
      pause.release();
      expect((await within(write)).ok).toBe(false);
      await verify(reached.commandId);
      expect((await readAdvance(advancePost!.inputDigest)).kind).toBe('proved-not-committed');
      expect(h.object(id)?.want).toBe('run');
    } finally {
      controller.abort();
      pause.release();
      pause.disarm();
      await write;
    }
  }, 20000);
});
