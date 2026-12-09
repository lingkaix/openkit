import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import {
  type ClientHttp2Session,
  connect as connectHttp2,
  createServer as createHttp2Server,
  type IncomingHttpHeaders,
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
import { listOpenSchedulerExecutionAttempts } from '../runtime/execution-attempt-records.js';
import {
  classifyNanoHostAttemptsAfterRestart,
  runNanoHostAttemptRecoveryMaintenance,
} from '../runtime/nanohost-attempt-recovery.js';
import { bindCreateReceiptRecovery } from '../runtime/nanohost-create-settlement.js';
import { nanoHostSandboxId } from '../runtime/nanohost-effect-identity.js';
import { NanoHostCleanupFencePendingError } from '../runtime/nanohost-runtime-target.js';
import {
  createProductionNanoHostSessionDispatch,
  type NanoHostEffectOperation,
  type NanoHostSessionEffectRequest,
} from '../runtime/nanohost-session-dispatch.js';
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
import { requireSchedulerExecutionAttemptAdmissionContext } from '../scheduler-records.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import { readDataRootLayoutMarker } from '../storage/fs-layout.js';
import { transitionAdmittedNanoHostRuntimeTarget } from '../storage/nanohost-transport-owner.js';
import { testNanoHostRecoveryJoins } from '../test-support/admitted-nanohost.js';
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
const REQ = (suffix: string) => `019af593-0000-7000-8000-${suffix.padStart(12, '0')}`;
const BASELINE_PAIR = {
  tree: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
  manifest: 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391',
};
const CANDIDATE_PAIR = {
  tree: '5555555555555555555555555555555555555555',
  manifest: '6666666666666666666666666666666666666666',
};

interface WireReply {
  readonly status: number;
  readonly headers: IncomingHttpHeaders & Record<string, string | string[] | undefined>;
  readonly body: Buffer;
}

async function postHttp2Json(
  client: ClientHttp2Session,
  path: string,
  body: unknown,
  extraHeaders: Readonly<Record<string, string>> = {}
): Promise<WireReply> {
  const payload = Buffer.from(JSON.stringify(body), 'utf8');
  const stream = client.request({
    ':method': 'POST',
    ':path': path,
    'content-type': 'application/json',
    'content-length': String(payload.byteLength),
    ...extraHeaders,
  });
  const response = once(stream, 'response');
  stream.end(payload);
  const [headers] = (await response) as [
    IncomingHttpHeaders & Record<string, string | string[] | undefined>,
  ];
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return { status: Number(headers[':status']), headers, body: Buffer.concat(chunks) };
}

async function postHttp2Bytes(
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
  return { status: Number(headers[':status']), headers, body: Buffer.concat(chunks) };
}

interface ConcurrencyRevocationHostState {
  currentEpoch: string;
  creates: Array<{
    readonly requestId: string;
    readonly incarnationId: string;
    readonly sandboxId: string;
    readonly storage: {
      readonly storageRef: string;
      readonly scopeDigest: string;
      readonly attachmentGeneration: number;
    };
  }>;
  deletes: Array<{ readonly requestId: string; readonly incarnationId: string }>;
  imports: Array<{
    readonly requestId: string;
    readonly incarnationId: string;
    readonly slot: string;
    readonly relativePath: string;
  }>;
  harnessCommands: Array<{
    readonly operation: string;
    readonly agentSessionId: string;
    readonly turnId: string | null;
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
      readonly workspaceId: string;
      readonly threadId: string;
      readonly agentSessionId: string;
      readonly packageSnapshotId: string;
      readonly workerControlToken: string;
      readonly inferenceToken: string;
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
      readonly status: 'completed' | 'failed' | 'interrupted';
      readonly stopReason: 'completed' | 'error' | 'interrupted';
      readonly text: string;
    }
  >;
  captureMode: 'auto' | 'hold' | 'fail-next';
  holdSessionOpen: boolean;
}

async function openConcurrencyRevocationFixture(
  dataRoot: string,
  host: ConcurrencyRevocationHostState,
  options: { holdReleaseTerminalScopes?: () => Promise<void> } = {}
) {
  const coreDb = createTestCoreDb(dataRoot);
  const store = createTestStore({ dataRoot });
  ensureLocalUser(coreDb);
  await seedDemoWorkspace(store, FIXTURE_LOCAL_USER_ID, []);
  recordWorkspaceOwnerMembership({
    coreDb,
    ownerUserId: FIXTURE_LOCAL_USER_ID,
    workspaceId: DEMO_WORKSPACE_ID,
  });

  const vaultUnlockState = createVaultUnlockState({
    backendKind: 'encrypted-file',
    storeDir: join(dataRoot, 'vault'),
  });
  vaultUnlockState.unlock({
    masterKey: Buffer.from((randomUUID() + randomUUID()).replaceAll('-', '').slice(0, 64), 'hex'),
  });

  async function provisionRuntimeFileGrant(label: string) {
    const referenceId = testEntityId('vault', `${label}-${randomUUID()}`);
    const grantId = testEntityId('grant', `${label}-${randomUUID()}`);
    vaultUnlockState.backend().store({
      referenceId,
      material: `secret-material-${label}-${randomUUID()}`,
      metadata: { ownerScope: 'workspace', workspaceId: DEMO_WORKSPACE_ID },
    });
    await createVaultReference(coreDb, {
      referenceId,
      ownerScope: 'workspace',
      workspaceId: DEMO_WORKSPACE_ID,
      displayName: `S5 W1-3 ${label}`,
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
    return { referenceId, grantId };
  }

  const grantA = await provisionRuntimeFileGrant('grant-a');
  const grantB = await provisionRuntimeFileGrant('grant-b');

  const buildManifest = (agentId: string, grantId: string | null) => ({
    ...createTestAgentSetup({
      requiredCapabilities: [],
      credentialDeclarations: grantId
        ? [
            {
              id: 'mounted',
              requirementId: 'mounted',
              vaultGrantId: grantId,
              visibility: 'runtime-file',
              targetPath: '/sandbox/mounted-secret',
            },
          ]
        : [],
    }).manifest,
    id: agentId,
  });

  const manifestA = buildManifest('agent_w13_a', grantA.grantId);
  const manifestB = buildManifest('agent_w13_b', grantB.grantId);
  const manifestPlain = buildManifest('agent_w13_plain', null);
  const allManifests = [manifestA, manifestB, manifestPlain];
  let activeAgentId = manifestA.id;
  const nanoHostStorage = await admitTestNativeEnvironmentForRoot(coreDb, manifestA);
  const deploymentId = readDataRootLayoutMarker(dataRoot).deploymentId;
  const target = { deploymentId, identityId: 'target_local', targetId: 'target_local' };
  const authority = createNanoHostTransportSessionAuthority();
  const fileAdmission = new FileStorageAdmission(dataRoot, () => 0n);
  const rawDispatch = createProductionNanoHostSessionDispatch({
    coreDb,
    fileAdmission,
    nativeStorage: nanoHostStorage,
    readCreateReceiptRecovery: bindCreateReceiptRecovery(() => nanoHostStorage.value.owner),
    sessionAuthority: authority,
    settlePreparedImage: (imageInput) =>
      settlePreparedNanoHostImage(coreDb, nanoHostStorage, imageInput),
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
    nanoHostStorage
  );
  const providerRegistry = new ProviderRegistry([
    {
      defaultModel: 'openai/gpt-5.2',
      displayName: 'S5 W1-3 wire provider',
      id: 'agent-openrouter',
      kind: 'local',
      models: ['openai/gpt-5.2'],
    },
  ]);
  const gatewayConfig = createTestGatewayConfig();
  const readRuntimeConfig = () => ({
    ...loadRuntimeConfig(dataRoot),
    agentManifests: allManifests,
    gatewayConfig,
    providerRegistry,
    openKitConfig: {
      defaults: { defaultAgentId: activeAgentId },
      nanohost: {
        bind: { host: '127.0.0.1', port: 17672 },
        credentialRef: 's5-w1-3-fixture',
        deploymentId,
        identityId: target.identityId,
        maxActiveTurnsPerSandbox: 1,
        rendezvousUrl: 'https://localhost:17672',
      },
    },
  });
  const baseJoins = testNanoHostRecoveryJoins(nanoHostStorage);
  const nanoHostRecovery = options.holdReleaseTerminalScopes
    ? {
        ...baseJoins,
        releaseTerminalScopes: async (
          attemptId: string,
          fenceRef: string,
          mode?: 'recovery' | 'turn-end'
        ) => {
          await options.holdReleaseTerminalScopes!();
          return baseJoins.releaseTerminalScopes(attemptId, fenceRef, mode);
        },
      }
    : baseJoins;
  const workerLifecycleRuntime = createConfiguredWorkerLifecycleRuntime({
    coreDb,
    env: {},
    fileAdmission,
    nanoHostRecovery,
    nanoHostSessionDispatch: dispatch,
    readRuntimeConfig,
    releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
    store,
    vaultBackend: () => vaultUnlockState.backend(),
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
    intervalMs: 60,
    maxDispatches: 4,
    onError: () => undefined,
    providerCredentialConfigured: () => true,
    runtimeConfigSnapshot: readRuntimeConfig,
    store,
    turnExecutor: workerLifecycleRuntime.turnExecutor,
  });
  const app = createApp({
    agentManifests: allManifests,
    coreDb,
    dataRoot,
    fileAdmission,
    gatewayConfig,
    localUserId: FIXTURE_LOCAL_USER_ID,
    nanoHostSessionDispatch: dispatch,
    nanoHostStorage,
    nanohostTransportSessionAuthority: authority,
    openKitConfig: readRuntimeConfig().openKitConfig,
    providerRegistry,
    releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
    store,
    turnExecutor: workerLifecycleRuntime.turnExecutor,
    vaultUnlockState,
    workerControlGateway,
  });

  const recoveryInput = {
    admittedNanoHostRecovery: {
      state: 'ready' as const,
      value: bindBootNanoHostAttemptRecovery(
        nanoHostStorage.value.owner,
        {
          coreDb,
          reconcileAcceptedFinalStatus: workerLifecycleRuntime.reconcileAcceptedFinalStatus,
        },
        {
          cleanupClaimedBackendSession: workerLifecycleRuntime.cleanupClaimedBackendSession,
          commitOrphanAudit: nanoHostStorage.value.owner.commitOrphanAudit,
          commitOrphanRetirement: (retirement, audit) =>
            nanoHostStorage.value.owner.classifyRecovery({ ...retirement, audit }),
          commitPhysicalTransition: (transition, authorize) =>
            nanoHostStorage.value.owner.classifyRecovery(
              transition,
              authorize ? { authorize } : undefined
            ),
          inspectDetachedStorage: createWorkerEnvironmentRuntimeEffects(
            dispatch,
            TEST_WORKER_RELEASE_IDENTITY
          ).inspectStorage,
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
    executionBackend: workerLifecycleRuntime.turnExecutor.executionBackend!,
    firstClaimedCleanupOperation: workerLifecycleRuntime.firstClaimedCleanupOperation,
    isTurnExecutionActive: workerLifecycleRuntime.isTurnExecutionActive,
    prepareBackendCleanup: workerLifecycleRuntime.prepareBackendCleanup,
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
      return { status: result.status as 'interrupted' | 'failed' };
    },
    reconcileAcceptedFinalStatus: workerLifecycleRuntime.reconcileAcceptedFinalStatus,
    reconcileExecutions: () => workerLifecycleRuntime.executionReconciler.runOnce(),
    ...(workerLifecycleRuntime.releaseRecoveryScopes
      ? { releaseRecoveryScopes: workerLifecycleRuntime.releaseRecoveryScopes }
      : {}),
    store,
  };

  let physical: object | undefined;
  let generation = 0;
  let client: ClientHttp2Session | undefined;
  let pumpRunning = false;
  let pumpTask: Promise<void> | undefined;
  let pumpError: unknown;
  const listener = getRequestListener(app.fetch);
  const server = createHttp2Server((request, response) => {
    const incomingPhysical = readNanoHostPhysicalConnectionContext(request);
    if (incomingPhysical && physical !== incomingPhysical) {
      physical = incomingPhysical;
      authority.admit({
        connectionGeneration: generation,
        identityId: target.identityId,
        physicalConnection: incomingPhysical,
      });
    }
    void listener(request, response);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing H2 listen address.');
  const origin = `http://127.0.0.1:${address.port}`;

  async function postJson(
    path: string,
    body: unknown,
    extraHeaders: Readonly<Record<string, string>> = {}
  ): Promise<WireReply> {
    if (!client) throw new Error('Host H2 client not connected.');
    return postHttp2Json(client, path, body, extraHeaders);
  }

  async function postBytes(
    path: string,
    payload: Buffer,
    headersToSend: Readonly<Record<string, string>>
  ): Promise<WireReply> {
    if (!client) throw new Error('Host H2 client not connected.');
    return postHttp2Bytes(client, path, payload, headersToSend);
  }

  async function stepHostOnce(): Promise<boolean> {
    if (!client || client.closed || client.destroyed) return false;
    let progressed = false;
    const autoEffects: readonly NanoHostEffectOperation[] = [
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

    for (const op of autoEffects) {
      if (op === 'workspace.collect' && host.captureMode === 'hold') continue;
      const poll = await postJson(`/api/nanohost/transport/effects/${op}`, {});
      if (poll.status === 204 || poll.status === 503) continue;
      if (poll.status !== 200) throw new Error(`Host poll ${op} failed with ${poll.status}`);
      progressed = true;

      if (op === 'reference.import') {
        const requestId = String(poll.headers['x-openkit-request-id'] ?? '');
        const incarnationId = String(poll.headers['x-openkit-incarnation-id'] ?? '');
        const sandboxId = nanoHostSandboxId(incarnationId);
        const slot = String(poll.headers['x-openkit-slot'] ?? '');
        const encodedRelativePath = String(poll.headers['x-openkit-relative-path'] ?? '');
        const relativePath = encodedRelativePath
          .split('/')
          .map((segment) => decodeURIComponent(segment))
          .join('/');
        const entryKind = String(poll.headers['x-openkit-entry-kind'] ?? 'file');
        const byteLength =
          entryKind === 'file' ? Number(poll.headers['x-openkit-byte-length'] ?? '0') : 0;
        host.imports.push({ requestId, incarnationId, slot, relativePath });
        const reply = await postJson('/api/nanohost/transport/effects/reference.import/result', {
          requestId,
          state: 'imported',
          reference: `sandbox://${sandboxId}/${slot}/${relativePath}`,
          byteLength,
          ...(slot === 'runtime-credential' || slot === 'runtime-credential-replace'
            ? {
                credentialProtection: {
                  ephemeral: true,
                  outsideRetainedStorage: true,
                  excludedFromCapture: true,
                  excludedFromExport: true,
                },
              }
            : {}),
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
        host.creates.push({
          requestId,
          incarnationId: String(command.incarnationId),
          sandboxId: String(command.sandboxId),
          storage: command.storage as ConcurrencyRevocationHostState['creates'][number]['storage'],
        });
        const receipt = stockCreateReceipt(command, host.currentEpoch);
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
        if (command.mode === 'baseline') {
          const reply = await postJson('/api/nanohost/transport/effects/workspace.collect/result', {
            requestId,
            outcome: 'baseline',
            head: BASELINE_PAIR,
          });
          expect(reply.status).toBe(204);
          continue;
        }
        if (host.captureMode === 'fail-next') {
          host.captureMode = 'auto';
          const reply = await postJson('/api/nanohost/transport/effects/workspace.collect/result', {
            requestId,
            outcome: 'effect_failed',
          });
          expect(reply.status).toBe(204);
          continue;
        }
        const reply = await postJson('/api/nanohost/transport/effects/workspace.collect/result', {
          requestId,
          outcome: 'no_new_head',
          unstable: false,
        });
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
        const lineage = reported!.lineage;
        const relativePath = String(command.relativePath);
        const records = relativePath.endsWith('/events.jsonl')
          ? [
              terminalEvent({
                lineage,
                sequence: 1,
                data: {
                  status: reported!.status,
                  stopReason: reported!.stopReason,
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
                  text: reported!.text,
                },
              },
            ];
        const bytes = Buffer.from(`${records.map((entry) => JSON.stringify(entry)).join('\n')}\n`);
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
        const incarnationId = String(command.incarnationId);
        const sandboxId = String(command.sandboxId);
        host.deletes.push({ requestId, incarnationId });
        host.activeBridge = null;
        const created = host.creates.find((candidate) => candidate.incarnationId === incarnationId);
        const reply = await postJson('/api/nanohost/transport/effects/sandbox.delete/result', {
          requestId,
          state: 'deleted',
          proofKind: 'exact',
          incarnationId,
          sandboxId,
          originPhysicalEpoch: host.currentEpoch,
          observingPhysicalEpoch: host.currentEpoch,
          ...(created
            ? {
                writerObservation: {
                  storageRef: created.storage.storageRef,
                  scopeDigest: created.storage.scopeDigest,
                  attachmentGeneration: created.storage.attachmentGeneration,
                  state: 'detached',
                },
              }
            : {}),
        });
        expect(reply.status).toBe(204);
      }
    }

    if (host.activeBridge) {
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
        const cmd = JSON.parse(harnessPoll.body.toString('utf8')) as {
          harnessInstanceId: string;
          operationId: string;
          sequence: number;
          operation: string;
          body: Record<string, unknown>;
        };
        if (cmd.operation === 'session.open' && host.holdSessionOpen) {
          return false;
        }
        progressed = true;
        const agentSessionId = String(cmd.body.agentSessionId);
        const turnId = typeof cmd.body.turnId === 'string' ? cmd.body.turnId : null;
        host.harnessCommands.push({ operation: cmd.operation, agentSessionId, turnId });
        let harness = host.bindings.get(cmd.harnessInstanceId);
        if (!harness) {
          harness = new Map();
          host.bindings.set(cmd.harnessInstanceId, harness);
        }
        let binding = harness.get(agentSessionId);
        if (!binding && cmd.operation === 'session.open') {
          binding = { state: 'new', turnId: null, nativeHandleReady: false };
          harness.set(agentSessionId, binding);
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
          binding!.turnId = turnId!;
          const turnRecord = store.getTurnById(turnId!);
          host.launchedTurns.set(turnId!, {
            turnId: turnId!,
            workspaceId:
              turnRecord.owner.kind === 'workspace'
                ? turnRecord.owner.workspaceId
                : DEMO_WORKSPACE_ID,
            threadId: turnRecord.threadId,
            agentSessionId,
            packageSnapshotId: String(cmd.body.packageSnapshotId),
            workerControlToken: String(cmd.body.workerControlToken),
            inferenceToken: String(cmd.body.inferenceToken ?? ''),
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
        if (cmd.operation === 'turn.interrupt') {
          const targetTurnId = turnId ?? binding?.turnId ?? null;
          if (targetTurnId && host.launchedTurns.has(targetTurnId)) {
            void reportFinalStatus(targetTurnId, 'interrupted', 'interrupted').catch(
              () => undefined
            );
          }
        }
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

  async function connectHost(physicalEpoch: string) {
    await stopHostPump();
    if (physical) authority.closePhysicalConnection(physical);
    client?.destroy();
    physical = undefined;
    host.currentEpoch = physicalEpoch;
    const allocated = await transitionAdmittedNanoHostRuntimeTarget(nanoHostStorage.value, {
      kind: 'allocate',
      ...target,
      observedAt: new Date().toISOString(),
    });
    if (allocated.state !== 'ready' || !allocated.value) {
      throw new Error('Failed to allocate RuntimeTarget generation.');
    }
    generation = allocated.value.connectionGeneration;
    client = connectHttp2(origin);
    const readiness = await postJson('/api/nanohost/transport/session/readiness', {
      physicalEpoch,
      receiptStoreId: TEST_CREATE_RECEIPT_STORE_ID,
    });
    expect(readiness.status).toBe(204);
  }

  async function startTask(
    requestId: string,
    prompt: string,
    workspaceId = DEMO_WORKSPACE_ID,
    threadId = DEMO_THREAD_ID,
    agentId = activeAgentId
  ): Promise<string> {
    for (let retry = 0; ; retry += 1) {
      const response = await app.request(
        ...operationRequest(
          'task.start',
          { workspaceId, threadId },
          { body: JSON.stringify({ requestId, input: prompt, agentId }) }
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

  async function requestLayoutReport() {
    for (let retry = 0; ; retry += 1) {
      const response = await app.request(...operationRequest('storage.layout-report', {}));
      if (response.status === 503 && retry < 40) {
        await delay(15);
        continue;
      }
      return response;
    }
  }

  async function reportFinalStatus(
    turnId: string,
    status: 'completed' | 'failed' | 'interrupted',
    text = 'ok'
  ) {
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
    const stopReason =
      status === 'completed'
        ? ('completed' as const)
        : status === 'interrupted'
          ? ('interrupted' as const)
          : ('error' as const);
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

  async function revokeGrant(grantId: string, requestId: string) {
    return app.request(
      ...operationRequest(
        'vault.grant-revoke',
        { workspaceId: DEMO_WORKSPACE_ID, grantId },
        {
          body: JSON.stringify({
            ownerScope: 'workspace',
            workspaceId: DEMO_WORKSPACE_ID,
            grantId,
            requestId,
          }),
        }
      )
    );
  }

  async function closeFixture() {
    if (crashed) return;
    crashed = true;
    const swallowPostCrashFence = (reason: unknown) => {
      if (reason instanceof NanoHostCleanupFencePendingError) return;
    };
    process.on('unhandledRejection', swallowPostCrashFence);
    try {
      await stopHostPump();
      try {
        await Promise.resolve(schedulerRetry.stop());
      } catch {
        // Ignore teardown error.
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
      await Promise.resolve(authority.closeAllPhysicalConnections()).catch(() => undefined);
      physical = undefined;
      if (server.listening) {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
      vaultUnlockState.lock();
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
    grantA,
    grantB,
    setActiveGrant(grantId: string | null) {
      activeAgentId =
        grantId === grantA.grantId
          ? manifestA.id
          : grantId === grantB.grantId
            ? manifestB.id
            : manifestPlain.id;
    },
    requestLayoutReport,
    connectHost,
    startHostPump,
    stopHostPump,
    postJson,
    postBytes,
    startTask,
    reportFinalStatus,
    revokeGrant,
    closeFixture,
    boot: async () => {
      await runSchedulerRestartRecovery(coreDb, recoveryInput);
      return classifyNanoHostAttemptsAfterRestart(coreDb, recoveryInput);
    },
    maintenance: async () => {
      await runSchedulerRecoveryMaintenance(coreDb, recoveryInput).catch(() => undefined);
      await runNanoHostAttemptRecoveryMaintenance(coreDb, recoveryInput).catch(() => undefined);
    },
    reconcile: () => workerLifecycleRuntime.executionReconciler.runOnce(),
    getPumpError: () => pumpError,
  };
}

describe('W1-3 concurrency, capture disposition, and urgent guest-direct-bytes revocation contract [S5-INGRESS-SEAL, S5-ORDINARY-RELEASE, S5-7-NO-FINAL-EXIT]', () => {
  it('(i) handles B cancellation and revocation on both sides of the member seal and whole-X decision with concurrent storage.layout-report, bounded Host commands, and mounted wipe [S5-INGRESS-SEAL, S5-ORDINARY-RELEASE]', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-s5-w1-3i-'));
    const host: ConcurrencyRevocationHostState = {
      currentEpoch: HEPOCH_E1,
      creates: [],
      deletes: [],
      imports: [],
      harnessCommands: [],
      activeBridge: null,
      bindings: new Map(),
      launchedTurns: new Map(),
      reportedTurns: new Map(),
      captureMode: 'auto',
      holdSessionOpen: false,
    };
    let fixture: Awaited<ReturnType<typeof openConcurrencyRevocationFixture>> | undefined;
    try {
      fixture = await openConcurrencyRevocationFixture(dataRoot, host);
      await fixture.connectHost(HEPOCH_E1);
      fixture.startHostPump();

      const turnA = await fixture.startTask(REQ('101'), 'W1-3i Turn A with mounted grantA');
      await vi.waitFor(() => expect(host.launchedTurns.has(turnA)).toBe(true), { timeout: 6_000 });
      await fixture.reportFinalStatus(turnA, 'completed', 'A completed');
      await vi.waitFor(
        () => {
          expect(fixture!.store.getTurnById(turnA).status).toBe('completed');
          expect(listOpenSchedulerExecutionAttempts(fixture!.coreDb)).toHaveLength(0);
        },
        { timeout: 6_000 }
      );
      await delay(40);

      // Side 1: cancel B BEFORE A crosses the member seal (while A's departure capture is held) alongside concurrent storage.layout-report.
      fixture.setActiveGrant(fixture.grantB.grantId);
      host.captureMode = 'hold';
      const threadB1 = await fixture.store.createThread(DEMO_WORKSPACE_ID, 'W1-3i Pre-Seal B1');
      const turnB1 = await fixture.startTask(
        REQ('102'),
        'W1-3i B1 cancelled before member seal',
        DEMO_WORKSPACE_ID,
        threadB1.id
      );
      await delay(60);

      const [interruptPreSeal, layoutPreSeal] = await Promise.all([
        fixture.app.request(
          ...operationRequest(
            'turn.interrupt',
            { workspaceId: DEMO_WORKSPACE_ID, threadId: threadB1.id, turnId: turnB1 },
            { body: JSON.stringify({ requestId: REQ('103') }) }
          )
        ),
        fixture.requestLayoutReport(),
      ]);
      expect([200, 202]).toContain(interruptPreSeal.status);
      expect(layoutPreSeal.status).toBe(200);

      host.captureMode = 'auto';
      await vi.waitFor(
        () => {
          expect(['cancelled', 'interrupted', 'failed']).toContain(
            fixture!.store.getTurnById(turnB1).status
          );
          expect(listOpenSchedulerExecutionAttempts(fixture!.coreDb)).toHaveLength(0);
        },
        { timeout: 6_000 }
      );
      expect(host.launchedTurns.has(turnB1)).toBe(false);
      expect(host.deletes).toHaveLength(0);

      // Verify A remains eligible on DEMO_THREAD_ID after pre-seal cancellation of B1.
      fixture.setActiveGrant(fixture.grantA.grantId);
      const turnA2 = await fixture.startTask(REQ('104'), 'W1-3i Turn A2 still eligible warm');
      await vi.waitFor(() => expect(host.launchedTurns.has(turnA2)).toBe(true), { timeout: 6_000 });
      expect(host.creates).toHaveLength(1);
      await fixture.reportFinalStatus(turnA2, 'completed', 'A2 completed');
      await vi.waitFor(
        () => {
          expect(fixture!.store.getTurnById(turnA2).status).toBe('completed');
          expect(listOpenSchedulerExecutionAttempts(fixture!.coreDb)).toHaveLength(0);
        },
        { timeout: 6_000 }
      );
      await delay(40);

      // Side 2: switch to grantB, cross the member seal and observe the mounted wipe (runtime-credential-replace), then cancel/revoke with concurrent storage.layout-report.
      fixture.setActiveGrant(fixture.grantB.grantId);
      const threadB2 = await fixture.store.createThread(DEMO_WORKSPACE_ID, 'W1-3i Post-Seal B2');
      const turnB2 = await fixture.startTask(
        REQ('105'),
        'W1-3i B2 post-seal mounted wipe and concurrent layout report',
        DEMO_WORKSPACE_ID,
        threadB2.id
      );
      await vi.waitFor(
        () => {
          expect(host.imports.some((entry) => entry.slot === 'runtime-credential-replace')).toBe(
            true
          );
          expect(host.launchedTurns.has(turnB2)).toBe(true);
        },
        { timeout: 6_000 }
      );

      const [interruptPostSeal, layoutPostSeal] = await Promise.all([
        fixture.app.request(
          ...operationRequest(
            'turn.interrupt',
            { workspaceId: DEMO_WORKSPACE_ID, threadId: threadB2.id, turnId: turnB2 },
            { body: JSON.stringify({ requestId: REQ('106') }) }
          )
        ),
        fixture.requestLayoutReport(),
      ]);
      expect([200, 202]).toContain(interruptPostSeal.status);
      expect(layoutPostSeal.status).toBe(200);

      await vi.waitFor(
        () => {
          expect(['interrupted', 'cancelled', 'failed']).toContain(
            fixture!.store.getTurnById(turnB2).status
          );
          expect(listOpenSchedulerExecutionAttempts(fixture!.coreDb)).toHaveLength(0);
        },
        { timeout: 6_000 }
      );
      expect(host.deletes.length).toBeLessThanOrEqual(1);
    } finally {
      const db = fixture?.coreDb;
      await fixture?.closeFixture();
      await disposeTestStore(dataRoot, ...(db ? [db] : []));
    }
  }, 60_000);

  it('(ii) delays an admitted publisher across disposition, records capture failure, and carries sandbox.delete only after public sync.recovery-decide abandon [S5-ORDINARY-RELEASE]', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-s5-w1-3ii-'));
    const host: ConcurrencyRevocationHostState = {
      currentEpoch: HEPOCH_E1,
      creates: [],
      deletes: [],
      imports: [],
      harnessCommands: [],
      activeBridge: null,
      bindings: new Map(),
      launchedTurns: new Map(),
      reportedTurns: new Map(),
      captureMode: 'auto',
      holdSessionOpen: false,
    };
    let fixture: Awaited<ReturnType<typeof openConcurrencyRevocationFixture>> | undefined;
    try {
      fixture = await openConcurrencyRevocationFixture(dataRoot, host);
      fixture.setActiveGrant(null);
      await fixture.connectHost(HEPOCH_E1);
      fixture.startHostPump();

      const turnA = await fixture.startTask(REQ('201'), 'W1-3ii Turn A baseline');
      await vi.waitFor(() => expect(host.launchedTurns.has(turnA)).toBe(true), { timeout: 6_000 });
      await fixture.reportFinalStatus(turnA, 'completed', 'A completed');
      await vi.waitFor(
        () => {
          expect(fixture!.store.getTurnById(turnA).status).toBe('completed');
          expect(listOpenSchedulerExecutionAttempts(fixture!.coreDb)).toHaveLength(0);
        },
        { timeout: 6_000 }
      );
      await delay(40);

      // Hold A's idle departure capture while admitted, run reconciler disposition checks (verifying Delete is held), then fail capture and authorize abandon via sync.recovery-decide.
      host.captureMode = 'hold';
      const threadB = await fixture.store.createThread(DEMO_WORKSPACE_ID, 'W1-3ii Trigger B');
      const turnB = await fixture.startTask(
        REQ('202'),
        'W1-3ii trigger departure capture failure',
        DEMO_WORKSPACE_ID,
        threadB.id
      );
      await delay(80);
      await fixture.reconcile().catch(() => undefined);
      expect(host.deletes).toHaveLength(0);

      host.captureMode = 'fail-next';
      await vi.waitFor(
        () => {
          expect(['failed', 'interrupted']).toContain(fixture!.store.getTurnById(turnB).status);
        },
        { timeout: 6_000 }
      );
      expect(host.deletes).toHaveLength(0);

      const listRes = await fixture.app.request(
        ...operationRequest('sync.reconciliation-list', { workspaceId: DEMO_WORKSPACE_ID })
      );
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as {
        items: Array<{ id: string; stateAfter: string }>;
      };
      const requiresHuman = listJson.items.filter((item) => item.stateAfter === 'requires-human');
      expect(requiresHuman.length).toBeGreaterThanOrEqual(1);

      for (const record of requiresHuman) {
        const decideRes = await fixture.app.request(
          ...operationRequest(
            'sync.recovery-decide',
            { workspaceId: DEMO_WORKSPACE_ID, reconciliationRecordId: record.id },
            {
              body: JSON.stringify({
                workspaceId: DEMO_WORKSPACE_ID,
                reconciliationRecordId: record.id,
                decision: 'abandon',
                requestId: randomUUID(),
              }),
            }
          )
        );
        expect(decideRes.status).toBe(200);
      }

      // Now an incompatible Turn C evicts X, carrying sandbox.delete once after authorized abandon.
      fixture.setActiveGrant(fixture.grantA.grantId);
      const threadC = await fixture.store.createThread(
        DEMO_WORKSPACE_ID,
        'W1-3ii Post-Abandon Evict'
      );
      void fixture.startTask(
        REQ('204'),
        'W1-3ii evict X after authorized abandon',
        DEMO_WORKSPACE_ID,
        threadC.id
      );

      await vi.waitFor(
        async () => {
          await fixture!.reconcile().catch(() => undefined);
          await fixture!.maintenance().catch(() => undefined);
          expect(host.deletes).toHaveLength(1);
        },
        { timeout: 6_000 }
      );
    } finally {
      const db = fixture?.coreDb;
      await fixture?.closeFixture();
      await disposeTestStore(dataRoot, ...(db ? [db] : []));
    }
  }, 60_000);

  it('(iii) withholds planned sandbox.delete when promised raw capture evidence on disk is corrupted at rest [S5-ORDINARY-RELEASE]', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-s5-w1-3iii-'));
    const host: ConcurrencyRevocationHostState = {
      currentEpoch: HEPOCH_E1,
      creates: [],
      deletes: [],
      imports: [],
      harnessCommands: [],
      activeBridge: null,
      bindings: new Map(),
      launchedTurns: new Map(),
      reportedTurns: new Map(),
      captureMode: 'auto',
      holdSessionOpen: false,
    };
    let fixture: Awaited<ReturnType<typeof openConcurrencyRevocationFixture>> | undefined;
    try {
      fixture = await openConcurrencyRevocationFixture(dataRoot, host);
      fixture.setActiveGrant(null);
      await fixture.connectHost(HEPOCH_E1);
      fixture.startHostPump();

      const turnA = await fixture.startTask(REQ('301'), 'W1-3iii Turn A baseline');
      await vi.waitFor(() => expect(host.launchedTurns.has(turnA)).toBe(true), { timeout: 6_000 });
      await fixture.reportFinalStatus(turnA, 'completed', 'A completed');
      await vi.waitFor(
        () => {
          expect(fixture!.store.getTurnById(turnA).status).toBe('completed');
          expect(listOpenSchedulerExecutionAttempts(fixture!.coreDb)).toHaveLength(0);
        },
        { timeout: 6_000 }
      );
      await delay(40);

      // Hold A's idle departure capture so we can deliver a real binary candidate right after abandoning the initial claim, preserving promised raw bytes on disk while leaving recovery open.
      host.captureMode = 'hold';
      const threadB = await fixture.store.createThread(DEMO_WORKSPACE_ID, 'W1-3iii Trigger B');
      void fixture.startTask(
        REQ('302'),
        'W1-3iii trigger promised raw capture preservation',
        DEMO_WORKSPACE_ID,
        threadB.id
      );

      let collectCommand: Record<string, unknown> | undefined;
      await vi.waitFor(
        async () => {
          const poll = await fixture!.postJson(
            '/api/nanohost/transport/effects/workspace.collect',
            {}
          );
          expect(poll.status).toBe(200);
          collectCommand = JSON.parse(poll.body.toString('utf8')) as Record<string, unknown>;
        },
        { timeout: 6_000 }
      );

      const listBefore = await fixture.app.request(
        ...operationRequest('sync.reconciliation-list', { workspaceId: DEMO_WORKSPACE_ID })
      );
      const listBeforeJson = (await listBefore.json()) as {
        items: Array<{ id: string; stateAfter: string }>;
      };
      const initialClaim = listBeforeJson.items.find(
        (item) => item.stateAfter === 'requires-human'
      )!;
      expect(initialClaim).toBeTruthy();

      const firstAbandon = await fixture.app.request(
        ...operationRequest(
          'sync.recovery-decide',
          { workspaceId: DEMO_WORKSPACE_ID, reconciliationRecordId: initialClaim.id },
          {
            body: JSON.stringify({
              workspaceId: DEMO_WORKSPACE_ID,
              reconciliationRecordId: initialClaim.id,
              decision: 'abandon',
              requestId: REQ('303'),
            }),
          }
        )
      );
      expect(firstAbandon.status).toBe(200);

      // Now deliver the delayed admitted publisher's binary candidate: preserveRawWorkspaceCapture commits complete + collection.json on disk, and recovery reopens with candidateDigest!
      const rawCandidate = Buffer.from('promised-raw-capture-candidate-bytes\n', 'utf8');
      const sha256 = `sha256:${createHash('sha256').update(rawCandidate).digest('hex')}`;
      const previousHead = collectCommand!.previousHead as { tree: string; manifest: string };
      const acceptedBase = collectCommand!.acceptedBase as { tree: string; manifest: string };
      const deliverCandidate = await fixture.postBytes(
        '/api/nanohost/transport/effects/workspace.collect/result',
        rawCandidate,
        {
          'x-openkit-request-id': String(collectCommand!.requestId),
          'x-openkit-head': `${CANDIDATE_PAIR.tree} ${CANDIDATE_PAIR.manifest}`,
          'x-openkit-previous-head': `${previousHead.tree} ${previousHead.manifest}`,
          'x-openkit-accepted-base': `${acceptedBase.tree} ${acceptedBase.manifest}`,
          'x-openkit-unstable': 'false',
          'x-openkit-byte-length': String(rawCandidate.byteLength),
          'x-openkit-sha256': sha256,
        }
      );
      expect(deliverCandidate.status).toBe(204);
      await delay(100);

      const captureDir = join(
        dataRoot,
        'workspaces',
        DEMO_WORKSPACE_ID,
        'evidence',
        'backend',
        'workspace-capture'
      );
      expect(existsSync(captureDir)).toBe(true);
      const collectionDirs = readdirSync(captureDir);
      expect(collectionDirs.length).toBeGreaterThanOrEqual(1);
      const completePath = join(captureDir, collectionDirs[0]!, 'complete');
      const originalBytes = readFileSync(completePath);
      const corruptedBytes = Buffer.from(originalBytes);
      corruptedBytes[0] = corruptedBytes[0]! ^ 0xff;
      writeFileSync(completePath, corruptedBytes);

      const listAfter = await fixture.app.request(
        ...operationRequest('sync.reconciliation-list', { workspaceId: DEMO_WORKSPACE_ID })
      );
      const listAfterJson = (await listAfter.json()) as {
        items: Array<{ id: string; stateAfter: string }>;
      };
      for (const rec of listAfterJson.items.filter((i) => i.stateAfter === 'requires-human')) {
        await fixture.app.request(
          ...operationRequest(
            'sync.recovery-decide',
            { workspaceId: DEMO_WORKSPACE_ID, reconciliationRecordId: rec.id },
            {
              body: JSON.stringify({
                workspaceId: DEMO_WORKSPACE_ID,
                reconciliationRecordId: rec.id,
                decision: 'abandon',
                requestId: randomUUID(),
              }),
            }
          )
        );
      }

      host.captureMode = 'auto';
      await fixture.reconcile().catch(() => undefined);
      await fixture.maintenance().catch(() => undefined);
      await delay(100);

      // Promised-source corruption at rest must fail closed and withhold planned sandbox.delete!
      expect(host.deletes).toHaveLength(0);
    } finally {
      const db = fixture?.coreDb;
      await fixture?.closeFixture();
      await disposeTestStore(dataRoot, ...(db ? [db] : []));
    }
  }, 60_000);

  it('(iv) fences mediated routes immediately and carries one joined sandbox.delete without waiting for capture on urgent guest-direct-bytes revocation while preserving truthful missing output and B own exposure proof [S5-7-NO-FINAL-EXIT]', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-s5-w1-3iv-'));
    const host: ConcurrencyRevocationHostState = {
      currentEpoch: HEPOCH_E1,
      creates: [],
      deletes: [],
      imports: [],
      harnessCommands: [],
      activeBridge: null,
      bindings: new Map(),
      launchedTurns: new Map(),
      reportedTurns: new Map(),
      captureMode: 'auto',
      holdSessionOpen: false,
    };
    let holdRelease = false;
    let releaseHeldScopes: (() => void) | undefined;
    let fixture: Awaited<ReturnType<typeof openConcurrencyRevocationFixture>> | undefined;
    try {
      fixture = await openConcurrencyRevocationFixture(dataRoot, host, {
        holdReleaseTerminalScopes: async () => {
          if (!holdRelease) return;
          await new Promise<void>((resolve) => {
            releaseHeldScopes = resolve;
          });
        },
      });
      fixture.setActiveGrant(fixture.grantA.grantId);
      await fixture.connectHost(HEPOCH_E1);
      fixture.startHostPump();

      // A creates X with grantA and completes so warm B imports its own runtime-file credential on X via pre-launch reference.import.
      const turnA = await fixture.startTask(REQ('401'), 'W1-3iv creator Turn A');
      await vi.waitFor(() => expect(host.launchedTurns.has(turnA)).toBe(true), { timeout: 6_000 });
      await fixture.reportFinalStatus(turnA, 'completed', 'A completed');
      await vi.waitFor(
        () => {
          expect(fixture!.store.getTurnById(turnA).status).toBe('completed');
          expect(listOpenSchedulerExecutionAttempts(fixture!.coreDb)).toHaveLength(0);
        },
        { timeout: 6_000 }
      );
      await delay(40);

      fixture.setActiveGrant(fixture.grantB.grantId);
      const threadB = await fixture.store.createThread(
        DEMO_WORKSPACE_ID,
        'W1-3iv Warm B Urgent Revocation Thread'
      );
      const turnB = await fixture.startTask(
        REQ('402'),
        'W1-3iv warm B open Turn with guest-direct-bytes runtime-file credential',
        DEMO_WORKSPACE_ID,
        threadB.id
      );
      await vi.waitFor(() => expect(host.launchedTurns.has(turnB)).toBe(true), { timeout: 6_000 });
      expect(host.creates).toHaveLength(1);
      const launchedB = host.launchedTurns.get(turnB)!;

      await vi.waitFor(
        () => {
          const receiptsBefore = listVaultInjectionReceipts(fixture!.coreDb);
          const receiptB = receiptsBefore.find(
            (r) =>
              r.grantId === fixture!.grantB.grantId && r.agentSessionId === launchedB.agentSessionId
          );
          expect(receiptB?.exposureClass).toBe('guest-direct-bytes');
          expect(receiptB?.exposureEndedAt).toBeNull();
        },
        { timeout: 5_000 }
      );

      // Hold both workspace.collect (pending capture) and B's ordinary scope release: urgent revocation must NOT wait for collection (fault-tolerance.md:262) and B's exposure proof must end independently while release is held!
      host.captureMode = 'hold';
      holdRelease = true;
      const revokePromise = fixture.revokeGrant(fixture.grantB.grantId, REQ('403'));

      // Mediated inference route must be refused immediately without waiting for physical Stop.
      await delay(50);
      const mediatedInference = await fixture.postJson(
        '/api/worker-inference/v1/responses',
        {
          model: 'openai/gpt-5.2',
          input: 'attempt mediated use after urgent revocation',
        },
        {
          authorization: `Bearer ${launchedB.inferenceToken}`,
        }
      );
      expect([401, 403, 409]).toContain(mediatedInference.status);

      // Urgent containment must carry/join one sandbox.delete for X despite pending capture!
      await vi.waitFor(
        () => {
          expect(host.deletes).toHaveLength(1);
        },
        { timeout: 5_000 }
      );
      const revokeRes = await revokePromise;
      expect([200, 202]).toContain(revokeRes.status);

      // Truthful missing output: Turn B is never marked completed with fabricated output, and ordinary release stays barred while capture/final is unproved.
      expect(fixture.store.getTurnById(turnB).status).not.toBe('completed');

      // B's own guest-direct-bytes exposure ends on B's own pre-launch import proof + physical Stop/cover even while B's release is held.
      await vi.waitFor(
        async () => {
          await fixture!.maintenance().catch(() => undefined);
          const updatedReceiptB = listVaultInjectionReceipts(fixture!.coreDb).find(
            (r) => r.agentSessionId === launchedB.agentSessionId
          );
          expect(updatedReceiptB?.exposureEndedAt).not.toBeNull();
        },
        { timeout: 5_000 }
      );
    } finally {
      holdRelease = false;
      releaseHeldScopes?.();
      const db = fixture?.coreDb;
      await fixture?.closeFixture();
      await disposeTestStore(dataRoot, ...(db ? [db] : []));
    }
  }, 60_000);
});
