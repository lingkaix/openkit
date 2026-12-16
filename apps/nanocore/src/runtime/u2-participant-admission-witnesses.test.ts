// openkit-test-platform: posix

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createInMemoryRuntimeConfigSnapshot,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import { commandRequestExpiresAt, commandRequestKey, type FsStore } from '../lib/store.js';
import { ProviderRegistry } from '../providers/registry.js';
import * as attempts from '../runtime/execution-attempt-records.js';
import { runSchedulerDispatchLoop } from '../runtime/scheduler-dispatch-loop.js';
import type { WorkerGovernanceBackend } from '../runtime/worker-governance-backend.js';
import type { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import type { CoreDb } from '../storage/db.js';
import { ensureLayout } from '../storage/fs-layout.js';
import { readWorkspaceQueueInput } from '../storage/workspace-queue-inputs.js';
import {
  mutateAdmittedTestNanoHost,
  openAdmittedTestNanoHost,
  readAdmittedNanoHostNamed,
} from '../test-support/admitted-nanohost.js';
import {
  createTestAgentSetup,
  createTestGatewayConfig,
} from '../test-support/agent-environment.js';
import { createDemoStore, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { admitTestNativeEnvironment } from '../test-support/native-environment.js';
import { createNativeTaskAdmissionFixture } from '../test-support/native-task-admission.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import { createTestCoreDb, disposeTestStore } from '../test-support/store.js';
import {
  countHarnessHandles,
  readSandboxParticipantObservation,
} from '../test-support/u2-participant-observations.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { commandInputHash } from './idempotent-command.js';

const u2Red = it.fails;

async function createU2AdmissionCore() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-u2-admission-'));
  ensureLayout(dataRoot);
  const coreDb = createTestCoreDb(dataRoot);
  await openAdmittedTestNanoHost(coreDb);
  return coreDb;
}

async function admitManifest(
  coreDb: CoreDb,
  manifest: ReturnType<typeof createTestAgentSetup>['manifest']
) {
  await mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
    admitTestNativeEnvironment({ sqlite }, manifest)
  );
}

function readFactoryAdmissionInput(
  store: FsStore,
  entry: ReturnType<typeof createSchedulerAdmissionEntry>
) {
  const dataRoot = store.getDataRoot();
  if (!dataRoot) throw new Error('U2 admission fixture has no Workspace input owner.');
  const original = readWorkspaceQueueInput(dataRoot, entry, entry.inputRef);
  if (!original || original.originalInvocationId !== (entry.requestId ?? entry.queueEntryId))
    throw new Error('U2 admission fixture has no verified original Workspace input.');
  return original.text;
}

async function publishU2Admission(
  store: FsStore,
  entry: ReturnType<typeof createSchedulerAdmissionEntry>
) {
  const turnInput = readFactoryAdmissionInput(store, entry);
  const createdAt = new Date().toISOString();
  const scope = {
    workspaceId: entry.workspaceId,
    threadId: entry.threadId,
    actorId:
      entry.triggerActor.kind === 'user'
        ? entry.triggerActor.id
        : entry.triggerActor.responsibleUserId!,
  };
  await store.createTurn(
    entry.workspaceId,
    entry.threadId,
    turnInput,
    entry.triggerActor,
    undefined,
    {
      turnId: entry.turnId,
      status: 'pending',
      agentId: entry.requestedAgentId,
      executorKind: 'worker',
      commandReceipt: {
        key: commandRequestKey('turn.start', entry.requestId, scope),
        command: 'turn.start',
        requestId: entry.requestId,
        scope,
        inputHash: commandInputHash({ queueEntryId: entry.queueEntryId, turnInput }),
        responseKind: 'turn',
        createdAt,
        expiresAt: commandRequestExpiresAt(createdAt),
      },
    }
  );
}

async function createU2AdmissionFixture(capacity: 1 | 2, label: string) {
  const coreDb = await createU2AdmissionCore();
  const ownerUserId = ensureLocalUser(coreDb);
  const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
  recordWorkspaceOwnerMembership({ coreDb, workspaceId: DEMO_WORKSPACE_ID, ownerUserId });
  const threadIds = [testEntityId('th', `${label}-0`), testEntityId('th', `${label}-1`)];
  for (const threadId of threadIds)
    await store.createThread(DEMO_WORKSPACE_ID, 'U2 participant witness', threadId);
  const manifest = createTestAgentSetup({
    imageRef: `sha256:${'a'.repeat(64)}`,
    requiredCapabilities: ['trusted-worker-inference-relay'],
  }).manifest;
  await admitManifest(coreDb, manifest);
  const config = loadRuntimeConfig(coreDb.dataRoot);
  const configuration = createInMemoryRuntimeConfigSnapshot({
    ...config,
    openKitConfig: {
      ...config.openKitConfig,
      nanohost: { ...config.openKitConfig.nanohost, maxActiveTurnsPerSandbox: capacity },
    },
    agentManifests: [manifest],
    gatewayConfig: createTestGatewayConfig(),
    providerRegistry: new ProviderRegistry([
      {
        id: 'agent-openrouter',
        displayName: 'U2 admission witness',
        kind: 'local',
        models: ['openai/gpt-5.2'],
      },
    ]),
  });
  const native = await createNativeTaskAdmissionFixture(coreDb, store, {
    readRuntimeConfig: () => configuration,
  });
  return { coreDb, configuration, native, ownerUserId, store, threadIds, manifest };
}

async function createU2Entry(
  fixture: Awaited<ReturnType<typeof createU2AdmissionFixture>>,
  ordinal: 0 | 1,
  text: string,
  workerStorageChoice?: Record<string, unknown>
) {
  const entry = await createTestQueueEntry(fixture.coreDb, {
    backendId: 'nanohost',
    queueEntryId: `queue:u2-${ordinal}-${fixture.threadIds[ordinal]}`,
    requestId: testEntityId('tu', `u2-request-${ordinal}`).slice(3),
    requestedAgentId: fixture.manifest.id,
    workspaceId: DEMO_WORKSPACE_ID,
    threadId: fixture.threadIds[ordinal]!,
    turnId: testEntityId('tu', `u2-turn-${ordinal}`),
    text,
    triggerActor: { kind: 'user', id: fixture.ownerUserId },
    ...(workerStorageChoice ? { workerStorageChoice: workerStorageChoice as never } : {}),
  });
  await publishU2Admission(fixture.store, entry);
  return entry;
}

describe('U2 participant admission witnesses', () => {
  it('queues a second selected-storage participant under the rc2 limit even when the format permits two', async () => {
    const fixture = await createU2AdmissionFixture(2, 'u2-rc2-sole');
    let first: Awaited<ReturnType<typeof fixture.native.admitTurn>> | undefined;
    try {
      const firstEntry = await createU2Entry(fixture, 0, 'Keep the original participant live.');
      const firstSessionId = testEntityId('launch', 'u2-rc2-sole-a');
      first = await fixture.native.admitTurn(firstEntry, {
        attemptId: testEntityId('attempt', 'u2-rc2-sole-a'),
        launchId: firstSessionId,
        candidateLaunchId: firstSessionId,
      });
      const resident = await readAdmittedNanoHostNamed(fixture.coreDb, 'nanohost.resident-worker', [
        { workspaceId: firstEntry.workspaceId, threadId: firstEntry.threadId },
      ]);
      expect(resident).toMatchObject({ id: firstSessionId, turnId: firstEntry.turnId });
      const retained = resident?.retainedStorage;
      if (!retained) throw new Error('rc2 fixture requires the original attachment.');
      const [storage] = await readAdmittedNanoHostNamed(
        fixture.coreDb,
        'nanohost.environment-audiences',
        [[retained.storageRef]]
      );
      if (!storage) throw new Error('rc2 fixture requires the original storage selection.');
      expect(countHarnessHandles(fixture.coreDb)).toBe(1);
      const original = readSandboxParticipantObservation(fixture.coreDb).rows;
      expect(original).toEqual([
        expect.objectContaining({
          launch_id: firstSessionId,
          attempt_id: first.attempt.attemptId,
          workspace_id: DEMO_WORKSPACE_ID,
          db_generation: expect.any(Number),
          original_launch_ref: expect.any(String),
          original_placement_ref: `worker_backend_sessions:${first.attempt.attemptId}`,
          volume_id: storage.storageRef,
          volume_generation: storage.attachmentGeneration,
          attachment_generation: storage.attachmentGeneration,
        }),
      ]);
      const secondEntry = await createU2Entry(
        fixture,
        1,
        'Wait for the single participant place.',
        {
          kind: 'selected',
          storageRef: storage.storageRef,
          expectedRevision: storage.revision,
          purpose: 'work',
          goalId: null,
          taskId: null,
        }
      );
      const effectCount = fixture.native.effects.length;
      const result = await runSchedulerDispatchLoop({
        coreDb: fixture.coreDb,
        store: fixture.store,
        turnExecutor: fixture.native.executor,
        executionBackend: fixture.native.executor.executionBackend as WorkerGovernanceBackend,
        agentManifests: fixture.configuration.agentManifests,
        gatewayConfig: fixture.configuration.gatewayConfig,
        providerRegistry: fixture.configuration.providerRegistry,
        workspaceConfigs: fixture.configuration.workspaceConfigs,
        workspaceMcpServerCatalogs: fixture.configuration.workspaceMcpServerCatalogs,
        maxDispatches: 1,
        createAttemptId: () => testEntityId('attempt', 'u2-rc2-sole-b'),
        createLaunchId: () => testEntityId('launch', 'u2-rc2-sole-b'),
      });
      expect(result.startedTurns).toEqual([]);
      expect(result.terminalResult).toMatchObject({ status: 'queued' });
      expect(fixture.store.getTurnById(secondEntry.turnId).status).toBe('pending');
      expect(fixture.native.effects).toHaveLength(effectCount);
      expect(countHarnessHandles(fixture.coreDb)).toBe(1);
      expect(readSandboxParticipantObservation(fixture.coreDb).rows).toEqual(original);
    } finally {
      await first?.cleanup();
      await fixture.native.restore();
      await shutdownControlStoreWorkerClient();
      await disposeTestStore(fixture.coreDb.dataRoot, fixture.coreDb);
    }
  }, 30_000);

  it('[P3/S4/PM5] N=1 second task queues behind the original participant place', async () => {
    const fixture = await createU2AdmissionFixture(1, 'u2-n1');
    const backend = fixture.native.executor.executionBackend as WorkerGovernanceBackend;
    let first: Awaited<ReturnType<typeof fixture.native.admitTurn>> | undefined;
    try {
      const firstEntry = await createU2Entry(fixture, 0, 'Hold the only participant place.');
      first = await fixture.native.admitTurn(firstEntry, {
        attemptId: testEntityId('attempt', 'u2-n1-0'),
        launchId: testEntityId('launch', 'u2-n1-0'),
        candidateLaunchId: testEntityId('launch', 'u2-n1-0'),
      });
      const secondEntry = await createU2Entry(
        fixture,
        1,
        'Queue behind the held participant place.'
      );
      const beforeEffects = fixture.native.effects.length;
      const dispatch = runSchedulerDispatchLoop({
        coreDb: fixture.coreDb,
        store: fixture.store,
        turnExecutor: fixture.native.executor,
        executionBackend: backend,
        agentManifests: fixture.configuration.agentManifests,
        gatewayConfig: fixture.configuration.gatewayConfig,
        providerRegistry: fixture.configuration.providerRegistry,
        workspaceConfigs: fixture.configuration.workspaceConfigs,
        workspaceMcpServerCatalogs: fixture.configuration.workspaceMcpServerCatalogs,
        maxDispatches: 1,
        createAttemptId: () => testEntityId('attempt', 'u2-n1-1'),
        createLaunchId: () => testEntityId('launch', 'u2-n1-1'),
      });
      const result = await dispatch;
      expect(result.startedTurns).toEqual([]);
      expect(fixture.native.effects).toHaveLength(beforeEffects);
      expect(fixture.store.getTurnById(secondEntry.turnId).status).toBe('pending');
      expect(
        attempts.listSchedulerExecutionAttemptsForTurn(fixture.coreDb, {
          workspaceId: DEMO_WORKSPACE_ID,
          threadId: fixture.threadIds[1]!,
          turnId: secondEntry.turnId,
        })
      ).toEqual([]);

      const participants = readSandboxParticipantObservation(fixture.coreDb);
      expect(participants.tablePresent, 'P3 requires durable SandboxParticipant rows').toBe(true);
      expect(participants.rows).toHaveLength(1);
      expect(participants.rows[0]).toMatchObject({
        participant_id: expect.stringMatching(/^sp_/),
        physical_group_id: expect.any(String),
        attachment_generation: expect.any(Number),
      });

      await first.complete();
      const retry = await fixture.native.admitTurn(secondEntry, {
        attemptId: testEntityId('attempt', 'u2-n1-1-retry'),
        launchId: testEntityId('launch', 'u2-n1-1-retry'),
        candidateLaunchId: testEntityId('launch', 'u2-n1-1-retry'),
      });
      expect(retry.attempt.disposition).toBe('accepted');
      await retry.cleanup();
    } finally {
      await first?.cleanup();
      await fixture.native.restore();
      await shutdownControlStoreWorkerClient();
      await disposeTestStore(fixture.coreDb.dataRoot, fixture.coreDb);
    }
  }, 30_000);

  u2Red(
    '[P3/S4/PM7] N=2 admits A and B as distinct participants on one physical attachment (#1053)',
    async () => {
      const fixture = await createU2AdmissionFixture(2, 'u2-n2');
      let first: Awaited<ReturnType<typeof fixture.native.admitTurn>> | undefined;
      try {
        const firstEntry = await createU2Entry(fixture, 0, 'Participant A performs I/O.');
        const firstSessionId = testEntityId('launch', 'u2-n2-0');
        first = await fixture.native.admitTurn(firstEntry, {
          attemptId: testEntityId('attempt', 'u2-n2-0'),
          launchId: firstSessionId,
          candidateLaunchId: firstSessionId,
        });
        const resident = await readAdmittedNanoHostNamed(
          fixture.coreDb,
          'nanohost.resident-worker',
          [{ workspaceId: firstEntry.workspaceId, threadId: firstEntry.threadId }]
        );
        expect(resident).toMatchObject({ id: firstSessionId, turnId: firstEntry.turnId });
        const retainedStorage = resident?.retainedStorage;
        if (!retainedStorage) throw new Error('U2 N=2 fixture lacks first retained storage.');
        const [storage] = await readAdmittedNanoHostNamed(
          fixture.coreDb,
          'nanohost.environment-audiences',
          [[retainedStorage.storageRef]]
        );
        if (!storage) throw new Error('U2 N=2 fixture lacks first storage binding.');
        const secondEntry = await createU2Entry(fixture, 1, 'Participant B performs I/O.', {
          kind: 'selected',
          storageRef: storage.storageRef,
          expectedRevision: storage.revision,
          purpose: 'work',
          goalId: null,
          taskId: null,
        });
        const backend = fixture.native.executor.executionBackend as WorkerGovernanceBackend;
        const dispatch = runSchedulerDispatchLoop({
          coreDb: fixture.coreDb,
          store: fixture.store,
          turnExecutor: fixture.native.executor,
          executionBackend: backend,
          agentManifests: fixture.configuration.agentManifests,
          gatewayConfig: fixture.configuration.gatewayConfig,
          providerRegistry: fixture.configuration.providerRegistry,
          workspaceConfigs: fixture.configuration.workspaceConfigs,
          workspaceMcpServerCatalogs: fixture.configuration.workspaceMcpServerCatalogs,
          maxDispatches: 1,
          createAttemptId: () => testEntityId('attempt', 'u2-n2-1'),
          createLaunchId: () => testEntityId('launch', 'u2-n2-1'),
        });
        const secondWork = fixture.native.executionFor(secondEntry.turnId);
        let secondStarted = false;
        const unexpectedStart = secondWork.launched.promise.then(() => {
          secondStarted = true;
          secondWork.completion.resolve();
          return dispatch;
        });
        const dispatchResult = await Promise.race([dispatch, unexpectedStart]);
        secondStarted = secondStarted || dispatchResult.startedTurns.length > 0;
        expect(
          dispatchResult.startedTurns,
          `N=2 must admit the second selected-storage member; terminal=${JSON.stringify(dispatchResult.terminalResult)}`
        ).toHaveLength(1);
        expect(
          fixture.native.outside.effects.filter((effect) => effect.kind === 'sandbox.create')
        ).toHaveLength(1);
        expect(countHarnessHandles(fixture.coreDb)).toBe(2);
        const participants = readSandboxParticipantObservation(fixture.coreDb);
        expect(participants.tablePresent, 'P3 requires durable SandboxParticipant rows').toBe(true);
        expect(participants.rows).toHaveLength(2);
        expect(new Set(participants.rows.map((row) => row.participant_id)).size).toBe(2);
        expect(new Set(participants.rows.map((row) => row.physical_group_id)).size).toBe(2);
        expect(new Set(participants.rows.map((row) => row.attachment_generation)).size).toBe(1);
        expect(participants.rows.map((row) => row.sandbox_incarnation)).toEqual([
          participants.rows[0]!.sandbox_incarnation,
          participants.rows[0]!.sandbox_incarnation,
        ]);
        if (secondStarted) {
          secondWork.completion.resolve();
          await secondWork.execution.catch(() => undefined);
        }
        await first.cleanup();
      } finally {
        await first?.cleanup().catch(() => undefined);
        await fixture.native.restore();
        await shutdownControlStoreWorkerClient();
        await disposeTestStore(fixture.coreDb.dataRoot, fixture.coreDb);
      }
    },
    30_000
  );
});
