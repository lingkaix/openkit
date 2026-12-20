// openkit-test-platform: posix
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgentEnvironmentPackageSchema } from '@openkit/config-schema';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { expect, it, onTestFinished } from 'vitest';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { loadRuntimeConfig } from '../config/runtime-config.js';
import { FsStore } from '../lib/store.js';
import { recordAgentEnvironmentPackageSnapshot } from '../runtime/aep-snapshot-ledger.js';
import { resolveAgentEnvironmentPackage } from '../runtime/agent-environment.js';
import { requireSchedulerExecutionAttempt } from '../runtime/execution-attempt-records.js';
import type {
  NanoHostSessionDispatch,
  NanoHostSessionEffectRequest,
} from '../runtime/nanohost-session-dispatch.js';
import { createConfiguredWorkerLifecycleRuntime } from '../runtime/turn-executor-factory.js';
import { recordWorkerBackendSessionMaterializing } from '../runtime/worker-backend-sessions.js';
import { WorkerControlGateway } from '../runtime/worker-control-gateway.js';
import type { WorkerGovernanceBackend } from '../runtime/worker-governance-backend.js';
import { prepareWorkerTurnJournalIntents } from '../runtime/worker-governance-turn-executor.js';
import {
  createWorkerStorageBinding,
  getWorkerStorageBinding,
  markWorkerStorageAttachmentUnknown,
  releaseWorkerStorageAttachment,
  reserveWorkerStorageAttachment,
  selectWorkerStorageBinding,
} from '../runtime/worker-storage-binding-records.js';
import {
  mutateAdmittedTestNanoHost,
  readTestEvidence,
  testNanoHostRecoveryJoins,
} from '../test-support/admitted-nanohost.js';
import { createTestAgentSetup } from '../test-support/agent-environment.js';
import { createDemoWorkspaceForUser } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { recordTestExecutionAttempt } from '../test-support/execution-attempt.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import {
  admitTestNativeEnvironmentForRoot,
  recordTestNativeRuntimeTarget,
} from '../test-support/native-environment.js';
import { publishNativeTaskFixturePolicy } from '../test-support/native-task-admission.js';
import { notebookImportFixture } from '../test-support/notebook-import.js';
import { TEST_WORKER_RELEASE_IDENTITY } from '../test-support/release-identity.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import {
  createModeledNanoHostObjectExchange,
  TEST_NANOHOST_PHYSICAL_EPOCH,
} from '../test-support/stock-nanohost-peer.js';
import {
  closeTestCoreDb,
  createTestCoreDb,
  createTestWorkspaceDb,
  disposeTestStore,
} from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { ControlStoreWorkerError } from './control-store-worker-client.js';

it('P2/SC-36: holds an unproved Volume across reopen while disjoint V1 can proceed', () => {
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
    launchId: `session-${scope}`,
    authorizeContributor: () => true,
    deploymentId: 'fixture-deployment',
    expectedRevision: 1,
    layout,
    now: '2026-11-20T00:00:00.000Z',
    purpose: 'work' as const,
    responsibleUserId: 'fixture-user',
    runtimeTargetId: 'fixture-target',
    sandboxBindingRef: `sandbox-binding-${scope}`,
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
      ready, fresh_empty, observed_at, slot_count, lifecycle_state
    ) VALUES ('fixture-target', 'fixture-identity', 'fixture-deployment', 1, 1, 1, 1, ?, 1, 'Online')`)
      .run(held.now);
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
      state: 'attached',
    });
    expect(disjoint.targets[0]?.volumeRef).not.toBe(retained.targets[0]?.volumeRef);
    expect(getWorkerStorageBinding({ sqlite }, held)).toEqual(retained);

    // A9 / V2: Terminal Lost ('unknown') Volume can never return to 'idle'.
    expect(() =>
      releaseWorkerStorageAttachment(
        { sqlite },
        { ...attachment, cleanupProved: true, expectedRevision: retained.revision, now: held.now }
      )
    ).toThrow('Worker storage is not releasable.');
    expect(getWorkerStorageBinding({ sqlite }, held)).toEqual(retained);

    const disjointAttachment = {
      attachmentGeneration: disjoint.attachmentGeneration,
      expectedRevision: disjoint.revision,
      storageRef: disjoint.storageRef,
      sandboxBindingRef: independent.sandboxBindingRef,
      targets: disjoint.targets,
      now: independent.now,
    };
    const idle = releaseWorkerStorageAttachment(
      { sqlite },
      { ...disjointAttachment, cleanupProved: true }
    );
    expect(idle).toMatchObject({ reservationLaunchId: null, state: 'idle' });
    const successorFacts = {
      ...independent,
      launchId: 'session-successor',
      expectedRevision: idle.revision,
      threadId: 'thread-successor',
    };
    expect(() =>
      reserveWorkerStorageAttachment(
        { sqlite },
        {
          ...successorFacts,
          authorizeContributor: (contributor) => contributor.threadId === independent.threadId,
        }
      )
    ).toThrow('Worker storage contributor is not currently authorized.');
    expect(getWorkerStorageBinding({ sqlite }, independent)).toEqual(idle);

    const successor = reserveWorkerStorageAttachment(
      { sqlite },
      {
        ...successorFacts,
        authorizeContributor: (contributor) =>
          contributor.threadId === independent.threadId ||
          contributor.threadId === successorFacts.threadId,
      }
    );
    expect(successor).toMatchObject({
      attachmentGeneration: disjoint.attachmentGeneration + 1,
      reservationLaunchId: successorFacts.launchId,
      state: 'attached',
      targets: disjoint.targets,
    });
    expect(() =>
      releaseWorkerStorageAttachment(
        { sqlite },
        { ...disjointAttachment, cleanupProved: true, expectedRevision: successor.revision }
      )
    ).toThrow('Worker storage revision changed.');
    expect(getWorkerStorageBinding({ sqlite }, independent)).toEqual(successor);
    expect(getWorkerStorageBinding({ sqlite }, held)).toEqual(retained);
    expect(sqlite.pragma('foreign_key_check')).toEqual([]);
  } finally {
    if (sqlite.open) sqlite.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it('rolls back fresh storage creation when contributor reservation fails during backend materialization', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-storage-rollback-'));
  const coreDb = createTestCoreDb(dataRoot);
  const userId = ensureLocalUser(coreDb);
  const workspaceId = 'ws_00000000-0000-7788-af62-b10b8ed2158d';
  const threadId = 'th_00000000-0000-72db-b3c8-374d6ada7039';
  const turnId = testEntityId('tu', 'turn_factory_reservation_failure');
  const launchId = testEntityId('launch', 'as_factory_reservation_failure');
  const packageSnapshotId = 'aepsnap_factory_reservation_failure';
  const attemptId = testEntityId('attempt', 'lease_factory_reservation_failure');
  const sandboxBindingRef = `lease-binding:${attemptId}`;
  const store = new FsStore({ dataRoot: coreDb.dataRoot });
  onTestFinished(async () => {
    await disposeTestStore(dataRoot);
    closeTestCoreDb(coreDb);
    rmSync(dataRoot, { recursive: true, force: true });
  });
  const fixture = createDemoWorkspaceForUser(userId);
  await store.importWorkspaceSnapshot({
    workspace: {
      ...fixture.workspace,
      id: workspaceId,
      counts: { threadCount: 1, artifactCount: 0, knowledgeEntryCount: 0 },
    },
    threads: [{ ...fixture.thread, id: threadId, owner: { kind: 'workspace', workspaceId } }],
    turns: [],
    knowledge: [],
    artifacts: [],
    itemRevisions: [],
    turnEvents: [],
    ...notebookImportFixture({ workspaceId, knowledge: [], userId }),
  });
  recordWorkspaceOwnerMembership({ coreDb, ownerUserId: userId, workspaceId });
  const config = loadRuntimeConfig(coreDb.dataRoot);
  await publishNativeTaskFixturePolicy(coreDb, config);
  const agentSetup = createTestAgentSetup();
  const nativeEnv = await admitTestNativeEnvironmentForRoot(coreDb, agentSetup.manifest);
  await recordTestNativeRuntimeTarget(coreDb, 'target_factory_reservation_failure', {
    identityId: 'identity_factory_reservation_failure',
    allocationAt: '2026-08-10T00:00:00.000Z',
    readyAt: '2026-08-10T00:00:00.000Z',
    physicalEpoch: TEST_NANOHOST_PHYSICAL_EPOCH,
  });

  const operations: string[] = [];
  const peerEffect = async (request: NanoHostSessionEffectRequest): Promise<unknown> => {
    operations.push(request.kind);
    if (request.kind === 'image.acquire') return { digest: `sha256:${'a'.repeat(64)}` };
    if (request.kind === 'image.inspect') {
      return {
        releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
        digest: request.input.imageDigest,
        environmentDefaults: {
          defaultsDigest: 'sha256:44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a',
          values: {},
        },
        platform: { architecture: 'amd64', os: 'linux' },
        storageLayout: {
          family: 'openkit-worker',
          gid: 1000,
          targets: [
            { target: '/openkit/threads' },
            { target: '/sandbox' },
            { target: '/workspace' },
          ],
          uid: 1000,
          version: '1',
          workingDirectory: '/tmp/openkit-bootstrap',
        },
      };
    }
    throw new Error(`Unexpected NanoHost effect ${request.kind}.`);
  };
  const sessionDispatch: NanoHostSessionDispatch = {
    effect: async (requestOrConnection, carriedRequest) =>
      peerEffect(carriedRequest ?? (requestOrConnection as NanoHostSessionEffectRequest)),
    objectExchange: createModeledNanoHostObjectExchange({ effect: peerEffect }),
    async poll() {
      return null;
    },
    async result() {},
    async route() {
      throw new Error('Unexpected semantic route.');
    },
  };
  const runtime = createConfiguredWorkerLifecycleRuntime({
    releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
    coreDb,
    env: {},
    nanoHostRecovery: testNanoHostRecoveryJoins(nativeEnv),
    readRuntimeConfig: () => config,
    nanoHostSessionDispatch: sessionDispatch,
    workerControlGateway: new WorkerControlGateway(),
  });
  const backend = (
    runtime.turnExecutor as unknown as {
      readonly backend: WorkerGovernanceBackend & {
        requireAttemptId(packageSnapshotId: string): string;
      };
    }
  ).backend;
  backend.requireAttemptId = () => attemptId;

  const basePackage = await resolveAgentEnvironmentPackage({
    coreDb,
    captureCoverage: { scope: 'server', value: 'off' },
    launchId,
    agentSetup,
    backend: { kind: 'openshell' },
    createdAt: '2026-08-21T00:00:00.000Z',
    requestId: `request:${turnId}`,
    triggerActor: { kind: 'user', id: userId },
    turn: {
      completedAt: null,
      configVersion: null,
      durationMs: null,
      error: null,
      id: turnId,
      items: [],
      startedAt: '2026-08-21T00:00:00.000Z',
      status: 'running',
      threadId,
      triggerActor: { kind: 'user', id: userId },
      owner: { kind: 'workspace', workspaceId },
    },
    turnInput: 'Run fixture',
    workspaceCwd: '/workspace',
    workspaceRoots: [],
  });
  delete basePackage.runtime.environment;
  const environmentPackage = AgentEnvironmentPackageSchema.parse({
    ...basePackage,
    policy: {
      filesystem: { default: 'deny', rules: [] },
      network: { default: 'deny', enforcement: 'openshell', rules: [] },
      process: { default: 'deny', rules: [] },
      snapshotId: 'policy_factory_reservation_failure',
    },
    runtime: {
      ...basePackage.runtime,
      image: { kind: 'reference', pullPolicy: 'if-not-present', ref: 'openkit/worker:test' },
    },
    snapshotId: packageSnapshotId,
  });

  const entry = await createTestQueueEntry(coreDb, {
    backendId: 'nanohost',
    queueEntryId: `queue:${attemptId}`,
    requestId: environmentPackage.scope.requestId,
    requestedAgentId: environmentPackage.agent.agentId,
    workspaceId,
    threadId,
    turnId,
    text: 'Run fixture',
    triggerActor: { kind: 'user', id: userId },
  });
  await store.createTurn(workspaceId, threadId, 'Run fixture', { kind: 'user', id: userId }, null, {
    turnId,
    status: 'pending',
    agentId: environmentPackage.agent.agentId,
    executorKind: 'worker',
    captureCoverage: { scope: 'server', value: 'off' },
    agentAdmission: {
      threadId,
      scopeKind: 'chat',
      scopeRef: threadId,
      originalKey: `chat:${turnId}`,
    },
  });
  await withWorkerWorkspaceMembership(
    coreDb,
    { mode: 'workspace', workspaceId, listMembers: true },
    async () => {
      recordTestExecutionAttempt(coreDb, {
        attemptId,
        backendId: 'nanohost',
        bindingRef: sandboxBindingRef,
        deadline: '2099-01-01T00:00:00.000Z',
        entry,
        inputRef: packageSnapshotId,
        launchId,
        now: () => new Date().toISOString(),
      });
    }
  );
  const planned = await backend.planSession(environmentPackage);
  const workspaceDb = createTestWorkspaceDb(coreDb.dataRoot, workspaceId);
  try {
    await recordAgentEnvironmentPackageSnapshot(workspaceDb, {
      environmentPackage,
      createdAt: environmentPackage.createdAt,
    });
    const attempt = requireSchedulerExecutionAttempt(coreDb, attemptId);
    const journalIntents = await prepareWorkerTurnJournalIntents(
      workspaceDb,
      environmentPackage,
      attempt,
      {
        backendKind: planned.backendKind,
        targetId: planned.runtimeTargetId,
        allocationRef: attempt.bindingRef,
      }
    );
    await store.updateTurn(
      turnId,
      { agentId: environmentPackage.agent.agentId },
      { journalIntents }
    );
  } finally {
    closeTestCoreDb(workspaceDb);
  }
  await recordWorkerBackendSessionMaterializing(coreDb, {
    identity: planned,
    backendVersion: '0.0.99',
    backendLineage: { kind: 'reference', imageRef: 'openkit/worker:test' },
    lineage: { workspaceId, threadId, turnId },
    sandboxBindingRef,
  });

  await mutateAdmittedTestNanoHost(coreDb, (db) =>
    db.exec(`CREATE TRIGGER reject_test_storage_contributor
      BEFORE INSERT ON worker_storage_contributors BEGIN
        SELECT RAISE(ABORT, 'test reservation write failure');
      END`)
  );
  try {
    await expect(
      backend.materialize(environmentPackage, {
        sandboxBindingRef,
        workspaceRoots: [],
      })
    ).rejects.toMatchObject({
      code: 'constraint',
      commit: 'not-committed',
      name: ControlStoreWorkerError.name,
    });
    expect(
      readTestEvidence(coreDb, (db) =>
        db
          .prepare('SELECT COUNT(*) AS count FROM worker_storage_bindings WHERE workspace_id = ?')
          .get(workspaceId)
      )
    ).toEqual({ count: 0 });
    expect(operations).toEqual(['image.acquire', 'image.inspect']);
  } finally {
    await mutateAdmittedTestNanoHost(coreDb, (db) =>
      db.exec('DROP TRIGGER reject_test_storage_contributor')
    );
  }
});
