import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId, deriveEntityId } from '@openkit/protocol';
import { buildWorkerCanonicalTerminalEventRecord as terminalEvent } from '@openkit/worker-protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createInMemoryRuntimeConfigSnapshot,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import { ProviderRegistry } from '../providers/registry.js';
import { currentAdmittedTestNanoHostOwner } from './admitted-nanohost.js';
import { createTestAgentSetup, createTestGatewayConfig } from './agent-environment.js';
import { createDemoStore, DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from './demo-store.js';
import { testEntityId } from './entity-ids.js';
import { ensureLocalUser } from './local-user.js';
import { admitTestNativeEnvironmentForRoot } from './native-environment.js';
import {
  createNativeCommandTurn,
  createNativeTaskAdmissionFixture,
} from './native-task-admission.js';
import { createTestQueueEntry } from './scheduler-admissions.js';
import { createTestCoreDb, disposeTestStore } from './store.js';
import { recordWorkspaceOwnerMembership } from './workspace-membership.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

describe('failTurn not-ready NanoHost read', () => {
  it('reports recovery-required through the turn failure and does not leave it unhandled', async () => {
    const root = mkdtempSync(join(tmpdir(), 'failturn-recovery-required-'));
    const coreDb = createTestCoreDb(root);
    cleanups.push(() => disposeTestStore(root, coreDb));
    const userId = ensureLocalUser(coreDb);
    const store = await createDemoStore({ dataRoot: root, knowledge: [] });
    recordWorkspaceOwnerMembership({
      coreDb,
      workspaceId: DEMO_WORKSPACE_ID,
      ownerUserId: userId,
    });
    const manifest = createTestAgentSetup({
      adapter: 'codex',
      imageRef: `sha256:${'a'.repeat(64)}`,
      requiredCapabilities: ['trusted-worker-inference-relay'],
    }).manifest;
    await admitTestNativeEnvironmentForRoot(coreDb, manifest);
    const configuration = createInMemoryRuntimeConfigSnapshot({
      ...loadRuntimeConfig(root),
      agentManifests: [manifest],
      gatewayConfig: createTestGatewayConfig(),
      openKitConfig: { defaults: { defaultAgentId: manifest.id } },
      providerRegistry: new ProviderRegistry([
        {
          id: 'agent-openrouter',
          displayName: 'Catalog fixture',
          kind: 'local',
          models: ['openai/gpt-5.2'],
        },
      ]),
    });
    const native = await createNativeTaskAdmissionFixture(coreDb, store, {
      readRuntimeConfig: () => configuration,
    });
    let admitted: Awaited<ReturnType<typeof native.admitTurn>> | undefined;
    cleanups.push(async () => {
      await admitted?.cleanup();
      await native.restore();
    });
    const requestId = randomUUID();
    const actor = { kind: 'user', id: userId } as const;
    const turnId = deriveEntityId('tu', [
      JSON.stringify(actor),
      DEMO_WORKSPACE_ID,
      DEMO_THREAD_ID,
      requestId,
      null,
    ]);
    const entry = await createTestQueueEntry(coreDb, {
      backendId: 'nanohost',
      requestId,
      queueEntryId: `failturn-${turnId}`,
      requestedAgentId: manifest.id,
      workspaceId: DEMO_WORKSPACE_ID,
      threadId: DEMO_THREAD_ID,
      turnId,
      text: 'Original Task work',
      triggerActor: actor,
    });
    await createNativeCommandTurn(
      store,
      { requestId, agentId: manifest.id },
      entry.workspaceId,
      entry.threadId,
      'Original Task work',
      actor,
      undefined,
      { turnId, status: 'pending', agentId: manifest.id, executorKind: 'worker' }
    );
    const launchId = allocateEntityId('launch');
    admitted = await native.admitTurn(entry, {
      attemptId: testEntityId('attempt', `failturn-${turnId}`),
      launchId,
      candidateLaunchId: launchId,
    });
    const lineage = native.executor.nativeLineage;
    if (!lineage) throw new Error('admitted turn has no native lineage');
    const finalData = {
      status: 'completed',
      stopReason: 'completed',
      evidenceManifestDigests: {},
    } as const;
    native.outside.transcripts
      .get(lineage.turnId)
      ?.events.push(terminalEvent({ lineage, sequence: 1, data: finalData }));
    const gateway = native.workerControlGateway;
    await gateway.recordFinalStatus({
      authorization: `Bearer ${native.executionFor(turnId).workerControlToken}`,
      tokenFamily: 'worker-control',
      lineage,
      sequence: 1,
      ...finalData,
    });
    for (const harness of native.outside.bindings.values())
      for (const binding of harness.values())
        if (binding.turnId === lineage.turnId) binding.state = 'completed';

    const owner = currentAdmittedTestNanoHostOwner(coreDb);
    if (!owner) throw new Error('Expected the admitted NanoHost owner.');
    const read = vi.spyOn(owner, 'readSnapshot').mockResolvedValue({
      state: 'unavailable',
      owner: 'nanohost',
      reason: 'recovery-required',
    });
    vi.spyOn(gateway, 'recordFinalStatus').mockRejectedValue(new Error('peer final failed'));

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      native.executionFor(turnId).completion.resolve();
      const reported = await native.executionFor(turnId).execution.then(
        () => {
          throw new Error('failTurn resolved without a reported failure');
        },
        (error: unknown) => error
      );
      await new Promise((resolve) => setImmediate(resolve));
      expect(read).toHaveBeenCalledWith('nanohost.worker-final', [lineage]);
      expect(unhandled, 'unhandled rejections').toEqual([]);
      expect(reported).toBeInstanceOf(Error);
      expect((reported as Error).message).toBe('NanoHost fixture read: recovery-required');
      expect((reported as Error).cause).toMatchObject({ message: 'peer final failed' });
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  }, 60_000);
});
