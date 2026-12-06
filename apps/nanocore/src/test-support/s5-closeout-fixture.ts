/**
 * Shared S5 closeout and recovery fixture composed strictly from real landed producers,
 * real Boot classification/maintenance, and stock S3 HTTP/2 readiness and receipt routes.
 */
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { connect as connectHttp2, createServer as createHttp2Server } from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getRequestListener } from '@hono/node-server';
import { Hono } from 'hono';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { createApp, createDefaultWorkerControlGateway, prepareNanoHostOwner } from '../app.js';
import type { AuthVariables } from '../auth/middleware.js';
import {
  createNanoHostTransportSessionAuthority,
  readNanoHostPhysicalConnectionContext,
} from '../auth/nanohost-transport-session.js';
import { bindBootNanoHostAttemptRecovery } from '../bootstrap/nanohost-recovery.js';
import { loadRuntimeConfig } from '../config/runtime-config.js';
import { ProviderRegistry } from '../providers/registry.js';
import {
  listOpenSchedulerExecutionAttempts,
  requireSchedulerExecutionAttempt,
} from '../runtime/execution-attempt-records.js';
import {
  classifyNanoHostAttemptsAfterRestart,
  runNanoHostAttemptRecoveryMaintenance,
} from '../runtime/nanohost-attempt-recovery.js';
import { bindCreateReceiptRecovery } from '../runtime/nanohost-create-settlement.js';
import { getNanoHostRuntimeTarget } from '../runtime/nanohost-runtime-target-records.js';
import {
  createNanoHostSessionDispatch,
  type NanoHostSessionEffectRequest,
  registerNanoHostSessionEffectRoutes,
  registerNanoHostSessionSemanticRoutes,
} from '../runtime/nanohost-session-dispatch.js';
import { createConfiguredWorkerLifecycleRuntime } from '../runtime/turn-executor-factory.js';
import {
  getWorkerBackendSession,
  listWorkerBackendSessions,
} from '../runtime/worker-backend-sessions.js';
import { listWorkerStorageBindings } from '../runtime/worker-storage-binding-records.js';
import { terminalizeGovernedWorkerTurn } from '../runtime/worker-turn-failure.js';
import { requireSchedulerExecutionAttemptAdmissionContext } from '../scheduler-records.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import { readDataRootLayoutMarker } from '../storage/fs-layout.js';
import { transitionAdmittedNanoHostRuntimeTarget } from '../storage/nanohost-transport-owner.js';
import { recordWorkspaceOwnerMembership } from '../workspace-membership.js';
import {
  openAdmittedTestNanoHost,
  readAdmittedTestNanoHost,
  testNanoHostRecoveryJoins,
} from './admitted-nanohost.js';
import { createTestAgentSetup, createTestGatewayConfig } from './agent-environment.js';
import { DEMO_THREAD_ID, DEMO_WORKSPACE_ID, seedDemoWorkspace } from './demo-store.js';
import { ensureLocalUser, FIXTURE_LOCAL_USER_ID } from './local-user.js';
import {
  admitTestNativeEnvironmentForRoot,
  recordTestNativeRuntimeTarget,
} from './native-environment.js';
import { createNativeTaskAdmissionFixture } from './native-task-admission.js';
import { operationRequest } from './operation-request.js';
import { TEST_WORKER_RELEASE_IDENTITY } from './release-identity.js';
import { stockCreateReceipt, TEST_CREATE_RECEIPT_STORE_ID } from './stock-nanohost-peer.js';
import {
  createTestCoreDb,
  createTestStore,
  disposeTestStore,
  shutdownTestStoreWorker,
} from './store.js';

export const S5_RECEIPT_STORE_ID = TEST_CREATE_RECEIPT_STORE_ID;
export const S5_HEPOCH_E1 = 'hepoch_019af587-0001-7abc-8123-456789abcdef';
export const S5_HEPOCH_E2 = 'hepoch_019af587-0002-7abc-8123-456789abcdef';
export const S5_HEPOCH_E3 = 'hepoch_019af587-0003-7abc-8123-456789abcdef';
export const S5_SBXI_ONE = 'sbxi_019af587-0001-7abc-8123-456789abcdef';
export const S5_SBXI_TWO = 'sbxi_019af587-0002-7abc-8123-456789abcdef';

/**
 * Default placement effect responder for `actualWorker` tests that want to intercept specific
 * Harness ops or pre-bridge effects without re-implementing image/sandbox/bridge handshakes.
 */
export function createStockPlacementEffectHandler(
  getPhysicalEpoch: () => string,
  overrides: {
    onBridgeOpen?: (request: NanoHostSessionEffectRequest) => Promise<unknown>;
    onSandboxDelete?: (request: NanoHostSessionEffectRequest) => Promise<unknown>;
  } = {}
) {
  return async (request: NanoHostSessionEffectRequest): Promise<unknown> => {
    if (request.kind === 'image.acquire') return { digest: request.input.imageReference };
    if (request.kind === 'image.inspect')
      return {
        releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
        digest: request.input.imageDigest,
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
    if (request.kind === 'sandbox.create') {
      return stockCreateReceipt(request.input, getPhysicalEpoch()).consumer;
    }
    if (request.kind === 'bridge.open') {
      if (overrides.onBridgeOpen) return overrides.onBridgeOpen(request);
      return { accepted: true, integrationReady: true, state: 'open' };
    }
    if (request.kind === 'reference.import')
      return {
        state: 'imported',
        ...(request.input.slot === 'runtime-credential' ||
        request.input.slot === 'runtime-credential-replace'
          ? {
              credentialProtection: {
                ephemeral: true,
                outsideRetainedStorage: true,
                excludedFromCapture: true,
                excludedFromExport: true,
              },
            }
          : {}),
      };
    if (request.kind === 'workspace.collect')
      return request.input.mode === 'baseline'
        ? {
            requestId: request.requestId,
            outcome: 'baseline',
            head: {
              tree: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
              manifest: 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391',
            },
          }
        : { requestId: request.requestId, outcome: 'no_new_head', unstable: false };
    if (request.kind === 'bridge.close') {
      if (request.cleanupCarriage && request.requestId) {
        request.cleanupCarriage.admit({ kind: request.kind, requestId: request.requestId });
      }
      return { state: 'closed' };
    }
    if (request.kind === 'sandbox.delete') {
      if (request.cleanupCarriage && request.requestId) {
        request.cleanupCarriage.admit({ kind: request.kind, requestId: request.requestId });
      }
      if (overrides.onSandboxDelete) return overrides.onSandboxDelete(request);
      return { state: 'deleted', sandboxId: request.input.sandboxId };
    }
    throw new Error(`Unexpected placement effect in S5 actualWorker fixture: ${request.kind}`);
  };
}

/**
 * Isolates fixture setup and teardown outside `it.fails` so setup failures fail loudly
 * and never satisfy the expected-failure assertion.
 */
export function s5RedWitness<Context>(
  name: string,
  setup: (registerCleanup: (fn: () => Promise<void>) => void) => Promise<Context>,
  decide: (context: Context) => Promise<void> | void,
  declaredSkip?: string
): void {
  const suite = declaredSkip ? describe.skip : describe;
  suite(declaredSkip ? `${name} [DECLARED SKIP: ${declaredSkip}]` : name, () => {
    let context: Context;
    const cleanups: Array<() => Promise<void>> = [];
    beforeAll(async () => {
      context = await setup((fn) => {
        cleanups.push(fn);
      });
    }, 30_000);
    afterAll(async () => {
      for (const fn of cleanups.reverse()) {
        await fn();
      }
    }, 30_000);
    const check = declaredSkip ? it : it.fails;
    check(
      'satisfies the S5 deciding invariant',
      async () => {
        await decide(context);
      },
      30_000
    );
  });
}

/** Opens a real Core App + real createNativeTaskAdmissionFixture on a disposable root. */
export async function createS5LiveCoreFixture(
  registerCleanup: (fn: () => Promise<void>) => void,
  seed: string,
  optionsOrFactory:
    | Parameters<typeof createNativeTaskAdmissionFixture>[2]
    | ((
        getPhysicalEpoch: () => string
      ) => Parameters<typeof createNativeTaskAdmissionFixture>[2]) = {}
) {
  const dataRoot = mkdtempSync(join(tmpdir(), `openkit-s5-${seed}-`));
  const coreDb = createTestCoreDb(dataRoot);
  const store = createTestStore({ dataRoot });
  ensureLocalUser(coreDb);
  await seedDemoWorkspace(store, FIXTURE_LOCAL_USER_ID, []);
  recordWorkspaceOwnerMembership({
    coreDb,
    ownerUserId: FIXTURE_LOCAL_USER_ID,
    workspaceId: DEMO_WORKSPACE_ID,
  });
  const setup = createTestAgentSetup({ requiredCapabilities: [] });
  await openAdmittedTestNanoHost(coreDb);
  await admitTestNativeEnvironmentForRoot(coreDb, setup.manifest);
  // Align identityId with targetId ('target_local') because registerNanoHostSessionSemanticRoutes
  // addresses the durable RuntimeTarget row by `nanoHostConfig.identityId`.
  await recordTestNativeRuntimeTarget(coreDb, 'target_local', { identityId: 'target_local' });

  const getPhysicalEpoch = () => {
    const target = readAdmittedTestNanoHost(coreDb, (db) =>
      getNanoHostRuntimeTarget({ sqlite: db }, 'target_local')
    );
    if (!target?.physicalEpoch) {
      throw new Error('Missing admitted RuntimeTarget physicalEpoch.');
    }
    return target.physicalEpoch;
  };
  const options =
    typeof optionsOrFactory === 'function' ? optionsOrFactory(getPhysicalEpoch) : optionsOrFactory;

  const native = await createNativeTaskAdmissionFixture(coreDb, store, options);
  const fileAdmission = new FileStorageAdmission(dataRoot, () => 0n);
  const nanoHostStorage = await prepareNanoHostOwner(coreDb, { enabled: () => true });
  if (nanoHostStorage.state !== 'ready') {
    throw new Error(`NanoHost admission unavailable: ${nanoHostStorage.reason}`);
  }
  const app = createApp({
    coreDb,
    dataRoot,
    store,
    turnExecutor: native.executor,
    fileAdmission,
    localUserId: FIXTURE_LOCAL_USER_ID,
    nanoHostStorage,
    agentManifests: [setup.manifest],
    gatewayConfig: createTestGatewayConfig(),
    providerRegistry: new ProviderRegistry([
      {
        defaultModel: 'openai/gpt-5.2',
        displayName: 'S5 witness inference provider',
        id: 'agent-openrouter',
        kind: 'local',
        models: ['openai/gpt-5.2'],
      },
    ]),
    openKitConfig: { defaults: { defaultAgentId: setup.manifest.id } },
  });

  let closed = false;
  registerCleanup(async () => {
    if (!closed) {
      closed = true;
      await native.restore();
      await disposeTestStore(dataRoot, coreDb);
    }
  });

  return {
    app,
    dataRoot,
    setup,
    get coreDb() {
      return coreDb;
    },
    get store() {
      return store;
    },
    get native() {
      return native;
    },
    async startTask(
      requestId: string,
      input: string,
      workspaceId = DEMO_WORKSPACE_ID,
      threadId = DEMO_THREAD_ID
    ) {
      const response = await app.request(
        ...operationRequest(
          'task.start',
          { workspaceId, threadId },
          { body: JSON.stringify({ requestId, input }) }
        )
      );
      if (response.status !== 202) {
        throw new Error(`task.start returned ${response.status}: ${await response.text()}`);
      }
      const json = (await response.json()) as { turn: { id: string } };
      return json.turn.id;
    },
    async interruptTurn(
      requestId: string,
      turnId: string,
      workspaceId = DEMO_WORKSPACE_ID,
      threadId = DEMO_THREAD_ID
    ) {
      return app.request(
        ...operationRequest(
          'turn.interrupt',
          { workspaceId, threadId, turnId },
          { body: JSON.stringify({ requestId }) }
        )
      );
    },
    readOpenAttempts() {
      return listOpenSchedulerExecutionAttempts(coreDb);
    },
    readBackendSessions() {
      return readAdmittedTestNanoHost(coreDb, (db) => listWorkerBackendSessions({ sqlite: db }));
    },
    readStorageBindings(workspaceId = DEMO_WORKSPACE_ID) {
      return readAdmittedTestNanoHost(coreDb, (db) =>
        listWorkerStorageBindings({ sqlite: db }, { authorizeContributor: () => true, workspaceId })
      );
    },
    /** Stops the live Core controller (simulating crash) without deleting the data root. */
    async crashCore() {
      await native.restore();
      await shutdownTestStoreWorker();
      closed = true;
    },
    /** Opens a fresh cold Core process over the same data root with real Boot and stock S3 H2 routes. */
    async openColdCore(registerColdCleanup: (fn: () => Promise<void>) => void) {
      return createS5ColdCoreRecovery(dataRoot, registerColdCleanup);
    },
  };
}

/**
 * Cold Core recovery harness over an existing data root: runs real `classifyNanoHostAttemptsAfterRestart`
 * and `runNanoHostAttemptRecoveryMaintenance` with real stock S3 HTTP/2 transport routes.
 */
export async function createS5ColdCoreRecovery(
  dataRoot: string,
  registerCleanup: (fn: () => Promise<void>) => void
) {
  const coreDb = createTestCoreDb(dataRoot);
  const store = createTestStore({ dataRoot });
  const nanoHostStorage = await openAdmittedTestNanoHost(coreDb);
  const authority = createNanoHostTransportSessionAuthority();
  const dispatch = createNanoHostSessionDispatch({
    readCreateReceiptRecovery: bindCreateReceiptRecovery(() => nanoHostStorage.value.owner),
    coreDb,
    sessionAuthority: authority,
    nativeStorage: nanoHostStorage,
  });
  const stoppedProcess = new AbortController();
  const runtime = createConfiguredWorkerLifecycleRuntime({
    coreDb,
    env: {},
    nanoHostSessionDispatch: {
      ...dispatch,
      effect(connectionOrRequest: object, carriedRequest?: NanoHostSessionEffectRequest) {
        const request = carriedRequest ?? (connectionOrRequest as NanoHostSessionEffectRequest);
        const signal = request.signal
          ? AbortSignal.any([request.signal, stoppedProcess.signal])
          : stoppedProcess.signal;
        return carriedRequest
          ? dispatch.effect(connectionOrRequest, { ...request, signal })
          : dispatch.effect({ ...request, signal });
      },
    },
    readRuntimeConfig: () => loadRuntimeConfig(coreDb.dataRoot),
    releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
    store,
    workerControlGateway: createDefaultWorkerControlGateway(coreDb, undefined, nanoHostStorage),
    nanoHostRecovery: testNanoHostRecoveryJoins(nanoHostStorage),
  });
  const recovery = {
    admittedNanoHostRecovery: {
      state: 'ready' as const,
      value: bindBootNanoHostAttemptRecovery(
        nanoHostStorage.value.owner,
        {
          coreDb,
          reconcileAcceptedFinalStatus: runtime.reconcileAcceptedFinalStatus,
        },
        {
          isTurnExecutionActive: runtime.isTurnExecutionActive,
          cleanupClaimedBackendSession: runtime.cleanupClaimedBackendSession,
          restoreClaimedCleanupResult: runtime.restoreClaimedCleanupResult,
          inspectIdleCleanup: (identity) =>
            runtime.executionReconciler.inspectIdleCleanup(identity),
          commitPhysicalTransition: (transition, authorize) =>
            nanoHostStorage.value.owner.classifyRecovery(
              transition,
              authorize ? { authorize } : undefined
            ),
          commitOrphanAudit: nanoHostStorage.value.owner.commitOrphanAudit,
          commitOrphanRetirement: (retirement, audit) =>
            nanoHostStorage.value.owner.classifyRecovery({ ...retirement, audit }),
        }
      ),
    },
    executionBackend: runtime.turnExecutor.executionBackend!,
    cleanupBackendSession: runtime.cleanupBackendSession,
    firstClaimedCleanupOperation: runtime.firstClaimedCleanupOperation,
    ...(runtime.cleanupPreparation ? { cleanupPreparation: runtime.cleanupPreparation } : {}),
    ...(runtime.releaseRecoveryScopes
      ? { releaseRecoveryScopes: runtime.releaseRecoveryScopes }
      : {}),
    awaitPreparedBackendCleanup: runtime.awaitPreparedBackendCleanup,
    reconcileExecutions: () => runtime.executionReconciler.runOnce(),
    prepareBackendCleanup: runtime.prepareBackendCleanup,
    restoreBackendSession: runtime.restoreBackendSession,
    reconcileAcceptedFinalStatus: runtime.reconcileAcceptedFinalStatus,
    isTurnExecutionActive: runtime.isTurnExecutionActive,
    store,
    projectRecoveredTurn: async (subject: {
      attemptId: string;
      agentSessionId: string | null;
      turnId: string;
      terminalCause?: string | null;
    }) => {
      const admission = requireSchedulerExecutionAttemptAdmissionContext(coreDb, subject.attemptId);
      const anchored = 'state' in subject;
      const original = store.getTurnById(subject.turnId);
      const alreadyFailed = original.status === 'failed' && original.error && original.completedAt;
      const result = await terminalizeGovernedWorkerTurn({
        agentSessionId: subject.agentSessionId,
        completedAt: alreadyFailed ? original.completedAt! : new Date().toISOString(),
        errorCode:
          (alreadyFailed ? original.error?.code : null) ?? 'worker_governance_restart_recovery',
        message: alreadyFailed
          ? original.error!.message
          : anchored
            ? 'Worker execution was interrupted during scheduler recovery.'
            : 'Worker execution stopped during scheduler recovery.',
        outcome: anchored && !alreadyFailed ? 'interrupted' : 'failed',
        requestId: admission.requestId,
        store,
        turnId: subject.turnId,
      });
      if (result.status !== 'interrupted' && result.status !== 'failed') {
        throw new Error(`Recovery projection returned ${result.status}.`);
      }
      return { status: result.status };
    },
  };

  const deploymentId = readDataRootLayoutMarker(dataRoot).deploymentId;
  const target = {
    deploymentId,
    identityId: 'target_local',
    targetId: 'target_local',
  };
  const app = new Hono<{ Variables: AuthVariables }>();
  registerNanoHostSessionEffectRoutes({ app, dispatch });
  registerNanoHostSessionSemanticRoutes({
    releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
    app,
    coreDb,
    dispatch,
    nanoHostConfig: target,
    nativeStorage: nanoHostStorage,
  });
  const listener = getRequestListener(app.fetch);
  let physical: object | undefined;
  let generation = 0;
  let client: ReturnType<typeof connectHttp2> | undefined;
  const server = createHttp2Server((request, response) => {
    if (!physical) {
      physical = readNanoHostPhysicalConnectionContext(request)!;
      authority.admit({
        connectionGeneration: generation,
        identityId: target.identityId,
        physicalConnection: physical,
      });
    }
    void listener(request, response);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Missing S5 cold Core listen address.');
  }
  const origin = `http://127.0.0.1:${address.port}`;

  const post = async (path: string, body: unknown) => {
    if (!client) throw new Error('S5 cold Core has no connected H2 client.');
    const stream = client.request({
      ':method': 'POST',
      ':path': path,
      'content-type': 'application/json',
    });
    const response = once(stream, 'response');
    stream.end(JSON.stringify(body));
    const [headers] = await response;
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    return { status: Number(headers[':status']), body: Buffer.concat(chunks).toString() };
  };

  const connectAndReady = async (physicalEpoch: string, receiptStoreId = S5_RECEIPT_STORE_ID) => {
    if (physical) authority.closePhysicalConnection(physical);
    client?.destroy();
    physical = undefined;
    const allocated = await transitionAdmittedNanoHostRuntimeTarget(nanoHostStorage.value, {
      kind: 'allocate',
      ...target,
      observedAt: new Date().toISOString(),
    });
    if (allocated.state !== 'ready' || !allocated.value) {
      throw new Error(
        `Failed to allocate cold Core RuntimeTarget generation: ${JSON.stringify(allocated)}`
      );
    }
    generation = allocated.value.connectionGeneration;
    client = connectHttp2(origin);
    return post('/api/nanohost/transport/session/readiness', {
      physicalEpoch,
      receiptStoreId,
    });
  };

  const stop = async () => {
    if (stoppedProcess.signal.aborted) return;
    if (physical) authority.closePhysicalConnection(physical);
    client?.destroy();
    stoppedProcess.abort(new Error('S5 cold Core fixture stopped.'));
    await runtime.executionReconciler.stop().catch(() => undefined);
    if (server.listening) server.close();
  };
  registerCleanup(async () => {
    await stop();
    await disposeTestStore(dataRoot, coreDb);
  });

  return {
    coreDb,
    store,
    runtime,
    dispatch,
    recovery,
    target,
    get generation() {
      return generation;
    },
    async crashCore() {
      await stop();
      await shutdownTestStoreWorker();
      if (coreDb.sqlite.open) coreDb.sqlite.close();
    },
    boot: () => classifyNanoHostAttemptsAfterRestart(coreDb, recovery),
    maintenance: () =>
      runNanoHostAttemptRecoveryMaintenance(coreDb, recovery).catch(() => undefined),
    maintenanceRaw: () => runNanoHostAttemptRecoveryMaintenance(coreDb, recovery),
    connectAndReady,
    post,
    readAttempt(attemptId: string) {
      return requireSchedulerExecutionAttempt(coreDb, attemptId);
    },
    readBackendSession(attemptId: string) {
      return readAdmittedTestNanoHost(coreDb, (db) =>
        getWorkerBackendSession({ sqlite: db }, attemptId)
      );
    },
    readStorageBindings(workspaceId = DEMO_WORKSPACE_ID) {
      return readAdmittedTestNanoHost(coreDb, (db) =>
        listWorkerStorageBindings({ sqlite: db }, { authorizeContributor: () => true, workspaceId })
      );
    },
  };
}
