// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { GatewayModule } from '../composition/gateway.js';
import type { HostsCoreModule } from '../composition/hosts.js';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import { shutdownAllCoreStorageClients } from '../storage/core-write-entry.js';
import { serverStoragePath } from '../storage/fs-layout.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { SAMPLE_LAYOUT, STORE_ID } from '../storage/test-support/worker-environment-fixture.js';
import { copyRoot, disposeCores } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import { seedWorkers, WORKER_AGENT, type WorkerSeed } from '../test-support/outside-host.js';
import { mutateNanoHostRuntimeTargetOffMain } from './nanohost-lifecycle.js';
import { workerInputId } from './turn-command-operations.js';
import { workspaceHistory } from './work-history.js';
import { createThread, createTurn, recordTurn } from './work-history-writes.js';
import { createWorkerHarnessBroker } from './worker-harness-broker.js';
import { workerStorageLayoutDigest } from './worker-storage-binding-records.js';
import { createWorkerTurnRunner } from './worker-turn-runner.js';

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

  const nh = new Database(serverStoragePath(dataRoot, 'nanohost'), { readonly: true });
  let targetId: string;
  let identityId: string;
  let deploymentId: string;
  let connectionGeneration: number;
  let physicalEpoch: string;
  let receiptStoreId: string;
  let imageDigest: string;
  let defaultsDigest: string;
  let environmentValues: Record<string, string>;
  try {
    const targetRow = nh
      .prepare(
        `SELECT target_id, identity_id, deployment_id, connection_generation,
                physical_epoch, receipt_store_id
         FROM nanohost_runtime_targets LIMIT 1`
      )
      .get() as {
      readonly target_id: string;
      readonly identity_id: string;
      readonly deployment_id: string;
      readonly connection_generation: number;
      readonly physical_epoch: string | null;
      readonly receipt_store_id: string | null;
    };
    targetId = targetRow.target_id;
    identityId = targetRow.identity_id;
    deploymentId = targetRow.deployment_id;
    connectionGeneration = targetRow.connection_generation;
    physicalEpoch = targetRow.physical_epoch ?? allocateEntityId('hepoch');
    receiptStoreId = targetRow.receipt_store_id ?? STORE_ID;
    const imageRow = nh
      .prepare(
        `SELECT image_digest, native_environment_json
         FROM worker_image_settlements
         WHERE outcome = 'success' AND native_environment_json IS NOT NULL
         LIMIT 1`
      )
      .get() as {
      readonly image_digest: string;
      readonly native_environment_json: string;
    };
    imageDigest = imageRow.image_digest;
    const nativeEnv = JSON.parse(imageRow.native_environment_json) as {
      readonly defaultsDigest: string;
      readonly values: Record<string, string>;
    };
    defaultsDigest = nativeEnv.defaultsDigest;
    environmentValues = nativeEnv.values;
  } finally {
    nh.close();
  }

  const now = new Date().toISOString();
  await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
    kind: 'allocate',
    targetId,
    identityId,
    deploymentId,
    observedAt: now,
  });
  connectionGeneration += 1;
  physicalEpoch = allocateEntityId('hepoch');
  await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
    kind: 'ready',
    targetId,
    identityId,
    deploymentId,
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

  const runtimeConfig = createRuntimeConfigManager({ dataRoot });
  const shutdown = new AbortController();
  const readiness = {
    targetId,
    deploymentId,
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
      imageDigest,
      layout: SAMPLE_LAYOUT,
      layoutDigest: workerStorageLayoutDigest(SAMPLE_LAYOUT),
      environmentDefaults: {
        defaultsDigest,
        values: environmentValues,
      },
    };
  });

  const runner = createWorkerTurnRunner({
    dataRoot,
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
});
