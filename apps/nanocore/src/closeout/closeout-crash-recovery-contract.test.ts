import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync } from 'node:fs';
import {
  type ClientHttp2Session,
  connect as connectHttp2,
  createServer as createHttp2Server,
  type IncomingHttpHeaders,
  type ServerHttp2Session,
} from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { getRequestListener } from '@hono/node-server';
import { buildWorkerCanonicalTerminalEventRecord as terminalEvent } from '@openkit/worker-protocol';
import { describe, expect, it, vi } from 'vitest';
import {
  createApp,
  createDefaultWorkerControlGateway,
  settlePreparedNanoHostImage,
} from '../app.js';
import {
  createNanoHostTransportSessionAuthority,
  readNanoHostPhysicalConnectionContext,
} from '../auth/nanohost-transport-session.js';
import { bindBootNanoHostAttemptRecovery } from '../bootstrap/nanohost-recovery.js';
import { loadRuntimeConfig } from '../config/runtime-config.js';
import { ProviderRegistry } from '../providers/registry.js';
import { closeRetrievalServices } from '../retrieval-service.js';
import {
  listOpenSchedulerExecutionAttempts,
  requireSchedulerExecutionAttempt,
} from '../runtime/execution-attempt-records.js';
import {
  classifyNanoHostAttemptsAfterRestart,
  runNanoHostAttemptRecoveryMaintenance,
} from '../runtime/nanohost-attempt-recovery.js';
import { bindCreateReceiptRecovery } from '../runtime/nanohost-create-settlement.js';
import {
  createNanoHostEffectRequest,
  nanoHostSandboxId,
} from '../runtime/nanohost-effect-identity.js';
import { NanoHostCleanupFencePendingError } from '../runtime/nanohost-runtime-target.js';
import {
  createProductionNanoHostSessionDispatch,
  type NanoHostEffectOperation,
  type NanoHostSessionEffectRequest,
} from '../runtime/nanohost-session-dispatch.js';
import { subscribeSchedulerCapacityWake } from '../runtime/scheduler-capacity-wake.js';
import { getSchedulerPreparationClaims } from '../runtime/scheduler-dispatch-loop.js';
import { startSchedulerDispatchRetryService } from '../runtime/scheduler-dispatch-service.js';
import {
  runSchedulerRecoveryMaintenance,
  runSchedulerRestartRecovery,
} from '../runtime/scheduler-restart-recovery.js';
import { createConfiguredWorkerLifecycleRuntime } from '../runtime/turn-executor-factory.js';
import { createWorkerEnvironmentRuntimeEffects } from '../runtime/worker-environment-runtime-effects.js';
import { projectWorkerReleaseIdentity } from '../runtime/worker-release-identity.js';
import { terminalizeGovernedWorkerTurn } from '../runtime/worker-turn-failure.js';
import {
  listSchedulerAdmissionEntriesForWorkspace,
  requireSchedulerExecutionAttemptAdmissionContext,
} from '../scheduler-records.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import { readDataRootLayoutMarker } from '../storage/fs-layout.js';
import { transitionAdmittedNanoHostRuntimeTarget } from '../storage/nanohost-transport-owner.js';
import {
  openAdmittedTestNanoHost,
  testNanoHostRecoveryJoins,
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
import { admitTestNativeEnvironmentForRoot } from '../test-support/native-environment.js';
import { operationRequest } from '../test-support/operation-request.js';
import { TEST_WORKER_RELEASE_IDENTITY } from '../test-support/release-identity.js';
import {
  stockCreateReceipt,
  TEST_CREATE_RECEIPT_STORE_ID,
  TEST_NANOHOST_PHYSICAL_EPOCH,
} from '../test-support/stock-nanohost-peer.js';
import {
  closeTestCoreDb,
  createTestCoreDb,
  createTestStore,
  disposeTestStore,
  shutdownTestStoreWorker,
} from '../test-support/store.js';
import { createVaultGrant } from '../vault/vault-grants.js';
import { createVaultReference } from '../vault/vault-references.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import { listVaultInjectionReceipts } from '../vault-injection-receipts.js';
import { recordWorkspaceOwnerMembership } from '../workspace-membership.js';

const HEPOCH_E1 = TEST_NANOHOST_PHYSICAL_EPOCH;
const HEPOCH_E2 = 'hepoch_019af585-0000-7abc-8123-456789abcdef';
const HEPOCH_E3 = 'hepoch_019af586-0000-7abc-8123-456789abcdef';
const REQ = (suffix: string) => `019af596-0000-7000-8000-${suffix.padStart(12, '0')}`;

interface WireReply {
  readonly status: number;
  readonly headers: IncomingHttpHeaders & Record<string, string | string[] | undefined>;
  readonly body: Buffer;
}

interface ObservedCreate {
  readonly requestId: string;
  readonly incarnationId: string;
  readonly sandboxId: string;
  readonly backendSessionId: string;
  readonly leaseId: string;
  readonly packageSnapshotId: string;
  readonly sandboxBindingRef: string;
  readonly sandboxIntegrationBindingRef: string;
  readonly storage: {
    readonly storageRef: string;
    readonly scopeDigest: string;
    readonly attachmentGeneration: number;
    readonly layoutDigest: string | null;
    readonly targets: ReadonlyArray<{
      readonly target: string;
      readonly volumeRef: string;
      readonly initialized: boolean;
    }>;
  };
}

interface ObservedDeleteCommand {
  readonly requestId: string;
  readonly incarnationId: string;
  readonly sandboxId: string;
  readonly originHeader: string | undefined;
}

function computeCreatorDeleteId(created: ObservedCreate): string {
  return createNanoHostEffectRequest(
    {
      backendSessionId: created.backendSessionId,
      packageSnapshotId: created.packageSnapshotId,
    },
    created.leaseId,
    'sandbox.delete',
    { sandboxId: created.sandboxId }
  ).requestId!;
}

async function h2PostJson(
  client: ClientHttp2Session,
  path: string,
  payload: unknown,
  extraHeaders: Readonly<Record<string, string>> = {}
): Promise<WireReply> {
  const raw = Buffer.from(JSON.stringify(payload), 'utf8');
  const stream = client.request({
    ':method': 'POST',
    ':path': path,
    'content-type': 'application/json',
    'content-length': String(raw.byteLength),
    ...extraHeaders,
  });
  const response = once(stream, 'response');
  stream.end(raw);
  const [headers] = (await response) as [
    IncomingHttpHeaders & Record<string, string | string[] | undefined>,
  ];
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return {
    status: Number(headers[':status']),
    headers,
    body: Buffer.concat(chunks),
  };
}

async function h2PostBytes(
  client: ClientHttp2Session,
  path: string,
  payload: Buffer,
  headersToSend: Readonly<Record<string, string>>
): Promise<WireReply> {
  const stream = client.request({
    ':method': 'POST',
    ':path': path,
    'content-type': 'application/octet-stream',
    'content-length': String(payload.byteLength),
    ...headersToSend,
  });
  const response = once(stream, 'response');
  stream.end(payload);
  const [headers] = (await response) as [
    IncomingHttpHeaders & Record<string, string | string[] | undefined>,
  ];
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return {
    status: Number(headers[':status']),
    headers,
    body: Buffer.concat(chunks),
  };
}

interface CrashHostState {
  currentEpoch: string;
  creates: ObservedCreate[];
  deletes: ObservedDeleteCommand[];
  storageInspections: Array<{
    readonly requestId: string;
    readonly storageRef: string;
    readonly attachmentGeneration: number;
  }>;
  harnessCommands: Array<{
    readonly incarnationId: string;
    readonly operation: string;
    readonly operationId: string;
    readonly sequence: number;
    readonly agentSessionId: string;
  }>;
  activeBridge: {
    incarnationId: string;
    sandboxBindingRef: string;
    sandboxIntegrationBindingRef: string;
  } | null;
  bindings: Map<
    string,
    Map<string, { state: string; turnId: string | null; nativeHandleReady: boolean }>
  >;
  launchedTurns: Map<
    string,
    {
      readonly turnId: string;
      readonly incarnationId: string;
      readonly workspaceId: string;
      readonly threadId: string;
      readonly agentSessionId: string;
      readonly packageSnapshotId: string;
      readonly workerControlToken: string;
    }
  >;
  reportedTurns: Map<
    string,
    {
      readonly lineage: {
        readonly agentSessionId: string;
        readonly packageSnapshotId: string;
        readonly requestId: string | null;
        readonly workspaceId: string;
        readonly threadId: string;
        readonly turnId: string;
      };
      readonly status: 'completed' | 'failed';
      readonly stopReason: 'completed' | 'error';
      readonly text: string;
    }
  >;
  interceptSandboxDelete: 'auto' | 'drop-reply' | 'hold';
  storageInspectMode: 'available' | 'fail' | 'hold';
  holdHarnessPoll: boolean;
}

function createCrashHostState(): CrashHostState {
  return {
    currentEpoch: HEPOCH_E1,
    creates: [],
    deletes: [],
    storageInspections: [],
    harnessCommands: [],
    activeBridge: null,
    bindings: new Map(),
    launchedTurns: new Map(),
    reportedTurns: new Map(),
    interceptSandboxDelete: 'auto',
    storageInspectMode: 'available',
    holdHarnessPoll: false,
  };
}

interface CrashCutOptions {
  readonly dropNextDeleteResultAck?: {
    onCommitted: () => void;
  };
  readonly faultBeforeSeal?: () => boolean;
  readonly faultAfterCover?: () => boolean;
  readonly faultBeforeScopeRelease?: () => boolean;
  readonly vaultMasterKeyHex?: string;
  readonly vaultGrantId?: string | null;
}

async function openCrashRecoveryNode(input: {
  readonly dataRoot: string;
  readonly host: CrashHostState;
  readonly freshRoot: boolean;
  readonly cuts?: CrashCutOptions;
}) {
  const { dataRoot, host, freshRoot, cuts } = input;
  const coreDb = createTestCoreDb(dataRoot);
  const store = createTestStore({ dataRoot });

  const vaultUnlockState = cuts?.vaultMasterKeyHex
    ? createVaultUnlockState({
        backendKind: 'encrypted-file',
        storeDir: join(dataRoot, 'vault'),
      })
    : undefined;
  if (vaultUnlockState && cuts?.vaultMasterKeyHex) {
    vaultUnlockState.unlock({ masterKey: Buffer.from(cuts.vaultMasterKeyHex, 'hex') });
  }

  let provisionedGrantId: string | null = cuts?.vaultGrantId ?? null;
  if (freshRoot && vaultUnlockState && !provisionedGrantId) {
    ensureLocalUser(coreDb);
    await seedDemoWorkspace(store, FIXTURE_LOCAL_USER_ID, []);
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: FIXTURE_LOCAL_USER_ID,
      workspaceId: DEMO_WORKSPACE_ID,
    });
    const referenceId = testEntityId('vault', `w1-6-${randomUUID()}`);
    const grantId = testEntityId('grant', `w1-6-${randomUUID()}`);
    vaultUnlockState.backend().store({
      referenceId,
      material: `w1-6-secret-${randomUUID()}`,
      metadata: { ownerScope: 'workspace', workspaceId: DEMO_WORKSPACE_ID },
    });
    await createVaultReference(coreDb, {
      referenceId,
      ownerScope: 'workspace',
      workspaceId: DEMO_WORKSPACE_ID,
      displayName: 'S5 W1-6 runtime-file secret',
      secretKind: 'opaque',
      backendKind: 'encrypted-file',
      backendLocator: `encrypted-file://workspace/${DEMO_WORKSPACE_ID}/vault/${referenceId}`,
    });
    await createVaultGrant(coreDb, {
      grantId,
      vaultReferenceId: referenceId,
      ownerScope: 'workspace',
      workspaceId: DEMO_WORKSPACE_ID,
      lifetime: 'workspace',
      allowedInjectionPaths: ['runtime-file'],
    });
    provisionedGrantId = grantId;
  }

  let activeGrantId: string | null = provisionedGrantId;
  const buildSetup = (grantId: string | null) =>
    createTestAgentSetup({
      requiredCapabilities: [],
      credentialDeclarations: grantId
        ? [
            {
              id: 'mounted',
              requirementId: 'mounted',
              vaultGrantId: grantId,
              visibility: 'runtime-file',
              targetPath: '/sandbox/w1-6-credential',
            },
          ]
        : [],
    });

  const initialSetup = buildSetup(activeGrantId);
  let nanoHostStorage: Awaited<ReturnType<typeof openAdmittedTestNanoHost>>;
  if (freshRoot) {
    if (!vaultUnlockState) {
      ensureLocalUser(coreDb);
      await seedDemoWorkspace(store, FIXTURE_LOCAL_USER_ID, []);
      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId: FIXTURE_LOCAL_USER_ID,
        workspaceId: DEMO_WORKSPACE_ID,
      });
    }
    nanoHostStorage = await admitTestNativeEnvironmentForRoot(coreDb, initialSetup.manifest);
  } else {
    nanoHostStorage = await openAdmittedTestNanoHost(coreDb);
  }

  const realOwner = nanoHostStorage.value.owner;
  const wrappedOwner: typeof realOwner = {
    ...realOwner,
    async harnessLifecycle(mutation) {
      if (mutation.kind === 'sandbox.seal-stopped-ingress' && cuts?.faultBeforeSeal?.()) {
        throw new Error('Controlled Core crash after Workspace Stop retention before Native seal.');
      }
      const result = await realOwner.harnessLifecycle(mutation);
      if (mutation.kind === 'worker-retirement.cover' && cuts?.faultAfterCover?.()) {
        throw new Error('Controlled Core crash after Native M6 cover before O18 peer ACK.');
      }
      return result;
    },
    async releaseTerminalScopes(attemptId, fenceRef, mode) {
      if (cuts?.faultBeforeScopeRelease?.()) {
        throw new Error(
          'Controlled Core crash after O18 physical-cleaned before scope-release ACK.'
        );
      }
      return realOwner.releaseTerminalScopes(attemptId, fenceRef, mode);
    },
  };
  const wrappedNanoHostStorage = {
    ...nanoHostStorage,
    value: {
      ...nanoHostStorage.value,
      owner: wrappedOwner,
    },
  };

  const deploymentId = readDataRootLayoutMarker(dataRoot).deploymentId;
  const target = { deploymentId, identityId: 'target_local', targetId: 'target_local' };
  const authority = createNanoHostTransportSessionAuthority();
  const fileAdmission = new FileStorageAdmission(dataRoot, () => 0n);
  const rawDispatch = createProductionNanoHostSessionDispatch({
    coreDb,
    fileAdmission,
    nativeStorage: wrappedNanoHostStorage,
    readCreateReceiptRecovery: bindCreateReceiptRecovery(() => wrappedOwner),
    sessionAuthority: authority,
    settlePreparedImage: (imageInput) =>
      settlePreparedNanoHostImage(coreDb, wrappedNanoHostStorage, imageInput),
  });

  let crashed = false;
  const stopped = new AbortController();
  const dispatch = {
    ...rawDispatch,
    effect(connectionOrRequest: object, carriedRequest?: NanoHostSessionEffectRequest) {
      const request = carriedRequest ?? (connectionOrRequest as NanoHostSessionEffectRequest);
      const signal = request.signal
        ? AbortSignal.any([request.signal, stopped.signal])
        : stopped.signal;
      const effectPromise = carriedRequest
        ? rawDispatch.effect(connectionOrRequest, { ...request, signal })
        : rawDispatch.effect({ ...request, signal });
      return effectPromise.catch((error) => {
        if (crashed) throw new NanoHostCleanupFencePendingError();
        throw error;
      });
    },
  };

  const workerControlGateway = createDefaultWorkerControlGateway(
    coreDb,
    undefined,
    wrappedNanoHostStorage
  );
  const providerRegistry = new ProviderRegistry([
    {
      defaultModel: 'openai/gpt-5.2',
      displayName: 'S5 W1-6 wire provider',
      id: 'agent-openrouter',
      kind: 'local',
      models: ['openai/gpt-5.2'],
    },
  ]);
  const gatewayConfig = createTestGatewayConfig();
  const readRuntimeConfig = () => {
    const manifest = buildSetup(activeGrantId).manifest;
    return {
      ...loadRuntimeConfig(dataRoot),
      agentManifests: [manifest],
      gatewayConfig,
      providerRegistry,
      openKitConfig: {
        defaults: { defaultAgentId: manifest.id },
        nanohost: {
          bind: { host: '127.0.0.1', port: 17672 },
          credentialRef: 's5-w1-6-fixture',
          deploymentId,
          identityId: target.identityId,
          maxActiveTurnsPerSandbox: 1,
          rendezvousUrl: 'https://localhost:17672',
        },
      },
    };
  };

  const baseJoins = testNanoHostRecoveryJoins(wrappedNanoHostStorage);
  const nanoHostRecovery = {
    ...baseJoins,
    releaseTerminalScopes: wrappedOwner.releaseTerminalScopes,
  };
  const workerLifecycleRuntime = createConfiguredWorkerLifecycleRuntime({
    coreDb,
    env: {},
    fileAdmission,
    nanoHostRecovery,
    nanoHostSessionDispatch: dispatch,
    readRuntimeConfig,
    releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
    store,
    ...(vaultUnlockState ? { vaultBackend: () => vaultUnlockState.backend() } : {}),
    workerControlGateway,
  });
  const origStartTurn = workerLifecycleRuntime.turnExecutor.startTurn.bind(
    workerLifecycleRuntime.turnExecutor
  );
  workerLifecycleRuntime.turnExecutor.startTurn = async (...args) => {
    try {
      return await origStartTurn(...args);
    } catch (error) {
      if (crashed && error instanceof NanoHostCleanupFencePendingError) return;
      throw error;
    }
  };
  const schedulerRetry = startSchedulerDispatchRetryService({
    coreDb,
    executionBackend: workerLifecycleRuntime.turnExecutor.executionBackend!,
    intervalMs: 80,
    maxDispatches: 4,
    onError: () => undefined,
    providerCredentialConfigured: () => true,
    runtimeConfigSnapshot: readRuntimeConfig,
    store,
    turnExecutor: workerLifecycleRuntime.turnExecutor,
  });
  const app = createApp({
    agentManifests: [initialSetup.manifest],
    coreDb,
    dataRoot,
    fileAdmission,
    gatewayConfig,
    localUserId: FIXTURE_LOCAL_USER_ID,
    nanoHostSessionDispatch: dispatch,
    nanoHostStorage: wrappedNanoHostStorage,
    nanohostTransportSessionAuthority: authority,
    openKitConfig: readRuntimeConfig().openKitConfig,
    providerRegistry,
    releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
    store,
    turnExecutor: workerLifecycleRuntime.turnExecutor,
    ...(vaultUnlockState ? { vaultUnlockState } : {}),
    workerControlGateway,
  });

  const recoveryInput = {
    admittedNanoHostRecovery: {
      state: 'ready' as const,
      value: bindBootNanoHostAttemptRecovery(
        wrappedOwner,
        {
          coreDb,
          reconcileAcceptedFinalStatus: workerLifecycleRuntime.reconcileAcceptedFinalStatus,
        },
        {
          cleanupClaimedBackendSession: workerLifecycleRuntime.cleanupClaimedBackendSession,
          commitOrphanAudit: wrappedOwner.commitOrphanAudit,
          commitOrphanRetirement: (retirement, audit) =>
            wrappedOwner.classifyRecovery({ ...retirement, audit }),
          commitPhysicalTransition: (transition, authorize) =>
            wrappedOwner.classifyRecovery(transition, authorize ? { authorize } : undefined),
          ...(workerLifecycleRuntime.inspectDetachedStorage
            ? { inspectDetachedStorage: workerLifecycleRuntime.inspectDetachedStorage }
            : {
                inspectDetachedStorage: createWorkerEnvironmentRuntimeEffects(
                  dispatch,
                  TEST_WORKER_RELEASE_IDENTITY
                ).inspectStorage,
              }),
          inspectIdleCleanup: (identity) =>
            workerLifecycleRuntime.executionReconciler.inspectIdleCleanup(identity),
          isTurnExecutionActive: workerLifecycleRuntime.isTurnExecutionActive,
          restoreClaimedCleanupResult: workerLifecycleRuntime.restoreClaimedCleanupResult,
        }
      ),
    },
    awaitPreparedBackendCleanup: workerLifecycleRuntime.awaitPreparedBackendCleanup,
    cleanupBackendSession: workerLifecycleRuntime.cleanupBackendSession,
    ...(workerLifecycleRuntime.cleanupPreparation
      ? { cleanupPreparation: workerLifecycleRuntime.cleanupPreparation }
      : {}),
    ...(workerLifecycleRuntime.releaseRecoveryScopes
      ? {
          releaseRecoveryScopes: async (
            attemptId: string,
            fenceRef: string,
            readyBinding?: true
          ) => {
            if (cuts?.faultBeforeScopeRelease?.()) {
              throw new Error(
                'Controlled Core crash after O18 physical-cleaned before scope-release ACK.'
              );
            }
            return workerLifecycleRuntime.releaseRecoveryScopes!(attemptId, fenceRef, readyBinding);
          },
        }
      : {}),
    executionBackend: workerLifecycleRuntime.turnExecutor.executionBackend!,
    firstClaimedCleanupOperation: workerLifecycleRuntime.firstClaimedCleanupOperation,
    isTurnExecutionActive: workerLifecycleRuntime.isTurnExecutionActive,
    prepareBackendCleanup: workerLifecycleRuntime.prepareBackendCleanup,
    reconcileExecutions: () => workerLifecycleRuntime.executionReconciler.runOnce(),
    restoreBackendSession: workerLifecycleRuntime.restoreBackendSession,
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
      if (
        result.status !== 'completed' &&
        result.status !== 'failed' &&
        result.status !== 'interrupted' &&
        result.status !== 'cancelled' &&
        result.status !== 'missing'
      ) {
        throw new Error(`Unexpected recovered turn status ${result.status}`);
      }
      return { status: result.status };
    },
    store,
  };

  let dropAckActive = Boolean(cuts?.dropNextDeleteResultAck);
  let releaseDroppedAck: (() => void) | undefined;
  const droppedAckHold = new Promise<void>((resolve) => {
    releaseDroppedAck = resolve;
  });
  const serverSessions = new Set<ServerHttp2Session>();
  const listener = getRequestListener(async (request, env) => {
    const response = await app.fetch(request, env);
    if (dropAckActive && new URL(request.url).pathname.endsWith('/effects/sandbox.delete/result')) {
      dropAckActive = false;
      cuts?.dropNextDeleteResultAck?.onCommitted();
      for (const session of serverSessions) session.destroy();
      await droppedAckHold;
    }
    return response;
  });
  let generation = 0;
  let physical: object | undefined;
  const admittedConnections = new WeakSet<object>();
  const server = createHttp2Server((request, response) => {
    const context = readNanoHostPhysicalConnectionContext(request);
    if (context && !admittedConnections.has(context)) {
      admittedConnections.add(context);
      physical = context;
      authority.admit({
        connectionGeneration: generation,
        identityId: target.identityId,
        physicalConnection: context,
      });
    }
    void listener(request, response);
  });
  server.on('session', (session) => {
    serverSessions.add(session);
    session.once('close', () => serverSessions.delete(session));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP port.');
  const origin = `http://127.0.0.1:${address.port}`;

  let client: ClientHttp2Session | undefined;
  let pumpRunning = false;
  let pumpTask: Promise<void> | undefined;
  let pumpError: unknown;

  async function postJson(
    path: string,
    payload: unknown,
    extraHeaders: Readonly<Record<string, string>> = {}
  ): Promise<WireReply> {
    if (!client || client.closed || client.destroyed) {
      throw new Error(`No active HTTP/2 Host session for ${path}`);
    }
    return h2PostJson(client, path, payload, extraHeaders);
  }

  async function postBytes(
    path: string,
    payload: Buffer,
    headersToSend: Readonly<Record<string, string>>
  ): Promise<WireReply> {
    if (!client || client.closed || client.destroyed) {
      throw new Error(`No active HTTP/2 Host session for ${path}`);
    }
    return h2PostBytes(client, path, payload, headersToSend);
  }

  async function listStorageBindings(workspaceId = DEMO_WORKSPACE_ID) {
    for (let retry = 0; ; retry += 1) {
      const response = await app.request(
        ...operationRequest('worker-environment.list', { workspaceId })
      );
      if (response.status === 503 && retry < 40) {
        await delay(15);
        continue;
      }
      expect(response.status).toBe(200);
      const json = (await response.json()) as {
        items: Array<{
          storageRef: string;
          state: string;
          revision: number;
          attachmentGeneration: number;
          scopeDigest: string;
          layoutDigest: string;
          currentSandboxBindingRef: string | null;
        }>;
      };
      return json.items;
    }
  }

  const effectOps: readonly NanoHostEffectOperation[] = [
    'image.acquire',
    'image.inspect',
    'sandbox.create',
    'bridge.open',
    'reference.import',
    'workspace.collect',
    'file.export',
    'bridge.close',
    'sandbox.delete',
    'storage.inspect',
  ];

  async function stepHostOnce(): Promise<boolean> {
    if (!client || client.closed || client.destroyed) return false;
    let progressed = false;

    for (const op of effectOps) {
      if (op === 'sandbox.delete' && host.interceptSandboxDelete === 'hold') continue;
      if (op === 'storage.inspect' && host.storageInspectMode === 'hold') continue;

      const poll = await postJson(`/api/nanohost/transport/effects/${op}`, {});
      if (poll.status === 204 || poll.status === 503) continue;
      expect(poll.status).toBe(200);
      progressed = true;

      if (op === 'reference.import') {
        const requestId = String(poll.headers['x-openkit-request-id'] ?? '');
        const incarnationId = String(poll.headers['x-openkit-incarnation-id'] ?? '');
        const slot = String(poll.headers['x-openkit-slot'] ?? '');
        const encodedPath = String(poll.headers['x-openkit-relative-path'] ?? '');
        const decodedPath = encodedPath
          .split('/')
          .map((segment) => decodeURIComponent(segment))
          .join('/');
        const reference = `sandbox://${nanoHostSandboxId(incarnationId)}/${slot}/${decodedPath}`;
        const reply = await postJson('/api/nanohost/transport/effects/reference.import/result', {
          requestId,
          reference,
        });
        expect(reply.status).toBe(204);
        continue;
      }

      if (op === 'workspace.seed') {
        const requestId = String(poll.headers['x-openkit-request-id'] ?? '');
        const reply = await postJson('/api/nanohost/transport/effects/workspace.seed/result', {
          requestId,
          targetPath: '/workspace',
          baseline: {
            tree: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
            manifest: 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391',
          },
        });
        expect(reply.status).toBe(204);
        continue;
      }

      const command = JSON.parse(poll.body.toString('utf8')) as Record<string, unknown>;
      const requestId = String(command.requestId);

      if (op === 'image.acquire') {
        const reply = await postJson('/api/nanohost/transport/effects/image.acquire/result', {
          requestId,
          digest: command.imageReference,
        });
        expect(reply.status).toBe(204);
      } else if (op === 'image.inspect') {
        const reply = await postJson('/api/nanohost/transport/effects/image.inspect/result', {
          requestId,
          releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
          digest: command.imageDigest,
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
            targets: ['/openkit/threads', '/sandbox', '/workspace'].map((entry) => ({
              target: entry,
            })),
          },
        });
        expect(reply.status).toBe(204);
      } else if (op === 'sandbox.create') {
        const storage = command.storage as ObservedCreate['storage'];
        const receipt = stockCreateReceipt(command, host.currentEpoch);
        const observed: ObservedCreate = {
          requestId,
          incarnationId: String(command.incarnationId),
          sandboxId: String(command.sandboxId),
          backendSessionId: String(command.backendSessionId),
          leaseId: String(command.leaseId),
          packageSnapshotId: String(command.packageSnapshotId),
          sandboxBindingRef: String(receipt.live.sandboxBindingRef ?? ''),
          sandboxIntegrationBindingRef: String(receipt.live.sandboxIntegrationBindingRef ?? ''),
          storage,
        };
        host.creates.push(observed);
        host.bindings.set(observed.incarnationId, new Map());
        const reply = await postJson('/api/nanohost/transport/effects/sandbox.create/result', {
          requestId,
          ...receipt.live,
        });
        expect(reply.status).toBe(204);
      } else if (op === 'bridge.open') {
        host.activeBridge = {
          incarnationId: String(command.incarnationId),
          sandboxBindingRef: String(command.sandboxBindingRef),
          sandboxIntegrationBindingRef: String(command.sandboxIntegrationBindingRef),
        };
        const reply = await postJson('/api/nanohost/transport/effects/bridge.open/result', {
          requestId,
          accepted: true,
          integrationReady: true,
          state: 'open',
        });
        expect(reply.status).toBe(204);
      } else if (op === 'workspace.collect') {
        const body =
          command.mode === 'baseline'
            ? {
                requestId,
                outcome: 'baseline',
                head: {
                  tree: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
                  manifest: 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391',
                },
              }
            : {
                requestId,
                outcome: 'no_new_head',
                unstable: false,
              };
        const reply = await postJson(
          '/api/nanohost/transport/effects/workspace.collect/result',
          body
        );
        expect(reply.status).toBe(204);
      } else if (op === 'file.export') {
        const packageSnapshotId = String(command.packageSnapshotId ?? '');
        const reported = [...host.reportedTurns.values()].find(
          (entry) => entry.lineage.packageSnapshotId === packageSnapshotId
        );
        if (!reported && command.presence === 'optional') {
          const reply = await postJson('/api/nanohost/transport/effects/file.export/result', {
            requestId,
            state: 'absent',
          });
          expect(reply.status).toBe(204);
          continue;
        }
        const lineage = reported?.lineage ?? {
          agentSessionId: String(command.agentSessionId ?? ''),
          packageSnapshotId,
          requestId: null,
          workspaceId: DEMO_WORKSPACE_ID,
          threadId: DEMO_THREAD_ID,
          turnId: String(command.turnId ?? ''),
        };
        const relativePath = String(command.relativePath);
        const records = relativePath.endsWith('/events.jsonl')
          ? [
              terminalEvent({
                lineage,
                sequence: 1,
                data: {
                  status: reported?.status ?? 'completed',
                  stopReason: reported?.stopReason ?? 'completed',
                  evidenceManifestDigests: {},
                },
              }),
            ]
          : [
              {
                schemaVersion: 1,
                kind: 'item',
                sequence: 1,
                lineage,
                item: {
                  type: 'assistant-message',
                  status: 'completed',
                  text: reported?.text ?? 'ok',
                },
              },
            ];
        const bytes = Buffer.from(
          `${records.map((entry) => JSON.stringify(entry)).join('\n')}\n`,
          'utf8'
        );
        const sha256 = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
        const encodedExportPath = relativePath
          .split('/')
          .map((segment) =>
            encodeURIComponent(segment).replace(/%[0-9a-f]{2}/g, (part) => part.toUpperCase())
          )
          .join('/');
        const reply = await postBytes('/api/nanohost/transport/effects/file.export/result', bytes, {
          'x-openkit-request-id': requestId,
          'x-openkit-byte-length': String(bytes.byteLength),
          'x-openkit-sha256': sha256,
          'x-openkit-relative-path': encodedExportPath,
          'x-openkit-slot': String(command.slot),
        });
        expect(reply.status).toBe(204);
      } else if (op === 'bridge.close') {
        host.activeBridge = null;
        const reply = await postJson('/api/nanohost/transport/effects/bridge.close/result', {
          requestId,
          state: 'closed',
        });
        expect(reply.status).toBe(204);
      } else if (op === 'sandbox.delete') {
        const originHeaderRaw = poll.headers['x-openkit-origin-physical-epoch'];
        const originHeader = Array.isArray(originHeaderRaw) ? originHeaderRaw[0] : originHeaderRaw;
        const observed: ObservedDeleteCommand = {
          requestId,
          incarnationId: String(command.incarnationId),
          sandboxId: String(command.sandboxId),
          originHeader,
        };
        host.deletes.push(observed);
        host.activeBridge = null;
        if (host.interceptSandboxDelete === 'drop-reply') continue;
        const originalStorage = command.originalStorage as
          | { storageRef: string; scopeDigest: string; attachmentGeneration: number }
          | undefined;
        const created = host.creates.find((item) => item.incarnationId === observed.incarnationId);
        const writerTuple =
          originalStorage ??
          (created
            ? {
                storageRef: created.storage.storageRef,
                scopeDigest: created.storage.scopeDigest,
                attachmentGeneration: created.storage.attachmentGeneration,
              }
            : undefined);
        const isHistorical = originHeader !== undefined && originHeader !== host.currentEpoch;
        const reply = await postJson('/api/nanohost/transport/effects/sandbox.delete/result', {
          requestId,
          state: 'deleted',
          proofKind: isHistorical ? 'epoch-fenced' : 'exact',
          incarnationId: observed.incarnationId,
          sandboxId: observed.sandboxId,
          originPhysicalEpoch: originHeader ?? host.currentEpoch,
          observingPhysicalEpoch: host.currentEpoch,
          ...(writerTuple
            ? {
                writerObservation: {
                  ...writerTuple,
                  state: 'detached',
                },
              }
            : {}),
        });
        expect(reply.status).toBe(204);
      } else if (op === 'storage.inspect') {
        const storageRef = String(command.storageRef);
        const attachmentGeneration = Number(command.attachmentGeneration);
        host.storageInspections.push({ requestId, storageRef, attachmentGeneration });
        if (host.storageInspectMode === 'fail') {
          const failReply = await postJson(
            '/api/nanohost/transport/effects/storage.inspect/result',
            {
              requestId,
              failureCode: 'effect_failed',
            }
          );
          expect(failReply.status).toBe(204);
          continue;
        }
        const created = [...host.creates]
          .reverse()
          .find((candidate) => candidate.storage.storageRef === storageRef);
        const bindings = await listStorageBindings();
        const currentBinding = bindings.find((item) => item.storageRef === storageRef);
        const reply = await postJson('/api/nanohost/transport/effects/storage.inspect/result', {
          requestId,
          storageRef,
          state: 'available',
          layoutDigest: currentBinding?.layoutDigest ?? created?.storage.layoutDigest ?? null,
          scopeDigest: currentBinding?.scopeDigest ?? created?.storage.scopeDigest ?? null,
          attachment: null,
          capacity: { availableBytes: 1024 * 1024 * 100, totalBytes: 1024 * 1024 * 200 },
          targets: (created?.storage.targets ?? []).map((entry) => ({
            target: entry.target,
            volumeRef: entry.volumeRef,
            initialized: true,
          })),
        });
        expect(reply.status).toBe(204);
      }
    }

    if (host.activeBridge && !host.holdHarnessPoll) {
      const active = host.activeBridge;
      const harnessPoll = await postJson(
        '/worker-control/harness/poll',
        {
          schemaVersion: 2,
          releaseIdentity: projectWorkerReleaseIdentity(TEST_WORKER_RELEASE_IDENTITY),
        },
        {
          'x-openkit-integration-binding': active.sandboxIntegrationBindingRef,
          'x-openkit-sandbox-binding': active.sandboxBindingRef,
        }
      );
      if (harnessPoll.status === 200) {
        progressed = true;
        const cmd = JSON.parse(harnessPoll.body.toString('utf8')) as {
          harnessInstanceId: string;
          operationId: string;
          sequence: number;
          operation: string;
          body: Record<string, unknown>;
        };
        const agentSessionId = String(cmd.body.agentSessionId);
        host.harnessCommands.push({
          incarnationId: active.incarnationId,
          operation: cmd.operation,
          operationId: cmd.operationId,
          sequence: cmd.sequence,
          agentSessionId,
        });
        let harnessBindings = host.bindings.get(active.incarnationId);
        if (!harnessBindings) {
          harnessBindings = new Map();
          host.bindings.set(active.incarnationId, harnessBindings);
        }
        let binding = harnessBindings.get(agentSessionId);
        if (!binding && cmd.operation === 'session.open') {
          binding = { state: 'closed', turnId: null, nativeHandleReady: false };
          harnessBindings.set(agentSessionId, binding);
        }
        const ready = { nativeHandleState: 'ready', nativeHandleDigest: 'a'.repeat(64) };
        const pendingHandle = { nativeHandleState: 'pending', nativeHandleDigest: null };
        let resultBody: Record<string, unknown>;
        if (cmd.operation === 'session.open') {
          binding!.state = 'open';
          resultBody = {
            state: 'open',
            maxActiveTurns: cmd.body.maxActiveTurns,
            ...(cmd.body.resume == null ? pendingHandle : ready),
          };
          binding!.nativeHandleReady = cmd.body.resume != null;
        } else if (cmd.operation === 'turn.start') {
          binding!.state = 'running';
          const turnId = String(cmd.body.turnId);
          binding!.turnId = turnId;
          const turnRecord = store.getTurnById(turnId);
          host.launchedTurns.set(turnId, {
            turnId,
            incarnationId: active.incarnationId,
            workspaceId:
              turnRecord.owner.kind === 'workspace'
                ? turnRecord.owner.workspaceId
                : DEMO_WORKSPACE_ID,
            threadId: turnRecord.threadId,
            agentSessionId,
            packageSnapshotId: String(cmd.body.packageSnapshotId),
            workerControlToken: String(cmd.body.workerControlToken),
          });
          resultBody = {
            state: 'started',
            ...(binding!.nativeHandleReady ? ready : pendingHandle),
          };
        } else if (cmd.operation === 'session.inspect') {
          binding!.nativeHandleReady = true;
          resultBody = { state: 'open', childState: 'absent', cleanupState: 'clean', ...ready };
        } else if (cmd.operation === 'session.close') {
          binding!.state = 'closed';
          resultBody = { state: 'closed', privateState: 'absent', childState: 'absent' };
        } else {
          resultBody = { state: 'interrupted' };
        }
        const settle = await postJson(
          '/worker-control/harness/result',
          {
            schemaVersion: 2,
            harnessInstanceId: cmd.harnessInstanceId,
            operationId: cmd.operationId,
            sequence: cmd.sequence,
            disposition: 'succeeded',
            body: resultBody,
          },
          { 'x-openkit-integration-binding': active.sandboxIntegrationBindingRef }
        );
        expect(settle.status).toBe(204);
      }
    }
    return progressed;
  }

  function startHostPump() {
    if (pumpRunning) return;
    pumpRunning = true;
    pumpError = undefined;
    pumpTask = (async () => {
      while (pumpRunning && !crashed) {
        const progressed = await stepHostOnce().catch((error) => {
          if (crashed || !pumpRunning) return false;
          pumpError = error;
          pumpRunning = false;
          return false;
        });
        if (!progressed) await delay(10);
      }
    })();
  }

  async function stopHostPump() {
    pumpRunning = false;
    await pumpTask?.catch(() => undefined);
    pumpTask = undefined;
  }

  async function connectHost(physicalEpoch: string, drainPriorEpoch = false) {
    await stopHostPump();
    if (physical) authority.closePhysicalConnection(physical);
    client?.destroy();
    physical = undefined;
    host.currentEpoch = physicalEpoch;
    const allocated = await transitionAdmittedNanoHostRuntimeTarget(wrappedNanoHostStorage.value, {
      kind: 'allocate',
      ...target,
      observedAt: new Date().toISOString(),
    });
    if (allocated.state !== 'ready' || !allocated.value) {
      throw new Error(`Failed to allocate RuntimeTarget generation: ${JSON.stringify(allocated)}`);
    }
    generation = allocated.value.connectionGeneration;
    client = connectHttp2(origin);
    const readiness = await postJson('/api/nanohost/transport/session/readiness', {
      physicalEpoch,
      receiptStoreId: TEST_CREATE_RECEIPT_STORE_ID,
    });
    expect(readiness.status).toBe(204);
    if (drainPriorEpoch) {
      await postJson('/api/nanohost/transport/effects/bridge.close', {});
      await postJson('/api/nanohost/transport/effects/sandbox.delete', {});
      await delay(80);
      if (physical) authority.closePhysicalConnection(physical);
      client?.destroy();
      physical = undefined;
      const reallocated = await transitionAdmittedNanoHostRuntimeTarget(
        wrappedNanoHostStorage.value,
        {
          kind: 'allocate',
          ...target,
          observedAt: new Date().toISOString(),
        }
      );
      if (reallocated.state !== 'ready' || !reallocated.value) {
        throw new Error('Failed to reallocate successor Epoch generation.');
      }
      generation = reallocated.value.connectionGeneration;
      client = connectHttp2(origin);
      const rereadiness = await postJson('/api/nanohost/transport/session/readiness', {
        physicalEpoch,
        receiptStoreId: TEST_CREATE_RECEIPT_STORE_ID,
      });
      expect(rereadiness.status).toBe(204);
    }
  }

  async function startTask(
    requestId: string,
    prompt: string,
    workspaceId = DEMO_WORKSPACE_ID,
    threadId = DEMO_THREAD_ID
  ): Promise<string> {
    for (let retry = 0; ; retry += 1) {
      const response = await app.request(
        ...operationRequest(
          'task.start',
          { workspaceId, threadId },
          { body: JSON.stringify({ requestId, input: prompt }) }
        )
      );
      if (response.status === 503 && retry < 40) {
        await delay(15);
        continue;
      }
      expect(response.status).toBe(202);
      const json = (await response.json()) as { turn: { id: string } };
      return json.turn.id;
    }
  }

  async function reportFinalStatus(turnId: string, status: 'completed' | 'failed', text = 'ok') {
    const launched = host.launchedTurns.get(turnId);
    if (!launched) throw new Error(`Turn ${turnId} not launched.`);
    const attempt = listOpenSchedulerExecutionAttempts(coreDb).find((a) => a.turnId === turnId);
    const requestId = attempt
      ? requireSchedulerExecutionAttemptAdmissionContext(coreDb, attempt.attemptId).requestId
      : null;
    const lineage = {
      agentSessionId: launched.agentSessionId,
      packageSnapshotId: launched.packageSnapshotId,
      requestId,
      workspaceId: launched.workspaceId,
      threadId: launched.threadId,
      turnId: launched.turnId,
    };
    const stopReason = status === 'completed' ? ('completed' as const) : ('error' as const);
    host.reportedTurns.set(turnId, { lineage, status, stopReason, text });
    for (const harness of host.bindings.values()) {
      for (const binding of harness.values()) {
        if (binding.turnId === turnId) binding.state = 'completed';
      }
    }
    const reply = await postJson(
      '/worker-control/final-status',
      {
        schemaVersion: 2,
        operation: 'final_status',
        lineage,
        sequence: 1,
        body: { status, stopReason, evidenceManifestDigests: {} },
      },
      { authorization: `Bearer ${launched.workerControlToken}` }
    );
    expect(reply.status).toBe(200);
  }

  async function crashProcess() {
    if (crashed) return;
    crashed = true;
    releaseDroppedAck?.();
    const swallowPostCrashFence = (reason: unknown) => {
      if (reason instanceof NanoHostCleanupFencePendingError) return;
    };
    process.on('unhandledRejection', swallowPostCrashFence);
    try {
      await stopHostPump();
      try {
        await Promise.resolve(schedulerRetry.stop());
      } catch {
        // Ignore stop error during simulated crash teardown.
      }
      await Promise.resolve(workerLifecycleRuntime.executionReconciler.stop()).catch(
        () => undefined
      );
      for (const claim of getSchedulerPreparationClaims(coreDb).values()) {
        void claim.catch(() => undefined);
      }
      stopped.abort(new NanoHostCleanupFencePendingError());
      await delay(50);
      client?.destroy();
      client = undefined;
      for (const session of serverSessions) session.destroy();
      await Promise.resolve(authority.closeAllPhysicalConnections()).catch(() => undefined);
      physical = undefined;
      if (server.listening) {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
      vaultUnlockState?.lock();
      await Promise.resolve(closeRetrievalServices()).catch(() => undefined);
      await shutdownTestStoreWorker().catch(() => undefined);
      closeTestCoreDb(coreDb);
    } finally {
      await delay(20);
      process.off('unhandledRejection', swallowPostCrashFence);
    }
  }

  return {
    app,
    coreDb,
    store,
    provisionedGrantId,
    setActiveGrant(grantId: string | null) {
      activeGrantId = grantId;
    },
    connectHost,
    startHostPump,
    stopHostPump,
    postJson,
    startTask,
    reportFinalStatus,
    listStorageBindings,
    authorizePendingCaptureAbandon: async (_seedRequestId?: string) => {
      const listRes = await app.request(
        ...operationRequest('sync.reconciliation-list', { workspaceId: DEMO_WORKSPACE_ID })
      );
      if (listRes.status !== 200) return;
      const json = (await listRes.json()) as {
        items: Array<{ id: string; stateAfter: string }>;
      };
      for (const item of json.items.filter((entry) => entry.stateAfter === 'requires-human')) {
        const decide = await app.request(
          ...operationRequest(
            'sync.recovery-decide',
            { workspaceId: DEMO_WORKSPACE_ID, reconciliationRecordId: item.id },
            {
              body: JSON.stringify({
                workspaceId: DEMO_WORKSPACE_ID,
                reconciliationRecordId: item.id,
                decision: 'abandon',
                requestId: randomUUID(),
              }),
            }
          )
        );
        expect(decide.status).toBe(200);
      }
    },
    crashProcess,
    getClient: () => client,
    boot: async () => {
      await wrappedOwner.releaseRefusal.reconcile();
      await runSchedulerRestartRecovery(coreDb, recoveryInput);
      return classifyNanoHostAttemptsAfterRestart(coreDb, recoveryInput);
    },
    maintenance: async (now?: () => string) => {
      const activeInput = now ? { ...recoveryInput, now } : recoveryInput;
      await runSchedulerRecoveryMaintenance(coreDb, activeInput).catch(() => undefined);
      await runNanoHostAttemptRecoveryMaintenance(coreDb, activeInput).catch(() => undefined);
    },
    maintenanceRaw: async (now?: () => string) => {
      const activeInput = now ? { ...recoveryInput, now } : recoveryInput;
      await runSchedulerRecoveryMaintenance(coreDb, activeInput);
      await runNanoHostAttemptRecoveryMaintenance(coreDb, activeInput);
    },
    reconcile: () => workerLifecycleRuntime.executionReconciler.runOnce(),
    getPumpError: () => pumpError,
    readIngressSealed(incarnationId: string): boolean {
      const read = wrappedOwner.readIngressSealed(incarnationId);
      if (read.state !== 'ready') throw new Error(`readIngressSealed unavailable: ${read.reason}`);
      return read.value;
    },
  };
}

describe('W1-6 crash recovery at owner acknowledgements contract [U3, S5-6-COVER-JOIN, S5-6-EXACT-DELETE, S5-O18-CLEANED, S5-ORDINARY-RELEASE, S5-4-RELEASE-PROOF, S5-INSPECTION-NO-SEND, S5-INSPECTION-EXPIRE, S5-FIFO-WAKE]', () => {
  it('(a1) recovers result-only with zero second first send when Host observed sandbox.delete and withheld result across Core restart [U3, S5-6-EXACT-DELETE, S5-6-COVER-JOIN, S5-ORDINARY-RELEASE]', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-s5-w1-6a1-'));
    const host = createCrashHostState();
    let activeNode: Awaited<ReturnType<typeof openCrashRecoveryNode>> | undefined;
    try {
      const live = await openCrashRecoveryNode({ dataRoot, host, freshRoot: true });
      activeNode = live;
      await live.connectHost(HEPOCH_E1);
      live.startHostPump();

      const turnA0 = await live.startTask(REQ('100'), 'W1-6a1 baseline Turn A0');
      await vi.waitFor(() => expect(host.launchedTurns.has(turnA0)).toBe(true), { timeout: 6_000 });
      const createdX = host.creates[0]!;
      const deleteId = computeCreatorDeleteId(createdX);
      await live.reportFinalStatus(turnA0, 'completed', 'A0 completed');
      await vi.waitFor(
        () => {
          expect(live.store.getTurnById(turnA0).status).toBe('completed');
          expect(listOpenSchedulerExecutionAttempts(live.coreDb)).toHaveLength(0);
        },
        { timeout: 6_000 }
      );
      await delay(40);

      const turnA = await live.startTask(REQ('101'), 'W1-6a1 withheld delete result');
      await vi.waitFor(() => expect(host.launchedTurns.has(turnA)).toBe(true), { timeout: 6_000 });
      const attemptAId = listOpenSchedulerExecutionAttempts(live.coreDb)[0]!.attemptId;
      await live.crashProcess();

      // Claim recovery cleanup on cold1 so cleanupOccurrence is persisted, let Host observe sandbox.delete once and withhold result, then crash cold1.
      const coldClaim = await openCrashRecoveryNode({ dataRoot, host, freshRoot: false });
      activeNode = coldClaim;
      const afterDeadline = () => new Date(Date.now() + 10_800_000).toISOString();
      await coldClaim.boot();
      await coldClaim.connectHost(HEPOCH_E1);
      coldClaim.startHostPump();
      await coldClaim.maintenance(afterDeadline);
      await coldClaim.authorizePendingCaptureAbandon(REQ('1011'));
      host.interceptSandboxDelete = 'drop-reply';
      const claimPass = coldClaim.maintenance(afterDeadline);
      void claimPass.catch(() => undefined);
      await vi.waitFor(() => expect(host.deletes).toHaveLength(1), { timeout: 6_000 });
      expect(host.deletes[0]!.requestId).toBe(deleteId);
      await coldClaim.crashProcess();
      await claimPass.catch(() => undefined);

      host.interceptSandboxDelete = 'hold';
      const cold = await openCrashRecoveryNode({ dataRoot, host, freshRoot: false });
      activeNode = cold;
      await cold.boot();
      await cold.connectHost(HEPOCH_E1);

      const pollAfterRestart = await cold.postJson(
        '/api/nanohost/transport/effects/sandbox.delete',
        {}
      );
      expect(pollAfterRestart.status).toBe(204);
      expect(host.deletes).toHaveLength(1);

      const resultReply = await cold.postJson(
        '/api/nanohost/transport/effects/sandbox.delete/result',
        {
          requestId: deleteId,
          state: 'deleted',
          proofKind: 'exact',
          incarnationId: createdX.incarnationId,
          sandboxId: createdX.sandboxId,
          originPhysicalEpoch: HEPOCH_E1,
          observingPhysicalEpoch: HEPOCH_E1,
          writerObservation: {
            storageRef: createdX.storage.storageRef,
            scopeDigest: createdX.storage.scopeDigest,
            attachmentGeneration: createdX.storage.attachmentGeneration,
            state: 'detached',
          },
        }
      );
      expect(resultReply.status).toBe(204);

      cold.startHostPump();
      await vi.waitFor(
        async () => {
          await cold.maintenance(afterDeadline);
          await cold.authorizePendingCaptureAbandon(REQ('1012'));
          const bindings = await cold.listStorageBindings();
          expect(bindings[0]?.currentSandboxBindingRef).toBeNull();
          expect(requireSchedulerExecutionAttempt(cold.coreDb, attemptAId).phase).toBe('closed');
        },
        { timeout: 6_000 }
      );
      expect(host.deletes).toHaveLength(1);
    } finally {
      const db = activeNode?.coreDb;
      await activeNode?.crashProcess();
      await disposeTestStore(dataRoot, ...(db ? [db] : []));
    }
  }, 60_000);

  it('(a2) recovers with zero second first send when Host submitted sandbox.delete/result and lost the HTTP/2 ACK across Core crash [U3, S5-6-EXACT-DELETE, S5-6-COVER-JOIN, S5-ORDINARY-RELEASE]', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-s5-w1-6a2-'));
    const host = createCrashHostState();
    let activeNode: Awaited<ReturnType<typeof openCrashRecoveryNode>> | undefined;
    try {
      let ackCommittedResolve!: () => void;
      const ackCommitted = new Promise<void>((resolve) => {
        ackCommittedResolve = resolve;
      });
      const live = await openCrashRecoveryNode({
        dataRoot,
        host,
        freshRoot: true,
      });
      activeNode = live;
      await live.connectHost(HEPOCH_E1);
      live.startHostPump();

      const turnA0 = await live.startTask(REQ('200'), 'W1-6a2 baseline Turn A0');
      await vi.waitFor(() => expect(host.launchedTurns.has(turnA0)).toBe(true), { timeout: 6_000 });
      const createdX = host.creates[0]!;
      const deleteId = computeCreatorDeleteId(createdX);
      await live.reportFinalStatus(turnA0, 'completed', 'A0 completed');
      await vi.waitFor(
        () => {
          expect(live.store.getTurnById(turnA0).status).toBe('completed');
          expect(listOpenSchedulerExecutionAttempts(live.coreDb)).toHaveLength(0);
        },
        { timeout: 6_000 }
      );
      await delay(40);

      const turnA = await live.startTask(REQ('201'), 'W1-6a2 lost delete result ACK');
      await vi.waitFor(() => expect(host.launchedTurns.has(turnA)).toBe(true), { timeout: 6_000 });
      const attemptAId = listOpenSchedulerExecutionAttempts(live.coreDb)[0]!.attemptId;
      await live.crashProcess();

      const coldClaim = await openCrashRecoveryNode({
        dataRoot,
        host,
        freshRoot: false,
        cuts: {
          dropNextDeleteResultAck: {
            onCommitted: () => ackCommittedResolve(),
          },
        },
      });
      activeNode = coldClaim;
      const afterDeadline = () => new Date(Date.now() + 10_800_000).toISOString();
      await coldClaim.boot();
      await coldClaim.connectHost(HEPOCH_E1);
      coldClaim.startHostPump();
      await coldClaim.maintenance(afterDeadline);
      await coldClaim.authorizePendingCaptureAbandon(REQ('2011'));
      host.interceptSandboxDelete = 'drop-reply';
      const claimPass = coldClaim.maintenance(afterDeadline);
      void claimPass.catch(() => undefined);
      await vi.waitFor(() => expect(host.deletes).toHaveLength(1), { timeout: 6_000 });
      await coldClaim.stopHostPump();

      const deleteResultPayload = {
        requestId: deleteId,
        state: 'deleted',
        proofKind: 'exact',
        incarnationId: createdX.incarnationId,
        sandboxId: createdX.sandboxId,
        originPhysicalEpoch: HEPOCH_E1,
        observingPhysicalEpoch: HEPOCH_E1,
        writerObservation: {
          storageRef: createdX.storage.storageRef,
          scopeDigest: createdX.storage.scopeDigest,
          attachmentGeneration: createdX.storage.attachmentGeneration,
          state: 'detached',
        },
      };

      let lostAckError: unknown;
      const submitPromise = coldClaim
        .postJson('/api/nanohost/transport/effects/sandbox.delete/result', deleteResultPayload)
        .catch((error) => {
          lostAckError = error;
          return null;
        });

      await ackCommitted;
      await coldClaim.crashProcess();
      await claimPass.catch(() => undefined);
      const submitOutcome = await submitPromise;
      expect(submitOutcome === null || lostAckError !== undefined).toBe(true);

      host.interceptSandboxDelete = 'hold';
      const cold = await openCrashRecoveryNode({ dataRoot, host, freshRoot: false });
      activeNode = cold;
      await cold.boot();
      await cold.connectHost(HEPOCH_E1);

      const pollAfterRestart = await cold.postJson(
        '/api/nanohost/transport/effects/sandbox.delete',
        {}
      );
      expect(pollAfterRestart.status).toBe(204);
      expect(host.deletes).toHaveLength(1);

      const replayReply = await cold.postJson(
        '/api/nanohost/transport/effects/sandbox.delete/result',
        deleteResultPayload
      );
      expect([204, 409]).toContain(replayReply.status);

      cold.startHostPump();
      await vi.waitFor(
        async () => {
          await cold.maintenance(afterDeadline);
          await cold.authorizePendingCaptureAbandon(REQ('1012'));
          const bindings = await cold.listStorageBindings();
          expect(bindings[0]?.currentSandboxBindingRef).toBeNull();
          expect(requireSchedulerExecutionAttempt(cold.coreDb, attemptAId).phase).toBe('closed');
        },
        { timeout: 6_000 }
      );
      expect(host.deletes).toHaveLength(1);
    } finally {
      const db = activeNode?.coreDb;
      await activeNode?.crashProcess();
      await disposeTestStore(dataRoot, ...(db ? [db] : []));
    }
  }, 60_000);

  it('(b) crashes after Workspace Stop retention before Native seal, reuses saved E2 proof at E3 without a second historical observation, and settles sealed queued session.inspect no-send ACKs and slot expiry [S5-4-RELEASE-PROOF, S5-6-COVER-JOIN, S5-INSPECTION-NO-SEND, S5-INSPECTION-EXPIRE]', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-s5-w1-6b-'));
    const host = createCrashHostState();
    let activeNode: Awaited<ReturnType<typeof openCrashRecoveryNode>> | undefined;
    try {
      const live = await openCrashRecoveryNode({ dataRoot, host, freshRoot: true });
      activeNode = live;
      await live.connectHost(HEPOCH_E1);
      live.startHostPump();

      // A1 completes cleanly on DEMO_THREAD_ID to establish a resident session binding and baseline capture receipt.
      const turnA1 = await live.startTask(REQ('301'), 'W1-6b Turn A1 establish resident');
      await vi.waitFor(() => expect(host.launchedTurns.has(turnA1)).toBe(true), { timeout: 6_000 });
      const createdX = host.creates[0]!;
      await live.reportFinalStatus(turnA1, 'completed', 'A1 completed');
      await vi.waitFor(
        () => {
          expect(live.store.getTurnById(turnA1).status).toBe('completed');
          expect(listOpenSchedulerExecutionAttempts(live.coreDb)).toHaveLength(0);
        },
        { timeout: 6_000 }
      );
      await delay(40);

      // A2 starts on the same Thread while holdHarnessPoll is true so Core queues session.inspect on X without dispatching it, then Core crashes into E2.
      host.holdHarnessPoll = true;
      const turnA2 = await live.startTask(REQ('302'), 'W1-6b Turn A2 queues session.inspect');
      expect(turnA2).toMatch(/^tu_/);
      await vi.waitFor(
        () => {
          expect(listOpenSchedulerExecutionAttempts(live.coreDb)).toHaveLength(1);
        },
        { timeout: 6_000 }
      );
      await delay(120);
      const attemptA2Id = listOpenSchedulerExecutionAttempts(live.coreDb)[0]!.attemptId;
      expect(host.deletes).toHaveLength(0);

      await live.crashProcess();

      // Cold Boot 1 on HEPOCH_E2: observe historical Stop on E2, save Workspace Stop proof and M4 fence, and crash right before Native sandbox.seal-stopped-ingress.
      host.holdHarnessPoll = false;
      host.activeBridge = null;
      let shouldFaultBeforeSeal = true;
      const coldE2 = await openCrashRecoveryNode({
        dataRoot,
        host,
        freshRoot: false,
        cuts: {
          faultBeforeSeal: () => shouldFaultBeforeSeal,
        },
      });
      activeNode = coldE2;
      const afterA2Deadline = () => new Date(Date.now() + 10_800_000).toISOString();
      await coldE2.boot();
      await coldE2.connectHost(HEPOCH_E2);
      coldE2.startHostPump();

      await expect(coldE2.maintenanceRaw(afterA2Deadline)).rejects.toThrow(
        /Controlled Core crash after Workspace Stop retention before Native seal/
      );
      expect(host.deletes).toHaveLength(1);
      expect(host.deletes[0]!.originHeader).toBe(HEPOCH_E1);
      expect(coldE2.readIngressSealed(createdX.incarnationId)).toBe(false);
      expect(requireSchedulerExecutionAttempt(coldE2.coreDb, attemptA2Id).fenceRef).toMatch(
        /^sha256:[0-9a-f]{64}$/
      );

      await coldE2.crashProcess();

      // Cold Boot 2 on HEPOCH_E3: saved E2 proof is reused at E3 with zero new historical Stop observation on E3, sealing ingress, settling queued session.inspect no-send ACKs + slot expiry, inspecting storage, and covering X.
      shouldFaultBeforeSeal = false;
      const deletesAfterE2 = host.deletes.length;
      const afterE3Clock = () => new Date(Date.now() + 10_810_000).toISOString();
      const coldE3 = await openCrashRecoveryNode({ dataRoot, host, freshRoot: false });
      activeNode = coldE3;
      await coldE3.boot();
      await coldE3.connectHost(HEPOCH_E3);
      coldE3.startHostPump();

      await vi.waitFor(
        async () => {
          await coldE3.maintenance(afterE3Clock);
          await coldE3.authorizePendingCaptureAbandon(REQ('3021'));
          expect(coldE3.readIngressSealed(createdX.incarnationId)).toBe(true);
          const bindings = await coldE3.listStorageBindings();
          expect(bindings[0]?.currentSandboxBindingRef).toBeNull();
          expect(requireSchedulerExecutionAttempt(coldE3.coreDb, attemptA2Id).phase).toBe('closed');
        },
        { timeout: 8_000 }
      );
      expect(host.deletes.length).toBe(deletesAfterE2);
    } finally {
      const db = activeNode?.coreDb;
      await activeNode?.crashProcess();
      await disposeTestStore(dataRoot, ...(db ? [db] : []));
    }
  }, 60_000);

  it('(c) quarantines detached Volume bytes when storage.inspect fails and excludes quarantined bytes from subsequent Turns [S5-M6-REP, S5-ORDINARY-RELEASE]', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-s5-w1-6c-'));
    const host = createCrashHostState();
    let activeNode: Awaited<ReturnType<typeof openCrashRecoveryNode>> | undefined;
    try {
      const live = await openCrashRecoveryNode({ dataRoot, host, freshRoot: true });
      activeNode = live;
      await live.connectHost(HEPOCH_E1);
      live.startHostPump();

      const turnA0 = await live.startTask(REQ('400'), 'W1-6c baseline Turn A0');
      await vi.waitFor(() => expect(host.launchedTurns.has(turnA0)).toBe(true), { timeout: 6_000 });
      const createdX = host.creates[0]!;
      const originalStorageRef = createdX.storage.storageRef;
      await live.reportFinalStatus(turnA0, 'completed', 'A0 completed');
      await vi.waitFor(
        () => {
          expect(live.store.getTurnById(turnA0).status).toBe('completed');
          expect(listOpenSchedulerExecutionAttempts(live.coreDb)).toHaveLength(0);
        },
        { timeout: 6_000 }
      );
      await delay(40);

      const turnA = await live.startTask(REQ('401'), 'W1-6c Turn A before failed inspection');
      await vi.waitFor(() => expect(host.launchedTurns.has(turnA)).toBe(true), { timeout: 6_000 });
      const attemptAId = listOpenSchedulerExecutionAttempts(live.coreDb)[0]!.attemptId;
      await live.crashProcess();

      const deleteId = computeCreatorDeleteId(createdX);
      const coldClaim = await openCrashRecoveryNode({ dataRoot, host, freshRoot: false });
      activeNode = coldClaim;
      const afterDeadline = () => new Date(Date.now() + 10_800_000).toISOString();
      await coldClaim.boot();
      await coldClaim.connectHost(HEPOCH_E1);
      coldClaim.startHostPump();
      await coldClaim.maintenance(afterDeadline);
      await coldClaim.authorizePendingCaptureAbandon(REQ('4011'));
      host.interceptSandboxDelete = 'drop-reply';
      const claimPass = coldClaim.maintenance(afterDeadline);
      void claimPass.catch(() => undefined);
      await vi.waitFor(() => expect(host.deletes).toHaveLength(1), { timeout: 6_000 });
      await coldClaim.crashProcess();
      await claimPass.catch(() => undefined);

      host.interceptSandboxDelete = 'hold';
      host.storageInspectMode = 'fail';
      const cold = await openCrashRecoveryNode({ dataRoot, host, freshRoot: false });
      activeNode = cold;
      await cold.boot();
      await cold.connectHost(HEPOCH_E1);
      const stopReply = await cold.postJson(
        '/api/nanohost/transport/effects/sandbox.delete/result',
        {
          requestId: deleteId,
          state: 'deleted',
          proofKind: 'exact',
          incarnationId: createdX.incarnationId,
          sandboxId: createdX.sandboxId,
          originPhysicalEpoch: HEPOCH_E1,
          observingPhysicalEpoch: HEPOCH_E1,
          writerObservation: {
            storageRef: createdX.storage.storageRef,
            scopeDigest: createdX.storage.scopeDigest,
            attachmentGeneration: createdX.storage.attachmentGeneration,
            state: 'detached',
          },
        }
      );
      expect(stopReply.status).toBe(204);
      cold.startHostPump();

      await vi.waitFor(
        async () => {
          await cold.maintenance(afterDeadline);
          await cold.authorizePendingCaptureAbandon(REQ('4012'));
          const bindings = await cold.listStorageBindings();
          const quarantined = bindings.find((item) => item.storageRef === originalStorageRef);
          expect(quarantined?.state).toBe('unknown');
          expect(quarantined?.currentSandboxBindingRef).toBeNull();
          expect(requireSchedulerExecutionAttempt(cold.coreDb, attemptAId).phase).toBe('closed');
        },
        { timeout: 8_000 }
      );

      // Subsequent Turn B on the same Workspace must exclude the quarantined Volume bytes and allocate a fresh storageRef.
      host.storageInspectMode = 'available';
      const threadB = await cold.store.createThread(
        DEMO_WORKSPACE_ID,
        'W1-6c Post-Quarantine Turn B'
      );
      const turnB = await cold.startTask(
        REQ('402'),
        'W1-6c Turn B must not reuse quarantined Volume',
        DEMO_WORKSPACE_ID,
        threadB.id
      );
      await vi.waitFor(() => expect(host.launchedTurns.has(turnB)).toBe(true), { timeout: 6_000 });
      expect(host.creates).toHaveLength(2);
      const createdXPrime = host.creates[1]!;
      expect(createdXPrime.storage.storageRef).not.toBe(originalStorageRef);

      const bindingsDuringB = await cold.listStorageBindings();
      const stillQuarantined = bindingsDuringB.find(
        (item) => item.storageRef === originalStorageRef
      );
      expect(stillQuarantined?.state).toBe('unknown');

      await cold.reportFinalStatus(turnB, 'completed', 'B completed on fresh storage');
      await vi.waitFor(() => expect(cold.store.getTurnById(turnB).status).toBe('completed'), {
        timeout: 6_000,
      });
    } finally {
      const db = activeNode?.coreDb;
      await activeNode?.crashProcess();
      await disposeTestStore(dataRoot, ...(db ? [db] : []));
    }
  }, 60_000);

  it('(d) crashes after Native M6 cover before O18 peer ACK and redrives O18 plus a closed-attempt Vault exposure consumer across restart without mutating original cover [S5-6-COVER-JOIN, S5-O18-CLEANED, S5-ORDINARY-RELEASE]', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-s5-w1-6d-'));
    const host = createCrashHostState();
    const vaultMasterKeyHex = (randomUUID() + randomUUID()).replaceAll('-', '').slice(0, 64);
    let activeNode: Awaited<ReturnType<typeof openCrashRecoveryNode>> | undefined;
    try {
      let shouldFaultAfterCover = false;
      const live = await openCrashRecoveryNode({
        dataRoot,
        host,
        freshRoot: true,
        cuts: {
          vaultMasterKeyHex,
          faultAfterCover: () => shouldFaultAfterCover,
        },
      });
      activeNode = live;
      const grantId = live.provisionedGrantId!;
      await live.connectHost(HEPOCH_E1);
      live.startHostPump();

      // Creator Turn A mounts runtime-file guest-direct-bytes credential and completes cleanly so A's attempt is already closed while A's Vault exposure on X remains open.
      const turnA = await live.startTask(REQ('501'), 'W1-6d creator A with mounted secret');
      await vi.waitFor(() => expect(host.launchedTurns.has(turnA)).toBe(true), { timeout: 6_000 });
      expect(host.creates[0]?.incarnationId).toMatch(/^sbxi_/);
      const creatorAgentSessionId = host.launchedTurns.get(turnA)!.agentSessionId;
      await live.reportFinalStatus(turnA, 'completed', 'A completed');
      await vi.waitFor(
        () => {
          expect(live.store.getTurnById(turnA).status).toBe('completed');
          expect(listOpenSchedulerExecutionAttempts(live.coreDb)).toHaveLength(0);
        },
        { timeout: 6_000 }
      );
      await vi.waitFor(
        () => {
          const receiptBeforeCover = listVaultInjectionReceipts(live.coreDb).find(
            (r) => r.agentSessionId === creatorAgentSessionId
          );
          expect(receiptBeforeCover?.exposureClass).toBe('guest-direct-bytes');
          expect(receiptBeforeCover?.exposureEndedAt).toBeNull();
        },
        { timeout: 5_000 }
      );

      // Creator A runs a second Turn A2 that crashes open; recovery claims cleanup and crashes right after Native M6 cover commits and before O18 physical-cleaned.
      const turnA2 = await live.startTask(
        REQ('502'),
        'W1-6d A2 crashes open to retire X at cover cut'
      );
      await vi.waitFor(() => expect(host.launchedTurns.has(turnA2)).toBe(true), { timeout: 6_000 });
      const attemptA2Id = listOpenSchedulerExecutionAttempts(live.coreDb)[0]!.attemptId;
      await live.crashProcess();

      const createdX = host.creates[0]!;
      const deleteId = computeCreatorDeleteId(createdX);
      const afterA2Deadline = () => new Date(Date.now() + 10_800_000).toISOString();

      const coldClaim = await openCrashRecoveryNode({
        dataRoot,
        host,
        freshRoot: false,
        cuts: {
          vaultMasterKeyHex,
          vaultGrantId: grantId,
        },
      });
      activeNode = coldClaim;
      await coldClaim.boot();
      await coldClaim.connectHost(HEPOCH_E1);
      coldClaim.startHostPump();
      await coldClaim.maintenance(afterA2Deadline);
      await coldClaim.authorizePendingCaptureAbandon(REQ('5021'));
      host.interceptSandboxDelete = 'drop-reply';
      const claimPass = coldClaim.maintenance(afterA2Deadline);
      void claimPass.catch(() => undefined);
      await vi.waitFor(() => expect(host.deletes).toHaveLength(1), { timeout: 6_000 });
      await coldClaim.crashProcess();
      await claimPass.catch(() => undefined);

      shouldFaultAfterCover = true;
      host.interceptSandboxDelete = 'hold';
      const coldCut = await openCrashRecoveryNode({
        dataRoot,
        host,
        freshRoot: false,
        cuts: {
          vaultMasterKeyHex,
          vaultGrantId: grantId,
          faultAfterCover: () => shouldFaultAfterCover,
        },
      });
      activeNode = coldCut;
      await coldCut.boot();
      await coldCut.connectHost(HEPOCH_E1);
      const stopReply = await coldCut.postJson(
        '/api/nanohost/transport/effects/sandbox.delete/result',
        {
          requestId: deleteId,
          state: 'deleted',
          proofKind: 'exact',
          incarnationId: createdX.incarnationId,
          sandboxId: createdX.sandboxId,
          originPhysicalEpoch: HEPOCH_E1,
          observingPhysicalEpoch: HEPOCH_E1,
          writerObservation: {
            storageRef: createdX.storage.storageRef,
            scopeDigest: createdX.storage.scopeDigest,
            attachmentGeneration: createdX.storage.attachmentGeneration,
            state: 'detached',
          },
        }
      );
      expect(stopReply.status).toBe(204);
      coldCut.startHostPump();
      await coldCut.maintenance(afterA2Deadline);
      await coldCut.authorizePendingCaptureAbandon(REQ('5022'));
      await coldCut.maintenance(afterA2Deadline);

      const coveredSnapshot = (await coldCut.listStorageBindings())[0]!;
      expect(coveredSnapshot.currentSandboxBindingRef).toBeNull();
      expect(requireSchedulerExecutionAttempt(coldCut.coreDb, attemptA2Id).phase).toBe('closing');

      await coldCut.crashProcess();

      // Cold Boot after post-cover crash: original cover stays unchanged, O18 redrives to cleaned, attemptA2 closes, and closed-attempt A's Vault exposure consumer settles.
      shouldFaultAfterCover = false;
      host.interceptSandboxDelete = 'auto';
      const coldFinal = await openCrashRecoveryNode({
        dataRoot,
        host,
        freshRoot: false,
        cuts: {
          vaultMasterKeyHex,
          vaultGrantId: grantId,
        },
      });
      activeNode = coldFinal;
      await coldFinal.boot();
      await coldFinal.connectHost(HEPOCH_E1);
      coldFinal.startHostPump();

      await vi.waitFor(
        async () => {
          await coldFinal.maintenance(afterA2Deadline);
          await coldFinal.authorizePendingCaptureAbandon(REQ('5023'));
          expect(requireSchedulerExecutionAttempt(coldFinal.coreDb, attemptA2Id).phase).toBe(
            'closed'
          );
          const receiptAfter = listVaultInjectionReceipts(coldFinal.coreDb).find(
            (r) => r.agentSessionId === creatorAgentSessionId
          );
          expect(receiptAfter?.exposureEndedAt).not.toBeNull();
        },
        { timeout: 8_000 }
      );

      const finalSnapshot = (await coldFinal.listStorageBindings())[0]!;
      expect(finalSnapshot.storageRef).toBe(coveredSnapshot.storageRef);
      expect(finalSnapshot.revision).toBe(coveredSnapshot.revision);
      expect(finalSnapshot.attachmentGeneration).toBe(coveredSnapshot.attachmentGeneration);
      expect(finalSnapshot.state).toBe(coveredSnapshot.state);
    } finally {
      const db = activeNode?.coreDb;
      await activeNode?.crashProcess();
      await disposeTestStore(dataRoot, ...(db ? [db] : []));
    }
  }, 60_000);

  it('(e) holds queued contenders across crash after O18 physical-cleaned before scope-release ACK and wakes eligible admissions only after actual scope release [S5-O18-CLEANED, S5-ORDINARY-RELEASE, S5-FIFO-WAKE]', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-s5-w1-6e-'));
    const host = createCrashHostState();
    let activeNode: Awaited<ReturnType<typeof openCrashRecoveryNode>> | undefined;
    try {
      let shouldFaultBeforeScopeRelease = true;
      let scopeReleaseFaultHits = 0;
      const checkFaultBeforeScopeRelease = () => {
        if (!shouldFaultBeforeScopeRelease) return false;
        scopeReleaseFaultHits += 1;
        return true;
      };
      const live = await openCrashRecoveryNode({
        dataRoot,
        host,
        freshRoot: true,
        cuts: {
          faultBeforeScopeRelease: checkFaultBeforeScopeRelease,
        },
      });
      activeNode = live;
      await live.connectHost(HEPOCH_E1);
      live.startHostPump();

      const turnA = await live.startTask(
        REQ('601'),
        'W1-6e Turn A crashes before scope release ACK'
      );
      await vi.waitFor(() => expect(host.launchedTurns.has(turnA)).toBe(true), { timeout: 6_000 });
      const createdX = host.creates[0]!;
      expect(createdX.incarnationId).toMatch(/^sbxi_/);
      const attemptAId = listOpenSchedulerExecutionAttempts(live.coreDb)[0]!.attemptId;

      // Queue eligible contender B on a sibling Thread while X is occupied by A.
      const threadB = await live.store.createThread(DEMO_WORKSPACE_ID, 'W1-6e Queued Contender B');
      const turnB = await live.startTask(
        REQ('602'),
        'W1-6e contender B awaits actual scope-release ACK',
        DEMO_WORKSPACE_ID,
        threadB.id
      );
      await delay(60);
      expect(host.launchedTurns.has(turnB)).toBe(false);

      // Fail A: terminal handoff and O18 commit, then releaseTerminalScopes faults before scope-release ACK!
      await live.reportFinalStatus(turnA, 'failed', 'A failed before scope-release ACK');
      await vi.waitFor(() => expect(scopeReleaseFaultHits).toBeGreaterThanOrEqual(1), {
        timeout: 6_000,
      });
      await delay(80);
      expect(requireSchedulerExecutionAttempt(live.coreDb, attemptAId).phase).toBe('closing');
      expect(host.launchedTurns.has(turnB)).toBe(false);
      const bBeforeCrash = listSchedulerAdmissionEntriesForWorkspace(
        live.coreDb,
        DEMO_WORKSPACE_ID
      ).find((entry) => entry.turnId === turnB);
      expect(bBeforeCrash?.status).toBe('queued');

      await live.crashProcess();

      // Cold Boot with fault still active during initial boot check: contender B must still remain queued until actual scope-release ACK runs.
      const afterDeadline = () => new Date(Date.now() + 10_800_000).toISOString();
      const cold = await openCrashRecoveryNode({
        dataRoot,
        host,
        freshRoot: false,
        cuts: {
          faultBeforeScopeRelease: checkFaultBeforeScopeRelease,
        },
      });
      activeNode = cold;
      await cold.boot();
      await cold.connectHost(HEPOCH_E1);

      const bAfterBootBeforeRelease = listSchedulerAdmissionEntriesForWorkspace(
        cold.coreDb,
        DEMO_WORKSPACE_ID
      ).find((entry) => entry.turnId === turnB);
      expect(bAfterBootBeforeRelease?.status).toBe('queued');
      expect(host.launchedTurns.has(turnB)).toBe(false);

      let wakes = 0;
      const unsubscribe = subscribeSchedulerCapacityWake(cold.coreDb.dataRoot, () => {
        wakes += 1;
      });
      try {
        shouldFaultBeforeScopeRelease = false;
        cold.startHostPump();

        await vi.waitFor(
          async () => {
            await cold.maintenance(afterDeadline);
            await cold.reconcile();
            expect(requireSchedulerExecutionAttempt(cold.coreDb, attemptAId).phase).toBe('closed');
            expect(host.launchedTurns.has(turnB)).toBe(true);
          },
          { timeout: 8_000 }
        );
        expect(wakes).toBeGreaterThanOrEqual(1);

        await cold.reportFinalStatus(turnB, 'completed', 'B completed after scope release');
        await vi.waitFor(() => expect(cold.store.getTurnById(turnB).status).toBe('completed'), {
          timeout: 6_000,
        });
      } finally {
        unsubscribe();
      }
    } finally {
      const db = activeNode?.coreDb;
      await activeNode?.crashProcess();
      await disposeTestStore(dataRoot, ...(db ? [db] : []));
    }
  }, 60_000);
});
