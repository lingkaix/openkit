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
  readonly dataRoot?: string | undefined;
  readonly readWorkspacePolicyCount: () => number;
  readonly hideWorkspacePolicy: () => boolean;
  readonly closeThreadId?: () => string | null;
  readonly waitForSessionReady?: (() => Promise<void>) | undefined;
  readonly onPolicyRead?: ((abortShutdown: () => void) => void) | undefined;
}) {
  seed.needHost();
  const dataRoot = options.dataRoot ?? (await copyRoot(seed.team.dataRoot));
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

  const shutdown = new AbortController();
  const runtimeConfig = new Proxy(baseConfig, {
    get(targetObj, prop, receiver) {
      if (prop === 'current') {
        return () => {
          const snapshot = baseConfig.current();
          if (options.hideWorkspacePolicy()) {
            options.readWorkspacePolicyCount();
            return {
              ...snapshot,
              workspaceConfigs: snapshot.workspaceConfigs.filter(
                (entry) => entry.workspaceId !== workspaceId
              ),
            };
          }
          const closedThreadId = options.closeThreadId?.() ?? null;
          if (!closedThreadId) {
            options.onPolicyRead?.(() => shutdown.abort());
            return snapshot;
          }
          const threadOwner = { kind: 'workspace' as const, workspaceId };
          const resources = [
            {
              kind: 'container' as const,
              container: { owner: threadOwner, kind: 'thread' as const, id: closedThreadId },
            },
          ];
          const closedWorkspaceConfigs = snapshot.workspaceConfigs.map((entry) =>
            entry.workspaceId !== workspaceId
              ? entry
              : {
                  ...entry,
                  config: {
                    ...entry.config,
                    workspace: {
                      ...entry.config.workspace,
                      policy: {
                        ...entry.config.workspace.policy,
                        mediation: {
                          schemaVersion: 1 as const,
                          statements: [
                            {
                              id: `boundary-${closedThreadId}`,
                              kind: 'managed-boundary' as const,
                              author: { kind: 'human' as const, id: owner.userId },
                              authority: { kind: 'human' as const, userId: owner.userId },
                              authoredAt: '2026-12-22T00:00:00.000Z',
                              state: 'active' as const,
                              lifetime: {
                                anchor: {
                                  owner: threadOwner,
                                  kind: 'workspace' as const,
                                  id: workspaceId,
                                },
                              },
                              scope: { subjects: [], actions: [], resources },
                            },
                          ],
                        },
                      },
                    },
                  },
                }
          );
          return {
            ...snapshot,
            get workspaceConfigs() {
              options.onPolicyRead?.(() => shutdown.abort());
              return closedWorkspaceConfigs;
            },
          };
        };
      }
      return Reflect.get(targetObj, prop, receiver);
    },
  });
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

  const startSandboxSpy = vi.fn(async () => {
    throw new Error('Test stops before Sandbox creation.');
  });

  const runner = createWorkerTurnRunner({
    dataRoot,
    releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    hosts: {
      readCurrentReadiness: () => readiness,
      watchEpochEnd: () => () => {},
      renewHostLease: () => {},
      objectExchange: {
        waitForSessionReady: options.waitForSessionReady ?? (async () => {}),
        startSandboxObject: startSandboxSpy,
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
    dataRoot,
    scope,
    inspectImageSpy,
    startSandboxSpy,
    enqueueTurn,
    stopOnly: async () => {
      shutdown.abort();
      await runner.stop();
    },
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
    });

    try {
      const turn = await ctx.enqueueTurn('Temporary unreadable facts');
      await expect.poll(() => hiddenReads, { timeout: 5_000 }).toBeGreaterThanOrEqual(2);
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
    });

    try {
      const first = await ctx.enqueueTurn('Persistent unreadable facts');
      await expect
        .poll(async () => (await getTurnMetadata(ctx.scope, first.turnId))?.status, {
          timeout: 25_000,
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
  }, 45_000);

  it('does not launch when Core stops while facts cannot be read, and gives the Turn its true end after restart', async () => {
    // A-POL-67, A-POL-104
    let hiddenReads = 0;
    const firstRunner = await setupSeededRunner({
      hideWorkspacePolicy: () => true,
      readWorkspacePolicyCount: () => {
        hiddenReads += 1;
        return hiddenReads;
      },
    });

    let restartedRunner: Awaited<ReturnType<typeof setupSeededRunner>> | null = null;
    try {
      const turn = await firstRunner.enqueueTurn('Waiting across Core stop while unreadable');
      await expect.poll(() => hiddenReads, { timeout: 5_000 }).toBeGreaterThanOrEqual(2);
      expect(firstRunner.inspectImageSpy).not.toHaveBeenCalled();
      expect(firstRunner.startSandboxSpy).not.toHaveBeenCalled();

      await firstRunner.stopOnly();
      expect(firstRunner.inspectImageSpy).not.toHaveBeenCalled();
      expect(firstRunner.startSandboxSpy).not.toHaveBeenCalled();
      expect((await getTurnMetadata(firstRunner.scope, turn.turnId))?.status).toBe('pending');

      // After Core restarts with facts readable and the Thread closed, the Turn gets its true refused end.
      restartedRunner = await setupSeededRunner({
        dataRoot: firstRunner.dataRoot,
        hideWorkspacePolicy: () => false,
        readWorkspacePolicyCount: () => 0,
        closeThreadId: () => turn.threadId,
      });
      await expect
        .poll(async () => (await getTurnMetadata(restartedRunner!.scope, turn.turnId))?.status, {
          timeout: 10_000,
        })
        .toBe('failed');
      const ended = await getTurnMetadata(restartedRunner.scope, turn.turnId);
      expect(ended?.error?.code).toBe('workspace_access_denied');
      expect(restartedRunner.inspectImageSpy).not.toHaveBeenCalled();
      expect(restartedRunner.startSandboxSpy).not.toHaveBeenCalled();
    } finally {
      if (restartedRunner) await restartedRunner.close();
      else await firstRunner.close();
    }
  });

  it('records a proved refusal even when Core stops during the permission check, without launching', async () => {
    // A-POL-67, A-POL-104
    let closedThreadId: string | null = null;
    let activeThreadId: string | null = null;
    let armed = false;
    let policyReads = 0;
    let abortedDuringRefusal = false;
    const ctx = await setupSeededRunner({
      hideWorkspacePolicy: () => false,
      readWorkspacePolicyCount: () => 0,
      closeThreadId: () => closedThreadId,
      waitForSessionReady: async () => {
        closedThreadId = activeThreadId;
        armed = true;
      },
      onPolicyRead: (abortShutdown) => {
        if (!armed) return;
        policyReads += 1;
        // Read 1 is policyAuthorFacts; read 2 is workspaceResourcePolicy inside the authority snapshot.
        if (policyReads === 2 && !abortedDuringRefusal) {
          abortedDuringRefusal = true;
          abortShutdown();
        }
      },
    });

    try {
      const turn = await ctx.enqueueTurn('Refused while Core stops');
      activeThreadId = turn.threadId;
      await expect
        .poll(async () => (await getTurnMetadata(ctx.scope, turn.turnId))?.status, {
          timeout: 10_000,
        })
        .toBe('failed');
      expect(abortedDuringRefusal).toBe(true);
      const ended = await getTurnMetadata(ctx.scope, turn.turnId);
      expect(ended?.error?.code).toBe('workspace_access_denied');
      expect(ctx.inspectImageSpy).not.toHaveBeenCalled();
      expect(ctx.startSandboxSpy).not.toHaveBeenCalled();
    } finally {
      await ctx.close();
    }
  });
});
