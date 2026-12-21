import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import {
  type PurgeWorkerEnvironmentResponse,
  workerEnvironmentPurgeConfirmation,
} from '@openkit/app-api-schemas';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOpenKitAccessTokenRecord } from '../auth/access-token-store.js';
import type { Actor } from '../auth/identity.js';
import type { AuthVariables } from '../auth/middleware.js';
import { createNanoHostTransportSessionAuthority } from '../auth/nanohost-transport-session.js';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import { FsStore } from '../lib/store.js';
import { registerOperationJsonRoutes } from '../operation-json-routes.js';
import {
  bindSchedulerExecutionAttemptSession,
  closeSchedulerExecutionAttemptWithoutEffects,
  createSchedulerExecutionAttempt as createSchedulerExecutionAttemptAsync,
  finalizeSchedulerExecutionAttemptInput,
} from '../runtime/execution-attempts.js';
import {
  createProductionNanoHostSessionDispatch,
  NanoHostEffectNotEnqueuedError,
} from '../runtime/nanohost-session-dispatch.js';
import { admitCoreScheduler } from '../runtime/scheduler-admission-operations.js';
import { stageSchedulerStartInput } from '../runtime/scheduler-input-staging.js';
import {
  createWorkerEnvironmentRuntimeEffects,
  type WorkerEnvironmentRuntimeEffects,
} from '../runtime/worker-environment-runtime-effects.js';
import { prepareWorkerStorageContributor } from '../runtime/worker-storage-binding-records.js';
import {
  type AdmittedWorkerStorageAttachment,
  activateWorkerStorageAttachment,
  admitWorkerStorageContributor,
  createAndReserveWorkerStorageAttachment,
  releaseWorkerStorageAttachment,
  reserveWorkerStorageAttachment,
  type WorkerStorageAudienceSelection,
  type WorkerStorageBinding,
  type WorkerStorageLayout,
} from '../runtime/worker-storage-bindings.js';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import {
  ControlStoreWorkerError,
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from '../storage/control-store-worker-client.js';
import { arm, observe, within } from '../storage/core-write-witness-journal.fixture.js';
import { type CoreDb, openCoreDb, openWorkspaceDb } from '../storage/db.js';
import { applyMigrations, applyScopedMigrations } from '../storage/migrate.js';
import { nativeProductScope } from '../storage/workspace-file-records.js';
import {
  bumpAdmittedTestStorageRevision,
  currentAdmittedTestNanoHostOwner,
  mutateAdmittedTestNanoHost,
  openAdmittedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import { createTestSessionActor } from '../test-support/app.js';
import { controlWorkerReply } from '../test-support/control-native-transport.js';
import { createDemoStore } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { recordTestNativeRuntimeTarget } from '../test-support/native-environment.js';
import { operationRequest } from '../test-support/operation-request.js';
import { testVolumeAllocation } from '../test-support/sandbox-volume-fixture.js';
import { schedulerFixtureInput } from '../test-support/scheduler-admissions.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import {
  admitPlacementTestMember,
  runPlacementMembershipSql,
} from '../test-support/workspace-membership-location.js';
import {
  admittedWorkerStoragePurgeDecisions,
  createWorkerEnvironmentOperations,
} from './worker-environment-operations.js';

const NOW = '2026-09-10T00:00:00.000Z';
const LAYOUT: WorkerStorageLayout = {
  family: 'hf_publicFixture',
  gid: 1000,
  platform: { architecture: 'amd64', os: 'linux' },
  targets: [{ target: '/workspace' }, { target: '/sandbox' }],
  uid: 1000,
  version: '1',
  workingDirectory: '/tmp/openkit-bootstrap',
};

interface Fixture {
  actor: Actor;
  binding: WorkerStorageBinding;
  coreDb: CoreDb;
  operations: ReturnType<typeof createWorkerEnvironmentOperations>;
  store: FsStore;
  threadId: string;
  workspaceId: string;
}

const openDbs: CoreDb[] = [];
const cleanupRoots: string[] = [];
/**
 * Releases a fixture attachment to idle through the current stop-atomic proof owner:
 * the admitted Sandbox first records its Stop, then the release carries the verified cleanup proof.
 */
async function releaseFixtureStorageToIdle(
  coreDb: CoreDb,
  release: Parameters<typeof releaseWorkerStorageAttachment>[2],
  input: {
    readonly attachmentGeneration: number;
    readonly expectedRevision: number;
    readonly sandboxBindingRef: string;
    readonly storageRef: string;
    readonly targetId: string;
  }
) {
  const owner = currentAdmittedTestNanoHostOwner(coreDb);
  if (!owner) throw new Error('NanoHost fixture read: missing');
  const listed = await owner.readSnapshot('nanohost.sandbox-runtime-records', {
    targetId: input.targetId,
  });
  switch (listed.state) {
    case 'ready':
      break;
    case 'unavailable':
      throw new Error(`NanoHost fixture read: ${listed.reason}`);
    default: {
      const unreachable: never = listed;
      throw new Error(`NanoHost fixture read: ${String(unreachable)}`);
    }
  }
  const sandboxRow = listed.value.find((row) => row.sandboxBindingRef === input.sandboxBindingRef);
  if (!sandboxRow) throw new Error('Fixture attachment did not admit its Sandbox.');
  await owner.harnessLifecycle({
    kind: 'sandbox.fence',
    sandboxBindingRef: input.sandboxBindingRef,
    timestamp: NOW,
  });
  return releaseWorkerStorageAttachment(
    coreDb,
    {
      attachmentGeneration: input.attachmentGeneration,
      cleanupProved: true,
      expectedRevision: input.expectedRevision,
      proofKind: 'stopped_ack',
      sandboxBindingRef: input.sandboxBindingRef,
      storageRef: input.storageRef,
      workspaceCleanupReadbackVerified: true,
    },
    release
  );
}

const EMPTY_POLICY_DOCUMENT = { schemaVersion: 1, statements: [] } as const;
const initializedAttachmentRoots = new Set<string>();
let attachmentAttemptSeq = 0;

interface AdmittedAttachmentContext {
  readonly owner: AdmittedWorkerStorageAttachment;
  readonly authorizeContributors: WorkerStorageAudienceSelection['authorizeContributors'];
}

/**
 * Production reserves Worker storage only inside one open execution attempt on the admitted NanoHost owner
 * with published Workspace policy and a real audience snapshot proof.
 */
async function withAttachmentOwner<T>(
  coreDb: CoreDb,
  opts: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly launchId: string;
    readonly responsibleUserId?: string;
  },
  run: (context: AdmittedAttachmentContext) => Promise<T>
): Promise<T> {
  if (!initializedAttachmentRoots.has(coreDb.dataRoot)) {
    await recordTestNativeRuntimeTarget(coreDb, 'target_1', {
      deploymentId: 'deployment_1',
      identityId: 'identity_1',
      allocationAt: NOW,
      readyAt: NOW,
    });
    const workspaceScope = nativeProductScope(coreDb.dataRoot, {
      kind: 'workspace',
      workspaceId: opts.workspaceId,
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
    await createRuntimeConfigManager({ dataRoot: coreDb.dataRoot }).bindNativePolicyPublication(
      coreDb
    );
    initializedAttachmentRoots.add(coreDb.dataRoot);
  }
  const { value } = await openAdmittedTestNanoHost(coreDb);
  const target = await value.owner.readRuntimeTarget('target_1');
  if (target.state !== 'ready' || !target.value) throw new Error('Fixture target is unavailable.');
  const seq = ++attachmentAttemptSeq;
  const turnId = testEntityId('tu', `turn-environment-fixture-${seq}`);
  const requestId = randomUUID();
  const responsibleUserId = opts.responsibleUserId ?? 'usr_00000000-0000-7000-8000-000000000001';
  const triggerActor = { kind: 'user' as const, id: responsibleUserId };
  const inputRef = await stageSchedulerStartInput(
    coreDb.dataRoot,
    { workspaceId: opts.workspaceId, threadId: opts.threadId, turnId },
    requestId,
    'Prepare the Worker environment.'
  );
  const admitted = await admitCoreScheduler(coreDb, {
    mode: 'create',
    entry: {
      backendId: 'nanohost',
      queueEntryId: `queue-environment-fixture-${seq}`,
      requestId,
      requestedAgentId: 'agent-codex',
      timestamp: new Date().toISOString(),
      triggerActor,
      workspaceId: opts.workspaceId,
      threadId: opts.threadId,
      turnId,
      inputRef,
    },
  });
  if (admitted.kind !== 'queue') throw new Error('Fixture admission did not return queue.');
  const attempt = await createSchedulerExecutionAttemptAsync(coreDb, {
    entry: admitted.entry,
    preparationInput: { admission: admitted.entry },
    now: () => new Date().toISOString(),
  });
  try {
    await bindSchedulerExecutionAttemptSession(coreDb, {
      attemptId: attempt.attemptId,
      launchId: opts.launchId,
      now: () => new Date().toISOString(),
    });
    const packageSnapshotId = `aepsnap_${turnId}_${opts.launchId}`;
    await finalizeSchedulerExecutionAttemptInput(coreDb, {
      attemptId: attempt.attemptId,
      inputRef: packageSnapshotId,
      bindingRef: `attempt-binding:${attempt.attemptId}`,
      now: () => new Date().toISOString(),
    });
    const lineage = {
      workspaceId: opts.workspaceId,
      threadId: opts.threadId,
      turnId,
      triggerActor,
      launchId: opts.launchId,
      packageSnapshotId,
      agentId: 'agent-codex',
    };
    const owner: AdmittedWorkerStorageAttachment = {
      attemptId: attempt.attemptId,
      target: target.value,
      readSnapshot: value.owner.readSnapshot,
      write: value.owner.writeStorageAttachment,
      expectedAttempt: { expectedAttemptBackendId: 'nanohost' },
    };
    const authorizeContributors: WorkerStorageAudienceSelection['authorizeContributors'] = async (
      contributors
    ) => {
      const result = await value.owner.readSnapshot('nanohost.core-workspace-storage-audience', [
        opts.workspaceId,
        lineage,
        EMPTY_POLICY_DOCUMENT,
        contributors.map(({ workspaceId, threadId, contributorRef }) => ({
          workspaceId,
          threadId,
          contributorRef,
        })),
      ]);
      if (result.state !== 'ready') throw new Error(`NanoHost audience read: ${result.reason}`);
      return result.value;
    };
    return await run({ owner, authorizeContributors });
  } finally {
    await closeSchedulerExecutionAttemptWithoutEffects(coreDb, {
      attemptId: attempt.attemptId,
      noOutstandingEffects: true,
      cause: 'fixture-setup-complete',
      requeue: false,
      now: () => new Date().toISOString(),
    });
  }
}

afterEach(async () => {
  initializedAttachmentRoots.clear();
  await shutdownControlStoreWorkerClient();
  for (const coreDb of openDbs.splice(0)) if (coreDb.sqlite.open) coreDb.sqlite.close();
  for (const root of cleanupRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Creates one idle environment whose bytes were contributed by the local user. */
async function createFixture(
  effectOverride: Partial<WorkerEnvironmentRuntimeEffects> = {}
): Promise<Fixture> {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-worker-environment-operations-'));
  const coreDb = openCoreDb(dataRoot);
  openDbs.push(coreDb);
  applyMigrations(coreDb);
  ensureLocalUser(coreDb);
  const store = await createDemoStore({ dataRoot });
  const workspace = store.listWorkspaces().find((candidate) => candidate.kind === 'code');
  const thread = workspace ? store.listThreads(workspace.id)[0] : undefined;
  if (!workspace || !thread) throw new Error('Expected Demo Workspace fixture.');
  const workspaceDb = openWorkspaceDb(dataRoot, workspace.id);
  applyScopedMigrations(workspaceDb);
  workspaceDb.sqlite.close();
  recordWorkspaceOwnerMembership({
    coreDb,
    ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
    workspaceId: workspace.id,
  });
  createOpenKitAccessTokenRecord(coreDb, {
    expiresAt: '2099-01-01T00:00:00.000Z',
    ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
    scope: 'server-admin',
    tokenId: 'token_admin_local',
    workspaceIds: [],
  });
  const initialLaunchId = testEntityId('launch', 'session_1');
  const { attached, targetId } = await withAttachmentOwner(
    coreDb,
    { workspaceId: workspace.id, threadId: thread.id, launchId: initialLaunchId },
    async ({ owner, authorizeContributors }) => {
      const allocation = testVolumeAllocation(owner.target.physicalEpoch, NOW, 'sandbox_binding_1');
      const reserved = await createAndReserveWorkerStorageAttachment(
        coreDb,
        {
          ...allocation,
          launchId: initialLaunchId,
          authorizeContributors,
          deploymentId: 'deployment_1',
          layout: LAYOUT,
          now: NOW,
          purpose: 'work',
          responsibleUserId: 'usr_00000000-0000-7000-8000-000000000001',
          runtimeTargetId: 'target_1',
          threadId: thread.id,
          workspaceId: workspace.id,
        },
        owner
      );
      const activated = await activateWorkerStorageAttachment(
        coreDb,
        {
          attachmentGeneration: reserved.attachmentGeneration,
          expectedRevision: reserved.revision,
          sandboxBindingRef: 'sandbox_binding_1',
          storageRef: reserved.storageRef,
          targets: reserved.targets.map((target) => ({ ...target, initialized: true })),
        },
        owner
      );
      return { attached: activated, targetId: owner.target.targetId };
    }
  );
  const nativeOwner = (await openAdmittedTestNanoHost(coreDb)).value.owner;
  const binding = await releaseFixtureStorageToIdle(coreDb, nativeOwner.releaseIdleSandboxStorage, {
    attachmentGeneration: attached.attachmentGeneration,
    expectedRevision: attached.revision,
    sandboxBindingRef: 'sandbox_binding_1',
    storageRef: attached.storageRef,
    targetId,
  });
  const runtimeEffects: WorkerEnvironmentRuntimeEffects = {
    inspectImage: vi.fn(),
    inspectStorage: async ({ authorize, binding: current }) => {
      if (!(await authorize())) throw new Error('Current administrator authority is required.');
      return {
        attachment: null,
        capacity: { availableBytes: 512, totalBytes: 1024 },
        layoutDigest: current.layoutDigest,
        scopeDigest: current.scopeDigest,
        state: 'available',
        storageRef: current.storageRef,
        targets: current.targets,
      };
    },
    prepareImage: async () => {
      throw new Error('Not exercised.');
    },
    purgeStorage: async () => {
      throw new Error('Not exercised.');
    },
    ...effectOverride,
  };
  return {
    actor: createTestSessionActor(coreDb, 'usr_00000000-0000-7000-8000-000000000001'),
    binding,
    coreDb,
    operations: createWorkerEnvironmentOperations({
      coreDb,
      readNanoHost: (queryName, params, signal) =>
        nativeOwner.readSnapshot(queryName, params, signal),
      runtimeEffects,
      store,
      // The App composition: the admitted owner decides both purge transitions.
      purgeDecisions: admittedWorkerStoragePurgeDecisions(coreDb, nativeOwner),
    }),
    store,
    threadId: thread.id,
    workspaceId: workspace.id,
  };
}

/** Reads one storage binding through the admitted owner's named snapshot. */
async function readAdmittedStorageBinding(coreDb: CoreDb, storageRef: string) {
  const owner = currentAdmittedTestNanoHostOwner(coreDb);
  if (!owner) throw new Error('NanoHost fixture read: missing');
  const result = await owner.readSnapshot('nanohost.storage-binding-by-ref', { storageRef });
  switch (result.state) {
    case 'ready':
      return result.value;
    case 'unavailable':
      throw new Error(`NanoHost fixture read: ${result.reason}`);
    default: {
      const unreachable: never = result;
      throw new Error(`NanoHost fixture read: ${String(unreachable)}`);
    }
  }
}

/** Reads the verified Workspace storage absence proof. Unavailable stays unavailable. */
async function readAdmittedWorkspaceStorageAbsent(coreDb: CoreDb, workspaceId: string) {
  const owner = currentAdmittedTestNanoHostOwner(coreDb);
  if (!owner) throw new Error('NanoHost fixture read: missing');
  const result = await owner.readSnapshot('nanohost.workspace-storage-absent', [workspaceId]);
  switch (result.state) {
    case 'ready':
      return result.value;
    case 'unavailable':
      throw new Error(`NanoHost fixture read: ${result.reason}`);
    default: {
      const unreachable: never = result;
      throw new Error(`NanoHost fixture read: ${String(unreachable)}`);
    }
  }
}

/** Seeds completed generations in the admitted Native fixture, not an active or unfenced writer. */
async function seedCompletedStorageHistory(
  fixture: Fixture,
  count: number
): Promise<WorkerStorageBinding> {
  // Reachable retained history: one visible Thread contributed once in each completed generation.
  // Seed the native rows directly instead of executing 1000 unrelated reserve/attach/release cycles.
  const expectedRevision = count * 3 + 1;
  await mutateAdmittedTestNanoHost(fixture.coreDb, (sqlite) => {
    sqlite.transaction(() => {
      const insert = sqlite.prepare(`INSERT INTO worker_storage_contributors (
      contributor_ref, storage_ref, attachment_generation, workspace_id, responsible_user_id,
      thread_id, goal_id, task_id, purpose, work_slot_ref, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      for (let generation = 2; generation <= count; generation += 1) {
        const contributor = prepareWorkerStorageContributor(
          fixture.binding,
          {
            authorizeContributor: () => true,
            layout: fixture.binding.layout,
            purpose: 'work',
            responsibleUserId: fixture.actor.userId,
            threadId: fixture.threadId,
            workspaceId: fixture.workspaceId,
          },
          NOW,
          generation
        );
        insert.run(
          contributor.contributorRef,
          contributor.storageRef,
          contributor.attachmentGeneration,
          contributor.workspaceId,
          contributor.responsibleUserId,
          contributor.threadId,
          contributor.goalId,
          contributor.taskId,
          contributor.purpose,
          contributor.workSlotRef,
          contributor.createdAt
        );
      }
      sqlite
        .prepare(
          'UPDATE worker_storage_bindings SET attachment_generation = ?, revision = ? WHERE storage_ref = ?'
        )
        .run(count, expectedRevision, fixture.binding.storageRef);
    })();
  });
  const binding = await readAdmittedStorageBinding(fixture.coreDb, fixture.binding.storageRef);
  if (!binding) throw new Error('Expected retained storage history.');
  return binding;
}

/** Adds another active member without changing the current administrator's credential. */
function addOtherMember(fixture: Fixture): void {
  const now = Date.now();
  fixture.coreDb.sqlite
    .prepare(
      `INSERT INTO users (
        id, display_name, email, email_verified, created_at, updated_at, kind, status
      ) VALUES (?, 'Other Member', 'other@example.com', false, ?, ?, 'human', 'active')`
    )
    .run(testEntityId('usr', 'user_other'), now, now);
  admitPlacementTestMember(
    fixture.coreDb,
    fixture.workspaceId,
    testEntityId('usr', 'user_other'),
    new Date(NOW)
  );
}

/** Prepares a live shared attachment so another authorized caller can contribute during inspection. */
async function prepareConcurrentContributor(fixture: Fixture): Promise<() => Promise<void>> {
  addOtherMember(fixture);
  const statusLaunchId = testEntityId('launch', 'session_status');
  fixture.binding = await withAttachmentOwner(
    fixture.coreDb,
    { workspaceId: fixture.workspaceId, threadId: fixture.threadId, launchId: statusLaunchId },
    async ({ owner, authorizeContributors }) => {
      const reserved = await reserveWorkerStorageAttachment(
        fixture.coreDb,
        {
          ...testVolumeAllocation(owner.target.physicalEpoch, NOW, 'sandbox_status'),
          launchId: statusLaunchId,
          authorizeContributors,
          expectedRevision: fixture.binding.revision,
          layout: LAYOUT,
          purpose: 'work',
          responsibleUserId: 'usr_00000000-0000-7000-8000-000000000001',
          runtimeTargetId: 'target_1',
          storageRef: fixture.binding.storageRef,
          threadId: fixture.threadId,
          workspaceId: fixture.workspaceId,
        },
        owner
      );
      return activateWorkerStorageAttachment(
        fixture.coreDb,
        {
          attachmentGeneration: reserved.attachmentGeneration,
          expectedRevision: reserved.revision,
          sandboxBindingRef: 'sandbox_status',
          storageRef: reserved.storageRef,
          targets: reserved.targets,
        },
        owner
      );
    }
  );
  const thread = await fixture.store.createThread(fixture.workspaceId, 'Other shared work');
  return async () => {
    // This models another authorized caller's admission, not the status caller's authority.
    await withAttachmentOwner(
      fixture.coreDb,
      {
        workspaceId: fixture.workspaceId,
        threadId: thread.id,
        launchId: testEntityId('launch', 'session_status_other'),
        responsibleUserId: testEntityId('usr', 'user_other'),
      },
      async ({ owner, authorizeContributors }) => {
        await admitWorkerStorageContributor(
          fixture.coreDb,
          {
            authorizeContributors,
            expectedRevision: fixture.binding.revision,
            layout: LAYOUT,
            purpose: 'work',
            responsibleUserId: testEntityId('usr', 'user_other'),
            storageRef: fixture.binding.storageRef,
            threadId: thread.id,
            workspaceId: fixture.workspaceId,
          },
          owner
        );
      }
    );
  };
}

describe('Worker environment operations', () => {
  it('refuses purge while a queued Turn still selects the idle storage', async () => {
    const fixture = await createFixture();
    createSchedulerAdmissionEntry(fixture.coreDb, {
      backendId: 'nanohost',
      queueEntryId: 'queued-storage-work',
      requestedAgentId: 'agent-codex',
      threadId: fixture.threadId,
      triggerActor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
      turnId: testEntityId('tu', 'turn-queued-storage-work'),
      inputRef: schedulerFixtureInput(
        fixture.workspaceId,
        testEntityId('tu', 'turn-queued-storage-work'),
        'Continue existing work.'
      ),
      workerStorageChoice: {
        expectedRevision: fixture.binding.revision,
        goalId: null,
        kind: 'selected',
        purpose: 'work',
        storageRef: fixture.binding.storageRef,
        taskId: null,
      },
      workspaceId: fixture.workspaceId,
    });
    await expect(
      fixture.operations.purge(
        { actor: fixture.actor, workspaceId: fixture.workspaceId },
        {
          confirmation: `purge-worker-environment:${fixture.binding.storageRef}:${fixture.binding.revision}`,
          expectedRevision: fixture.binding.revision,
          requestId: '00000000-0000-4000-8000-000000000005',
          storageRef: fixture.binding.storageRef,
        }
      )
    ).rejects.toMatchObject({ code: 'purge_blocked' });
  });
  it('refuses purge while an admitted pending Turn still selects the idle storage', async () => {
    let purgeCalls = 0;
    const fixture = await createFixture({
      purgeStorage: async ({ binding }) => {
        purgeCalls += 1;
        return { state: 'purged', storageRef: binding.storageRef };
      },
    });
    const turn = await fixture.store.createTurn(
      fixture.workspaceId,
      fixture.threadId,
      'Continue existing work.',
      { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
      null,
      { status: 'pending' }
    );
    createSchedulerAdmissionEntry(fixture.coreDb, {
      backendId: 'nanohost',
      queueEntryId: 'queued-storage-work',
      requestedAgentId: 'agent-codex',
      threadId: fixture.threadId,
      triggerActor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
      turnId: turn.id,
      inputRef: schedulerFixtureInput(fixture.workspaceId, turn.id, 'Continue existing work.'),
      workerStorageChoice: {
        expectedRevision: fixture.binding.revision,
        goalId: null,
        kind: 'selected',
        purpose: 'work',
        storageRef: fixture.binding.storageRef,
        taskId: null,
      },
      workspaceId: fixture.workspaceId,
    });
    fixture.coreDb.sqlite
      .prepare(
        "UPDATE scheduler_admission_entries SET status = 'admitted' WHERE queue_entry_id = ?"
      )
      .run('queued-storage-work');
    await expect(
      fixture.operations.purge(
        { actor: fixture.actor, workspaceId: fixture.workspaceId },
        {
          confirmation: `purge-worker-environment:${fixture.binding.storageRef}:${fixture.binding.revision}`,
          expectedRevision: fixture.binding.revision,
          requestId: '00000000-0000-4000-8000-000000000005',
          storageRef: fixture.binding.storageRef,
        }
      )
    ).rejects.toMatchObject({ code: 'purge_blocked' });
    expect(purgeCalls).toBe(0);
  });
  it('lists and selects an exact idle environment without reserving it', async () => {
    const fixture = await createFixture();
    fixture.coreDb.sqlite.close();
    const coreDb = openCoreDb(fixture.coreDb.dataRoot);
    openDbs[openDbs.indexOf(fixture.coreDb)] = coreDb;
    const store = new FsStore({ dataRoot: coreDb.dataRoot });
    const operations = createWorkerEnvironmentOperations({
      coreDb,
      runtimeEffects: {
        inspectImage: vi.fn(),
        inspectStorage: vi.fn(),
        prepareImage: vi.fn(),
        purgeStorage: vi.fn(),
      },
      store,
    });
    const context = { actor: fixture.actor, workspaceId: fixture.workspaceId };
    const listed = await operations.list(context, { limit: 50 });
    const selected = await operations.select(context, {
      adjudicatedThreadIds: [],
      expectedRevision: fixture.binding.revision,
      goalId: null,
      layoutDigest: fixture.binding.layoutDigest,
      purpose: 'work',
      storageRef: fixture.binding.storageRef,
      taskId: null,
      threadId: fixture.threadId,
    });

    expect(listed).toMatchObject({
      items: [
        {
          storageRef: fixture.binding.storageRef,
          layout: { family: 'hf_publicFixture' },
          layoutDigest: fixture.binding.layoutDigest,
        },
      ],
      nextCursor: null,
    });
    expect(selected.selected).toMatchObject({
      revision: fixture.binding.revision,
      state: 'idle',
      storageRef: fixture.binding.storageRef,
    });
  });

  it('hides missing, foreign, and private-inaccessible selection targets as the same not_found', async () => {
    const fixture = await createFixture();
    const context = { actor: fixture.actor, workspaceId: fixture.workspaceId };
    const inaccessible = await fixture.store.createThread(
      fixture.workspaceId,
      'Other private conversation',
      testEntityId('th', 'thread_private_other'),
      'conversation',
      { privateOwnerUserId: 'usr_00000000-0000-73d4-904a-d4c4b905df7c', visibility: 'private' }
    );
    const foreign = await fixture.store.createThread(
      (await fixture.store.ensureQuickChatWorkspace('usr_00000000-0000-7000-8000-000000000001')).id,
      'Private assistant',
      undefined,
      'conversation',
      { privateOwnerUserId: 'usr_00000000-0000-7000-8000-000000000001', visibility: 'private' }
    );
    const hidden = {
      code: 'not_found',
      message: 'Worker environment was not found.',
    };

    for (const threadId of [testEntityId('th', 'thread_missing'), foreign.id, inaccessible.id]) {
      await expect(
        fixture.operations.select(context, {
          adjudicatedThreadIds: [],
          expectedRevision: fixture.binding.revision,
          goalId: null,
          layoutDigest: fixture.binding.layoutDigest,
          purpose: 'work',
          storageRef: fixture.binding.storageRef,
          taskId: null,
          threadId,
        })
      ).rejects.toThrow(expect.objectContaining(hidden));
    }
  });

  it('selects onto the caller visible private and shared Threads', async () => {
    const fixture = await createFixture();
    const context = { actor: fixture.actor, workspaceId: fixture.workspaceId };
    const ownPrivate = await fixture.store.createThread(
      fixture.workspaceId,
      'Own private conversation',
      testEntityId('th', 'thread_private_own'),
      'conversation',
      { privateOwnerUserId: 'usr_00000000-0000-7000-8000-000000000001', visibility: 'private' }
    );

    expect(
      await fixture.operations.select(context, {
        adjudicatedThreadIds: [],
        expectedRevision: fixture.binding.revision,
        goalId: null,
        layoutDigest: fixture.binding.layoutDigest,
        purpose: 'work',
        storageRef: fixture.binding.storageRef,
        taskId: null,
        threadId: fixture.threadId,
      })
    ).toMatchObject({ selected: { storageRef: fixture.binding.storageRef, state: 'idle' } });
    expect(
      await fixture.operations.select(context, {
        adjudicatedThreadIds: [],
        expectedRevision: fixture.binding.revision,
        goalId: null,
        layoutDigest: fixture.binding.layoutDigest,
        purpose: 'work',
        storageRef: fixture.binding.storageRef,
        taskId: null,
        threadId: ownPrivate.id,
      })
    ).toMatchObject({ selected: { storageRef: fixture.binding.storageRef, state: 'idle' } });
  });

  it('defense-in-depth: hides list and refuses host status/purge for inconsistent invisible contributor lineage', async () => {
    // Thread visibility is immutable. This SQL retarget is not valid audience narrowing.
    let inspectCalls = 0;
    let purgeCalls = 0;
    const fixture = await createFixture({
      inspectStorage: async () => {
        inspectCalls += 1;
        throw new Error('Host status must not run.');
      },
      purgeStorage: async () => {
        purgeCalls += 1;
        throw new Error('Host purge must not run.');
      },
    });
    const context = { actor: fixture.actor, workspaceId: fixture.workspaceId };
    await fixture.store.createThread(
      fixture.workspaceId,
      'Other private conversation',
      testEntityId('th', 'thread_private_source'),
      'conversation',
      { privateOwnerUserId: 'usr_00000000-0000-73d4-904a-d4c4b905df7c', visibility: 'private' }
    );
    await mutateAdmittedTestNanoHost(fixture.coreDb, (sqlite) =>
      sqlite
        .prepare('UPDATE worker_storage_contributors SET thread_id = ? WHERE storage_ref = ?')
        .run('thread_private_source', fixture.binding.storageRef)
    );

    expect(await fixture.operations.list(context, { limit: 50 })).toEqual({
      items: [],
      nextCursor: null,
    });
    await expect(
      fixture.operations.select(context, {
        adjudicatedThreadIds: [],
        expectedRevision: fixture.binding.revision,
        goalId: null,
        layoutDigest: fixture.binding.layoutDigest,
        purpose: 'work',
        storageRef: fixture.binding.storageRef,
        taskId: null,
        threadId: fixture.threadId,
      })
    ).rejects.toThrow(
      expect.objectContaining({
        code: 'not_found',
        message: 'Worker environment was not found.',
      })
    );
    await expect(
      fixture.operations.status(context, { storageRef: fixture.binding.storageRef })
    ).rejects.toMatchObject({
      code: 'not_found',
      message: 'Worker environment was not found.',
    });
    await expect(
      fixture.operations.purge(context, {
        confirmation: `purge-worker-environment:${fixture.binding.storageRef}:${fixture.binding.revision}`,
        expectedRevision: fixture.binding.revision,
        requestId: '00000000-0000-4000-8000-000000000005',
        storageRef: fixture.binding.storageRef,
      })
    ).rejects.toMatchObject({
      code: 'not_found',
      message: 'Worker environment was not found.',
    });
    expect(inspectCalls).toBe(0);
    expect(purgeCalls).toBe(0);
  });

  it('rejects a stale selection revision through the Core compare-and-set owner', async () => {
    const fixture = await createFixture();

    await expect(
      fixture.operations.select(
        { actor: fixture.actor, workspaceId: fixture.workspaceId },
        {
          adjudicatedThreadIds: [],
          expectedRevision: fixture.binding.revision - 1,
          goalId: null,
          layoutDigest: fixture.binding.layoutDigest,
          purpose: 'work',
          storageRef: fixture.binding.storageRef,
          taskId: null,
          threadId: fixture.threadId,
        }
      )
    ).rejects.toThrow(/revision/i);
  });

  it("does not disclose one member's contributor lineage to another Workspace member", async () => {
    const fixture = await createFixture();
    const now = Date.now();
    fixture.coreDb.sqlite
      .prepare(
        `INSERT INTO users (
          id, display_name, email, email_verified, created_at, updated_at, kind, status
        ) VALUES ('usr_00000000-0000-73d4-904a-d4c4b905df7c', 'Other Admin', 'other@example.com', false, ?, ?, 'human', 'active')`
      )
      .run(now, now);
    admitPlacementTestMember(
      fixture.coreDb,
      fixture.workspaceId,
      'usr_00000000-0000-73d4-904a-d4c4b905df7c',
      new Date(NOW)
    );
    createOpenKitAccessTokenRecord(fixture.coreDb, {
      expiresAt: '2099-01-01T00:00:00.000Z',
      ownerUserId: 'usr_00000000-0000-73d4-904a-d4c4b905df7c',
      scope: 'server-admin',
      tokenId: 'token_admin_other',
      workspaceIds: [],
    });

    expect(
      await fixture.operations.list(
        {
          actor: createTestSessionActor(fixture.coreDb, 'usr_00000000-0000-73d4-904a-d4c4b905df7c'),
          workspaceId: fixture.workspaceId,
        },
        { limit: 50 }
      )
    ).toEqual({ items: [], nextCursor: null });
  });

  it('reports owner-observed unknown storage state and rechecks authority inside the host seam', async () => {
    let authorizeAtEffect: (() => boolean | Promise<boolean>) | undefined;
    const fixture = await createFixture({
      inspectStorage: async ({ authorize, binding }) => {
        authorizeAtEffect = authorize;
        fixture.coreDb.sqlite
          .prepare(
            `UPDATE openkit_access_tokens SET status = 'revoked', revoked_at = ? WHERE token_id = ?`
          )
          .run(NOW, 'token_admin_local');
        if (!(await authorize())) throw new Error('Current administrator authority is required.');
        return {
          attachment: null,
          capacity: { availableBytes: 0, totalBytes: 1024 },
          layoutDigest: binding.layoutDigest,
          scopeDigest: binding.scopeDigest,
          state: 'unknown',
          storageRef: binding.storageRef,
          targets: binding.targets,
        };
      },
    });

    await expect(
      fixture.operations.status(
        { actor: fixture.actor, workspaceId: fixture.workspaceId },
        { storageRef: fixture.binding.storageRef }
      )
    ).rejects.toThrow('Current administrator authority is required.');
    expect(await authorizeAtEffect?.()).toBe(false);
  });

  it.each(['dispatch', 'publication'] as const)(
    'refuses status %s when concurrent admission adds a contributor outside the caller audience',
    async (boundary) => {
      let addContributor: () => Promise<void>;
      let authorizedAtDispatch: boolean | undefined;
      let changesAfterAdmission: unknown;
      const hostInspection = vi.fn();
      const purgeStorage = vi.fn();
      const fixture = await createFixture({
        inspectStorage: async ({ authorize, binding }) => {
          expect(await authorize()).toBe(true);
          if (boundary === 'dispatch') await addContributor();
          authorizedAtDispatch = await authorize();
          if (!authorizedAtDispatch) {
            changesAfterAdmission = fixture.coreDb.sqlite.prepare('SELECT total_changes()').get();
            throw new Error('Worker environment operation is not authorized.');
          }
          hostInspection();
          // Complete a read-only observation before another caller changes source admission.
          await Promise.resolve();
          if (boundary === 'publication') await addContributor();
          changesAfterAdmission = fixture.coreDb.sqlite.prepare('SELECT total_changes()').get();
          return {
            attachment: null,
            capacity: { availableBytes: 512, totalBytes: 1024 },
            layoutDigest: binding.layoutDigest,
            scopeDigest: binding.scopeDigest,
            state: 'available',
            storageRef: binding.storageRef,
            targets: binding.targets,
          };
        },
        purgeStorage,
      });
      addContributor = await prepareConcurrentContributor(fixture);

      const result = await fixture.operations
        .status(
          { actor: fixture.actor, workspaceId: fixture.workspaceId },
          { storageRef: fixture.binding.storageRef }
        )
        .then(
          (status) => ({ status }),
          (error: unknown) => ({ error })
        );

      expect(authorizedAtDispatch).toBe(boundary === 'publication');
      expect(hostInspection).toHaveBeenCalledTimes(boundary === 'publication' ? 1 : 0);
      expect(result).toMatchObject({
        error:
          boundary === 'publication'
            ? {
                code: 'not_found',
                message: 'Worker environment was not found.',
                name: 'WorkerEnvironmentOperationError',
              }
            : { message: 'Worker environment operation is not authorized.' },
      });
      expect(result).not.toHaveProperty('status');
      expect(purgeStorage).not.toHaveBeenCalled();
      expect(fixture.coreDb.sqlite.prepare('SELECT total_changes()').get()).toEqual(
        changesAfterAdmission
      );
      expect(
        await readAdmittedStorageBinding(fixture.coreDb, fixture.binding.storageRef)
      ).toMatchObject({ state: 'attached', revision: fixture.binding.revision + 1 });
    }
  );

  it.each(['session', 'token'] as const)(
    'refuses status publication after the %s administrator credential is revoked during inspection',
    async (kind) => {
      const purgeStorage = vi.fn();
      let changesAfterRevocation: unknown;
      const fixture = await createFixture({
        inspectStorage: async ({ authorize, binding }) => {
          expect(await authorize()).toBe(true);
          await Promise.resolve();
          fixture.coreDb.sqlite
            .prepare(
              'UPDATE openkit_access_tokens SET status = ?, revoked_at = ? WHERE token_id = ?'
            )
            .run('revoked', NOW, 'token_admin_local');
          changesAfterRevocation = fixture.coreDb.sqlite.prepare('SELECT total_changes()').get();
          return {
            attachment: null,
            capacity: { availableBytes: 512, totalBytes: 1024 },
            layoutDigest: binding.layoutDigest,
            scopeDigest: binding.scopeDigest,
            state: 'available',
            storageRef: binding.storageRef,
            targets: binding.targets,
          };
        },
        purgeStorage,
      });
      const actor: Actor =
        kind === 'session'
          ? fixture.actor
          : {
              kind: 'token',
              tokenId: 'token_admin_local',
              tokenScope: 'server-admin',
              userId: 'usr_00000000-0000-7000-8000-000000000001',
            };

      const result = await fixture.operations
        .status(
          { actor, workspaceId: fixture.workspaceId },
          { storageRef: fixture.binding.storageRef }
        )
        .then(
          (status) => ({ status }),
          (error: unknown) => ({ error })
        );

      expect(result).toMatchObject({
        error: {
          code: 'workspace_access_denied',
          message: 'Workspace access denied.',
          name: 'WorkerEnvironmentOperationError',
        },
      });
      expect(result).not.toHaveProperty('status');
      expect(purgeStorage).not.toHaveBeenCalled();
      expect(fixture.coreDb.sqlite.prepare('SELECT total_changes()').get()).toEqual(
        changesAfterRevocation
      );
      expect(await readAdmittedStorageBinding(fixture.coreDb, fixture.binding.storageRef)).toEqual(
        fixture.binding
      );
    }
  );

  it('keeps administrator status eligibility and unknown-state redaction after membership loss', async () => {
    const rawSandboxId = 'unknown-native-sandbox-sentinel';
    const fixture = await createFixture({
      inspectStorage: async ({ authorize, binding }) => {
        runPlacementMembershipSql(fixture.coreDb, fixture.workspaceId, (db) => {
          db.prepare(
            `UPDATE workspace_members SET status = ?, removed_at = ? WHERE workspace_id = ? AND user_id = 'usr_00000000-0000-7000-8000-000000000001'`
          ).run('removed', NOW, fixture.workspaceId);
        });
        await Promise.resolve();
        expect(await authorize()).toBe(true);
        return {
          attachment: { generation: binding.attachmentGeneration, sandboxId: rawSandboxId },
          capacity: { availableBytes: 0, totalBytes: 1024 },
          layoutDigest: binding.layoutDigest,
          scopeDigest: binding.scopeDigest,
          state: 'unknown',
          storageRef: binding.storageRef,
          targets: binding.targets,
        };
      },
    });
    addOtherMember(fixture);
    expect(
      fixture.coreDb.sqlite
        .prepare('UPDATE workspace_registry SET owner_user_id = ? WHERE workspace_id = ?')
        .run(testEntityId('usr', 'user_other'), fixture.workspaceId).changes
    ).toBe(1);

    const status = await fixture.operations.status(
      { actor: fixture.actor, workspaceId: fixture.workspaceId },
      { storageRef: fixture.binding.storageRef }
    );

    expect(status.storage).toMatchObject({
      attachment: { generation: fixture.binding.attachmentGeneration },
      state: 'unknown',
      storageRef: fixture.binding.storageRef,
    });
    expect(JSON.stringify(status)).not.toContain(rawSandboxId);
    expect(JSON.stringify(status)).not.toContain('sandboxId');
  });

  it('projects storage status without exposing the native Sandbox identity', async () => {
    const rawSandboxId = 'raw-native-sandbox-sentinel';
    const fixture = await createFixture({
      inspectStorage: async ({ authorize, binding }) => {
        if (!(await authorize())) throw new Error('Current administrator authority is required.');
        return {
          attachment: { generation: binding.attachmentGeneration, sandboxId: rawSandboxId },
          capacity: { availableBytes: 512, totalBytes: 1024 },
          layoutDigest: binding.layoutDigest,
          scopeDigest: binding.scopeDigest,
          state: 'attached',
          storageRef: binding.storageRef,
          targets: binding.targets,
        };
      },
    });

    const status = await fixture.operations.status(
      { actor: fixture.actor, workspaceId: fixture.workspaceId },
      { storageRef: fixture.binding.storageRef }
    );

    expect(status.storage.attachment).toEqual({ generation: fixture.binding.attachmentGeneration });
    expect(JSON.stringify(status)).not.toContain(rawSandboxId);
    expect(JSON.stringify(status)).not.toContain('sandboxId');
  });

  it.each([1000, 1001])(
    'checks the complete %i-contributor purge response before reservation or effects',
    async (count) => {
      const purgeStorage = vi.fn(
        async ({ binding }: Parameters<WorkerEnvironmentRuntimeEffects['purgeStorage']>[0]) => ({
          state: 'retained' as const,
          storageRef: binding.storageRef,
        })
      );
      const fixture = await createFixture({ purgeStorage });
      const expectedRevision = (await seedCompletedStorageHistory(fixture, count)).revision;
      const input = {
        confirmation: `purge-worker-environment:${fixture.binding.storageRef}:${expectedRevision}`,
        expectedRevision,
        requestId: '00000000-0000-4000-8000-000000000001',
        storageRef: fixture.binding.storageRef,
      };
      const result = fixture.operations.purge(
        { actor: fixture.actor, workspaceId: fixture.workspaceId },
        input
      );
      if (count === 1000) {
        await expect(result).resolves.toMatchObject({
          outcome: 'retained',
          environment: {
            state: 'purge-pending',
            revision: expectedRevision + 1,
            contributors: expect.any(Array),
          },
        });
        expect((await result).environment?.contributors).toHaveLength(count);
        expect(purgeStorage).toHaveBeenCalledTimes(1);
      } else {
        await expect(result).rejects.toMatchObject({ code: 'unavailable' });
        expect(purgeStorage).not.toHaveBeenCalled();
        expect(await readAdmittedStorageBinding(fixture.coreDb, input.storageRef)).toMatchObject({
          state: 'idle',
          revision: expectedRevision,
        });
      }
    }
  );

  it('refuses a purge request revision that differs from its stable validated preview', async () => {
    const purgeStorage = vi.fn(
      async ({
        authorize,
        binding,
      }: Parameters<WorkerEnvironmentRuntimeEffects['purgeStorage']>[0]) => {
        if (!(await authorize())) throw new Error('Current purge authority is required.');
        return { state: 'purged' as const, storageRef: binding.storageRef };
      }
    );
    const fixture = await createFixture({ purgeStorage });
    const expectedRevision = fixture.binding.revision + 3;
    const result = await fixture.operations
      .purge(
        { actor: fixture.actor, workspaceId: fixture.workspaceId },
        {
          confirmation: `purge-worker-environment:${fixture.binding.storageRef}:${expectedRevision}`,
          expectedRevision,
          requestId: '00000000-0000-4000-8000-000000000001',
          storageRef: fixture.binding.storageRef,
        }
      )
      .catch((error: unknown) => error);
    expect(purgeStorage).not.toHaveBeenCalled();
    expect(result).toMatchObject({ code: 'revision_conflict' });
    expect(
      await readAdmittedStorageBinding(fixture.coreDb, fixture.binding.storageRef)
    ).toMatchObject({ state: 'idle', revision: fixture.binding.revision, purgedAt: null });
  });

  it.each(['preview', 'successor'] as const)(
    'refuses purge with the %s request revision when Native history grows after preview',
    async (requestRevision) => {
      let retainedFile: string;
      const purgeStorage = vi.fn(
        async ({
          authorize,
          binding,
        }: Parameters<WorkerEnvironmentRuntimeEffects['purgeStorage']>[0]) => {
          if (!(await authorize())) throw new Error('Current purge authority is required.');
          rmSync(retainedFile);
          return { state: 'purged' as const, storageRef: binding.storageRef };
        }
      );
      const fixture = await createFixture({ purgeStorage });
      const baseline = await seedCompletedStorageHistory(fixture, 1000);
      retainedFile = join(fixture.coreDb.dataRoot, 'retained-purge-race.txt');
      const retainedBytes = 'Retained Volume bytes for the fake Host effect.';
      writeFileSync(retainedFile, retainedBytes);
      const owner = currentAdmittedTestNanoHostOwner(fixture.coreDb)!;
      const previewRead = Promise.withResolvers<void>();
      // The competing real Native lifecycle continues even when the App refuses before reservation.
      const churn = previewRead.promise.then(async () => {
        const raceLaunchId = testEntityId('launch', 'purge-revision-race');
        const attached = await withAttachmentOwner(
          fixture.coreDb,
          {
            workspaceId: fixture.workspaceId,
            threadId: fixture.threadId,
            launchId: raceLaunchId,
            responsibleUserId: fixture.actor.userId,
          },
          async ({ owner: attachment, authorizeContributors }) => {
            const reserved = await reserveWorkerStorageAttachment(
              fixture.coreDb,
              {
                ...testVolumeAllocation(
                  attachment.target.physicalEpoch,
                  NOW,
                  'purge_revision_race'
                ),
                launchId: raceLaunchId,
                authorizeContributors,
                expectedRevision: baseline.revision,
                layout: baseline.layout,
                purpose: 'work',
                responsibleUserId: fixture.actor.userId,
                runtimeTargetId: baseline.runtimeTargetId,
                storageRef: baseline.storageRef,
                threadId: fixture.threadId,
                workspaceId: fixture.workspaceId,
              },
              attachment
            );
            return activateWorkerStorageAttachment(
              fixture.coreDb,
              {
                attachmentGeneration: reserved.attachmentGeneration,
                expectedRevision: reserved.revision,
                sandboxBindingRef: 'purge_revision_race',
                storageRef: reserved.storageRef,
                targets: reserved.targets,
              },
              attachment
            );
          }
        );
        return releaseFixtureStorageToIdle(fixture.coreDb, owner.releaseIdleSandboxStorage, {
          attachmentGeneration: attached.attachmentGeneration,
          expectedRevision: attached.revision,
          sandboxBindingRef: 'purge_revision_race',
          storageRef: attached.storageRef,
          targetId: baseline.runtimeTargetId,
        });
      });
      const decisions = admittedWorkerStoragePurgeDecisions(fixture.coreDb, owner);
      const markPending = vi.fn(async (input: Parameters<typeof decisions.markPending>[0]) => {
        await churn;
        return decisions.markPending(input);
      });
      const operations = createWorkerEnvironmentOperations({
        coreDb: fixture.coreDb,
        store: fixture.store,
        runtimeEffects: {
          inspectImage: vi.fn(),
          inspectStorage: vi.fn(),
          prepareImage: vi.fn(),
          purgeStorage,
        },
        readNanoHost: async (queryName, params, signal) => {
          const observed = await owner.readSnapshot(queryName, params, signal);
          if (queryName === 'nanohost.storage-binding-by-ref') previewRead.resolve();
          return observed;
        },
        purgeDecisions: { ...decisions, markPending },
      });
      // Reserve and release write once each; activation reuses the initialized target set.
      const expectedRevision = baseline.revision + (requestRevision === 'successor' ? 2 : 0);
      const request = operations
        .purge(
          { actor: fixture.actor, workspaceId: fixture.workspaceId },
          {
            confirmation: `purge-worker-environment:${baseline.storageRef}:${expectedRevision}`,
            expectedRevision,
            requestId: '00000000-0000-4000-8000-000000000001',
            storageRef: baseline.storageRef,
          }
        )
        .catch((error: unknown) => error);
      const [refusal, successor] = await Promise.all([request, churn]);
      expect(purgeStorage).not.toHaveBeenCalled();
      expect(refusal).toMatchObject({ code: 'revision_conflict' });
      expect(markPending).toHaveBeenCalledTimes(requestRevision === 'preview' ? 1 : 0);
      expect(successor).toMatchObject({
        state: 'idle',
        revision: baseline.revision + 2,
        attachmentGeneration: baseline.attachmentGeneration + 1,
      });
      expect(successor.contributors).toHaveLength(1001);
      expect(await readAdmittedStorageBinding(fixture.coreDb, baseline.storageRef)).toMatchObject({
        state: 'idle',
        revision: successor.revision,
        purgedAt: null,
        targets: baseline.targets,
      });
      expect(readFileSync(retainedFile, 'utf8')).toBe(retainedBytes);
    }
  );

  it('purges one exact idle association and replays its command receipt', async () => {
    let purgeCalls = 0;
    const fixture = await createFixture({
      purgeStorage: async ({ authorize, binding }) => {
        purgeCalls += 1;
        if (!(await authorize())) throw new Error('Current administrator authority is required.');
        return { state: 'purged', storageRef: binding.storageRef };
      },
    });
    const input = {
      confirmation: `purge-worker-environment:${fixture.binding.storageRef}:${fixture.binding.revision}`,
      expectedRevision: fixture.binding.revision,
      requestId: '00000000-0000-4000-8000-000000000001',
      storageRef: fixture.binding.storageRef,
    } as const;
    const context = { actor: fixture.actor, workspaceId: fixture.workspaceId };

    const first = await fixture.operations.purge(context, input);
    const replayed = await fixture.operations.purge(context, input);

    expect(first).toEqual({
      environment: null,
      outcome: 'purged',
      requestId: input.requestId,
      storageRef: fixture.binding.storageRef,
    });
    expect(replayed).toEqual(first);
    expect(purgeCalls).toBe(1);
  });

  it.each(['token', 'workspace'] as const)(
    'refuses purge reservation when %s changes after posting',
    async (fact) => {
      const purgeStorage = vi.fn();
      const fixture = await createFixture({ purgeStorage });
      const { coreDb, binding, workspaceId, operations } = fixture;
      const actor: Actor = {
        kind: 'token',
        tokenId: 'token_admin_local',
        tokenScope: 'server-admin',
        userId: 'usr_00000000-0000-7000-8000-000000000001',
      };
      const retained = () => readAdmittedStorageBinding(coreDb, binding.storageRef);
      const pause = arm((s) => s.pauseWorkerAt('before-dequeue', { operation: 'nanohost-owner' }));
      const purge = observe(
        operations.purge(
          { actor, workspaceId },
          {
            confirmation: `purge-worker-environment:${binding.storageRef}:${binding.revision}`,
            expectedRevision: binding.revision,
            requestId: '00000000-0000-4000-8000-000000000006',
            storageRef: binding.storageRef,
          }
        )
      );
      try {
        await within(pause.reached);
        expect(await retained()).toEqual(binding);
        const revoked =
          fact === 'token'
            ? coreDb.sqlite
                .prepare(
                  "UPDATE openkit_access_tokens SET revoked_at=?,status='revoked' WHERE token_id=? AND revoked_at IS NULL"
                )
                .run(new Date().toISOString(), actor.tokenId)
            : coreDb.sqlite
                .prepare(
                  "UPDATE workspace_registry SET lifecycle_state='archiving' WHERE workspace_id=? AND lifecycle_state='active'"
                )
                .run(workspaceId);
        expect(revoked.changes).toBe(1);
      } finally {
        pause.release();
        pause.disarm();
      }
      expect(await within(purge)).toMatchObject({
        ok: false,
        error: { code: 'authorization_denied' },
      });
      expect(purgeStorage).not.toHaveBeenCalled();
      expect(await retained()).toEqual(binding);
    }
  );

  it('does not settle a pending purge if the storage revision changes after the result post', async () => {
    const armSettlement = () =>
      arm((s) => s.pauseWorkerAt('before-dequeue', { operation: 'nanohost-owner' }));
    const held = Promise.withResolvers<ReturnType<typeof armSettlement>>();
    let deliveries = 0;
    const { coreDb, operations, binding, actor, workspaceId } = await createFixture({
      purgeStorage: async ({ binding: pending }) => {
        deliveries++;
        held.resolve(armSettlement());
        return { state: 'purged', storageRef: pending.storageRef };
      },
    });
    const retained = () => readAdmittedStorageBinding(coreDb, binding.storageRef);
    const purge = observe(
      operations.purge(
        { actor, workspaceId },
        {
          confirmation: `purge-worker-environment:${binding.storageRef}:${binding.revision}`,
          expectedRevision: binding.revision,
          requestId: '00000000-0000-4000-8000-000000000008',
          storageRef: binding.storageRef,
        }
      )
    );
    const pause = await within(held.promise);
    const pending = await retained();
    if (!pending) throw new Error('NanoHost fixture read: missing storage binding.');
    try {
      await within(pause.reached);
      expect(pending).toMatchObject({ state: 'purge-pending' });
      expect(await bumpAdmittedTestStorageRevision(coreDb, pending)).toBe(1);
    } finally {
      pause.release();
      pause.disarm();
    }
    expect(await within(purge)).toMatchObject({ ok: false, error: { code: 'revision_conflict' } });
    expect(deliveries).toBe(1);
    expect(await retained()).toEqual({ ...pending, revision: pending.revision + 1 });
  });

  it('refuses purge before purge-pending when the administrator token expires while the Core hold drains', async () => {
    const purgeStorage = vi.fn();
    const fixture = await createFixture({ purgeStorage });
    const owner = currentAdmittedTestNanoHostOwner(fixture.coreDb)!;
    const actor: Actor = {
      kind: 'token',
      tokenId: 'token_admin_local',
      tokenScope: 'server-admin',
      userId: 'usr_00000000-0000-7000-8000-000000000001',
    };
    const reserving = Promise.withResolvers<void>();
    let earlier: Promise<unknown> | undefined;
    const operations = createWorkerEnvironmentOperations({
      coreDb: fixture.coreDb,
      runtimeEffects: {
        inspectImage: vi.fn(),
        inspectStorage: vi.fn(),
        prepareImage: vi.fn(),
        recoverImageEffect: vi.fn(),
        purgeStorage,
      },
      store: fixture.store,
      // The App composition. After the caller's own checks pass, another Core-hold writer starts
      // first, so the reservation waits for that drain.
      purgeDecisions: admittedWorkerStoragePurgeDecisions(fixture.coreDb, {
        workerStorageBinding: owner.workerStorageBinding,
        reserveStoragePurge: (command, authority) => {
          earlier = owner
            .reserveStoragePurge(
              {
                kind: 'purge-pending',
                storageRef: 'storage_absent_core_hold',
                expectedRevision: 1,
                schedulerRows: [],
              },
              { actor: { kind: 'local', userId: actor.userId }, workspaceId: fixture.workspaceId }
            )
            .then(
              () => undefined,
              (error: unknown) => error
            );
          const reserved = owner.reserveStoragePurge(command, authority);
          reserving.resolve();
          return reserved;
        },
      }),
    });
    const input = {
      confirmation: `purge-worker-environment:${fixture.binding.storageRef}:${fixture.binding.revision}`,
      expectedRevision: fixture.binding.revision,
      requestId: '00000000-0000-4000-8000-000000000006',
      storageRef: fixture.binding.storageRef,
    } as const;
    // A dequeue pause lets the independent reservation run past the earlier command.
    // Hold the shared Native writer inside that command until the Core token expires.
    const pause = arm((s) =>
      s.pauseWorkerAt('after-lock-before-handler', { operation: 'nanohost-owner' })
    );
    const purge = observe(operations.purge({ actor, workspaceId: fixture.workspaceId }, input));
    try {
      await within(reserving.promise);
      await within(pause.reached);
      // Strictly past: an expiry equal to the current millisecond is a boundary this case does not decide.
      const past = new Date(Date.now() - 60_000).toISOString();
      const expire = fixture.coreDb.sqlite.prepare(
        'UPDATE openkit_access_tokens SET expires_at=? WHERE token_id=? AND expires_at>?'
      );
      expect(expire.run(past, 'token_admin_local', new Date().toISOString()).changes).toBe(1);
    } finally {
      pause.release();
      pause.disarm();
    }
    expect(await earlier).toMatchObject({ code: 'not_found' });
    const result = await within(purge);
    expect(result).toMatchObject({ error: { code: 'authorization_denied' } });
    expect(purgeStorage).not.toHaveBeenCalled();
    expect(await readAdmittedStorageBinding(fixture.coreDb, fixture.binding.storageRef)).toEqual(
      fixture.binding
    );
  });

  it.each([
    ['held', 'retained'],
    ['lost', 'unknown'],
    ['partial', 'unknown'],
    ['foreign refusal', 'unknown'],
  ] as const)(
    'keeps a %s purge Deleting through the original reservation and replay',
    async (mode, outcome) => {
      const dispatch = createProductionNanoHostSessionDispatch({
        sessionAuthority: createNanoHostTransportSessionAuthority(),
      });
      if (!dispatch.objectExchange) throw new Error('Purge fixture requires the object exchange.');
      const effect = vi.spyOn(dispatch.objectExchange, 'runStorageObject');
      const runtimeEffects = createWorkerEnvironmentRuntimeEffects(dispatch);
      const fixture = await createFixture({ purgeStorage: runtimeEffects.purgeStorage });
      if (mode === 'held')
        // Model the producer's exact pre-enqueue refusal, not missing physical readiness.
        // Its active pending-operation guard is witnessed with the real dispatcher in Worker governance.
        effect.mockImplementationOnce(async (request) => {
          if (!('objectId' in request) || typeof request.objectId !== 'string')
            throw new Error('Purge fixture requires the original fixed-effect request.');
          throw new NanoHostEffectNotEnqueuedError('storage.purge', request.objectId);
        });
      if (mode === 'lost') effect.mockRejectedValueOnce(new Error('Original outcome unavailable.'));
      if (mode === 'partial')
        effect.mockResolvedValueOnce({ state: 'unknown', storageRef: fixture.binding.storageRef });
      if (mode === 'foreign refusal')
        effect.mockRejectedValueOnce(
          new NanoHostEffectNotEnqueuedError('storage.purge', 'a'.repeat(64))
        );
      const input = {
        confirmation: `purge-worker-environment:${fixture.binding.storageRef}:${fixture.binding.revision}`,
        expectedRevision: fixture.binding.revision,
        requestId: '00000000-0000-4000-8000-000000000001',
        storageRef: fixture.binding.storageRef,
      };
      const context = { actor: fixture.actor, workspaceId: fixture.workspaceId };

      const first = await fixture.operations.purge(context, input);
      expect(first).toMatchObject({
        outcome,
        environment: { state: 'purge-pending', revision: input.expectedRevision + 1 },
        storageRef: input.storageRef,
        requestId: input.requestId,
      });
      expect(await readAdmittedStorageBinding(fixture.coreDb, input.storageRef)).toMatchObject({
        state: 'purge-pending',
        revision: input.expectedRevision + 1,
        purgedAt: null,
      });
      await expect(fixture.operations.purge(context, input)).resolves.toEqual(first);
      expect(effect).toHaveBeenCalledTimes(1);
    }
  );

  it('does not repeat the host purge when its committed native settlement reply is lost', async () => {
    let purgeCalls = 0;
    const fixture = await createFixture({
      purgeStorage: async ({ binding }) => {
        purgeCalls += 1;
        return { state: 'purged', storageRef: binding.storageRef };
      },
    });
    const input = {
      confirmation: `purge-worker-environment:${fixture.binding.storageRef}:${fixture.binding.revision}`,
      expectedRevision: fixture.binding.revision,
      requestId: '00000000-0000-4000-8000-000000000004',
      storageRef: fixture.binding.storageRef,
    } as const;
    const context = { actor: fixture.actor, workspaceId: fixture.workspaceId };
    const emit = Worker.prototype.emit;
    let termination: Promise<number> | undefined;
    const replies = vi.spyOn(Worker.prototype, 'emit').mockImplementation(function (
      this: Worker,
      event: string | symbol,
      ...args: unknown[]
    ) {
      const reply: unknown = controlWorkerReply(args[0]);
      if (
        termination === undefined &&
        event === 'message' &&
        typeof reply === 'object' &&
        reply !== null &&
        'operation' in reply &&
        reply.operation === 'nanohost-owner' &&
        'status' in reply &&
        reply.status === 'ok' &&
        'result' in reply &&
        typeof reply.result === 'object' &&
        reply.result !== null &&
        'kind' in reply.result &&
        reply.result.kind === 'worker-storage-binding' &&
        'value' in reply.result &&
        typeof reply.result.value === 'object' &&
        reply.result.value !== null &&
        'state' in reply.result.value &&
        reply.result.value.state === 'purged'
      ) {
        termination = this.terminate();
        return true;
      }
      return emit.call(this, event, ...args);
    });

    try {
      await expect(fixture.operations.purge(context, input)).rejects.toMatchObject({
        commit: 'unknown',
        name: ControlStoreWorkerError.name,
      });
      expect(termination).toBeDefined();
      await termination;
    } finally {
      replies.mockRestore();
    }
    // The unknown commit fails that admitted owner generation. Restart it to read the committed row.
    await shutdownControlStoreWorkerClient();
    await openAdmittedTestNanoHost(fixture.coreDb);
    expect(await readAdmittedStorageBinding(fixture.coreDb, input.storageRef)).toMatchObject({
      state: 'purged',
    });
    expect(purgeCalls).toBe(1);

    await shutdownControlStoreWorkerClient();
    await expect(fixture.operations.purge(context, input)).rejects.toBeDefined();
    expect(purgeCalls).toBe(1);
  });

  it('S4P W5 — HP28 keeps available storage Deleting, commits V7 on absence and replays the prior receipt without touching its sibling', async () => {
    let inspectOutcome: 'available' | 'missing' | 'unknown' = 'available';
    let inspectCalls = 0;
    let purgeCalls = 0;
    const fixture = await createFixture({
      inspectStorage: async ({ binding }) => {
        inspectCalls += 1;
        return {
          attachment: null,
          capacity: { availableBytes: 512, totalBytes: 1024 },
          layoutDigest: binding.layoutDigest,
          scopeDigest: binding.scopeDigest,
          state: inspectOutcome,
          storageRef: binding.storageRef,
          targets: binding.targets.map((target) => ({
            initialized: target.initialized,
            target: target.target,
            volumeRef: target.volumeRef,
          })),
        };
      },
      purgeStorage: async () => {
        purgeCalls += 1;
        throw new Error('Pending inspection recovery must never redispatch purgeStorage.');
      },
    });
    const siblingLaunchId = testEntityId('launch', 'session_sibling_hp28');
    const { siblingReserved, targetId: siblingTargetId } = await withAttachmentOwner(
      fixture.coreDb,
      { workspaceId: fixture.workspaceId, threadId: fixture.threadId, launchId: siblingLaunchId },
      async ({ owner, authorizeContributors }) => {
        const reserved = await createAndReserveWorkerStorageAttachment(
          fixture.coreDb,
          {
            ...testVolumeAllocation(owner.target.physicalEpoch, NOW, 'sandbox-binding-sibling'),
            launchId: siblingLaunchId,
            authorizeContributors,
            deploymentId: 'deployment_1',
            layout: LAYOUT,
            now: NOW,
            purpose: 'work',
            responsibleUserId: 'usr_00000000-0000-7000-8000-000000000001',
            runtimeTargetId: 'target_1',
            threadId: fixture.threadId,
            workspaceId: fixture.workspaceId,
          },
          owner
        );
        await activateWorkerStorageAttachment(
          fixture.coreDb,
          {
            attachmentGeneration: reserved.attachmentGeneration,
            expectedRevision: reserved.revision,
            sandboxBindingRef: 'sandbox-binding-sibling',
            storageRef: reserved.storageRef,
            targets: reserved.targets.map((target) => ({ ...target, initialized: true })),
          },
          owner
        );
        return { siblingReserved: reserved, targetId: owner.target.targetId };
      }
    );
    const nativeOwner = currentAdmittedTestNanoHostOwner(fixture.coreDb)!;
    const siblingBefore = await releaseFixtureStorageToIdle(
      fixture.coreDb,
      nativeOwner.releaseIdleSandboxStorage,
      {
        attachmentGeneration: siblingReserved.attachmentGeneration,
        expectedRevision: siblingReserved.revision + 1,
        sandboxBindingRef: 'sandbox-binding-sibling',
        storageRef: siblingReserved.storageRef,
        targetId: siblingTargetId,
      }
    );

    const decisions = admittedWorkerStoragePurgeDecisions(fixture.coreDb, nativeOwner);
    const context = { actor: fixture.actor, workspaceId: fixture.workspaceId };

    // Presence proves retention, not a transition out of Deleting.
    const pendingAvailable = await decisions.markPending({
      authorizePurge: () => true,
      expectedRevision: fixture.binding.revision,
      hasSurvivingReferences: () => false,
      storageRef: fixture.binding.storageRef,
    });
    inspectOutcome = 'available';
    const availableRequest = {
      confirmation: `purge-worker-environment:${pendingAvailable.storageRef}:${pendingAvailable.revision}`,
      expectedRevision: pendingAvailable.revision,
      requestId: '00000000-0000-4000-8000-000000000501',
      storageRef: pendingAvailable.storageRef,
    };
    const availableResult = await fixture.operations.purge(context, availableRequest);
    expect(availableResult).toMatchObject({
      outcome: 'retained',
      environment: { state: 'purge-pending', revision: pendingAvailable.revision },
    });
    expect(await readAdmittedStorageBinding(fixture.coreDb, fixture.binding.storageRef)).toEqual(
      pendingAvailable
    );

    // A fresh request inspects the same Deleting volume; proof of absence commits V7.
    const pendingMissing = pendingAvailable;
    inspectOutcome = 'missing';
    const missingResult = await fixture.operations.purge(context, {
      confirmation: `purge-worker-environment:${pendingMissing.storageRef}:${pendingMissing.revision}`,
      expectedRevision: pendingMissing.revision,
      requestId: '00000000-0000-4000-8000-000000000502',
      storageRef: pendingMissing.storageRef,
    });
    expect(missingResult).toMatchObject({ outcome: 'purged', environment: null });
    expect(
      await readAdmittedStorageBinding(fixture.coreDb, fixture.binding.storageRef)
    ).toMatchObject({
      state: 'purged',
      revision: pendingMissing.revision + 1,
      purgedAt: expect.any(String),
    });

    // The original response is independent of the later terminal state.
    await expect(fixture.operations.purge(context, availableRequest)).resolves.toEqual(
      availableResult
    );
    expect(inspectCalls).toBe(2);
    expect(purgeCalls).toBe(0);
    expect(await readAdmittedStorageBinding(fixture.coreDb, siblingBefore.storageRef)).toEqual(
      siblingBefore
    );
  });

  it('keeps an uncertain purge Deleting and does not redispatch the same request', async () => {
    let purgeCalls = 0;
    const fixture = await createFixture({
      purgeStorage: async () => {
        purgeCalls += 1;
        throw new Error('Transport result is unknown.');
      },
    });
    const input = {
      confirmation: `purge-worker-environment:${fixture.binding.storageRef}:${fixture.binding.revision}`,
      expectedRevision: fixture.binding.revision,
      requestId: '00000000-0000-4000-8000-000000000002',
      storageRef: fixture.binding.storageRef,
    } as const;
    const context = { actor: fixture.actor, workspaceId: fixture.workspaceId };

    const first = await fixture.operations.purge(context, input);
    const replayed = await fixture.operations.purge(context, input);

    expect(first).toMatchObject({
      outcome: 'unknown',
      environment: { state: 'purge-pending', revision: input.expectedRevision + 1 },
    });
    expect(replayed).toEqual(first);
    expect(purgeCalls).toBe(1);
  });

  it('rechecks every source audience before replaying an uncertain purge result', async () => {
    let purgeCalls = 0;
    const fixture = await createFixture({
      purgeStorage: async () => {
        purgeCalls += 1;
        throw new Error('Transport result is unknown.');
      },
    });
    const input = {
      confirmation: `purge-worker-environment:${fixture.binding.storageRef}:${fixture.binding.revision}`,
      expectedRevision: fixture.binding.revision,
      requestId: '00000000-0000-4000-8000-000000000003',
      storageRef: fixture.binding.storageRef,
    } as const;
    const context = { actor: fixture.actor, workspaceId: fixture.workspaceId };

    await fixture.operations.purge(context, input);
    await mutateAdmittedTestNanoHost(fixture.coreDb, (sqlite) =>
      sqlite
        .prepare(
          `UPDATE worker_storage_contributors
         SET responsible_user_id = 'usr_00000000-0000-73d4-904a-d4c4b905df7c'
         WHERE storage_ref = ?`
        )
        .run(fixture.binding.storageRef)
    );

    await expect(fixture.operations.purge(context, input)).rejects.toMatchObject({
      code: 'not_found',
    });
    expect(purgeCalls).toBe(1);
  });
});

const hp28PurgeProducer = String.raw`
import { readFileSync } from 'node:fs';
import { workerEnvironmentPurgeConfirmation } from '@openkit/app-api-schemas';
import { Hono } from 'hono';
import { FsStore } from './src/lib/store.ts';
import { registerOperationJsonRoutes } from './src/operation-json-routes.ts';
import { openCoreDb } from './src/storage/db.ts';
import { openAdmittedTestNanoHost } from './src/test-support/admitted-nanohost.ts';
import { operationRequest } from './src/test-support/operation-request.ts';
import {
  admittedWorkerStoragePurgeDecisions,
  createWorkerEnvironmentOperations,
} from './src/worker-environments/worker-environment-operations.ts';

const { cut, dataRoot, actor, workspaceId, storageRef, expectedRevision, requestId, expireDelete } =
  JSON.parse(readFileSync(0, 'utf8'));
const coreDb = openCoreDb(dataRoot);
const store = new FsStore({ dataRoot });
const nanoHost = await openAdmittedTestNanoHost(coreDb);
const nativeOwner = nanoHost.value.owner;
const baseDecisions = admittedWorkerStoragePurgeDecisions(coreDb, nativeOwner);
const dispatched = [];

const stop = async (boundary, extra = {}) => {
  await new Promise((resolve) =>
    process.stdout.write(JSON.stringify({ boundary, dispatched, ...extra }) + '\n', resolve)
  );
  process.exit(23);
};

const operations = createWorkerEnvironmentOperations({
  coreDb,
  store,
  purgeDecisions: {
    markPending: async (input) => {
      if (cut === 'before-reservation') await stop(cut);
      const pending = await baseDecisions.markPending({
        ...input,
        ...(expireDelete ? { deleteDeadlineAt: new Date(Date.now() + 1).toISOString() } : {}),
      });
      if (cut === 'after-reservation-before-send') {
        await stop(cut, { pendingRevision: pending.revision, pendingState: pending.state });
      }
      return pending;
    },
    settle: async (input) => {
      if (cut === 'after-purge-reply-before-settle') {
        await stop(cut, { pendingRevision: input.expectedRevision, outcome: input.outcome });
      }
      return baseDecisions.settle(input);
    },
  },
  runtimeEffects: {
    inspectImage: async () => {
      throw new Error('Unexpected inspectImage');
    },
    prepareImage: async () => {
      throw new Error('Unexpected prepareImage');
    },
    inspectStorage: async () => {
      dispatched.push('storage.inspect');
      throw new Error('Unexpected inspectStorage during initial idle purge');
    },
    purgeStorage: async ({ authorize, binding }) => {
      if (!(await authorize())) throw new Error('Unauthorized purgeStorage');
      dispatched.push('storage.purge');
      return { state: 'purged', storageRef: binding.storageRef };
    },
  },
});

const app = new Hono();
app.use('*', async (context, next) => {
  context.set('actor', actor);
  await next();
});
registerOperationJsonRoutes({
  app,
  coreDb,
  store,
  requestStore: () => store,
  workerEnvironmentServices: { operations },
});

const [path, init] = operationRequest(
  'worker-environment.purge',
  { workspaceId },
  {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      storageRef,
      expectedRevision,
      requestId,
      confirmation: workerEnvironmentPurgeConfirmation({ storageRef, expectedRevision }),
    }),
  }
);
await app.request(new Request(new URL(path, 'http://localhost'), init));
throw new Error('Producer finished without hitting cut ' + cut);
`;

type Hp28ProducerCut =
  | 'before-reservation'
  | 'after-reservation-before-send'
  | 'after-purge-reply-before-settle';

/** Reopens a stopped HP28 root and mounts the public worker-environment JSON routes over real Native writers. */
async function reopenPublicWorkerEnvironmentApp(
  dataRoot: string,
  actor: Actor,
  options: {
    onEffect?: (request: {
      kind: 'storage.inspect' | 'storage.purge';
      input: { attachmentGeneration: number; storageRef: string };
      requestId?: string;
    }) => Promise<unknown> | unknown;
    purgeDecisions?: NonNullable<
      Parameters<typeof createWorkerEnvironmentOperations>[0]['purgeDecisions']
    >;
    readNanoHost?: Parameters<typeof createWorkerEnvironmentOperations>[0]['readNanoHost'];
  } = {}
) {
  const coreDb = openCoreDb(dataRoot);
  openDbs.push(coreDb);
  const store = new FsStore({ dataRoot });
  const nanoHost = await openAdmittedTestNanoHost(coreDb);
  const nativeOwner = nanoHost.value.owner;
  const dispatch = createProductionNanoHostSessionDispatch({
    sessionAuthority: createNanoHostTransportSessionAuthority(),
  });
  const effectCalls: Array<{
    kind: string;
    attachmentGeneration: number;
    storageRef: string;
    requestId: string;
  }> = [];
  if (!dispatch.objectExchange) throw new Error('Purge fixture requires the object exchange.');
  vi.spyOn(dispatch.objectExchange, 'runStorageObject').mockImplementation(async (raw) => {
    const objectCall = raw as {
      beforeDelivery?: () =>
        | undefined
        | (() => void | Promise<void>)
        | Promise<undefined | (() => void | Promise<void>)>;
      spec: { attachmentGeneration: number; storageRef: string };
      operation: 'storage.inspect' | 'storage.purge';
      objectId: string;
    };
    const request = {
      beforeDelivery: objectCall.beforeDelivery,
      input: {
        attachmentGeneration: objectCall.spec.attachmentGeneration,
        storageRef: objectCall.spec.storageRef,
      },
      kind: objectCall.operation,
      requestId: objectCall.objectId,
    };
    const recheck = await request.beforeDelivery?.();
    if (typeof recheck === 'function') {
      const checked = recheck();
      if (checked) await checked;
    }
    effectCalls.push({
      kind: request.kind,
      attachmentGeneration: request.input.attachmentGeneration,
      storageRef: request.input.storageRef,
      requestId: request.requestId,
    });
    if (!options.onEffect) {
      throw new Error(`Unexpected Host effect ${request.kind} without test handler.`);
    }
    return options.onEffect(request);
  });
  const runtimeEffects = createWorkerEnvironmentRuntimeEffects(dispatch);
  const inflightCommands = new WeakMap();
  const operations = createWorkerEnvironmentOperations({
    coreDb,
    inflightCommands,
    store,
    runtimeEffects,
    purgeDecisions:
      options.purgeDecisions ?? admittedWorkerStoragePurgeDecisions(coreDb, nativeOwner),
    ...(options.readNanoHost ? { readNanoHost: options.readNanoHost } : {}),
  });
  const app = new Hono<{ Variables: AuthVariables }>();
  app.use('*', async (context, next) => {
    context.set('actor', actor);
    await next();
  });
  registerOperationJsonRoutes({
    app,
    coreDb,
    store,
    inflightCommands,
    requestStore: () => store,
    workerEnvironmentServices: { operations },
  });
  const publicPurge = (
    workspaceId: string,
    body: {
      storageRef: string;
      expectedRevision: number;
      requestId: string;
      confirmation?: string;
    },
    overrideActor?: Actor
  ) => {
    const targetApp = overrideActor
      ? (() => {
          const alt = new Hono<{ Variables: AuthVariables }>();
          alt.use('*', async (c, next) => {
            c.set('actor', overrideActor);
            await next();
          });
          registerOperationJsonRoutes({
            app: alt,
            coreDb,
            store,
            inflightCommands,
            requestStore: () => store,
            workerEnvironmentServices: { operations },
          });
          return alt;
        })()
      : app;
    const [path, init] = operationRequest(
      'worker-environment.purge',
      { workspaceId },
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ...body,
          confirmation:
            body.confirmation ??
            workerEnvironmentPurgeConfirmation({
              storageRef: body.storageRef,
              expectedRevision: body.expectedRevision,
            }),
        }),
      }
    );
    return targetApp.request(new Request(new URL(path, 'http://localhost'), init));
  };
  return {
    coreDb,
    store,
    nativeOwner,
    operations,
    app,
    publicPurge,
    effectCalls,
    readBinding(storageRef: string) {
      return readAdmittedStorageBinding(coreDb, storageRef);
    },
  };
}

/** Runs the public purge producer in a child process and stops at the named crash boundary. */
async function runStoppedPurgeProducer(cut: Hp28ProducerCut, expireDelete = false) {
  const seed = await createFixture();
  const { dataRoot } = seed.coreDb;
  cleanupRoots.push(dataRoot);
  const retainedFile = join(dataRoot, 'retained-volume-bytes.txt');
  writeFileSync(retainedFile, 'intact-retained-volume-bytes');
  const actor = seed.actor;
  const initialBinding = seed.binding;
  const oldRequestId = randomUUID();
  initializedAttachmentRoots.clear();
  await shutdownControlStoreWorkerClient();
  seed.coreDb.sqlite.close();

  const child = spawnSync(process.execPath, ['--import', 'tsx', '-e', hp28PurgeProducer], {
    cwd: fileURLToPath(new URL('../../', import.meta.url)),
    encoding: 'utf8',
    timeout: 60_000,
    input: JSON.stringify({
      cut,
      expireDelete,
      dataRoot,
      actor,
      workspaceId: seed.workspaceId,
      storageRef: initialBinding.storageRef,
      expectedRevision: initialBinding.revision,
      requestId: oldRequestId,
    }),
  });
  expect(child.status, child.stderr).toBe(23);
  const line = child.stdout
    .trim()
    .split('\n')
    .find((entry) => entry.startsWith(`{"boundary":"${cut}",`));
  expect(line, child.stdout).toBeDefined();
  return {
    dataRoot,
    actor,
    workspaceId: seed.workspaceId,
    threadId: seed.threadId,
    initialBinding,
    oldRequestId,
    retainedFile,
    stopped: JSON.parse(line!) as {
      boundary: Hp28ProducerCut;
      dispatched: string[];
      pendingRevision?: number;
      pendingState?: string;
    },
  };
}

describe('HP28 pending Worker environment purge recovery', () => {
  it('leaves the association idle at its original revision when stopped before reservation', async () => {
    const crashed = await runStoppedPurgeProducer('before-reservation');
    expect(crashed.stopped.dispatched).toEqual([]);
    const reopened = await reopenPublicWorkerEnvironmentApp(crashed.dataRoot, crashed.actor);
    expect(reopened.effectCalls).toEqual([]);
    expect(await reopened.readBinding(crashed.initialBinding.storageRef)).toMatchObject({
      state: 'idle',
      revision: crashed.initialBinding.revision,
      purgedAt: null,
    });
  });

  it('recovers a pending purge stopped before Host take via one correlated storage.inspect, zero destructive sends, and no transition out of Deleting', async () => {
    const crashed = await runStoppedPurgeProducer('after-reservation-before-send');
    const pendingRevision = crashed.initialBinding.revision + 1;
    expect(crashed.stopped).toMatchObject({
      dispatched: [],
      pendingRevision,
      pendingState: 'purge-pending',
    });

    // Boot / reopen itself performs zero purge or inspect sends.
    const reopened = await reopenPublicWorkerEnvironmentApp(crashed.dataRoot, crashed.actor, {
      onEffect: async (request) => {
        expect(request.kind).toBe('storage.inspect');
        const current = (await reopened.readBinding(crashed.initialBinding.storageRef))!;
        return {
          storageRef: current.storageRef,
          state: 'available',
          scopeDigest: current.scopeDigest,
          layoutDigest: current.layoutDigest,
          attachment: null,
          capacity: { availableBytes: 512, totalBytes: 1024 },
          targets: current.targets.map((target) => ({
            target: target.target,
            volumeRef: target.volumeRef,
            initialized: target.initialized,
          })),
        };
      },
    });
    expect(reopened.effectCalls).toEqual([]);
    expect(await reopened.readBinding(crashed.initialBinding.storageRef)).toMatchObject({
      state: 'purge-pending',
      revision: pendingRevision,
      purgedAt: null,
    });

    // Old idle-revision payload conflicts without any Host send.
    const staleOldResponse = await reopened.publicPurge(crashed.workspaceId, {
      storageRef: crashed.initialBinding.storageRef,
      expectedRevision: crashed.initialBinding.revision,
      requestId: crashed.oldRequestId,
    });
    expect(staleOldResponse.status).toBe(409);
    expect(await staleOldResponse.json()).toMatchObject({ code: 'revision_conflict' });
    expect(reopened.effectCalls).toEqual([]);

    // An available volume proves retention but does not cancel Deleting.
    const recoveryRequestId = randomUUID();
    const response = await reopened.publicPurge(crashed.workspaceId, {
      storageRef: crashed.initialBinding.storageRef,
      expectedRevision: pendingRevision,
      requestId: recoveryRequestId,
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as PurgeWorkerEnvironmentResponse;
    expect(body).toMatchObject({
      outcome: 'retained',
      requestId: recoveryRequestId,
      storageRef: crashed.initialBinding.storageRef,
      environment: {
        storageRef: crashed.initialBinding.storageRef,
        state: 'purge-pending',
        revision: pendingRevision,
      },
    });
    expect(reopened.effectCalls).toEqual([
      expect.objectContaining({
        kind: 'storage.inspect',
        storageRef: crashed.initialBinding.storageRef,
        attachmentGeneration: crashed.initialBinding.attachmentGeneration,
      }),
    ]);
    expect(readFileSync(crashed.retainedFile, 'utf8')).toBe('intact-retained-volume-bytes');

    const settled = await reopened.readBinding(crashed.initialBinding.storageRef)!;
    expect(settled).toMatchObject({
      state: 'purge-pending',
      revision: pendingRevision,
      purgedAt: null,
    });
    expect(
      reopened.store
        .listCommandRequests()
        .filter((receipt) => receipt.requestId === recoveryRequestId)
    ).toHaveLength(1);

    // A retained Deleting association is fenced and still blocks Workspace deletion.
    await expect(
      reopened.operations.select(
        { actor: crashed.actor, workspaceId: crashed.workspaceId },
        {
          storageRef: settled.storageRef,
          expectedRevision: settled.revision,
          layoutDigest: settled.layoutDigest,
          purpose: 'work',
          threadId: crashed.threadId,
          goalId: null,
          taskId: null,
        }
      )
    ).rejects.toThrow('Worker storage is fenced.');
    expect(await readAdmittedWorkspaceStorageAbsent(reopened.coreDb, crashed.workspaceId)).toBe(
      false
    );
  }, 90_000);

  for (const { label, cut, hostInspectState } of [
    {
      label: 'surviving purging tomb marker after rename before removal',
      cut: 'after-reservation-before-send' as const,
      hostInspectState: 'unknown' as const,
    },
    {
      label: 'removed volume with lost original purge reply',
      cut: 'after-reservation-before-send' as const,
      hostInspectState: 'missing' as const,
    },
    {
      label: 'Core received purge reply and died before Native settlement',
      cut: 'after-purge-reply-before-settle' as const,
      hostInspectState: 'missing' as const,
    },
  ]) {
    it(`inspects ${label} and keeps only verified erasure out of the deletion census`, async () => {
      const crashed = await runStoppedPurgeProducer(cut);
      const pendingRevision = crashed.initialBinding.revision + 1;

      const reopened = await reopenPublicWorkerEnvironmentApp(crashed.dataRoot, crashed.actor, {
        onEffect: (request) => {
          expect(request.kind).toBe('storage.inspect');
          return {
            storageRef: crashed.initialBinding.storageRef,
            state: hostInspectState,
            scopeDigest: crashed.initialBinding.scopeDigest,
            layoutDigest: crashed.initialBinding.layoutDigest,
            attachment: null,
            capacity: { availableBytes: 512, totalBytes: 1024 },
            targets: [],
          };
        },
      });

      const recoveryRequestId = randomUUID();
      const response = await reopened.publicPurge(crashed.workspaceId, {
        storageRef: crashed.initialBinding.storageRef,
        expectedRevision: pendingRevision,
        requestId: recoveryRequestId,
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as PurgeWorkerEnvironmentResponse;
      const erased = hostInspectState === 'missing';
      expect(body).toMatchObject({
        outcome: erased ? 'purged' : 'unknown',
        requestId: recoveryRequestId,
        storageRef: crashed.initialBinding.storageRef,
        environment: erased
          ? null
          : {
              storageRef: crashed.initialBinding.storageRef,
              state: 'purge-pending',
              revision: pendingRevision,
            },
      });
      expect(reopened.effectCalls).toEqual([
        expect.objectContaining({
          kind: 'storage.inspect',
          storageRef: crashed.initialBinding.storageRef,
          attachmentGeneration: crashed.initialBinding.attachmentGeneration,
        }),
      ]);

      const settled = await reopened.readBinding(crashed.initialBinding.storageRef)!;
      expect(settled).toMatchObject({
        state: erased ? 'purged' : 'purge-pending',
        revision: erased ? pendingRevision + 1 : pendingRevision,
        purgedAt: erased ? expect.any(String) : null,
      });

      // Neither Deleted nor Deleting permits selection or a second destructive send.
      await expect(
        reopened.operations.select(
          { actor: crashed.actor, workspaceId: crashed.workspaceId },
          {
            storageRef: settled.storageRef,
            expectedRevision: settled.revision,
            layoutDigest: settled.layoutDigest,
            purpose: 'work',
            threadId: crashed.threadId,
            goalId: null,
            taskId: null,
          }
        )
      ).rejects.toThrow(erased ? 'Worker environment was not found.' : 'Worker storage is fenced.');
      const replay = await reopened.publicPurge(crashed.workspaceId, {
        storageRef: settled.storageRef,
        expectedRevision: pendingRevision,
        requestId: recoveryRequestId,
      });
      expect(replay.status).toBe(200);
      expect(await replay.json()).toEqual(body);
      expect(reopened.effectCalls).toHaveLength(1);
      const retry = await reopened.publicPurge(crashed.workspaceId, {
        storageRef: settled.storageRef,
        expectedRevision: settled.revision,
        requestId: randomUUID(),
      });
      if (erased) {
        expect(retry.status).toBe(404);
        expect(await retry.json()).toMatchObject({ code: 'not_found' });
        expect(reopened.effectCalls).toHaveLength(1);
      } else {
        expect(retry.status).toBe(200);
        expect(await retry.json()).toMatchObject({
          outcome: 'unknown',
          environment: { state: 'purge-pending', revision: pendingRevision },
        });
        expect(reopened.effectCalls.map(({ kind }) => kind)).toEqual([
          'storage.inspect',
          'storage.inspect',
        ]);
      }
      expect(await reopened.readBinding(settled.storageRef)).toEqual(settled);
      expect(await readAdmittedWorkspaceStorageAbsent(reopened.coreDb, crashed.workspaceId)).toBe(
        erased
      );
    }, 90_000);
  }

  it('claims the storageRef synchronously across live purge and concurrent pending inspectors while allowing a different ref', async () => {
    const releaseFirstPurge = Promise.withResolvers<void>();
    const enteredFirstPurge = Promise.withResolvers<void>();
    let inspectCalls = 0;
    let purgeCalls = 0;
    const fixture = await createFixture({
      inspectStorage: async ({ binding }) => {
        inspectCalls += 1;
        return {
          attachment: null,
          capacity: { availableBytes: 512, totalBytes: 1024 },
          layoutDigest: binding.layoutDigest,
          scopeDigest: binding.scopeDigest,
          state: 'available',
          storageRef: binding.storageRef,
          targets: binding.targets,
        };
      },
      purgeStorage: async ({ authorize, binding }) => {
        purgeCalls += 1;
        if (!(await authorize())) throw new Error('Unauthorized live purge.');
        if (binding.storageRef === fixture.binding.storageRef) {
          enteredFirstPurge.resolve();
          await releaseFirstPurge.promise;
        }
        return { state: 'purged', storageRef: binding.storageRef };
      },
    });
    cleanupRoots.push(fixture.coreDb.dataRoot);

    // Create a second independent idle binding in the same Workspace.
    const secondLaunchId = testEntityId('launch', 'session_hp28_second');
    const { secondAttached, targetId: secondTargetId } = await withAttachmentOwner(
      fixture.coreDb,
      {
        workspaceId: fixture.workspaceId,
        threadId: fixture.threadId,
        launchId: secondLaunchId,
        responsibleUserId: fixture.actor.userId,
      },
      async ({ owner, authorizeContributors }) => {
        const secondReserved = await createAndReserveWorkerStorageAttachment(
          fixture.coreDb,
          {
            ...testVolumeAllocation(owner.target.physicalEpoch, NOW, 'sandbox_hp28_second'),
            launchId: secondLaunchId,
            authorizeContributors,
            deploymentId: 'deployment_1',
            layout: LAYOUT,
            now: NOW,
            purpose: 'work',
            responsibleUserId: fixture.actor.userId,
            runtimeTargetId: 'target_1',
            threadId: fixture.threadId,
            workspaceId: fixture.workspaceId,
          },
          owner
        );
        const activated = await activateWorkerStorageAttachment(
          fixture.coreDb,
          {
            attachmentGeneration: secondReserved.attachmentGeneration,
            expectedRevision: secondReserved.revision,
            sandboxBindingRef: 'sandbox_hp28_second',
            storageRef: secondReserved.storageRef,
            targets: secondReserved.targets.map((target) => ({ ...target, initialized: true })),
          },
          owner
        );
        return { secondAttached: activated, targetId: owner.target.targetId };
      }
    );
    const nativeOwner = currentAdmittedTestNanoHostOwner(fixture.coreDb)!;
    const secondIdle = await releaseFixtureStorageToIdle(
      fixture.coreDb,
      nativeOwner.releaseIdleSandboxStorage,
      {
        attachmentGeneration: secondAttached.attachmentGeneration,
        expectedRevision: secondAttached.revision,
        sandboxBindingRef: 'sandbox_hp28_second',
        storageRef: secondAttached.storageRef,
        targetId: secondTargetId,
      }
    );

    const context = { actor: fixture.actor, workspaceId: fixture.workspaceId };
    const livePurge = fixture.operations.purge(context, {
      storageRef: fixture.binding.storageRef,
      expectedRevision: fixture.binding.revision,
      requestId: randomUUID(),
      confirmation: workerEnvironmentPurgeConfirmation(fixture.binding),
    });
    await enteredFirstPurge.promise;

    const visiblePending = (await readAdmittedStorageBinding(
      fixture.coreDb,
      fixture.binding.storageRef
    ))!;
    expect(visiblePending.state).toBe('purge-pending');

    // A second key at the visible pending revision while the first producer is live gets candidate_conflict with zero I/O.
    await expect(
      fixture.operations.purge(context, {
        storageRef: fixture.binding.storageRef,
        expectedRevision: visiblePending.revision,
        requestId: randomUUID(),
        confirmation: workerEnvironmentPurgeConfirmation({
          storageRef: fixture.binding.storageRef,
          expectedRevision: visiblePending.revision,
        }),
      })
    ).rejects.toMatchObject({ code: 'candidate_conflict' });
    expect(inspectCalls).toBe(0);
    expect(purgeCalls).toBe(1);

    // A different storageRef is independent and succeeds while the first ref is held.
    await expect(
      fixture.operations.purge(context, {
        storageRef: secondIdle.storageRef,
        expectedRevision: secondIdle.revision,
        requestId: randomUUID(),
        confirmation: workerEnvironmentPurgeConfirmation(secondIdle),
      })
    ).resolves.toMatchObject({ outcome: 'purged', storageRef: secondIdle.storageRef });
    expect(purgeCalls).toBe(2);

    releaseFirstPurge.resolve();
    await expect(livePurge).resolves.toMatchObject({
      outcome: 'purged',
      storageRef: fixture.binding.storageRef,
    });
  });

  it('serializes two concurrent pending recovery inspectors, collapses same-key replay, and preserves pending on authority loss, surviving work, or ledger read failure', async () => {
    const crashed = await runStoppedPurgeProducer('after-reservation-before-send');
    const pendingRevision = crashed.initialBinding.revision + 1;
    let enteredInspect = Promise.withResolvers<void>();
    let releaseInspect = Promise.withResolvers<void>();

    const reopened = await reopenPublicWorkerEnvironmentApp(crashed.dataRoot, crashed.actor, {
      onEffect: async (request) => {
        expect(request.kind).toBe('storage.inspect');
        enteredInspect.resolve();
        await releaseInspect.promise;
        const current = (await reopened.readBinding(crashed.initialBinding.storageRef))!;
        return {
          storageRef: current.storageRef,
          state: 'available',
          scopeDigest: current.scopeDigest,
          layoutDigest: current.layoutDigest,
          attachment: null,
          capacity: { availableBytes: 512, totalBytes: 1024 },
          targets: current.targets.map((target) => ({
            target: target.target,
            volumeRef: target.volumeRef,
            initialized: target.initialized,
          })),
        };
      },
    });

    const waitForInspectStart = async (flight: Promise<Response>) => {
      const marker = await Promise.race([
        enteredInspect.promise.then(() => 'entered' as const),
        flight.then(async (res) => `refused:${res.status}:${await res.clone().text()}` as const),
      ]);
      expect(marker).toBe('entered');
    };

    // 1. Authority revoked during pending inspection delivery must NOT be caught as Host unknown; pending stays intact.
    const authLossKey = randomUUID();
    const authLossFlight = reopened.publicPurge(crashed.workspaceId, {
      storageRef: crashed.initialBinding.storageRef,
      expectedRevision: pendingRevision,
      requestId: authLossKey,
    });
    await waitForInspectStart(authLossFlight);
    reopened.coreDb.sqlite
      .prepare(
        "UPDATE openkit_access_tokens SET status = 'revoked', revoked_at = ? WHERE token_id = ?"
      )
      .run(NOW, 'token_admin_local');
    releaseInspect.resolve();
    const authLossResponse = await authLossFlight;
    expect([403, 404]).toContain(authLossResponse.status);
    expect(await reopened.readBinding(crashed.initialBinding.storageRef)).toMatchObject({
      state: 'purge-pending',
      revision: pendingRevision,
      purgedAt: null,
    });
    reopened.coreDb.sqlite
      .prepare(
        "UPDATE openkit_access_tokens SET status = 'active', revoked_at = NULL WHERE token_id = ?"
      )
      .run('token_admin_local');

    // 2. Surviving scheduler work appearing during pending inspection refuses with purge_blocked and preserves pending.
    enteredInspect = Promise.withResolvers<void>();
    releaseInspect = Promise.withResolvers<void>();
    const workAppearsFlight = reopened.publicPurge(crashed.workspaceId, {
      storageRef: crashed.initialBinding.storageRef,
      expectedRevision: pendingRevision,
      requestId: randomUUID(),
    });
    await waitForInspectStart(workAppearsFlight);
    createSchedulerAdmissionEntry(reopened.coreDb, {
      backendId: 'nanohost',
      queueEntryId: 'hp28-appearing-work',
      requestedAgentId: 'agent-codex',
      threadId: crashed.threadId,
      triggerActor: { kind: 'user', id: crashed.actor.userId },
      turnId: testEntityId('tu', 'turn-hp28-appearing-work'),
      inputRef: schedulerFixtureInput(
        crashed.workspaceId,
        testEntityId('tu', 'turn-hp28-appearing-work'),
        'Work appearing during pending inspect.'
      ),
      workerStorageChoice: {
        expectedRevision: crashed.initialBinding.revision,
        goalId: null,
        kind: 'selected',
        purpose: 'work',
        storageRef: crashed.initialBinding.storageRef,
        taskId: null,
      },
      workspaceId: crashed.workspaceId,
    });
    releaseInspect.resolve();
    const workBlockedResponse = await workAppearsFlight;
    expect(workBlockedResponse.status).toBe(409);
    expect(await workBlockedResponse.json()).toMatchObject({ code: 'purge_blocked' });
    expect(await reopened.readBinding(crashed.initialBinding.storageRef)).toMatchObject({
      state: 'purge-pending',
      revision: pendingRevision,
    });
    reopened.coreDb.sqlite
      .prepare(
        "DELETE FROM scheduler_admission_entries WHERE queue_entry_id = 'hp28-appearing-work'"
      )
      .run();

    // 3. Decisive-ledger read failure returns 503 unavailable and preserves purge-pending rather than settling unknown.
    const brokenApp = await reopenPublicWorkerEnvironmentApp(crashed.dataRoot, crashed.actor, {
      readNanoHost: async (
        queryName: 'nanohost.environment-list' | 'nanohost.environment-selection'
      ) => {
        void queryName;
        return {
          state: 'unavailable' as const,
          owner: 'nanohost' as const,
          reason: 'recovery-required' as const,
        };
      },
    });
    const brokenResponse = await brokenApp.publicPurge(crashed.workspaceId, {
      storageRef: crashed.initialBinding.storageRef,
      expectedRevision: pendingRevision,
      requestId: randomUUID(),
    });
    expect(brokenResponse.status).toBe(503);
    expect(await brokenResponse.json()).toMatchObject({ code: 'unavailable' });
    expect(await reopened.readBinding(crashed.initialBinding.storageRef)).toMatchObject({
      state: 'purge-pending',
      revision: pendingRevision,
    });

    // 4. Two concurrent pending inspectors: same-key collapses; different-key refuses with candidate_conflict and zero extra I/O.
    enteredInspect = Promise.withResolvers<void>();
    releaseInspect = Promise.withResolvers<void>();
    const inspectCountBefore = reopened.effectCalls.length;
    const winnerKey = randomUUID();
    const first = reopened.publicPurge(crashed.workspaceId, {
      storageRef: crashed.initialBinding.storageRef,
      expectedRevision: pendingRevision,
      requestId: winnerKey,
    });
    await waitForInspectStart(first);
    const sameKey = reopened.publicPurge(crashed.workspaceId, {
      storageRef: crashed.initialBinding.storageRef,
      expectedRevision: pendingRevision,
      requestId: winnerKey,
    });
    const competingKey = await reopened.publicPurge(crashed.workspaceId, {
      storageRef: crashed.initialBinding.storageRef,
      expectedRevision: pendingRevision,
      requestId: randomUUID(),
    });
    expect(competingKey.status).toBe(409);
    expect(await competingKey.json()).toMatchObject({ code: 'candidate_conflict' });
    expect(reopened.effectCalls.length).toBe(inspectCountBefore + 1);

    releaseInspect.resolve();
    const [firstDone, sameKeyDone] = await Promise.all([first, sameKey]);
    expect(firstDone.status).toBe(200);
    expect(sameKeyDone.status).toBe(200);
    const firstBody = await firstDone.json();
    expect(firstBody).toMatchObject({
      outcome: 'retained',
      environment: { state: 'purge-pending', revision: pendingRevision },
    });
    expect(await sameKeyDone.json()).toEqual(firstBody);
    expect(reopened.effectCalls.length).toBe(inspectCountBefore + 1);
    expect(await reopened.readBinding(crashed.initialBinding.storageRef)).toMatchObject({
      state: 'purge-pending',
      revision: pendingRevision,
      purgedAt: null,
    });
  }, 90_000);

  for (const defect of [
    'wrong-generation',
    'wrong-scope',
    'wrong-layout',
    'still-attached',
    'omitted-inactive-target',
    'duplicate-target-pairs',
  ] as const) {
    it(`rejects false retention on pending purge recovery for ${defect} without retiring the Deleting volume`, async () => {
      const fixture = await createFixture();
      cleanupRoots.push(fixture.coreDb.dataRoot);
      const nativeOwner = currentAdmittedTestNanoHostOwner(fixture.coreDb)!;

      // Narrow the layout in generation 2 so `/sandbox` is an authentic inactive retained target (`active: false, initialized: true`).
      const narrowedLayout: WorkerStorageLayout = {
        ...LAYOUT,
        targets: [{ target: '/workspace' }],
      };
      const defectLaunchId = testEntityId('launch', `session_hp28_${defect}`);
      const { attached2, targetId: defectTargetId } = await withAttachmentOwner(
        fixture.coreDb,
        {
          workspaceId: fixture.workspaceId,
          threadId: fixture.threadId,
          launchId: defectLaunchId,
          responsibleUserId: fixture.actor.userId,
        },
        async ({ owner, authorizeContributors }) => {
          const reserved2 = await reserveWorkerStorageAttachment(
            fixture.coreDb,
            {
              ...testVolumeAllocation(owner.target.physicalEpoch, NOW, `sandbox_hp28_${defect}`),
              launchId: defectLaunchId,
              authorizeContributors,
              expectedRevision: fixture.binding.revision,
              layout: narrowedLayout,
              now: NOW,
              purpose: 'work',
              responsibleUserId: fixture.actor.userId,
              runtimeTargetId: 'target_1',
              storageRef: fixture.binding.storageRef,
              threadId: fixture.threadId,
              workspaceId: fixture.workspaceId,
            },
            owner
          );
          const activated = await activateWorkerStorageAttachment(
            fixture.coreDb,
            {
              attachmentGeneration: reserved2.attachmentGeneration,
              expectedRevision: reserved2.revision,
              sandboxBindingRef: `sandbox_hp28_${defect}`,
              storageRef: reserved2.storageRef,
              targets: reserved2.targets
                .filter((target) => target.active)
                .map((target) => ({ ...target, initialized: true })),
            },
            owner
          );
          return { attached2: activated, targetId: owner.target.targetId };
        }
      );
      const idleWithInactive = await releaseFixtureStorageToIdle(
        fixture.coreDb,
        nativeOwner.releaseIdleSandboxStorage,
        {
          attachmentGeneration: attached2.attachmentGeneration,
          expectedRevision: attached2.revision,
          sandboxBindingRef: `sandbox_hp28_${defect}`,
          storageRef: attached2.storageRef,
          targetId: defectTargetId,
        }
      );
      expect(idleWithInactive.targets).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ target: '/workspace', active: true, initialized: true }),
          expect.objectContaining({ target: '/sandbox', active: false, initialized: true }),
        ])
      );

      const decisions = admittedWorkerStoragePurgeDecisions(fixture.coreDb, nativeOwner);
      const pending = await decisions.markPending({
        authorizePurge: () => true,
        expectedRevision: idleWithInactive.revision,
        hasSurvivingReferences: () => false,
        storageRef: idleWithInactive.storageRef,
      });

      initializedAttachmentRoots.clear();
      await shutdownControlStoreWorkerClient();
      fixture.coreDb.sqlite.close();

      const actor = fixture.actor;
      const reopened = await reopenPublicWorkerEnvironmentApp(fixture.coreDb.dataRoot, actor, {
        onEffect: (request) => {
          expect(request.kind).toBe('storage.inspect');
          const baseTargets = pending.targets.map((target) => ({
            target: target.target,
            volumeRef: target.volumeRef,
            initialized: target.initialized,
          }));
          if (defect === 'wrong-generation') {
            return {
              storageRef: pending.storageRef,
              state: 'conflicted',
              scopeDigest: pending.scopeDigest,
              layoutDigest: pending.layoutDigest,
              attachment: { generation: pending.attachmentGeneration + 1 },
              capacity: { availableBytes: 512, totalBytes: 1024 },
              targets: baseTargets,
            };
          }
          return {
            storageRef: pending.storageRef,
            state: defect === 'still-attached' ? 'attached' : 'available',
            scopeDigest:
              defect === 'wrong-scope' ? `sha256:${'f'.repeat(64)}` : pending.scopeDigest,
            layoutDigest:
              defect === 'wrong-layout' ? `sha256:${'e'.repeat(64)}` : pending.layoutDigest,
            attachment:
              defect === 'still-attached' ? { generation: pending.attachmentGeneration } : null,
            capacity: { availableBytes: 512, totalBytes: 1024 },
            targets:
              defect === 'omitted-inactive-target'
                ? baseTargets.filter((target) => target.target === '/workspace')
                : defect === 'duplicate-target-pairs'
                  ? [...baseTargets, baseTargets[0]!]
                  : baseTargets,
          };
        },
      });

      const response = await reopened.publicPurge(fixture.workspaceId, {
        storageRef: pending.storageRef,
        expectedRevision: pending.revision,
        requestId: randomUUID(),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        outcome: 'unknown',
        storageRef: pending.storageRef,
        environment: { state: 'purge-pending', revision: pending.revision },
      });
      expect(await reopened.readBinding(pending.storageRef)).toMatchObject({
        state: 'purge-pending',
        revision: pending.revision,
        purgedAt: null,
      });
    });
  }

  it('handles V8 partial commits: inspect-before-CAS and CAS-before-receipt across reopen', async () => {
    const crashed = await runStoppedPurgeProducer('after-reservation-before-send', true);
    const pendingRevision = crashed.initialBinding.revision + 1;

    // Cut A: inspection returned before CAS committed -> pending remains inspectable at pendingRevision.
    const firstBoot = await reopenPublicWorkerEnvironmentApp(crashed.dataRoot, crashed.actor, {
      onEffect: async () => {
        const current = (await firstBoot.readBinding(crashed.initialBinding.storageRef))!;
        return {
          storageRef: current.storageRef,
          state: 'available',
          scopeDigest: current.scopeDigest,
          layoutDigest: current.layoutDigest,
          attachment: null,
          capacity: { availableBytes: 512, totalBytes: 1024 },
          targets: current.targets.map((target) => ({
            target: target.target,
            volumeRef: target.volumeRef,
            initialized: target.initialized,
          })),
        };
      },
      purgeDecisions: {
        markPending: () => {
          throw new Error('Pending recovery must not call markPending.');
        },
        settle: async () => {
          throw new ControlStoreWorkerError('unavailable', 'not-committed');
        },
      },
    });
    const expired = await firstBoot.readBinding(crashed.initialBinding.storageRef)!;
    expect(Date.parse(expired.deleteDeadlineAt!)).toBeLessThanOrEqual(Date.now());
    const abortedBeforeCas = await firstBoot.publicPurge(crashed.workspaceId, {
      storageRef: crashed.initialBinding.storageRef,
      expectedRevision: pendingRevision,
      requestId: randomUUID(),
    });
    expect(abortedBeforeCas.status).toBeGreaterThanOrEqual(500);
    expect(firstBoot.effectCalls).toHaveLength(1);
    expect(await firstBoot.readBinding(crashed.initialBinding.storageRef)).toMatchObject({
      state: 'purge-pending',
      revision: pendingRevision,
    });

    await shutdownControlStoreWorkerClient();
    firstBoot.coreDb.sqlite.close();

    // Cut B: CAS committed before receipt -> new state is visible, missing-receipt stale input conflicts without repeating settlement.
    const secondBoot = await reopenPublicWorkerEnvironmentApp(crashed.dataRoot, crashed.actor, {
      onEffect: async () => {
        const current = (await secondBoot.readBinding(crashed.initialBinding.storageRef))!;
        return {
          storageRef: current.storageRef,
          state: 'available',
          scopeDigest: current.scopeDigest,
          layoutDigest: current.layoutDigest,
          attachment: null,
          capacity: { availableBytes: 512, totalBytes: 1024 },
          targets: current.targets.map((target) => ({
            target: target.target,
            volumeRef: target.volumeRef,
            initialized: target.initialized,
          })),
        };
      },
    });
    const publishReceipt = secondBoot.store.publishCommandReceipt.bind(secondBoot.store);
    const lostReceiptRequestId = randomUUID();
    const refuseReceipt = vi
      .spyOn(secondBoot.store, 'publishCommandReceipt')
      .mockImplementationOnce(async () => {
        throw new ControlStoreWorkerError('unavailable', 'not-committed');
      });
    const casWithoutReceipt = await secondBoot.publicPurge(crashed.workspaceId, {
      storageRef: crashed.initialBinding.storageRef,
      expectedRevision: pendingRevision,
      requestId: lostReceiptRequestId,
    });
    expect(casWithoutReceipt.status).toBeGreaterThanOrEqual(500);
    refuseReceipt.mockRestore();
    void publishReceipt;
    expect(await secondBoot.readBinding(crashed.initialBinding.storageRef)).toMatchObject({
      state: 'unknown',
      revision: pendingRevision + 1,
      deleteLossReason: 'unresolved_cleanup',
      purgedAt: null,
    });

    const staleReplayWithoutReceipt = await secondBoot.publicPurge(crashed.workspaceId, {
      storageRef: crashed.initialBinding.storageRef,
      expectedRevision: pendingRevision,
      requestId: lostReceiptRequestId,
    });
    expect(staleReplayWithoutReceipt.status).toBe(409);
    expect(await staleReplayWithoutReceipt.json()).toMatchObject({ code: 'revision_conflict' });
    expect(secondBoot.effectCalls).toHaveLength(1);

    await shutdownControlStoreWorkerClient();
    secondBoot.coreDb.sqlite.close();
    const recovered = await reopenPublicWorkerEnvironmentApp(crashed.dataRoot, crashed.actor);
    const retryLost = await recovered.publicPurge(crashed.workspaceId, {
      storageRef: crashed.initialBinding.storageRef,
      expectedRevision: pendingRevision + 1,
      requestId: randomUUID(),
    });
    expect(retryLost.status).toBe(409);
    expect(await retryLost.json()).toMatchObject({ code: 'purge_blocked' });
    expect(await recovered.readBinding(crashed.initialBinding.storageRef)).toMatchObject({
      state: 'unknown',
      revision: pendingRevision + 1,
      deleteLossReason: 'unresolved_cleanup',
      purgedAt: null,
    });
    expect(recovered.effectCalls).toEqual([]);
  });

  // Cut C cannot reserve the Lost volume again: use a separately admitted Deleting volume.
  it('replays the committed V8 receipt after reply loss on a fresh volume with zero effects across reopen', async () => {
    const crashed = await runStoppedPurgeProducer('after-reservation-before-send', true);
    const secondBoot = await reopenPublicWorkerEnvironmentApp(crashed.dataRoot, crashed.actor, {
      onEffect: () => ({
        storageRef: crashed.initialBinding.storageRef,
        state: 'available',
        scopeDigest: crashed.initialBinding.scopeDigest,
        layoutDigest: crashed.initialBinding.layoutDigest,
        attachment: null,
        capacity: { availableBytes: 512, totalBytes: 1024 },
        targets: crashed.initialBinding.targets.map(({ target, volumeRef, initialized }) => ({
          target,
          volumeRef,
          initialized,
        })),
      }),
    });
    const secondPending = await secondBoot.readBinding(crashed.initialBinding.storageRef)!;
    expect(secondPending.state).toBe('purge-pending');
    expect(Date.parse(secondPending.deleteDeadlineAt!)).toBeLessThanOrEqual(Date.now());
    const completeReceiptKey = randomUUID();
    const settledResponse = await secondBoot.publicPurge(crashed.workspaceId, {
      storageRef: secondPending.storageRef,
      expectedRevision: secondPending.revision,
      requestId: completeReceiptKey,
    });
    expect(settledResponse.status).toBe(200);
    const settledBody = (await settledResponse.json()) as PurgeWorkerEnvironmentResponse;
    expect(settledBody).toMatchObject({
      outcome: 'unknown',
      environment: { state: 'unknown', revision: secondPending.revision + 1 },
    });
    expect(secondBoot.effectCalls.map(({ kind }) => kind)).toEqual(['storage.inspect']);

    await shutdownControlStoreWorkerClient();
    secondBoot.coreDb.sqlite.close();

    const thirdBoot = await reopenPublicWorkerEnvironmentApp(crashed.dataRoot, crashed.actor);
    const replayedAfterBoot = await thirdBoot.publicPurge(crashed.workspaceId, {
      storageRef: secondPending.storageRef,
      expectedRevision: secondPending.revision,
      requestId: completeReceiptKey,
    });
    expect(replayedAfterBoot.status).toBe(200);
    expect(await replayedAfterBoot.json()).toEqual(settledBody);
    expect(thirdBoot.effectCalls).toEqual([]);
    expect(await thirdBoot.readBinding(secondPending.storageRef)).toMatchObject({
      state: 'unknown',
      revision: secondPending.revision + 1,
      deleteLossReason: 'unresolved_cleanup',
      purgedAt: null,
    });
  });
});
