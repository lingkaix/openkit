// Contract: docs/core/runtime-model.md: missing durable captureCoverage on a persisted Turn
// refuses startTurn with recovery_required and zero backend calls without falling back to
// current live server capture settings.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { WorkerGovernanceTurnExecutor } from '../runtime/worker-governance-turn-executor.js';
import { createTestAgentSetup } from '../test-support/agent-environment.js';
import { createDemoStore } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import {
  ensureLocalUser,
  FIXTURE_LOCAL_USER_ID as LOCAL_USER_ID,
} from '../test-support/local-user.js';
import { closeTestCoreDb, createTestCoreDb } from '../test-support/store.js';
import {
  createAssignedTurn,
  DEFAULT_WORKER_THREAD_ID,
  DEFAULT_WORKER_WORKSPACE_ID,
  FakeWorkerGovernanceBackend,
  openTestWorkspaceDb,
  startWithExecutorAttempt,
} from '../test-support/worker-governance-executor.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { FileStorageAdmission } from './artifacts/file-admission.js';
import { shutdownControlStoreWorkerClient } from './control-store-worker-client.js';

describe('worker captureCoverage fail-closed history', () => {
  it('rejects missing durable capture history without falling back to current settings or launching', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-missing-capture-'));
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
      'Reject missing binding'
    );
    await shutdownControlStoreWorkerClient();
    const retainedDb = openTestWorkspaceDb(coreDb);
    try {
      retainedDb.sqlite
        .prepare(
          "UPDATE control_turns SET revision=revision+1, record_json=json_remove(record_json, '$.captureCoverage') WHERE id=?"
        )
        .run(turn.id);
    } finally {
      retainedDb.sqlite.close();
    }
    store.setLiveCaptureCoverage({ scope: 'server', value: 'on' });
    const backend = new FakeWorkerGovernanceBackend();
    const executor = new WorkerGovernanceTurnExecutor({
      now: () => new Date().toISOString(),
      fileAdmission: new FileStorageAdmission(dataRoot, () => 0n),
      backend,
      coreDb,
      environmentBackend: { kind: 'openshell' },
    });

    await expect(
      startWithExecutorAttempt(
        coreDb,
        executor,
        store,
        turn,
        testEntityId('launch', 'as_missing_capture'),
        new Date().toISOString(),
        'Reject missing binding',
        {
          agentSetup: createTestAgentSetup(),
          requestId: '00000000-0000-4000-8000-000000000299',
          triggerActor: turn.triggerActor,
          workspaceRoots: [],
        }
      )
    ).rejects.toMatchObject({ code: 'recovery_required' });
    expect(backend.calls).toEqual([]);
  });
});
