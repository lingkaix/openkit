// openkit-test-platform: posix
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { expect, it, onTestFinished, vi } from 'vitest';
import {
  closeSchedulerExecutionAttemptWithoutEffects,
  createSchedulerExecutionAttempt,
  requireSchedulerExecutionAttempt,
} from '../runtime/execution-attempt-records.js';
import {
  createNanoHostHarnessRuntime,
  drainNanoHostSandboxAdmission,
} from '../runtime/nanohost-harness.js';
import { getNanoHostRuntimeTarget } from '../runtime/nanohost-runtime-target-records.js';
import {
  activateWorkerStorageAttachment as activateWorkerStorageAttachmentInDb,
  admitWorkerStorageContributor as admitWorkerStorageContributorInDb,
  createWorkerStorageBinding,
  getHeldWorkerStorageParticipant,
  getWorkerStorageBinding,
  getWorkerStorageParticipant,
  getWorkerStoragePlacement,
  hasOtherHeldWorkerStorageParticipants,
  listHeldWorkerStoragePlacements,
  markWorkerStorageAttachmentUnknown,
  markWorkerStoragePurgePending,
  prepareWorkerStorageContributor,
  projectWorkerStorageReservation,
  projectWorkerStorageResult,
  releaseWorkerStorageAttachment,
  reserveWorkerStorageAttachment,
  selectWorkerStorageBinding,
  settleWorkerStoragePurge,
  type WorkerStorageBinding,
  WorkerStorageBindingError,
  type WorkerStorageReservationAcknowledgement,
  workerStorageProviderAddress,
  workerStorageSchedulerRows,
} from '../runtime/worker-storage-binding-records.js';
import {
  type AdmittedWorkerStorageAttachment,
  activateWorkerStorageAttachment as activatePublicWorkerStorageAttachment,
  bindWorkerStoragePlacementNativeId,
  createAndReserveWorkerStorageAttachment,
  reserveWorkerStorageAttachment as reservePublicWorkerStorageAttachment,
} from '../runtime/worker-storage-bindings.js';
import { openAdmittedTestNanoHost } from '../test-support/admitted-nanohost.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { recordTestNativeRuntimeTarget } from '../test-support/native-environment.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import { recordWorkspaceOwnerMembership } from '../workspace-membership.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import { openCoreDb, openWorkspaceDb, serverStoragePath } from './db.js';
import { readDataRootLayoutMarker } from './fs-layout.js';
import { applyMigrations, applyScopedMigrations } from './migrate.js';
import {
  type ControlWorkerStorageInput,
  ControlWorkerStorageInputSchema,
  ControlWorkerStorageResultSchema,
  type WorkerStoragePlacementInput,
  type WorkerStoragePlacementRecord,
} from './worker-storage-binding-codecs.js';
import { nativeProductScope } from './workspace-file-records.js';

/** One mapping-only collision fault shared across the real worker's close/reopen boundary. */
const mappingCollision = vi.hoisted(() => ({
  enabled: false,
  // First 80 digest bits, then the two actual 41-byte Core incarnation IDs.
  probe: new SharedArrayBuffer(10 + 41 + 41),
}));

/** Exact-attempt FULL transaction barriers; all fields are test-local and non-persistent. */
const placementCommit = vi.hoisted(() => ({
  enabled: false,
  attempt: new SharedArrayBuffer(128),
  // Armed, phase, permit COMMIT, permit reply, selected receives, FULL mode, all posts, all receives.
  gate: new SharedArrayBuffer(8 * Int32Array.BYTES_PER_ELEMENT),
  worker: undefined as import('node:worker_threads').Worker | undefined,
}));

// Keep the admitted host, handlers, SQLite and replies real; faults select only the named boundary.
vi.mock('node:worker_threads', async (load) => {
  const actual = await load<typeof import('node:worker_threads')>();
  const { pathToFileURL } = await import('node:url');
  return {
    ...actual,
    /** Wraps the existing module entry; no second SQL service or production fault option is added. */
    Worker: class extends actual.Worker {
      /** Captures the actual selected Native host so a committed reply can be lost by terminating it. */
      override postMessage(
        value: unknown,
        transferList?: readonly import('node:worker_threads').Transferable[]
      ): void {
        const request = value as {
          operation?: string;
          mutation?: {
            kind?: string;
            input?: {
              placement?: { createAttemptId?: string };
              createSuccess?: { original: { createAttemptId: string } };
            };
          };
        };
        if (
          placementCommit.enabled &&
          request?.operation === 'nanohost-owner' &&
          request.mutation?.kind === 'worker-storage-binding' &&
          (request.mutation.input?.placement?.createAttemptId ??
            request.mutation.input?.createSuccess?.original.createAttemptId) ===
            Buffer.from(placementCommit.attempt).toString('ascii').replace(/\0+$/, '')
        )
          placementCommit.worker = this;
        super.postMessage(value, transferList);
        if (
          placementCommit.enabled &&
          request?.operation === 'nanohost-owner' &&
          request.mutation?.kind === 'worker-storage-binding' &&
          request.mutation.input?.placement?.createAttemptId
        )
          Atomics.add(new Int32Array(placementCommit.gate), 6, 1);
      }
      constructor(filename: string | URL, options?: import('node:worker_threads').WorkerOptions) {
        if (!mappingCollision.enabled && !placementCommit.enabled) {
          super(filename, options);
          return;
        }
        if (options?.eval) throw new Error('Native fixture requires the real module entry.');
        super(
          `
          const {workerData, parentPort} = require('node:worker_threads');
          if (workerData.commitEnabled) {
            const Database = require(workerData.databaseModule);
            const exec = Database.prototype.exec;
            const gate = new Int32Array(workerData.commitGate);
            const attempt = () => Buffer.from(workerData.commitAttempt).toString('ascii').replace(/\\0+$/, '');
            const on = parentPort.on;
            parentPort.on = function(event, listener) {
              if (event !== 'message') return on.call(this, event, listener);
              return on.call(this, event, function(value, ...args) {
                if (value?.operation === 'nanohost-owner' && value.mutation?.kind === 'worker-storage-binding' &&
                    value.mutation.input?.placement?.createAttemptId) {
                  Atomics.add(gate, 7, 1);
                  if (value.mutation.input.placement.createAttemptId === attempt()) Atomics.add(gate, 4, 1);
                }
                return listener.call(this, value, ...args);
              });
            };
            Database.prototype.exec = function(sql) {
              const selected = Atomics.load(gate, 0) === 1 && /^COMMIT$/i.test(sql) &&
                this.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sandbox_runtime_records'").get() &&
                this.prepare('SELECT 1 FROM sandbox_runtime_records WHERE create_attempt_id = ?').get(attempt());
              if (selected) {
                Atomics.store(gate, 5, this.pragma('synchronous', {simple: true}));
                Atomics.store(gate, 1, 1);
                Atomics.wait(gate, 2, 0);
              }
              const result = exec.call(this, sql);
              if (selected) {
                Atomics.store(gate, 1, 2);
                Atomics.wait(gate, 3, 0);
              }
              return result;
            };
          }
          if (workerData.mappingEnabled) {
          const crypto = require('node:crypto');
          const createHash = crypto.createHash;
          // Select the specified preimage bytes, independent of Hash.update chunk boundaries.
          const domain = Buffer.from('openkit/openshell-sandbox-name/v1\\0', 'ascii');
          crypto.createHash = function(algorithm, ...options) {
            const hash = createHash.call(this, algorithm, ...options);
            if (algorithm !== 'sha256') return hash;
            const update = hash.update;
            const digest = hash.digest;
            let bytes = Buffer.alloc(0);
            hash.update = function(data, encoding) {
              if (bytes !== null) {
                const part = typeof data === 'string' ? Buffer.from(data, encoding) : Buffer.from(data);
                bytes = bytes.length + part.length <= domain.length + 41
                  ? Buffer.concat([bytes, part]) : null;
              }
              return update.call(this, data, encoding);
            };
            hash.digest = function(encoding) {
              const result = digest.call(this);
              if (bytes?.length === domain.length + 41 && bytes.subarray(0, domain.length).equals(domain)) {
                const id = bytes.subarray(domain.length);
                const first = Buffer.from(workerData.probe, 10, 41);
                const prefix = Buffer.from(workerData.probe, 0, 10);
                if (first[0] === 0) {
                  id.copy(first);
                  result.copy(prefix, 0, 0, 10);
                } else if (!first.equals(id)) {
                  id.copy(Buffer.from(workerData.probe, 51, 41));
                }
                prefix.copy(result, 0);
              }
              return encoding ? result.toString(encoding) : result;
            };
            return hash;
          };
          require('node:module').syncBuiltinESMExports();
          }
          import(workerData.entry);
        `,
          {
            ...options,
            eval: true,
            workerData: {
              entry: typeof filename === 'string' ? pathToFileURL(filename).href : filename.href,
              probe: mappingCollision.probe,
              mappingEnabled: mappingCollision.enabled,
              commitEnabled: placementCommit.enabled,
              commitGate: placementCommit.gate,
              commitAttempt: placementCommit.attempt,
              databaseModule: createRequire(import.meta.url).resolve('better-sqlite3'),
            },
          }
        );
      }
    },
  };
});

/** Original non-secret scope and request premises for the real Native reservation fixture. */
function placementFor(createAttemptId: string): WorkerStoragePlacementInput {
  return {
    target: {
      identityId: testEntityId('host', 'a4-host'),
      deploymentId: 'fixture-a4-deployment',
      connectionGeneration: 1,
      originHostEpochId: testEntityId('hepoch', 'a4-origin'),
    },
    createAttemptId,
    createOperationId: 'fixture-original-sandbox-create',
    createPayloadDigest: `sha256:${'a'.repeat(64)}`,
    createPrincipalRef: 'fixture-original-principal',
    createDeadline: '2026-11-20T01:00:00.000Z',
    providerGatewayRef: 'fixture-original-gateway',
    providerWorkspace: 'original-workspace',
    providerMappingVersion: 1,
    providerRequestUuid: '00000000-0000-4000-8000-000000000001',
    projection: {
      sandboxBindingRef: 'fixture-original-sandbox-binding',
      sandboxIntegrationBindingRef: 'fixture-original-integration-binding',
      sandboxCompatibilityKey: `sha256:${'b'.repeat(64)}`,
      imageDigest: `sha256:${'c'.repeat(64)}`,
      environmentClass: 'shared-worker',
      maxOpenSessions: 64,
      maxHarnesses: 8,
      maxActiveTurns: 1,
    },
  };
}

/** Provisions real Core, Workspace and NanoHost acknowledgements and a pending original attempt. */
async function admittedPlacementFixture(deployment?: 'b7-preserved' | 'b7-disjoint') {
  const root = mkdtempSync(join(tmpdir(), 'openkit-a4-placement-'));
  const coreDb = openCoreDb(root);
  onTestFinished(async () => {
    await shutdownControlStoreWorkerClient();
    if (coreDb.sqlite.open) coreDb.sqlite.close();
    rmSync(root, { recursive: true, force: true });
  });
  applyMigrations(coreDb);
  const admitted = await openAdmittedTestNanoHost(coreDb);
  const path = serverStoragePath(root, 'nanohost');
  const now = '2026-11-20T00:00:00.000Z';
  const targetId = deployment ?? 'fixture-a4-target';
  const deploymentId = deployment
    ? readDataRootLayoutMarker(root).deploymentId
    : 'fixture-a4-deployment';
  const identityId = testEntityId('host', deployment ?? 'a4-host');
  const physicalEpoch = testEntityId('hepoch', deployment ?? 'a4-origin');
  if (deployment) {
    await recordTestNativeRuntimeTarget(coreDb, targetId, {
      deploymentId,
      identityId,
      physicalEpoch,
    });
  } else {
    const sqlite = new Database(path, { fileMustExist: true });
    try {
      sqlite
        .prepare(`INSERT INTO nanohost_runtime_targets (
        target_id, identity_id, deployment_id, connection_generation, predecessor_fenced,
        ready, fresh_empty, physical_epoch, observed_at, slot_count
      ) VALUES (?, ?, ?, 1, 1, 1, 1, ?, ?, 1)`)
        .run(targetId, identityId, deploymentId, physicalEpoch, now);
    } finally {
      sqlite.close();
    }
  }
  const storageRef = testEntityId('wst', deployment ?? 'a4-storage');
  const facts = {
    kind: 'create-and-reserve' as const,
    agentSessionId: testEntityId('as', 'a4-session'),
    deploymentId,
    expectedRevision: 1,
    layout: {
      family: 'openkit-worker',
      version: '1',
      uid: 1000,
      gid: 1000,
      workingDirectory: '/workspace',
      platform: { architecture: 'amd64', os: 'linux' },
      targets: [{ target: '/workspace' }],
    },
    now,
    purpose: 'work' as const,
    responsibleUserId: testEntityId('usr', 'a4-user'),
    runtimeTargetId: targetId,
    storageRef,
    threadId: testEntityId('th', 'a4-thread'),
    workspaceId: testEntityId('ws', 'a4-workspace'),
  };
  const userId = ensureLocalUser(coreDb);
  recordWorkspaceOwnerMembership({ coreDb, workspaceId: facts.workspaceId, ownerUserId: userId });
  const workspace = openWorkspaceDb(root, facts.workspaceId);
  try {
    applyScopedMigrations(workspace);
  } finally {
    workspace.sqlite.close();
  }
  const entry = await createTestQueueEntry(coreDb, {
    workspaceId: facts.workspaceId,
    threadId: facts.threadId,
    backendId: 'nanohost',
    queueEntryId: 'queue-a4-placement',
    requestedAgentId: 'agent_worker',
    text: 'Reserve the original A4 storage association.',
    triggerActor: { kind: 'user', id: userId },
    turnId: testEntityId('tu', 'a4-turn'),
  });
  const attempt = createSchedulerExecutionAttempt(coreDb, {
    entry,
    preparationInput: { admission: entry },
  });
  const contributor = prepareWorkerStorageContributor(
    { storageRef, workspaceId: facts.workspaceId, contributors: [] },
    { ...facts, authorizeContributor: () => true },
    now,
    1
  );
  const command = {
    ...facts,
    authorizedContributorRefs: [contributor.contributorRef],
    placement: {
      ...placementFor(attempt.attemptId),
      target: {
        deploymentId,
        identityId,
        connectionGeneration: 1,
        originHostEpochId: physicalEpoch,
      },
    },
  };
  const write = (
    input: Parameters<typeof admitted.value.owner.writeStorageAttachment>[0] = command,
    authorityAttemptId = attempt.attemptId
  ) =>
    admitted.value.owner.writeStorageAttachment(input, {
      attemptId: authorityAttemptId,
      verifyBeforePost: (handle) =>
        requireSchedulerExecutionAttempt(coreDb, authorityAttemptId).phase === 'open' &&
        (input.kind === 'bind-placement-native-id' ||
          Boolean(
            handle
              .prepare(
                'SELECT 1 FROM nanohost_runtime_targets WHERE target_id = ? AND ready = 1 AND physical_epoch = ?'
              )
              .get(targetId, physicalEpoch)
          )),
    });
  const targetReader = new Database(path, { fileMustExist: true, readonly: true });
  let target: NonNullable<ReturnType<typeof getNanoHostRuntimeTarget>>;
  try {
    target = getNanoHostRuntimeTarget({ sqlite: targetReader }, targetId)!;
  } finally {
    targetReader.close();
  }
  const { target: _target, createAttemptId: _attempt, ...placement } = command.placement;
  const runtimeOwner: AdmittedWorkerStorageAttachment = {
    attemptId: attempt.attemptId,
    target,
    read: admitted.value.owner.read,
    write: admitted.value.owner.writeStorageAttachment,
    placement,
    authorizeContributor: () => true,
    isCurrentAttempt: () =>
      requireSchedulerExecutionAttempt(coreDb, attempt.attemptId).phase === 'open',
  };
  const reopen = async () => {
    const reopened = await openAdmittedTestNanoHost(coreDb);
    const scope = nativeProductScope(root, { kind: 'workspace', workspaceId: facts.workspaceId });
    await getControlStoreWorkerClient().open({
      database: `workspace:${scope.path}`,
      path: scope.path,
      dataRoot: root,
      create: false,
      initialize: 'workspace',
      productOwner: scope.owner,
      contentMount: scope.contentMount,
    });
    return reopened;
  };
  return {
    root,
    coreDb,
    admitted,
    path,
    storageRef,
    command,
    attempt,
    write,
    runtimeOwner,
    reopen,
  };
}

/** Admits a disjoint original Core attempt to the same target, without a provisional placement. */
async function admitCapacityContender(
  f: Awaited<ReturnType<typeof admittedPlacementFixture>>,
  label: string,
  actor?: { readonly agentSessionId: string; readonly threadId: string }
) {
  const facts = {
    ...f.command,
    agentSessionId: actor?.agentSessionId ?? testEntityId('as', `nslot-${label}`),
    storageRef: testEntityId('wst', `nslot-${label}`),
    threadId: actor?.threadId ?? testEntityId('th', `nslot-${label}`),
  };
  const entry = await createTestQueueEntry(f.coreDb, {
    workspaceId: facts.workspaceId,
    threadId: facts.threadId,
    backendId: 'nanohost',
    queueEntryId: `queue-nslot-${label}`,
    requestedAgentId: 'agent_worker',
    text: 'Admit a distinct original placement to the occupied target.',
    triggerActor: { kind: 'user', id: ensureLocalUser(f.coreDb) },
    turnId: testEntityId('tu', `nslot-${label}`),
  });
  const attempt = createSchedulerExecutionAttempt(f.coreDb, {
    entry,
    preparationInput: { admission: entry },
  });
  const contributor = prepareWorkerStorageContributor(
    { storageRef: facts.storageRef, workspaceId: facts.workspaceId, contributors: [] },
    { ...facts, authorizeContributor: () => true },
    facts.now,
    1
  );
  return {
    attempt,
    command: {
      ...facts,
      authorizedContributorRefs: [contributor.contributorRef],
      placement: {
        ...placementFor(attempt.attemptId),
        createOperationId: `nslot-create-${label}`,
        providerRequestUuid: null,
        projection: {
          ...facts.placement.projection,
          sandboxBindingRef: `nslot-sandbox-${label}`,
          sandboxIntegrationBindingRef: `nslot-integration-${label}`,
        },
      },
    },
  };
}

/** Supplies the exact A2 payload at the authenticated consumer boundary, not a Host or mount simulator. */
function originalCreateSuccess(
  f: Awaited<ReturnType<typeof admittedPlacementFixture>>,
  binding: WorkerStorageBinding
) {
  const placement = f.admitted.value.owner.read((sqlite) =>
    getWorkerStoragePlacement({ sqlite }, { createAttemptId: f.attempt.attemptId })
  );
  if (placement.state !== 'ready' || !placement.value)
    throw new Error('Original placement missing');
  const original = placement.value;
  const targets = binding.targets
    .filter(({ active }) => active)
    .map((target) => ({ ...target, initialized: true }));
  const activate = {
    kind: 'activate' as const,
    attachmentGeneration: binding.attachmentGeneration,
    expectedRevision: binding.revision,
    storageRef: binding.storageRef,
    sandboxBindingRef: f.command.placement.projection.sandboxBindingRef,
    targets,
    now: f.command.now,
  };
  const createSuccess = {
    original,
    connectionGeneration: f.runtimeOwner.target.connectionGeneration,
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
  };
  const { sandboxBindingRef, sandboxCompatibilityKey, sandboxIntegrationBindingRef, imageDigest } =
    f.command.placement.projection;
  const harness = {
    sandboxBindingRef,
    sandboxCompatibilityKey,
    sandboxIntegrationBindingRef,
    imageDigest,
    sandboxRuntimeId: original.sandboxRuntimeId,
    runtimeTargetId: original.runtimeTargetId,
    originPhysicalEpoch: original.originHostEpochId,
    adapterId: 'codex',
    adapterVersion: '1',
    harnessBindingRef: `binding:${original.sandboxRuntimeId}`,
    harnessInstanceId: `harness:${original.sandboxRuntimeId}`,
    harnessCompatibilityKey: '1'.repeat(64),
    timestamp: f.command.now,
  };
  return { activate, createSuccess, input: { ...activate, createSuccess }, harness };
}

/** Independent SQLite read of both authority rows and the actual Harness count. */
function readPromotion(path: string, original: WorkerStoragePlacementRecord) {
  const sqlite = new Database(path, { fileMustExist: true, readonly: true });
  try {
    const claim = getWorkerStoragePlacement(
      { sqlite },
      { sandboxRuntimeId: original.sandboxRuntimeId }
    );
    return {
      claim,
      held: listHeldWorkerStoragePlacements({ sqlite }, original).some(
        (candidate) => candidate.sandboxRuntimeId === original.sandboxRuntimeId
      ),
      binding: getWorkerStorageBinding({ sqlite }, { storageRef: original.storageRef }),
      sandbox: sqlite
        .prepare(`SELECT lifecycle_state, health_state, drain_state, cleanup_state
        FROM sandbox_runtime_records WHERE sandbox_runtime_id = ?`)
        .get(original.sandboxRuntimeId),
      harness: sqlite
        .prepare(
          'SELECT harness_binding_ref FROM harness_instance_records WHERE sandbox_runtime_id = ?'
        )
        .all(original.sandboxRuntimeId),
    };
  } finally {
    sqlite.close();
  }
}

/** Real Native activation and real first Harness publication use the same original claim after reopen. */
it('SERVING 1 publishes the first Harness only after the complete original Create result commits', async () => {
  const f = await admittedPlacementFixture();
  const proof = originalCreateSuccess(f, await f.write());
  const original = proof.createSuccess.original;
  await expect(createNanoHostHarnessRuntime(f.admitted.value.owner, proof.harness)).rejects.toThrow(
    'NanoHost retained Sandbox is not admitting a new Harness.'
  );
  expect(readPromotion(f.path, original).harness).toEqual([]);
  const attached = await f.write(proof.input);
  expect(attached).toMatchObject({
    revision: proof.activate.expectedRevision + 1,
    state: 'attached',
  });
  await shutdownControlStoreWorkerClient();
  const reopened = await f.reopen();
  await createNanoHostHarnessRuntime(reopened.value.owner, proof.harness);
  const after = readPromotion(f.path, original);
  expect(after.claim?.providerNativeId).toBe(proof.createSuccess.result.providerNativeId);
  expect(after.binding).toEqual(attached);
  expect(after.harness).toEqual([{ harness_binding_ref: proof.harness.harnessBindingRef }]);
  expect(after.held).toBe(true);
  // An ordinary drain on a serving Sandbox must not use the unpromoted failure fence.
  await drainNanoHostSandboxAdmission(reopened.value.owner, {
    sandboxBindingRef: proof.harness.sandboxBindingRef,
    originPhysicalEpoch: original.originHostEpochId,
  });
  expect(readPromotion(f.path, original).sandbox).toEqual({
    lifecycle_state: 'open',
    health_state: 'ready',
    drain_state: 'draining',
    cleanup_state: 'clean',
  });
});

/** A mount failure has no complete success payload; original location inspection can still bind the ID. */
it('SERVING 2 does not promote a bound ID when post-Create mount verification yields no success', async () => {
  const f = await admittedPlacementFixture();
  const proof = originalCreateSuccess(f, await f.write());
  const original = proof.createSuccess.original;
  await f.write({
    kind: 'bind-placement-native-id',
    original,
    providerNativeId: proof.createSuccess.result.providerNativeId,
  });
  const bound = readPromotion(f.path, original);
  expect(bound.claim?.providerNativeId).toBe(proof.createSuccess.result.providerNativeId);
  expect(bound.binding?.state).toBe('reserved');
  const incomplete = {
    ...proof.input,
    createSuccess: {
      ...proof.createSuccess,
      result: { ...proof.createSuccess.result, storage: undefined, failureCode: 'effect_failed' },
    },
  };
  await expect(f.write(incomplete as unknown as ControlWorkerStorageInput)).rejects.toThrow();
  expect(readPromotion(f.path, original)).toEqual(bound);
  // Legacy activation is not Create success, even with matching initialized targets and an already bound ID.
  await f.write(proof.activate);
  await expect(createNanoHostHarnessRuntime(f.admitted.value.owner, proof.harness)).rejects.toThrow(
    'NanoHost retained Sandbox is not admitting a new Harness.'
  );
  const after = readPromotion(f.path, original);
  expect(after.sandbox).toEqual({
    lifecycle_state: 'open',
    health_state: 'unknown',
    drain_state: 'draining',
    cleanup_state: 'unknown',
  });
  expect(after.harness).toEqual([]);
  expect(after.held).toBe(true);
});

/** Each intervening target decision or drain commits after result capture but before activation. */
it.each([
  'target binding',
  'deployment binding',
  'epoch',
  'connection',
  'readiness',
  'freshness',
  'predecessor',
  'drain',
] as const)('SERVING 3 refuses late success after %s commits first', async (change) => {
  const f = await admittedPlacementFixture();
  const proof = originalCreateSuccess(f, await f.write());
  const original = proof.createSuccess.original;
  if (change === 'drain') {
    const reserved = readPromotion(f.path, original);
    await drainNanoHostSandboxAdmission(f.admitted.value.owner, {
      sandboxBindingRef: proof.harness.sandboxBindingRef,
      originPhysicalEpoch: testEntityId('hepoch', 'not-the-drained-original'),
    });
    expect(readPromotion(f.path, original)).toEqual(reserved);
    await drainNanoHostSandboxAdmission(f.admitted.value.owner, {
      sandboxBindingRef: proof.harness.sandboxBindingRef,
      originPhysicalEpoch: original.originHostEpochId,
    });
  } else {
    const sqlite = new Database(f.path, { fileMustExist: true });
    try {
      if (change === 'target binding' || change === 'deployment binding') {
        const mismatch = 'different-retained-binding';
        if (change === 'target binding') {
          // Retained-lineage fault, not a second configured target or admitted placement.
          sqlite
            .prepare(`INSERT INTO nanohost_runtime_targets (target_id, identity_id, deployment_id,
              connection_generation, predecessor_fenced, ready, fresh_empty, observed_at, slot_count)
              VALUES (?, ?, ?, 1, 0, 0, 0, ?, 1)`)
            .run(mismatch, testEntityId('host', mismatch), f.command.deploymentId, f.command.now);
        }
        const column = change === 'target binding' ? 'runtime_target_id' : 'deployment_id';
        expect(
          sqlite
            .prepare(`UPDATE worker_storage_bindings SET ${column} = ? WHERE storage_ref = ?`)
            .run(mismatch, original.storageRef).changes
        ).toBe(1);
      } else {
        const changed = {
          epoch: `physical_epoch = '${testEntityId('hepoch', 'late-create')}'`,
          connection: 'connection_generation = connection_generation + 1',
          readiness: 'ready = 0, physical_epoch = NULL',
          freshness: 'fresh_empty = 0',
          predecessor: 'predecessor_fenced = 0',
        }[change];
        expect(
          sqlite
            .prepare(`UPDATE nanohost_runtime_targets SET ${changed} WHERE target_id = ?`)
            .run(original.runtimeTargetId).changes
        ).toBe(1);
      }
    } finally {
      sqlite.close();
    }
  }
  const before = readPromotion(f.path, original);
  await expect(
    f.admitted.value.owner.writeStorageAttachment(proof.input, {
      attemptId: f.attempt.attemptId,
      // Leave physical authority to the deciding transaction, not the fixture's Main preflight.
      verifyBeforePost: () =>
        requireSchedulerExecutionAttempt(f.coreDb, f.attempt.attemptId).phase === 'open',
    })
  ).rejects.toMatchObject({ code: 'storage_fenced' });
  expect(readPromotion(f.path, original)).toEqual(before);
  expect(before.sandbox).toEqual({
    lifecycle_state: change === 'drain' ? 'failed' : 'open',
    health_state: 'unknown',
    drain_state: 'draining',
    cleanup_state: 'unknown',
  });
  expect(before.claim?.providerNativeId).toBeNull();
  expect(before.harness).toEqual([]);
  expect(before.held).toBe(true);
});

/** The retained reader can report a matching Epoch without granting readiness. */
it.each(['first activation', 'replay'] as const)(
  'SERVING 3 refuses non-ready matching Epoch on %s',
  async (call) => {
    const f = await admittedPlacementFixture();
    const proof = originalCreateSuccess(f, await f.write());
    const original = proof.createSuccess.original;
    if (call === 'replay') await f.write(proof.input);
    const sqlite = new Database(f.path, { fileMustExist: true });
    try {
      // The shipped table accepts this retained fault with its constraints enabled.
      expect(
        sqlite
          .prepare('UPDATE nanohost_runtime_targets SET ready = 2 WHERE target_id = ?')
          .run(original.runtimeTargetId).changes
      ).toBe(1);
      expect(getNanoHostRuntimeTarget({ sqlite }, original.runtimeTargetId)).toMatchObject({
        ready: false,
        physicalEpoch: original.originHostEpochId,
        connectionGeneration: proof.createSuccess.connectionGeneration,
        freshEmpty: true,
        predecessorFenced: true,
      });
    } finally {
      sqlite.close();
    }
    const before = readPromotion(f.path, original);
    expect(before.binding?.state).toBe(call === 'replay' ? 'attached' : 'reserved');
    expect(before.claim?.providerNativeId).toBe(
      call === 'replay' ? proof.createSuccess.result.providerNativeId : null
    );
    await expect(
      f.admitted.value.owner.writeStorageAttachment(proof.input, {
        attemptId: f.attempt.attemptId,
        // Only Native can decide the target predicate; the Core attempt remains open.
        verifyBeforePost: () =>
          requireSchedulerExecutionAttempt(f.coreDb, f.attempt.attemptId).phase === 'open',
      })
    ).rejects.toMatchObject({ code: 'storage_fenced' });
    expect(readPromotion(f.path, original)).toEqual(before);
  }
);

/** A last-CAS fault and then an actual lost FULL reply distinguish rollback from committed replay. */
it('SERVING 4 rolls back the three writes together and makes lost-reply replay read-only', async () => {
  placementCommit.enabled = true;
  placementCommit.worker = undefined;
  const gate = new Int32Array(placementCommit.gate);
  gate.fill(0);
  new Uint8Array(placementCommit.attempt).fill(0);
  onTestFinished(() => {
    placementCommit.enabled = false;
  });
  const f = await admittedPlacementFixture();
  const proof = originalCreateSuccess(f, await f.write());
  const original = proof.createSuccess.original;
  const before = readPromotion(f.path, original);
  expect(before.claim?.providerNativeId).toBeNull();
  const sql = new Database(f.path, { fileMustExist: true });
  try {
    sql.exec(`CREATE TRIGGER refuse_final_promotion BEFORE UPDATE OF health_state ON sandbox_runtime_records
      WHEN NEW.health_state = 'ready' BEGIN SELECT RAISE(IGNORE); END`);
    await expect(f.write(proof.input)).rejects.toMatchObject({ code: 'storage_fenced' });
    expect(readPromotion(f.path, original)).toEqual(before);
    // Direct records call has no enclosing transaction to mask a missing savepoint.
    expect(() => activateWorkerStorageAttachmentInDb({ sqlite: sql }, proof.input)).toThrow(
      expect.objectContaining({ code: 'storage_fenced' })
    );
  } finally {
    sql.exec('DROP TRIGGER refuse_final_promotion');
    sql.close();
  }
  expect(readPromotion(f.path, original)).toEqual(before);
  Buffer.from(f.attempt.attemptId, 'ascii').copy(Buffer.from(placementCommit.attempt));
  Atomics.store(gate, 0, 1);
  const pending = f.write(proof.input).then(
    (value) => ({ value, error: undefined }),
    (error: unknown) => ({ value: undefined, error })
  );
  try {
    await vi.waitFor(() => expect(Atomics.load(gate, 1)).toBe(1), { timeout: 5000 });
    expect(Atomics.load(gate, 5)).toBe(2);
    expect(readPromotion(f.path, original)).toEqual(before);
    Atomics.store(gate, 2, 1);
    Atomics.notify(gate, 2);
    await vi.waitFor(() => expect(Atomics.load(gate, 1)).toBe(2), { timeout: 5000 });
    await placementCommit.worker!.terminate();
    expect((await pending).error).toMatchObject({ commit: 'unknown' });
    placementCommit.enabled = false;
    Atomics.store(gate, 0, 0);
    await shutdownControlStoreWorkerClient();
    const reopened = await f.reopen();
    const committed = readPromotion(f.path, original);
    expect(committed.binding).toMatchObject({
      state: 'attached',
      revision: proof.activate.expectedRevision + 1,
    });
    expect(committed.sandbox).toEqual({
      lifecycle_state: 'open',
      health_state: 'ready',
      drain_state: 'accepting',
      cleanup_state: 'clean',
    });
    const replay = (input: typeof proof.input) =>
      reopened.value.owner.writeStorageAttachment(input, {
        attemptId: f.attempt.attemptId,
        verifyBeforePost: () => true,
      });
    expect(await replay(proof.input)).toEqual(committed.binding);
    for (const createSuccess of [
      {
        ...proof.createSuccess,
        result: { ...proof.createSuccess.result, providerNativeId: 'different-id' },
      },
      {
        ...proof.createSuccess,
        original: { ...original, writerGeneration: original.writerGeneration + 1 },
      },
    ])
      await expect(replay({ ...proof.input, createSuccess })).rejects.toMatchObject({
        code: 'storage_fenced',
      });
    expect(readPromotion(f.path, original)).toEqual(committed);
    expect(committed.harness).toEqual([]);
    await drainNanoHostSandboxAdmission(reopened.value.owner, {
      sandboxBindingRef: proof.harness.sandboxBindingRef,
      originPhysicalEpoch: original.originHostEpochId,
    });
    const drained = readPromotion(f.path, original);
    await expect(replay(proof.input)).rejects.toMatchObject({ code: 'storage_fenced' });
    expect(readPromotion(f.path, original)).toEqual(drained);
  } finally {
    placementCommit.enabled = false;
    Atomics.store(gate, 0, 0);
    for (const permit of [2, 3]) {
      Atomics.store(gate, permit, 1);
      Atomics.notify(gate, permit);
    }
    await pending;
  }
});

/** At V1 capacity, promotion counts its original held slot but creates no new occupant. */
it('SERVING 5 promotes using the sole held slot', async () => {
  const f = await admittedPlacementFixture();
  const proof = originalCreateSuccess(f, await f.write());
  const original = proof.createSuccess.original;
  const sibling = await admitCapacityContender(f, 'serving-slot');
  await expect(f.write(sibling.command, sibling.attempt.attemptId)).rejects.toMatchObject({
    code: 'occupied',
  });
  await expect(f.write(proof.input)).resolves.toMatchObject({ state: 'attached' });
  const promoted = readPromotion(f.path, original);
  expect(promoted.sandbox).toEqual({
    lifecycle_state: 'open',
    health_state: 'ready',
    drain_state: 'accepting',
    cleanup_state: 'clean',
  });
  const reader = new Database(f.path, { fileMustExist: true, readonly: true });
  try {
    expect(listHeldWorkerStoragePlacements({ sqlite: reader }, original)).toEqual([promoted.claim]);
  } finally {
    reader.close();
  }
});

/** Conflicting evidence does not change the one held original or its writer attachment. */
it('SERVING 5 refuses evidence for a different original before writing', async () => {
  const f = await admittedPlacementFixture();
  const proof = originalCreateSuccess(f, await f.write());
  const { original, result } = proof.createSuccess;
  const sibling = await admitCapacityContender(f, 'serving');
  await f.write({
    kind: 'bind-placement-native-id',
    original,
    providerNativeId: result.providerNativeId,
  });
  const before = readPromotion(f.path, original);
  await expect(f.write(proof.input, sibling.attempt.attemptId)).rejects.toMatchObject({
    code: 'authorization_denied',
  });
  expect(readPromotion(f.path, original)).toEqual(before);
  const differentAttempt = {
    ...proof.createSuccess,
    original: { ...original, createAttemptId: sibling.attempt.attemptId },
  };
  await expect(
    f.write({ ...proof.input, createSuccess: differentAttempt }, sibling.attempt.attemptId)
  ).rejects.toMatchObject({ code: 'storage_fenced' });
  expect(readPromotion(f.path, original)).toEqual(before);
  for (const [label, createSuccess] of [
    [
      'native ID',
      { ...proof.createSuccess, result: { ...result, providerNativeId: 'different-id' } },
    ],
    [
      'writer generation',
      {
        ...proof.createSuccess,
        original: { ...original, writerGeneration: original.writerGeneration + 1 },
      },
    ],
    [
      'operation',
      {
        ...proof.createSuccess,
        original: { ...original, createOperationId: sibling.command.placement.createOperationId },
      },
    ],
    [
      'payload digest',
      {
        ...proof.createSuccess,
        original: { ...original, createPayloadDigest: `sha256:${'2'.repeat(64)}` },
      },
    ],
    [
      'provider route',
      { ...proof.createSuccess, original: { ...original, providerWorkspace: 'other-workspace' } },
    ],
    [
      'incarnation',
      {
        ...proof.createSuccess,
        original: { ...original, sandboxRuntimeId: testEntityId('sbxi', 'different-original') },
      },
    ],
    [
      'layout digest',
      {
        ...proof.createSuccess,
        result: {
          ...result,
          storage: { ...result.storage, layoutDigest: `sha256:${'3'.repeat(64)}` },
        },
      },
    ],
    [
      'target initialization',
      {
        ...proof.createSuccess,
        result: {
          ...result,
          storage: {
            ...result.storage,
            targets: result.storage.targets.map((target) => ({ ...target, initialized: false })),
          },
        },
      },
    ],
  ] as const) {
    await expect(f.write({ ...proof.input, createSuccess }), label).rejects.toMatchObject({
      code: 'storage_fenced',
    });
    expect(readPromotion(f.path, original), label).toEqual(before);
  }
  await expect(f.write(proof.input)).resolves.toMatchObject({ state: 'attached' });
});

/** The actual reservation publishes one exact original participant with the claim and contributor. */
it('B2 retains the original participant when the Native reservation commits', async () => {
  const f = await admittedPlacementFixture();
  const binding = await f.write();
  await shutdownControlStoreWorkerClient();
  const reader = new Database(f.path, { fileMustExist: true, readonly: true });
  try {
    expect(
      reader
        .prepare('SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?')
        .get('table', 'worker_storage_participants')
    ).toEqual({ 1: 1 });
    expect(
      reader
        .prepare(`SELECT storage_ref, attachment_generation, agent_session_id, thread_id,
      admission_attempt_id, contributor_ref, release_proof_ref FROM worker_storage_participants`)
        .all()
    ).toEqual([
      {
        storage_ref: binding.storageRef,
        attachment_generation: binding.attachmentGeneration,
        agent_session_id: f.command.agentSessionId,
        thread_id: f.command.threadId,
        admission_attempt_id: f.attempt.attemptId,
        contributor_ref: binding.contributors[0]?.contributorRef,
        release_proof_ref: null,
      },
    ]);
    expect(
      reader
        .prepare(
          'SELECT count(*) AS count FROM sandbox_runtime_records WHERE release_proof_ref IS NULL'
        )
        .get()
    ).toEqual({ count: 1 });
  } finally {
    reader.close();
  }
});

/** The same attached writer retains separate exact actors and excludes a second live claim on a slot. */
it('B2 keeps separate slots and reuses only the exact open session across Tasks', async () => {
  const f = await admittedPlacementFixture();
  const b = await admitCapacityContender(f, 'participant-b');
  const c = await admitCapacityContender(f, 'participant-c');
  const reserved = await f.write();
  const attached = await f.write({
    kind: 'activate',
    storageRef: f.storageRef,
    expectedRevision: reserved.revision,
    attachmentGeneration: reserved.attachmentGeneration,
    sandboxBindingRef: f.command.placement.projection.sandboxBindingRef,
    targets: reserved.targets.map((target) => ({ ...target, initialized: true })),
  });
  const sharedCommand = (
    contender: typeof b,
    binding: typeof attached,
    change?: {
      readonly reuseWorkSlotRef?: string;
      readonly taskId?: string;
      readonly threadId?: string;
    }
  ): Extract<ControlWorkerStorageInput, { kind: 'admit-contributor' }> => {
    const { agentSessionId, threadId, purpose, responsibleUserId, layout, workspaceId, now } =
      contender.command;
    const selected = {
      kind: 'admit-contributor' as const,
      admissionAttemptId: contender.attempt.attemptId,
      storageRef: binding.storageRef,
      expectedRevision: binding.revision,
      agentSessionId,
      threadId,
      purpose,
      responsibleUserId,
      layout,
      workspaceId,
      now,
      ...change,
    };
    const proposed = prepareWorkerStorageContributor(
      binding,
      { ...selected, authorizeContributor: () => true },
      now,
      binding.attachmentGeneration
    );
    return {
      ...selected,
      authorizedContributorRefs: [...binding.contributors, proposed].map(
        ({ contributorRef }) => contributorRef
      ),
    };
  };
  const beforeB = sharedCommand(b, attached);
  const shared = await f.write(beforeB, b.attempt.attemptId);
  const bSlot = shared.contributors.find(
    ({ threadId }) => threadId === beforeB.threadId
  )!.workSlotRef;
  expect(shared.revision).toBe(attached.revision + 1);
  expect(
    f.admitted.value.owner.read((sqlite) =>
      getWorkerStorageParticipant({ sqlite }, { admissionAttemptId: b.attempt.attemptId })
    )
  ).toMatchObject({ state: 'ready', value: { agentSessionId: b.command.agentSessionId } });
  const aSlot = attached.contributors[0]!.workSlotRef;
  expect(aSlot).not.toBe(bSlot);
  await expect(
    Promise.resolve().then(() => f.write(sharedCommand(c, shared), b.attempt.attemptId))
  ).rejects.toMatchObject({ code: 'authorization_denied' });
  await expect(
    f.write(sharedCommand(c, shared, { reuseWorkSlotRef: bSlot }), c.attempt.attemptId)
  ).rejects.toMatchObject({ code: 'occupied' });
  await expect(
    f.write(
      sharedCommand(b, shared, { threadId: c.command.threadId, reuseWorkSlotRef: bSlot }),
      b.attempt.attemptId
    )
  ).rejects.toMatchObject({ code: 'storage_fenced' });
  const secondTask = 'fixture-participant-second-task';
  await expect(
    f.write(
      sharedCommand(b, shared, { taskId: secondTask, reuseWorkSlotRef: aSlot }),
      b.attempt.attemptId
    )
  ).rejects.toMatchObject({ code: 'storage_fenced' });
  await expect(f.write(sharedCommand(b, shared), b.attempt.attemptId)).resolves.toEqual(shared);
  expect(b.attempt.disposition).toBe('not_accepted');
  // This fixture posts no Host effect. Ending the first Core attempt cannot retire its slot.
  expect(
    closeSchedulerExecutionAttemptWithoutEffects(f.coreDb, {
      attemptId: b.attempt.attemptId,
      noOutstandingEffects: true,
      cause: 'fixture-second-task-without-host-effect',
      now: () => f.command.now,
    }).phase
  ).toBe('closed');
  const bSecond = await admitCapacityContender(f, 'participant-b-second', b.command);
  expect(bSecond.attempt.attemptId).not.toBe(b.attempt.attemptId);
  const next = await f.write(
    sharedCommand(bSecond, shared, { taskId: secondTask }),
    bSecond.attempt.attemptId
  );
  expect(next.revision).toBe(shared.revision + 1);
  await shutdownControlStoreWorkerClient();
  const reader = new Database(f.path, { fileMustExist: true, readonly: true });
  try {
    const owner = { sqlite: reader };
    const binding = getWorkerStorageBinding(owner, { storageRef: f.storageRef })!;
    expect(binding).toEqual(next);
    expect(binding).toMatchObject({ state: 'attached', attachmentGeneration: 1 });
    expect(binding.contributors).toHaveLength(3);
    expect(binding.contributors.filter(({ threadId }) => threadId === beforeB.threadId)).toEqual([
      shared.contributors.find(({ threadId }) => threadId === beforeB.threadId),
      expect.objectContaining({ taskId: secondTask, workSlotRef: bSlot }),
    ]);
    for (const original of [
      {
        admissionAttemptId: f.attempt.attemptId,
        agentSessionId: f.command.agentSessionId,
        threadId: f.command.threadId,
      },
      beforeB,
    ]) {
      const contributor = binding.contributors.find(
        ({ threadId }) => threadId === original.threadId
      )!;
      const actor = {
        ...original,
        workspaceId: binding.workspaceId,
        workSlotRef: contributor.workSlotRef,
      };
      const participant = getHeldWorkerStorageParticipant(owner, binding, actor);
      expect(participant).toMatchObject({
        admissionAttemptId: original.admissionAttemptId,
        agentSessionId: original.agentSessionId,
        threadId: original.threadId,
        storageRef: binding.storageRef,
        attachmentGeneration: 1,
        workSlotRef: contributor.workSlotRef,
        contributorRef: contributor.contributorRef,
        releaseProofRef: null,
      });
      expect(
        getWorkerStorageParticipant(owner, { admissionAttemptId: original.admissionAttemptId })
      ).toEqual(participant);
      expect(hasOtherHeldWorkerStorageParticipants(owner, participant!)).toBe(true);
      expect(
        getHeldWorkerStorageParticipant(owner, binding, { ...actor, threadId: c.command.threadId })
      ).toBeNull();
    }
    expect(
      getWorkerStorageParticipant(owner, { admissionAttemptId: c.attempt.attemptId })
    ).toBeNull();
    expect(
      getWorkerStorageParticipant(owner, { admissionAttemptId: bSecond.attempt.attemptId })
    ).toBeNull();
    expect(
      reader
        .prepare(
          'SELECT count(*) AS count FROM sandbox_runtime_records WHERE release_proof_ref IS NULL'
        )
        .get()
    ).toEqual({ count: 1 });
    expect(
      reader.prepare('SELECT count(*) AS count FROM worker_storage_participants').get()
    ).toEqual({ count: 2 });
  } finally {
    reader.close();
  }

  // Negative fixture only: deny authority at each boundary without claiming a real stop or release.
  const setUnusableProof = (table: 'worker_storage_participants' | 'sandbox_runtime_records') => {
    const sqlite = new Database(f.path, { fileMustExist: true });
    try {
      const attemptKey =
        table === 'worker_storage_participants' ? 'admission_attempt_id' : 'create_attempt_id';
      expect(
        sqlite
          .prepare(`UPDATE ${table} SET release_proof_ref = ? WHERE ${attemptKey} = ?`)
          .run('negative-control-only', f.attempt.attemptId).changes
      ).toBe(1);
    } finally {
      sqlite.close();
    }
  };
  const authorityFor = (attemptId: string) => ({
    attemptId,
    verifyBeforePost: () => requireSchedulerExecutionAttempt(f.coreDb, attemptId).phase === 'open',
  });
  setUnusableProof('worker_storage_participants');
  const replay = await f.reopen();
  await expect(
    replay.value.owner.writeStorageReservation(f.command, authorityFor(f.attempt.attemptId))
  ).rejects.toMatchObject({ code: 'storage_fenced' });
  await expect(
    replay.value.owner.writeStorageAttachment(
      sharedCommand({ command: f.command, attempt: f.attempt }, next),
      authorityFor(f.attempt.attemptId)
    )
  ).rejects.toMatchObject({ code: 'storage_fenced' });
  await shutdownControlStoreWorkerClient();
  setUnusableProof('sandbox_runtime_records');
  const join = await f.reopen();
  await expect(
    join.value.owner.writeStorageAttachment(
      sharedCommand(c, next),
      authorityFor(c.attempt.attemptId)
    )
  ).rejects.toMatchObject({ code: 'storage_fenced' });
  expect(
    join.value.owner.read((sqlite) => ({
      binding: getWorkerStorageBinding({ sqlite }, { storageRef: f.storageRef }),
      denied: getWorkerStorageParticipant({ sqlite }, { admissionAttemptId: c.attempt.attemptId }),
    }))
  ).toMatchObject({ state: 'ready', value: { binding: next, denied: null } });
});

/** A direct records caller must not retain an attempt that the closed Native input codec refuses. */
it('B2 rejects malformed admission attempt IDs before retaining a participant', async () => {
  const f = await admittedPlacementFixture();
  const b = await admitCapacityContender(f, 'participant-attempt-format');
  const reserved = await f.write();
  const attached = await f.write({
    kind: 'activate',
    storageRef: f.storageRef,
    expectedRevision: reserved.revision,
    attachmentGeneration: reserved.attachmentGeneration,
    sandboxBindingRef: f.command.placement.projection.sandboxBindingRef,
    targets: reserved.targets.map((target) => ({ ...target, initialized: true })),
  });
  await shutdownControlStoreWorkerClient();
  const { agentSessionId, threadId, workspaceId, responsibleUserId, purpose, layout, now } =
    b.command;
  const facts = {
    agentSessionId,
    threadId,
    workspaceId,
    responsibleUserId,
    purpose,
    layout,
    now,
    storageRef: attached.storageRef,
    expectedRevision: attached.revision,
  };
  const codecInput = { ...facts, kind: 'admit-contributor', authorizedContributorRefs: [] };
  expect(
    ControlWorkerStorageInputSchema.safeParse({
      ...codecInput,
      admissionAttemptId: b.attempt.attemptId,
    }).success
  ).toBe(true);
  const sqlite = new Database(f.path, { fileMustExist: true });
  try {
    sqlite.pragma('foreign_keys = ON');
    const snapshot = () => [
      getWorkerStorageBinding({ sqlite }, facts),
      sqlite
        .prepare('SELECT * FROM worker_storage_participants ORDER BY admission_attempt_id')
        .all(),
    ];
    const original = snapshot();
    const admit = (admissionAttemptId: string) =>
      admitWorkerStorageContributorInDb(
        { sqlite },
        {
          ...facts,
          admissionAttemptId,
          authorizeContributor: () => true,
        }
      );
    for (const invalid of [agentSessionId, `${b.attempt.attemptId}\n`]) {
      expect(
        ControlWorkerStorageInputSchema.safeParse({ ...codecInput, admissionAttemptId: invalid })
          .success
      ).toBe(false);
      expect(() => admit(invalid)).toThrow(
        expect.objectContaining({ code: 'authorization_denied' })
      );
      expect(snapshot()).toEqual(original);
    }
    expect(admit(b.attempt.attemptId).revision).toBe(attached.revision + 1);
    expect(
      getWorkerStorageParticipant({ sqlite }, { admissionAttemptId: b.attempt.attemptId })
    ).toMatchObject({ agentSessionId, threadId, releaseProofRef: null });
  } finally {
    sqlite.close();
  }
});

/** Exercises representation only; the current admission policy still rejects quantity-one inputs. */
it('B2 stores positive capacity one without changing counter comparisons', async () => {
  const f = await admittedPlacementFixture();
  await f.write();
  await shutdownControlStoreWorkerClient();
  const sqlite = new Database(f.path, { fileMustExist: true });
  try {
    sqlite.pragma('foreign_keys = ON');
    const probe = sqlite.transaction(() => {
      const changeCapacity = sqlite.prepare(
        'UPDATE sandbox_runtime_records SET max_open_sessions = ?, max_harnesses = ? WHERE create_attempt_id = ?'
      );
      expect(changeCapacity.run(1, 1, f.attempt.attemptId).changes).toBe(1);
      for (const invalid of [
        [0, 1],
        [1, 0],
      ] as const)
        expect(() => changeCapacity.run(...invalid, f.attempt.attemptId)).toThrow(
          expect.objectContaining({ code: 'SQLITE_CONSTRAINT_CHECK' })
        );
      expect(
        sqlite
          .prepare(`INSERT INTO harness_instance_records (
        harness_instance_id, sandbox_runtime_id, harness_binding_ref, harness_compatibility_key,
        runtime_family, adapter_id, adapter_version, protocol_version, capabilities_json,
        max_open_sessions, max_active_turns, open_session_count, active_turn_count, lifecycle_state,
        drain_state, next_sequence, operation_state, created_at, updated_at
      ) SELECT 'fixture-capacity-harness', sandbox_runtime_id, 'fixture-binding', 'fixture-key',
        'fixture-runtime', 'fixture-adapter', '1', 1, '[]', 1, 1, 1, 0, 'open', 'open', 1, 'idle', ?, ?
        FROM sandbox_runtime_records WHERE create_attempt_id = ?`)
          .run(f.command.now, f.command.now, f.attempt.attemptId).changes
      ).toBe(1);
      expect(() => sqlite.exec('UPDATE harness_instance_records SET open_session_count=2')).toThrow(
        expect.objectContaining({ code: 'SQLITE_CONSTRAINT_CHECK' })
      );
      throw new Error('rollback capacity representation probe');
    });
    expect(probe).toThrow('rollback capacity representation probe');
  } finally {
    sqlite.close();
  }
});

/** Observes actual queued writes across the FULL commit, with either independent intent winning. */
it.each(['A', 'B'] as const)(
  'N-SLOT serializes target capacity with %s as the winning writer',
  async (winning) => {
    placementCommit.enabled = true;
    placementCommit.worker = undefined;
    const gate = new Int32Array(placementCommit.gate);
    gate.fill(0);
    new Uint8Array(placementCommit.attempt).fill(0);
    const f = await admittedPlacementFixture();
    const b = await admitCapacityContender(f, `race-${winning}`);
    const a = { command: f.command, attempt: f.attempt };
    const [winner, loser] = winning === 'A' ? [a, b] : [b, a];
    expect(winner.attempt.attemptId).not.toBe(loser.attempt.attemptId);
    expect(winner.command.storageRef).not.toBe(loser.command.storageRef);
    expect(winner.command.placement.projection.sandboxBindingRef).not.toBe(
      loser.command.placement.projection.sandboxBindingRef
    );
    Buffer.from(winner.attempt.attemptId, 'ascii').copy(Buffer.from(placementCommit.attempt));
    Atomics.store(gate, 0, 1);
    const first = f.write(winner.command, winner.attempt.attemptId).then(
      (binding) => ({ binding, error: undefined }),
      (error: unknown) => ({ binding: undefined, error })
    );
    let second: typeof first | undefined;
    let secondSettled = false;
    try {
      await vi.waitFor(() => expect(Atomics.load(gate, 1)).toBe(1), { timeout: 5000 });
      expect(Atomics.load(gate, 5)).toBe(2);
      second = f
        .write(loser.command, loser.attempt.attemptId)
        .then(
          (binding) => ({ binding, error: undefined }),
          (error: unknown) => ({ binding: undefined, error })
        )
        .finally(() => {
          secondSettled = true;
        });
      // The real admitted owner's ACK queue holds the contender before Native delivery.
      expect(f.admitted.value.owner.read(() => undefined).state).not.toBe('ready');
      expect(Atomics.load(gate, 6)).toBe(1);
      expect(Atomics.load(gate, 7)).toBe(1);
      expect(secondSettled).toBe(false);
      const before = new Database(f.path, { fileMustExist: true, readonly: true });
      try {
        expect(
          before
            .prepare('SELECT name FROM sqlite_master WHERE name = ?')
            .get('sandbox_runtime_records_held_target_idx')
        ).toBeUndefined();
        expect(
          before
            .prepare('SELECT slot_count AS slots FROM nanohost_runtime_targets WHERE target_id = ?')
            .get(f.command.runtimeTargetId)
        ).toEqual({ slots: 1 });
        expect(
          before
            .prepare(
              'SELECT count(*) AS held FROM sandbox_runtime_records WHERE runtime_target_id = ? AND release_proof_ref IS NULL'
            )
            .get(f.command.runtimeTargetId)
        ).toEqual({ held: 0 });
      } finally {
        before.close();
      }
      Atomics.store(gate, 2, 1);
      Atomics.notify(gate, 2);
      await vi.waitFor(() => expect(Atomics.load(gate, 1)).toBe(2), { timeout: 5000 });
      expect(Atomics.load(gate, 7)).toBe(1);
      expect(Atomics.load(gate, 6)).toBe(1);
      expect(secondSettled).toBe(false);
      Atomics.store(gate, 3, 1);
      Atomics.notify(gate, 3);
      const accepted = await first;
      const refused = await second;
      expect(accepted.error).toBeUndefined();
      expect(accepted.binding).toMatchObject({
        storageRef: winner.command.storageRef,
        attachmentGeneration: 1,
        state: 'reserved',
      });
      expect(Atomics.load(gate, 6)).toBe(2);
      expect(Atomics.load(gate, 7)).toBe(2);
      await shutdownControlStoreWorkerClient();
      const reader = new Database(f.path, { fileMustExist: true, readonly: true });
      try {
        // This combined writer-result/original-key oracle must fail when only the capacity guard is removed.
        expect({
          errorCode: refused.error instanceof WorkerStorageBindingError ? refused.error.code : null,
          original: getWorkerStoragePlacement(
            { sqlite: reader },
            { createAttemptId: loser.attempt.attemptId }
          ),
        }).toEqual({ errorCode: 'occupied', original: null });
        expect(refused.error).toBeInstanceOf(WorkerStorageBindingError);
        expect(
          getWorkerStorageBinding({ sqlite: reader }, { storageRef: loser.command.storageRef })
        ).toBeNull();
        for (const table of [
          'worker_storage_bindings',
          'worker_storage_contributors',
          'sandbox_runtime_records',
        ])
          expect(reader.prepare(`SELECT count(*) AS count FROM ${table}`).get()).toEqual({
            count: 1,
          });
        expect(
          getWorkerStoragePlacement(
            { sqlite: reader },
            { createAttemptId: winner.attempt.attemptId }
          )
        ).toMatchObject({
          storageRef: winner.command.storageRef,
          writerGeneration: 1,
          releaseProofRef: null,
        });
      } finally {
        reader.close();
      }
    } finally {
      placementCommit.enabled = false;
      Atomics.store(gate, 0, 0);
      for (const permit of [2, 3]) {
        Atomics.store(gate, permit, 1);
        Atomics.notify(gate, permit);
      }
      await first;
      await second;
    }
  }
);

/** A busy transaction cannot cache room or turn a later competing commit into available capacity. */
it('N-SLOT restarts the whole admission after SQLite lock contention', async () => {
  const f = await admittedPlacementFixture();
  const b = await admitCapacityContender(f, 'busy');
  const lock = new Database(f.path, { fileMustExist: true });
  try {
    lock.exec('BEGIN IMMEDIATE');
    await expect(f.write()).rejects.toMatchObject({ code: 'busy', commit: 'not-committed' });
  } finally {
    if (lock.inTransaction) lock.exec('ROLLBACK');
    lock.close();
  }
  await f.write(b.command, b.attempt.attemptId);
  await expect(f.write()).rejects.toMatchObject({ code: 'occupied' });
  await shutdownControlStoreWorkerClient();
  const reader = new Database(f.path, { fileMustExist: true, readonly: true });
  try {
    expect(
      getWorkerStoragePlacement({ sqlite: reader }, { createAttemptId: f.attempt.attemptId })
    ).toBeNull();
    expect(getWorkerStorageBinding({ sqlite: reader }, { storageRef: f.storageRef })).toBeNull();
    expect(
      getWorkerStoragePlacement({ sqlite: reader }, { createAttemptId: b.attempt.attemptId })
    ).toMatchObject({ storageRef: b.command.storageRef, writerGeneration: 1 });
    for (const table of [
      'worker_storage_bindings',
      'worker_storage_contributors',
      'sandbox_runtime_records',
    ])
      expect(reader.prepare(`SELECT count(*) AS count FROM ${table}`).get()).toEqual({ count: 1 });
  } finally {
    reader.close();
  }
});

/** Checks advisory projection against actual FULL reservation and original-attempt read-back. */
it('ASTRA-C1 uses the same plan for fresh and selected Native reservations and reopened results', async () => {
  for (const selected of [false, true]) {
    const f = await admittedPlacementFixture();
    const requestedLayout = {
      ...f.command.layout,
      targets: [{ target: '/workspace' }, { target: '/data' }],
    };
    const initialWriter = new Database(f.path, { fileMustExist: true });
    const initial = selected
      ? createWorkerStorageBinding(
          { sqlite: initialWriter },
          {
            ...f.command,
            layout: {
              ...f.command.layout,
              targets: [{ target: '/obsolete' }, { target: '/workspace' }],
            },
          }
        )
      : {
          storageRef: f.storageRef,
          workspaceId: f.command.workspaceId,
          attachmentGeneration: 0,
          targets: [],
        };
    const before = [
      'worker_storage_bindings',
      'worker_storage_contributors',
      'sandbox_runtime_records',
    ].map((table) => initialWriter.prepare(`SELECT * FROM ${table}`).all());
    const plan = projectWorkerStorageReservation(initial, requestedLayout);
    const frozenStorage = structuredClone(plan.storage);
    expect(plan.storage.attachmentGeneration).toBe(1);
    expect(plan.storage.targets.map(({ target }) => target)).toEqual(['/data', '/workspace']);
    expect(
      ['worker_storage_bindings', 'worker_storage_contributors', 'sandbox_runtime_records'].map(
        (table) => initialWriter.prepare(`SELECT * FROM ${table}`).all()
      )
    ).toEqual(before);
    expect(
      getWorkerStoragePlacement({ sqlite: initialWriter }, { createAttemptId: f.attempt.attemptId })
    ).toBeNull();
    initialWriter.close();

    const { deploymentId: _deployment, ...selectedCommand } = f.command;
    const fullResult = await f.write(
      selected
        ? { ...selectedCommand, kind: 'reserve-existing', layout: requestedLayout }
        : { ...f.command, layout: requestedLayout }
    );
    expect(projectWorkerStorageResult(fullResult)).toEqual(frozenStorage);
    expect(fullResult).toMatchObject({ state: 'reserved', attachmentGeneration: 1, revision: 2 });
    await shutdownControlStoreWorkerClient();
    const reader = new Database(f.path, { fileMustExist: true, readonly: true });
    try {
      const original = getWorkerStoragePlacement(
        { sqlite: reader },
        { createAttemptId: f.attempt.attemptId }
      );
      expect(original).toMatchObject({
        storageRef: f.storageRef,
        writerGeneration: 1,
        releaseProofRef: null,
      });
      const binding = getWorkerStorageBinding(
        { sqlite: reader },
        { storageRef: original!.storageRef }
      )!;
      expect(projectWorkerStorageResult(binding)).toEqual(frozenStorage);
      expect(binding.targets.filter(({ active }) => active).map(({ target }) => target)).toEqual([
        '/data',
        '/workspace',
      ]);
      if (selected) {
        const oldWorkspace = initial.targets.find(({ target }) => target === '/workspace')!;
        const oldObsolete = initial.targets.find(({ target }) => target === '/obsolete')!;
        expect(binding.targets.find(({ target }) => target === '/workspace')).toEqual(oldWorkspace);
        expect(binding.targets.find(({ target }) => target === '/obsolete')).toEqual({
          ...oldObsolete,
          active: false,
        });
      }
      expect(reader.prepare('SELECT count(*) AS count FROM sandbox_runtime_records').get()).toEqual(
        { count: 1 }
      );
      expect(
        reader.prepare('SELECT count(*) AS count FROM worker_storage_contributors').get()
      ).toEqual({ count: 1 });
    } finally {
      reader.close();
    }
  }
});

/** Runs the first A4.1 identity predicate on the admitted Native writer and retained bytes. */
it('A4.1 retains a Core-issued Sandbox identity on a new association after FULL commit and reopen', async () => {
  const { path, storageRef, command, attempt, write } = await admittedPlacementFixture();
  const reserved = await write();
  // The independent connection observes actual committed bytes, not a writer-return-only fixture.
  const reader = new Database(path, { fileMustExist: true, readonly: true });
  let row: Record<string, unknown>;
  try {
    row = reader
      .prepare('SELECT * FROM worker_storage_bindings WHERE storage_ref = ?')
      .get(storageRef) as Record<string, unknown>;
    expect(row).toMatchObject({
      storage_ref: storageRef,
      state: 'reserved',
      attachment_generation: 1,
    });
    expect(
      reader
        .prepare('SELECT count(*) AS count FROM worker_storage_contributors WHERE storage_ref = ?')
        .get(storageRef)
    ).toEqual({ count: 1 });
  } finally {
    reader.close();
  }
  await shutdownControlStoreWorkerClient();
  const reopened = new Database(path, { fileMustExist: true, readonly: true });
  try {
    expect(
      reopened
        .prepare('SELECT * FROM worker_storage_bindings WHERE storage_ref = ?')
        .get(storageRef)
    ).toEqual(row);
    expect(row.sandbox_id).toEqual(
      expect.stringMatching(
        /^sbx_[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
      )
    );
    expect(reserved).toMatchObject({ sandboxId: row.sandbox_id });
    const claim = getWorkerStoragePlacement(
      { sqlite: reopened },
      { createAttemptId: attempt.attemptId }
    );
    expect(claim).toMatchObject({
      schemaVersion: 1,
      runtimeTargetId: command.runtimeTargetId,
      storageRef,
      writerGeneration: reserved.attachmentGeneration,
      originHostEpochId: command.placement.target.originHostEpochId,
      providerGatewayRef: command.placement.providerGatewayRef,
      providerWorkspace: command.placement.providerWorkspace,
      providerMappingVersion: 1,
      createAttemptId: attempt.attemptId,
      createOperationId: command.placement.createOperationId,
      createPayloadDigest: command.placement.createPayloadDigest,
      createPrincipalRef: command.placement.createPrincipalRef,
      createDeadline: command.placement.createDeadline,
      providerRequestUuid: command.placement.providerRequestUuid,
      providerNativeId: null,
      releaseProofRef: null,
    });
    expect(claim?.sandboxRuntimeId).toMatch(/^sbxi_/);
    expect(claim?.providerAddress).toBe(workerStorageProviderAddress(claim!.sandboxRuntimeId));
    expect(listHeldWorkerStoragePlacements({ sqlite: reopened }, claim!)).toEqual([claim]);
    expect(workerStorageProviderAddress('sbxi_019af584-1234-7abc-8123-456789abcdef')).toBe(
      'nh-keplbp5c6sa3ohuf'
    );
  } finally {
    reopened.close();
  }
});

/** Faults the real SQLite writes after the existing Core acknowledgement, then checks independent reopened bytes. */
it('A4.2 commits claim, CAS and contributor together and rolls back either claim or contributor write faults', async () => {
  for (const faultTable of ['sandbox_runtime_records', 'worker_storage_contributors']) {
    const fixture = await admittedPlacementFixture();
    await expect(
      fixture.write(fixture.command, testEntityId('attempt', 'uncommitted-a4-attempt'))
    ).rejects.toBeDefined();
    const injector = new Database(fixture.path, { fileMustExist: true });
    try {
      injector.exec(`CREATE TRIGGER a4_write_fault BEFORE INSERT ON ${faultTable}
        BEGIN SELECT RAISE(ABORT, 'A4 fixture write fault'); END`);
    } finally {
      injector.close();
    }
    await expect(fixture.write()).rejects.toBeDefined();
    await shutdownControlStoreWorkerClient();
    const independent = new Database(fixture.path, { fileMustExist: true });
    try {
      for (const table of [
        'worker_storage_bindings',
        'worker_storage_contributors',
        'sandbox_runtime_records',
      ])
        expect(independent.prepare(`SELECT count(*) AS count FROM ${table}`).get()).toEqual({
          count: 0,
        });
      expect(
        requireSchedulerExecutionAttempt(fixture.coreDb, fixture.attempt.attemptId).phase
      ).toBe('open');
      independent.exec('DROP TRIGGER a4_write_fault');
    } finally {
      independent.close();
    }
    const reopened = await fixture.reopen();
    const reserved = await reopened.value.owner.writeStorageAttachment(fixture.command, {
      attemptId: fixture.attempt.attemptId,
      verifyBeforePost: () =>
        requireSchedulerExecutionAttempt(fixture.coreDb, fixture.attempt.attemptId).phase ===
        'open',
    });
    const reader = new Database(fixture.path, { fileMustExist: true, readonly: true });
    try {
      expect(
        getWorkerStorageBinding({ sqlite: reader }, { storageRef: fixture.storageRef })
      ).toEqual(reserved);
      expect(
        getWorkerStoragePlacement(
          { sqlite: reader },
          { createAttemptId: fixture.attempt.attemptId }
        )
      ).toMatchObject({
        storageRef: fixture.storageRef,
        writerGeneration: 1,
        releaseProofRef: null,
      });
      expect(
        reader.prepare('SELECT count(*) AS count FROM worker_storage_contributors').get()
      ).toEqual({ count: 1 });
    } finally {
      reader.close();
    }
    await shutdownControlStoreWorkerClient();
  }
});

/** Uses the production preparation entry with its real Core/Workspace holds and exact resolved create handoff. */
it('A4.2 requires the original handoff and carries its Gateway and request through the production attachment entry', async () => {
  const fixture = await admittedPlacementFixture();
  const facts = fixture.command;
  const input = {
    agentSessionId: facts.agentSessionId,
    deploymentId: facts.deploymentId,
    layout: facts.layout,
    now: facts.now,
    purpose: facts.purpose,
    responsibleUserId: facts.responsibleUserId,
    runtimeTargetId: facts.runtimeTargetId,
    threadId: facts.threadId,
    workspaceId: facts.workspaceId,
    authorizeContributor: () => true,
  };
  const { placement: _missing, ...withoutHandoff } = fixture.runtimeOwner;
  await expect(
    createAndReserveWorkerStorageAttachment(fixture.coreDb, input, withoutHandoff)
  ).rejects.toMatchObject({ code: 'authorization_denied' });
  await expect(
    createAndReserveWorkerStorageAttachment(
      fixture.coreDb,
      { ...input, now: 'not-a-clock' },
      fixture.runtimeOwner
    )
  ).rejects.toMatchObject({ code: 'authorization_denied' });
  const reserved = await createAndReserveWorkerStorageAttachment(
    fixture.coreDb,
    input,
    fixture.runtimeOwner
  );
  const reader = new Database(fixture.path, { fileMustExist: true, readonly: true });
  try {
    expect(
      getWorkerStoragePlacement({ sqlite: reader }, { createAttemptId: fixture.attempt.attemptId })
    ).toMatchObject({
      storageRef: reserved.storageRef,
      writerGeneration: reserved.attachmentGeneration,
      originHostEpochId: facts.placement.target.originHostEpochId,
      providerGatewayRef: facts.placement.providerGatewayRef,
      providerWorkspace: facts.placement.providerWorkspace,
      providerMappingVersion: 1,
      createOperationId: facts.placement.createOperationId,
      createPayloadDigest: facts.placement.createPayloadDigest,
      createPrincipalRef: facts.placement.createPrincipalRef,
      createDeadline: facts.placement.createDeadline,
      providerRequestUuid: facts.placement.providerRequestUuid,
    });
    expect(reader.prepare('SELECT count(*) AS count FROM worker_storage_bindings').get()).toEqual({
      count: 1,
    });
  } finally {
    reader.close();
  }
});

/** Exercises the original-scope reader and bind-once evidence path, without substituting a provider receipt. */
it('A4.5 reopens the original scope and binds only matching native evidence once after current readiness changes', async () => {
  const fixture = await admittedPlacementFixture();
  const reserved = await fixture.write();
  await shutdownControlStoreWorkerClient();
  const reader = new Database(fixture.path, { fileMustExist: true });
  let original: WorkerStoragePlacementRecord;
  try {
    original = getWorkerStoragePlacement(
      { sqlite: reader },
      { createAttemptId: fixture.attempt.attemptId }
    )!;
    reader
      .prepare(
        `UPDATE nanohost_runtime_targets SET connection_generation = 2, physical_epoch = ? WHERE target_id = ?`
      )
      .run(testEntityId('hepoch', 'a4-successor-origin'), fixture.command.runtimeTargetId);
  } finally {
    reader.close();
  }
  const reopened = await fixture.reopen();
  const owner = {
    ...fixture.runtimeOwner,
    read: reopened.value.owner.read,
    write: reopened.value.owner.writeStorageAttachment,
  };
  await expect(
    bindWorkerStoragePlacementNativeId(
      fixture.coreDb,
      {
        original: { ...original, providerWorkspace: 'new-default-workspace' },
        providerNativeId: 'foreign-native-object',
      },
      owner
    )
  ).rejects.toMatchObject({ code: 'storage_fenced' });
  await expect(
    bindWorkerStoragePlacementNativeId(
      fixture.coreDb,
      {
        original: { ...original, originHostEpochId: testEntityId('hepoch', 'a4-successor-origin') },
        providerNativeId: 'foreign-native-object',
      },
      owner
    )
  ).rejects.toMatchObject({ code: 'storage_fenced' });
  const bound = await bindWorkerStoragePlacementNativeId(
    fixture.coreDb,
    { original, providerNativeId: 'original-native-object' },
    owner
  );
  expect(bound).toEqual({ ...original, providerNativeId: 'original-native-object' });
  expect(
    await bindWorkerStoragePlacementNativeId(
      fixture.coreDb,
      { original, providerNativeId: 'original-native-object' },
      owner
    )
  ).toEqual(bound);
  await expect(
    bindWorkerStoragePlacementNativeId(
      fixture.coreDb,
      { original, providerNativeId: 'replacement-native-object' },
      owner
    )
  ).rejects.toMatchObject({ code: 'storage_fenced' });
  await shutdownControlStoreWorkerClient();
  const independent = new Database(fixture.path, { fileMustExist: true, readonly: true });
  try {
    expect(
      getWorkerStoragePlacement(
        { sqlite: independent },
        { sandboxRuntimeId: original.sandboxRuntimeId }
      )
    ).toEqual(bound);
    expect(
      getWorkerStorageBinding({ sqlite: independent }, { storageRef: fixture.storageRef })
    ).toEqual(reserved);
    expect(listHeldWorkerStoragePlacements({ sqlite: independent }, original)).toEqual([bound]);
    expect(
      listHeldWorkerStoragePlacements(
        { sqlite: independent },
        {
          providerGatewayRef: original.providerGatewayRef,
          providerWorkspace: 'new-default-workspace',
        }
      )
    ).toEqual([]);
    expect(
      independent.prepare('SELECT count(*) AS count FROM sandbox_runtime_records').get()
    ).toEqual({ count: 1 });
  } finally {
    independent.close();
  }
  const corrupt = new Database(fixture.path, { fileMustExist: true });
  try {
    corrupt
      .prepare(
        'UPDATE sandbox_runtime_records SET release_proof_ref = ? WHERE sandbox_runtime_id = ?'
      )
      .run('', original.sandboxRuntimeId);
    expect(() => listHeldWorkerStoragePlacements({ sqlite: corrupt }, original)).toThrow(
      'Worker storage placement record is invalid.'
    );
  } finally {
    corrupt.close();
  }
});

/** Activation may acknowledge only the held incarnation's original carriage, never a caller's substitute. */
it.each(['wrong-carriage', 'missing-claim'] as const)(
  'C1 fences activation with %s',
  async (fault) => {
    const f = await admittedPlacementFixture();
    const reserved = await f.write();
    await shutdownControlStoreWorkerClient();
    const editor = new Database(f.path, { fileMustExist: true });
    try {
      if (fault === 'missing-claim')
        editor
          .prepare('DELETE FROM sandbox_runtime_records WHERE storage_ref = ?')
          .run(reserved.storageRef);
    } finally {
      editor.close();
    }
    const admitted = await f.reopen();
    const input = {
      attachmentGeneration: reserved.attachmentGeneration,
      expectedRevision: reserved.revision,
      storageRef: reserved.storageRef,
      sandboxBindingRef:
        fault === 'wrong-carriage'
          ? 'unrelated-carriage'
          : f.command.placement.projection.sandboxBindingRef,
      targets: reserved.targets
        .filter((target) => target.active)
        .map((target) => ({ ...target, initialized: true })),
      now: f.command.now,
    };
    /** Check the full group even when an owner fault has removed the claim. */
    const snapshot = () => {
      const sqlite = new Database(f.path, { fileMustExist: true, readonly: true });
      try {
        return {
          binding: getWorkerStorageBinding({ sqlite }, { storageRef: reserved.storageRef }),
          claims: sqlite.prepare('SELECT * FROM sandbox_runtime_records').all(),
          contributors: sqlite.prepare('SELECT * FROM worker_storage_contributors').all(),
        };
      } finally {
        sqlite.close();
      }
    };
    const before = snapshot();
    let result: unknown;
    let refusal: unknown;
    try {
      result = await admitted.value.owner.writeStorageAttachment(
        { ...input, kind: 'activate' },
        {
          attemptId: f.attempt.attemptId,
          verifyBeforePost: () =>
            requireSchedulerExecutionAttempt(f.coreDb, f.attempt.attemptId).phase === 'open',
        }
      );
    } catch (error) {
      refusal = error;
    }
    expect(
      snapshot(),
      'Mismatched or missing original authority must not activate the holder.'
    ).toEqual(before);
    expect(result).toBeUndefined();
    expect(refusal).toMatchObject({ code: 'storage_fenced' });
    const owner = {
      ...f.runtimeOwner,
      read: admitted.value.owner.read,
      write: admitted.value.owner.writeStorageAttachment,
    };
    await expect(
      activatePublicWorkerStorageAttachment(f.coreDb, input, owner)
    ).rejects.toMatchObject({ code: 'storage_fenced' });
    expect(snapshot()).toEqual(before);
    if (fault === 'wrong-carriage') {
      // Initialization evidence is a supplied metadata-boundary premise, not a claim of an actual Host mount.
      const attached = await activatePublicWorkerStorageAttachment(
        f.coreDb,
        { ...input, sandboxBindingRef: f.command.placement.projection.sandboxBindingRef },
        owner
      );
      expect(attached).toMatchObject({
        state: 'attached',
        currentSandboxBindingRef: f.command.placement.projection.sandboxBindingRef,
        attachmentGeneration: reserved.attachmentGeneration,
        revision: reserved.revision + 1,
      });
      const after = snapshot();
      expect(after.binding).toEqual(attached);
      expect(after.claims).toEqual(before.claims);
      expect(after.contributors).toEqual(before.contributors);
    }
    await shutdownControlStoreWorkerClient();
  }
);

/** Current Workspace authority does not transfer activation authority from the original create attempt. */
it('C1 public activation refuses another live attempt for the same held carriage', async () => {
  const f = await admittedPlacementFixture();
  const reserved = await f.write();
  const entry = await createTestQueueEntry(f.coreDb, {
    workspaceId: f.command.workspaceId,
    threadId: testEntityId('th', 'c1-activation-other'),
    backendId: 'nanohost',
    queueEntryId: 'queue-c1-activation-other',
    requestedAgentId: 'agent_worker',
    text: 'Do not activate another attempt writer.',
    triggerActor: { kind: 'user', id: ensureLocalUser(f.coreDb) },
    turnId: testEntityId('tu', 'c1-activation-other'),
  });
  const attempt = createSchedulerExecutionAttempt(f.coreDb, {
    entry,
    preparationInput: { admission: entry },
  });
  let result: unknown;
  let refusal: unknown;
  try {
    result = await activatePublicWorkerStorageAttachment(
      f.coreDb,
      {
        attachmentGeneration: reserved.attachmentGeneration,
        expectedRevision: reserved.revision,
        storageRef: reserved.storageRef,
        sandboxBindingRef: f.command.placement.projection.sandboxBindingRef,
        targets: reserved.targets.map((target) => ({ ...target, initialized: true })),
        now: f.command.now,
      },
      {
        ...f.runtimeOwner,
        attemptId: attempt.attemptId,
        isCurrentAttempt: () =>
          requireSchedulerExecutionAttempt(f.coreDb, attempt.attemptId).phase === 'open',
      }
    );
  } catch (error) {
    refusal = error;
  }
  await shutdownControlStoreWorkerClient();
  const sqlite = new Database(f.path, { fileMustExist: true, readonly: true });
  try {
    expect(getWorkerStorageBinding({ sqlite }, { storageRef: reserved.storageRef })).toEqual(
      reserved
    );
    expect(result).toBeUndefined();
    expect(refusal).toMatchObject({ code: 'storage_fenced' });
    expect(
      getWorkerStoragePlacement({ sqlite }, { createAttemptId: f.attempt.attemptId })
    ).toMatchObject({ writerGeneration: 1, releaseProofRef: null });
    expect(
      getWorkerStoragePlacement({ sqlite }, { createAttemptId: attempt.attemptId })
    ).toBeNull();
  } finally {
    sqlite.close();
  }
});

/** A legal idle owner isolates proposed-contributor authority from retirement or selection filtering. */
it('C1 Native reserve requires permission for the proposed contributor as well as the old Thread', async () => {
  const f = await admittedPlacementFixture();
  await shutdownControlStoreWorkerClient();
  const sqlite = new Database(f.path, { fileMustExist: true });
  let idle: NonNullable<ReturnType<typeof getWorkerStorageBinding>>;
  try {
    idle = createWorkerStorageBinding({ sqlite }, f.command);
  } finally {
    sqlite.close();
  }
  const threadId = testEntityId('th', 'c1-proposed');
  const entry = await createTestQueueEntry(f.coreDb, {
    workspaceId: f.command.workspaceId,
    threadId,
    backendId: 'nanohost',
    queueEntryId: 'queue-c1-proposed',
    requestedAgentId: 'agent_worker',
    text: 'Reserve for the proposed Thread.',
    triggerActor: { kind: 'user', id: ensureLocalUser(f.coreDb) },
    turnId: testEntityId('tu', 'c1-proposed'),
  });
  const attempt = createSchedulerExecutionAttempt(f.coreDb, {
    entry,
    preparationInput: { admission: entry },
  });
  const { kind: _kind, deploymentId: _deployment, ...facts } = f.command;
  const proposed = {
    ...facts,
    threadId,
    agentSessionId: testEntityId('as', 'c1-proposed'),
    expectedRevision: idle.revision,
  };
  const contributor = prepareWorkerStorageContributor(
    idle,
    { ...proposed, authorizeContributor: () => true },
    f.command.now,
    1
  );
  const command = {
    ...proposed,
    kind: 'reserve-existing' as const,
    placement: { ...f.command.placement, createAttemptId: attempt.attemptId },
    authorizedContributorRefs: [...f.command.authorizedContributorRefs],
  };
  const admitted = await f.reopen();
  const authority = {
    attemptId: attempt.attemptId,
    verifyBeforePost: () =>
      requireSchedulerExecutionAttempt(f.coreDb, attempt.attemptId).phase === 'open',
  };
  await expect(
    admitted.value.owner.writeStorageAttachment(command, authority)
  ).rejects.toMatchObject({ code: 'authorization_denied' });
  const before = new Database(f.path, { fileMustExist: true, readonly: true });
  try {
    expect(getWorkerStorageBinding({ sqlite: before }, { storageRef: idle.storageRef })).toEqual(
      idle
    );
    expect(before.prepare('SELECT count(*) AS count FROM sandbox_runtime_records').get()).toEqual({
      count: 0,
    });
    expect(
      before.prepare('SELECT count(*) AS count FROM worker_storage_contributors').get()
    ).toEqual({ count: 0 });
  } finally {
    before.close();
  }
  const reserved = await admitted.value.owner.writeStorageAttachment(
    {
      ...command,
      authorizedContributorRefs: [...command.authorizedContributorRefs, contributor.contributorRef],
    },
    authority
  );
  await shutdownControlStoreWorkerClient();
  const independent = new Database(f.path, { fileMustExist: true, readonly: true });
  try {
    expect(
      getWorkerStorageBinding({ sqlite: independent }, { storageRef: idle.storageRef })
    ).toEqual(reserved);
    expect(reserved).toMatchObject({
      revision: idle.revision + 1,
      attachmentGeneration: 1,
      state: 'reserved',
      contributors: [{ contributorRef: contributor.contributorRef, threadId }],
    });
    expect(
      getWorkerStorageParticipant(
        { sqlite: independent },
        { admissionAttemptId: command.placement.createAttemptId }
      )
    ).toMatchObject({ threadId });
    expect(
      independent.prepare('SELECT count(*) AS count FROM sandbox_runtime_records').get()
    ).toEqual({ count: 1 });
  } finally {
    independent.close();
  }
});

/** Equal frozen selected calls receive different provenance from the actual transaction, not from metadata equality. */
it('FIRST-COMMIT distinguishes the selected-idle winner from identical original-key readback', async () => {
  const f = await admittedPlacementFixture();
  await shutdownControlStoreWorkerClient();
  const sqlite = new Database(f.path, { fileMustExist: true });
  let idle: NonNullable<ReturnType<typeof getWorkerStorageBinding>>;
  try {
    idle = createWorkerStorageBinding({ sqlite }, f.command);
  } finally {
    sqlite.close();
  }
  const admitted = await f.reopen();
  const input = {
    agentSessionId: f.command.agentSessionId,
    runtimeTargetId: f.command.runtimeTargetId,
    storageRef: f.storageRef,
    expectedRevision: idle.revision,
    workspaceId: f.command.workspaceId,
    threadId: f.command.threadId,
    responsibleUserId: f.command.responsibleUserId,
    purpose: f.command.purpose,
    layout: f.command.layout,
    now: f.command.now,
    authorizeContributor: () => true,
  };
  const owner = { ...f.runtimeOwner, read: admitted.value.owner.read };
  let entered!: () => void;
  const atPost = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let historical: WorkerStorageReservationAcknowledgement | undefined;
  let first: WorkerStorageReservationAcknowledgement | undefined;
  let delayedInput: ControlWorkerStorageInput | undefined;
  let firstInput: ControlWorkerStorageInput | undefined;
  const pending = reservePublicWorkerStorageAttachment(f.coreDb, input, {
    ...owner,
    write: async (command, authority) => {
      if (command.kind !== 'reserve-existing') throw new Error('Expected selected reservation.');
      delayedInput = structuredClone(command);
      entered();
      await gate;
      historical = await admitted.value.owner.writeStorageReservation(command, authority);
      return historical.binding;
    },
  }).then(
    (binding) => ({ binding, error: undefined }),
    (error: unknown) => ({ binding: undefined, error })
  );
  try {
    await atPost;
    const winner = await reservePublicWorkerStorageAttachment(f.coreDb, input, {
      ...owner,
      write: async (command, authority) => {
        if (command.kind !== 'reserve-existing') throw new Error('Expected selected reservation.');
        firstInput = structuredClone(command);
        first = await admitted.value.owner.writeStorageReservation(command, authority);
        return first.binding;
      },
    });
    expect(delayedInput).toEqual(firstInput);
    expect(firstInput).toMatchObject({ expectedRevision: idle.revision });
    release();
    const recovered = await pending;
    expect(recovered.error).toBeUndefined();
    expect(recovered.binding).toEqual(winner);
    expect(first!.binding).toEqual(historical!.binding);
    expect([first!.firstCommit, historical!.firstCommit]).toEqual([true, false]);
    expect(ControlWorkerStorageResultSchema.safeParse(first).success).toBe(true);
    for (const invalid of [
      { binding: winner },
      { binding: winner, firstCommit: null },
      { binding: winner, firstCommit: 'true' },
      { binding: winner, firstCommit: true, unexpected: true },
    ])
      expect(ControlWorkerStorageResultSchema.safeParse(invalid).success).toBe(false);
    if (delayedInput!.kind !== 'reserve-existing')
      throw new Error('Expected selected reservation.');
    const ordinary = await admitted.value.owner.writeStorageAttachment(delayedInput, {
      attemptId: f.attempt.attemptId,
      verifyBeforePost: () =>
        requireSchedulerExecutionAttempt(f.coreDb, f.attempt.attemptId).phase === 'open',
    });
    expect(ordinary).toEqual(winner);
    expect(Object.hasOwn(ordinary, 'firstCommit')).toBe(false);
    await shutdownControlStoreWorkerClient();
    const reader = new Database(f.path, { fileMustExist: true, readonly: true });
    try {
      expect(getWorkerStorageBinding({ sqlite: reader }, { storageRef: f.storageRef })).toEqual(
        winner
      );
      for (const table of [
        'worker_storage_bindings',
        'worker_storage_contributors',
        'sandbox_runtime_records',
      ])
        expect(reader.prepare(`SELECT count(*) AS count FROM ${table}`).get()).toEqual({
          count: 1,
        });
      expect(
        getWorkerStoragePlacement({ sqlite: reader }, { createAttemptId: f.attempt.attemptId })
      ).toMatchObject({ storageRef: f.storageRef, writerGeneration: 1 });
    } finally {
      reader.close();
    }
  } finally {
    release();
    await pending;
  }
});

/** Losing the actual FULL reply does not assign the unobserved first-commit fact to the reopened invocation. */
it('FIRST-COMMIT never transfers lost-reply provenance to reopened or failed calls', async () => {
  placementCommit.enabled = true;
  placementCommit.worker = undefined;
  const gate = new Int32Array(placementCommit.gate);
  gate.fill(0);
  new Uint8Array(placementCommit.attempt).fill(0);
  const f = await admittedPlacementFixture();
  const command = {
    ...f.command,
    placement: { ...f.command.placement, providerRequestUuid: null },
  };
  const authority = {
    attemptId: f.attempt.attemptId,
    verifyBeforePost: () =>
      requireSchedulerExecutionAttempt(f.coreDb, f.attempt.attemptId).phase === 'open',
  };
  Buffer.from(f.attempt.attemptId, 'ascii').copy(Buffer.from(placementCommit.attempt));
  Atomics.store(gate, 0, 1);
  const pending = f.admitted.value.owner.writeStorageReservation(command, authority).then(
    (acknowledgement) => ({ acknowledgement, error: undefined }),
    (error: unknown) => ({ acknowledgement: undefined, error })
  );
  try {
    await vi.waitFor(() => expect(Atomics.load(gate, 1)).toBe(1), { timeout: 5000 });
    expect(Atomics.load(gate, 5)).toBe(2);
    Atomics.store(gate, 2, 1);
    Atomics.notify(gate, 2);
    await vi.waitFor(() => expect(Atomics.load(gate, 1)).toBe(2), { timeout: 5000 });
    expect(placementCommit.worker).toBeDefined();
    await placementCommit.worker!.terminate();
    const unknown = await pending;
    expect(unknown.error).toMatchObject({ commit: 'unknown' });
    expect(unknown.acknowledgement).toBeUndefined();
    placementCommit.enabled = false;
    Atomics.store(gate, 0, 0);
    await shutdownControlStoreWorkerClient();
    const reopened = await f.reopen();
    const readback = await reopened.value.owner.writeStorageReservation(command, authority);
    expect(readback.firstCommit).toBe(false);
    expect(await reopened.value.owner.writeStorageAttachment(command, authority)).toEqual(
      readback.binding
    );
    await expect(
      reopened.value.owner.writeStorageReservation(
        {
          ...command,
          placement: { ...command.placement, createPayloadDigest: `sha256:${'d'.repeat(64)}` },
        },
        authority
      )
    ).rejects.toMatchObject({ code: 'storage_fenced' });
    await shutdownControlStoreWorkerClient();
    const reader = new Database(f.path, { fileMustExist: true, readonly: true });
    try {
      expect(getWorkerStorageBinding({ sqlite: reader }, { storageRef: f.storageRef })).toEqual(
        readback.binding
      );
      expect(
        getWorkerStoragePlacement({ sqlite: reader }, { createAttemptId: f.attempt.attemptId })
      ).toMatchObject({ writerGeneration: 1, providerRequestUuid: null });
      for (const table of [
        'worker_storage_bindings',
        'worker_storage_contributors',
        'sandbox_runtime_records',
      ])
        expect(reader.prepare(`SELECT count(*) AS count FROM ${table}`).get()).toEqual({
          count: 1,
        });
    } finally {
      reader.close();
    }
  } finally {
    placementCommit.enabled = false;
    Atomics.store(gate, 0, 0);
    for (const permit of [2, 3]) {
      Atomics.store(gate, permit, 1);
      Atomics.notify(gate, permit);
    }
    await pending;
  }
});

/** A prior read is a first-write guard, not evidence that the original attempt did not commit meanwhile. */
it('C3 recovers a public reserve overlap after its captured idle prior has changed', async () => {
  const f = await admittedPlacementFixture();
  await shutdownControlStoreWorkerClient();
  const sqlite = new Database(f.path, { fileMustExist: true });
  let idle: NonNullable<ReturnType<typeof getWorkerStorageBinding>>;
  try {
    idle = createWorkerStorageBinding({ sqlite }, f.command);
  } finally {
    sqlite.close();
  }
  const admitted = await f.reopen();
  const input = {
    agentSessionId: f.command.agentSessionId,
    runtimeTargetId: f.command.runtimeTargetId,
    storageRef: f.storageRef,
    expectedRevision: idle.revision,
    workspaceId: f.command.workspaceId,
    threadId: f.command.threadId,
    responsibleUserId: f.command.responsibleUserId,
    purpose: f.command.purpose,
    layout: f.command.layout,
    now: f.command.now,
    authorizeContributor: () => true,
  };
  let entered!: () => void;
  const atPost = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const owner = {
    ...f.runtimeOwner,
    read: admitted.value.owner.read,
    write: admitted.value.owner.writeStorageAttachment,
  };
  const pending = reservePublicWorkerStorageAttachment(f.coreDb, input, {
    ...owner,
    write: async (command, authority) => {
      entered();
      await gate;
      return owner.write(command, authority);
    },
  }).then(
    (binding) => ({ binding, error: undefined }),
    (error: unknown) => ({ binding: undefined, error })
  );
  try {
    await atPost;
    const winner = await reservePublicWorkerStorageAttachment(f.coreDb, input, owner);
    release();
    const recovered = await pending;
    expect(recovered.error).toBeUndefined();
    expect(recovered.binding).toEqual(winner);
    await shutdownControlStoreWorkerClient();
    const reader = new Database(f.path, { fileMustExist: true, readonly: true });
    try {
      expect(getWorkerStorageBinding({ sqlite: reader }, { storageRef: f.storageRef })).toEqual(
        winner
      );
      expect(
        getWorkerStoragePlacement({ sqlite: reader }, { createAttemptId: f.attempt.attemptId })
      ).toMatchObject({
        storageRef: winner.storageRef,
        writerGeneration: 1,
        originHostEpochId: f.command.placement.target.originHostEpochId,
      });
      for (const table of [
        'worker_storage_bindings',
        'worker_storage_contributors',
        'sandbox_runtime_records',
      ])
        expect(reader.prepare(`SELECT count(*) AS count FROM ${table}`).get()).toEqual({
          count: 1,
        });
    } finally {
      reader.close();
    }
  } finally {
    release();
    await pending;
  }
});

/** A lost reply retains the original epoch; neither stale connection generation nor a refreshed epoch changes that history. */
it.each(['stale-generation', 'refreshed-epoch'] as const)(
  'C3 recovers public lost-reply create with %s',
  async (context) => {
    placementCommit.enabled = true;
    placementCommit.worker = undefined;
    const gate = new Int32Array(placementCommit.gate);
    gate.fill(0);
    new Uint8Array(placementCommit.attempt).fill(0);
    const f = await admittedPlacementFixture();
    Buffer.from(f.attempt.attemptId, 'ascii').copy(Buffer.from(placementCommit.attempt));
    const input = {
      agentSessionId: f.command.agentSessionId,
      runtimeTargetId: f.command.runtimeTargetId,
      deploymentId: f.command.deploymentId,
      workspaceId: f.command.workspaceId,
      threadId: f.command.threadId,
      responsibleUserId: f.command.responsibleUserId,
      purpose: f.command.purpose,
      layout: f.command.layout,
      now: f.command.now,
      authorizeContributor: () => true,
    };
    Atomics.store(gate, 0, 1);
    const pending = createAndReserveWorkerStorageAttachment(f.coreDb, input, f.runtimeOwner).then(
      (binding) => ({ binding, error: undefined }),
      (error: unknown) => ({ binding: undefined, error })
    );
    try {
      await vi.waitFor(() => expect(Atomics.load(gate, 1)).toBe(1), { timeout: 5000 });
      Atomics.store(gate, 2, 1);
      Atomics.notify(gate, 2);
      await vi.waitFor(() => expect(Atomics.load(gate, 1)).toBe(2), { timeout: 5000 });
      expect(Atomics.load(gate, 5)).toBe(2);
      const reader = new Database(f.path, { fileMustExist: true, readonly: true });
      let original: WorkerStoragePlacementRecord;
      let binding: NonNullable<ReturnType<typeof getWorkerStorageBinding>>;
      try {
        original = getWorkerStoragePlacement(
          { sqlite: reader },
          { createAttemptId: f.attempt.attemptId }
        )!;
        binding = getWorkerStorageBinding({ sqlite: reader }, { storageRef: original.storageRef })!;
      } finally {
        reader.close();
      }
      expect(placementCommit.worker).toBeDefined();
      await placementCommit.worker!.terminate();
      expect((await pending).error).toMatchObject({ commit: 'unknown' });
      placementCommit.enabled = false;
      Atomics.store(gate, 0, 0);
      await shutdownControlStoreWorkerClient();
      const editor = new Database(f.path, { fileMustExist: true });
      let target: NonNullable<ReturnType<typeof getNanoHostRuntimeTarget>>;
      try {
        editor
          .prepare(
            'UPDATE nanohost_runtime_targets SET connection_generation = 2, physical_epoch = ? WHERE target_id = ?'
          )
          .run(
            context === 'refreshed-epoch'
              ? testEntityId('hepoch', 'c3-current-epoch')
              : original.originHostEpochId,
            f.command.runtimeTargetId
          );
        target = getNanoHostRuntimeTarget({ sqlite: editor }, f.command.runtimeTargetId)!;
      } finally {
        editor.close();
      }
      const admitted = await f.reopen();
      const owner = {
        ...f.runtimeOwner,
        target: context === 'refreshed-epoch' ? target : f.runtimeOwner.target,
        read: admitted.value.owner.read,
        write: admitted.value.owner.writeStorageAttachment,
      };
      expect(await createAndReserveWorkerStorageAttachment(f.coreDb, input, owner)).toEqual(
        binding
      );
      await shutdownControlStoreWorkerClient();
      const independent = new Database(f.path, { fileMustExist: true, readonly: true });
      try {
        expect(
          getWorkerStoragePlacement(
            { sqlite: independent },
            { createAttemptId: f.attempt.attemptId }
          )
        ).toEqual(original);
        expect(
          getWorkerStorageBinding({ sqlite: independent }, { storageRef: original.storageRef })
        ).toEqual(binding);
        expect(
          independent.prepare('SELECT count(*) AS count FROM sandbox_runtime_records').get()
        ).toEqual({ count: 1 });
      } finally {
        independent.close();
      }
    } finally {
      placementCommit.enabled = false;
      Atomics.store(gate, 0, 0);
      for (const permit of [2, 3]) {
        Atomics.store(gate, permit, 1);
        Atomics.notify(gate, permit);
      }
      await pending;
    }
  }
);

/** A held original claim is not authority to reinterpret its session, Thread, layout or carriage. */
it.each(['session', 'thread', 'layout', 'projection'] as const)(
  'C2 fences changed %s on a held public create replay',
  async (changed) => {
    const f = await admittedPlacementFixture();
    const input = {
      agentSessionId: f.command.agentSessionId,
      runtimeTargetId: f.command.runtimeTargetId,
      deploymentId: f.command.deploymentId,
      workspaceId: f.command.workspaceId,
      threadId: f.command.threadId,
      responsibleUserId: f.command.responsibleUserId,
      purpose: f.command.purpose,
      layout: f.command.layout,
      now: f.command.now,
      authorizeContributor: () => true,
    };
    const reserved = await createAndReserveWorkerStorageAttachment(f.coreDb, input, f.runtimeOwner);
    /** Compare all committed holder facts, not only the number of claims. */
    const snapshot = () => {
      const sqlite = new Database(f.path, { fileMustExist: true, readonly: true });
      try {
        return {
          bindings: sqlite
            .prepare('SELECT * FROM worker_storage_bindings ORDER BY storage_ref')
            .all(),
          claims: sqlite
            .prepare('SELECT * FROM sandbox_runtime_records ORDER BY sandbox_runtime_id')
            .all(),
          contributors: sqlite
            .prepare('SELECT * FROM worker_storage_contributors ORDER BY contributor_ref')
            .all(),
        };
      } finally {
        sqlite.close();
      }
    };
    const before = snapshot();
    const replay = {
      ...input,
      ...(changed === 'session' ? { agentSessionId: testEntityId('as', 'c2-other-session') } : {}),
      ...(changed === 'thread' ? { threadId: testEntityId('th', 'c2-other-thread') } : {}),
      ...(changed === 'layout' ? { layout: { ...input.layout, uid: input.layout.uid + 1 } } : {}),
    };
    const owner =
      changed === 'projection'
        ? {
            ...f.runtimeOwner,
            placement: {
              ...f.runtimeOwner.placement!,
              projection: {
                ...f.runtimeOwner.placement!.projection,
                maxHarnesses: f.runtimeOwner.placement!.projection.maxHarnesses + 1,
              },
            },
          }
        : f.runtimeOwner;
    let recovered: unknown;
    let refusal: unknown;
    try {
      recovered = await createAndReserveWorkerStorageAttachment(f.coreDb, replay, owner);
    } catch (error) {
      refusal = error;
    }
    expect(snapshot()).toEqual(before);
    expect(
      recovered,
      'Conflicting input must not return the current holder as an exact replay.'
    ).toBeUndefined();
    expect(refusal).toMatchObject({ code: 'storage_fenced' });
    await shutdownControlStoreWorkerClient();
    const admitted = await f.reopen();
    expect(
      await createAndReserveWorkerStorageAttachment(f.coreDb, input, {
        ...f.runtimeOwner,
        read: admitted.value.owner.read,
        write: admitted.value.owner.writeStorageAttachment,
      })
    ).toEqual(reserved);
    expect(snapshot()).toEqual(before);
  }
);

/** Native evidence must match the saved request even when current handoff defaults and readiness differ. */
it('A4.5 fences mismatched request evidence for an unknown writer before binding the saved original once', async () => {
  const f = await admittedPlacementFixture();
  const reserved = await f.write();
  const unknown = await f.write({
    kind: 'mark-unknown',
    storageRef: f.storageRef,
    expectedRevision: reserved.revision,
    attachmentGeneration: reserved.attachmentGeneration,
    now: f.command.now,
  });
  await shutdownControlStoreWorkerClient();
  const setup = new Database(f.path, { fileMustExist: true });
  let original: WorkerStoragePlacementRecord;
  let target: NonNullable<ReturnType<typeof getNanoHostRuntimeTarget>>;
  try {
    original = getWorkerStoragePlacement(
      { sqlite: setup },
      { createAttemptId: f.attempt.attemptId }
    )!;
    setup
      .prepare(
        `UPDATE nanohost_runtime_targets SET connection_generation = 2, physical_epoch = ? WHERE target_id = ?`
      )
      .run(testEntityId('hepoch', 'a4-evidence-current-context'), f.command.runtimeTargetId);
    target = getNanoHostRuntimeTarget({ sqlite: setup }, f.command.runtimeTargetId)!;
  } finally {
    setup.close();
  }
  /** Read committed canonical bytes independently, including the still-held unknown writer. */
  const snapshot = () => {
    const sqlite = new Database(f.path, { fileMustExist: true, readonly: true });
    try {
      return {
        binding: getWorkerStorageBinding({ sqlite }, { storageRef: f.storageRef }),
        claims: sqlite
          .prepare('SELECT * FROM sandbox_runtime_records ORDER BY sandbox_runtime_id')
          .all(),
        contributors: sqlite
          .prepare('SELECT * FROM worker_storage_contributors ORDER BY contributor_ref')
          .all(),
      };
    } finally {
      sqlite.close();
    }
  };
  const before = snapshot();
  expect(before.binding).toEqual(unknown);
  expect(original.providerNativeId).toBeNull();
  expect(original.releaseProofRef).toBeNull();
  const admitted = await f.reopen();
  const owner: AdmittedWorkerStorageAttachment = {
    ...f.runtimeOwner,
    target,
    read: admitted.value.owner.read,
    write: admitted.value.owner.writeStorageAttachment,
    placement: {
      ...f.runtimeOwner.placement!,
      providerGatewayRef: 'changed-current-gateway',
      providerWorkspace: 'changed-current-workspace',
    },
  };
  const mismatches: { name: string; changes: Partial<WorkerStoragePlacementRecord> }[] = [
    { name: 'gateway', changes: { providerGatewayRef: owner.placement!.providerGatewayRef } },
    { name: 'workspace', changes: { providerWorkspace: owner.placement!.providerWorkspace } },
    { name: 'epoch', changes: { originHostEpochId: target.physicalEpoch } },
    { name: 'operation', changes: { createOperationId: 'different-evidence-operation' } },
    { name: 'digest', changes: { createPayloadDigest: `sha256:${'f'.repeat(64)}` } },
    { name: 'principal', changes: { createPrincipalRef: 'different-evidence-principal' } },
    {
      name: 'deadline',
      changes: {
        createDeadline: new Date(Date.parse(original.createDeadline) + 1_000).toISOString(),
      },
    },
    {
      name: 'request-uuid',
      changes: { providerRequestUuid: '00000000-0000-4000-8000-000000000005' },
    },
    { name: 'request-uuid-null', changes: { providerRequestUuid: null } },
    { name: 'generation', changes: { writerGeneration: original.writerGeneration + 1 } },
  ];
  for (const mismatch of mismatches) {
    let refusal: unknown;
    try {
      await bindWorkerStoragePlacementNativeId(
        f.coreDb,
        {
          original: { ...original, ...mismatch.changes },
          providerNativeId: `unmatched-${mismatch.name}`,
        },
        owner
      );
    } catch (error) {
      refusal = error;
    }
    expect(
      snapshot(),
      `Unmatched ${mismatch.name} evidence must not change the canonical group.`
    ).toEqual(before);
    expect(refusal, mismatch.name).toMatchObject({ code: 'storage_fenced' });
  }
  // This is evidence supplied to the private metadata boundary, not an actual SDK receipt.
  const bound = await bindWorkerStoragePlacementNativeId(
    f.coreDb,
    { original, providerNativeId: 'saved-original-native-object' },
    owner
  );
  expect(bound).toEqual({ ...original, providerNativeId: 'saved-original-native-object' });
  await shutdownControlStoreWorkerClient();
  const reopened = await f.reopen();
  const recoveredOwner = {
    ...owner,
    read: reopened.value.owner.read,
    write: reopened.value.owner.writeStorageAttachment,
  };
  expect(
    await bindWorkerStoragePlacementNativeId(
      f.coreDb,
      { original, providerNativeId: 'saved-original-native-object' },
      recoveredOwner
    )
  ).toEqual(bound);
  await expect(
    bindWorkerStoragePlacementNativeId(
      f.coreDb,
      { original, providerNativeId: 'replacement-native-object' },
      recoveredOwner
    )
  ).rejects.toMatchObject({ code: 'storage_fenced' });
  await shutdownControlStoreWorkerClient();
  const after = snapshot();
  expect(after.binding).toEqual(before.binding);
  expect(after.contributors).toEqual(before.contributors);
  const independent = new Database(f.path, { fileMustExist: true, readonly: true });
  try {
    expect(
      getWorkerStoragePlacement({ sqlite: independent }, { createAttemptId: f.attempt.attemptId })
    ).toEqual(bound);
    expect(listHeldWorkerStoragePlacements({ sqlite: independent }, original)).toEqual([bound]);
    expect(listHeldWorkerStoragePlacements({ sqlite: independent }, owner.placement!)).toEqual([]);
  } finally {
    independent.close();
  }
});

/** Identical configuration does not merge independent metadata associations or reserve another physical slot. */
it('A4.1 keeps same-configuration associations distinct without reserving another target slot', async () => {
  const f = await admittedPlacementFixture();
  const first = await f.write();
  await shutdownControlStoreWorkerClient();
  const sqlite = new Database(f.path, { fileMustExist: true });
  let second: NonNullable<ReturnType<typeof getWorkerStorageBinding>>;
  try {
    // The original owner creates metadata while the writer is quiescent; no state reset or detach is assumed.
    expect(() => {
      second = sqlite
        .transaction(() =>
          createWorkerStorageBinding(
            { sqlite },
            {
              runtimeTargetId: f.command.runtimeTargetId,
              deploymentId: f.command.deploymentId,
              workspaceId: f.command.workspaceId,
              layout: f.command.layout,
              now: f.command.now,
            }
          )
        )
        .immediate();
    }).not.toThrow();
    expect(second!).toMatchObject({
      runtimeTargetId: first.runtimeTargetId,
      deploymentId: first.deploymentId,
      workspaceId: first.workspaceId,
      state: 'idle',
      attachmentGeneration: 0,
      contributors: [],
    });
    expect(
      sqlite
        .prepare('SELECT 1 FROM worker_storage_participants WHERE storage_ref = ?')
        .get(second!.storageRef)
    ).toBeUndefined();
    expect(second!.storageRef).not.toBe(first.storageRef);
    expect(second!.sandboxId).not.toBe(first.sandboxId);
    expect(second!.sandboxId).toMatch(
      /^sbx_[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    );
    expect(second!.layout).toEqual(first.layout);
    expect(second!.layoutDigest).toBe(first.layoutDigest);
    expect(getWorkerStorageBinding({ sqlite }, { storageRef: first.storageRef })).toEqual(first);
    expect(sqlite.prepare('SELECT count(*) AS count FROM sandbox_runtime_records').get()).toEqual({
      count: 1,
    });
  } finally {
    sqlite.close();
  }
  const admitted = await f.reopen();
  const observed = admitted.value.owner.read((db) => [
    getWorkerStorageBinding({ sqlite: db }, { storageRef: first.storageRef }),
    getWorkerStorageBinding({ sqlite: db }, { storageRef: second!.storageRef }),
  ]);
  expect(observed).toMatchObject({ state: 'ready', value: [first, second!] });
  await shutdownControlStoreWorkerClient();
  const independent = new Database(f.path, { fileMustExist: true, readonly: true });
  try {
    expect(
      getWorkerStorageBinding({ sqlite: independent }, { storageRef: second!.storageRef })
    ).toEqual(second!);
    expect(
      getWorkerStorageBinding({ sqlite: independent }, { storageRef: first.storageRef })
    ).toEqual(first);
    expect(
      independent.prepare('SELECT count(*) AS count FROM worker_storage_bindings').get()
    ).toEqual({ count: 2 });
    expect(
      independent.prepare('SELECT count(*) AS count FROM sandbox_runtime_records').get()
    ).toEqual({ count: 1 });
  } finally {
    independent.close();
  }
});

/** The storage part of the B7 exit uses a new deployment and never frees the original claim. */
it('B7 refuses release and purge of the held original while a disjoint deployment reserves storage', async () => {
  const f = await admittedPlacementFixture('b7-preserved');
  const reserved = await f.write();
  const original = await f.write({
    kind: 'mark-unknown',
    storageRef: f.storageRef,
    expectedRevision: reserved.revision,
    attachmentGeneration: reserved.attachmentGeneration,
    now: f.command.now,
  });
  const snapshot = (owner: typeof f.admitted.value.owner) =>
    owner.read((sqlite) => ({
      binding: getWorkerStorageBinding({ sqlite }, { storageRef: f.storageRef }),
      claim: getWorkerStoragePlacement({ sqlite }, { createAttemptId: f.attempt.attemptId }),
    }));
  const before = snapshot(f.admitted.value.owner);
  expect(before).toMatchObject({
    state: 'ready',
    value: {
      binding: original,
      claim: { storageRef: f.storageRef, releaseProofRef: null },
    },
  });
  await expect(
    f.write({
      kind: 'release',
      storageRef: f.storageRef,
      expectedRevision: original.revision,
      attachmentGeneration: original.attachmentGeneration,
      cleanupProved: true,
      sandboxBindingRef: original.currentSandboxBindingRef,
      now: f.command.now,
    })
  ).rejects.toMatchObject({
    code: 'storage_fenced',
    message: 'Worker storage original placement requires qualified release proof.',
  });
  await expect(
    f.admitted.value.owner.reserveStoragePurge(
      {
        kind: 'purge-pending',
        storageRef: f.storageRef,
        expectedRevision: original.revision,
        schedulerRows: workerStorageSchedulerRows(f.coreDb, f.storageRef, f.command.workspaceId),
        now: f.command.now,
      },
      () => true
    )
  ).rejects.toMatchObject({ code: 'purge_blocked' });
  expect(snapshot(f.admitted.value.owner)).toEqual(before);

  const disjoint = await admittedPlacementFixture('b7-disjoint');
  const replacement = await disjoint.write();
  expect(replacement).toMatchObject({ state: 'reserved', attachmentGeneration: 1 });
  expect(replacement.deploymentId).not.toBe(original.deploymentId);
  expect(replacement.storageRef).not.toBe(original.storageRef);
  expect(replacement.targets[0]?.volumeRef).not.toBe(original.targets[0]?.volumeRef);
  await shutdownControlStoreWorkerClient();
  const reopened = await f.reopen();
  expect(snapshot(reopened.value.owner)).toEqual(before);
});

/** Fresh successor readiness cannot free the original target slot while its unknown claim remains held. */
it('A4.7 denies a successor Volume on a renewed target without qualified original release', async () => {
  const f = await admittedPlacementFixture();
  const reserved = await f.write();
  const unknown = await f.write({
    kind: 'mark-unknown',
    storageRef: f.storageRef,
    expectedRevision: reserved.revision,
    attachmentGeneration: reserved.attachmentGeneration,
    now: f.command.now,
  });
  await shutdownControlStoreWorkerClient();
  const setup = new Database(f.path, { fileMustExist: true });
  let original: WorkerStoragePlacementRecord;
  let target: NonNullable<ReturnType<typeof getNanoHostRuntimeTarget>>;
  try {
    original = getWorkerStoragePlacement(
      { sqlite: setup },
      { createAttemptId: f.attempt.attemptId }
    )!;
    // This is only the A3 successor-ready premise, without A6.4's original-ingress/detach reference.
    setup
      .prepare(`UPDATE nanohost_runtime_targets SET physical_epoch = ?, connection_generation = 2,
      ready = 1, fresh_empty = 1, predecessor_fenced = 1 WHERE target_id = ?`)
      .run(testEntityId('hepoch', 'a4-held-target-successor'), f.command.runtimeTargetId);
    target = getNanoHostRuntimeTarget({ sqlite: setup }, f.command.runtimeTargetId)!;
    expect(target.physicalEpoch).not.toBe(original.originHostEpochId);
  } finally {
    setup.close();
  }
  const admitted = await f.reopen();
  const threadId = testEntityId('th', 'a4-held-target-successor');
  const entry = await createTestQueueEntry(f.coreDb, {
    workspaceId: f.command.workspaceId,
    threadId,
    backendId: 'nanohost',
    queueEntryId: 'queue-a4-held-target-successor',
    requestedAgentId: 'agent_worker',
    text: 'Attempt a disjoint Volume on the still-held target.',
    triggerActor: { kind: 'user', id: ensureLocalUser(f.coreDb) },
    turnId: testEntityId('tu', 'a4-held-target-successor'),
  });
  const attempt = createSchedulerExecutionAttempt(f.coreDb, {
    entry,
    preparationInput: { admission: entry },
  });
  expect(attempt.attemptId).not.toBe(f.attempt.attemptId);
  let successorStorageRef: string | undefined;
  const owner: AdmittedWorkerStorageAttachment = {
    ...f.runtimeOwner,
    attemptId: attempt.attemptId,
    target,
    read: admitted.value.owner.read,
    write: (input, authority) => {
      if (input.kind !== 'create-and-reserve')
        throw new Error('Unexpected held-target fixture command.');
      successorStorageRef = input.storageRef;
      return admitted.value.owner.writeStorageAttachment(input, authority);
    },
    placement: {
      ...f.runtimeOwner.placement!,
      createOperationId: 'fixture-held-target-successor-create',
      createPayloadDigest: `sha256:${'e'.repeat(64)}`,
      providerWorkspace: 'disjoint-successor-address-namespace',
      providerRequestUuid: '00000000-0000-4000-8000-000000000004',
      projection: {
        ...f.command.placement.projection,
        sandboxBindingRef: 'fixture-held-target-successor-binding',
        sandboxIntegrationBindingRef: 'fixture-held-target-successor-integration',
      },
    },
    isCurrentAttempt: () =>
      requireSchedulerExecutionAttempt(f.coreDb, attempt.attemptId).phase === 'open',
  };
  let refusal: unknown;
  try {
    await createAndReserveWorkerStorageAttachment(
      f.coreDb,
      {
        agentSessionId: testEntityId('as', 'a4-held-target-successor'),
        runtimeTargetId: target.targetId,
        deploymentId: target.deploymentId,
        workspaceId: f.command.workspaceId,
        threadId,
        responsibleUserId: f.command.responsibleUserId,
        purpose: f.command.purpose,
        layout: f.command.layout,
        now: f.command.now,
        authorizeContributor: () => true,
      },
      owner
    );
  } catch (error) {
    refusal = error;
  }
  await shutdownControlStoreWorkerClient();
  const independent = new Database(f.path, { fileMustExist: true, readonly: true });
  try {
    const held = independent
      .prepare(`SELECT r.sandbox_runtime_id, r.create_attempt_id, r.runtime_target_id,
      r.storage_ref, r.origin_host_epoch_id, r.provider_workspace, r.release_proof_ref,
      b.state AS writer_state, b.attachment_generation FROM sandbox_runtime_records r
      LEFT JOIN worker_storage_bindings b ON b.storage_ref = r.storage_ref
      WHERE r.release_proof_ref IS NULL ORDER BY r.sandbox_runtime_id`)
      .all();
    expect(held, `Committed target holders: ${JSON.stringify(held)}`).toHaveLength(1);
    expect(
      getWorkerStoragePlacement({ sqlite: independent }, { createAttemptId: f.attempt.attemptId })
    ).toEqual(original);
    expect(getWorkerStorageBinding({ sqlite: independent }, { storageRef: f.storageRef })).toEqual(
      unknown
    );
    expect(refusal).toMatchObject({ code: 'occupied' });
    expect(successorStorageRef).toEqual(expect.stringMatching(/^wst_/));
    expect(successorStorageRef).not.toBe(f.storageRef);
    expect(
      getWorkerStorageBinding({ sqlite: independent }, { storageRef: successorStorageRef! })
    ).toBeNull();
    expect(
      independent
        .prepare('SELECT count(*) AS count FROM worker_storage_contributors WHERE storage_ref = ?')
        .get(successorStorageRef)
    ).toEqual({ count: 0 });
  } finally {
    independent.close();
  }
});

/** Existing owner transitions supply a non-idle and then revised idle association without SQL state seeds. */
it('A4.2 rejects a non-idle association and a stale revision before exact current admission', async () => {
  const f = await admittedPlacementFixture();
  await shutdownControlStoreWorkerClient();
  expect(workerStorageSchedulerRows(f.coreDb, f.storageRef, f.command.workspaceId)).toEqual([]);
  const sqlite = new Database(f.path, { fileMustExist: true });
  let initial: NonNullable<ReturnType<typeof getWorkerStorageBinding>>;
  let pending: NonNullable<ReturnType<typeof getWorkerStorageBinding>>;
  try {
    initial = createWorkerStorageBinding({ sqlite }, f.command);
    pending = markWorkerStoragePurgePending(
      { sqlite },
      {
        storageRef: f.storageRef,
        expectedRevision: initial.revision,
        authorizePurge: () => true,
        hasSurvivingReferences: () => false,
        now: f.command.now,
      }
    );
  } finally {
    sqlite.close();
  }
  const { kind: _kind, deploymentId: _deployment, ...selected } = f.command;
  const command = { ...selected, kind: 'reserve-existing' as const };
  /** Compare the whole canonical group from another connection after each completed Native request. */
  const snapshot = () => {
    const db = new Database(f.path, { fileMustExist: true, readonly: true });
    try {
      return {
        binding: getWorkerStorageBinding({ sqlite: db }, { storageRef: f.storageRef }),
        claims: db.prepare('SELECT * FROM sandbox_runtime_records').all(),
        contributors: db.prepare('SELECT * FROM worker_storage_contributors').all(),
      };
    } finally {
      db.close();
    }
  };
  let admitted = await f.reopen();
  const beforePending = snapshot();
  let stateRefusal: unknown;
  try {
    await admitted.value.owner.writeStorageAttachment(
      { ...command, expectedRevision: pending.revision },
      {
        attemptId: f.attempt.attemptId,
        verifyBeforePost: () =>
          requireSchedulerExecutionAttempt(f.coreDb, f.attempt.attemptId).phase === 'open',
      }
    );
  } catch (error) {
    stateRefusal = error;
  }
  expect(snapshot()).toEqual(beforePending);
  expect(stateRefusal).toMatchObject({ code: 'storage_fenced' });
  await shutdownControlStoreWorkerClient();
  const settlement = new Database(f.path, { fileMustExist: true });
  let idle: NonNullable<ReturnType<typeof getWorkerStorageBinding>>;
  try {
    // A definite retained/no-Host-effect purge outcome is a fixture input, not detach or physical purge proof.
    idle = settleWorkerStoragePurge(
      { sqlite: settlement },
      {
        storageRef: f.storageRef,
        expectedRevision: pending.revision,
        outcome: 'retained',
        now: f.command.now,
      }
    );
  } finally {
    settlement.close();
  }
  expect(idle).toMatchObject({
    state: 'idle',
    attachmentGeneration: 0,
    sandboxId: initial.sandboxId,
  });
  expect(idle.revision).toBeGreaterThan(initial.revision);
  admitted = await f.reopen();
  const beforeStale = snapshot();
  let staleRefusal: unknown;
  try {
    await admitted.value.owner.writeStorageAttachment(
      { ...command, expectedRevision: initial.revision },
      {
        attemptId: f.attempt.attemptId,
        verifyBeforePost: () =>
          requireSchedulerExecutionAttempt(f.coreDb, f.attempt.attemptId).phase === 'open',
      }
    );
  } catch (error) {
    staleRefusal = error;
  }
  expect(
    snapshot(),
    'Captured revision must not be silently rebased to the current idle revision.'
  ).toEqual(beforeStale);
  expect(staleRefusal).toMatchObject({ code: 'revision_conflict' });
  const valid = await admitted.value.owner.writeStorageAttachment(
    { ...command, expectedRevision: idle.revision },
    {
      attemptId: f.attempt.attemptId,
      verifyBeforePost: () =>
        requireSchedulerExecutionAttempt(f.coreDb, f.attempt.attemptId).phase === 'open',
    }
  );
  await shutdownControlStoreWorkerClient();
  const committed = snapshot();
  expect(committed.binding).toEqual(valid);
  expect(valid).toMatchObject({
    attachmentGeneration: 1,
    revision: idle.revision + 1,
    sandboxId: initial.sandboxId,
  });
  expect(committed.claims).toHaveLength(1);
  expect(committed.contributors).toHaveLength(1);
});

/** The admitted Native transaction must reject every stale or foreign target fact before any reservation. */
it('A4.2 rechecks the exact original target and epoch at the Native reservation decision', async () => {
  const f = await admittedPlacementFixture();
  const changes: {
    name: string;
    runtimeTargetId?: string;
    target?: Partial<WorkerStoragePlacementInput['target']>;
  }[] = [
    { name: 'unallocated-target', runtimeTargetId: 'fixture-unallocated-target' },
    { name: 'foreign-host', target: { identityId: testEntityId('host', 'a4-foreign-authority') } },
    { name: 'foreign-deployment', target: { deploymentId: 'fixture-foreign-deployment' } },
    { name: 'wrong-connection-generation', target: { connectionGeneration: 2 } },
    {
      name: 'wrong-original-epoch',
      target: { originHostEpochId: testEntityId('hepoch', 'a4-foreign-authority') },
    },
  ];
  for (const change of changes) {
    let refusal: unknown;
    try {
      await f.write({
        ...f.command,
        runtimeTargetId: change.runtimeTargetId ?? f.command.runtimeTargetId,
        placement: {
          ...f.command.placement,
          target: { ...f.command.placement.target, ...change.target },
        },
      });
    } catch (error) {
      refusal = error;
    }
    const independent = new Database(f.path, { fileMustExist: true, readonly: true });
    try {
      const counts = Object.fromEntries(
        ['worker_storage_bindings', 'worker_storage_contributors', 'sandbox_runtime_records'].map(
          (table) => [table, independent.prepare(`SELECT count(*) AS count FROM ${table}`).get()]
        )
      );
      expect(counts, change.name).toEqual({
        worker_storage_bindings: { count: 0 },
        worker_storage_contributors: { count: 0 },
        sandbox_runtime_records: { count: 0 },
      });
      expect(refusal, change.name).toMatchObject({ code: 'authorization_denied' });
      expect(requireSchedulerExecutionAttempt(f.coreDb, f.attempt.attemptId).phase).toBe('open');
    } finally {
      independent.close();
    }
  }
  const valid = await f.write();
  await shutdownControlStoreWorkerClient();
  const independent = new Database(f.path, { fileMustExist: true, readonly: true });
  try {
    expect(getWorkerStorageBinding({ sqlite: independent }, { storageRef: f.storageRef })).toEqual(
      valid
    );
    expect(
      getWorkerStoragePlacement({ sqlite: independent }, { createAttemptId: f.attempt.attemptId })
    ).toMatchObject({
      originHostEpochId: f.command.placement.target.originHostEpochId,
      writerGeneration: 1,
    });
    expect(valid.contributors).toHaveLength(1);
  } finally {
    independent.close();
  }
});

/** A real original-attempt closure between preparation and posting invalidates the captured handoff. */
it('A4.2 rechecks original Core authority at posting and leaves no extension group after closure', async () => {
  const f = await admittedPlacementFixture();
  let intercepted = 0;
  const owner: AdmittedWorkerStorageAttachment = {
    ...f.runtimeOwner,
    write: (input, authority) => {
      intercepted += 1;
      // No Native request or provider effect exists yet; use the original Core closure owner.
      const closed = closeSchedulerExecutionAttemptWithoutEffects(f.coreDb, {
        attemptId: f.attempt.attemptId,
        noOutstandingEffects: true,
        cause: 'fixture-authority-revoked-before-post',
        now: () => f.command.now,
      });
      expect(closed.phase).toBe('closed');
      return f.admitted.value.owner.writeStorageAttachment(input, authority);
    },
  };
  let refusal: unknown;
  try {
    await createAndReserveWorkerStorageAttachment(
      f.coreDb,
      {
        agentSessionId: f.command.agentSessionId,
        runtimeTargetId: f.command.runtimeTargetId,
        deploymentId: f.command.deploymentId,
        workspaceId: f.command.workspaceId,
        responsibleUserId: f.command.responsibleUserId,
        purpose: f.command.purpose,
        threadId: f.command.threadId,
        layout: f.command.layout,
        now: f.command.now,
        authorizeContributor: () => true,
      },
      owner
    );
  } catch (error) {
    refusal = error;
  }
  await shutdownControlStoreWorkerClient();
  const independent = new Database(f.path, { fileMustExist: true, readonly: true });
  try {
    // Inspect committed effects first: a take-out cannot hide an unauthorized group behind an error.
    const counts = Object.fromEntries(
      ['worker_storage_bindings', 'worker_storage_contributors', 'sandbox_runtime_records'].map(
        (table) => [table, independent.prepare(`SELECT count(*) AS count FROM ${table}`).get()]
      )
    );
    expect(counts).toEqual({
      worker_storage_bindings: { count: 0 },
      worker_storage_contributors: { count: 0 },
      sandbox_runtime_records: { count: 0 },
    });
    expect(refusal).toBeDefined();
    expect(intercepted).toBe(1);
    expect(requireSchedulerExecutionAttempt(f.coreDb, f.attempt.attemptId).phase).toBe('closed');
  } finally {
    independent.close();
  }
});

/** Legacy cleanup facts cannot release an unknown original claim without the qualified Q4 handoff. */
it('A4.7 keeps the exact unknown writer through cleanup claims, expiry, restart and successor readiness', async () => {
  const f = await admittedPlacementFixture();
  const reserved = await f.write();
  const unknown = await f.write({
    kind: 'mark-unknown',
    storageRef: f.storageRef,
    attachmentGeneration: reserved.attachmentGeneration,
    expectedRevision: reserved.revision,
    now: f.command.now,
  });
  /** Read raw committed bytes as well as valid original metadata, so a partial release cannot hide behind a decoder error. */
  const snapshot = () => {
    const sqlite = new Database(f.path, { fileMustExist: true, readonly: true });
    try {
      return {
        binding: sqlite
          .prepare('SELECT * FROM worker_storage_bindings WHERE storage_ref = ?')
          .get(f.storageRef),
        contributors: sqlite
          .prepare(
            'SELECT * FROM worker_storage_contributors WHERE storage_ref = ? ORDER BY contributor_ref'
          )
          .all(f.storageRef),
        claim: sqlite
          .prepare('SELECT * FROM sandbox_runtime_records WHERE create_attempt_id = ?')
          .get(f.attempt.attemptId),
      };
    } finally {
      sqlite.close();
    }
  };
  const before = snapshot();
  expect(before.binding).toMatchObject({ state: 'unknown', attachment_generation: 1 });
  expect(before.claim).toMatchObject({ release_proof_ref: null, provider_native_id: null });
  let admitted = f.admitted;
  const cases = [
    'cleanup-claim',
    'original-deadline-expired',
    'native-core-reopened',
    'successor-ready-detach-unproved',
  ] as const;
  for (const condition of cases) {
    if (condition === 'native-core-reopened' || condition === 'successor-ready-detach-unproved') {
      await shutdownControlStoreWorkerClient();
      if (condition === 'successor-ready-detach-unproved') {
        const sqlite = new Database(f.path, { fileMustExist: true });
        try {
          // Admitted successor target facts are premises, not a proof that the original writer detached.
          sqlite
            .prepare(`UPDATE nanohost_runtime_targets SET physical_epoch = ?, connection_generation = 2,
            ready = 1, fresh_empty = 1, predecessor_fenced = 1 WHERE target_id = ?`)
            .run(testEntityId('hepoch', 'a4-retention-successor'), f.command.runtimeTargetId);
        } finally {
          sqlite.close();
        }
      }
      admitted = await f.reopen();
    }
    let refusal: unknown;
    try {
      await admitted.value.owner.writeStorageAttachment(
        {
          kind: 'release',
          storageRef: f.storageRef,
          attachmentGeneration: unknown.attachmentGeneration,
          expectedRevision: unknown.revision,
          cleanupProved: true,
          now:
            condition === 'original-deadline-expired' ? '2026-11-21T00:00:00.000Z' : f.command.now,
        },
        {
          attemptId: f.attempt.attemptId,
          verifyBeforePost: () =>
            requireSchedulerExecutionAttempt(f.coreDb, f.attempt.attemptId).phase === 'open',
        }
      );
    } catch (error) {
      refusal = error;
    }
    const after = snapshot();
    expect(after, `Unqualified release condition: ${condition}`).toEqual(before);
    expect(refusal, condition).toMatchObject({ code: 'storage_fenced' });
    const independent = new Database(f.path, { fileMustExist: true, readonly: true });
    try {
      expect(
        getWorkerStoragePlacement({ sqlite: independent }, { createAttemptId: f.attempt.attemptId })
      ).toMatchObject({
        releaseProofRef: null,
        writerGeneration: 1,
        originHostEpochId: f.command.placement.target.originHostEpochId,
      });
      expect(
        getWorkerStorageBinding({ sqlite: independent }, { storageRef: f.storageRef })
      ).toEqual(unknown);
    } finally {
      independent.close();
    }
  }
});

/** Observes a real active miss, FULL commit and lost reply without replacing a writer result. */
it('A4.4 reopens the same original reservation after an active-writer miss and lost FULL reply', async () => {
  placementCommit.enabled = true;
  placementCommit.worker = undefined;
  const gate = new Int32Array(placementCommit.gate);
  gate.fill(0);
  new Uint8Array(placementCommit.attempt).fill(0);
  const f = await admittedPlacementFixture();
  Buffer.from(f.attempt.attemptId, 'ascii').copy(Buffer.from(placementCommit.attempt));
  Atomics.store(gate, 0, 1);
  let settled = false;
  let duplicate: Promise<unknown> | undefined;
  const pending = f
    .write()
    .then(
      (binding) => ({ binding, error: undefined }),
      (error: unknown) => ({ binding: undefined, error })
    )
    .finally(() => {
      settled = true;
    });
  try {
    await vi.waitFor(() => expect(Atomics.load(gate, 1)).toBe(1), { timeout: 5000 });
    expect(Atomics.load(gate, 5)).toBe(2);
    expect(settled).toBe(false);
    const missing = new Database(f.path, { fileMustExist: true, readonly: true });
    try {
      expect(
        getWorkerStoragePlacement({ sqlite: missing }, { createAttemptId: f.attempt.attemptId })
      ).toBeNull();
      for (const table of [
        'worker_storage_bindings',
        'worker_storage_contributors',
        'sandbox_runtime_records',
      ])
        expect(missing.prepare(`SELECT count(*) AS count FROM ${table}`).get()).toEqual({
          count: 0,
        });
    } finally {
      missing.close();
    }
    // The independent miss is not an admissible recovery read while this owner can still commit.
    expect(
      f.admitted.value.owner.read((sqlite) =>
        getWorkerStoragePlacement({ sqlite }, { createAttemptId: f.attempt.attemptId })
      ).state
    ).not.toBe('ready');
    expect(Atomics.load(gate, 4)).toBe(1);
    // A concurrent same-attempt call must join/refuse, not rebuild from this independent miss.
    duplicate = f.write().then(
      (value) => ({ value }),
      (error: unknown) => ({ error })
    );
    Atomics.store(gate, 2, 1);
    Atomics.notify(gate, 2);
    await vi.waitFor(() => expect(Atomics.load(gate, 1)).toBe(2), { timeout: 5000 });
    expect(settled).toBe(false);
    const committed = new Database(f.path, { fileMustExist: true, readonly: true });
    let original: WorkerStoragePlacementRecord;
    let binding: NonNullable<ReturnType<typeof getWorkerStorageBinding>>;
    try {
      original = getWorkerStoragePlacement(
        { sqlite: committed },
        { createAttemptId: f.attempt.attemptId }
      )!;
      binding = getWorkerStorageBinding({ sqlite: committed }, { storageRef: f.storageRef })!;
      expect(original).toMatchObject({
        writerGeneration: 1,
        storageRef: f.storageRef,
        releaseProofRef: null,
      });
      expect(binding).toMatchObject({ attachmentGeneration: 1, revision: 2, state: 'reserved' });
      expect(binding.contributors).toHaveLength(1);
    } finally {
      committed.close();
    }
    // Terminate the actual selected host after COMMIT and before its reply, not a fabricated timeout.
    expect(placementCommit.worker).toBeDefined();
    await placementCommit.worker!.terminate();
    const unknown = await pending;
    expect(unknown.error).toMatchObject({ commit: 'unknown' });
    await duplicate;
    expect(Atomics.load(gate, 4)).toBe(1);
    Atomics.store(gate, 0, 0);
    placementCommit.enabled = false;
    await shutdownControlStoreWorkerClient();
    const reopened = await f.reopen();
    const replay = reopened.value.owner.writeStorageAttachment(f.command, {
      attemptId: f.attempt.attemptId,
      verifyBeforePost: () =>
        requireSchedulerExecutionAttempt(f.coreDb, f.attempt.attemptId).phase === 'open',
    });
    await expect(replay).resolves.toEqual(binding);
    await shutdownControlStoreWorkerClient();
    const independent = new Database(f.path, { fileMustExist: true, readonly: true });
    try {
      expect(
        getWorkerStoragePlacement({ sqlite: independent }, { createAttemptId: f.attempt.attemptId })
      ).toEqual(original);
      expect(
        getWorkerStorageBinding({ sqlite: independent }, { storageRef: f.storageRef })
      ).toEqual(binding);
      expect(
        independent.prepare('SELECT count(*) AS count FROM sandbox_runtime_records').get()
      ).toEqual({ count: 1 });
    } finally {
      independent.close();
    }
  } finally {
    placementCommit.enabled = false;
    Atomics.store(gate, 0, 0);
    for (const permit of [2, 3]) {
      Atomics.store(gate, permit, 1);
      Atomics.notify(gate, permit);
    }
    await pending;
    await duplicate;
  }
});

/** Concurrent logical requests serialize through the real owner, then every changed original binding is refused. */
it('A4.4 replays one attempt without changing its claim and refuses changed original tuples', async () => {
  const f = await admittedPlacementFixture();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const first = (async () => {
    await gate;
    return f.write();
  })().then(
    (binding) => ({ binding, error: undefined }),
    (error: unknown) => ({ binding: undefined, error })
  );
  try {
    const winner = await f.write();
    const reader = new Database(f.path, { fileMustExist: true, readonly: true });
    let original: WorkerStoragePlacementRecord;
    try {
      original = getWorkerStoragePlacement(
        { sqlite: reader },
        { createAttemptId: f.attempt.attemptId }
      )!;
    } finally {
      reader.close();
    }
    release();
    const replay = await first;
    expect(replay.error).toBeUndefined();
    expect(replay.binding).toEqual(winner);
    const changes: Partial<WorkerStoragePlacementInput>[] = [
      { createOperationId: 'changed-original-operation' },
      { createPayloadDigest: `sha256:${'d'.repeat(64)}` },
      { createPrincipalRef: 'changed-original-principal' },
      { createDeadline: '2026-11-20T02:00:00.000Z' },
      { providerGatewayRef: 'changed-original-gateway' },
      { providerWorkspace: 'changed-original-workspace' },
      { providerRequestUuid: '00000000-0000-4000-8000-000000000002' },
      { providerRequestUuid: null },
      {
        target: {
          ...f.command.placement.target,
          originHostEpochId: testEntityId('hepoch', 'changed-replay-origin'),
        },
      },
    ];
    for (const change of changes) {
      let refusal: unknown;
      try {
        await f.write({ ...f.command, placement: { ...f.command.placement, ...change } });
      } catch (error) {
        refusal = error;
      }
      const independent = new Database(f.path, { fileMustExist: true, readonly: true });
      try {
        expect(refusal, `Changed original fields: ${Object.keys(change).join(',')}`).toMatchObject({
          code: 'storage_fenced',
        });
        expect(
          getWorkerStoragePlacement(
            { sqlite: independent },
            { createAttemptId: f.attempt.attemptId }
          )
        ).toEqual(original);
        expect(
          getWorkerStorageBinding({ sqlite: independent }, { storageRef: f.storageRef })
        ).toEqual(winner);
        expect(
          independent.prepare('SELECT count(*) AS count FROM sandbox_runtime_records').get()
        ).toEqual({ count: 1 });
      } finally {
        independent.close();
      }
    }
  } finally {
    release();
    await first;
  }
});

/** Implements the approved Volume arm: B must lose to V's target before A can change the revision. */
it('A4.3 preserves an idle Volume owner when another target arrives before the held owner request', async () => {
  const f = await admittedPlacementFixture();
  await shutdownControlStoreWorkerClient();
  const targetB = {
    targetId: 'fixture-a4-volume-target-b',
    identityId: testEntityId('host', 'a4-volume-host-b'),
    deploymentId: f.command.deploymentId,
    connectionGeneration: 2,
    originHostEpochId: testEntityId('hepoch', 'a4-volume-epoch-b'),
  };
  const setup = new Database(f.path, { fileMustExist: true });
  try {
    // Use the existing association owner before any materialization, not a SQL idle-state seed or release.
    setup.transaction(() => createWorkerStorageBinding({ sqlite: setup }, f.command)).immediate();
    setup
      .prepare(`INSERT INTO nanohost_runtime_targets (
      target_id, identity_id, deployment_id, connection_generation, predecessor_fenced,
      ready, fresh_empty, physical_epoch, observed_at, slot_count
    ) VALUES (?, ?, ?, ?, 1, 1, 1, ?, ?, 1)`)
      .run(
        targetB.targetId,
        targetB.identityId,
        targetB.deploymentId,
        targetB.connectionGeneration,
        targetB.originHostEpochId,
        f.command.now
      );
  } finally {
    setup.close();
  }
  const admitted = await f.reopen();
  const threadB = testEntityId('th', 'a4-volume-thread-b');
  const entryB = await createTestQueueEntry(f.coreDb, {
    workspaceId: f.command.workspaceId,
    threadId: threadB,
    backendId: 'nanohost',
    queueEntryId: 'queue-a4-volume-b',
    requestedAgentId: 'agent_worker',
    text: 'Reserve the explicitly selected Volume for target B.',
    triggerActor: { kind: 'user', id: ensureLocalUser(f.coreDb) },
    turnId: testEntityId('tu', 'a4-volume-turn-b'),
  });
  const attemptB = createSchedulerExecutionAttempt(f.coreDb, {
    entry: entryB,
    preparationInput: { admission: entryB },
  });
  expect(attemptB.attemptId).not.toBe(f.attempt.attemptId);
  const { kind: _kind, deploymentId: _deployment, ...selected } = f.command;
  const commandA = { ...selected, kind: 'reserve-existing' as const };
  const commandB = {
    ...commandA,
    agentSessionId: testEntityId('as', 'a4-volume-session-b'),
    threadId: threadB,
    runtimeTargetId: targetB.targetId,
    placement: {
      ...placementFor(attemptB.attemptId),
      target: {
        identityId: targetB.identityId,
        deploymentId: targetB.deploymentId,
        connectionGeneration: targetB.connectionGeneration,
        originHostEpochId: targetB.originHostEpochId,
      },
      providerWorkspace: 'volume-b-address-namespace',
      createOperationId: 'fixture-volume-b-create',
      createPayloadDigest: `sha256:${'d'.repeat(64)}`,
      providerRequestUuid: '00000000-0000-4000-8000-000000000003',
      projection: {
        ...f.command.placement.projection,
        sandboxBindingRef: 'fixture-volume-b-sandbox',
        sandboxIntegrationBindingRef: 'fixture-volume-b-integration',
      },
    },
  };
  const contributorB = prepareWorkerStorageContributor(
    { storageRef: f.storageRef, workspaceId: f.command.workspaceId, contributors: [] },
    { ...commandB, authorizeContributor: () => true },
    f.command.now,
    1
  );
  commandB.authorizedContributorRefs = [contributorB.contributorRef];
  /** Read independent committed bytes while A is outside the admitted writer. */
  const snapshot = () => {
    const sqlite = new Database(f.path, { fileMustExist: true, readonly: true });
    try {
      return {
        binding: getWorkerStorageBinding({ sqlite }, { storageRef: f.storageRef }),
        participant: getWorkerStorageParticipant(
          { sqlite },
          { admissionAttemptId: f.attempt.attemptId }
        ),
        claims: sqlite
          .prepare('SELECT * FROM sandbox_runtime_records ORDER BY sandbox_runtime_id')
          .all(),
        contributors: sqlite
          .prepare('SELECT * FROM worker_storage_contributors ORDER BY contributor_ref')
          .all(),
      };
    } finally {
      sqlite.close();
    }
  };
  const before = snapshot();
  expect(before.binding).toMatchObject({
    runtimeTargetId: commandA.runtimeTargetId,
    state: 'idle',
    revision: 1,
    attachmentGeneration: 0,
    contributors: [],
  });
  expect(before.participant).toBeNull();
  expect(before.claims).toEqual([]);
  expect(before.contributors).toEqual([]);
  let postsA = 0;
  /** Verify the real attempt and each supplied target tuple; the Native owner must decide V's target. */
  const post = (input: Extract<ControlWorkerStorageInput, { kind: 'reserve-existing' }>) => {
    if (input.placement.createAttemptId === f.attempt.attemptId) postsA += 1;
    return admitted.value.owner.writeStorageAttachment(input, {
      attemptId: input.placement.createAttemptId,
      verifyBeforePost: (sqlite) => {
        const current = getNanoHostRuntimeTarget({ sqlite }, input.runtimeTargetId);
        return (
          requireSchedulerExecutionAttempt(f.coreDb, input.placement.createAttemptId).phase ===
            'open' &&
          Boolean(
            current?.ready &&
              current.freshEmpty &&
              current.predecessorFenced &&
              current.identityId === input.placement.target.identityId &&
              current.deploymentId === input.placement.target.deploymentId &&
              current.connectionGeneration === input.placement.target.connectionGeneration &&
              current.physicalEpoch === input.placement.target.originHostEpochId
          )
        );
      },
    });
  };
  let releaseA!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseA = resolve;
  });
  // A has its real Core attempt and exact request, but cannot acquire the writer before B is observed.
  const pendingA = (async () => {
    await gate;
    return post(commandA);
  })().then(
    (binding) => ({ binding, error: undefined }),
    (error: unknown) => ({ binding: undefined, error })
  );
  try {
    let refusal: unknown;
    try {
      await post(commandB);
    } catch (error) {
      refusal = error;
    }
    const afterB = snapshot();
    // This is the deciding assertion, before releasing A or checking the final winner.
    expect(refusal, `B outcome before A: ${JSON.stringify(afterB)}`).toMatchObject({
      code: 'layout_conflict',
    });
    expect(postsA).toBe(0);
    expect(afterB).toEqual(before);
    releaseA();
    const result = await pendingA;
    expect(result.error).toBeUndefined();
    await shutdownControlStoreWorkerClient();
    const afterA = snapshot();
    expect(afterA.binding).toMatchObject({
      sandboxId: before.binding!.sandboxId,
      runtimeTargetId: commandA.runtimeTargetId,
      state: 'reserved',
      revision: before.binding!.revision + 1,
      attachmentGeneration: before.binding!.attachmentGeneration + 1,
    });
    expect(afterA.participant).toMatchObject({
      agentSessionId: commandA.agentSessionId,
      threadId: commandA.threadId,
      workSlotRef: expect.any(String),
    });
    expect(afterA.claims).toHaveLength(1);
    expect(afterA.claims[0]).toMatchObject({
      create_attempt_id: f.attempt.attemptId,
      runtime_target_id: commandA.runtimeTargetId,
      storage_ref: f.storageRef,
      origin_host_epoch_id: commandA.placement.target.originHostEpochId,
      writer_generation: 1,
      release_proof_ref: null,
    });
    expect(afterA.contributors).toHaveLength(1);
    expect(afterA.contributors[0]).toMatchObject({
      thread_id: commandA.threadId,
      work_slot_ref: afterA.participant!.workSlotRef,
      attachment_generation: 1,
    });
    expect(result.binding).toEqual(afterA.binding);
    expect(postsA).toBe(1);
  } finally {
    releaseA();
    await pendingA;
  }
});

/** This structural proof is separate from the admitted conflict outcome, as the ruling requires. */
it('A4.3 fresh baseline keeps a single-column held Volume exclusion key', async () => {
  const f = await admittedPlacementFixture();
  await shutdownControlStoreWorkerClient();
  const sqlite = new Database(f.path, { fileMustExist: true, readonly: true });
  try {
    const indexes = sqlite.pragma('index_list(sandbox_runtime_records)') as {
      name: string;
      unique: number;
      partial: number;
    }[];
    const keys = indexes
      .filter((index) => index.unique === 1 && index.partial === 1)
      .map((index) => {
        const columns = sqlite.pragma(`index_info(${JSON.stringify(index.name)})`) as {
          seqno: number;
          name: string;
        }[];
        const definition = sqlite
          .prepare('SELECT sql FROM sqlite_master WHERE type = ? AND name = ?')
          .get('index', index.name) as { sql: string };
        return {
          columns: columns.sort((a, b) => a.seqno - b.seqno).map((column) => column.name),
          predicate: definition.sql
            .split(/\bWHERE\b/i)[1]!
            .replace(/[`"()]/g, '')
            .trim()
            .replace(/\s+/g, ' ')
            .replace(/\bisnull\b/gi, 'IS NULL')
            .toLowerCase(),
        };
      });
    expect(keys).toContainEqual({
      columns: ['storage_ref'],
      predicate: 'release_proof_ref is null',
    });
  } finally {
    sqlite.close();
  }
});

/** The same mapping-only collision must not merge distinct routed namespaces at the persistent decision. */
it.each(['gateway', 'workspace'] as const)(
  'A4.3 permits same-address claims in different %s namespaces',
  async (namespace) => {
    mappingCollision.enabled = true;
    new Uint8Array(mappingCollision.probe).fill(0);
    onTestFinished(() => {
      mappingCollision.enabled = false;
    });
    const f = await admittedPlacementFixture();
    const reserved = await f.write();
    const unknown = await f.write({
      kind: 'mark-unknown',
      storageRef: f.storageRef,
      expectedRevision: reserved.revision,
      attachmentGeneration: reserved.attachmentGeneration,
      now: f.command.now,
    });
    await shutdownControlStoreWorkerClient();
    const targetId = `fixture-a4-namespace-${namespace}`;
    const setup = new Database(f.path, { fileMustExist: true });
    let target: NonNullable<ReturnType<typeof getNanoHostRuntimeTarget>>;
    try {
      setup
        .prepare(`INSERT INTO nanohost_runtime_targets (target_id, identity_id, deployment_id,
      connection_generation, predecessor_fenced, ready, fresh_empty, physical_epoch, observed_at, slot_count)
      VALUES (?, ?, ?, 1, 1, 1, 1, ?, ?, 1)`)
        .run(
          targetId,
          testEntityId('host', `a4-namespace-${namespace}`),
          `fixture-a4-namespace-deployment-${namespace}`,
          testEntityId('hepoch', `a4-namespace-${namespace}`),
          f.command.now
        );
      target = getNanoHostRuntimeTarget({ sqlite: setup }, targetId)!;
    } finally {
      setup.close();
    }
    const admitted = await f.reopen();
    const threadId = testEntityId('th', `a4-namespace-${namespace}`);
    const entry = await createTestQueueEntry(f.coreDb, {
      workspaceId: f.command.workspaceId,
      threadId,
      backendId: 'nanohost',
      queueEntryId: `queue-a4-namespace-${namespace}`,
      requestedAgentId: 'agent_worker',
      text: 'Reserve the disjoint routed namespace.',
      triggerActor: { kind: 'user', id: ensureLocalUser(f.coreDb) },
      turnId: testEntityId('tu', `a4-namespace-${namespace}`),
    });
    const attempt = createSchedulerExecutionAttempt(f.coreDb, {
      entry,
      preparationInput: { admission: entry },
    });
    const owner: AdmittedWorkerStorageAttachment = {
      ...f.runtimeOwner,
      attemptId: attempt.attemptId,
      target,
      read: admitted.value.owner.read,
      write: admitted.value.owner.writeStorageAttachment,
      placement: {
        ...f.runtimeOwner.placement!,
        providerGatewayRef:
          namespace === 'gateway'
            ? 'disjoint-namespace-gateway'
            : f.command.placement.providerGatewayRef,
        providerWorkspace:
          namespace === 'workspace'
            ? 'disjoint-namespace-workspace'
            : f.command.placement.providerWorkspace,
        createOperationId: `fixture-namespace-create-${namespace}`,
        createPayloadDigest: `sha256:${'b'.repeat(64)}`,
        providerRequestUuid: '00000000-0000-4000-8000-000000000006',
        projection: {
          ...f.command.placement.projection,
          sandboxBindingRef: `fixture-namespace-binding-${namespace}`,
          sandboxIntegrationBindingRef: `fixture-namespace-integration-${namespace}`,
        },
      },
      isCurrentAttempt: () =>
        requireSchedulerExecutionAttempt(f.coreDb, attempt.attemptId).phase === 'open',
    };
    const second = await createAndReserveWorkerStorageAttachment(
      f.coreDb,
      {
        agentSessionId: testEntityId('as', `a4-namespace-${namespace}`),
        runtimeTargetId: target.targetId,
        deploymentId: target.deploymentId,
        workspaceId: f.command.workspaceId,
        responsibleUserId: f.command.responsibleUserId,
        purpose: f.command.purpose,
        threadId,
        layout: f.command.layout,
        now: f.command.now,
        authorizeContributor: () => true,
      },
      owner
    );
    await shutdownControlStoreWorkerClient();
    const independent = new Database(f.path, { fileMustExist: true, readonly: true });
    try {
      // Mapping is faulted only in Native, as in the exclusion arm. Read committed bytes, not a non-faulted address decoder.
      const rows = independent
        .prepare(`SELECT sandbox_runtime_id, create_attempt_id, storage_ref, runtime_target_id,
      provider_gateway_ref, provider_workspace, provider_address, provider_mapping_version, release_proof_ref,
      writer_generation FROM sandbox_runtime_records ORDER BY create_attempt_id`)
        .all() as Record<string, unknown>[];
      expect(rows).toHaveLength(2);
      const first = rows.find((row) => row.create_attempt_id === f.attempt.attemptId)!;
      const next = rows.find((row) => row.create_attempt_id === attempt.attemptId)!;
      expect(next.provider_address).toBe(first.provider_address);
      expect(next.sandbox_runtime_id).not.toBe(first.sandbox_runtime_id);
      expect(next.storage_ref).not.toBe(first.storage_ref);
      expect(next.runtime_target_id).not.toBe(first.runtime_target_id);
      expect(next.provider_gateway_ref === first.provider_gateway_ref).toBe(
        namespace !== 'gateway'
      );
      expect(next.provider_workspace === first.provider_workspace).toBe(namespace !== 'workspace');
      expect(
        rows.every(
          (row) =>
            row.release_proof_ref === null &&
            row.writer_generation === 1 &&
            row.provider_mapping_version === 1
        )
      ).toBe(true);
      expect(
        getWorkerStorageBinding({ sqlite: independent }, { storageRef: f.storageRef })
      ).toEqual(unknown);
      expect(
        getWorkerStorageBinding({ sqlite: independent }, { storageRef: second.storageRef })
      ).toEqual(second);
      expect(second).toMatchObject({ state: 'reserved', attachmentGeneration: 1, revision: 2 });
      expect(
        independent.prepare('SELECT count(*) AS count FROM worker_storage_contributors').get()
      ).toEqual({ count: 2 });
    } finally {
      independent.close();
    }
  }
);

/** Mapping versions and epochs must not partition the actual routed-address exclusion key. */
it('A4.3 fresh baseline excludes epoch and mapping version from the held-address key', async () => {
  const f = await admittedPlacementFixture();
  await f.write();
  await shutdownControlStoreWorkerClient();
  const independent = new Database(f.path, { fileMustExist: true, readonly: true });
  try {
    expect(
      (
        independent
          .prepare('PRAGMA index_info(sandbox_runtime_records_held_address_idx)')
          .all() as { name: string }[]
      ).map((column) => column.name)
    ).toEqual(['provider_gateway_ref', 'provider_workspace', 'provider_address']);
    const index = independent
      .prepare(
        "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'sandbox_runtime_records_held_address_idx'"
      )
      .get() as { sql: string };
    expect(
      index.sql
        .replace(/[`"\s]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
    ).toMatch(/WHERE release_proof_ref IS NULL$/i);
    expect(
      (
        independent.prepare('PRAGMA index_list(sandbox_runtime_records)').all() as {
          name: string;
          unique: number;
          partial: number;
        }[]
      ).find((row) => row.name === 'sandbox_runtime_records_held_address_idx')
    ).toMatchObject({ unique: 1, partial: 1 });
  } finally {
    independent.close();
  }
});

/** A5.2's persistent half: only the actual routed-address index can reject this second legal writer. */
it('A4.8 excludes a reopened unknown Create across epochs at the persistent address decision', async () => {
  mappingCollision.enabled = true;
  new Uint8Array(mappingCollision.probe).fill(0);
  onTestFinished(() => {
    mappingCollision.enabled = false;
  });
  const f = await admittedPlacementFixture();
  const reserved = await f.write();
  await f.write({
    kind: 'mark-unknown',
    storageRef: f.storageRef,
    expectedRevision: reserved.revision,
    attachmentGeneration: reserved.attachmentGeneration,
    now: f.command.now,
  });
  await shutdownControlStoreWorkerClient();
  const secondTargetId = 'fixture-a4-collision-target';
  const secondEpoch = testEntityId('hepoch', 'a4-collision-successor');
  const secondDeployment = 'fixture-a4-collision-deployment';
  const setup = new Database(f.path, { fileMustExist: true });
  let first: WorkerStoragePlacementRecord;
  let firstBinding: ReturnType<typeof getWorkerStorageBinding>;
  let target: NonNullable<ReturnType<typeof getNanoHostRuntimeTarget>>;
  try {
    first = getWorkerStoragePlacement({ sqlite: setup }, { createAttemptId: f.attempt.attemptId })!;
    firstBinding = getWorkerStorageBinding({ sqlite: setup }, { storageRef: f.storageRef });
    expect(first).toMatchObject({
      providerNativeId: null,
      releaseProofRef: null,
      writerGeneration: 1,
    });
    expect(firstBinding).toMatchObject({ state: 'unknown', attachmentGeneration: 1 });
    // Authenticated target facts are fixture premises, not an A3 issuance or qualified release claim.
    setup.transaction(() => {
      setup
        .prepare(
          'UPDATE nanohost_runtime_targets SET ready = 0, fresh_empty = 0, physical_epoch = NULL WHERE target_id = ?'
        )
        .run(first.runtimeTargetId);
      setup
        .prepare(`INSERT INTO nanohost_runtime_targets (
        target_id, identity_id, deployment_id, connection_generation, predecessor_fenced,
        ready, fresh_empty, physical_epoch, observed_at, slot_count
      ) VALUES (?, ?, ?, 2, 1, 1, 1, ?, ?, 1)`)
        .run(
          secondTargetId,
          testEntityId('host', 'a4-collision-host'),
          secondDeployment,
          secondEpoch,
          f.command.now
        );
    })();
    expect(getNanoHostRuntimeTarget({ sqlite: setup }, first.runtimeTargetId)).toMatchObject({
      ready: false,
      freshEmpty: false,
      physicalEpoch: null,
    });
    target = getNanoHostRuntimeTarget({ sqlite: setup }, secondTargetId)!;
    expect(target).toMatchObject({
      ready: true,
      freshEmpty: true,
      predecessorFenced: true,
      physicalEpoch: secondEpoch,
    });
    expect(secondEpoch).not.toBe(first.originHostEpochId);
    expect(
      setup
        .prepare(
          'SELECT count(*) AS count FROM sandbox_runtime_records WHERE runtime_target_id = ?'
        )
        .get(secondTargetId)
    ).toEqual({ count: 0 });
  } finally {
    setup.close();
  }
  const reopened = await f.reopen();
  const threadId = testEntityId('th', 'a4-collision-thread');
  const entry = await createTestQueueEntry(f.coreDb, {
    workspaceId: f.command.workspaceId,
    threadId,
    backendId: 'nanohost',
    queueEntryId: 'queue-a4-collision',
    requestedAgentId: 'agent_worker',
    text: 'Reserve the distinct collision contender.',
    triggerActor: { kind: 'user', id: ensureLocalUser(f.coreDb) },
    turnId: testEntityId('tu', 'a4-collision-turn'),
  });
  const attempt = createSchedulerExecutionAttempt(f.coreDb, {
    entry,
    preparationInput: { admission: entry },
  });
  expect(attempt.attemptId).not.toBe(first.createAttemptId);
  let secondStorageRef: string | undefined;
  let posts = 0;
  const owner: AdmittedWorkerStorageAttachment = {
    attemptId: attempt.attemptId,
    target,
    read: reopened.value.owner.read,
    write: (input, authority) => {
      if (input.kind !== 'create-and-reserve')
        throw new Error('Unexpected collision fixture command.');
      secondStorageRef = input.storageRef;
      posts += 1;
      return reopened.value.owner.writeStorageAttachment(input, authority);
    },
    placement: {
      ...f.runtimeOwner.placement!,
      createOperationId: 'fixture-collision-sandbox-create',
      createPayloadDigest: `sha256:${'d'.repeat(64)}`,
      providerRequestUuid: '00000000-0000-4000-8000-000000000002',
      projection: {
        ...f.command.placement.projection,
        sandboxBindingRef: 'fixture-collision-sandbox-binding',
        sandboxIntegrationBindingRef: 'fixture-collision-integration-binding',
      },
    },
    authorizeContributor: () => true,
    isCurrentAttempt: () =>
      requireSchedulerExecutionAttempt(f.coreDb, attempt.attemptId).phase === 'open',
  };
  let refusal: unknown;
  try {
    await createAndReserveWorkerStorageAttachment(
      f.coreDb,
      {
        agentSessionId: testEntityId('as', 'a4-collision-session'),
        runtimeTargetId: secondTargetId,
        deploymentId: secondDeployment,
        workspaceId: f.command.workspaceId,
        responsibleUserId: f.command.responsibleUserId,
        purpose: f.command.purpose,
        threadId,
        layout: f.command.layout,
        now: f.command.now,
        authorizeContributor: () => true,
      },
      owner
    );
  } catch (error) {
    refusal = error;
  }
  await shutdownControlStoreWorkerClient();
  const independent = new Database(f.path, { fileMustExist: true, readonly: true });
  try {
    const held = independent
      .prepare(`SELECT r.sandbox_runtime_id, r.runtime_target_id, r.storage_ref,
      r.origin_host_epoch_id, r.provider_gateway_ref, r.provider_workspace, r.provider_address,
      r.provider_native_id, r.release_proof_ref, r.writer_generation,
      b.state AS writer_state, b.attachment_generation AS held_generation
      FROM sandbox_runtime_records r LEFT JOIN worker_storage_bindings b ON b.storage_ref = r.storage_ref
      WHERE r.release_proof_ref IS NULL ORDER BY r.sandbox_runtime_id`)
      .all();
    // This assertion precedes response assertions: the take-out must expose a second FULL reservation.
    expect(held, `Actual committed held claims: ${JSON.stringify(held)}`).toHaveLength(1);
    expect(
      getWorkerStoragePlacement({ sqlite: independent }, { createAttemptId: first.createAttemptId })
    ).toEqual(first);
    expect(getWorkerStorageBinding({ sqlite: independent }, { storageRef: f.storageRef })).toEqual(
      firstBinding
    );
    expect(secondStorageRef).toEqual(expect.stringMatching(/^wst_/));
    expect(secondStorageRef).not.toBe(first.storageRef);
    expect(
      getWorkerStorageBinding({ sqlite: independent }, { storageRef: secondStorageRef! })
    ).toBeNull();
    expect(
      independent
        .prepare('SELECT count(*) AS count FROM worker_storage_contributors WHERE storage_ref = ?')
        .get(secondStorageRef)
    ).toEqual({ count: 0 });
    expect(
      independent
        .prepare(
          'SELECT count(*) AS count FROM sandbox_runtime_records WHERE create_attempt_id = ?'
        )
        .get(attempt.attemptId)
    ).toEqual({ count: 0 });
    expect(refusal).toMatchObject({ code: 'occupied' });
    expect(posts).toBe(1);
    expect(Buffer.from(mappingCollision.probe, 10, 41).toString('ascii')).toBe(
      first.sandboxRuntimeId
    );
    const contender = Buffer.from(mappingCollision.probe, 51, 41).toString('ascii');
    expect(contender).toMatch(
      /^sbxi_[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    );
    expect(contender).not.toBe(first.sandboxRuntimeId);
  } finally {
    independent.close();
  }
});

/** Q5 field inventory, checked against real baseline records rather than a substitute schema. */
const claimFieldNames = [
  'schema_version',
  'sandbox_runtime_id',
  'origin_host_epoch_id',
  'storage_ref',
  'writer_generation',
  'provider_gateway_ref',
  'provider_workspace',
  'provider_address',
  'provider_mapping_version',
  'create_attempt_id',
  'create_operation_id',
  'create_payload_digest',
  'create_principal_ref',
  'create_deadline',
  'provider_request_uuid',
  'provider_native_id',
  'release_proof_ref',
] as const;
/** These three NULL values are legal before correlated SDK or release evidence exists. */
const nullableClaimFields = new Set([
  'provider_request_uuid',
  'provider_native_id',
  'release_proof_ref',
]);

/** One retained-byte fault; identifiers come only from the fixed Q5 fixture inventory. */
type CorruptField = {
  table: 'sandbox_runtime_records' | 'worker_storage_bindings';
  column: string;
  value: string | number | Buffer;
};

/** A NULL SDK UUID is issued by the real producer, not manufactured later as a legal format fixture. */
it('A4.6 preserves an absent SDK request UUID through Native creation and exact unknown recovery', async () => {
  const f = await admittedPlacementFixture();
  const input = {
    agentSessionId: f.command.agentSessionId,
    runtimeTargetId: f.command.runtimeTargetId,
    deploymentId: f.command.deploymentId,
    workspaceId: f.command.workspaceId,
    threadId: f.command.threadId,
    responsibleUserId: f.command.responsibleUserId,
    purpose: f.command.purpose,
    layout: f.command.layout,
    now: f.command.now,
    authorizeContributor: () => true,
  };
  const owner: AdmittedWorkerStorageAttachment = {
    ...f.runtimeOwner,
    placement: { ...f.runtimeOwner.placement!, providerRequestUuid: null },
  };
  const reserved = await createAndReserveWorkerStorageAttachment(f.coreDb, input, owner);
  await shutdownControlStoreWorkerClient();
  const reader = new Database(f.path, { fileMustExist: true, readonly: true });
  let original: WorkerStoragePlacementRecord;
  try {
    original = getWorkerStoragePlacement(
      { sqlite: reader },
      { createAttemptId: f.attempt.attemptId }
    )!;
    expect(
      original.providerRequestUuid,
      'An absent original SDK UUID must not be generated or defaulted.'
    ).toBeNull();
    expect(original).toMatchObject({
      storageRef: reserved.storageRef,
      providerNativeId: null,
      releaseProofRef: null,
      writerGeneration: 1,
      providerMappingVersion: 1,
    });
  } finally {
    reader.close();
  }
  let admitted = await f.reopen();
  const unknown = await admitted.value.owner.writeStorageAttachment(
    {
      kind: 'mark-unknown',
      storageRef: reserved.storageRef,
      expectedRevision: reserved.revision,
      attachmentGeneration: reserved.attachmentGeneration,
      now: f.command.now,
    },
    {
      attemptId: f.attempt.attemptId,
      verifyBeforePost: () =>
        requireSchedulerExecutionAttempt(f.coreDb, f.attempt.attemptId).phase === 'open',
    }
  );
  await shutdownControlStoreWorkerClient();
  admitted = await f.reopen();
  const reopenedOwner = {
    ...owner,
    read: admitted.value.owner.read,
    write: admitted.value.owner.writeStorageAttachment,
  };
  expect(await createAndReserveWorkerStorageAttachment(f.coreDb, input, reopenedOwner)).toEqual(
    unknown
  );
  await expect(
    createAndReserveWorkerStorageAttachment(f.coreDb, input, {
      ...reopenedOwner,
      placement: {
        ...owner.placement!,
        providerRequestUuid: f.command.placement.providerRequestUuid,
      },
    })
  ).rejects.toMatchObject({ code: 'storage_fenced' });
  await shutdownControlStoreWorkerClient();
  const independent = new Database(f.path, { fileMustExist: true, readonly: true });
  try {
    expect(
      getWorkerStoragePlacement({ sqlite: independent }, { createAttemptId: f.attempt.attemptId })
    ).toEqual(original);
    expect(
      getWorkerStorageBinding({ sqlite: independent }, { storageRef: reserved.storageRef })
    ).toEqual(unknown);
    expect(unknown.sandboxId).toBe(reserved.sandboxId);
    for (const table of [
      'worker_storage_bindings',
      'sandbox_runtime_records',
      'worker_storage_contributors',
    ]) {
      expect(independent.prepare(`SELECT count(*) AS count FROM ${table}`).get()).toEqual({
        count: 1,
      });
    }
  } finally {
    independent.close();
  }
});

/** Original-key recovery must fail closed inside the real Native writer, not only in an independent reader. */
it('A4.6 refuses malformed retained authority at the admitted Native recovery entry', async () => {
  const f = await admittedPlacementFixture();
  const reserved = await f.write();
  const unknown = await f.write({
    kind: 'mark-unknown',
    storageRef: f.storageRef,
    expectedRevision: reserved.revision,
    attachmentGeneration: reserved.attachmentGeneration,
    now: f.command.now,
  });
  await shutdownControlStoreWorkerClient();
  /** Raw snapshots permit comparison even when the production decoder must refuse the corrupted group. */
  const snapshot = () => {
    const sqlite = new Database(f.path, { fileMustExist: true, readonly: true });
    try {
      return {
        bindings: sqlite
          .prepare('SELECT * FROM worker_storage_bindings ORDER BY storage_ref')
          .all(),
        claims: sqlite
          .prepare('SELECT * FROM sandbox_runtime_records ORDER BY sandbox_runtime_id')
          .all(),
        contributors: sqlite
          .prepare('SELECT * FROM worker_storage_contributors ORDER BY contributor_ref')
          .all(),
      };
    } finally {
      sqlite.close();
    }
  };
  const healthy = snapshot();
  const faults = [
    {
      name: 'predecessor-hex-epoch',
      table: 'sandbox_runtime_records',
      column: 'origin_host_epoch_id',
      value: 'a'.repeat(64),
    },
    {
      name: 'unsupported-schema',
      table: 'sandbox_runtime_records',
      column: 'schema_version',
      value: 2,
    },
    {
      name: 'unsupported-mapping',
      table: 'sandbox_runtime_records',
      column: 'provider_mapping_version',
      value: 2,
    },
    {
      name: 'zero-sdk-uuid',
      table: 'sandbox_runtime_records',
      column: 'provider_request_uuid',
      value: '00000000-0000-0000-0000-000000000000',
    },
    {
      name: 'held-old-generation',
      table: 'worker_storage_bindings',
      column: 'attachment_generation',
      value: unknown.attachmentGeneration + 1,
    },
  ];
  for (const fault of faults) {
    const editor = new Database(f.path, { fileMustExist: true });
    let originalValue: string | number | null;
    try {
      originalValue = (
        editor
          .prepare(`SELECT ${fault.column} AS value FROM ${fault.table} WHERE storage_ref = ?`)
          .get(f.storageRef) as { value: string | number | null }
      ).value;
      expect(
        editor
          .prepare(`UPDATE ${fault.table} SET ${fault.column} = ? WHERE storage_ref = ?`)
          .run(fault.value, f.storageRef).changes
      ).toBe(1);
    } finally {
      editor.close();
    }
    const corrupt = snapshot();
    const admitted = await f.reopen();
    let recovered: unknown;
    let refusal: unknown;
    try {
      recovered = await admitted.value.owner.writeStorageAttachment(f.command, {
        attemptId: f.attempt.attemptId,
        verifyBeforePost: () =>
          requireSchedulerExecutionAttempt(f.coreDb, f.attempt.attemptId).phase === 'open',
      });
    } catch (error) {
      refusal = error;
    }
    expect(snapshot(), fault.name).toEqual(corrupt);
    expect(
      recovered,
      `Malformed ${fault.name} authority must not resolve an admitted recovery.`
    ).toBeUndefined();
    expect(refusal, fault.name).toMatchObject({ code: 'storage_fenced' });
    await shutdownControlStoreWorkerClient();
    const restoration = new Database(f.path, { fileMustExist: true });
    try {
      restoration
        .prepare(`UPDATE ${fault.table} SET ${fault.column} = ? WHERE storage_ref = ?`)
        .run(originalValue, f.storageRef);
    } finally {
      restoration.close();
    }
    expect(snapshot()).toEqual(healthy);
  }
  const admitted = await f.reopen();
  const recovered = await admitted.value.owner.writeStorageAttachment(f.command, {
    attemptId: f.attempt.attemptId,
    verifyBeforePost: () =>
      requireSchedulerExecutionAttempt(f.coreDb, f.attempt.attemptId).phase === 'open',
  });
  expect(recovered).toEqual(unknown);
  await shutdownControlStoreWorkerClient();
  expect(snapshot()).toEqual(healthy);
});

/** Corrupts retained bytes only after the real admitted writer and its workers are quiescent. */
it('A4.6 rejects unsupported fields and broken Volume lineage after an admitted FULL commit', async () => {
  const f = await admittedPlacementFixture();
  await f.write();
  const before = f.admitted.value.owner.read((sqlite) =>
    getWorkerStoragePlacement({ sqlite }, { createAttemptId: f.attempt.attemptId })
  );
  if (before.state !== 'ready' || !before.value)
    throw new Error('Original claim fixture is unavailable.');
  await bindWorkerStoragePlacementNativeId(
    f.coreDb,
    { original: before.value, providerNativeId: 'fixture-native-object' },
    f.runtimeOwner
  );
  await shutdownControlStoreWorkerClient();
  const sqlite = new Database(f.path, { fileMustExist: true });
  let original: WorkerStoragePlacementRecord;
  let originalBinding: ReturnType<typeof getWorkerStorageBinding>;
  let originalParticipant: ReturnType<typeof getWorkerStorageParticipant>;
  try {
    // These are deliberate corruption injections, not admissible SQL producer inputs.
    sqlite.pragma('foreign_keys = OFF');
    sqlite.pragma('ignore_check_constraints = ON');
    // None of the corrupted or history-shaped samples may escape this rollback-only snapshot.
    sqlite.exec('BEGIN IMMEDIATE');
    const key = { sandboxRuntimeId: before.value.sandboxRuntimeId };
    original = getWorkerStoragePlacement({ sqlite }, key)!;
    originalBinding = getWorkerStorageBinding({ sqlite }, { storageRef: f.storageRef });
    originalParticipant = getWorkerStorageParticipant(
      { sqlite },
      { admissionAttemptId: f.attempt.attemptId }
    );
    expect(originalParticipant).toMatchObject({ releaseProofRef: null });
    const rawClaim = sqlite
      .prepare('SELECT * FROM sandbox_runtime_records WHERE sandbox_runtime_id = ?')
      .get(key.sandboxRuntimeId) as Record<string, string | number | Buffer | null>;
    const rawBinding = sqlite
      .prepare('SELECT * FROM worker_storage_bindings WHERE storage_ref = ?')
      .get(f.storageRef) as Record<string, string | number | Buffer | null>;
    const cases: CorruptField[] = [
      { table: 'worker_storage_bindings', column: 'sandbox_id', value: Buffer.from([255]) },
      ...claimFieldNames.map((column) => ({
        table: 'sandbox_runtime_records' as const,
        column,
        value: Buffer.from([255]),
      })),
    ];
    const integers = new Set(['schema_version', 'writer_generation', 'provider_mapping_version']);
    for (const column of claimFieldNames.filter(
      (name) => !integers.has(name) && !nullableClaimFields.has(name)
    ))
      cases.push({ table: 'sandbox_runtime_records', column, value: '' });
    const claimFaults: readonly (readonly [string, string | number])[] = [
      ['schema_version', 0],
      ['schema_version', 2],
      ['provider_mapping_version', 0],
      ['provider_mapping_version', 2],
      ['sandbox_runtime_id', testEntityId('host', 'wrong-incarnation-kind')],
      ['sandbox_runtime_id', original.sandboxRuntimeId.replace(/-7([0-9a-f]{3})-/, '-4$1-')],
      ['sandbox_runtime_id', original.sandboxRuntimeId.toUpperCase()],
      ['origin_host_epoch_id', 'a'.repeat(64)],
      ['origin_host_epoch_id', testEntityId('host', 'wrong-epoch-kind')],
      ['storage_ref', testEntityId('as', 'wrong-volume-kind')],
      ['storage_ref', testEntityId('wst', 'missing-volume')],
      ['create_attempt_id', testEntityId('as', 'wrong-attempt-kind')],
      ['writer_generation', 0],
      ['writer_generation', -1],
      ['writer_generation', 1.5],
      ['writer_generation', Number.MAX_SAFE_INTEGER + 1],
      ['writer_generation', 2],
      ['create_payload_digest', 'not-a-digest'],
      ['create_deadline', 'not-a-deadline'],
      ['provider_address', 'legacy-sandbox-name'],
      [
        'provider_address',
        original.providerAddress.slice(0, -1) +
          (original.providerAddress.endsWith('a') ? 'b' : 'a'),
      ],
      ['provider_request_uuid', '00000000-0000-0000-0000-000000000000'],
      ['provider_request_uuid', 'not-a-uuid'],
      ['provider_native_id', ''],
      ['release_proof_ref', ''],
    ];
    cases.push(
      ...claimFaults.map(([column, value]) => ({
        table: 'sandbox_runtime_records' as const,
        column,
        value,
      })),
      {
        table: 'worker_storage_bindings',
        column: 'sandbox_id',
        value: testEntityId('host', 'wrong-sandbox-kind'),
      },
      { table: 'worker_storage_bindings', column: 'sandbox_id', value: '' },
      { table: 'worker_storage_bindings', column: 'attachment_generation', value: 'not-a-counter' },
      { table: 'worker_storage_bindings', column: 'attachment_generation', value: 2 },
      { table: 'worker_storage_bindings', column: 'state', value: 'idle' }
    );
    for (const fault of cases) {
      const where =
        fault.table === 'worker_storage_bindings'
          ? 'storage_ref'
          : fault.column === 'sandbox_runtime_id'
            ? 'create_attempt_id'
            : 'sandbox_runtime_id';
      const selector =
        where === 'storage_ref'
          ? f.storageRef
          : where === 'create_attempt_id'
            ? f.attempt.attemptId
            : key.sandboxRuntimeId;
      const update = sqlite.prepare(
        `UPDATE ${fault.table} SET ${fault.column} = ? WHERE ${where} = ?`
      );
      const saved = (fault.table === 'worker_storage_bindings' ? rawBinding : rawClaim)[
        fault.column
      ];
      if (saved === undefined) throw new Error('Required fixture column is missing.');
      update.run(fault.value, selector);
      try {
        const lookup =
          fault.column === 'sandbox_runtime_id' ? { createAttemptId: f.attempt.attemptId } : key;
        expect(
          () => getWorkerStoragePlacement({ sqlite }, lookup),
          `${fault.table}.${fault.column}: ${String(fault.value)}`
        ).toThrow(WorkerStorageBindingError);
      } finally {
        update.run(saved, selector);
      }
      expect(getWorkerStoragePlacement({ sqlite }, key)).toEqual(original);
    }
    // Decoder-only history sample. A newer generation and epoch must not rewrite the old tuple.
    // The marker is not qualified release evidence, and this transaction cannot publish it.
    sqlite.pragma('ignore_check_constraints = OFF');
    const history = { ...original, releaseProofRef: 'decoder-only-marker' };
    sqlite
      .prepare(
        'UPDATE sandbox_runtime_records SET release_proof_ref = ? WHERE sandbox_runtime_id = ?'
      )
      .run(history.releaseProofRef, original.sandboxRuntimeId);
    sqlite
      .prepare('UPDATE worker_storage_bindings SET attachment_generation = ? WHERE storage_ref = ?')
      .run(original.writerGeneration + 1, f.storageRef);
    sqlite
      .prepare(
        'UPDATE nanohost_runtime_targets SET physical_epoch = ?, connection_generation = 2 WHERE target_id = ?'
      )
      .run(testEntityId('hepoch', 'a4-historical-successor'), original.runtimeTargetId);
    expect(getWorkerStoragePlacement({ sqlite }, key)).toEqual(history);
    expect(listHeldWorkerStoragePlacements({ sqlite }, history)).toEqual([]);
  } finally {
    if (sqlite.inTransaction) sqlite.exec('ROLLBACK');
    sqlite.close();
  }
  const reopened = new Database(f.path, { fileMustExist: true, readonly: true });
  try {
    const owner = { sqlite: reopened };
    expect(
      getWorkerStoragePlacement(owner, { sandboxRuntimeId: original.sandboxRuntimeId })
    ).toEqual(original);
    expect(listHeldWorkerStoragePlacements(owner, original)).toEqual([original]);
    expect(getWorkerStorageBinding(owner, { storageRef: f.storageRef })).toEqual(originalBinding);
    expect(getWorkerStorageParticipant(owner, { admissionAttemptId: f.attempt.attemptId })).toEqual(
      originalParticipant
    );
  } finally {
    reopened.close();
  }
});

/** SQL NOT NULL is the deciding admission boundary for values that cannot be stored as legal SQLite rows. */
it('A4.6 fresh baseline permits exactly the three nullable claim fields', async () => {
  const f = await admittedPlacementFixture();
  await f.write({ ...f.command, placement: { ...f.command.placement, providerRequestUuid: null } });
  await shutdownControlStoreWorkerClient();
  const sqlite = new Database(f.path, { fileMustExist: true });
  try {
    const key = { createAttemptId: f.attempt.attemptId };
    const original = getWorkerStoragePlacement({ sqlite }, key)!;
    expect(original).toMatchObject({
      providerRequestUuid: null,
      providerNativeId: null,
      releaseProofRef: null,
    });
    const required = [
      { table: 'worker_storage_bindings', column: 'sandbox_id' },
      ...claimFieldNames
        .filter((column) => !nullableClaimFields.has(column))
        .map((column) => ({ table: 'sandbox_runtime_records', column })),
    ];
    for (const field of required) {
      const where = field.table === 'worker_storage_bindings' ? 'storage_ref' : 'create_attempt_id';
      const selector = where === 'storage_ref' ? f.storageRef : f.attempt.attemptId;
      let refusal: unknown;
      try {
        sqlite
          .prepare(`UPDATE ${field.table} SET ${field.column} = NULL WHERE ${where} = ?`)
          .run(selector);
      } catch (error) {
        refusal = error;
      }
      expect(refusal, `${field.table}.${field.column}`).toMatchObject({
        code: 'SQLITE_CONSTRAINT_NOTNULL',
      });
      expect(getWorkerStoragePlacement({ sqlite }, key)).toEqual(original);
    }
  } finally {
    sqlite.close();
  }
});

it('keeps an unproved attachment fenced across reopen while a disjoint binding can proceed', () => {
  const root = mkdtempSync(join(tmpdir(), 'openkit-nanohost-storage-binding-'));
  const path = join(root, 'state.sqlite');
  const layout = {
    family: 'openkit-worker',
    version: '1',
    uid: 1000,
    gid: 1000,
    workingDirectory: '/workspace',
    platform: { architecture: 'amd64', os: 'linux' },
    targets: [{ target: '/workspace' }],
  };
  const factsFor = (scope: string) => ({
    agentSessionId: `session-${scope}`,
    authorizeContributor: () => true,
    deploymentId: 'fixture-deployment',
    expectedRevision: 1,
    layout,
    now: '2026-11-20T00:00:00.000Z',
    purpose: 'work' as const,
    responsibleUserId: 'fixture-user',
    runtimeTargetId: 'fixture-target',
    storageRef: `storage-${scope}`,
    threadId: `thread-${scope}`,
    workspaceId: `workspace-${scope}`,
  });
  const held = factsFor('held');
  const independent = factsFor('independent');

  let sqlite = new Database(path);
  try {
    sqlite.pragma('foreign_keys = ON');
    migrate(drizzle(sqlite), {
      migrationsFolder: fileURLToPath(
        new URL('../../drizzle/extensions/nanohost/', import.meta.url)
      ),
    });
    sqlite
      .prepare(`INSERT INTO nanohost_runtime_targets (
      target_id, identity_id, deployment_id, connection_generation, predecessor_fenced,
      ready, fresh_empty, physical_epoch, observed_at, slot_count
    ) VALUES ('fixture-target', 'fixture-identity', 'fixture-deployment', 1, 1, 1, 1, ?, ?, 1)`)
      .run(testEntityId('hepoch', 'claimless-fixture'), held.now);
    expect(getNanoHostRuntimeTarget({ sqlite }, 'fixture-target')).toMatchObject({
      ready: true,
      freshEmpty: true,
      physicalEpoch: testEntityId('hepoch', 'claimless-fixture'),
    });
    createWorkerStorageBinding({ sqlite }, held);
    sqlite.exec(`CREATE TEMP TRIGGER refuse_contributor BEFORE INSERT ON worker_storage_contributors
      BEGIN SELECT RAISE(ABORT, 'fixture contributor write failed'); END`);
    expect(() => reserveWorkerStorageAttachment({ sqlite }, held)).toThrow(
      'fixture contributor write failed'
    );
    expect(getWorkerStorageBinding({ sqlite }, held)).toMatchObject({
      attachmentGeneration: 0,
      contributors: [],
      revision: 1,
      state: 'idle',
    });
    sqlite.exec('DROP TRIGGER refuse_contributor');

    const reserved = reserveWorkerStorageAttachment({ sqlite }, held);
    const attachment = {
      attachmentGeneration: reserved.attachmentGeneration,
      expectedRevision: reserved.revision,
      storageRef: held.storageRef,
    };
    expect(() =>
      markWorkerStorageAttachmentUnknown(
        { sqlite },
        {
          ...attachment,
          attachmentGeneration: reserved.attachmentGeneration + 1,
        }
      )
    ).toThrow('Worker storage revision changed.');
    expect(getWorkerStorageBinding({ sqlite }, held)).toEqual(reserved);
    const retained = markWorkerStorageAttachmentUnknown({ sqlite }, attachment);
    expect(retained).toMatchObject({
      attachmentGeneration: 1,
      contributors: [{ attachmentGeneration: 1, storageRef: held.storageRef }],
      state: 'unknown',
    });

    sqlite.close();
    sqlite = new Database(path, { fileMustExist: true });
    sqlite.pragma('foreign_keys = ON');
    expect(getWorkerStorageBinding({ sqlite }, held)).toEqual(retained);
    expect(() =>
      selectWorkerStorageBinding(
        { sqlite },
        {
          ...held,
          expectedRevision: retained.revision,
        }
      )
    ).toThrow('Worker storage is fenced.');
    expect(() =>
      releaseWorkerStorageAttachment(
        { sqlite },
        {
          ...attachment,
          cleanupProved: false,
          expectedRevision: retained.revision,
        }
      )
    ).toThrow('Worker storage cleanup is not proved.');

    createWorkerStorageBinding({ sqlite }, independent);
    const disjoint = reserveWorkerStorageAttachment({ sqlite }, independent);
    expect(disjoint).toMatchObject({
      attachmentGeneration: 1,
      contributors: [{ storageRef: independent.storageRef }],
      state: 'reserved',
    });
    expect(disjoint.targets[0]?.volumeRef).not.toBe(retained.targets[0]?.volumeRef);
    expect(getWorkerStorageBinding({ sqlite }, held)).toEqual(retained);

    // GOV-016 disposition: an empty claim set is missing authority, not qualified cleanup proof.
    expect(
      sqlite
        .prepare('SELECT count(*) AS count FROM sandbox_runtime_records WHERE storage_ref = ?')
        .get(held.storageRef)
    ).toEqual({ count: 0 });
    expect(() =>
      releaseWorkerStorageAttachment(
        { sqlite },
        {
          ...attachment,
          cleanupProved: true,
          expectedRevision: retained.revision,
          now: held.now,
        }
      )
    ).toThrow('Worker storage original placement requires qualified release proof.');
    expect(getWorkerStorageBinding({ sqlite }, held)).toEqual(retained);
    sqlite.close();
    sqlite = new Database(path, { fileMustExist: true });
    sqlite.pragma('foreign_keys = ON');
    expect(getWorkerStorageBinding({ sqlite }, held)).toEqual(retained);
    expect(sqlite.pragma('foreign_key_check')).toEqual([]);
  } finally {
    if (sqlite.open) sqlite.close();
    rmSync(root, { recursive: true, force: true });
  }
});
