// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { GatewayModule } from '../composition/gateway.js';
import type { HostsCoreModule } from '../composition/hosts.js';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import { SOURCE_BUILD_WORKER_IMAGE } from '../diagnostics/release-identity.js';
import { workerInputId } from '../history/turn-command-operations.js';
import { getTurnMetadata, workspaceHistory } from '../history/work-history.js';
import { createThread, createTurn, recordTurn } from '../history/work-history-writes.js';
import { readWorkerImageEnvironmentOffMain } from '../hosts/nanohost-desired-objects-storage-ops.js';
import { NanoHostEffectNotEnqueuedError } from '../hosts/nanohost-effect-identity.js';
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
import {
  listOpenExecutionSandboxesOffMain,
  listOpenWorkerAttemptsOffMain,
} from './execution-turn-storage-ops.js';
import { createWorkerHarnessBroker } from './worker-harness-broker.js';
import {
  type WorkerStorageLayout,
  workerStorageLayoutDigest,
} from './worker-storage-binding-records.js';
import { listWorkerStorageBindingsOffMain } from './worker-storage-binding-storage-ops.js';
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

async function runCreateFailureCase(mode: 'not-enqueued' | 'uncertain-error'): Promise<{
  readonly stopSandboxObject: ReturnType<typeof vi.fn>;
  readonly openSandboxes: Awaited<ReturnType<typeof listOpenExecutionSandboxesOffMain>>;
  readonly openAttempts: Awaited<ReturnType<typeof listOpenWorkerAttemptsOffMain>>;
  readonly storageStates: readonly string[];
  readonly turnStatus: string;
}> {
  seed.needHost();
  const dataRoot = await copyRoot(seed.team.dataRoot);
  const { workspaceId, owner } = seed.team;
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
  let connectionGeneration = target.connectionGeneration;
  let physicalEpoch = target.physicalEpoch ?? allocateEntityId('hepoch');
  const receiptStoreId = target.receiptStoreId ?? STORE_ID;
  if (!target.ready) {
    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'allocate',
      targetId: target.targetId,
      identityId: target.identityId,
      deploymentId: target.deploymentId,
      observedAt: now,
    });
    connectionGeneration += 1;
    physicalEpoch = allocateEntityId('hepoch');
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
  }

  const shutdown = new AbortController();
  const stopSandboxObject = vi.fn(async () => {
    throw new Error('Host stop unconfirmed in test.');
  });
  const startSandboxObject = vi.fn(
    async (req: { readonly spec: { readonly createRequestId: string } }) => {
      if (mode === 'not-enqueued') {
        throw new NanoHostEffectNotEnqueuedError(
          'sandbox.create',
          req.spec.createRequestId,
          'NanoHost Sandbox admission refused before desired-object write.'
        );
      }
      throw new Error('Transport error with uncertain Sandbox admission.');
    }
  );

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

  const runner = createWorkerTurnRunner({
    dataRoot,
    releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    hosts: {
      readCurrentReadiness: () => readiness,
      watchEpochEnd: () => () => {},
      renewHostLease: () => {},
      objectExchange: {
        waitForSessionReady: async () => {},
        startSandboxObject,
        stopSandboxObject,
      },
    } as unknown as HostsCoreModule,
    gateway,
    runtimeConfig,
    runtimeEffects: {
      inspectImage: async () => ({
        imageDigest: imageEnv.defaults!.imageDigest,
        layout: LAYOUT,
        layoutDigest: workerStorageLayoutDigest(LAYOUT),
        environmentDefaults: {
          defaultsDigest: imageEnv.defaults!.defaultsDigest,
          values: imageEnv.defaults!.values,
        },
      }),
      inspectStorage: vi.fn(),
    },
    broker,
    vault: {} as never,
    shutdown: shutdown.signal,
  });

  try {
    await runner.recover();
    runner.start();

    const scope = workspaceHistory(dataRoot, workspaceId, CORE_CALLER);
    const threadOwner = { kind: 'workspace' as const, workspaceId };
    const thread = await createThread(scope, {
      id: allocateEntityId('th'),
      owner: threadOwner,
      name: `Create failure (${mode})`,
      preview: 'Run work',
      status: 'active',
      entryPath: 'conversation',
      visibility: 'workspace',
      createdAt: now,
      updatedAt: now,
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
      preview: 'Run work.',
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
          createdAt: now,
          completedAt: now,
          actor: { kind: 'user', id: owner.userId },
          text: 'Run work.',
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

    const deadline = Date.now() + 10_000;
    let turnStatus = 'pending';
    while (Date.now() < deadline) {
      const meta = await getTurnMetadata(scope, turnId);
      turnStatus = meta.status;
      if (turnStatus === 'failed' || turnStatus === 'completed' || turnStatus === 'cancelled') {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    const openSandboxes = await listOpenExecutionSandboxesOffMain(dataRoot);
    const openAttempts = await listOpenWorkerAttemptsOffMain(dataRoot);
    const bindings = await listWorkerStorageBindingsOffMain(dataRoot, workspaceId);
    const storageStates = bindings.map((row) => row.state);

    expect(startSandboxObject).toHaveBeenCalledTimes(1);
    return {
      stopSandboxObject,
      openSandboxes,
      openAttempts,
      storageStates,
      turnStatus,
    };
  } finally {
    shutdown.abort();
    await runner.stop();
    await shutdownAllCoreStorageClients();
  }
}

describe('WorkerTurnRunner Sandbox create refusal before desired-object admission (Q3)', () => {
  it('releases the Sandbox via never-admitted without calling sandbox.delete when create throws NanoHostEffectNotEnqueuedError', async () => {
    const result = await runCreateFailureCase('not-enqueued');
    expect(result.turnStatus).toBe('failed');
    expect(result.stopSandboxObject).not.toHaveBeenCalled();
    expect(result.openSandboxes).toEqual([]);
    expect(result.openAttempts).toEqual([]);
    expect(result.storageStates).toEqual(['idle']);
  });

  it('still requires sandbox.delete stop proof and holds the Sandbox closed on an uncertain create failure', async () => {
    const result = await runCreateFailureCase('uncertain-error');
    expect(result.turnStatus).toBe('failed');
    expect(result.stopSandboxObject).toHaveBeenCalledTimes(1);
    expect(result.openSandboxes).toMatchObject([{ lifecycleState: 'closing' }]);
    expect(result.openAttempts).toMatchObject([{ phase: 'closing' }]);
  });
});
