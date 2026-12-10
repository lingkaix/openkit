import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { workspaceIdForOwner } from '@openkit/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';

import {
  createInMemoryRuntimeConfigSnapshot,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import { FsStore } from '../lib/store.js';
import { classifyDirectTaskCheckpointAfterSchedulerRecovery } from '../mode-entry-routes.js';
import { ProviderRegistry } from '../providers/registry.js';
import { requireSchedulerExecutionAttemptAdmissionContext } from '../scheduler-records.js';
import { closeWorkspaceProductReadHandles } from '../storage/control-store-product-records.js';
import {
  ControlStoreWorkerError,
  shutdownControlStoreWorkerClient,
} from '../storage/control-store-worker-client.js';
import {
  type CoreDb,
  openAdmittedWorkspaceReadDb,
  openCoreDb,
  openWorkspaceDb,
} from '../storage/db.js';
import { applyMigrations } from '../storage/migrate.js';
import { transitionAdmittedNanoHostRuntimeTarget } from '../storage/nanohost-transport-owner.js';
import { appendRecoveredTurnObservation } from '../storage/work-observation-recovery.js';
import {
  mutateAdmittedTestNanoHost,
  openAdmittedTestNanoHost,
  readAdmittedTestNanoHost,
  reopenAdmittedTestNanoHost,
  testNanoHostRecoveryJoins,
} from '../test-support/admitted-nanohost.js';
import {
  createTestAgentSetup,
  createTestGatewayConfig,
} from '../test-support/agent-environment.js';
import {
  createDemoStore,
  DEMO_THREAD_ID,
  DEMO_WORKSPACE_ID,
  seedDemoWorkspace,
} from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser, FIXTURE_LOCAL_USER_ID } from '../test-support/local-user.js';
import { conversationBody } from '../test-support/mode-entry-fixture.js';
import {
  admitTestNativeEnvironmentForRoot,
  recordTestNativeRuntimeTarget,
} from '../test-support/native-environment.js';
import {
  createNativeCommandTurn,
  createNativeTaskAdmissionFixture,
} from '../test-support/native-task-admission.js';
import { operationRequest } from '../test-support/operation-request.js';
import { TEST_WORKER_RELEASE_IDENTITY } from '../test-support/release-identity.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import { createTestStore, shutdownTestStoreWorker } from '../test-support/store.js';
import { patchTestNanoHostRecoveryProof } from '../test-support/tail-port-a.js';
import { recordWorkspaceOwnerMembership } from '../workspace-membership.js';
import { requireAgentEnvironmentPackageSnapshot } from './aep-snapshot-ledger.js';
import { requireSchedulerExecutionAttempt } from './execution-attempt-records.js';
import { hasNanoHostAttemptPreEffectProof } from './nanohost-attempt-recovery.js';

/** Reads the pre-effect proof through the acknowledged NanoHost reader, as recovery does. */
function preEffectProof(f: { coreDb: CoreDb; attemptId: string }): boolean {
  return readAdmittedTestNanoHost(f.coreDb, (sqlite) =>
    hasNanoHostAttemptPreEffectProof(f.coreDb, f.attemptId, { sqlite })
  );
}

import { getSchedulerPreparationClaims } from './scheduler-dispatch-loop.js';
import {
  runSchedulerRecoveryMaintenance,
  runSchedulerRestartRecovery,
} from './scheduler-restart-recovery.js';
import { createConfiguredWorkerLifecycleRuntime } from './turn-executor-factory.js';
import { getWorkerBackendSession } from './worker-backend-sessions.js';
import { getWorkerCheckpoint } from './worker-checkpoints.js';
import { endWorkerTurnMaterialization } from './worker-governance-turn-executor.js';
import { terminalizeGovernedWorkerTurn } from './worker-turn-failure.js';

const requestId = '0190f4c8-0000-7000-8000-000000000997';
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0)) await dispose();
  vi.restoreAllMocks();
});

/** Syntax detection avoids inherited eval-only flags; process exit removes the real scheduler claim. */
const producer = String.raw`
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
  prepareAgentSessionContinuity: async () => 'absent',
  planSession: (pkg) => ({
    agentSessionId: pkg.scope.agentSessionId, backendKind: 'openshell',
    backendSessionId: 'unused_' + pkg.snapshotId, deploymentId: target.deploymentId,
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
const executor = new WorkerGovernanceTurnExecutor({ coreDb, backend, fileAdmission });
// Boot joins the persisted admitted NanoHost owner of this root; image evidence is read there.
const nanoHostStorage = await prepareNanoHostOwner(coreDb, { enabled: () => true });
if (nanoHostStorage.state !== 'ready') throw new Error('NanoHost admission: ' + nanoHostStorage.reason);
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
          agentSessionId: subject.agentSessionId,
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
  it('skips a committed materialize cancellation after caller acknowledgement loss', async () => {
    const f = await stoppedOriginalWorker();
    const materialize = f.originalSteps.find(
      (step) => JSON.parse(step.control).kind === 'materialize'
    )!;
    const release = f.originalSteps.find((step) => JSON.parse(step.control).kind === 'release')!;
    const materializeRow = () =>
      f.workspaceDb.sqlite
        .prepare('SELECT * FROM control_execution_steps WHERE execution_id=? AND step_id=?')
        .get(f.originalRoot.id, materialize.id);
    const settle = f.store.settleWorkspaceExecutionJournalStep.bind(f.store);
    const loss = vi
      .spyOn(f.store, 'settleWorkspaceExecutionJournalStep')
      .mockImplementation(async (...args) => {
        const result = await settle(...args);
        if (args[1].ref.stepId === materialize.id && args[1].state === 'cancelled')
          throw new ControlStoreWorkerError('unavailable', 'unknown');
        return result;
      });
    await expect(f.recover()).rejects.toThrow();
    expect(loss.mock.calls.map((args) => args[1].ref.stepId)).toEqual([materialize.id]);
    loss.mockRestore();
    const ended = materializeRow();
    expect(ended).toMatchObject({ state: 'cancelled' });
    expect(f.steps().find((step) => step.id === release.id)).toMatchObject({ state: 'intent' });
    expect(f.roots()).toMatchObject([
      {
        id: f.originalRoot.id,
        phase: 'closing',
        exclusion_refs_json: JSON.stringify([f.attemptId, f.originalAttempt.bindingRef]),
      },
    ]);
    expect(f.checkpoint()).not.toBeNull();
    await f.reopen();
    await expect(f.recover()).resolves.toBe('complete');
    expect(materializeRow()).toEqual(ended);
    expect(f.steps().map((step) => step.id)).toEqual(f.originalSteps.map((step) => step.id));
    expect(f.steps().find((step) => step.id === release.id)).toMatchObject({ state: 'cancelled' });
    expect(f.roots()).toMatchObject([
      { id: f.originalRoot.id, phase: 'closed', exclusion_refs_json: '[]' },
    ]);
    expect(f.checkpoint()).toBeNull();
    f.assertNoEffects();
  }, 120_000);

  it('retains unused obligations until the native terminal write is acknowledged', async () => {
    const f = await stoppedOriginalWorker();
    const originalTurn = f.store.getTurnById(f.turnId);
    const originalCheckpoint = f.checkpoint();
    f.workspaceDb.sqlite.exec(`CREATE TRIGGER refuse_original_terminal
      BEFORE UPDATE ON control_turns WHEN NEW.id='${f.turnId}' AND NEW.status='failed'
      BEGIN SELECT RAISE(ABORT, 'Controlled original terminal refusal.'); END`);
    try {
      await expect(f.recover()).rejects.toThrow();
      // Boot records the per-attempt fault and still tries checkpoint classification.
      // Its refused retry must preserve every obligation until terminal publication ACK.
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
    await expect(f.recover()).resolves.toBe('complete');
    expect(f.roots()).toMatchObject([{ id: f.originalRoot.id, phase: 'closed' }]);
    expect(f.checkpoint()).toBeNull();
    f.assertNoEffects();
  }, 120_000);

  it('closes original obligations without a physical fence and remains unchanged after reopen', async () => {
    const f = await stoppedOriginalWorker();
    await expect(f.recover()).resolves.toBe('complete');
    expect(preEffectProof(f)).toBe(true);
    expect(requireSchedulerExecutionAttempt(f.coreDb, f.attemptId)).toMatchObject({
      phase: 'closed',
      disposition: 'not_accepted',
      terminalCause: 'restart-before-effects',
      operationId: null,
      outcomeRef: null,
      fenceRef: null,
    });
    expect(f.store.getTurnById(f.turnId)).toMatchObject({ status: 'failed' });
    expect(f.store.getAgentSession(f.originalAttempt.agentSessionId!).status).toBe('failed');
    expect(
      f.store.getTurnById(f.turnId).items.find((item) => item.type === 'user-message')
    ).toEqual(f.input);
    expect(
      requireAgentEnvironmentPackageSnapshot(
        f.workspaceDb,
        DEMO_WORKSPACE_ID,
        f.originalAttempt.inputRef!
      )
    ).toEqual(f.originalPackage);
    expect(f.steps().map((step) => [step.id, JSON.parse(step.control).kind, step.state])).toEqual(
      f.originalSteps.map((step) => [
        step.id,
        JSON.parse(step.control).kind,
        JSON.parse(step.control).kind === 'terminal-publication' ? 'completed' : 'cancelled',
      ])
    );
    expect(f.roots()).toMatchObject([{ id: f.originalRoot.id, phase: 'closed' }]);
    for (const step of f.steps()) expect(JSON.parse(step.control).physicalFenceRefs).toEqual([]);
    const terminal = f.store
      .getTurnEvents(f.turnId)
      .filter((event) => event.event === 'turn.completed');
    expect(terminal).toHaveLength(1);
    expect(terminal[0]!.data).toMatchObject({ stopReason: 'error' });
    expect(
      f.store.getCommandRequest(
        'task.start',
        requestId,
        {
          actorId: FIXTURE_LOCAL_USER_ID,
          workspaceId: DEMO_WORKSPACE_ID,
          threadId: DEMO_THREAD_ID,
        },
        f.workspaceDb
      )
    ).toMatchObject({ response: { kind: 'turn', id: f.turnId } });
    expect(
      f.workspaceDb.sqlite
        .prepare("SELECT action FROM audit_events WHERE request_id=? AND action='task.start'")
        .all(requestId)
    ).toHaveLength(1);
    expect(f.checkpoint()).toBeNull();
    const snapshot = () => ({
      turn: f.store.getTurnById(f.turnId),
      session: f.store.getAgentSession(f.originalAttempt.agentSessionId!),
      roots: f.roots(),
      steps: f.steps(),
      terminal: f.store.getTurnEvents(f.turnId).filter((event) => event.event === 'turn.completed'),
    });
    const decided = snapshot();
    await f.reopen();
    await expect(f.recover()).resolves.toBe('complete');
    expect(snapshot()).toEqual(decided);
    f.assertNoEffects();
  });

  it.each([
    'unknown-materialize',
    'missing-release',
    'worker-sequence',
    'recovery-owner',
    'recovery-deadline',
    'descriptor-authority',
    'descriptor-backend',
    'missing-native-target',
  ] as const)('preserves original authority for %s', async (fault) => {
    const f = await stoppedOriginalWorker();
    let unresolved = f.originalSteps;
    let mutationError: unknown;
    await expect(
      f.recover(async () => {
        // Reach the named checkpoint refusal after real terminal acknowledgement and absent live claims.
        expect(preEffectProof(f)).toBe(true);
        expect(
          f.steps().find((step) => JSON.parse(step.control).kind === 'terminal-publication')!.state
        ).toBe('completed');
        if (fault === 'unknown-materialize') {
          await endWorkerTurnMaterialization(f.store, f.workspaceDb, f.turnId, 'unknown');
        } else {
          const sql: Partial<Record<typeof fault, string>> = {
            'missing-release':
              "DELETE FROM control_execution_steps WHERE execution_id=? AND json_extract(control_json, '$.kind')='release'",
            'worker-sequence':
              'UPDATE scheduler_execution_attempts SET last_worker_sequence=1 WHERE attempt_id=?',
            'descriptor-authority':
              "UPDATE control_execution_steps SET control_json=json_set(control_json, '$.permittingDecisionRef', 'unrelated-permission') WHERE execution_id=? AND json_extract(control_json, '$.kind')='materialize'",
            'descriptor-backend':
              "UPDATE control_execution_steps SET control_json=json_set(control_json, '$.target.backendKind', 'unadmitted-backend') WHERE execution_id=? AND json_extract(control_json, '$.kind') IN ('materialize','release')",
            'missing-native-target': 'DELETE FROM nanohost_runtime_targets WHERE target_id=?',
          };
          const native = !fault.startsWith('descriptor') && fault !== 'missing-release';
          const identity =
            fault === 'missing-native-target'
              ? JSON.parse(f.originalSteps[0]!.control).target.targetId
              : native
                ? f.attemptId
                : f.originalRoot.id;
          try {
            if (fault === 'worker-sequence') {
              // K8 keeps accepted Worker sequences in the NanoHost file, not in the Core attempt row.
              mutateAdmittedTestNanoHost(f.coreDb, (sqlite) =>
                sqlite
                  .prepare(
                    `INSERT INTO worker_control_sequence_fingerprints (workspace_id, thread_id, turn_id,
                    agent_session_id, package_snapshot_id, request_id, operation, sequence, fingerprint, accepted_at)
                    VALUES (?, ?, ?, ?, ?, NULL, 'heartbeat', 1, '{}', '2026-01-01T00:00:00.000Z')`
                  )
                  .run(
                    DEMO_WORKSPACE_ID,
                    DEMO_THREAD_ID,
                    f.turnId,
                    f.originalAttempt.agentSessionId,
                    f.originalAttempt.inputRef
                  )
              );
            } else if (fault === 'recovery-owner') {
              // K8 keeps recovery facts in the Native recovery proof, not in the Core attempt row.
              patchTestNanoHostRecoveryProof(f.coreDb, f.attemptId, {
                recoveryState: 'awaiting-reconnect',
              });
            } else if (fault === 'recovery-deadline') {
              patchTestNanoHostRecoveryProof(f.coreDb, f.attemptId, {
                recoveryDeadline: '2999-01-01T00:00:00.000Z',
              });
            } else if (fault === 'missing-native-target') {
              mutateAdmittedTestNanoHost(f.coreDb, (sqlite) =>
                sqlite.prepare(sql['missing-native-target']!).run(identity)
              );
            } else (native ? f.coreDb : f.workspaceDb).sqlite.prepare(sql[fault]!).run(identity);
          } catch (error) {
            mutationError = error;
            throw error;
          }
        }
        unresolved = f.steps();
      })
    ).rejects.toThrow();
    const immutable = fault.startsWith('descriptor');
    expect(f.checkpointClassifications).toBe(immutable ? 0 : 1);
    if (immutable)
      expect(mutationError).toMatchObject({
        code: 'SQLITE_CONSTRAINT_TRIGGER',
        message: 'Execution step identity is immutable and an outcome settles once.',
      });
    else expect(mutationError).toBeUndefined();
    // K8 keeps recovery facts in a Native session anchor, which is Worker evidence like a sequence
    // fingerprint: the pre-effect proof is absent for those three, present for every other fault.
    expect(preEffectProof(f)).toBe(
      fault !== 'worker-sequence' && fault !== 'recovery-owner' && fault !== 'recovery-deadline'
    );
    expect(f.checkpoint()).not.toBeNull();
    expect(f.roots()[0]!.phase).not.toBe('closed');
    expect(
      f.steps().filter((step) => JSON.parse(step.control).kind !== 'terminal-publication')
    ).toEqual(
      unresolved.filter((step) => JSON.parse(step.control).kind !== 'terminal-publication')
    );
    f.assertNoEffects();
  });
});

const hp16AnchoredProducer = String.raw`
import {
  readFileSync,
} from 'node:fs';
import {
  createApp,
  prepareNanoHostOwner,
} from './src/app.ts';
import {
  createInMemoryRuntimeConfigSnapshot,
  loadRuntimeConfig,
} from './src/config/runtime-config.ts';
import {
  FsStore,
} from './src/lib/store.ts';
import {
  ProviderRegistry,
} from './src/providers/registry.ts';
import {
  runSchedulerDispatchLoop,
} from './src/runtime/scheduler-dispatch-loop.ts';
import {
  createConfiguredWorkerLifecycleRuntime,
} from './src/runtime/turn-executor-factory.ts';
import {
  WorkerGovernanceCapacityUnavailableError,
} from './src/runtime/worker-governance-backend.ts';
import {
  FileStorageAdmission,
} from './src/storage/artifacts/file-admission.ts';
import {
  getControlStoreWorkerClient,
} from './src/storage/control-store-worker-client.ts';
import {
  openCoreDb,
} from './src/storage/db.ts';
import {
  testNanoHostRecoveryJoins,
} from './src/test-support/admitted-nanohost.ts';
import {
  operationRequest,
} from './src/test-support/operation-request.ts';
import {
  TEST_WORKER_RELEASE_IDENTITY,
} from './src/test-support/release-identity.ts';

const {
  busySiblingFirst,
  conversationPayload,
  cut,
  dataRoot,
  setup,
  gatewayConfig,
  requestId,
  workspaceId,
  threadId,
  userId,
} = JSON.parse(readFileSync(0, 'utf8'));
const coreDb = openCoreDb(dataRoot);
const store = new FsStore({ dataRoot });
const accepted = Promise.withResolvers();
let hostSends = 0;

const stop = async (boundary, extra = {}) => {
  const response = await accepted.promise;
  await new Promise((resolve) =>
    process.stdout.write(
      JSON.stringify({ boundary, ...response, hostSends, ...extra }) + '\n',
      resolve
    )
  );
  process.exit(23);
};

const client = getControlStoreWorkerClient();
const originalBackendSession = client.backendSession.bind(client);
client.backendSession = async (database, snapshot) => {
  const row = await originalBackendSession(database, snapshot);
  if (cut === 'anchor-ack' && snapshot.kind === 'materializing') {
    await stop(cut, { attemptId: row.attemptId });
  }
  return row;
};

const originalWriteJournalIntent = store.writeWorkspaceExecutionJournalIntent.bind(store);
store.writeWorkspaceExecutionJournalIntent = async (wsId, journal) => {
  const acknowledged = await originalWriteJournalIntent(wsId, journal);
  if (
    cut === 'after-resident-image-inspect-intent-before-send' &&
    journal.carriage.operation === 'image.inspect'
  ) {
    await stop(cut);
  }
  if (
    cut === 'after-mutating-operation-before-send' &&
    journal.carriage.operation === 'image.acquire'
  ) {
    await stop(cut);
  }
  return acknowledged;
};

const providerRegistry = new ProviderRegistry([
  {
    defaultModel: 'openai/gpt-5.2',
    displayName: 'Test inference provider',
    id: 'agent-openrouter',
    kind: 'local',
    models: ['openai/gpt-5.2'],
  },
]);
const configuration = createInMemoryRuntimeConfigSnapshot({
  ...loadRuntimeConfig(dataRoot),
  agentManifests: [setup.manifest],
  gatewayConfig,
  providerRegistry,
  openKitConfig: { defaults: { defaultAgentId: setup.manifest.id } },
});
const fileAdmission = new FileStorageAdmission(dataRoot, () => 0n);
const nanoHostStorage = await prepareNanoHostOwner(coreDb, { enabled: () => true });
if (nanoHostStorage.state !== 'ready') {
  throw new Error('NanoHost admission: ' + nanoHostStorage.reason);
}
const forbiddenTransport = async (request) => {
  hostSends += 1;
  throw new Error('Unexpected Host send before cut: ' + (request?.kind ?? 'unknown'));
};
const runtime = createConfiguredWorkerLifecycleRuntime({
  releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
  env: {},
  coreDb,
  store,
  fileAdmission,
  readRuntimeConfig: () => configuration,
  nanoHostSessionDispatch: {
    effect: forbiddenTransport,
    poll: async () => null,
    result: async () => {},
    route: forbiddenTransport,
    fileExportResult: forbiddenTransport,
    workspaceCollectResult: forbiddenTransport,
    imageBuildInput: forbiddenTransport,
  },
  nanoHostRecovery: testNanoHostRecoveryJoins(nanoHostStorage),
});
let remainingBusyRefusals = busySiblingFirst ? 1 : 0;
if (remainingBusyRefusals > 0 && runtime.turnExecutor.prepareAgentSessionForTurn) {
  const originalPrepare = runtime.turnExecutor.prepareAgentSessionForTurn.bind(runtime.turnExecutor);
  runtime.turnExecutor.prepareAgentSessionForTurn = async (...args) => {
    if (remainingBusyRefusals > 0) {
      remainingBusyRefusals -= 1;
      throw new WorkerGovernanceCapacityUnavailableError();
    }
    return originalPrepare(...args);
  };
}
const app = createApp({
  coreDb,
  dataRoot,
  store,
  turnExecutor: runtime.turnExecutor,
  fileAdmission,
  localUserId: userId,
  nanoHostStorage,
  agentManifests: [setup.manifest],
  gatewayConfig,
  providerRegistry,
  openKitConfig: { defaults: { defaultAgentId: setup.manifest.id } },
});
const response = await app.request(
  ...operationRequest(
    conversationPayload ? 'conversation.submit' : 'task.start',
    { workspaceId, threadId },
    {
      body: conversationPayload ?? JSON.stringify({
        requestId,
        input: 'Start Task and stop at anchored preparation boundary.',
      }),
    }
  )
);
if (response.status !== 202) throw new Error(await response.text());
accepted.resolve({ status: response.status, turnId: (await response.json()).turn.id });
if (busySiblingFirst) {
  while (true) {
    const retry = await runSchedulerDispatchLoop({
      coreDb,
      store,
      turnExecutor: runtime.turnExecutor,
      executionBackend: runtime.turnExecutor.executionBackend,
      agentManifests: [setup.manifest],
      gatewayConfig,
      providerRegistry,
      maxDispatches: 1,
    });
    if (retry.startedTurns.length > 0) break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
await new Promise(() => {});
`;

type Hp16Cut =
  | 'anchor-ack'
  | 'after-resident-image-inspect-intent-before-send'
  | 'after-mutating-operation-before-send';

/** Runs the rooted HP16 Task producer (cold or after a completed compatible resident Turn) and reopens owners. */
async function _stoppedAnchoredWorker(
  cut: Hp16Cut = 'anchor-ack',
  options: {
    busySiblingFirst?: boolean;
    residentFirst?: boolean;
    conversationTarget?: 'new-task-worker' | 'running-worker';
  } = {}
) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-hp16-anchor-'));
  let coreDb = openCoreDb(dataRoot);
  applyMigrations(coreDb);
  const userId = ensureLocalUser(coreDb);
  const actor = { kind: 'user', id: userId } as const;
  let store: FsStore = options.residentFirst
    ? await createDemoStore({ dataRoot, knowledge: [] })
    : createTestStore({ dataRoot });
  if (!options.residentFirst) {
    await seedDemoWorkspace(store, FIXTURE_LOCAL_USER_ID, []);
  }
  let workspaceDb = openWorkspaceDb(dataRoot, DEMO_WORKSPACE_ID);
  cleanup.push(async () => {
    await shutdownTestStoreWorker();
    if (workspaceDb.sqlite.open) workspaceDb.sqlite.close();
    if (coreDb.sqlite.open) coreDb.sqlite.close();
    closeWorkspaceProductReadHandles(dataRoot);
    rmSync(dataRoot, { recursive: true, force: true });
  });
  recordWorkspaceOwnerMembership({
    coreDb,
    ownerUserId: FIXTURE_LOCAL_USER_ID,
    workspaceId: DEMO_WORKSPACE_ID,
  });
  await recordTestNativeRuntimeTarget(coreDb);
  const gatewayConfig = createTestGatewayConfig();
  const setup = createTestAgentSetup({
    imageRef: `sha256:${'a'.repeat(64)}`,
    requiredCapabilities: ['trusted-worker-inference-relay'],
  });
  await admitTestNativeEnvironmentForRoot(coreDb, setup.manifest);

  let predecessorAttemptId: string | null = null;
  let predecessorAgentSessionId: string | null = null;
  if (options.residentFirst) {
    await shutdownTestStoreWorker();
    const providerRegistry = new ProviderRegistry([
      {
        id: 'agent-openrouter',
        displayName: 'Resident HP16 fixture',
        kind: 'local',
        models: ['openai/gpt-5.2'],
      },
    ]);
    const configuration = createInMemoryRuntimeConfigSnapshot({
      ...loadRuntimeConfig(dataRoot),
      agentManifests: [setup.manifest],
      gatewayConfig,
      providerRegistry,
      openKitConfig: { defaults: { defaultAgentId: setup.manifest.id } },
    });
    const native = await createNativeTaskAdmissionFixture(coreDb, store, {
      readRuntimeConfig: () => configuration,
    });
    try {
      const residentRequestId = '0190f4c8-0000-7000-8000-000000000990';
      const residentText = 'Complete resident Turn with stock pending/null handle replies.';
      const { turn: residentTurn } = await createNativeCommandTurn(
        store,
        { requestId: residentRequestId, agentId: setup.manifest.id },
        DEMO_WORKSPACE_ID,
        DEMO_THREAD_ID,
        residentText,
        actor,
        undefined,
        { status: 'pending', executorKind: 'worker' }
      );
      const residentEntry = await createTestQueueEntry(coreDb, {
        backendId: 'nanohost',
        requestId: residentRequestId,
        queueEntryId: 'hp16-resident-predecessor',
        requestedAgentId: setup.manifest.id,
        workspaceId: DEMO_WORKSPACE_ID,
        threadId: DEMO_THREAD_ID,
        turnId: residentTurn.id,
        text: residentText,
        triggerActor: actor,
      });
      predecessorAttemptId = testEntityId('attempt', 'hp16-resident-predecessor');
      predecessorAgentSessionId = testEntityId('as', 'hp16-resident-shared');
      await (
        await native.admitTurn(residentEntry, {
          attemptId: predecessorAttemptId,
          agentSessionId: predecessorAgentSessionId,
          candidateAgentSessionId: predecessorAgentSessionId,
        })
      ).complete();
      expect(store.getAgentSession(predecessorAgentSessionId)).toMatchObject({
        status: 'idle',
        nativeHandleDigest: 'a'.repeat(64),
        retainedStorage: { attachmentGeneration: expect.any(Number) },
      });
    } finally {
      await native.restore();
    }
  }

  const targetRequestId = options.residentFirst
    ? '0190f4c8-0000-7000-8000-000000000996'
    : requestId;
  const conversationPayload = options.conversationTarget
    ? conversationBody({
        requestId: targetRequestId,
        targetRef:
          options.conversationTarget === 'running-worker'
            ? `running-worker:${encodeURIComponent(DEMO_THREAD_ID)}:${encodeURIComponent(setup.manifest.id)}`
            : 'new-task-worker',
        input: 'Start Task and stop at anchored preparation boundary.',
      })
    : undefined;
  await shutdownTestStoreWorker();
  workspaceDb.sqlite.close();
  coreDb.sqlite.close();
  closeWorkspaceProductReadHandles(dataRoot);

  const child = spawnSync(process.execPath, ['--import', 'tsx', '-e', hp16AnchoredProducer], {
    cwd: fileURLToPath(new URL('../../', import.meta.url)),
    encoding: 'utf8',
    timeout: 60_000,
    input: JSON.stringify({
      busySiblingFirst: Boolean(options.busySiblingFirst),
      conversationPayload,
      cut,
      dataRoot,
      setup,
      gatewayConfig,
      requestId: targetRequestId,
      workspaceId: DEMO_WORKSPACE_ID,
      threadId: DEMO_THREAD_ID,
      userId: FIXTURE_LOCAL_USER_ID,
    }),
  });
  expect(child.status, child.stderr).toBe(23);
  const stoppedLine = child.stdout
    .trim()
    .split('\n')
    .find((line) => line.startsWith(`{"boundary":"${cut}",`));
  expect(stoppedLine, child.stdout).toBeDefined();
  const stopped = JSON.parse(stoppedLine!) as {
    attemptId?: string;
    boundary: Hp16Cut;
    status: number;
    turnId: string;
    hostSends: number;
  };
  expect(stopped).toMatchObject({ boundary: cut, status: 202, hostSends: 0 });
  const turnId = stopped.turnId;

  let nanoHostStorage!: Awaited<ReturnType<typeof openAdmittedTestNanoHost>>;
  const reopen = async (fenceRestart = true) => {
    await shutdownTestStoreWorker();
    if (workspaceDb.sqlite.open) workspaceDb.sqlite.close();
    if (coreDb.sqlite.open) coreDb.sqlite.close();
    closeWorkspaceProductReadHandles(dataRoot);
    coreDb = openCoreDb(dataRoot);
    nanoHostStorage = await openAdmittedTestNanoHost(coreDb);
    if (fenceRestart) {
      await nanoHostStorage.value.owner.releaseRefusal?.reconcile();
      const restarted = await transitionAdmittedNanoHostRuntimeTarget(nanoHostStorage.value, {
        kind: 'restart',
        observedAt: new Date().toISOString(),
      });
      expect(restarted.state).toBe('ready');
    }
    workspaceDb = openWorkspaceDb(dataRoot, DEMO_WORKSPACE_ID);
    store = new FsStore({ dataRoot });
  };
  await reopen(true);

  const attemptId =
    stopped.attemptId ??
    (
      coreDb.sqlite
        .prepare(
          'SELECT attempt_id AS id FROM scheduler_execution_attempts WHERE turn_id=? ORDER BY rowid DESC LIMIT 1'
        )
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
      .all(turnId) as Array<{ id: string; phase: string; exclusion_refs_json: string }>;
  const originalRoot = roots()[0]!;
  const steps = () =>
    workspaceDb.sqlite
      .prepare(
        'SELECT step_id AS id, state, control_json AS control FROM control_execution_steps WHERE execution_id=? ORDER BY ordinal'
      )
      .all(originalRoot.id) as Array<{ id: string; state: string; control: string }>;
  const originalSteps = steps();
  const checkpoint = () =>
    getWorkerCheckpoint(workspaceDb, DEMO_WORKSPACE_ID, originalAttempt.threadId, turnId);
  const backendSession = (id = attemptId) =>
    readAdmittedTestNanoHost(coreDb, (sqlite) => getWorkerBackendSession({ sqlite }, id));
  const rawBackendRow = (id = attemptId) =>
    readAdmittedTestNanoHost(
      coreDb,
      (sqlite) =>
        sqlite.prepare('SELECT * FROM worker_backend_sessions WHERE attempt_id=?').get(id) as
          | Record<string, unknown>
          | undefined
    );
  const residentEvidenceSnapshot = () =>
    readAdmittedTestNanoHost(coreDb, (sqlite) => ({
      predecessorBackend: predecessorAttemptId
        ? sqlite
            .prepare('SELECT * FROM worker_backend_sessions WHERE attempt_id=?')
            .get(predecessorAttemptId)
        : null,
      sandboxes: sqlite.prepare('SELECT * FROM sandbox_runtime_records ORDER BY rowid').all(),
      harnesses: sqlite.prepare('SELECT * FROM harness_instance_records ORDER BY rowid').all(),
      runtimeBindings: sqlite
        .prepare('SELECT * FROM agent_session_runtime_bindings ORDER BY rowid')
        .all(),
      storageBindings: sqlite.prepare('SELECT * FROM worker_storage_bindings ORDER BY rowid').all(),
      storageContributors: sqlite
        .prepare('SELECT * FROM worker_storage_contributors ORDER BY rowid')
        .all(),
    }));

  const hostSends: string[] = [];
  const prepareCleanupCalls: unknown[][] = [];
  const claimedCleanupCalls: unknown[][] = [];

  /** Drives production Boot and scheduled maintenance in index.ts:704,705,726,753,757,758 order. */
  const buildProductionRecovery = (overrides: { isActive?: (id: string) => boolean } = {}) => {
    const providerRegistry = new ProviderRegistry([
      {
        id: 'agent-openrouter',
        displayName: 'HP16 recovery provider',
        kind: 'local',
        models: ['openai/gpt-5.2'],
      },
    ]);
    const configuration = createInMemoryRuntimeConfigSnapshot({
      ...loadRuntimeConfig(dataRoot),
      agentManifests: [setup.manifest],
      gatewayConfig,
      providerRegistry,
      openKitConfig: { defaults: { defaultAgentId: setup.manifest.id } },
    });
    const unexpectedHost = async (req?: { kind?: string }) => {
      hostSends.push(req?.kind ?? 'host');
      throw new Error('Unexpected Host transport send during HP16 recovery.');
    };
    const runtime = createConfiguredWorkerLifecycleRuntime({
      releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
      env: {},
      coreDb,
      store,
      readRuntimeConfig: () => configuration,
      nanoHostSessionDispatch: {
        effect: unexpectedHost,
        poll: async () => null,
        result: async () => {},
        route: unexpectedHost,
        fileExportResult: unexpectedHost,
        workspaceCollectResult: unexpectedHost,
        imageBuildInput: unexpectedHost,
      },
      nanoHostRecovery: testNanoHostRecoveryJoins(nanoHostStorage),
    });
    const backend = runtime.turnExecutor.executionBackend!;
    const backendSpies = (['submit', 'inspect', 'cancel', 'release'] as const).map((method) =>
      vi.spyOn(backend, method)
    );
    const prepareBackendCleanup = vi.fn(
      (...args: Parameters<typeof runtime.prepareBackendCleanup>) => {
        prepareCleanupCalls.push(args);
        return runtime.prepareBackendCleanup(...args);
      }
    );
    const cleanupClaimedBackendSession = vi.fn(
      (...args: Parameters<typeof runtime.cleanupClaimedBackendSession>) => {
        claimedCleanupCalls.push(args);
        return runtime.cleanupClaimedBackendSession(...args);
      }
    );
    const owner = nanoHostStorage.value.owner;
    const isTurnExecutionActive = overrides.isActive ?? runtime.isTurnExecutionActive;
    const admittedNanoHostRecovery = {
      state: 'ready' as const,
      value: bindBootNanoHostAttemptRecovery(
        owner,
        {
          coreDb,
          reconcileAcceptedFinalStatus: runtime.reconcileAcceptedFinalStatus,
        },
        {
          isTurnExecutionActive,
          cleanupClaimedBackendSession,
          restoreClaimedCleanupResult: runtime.restoreClaimedCleanupResult,
          inspectIdleCleanup: (identity) =>
            runtime.executionReconciler.inspectIdleCleanup(identity),
          commitPhysicalTransition: (transition, authorize) =>
            owner.classifyRecovery(transition, authorize ? { authorize } : undefined),
          commitOrphanAudit: owner.commitOrphanAudit,
          commitOrphanRetirement: (retirement, audit) =>
            owner.classifyRecovery({ ...retirement, audit }),
        }
      ),
    };
    const recoveryInput: RunNanoHostAttemptRecoveryInput = {
      executionBackend: backend,
      store,
      admittedNanoHostRecovery,
      reconcileExecutions: () => runtime.executionReconciler.runOnce(),
      cleanupBackendSession: runtime.cleanupBackendSession,
      firstClaimedCleanupOperation: runtime.firstClaimedCleanupOperation,
      ...(runtime.cleanupPreparation ? { cleanupPreparation: runtime.cleanupPreparation } : {}),
      ...(runtime.releaseRecoveryScopes
        ? { releaseRecoveryScopes: runtime.releaseRecoveryScopes }
        : {}),
      awaitPreparedBackendCleanup: runtime.awaitPreparedBackendCleanup,
      prepareBackendCleanup,
      restoreBackendSession: runtime.restoreBackendSession,
      isTurnExecutionActive,
      projectRecoveredTurn: async (subject) => {
        const admission = requireSchedulerExecutionAttemptAdmissionContext(
          coreDb,
          subject.attemptId
        );
        const anchored = 'state' in subject;
        const observationStopped = subject.terminalCause === 'observation_limit_reached';
        const result = await terminalizeGovernedWorkerTurn({
          agentSessionId: subject.agentSessionId,
          completedAt: new Date().toISOString(),
          errorCode: observationStopped
            ? 'observation_limit_reached'
            : 'worker_governance_restart_recovery',
          message: observationStopped
            ? 'Work observation collection reached its limit.'
            : anchored
              ? 'Worker execution was interrupted during scheduler recovery.'
              : 'Worker execution stopped during scheduler recovery.',
          outcome: anchored || observationStopped ? 'interrupted' : 'failed',
          requestId: admission.requestId,
          store,
          turnId: subject.turnId,
        });
        if (
          result.status !== 'completed' &&
          result.status !== 'failed' &&
          result.status !== 'interrupted' &&
          result.status !== 'cancelled' &&
          result.status !== 'missing'
        ) {
          throw new Error(`Restart recovery left turn ${subject.turnId} non-terminal.`);
        }
        if ('id' in result && result.error?.code === 'worker_governance_restart_recovery') {
          const readDb = openAdmittedWorkspaceReadDb(dataRoot, workspaceIdForOwner(result.owner));
          try {
            appendRecoveredTurnObservation(
              readDb,
              result,
              anchored ? 'anchored-cleanup' : 'pre-anchor'
            );
          } finally {
            readDb.sqlite.close();
          }
        }
        return { status: result.status };
      },
    };
    const classifyCheckpoint = async () => {
      const pending = checkpoint();
      if (!pending) return 'complete' as const;
      return classifyDirectTaskCheckpointAfterSchedulerRecovery({
        coreDb,
        store,
        workspaceDb,
        checkpoint: pending,
      });
    };
    return {
      owner,
      recoveryInput,
      backendSpies,
      classifyCheckpoint,
      replayConversation() {
        const app = createApp({
          coreDb,
          dataRoot,
          store,
          turnExecutor: runtime.turnExecutor,
          localUserId: FIXTURE_LOCAL_USER_ID,
          nanoHostStorage,
          agentManifests: [setup.manifest],
          gatewayConfig,
          providerRegistry,
          openKitConfig: { defaults: { defaultAgentId: setup.manifest.id } },
        });
        return app.request(
          ...operationRequest(
            'conversation.submit',
            { workspaceId: DEMO_WORKSPACE_ID, threadId: DEMO_THREAD_ID },
            { body: conversationPayload }
          )
        );
      },
      async runBootAndMaintenance(hooks?: {
        afterBootScheduler?: () => Promise<void>;
        beforeCheckpoint?: () => Promise<void>;
      }) {
        await runSchedulerRestartRecovery(coreDb, recoveryInput);
        await hooks?.afterBootScheduler?.();
        await classifyNanoHostAttemptsAfterRestart(coreDb, recoveryInput);
        // Boot attempts checkpoint classification first; unresolved anchors retry after maintenance.
        await classifyCheckpoint().catch(() => undefined);
        await runSchedulerRecoveryMaintenance(coreDb, recoveryInput);
        await runNanoHostAttemptRecoveryMaintenance(coreDb, recoveryInput);
        await hooks?.beforeCheckpoint?.();
        return classifyCheckpoint();
      },
    };
  };

  return {
    dataRoot,
    targetRequestId,
    turnId,
    attemptId,
    originalAttempt,
    originalPackage,
    originalRoot,
    originalSteps,
    predecessorAttemptId,
    predecessorAgentSessionId,
    get coreDb() {
      return coreDb;
    },
    get workspaceDb() {
      return workspaceDb;
    },
    get store() {
      return store;
    },
    get nanoHostOwner() {
      return nanoHostStorage.value.owner;
    },
    roots,
    steps,
    checkpoint,
    backendSession,
    rawBackendRow,
    residentEvidenceSnapshot,
    reopen,
    buildProductionRecovery,
    hostSends,
    prepareCleanupCalls,
    claimedCleanupCalls,
    assertZeroHostEffects(backendSpies: ReadonlyArray<{ mock: { calls: unknown[][] } }>) {
      expect(hostSends).toEqual([]);
      expect(claimedCleanupCalls).toEqual([]);
      for (const spy of backendSpies) expect(spy).not.toHaveBeenCalled();
    },
  };
}
