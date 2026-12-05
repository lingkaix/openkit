import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StartTaskModeResponseSchema } from '@openkit/app-api-schemas';
import { describe, expect, it, vi } from 'vitest';
import { bindBootNanoHostAttemptRecovery } from '../bootstrap/nanohost-recovery.js';
import {
  createInMemoryRuntimeConfigSnapshot,
  createRuntimeConfigManager,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import { SimulatedTurnExecutor } from '../lib/simulator.js';
import { ProviderRegistry } from '../providers/registry.js';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import * as storage from '../storage/db.js';
import { openCoreDb, openWorkspaceDb } from '../storage/db.js';
import { applyMigrations, applyScopedMigrations } from '../storage/migrate.js';
import { resolveAdmittedNanoHostWorkerBinding } from '../storage/nanohost-worker-binding.js';
import {
  mutateAdmittedTestNanoHost,
  openAdmittedTestNanoHost,
  readAdmittedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import {
  createTestAgentSetup,
  createTestGatewayConfig,
  recordTestAgentEnvironmentPackage,
} from '../test-support/agent-environment.js';
import { createAppWithLocalIdentity } from '../test-support/app.js';
import { createDemoStore, DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { recordTestExecutionAttempt } from '../test-support/execution-attempt.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import {
  postTestNativeWorkerHeartbeat,
  readTestNanoHostWorkerLease,
  removeTestNativeWorkerAnchor,
  submitTestNanoHostWorkerLease,
} from '../test-support/nanohost-worker-lease.js';
import {
  admitTestNativeEnvironmentForRoot,
  recordTestNativeRuntimeTarget,
} from '../test-support/native-environment.js';
import { createNativeTaskAdmissionFixture } from '../test-support/native-task-admission.js';
import { operationRequest } from '../test-support/operation-request.js';
import { schedulerFixtureInput } from '../test-support/scheduler-admissions.js';
import { recordWorkspaceOwnerMembership } from '../workspace-membership.js';
import {
  listSchedulerExecutionAttemptsForTurn,
  recordSchedulerExecutionOperation,
  requireSchedulerExecutionAttempt,
} from './execution-attempt-records.js';
import {
  classifyNanoHostAttemptsAfterRestart,
  runNanoHostAttemptRecoveryMaintenance,
} from './nanohost-attempt-recovery.js';
import { nanoHostBackendSessionId } from './nanohost-effect-identity.js';
import * as productTurnStart from './product-turn-start.js';
import { startSchedulerAttemptMaintenanceService } from './scheduler-attempt-maintenance-service.js';
import {
  runSchedulerRecoveryMaintenance,
  runSchedulerRestartRecovery,
} from './scheduler-restart-recovery.js';
import {
  getWorkerBackendSession,
  recordWorkerBackendSessionMaterializing,
} from './worker-backend-sessions.js';

/** Derives the retained identity of one modeled NanoHost Sandbox attempt. */
function recoveryBackendSessionId(agentSessionId: string, packageSnapshotId: string) {
  return nanoHostBackendSessionId(testEntityId('sbxi', agentSessionId), packageSnapshotId);
}

/** Creates real authorized attempts; it supplies no backend acceptance or cleanup proof. */
async function fixture() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-native-watch-'));
  const coreDb = openCoreDb(dataRoot);
  applyMigrations(coreDb);
  ensureLocalUser(coreDb);
  const store = await createDemoStore({ dataRoot });
  recordWorkspaceOwnerMembership({
    coreDb,
    workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
  });
  const { value: native } = await openAdmittedTestNanoHost(coreDb);
  const executionBackend = new SimulatedTurnExecutor({ coreDb });
  const cleanupBackendSession = vi.fn(async () => {
    throw new Error('exact physical cleanup fault');
  });
  const projectRecoveredTurn = vi.fn(async () => ({ status: 'interrupted' as const }));
  const recovery = {
    executionBackend,
    cleanupBackendSession,
    projectRecoveredTurn,
    reconcileExecutions: async () => {},
    prepareBackendCleanup: vi.fn(() => false),
    restoreBackendSession: vi.fn(async () => {}),
    reconcileAcceptedFinalStatus: vi.fn(async () => {}),
  };
  const seed = async (
    suffix: string,
    submitted = true,
    anchored = false,
    useAdmittedContract = false,
    workspaceId = 'ws_00000000-0000-7000-8000-000000000001'
  ) => {
    const entry = createSchedulerAdmissionEntry(coreDb, {
      backendId: 'nanohost',
      triggerActor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
      queueEntryId: `queue_${suffix}`,
      requestId: `request_${suffix}`,
      workspaceId,
      threadId: testEntityId('th', `thread_${suffix}`),
      turnId: testEntityId('tu', `turn_${suffix}`),
      inputRef: schedulerFixtureInput(
        workspaceId,
        testEntityId('tu', `turn_${suffix}`),
        `Run ${suffix}`
      ),
      requestedAgentId: 'agent_codex_host',
      now: () => '2026-07-05T00:00:01.000Z',
    });
    const attemptId = testEntityId('attempt', `lease_${suffix}`);
    const agentSessionId = testEntityId('as', `as_${suffix}`);
    const inputRef = `aepsnap_${entry.turnId}_${agentSessionId}`;
    const bindingRef = `lease-binding:${attemptId}`;
    const lineage = {
      agentSessionId,
      packageSnapshotId: inputRef,
      workspaceId: entry.workspaceId,
      threadId: entry.threadId,
      turnId: entry.turnId,
      requestId: entry.requestId,
    };
    if (anchored) {
      // AEP 293 and Scheduler 86 require the original immutable package before physical recovery.
      // This zero-input session has no Workspace materialization or handle to hand off.
      const workspaceDb = openWorkspaceDb(dataRoot, entry.workspaceId);
      try {
        applyScopedMigrations(workspaceDb);
        const pkg = await recordTestAgentEnvironmentPackage(workspaceDb, {
          coreDb,
          suffix,
          triggerActor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
          workspaceInputIds: [],
        });
        expect(pkg.snapshotId).toBe(inputRef);
      } finally {
        workspaceDb.sqlite.close();
      }
    }
    if (useAdmittedContract) {
      const original = submitTestNanoHostWorkerLease(
        coreDb,
        entry,
        bindingRef,
        {
          agentSessionId,
          packageSnapshotId: inputRef,
          workerControlTokenHash: 'a'.repeat(64),
          workerInferenceTokenHash: 'b'.repeat(64),
          workerCapabilityTokenHash: 'c'.repeat(64),
        },
        { attemptId, observedAt: '2026-07-05T00:00:02.000Z' }
      );
      if (anchored)
        mutateAdmittedTestNanoHost(coreDb, (sqlite) => {
          sqlite
            .prepare(
              'UPDATE worker_backend_sessions SET backend_lineage_json = ?, backend_session_id = ? WHERE attempt_id = ?'
            )
            .run(
              JSON.stringify({ imageRef: 'openkit/worker-codex:dev' }),
              recoveryBackendSessionId(agentSessionId, inputRef),
              original.attemptId
            );
        });
      return { attemptId, sandboxBindingRef: bindingRef, lineage };
    }
    recordTestExecutionAttempt(coreDb, {
      entry,
      attemptId,
      agentSessionId,
      inputRef,
      bindingRef,
      sessionCompatibilityKey: 'c'.repeat(64),
      now: () => '2026-07-05T00:00:02.000Z',
    });
    if (anchored) {
      const target = await recordTestNativeRuntimeTarget(coreDb, 'runtime-target-test');
      await recordWorkerBackendSessionMaterializing(coreDb, {
        backendLineage: { imageRef: 'openkit/worker-codex:dev', kind: 'reference' },
        backendVersion: '0.0.99',
        identity: {
          agentSessionId,
          backendKind: 'openshell',
          backendSessionId: recoveryBackendSessionId(agentSessionId, inputRef),
          deploymentId: target.deploymentId,
          packageSnapshotId: inputRef,
          runtimeTargetId: target.targetId,
          stagingDirectoryRef: `server/runtime/worker-backend-sessions/${inputRef}`,
          transientProviderInstanceId: null,
        },
        lineage: { workspaceId: entry.workspaceId, threadId: entry.threadId, turnId: entry.turnId },
        sandboxBindingRef: bindingRef,
        now: () => '2026-07-05T00:00:03.000Z',
      });
    }
    if (submitted) {
      recordSchedulerExecutionOperation(coreDb, {
        attemptId,
        operationId: `original:${suffix}`,
        submission: true,
        now: () => '2026-07-05T00:00:02.000Z',
      });
    }
    return {
      attemptId,
      sandboxBindingRef: bindingRef,
      lineage: {
        agentSessionId,
        packageSnapshotId: inputRef,
        workspaceId: entry.workspaceId,
        threadId: entry.threadId,
        turnId: entry.turnId,
      },
    };
  };
  const admittedPhysicalFault = (now: () => string) => ({
    ...recovery,
    now,
    firstClaimedCleanupOperation: () => 'sandbox.delete' as const,
    admittedNanoHostRecovery: {
      state: 'ready' as const,
      value: bindBootNanoHostAttemptRecovery(
        native.owner,
        {
          coreDb,
          reconcileAcceptedFinalStatus: recovery.reconcileAcceptedFinalStatus,
        },
        {
          isTurnExecutionActive: () => false,
          cleanupClaimedBackendSession: async (identity, carriage) => {
            carriage.assertCurrent();
            await cleanupBackendSession(identity);
            throw new Error('Recovery fixture requires the injected physical cleanup fault.');
          },
          restoreClaimedCleanupResult: async () => {},
          inspectIdleCleanup: async () => null,
          commitPhysicalTransition: (input, authorize) =>
            native.owner.classifyRecovery(input, authorize ? { authorize } : undefined),
          commitOrphanAudit: native.owner.commitOrphanAudit,
          commitOrphanRetirement: (input, audit) =>
            native.owner.classifyRecovery({ ...input, audit }),
        }
      ),
    },
  });
  return {
    coreDb,
    native,
    recovery,
    admittedPhysicalFault,
    seed,
    store,
    close: async () => {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
      rmSync(dataRoot, { recursive: true, force: true });
    },
  };
}

// Durable Scheduler D72 retires the generic lease watcher and its stale/released markers.
// D103 leaves heartbeat, startup and adoption with Native; D111 requires proof before exclusion ends.
describe('Native attempt liveness and recovery', () => {
  it('identifies real scheduler inspection failure without a native item and continues later stages', async () => {
    const f = await fixture();
    const binding = await f.seed('scheduler_diagnostic');
    const fault = new Error('/private/scheduler-canary secret-scheduler-canary');
    const inspect = vi.spyOn(f.recovery.executionBackend, 'inspect').mockRejectedValue(fault);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const native = vi.fn(() => runNanoHostAttemptRecoveryMaintenance(f.coreDb, f.recovery));
    const checkpoints = vi.fn(async () => 0);
    const service = startSchedulerAttemptMaintenanceService({
      intervalMs: 30_000,
      setInterval: () => 'fixture-timer',
      clearInterval: () => {},
      runRecoveryMaintenance: {
        scheduler: () =>
          runSchedulerRecoveryMaintenance(f.coreDb, {
            ...f.recovery,
            now: () => '2026-07-05T00:03:00.000Z',
          }),
        native,
        checkpoints,
      },
    });
    try {
      await expect(service.runOnce()).rejects.toMatchObject({
        errors: [expect.objectContaining({ errors: [fault] })],
      });
      expect(inspect).toHaveBeenCalledOnce();
      expect(
        readAdmittedTestNanoHost(f.coreDb, (sqlite) =>
          getWorkerBackendSession({ sqlite }, binding.attemptId)
        )
      ).toBeNull();
      expect(native).toHaveBeenCalledOnce();
      expect(checkpoints).toHaveBeenCalledOnce();
      expect(warn.mock.calls.map(([line]) => JSON.parse(line))).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            body: 'Scheduler attempt recovery check failed.',
            attributes: {
              'openkit.error.code': 'scheduler.attempt_recovery_failed',
              'openkit.attempt.id': binding.attemptId,
              'openkit.workspace.id': binding.lineage.workspaceId,
              'openkit.thread.id': binding.lineage.threadId,
              'openkit.turn.id': binding.lineage.turnId,
              'openkit.agent.session.id': binding.lineage.agentSessionId,
            },
          }),
          expect.objectContaining({
            attributes: { 'openkit.error.code': 'scheduler.recovery_stage_failed' },
          }),
        ])
      );
      expect(JSON.stringify(warn.mock.calls)).not.toContain('secret-scheduler-canary');
      expect(JSON.stringify(warn.mock.calls)).not.toContain('/private/scheduler-canary');
    } finally {
      await service.stop();
      inspect.mockRestore();
      warn.mockRestore();
      await f.close();
    }
  });

  it.each(['native', 'checkpoints'] as const)(
    'identifies uncaught %s scan-boundary failure with private exceptions',
    async (boundary) => {
      const f = await fixture();
      const fault = new Error('/private/scan-canary secret-scan-canary');
      const recovery = {
        owner: f.native.owner,
        close: f.native.owner.closeRecovery,
        commit: f.native.owner.classifyRecovery,
        cleanup: async () => {
          throw new Error('The scan fault fixture must reach no physical cleanup.');
        },
        reconcileFinal: async () => {
          throw new Error('The scan fault fixture must reach no final reconciliation.');
        },
      };
      const scan =
        boundary === 'native'
          ? vi.spyOn(recovery.owner, 'read').mockImplementation(() => {
              throw fault;
            })
          : vi.spyOn(storage, 'listExistingWorkspaceDatabaseScopes').mockImplementation(() => {
              throw fault;
            });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const after = vi.fn(async () => {});
      const service = startSchedulerAttemptMaintenanceService({
        intervalMs: 30_000,
        setInterval: () => 'fixture-timer',
        clearInterval: () => {},
        runRecoveryMaintenance: {
          scheduler: async () => {},
          native: () =>
            runNanoHostAttemptRecoveryMaintenance(f.coreDb, {
              ...f.recovery,
              ...(boundary === 'native'
                ? { admittedNanoHostRecovery: { state: 'ready', value: recovery } }
                : {}),
            }),
          checkpoints:
            boundary === 'native'
              ? after
              : async () => storage.listExistingWorkspaceDatabaseScopes(f.coreDb.dataRoot),
        },
      });
      try {
        await expect(service.runOnce()).rejects.toMatchObject({ errors: [fault] });
        expect(scan).toHaveBeenCalledOnce();
        if (boundary === 'native') expect(after).toHaveBeenCalledOnce();
        expect(warn.mock.calls.map(([line]) => JSON.parse(line))).toContainEqual({
          severityText: 'WARN',
          body:
            boundary === 'native'
              ? 'Native recovery stage failed.'
              : 'Worker checkpoint classification stage failed.',
          attributes: {
            'openkit.error.code':
              boundary === 'native'
                ? 'scheduler.native_recovery_stage_failed'
                : 'scheduler.checkpoint_classification_stage_failed',
          },
        });
        expect(JSON.stringify(warn.mock.calls)).not.toContain('secret-scan-canary');
        expect(JSON.stringify(warn.mock.calls)).not.toContain('/private/scan-canary');
      } finally {
        await service.stop();
        scan.mockRestore();
        warn.mockRestore();
        await f.close();
      }
    }
  );

  it('logs each failed native recovery item with fixed safe diagnostics and exact product correlation: open', async () => {
    const f = await fixture();
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const canary = 'native-maintenance-secret-canary';
    const path = '/private/native-maintenance-path-canary';
    const faults = [new Error(`${path}: ${canary}`), new Error(`second ${canary}: ${path}`)];
    f.recovery.cleanupBackendSession
      .mockRejectedValueOnce(faults[0])
      .mockRejectedValueOnce(faults[1]);
    try {
      const secondWorkspace = await f.store.createWorkspace('Independent maintenance failure');
      recordWorkspaceOwnerMembership({
        coreDb: f.coreDb,
        workspaceId: secondWorkspace.id,
        ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      });
      const bindings = [
        await f.seed('safe_first', true, true, true),
        await f.seed('safe_second', true, true, true, secondWorkspace.id),
      ];
      const clock = () => '2026-07-05T00:26:00.000Z';
      const failure = await runNanoHostAttemptRecoveryMaintenance(
        f.coreDb,
        f.admittedPhysicalFault(clock)
      ).catch((error: AggregateError) => error);
      expect(failure).toMatchObject({
        message: 'Native attempt recovery failed.',
        errors: faults,
      });
      expect(f.recovery.cleanupBackendSession).toHaveBeenCalledTimes(2);
      expect(log.mock.calls).toEqual(
        bindings.map((binding) => [
          JSON.stringify({
            severityText: 'WARN',
            body: 'Native attempt cleanup or terminal handoff check failed.',
            attributes: {
              'openkit.error.code': 'scheduler.native_attempt_recovery_failed',
              'openkit.attempt.id': binding.attemptId,
              'openkit.workspace.id': binding.lineage.workspaceId,
              'openkit.thread.id': binding.lineage.threadId,
              'openkit.turn.id': binding.lineage.turnId,
              'openkit.agent.session.id': binding.lineage.agentSessionId,
            },
          }),
        ])
      );
      expect(JSON.stringify(log.mock.calls)).not.toContain(canary);
      expect(JSON.stringify(log.mock.calls)).not.toContain(path);
    } finally {
      log.mockRestore();
      await f.close();
    }
  });

  it('logs exact closed-retirement diagnostics when two genuine closed owners cannot be read', async () => {
    const f = await fixture();
    const setup = createTestAgentSetup({
      requiredCapabilities: ['trusted-worker-inference-relay'],
    });
    const snapshot = createInMemoryRuntimeConfigSnapshot({
      ...loadRuntimeConfig(f.coreDb.dataRoot),
      agentManifests: [setup.manifest],
      gatewayConfig: createTestGatewayConfig(),
      providerRegistry: new ProviderRegistry([
        {
          id: 'agent-openrouter',
          displayName: 'Closed census',
          kind: 'local',
          models: ['openai/gpt-5.2'],
        },
      ]),
    });
    const storage = await admitTestNativeEnvironmentForRoot(f.coreDb, setup.manifest);
    const native = await createNativeTaskAdmissionFixture(f.coreDb, f.store, {
      readRuntimeConfig: () => snapshot,
    });
    const app = createAppWithLocalIdentity({
      coreDb: f.coreDb,
      store: f.store,
      nanoHostStorage: storage,
      turnExecutor: native.executor,
      workerLifecycleRuntime: native.runtime,
      workerControlGateway: native.workerControlGateway,
      fileAdmission: native.fileAdmission,
      runtimeConfigManager: createRuntimeConfigManager({
        dataRoot: null,
        initialSnapshot: snapshot,
      }),
    });
    const ownedWork: ReturnType<typeof native.executionFor>[] = [];
    const admissions = vi.spyOn(productTurnStart, 'observeTurnAdmission');
    try {
      const attempts = [];
      for (const input of ['First closed owner', 'Second closed owner']) {
        const beforeAdmission = admissions.mock.results.length;
        const response = await app.request(
          ...operationRequest(
            'task.start',
            {
              workspaceId: DEMO_WORKSPACE_ID,
              threadId: DEMO_THREAD_ID,
            },
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ input, requestId: randomUUID() }),
            }
          )
        );
        expect(response.status).toBe(202);
        const { turn } = StartTaskModeResponseSchema.parse(await response.json());
        const work = native.executionFor(turn.id);
        ownedWork.push(work);
        await work.launched.promise;
        await native.waitForStartup(turn.id);
        work.completion.resolve();
        await work.execution;
        // The App still owns Task closeout after the Worker settles. Join it before injecting
        // Core read failures so the canaries belong only to the maintenance census.
        const admitted = admissions.mock.results.slice(beforeAdmission);
        expect(admitted).toHaveLength(1);
        const observed = admitted[0]!;
        if (observed.type !== 'return') throw new Error('Task has no original closeout owner.');
        expect((await observed.value.accepted).id).toBe(turn.id);
        await observed.value.closeout;
        const forTurn = listSchedulerExecutionAttemptsForTurn(f.coreDb, {
          turnId: turn.id,
          workspaceId: DEMO_WORKSPACE_ID,
          threadId: DEMO_THREAD_ID,
        });
        expect(forTurn).toHaveLength(1);
        const attempt = forTurn[0]!;
        expect(attempt).toMatchObject({ phase: 'closed', fenceRef: expect.any(String) });
        attempts.push(attempt);
      }
      const ordered = attempts.toSorted((a, b) => a.attemptId.localeCompare(b.attemptId));
      const retained = () =>
        readAdmittedTestNanoHost(f.coreDb, (sqlite) =>
          ordered.map(({ attemptId }) => getWorkerBackendSession({ sqlite }, attemptId))
        );
      const before = retained();
      expect(before.map((session) => session?.state)).toEqual(['cleaned', 'cleaned']);
      const canary = 'native-maintenance-secret-canary';
      const path = '/private/native-maintenance-path-canary';
      const faults = [new Error(`${path}: ${canary}`), new Error(`second ${canary}: ${path}`)];
      const atOwnerRead = new Map(ordered.map(({ attemptId }, i) => [attemptId, faults[i]!]));
      const actualPrepare = f.coreDb.sqlite.prepare.bind(f.coreDb.sqlite);
      // The admitted scan supplies the real closed Native rows; fault only their exact Core
      // lookups. Modern release has already cleaned both, so no later cleanup call is possible.
      const readFault = vi.spyOn(f.coreDb.sqlite, 'prepare').mockImplementation((sql) => {
        const statement = actualPrepare(sql);
        if (sql.endsWith('WHERE attempt.attempt_id = ?')) {
          const actualGet = statement.get.bind(statement);
          statement.get = (...args: unknown[]) => {
            const fault = atOwnerRead.get(String(args[0]));
            if (fault) throw fault;
            return actualGet(...args);
          };
        }
        return statement;
      });
      const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        await expect(
          runNanoHostAttemptRecoveryMaintenance(f.coreDb, {
            ...f.recovery,
            admittedNanoHostRecovery: {
              state: 'ready',
              value: bindBootNanoHostAttemptRecovery(storage.value.owner, {
                coreDb: f.coreDb,
                reconcileAcceptedFinalStatus: async () => {
                  throw new Error('This recovery fixture has no accepted final.');
                },
              }),
            },
          })
        ).rejects.toMatchObject({ message: 'Native attempt recovery failed.', errors: faults });
        expect(log.mock.calls).toEqual(
          ordered.map((attempt) => [
            JSON.stringify({
              severityText: 'WARN',
              body: 'Closed-attempt backend retirement check failed.',
              attributes: {
                'openkit.error.code': 'scheduler.native_orphan_backend_recovery_failed',
                'openkit.attempt.id': attempt.attemptId,
                'openkit.workspace.id': attempt.workspaceId,
                'openkit.thread.id': attempt.threadId,
                'openkit.turn.id': attempt.turnId,
                'openkit.agent.session.id': attempt.agentSessionId,
              },
            }),
          ])
        );
        expect(JSON.stringify(log.mock.calls)).not.toContain(canary);
        expect(JSON.stringify(log.mock.calls)).not.toContain(path);
      } finally {
        log.mockRestore();
        readFault.mockRestore();
      }
      expect(f.recovery.cleanupBackendSession).not.toHaveBeenCalled();
      expect(retained()).toEqual(before);
      expect(
        ordered.map(({ attemptId }) => requireSchedulerExecutionAttempt(f.coreDb, attemptId))
      ).toEqual(ordered);
    } finally {
      for (const work of ownedWork) work.completion.resolve();
      await Promise.allSettled([
        ...ownedWork.map((work) => work.execution),
        ...admissions.mock.results.flatMap((result) =>
          result.type === 'return' ? [result.value.closeout] : []
        ),
      ]);
      admissions.mockRestore();
      await native.restore();
      await f.close();
    }
  });

  it('classifies checkpoints in the same maintenance pass after a real native item failure', async () => {
    const f = await fixture();
    const checkpoints = vi.fn(async () => 0);
    const failures: unknown[] = [];
    await f.seed('independent_stage', true, true, true);
    const service = startSchedulerAttemptMaintenanceService({
      intervalMs: 30_000,
      setInterval: () => 'fixture-timer',
      clearInterval: () => {},
      onError: (error) => failures.push(error),
      runRecoveryMaintenance: {
        scheduler: async () => {},
        native: () =>
          runNanoHostAttemptRecoveryMaintenance(
            f.coreDb,
            f.admittedPhysicalFault(() => '2026-07-05T00:26:00.000Z')
          ),
        checkpoints,
      },
    });
    try {
      const failure = await service.runOnce().catch((error: AggregateError) => error);
      expect(f.recovery.cleanupBackendSession).toHaveBeenCalledOnce();
      expect(checkpoints).toHaveBeenCalledOnce();
      expect(failure).toMatchObject({
        message: 'Scheduler recovery maintenance failed.',
        errors: [expect.objectContaining({ message: 'Native attempt recovery failed.' })],
      });
      expect(failures).toEqual([failure]);
    } finally {
      await service.stop();
      await f.close();
    }
  });

  it('routes anchored startup timeouts to exact physical recovery without releasing exclusion', async () => {
    const f = await fixture();
    try {
      const binding = await f.seed('anchored_startup', true, true, true);
      const original = requireSchedulerExecutionAttempt(f.coreDb, binding.attemptId);
      await expect(
        runNanoHostAttemptRecoveryMaintenance(
          f.coreDb,
          f.admittedPhysicalFault(() => '2026-07-05T00:26:00.000Z')
        )
      ).rejects.toMatchObject({
        message: 'Native attempt recovery failed.',
        errors: [expect.objectContaining({ message: 'exact physical cleanup fault' })],
      });
      expect(f.recovery.cleanupBackendSession).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          agentSessionId: binding.lineage.agentSessionId,
          backendSessionId: recoveryBackendSessionId(
            binding.lineage.agentSessionId,
            binding.lineage.packageSnapshotId
          ),
          packageSnapshotId: binding.lineage.packageSnapshotId,
        })
      );
      expect(requireSchedulerExecutionAttempt(f.coreDb, binding.attemptId)).toMatchObject({
        phase: 'closing',
        terminalCause: 'native-liveness-expired',
        fenceRef: null,
        operationId: original.operationId,
      });
      expect(
        readAdmittedTestNanoHost(f.coreDb, (sqlite) =>
          getWorkerBackendSession({ sqlite }, binding.attemptId)
        )
      ).toMatchObject({
        state: 'cleanup-failed',
        physicalCleanedAt: null,
      });
      expect(f.recovery.projectRecoveredTurn).not.toHaveBeenCalled();
    } finally {
      await f.close();
    }
  });

  it('retains an awaiting reconnect attempt until its recovery deadline while refusing routes', async () => {
    const f = await fixture();
    try {
      const binding = await f.seed('awaiting_reconnect', true, true, true);
      const original = requireSchedulerExecutionAttempt(f.coreDb, binding.attemptId);
      const observedAt = '2026-07-05T00:00:10.000Z';
      const heartbeat = { ...binding, tokenHash: 'a'.repeat(64), observedAt };
      await postTestNativeWorkerHeartbeat(f.native.owner, {
        ...heartbeat,
        sequence: 0,
        processKeyHash: 'a'.repeat(43),
      });
      await postTestNativeWorkerHeartbeat(f.native.owner, { ...heartbeat, sequence: 1 });
      const recovery = {
        ...f.recovery,
        admittedNanoHostRecovery: {
          state: 'ready' as const,
          value: bindBootNanoHostAttemptRecovery(f.native.owner, {
            coreDb: f.coreDb,
            reconcileAcceptedFinalStatus: async () => {
              throw new Error('This recovery fixture has no accepted final.');
            },
          }),
        },
      };
      await expect(
        classifyNanoHostAttemptsAfterRestart(f.coreDb, {
          ...recovery,
          now: () => '2026-07-05T00:00:30.000Z',
        })
      ).resolves.toEqual({ failedAttemptIds: [] });
      const beforeExpiry = '2026-07-05T00:01:00.000Z';
      expect(readTestNanoHostWorkerLease(f.coreDb, binding.attemptId)).toMatchObject({
        recoveryState: 'awaiting-reconnect',
        recoveryDeadline: '2026-07-05T00:05:30.000Z',
      });
      await runNanoHostAttemptRecoveryMaintenance(f.coreDb, {
        ...recovery,
        now: () => beforeExpiry,
      });
      expect(f.recovery.cleanupBackendSession).not.toHaveBeenCalled();
      expect(requireSchedulerExecutionAttempt(f.coreDb, binding.attemptId)).toMatchObject({
        phase: 'open',
        fenceRef: null,
        operationId: original.operationId,
      });
      expect(
        readAdmittedTestNanoHost(f.coreDb, (sqlite) =>
          resolveAdmittedNanoHostWorkerBinding(f.coreDb, sqlite, binding, beforeExpiry)
        )
      ).toEqual({ status: 'rejected', reason: 'reconnect-required' });
    } finally {
      await f.close();
    }
  });
});

describe('admitted NanoHost watch replacements', () => {
  it('R20 keeps a pre-heartbeat attempt live until its startup deadline', async () => {
    const f = await fixture();
    try {
      const binding = await f.seed('materializing', true, true, true);
      const observedAt = '2026-07-05T00:00:40.000Z';
      await runNanoHostAttemptRecoveryMaintenance(f.coreDb, {
        ...f.recovery,
        now: () => observedAt,
      });
      expect(f.recovery.cleanupBackendSession).not.toHaveBeenCalled();
      expect(readTestNanoHostWorkerLease(f.coreDb, binding.attemptId)).toMatchObject({
        phase: 'open',
        startupDeadline: '2026-07-05T00:25:02.000Z',
      });
      expect(
        readAdmittedTestNanoHost(f.coreDb, (sqlite) =>
          resolveAdmittedNanoHostWorkerBinding(f.coreDb, sqlite, binding, observedAt)
        )
      ).toMatchObject({ status: 'accepted' });
      const heartbeat = { ...binding, tokenHash: 'a'.repeat(64), observedAt };
      await postTestNativeWorkerHeartbeat(f.native.owner, {
        ...heartbeat,
        sequence: 0,
        processKeyHash: 'a'.repeat(43),
      });
      await postTestNativeWorkerHeartbeat(f.native.owner, { ...heartbeat, sequence: 1 });
      expect(readTestNanoHostWorkerLease(f.coreDb, binding.attemptId)).toMatchObject({
        lastAcceptedHeartbeatAt: observedAt,
        phase: 'open',
        lastWorkerSequence: 1,
      });
    } finally {
      await f.close();
    }
  });

  it('R21 closes proven pre-effect startup work while expired submitted heartbeat authority retains exclusion', async () => {
    const f = await fixture();
    try {
      const startup = await f.seed('startup', false);
      const heartbeat = await f.seed('heartbeat', true, false, true);
      const input = {
        ...heartbeat,
        tokenHash: 'a'.repeat(64),
        observedAt: '2026-07-05T00:00:10.000Z',
      };
      const original = requireSchedulerExecutionAttempt(f.coreDb, heartbeat.attemptId);
      await postTestNativeWorkerHeartbeat(f.native.owner, {
        ...input,
        sequence: 0,
        processKeyHash: 'a'.repeat(43),
      });
      await postTestNativeWorkerHeartbeat(f.native.owner, { ...input, sequence: 1 });
      const observedAt = '2026-07-05T00:26:00.000Z';
      expect(
        readAdmittedTestNanoHost(f.coreDb, (sqlite) =>
          resolveAdmittedNanoHostWorkerBinding(f.coreDb, sqlite, heartbeat, observedAt)
        )
      ).toEqual({ status: 'rejected', reason: 'attempt-not-live' });
      removeTestNativeWorkerAnchor(f.coreDb, heartbeat.attemptId);
      const result = await runSchedulerRestartRecovery(f.coreDb, {
        ...f.recovery,
        now: () => observedAt,
      });
      expect(result.preparationFailedAttemptIds).toEqual([startup.attemptId]);
      expect(result.failedAttemptIds).toEqual([]);
      await runNanoHostAttemptRecoveryMaintenance(f.coreDb, {
        ...f.recovery,
        now: () => observedAt,
      });
      expect(requireSchedulerExecutionAttempt(f.coreDb, startup.attemptId)).toMatchObject({
        phase: 'closed',
        disposition: 'not_accepted',
        operationId: null,
        terminalCause: 'restart-before-effects',
      });
      expect(requireSchedulerExecutionAttempt(f.coreDb, heartbeat.attemptId)).toMatchObject({
        phase: 'open',
        disposition: 'unknown',
        operationId: original.operationId,
        fenceRef: null,
      });
      expect(f.recovery.cleanupBackendSession).not.toHaveBeenCalled();
      expect(
        readAdmittedTestNanoHost(f.coreDb, (sqlite) =>
          resolveAdmittedNanoHostWorkerBinding(f.coreDb, sqlite, heartbeat, observedAt)
        )
      ).toEqual({ status: 'rejected', reason: 'binding-not-found' });
    } finally {
      await f.close();
    }
  });
});
