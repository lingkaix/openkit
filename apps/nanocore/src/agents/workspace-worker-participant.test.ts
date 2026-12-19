import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  createInMemoryRuntimeConfigSnapshot,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import { ProviderRegistry } from '../providers/registry.js';
import { listOpenSchedulerExecutionAttempts } from '../runtime/execution-attempt-records.js';
import { startSchedulerDispatchRetryService } from '../runtime/scheduler-dispatch-service.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import {
  currentAdmittedTestNanoHostStorage,
  mutateAdmittedTestNanoHost,
  openAdmittedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import {
  createTestAgentSetup,
  createTestGatewayConfig,
} from '../test-support/agent-environment.js';
import { createAppWithLocalIdentity as createApp } from '../test-support/app.js';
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
import { createNativeTaskAdmissionFixture } from '../test-support/native-task-admission.js';
import { operationRequest } from '../test-support/operation-request.js';
import { setTestNanoHostSandboxSlots } from '../test-support/sandbox-volume-records.js';
import { createTestCoreDb, createTestStore, disposeTestStore } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';

it('projects the occupied Worker and removes it after the exact member close without Sandbox deletion', async () => {
  const cleanups: Array<() => Promise<void>> = [];
  const workspaceId = DEMO_WORKSPACE_ID;
  try {
    const providerRegistry = new ProviderRegistry([
      {
        defaultModel: 'openai/gpt-5.2',
        displayName: 'Worker inventory fixture',
        id: 'agent-openrouter',
        kind: 'local',
        models: ['openai/gpt-5.2'],
      },
    ]);
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-s5-live-worker-list-'));
    const coreDb = createTestCoreDb(dataRoot);
    const store = createTestStore({ dataRoot });
    ensureLocalUser(coreDb);
    await seedDemoWorkspace(store, FIXTURE_LOCAL_USER_ID, []);
    recordWorkspaceOwnerMembership({ coreDb, ownerUserId: FIXTURE_LOCAL_USER_ID, workspaceId });
    const setup = createTestAgentSetup({ requiredCapabilities: [] });
    await openAdmittedTestNanoHost(coreDb);
    await admitTestNativeEnvironmentForRoot(coreDb, setup.manifest);
    await recordTestNativeRuntimeTarget(coreDb, 'target_local', { identityId: 'target_local' });
    // Two Host slots isolate the thread-exact closing-member admission guard: with a free
    // slot the successor would start elsewhere unless the exact closing member blocks it.
    await mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
      setTestNanoHostSandboxSlots(sqlite, 'target_local', 2)
    );
    const releaseClose = Promise.withResolvers<void>();
    let firstLaunchId: string | undefined;
    let closeHeld = false;
    const native = await createNativeTaskAdmissionFixture(coreDb, store, {
      afterHarnessQueue: async (command) => {
        if (command.operation === 'session.open' && !firstLaunchId)
          firstLaunchId = String((command.body as { launchId?: unknown }).launchId);
        if (
          command.operation === 'session.close' &&
          (command.body as { launchId?: unknown }).launchId === firstLaunchId
        ) {
          closeHeld = true;
          await releaseClose.promise;
        }
      },
    });
    const fileAdmission = new FileStorageAdmission(dataRoot, () => 0n);
    // Reuse the fixture's admitted NanoHost owner so the active TargetPublicationBarrier stays single-writer.
    const nanoHostStorage = {
      state: 'ready' as const,
      value: currentAdmittedTestNanoHostStorage(coreDb)!,
    };
    const app = createApp({
      coreDb,
      dataRoot,
      store,
      turnExecutor: native.executor,
      fileAdmission,
      localUserId: FIXTURE_LOCAL_USER_ID,
      nanoHostStorage,
      agentManifests: [setup.manifest],
      gatewayConfig: createTestGatewayConfig(),
      providerRegistry,
      openKitConfig: { defaults: { defaultAgentId: setup.manifest.id } },
    });
    const retry = startSchedulerDispatchRetryService({
      coreDb,
      store,
      turnExecutor: native.executor,
      executionBackend: native.executor.executionBackend!,
      intervalMs: 30_000,
      setInterval: () => 0,
      clearInterval: () => {},
      runtimeConfigSnapshot: () =>
        createInMemoryRuntimeConfigSnapshot({
          dataRoot: coreDb.dataRoot,
          agentManifests: [setup.manifest],
          gatewayConfig: createTestGatewayConfig(),
          providerRegistry,
          workspaceConfigs: loadRuntimeConfig(coreDb.dataRoot).workspaceConfigs,
          openKitConfig: {},
        }),
    });
    cleanups.push(async () => {
      retry.stop();
      releaseClose.resolve();
      await native.restore();
      await disposeTestStore(dataRoot, coreDb);
    });
    const live = {
      app,
      setup,
      native,
      closeHeld: () => closeHeld,
      releaseClose,
      async startTask(requestId: string, input: string) {
        const response = await app.request(
          ...operationRequest(
            'task.start',
            { workspaceId, threadId: DEMO_THREAD_ID },
            { body: JSON.stringify({ requestId, input }) }
          )
        );
        if (response.status !== 202) {
          throw new Error(`task.start returned ${response.status}: ${await response.text()}`);
        }
        return ((await response.json()) as { turn: { id: string } }).turn.id;
      },
      readOpenAttempts: () => listOpenSchedulerExecutionAttempts(coreDb),
    };
    const workers = async () => {
      const response = await live.app.request(
        ...operationRequest('worker.list', { workspaceId }, { method: 'POST' })
      );
      expect(response.status).toBe(200);
      return ((await response.json()) as { items: unknown[] }).items;
    };
    expect(await workers()).toEqual([]);
    const requestId = '019af588-0201-7000-8000-000000000001';
    const input = 'Check Worker occupancy';
    const turnId = await live.startTask(requestId, input);
    const turn = live.native.executionFor(turnId);
    await turn.launched.promise;
    const resident = {
      threadId: DEMO_THREAD_ID,
      agentId: live.setup.manifest.id,
      participantState: 'claimed',
    };
    try {
      const inventory = await workers();
      expect(inventory).toMatchObject([{ ...resident, turnOccupied: true }]);
      expect(inventory[0]).not.toHaveProperty('status');
      expect(inventory[0]).not.toHaveProperty('launchId');
    } finally {
      turn.completion.resolve();
      await turn.execution;
    }
    // Closeout dispatches the exact member close, held outstanding here. While the
    // acknowledgement is outstanding the predecessor member is Closing: it still occupies its
    // open-session capacity, so the inventory keeps projecting it and a same-Thread successor
    // stays queued for capacity instead of starting.
    await vi.waitFor(() => expect(live.closeHeld()).toBe(true), { timeout: 10000 });
    await vi.waitFor(() => expect(live.readOpenAttempts()).toEqual([]), { timeout: 10000 });
    await vi.waitFor(
      async () => {
        expect(await workers()).toMatchObject([
          { ...resident, participantState: 'closing', turnOccupied: false },
        ]);
      },
      { timeout: 10000 }
    );
    const secondTurnId = await live.startTask(
      '019af588-0201-7000-8000-000000000002',
      'Continue in the same Thread'
    );
    const secondTurn = live.native.executionFor(secondTurnId);
    void secondTurn.execution.catch(() => undefined);
    const launchesBefore = live.native.executor.launches;
    const holdDeadline = Date.now() + 1_500;
    while (Date.now() < holdDeadline) {
      expect(live.native.executor.launches).toBe(launchesBefore);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    // Once the exact session.close acknowledgement settles, the member is disposed: capacity
    // releases, the inventory stops projecting the predecessor, and the queued successor starts
    // on the retained Sandbox. Neither close requires Sandbox deletion (docs/core/sandbox.md).
    live.releaseClose.resolve();
    await vi.waitFor(() => expect(live.native.executor.launches).toBeGreaterThan(launchesBefore), {
      timeout: 15000,
    });
    await secondTurn.launched.promise;
    await vi.waitFor(
      async () => {
        expect(await workers()).toMatchObject([
          { ...resident, participantState: 'claimed', turnOccupied: true },
        ]);
      },
      { timeout: 10000 }
    );
    expect(live.native.effects.map((x) => x.kind)).not.toContain('sandbox.delete');
    secondTurn.completion.resolve();
    await secondTurn.execution.catch(() => undefined);
    const replay = await live.app.request(
      ...operationRequest(
        'task.start',
        { workspaceId, threadId: DEMO_THREAD_ID },
        { body: JSON.stringify({ requestId, input }) }
      )
    );
    const result = (await replay.json()) as { turn: unknown };
    expect(result).toMatchObject({ turn: { id: turnId, status: 'completed' } });
    expect(result.turn).not.toHaveProperty('launchId');
    expect(live.native.effects.filter((effect) => effect.kind === 'sandbox.create')).toHaveLength(
      1
    );
  } finally {
    for (const cleanup of cleanups.reverse()) await cleanup();
  }
}, 60000);
