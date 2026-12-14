import { describe, expect, it, vi } from 'vitest';
import {
  createInMemoryRuntimeConfigSnapshot,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import { ProviderRegistry } from '../providers/registry.js';
import { readOriginalNanoHostEffectCensus } from '../runtime/nanohost-create-journal.js';
import { subscribeSchedulerCapacityWake } from '../runtime/scheduler-capacity-wake.js';
import { startSchedulerDispatchRetryService } from '../runtime/scheduler-dispatch-service.js';
import { listWorkerBackendSessions } from '../runtime/worker-backend-sessions.js';
import { getWorkerCheckpoint } from '../runtime/worker-checkpoints.js';
import { hasWorkerCheckpointNeverSubmittedProof } from '../runtime/worker-recovery.js';
import {
  listSchedulerAdmissionEntriesForWorkspace,
  requireSchedulerAdmissionEntry,
} from '../scheduler-records.js';
import { readAdmittedTestNanoHost } from '../test-support/admitted-nanohost.js';
import { createTestGatewayConfig } from '../test-support/agent-environment.js';
import { DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { FIXTURE_LOCAL_USER_ID } from '../test-support/local-user.js';
import { createS5LiveCoreFixture as createS5LiveAppFixture } from '../test-support/native-task-admission.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { workerCollectionOperations } from './control-store-input.js';
import { inspectAcceptedNanoHostFinalInDb } from './core-journal-native.js';
import { openAdmittedWorkspaceReadDb } from './db.js';
import { readWorkObservations } from './work-observations.js';

const REQ = (suffix: string) => `019af588-0000-7000-8000-${suffix.padStart(12, '0')}`;

/** Compose the live S5 witness at the owner seam without the retired cold-recovery harness. */
async function createS5LiveCoreFixture(
  register: Parameters<typeof createS5LiveAppFixture>[0],
  seed: string,
  options: Parameters<typeof createS5LiveAppFixture>[3] = {}
) {
  const providerRegistry = new ProviderRegistry([
    {
      defaultModel: 'openai/gpt-5.2',
      displayName: 'S5 witness inference provider',
      id: 'agent-openrouter',
      kind: 'local',
      models: ['openai/gpt-5.2'],
    },
  ]);
  const live = await createS5LiveAppFixture(
    register,
    seed,
    {
      registerMembership: (coreDb) =>
        recordWorkspaceOwnerMembership({
          coreDb,
          ownerUserId: FIXTURE_LOCAL_USER_ID,
          workspaceId: DEMO_WORKSPACE_ID,
        }),
      providerRegistry,
    },
    options
  );
  return {
    ...live,
    providerRegistry,
    readBackendSessions: () =>
      readAdmittedTestNanoHost(live.coreDb, (sqlite) => listWorkerBackendSessions({ sqlite })),
  };
}

describe('S5 Step 3: M5 recovery, product close, and S1 HP16 pre-effect control', () => {
  it('admits the next FIFO Turn after acknowledged ordinary release of an accepted final at N=1 [S5-ORDINARY-RELEASE / S5-FIFO-WAKE]', async () => {
    const cleanups: Array<() => Promise<void>> = [];
    const register = (fn: () => Promise<void>) => cleanups.push(fn);
    let entered: { attemptId: string; fenceRef: string } | undefined;
    const resume = Promise.withResolvers<void>();
    try {
      const live = await createS5LiveCoreFixture(register, 'accepted-final-fifo', {
        beforeTerminalScopeRelease: async (attemptId, fenceRef) => {
          entered = { attemptId, fenceRef };
          await resume.promise;
        },
      });
      const original = await live.startTask(
        REQ('210'),
        'Retain the accepted final before ordinary release'
      );
      const handle = live.native.executionFor(original);
      await handle.launched.promise;
      const [attempt] = live.readOpenAttempts();
      expect(attempt?.turnId).toBe(original);
      const thread = await live.store.createThread(
        DEMO_WORKSPACE_ID,
        'Waiting for accepted final closeout'
      );
      const next = await live.startTask(
        REQ('211'),
        'FIFO successor of accepted final',
        DEMO_WORKSPACE_ID,
        thread.id
      );
      const [entry] = listSchedulerAdmissionEntriesForWorkspace(live.coreDb, {
        workspaceId: DEMO_WORKSPACE_ID,
        statuses: ['queued'],
      });
      expect(entry).toMatchObject({ turnId: next, status: 'queued' });
      const queued = () =>
        requireSchedulerAdmissionEntry(live.coreDb, entry!.queueEntryId, {
          workspaceId: DEMO_WORKSPACE_ID,
        });
      let wakes = 0;
      const unsubscribe = subscribeSchedulerCapacityWake(live.coreDb.dataRoot, () => {
        wakes += 1;
      });
      register(async () => {
        unsubscribe();
      });
      const retry = startSchedulerDispatchRetryService({
        coreDb: live.coreDb,
        store: live.store,
        turnExecutor: live.native.executor,
        executionBackend: live.native.executor.executionBackend!,
        intervalMs: 30_000,
        setInterval: () => 0,
        clearInterval: () => {},
        runtimeConfigSnapshot: () =>
          createInMemoryRuntimeConfigSnapshot({
            dataRoot: live.coreDb.dataRoot,
            agentManifests: [live.setup.manifest],
            gatewayConfig: createTestGatewayConfig(),
            providerRegistry: live.providerRegistry,
            workspaceConfigs: loadRuntimeConfig(live.coreDb.dataRoot).workspaceConfigs,
            openKitConfig: {},
          }),
      });
      register(async () => {
        retry.stop();
      });
      await retry.runOnce();
      expect(queued()).toEqual(entry);
      handle.completion.resolve();
      await vi.waitFor(
        () => {
          const session = live
            .readBackendSessions()
            .find((session) => session.attemptId === attempt!.attemptId);
          expect({
            entered: !!entered,
            turn: live.store.getTurnById(original).status,
            state: session?.state,
            phase: live.readOpenAttempts().find((row) => row.attemptId === attempt!.attemptId)
              ?.phase,
            release: live.native.executor.releaseResults.at(-1)?.state,
          }).toMatchObject({ entered: true });
        },
        { timeout: 8_000 }
      );
      const { fenceRef } = entered!;
      expect(entered!.attemptId).toBe(attempt!.attemptId);
      expect(
        live.readBackendSessions().find(({ attemptId }) => attemptId === attempt!.attemptId)?.state
      ).toBe('cleaned');
      expect(live.store.getTurnById(original).status).toBe('completed');
      expect(
        readAdmittedTestNanoHost(
          live.coreDb,
          (sqlite) =>
            inspectAcceptedNanoHostFinalInDb(live.coreDb, sqlite, attempt!.attemptId).state
        )
      ).toBe('settled');
      const coreReceipt = () =>
        live.coreDb.sqlite
          .prepare(`SELECT state FROM control_execution_steps
        WHERE execution_id=? AND step_id='worker-terminal-release'`)
          .pluck()
          .get(attempt!.attemptId);
      expect(coreReceipt()).toBeUndefined();
      await retry.runOnce();
      expect(queued()).toEqual(entry);
      expect(wakes).toBe(0);
      expect(live.native.executor.launches).toBe(1);
      const workspace = openAdmittedWorkspaceReadDb(live.coreDb.dataRoot, DEMO_WORKSPACE_ID);
      try {
        const census = readOriginalNanoHostEffectCensus(workspace, attempt!);
        for (const operation of workerCollectionOperations) {
          expect(
            census?.leaves
              .filter(({ original: step }) => step.carriage.operation === operation)
              .map(({ original: step }) => [step.control.kind, step.state])
          ).toEqual([['collect', 'completed']]);
        }
        expect(
          census?.leaves.find(({ original: step }) => step.carriage.operation === 'worker.release')
            ?.original.control.outputRefs
        ).toEqual([fenceRef]);
        expect(
          readWorkObservations(workspace, { threadId: DEMO_THREAD_ID, turnId: original }).some(
            (observation) => observation.type === 'worker.collection-lost'
          )
        ).toBe(false);
      } finally {
        workspace.sqlite.close();
      }
      resume.resolve();
      await vi.waitFor(
        () => {
          expect(coreReceipt()).toBe('completed');
          expect(wakes).toBe(1);
          expect(queued()).toMatchObject({ queueEntryId: entry!.queueEntryId, status: 'admitted' });
        },
        { timeout: 10_000 }
      );
      expect(live.readOpenAttempts().some((current) => current.turnId === next)).toBe(true);
      await live.native.executionFor(next).launched.promise;
    } finally {
      resume.resolve();
      for (const cleanup of cleanups.reverse()) await cleanup();
    }
  }, 45_000);

  // ---------------------------------------------------------------------------
  // S1 HP16 interaction control (accepted S1 card: local `cleaned` & never-submitted proof)
  // ---------------------------------------------------------------------------
  it('S5-M5-HP16-PRE-EFFECT-CONTROL: accepts only S1 HP16 locally cleaned unused anchors via hasWorkerCheckpointNeverSubmittedProof and excludes contacted originals', async () => {
    const cleanups: Array<() => Promise<void>> = [];
    try {
      const live = await createS5LiveCoreFixture((fn) => cleanups.push(fn), 'hp16-control');
      const turnId = await live.startTask(REQ('111'), 'S5 HP16 contacted exclusion control');
      await live.native.executionFor(turnId).launched.promise;
      const attempt = live.readOpenAttempts()[0]!;
      const backend = live.readBackendSessions()[0]!;
      expect(attempt.operationId).not.toBeNull();
      expect(backend.state).not.toBe('cleaned');
      const workspace = openAdmittedWorkspaceReadDb(live.dataRoot, attempt.workspaceId);
      try {
        const checkpoint = getWorkerCheckpoint(
          workspace,
          attempt.workspaceId,
          attempt.threadId,
          turnId
        );
        expect(checkpoint).not.toBeNull();
        // Pass the HP16 input shape so this decides the retained attempt, not the loop stage.
        expect(
          hasWorkerCheckpointNeverSubmittedProof(live.coreDb, live.store, workspace, {
            ...checkpoint!,
            goalId: null,
            taskId: null,
            iteration: 0,
            stage: 'running_worker',
            stopReason: null,
          })
        ).toBe(false);
      } finally {
        workspace.sqlite.close();
      }
    } finally {
      for (const fn of cleanups.reverse()) await fn();
    }
  }, 60_000);
});
