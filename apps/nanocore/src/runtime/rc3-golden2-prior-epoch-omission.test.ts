/// <reference lib="es2024.promise" />
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { connect as connectHttp2, createServer as createHttp2Server } from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getRequestListener } from '@hono/node-server';
import {
  type HostDesiredObject,
  type HostDesiredSet,
  HostDesiredSetSchema,
  HostObjectInventorySchema,
  type HostObjectStatus,
} from '@openkit/worker-protocol';
import { Hono } from 'hono';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import type { AuthVariables } from '../auth/middleware.js';
import {
  createNanoHostTransportSessionAuthority,
  readNanoHostPhysicalConnectionContext,
} from '../auth/nanohost-transport-session.js';
import {
  createInMemoryRuntimeConfigSnapshot,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import { ProviderRegistry } from '../providers/registry.js';
import { deadlineFromTimeoutMs } from '../storage/core-write-time.js';
import { transitionAdmittedNanoHostRuntimeTarget } from '../storage/nanohost-transport-owner.js';
import {
  currentAdmittedTestNanoHostStorage,
  openAdmittedTestNanoHost,
  readAdmittedBackendSession,
  readAdmittedNanoHostNamed,
} from '../test-support/admitted-nanohost.js';
import {
  createTestAgentSetup,
  createTestGatewayConfig,
} from '../test-support/agent-environment.js';
import {
  DEMO_THREAD_ID,
  DEMO_WORKSPACE_ID,
  seedDemoWorkspace,
} from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser, FIXTURE_LOCAL_USER_ID } from '../test-support/local-user.js';
import { testNanoHostReadiness } from '../test-support/nanohost-readiness.js';
import {
  admitTestNativeEnvironmentForRoot,
  recordTestNativeRuntimeTarget,
} from '../test-support/native-environment.js';
import {
  createNativeCommandTurn,
  createNativeTaskAdmissionFixture,
} from '../test-support/native-task-admission.js';
import { TEST_WORKER_RELEASE_IDENTITY } from '../test-support/release-identity.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import {
  postStockNanoHost,
  stockCreateReceipt,
  TEST_CREATE_RECEIPT_STORE_ID,
} from '../test-support/stock-nanohost-peer.js';
import { createTestCoreDb, createTestStore, disposeTestStore } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { requireSchedulerExecutionAttempt } from './execution-attempts.js';
import {
  readExecutionJournalInvocation,
  readExecutionJournalRoot,
} from './execution-step-journal.js';
import {
  createNanoHostSessionDispatch,
  registerNanoHostSessionEffectRoutes,
} from './nanohost-session-dispatch.js';

const EXCHANGE_PATH = '/api/nanohost/transport/objects/exchange';
const SUCCESSOR_EPOCH = 'hepoch_01950000-0000-7000-8000-000000000002';

interface TrackedSandbox {
  readonly incarnationId: string;
  readonly sandboxId: string;
  readonly createRequestId: string;
  readonly sandboxBindingRef: string;
  readonly sandboxIntegrationBindingRef: string;
  readonly originPhysicalEpoch: string;
  readonly storage: Extract<HostDesiredObject, { kind: 'sandbox' }>['spec']['storage'];
  readonly outcomeDigest: string;
  phase: 'attempting' | 'running' | 'releasing' | 'absent';
}

interface RecordedSync {
  readonly seq: number;
  readonly status: number;
  readonly body: string;
  readonly desired: HostDesiredSet | null;
}

function stockImageResult(spec: Extract<HostDesiredObject, { kind: 'image' }>['spec']) {
  if (spec.operation === 'acquire') {
    return { digest: spec.imageReference };
  }
  if (spec.operation === 'inspect') {
    return {
      releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
      digest: spec.imageDigest,
      environmentDefaults: {
        defaultsDigest: `sha256:${createHash('sha256').update('{}').digest('hex')}`,
        values: {},
      },
      platform: { architecture: 'amd64', os: 'linux' },
      storageLayout: {
        family: 'openkit-worker',
        gid: 1000,
        uid: 1000,
        version: '1',
        workingDirectory: '/tmp/openkit-bootstrap',
        targets: ['/openkit/threads', '/sandbox', '/workspace'].map((target) => ({ target })),
      },
    };
  }
  throw new Error(`Unexpected image operation in GOLDEN2 harness: ${spec.operation}`);
}

function sandboxObjects(desired: HostDesiredSet | null) {
  return (desired?.objects ?? []).filter(
    (item): item is Extract<HostDesiredObject, { kind: 'sandbox' }> => item.kind === 'sandbox'
  );
}

async function createGolden2Harness() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-rc3-golden2-'));
  const coreDb = createTestCoreDb(dataRoot);
  const store = createTestStore({ dataRoot });
  const userId = ensureLocalUser(coreDb);
  const actor = { kind: 'user', id: userId } as const;
  await seedDemoWorkspace(store, FIXTURE_LOCAL_USER_ID, []);
  recordWorkspaceOwnerMembership({
    coreDb,
    ownerUserId: FIXTURE_LOCAL_USER_ID,
    workspaceId: DEMO_WORKSPACE_ID,
  });
  const setup = createTestAgentSetup({ requiredCapabilities: [] });
  await openAdmittedTestNanoHost(coreDb);
  await admitTestNativeEnvironmentForRoot(coreDb, setup.manifest);
  const initialTarget = await recordTestNativeRuntimeTarget(coreDb, 'target_local', {
    identityId: 'target_local',
  });
  if (!initialTarget.physicalEpoch) {
    throw new Error('GOLDEN2 harness requires an admitted initial physicalEpoch.');
  }

  const authority = createNanoHostTransportSessionAuthority();
  let dispatch!: ReturnType<typeof createNanoHostSessionDispatch>;
  let h2Client!: ReturnType<typeof connectHttp2>;
  let currentPhysical: object | null = null;
  let connectionId = '';
  const targetId = initialTarget.targetId;
  const deploymentId = initialTarget.deploymentId;
  const identityId = initialTarget.identityId;
  const initialEpoch = initialTarget.physicalEpoch;
  let physicalEpoch = initialEpoch;
  let connectionGeneration = initialTarget.connectionGeneration;
  let receiptStoreId = TEST_CREATE_RECEIPT_STORE_ID;
  let explicitNowMs = Date.parse('2026-12-16T06:00:00.000Z');
  const advanceClockIso = (deltaMs: number): string => {
    explicitNowMs += deltaMs;
    return new Date(explicitNowMs).toISOString();
  };

  const configuration = createInMemoryRuntimeConfigSnapshot({
    ...loadRuntimeConfig(dataRoot),
    dataRoot,
    agentManifests: [setup.manifest],
    gatewayConfig: createTestGatewayConfig(),
    providerRegistry: new ProviderRegistry([
      {
        id: 'agent-openrouter',
        displayName: 'RC3 GOLDEN2 fixture',
        kind: 'local',
        models: ['openai/gpt-5.2'],
      },
    ]),
  });

  const readDesiredViaOwner = async (objectId: string) => {
    const storage = currentAdmittedTestNanoHostStorage(coreDb);
    if (!storage?.v2) throw new Error('Missing admitted v2 storage reader.');
    const observed = await storage.v2.readCoreSnapshot(
      'nanohost.desired-object',
      { targetId, objectKey: objectId },
      deadlineFromTimeoutMs(10_000)
    );
    if (observed.state === 'proved-absent') return null;
    if (observed.state === 'value') return observed.value;
    throw new Error(`Desired object snapshot unavailable (${observed.state}).`);
  };

  const readAllocation = (createRequestId: string, incarnationId: string) => {
    const execution = {
      owner: { kind: 'server' as const },
      executionId: `sandbox-allocation:${createRequestId}`,
    };
    const root = readExecutionJournalRoot(coreDb, execution);
    const step = readExecutionJournalInvocation(coreDb, {
      execution,
      stepId: `admit:${incarnationId}`,
    });
    return { root, step };
  };

  let seq = 0;
  let appliedRevision = 0;
  let lastDesired: HostDesiredSet | null = null;
  const syncHistory: RecordedSync[] = [];
  const sandboxes = new Map<string, TrackedSandbox>();
  const retainedHostStatuses = new Map<string, HostObjectStatus>();
  const startedSandboxes: TrackedSandbox[] = [];
  const startPollSyncs = new Map<string, RecordedSync>();
  let storageInspectCount = 0;

  const statusForSandbox = (entry: TrackedSandbox): HostObjectStatus => {
    if (entry.phase === 'attempting') {
      return {
        id: entry.incarnationId,
        kind: 'sandbox',
        phase: 'attempting',
        attempt: 1,
        step: 'bridge_open',
        startedAtMs: 1_000,
        deadlineMs: 60_000,
        facts: {
          state: 'created',
          outcomeDigest: entry.outcomeDigest,
          bridgeOpen: false,
          receiptPhysicalEpoch: entry.originPhysicalEpoch,
        },
      };
    }
    if (entry.phase === 'running') {
      return {
        id: entry.incarnationId,
        kind: 'sandbox',
        phase: 'running',
        attempt: 1,
        facts: {
          state: 'created',
          outcomeDigest: entry.outcomeDigest,
          bridgeOpen: true,
          receiptPhysicalEpoch: entry.originPhysicalEpoch,
        },
      };
    }
    return {
      id: entry.incarnationId,
      kind: 'sandbox',
      phase: 'releasing',
      attempt: 1,
      step: 'bridge.close',
      startedAtMs: 2_000,
      deadlineMs: 60_000,
    };
  };

  const buildInventoryObjects = (
    overrides: readonly HostObjectStatus[],
    omitIds: ReadonlySet<string>
  ): HostObjectStatus[] => {
    const byId = new Map<string, HostObjectStatus>();
    for (const desiredObj of lastDesired?.objects ?? []) {
      if (desiredObj.want === 'forget' || omitIds.has(desiredObj.id)) continue;
      const retained = retainedHostStatuses.get(desiredObj.id);
      if (retained) {
        byId.set(desiredObj.id, retained);
        continue;
      }
      if (desiredObj.kind === 'sandbox') {
        const tracked = sandboxes.get(desiredObj.id);
        if (tracked && tracked.phase !== 'absent') {
          byId.set(desiredObj.id, statusForSandbox(tracked));
          continue;
        }
      }
      byId.set(desiredObj.id, {
        id: desiredObj.id,
        kind: desiredObj.kind,
        phase: 'queued',
        waitsFor: [],
      });
    }
    for (const override of overrides) {
      byId.set(override.id, override);
    }
    return [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  };

  const postSync = async (
    overrides: readonly HostObjectStatus[] = [],
    options: {
      readonly omitIds?: readonly string[];
      readonly explicitObjects?: readonly HostObjectStatus[];
    } = {}
  ): Promise<RecordedSync> => {
    seq += 1;
    const objects =
      options.explicitObjects !== undefined
        ? [...options.explicitObjects]
        : buildInventoryObjects(overrides, new Set(options.omitIds ?? []));
    const reply = await postStockNanoHost(
      h2Client,
      EXCHANGE_PATH,
      HostObjectInventorySchema.parse({
        schemaVersion: 1,
        session: {
          physicalEpoch,
          connectionGeneration,
          receiptStoreId,
        },
        seq,
        appliedRevision,
        health: { status: 'healthy', ownerReviewLagMs: 0 },
        objects,
      })
    );
    const desired =
      reply.status === 200 ? HostDesiredSetSchema.parse(JSON.parse(reply.body)) : null;
    if (desired) {
      lastDesired = desired;
      appliedRevision = desired.revision;
    }
    const recorded: RecordedSync = { seq, status: reply.status, body: reply.body, desired };
    syncHistory.push(recorded);
    return recorded;
  };

  let outsideRef:
    | {
        bindings: Map<string, Map<string, { state: string }>>;
        integrationBindingRef: string | undefined;
      }
    | undefined;

  const native = await createNativeTaskAdmissionFixture(coreDb, store, {
    readRuntimeConfig: () => configuration,
    shareDesiredLifecycle: true,
    readIdlePeer: () => ({ dispatch, client: h2Client, connectionId }),
    wrapObjectExchange: (base) => ({
      ...base,
      admitImageObject: (request) => dispatch.objectExchange.admitImageObject(request),
      readImageObjectStatus: (objectId, explicitTargetId) =>
        dispatch.objectExchange.readImageObjectStatus(objectId, explicitTargetId),
      withdrawImageObject: (objectId, explicitTargetId) =>
        dispatch.objectExchange.withdrawImageObject(objectId, explicitTargetId),
      waitForImageObject: (request) => dispatch.objectExchange.waitForImageObject(request),
      recoverImageObject: (request) => dispatch.objectExchange.recoverImageObject(request),
      admitSandboxObject: (request) => dispatch.objectExchange.admitSandboxObject(request),
      readSandboxObjectStatus: (incarnationId, explicitTargetId) =>
        dispatch.objectExchange.readSandboxObjectStatus(incarnationId, explicitTargetId),
      withdrawSandboxObject: (request) => dispatch.objectExchange.withdrawSandboxObject(request),
      recoverSandboxObject: (request) => dispatch.objectExchange.recoverSandboxObject(request),
      readDesiredObject: (explicitTargetId, objectId) =>
        dispatch.objectExchange.readDesiredObject(explicitTargetId, objectId),
      readDesiredSet: (explicitTargetId) =>
        dispatch.objectExchange.readDesiredSet(explicitTargetId),
      readHostCensus: (explicitTargetId, signal) =>
        dispatch.objectExchange.readHostCensus(explicitTargetId, signal),
      waitForObjectStatus: (explicitTargetId, objectId, predicate, signal) =>
        dispatch.objectExchange.waitForObjectStatus(explicitTargetId, objectId, predicate, signal),
      runTransferObject: (request) => base.runTransferObject(request),
      async runStorageObject(request) {
        const running = dispatch.objectExchange.runStorageObject(request);
        void running.catch(() => undefined);
        let entry: Extract<HostDesiredObject, { kind: 'storage' }> | undefined;
        await vi.waitFor(async () => {
          const synced = await postSync();
          if (synced.status !== 200 || !synced.desired) {
            throw new Error(`Storage poll Sync failed (${synced.status}): ${synced.body}`);
          }
          entry = synced.desired.objects.find(
            (item): item is Extract<HostDesiredObject, { kind: 'storage' }> =>
              item.kind === 'storage' && item.id === request.objectId && item.want === 'run'
          );
          if (!entry) throw new Error(`Storage object ${request.objectId} not yet desired.`);
        });
        const bindings = await readAdmittedNanoHostNamed(
          coreDb,
          'nanohost.worker-storage-binding',
          {
            workspaceId: DEMO_WORKSPACE_ID,
          }
        );
        const binding = bindings.find((item) => item.storageRef === entry!.spec.storageRef);
        if (!binding) {
          throw new Error(`Missing Worker storage binding ${entry!.spec.storageRef}.`);
        }
        storageInspectCount += 1;
        const settled = await postSync([
          {
            id: request.objectId,
            kind: 'storage',
            phase: 'succeeded',
            attempt: 1,
            result: {
              storageRef: binding.storageRef,
              state: 'available',
              attachment: null,
              scopeDigest: binding.scopeDigest,
              layoutDigest: binding.layoutDigest,
              targets: binding.targets.map((t) => ({
                target: t.target,
                volumeRef: t.volumeRef,
                initialized: true,
              })),
              capacity: {
                availableBytes: 1_000_000_000,
                totalBytes: 2_000_000_000,
              },
            },
          },
        ]);
        expect(settled.status, settled.body).toBe(200);
        const forgetAck = await postSync();
        expect(forgetAck.status, forgetAck.body).toBe(200);
        return await running;
      },
      async runImageObject(request) {
        const running = dispatch.objectExchange.runImageObject(request);
        void running.catch(() => undefined);
        let entry: Extract<HostDesiredObject, { kind: 'image' }> | undefined;
        await vi.waitFor(async () => {
          const synced = await postSync();
          if (synced.status !== 200 || !synced.desired) {
            throw new Error(`Image poll Sync failed (${synced.status}): ${synced.body}`);
          }
          entry = synced.desired.objects.find(
            (item): item is Extract<HostDesiredObject, { kind: 'image' }> =>
              item.kind === 'image' && item.id === request.objectId && item.want === 'run'
          );
          if (!entry) throw new Error(`Image object ${request.objectId} not yet desired.`);
        });
        const settled = await postSync([
          {
            id: request.objectId,
            kind: 'image',
            phase: 'succeeded',
            attempt: 1,
            result: stockImageResult(entry!.spec),
          },
        ]);
        expect(settled.status, settled.body).toBe(200);
        const forgetAck = await postSync();
        expect(forgetAck.status, forgetAck.body).toBe(200);
        return await running;
      },
      async startSandboxObject(request) {
        const starting = dispatch.objectExchange.startSandboxObject(request);
        void starting.catch(() => undefined);
        let desiredEntry: Extract<HostDesiredObject, { kind: 'sandbox' }> | undefined;
        let pollSync: RecordedSync | undefined;
        await vi.waitFor(async () => {
          const synced = await postSync();
          if (synced.status !== 200 || !synced.desired) {
            throw new Error(`Sandbox poll Sync failed (${synced.status}): ${synced.body}`);
          }
          desiredEntry = synced.desired.objects.find(
            (item): item is Extract<HostDesiredObject, { kind: 'sandbox' }> =>
              item.kind === 'sandbox' &&
              item.id === request.spec.incarnationId &&
              item.want === 'run'
          );
          if (!desiredEntry) {
            throw new Error(`Sandbox ${request.spec.incarnationId} not yet desired Run.`);
          }
          pollSync = synced;
        });
        startPollSyncs.set(request.spec.incarnationId, pollSync!);
        const receipt = stockCreateReceipt(
          { sandboxId: desiredEntry!.spec.sandboxId, storage: desiredEntry!.spec.storage },
          physicalEpoch
        );
        const tracked: TrackedSandbox = {
          incarnationId: desiredEntry!.spec.incarnationId,
          sandboxId: desiredEntry!.spec.sandboxId,
          createRequestId: desiredEntry!.spec.createRequestId,
          sandboxBindingRef: desiredEntry!.spec.sandboxBindingRef,
          sandboxIntegrationBindingRef: desiredEntry!.spec.sandboxIntegrationBindingRef,
          originPhysicalEpoch: desiredEntry!.spec.originPhysicalEpoch,
          storage: desiredEntry!.spec.storage,
          outcomeDigest: receipt.disposition.outcomeDigest,
          phase: 'attempting',
        };
        sandboxes.set(tracked.incarnationId, tracked);
        startedSandboxes.push(tracked);
        const attempting = await postSync([statusForSandbox(tracked)]);
        expect(attempting.status, attempting.body).toBe(200);
        return await starting;
      },
      async awaitSandboxBridgeOpen(request) {
        const tracked = sandboxes.get(request.incarnationId);
        if (!tracked) {
          throw new Error(`Missing modeled Sandbox ${request.incarnationId} for bridge.open.`);
        }
        const opening = dispatch.objectExchange.awaitSandboxBridgeOpen(request);
        void opening.catch(() => undefined);
        tracked.phase = 'running';
        const runningSync = await postSync([statusForSandbox(tracked)]);
        expect(runningSync.status, runningSync.body).toBe(200);
        const result = await opening;
        if (result.accepted === true && result.state === 'open' && outsideRef) {
          outsideRef.integrationBindingRef = tracked.sandboxIntegrationBindingRef;
        }
        return result;
      },
      async closeSandboxBridge(request) {
        const tracked = sandboxes.get(request.incarnationId);
        if (!tracked) {
          throw new Error(`Missing modeled Sandbox ${request.incarnationId} for bridge.close.`);
        }
        const closing = dispatch.objectExchange.closeSandboxBridge(request);
        void closing.catch(() => undefined);
        await vi.waitFor(async () => {
          const row = await readDesiredViaOwner(request.incarnationId);
          if (row?.want !== 'absent') {
            throw new Error(`Sandbox ${request.incarnationId} has not transitioned to absent.`);
          }
        });
        const poll = await postSync();
        expect(poll.status, poll.body).toBe(200);
        tracked.phase = 'releasing';
        const releasing = await postSync([statusForSandbox(tracked)]);
        expect(releasing.status, releasing.body).toBe(200);
        return await closing;
      },
    }),
  });
  outsideRef = native.outside;

  const admittedStorage = currentAdmittedTestNanoHostStorage(coreDb);
  if (!admittedStorage) {
    throw new Error('Missing admitted NanoHost storage after fixture initialization.');
  }
  const barrier = admittedStorage.v2?.publicationBarrier ?? admittedStorage.publicationBarrier;
  if (barrier && authority.bindPublicationBarrier) {
    authority.bindPublicationBarrier(barrier);
  }
  dispatch = createNanoHostSessionDispatch({
    coreDb,
    nativeStorage: { state: 'ready', value: admittedStorage },
    sessionAuthority: authority,
  });

  const h2App = new Hono<{ Variables: AuthVariables }>();
  registerNanoHostSessionEffectRoutes({ app: h2App, dispatch });
  const listener = getRequestListener(h2App.fetch);
  let pendingConnection: PromiseWithResolvers<object> | null = null;
  const server = createHttp2Server((request, response) => {
    if (request.url !== '/') {
      void listener(request, response);
      return;
    }
    const physical = readNanoHostPhysicalConnectionContext(request);
    if (!physical) {
      pendingConnection?.reject(new Error('Missing H2 physical connection context.'));
    } else {
      pendingConnection?.resolve(physical);
    }
    response.writeHead(204).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('GOLDEN2 H2 server has no listening address.');
  }
  const endpoint = `http://127.0.0.1:${address.port}`;
  const allClients: ReturnType<typeof connectHttp2>[] = [];

  const connectAndReady = async (nextEpoch: string, generation: number, hostSequence: number) => {
    pendingConnection = Promise.withResolvers<object>();
    const client = connectHttp2(endpoint);
    allClients.push(client);
    const handshake = client.request({ ':method': 'POST', ':path': '/' });
    const handshakeEnded = once(handshake, 'end');
    handshake.resume();
    handshake.end();
    const physical = await pendingConnection.promise;
    await handshakeEnded;
    pendingConnection = null;

    authority.admit({
      identityId,
      connectionGeneration: generation,
      physicalConnection: physical,
    });
    const authenticatedConnectionId = authority.connectionId?.(physical);
    if (!authenticatedConnectionId) {
      throw new Error('GOLDEN2 session authority did not assign a connectionId.');
    }
    h2Client = client;
    currentPhysical = physical;
    connectionId = authenticatedConnectionId;

    await dispatch.readiness!(
      physical,
      Buffer.from(
        JSON.stringify({
          ...testNanoHostReadiness(nextEpoch, hostSequence, TEST_CREATE_RECEIPT_STORE_ID),
          freshEmpty: true,
          predecessorFenced: true,
        })
      ),
      {
        coreDb,
        targetId,
        deploymentId,
        identityId,
        nativeStorage: admittedStorage,
      }
    );

    const liveTarget = await readAdmittedNanoHostNamed(coreDb, 'nanohost.runtime-target', {
      targetId,
    });
    if (!liveTarget?.ready || !liveTarget.physicalEpoch || !liveTarget.receiptStoreId) {
      throw new Error('GOLDEN2 target did not become Ready.');
    }
    physicalEpoch = liveTarget.physicalEpoch;
    connectionGeneration = liveTarget.connectionGeneration;
    receiptStoreId = liveTarget.receiptStoreId;
    return liveTarget;
  };

  await connectAndReady(
    initialEpoch,
    initialTarget.connectionGeneration,
    initialTarget.connectionGeneration + 1
  );

  const transitionToSuccessorEpoch = async (nextEpoch: string) => {
    const previousEpoch = physicalEpoch;
    if (currentPhysical) {
      authority.closePhysicalConnection(currentPhysical);
      currentPhysical = null;
    }
    h2Client.destroy();
    const expired = await transitionAdmittedNanoHostRuntimeTarget(admittedStorage, {
      kind: 'lease-expired',
      targetId,
      expectedPhysicalEpoch: previousEpoch,
      observedAt: advanceClockIso(65_000),
    });
    expect(expired).toMatchObject({
      state: 'ready',
      value: { targetId, ready: false, physicalEpoch: null },
    });

    const allocated = await transitionAdmittedNanoHostRuntimeTarget(admittedStorage, {
      kind: 'allocate',
      targetId,
      identityId,
      deploymentId,
      observedAt: advanceClockIso(1_000),
    });
    if (allocated.state !== 'ready' || !allocated.value) {
      throw new Error(`Failed to allocate successor Host generation (${allocated.state}).`);
    }
    const nextGeneration = allocated.value.connectionGeneration;

    // Successor Host starts fresh empty (no in-memory objects or local Harness bindings).
    seq = 0;
    appliedRevision = 0;
    lastDesired = null;
    sandboxes.clear();
    retainedHostStatuses.clear();
    if (outsideRef) {
      outsideRef.integrationBindingRef = undefined;
      for (const harnessBindings of outsideRef.bindings.values()) {
        for (const binding of harnessBindings.values()) binding.state = 'closed';
      }
    }

    const liveTarget = await connectAndReady(nextEpoch, nextGeneration, 1);
    expect(liveTarget).toMatchObject({
      targetId,
      ready: true,
      freshEmpty: true,
      predecessorFenced: true,
      physicalEpoch: nextEpoch,
      connectionGeneration: nextGeneration,
    });
    return liveTarget;
  };

  onTestFinished(async () => {
    await native.restore();
    await authority.closeAllPhysicalConnections();
    for (const client of allClients) client.destroy();
    if (server.listening) {
      server.close();
      await once(server, 'close');
    }
    await disposeTestStore(dataRoot, coreDb);
  });

  const publishTurn = async (label: string) => {
    const text = `RC3 GOLDEN2 ${label} Turn.`;
    const requestId = testEntityId('tu', `rc3-golden2-${label}`).slice(3);
    const { turn } = await createNativeCommandTurn(
      store,
      { requestId, agentId: setup.manifest.id },
      DEMO_WORKSPACE_ID,
      DEMO_THREAD_ID,
      text,
      actor,
      undefined,
      { status: 'pending', executorKind: 'worker' }
    );
    const entry = await createTestQueueEntry(coreDb, {
      backendId: 'nanohost',
      requestId,
      queueEntryId: `rc3-golden2-${label}`,
      requestedAgentId: setup.manifest.id,
      workspaceId: DEMO_WORKSPACE_ID,
      threadId: DEMO_THREAD_ID,
      turnId: turn.id,
      text,
      triggerActor: actor,
    });
    return {
      turn,
      entry,
      attemptId: testEntityId('attempt', `rc3-golden2-${label}`),
      launchId: testEntityId('launch', `rc3-golden2-${label}`),
    };
  };

  const readFenceForInitialEpoch = () =>
    readAdmittedNanoHostNamed(coreDb, 'nanohost.physical-epoch-fence', [
      {
        deploymentId,
        runtimeTargetId: targetId,
        physicalEpoch: initialEpoch,
        minimumGeneration: 1,
      },
      null,
    ]);

  return {
    coreDb,
    store,
    native,
    dispatch,
    targetId,
    deploymentId,
    initialEpoch,
    syncHistory,
    startedSandboxes,
    startPollSyncs,
    getStorageInspectCount: () => storageInspectCount,
    publishTurn,
    postSync,
    transitionToSuccessorEpoch,
    readDesiredViaOwner,
    readAllocation,
    readFenceForInitialEpoch,
    setRetainedHostStatus: (status: HostObjectStatus) => {
      retainedHostStatuses.set(status.id, status);
    },
  };
}

// Owner: docs/core/nanohost-object-contract.json (T06, T26 desired_omitted), docs/core/fault-tolerance.md (Suspicion And Return / Release By Proof), Golden run 49730136017 (RC3-GOLDEN2).
describe('RC3 GOLDEN2 prior-Epoch Sandbox omission after qualified disposal', () => {
  it('GOLDEN2 (T26 / prior-Epoch omission): after qualified prior-Epoch disposal, the replacement Sync omits the old Sandbox, advertises only the replacement on that storage, and retains all prior receipts', async () => {
    const harness = await createGolden2Harness();

    // Turn 1 on Epoch 1: Sandbox S1 reaches Running and remains an idle resident on vol:<storageRef>.
    const first = await harness.publishTurn('turn1-epoch1');
    const firstAdmitted = await harness.native.admitTurn(first.entry, {
      attemptId: first.attemptId,
      launchId: first.launchId,
      candidateLaunchId: first.launchId,
    });
    await firstAdmitted.complete();

    const firstSandbox = harness.startedSandboxes[0];
    expect(firstSandbox).toBeDefined();
    expect(firstSandbox!.originPhysicalEpoch).toBe(harness.initialEpoch);
    expect(harness.store.getTurn(DEMO_WORKSPACE_ID, DEMO_THREAD_ID, first.turn.id).status).toBe(
      'completed'
    );
    const firstDesiredBeforeRestart = await harness.readDesiredViaOwner(
      firstSandbox!.incarnationId
    );
    expect(firstDesiredBeforeRestart).toMatchObject({
      objectId: firstSandbox!.incarnationId,
      want: 'run',
      originEpochId: harness.initialEpoch,
      forgottenAt: null,
    });

    // Host stop + successor Host start on Epoch 2 (freshEmpty + predecessorFenced).
    await harness.transitionToSuccessorEpoch(SUCCESSOR_EPOCH);
    const fenceBeforeDisposal = await harness.readFenceForInitialEpoch();
    expect(fenceBeforeDisposal).toEqual({
      coveredGeneration: 1,
      fencedByEpoch: SUCCESSOR_EPOCH,
      receipt: { receiptDigest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/) },
    });

    // Golden repro Sync sequence on Epoch 2:
    // (a) Initial Sync returns old Run (originPhysicalEpoch = Epoch 1).
    const e2Sync1 = await harness.postSync([], { explicitObjects: [] });
    expect(e2Sync1.status, e2Sync1.body).toBe(200);
    expect(sandboxObjects(e2Sync1.desired)).toMatchObject([
      {
        id: firstSandbox!.incarnationId,
        kind: 'sandbox',
        want: 'run',
        spec: { originPhysicalEpoch: harness.initialEpoch },
      },
    ]);

    // (b) Successor Host reports failed prior_epoch_receipt -> Core withdraws old Run to Absent.
    const failedPriorEpoch: HostObjectStatus = {
      id: firstSandbox!.incarnationId,
      kind: 'sandbox',
      phase: 'failed',
      attempt: 1,
      cause: 'prior_epoch_receipt',
      residue: 'none',
    };
    harness.setRetainedHostStatus(failedPriorEpoch);
    const e2Sync2 = await harness.postSync([failedPriorEpoch]);
    expect(e2Sync2.status, e2Sync2.body).toBe(200);
    expect(sandboxObjects(e2Sync2.desired)).toMatchObject([
      {
        id: firstSandbox!.incarnationId,
        kind: 'sandbox',
        want: 'absent',
      },
    ]);

    // (c) Successor Host reports unknown sandbox_stop_epoch_mismatch -> still advertised before disposal.
    const unknownEpochMismatch: HostObjectStatus = {
      id: firstSandbox!.incarnationId,
      kind: 'sandbox',
      phase: 'unknown',
      attempt: 2,
      what: 'sandbox_stop_epoch_mismatch',
      inspection: 'epoch_replacement_required',
    };
    harness.setRetainedHostStatus(unknownEpochMismatch);
    const e2Sync3 = await harness.postSync([unknownEpochMismatch]);
    expect(e2Sync3.status, e2Sync3.body).toBe(200);
    expect(sandboxObjects(e2Sync3.desired)).toMatchObject([
      {
        id: firstSandbox!.incarnationId,
        kind: 'sandbox',
        want: 'absent',
      },
    ]);

    // Turn 2 on the same Workspace triggers requireReleasedPriorEpochWriter + qualified disposeIdleMembers
    // and admits the replacement Sandbox S2 on the same storageRef.
    const second = await harness.publishTurn('turn2-epoch2');
    const secondAdmitted = await harness.native.admitTurn(second.entry, {
      attemptId: second.attemptId,
      launchId: second.launchId,
      candidateLaunchId: second.launchId,
    });
    await secondAdmitted.complete();

    const secondSandbox = harness.startedSandboxes[1];
    expect(secondSandbox).toBeDefined();
    expect(secondSandbox!.incarnationId).not.toBe(firstSandbox!.incarnationId);
    expect(secondSandbox!.originPhysicalEpoch).toBe(SUCCESSOR_EPOCH);
    expect(secondSandbox!.storage.storageRef).toBe(firstSandbox!.storage.storageRef);
    expect(harness.getStorageInspectCount()).toBeGreaterThanOrEqual(1);

    // (1) Deciding assertion — T26: after qualified disposal proof, the replacement Sync omits
    // the old prior-Epoch Sandbox and advertises only the replacement on that storage.
    const replacementSync = harness.startPollSyncs.get(secondSandbox!.incarnationId);
    expect(replacementSync).toBeDefined();
    expect(replacementSync!.status).toBe(200);
    const replacementSandboxes = sandboxObjects(replacementSync!.desired);
    expect(replacementSandboxes.map((item) => item.id)).toEqual([secondSandbox!.incarnationId]);
    expect(replacementSandboxes[0]).toMatchObject({
      id: secondSandbox!.incarnationId,
      kind: 'sandbox',
      want: 'run',
      spec: {
        originPhysicalEpoch: SUCCESSOR_EPOCH,
        storage: { storageRef: firstSandbox!.storage.storageRef },
      },
    });

    // Follow-up steady Sync on Epoch 2 continues to omit the disposed prior-Epoch Sandbox.
    const steadySync = await harness.postSync();
    expect(steadySync.status, steadySync.body).toBe(200);
    expect(sandboxObjects(steadySync.desired).map((item) => item.id)).toEqual([
      secondSandbox!.incarnationId,
    ]);

    // (2) Retained receipts: no durable proof for the disposed prior-Epoch Sandbox is lost.
    const firstAttempt = requireSchedulerExecutionAttempt(harness.coreDb, first.attemptId);
    expect(firstAttempt.phase).toBe('closed');
    expect(firstAttempt.bindingRef).toBe(firstSandbox!.sandboxBindingRef);

    const firstAllocation = harness.readAllocation(
      firstSandbox!.createRequestId,
      firstSandbox!.incarnationId
    );
    expect(firstAllocation.root.phase).toBe('closed');
    expect(firstAllocation.root.openSteps).toEqual([]);
    expect(firstAllocation.step.state).toBe('completed');

    const fenceAfterDisposal = await harness.readFenceForInitialEpoch();
    expect(fenceAfterDisposal).toEqual(fenceBeforeDisposal);

    const firstSession = await readAdmittedBackendSession(harness.coreDb, first.attemptId);
    expect(firstSession).not.toBeNull();
    expect(firstSession!.originPhysicalEpoch).toBe(harness.initialEpoch);
    expect(firstSession!.sandboxBindingRef).toBe(firstSandbox!.sandboxBindingRef);

    const secondTurn = harness.store.getTurn(DEMO_WORKSPACE_ID, DEMO_THREAD_ID, second.turn.id);
    expect(secondTurn.status).toBe('completed');
    expect(secondTurn.error).toBeNull();
  });

  it('GOLDEN2 negative control (T26 guard — unproved prior-Epoch): without qualified disposal proof, a prior-Epoch Sandbox in unknown sandbox_stop_epoch_mismatch stays advertised', async () => {
    const harness = await createGolden2Harness();

    const first = await harness.publishTurn('unproved-turn1');
    const firstAdmitted = await harness.native.admitTurn(first.entry, {
      attemptId: first.attemptId,
      launchId: first.launchId,
      candidateLaunchId: first.launchId,
    });
    await firstAdmitted.complete();

    const firstSandbox = harness.startedSandboxes[0];
    expect(firstSandbox).toBeDefined();

    await harness.transitionToSuccessorEpoch(SUCCESSOR_EPOCH);

    const sync1 = await harness.postSync([], { explicitObjects: [] });
    expect(sync1.status, sync1.body).toBe(200);
    expect(sandboxObjects(sync1.desired).map((item) => item.id)).toEqual([
      firstSandbox!.incarnationId,
    ]);

    const failedPriorEpoch: HostObjectStatus = {
      id: firstSandbox!.incarnationId,
      kind: 'sandbox',
      phase: 'failed',
      attempt: 1,
      cause: 'prior_epoch_receipt',
      residue: 'none',
    };
    harness.setRetainedHostStatus(failedPriorEpoch);
    const sync2 = await harness.postSync([failedPriorEpoch]);
    expect(sync2.status, sync2.body).toBe(200);
    expect(sandboxObjects(sync2.desired)).toMatchObject([
      { id: firstSandbox!.incarnationId, kind: 'sandbox', want: 'absent' },
    ]);

    const unknownEpochMismatch: HostObjectStatus = {
      id: firstSandbox!.incarnationId,
      kind: 'sandbox',
      phase: 'unknown',
      attempt: 2,
      what: 'sandbox_stop_epoch_mismatch',
      inspection: 'epoch_replacement_required',
    };
    harness.setRetainedHostStatus(unknownEpochMismatch);
    const sync3 = await harness.postSync([unknownEpochMismatch]);
    expect(sync3.status, sync3.body).toBe(200);
    expect(sandboxObjects(sync3.desired)).toMatchObject([
      { id: firstSandbox!.incarnationId, kind: 'sandbox', want: 'absent' },
    ]);

    // No qualified disposal has run: a repeat unknown Sync must keep S1 advertised, and an unproved Host omission is refused.
    const sync4 = await harness.postSync([unknownEpochMismatch]);
    expect(sync4.status, sync4.body).toBe(200);
    expect(sandboxObjects(sync4.desired)).toMatchObject([
      { id: firstSandbox!.incarnationId, kind: 'sandbox', want: 'absent' },
    ]);

    const syncOmittedUnproved = await harness.postSync([], {
      omitIds: [firstSandbox!.incarnationId],
    });
    expect(syncOmittedUnproved.status).toBe(409);
    expect(JSON.parse(syncOmittedUnproved.body)).toMatchObject({
      code: 'nanohost_object_protocol_fault',
    });
  });

  it('GOLDEN2 negative control (T06 / T26 guard — same-Epoch): a same-Epoch Sandbox in unknown release state without exact_stop proof stays advertised', async () => {
    const harness = await createGolden2Harness();

    const first = await harness.publishTurn('same-epoch-turn1');
    const firstAdmitted = await harness.native.admitTurn(first.entry, {
      attemptId: first.attemptId,
      launchId: first.launchId,
      candidateLaunchId: first.launchId,
    });
    await firstAdmitted.complete();

    const firstSandbox = harness.startedSandboxes[0];
    expect(firstSandbox).toBeDefined();

    // Withdraw S1 on the same Epoch without changing Host Epoch or providing exact_stop.
    await harness.dispatch.objectExchange.withdrawSandboxObject({
      incarnationId: firstSandbox!.incarnationId,
      targetId: harness.targetId,
      advanceRequestId: `golden2-same-epoch-withdraw:${firstSandbox!.incarnationId}`,
    });

    const syncAfterWithdraw = await harness.postSync();
    expect(syncAfterWithdraw.status, syncAfterWithdraw.body).toBe(200);
    expect(sandboxObjects(syncAfterWithdraw.desired)).toMatchObject([
      { id: firstSandbox!.incarnationId, kind: 'sandbox', want: 'absent' },
    ]);

    const unknownSameEpoch: HostObjectStatus = {
      id: firstSandbox!.incarnationId,
      kind: 'sandbox',
      phase: 'unknown',
      attempt: 2,
      what: 'sandbox_stop_unknown',
      inspection: 'release_cleanup_failed',
    };
    harness.setRetainedHostStatus(unknownSameEpoch);
    const syncUnknown = await harness.postSync([unknownSameEpoch]);
    expect(syncUnknown.status, syncUnknown.body).toBe(200);
    expect(sandboxObjects(syncUnknown.desired)).toMatchObject([
      { id: firstSandbox!.incarnationId, kind: 'sandbox', want: 'absent' },
    ]);

    // Follow-up steady Sync on the same Epoch keeps S1 advertised; dropping S1 without exact_stop is refused.
    const syncRepeat = await harness.postSync([unknownSameEpoch]);
    expect(syncRepeat.status, syncRepeat.body).toBe(200);
    expect(sandboxObjects(syncRepeat.desired)).toMatchObject([
      { id: firstSandbox!.incarnationId, kind: 'sandbox', want: 'absent' },
    ]);

    const syncOmitted = await harness.postSync([], { omitIds: [firstSandbox!.incarnationId] });
    expect(syncOmitted.status).toBe(409);
    expect(JSON.parse(syncOmitted.body)).toMatchObject({
      code: 'nanohost_object_protocol_fault',
    });
  });
});
