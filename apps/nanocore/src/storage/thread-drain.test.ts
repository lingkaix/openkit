// openkit-test-platform: posix
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { expect, it, vi } from 'vitest';
import { openNanoHostHarnessHandle } from '../runtime/nanohost-harness.js';
import {
  mutateAdmittedTestNanoHost,
  openAdmittedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import { createDemoStore, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { recordTestNativeRuntimeTarget } from '../test-support/native-environment.js';
import { sandboxFixture } from '../test-support/sandbox-fixture.js';
import { createTestHarnessOnReadySandbox } from '../test-support/sandbox-volume-fixture.js';
import {
  createTestCoreDb,
  createTestWorkspaceDb,
  disposeTestStore,
} from '../test-support/store.js';
import { harnessInstanceRecords } from './schema/nanohost-harness-runtime.js';
import { readThreadDrainHarnessCounts } from './test-support/thread-drain.fixture.js';
import {
  initialWorkspaceAgentScope,
  stoppedChatAgentScopes,
  writeAgentScopes,
} from './workspace-agent-native.js';
import { drainWorkspaceAgents } from './workspace-agent-transitions.js';
import { readWorkspaceDrainCensus } from './workspace-lifecycle.js';

const workerThread = vi.hoisted(() => ({ inKernel: false }));
vi.mock('node:worker_threads', async (load) => {
  const actual = await load<typeof import('node:worker_threads')>();
  return {
    ...actual,
    get isMainThread() {
      return !workerThread.inKernel && actual.isMainThread;
    },
  };
});

function runInWorkerContext<T>(fn: () => T): T {
  workerThread.inKernel = true;
  try {
    return fn();
  } finally {
    workerThread.inKernel = false;
  }
}

it('W5 counts an idle chat Agent with no launch and replays its A1 exactly once', async () => {
  const root = mkdtempSync(join(tmpdir(), 'thread-drain-'));
  const core = createTestCoreDb(root);
  const store = await createDemoStore({ dataRoot: root });
  const db = createTestWorkspaceDb(root, DEMO_WORKSPACE_ID);
  try {
    const threadId = (await store.createThread(db.workspaceId, 'Chat Agent')).id;
    const { key, fact } = initialWorkspaceAgentScope(
      db.sqlite,
      db.workspaceId,
      {
        threadId,
        scopeKind: 'chat',
        scopeRef: threadId,
      },
      'Active'
    );
    writeAgentScopes(db.sqlite, threadId, db.workspaceId, { [key]: fact });
    expect(readWorkspaceDrainCensus(db)).toContain(`agent:${key}`);
    runInWorkerContext(() => {
      drainWorkspaceAgents(db.sqlite, db.workspaceId);
      drainWorkspaceAgents(db.sqlite, db.workspaceId);
    });
    expect(readWorkspaceDrainCensus(db)).not.toContain(`agent:${key}`);
    expect(stoppedChatAgentScopes(db.sqlite, db.workspaceId)).toContainEqual({
      scopeKey: key,
      threadId,
      expectedRevision: fact.revision + 1,
    });
  } finally {
    await disposeTestStore(root, db, core);
  }
});

it('S12 clears both Harness counts with the last binding and replays the same Stop', async () => {
  const root = mkdtempSync(join(tmpdir(), 'thread-stop-'));
  const core = createTestCoreDb(root);
  try {
    const timestamp = new Date().toISOString();
    const sandboxRuntimeId = testEntityId('sbxi', 'thread-stop');
    const harnessInstanceId = 'thread-harness';
    const sandboxBindingRef = 'sandbox-binding';
    const originPhysicalEpoch = 'hepoch_019af584-0000-7abc-8123-456789abcdef';
    await recordTestNativeRuntimeTarget(core, 'target', {
      deploymentId: 'deployment',
      physicalEpoch: originPhysicalEpoch,
    });
    const writer = (await openAdmittedTestNanoHost(core)).value.owner;
    await createTestHarnessOnReadySandbox(core, writer, {
      adapterId: 'codex',
      adapterVersion: '0.153.4',
      maxActiveTurns: 1,
      harnessBindingRef: 'harness-binding',
      harnessCompatibilityKey: 'd'.repeat(64),
      harnessInstanceId,
      imageDigest: `sha256:${'f'.repeat(64)}`,
      originPhysicalEpoch,
      sandboxBindingRef,
      sandboxCompatibilityKey: 'a'.repeat(64),
      sandboxIntegrationBindingRef: 'integration',
      sandboxRuntimeId,
      runtimeTargetId: 'target',
      timestamp,
    });
    await openNanoHostHarnessHandle(writer, {
      bindingCompatibilityKey: 'b'.repeat(64),
      launchId: testEntityId('launch', 'thread-stop'),
      harnessHandleId: 'binding',
      effectiveSetupGeneration: 1,
      harnessInstanceId,
      threadId: testEntityId('th', 'thread-stop'),
      timestamp,
      workspaceId: DEMO_WORKSPACE_ID,
    });
    await mutateAdmittedTestNanoHost(core, (sqlite) => {
      const native = drizzle(sqlite);
      native.update(harnessInstanceRecords).set({ activeTurnCount: 1 }).run();
    });
    const read = () => readThreadDrainHarnessCounts(core);
    expect(await read()).toMatchObject({
      harness: { openSessionCount: 1, activeTurnCount: 1 },
      bindings: 1,
    });
    const stopRequestId = 'a'.repeat(64);
    sandboxFixture(core)('stopMember', {
      begin: { sandboxRuntimeId, stopRequestId, timestamp },
      complete: {
        sandboxBindingRef,
        sandboxRuntimeId,
        originPhysicalEpoch,
        workspaceCleanupReadbackVerified: true,
        proofKind: 'stopped_ack',
        stopRequestId,
        receiptDigest: `sha256:${'b'.repeat(64)}`,
        timestamp,
      },
      repeat: true,
    });
    expect(await read()).toMatchObject({
      harness: { openSessionCount: 0, activeTurnCount: 0 },
      bindings: 0,
    });
  } finally {
    await disposeTestStore(root, core);
  }
});
