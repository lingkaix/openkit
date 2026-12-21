// Contract: docs/core/runtime-model.md and docs/core/sandbox.md: worker admission denies missing
// targets, held restore, and unproved co-residency, queues independent Tasks during one-Sandbox
// occupancy, preserves FIFO priority across holder releases, and reports busy or uncertain
// incompatible residents as saturated without extra Sandbox effects.
import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import {
  type AgentEnvironmentPackage,
  AgentEnvironmentPackageSchema,
  planSessionWorkspaceMaterialization,
} from '@openkit/config-schema';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  createInMemoryRuntimeConfigSnapshot,
  createRuntimeConfigManager,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import { FsStore } from '../lib/store.js';
import { ProviderRegistry } from '../providers/registry.js';
import * as attemptActionOwners from '../scheduler-records.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { requireNanoHostSnapshot } from '../storage/nanohost-observation.js';
import {
  currentAdmittedTestNanoHostOwner,
  readAdmittedNanoHostNamed,
  readAdmittedResidentEvidenceSnapshot,
  testNanoHostRecoveryJoins,
} from '../test-support/admitted-nanohost.js';
import {
  createTestAgentSetup,
  createTestGatewayConfig,
} from '../test-support/agent-environment.js';
import { createAppWithWorkspaceAuthority } from '../test-support/app.js';
import {
  createDemoStore,
  createDemoWorkspaceForUser,
  DEMO_WORKSPACE_ID,
} from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { recordTestExecutionAttempt } from '../test-support/execution-attempt.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { retainPreparedTestNanoHostSubmission } from '../test-support/nanohost-worker-lease.js';
import { recordTestNativeRuntimeTarget } from '../test-support/native-environment.js';
import {
  admitFactoryNativeEnvironment,
  createNativeFactoryCoreDb,
  originalLaunch,
  publishFactoryAdmission,
  readAdmittedThreadHandleLaunch,
  readFactoryStorageBinding,
  requireWorkerGovernanceBackend,
} from '../test-support/native-factory-admission.js';
import { createNativeTaskAdmissionFixture } from '../test-support/native-task-admission.js';
import { notebookImportFixture } from '../test-support/notebook-import.js';
import { operationRequest } from '../test-support/operation-request.js';
import { TEST_WORKER_RELEASE_IDENTITY } from '../test-support/release-identity.js';
import { sandboxFixture } from '../test-support/sandbox-fixture.js';
import { createTestHarnessOnReadySandbox } from '../test-support/sandbox-volume-fixture.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import {
  createModeledNanoHostObjectExchange,
  TEST_NANOHOST_PHYSICAL_EPOCH,
} from '../test-support/stock-nanohost-peer.js';
import { closeTestCoreDb, createTestWorkspaceDb } from '../test-support/store.js';
import { countHarnessHandles } from '../test-support/u2-participant-observations.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { resolveAgentEnvironmentPackage } from './agent-environment.js';
import * as attempts from './execution-attempt-records.js';
import * as nativeAttemptOwners from './execution-attempts.js';
import * as journalOwners from './execution-journal.js';
import * as harnessRecords from './nanohost-harness.js';
import type {
  NanoHostSessionDispatch,
  NanoHostSessionEffectRequest,
} from './nanohost-session-dispatch.js';
import * as productOwners from './product-turn-start.js';
import * as schedulerOwners from './scheduler-dispatch-loop.js';
import {
  getSchedulerPreparationClaims,
  runSchedulerDispatchLoop,
} from './scheduler-dispatch-loop.js';
import { createConfiguredWorkerLifecycleRuntime } from './turn-executor-factory.js';
import { getWorkerCheckpoint } from './worker-checkpoints.js';
import { WorkerControlGateway } from './worker-control-gateway.js';
import { WorkerGovernanceCapacityUnavailableError } from './worker-governance-backend.js';
import { workerStorageDefaultWorkSlotRef } from './worker-storage-bindings.js';

describe('worker capacity admission, occupancy queueing, and FIFO priority', () => {
  it('denies a fresh AgentSession before lease acquisition when RuntimeTarget is missing', async () => {
    const coreDb = await createNativeFactoryCoreDb('openkit-cap-missing-target-');
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeTestCoreDb(coreDb);
      rmSync(coreDb.dataRoot, { recursive: true, force: true });
    });
    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    const turn = await store.updateTurn(
      (
        await store.createTurn(
          'ws_00000000-0000-7000-8000-000000000001',
          'th_00000000-0000-7000-8000-000000000001',
          'Require configured NanoHost readiness',
          { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
          null
        )
      ).id,
      { agentId: 'agent_codex_host' }
    );
    const owner = currentAdmittedTestNanoHostOwner(coreDb);
    const runtime = createConfiguredWorkerLifecycleRuntime({
      releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
      coreDb,
      ...(owner ? { nanoHostRecovery: testNanoHostRecoveryJoins({ value: { owner } }) } : {}),
      readRuntimeConfig: () => loadRuntimeConfig(coreDb.dataRoot),
      env: {},
      workerControlGateway: new WorkerControlGateway(),
    });
    await expect(
      runtime.turnExecutor.prepareLaunchForTurn?.(store, {
        agentSetup: createTestAgentSetup(),
        freshLaunchId: 'launch_00000000-0000-7d6e-a3d8-9e0d90e77ae0',
        requestId: 'req-missing-runtime-target',
        turn,
        turnInput: turn.input,
        workspaceRoots: [],
      })
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
  });

  it('refuses AgentSession continuity admission itself while Worker Control restore is held', async () => {
    const coreDb = await createNativeFactoryCoreDb('openkit-cap-restore-held-');
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeTestCoreDb(coreDb);
      rmSync(coreDb.dataRoot, { recursive: true, force: true });
    });
    class HeldGateway extends WorkerControlGateway {
      public override restoreHeld(): boolean {
        return true;
      }
    }
    const owner = currentAdmittedTestNanoHostOwner(coreDb);
    const runtime = createConfiguredWorkerLifecycleRuntime({
      releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
      coreDb,
      ...(owner ? { nanoHostRecovery: testNanoHostRecoveryJoins({ value: { owner } }) } : {}),
      readRuntimeConfig: () => loadRuntimeConfig(coreDb.dataRoot),
      env: {},
      workerControlGateway: new HeldGateway(),
    });
    const backend = requireWorkerGovernanceBackend(runtime.turnExecutor.executionBackend);
    await expect(
      backend.prepareHarnessContinuity?.({
        sessionCompatibilityKey: `sha256:${'f'.repeat(64)}`,
        launchId: 'launch_00000000-0000-75cf-8a90-5e33ce6f37f4',
        reuseAllowed: true,
        threadId: 'th_00000000-0000-7000-8000-000000000001',
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      })
    ).rejects.toMatchObject({
      message: 'Worker Control restore is held.',
      name: 'WorkerGovernanceCapacityUnavailableError',
    });
  });

  it.each([
    { authored: undefined, bound: 20 },
    { authored: 8, bound: 8 },
  ])(
    'refuses unproved co-residency before effects despite configured capacity $bound',
    async ({ authored, bound }) => {
      const coreDb = await createNativeFactoryCoreDb(`openkit-cap-unproved-${bound}-`);
      const dataRoot = coreDb.dataRoot;
      const store = await createDemoStore({ dataRoot });
      const ownerUserId = ensureLocalUser(coreDb);
      const workspaceId = DEMO_WORKSPACE_ID;
      recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId });
      const threadIds = [0, 1].map((index) => testEntityId('th', `unproved-${bound}-${index}`));
      for (const id of threadIds) await store.createThread(workspaceId, 'Isolation admission', id);
      const manifest = createTestAgentSetup({
        imageRef: `sha256:${'a'.repeat(64)}`,
        requiredCapabilities: ['trusted-worker-inference-relay'],
      }).manifest;
      await admitFactoryNativeEnvironment(coreDb, manifest);
      const config = loadRuntimeConfig(dataRoot);
      const configuration = createInMemoryRuntimeConfigSnapshot({
        ...config,
        ...(authored === undefined
          ? {}
          : {
              openKitConfig: {
                ...config.openKitConfig,
                nanohost: { ...config.openKitConfig.nanohost, maxActiveTurnsPerSandbox: authored },
              },
            }),
        agentManifests: [manifest],
        gatewayConfig: createTestGatewayConfig(),
        providerRegistry: new ProviderRegistry([
          {
            id: 'agent-openrouter',
            displayName: 'Isolation admission',
            kind: 'local',
            models: ['openai/gpt-5.2'],
          },
        ]),
      });
      const native = await createNativeTaskAdmissionFixture(coreDb, store, {
        readRuntimeConfig: () => configuration,
      });
      const backend = requireWorkerGovernanceBackend(native.executor.executionBackend);
      let first: Awaited<ReturnType<typeof native.admitTurn>> | undefined;
      let secondStarted = false;
      const secondTurnId = testEntityId('tu', `unproved-${bound}-1`);
      const commands = vi.spyOn(native.runtime, 'acceptNanoHostHarnessCommand');
      try {
        const firstSessionId = testEntityId('launch', `unproved-${bound}-0`);
        const firstEntry = await createTestQueueEntry(coreDb, {
          backendId: 'nanohost',
          queueEntryId: `queue:unproved-${bound}-0`,
          requestId: testEntityId('tu', `unproved-request-${bound}-0`).slice(3),
          requestedAgentId: manifest.id,
          workspaceId,
          threadId: threadIds[0]!,
          turnId: testEntityId('tu', `unproved-${bound}-0`),
          text: 'Hold the first admitted Turn.',
          triggerActor: { kind: 'user', id: ownerUserId },
        });
        await publishFactoryAdmission(store, firstEntry);
        first = await native.admitTurn(firstEntry, {
          attemptId: testEntityId('attempt', `unproved-${bound}-0`),
          launchId: firstSessionId,
          candidateLaunchId: firstSessionId,
        });
        const storage = (await readFactoryStorageBinding(
          coreDb,
          originalLaunch(coreDb, firstEntry).retainedStorage.storageRef
        ))!;
        const second = await createTestQueueEntry(coreDb, {
          backendId: 'nanohost',
          queueEntryId: `queue:unproved-${bound}-1`,
          requestId: testEntityId('tu', `unproved-request-${bound}-1`).slice(3),
          requestedAgentId: manifest.id,
          workspaceId,
          threadId: threadIds[1]!,
          turnId: secondTurnId,
          text: 'Request another binding without complete co-residency proof.',
          triggerActor: { kind: 'user', id: ownerUserId },
          workerStorageChoice: {
            kind: 'selected',
            storageRef: storage.storageRef,
            expectedRevision: storage.revision,
            purpose: 'work',
            goalId: null,
            taskId: null,
          },
        });
        await publishFactoryAdmission(store, second);
        const beforeEffects = native.effects.length;
        const beforeCommands = commands.mock.calls.length;
        const dispatch = runSchedulerDispatchLoop({
          coreDb,
          store,
          turnExecutor: native.executor,
          executionBackend: backend,
          agentManifests: configuration.agentManifests,
          gatewayConfig: configuration.gatewayConfig,
          providerRegistry: configuration.providerRegistry,
          workspaceConfigs: configuration.workspaceConfigs,
          workspaceMcpServerCatalogs: configuration.workspaceMcpServerCatalogs,
          maxDispatches: 1,
          createAttemptId: () => testEntityId('attempt', `unproved-${bound}-1`),
          createLaunchId: () => testEntityId('launch', `unproved-${bound}-1`),
        });
        const unexpectedStart = native.executionFor(secondTurnId).launched.promise.then(() => {
          secondStarted = true;
          native.executionFor(secondTurnId).completion.resolve();
          return dispatch;
        });
        const result = await Promise.race([dispatch, unexpectedStart]);
        secondStarted = result.startedTurns.length > 0;
        expect(result.startedTurns).toEqual([]);
        expect(result.terminalResult).toMatchObject({ status: 'queued', reason: 'thread-busy' });
        expect(
          attempts.listSchedulerExecutionAttemptsForTurn(coreDb, {
            workspaceId,
            threadId: threadIds[1]!,
            turnId: secondTurnId,
          })
        ).toEqual([]);
        expect(
          attemptActionOwners.requireSchedulerAdmissionEntry(coreDb, second.queueEntryId)
        ).toEqual(second);
        expect(native.effects).toHaveLength(beforeEffects);
        expect(commands.mock.calls).toHaveLength(beforeCommands);
        const census = await readAdmittedNanoHostNamed(coreDb, 'nanohost.prebind-census', [
          { sandboxBindingRef: storage.currentSandboxBindingRef! },
        ]);
        expect(census?.rows).toHaveLength(1);
        expect(countHarnessHandles(coreDb)).toBe(1);
        expect(census?.sandbox.maxActiveTurns).toBe(bound);
        expect(store.getTurnById(firstEntry.turnId).status).toBe('running');
        expect(store.getTurnById(secondTurnId).status).toBe('pending');
      } finally {
        if (secondStarted) {
          const work = native.executionFor(secondTurnId);
          work.completion.resolve();
          await work.execution.catch(() => undefined);
        }
        await first?.cleanup();
        commands.mockRestore();
        await native.restore();
        await shutdownControlStoreWorkerClient();
        closeTestCoreDb(coreDb);
        rmSync(dataRoot, { recursive: true, force: true });
      }
    }
  );

  // These independent Tasks retain their original 60-second local runner budget.
  it.each([
    'active',
    'closeout',
    'late-capacity',
    'materialization-forced-retirement-guard',
  ] as const)(
    'keeps an independent Task queued until one-Sandbox release: %s',
    async (scenario) => {
      const coreDb = await createNativeFactoryCoreDb(`openkit-cap-queued-${scenario}-`);
      const ownerUserId = ensureLocalUser(coreDb);
      const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
      const workspaceId = DEMO_WORKSPACE_ID;
      recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId });
      const threadIds = ['first', 'second'].map((label) => testEntityId('th', `th_busy_${label}`));
      for (const threadId of threadIds)
        await store.createThread(workspaceId, 'Independent Task', threadId);
      const setup = createTestAgentSetup({
        requiredCapabilities: ['trusted-worker-inference-relay'],
      });
      const secondSetup = createTestAgentSetup({
        agentId: 'agent_busy_independent_second',
        imageRef: `sha256:${'b'.repeat(64)}`,
        requiredCapabilities: ['trusted-worker-inference-relay'],
      });
      await admitFactoryNativeEnvironment(coreDb, secondSetup.manifest);
      const initial = createInMemoryRuntimeConfigSnapshot({
        ...loadRuntimeConfig(coreDb.dataRoot),
        agentManifests: [setup.manifest, secondSetup.manifest],
        gatewayConfig: createTestGatewayConfig(),
        providerRegistry: new ProviderRegistry([
          {
            id: 'agent-openrouter',
            displayName: 'Busy fixture',
            kind: 'local',
            models: ['openai/gpt-5.2'],
          },
        ]),
        openKitConfig: {
          defaults: { defaultAgentId: setup.manifest.id },
          nanohost: {
            maxActiveTurnsPerSandbox: scenario === 'active' || scenario === 'closeout' ? 1 : 2,
          },
        },
      });
      const reduced = createInMemoryRuntimeConfigSnapshot({
        ...initial,
        openKitConfig: { ...initial.openKitConfig, nanohost: { maxActiveTurnsPerSandbox: 1 } },
      });
      const raised = createInMemoryRuntimeConfigSnapshot({
        ...initial,
        openKitConfig: { ...initial.openKitConfig, nanohost: { maxActiveTurnsPerSandbox: 4 } },
      });
      let configuration = initial;
      const config = createRuntimeConfigManager({
        dataRoot: coreDb.dataRoot,
        initialSnapshot: initial,
      });
      const configRead = vi.spyOn(config, 'current').mockImplementation(() => configuration);
      const native = await createNativeTaskAdmissionFixture(coreDb, store, {
        shareDesiredLifecycle: true,
        readRuntimeConfig: () => config.current(),
      });
      const executor = native.executor;
      const backend = requireWorkerGovernanceBackend(executor.executionBackend);
      const held = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const collect = backend.collectTranscript.bind(backend);
      const collection = vi
        .spyOn(backend, 'collectTranscript')
        .mockImplementation(async (...args) => {
          const transcript = await collect(...args);
          if (scenario === 'closeout') {
            held.resolve();
            await release.promise;
          }
          return transcript;
        });
      const inspect = backend.inspectMaterializationCapacity!.bind(backend);
      const continuity = backend.prepareHarnessContinuity!.bind(backend);
      const delayedGuard =
        scenario === 'late-capacity' || scenario === 'materialization-forced-retirement-guard';
      let staleObservation = delayedGuard;
      let secondCommitted = false;
      const emptyContinuity = await continuity({
        launchId: testEntityId('launch', 'busy-empty-observation'),
        threadId: threadIds[1]!,
        workspaceId,
        reuseAllowed: true,
      });
      expect(emptyContinuity).toBe('absent');
      const earlyContinuity = vi
        .spyOn(backend, 'prepareHarnessContinuity')
        .mockImplementation(async (input) => {
          try {
            return await continuity(input);
          } catch (error) {
            if (
              staleObservation &&
              input.threadId === threadIds[1] &&
              error instanceof WorkerGovernanceCapacityUnavailableError
            )
              return emptyContinuity;
            throw error;
          }
        });
      const earlyCapacity = vi
        .spyOn(backend, 'inspectMaterializationCapacity')
        .mockImplementation(async (pkg) =>
          staleObservation &&
          pkg.scope.threadId === threadIds[1] &&
          (!secondCommitted || scenario === 'materialization-forced-retirement-guard')
            ? 'available'
            : inspect(pkg)
        );
      const commit = executor.commitPreparedLaunchForTurn!.bind(executor);
      const commitObservation = vi
        .spyOn(executor, 'commitPreparedLaunchForTurn')
        .mockImplementation(async (...args) => {
          const result = await commit(...args);
          if (args[1].preparation.turn.threadId === threadIds[1]) {
            secondCommitted = true;
            if (scenario === 'late-capacity' && staleObservation) configuration = reduced;
          }
          return result;
        });
      const materialize = backend.materialize.bind(backend);
      const materializationCapacity: string[] = [];
      const materialization = vi
        .spyOn(backend, 'materialize')
        .mockImplementation(async (...args) => {
          if (args[0].scope.threadId === threadIds[1])
            materializationCapacity.push(await inspect(args[0]));
          return materialize(...args);
        });
      const commandObservation = vi.spyOn(native.runtime, 'acceptNanoHostHarnessCommand');
      const admissions = vi.spyOn(productOwners, 'observeTurnAdmission');
      const dispatches = vi.spyOn(schedulerOwners, 'runSchedulerDispatchLoop');
      const app = createAppWithWorkspaceAuthority({
        coreDb,
        dataRoot: coreDb.dataRoot,
        store,
        turnExecutor: executor,
        runtimeConfigManager: config,
        fileAdmission: native.fileAdmission,
        workerControlGateway: native.workerControlGateway,
      });
      const workspaceDb = createTestWorkspaceDb(coreDb.dataRoot, workspaceId);
      const requestIds = [
        '00000000-0000-4000-8000-000000000300',
        '00000000-0000-4000-8000-000000000301',
      ];
      const post = (index: number) =>
        app.request(
          ...operationRequest(
            'task.start',
            { workspaceId, threadId: threadIds[index]! },
            {
              body: JSON.stringify({
                ...(index === 1 ? { agentId: secondSetup.manifest.id } : {}),
                requestId: requestIds[index],
                input: 'Run an independent Task and complete once capacity is released.',
              }),
            }
          )
        );
      let admitted: Awaited<ReturnType<typeof native.admitTurn>> | undefined;
      try {
        const firstResponse = await post(0);
        expect(firstResponse.status, await firstResponse.clone().text()).toBe(202);
        const first = (await firstResponse.json()).turn as ReturnType<FsStore['getTurnById']>;
        const firstWork = native.executionFor(first.id);
        const firstCloseout = admissions.mock.results.find((result) => result.type === 'return')!
          .value.closeout;
        await Promise.race([firstWork.launched.promise, firstCloseout]);
        const firstAttempt = await vi.waitFor(() => {
          const attempt = attempts.listSchedulerExecutionAttemptsForTurn(coreDb, {
            workspaceId,
            threadId: first.threadId,
            turnId: first.id,
          })[0]!;
          expect(attempt).toMatchObject({
            phase: 'open',
            disposition: 'accepted',
            deadline: expect.any(String),
          });
          return attempt;
        });
        if (scenario === 'closeout') {
          firstWork.completion.resolve();
          await Promise.race([held.promise, firstWork.execution]);
        }
        expect(store.getTurnById(first.id).status).toBe('running');
        expect(executor.releaseResults).toEqual([]);
        const firstSession = originalLaunch(coreDb, firstAttempt);
        expect(firstSession.launchId).toBe(firstAttempt.launchId);
        expect(
          await requireNanoHostSnapshot(coreDb, 'nanohost.resident-worker', [firstAttempt])
        ).toMatchObject({
          id: firstAttempt.launchId,
          occupiedTurnId: scenario === 'closeout' ? null : first.id,
        });
        const firstStorage = await readFactoryStorageBinding(
          coreDb,
          firstSession.retainedStorage!.storageRef
        );
        expect(firstStorage).toMatchObject({
          state: 'attached',
          currentSandboxBindingRef: expect.any(String),
        });
        const firstBinding = await readAdmittedThreadHandleLaunch(coreDb, {
          workspaceId,
          threadId: first.threadId,
        });
        expect(firstBinding).toEqual({ launchId: firstAttempt.launchId });
        const effectsBefore = native.effects.length;
        const secondResponse = await post(1);
        expect(secondResponse.status, await secondResponse.clone().text()).toBe(202);
        const second = (await secondResponse.json()).turn as ReturnType<FsStore['getTurnById']>;
        expect(second.threadId).not.toBe(first.threadId);
        expect(second.id).not.toBe(first.id);
        const entry = attemptActionOwners
          .listQueuedSchedulerAdmissionEntries(coreDb)
          .find((candidate) => candidate.turnId === second.id)!;
        expect(entry).toMatchObject({
          status: 'queued',
          workspaceId,
          threadId: threadIds[1],
          requestId: requestIds[1],
        });
        expect(entry.workerStorageChoice).toBeNull();
        const secondScope = { workspaceId, threadId: second.threadId, turnId: second.id };
        const scope = { workspaceId, threadId: second.threadId, actorId: ownerUserId };
        const receipt = store.getCommandRequest('task.start', requestIds[1]!, scope);
        const checkpoint = getWorkerCheckpoint(
          workspaceDb,
          workspaceId,
          second.threadId,
          second.id
        );
        expect(receipt).toMatchObject({ response: { kind: 'turn', id: second.id } });
        expect(checkpoint).toMatchObject({
          stage: 'preparing',
          workerSessionId: null,
          turnId: second.id,
        });
        const eventsBefore = store.getTurnEvents(second.id);
        const { execution } = await vi.waitFor(() => {
          const index = dispatches.mock.calls.findIndex(
            ([input]) => input.callerQueueEntryId === entry.queueEntryId
          );
          const result = dispatches.mock.results[index];
          if (result?.type !== 'return') throw new Error('Original Task dispatch has not entered.');
          return { execution: result.value };
        });
        const deferred = await execution;
        expect(deferred).toMatchObject({
          startedTurns: [],
          terminalResult: { status: 'queued', reason: 'thread-busy' },
        });
        expect(attempts.listSchedulerExecutionAttemptsForTurn(coreDb, secondScope)).toEqual([]);
        expect(
          attemptActionOwners.requireSchedulerAdmissionEntry(coreDb, entry.queueEntryId)
        ).toEqual(entry);
        const secondContact = () => [
          ...earlyContinuity.mock.calls.filter(([input]) => input.threadId === second.threadId),
          ...earlyCapacity.mock.calls.filter(([pkg]) => pkg.scope.threadId === second.threadId),
          ...commitObservation.mock.calls.filter(
            ([, input]) => input.preparation.turn.threadId === second.threadId
          ),
          ...materialization.mock.calls.filter(([pkg]) => pkg.scope.threadId === second.threadId),
        ];
        expect(secondContact()).toEqual([]);
        expect(secondCommitted).toBe(false);
        expect(materializationCapacity).toEqual([]);
        expect(native.effects.slice(effectsBefore)).toEqual([]);
        const finalGuard = scenario === 'materialization-forced-retirement-guard';
        if (delayedGuard) {
          const [probe, firstContext] = materialization.mock.calls.find(
            ([pkg]) => pkg.scope.threadId === first.threadId
          )!;
          const probeEffects = native.effects.length;
          const published: string[] = [];
          const publication = () => {
            published.push(probe.snapshotId);
          };
          expect(configuration.openKitConfig.nanohost?.maxActiveTurnsPerSandbox).toBe(2);
          expect(await inspect(probe)).toBe('capacity-saturated');
          if (scenario === 'late-capacity') {
            configuration = reduced;
            expect(await inspect(probe)).toBe('capacity-saturated');
            expect(native.runtime.readNanoHostResidentTurnLimit()).toBe(1);
            await expect(
              materialize(probe, { ...firstContext!, beforeMaterialization: publication })
            ).rejects.toBeInstanceOf(WorkerGovernanceCapacityUnavailableError);
            configuration = initial;
          }
          if (finalGuard) {
            await expect(
              materialize(probe, {
                ...firstContext!,
                beforeMaterialization: publication,
                workerStorageChoice: { kind: 'fresh', goalId: null, taskId: null },
              })
            ).rejects.toBeInstanceOf(WorkerGovernanceCapacityUnavailableError);
          }
          expect(published).toEqual([]);
          expect(native.effects).toHaveLength(probeEffects);
        }
        const retainedAttempt = attempts.requireSchedulerExecutionAttempt(
          coreDb,
          firstAttempt.attemptId
        );
        expect(attempts.schedulerExecutionCorrelation(retainedAttempt)).toEqual(
          attempts.schedulerExecutionCorrelation(firstAttempt)
        );
        expect(retainedAttempt).toMatchObject({
          queueEntryId: firstAttempt.queueEntryId,
          workspaceId,
          threadId: first.threadId,
          turnId: first.id,
          launchId: firstSession.launchId,
          preparationInputJson: firstAttempt.preparationInputJson,
          deadline: firstAttempt.deadline,
          disposition: 'accepted',
        });
        expect(['open', 'closing']).toContain(retainedAttempt.phase);
        for (const field of ['terminalCause', 'outcomeRef', 'fenceRef'] as const)
          if (firstAttempt[field] !== null)
            expect(retainedAttempt[field]).toBe(firstAttempt[field]);
        expect(
          await readAdmittedThreadHandleLaunch(coreDb, {
            workspaceId,
            threadId: first.threadId,
          })
        ).toEqual(firstBinding);
        const {
          createdAt: _storageCreatedAt,
          updatedAt: _storageUpdatedAt,
          ...storageAuthority
        } = firstStorage!;
        expect(
          await readFactoryStorageBinding(coreDb, firstSession.retainedStorage!.storageRef)
        ).toMatchObject(storageAuthority);
        expect(
          await requireNanoHostSnapshot(coreDb, 'nanohost.resident-worker', [firstAttempt])
        ).toMatchObject({
          id: firstAttempt.launchId,
          occupiedTurnId: scenario === 'closeout' ? null : first.id,
        });
        expect(store.getTurnById(second.id)).toMatchObject({
          id: second.id,
          status: 'pending',
          error: null,
          completedAt: null,
        });
        expect(store.getTurnLineage(store.getTurnById(second.id))?.launchId).toBeNull();
        expect(store.getTurnEvents(second.id)).toEqual(eventsBefore);
        expect(
          store
            .getTurnEvents(second.id)
            .filter(
              (event) => event.event === 'turn.completed' && event.data.type === 'turn-completed'
            )
        ).toEqual([]);
        expect(
          attemptActionOwners.requireSchedulerAdmissionEntry(coreDb, entry.queueEntryId)
        ).toEqual(entry);
        expect(store.getCommandRequest('task.start', requestIds[1]!, scope)).toEqual(receipt);
        expect(getWorkerCheckpoint(workspaceDb, workspaceId, second.threadId, second.id)).toEqual(
          checkpoint
        );
        expect(
          await requireNanoHostSnapshot(coreDb, 'nanohost.resident-worker', [
            { workspaceId, threadId: second.threadId },
          ])
        ).toBeNull();
        for (const effect of native.effects.slice(effectsBefore))
          expect(['image.acquire', 'image.inspect']).toContain(effect.kind);
        expect(native.effects.filter((effect) => effect.kind === 'sandbox.create')).toHaveLength(1);
        expect(
          commandObservation.mock.calls
            .filter(([command]) => command.operation === 'turn.start')
            .map(([command]) => command.body.turnId)
        ).toEqual([first.id]);
        for (const [command] of commandObservation.mock.calls)
          expect(['session.open', 'session.inspect', 'turn.start']).toContain(command.operation);
        expect(executor.releaseResults).toEqual([]);
        expect(attempts.listSchedulerExecutionAttemptsForTurn(coreDb, secondScope)).toEqual([]);
        expect(secondContact()).toEqual([]);
        staleObservation = false;
        configuration = scenario === 'late-capacity' ? raised : initial;
        if (scenario === 'late-capacity')
          expect(native.runtime.readNanoHostResidentTurnLimit()).toBe(1);
        release.resolve();
        firstWork.completion.resolve();
        await firstWork.execution;
        await firstCloseout;
        const closedFirst = attempts.requireSchedulerExecutionAttempt(
          coreDb,
          firstAttempt.attemptId
        );
        expect(closedFirst).toMatchObject({
          phase: 'closed',
          disposition: 'accepted',
          fenceRef: expect.any(String),
        });
        expect(executor.releaseResults).toEqual([
          expect.objectContaining({
            attemptId: firstAttempt.attemptId,
            inputRef: firstAttempt.inputRef,
            state: 'released',
            fenceRef: closedFirst.fenceRef,
          }),
        ]);
        expect(store.getTurnById(first.id).status).toBe('completed');
        if (delayedGuard) {
          const [probe] = materialization.mock.calls.find(
            ([pkg]) => pkg.scope.threadId === first.threadId
          )!;
          expect(await inspect(probe)).toBe('available');
        }
        const attemptId = testEntityId('attempt', 'attempt_busy_after_release');
        const launchId = testEntityId('launch', 'as_busy_second');
        expect(attempts.listSchedulerExecutionAttemptsForTurn(coreDb, secondScope)).toEqual([]);
        expect(
          attemptActionOwners.requireSchedulerAdmissionEntry(coreDb, entry.queueEntryId)
        ).toEqual(entry);
        admitted = await native.admitTurn(entry, {
          attemptId,
          launchId,
          candidateLaunchId: launchId,
        });
        expect(admitted.pkg.scope).toMatchObject({
          workspaceId,
          threadId: second.threadId,
          turnId: second.id,
          requestId: requestIds[1],
          launchId,
        });
        if (scenario === 'late-capacity')
          expect(native.runtime.readNanoHostResidentTurnLimit()).toBe(1);
        expect((await admitted.complete()).startedTurns).toHaveLength(1);
        await Promise.all(
          admissions.mock.results
            .filter((result) => result.type === 'return')
            .map((result) => result.value.closeout)
        );
        expect(store.getTurnById(second.id).status).toBe('completed');
        expect(originalLaunch(coreDb, admitted.pkg.scope).launchId).toBe(launchId);
        const closedSecond = attempts.requireSchedulerExecutionAttempt(coreDb, attemptId);
        expect(closedSecond).toMatchObject({
          phase: 'closed',
          disposition: 'accepted',
          fenceRef: expect.any(String),
        });
        expect(executor.releaseResults[1]).toMatchObject({
          attemptId,
          inputRef: admitted.pkg.snapshotId,
          state: 'released',
          fenceRef: closedSecond.fenceRef,
        });
        expect(executor.releaseResults).toHaveLength(2);
        expect(originalLaunch(coreDb, admitted.pkg.scope).retainedStorage.storageRef).not.toBe(
          firstStorage!.storageRef
        );
        expect(store.getCommandRequest('task.start', requestIds[1]!, scope)).toEqual(receipt);
        const commands = commandObservation.mock.calls.map(([command]) => command);
        const starts = commands.filter((command) => command.operation === 'turn.start');
        expect(starts.map((command) => command.body.turnId)).toEqual([first.id, second.id]);
        expect(starts.map((command) => command.body.packageSnapshotId)).toEqual([
          firstAttempt.inputRef,
          admitted.pkg.snapshotId,
        ]);
        expect(starts.map((command) => command.body.launchId)).toEqual([
          firstAttempt.launchId,
          launchId,
        ]);
        const commandWires = await Promise.all(
          commandObservation.mock.results.flatMap((result) =>
            result.type === 'return' ? [result.value] : []
          )
        );
        const authorities = commandWires.flatMap((wire) =>
          wire.operation === 'turn.start'
            ? [createHash('sha256').update(String(wire.body.workerControlToken)).digest('hex')]
            : []
        );
        expect(new Set(authorities).size).toBe(2);
        for (const command of commands)
          expect(['session.open', 'session.inspect', 'session.close', 'turn.start']).toContain(
            command.operation
          );
        expect(new Set(commands.map((command) => command.operationId)).size).toBe(commands.length);
        const allowed = [
          'image.acquire',
          'image.inspect',
          'sandbox.create',
          'bridge.open',
          'reference.import',
          'file.export',
          'workspace.collect',
          'bridge.close',
          'sandbox.delete',
          'storage.inspect',
        ];
        for (const effect of native.effects) expect(allowed).toContain(effect.kind);
        expect(new Set(native.effects.map((effect) => effect.requestId)).size).toBe(
          native.effects.length
        );
        const creates = native.effects.flatMap((effect, index) =>
          effect.kind === 'sandbox.create' ? [index] : []
        );
        expect(creates).toHaveLength(2);
        expect(
          native.effects.findIndex((effect) => effect.kind === 'sandbox.delete')
        ).toBeGreaterThan(creates[0]!);
        expect(native.effects.findIndex((effect) => effect.kind === 'sandbox.delete')).toBeLessThan(
          creates[1]!
        );
        expect(
          attempts
            .listSchedulerExecutionAttemptsForTurn(coreDb, secondScope)
            .map((attempt) => attempt.attemptId)
        ).toEqual([attemptId]);
      } finally {
        staleObservation = false;
        configuration = initial;
        release.resolve();
        for (const threadId of threadIds)
          for (const turn of store.listThreadTurns(workspaceId, threadId))
            native.executionFor(turn.id).completion.resolve();
        await admitted?.cleanup();
        await Promise.allSettled([...getSchedulerPreparationClaims(coreDb).values()]);
        for (const entry of attemptActionOwners
          .listQueuedSchedulerAdmissionEntries(coreDb)
          .filter((entry) => threadIds.includes(entry.threadId))) {
          await app.request(
            ...operationRequest('scheduler.cancel', {
              workspaceId,
              queueEntryId: entry.queueEntryId,
            })
          );
        }
        await Promise.allSettled(
          admissions.mock.results
            .filter((result) => result.type === 'return')
            .map((result) => result.value.closeout)
        );
        await Promise.allSettled(
          vi
            .mocked(executor.startTurn)
            .mock.results.filter((result) => result.type === 'return')
            .map((result) => result.value)
        );
        earlyContinuity.mockRestore();
        earlyCapacity.mockRestore();
        collection.mockRestore();
        commitObservation.mockRestore();
        materialization.mockRestore();
        commandObservation.mockRestore();
        dispatches.mockRestore();
        admissions.mockRestore();
        configRead.mockRestore();
        await native.restore();
        await shutdownControlStoreWorkerClient();
        closeTestCoreDb(workspaceDb);
        closeTestCoreDb(coreDb);
        rmSync(coreDb.dataRoot, { recursive: true, force: true });
      }
    },
    60_000
  );

  it('defers the held-placement claim refusal with its FIFO priority when the holder releases before dispatch classifies it', async () => {
    const coreDb = await createNativeFactoryCoreDb('openkit-cap-fifo-defer-');
    const ownerUserId = ensureLocalUser(coreDb);
    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    const workspaceId = DEMO_WORKSPACE_ID;
    recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId });
    const threadIds = ['first', 'second', 'third'].map((label) =>
      testEntityId('th', `th_reply_${label}`)
    );
    for (const threadId of threadIds)
      await store.createThread(workspaceId, 'Independent Task', threadId);
    const other = await store.createWorkspace('Disjoint placement');
    recordWorkspaceOwnerMembership({ coreDb, workspaceId: other.id, ownerUserId });
    const disjointThreadId = testEntityId('th', 'th_reply_disjoint');
    await store.createThread(other.id, 'Disjoint Task', disjointThreadId);
    const setup = createTestAgentSetup({
      requiredCapabilities: ['trusted-worker-inference-relay'],
    });
    const initial = createInMemoryRuntimeConfigSnapshot({
      ...loadRuntimeConfig(coreDb.dataRoot),
      agentManifests: [setup.manifest],
      gatewayConfig: createTestGatewayConfig(),
      providerRegistry: new ProviderRegistry([
        {
          id: 'agent-openrouter',
          displayName: 'Reply fixture',
          kind: 'local',
          models: ['openai/gpt-5.2'],
        },
      ]),
      openKitConfig: {
        defaults: { defaultAgentId: setup.manifest.id },
        nanohost: { maxActiveTurnsPerSandbox: 1 },
      },
    });
    const config = createRuntimeConfigManager({
      dataRoot: coreDb.dataRoot,
      initialSnapshot: initial,
    });
    const native = await createNativeTaskAdmissionFixture(coreDb, store, {
      readRuntimeConfig: () => config.current(),
    });
    const executor = native.executor;
    const admissions = vi.spyOn(productOwners, 'observeTurnAdmission');
    const dispatches = vi.spyOn(schedulerOwners, 'runSchedulerDispatchLoop');
    const app = createAppWithWorkspaceAuthority({
      coreDb,
      dataRoot: coreDb.dataRoot,
      store,
      turnExecutor: executor,
      runtimeConfigManager: config,
      fileAdmission: native.fileAdmission,
      workerControlGateway: native.workerControlGateway,
    });
    const requestIds = [
      '00000000-0000-4000-8000-000000000310',
      '00000000-0000-4000-8000-000000000311',
      '00000000-0000-4000-8000-000000000312',
      '00000000-0000-4000-8000-000000000313',
    ];
    const post = (index: number) =>
      app.request(
        ...operationRequest(
          'task.start',
          index === 3
            ? { workspaceId: other.id, threadId: disjointThreadId }
            : { workspaceId, threadId: threadIds[index]! },
          {
            body: JSON.stringify({
              requestId: requestIds[index],
              input: 'Run an independent Task and complete once the Workspace is released.',
            }),
          }
        )
      );
    const claim = nativeAttemptOwners.createSchedulerExecutionAttempt;
    const captured = Promise.withResolvers<() => void>();
    let heldReply = false;
    const claims = vi
      .spyOn(nativeAttemptOwners, 'createSchedulerExecutionAttempt')
      .mockImplementation(async (...args) => {
        try {
          return await claim(...args);
        } catch (error) {
          if (
            !heldReply &&
            error instanceof nativeAttemptOwners.ExecutionAttemptRefusal &&
            error.message === 'Execution placement has an unresolved writer.'
          ) {
            heldReply = true;
            const read = Promise.withResolvers<void>();
            captured.resolve(read.resolve);
            await read.promise;
          }
          throw error;
        }
      });
    let deliver: (() => void) | undefined;
    let secondResponse: ReturnType<typeof post> | undefined;
    let admitted: Awaited<ReturnType<typeof native.admitTurn>> | undefined;
    try {
      const firstResponse = await post(0);
      expect(firstResponse.status, await firstResponse.clone().text()).toBe(202);
      const first = (await firstResponse.json()).turn as ReturnType<FsStore['getTurnById']>;
      const firstWork = native.executionFor(first.id);
      const firstCloseout = admissions.mock.results.find((result) => result.type === 'return')!
        .value.closeout;
      await Promise.race([firstWork.launched.promise, firstCloseout]);
      const firstAttempt = await vi.waitFor(() => {
        const attempt = attempts.listSchedulerExecutionAttemptsForTurn(coreDb, {
          workspaceId,
          threadId: first.threadId,
          turnId: first.id,
        })[0]!;
        expect(attempt).toMatchObject({ phase: 'open', disposition: 'accepted' });
        return attempt;
      });
      const workspaceHeld = () =>
        journalOwners.kernelSchedulerScopeIsHeld(coreDb, [`workspace:${workspaceId}`]);
      expect(workspaceHeld()).toBe(true);
      secondResponse = post(1);
      deliver = await captured.promise;
      const entry = attemptActionOwners
        .listQueuedSchedulerAdmissionEntries(coreDb)
        .find((candidate) => candidate.threadId === threadIds[1])!;
      expect(entry).toMatchObject({ status: 'queued', workspaceId, threadId: threadIds[1] });
      const secondScope = { workspaceId, threadId: entry.threadId, turnId: entry.turnId };
      const thirdResponse = await post(2);
      expect(thirdResponse.status, await thirdResponse.clone().text()).toBe(202);
      const younger = attemptActionOwners
        .listQueuedSchedulerAdmissionEntries(coreDb)
        .find((candidate) => candidate.threadId === threadIds[2])!;
      expect(younger).toMatchObject({ status: 'queued', workspaceId, threadId: threadIds[2] });
      const youngerScope = { workspaceId, threadId: younger.threadId, turnId: younger.turnId };
      const disjointResponse = await post(3);
      expect(disjointResponse.status, await disjointResponse.clone().text()).toBe(202);
      const disjoint = attemptActionOwners
        .listQueuedSchedulerAdmissionEntries(coreDb)
        .find((candidate) => candidate.threadId === disjointThreadId)!;
      expect(disjoint).toMatchObject({ status: 'queued', workspaceId: other.id });
      firstWork.completion.resolve();
      await firstWork.execution;
      await firstCloseout;
      await vi.waitFor(
        () =>
          expect(
            attempts.requireSchedulerExecutionAttempt(coreDb, firstAttempt.attemptId)
          ).toMatchObject({ phase: 'closed', fenceRef: expect.any(String) }),
        { timeout: 30_000 }
      );
      expect(workspaceHeld()).toBe(false);
      const effectsBefore = native.effects.length;
      deliver();
      deliver = undefined;
      const { execution } = await vi.waitFor(() => {
        const index = dispatches.mock.calls.findIndex(
          ([input]) => input.callerQueueEntryId === entry.queueEntryId
        );
        const result = dispatches.mock.results[index];
        if (result?.type !== 'return') throw new Error('Original Task dispatch has not entered.');
        return { execution: result.value };
      });
      const pass = await execution;
      expect(pass.startedTurns.map((started) => started.dispatch.entry.queueEntryId)).toEqual([
        disjoint.queueEntryId,
      ]);
      const disjointAttempt = pass.startedTurns[0]!.dispatch.attempt;
      expect(disjointAttempt).toMatchObject({ workspaceId: other.id, turnId: disjoint.turnId });
      expect((await secondResponse).status).toBe(202);
      expect(attempts.listSchedulerExecutionAttemptsForTurn(coreDb, secondScope)).toEqual([]);
      expect(
        attemptActionOwners.requireSchedulerAdmissionEntry(coreDb, entry.queueEntryId)
      ).toEqual(entry);
      expect(
        native.effects
          .slice(effectsBefore)
          .map((effect) => (effect.input as { readonly leaseId?: string }).leaseId)
          .filter(
            (leaseId) =>
              leaseId !== undefined &&
              leaseId !== disjointAttempt.attemptId &&
              leaseId !== firstAttempt.attemptId
          )
      ).toEqual([]);
      expect(attempts.listSchedulerExecutionAttemptsForTurn(coreDb, youngerScope)).toEqual([]);
      expect(
        attemptActionOwners.requireSchedulerAdmissionEntry(coreDb, younger.queueEntryId)
      ).toEqual(younger);
      const disjointWork = native.executionFor(disjoint.turnId);
      disjointWork.completion.resolve();
      await disjointWork.execution;
      await vi.waitFor(
        () =>
          expect(
            attempts.requireSchedulerExecutionAttempt(coreDb, disjointAttempt.attemptId)
          ).toMatchObject({ phase: 'closed', fenceRef: expect.any(String) }),
        { timeout: 30_000 }
      );
      const launchId = testEntityId('launch', 'as_reply_second');
      admitted = await native.admitTurn(entry, {
        attemptId: testEntityId('attempt', 'attempt_reply_second'),
        launchId,
        candidateLaunchId: launchId,
      });
      expect(admitted.attempt).toMatchObject({ turnId: entry.turnId, phase: 'open' });
      expect(attempts.listSchedulerExecutionAttemptsForTurn(coreDb, youngerScope)).toEqual([]);
      expect(
        attemptActionOwners.requireSchedulerAdmissionEntry(coreDb, younger.queueEntryId)
      ).toEqual(younger);
    } finally {
      deliver?.();
      claims.mockRestore();
      await admitted?.cleanup();
      for (const threadId of threadIds)
        for (const turn of store.listThreadTurns(workspaceId, threadId))
          native.executionFor(turn.id).completion.resolve();
      for (const turn of store.listThreadTurns(other.id, disjointThreadId))
        native.executionFor(turn.id).completion.resolve();
      await secondResponse?.catch(() => undefined);
      await Promise.allSettled([...getSchedulerPreparationClaims(coreDb).values()]);
      for (const entry of attemptActionOwners
        .listQueuedSchedulerAdmissionEntries(coreDb)
        .filter((entry) => threadIds.includes(entry.threadId))) {
        await app.request(
          ...operationRequest('scheduler.cancel', {
            workspaceId,
            queueEntryId: entry.queueEntryId,
          })
        );
      }
      await Promise.allSettled(
        admissions.mock.results
          .filter((result) => result.type === 'return')
          .map((result) => result.value.closeout)
      );
      await Promise.allSettled(
        vi
          .mocked(executor.startTurn)
          .mock.results.filter((result) => result.type === 'return')
          .map((result) => result.value)
      );
      admissions.mockRestore();
      dispatches.mockRestore();
      await native.restore();
      await shutdownControlStoreWorkerClient();
      closeTestCoreDb(coreDb);
      rmSync(coreDb.dataRoot, { recursive: true, force: true });
    }
  }, 120_000);

  it('dispatches a younger fresh-storage Task while a deferred Task waits only on its held selected storage', async () => {
    type FactoryManifest = ReturnType<typeof createTestAgentSetup>['manifest'];
    const coreDb = await createNativeFactoryCoreDb('openkit-cap-storage-only-');
    const dataRoot = coreDb.dataRoot;
    const ownerUserId = ensureLocalUser(coreDb);
    const workspaceId = testEntityId('ws', 'workspace_storage_only_hold');
    const threadIds = ['codex', 'opencode', 'held', 'fresh'].map((label) =>
      testEntityId('th', `thread_storage_only_${label}`)
    );
    const store = new FsStore({ dataRoot });
    const fixture = createDemoWorkspaceForUser(ownerUserId);
    await store.importWorkspaceSnapshot({
      workspace: {
        ...fixture.workspace,
        id: workspaceId,
        counts: { threadCount: 1, artifactCount: 0, knowledgeEntryCount: 0 },
      },
      threads: [
        { ...fixture.thread, id: threadIds[0]!, owner: { kind: 'workspace', workspaceId } },
      ],
      turns: [],
      knowledge: [],
      artifacts: [],
      itemRevisions: [],
      turnEvents: [],
      ...notebookImportFixture({ workspaceId, knowledge: [], userId: ownerUserId }),
    });
    for (const threadId of threadIds.slice(1))
      await store.createThread(workspaceId, 'Storage-only hold', threadId);
    recordWorkspaceOwnerMembership({ coreDb, ownerUserId, workspaceId });
    const [codex, opencode] = ['codex', 'opencode'].map(
      (adapter) =>
        createTestAgentSetup({
          adapter,
          agentId: `agent-${adapter}`,
          imageRef: `sha256:${'f'.repeat(64)}`,
          requiredCapabilities: ['trusted-worker-inference-relay'],
        }).manifest
    ) as [FactoryManifest, FactoryManifest];
    for (const manifest of [codex, opencode]) await admitFactoryNativeEnvironment(coreDb, manifest);
    const configuration = createInMemoryRuntimeConfigSnapshot({
      ...loadRuntimeConfig(dataRoot),
      agentManifests: [codex, opencode],
      gatewayConfig: createTestGatewayConfig(),
      providerRegistry: new ProviderRegistry([
        {
          id: 'agent-openrouter',
          displayName: 'Storage-only hold fixture',
          kind: 'local',
          models: ['openai/gpt-5.2'],
        },
      ]),
    });
    const native = await createNativeTaskAdmissionFixture(coreDb, store, {
      readRuntimeConfig: () => configuration,
    });
    const queue = async (
      label: string,
      threadId: string,
      manifest: FactoryManifest,
      storage?: { readonly storageRef: string; readonly revision: number }
    ) => {
      const entry = await createTestQueueEntry(coreDb, {
        backendId: 'nanohost',
        queueEntryId: `queue:${testEntityId('attempt', `lease_storage_only_${label}`)}`,
        requestId: testEntityId('tu', `request_storage_only_${label}`).slice(3),
        requestedAgentId: manifest.id,
        workspaceId,
        threadId,
        turnId: testEntityId('tu', `turn_storage_only_${label}`),
        text: `Run ${label}`,
        workerStorageChoice: storage
          ? {
              expectedRevision: storage.revision,
              goalId: null,
              kind: 'selected',
              purpose: 'work',
              storageRef: storage.storageRef,
              taskId: null,
            }
          : undefined,
        triggerActor: { kind: 'user', id: ownerUserId },
      });
      await publishFactoryAdmission(store, entry);
      return entry;
    };
    const admit = (entry: Awaited<ReturnType<typeof queue>>, label: string) =>
      native.admitTurn(entry, {
        attemptId: testEntityId('attempt', `lease_storage_only_${label}`),
        launchId: testEntityId('launch', `as_storage_only_${label}`),
        candidateLaunchId: testEntityId('launch', `as_storage_only_${label}`),
      });
    const retainedStorage = async () =>
      (await readFactoryStorageBinding(
        coreDb,
        originalLaunch(coreDb, {
          workspaceId,
          threadId: threadIds[0]!,
          turnId: testEntityId('tu', 'turn_storage_only_codex'),
        }).retainedStorage.storageRef
      ))!;
    const claim = nativeAttemptOwners.createSchedulerExecutionAttempt;
    const claimed: { readonly turnId: string; readonly refusal?: string }[] = [];
    const claims = vi
      .spyOn(nativeAttemptOwners, 'createSchedulerExecutionAttempt')
      .mockImplementation(async (...args) => {
        try {
          const attempt = await claim(...args);
          claimed.push({ turnId: args[1].entry.turnId });
          return attempt;
        } catch (error) {
          claimed.push({
            turnId: args[1].entry.turnId,
            refusal:
              error instanceof nativeAttemptOwners.ExecutionAttemptRefusal ? error.reason : 'other',
          });
          throw error;
        }
      });
    let younger: Awaited<ReturnType<typeof admit>> | undefined;
    try {
      for (const [label, threadId, manifest] of [
        ['codex', threadIds[0]!, codex],
        ['opencode', threadIds[1]!, opencode],
      ] as const) {
        const admitted = await admit(
          await queue(
            label,
            threadId,
            manifest,
            label === 'codex' ? undefined : await retainedStorage()
          ),
          label
        );
        try {
          expect((await admitted.complete()).startedTurns).toHaveLength(1);
        } finally {
          await admitted.cleanup();
        }
      }
      const storage = await retainedStorage();
      const target = await readAdmittedNanoHostNamed(coreDb, 'nanohost.runtime-target', {
        targetId: storage.runtimeTargetId,
      });
      if (!target?.ready) throw new Error('Volume hold fixture requires its ready Native target.');
      const holder = await queue(
        'volume-holder',
        (await store.createThread(workspaceId, 'Volume holder')).id,
        opencode,
        storage
      );
      const holderAttemptId = testEntityId('attempt', 'lease_storage_only_holder');
      const now = () => new Date().toISOString();
      recordTestExecutionAttempt(coreDb, {
        entry: holder,
        attemptId: holderAttemptId,
        launchId: testEntityId('launch', 'as_storage_only_holder'),
        inputRef: 'volume-holder-package',
        bindingRef: 'volume-holder-binding',
        now,
      });
      retainPreparedTestNanoHostSubmission(coreDb, {
        admission: holder,
        attemptId: holderAttemptId,
        targetId: target.targetId,
        generation: String(target.connectionGeneration),
        observedAt: now(),
        exclusionRefs: [storage.storageRef],
      });
      expect(journalOwners.kernelSchedulerScopeIsHeld(coreDb, [storage.storageRef])).toBe(true);
      expect(journalOwners.kernelSchedulerScopeIsHeld(coreDb, [`workspace:${workspaceId}`])).toBe(
        false
      );
      const held = await queue('held', threadIds[2]!, codex, storage);
      const fresh = await queue('fresh', threadIds[3]!, codex);
      claimed.length = 0;
      younger = await admit(fresh, 'fresh');
      expect(claimed).toEqual([
        { turnId: held.turnId, refusal: 'placement-held' },
        { turnId: fresh.turnId },
      ]);
      expect(younger.attempt).toMatchObject({ turnId: fresh.turnId, phase: 'open' });
      expect(
        attempts.listSchedulerExecutionAttemptsForTurn(coreDb, {
          workspaceId,
          threadId: held.threadId,
          turnId: held.turnId,
        })
      ).toEqual([]);
      expect(attemptActionOwners.requireSchedulerAdmissionEntry(coreDb, held.queueEntryId)).toEqual(
        held
      );
      expect(journalOwners.kernelSchedulerScopeIsHeld(coreDb, [storage.storageRef])).toBe(true);
    } finally {
      claims.mockRestore();
      await younger?.cleanup();
      await native.restore();
      await shutdownControlStoreWorkerClient();
      closeTestCoreDb(coreDb);
      rmSync(dataRoot, { recursive: true, force: true });
    }
  }, 120_000);

  it('gives a deferred Task the next claim when its holder releases after a younger Task passes selection', async () => {
    const coreDb = await createNativeFactoryCoreDb('openkit-cap-claim-order-');
    const dataRoot = coreDb.dataRoot;
    const ownerUserId = ensureLocalUser(coreDb);
    const workspaceId = testEntityId('ws', 'workspace_claim_order');
    const threadIds = ['holder', 'deferred', 'younger'].map((label) =>
      testEntityId('th', `thread_claim_order_${label}`)
    );
    const store = new FsStore({ dataRoot });
    const fixture = createDemoWorkspaceForUser(ownerUserId);
    await store.importWorkspaceSnapshot({
      workspace: {
        ...fixture.workspace,
        id: workspaceId,
        counts: { threadCount: 1, artifactCount: 0, knowledgeEntryCount: 0 },
      },
      threads: [
        { ...fixture.thread, id: threadIds[0]!, owner: { kind: 'workspace', workspaceId } },
      ],
      turns: [],
      knowledge: [],
      artifacts: [],
      itemRevisions: [],
      turnEvents: [],
      ...notebookImportFixture({ workspaceId, knowledge: [], userId: ownerUserId }),
    });
    for (const threadId of threadIds.slice(1))
      await store.createThread(workspaceId, 'Claim order', threadId);
    recordWorkspaceOwnerMembership({ coreDb, ownerUserId, workspaceId });
    const codex = createTestAgentSetup({
      adapter: 'codex',
      agentId: 'agent-codex',
      imageRef: `sha256:${'f'.repeat(64)}`,
      requiredCapabilities: ['trusted-worker-inference-relay'],
    }).manifest;
    await admitFactoryNativeEnvironment(coreDb, codex);
    const configuration = createInMemoryRuntimeConfigSnapshot({
      ...loadRuntimeConfig(dataRoot),
      agentManifests: [codex],
      gatewayConfig: createTestGatewayConfig(),
      providerRegistry: new ProviderRegistry([
        {
          id: 'agent-openrouter',
          displayName: 'Claim order fixture',
          kind: 'local',
          models: ['openai/gpt-5.2'],
        },
      ]),
    });
    const native = await createNativeTaskAdmissionFixture(coreDb, store, {
      readRuntimeConfig: () => configuration,
    });
    const queue = async (label: string, threadId: string) => {
      const entry = await createTestQueueEntry(coreDb, {
        backendId: 'nanohost',
        queueEntryId: `queue:${testEntityId('attempt', `lease_claim_order_${label}`)}`,
        requestId: testEntityId('tu', `request_claim_order_${label}`).slice(3),
        requestedAgentId: codex.id,
        workspaceId,
        threadId,
        turnId: testEntityId('tu', `turn_claim_order_${label}`),
        text: `Run ${label}`,
        triggerActor: { kind: 'user', id: ownerUserId },
      });
      await publishFactoryAdmission(store, entry);
      return entry;
    };
    const admit = (entry: Awaited<ReturnType<typeof queue>>, label: string) =>
      native.admitTurn(entry, {
        attemptId: testEntityId('attempt', `lease_claim_order_${label}`),
        launchId: testEntityId('launch', `as_claim_order_${label}`),
        candidateLaunchId: testEntityId('launch', `as_claim_order_${label}`),
      });
    const workspaceHeld = () =>
      journalOwners.kernelSchedulerScopeIsHeld(coreDb, [`workspace:${workspaceId}`]);
    const claim = nativeAttemptOwners.createSchedulerExecutionAttempt;
    const claimed: { readonly turnId: string; readonly refusal?: string }[] = [];
    let beforeClaim: ((turnId: string) => Promise<void>) | undefined;
    const claims = vi
      .spyOn(nativeAttemptOwners, 'createSchedulerExecutionAttempt')
      .mockImplementation(async (...args) => {
        await beforeClaim?.(args[1].entry.turnId);
        try {
          const attempt = await claim(...args);
          claimed.push({ turnId: args[1].entry.turnId });
          return attempt;
        } catch (error) {
          claimed.push({
            turnId: args[1].entry.turnId,
            refusal:
              error instanceof nativeAttemptOwners.ExecutionAttemptRefusal ? error.reason : 'other',
          });
          throw error;
        }
      });
    let holder: Awaited<ReturnType<typeof admit>> | undefined;
    let winner: Awaited<ReturnType<typeof admit>> | undefined;
    try {
      holder = await admit(await queue('holder', threadIds[0]!), 'holder');
      expect(workspaceHeld()).toBe(true);
      const deferred = await queue('deferred', threadIds[1]!);
      const younger = await queue('younger', threadIds[2]!);
      let released = false;
      beforeClaim = async (turnId) => {
        if (turnId !== younger.turnId) return;
        beforeClaim = undefined;
        expect(workspaceHeld()).toBe(true);
        await holder!.complete();
        await vi.waitFor(() => expect(workspaceHeld()).toBe(false), { timeout: 30_000 });
        released = true;
      };
      claimed.length = 0;
      await expect(admit(younger, 'younger')).rejects.toThrow(
        'Native admission returned without its Turn.'
      );
      expect(released).toBe(true);
      expect(claimed).toEqual([
        { turnId: deferred.turnId, refusal: 'placement-held' },
        { turnId: younger.turnId, refusal: 'placement-held' },
      ]);
      for (const entry of [deferred, younger]) {
        expect(
          attempts.listSchedulerExecutionAttemptsForTurn(coreDb, {
            workspaceId,
            threadId: entry.threadId,
            turnId: entry.turnId,
          })
        ).toEqual([]);
        expect(
          attemptActionOwners.requireSchedulerAdmissionEntry(coreDb, entry.queueEntryId)
        ).toEqual(entry);
      }
      claimed.length = 0;
      winner = await admit(deferred, 'deferred');
      expect(claimed).toEqual([{ turnId: deferred.turnId }]);
      expect(winner.attempt).toMatchObject({ turnId: deferred.turnId, phase: 'open' });
      expect(
        attempts.listSchedulerExecutionAttemptsForTurn(coreDb, {
          workspaceId,
          threadId: younger.threadId,
          turnId: younger.turnId,
        })
      ).toEqual([]);
      expect(
        attemptActionOwners.requireSchedulerAdmissionEntry(coreDb, younger.queueEntryId)
      ).toEqual(younger);
    } finally {
      claims.mockRestore();
      await winner?.cleanup();
      await holder?.cleanup();
      await native.restore();
      await shutdownControlStoreWorkerClient();
      closeTestCoreDb(coreDb);
      rmSync(dataRoot, { recursive: true, force: true });
    }
  }, 120_000);

  it.each(['busy', 'uncertain'] as const)(
    'reports one incompatible %s resident as saturated without a second Sandbox effect',
    async (residentState) => {
      const coreDb = await createNativeFactoryCoreDb(`openkit-cap-saturated-${residentState}-`);
      const effects: NanoHostSessionEffectRequest[] = [];
      onTestFinished(async () => {
        await shutdownControlStoreWorkerClient();
        closeTestCoreDb(coreDb);
        rmSync(coreDb.dataRoot, { recursive: true, force: true });
      });

      const ownerUserId = ensureLocalUser(coreDb);
      const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
      recordWorkspaceOwnerMembership({ coreDb, ownerUserId, workspaceId: DEMO_WORKSPACE_ID });
      await recordTestNativeRuntimeTarget(coreDb, 'target_capacity_guard', {
        identityId: 'identity_capacity_guard',
        deploymentId: 'deployment_capacity_guard',
        physicalEpoch: TEST_NANOHOST_PHYSICAL_EPOCH,
      });
      const owner = currentAdmittedTestNanoHostOwner(coreDb)!;
      const sandboxRuntimeId = testEntityId('sbxi', 'sandbox-runtime-capacity-guard');
      await createTestHarnessOnReadySandbox(coreDb, owner, {
        adapterId: 'codex',
        adapterVersion: '0.153.4',
        harnessBindingRef: 'harness-binding-capacity-guard',
        harnessCompatibilityKey: 'c'.repeat(64),
        harnessInstanceId: 'harness-capacity-guard',
        imageDigest: `sha256:${'1'.repeat(64)}`,
        originPhysicalEpoch: TEST_NANOHOST_PHYSICAL_EPOCH,
        sandboxBindingRef: 'sandbox-binding-capacity-guard',
        sandboxCompatibilityKey: 'b'.repeat(64),
        sandboxIntegrationBindingRef: 'integration-binding-capacity-guard',
        sandboxRuntimeId,
        runtimeTargetId: 'target_capacity_guard',
        timestamp: '2026-09-06T00:00:00.000Z',
      });
      const residentLaunchId = testEntityId('launch', 'as_capacity_guard_resident');
      await harnessRecords.openNanoHostHarnessHandle(owner, {
        bindingCompatibilityKey: 'd'.repeat(64),
        launchId: residentLaunchId,
        harnessHandleId: 'binding-capacity-guard',
        effectiveSetupGeneration: 1,
        harnessInstanceId: 'harness-capacity-guard',
        threadId: 'th_00000000-0000-7e51-97fc-1eab919d6dc2',
        timestamp: '2026-09-06T00:00:00.000Z',
        workspaceId: 'ws_00000000-0000-7ba9-891a-e2ba53e69f41',
      });
      if (residentState === 'busy') {
        const attemptId = testEntityId('attempt', 'lease_busy');
        const turnId = 'tu_00000000-0000-7c04-875c-717df339cee2';
        const proof = {
          incarnationId: sandboxRuntimeId,
          originalKey: `start-${attemptId}`,
          timestamp: '2026-09-06T00:00:00.000Z',
          harnessId: 'harness-capacity-guard',
          handleId: 'binding-capacity-guard',
          sequence: 1,
        };
        sandboxFixture(coreDb)('join', {
          participantId: testEntityId('sp', attemptId),
          dbGeneration: 1,
          workspaceId: 'ws_00000000-0000-7ba9-891a-e2ba53e69f41',
          threadId: 'th_00000000-0000-7e51-97fc-1eab919d6dc2',
          launchId: residentLaunchId,
          attemptId,
          turnId,
          runOccurrenceId: attemptId,
          physicalGroupId: attemptId,
          agentId: 'agent_worker',
          principalId: 'fixture-principal',
          role: 'worker',
          sandboxRuntimeId,
          harnessInstanceId: proof.harnessId,
          harnessHandleId: proof.handleId,
          harnessSequence: 1,
          sharingGroup: proof.harnessId,
          exposureDigest: 'digest',
          exposureVersion: '1',
          launchSpecDigest: 'spec',
          originalLaunchRef: createHash('sha256').update(attemptId).digest('hex'),
          originalPlacementRef: `worker_backend_sessions:${attemptId}`,
          timestamp: proof.timestamp,
        });
        sandboxFixture(coreDb)('settleRun', {
          ...proof,
          result: { operation: 'turn.start', attemptId, turnId },
        });
      } else {
        await harnessRecords.fenceNanoHostSandboxRuntime(owner, {
          sandboxBindingRef: 'sandbox-binding-capacity-guard',
          timestamp: '2026-09-06T00:00:00.000Z',
        });
        sandboxFixture(coreDb)('markLost', {
          sandboxRuntimeId,
          timestamp: '2026-09-06T00:00:00.000Z',
        });
        const beforeSnapshot = await readAdmittedResidentEvidenceSnapshot(coreDb, undefined);
        expect(beforeSnapshot.sandboxes).toContainEqual(
          expect.objectContaining({
            sandbox_runtime_id: sandboxRuntimeId,
            lifecycle_state: 'lost',
            health_state: 'unknown',
            drain_state: 'draining',
            cleanup_state: 'unknown',
          })
        );
      }

      const peerEffect = async (request: NanoHostSessionEffectRequest): Promise<unknown> => {
        effects.push(request);
        return {};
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
        store,
        nanoHostRecovery: testNanoHostRecoveryJoins({ value: { owner } }),
        readRuntimeConfig: () => loadRuntimeConfig(coreDb.dataRoot),
        env: {},
        nanoHostSessionDispatch: sessionDispatch,
        workerControlGateway: new WorkerControlGateway(),
      });
      const backend = requireWorkerGovernanceBackend(runtime.turnExecutor.executionBackend);

      const desiredSetup = createTestAgentSetup({ imageRef: `sha256:${'2'.repeat(64)}` });
      desiredSetup.manifest.runtime.image = {
        kind: 'reference',
        pullPolicy: 'never',
        ref: `sha256:${'2'.repeat(64)}`,
      };
      await admitFactoryNativeEnvironment(coreDb, desiredSetup.manifest);
      const desiredThread = await store.createThread(DEMO_WORKSPACE_ID, 'Desired saturated');
      const desiredTurnId = testEntityId('tu', 'turn_capacity_guard_desired');
      const desiredLaunchId = testEntityId('launch', 'as_capacity_guard_desired');
      const desiredTurn = await store.createTurn(
        DEMO_WORKSPACE_ID,
        desiredThread.id,
        'Check saturated capacity',
        { kind: 'user', id: ownerUserId },
        null,
        { turnId: desiredTurnId, status: 'pending', agentId: desiredSetup.manifest.id }
      );
      const resolved = await resolveAgentEnvironmentPackage({
        coreDb,
        agentSetup: desiredSetup,
        backend: { kind: 'openshell' },
        captureCoverage: { scope: 'server', value: 'off' },
        createdAt: '2026-09-06T00:00:00.000Z',
        launchId: desiredLaunchId,
        requestId: null,
        triggerActor: { kind: 'user', id: ownerUserId },
        turn: desiredTurn,
        turnInput: 'Check saturated capacity',
        workspaceCwd: '/workspace',
        workspaceRoots: [],
      });
      const baseDesired: AgentEnvironmentPackage = {
        ...resolved,
        snapshotId: 'snapshot_capacity_guard_desired',
        extensions: {
          ...resolved.extensions,
          openkit: {
            ...(resolved.extensions.openkit as Record<string, unknown>),
            workerStorage: {
              workSlotRef: workerStorageDefaultWorkSlotRef(DEMO_WORKSPACE_ID, desiredThread.id),
            },
          },
        },
      };
      const desiredPackage = AgentEnvironmentPackageSchema.parse({
        ...baseDesired,
        extensions: {
          ...baseDesired.extensions,
          openkit: {
            ...(baseDesired.extensions.openkit as Record<string, unknown>),
            sessionWorkspace: planSessionWorkspaceMaterialization({
              environmentPackage: baseDesired,
            }),
          },
        },
      });

      expect(await backend.inspectMaterializationCapacity?.(desiredPackage)).toBe(
        'capacity-saturated'
      );
      expect(effects).toEqual([]);
      expect(
        (await readAdmittedResidentEvidenceSnapshot(coreDb, undefined)).sandboxes
      ).toHaveLength(1);
    }
  );
});
