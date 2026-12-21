// openkit-test-platform: posix

import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Worker as NativeWorker } from 'node:worker_threads';
import { Worker } from 'node:worker_threads';
import { allocateEntityId } from '@openkit/protocol';
import { HostObjectInventorySchema } from '@openkit/worker-protocol';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { expect, it, onTestFinished, vi } from 'vitest';
import { prepareNanoHostOwner } from '../app.js';
import { listNanoHostTransportTokenRecords } from '../auth/nanohost-transport-token-store.js';
import { openNanoHostHarnessHandle } from '../runtime/nanohost-harness.js';
import { readNanoHostMeasuredHarnessIdentity } from '../runtime/nanohost-harness-records.js';
import { createNanoHostObjectExchange } from '../runtime/nanohost-object-exchange.js';
import { createConfiguredWorkerLifecycleRuntime } from '../runtime/turn-executor-factory.js';
import { getWorkerBackendSession } from '../runtime/worker-backend-session-records.js';
import type { WorkerGovernanceBackend } from '../runtime/worker-governance-backend.js';
import { readWorkerImageSettlement } from '../runtime/worker-image-settlements-records.js';
import { prepareWorkerStorageContributor } from '../runtime/worker-storage-binding-records.js';
import { reopenAdmittedTestNanoHost } from '../test-support/admitted-nanohost.js';
import { DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { FIXTURE_LOCAL_USER_ID } from '../test-support/local-user.js';
import { sandboxFixture } from '../test-support/sandbox-fixture.js';
import {
  createTestHarnessOnReadySandbox,
  setTestNanoHostSandboxSlots,
} from '../test-support/sandbox-volume-fixture.js';
import { TEST_CREATE_RECEIPT_STORE_ID } from '../test-support/stock-nanohost-peer.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import type { NanoHostCoreReads } from './core-write-ports.js';
import { getCoreWriteTestSeams } from './core-write-test-seams.js';
import { openCoreDb, openCoreReadDb, openServerOwnerReadConnection } from './db.js';
import { ensureLayout } from './fs-layout.js';
import { ControlHarnessLifecycleInputSchema } from './harness-lifecycle-codecs.js';
import { applyMigrations } from './migrate.js';
import { createNanoHostCoreReads } from './nanohost-core-reads.js';
import {
  readNanoHostImageSettlementDigestRow,
  readNanoHostImageSettlements,
  readNanoHostRawBackendSession,
  readNanoHostRejectedEvidenceIds,
  readNanoHostStorageAndSandboxRows,
} from './test-support/control-store-worker-client.fixture.js';
import {
  expectServingRefusal,
  nanoHostReady,
  nanoHostTarget,
  nanoHostUnknownKernel,
  nanoHostWorkerFixture,
  prepareNanoHostTarget,
} from './test-support/nanohost-worker-client.fixture.js';
import type { ControlVaultMainInputMap } from './vault-native-codecs.js';

// Retains the A10/A11 storage-owner observations (actual writer synchronous=FULL and Core SQL count).
const workerProbes = vi.hoisted(() => ({
  coreRead: undefined as { path: string; reads: Int32Array } | undefined,
  writerSync: undefined as { path: string; values: Int32Array } | undefined,
}));

vi.mock('node:worker_threads', async (load) => {
  const actual = await load<typeof import('node:worker_threads')>();
  return {
    ...actual,
    Worker: class ObservedWorker extends actual.Worker {
      constructor(filename: string | URL, options?: import('node:worker_threads').WorkerOptions) {
        if (
          (workerProbes.coreRead !== undefined || workerProbes.writerSync !== undefined) &&
          typeof options?.workerData?.hostIndex === 'number'
        ) {
          const entry = options?.eval
            ? String(filename)
            : `import(${JSON.stringify(String(filename))});`;
          const prelude = `
            const {workerData} = require('node:worker_threads');
            const Database = require(workerData.databaseModule);
            if (workerData.coreReadProbe) {
              const prepare = Database.prototype.prepare;
              Database.prototype.prepare = function(sql) {
                if (this.name === workerData.coreReadProbe.path && /^\\s*(?:SELECT|WITH)\\b/i.test(sql)) {
                  Atomics.add(workerData.coreReadProbe.reads, 0, 1);
                }
                return prepare.call(this, sql);
              };
            }
            if (workerData.writerSyncProbe) {
              const exec = Database.prototype.exec;
              Database.prototype.exec = function(sql) {
                const result = exec.call(this, sql);
                if (/^COMMIT$/i.test(sql) && this.name === workerData.writerSyncProbe.path) {
                  let synchronous = -1;
                  try { synchronous = Number(this.pragma('synchronous', { simple: true })); } catch {}
                  Atomics.store(workerData.writerSyncProbe.values, 0, synchronous);
                }
                return result;
              };
            }
          `;
          super(prelude + entry, {
            ...options,
            eval: true,
            workerData: {
              ...options.workerData,
              databaseModule: createRequire(import.meta.url).resolve('better-sqlite3'),
              coreReadProbe: workerProbes.coreRead,
              writerSyncProbe: workerProbes.writerSync,
            },
          });
          return;
        }
        super(filename, options);
      }
    },
  };
});

interface ServingProjection {
  readonly target: ReturnType<NanoHostCoreReads['readTarget']>;
  readonly absentAttempt: ReturnType<NanoHostCoreReads['readBackendSession']>;
  readonly absentPackage: ReturnType<NanoHostCoreReads['readBackendSession']>;
  readonly resident: ReturnType<NanoHostCoreReads['readResident']>;
  readonly absentResident: ReturnType<NanoHostCoreReads['readResident']>;
  readonly firstPage: ReturnType<NanoHostCoreReads['listDrainingResidents']>;
  readonly nextPage: ReturnType<NanoHostCoreReads['listDrainingResidents']>;
}

import {
  inspectNanoHostRuntimeTargetTransition,
  prepareNanoHostRuntimeTargetTransition,
  readNanoHostEpochInvalidation,
  readPendingNanoHostEpochRetirement,
} from './nanohost-epoch-invalidation-native.js';
import { nanoHostStoreDescriptor } from './nanohost-store-descriptor.js';
import { transitionAdmittedNanoHostRuntimeTarget } from './nanohost-transport-owner.js';
import type { StorageResult } from './storage-owner.js';
import { ControlWorkerImageInputSchema } from './worker-image-codecs.js';
import { nativeProductScope } from './workspace-file-records.js';

it('commits local Harness and image tuples without admitting mixed Core operations', async () => {
  const timestamp = '2026-11-21T00:00:00.000Z';
  const targetId = 'target-native';
  const physicalEpoch = 'hepoch_019af584-ffff-7abc-8123-456789abcdef';
  const imageDigest = `sha256:${'a'.repeat(64)}`;
  const harnessInstanceId = 'harness-native';
  const harnessHandleId = 'binding-native';
  const inputs = [
    {
      kind: 'runtime.create',
      adapterId: 'codex',
      adapterVersion: 'fixture',
      harnessBindingRef: 'harness-binding',
      harnessCompatibilityKey: 'b'.repeat(64),
      harnessInstanceId,
      imageDigest,
      originPhysicalEpoch: physicalEpoch,
      runtimeTargetId: targetId,
      sandboxBindingRef: 'sandbox-binding',
      sandboxCompatibilityKey: 'c'.repeat(64),
      sandboxIntegrationBindingRef: 'sandbox-integration',
      sandboxRuntimeId: 'sandbox-runtime',
      timestamp,
    },
    {
      kind: 'session-binding.open',
      bindingCompatibilityKey: 'd'.repeat(64),
      launchId: 'session-native',
      harnessHandleId,
      effectiveSetupGeneration: 1,
      harnessInstanceId,
      threadId: 'thread-native',
      timestamp,
      workspaceId: 'workspace-native',
    },
  ].map((input) => ControlHarnessLifecycleInputSchema.nanoHostLocal.parse(input));
  const restore = { kind: 'sandbox.restore-admission', sandboxRuntimeId: 'sandbox-runtime' };
  expect(ControlHarnessLifecycleInputSchema.safeParse(restore).success).toBe(true);
  expect(ControlHarnessLifecycleInputSchema.nanoHostLocal.safeParse(restore).success).toBe(false);
  const image = {
    authoredArtifactId: 'ar_00000000-0000-7ce7-b2d8-9d02176fb5b5',
    authoredArtifactVersion: 1,
    authoredContentDigest: `sha256:${'b'.repeat(64)}`,
    inputDigest: `sha256:${'c'.repeat(64)}`,
    outcome: { kind: 'success', imageDigest },
  };
  const buildRequestId = '1'.repeat(64);
  const acquisitionRequestId = '2'.repeat(64);
  const build = ControlWorkerImageInputSchema.parse({
    kind: 'settlement',
    value: { ...image, operation: 'image.build', requestId: buildRequestId },
  });
  const acquisition = ControlWorkerImageInputSchema.parse({
    kind: 'settlement',
    value: { ...image, operation: 'image.acquire', requestId: acquisitionRequestId },
  });

  const root = mkdtempSync(join(tmpdir(), 'openkit-nanohost-serving-local-'));
  const path = join(root, 'state.sqlite');
  try {
    const sqlite = new Database(path);
    try {
      migrate(drizzle(sqlite), {
        migrationsFolder: fileURLToPath(
          new URL('../../drizzle/extensions/nanohost/', import.meta.url)
        ),
      });
      sandboxFixture(path)('readyTarget', {
        allocation: {
          deploymentId: 'deployment-native',
          identityId: 'identity-native',
          observedAt: timestamp,
          targetId,
        },
        physicalEpoch,
        receiptStoreId: TEST_CREATE_RECEIPT_STORE_ID,
      });
      setTestNanoHostSandboxSlots(sqlite, targetId, 3);
      const setup = inputs[0] as Extract<(typeof inputs)[number], { kind: 'runtime.create' }>;
      sandboxFixture(path)(
        'harnesses',
        ['', '-later', '-accepting'].map((suffix) => ({
          ...setup,
          maxActiveTurns: setup.maxActiveTurns ?? 1,
          harnessBindingRef: setup.harnessBindingRef + suffix,
          harnessInstanceId: setup.harnessInstanceId + suffix,
          sandboxBindingRef: setup.sandboxBindingRef + suffix,
          sandboxIntegrationBindingRef: setup.sandboxIntegrationBindingRef + suffix,
          sandboxRuntimeId: setup.sandboxRuntimeId + suffix,
        }))
      );
    } finally {
      sqlite.close();
    }
    const worker = new Worker(
      `
      const assert = require('node:assert/strict');
      const { workerData } = require('node:worker_threads');
      (async () => {
        const { applyControlHarnessLifecycle } = await import(workerData.handler);
        const { applyControlBackendSession } = await import(workerData.backendHandler);
        const { applyControlWorkerImage } = await import(workerData.imageHandler);
        const sqlite = new (require(workerData.sqlite))(workerData.path, { fileMustExist: true });
        try {
          sqlite.pragma('foreign_keys = ON');
          sqlite.pragma('synchronous = FULL');
          const owner = { sqlite };
          const applyHarness = input => sqlite.transaction(() =>
            applyControlHarnessLifecycle(owner, input)
          ).immediate();
          for (const input of workerData.inputs) assert.equal(applyHarness(input), null);
          assert.throws(() => applyHarness(workerData.restore), /transition precondition failed/);
          assert.throws(() => sqlite.transaction(() => applyControlBackendSession(owner, {
            kind: 'transition', attemptId: 'fixture-attempt', fromState: 'materializing', toState: 'launching',
          })).immediate(), /transition precondition failed/);
          const setup = workerData.inputs[0];
          for (const suffix of ['-later', '-accepting']) {
            assert.equal(applyHarness({
              ...setup,
              harnessBindingRef: setup.harnessBindingRef + suffix,
              harnessInstanceId: setup.harnessInstanceId + suffix,
              sandboxBindingRef: setup.sandboxBindingRef + suffix,
              sandboxIntegrationBindingRef: setup.sandboxIntegrationBindingRef + suffix,
              sandboxRuntimeId: setup.sandboxRuntimeId + suffix,
            }), null);
          }
          sqlite.transaction(() => {
            sqlite.prepare(
              "UPDATE sandbox_runtime_records SET drain_state='draining' WHERE sandbox_binding_ref IN (?, ?)"
            ).run(setup.sandboxBindingRef, setup.sandboxBindingRef + '-later');
          }).immediate();
          const applyImage = input => sqlite.transaction(() =>
            applyControlWorkerImage(owner, input)
          ).immediate();
          assert.equal(applyImage(workerData.build), null);
          assert.equal(applyImage(workerData.build), null);
          assert.throws(() => applyImage(workerData.acquisition), /transition precondition failed/);
          const { parentPort } = require('node:worker_threads');
          const { createNanoHostCoreReads } = await import(workerData.reads);
          const observations = createNanoHostCoreReads(sqlite);
          parentPort.postMessage({
            target: observations.readTarget(workerData.targetId),
            absentAttempt: observations.readBackendSession({ attemptId: 'absent-attempt' }),
            absentPackage: observations.readBackendSession({ packageSnapshotId: 'absent-package' }),
            resident: observations.readResident(workerData.residentBinding),
            absentResident: observations.readResident('absent-binding'),
            firstPage: observations.listDrainingResidents(null, 1),
            nextPage: observations.listDrainingResidents(workerData.residentBinding, 1),
          });
        } finally {
          sqlite.close();
        }
      })().catch(error => { process.nextTick(() => { throw error; }); });
      `,
      {
        eval: true,
        workerData: {
          acquisition,
          backendHandler: new URL(
            '../../dist/storage/worker-backend-session-native.js',
            import.meta.url
          ).href,
          build,
          handler: new URL('../../dist/storage/harness-lifecycle-native.js', import.meta.url).href,
          imageHandler: new URL('../../dist/storage/worker-image-native.js', import.meta.url).href,
          reads: new URL('../../dist/storage/nanohost-core-reads.js', import.meta.url).href,
          residentBinding: 'sandbox-binding',
          targetId,
          inputs,
          path,
          restore,
          sqlite: createRequire(import.meta.url).resolve('better-sqlite3'),
        },
      }
    );
    const projected = new Promise<ServingProjection>((resolve) => {
      worker.once('message', resolve);
    });
    try {
      await new Promise<void>((resolve, reject) => {
        worker.once('error', reject);
        worker.once('exit', (code) =>
          code === 0 ? resolve() : reject(new Error(`NanoHost fixture worker exited ${code}.`))
        );
      });
    } finally {
      await worker.terminate();
    }
    const observations = await projected;

    const reader = new Database(path, { fileMustExist: true, readonly: true });
    try {
      expect(readNanoHostMeasuredHarnessIdentity({ sqlite: reader }, harnessHandleId)).toBe(
        imageDigest
      );
      expect(readWorkerImageSettlement({ sqlite: reader }, buildRequestId)?.outcome).toEqual(
        image.outcome
      );
      expect(readWorkerImageSettlement({ sqlite: reader }, acquisitionRequestId)).toBeNull();

      const ready = <Value>(value: Value) => ({ state: 'ready', value }) as const;
      expect(observations.target).toEqual(
        ready(expect.objectContaining({ targetId, physicalEpoch, ready: true }))
      );
      expect(observations.absentAttempt).toEqual(ready(null));
      expect(observations.absentPackage).toEqual(ready(null));
      expect(observations.resident).toEqual(
        ready({
          binding: 'sandbox-binding',
          refusalDrained: false,
          origin: physicalEpoch,
          target: targetId,
          drain: 'draining',
        })
      );
      expect(observations.absentResident).toEqual(ready(null));
      expect(observations.firstPage).toEqual(
        ready({
          bindings: ['sandbox-binding'],
          next: 'sandbox-binding',
        })
      );
      expect(observations.nextPage).toEqual(
        ready({
          bindings: ['sandbox-binding-later'],
          next: null,
        })
      );
      expect(() => createNanoHostCoreReads(reader)).toThrow(
        'Native journal reads require a storage worker.'
      );
      expect(reader.pragma('foreign_key_check')).toEqual([]);
    } finally {
      reader.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('uses the admitted FULL worker for Harness bindings and holds an old lifecycle across reopen', async () => {
  const root = mkdtempSync(join(tmpdir(), 'openkit-nanohost-serving-worker-'));
  const worker = getControlStoreWorkerClient();
  let coreDb: ReturnType<typeof openCoreReadDb> | undefined;
  try {
    ensureLayout(root);
    const corePath = join(root, 'server/db/core.sqlite');
    const initial = openCoreDb(root);
    try {
      applyMigrations(initial);
    } finally {
      initial.sqlite.close();
    }
    await worker.open({
      database: `core:${corePath}`,
      path: corePath,
      contentMount: nativeProductScope(root, { kind: 'server' }).contentMount,
      create: false,
      initialize: 'core',
      productOwner: { kind: 'server' },
      dataRoot: root,
    });
    coreDb = openCoreReadDb(root);
    const table = coreDb.sqlite.prepare(
      "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?"
    );
    for (const name of nanoHostStoreDescriptor.requiredTables) {
      expect(table.get(name)).toBeUndefined();
    }
    await expect(worker.provisionServerOwner(root, nanoHostStoreDescriptor)).resolves.toEqual({
      state: 'ready',
      owner: 'nanohost',
    });

    await worker.closeServerOwner(root, 'nanohost');
    const bind = async () => {
      const bound = await worker.bindNanoHostOwner(
        root,
        {
          getWorkerBackendSession,
          listNanoHostTransportTokenRecords,
          prepareNanoHostRuntimeTargetTransition,
          readNanoHostEpochInvalidation,
          inspectNanoHostRuntimeTargetTransition,
          readPendingNanoHostEpochRetirement,
        },
        { enabled: () => true },
        openServerOwnerReadConnection
      );
      if (bound.state !== 'ready')
        throw new Error(`Expected the NanoHost owner, got ${bound.reason}.`);
      return bound.value;
    };
    const owner = await bind();
    const unexpectedEpochDecision = async (): Promise<never> => {
      throw new Error('A fresh target cannot retire a predecessor.');
    };
    const nativeStorage = {
      owner,
      kernel: {
        reserveHolderIntent: unexpectedEpochDecision,
        fenceNanoHostEpoch: unexpectedEpochDecision,
        inspectNanoHostEpochFence: unexpectedEpochDecision,
      },
    };
    const target = {
      targetId: 'joined-target',
      deploymentId: 'joined-deployment',
      identityId: 'joined-identity',
      observedAt: '2026-11-21T00:00:00.000Z',
    };
    const physicalEpoch = 'hepoch_019af584-eeee-7abc-8123-456789abcdef';
    await expect(
      transitionAdmittedNanoHostRuntimeTarget(nativeStorage, {
        kind: 'allocate',
        ...target,
      })
    ).resolves.toMatchObject({ state: 'ready', value: { connectionGeneration: 1 } });
    await expect(
      transitionAdmittedNanoHostRuntimeTarget(nativeStorage, {
        kind: 'ready',
        ...target,
        connectionGeneration: 1,
        predecessorFenced: true,
        ready: true,
        freshEmpty: true,
        physicalEpoch,
        receiptStoreId: TEST_CREATE_RECEIPT_STORE_ID,
      })
    ).resolves.toMatchObject({ state: 'ready', value: { physicalEpoch, ready: true } });

    const selector = { workspaceId: 'joined-workspace', threadId: 'joined-thread' };
    const readThreadBinding = (bound: StorageResult<'nanohost', typeof owner>) => {
      const runtime = createConfiguredWorkerLifecycleRuntime({
        coreDb,
        env: {},
        nanoHostRecovery: { owner: bound },
      });
      const executor = runtime.turnExecutor as unknown as {
        readonly backend: WorkerGovernanceBackend;
      };
      return async () => executor.backend.readThreadHandleLaunch?.(selector);
    };
    const closed = readThreadBinding({
      state: 'unavailable',
      owner: 'nanohost',
      reason: 'disabled',
    });
    await expect(closed()).rejects.toMatchObject({ code: 'operation_storage_unavailable' });
    const readOriginal = readThreadBinding({ state: 'ready', value: owner });
    const harnessInstanceId = 'joined-harness';
    const imageDigest = `sha256:${'a'.repeat(64)}`;
    await reopenAdmittedTestNanoHost(coreDb);
    await createTestHarnessOnReadySandbox(coreDb, owner, {
      adapterId: 'codex',
      adapterVersion: 'fixture',
      harnessBindingRef: 'joined-harness-binding',
      harnessCompatibilityKey: 'b'.repeat(64),
      harnessInstanceId,
      imageDigest,
      originPhysicalEpoch: physicalEpoch,
      runtimeTargetId: target.targetId,
      sandboxBindingRef: 'joined-sandbox-binding',
      sandboxCompatibilityKey: 'c'.repeat(64),
      sandboxIntegrationBindingRef: 'joined-sandbox-integration',
      sandboxRuntimeId: 'joined-sandbox',
      timestamp: target.observedAt,
    });
    expect(await readOriginal()).toBeNull();
    const binding = {
      ...selector,
      bindingCompatibilityKey: 'd'.repeat(64),
      launchId: 'joined-session',
      harnessHandleId: 'joined-session-binding',
      effectiveSetupGeneration: 1,
      harnessInstanceId,
      timestamp: target.observedAt,
    };
    await openNanoHostHarnessHandle(owner, binding);
    expect(await readOriginal()).toEqual({ launchId: binding.launchId });
    await worker.closeServerOwner(root, 'nanohost');
    await expect(readOriginal()).rejects.toMatchObject({
      code: 'operation_storage_unavailable',
      status: 503,
    });
    await expect(openNanoHostHarnessHandle(owner, binding)).rejects.toMatchObject({
      commit: 'not-committed',
    });
    const reopened = await bind();
    expect(await readThreadBinding({ state: 'ready', value: reopened })()).toEqual({
      launchId: binding.launchId,
    });
    await expect(readOriginal()).rejects.toMatchObject({
      code: 'operation_storage_unavailable',
    });
  } finally {
    coreDb?.sqlite.close();
    await shutdownControlStoreWorkerClient();
    rmSync(root, { recursive: true, force: true });
  }
});

function expectNanoHostTablesAbsent(path: string, ...tables: string[]) {
  const sqlite = new Database(path, { readonly: true, fileMustExist: true });
  try {
    const table = sqlite.prepare(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name = ?"
    );
    for (const name of tables) {
      if (table.pluck().get(name) === undefined) continue;
      if (!/^[A-Za-z_]+$/.test(name)) throw new Error(`Unexpected table name: ${name}`);
      expect(sqlite.prepare(`SELECT COUNT(*) FROM "${name}"`).pluck().get(), name).toBe(0);
    }
  } finally {
    sqlite.close();
  }
}

it('holds the original Core Login observation before the Native binding read', async () => {
  const f = await nanoHostWorkerFixture();
  await f.writer.closeServerOwner(f.root, 'nanohost');
  await f.writer.close(f.coreKey);
  const core = openCoreDb(f.root);
  onTestFinished(() => {
    if (core.sqlite.open) core.sqlite.close();
  });
  const runtimeBinding = 'original-runtime-binding';
  const now = nanoHostTarget.observedAt;
  const observation = {
    context: {
      workspaceId: DEMO_WORKSPACE_ID,
      threadId: DEMO_THREAD_ID,
      launchId: allocateEntityId('launch'),
      harnessHandleId: runtimeBinding,
      packageSnapshotId: 'original-package',
      turnId: allocateEntityId('tu'),
      leaseId: allocateEntityId('attempt'),
      turnSequence: 0,
      runtimeTargetId: nanoHostTarget.targetId,
      physicalEpoch: 'hepoch_019af584-0000-7abc-8123-456789abcdef',
      connectionGeneration: 1,
    },
    referenceId: allocateEntityId('vault'),
    grantId: 'original-grant',
    planId: 'original-plan',
    receiptId: 'original-receipt',
    materialGeneration: 1,
    accountId: 'original-test-account',
    now,
    observations: {
      state: 'unknown',
      windows: [],
      source: 'native-read',
      observedAt: now,
      bindingId: runtimeBinding,
      materialGeneration: 1,
    },
  } satisfies ControlVaultMainInputMap['reference-login-observe'];
  await expect(f.writer.vault(core, 'reference-login-observe', observation)).rejects.toMatchObject({
    code: 'owner-recovery-required',
    commit: 'not-committed',
  });
  await expect(
    f.writer.vault(core, 'reference-login-observe', {
      ...observation,
      // @ts-expect-error The public Vault input accepts only the observed ISO clock value.
      now: () => now,
    })
  ).rejects.toMatchObject({ code: 'invalid-request', commit: 'not-committed' });
});

it('places rejected Worker evidence only on the admitted Native owner and holds retired openings', async () => {
  const f = await nanoHostWorkerFixture();
  const row = {
    rejectionId: randomUUID(),
    workspaceId: allocateEntityId('ws'),
    threadId: allocateEntityId('th'),
    turnId: allocateEntityId('tu'),
    launchId: allocateEntityId('launch'),
    packageSnapshotId: 'original-package',
    requestId: null,
    route: '/worker/heartbeat',
    operation: 'heartbeat',
    errorCode: 'worker_control_lease_not_live',
    httpStatus: 403,
    message: 'The original lease is closed.',
    rejectedAt: nanoHostTarget.observedAt,
  };
  await expect(f.writer.runtimeTarget(f.coreKey, nanoHostTarget)).rejects.toMatchObject({
    code: 'owner-recovery-required',
    commit: 'not-committed',
  });
  await expect(
    f.writer.executionAttempt(f.coreKey, {
      kind: 'native-reconnect-arm',
      attemptId: allocateEntityId('attempt'),
      classifiedAt: nanoHostTarget.observedAt,
      expectedRecoveryDeadline: null,
    })
  ).rejects.toMatchObject({
    code: 'owner-recovery-required',
    commit: 'not-committed',
  });
  await expect(f.writer.workerControlEvidence(f.coreKey, row)).resolves.toBeUndefined();
  const rejectedEvidence = await f.owner.readSnapshot('nanohost.rejected-evidence', [
    row.workspaceId,
  ]);
  expect(
    rejectedEvidence.state === 'ready'
      ? { state: 'ready', value: rejectedEvidence.value.map((entry) => entry.rejectionId) }
      : rejectedEvidence
  ).toEqual({ state: 'ready', value: [row.rejectionId] });
  expect(readNanoHostRejectedEvidenceIds(f.path)).toEqual([row.rejectionId]);
  expectNanoHostTablesAbsent(f.corePath, 'worker_control_rejected_evidence');
  await f.writer.closeServerOwner(f.root, 'nanohost');
  await expect(f.writer.workerControlEvidence(f.coreKey, row)).rejects.toMatchObject({
    code: 'owner-recovery-required',
    commit: 'not-committed',
  });
});

it('refuses a direct storage reservation in the worker even with a contributor', async () => {
  const f = await nanoHostWorkerFixture();
  const workspaceId = allocateEntityId('ws');
  const storage = {
    kind: 'create-and-reserve' as const,
    now: nanoHostTarget.observedAt,
    expectedRevision: 1,
    layout: {
      family: 'openkit-worker',
      version: '1',
      uid: 1000,
      gid: 1000,
      workingDirectory: '/tmp/openkit-bootstrap',
      platform: { architecture: 'amd64', os: 'linux' },
      targets: [{ target: '/workspace' }, { target: '/sandbox' }],
    },
    purpose: 'work' as const,
    responsibleUserId: FIXTURE_LOCAL_USER_ID,
    storageRef: 'storage-original',
    sandboxBindingRef: 'sandbox-binding-original',
    sandboxAllocation: {
      sandboxRuntimeId: allocateEntityId('sbxi'),
      sandboxBindingRef: 'sandbox-binding-original',
      sandboxIntegrationBindingRef: 'sandbox-integration',
      sandboxCompatibilityKey: 'c'.repeat(64),
      originPhysicalEpoch: nanoHostReady.physicalEpoch,
      imageDigest: `sha256:${'f'.repeat(64)}`,
      createRequestId: 'sandbox-original-create',
      allocDeadlineAt: '2026-11-21T00:05:00.000Z',
      maxActiveTurns: 1,
    },
    threadId: 'thread-original',
    workspaceId,
    launchId: 'session-original',
    runtimeTargetId: nanoHostTarget.targetId,
    deploymentId: nanoHostTarget.deploymentId,
  };
  const contributor = prepareWorkerStorageContributor(
    { storageRef: storage.storageRef, workspaceId, contributors: [] },
    { ...storage, authorizeContributor: () => true },
    storage.now,
    1
  );

  const snapshot = async () => {
    const available = await f.owner.readSnapshot('nanohost.available', []);
    if (available.state !== 'ready') return available;
    return { state: 'ready' as const, value: readNanoHostStorageAndSandboxRows(f.path) };
  };
  const empty = { state: 'ready', value: { storage: [], sandbox: [] } };
  await expect(snapshot()).resolves.toEqual(empty);
  for (const authorizedContributorRefs of [[], [contributor.contributorRef]]) {
    await expectServingRefusal(f, () =>
      f.owner.workerStorageBinding({ ...storage, authorizedContributorRefs })
    );
    await expect(snapshot()).resolves.toEqual(empty);
  }
});

it.each(['workspace_id', 'launch_id', 'package_snapshot_id'] as const)(
  'refuses a handoff with empty %s in the worker',
  async (field) => {
    const workspaceId = allocateEntityId('ws');
    const f = await nanoHostWorkerFixture(undefined, (path) => {
      const sqlite = new Database(path, { fileMustExist: true });
      try {
        sqlite
          .prepare(`INSERT INTO worker_backend_sessions
          (attempt_id, workspace_id, thread_id, turn_id, launch_id, package_snapshot_id,
            backend_kind, deployment_id, backend_session_id, staging_directory_ref,
            workspace_handoff_state, state, created_at, updated_at, runtime_target_id,
            origin_physical_epoch, backend_lineage_json, sandbox_binding_ref)
          VALUES (?, ?, 'thread-original', 'turn-original', 'session-original', 'package-original',
            'nanohost', ?, ?, 'staging-original', 'pending',
            'materializing', ?, ?, ?, ?, ?, 'sandbox-binding-original')`)
          .run(
            'attempt-original',
            workspaceId,
            nanoHostTarget.deploymentId,
            allocateEntityId('sbxi'),
            nanoHostTarget.observedAt,
            nanoHostTarget.observedAt,
            nanoHostTarget.targetId,
            nanoHostReady.physicalEpoch,
            JSON.stringify({ imageRef: 'fixture-image' })
          );
        expect(
          sqlite
            .prepare(`UPDATE worker_backend_sessions SET ${field}='' WHERE attempt_id=?`)
            .run('attempt-original').changes
        ).toBe(1);
      } finally {
        sqlite.close();
      }
    });

    const session = async () => {
      const available = await f.owner.readSnapshot('nanohost.available', []);
      if (available.state !== 'ready') return available;
      return {
        state: 'ready' as const,
        value: readNanoHostRawBackendSession(f.path, 'attempt-original'),
      };
    };
    const before = await session();
    expect(before).toMatchObject({
      state: 'ready',
      value: { [field]: '', workspace_handoff_state: 'pending' },
    });
    await expectServingRefusal(f, () =>
      f.owner.backendSession({ kind: 'handoff', attemptId: 'attempt-original' })
    );
    await expect(session()).resolves.toEqual(before);
  }
);

it('holds mixed Core Harness, backend and storage mutations before their physical SQL', async () => {
  const coreReads = new Int32Array(new SharedArrayBuffer(4));
  const attemptId = allocateEntityId('attempt');
  // Install the Core SQL probe for the root that nanoHostWorkerFixture opens.
  let activeCorePath = '';
  const probeProxy = {
    get path() {
      return activeCorePath;
    },
    reads: coreReads,
  };
  onTestFinished(() => {
    workerProbes.coreRead = undefined;
  });
  // A complete Native handoff still cannot authorize launch through the direct Core path.
  const f = await nanoHostWorkerFixture(undefined, (path) => {
    const sqlite = new Database(path, { fileMustExist: true });
    try {
      sqlite
        .prepare(`INSERT INTO worker_backend_sessions
          (attempt_id, workspace_id, thread_id, turn_id, launch_id, package_snapshot_id,
           backend_kind, deployment_id, backend_session_id, staging_directory_ref,
           workspace_handoff_state, state, created_at, updated_at, runtime_target_id,
           origin_physical_epoch, backend_lineage_json, sandbox_binding_ref)
          VALUES (?, ?, ?, ?, ?, 'original-package', 'openshell', ?, 'original-backend',
                  'original-staging', 'complete', 'materialized', ?, ?, ?, ?, ?, 'original-binding')`)
        .run(
          attemptId,
          allocateEntityId('ws'),
          allocateEntityId('th'),
          allocateEntityId('tu'),
          allocateEntityId('launch'),
          nanoHostTarget.deploymentId,
          nanoHostTarget.observedAt,
          nanoHostTarget.observedAt,
          nanoHostTarget.targetId,
          nanoHostReady.physicalEpoch,
          JSON.stringify({ imageRef: 'original-image' })
        );
    } finally {
      sqlite.close();
    }
  });
  // Rebind on a fresh worker host with the Core SQL probe armed against f.corePath.
  activeCorePath = f.corePath;
  workerProbes.coreRead = { path: probeProxy.path, reads: coreReads };
  await shutdownControlStoreWorkerClient();
  const writer = getControlStoreWorkerClient();
  const scope = nativeProductScope(f.root, { kind: 'server' });
  await writer.open({
    database: f.coreKey,
    path: f.corePath,
    create: false,
    initialize: 'core',
    productOwner: scope.owner,
    contentMount: scope.contentMount,
    dataRoot: f.root,
  });
  const bound = await writer.bindNanoHostOwner(
    f.root,
    {
      getWorkerBackendSession,
      hasQueuedNanoHostHarnessOperation: () => false,
      isEnrollmentAdministrator: true as const,
      listNanoHostTransportTokenRecords,
      prepareNanoHostRuntimeTargetTransition,
      readClosedNanoHostEpochCoverage: () => null,
      readNanoHostEpochInvalidation,
      inspectNanoHostRuntimeTargetTransition,
      readPendingNanoHostEpochRetirement,
    },
    f.serving
  );
  if (bound.state !== 'ready') throw new Error('Expected NanoHost owner to rebind.');
  const refusal = { code: 'owner-recovery-required', commit: 'not-committed' };
  await expect(
    writer.harnessLifecycle(f.coreKey, {
      kind: 'sandbox.restore-admission',
      sandboxRuntimeId: 'original-sandbox',
    })
  ).rejects.toMatchObject(refusal);
  await expect(
    writer.harnessLifecycle(f.coreKey, {
      kind: 'operation.dispatch',
      sandboxIntegrationBindingRef: 'original-integration',
    })
  ).rejects.toMatchObject(refusal);
  const beforeLaunch = Atomics.load(coreReads, 0);
  await expect(
    writer.backendSession(f.coreKey, {
      kind: 'launching',
      attemptId,
    })
  ).rejects.toMatchObject(refusal);
  expect(Atomics.load(coreReads, 0) - beforeLaunch).toBe(0);
  await expect(
    writer.workerStorageBinding(f.coreKey, {
      kind: 'purge-pending',
      storageRef: 'original-storage',
      expectedRevision: 1,
      schedulerRows: [],
    })
  ).rejects.toMatchObject(refusal);
  expectNanoHostTablesAbsent(
    f.corePath,
    'harness_instance_records',
    'worker_backend_sessions',
    'worker_storage_bindings'
  );
});

it('refuses direct settlement in the worker and publishes only the admitted image environment', async () => {
  const image = {
    kind: 'settlement',
    value: {
      requestId: 'e'.repeat(64),
      operation: 'image.build',
      authoredArtifactId: allocateEntityId('ar'),
      authoredArtifactVersion: 1,
      authoredContentDigest: `sha256:${'c'.repeat(64)}`,
      inputDigest: `sha256:${'d'.repeat(64)}`,
      outcome: { kind: 'success', imageDigest: `sha256:${'f'.repeat(64)}` },
    },
  } as const;
  const activation = {
    kind: 'environment',
    candidate: {
      authoredArtifactId: image.value.authoredArtifactId,
      authoredArtifactVersion: image.value.authoredArtifactVersion,
      authoredContentDigest: image.value.authoredContentDigest,
      inputDigest: image.value.inputDigest,
    },
    environment: {
      imageDigest: image.value.outcome.imageDigest,
      defaultsDigest: `sha256:${createHash('sha256').update('{}').digest('hex')}`,
      values: {},
    },
  } as const;
  const syncValues = new Int32Array(new SharedArrayBuffer(4));
  Atomics.store(syncValues, 0, -1);
  let enabled = true;
  const f = await nanoHostWorkerFixture({ enabled: () => enabled });
  workerProbes.writerSync = { path: f.path, values: syncValues };
  onTestFinished(() => {
    workerProbes.writerSync = undefined;
  });
  await shutdownControlStoreWorkerClient();
  const writer = getControlStoreWorkerClient();
  const serverScope = nativeProductScope(f.root, { kind: 'server' });
  await writer.open({
    database: f.coreKey,
    path: f.corePath,
    create: false,
    initialize: 'core',
    productOwner: serverScope.owner,
    contentMount: serverScope.contentMount,
    dataRoot: f.root,
  });
  const core = openCoreDb(f.root);
  onTestFinished(() => {
    if (core.sqlite.open) core.sqlite.close();
  });
  const nativeStorage = await prepareNanoHostOwner(core, { enabled: () => enabled });
  if (nativeStorage.state !== 'ready') {
    throw new Error(`Expected admitted NanoHost storage: ${nativeStorage.reason}`);
  }
  const owner = nativeStorage.value.owner;
  const precondition = { code: 'precondition', commit: 'not-committed' };
  await expect(
    Reflect.apply(owner.harnessLifecycle, undefined, [
      { kind: 'sandbox.restore-admission', sandboxRuntimeId: 'sandbox-original' },
    ])
  ).rejects.toMatchObject(precondition);
  await expect(
    Reflect.apply(owner.workerStorageBinding, undefined, [
      {
        kind: 'purge-pending',
        storageRef: 'storage-original',
        expectedRevision: 1,
        schedulerRows: [],
      },
    ])
  ).rejects.toMatchObject(precondition);
  await expect(
    Reflect.apply(owner.workerImage, undefined, [
      {
        ...image,
        value: { ...image.value, operation: 'image.acquire' },
      },
    ])
  ).rejects.toMatchObject(precondition);

  await expectServingRefusal(f, () => owner.workerImage(image));
  await expect(owner.readSnapshot('nanohost.available', [])).resolves.toEqual({
    state: 'ready',
    value: true,
  });
  expect(readNanoHostImageSettlements(f.path)).toEqual([]);
  const allocation = await prepareNanoHostTarget(owner, nanoHostTarget);
  await expect(
    owner.transitionRuntimeTarget(nanoHostUnknownKernel, allocation)
  ).resolves.toMatchObject({ state: 'ready' });
  const ready = await prepareNanoHostTarget(owner, nanoHostReady);
  await expect(owner.transitionRuntimeTarget(nanoHostUnknownKernel, ready)).resolves.toMatchObject({
    state: 'ready',
  });

  const { deploymentId, identityId, targetId, connectionGeneration, physicalEpoch } = nanoHostReady;
  const { requestId, operation, outcome } = image.value;
  const dockerfileBody = Buffer.from('FROM scratch\n');
  const spec = {
    operation: 'build' as const,
    contextRef: 'fixture-context',
    contextDigest: `sha256:${'1'.repeat(64)}`,
    dockerfileDigest: `sha256:${createHash('sha256').update(dockerfileBody).digest('hex')}`,
    dockerfileByteLength: dockerfileBody.byteLength,
    arguments: {},
    argumentsDigest: `sha256:${createHash('sha256').update('{}').digest('hex')}`,
    egress: [],
    layerLimit: 16,
    outputLimitBytes: 1_048_576,
    timeLimitSeconds: 60,
  };
  const readiness = {
    connectionId: randomUUID(),
    deploymentId,
    identityId,
    targetId,
    connectionGeneration,
    physicalEpoch,
    receiptStoreId: nanoHostReady.receiptStoreId,
  };
  nativeStorage.value.publicationBarrier?.registerActiveConnection(readiness);
  const peer = {};
  const exchange = createNanoHostObjectExchange({
    requireExchangeReadiness: () => readiness,
    readCurrentReadiness: () => readiness,
    readFallbackTargetId: () => targetId,
    readNativeStorage: () => nativeStorage.value,
    readCoreDb: () => core,
    onHealthySync: () => {},
    readSettledPreparedImage: async () => null,
    settlePreparedImage: async () => {
      throw new Error('defer Native settlement until worker gate is armed');
    },
    createNotEnqueuedError: (_op, _id, message) => new Error(message),
    now: () => nanoHostReady.observedAt,
  });
  const admitted = await exchange.admitImageObject({
    objectId: requestId,
    operation,
    targetId,
    dockerfileBody,
    spec,
    settlementMeta: {
      operation,
      authoredArtifactId: activation.candidate.authoredArtifactId,
      authoredArtifactVersion: activation.candidate.authoredArtifactVersion,
      authoredContentDigest: activation.candidate.authoredContentDigest,
      inputDigest: activation.candidate.inputDigest,
    },
  });
  const syncBody = (seq: number, appliedRevision: number, objects: readonly unknown[]) =>
    Buffer.from(
      JSON.stringify(
        HostObjectInventorySchema.parse({
          schemaVersion: 1,
          session: {
            physicalEpoch,
            connectionGeneration,
            receiptStoreId: nanoHostReady.receiptStoreId,
          },
          seq,
          appliedRevision,
          health: { status: 'healthy', ownerReviewLagMs: 0 },
          objects,
        })
      )
    );
  const emitted = await exchange.exchange(peer, syncBody(1, 0, []));
  expect(emitted.revision).toBe(admitted.revision);
  await expect(
    exchange.exchange(
      peer,
      syncBody(2, emitted.revision, [
        {
          id: requestId,
          kind: 'image',
          phase: 'succeeded',
          attempt: 1,
          result: { digest: outcome.imageDigest },
        },
      ])
    )
  ).rejects.toThrow('defer Native settlement until worker gate is armed');

  const seams = getCoreWriteTestSeams();
  const acknowledged = vi.fn();
  const readImage = async () => {
    const available = await owner.readSnapshot('nanohost.available', []);
    if (available.state !== 'ready') return available;
    return {
      state: 'ready' as const,
      value: readNanoHostImageSettlementDigestRow(f.path, requestId),
    };
  };
  const firstPause = seams.pauseWorkerAt('after-commit-before-reply', {
    databaseKey: f.database,
    operation: 'nanohost-owner',
  });
  onTestFinished(() => firstPause.disarm());
  Atomics.store(syncValues, 0, -1);
  const imageWrite = owner.settlePreparedImage({
    settlement: image.value,
    target: { deploymentId, identityId, targetId, connectionGeneration, physicalEpoch },
  });
  const published = imageWrite.then(acknowledged);
  try {
    await Promise.race([firstPause.reached, published]);
    expect(Atomics.load(syncValues, 0)).toBe(2);
    expect(acknowledged).not.toHaveBeenCalled();
    await expect(readImage()).resolves.toEqual({
      state: 'ready',
      value: { image_digest: outcome.imageDigest, native_environment_json: null },
    });
  } finally {
    firstPause.release();
    firstPause.disarm();
  }
  await expect(imageWrite).resolves.toBeUndefined();
  await expect(owner.readSnapshot('nanohost.available', [])).resolves.toEqual({
    state: 'ready',
    value: true,
  });
  expect(readNanoHostImageSettlementDigestRow(f.path, image.value.requestId)?.image_digest).toBe(
    image.value.outcome.imageDigest
  );

  const secondPause = seams.pauseWorkerAt('after-commit-before-reply', {
    databaseKey: f.database,
    operation: 'nanohost-owner',
  });
  onTestFinished(() => secondPause.disarm());
  Atomics.store(syncValues, 0, -1);
  const activating = owner.workerImage(activation);
  const activated = activating.then(acknowledged);
  try {
    await Promise.race([secondPause.reached, activated]);
    await expect(owner.readRuntimeTarget(nanoHostTarget.targetId)).resolves.toMatchObject({
      state: 'ready',
      value: { ready: true, physicalEpoch: nanoHostReady.physicalEpoch, connectionGeneration: 1 },
    });
    expect(Atomics.load(syncValues, 0)).toBe(2);
    expect(acknowledged).toHaveBeenCalledTimes(1);
    await expect(readImage()).resolves.toEqual({
      state: 'ready',
      value: {
        image_digest: outcome.imageDigest,
        native_environment_json: JSON.stringify(activation.environment),
      },
    });
  } finally {
    secondPause.release();
    secondPause.disarm();
  }
  await expect(activating).resolves.toBeUndefined();
  expect(acknowledged).toHaveBeenCalledTimes(2);
  const post = Worker.prototype.postMessage;
  let availableSnapshotPosts = 0;
  const observeReadPosts = vi.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (
    this: NativeWorker,
    frame,
    transferList
  ) {
    if (
      frame &&
      typeof frame === 'object' &&
      'kind' in frame &&
      frame.kind === 'read-snapshot' &&
      'request' in frame &&
      frame.request &&
      typeof frame.request === 'object' &&
      'queryName' in frame.request &&
      frame.request.queryName === 'nanohost.available'
    ) {
      availableSnapshotPosts += 1;
    }
    return post.call(this, frame, transferList);
  });
  try {
    await expect(owner.readSnapshot('nanohost.available', [])).resolves.toEqual({
      state: 'ready',
      value: true,
    });
    expect(availableSnapshotPosts).toBe(1);
    availableSnapshotPosts = 0;
    enabled = false;
    await expect(owner.readSnapshot('nanohost.available', [])).resolves.toEqual({
      state: 'unavailable',
      owner: 'nanohost',
      reason: 'disabled',
    });
    expect(availableSnapshotPosts).toBe(0);
  } finally {
    observeReadPosts.mockRestore();
  }
  await expect(owner.workerImage(image)).rejects.toMatchObject({
    code: 'unavailable',
    commit: 'not-committed',
  });
  expectNanoHostTablesAbsent(f.corePath, 'worker_image_settlements', 'worker_backend_sessions');
});
