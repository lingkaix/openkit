import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Worker as NativeWorker } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import { FsStore } from '../lib/store.js';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import {
  ControlStoreWorkerError,
  shutdownControlStoreWorkerClient,
} from '../storage/control-store-worker-client.js';
import { isCoreWriteWireCommandEnvelope } from '../storage/core-write-ports.js';
import {
  type CoreDb,
  openCoreDb,
  openWorkspaceDb,
  readWorkspaceLifecycle,
  serverStoragePath,
} from '../storage/db.js';
import { applyMigrations, applyScopedMigrations } from '../storage/migrate.js';
import type { ControlRuntimeTargetInput } from '../storage/runtime-target-codecs.js';
import {
  mutateAdmittedTestNanoHost,
  openAdmittedTestNanoHost,
  readAdmittedBackendSession,
  reopenAdmittedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import { createTestAgentSetup } from '../test-support/agent-environment.js';
import { testEntityId } from '../test-support/entity-ids.js';
import {
  queueTestPreparedHarnessOperation,
  recordTestExecutionAttempt,
} from '../test-support/execution-attempt.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { testHarnessJoin } from '../test-support/nanohost-harness.js';
import { resolveAgentEnvironmentPackage } from '../test-support/prepared-agent-environment.js';
import { sandboxFixture } from '../test-support/sandbox-fixture.js';
import {
  fixtureSandboxIdentity as nanoHostBackendSessionId,
  fixtureSandboxIdentity as nanoHostSandboxId,
} from '../test-support/sandbox-identity.js';
import { createTestHarnessOnReadySandbox } from '../test-support/sandbox-volume-fixture.js';
import { schedulerFixtureInput } from '../test-support/scheduler-admissions.js';
import { TEST_CREATE_RECEIPT_STORE_ID } from '../test-support/stock-nanohost-peer.js';
import { openTestNativeWorkspace } from '../test-support/store.js';
import { transitionBackendSessionThroughOwner as transitionWorkerBackendSessionState } from '../test-support/tail-port-a.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { recordAgentEnvironmentPackageSnapshot } from './aep-snapshot-ledger.js';
import * as attemptActionOwners from './execution-attempt-records.js';
import { readCreateOrReservationOccurrence } from './nanohost-create-journal.js';
import { openNanoHostHarnessHandle } from './nanohost-harness.js';
import { getNanoHostRuntimeTarget } from './nanohost-runtime-target-records.js';
import {
  getWorkerBackendSession,
  markWorkerBackendSessionLaunching,
  markWorkerBackendWorkspaceHandoffComplete,
  readNanoHostOriginalPlacement,
  recordWorkerBackendSessionMaterializing,
} from './worker-backend-sessions.js';
import { getWorkerStorageBinding } from './worker-storage-binding-records.js';
import {
  createAndReserveWorkerStorageAttachment,
  type WorkerStorageAudienceSelection,
} from './worker-storage-bindings.js';

/** Stock canonical physical Epochs. Same vectors as the native environment and S6 witnesses. */
const EPOCH_A = 'hepoch_019af584-0000-7abc-8123-456789abcdef';
const EPOCH_B = 'hepoch_019af584-0001-7abc-8123-456789abcdef';
const EMPTY_POLICY_DOCUMENT = { schemaVersion: 1, statements: [] } as const;

const nativeFixtures = new WeakMap<CoreDb, Database.Database>();

function backendFixtureDb(coreDb: CoreDb) {
  return { sqlite: nativeFixtures.get(coreDb)! };
}

function fixtureTarget(coreDb: CoreDb, input: ControlRuntimeTargetInput) {
  const result = sandboxFixture(coreDb)('target', input);
  if (!result) throw new Error('Fixture RuntimeTarget did not settle.');
  return result;
}

/** Creates one dispatched lease in an isolated Core database. */
async function createFixture(options?: { readonly seedWorkspaceThread?: boolean }) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-worker-backend-session-'));
  const coreDb = openCoreDb(dataRoot);
  onTestFinished(async () => {
    await shutdownControlStoreWorkerClient();
    nativeFixtures.get(coreDb)?.close();
    if (coreDb.sqlite.open) coreDb.sqlite.close();
    rmSync(dataRoot, { force: true, recursive: true });
  });
  applyMigrations(coreDb);
  ensureLocalUser(coreDb);
  if (options?.seedWorkspaceThread) {
    const bootstrapStore = new FsStore({ dataRoot });
    await bootstrapStore.importWorkspaceSnapshot({
      workspace: {
        id: 'ws_00000000-0000-7000-8000-000000000001',
        name: 'Backend pin fixture',
        kind: 'code',
        status: 'active',
        counts: { threadCount: 1, artifactCount: 0, knowledgeEntryCount: 0 },
        createdAt: '2026-07-15T00:00:00.000Z',
        updatedAt: '2026-07-15T00:00:00.000Z',
      },
      threads: [
        {
          id: testEntityId('th', 'thread_backend_session'),
          owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
          name: 'Backend pin thread',
          preview: 'Backend pin fixture thread.',
          status: 'active',
          entryPath: 'conversation',
          visibility: 'workspace',
          createdAt: '2026-07-15T00:00:00.000Z',
          updatedAt: '2026-07-15T00:00:00.000Z',
        },
      ],
      knowledge: [],
      turns: [],
      itemRevisions: [],
      artifacts: [],
      turnEvents: [],
      notebookInitialization: {
        requestId: randomUUID(),
        producer: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
        instructionReference: 'test-fixture:worker-backend-sessions',
      },
      initialNotebookFiles: {},
    });
    await shutdownControlStoreWorkerClient();
  }
  recordWorkspaceOwnerMembership({
    coreDb,
    workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
  });
  if (options?.seedWorkspaceThread) {
    await shutdownControlStoreWorkerClient();
  }
  await openAdmittedTestNanoHost(coreDb);
  nativeFixtures.set(
    coreDb,
    new Database(serverStoragePath(dataRoot, 'nanohost'), { fileMustExist: true })
  );
  const entry = createSchedulerAdmissionEntry(coreDb, {
    backendId: 'nanohost',
    triggerActor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
    profileRef: 'profile_worker',
    queueEntryId: 'queue_backend_session',
    requestedAgentId: 'agent_codex_host',
    threadId: testEntityId('th', 'thread_backend_session'),
    turnId: 'tu_00000000-0000-7a07-9f58-6d0e7a18a11c',
    inputRef: schedulerFixtureInput(
      'ws_00000000-0000-7000-8000-000000000001',
      'tu_00000000-0000-7a07-9f58-6d0e7a18a11c',
      'Run worker'
    ),
    workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    now: () => '2026-07-15T00:00:01.000Z',
  });
  const attemptCreatedAt = options?.seedWorkspaceThread
    ? new Date().toISOString()
    : '2026-07-15T00:00:02.000Z';
  recordTestExecutionAttempt(coreDb, {
    entry,
    attemptId: testEntityId('attempt', 'lease_backend_session'),
    launchId: 'launch_00000000-0000-741c-b104-26abc3a228bc',
    inputRef: 'aepsnap_backend_session',
    bindingRef: 'lease-binding:lease_backend_session',
    sessionCompatibilityKey: 'fixture-compatibility',
    now: () => attemptCreatedAt,
  });
  const target = fixtureTarget(coreDb, {
    kind: 'allocate',
    deploymentId: 'deployment-test',
    identityId: 'nanohost-test',
    observedAt: '2026-07-15T00:00:02.500Z',
    targetId: 'runtime-target-test',
  });
  fixtureTarget(coreDb, {
    kind: 'ready',
    connectionGeneration: target.connectionGeneration,
    deploymentId: target.deploymentId,
    identityId: target.identityId,
    targetId: target.targetId,
    freshEmpty: true,
    observedAt: '2026-07-15T00:00:02.750Z',
    physicalEpoch: EPOCH_A,
    receiptStoreId: TEST_CREATE_RECEIPT_STORE_ID,
    predecessorFenced: true,
    ready: true,
  });
  return coreDb;
}

/** Returns the canonical materializing insert input. */
function materializingInput() {
  return {
    backendLineage: {
      buildArgumentsDigest: 'sha256:arguments',
      buildContextDigest: 'sha256:context',
      buildInputDigest: 'sha256:dockerfile',
      kind: 'build',
      resultingImageDigest: 'sha256:image',
    },
    backendVersion: '0.0.99',
    identity: {
      launchId: 'launch_00000000-0000-741c-b104-26abc3a228bc',
      backendKind: 'openshell',
      backendSessionId: testEntityId('sbxi', 'backend_session'),
      deploymentId: 'deployment-test',
      packageSnapshotId: 'aepsnap_backend_session',
      runtimeTargetId: 'runtime-target-test',
      stagingDirectoryRef: 'server/runtime/worker-backend-sessions/aepsnap_backend_session',
      transientProviderInstanceId: 'okp-deployment-test-worker-inference-backend-session',
    },
    lineage: {
      threadId: testEntityId('th', 'thread_backend_session'),
      turnId: 'tu_00000000-0000-7a07-9f58-6d0e7a18a11c',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    },
    now: () => '2026-07-15T00:00:03.000Z',
    sandboxBindingRef: 'lease-binding:lease_backend_session',
  } as const;
}

it('pins an explicit compute-only original before Workspace Create', async () => {
  const attachment = { kind: 'compute-only' } as const;
  const coreDb = await createFixture();
  const base = materializingInput();
  const selectedGeneration = readWorkspaceLifecycle(
    coreDb.sqlite,
    base.lineage.workspaceId
  )?.generation;
  if (!selectedGeneration) throw new Error('Test Workspace lifecycle has no generation.');
  const incarnationId = 'sbxi_019af584-1234-7abc-8123-456789abcdef';
  const input = {
    ...base,
    identity: {
      ...base.identity,
      backendSessionId: nanoHostBackendSessionId(incarnationId, base.identity.packageSnapshotId),
    },
    originalReservation: {
      dbGeneration: selectedGeneration,
      incarnationId,
      sandboxId: nanoHostSandboxId(incarnationId),
      attachment,
    },
  };
  await expect(
    recordWorkerBackendSessionMaterializing(coreDb, {
      ...input,
      originalReservation: { ...input.originalReservation, dbGeneration: selectedGeneration + 1 },
    })
  ).rejects.toThrow('no matching active Workspace generation');
  await expect(
    recordWorkerBackendSessionMaterializing(coreDb, {
      ...input,
      lineage: { ...input.lineage, workspaceId: testEntityId('ws', 'absent-placement') },
    })
  ).rejects.toThrow('execution attempt binding does not match');
  const session = await recordWorkerBackendSessionMaterializing(coreDb, input);
  const ref = `worker_backend_sessions:${session.attemptId}`;
  const persisted = readNanoHostOriginalPlacement(backendFixtureDb(coreDb), ref);
  expect(persisted).toMatchObject({
    ...input.originalReservation,
    originalPlacementRef: ref,
    hostId: 'nanohost-test',
    hostStoreId: TEST_CREATE_RECEIPT_STORE_ID,
    targetId: base.identity.runtimeTargetId,
    deploymentId: base.identity.deploymentId,
    originalEpoch: EPOCH_A,
  });
  await expect(recordWorkerBackendSessionMaterializing(coreDb, input)).resolves.toEqual(session);
  await expect(
    recordWorkerBackendSessionMaterializing(coreDb, {
      ...input,
      originalReservation: {
        ...input.originalReservation,
        attachment: {
          kind: 'attached',
          volumeId: 'foreign-volume',
          volumeGeneration: 1,
          storageRef: 'foreign-ref',
          attachmentGeneration: 1,
        },
      },
    })
  ).rejects.toThrow('only by the V1 reserve');

  const workspace = openWorkspaceDb(coreDb.dataRoot, base.lineage.workspaceId);
  try {
    applyScopedMigrations(workspace);
    const attempt = attemptActionOwners.requireSchedulerExecutionAttempt(coreDb, session.attemptId);
    expect(
      readCreateOrReservationOccurrence(workspace, selectedGeneration, attempt, persisted!)
    ).toEqual({
      placement: persisted,
      originalCreateOrReservationRef: ref,
      create: null,
    });
    expect(() =>
      readCreateOrReservationOccurrence(workspace, selectedGeneration + 1, attempt, persisted!)
    ).toThrow('foreign Workspace');
  } finally {
    workspace.sqlite.close();
  }
});

it('rolls back V1 on a pin abort or foreign incarnation, then refuses a second atomic pin', async () => {
  const coreDb = await createFixture({ seedWorkspaceThread: true });
  const base = materializingInput();
  const incarnationId = 'sbxi_019af584-1234-7abc-8123-456789abcdef';
  const session = await recordWorkerBackendSessionMaterializing(coreDb, {
    ...base,
    identity: {
      ...base.identity,
      backendSessionId: nanoHostBackendSessionId(incarnationId, base.identity.packageSnapshotId),
    },
  });
  const ref = `worker_backend_sessions:${session.attemptId}`;
  const target = getNanoHostRuntimeTarget(backendFixtureDb(coreDb), session.runtimeTargetId)!;
  const workspace = openWorkspaceDb(coreDb.dataRoot, session.workspaceId);
  try {
    applyScopedMigrations(workspace);
    await openTestNativeWorkspace(workspace);
  } finally {
    workspace.sqlite.close();
  }
  const workspaceConfigRoot = join(coreDb.dataRoot, 'workspaces', session.workspaceId, 'config');
  mkdirSync(workspaceConfigRoot, { recursive: true });
  writeFileSync(
    join(workspaceConfigRoot, 'workspace.jsonc'),
    JSON.stringify({
      schemaVersion: 1,
      workspace: {
        name: 'Backend pin fixture',
        policy: { mediation: EMPTY_POLICY_DOCUMENT },
      },
    })
  );
  const configManager = createRuntimeConfigManager({ dataRoot: coreDb.dataRoot });
  await configManager.bindNativePolicyPublication(coreDb);
  const { value } = await reopenAdmittedTestNanoHost(coreDb);
  const authorizeContributors: WorkerStorageAudienceSelection['authorizeContributors'] = async (
    listed
  ) => {
    const result = await value.owner.readSnapshot('nanohost.core-workspace-storage-audience', [
      session.workspaceId,
      {
        workspaceId: session.workspaceId,
        threadId: session.threadId,
        turnId: session.turnId,
        launchId: session.launchId,
        packageSnapshotId: session.packageSnapshotId,
        agentId: 'agent_codex_host',
        triggerActor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
      },
      EMPTY_POLICY_DOCUMENT,
      listed.map(({ workspaceId, threadId, contributorRef }) => ({
        workspaceId,
        threadId,
        contributorRef,
      })),
    ]);
    if (result.state !== 'ready') throw new Error(`NanoHost audience read: ${result.reason}`);
    return result.value;
  };
  const storageRef = testEntityId('wst', 'atomic-original-reserve');
  const reserve = (selectedStorageRef = storageRef, selectedIncarnation = incarnationId) =>
    createAndReserveWorkerStorageAttachment(
      coreDb,
      {
        launchId: session.launchId,
        authorizeContributors,
        deploymentId: session.deploymentId,
        storageRef: selectedStorageRef,
        sandboxBindingRef: `binding-${selectedIncarnation}`,
        sandboxAllocation: {
          sandboxRuntimeId: selectedIncarnation,
          sandboxBindingRef: `binding-${selectedIncarnation}`,
          sandboxIntegrationBindingRef: `integration-${selectedIncarnation}`,
          sandboxCompatibilityKey: 'fixture-compatibility',
          originPhysicalEpoch: EPOCH_A,
          imageDigest: `sha256:${'a'.repeat(64)}`,
          createRequestId: `create-${selectedIncarnation}`,
          allocDeadlineAt: '2026-11-21T00:05:00.000Z',
          maxActiveTurns: 1,
        },
        layout: {
          family: 'openkit-worker',
          version: '1',
          uid: 1000,
          gid: 1000,
          workingDirectory: '/workspace',
          platform: { architecture: 'amd64', os: 'linux' },
          targets: [{ target: '/workspace' }],
        },
        purpose: 'work',
        responsibleUserId: 'usr_00000000-0000-7000-8000-000000000001',
        runtimeTargetId: session.runtimeTargetId,
        threadId: session.threadId,
        workspaceId: session.workspaceId,
      },
      {
        attemptId: session.attemptId,
        reservation: {
          incarnationId: selectedIncarnation,
          sandboxId: nanoHostSandboxId(selectedIncarnation),
        },
        target,
        readSnapshot: value.owner.readSnapshot,
        write: value.owner.writeStorageAttachment,
        expectedAttempt: { expectedAttemptBackendId: 'nanohost' },
      }
    );
  const placement = () => readNanoHostOriginalPlacement(backendFixtureDb(coreDb), ref);
  const binding = (selectedStorageRef = storageRef) =>
    getWorkerStorageBinding(backendFixtureDb(coreDb), { storageRef: selectedStorageRef });

  await mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
    sqlite.exec(`CREATE TRIGGER fixture_abort_reservation_pin
    BEFORE UPDATE OF original_placement_json ON worker_backend_sessions
    BEGIN SELECT RAISE(ABORT, 'fixture aborted M4 pin'); END`)
  );
  await expect(reserve()).rejects.toThrow();
  expect(binding()).toBeNull();
  expect(placement()).toBeNull();
  await mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
    sqlite.exec('DROP TRIGGER fixture_abort_reservation_pin')
  );

  await expect(reserve(storageRef, 'sbxi_019af584-9999-7abc-8123-456789abcdef')).rejects.toThrow(
    'Original Sandbox placement conflicts with its creator.'
  );
  expect(binding()).toBeNull();
  expect(placement()).toBeNull();

  const reserved = await reserve();
  // SC-36/V1: a successful pin holds an Attached Volume for the Allocating Sandbox.
  expect(reserved).toMatchObject({
    state: 'attached',
    currentSandboxBindingRef: `binding-${incarnationId}`,
  });
  const original = placement();
  expect(original).toMatchObject({
    incarnationId,
    attachment: {
      kind: 'attached',
      volumeId: storageRef,
      volumeGeneration: reserved.attachmentGeneration,
      storageRef,
      attachmentGeneration: reserved.attachmentGeneration,
    },
  });
  const secondRef = testEntityId('wst', 'atomic-original-second');
  await expect(reserve(secondRef)).rejects.toThrow();
  expect(binding(secondRef)).toBeNull();
  expect(binding()).toEqual(reserved);
  expect(placement()).toEqual(original);
});

it('does not turn a materializing row without V1 evidence into positive placement proof', async () => {
  const coreDb = await createFixture();
  const session = await recordWorkerBackendSessionMaterializing(coreDb, materializingInput());
  const ref = `worker_backend_sessions:${session.attemptId}`;
  expect(readNanoHostOriginalPlacement(backendFixtureDb(coreDb), ref)).toBeNull();
  expect(getWorkerBackendSession(backendFixtureDb(coreDb), session.attemptId)?.state).toBe(
    'materializing'
  );
});

/** Stores the exact no-input AEP used by the admitted Workspace handoff check. */
async function seedEmptyBackendHandoff(coreDb: CoreDb) {
  const { identity, lineage } = materializingInput();
  const triggerActor = {
    kind: 'user' as const,
    id: 'usr_00000000-0000-7000-8000-000000000001',
  };
  const snapshot = await resolveAgentEnvironmentPackage({
    captureCoverage: { scope: 'server', value: 'off' },
    agentSetup: createTestAgentSetup(),
    launchId: identity.launchId,
    backend: { kind: 'openshell' },
    createdAt: '2026-07-15T00:00:02.000Z',
    requestId: 'request-backend-session-handoff',
    triggerActor,
    turn: {
      id: lineage.turnId,
      threadId: lineage.threadId,
      owner: { kind: 'workspace', workspaceId: lineage.workspaceId },
      triggerActor,
      items: [],
      status: 'running',
      error: null,
      configVersion: null,
      startedAt: '2026-07-15T00:00:01.000Z',
      completedAt: null,
      durationMs: null,
    },
    workspaceCwd: '/workspace',
    workspaceRoots: [],
  });
  const workspace = openWorkspaceDb(coreDb.dataRoot, lineage.workspaceId);
  try {
    applyScopedMigrations(workspace);
    recordAgentEnvironmentPackageSnapshot(workspace, {
      createdAt: '2026-07-15T00:00:02.000Z',
      environmentPackage: { ...snapshot, snapshotId: identity.packageSnapshotId },
    });
  } finally {
    workspace.sqlite.close();
  }
}

/** Uses the admitted Native Sandbox identity for launch fixtures. */
function launchMaterializingInput() {
  const input = materializingInput();
  return { ...input, identity: { ...input.identity, transientProviderInstanceId: null } };
}

/** Queues the exact admitted submission and leaves its deciding dispatch to the case. */
async function prepareBackendLaunch(
  coreDb: CoreDb,
  attemptId: string,
  timestamp: string,
  submittedAt = '2026-07-15T00:00:04.500Z'
) {
  const { identity, lineage, sandboxBindingRef } = launchMaterializingInput();
  const storage = await reopenAdmittedTestNanoHost(coreDb);
  const { owner } = storage.value;
  const workspace = openWorkspaceDb(coreDb.dataRoot, lineage.workspaceId);
  try {
    await openTestNativeWorkspace(workspace);
  } finally {
    workspace.sqlite.close();
  }
  const { attempt } = await owner.firstSubmission({ attemptId, observedAt: submittedAt });
  if (!attempt.deadline) throw new Error('Backend launch fixture requires a submitted grant.');

  const harnessInstanceId = 'fixture-backend-harness';
  const sandboxIntegrationBindingRef = 'fixture-backend-integration';
  const harnessHandleId = 'fixture-backend-session-binding';
  await createTestHarnessOnReadySandbox(coreDb, owner, {
    adapterId: 'codex',
    adapterVersion: 'fixture',
    harnessBindingRef: 'fixture-backend-harness-binding',
    harnessCompatibilityKey: 'b'.repeat(64),
    harnessInstanceId,
    imageDigest: `sha256:${'c'.repeat(64)}`,
    originPhysicalEpoch: EPOCH_A,
    runtimeTargetId: identity.runtimeTargetId,
    sandboxBindingRef,
    sandboxCompatibilityKey: 'd'.repeat(64),
    sandboxIntegrationBindingRef,
    sandboxRuntimeId: identity.backendSessionId,
    timestamp,
  });
  await openNanoHostHarnessHandle(owner, {
    bindingCompatibilityKey: 'e'.repeat(64),
    launchId: identity.launchId,
    harnessHandleId,
    effectiveSetupGeneration: 1,
    harnessInstanceId,
    threadId: lineage.threadId,
    workspaceId: lineage.workspaceId,
    timestamp,
  });
  sandboxFixture(coreDb)(
    'join',
    testHarnessJoin({
      ...lineage,
      attemptId,
      launchId: identity.launchId,
      harnessHandleId,
      harnessInstanceId,
      harnessSequence: 0,
      timestamp,
      sandboxRuntimeId: identity.backendSessionId,
      originalLaunchRef: identity.launchId,
      agentId: 'agent_codex_host',
    })
  );
  await queueTestPreparedHarnessOperation(
    coreDb,
    {
      body: {
        ...lineage,
        aepRef: '/openkit/sessions/backend/config/package.json',
        launchId: identity.launchId,
        harnessHandleId,
        contextPackageId: `ctxpkg_${lineage.turnId}`,
        contextRef: '/openkit/sessions/backend/context',
        deadline: attempt.deadline,
        leaseId: attemptId,
        packageSnapshotId: identity.packageSnapshotId,
        turnSequence: 0,
      },
      harnessInstanceId,
      operation: 'turn.start',
      timestamp,
    },
    owner.harnessTurnLifecycle
  );

  return async (now?: () => string) => {
    const command = await owner.harnessTurnLifecycle.dispatch({
      sandboxIntegrationBindingRef,
      now,
    });
    if (command?.operation !== 'turn.start')
      throw new Error('Backend launch fixture has no dispatched Turn start.');
    return await readAdmittedBackendSession(coreDb, attemptId);
  };
}

describe('worker backend sessions', () => {
  it.each(['reference', 'build'] as const)(
    'reads retained %s lineage annotations without reminting or rewriting identity',
    async (kind) => {
      const coreDb = await createFixture();
      try {
        const input = materializingInput();
        const original = await recordWorkerBackendSessionMaterializing(coreDb, {
          ...input,
          backendLineage:
            kind === 'reference'
              ? { kind: 'reference', imageRef: 'registry.example/worker@sha256:image' }
              : input.backendLineage,
        });
        const retained = JSON.stringify({
          ...original.backendLineage,
          description: { source: 'build annotation' },
        });
        backendFixtureDb(coreDb)
          .sqlite.prepare(
            'UPDATE worker_backend_sessions SET backend_lineage_json = ? WHERE attempt_id = ?'
          )
          .run(retained, original.attemptId);
        expect(getWorkerBackendSession(backendFixtureDb(coreDb), original.attemptId)).toEqual(
          original
        );
        expect(
          backendFixtureDb(coreDb)
            .sqlite.prepare(
              'SELECT backend_lineage_json AS bytes FROM worker_backend_sessions WHERE attempt_id = ?'
            )
            .get(original.attemptId)
        ).toEqual({ bytes: retained });
      } finally {
        coreDb.sqlite.close();
      }
    }
  );

  it.each([
    { imageRef: 'registry.example/worker', kind: 'future-lineage' },
    { imageRef: 'registry.example/worker', requiredFeatures: ['future-proof'] },
    {
      buildArgumentsDigest: 'sha256:arguments',
      buildContextDigest: 'sha256:context',
      buildInputDigest: 'sha256:input',
      resultingImageDigest: null,
    },
  ])(
    'refuses unknown or invalid required retained backend lineage %# without rewriting it',
    async (lineage) => {
      const coreDb = await createFixture();
      try {
        const original = await recordWorkerBackendSessionMaterializing(
          coreDb,
          materializingInput()
        );
        const retained = JSON.stringify(lineage);
        backendFixtureDb(coreDb)
          .sqlite.prepare(
            'UPDATE worker_backend_sessions SET backend_lineage_json = ? WHERE attempt_id = ?'
          )
          .run(retained, original.attemptId);
        expect(() =>
          getWorkerBackendSession(backendFixtureDb(coreDb), original.attemptId)
        ).toThrow();
        expect(
          backendFixtureDb(coreDb)
            .sqlite.prepare(
              'SELECT backend_lineage_json AS bytes FROM worker_backend_sessions WHERE attempt_id = ?'
            )
            .get(original.attemptId)
        ).toEqual({ bytes: retained });
      } finally {
        coreDb.sqlite.close();
      }
    }
  );

  it('persists v1 package-scoped identity before materialization and accepts exact replay', async () => {
    const coreDb = await createFixture();

    try {
      const first = await recordWorkerBackendSessionMaterializing(coreDb, materializingInput());
      const replay = await recordWorkerBackendSessionMaterializing(coreDb, materializingInput());

      expect(first).toEqual({
        launchId: 'launch_00000000-0000-741c-b104-26abc3a228bc',
        backendKind: 'openshell',
        deploymentId: 'deployment-test',
        backendLineage: {
          buildArgumentsDigest: 'sha256:arguments',
          buildContextDigest: 'sha256:context',
          buildInputDigest: 'sha256:dockerfile',
          resultingImageDigest: 'sha256:image',
        },
        backendVersion: '0.0.99',
        backendSessionId: testEntityId('sbxi', 'backend_session'),
        createdAt: '2026-07-15T00:00:03.000Z',
        attemptId: testEntityId('attempt', 'lease_backend_session'),
        packageSnapshotId: 'aepsnap_backend_session',
        originPhysicalEpoch: EPOCH_A,
        physicalCleanedAt: null,
        runtimeTargetId: 'runtime-target-test',
        sandboxBindingRef: 'lease-binding:lease_backend_session',
        stagingDirectoryRef: 'server/runtime/worker-backend-sessions/aepsnap_backend_session',
        transientProviderInstanceId: 'okp-deployment-test-worker-inference-backend-session',
        workspaceHandoffState: 'pending',
        state: 'materializing',
        threadId: testEntityId('th', 'thread_backend_session'),
        turnId: 'tu_00000000-0000-7a07-9f58-6d0e7a18a11c',
        updatedAt: '2026-07-15T00:00:03.000Z',
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      });
      expect(replay).toEqual(first);
      expect(getWorkerBackendSession(backendFixtureDb(coreDb), first.attemptId)).toEqual(first);
      expect(
        backendFixtureDb(coreDb)
          .sqlite.prepare('SELECT schema_version AS schemaVersion FROM worker_backend_sessions')
          .get()
      ).toEqual({ schemaVersion: 1 });
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('refuses an unknown backend version before lineage decode, replay or lifecycle updates', async () => {
    const coreDb = await createFixture();
    try {
      const original = await recordWorkerBackendSessionMaterializing(coreDb, materializingInput());
      backendFixtureDb(coreDb)
        .sqlite.prepare(`UPDATE worker_backend_sessions SET schema_version = 2,
        backend_lineage_json = '{' WHERE attempt_id = ?`)
        .run(original.attemptId);
      backendFixtureDb(
        coreDb
      ).sqlite.exec(`CREATE TRIGGER reject_unsupported_backend_update BEFORE UPDATE ON worker_backend_sessions
        BEGIN SELECT RAISE(FAIL, 'Unsupported backend reached an UPDATE'); END`);
      expect(() => getWorkerBackendSession(backendFixtureDb(coreDb), original.attemptId)).toThrow(
        'Unsupported retained record format.'
      );
      await expect(
        recordWorkerBackendSessionMaterializing(coreDb, materializingInput())
      ).rejects.toThrow('Unsupported retained record format.');
      await expect(
        transitionWorkerBackendSessionState(coreDb, {
          attemptId: original.attemptId,
          fromState: 'materializing',
          toState: 'materialized',
        })
      ).rejects.toThrow('Unsupported retained record format.');
      await expect(
        markWorkerBackendWorkspaceHandoffComplete(coreDb, { attemptId: original.attemptId })
      ).rejects.toThrow('Unsupported retained record format.');
      await expect(
        markWorkerBackendSessionLaunching(coreDb, { attemptId: original.attemptId })
      ).rejects.toThrow('Unsupported retained record format.');
      expect(
        backendFixtureDb(coreDb)
          .sqlite.prepare(`SELECT schema_version AS schemaVersion, backend_lineage_json, state,
        workspace_handoff_state FROM worker_backend_sessions WHERE attempt_id = ?`)
          .get(original.attemptId)
      ).toEqual({
        schemaVersion: 2,
        backend_lineage_json: '{',
        state: original.state,
        workspace_handoff_state: original.workspaceHandoffState,
      });
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('retains the pre-effect origin across same-Epoch reconnect and rejects a different Epoch', async () => {
    const coreDb = await createFixture();
    try {
      expect(
        (await recordWorkerBackendSessionMaterializing(coreDb, materializingInput()))
          .originPhysicalEpoch
      ).toBe(EPOCH_A);
      const successor = fixtureTarget(coreDb, {
        kind: 'allocate',
        deploymentId: 'deployment-test',
        identityId: 'nanohost-test',
        observedAt: '2026-07-15T00:00:04.000Z',
        targetId: 'runtime-target-test',
      });
      await expect(
        recordWorkerBackendSessionMaterializing(coreDb, materializingInput())
      ).rejects.toThrow(/physical Epoch authority/i);
      fixtureTarget(coreDb, {
        kind: 'ready',
        connectionGeneration: successor.connectionGeneration,
        deploymentId: successor.deploymentId,
        identityId: successor.identityId,
        targetId: successor.targetId,
        freshEmpty: true,
        observedAt: '2026-07-15T00:00:05.000Z',
        physicalEpoch: EPOCH_A,
        receiptStoreId: TEST_CREATE_RECEIPT_STORE_ID,
        predecessorFenced: true,
        ready: true,
      });
      expect(
        (await recordWorkerBackendSessionMaterializing(coreDb, materializingInput()))
          .originPhysicalEpoch
      ).toBe(EPOCH_A);
      const replacement = fixtureTarget(coreDb, {
        kind: 'allocate',
        deploymentId: 'deployment-test',
        identityId: 'nanohost-test',
        observedAt: '2026-07-15T00:00:06.000Z',
        targetId: 'runtime-target-test',
      });
      fixtureTarget(coreDb, {
        kind: 'ready',
        connectionGeneration: replacement.connectionGeneration,
        deploymentId: replacement.deploymentId,
        identityId: replacement.identityId,
        targetId: replacement.targetId,
        freshEmpty: true,
        observedAt: '2026-07-15T00:00:07.000Z',
        physicalEpoch: EPOCH_B,
        receiptStoreId: TEST_CREATE_RECEIPT_STORE_ID,
        predecessorFenced: true,
        ready: true,
      });
      await expect(
        recordWorkerBackendSessionMaterializing(coreDb, materializingInput())
      ).rejects.toThrow(/identity conflicts|physical Epoch/i);
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('rejects a conflicting identity or lease lineage', async () => {
    const coreDb = await createFixture();

    try {
      await recordWorkerBackendSessionMaterializing(coreDb, materializingInput());

      await expect(
        recordWorkerBackendSessionMaterializing(coreDb, {
          ...materializingInput(),
          identity: {
            ...materializingInput().identity,
            backendSessionId: 'sbxi_01890f3e-0000-7000-8000-000000000002',
          },
        })
      ).rejects.toThrow('Worker backend session identity conflicts with its durable lease.');
      await expect(
        recordWorkerBackendSessionMaterializing(coreDb, {
          ...materializingInput(),
          identity: {
            ...materializingInput().identity,
            runtimeTargetId: 'runtime-target-changed',
          },
        })
      ).rejects.toThrow(/physical Epoch authority/i);
      await expect(
        recordWorkerBackendSessionMaterializing(coreDb, {
          ...materializingInput(),
          backendLineage: {
            ...materializingInput().backendLineage,
            resultingImageDigest: 'sha256:changed-image',
          },
        })
      ).rejects.toThrow('Worker backend session identity conflicts with its durable lease.');
      await expect(
        recordWorkerBackendSessionMaterializing(coreDb, {
          ...materializingInput(),
          identity: {
            ...materializingInput().identity,
            transientProviderInstanceId: 'provider-conflict',
          },
        })
      ).rejects.toThrow('Worker backend session identity conflicts with its durable lease.');
      await expect(
        recordWorkerBackendSessionMaterializing(coreDb, {
          ...materializingInput(),
          lineage: {
            ...materializingInput().lineage,
            turnId: 'tu_00000000-0000-7e18-a597-336d92a699e9',
          },
        })
      ).rejects.toThrow('execution attempt binding does not match worker backend session lineage.');
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('rejects a physical plan from another lease lineage before anchoring either identity', async () => {
    const coreDb = await createFixture();

    try {
      await expect(
        recordWorkerBackendSessionMaterializing(coreDb, {
          ...materializingInput(),
          identity: {
            ...materializingInput().identity,
            launchId: 'launch_00000000-0000-7f97-a9ca-e375aab5a2da',
            packageSnapshotId: 'aepsnap_plan_from_another_lease',
          },
        })
      ).rejects.toThrow('execution attempt binding does not match worker backend session lineage.');
      expect(
        getWorkerBackendSession(
          backendFixtureDb(coreDb),
          testEntityId('attempt', 'lease_backend_session')
        )
      ).toBeNull();
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('rejects terminal or deadline-expired leases before recording an external-effect identity', async () => {
    const terminalDb = await createFixture();
    const expiredDb = await createFixture();

    try {
      attemptActionOwners.closeSchedulerExecutionAttemptWithoutEffects(terminalDb, {
        attemptId: testEntityId('attempt', 'lease_backend_session'),
        cause: 'turn-failed-before-materialization',
        noOutstandingEffects: true,
      });
      // Native materialization precedes the submit operation; its live window is the startup budget.
      await expect(
        recordWorkerBackendSessionMaterializing(terminalDb, materializingInput())
      ).rejects.toThrow('execution attempt is not live for worker backend materialization.');
      await expect(
        recordWorkerBackendSessionMaterializing(expiredDb, {
          ...materializingInput(),
          now: () => '2026-07-15T02:00:03.000Z',
        })
      ).rejects.toThrow('execution attempt is not live for worker backend materialization.');
      expect(
        getWorkerBackendSession(
          backendFixtureDb(terminalDb),
          testEntityId('attempt', 'lease_backend_session')
        )
      ).toBeNull();
      expect(
        getWorkerBackendSession(
          backendFixtureDb(expiredDb),
          testEntityId('attempt', 'lease_backend_session')
        )
      ).toBeNull();
    } finally {
      terminalDb.sqlite.close();
      expiredDb.sqlite.close();
    }
  });

  it.each([
    ['terminal', '2026-07-15T00:00:04.000Z'],
    ['deadline-expired', '2026-07-15T02:00:03.000Z'],
  ] as const)(
    'rejects an exact anchor replay after its lease becomes %s',
    async (condition, now) => {
      const coreDb = await createFixture();

      try {
        await recordWorkerBackendSessionMaterializing(coreDb, materializingInput());
        if (condition === 'terminal') {
          coreDb.sqlite
            .prepare(
              "UPDATE scheduler_execution_attempts SET phase = 'closing' WHERE attempt_id = ?"
            )
            .run(testEntityId('attempt', 'lease_backend_session'));
        }

        await expect(
          recordWorkerBackendSessionMaterializing(coreDb, {
            ...materializingInput(),
            now: () => now,
          })
        ).rejects.toThrow('execution attempt is not live for worker backend materialization.');
        expect(
          getWorkerBackendSession(
            backendFixtureDb(coreDb),
            testEntityId('attempt', 'lease_backend_session')
          )
        ).toMatchObject({
          state: 'materializing',
        });
      } finally {
        coreDb.sqlite.close();
      }
    }
  );

  // Binding reuse and N=1 are tested at Native enqueue in custody-warm-switch-witnesses.test.ts.
  it('gives one lease exclusive ownership of a transient provider', async () => {
    const coreDb = await createFixture();

    try {
      await recordWorkerBackendSessionMaterializing(coreDb, materializingInput());

      expect(() =>
        backendFixtureDb(coreDb)
          .sqlite.prepare(
            `INSERT INTO worker_backend_sessions (
               attempt_id, workspace_id, thread_id, turn_id, launch_id,
               package_snapshot_id, backend_kind, deployment_id, backend_version,
               runtime_target_id, origin_physical_epoch, backend_lineage_json, sandbox_binding_ref,
               backend_session_id, staging_directory_ref, transient_provider_instance_id,
               workspace_handoff_state,
               state, created_at, updated_at
             )
             SELECT 'attempt_00000000-0000-7000-8000-000000000973', 'ws_00000000-0000-71f5-922f-6fd42f52f580', 'th_00000000-0000-7000-8000-000000000972', 'tu_00000000-0000-7e18-a597-336d92a699e9', 'launch_00000000-0000-7436-9246-ac6dd3ca3fe4',
                    'aepsnap_provider_other', backend_kind, deployment_id, backend_version,
                    runtime_target_id, origin_physical_epoch, backend_lineage_json, 'lease-binding:lease-provider-other',
                    'openkit-as_other',
                    'server/runtime/worker-backend-sessions/aepsnap_provider_other',
                    transient_provider_instance_id, workspace_handoff_state,
                    state, created_at, updated_at
             FROM worker_backend_sessions
             WHERE attempt_id = '${testEntityId('attempt', 'lease_backend_session')}'`
          )
          .run()
      ).toThrow(/UNIQUE constraint failed/);
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('rejects replay once the anchored lifecycle has advanced beyond materializing', async () => {
    const coreDb = await createFixture();

    try {
      await recordWorkerBackendSessionMaterializing(coreDb, materializingInput());
      await transitionWorkerBackendSessionState(coreDb, {
        fromState: 'materializing',
        attemptId: testEntityId('attempt', 'lease_backend_session'),
        toState: 'materialized',
      });
      await seedEmptyBackendHandoff(coreDb);
      expect(
        await markWorkerBackendWorkspaceHandoffComplete(coreDb, {
          attemptId: testEntityId('attempt', 'lease_backend_session'),
          now: () => '2026-07-15T00:00:04.500Z',
        })
      ).toMatchObject({ workspaceHandoffState: 'complete' });

      await expect(
        recordWorkerBackendSessionMaterializing(coreDb, materializingInput())
      ).rejects.toThrow('Worker backend session is not materializing.');
    } finally {
      coreDb.sqlite.close();
    }
  });

  it.each([
    'shared Sandbox',
    'package_snapshot_id',
    'staging_directory_ref',
    'transient_provider_instance_id',
  ] as const)('isolates package ownership for %s on the same Sandbox', async (collision) => {
    const coreDb = await createFixture();
    const first = materializingInput();
    await recordWorkerBackendSessionMaterializing(coreDb, first);
    // This is a constraint probe on the owning table. Roll the probe back even on success.
    const sqlite = backendFixtureDb(coreDb).sqlite;
    const probe = () =>
      sqlite
        .prepare(`INSERT INTO worker_backend_sessions (
        attempt_id,workspace_id,thread_id,turn_id,launch_id,
        package_snapshot_id,backend_kind,deployment_id,backend_version,
        runtime_target_id,origin_physical_epoch,backend_lineage_json,sandbox_binding_ref,backend_session_id,
        staging_directory_ref,transient_provider_instance_id,workspace_handoff_state,
        state,created_at,updated_at)
        SELECT ?,workspace_id,?,?,?, ?,backend_kind,deployment_id,backend_version,
        runtime_target_id,origin_physical_epoch,backend_lineage_json,sandbox_binding_ref,backend_session_id,
        ?,?,workspace_handoff_state,state,created_at,updated_at
        FROM worker_backend_sessions WHERE attempt_id=?`)
        .run(
          testEntityId('attempt', 'other'),
          testEntityId('th', 'other'),
          testEntityId('tu', 'other'),
          testEntityId('launch', 'other'),
          collision === 'package_snapshot_id' ? first.identity.packageSnapshotId : 'aepsnap_other',
          collision === 'staging_directory_ref'
            ? first.identity.stagingDirectoryRef
            : 'server/runtime/worker-backend-sessions/aepsnap_other',
          collision === 'transient_provider_instance_id'
            ? first.identity.transientProviderInstanceId
            : 'okp-deployment-test-other',
          testEntityId('attempt', 'lease_backend_session')
        );
    sqlite.exec('SAVEPOINT ownership_probe');
    try {
      if (collision === 'shared Sandbox') expect(probe().changes).toBe(1);
      else expect(probe).toThrow(`UNIQUE constraint failed: worker_backend_sessions.${collision}`);
    } finally {
      sqlite.exec('ROLLBACK TO ownership_probe; RELEASE ownership_probe');
    }
  });

  it('uses compare-and-set transitions for cleanup and retry', async () => {
    const coreDb = await createFixture();

    try {
      await recordWorkerBackendSessionMaterializing(coreDb, materializingInput());
      await transitionWorkerBackendSessionState(coreDb, {
        fromState: 'materializing',
        attemptId: testEntityId('attempt', 'lease_backend_session'),
        now: () => '2026-07-15T00:00:04.000Z',
        toState: 'cleanup-pending',
      });
      await transitionWorkerBackendSessionState(coreDb, {
        fromState: 'cleanup-pending',
        attemptId: testEntityId('attempt', 'lease_backend_session'),
        now: () => '2026-07-15T00:00:05.000Z',
        toState: 'cleanup-failed',
      });
      await transitionWorkerBackendSessionState(coreDb, {
        fromState: 'cleanup-failed',
        attemptId: testEntityId('attempt', 'lease_backend_session'),
        now: () => '2026-07-15T00:00:06.000Z',
        toState: 'cleanup-pending',
      });
      expect(
        await transitionWorkerBackendSessionState(coreDb, {
          fromState: 'cleanup-pending',
          attemptId: testEntityId('attempt', 'lease_backend_session'),
          now: () => '2026-07-15T00:00:07.000Z',
          toState: 'physical-cleaned',
        })
      ).toMatchObject({
        physicalCleanedAt: '2026-07-15T00:00:07.000Z',
        state: 'physical-cleaned',
        updatedAt: '2026-07-15T00:00:07.000Z',
      });
      expect(
        await transitionWorkerBackendSessionState(coreDb, {
          fromState: 'physical-cleaned',
          attemptId: testEntityId('attempt', 'lease_backend_session'),
          now: () => '2026-07-15T00:00:08.000Z',
          toState: 'cleaned',
        })
      ).toMatchObject({
        physicalCleanedAt: '2026-07-15T00:00:07.000Z',
        state: 'cleaned',
        updatedAt: '2026-07-15T00:00:08.000Z',
      });
      await expect(
        transitionWorkerBackendSessionState(coreDb, {
          fromState: 'physical-cleaned',
          attemptId: testEntityId('attempt', 'lease_backend_session'),
          toState: 'cleaned',
        })
      ).rejects.toThrow('Worker backend session state changed before transition.');
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('opens the launch gate only while the owning lease remains live', async () => {
    const coreDb = await createFixture();

    try {
      await recordWorkerBackendSessionMaterializing(coreDb, launchMaterializingInput());
      await transitionWorkerBackendSessionState(coreDb, {
        fromState: 'materializing',
        attemptId: testEntityId('attempt', 'lease_backend_session'),
        now: () => '2026-07-15T00:00:04.000Z',
        toState: 'materialized',
      });
      await seedEmptyBackendHandoff(coreDb);
      await markWorkerBackendWorkspaceHandoffComplete(coreDb, {
        attemptId: testEntityId('attempt', 'lease_backend_session'),
        now: () => '2026-07-15T00:00:04.500Z',
      });
      const launch = await prepareBackendLaunch(
        coreDb,
        testEntityId('attempt', 'lease_backend_session'),
        '2026-07-15T00:00:05.000Z'
      );

      expect(await launch(() => '2026-07-15T00:00:05.000Z')).toMatchObject({
        state: 'launching',
        updatedAt: '2026-07-15T00:00:05.000Z',
      });
    } finally {
      coreDb.sqlite.close();
    }
  });

  it.each([
    ['stale lease', '2026-07-15T00:00:05.000Z'],
    ['expired startup deadline', '2026-07-15T00:26:00.000Z'],
  ] as const)(
    'keeps the session materialized when the launch gate rejects a %s',
    async (condition, now) => {
      const coreDb = await createFixture();

      try {
        await recordWorkerBackendSessionMaterializing(coreDb, launchMaterializingInput());
        await transitionWorkerBackendSessionState(coreDb, {
          fromState: 'materializing',
          attemptId: testEntityId('attempt', 'lease_backend_session'),
          now: () => '2026-07-15T00:00:04.000Z',
          toState: 'materialized',
        });
        await seedEmptyBackendHandoff(coreDb);
        await markWorkerBackendWorkspaceHandoffComplete(coreDb, {
          attemptId: testEntityId('attempt', 'lease_backend_session'),
          now: () => '2026-07-15T00:00:04.500Z',
        });
        const launch = await prepareBackendLaunch(
          coreDb,
          testEntityId('attempt', 'lease_backend_session'),
          now
        );
        if (condition === 'stale lease') {
          coreDb.sqlite
            .prepare(
              "UPDATE scheduler_execution_attempts SET phase = 'closing' WHERE attempt_id = ?"
            )
            .run(testEntityId('attempt', 'lease_backend_session'));
        }

        // The deciding Harness dispatch now refuses; its domain text names the stale lineage or the
        // missing current startup authority instead of the retired launch-gate text.
        await expect(launch(() => now)).rejects.toThrow(
          condition === 'stale lease'
            ? 'NanoHost Harness Turn lease lineage conflicts.'
            : 'NanoHost submission has no current original startup authority.'
        );
        expect(
          getWorkerBackendSession(
            backendFixtureDb(coreDb),
            testEntityId('attempt', 'lease_backend_session')
          )
        ).toMatchObject({
          state: 'materialized',
        });
      } finally {
        coreDb.sqlite.close();
      }
    }
  );
});

// The real Worker and SQLite connection remain the producer and consumer of this L2 seam.
// The prelude observes a physical FULL commit and can lose its ACK after that commit.
const backendNativeInterception = vi.hoisted(() => ({
  gate: undefined as SharedArrayBuffer | undefined,
  workers: [] as NativeWorker[],
}));
vi.mock('node:worker_threads', async (load) => {
  const actual = await load<typeof import('node:worker_threads')>();
  return {
    ...actual,
    Worker: class extends actual.Worker {
      constructor(filename: string | URL, options?: import('node:worker_threads').WorkerOptions) {
        if (backendNativeInterception.gate === undefined) {
          super(filename, options);
        } else {
          const require = createRequire(import.meta.url);
          const prelude = `
            const {workerData, parentPort} = require('node:worker_threads');
            const Database = require(workerData.databaseModule);
            const originalExec = Database.prototype.exec;
            const gate = workerData.backendGate;
            let backendWrite = false;
            parentPort.on('message', message => {
              if(message.kind!=='core-write-command')return;
              const value=message.command;
              backendWrite = value.operation === 'backend-session' ||
                (value.operation === 'nanohost-owner' &&
                  (['backend-session', 'backend-session-materialize'].includes(value.mutation.kind) ||
                    (value.mutation.kind === 'harness-turn-lifecycle' &&
                      value.mutation.input.kind === 'operation.dispatch')));
              if (!backendWrite) return;
              Atomics.add(gate, 3, 1);
              if (Atomics.compareExchange(gate, 4, 1, 0) === 1) {
                Atomics.store(gate, 5, 1);
                Atomics.notify(gate, 5);
                if (Atomics.wait(gate, 6, 0, 10000) === 'timed-out') {
                  throw new Error('Native backend deadline crossing was not released.');
                }
              }
            });
            Database.prototype.exec = function(sql) {
              const result = originalExec.call(this, sql);
              if (backendWrite && /^COMMIT$/i.test(sql)) {
                backendWrite = false;
                Atomics.store(gate, 1, this.pragma('synchronous', {simple: true}));
                Atomics.add(gate, 0, 1);
                if (Atomics.load(gate, 2) === 1) process.exit(0);
              }
              return result;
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
              databaseModule: require.resolve('better-sqlite3'),
              backendGate: new Int32Array(backendNativeInterception.gate),
            },
          });
        }
      }

      override postMessage(...args: Parameters<NativeWorker['postMessage']>) {
        const envelope = args[0];
        if (
          backendNativeInterception.gate !== undefined &&
          isCoreWriteWireCommandEnvelope(envelope) &&
          envelope.operation === 'nanohost-owner' &&
          typeof envelope.command.mutation === 'object' &&
          envelope.command.mutation !== null &&
          'kind' in envelope.command.mutation &&
          (envelope.command.mutation.kind === 'backend-session' ||
            envelope.command.mutation.kind === 'backend-session-materialize') &&
          !backendNativeInterception.workers.includes(this)
        ) {
          backendNativeInterception.workers.push(this);
        }
        return super.postMessage(...args);
      }
    },
  };
});

/** Uses the existing valid Core fixture, then denies every Main mutation. */
async function createNativeBackendFixture() {
  const coreDb = await createFixture();
  // Setup now opens the native owner; the physical observer must bind its next Worker.
  await shutdownControlStoreWorkerClient();
  const gate = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 7));
  backendNativeInterception.gate = gate.buffer as SharedArrayBuffer;
  backendNativeInterception.workers = [];
  onTestFinished(async () => {
    await shutdownControlStoreWorkerClient();
    backendNativeInterception.gate = undefined;
  });
  coreDb.sqlite.pragma('query_only = ON');
  backendFixtureDb(coreDb).sqlite.pragma('query_only = ON');
  await reopenAdmittedTestNanoHost(coreDb);
  return { coreDb, gate };
}

/** Observes all retained columns and the complete Server Audit tuple. */
function nativeBackendTuple(coreDb: Awaited<ReturnType<typeof createFixture>>) {
  return {
    sessions: backendFixtureDb(coreDb)
      .sqlite.prepare('SELECT * FROM worker_backend_sessions ORDER BY attempt_id')
      .all() as Record<string, unknown>[],
    audits: coreDb.sqlite
      .prepare('SELECT * FROM audit_events ORDER BY audit_event_id')
      .all() as Record<string, unknown>[],
  };
}

/** Reopens the same database only after the native writer has closed. */
async function reopenNativeBackendTuple(coreDb: Awaited<ReturnType<typeof createFixture>>) {
  await shutdownControlStoreWorkerClient();
  const reopened = openCoreDb(coreDb.dataRoot);
  const sqlite = new Database(serverStoragePath(coreDb.dataRoot, 'nanohost'), {
    fileMustExist: true,
    readonly: true,
  });
  try {
    reopened.sqlite.pragma('query_only = ON');
    nativeFixtures.set(reopened, sqlite);
    return nativeBackendTuple(reopened);
  } finally {
    sqlite.close();
    reopened.sqlite.close();
  }
}

/** Reaches cleanup through the existing lifecycle owner; this proves no physical Host effect. */
async function prepareNativeBackendPhysicalCleaned(
  coreDb: Awaited<ReturnType<typeof createFixture>>
) {
  await recordWorkerBackendSessionMaterializing(coreDb, materializingInput());
  await transitionWorkerBackendSessionState(coreDb, {
    attemptId: testEntityId('attempt', 'lease_backend_session'),
    fromState: 'materializing',
    toState: 'cleanup-pending',
    now: () => '2026-07-15T00:00:04.000Z',
  });
  return transitionWorkerBackendSessionState(coreDb, {
    attemptId: testEntityId('attempt', 'lease_backend_session'),
    fromState: 'cleanup-pending',
    toState: 'physical-cleaned',
    now: () => '2026-07-15T00:00:05.000Z',
  });
}

describe('native worker backend session ownership', () => {
  it.each(['materialization', 'launch'] as const)(
    'refuses default-clock %s after a real queued Worker request crosses its absolute deadline',
    async (operation) => {
      const { coreDb, gate } = await createNativeBackendFixture();
      const attemptId = testEntityId('attempt', 'lease_backend_session');
      if (operation === 'launch') {
        await recordWorkerBackendSessionMaterializing(coreDb, launchMaterializingInput());
        await transitionWorkerBackendSessionState(coreDb, {
          attemptId: attemptId,
          fromState: 'materializing',
          toState: 'materialized',
          now: () => '2026-07-15T00:00:04.000Z',
        });
        await seedEmptyBackendHandoff(coreDb);
        await markWorkerBackendWorkspaceHandoffComplete(coreDb, {
          attemptId: attemptId,
          now: () => '2026-07-15T00:00:04.500Z',
        });
      }
      // Queue the launch under an intact short-lived grant. Its Worker uses the real clock.
      await shutdownControlStoreWorkerClient();
      if (operation === 'launch') await openAdmittedTestNanoHost(coreDb);
      coreDb.sqlite.pragma('query_only = OFF');
      const deadlineMs = Date.now() + (operation === 'launch' ? 7_000 : 5_000);
      const deadline = new Date(deadlineMs).toISOString();
      const submittedMs = deadlineMs - attemptActionOwners.EXECUTION_ATTEMPT_BUDGET_MS;
      if (operation === 'launch') {
        coreDb.sqlite
          .prepare('UPDATE scheduler_execution_attempts SET created_at = ? WHERE attempt_id = ?')
          .run(new Date(submittedMs - 1_000).toISOString(), attemptId);
      } else {
        coreDb.sqlite
          .prepare(`UPDATE scheduler_execution_attempts
          SET deadline = ?, created_at = ? WHERE attempt_id = ?`)
          .run(deadline, new Date(deadlineMs - 6_000).toISOString(), attemptId);
      }
      coreDb.sqlite.pragma('query_only = ON');
      if (operation === 'materialization') await reopenAdmittedTestNanoHost(coreDb);
      const launch =
        operation === 'launch'
          ? await prepareBackendLaunch(
              coreDb,
              attemptId,
              new Date().toISOString(),
              new Date(submittedMs).toISOString()
            )
          : undefined;
      if (launch) {
        // Isolate the shorter absolute deadline from the startup deadline in this fixture.
        coreDb.sqlite.pragma('query_only = OFF');
        coreDb.sqlite
          .prepare('UPDATE scheduler_execution_attempts SET created_at = ? WHERE attempt_id = ?')
          .run(new Date(deadlineMs - 6_000).toISOString(), attemptId);
        coreDb.sqlite.pragma('query_only = ON');
      }
      const before = nativeBackendTuple(coreDb);
      const submissions = Atomics.load(gate, 3);
      Atomics.store(gate, 4, 1);
      let pending: Promise<unknown> | undefined;
      try {
        expect(Date.now()).toBeLessThan(deadlineMs);
        pending =
          launch?.() ??
          recordWorkerBackendSessionMaterializing(coreDb, {
            ...materializingInput(),
            now: undefined,
          });
        const refusal = expect(pending).rejects.toThrow(
          operation === 'materialization'
            ? 'execution attempt is not live for worker backend materialization.'
            : // The deciding Harness dispatch refuses once the original startup authority expires.
              'NanoHost submission has no current original startup authority.'
        );
        await vi.waitFor(() => expect(Atomics.load(gate, 5)).toBe(1), {
          timeout: 4_000,
          interval: 5,
        });
        // A failure here is a fixture timing failure, not the expected deadline refusal.
        expect(Date.now()).toBeLessThan(deadlineMs);
        if (launch) {
          // The queued command and both journals retain the same deadline through expiry.
          await delay(Math.max(0, deadlineMs - Date.now() + 10));
        } else {
          coreDb.sqlite.pragma('query_only = OFF');
          const expired = new Date(Date.now() - 1_000).toISOString();
          coreDb.sqlite
            .prepare('UPDATE scheduler_execution_attempts SET deadline = ? WHERE attempt_id = ?')
            .run(expired, attemptId);
          coreDb.sqlite.pragma('query_only = ON');
        }
        expect(
          (
            coreDb.sqlite
              .prepare(`SELECT deadline FROM scheduler_execution_attempts WHERE attempt_id = ?`)
              .get(attemptId) as { deadline: string }
          ).deadline < new Date().toISOString()
        ).toBe(true);
        Atomics.store(gate, 6, 1);
        Atomics.notify(gate, 6);
        await refusal;
        expect(Atomics.load(gate, 3) - submissions).toBe(1);
        expect(coreDb.sqlite.pragma('query_only', { simple: true })).toBe(1);
        expect(nativeBackendTuple(coreDb)).toEqual(before);
        expect(await reopenNativeBackendTuple(coreDb)).toEqual(before);
      } finally {
        Atomics.store(gate, 6, 1);
        Atomics.notify(gate, 6);
        // The deciding expectation above owns the refusal; always join before fixture cleanup.
        await pending?.catch(() => undefined);
      }
    }
  );

  it('executes the four existing mutation APIs while Main is query-only', async () => {
    const { coreDb, gate } = await createNativeBackendFixture();
    expect(coreDb.sqlite.pragma('query_only', { simple: true })).toBe(1);
    const first = await recordWorkerBackendSessionMaterializing(coreDb, launchMaterializingInput());
    expect(first).toMatchObject({ state: 'materializing', workspaceHandoffState: 'pending' });
    expect(
      await recordWorkerBackendSessionMaterializing(coreDb, launchMaterializingInput())
    ).toEqual(first);
    expect(
      await transitionWorkerBackendSessionState(coreDb, {
        attemptId: first.attemptId,
        fromState: 'materializing',
        toState: 'materialized',
        now: () => '2026-07-15T00:00:04.000Z',
      })
    ).toEqual({ ...first, state: 'materialized', updatedAt: '2026-07-15T00:00:04.000Z' });
    await seedEmptyBackendHandoff(coreDb);
    const handoff = await markWorkerBackendWorkspaceHandoffComplete(coreDb, {
      attemptId: first.attemptId,
      now: () => '2026-07-15T00:00:04.500Z',
    });
    expect(handoff).toEqual({
      ...first,
      state: 'materialized',
      workspaceHandoffState: 'complete',
      updatedAt: '2026-07-15T00:00:04.500Z',
    });
    const launchAt = '2026-07-15T00:00:05.000Z';
    const launch = await prepareBackendLaunch(coreDb, first.attemptId, launchAt);
    const beforeDispatch = nativeBackendTuple(coreDb);
    const submissions = Atomics.load(gate, 3);
    await expect(
      markWorkerBackendSessionLaunching(coreDb, { attemptId: first.attemptId, now: () => launchAt })
    ).rejects.toMatchObject({ code: 'owner-recovery-required', commit: 'not-committed' });
    expect(Atomics.load(gate, 3)).toBe(submissions);
    expect(nativeBackendTuple(coreDb)).toEqual(beforeDispatch);
    const committed = Atomics.load(gate, 0);
    const launched = await launch(() => launchAt);
    expect(Atomics.load(gate, 0)).toBe(committed + 1);
    expect(launched).toEqual({
      ...handoff,
      state: 'launching',
      updatedAt: '2026-07-15T00:00:05.000Z',
    });
    expect(getWorkerBackendSession(backendFixtureDb(coreDb), first.attemptId)).toEqual(launched);
    expect(coreDb.sqlite.inTransaction).toBe(false);
    expect(Atomics.load(gate, 0)).toBeGreaterThan(0);
    expect(Atomics.load(gate, 1)).toBe(2); // Storage: covering FULL acknowledgement.
  });

  it('preserves the exact identity-conflict refusal without changing retained bytes', async () => {
    const { coreDb } = await createNativeBackendFixture();
    await recordWorkerBackendSessionMaterializing(coreDb, materializingInput());
    const before = nativeBackendTuple(coreDb);
    await expect(
      recordWorkerBackendSessionMaterializing(coreDb, {
        ...materializingInput(),
        identity: {
          ...materializingInput().identity,
          backendSessionId: 'sbxi_01890f3e-0000-7000-8000-000000000002',
        },
      })
    ).rejects.toThrow('Worker backend session identity conflicts with its durable lease.');
    expect(nativeBackendTuple(coreDb)).toEqual(before);
  });

  it('preserves current-state and handoff refusal without a Main fallback', async () => {
    const { coreDb } = await createNativeBackendFixture();
    const first = await recordWorkerBackendSessionMaterializing(coreDb, materializingInput());
    const before = nativeBackendTuple(coreDb);
    await expect(
      transitionWorkerBackendSessionState(coreDb, {
        attemptId: first.attemptId,
        fromState: 'materialized',
        toState: 'cleanup-pending',
      })
    ).rejects.toThrow('Worker backend session state changed before transition.');
    await expect(
      markWorkerBackendSessionLaunching(coreDb, {
        attemptId: first.attemptId,
        now: () => '2026-07-15T00:00:04.000Z',
      })
    ).rejects.toThrow('execution attempt is not live for worker backend launch.');
    expect(nativeBackendTuple(coreDb)).toEqual(before);
  });

  it('retains every original row column after FULL acknowledgement and reopen', async () => {
    const { coreDb, gate } = await createNativeBackendFixture();
    await prepareNativeBackendPhysicalCleaned(coreDb);
    const before = nativeBackendTuple(coreDb);
    expect(before.sessions).toHaveLength(1);
    expect(before.sessions[0]).toMatchObject({
      schema_version: 1,
      state: 'physical-cleaned',
      physical_cleaned_at: '2026-07-15T00:00:05.000Z',
      created_at: '2026-07-15T00:00:03.000Z',
      updated_at: '2026-07-15T00:00:05.000Z',
      backend_lineage_json: JSON.stringify({
        buildArgumentsDigest: 'sha256:arguments',
        buildContextDigest: 'sha256:context',
        buildInputDigest: 'sha256:dockerfile',
        resultingImageDigest: 'sha256:image',
      }),
    });
    expect(Atomics.load(gate, 1)).toBe(2);
    expect(await reopenNativeBackendTuple(coreDb)).toEqual(before);
  });

  it('returns unknown after a real post-COMMIT ACK loss and never retries the mutation', async () => {
    const { coreDb, gate } = await createNativeBackendFixture();
    Atomics.store(gate, 2, 1);
    const outcome = await recordWorkerBackendSessionMaterializing(
      coreDb,
      materializingInput()
    ).then(
      (value) => ({ value, error: undefined }),
      (error) => ({ value: undefined, error })
    );
    expect(outcome.error).toBeInstanceOf(ControlStoreWorkerError);
    expect(outcome.error).toMatchObject({ commit: 'unknown' });
    expect(outcome.value).toBeUndefined();
    expect(Atomics.load(gate, 0)).toBe(1);
    expect(Atomics.load(gate, 1)).toBe(2);
    expect(Atomics.load(gate, 3)).toBe(1);
    expect(backendNativeInterception.workers).toHaveLength(1);
    const before = nativeBackendTuple(coreDb);
    expect(before.sessions).toHaveLength(1);
    expect(before.sessions[0]).toMatchObject({
      state: 'materializing',
      created_at: '2026-07-15T00:00:03.000Z',
      updated_at: '2026-07-15T00:00:03.000Z',
    });
    expect(await reopenNativeBackendTuple(coreDb)).toEqual(before);
  });
});
