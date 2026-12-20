import { rmSync } from 'node:fs';
import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { FsStore } from '../lib/store.js';
import * as snapshotLedger from '../runtime/aep-snapshot-ledger.js';
import { sessionCompatibilityKeyFromPackage } from '../runtime/aep-snapshot-ledger.js';
import { resolveAgentEnvironmentPackage } from '../runtime/agent-environment.js';
import * as attempts from '../runtime/execution-attempt-records.js';
import { createSchedulerExecutionAttempt as createSchedulerExecutionAttemptAsync } from '../runtime/execution-attempts.js';
import { admitCoreScheduler } from '../runtime/scheduler-admission-operations.js';
import { stageSchedulerStartInput } from '../runtime/scheduler-input-staging.js';
import {
  type WorkerGovernanceBackend,
  WorkerGovernanceTurnExecutor,
} from '../runtime/worker-governance-turn-executor.js';
import { workerStorageDefaultWorkSlotRef } from '../runtime/worker-storage-binding-records.js';
import {
  openAdmittedTestNanoHost,
  readAdmittedResidentWorker,
} from '../test-support/admitted-nanohost.js';
import { createTestAgentSetup } from '../test-support/agent-environment.js';
import { createDemoStore, DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { queueTestPreparedHarnessOperation } from '../test-support/execution-attempt.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { createNativeFactoryCoreDb } from '../test-support/native-factory-admission.js';
import { stageTestResidentWorker } from '../test-support/poll-worker.js';
import { closeTestCoreDb } from '../test-support/store.js';
import { admitTestThreadRun } from '../test-support/thread-session-report.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { FileStorageAdmission } from './artifacts/file-admission.js';
import { shutdownControlStoreWorkerClient } from './control-store-worker-client.js';
import { type CoreDb, openWorkspaceDb } from './db.js';

const createdRoots: string[] = [];

afterAll(() => {
  for (const root of createdRoots) {
    rmSync(root, { force: true, recursive: true });
  }
});

function createPreviewBackend(
  overrides: Partial<WorkerGovernanceBackend>
): WorkerGovernanceBackend {
  const backend: WorkerGovernanceBackend = {
    id: 'nanohost',
    describeCapabilities: async () => ({
      capabilities: ['container', 'transcript-sink', 'worker-control'],
      dynamicCapabilities: [],
      kind: 'openshell',
      version: '0.0.63',
    }),
    validatePackage: async () => [],
    planSession: (pkg) => ({
      launchId: pkg.scope.launchId,
      backendKind: 'openshell',
      backendSessionId: testEntityId('sbxi', pkg.scope.launchId),
      deploymentId: 'deployment_fake_executor',
      packageSnapshotId: pkg.snapshotId,
      runtimeTargetId: 'runtime-target-test',
      stagingDirectoryRef: `server/runtime/worker-backend-sessions/${pkg.snapshotId}`,
      transientProviderInstanceId: null,
    }),
    materialize: async (pkg, context) => {
      await context?.beforeMaterialization?.();
      return {
        retainedStorage: {
          attachmentGeneration: 1,
          storageRef: 'wst_00000000-0000-7ac8-9f6c-13552db6aa87',
          workSlotRef: workerStorageDefaultWorkSlotRef(pkg.scope.workspaceId, pkg.scope.threadId),
        },
        backendKind: 'openshell' as const,
        command: {
          argv: pkg.runtime.command.argv,
          workingDirectory: pkg.runtime.command.workingDirectory,
        },
        controlMode: pkg.control.mode,
        packageId: pkg.packageId,
        packageSnapshotId: pkg.snapshotId,
        requiredCapabilities: pkg.backend.requiredCapabilities,
        sandbox: {
          name: backend.planSession(pkg).backendSessionId,
          source: 'openkit/worker-codex:dev',
          state: 'created' as const,
        },
        workspaceInputs: [],
      };
    },
    prepareLaunch: async () => {},
    submit: async (input) => ({
      ...input,
      disposition: 'accepted' as const,
      execution: 'pending' as const,
      fenceRef: null,
      outcomeRef: null,
    }),
    inspect: async (input) => ({
      ...input,
      disposition: 'accepted' as const,
      execution: 'terminal' as const,
      fenceRef: null,
      outcomeRef: null,
    }),
    cancel: async (input) => ({
      ...input,
      disposition: 'accepted' as const,
      execution: 'unknown' as const,
      fenceRef: null,
      outcomeRef: null,
    }),
    collectEvidence: async () => [],
    collectTranscript: async () => ({ itemsJsonl: '' }),
    collectWorkspaceChanges: async () => [],
    release: async (input) => {
      const { proof: _proof, ...correlation } = input;
      return {
        ...correlation,
        state: 'released' as const,
        fenceRef: `fixture-fence:${input.attemptId}`,
      };
    },
    cleanupSession: async () => {},
    ...overrides,
  };
  return backend;
}

async function recordPriorRun(
  coreDb: CoreDb,
  store: FsStore,
  ownerUserId: string,
  workspaceId: string,
  threadId: string,
  launchId: string,
  options: { digest?: false } = {}
) {
  const actor = { kind: 'user' as const, id: ownerUserId };
  const turnInput = 'Earlier native conversation';
  const turn = await store.createTurn(workspaceId, threadId, turnInput, actor, null, {
    agentId: 'agent_codex_host',
    executorKind: 'worker',
    status: 'pending',
  });
  const environmentPackage: AgentEnvironmentPackage = await resolveAgentEnvironmentPackage({
    coreDb,
    captureCoverage: { scope: 'server', value: 'off' },
    agentSetup: createTestAgentSetup(),
    launchId,
    backend: { kind: 'openshell' },
    createdAt: turn.startedAt!,
    triggerActor: actor,
    turn,
    turnInput,
    workspaceCwd: null,
    workspaceRoots: [],
  });
  const db = openWorkspaceDb(coreDb.dataRoot, workspaceId);
  try {
    await snapshotLedger.recordAgentEnvironmentPackageSnapshot(db, {
      environmentPackage,
      createdAt: turn.startedAt!,
    });
    const retainedStorage = {
      storageRef: 'wst_00000000-0000-7ac8-9f6c-13552db6aa87',
      workSlotRef: workerStorageDefaultWorkSlotRef(workspaceId, threadId),
      attachmentGeneration: 1,
    };
    if (options.digest !== false) {
      const run = admitTestThreadRun(db, threadId, turn.id, launchId, {
        harnessKind: 'codex',
        attemptId: testEntityId('attempt', turn.id),
        environmentPackageSnapshotId: environmentPackage.snapshotId,
        retainedStorage,
      });
      run.finish();
    }
    return {
      workspaceId,
      threadId,
      turnId: turn.id,
      launchId,
      environmentPackage,
      retainedStorage,
    };
  } finally {
    db.sqlite.close();
  }
}

describe('worker released participant preview and revalidation before replacement', () => {
  it.each([
    'reuse',
    'preview failure',
    'replacement-required',
    'sandbox-replacement-required',
    'refused close',
    'surviving handle',
    'occupied',
    'wrong launch',
    'foreign Thread',
    'absent',
    'missing attachment',
  ] as const)(
    'previews and revalidates the released participant before replacement: %s',
    async (scenario) => {
      const coreDb = await createNativeFactoryCoreDb(
        `openkit-participant-preview-${scenario.replace(/\s+/g, '-')}-`
      );
      createdRoots.push(coreDb.dataRoot);
      const workspaceId = DEMO_WORKSPACE_ID;
      const threadId = DEMO_THREAD_ID;
      const ownerUserId = ensureLocalUser(coreDb);
      await createDemoStore({ dataRoot: coreDb.dataRoot });
      await shutdownControlStoreWorkerClient();
      recordWorkspaceOwnerMembership({ coreDb, ownerUserId, workspaceId });
      await shutdownControlStoreWorkerClient();
      const store = new FsStore({ dataRoot: coreDb.dataRoot });
      const storage = await openAdmittedTestNanoHost(coreDb);

      try {
        const launchId = testEntityId('launch', 'predecessor');
        const prior = await recordPriorRun(
          coreDb,
          store,
          ownerUserId,
          workspaceId,
          threadId,
          launchId,
          scenario === 'reuse' ? { digest: false } : {}
        );
        const currentKey = sessionCompatibilityKeyFromPackage(prior.environmentPackage);
        const freshId = testEntityId('launch', 'successor');
        const current = () => readAdmittedResidentWorker(coreDb, { workspaceId, threadId });
        if (scenario !== 'absent') {
          await stageTestResidentWorker(coreDb, {
            workspaceId,
            threadId,
            principalId: ownerUserId,
            agentId: 'agent_codex_host',
            launchId,
            turnId: prior.turnId,
            packageSnapshotId: prior.environmentPackage.snapshotId,
            occupied: scenario === 'occupied',
            attachStorage: scenario !== 'missing attachment',
            closeAttempt: scenario !== 'occupied',
          });
        }
        const reuseDigest = 'a'.repeat(64);
        let reuseRunHandle: ReturnType<typeof admitTestThreadRun> | undefined;
        if (scenario === 'reuse') {
          const stagedStorage = (await current())!.retainedStorage!;
          const wsDb = openWorkspaceDb(coreDb.dataRoot, workspaceId);
          try {
            reuseRunHandle = admitTestThreadRun(wsDb, threadId, prior.turnId, launchId, {
              harnessKind: 'codex',
              attemptId: testEntityId('attempt', prior.turnId),
              environmentPackageSnapshotId: prior.environmentPackage.snapshotId,
              retainedStorage: stagedStorage,
            });
            reuseRunHandle.finish();
          } finally {
            wsDb.sqlite.close();
          }
        }

        const activeThread =
          scenario === 'foreign Thread'
            ? (await store.createThread(workspaceId, 'Independent work')).id
            : threadId;
        const turnInput = 'Continue Worker';
        const turn = await store.createTurn(
          workspaceId,
          activeThread,
          turnInput,
          { kind: 'user', id: ownerUserId },
          null,
          { agentId: 'agent_codex_host', executorKind: 'worker', status: 'pending' }
        );
        const preparation = {
          agentSetup: createTestAgentSetup(),
          freshLaunchId: freshId,
          requestId: 'req-commit-replacement',
          turn,
          turnInput,
          workspaceCwd: null,
          workspaceRoots: [],
        };
        const before = store.listThreadTurns(workspaceId, threadId);
        const actions: string[] = [];
        let visible = scenario !== 'absent';
        const inspect = vi.fn(
          async (
            input: Parameters<NonNullable<WorkerGovernanceBackend['prepareHarnessContinuity']>>[0]
          ) => {
            if (input.launchId === freshId) return 'absent' as const;
            expect(input.launchId).toBe(launchId);
            if (input.reuseAllowed) {
              actions.push(input.environmentPackage ? 'inspect' : 'proof');
              if (scenario === 'reuse' && !input.environmentPackage) {
                // Earn the surviving T1 session report and handle digest through real Harness inspect + owner callback.
                const now = new Date().toISOString();
                const harness = storage.value.owner.harnessTurnLifecycle;
                const harnessInstanceId = `harness:${prior.turnId}`;
                const handleId = `handle:${prior.turnId}`;
                const sandboxIntegrationBindingRef = `integration:${prior.turnId}`;
                await queueTestPreparedHarnessOperation(
                  coreDb,
                  {
                    body: { harnessHandleId: handleId, launchId },
                    harnessInstanceId,
                    operation: 'session.inspect',
                    operationId: `inspect-reuse:${prior.turnId}`,
                    timestamp: now,
                  },
                  harness
                );
                const command = await harness.dispatch({ sandboxIntegrationBindingRef });
                if (!command) throw new Error('Expected session.inspect command for reuse proof.');
                await harness.settle({
                  sandboxIntegrationBindingRef,
                  timestamp: now,
                  result: {
                    schemaVersion: 2,
                    harnessInstanceId,
                    operationId: command.operationId,
                    sequence: command.sequence,
                    disposition: 'succeeded',
                    body: {
                      state: 'open',
                      childState: 'absent',
                      cleanupState: 'clean',
                      nativeHandleState: 'ready',
                      nativeHandleDigest: reuseDigest,
                    },
                  },
                });
                reuseRunHandle!.report(reuseDigest);
              }
              if (scenario === 'reuse' || scenario === 'missing attachment')
                return 'reusable' as const;
              return scenario === 'sandbox-replacement-required'
                ? ('sandbox-replacement-required' as const)
                : ('replacement-required' as const);
            }
            actions.push('retire');
            if (scenario === 'refused close') return 'replacement-required' as const;
            if (scenario !== 'surviving handle') visible = false;
            return 'closed' as const;
          }
        );
        const backend = createPreviewBackend({
          prepareHarnessContinuity: inspect,
          readThreadHandleLaunch: async (scope: { threadId: string }) =>
            visible && scope.threadId === threadId
              ? { launchId: scenario === 'wrong launch' ? freshId : launchId }
              : null,
        });
        const executor = new WorkerGovernanceTurnExecutor({
          coreDb,
          backend,
          fileAdmission: new FileStorageAdmission(coreDb.dataRoot, () => 0n),
          readNanoHostEnvironment: storage.value.owner.readSnapshot,
          now: () => new Date().toISOString(),
        });
        const freshKey = `sha256:${'a'.repeat(64)}`;
        Object.assign(executor, {
          previewSessionCompatibilityKey: (id: string) => {
            if (id === launchId) return currentKey;
            actions.push('fresh-preview');
            if (scenario === 'preview failure') throw new Error('Fresh target preview failed.');
            return freshKey;
          },
        });

        await withWorkerWorkspaceMembership(
          coreDb,
          { mode: 'workspace', workspaceId, memberUserIds: [ownerUserId] },
          async () => {
            const prepared = executor.prepareLaunchForTurn(store, preparation);
            if (scenario === 'occupied' || scenario === 'wrong launch') {
              await expect(prepared).rejects.toMatchObject({ code: 'recovery_required' });
              expect(inspect).not.toHaveBeenCalled();
            } else if (scenario === 'preview failure' || scenario === 'missing attachment') {
              await expect(prepared).rejects.toThrow(
                scenario === 'preview failure'
                  ? 'Fresh target preview failed.'
                  : 'no proven retained-storage attachment'
              );
              expect(actions).toEqual(
                scenario === 'preview failure'
                  ? ['proof', 'inspect', 'fresh-preview']
                  : ['proof', 'inspect']
              );
              expect(await current()).toMatchObject({
                id: launchId,
                state: 'claimed',
                occupiedTurnId: null,
              });
            } else {
              const result = await prepared;
              if (scenario === 'absent' || scenario === 'foreign Thread') {
                expect(result).toMatchObject({
                  launchId: freshId,
                  currentResident: null,
                  replacementRequired: false,
                });
                expect(actions).toEqual(['fresh-preview']);
              } else if (scenario === 'reuse') {
                expect(result).toMatchObject({
                  launchId,
                  currentResident: {
                    id: launchId,
                    runId: testEntityId('attempt', prior.turnId),
                    agentId: 'agent_codex_host',
                    state: 'claimed',
                    sessionCompatibilityKey: currentKey,
                  },
                  replacementRequired: false,
                  sessionCompatibilityKey: currentKey,
                });
                expect(actions).toEqual(['proof', 'inspect']);
              } else {
                expect(result).toMatchObject({
                  launchId: freshId,
                  replacementRequired: true,
                  sessionCompatibilityKey: freshKey,
                  currentResident: { id: launchId, state: 'claimed' },
                });
                expect(actions).toEqual(['proof', 'inspect', 'fresh-preview']);
                const attemptId = testEntityId('attempt', turn.id);
                const inputRef = await stageSchedulerStartInput(
                  coreDb.dataRoot,
                  { workspaceId, threadId: activeThread, turnId: turn.id },
                  preparation.requestId,
                  turnInput
                );
                const queued = await admitCoreScheduler(coreDb, {
                  mode: 'create',
                  entry: {
                    backendId: 'nanohost',
                    queueEntryId: `queue_${turn.id}`,
                    requestId: preparation.requestId,
                    requestedAgentId: preparation.agentSetup.manifest.id,
                    timestamp: new Date().toISOString(),
                    triggerActor: turn.triggerActor,
                    workspaceId,
                    threadId: activeThread,
                    turnId: turn.id,
                    inputRef,
                  },
                });
                if (queued.kind !== 'queue')
                  throw new Error('Expected commit replacement queue entry.');
                await createSchedulerExecutionAttemptAsync(coreDb, {
                  entry: queued.entry,
                  attemptId,
                  preparationInput: { turnInput },
                  now: () => new Date().toISOString(),
                });
                const commit = executor.commitPreparedLaunchForTurn(store, {
                  attemptId,
                  preparation,
                  prepared: result,
                });
                if (scenario === 'refused close' || scenario === 'surviving handle') {
                  await expect(commit).rejects.toThrow(
                    scenario === 'refused close'
                      ? 'did not retire predecessor'
                      : 'predecessor handle was not removed'
                  );
                  expect(visible).toBe(true);
                } else {
                  await commit;
                  expect(visible).toBe(false);
                  expect(
                    attempts.requireSchedulerExecutionAttempt(coreDb, attemptId).launchId
                  ).toBe(freshId);
                }
                expect(actions.slice(-2)).toEqual(['inspect', 'retire']);
              }
            }
          }
        );
        expect(store.listThreadTurns(workspaceId, threadId)).toEqual(before);
        expect(store.getTurnLineage(turn)?.launchId).toBeNull();
      } finally {
        await shutdownControlStoreWorkerClient();
        closeTestCoreDb(coreDb);
      }
    },
    60_000
  );
});
