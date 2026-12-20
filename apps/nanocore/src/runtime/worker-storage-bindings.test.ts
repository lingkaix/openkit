import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Worker as NativeWorker, WorkerOptions } from 'node:worker_threads';
import { isRecord, writeRetainedV1 } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { createOpenKitAccessTokenRecord } from '../auth/access-token-store.js';
import {
  isWorkspaceOperationAuthorized,
  requireCurrentDeploymentAdmin,
} from '../auth/operation-authorizer.js';
import {
  createInMemoryRuntimeConfigSnapshot,
  createRuntimeConfigManager,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import { FsStore } from '../lib/store.js';
import {
  listSchedulerAdmissionEntriesForWorkspace,
  requireSchedulerAdmissionEntry,
} from '../scheduler-records.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import { readProduct } from '../storage/control-store-product-records.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from '../storage/control-store-worker-client.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { arm, observe, within } from '../storage/core-write-witness-journal.fixture.js';
import {
  type CoreDb,
  openCoreDb,
  openWorkspaceDb,
  openWorkspaceReadDb,
  serverStoragePath,
} from '../storage/db.js';
import { applyMigrations, applyScopedMigrations } from '../storage/migrate.js';
import { readThreadResumeProof } from '../storage/work-turn-admission-read.js';
import { nativeProductScope } from '../storage/workspace-file-records.js';
import {
  openAdmittedTestNanoHost,
  testWorkerExecutorNanoHostJoins,
} from '../test-support/admitted-nanohost.js';
import { createTestAgentSetup } from '../test-support/agent-environment.js';
import { createDemoStore } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { admitTestNativeEnvironmentForRoot } from '../test-support/native-environment.js';
import { resolveAgentEnvironmentPackage } from '../test-support/prepared-agent-environment.js';
import { TEST_WORKER_RELEASE_IDENTITY } from '../test-support/release-identity.js';
import { writeManagedThreadPolicyFixture } from '../test-support/resource-policy.js';
import { testVolumeAllocation } from '../test-support/sandbox-volume-fixture.js';
import { closeTestCoreDb, createTestWorkspaceDb } from '../test-support/store.js';
import { requireTestNanoHostOwner } from '../test-support/tail-port-a.js';
import { admitTestThreadRun } from '../test-support/thread-session-report.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { recordAgentEnvironmentPackageSnapshot } from './aep-snapshot-ledger.js';
import {
  markSchedulerExecutionAttemptClosing,
  requireSchedulerExecutionAttempt,
} from './execution-attempt-records.js';
import {
  bindSchedulerExecutionAttemptSession,
  closeSchedulerExecutionAttemptWithoutEffects,
  createSchedulerExecutionAttempt as createSchedulerExecutionAttemptAsync,
  finalizeSchedulerExecutionAttemptInput,
} from './execution-attempts.js';
import type { NanoHostSessionDispatch } from './nanohost-session-dispatch.js';
import { admitCoreScheduler } from './scheduler-admission-operations.js';
import { stageSchedulerStartInput } from './scheduler-input-staging.js';
import { createConfiguredWorkerLifecycleRuntime } from './turn-executor-factory.js';
import { WorkerControlGateway } from './worker-control-gateway.js';
import type { WorkerGovernanceBackend } from './worker-governance-backend.js';
import {
  WorkerGovernanceTurnExecutor,
  workerStorageWorkSlotRef,
} from './worker-governance-turn-executor.js';
import {
  activateWorkerStorageAttachment as seedAttachedStorage,
  releaseWorkerStorageAttachment as seedReleasedStorage,
  reserveWorkerStorageAttachment as seedReservedStorage,
  createWorkerStorageBinding as seedStorageBinding,
} from './worker-storage-binding-records.js';
import {
  type AdmittedWorkerStorageAttachment,
  activateWorkerStorageAttachment,
  admitWorkerStorageContributor,
  authorizeAttachedWorkerStorageReplacement,
  createAndReserveWorkerStorageAttachment,
  getWorkerStorageBinding,
  listWorkerStorageBindings,
  markWorkerStorageAttachmentUnknown,
  markWorkerStoragePurgePending,
  releaseWorkerStorageAttachment,
  reserveWorkerStorageAttachment,
  type SandboxVolumeAllocationInput,
  selectWorkerStorageBinding,
  settleWorkerStoragePurge,
  type WorkerStorageAudienceSelection,
  type WorkerStorageContributor,
  type WorkerStorageLayout,
  workerStorageDefaultWorkSlotRef,
  workerStorageLayoutDigest,
  workerStorageScopeDigest,
} from './worker-storage-bindings.js';

const purgeRace = vi.hoisted(() => ({
  signal: undefined as SharedArrayBuffer | undefined,
  database: undefined as string | undefined,
  posted: undefined as (() => void) | undefined,
  queueEntryId: 'queue-purge-reference-race',
  posts: 0,
}));
const lostAllocationReply = vi.hoisted(() => ({
  storageRef: undefined as string | undefined,
  dropped: undefined as Int32Array | undefined,
}));
vi.mock('node:worker_threads', async (load) => {
  const actual = await load<typeof import('node:worker_threads')>();
  const { controlWorkerRequest } = await import('../test-support/control-native-transport.js');
  return {
    ...actual,
    Worker: class extends actual.Worker {
      constructor(filename: string | URL, options?: WorkerOptions) {
        if (!purgeRace.signal && !lostAllocationReply.storageRef) {
          super(filename, options);
        } else {
          // Observe the real successful reply after its covering FULL COMMIT.
          // No early message listener starts the port before native entry import.
          const prelude = `
            const { parentPort, workerData } = require('node:worker_threads');
            const post = parentPort.postMessage;
            const signal = workerData.purgeRaceSignal && new Int32Array(workerData.purgeRaceSignal);
            parentPort.postMessage = function(frame, ...args) {
              const value = frame?.kind === 'core-write-reply' ? frame.reply : undefined;
              if (workerData.lostStorageRef && value?.operation === 'nanohost-owner' &&
                  value.status === 'ok' && value.result?.kind === 'worker-storage-binding' &&
                  value.result.value?.storageRef === workerData.lostStorageRef &&
                  Atomics.compareExchange(workerData.droppedAllocationReply, 0, 0, 1) === 0) {
                // Exit after the original FULL commit, before the reply reaches Main.
                process.exit(19);
              }
              if (signal && value?.operation === 'transition' && value.status === 'ok' &&
                  value.result?.kind === 'queue' &&
                  value.result.entry.queueEntryId === workerData.purgeRaceQueueEntryId) {
                Atomics.store(signal, 0, 1);
                Atomics.notify(signal, 0);
              }
              return post.call(this, frame, ...args);
            };
          `;
          const entry = options?.eval
            ? String(filename)
            : `import(${JSON.stringify(String(filename))});`;
          super(prelude + entry, {
            ...options,
            eval: true,
            workerData: {
              ...options?.workerData,
              purgeRaceSignal: purgeRace.signal,
              purgeRaceQueueEntryId: purgeRace.queueEntryId,
              lostStorageRef: lostAllocationReply.storageRef,
              droppedAllocationReply: lostAllocationReply.dropped,
            },
          });
        }
      }
      override postMessage(...args: Parameters<NativeWorker['postMessage']>) {
        const message: unknown = controlWorkerRequest(args[0]);
        let selected = false;
        if (
          isRecord(message) &&
          message.operation === 'transition' &&
          message.database === purgeRace.database &&
          isRecord(message.transition) &&
          message.transition.kind === 'scheduler-work' &&
          message.content instanceof ArrayBuffer
        ) {
          const input: unknown = JSON.parse(new TextDecoder().decode(message.content));
          selected =
            isRecord(input) &&
            isRecord(input.entry) &&
            input.entry.queueEntryId === purgeRace.queueEntryId;
        }
        super.postMessage(...args);
        if (selected) {
          purgeRace.posts += 1;
          purgeRace.posted?.();
        }
      }
    },
  };
});

const NOW = '2026-09-10T00:00:00.000Z';
const HOST_EPOCH = 'hepoch_019af584-0000-7abc-8123-456789abcdef';
const LAYOUT: WorkerStorageLayout = {
  family: 'openkit-worker',
  version: '1',
  uid: 1000,
  gid: 1000,
  workingDirectory: '/tmp/openkit-bootstrap',
  platform: { architecture: 'amd64', os: 'linux' },
  targets: [{ target: '/workspace' }, { target: '/sandbox' }],
};

const nativeFixtures = new Map<string, { sqlite: Database.Database }>();

function bindingDb(coreDb: CoreDb) {
  return nativeFixtures.get(coreDb.dataRoot)!;
}

/** Creates one migrated Core database with its configured NanoHost target. */
async function createCoreDb(): Promise<CoreDb> {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-worker-storage-'));
  const coreDb = openCoreDb(dataRoot);
  onTestFinished(async () => {
    await shutdownControlStoreWorkerClient();
    nativeFixtures.get(dataRoot)?.sqlite.close();
    nativeFixtures.delete(dataRoot);
    if (coreDb.sqlite.open) coreDb.sqlite.close();
    rmSync(dataRoot, { force: true, recursive: true });
  });
  applyMigrations(coreDb);
  await openAdmittedTestNanoHost(coreDb);
  const sqlite = new Database(serverStoragePath(dataRoot, 'nanohost'), { fileMustExist: true });
  nativeFixtures.set(dataRoot, { sqlite });
  sqlite
    .prepare(
      `INSERT INTO nanohost_runtime_targets (
           target_id, identity_id, deployment_id, connection_generation,
           predecessor_fenced, ready, fresh_empty, physical_epoch, observed_at, slot_count, lifecycle_state
         ) VALUES ('target_1', 'identity_1', 'deployment_1', 1, 1, 1, 1, ?, ?, 1, 'Online')`
    )
    .run(HOST_EPOCH, NOW);
  return coreDb;
}

function sandboxAllocation(seed: string): SandboxVolumeAllocationInput {
  return {
    sandboxRuntimeId: testEntityId('sbxi', `storage-allocation-${seed}`),
    sandboxBindingRef: `sandbox_${seed}`,
    sandboxIntegrationBindingRef: `integration_${seed}`,
    sandboxCompatibilityKey: `compatibility_${seed}`,
    originPhysicalEpoch: HOST_EPOCH,
    imageDigest: `sha256:${'a'.repeat(64)}`,
    createRequestId: `create_${seed}`,
    allocDeadlineAt: '2026-09-10T00:05:00.000Z',
    maxActiveTurns: 1,
  };
}

function readAllocatedSandbox(coreDb: CoreDb, sandboxRuntimeId: string) {
  return bindingDb(coreDb)
    .sqlite.prepare(`SELECT sandbox_binding_ref AS sandboxBindingRef,
      origin_physical_epoch AS originPhysicalEpoch, create_request_id AS createRequestId,
      alloc_deadline_at AS allocDeadlineAt, lifecycle_state AS state
      FROM sandbox_runtime_records WHERE sandbox_runtime_id = ?`)
    .get(sandboxRuntimeId);
}

/** Drains the native owner before closing the Main view of its Core database. */
async function closeCoreDb(coreDb: CoreDb): Promise<void> {
  await shutdownControlStoreWorkerClient();
  if (coreDb.sqlite.open) coreDb.sqlite.close();
}

const EMPTY_POLICY_DOCUMENT = { schemaVersion: 1, statements: [] } as const;

/** Canonical Thread id derived from a readable fixture label. */
function fixtureThreadId(seed: string): string {
  return testEntityId('th', seed);
}

/** Canonical Launch id derived from a readable fixture label. */
function fixtureLaunchId(seed: string): string {
  return testEntityId('launch', seed);
}

function ensureActiveTestUser(coreDb: CoreDb, userId: string): void {
  coreDb.sqlite
    .prepare(`INSERT INTO users (id,kind,display_name,email,email_verified,created_at,updated_at,status)
      VALUES (?,'human','Storage contributor',?,0,0,0,'active') ON CONFLICT(id) DO NOTHING`)
    .run(userId, `${userId}@example.invalid`);
}

/** Gives the attachment operation a real pending Core attempt, acknowledged Workspace, and active native Policy publication. */
async function admitAttachmentFixture(
  coreDb: CoreDb,
  input: {
    workspaceId: string;
    threadId: string;
    responsibleUserId: string;
    launchId?: string;
    storageRef?: string;
  }
) {
  const ownerUserId = ensureLocalUser(coreDb);
  const contributors = [
    ...new Set([input.responsibleUserId, reservation().responsibleUserId]),
  ].filter((id) => id !== ownerUserId);
  for (const userId of contributors) ensureActiveTestUser(coreDb, userId);
  const existingContributors = input.storageRef
    ? (getWorkerStorageBinding(bindingDb(coreDb), { storageRef: input.storageRef })?.contributors ??
      [])
    : [];
  const seededThreadIds = [
    ...new Set([input.threadId, ...existingContributors.map((c) => c.threadId)]),
  ];
  await shutdownControlStoreWorkerClient();
  const bootstrapStore = new FsStore({ dataRoot: coreDb.dataRoot });
  await bootstrapStore.importWorkspaceSnapshot({
    workspace: {
      id: input.workspaceId,
      name: 'Storage binding fixture',
      kind: 'code',
      status: 'active',
      counts: { threadCount: seededThreadIds.length, artifactCount: 0, knowledgeEntryCount: 0 },
      createdAt: NOW,
      updatedAt: NOW,
    },
    threads: seededThreadIds.map((threadId) => ({
      id: threadId,
      owner: { kind: 'workspace' as const, workspaceId: input.workspaceId },
      name: `Fixture thread ${threadId}`,
      preview: 'Storage attachment fixture thread.',
      status: 'active' as const,
      entryPath: 'conversation' as const,
      visibility: 'workspace' as const,
      createdAt: NOW,
      updatedAt: NOW,
    })),
    knowledge: [],
    turns: [],
    itemRevisions: [],
    artifacts: [],
    turnEvents: [],
    notebookInitialization: {
      requestId: randomUUID(),
      producer: { kind: 'user', id: ownerUserId },
      instructionReference: 'test-fixture:worker-storage-bindings',
    },
    initialNotebookFiles: {},
  });
  await shutdownControlStoreWorkerClient();
  recordWorkspaceOwnerMembership({
    coreDb,
    workspaceId: input.workspaceId,
    ownerUserId,
    memberUserIds: contributors,
  });
  await shutdownControlStoreWorkerClient();
  const store = new FsStore({ dataRoot: coreDb.dataRoot });
  const knownThreads = new Set(seededThreadIds);
  const { value } = await openAdmittedTestNanoHost(coreDb);
  const target = await value.owner.readRuntimeTarget('target_1');
  if (target.state !== 'ready' || !target.value) throw new Error('Fixture target is unavailable.');
  const workspaceScope = nativeProductScope(coreDb.dataRoot, {
    kind: 'workspace',
    workspaceId: input.workspaceId,
  });
  await getControlStoreWorkerClient().open({
    database: `workspace:${workspaceScope.path}`,
    path: workspaceScope.path,
    dataRoot: coreDb.dataRoot,
    create: false,
    initialize: 'workspace',
    productOwner: workspaceScope.owner,
    contentMount: workspaceScope.contentMount,
  });
  const workspaceConfigRoot = join(coreDb.dataRoot, 'workspaces', input.workspaceId, 'config');
  mkdirSync(workspaceConfigRoot, { recursive: true });
  writeFileSync(
    join(workspaceConfigRoot, 'workspace.jsonc'),
    JSON.stringify({
      schemaVersion: 1,
      workspace: {
        name: 'Storage binding fixture',
        policy: { mediation: EMPTY_POLICY_DOCUMENT },
      },
    })
  );
  const configManager = createRuntimeConfigManager({ dataRoot: coreDb.dataRoot });
  await configManager.bindNativePolicyPublication(coreDb);

  interface AdmittedAttempt {
    readonly attemptId: string;
    readonly threadId: string;
    readonly launchId: string;
    readonly owner: AdmittedWorkerStorageAttachment;
    readonly authorizeContributors: WorkerStorageAudienceSelection['authorizeContributors'];
  }
  const attemptsByKey = new Map<string, AdmittedAttempt>();
  const openAttemptByThread = new Map<string, AdmittedAttempt>();
  let attemptCounter = 0;

  const admitAttempt = async (opts: {
    readonly threadId: string;
    readonly launchId: string;
    readonly responsibleUserId: string;
  }): Promise<AdmittedAttempt> => {
    const key = `${opts.threadId}:${opts.launchId}`;
    const existing = attemptsByKey.get(key);
    if (existing) return existing;
    const busyOnThread = openAttemptByThread.get(opts.threadId);
    if (busyOnThread) return busyOnThread;
    if (!knownThreads.has(opts.threadId)) {
      await store.createThread(
        input.workspaceId,
        `Fixture thread ${opts.threadId}`,
        opts.threadId,
        'conversation',
        { visibility: 'workspace' }
      );
      knownThreads.add(opts.threadId);
    }
    const seq = ++attemptCounter;
    const turnId = testEntityId('tu', `attachment-fixture-${seq}`);
    const queueEntryId = `queue-attachment-fixture-${seq}`;
    const requestId = randomUUID();
    const triggerActor = { kind: 'user' as const, id: opts.responsibleUserId };
    const text = 'Prepare an attachment for the original Workspace.';
    const inputRef = await stageSchedulerStartInput(
      coreDb.dataRoot,
      { workspaceId: input.workspaceId, threadId: opts.threadId, turnId },
      requestId,
      text
    );
    const admitted = await admitCoreScheduler(coreDb, {
      mode: 'create',
      entry: {
        backendId: 'nanohost',
        queueEntryId,
        requestId,
        requestedAgentId: 'agent_worker',
        timestamp: new Date().toISOString(),
        triggerActor,
        workspaceId: input.workspaceId,
        threadId: opts.threadId,
        turnId,
        inputRef,
      },
    });
    if (admitted.kind !== 'queue') throw new Error('Fixture admission did not return queue.');
    const created = await createSchedulerExecutionAttemptAsync(coreDb, {
      entry: admitted.entry,
      preparationInput: { admission: admitted.entry },
      now: () => new Date().toISOString(),
    });
    await bindSchedulerExecutionAttemptSession(coreDb, {
      attemptId: created.attemptId,
      launchId: opts.launchId,
      now: () => new Date().toISOString(),
    });
    const packageSnapshotId = `aepsnap_${turnId}_${opts.launchId}`;
    await finalizeSchedulerExecutionAttemptInput(coreDb, {
      attemptId: created.attemptId,
      inputRef: packageSnapshotId,
      bindingRef: `attempt-binding:${created.attemptId}`,
      now: () => new Date().toISOString(),
    });
    const lineage = {
      workspaceId: input.workspaceId,
      threadId: opts.threadId,
      turnId,
      triggerActor,
      launchId: opts.launchId,
      packageSnapshotId,
      agentId: 'agent_worker',
    };
    const attemptOwner: AdmittedWorkerStorageAttachment = {
      attemptId: created.attemptId,
      target: target.value!,
      readSnapshot: value.owner.readSnapshot,
      write: value.owner.writeStorageAttachment,
      expectedAttempt: { expectedAttemptBackendId: 'nanohost' },
    };
    const authorizeContributors: WorkerStorageAudienceSelection['authorizeContributors'] = async (
      listed
    ) => {
      const policy =
        configManager
          .current()
          .workspaceConfigs.find((entry) => entry.workspaceId === input.workspaceId)?.config
          .workspace.policy?.mediation ?? EMPTY_POLICY_DOCUMENT;
      const result = await value.owner.readSnapshot('nanohost.core-workspace-storage-audience', [
        input.workspaceId,
        lineage,
        policy,
        listed.map(({ workspaceId, threadId, contributorRef }) => ({
          workspaceId,
          threadId,
          contributorRef,
        })),
      ]);
      if (result.state !== 'ready') throw new Error(`NanoHost audience read: ${result.reason}`);
      return result.value;
    };
    const record: AdmittedAttempt = {
      attemptId: created.attemptId,
      threadId: opts.threadId,
      launchId: opts.launchId,
      owner: attemptOwner,
      authorizeContributors,
    };
    attemptsByKey.set(key, record);
    openAttemptByThread.set(opts.threadId, record);
    return record;
  };

  let active = await admitAttempt({
    threadId: input.threadId,
    launchId: input.launchId ?? fixtureLaunchId('1'),
    responsibleUserId: input.responsibleUserId,
  });

  return {
    owner: active.owner,
    authorizeContributors: active.authorizeContributors,
    configManager,
    ownerUserId,
    reserve: async (reserveInput: Parameters<typeof reserveWorkerStorageAttachment>[1]) => {
      const attempt = await admitAttempt({
        threadId: reserveInput.threadId,
        launchId: reserveInput.launchId,
        responsibleUserId: reserveInput.responsibleUserId,
      });
      const result = await reserveWorkerStorageAttachment(
        coreDb,
        { ...reserveInput, authorizeContributors: attempt.authorizeContributors },
        attempt.owner
      );
      active = attempt;
      return result;
    },
    activate: (activateInput: Parameters<typeof activateWorkerStorageAttachment>[1]) =>
      activateWorkerStorageAttachment(coreDb, activateInput, active.owner),
    release: async (releaseInput: Parameters<typeof releaseWorkerStorageAttachment>[1]) => {
      // The current release owner requires the stop-atomic proof: the admitted Sandbox first
      // records its Stop, then the release carries the verified cleanup proof.
      if (releaseInput.sandboxBindingRef) {
        await requireTestNanoHostOwner(coreDb).harnessLifecycle({
          kind: 'sandbox.fence',
          sandboxBindingRef: releaseInput.sandboxBindingRef,
          timestamp: NOW,
        });
      }
      const released = await releaseWorkerStorageAttachment(
        coreDb,
        { ...releaseInput, proofKind: 'stopped_ack', workspaceCleanupReadbackVerified: true },
        requireTestNanoHostOwner(coreDb).releaseIdleSandboxStorage
      );
      await closeSchedulerExecutionAttemptWithoutEffects(coreDb, {
        attemptId: active.attemptId,
        noOutstandingEffects: true,
        cause: 'turn-completed',
      });
      attemptsByKey.delete(`${active.threadId}:${active.launchId}`);
      if (openAttemptByThread.get(active.threadId) === active) {
        openAttemptByThread.delete(active.threadId);
      }
      return released;
    },
  };
}

/** Supplies the original reservation tuple for either a fixture seed or the API under test. */
function reservation(workspaceId = 'ws_00000000-0000-73c3-900f-8d310e4ba201', seed = 'fixture') {
  return {
    launchId: fixtureLaunchId(seed),
    authorizeContributors: authorizeWithNullProof(allowContributor),
    deploymentId: 'deployment_1',
    layout: LAYOUT,
    now: NOW,
    purpose: 'work' as const,
    responsibleUserId: 'usr_00000000-0000-7e68-8ab1-8dcac1be1b5b',
    runtimeTargetId: 'target_1',
    threadId: fixtureThreadId(seed),
    workspaceId,
  };
}

function seedReservation(
  coreDb: CoreDb,
  input: ReturnType<typeof reservation>,
  sandboxBindingRef = `storage-record-fixture:${input.launchId}`
) {
  const owner = bindingDb(coreDb);
  return owner.sqlite
    .transaction(() => {
      const binding = seedStorageBinding(owner, nativeAudience(input));
      return seedReservedStorage(owner, {
        ...nativeAudience(input),
        sandboxBindingRef,
        expectedRevision: binding.revision,
        storageRef: binding.storageRef,
      });
    })
    .immediate();
}

function createBinding(coreDb: CoreDb, workspaceId?: string, seed?: string) {
  const reserved = seedReservation(coreDb, reservation(workspaceId, seed));
  return seedReleasedStorage(bindingDb(coreDb), {
    attachmentGeneration: reserved.attachmentGeneration,
    cleanupProved: true,
    expectedRevision: reserved.revision,
    now: NOW,
    sandboxBindingRef: reserved.currentSandboxBindingRef,
    storageRef: reserved.storageRef,
  });
}

/** Allows every contributor in tests that are not exercising revocation. */
function allowContributor(_contributor: WorkerStorageContributor): boolean {
  return true;
}

/**
 * Fixture-only audience read for writes with no admitted owner (proof: null; a null proof never
 * admits on an admitted write). Checks contributors in stored order up to the first denial.
 */
function authorizeWithNullProof(
  authorize: (contributor: WorkerStorageContributor) => boolean
): WorkerStorageAudienceSelection['authorizeContributors'] {
  return async (contributors) => {
    const authorizedContributorRefs: string[] = [];
    for (const contributor of contributors) {
      if (!authorize(contributor)) break;
      authorizedContributorRefs.push(contributor.contributorRef);
    }
    return { authorizedContributorRefs, proof: null };
  };
}

/** Native record seeds and selections keep their synchronous per-contributor predicate. */
function nativeAudience<T extends { readonly authorizeContributors: unknown }>(
  input: T,
  authorizeContributor: (contributor: WorkerStorageContributor) => boolean = allowContributor
): Omit<T, 'authorizeContributors'> & {
  readonly authorizeContributor: (contributor: WorkerStorageContributor) => boolean;
} {
  const { authorizeContributors: _main, ...facts } = input;
  return { ...facts, authorizeContributor };
}

/** Builds the exact Main selection facts for one binding revision. */
function selection(binding: Awaited<ReturnType<typeof createBinding>>) {
  return {
    authorizeContributors: authorizeWithNullProof(allowContributor),
    expectedRevision: binding.revision,
    layout: LAYOUT,
    purpose: 'work' as const,
    responsibleUserId: 'usr_00000000-0000-7e68-8ab1-8dcac1be1b5b',
    storageRef: binding.storageRef,
    threadId: fixtureThreadId('1'),
    workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
  };
}

describe('Worker storage bindings', () => {
  it('refuses purge when a native Scheduler reference commits after the authentic absence callback', async () => {
    await shutdownControlStoreWorkerClient();
    const coreDb = await createCoreDb();
    const userId = ensureLocalUser(coreDb);
    const workspaceId = testEntityId('ws', 'purge-reference-race');
    const threadId = testEntityId('th', 'purge-reference-race');
    recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId: userId });
    purgeRace.database = `core:${coreDb.sqlite.name}`;
    purgeRace.signal = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
    purgeRace.posts = 0;
    const signal = new Int32Array(purgeRace.signal);
    let blocker: CoreDb | undefined;
    let admission: ReturnType<typeof admitCoreScheduler> | undefined;
    try {
      const reserved = seedReservation(coreDb, {
        launchId: testEntityId('launch', 'purge-reference-race'),
        authorizeContributor: allowContributor,
        deploymentId: 'deployment_1',
        layout: LAYOUT,
        now: NOW,
        purpose: 'work',
        responsibleUserId: userId,
        runtimeTargetId: 'target_1',
        threadId,
        workspaceId,
      });
      const idle = seedReleasedStorage(bindingDb(coreDb), {
        attachmentGeneration: reserved.attachmentGeneration,
        cleanupProved: true,
        expectedRevision: reserved.revision,
        now: NOW,
        sandboxBindingRef: reserved.currentSandboxBindingRef,
        storageRef: reserved.storageRef,
      });
      const requestId = 'request-purge-reference-race';
      const turnId = testEntityId('tu', 'purge-reference-race');
      const workspaceDb = openWorkspaceDb(coreDb.dataRoot, workspaceId);
      try {
        applyScopedMigrations(workspaceDb);
      } finally {
        workspaceDb.sqlite.close();
      }
      const inputRef = await stageSchedulerStartInput(
        coreDb.dataRoot,
        { workspaceId, threadId, turnId },
        requestId,
        'Preserve the selected Worker storage.'
      );
      // The baseline fixture admitted the owner before the race fault was armed.
      await shutdownControlStoreWorkerClient();
      const nativeOwner = (await openAdmittedTestNanoHost(coreDb)).value.owner;
      blocker = openCoreDb(coreDb.dataRoot);
      blocker.sqlite.exec('BEGIN IMMEDIATE');
      const posted = new Promise<void>((resolve) => {
        purgeRace.posted = resolve;
      });
      admission = admitCoreScheduler(coreDb, {
        mode: 'create',
        entry: {
          backendId: 'nanohost',
          queueEntryId: purgeRace.queueEntryId,
          requestId,
          requestedAgentId: 'agent_worker',
          timestamp: NOW,
          triggerActor: { kind: 'user', id: userId },
          workspaceId,
          threadId,
          turnId,
          inputRef,
          workerStorageChoice: {
            kind: 'selected',
            storageRef: idle.storageRef,
            expectedRevision: idle.revision,
            purpose: 'work',
            goalId: null,
            taskId: null,
          },
        },
      });
      void admission.catch(() => undefined);
      await Promise.race([
        posted,
        admission.then(() => {
          throw new Error('Scheduler admission completed before its post was observed.');
        }),
      ]);
      let referenceChecks = 0;
      const actor = { kind: 'local' as const, userId };
      const disposition = await markWorkerStoragePurgePending(
        coreDb,
        {
          authorizePurge: () => {
            requireCurrentDeploymentAdmin(coreDb, actor);
            return isWorkspaceOperationAuthorized(coreDb, actor, workspaceId, {
              authentication: 'deployment-admin',
              mutating: true,
              policyOperation: 'workspace.configure',
            });
          },
          expectedRevision: idle.revision,
          hasSurvivingReferences: () => {
            referenceChecks += 1;
            const hasReference = listSchedulerAdmissionEntriesForWorkspace(coreDb, {
              workspaceId,
              statuses: ['queued', 'denied', 'admitted'],
            }).some(
              (entry) =>
                entry.workerStorageChoice?.kind === 'selected' &&
                entry.workerStorageChoice.storageRef === idle.storageRef
            );
            expect(hasReference).toBe(false);
            blocker!.sqlite.exec('COMMIT');
            // Main must wait synchronously here so the callback returns its genuine
            // earlier observation only after the actual native admission commits.
            const waited = Atomics.wait(signal, 0, 0, 10_000);
            if (waited === 'timed-out')
              throw new Error('The genuine Scheduler FULL reply was not observed.');
            expect(Atomics.load(signal, 0)).toBe(1);
            return hasReference;
          },
          storageRef: idle.storageRef,
        },
        nativeOwner.reserveStoragePurge
      ).then(
        (binding) => ({ kind: 'fulfilled' as const, binding }),
        (error: unknown) => ({ kind: 'rejected' as const, error })
      );
      expect(
        referenceChecks,
        disposition.kind === 'rejected' ? String(disposition.error) : disposition.kind
      ).toBe(1);
      const queued = await admission;
      if (queued.kind !== 'queue')
        throw new Error('The real Scheduler did not retain its queue entry.');
      expect(purgeRace.posts).toBe(1);
      // Persistent Worker Volumes forbids purge while future work references it.
      // Soft assertions retain the OLD counterexample and its cold durable state.
      expect.soft(disposition.kind).toBe('rejected');
      if (disposition.kind === 'rejected')
        expect(disposition.error).toMatchObject({ code: 'purge_blocked' });
      expect
        .soft(getWorkerStorageBinding(bindingDb(coreDb), { storageRef: idle.storageRef }))
        .toEqual(idle);
      expect(requireSchedulerAdmissionEntry(coreDb, purgeRace.queueEntryId)).toEqual(queued.entry);
      await closeCoreDb(coreDb);
      const reopened = openCoreDb(coreDb.dataRoot);
      try {
        expect
          .soft(getWorkerStorageBinding(bindingDb(reopened), { storageRef: idle.storageRef }))
          .toEqual(idle);
        expect(requireSchedulerAdmissionEntry(reopened, purgeRace.queueEntryId)).toEqual(
          queued.entry
        );
      } finally {
        reopened.sqlite.close();
      }
    } finally {
      if (blocker?.sqlite.inTransaction) blocker.sqlite.exec('ROLLBACK');
      if (blocker?.sqlite.open) blocker.sqlite.close();
      await admission?.catch(() => undefined);
      await closeCoreDb(coreDb);
      purgeRace.signal = undefined;
      purgeRace.database = undefined;
      purgeRace.posted = undefined;
      purgeRace.posts = 0;
    }
  });

  it('SC-36 (V1/S1, P2/L0): publishes the original Create with Attached Volume before Ready', async () => {
    const coreDb = await createCoreDb();
    const allocation = sandboxAllocation('atomic');
    const input = {
      ...reservation(undefined, 'atomic'),
      sandboxBindingRef: allocation.sandboxBindingRef,
      sandboxAllocation: allocation,
    };
    const { owner, activate, authorizeContributors } = await admitAttachmentFixture(coreDb, input);
    coreDb.sqlite.exec('PRAGMA query_only = ON');
    const allocated = await createAndReserveWorkerStorageAttachment(
      coreDb,
      { ...input, authorizeContributors },
      owner
    );

    expect(allocated).toMatchObject({
      attachmentGeneration: 1,
      reservationLaunchId: fixtureLaunchId('atomic'),
      currentSandboxBindingRef: allocation.sandboxBindingRef,
      contributors: [{ attachmentGeneration: 1, threadId: fixtureThreadId('atomic') }],
      revision: 2,
      state: 'attached',
    });
    expect(getWorkerStorageBinding(bindingDb(coreDb), allocated)).toEqual(allocated);
    const original = {
      sandboxBindingRef: allocation.sandboxBindingRef,
      originPhysicalEpoch: allocation.originPhysicalEpoch,
      createRequestId: allocation.createRequestId,
      allocDeadlineAt: allocation.allocDeadlineAt,
    };
    expect(readAllocatedSandbox(coreDb, allocation.sandboxRuntimeId)).toEqual({
      ...original,
      state: 'allocating',
    });

    const ready = await activate({
      attachmentGeneration: allocated.attachmentGeneration,
      expectedRevision: allocated.revision,
      sandboxBindingRef: allocation.sandboxBindingRef,
      createOriginPhysicalEpoch: allocation.originPhysicalEpoch,
      storageRef: allocated.storageRef,
      targets: allocated.targets.map((target) => ({ ...target, initialized: true })),
    });
    expect(ready).toMatchObject({
      attachmentGeneration: allocated.attachmentGeneration,
      currentSandboxBindingRef: allocation.sandboxBindingRef,
      state: 'attached',
    });
    expect(readAllocatedSandbox(coreDb, allocation.sandboxRuntimeId)).toEqual({
      ...original,
      state: 'open',
    });
  });

  it('SC-36 (V1, P2/L0): attaches an existing Ready Volume only if Sandbox allocation commits', async () => {
    const coreDb = await createCoreDb();
    const binding = createBinding(coreDb);
    const allocation = sandboxAllocation('native_owner');
    const input = {
      ...selection(binding),
      launchId: fixtureLaunchId('native_owner'),
      runtimeTargetId: 'target_1',
      sandboxBindingRef: allocation.sandboxBindingRef,
      sandboxAllocation: allocation,
    };
    const { reserve } = await admitAttachmentFixture(coreDb, input);
    coreDb.sqlite.exec('PRAGMA query_only = ON');
    bindingDb(
      coreDb
    ).sqlite.exec(`CREATE TRIGGER reject_allocation BEFORE INSERT ON sandbox_runtime_records
      BEGIN SELECT RAISE(ABORT, 'fixture allocation write failed'); END`);
    await expect(reserve(input)).rejects.toThrow('Control database writer operation failed.');
    expect(getWorkerStorageBinding(bindingDb(coreDb), binding)).toEqual(binding);
    expect(readAllocatedSandbox(coreDb, allocation.sandboxRuntimeId)).toBeUndefined();
    bindingDb(coreDb).sqlite.exec('DROP TRIGGER reject_allocation');

    const allocated = await reserve(input);
    expect(allocated).toMatchObject({
      attachmentGeneration: binding.attachmentGeneration + 1,
      reservationLaunchId: fixtureLaunchId('native_owner'),
      currentSandboxBindingRef: allocation.sandboxBindingRef,
      revision: binding.revision + 1,
      state: 'attached',
      storageRef: binding.storageRef,
    });
    expect(allocated.contributors.at(-1)).toMatchObject({ threadId: fixtureThreadId('1') });
    expect(getWorkerStorageBinding(bindingDb(coreDb), binding)).toEqual(allocated);
    expect(readAllocatedSandbox(coreDb, allocation.sandboxRuntimeId)).toMatchObject({
      createRequestId: allocation.createRequestId,
      state: 'allocating',
    });
  });

  it('A1 (V1/SC-36): refuses a Volume attachment without Sandbox(Allocating)', async () => {
    const coreDb = await createCoreDb();
    const input = { ...reservation(undefined, 'half_volume'), storageRef: 'storage_half_volume' };
    const { owner, authorizeContributors } = await admitAttachmentFixture(coreDb, input);
    // Deliberately exercise the runtime boundary with the allocation field omitted.
    const outcome = await Promise.allSettled([
      Reflect.apply(createAndReserveWorkerStorageAttachment, undefined, [
        coreDb,
        { ...input, authorizeContributors },
        owner,
      ]),
    ]);
    expect.soft(outcome[0]?.status).toBe('rejected');
    expect(getWorkerStorageBinding(bindingDb(coreDb), input)).toBeNull();
  });

  it('A3 (P2/L0): recovers a lost allocation reply by the original Create key', async () => {
    const allocation = sandboxAllocation('lost_reply');
    const storageRef = 'storage_lost_reply';
    const dropped = new Int32Array(new SharedArrayBuffer(4));
    lostAllocationReply.storageRef = storageRef;
    lostAllocationReply.dropped = dropped;
    try {
      const coreDb = await createCoreDb();
      const input = {
        ...reservation(undefined, 'lost_reply'),
        storageRef,
        sandboxBindingRef: allocation.sandboxBindingRef,
        sandboxAllocation: allocation,
      };
      const { owner, authorizeContributors } = await admitAttachmentFixture(coreDb, input);
      const [outcome] = await Promise.allSettled([
        createAndReserveWorkerStorageAttachment(coreDb, { ...input, authorizeContributors }, owner),
      ]);
      expect(Atomics.load(dropped, 0)).toBe(1);
      expect(
        bindingDb(coreDb)
          .sqlite.prepare(`SELECT sandbox_runtime_id AS sandboxRuntimeId,
        lifecycle_state AS state FROM sandbox_runtime_records WHERE create_request_id = ?`)
          .all(allocation.createRequestId)
      ).toEqual([{ sandboxRuntimeId: allocation.sandboxRuntimeId, state: 'allocating' }]);
      const committed = getWorkerStorageBinding(bindingDb(coreDb), { storageRef });
      expect(committed).toMatchObject({
        attachmentGeneration: 1,
        currentSandboxBindingRef: allocation.sandboxBindingRef,
        state: 'attached',
      });
      expect(outcome).toEqual({ status: 'fulfilled', value: committed });
    } finally {
      lostAllocationReply.storageRef = undefined;
      lostAllocationReply.dropped = undefined;
    }
  });

  it('rr-s1-commit-path a: reads a lost allocation reply by the original key after the owner goes offline', async () => {
    const coreDb = await createCoreDb();
    const allocation = sandboxAllocation('owner_offline');
    const input = {
      ...reservation(undefined, 'owner_offline'),
      storageRef: 'rr-allocation-owner-offline',
      sandboxBindingRef: allocation.sandboxBindingRef,
      sandboxAllocation: allocation,
    };
    const { owner, authorizeContributors } = await admitAttachmentFixture(coreDb, input);
    const independent = new Database(serverStoragePath(coreDb.dataRoot, 'nanohost'), {
      fileMustExist: true,
      readonly: true,
    });
    onTestFinished(() => independent.close());
    let committed: Awaited<ReturnType<typeof owner.write>> | undefined;
    const write = vi.fn<typeof owner.write>(async (request, gate) => {
      committed = await owner.write(request, gate);
      await shutdownControlStoreWorkerClient();
      throw new ControlStoreWorkerError('unavailable', 'unknown');
    });
    const readSnapshot = vi.fn<typeof owner.readSnapshot>(async () => {
      throw new Error('The original owner is offline.');
    });
    const [outcome] = await Promise.allSettled([
      createAndReserveWorkerStorageAttachment(
        coreDb,
        { ...input, authorizeContributors },
        { ...owner, readSnapshot, write }
      ),
    ]);
    expect(write).toHaveBeenCalledTimes(1);
    expect(readSnapshot).not.toHaveBeenCalled();
    expect(
      independent.prepare('SELECT create_request_id FROM sandbox_runtime_records').pluck().all()
    ).toEqual([allocation.createRequestId]);
    expect(committed).toMatchObject({ currentSandboxBindingRef: allocation.sandboxBindingRef });
    expect(outcome).toEqual({ status: 'fulfilled', value: committed });
  });

  it('rr-s1-commit-path b: rejects Ready when the original grant is revoked after the caller check', async () => {
    const coreDb = await createCoreDb();
    const allocation = sandboxAllocation('ready_revoked');
    const input = {
      ...reservation(undefined, 'ready_revoked'),
      sandboxBindingRef: allocation.sandboxBindingRef,
      sandboxAllocation: allocation,
    };
    const { owner, authorizeContributors } = await admitAttachmentFixture(coreDb, input);
    const allocated = await createAndReserveWorkerStorageAttachment(
      coreDb,
      { ...input, authorizeContributors },
      owner
    );
    const pause = arm((s) => s.pauseWorkerAt('before-dequeue', { operation: 'nanohost-owner' }));
    expect(requireSchedulerExecutionAttempt(coreDb, owner.attemptId).phase).toBe('open');
    const activation = observe(
      activateWorkerStorageAttachment(
        coreDb,
        {
          storageRef: allocated.storageRef,
          attachmentGeneration: allocated.attachmentGeneration,
          expectedRevision: allocated.revision,
          sandboxBindingRef: allocation.sandboxBindingRef,
          createOriginPhysicalEpoch: allocation.originPhysicalEpoch,
          targets: allocated.targets.map((target) => ({ ...target, initialized: true })),
          receiptDigest: `sha256:${'a'.repeat(64)}`,
        },
        owner
      )
    );
    try {
      await within(pause.reached);
      markSchedulerExecutionAttemptClosing(coreDb, {
        attemptId: owner.attemptId,
        cause: 'test-revoked-before-ready',
      });
    } finally {
      pause.release();
      pause.disarm();
    }
    const result = await within(activation);
    expect
      .soft(result)
      .toMatchObject({ ok: false, error: { code: 'precondition', commit: 'not-committed' } });
    expect.soft(getWorkerStorageBinding(bindingDb(coreDb), allocated)).toEqual(allocated);
    expect(requireSchedulerExecutionAttempt(coreDb, owner.attemptId).phase).toBe('closing');
    expect(readAllocatedSandbox(coreDb, allocation.sandboxRuntimeId)).not.toMatchObject({
      state: 'open',
    });
  });

  it('rr-s1-commit-path c: replays the original committed allocation after the attempt starts closing', async () => {
    const coreDb = await createCoreDb();
    const allocation = sandboxAllocation('replay_closing');
    const input = {
      ...reservation(undefined, 'replay_closing'),
      storageRef: 'rr-allocation-replay-closing',
      sandboxBindingRef: allocation.sandboxBindingRef,
      sandboxAllocation: allocation,
    };
    const { owner, authorizeContributors } = await admitAttachmentFixture(coreDb, input);
    const original = await createAndReserveWorkerStorageAttachment(
      coreDb,
      { ...input, authorizeContributors },
      owner
    );
    markSchedulerExecutionAttemptClosing(coreDb, {
      attemptId: owner.attemptId,
      cause: 'test-replay-after-closing',
    });
    expect(requireSchedulerExecutionAttempt(coreDb, owner.attemptId).phase).toBe('closing');
    await expect(
      createAndReserveWorkerStorageAttachment(coreDb, { ...input, authorizeContributors }, owner)
    ).resolves.toEqual(original);
    expect(getWorkerStorageBinding(bindingDb(coreDb), input)).toEqual(original);
  });

  it('preserves an attached shared work slot when the native owner admits its next contributor', async () => {
    const coreDb = await createCoreDb();
    try {
      const reserved = seedReservation(
        coreDb,
        reservation(undefined, 'shared-owner'),
        'sandbox_shared_owner'
      );
      const attached = seedAttachedStorage(bindingDb(coreDb), {
        attachmentGeneration: reserved.attachmentGeneration,
        expectedRevision: reserved.revision,
        sandboxBindingRef: 'sandbox_shared_owner',
        storageRef: reserved.storageRef,
        targets: reserved.targets.map((target) => ({ ...target, initialized: true })),
      });
      expect(attached.currentWorkSlotRef).toEqual(expect.any(String));
      const originalWorkSlotRef = attached.currentWorkSlotRef!;
      const sharedContributor = {
        ...selection(attached),
        responsibleUserId: 'usr_00000000-0000-7a71-a8b1-dcc65a83481f',
        reuseWorkSlotRef: originalWorkSlotRef,
        threadId: fixtureThreadId('shared_contributor'),
      };
      const { owner, authorizeContributors } = await admitAttachmentFixture(coreDb, {
        ...sharedContributor,
        launchId: fixtureLaunchId('shared_contributor'),
      });
      coreDb.sqlite.exec('PRAGMA query_only = ON');

      const admitted = await admitWorkerStorageContributor(
        coreDb,
        { ...sharedContributor, authorizeContributors },
        owner
      );

      expect(admitted.currentWorkSlotRef).toBe(originalWorkSlotRef);
      expect(admitted.contributors).toHaveLength(2);
      expect(admitted.contributors.at(-1)).toMatchObject({
        responsibleUserId: sharedContributor.responsibleUserId,
        threadId: sharedContributor.threadId,
        workSlotRef: originalWorkSlotRef,
      });
    } finally {
      await closeCoreDb(coreDb);
    }
  });

  it('refuses a contributor whose authority changes after the native owner opens', async () => {
    const coreDb = await createCoreDb();
    try {
      const binding = createBinding(coreDb, undefined, 'revoked');
      const before = getWorkerStorageBinding(bindingDb(coreDb), { storageRef: binding.storageRef });
      let authorityChecks = 0;
      const input = {
        ...selection(binding),
        launchId: fixtureLaunchId('revoked'),
        authorizeContributors: authorizeWithNullProof(() => {
          authorityChecks += 1;
          return false;
        }),
        runtimeTargetId: 'target_1',
      };
      const { owner } = await admitAttachmentFixture(coreDb, input);
      coreDb.sqlite.exec('PRAGMA query_only = ON');

      await expect(reserveWorkerStorageAttachment(coreDb, input, owner)).rejects.toMatchObject({
        code: 'authorization_denied',
      });

      expect(authorityChecks).toBe(1);
      expect(
        getWorkerStorageBinding(bindingDb(coreDb), { storageRef: binding.storageRef })
      ).toEqual(before);
    } finally {
      await closeCoreDb(coreDb);
    }
  });

  it('refuses an admitted attachment when authorizeContributors returns a null proof', async () => {
    // Ruling SUP-W1-A-AUDIENCE-COMMIT-1215: fixture-only writes with no admitted owner pass
    // proof: null; an admitted write with proof: null never admits and attaches nothing.
    // Expected failure if a null proof could admit: reserve resolves with an attached binding
    // instead of rejecting with ControlStoreWorkerError(precondition, not-committed).
    const coreDb = await createCoreDb();
    try {
      const binding = createBinding(coreDb, undefined, 'null_proof');
      const before = getWorkerStorageBinding(bindingDb(coreDb), { storageRef: binding.storageRef });
      const allocation = sandboxAllocation('null_proof');
      const reads: string[][] = [];
      const input = {
        ...selection(binding),
        launchId: fixtureLaunchId('null_proof'),
        runtimeTargetId: 'target_1',
        sandboxBindingRef: allocation.sandboxBindingRef,
        sandboxAllocation: allocation,
        authorizeContributors: async (contributors: readonly WorkerStorageContributor[]) => {
          const authorizedContributorRefs = contributors.map(
            (contributor) => contributor.contributorRef
          );
          reads.push(authorizedContributorRefs);
          return { authorizedContributorRefs, proof: null };
        },
      };
      const { owner } = await admitAttachmentFixture(coreDb, input);
      coreDb.sqlite.exec('PRAGMA query_only = ON');

      const refused = await reserveWorkerStorageAttachment(coreDb, input, owner).then(
        () => null,
        (error: unknown) => error
      );

      expect(reads).toHaveLength(1);
      expect(reads[0]).toHaveLength(binding.contributors.length + 1);
      expect(refused).toBeInstanceOf(ControlStoreWorkerError);
      expect(refused).toMatchObject({ code: 'precondition', commit: 'not-committed' });
      expect(
        getWorkerStorageBinding(bindingDb(coreDb), { storageRef: binding.storageRef })
      ).toEqual(before);
      expect(readAllocatedSandbox(coreDb, allocation.sandboxRuntimeId)).toBeUndefined();
    } finally {
      await closeCoreDb(coreDb);
    }
  });

  it('refuses an attachment after a Thread audience change between the async audience read and the writer commit', async () => {
    // Rulings SUP-W1-A-AUDIENCE-WRITER-RECHECK-1215 and SUP-W1-A-AUDIENCE-COMMIT-1215:
    // the writer re-runs readWorkerStorageAudience at commit with the original lineage; a Thread
    // visibility change after the async authorizeContributors read refuses and attaches nothing.
    // Expected failure if the writer did not recheck Thread audience at commit: the stale proof
    // commits the reservation and attaches the Volume and Sandbox allocation.
    const coreDb = await createCoreDb();
    try {
      const binding = createBinding(coreDb, undefined, 'visibility_race');
      const before = getWorkerStorageBinding(bindingDb(coreDb), { storageRef: binding.storageRef });
      const priorThreadId = binding.contributors[0]!.threadId;
      const allocation = sandboxAllocation('visibility_race');
      const baseInput = {
        ...selection(binding),
        launchId: fixtureLaunchId('visibility_race'),
        runtimeTargetId: 'target_1',
        sandboxBindingRef: allocation.sandboxBindingRef,
        sandboxAllocation: allocation,
      };
      const { owner, authorizeContributors, ownerUserId } = await admitAttachmentFixture(
        coreDb,
        baseInput
      );
      coreDb.sqlite.exec('PRAGMA query_only = ON');

      let readProofDigest: string | null = null;
      const scope = nativeProductScope(coreDb.dataRoot, {
        kind: 'workspace',
        workspaceId: baseInput.workspaceId,
      });
      const refused = await reserveWorkerStorageAttachment(
        coreDb,
        {
          ...baseInput,
          authorizeContributors: async (contributors) => {
            const audience = await authorizeContributors(contributors);
            // Prove the real NanoHost audience read admitted all contributors before the drift.
            expect(audience.authorizedContributorRefs).toHaveLength(contributors.length);
            expect(audience.proof).not.toBeNull();
            readProofDigest = audience.proof!.digest;
            // Hold before the Worker post and narrow the earlier contributor Thread to private for
            // another User through the real Workspace product writer.
            const wsRead = openWorkspaceReadDb(coreDb.dataRoot, baseInput.workspaceId);
            const currentThread = (() => {
              try {
                return readProduct(wsRead.sqlite, scope.owner, 'thread', priorThreadId);
              } finally {
                wsRead.sqlite.close();
              }
            })();
            if (!currentThread) throw new Error('Expected prior contributor Thread record.');
            await getControlStoreWorkerClient().products(`workspace:${scope.path}`, {
              products: [
                {
                  kind: 'thread',
                  expectedRevision: currentThread.revision,
                  record: writeRetainedV1({
                    ...(currentThread.record as Record<string, unknown>),
                    visibility: 'private',
                    privateOwnerUserId: ownerUserId,
                  }),
                },
              ],
              entries: [],
            });
            return audience;
          },
        },
        owner
      ).then(
        () => null,
        (error: unknown) => error
      );

      expect(readProofDigest).toEqual(expect.any(String));
      expect(refused).toBeInstanceOf(ControlStoreWorkerError);
      expect(refused).toMatchObject({ code: 'precondition', commit: 'not-committed' });
      expect(
        getWorkerStorageBinding(bindingDb(coreDb), { storageRef: binding.storageRef })
      ).toEqual(before);
      expect(readAllocatedSandbox(coreDb, allocation.sandboxRuntimeId)).toBeUndefined();
    } finally {
      await closeCoreDb(coreDb);
    }
  });

  it('refuses an attachment after a policy-only change between the async audience read and the writer commit', async () => {
    // Ruling SUP-W1-A-AUDIENCE-COMMIT-1215: a policy-only change (with no Thread row change)
    // between the async authorizeContributors read and the writer commit refuses with nothing
    // attached because the writer checks the active Workspace policy revision on Core.
    // Expected failure if the writer did not recheck the installed policy revision at commit:
    // the stale proof commits the reservation and attaches the Volume and Sandbox allocation.
    const coreDb = await createCoreDb();
    try {
      const binding = createBinding(coreDb, undefined, 'policy_race');
      const before = getWorkerStorageBinding(bindingDb(coreDb), { storageRef: binding.storageRef });
      const priorThreadId = binding.contributors[0]!.threadId;
      const allocation = sandboxAllocation('policy_race');
      const baseInput = {
        ...selection(binding),
        launchId: fixtureLaunchId('policy_race'),
        runtimeTargetId: 'target_1',
        sandboxBindingRef: allocation.sandboxBindingRef,
        sandboxAllocation: allocation,
      };
      const { owner, authorizeContributors, configManager, ownerUserId } =
        await admitAttachmentFixture(coreDb, baseInput);
      coreDb.sqlite.exec('PRAGMA query_only = ON');

      let readProofDigest: string | null = null;
      const refused = await reserveWorkerStorageAttachment(
        coreDb,
        {
          ...baseInput,
          authorizeContributors: async (contributors) => {
            const audience = await authorizeContributors(contributors);
            // Prove the real NanoHost audience read admitted all contributors before the policy reload.
            expect(audience.authorizedContributorRefs).toHaveLength(contributors.length);
            expect(audience.proof).not.toBeNull();
            readProofDigest = audience.proof!.digest;
            // Hold before the Worker post and publish a policy-only change (no Thread mutation).
            writeManagedThreadPolicyFixture({
              dataRoot: coreDb.dataRoot,
              workspaceId: baseInput.workspaceId,
              threadId: priorThreadId,
              userId: ownerUserId,
            });
            const reloaded = await configManager.reload({ mode: 'safe', dryRun: false });
            expect(reloaded.status).toBe('applied');
            return audience;
          },
        },
        owner
      ).then(
        () => null,
        (error: unknown) => error
      );

      expect(readProofDigest).toEqual(expect.any(String));
      expect(refused).toBeInstanceOf(ControlStoreWorkerError);
      expect(refused).toMatchObject({ code: 'precondition', commit: 'not-committed' });
      expect(
        getWorkerStorageBinding(bindingDb(coreDb), { storageRef: binding.storageRef })
      ).toEqual(before);
      expect(readAllocatedSandbox(coreDb, allocation.sandboxRuntimeId)).toBeUndefined();
    } finally {
      await closeCoreDb(coreDb);
    }
  });

  it('writes v1 storage and reads inert target additions without changing retained identity', async () => {
    const coreDb = await createCoreDb();
    try {
      const original = createBinding(coreDb);
      const retained = JSON.stringify(
        original.targets.map((target) => ({
          ...target,
          description: { note: 'volume annotation' },
        }))
      );
      bindingDb(coreDb)
        .sqlite.prepare('UPDATE worker_storage_bindings SET targets_json = ? WHERE storage_ref = ?')
        .run(retained, original.storageRef);
      expect(
        getWorkerStorageBinding(bindingDb(coreDb), { storageRef: original.storageRef })
      ).toEqual(original);
      expect(
        bindingDb(coreDb)
          .sqlite.prepare(
            'SELECT schema_version AS schemaVersion, targets_json AS bytes FROM worker_storage_bindings WHERE storage_ref = ?'
          )
          .get(original.storageRef)
      ).toEqual({ schemaVersion: 1, bytes: retained });
    } finally {
      await closeCoreDb(coreDb);
    }
  });

  it('refuses an unknown storage version before target decode or attachment reservation', async () => {
    const coreDb = await createCoreDb();
    try {
      const original = createBinding(coreDb);
      bindingDb(coreDb)
        .sqlite.prepare(`UPDATE worker_storage_bindings SET schema_version = 2,
        targets_json = '{' WHERE storage_ref = ?`)
        .run(original.storageRef);
      bindingDb(
        coreDb
      ).sqlite.exec(`CREATE TRIGGER reject_unsupported_storage_update BEFORE UPDATE ON worker_storage_bindings
        BEGIN SELECT RAISE(FAIL, 'Unsupported storage reached an UPDATE'); END`);
      expect(() =>
        getWorkerStorageBinding(bindingDb(coreDb), { storageRef: original.storageRef })
      ).toThrow('Unsupported retained record format.');
      expect(() =>
        listWorkerStorageBindings(bindingDb(coreDb), {
          authorizeContributor: allowContributor,
          workspaceId: original.workspaceId,
        })
      ).toThrow('Unsupported retained record format.');
      await expect(
        reserveWorkerStorageAttachment(coreDb, {
          ...selection(original),
          launchId: fixtureLaunchId('unknown_version'),
          runtimeTargetId: original.runtimeTargetId,
        })
      ).rejects.toThrow('Unsupported retained record format.');
      expect(
        bindingDb(coreDb)
          .sqlite.prepare(`SELECT schema_version AS schemaVersion, targets_json, state, revision
        FROM worker_storage_bindings WHERE storage_ref = ?`)
          .get(original.storageRef)
      ).toEqual({
        schemaVersion: 2,
        targets_json: '{',
        state: original.state,
        revision: original.revision,
      });
    } finally {
      await closeCoreDb(coreDb);
    }
  });

  it.each([
    { active: 'true' },
    { initialized: null },
    { target: 'relative-path' },
    { requiredFeatures: ['future-attachment'] },
  ])(
    'refuses invalid or unsupported required retained target semantics %# without changing bytes',
    async (change) => {
      const coreDb = await createCoreDb();
      try {
        const original = createBinding(coreDb);
        const retained = JSON.stringify(
          original.targets.map((target) => ({ ...target, ...change }))
        );
        bindingDb(coreDb)
          .sqlite.prepare(
            'UPDATE worker_storage_bindings SET targets_json = ? WHERE storage_ref = ?'
          )
          .run(retained, original.storageRef);
        expect(() =>
          getWorkerStorageBinding(bindingDb(coreDb), { storageRef: original.storageRef })
        ).toThrow();
        expect(
          bindingDb(coreDb)
            .sqlite.prepare(
              'SELECT targets_json AS bytes FROM worker_storage_bindings WHERE storage_ref = ?'
            )
            .get(original.storageRef)
        ).toEqual({ bytes: retained });
      } finally {
        await closeCoreDb(coreDb);
      }
    }
  );

  it('refuses attachment generation exhaustion before changing storage or contributors', async () => {
    const coreDb = await createCoreDb();
    try {
      const initial = createBinding(coreDb);
      bindingDb(coreDb)
        .sqlite.prepare(
          'UPDATE worker_storage_bindings SET attachment_generation = ? WHERE storage_ref = ?'
        )
        .run(Number.MAX_SAFE_INTEGER, initial.storageRef);
      const binding = getWorkerStorageBinding(bindingDb(coreDb), {
        storageRef: initial.storageRef,
      })!;
      const input = {
        ...selection(binding),
        ...testVolumeAllocation(HOST_EPOCH, NOW, 'sandbox_exhausted'),
        launchId: fixtureLaunchId('1'),
        runtimeTargetId: 'target_1',
      };
      const { owner, authorizeContributors } = await admitAttachmentFixture(coreDb, input);
      await expect(
        reserveWorkerStorageAttachment(coreDb, { ...input, authorizeContributors }, owner)
      ).rejects.toThrow('attachment generation is exhausted');
      expect(
        getWorkerStorageBinding(bindingDb(coreDb), { storageRef: initial.storageRef })
      ).toEqual(binding);
    } finally {
      await closeCoreDb(coreDb);
    }
  });

  it('authorizes only the exact selected revision attached to a replaced Sandbox', async () => {
    const coreDb = await createCoreDb();
    try {
      const binding = createBinding(coreDb);
      const reserved = seedReservedStorage(bindingDb(coreDb), {
        ...nativeAudience(selection(binding)),
        launchId: 'session_1',
        sandboxBindingRef: 'sandbox_1',
        runtimeTargetId: 'target_1',
      });
      const attached = seedAttachedStorage(bindingDb(coreDb), {
        attachmentGeneration: reserved.attachmentGeneration,
        expectedRevision: reserved.revision,
        sandboxBindingRef: 'sandbox_1',
        storageRef: binding.storageRef,
        targets: reserved.targets.map((target) => ({ ...target, initialized: true })),
      });

      expect(
        authorizeAttachedWorkerStorageReplacement(bindingDb(coreDb), {
          ...nativeAudience(selection(attached)),
          sandboxBindingRef: 'sandbox_1',
        })
      ).toMatchObject({ revision: attached.revision, state: 'attached' });
      expect(() =>
        authorizeAttachedWorkerStorageReplacement(bindingDb(coreDb), {
          ...nativeAudience(selection(attached)),
          expectedRevision: attached.revision - 1,
          sandboxBindingRef: 'sandbox_1',
        })
      ).toThrow('revision changed');
      expect(() =>
        authorizeAttachedWorkerStorageReplacement(bindingDb(coreDb), {
          ...nativeAudience(selection(attached)),
          sandboxBindingRef: 'sandbox_other',
        })
      ).toThrow('not attached to the Sandbox being replaced');
      expect(() =>
        authorizeAttachedWorkerStorageReplacement(bindingDb(coreDb), {
          ...nativeAudience(selection(attached)),
          reuseWorkSlotRef: 'wsl_unrelated',
          sandboxBindingRef: 'sandbox_1',
        })
      ).toThrow('work slot is unavailable');
    } finally {
      await closeCoreDb(coreDb);
    }
  });

  it('stores a host-verifiable layout and exposes only currently authorized candidates', async () => {
    const coreDb = await createCoreDb();
    try {
      const binding = createBinding(coreDb);
      const canonical = JSON.stringify({
        family: 'openkit-worker',
        version: '1',
        uid: 1000,
        gid: 1000,
        workingDirectory: '/tmp/openkit-bootstrap',
        platform: { architecture: 'amd64', os: 'linux' },
        targets: [{ target: '/sandbox' }, { target: '/workspace' }],
      });
      expect(binding).toMatchObject({
        attachmentGeneration: 1,
        contributors: [
          expect.objectContaining({
            attachmentGeneration: 1,
            threadId: fixtureThreadId('fixture'),
          }),
        ],
        layoutDigest: `sha256:${createHash('sha256').update(canonical).digest('hex')}`,
        revision: 3,
        scopeDigest: workerStorageScopeDigest('ws_00000000-0000-73c3-900f-8d310e4ba201'),
        state: 'idle',
        workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
      });
      expect(workerStorageLayoutDigest(LAYOUT)).toBe(binding.layoutDigest);
      expect(binding.targets.map(({ initialized, target }) => ({ initialized, target }))).toEqual([
        { initialized: false, target: '/sandbox' },
        { initialized: false, target: '/workspace' },
      ]);

      const reserved = seedReservedStorage(bindingDb(coreDb), {
        ...nativeAudience(selection(binding)),
        launchId: 'session_1',
        sandboxBindingRef: 'sandbox_1',
        runtimeTargetId: 'target_1',
      });
      expect(
        listWorkerStorageBindings(bindingDb(coreDb), {
          authorizeContributor: allowContributor,
          workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
        })
      ).toHaveLength(1);
      expect(
        listWorkerStorageBindings(bindingDb(coreDb), {
          authorizeContributor: () => false,
          workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
        })
      ).toEqual([]);
      expect(reserved.contributors).toHaveLength(2);
    } finally {
      await closeCoreDb(coreDb);
    }
  });

  it('rejects cross-Workspace, revoked-audience, and contributor-contaminated review reuse', async () => {
    const coreDb = await createCoreDb();
    try {
      const binding = createBinding(coreDb);
      const reserved = seedReservedStorage(bindingDb(coreDb), {
        ...nativeAudience(selection(binding)),
        launchId: 'session_1',
        sandboxBindingRef: 'sandbox_1',
        runtimeTargetId: 'target_1',
      });
      const attached = seedAttachedStorage(bindingDb(coreDb), {
        attachmentGeneration: reserved.attachmentGeneration,
        expectedRevision: reserved.revision,
        sandboxBindingRef: 'sandbox_1',
        storageRef: binding.storageRef,
        targets: reserved.targets.map((target) => ({ ...target, initialized: true })),
      });
      const idle = seedReleasedStorage(bindingDb(coreDb), {
        attachmentGeneration: attached.attachmentGeneration,
        cleanupProved: true,
        expectedRevision: attached.revision,
        sandboxBindingRef: 'sandbox_1',
        storageRef: binding.storageRef,
      });

      expect(() =>
        selectWorkerStorageBinding(bindingDb(coreDb), {
          ...nativeAudience(selection(idle)),
          workspaceId: 'ws_00000000-0000-7fee-b878-266b367d3b31',
        })
      ).toThrow('cannot cross Workspaces');
      expect(() =>
        selectWorkerStorageBinding(bindingDb(coreDb), {
          ...nativeAudience(selection(idle)),
          authorizeContributor: () => false,
        })
      ).toThrow('audience is no longer authorized');
      expect(() =>
        selectWorkerStorageBinding(bindingDb(coreDb), {
          ...nativeAudience(selection(idle)),
          adjudicatedThreadIds: [fixtureThreadId('1')],
          purpose: 'independent-review',
          threadId: 'review_thread',
        })
      ).toThrow('Independent review cannot reuse contributor storage');
      for (const adjudicatedThreadIds of [[], ['unrelated_thread']]) {
        expect(() =>
          selectWorkerStorageBinding(bindingDb(coreDb), {
            ...nativeAudience(selection(idle)),
            adjudicatedThreadIds,
            purpose: 'independent-review',
            threadId: 'review_thread',
          })
        ).toThrow('Independent review cannot reuse contributor storage');
      }
    } finally {
      await closeCoreDb(coreDb);
    }
  });

  it('does not disclose one user contributor history to another member of the same Workspace', async () => {
    const coreDb = await createCoreDb();
    try {
      const binding = createBinding(coreDb);
      const reserved = seedReservedStorage(bindingDb(coreDb), {
        ...nativeAudience(selection(binding)),
        launchId: 'session_1',
        sandboxBindingRef: 'sandbox_1',
        runtimeTargetId: 'target_1',
      });
      const attached = seedAttachedStorage(bindingDb(coreDb), {
        attachmentGeneration: reserved.attachmentGeneration,
        expectedRevision: reserved.revision,
        sandboxBindingRef: 'sandbox_1',
        storageRef: binding.storageRef,
        targets: reserved.targets.map((target) => ({ ...target, initialized: true })),
      });
      const idle = seedReleasedStorage(bindingDb(coreDb), {
        attachmentGeneration: attached.attachmentGeneration,
        cleanupProved: true,
        expectedRevision: attached.revision,
        sandboxBindingRef: 'sandbox_1',
        storageRef: binding.storageRef,
      });

      expect(() =>
        selectWorkerStorageBinding(bindingDb(coreDb), {
          ...nativeAudience(selection(idle)),
          authorizeContributor: (contributor) =>
            contributor.responsibleUserId === 'usr_00000000-0000-7a71-a8b1-dcc65a83481f',
          responsibleUserId: 'usr_00000000-0000-7a71-a8b1-dcc65a83481f',
          threadId: fixtureThreadId('2'),
        })
      ).toThrow('audience is no longer authorized');
      expect(
        listWorkerStorageBindings(bindingDb(coreDb), {
          authorizeContributor: (contributor) =>
            contributor.responsibleUserId === 'usr_00000000-0000-7a71-a8b1-dcc65a83481f',
          workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
        })
      ).toEqual([]);
    } finally {
      await closeCoreDb(coreDb);
    }
  });

  it('uses CAS to reject competing writers and preserves lineage across detach', async () => {
    const coreDb = await createCoreDb();
    try {
      const binding = createBinding(coreDb);
      const attachment = await admitAttachmentFixture(coreDb, selection(binding));
      coreDb.sqlite.exec('PRAGMA query_only = ON');
      const first = await attachment.reserve({
        ...selection(binding),
        ...testVolumeAllocation(attachment.owner.target.physicalEpoch, NOW, 'sandbox_1'),
        launchId: fixtureLaunchId('1'),
        runtimeTargetId: 'target_1',
      });
      await expect(
        attachment.reserve({
          ...selection(binding),
          ...testVolumeAllocation(attachment.owner.target.physicalEpoch, NOW, 'sandbox_competing'),
          launchId: fixtureLaunchId('competing'),
          runtimeTargetId: 'target_1',
        })
      ).rejects.toThrow();

      await expect(
        attachment.activate({
          attachmentGeneration: first.attachmentGeneration + 1,
          expectedRevision: first.revision,
          sandboxBindingRef: 'sandbox_stale',
          storageRef: binding.storageRef,
          targets: first.targets.map((target) => ({ ...target, initialized: true })),
        })
      ).rejects.toThrow('revision changed');
      expect(
        getWorkerStorageBinding(bindingDb(coreDb), { storageRef: binding.storageRef })
      ).toEqual(first);

      const attached = await attachment.activate({
        attachmentGeneration: first.attachmentGeneration,
        expectedRevision: first.revision,
        sandboxBindingRef: 'sandbox_1',
        storageRef: binding.storageRef,
        targets: first.targets.map((target) => ({ ...target, initialized: true })),
      });
      // V1-V3 / docs/core/storage.md: an attached writer blocks even an authorized, reference-free purge.
      expect(attached.state).toBe('attached');
      await expect(
        markWorkerStoragePurgePending(
          coreDb,
          {
            authorizePurge: () => true,
            expectedRevision: attached.revision,
            hasSurvivingReferences: () => false,
            storageRef: attached.storageRef,
          },
          requireTestNanoHostOwner(coreDb).reserveStoragePurge
        )
      ).rejects.toMatchObject({ code: 'purge_blocked' });
      expect(
        getWorkerStorageBinding(bindingDb(coreDb), { storageRef: attached.storageRef })
      ).toEqual(attached);
      await expect(
        attachment.release({
          attachmentGeneration: attached.attachmentGeneration,
          cleanupProved: false,
          expectedRevision: attached.revision,
          sandboxBindingRef: 'sandbox_1',
          storageRef: binding.storageRef,
        })
      ).rejects.toThrow('cleanup is not proved');
      expect(
        getWorkerStorageBinding(bindingDb(coreDb), { storageRef: binding.storageRef })
      ).toEqual(attached);
      const idle = await attachment.release({
        attachmentGeneration: attached.attachmentGeneration,
        cleanupProved: true,
        expectedRevision: attached.revision,
        sandboxBindingRef: 'sandbox_1',
        storageRef: binding.storageRef,
      });
      const successor = await attachment.reserve({
        ...selection(idle),
        ...testVolumeAllocation(attachment.owner.target.physicalEpoch, NOW, 'sandbox_2'),
        launchId: fixtureLaunchId('2'),
        runtimeTargetId: 'target_1',
        threadId: fixtureThreadId('2'),
      });
      expect(successor.attachmentGeneration).toBe(first.attachmentGeneration + 1);
      expect(successor.contributors).toHaveLength(first.contributors.length + 1);
      expect(successor.currentWorkSlotRef).not.toBe(first.currentWorkSlotRef);
      await expect(
        attachment.reserve({
          ...selection(successor),
          ...testVolumeAllocation(attachment.owner.target.physicalEpoch, NOW, 'sandbox_3_busy'),
          launchId: fixtureLaunchId('3'),
          reuseWorkSlotRef: first.currentWorkSlotRef!,
          runtimeTargetId: 'target_1',
          threadId: fixtureThreadId('3'),
        })
      ).rejects.toThrow('already has an attachment');
      const successorAttached = await attachment.activate({
        attachmentGeneration: successor.attachmentGeneration,
        expectedRevision: successor.revision,
        sandboxBindingRef: 'sandbox_2',
        storageRef: binding.storageRef,
        targets: successor.targets.map((target) => ({ ...target, initialized: true })),
      });
      const successorIdle = await attachment.release({
        attachmentGeneration: successorAttached.attachmentGeneration,
        cleanupProved: true,
        expectedRevision: successorAttached.revision,
        sandboxBindingRef: 'sandbox_2',
        storageRef: binding.storageRef,
      });
      const transferred = await attachment.reserve({
        ...selection(successorIdle),
        ...testVolumeAllocation(attachment.owner.target.physicalEpoch, NOW, 'sandbox_3'),
        launchId: fixtureLaunchId('3'),
        reuseWorkSlotRef: first.currentWorkSlotRef!,
        runtimeTargetId: 'target_1',
        threadId: fixtureThreadId('3'),
      });
      expect(transferred.currentWorkSlotRef).toBe(first.currentWorkSlotRef);
      expect(
        await workerStorageWorkSlotRef(
          {
            kind: 'selected',
            storageRef: transferred.storageRef,
            expectedRevision: transferred.revision,
            purpose: 'work',
            goalId: null,
            taskId: null,
          },
          'ws_00000000-0000-73c3-900f-8d310e4ba201',
          fixtureThreadId('3'),
          coreDb,
          'usr_00000000-0000-7e68-8ab1-8dcac1be1b5b'
        )
      ).toBe(first.currentWorkSlotRef);
    } finally {
      await closeCoreDb(coreDb);
    }
  });

  it('adds targets once and retains removed target identities across a compatible image change', async () => {
    const coreDb = await createCoreDb();
    try {
      const binding = createBinding(coreDb);
      const attachment = await admitAttachmentFixture(coreDb, {
        ...selection(binding),
        launchId: fixtureLaunchId('before_image_change'),
      });
      const firstReservation = await attachment.reserve({
        ...selection(binding),
        ...testVolumeAllocation(
          attachment.owner.target.physicalEpoch,
          NOW,
          'sandbox_before_image_change'
        ),
        launchId: fixtureLaunchId('before_image_change'),
        runtimeTargetId: 'target_1',
      });
      const firstAttachment = await attachment.activate({
        attachmentGeneration: firstReservation.attachmentGeneration,
        expectedRevision: firstReservation.revision,
        sandboxBindingRef: 'sandbox_before_image_change',
        storageRef: binding.storageRef,
        targets: firstReservation.targets.map((target) => ({ ...target, initialized: true })),
      });
      const idle = await attachment.release({
        attachmentGeneration: firstAttachment.attachmentGeneration,
        cleanupProved: true,
        expectedRevision: firstAttachment.revision,
        sandboxBindingRef: 'sandbox_before_image_change',
        storageRef: binding.storageRef,
      });
      const changedLayout: WorkerStorageLayout = {
        ...LAYOUT,
        targets: [{ target: '/workspace' }, { target: '/data' }],
      };

      const changed = await attachment.reserve({
        ...selection(idle),
        ...testVolumeAllocation(
          attachment.owner.target.physicalEpoch,
          NOW,
          'sandbox_after_image_change'
        ),
        launchId: fixtureLaunchId('after_image_change'),
        expectedRevision: idle.revision,
        layout: changedLayout,
        runtimeTargetId: 'target_1',
      });
      expect(changed.layout.targets).toEqual([{ target: '/data' }, { target: '/workspace' }]);
      expect(changed.targets).toEqual([
        expect.objectContaining({ active: true, initialized: false, target: '/data' }),
        expect.objectContaining({ active: false, initialized: true, target: '/sandbox' }),
        expect.objectContaining({ active: true, initialized: true, target: '/workspace' }),
      ]);

      const attached = await attachment.activate({
        attachmentGeneration: changed.attachmentGeneration,
        expectedRevision: changed.revision,
        sandboxBindingRef: 'sandbox_after_image_change',
        storageRef: changed.storageRef,
        targets: changed.targets
          .filter(({ active }) => active)
          .map((target) => ({ ...target, initialized: true })),
      });
      expect(attached.targets.find(({ target }) => target === '/sandbox')).toMatchObject({
        active: false,
        initialized: true,
      });
      expect(attached.targets.find(({ target }) => target === '/data')).toMatchObject({
        active: true,
        initialized: true,
      });
    } finally {
      await closeCoreDb(coreDb);
    }
  });

  it('fences uncertain attachments and requires explicit authorized purge settlement', async () => {
    const coreDb = await createCoreDb();
    try {
      const binding = createBinding(coreDb);
      const attachment = await admitAttachmentFixture(coreDb, selection(binding));
      const purgeable = createBinding(coreDb, undefined, 'purgeable');
      coreDb.sqlite.exec('PRAGMA query_only = ON');
      const reserved = await attachment.reserve({
        ...selection(binding),
        ...testVolumeAllocation(attachment.owner.target.physicalEpoch, NOW),
        launchId: fixtureLaunchId('1'),
        runtimeTargetId: 'target_1',
      });
      const owner = requireTestNanoHostOwner(coreDb);
      const unknown = await markWorkerStorageAttachmentUnknown(
        coreDb,
        {
          attachmentGeneration: reserved.attachmentGeneration,
          expectedRevision: reserved.revision,
          storageRef: binding.storageRef,
        },
        owner.workerStorageBinding
      );
      expect(unknown.state).toBe('unknown');
      expect(() =>
        selectWorkerStorageBinding(bindingDb(coreDb), { ...nativeAudience(selection(unknown)) })
      ).toThrow('storage is fenced');
      // A9 / V2: a fenced terminal Lost Volume never returns to idle. Its release refuses and
      // the association stays unknown; reclaiming the capacity takes a fresh Volume.
      await expect(
        releaseWorkerStorageAttachment(
          coreDb,
          {
            attachmentGeneration: unknown.attachmentGeneration,
            cleanupProved: true,
            expectedRevision: unknown.revision,
            storageRef: unknown.storageRef,
          },
          owner.workerStorageBinding
        )
      ).rejects.toThrow('Worker storage is not releasable');
      expect(
        getWorkerStorageBinding(bindingDb(coreDb), { storageRef: unknown.storageRef })
      ).toMatchObject({ state: 'unknown' });

      await expect(
        markWorkerStoragePurgePending(
          coreDb,
          {
            authorizePurge: () => false,
            expectedRevision: purgeable.revision,
            hasSurvivingReferences: () => false,
            storageRef: purgeable.storageRef,
          },
          owner.reserveStoragePurge
        )
      ).rejects.toThrow('purge is not authorized');
      await expect(
        markWorkerStoragePurgePending(
          coreDb,
          {
            authorizePurge: () => true,
            expectedRevision: purgeable.revision + 1,
            hasSurvivingReferences: () => false,
            storageRef: purgeable.storageRef,
          },
          owner.reserveStoragePurge
        )
      ).rejects.toThrow('revision changed');
      expect(
        getWorkerStorageBinding(bindingDb(coreDb), { storageRef: purgeable.storageRef })
      ).toEqual(purgeable);
      const pending = await markWorkerStoragePurgePending(
        coreDb,
        {
          authorizePurge: () => true,
          expectedRevision: purgeable.revision,
          hasSurvivingReferences: () => false,
          storageRef: purgeable.storageRef,
        },
        owner.reserveStoragePurge
      );
      const settled = await settleWorkerStoragePurge(
        coreDb,
        {
          expectedRevision: pending.revision,
          outcome: 'unknown',
          storageRef: purgeable.storageRef,
        },
        owner.workerStorageBinding
      );
      expect(settled.state).toBe('unknown');
      expect(settled.purgedAt).toBeNull();
      expect(
        getWorkerStorageBinding(bindingDb(coreDb), { storageRef: purgeable.storageRef })
      ).toEqual(settled);
      await expect(
        markWorkerStoragePurgePending(
          coreDb,
          {
            authorizePurge: () => true,
            expectedRevision: settled.revision,
            hasSurvivingReferences: () => false,
            storageRef: settled.storageRef,
          },
          owner.reserveStoragePurge
        )
      ).rejects.toMatchObject({ code: 'purge_blocked' });
      expect(
        getWorkerStorageBinding(bindingDb(coreDb), { storageRef: purgeable.storageRef })
      ).toEqual(settled);
      await expect(
        settleWorkerStoragePurge(
          coreDb,
          {
            expectedRevision: pending.revision,
            outcome: 'purged',
            storageRef: purgeable.storageRef,
          },
          owner.workerStorageBinding
        )
      ).rejects.toThrow('revision changed');
      expect(
        getWorkerStorageBinding(bindingDb(coreDb), { storageRef: purgeable.storageRef })
      ).toEqual(settled);
    } finally {
      await closeCoreDb(coreDb);
    }
  });

  it.each([false, true])(
    'reconstructs the same proof source and nondefault slot after restart without rebasing caller revision: explicit=%s',
    async (explicit) => {
      const coreDb = await createCoreDb();
      const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
      const threadId = 'th_00000000-0000-7000-8000-000000000001';
      const donorThreadId = fixtureThreadId(`donor_retained_${explicit}`);
      try {
        const ownerUserId = ensureLocalUser(coreDb);
        const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
        recordWorkspaceOwnerMembership({
          coreDb,
          workspaceId,
          ownerUserId,
        });
        await store.createThread(
          workspaceId,
          'Prior explicit slot owner',
          donorThreadId,
          'conversation',
          { visibility: 'workspace' }
        );
        const configManager = createRuntimeConfigManager({ dataRoot: coreDb.dataRoot });
        await configManager.bindNativePolicyPublication(coreDb);
        const { value: native } = await openAdmittedTestNanoHost(coreDb);
        const target = await native.owner.readRuntimeTarget('target_1');
        if (target.state !== 'ready' || !target.value)
          throw new Error('Fixture target is unavailable.');

        const admitAttempt = async (opts: {
          readonly threadId: string;
          readonly launchId: string;
          readonly seed: string;
        }) => {
          const turnId = testEntityId('tu', `retained_${explicit}_${opts.seed}`);
          const requestId = randomUUID();
          const triggerActor = { kind: 'user' as const, id: ownerUserId };
          const inputRef = await stageSchedulerStartInput(
            coreDb.dataRoot,
            { workspaceId, threadId: opts.threadId, turnId },
            requestId,
            'Prepare retained storage attachment'
          );
          const queued = await admitCoreScheduler(coreDb, {
            mode: 'create',
            entry: {
              backendId: 'nanohost',
              queueEntryId: `queue_retained_${explicit}_${opts.seed}`,
              requestId,
              requestedAgentId: 'agent_codex_host',
              timestamp: new Date().toISOString(),
              triggerActor,
              workspaceId,
              threadId: opts.threadId,
              turnId,
              inputRef,
            },
          });
          if (queued.kind !== 'queue') throw new Error('Expected queued admission.');
          const created = await createSchedulerExecutionAttemptAsync(coreDb, {
            entry: queued.entry,
            preparationInput: { admission: queued.entry },
            now: () => new Date().toISOString(),
          });
          await bindSchedulerExecutionAttemptSession(coreDb, {
            attemptId: created.attemptId,
            launchId: opts.launchId,
            now: () => new Date().toISOString(),
          });
          const packageSnapshotId = `aepsnap_${turnId}_${opts.launchId}`;
          await finalizeSchedulerExecutionAttemptInput(coreDb, {
            attemptId: created.attemptId,
            inputRef: packageSnapshotId,
            bindingRef: `attempt-binding:${created.attemptId}`,
            now: () => new Date().toISOString(),
          });
          const lineage = {
            workspaceId,
            threadId: opts.threadId,
            turnId,
            triggerActor,
            launchId: opts.launchId,
            packageSnapshotId,
            agentId: 'agent_codex_host',
          };
          const owner: AdmittedWorkerStorageAttachment = {
            attemptId: created.attemptId,
            target: target.value!,
            readSnapshot: native.owner.readSnapshot,
            write: native.owner.writeStorageAttachment,
            expectedAttempt: { expectedAttemptBackendId: 'nanohost' },
          };
          const authorizeContributors: WorkerStorageAudienceSelection['authorizeContributors'] =
            async (listed) => {
              const policy =
                configManager
                  .current()
                  .workspaceConfigs.find((entry) => entry.workspaceId === workspaceId)?.config
                  .workspace.policy?.mediation ?? EMPTY_POLICY_DOCUMENT;
              const result = await native.owner.readSnapshot(
                'nanohost.core-workspace-storage-audience',
                [
                  workspaceId,
                  lineage,
                  policy,
                  listed.map((c) => ({
                    workspaceId: c.workspaceId,
                    threadId: c.threadId,
                    contributorRef: c.contributorRef,
                  })),
                ]
              );
              if (result.state !== 'ready')
                throw new Error(`NanoHost audience read: ${result.reason}`);
              return result.value;
            };
          return { attemptId: created.attemptId, owner, authorizeContributors };
        };

        const donorAttempt = await admitAttempt({
          threadId: donorThreadId,
          launchId: fixtureLaunchId(`retained_donor_${explicit}`),
          seed: 'donor',
        });
        const baseReservation = reservation(workspaceId, `retained_${explicit}`);
        const created = await createAndReserveWorkerStorageAttachment(
          coreDb,
          {
            ...baseReservation,
            launchId: fixtureLaunchId(`retained_donor_${explicit}`),
            responsibleUserId: ownerUserId,
            threadId: donorThreadId,
            runtimeTargetId: 'target_1',
            ...testVolumeAllocation(target.value.physicalEpoch!, NOW),
            authorizeContributors: donorAttempt.authorizeContributors,
          },
          donorAttempt.owner
        );
        const active = await activateWorkerStorageAttachment(
          coreDb,
          {
            storageRef: created.storageRef,
            createOriginPhysicalEpoch: target.value.physicalEpoch!,
            expectedRevision: created.revision,
            attachmentGeneration: created.attachmentGeneration,
            sandboxBindingRef: created.currentSandboxBindingRef!,
            targets: created.targets.map((entry) => ({ ...entry, initialized: true })),
          },
          donorAttempt.owner
        );
        await requireTestNanoHostOwner(coreDb).harnessLifecycle({
          kind: 'sandbox.fence',
          sandboxBindingRef: active.currentSandboxBindingRef!,
          timestamp: NOW,
        });
        const binding = await releaseWorkerStorageAttachment(
          coreDb,
          {
            storageRef: active.storageRef,
            expectedRevision: active.revision,
            attachmentGeneration: active.attachmentGeneration,
            sandboxBindingRef: active.currentSandboxBindingRef!,
            cleanupProved: true,
            proofKind: 'stopped_ack',
            workspaceCleanupReadbackVerified: true,
          },
          requireTestNanoHostOwner(coreDb).releaseIdleSandboxStorage
        );
        await closeSchedulerExecutionAttemptWithoutEffects(coreDb, {
          attemptId: donorAttempt.attemptId,
          noOutstandingEffects: true,
          cause: 'turn-completed',
        });
        const slot = workerStorageDefaultWorkSlotRef(workspaceId, donorThreadId);
        const retainedStorage = { storageRef: binding.storageRef, workSlotRef: slot };
        const actor = { kind: 'user' as const, id: ownerUserId };

        const recordPriorRun = async (
          launchId: string,
          opts: { digest?: string; storage: { storageRef: string; workSlotRef: string } }
        ) => {
          const priorTurn = await store.createTurn(
            workspaceId,
            threadId,
            'Earlier native conversation',
            actor,
            null,
            { agentId: 'agent_codex_host', executorKind: 'worker', status: 'pending' }
          );
          const pkg = await resolveAgentEnvironmentPackage({
            coreDb,
            captureCoverage: { scope: 'server', value: 'off' },
            agentSetup: createTestAgentSetup(),
            launchId,
            backend: { kind: 'openshell' },
            createdAt: priorTurn.startedAt!,
            triggerActor: actor,
            turn: priorTurn,
            turnInput: 'Earlier native conversation',
            workspaceCwd: null,
            workspaceRoots: [],
          });
          const wsDb = createTestWorkspaceDb(coreDb.dataRoot, workspaceId);
          try {
            await recordAgentEnvironmentPackageSnapshot(wsDb, {
              environmentPackage: pkg,
              createdAt: priorTurn.startedAt!,
            });
            const run = admitTestThreadRun(wsDb, threadId, priorTurn.id, launchId, {
              harnessKind: 'codex',
              attemptId: testEntityId('attempt', priorTurn.id),
              environmentPackageSnapshotId: pkg.snapshotId,
              retainedStorage: { attachmentGeneration: 1, ...opts.storage },
            });
            if (opts.digest) run.report(opts.digest);
            run.finish();
          } finally {
            closeTestCoreDb(wsDb);
          }
        };

        await recordPriorRun(fixtureLaunchId('retained_proof'), {
          digest: 'a'.repeat(64),
          storage: retainedStorage,
        });
        await recordPriorRun(fixtureLaunchId('failed_unproved'), {
          storage: {
            storageRef: 'wst_00000000-0000-7dc4-a75a-7367680a3134',
            workSlotRef: 'unproved-slot',
          },
        });

        const restarted = new FsStore({ dataRoot: coreDb.dataRoot });
        const inspect = vi.fn(async () => 'absent' as const);
        const backend: WorkerGovernanceBackend = {
          id: 'nanohost',
          describeCapabilities: async () => ({
            capabilities: ['container', 'transcript-sink', 'worker-control'],
            dynamicCapabilities: [],
            kind: 'openshell',
            version: '0.0.63',
          }),
          validatePackage: async () => [],
          planSession: (pkg) => ({
            launchId: pkg.scope.launchId,
            backendKind: 'openshell',
            backendSessionId: testEntityId('sbxi', pkg.scope.launchId),
            deploymentId: 'deployment_1',
            packageSnapshotId: pkg.snapshotId,
            runtimeTargetId: 'target_1',
            stagingDirectoryRef: `server/runtime/worker-backend-sessions/${pkg.snapshotId}`,
            transientProviderInstanceId: null,
          }),
          materialize: async () => {
            throw new Error('prepareLaunchForTurn must not materialize.');
          },
          prepareLaunch: async () => {},
          submit: async () => {
            throw new Error('prepareLaunchForTurn must not submit.');
          },
          inspect: async () => null,
          cancel: async () => {
            throw new Error('prepareLaunchForTurn must not cancel.');
          },
          collectEvidence: async () => [],
          collectTranscript: async () => ({ itemsJsonl: '' }),
          collectWorkspaceChanges: async () => [],
          release: async () => {
            throw new Error('prepareLaunchForTurn must not release.');
          },
          cleanupSession: async () => {},
          prepareHarnessContinuity: inspect,
        };
        const nativeStorage = await admitTestNativeEnvironmentForRoot(
          coreDb,
          createTestAgentSetup().manifest
        );
        const executor = new WorkerGovernanceTurnExecutor({
          now: () => new Date().toISOString(),
          fileAdmission: new FileStorageAdmission(coreDb.dataRoot, () => 0n),
          backend,
          coreDb,
          ...testWorkerExecutorNanoHostJoins(nativeStorage),
        });
        const turn = await restarted.createTurn(workspaceId, threadId, 'Continue', actor, null, {
          agentId: 'agent_codex_host',
          executorKind: 'worker',
        });
        const callerChoice = {
          kind: 'selected' as const,
          purpose: 'work' as const,
          storageRef: binding.storageRef,
          expectedRevision: 1,
          goalId: null,
          taskId: null,
        };
        const prepared = await executor.prepareLaunchForTurn(restarted, {
          agentSetup: createTestAgentSetup(),
          freshLaunchId: fixtureLaunchId('retained_next'),
          requestId: null,
          turn,
          turnInput: 'Continue',
          workspaceCwd: null,
          workspaceRoots: [],
          ...(explicit ? { workerStorageChoice: callerChoice } : {}),
        });
        expect(prepared.workerStorageChoice).toEqual({
          kind: 'selected',
          purpose: 'work',
          storageRef: binding.storageRef,
          expectedRevision: explicit ? 1 : binding.revision,
          goalId: null,
          taskId: null,
          reuseWorkSlotRef: slot,
        });
        expect(inspect).toHaveBeenCalledWith(
          expect.objectContaining({
            environmentPackage: expect.objectContaining({
              extensions: expect.objectContaining({
                openkit: expect.objectContaining({ workerStorage: { workSlotRef: slot } }),
              }),
            }),
          })
        );
        const nextAttempt = await admitAttempt({
          threadId,
          launchId: fixtureLaunchId('retained_next'),
          seed: 'next',
        });
        if (explicit) {
          await expect(
            reserveWorkerStorageAttachment(
              coreDb,
              {
                ...callerChoice,
                reuseWorkSlotRef: slot,
                layout: binding.layout,
                responsibleUserId: ownerUserId,
                threadId,
                workspaceId,
                authorizeContributors: nextAttempt.authorizeContributors,
                launchId: fixtureLaunchId('retained_next'),
                runtimeTargetId: 'target_1',
                ...testVolumeAllocation(target.value.physicalEpoch!, new Date().toISOString()),
              },
              nextAttempt.owner
            )
          ).rejects.toThrow('revision changed');
        }
        const occupied = await reserveWorkerStorageAttachment(
          coreDb,
          {
            storageRef: binding.storageRef,
            expectedRevision: binding.revision,
            reuseWorkSlotRef: slot,
            layout: binding.layout,
            purpose: 'work',
            responsibleUserId: ownerUserId,
            threadId,
            workspaceId,
            authorizeContributors: nextAttempt.authorizeContributors,
            launchId: fixtureLaunchId('retained_next'),
            runtimeTargetId: 'target_1',
            ...testVolumeAllocation(target.value.physicalEpoch!, new Date().toISOString()),
          },
          nextAttempt.owner
        );
        await expect(
          reserveWorkerStorageAttachment(
            coreDb,
            {
              storageRef: binding.storageRef,
              expectedRevision: occupied.revision,
              reuseWorkSlotRef: slot,
              layout: binding.layout,
              purpose: 'work',
              responsibleUserId: ownerUserId,
              threadId,
              workspaceId,
              authorizeContributors: nextAttempt.authorizeContributors,
              launchId: fixtureLaunchId('retained_next'),
              runtimeTargetId: 'target_1',
              ...testVolumeAllocation(target.value.physicalEpoch!, new Date().toISOString()),
            },
            nextAttempt.owner
          )
        ).rejects.toThrow('already has an attachment');

        const wsDb = createTestWorkspaceDb(coreDb.dataRoot, workspaceId);
        try {
          expect(
            readThreadResumeProof(wsDb.sqlite, workspaceId, threadId)?.retainedStorage
          ).toMatchObject(retainedStorage);
        } finally {
          closeTestCoreDb(wsDb);
        }
      } finally {
        await closeCoreDb(coreDb);
      }
    }
  );

  it('denies storage admission after the exact lease is no longer live', async () => {
    const coreDb = await createCoreDb();
    const workspaceId = testEntityId('ws', 'workspace_admin_expired');
    const threadId = testEntityId('th', 'thread_admin_expired');
    const turnId = testEntityId('tu', 'turn_admin_expired');
    const launchId = testEntityId('launch', 'as_admin_expired');
    const tokenId = 'token_admin_expired';
    const ownerUserId = testEntityId('usr', 'owner_admin_expired');
    try {
      // Nonmember deployment administrator: never granted Workspace membership.
      const adminUserId = ensureLocalUser(coreDb);
      ensureActiveTestUser(coreDb, ownerUserId);
      const bootstrapStore = new FsStore({ dataRoot: coreDb.dataRoot });
      await bootstrapStore.importWorkspaceSnapshot({
        workspace: {
          id: workspaceId,
          name: 'Nonmember admin storage fixture',
          kind: 'code',
          status: 'active',
          counts: { threadCount: 1, artifactCount: 0, knowledgeEntryCount: 0 },
          createdAt: NOW,
          updatedAt: NOW,
        },
        threads: [
          {
            id: threadId,
            owner: { kind: 'workspace', workspaceId },
            name: 'Nonmember admin thread',
            preview: 'Storage admission fixture thread.',
            status: 'active',
            entryPath: 'conversation',
            visibility: 'workspace',
            createdAt: NOW,
            updatedAt: NOW,
          },
        ],
        knowledge: [],
        turns: [],
        itemRevisions: [],
        artifacts: [],
        turnEvents: [],
        notebookInitialization: {
          requestId: randomUUID(),
          producer: { kind: 'user', id: ownerUserId },
          instructionReference: 'test-fixture:nonmember-admin-expired',
        },
        initialNotebookFiles: {},
      });
      await shutdownControlStoreWorkerClient();
      recordWorkspaceOwnerMembership({
        coreDb,
        workspaceId,
        ownerUserId,
      });
      await shutdownControlStoreWorkerClient();
      expect(
        isWorkspaceOperationAuthorized(
          coreDb,
          { kind: 'user', id: adminUserId },
          workspaceId,
          'runtime.launch'
        )
      ).toBe(false);
      await admitTestNativeEnvironmentForRoot(coreDb, createTestAgentSetup().manifest);
      createOpenKitAccessTokenRecord(coreDb, {
        expiresAt: '2099-01-01T00:00:00.000Z',
        ownerUserId: adminUserId,
        scope: 'server-admin',
        tokenId,
        workspaceIds: [],
      });
      const requestId = randomUUID();
      const inputRef = await stageSchedulerStartInput(
        coreDb.dataRoot,
        { workspaceId, threadId, turnId },
        requestId,
        'Nonmember admin storage admission'
      );
      const queued = await admitCoreScheduler(coreDb, {
        mode: 'create',
        entry: {
          backendId: 'nanohost',
          queueEntryId: 'queue_admin_expired',
          requestId,
          requestedAgentId: 'agent_codex_host',
          serverAdminTokenId: tokenId,
          timestamp: new Date().toISOString(),
          triggerActor: { kind: 'user', id: adminUserId },
          workspaceId,
          threadId,
          turnId,
          inputRef,
        },
      });
      if (queued.kind !== 'queue') throw new Error('Expected queued admission.');
      const attempt = await createSchedulerExecutionAttemptAsync(coreDb, {
        entry: queued.entry,
        preparationInput: { admission: queued.entry },
        now: () => new Date().toISOString(),
      });
      await bindSchedulerExecutionAttemptSession(coreDb, {
        attemptId: attempt.attemptId,
        launchId,
        now: () => new Date().toISOString(),
      });
      const store = new FsStore({ dataRoot: coreDb.dataRoot });
      const turn = await store.createTurn(
        workspaceId,
        threadId,
        'Nonmember admin storage admission',
        { kind: 'user', id: adminUserId },
        null,
        { turnId, status: 'pending', agentId: 'agent_codex_host', executorKind: 'worker' }
      );
      const environmentPackage = await resolveAgentEnvironmentPackage({
        coreDb,
        captureCoverage: { scope: 'server', value: 'off' },
        agentSetup: createTestAgentSetup(),
        launchId,
        backend: { kind: 'openshell' },
        createdAt: turn.startedAt!,
        requestId,
        triggerActor: { kind: 'user', id: adminUserId },
        turn,
        turnInput: 'Nonmember admin storage admission',
        workspaceCwd: null,
        workspaceRoots: [],
      });
      const sandboxBindingRef = `lease-binding:${attempt.attemptId}`;
      await finalizeSchedulerExecutionAttemptInput(coreDb, {
        attemptId: attempt.attemptId,
        inputRef: environmentPackage.snapshotId,
        bindingRef: sandboxBindingRef,
        now: () => new Date().toISOString(),
      });

      // Close the exact real attempt through the owner closure operation before materialization.
      const closed = await closeSchedulerExecutionAttemptWithoutEffects(coreDb, {
        attemptId: attempt.attemptId,
        noOutstandingEffects: true,
        cause: 'execution-failed',
        requeue: false,
      });
      expect(closed.phase).toBe('closed');
      expect(requireSchedulerExecutionAttempt(coreDb, attempt.attemptId).phase).toBe('closed');

      const effects: unknown[] = [];
      const currentConfiguration = createInMemoryRuntimeConfigSnapshot({
        ...loadRuntimeConfig(coreDb.dataRoot),
        dataRoot: coreDb.dataRoot,
      });
      const dispatch = {
        sendEffect: vi.fn(async (req: unknown) => {
          effects.push(req);
          throw new Error('Closed attempt must not dispatch NanoHost effects.');
        }),
      } as unknown as NanoHostSessionDispatch;
      const runtime = createConfiguredWorkerLifecycleRuntime({
        releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
        readRuntimeConfig: () => currentConfiguration,
        coreDb,
        env: {},
        nanoHostSessionDispatch: dispatch,
        workerControlGateway: new WorkerControlGateway(),
      });
      const backend = (
        runtime.turnExecutor as unknown as { readonly backend: WorkerGovernanceBackend }
      ).backend;

      await expect(
        backend.materialize(environmentPackage, {
          attemptId: attempt.attemptId,
          sandboxBindingRef,
          workspaceRoots: [],
        })
      ).rejects.toMatchObject({
        code: 'authorization_denied',
        name: 'WorkerStorageBindingError',
      });
      expect(effects).toEqual([]);
      expect(listWorkerStorageBindings(bindingDb(coreDb), { workspaceId })).toEqual([]);
    } finally {
      await closeCoreDb(coreDb);
    }
  });
});
