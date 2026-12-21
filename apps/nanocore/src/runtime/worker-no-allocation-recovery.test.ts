import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { FsStore } from '../lib/store.js';
import { classifyDirectTaskCheckpointAfterSchedulerRecovery } from '../mode-entry-routes.js';

import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { openCoreDb, openWorkspaceDb } from '../storage/db.js';
import { applyMigrations } from '../storage/migrate.js';
import { reopenAdmittedTestNanoHost } from '../test-support/admitted-nanohost.js';
import {
  createTestAgentSetup,
  createTestGatewayConfig,
} from '../test-support/agent-environment.js';
import {
  DEMO_THREAD_ID,
  DEMO_WORKSPACE_ID,
  seedDemoWorkspace,
} from '../test-support/demo-store.js';

import { ensureLocalUser, FIXTURE_LOCAL_USER_ID } from '../test-support/local-user.js';
import {
  admitTestNativeEnvironmentForRoot,
  recordTestNativeRuntimeTarget,
} from '../test-support/native-environment.js';

import { TEST_WORKER_RELEASE_IDENTITY } from '../test-support/release-identity.js';
import { createTestStore } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { requireAgentEnvironmentPackageSnapshot } from './aep-snapshot-ledger.js';
import { requireSchedulerExecutionAttempt } from './execution-attempt-records.js';
import { getSchedulerPreparationClaims } from './scheduler-dispatch-loop.js';
import { runSchedulerRestartRecovery } from './scheduler-restart-recovery.js';
import { createConfiguredWorkerLifecycleRuntime } from './turn-executor-factory.js';
import { getWorkerCheckpoint } from './worker-checkpoints.js';
import { terminalizeGovernedWorkerTurn } from './worker-turn-failure.js';

const requestId = '0190f4c8-0000-7000-8000-000000000997';
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0)) await dispose();
  vi.restoreAllMocks();
});

/** Syntax detection avoids inherited eval-only flags; process exit removes the real scheduler claim. */
const producer = String.raw`
import './src/auth/workspace-membership-native.ts';
import { testEntityId } from "./src/test-support/entity-ids.ts";
import { testWorkerExecutorNanoHostJoins } from "./src/test-support/admitted-nanohost.ts";
import {
  readFileSync,
} from 'node:fs';
import {
  createApp,
  prepareNanoHostOwner,
} from './src/app.ts';
import {
  FsStore,
} from './src/lib/store.ts';
import {
  ProviderRegistry,
} from './src/providers/registry.ts';
import {
  FileStorageAdmission,
} from './src/storage/artifacts/file-admission.ts';
import {
  openCoreDb,
} from './src/storage/db.ts';
import {
  operationRequest,
} from './src/test-support/operation-request.ts';
import {
  WorkerGovernanceTurnExecutor,
} from './src/runtime/worker-governance-turn-executor.ts';
const { dataRoot, setup, gatewayConfig, target, requestId, workspaceId, threadId, userId } =
  JSON.parse(readFileSync(0, 'utf8'));
const coreDb = openCoreDb(dataRoot);
const store = new FsStore({ dataRoot });
const accepted = Promise.withResolvers();
let externalCalls = 0;
const forbidden = async () => {
  externalCalls++;
  throw new Error('No Worker effect is authorized.');
};
const backend = {
  id: 'nanohost', submit: forbidden, inspect: forbidden, cancel: forbidden, release: forbidden,
  describeCapabilities: async () => ({
    kind: 'openshell', version: 'test', capabilities: ['worker.runtime-provenance.v1'],
    dynamicCapabilities: [],
  }),
  validatePackage: async () => [],
  prepareHarnessContinuity: async () => 'absent',
  planSession: (pkg) => ({
    launchId: pkg.scope.launchId, backendKind: 'openshell',
    backendSessionId: testEntityId('sbxi', pkg.snapshotId), deploymentId: target.deploymentId,
    packageSnapshotId: pkg.snapshotId, runtimeTargetId: target.targetId,
    stagingDirectoryRef: 'server/runtime/worker-backend-sessions/' + pkg.snapshotId,
    transientProviderInstanceId: null,
  }),
  materialize: async (_pkg, context) => {
    await context.beforeMaterialization();
    return forbidden();
  },
  cleanupSession: forbidden, update: async () => [], collectEvidence: async () => [],
  collectTranscript: async () => ({ itemsJsonl: '' }), collectWorkspaceChanges: async () => [],
};
const publishTurn = store.updateTurn.bind(store);
store.updateTurn = async (...args) => {
  const turn = await publishTurn(...args);
  if (args[2]?.journalIntents) {
    const response = await accepted.promise;
    if (response.turnId !== turn.id) throw new Error('Accepted Turn differs from native binding.');
    await new Promise((resolve) => process.stdout.write(JSON.stringify({
      boundary: 'original-journal-ack', ...response, externalCalls,
    }) + '\n', resolve));
    process.exit(23);
  }
  return turn;
};
const fileAdmission = new FileStorageAdmission(dataRoot, () => 0n);
// Boot joins the persisted admitted NanoHost owner of this root; image evidence is read there.
const nanoHostStorage = await prepareNanoHostOwner(coreDb, { enabled: () => true });
if (nanoHostStorage.state !== 'ready') throw new Error('NanoHost admission: ' + nanoHostStorage.reason);
const executor = new WorkerGovernanceTurnExecutor({ coreDb, backend, fileAdmission, ...testWorkerExecutorNanoHostJoins(nanoHostStorage) });
const app = createApp({
  coreDb, dataRoot, store, turnExecutor: executor, fileAdmission, localUserId: userId, nanoHostStorage,
  agentManifests: [setup.manifest], gatewayConfig,
  providerRegistry: new ProviderRegistry([{
    defaultModel: 'openai/gpt-5.2', displayName: 'Test inference provider',
    id: 'agent-openrouter', kind: 'local', models: ['openai/gpt-5.2'],
  }]),
  openKitConfig: { defaults: { defaultAgentId: setup.manifest.id } },
});
const response = await app.request(...operationRequest('task.start', { workspaceId, threadId }, {
  body: JSON.stringify({ requestId, input: 'Inspect the admitted request without effects.' }),
}));
if (response.status !== 202) throw new Error(await response.text());
accepted.resolve({ status: response.status, turnId: (await response.json()).turn.id });
await new Promise(() => {});
`;

/** Runs the real Task and Worker producer until journal acknowledgement, then reads only fresh owners. */
async function stoppedOriginalWorker() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-no-allocation-'));
  let coreDb = openCoreDb(dataRoot);
  applyMigrations(coreDb);
  ensureLocalUser(coreDb);
  let store: FsStore = createTestStore({ dataRoot });
  // Recovery needs the original package and journal, not unrelated authored Demo Knowledge.
  await seedDemoWorkspace(store, FIXTURE_LOCAL_USER_ID, []);
  let workspaceDb = openWorkspaceDb(dataRoot, DEMO_WORKSPACE_ID);
  cleanup.push(async () => {
    await shutdownControlStoreWorkerClient();
    if (workspaceDb.sqlite.open) workspaceDb.sqlite.close();
    if (coreDb.sqlite.open) coreDb.sqlite.close();
    rmSync(dataRoot, { recursive: true, force: true });
  });
  recordWorkspaceOwnerMembership({
    coreDb,
    ownerUserId: FIXTURE_LOCAL_USER_ID,
    workspaceId: DEMO_WORKSPACE_ID,
  });
  const target = await recordTestNativeRuntimeTarget(coreDb);
  const setup = createTestAgentSetup({ requiredCapabilities: ['worker.runtime-provenance.v1'] });
  await admitTestNativeEnvironmentForRoot(coreDb, setup.manifest);
  await shutdownControlStoreWorkerClient();
  workspaceDb.sqlite.close();
  coreDb.sqlite.close();
  const child = spawnSync(process.execPath, ['--import', 'tsx', '-e', producer], {
    cwd: fileURLToPath(new URL('../../', import.meta.url)),
    encoding: 'utf8',
    timeout: 60_000,
    input: JSON.stringify({
      dataRoot,
      setup,
      gatewayConfig: createTestGatewayConfig(),
      target,
      requestId,
      workspaceId: DEMO_WORKSPACE_ID,
      threadId: DEMO_THREAD_ID,
      userId: FIXTURE_LOCAL_USER_ID,
    }),
  });
  expect(child.status, child.stderr).toBe(23);
  const stopped = JSON.parse(
    child.stdout
      .trim()
      .split('\n')
      .find((line) => line.startsWith('{"boundary":"original-journal-ack",'))!
  );
  expect(stopped).toMatchObject({
    boundary: 'original-journal-ack',
    status: 202,
    externalCalls: 0,
  });
  const turnId = stopped.turnId as string;
  coreDb = openCoreDb(dataRoot);
  // The producer child's Native file is rejoined by the acknowledged owner, as boot does.
  await reopenAdmittedTestNanoHost(coreDb);
  workspaceDb = openWorkspaceDb(dataRoot, DEMO_WORKSPACE_ID);
  store = new FsStore({ dataRoot });
  const attemptId = (
    coreDb.sqlite
      .prepare('SELECT attempt_id AS id FROM scheduler_execution_attempts WHERE turn_id=?')
      .get(turnId) as { id: string }
  ).id;
  const originalAttempt = requireSchedulerExecutionAttempt(coreDb, attemptId);
  expect(getSchedulerPreparationClaims(coreDb).has(originalAttempt.queueEntryId)).toBe(false);
  const originalPackage = requireAgentEnvironmentPackageSnapshot(
    workspaceDb,
    DEMO_WORKSPACE_ID,
    originalAttempt.inputRef!
  );
  const roots = () =>
    workspaceDb.sqlite
      .prepare('SELECT * FROM control_executions WHERE work_id=? ORDER BY id')
      .all(turnId) as Array<{ id: string; phase: string }>;
  const originalRoot = roots()[0]!;
  const steps = () =>
    workspaceDb.sqlite
      .prepare(
        'SELECT step_id AS id, state, control_json AS control FROM control_execution_steps WHERE execution_id=? ORDER BY ordinal'
      )
      .all(originalRoot.id) as Array<{ id: string; state: string; control: string }>;
  const originalSteps = steps();
  const nativeCalls: Array<{ mock: { calls: unknown[][] } }> = [];
  let checkpointClassifications = 0;
  const checkpoint = () =>
    getWorkerCheckpoint(workspaceDb, DEMO_WORKSPACE_ID, DEMO_THREAD_ID, turnId);
  const input = store.getTurnById(turnId).items.find((item) => item.type === 'user-message');
  const reopen = async () => {
    await shutdownControlStoreWorkerClient();
    workspaceDb.sqlite.close();
    coreDb.sqlite.close();
    coreDb = openCoreDb(dataRoot);
    await reopenAdmittedTestNanoHost(coreDb);
    workspaceDb = openWorkspaceDb(dataRoot, DEMO_WORKSPACE_ID);
    store = new FsStore({ dataRoot });
  };
  /** Composes boot's real scheduler, native lifecycle and initiating Task checkpoint owners. */
  const recover = async (beforeCheckpoint?: () => Promise<void>) => {
    const runtime = createConfiguredWorkerLifecycleRuntime({
      releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
      env: {},
      coreDb,
      store,
    });
    const native = runtime.turnExecutor.executionBackend!;
    for (const method of ['submit', 'inspect', 'cancel', 'release'] as const)
      nativeCalls.push(vi.spyOn(native, method));
    await runSchedulerRestartRecovery(coreDb, {
      executionBackend: native,
      projectRecoveredTurn: async (subject) => {
        const turn = await terminalizeGovernedWorkerTurn({
          launchId: subject.launchId,
          completedAt: new Date().toISOString(),
          errorCode: 'worker_governance_restart_recovery',
          message: 'Worker execution stopped during scheduler recovery.',
          outcome: 'failed',
          requestId,
          store,
          turnId: subject.turnId,
        });
        if (turn.status !== 'failed') throw new Error('Original Turn failed closeout is unproved.');
        return { status: 'failed' };
      },
    });
    await beforeCheckpoint?.();
    const pending = checkpoint();
    if (pending) {
      checkpointClassifications++;
      return classifyDirectTaskCheckpointAfterSchedulerRecovery({
        coreDb,
        store,
        workspaceDb,
        checkpoint: pending,
      });
    }
    return 'complete';
  };
  expect(roots()).toHaveLength(1);
  expect(originalSteps.map((step) => [JSON.parse(step.control).kind, step.state])).toEqual([
    ['materialize', 'intent'],
    ['terminal-publication', 'intent'],
    ['release', 'intent'],
  ]);
  expect(originalAttempt).toMatchObject({ phase: 'open', operationId: null, fenceRef: null });
  expect(checkpoint()).toMatchObject({ stage: 'running_worker', stopReason: null });
  return {
    get coreDb() {
      return coreDb;
    },
    get workspaceDb() {
      return workspaceDb;
    },
    get store() {
      return store;
    },
    get checkpointClassifications() {
      return checkpointClassifications;
    },
    turnId,
    attemptId,
    originalAttempt,
    originalRoot,
    originalSteps,
    input,
    roots,
    steps,
    checkpoint,
    reopen,
    recover,
    originalPackage,
    assertNoEffects() {
      for (const call of nativeCalls) expect(call).not.toHaveBeenCalled();
    },
  };
}

describe('original native Worker restart before allocation', { timeout: 120_000 }, () => {
  it('holds the original attempt after restart without a physical fence', async () => {
    const f = await stoppedOriginalWorker();
    const held = 'The Task was interrupted by a NanoCore restart; its resources stay held.';
    await expect(f.recover()).rejects.toThrow(held);
    expect(requireSchedulerExecutionAttempt(f.coreDb, f.attemptId)).toMatchObject({
      phase: 'closing',
      terminalCause: 'restart-interrupted',
      operationId: null,
      fenceRef: null,
    });
    f.assertNoEffects();
    await f.reopen();
    await expect(f.recover()).rejects.toThrow(held);
    expect(requireSchedulerExecutionAttempt(f.coreDb, f.attemptId)).toMatchObject({
      phase: 'closing',
      terminalCause: 'restart-interrupted',
      operationId: null,
      fenceRef: null,
    });
    f.assertNoEffects();
  });

  it('retains unused obligations while the native terminal write is refused and holds them after reopen', async () => {
    const f = await stoppedOriginalWorker();
    const originalTurn = f.store.getTurnById(f.turnId);
    const originalCheckpoint = f.checkpoint();
    f.workspaceDb.sqlite.exec(`CREATE TRIGGER refuse_original_terminal
      BEFORE UPDATE ON control_turns WHEN NEW.id='${f.turnId}' AND NEW.status='Failed'
      BEGIN SELECT RAISE(ABORT, 'Controlled original terminal refusal.'); END`);
    try {
      await expect(f.recover()).rejects.toThrow(
        'The Task was interrupted by a NanoCore restart; its resources stay held.'
      );
      // The refused terminal write records the checkpoint fault and keeps every obligation.
      expect(f.checkpointClassifications).toBe(1);
      expect(f.store.getTurnById(f.turnId)).toEqual(originalTurn);
      expect(f.steps()).toEqual(f.originalSteps);
      expect(f.roots()[0]!.phase).not.toBe('closed');
      expect(f.checkpoint()).not.toBeNull();
      expect(f.checkpoint()).toEqual(originalCheckpoint);
    } finally {
      f.workspaceDb.sqlite.exec('DROP TRIGGER refuse_original_terminal');
    }
    await f.reopen();
    await expect(f.recover()).rejects.toThrow(
      'The Task was interrupted by a NanoCore restart; its resources stay held.'
    );
    expect(requireSchedulerExecutionAttempt(f.coreDb, f.attemptId)).toMatchObject({
      phase: 'closing',
      terminalCause: 'restart-interrupted',
    });
    f.assertNoEffects();
  }, 120_000);
});
