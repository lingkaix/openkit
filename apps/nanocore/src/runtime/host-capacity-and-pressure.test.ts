// openkit-test-platform: posix
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { allocateEntityId, canonicalJsonText } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import {
  type HostObjectStatus,
  type HostSandboxObjectSpec,
  NANOHOST_OBJECT_EXCHANGE_MAX_BYTES,
  NANOHOST_OBJECT_EXCHANGE_MAX_OBJECTS,
  NANOHOST_OBJECTS_PER_SANDBOX_BUDGET,
} from '@openkit/worker-protocol';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  readCredentialSnapshotOffMain,
  resolveSessionDeploymentAdminTokenIdOffMain,
} from '../auth/identity-storage.js';
import type { GatewayModule } from '../composition/gateway.js';
import type { HostsCoreModule } from '../composition/hosts.js';
import { SOURCE_BUILD_WORKER_IMAGE } from '../diagnostics/release-identity.js';
import { EMPTY_DIRECTORY } from '../files/workspace-collect-wire.js';
import * as history from '../history/work-history.js';
import { getTurnMetadata, workspaceHistory } from '../history/work-history.js';
import { createThread } from '../history/work-history-writes.js';
import * as desired from '../hosts/nanohost-desired-objects-storage-ops.js';
import {
  mutateNanoHostDesiredObjectsOffMain,
  readNanoHostCapacityProjectionOffMain,
  readNanoHostDesiredSetOffMain,
  readWorkerImageEnvironmentOffMain,
} from '../hosts/nanohost-desired-objects-storage-ops.js';
import { NanoHostEffectNotEnqueuedError } from '../hosts/nanohost-effect-identity.js';
import {
  mutateNanoHostRuntimeTargetOffMain,
  readNanoHostRuntimeTargetOffMain,
} from '../hosts/nanohost-lifecycle.js';
import {
  createNanoHostObjectExchange,
  type NanoHostObjectExchange,
  NanoHostObjectExchangeError,
  waitableCapacityRefusalKind,
} from '../hosts/nanohost-object-exchange.js';
import { OperationError } from '../operation-error.js';
import { ControlStoreBusyError } from '../storage/control-store-config.js';
import { commandInputHash } from '../storage/control-store-input.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { shutdownAllCoreStorageClients } from '../storage/core-write-entry.js';
import type { CoreDb } from '../storage/db.js';
import { CORE_CALLER, EMPTY_CLOSED_THREADS } from '../storage/storage-caller.js';
import { copyRoot, disposeCores } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import { seedWorkers, WORKER_AGENT, type WorkerSeed } from '../test-support/outside-host.js';
import { openRuntimeConfig, selectPinnedTurnConfigRefs } from '../test-support/runtime-config.js';
import { admitStartedTurn } from '../turns/turn-commands.js';
import { materializeRuntimeImage } from '../worker-environments/worker-environment-preparation.js';
import { runAutomationScanOnce } from './automation-admission.js';
import { AutomationStore } from './automation-store.js';
import * as execution from './execution-turn-storage-ops.js';
import {
  listOpenExecutionSandboxesOffMain,
  listOpenWorkerAttemptsOffMain,
} from './execution-turn-storage-ops.js';
import * as sharing from './sandbox-sharing-admission.js';
import { createStoppedWorkOperations } from './stopped-work.js';
import type { TurnStart } from './turn-execution.js';
import {
  createWorkerEnvironmentRuntimeEffects,
  type WorkerEnvironmentRuntimeEffects,
} from './worker-environment-runtime-effects.js';
import {
  type BrokerWorkerFinalStatus,
  createWorkerHarnessBroker,
  type WorkerHarnessBroker,
} from './worker-harness-broker.js';
import {
  type WorkerStorageLayout,
  workerStorageLayoutDigest,
} from './worker-storage-binding-records.js';
import * as volumes from './worker-storage-binding-storage-ops.js';
import { listWorkerStorageBindingsOffMain } from './worker-storage-binding-storage-ops.js';
import * as attachments from './worker-storage-bindings.js';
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

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

interface StartedTurn {
  readonly turnId: string;
  readonly launchId: string;
  readonly snapshotId: string;
  readonly sandboxBindingRef: string;
  readonly incarnationId: string;
  readonly finish: (status?: 'completed' | 'interrupted') => void;
}

async function setupCapacityAndPressureRunner(options: {
  readonly slotCount: number;
  readonly shareOwnerSession?: boolean;
  readonly useRealInspectImage?: boolean;
  readonly disconnected?: () => boolean;
  readonly onBeforeRunImage?: (input: {
    readonly operation: string;
    readonly generation: number;
    readonly request: Parameters<NanoHostObjectExchange['runImageObject']>[0];
    readonly seedRemovingObjects: (count: number) => Promise<string[]>;
  }) => Promise<void>;
  readonly inspectImageOverride?: (input: {
    readonly callIndex: number;
    readonly physicalEpoch: string;
    readonly defaultResult: Awaited<ReturnType<WorkerEnvironmentRuntimeEffects['inspectImage']>>;
  }) => Promise<Awaited<ReturnType<WorkerEnvironmentRuntimeEffects['inspectImage']>>>;
  readonly onAfterInspectImage?: (input: {
    readonly callIndex: number;
    readonly physicalEpoch: string;
    readonly replaceHostEpoch: () => Promise<string>;
  }) => Promise<void>;
  readonly onAfterInspectStorage?: (input: {
    readonly requestId: string;
    readonly generation: number;
    readonly reconnect: () => Promise<string>;
  }) => Promise<void>;
  readonly inspectStorage?: WorkerEnvironmentRuntimeEffects['inspectStorage'];
  readonly onReferenceImport?: (input: {
    readonly req: Parameters<NanoHostObjectExchange['runTransferObject']>[0];
    readonly exchange: NanoHostObjectExchange;
    readonly syncObject: (status: HostObjectStatus) => Promise<void>;
    readonly syncAll: () => Promise<void>;
    readonly fetchImportBytes: (objectId: string) => Promise<Uint8Array>;
    readonly fillSnapshot: (freeBytes: number) => Promise<string[]>;
    readonly forgetObjects: (objectIds: readonly string[]) => Promise<void>;
    readonly dataRoot: string;
    readonly targetId: string;
  }) => Promise<Record<string, unknown>>;
  readonly mutateStartSandboxSpec?: (spec: HostSandboxObjectSpec) => HostSandboxObjectSpec;
  readonly onBeforeStartSandbox?: () => Promise<void>;
  readonly onStartSandboxError?: (error: unknown) => void;
  readonly onHoldStopSandbox?: (incarnationId: string) => Promise<void> | undefined;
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
  let credential: TurnStart['credential'] = null;
  if (options.shareOwnerSession) {
    const { sessions } = await readCredentialSnapshotOffMain(dataRoot, {
      actor: { kind: 'session', userId: owner.userId },
      serverMode: true,
    });
    const [session] = sessions;
    if (!session) throw new Error('Missing seeded owner session.');
    credential = { kind: 'session', id: session.id };
  }
  const runtimeConfig = await openRuntimeConfig({ dataRoot });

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
  let connectionGeneration = target.connectionGeneration + 1;
  let physicalEpoch = allocateEntityId('hepoch');
  let hostSequence = 1;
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
    hostSequence,
    observedAt: now,
    slotCount: options.slotCount,
  });

  const shutdown = new AbortController();
  let leaseLoss = new AbortController();
  let readiness = {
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

  let pinnedReady = {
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
    readCurrentReadiness: () => (options.disconnected?.() ? null : readiness),
    readHostLease: () => ({ physicalEpoch: readiness.physicalEpoch, loss: leaseLoss.signal }),
    readFallbackTargetId: () => target.targetId,
    readNativeStorage: () => undefined,
    readCoreDb: () => ({ dataRoot }),
    onReport: () => {},
    readSettledPreparedImage: async () => null,
    settlePreparedImage: async () => {},
  });

  let physicalConnection = {};
  let hostSyncSeq = 0;
  let hostAppliedRevision = 0;
  const hostStatuses = new Map<string, HostObjectStatus>();
  const forgetReceivedIds = new Set<string>();
  let syncChain = Promise.resolve();

  const runSyncStep = (mutate?: () => void) => {
    const step = syncChain.then(async () => {
      mutate?.();
      hostSyncSeq += 1;
      const desired = await exchange.exchange(
        physicalConnection,
        Buffer.from(
          JSON.stringify({
            schemaVersion: 1,
            session: {
              physicalEpoch: readiness.physicalEpoch,
              connectionGeneration: readiness.connectionGeneration,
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
        if (object.want === 'forget') {
          forgetReceivedIds.add(object.id);
          continue;
        }
        if (hostStatuses.has(object.id)) continue;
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

  const syncAll = () => runSyncStep();

  const syncObject = (status: HostObjectStatus) =>
    runSyncStep(() => {
      hostStatuses.set(status.id, status);
    });

  const replaceHostEpoch = async (sameEpoch = false): Promise<string> => {
    const prevLoss = leaseLoss;
    leaseLoss = new AbortController();
    prevLoss.abort();
    connectionGeneration += 1;
    if (!sameEpoch) physicalEpoch = allocateEntityId('hepoch');
    hostSequence = sameEpoch ? hostSequence + 1 : 1;
    const replacedAt = new Date().toISOString();
    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'allocate',
      targetId: target.targetId,
      identityId: target.identityId,
      deploymentId: target.deploymentId,
      observedAt: replacedAt,
    });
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
      hostSequence,
      observedAt: replacedAt,
      slotCount: options.slotCount,
    });
    readiness = {
      ...readiness,
      physicalEpoch,
      connectionGeneration,
      connectionId: `conn_${connectionGeneration}`,
      readySince: replacedAt,
    };
    pinnedReady = {
      ...pinnedReady,
      physicalEpoch,
      connectionGeneration,
      connectionId: readiness.connectionId,
    };
    physicalConnection = {};
    hostSyncSeq = 0;
    hostAppliedRevision = 0;
    hostStatuses.clear();
    forgetReceivedIds.clear();
    await syncAll();
    return physicalEpoch;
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
  const createCalls: string[] = [];
  let inspectImageCalls = 0;
  let inspectStorageCalls = 0;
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
        const resume = body.resume as { readonly digest?: string } | null | undefined;
        return {
          disposition: 'succeeded',
          body: {
            state: 'open',
            maxActiveTurns: Number(body.maxActiveTurns ?? 1),
            nativeHandleState: 'ready',
            nativeHandleDigest: resume?.digest ?? sha256Hex(`open:${launchId}`),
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
          incarnationId: sandboxBindingRef.replace(/^sbind_/, ''),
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
        await options.onBeforeRunImage({
          operation: req.operation,
          generation: connectionGeneration,
          request: req,
          seedRemovingObjects,
        });
      }
      const promise = exchange.runImageObject(req);
      void (async () => {
        for (let i = 0; i < 100; i += 1) {
          const rec = await exchange.readImageObjectStatus(req.objectId, pinnedReady.targetId);
          if (rec) {
            await syncAll();
            if (req.operation === 'image.presence') {
              await syncObject({
                id: req.objectId,
                kind: 'image',
                phase: 'succeeded',
                attempt: 1,
                result: { digest: imageEnv.defaults!.imageDigest, presence: 'present' },
              });
              if (!forgetReceivedIds.has(req.objectId)) throw new Error('Missing presence Forget');
              const live = await readNanoHostDesiredSetOffMain(dataRoot, target.targetId);
              if (
                !live.records.some(
                  (r) =>
                    r.objectId === req.objectId && r.want === 'forget' && r.forgottenAt === null
                )
              )
                throw new Error('Presence missing before Forget acknowledgement');
              await runSyncStep(() => {
                hostStatuses.delete(req.objectId);
                forgetReceivedIds.delete(req.objectId);
              });
              return;
            }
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
      createCalls.push(req.spec.incarnationId);
      await options.onBeforeStartSandbox?.();
      const effectiveReq = options.mutateStartSandboxSpec
        ? { ...req, spec: options.mutateStartSandboxSpec(req.spec) }
        : req;
      const promise = exchange.startSandboxObject(effectiveReq).catch((error) => {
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
      if (req.operation === 'reference.import' && options.onReferenceImport) {
        return options.onReferenceImport({
          req,
          exchange,
          syncObject,
          syncAll,
          fetchImportBytes: async (objectId: string) => {
            let captured: Uint8Array = new Uint8Array(0);
            await exchange.fetchTransferImportBytes(
              physicalConnection,
              new Request('http://nanohost.local/transfer/import-bytes', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ objectId }),
              }),
              () => {},
              async (stream, commit) => {
                let wrote = false;
                await commit(() => {
                  if (stream.payload.body) {
                    captured = Buffer.from(stream.payload.body);
                  }
                  wrote = true;
                });
                return wrote;
              }
            );
            return captured;
          },
          fillSnapshot,
          forgetObjects,
          dataRoot,
          targetId: target.targetId,
        });
      }
      return { ok: true };
    },
    stopSandboxObject: async (req) => {
      stopCalls.push(req.sandboxId);
      const hold = options.onHoldStopSandbox?.(req.incarnationId);
      if (hold) await hold;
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
        await runSyncStep(() => {
          if (forgetReceivedIds.has(req.incarnationId)) {
            hostStatuses.delete(req.incarnationId);
            forgetReceivedIds.delete(req.incarnationId);
          }
        });
      })().catch(() => {});
      return stopPromise;
    },
  };

  const realRuntimeEffects = createWorkerEnvironmentRuntimeEffects({
    objectExchange: wrappedExchange,
  });

  const automationStore = new AutomationStore({ dataRoot } as unknown as CoreDb);

  const baseInspectImage: WorkerEnvironmentRuntimeEffects['inspectImage'] =
    options.useRealInspectImage
      ? realRuntimeEffects.inspectImage
      : async () => ({
          imageDigest: imageEnv.defaults!.imageDigest,
          layout: LAYOUT,
          layoutDigest: workerStorageLayoutDigest(LAYOUT),
          environmentDefaults: {
            defaultsDigest: imageEnv.defaults!.defaultsDigest,
            values: imageEnv.defaults!.values,
          },
        });

  const defaultInspectStorage: WorkerEnvironmentRuntimeEffects['inspectStorage'] = async (
    input
  ) => {
    const bindings = await listWorkerStorageBindingsOffMain(dataRoot, workspaceId);
    const stored = bindings.find((b) => b.storageRef === input.binding.storageRef);
    return {
      state: 'available',
      attachment: null,
      layoutDigest: input.binding.layoutDigest,
      scopeDigest: input.binding.scopeDigest,
      storageRef: input.binding.storageRef,
      capacity: { availableBytes: 1_000_000_000, totalBytes: 2_000_000_000 },
      targets: (stored?.targets ?? []).map((t) => ({
        target: t.target,
        volumeRef: t.volumeRef,
        initialized: true,
      })),
    };
  };

  const runner = createWorkerTurnRunner({
    dataRoot,
    releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    hosts: {
      readCurrentReadiness: () => (options.disconnected?.() ? null : readiness),
      watchEpochEnd: () => () => {},
      renewHostLease: () => {},
      objectExchange: wrappedExchange,
    } as unknown as HostsCoreModule,
    gateway,
    runtimeConfig,
    runtimeEffects: {
      inspectImage: async (input) => {
        const callIndex = inspectImageCalls;
        inspectImageCalls += 1;
        const currentEpoch = readiness.physicalEpoch;
        const defaultResult = await baseInspectImage(input);
        const result = options.inspectImageOverride
          ? await options.inspectImageOverride({
              callIndex,
              physicalEpoch: currentEpoch,
              defaultResult,
            })
          : defaultResult;
        if (options.onAfterInspectImage) {
          await options.onAfterInspectImage({
            callIndex,
            physicalEpoch: currentEpoch,
            replaceHostEpoch,
          });
        }
        return result;
      },
      inspectStorage: async (input) => {
        inspectStorageCalls += 1;
        const result = await (options.inspectStorage ?? defaultInspectStorage)(input);
        await options.onAfterInspectStorage?.({
          requestId: input.commandRequestId,
          generation: connectionGeneration,
          reconnect: () => replaceHostEpoch(true),
        });
        return result;
      },
    },
    broker,
    vault: {} as never,
    automationStore,
    shutdown: shutdown.signal,
  });

  await runner.recover();
  runner.start();

  const scope = workspaceHistory(dataRoot, workspaceId, CORE_CALLER);
  const threadOwner = { kind: 'workspace' as const, workspaceId };

  async function enqueueTurn(
    label: string,
    turnOptions?: {
      readonly storageChoice?: TurnStart['storageChoice'];
      readonly threadId?: string;
    }
  ) {
    const ts = new Date().toISOString();
    const threadId =
      turnOptions?.threadId ??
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
    const requestId = randomUUID();
    const { turn } = await admitStartedTurn(scope, 'turn.start', {
      requestId,
      threadId,
      actor: { kind: 'user', id: owner.userId },
      authentication: null,
      choices: {},
      facts: {
        text: label,
        agentId: WORKER_AGENT,
        agentProfileId: null,
        configVersion: runtimeConfig.current().version,
        captureCoverage: { scope: 'server', value: 'on' },
        configRefs: selectPinnedTurnConfigRefs(runtimeConfig, {
          workspaceId,
          userId: owner.userId,
          agentId: WORKER_AGENT,
        }),
      },
    });
    const turnId = turn.id;
    await runner.turnExecution.begin(
      { workspaceId, threadId, turnId },
      {
        requestId,
        modelId: null,
        storageChoice: turnOptions?.storageChoice ?? null,
        credential,
        serverAdminTokenId: null,
      }
    );
    return { threadId, turnId };
  }

  async function enqueueAutomationTurn(label: string) {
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
    const ownerAuth = {
      caller: {
        kind: 'user' as const,
        userId: owner.userId,
        isDeploymentAdministrator: false,
        closed: EMPTY_CLOSED_THREADS,
      },
    };
    const created = await automationStore.createAutomation(ownerAuth, {
      workspaceId,
      name: label,
      threadId: thread.id,
      intervalSeconds: 300,
      prompt: label,
    });
    const dueAt = new Date(Date.now() - 1_000).toISOString();
    await automationStore.updateAutomation(ownerAuth, workspaceId, created.id, {
      expectedRevision: created.revision,
      status: 'active',
      scheduledAt: dueAt,
    });
    const results = await runAutomationScanOnce({
      schedules: automationStore,
      whileAdmitting: runner.turnExecution.whileAdmitting,
      resolveSelection: () => ({
        kind: 'ready',
        agentId: WORKER_AGENT,
        profileRef: null,
        modelId: null,
        captureCoverage: { scope: 'server', value: 'on' },
        configRefs: selectPinnedTurnConfigRefs(runtimeConfig, {
          workspaceId,
          userId: owner.userId,
          agentId: WORKER_AGENT,
        }),
      }),
    });
    const accepted = results.find((r) => r.status === 'accepted');
    if (!accepted || accepted.status !== 'accepted') {
      throw new Error(`Expected scheduled Automation admission for "${label}".`);
    }
    const { occurrence, turn } = accepted;
    await runner.beginAutomationTurn({
      workspaceId,
      threadId: occurrence.snapshot.threadId,
      turnId: turn.id,
      queueEntryId: occurrence.queueEntryId,
    });
    return {
      threadId: occurrence.snapshot.threadId,
      turnId: turn.id,
      queueEntryId: occurrence.queueEntryId,
    };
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

  function makeDummySandboxSpec(incarnationId: string, padBytes = 0): HostSandboxObjectSpec {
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
      policyIntent: padBytes > 0 ? { pad: 'p'.repeat(padBytes) } : {},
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
    return seedLargeRemovingObjects(count, 0);
  }

  /** Seeds `count` removing Sandbox objects with optional `padBytes` payload for aggregate-byte tests. */
  async function seedLargeRemovingObjects(count: number, padBytes: number): Promise<string[]> {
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
            spec: makeDummySandboxSpec(objectId, padBytes),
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

  // Use the same Sandbox spec as the final write. The first existing object may instead
  // be the running Sandbox, whose image and policy have a different size.
  async function fillSnapshot(freeBytes: number) {
    const first = await seedLargeRemovingObjects(6, 165_000);
    const { objects } = await readNanoHostDesiredSetOffMain(dataRoot, pinnedReady.targetId);
    const id = allocateEntityId('sbxi');
    const final = { id, kind: 'sandbox', want: 'absent', spec: makeDummySandboxSpec(id, 1) };
    const bytes = Buffer.byteLength(
      canonicalJsonText({
        schemaVersion: 1,
        session: { physicalEpoch, connectionGeneration: Number.MAX_SAFE_INTEGER },
        revision: Number.MAX_SAFE_INTEGER,
        objects: [...objects, final],
      })
    );
    const pad = NANOHOST_OBJECT_EXCHANGE_MAX_BYTES - bytes + 1 - freeBytes;
    expect(pad).toBeGreaterThan(0);
    return [...first, ...(await seedLargeRemovingObjects(1, pad))];
  }

  /** Reports removing objects stopped so Core advances them to `forget` and releases object-set room. */
  async function forgetObjects(objectIds: readonly string[]): Promise<void> {
    await runSyncStep(() => {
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
    });
    // Second sync omits only objects whose `want = 'forget'` was received in the first sync.
    await runSyncStep(() => {
      for (const objectId of objectIds) {
        if (forgetReceivedIds.has(objectId)) {
          hostStatuses.delete(objectId);
          forgetReceivedIds.delete(objectId);
        }
      }
    });
    const afterSecond = await readNanoHostDesiredSetOffMain(dataRoot, pinnedReady.targetId);
    expect(afterSecond.records.filter((row) => objectIds.includes(row.objectId))).toEqual([]);
  }

  /** Omits any settled (`want = 'forget'`) desired objects from the Host inventory so Core deletes them. */
  async function forgetSettledObjects(): Promise<number> {
    await syncAll();
    const current = await readNanoHostDesiredSetOffMain(dataRoot, pinnedReady.targetId);
    const settledIds = current.records
      .filter((row) => row.want === 'forget' && forgetReceivedIds.has(row.objectId))
      .map((row) => row.objectId);
    if (settledIds.length > 0) {
      await runSyncStep(() => {
        for (const id of settledIds) {
          hostStatuses.delete(id);
          forgetReceivedIds.delete(id);
        }
      });
    }
    return settledIds.length;
  }

  /** Omits any settled (`want = 'forget'`) image objects from the Host inventory so Core deletes them. */
  async function forgetSettledImages(): Promise<number> {
    await syncAll();
    const current = await readNanoHostDesiredSetOffMain(dataRoot, pinnedReady.targetId);
    const settledImageIds = current.records
      .filter(
        (row) =>
          row.kind === 'image' && row.want === 'forget' && forgetReceivedIds.has(row.objectId)
      )
      .map((row) => row.objectId);
    if (settledImageIds.length > 0) {
      await runSyncStep(() => {
        for (const id of settledImageIds) {
          hostStatuses.delete(id);
          forgetReceivedIds.delete(id);
        }
      });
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
    createCalls,
    settledImages: async () => {
      const { records } = await readNanoHostDesiredSetOffMain(dataRoot, target.targetId);
      return records
        .filter(
          (row) =>
            row.kind === 'image' && row.want === 'forget' && row.lastStatus?.phase === 'succeeded'
        )
        .map((row) => row.spec.operation)
        .sort();
    },
    getInspectImageCalls: () => inspectImageCalls,
    getInspectStorageCalls: () => inspectStorageCalls,
    enqueueTurn,
    enqueueAutomationTurn,
    lineageByTurn,
    startedByTurn,
    waitForStart,
    seedRemovingObjects,
    fillSnapshot,
    forgetObjects,
    forgetSettledObjects,
    forgetSettledImages,
    syncAll,
    syncObject,
    replaceHostEpoch,
    close: async () => {
      shutdown.abort();
      leaseLoss.abort();
      await runner.stop();
    },
  };
}

describe('NanoHost pressure reasons and desired-object capacity (sprint-host Standards 3 & 5)', () => {
  it('names memory and disk pressure without copying unrelated Host details into a Turn refusal', async () => {
    let waitsFor: readonly string[] = [];
    const ctx = await setupCapacityAndPressureRunner({
      slotCount: 2,
      onSandboxAdmitted: async ({ spec, syncObject }) => {
        await syncObject({
          id: spec.incarnationId,
          kind: 'sandbox',
          phase: 'queued',
          waitsFor: [...waitsFor],
        });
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

    const runPressureCase = async (
      reasons: readonly string[],
      expectCode: string,
      expectMessagePattern?: RegExp,
      forbidSubstring?: string
    ) => {
      waitsFor = reasons;
      const turn = await ctx.enqueueTurn(`Pressure ${waitsFor.join(',')}`);
      await expect
        .poll(async () => (await getTurnMetadata(ctx.scope, turn.turnId))?.status, {
          timeout: 15_000,
          interval: 50,
        })
        .toBe('failed');
      const meta = await getTurnMetadata(ctx.scope, turn.turnId);
      expect(meta?.error?.code).toBe(expectCode);
      if (expectMessagePattern) expect(meta?.error?.message).toMatch(expectMessagePattern);
      if (forbidSubstring) {
        expect(meta?.error?.message).not.toMatch(/memory|disk/i);
        expect(meta?.error?.message).not.toContain(forbidSubstring);
      }
    };
    try {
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
        undefined,
        'secret-host-internal-detail'
      );
    } finally {
      await ctx.close();
    }
  }, 60_000);

  it('reserves the last place and its transfers before and after the Sandbox starts', async () => {
    const admitImport = (exchange: NanoHostObjectExchange, sandboxId: string, path: string) =>
      exchange.admitTransferObject({
        objectId: sha256Hex(randomUUID()),
        operation: 'reference.import',
        spec: {
          operation: 'import',
          incarnationId: sandboxId,
          sandboxId,
          attachmentGeneration: 1,
          slot: 'context',
          relativePath: path,
          entryKind: 'directory',
        },
      });
    const useReservedRoom = async (exchange: NanoHostObjectExchange, sandboxId: string) => {
      for (let n = 1; n < NANOHOST_OBJECTS_PER_SANDBOX_BUDGET; n += 1) {
        const admitted = await admitImport(exchange, sandboxId, `own-${n}`);
        const stored = await exchange.readTransferObjectStatus(admitted.objectId);
        expect(stored).toMatchObject({ kind: 'transfer', spec: { sandboxId } });
      }
    };
    // (b) & (d) Two Turns race for the last room (252 removing objects -> room for 1 Sandbox):
    // one Turn wins V1 and starts, the other waits (neither fails), the running Turn can still
    // create its own 3 transfer objects at delta U = 0 while an unrelated writer is refused, and
    // the waiting Turn starts once removing objects are forgotten.
    {
      const ctx = await setupCapacityAndPressureRunner({ slotCount: 4 });
      try {
        const removing = await ctx.seedRemovingObjects(
          NANOHOST_OBJECT_EXCHANGE_MAX_OBJECTS - NANOHOST_OBJECTS_PER_SANDBOX_BUDGET
        );
        const turn1 = await ctx.enqueueTurn('Race for last room 1');
        const turn2 = await ctx.enqueueTurn('Race for last room 2');

        const startedFirst = await Promise.race([
          ctx.waitForStart(turn1.turnId),
          ctx.waitForStart(turn2.turnId),
        ]);
        const waitingTurn = startedFirst.turnId === turn1.turnId ? turn2 : turn1;
        await expect
          .poll(() => ctx.runner.turnExecution.startWait(waitingTurn.turnId)?.reason ?? null, {
            timeout: 5_000,
            interval: 50,
          })
          .toBe('host_places_in_use');
        expect((await getTurnMetadata(ctx.scope, waitingTurn.turnId))?.status).not.toBe('failed');

        await expect(
          admitImport(ctx.exchange, allocateEntityId('sbxi'), 'other')
        ).rejects.toMatchObject({ waitableBoundKind: 'object_count' });
        await useReservedRoom(ctx.exchange, startedFirst.incarnationId);

        // Forget removing objects -> waiting Turn wakes up and both complete!
        await ctx.forgetObjects(removing.slice(0, 12));
        const startedSecond = await ctx.waitForStart(waitingTurn.turnId);
        startedFirst.finish('completed');
        startedSecond.finish('completed');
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

    // (c) Paused unrelated transfer writer between V1 commit and sandbox.create at 252 removing objects:
    // Atomic V1 reservation locks all 4 objects, so the unrelated transfer writer is refused (cannot
    // steal r's reserved slots) while r's own sandbox.create and 3 own transfers succeed at delta U = 0.
    {
      let unrelatedRefusal: unknown;
      let startError: unknown;
      const ctx = await setupCapacityAndPressureRunner({
        slotCount: 2,
        onBeforeStartSandbox: async () => {
          try {
            await admitImport(ctx.exchange, allocateEntityId('sbxi'), 'other');
          } catch (error) {
            unrelatedRefusal = error;
          }
        },
        onStartSandboxError: (error) => {
          startError = error;
        },
      });
      try {
        await ctx.seedRemovingObjects(
          NANOHOST_OBJECT_EXCHANGE_MAX_OBJECTS - NANOHOST_OBJECTS_PER_SANDBOX_BUDGET
        );

        const turn = await ctx.enqueueTurn('V1 reserves 4 objects against paused transfer writer');
        const started = await ctx.waitForStart(turn.turnId);
        expect(unrelatedRefusal).toBeDefined();
        expect(waitableCapacityRefusalKind(unrelatedRefusal)).toBe('object_count');
        expect(startError).toBeUndefined();
        expect(ctx.createCalls).toHaveLength(1);
        expect(ctx.stopCalls).toHaveLength(0);

        await useReservedRoom(ctx.exchange, started.incarnationId);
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

  it('keeps the same launch when image work fills the last places before or during inspection', async () => {
    // Control (250 removing objects + real inspectImage): starts immediately with 0 refusals, 1 attempt.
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
        const turn = await ctx.enqueueTurn('Real inspectImage at 250 removing');
        const started = await ctx.waitForStart(turn.turnId);
        const proj = await readNanoHostCapacityProjectionOffMain(ctx.dataRoot, ctx.targetId);
        expect(startError).toBeUndefined();
        expect(ctx.createCalls).toHaveLength(1);
        expect(ctx.stopCalls).toHaveLength(0);
        expect(await ctx.settledImages()).toEqual(['acquire', 'inspect']);
        expect(proj.activeObjects).toBe(253);
        expect(proj.committedUsage).toBe(256);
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

    // 252 removing objects + real inspectImage: image.acquire + image.inspect settle to want='forget'
    // (|D|=254). Atomic V1 refuses BEFORE creating any Volume or Sandbox row, keeps the SINGLE attempt
    // open (zero backend-busy closes, zero re-claim, zero Host create/stop calls), waits under
    // host_places_in_use, and starts using cached inspection once ONLY the settled images are forgotten.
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
        const turn = await ctx.enqueueTurn('Real inspectImage at 252 removing');
        await expect
          .poll(() => ctx.runner.turnExecution.startWait(turn.turnId)?.reason ?? null, {
            timeout: 15_000,
            interval: 50,
          })
          .toBe('host_places_in_use');
        const openDuringWait = await listOpenWorkerAttemptsOffMain(ctx.dataRoot);
        const attemptDuringWait = openDuringWait.find((a) => a.turnId === turn.turnId);
        expect(attemptDuringWait).toBeDefined();
        expect(openDuringWait.filter((a) => a.turnId === turn.turnId)).toHaveLength(1);
        expect(startError).toBeUndefined();
        expect(ctx.createCalls).toHaveLength(0);
        expect(ctx.stopCalls).toHaveLength(0);
        expect(await listOpenExecutionSandboxesOffMain(ctx.dataRoot)).toHaveLength(0);
        const projDuringWait = await readNanoHostCapacityProjectionOffMain(
          ctx.dataRoot,
          ctx.targetId
        );
        expect(await ctx.settledImages()).toEqual(['acquire', 'inspect']);
        expect(projDuringWait.activeObjects).toBe(254);
        expect(projDuringWait.committedUsage).toBe(254);
        expect((await getTurnMetadata(ctx.scope, turn.turnId))?.status).not.toBe('failed');

        // Omit only the settled image objects -> |D| drops back to 252, Turn commits V1 with SAME
        // attemptId/launchId and zero second inspectImage call!
        expect(await ctx.forgetSettledImages()).toBeGreaterThanOrEqual(1);
        const started = await ctx.waitForStart(turn.turnId);
        expect(started.launchId).toBe(attemptDuringWait?.launchId);
        expect(ctx.getInspectImageCalls()).toBe(1);
        expect(ctx.createCalls).toHaveLength(1);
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

    // 253 removing objects + real inspectImage: pump holds Turn before inspectImage (0 image objects,
    // 0 Sandboxes, 1 open attempt); once 1+ removing objects are forgotten, Turn completes cleanly.
    {
      const ctx = await setupCapacityAndPressureRunner({
        slotCount: 4,
        useRealInspectImage: true,
      });
      try {
        const removing = await ctx.seedRemovingObjects(
          NANOHOST_OBJECT_EXCHANGE_MAX_OBJECTS - NANOHOST_OBJECTS_PER_SANDBOX_BUDGET + 1
        );
        const turn = await ctx.enqueueTurn('Real inspectImage at 253 removing');
        await expect
          .poll(() => ctx.runner.turnExecution.startWait(turn.turnId)?.reason ?? null, {
            timeout: 10_000,
            interval: 50,
          })
          .toBe('host_places_in_use');
        expect(await ctx.settledImages()).toHaveLength(0);
        expect(ctx.getInspectImageCalls()).toBe(0);
        expect(ctx.createCalls).toHaveLength(0);
        expect(await listOpenExecutionSandboxesOffMain(ctx.dataRoot)).toHaveLength(0);

        await ctx.forgetObjects(removing.slice(0, 4));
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

    // inspectImage itself hits object_count (set filled right before image admission) -> waits in place
    // with the same attempt under host_places_in_use, then recovers once removing objects are forgotten.
    {
      let injected = false;
      let removing: string[] = [];
      const ctx = await setupCapacityAndPressureRunner({
        slotCount: 4,
        useRealInspectImage: true,
        onBeforeRunImage: async ({ operation, seedRemovingObjects }) => {
          if (operation !== 'image.acquire' || injected) return;
          injected = true;
          removing = await seedRemovingObjects(NANOHOST_OBJECT_EXCHANGE_MAX_OBJECTS);
        },
      });
      try {
        const turn = await ctx.enqueueTurn('inspectImage hits 256 bound then recovers in place');
        await expect
          .poll(() => ctx.runner.turnExecution.startWait(turn.turnId)?.reason ?? null, {
            timeout: 10_000,
            interval: 50,
          })
          .toBe('host_places_in_use');
        expect(injected).toBe(true);
        const waiting = (await listOpenWorkerAttemptsOffMain(ctx.dataRoot)).filter(
          (a) => a.turnId === turn.turnId
        );
        expect(waiting).toHaveLength(1);
        expect(await listOpenExecutionSandboxesOffMain(ctx.dataRoot)).toHaveLength(0);
        await ctx.forgetObjects(removing.slice(0, 12));
        const started = await ctx.waitForStart(turn.turnId);
        expect(started.launchId).toBe(waiting[0]!.launchId);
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

  it('keeps a free place usable and preserves the Volume and scheduled launch only across temporary shortages', async () => {
    // 1. Non-blocking placement discriminator: 248 removing objects + 2 slots. Job A pauses right after
    // real inspectImage writes its 2 image objects (|D| = 250). Job B arrives and MUST start BEFORE
    // Job A is released; when Job A resumes while B holds U = 256, A waits in place and completes after.
    {
      let jobAPaused!: () => void;
      const jobAPausedPromise = new Promise<void>((resolve) => {
        jobAPaused = resolve;
      });
      let releaseJobA!: () => void;
      const jobAReleasePromise = new Promise<void>((resolve) => {
        releaseJobA = resolve;
      });
      const ctx = await setupCapacityAndPressureRunner({
        slotCount: 2,
        useRealInspectImage: true,
        onAfterInspectImage: async ({ callIndex }) => {
          if (callIndex === 0) {
            jobAPaused();
            await jobAReleasePromise;
          }
        },
      });
      try {
        await ctx.seedRemovingObjects(
          NANOHOST_OBJECT_EXCHANGE_MAX_OBJECTS - NANOHOST_OBJECTS_PER_SANDBOX_BUDGET * 2
        );
        const turnA = await ctx.enqueueTurn('Non-blocking discriminator A');
        await jobAPausedPromise;
        const projAfterA = await readNanoHostCapacityProjectionOffMain(ctx.dataRoot, ctx.targetId);
        expect(projAfterA.activeObjects).toBe(250);

        // Enqueue B while A is held after inspectImage -> B MUST reach turn.start BEFORE A resumes!
        const turnB = await ctx.enqueueTurn('Non-blocking discriminator B');
        const startedB = await ctx.waitForStart(turnB.turnId);

        // Now release A: B occupies U = 256 (248 + 4 image + 1 sandbox + 3 reserved transfers) so A
        // waits cleanly at V1 without failing or re-running inspectImage, then starts after B + images clear.
        releaseJobA();
        await expect
          .poll(() => ctx.runner.turnExecution.startWait(turnA.turnId)?.reason ?? null, {
            timeout: 10_000,
            interval: 50,
          })
          .toBe('host_places_in_use');
        expect((await getTurnMetadata(ctx.scope, turnA.turnId))?.status).not.toBe('failed');

        startedB.finish('completed');
        await expect
          .poll(async () => (await getTurnMetadata(ctx.scope, turnB.turnId))?.status, {
            timeout: 15_000,
            interval: 50,
          })
          .toBe('completed');
        await ctx.forgetSettledImages();
        const startedA = await ctx.waitForStart(turnA.turnId);
        expect(ctx.getInspectImageCalls()).toBe(2);
        startedA.finish('completed');
        await expect
          .poll(async () => (await getTurnMetadata(ctx.scope, turnA.turnId))?.status, {
            timeout: 15_000,
            interval: 50,
          })
          .toBe('completed');
      } finally {
        releaseJobA();
        await ctx.close();
      }
    }

    // 2. Explicit selected storage revision preserved across V1 capacity wait (zero revision bump!),
    // while genuine stale expectedRevision fails immediately without waiting.
    {
      const ctx = await setupCapacityAndPressureRunner({
        slotCount: 4,
        useRealInspectImage: true,
      });
      try {
        // Seed one completed Turn so a Ready Volume exists at an exact stored revision.
        const seedTurn = await ctx.enqueueTurn('Seed reusable Volume');
        const startedSeed = await ctx.waitForStart(seedTurn.turnId);
        startedSeed.finish('completed');
        await expect
          .poll(async () => (await getTurnMetadata(ctx.scope, seedTurn.turnId))?.status, {
            timeout: 15_000,
            interval: 50,
          })
          .toBe('completed');
        await ctx.forgetSettledObjects();
        const existingBeforeSeed = (await readNanoHostDesiredSetOffMain(ctx.dataRoot, ctx.targetId))
          .records.length;
        const [volume] = await listWorkerStorageBindingsOffMain(
          ctx.dataRoot,
          seed.team.workspaceId
        );
        expect(volume).toBeDefined();
        const expectedRevision = volume!.revision;
        const storageRef = volume!.storageRef;

        // Fill to exactly 252 active objects so Turn 2 hits V1 capacity refusal after inspectImage (|D|=254).
        const removing = await ctx.seedRemovingObjects(
          NANOHOST_OBJECT_EXCHANGE_MAX_OBJECTS -
            NANOHOST_OBJECTS_PER_SANDBOX_BUDGET -
            existingBeforeSeed
        );
        const selectedTurn = await ctx.enqueueTurn('Selected storage revision across V1 wait', {
          storageChoice: {
            kind: 'selected',
            storageRef,
            expectedRevision,
            purpose: 'work',
          },
        });
        await expect
          .poll(() => ctx.runner.turnExecution.startWait(selectedTurn.turnId)?.reason ?? null, {
            timeout: 15_000,
            interval: 50,
          })
          .toBe('host_places_in_use');
        // V1 rollback left the Volume untouched at the exact selected revision!
        const [duringWait] = await listWorkerStorageBindingsOffMain(
          ctx.dataRoot,
          seed.team.workspaceId
        );
        expect(duringWait).toMatchObject({ storageRef, revision: expectedRevision });
        expect(duringWait?.state).toBe('idle');

        // Omit settled images -> Turn 2 commits V1 with the SAME expectedRevision and completes!
        await ctx.forgetSettledImages();
        const startedSelected = await ctx.waitForStart(selectedTurn.turnId);
        startedSelected.finish('completed');
        await expect
          .poll(async () => (await getTurnMetadata(ctx.scope, selectedTurn.turnId))?.status, {
            timeout: 15_000,
            interval: 50,
          })
          .toBe('completed');

        // Negative control: free object room, submit stale expectedRevision -> fails immediately!
        await ctx.forgetObjects(removing.slice(0, 16));
        await ctx.forgetSettledImages();
        const staleTurn = await ctx.enqueueTurn(
          'Stale selected storage revision fails immediately',
          {
            storageChoice: {
              kind: 'selected',
              storageRef,
              expectedRevision: Math.max(1, expectedRevision - 1),
              purpose: 'work',
            },
          }
        );
        await expect
          .poll(async () => (await getTurnMetadata(ctx.scope, staleTurn.turnId))?.status, {
            timeout: 10_000,
            interval: 50,
          })
          .toBe('failed');
        expect((await getTurnMetadata(ctx.scope, staleTurn.turnId))?.error?.code).toBe(
          'worker_storage_unavailable'
        );
        expect(ctx.runner.turnExecution.startWait(staleTurn.turnId)).toBeNull();
      } finally {
        await ctx.close();
      }
    }

    // 3. Scheduled Automation Turn across V1 capacity wait preserves its single queueEntryId/attemptId/launchId.
    {
      const ctx = await setupCapacityAndPressureRunner({
        slotCount: 4,
        useRealInspectImage: true,
      });
      try {
        await ctx.seedRemovingObjects(
          NANOHOST_OBJECT_EXCHANGE_MAX_OBJECTS - NANOHOST_OBJECTS_PER_SANDBOX_BUDGET
        );
        const autoTurn = await ctx.enqueueAutomationTurn('Scheduled Automation across V1 wait');
        await expect
          .poll(() => ctx.runner.turnExecution.startWait(autoTurn.turnId)?.reason ?? null, {
            timeout: 15_000,
            interval: 50,
          })
          .toBe('host_places_in_use');
        const attemptsDuringWait = (await listOpenWorkerAttemptsOffMain(ctx.dataRoot)).filter(
          (a) => a.turnId === autoTurn.turnId
        );
        expect(attemptsDuringWait).toHaveLength(1);
        expect(attemptsDuringWait[0]?.queueEntryId).toBe(autoTurn.queueEntryId);
        expect(ctx.createCalls).toHaveLength(0);

        await ctx.forgetSettledImages();
        const startedAuto = await ctx.waitForStart(autoTurn.turnId);
        expect(startedAuto.launchId).toBe(attemptsDuringWait[0]?.launchId);
        startedAuto.finish('completed');
        await expect
          .poll(async () => (await getTurnMetadata(ctx.scope, autoTurn.turnId))?.status, {
            timeout: 15_000,
            interval: 50,
          })
          .toBe('completed');
      } finally {
        await ctx.close();
      }
    }

    // 4. Exact-site waitable vs terminal capacity refusal classification:
    // (a) 409 aggregate snapshot_bytes waits in place on the SAME V1 reservation and succeeds after forget.
    {
      let startError: unknown;
      const ctx = await setupCapacityAndPressureRunner({
        slotCount: 2,
        onStartSandboxError: (error) => {
          startError = error;
        },
      });
      try {
        const allLarge = await ctx.fillSnapshot(400);
        const turn = await ctx.enqueueTurn('Aggregate snapshot_bytes waits in place');
        await expect
          .poll(() => startError !== undefined, { timeout: 15_000, interval: 50 })
          .toBe(true);
        expect(waitableCapacityRefusalKind(startError)).toBe('snapshot_bytes');
        await expect
          .poll(() => ctx.runner.turnExecution.startWait(turn.turnId)?.reason ?? null, {
            timeout: 5_000,
            interval: 50,
          })
          .toBe('host_places_in_use');
        const reserved = await listOpenExecutionSandboxesOffMain(ctx.dataRoot);
        expect(reserved).toHaveLength(1);
        expect(ctx.stopCalls).toHaveLength(0);

        await ctx.forgetObjects(allLarge.slice(0, 1));
        const started = await ctx.waitForStart(turn.turnId);
        expect(started.sandboxBindingRef).toBe(reserved[0]!.sandboxBindingRef);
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

    // (b) 413 single_object_too_large fails IMMEDIATELY (never waits, never retries, 0 Host stop calls).
    {
      let startError: unknown;
      const ctx = await setupCapacityAndPressureRunner({
        slotCount: 2,
        mutateStartSandboxSpec: (spec) => ({
          ...spec,
          policyIntent: {
            a: 'z'.repeat(360_000),
            b: 'z'.repeat(360_000),
            c: 'z'.repeat(360_000),
          },
        }),
        onStartSandboxError: (error) => {
          startError = error;
        },
      });
      try {
        const turn = await ctx.enqueueTurn('Single object too large fails immediately');
        await expect
          .poll(async () => (await getTurnMetadata(ctx.scope, turn.turnId))?.status, {
            timeout: 15_000,
            interval: 50,
          })
          .toBe('failed');
        expect(startError).toBeInstanceOf(NanoHostEffectNotEnqueuedError);
        expect(waitableCapacityRefusalKind(startError)).toBeNull();
        expect(((startError as Error).cause as NanoHostObjectExchangeError).code).toBe(
          'nanohost_object_payload_too_large'
        );
        expect(ctx.createCalls).toHaveLength(1);
        expect(ctx.stopCalls).toHaveLength(0);
        expect(await listOpenExecutionSandboxesOffMain(ctx.dataRoot)).toHaveLength(0);
        expect(ctx.runner.turnExecution.startWait(turn.turnId)).toBeNull();
      } finally {
        await ctx.close();
      }
    }

    // (c) Genuine non-capacity inspectStorage failure -> storage_fenced -> fails immediately (never waits).
    {
      const ctx = await setupCapacityAndPressureRunner({
        slotCount: 2,
        inspectStorage: async () => {
          throw new Error('Host storage volume record corrupted.');
        },
      });
      try {
        const seedTurn = await ctx.enqueueTurn('Seed storage for genuine storage_fenced check');
        const startedSeed = await ctx.waitForStart(seedTurn.turnId);
        startedSeed.finish('completed');
        await expect
          .poll(async () => (await getTurnMetadata(ctx.scope, seedTurn.turnId))?.status, {
            timeout: 15_000,
            interval: 50,
          })
          .toBe('completed');
        const [volume] = await listWorkerStorageBindingsOffMain(
          ctx.dataRoot,
          seed.team.workspaceId
        );
        const reuseTurn = await ctx.enqueueTurn('Genuine storage_fenced fails immediately', {
          storageChoice: {
            kind: 'selected',
            storageRef: volume!.storageRef,
            expectedRevision: volume!.revision,
            purpose: 'work',
          },
        });
        await expect
          .poll(async () => (await getTurnMetadata(ctx.scope, reuseTurn.turnId))?.status, {
            timeout: 15_000,
            interval: 50,
          })
          .toBe('failed');
        expect((await getTurnMetadata(ctx.scope, reuseTurn.turnId))?.error?.code).toBe(
          'worker_storage_unavailable'
        );
        expect(ctx.getInspectStorageCalls()).toBe(1);
        expect(ctx.runner.turnExecution.startWait(reuseTurn.turnId)).toBeNull();
      } finally {
        await ctx.close();
      }
    }
  }, 180_000);

  it('cancels a waiting Turn without a Sandbox, recovers from busy storage and reports an unreadable set', async () => {
    // Subcase 1: Stop/cancel during capacity wait ends the Turn immediately; retry pauses cleanly.
    {
      const ctx = await setupCapacityAndPressureRunner({
        slotCount: 2,
        useRealInspectImage: true,
      });
      try {
        await ctx.seedRemovingObjects(
          NANOHOST_OBJECT_EXCHANGE_MAX_OBJECTS - NANOHOST_OBJECTS_PER_SANDBOX_BUDGET
        );
        const turn = await ctx.enqueueTurn('Stop during V1 capacity wait');
        await expect
          .poll(() => ctx.runner.turnExecution.startWait(turn.turnId)?.reason ?? null, {
            timeout: 15_000,
            interval: 50,
          })
          .toBe('host_places_in_use');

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
          .toBe('cancelled');
        expect(ctx.stopCalls).toHaveLength(0);
        expect(await listOpenExecutionSandboxesOffMain(ctx.dataRoot)).toHaveLength(0);
      } finally {
        await ctx.close();
      }
    }

    // Subcase 2: Transient ControlStoreBusyError waits then succeeds; non-transient error fails Turn.
    {
      const ctx = await setupCapacityAndPressureRunner({ slotCount: 2 });
      const projection = vi.spyOn(desired, 'readNanoHostCapacityProjectionOffMain');
      try {
        projection.mockRejectedValueOnce(new ControlStoreBusyError());
        const turnBusy = await ctx.enqueueTurn('Transient projection busy recovers');
        const startedBusy = await ctx.waitForStart(turnBusy.turnId);
        expect(projection).toHaveBeenCalled();
        startedBusy.finish('completed');
        await expect
          .poll(async () => (await getTurnMetadata(ctx.scope, turnBusy.turnId))?.status, {
            timeout: 15_000,
            interval: 50,
          })
          .toBe('completed');

        projection.mockRejectedValue(
          new OperationError(
            'nanohost_object_protocol_fault',
            'Desired-object set is damaged and unreadable.',
            409
          )
        );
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
        projection.mockRestore();
        await ctx.close();
      }
    }
  }, 90_000);

  it('rejects changed image defaults on a replacement Host before using the selected Volume', async () => {
    let secondEpoch: string | null = null;
    const ctx = await setupCapacityAndPressureRunner({
      slotCount: 2,
      inspectImageOverride: async ({ physicalEpoch, defaultResult }) => {
        if (
          secondEpoch !== null &&
          physicalEpoch === secondEpoch &&
          defaultResult.environmentDefaults
        ) {
          return {
            ...defaultResult,
            environmentDefaults: {
              ...defaultResult.environmentDefaults,
              defaultsDigest: `sha256:${'f'.repeat(64)}`,
            },
          };
        }
        return defaultResult;
      },
      onAfterInspectImage: async ({ callIndex, replaceHostEpoch }) => {
        // Call 0 is the seed Turn on E1; call 1 is Turn 2's Step 4 on E1 -> replace to E2
        // right before Step 5b's first reservation.
        if (callIndex === 1) {
          secondEpoch = await replaceHostEpoch();
        }
      },
    });
    try {
      const seedTurn = await ctx.enqueueTurn('Seed reusable Volume before Epoch change');
      const startedSeed = await ctx.waitForStart(seedTurn.turnId);
      startedSeed.finish('completed');
      await expect
        .poll(async () => (await getTurnMetadata(ctx.scope, seedTurn.turnId))?.status, {
          timeout: 15_000,
          interval: 50,
        })
        .toBe('completed');
      const [volume] = await listWorkerStorageBindingsOffMain(ctx.dataRoot, seed.team.workspaceId);
      expect(volume).toBeDefined();
      const revisionBefore = volume!.revision;
      const createsBefore = ctx.createCalls.length;

      const turn2 = await ctx.enqueueTurn('Replaced Epoch before first V1 fails mismatch', {
        storageChoice: {
          kind: 'selected',
          storageRef: volume!.storageRef,
          expectedRevision: revisionBefore,
          purpose: 'work',
        },
      });
      await expect
        .poll(async () => (await getTurnMetadata(ctx.scope, turn2.turnId))?.status, {
          timeout: 15_000,
          interval: 50,
        })
        .toBe('failed');
      const meta = await getTurnMetadata(ctx.scope, turn2.turnId);
      expect(meta?.error?.code).toBe('worker_image_mismatch');
      expect(secondEpoch).not.toBeNull();
      expect(ctx.createCalls).toHaveLength(createsBefore);
      expect(await listOpenExecutionSandboxesOffMain(ctx.dataRoot)).toHaveLength(0);

      // Selected Volume binding and revision remain completely untouched (zero V1 write on E2).
      const [volumeAfter] = await listWorkerStorageBindingsOffMain(
        ctx.dataRoot,
        seed.team.workspaceId
      );
      expect(volumeAfter).toMatchObject({
        storageRef: volume!.storageRef,
        revision: revisionBefore,
      });
      expect(volumeAfter?.state).toBe('idle');
    } finally {
      await ctx.close();
    }
  }, 120_000);

  it('keeps import bytes and the attachment while the snapshot is full and never admits cancelled or oversized transfers', async () => {
    // The exchange retries internally. Observe the actual storage refusal before releasing room or cancelling.
    const observeShortage = (objectId: string, onFull: () => void) => {
      const write = desired.mutateNanoHostDesiredObjectsOffMain;
      return vi
        .spyOn(desired, 'mutateNanoHostDesiredObjectsOffMain')
        .mockImplementation(async (...args) => {
          try {
            return await write(...args);
          } catch (error) {
            const { mutation } = args[1];
            if (
              mutation.kind === 'upsert' &&
              mutation.object.id === objectId &&
              waitableCapacityRefusalKind(error) === 'snapshot_bytes'
            ) {
              onFull();
            }
            throw error;
          }
        });
    };
    const runRealImportCase = async (freeBytes: number, expectWait: boolean) => {
      let handledFirstImport = false;
      let capturedOriginalBytes: Uint8Array | null = null;
      let fetchedHostBytes: Uint8Array | null = null;
      let bindingRevisionBefore: number | null = null;
      let bindingRevisionAfter: number | null = null;
      let sandboxIdBefore: string | null = null;

      let sandboxIdAfter: string | null = null;
      const transferFailure = Promise.withResolvers<never>();
      let waited = false;
      let stopCallsAtImportEnd = -1;

      const ctx = await setupCapacityAndPressureRunner({
        slotCount: 2,
        onReferenceImport: async ({
          req,
          exchange,
          syncObject,
          syncAll,
          fetchImportBytes,
          fillSnapshot,
          forgetObjects,
          dataRoot,
          targetId,
        }) => {
          if (handledFirstImport) {
            return { ok: true };
          }
          handledFirstImport = true;
          capturedOriginalBytes = req.importPayload?.body
            ? Uint8Array.from(req.importPayload.body)
            : null;
          const [bindingBefore] = await listWorkerStorageBindingsOffMain(
            dataRoot,
            seed.team.workspaceId
          );
          bindingRevisionBefore = bindingBefore?.revision ?? null;
          const openBefore = await listOpenExecutionSandboxesOffMain(dataRoot);
          sandboxIdBefore = openBefore[0]?.sandboxRuntimeId ?? null;

          const allLarge = await fillSnapshot(freeBytes);
          const observer = observeShortage(req.objectId, () => {
            waited = true;
          });
          const host = async () => {
            if (expectWait) {
              await expect.poll(() => waited, { timeout: 5_000 }).toBe(true);
              expect(await exchange.readTransferObjectStatus(req.objectId, targetId)).toBeNull();
              await forgetObjects(allLarge.slice(0, 1));
            }
            await expect
              .poll(() => exchange.readTransferObjectStatus(req.objectId, targetId), {
                timeout: 5_000,
              })
              .not.toBeNull();
            await syncAll();
            fetchedHostBytes = await fetchImportBytes(req.objectId);
            await syncObject({
              id: req.objectId,
              kind: 'transfer',
              phase: 'succeeded',
              attempt: 1,
              result: { ok: true },
            });
          };
          try {
            const [result] = await Promise.all([exchange.runTransferObject(req), host()]);
            const [bindingAfter] = await listWorkerStorageBindingsOffMain(
              dataRoot,
              seed.team.workspaceId
            );
            bindingRevisionAfter = bindingAfter?.revision ?? null;
            const openAfter = await listOpenExecutionSandboxesOffMain(dataRoot);
            sandboxIdAfter = openAfter[0]?.sandboxRuntimeId ?? null;
            stopCallsAtImportEnd = ctx.stopCalls.length;
            return result;
          } catch (error) {
            transferFailure.reject(error);
            throw error;
          } finally {
            observer.mockRestore();
          }
        },
      });
      try {
        const turn = await ctx.enqueueTurn(`Real reference.import freeBytes=${freeBytes}`);
        const started = await Promise.race([
          ctx.waitForStart(turn.turnId),
          transferFailure.promise,
        ]);
        expect(handledFirstImport).toBe(true);
        expect(ctx.createCalls).toHaveLength(1);
        expect(stopCallsAtImportEnd).toBe(0);
        expect(sandboxIdBefore).not.toBeNull();
        expect(sandboxIdAfter).toBe(sandboxIdBefore);
        expect(bindingRevisionBefore).not.toBeNull();
        expect(bindingRevisionAfter).toBe(bindingRevisionBefore);
        const originalBytes = capturedOriginalBytes as Uint8Array | null;
        const hostBytes = fetchedHostBytes as Uint8Array | null;
        expect(waited).toBe(expectWait);
        expect(originalBytes?.some((b) => b !== 0)).toBe(true);
        expect(hostBytes).not.toBeNull();
        expect(Buffer.from(hostBytes!).equals(Buffer.from(originalBytes!))).toBe(true);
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
    };

    await runRealImportCase(2_048, false);
    await runRealImportCase(120, true);

    // 3. Cancellation during pre-commit transfer byte wait + 4. Single overlarge transfer object (413).
    {
      const ctx = await setupCapacityAndPressureRunner({ slotCount: 2 });
      try {
        const allLarge = await ctx.fillSnapshot(120);
        const cancelCtrl = new AbortController();
        const cancelObjectId = sha256Hex(`transfer-cancel-${randomUUID()}`);
        const observer = observeShortage(cancelObjectId, () => {
          setImmediate(() => cancelCtrl.abort(new Error('cancelled-by-test')));
        });
        let cancelError: unknown;
        try {
          await ctx.exchange.runTransferObject({
            objectId: cancelObjectId,
            operation: 'reference.import',
            spec: {
              operation: 'import',
              incarnationId: allocateEntityId('sbxi'),
              sandboxId: allocateEntityId('sbxi'),
              attachmentGeneration: 1,
              slot: 'context',
              relativePath: 'cancel-check.txt',
              entryKind: 'file',
              byteLength: 16,
              sha256: `sha256:${sha256Hex('0123456789abcdef')}`,
            },
            importPayload: {
              entryKind: 'file',
              byteLength: 16,
              sha256: `sha256:${sha256Hex('0123456789abcdef')}`,
              body: Buffer.from('0123456789abcdef', 'utf8'),
            },
            deliveryDeadlineUnixMs: Date.now() + 10_000,
            signal: cancelCtrl.signal,
          });
        } catch (error) {
          cancelError = error;
        } finally {
          observer.mockRestore();
        }
        expect(cancelCtrl.signal.aborted).toBe(true);
        expect(cancelError).toBeInstanceOf(NanoHostEffectNotEnqueuedError);
        expect(waitableCapacityRefusalKind(cancelError)).toBe('snapshot_bytes');
        expect(
          await ctx.exchange.readTransferObjectStatus(cancelObjectId, ctx.targetId)
        ).toBeNull();

        // Free all removing objects, then submit one single overlarge transfer object (> 1 MiB) -> 413 terminal!
        await ctx.forgetObjects(allLarge);
        const hugeObjectId = sha256Hex(`transfer-huge-${randomUUID()}`);
        let hugeError: unknown;
        try {
          await ctx.exchange.runTransferObject({
            objectId: hugeObjectId,
            operation: 'workspace.collect',
            spec: {
              operation: 'collect',
              incarnationId: allocateEntityId('sbxi'),
              sandboxId: allocateEntityId('sbxi'),
              mode: 'capture',
              storageRef: allocateEntityId('wst'),
              scopeDigest: `sha256:${'a'.repeat(64)}`,
              attachmentGeneration: 1,
              workSlot: 'work',
              collectionId: `col_${randomUUID()}`,
              acceptedBase: {
                a: 'z'.repeat(360_000),
                b: 'z'.repeat(360_000),
                c: 'z'.repeat(360_000),
              },
              lastCaptured: null,
              hasCredentialChecks: false,
              attemptNonce: allocateEntityId('attempt'),
            },
            deliveryDeadlineUnixMs: Date.now() + 10_000,
          });
        } catch (error) {
          hugeError = error;
        }
        expect(hugeError).toBeInstanceOf(NanoHostObjectExchangeError);
        expect(waitableCapacityRefusalKind(hugeError)).toBeNull();
        expect((hugeError as NanoHostObjectExchangeError).status).toBe(413);
        expect((hugeError as NanoHostObjectExchangeError).code).toBe(
          'nanohost_object_payload_too_large'
        );
        expect(await ctx.exchange.readTransferObjectStatus(hugeObjectId, ctx.targetId)).toBeNull();
      } finally {
        await ctx.close();
      }
    }
  }, 150_000);

  it('counts a scheduled Automation and waiting user Turns together at the server wait limit', async () => {
    const ctx = await setupCapacityAndPressureRunner({
      slotCount: 2,
      useRealInspectImage: true,
    });
    try {
      await ctx.seedRemovingObjects(
        NANOHOST_OBJECT_EXCHANGE_MAX_OBJECTS - NANOHOST_OBJECTS_PER_SANDBOX_BUDGET
      );
      const userTurns: Array<{ readonly threadId: string; readonly turnId: string }> = [];
      for (let i = 0; i < 19; i += 1) {
        userTurns.push(await ctx.enqueueTurn(`Wait-cap user Turn ${i + 1}`));
      }
      // The first inspection used the last room before a Sandbox could be reserved.
      await expect
        .poll(() => ctx.runner.turnExecution.startWait(userTurns[0]!.turnId)?.reason ?? null, {
          timeout: 15_000,
          interval: 50,
        })
        .toBe('host_places_in_use');
      expect(await listOpenExecutionSandboxesOffMain(ctx.dataRoot)).toHaveLength(0);
      expect(await ctx.settledImages()).toEqual(['acquire', 'inspect']);
      expect(ctx.runner.turnExecution.canWait()).toBe(true);

      // Scheduled Automation takes the 20th wait slot -> server wait cap is now full (canWait() === false).
      const autoTurn = await ctx.enqueueAutomationTurn('Wait-cap Automation 20th Turn');
      expect(ctx.runner.turnExecution.canWait()).toBe(false);

      const excess = await ctx.enqueueTurn('Beyond the waiting limit');
      expect(await getTurnMetadata(ctx.scope, excess.turnId)).toMatchObject({
        status: 'failed',
        error: { code: 'scheduler_queue_full' },
      });
      expect(ctx.runner.turnExecution.startWait(excess.turnId)).toBeNull();

      await ctx.runner.turnExecution.stop({
        workspaceId: seed.team.workspaceId,
        threadId: autoTurn.threadId,
        turnId: autoTurn.turnId,
      });
      await expect
        .poll(() => ctx.runner.turnExecution.canWait(), { timeout: 5_000, interval: 25 })
        .toBe(true);
      const next = await ctx.enqueueTurn('After one waiting Turn stopped');
      await expect
        .poll(() => ctx.runner.turnExecution.startWait(next.turnId)?.reason)
        .toBe('host_places_in_use');
      expect(ctx.runner.turnExecution.canWait()).toBe(false);
    } finally {
      await ctx.close();
    }
  }, 120_000);

  it('lets a third Thread run while two wait for proof of earlier stops and releases both after proof', async () => {
    const heldStops = new Set<string>();
    const failedOnce = new Set<string>();
    let releaseStops!: () => void;
    const stopsReleased = new Promise<void>((resolve) => {
      releaseStops = resolve;
    });
    const ctx = await setupCapacityAndPressureRunner({
      slotCount: 3,
      onHoldStopSandbox: (incarnationId) => {
        if (!heldStops.has(incarnationId)) return undefined;
        if (!failedOnce.has(incarnationId)) {
          failedOnce.add(incarnationId);
          return Promise.reject(
            new NanoHostObjectExchangeError(
              503,
              'nanohost_object_storage_unavailable',
              'Transient stop failure leaving Sandbox open for reconciliation.'
            )
          );
        }
        return stopsReleased;
      },
    });
    try {
      const turnA1 = await ctx.enqueueTurn('Storage release thread A turn 1');
      const startedA1 = await ctx.waitForStart(turnA1.turnId);
      const sandboxA1 = ctx.createCalls[0]!;
      const turnB1 = await ctx.enqueueTurn('Storage release thread B turn 1', {
        storageChoice: { kind: 'fresh' },
      });
      const startedB1 = await ctx.waitForStart(turnB1.turnId);
      const sandboxB1 = ctx.createCalls[1]!;
      expect(sandboxA1).toBeTruthy();
      expect(sandboxB1).toBeTruthy();
      expect(sandboxB1).not.toBe(sandboxA1);

      // Hold the Sandbox stops for both A1 and B1 so their Turns finish for users while their
      // storage bindings stay attached.
      heldStops.add(sandboxA1);
      heldStops.add(sandboxB1);
      startedA1.finish('completed');
      startedB1.finish('completed');
      await expect
        .poll(
          async () => {
            const [metaA, metaB] = await Promise.all([
              getTurnMetadata(ctx.scope, turnA1.turnId),
              getTurnMetadata(ctx.scope, turnB1.turnId),
            ]);
            return (
              metaA?.status === 'completed' &&
              metaB?.status === 'completed' &&
              ctx.stopCalls.includes(sandboxA1) &&
              ctx.stopCalls.includes(sandboxB1)
            );
          },
          { timeout: 15_000, interval: 25 }
        )
        .toBe(true);

      const { operations } = createStoppedWorkOperations(ctx.dataRoot, () => [
        { targetId: ctx.targetId, physicalEpoch: ctx.physicalEpoch },
      ]);
      const { userId } = seed.team.administrator;
      const adminTokenId = await resolveSessionDeploymentAdminTokenIdOffMain(ctx.dataRoot, userId);
      if (!adminTokenId) throw new Error('Missing administrator grant');
      const { sessions } = await readCredentialSnapshotOffMain(ctx.dataRoot, {
        actor: { kind: 'session', userId },
        serverMode: true,
      });
      const [session] = sessions;
      if (!session) throw new Error('Missing administrator session');
      const admin = {
        kind: 'public',
        actor: { kind: 'session', userId, sessionId: session.id, adminTokenId },
        actorRef: { kind: 'user', id: userId },
        caller: {
          kind: 'user',
          userId,
          isDeploymentAdministrator: true,
          closed: EMPTY_CLOSED_THREADS,
        },
        modelRole: null,
        scope: { kind: 'server' },
      } as const;
      for (const { turnId } of [turnA1, turnB1]) {
        const { items } = await operations['administration.cleanup-read']({}, admin);
        const attempt = items.find(
          (row) => row.source === 'execution-attempt' && row.target?.turnId === turnId
        );
        if (
          attempt?.source !== 'execution-attempt' ||
          !attempt.abandonment ||
          !attempt.target?.attemptId
        )
          throw new Error('The stopped Turn has no attempt to abandon');
        const { expectedRevision, scopes } = attempt.abandonment;
        await operations['administration.attempt-abandon'](
          { attemptId: attempt.target.attemptId, expectedRevision, scopes },
          { ...admin, publicRequestId: randomUUID() }
        );
      }

      // Enqueue follow-up Turns on both Threads -> both wait inside storageRelease simultaneously.
      const turnA2 = await ctx.enqueueTurn('Storage release thread A turn 2', {
        threadId: turnA1.threadId,
      });
      const turnB2 = await ctx.enqueueTurn('Storage release thread B turn 2', {
        threadId: turnB1.threadId,
      });
      await expect
        .poll(
          () =>
            ctx.runner.turnExecution.startWait(turnA2.turnId)?.reason === 'earlier_worker_ending' &&
            ctx.runner.turnExecution.startWait(turnB2.turnId)?.reason === 'earlier_worker_ending',
          { timeout: 10_000, interval: 25 }
        )
        .toBe(true);

      // While A2 and B2 are still waiting in storageRelease, a third Turn on a fresh Thread MUST
      // start and complete on the free 3rd slot.
      const turnC1 = await ctx.enqueueTurn('Storage release third Turn on free place');
      const startedC1 = await ctx.waitForStart(turnC1.turnId);
      startedC1.finish('completed');
      await expect
        .poll(async () => (await getTurnMetadata(ctx.scope, turnC1.turnId))?.status, {
          timeout: 15_000,
          interval: 25,
        })
        .toBe('completed');

      for (const turn of [turnA2, turnB2]) {
        expect(ctx.runner.turnExecution.startWait(turn.turnId)?.reason).toBe(
          'earlier_worker_ending'
        );
        expect(ctx.lineageByTurn.has(turn.turnId)).toBe(false);
      }
      // Releasing the earlier Sandboxes wakes both waiting Turns so they start and complete.
      releaseStops();
      const [startedA2, startedB2] = await Promise.all([
        ctx.waitForStart(turnA2.turnId),
        ctx.waitForStart(turnB2.turnId),
      ]);
      startedA2.finish('completed');
      startedB2.finish('completed');
      await expect
        .poll(
          async () => {
            const [metaA2, metaB2] = await Promise.all([
              getTurnMetadata(ctx.scope, turnA2.turnId),
              getTurnMetadata(ctx.scope, turnB2.turnId),
            ]);
            return metaA2?.status === 'completed' && metaB2?.status === 'completed';
          },
          { timeout: 15_000, interval: 25 }
        )
        .toBe(true);
    } finally {
      releaseStops();
      await ctx.close();
    }
  }, 120_000);
});

// Move only the next preparation deadline. A replacement timer must run on its own clock.
function preparationClock() {
  const deadline = new AbortController();
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const clock = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    if (ms !== 300_000) return timeout(ms);
    clock.mockRestore();
    return deadline.signal;
  });
  return () => deadline.abort(new DOMException('Preparation expired', 'TimeoutError'));
}

describe('Sandbox reservations within the original preparation allowance', () => {
  const poll = { timeout: 10_000, interval: 50 };

  async function participant(dataRoot: string, turnId: string) {
    const sandboxes = await listOpenExecutionSandboxesOffMain(dataRoot);
    return sandboxes.flatMap((box) => box.participants).find((row) => row.turnId === turnId);
  }

  // A disposed participant keeps its original launch even if the scheduler replaced it.
  async function expectOriginalAttempt(
    dataRoot: string,
    member: execution.SandboxParticipantSummary
  ) {
    const { workspaceId, threadId, turnId, attemptId, launchId } = member;
    const current = await execution.readEffectiveLaunchOffMain(dataRoot, {
      workspaceId,
      threadId,
      turnId,
    });
    expect(current).toMatchObject({ attemptId, launchId });
  }

  it.each(['binding', 'creator parity'])(
    'leaves the selected Volume idle when preparation expires during the %s read',
    async (stage) => {
      const ctx = await setupCapacityAndPressureRunner({ slotCount: 1 });
      const held = Promise.withResolvers<null>();
      try {
        const initial = await ctx.enqueueTurn('Seed a selected Volume');
        (await ctx.waitForStart(initial.turnId)).finish();
        const volume = async () =>
          (await listWorkerStorageBindingsOffMain(ctx.dataRoot, seed.team.workspaceId))[0]!;
        await expect.poll(async () => (await volume()).state, poll).toBe('idle');
        const { storageRef, revision } = await volume();
        const expire = preparationClock();
        let reading = false;
        if (stage === 'creator parity') {
          vi.spyOn(sharing, 'evaluateCreatorSharingEnvelope').mockImplementationOnce(() => {
            reading = true;
            expire();
            return held.promise;
          });
        } else {
          vi.spyOn(volumes, 'readWorkerStorageBindingOffMain').mockImplementationOnce(
            async (_root, _ref, signal) => {
              reading = true;
              expire();
              if (!signal?.aborted) await held.promise;
              signal?.throwIfAborted();
              return null;
            }
          );
        }
        const { turnId } = await ctx.enqueueTurn('Reserve the selected Volume', {
          storageChoice: {
            kind: 'selected',
            storageRef,
            expectedRevision: revision,
            purpose: 'work',
          },
        });
        await expect.poll(() => reading, poll).toBe(true);
        await expect
          .poll(async () => (await getTurnMetadata(ctx.scope, turnId)).error?.code, poll)
          .toBe('worker_image_unavailable');
        expect(await volume()).toMatchObject({ storageRef, revision, state: 'idle' });
        expect(ctx.startedByTurn.has(turnId)).toBe(false);
      } finally {
        held.resolve(null);
        vi.restoreAllMocks();
        await ctx.close();
      }
    },
    60_000
  );

  it('requires recovery without another launch after losing the disposal reply for a refused join', async () => {
    const ctx = await setupCapacityAndPressureRunner({ slotCount: 2, shareOwnerSession: true });
    try {
      const resident = await ctx.waitForStart((await ctx.enqueueTurn('Resident')).turnId);
      // A missing membership read after joining makes the candidate unsuitable.
      vi.spyOn(execution, 'readSandboxTokenFenceOffMain').mockRejectedValueOnce(
        new Error('Membership unavailable')
      );
      const mutate = execution.mutateExecutionSandboxLifecycleOffMain;
      let lost = false;
      vi.spyOn(execution, 'mutateExecutionSandboxLifecycleOffMain').mockImplementation(
        async (...args) => {
          const result = await mutate(...args);
          if (args[1].kind !== 'dispose-participant') return result;
          lost = true;
          throw new ControlStoreWorkerError('unavailable', 'unknown');
        }
      );
      const { turnId } = await ctx.enqueueTurn('Lose the disposal reply');
      await expect
        .poll(async () => (await getTurnMetadata(ctx.scope, turnId)).error?.code, poll)
        .toBe('recovery_required');
      expect(lost).toBe(true);
      const disposed = await participant(ctx.dataRoot, turnId);
      expect(disposed?.state).toBe('disposed');
      await expectOriginalAttempt(ctx.dataRoot, disposed!);
      expect([...ctx.startedByTurn.keys()]).toEqual([resident.turnId]);
      expect(ctx.createCalls).toHaveLength(1);
      resident.finish();
    } finally {
      vi.restoreAllMocks();
      await ctx.close();
    }
  }, 60_000);

  it('preserves a selected Volume conflict when disposal takes the rest of the preparation time', async () => {
    const ctx = await setupCapacityAndPressureRunner({ slotCount: 2, shareOwnerSession: true });
    try {
      const resident = await ctx.waitForStart((await ctx.enqueueTurn('Resident')).turnId);
      const volume = async () =>
        (await listWorkerStorageBindingsOffMain(ctx.dataRoot, seed.team.workspaceId))[0]!;
      const { storageRef, revision } = await volume();
      const storageChoice = {
        kind: 'selected',
        storageRef,
        expectedRevision: revision,
        purpose: 'work',
      } as const;
      const expire = preparationClock();
      const admit = attachments.admitWorkerStorageContributor;
      let winner: StartedTurn | undefined;
      vi.spyOn(attachments, 'admitWorkerStorageContributor').mockImplementationOnce(
        async (...args) => {
          const peer = await ctx.enqueueTurn('Use the selected Volume first', { storageChoice });
          winner = await ctx.waitForStart(peer.turnId);
          return admit(...args);
        }
      );
      const mutate = execution.mutateExecutionSandboxLifecycleOffMain;
      let expired = false;
      vi.spyOn(execution, 'mutateExecutionSandboxLifecycleOffMain').mockImplementation(
        async (...args) => {
          if (args[1].kind === 'dispose-participant') {
            expired = true;
            expire();
          }
          return mutate(...args);
        }
      );
      const { turnId, threadId } = await ctx.enqueueTurn('Keep the selected revision', {
        storageChoice,
      });
      await expect.poll(() => winner?.sandboxBindingRef, poll).toBe(resident.sandboxBindingRef);
      // [C-T2]
      await expect
        .poll(async () => (await getTurnMetadata(ctx.scope, turnId)).status, poll)
        .toBe('failed');
      expect((await getTurnMetadata(ctx.scope, turnId)).error?.code).toBe(
        'worker_storage_unavailable'
      );
      expect(expired).toBe(true);
      expect((await participant(ctx.dataRoot, turnId))?.state).toBe('disposed');
      const current = await volume();
      expect(current.revision).toBeGreaterThan(revision);
      expect(current.contributors.some((one) => one.threadId === threadId)).toBe(false);
      expect(ctx.startedByTurn.has(turnId)).toBe(false);
      expect(ctx.createCalls).toHaveLength(1);
      winner!.finish();
      resident.finish();
    } finally {
      vi.restoreAllMocks();
      await ctx.close();
    }
  }, 60_000);

  it('A-FLT-96: does not publish a contributor after the allowance expires', async () => {
    const ctx = await setupCapacityAndPressureRunner({ slotCount: 2, shareOwnerSession: true });
    try {
      const resident = await ctx.waitForStart((await ctx.enqueueTurn('Resident')).turnId);
      const [before] = await listWorkerStorageBindingsOffMain(ctx.dataRoot, seed.team.workspaceId);
      const expected = structuredClone(before!.contributors);
      const expire = preparationClock();
      const publish = volumes.mutateWorkerStorageBindingOffMain;
      let reachedPublication = false;
      vi.spyOn(volumes, 'mutateWorkerStorageBindingOffMain').mockImplementation((...args) => {
        if (args[1].kind === 'admit-contributor') {
          reachedPublication = true;
          expire();
        }
        return publish(...args);
      });
      const { threadId, turnId } = await ctx.enqueueTurn('Expire at contributor publication');
      await expect
        .poll(async () => (await getTurnMetadata(ctx.scope, turnId)).error?.code, poll)
        .toBe('worker_image_unavailable');
      expect(reachedPublication).toBe(true);
      const [binding] = await listWorkerStorageBindingsOffMain(ctx.dataRoot, seed.team.workspaceId);
      expect(binding!.contributors).toEqual(expected);
      expect(binding!.contributors.some((one) => one.threadId === threadId)).toBe(false);
      expect(ctx.startedByTurn.has(turnId)).toBe(false);
      resident.finish();
    } finally {
      vi.restoreAllMocks();
      await ctx.close();
    }
  }, 60_000);

  it.each(['committed', 'unreadable'])(
    'checks %s membership after losing the contributor reply without replacing the launch',
    async (outcome) => {
      const ctx = await setupCapacityAndPressureRunner({ slotCount: 2, shareOwnerSession: true });
      try {
        const resident = await ctx.waitForStart((await ctx.enqueueTurn('Resident')).turnId);
        const publish = volumes.mutateWorkerStorageBindingOffMain;
        const launches: string[] = [];
        vi.spyOn(volumes, 'mutateWorkerStorageBindingOffMain').mockImplementation(
          async (...args) => {
            const result = await publish(...args);
            const input = args[1];
            if (input.kind !== 'admit-contributor') return result;
            const open = await listOpenWorkerAttemptsOffMain(ctx.dataRoot);
            launches.push(open.find((one) => one.threadId === input.threadId)!.launchId!);
            if (outcome === 'unreadable') {
              vi.spyOn(volumes, 'readWorkerStorageBindingOffMain').mockRejectedValueOnce(
                new Error('Read unavailable')
              );
            }
            throw new ControlStoreWorkerError('unavailable', 'unknown');
          }
        );
        const { turnId } = await ctx.enqueueTurn('Lose the contributor reply');
        await expect.poll(() => launches.length, poll).toBe(1);
        if (outcome === 'committed') {
          const joined = await ctx.waitForStart(turnId);
          expect(joined.sandboxBindingRef).toBe(resident.sandboxBindingRef);
          expect(joined.launchId).toBe(launches[0]);
          joined.finish();
        } else {
          await expect
            .poll(async () => (await getTurnMetadata(ctx.scope, turnId)).error?.code, poll)
            .toBe('recovery_required');
          expect([...ctx.startedByTurn.keys()]).toEqual([resident.turnId]);
        }
        const member = await participant(ctx.dataRoot, turnId);
        expect(member?.launchId).toBe(launches[0]);
        await expectOriginalAttempt(ctx.dataRoot, member!);
        expect(ctx.createCalls).toHaveLength(1);
        resident.finish();
      } finally {
        vi.restoreAllMocks();
        await ctx.close();
      }
    },
    60_000
  );

  it.each(['absent', 'committed'])(
    'keeps both residents working when a join has no reply (%s)',
    async (outcome) => {
      const ctx = await setupCapacityAndPressureRunner({ slotCount: 2, shareOwnerSession: true });
      try {
        const resident = await ctx.waitForStart((await ctx.enqueueTurn('Resident')).turnId);
        const peer = await ctx.waitForStart((await ctx.enqueueTurn('Peer')).turnId);
        expect(peer.sandboxBindingRef).toBe(resident.sandboxBindingRef);
        const expire = preparationClock();
        const mutate = execution.mutateExecutionSandboxLifecycleOffMain;
        let participantId: string | undefined;
        vi.spyOn(execution, 'mutateExecutionSandboxLifecycleOffMain').mockImplementation(
          async (...args) => {
            const input = args[1];
            if (input.kind !== 'join-participant' || !input.sharing) return mutate(...args);
            participantId = input.participantId;
            if (outcome === 'committed') await mutate(...args);
            expire();
            throw new ControlStoreWorkerError('unavailable', 'unknown');
          }
        );
        const { turnId } = await ctx.enqueueTurn('Lose the join reply');
        await expect
          .poll(async () => (await getTurnMetadata(ctx.scope, turnId)).status, poll)
          .toBe('failed');
        expect(participantId).toBeDefined();
        const [sandbox] = await listOpenExecutionSandboxesOffMain(ctx.dataRoot);
        expect(sandbox?.drainState).toBe('accepting');
        expect(
          sandbox?.participants.find((row) => row.participantId === participantId)?.state
        ).toBe(outcome === 'committed' ? 'disposed' : undefined);
        expect(ctx.startedByTurn.has(turnId)).toBe(false);
        for (const worker of [resident, peer]) {
          expect(
            await ctx.runner.checkSharedSandboxParity({
              lineage: ctx.lineageByTurn.get(worker.turnId)!,
              sandboxBindingRef: worker.sandboxBindingRef,
              route: 'inference',
            })
          ).toEqual({ allowed: true });
        }
        peer.finish();
        resident.finish();
        for (const worker of [resident, peer]) {
          await expect
            .poll(async () => (await getTurnMetadata(ctx.scope, worker.turnId)).status, poll)
            .toBe('completed');
        }
      } finally {
        vi.restoreAllMocks();
        await ctx.close();
      }
    },
    60_000
  );

  it.each([
    ['refused', 'workspace_access_denied'],
    ['unavailable', 'operation_unavailable'],
    ['stopped', 'turn_interrupted'],
  ] as const)(
    'keeps the %s outcome when preparation expires during join disposal',
    async (reason, code) => {
      const ctx = await setupCapacityAndPressureRunner({ slotCount: 2, shareOwnerSession: true });
      try {
        const resident = await ctx.waitForStart((await ctx.enqueueTurn('Resident')).turnId);
        const expire = preparationClock();
        const mutate = execution.mutateExecutionSandboxLifecycleOffMain;
        const readAudience = history.getThreadAudience;
        let disposed = false;
        vi.spyOn(execution, 'mutateExecutionSandboxLifecycleOffMain').mockImplementation(
          async (...args) => {
            const input = args[1];
            if (input.kind === 'join-participant') {
              const result = await mutate(...args);
              if (reason === 'stopped') {
                await ctx.runner.turnExecution.stop({
                  workspaceId: input.workspaceId,
                  threadId: input.threadId,
                  turnId: input.turnId,
                });
              } else {
                vi.spyOn(history, 'getThreadAudience').mockImplementation(
                  async (scope, threadId) => {
                    if (threadId !== input.threadId) return readAudience(scope, threadId);
                    if (reason === 'unavailable') throw new Error('Authority unavailable');
                    return null;
                  }
                );
              }
              return result;
            }
            if (input.kind === 'dispose-participant') {
              expire();
              const result = await mutate(...args);
              disposed = true;
              return result;
            }
            return mutate(...args);
          }
        );
        const { turnId } = await ctx.enqueueTurn('Refuse before expiry');
        await expect
          .poll(async () => (await getTurnMetadata(ctx.scope, turnId)).status, poll)
          .toBe(reason === 'stopped' ? 'cancelled' : 'failed');
        expect(disposed).toBe(true);
        expect((await participant(ctx.dataRoot, turnId))?.state).toBe('disposed');
        expect(ctx.startedByTurn.has(turnId)).toBe(false);
        expect((await getTurnMetadata(ctx.scope, turnId)).error?.code).toBe(code);
        resident.finish();
      } finally {
        vi.restoreAllMocks();
        await ctx.close();
      }
    },
    60_000
  );
});

// A-FLT-95/96. Expire the original image timer while the selected storage's Host is offline.
it('ends the pinned Turn on its preparation deadline after inspection and never starts it on reconnect', async () => {
  let offline = false;
  const ctx = await setupCapacityAndPressureRunner({
    slotCount: 1,
    disconnected: () => offline,
    onAfterInspectImage: async ({ callIndex }) => {
      if (callIndex === 1) offline = true;
    },
  });
  try {
    const seedTurn = await ctx.enqueueTurn('Seed pinned storage');
    (await ctx.waitForStart(seedTurn.turnId)).finish('completed');
    const volumes = () => listWorkerStorageBindingsOffMain(ctx.dataRoot, seed.team.workspaceId);
    const poll = { timeout: 15_000, interval: 50 };
    await expect.poll(async () => (await volumes())[0]?.state, poll).toBe('idle');
    const [volume] = await volumes();
    const creates = ctx.createCalls.length;
    const expire = preparationClock();
    const { turnId } = await ctx.enqueueTurn('Lose Host after inspecting the pinned image', {
      storageChoice: {
        kind: 'selected',
        storageRef: volume!.storageRef,
        expectedRevision: volume!.revision,
        purpose: 'work',
      },
    });
    await expect
      .poll(() => ctx.runner.turnExecution.startWait(turnId)?.reason, poll)
      .toBe('no_host_connected');
    expire();
    const read = () => getTurnMetadata(ctx.scope, turnId);
    await expect.poll(async () => (await read())?.status, poll).toBe('failed');
    expect((await read())?.error?.code).toBe('worker_image_unavailable');
    offline = false;
    await ctx.syncAll();
    expect(await listOpenExecutionSandboxesOffMain(ctx.dataRoot)).toHaveLength(0);
    expect((await volumes())[0]).toMatchObject({
      storageRef: volume!.storageRef,
      revision: volume!.revision,
      state: 'idle',
    });
    expect(await read()).toMatchObject({
      status: 'failed',
      error: { code: 'worker_image_unavailable' },
    });
    expect(ctx.startedByTurn.has(turnId)).toBe(false);
    expect(ctx.createCalls).toHaveLength(creates);
  } finally {
    vi.restoreAllMocks();
    await ctx.close();
  }
}, 60_000);

// A-FLT-95/96. A successor session of the same Epoch cannot reuse the former observation.
it('repeats storage inspection under a fresh identity on the same Host after reconnect', async () => {
  const storage: { generation: number; requestId: string }[] = [];
  const images: { generation: number; deadline: number | undefined }[] = [];
  const held = Promise.withResolvers<void>();
  let expireOnReconnect = false;
  let reconnectedEpoch: string | undefined;
  const ctx = await setupCapacityAndPressureRunner({
    slotCount: 1,
    useRealInspectImage: true,
    onBeforeRunImage: async ({ operation, generation, request }) => {
      if (operation !== 'image.inspect') return;
      images.push({ generation, deadline: request.preparationDeadline?.deadlineMs });
      if (!expireOnReconnect || storage.length === 0) return;
      const signal = request.signal!;
      await Promise.race([
        held.promise,
        new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          else signal.addEventListener('abort', () => resolve(), { once: true });
        }),
      ]);
      signal.throwIfAborted();
    },
    onAfterInspectStorage: async ({ requestId, generation, reconnect }) => {
      storage.push({ requestId, generation });
      if (storage.length === 1) {
        reconnectedEpoch = await reconnect();
      }
    },
  });
  try {
    const seedTurn = await ctx.enqueueTurn('Create pinned storage before reconnect');
    (await ctx.waitForStart(seedTurn.turnId)).finish('completed');
    const volumes = () => listWorkerStorageBindingsOffMain(ctx.dataRoot, seed.team.workspaceId);
    const poll = { timeout: 15_000, interval: 50 };
    for (const expire of [false, true]) {
      await expect.poll(async () => (await volumes())[0]?.state, poll).toBe('idle');
      const [volume] = await volumes();
      storage.length = 0;
      images.length = 0;
      expireOnReconnect = expire;
      const endPreparation = expire ? preparationClock() : undefined;
      const next = await ctx.enqueueTurn('Recheck storage before publish', {
        storageChoice: {
          kind: 'selected',
          storageRef: volume!.storageRef,
          expectedRevision: volume!.revision,
          purpose: 'work',
        },
      });
      await expect.poll(() => storage.length, poll).toBeGreaterThan(0);
      const previous = storage[0]!;
      const successor = previous.generation + 1;
      await expect
        .poll(() => images.find((one) => one.generation === successor), poll)
        .toBeDefined();
      expect(reconnectedEpoch).toBe(ctx.physicalEpoch);
      const original = images.find((one) => one.generation === previous.generation);
      expect(original?.deadline).toEqual(expect.any(Number));
      expect(images.find((one) => one.generation === successor)?.deadline).toBe(original!.deadline);
      if (endPreparation) {
        endPreparation();
        await expect
          .poll(() => getTurnMetadata(ctx.scope, next.turnId), poll)
          .toMatchObject({
            status: 'failed',
            error: { code: 'worker_image_unavailable' },
          });
        expect(ctx.startedByTurn.has(next.turnId)).toBe(false);
        expect(storage.some((one) => one.generation === successor)).toBe(false);
      } else {
        const started = await ctx.waitForStart(next.turnId);
        started.finish('completed');
        await expect
          .poll(async () => (await getTurnMetadata(ctx.scope, next.turnId)).status, poll)
          .toBe('completed');
        const fresh = storage.find((one) => one.generation === successor);
        expect(fresh).toBeDefined();
        expect(fresh!.requestId).not.toBe(previous.requestId);
      }
    }
    expect(ctx.createCalls).toHaveLength(2);
  } finally {
    held.resolve();
    vi.restoreAllMocks();
    await ctx.close();
  }
}, 60_000);
