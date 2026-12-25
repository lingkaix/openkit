// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { GatewayModule } from '../composition/gateway.js';
import type { HostsCoreModule } from '../composition/hosts.js';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import { shutdownAllCoreStorageClients } from '../storage/core-write-entry.js';
import {
  listOpenExecutionSandboxesOffMain,
  listOpenWorkerAttemptsOffMain,
} from '../storage/execution-turn-storage-ops.js';
import { serverStoragePath } from '../storage/fs-layout.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { SAMPLE_LAYOUT, STORE_ID } from '../storage/test-support/worker-environment-fixture.js';
import { copyRoot, disposeCores } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import { seedWorkers, WORKER_AGENT, type WorkerSeed } from '../test-support/outside-host.js';
import { NanoHostEffectNotEnqueuedError } from './nanohost-effect-identity.js';
import { mutateNanoHostRuntimeTargetOffMain } from './nanohost-lifecycle.js';
import { workerInputId } from './turn-command-operations.js';
import { getTurnMetadata, workspaceHistory } from './work-history.js';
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

async function runCreateFailureCase(mode: 'not-enqueued' | 'uncertain-error'): Promise<{
  readonly dataRoot: string;
  readonly stopSandboxObject: ReturnType<typeof vi.fn>;
  readonly openSandboxes: Awaited<ReturnType<typeof listOpenExecutionSandboxesOffMain>>;
  readonly openAttempts: Awaited<ReturnType<typeof listOpenWorkerAttemptsOffMain>>;
  readonly storageStates: readonly string[];
  readonly turnStatus: string;
}> {
  seed.needHost();
  const dataRoot = await copyRoot(seed.team.dataRoot);
  const { workspaceId, owner } = seed.team;

  const nh = new Database(serverStoragePath(dataRoot, 'nanohost'), { readonly: true });
  let targetId: string;
  let identityId: string;
  let deploymentId: string;
  let connectionGeneration: number;
  let physicalEpoch: string;
  let receiptStoreId: string;
  let lifecycleState: string;
  let targetReady: number;
  let imageDigest: string;
  let defaultsDigest: string;
  let environmentValues: Record<string, string>;
  try {
    const targetRow = nh
      .prepare(
        `SELECT target_id, identity_id, deployment_id, connection_generation,
                physical_epoch, receipt_store_id, lifecycle_state, ready
         FROM nanohost_runtime_targets LIMIT 1`
      )
      .get() as {
      readonly target_id: string;
      readonly identity_id: string;
      readonly deployment_id: string;
      readonly connection_generation: number;
      readonly physical_epoch: string | null;
      readonly receipt_store_id: string | null;
      readonly lifecycle_state: string;
      readonly ready: number;
    };
    targetId = targetRow.target_id;
    identityId = targetRow.identity_id;
    deploymentId = targetRow.deployment_id;
    connectionGeneration = targetRow.connection_generation;
    physicalEpoch = targetRow.physical_epoch ?? allocateEntityId('hepoch');
    receiptStoreId = targetRow.receipt_store_id ?? STORE_ID;
    lifecycleState = targetRow.lifecycle_state;
    targetReady = targetRow.ready;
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

  if (lifecycleState !== 'Online' || targetReady !== 1) {
    const observedAt = new Date().toISOString();
    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'allocate',
      targetId,
      identityId,
      deploymentId,
      observedAt,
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
      observedAt,
      slotCount: 2,
    });
  }

  const now = new Date().toISOString();
  const runtimeConfig = createRuntimeConfigManager({ dataRoot });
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
    targetId,
    deploymentId,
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
        imageDigest,
        layout: SAMPLE_LAYOUT,
        layoutDigest: workerStorageLayoutDigest(SAMPLE_LAYOUT),
        environmentDefaults: {
          defaultsDigest,
          values: environmentValues,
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
    const storageDb = new Database(serverStoragePath(dataRoot, 'nanohost'), { readonly: true });
    let storageStates: string[];
    try {
      storageStates = (
        storageDb
          .prepare('SELECT state FROM worker_storage_bindings WHERE workspace_id = ?')
          .all(workspaceId) as Array<{ readonly state: string }>
      ).map((row) => row.state);
    } finally {
      storageDb.close();
    }

    expect(startSandboxObject).toHaveBeenCalledTimes(1);
    return {
      dataRoot,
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
