import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import type { HostObjectStatus } from '@openkit/worker-protocol';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import { createNanoHostTransportSessionAuthority } from '../auth/nanohost-transport-session.js';
import {
  createInMemoryRuntimeConfigSnapshot,
  createRuntimeConfigManager,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import { FsStore } from '../lib/store.js';
import { recordAgentEnvironmentPackageSnapshot } from '../runtime/aep-snapshot-ledger.js';
import { resolveAgentEnvironmentPackage } from '../runtime/agent-environment.js';
import * as attempts from '../runtime/execution-attempt-records.js';
import {
  bindSchedulerExecutionAttemptSession,
  closeSchedulerExecutionAttemptWithoutEffects,
  createSchedulerExecutionAttempt as createSchedulerExecutionAttemptAsync,
  finalizeSchedulerExecutionAttemptInput,
} from '../runtime/execution-attempts.js';
import { nanoHostCreateReservationRef } from '../runtime/execution-journal.js';
import { createNanoHostEffectRequest } from '../runtime/nanohost-effect-identity.js';
import { openNanoHostHarnessHandle } from '../runtime/nanohost-harness.js';
import { createNanoHostSessionDispatch } from '../runtime/nanohost-session-dispatch.js';
import { admitCoreScheduler } from '../runtime/scheduler-admission-operations.js';
import { stageSchedulerStartInput } from '../runtime/scheduler-input-staging.js';
import { createConfiguredWorkerLifecycleRuntime } from '../runtime/turn-executor-factory.js';
import {
  getWorkerBackendSession,
  pinNanoHostOriginalReservation,
} from '../runtime/worker-backend-session-records.js';
import { recordWorkerBackendSessionMaterializing } from '../runtime/worker-backend-sessions.js';
import { WorkerControlGateway } from '../runtime/worker-control-gateway.js';
import type { WorkerGovernanceBackendSessionIdentity } from '../runtime/worker-governance-backend.js';
import {
  beginWorkerTurnJournalStep,
  prepareWorkerTurnJournalIntents,
  type WorkerGovernanceBackend,
} from '../runtime/worker-governance-turn-executor.js';
import {
  getWorkerStorageBinding,
  getWorkerStorageBindingForSandbox,
} from '../runtime/worker-storage-binding-records.js';
import {
  mutateAdmittedTestNanoHost,
  openAdmittedTestNanoHost,
  readAdmittedNanoHostNamed,
  readTestEvidence,
  testNanoHostRecoveryJoins,
} from '../test-support/admitted-nanohost.js';
import {
  createTestAgentSetup,
  createTestGatewayConfig,
} from '../test-support/agent-environment.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import {
  connectTestNanoHost,
  enrollTestNanoHost,
  serveTestNanoHostTransport,
  type TestNanoHostConnection,
  testNanoHostConfig,
  testNanoHostState,
} from '../test-support/nanohost-peer.js';
import {
  createNativeFactoryCoreDb,
  readFactoryStorageBinding,
} from '../test-support/native-factory-admission.js';
import { testImageInspected } from '../test-support/native-turn.js';
import { TEST_WORKER_RELEASE_IDENTITY } from '../test-support/release-identity.js';
import {
  fixtureSandboxIdentity as nanoHostBackendSessionId,
  fixtureSandboxIdentity as nanoHostSandboxId,
} from '../test-support/sandbox-identity.js';
import { createTestHarnessOnReadySandbox } from '../test-support/sandbox-volume-fixture.js';
import {
  stockCreateReceipt,
  stockReleasedWriterInspection,
  TEST_NANOHOST_PHYSICAL_EPOCH,
} from '../test-support/stock-nanohost-peer.js';
import { closeTestCoreDb } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { FileStorageAdmission } from './artifacts/file-admission.js';
import { shutdownControlStoreWorkerClient } from './control-store-worker-client.js';
import { type CoreDb, openWorkspaceDb } from './db.js';
import { applyScopedMigrations } from './migrate.js';
import { requireNanoHostSnapshot } from './nanohost-observation.js';

async function anchorMaterialization(
  coreDb: CoreDb,
  store: FsStore,
  backend: WorkerGovernanceBackend,
  environmentPackage: AgentEnvironmentPackage,
  attemptId: string,
  sandboxBindingRef: string,
  originalBackendSessionId?: string
): Promise<WorkerGovernanceBackendSessionIdentity> {
  const workspaceDb = openWorkspaceDb(coreDb.dataRoot, environmentPackage.scope.workspaceId);
  try {
    applyScopedMigrations(workspaceDb);
    await recordAgentEnvironmentPackageSnapshot(workspaceDb, {
      environmentPackage,
      createdAt: environmentPackage.createdAt,
    });
  } finally {
    workspaceDb.sqlite.close();
  }
  const planned = await backend.planSession(environmentPackage);
  const identity: WorkerGovernanceBackendSessionIdentity =
    originalBackendSessionId === undefined
      ? planned
      : { ...planned, backendSessionId: originalBackendSessionId };
  try {
    store.getTurnById(environmentPackage.scope.turnId);
  } catch {
    await store.createTurn(
      environmentPackage.scope.workspaceId,
      environmentPackage.scope.threadId,
      'Capacity guard materialization fixture',
      environmentPackage.scope.triggerActor,
      null,
      {
        turnId: environmentPackage.scope.turnId,
        status: 'pending',
        agentId: environmentPackage.agent.agentId,
        executorKind: 'worker',
        captureCoverage: { scope: 'server', value: 'off' },
        agentAdmission: {
          threadId: environmentPackage.scope.threadId,
          scopeKind: 'chat',
          scopeRef: environmentPackage.scope.threadId,
          originalKey: `chat:${environmentPackage.scope.turnId}`,
        },
      }
    );
  }
  const wsJournalDb = openWorkspaceDb(coreDb.dataRoot, environmentPackage.scope.workspaceId);
  try {
    if (
      !wsJournalDb.sqlite
        .prepare('SELECT 1 FROM control_executions WHERE work_id = ?')
        .get(environmentPackage.scope.turnId)
    ) {
      const attempt = attempts.requireSchedulerExecutionAttempt(coreDb, attemptId);
      const journalIntents = await prepareWorkerTurnJournalIntents(
        wsJournalDb,
        environmentPackage,
        attempt,
        {
          backendKind: identity.backendKind,
          targetId: identity.runtimeTargetId,
          allocationRef: attempt.bindingRef,
        }
      );
      await store.updateTurn(
        environmentPackage.scope.turnId,
        { agentId: environmentPackage.agent.agentId },
        { journalIntents }
      );
    }
  } finally {
    wsJournalDb.sqlite.close();
  }
  await recordWorkerBackendSessionMaterializing(coreDb, {
    identity,
    backendVersion: '0.0.99',
    backendLineage:
      environmentPackage.runtime.image.kind === 'reference'
        ? { kind: 'reference', imageRef: environmentPackage.runtime.image.ref }
        : {
            kind: 'build',
            buildArgumentsDigest: environmentPackage.runtime.image.argumentsDigest,
            buildContextDigest: environmentPackage.runtime.image.contextDigest,
            buildInputDigest: environmentPackage.runtime.image.input.digest,
            resultingImageDigest: `sha256:${'c'.repeat(64)}`,
          },
    lineage: environmentPackage.scope,
    sandboxBindingRef,
    now: () => environmentPackage.createdAt,
  });
  return identity;
}

const createdRoots: string[] = [];

afterAll(() => {
  for (const root of createdRoots) {
    rmSync(root, { force: true, recursive: true });
  }
});

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function resolveTestPackage(
  coreDb: CoreDb,
  store: FsStore,
  input: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly launchId: string;
    readonly ownerUserId: string;
    readonly imageRef: string;
    readonly snapshotId: string;
  }
): Promise<AgentEnvironmentPackage> {
  const actor = { kind: 'user' as const, id: input.ownerUserId };
  const turn = await store.createTurn(
    input.workspaceId,
    input.threadId,
    `Run ${input.snapshotId}`,
    actor,
    null,
    {
      turnId: input.turnId,
      status: 'pending',
      agentId: 'agent_codex_host',
      executorKind: 'worker',
    }
  );
  const pkg = await resolveAgentEnvironmentPackage({
    coreDb,
    captureCoverage: { scope: 'server', value: 'off' },
    agentSetup: createTestAgentSetup({
      imageRef: input.imageRef,
      requiredCapabilities: ['trusted-worker-inference-relay'],
    }),
    launchId: input.launchId,
    backend: { kind: 'openshell' },
    createdAt: turn.startedAt!,
    triggerActor: actor,
    turn,
    turnInput: `Run ${input.snapshotId}`,
    workspaceCwd: null,
    workspaceRoots: [],
  });
  return { ...pkg, snapshotId: input.snapshotId };
}

async function admitPackageAttempt(
  coreDb: CoreDb,
  pkg: AgentEnvironmentPackage,
  attemptId: string,
  sandboxBindingRef: string
) {
  const requestId = testEntityId('tu', `req_${pkg.snapshotId}`).slice(3);
  const inputRef = await stageSchedulerStartInput(
    coreDb.dataRoot,
    {
      workspaceId: pkg.scope.workspaceId,
      threadId: pkg.scope.threadId,
      turnId: pkg.scope.turnId,
    },
    requestId,
    `Run ${pkg.snapshotId}`
  );
  const queued = await admitCoreScheduler(coreDb, {
    mode: 'create',
    entry: {
      backendId: 'nanohost',
      queueEntryId: `queue_${pkg.scope.turnId}`,
      requestId,
      requestedAgentId: pkg.agent.agentId,
      timestamp: new Date().toISOString(),
      triggerActor: pkg.scope.triggerActor,
      workspaceId: pkg.scope.workspaceId,
      threadId: pkg.scope.threadId,
      turnId: pkg.scope.turnId,
      inputRef,
    },
  });
  if (queued.kind !== 'queue') throw new Error('Expected replacement authority queue entry.');
  await createSchedulerExecutionAttemptAsync(coreDb, {
    entry: queued.entry,
    attemptId,
    preparationInput: { turnInput: `Run ${pkg.snapshotId}` },
    now: () => new Date().toISOString(),
  });
  await bindSchedulerExecutionAttemptSession(coreDb, {
    attemptId,
    launchId: pkg.scope.launchId,
    now: () => new Date().toISOString(),
  });
  const workSlotRef = (pkg.extensions.openkit as { workerStorage?: { workSlotRef?: string } })
    .workerStorage?.workSlotRef;
  await finalizeSchedulerExecutionAttemptInput(coreDb, {
    attemptId,
    inputRef: pkg.snapshotId,
    bindingRef: sandboxBindingRef,
    ...(workSlotRef
      ? {
          retirementSelection: {
            version: 1 as const,
            queueEntryId: queued.entry.queueEntryId,
            admissionHash: queued.entry.inputHash,
            workspaceId: pkg.scope.workspaceId,
            threadId: pkg.scope.threadId,
            turnId: pkg.scope.turnId,
            launchId: pkg.scope.launchId,
            packageSnapshotId: pkg.snapshotId,
            agentId: pkg.agent.agentId,
            workSlotRef,
            storageChoice: null,
            credentialDeclarations: [...pkg.credentials.declarations],
            capabilityIds: [...pkg.backend.requiredCapabilities],
            harnessLoginReferenceId: null,
          },
        }
      : {}),
    now: () => new Date().toISOString(),
  });
}

describe('worker failed resident replacement authority across physical epochs', () => {
  it.each([
    ['hepoch_019af584-0001-7abc-8123-456789abcdef', true, true, 'unknown'],
    ['pre-witness', true, false, 'idle'],
    ['pre-witness', false, false, 'idle'],
    ['pre-witness', true, true, 'idle'],
  ] as const)(
    'checks replacement authority for a failed resident from %s (Harness: %s, storage: %s, operation: %s)',
    async (originPhysicalEpoch, withHarness, withStorage, operationState) => {
      const coreDb = await createNativeFactoryCoreDb('openkit-failed-resident-replacement-');
      createdRoots.push(coreDb.dataRoot);
      const ownerUserId = ensureLocalUser(coreDb);
      const store = new FsStore({ dataRoot: coreDb.dataRoot });
      const residentWorkspace = await store.createWorkspace('Resident Workspace');
      const residentWorkspaceId = residentWorkspace.id;
      const residentThread = await store.createThread(residentWorkspaceId, 'Resident Thread');
      const residentThreadId = residentThread.id;
      const desiredWorkspace = await store.createWorkspace('Desired Workspace');
      const desiredWorkspaceId = desiredWorkspace.id;
      const desiredThread = await store.createThread(desiredWorkspaceId, 'Desired Thread');
      const desiredThreadId = desiredThread.id;
      await shutdownControlStoreWorkerClient();
      recordWorkspaceOwnerMembership({ coreDb, ownerUserId, workspaceId: residentWorkspaceId });
      recordWorkspaceOwnerMembership({ coreDb, ownerUserId, workspaceId: desiredWorkspaceId });
      await shutdownControlStoreWorkerClient();
      const activeStore = new FsStore({ dataRoot: coreDb.dataRoot });

      const nanohostConfig = testNanoHostConfig(coreDb.dataRoot);
      const serverConfigRoot = join(coreDb.dataRoot, 'config');
      mkdirSync(serverConfigRoot, { recursive: true });
      writeFileSync(
        join(serverConfigRoot, 'server.jsonc'),
        JSON.stringify({ schemaVersion: 1, mode: 'local', nanohost: nanohostConfig }, null, 2)
      );

      const storage = await openAdmittedTestNanoHost(coreDb);
      const fileAdmission = new FileStorageAdmission(coreDb.dataRoot, () => 0n);
      const configManager = createRuntimeConfigManager({
        dataRoot: coreDb.dataRoot,
        initialSnapshot: createInMemoryRuntimeConfigSnapshot({
          ...loadRuntimeConfig(coreDb.dataRoot),
          dataRoot: coreDb.dataRoot,
          gatewayConfig: createTestGatewayConfig(),
        }),
      });
      await configManager.bindNativePolicyPublication(coreDb);

      const sessionAuthority = createNanoHostTransportSessionAuthority();
      const nanoHostSessionDispatch = createNanoHostSessionDispatch({
        coreDb,
        nativeStorage: storage,
        sessionAuthority,
        fileAdmission,
      });
      const runtime = createConfiguredWorkerLifecycleRuntime({
        nanoHostRecovery: testNanoHostRecoveryJoins(storage),
        releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
        fileAdmission,
        coreDb,
        store: activeStore,
        readRuntimeConfig: () => configManager.current(),
        env: {},
        workerControlGateway: new WorkerControlGateway(),
        nanoHostSessionDispatch,
      });
      const app = createApp({
        coreDb,
        dataRoot: coreDb.dataRoot,
        store: activeStore,
        mode: 'local',
        nanoHostStorage: storage,
        nanohostTransportSessionAuthority: sessionAuthority,
        nanoHostSessionDispatch,
        workerLifecycleRuntime: runtime,
        fileAdmission,
        releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
        runtimeConfigManager: configManager,
      });
      runtime.executionReconciler.stop();
      const transport = await serveTestNanoHostTransport(app);
      const secret = await enrollTestNanoHost(storage.value, nanohostConfig, ownerUserId);

      const residentId = testEntityId('sbxi', 'capacity-guard-resident');
      const originalEpoch =
        originPhysicalEpoch === 'pre-witness' ? TEST_NANOHOST_PHYSICAL_EPOCH : originPhysicalEpoch;
      const host1 = await connectTestNanoHost({
        transport,
        secret,
        host: testNanoHostState(originalEpoch),
      });
      await host1.open();
      let activeHost: TestNanoHostConnection = host1;
      let host2: TestNanoHostConnection | undefined;

      try {
        const target1 = readTestEvidence(coreDb, (sqlite) =>
          sqlite
            .prepare(
              'SELECT target_id AS targetId, identity_id AS identityId, deployment_id AS deploymentId, connection_generation AS connectionGeneration, physical_epoch AS physicalEpoch FROM nanohost_runtime_targets'
            )
            .get()
        ) as {
          targetId: string;
          identityId: string;
          deploymentId: string;
          connectionGeneration: number;
          physicalEpoch: string;
        };
        const targetId = target1.targetId;
        const writer = storage.value.owner;

        await createTestHarnessOnReadySandbox(
          coreDb,
          writer,
          {
            adapterId: 'codex',
            adapterVersion: '0.153.4',
            harnessBindingRef: 'harness-binding-capacity-guard',
            harnessCompatibilityKey: 'c'.repeat(64),
            harnessInstanceId: 'harness-capacity-guard',
            imageDigest: `sha256:${'1'.repeat(64)}`,
            originPhysicalEpoch: originalEpoch,
            sandboxBindingRef: 'sandbox-binding-capacity-guard',
            sandboxCompatibilityKey: 'b'.repeat(64),
            sandboxIntegrationBindingRef: 'integration-binding-capacity-guard',
            sandboxRuntimeId: residentId,
            runtimeTargetId: targetId,
            timestamp: '2026-09-06T00:00:00.000Z',
          },
          withStorage
            ? {
                workspaceId: residentWorkspaceId,
                threadId: residentThreadId,
                launchId: testEntityId('launch', 'as_capacity_guard_resident'),
                responsibleUserId: ownerUserId,
                layout: {
                  family: 'openkit-worker',
                  gid: 1000,
                  uid: 1000,
                  version: '1',
                  platform: { architecture: 'amd64', os: 'linux' },
                  targets: [{ target: '/sandbox' }, { target: '/workspace' }],
                  workingDirectory: '/tmp/openkit-bootstrap',
                },
              }
            : undefined
        );
        await openNanoHostHarnessHandle(writer, {
          bindingCompatibilityKey: 'd'.repeat(64),
          launchId: testEntityId('launch', 'as_capacity_guard_resident'),
          harnessHandleId: 'binding-capacity-guard',
          effectiveSetupGeneration: 1,
          harnessInstanceId: 'harness-capacity-guard',
          threadId: residentThreadId,
          timestamp: '2026-09-06T00:00:00.000Z',
          workspaceId: residentWorkspaceId,
        });
        await mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite
            .prepare(
              `UPDATE sandbox_runtime_records
           SET origin_physical_epoch = ?, lifecycle_state = 'lost',
               health_state = 'unknown', drain_state = 'draining', cleanup_state = 'unknown'`
            )
            .run(originPhysicalEpoch)
        );
        await mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite.exec(
            `UPDATE harness_instance_records SET lifecycle_state = 'failed', drain_state = 'draining'${
              operationState === 'unknown'
                ? ", operation = 'session.close', operation_state = 'unknown'"
                : ''
            }`
          )
        );
        if (!withHarness)
          await mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
            sqlite.exec('DELETE FROM harness_instance_records')
          );
        if (!withStorage) {
          await mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
            sqlite.exec(
              'DELETE FROM worker_storage_contributors; DELETE FROM worker_storage_bindings;'
            )
          );
          expect(
            readTestEvidence(coreDb, (sqlite) =>
              sqlite.prepare('SELECT COUNT(*) AS count FROM worker_storage_bindings').get()
            )
          ).toEqual({ count: 0 });
        }

        const backend = (
          runtime.turnExecutor as unknown as { readonly backend: WorkerGovernanceBackend }
        ).backend;
        let originalAttemptId: string | undefined;
        if (originPhysicalEpoch !== 'pre-witness') {
          const residentPackage = await resolveTestPackage(coreDb, activeStore, {
            workspaceId: residentWorkspaceId,
            threadId: residentThreadId,
            turnId: testEntityId('tu', 'turn_capacity_guard_original'),
            launchId: testEntityId('launch', 'as_capacity_guard_resident'),
            ownerUserId,
            imageRef: `sha256:${'1'.repeat(64)}`,
            snapshotId: 'snapshot_capacity_guard_original',
          });
          originalAttemptId = testEntityId(
            'attempt',
            `lease-fixture:${residentPackage.snapshotId}`
          );
          await admitPackageAttempt(
            coreDb,
            residentPackage,
            originalAttemptId,
            'sandbox-binding-capacity-guard'
          );
          const backendSessionId = nanoHostBackendSessionId(residentId, residentPackage.snapshotId);
          await anchorMaterialization(
            coreDb,
            activeStore,
            backend,
            residentPackage,
            originalAttemptId,
            'sandbox-binding-capacity-guard',
            backendSessionId
          );
        }

        const desiredPackage = await resolveTestPackage(coreDb, activeStore, {
          workspaceId: desiredWorkspaceId,
          threadId: desiredThreadId,
          turnId: testEntityId('tu', 'turn_capacity_guard_desired'),
          launchId: testEntityId('launch', 'as_capacity_guard_desired'),
          ownerUserId,
          imageRef: `sha256:${'2'.repeat(64)}`,
          snapshotId: 'snapshot_capacity_guard_desired',
        });

        const retainedStorage = withStorage
          ? readTestEvidence(coreDb, (sqlite) =>
              getWorkerStorageBindingForSandbox(
                { sqlite },
                { sandboxBindingRef: 'sandbox-binding-capacity-guard' }
              )
            )
          : null;

        if (originPhysicalEpoch !== 'pre-witness') {
          if (!retainedStorage || !originalAttemptId)
            throw new Error('Missing original writer fixture.');
          const attempt = attempts.requireSchedulerExecutionAttempt(coreDb, originalAttemptId);
          const packageSnapshotId = attempt.inputRef!;
          const backendSessionId = nanoHostBackendSessionId(residentId, packageSnapshotId);
          const sandboxId = nanoHostSandboxId(residentId);
          await mutateAdmittedTestNanoHost(coreDb, (sqlite) => {
            expect(getWorkerBackendSession({ sqlite }, originalAttemptId!)).toMatchObject({
              backendSessionId,
              sandboxBindingRef: 'sandbox-binding-capacity-guard',
            });
            pinNanoHostOriginalReservation({ sqlite }, coreDb, {
              attemptId: originalAttemptId!,
              workspaceId: attempt.workspaceId,
              threadId: attempt.threadId,
              launchId: attempt.launchId!,
              runtimeTargetId: retainedStorage.runtimeTargetId,
              incarnationId: residentId,
              sandboxId,
              attachment: {
                kind: 'attached',
                storageRef: retainedStorage.storageRef,
                volumeId: retainedStorage.storageRef,
                attachmentGeneration: retainedStorage.attachmentGeneration,
                volumeGeneration: retainedStorage.attachmentGeneration,
              },
            });
          });
          const { requestId } = createNanoHostEffectRequest(
            { packageSnapshotId, backendSessionId },
            originalAttemptId,
            'sandbox.create',
            {
              incarnationId: residentId,
              sandboxId,
              storage: {
                storageRef: retainedStorage.storageRef,
                scopeDigest: retainedStorage.scopeDigest,
                attachmentGeneration: retainedStorage.attachmentGeneration,
              },
            }
          );
          const reservation = (state: 'prepared' | 'requested') =>
            nanoHostCreateReservationRef(requestId!, retainedStorage.attachmentGeneration, state);
          const intent = await beginWorkerTurnJournalStep(
            activeStore,
            { dataRoot: coreDb.dataRoot, workspaceId: attempt.workspaceId },
            attempt.turnId,
            'materialize',
            {
              operation: 'sandbox.create',
              requestId,
              sequence: null,
              bindingRef: 'sandbox-binding-capacity-guard',
            },
            {
              attemptId: originalAttemptId,
              operationId: requestId,
              deadline: null,
              additionalAuthorityRef: reservation('prepared'),
              target: {
                backendKind: 'nanohost',
                targetId: retainedStorage.runtimeTargetId,
                allocationRef: 'sandbox-binding-capacity-guard',
              },
              inputRefs: [
                attempt.turnId,
                packageSnapshotId,
                retainedStorage.storageRef,
                String(retainedStorage.attachmentGeneration),
                target1.identityId,
                String(target1.connectionGeneration),
                originalEpoch,
              ],
            }
          );
          await activeStore.writeWorkspaceExecutionJournalIntent(attempt.workspaceId, {
            ...intent,
            control: {
              ...intent.control,
              authorityRefs: intent.control.authorityRefs.map((ref) =>
                ref === reservation('prepared') ? reservation('requested') : ref
              ),
            },
          });
          const current = attempts.requireSchedulerExecutionAttempt(coreDb, originalAttemptId);
          const proof = await requireNanoHostSnapshot(
            coreDb,
            'nanohost.core-workspace-create-proof',
            [
              current.workspaceId,
              current,
              retainedStorage.runtimeTargetId,
              originalEpoch,
              'observe',
            ]
          );
          expect(proof?.subject.create.requestId).toBe(requestId);

          await closeSchedulerExecutionAttemptWithoutEffects(coreDb, {
            attemptId: originalAttemptId,
            cause: 'fixture-previous-epoch',
            noOutstandingEffects: true,
            now: () => '2026-09-06T00:01:58.000Z',
          });

          // Admit the successor physical Epoch cleanly through a reconnected peer.
          await host1.disconnect();
          await vi.waitFor(async () => {
            const closed = await readAdmittedNanoHostNamed(coreDb, 'nanohost.runtime-target', {
              targetId,
            });
            expect(closed?.ready).toBe(false);
          });
          host2 = await connectTestNanoHost({
            transport,
            secret,
            host: testNanoHostState(TEST_NANOHOST_PHYSICAL_EPOCH),
          });
          await host2.open();
          activeHost = host2;
        }

        for (const readinessField of ['ready', 'fresh_empty', 'predecessor_fenced']) {
          const unset =
            readinessField === 'ready'
              ? 'ready = 0, physical_epoch = NULL'
              : `${readinessField} = 0`;
          const reset =
            readinessField === 'ready'
              ? `ready = 1, physical_epoch = '${TEST_NANOHOST_PHYSICAL_EPOCH}'`
              : `${readinessField} = 1`;
          await mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
            sqlite.exec(`UPDATE nanohost_runtime_targets SET ${unset}`)
          );
          expect(await backend.inspectMaterializationCapacity?.(desiredPackage)).toBe(
            'capacity-saturated'
          );
          await mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
            sqlite.exec(`UPDATE nanohost_runtime_targets SET ${reset}`)
          );
        }

        await mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite
            .prepare('UPDATE sandbox_runtime_records SET origin_physical_epoch = ?')
            .run(TEST_NANOHOST_PHYSICAL_EPOCH)
        );
        expect(await backend.inspectMaterializationCapacity?.(desiredPackage)).toBe(
          'capacity-saturated'
        );
        await mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite
            .prepare('UPDATE sandbox_runtime_records SET origin_physical_epoch = ?')
            .run(originPhysicalEpoch)
        );

        const desiredAttemptId = testEntityId(
          'attempt',
          `lease-desired:${desiredPackage.snapshotId}`
        );
        const desiredBindingRef = `sandbox-binding-desired:${desiredPackage.snapshotId}`;
        await admitPackageAttempt(coreDb, desiredPackage, desiredAttemptId, desiredBindingRef);

        if (originPhysicalEpoch === 'pre-witness') {
          expect(await backend.inspectMaterializationCapacity?.(desiredPackage)).toBe(
            'capacity-saturated'
          );
          expect(
            readTestEvidence(coreDb, (sqlite) =>
              sqlite
                .prepare(
                  'SELECT origin_physical_epoch AS origin FROM sandbox_runtime_records WHERE sandbox_runtime_id = ?'
                )
                .get(residentId)
            )
          ).toEqual({ origin: originPhysicalEpoch });
          expect(
            readTestEvidence(coreDb, (sqlite) =>
              retainedStorage
                ? getWorkerStorageBinding({ sqlite }, { storageRef: retainedStorage.storageRef })
                : sqlite.prepare('SELECT COUNT(*) AS count FROM worker_storage_bindings').get()
            )
          ).toEqual(retainedStorage ?? { count: 0 });
          return;
        }

        expect(await backend.inspectMaterializationCapacity?.(desiredPackage)).toBe('available');
        await anchorMaterialization(
          coreDb,
          activeStore,
          backend,
          desiredPackage,
          desiredAttemptId,
          desiredBindingRef
        );

        const observations: Array<{ storageRef: string; attachmentGeneration: number }> = [];
        const effects: string[] = [];
        const answered = new Set<string>();
        const createFacts = new Map<string, Record<string, unknown>>();
        let materializeDone = false;
        let materializeError: unknown;
        const report = (status: HostObjectStatus) => activeHost.exchange([status]);

        const materializing = backend
          .materialize(desiredPackage, {
            sandboxBindingRef: desiredBindingRef,
            workspaceRoots: [],
          })
          .catch((error: unknown) => {
            materializeError = error;
          })
          .finally(() => {
            materializeDone = true;
          });

        while (!materializeDone) {
          await activeHost.exchange();
          for (const object of activeHost.desired) {
            const key = `${object.id}\u0000${object.want}\u0000${createFacts.has(object.id)}`;
            if (answered.has(key)) continue;
            answered.add(key);
            if (object.kind === 'storage' && object.want === 'run') {
              observations.push({
                storageRef: object.spec.storageRef,
                attachmentGeneration: object.spec.attachmentGeneration,
              });
              const binding = await readFactoryStorageBinding(coreDb, object.spec.storageRef);
              if (!binding) throw new Error('Original writer is missing.');
              await report({
                id: object.id,
                kind: 'storage',
                phase: 'succeeded',
                attempt: 1,
                result: stockReleasedWriterInspection(
                  {
                    kind: 'storage.inspect',
                    requestId: object.id,
                    input: {
                      storageRef: object.spec.storageRef,
                      attachmentGeneration: object.spec.attachmentGeneration,
                    },
                  },
                  binding
                ),
              });
            } else if (object.kind === 'image' && object.want === 'run') {
              const kind = object.spec.operation === 'acquire' ? 'image.acquire' : 'image.inspect';
              effects.push(kind);
              const digest = `sha256:${'2'.repeat(64)}`;
              await report(
                object.spec.operation === 'acquire'
                  ? {
                      id: object.id,
                      kind: 'image',
                      phase: 'succeeded',
                      attempt: 1,
                      result: { digest },
                    }
                  : testImageInspected(object.id, { digest })
              );
            } else if (
              object.kind === 'sandbox' &&
              object.want === 'run' &&
              !createFacts.has(object.id)
            ) {
              effects.push('sandbox.create');
              const spec = object.spec;
              const epoch = activeHost.host.physicalEpoch;
              const facts: Record<string, unknown> = {
                requestId: spec.createRequestId,
                ...stockCreateReceipt(
                  { ...(spec.createInput ?? {}), sandboxId: spec.sandboxId, storage: spec.storage },
                  epoch
                ).live,
              };
              createFacts.set(object.id, facts);
              await report({
                id: object.id,
                kind: 'sandbox',
                phase: 'attempting',
                attempt: 1,
                step: 'bridge.open',
                startedAtMs: 0,
                deadlineMs: 0,
                facts,
              });
            } else if (object.kind === 'sandbox' && object.want === 'run') {
              await report({
                id: object.id,
                kind: 'sandbox',
                phase: 'running',
                attempt: 1,
                facts: { ...createFacts.get(object.id), bridgeOpen: true },
              });
            }
          }
          if (!materializeDone) await Promise.race([materializing, delay(5)]);
        }

        await materializing;
        if (materializeError) throw materializeError;

        expect(observations).toEqual([
          {
            storageRef: retainedStorage!.storageRef,
            attachmentGeneration: retainedStorage!.attachmentGeneration,
          },
        ]);
        expect(effects).toEqual(['image.acquire', 'image.inspect', 'sandbox.create']);
        expect(
          readTestEvidence(coreDb, (sqlite) =>
            sqlite
              .prepare(
                "SELECT origin_physical_epoch AS origin FROM sandbox_runtime_records WHERE lifecycle_state != 'stopped'"
              )
              .all()
          )
        ).toEqual([{ origin: TEST_NANOHOST_PHYSICAL_EPOCH }]);
        expect(await readFactoryStorageBinding(coreDb, retainedStorage!.storageRef)).toMatchObject({
          state: 'idle',
          currentSandboxBindingRef: null,
          attachmentGeneration: retainedStorage!.attachmentGeneration,
          targets: retainedStorage!.targets,
        });
      } finally {
        await host2?.disconnect().catch(() => undefined);
        await host1.disconnect().catch(() => undefined);
        await transport.close().catch(() => undefined);
        await shutdownControlStoreWorkerClient();
        closeTestCoreDb(coreDb);
      }
    },
    60_000
  );
});
