import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOpenKitAccessTokenRecord } from '../auth/access-token-store.js';
import type { Actor } from '../auth/identity.js';
import { createNanoHostTransportSessionAuthority } from '../auth/nanohost-transport-session.js';
import { FsStore } from '../lib/store.js';
import type { ReadDecision } from '../runtime/effect-read-decision.js';
import {
  createSchedulerExecutionAttempt,
  requireSchedulerExecutionAttempt,
} from '../runtime/execution-attempt-records.js';
import {
  createProductionNanoHostSessionDispatch,
  NanoHostEffectNotEnqueuedError,
} from '../runtime/nanohost-session-dispatch.js';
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
  getWorkerStorageBinding,
  releaseWorkerStorageAttachment,
  reserveWorkerStorageAttachment,
  type WorkerStorageBinding,
  type WorkerStorageLayout,
} from '../runtime/worker-storage-bindings.js';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import {
  ControlStoreWorkerError,
  shutdownControlStoreWorkerClient,
} from '../storage/control-store-worker-client.js';
import { type CoreDb, openCoreDb, openWorkspaceDb } from '../storage/db.js';
import { applyMigrations, applyScopedMigrations } from '../storage/migrate.js';
import {
  currentAdmittedTestNanoHostOwner,
  mutateAdmittedTestNanoHost,
  openAdmittedTestNanoHost,
  readAdmittedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import { createTestSessionActor } from '../test-support/app.js';
import { createDemoStore } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { TEST_NANOHOST_PROVIDER_READINESS } from '../test-support/nanohost-provider-readiness.js';
import { recordTestNativeRuntimeTarget } from '../test-support/native-environment.js';
import { schedulerFixtureInput } from '../test-support/scheduler-admissions.js';
import { recordWorkspaceOwnerMembership } from '../workspace-membership.js';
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
const attachmentOwners = new Map<string, AdmittedWorkerStorageAttachment>();

/**
 * Production reserves Worker storage only inside one open execution attempt on the admitted NanoHost owner.
 * The fixture keeps one such attempt per root for its setup writes.
 */
async function attachmentOwner(
  coreDb: CoreDb,
  workspaceId: string,
  threadId: string
): Promise<AdmittedWorkerStorageAttachment> {
  const existing = attachmentOwners.get(coreDb.dataRoot);
  if (existing) return existing;
  await recordTestNativeRuntimeTarget(coreDb, 'target_1', {
    deploymentId: 'deployment_1',
    identityId: 'identity_1',
    allocationAt: NOW,
    readyAt: NOW,
  });
  const { value } = await openAdmittedTestNanoHost(coreDb);
  const target = value.owner.readRuntimeTarget('target_1');
  if (target.state !== 'ready' || !target.value) throw new Error('Fixture target is unavailable.');
  const turnId = testEntityId('tu', 'turn-environment-fixture');
  const entry = createSchedulerAdmissionEntry(coreDb, {
    backendId: 'nanohost',
    queueEntryId: 'queue-environment-fixture',
    requestedAgentId: 'agent-codex',
    threadId,
    triggerActor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
    turnId,
    inputRef: schedulerFixtureInput(workspaceId, turnId, 'Prepare the Worker environment.'),
    workspaceId,
  });
  const attempt = createSchedulerExecutionAttempt(coreDb, {
    entry,
    preparationInput: { admission: entry },
  });
  const owner: AdmittedWorkerStorageAttachment = {
    attemptId: attempt.attemptId,
    target: target.value,
    read: value.owner.read,
    write: value.owner.writeStorageAttachment,
    authorizeContributor: () => true,
    placement: {
      ...TEST_NANOHOST_PROVIDER_READINESS,
      createOperationId: `create:${attempt.attemptId}`,
      createPayloadDigest: `sha256:${'a'.repeat(64)}`,
      createDeadline: '2099-01-01T00:00:00.000Z',
      providerRequestUuid: null,
      projection: {
        sandboxBindingRef: 'sandbox_binding_1',
        sandboxIntegrationBindingRef: 'sandbox_integration_1',
        sandboxCompatibilityKey: `sha256:${'b'.repeat(64)}`,
        imageDigest: `sha256:${'c'.repeat(64)}`,
        environmentClass: 'shared-worker',
        maxOpenSessions: 2,
        maxHarnesses: 2,
        maxActiveTurns: 1,
      },
    },
    isCurrentAttempt: () =>
      requireSchedulerExecutionAttempt(coreDb, attempt.attemptId).phase === 'open',
  };
  attachmentOwners.set(coreDb.dataRoot, owner);
  return owner;
}

afterEach(async () => {
  attachmentOwners.clear();
  await shutdownControlStoreWorkerClient();
  for (const coreDb of openDbs.splice(0)) coreDb.sqlite.close();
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
  const owner = await attachmentOwner(coreDb, workspace.id, thread.id);
  const reserved = await createAndReserveWorkerStorageAttachment(
    coreDb,
    {
      agentSessionId: testEntityId('as', 'session_1'),
      authorizeContributor: () => true,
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
  const attached = await activateWorkerStorageAttachment(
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
  const nativeOwner = (await openAdmittedTestNanoHost(coreDb)).value.owner;
  const binding = await releaseWorkerStorageAttachment(
    coreDb,
    {
      attachmentGeneration: attached.attachmentGeneration,
      cleanupProved: true,
      expectedRevision: attached.revision,
      sandboxBindingRef: 'sandbox_binding_1',
      storageRef: reserved.storageRef,
    },
    nativeOwner.releaseIdleSandboxStorage
  );
  const runtimeEffects: WorkerEnvironmentRuntimeEffects = {
    inspectImage: vi.fn(),
    inspectStorage: async ({ authorize, binding: current }) => {
      if (authorize().kind !== 'valid')
        throw new Error('Current administrator authority is required.');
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

/** Seeds completed generations in the admitted Native fixture, not an active or unfenced writer. */
function seedCompletedStorageHistory(fixture: Fixture, count: number): WorkerStorageBinding {
  // Reachable retained history: one visible Thread contributed once in each completed generation.
  // Seed the native rows directly instead of executing 1000 unrelated reserve/attach/release cycles.
  const expectedRevision = count * 3 + 1;
  mutateAdmittedTestNanoHost(fixture.coreDb, (sqlite) => {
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
  const binding = readAdmittedTestNanoHost(fixture.coreDb, (sqlite) =>
    getWorkerStorageBinding({ sqlite }, { storageRef: fixture.binding.storageRef })
  );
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
  fixture.coreDb.sqlite
    .prepare(
      `INSERT INTO workspace_members (
        workspace_id, user_id, status, invitation_id,
        joined_at, removed_at, revision, created_at, updated_at
      ) VALUES (?, ?, 'active', NULL, ?, NULL, 1, ?, ?)`
    )
    .run(fixture.workspaceId, testEntityId('usr', 'user_other'), NOW, NOW, NOW);
}

/** Prepares a live shared attachment so another authorized caller can contribute during inspection. */
async function prepareConcurrentContributor(fixture: Fixture): Promise<() => Promise<void>> {
  addOtherMember(fixture);
  const owner = await attachmentOwner(fixture.coreDb, fixture.workspaceId, fixture.threadId);
  const reserved = await reserveWorkerStorageAttachment(
    fixture.coreDb,
    {
      agentSessionId: testEntityId('as', 'session_status'),
      authorizeContributor: () => true,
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
  fixture.binding = await activateWorkerStorageAttachment(
    fixture.coreDb,
    {
      attachmentGeneration: reserved.attachmentGeneration,
      expectedRevision: reserved.revision,
      sandboxBindingRef: 'sandbox_binding_1',
      storageRef: reserved.storageRef,
      targets: reserved.targets,
    },
    owner
  );
  const thread = await fixture.store.createThread(fixture.workspaceId, 'Other shared work');
  return async () => {
    // This models another authorized caller's admission, not the status caller's authority.
    await admitWorkerStorageContributor(
      fixture.coreDb,
      {
        authorizeContributor: () => true,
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
  };
}

describe('Worker environment operations', () => {
  // CARRIED(t-release-min): Worker storage original placement requires qualified release proof.
  it.skipIf(process.env.OPENKIT_CARRIED_T_RELEASE_MIN !== '1')(
    'refuses purge while a queued Turn still selects the idle storage',
    async () => {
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
    }
  );
  // CARRIED(t-release-min): Worker storage original placement requires qualified release proof.
  it.skipIf(process.env.OPENKIT_CARRIED_T_RELEASE_MIN !== '1')(
    'refuses purge while an admitted pending Turn still selects the idle storage',
    async () => {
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
        { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' }
      );
      await fixture.store.updateTurn(turn.id, { status: 'pending' });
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
    }
  );
  // CARRIED(t-release-min): Worker storage original placement requires qualified release proof.
  it.skipIf(process.env.OPENKIT_CARRIED_T_RELEASE_MIN !== '1')(
    'lists and selects an exact idle environment without reserving it',
    async () => {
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
      const listed = operations.list(context, { limit: 50 });
      const selected = operations.select(context, {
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
    }
  );

  // CARRIED(t-release-min): Worker storage original placement requires qualified release proof.
  it.skipIf(process.env.OPENKIT_CARRIED_T_RELEASE_MIN !== '1')(
    'hides missing, foreign, and private-inaccessible selection targets as the same not_found',
    async () => {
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
        (await fixture.store.ensureQuickChatWorkspace('usr_00000000-0000-7000-8000-000000000001'))
          .id,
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
        expect(() =>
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
        ).toThrow(expect.objectContaining(hidden));
      }
    }
  );

  // CARRIED(t-release-min): Worker storage original placement requires qualified release proof.
  it.skipIf(process.env.OPENKIT_CARRIED_T_RELEASE_MIN !== '1')(
    'selects onto the caller visible private and shared Threads',
    async () => {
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
      ).toMatchObject({ selected: { storageRef: fixture.binding.storageRef, state: 'idle' } });
      expect(
        fixture.operations.select(context, {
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
    }
  );

  // CARRIED(t-release-min): Worker storage original placement requires qualified release proof.
  it.skipIf(process.env.OPENKIT_CARRIED_T_RELEASE_MIN !== '1')(
    'defense-in-depth: hides list and refuses host status/purge for inconsistent invisible contributor lineage',
    async () => {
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
      mutateAdmittedTestNanoHost(fixture.coreDb, (sqlite) =>
        sqlite
          .prepare('UPDATE worker_storage_contributors SET thread_id = ? WHERE storage_ref = ?')
          .run('thread_private_source', fixture.binding.storageRef)
      );

      expect(fixture.operations.list(context, { limit: 50 })).toEqual({
        items: [],
        nextCursor: null,
      });
      expect(() =>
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
      ).toThrow(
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
    }
  );

  // CARRIED(t-release-min): Worker storage original placement requires qualified release proof.
  it.skipIf(process.env.OPENKIT_CARRIED_T_RELEASE_MIN !== '1')(
    'rejects a stale selection revision through the Core compare-and-set owner',
    async () => {
      const fixture = await createFixture();

      expect(() =>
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
      ).toThrow(/revision/i);
    }
  );

  // CARRIED(t-release-min): Worker storage original placement requires qualified release proof.
  it.skipIf(process.env.OPENKIT_CARRIED_T_RELEASE_MIN !== '1')(
    "does not disclose one member's contributor lineage to another Workspace member",
    async () => {
      const fixture = await createFixture();
      const now = Date.now();
      fixture.coreDb.sqlite
        .prepare(
          `INSERT INTO users (
          id, display_name, email, email_verified, created_at, updated_at, kind, status
        ) VALUES ('usr_00000000-0000-73d4-904a-d4c4b905df7c', 'Other Admin', 'other@example.com', false, ?, ?, 'human', 'active')`
        )
        .run(now, now);
      fixture.coreDb.sqlite
        .prepare(
          `INSERT INTO workspace_members (
          workspace_id, user_id, status, invitation_id,
          joined_at, removed_at, revision, created_at, updated_at
        ) VALUES (?, 'usr_00000000-0000-73d4-904a-d4c4b905df7c', 'active', NULL, ?, NULL, 1, ?, ?)`
        )
        .run(fixture.workspaceId, NOW, NOW, NOW);
      createOpenKitAccessTokenRecord(fixture.coreDb, {
        expiresAt: '2099-01-01T00:00:00.000Z',
        ownerUserId: 'usr_00000000-0000-73d4-904a-d4c4b905df7c',
        scope: 'server-admin',
        tokenId: 'token_admin_other',
        workspaceIds: [],
      });

      expect(
        fixture.operations.list(
          {
            actor: createTestSessionActor(
              fixture.coreDb,
              'usr_00000000-0000-73d4-904a-d4c4b905df7c'
            ),
            workspaceId: fixture.workspaceId,
          },
          { limit: 50 }
        )
      ).toEqual({ items: [], nextCursor: null });
    }
  );

  // CARRIED(t-release-min): Worker storage original placement requires qualified release proof.
  it.skipIf(process.env.OPENKIT_CARRIED_T_RELEASE_MIN !== '1')(
    'reports owner-observed unknown storage state and rechecks authority inside the host seam',
    async () => {
      let authorizeAtEffect: (() => ReadDecision<void>) | undefined;
      const fixture = await createFixture({
        inspectStorage: async ({ authorize, binding }) => {
          authorizeAtEffect = authorize;
          fixture.coreDb.sqlite
            .prepare(
              `UPDATE openkit_access_tokens SET status = 'revoked', revoked_at = ? WHERE token_id = ?`
            )
            .run(NOW, 'token_admin_local');
          if (authorize().kind !== 'valid')
            throw new Error('Current administrator authority is required.');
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
      expect(authorizeAtEffect?.().kind).toBe('invalid');
    }
  );

  // CARRIED(t-release-min): Worker storage original placement requires qualified release proof.
  describe.skipIf(process.env.OPENKIT_CARRIED_T_RELEASE_MIN !== '1')(
    'Carried: refuses status case when concurrent admission adds a contributor outside the caller audience',
    () => {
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
              expect(authorize().kind).toBe('valid');
              if (boundary === 'dispatch') await addContributor();
              authorizedAtDispatch = authorize().kind === 'valid';
              if (!authorizedAtDispatch) {
                changesAfterAdmission = fixture.coreDb.sqlite
                  .prepare('SELECT total_changes()')
                  .get();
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
            readAdmittedTestNanoHost(fixture.coreDb, (sqlite) =>
              getWorkerStorageBinding({ sqlite }, { storageRef: fixture.binding.storageRef })
            )
          ).toMatchObject({ state: 'attached', revision: fixture.binding.revision + 1 });
        }
      );
    }
  );

  // CARRIED(t-release-min): Worker storage original placement requires qualified release proof.
  describe.skipIf(process.env.OPENKIT_CARRIED_T_RELEASE_MIN !== '1')(
    'Carried: refuses status publication after the case administrator credential is revoked during inspection',
    () => {
      it.each(['session', 'token'] as const)(
        'refuses status publication after the %s administrator credential is revoked during inspection',
        async (kind) => {
          const purgeStorage = vi.fn();
          let changesAfterRevocation: unknown;
          const fixture = await createFixture({
            inspectStorage: async ({ authorize, binding }) => {
              expect(authorize().kind).toBe('valid');
              await Promise.resolve();
              fixture.coreDb.sqlite
                .prepare(
                  'UPDATE openkit_access_tokens SET status = ?, revoked_at = ? WHERE token_id = ?'
                )
                .run('revoked', NOW, 'token_admin_local');
              changesAfterRevocation = fixture.coreDb.sqlite
                .prepare('SELECT total_changes()')
                .get();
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
          expect(
            readAdmittedTestNanoHost(fixture.coreDb, (sqlite) =>
              getWorkerStorageBinding({ sqlite }, { storageRef: fixture.binding.storageRef })
            )
          ).toEqual(fixture.binding);
        }
      );
    }
  );

  // CARRIED(t-release-min): Worker storage original placement requires qualified release proof.
  it.skipIf(process.env.OPENKIT_CARRIED_T_RELEASE_MIN !== '1')(
    'keeps administrator status eligibility and unknown-state redaction after membership loss',
    async () => {
      const rawSandboxId = 'unknown-native-sandbox-sentinel';
      const fixture = await createFixture({
        inspectStorage: async ({ authorize, binding }) => {
          fixture.coreDb.sqlite
            .prepare(
              `UPDATE workspace_members SET status = ?, removed_at = ? WHERE workspace_id = ? AND user_id = 'usr_00000000-0000-7000-8000-000000000001'`
            )
            .run('removed', NOW, fixture.workspaceId);
          await Promise.resolve();
          expect(authorize().kind).toBe('valid');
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
    }
  );

  // CARRIED(t-release-min): Worker storage original placement requires qualified release proof.
  it.skipIf(process.env.OPENKIT_CARRIED_T_RELEASE_MIN !== '1')(
    'projects storage status without exposing the native Sandbox identity',
    async () => {
      const rawSandboxId = 'raw-native-sandbox-sentinel';
      const fixture = await createFixture({
        inspectStorage: async ({ authorize, binding }) => {
          if (authorize().kind !== 'valid')
            throw new Error('Current administrator authority is required.');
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

      expect(status.storage.attachment).toEqual({
        generation: fixture.binding.attachmentGeneration,
      });
      expect(JSON.stringify(status)).not.toContain(rawSandboxId);
      expect(JSON.stringify(status)).not.toContain('sandboxId');
    }
  );

  // CARRIED(t-release-min): Worker storage original placement requires qualified release proof.
  describe.skipIf(process.env.OPENKIT_CARRIED_T_RELEASE_MIN !== '1')(
    'Carried: checks the complete case-contributor purge response before reservation or effects',
    () => {
      it.each([1000, 1001])(
        'checks the complete %i-contributor purge response before reservation or effects',
        async (count) => {
          const purgeStorage = vi.fn(
            async ({
              binding,
            }: Parameters<WorkerEnvironmentRuntimeEffects['purgeStorage']>[0]) => ({
              state: 'retained' as const,
              storageRef: binding.storageRef,
            })
          );
          const fixture = await createFixture({ purgeStorage });
          const expectedRevision = seedCompletedStorageHistory(fixture, count).revision;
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
              environment: { contributors: expect.any(Array) },
            });
            expect((await result).environment?.contributors).toHaveLength(count);
            expect(purgeStorage).toHaveBeenCalledTimes(1);
          } else {
            await expect(result).rejects.toMatchObject({ code: 'unavailable' });
            expect(purgeStorage).not.toHaveBeenCalled();
            expect(
              readAdmittedTestNanoHost(fixture.coreDb, (sqlite) =>
                getWorkerStorageBinding({ sqlite }, input)
              )
            ).toMatchObject({ state: 'idle', revision: expectedRevision });
          }
        }
      );
    }
  );

  // CARRIED(t-release-min): Worker storage original placement requires qualified release proof.
  it.skipIf(process.env.OPENKIT_CARRIED_T_RELEASE_MIN !== '1')(
    'refuses a purge request revision that differs from its stable validated preview',
    async () => {
      const purgeStorage = vi.fn(
        async ({
          authorize,
          binding,
        }: Parameters<WorkerEnvironmentRuntimeEffects['purgeStorage']>[0]) => {
          if (!authorize()) throw new Error('Current purge authority is required.');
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
        readAdmittedTestNanoHost(fixture.coreDb, (sqlite) =>
          getWorkerStorageBinding({ sqlite }, fixture.binding)
        )
      ).toMatchObject({ state: 'idle', revision: fixture.binding.revision, purgedAt: null });
    }
  );

  // CARRIED(t-release-min): Worker storage original placement requires qualified release proof.
  describe.skipIf(process.env.OPENKIT_CARRIED_T_RELEASE_MIN !== '1')(
    'Carried: refuses purge with the case request revision when Native history grows after preview',
    () => {
      it.each(['preview', 'successor'] as const)(
        'refuses purge with the %s request revision when Native history grows after preview',
        async (requestRevision) => {
          let retainedFile: string;
          const purgeStorage = vi.fn(
            async ({
              authorize,
              binding,
            }: Parameters<WorkerEnvironmentRuntimeEffects['purgeStorage']>[0]) => {
              if (!authorize()) throw new Error('Current purge authority is required.');
              rmSync(retainedFile);
              return { state: 'purged' as const, storageRef: binding.storageRef };
            }
          );
          const fixture = await createFixture({ purgeStorage });
          const baseline = seedCompletedStorageHistory(fixture, 1000);
          retainedFile = join(fixture.coreDb.dataRoot, 'retained-purge-race.txt');
          const retainedBytes = 'Retained Volume bytes for the fake Host effect.';
          writeFileSync(retainedFile, retainedBytes);
          const owner = currentAdmittedTestNanoHostOwner(fixture.coreDb)!;
          const attachment = await attachmentOwner(
            fixture.coreDb,
            fixture.workspaceId,
            fixture.threadId
          );
          const previewRead = Promise.withResolvers<void>();
          // The competing real Native lifecycle continues even when the App refuses before reservation.
          const churn = previewRead.promise.then(async () => {
            const reserved = await reserveWorkerStorageAttachment(
              fixture.coreDb,
              {
                agentSessionId: testEntityId('as', 'purge-revision-race'),
                authorizeContributor: () => true,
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
            const attached = await activateWorkerStorageAttachment(
              fixture.coreDb,
              {
                attachmentGeneration: reserved.attachmentGeneration,
                expectedRevision: reserved.revision,
                sandboxBindingRef: 'sandbox_binding_1',
                storageRef: reserved.storageRef,
                targets: reserved.targets,
              },
              attachment
            );
            return releaseWorkerStorageAttachment(
              fixture.coreDb,
              {
                attachmentGeneration: attached.attachmentGeneration,
                cleanupProved: true,
                expectedRevision: attached.revision,
                sandboxBindingRef: 'sandbox_binding_1',
                storageRef: attached.storageRef,
              },
              owner.releaseIdleSandboxStorage
            );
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
            readNanoHost: (query) => {
              const observed = owner.read(query);
              previewRead.resolve();
              return observed;
            },
            purgeDecisions: { ...decisions, markPending },
          });
          const expectedRevision = baseline.revision + (requestRevision === 'successor' ? 3 : 0);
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
            revision: baseline.revision + 3,
            attachmentGeneration: baseline.attachmentGeneration + 1,
          });
          expect(successor.contributors).toHaveLength(1001);
          expect(
            readAdmittedTestNanoHost(fixture.coreDb, (sqlite) =>
              getWorkerStorageBinding({ sqlite }, baseline)
            )
          ).toMatchObject({
            state: 'idle',
            revision: successor.revision,
            purgedAt: null,
            targets: baseline.targets,
          });
          expect(readFileSync(retainedFile, 'utf8')).toBe(retainedBytes);
        }
      );
    }
  );

  // CARRIED(t-release-min): Worker storage original placement requires qualified release proof.
  it.skipIf(process.env.OPENKIT_CARRIED_T_RELEASE_MIN !== '1')(
    'purges one exact idle association and replays its command receipt',
    async () => {
      let purgeCalls = 0;
      const fixture = await createFixture({
        purgeStorage: async ({ authorize, binding }) => {
          purgeCalls += 1;
          if (authorize().kind !== 'valid')
            throw new Error('Current administrator authority is required.');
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
    }
  );

  // CARRIED(t-release-min): Worker storage original placement requires qualified release proof.
  it.skipIf(process.env.OPENKIT_CARRIED_T_RELEASE_MIN !== '1')(
    'refuses purge before purge-pending when the administrator token expires while the Core hold drains',
    async () => {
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
          purgeStorage,
        },
        store: fixture.store,
        // The App composition. After the caller's own checks pass, another Core-hold writer starts
        // first, so the reservation waits for that drain.
        purgeDecisions: admittedWorkerStoragePurgeDecisions(fixture.coreDb, {
          workerStorageBinding: owner.workerStorageBinding,
          reserveStoragePurge: (command, authorizePurge) => {
            earlier = owner
              .reserveStoragePurge(
                {
                  kind: 'purge-pending',
                  storageRef: 'storage_absent_core_hold',
                  expectedRevision: 1,
                  schedulerRows: [],
                },
                () => true
              )
              .then(
                () => undefined,
                (error: unknown) => error
              );
            const reserved = owner.reserveStoragePurge(command, authorizePurge);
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
      // Main holds the delivery of the earlier Core-hold writer's reply (its refusal).
      const emit = Worker.prototype.emit;
      const captured = Promise.withResolvers<() => void>();
      let armed = true;
      const replies = vi.spyOn(Worker.prototype, 'emit').mockImplementation(function (
        this: Worker,
        event: string | symbol,
        ...args: unknown[]
      ) {
        const reply = args[0];
        if (
          armed &&
          event === 'message' &&
          typeof reply === 'object' &&
          reply !== null &&
          'domain' in reply &&
          typeof reply.domain === 'object' &&
          reply.domain !== null &&
          'operation' in reply.domain &&
          reply.domain.operation === 'nanohost-owner'
        ) {
          armed = false;
          captured.resolve(() => emit.call(this, event, ...args));
          return true;
        }
        return emit.call(this, event, ...args);
      });
      let result: unknown;
      try {
        const purge = operations.purge({ actor, workspaceId: fixture.workspaceId }, input).then(
          (value) => ({ value }),
          (error: unknown) => ({ error })
        );
        await reserving.promise;
        const deliver = await captured.promise;
        // The token's expiry instant arrives while the reservation waits for the Core hold.
        fixture.coreDb.sqlite
          .prepare('UPDATE openkit_access_tokens SET expires_at = ? WHERE token_id = ?')
          .run(new Date().toISOString(), 'token_admin_local');
        deliver();
        expect(await earlier).toMatchObject({ code: 'not_found' });
        result = await purge;
      } finally {
        replies.mockRestore();
      }
      expect(result).toMatchObject({ error: { code: 'authorization_denied' } });
      expect(purgeStorage).not.toHaveBeenCalled();
      expect(
        readAdmittedTestNanoHost(fixture.coreDb, (sqlite) =>
          getWorkerStorageBinding({ sqlite }, { storageRef: fixture.binding.storageRef })
        )
      ).toEqual(fixture.binding);
    }
  );

  // CARRIED(t-release-min): Worker storage original placement requires qualified release proof.
  describe.skipIf(process.env.OPENKIT_CARRIED_T_RELEASE_MIN !== '1')(
    'Carried: settles a case purge through the original reservation and replay',
    () => {
      it.each([
        ['held', 'retained', 'idle'],
        ['lost', 'unknown', 'unknown'],
        ['partial', 'unknown', 'unknown'],
        ['foreign refusal', 'unknown', 'unknown'],
      ] as const)(
        'settles a %s purge through the original reservation and replay',
        async (mode, outcome, state) => {
          const dispatch = createProductionNanoHostSessionDispatch({
            sessionAuthority: createNanoHostTransportSessionAuthority(),
          });
          const effect = vi.spyOn(dispatch, 'effect');
          const runtimeEffects = createWorkerEnvironmentRuntimeEffects(dispatch);
          const fixture = await createFixture({ purgeStorage: runtimeEffects.purgeStorage });
          if (mode === 'held')
            // Model the producer's exact pre-enqueue refusal, not missing physical readiness.
            // Its active pending-operation guard is witnessed with the real dispatcher in Worker governance.
            effect.mockImplementationOnce(async (request) => {
              if (!('requestId' in request) || typeof request.requestId !== 'string')
                throw new Error('Purge fixture requires the original fixed-effect request.');
              throw new NanoHostEffectNotEnqueuedError('storage.purge', request.requestId);
            });
          if (mode === 'lost')
            effect.mockRejectedValueOnce(new Error('Original outcome unavailable.'));
          if (mode === 'partial')
            effect.mockResolvedValueOnce({
              state: 'unknown',
              storageRef: fixture.binding.storageRef,
            });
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
            storageRef: input.storageRef,
            requestId: input.requestId,
          });
          expect(
            readAdmittedTestNanoHost(fixture.coreDb, (sqlite) =>
              getWorkerStorageBinding({ sqlite }, input)
            )
          ).toMatchObject({ state });
          await expect(fixture.operations.purge(context, input)).resolves.toEqual(first);
          expect(effect).toHaveBeenCalledTimes(1);
        }
      );
    }
  );

  // CARRIED(t-release-min): Worker storage original placement requires qualified release proof.
  it.skipIf(process.env.OPENKIT_CARRIED_T_RELEASE_MIN !== '1')(
    'does not repeat the host purge when its committed native settlement reply is lost',
    async () => {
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
        const reply = args[0];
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
      expect(
        readAdmittedTestNanoHost(fixture.coreDb, (sqlite) =>
          getWorkerStorageBinding({ sqlite }, input)
        )
      ).toMatchObject({ state: 'purged' });
      expect(purgeCalls).toBe(1);

      await shutdownControlStoreWorkerClient();
      await expect(fixture.operations.purge(context, input)).rejects.toBeDefined();
      expect(purgeCalls).toBe(1);
    }
  );

  // CARRIED(t-release-min): Worker storage original placement requires qualified release proof.
  it.skipIf(process.env.OPENKIT_CARRIED_T_RELEASE_MIN !== '1')(
    'settles an uncertain purge as unknown and does not redispatch it',
    async () => {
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

      expect(first).toMatchObject({ outcome: 'unknown', environment: { state: 'unknown' } });
      expect(replayed).toEqual(first);
      expect(purgeCalls).toBe(1);
    }
  );

  // CARRIED(t-release-min): Worker storage original placement requires qualified release proof.
  it.skipIf(process.env.OPENKIT_CARRIED_T_RELEASE_MIN !== '1')(
    'rechecks every source audience before replaying an uncertain purge result',
    async () => {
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
      mutateAdmittedTestNanoHost(fixture.coreDb, (sqlite) =>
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
    }
  );
});
