// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { GatewayModule } from '../composition/gateway.js';
import type { HostsCoreModule } from '../composition/hosts.js';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import { commandInputHash } from '../storage/control-store-input.js';
import { shutdownAllCoreStorageClients } from '../storage/core-write-entry.js';
import { readWorkerImageEnvironmentOffMain } from '../storage/nanohost-desired-objects-storage-ops.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { copyRoot, disposeCores } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import { seedWorkers, WORKER_AGENT, type WorkerSeed } from '../test-support/outside-host.js';
import { materializeRuntimeImage } from '../worker-environments/worker-environment-preparation.js';
import {
  mutateNanoHostRuntimeTargetOffMain,
  readNanoHostRuntimeTargetOffMain,
} from './nanohost-lifecycle.js';
import { workerInputId } from './turn-command-operations.js';
import { getTurnMetadata, workspaceHistory } from './work-history.js';
import { createThread, createTurn, recordTurn } from './work-history-writes.js';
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
  readonly readWorkspacePolicyCount: () => number;
  readonly hideWorkspacePolicy: () => boolean;
  readonly budgetMs: number;
  readonly intervalMs: number;
}) {
  seed.needHost();
  const dataRoot = await copyRoot(seed.team.dataRoot);
  const { workspaceId, owner } = seed.team;
  const baseConfig = createRuntimeConfigManager({ dataRoot });

  const target = await readNanoHostRuntimeTargetOffMain(dataRoot);
  if (!target) throw new Error('Seeded NanoHost target missing.');
  const agent = baseConfig.current().agentManifests.find((item) => item.id === WORKER_AGENT);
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
    slotCount: 2,
  });

  const runtimeConfig = new Proxy(baseConfig, {
    get(targetObj, prop, receiver) {
      if (prop === 'current') {
        return () => {
          const snapshot = baseConfig.current();
          if (!options.hideWorkspacePolicy()) return snapshot;
          options.readWorkspacePolicyCount();
          return {
            ...snapshot,
            workspaceConfigs: snapshot.workspaceConfigs.filter(
              (entry) => entry.workspaceId !== workspaceId
            ),
          };
        };
      }
      return Reflect.get(targetObj, prop, receiver);
    },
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
    maxSlots: 2,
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

  const inspectImageSpy = vi.fn(async () => ({
    imageDigest: imageEnv.defaults!.imageDigest,
    layout: LAYOUT,
    layoutDigest: workerStorageLayoutDigest(LAYOUT),
    environmentDefaults: {
      defaultsDigest: imageEnv.defaults!.defaultsDigest,
      values: imageEnv.defaults!.values,
    },
  }));

  const runner = createWorkerTurnRunner({
    dataRoot,
    hosts: {
      readCurrentReadiness: () => readiness,
      watchEpochEnd: () => () => {},
      renewHostLease: () => {},
      objectExchange: {
        waitForSessionReady: async () => {},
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
    launchAuthorityRetry: {
      intervalMs: options.intervalMs,
      budgetMs: options.budgetMs,
    },
    shutdown: shutdown.signal,
  });

  await runner.recover();
  runner.start();

  const scope = workspaceHistory(dataRoot, workspaceId, CORE_CALLER);
  const threadOwner = { kind: 'workspace' as const, workspaceId };

  async function enqueueTurn(label: string, existingThreadId?: string) {
    const ts = new Date().toISOString();
    const threadId =
      existingThreadId ??
      (
        await createThread(scope, {
          id: allocateEntityId('th'),
          owner: threadOwner,
          name: label,
          preview: label,
          status: 'active',
          entryPath: 'conversation',
          visibility: 'workspace',
          createdAt: ts,
          updatedAt: ts,
        } as never)
      ).id;
    const turnId = allocateEntityId('tu');
    await createTurn(scope, {
      turn: {
        id: turnId,
        owner: threadOwner,
        threadId,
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
          threadId,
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
      { workspaceId, threadId, turnId },
      {
        requestId: randomUUID(),
        modelId: null,
        storageChoice: null,
        credential: null,
        serverAdminTokenId: null,
      }
    );
    return { threadId, turnId };
  }

  return {
    scope,
    inspectImageSpy,
    enqueueTurn,
    close: async () => {
      shutdown.abort();
      await runner.stop();
      await shutdownAllCoreStorageClients();
    },
  };
}

describe('a Turn waits and retries when launch authority facts are unreadable', () => {
  it('keeps the Turn waiting while facts are temporarily unreadable and proceeds once readable', async () => {
    // A-POL-67, A-POL-104
    let hidden = true;
    let hiddenReads = 0;
    const ctx = await setupSeededRunner({
      hideWorkspacePolicy: () => hidden,
      readWorkspacePolicyCount: () => {
        hiddenReads += 1;
        return hiddenReads;
      },
      intervalMs: 25,
      budgetMs: 2_000,
    });

    try {
      const turn = await ctx.enqueueTurn('Temporary unreadable facts');
      await expect.poll(() => hiddenReads, { timeout: 3_000 }).toBeGreaterThanOrEqual(2);
      expect(ctx.inspectImageSpy).not.toHaveBeenCalled();
      const waitingMeta = await getTurnMetadata(ctx.scope, turn.turnId);
      expect(waitingMeta?.status).toBe('pending');
      expect(waitingMeta?.error).toBeNull();

      hidden = false;
      await expect.poll(() => ctx.inspectImageSpy.mock.calls.length, { timeout: 5_000 }).toBe(1);
    } finally {
      await ctx.close();
    }
  });

  it('ends the Turn as unavailable after the retry bound without launching and unblocks the Thread', async () => {
    // A-POL-67, A-POL-104
    let hidden = true;
    let hiddenReads = 0;
    const ctx = await setupSeededRunner({
      hideWorkspacePolicy: () => hidden,
      readWorkspacePolicyCount: () => {
        hiddenReads += 1;
        return hiddenReads;
      },
      intervalMs: 20,
      budgetMs: 120,
    });

    try {
      const first = await ctx.enqueueTurn('Persistent unreadable facts');
      await expect
        .poll(async () => (await getTurnMetadata(ctx.scope, first.turnId))?.status, {
          timeout: 5_000,
        })
        .toBe('failed');
      expect(hiddenReads).toBeGreaterThanOrEqual(2);
      expect(ctx.inspectImageSpy).not.toHaveBeenCalled();
      const failedMeta = await getTurnMetadata(ctx.scope, first.turnId);
      expect(failedMeta?.error?.code).toBe('operation_unavailable');
      expect(failedMeta?.error?.code).not.toBe('workspace_access_denied');

      hidden = false;
      await ctx.enqueueTurn('Follow-up after facts recover', first.threadId);
      await expect.poll(() => ctx.inspectImageSpy.mock.calls.length, { timeout: 5_000 }).toBe(1);
    } finally {
      await ctx.close();
    }
  });
});
