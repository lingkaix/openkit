// openkit-test-platform: posix
/**
 * Contract test for the member-close boundary in docs/core/sandbox.md (Shared-Sandbox Lifecycle
 * And Failure): a normal Sandbox participant close releases only that participant's open-session
 * capacity, a warm successor turnover disposes the exact predecessor member, and neither close
 * requires Sandbox deletion. lifecycle-contract.json thread_binding admits at most one harness
 * session at a time and participant_contract.admission requires count(Claimed or Closing) < N, so
 * the next Task in the same Thread stays queued for capacity while the exact member close
 * acknowledgement is outstanding and starts only after that close settles.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { StartTaskModeResponseSchema } from '@openkit/app-api-schemas';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createInMemoryRuntimeConfigSnapshot,
  createRuntimeConfigManager,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import { ProviderRegistry } from '../providers/registry.js';
import { startSchedulerDispatchRetryService } from '../runtime/scheduler-dispatch-service.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import {
  currentAdmittedTestNanoHostStorage,
  mutateAdmittedTestNanoHost,
  openAdmittedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import {
  createTestAgentSetup,
  createTestGatewayConfig,
} from '../test-support/agent-environment.js';
import { createAppWithWorkspaceAuthority } from '../test-support/app.js';
import { createDemoStore, DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { ensureLocalUser, FIXTURE_LOCAL_USER_ID } from '../test-support/local-user.js';
import { admitTestNativeEnvironment } from '../test-support/native-environment.js';
import { createNativeTaskAdmissionFixture } from '../test-support/native-task-admission.js';
import { operationRequest } from '../test-support/operation-request.js';
import { setTestNanoHostSandboxSlots } from '../test-support/sandbox-volume-records.js';
import { createTestCoreDb, disposeTestStore } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';

const MODEL_A = 'openai/gpt-5.2';
const AGENT_A = 'agent_member_close_a';

function agentSetup(agentId: string, logicalModelId: string) {
  return createTestAgentSetup({
    agentId,
    logicalModelId,
    privateRoute: { providerProfileId: 'agent-openrouter', providerModel: logicalModelId },
    requiredCapabilities: ['trusted-worker-inference-relay'],
  });
}

function gatewayConfig() {
  return createTestGatewayConfig({
    logicalModelId: MODEL_A,
    privateRoute: { providerProfileId: 'agent-openrouter', providerModel: MODEL_A },
  });
}

async function createMemberCloseFixture(input: { holdClose: boolean }) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-member-close-next-task-'));
  const coreDb = createTestCoreDb(dataRoot);
  ensureLocalUser(coreDb);
  await openAdmittedTestNanoHost(coreDb);
  const store = await createDemoStore({ dataRoot, knowledge: [] });
  recordWorkspaceOwnerMembership({
    coreDb,
    workspaceId: DEMO_WORKSPACE_ID,
    ownerUserId: FIXTURE_LOCAL_USER_ID,
  });

  const setupA = agentSetup(AGENT_A, MODEL_A);
  const gateway = gatewayConfig();
  const providerRegistry = new ProviderRegistry([
    {
      id: 'agent-openrouter',
      displayName: 'Member close witness provider',
      kind: 'local',
      models: [MODEL_A],
    },
  ]);
  const config = createRuntimeConfigManager({
    dataRoot,
    initialSnapshot: createInMemoryRuntimeConfigSnapshot({
      ...loadRuntimeConfig(dataRoot),
      agentManifests: [setupA.manifest],
      gatewayConfig: gateway,
      providerRegistry,
      openKitConfig: {
        defaults: { defaultAgentId: setupA.manifest.id },
        nanohost: { maxActiveTurnsPerSandbox: 1 },
      },
    } as unknown as Parameters<typeof createInMemoryRuntimeConfigSnapshot>[0]),
  });

  const terminalReleaseEntered = Promise.withResolvers<void>();
  const releaseTerminalScopes = Promise.withResolvers<void>();
  const releaseClose = Promise.withResolvers<void>();
  let closeDispatched = false;
  let firstLaunchId: string | undefined;
  let holdFirstTerminalRelease = true;
  const native = await createNativeTaskAdmissionFixture(coreDb, store, {
    readRuntimeConfig: () => config.current(),
    beforeTerminalScopeRelease: async () => {
      if (!holdFirstTerminalRelease) return;
      holdFirstTerminalRelease = false;
      terminalReleaseEntered.resolve();
      await releaseTerminalScopes.promise;
    },
    afterHarnessQueue: async (command) => {
      if (command.operation === 'session.open' && !firstLaunchId)
        firstLaunchId = String((command.body as { launchId?: unknown }).launchId);
      if (
        command.operation === 'session.close' &&
        (command.body as { launchId?: unknown }).launchId === firstLaunchId
      ) {
        closeDispatched = true;
        if (!input.holdClose) return;
        await releaseClose.promise;
      }
    },
  });
  await mutateAdmittedTestNanoHost(coreDb, (sqlite) => {
    admitTestNativeEnvironment({ sqlite }, setupA.manifest);
    // Two Host slots isolate the thread-exact closing-member admission guard: with a free
    // slot the successor would start elsewhere unless the exact closing member blocks it.
    setTestNanoHostSandboxSlots(sqlite, 'target_local', 2);
  });
  const admittedNanoHost = currentAdmittedTestNanoHostStorage(coreDb);
  if (!admittedNanoHost) throw new Error('Member close witness lacks admitted NanoHost storage.');
  const nanoHostStorage = { state: 'ready' as const, value: admittedNanoHost };
  const executor = native.executor;
  const backend = executor.executionBackend;
  if (!backend) throw new Error('Member close witness requires the real execution backend.');

  const app = createAppWithWorkspaceAuthority({
    coreDb,
    dataRoot,
    store,
    nanoHostStorage,
    turnExecutor: executor,
    runtimeConfigManager: config,
    fileAdmission: native.fileAdmission,
    workerControlGateway: native.workerControlGateway,
  });
  // The production re-drive owner for queued admissions. The periodic timer is inert here; the
  // process-local capacity wake that the exact member close settlement publishes re-runs the
  // dispatch, the same fast path the production service takes.
  const retryService = startSchedulerDispatchRetryService({
    coreDb,
    store,
    turnExecutor: executor,
    executionBackend: backend,
    runtimeConfigSnapshot: () => config.current(),
    intervalMs: 30_000,
    setInterval: () => null,
    clearInterval: () => undefined,
  });

  const startTask = async (requestId: string, agentId: string) => {
    const response = await app.request(
      ...operationRequest(
        'task.start',
        { workspaceId: DEMO_WORKSPACE_ID, threadId: DEMO_THREAD_ID },
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            requestId,
            input: 'Implement a focused change and run its tests.',
            agentId,
          }),
        }
      )
    );
    expect(response.status, await response.clone().text()).toBe(202);
    return StartTaskModeResponseSchema.parse(await response.json());
  };

  const cleanup = async () => {
    releaseTerminalScopes.resolve();
    releaseClose.resolve();
    retryService.stop();
    await native.restore();
    await shutdownControlStoreWorkerClient();
    await disposeTestStore(dataRoot, coreDb);
  };

  return {
    app,
    cleanup,
    closeDispatched: () => closeDispatched,
    coreDb,
    executor,
    native,
    releaseClose,
    releaseTerminalScopes,
    startTask,
    store,
    terminalReleaseEntered,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('task member closeout', () => {
  it('holds the next Task in the same Thread until the reused member close acknowledgement settles', async () => {
    const fixture = await createMemberCloseFixture({ holdClose: true });
    let secondExecution: ReturnType<typeof fixture.native.executionFor> | undefined;
    try {
      const first = await fixture.startTask('0190f4c8-1000-7000-8000-000000000001', AGENT_A);
      const firstExecution = fixture.native.executionFor(first.turn.id);
      await firstExecution.launched.promise;
      firstExecution.completion.resolve();
      // The first Turn is terminal once closeout reaches its scope release; the exact member
      // close is durably dispatched in closeout before that release, and its peer
      // acknowledgement is held outstanding here.
      await fixture.terminalReleaseEntered.promise;
      fixture.releaseTerminalScopes.resolve();
      await vi.waitFor(() => expect(fixture.closeDispatched()).toBe(true), { timeout: 10_000 });
      const second = await fixture.startTask('0190f4c8-1000-7000-8000-000000000002', AGENT_A);
      expect(second.turn.threadId).toBe(first.turn.threadId);
      secondExecution = fixture.native.executionFor(second.turn.id);
      void secondExecution.execution.catch(() => undefined);

      // thread_binding admits at most one harness session at a time and the admission contract
      // counts a Closing participant against capacity: while the exact member close
      // acknowledgement is outstanding the successor stays queued and does not start. The
      // bounded window is far wider than the in-memory admission-to-launch path the successor
      // would otherwise take.
      const holdDeadline = Date.now() + 1_500;
      while (Date.now() < holdDeadline) {
        expect(fixture.executor.launches).toBe(1);
        await sleep(25);
      }
      expect({
        memberCloseOutstanding: fixture.closeDispatched(),
        nextTaskStarted: fixture.executor.launches >= 2,
      }).toEqual({
        memberCloseOutstanding: true,
        nextTaskStarted: false,
      });

      // Once the exact session.close acknowledgement settles, the predecessor member is
      // disposed, its open-session capacity releases, and the queued successor starts.
      fixture.releaseClose.resolve();
      await vi.waitFor(() => expect(fixture.executor.launches).toBeGreaterThanOrEqual(2), {
        timeout: 15_000,
      });
      await secondExecution.launched.promise;
      secondExecution.completion.resolve();
      await secondExecution.execution.catch(() => undefined);
    } finally {
      fixture.releaseClose.resolve();
      fixture.releaseTerminalScopes.resolve();
      if (secondExecution) secondExecution.completion.resolve();
      await fixture.cleanup();
    }
  }, 45_000);

  it('control: the first Task completes through its ordinary closeout', async () => {
    const fixture = await createMemberCloseFixture({ holdClose: false });
    try {
      const first = await fixture.startTask('0190f4c8-2000-7000-8000-000000000001', AGENT_A);
      const firstExecution = fixture.native.executionFor(first.turn.id);
      await firstExecution.launched.promise;
      firstExecution.completion.resolve();
      await fixture.terminalReleaseEntered.promise;
      fixture.releaseTerminalScopes.resolve();
      await vi.waitFor(async () => {
        const replay = await fixture.startTask('0190f4c8-2000-7000-8000-000000000001', AGENT_A);
        expect(replay.state).toBe('completed');
      });
    } finally {
      fixture.releaseTerminalScopes.resolve();
      await fixture.cleanup();
    }
  }, 30_000);
});
