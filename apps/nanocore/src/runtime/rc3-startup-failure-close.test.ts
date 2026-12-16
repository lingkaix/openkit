/**
 * RC3 STARTCLOSE witness and control.
 *
 * Proves that a Turn startup refusal after the Host's Attempting/created Sync and before Running
 * (forced in `createNanoHostHarnessRuntime`) closes the Core Sandbox allocation and withdraws
 * desired `Run` while preserving the exact-stop obligation (keeping B-R5 reload checks strict),
 * completes normal cleanup without a 409 exchange refusal, ends the Turn failed with a public
 * error, and allows a second Turn on the same Workspace to start and complete cleanly.
 */
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { connect as connectHttp2, createServer as createHttp2Server } from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getRequestListener } from '@hono/node-server';
import type {
  HostDesiredObject,
  HostDesiredSet,
  HostObjectStatus,
  HostSandboxObjectSpec,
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
import { ControlStoreWorkerError } from '../storage/control-store-worker-client.js';
import { deadlineFromTimeoutMs } from '../storage/core-write-time.js';
import {
  currentAdmittedTestNanoHostOwner,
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
import {
  listOpenSchedulerExecutionAttempts,
  requireSchedulerExecutionAttempt,
} from './execution-attempt-records.js';
import { readExecutionJournalInvocation, readExecutionJournalRoot } from './execution-journal.js';
import {
  createNanoHostSessionDispatch,
  registerNanoHostSessionEffectRoutes,
} from './nanohost-session-dispatch.js';

const EXCHANGE_PATH = '/api/nanohost/transport/objects/exchange';

interface RecordedSync {
  readonly seq: number;
  readonly status: number;
  readonly body: string;
  readonly desired: HostDesiredSet | null;
}

interface TrackedSandbox {
  readonly incarnationId: string;
  readonly sandboxId: string;
  readonly createRequestId: string;
  readonly sandboxIntegrationBindingRef: string;
  readonly storage: HostSandboxObjectSpec['storage'];
  readonly outcomeDigest: string;
  phase: 'attempting' | 'running' | 'releasing' | 'absent';
}

interface StopObservation {
  readonly incarnationId: string;
  readonly error: unknown;
  readonly pollStatus: number;
  readonly wantAtPoll: string | null;
  readonly neverStartedSyncStatus: number | null;
  readonly wantAfterNeverStarted: string | null;
  readonly settledAfterNeverStarted: boolean | null;
  readonly exactStopSyncStatus: number | null;
  readonly wantAfterExactStop: string | null;
  readonly forgetAckSyncStatus: number | null;
}

interface PreRefusalSnapshot {
  readonly incarnationId: string;
  readonly createRequestId: string;
  readonly desiredWant: string | null;
  readonly desiredContactLevel: number | null;
  readonly desiredLastPhase: string | null;
  readonly allocationRootPhase: string;
  readonly allocationOpenSteps: number;
  readonly allocationStepState: string;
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
  throw new Error(`Unexpected image operation in STARTCLOSE harness: ${spec.operation}`);
}

async function createStartCloseHarness(options: {
  readonly failFirstHarnessCreate: boolean;
  readonly requireTerminalSessionClose: boolean;
  readonly probeNeverStartedBeforeExactStop: boolean;
}) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-rc3-startclose-'));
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
    throw new Error('STARTCLOSE harness requires an admitted physicalEpoch.');
  }

  const authority = createNanoHostTransportSessionAuthority();
  let dispatch!: ReturnType<typeof createNanoHostSessionDispatch>;
  let h2Client!: ReturnType<typeof connectHttp2>;
  let connectionId = '';
  let targetId = initialTarget.targetId;
  let physicalEpoch = initialTarget.physicalEpoch;
  let connectionGeneration = initialTarget.connectionGeneration;
  let receiptStoreId = TEST_CREATE_RECEIPT_STORE_ID;

  const configuration = createInMemoryRuntimeConfigSnapshot({
    ...loadRuntimeConfig(dataRoot),
    dataRoot,
    agentManifests: [setup.manifest],
    gatewayConfig: createTestGatewayConfig(),
    providerRegistry: new ProviderRegistry([
      {
        id: 'agent-openrouter',
        displayName: 'RC3 STARTCLOSE fixture',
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
  const startedSandboxes: TrackedSandbox[] = [];
  const stopObservations: StopObservation[] = [];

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
          receiptPhysicalEpoch: physicalEpoch,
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
          receiptPhysicalEpoch: physicalEpoch,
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

  const buildInventoryObjects = (overrides: readonly HostObjectStatus[]): HostObjectStatus[] => {
    const byId = new Map<string, HostObjectStatus>();
    for (const desiredObj of lastDesired?.objects ?? []) {
      if (desiredObj.want === 'forget') continue;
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

  const postSync = async (overrides: readonly HostObjectStatus[] = []): Promise<RecordedSync> => {
    seq += 1;
    const reply = await postStockNanoHost(h2Client, EXCHANGE_PATH, {
      schemaVersion: 1,
      session: {
        physicalEpoch,
        connectionGeneration,
        receiptStoreId,
      },
      seq,
      appliedRevision,
      health: { status: 'healthy', ownerReviewLagMs: 0 },
      objects: buildInventoryObjects(overrides),
    });
    const desired = reply.status === 200 ? (JSON.parse(reply.body) as HostDesiredSet) : null;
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
  let probedNeverStartedOnce = false;

  const native = await createNativeTaskAdmissionFixture(coreDb, store, {
    readRuntimeConfig: () => configuration,
    shareDesiredLifecycle: true,
    readIdlePeer: () => ({ dispatch, client: h2Client, connectionId }),
    requireTerminalSessionClose: () => options.requireTerminalSessionClose,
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
      runStorageObject: (request) => base.runStorageObject(request),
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
        return await running;
      },
      async startSandboxObject(request) {
        const starting = dispatch.objectExchange.startSandboxObject(request);
        void starting.catch(() => undefined);
        let desiredEntry: Extract<HostDesiredObject, { kind: 'sandbox' }> | undefined;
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
        });
        const receipt = stockCreateReceipt(
          { sandboxId: desiredEntry!.spec.sandboxId, storage: desiredEntry!.spec.storage },
          physicalEpoch
        );
        const tracked: TrackedSandbox = {
          incarnationId: desiredEntry!.spec.incarnationId,
          sandboxId: desiredEntry!.spec.sandboxId,
          createRequestId: desiredEntry!.spec.createRequestId,
          sandboxIntegrationBindingRef: desiredEntry!.spec.sandboxIntegrationBindingRef,
          storage: desiredEntry!.spec.storage,
          outcomeDigest: receipt.disposition.outcomeDigest,
          phase: 'attempting',
        };
        sandboxes.set(tracked.incarnationId, tracked);
        startedSandboxes.push(tracked);
        // Report Attempting/created and withhold Running until bridge.open, matching real NanoHost.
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
        let closeRejected: { error: unknown } | undefined;
        const closing = dispatch.objectExchange.closeSandboxBridge(request).catch((error) => {
          closeRejected = { error };
          throw error;
        });
        void closing.catch(() => undefined);
        await vi.waitFor(async () => {
          if (closeRejected) return;
          const row = await readDesiredViaOwner(request.incarnationId);
          if (row?.want !== 'absent') {
            throw new Error(`Sandbox ${request.incarnationId} has not transitioned to absent.`);
          }
        });
        if (closeRejected) return await closing;
        const poll = await postSync();
        expect(poll.status, poll.body).toBe(200);
        tracked.phase = 'releasing';
        const releasing = await postSync([statusForSandbox(tracked)]);
        expect(releasing.status, releasing.body).toBe(200);
        return await closing;
      },
      async stopSandboxObject(request) {
        const tracked = sandboxes.get(request.incarnationId);
        if (!tracked) {
          throw new Error(`Missing modeled Sandbox ${request.incarnationId} for stop.`);
        }
        let stopSettled = false;
        let stopRejected: { error: unknown } | undefined;
        const stopping = dispatch.objectExchange.stopSandboxObject(request).then(
          (value) => {
            stopSettled = true;
            return value;
          },
          (error) => {
            stopSettled = true;
            stopRejected = { error };
            throw error;
          }
        );
        void stopping.catch(() => undefined);
        await vi.waitFor(async () => {
          if (stopSettled) return;
          const row = await readDesiredViaOwner(request.incarnationId);
          if (row?.want === 'absent' || row?.want === 'forget') return;
          throw new Error(`Sandbox ${request.incarnationId} has not reached absent/forget.`);
        });
        if (stopRejected) {
          const pollAfterRefusal = await postSync();
          stopObservations.push({
            incarnationId: request.incarnationId,
            error: stopRejected.error,
            pollStatus: pollAfterRefusal.status,
            wantAtPoll:
              pollAfterRefusal.desired?.objects.find((item) => item.id === request.incarnationId)
                ?.want ?? null,
            neverStartedSyncStatus: null,
            wantAfterNeverStarted: null,
            settledAfterNeverStarted: null,
            exactStopSyncStatus: null,
            wantAfterExactStop: null,
            forgetAckSyncStatus: null,
          });
          return await stopping;
        }
        const poll = await postSync();
        const wantAtPoll =
          poll.desired?.objects.find((item) => item.id === request.incarnationId)?.want ?? null;
        if (poll.status !== 200) {
          stopObservations.push({
            incarnationId: request.incarnationId,
            error: new Error(`Host Sync failed during stop (${poll.status}): ${poll.body}`),
            pollStatus: poll.status,
            wantAtPoll,
            neverStartedSyncStatus: null,
            wantAfterNeverStarted: null,
            settledAfterNeverStarted: null,
            exactStopSyncStatus: null,
            wantAfterExactStop: null,
            forgetAckSyncStatus: null,
          });
          return await stopping;
        }
        let neverStartedSyncStatus: number | null = null;
        let wantAfterNeverStarted: string | null = null;
        let settledAfterNeverStarted: boolean | null = null;
        if (options.probeNeverStartedBeforeExactStop && !probedNeverStartedOnce) {
          probedNeverStartedOnce = true;
          const nonProofSync = await postSync([
            {
              id: request.incarnationId,
              kind: 'sandbox',
              phase: 'absent',
              proof: { kind: 'never_started' },
            },
          ]);
          neverStartedSyncStatus = nonProofSync.status;
          wantAfterNeverStarted =
            nonProofSync.desired?.objects.find((item) => item.id === request.incarnationId)?.want ??
            null;
          // Flush microtasks so an improper discharge would settle `stopping`.
          await Promise.resolve();
          await Promise.resolve();
          settledAfterNeverStarted = stopSettled;
        }
        const bindings = await readAdmittedNanoHostNamed(
          coreDb,
          'nanohost.worker-storage-binding',
          {
            workspaceId: DEMO_WORKSPACE_ID,
          }
        );
        const storageRow = bindings.find(
          (binding) => binding.storageRef === tracked.storage.storageRef
        );
        if (!storageRow) {
          throw new Error(`Missing Worker storage binding ${tracked.storage.storageRef}.`);
        }
        tracked.phase = 'absent';
        if (outsideRef) {
          outsideRef.integrationBindingRef = undefined;
          for (const harnessBindings of outsideRef.bindings.values()) {
            for (const binding of harnessBindings.values()) binding.state = 'closed';
          }
        }
        const exactStopSync = await postSync([
          {
            id: request.incarnationId,
            kind: 'sandbox',
            phase: 'absent',
            proof: {
              kind: 'exact_stop',
              incarnationId: tracked.incarnationId,
              sandboxId: tracked.sandboxId,
              originPhysicalEpoch: physicalEpoch,
              observingPhysicalEpoch: physicalEpoch,
              writerObservation: {
                state: 'detached',
                storageRef: tracked.storage.storageRef,
                scopeDigest: storageRow.scopeDigest,
                attachmentGeneration: tracked.storage.attachmentGeneration,
              },
            },
          },
        ]);
        const wantAfterExactStop =
          exactStopSync.desired?.objects.find((item) => item.id === request.incarnationId)?.want ??
          null;
        const forgetAck = await postSync();
        stopObservations.push({
          incarnationId: request.incarnationId,
          error: null,
          pollStatus: poll.status,
          wantAtPoll,
          neverStartedSyncStatus,
          wantAfterNeverStarted,
          settledAfterNeverStarted,
          exactStopSyncStatus: exactStopSync.status,
          wantAfterExactStop,
          forgetAckSyncStatus: forgetAck.status,
        });
        return await stopping;
      },
    }),
  });
  outsideRef = native.outside;

  // Bind the real H2 session onto the fixture's own live NanoHost opening so all object families share one Ready slot.
  const admittedStorage = currentAdmittedTestNanoHostStorage(coreDb);
  if (!admittedStorage) {
    throw new Error('Missing admitted NanoHost storage after fixture initialization.');
  }
  dispatch = createNanoHostSessionDispatch({
    coreDb,
    nativeStorage: { state: 'ready', value: admittedStorage },
    sessionAuthority: authority,
  });
  const connected = Promise.withResolvers<object>();
  const h2App = new Hono<{ Variables: AuthVariables }>();
  registerNanoHostSessionEffectRoutes({ app: h2App, dispatch });
  const listener = getRequestListener(h2App.fetch);
  const server = createHttp2Server((request, response) => {
    if (request.url !== '/') {
      void listener(request, response);
      return;
    }
    const physical = readNanoHostPhysicalConnectionContext(request);
    if (!physical) connected.reject(new Error('Missing H2 physical connection context.'));
    else connected.resolve(physical);
    response.writeHead(204).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('STARTCLOSE H2 server has no listening address.');
  }
  h2Client = connectHttp2(`http://127.0.0.1:${address.port}`);
  const handshake = h2Client.request({ ':method': 'POST', ':path': '/' });
  const handshakeEnded = once(handshake, 'end');
  handshake.resume();
  handshake.end();
  const physicalConnection = await connected.promise;
  await handshakeEnded;

  const currentTarget = await readAdmittedNanoHostNamed(coreDb, 'nanohost.runtime-target', {
    targetId: initialTarget.targetId,
  });
  if (!currentTarget?.physicalEpoch) {
    throw new Error('STARTCLOSE fixture lacks admitted runtime target before H2 readiness.');
  }
  authority.admit({
    identityId: currentTarget.identityId,
    connectionGeneration: currentTarget.connectionGeneration,
    physicalConnection,
  });
  const authenticatedConnectionId = authority.connectionId?.(physicalConnection);
  if (!authenticatedConnectionId) {
    throw new Error('STARTCLOSE session authority did not assign a connectionId.');
  }
  connectionId = authenticatedConnectionId;
  if (!dispatch.readiness) {
    throw new Error('STARTCLOSE dispatcher lacks readiness handler.');
  }
  await dispatch.readiness(
    physicalConnection,
    Buffer.from(
      JSON.stringify(
        testNanoHostReadiness(
          currentTarget.physicalEpoch,
          currentTarget.connectionGeneration + 1,
          TEST_CREATE_RECEIPT_STORE_ID
        )
      )
    ),
    {
      coreDb,
      targetId: currentTarget.targetId,
      deploymentId: currentTarget.deploymentId,
      identityId: currentTarget.identityId,
      nativeStorage: admittedStorage,
    }
  );
  const liveTarget = await readAdmittedNanoHostNamed(coreDb, 'nanohost.runtime-target', {
    targetId: currentTarget.targetId,
  });
  if (!liveTarget?.ready || !liveTarget.physicalEpoch || !liveTarget.receiptStoreId) {
    throw new Error('STARTCLOSE target did not become Ready.');
  }
  targetId = liveTarget.targetId;
  physicalEpoch = liveTarget.physicalEpoch;
  connectionGeneration = liveTarget.connectionGeneration;
  receiptStoreId = liveTarget.receiptStoreId;

  let preRefusalSnapshot: PreRefusalSnapshot | null = null;
  let harnessCreateFailuresInjected = 0;
  const owner = currentAdmittedTestNanoHostOwner(coreDb);
  if (!owner) throw new Error('Missing admitted NanoHost owner for STARTCLOSE harness.');
  const realHarnessLifecycle = owner.harnessLifecycle.bind(owner);
  const harnessSpy = vi.spyOn(owner, 'harnessLifecycle').mockImplementation(async (input) => {
    if (
      options.failFirstHarnessCreate &&
      input.kind === 'runtime.create' &&
      harnessCreateFailuresInjected === 0
    ) {
      const currentSandbox = startedSandboxes.at(-1);
      if (!currentSandbox) {
        throw new Error('createNanoHostHarnessRuntime ran before Sandbox Attempting/created.');
      }
      const desired = await readDesiredViaOwner(currentSandbox.incarnationId);
      const allocation = readAllocation(
        currentSandbox.createRequestId,
        currentSandbox.incarnationId
      );
      preRefusalSnapshot = {
        incarnationId: currentSandbox.incarnationId,
        createRequestId: currentSandbox.createRequestId,
        desiredWant: desired?.want ?? null,
        desiredContactLevel: desired?.contactLevel ?? null,
        desiredLastPhase: desired?.lastStatus?.phase ?? null,
        allocationRootPhase: allocation.root.phase,
        allocationOpenSteps: allocation.root.openSteps.length,
        allocationStepState: allocation.step.state,
      };
      harnessCreateFailuresInjected += 1;
      throw new ControlStoreWorkerError('sql-failed', 'not-committed');
    }
    return await realHarnessLifecycle(input);
  });

  onTestFinished(async () => {
    harnessSpy.mockRestore();
    await native.restore();
    await authority.closeAllPhysicalConnections();
    h2Client.destroy();
    if (server.listening) {
      server.close();
      await once(server, 'close');
    }
    await disposeTestStore(dataRoot, coreDb);
  });

  const publishTurn = async (label: string) => {
    const text = `RC3 STARTCLOSE ${label} Turn.`;
    const requestId = testEntityId('tu', `rc3-startclose-${label}`).slice(3);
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
      queueEntryId: `rc3-startclose-${label}`,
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
      attemptId: testEntityId('attempt', `rc3-startclose-${label}`),
      launchId: testEntityId('launch', `rc3-startclose-${label}`),
    };
  };

  return {
    coreDb,
    store,
    native,
    targetId,
    physicalEpoch,
    syncHistory,
    startedSandboxes,
    stopObservations,
    publishTurn,
    readDesiredViaOwner,
    readAllocation,
    postSync,
    getPreRefusalSnapshot: () => preRefusalSnapshot,
    getHarnessCreateFailuresInjected: () => harnessCreateFailuresInjected,
  };
}

describe('RC3 STARTCLOSE startup failure close after Attempting/created', () => {
  it('STARTCLOSE (B-R5 + exact-stop): startup refusal in createNanoHostHarnessRuntime closes Core allocation, withdraws Run keeping exact-stop obligation, completes cleanup without 409, fails Turn publicly, and lets a second Turn start', async () => {
    const harness = await createStartCloseHarness({
      failFirstHarnessCreate: true,
      requireTerminalSessionClose: true,
      probeNeverStartedBeforeExactStop: true,
    });

    const first = await harness.publishTurn('first-refused');
    let firstError: unknown;
    try {
      await harness.native.admitTurn(first.entry, {
        attemptId: first.attemptId,
        launchId: first.launchId,
        candidateLaunchId: first.launchId,
      });
    } catch (error) {
      firstError = error;
    }

    // Confirm the witness reached Attempting/created and fired the exact startup refusal before Running.
    expect(harness.getHarnessCreateFailuresInjected()).toBe(1);
    expect(firstError).toBeDefined();
    const firstSandbox = harness.startedSandboxes[0];
    expect(firstSandbox).toBeDefined();
    expect(harness.getPreRefusalSnapshot()).toEqual({
      incarnationId: firstSandbox!.incarnationId,
      createRequestId: firstSandbox!.createRequestId,
      desiredWant: 'run',
      desiredContactLevel: 2,
      desiredLastPhase: 'attempting',
      allocationRootPhase: 'open',
      allocationOpenSteps: 1,
      allocationStepState: 'intent',
    });

    // Deciding assertions: failed start closes Core allocation, withdraws Run, keeps exact-stop obligation, and completes cleanup without 409.
    const allocationAfter = harness.readAllocation(
      firstSandbox!.createRequestId,
      firstSandbox!.incarnationId
    );
    expect(allocationAfter.root.phase).toBe('closed');
    expect(allocationAfter.root.openSteps).toEqual([]);
    expect(['failed', 'cancelled']).toContain(allocationAfter.step.state);

    expect(harness.stopObservations).toHaveLength(1);
    const stop = harness.stopObservations[0]!;
    expect(stop.error).toBeNull();
    expect(stop.pollStatus).toBe(200);
    expect(stop.wantAtPoll).toBe('absent');
    expect(stop.neverStartedSyncStatus).toBe(200);
    expect(stop.wantAfterNeverStarted).toBe('absent');
    expect(stop.settledAfterNeverStarted).toBe(false);
    expect(stop.exactStopSyncStatus).toBe(200);
    expect(stop.wantAfterExactStop).toBe('forget');
    expect(stop.forgetAckSyncStatus).toBe(200);
    expect(harness.syncHistory.every((sync) => sync.status === 200)).toBe(true);
    expect(firstError).toBeInstanceOf(ControlStoreWorkerError);

    const desiredAfter = await harness.readDesiredViaOwner(firstSandbox!.incarnationId);
    expect(desiredAfter).not.toBeNull();
    expect(desiredAfter!.want).toBe('forget');
    expect(desiredAfter!.forgottenAt).not.toBeNull();
    expect(desiredAfter!.lastStatus).toMatchObject({
      id: firstSandbox!.incarnationId,
      kind: 'sandbox',
      phase: 'absent',
      proof: {
        kind: 'exact_stop',
        incarnationId: firstSandbox!.incarnationId,
        sandboxId: firstSandbox!.sandboxId,
        originPhysicalEpoch: harness.physicalEpoch,
        observingPhysicalEpoch: harness.physicalEpoch,
      },
    });

    const firstSession = await readAdmittedBackendSession(harness.coreDb, first.attemptId);
    expect(firstSession?.state).toBe('cleaned');
    const firstAttempt = requireSchedulerExecutionAttempt(harness.coreDb, first.attemptId);
    expect(firstAttempt.phase).toBe('closed');
    expect(firstAttempt.terminalCause).toBe('execution-failed');
    expect(listOpenSchedulerExecutionAttempts(harness.coreDb)).toEqual([]);

    const storageAfterFirst = await readAdmittedNanoHostNamed(
      harness.coreDb,
      'nanohost.worker-storage-binding',
      { workspaceId: DEMO_WORKSPACE_ID }
    );
    expect(storageAfterFirst).toHaveLength(1);
    expect(storageAfterFirst[0]!.state).toBe('idle');
    expect(storageAfterFirst[0]!.currentSandboxBindingRef).toBeNull();

    const failedTurn = harness.store.getTurn(DEMO_WORKSPACE_ID, DEMO_THREAD_ID, first.turn.id);
    expect(failedTurn.status).toBe('failed');
    expect(failedTurn.error).toEqual({
      code: 'worker_governance_turn_failed',
      message: 'Control database writer operation failed (sql-failed, commit not-committed).',
    });
    const failedEvents = harness.store.getTurnEvents(first.turn.id);
    expect(
      failedEvents.some(
        (event) =>
          event.event === 'turn.completed' &&
          event.data.type === 'turn-completed' &&
          event.data.stopReason === 'error'
      )
    ).toBe(true);

    // A second Turn on the same Workspace starts, reaches Running, completes, and stops cleanly.
    const second = await harness.publishTurn('second-after-refusal');
    const secondAdmitted = await harness.native.admitTurn(second.entry, {
      attemptId: second.attemptId,
      launchId: second.launchId,
      candidateLaunchId: second.launchId,
    });
    await secondAdmitted.complete();

    const secondSandbox = harness.startedSandboxes[1];
    expect(secondSandbox).toBeDefined();
    expect(secondSandbox!.incarnationId).not.toBe(firstSandbox!.incarnationId);
    const secondAllocation = harness.readAllocation(
      secondSandbox!.createRequestId,
      secondSandbox!.incarnationId
    );
    expect(secondAllocation.root.phase).toBe('closed');
    expect(secondAllocation.root.openSteps).toEqual([]);
    expect(secondAllocation.step.state).toBe('completed');

    const completedTurn = harness.store.getTurn(DEMO_WORKSPACE_ID, DEMO_THREAD_ID, second.turn.id);
    expect(completedTurn.status).toBe('completed');
    expect(completedTurn.error).toBeNull();
    expect(harness.syncHistory.every((sync) => sync.status === 200)).toBe(true);
    expect(listOpenSchedulerExecutionAttempts(harness.coreDb)).toEqual([]);
  });

  it('STARTCLOSE control (B-R5 + exact-stop): normal start advances Attempting/created to Running, settles allocation completed, completes Turn, and stops cleanly', async () => {
    const harness = await createStartCloseHarness({
      failFirstHarnessCreate: false,
      requireTerminalSessionClose: true,
      probeNeverStartedBeforeExactStop: false,
    });

    const normal = await harness.publishTurn('control-normal');
    const admitted = await harness.native.admitTurn(normal.entry, {
      attemptId: normal.attemptId,
      launchId: normal.launchId,
      candidateLaunchId: normal.launchId,
    });

    const sandbox = harness.startedSandboxes[0];
    expect(sandbox).toBeDefined();
    expect(sandbox!.phase).toBe('running');
    const runningAllocation = harness.readAllocation(
      sandbox!.createRequestId,
      sandbox!.incarnationId
    );
    expect(runningAllocation.root.phase).toBe('closed');
    expect(runningAllocation.root.openSteps).toEqual([]);
    expect(runningAllocation.step.state).toBe('completed');

    await admitted.complete();

    expect(harness.stopObservations).toHaveLength(1);
    const stop = harness.stopObservations[0]!;
    expect(stop.error).toBeNull();
    expect(stop.pollStatus).toBe(200);
    expect(stop.wantAtPoll).toBe('absent');
    expect(stop.exactStopSyncStatus).toBe(200);
    expect(stop.wantAfterExactStop).toBe('forget');
    expect(stop.forgetAckSyncStatus).toBe(200);
    expect(harness.syncHistory.every((sync) => sync.status === 200)).toBe(true);

    const desiredAfter = await harness.readDesiredViaOwner(sandbox!.incarnationId);
    expect(desiredAfter).not.toBeNull();
    expect(desiredAfter!.want).toBe('forget');
    expect(desiredAfter!.forgottenAt).not.toBeNull();
    expect(desiredAfter!.lastStatus).toMatchObject({
      id: sandbox!.incarnationId,
      kind: 'sandbox',
      phase: 'absent',
      proof: {
        kind: 'exact_stop',
        incarnationId: sandbox!.incarnationId,
        sandboxId: sandbox!.sandboxId,
        originPhysicalEpoch: harness.physicalEpoch,
        observingPhysicalEpoch: harness.physicalEpoch,
      },
    });

    const session = await readAdmittedBackendSession(harness.coreDb, normal.attemptId);
    expect(session?.state).toBe('cleaned');
    const attempt = requireSchedulerExecutionAttempt(harness.coreDb, normal.attemptId);
    expect(attempt.phase).toBe('closed');
    expect(listOpenSchedulerExecutionAttempts(harness.coreDb)).toEqual([]);

    const turn = harness.store.getTurn(DEMO_WORKSPACE_ID, DEMO_THREAD_ID, normal.turn.id);
    expect(turn.status).toBe('completed');
    expect(turn.error).toBeNull();
  });
});
