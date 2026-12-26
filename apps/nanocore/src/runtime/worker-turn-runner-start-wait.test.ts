// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { GatewayModule } from '../composition/gateway.js';
import type { HostsCoreModule } from '../composition/hosts.js';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import { SOURCE_BUILD_WORKER_IMAGE } from '../diagnostics/release-identity.js';
import { workerInputId } from '../history/turn-command-operations.js';
import { workspaceHistory } from '../history/work-history.js';
import { createThread, createTurn, recordTurn } from '../history/work-history-writes.js';
import { readWorkerImageEnvironmentOffMain } from '../hosts/nanohost-desired-objects-storage-ops.js';
import {
  mutateNanoHostRuntimeTargetOffMain,
  readNanoHostRuntimeTargetOffMain,
} from '../hosts/nanohost-lifecycle.js';
import { commandInputHash } from '../storage/control-store-input.js';
import { shutdownAllCoreStorageClients } from '../storage/core-write-entry.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { copyRoot, disposeCores } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import { seedWorkers, WORKER_AGENT, type WorkerSeed } from '../test-support/outside-host.js';
import { materializeRuntimeImage } from '../worker-environments/worker-environment-preparation.js';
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
  readonly slotCount?: 1 | 2;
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
    transportRevision: 5,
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
      readCurrentReadiness: () => readiness,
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

  async function enqueueTurn(label: string) {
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
        modelId: null,
        storageChoice: null,
        credential: null,
        serverAdminTokenId: null,
      }
    );
    return { threadId: thread.id, turnId };
  }

  return {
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
});
