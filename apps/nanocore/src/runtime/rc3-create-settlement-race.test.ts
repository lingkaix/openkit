/// <reference lib="es2024.promise" />
import { AsyncLocalStorage } from 'node:async_hooks';
import { once } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { connect as connectHttp2, createServer as createHttp2Server } from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getRequestListener } from '@hono/node-server';
import {
  type HostDesiredObject,
  type HostDesiredSet,
  HostObjectInventorySchema,
  type HostObjectStatus,
} from '@openkit/worker-protocol';
import { Hono } from 'hono';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { createApp, settlePreparedNanoHostImage } from '../app.js';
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
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import { getControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import {
  currentAdmittedTestNanoHostStorage,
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
import { ensureLocalUser, FIXTURE_LOCAL_USER_ID } from '../test-support/local-user.js';
import { testNanoHostReadiness } from '../test-support/nanohost-readiness.js';
import {
  admitTestNativeEnvironmentForRoot,
  recordTestNativeRuntimeTarget,
} from '../test-support/native-environment.js';
import { createNativeTaskAdmissionFixture } from '../test-support/native-task-admission.js';
import { operationRequest } from '../test-support/operation-request.js';
import {
  nextStockExchangeSeq,
  postStockNanoHost,
  stockCreateReceipt,
  TEST_CREATE_RECEIPT_STORE_ID,
} from '../test-support/stock-nanohost-peer.js';
import { createTestCoreDb, createTestStore, disposeTestStore } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { bindCreateReceiptRecovery } from './nanohost-create-settlement.js';
import {
  createProductionNanoHostSessionDispatch,
  type NanoHostSessionDispatch,
  registerNanoHostSessionEffectRoutes,
} from './nanohost-session-dispatch.js';

/**
 * Modeled Host peer that delivers `Attempting` with `facts.state = 'created'` (matching real Rust
 * NanoHost at `workers/sandbox_worker.rs:1254`) on the real HTTP/2 object exchange route.
 */
function createAttemptingCreatedPeer(input: {
  readonly nextSeq: () => number;
  readonly physicalEpoch: string;
  readonly generation: () => number;
  readonly post: (
    path: string,
    body: Readonly<Record<string, unknown>>
  ) => Promise<{ readonly status: number; readonly body: string }>;
  readonly onCreateObserved: (observed: {
    readonly sandboxId: string;
    readonly createRequestId: string;
    readonly outcomeDigest: string;
  }) => void;
}) {
  const exchangePath = '/api/nanohost/transport/objects/exchange';
  let appliedRevision = 0;
  let lastDesired: HostDesiredSet | null = null;
  let providerCreateCalls = 0;
  let created:
    | {
        readonly sandboxId: string;
        readonly createRequestId: string;
        readonly outcomeDigest: string;
      }
    | undefined;

  const postInventory = async (
    objects: readonly HostObjectStatus[],
    revision = appliedRevision
  ) => {
    const reply = await input.post(
      exchangePath,
      HostObjectInventorySchema.parse({
        schemaVersion: 1,
        session: {
          physicalEpoch: input.physicalEpoch,
          connectionGeneration: input.generation(),
          receiptStoreId: TEST_CREATE_RECEIPT_STORE_ID,
        },
        seq: input.nextSeq(),
        appliedRevision: revision,
        health: { status: 'healthy', ownerReviewLagMs: 10 },
        objects,
      })
    );
    if (reply.status === 200) {
      lastDesired = JSON.parse(reply.body) as HostDesiredSet;
      appliedRevision = lastDesired.revision;
    }
    return reply;
  };

  return {
    ready: () =>
      input.post('/api/nanohost/transport/session/readiness', {
        ...testNanoHostReadiness(
          input.physicalEpoch,
          input.generation(),
          TEST_CREATE_RECEIPT_STORE_ID
        ),
        deleteRepeat: true,
      }),
    async create() {
      const first = await postInventory([], 0);
      if (first.status !== 200) return first;
      const desired = JSON.parse(first.body) as HostDesiredSet;
      appliedRevision = desired.revision;
      const pending = desired.objects.find(
        (entry): entry is Extract<HostDesiredObject, { kind: 'sandbox' }> =>
          entry.kind === 'sandbox' && entry.want === 'run'
      );
      if (!pending || created?.createRequestId === pending.spec.createRequestId) return first;
      const receipt = stockCreateReceipt(
        { sandboxId: pending.spec.sandboxId, storage: pending.spec.storage },
        input.physicalEpoch
      );
      providerCreateCalls += 1;
      created = {
        sandboxId: pending.spec.sandboxId,
        createRequestId: pending.spec.createRequestId,
        outcomeDigest: receipt.disposition.outcomeDigest,
      };
      input.onCreateObserved({
        sandboxId: created.sandboxId,
        createRequestId: created.createRequestId,
        outcomeDigest: created.outcomeDigest,
      });
      const attemptingStatus: HostObjectStatus = {
        id: created.sandboxId,
        kind: 'sandbox',
        phase: 'attempting',
        attempt: 1,
        step: 'bridge_open',
        startedAtMs: 1000,
        deadlineMs: 301_000,
        facts: {
          state: 'created',
          outcomeDigest: created.outcomeDigest,
          receiptPhysicalEpoch: input.physicalEpoch,
          bridgeOpen: false,
        },
      };
      const siblings: HostObjectStatus[] = desired.objects
        .filter((entry) => entry.id !== created!.sandboxId && entry.want !== 'forget')
        .map((entry) => ({
          id: entry.id,
          kind: entry.kind,
          phase: 'queued' as const,
          waitsFor: [],
        }));
      return postInventory([attemptingStatus, ...siblings], desired.revision);
    },
    async reportRunning() {
      if (!created) return null;
      const runningStatus: HostObjectStatus = {
        id: created.sandboxId,
        kind: 'sandbox',
        phase: 'running',
        attempt: 1,
        facts: {
          state: 'created',
          outcomeDigest: created.outcomeDigest,
          receiptPhysicalEpoch: input.physicalEpoch,
          bridgeOpen: true,
        },
      };
      const siblings: HostObjectStatus[] = (lastDesired?.objects ?? [])
        .filter((entry) => entry.id !== created!.sandboxId && entry.want !== 'forget')
        .map((entry) => ({
          id: entry.id,
          kind: entry.kind,
          phase: 'queued' as const,
          waitsFor: [],
        }));
      return postInventory([runningStatus, ...siblings], appliedRevision);
    },
    exchangeReceipts: () => postInventory([], 0),
    providerCreateCalls: () => providerCreateCalls,
  };
}

async function runPiCreateSettlementScenario(mode: 'overlap' | 'no-overlap') {
  const dataRoot = mkdtempSync(join(tmpdir(), `rc3-create-settlement-${mode}-`));
  const coreDb = createTestCoreDb(dataRoot);
  const store = createTestStore({ dataRoot });
  ensureLocalUser(coreDb);
  await seedDemoWorkspace(store, FIXTURE_LOCAL_USER_ID, []);
  recordWorkspaceOwnerMembership({
    coreDb,
    ownerUserId: FIXTURE_LOCAL_USER_ID,
    workspaceId: DEMO_WORKSPACE_ID,
  });

  const setup = createTestAgentSetup({
    adapter: 'pi',
    agentId: 'agent_pi',
    displayName: 'Pi Agent',
    imageRef: `sha256:${'a'.repeat(64)}`,
    requiredCapabilities: [],
  });
  await admitTestNativeEnvironmentForRoot(coreDb, setup.manifest);
  const target = await recordTestNativeRuntimeTarget(coreDb);
  const admittedStorage = currentAdmittedTestNanoHostStorage(coreDb);
  if (!admittedStorage || !target.physicalEpoch) {
    throw new Error('Missing admitted NanoHost storage or physical Epoch.');
  }

  const authority = createNanoHostTransportSessionAuthority();
  const barrier = admittedStorage.v2?.publicationBarrier ?? admittedStorage.publicationBarrier;
  if (!barrier) throw new Error('Missing publication barrier.');
  authority.bindPublicationBarrier!(barrier);

  let observedCreate: {
    readonly sandboxId: string;
    readonly createRequestId: string;
    readonly outcomeDigest: string;
  } | null = null;

  // Deterministic scheduling gates — zero sleeps, no mocks of the settlement logic.
  const liveAfterInitialRead = Promise.withResolvers<void>();
  const retainCommitted = Promise.withResolvers<void>();
  const observerDone = Promise.withResolvers<void>();
  const liveConsumeFinished = Promise.withResolvers<void>();

  let liveCreateSettleCalls = 0;
  let retainCreateCalls = 0;
  const observerContext = new AsyncLocalStorage<'observer'>();

  const client = getControlStoreWorkerClient();
  const originalJournal = client.journal.bind(client);
  const journalSpy = vi.spyOn(client, 'journal').mockImplementation(async (scope, input) => {
    const requestId = observedCreate?.createRequestId;
    const isObserver = observerContext.getStore() === 'observer';
    const isObserverRetain =
      isObserver &&
      requestId !== undefined &&
      input.kind === 'retain-original-create' &&
      input.requestId === requestId;

    if (isObserverRetain) {
      retainCreateCalls += 1;
      if (mode === 'overlap') {
        await liveAfterInitialRead.promise;
      }
      const committed = await originalJournal(scope, input);
      retainCommitted.resolve();
      return committed;
    }

    const isLiveCreateSettle =
      !isObserver &&
      requestId !== undefined &&
      ((input.kind === 'settle' &&
        typeof input.consumeIntentJson === 'string' &&
        input.consumeIntentJson.includes(requestId)) ||
        (input.kind === 'retain-original-create' && input.requestId === requestId));

    if (isLiveCreateSettle) {
      liveCreateSettleCalls += 1;
      if (mode === 'overlap' && liveCreateSettleCalls === 1) {
        // Live path has finished its initial read (`prepareCreateJournalConsumption` + `readWorkerTurnJournal`).
        // Hold it here until the production exactRequestId observer commits `retain-original-create`.
        liveAfterInitialRead.resolve();
        await Promise.race([retainCommitted.promise, observerDone.promise]);
      }
      return originalJournal(scope, input);
    }
    return originalJournal(scope, input);
  });

  const productionRecovery = bindCreateReceiptRecovery(
    () => admittedStorage.owner,
    undefined,
    async (scope, input) => {
      try {
        return await observerContext.run('observer', () =>
          getControlStoreWorkerClient().journal(scope, input)
        );
      } finally {
        observerDone.resolve();
      }
    }
  );

  const dispatch: NanoHostSessionDispatch = createProductionNanoHostSessionDispatch({
    readCreateReceiptRecovery: async (request) => {
      if (mode === 'no-overlap' && request.exactRequestId) {
        await liveConsumeFinished.promise;
      }
      const recovered = await productionRecovery(request);
      if (request.exactRequestId && recovered.queries.length === 0) {
        observerDone.resolve();
      }
      return recovered;
    },
    coreDb,
    nativeStorage: { state: 'ready', value: admittedStorage },
    sessionAuthority: authority,
    settlePreparedImage: (input) =>
      settlePreparedNanoHostImage(coreDb, { state: 'ready', value: admittedStorage }, input),
  });

  const connected = Promise.withResolvers<object>();
  let effectListener: ReturnType<typeof getRequestListener> | undefined;
  const server = createHttp2Server((request, response) => {
    if (request.url !== '/' && effectListener) {
      void effectListener(request, response);
      return;
    }
    const physical = readNanoHostPhysicalConnectionContext(request);
    if (!physical) connected.reject(new Error('Missing native H2 connection context.'));
    else connected.resolve(physical);
    response.writeHead(204).end();
  });

  const effectApp = new Hono<{ Variables: AuthVariables }>();
  registerNanoHostSessionEffectRoutes({ app: effectApp, dispatch });
  effectListener = getRequestListener(effectApp.fetch);

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing H2 loopback endpoint.');
  const h2Client = connectHttp2(`http://127.0.0.1:${address.port}`);
  const connectStream = h2Client.request({ ':method': 'POST', ':path': '/' });
  const connectEnded = once(connectStream, 'end');
  connectStream.resume();
  connectStream.end();
  const physical = await connected.promise;
  await connectEnded;

  authority.admit({
    identityId: target.identityId,
    connectionGeneration: target.connectionGeneration,
    physicalConnection: physical,
  });

  await dispatch.readiness!(
    physical,
    Buffer.from(
      JSON.stringify(
        testNanoHostReadiness(
          target.physicalEpoch,
          target.connectionGeneration + 1,
          TEST_CREATE_RECEIPT_STORE_ID
        )
      )
    ),
    {
      coreDb,
      nativeStorage: admittedStorage,
      targetId: target.targetId,
      deploymentId: target.deploymentId,
      identityId: target.identityId,
    }
  );

  const peer = createAttemptingCreatedPeer({
    nextSeq: () =>
      nextStockExchangeSeq(coreDb, {
        targetId: target.targetId,
        physicalEpoch: target.physicalEpoch!,
        connectionGeneration: target.connectionGeneration,
      }),
    physicalEpoch: target.physicalEpoch,
    generation: () => target.connectionGeneration,
    post: (path, body) => postStockNanoHost(h2Client, path, body),
    onCreateObserved: (observed) => {
      observedCreate = observed;
    },
  });

  const configuration = createInMemoryRuntimeConfigSnapshot({
    ...loadRuntimeConfig(dataRoot),
    dataRoot,
    agentManifests: [setup.manifest],
    gatewayConfig: createTestGatewayConfig(),
    providerRegistry: new ProviderRegistry([
      {
        id: 'agent-openrouter',
        displayName: 'RC3 Golden witness provider',
        kind: 'local',
        models: ['openai/gpt-5.2'],
      },
    ]),
  });

  const originalStartSandboxObject = dispatch.objectExchange.startSandboxObject;
  const observedDispatch: NanoHostSessionDispatch = {
    ...dispatch,
    objectExchange: {
      ...dispatch.objectExchange,
      startSandboxObject(request) {
        if (!request.consumeResult) return originalStartSandboxObject(request);
        const originalConsume = request.consumeResult;
        return originalStartSandboxObject({
          ...request,
          async consumeResult(result) {
            try {
              return await originalConsume(result);
            } finally {
              liveConsumeFinished.resolve();
            }
          },
        });
      },
    },
  };

  const native = await createNativeTaskAdmissionFixture(coreDb, store, {
    readRuntimeConfig: () => configuration,
    shareDesiredLifecycle: true,
    readIdlePeer: () => ({
      dispatch,
      client: h2Client,
      connectionId: authority.connectionId!(physical)!,
    }),
    stockCreateTransport: {
      dispatch: observedDispatch,
      post: (path, body) => postStockNanoHost(h2Client, path, body),
      peer,
    },
  });

  const fileAdmission = new FileStorageAdmission(dataRoot, () => 0n);
  const app = createApp({
    coreDb,
    dataRoot,
    store,
    turnExecutor: native.executor,
    fileAdmission,
    localUserId: FIXTURE_LOCAL_USER_ID,
    nanoHostStorage: { state: 'ready', value: admittedStorage },
    agentManifests: [setup.manifest],
    gatewayConfig: createTestGatewayConfig(),
    providerRegistry: configuration.providerRegistry,
    openKitConfig: { defaults: { defaultAgentId: setup.manifest.id } },
  });

  onTestFinished(async () => {
    liveAfterInitialRead.resolve();
    retainCommitted.resolve();
    observerDone.resolve();
    liveConsumeFinished.resolve();
    journalSpy.mockRestore();
    await native.restore();
    await authority.closeAllPhysicalConnections();
    h2Client.destroy();
    if (server.listening) {
      server.close();
      await once(server, 'close');
    }
    await disposeTestStore(dataRoot, coreDb);
  });

  const startResponse = await app.request(
    ...operationRequest(
      'turn.start',
      {},
      {
        body: JSON.stringify({
          workspaceId: DEMO_WORKSPACE_ID,
          threadId: DEMO_THREAD_ID,
          requestId:
            mode === 'overlap'
              ? '019af584-3001-7abc-8123-456789abcdef'
              : '019af584-3002-7abc-8123-456789abcdef',
          input: `RC3 Golden Pi Create settlement ${mode} witness`,
        }),
      }
    )
  );
  expect(startResponse.status).toBe(202);
  const admittedTurn = (await startResponse.json()) as { id: string };
  const turnId = admittedTurn.id;

  const describeFailure = (error: unknown) => {
    const primary =
      error instanceof AggregateError && error.errors.length > 0 ? error.errors[0] : error;
    const code =
      primary && typeof primary === 'object' && 'code' in primary
        ? String((primary as { code: unknown }).code)
        : undefined;
    const commit =
      primary && typeof primary === 'object' && 'commit' in primary
        ? String((primary as { commit: unknown }).commit)
        : undefined;
    return {
      kind: 'failed' as const,
      ...(code ? { code } : {}),
      ...(commit ? { commit } : {}),
      message: primary instanceof Error ? primary.message : String(primary),
    };
  };

  const outcome = await Promise.race([
    native.executor.launched.promise.then(() => ({ kind: 'running' as const }), describeFailure),
    native.executor.execution.then(() => ({ kind: 'finished-early' as const }), describeFailure),
  ]);

  const turnAfterStart = store.getTurn(DEMO_WORKSPACE_ID, DEMO_THREAD_ID, turnId);
  if (outcome.kind === 'running') {
    const runningReply = await peer.reportRunning();
    expect(runningReply?.status, runningReply?.body).toBe(200);
    native.executionFor(turnId).completion.resolve();
    await native.executor.execution;
  }

  const durableCreate = observedCreate
    ? await readAdmittedNanoHostNamed(coreDb, 'nanohost.durable-original-commit', {
        requestId: observedCreate.createRequestId,
      })
    : null;
  const finalTurn = store.getTurn(DEMO_WORKSPACE_ID, DEMO_THREAD_ID, turnId);

  return {
    outcome,
    turnAfterStart,
    finalTurn,
    observedCreate,
    durableCreate,
    providerCreateCalls: peer.providerCreateCalls(),
    liveCreateSettleCalls,
    retainCreateCalls,
  };
}

// Owner: docs/core/fault-tolerance.md (Durable Execution / Unknown Has An Owner), seam 04:20Z FINDING RC3-GOLDEN-CAUSE.
describe('RC3 GOLDEN live Create settlement vs exactRequestId Sync recovery race witnesses', () => {
  it('GOLDEN (RC3-GOLDEN-CAUSE): overlapping retain-original-create between live Create read and write settles once and lets Pi turn.start reach Running', async () => {
    const result = await runPiCreateSettlementScenario('overlap');

    expect(result.observedCreate).not.toBeNull();
    expect(result.providerCreateCalls).toBe(1);
    expect(result.retainCreateCalls).toBe(1);
    expect(result.outcome).toEqual({ kind: 'running' });
    expect(result.turnAfterStart).toMatchObject({
      agentId: 'agent_pi',
      status: 'running',
    });
    expect(result.finalTurn).toMatchObject({
      agentId: 'agent_pi',
      status: 'completed',
    });
    expect(result.durableCreate).toMatchObject({
      originalKey: `create-settle:${result.observedCreate!.sandboxId}`,
      receiptDigest: result.observedCreate!.outcomeDigest,
    });
  });

  it('GOLDEN control (RC3-GOLDEN-CAUSE): non-overlapping live Create settlement and exactRequestId observer let Pi turn.start reach Running', async () => {
    const result = await runPiCreateSettlementScenario('no-overlap');

    expect(result.observedCreate).not.toBeNull();
    expect(result.providerCreateCalls).toBe(1);
    expect(result.durableCreate).toMatchObject({
      originalKey: `create-settle:${result.observedCreate!.sandboxId}`,
      receiptDigest: result.observedCreate!.outcomeDigest,
    });
    expect(result.outcome).toEqual({ kind: 'running' });
    expect(result.turnAfterStart).toMatchObject({
      agentId: 'agent_pi',
      status: 'running',
    });
    expect(result.finalTurn).toMatchObject({
      agentId: 'agent_pi',
      status: 'completed',
    });
  });
});
