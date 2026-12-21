// Contract: docs/core/runtime-model.md and docs/core/sandbox.md: Worker image inspection
// validates the declared retained /openkit/threads root and release identity compatibility
// before any Sandbox or storage effects occur, and cleanupSession emits no extra effects.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentEnvironmentPackageSchema } from '@openkit/config-schema';
import { describe, expect, it, onTestFinished } from 'vitest';
import { createDefaultWorkerControlGateway } from '../app.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { loadRuntimeConfig } from '../config/runtime-config.js';
import { FsStore } from '../lib/store.js';
import { ProviderRegistry } from '../providers/registry.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import { readDataRootLayoutMarker } from '../storage/fs-layout.js';
import {
  readAdmittedBackendSession,
  readAdmittedSandboxRuntimeRecords,
  reopenAdmittedTestNanoHost,
  testNanoHostRecoveryJoins,
} from '../test-support/admitted-nanohost.js';
import {
  createTestAgentSetup,
  createTestGatewayConfig,
} from '../test-support/agent-environment.js';
import {
  createDemoStore,
  createDemoWorkspaceForUser,
  DEMO_THREAD_ID,
  DEMO_WORKSPACE_ID,
} from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { recordTestExecutionAttempt } from '../test-support/execution-attempt.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { nanoHostObjectExchangeFromEffects } from '../test-support/nanohost-object-adapter.js';
import {
  admitTestNativeEnvironmentForRoot,
  recordTestNativeRuntimeTarget,
} from '../test-support/native-environment.js';
import {
  admitFactoryNativeEnvironment,
  createNativeFactoryCoreDb,
  publishFactoryAdmission,
  readFactoryWorkspaceBindings,
} from '../test-support/native-factory-admission.js';
import { publishNativeTaskFixturePolicy } from '../test-support/native-task-admission.js';
import { notebookImportFixture } from '../test-support/notebook-import.js';
import { TEST_WORKER_RELEASE_IDENTITY } from '../test-support/release-identity.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import {
  createModeledNanoHostObjectExchange,
  TEST_CREATE_RECEIPT_STORE_ID,
  TEST_NANOHOST_PHYSICAL_EPOCH,
} from '../test-support/stock-nanohost-peer.js';
import {
  closeTestCoreDb,
  createTestCoreDb,
  createTestWorkspaceDb,
  disposeTestStore,
  openTestNativeCore,
  shutdownControlStoreWorkerClient,
} from '../test-support/store.js';
import { standardNanoHostImageInspection } from '../test-support/worker-supply-resident.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { recordAgentEnvironmentPackageSnapshot } from './aep-snapshot-ledger.js';
import { resolveAgentEnvironmentPackage } from './agent-environment.js';
import { requireSchedulerExecutionAttempt } from './execution-attempt-records.js';
import {
  bindSchedulerExecutionAttemptSession,
  createSchedulerExecutionAttempt as createSchedulerExecutionAttemptAsync,
  finalizeSchedulerExecutionAttemptInput,
} from './execution-attempts.js';
import type {
  NanoHostSessionDispatch,
  NanoHostSessionEffectRequest,
} from './nanohost-session-dispatch.js';
import { runSchedulerDispatchLoop } from './scheduler-dispatch-loop.js';
import { createConfiguredWorkerLifecycleRuntime } from './turn-executor-factory.js';
import { recordWorkerBackendSessionMaterializing } from './worker-backend-sessions.js';
import { WorkerControlGateway } from './worker-control-gateway.js';
import type { WorkerGovernanceBackend } from './worker-governance-backend.js';
import { prepareWorkerTurnJournalIntents } from './worker-governance-turn-executor.js';

async function prepareImageAdmissionFixture(options: {
  label: string;
  coreReleaseIdentity: typeof TEST_WORKER_RELEASE_IDENTITY | undefined;
  transformInspect: (
    facts: ReturnType<typeof standardNanoHostImageInspection>
  ) => Record<string, unknown>;
}) {
  const dataRoot = mkdtempSync(join(tmpdir(), `openkit-image-admission-${options.label}-`));
  const coreDb = createTestCoreDb(dataRoot);
  onTestFinished(async () => {
    await disposeTestStore(dataRoot);
    closeTestCoreDb(coreDb);
  });

  await openTestNativeCore(coreDb);
  const userId = ensureLocalUser(coreDb);
  const workspaceId = testEntityId('ws', `ws_img_${options.label}`);
  const threadId = testEntityId('th', `th_img_${options.label}`);
  const turnId = testEntityId('tu', `tu_img_${options.label}`);
  const launchId = testEntityId('launch', `as_img_${options.label}`);
  const attemptId = testEntityId('attempt', `lease_img_${options.label}`);
  const sandboxBindingRef = `binding_img_${options.label}`;
  const snapshotId = `snapshot_img_${options.label}`;

  const store = new FsStore({ dataRoot });
  const demo = createDemoWorkspaceForUser(userId);
  await store.importWorkspaceSnapshot({
    workspace: {
      ...demo.workspace,
      id: workspaceId,
      counts: { threadCount: 1, artifactCount: 0, knowledgeEntryCount: 0 },
    },
    threads: [{ ...demo.thread, id: threadId, owner: { kind: 'workspace', workspaceId } }],
    turns: [],
    knowledge: [],
    itemRevisions: [],
    artifacts: [],
    turnEvents: [],
    ...notebookImportFixture({
      knowledge: [],
      userId,
      instructionReference: `image-admission:${options.label}`,
    }),
  });
  await shutdownControlStoreWorkerClient();
  recordWorkspaceOwnerMembership({ coreDb, ownerUserId: userId, workspaceId });
  await shutdownControlStoreWorkerClient();
  await openTestNativeCore(coreDb);

  const agentSetup = createTestAgentSetup();
  const nativeEnv = await admitTestNativeEnvironmentForRoot(coreDb, agentSetup.manifest);
  const deploymentId = readDataRootLayoutMarker(dataRoot).deploymentId;
  const target = await recordTestNativeRuntimeTarget(coreDb, `target_${options.label}`, {
    identityId: `identity_${options.label}`,
    deploymentId,
    physicalEpoch: TEST_NANOHOST_PHYSICAL_EPOCH,
  });
  const config = loadRuntimeConfig(dataRoot);
  await publishNativeTaskFixturePolicy(coreDb, config);

  const effects: NanoHostSessionEffectRequest[] = [];
  const peerEffect = async (request: NanoHostSessionEffectRequest): Promise<unknown> => {
    effects.push(request);
    if (request.kind === 'image.acquire') {
      return { digest: `sha256:${'a'.repeat(64)}` };
    }
    if (request.kind === 'image.inspect') {
      return options.transformInspect(standardNanoHostImageInspection(request));
    }
    throw new Error(`Unexpected NanoHost effect ${request.kind}.`);
  };
  const dispatch: NanoHostSessionDispatch = {
    effect: async (requestOrConnection, carriedRequest) =>
      peerEffect(carriedRequest ?? (requestOrConnection as NanoHostSessionEffectRequest)),
    objectExchange: nanoHostObjectExchangeFromEffects(peerEffect, {
      coreDb,
      storage: nativeEnv.value,
      targetId: target.targetId,
      identityId: target.identityId,
      deploymentId,
      physicalEpoch: TEST_NANOHOST_PHYSICAL_EPOCH,
      connectionGeneration: target.connectionGeneration,
      receiptStoreId: target.receiptStoreId ?? TEST_CREATE_RECEIPT_STORE_ID,
    }),
    async poll() {
      return null;
    },
    async result() {},
    async route() {
      throw new Error('Unexpected semantic route.');
    },
  };

  const runtime = createConfiguredWorkerLifecycleRuntime({
    releaseIdentity: options.coreReleaseIdentity,
    coreDb,
    store,
    fileAdmission: new FileStorageAdmission(dataRoot, () => 0n),
    nanoHostRecovery: testNanoHostRecoveryJoins(nativeEnv),
    readRuntimeConfig: () => config,
    env: {},
    nanoHostSessionDispatch: dispatch,
    workerControlGateway: new WorkerControlGateway(),
  });
  const backend = (runtime.turnExecutor as unknown as { backend: WorkerGovernanceBackend }).backend;

  const basePackage = await resolveAgentEnvironmentPackage({
    coreDb,
    agentSetup,
    backend: { kind: 'openshell' },
    captureCoverage: { scope: 'server', value: 'off' },
    createdAt: '2026-08-21T00:00:00.000Z',
    launchId,
    requestId: testEntityId('tu', `req_img_${options.label}`).slice(3),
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
    turnInput: 'Image admission fixture',
    workspaceCwd: '/workspace',
    workspaceRoots: [],
  });
  delete basePackage.runtime.environment;
  const environmentPackage = AgentEnvironmentPackageSchema.parse({
    ...basePackage,
    snapshotId,
  });

  await store.createTurn(
    workspaceId,
    threadId,
    'Image admission fixture',
    { kind: 'user', id: userId },
    null,
    {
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
    }
  );
  const entry = await createTestQueueEntry(coreDb, {
    backendId: 'nanohost',
    queueEntryId: `queue:${attemptId}`,
    requestId: environmentPackage.scope.requestId,
    requestedAgentId: environmentPackage.agent.agentId,
    workspaceId,
    threadId,
    turnId,
    text: 'Image admission fixture',
    triggerActor: { kind: 'user', id: userId },
  });
  await withWorkerWorkspaceMembership(
    coreDb,
    { mode: 'workspace', workspaceId, listMembers: true },
    async () => {
      const created = await createSchedulerExecutionAttemptAsync(coreDb, {
        attemptId,
        entry,
        preparationInput: { admission: entry },
        now: () => new Date().toISOString(),
      });
      await bindSchedulerExecutionAttemptSession(coreDb, {
        attemptId: created.attemptId,
        launchId,
        now: () => new Date().toISOString(),
      });
      await finalizeSchedulerExecutionAttemptInput(coreDb, {
        attemptId: created.attemptId,
        inputRef: snapshotId,
        bindingRef: sandboxBindingRef,
        now: () => new Date().toISOString(),
      });
    }
  );
  const planned = await backend.planSession(environmentPackage);
  const wsDb = createTestWorkspaceDb(dataRoot, workspaceId);
  try {
    await recordAgentEnvironmentPackageSnapshot(wsDb, {
      environmentPackage,
      createdAt: environmentPackage.createdAt,
    });
    const attempt = requireSchedulerExecutionAttempt(coreDb, attemptId);
    const journalIntents = await prepareWorkerTurnJournalIntents(
      wsDb,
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
    closeTestCoreDb(wsDb);
  }
  await recordWorkerBackendSessionMaterializing(coreDb, {
    identity: planned,
    backendVersion: '0.0.99',
    backendLineage: {
      kind: 'reference',
      imageRef:
        environmentPackage.runtime.image.kind === 'reference'
          ? environmentPackage.runtime.image.ref
          : `sha256:${'a'.repeat(64)}`,
    },
    lineage: { workspaceId, threadId, turnId },
    sandboxBindingRef,
  });

  return {
    coreDb,
    backend,
    environmentPackage,
    sandboxBindingRef,
    targetId: target.targetId,
    effects,
  };
}

describe('worker image admission and release compatibility', () => {
  it('refuses a Worker image without the declared retained Thread root before Sandbox creation', async () => {
    const { coreDb, backend, environmentPackage, sandboxBindingRef, targetId, effects } =
      await prepareImageAdmissionFixture({
        label: 'thread_root',
        coreReleaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
        transformInspect: (facts) => ({
          ...facts,
          storageLayout: {
            ...facts.storageLayout,
            targets: facts.storageLayout.targets.filter(
              (target) => target.target !== '/openkit/threads'
            ),
          },
        }),
      });

    await expect(
      backend.materialize(environmentPackage, {
        workspaceRoots: [],
        sandboxBindingRef,
      })
    ).rejects.toThrow('retained /openkit/threads');
    expect(effects.map((effect) => effect.kind)).toEqual(['image.acquire', 'image.inspect']);
    await backend.cleanupSession(await backend.planSession(environmentPackage));
    expect(effects.map((effect) => effect.kind)).toEqual(['image.acquire', 'image.inspect']);
    expect(await readAdmittedSandboxRuntimeRecords(coreDb, targetId)).toEqual([]);
  });

  it.each([
    {
      label: 'missing image identity',
      observed: undefined,
      core: TEST_WORKER_RELEASE_IDENTITY,
      expectedEffects: ['image.acquire', 'image.inspect'],
    },
    {
      label: 'unknown image identity',
      observed: null,
      core: TEST_WORKER_RELEASE_IDENTITY,
      expectedEffects: ['image.acquire', 'image.inspect'],
    },
    {
      label: 'older image release',
      observed: { sourceCommit: 'b'.repeat(40), releaseTag: null },
      core: TEST_WORKER_RELEASE_IDENTITY,
      expectedEffects: ['image.acquire', 'image.inspect'],
    },
    {
      label: 'unknown Core build',
      observed: TEST_WORKER_RELEASE_IDENTITY,
      core: undefined,
      expectedEffects: [],
    },
  ])(
    'refuses $label before sandbox or storage effects',
    async ({ label, observed, core, expectedEffects }) => {
      const slug = label.replaceAll(/\s+/g, '_');
      const { coreDb, backend, environmentPackage, sandboxBindingRef, targetId, effects } =
        await prepareImageAdmissionFixture({
          label: slug,
          coreReleaseIdentity: core,
          transformInspect: (facts) => ({ ...facts, releaseIdentity: observed }),
        });

      await expect(
        backend.materialize(environmentPackage, {
          workspaceRoots: [],
          sandboxBindingRef,
        })
      ).rejects.toThrow(expect.objectContaining({ code: 'worker_release_incompatible' }));
      expect(effects.map((effect) => effect.kind)).toEqual(expectedEffects);
      await backend.cleanupSession(await backend.planSession(environmentPackage));
      expect(effects.map((effect) => effect.kind)).toEqual(expectedEffects);
      expect(await readAdmittedSandboxRuntimeRecords(coreDb, targetId)).toEqual([]);
    }
  );

  it.each(['failure', 'mismatch'] as const)(
    'acquires an exact local digest before inspection and stops when acquisition fails (%s)',
    async (acquisitionResult) => {
      const coreDb = await createNativeFactoryCoreDb(`openkit-image-acquire-${acquisitionResult}-`);
      const effects: NanoHostSessionEffectRequest[] = [];
      const localDigest = `sha256:${'d'.repeat(64)}`;
      const suffix =
        acquisitionResult === 'failure' ? 'factory_newest_lease' : `acquire_${acquisitionResult}`;
      const turnId = testEntityId('tu', `turn_${suffix}`);
      const attemptId = testEntityId('attempt', `lease_${suffix}`);
      const launchId = testEntityId('launch', `as_${suffix}`);
      const setup = createTestAgentSetup({
        imageRef: localDigest,
        requiredCapabilities: ['trusted-worker-inference-relay'],
      });
      setup.manifest.runtime.image = { kind: 'reference', pullPolicy: 'never', ref: localDigest };
      const ownerUserId = ensureLocalUser(coreDb);
      const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
      recordWorkspaceOwnerMembership({ coreDb, ownerUserId, workspaceId: DEMO_WORKSPACE_ID });
      await recordTestNativeRuntimeTarget(coreDb);
      await admitFactoryNativeEnvironment(coreDb, setup.manifest);
      const entry = await createTestQueueEntry(coreDb, {
        backendId: 'nanohost',
        queueEntryId: `queue:${attemptId}`,
        requestId: testEntityId('tu', `request_${suffix}`).slice(3),
        requestedAgentId: setup.manifest.id,
        threadId: DEMO_THREAD_ID,
        turnId,
        text: 'Acquire the exact local image.',
        triggerActor: { kind: 'user', id: ownerUserId },
        workspaceId: DEMO_WORKSPACE_ID,
      });
      await publishFactoryAdmission(store, entry);
      let preparationObserved = false;
      const nativeStorage = await reopenAdmittedTestNanoHost(coreDb);
      const peerEffect = async (request: NanoHostSessionEffectRequest) => {
        effects.push(request);
        if (request.kind === 'image.acquire') {
          const original = requireSchedulerExecutionAttempt(coreDb, attemptId);
          expect(store.getTurnLineage(store.getTurnById(turnId))?.launchId).toBe(launchId);
          expect(await readAdmittedBackendSession(coreDb, attemptId)).toMatchObject({
            turnId,
            launchId,
          });
          // Scheduler Admission And Launch: the original preparation excludes a second grant.
          expect(() =>
            recordTestExecutionAttempt(coreDb, {
              entry,
              attemptId: testEntityId('attempt', `duplicate_${suffix}`),
              launchId,
              inputRef: original.inputRef!,
              bindingRef: original.bindingRef!,
              sessionCompatibilityKey: 'duplicate-refused',
              now: () => new Date().toISOString(),
            })
          ).toThrow('no longer dispatchable');
          preparationObserved = true;
          if (acquisitionResult === 'failure') throw new Error('exact local image is unavailable');
          return {
            digest: `sha256:${'e'.repeat(64)}`,
          };
        }
        if (request.kind === 'image.inspect') return standardNanoHostImageInspection(request);
        if (request.kind === 'sandbox.create') throw new Error('Sandbox creation reached');
        throw new Error(`Unexpected image trial effect: ${request.kind}`);
      };
      const runtime = createConfiguredWorkerLifecycleRuntime({
        nanoHostRecovery: testNanoHostRecoveryJoins(nativeStorage),
        readRuntimeConfig: () => loadRuntimeConfig(coreDb.dataRoot),
        releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
        coreDb,
        store,
        env: {},
        fileAdmission: new FileStorageAdmission(coreDb.dataRoot, () => 1_000_000_000n),
        workerControlGateway: createDefaultWorkerControlGateway(coreDb, undefined, nativeStorage),
        nanoHostSessionDispatch: {
          effect: async (requestOrConnection, carried) =>
            peerEffect(carried ?? (requestOrConnection as NanoHostSessionEffectRequest)),
          objectExchange: createModeledNanoHostObjectExchange({ effect: peerEffect }),
          poll: async () => null,
          async result() {},
          async route() {
            throw new Error('Unexpected semantic route.');
          },
        },
      });
      const dispatch = () =>
        runSchedulerDispatchLoop({
          coreDb,
          store,
          turnExecutor: runtime.turnExecutor,
          executionBackend: runtime.turnExecutor.executionBackend!,
          agentManifests: [setup.manifest],
          gatewayConfig: createTestGatewayConfig(),
          maxDispatches: 1,
          createAttemptId: () => attemptId,
          createLaunchId: () => launchId,
          providerRegistry: new ProviderRegistry([
            {
              id: 'agent-openrouter',
              displayName: 'Image fixture',
              kind: 'local',
              models: ['openai/gpt-5.2'],
            },
          ]),
        });
      try {
        const failure = await dispatch().catch((error: unknown) => error);
        const messages = (error: unknown): string[] =>
          error instanceof AggregateError
            ? [error.message, ...error.errors.flatMap(messages)]
            : [error instanceof Error ? error.message : String(error)];
        expect(failure).toBeInstanceOf(Error);
        expect(
          preparationObserved,
          'The real native preparation must reach image acquisition.'
        ).toBe(true);
        expect(messages(failure)).toContain(
          acquisitionResult === 'failure'
            ? 'exact local image is unavailable'
            : 'NanoHost local image acquisition returned a different digest.'
        );
        // NanoHost Image Acquisition And Build forbids inspection/create after refusal or mismatch.
        expect(effects.map((effect) => effect.kind)).toEqual(['image.acquire']);
        const anchor = (await readAdmittedBackendSession(coreDb, attemptId))!;
        expect(anchor).toMatchObject({ turnId, launchId, attemptId });
        expect(effects[0]?.input).toMatchObject({
          imageReference: localDigest,
        });
        expect(await readFactoryWorkspaceBindings(coreDb, entry.workspaceId)).toEqual([]);
      } finally {
        await shutdownControlStoreWorkerClient();
        closeTestCoreDb(coreDb);
        rmSync(coreDb.dataRoot, { recursive: true, force: true });
      }
    }
  );
});
