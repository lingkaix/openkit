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
import { selectThreadNativeResumeSource } from './native-resume-selection.js';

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
  const resume = () =>
    selectThreadNativeResumeSource(threadId, testEntityId('as', 'successor'), selected, db);
  const digest = 'a'.repeat(64);
  const launch = async (key: string, createdAt: string) => {
    const id = testEntityId('as', key);
    const storage = {
      storageRef: 'wst_00000000-0000-7ac8-9f6c-13552db6aa87',
      workSlotRef: key,
      attachmentGeneration: 1,
    };
    await store.createAgentSession({
      id,
      workspaceId,
      threadId,
      agentId,
      status: 'ready',
      message: null,
      createdAt,
      updatedAt: createdAt,
      nativeHandleDigest: digest,
      retainedStorage: storage,
    });
    const turn = await store.createTurn(workspaceId, threadId, 'Run', actor, null, {
      status: 'pending',
      agentSessionId: id,
      agentId,
      agentAdmission: { threadId, scopeKind: 'chat', scopeRef: threadId, originalKey: key },
    });
    const environmentPackage = await resolveAgentEnvironmentPackage({
      coreDb,
      agentSetup,
      agentSessionId: id,
      triggerActor: actor,
      backend: { kind: 'openshell' },
      turn,
      turnInput: 'Run',
      captureCoverage: { scope: 'server', value: 'off' },
      workspaceCwd: '/workspace',
      workspaceRoots: [],
    });
    await recordAgentEnvironmentPackageSnapshot(db, { environmentPackage, createdAt });
    await store.updateAgentSession(id, {
      environmentPackageSnapshotId: environmentPackage.snapshotId,
    });
    return { id, storage, ...admitTestThreadRun(db, threadId, turn.id, id) };
  };
  try {
    const first = await launch('first', '2026-10-17T15:00:00.000Z');
    expect(resume()).toBeNull();
    first.report(digest);
    first.finish();
    await store.updateAgentSession(first.id, { status: 'closed' });
    const delayed = await launch('delayed', '2026-10-17T15:00:00.000Z');
    delayed.finish();
    await store.updateAgentSession(delayed.id, { status: 'closed' });
    expect(resume()?.id).toBe(first.id);
    const latest = await launch('latest', '2026-10-16T15:00:00.000Z');
    delayed.report(digest);
    expect(resume()?.id).toBe(first.id);
    latest.report(digest);
    latest.finish();
    await store.updateAgentSession(latest.id, { status: 'closed' });
    expect(resume()).toMatchObject({ id: latest.id, retainedStorage: latest.storage });
    expect(
      selectThreadNativeResumeSource(
        threadId,
        testEntityId('as', 'successor'),
        { ...selected, adapter: 'codex' },
        db
      )
    ).toBeNull();
  } finally {
    await disposeTestStore(dataRoot, db, coreDb);
  }
});
