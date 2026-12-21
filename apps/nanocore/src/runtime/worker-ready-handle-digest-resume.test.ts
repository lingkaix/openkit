// Contract: docs/core/worker-runtime.md: accepted ready handle digests are recorded durably and
// offered as the resume pair to the successor launch, which receives fresh Turn authority and route
// tokens while rejecting the predecessor's bearer token.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkspaceConfigSchema } from '@openkit/config-schema';
import { workspaceIdForOwner } from '@openkit/protocol';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { loadOpenKitConfig } from '../config/openkit-config.js';
import {
  createInMemoryRuntimeConfigSnapshot,
  createRuntimeConfigManager,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import { ProviderRegistry } from '../providers/registry.js';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import { openWorkspaceReleaseReadDb } from '../storage/control-store-read-metadata.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import type { CoreDb } from '../storage/db.js';
import { workspaceDbPath } from '../storage/fs-layout.js';
import {
  readPublishedTurnRun,
  readThreadResumeProof,
} from '../storage/work-turn-admission-read.js';
import {
  createTestAgentSetup,
  createTestGatewayConfig,
} from '../test-support/agent-environment.js';
import { createDemoStore, DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { launchFinalReviewWorker } from '../test-support/final-review-worker.js';
import {
  ensureLocalUser,
  FIXTURE_LOCAL_USER_ID as LOCAL_USER_ID,
} from '../test-support/local-user.js';
import { admitTestNativeEnvironmentForRoot } from '../test-support/native-environment.js';
import {
  createNativeCommandTurn,
  createNativeTaskAdmissionFixture,
} from '../test-support/native-task-admission.js';
import {
  createTestQueueEntry,
  schedulerFixtureInput,
} from '../test-support/scheduler-admissions.js';
import { closeTestCoreDb, createTestCoreDb, disposeTestStore } from '../test-support/store.js';
import {
  createAdmittedModeledWorkerExecutor,
  createAssignedTurn,
  DEFAULT_WORKER_THREAD_ID,
  DEFAULT_WORKER_WORKSPACE_ID,
  FakeWorkerGovernanceBackend,
  recordEarlierWorkerRun,
  reportedLaunch,
  startWithExecutorAttempt,
} from '../test-support/worker-governance-executor.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import * as attempts from './execution-attempt-records.js';
import type { WorkerControlGateway } from './worker-control-gateway.js';
import { WorkerGovernanceTurnExecutor } from './worker-governance-turn-executor.js';

function acquireCommitFixtureAttempt(
  db: CoreDb,
  preparation: Parameters<WorkerGovernanceTurnExecutor['prepareLaunchForTurn']>[1],
  attemptId: string
): void {
  const entry = createSchedulerAdmissionEntry(db, {
    backendId: 'nanohost',
    queueEntryId: `queue:${attemptId}`,
    requestId: preparation.requestId,
    threadId: preparation.turn.threadId,
    turnId: preparation.turn.id,
    workspaceId: workspaceIdForOwner(preparation.turn.owner),
    inputRef: schedulerFixtureInput(
      workspaceIdForOwner(preparation.turn.owner),
      preparation.turn.id,
      preparation.turnInput
    ),
    triggerActor: preparation.turn.triggerActor,
    requestedAgentId: preparation.agentSetup.manifest.id,
  });
  attempts.createSchedulerExecutionAttempt(db, {
    entry,
    attemptId,
    preparationInput: { turnInput: preparation.turnInput },
  });
}

describe('Worker ready handle digest resume pair', () => {
  it('records the accepted ready handle digest and offers it as the successor resume pair', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-ready-handle-resume-'));
    const coreDb = createTestCoreDb(dataRoot);
    onTestFinished(() => disposeTestStore(dataRoot, coreDb));

    ensureLocalUser(coreDb);
    const store = await createDemoStore({ dataRoot });
    const workspaceId = DEMO_WORKSPACE_ID;
    const threadId = DEMO_THREAD_ID;
    recordWorkspaceOwnerMembership({ coreDb, ownerUserId: LOCAL_USER_ID, workspaceId });

    const agentSetup = createTestAgentSetup({
      requiredCapabilities: ['trusted-worker-inference-relay'],
    });
    await admitTestNativeEnvironmentForRoot(coreDb, agentSetup.manifest);

    const gatewayConfig = createTestGatewayConfig();
    const configuration = loadRuntimeConfig(dataRoot);
    const runtimeConfigManager = createRuntimeConfigManager({
      dataRoot,
      captureCoverage: store,
      initialSnapshot: createInMemoryRuntimeConfigSnapshot({
        ...configuration,
        dataRoot,
        openKitConfig: loadOpenKitConfig(dataRoot),
        agentManifests: [agentSetup.manifest],
        workspaceConfigs: [
          ...configuration.workspaceConfigs.filter((entry) => entry.workspaceId !== workspaceId),
          {
            workspaceId,
            path: join(dataRoot, 'workspaces', workspaceId, 'workspace.yaml'),
            config: WorkspaceConfigSchema.parse({
              schemaVersion: 1,
              workspace: {
                name: 'Ready handle digest resume fixture',
                agents: [{ agentId: agentSetup.manifest.id, credentialBindings: [] }],
              },
            }),
          },
        ],
        gatewayConfig,
        providerRegistry: new ProviderRegistry([
          {
            id: 'agent-openrouter',
            displayName: 'Ready handle digest resume provider',
            kind: 'local',
            baseUrl: 'http://127.0.0.1:0/v1',
            models: ['openai/gpt-5.2'],
          },
        ]),
      }),
    });

    const digest = 'a'.repeat(64);
    const registrations: ReturnType<WorkerControlGateway['registerSession']>[] = [];
    const opens: Array<{ launchId: unknown; resume: unknown }> = [];

    const native = await createNativeTaskAdmissionFixture(coreDb, store, {
      readRuntimeConfig: () => runtimeConfigManager.current(),
      requireTerminalSessionClose: () => true,
    });
    const register = native.workerControlGateway.registerSession.bind(native.workerControlGateway);
    vi.spyOn(native.workerControlGateway, 'registerSession').mockImplementation((...args) => {
      const registration = register(...args);
      registrations.push(registration);
      return registration;
    });
    const accept = native.runtime.acceptNanoHostHarnessCommand;
    vi.spyOn(native.runtime, 'acceptNanoHostHarnessCommand').mockImplementation(async (command) => {
      const wire = await accept(command);
      if (wire?.operation === 'session.open')
        opens.push({ launchId: wire.body.launchId, resume: wire.body.resume });
      return wire;
    });

    const firstLaunchId = testEntityId('launch', 'as_resume_first');
    const firstAttemptId = testEntityId('attempt', 'resume_first');
    const firstRequestId = '00000000-0000-4000-8000-000000000261';
    let firstAdmitted: Awaited<ReturnType<typeof native.admitTurn>> | undefined;
    try {
      const { turn: firstTurn } = await createNativeCommandTurn(
        store,
        { requestId: firstRequestId, agentId: agentSetup.manifest.id },
        workspaceId,
        threadId,
        'Resume turn 1',
        { kind: 'user', id: LOCAL_USER_ID },
        null,
        { status: 'pending', executorKind: 'worker' }
      );
      const firstEntry = await createTestQueueEntry(coreDb, {
        backendId: 'nanohost',
        queueEntryId: `queue:resume-first:${firstTurn.id}`,
        requestId: firstRequestId,
        requestedAgentId: agentSetup.manifest.id,
        workspaceId,
        threadId,
        turnId: firstTurn.id,
        text: 'Resume turn 1',
        triggerActor: firstTurn.triggerActor,
      });
      firstAdmitted = await native.admitTurn(firstEntry, {
        attemptId: firstAttemptId,
        launchId: firstLaunchId,
        candidateLaunchId: firstLaunchId,
      });
      const firstLaunch = native.executionFor(firstTurn.id);
      const firstToken = firstLaunch.workerControlToken;
      const firstLineage = {
        ...firstAdmitted.pkg.scope,
        packageSnapshotId: firstAdmitted.pkg.snapshotId,
      };
      await firstAdmitted.complete();

      const readResumeProof = () => {
        const wsDb = openWorkspaceReleaseReadDb(dataRoot, workspaceId);
        try {
          return readThreadResumeProof(wsDb, workspaceId, threadId);
        } finally {
          closeTestCoreDb(wsDb);
        }
      };

      expect(readResumeProof()).toMatchObject({
        launchId: firstLaunchId,
        nativeHandleDigest: digest,
      });
      // The first binding of a Thread starts a new native conversation.
      expect(opens).toEqual([{ launchId: firstLaunchId, resume: null }]);

      // Task completion stops its participant. The next launch resumes the reported pair.
      const successorId = testEntityId('launch', 'as_resume_successor');
      const successorAttemptId = testEntityId('attempt', 'resume_successor');
      const successorRequestId = '00000000-0000-4000-8000-000000000262';
      const { turn: secondTurn } = await createNativeCommandTurn(
        store,
        { requestId: successorRequestId, agentId: agentSetup.manifest.id },
        workspaceId,
        threadId,
        'Resume turn 2',
        { kind: 'user', id: LOCAL_USER_ID },
        null,
        { status: 'pending', executorKind: 'worker' }
      );
      const secondEntry = await createTestQueueEntry(coreDb, {
        backendId: 'nanohost',
        queueEntryId: `queue:resume-second:${secondTurn.id}`,
        requestId: successorRequestId,
        requestedAgentId: agentSetup.manifest.id,
        workspaceId,
        threadId,
        turnId: secondTurn.id,
        text: 'Resume turn 2',
        triggerActor: secondTurn.triggerActor,
      });
      const successorAdmitted = await native.admitTurn(secondEntry, {
        attemptId: successorAttemptId,
        launchId: successorId,
        candidateLaunchId: successorId,
      });
      try {
        // The resumed native conversation receives fresh Turn authority.
        const current = native.executionFor(secondTurn.id);
        const lineage = {
          ...successorAdmitted.pkg.scope,
          packageSnapshotId: successorAdmitted.pkg.snapshotId,
        };
        expect(successorAttemptId).not.toBe(firstAttemptId);
        expect(lineage.packageSnapshotId).not.toBe(firstLineage.packageSnapshotId);
        expect(lineage.turnId).not.toBe(firstLineage.turnId);
        await expect(
          native.workerControlGateway.authenticateRequest({
            authorization: `Bearer ${firstToken}`,
            lineage,
          })
        ).rejects.toThrow();
        await expect(
          native.workerControlGateway.authenticateRequest({
            authorization: `Bearer ${current.workerControlToken}`,
            lineage,
          })
        ).resolves.toMatchObject({ turnId: secondTurn.id, launchId: successorId });
        expect(registrations).toHaveLength(2);
        for (const key of [
          'workerControlTokenHash',
          'workerInferenceTokenHash',
          'workerCapabilityTokenHash',
        ] as const) {
          expect(registrations[1]![key] !== registrations[0]![key]).toBe(true);
        }
        await successorAdmitted.complete();
      } finally {
        await successorAdmitted.cleanup();
      }
      expect(opens.at(-1)).toEqual({
        launchId: successorId,
        resume: { digest, locator: firstLaunchId },
      });
      expect(readResumeProof()).toMatchObject({
        launchId: successorId,
        nativeHandleDigest: digest,
      });
    } finally {
      await firstAdmitted?.cleanup();
      await native.restore();
    }
  });

  it.each([false, true])(
    'continues without a report or backend binding with earlier run=%s',
    async (prior) => {
      const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-governance-commit-'));
      const coreDb = createTestCoreDb(dataRoot);
      ensureLocalUser(coreDb);
      onTestFinished(async () => {
        await shutdownControlStoreWorkerClient();
        closeTestCoreDb(coreDb);
        rmSync(dataRoot, { force: true, recursive: true });
      });

      const store = await createDemoStore({ dataRoot });
      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId: LOCAL_USER_ID,
        workspaceId: DEFAULT_WORKER_WORKSPACE_ID,
      });
      if (prior) {
        await recordEarlierWorkerRun(coreDb, store, testEntityId('launch', 'as_unproved_old'));
      }
      const turn = await createAssignedTurn(
        store,
        DEFAULT_WORKER_WORKSPACE_ID,
        DEFAULT_WORKER_THREAD_ID,
        'Continue without native proof'
      );
      const backend = new FakeWorkerGovernanceBackend();
      backend.prepareHarnessContinuity = async () => 'absent';
      const { value: admitted } = await admitTestNativeEnvironmentForRoot(
        coreDb,
        createTestAgentSetup().manifest
      );
      const executor = new WorkerGovernanceTurnExecutor({
        now: () => new Date().toISOString(),
        fileAdmission: new FileStorageAdmission(dataRoot, () => 0n),
        backend,
        coreDb,
        readNanoHostEnvironment: admitted.owner.read,
      });
      const input = {
        agentSetup: createTestAgentSetup(),
        freshLaunchId: testEntityId('launch', 'as_unproved_next'),
        requestId: null,
        turn,
        turnInput: 'Continue without native proof',
        workspaceRoots: [],
      };
      const prepared = await executor.prepareLaunchForTurn(store, input);
      expect(prepared.launchId).toBe(input.freshLaunchId);
      expect(prepared.workerStorageChoice).toBeUndefined();
      acquireCommitFixtureAttempt(coreDb, input, 'attempt_00000000-0000-7013-9cb3-2da0ca46ed8e');
      expect(
        await executor.commitPreparedLaunchForTurn(store, {
          prepared,
          preparation: input,
          attemptId: 'attempt_00000000-0000-7013-9cb3-2da0ca46ed8e',
        })
      ).toBeUndefined();
      expect(reportedLaunch(coreDb, turn.threadId)).toBeNull();
      expect(backend.calls).toEqual([]);
    }
  );

  it('rejects a changed or missing attachment generation on the original live launch', async () => {
    const f = await launchFinalReviewWorker(
      'ready_generation',
      async (coreDb) => {
        const agentSetup = createTestAgentSetup({
          requiredCapabilities: ['trusted-worker-inference-relay'],
        });
        await admitTestNativeEnvironmentForRoot(coreDb, agentSetup.manifest);
        return { agentSetup };
      },
      { realNative: true }
    );
    const readRun = () =>
      readPublishedTurnRun(workspaceDbPath(f.coreDb.dataRoot, DEFAULT_WORKER_WORKSPACE_ID), {
        workspaceId: DEFAULT_WORKER_WORKSPACE_ID,
        threadId: f.turn.threadId,
        turnId: f.turn.id,
      });
    try {
      const run = readRun()!;
      const { retainedStorage, launchId } = run.launch;
      const digest = 'a'.repeat(64);
      for (const attachmentGeneration of [retainedStorage.attachmentGeneration + 1, undefined]) {
        await expect(
          f.executor.recordNativeHandleDigest(f.store, launchId, digest, {
            ...retainedStorage,
            attachmentGeneration: attachmentGeneration!,
          })
        ).rejects.toThrow('Worker report conflicts with its launch');
        expect(readRun()).toEqual(run);
      }
      await f.admitted.complete();
      await f.executor.recordNativeHandleDigest(f.store, launchId, digest, retainedStorage);
      expect(reportedLaunch(f.coreDb, f.turn.threadId)).toMatchObject({
        launchId,
        nativeHandleDigest: digest,
        retainedStorage,
      });
      await expect(
        f.executor.recordNativeHandleDigest(f.store, launchId, 'b'.repeat(64), retainedStorage)
      ).rejects.toThrow();
      expect(reportedLaunch(f.coreDb, f.turn.threadId)?.nativeHandleDigest).toBe(digest);
    } finally {
      const root = f.coreDb.dataRoot;
      await f.dispose();
      await shutdownControlStoreWorkerClient();
      rmSync(root, { force: true, recursive: true });
    }
  });

  it.each([
    {
      expected: { digest: 'b'.repeat(64), locator: testEntityId('launch', 'as_a_newer') },
      name: 'uses the last report even when the clock moves backwards',
      sessions: [
        {
          createdAt: '2026-07-15T00:00:03.000Z',
          digest: 'a'.repeat(64),
          id: testEntityId('launch', 'as_z_older'),
        },
        {
          createdAt: '2026-07-15T00:00:02.000Z',
          digest: 'b'.repeat(64),
          id: testEntityId('launch', 'as_a_newer'),
        },
      ],
    },
    {
      expected: { digest: 'a'.repeat(64), locator: testEntityId('launch', 'as_z_older') },
      name: 'preserves the previous report across a later run without proof',
      sessions: [
        {
          createdAt: '2026-07-15T00:00:01.000Z',
          digest: 'a'.repeat(64),
          id: testEntityId('launch', 'as_z_older'),
        },
        {
          createdAt: '2026-07-15T00:00:02.000Z',
          digest: null,
          id: testEntityId('launch', 'as_a_newer'),
        },
      ],
    },
    {
      expected: null,
      name: 'starts a new conversation when neither run reported a handle',
      sessions: [
        {
          createdAt: '2026-07-15T00:00:01.000Z',
          digest: null,
          id: testEntityId('launch', 'as_z_older'),
        },
        {
          createdAt: '2026-07-15T00:00:02.000Z',
          digest: null,
          id: testEntityId('launch', 'as_a_newer'),
        },
      ],
    },
    {
      expected: { digest: 'b'.repeat(64), locator: testEntityId('launch', 'as_a_newer') },
      name: 'uses the reported binding even when creation timestamps tie',
      sessions: [
        {
          createdAt: '2026-07-15T00:00:02.000Z',
          digest: 'a'.repeat(64),
          id: testEntityId('launch', 'as_z_older'),
        },
        {
          createdAt: '2026-07-15T00:00:02.000Z',
          digest: 'b'.repeat(64),
          id: testEntityId('launch', 'as_a_newer'),
        },
      ],
    },
  ])('selects the successor resume pair: $name', async ({ expected, sessions }) => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-governance-predecessor-'));
    const coreDb = createTestCoreDb(dataRoot);
    ensureLocalUser(coreDb);
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeTestCoreDb(coreDb);
      rmSync(dataRoot, { force: true, recursive: true });
    });

    const store = await createDemoStore({ dataRoot });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: LOCAL_USER_ID,
      workspaceId: DEFAULT_WORKER_WORKSPACE_ID,
    });
    for (const session of sessions) {
      await recordEarlierWorkerRun(coreDb, store, session.id, {
        createdAt: session.createdAt,
        digest: session.digest,
      });
    }
    const backend = new FakeWorkerGovernanceBackend();
    const executor = await createAdmittedModeledWorkerExecutor(
      {
        now: () => new Date().toISOString(),
        fileAdmission: new FileStorageAdmission(dataRoot, () => 0n),
        backend,
        coreDb,
      },
      true
    );
    const turn = await createAssignedTurn(
      store,
      DEFAULT_WORKER_WORKSPACE_ID,
      DEFAULT_WORKER_THREAD_ID,
      'Successor turn'
    );
    await startWithExecutorAttempt(
      coreDb,
      executor,
      store,
      turn,
      testEntityId('launch', 'as_successor'),
      new Date().toISOString(),
      'Successor turn',
      {
        agentSetup: createTestAgentSetup(),
        requestId: '00000000-0000-4000-8000-000000000272',
        triggerActor: turn.triggerActor,
        workspaceRoots: [],
      }
    );
    expect(backend.lastContext?.nativeResume).toEqual(expected);
  });
});
