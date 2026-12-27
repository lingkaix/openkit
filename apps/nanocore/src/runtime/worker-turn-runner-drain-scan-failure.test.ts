// openkit-test-platform: posix
import { createHash, randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import type { HostObjectStatus, HostSandboxObjectSpec } from '@openkit/worker-protocol';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { GatewayModule } from '../composition/gateway.js';
import type { HostsCoreModule } from '../composition/hosts.js';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import { SOURCE_BUILD_WORKER_IMAGE } from '../diagnostics/release-identity.js';
import { EMPTY_DIRECTORY } from '../files/workspace-collect-wire.js';
import { workerInputId } from '../history/turn-command-operations.js';
import { getTurnMetadata, workspaceHistory } from '../history/work-history.js';
import { createThread, createTurn, recordTurn } from '../history/work-history-writes.js';
import {
  mutateNanoHostDesiredObjectsOffMain,
  readNanoHostDesiredSetOffMain,
  readWorkerImageEnvironmentOffMain,
} from '../hosts/nanohost-desired-objects-storage-ops.js';
import {
  mutateNanoHostRuntimeTargetOffMain,
  readNanoHostRuntimeTargetOffMain,
} from '../hosts/nanohost-lifecycle.js';
import { commandInputHash } from '../storage/control-store-input.js';
import { shutdownAllCoreStorageClients } from '../storage/core-write-entry.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { copyRoot, disposeCores, ok, startCore } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import { seedWorkers, WORKER_AGENT, type WorkerSeed } from '../test-support/outside-host.js';
import { materializeRuntimeImage } from '../worker-environments/worker-environment-preparation.js';
import { listOpenExecutionSandboxesOffMain } from './execution-turn-storage-ops.js';
import {
  type BrokerHarnessResult,
  type BrokerWorkerFinalStatus,
  createWorkerHarnessBroker,
  type WorkerHarnessBroker,
} from './worker-harness-broker.js';
import {
  type WorkerStorageLayout,
  workerStorageLayoutDigest,
} from './worker-storage-binding-records.js';
import { createWorkerTurnRunner } from './worker-turn-runner.js';

interface DrainFaultController {
  failListRemaining: number;
  failListAlways: boolean;
  failListForDrainOnly: boolean;
  failBeginDrainRemaining: number;
  failBeginDrainAlways: boolean;
  listFailureCount: number;
  beginDrainFailureCount: number;
}

const mockState = vi.hoisted(() => ({
  faultControllers: new Map<string, DrainFaultController>(),
  actualListOpenSandboxes: null as typeof listOpenExecutionSandboxesOffMain | null,
}));

vi.mock('./execution-turn-storage-ops.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./execution-turn-storage-ops.js')>();
  mockState.actualListOpenSandboxes = actual.listOpenExecutionSandboxesOffMain;
  return {
    ...actual,
    listOpenExecutionSandboxesOffMain: async (dataRoot: string, signal?: AbortSignal) => {
      const ctrl = mockState.faultControllers.get(dataRoot);
      if (ctrl && (ctrl.failListAlways || ctrl.failListRemaining > 0)) {
        if (!ctrl.failListAlways) ctrl.failListRemaining -= 1;
        ctrl.listFailureCount += 1;
        throw new Error('simulated_reconcile_scan_failure');
      }
      return actual.listOpenExecutionSandboxesOffMain(dataRoot, signal);
    },
    mutateExecutionSandboxLifecycleOffMain: async (
      dataRoot: string,
      input: Parameters<typeof actual.mutateExecutionSandboxLifecycleOffMain>[1],
      signal?: AbortSignal
    ) => {
      const ctrl = mockState.faultControllers.get(dataRoot);
      if (
        ctrl &&
        input.kind === 'begin-drain' &&
        (ctrl.failBeginDrainAlways || ctrl.failBeginDrainRemaining > 0)
      ) {
        if (!ctrl.failBeginDrainAlways) ctrl.failBeginDrainRemaining -= 1;
        ctrl.beginDrainFailureCount += 1;
        throw new Error('simulated_begin_drain_write_failure');
      }
      return actual.mutateExecutionSandboxLifecycleOffMain(dataRoot, input, signal);
    },
  };
});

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
let ownerTokenId: string;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
  const { dataRoot, workspaceId, owner, administrator } = seed.team;
  const prepCore = await startCore({ dataRoot, mode: 'server', identified: true });
  try {
    const issued = ok(
      await prepCore.call(
        'token.create',
        {
          scope: 'workspace',
          workspaceIds: [workspaceId],
          ownerUserId: owner.userId,
          expiresAt: '2999-01-01T00:00:00.000Z',
        },
        administrator.session
      )
    ) as { readonly record: { readonly tokenId: string } };
    ownerTokenId = issued.record.tokenId;
  } finally {
    await prepCore.stop().catch(() => {});
  }
});

afterAll(async () => {
  await shutdownAllCoreStorageClients();
  await disposeCores();
  await provider?.close();
});

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

interface StartedHarnessTurn {
  readonly turnId: string;
  readonly attemptId: string;
  readonly limitBeforeAck: number | null | undefined;
  readonly executionDeadline: number;
  readonly launchId: string;
  readonly snapshotId: string;
  readonly sandboxBindingRef: string;
  readonly harnessInstanceId: string;
  readonly finish: (status?: 'completed' | 'interrupted') => void;
}

async function setupDrainScanRunner() {
  seed.needHost();
  const dataRoot = await copyRoot(seed.team.dataRoot);
  const { workspaceId, owner } = seed.team;
  const runtimeConfig = createRuntimeConfigManager({ dataRoot });

  const fault: DrainFaultController = {
    failListRemaining: 0,
    failListAlways: false,
    failListForDrainOnly: false,
    failBeginDrainRemaining: 0,
    failBeginDrainAlways: false,
    listFailureCount: 0,
    beginDrainFailureCount: 0,
  };
  mockState.faultControllers.set(dataRoot, fault);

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
    slotCount: 2,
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

  const createdSandboxes: Array<{
    readonly sandboxId: string;
    readonly sandboxBindingRef: string;
  }> = [];
  const deletedSandboxes: string[] = [];
  const interruptsByTurn = new Map<string, number[]>();
  const refuseCloseLaunchIds = new Set<string>();
  const onCloseAttempt = new Map<string, () => void>();
  const finalStatusResolvers = new Map<string, (status: BrokerWorkerFinalStatus) => void>();
  const pendingFinalStatuses = new Map<string, BrokerWorkerFinalStatus>();
  const startedByTurn = new Map<string, StartedHarnessTurn>();
  const startWaiters = new Map<string, (started: StartedHarnessTurn) => void>();
  const snapshotByTurn = new Map<string, string>();

  const realBroker = createWorkerHarnessBroker({
    dataRoot,
    gateway,
    runtimeConfig,
    readWorkerAdmission: async () => null,
    onRawOutputStop: async () => {},
  });

  const broker: WorkerHarnessBroker = {
    ...realBroker,
    registerWorkerSession(environmentPackage, sandboxBindingRef, options) {
      snapshotByTurn.set(environmentPackage.scope.turnId, environmentPackage.snapshotId);
      return realBroker.registerWorkerSession(environmentPackage, sandboxBindingRef, options);
    },
    waitForCompatiblePoll: async () => {},
    hasFeature: () => false,
    isWorkingOn: () => false,
    sendHarnessCommand: async (sandboxBindingRef, operation, bodyOrFn, _signal, options) => {
      const harnessInstanceId = options?.harnessInstanceId ?? 'hi_default';
      const body =
        typeof bodyOrFn === 'function'
          ? ((await bodyOrFn({ harnessInstanceId, sequence: 1 })) as Record<string, unknown>)
          : (bodyOrFn as Record<string, unknown>);
      const launchId = String(body.launchId ?? '');

      if (operation === 'session.open') {
        const result: BrokerHarnessResult = {
          disposition: 'succeeded',
          body: {
            state: 'open',
            maxActiveTurns: Number(body.maxActiveTurns ?? 2),
            nativeHandleState: 'ready',
            nativeHandleDigest: sha256Hex(`open:${launchId}`),
          },
        };
        return result;
      }
      if (operation === 'session.inspect') {
        return {
          disposition: 'succeeded',
          body: {
            state: 'open',
            childState: 'absent',
            cleanupState: 'clean',
            nativeHandleState: 'ready',
            nativeHandleDigest: sha256Hex(`inspect:${launchId}`),
          },
        };
      }
      if (operation === 'turn.start') {
        const turnId = String(body.turnId ?? '');
        const snapshotId = snapshotByTurn.get(turnId) ?? '';
        const started: StartedHarnessTurn = {
          turnId,
          attemptId: String(body.leaseId),
          limitBeforeAck: runner.attemptDeadlines().get(String(body.leaseId)),
          executionDeadline: Date.parse(String(body.deadline)),
          launchId,
          snapshotId,
          sandboxBindingRef,
          harnessInstanceId,
          finish: (status = 'completed') => {
            const finalStatus: BrokerWorkerFinalStatus = {
              sequence: 1,
              status,
              stopReason: status === 'interrupted' ? 'interrupted' : 'completed',
              evidenceManifestDigests: {},
              rawBody: {},
              acceptedAt: new Date().toISOString(),
            };
            const resolver = finalStatusResolvers.get(snapshotId);
            if (resolver) {
              finalStatusResolvers.delete(snapshotId);
              resolver(finalStatus);
            } else {
              pendingFinalStatuses.set(snapshotId, finalStatus);
            }
          },
        };
        startedByTurn.set(turnId, started);
        const waiter = startWaiters.get(turnId);
        if (waiter) {
          startWaiters.delete(turnId);
          waiter(started);
        }
        return {
          disposition: 'succeeded',
          body: {
            state: 'started',
            nativeHandleState: 'ready',
            nativeHandleDigest: sha256Hex(`start:${launchId}`),
          },
        };
      }
      if (operation === 'turn.interrupt') {
        const turnId = String(body.turnId ?? '');
        const list = interruptsByTurn.get(turnId) ?? [];
        list.push(Date.now());
        interruptsByTurn.set(turnId, list);
        return {
          disposition: 'succeeded',
          body: { state: 'interrupted', childState: 'absent' },
        };
      }
      if (operation === 'session.close') {
        onCloseAttempt.get(launchId)?.();
        if (refuseCloseLaunchIds.has(launchId)) {
          return {
            disposition: 'refused',
            body: { reasonCode: 'cleanup_required' },
          };
        }
        return {
          disposition: 'succeeded',
          body: { state: 'closed', childState: 'absent', privateState: 'absent' },
        };
      }
      return { disposition: 'succeeded', body: {} };
    },
    waitForFinalStatus: (snapshotId, signal) => {
      const immediate = pendingFinalStatuses.get(snapshotId);
      if (immediate) {
        pendingFinalStatuses.delete(snapshotId);
        return Promise.resolve(immediate);
      }
      return new Promise<BrokerWorkerFinalStatus>((resolve, reject) => {
        const onAbort = () => {
          finalStatusResolvers.delete(snapshotId);
          reject(signal?.reason ?? new Error('aborted'));
        };
        if (signal?.aborted) {
          onAbort();
          return;
        }
        signal?.addEventListener('abort', onAbort, { once: true });
        finalStatusResolvers.set(snapshotId, (status) => {
          signal?.removeEventListener('abort', onAbort);
          resolve(status);
        });
      });
    },
    readFinalStatus: () => null,
  };

  const pinnedReady = {
    deploymentId: target.deploymentId,
    identityId: target.identityId,
    targetId: target.targetId,
    physicalEpoch,
    connectionGeneration,
    receiptStoreId,
    connectionId: `conn_${connectionGeneration}`,
  };
  let hostSyncSeq = 0;
  const hostStatuses = new Map<string, HostObjectStatus>();
  async function syncHostInventory() {
    hostSyncSeq += 1;
    await mutateNanoHostDesiredObjectsOffMain(dataRoot, {
      mutation: {
        kind: 'apply-sync',
        targetId: pinnedReady.targetId,
        observer: {
          identityId: pinnedReady.identityId,
          deploymentId: pinnedReady.deploymentId,
          receiptStoreId,
        },
        inventory: {
          schemaVersion: 1,
          session: {
            physicalEpoch,
            connectionGeneration,
            receiptStoreId,
          },
          seq: hostSyncSeq,
          appliedRevision: 0,
          health: { status: 'healthy', ownerReviewLagMs: 0 },
          objects: [...hostStatuses.values()],
        },
      },
      pinnedReady,
    });
  }

  const runner = createWorkerTurnRunner({
    dataRoot,
    releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    hosts: {
      readCurrentReadiness: () => readiness,
      watchEpochEnd: () => () => {},
      objectExchange: {
        waitForSessionReady: async () => {},
        startSandboxObject: async (req: { readonly spec: HostSandboxObjectSpec }) => {
          await mutateNanoHostDesiredObjectsOffMain(dataRoot, {
            mutation: {
              kind: 'admit-sandbox-allocation',
              targetId: target.targetId,
              spec: req.spec,
            },
            pinnedReady,
          });
          hostStatuses.set(req.spec.sandboxId, {
            id: req.spec.sandboxId,
            kind: 'sandbox',
            phase: 'running',
            attempt: 1,
            facts: { state: 'created' },
          });
          await syncHostInventory();
          createdSandboxes.push({
            sandboxId: req.spec.sandboxId,
            sandboxBindingRef: req.spec.sandboxBindingRef,
          });
          return {
            state: 'created',
            sandboxId: req.spec.sandboxId,
            incarnationId: req.spec.sandboxId,
          };
        },
        awaitSandboxBridgeOpen: async () => ({ open: true }),
        closeSandboxBridge: async () => ({ closed: true }),
        runTransferObject: async (req: {
          readonly operation: string;
          readonly spec?: Readonly<Record<string, unknown>>;
        }) => {
          if (req.operation === 'file.export') return { state: 'absent' };
          if (req.operation === 'workspace.collect') {
            if (req.spec?.mode === 'baseline') {
              return { outcome: 'baseline', head: EMPTY_DIRECTORY };
            }
            return { outcome: 'no_new_head', unstable: false };
          }
          return { ok: true };
        },
        stopSandboxObject: async (req: {
          readonly sandboxId: string;
          readonly incarnationId: string;
          readonly deleteRequestId: string;
          readonly originPhysicalEpoch: string;
        }) => {
          deletedSandboxes.push(req.sandboxId);
          const desiredSet = await readNanoHostDesiredSetOffMain(dataRoot, target.targetId);
          const currentRec = desiredSet.records.find((row) => row.objectId === req.sandboxId);
          if (currentRec && currentRec.want === 'run') {
            await mutateNanoHostDesiredObjectsOffMain(dataRoot, {
              mutation: {
                kind: 'advance-want',
                targetId: target.targetId,
                objectId: req.sandboxId,
                want: 'absent',
                advanceRequestId: req.deleteRequestId,
              },
              pinnedReady,
            });
          }
          hostStatuses.set(req.sandboxId, {
            id: req.sandboxId,
            kind: 'sandbox',
            phase: 'absent',
            proof: {
              kind: 'exact_stop',
              incarnationId: req.incarnationId,
              sandboxId: req.sandboxId,
              originPhysicalEpoch: req.originPhysicalEpoch,
              observingPhysicalEpoch: req.originPhysicalEpoch,
              writerObservation: {},
            },
          });
          await syncHostInventory();
          return {
            state: 'deleted',
            originPhysicalEpoch: req.originPhysicalEpoch,
            observingPhysicalEpoch: req.originPhysicalEpoch,
            sandboxId: req.sandboxId,
            incarnationId: req.incarnationId,
            proofKind: 'exact',
          };
        },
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

  await runner.recover();
  runner.start();

  const scope = workspaceHistory(dataRoot, workspaceId, CORE_CALLER);
  const threadOwner = { kind: 'workspace' as const, workspaceId };

  async function enqueueAndStart(label: string): Promise<StartedHarnessTurn> {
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
    const startedPromise = new Promise<StartedHarnessTurn>((resolve, reject) => {
      const existing = startedByTurn.get(turnId);
      if (existing) {
        resolve(existing);
        return;
      }
      const timer = setInterval(() => {
        void getTurnMetadata(scope, turnId)
          .then((meta) => {
            if (meta && meta.status !== 'pending' && meta.status !== 'running') {
              clearInterval(timer);
              startWaiters.delete(turnId);
              reject(
                new Error(
                  `Turn "${label}" ended (${meta.status}) before start: ${meta.error?.code ?? 'none'}: ${meta.error?.message ?? 'no message'}`
                )
              );
            }
          })
          .catch(() => {});
      }, 100);
      startWaiters.set(turnId, (started) => {
        clearInterval(timer);
        resolve(started);
      });
    });
    await runner.turnExecution.begin(
      { workspaceId, threadId: thread.id, turnId },
      {
        requestId: randomUUID(),
        modelId: null,
        storageChoice: null,
        credential: { kind: 'token', id: ownerTokenId },
        serverAdminTokenId: null,
      }
    );
    return startedPromise;
  }

  async function isDurablyDraining(sandboxId: string): Promise<boolean> {
    const open = await mockState.actualListOpenSandboxes!(dataRoot);
    const sbx = open.find((row) => row.sandboxRuntimeId === sandboxId);
    return sbx?.drainState === 'draining' && sbx.drainCutoffAt !== null;
  }

  return {
    dataRoot,
    fault,
    createdSandboxes,
    deletedSandboxes,
    interruptsByTurn,
    refuseCloseLaunchIds,
    onCloseAttempt,
    enqueueAndStart,
    attemptDeadlines: runner.attemptDeadlines,
    isDurablyDraining,
    close: async () => {
      fault.failListAlways = false;
      fault.failListRemaining = 0;
      fault.failBeginDrainAlways = false;
      fault.failBeginDrainRemaining = 0;
      shutdown.abort();
      await runner.stop();
      mockState.faultControllers.delete(dataRoot);
    },
  };
}

it('switches recovery attention from placement to execution only when the Harness acknowledges turn.start', async () => {
  const ctx = await setupDrainScanRunner();
  try {
    const turn = await ctx.enqueueAndStart('Run beyond the placement limit');
    expect(turn.limitBeforeAck).toBeLessThan(turn.executionDeadline);
    await expect
      .poll(() => ctx.attemptDeadlines().get(turn.attemptId))
      .toBe(turn.executionDeadline);
    turn.finish();
  } finally {
    await ctx.close();
  }
});

describe('WorkerTurnRunner scheduled drain retry on scan failure (A-SBX-34)', () => {
  it('leaves an active sibling running across a short scan outage, persists durable Draining on recovery, and keeps admission closed', async () => {
    const ctx = await setupDrainScanRunner();
    try {
      const turnA = await ctx.enqueueAndStart('Short scan outage A');
      const turnB = await ctx.enqueueAndStart('Short scan outage B');
      expect(turnB.sandboxBindingRef).toBe(turnA.sandboxBindingRef);
      expect(ctx.createdSandboxes).toHaveLength(1);
      const sbx1 = ctx.createdSandboxes[0]!.sandboxId;

      ctx.refuseCloseLaunchIds.add(turnA.launchId);
      let closeSeen!: () => void;
      const closeSeenPromise = new Promise<void>((resolve) => {
        closeSeen = resolve;
      });
      ctx.onCloseAttempt.set(turnA.launchId, () => {
        // Reject initial list read + 3 scheduled reconcile scans, then recover cleanly.
        ctx.fault.failListRemaining = 4;
        closeSeen();
      });

      turnA.finish('completed');
      await closeSeenPromise;

      // Wait until all 4 injected list failures have occurred via the real scheduled retry timer.
      await expect.poll(() => ctx.fault.listFailureCount, { timeout: 5_000, interval: 50 }).toBe(4);

      // Short outage MUST NOT interrupt healthy sibling B, and recovery MUST persist durable Draining.
      await expect
        .poll(() => ctx.isDurablyDraining(sbx1), { timeout: 5_000, interval: 50 })
        .toBe(true);
      expect(ctx.interruptsByTurn.get(turnB.turnId) ?? []).toHaveLength(0);

      // Admission MUST remain closed: Turn C lands in a fresh Sandbox, never in S1.
      const turnC = await ctx.enqueueAndStart('Short scan outage C');
      expect(turnC.sandboxBindingRef).not.toBe(turnA.sandboxBindingRef);
      turnC.finish('completed');

      // Sibling B completes normally and triggers whole-Sandbox physical stop and release on S1.
      turnB.finish('completed');
      await expect
        .poll(() => ctx.deletedSandboxes.includes(sbx1), { timeout: 10_000, interval: 50 })
        .toBe(true);
      await expect
        .poll(async () => (await listOpenExecutionSandboxesOffMain(ctx.dataRoot)).length, {
          timeout: 10_000,
          interval: 50,
        })
        .toBe(0);
    } finally {
      await ctx.close();
    }
  }, 30_000);

  it('interrupts an active sibling once the drain retry budget expires during persistent scan failures and keeps retrying with admission closed until stop', async () => {
    const runExhaustionCase = async (mode: 'persistent-list' | 'write-then-persistent-list') => {
      const ctx = await setupDrainScanRunner();
      try {
        const turnA = await ctx.enqueueAndStart(`${mode} A`);
        const turnB = await ctx.enqueueAndStart(`${mode} B`);
        expect(turnB.sandboxBindingRef).toBe(turnA.sandboxBindingRef);
        expect(ctx.createdSandboxes).toHaveLength(1);
        const sbx1 = ctx.createdSandboxes[0]!.sandboxId;

        ctx.refuseCloseLaunchIds.add(turnA.launchId);
        let closeStartedAtMs = 0;
        let closeSeen!: () => void;
        const closeSeenPromise = new Promise<void>((resolve) => {
          closeSeen = resolve;
        });
        ctx.onCloseAttempt.set(turnA.launchId, () => {
          closeStartedAtMs = Date.now();
          if (mode === 'persistent-list') {
            ctx.fault.failListAlways = true;
          } else {
            // Let the initial list read succeed, reject the first begin-drain write, then fail all scans.
            ctx.fault.failBeginDrainRemaining = 1;
          }
          closeSeen();
        });

        turnA.finish('completed');
        await closeSeenPromise;

        if (mode === 'write-then-persistent-list') {
          await expect
            .poll(() => ctx.fault.beginDrainFailureCount, { timeout: 5_000, interval: 25 })
            .toBe(1);
          ctx.fault.failListAlways = true;
        }

        // During the first ~2 seconds, scheduled reconcile scans MUST keep retrying without
        // interrupting B prematurely.
        await expect
          .poll(() => ctx.fault.listFailureCount, { timeout: 5_000, interval: 50 })
          .toBeGreaterThanOrEqual(4);
        expect(ctx.interruptsByTurn.get(turnB.turnId) ?? []).toHaveLength(0);
        expect(await ctx.isDurablyDraining(sbx1)).toBe(false);

        // Once the 15 s drain retry budget expires during persistent scan failures, the scheduled
        // reconcile retry path MUST interrupt active sibling B rather than leaving it on the 2 h timer.
        await expect
          .poll(() => (ctx.interruptsByTurn.get(turnB.turnId) ?? []).length, {
            timeout: 18_000,
            interval: 100,
          })
          .toBe(1);

        const interruptedAtMs = ctx.interruptsByTurn.get(turnB.turnId)![0]!;
        expect(interruptedAtMs - closeStartedAtMs).toBeGreaterThanOrEqual(14_500);
        expect(await ctx.isDurablyDraining(sbx1)).toBe(false);

        // While B has not yet closed, retries MUST continue and MUST NOT spam duplicate interrupts.
        const failuresAtInterrupt = ctx.fault.listFailureCount;
        await expect
          .poll(() => ctx.fault.listFailureCount, { timeout: 3_000, interval: 50 })
          .toBeGreaterThan(failuresAtInterrupt + 1);
        expect(ctx.interruptsByTurn.get(turnB.turnId) ?? []).toHaveLength(1);

        // Admission MUST stay closed even when durable Draining is still unrecorded in SQLite:
        // keep begin-drain failing while letting Turn C read slots -> C MUST get a fresh Sandbox.
        ctx.fault.failBeginDrainAlways = true;
        ctx.fault.failListAlways = false;
        const turnC = await ctx.enqueueAndStart(`${mode} C`);
        expect(turnC.sandboxBindingRef).not.toBe(turnA.sandboxBindingRef);
        expect(await ctx.isDurablyDraining(sbx1)).toBe(false);
        turnC.finish('completed');

        // Unblock storage and let B confirm the interrupt -> whole-Sandbox physical stop executes.
        ctx.fault.failBeginDrainAlways = false;
        turnB.finish('interrupted');
        await expect
          .poll(() => ctx.deletedSandboxes.includes(sbx1), { timeout: 10_000, interval: 50 })
          .toBe(true);
        await expect
          .poll(async () => (await listOpenExecutionSandboxesOffMain(ctx.dataRoot)).length, {
            timeout: 10_000,
            interval: 50,
          })
          .toBe(0);
      } finally {
        await ctx.close();
      }
    };

    const results = await Promise.allSettled([
      runExhaustionCase('persistent-list'),
      runExhaustionCase('write-then-persistent-list'),
    ]);
    const failures = results.filter(
      (result): result is PromiseRejectedResult => result.status === 'rejected'
    );
    if (failures.length > 0) {
      throw failures[0]!.reason;
    }
  }, 60_000);
});
