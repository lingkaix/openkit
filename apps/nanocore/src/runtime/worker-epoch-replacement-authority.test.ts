// Contract: docs/core/fault-tolerance.md and docs/core/sandbox.md: replacement proves a
// previous-Epoch resident absent only through a qualified successor Epoch (ready, fresh, fenced),
// inspects and releases retained storage before creating the replacement, never replays old
// Harness work, and refuses replacement when the resident is same-Epoch, open-attempt, or
// occupied.
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type AgentEnvironmentPackage,
  AgentEnvironmentPackageSchema,
} from '@openkit/config-schema';
import { describe, expect, it, onTestFinished } from 'vitest';
import { createDefaultWorkerControlGateway } from '../app.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { loadRuntimeConfig, type RuntimeConfigSnapshot } from '../config/runtime-config.js';
import { FsStore } from '../lib/store.js';
import { readDataRootLayoutMarker } from '../storage/fs-layout.js';
import {
  currentAdmittedTestNanoHostOwner,
  currentAdmittedTestNanoHostStorage,
  readAdmittedBackendSession,
  readAdmittedNanoHostNamed,
  readAdmittedSandboxRuntimeRecords,
  testNanoHostRecoveryJoins,
} from '../test-support/admitted-nanohost.js';
import { createTestAgentSetup } from '../test-support/agent-environment.js';
import { createDemoWorkspaceForUser } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import {
  dispatchNanoHostHarnessOperation,
  queueNanoHostHarnessOperation,
  settleNanoHostHarnessOperation,
} from '../test-support/nanohost-harness.js';
import { nanoHostObjectExchangeFromEffects } from '../test-support/nanohost-object-adapter.js';
import {
  admitTestNativeEnvironmentForRoot,
  recordTestNativeRuntimeTarget,
  transitionTestNativeRuntimeTarget,
  transitionTestNativeRuntimeTargetFields,
} from '../test-support/native-environment.js';
import { publishNativeTaskFixturePolicy } from '../test-support/native-task-admission.js';
import { notebookImportFixture } from '../test-support/notebook-import.js';
import { TEST_WORKER_RELEASE_IDENTITY } from '../test-support/release-identity.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import {
  stockCreateReceipt,
  stockReleasedWriterInspection,
  TEST_CREATE_RECEIPT_STORE_ID,
  TEST_NANOHOST_PHYSICAL_EPOCH,
} from '../test-support/stock-nanohost-peer.js';
import {
  closeTestCoreDb,
  createTestCoreDb,
  createTestWorkspaceDb,
  disposeTestStore,
  openTestNativeCore,
} from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { recordAgentEnvironmentPackageSnapshot } from './aep-snapshot-ledger.js';
import { resolveAgentEnvironmentPackage } from './agent-environment.js';
import {
  buildSchedulerRetirementSelection,
  closeSchedulerExecutionAttemptWithFence,
  markSchedulerExecutionAttemptClosing,
  requireSchedulerExecutionAttempt,
  schedulerExecutionCorrelation,
} from './execution-attempt-records.js';
import {
  bindSchedulerExecutionAttemptSession,
  createSchedulerExecutionAttempt as createSchedulerExecutionAttemptAsync,
  finalizeSchedulerExecutionAttemptInput,
} from './execution-attempts.js';
import * as harnessRecords from './nanohost-harness.js';
import type {
  NanoHostSessionDispatch,
  NanoHostSessionEffectRequest,
} from './nanohost-session-dispatch.js';
import { createConfiguredWorkerLifecycleRuntime } from './turn-executor-factory.js';
import {
  recordWorkerBackendSessionMaterializing,
  transitionWorkerBackendSessionState,
} from './worker-backend-sessions.js';
import type { WorkerGovernanceBackend } from './worker-governance-backend.js';
import { prepareWorkerTurnJournalIntents } from './worker-governance-turn-executor.js';

const PREVIOUS_EPOCH = 'hepoch_019af584-ffff-7abc-8123-456789abcdef';
const FAILED_RESIDENT_EPOCH = 'hepoch_019af584-0001-7abc-8123-456789abcdef';

async function prepareWorkspaceAndAttempt(input: {
  coreDb: ReturnType<typeof createTestCoreDb>;
  store: FsStore;
  userId: string;
  workspaceId: string;
  threadId: string;
  turnId: string;
  launchId: string;
  attemptId: string;
  snapshotId: string;
  imageRef: string;
  sandboxBindingRef: string;
  backend: WorkerGovernanceBackend;
  setConfig: (next: RuntimeConfigSnapshot) => void;
  anchorMaterializing?: boolean;
}) {
  const {
    coreDb,
    store,
    userId,
    workspaceId,
    threadId,
    turnId,
    launchId,
    attemptId,
    snapshotId,
    imageRef,
    sandboxBindingRef,
    backend,
    setConfig,
  } = input;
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
  setConfig(config);
  await publishNativeTaskFixturePolicy(coreDb, config);

  const agentSetup = createTestAgentSetup();
  await admitTestNativeEnvironmentForRoot(coreDb, agentSetup.manifest);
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
  const environmentPackage: AgentEnvironmentPackage = AgentEnvironmentPackageSchema.parse({
    ...basePackage,
    runtime: {
      ...basePackage.runtime,
      image: { kind: 'reference', pullPolicy: 'never', ref: imageRef },
    },
    snapshotId,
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
      const retirementSelection = buildSchedulerRetirementSelection(
        entry,
        environmentPackage,
        null,
        null
      );
      await finalizeSchedulerExecutionAttemptInput(coreDb, {
        attemptId: created.attemptId,
        inputRef: snapshotId,
        bindingRef: sandboxBindingRef,
        ...(retirementSelection ? { retirementSelection } : {}),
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
  if (input.anchorMaterializing !== false) {
    await recordWorkerBackendSessionMaterializing(coreDb, {
      identity: planned,
      backendVersion: '0.0.99',
      backendLineage: { kind: 'reference', imageRef },
      lineage: { workspaceId, threadId, turnId },
      sandboxBindingRef,
    });
  }
  return { environmentPackage, entry };
}

describe('worker previous-Epoch resident replacement authority', () => {
  it.for([
    { label: 'previous-Epoch A2', origin: PREVIOUS_EPOCH, dirty: false, operation: 'dispatched' },
    {
      label: 'same-Epoch A2',
      origin: TEST_NANOHOST_PHYSICAL_EPOCH,
      dirty: false,
      operation: 'dispatched',
    },
    { label: 'previous-Epoch queued', origin: PREVIOUS_EPOCH, dirty: false, operation: 'queued' },
    { label: 'previous-Epoch dirty', origin: PREVIOUS_EPOCH, dirty: true, operation: 'dispatched' },
    {
      label: 'failed previous-Epoch with unknown close',
      origin: FAILED_RESIDENT_EPOCH,
      dirty: true,
      operation: 'unknown',
    },
  ] as const)(
    'handles $label resident admission without replaying old Harness work',
    { timeout: 60_000 },
    async ({ origin, dirty, operation }) => {
      const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-epoch-replacement-'));
      const coreDb = createTestCoreDb(dataRoot);
      await openTestNativeCore(coreDb);
      const userId = ensureLocalUser(coreDb);
      const store = new FsStore({ dataRoot: coreDb.dataRoot });
      onTestFinished(async () => {
        await disposeTestStore(dataRoot);
        closeTestCoreDb(coreDb);
        rmSync(dataRoot, { recursive: true, force: true });
      });
      const deploymentId = readDataRootLayoutMarker(coreDb.dataRoot).deploymentId;
      let activeEpoch = origin;
      await recordTestNativeRuntimeTarget(coreDb, 'target_capacity_guard', {
        identityId: 'identity_capacity_guard',
        deploymentId,
        allocationAt: '2026-10-02T10:09:15.000Z',
        readyAt: '2026-10-02T10:09:16.893Z',
        physicalEpoch: origin,
      });

      const effects: NanoHostSessionEffectRequest[] = [];
      const observations: NanoHostSessionEffectRequest[] = [];
      let assertBeforeProof: (() => void | Promise<void>) | undefined;
      let retainedStorageRef: string | undefined;
      let integrationRef = '';
      let residentIncarnationId = '';
      const residentAttemptId = testEntityId(
        'attempt',
        'lease-fixture:snapshot_capacity_guard_resident'
      );

      const peerEffect = async (request: NanoHostSessionEffectRequest): Promise<unknown> => {
        if (request.kind === 'storage.inspect') {
          observations.push(request);
          await assertBeforeProof?.();
          const storage = await readAdmittedNanoHostNamed(
            coreDb,
            'nanohost.storage-binding-by-ref',
            { storageRef: String(request.input.storageRef) }
          );
          if (!storage) throw new Error('Original storage binding is missing.');
          return stockReleasedWriterInspection(request, storage);
        }
        effects.push(request);
        if (request.kind === 'image.acquire') return { digest: request.input.imageReference };
        if (request.kind === 'image.inspect') {
          return {
            releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
            digest: request.input.imageDigest,
            environmentDefaults: {
              defaultsDigest:
                'sha256:44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a',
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
        if (request.kind === 'sandbox.create') {
          return stockCreateReceipt(request.input, activeEpoch).consumer;
        }
        if (request.kind === 'bridge.open') {
          residentIncarnationId = String(request.input.incarnationId);
          const sandboxIdentity = createHash('sha256')
            .update(`${residentIncarnationId}\0${residentAttemptId}`)
            .digest('hex')
            .slice(0, 24);
          integrationRef = `integration-binding-${sandboxIdentity}`;
          return { accepted: true, integrationReady: true, state: 'open' };
        }
        if (request.kind === 'workspace.collect') {
          return request.input.mode === 'baseline'
            ? {
                requestId: request.requestId,
                outcome: 'baseline',
                head: {
                  tree: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
                  manifest: 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391',
                },
              }
            : { requestId: request.requestId, outcome: 'no_new_head', unstable: false };
        }
        if (request.kind === 'reference.import') return { state: 'imported' };
        throw new Error(`Unexpected NanoHost effect: ${request.kind}`);
      };

      const nanoHostStorage = currentAdmittedTestNanoHostStorage(coreDb);
      if (!nanoHostStorage) throw new Error('Fixture has no admitted NanoHost storage.');
      const workerControlGateway = createDefaultWorkerControlGateway(coreDb, undefined, {
        state: 'ready',
        value: nanoHostStorage,
      });
      let currentConfig: RuntimeConfigSnapshot = loadRuntimeConfig(coreDb.dataRoot);
      const sessionDispatch: NanoHostSessionDispatch = {
        effect: async (requestOrConnection, carriedRequest) =>
          peerEffect(carriedRequest ?? (requestOrConnection as NanoHostSessionEffectRequest)),
        objectExchange: nanoHostObjectExchangeFromEffects(peerEffect, {
          coreDb,
          storage: nanoHostStorage,
          targetId: 'target_capacity_guard',
          identityId: 'identity_capacity_guard',
          deploymentId,
          physicalEpoch: origin,
          connectionGeneration: 1,
          receiptStoreId: 'b'.repeat(64),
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
        releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
        coreDb,
        env: {},
        nanoHostRecovery: testNanoHostRecoveryJoins({ state: 'ready', value: nanoHostStorage }),
        readRuntimeConfig: () => currentConfig,
        nanoHostSessionDispatch: sessionDispatch,
        workerControlGateway,
      });
      const backend = (
        runtime.turnExecutor as unknown as {
          readonly backend: WorkerGovernanceBackend & {
            requireAttemptId(packageSnapshotId: string): string;
          };
        }
      ).backend;
      const attemptIds = new Map<string, string>();
      backend.requireAttemptId = (snapshotId) => {
        const id = attemptIds.get(snapshotId);
        if (!id) throw new Error(`Missing fixture attempt for ${snapshotId}`);
        return id;
      };

      // 1. Materialize a real resident on `origin` Epoch so Core owns the sandbox, harness, handle,
      // storage binding, and original Create reservation.
      const residentWorkspaceId = 'ws_00000000-0000-7ba9-891a-e2ba53e69f41';
      const residentThreadId = 'th_00000000-0000-7e51-97fc-1eab919d6dc2';
      const residentLaunchId = testEntityId('launch', 'as_capacity_guard_resident');
      const residentTurnId = testEntityId('tu', 'turn_capacity_guard_resident');
      const residentSnapshotId = 'snapshot_capacity_guard_resident';
      const residentBindingRef = 'sandbox-binding-capacity-guard';
      attemptIds.set(residentSnapshotId, residentAttemptId);

      const { environmentPackage: residentPackage } = await prepareWorkspaceAndAttempt({
        coreDb,
        store,
        userId,
        workspaceId: residentWorkspaceId,
        threadId: residentThreadId,
        turnId: residentTurnId,
        launchId: residentLaunchId,
        attemptId: residentAttemptId,
        snapshotId: residentSnapshotId,
        imageRef: `sha256:${'1'.repeat(64)}`,
        sandboxBindingRef: residentBindingRef,
        backend,
        setConfig: (next) => {
          currentConfig = next;
        },
      });
      const residentMaterialization = await backend.materialize(residentPackage, {
        sandboxBindingRef: residentBindingRef,
        workspaceRoots: [],
      });
      await backend.bindNativeHandleRecorder?.(residentSnapshotId, () => {});
      retainedStorageRef = residentMaterialization.retainedStorage!.storageRef;
      const residentSession = (await readAdmittedBackendSession(coreDb, residentAttemptId))!;
      const owner = currentAdmittedTestNanoHostOwner(coreDb)!;
      if (residentSession.state === 'materializing') {
        await transitionWorkerBackendSessionState(coreDb, {
          attemptId: residentAttemptId,
          fromState: 'materializing',
          toState: 'materialized',
        });
      }
      if (residentSession.workspaceHandoffState !== 'complete') {
        await owner.backendSession({ kind: 'handoff', attemptId: residentAttemptId });
      }
      const residentTarget = (await readAdmittedNanoHostNamed(coreDb, 'nanohost.runtime-target', {
        targetId: residentSession.runtimeTargetId,
      }))!;
      let prepareError: unknown;
      const preparePromise = (async () => {
        const wsPrepare = createTestWorkspaceDb(coreDb.dataRoot, residentWorkspaceId);
        try {
          await backend.prepareLaunch(residentMaterialization, wsPrepare);
        } finally {
          closeTestCoreDb(wsPrepare);
        }
      })();
      void preparePromise.catch((error) => {
        prepareError = error;
      });
      const settleHarness = async (
        expectedOp: 'session.open',
        body: Readonly<Record<string, unknown>>
      ) => {
        let command = integrationRef
          ? await dispatchNanoHostHarnessOperation(coreDb, {
              sandboxIntegrationBindingRef: integrationRef,
            })
          : null;
        for (let i = 0; !command && !prepareError && i < 120; i += 1) {
          await new Promise((resolve) => setTimeout(resolve, 25));
          if (integrationRef) {
            command = await dispatchNanoHostHarnessOperation(coreDb, {
              sandboxIntegrationBindingRef: integrationRef,
            });
          }
        }
        if (prepareError) throw prepareError;
        if (!command || command.operation !== expectedOp) {
          throw new Error(`Expected ${expectedOp} command, saw ${command?.operation ?? 'none'}.`);
        }
        await runtime.acceptNanoHostHarnessCommand(command);
        const result = {
          body,
          disposition: 'succeeded' as const,
          harnessInstanceId: command.harnessInstanceId,
          operationId: command.operationId,
          schemaVersion: 2 as const,
          sequence: command.sequence,
        };
        await settleNanoHostHarnessOperation(coreDb, {
          result,
          sandboxIntegrationBindingRef: integrationRef,
          timestamp: '2026-10-02T07:57:22.000Z',
        });
        await runtime.acceptNanoHostHarnessResult(result);
        return command;
      };
      const openCmd = await settleHarness('session.open', {
        maxActiveTurns: 20,
        nativeHandleDigest: 'a'.repeat(64),
        nativeHandleState: 'ready',
        state: 'open',
      });
      await preparePromise;

      // Queue (and optionally dispatch or mark unknown) a session.close on the resident Harness.
      const readyHandles = await readAdmittedNanoHostNamed(coreDb, 'nanohost.ready-handles', [
        residentBindingRef,
      ]);
      await queueNanoHostHarnessOperation(coreDb, {
        body: {
          launchId: residentLaunchId,
          harnessHandleId: openCmd.body.harnessHandleId,
        },
        harnessInstanceId: openCmd.harnessInstanceId,
        operation: 'session.close',
        timestamp: '2026-10-02T08:02:18.267Z',
      });
      let dispatchedCloseOperationId: string | undefined;
      if (operation === 'dispatched' || operation === 'unknown') {
        const dispatchedClose = await dispatchNanoHostHarnessOperation(coreDb, {
          sandboxIntegrationBindingRef: integrationRef,
          now: () => '2026-10-02T08:02:19.267Z',
        });
        expect(dispatchedClose).not.toBeNull();
        dispatchedCloseOperationId = dispatchedClose!.operationId;
      }
      if (operation === 'unknown') {
        await harnessRecords.markNanoHostHarnessOperationUnknown(owner, {
          harnessBindingRef: readyHandles[0]!.harnessBindingRef,
          operationId: dispatchedCloseOperationId!,
          timestamp: '2026-10-02T08:02:20.267Z',
        });
      }
      if (dirty) {
        await harnessRecords.fenceNanoHostSandboxRuntime(owner, {
          sandboxBindingRef: residentBindingRef,
          timestamp: '2026-10-02T08:02:21.000Z',
        });
      }

      // Prepare the successor package on a distinct Workspace/Thread.
      const desiredWorkspaceId = 'ws_00000000-0000-78c9-9512-ae197f839de0';
      const desiredThreadId = 'th_00000000-0000-7cc2-ae24-9531d997b506';
      const desiredLaunchId = testEntityId('launch', 'as_capacity_guard_desired');
      const desiredTurnId = testEntityId('tu', 'turn_capacity_guard_desired');
      const desiredSnapshotId = 'snapshot_capacity_guard_desired';
      const desiredAttemptId = testEntityId('attempt', `lease-fixture:${desiredSnapshotId}`);
      const desiredBindingRef = `lease-binding:${desiredAttemptId}`;
      attemptIds.set(desiredSnapshotId, desiredAttemptId);

      const { environmentPackage: desiredPackage } = await prepareWorkspaceAndAttempt({
        coreDb,
        store,
        userId,
        workspaceId: desiredWorkspaceId,
        threadId: desiredThreadId,
        turnId: desiredTurnId,
        launchId: desiredLaunchId,
        attemptId: desiredAttemptId,
        snapshotId: desiredSnapshotId,
        imageRef: `sha256:${'2'.repeat(64)}`,
        sandboxBindingRef: desiredBindingRef,
        backend,
        anchorMaterializing: false,
        setConfig: (next) => {
          currentConfig = next;
        },
      });
      const retainedStorage = (await readAdmittedNanoHostNamed(
        coreDb,
        'nanohost.storage-binding-by-ref',
        { storageRef: retainedStorageRef }
      ))!;
      effects.length = 0;
      observations.length = 0;

      if (origin === TEST_NANOHOST_PHYSICAL_EPOCH) {
        // Close the resident attempt so only same-Epoch residency fences the successor.
        const closing = markSchedulerExecutionAttemptClosing(coreDb, {
          attemptId: residentAttemptId,
          cause: 'scheduler-restart-backend-cleanup',
        });
        expect(
          closeSchedulerExecutionAttemptWithFence(coreDb, {
            correlation: schedulerExecutionCorrelation(closing),
            fenceRef: `worker-backend:${residentAttemptId}:same-epoch-fixture`,
            proof: {
              terminalHandoff: true,
              output: true,
              evidence: true,
              outsideWorkspaceCollection: true,
              integrationDrain: true,
              routesRevoked: true,
            },
          })
        ).toMatchObject({ phase: 'closed' });
        expect(await backend.inspectMaterializationCapacity?.(desiredPackage)).toBe(
          'capacity-saturated'
        );
        const sameEpochPlan = await backend.planSession(desiredPackage);
        await recordWorkerBackendSessionMaterializing(coreDb, {
          identity: sameEpochPlan,
          backendVersion: '0.0.99',
          backendLineage: { kind: 'reference', imageRef: `sha256:${'2'.repeat(64)}` },
          lineage: {
            workspaceId: desiredWorkspaceId,
            threadId: desiredThreadId,
            turnId: desiredTurnId,
          },
          sandboxBindingRef: desiredBindingRef,
        });
        await expect(
          backend.materialize(desiredPackage, {
            sandboxBindingRef: desiredBindingRef,
            workspaceRoots: [],
          })
        ).rejects.toMatchObject({
          name: 'WorkerGovernanceCapacityUnavailableError',
          message: expect.stringContaining('capacity is occupied or unproved'),
        });
        expect(effects).toEqual([]);
        expect(
          await readAdmittedNanoHostNamed(coreDb, 'nanohost.storage-binding-by-ref', {
            storageRef: retainedStorageRef,
          })
        ).toEqual(retainedStorage);
        return;
      }

      // Close generation 1 and verify unready, unfenced, and non-fresh successor generations
      // cannot authorize replacement before qualifying a fresh fenced successor Epoch.
      const targetReceiptStoreId = residentTarget.receiptStoreId ?? TEST_CREATE_RECEIPT_STORE_ID;
      await transitionTestNativeRuntimeTargetFields('close', coreDb, {
        targetId: 'target_capacity_guard',
        closedGeneration: residentTarget.connectionGeneration,
        authoritativeGeneration: null,
        observedAt: '2026-10-02T10:09:59.000Z',
      });
      const nonFreshGen = await transitionTestNativeRuntimeTargetFields('allocate', coreDb, {
        targetId: 'target_capacity_guard',
        deploymentId,
        identityId: 'identity_capacity_guard',
        observedAt: '2026-10-02T10:10:00.000Z',
      });
      // Unready allocated target cannot authorize replacement.
      expect(await backend.inspectMaterializationCapacity?.(desiredPackage)).toBe(
        'capacity-saturated'
      );
      // Production readiness codec itself refuses ready=true with predecessorFenced=false.
      await expect(
        transitionTestNativeRuntimeTargetFields('ready', coreDb, {
          ...nonFreshGen,
          predecessorFenced: false,
          ready: true,
          freshEmpty: true,
          physicalEpoch: origin,
          receiptStoreId: targetReceiptStoreId,
          observedAt: '2026-10-02T10:10:01.000Z',
        })
      ).rejects.toThrow();
      // A ready same-Epoch non-fresh reconnect cannot authorize replacement either.
      await transitionTestNativeRuntimeTarget(coreDb, {
        kind: 'ready',
        targetId: nonFreshGen.targetId,
        identityId: nonFreshGen.identityId,
        deploymentId: nonFreshGen.deploymentId,
        connectionGeneration: nonFreshGen.connectionGeneration,
        predecessorFenced: true,
        ready: true,
        freshEmpty: false,
        physicalEpoch: origin,
        receiptStoreId: targetReceiptStoreId,
        liveSandboxes: [residentIncarnationId],
        liveMounts: [],
        observedAt: '2026-10-02T10:10:01.500Z',
      });
      expect(await backend.inspectMaterializationCapacity?.(desiredPackage)).toBe(
        'capacity-saturated'
      );
      await transitionTestNativeRuntimeTargetFields('close', coreDb, {
        targetId: 'target_capacity_guard',
        closedGeneration: nonFreshGen.connectionGeneration,
        authoritativeGeneration: null,
        observedAt: '2026-10-02T10:10:01.700Z',
      });
      const successor = await transitionTestNativeRuntimeTargetFields('allocate', coreDb, {
        targetId: 'target_capacity_guard',
        deploymentId,
        identityId: 'identity_capacity_guard',
        observedAt: '2026-10-02T10:10:01.800Z',
      });

      // Qualify successor Epoch, but keep resident attempt open: physical absence cannot settle
      // an open scheduler attempt or an occupied participant.
      activeEpoch = TEST_NANOHOST_PHYSICAL_EPOCH;
      await transitionTestNativeRuntimeTargetFields('ready', coreDb, {
        ...successor,
        predecessorFenced: true,
        ready: true,
        freshEmpty: true,
        physicalEpoch: TEST_NANOHOST_PHYSICAL_EPOCH,
        receiptStoreId: targetReceiptStoreId,
        observedAt: '2026-10-02T10:10:02.000Z',
      });
      expect(await backend.inspectMaterializationCapacity?.(desiredPackage)).toBe(
        'capacity-saturated'
      );

      // Close the resident attempt cleanly; participant occupancy stays settled via attempt fence.
      const closing = markSchedulerExecutionAttemptClosing(coreDb, {
        attemptId: residentAttemptId,
        cause: 'scheduler-restart-backend-cleanup',
      });
      expect(
        closeSchedulerExecutionAttemptWithFence(coreDb, {
          correlation: schedulerExecutionCorrelation(closing),
          fenceRef: `worker-backend:${residentAttemptId}:previous-epoch-fixture`,
          proof: {
            terminalHandoff: true,
            output: true,
            evidence: true,
            outsideWorkspaceCollection: true,
            integrationDrain: true,
            routesRevoked: true,
          },
        })
      ).toMatchObject({ phase: 'closed' });
      const oldAttempt = requireSchedulerExecutionAttempt(coreDb, residentAttemptId);
      const oldBackend = await readAdmittedBackendSession(coreDb, residentAttemptId);

      // Availability alone is not a release; materialization must inspect the original writer first.
      expect(await backend.inspectMaterializationCapacity?.(desiredPackage)).toBe('available');
      expect(effects).toEqual([]);
      expect(observations).toEqual([]);

      const desiredPlan = await backend.planSession(desiredPackage);
      await recordWorkerBackendSessionMaterializing(coreDb, {
        identity: desiredPlan,
        backendVersion: '0.0.99',
        backendLineage: { kind: 'reference', imageRef: `sha256:${'2'.repeat(64)}` },
        lineage: {
          workspaceId: desiredWorkspaceId,
          threadId: desiredThreadId,
          turnId: desiredTurnId,
        },
        sandboxBindingRef: desiredBindingRef,
      });
      assertBeforeProof = async () => {
        expect(effects).toEqual([]);
        expect(
          await readAdmittedNanoHostNamed(coreDb, 'nanohost.storage-binding-by-ref', {
            storageRef: retainedStorageRef!,
          })
        ).toEqual(retainedStorage);
      };
      await backend.materialize(desiredPackage, {
        sandboxBindingRef: desiredBindingRef,
        workspaceRoots: [],
      });
      expect(observations.map(({ input }) => input)).toEqual([
        {
          storageRef: retainedStorage.storageRef,
          attachmentGeneration: retainedStorage.attachmentGeneration,
        },
      ]);
      expect(effects.map(({ kind }) => kind)).toEqual([
        'image.acquire',
        'image.inspect',
        'sandbox.create',
      ]);
      expect(
        await readAdmittedNanoHostNamed(coreDb, 'nanohost.storage-binding-by-ref', {
          storageRef: retainedStorage.storageRef,
        })
      ).toMatchObject({
        state: 'idle',
        currentSandboxBindingRef: null,
        attachmentGeneration: retainedStorage.attachmentGeneration,
        contributors: retainedStorage.contributors,
        targets: retainedStorage.targets,
      });
      const activeSandboxes = await readAdmittedSandboxRuntimeRecords(
        coreDb,
        'target_capacity_guard'
      );
      expect(activeSandboxes.map((record) => record.physicalEpoch)).toContain(
        TEST_NANOHOST_PHYSICAL_EPOCH
      );
      expect(requireSchedulerExecutionAttempt(coreDb, residentAttemptId)).toEqual(oldAttempt);
      expect(await readAdmittedBackendSession(coreDb, residentAttemptId)).toEqual(oldBackend);
    }
  );
});
