// openkit-test-platform: posix
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { expect, it } from 'vitest';
import { listNanoHostTransportTokenRecords } from '../auth/nanohost-transport-token-store.js';
import {
  createSchedulerExecutionAttempt,
  requireSchedulerExecutionAttempt,
} from '../runtime/execution-attempt-records.js';
import {
  createNanoHostHarnessRuntime,
  openNanoHostAgentSessionBinding,
} from '../runtime/nanohost-harness.js';
import { readNanoHostMeasuredHarnessIdentity } from '../runtime/nanohost-harness-records.js';
import {
  allocateNanoHostRuntimeTargetConnectionGeneration,
  type NanoHostRuntimeTargetRecord,
  upsertNanoHostRuntimeTarget,
} from '../runtime/nanohost-runtime-target-records.js';
import { createConfiguredWorkerLifecycleRuntime } from '../runtime/turn-executor-factory.js';
import { getWorkerBackendSession } from '../runtime/worker-backend-session-records.js';
import type { WorkerGovernanceBackend } from '../runtime/worker-governance-backend.js';
import { readWorkerImageSettlement } from '../runtime/worker-image-settlements-records.js';
import { activateWorkerStorageAttachment as activateLocalStorage } from '../runtime/worker-storage-binding-records.js';
import {
  type AdmittedWorkerStorageAttachment,
  activateWorkerStorageAttachment,
  createAndReserveWorkerStorageAttachment,
  getWorkerStorageBinding,
  getWorkerStoragePlacement,
  type WorkerStorageBinding,
  type WorkerStoragePlacementRecord,
} from '../runtime/worker-storage-bindings.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { reserveTestNanoHostSandbox } from '../test-support/nanohost-owner.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import { openTestNativeWorkspace } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../workspace-membership.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import { readCoreImageEpochHolds } from './core-journal-native.js';
import { openCoreDb, openCoreReadDb, openWorkspaceDb } from './db.js';
import { ensureLayout } from './fs-layout.js';
import { ControlHarnessLifecycleInputSchema } from './harness-lifecycle-codecs.js';
import { applyScopedMigrations } from './migrate.js';
import { createNanoHostCoreReads } from './nanohost-core-reads.js';
import {
  inspectNanoHostRuntimeTargetTransition,
  prepareNanoHostRuntimeTargetTransition,
  readNanoHostEpochInvalidation,
  readPendingNanoHostEpochRetirement,
  readProvedNanoHostPredecessorEpoch,
} from './nanohost-epoch-invalidation-native.js';
import { nanoHostStoreDescriptor } from './nanohost-store-descriptor.js';
import { transitionAdmittedNanoHostRuntimeTarget } from './nanohost-transport-owner.js';
import type { StorageResult } from './storage-owner.js';
import { ControlWorkerImageInputSchema } from './worker-image-codecs.js';

/** Supplies Sandbox projection facts to the real reservation and Harness writers. */
function servingProjection(sandboxBindingRef: string, sandboxIntegrationBindingRef: string) {
  return {
    sandboxBindingRef,
    sandboxCompatibilityKey: `sha256:${'c'.repeat(64)}`,
    sandboxIntegrationBindingRef,
    imageDigest: `sha256:${'a'.repeat(64)}`,
    environmentClass: 'fixture',
    maxOpenSessions: 2,
    maxHarnesses: 2,
    maxActiveTurns: 1,
  };
}

/** Models only the authenticated Create result, with coordinates from the actual reservation. */
function residentActivation(
  original: WorkerStoragePlacementRecord,
  binding: WorkerStorageBinding,
  target: NanoHostRuntimeTargetRecord,
  sandboxBindingRef: string
) {
  const targets = binding.targets
    .filter(({ active }) => active)
    .map((storageTarget) => ({ ...storageTarget, initialized: true }));
  return {
    attachmentGeneration: binding.attachmentGeneration,
    expectedRevision: binding.revision,
    storageRef: binding.storageRef,
    sandboxBindingRef,
    targets,
    now: target.observedAt,
    createSuccess: {
      original,
      connectionGeneration: target.connectionGeneration,
      result: {
        sandboxId: original.providerAddress,
        state: original.providerAddress,
        providerNativeId: `native:${original.sandboxRuntimeId}`,
        storage: {
          storageRef: binding.storageRef,
          attachmentGeneration: binding.attachmentGeneration,
          layoutDigest: binding.layoutDigest,
          scopeDigest: binding.scopeDigest,
          targets: targets.map(({ target, volumeRef, initialized }) => ({
            target,
            volumeRef,
            initialized,
          })),
        },
      },
    },
  };
}

it('commits local Harness and image tuples without admitting mixed Core operations', async () => {
  const timestamp = '2026-11-21T00:00:00.000Z';
  const targetId = 'target-native';
  const physicalEpoch = testEntityId('hepoch', 'epoch-f');
  const projection = servingProjection('sandbox-binding', 'sandbox-integration');
  const { imageDigest, sandboxBindingRef, sandboxCompatibilityKey, sandboxIntegrationBindingRef } =
    projection;
  const harnessInstanceId = 'harness-native';
  const agentSessionRuntimeBindingId = 'binding-native';
  const session = ControlHarnessLifecycleInputSchema.nanoHostLocal.parse({
    kind: 'session-binding.open',
    agentSessionCompatibilityKey: 'd'.repeat(64),
    agentSessionId: testEntityId('as', 'local-serving'),
    agentSessionRuntimeBindingId,
    effectiveSetupGeneration: 1,
    harnessInstanceId,
    threadId: testEntityId('th', 'local-serving'),
    timestamp,
    workspaceId: testEntityId('ws', 'local-serving'),
  });
  if (session.kind !== 'session-binding.open') throw new Error('Expected a local Session tuple.');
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
    let original: WorkerStoragePlacementRecord;
    try {
      sqlite.pragma('foreign_keys = ON');
      sqlite.pragma('synchronous = FULL');
      migrate(drizzle(sqlite), {
        migrationsFolder: fileURLToPath(
          new URL('../../drizzle/extensions/nanohost/', import.meta.url)
        ),
      });
      const owner = { sqlite };
      const allocated = allocateNanoHostRuntimeTargetConnectionGeneration(owner, {
        deploymentId: 'deployment-native',
        identityId: 'identity-native',
        observedAt: timestamp,
        targetId,
      });
      const target = upsertNanoHostRuntimeTarget(owner, {
        ...allocated,
        freshEmpty: true,
        physicalEpoch,
        predecessorFenced: true,
        ready: true,
      });
      original = sqlite
        .transaction(() => {
          const placement = reserveTestNanoHostSandbox(sqlite, {
            target,
            attemptId: testEntityId('attempt', 'local-serving'),
            agentSessionId: session.agentSessionId,
            threadId: session.threadId,
            workspaceId: session.workspaceId,
            now: timestamp,
            projection,
          });
          const binding = getWorkerStorageBinding(owner, placement);
          if (!binding) throw new Error('Local fixture reservation has no storage binding.');
          activateLocalStorage(
            owner,
            residentActivation(placement, binding, target, sandboxBindingRef)
          );
          return placement;
        })
        .immediate();
    } finally {
      sqlite.close();
    }
    const harness = ControlHarnessLifecycleInputSchema.nanoHostLocal.parse({
      kind: 'runtime.create',
      adapterId: 'codex',
      adapterVersion: 'fixture',
      harnessBindingRef: 'harness-binding',
      harnessCompatibilityKey: 'b'.repeat(64),
      harnessInstanceId,
      imageDigest,
      originPhysicalEpoch: original.originHostEpochId,
      runtimeTargetId: original.runtimeTargetId,
      sandboxBindingRef,
      sandboxCompatibilityKey,
      sandboxIntegrationBindingRef,
      sandboxRuntimeId: original.sandboxRuntimeId,
      timestamp,
    });
    const restore = {
      kind: 'sandbox.restore-admission',
      sandboxRuntimeId: original.sandboxRuntimeId,
    };
    expect(ControlHarnessLifecycleInputSchema.safeParse(restore).success).toBe(true);
    expect(ControlHarnessLifecycleInputSchema.nanoHostLocal.safeParse(restore).success).toBe(false);
    const fence = ControlHarnessLifecycleInputSchema.nanoHostLocal.parse({
      kind: 'sandbox.fence',
      sandboxBindingRef,
      timestamp,
    });
    const worker = new Worker(
      `
      const assert = require('node:assert/strict');
      const { workerData } = require('node:worker_threads');
      (async () => {
        const { applyControlHarnessLifecycle } = await import(workerData.handler);
        const { applyControlBackendSession } = await import(workerData.backendHandler);
        const { applyControlWorkerImage } = await import(workerData.imageHandler);
        const { createNanoHostCoreReads } = await import(workerData.reads);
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
          const observations = createNanoHostCoreReads({ read: query => ({ state: 'ready', value: query(sqlite) }) });
          assert.deepEqual(observations.listDrainingResidents(null, 1), {
            state: 'ready', value: { bindings: [], next: null },
          });
          // An uncertain Sandbox is draining but has no clean refusal-drain proof.
          assert.equal(applyHarness(workerData.fence), null);
          const applyImage = input => sqlite.transaction(() =>
            applyControlWorkerImage(owner, input)
          ).immediate();
          assert.equal(applyImage(workerData.build), null);
          assert.equal(applyImage(workerData.build), null);
          assert.throws(() => applyImage(workerData.acquisition), /transition precondition failed/);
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
          fence,
          handler: new URL('../../dist/storage/harness-lifecycle-native.js', import.meta.url).href,
          imageHandler: new URL('../../dist/storage/worker-image-native.js', import.meta.url).href,
          inputs: [harness, session],
          path,
          reads: new URL('../../dist/storage/nanohost-core-reads.js', import.meta.url).href,
          restore,
          sqlite: createRequire(import.meta.url).resolve('better-sqlite3'),
        },
      }
    );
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

    const reader = new Database(path, { fileMustExist: true, readonly: true });
    try {
      expect(
        readNanoHostMeasuredHarnessIdentity({ sqlite: reader }, agentSessionRuntimeBindingId)
      ).toBe(imageDigest);
      expect(readWorkerImageSettlement({ sqlite: reader }, buildRequestId)?.outcome).toEqual(
        image.outcome
      );
      expect(readWorkerImageSettlement({ sqlite: reader }, acquisitionRequestId)).toBeNull();

      const ready = <Value>(value: Value) => ({ state: 'ready', value }) as const;
      const observations = createNanoHostCoreReads({ read: (query) => ready(query(reader)) });
      expect(observations.readTarget(targetId)).toEqual(
        ready(expect.objectContaining({ targetId, physicalEpoch, ready: true }))
      );
      expect(observations.readBackendSession({ attemptId: 'absent-attempt' })).toEqual(ready(null));
      expect(observations.readBackendSession({ packageSnapshotId: 'absent-package' })).toEqual(
        ready(null)
      );
      expect(observations.readResident('sandbox-binding')).toEqual(
        ready({
          binding: 'sandbox-binding',
          refusalDrained: false,
          origin: physicalEpoch,
          target: targetId,
          drain: 'draining',
        })
      );
      expect(observations.readResident('absent-binding')).toEqual(ready(null));
      expect(observations.listDrainingResidents(null, 1)).toEqual(
        ready({
          bindings: ['sandbox-binding'],
          next: null,
        })
      );
      expect(observations.listDrainingResidents('sandbox-binding', 1)).toEqual(
        ready({
          bindings: [],
          next: null,
        })
      );
      const unavailable = { state: 'unavailable', owner: 'nanohost', reason: 'missing' } as const;
      const held = createNanoHostCoreReads({ read: () => unavailable });
      expect(held.readTarget(targetId)).toBe(unavailable);
      expect(held.listDrainingResidents(null, 1)).toBe(unavailable);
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
    await worker.open({
      database: `core:${corePath}`,
      path: corePath,
      create: true,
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
          readProvedNanoHostPredecessorEpoch,
          readCoreImageEpochHolds,
        },
        { enabled: () => true }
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
    const physicalEpoch = testEntityId('hepoch', 'epoch-e');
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
      })
    ).resolves.toMatchObject({ state: 'ready', value: { physicalEpoch, ready: true } });

    const selector = {
      workspaceId: testEntityId('ws', 'joined-serving'),
      threadId: testEntityId('th', 'joined-serving'),
    };
    const readThreadBinding = (bound: StorageResult<'nanohost', typeof owner>) => {
      const runtime = createConfiguredWorkerLifecycleRuntime({
        coreDb,
        env: {},
        nanoHostRecovery: { owner: bound },
      });
      const executor = runtime.turnExecutor as unknown as {
        readonly backend: WorkerGovernanceBackend;
      };
      return () => executor.backend.readThreadAgentSessionBinding?.(selector);
    };
    const closed = readThreadBinding({
      state: 'unavailable',
      owner: 'nanohost',
      reason: 'disabled',
    });
    expect(closed).toThrow(expect.objectContaining({ code: 'operation_storage_unavailable' }));
    const readOriginal = readThreadBinding({ state: 'ready', value: owner });
    const harnessInstanceId = 'joined-harness';
    const agentSessionId = testEntityId('as', 'joined-serving');
    const projection = servingProjection('joined-sandbox-binding', 'joined-sandbox-integration');
    const admittedTarget = owner.readRuntimeTarget(target.targetId);
    if (admittedTarget.state !== 'ready' || !admittedTarget.value)
      throw new Error('Joined fixture has no admitted RuntimeTarget.');
    const stage = openCoreDb(root);
    const workspace = openWorkspaceDb(root, selector.workspaceId);
    let original: WorkerStoragePlacementRecord;
    try {
      const responsibleUserId = ensureLocalUser(stage);
      recordWorkspaceOwnerMembership({
        coreDb: stage,
        workspaceId: selector.workspaceId,
        ownerUserId: responsibleUserId,
      });
      applyScopedMigrations(workspace);
      await openTestNativeWorkspace(workspace);
      const entry = await createTestQueueEntry(stage, {
        ...selector,
        backendId: 'nanohost',
        queueEntryId: 'joined-serving-queue',
        requestedAgentId: 'agent_worker',
        triggerActor: { kind: 'user', id: responsibleUserId },
        turnId: testEntityId('tu', 'joined-serving'),
        text: 'Reserve the joined serving resident.',
      });
      const { attemptId } = createSchedulerExecutionAttempt(stage, {
        entry,
        preparationInput: { admission: entry },
      });
      const storageOwner: AdmittedWorkerStorageAttachment = {
        attemptId,
        target: admittedTarget.value,
        read: owner.read,
        write: owner.writeStorageAttachment,
        authorizeContributor: (contributor) =>
          contributor.workspaceId === selector.workspaceId &&
          contributor.threadId === selector.threadId &&
          contributor.responsibleUserId === responsibleUserId,
        isCurrentAttempt: () => requireSchedulerExecutionAttempt(stage, attemptId).phase === 'open',
        placement: {
          createOperationId: `create:${attemptId}`,
          createPayloadDigest: `sha256:${'e'.repeat(64)}`,
          createPrincipalRef: 'joined-serving-principal',
          createDeadline: '2026-11-21T00:01:00.000Z',
          providerGatewayRef: 'joined-serving-gateway',
          providerWorkspace: 'joined-serving-workspace',
          providerMappingVersion: 1,
          providerRequestUuid: null,
          projection,
        },
      };
      const reserved = await createAndReserveWorkerStorageAttachment(
        stage,
        {
          ...selector,
          agentSessionId,
          authorizeContributor: storageOwner.authorizeContributor,
          deploymentId: target.deploymentId,
          layout: {
            family: null,
            version: null,
            uid: 1000,
            gid: 1000,
            platform: { os: 'linux', architecture: 'amd64' },
            workingDirectory: '/workspace',
            targets: [{ target: '/workspace' }],
          },
          now: target.observedAt,
          purpose: 'work',
          responsibleUserId,
          runtimeTargetId: target.targetId,
        },
        storageOwner
      );
      const placement = owner.read((sqlite) =>
        getWorkerStoragePlacement({ sqlite }, { createAttemptId: attemptId })
      );
      if (placement.state !== 'ready' || !placement.value)
        throw new Error('Joined fixture has no committed original placement.');
      original = placement.value;
      await activateWorkerStorageAttachment(
        stage,
        residentActivation(original, reserved, admittedTarget.value, projection.sandboxBindingRef),
        storageOwner
      );
    } finally {
      workspace.sqlite.close();
      stage.sqlite.close();
    }
    await createNanoHostHarnessRuntime(owner, {
      adapterId: 'codex',
      adapterVersion: 'fixture',
      harnessBindingRef: 'joined-harness-binding',
      harnessCompatibilityKey: 'b'.repeat(64),
      harnessInstanceId,
      imageDigest: projection.imageDigest,
      originPhysicalEpoch: original.originHostEpochId,
      runtimeTargetId: original.runtimeTargetId,
      sandboxBindingRef: projection.sandboxBindingRef,
      sandboxCompatibilityKey: projection.sandboxCompatibilityKey,
      sandboxIntegrationBindingRef: projection.sandboxIntegrationBindingRef,
      sandboxRuntimeId: original.sandboxRuntimeId,
      timestamp: target.observedAt,
    });
    expect(readOriginal()).toBeNull();
    const binding = {
      ...selector,
      agentSessionCompatibilityKey: 'd'.repeat(64),
      agentSessionId,
      agentSessionRuntimeBindingId: 'joined-session-binding',
      effectiveSetupGeneration: 1,
      harnessInstanceId,
      timestamp: target.observedAt,
    };
    await openNanoHostAgentSessionBinding(owner, binding);
    expect(readOriginal()).toEqual({ agentSessionId: binding.agentSessionId });
    await worker.closeServerOwner(root, 'nanohost');
    expect(readOriginal).toThrow(
      expect.objectContaining({
        code: 'operation_storage_unavailable',
        status: 503,
      })
    );
    await expect(openNanoHostAgentSessionBinding(owner, binding)).rejects.toMatchObject({
      commit: 'not-committed',
    });
    const reopened = await bind();
    expect(readThreadBinding({ state: 'ready', value: reopened })()).toEqual({
      agentSessionId: binding.agentSessionId,
    });
    expect(readOriginal).toThrow(
      expect.objectContaining({ code: 'operation_storage_unavailable' })
    );
  } finally {
    coreDb?.sqlite.close();
    await shutdownControlStoreWorkerClient();
    rmSync(root, { recursive: true, force: true });
  }
});
