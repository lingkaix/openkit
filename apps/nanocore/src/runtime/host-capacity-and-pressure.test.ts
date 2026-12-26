// openkit-test-platform: posix
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import {
  type HostObjectStatus,
  type HostSandboxObjectSpec,
  NANOHOST_OBJECT_EXCHANGE_MAX_OBJECTS,
  NANOHOST_OBJECTS_PER_SANDBOX_BUDGET,
} from '@openkit/worker-protocol';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { GatewayModule } from '../composition/gateway.js';
import type { HostsCoreModule } from '../composition/hosts.js';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import { OperationError } from '../operation-error.js';
import { ControlStoreBusyError } from '../storage/control-store-config.js';
import { commandInputHash } from '../storage/control-store-input.js';
import { shutdownAllCoreStorageClients } from '../storage/core-write-entry.js';
import { listOpenExecutionSandboxesOffMain } from '../storage/execution-turn-storage-ops.js';
import {
  mutateNanoHostDesiredObjectsOffMain,
  readNanoHostDesiredSetOffMain,
  readWorkerImageEnvironmentOffMain,
} from '../storage/nanohost-desired-objects-storage-ops.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { copyRoot, disposeCores } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import { seedWorkers, WORKER_AGENT, type WorkerSeed } from '../test-support/outside-host.js';
import { materializeRuntimeImage } from '../worker-environments/worker-environment-preparation.js';
import { NanoHostEffectNotEnqueuedError } from './nanohost-effect-identity.js';
import {
  mutateNanoHostRuntimeTargetOffMain,
  readNanoHostRuntimeTargetOffMain,
} from './nanohost-lifecycle.js';
import {
  createNanoHostObjectExchange,
  type NanoHostObjectExchange,
  NanoHostObjectExchangeError,
} from './nanohost-object-exchange.js';
import { workerInputId } from './turn-command-operations.js';
import { getTurnMetadata, workspaceHistory } from './work-history.js';
import { createThread, createTurn, recordTurn } from './work-history-writes.js';
import { createWorkerEnvironmentRuntimeEffects } from './worker-environment-runtime-effects.js';
import {
  type BrokerWorkerFinalStatus,
  createWorkerHarnessBroker,
  type WorkerHarnessBroker,
} from './worker-harness-broker.js';
import {
  type WorkerStorageLayout,
  workerStorageLayoutDigest,
} from './worker-storage-binding-records.js';
import { createWorkerTurnRunner } from './worker-turn-runner.js';
import { EMPTY_DIRECTORY } from './workspace-collect-wire.js';

const headroomHook = vi.hoisted(() => ({
  headroomCalls: 0,
  fullSetCalls: 0,
  beforeHeadroomRead: null as null | (() => void),
}));

vi.mock('../storage/nanohost-desired-objects-storage-ops.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../storage/nanohost-desired-objects-storage-ops.js')>();
  return {
    ...actual,
    readNanoHostDesiredSetOffMain: async (
      ...args: Parameters<typeof actual.readNanoHostDesiredSetOffMain>
    ) => {
      headroomHook.fullSetCalls += 1;
      return actual.readNanoHostDesiredSetOffMain(...args);
    },
    checkNanoHostSandboxHeadroomOffMain: async (
      ...args: Parameters<typeof actual.checkNanoHostSandboxHeadroomOffMain>
    ) => {
      headroomHook.headroomCalls += 1;
      headroomHook.beforeHeadroomRead?.();
      return actual.checkNanoHostSandboxHeadroomOffMain(...args);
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

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
});

afterAll(async () => {
  await shutdownAllCoreStorageClients();
  await disposeCores();
  await provider?.close();
});

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

interface StartedTurn {
  readonly turnId: string;
  readonly launchId: string;
  readonly snapshotId: string;
  readonly sandboxBindingRef: string;
  readonly finish: (status?: 'completed' | 'interrupted') => void;
}

async function setupCapacityAndPressureRunner(options: {
  readonly slotCount: number;
  readonly useRealInspectImage?: boolean;
  readonly onBeforeRunImage?: (input: {
    readonly operation: string;
    readonly seedRemovingObjects: (count: number) => Promise<string[]>;
  }) => Promise<void>;
  readonly onBeforeStartSandbox?: (input: {
    readonly spec: HostSandboxObjectSpec;
    readonly seedRemovingObjects: (count: number) => Promise<string[]>;
  }) => Promise<void>;
  readonly onStartSandboxError?: (error: unknown) => void;
  readonly onSandboxAdmitted?: (input: {
    readonly spec: HostSandboxObjectSpec;
    readonly exchange: NanoHostObjectExchange;
    readonly syncObject: (status: HostObjectStatus) => Promise<void>;
    readonly syncAll: () => Promise<void>;
  }) => Promise<void>;
}) {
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
    slotCount: options.slotCount,
  });

  const shutdown = new AbortController();
  const leaseLoss = new AbortController();
  const readiness = {
    targetId: target.targetId,
    identityId: target.identityId,
    deploymentId: target.deploymentId,
    physicalEpoch,
    receiptStoreId,
    connectionGeneration,
    connectionId: `conn_${connectionGeneration}`,
    transportRevision: 6,
    readySince: now,
    maxSlots: options.slotCount,
    supportedFeatures: [],
  };

  const pinnedReady = {
    deploymentId: target.deploymentId,
    identityId: target.identityId,
    targetId: target.targetId,
    physicalEpoch,
    connectionGeneration,
    receiptStoreId,
    connectionId: readiness.connectionId,
  };

  const exchange = createNanoHostObjectExchange({
    now: () => new Date().toISOString(),
    requireExchangeReadiness: () => readiness,
    readCurrentReadiness: () => readiness,
    readHostLease: () => ({ physicalEpoch, loss: leaseLoss.signal }),
    readFallbackTargetId: () => target.targetId,
    readNativeStorage: () => undefined,
    readCoreDb: () => ({ dataRoot }),
    onHealthySync: () => {},
    readSettledPreparedImage: async () => null,
    settlePreparedImage: async () => {},
  });

  const physicalConnection = {};
  let hostSyncSeq = 0;
  let hostAppliedRevision = 0;
  const hostStatuses = new Map<string, HostObjectStatus>();
  let syncChain = Promise.resolve();

  const syncAll = async () => {
    const step = syncChain.then(async () => {
      hostSyncSeq += 1;
      const desired = await exchange.exchange(
        physicalConnection,
        Buffer.from(
          JSON.stringify({
            schemaVersion: 1,
            session: {
              physicalEpoch,
              connectionGeneration,
              receiptStoreId,
            },
            seq: hostSyncSeq,
            appliedRevision: hostAppliedRevision,
            health: { status: 'healthy', ownerReviewLagMs: 0 },
            objects: [...hostStatuses.values()],
          })
        )
      );
      hostAppliedRevision = desired.revision;
      for (const object of desired.objects) {
        if (object.want === 'forget' || hostStatuses.has(object.id)) continue;
        hostStatuses.set(object.id, {
          id: object.id,
          kind: object.kind,
          phase: 'queued',
          waitsFor: [],
        } as HostObjectStatus);
      }
    });
    syncChain = step.catch(() => {});
    return step;
  };

  const syncObject = async (status: HostObjectStatus) => {
    hostStatuses.set(status.id, status);
    await syncAll();
  };

  // Complete initial empty sync so `waitForSessionReady` resolves cleanly.
  await syncAll();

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

  const stopCalls: string[] = [];
  const startedByTurn = new Map<string, StartedTurn>();
  const startWaiters = new Map<string, (started: StartedTurn) => void>();
  const finalStatusResolvers = new Map<string, (status: BrokerWorkerFinalStatus) => void>();
  const pendingFinalStatuses = new Map<string, BrokerWorkerFinalStatus>();
  const snapshotByTurn = new Map<string, string>();
  const lineageByTurn = new Map<
    string,
    {
      readonly workspaceId: string;
      readonly threadId: string;
      readonly turnId: string;
      readonly launchId: string;
      readonly packageSnapshotId: string;
      readonly requestId: string;
    }
  >();

  const realBroker = createWorkerHarnessBroker({
    dataRoot,
    gateway,
    runtimeConfig,
    readWorkerAdmission: async () => null,
    onRawOutputStop: async () => {},
  });

  const broker: WorkerHarnessBroker = {
    ...realBroker,
    registerWorkerSession(environmentPackage, sandboxBindingRef, opts) {
      snapshotByTurn.set(environmentPackage.scope.turnId, environmentPackage.snapshotId);
      lineageByTurn.set(environmentPackage.scope.turnId, {
        workspaceId: environmentPackage.scope.workspaceId,
        threadId: environmentPackage.scope.threadId,
        turnId: environmentPackage.scope.turnId,
        launchId: environmentPackage.scope.launchId,
        packageSnapshotId: environmentPackage.snapshotId,
        requestId: environmentPackage.scope.requestId ?? '',
      });
      return realBroker.registerWorkerSession(environmentPackage, sandboxBindingRef, opts);
    },
    waitForCompatiblePoll: async () => {},
    hasFeature: () => false,
    isWorkingOn: () => false,
    sendHarnessCommand: async (sandboxBindingRef, operation, bodyOrFn, _signal, opts) => {
      const harnessInstanceId = opts?.harnessInstanceId ?? 'hi_default';
      const body =
        typeof bodyOrFn === 'function'
          ? ((await bodyOrFn({ harnessInstanceId, sequence: 1 })) as Record<string, unknown>)
          : (bodyOrFn as Record<string, unknown>);
      const launchId = String(body.launchId ?? '');

      if (operation === 'session.open') {
        return {
          disposition: 'succeeded',
          body: {
            state: 'open',
            maxActiveTurns: Number(body.maxActiveTurns ?? 1),
            nativeHandleState: 'ready',
            nativeHandleDigest: sha256Hex(`open:${launchId}`),
          },
        };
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
        const started: StartedTurn = {
          turnId,
          launchId,
          snapshotId,
          sandboxBindingRef,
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
      if (operation === 'session.close') {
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

  const wrappedExchange: NanoHostObjectExchange = {
    ...exchange,
    runImageObject: async (req) => {
      if (options.onBeforeRunImage) {
        await options.onBeforeRunImage({ operation: req.operation, seedRemovingObjects });
      }
      const promise = exchange.runImageObject(req);
      void (async () => {
        for (let i = 0; i < 100; i += 1) {
          const rec = await exchange.readImageObjectStatus(req.objectId, pinnedReady.targetId);
          if (rec) {
            await syncAll();
            const result =
              req.operation === 'image.acquire'
                ? { digest: imageEnv.defaults!.imageDigest }
                : {
                    digest: imageEnv.defaults!.imageDigest,
                    releaseIdentity: null,
                    environmentDefaults: {
                      defaultsDigest: imageEnv.defaults!.defaultsDigest,
                      values: imageEnv.defaults!.values,
                    },
                    platform: LAYOUT.platform,
                    storageLayout: LAYOUT,
                  };
            await syncObject({
              id: req.objectId,
              kind: 'image',
              phase: 'succeeded',
              attempt: 1,
              result,
            });
            return;
          }
          await new Promise((r) => setTimeout(r, 15));
        }
      })().catch(() => {});
      return promise;
    },
    startSandboxObject: async (req) => {
      if (options.onBeforeStartSandbox) {
        await options.onBeforeStartSandbox({ spec: req.spec, seedRemovingObjects });
      }
      const promise = exchange.startSandboxObject(req).catch((error) => {
        options.onStartSandboxError?.(error);
        throw error;
      });
      // Once admitted into desired objects, let the Host simulator report status asynchronously.
      void (async () => {
        for (let i = 0; i < 100; i += 1) {
          const rec = await exchange.readSandboxObjectStatus(req.spec.incarnationId, req.targetId);
          if (rec) {
            // Expose the newly admitted Sandbox (`contactLevel = 1`) before reporting Host status.
            await syncAll();
            if (options.onSandboxAdmitted) {
              await options.onSandboxAdmitted({ spec: req.spec, exchange, syncObject, syncAll });
            } else {
              const initializedTargets = req.spec.storage.targets
                .map(({ target: t, volumeRef }) => ({ target: t, volumeRef, initialized: true }))
                .sort((a, b) => (a.target < b.target ? -1 : 1));
              const outcomeDigest = `sha256:${sha256CanonicalJson({
                sandboxId: req.spec.sandboxId,
                state: 'created',
                storage: { ...req.spec.storage, targets: initializedTargets },
              })}`;
              await syncObject({
                id: req.spec.incarnationId,
                kind: 'sandbox',
                phase: 'running',
                attempt: 1,
                facts: {
                  requestId: req.spec.createRequestId,
                  state: 'created',
                  outcomeDigest,
                  bridgeOpen: true,
                },
              });
            }
            return;
          }
          await new Promise((r) => setTimeout(r, 15));
        }
      })().catch(() => {});
      return promise;
    },
    awaitSandboxBridgeOpen: async () => ({ open: true }),
    closeSandboxBridge: async () => ({ closed: true }),
    runTransferObject: async (req) => {
      if (req.operation === 'file.export') {
        const spec = req.spec as Record<string, unknown>;
        const relativePath = String(spec.relativePath ?? '');
        const turnId = String(spec.turnId ?? '');
        const lineage = lineageByTurn.get(turnId);
        if (relativePath.endsWith('events.jsonl') && lineage) {
          const dir = join(dataRoot, 'tmp-exports');
          await mkdir(dir, { recursive: true });
          const stagingPath = join(dir, `${randomUUID()}-events.jsonl`);
          const line = JSON.stringify({
            lineage,
            schemaVersion: 1,
            sequence: 1,
            kind: 'event',
            event: {
              type: 'turn.completed',
              data: { status: 'completed', stopReason: 'completed', evidenceManifestDigests: {} },
            },
          });
          await writeFile(stagingPath, `${line}\n`, 'utf8');
          return { state: 'staged', stagingPath };
        }
        return { state: 'absent' };
      }
      if (req.operation === 'workspace.collect') {
        if ((req.spec as Record<string, unknown>).mode === 'baseline') {
          return { outcome: 'baseline', head: EMPTY_DIRECTORY };
        }
        return { outcome: 'no_new_head', unstable: false };
      }
      return { ok: true };
    },
    stopSandboxObject: async (req) => {
      stopCalls.push(req.sandboxId);
      const stopPromise = exchange.stopSandboxObject(req);
      void (async () => {
        await new Promise((r) => setTimeout(r, 20));
        await syncAll();
        await syncObject({
          id: req.incarnationId,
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
        hostStatuses.delete(req.incarnationId);
        await syncAll();
      })().catch(() => {});
      return stopPromise;
    },
  };

  const realRuntimeEffects = createWorkerEnvironmentRuntimeEffects({
    objectExchange: wrappedExchange,
  });

  const runner = createWorkerTurnRunner({
    dataRoot,
    hosts: {
      readCurrentReadiness: () => readiness,
      watchEpochEnd: () => () => {},
      renewHostLease: () => {},
      objectExchange: wrappedExchange,
    } as unknown as HostsCoreModule,
    gateway,
    runtimeConfig,
    runtimeEffects: options.useRealInspectImage
      ? realRuntimeEffects
      : {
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

  function waitForStart(turnId: string): Promise<StartedTurn> {
    const existing = startedByTurn.get(turnId);
    if (existing) return Promise.resolve(existing);
    return new Promise<StartedTurn>((resolve, reject) => {
      const timer = setTimeout(() => {
        startWaiters.delete(turnId);
        reject(new Error(`Timed out waiting for turn ${turnId} to start.`));
      }, 20_000);
      startWaiters.set(turnId, (started) => {
        clearTimeout(timer);
        resolve(started);
      });
    });
  }

  function makeDummySandboxSpec(incarnationId: string): HostSandboxObjectSpec {
    return {
      incarnationId,
      sandboxId: incarnationId,
      attemptId: allocateEntityId('attempt'),
      leaseId: allocateEntityId('attempt'),
      packageSnapshotId: `aep_${randomUUID()}`,
      backendSessionId: incarnationId,
      originPhysicalEpoch: physicalEpoch,
      createRequestId: sha256Hex(`create-${incarnationId}`),
      deleteRequestId: sha256Hex(`delete-${incarnationId}`),
      bridgeOpenRequestId: sha256Hex(`bopen-${incarnationId}`),
      bridgeCloseRequestId: sha256Hex(`bclose-${incarnationId}`),
      imageDigest: `sha256:${'a'.repeat(64)}`,
      sandboxBindingRef: `sbind_${incarnationId}`,
      sandboxIntegrationBindingRef: `sibind_${incarnationId}`,
      policyIntent: {},
      storage: {
        attachmentGeneration: 1,
        layoutDigest: `sha256:${'b'.repeat(64)}`,
        scopeDigest: `sha256:${'c'.repeat(64)}`,
        storageRef: allocateEntityId('wst'),
        targets: [{ target: '/workspace', volumeRef: `vol_${randomUUID()}` }],
      },
      createInput: { kind: 'sandbox-create' },
    };
  }

  /** Seeds `count` removing (`want = 'absent'`, exposed) Sandbox objects in `host_desired_objects`. */
  async function seedRemovingObjects(count: number): Promise<string[]> {
    const ids: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const objectId = allocateEntityId('sbxi');
      ids.push(objectId);
      await mutateNanoHostDesiredObjectsOffMain(dataRoot, {
        mutation: {
          kind: 'upsert',
          targetId: pinnedReady.targetId,
          object: {
            id: objectId,
            kind: 'sandbox',
            want: 'absent',
            spec: makeDummySandboxSpec(objectId),
          },
          originEpochId: physicalEpoch,
        },
        pinnedReady,
      });
    }
    // Single sync exposes all seeded removing objects (`absentSentRevision` stamped, `contactLevel = 1`),
    // and the Host tracks them as queued for stop while they await proof.
    await syncAll();
    for (const objectId of ids) {
      hostStatuses.set(objectId, {
        id: objectId,
        kind: 'sandbox',
        phase: 'queued',
        waitsFor: [],
      });
    }
    return ids;
  }

  /** Reports removing objects stopped so Core advances them to `forget` and releases object-set room. */
  async function forgetObjects(objectIds: readonly string[]): Promise<void> {
    const beforeCount = (await readNanoHostDesiredSetOffMain(dataRoot, pinnedReady.targetId))
      .records.length;
    for (const objectId of objectIds) {
      hostStatuses.set(objectId, {
        id: objectId,
        kind: 'sandbox',
        phase: 'absent',
        proof: {
          kind: 'exact_stop',
          incarnationId: objectId,
          sandboxId: objectId,
          originPhysicalEpoch: physicalEpoch,
          observingPhysicalEpoch: physicalEpoch,
          writerObservation: {},
        },
      });
    }
    // Two syncs: first reports `absent/exact_stop` -> Core moves `want` to `forget` and stamps
    // `forgetSentRevision`; second omits forgotten objects at updated `appliedRevision` so Core deletes them.
    await syncAll();
    const afterFirst = await readNanoHostDesiredSetOffMain(dataRoot, pinnedReady.targetId);
    for (const objectId of objectIds) {
      const rec = afterFirst.records.find((row) => row.objectId === objectId);
      if (rec?.want === 'forget') {
        hostStatuses.delete(objectId);
      }
    }
    await syncAll();
    const afterSecond = await readNanoHostDesiredSetOffMain(dataRoot, pinnedReady.targetId);
    expect(afterSecond.records.length).toBeLessThanOrEqual(beforeCount - objectIds.length);
  }

  /** Omits any settled (`want = 'forget'`) image objects from the Host inventory so Core deletes them. */
  async function forgetSettledImages(): Promise<number> {
    const current = await readNanoHostDesiredSetOffMain(dataRoot, pinnedReady.targetId);
    const settledImageIds = current.records
      .filter((row) => row.kind === 'image' && row.want === 'forget')
      .map((row) => row.objectId);
    for (const id of settledImageIds) {
      hostStatuses.delete(id);
    }
    if (settledImageIds.length > 0) {
      await syncAll();
    }
    return settledImageIds.length;
  }

  return {
    dataRoot,
    targetId: target.targetId,
    physicalEpoch,
    pinnedReady,
    scope,
    runner,
    exchange,
    stopCalls,
    enqueueTurn,
    waitForStart,
    seedRemovingObjects,
    forgetObjects,
    forgetSettledImages,
    syncAll,
    syncObject,
    close: async () => {
      shutdown.abort();
      leaseLoss.abort();
      await runner.stop();
    },
  };
}

describe('NanoHost pressure reasons and desired-object capacity (sprint-host Standards 3 & 5)', () => {
  it('preserves known host:memory and host:disk pressure reasons in Turn refusals while keeping unrelated expiries generic and stripping arbitrary Host text', async () => {
    const runPressureCase = async (
      waitsFor: readonly string[],
      expectCode: string,
      expectMessagePattern: RegExp,
      forbidSubstring?: string
    ) => {
      const ctx = await setupCapacityAndPressureRunner({
        slotCount: 2,
        onSandboxAdmitted: async ({ spec, syncObject }) => {
          await syncObject({
            id: spec.incarnationId,
            kind: 'sandbox',
            phase: 'queued',
            waitsFor: [...waitsFor],
          });
          await new Promise((r) => setTimeout(r, 30));
          await syncObject({
            id: spec.incarnationId,
            kind: 'sandbox',
            phase: 'failed',
            attempt: 1,
            cause: 'deadline_exceeded_before_start',
            residue: 'none',
            detail: {
              neverStarted: true,
              waitsFor: [...waitsFor],
            },
          });
        },
      });
      try {
        const turn = await ctx.enqueueTurn(`Pressure ${waitsFor.join(',')}`);
        await expect
          .poll(async () => (await getTurnMetadata(ctx.scope, turn.turnId))?.status, {
            timeout: 15_000,
            interval: 50,
          })
          .toBe('failed');
        const meta = await getTurnMetadata(ctx.scope, turn.turnId);
        expect(meta?.error?.code).toBe(expectCode);
        expect(meta?.error?.message).toMatch(expectMessagePattern);
        if (forbidSubstring) {
          expect(meta?.error?.message).not.toContain(forbidSubstring);
        }
      } finally {
        await ctx.close();
      }
    };

    await runPressureCase(['host:memory'], 'host_resource_pressure', /memory/i);
    await runPressureCase(['host:disk'], 'host_resource_pressure', /disk/i);
    await runPressureCase(
      ['host:memory', 'host:disk'],
      'host_resource_pressure',
      /memory.*disk|disk.*memory/i
    );
    await runPressureCase(
      ['exec:aggregate', 'secret-host-internal-detail'],
      'worker_execution_failed',
      /^NanoHost Create cannot continue this Turn\.$/,
      'secret-host-internal-detail'
    );
  }, 60_000);

  it('waits when removing objects fill the 256 desired-object bound, starts automatically after forget, handles races without failing, keeps room for running Turns, and releases refused admission without a stop call', async () => {
    // (a) Object set full because of removing objects while slots are free -> Turn waits, then starts after forget.
    {
      const ctx = await setupCapacityAndPressureRunner({ slotCount: 4 });
      try {
        const removing = await ctx.seedRemovingObjects(
          NANOHOST_OBJECT_EXCHANGE_MAX_OBJECTS - NANOHOST_OBJECTS_PER_SANDBOX_BUDGET + 1
        );
        const turn1 = await ctx.enqueueTurn('Wait for object capacity (a)');
        await expect
          .poll(() => ctx.runner.turnExecution.startWait(turn1.turnId)?.reason ?? null, {
            timeout: 5_000,
            interval: 50,
          })
          .toBe('host_places_in_use');
        expect((await getTurnMetadata(ctx.scope, turn1.turnId))?.status).not.toBe('failed');

        // Forget removing objects -> Turn 1 wakes up automatically, starts, and completes!
        await ctx.forgetObjects(removing.slice(0, 8));
        const started1 = await ctx.waitForStart(turn1.turnId);
        started1.finish('completed');
        await expect
          .poll(async () => (await getTurnMetadata(ctx.scope, turn1.turnId))?.status, {
            timeout: 15_000,
            interval: 50,
          })
          .toBe('completed');
      } finally {
        await ctx.close();
      }
    }

    // (b) & (d) Two Turns race for the last room (252 removing objects -> room for 1 Sandbox):
    // Turn 1 starts, Turn 2 waits (neither fails), Turn 1 can still create its own transfer objects
    // while Turn 2 waits, and Turn 2 starts once removing objects are forgotten.
    {
      const ctx = await setupCapacityAndPressureRunner({ slotCount: 4 });
      try {
        const removing = await ctx.seedRemovingObjects(
          NANOHOST_OBJECT_EXCHANGE_MAX_OBJECTS - NANOHOST_OBJECTS_PER_SANDBOX_BUDGET
        );
        const turn1 = await ctx.enqueueTurn('Race for last room 1');
        const turn2 = await ctx.enqueueTurn('Race for last room 2');

        const started1 = await ctx.waitForStart(turn1.turnId);
        await expect
          .poll(() => ctx.runner.turnExecution.startWait(turn2.turnId)?.reason ?? null, {
            timeout: 5_000,
            interval: 50,
          })
          .toBe('host_places_in_use');
        expect((await getTurnMetadata(ctx.scope, turn2.turnId))?.status).not.toBe('failed');

        // (d) While Turn 2 waits, running Turn 1 creates 3 of its own transfer objects cleanly (254, 255, 256).
        for (let k = 0; k < NANOHOST_OBJECTS_PER_SANDBOX_BUDGET - 1; k += 1) {
          const transferId = sha256Hex(`running-turn-transfer-${k}-${randomUUID()}`);
          const res = await mutateNanoHostDesiredObjectsOffMain(ctx.dataRoot, {
            mutation: {
              kind: 'upsert',
              targetId: ctx.targetId,
              object: {
                id: transferId,
                kind: 'transfer',
                want: 'run',
                spec: {
                  operation: 'import',
                  incarnationId: 'sbxi_01960000-0000-7000-8000-000000000001',
                  sandboxId: 'sbxi_01960000-0000-7000-8000-000000000001',
                  attachmentGeneration: 1,
                  slot: 'context',
                  relativePath: `running-${k}.txt`,
                  entryKind: 'directory',
                },
              },
              originEpochId: ctx.physicalEpoch,
            },
            pinnedReady: ctx.pinnedReady,
          });
          expect(res.kind).toBe('upsert');
        }

        // Forget removing objects -> Turn 2 wakes up and both complete!
        await ctx.forgetObjects(removing.slice(0, 12));
        const started2 = await ctx.waitForStart(turn2.turnId);
        started1.finish('completed');
        started2.finish('completed');
        await expect
          .poll(async () => (await getTurnMetadata(ctx.scope, turn1.turnId))?.status, {
            timeout: 15_000,
            interval: 50,
          })
          .toBe('completed');
        await expect
          .poll(async () => (await getTurnMetadata(ctx.scope, turn2.turnId))?.status, {
            timeout: 15_000,
            interval: 50,
          })
          .toBe('completed');
        await expect
          .poll(async () => (await listOpenExecutionSandboxesOffMain(ctx.dataRoot)).length, {
            timeout: 10_000,
            interval: 50,
          })
          .toBe(0);
      } finally {
        await ctx.close();
      }
    }

    // (c) Late refusal due to nanohost_object_set_bound_exceeded reports not-enqueued so cleanup
    // releases the Sandbox place immediately with zero Host stop calls, returns the Turn to wait
    // under host_places_in_use (NOT failed), and starts automatically after objects are forgotten.
    {
      let injected = false;
      let removing: string[] = [];
      let startError: unknown;
      const ctx = await setupCapacityAndPressureRunner({
        slotCount: 2,
        onBeforeStartSandbox: async ({ seedRemovingObjects }) => {
          if (injected) return;
          injected = true;
          // Fill the desired-object set right after slot wait so admitSandboxObject hits the bound.
          removing = await seedRemovingObjects(NANOHOST_OBJECT_EXCHANGE_MAX_OBJECTS);
        },
        onStartSandboxError: (error) => {
          startError = error;
        },
      });
      try {
        const turn = await ctx.enqueueTurn('Refused admission releases place and waits (c)');
        await expect
          .poll(() => startError !== undefined, { timeout: 15_000, interval: 50 })
          .toBe(true);
        expect(startError).toBeInstanceOf(NanoHostEffectNotEnqueuedError);
        expect((startError as Error).cause).toBeInstanceOf(NanoHostObjectExchangeError);
        expect(((startError as Error).cause as NanoHostObjectExchangeError).code).toBe(
          'nanohost_object_set_bound_exceeded'
        );
        expect(ctx.stopCalls).toHaveLength(0);
        await expect
          .poll(async () => (await listOpenExecutionSandboxesOffMain(ctx.dataRoot)).length, {
            timeout: 5_000,
            interval: 50,
          })
          .toBe(0);
        await expect
          .poll(() => ctx.runner.turnExecution.startWait(turn.turnId)?.reason ?? null, {
            timeout: 5_000,
            interval: 50,
          })
          .toBe('host_places_in_use');
        expect((await getTurnMetadata(ctx.scope, turn.turnId))?.status).not.toBe('failed');

        // Forget enough removing objects -> Turn wakes up automatically, starts, and completes!
        await ctx.forgetObjects(removing.slice(0, 8));
        const started = await ctx.waitForStart(turn.turnId);
        started.finish('completed');
        await expect
          .poll(async () => (await getTurnMetadata(ctx.scope, turn.turnId))?.status, {
            timeout: 15_000,
            interval: 50,
          })
          .toBe('completed');
        expect(ctx.stopCalls).toHaveLength(1);
      } finally {
        await ctx.close();
      }
    }
  }, 120_000);

  it('waits and completes when real image.acquire and image.inspect objects momentarily exceed 256 alongside 252 removing objects, starts immediately at 250, and waits when inspectImage itself hits the bound', async () => {
    // Control (250 removing objects + real inspectImage): starts immediately without hitting the bound.
    {
      let startError: unknown;
      const ctx = await setupCapacityAndPressureRunner({
        slotCount: 4,
        useRealInspectImage: true,
        onStartSandboxError: (error) => {
          startError = error;
        },
      });
      try {
        await ctx.seedRemovingObjects(
          NANOHOST_OBJECT_EXCHANGE_MAX_OBJECTS - NANOHOST_OBJECTS_PER_SANDBOX_BUDGET - 2
        );
        const turn = await ctx.enqueueTurn('Real inspectImage with 250 removing objects');
        const started = await ctx.waitForStart(turn.turnId);
        expect(startError).toBeUndefined();
        started.finish('completed');
        await expect
          .poll(async () => (await getTurnMetadata(ctx.scope, turn.turnId))?.status, {
            timeout: 15_000,
            interval: 50,
          })
          .toBe('completed');
      } finally {
        await ctx.close();
      }
    }

    // Part 1: 252 removing objects + real worker-environment-runtime-effects inspectImage.
    // image.acquire and image.inspect settle to want='forget' (254 total), causing the first
    // admitSandboxObject to hit 254 + 4 > 256. The Turn releases its place with 0 stop calls,
    // waits under host_places_in_use, and completes once the Host omits the settled image objects
    // (even while all 252 removing objects remain!).
    {
      let startError: unknown;
      const ctx = await setupCapacityAndPressureRunner({
        slotCount: 4,
        useRealInspectImage: true,
        onStartSandboxError: (error) => {
          startError = error;
        },
      });
      try {
        await ctx.seedRemovingObjects(
          NANOHOST_OBJECT_EXCHANGE_MAX_OBJECTS - NANOHOST_OBJECTS_PER_SANDBOX_BUDGET
        );
        const turn = await ctx.enqueueTurn('Real inspectImage with 252 removing objects');
        await expect
          .poll(() => startError !== undefined, { timeout: 15_000, interval: 50 })
          .toBe(true);
        expect(startError).toBeInstanceOf(NanoHostEffectNotEnqueuedError);
        expect(((startError as Error).cause as NanoHostObjectExchangeError).code).toBe(
          'nanohost_object_set_bound_exceeded'
        );
        expect(ctx.stopCalls).toHaveLength(0);
        await expect
          .poll(async () => (await listOpenExecutionSandboxesOffMain(ctx.dataRoot)).length, {
            timeout: 5_000,
            interval: 50,
          })
          .toBe(0);
        await expect
          .poll(() => ctx.runner.turnExecution.startWait(turn.turnId)?.reason ?? null, {
            timeout: 5_000,
            interval: 50,
          })
          .toBe('host_places_in_use');
        expect((await getTurnMetadata(ctx.scope, turn.turnId))?.status).not.toBe('failed');

        // Omit only the settled image.acquire / image.inspect objects -> count drops back to 252
        // and the Turn starts and completes without touching the 252 removing objects!
        expect(await ctx.forgetSettledImages()).toBeGreaterThanOrEqual(1);
        const started = await ctx.waitForStart(turn.turnId);
        started.finish('completed');
        await expect
          .poll(async () => (await getTurnMetadata(ctx.scope, turn.turnId))?.status, {
            timeout: 15_000,
            interval: 50,
          })
          .toBe('completed');
      } finally {
        await ctx.close();
      }
    }

    // Part 2: inspectImage itself hits nanohost_object_set_bound_exceeded (set filled between slot
    // check and image admission) -> waits with host_places_in_use, then starts once forgotten.
    {
      let injected = false;
      let removing: string[] = [];
      const ctx = await setupCapacityAndPressureRunner({
        slotCount: 4,
        useRealInspectImage: true,
        onBeforeRunImage: async ({ seedRemovingObjects }) => {
          if (injected) return;
          injected = true;
          removing = await seedRemovingObjects(NANOHOST_OBJECT_EXCHANGE_MAX_OBJECTS);
        },
      });
      try {
        const turn = await ctx.enqueueTurn('inspectImage hits 256 bound then recovers');
        await expect
          .poll(() => ctx.runner.turnExecution.startWait(turn.turnId)?.reason ?? null, {
            timeout: 10_000,
            interval: 50,
          })
          .toBe('host_places_in_use');
        expect((await getTurnMetadata(ctx.scope, turn.turnId))?.status).not.toBe('failed');

        await ctx.forgetObjects(removing.slice(0, 12));
        const started = await ctx.waitForStart(turn.turnId);
        started.finish('completed');
        await expect
          .poll(async () => (await getTurnMetadata(ctx.scope, turn.turnId))?.status, {
            timeout: 15_000,
            interval: 50,
          })
          .toBe('completed');
      } finally {
        await ctx.close();
      }
    }
  }, 120_000);

  it('ends promptly on stop during the second wait without tight-loop polling, waits on transient storage refusal, and fails cleanly when the desired-object set is unreadable', async () => {
    // Subcase 1: Stop/cancel during the second wait ends the Turn immediately; retry pauses cleanly.
    {
      let injected = false;
      let startError: unknown;
      const ctx = await setupCapacityAndPressureRunner({
        slotCount: 2,
        onBeforeStartSandbox: async ({ seedRemovingObjects }) => {
          if (injected) return;
          injected = true;
          await seedRemovingObjects(NANOHOST_OBJECT_EXCHANGE_MAX_OBJECTS);
        },
        onStartSandboxError: (error) => {
          startError = error;
        },
      });
      try {
        const turn = await ctx.enqueueTurn('Stop during second wait');
        await expect
          .poll(() => startError !== undefined, { timeout: 15_000, interval: 50 })
          .toBe(true);
        await expect
          .poll(() => ctx.runner.turnExecution.startWait(turn.turnId)?.reason ?? null, {
            timeout: 5_000,
            interval: 50,
          })
          .toBe('host_places_in_use');

        const callsBefore = headroomHook.headroomCalls;
        const fullSetBefore = headroomHook.fullSetCalls;
        await new Promise((r) => setTimeout(r, 450));
        const callsDuringWait = headroomHook.headroomCalls - callsBefore;
        // Must count in the storage worker (zero full-set copies during wait) and pause between checks
        // (100 ms interval -> bounded checks in 450 ms, never a tight loop).
        expect(headroomHook.fullSetCalls - fullSetBefore).toBe(0);
        expect(callsDuringWait).toBeGreaterThanOrEqual(1);
        expect(callsDuringWait).toBeLessThan(20);

        const stopStartedAt = Date.now();
        await ctx.runner.turnExecution.stop({
          workspaceId: seed.team.workspaceId,
          threadId: turn.threadId,
          turnId: turn.turnId,
        });
        await expect
          .poll(async () => (await getTurnMetadata(ctx.scope, turn.turnId))?.status, {
            timeout: 3_000,
            interval: 25,
          })
          .toMatch(/^(cancelled|interrupted)$/);
        expect(Date.now() - stopStartedAt).toBeLessThan(3_000);
        expect(ctx.stopCalls).toHaveLength(0);
        expect(await listOpenExecutionSandboxesOffMain(ctx.dataRoot)).toHaveLength(0);
      } finally {
        await ctx.close();
      }
    }

    // Subcase 2: Transient ControlStoreBusyError waits then succeeds; non-transient error fails Turn.
    {
      const ctx = await setupCapacityAndPressureRunner({ slotCount: 2 });
      try {
        let busyInjected = 0;
        headroomHook.beforeHeadroomRead = () => {
          if (busyInjected < 2) {
            busyInjected += 1;
            throw new ControlStoreBusyError();
          }
        };
        const turnBusy = await ctx.enqueueTurn('Transient headroom busy recovers');
        const startedBusy = await ctx.waitForStart(turnBusy.turnId);
        expect(busyInjected).toBe(2);
        startedBusy.finish('completed');
        await expect
          .poll(async () => (await getTurnMetadata(ctx.scope, turnBusy.turnId))?.status, {
            timeout: 15_000,
            interval: 50,
          })
          .toBe('completed');

        headroomHook.beforeHeadroomRead = () => {
          throw new OperationError(
            'nanohost_object_protocol_fault',
            'Desired-object set is damaged and unreadable.',
            409
          );
        };
        const turnBroken = await ctx.enqueueTurn('Unreadable desired-object set fails Turn');
        await expect
          .poll(async () => (await getTurnMetadata(ctx.scope, turnBroken.turnId))?.status, {
            timeout: 5_000,
            interval: 50,
          })
          .toBe('failed');
        const meta = await getTurnMetadata(ctx.scope, turnBroken.turnId);
        expect(meta?.error?.code).toBe('nanohost_object_protocol_fault');
        expect(ctx.runner.turnExecution.startWait(turnBroken.turnId)).toBeNull();
      } finally {
        headroomHook.beforeHeadroomRead = null;
        await ctx.close();
      }
    }
  }, 90_000);
});
