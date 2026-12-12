// openkit-test-platform: posix
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { expect, it } from 'vitest';
import { openNanoHostAgentSessionBinding } from '../runtime/nanohost-harness.js';
import {
  mutateAdmittedTestNanoHost,
  openAdmittedTestNanoHost,
  readAdmittedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import { createDemoStore, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { recordTestNativeRuntimeTarget } from '../test-support/native-environment.js';
import { createTestHarnessOnReadySandbox } from '../test-support/sandbox-volume-fixture.js';
import {
  createTestCoreDb,
  createTestWorkspaceDb,
  disposeTestStore,
} from '../test-support/store.js';
import {
  beginSandboxStopInTransaction,
  completeSandboxStopAtomicInTransaction,
} from './sandbox-stop-atomic.js';
import {
  agentSessionRuntimeBindings,
  harnessInstanceRecords,
} from './schema/nanohost-harness-runtime.js';
import {
  initialWorkspaceAgentScope,
  stoppedChatAgentScopes,
  writeAgentScopes,
} from './workspace-agent-native.js';
import { drainWorkspaceAgents } from './workspace-agent-transitions.js';
import { readWorkspaceDrainCensus } from './workspace-lifecycle.js';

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
    drainWorkspaceAgents(db.sqlite, db.workspaceId);
    drainWorkspaceAgents(db.sqlite, db.workspaceId);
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
    await openNanoHostAgentSessionBinding(writer, {
      agentSessionCompatibilityKey: 'b'.repeat(64),
      agentSessionId: testEntityId('as', 'thread-stop'),
      agentSessionRuntimeBindingId: 'binding',
      effectiveSetupGeneration: 1,
      harnessInstanceId,
      threadId: testEntityId('th', 'thread-stop'),
      timestamp,
      workspaceId: DEMO_WORKSPACE_ID,
    });
    mutateAdmittedTestNanoHost(core, (sqlite) => {
      const native = drizzle(sqlite);
      native
        .update(agentSessionRuntimeBindings)
        .set({ lifecycleState: 'active', currentAttemptId: 'attempt', currentTurnId: 'turn' })
        .run();
      native.update(harnessInstanceRecords).set({ activeTurnCount: 1 }).run();
    });
    const read = () =>
      readAdmittedTestNanoHost(core, (sqlite) => {
        const native = drizzle(sqlite);
        return {
          harness: native.select().from(harnessInstanceRecords).get(),
          bindings: native.select().from(agentSessionRuntimeBindings).all().length,
        };
      });
    expect(read()).toMatchObject({
      harness: { openSessionCount: 1, activeTurnCount: 1 },
      bindings: 1,
    });
    const stopRequestId = 'a'.repeat(64);
    mutateAdmittedTestNanoHost(core, (sqlite) => {
      beginSandboxStopInTransaction(sqlite, { sandboxRuntimeId, stopRequestId, timestamp });
      for (let i = 0; i < 2; i++)
        completeSandboxStopAtomicInTransaction(sqlite, {
          sandboxBindingRef,
          sandboxRuntimeId,
          originPhysicalEpoch,
          workspaceCleanupReadbackVerified: true,
          proofKind: 'stopped_ack',
          stopRequestId,
          receiptDigest: `sha256:${'b'.repeat(64)}`,
          timestamp,
        });
    });
    expect(read()).toMatchObject({
      harness: { openSessionCount: 0, activeTurnCount: 0 },
      bindings: 0,
    });
  } finally {
    await disposeTestStore(root, core);
  }
});
