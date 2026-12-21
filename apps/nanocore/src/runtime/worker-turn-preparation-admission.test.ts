// Contract: docs/core/runtime-model.md and docs/core/sandbox.md: pre-dispatch Turn preparation
// validates workspace source kinds, capabilities, sandbox policy, trusted gateway route,
// scheduler lineage, materialization anchor, and safe capacity/snapshot failure boundaries
// before backend effects.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type AgentEnvironmentPackage,
  materializeWorkspaceRoots,
  validateAgentEnvironmentPackageForBackend,
} from '@openkit/config-schema';
import { workspaceIdForOwner } from '@openkit/protocol';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  createInMemoryRuntimeConfigSnapshot,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import { FsStore } from '../lib/store.js';
import { ProviderRegistry } from '../providers/registry.js';
import { closeRetrievalServices } from '../retrieval-service.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from '../storage/control-store-worker-client.js';
import { workspaceDbPath } from '../storage/fs-layout.js';
import { readPublishedTurnRun } from '../storage/work-turn-admission-read.js';
import { readAdmittedBackendSession } from '../test-support/admitted-nanohost.js';
import {
  createTestAgentSetup,
  createTestGatewayConfig,
} from '../test-support/agent-environment.js';
import { createDemoStore } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import {
  ensureLocalUser,
  FIXTURE_LOCAL_USER_ID as LOCAL_USER_ID,
} from '../test-support/local-user.js';
import { admitTestNativeEnvironmentForRoot } from '../test-support/native-environment.js';
import {
  admitFactoryNativeEnvironment,
  publishFactoryAdmission,
} from '../test-support/native-factory-admission.js';
import { createNativeTaskAdmissionFixture } from '../test-support/native-task-admission.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import { closeTestCoreDb, createTestCoreDb } from '../test-support/store.js';
import { createWorkerContextExecutorFixture } from '../test-support/worker-context-executor.js';
import {
  createAdmittedModeledWorkerExecutor,
  createAssignedTurn,
  DEFAULT_WORKER_THREAD_ID,
  DEFAULT_WORKER_WORKSPACE_ID,
  FakeWorkerGovernanceBackend,
  openTestWorkspaceDb,
  recordExecutorAttempt,
  reportedLaunch,
  startWithExecutorAttempt,
} from '../test-support/worker-governance-executor.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import * as snapshotLedger from './aep-snapshot-ledger.js';
import * as agentEnvironment from './agent-environment.js';
import { DeterministicAgentPreparationError } from './agent-preparation-error.js';
import * as attempts from './execution-attempt-records.js';
import { TurnStartValidationError } from './orchestrator.js';
import { runSchedulerRecoveryMaintenance } from './scheduler-restart-recovery.js';
import {
  type WorkerGovernanceBackend,
  WorkerNativeProofValidationError,
} from './worker-governance-backend.js';
import {
  type PrepareLaunchForTurnInput,
  WorkerGovernanceTurnExecutor,
} from './worker-governance-turn-executor.js';

describe('worker Turn preparation and pre-dispatch admission', () => {
  it('refuses a host-dir source during AEP preparation with zero backend dispatch', async () => {
    const fixture = await createWorkerContextExecutorFixture('host-dir-source');
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      await closeRetrievalServices();
      closeTestCoreDb(fixture.coreDb);
      rmSync(fixture.coreDb.dataRoot, { recursive: true, force: true });
    });

    const backend = new FakeWorkerGovernanceBackend();
    Object.assign(backend, { prepareHarnessContinuity: async () => 'absent' as const });
    const commit = 'a'.repeat(40);
    const remoteCatalog = {
      schemaVersion: 1 as const,
      sources: [
        {
          id: 'main-repo',
          displayName: 'Main repository',
          kind: 'git' as const,
          locator: { commit, url: 'https://example.invalid/repo.git' },
          access: 'read-write' as const,
          allowedSlotKinds: ['worktree' as const],
          sensitivity: 'internal' as const,
          status: 'active' as const,
        },
      ],
    };
    const executor = new WorkerGovernanceTurnExecutor({
      now: () => new Date().toISOString(),
      fileAdmission: new FileStorageAdmission(fixture.coreDb.dataRoot, () => 0n),
      backend,
      coreDb: fixture.coreDb,
      readRuntimeConfig: () =>
        createInMemoryRuntimeConfigSnapshot({
          dataRoot: null,
          agentManifests: [createTestAgentSetup().manifest],
          workspaceDataSourceCatalogs: [
            {
              workspaceId: DEFAULT_WORKER_WORKSPACE_ID,
              path: 'data-sources.jsonc',
              catalog: remoteCatalog,
            },
          ],
        }),
      readNanoHostEnvironment: (
        await admitTestNativeEnvironmentForRoot(fixture.coreDb, createTestAgentSetup().manifest)
      ).value.owner.readSnapshot,
    });
    const workspaceRoots = materializeWorkspaceRoots({
      config: {
        schemaVersion: 1,
        id: DEFAULT_WORKER_WORKSPACE_ID,
        name: 'Demo',
        workspace: {
          name: 'Demo',
          roots: [
            {
              id: 'host-dir-output',
              kind: 'host-dir',
              path: 'host-dir-outputs',
              access: 'read-write',
              createIfMissing: true,
            },
          ],
        },
      },
      workspaceRoot: fixture.coreDb.dataRoot,
      createMissing: true,
    });

    await expect(
      executor.prepareLaunchForTurn(fixture.store, {
        agentSetup: createTestAgentSetup(),
        freshLaunchId: fixture.launchId,
        requestId: fixture.requestId,
        turn: fixture.turn,
        turnInput: fixture.workerRequest,
        workspaceRoots,
      })
    ).rejects.toThrow(
      'Only credential-free remote Git sources can be materialized into a work slot in this release. Folder and other source kinds are not supported yet. Work without a source input still runs.'
    );
    expect(backend.calls).toEqual([]);

    await expect(
      executor.prepareLaunchForTurn(fixture.store, {
        agentSetup: createTestAgentSetup(),
        freshLaunchId: fixture.launchId,
        requestId: fixture.requestId,
        turn: fixture.turn,
        turnInput: fixture.workerRequest,
        workspaceRoots: [
          {
            id: 'repo',
            access: 'read-write',
            sourceKind: 'remote-git',
            sourceCommit: commit,
            workerPath: '/workspace/openkit',
          },
        ],
        workspaceSourceRefs: { repo: 'main-repo' },
        workspaceDataSourceCatalog: remoteCatalog,
      })
    ).resolves.toMatchObject({ launchId: fixture.launchId });
    expect(backend.calls).toEqual([]);
  });

  it('closes a real preparation failure before snapshot publication without backend submission or missing-snapshot maintenance', async () => {
    const fixture = await createWorkerContextExecutorFixture('pre-snapshot-failure');
    const client = getControlStoreWorkerClient();
    const journal = client.journal.bind(client);
    const failedPublication = vi.spyOn(client, 'journal').mockImplementation(async (db, input) => {
      if (input.kind !== 'aep-snapshot-record') return journal(db, input);
      throw new Error('Controlled snapshot preparation refusal before publication.');
    });
    onTestFinished(async () => {
      failedPublication.mockRestore();
      await shutdownControlStoreWorkerClient();
      await closeRetrievalServices();
      closeTestCoreDb(fixture.coreDb);
      rmSync(fixture.coreDb.dataRoot, { recursive: true, force: true });
    });

    const backend = new FakeWorkerGovernanceBackend();
    const executor = new WorkerGovernanceTurnExecutor({
      fileAdmission: new FileStorageAdmission(fixture.coreDb.dataRoot, () => 0n),
      backend,
      coreDb: fixture.coreDb,
      createLaunchId: () => fixture.launchId,
      now: () => '2026-07-15T00:00:03.000Z',
      readNanoHostEnvironment: (
        await admitTestNativeEnvironmentForRoot(fixture.coreDb, createTestAgentSetup().manifest)
      ).value.owner.readSnapshot,
    });

    const failure = await executor
      .startTurn(fixture.store, fixture.turn.id, fixture.workerRequest, {
        attemptId: testEntityId('attempt', `lease_${fixture.turn.id}`),
        launchId: fixture.launchId,
        agentSetup: createTestAgentSetup(),
        requestId: fixture.requestId,
        sandboxBindingRef: fixture.sandboxBindingRef,
        triggerActor: fixture.turn.triggerActor,
        workspaceRoots: [],
      })
      .catch((error: unknown) => error);
    expect(
      failedPublication.mock.calls.filter(([, input]) => input.kind === 'aep-snapshot-record')
    ).toHaveLength(1);
    expect(failure).toBeInstanceOf(Error);
    expect(backend.calls).not.toContain('materialize');
    expect(backend.calls).not.toContain('submit');
    const workspace = openTestWorkspaceDb(fixture.coreDb);
    try {
      expect(
        snapshotLedger.listExportableAgentEnvironmentPackageSnapshots(
          workspace,
          DEFAULT_WORKER_WORKSPACE_ID
        )
      ).toEqual([]);
    } finally {
      closeTestCoreDb(workspace);
    }
    const original = fixture.store.getTurnById(fixture.turn.id);
    expect(original).toMatchObject({ id: fixture.turn.id, status: 'failed' });
    expect(
      attempts.listSchedulerExecutionAttemptsByTurnId(fixture.coreDb, fixture.turn.id)
    ).toEqual([
      expect.objectContaining({
        phase: 'closed',
        disposition: 'not_accepted',
        turnId: fixture.turn.id,
      }),
    ]);
    failedPublication.mockRestore();
    await expect(
      runSchedulerRecoveryMaintenance(fixture.coreDb, {
        executionBackend: backend,
        store: fixture.store,
        now: () => '2026-07-15T00:00:04.000Z',
        projectRecoveredTurn: async () => ({ status: 'failed' }),
      })
    ).resolves.toBeUndefined();
    await expect(
      runSchedulerRecoveryMaintenance(fixture.coreDb, {
        executionBackend: backend,
        store: fixture.store,
        now: () => '2026-07-15T00:00:05.000Z',
        projectRecoveredTurn: async () => ({ status: 'failed' }),
      })
    ).resolves.toBeUndefined();
    const reloaded = new FsStore({ dataRoot: fixture.coreDb.dataRoot });
    expect(reloaded.getTurnById(fixture.turn.id)).toEqual(original);
    expect(reloaded.listThreadItems(DEFAULT_WORKER_WORKSPACE_ID, fixture.turn.threadId)).toEqual(
      fixture.store.listThreadItems(DEFAULT_WORKER_WORKSPACE_ID, fixture.turn.threadId)
    );
    expect(backend.calls).not.toContain('submit');
  });

  it.each(['backend', 'typed-preview', 'native-proof', 'retained-aep'] as const)(
    'retains safe capacity inspection cause and request correlation: %s',
    async (scenario) => {
      const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-capacity-cause-'));
      const coreDb = createTestCoreDb(dataRoot);
      ensureLocalUser(coreDb);
      onTestFinished(async () => {
        await shutdownControlStoreWorkerClient();
        closeTestCoreDb(coreDb);
        rmSync(dataRoot, { recursive: true, force: true });
      });
      const store = await createDemoStore({ dataRoot });
      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId: LOCAL_USER_ID,
        workspaceId: DEFAULT_WORKER_WORKSPACE_ID,
      });
      const cause =
        scenario === 'typed-preview'
          ? new TurnStartValidationError('preparation_refused', 'Fixed preparation refusal.', 403)
          : scenario === 'native-proof'
            ? new WorkerNativeProofValidationError('package-binding-lineage/attachment-target', {
                proofLaunchId: testEntityId('launch', 'as_original_proof'),
                packageSnapshotId: 'snapshot_original_proof',
                attemptId: 'attempt_00000000-0000-796a-82fb-183d3b0a7399',
                originPhysicalEpoch: 'hepoch_019af584-0000-7abc-8123-456789abcdef',
                attachmentPhysicalEpoch: 'hepoch_019af584-0001-7abc-8123-456789abcdef',
              })
            : scenario === 'retained-aep'
              ? new snapshotLedger.AgentEnvironmentSnapshotReadError(
                  new Error('credential-canary /private/package-path received=secret')
                )
              : Object.assign(
                  new Error('credential-canary /private/package-path received=secret'),
                  {
                    name: 'secret-error-name',
                  }
                );

      if (scenario === 'typed-preview') {
        const firstSetup = createTestAgentSetup({
          imageRef: `sha256:${'a'.repeat(64)}`,
          requiredCapabilities: ['trusted-worker-inference-relay'],
        });
        const secondSetup = createTestAgentSetup({
          imageRef: `sha256:${'b'.repeat(64)}`,
          requiredCapabilities: ['trusted-worker-inference-relay'],
        });
        await admitTestNativeEnvironmentForRoot(coreDb, firstSetup.manifest);
        await admitFactoryNativeEnvironment(coreDb, secondSetup.manifest);
        const configuration = createInMemoryRuntimeConfigSnapshot({
          ...loadRuntimeConfig(dataRoot),
          gatewayConfig: createTestGatewayConfig(),
          providerRegistry: new ProviderRegistry([
            {
              id: 'agent-openrouter',
              displayName: 'Capacity preview fixture',
              kind: 'local',
              models: ['openai/gpt-5.2'],
            },
          ]),
        });
        let activeManifest = firstSetup.manifest;
        const native = await createNativeTaskAdmissionFixture(coreDb, store, {
          readRuntimeConfig: () => ({ ...configuration, agentManifests: [activeManifest] }),
        });
        onTestFinished(async () => {
          await native.restore();
        });

        const firstLaunchId = testEntityId('launch', 'as_capacity_resident');
        const firstAttemptId = testEntityId('attempt', 'capacity_resident');
        const firstTurnId = testEntityId('tu', 'capacity_resident');
        const firstEntry = await createTestQueueEntry(coreDb, {
          backendId: 'nanohost',
          queueEntryId: `queue:${firstAttemptId}`,
          requestId: testEntityId('tu', 'request_capacity_resident').slice(3),
          requestedAgentId: firstSetup.manifest.id,
          workspaceId: DEFAULT_WORKER_WORKSPACE_ID,
          threadId: DEFAULT_WORKER_THREAD_ID,
          turnId: firstTurnId,
          text: 'Seed resident for replacement preview',
          triggerActor: { kind: 'user', id: LOCAL_USER_ID },
        });
        await publishFactoryAdmission(store, firstEntry);
        const admitted = await native.admitTurn(firstEntry, {
          attemptId: firstAttemptId,
          launchId: firstLaunchId,
          candidateLaunchId: firstLaunchId,
        });
        try {
          await admitted.complete();
        } finally {
          await admitted.cleanup();
        }

        activeManifest = secondSetup.manifest;
        const turn = await createAssignedTurn(
          store,
          DEFAULT_WORKER_WORKSPACE_ID,
          DEFAULT_WORKER_THREAD_ID,
          'Capacity inspection'
        );
        const attemptId = testEntityId('attempt', 'capacity_cause');
        const secondEntry = await createTestQueueEntry(coreDb, {
          backendId: 'nanohost',
          queueEntryId: `queue:${attemptId}`,
          requestId: 'request_capacity_cause',
          requestedAgentId: secondSetup.manifest.id,
          workspaceId: DEFAULT_WORKER_WORKSPACE_ID,
          threadId: DEFAULT_WORKER_THREAD_ID,
          turnId: turn.id,
          text: 'Capacity inspection',
          triggerActor: turn.triggerActor,
        });
        attempts.createSchedulerExecutionAttempt(coreDb, {
          entry: secondEntry,
          attemptId,
          preparationInput: { turnInput: 'Capacity inspection' },
        });
        const input: PrepareLaunchForTurnInput = {
          agentSetup: secondSetup,
          freshLaunchId: testEntityId('launch', 'as_capacity_cause'),
          requestId: 'request_capacity_cause',
          turn,
          turnInput: 'Capacity inspection',
          workspaceCwd: null,
          workspaceRoots: [],
        };
        const prepared = await native.executor.prepareLaunchForTurn!(store, input);
        expect(prepared.replacementRequired).toBe(true);
        expect(prepared.currentResident?.id).toBe(firstLaunchId);
        expect(prepared.launchId).toBe(input.freshLaunchId);

        const nativeBackend = native.runtime.turnExecutor
          .executionBackend as WorkerGovernanceBackend;
        const inspectSpy = vi.spyOn(nativeBackend, 'inspectMaterializationCapacity');
        const submitSpy = vi.spyOn(nativeBackend, 'submit');
        const materializeSpy = vi.spyOn(nativeBackend, 'materialize');
        const originalCompatibilityKey = snapshotLedger.sessionCompatibilityKeyFromPackage;
        let compatibilityPreviewCompleted = false;
        const compatibilityKeySpy = vi
          .spyOn(snapshotLedger, 'sessionCompatibilityKeyFromPackage')
          .mockImplementation((pkg) => {
            if (pkg.scope.launchId === input.freshLaunchId) {
              compatibilityPreviewCompleted = true;
            }
            return originalCompatibilityKey(pkg);
          });
        const originalResolve = agentEnvironment.resolveAgentEnvironmentPackageMetadataAsync;
        let guardedPreviewTriggered = false;
        const previewSpy = vi
          .spyOn(agentEnvironment, 'resolveAgentEnvironmentPackageMetadataAsync')
          .mockImplementation(async (resolveInput) => {
            if (compatibilityPreviewCompleted && resolveInput.launchId === input.freshLaunchId) {
              guardedPreviewTriggered = true;
              throw cause;
            }
            return originalResolve(resolveInput);
          });
        const beforeEffects = native.effects.length;
        const appLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        onTestFinished(() => {
          previewSpy.mockRestore();
          compatibilityKeySpy.mockRestore();
          appLog.mockRestore();
          inspectSpy.mockRestore();
          submitSpy.mockRestore();
          materializeSpy.mockRestore();
        });
        let refusal: unknown;
        try {
          await native.executor.commitPreparedLaunchForTurn!(store, {
            attemptId,
            preparation: input,
            prepared,
          });
        } catch (error) {
          refusal = error;
        } finally {
          previewSpy.mockRestore();
          compatibilityKeySpy.mockRestore();
        }
        expect(compatibilityPreviewCompleted).toBe(true);
        expect(guardedPreviewTriggered).toBe(true);
        expect(refusal).toBe(cause);
        expect(inspectSpy).not.toHaveBeenCalled();
        expect(submitSpy).not.toHaveBeenCalled();
        expect(materializeSpy).not.toHaveBeenCalled();
        expect(native.effects.slice(beforeEffects)).toEqual([]);
        expect(store.getTurnLineage(turn)?.launchId).toBe(null);
        expect(appLog).toHaveBeenCalledTimes(1);
        const log = JSON.parse(appLog.mock.calls[0]![0] as string);
        expect(log).toEqual({
          event: 'worker.admission.capacity-inspection-failed',
          errorCode: 'recovery_required',
          requestId: input.requestId,
          workspaceId: workspaceIdForOwner(turn.owner),
          threadId: turn.threadId,
          agentId: input.agentSetup.manifest.id,
          launchId: input.freshLaunchId,
          errorClass: 'TurnStartValidationError',
          message: 'Worker backend materialization capacity inspection failed.',
          causeCode: 'materialization-capacity-inspection',
          failedCheck: 'materialization-capacity-inspection',
        });
        expect(JSON.stringify(log)).not.toMatch(
          /credential-canary|package-path|received|secret-error-name/
        );
        return;
      }

      const turn = await createAssignedTurn(
        store,
        DEFAULT_WORKER_WORKSPACE_ID,
        DEFAULT_WORKER_THREAD_ID,
        'Capacity inspection'
      );
      const backend = new FakeWorkerGovernanceBackend();
      if (cause instanceof WorkerNativeProofValidationError && cause.diagnostic) {
        Object.assign(cause.diagnostic, {
          packageBytes: 'credential-canary /private/package-path',
        });
      }
      Object.assign(backend, {
        prepareHarnessContinuity: async () => 'absent' as const,
        inspectMaterializationCapacity: () => {
          throw cause;
        },
      });
      const executor = new WorkerGovernanceTurnExecutor({
        now: () => new Date().toISOString(),
        backend,
        coreDb,
        readNanoHostEnvironment: (
          await admitTestNativeEnvironmentForRoot(coreDb, createTestAgentSetup().manifest)
        ).value.owner.readSnapshot,
      });
      const appLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      onTestFinished(() => appLog.mockRestore());

      const input: PrepareLaunchForTurnInput = {
        agentSetup: createTestAgentSetup(),
        freshLaunchId: testEntityId('launch', 'as_capacity_cause'),
        requestId: 'request_capacity_cause',
        turn,
        turnInput: 'Capacity inspection',
        workspaceCwd: null,
        workspaceRoots: [],
      };
      let refusal: unknown;
      try {
        await executor.prepareLaunchForTurn(store, input);
      } catch (error) {
        refusal = error;
      }
      expect(refusal).toMatchObject({ code: 'recovery_required', status: 409, cause });
      expect(Object.keys(refusal as Error)).not.toContain('cause');
      expect(JSON.stringify(refusal)).not.toContain('secret-error-name');
      expect((refusal as Error).message).toContain(
        'The worker backend materialization capacity cannot be safely inspected.'
      );
      expect((refusal as Error).message).toContain(
        scenario === 'native-proof'
          ? 'WorkerNativeProofValidationError'
          : scenario === 'retained-aep'
            ? 'AgentEnvironmentSnapshotReadError'
            : 'Error'
      );
      expect((refusal as Error).message).toContain(
        scenario === 'native-proof'
          ? 'package-binding-lineage/attachment-target'
          : 'materialization-capacity-inspection'
      );
      expect((refusal as Error).message).not.toMatch(
        /credential-canary|package-path|received|secret-error-name/
      );
      expect(backend.calls).toEqual([]);
      expect(store.getTurnLineage(turn)?.launchId).toBe(null);
      expect(appLog).toHaveBeenCalledTimes(1);
      const log = JSON.parse(appLog.mock.calls[0]![0] as string);
      expect(log).toEqual({
        event: 'worker.admission.capacity-inspection-failed',
        errorCode: 'recovery_required',
        requestId: input.requestId,
        workspaceId: workspaceIdForOwner(turn.owner),
        threadId: turn.threadId,
        agentId: input.agentSetup.manifest.id,
        launchId: input.freshLaunchId,
        ...(scenario === 'native-proof'
          ? {
              proofLaunchId: testEntityId('launch', 'as_original_proof'),
              packageSnapshotId: 'snapshot_original_proof',
              attemptId: 'attempt_00000000-0000-796a-82fb-183d3b0a7399',
              originPhysicalEpoch: 'hepoch_019af584-0000-7abc-8123-456789abcdef',
              attachmentPhysicalEpoch: 'hepoch_019af584-0001-7abc-8123-456789abcdef',
            }
          : {}),
        errorClass:
          scenario === 'native-proof'
            ? 'WorkerNativeProofValidationError'
            : scenario === 'retained-aep'
              ? 'AgentEnvironmentSnapshotReadError'
              : 'Error',
        ...(scenario === 'retained-aep'
          ? { causeMessage: 'The retained record could not be read.' }
          : {}),
        message:
          scenario === 'native-proof'
            ? 'Retained native-session proof disagrees with its original binding and package provenance.'
            : 'Worker backend materialization capacity inspection failed.',
        causeCode:
          scenario === 'native-proof'
            ? 'package-binding-lineage/attachment-target'
            : 'materialization-capacity-inspection',
        failedCheck:
          scenario === 'native-proof'
            ? 'package-binding-lineage/attachment-target'
            : 'materialization-capacity-inspection',
      });
      expect(JSON.stringify(log)).not.toMatch(
        /credential-canary|package-path|received|secret-error-name/
      );
    }
  );

  it('refuses unadvertised runtime provenance before backend effects with a deterministic error', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-provenance-admission-'));
    const coreDb = createTestCoreDb(dataRoot);
    ensureLocalUser(coreDb);
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeTestCoreDb(coreDb);
      rmSync(dataRoot, { recursive: true, force: true });
    });

    const store = await createDemoStore({ dataRoot });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: LOCAL_USER_ID,
      workspaceId: DEFAULT_WORKER_WORKSPACE_ID,
    });
    const turn = await createAssignedTurn(
      store,
      DEFAULT_WORKER_WORKSPACE_ID,
      DEFAULT_WORKER_THREAD_ID,
      'Require unsupported provenance'
    );
    const backend = new FakeWorkerGovernanceBackend();
    const validation = vi
      .spyOn(backend, 'validatePackage')
      .mockImplementation(async (...args: [AgentEnvironmentPackage]) => {
        const environmentPackage = args[0];
        return validateAgentEnvironmentPackageForBackend(environmentPackage, {
          capabilities: environmentPackage.backend.requiredCapabilities.filter(
            (capability) => capability !== 'worker.runtime-provenance.v1'
          ),
          dynamicCapabilities: [],
          kind: 'openshell',
        });
      });
    const executor = new WorkerGovernanceTurnExecutor({
      fileAdmission: new FileStorageAdmission(dataRoot, () => 0n),
      backend,
      coreDb,
      now: () => '2026-07-15T00:00:01.000Z',
      readNanoHostEnvironment: (
        await admitTestNativeEnvironmentForRoot(coreDb, createTestAgentSetup().manifest)
      ).value.owner.readSnapshot,
    });

    const execution = startWithExecutorAttempt(
      coreDb,
      executor,
      store,
      turn,
      testEntityId('launch', 'as_unsupported_provenance'),
      '2026-07-15T00:00:00.000Z',
      'Require unsupported provenance',
      {
        agentSetup: createTestAgentSetup({
          requiredCapabilities: ['trusted-worker-inference-relay', 'worker.runtime-provenance.v1'],
        }),
        triggerActor: turn.triggerActor,
        workspaceRoots: [],
      }
    );
    const failure = await execution.catch((error: unknown) => error);
    expect(validation).toHaveBeenCalledOnce();
    expect(backend.calls).toEqual([]);
    expect(failure).toBeInstanceOf(DeterministicAgentPreparationError);
    expect(failure).toMatchObject({
      message:
        'Backend openshell does not support required capability worker.runtime-provenance.v1.',
    });
    expect(store.getTurnLineage(turn)?.launchId).toBe(null);
  });

  it('binds the trusted provider selection into the materialized package', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-governance-admitted-'));
    const coreDb = createTestCoreDb(dataRoot);
    ensureLocalUser(coreDb);
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeTestCoreDb(coreDb);
      rmSync(dataRoot, { recursive: true, force: true });
    });

    const store = await createDemoStore({ dataRoot });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: LOCAL_USER_ID,
      workspaceId: DEFAULT_WORKER_WORKSPACE_ID,
    });
    const turn = await createAssignedTurn(
      store,
      DEFAULT_WORKER_WORKSPACE_ID,
      DEFAULT_WORKER_THREAD_ID,
      'Run trusted worker inference'
    );
    const backend = new FakeWorkerGovernanceBackend();
    const executor = await createAdmittedModeledWorkerExecutor(
      {
        now: () => new Date().toISOString(),
        fileAdmission: new FileStorageAdmission(dataRoot, () => 0n),
        coreDb,
        backend,
        createLaunchId: () => testEntityId('launch', 'as_governance_relay_1'),
        environmentBackend: { kind: 'openshell' },
      },
      true
    );

    await startWithExecutorAttempt(
      coreDb,
      executor,
      store,
      turn,
      testEntityId('launch', 'as_governance_relay_1'),
      new Date().toISOString(),
      'Run trusted worker inference',
      {
        agentSetup: createTestAgentSetup({
          requiredCapabilities: ['trusted-worker-inference-relay'],
        }),
        requestId: '00000000-0000-4000-8000-000000000214',
        triggerActor: turn.triggerActor,
        workspaceCwd: '/workspace/repo',
        workspaceRoots: [],
      }
    );

    expect(backend.lastPackage?.llm.routes).toEqual([
      expect.objectContaining({
        model: 'openai/gpt-5.2',
        providerInstanceId: 'openkit-gateway',
      }),
    ]);
    expect(backend.lastPackage).not.toHaveProperty('providers');
  });

  it('passes user-declared sandbox access into the resolved worker package', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-governance-sandbox-access-'));
    const coreDb = createTestCoreDb(dataRoot);
    ensureLocalUser(coreDb);
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeTestCoreDb(coreDb);
      rmSync(dataRoot, { recursive: true, force: true });
    });

    const store = await createDemoStore({ dataRoot });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: LOCAL_USER_ID,
      workspaceId: DEFAULT_WORKER_WORKSPACE_ID,
    });
    const turn = await createAssignedTurn(
      store,
      DEFAULT_WORKER_WORKSPACE_ID,
      DEFAULT_WORKER_THREAD_ID,
      'Run with sandbox access'
    );
    const backend = new FakeWorkerGovernanceBackend();
    const executor = await createAdmittedModeledWorkerExecutor(
      {
        fileAdmission: new FileStorageAdmission(dataRoot, () => 0n),
        backend,
        coreDb,
        createLaunchId: () => testEntityId('launch', 'as_sandbox_access_1'),
        environmentBackend: { kind: 'openshell' },
        now: () => '2026-06-16T00:00:00.000Z',
      },
      true
    );

    await startWithExecutorAttempt(
      coreDb,
      executor,
      store,
      turn,
      testEntityId('launch', 'as_sandbox_access_1'),
      '2026-06-15T23:59:59.000Z',
      'Run with sandbox access',
      {
        agentSetup: createTestAgentSetup({
          filesystem: [
            {
              access: 'read-write',
              id: 'tool_cache',
              purpose: 'Tool cache',
              targetPath: '/sandbox/.cache/tool',
            },
          ],
          network: [
            {
              host: 'registry.npmjs.org',
              id: 'npm_registry',
              port: 443,
              purpose: 'Install dependencies',
            },
          ],
        }),
        requestId: '00000000-0000-4000-8000-000000000204',
        triggerActor: turn.triggerActor,
        workspaceRoots: [],
      }
    );

    expect(backend.lastPackage?.policy.filesystem?.rules).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'tool_cache',
          workerPath: '/sandbox/.cache/tool',
        }),
      ])
    );
    expect(backend.lastPackage?.policy.network?.rules).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          host: 'registry.npmjs.org',
          id: 'npm_registry',
          port: 443,
        }),
      ])
    );
  }, 60_000);

  it('passes scheduler-owned lineage into backend materialization', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-governance-binding-'));
    const coreDb = createTestCoreDb(dataRoot);
    ensureLocalUser(coreDb);
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeTestCoreDb(coreDb);
      rmSync(dataRoot, { recursive: true, force: true });
    });

    const store = await createDemoStore({ dataRoot });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: LOCAL_USER_ID,
      workspaceId: DEFAULT_WORKER_WORKSPACE_ID,
    });
    const turn = await createAssignedTurn(
      store,
      DEFAULT_WORKER_WORKSPACE_ID,
      DEFAULT_WORKER_THREAD_ID,
      'Run with scheduler binding'
    );
    const launchId = testEntityId('launch', 'as_governance_binding_1');
    const sandboxBindingRef = 'lease-binding:executor_1';
    await recordExecutorAttempt(coreDb, {
      requestId: '00000000-0000-4000-8000-000000000214',
      launchId,
      packageSnapshotId: `aepsnap_${turn.id}_${launchId}`,
      sandboxBindingRef,
      threadId: turn.threadId,
      turnId: turn.id,
    });
    const backend = new FakeWorkerGovernanceBackend();
    const executor = await createAdmittedModeledWorkerExecutor(
      {
        fileAdmission: new FileStorageAdmission(dataRoot, () => 0n),
        backend,
        coreDb,
        createLaunchId: () => testEntityId('launch', 'as_unexpected_random_1'),
        environmentBackend: { kind: 'openshell' },
        now: () => '2026-07-15T00:00:03.000Z',
      },
      true
    );

    await executor.startTurn(store, turn.id, 'Run with scheduler binding', {
      attemptId: testEntityId('attempt', `lease_${turn.id}`),
      launchId,
      agentSetup: createTestAgentSetup(),
      requestId: '00000000-0000-4000-8000-000000000214',
      sandboxBindingRef,
      triggerActor: turn.triggerActor,
      workspaceRoots: [],
    });

    expect(backend.lastContext?.sandboxBindingRef).toBe('lease-binding:executor_1');
    expect(backend.lastPackage?.scope.launchId).toBe(launchId);
    expect(backend.lastPackage?.snapshotId).toBe(`aepsnap_${turn.id}_${launchId}`);
    expect(store.getTurnLineage(turn)?.launchId).toBe(launchId);
  });

  it('writes a package-scoped backend anchor before incoming materialization effects and cleans it for zero-input turns', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-governance-anchor-order-'));
    const coreDb = createTestCoreDb(dataRoot);
    ensureLocalUser(coreDb);
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeTestCoreDb(coreDb);
      rmSync(dataRoot, { recursive: true, force: true });
    });

    const store = await createDemoStore({ dataRoot });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: LOCAL_USER_ID,
      workspaceId: DEFAULT_WORKER_WORKSPACE_ID,
    });
    const turn = await createAssignedTurn(
      store,
      DEFAULT_WORKER_WORKSPACE_ID,
      DEFAULT_WORKER_THREAD_ID,
      'Anchor before effect'
    );
    const launchId = testEntityId('launch', 'as_anchor_order_1');
    const packageSnapshotId = `aepsnap_${turn.id}_${launchId}`;
    const sandboxBindingRef = 'lease-binding:anchor-order';
    await recordExecutorAttempt(coreDb, {
      requestId: '00000000-0000-4000-8000-000000000250',
      launchId,
      packageSnapshotId,
      sandboxBindingRef,
      threadId: turn.threadId,
      turnId: turn.id,
    });
    const sandboxName = testEntityId('sbxi', launchId);
    const backend = new FakeWorkerGovernanceBackend({ sandboxName });
    const materialize = backend.materialize.bind(backend);
    const materializeSpy = vi.spyOn(backend, 'materialize').mockImplementation(async (...args) => {
      await args[1]?.beforeMaterialization?.();
      expect(
        await readAdmittedBackendSession(coreDb, testEntityId('attempt', `lease_${turn.id}`))
      ).toMatchObject({
        backendSessionId: sandboxName,
        packageSnapshotId,
        state: 'materializing',
      });
      return materialize(args[0], { ...args[1], beforeMaterialization: undefined });
    });
    onTestFinished(() => materializeSpy.mockRestore());

    const executor = await createAdmittedModeledWorkerExecutor(
      {
        fileAdmission: new FileStorageAdmission(dataRoot, () => 0n),
        backend,
        coreDb,
        createLaunchId: () => launchId,
        environmentBackend: { kind: 'openshell' },
        now: () => '2026-07-15T00:00:03.000Z',
      },
      true
    );

    await executor.startTurn(store, turn.id, 'Anchor before effect', {
      attemptId: testEntityId('attempt', `lease_${turn.id}`),
      launchId,
      agentSetup: createTestAgentSetup(),
      requestId: '00000000-0000-4000-8000-000000000250',
      sandboxBindingRef,
      triggerActor: turn.triggerActor,
      workspaceRoots: [],
    });

    expect(
      await readAdmittedBackendSession(coreDb, testEntityId('attempt', `lease_${turn.id}`))
    ).toMatchObject({
      state: 'cleaned',
    });
  });

  it('terminalizes forced snapshot preparation failure with fixed text before backend effects', async () => {
    const marker = 'ROW_SECRET_X9';
    const fixture = await createWorkerContextExecutorFixture('snapshot-preparation-failure');
    const workspaceId = workspaceIdForOwner(fixture.turn.owner);
    const readOriginalRun = (turn: typeof fixture.turn) =>
      readPublishedTurnRun(workspaceDbPath(fixture.coreDb.dataRoot, workspaceId), {
        workspaceId,
        threadId: turn.threadId,
        turnId: turn.id,
      });
    const client = getControlStoreWorkerClient();
    const journal = client.journal.bind(client);
    const recording = vi.spyOn(client, 'journal').mockImplementation((db, input) => {
      if (input.kind !== 'aep-snapshot-record') return journal(db, input);
      return journal(db, {
        ...input,
        environmentPackage: { ...input.environmentPackage, schemaVersion: marker } as never,
      });
    });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    onTestFinished(async () => {
      recording.mockRestore();
      logged.mockRestore();
      await shutdownControlStoreWorkerClient();
      await closeRetrievalServices();
      closeTestCoreDb(fixture.coreDb);
      rmSync(fixture.coreDb.dataRoot, { recursive: true, force: true });
    });

    expect(fixture.store.getTurnLineage(fixture.turn)?.launchId).toBeNull();
    expect(readOriginalRun(fixture.turn)).toBeNull();
    const backend = new FakeWorkerGovernanceBackend();
    const executor = new WorkerGovernanceTurnExecutor({
      fileAdmission: new FileStorageAdmission(fixture.coreDb.dataRoot, () => 0n),
      backend,
      coreDb: fixture.coreDb,
      createLaunchId: () => fixture.launchId,
      environmentBackend: { kind: 'openshell' },
      now: () => '2026-07-18T01:00:06.000Z',
      readNanoHostEnvironment: (
        await admitTestNativeEnvironmentForRoot(fixture.coreDb, createTestAgentSetup().manifest)
      ).value.owner.readSnapshot,
    });

    const caught = await executor
      .startTurn(fixture.store, fixture.turn.id, fixture.workerRequest, {
        attemptId: testEntityId('attempt', `lease_${fixture.turn.id}`),
        launchId: fixture.launchId,
        agentSetup: createTestAgentSetup(),
        requestId: fixture.requestId,
        sandboxBindingRef: fixture.sandboxBindingRef,
        triggerActor: fixture.turn.triggerActor,
        workspaceRoots: [],
      })
      .catch((error: unknown) => error);
    expect(
      recording.mock.calls.filter(([, input]) => input.kind === 'aep-snapshot-record')
    ).toHaveLength(1);
    expect((caught as Error).constructor.name, (caught as Error).message).toBe(
      'AgentEnvironmentSnapshotPreparationError'
    );
    expect(backend.calls).not.toContain('materialize');
    expect(backend.calls).not.toContain('submit');
    expect(backend.calls).toEqual([]);
    const turn = fixture.store.getTurnById(fixture.turn.id);
    expect(fixture.store.getTurnLineage(turn)?.launchId).toBeNull();
    expect(turn).toMatchObject({
      status: 'failed',
      error: {
        code: 'worker_governance_turn_failed',
        message: 'The agent environment snapshot could not be prepared.',
      },
    });
    expect(readOriginalRun(turn)).toBeNull();
    const proof = reportedLaunch(fixture.coreDb, turn.threadId);
    expect(proof).toBeNull();
    const terminal = fixture.store
      .getTurnEvents(fixture.turn.id)
      .find((event) => event.event === 'turn.completed');
    expect(terminal).toMatchObject({
      data: { type: 'turn-completed', stopReason: 'error', turn: { error: turn.error } },
    });
    for (const published of [turn, proof, terminal, logged.mock.calls]) {
      expect(JSON.stringify(published)).not.toContain(marker);
    }
  });
});
