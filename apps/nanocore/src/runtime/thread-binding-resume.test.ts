// openkit-test-platform: posix
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createTestAgentSetup } from '../test-support/agent-environment.js';
import { createDemoStore, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import {
  createTestCoreDb,
  createTestWorkspaceDb,
  disposeTestStore,
} from '../test-support/store.js';
import { admitTestThreadRun } from '../test-support/thread-session-report.js';
import { recordAgentEnvironmentPackageSnapshot } from './aep-snapshot-ledger.js';
import { resolveAgentEnvironmentPackage } from './agent-environment.js';
import { selectThreadSessionPlan } from './native-resume-selection.js';

vi.mock('./agent-environment.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./agent-environment.js')>();
  const { withTestPreparedNativeEnvironment } = await import(
    '../test-support/native-environment.js'
  );
  return withTestPreparedNativeEnvironment(actual);
});

it('D20 follows the reporting run across tied and reversed clocks and ignores a late report', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'thread-report-'));
  const coreDb = createTestCoreDb(dataRoot);
  const actor = { kind: 'user' as const, id: ensureLocalUser(coreDb) };
  const store = await createDemoStore({ dataRoot });
  const workspaceId = DEMO_WORKSPACE_ID;
  const threadId = (await store.createThread(workspaceId, 'Session reports')).id;
  const db = createTestWorkspaceDb(dataRoot, workspaceId);
  const agentId = 'agent_opencode_server';
  const agentSetup = createTestAgentSetup({ agentId, adapter: 'opencode' });
  const selected = { agentId, runtimeKind: agentSetup.manifest.runtime.kind, adapter: 'opencode' };
  const resume = () => {
    const plan = selectThreadSessionPlan(threadId, selected, db);
    if (plan.mode === 'refuse') {
      throw new Error(`Unexpected resume refusal: ${plan.reason}: ${plan.message}`);
    }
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
      turnId: turn.id,
      storage,
      ...admitTestThreadRun(db, threadId, turn.id, id, {
        environmentPackageSnapshotId: environmentPackage.snapshotId,
        retainedStorage: storage,
      }),
    };
  };
  try {
    const first = await launch('first', '2026-10-17T15:00:00.000Z');
    expect(selectThreadSessionPlan(threadId, selected, db)).toMatchObject({
      mode: 'fresh',
      reason: 'no_prior_report',
      requestedSession: null,
      sourceReportRunId: null,
      resumeSource: null,
    });
    first.report(digest);
    first.finish();
    const delayed = await launch('delayed', '2026-10-17T15:00:00.000Z');
    delayed.finish();
    expect(resume()?.id).toBe(first.id);
    const latest = await launch('latest', '2026-10-16T15:00:00.000Z');
    delayed.report(digest);
    expect(resume()?.id).toBe(first.id);
    latest.report(digest);
    latest.finish();
    expect(resume()).toMatchObject({ id: latest.id, retainedStorage: latest.storage });
    expect(selectThreadSessionPlan(threadId, { ...selected, adapter: 'codex' }, db)).toMatchObject({
      mode: 'fresh',
      reason: 'agent_or_adapter_switch',
      resumeSource: null,
      sourceReportRunId: `run-${latest.turnId}`,
    });
  } finally {
    await disposeTestStore(dataRoot, db, coreDb);
  }
});
