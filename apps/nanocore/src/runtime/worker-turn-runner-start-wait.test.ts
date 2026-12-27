// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { GatewayModule } from '../composition/gateway.js';
import type { HostsCoreModule } from '../composition/hosts.js';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import { SOURCE_BUILD_WORKER_IMAGE } from '../diagnostics/release-identity.js';
import { createThreadDashboard } from '../history/thread-dashboard.js';
import { workerInputId } from '../history/turn-command-operations.js';
import { createTurnOperations } from '../history/turn-operations.js';
import { getTurn, workspaceHistory } from '../history/work-history.js';
import { createThread, createTurn, recordTurn } from '../history/work-history-writes.js';
import { readWorkerImageEnvironmentOffMain } from '../hosts/nanohost-desired-objects-storage-ops.js';
import {
  mutateNanoHostRuntimeTargetOffMain,
  readNanoHostRuntimeTargetOffMain,
} from '../hosts/nanohost-lifecycle.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { commandInputHash } from '../storage/control-store-input.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import {
  getCoreStorageClient,
  shutdownAllCoreStorageClients,
} from '../storage/core-write-entry.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { copyRoot, disposeCores } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import { seedWorkers, WORKER_AGENT, type WorkerSeed } from '../test-support/outside-host.js';
import { materializeRuntimeImage } from '../worker-environments/worker-environment-preparation.js';
import { readLiveTurnSandboxDrainOffMain } from './execution-turn-storage-ops.js';
import { SHARED_SANDBOX_PARITY_UNAVAILABLE_MESSAGE } from './sandbox-sharing-admission.js';
import { createWorkerHarnessBroker } from './worker-harness-broker.js';
import {
  type WorkerStorageLayout,
  workerStorageLayoutDigest,
} from './worker-storage-binding-records.js';
import { createWorkerTurnRunner } from './worker-turn-runner.js';

const STORE_ID = '0'.repeat(64);
const LAYOUT: WorkerStorageLayout = {
  family: 'openkit-worker',
  version: '1',
  uid: 1000,
  gid: 1000,
  workingDirectory: '/workspace',
  platform: { architecture: 'amd64', os: 'linux' },
  targets: [{ target: '/workspace' }],
};

let provider: ModelProvider;
let seed: WorkerSeed;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
});

afterAll(async () => {
  await shutdownAllCoreStorageClients();
  await disposeCores();
  await provider?.close();
});

async function setupSeededRunner(options: {
  readonly waitForSessionReady: (signal?: AbortSignal) => Promise<void>;
  readonly inspectImage: () => Promise<void>;
  readonly slotCount?: number;
  readonly disconnected?: boolean;
}) {
  seed.needHost();
  const dataRoot = await copyRoot(seed.team.dataRoot);
  const { workspaceId, owner } = seed.team;
  const slotCount = options.slotCount ?? 2;
  const runtimeConfig = createRuntimeConfigManager({ dataRoot });

  const target = await readNanoHostRuntimeTargetOffMain(dataRoot);
  if (!target) throw new Error('Seeded NanoHost target missing.');
  const agent = runtimeConfig.current().agentManifests.find((item) => item.id === WORKER_AGENT);
  if (!agent || agent.runtime.kind === 'assistant') {
    throw new Error('Seeded Worker agent manifest missing.');
  }
  const pinnedDigest =
    agent.runtime.image.kind === 'reference' &&
    /^sha256:[0-9a-f]{64}$/.test(agent.runtime.image.ref)
      ? agent.runtime.image.ref
      : null;
  const imageEnv = await readWorkerImageEnvironmentOffMain(dataRoot, {
    imageDigest: pinnedDigest,
    inputDigest: commandInputHash(materializeRuntimeImage(agent.runtime.image)),
    mode: 'defaults',
  });
  if (!imageEnv.defaults) throw new Error('Seeded Worker image environment defaults missing.');

  const now = new Date().toISOString();
  await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
    kind: 'allocate',
    targetId: target.targetId,
    identityId: target.identityId,
    deploymentId: target.deploymentId,
    observedAt: now,
  });
  const connectionGeneration = target.connectionGeneration + 1;
  const physicalEpoch = allocateEntityId('hepoch');
  const receiptStoreId = target.receiptStoreId ?? STORE_ID;
  await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
    kind: 'ready',
    targetId: target.targetId,
    identityId: target.identityId,
    deploymentId: target.deploymentId,
    connectionGeneration,
    predecessorFenced: true,
    ready: true,
    freshEmpty: true,
    physicalEpoch,
    receiptStoreId,
    hostSequence: 1,
    observedAt: now,
    slotCount,
  });

  const shutdown = new AbortController();
  const readiness = {
    targetId: target.targetId,
    deploymentId: target.deploymentId,
    physicalEpoch,
    receiptStoreId,
    connectionGeneration,
    transportRevision: 6,
    readySince: now,
    maxSlots: slotCount,
    supportedFeatures: [],
  };

  const gateway = {
    dispatcher: {} as never,
    providerCredentialConfigured: () => true,
    observeSupply: async () => ({
      providerCredentialConfigured: () => true,
      subscriptionAccounts: undefined,
    }),
    workerMcpGateway: {
      listServersForWorkspace: async () => [],
    },
  } as unknown as GatewayModule;

  const broker = createWorkerHarnessBroker({
    dataRoot,
    gateway,
    runtimeConfig,
    readWorkerAdmission: async () => null,
    onRawOutputStop: async () => {},
  });

  const inspectImageSpy = vi.fn(async () => {
    await options.inspectImage();
    return {
      imageDigest: imageEnv.defaults!.imageDigest,
      layout: LAYOUT,
      layoutDigest: workerStorageLayoutDigest(LAYOUT),
      environmentDefaults: {
        defaultsDigest: imageEnv.defaults!.defaultsDigest,
        values: imageEnv.defaults!.values,
      },
    };
  });

  const runner = createWorkerTurnRunner({
    dataRoot,
    releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    hosts: {
      readCurrentReadiness: () => (options.disconnected ? null : readiness),
      watchEpochEnd: () => () => {},
      renewHostLease: () => {},
      objectExchange: {
        waitForSessionReady: options.waitForSessionReady,
        startSandboxObject: vi.fn(async () => {
          throw new Error('Test stops before Sandbox creation.');
        }),
        stopSandboxObject: vi.fn(async () => {
          throw new Error('Test stops before Sandbox deletion.');
        }),
      },
    } as unknown as HostsCoreModule,
    gateway,
    runtimeConfig,
    runtimeEffects: {
      inspectImage: inspectImageSpy,
      inspectStorage: vi.fn(),
    },
    broker,
    vault: {} as never,
    shutdown: shutdown.signal,
  });

  await runner.recover();
  runner.start();

  const scope = workspaceHistory(dataRoot, workspaceId, CORE_CALLER);
  const threadOwner = { kind: 'workspace' as const, workspaceId };

  async function enqueueTurn(label: string, modelId: string | null = null) {
    const ts = new Date().toISOString();
    const thread = await createThread(scope, {
      id: allocateEntityId('th'),
      owner: threadOwner,
      name: label,
      preview: label,
      status: 'active',
      entryPath: 'conversation',
      visibility: 'workspace',
      createdAt: ts,
      updatedAt: ts,
    } as never);
    const turnId = allocateEntityId('tu');
    await createTurn(scope, {
      turn: {
        id: turnId,
        owner: threadOwner,
        threadId: thread.id,
        triggerActor: { kind: 'user', id: owner.userId },
        agentId: WORKER_AGENT,
        error: null,
        configVersion: null,
        startedAt: null,
        completedAt: null,
        durationMs: null,
      },
      preview: label,
      start: false,
      captureCoverage: { scope: 'server', value: 'on' },
    });
    await recordTurn(scope, turnId, {
      items: [
        {
          id: workerInputId(turnId),
          owner: threadOwner,
          threadId: thread.id,
          turnId,
          type: 'user-message',
          status: 'completed',
          createdAt: ts,
          completedAt: ts,
          actor: { kind: 'user', id: owner.userId },
          text: label,
        } as never,
      ],
    });
    await runner.turnExecution.begin(
      { workspaceId, threadId: thread.id, turnId },
      {
        requestId: randomUUID(),
        modelId,
        storageChoice: null,
        credential: null,
        serverAdminTokenId: null,
      }
    );
    return { threadId: thread.id, turnId };
  }

  return {
    dataRoot,
    workspaceId,
    runtimeConfig,
    runner,
    inspectImageSpy,
    enqueueTurn,
    close: async () => {
      shutdown.abort();
      await runner.stop();
      await shutdownAllCoreStorageClients();
    },
  };
}

describe('WorkerTurnRunner placement wait guards', () => {
  it('rejects an unavailable model behind a valid Turn waiting for a disconnected Host', async () => {
    const ctx = await setupSeededRunner({
      disconnected: true,
      waitForSessionReady: () => new Promise<void>(() => {}),
      inspectImage: async () => {},
    });
    try {
      const first = await ctx.enqueueTurn('Valid setup');
      const reason = () => ctx.runner.turnExecution.startWait(first.turnId)?.reason;
      await expect.poll(reason).toBe('no_host_connected');
      const later = await ctx.enqueueTurn('Missing model', 'missing-model');
      const scope = workspaceHistory(ctx.dataRoot, ctx.workspaceId, CORE_CALLER);
      await expect
        .poll(() => getTurn(scope, later.turnId))
        .toMatchObject({
          status: 'failed',
          error: { code: 'agent_not_ready' },
        });
      expect(reason()).toBe('no_host_connected');
      expect(ctx.inspectImageSpy).not.toHaveBeenCalled();
    } finally {
      await ctx.close();
    }
  });

  it('grants no Host place while a connected Host still has its first Sync open', async () => {
    let releaseSync!: () => void;
    let syncWaitEntered!: () => void;
    const syncWaitPromise = new Promise<void>((resolve) => {
      releaseSync = resolve;
    });
    const enteredPromise = new Promise<void>((resolve) => {
      syncWaitEntered = resolve;
    });

    const ctx = await setupSeededRunner({
      waitForSessionReady: async (signal) => {
        syncWaitEntered();
        await new Promise<void>((resolve, reject) => {
          const onAbort = () => reject(signal?.reason ?? new Error('aborted'));
          if (signal?.aborted) return onAbort();
          signal?.addEventListener('abort', onAbort, { once: true });
          void syncWaitPromise.then(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
          });
        });
      },
      inspectImage: async () => {},
    });

    try {
      const turn = await ctx.enqueueTurn('Wait for first sync');
      await enteredPromise;
      // Give the pump a couple of turns while first Sync stays open: must NOT take a place.
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(ctx.inspectImageSpy).not.toHaveBeenCalled();
      expect(ctx.runner.turnExecution.startWait(turn.turnId)).toBeNull();

      // Releasing first Sync lets placement proceed immediately to image inspection.
      releaseSync();
      await expect.poll(() => ctx.inspectImageSpy.mock.calls.length, { timeout: 5_000 }).toBe(1);
    } finally {
      releaseSync();
      await ctx.close();
    }
  });

  it('does not claim host_places_in_use for a queued Turn while the first Turn is inspecting an image with free places', async () => {
    let inspectEntered!: () => void;
    let releaseInspect!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      inspectEntered = resolve;
    });
    const inspectHold = new Promise<void>((resolve) => {
      releaseInspect = resolve;
    });

    const ctx = await setupSeededRunner({
      waitForSessionReady: async () => {},
      inspectImage: async () => {
        inspectEntered();
        await inspectHold;
      },
      slotCount: 2,
    });

    try {
      await ctx.enqueueTurn('First turn inspecting image');
      await enteredPromise;

      const second = await ctx.enqueueTurn('Second turn queued behind inspection');
      // Host has 2 free places and Turn 1 is only inspecting its image, NOT waiting for capacity.
      expect(ctx.runner.turnExecution.startWait(second.turnId)).toBeNull();
    } finally {
      releaseInspect();
      await ctx.close();
    }
  });

  it('returns 503 with the transient parity-unavailable message when checkSharedSandboxParity sees no live Sandbox', async () => {
    const ctx = await setupSeededRunner({
      waitForSessionReady: async () => {},
      inspectImage: async () => {},
      slotCount: 1,
    });
    try {
      const result = await ctx.runner.checkSharedSandboxParity({
        lineage: {
          workspaceId: seed.team.workspaceId,
          threadId: allocateEntityId('th'),
          turnId: allocateEntityId('tu'),
          launchId: allocateEntityId('launch'),
          packageSnapshotId: `aep_${randomUUID()}`,
          requestId: randomUUID(),
        },
        sandboxBindingRef: 'sbind_unknown_missing_live',
        route: '/worker-tools/invoke',
      });
      expect(result).toEqual({
        allowed: false,
        status: 503,
        code: 'shared_sandbox_parity_unavailable',
        message: SHARED_SANDBOX_PARITY_UNAVAILABLE_MESSAGE,
      });
    } finally {
      await ctx.close();
    }
  });

  it('keeps turn.read and thread.dashboard readable on optional Host drain-read failures and skips Host reads while preparing before placement', async () => {
    let inspectEntered!: () => void;
    let releaseInspect!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      inspectEntered = resolve;
    });
    const inspectHold = new Promise<void>((resolve) => {
      releaseInspect = resolve;
    });

    const ctx = await setupSeededRunner({
      waitForSessionReady: async () => {},
      inspectImage: async () => {
        inspectEntered();
        await inspectHold;
      },
      slotCount: 2,
    });

    try {
      const turn = await ctx.enqueueTurn('Inspecting image without startWait');
      await enteredPromise;

      // Pending Turn during image inspection has no startWait AND no Sandbox reservation yet:
      // runner MUST report preparing-before-placement so the shared reader issues ZERO Host reads.
      expect(ctx.runner.turnExecution.startWait(turn.turnId)).toBeNull();
      const preparing = ctx.runner.turnExecution.isPreparingBeforePlacement?.(turn.turnId) ?? false;
      expect(preparing).toBe(true);

      const client = getCoreStorageClient(ctx.dataRoot);
      const originalRead = client.read.bind(client);
      const isDrainRead = (op: unknown) =>
        typeof op === 'object' &&
        op !== null &&
        'op' in op &&
        (op as { readonly op?: unknown }).op === 'execution.sandbox.read-turn-drain';
      const drainReadCalls: string[] = [];
      const readSpy = vi.spyOn(client, 'read').mockImplementation((target, op, input, options) => {
        if (isDrainRead(op)) {
          drainReadCalls.push('execution.sandbox.read-turn-drain');
        }
        return originalRead(target, op, input, options);
      });
      try {
        expect(
          await readLiveTurnSandboxDrainOffMain(ctx.dataRoot, {
            workspaceId: ctx.workspaceId,
            threadId: turn.threadId,
            turn: { id: turn.turnId, status: 'pending', completedAt: null },
            isWorkerTurn: true,
            startWait: null,
            preparingBeforePlacement: preparing,
          })
        ).toBeNull();
        expect(drainReadCalls).toHaveLength(0);
      } finally {
        readSpy.mockRestore();
      }

      // A Turn that is NOT tracked as preparing before placement (for example after restart or
      // already placed) MUST still query the Host drain reader; if that optional Host read fails
      // with busy, sql-failed, or unavailable, neither readLiveTurnSandboxDrainOffMain nor the
      // public turn.read / thread.dashboard handlers may fail or fabricate a draining state.
      const nonPreparingTurnId = allocateEntityId('tu');
      const liveThreadId = allocateEntityId('th');
      const history = workspaceHistory(ctx.dataRoot, ctx.workspaceId, CORE_CALLER);
      const threadOwner = { kind: 'workspace' as const, workspaceId: ctx.workspaceId };
      const startedAt = new Date().toISOString();
      await createThread(history, {
        id: liveThreadId,
        owner: threadOwner,
        name: 'Optional drain failure thread',
        preview: 'Optional drain failure thread',
        status: 'active',
        entryPath: 'conversation',
        visibility: 'workspace',
        createdAt: startedAt,
        updatedAt: startedAt,
      } as never);
      await createTurn(history, {
        turn: {
          id: nonPreparingTurnId,
          owner: threadOwner,
          threadId: liveThreadId,
          triggerActor: { kind: 'user', id: seed.team.owner.userId },
          agentId: WORKER_AGENT,
          error: null,
          configVersion: null,
          startedAt,
          completedAt: null,
          durationMs: null,
        },
        preview: 'Optional drain failure turn',
        start: true,
        captureCoverage: { scope: 'server', value: 'on' },
      });

      const directClient = getCoreStorageClient(ctx.dataRoot);
      const directOriginalRead = directClient.read.bind(directClient);
      for (const failureCode of ['busy', 'sql-failed', 'unavailable'] as const) {
        let injected = 0;
        const failSpy = vi
          .spyOn(directClient, 'read')
          .mockImplementation((target, op, input, options) => {
            if (isDrainRead(op)) {
              injected += 1;
              return Promise.reject(new ControlStoreWorkerError(failureCode, 'not-committed'));
            }
            return directOriginalRead(target, op, input, options);
          });
        try {
          const direct = await readLiveTurnSandboxDrainOffMain(ctx.dataRoot, {
            workspaceId: ctx.workspaceId,
            threadId: liveThreadId,
            turn: { id: nonPreparingTurnId, status: 'running', completedAt: null },
            isWorkerTurn: true,
            startWait: null,
          });
          expect(injected).toBe(1);
          expect(direct).toBeNull();
        } finally {
          failSpy.mockRestore();
        }
      }

      // Cancellation MUST still propagate out of the optional read.
      const abortController = new AbortController();
      abortController.abort(new Error('caller cancelled'));
      let cancelInjected = 0;
      const cancelSpy = vi
        .spyOn(directClient, 'read')
        .mockImplementation((target, op, input, options) => {
          if (isDrainRead(op)) {
            cancelInjected += 1;
            return Promise.reject(abortController.signal.reason);
          }
          return directOriginalRead(target, op, input, options);
        });
      try {
        await expect(
          readLiveTurnSandboxDrainOffMain(
            ctx.dataRoot,
            {
              workspaceId: ctx.workspaceId,
              threadId: liveThreadId,
              turn: { id: nonPreparingTurnId, status: 'running', completedAt: null },
              isWorkerTurn: true,
              startWait: null,
            },
            abortController.signal
          )
        ).rejects.toThrow('caller cancelled');
        expect(cancelInjected).toBe(1);
      } finally {
        cancelSpy.mockRestore();
      }

      // Public turn.read and thread.dashboard handlers MUST both stay readable when the optional
      // Host drain read fails with `unavailable` AFTER the main Workspace read succeeds.
      let publicInjected = 0;
      const unavailableSpy = vi
        .spyOn(directClient, 'read')
        .mockImplementation((target, op, input, options) => {
          if (isDrainRead(op)) {
            publicInjected += 1;
            return Promise.reject(new ControlStoreWorkerError('unavailable', 'not-committed'));
          }
          return directOriginalRead(target, op, input, options);
        });
      const opContext = {
        caller: CORE_CALLER,
        actor: { kind: 'user', userId: seed.team.owner.userId },
        requestId: randomUUID(),
      } as unknown as AdmittedOperationContext;
      try {
        const turnOps = createTurnOperations(ctx.dataRoot, async (input, context, found) => {
          const drain = await readLiveTurnSandboxDrainOffMain(
            ctx.dataRoot,
            {
              workspaceId: input.workspaceId,
              threadId: input.threadId,
              turn: found ?? null,
              isWorkerTurn: Boolean(found?.agentId),
              startWait: null,
            },
            context.signal
          );
          return { contextPackageDigest: null, ...(drain ? { sandboxDrain: drain } : {}) };
        });
        const turnRead = await turnOps['turn.read'](
          { workspaceId: ctx.workspaceId, threadId: liveThreadId, turnId: nonPreparingTurnId },
          opContext
        );
        expect(turnRead.id).toBe(nonPreparingTurnId);
        expect(turnRead.status).toBe('running');
        expect(turnRead.sandboxDrain).toBeUndefined();
        expect(publicInjected).toBe(1);

        const dashboard = createThreadDashboard({
          dataRoot: ctx.dataRoot,
          runtimeConfig: ctx.runtimeConfig,
          attention: async () => [],
          may: () => true,
          mayApprove: async () => true,
          startWait: () => null,
          sandboxDrain: (input, signal) =>
            readLiveTurnSandboxDrainOffMain(ctx.dataRoot, input, signal),
        });
        const dashRead = await dashboard(
          { workspaceId: ctx.workspaceId, threadId: liveThreadId },
          opContext
        );
        expect(dashRead.now?.turnId).toBe(nonPreparingTurnId);
        expect(dashRead.now?.sandboxDrain).toBeUndefined();
        expect(publicInjected).toBe(2);
      } finally {
        unavailableSpy.mockRestore();
      }
    } finally {
      releaseInspect();
      await ctx.close();
    }
  });
});
