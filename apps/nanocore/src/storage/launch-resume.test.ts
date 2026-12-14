// openkit-test-platform: posix
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { recordAgentEnvironmentPackageSnapshot } from '../runtime/aep-snapshot-ledger.js';
import {
  requireExecutableThreadSessionPlan,
  selectThreadSessionPlan,
} from '../runtime/native-resume-selection.js';
import { createTestAgentSetup } from '../test-support/agent-environment.js';
import { createDemoStore, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { resolveAgentEnvironmentPackage } from '../test-support/prepared-agent-environment.js';
import {
  createTestCoreDb,
  createTestWorkspaceDb,
  disposeTestStore,
} from '../test-support/store.js';
import { admitTestThreadRun } from '../test-support/thread-session-report.js';

it('recovers the reported launch, package and attachment after a new run supersedes the live pointers', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'thread-report-'));
  const coreDb = createTestCoreDb(dataRoot);
  const actor = { kind: 'user' as const, id: ensureLocalUser(coreDb) };
  const store = await createDemoStore({ dataRoot });
  const workspaceId = DEMO_WORKSPACE_ID;
  const threadId = (await store.createThread(workspaceId, 'Session reports')).id;
  let db = createTestWorkspaceDb(dataRoot, workspaceId);
  const agentId = 'agent_opencode_server';
  const agentSetup = createTestAgentSetup({ agentId, adapter: 'opencode' });
  const selected = { agentId, runtimeKind: agentSetup.manifest.runtime.kind, adapter: 'opencode' };
  const resume = () => {
    const plan = requireExecutableThreadSessionPlan(
      selectThreadSessionPlan(threadId, selected, db)
    );
    return plan.mode === 'resume' ? plan.resumeSource : null;
  };
  const digest = 'a'.repeat(64);
  const launch = async (key: string, createdAt: string) => {
    const id = testEntityId('launch', key);
    const storage = {
      storageRef: 'wst_00000000-0000-7ac8-9f6c-13552db6aa87',
      workSlotRef: key,
      attachmentGeneration: 1,
    };
    const turn = await store.createTurn(workspaceId, threadId, 'Run', actor, null, {
      status: 'pending',
      agentId,
      agentAdmission: { threadId, scopeKind: 'chat', scopeRef: threadId, originalKey: key },
    });
    const environmentPackage = await resolveAgentEnvironmentPackage({
      coreDb,
      agentSetup,
      launchId: id,
      triggerActor: actor,
      backend: { kind: 'openshell' },
      turn,
      turnInput: 'Run',
      captureCoverage: { scope: 'server', value: 'off' },
      workspaceCwd: '/workspace',
      workspaceRoots: [],
    });
    await recordAgentEnvironmentPackageSnapshot(db, { environmentPackage, createdAt });
    return {
      id,
      storage,
      snapshotId: environmentPackage.snapshotId,
      turnId: turn.id,
      ...admitTestThreadRun(db, threadId, turn.id, id, {
        environmentPackageSnapshotId: environmentPackage.snapshotId,
        retainedStorage: storage,
      }),
    };
  };
  try {
    const first = await launch('first', '2026-10-17T15:00:00.000Z');
    expect(resume()).toBeNull();
    first.report(digest);
    first.finish();
    await launch('other', '2026-10-17T15:00:00.000Z');
    db.sqlite.close();
    db = createTestWorkspaceDb(dataRoot, workspaceId);
    expect(resume()).toMatchObject({
      id: first.id,
      environmentPackageSnapshotId: first.snapshotId,
      retainedStorage: first.storage,
      nativeHandleDigest: digest,
    });
    const binding = JSON.parse(
      db.sqlite
        .prepare('SELECT record_json FROM control_threads WHERE id=?')
        .pluck()
        .get(threadId) as string
    ).threadBinding;
    expect(binding.priorRunReport).toEqual({ runId: `run-${first.turnId}` });
    expect(binding).not.toHaveProperty('participantClaimRef');
    const report = JSON.parse(
      db.sqlite
        .prepare('SELECT intent_json FROM lifecycle_original_commits WHERE original_key=?')
        .pluck()
        .get(`turn-session-report:run-${first.turnId}`) as string
    );
    expect(report).toMatchObject({
      launchId: first.id,
      packageSnapshotId: first.snapshotId,
      retainedStorage: first.storage,
    });
    db.sqlite
      .prepare(
        "UPDATE lifecycle_original_commits SET intent_json=json_set(intent_json,'$.sandboxAdmission.dbGeneration',2) WHERE request_id=? AND edge_id='T1'"
      )
      .run(first.turnId);
    expect(resume).toThrow(/unproved/);
  } finally {
    await disposeTestStore(dataRoot, db, coreDb);
  }
});
