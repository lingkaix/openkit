import { randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { vi } from 'vitest';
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
import { createWorkerHarnessBroker } from '../runtime/worker-harness-broker.js';
import {
  type WorkerStorageLayout,
  workerStorageLayoutDigest,
} from '../runtime/worker-storage-binding-records.js';
import { createWorkerTurnRunner } from '../runtime/worker-turn-runner.js';
import { commandInputHash } from '../storage/control-store-input.js';
import { shutdownAllCoreStorageClients } from '../storage/core-write-entry.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { materializeRuntimeImage } from '../worker-environments/worker-environment-preparation.js';
import { copyRoot } from './core-process.js';
import { WORKER_AGENT, type WorkerSeed } from './outside-host.js';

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

/** A runner of Worker Turns on its own copy of the seeded Data Root, with a Host that stops before a Sandbox. */
export async function setupSeededRunner(
  seed: WorkerSeed,
  options: {
    readonly waitForSessionReady: (signal?: AbortSignal) => Promise<void>;
    readonly inspectImage: () => Promise<void>;
    readonly slotCount?: number;
    /** No Host is connected. */
    readonly disconnected?: boolean;
    /** The Data Root of an earlier runner, for a Core that starts again. */
    readonly dataRoot?: string;
  }
) {
  seed.needHost();
  const dataRoot = options.dataRoot ?? (await copyRoot(seed.team.dataRoot));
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

  async function enqueueTurn(label: string, threadId?: string, modelId: string | null = null) {
    const ts = new Date().toISOString();
    const thread = threadId
      ? { id: threadId }
      : await createThread(scope, {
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
    const requestId = randomUUID();
    const begin = () =>
      runner.turnExecution.begin(
        { workspaceId, threadId: thread.id, turnId },
        {
          requestId,
          modelId,
          storageChoice: null,
          credential: null,
          serverAdminTokenId: null,
        }
      );
    await begin();
    return { threadId: thread.id, turnId, repeat: begin };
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
