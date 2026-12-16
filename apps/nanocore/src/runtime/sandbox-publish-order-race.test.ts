/// <reference lib="es2024.promise" />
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

interface ObservedSandboxCreate {
  readonly sandboxId: string;
  readonly createRequestId: string;
  readonly outcomeDigest: string;
}

/**
 * Deterministic HTTP/2 object-exchange peer that creates each desired `want=run` Sandbox once
 * and settles `sandbox.create` via `POST /api/nanohost/transport/objects/exchange`.
 */
function createDeterministicSandboxExchangePeer(input: {
  readonly nextSeq: () => number;
  readonly physicalEpoch: string;
  readonly generation: () => number;
  readonly post: (
    path: string,
    body: Readonly<Record<string, unknown>>
  ) => Promise<{ readonly status: number; readonly body: string }>;
}) {
  const exchangePath = '/api/nanohost/transport/objects/exchange';
  let appliedRevision = 0;
  let lastDesired: HostDesiredSet | null = null;
  let providerCreateCalls = 0;
  let created: ObservedSandboxCreate | null = null;
  let reportedPhase: 'none' | 'attempting' | 'running' = 'none';

  const currentStatuses = (desired: HostDesiredSet | null): HostObjectStatus[] => {
    const statuses: HostObjectStatus[] = [];
    if (created && reportedPhase === 'attempting') {
      statuses.push({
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
      });
    } else if (created && reportedPhase === 'running') {
      statuses.push({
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
      });
    }
    const reportedIds = new Set(statuses.map((entry) => entry.id));
    for (const entry of desired?.objects ?? []) {
      if (entry.want !== 'forget' && !reportedIds.has(entry.id)) {
        statuses.push({
          id: entry.id,
          kind: entry.kind,
          phase: 'queued',
          waitsFor: [],
        });
      }
    }
    return statuses;
  };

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

  let inFlight: Promise<{ readonly observedDesired: boolean; readonly status: number }> =
    Promise.resolve({ observedDesired: false, status: 200 });

  const observeAndSettle = (targetPhase: 'attempting' | 'running') => {
    const run = async (): Promise<{
      readonly observedDesired: boolean;
      readonly status: number;
    }> => {
      const syncReply = await postInventory(currentStatuses(lastDesired), appliedRevision);
      if (syncReply.status !== 200) {
        return { observedDesired: created !== null, status: syncReply.status };
      }
      const desired = lastDesired!;
      const pending = desired.objects.find(
        (entry): entry is Extract<HostDesiredObject, { kind: 'sandbox' }> =>
          entry.kind === 'sandbox' && entry.want === 'run'
      );
      if (!created) {
        if (!pending) {
          return { observedDesired: false, status: syncReply.status };
        }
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
      }
      if (targetPhase === 'attempting' && reportedPhase === 'none') {
        reportedPhase = 'attempting';
        const settleReply = await postInventory(currentStatuses(desired), desired.revision);
        return { observedDesired: true, status: settleReply.status };
      }
      if (targetPhase === 'running' && reportedPhase !== 'running') {
        reportedPhase = 'running';
        const settleReply = await postInventory(currentStatuses(desired), desired.revision);
        return { observedDesired: true, status: settleReply.status };
      }
      return { observedDesired: true, status: syncReply.status };
    };
    const next = inFlight.then(run, run);
    inFlight = next;
    return next;
  };

  return {
    observeAndSettle,
    observedCreate: () => created,
    reportedPhase: () => reportedPhase,
    providerCreateCalls: () => providerCreateCalls,
    lastDesired: () => lastDesired,
  };
}

async function runSandboxPublishOrderScenario(mode: 'fast-peer' | 'slow-peer') {
  const dataRoot = mkdtempSync(join(tmpdir(), `sandbox-publish-order-${mode}-`));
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

  const productionRecovery = bindCreateReceiptRecovery(
    () => admittedStorage.owner,
    undefined,
    (scope, input) => getControlStoreWorkerClient().journal(scope, input)
  );

  const dispatch: NanoHostSessionDispatch = createProductionNanoHostSessionDispatch({
    readCreateReceiptRecovery: productionRecovery,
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

  const peer = createDeterministicSandboxExchangePeer({
    nextSeq: () =>
      nextStockExchangeSeq(coreDb, {
        targetId: target.targetId,
        physicalEpoch: target.physicalEpoch!,
        connectionGeneration: target.connectionGeneration,
      }),
    physicalEpoch: target.physicalEpoch,
    generation: () => target.connectionGeneration,
    post: (path, body) => postStockNanoHost(h2Client, path, body),
  });

  let fastPeerSettledBeforeEffect = false;
  let effectEntered = false;
  const exchangeStatuses: number[] = [];
  let executionAttemptSpy: ReturnType<typeof vi.spyOn> | undefined;
  let journalSpy: ReturnType<typeof vi.spyOn> | undefined;
  let recordedCreateOperationId: string | null = null;

  const trackExchangeReply = (reply: {
    readonly observedDesired: boolean;
    readonly status: number;
  }) => {
    exchangeStatuses.push(reply.status);
    return reply;
  };

  if (mode === 'fast-peer') {
    const client = getControlStoreWorkerClient();
    const originalExecutionAttempt = client.executionAttempt.bind(client);
    executionAttemptSpy = vi
      .spyOn(client, 'executionAttempt')
      .mockImplementation(async (database, command) => {
        const result = await originalExecutionAttempt(database, command);
        if (command.kind === 'record-operation' && typeof command.operationId === 'string') {
          recordedCreateOperationId = command.operationId;
        }
        return result;
      });
    const originalJournal = client.journal.bind(client);
    journalSpy = vi.spyOn(client, 'journal').mockImplementation(async (scope, input) => {
      const result = await originalJournal(scope, input);
      if (
        input.kind === 'intent' &&
        recordedCreateOperationId !== null &&
        input.inputJson.includes(recordedCreateOperationId) &&
        !effectEntered
      ) {
        // Core is inside `sandbox.create` before `assertBeforeEnqueue` / `startSandboxObject`.
        // If Core already exposed `want=run` to the exchange, the fast peer settles `sandbox.create`
        // over HTTP/2 right before `assertBeforeEnqueue` runs.
        // If Core withholds `want=run` until after reservation + effect, `observeAndSettle` sees no
        // desired Sandbox yet and leaves creation for `startSandboxObject`.
        const settled = trackExchangeReply(await peer.observeAndSettle('running'));
        if (settled.observedDesired && !effectEntered) {
          fastPeerSettledBeforeEffect = true;
        }
      }
      return result;
    });
  }

  const originalAdmitSandboxAllocation = dispatch.admitSandboxAllocation;
  const observedDispatch: NanoHostSessionDispatch = {
    ...dispatch,
    ...(originalAdmitSandboxAllocation
      ? {
          async admitSandboxAllocation(request) {
            const admitted = await originalAdmitSandboxAllocation(request);
            if (mode === 'fast-peer') {
              // Fast peer reacts on the next microtask after desired-object publication.
              await Promise.resolve();
              const settled = trackExchangeReply(await peer.observeAndSettle('attempting'));
              if (settled.observedDesired && !effectEntered) {
                fastPeerSettledBeforeEffect = true;
              }
            }
            return admitted;
          },
        }
      : {}),
  };

  const configuration = createInMemoryRuntimeConfigSnapshot({
    ...loadRuntimeConfig(dataRoot),
    dataRoot,
    agentManifests: [setup.manifest],
    gatewayConfig: createTestGatewayConfig(),
    providerRegistry: new ProviderRegistry([
      {
        id: 'agent-openrouter',
        displayName: 'Sandbox publish-order witness provider',
        kind: 'local',
        models: ['openai/gpt-5.2'],
      },
    ]),
  });

  let createEffectCalls = 0;
  let withdrawSandboxCalls = 0;
  const originalWithdrawSandboxObject = dispatch.objectExchange.withdrawSandboxObject;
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
    },
    wrapObjectExchange: (base) => ({
      ...base,
      readDesiredObject: (targetId, objectId, signal) =>
        dispatch.objectExchange.readDesiredObject(targetId, objectId, signal),
      async withdrawSandboxObject(request) {
        withdrawSandboxCalls += 1;
        return originalWithdrawSandboxObject(request);
      },
      async admitSandboxObject(request) {
        const admitted = await dispatch.objectExchange.admitSandboxObject(request);
        if (mode === 'fast-peer') {
          await Promise.resolve();
          const settled = trackExchangeReply(await peer.observeAndSettle('attempting'));
          if (settled.observedDesired && !effectEntered) {
            fastPeerSettledBeforeEffect = true;
          }
        }
        return admitted;
      },
      async startSandboxObject(request) {
        effectEntered = true;
        createEffectCalls += 1;
        const controller = new AbortController();
        const signal = request.signal
          ? AbortSignal.any([request.signal, controller.signal])
          : controller.signal;
        const draining = dispatch.objectExchange.startSandboxObject({
          ...request,
          signal,
        });
        void draining.catch(() => undefined);
        try {
          await vi.waitFor(async () => {
            const reply = trackExchangeReply(await peer.observeAndSettle('running'));
            if (reply.status !== 200 || peer.reportedPhase() !== 'running') {
              throw new Error(
                `Peer has not settled desired sandbox to running yet (status=${reply.status}, phase=${peer.reportedPhase()}).`
              );
            }
          });
          return await draining;
        } finally {
          controller.abort();
          await draining.catch(() => undefined);
        }
      },
    }),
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
    journalSpy?.mockRestore();
    executionAttemptSpy?.mockRestore();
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
            mode === 'fast-peer'
              ? '019af584-4101-7abc-8123-456789abcdef'
              : '019af584-4102-7abc-8123-456789abcdef',
          input: `Sandbox publish-order ${mode} witness`,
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
    return {
      kind: 'failed' as const,
      message: primary instanceof Error ? primary.message : String(primary),
    };
  };

  const outcome = await Promise.race([
    native.executor.launched.promise.then(() => ({ kind: 'running' as const }), describeFailure),
    native.executor.execution.then(() => ({ kind: 'finished-early' as const }), describeFailure),
  ]);

  const observedCreate = peer.observedCreate();
  const desiredBeforeCompletion = observedCreate
    ? await dispatch.objectExchange.readDesiredObject(target.targetId, observedCreate.sandboxId)
    : null;

  if (outcome.kind === 'running') {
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
    observedCreate,
    desiredBeforeCompletion,
    durableCreate,
    finalTurn,
    providerCreateCalls: peer.providerCreateCalls(),
    createEffectCalls,
    withdrawSandboxCalls,
    fastPeerSettledBeforeEffect,
    exchangeStatuses,
  };
}

// Owner: docs/core/fault-tolerance.md (Durable Execution), ENG-HOST-OBJECTS-1212, plan row fix-sandbox-publish-order-1216.
describe('FIX-SANDBOX-ORDER: Sandbox desired-object publish vs storage reservation and effect enqueue', () => {
  it('fast exchange peer settling sandbox.create immediately on publish reaches running once without withdrawal', async () => {
    const result = await runSandboxPublishOrderScenario('fast-peer');

    expect(result.observedCreate).not.toBeNull();
    expect(result.exchangeStatuses.every((status) => status === 200)).toBe(true);
    expect(result.providerCreateCalls).toBe(1);
    expect(result.createEffectCalls).toBeLessThanOrEqual(1);
    expect(result.withdrawSandboxCalls).toBe(0);
    expect(result.outcome).toEqual({ kind: 'running' });
    expect(result.desiredBeforeCompletion).toMatchObject({
      objectId: result.observedCreate!.sandboxId,
      kind: 'sandbox',
      want: 'run',
      lastStatus: expect.objectContaining({
        id: result.observedCreate!.sandboxId,
        kind: 'sandbox',
        phase: 'running',
      }),
    });
    expect(result.durableCreate).toMatchObject({
      originalKey: `create-settle:${result.observedCreate!.sandboxId}`,
      receiptDigest: result.observedCreate!.outcomeDigest,
    });
    expect(result.finalTurn).toMatchObject({
      agentId: 'agent_pi',
      status: 'completed',
    });
  });

  it('control: slow exchange peer settling sandbox.create after effect enqueue reaches running once without withdrawal', async () => {
    const result = await runSandboxPublishOrderScenario('slow-peer');

    expect(result.observedCreate).not.toBeNull();
    expect(result.exchangeStatuses.every((status) => status === 200)).toBe(true);
    expect(result.providerCreateCalls).toBe(1);
    expect(result.createEffectCalls).toBe(1);
    expect(result.withdrawSandboxCalls).toBe(0);
    expect(result.fastPeerSettledBeforeEffect).toBe(false);
    expect(result.outcome).toEqual({ kind: 'running' });
    expect(result.desiredBeforeCompletion).toMatchObject({
      objectId: result.observedCreate!.sandboxId,
      kind: 'sandbox',
      want: 'run',
      lastStatus: expect.objectContaining({
        id: result.observedCreate!.sandboxId,
        kind: 'sandbox',
        phase: 'running',
      }),
    });
    expect(result.durableCreate).toMatchObject({
      originalKey: `create-settle:${result.observedCreate!.sandboxId}`,
      receiptDigest: result.observedCreate!.outcomeDigest,
    });
    expect(result.finalTurn).toMatchObject({
      agentId: 'agent_pi',
      status: 'completed',
    });
  });
});
