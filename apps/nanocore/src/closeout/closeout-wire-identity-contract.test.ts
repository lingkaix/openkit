import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync } from 'node:fs';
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
  workerEnvironmentEffectRequestId,
} from '../runtime/nanohost-effect-identity.js';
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
import { recordWorkspaceOwnerMembership } from '../workspace-membership.js';

const HEPOCH_E1 = TEST_NANOHOST_PHYSICAL_EPOCH;
const HEPOCH_E2 = 'hepoch_019af585-0000-7abc-8123-456789abcdef';
const REQ = (suffix: string) => `019af590-0000-7000-8000-${suffix.padStart(12, '0')}`;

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
  readonly storage: {
    readonly storageRef: string;
    readonly scopeDigest: string;
    readonly attachmentGeneration: number;
    readonly layoutDigest?: string;
    readonly targets: readonly { readonly target: string; readonly volumeRef: string }[];
  };
}

interface ObservedDeleteCommand {
  readonly requestId: string;
  readonly incarnationId: string;
  readonly sandboxId: string;
  readonly backendSessionId: string;
  readonly leaseId: string;
  readonly packageSnapshotId: string;
  readonly originHeader: string | undefined;
  readonly originalStorage:
    | {
        readonly storageRef: string;
        readonly scopeDigest: string;
        readonly attachmentGeneration: number;
      }
    | undefined;
}

function computeCanonicalCreatorDeleteId(created: ObservedCreate): string {
  return createNanoHostEffectRequest(
    {
      backendSessionId: created.backendSessionId,
      packageSnapshotId: created.packageSnapshotId,
    },
    created.leaseId,
    'sandbox.delete',
    { sandboxId: created.sandboxId }
  ).requestId;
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
  return {
    status: Number(headers[':status']),
    headers,
    body: Buffer.concat(chunks),
  };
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
  return {
    status: Number(headers[':status']),
    headers,
    body: Buffer.concat(chunks),
  };
}

interface HostPeerState {
  currentEpoch: string;
  creates: ObservedCreate[];
  deletes: ObservedDeleteCommand[];
  bridgeCloses: Array<{
    readonly requestId: string;
    readonly incarnationId: string;
    readonly attachmentGeneration: number;
  }>;
  storageInspections: Array<{
    readonly requestId: string;
    readonly storageRef: string;
    readonly attachmentGeneration: number;
    readonly keys: readonly string[];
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
      readonly stopReason: 'completed' | 'error' | 'aborted';
      readonly text: string;
    }
  >;
  interceptBridgeClose: 'auto' | 'drop-reply';
  interceptSandboxDelete: 'auto' | 'hold' | 'drop-reply';
  interceptStorageInspect: 'auto' | 'hold';
  holdSessionOpen: boolean;
}

async function openRealWireNode(input: {
  readonly dataRoot: string;
  readonly setup: ReturnType<typeof createTestAgentSetup>;
  readonly host: HostPeerState;
  readonly freshRoot: boolean;
}) {
  const { dataRoot, setup, host, freshRoot } = input;
  const coreDb = createTestCoreDb(dataRoot);
  const store = createTestStore({ dataRoot });
  let nanoHostStorage: Awaited<ReturnType<typeof openAdmittedTestNanoHost>>;
  if (freshRoot) {
    ensureLocalUser(coreDb);
    await seedDemoWorkspace(store, FIXTURE_LOCAL_USER_ID, []);
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: FIXTURE_LOCAL_USER_ID,
      workspaceId: DEMO_WORKSPACE_ID,
    });
    nanoHostStorage = await admitTestNativeEnvironmentForRoot(coreDb, setup.manifest);
  } else {
    nanoHostStorage = await openAdmittedTestNanoHost(coreDb);
  }
  const deploymentId = readDataRootLayoutMarker(dataRoot).deploymentId;
  const target = {
    deploymentId,
    identityId: 'target_local',
    targetId: 'target_local',
  };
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
      displayName: 'S5 W1-2 wire provider',
      id: 'agent-openrouter',
      kind: 'local',
      models: ['openai/gpt-5.2'],
    },
  ]);
  const gatewayConfig = createTestGatewayConfig();
  const readRuntimeConfig = () => ({
    ...loadRuntimeConfig(dataRoot),
    agentManifests: [setup.manifest],
    gatewayConfig,
    providerRegistry,
    openKitConfig: {
      defaults: { defaultAgentId: setup.manifest.id },
      nanohost: {
        bind: { host: '127.0.0.1', port: 17672 },
        credentialRef: 's5-w1-2-fixture',
        deploymentId,
        identityId: target.identityId,
        maxActiveTurnsPerSandbox: 1,
        rendezvousUrl: 'https://localhost:17672',
      },
    },
  });
  const workerLifecycleRuntime = createConfiguredWorkerLifecycleRuntime({
    coreDb,
    env: {},
    fileAdmission,
    nanoHostRecovery: testNanoHostRecoveryJoins(nanoHostStorage),
    nanoHostSessionDispatch: dispatch,
    readRuntimeConfig,
    releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
    store,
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
    intervalMs: 100,
    maxDispatches: 4,
    onError: () => undefined,
    providerCredentialConfigured: () => true,
    runtimeConfigSnapshot: readRuntimeConfig,
    store,
    turnExecutor: workerLifecycleRuntime.turnExecutor,
  });
  const app = createApp({
    agentManifests: [setup.manifest],
    coreDb,
    dataRoot,
    fileAdmission,
    gatewayConfig,
    localUserId: FIXTURE_LOCAL_USER_ID,
    nanoHostSessionDispatch: dispatch,
    nanoHostStorage,
    nanohostTransportSessionAuthority: authority,
    openKitConfig: {
      defaults: { defaultAgentId: setup.manifest.id },
      nanohost: {
        bind: { host: '127.0.0.1', port: 17672 },
        credentialRef: 's5-w1-2-fixture',
        deploymentId,
        identityId: target.identityId,
        rendezvousUrl: 'https://localhost:17672',
      },
    },
    providerRegistry,
    releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
    store,
    workerControlGateway,
    workerLifecycleRuntime,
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
          awaitOriginalResult: undefined,
          cleanupClaimedBackendSession: workerLifecycleRuntime.cleanupClaimedBackendSession,
          commitOrphanAudit: nanoHostStorage.value.owner.commitOrphanAudit,
          commitOrphanRetirement: (retirement, audit) =>
            nanoHostStorage.value.owner.classifyRecovery({ ...retirement, audit }),
          commitPhysicalTransition: (transition, authorize) =>
            nanoHostStorage.value.owner.classifyRecovery(
              transition,
              authorize ? { authorize } : undefined
            ),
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
      ? { releaseRecoveryScopes: workerLifecycleRuntime.releaseRecoveryScopes }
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
      return { status: result.status as 'interrupted' | 'failed' };
    },
    reconcileAcceptedFinalStatus: workerLifecycleRuntime.reconcileAcceptedFinalStatus,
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
  if (!address || typeof address === 'string') {
    throw new Error('Missing HTTP/2 NanoHost wire listen address.');
  }
  const origin = `http://127.0.0.1:${address.port}`;

  async function postJson(
    path: string,
    body: unknown,
    extraHeaders: Readonly<Record<string, string>> = {}
  ): Promise<WireReply> {
    if (!client) throw new Error('Host HTTP/2 client is not connected.');
    return postHttp2Json(client, path, body, extraHeaders);
  }

  async function postBytes(
    path: string,
    payload: Buffer,
    headersToSend: Readonly<Record<string, string>>
  ): Promise<WireReply> {
    if (!client) throw new Error('Host HTTP/2 client is not connected.');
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
      if (op === 'sandbox.delete' && host.interceptSandboxDelete === 'hold') continue;
      if (op === 'storage.inspect' && host.interceptStorageInspect === 'hold') continue;

      const poll = await postJson(`/api/nanohost/transport/effects/${op}`, {});
      if (poll.status === 204 || poll.status === 503) continue;
      if (poll.status !== 200) {
        throw new Error(
          `Host poll ${op} failed with ${poll.status}: ${poll.body.toString('utf8')}`
        );
      }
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
        const storage = command.storage as ObservedCreate['storage'];
        host.creates.push({
          requestId,
          incarnationId: String(command.incarnationId),
          sandboxId: String(command.sandboxId),
          backendSessionId: String(command.backendSessionId),
          leaseId: String(command.leaseId),
          packageSnapshotId: String(command.packageSnapshotId),
          storage,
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
        const observed = {
          requestId,
          incarnationId: String(command.incarnationId),
          attachmentGeneration: Number(command.attachmentGeneration),
        };
        host.bridgeCloses.push(observed);
        host.activeBridge = null;
        if (host.interceptBridgeClose === 'drop-reply') {
          continue;
        }
        const reply = await postJson('/api/nanohost/transport/effects/bridge.close/result', {
          requestId,
          state: 'closed',
        });
        expect(reply.status).toBe(204);
      } else if (op === 'sandbox.delete') {
        const originHeaderRaw = poll.headers['x-openkit-origin-physical-epoch'];
        const originHeader = Array.isArray(originHeaderRaw) ? originHeaderRaw[0] : originHeaderRaw;
        const originalStorage = command.originalStorage as ObservedDeleteCommand['originalStorage'];
        const observed: ObservedDeleteCommand = {
          requestId,
          incarnationId: String(command.incarnationId),
          sandboxId: String(command.sandboxId),
          backendSessionId: String(command.backendSessionId),
          leaseId: String(command.leaseId),
          packageSnapshotId: String(command.packageSnapshotId),
          originHeader,
          originalStorage,
        };
        host.deletes.push(observed);
        host.activeBridge = null;
        for (const harness of host.bindings.values()) {
          for (const binding of harness.values()) binding.state = 'closed';
        }
        if (host.interceptSandboxDelete === 'drop-reply') {
          continue;
        }
        const created = host.creates.find(
          (candidate) => candidate.incarnationId === observed.incarnationId
        );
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
        const keys = Object.keys(command)
          .filter((key) => key !== 'requestId')
          .sort();
        const storageRef = String(command.storageRef);
        const attachmentGeneration = Number(command.attachmentGeneration);
        host.storageInspections.push({
          requestId,
          storageRef,
          attachmentGeneration,
          keys,
        });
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
        if (!binding) {
          throw new Error(`Host received ${cmd.operation} without opened session.`);
        }
        const ready = { nativeHandleState: 'ready', nativeHandleDigest: 'a'.repeat(64) };
        const pendingHandle = { nativeHandleState: 'pending', nativeHandleDigest: null };
        let resultBody: Record<string, unknown>;
        if (cmd.operation === 'session.open') {
          binding.state = 'open';
          resultBody = {
            state: 'open',
            maxActiveTurns: cmd.body.maxActiveTurns,
            ...(cmd.body.resume == null ? pendingHandle : ready),
          };
          binding.nativeHandleReady = cmd.body.resume != null;
        } else if (cmd.operation === 'turn.start') {
          binding.state = 'running';
          const turnId = String(cmd.body.turnId);
          binding.turnId = turnId;
          const turnRecord = store.getTurnById(turnId);
          host.launchedTurns.set(turnId, {
            turnId,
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
            ...(binding.nativeHandleReady ? ready : pendingHandle),
          };
        } else if (cmd.operation === 'session.inspect') {
          binding.nativeHandleReady = true;
          resultBody = {
            state: 'open',
            childState: 'absent',
            cleanupState: 'clean',
            ...ready,
          };
        } else if (cmd.operation === 'session.close') {
          binding.state = 'closed';
          resultBody = { state: 'closed', privateState: 'absent', childState: 'absent' };
        } else if (cmd.operation === 'turn.interrupt') {
          resultBody = { state: 'interrupted' };
        } else {
          throw new Error(`Unsupported Harness operation in W1-2 peer: ${cmd.operation}`);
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
          {
            'x-openkit-integration-binding': active.sandboxIntegrationBindingRef,
          }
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
      throw new Error(`Failed to allocate RuntimeTarget generation: ${JSON.stringify(allocated)}`);
    }
    generation = allocated.value.connectionGeneration;
    client = connectHttp2(origin);
    const readiness = await postJson('/api/nanohost/transport/session/readiness', {
      physicalEpoch,
      receiptStoreId: TEST_CREATE_RECEIPT_STORE_ID,
    });
    expect(readiness.status).toBe(204);
    const receipts = await postJson('/api/nanohost/transport/receipts/poll', {
      schemaVersion: 1,
      retained: [],
    });
    expect([200, 204]).toContain(receipts.status);
    if (receipts.status === 200) {
      const parsed = JSON.parse(receipts.body.toString('utf8')) as { queries?: string[] };
      if (parsed.queries?.length) {
        const report = await postJson('/api/nanohost/transport/receipts/report', {
          schemaVersion: 1,
          storeInstanceId: TEST_CREATE_RECEIPT_STORE_ID,
          currentPhysicalEpoch: physicalEpoch,
          lastReadinessGeneration: generation,
          reports: parsed.queries.map((id) => ({ requestId: id, status: 'absent', record: null })),
        });
        expect(report.status).toBe(204);
      }
    }
    if (physicalEpoch !== HEPOCH_E1) {
      const probe = await postJson('/api/nanohost/transport/effects/sandbox.delete', {});
      if (probe.status === 503) {
        await delay(80);
        if (physical) authority.closePhysicalConnection(physical);
        client?.destroy();
        physical = undefined;
        const reallocated = await transitionAdmittedNanoHostRuntimeTarget(nanoHostStorage.value, {
          kind: 'allocate',
          ...target,
          observedAt: new Date().toISOString(),
        });
        if (reallocated.state !== 'ready' || !reallocated.value) {
          throw new Error('Failed to reallocate successor Epoch RuntimeTarget generation.');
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

  async function reportFinalStatus(
    turnId: string,
    status: 'completed' | 'failed',
    text = 'turn output'
  ) {
    const launched = host.launchedTurns.get(turnId);
    if (!launched) throw new Error(`Turn ${turnId} has not launched on Host.`);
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
        body: {
          status,
          stopReason,
          evidenceManifestDigests: {},
        },
      },
      {
        authorization: `Bearer ${launched.workerControlToken}`,
      }
    );
    expect(reply.status).toBe(200);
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
          attachmentGeneration: number;
          scopeDigest: string;
          layoutDigest: string;
          currentSandboxBindingRef: string | null;
        }>;
      };
      return json.items;
    }
  }

  async function crashProcess() {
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
      await Promise.resolve(authority.closeAllPhysicalConnections()).catch(() => undefined);
      physical = undefined;
      if (server.listening) {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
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
    nanoHostStorage,
    connectHost,
    startHostPump,
    stopHostPump,
    stepHostOnce,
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
    boot: async (now?: () => string) => {
      await nanoHostStorage.value.owner.releaseRefusal.reconcile();
      const activeInput = now ? { ...recoveryInput, now } : recoveryInput;
      await runSchedulerRestartRecovery(coreDb, activeInput);
      return classifyNanoHostAttemptsAfterRestart(coreDb, activeInput);
    },
    maintenance: async (now?: () => string) => {
      const activeInput = now ? { ...recoveryInput, now } : recoveryInput;
      await runSchedulerRecoveryMaintenance(coreDb, activeInput).catch(() => undefined);
      await runNanoHostAttemptRecoveryMaintenance(coreDb, activeInput).catch(() => undefined);
    },
    getPumpError: () => pumpError,
    readIngressSealed(incarnationId: string): boolean {
      const read = nanoHostStorage.value.owner.readIngressSealed(incarnationId);
      if (read.state !== 'ready') throw new Error(`readIngressSealed unavailable: ${read.reason}`);
      return read.value;
    },
  };
}

function createHostPeerState(): HostPeerState {
  return {
    currentEpoch: HEPOCH_E1,
    creates: [],
    deletes: [],
    bridgeCloses: [],
    storageInspections: [],
    activeBridge: null,
    bindings: new Map(),
    launchedTurns: new Map(),
    reportedTurns: new Map(),
    interceptBridgeClose: 'auto',
    interceptSandboxDelete: 'auto',
    interceptStorageInspect: 'auto',
    holdSessionOpen: false,
  };
}

describe('W1-2 closeout wire identity and single first send contract [S5-6-EXACT-DELETE, S5-6-COVER-JOIN, S5-EPOCH-G1, S5-M6-REP, S5-INGRESS-SEAL]', () => {
  const observedCreatorIdsAcrossRuns: string[] = [];

  it('(a) carries one creator-derived Delete ID on same-epoch warm A->B failure with bridge-first claim, lost bridge and Delete replies, result-only recovery, Native seal, and M6 cover [S5-6-EXACT-DELETE, S5-6-COVER-JOIN, S5-M6-REP, S5-INGRESS-SEAL]', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-s5-w1-2a-'));
    const setup = createTestAgentSetup({ requiredCapabilities: [] });
    const host = createHostPeerState();
    let activeNode: Awaited<ReturnType<typeof openRealWireNode>> | undefined;
    try {
      const live = await openRealWireNode({ dataRoot, setup, host, freshRoot: true });
      activeNode = live;
      await live.connectHost(HEPOCH_E1);
      live.startHostPump();

      const turnA = await live.startTask(REQ('101'), 'W1-2a creator A turn');
      await vi.waitFor(() => expect(host.launchedTurns.has(turnA)).toBe(true), { timeout: 15_000 });
      expect(host.creates).toHaveLength(1);
      const createdX = host.creates[0]!;
      expect(createdX.storage.attachmentGeneration).toBeGreaterThanOrEqual(1);
      const creatorDeleteId = computeCanonicalCreatorDeleteId(createdX);
      observedCreatorIdsAcrossRuns.push(creatorDeleteId);

      await live.reportFinalStatus(turnA, 'completed', 'A done');
      await vi.waitFor(
        () => {
          expect(live.store.getTurnById(turnA).status).toBe('completed');
          expect(listOpenSchedulerExecutionAttempts(live.coreDb)).toHaveLength(0);
        },
        { timeout: 6_000 }
      );
      await delay(40);

      const threadB = await live.store.createThread(
        DEMO_WORKSPACE_ID,
        'W1-2a Warm Successor Thread'
      );
      const turnB = await live.startTask(
        REQ('102'),
        'W1-2a warm B failure',
        DEMO_WORKSPACE_ID,
        threadB.id
      );
      await vi.waitFor(() => expect(host.launchedTurns.has(turnB)).toBe(true), { timeout: 6_000 });
      expect(host.creates).toHaveLength(1);
      const bAttemptId = listOpenSchedulerExecutionAttempts(live.coreDb)[0]!.attemptId;
      await live.crashProcess();

      // Authorize Workspace backend takeover abandon before arming bridge/Delete reply drops for the claim pass.
      const coldClaim = await openRealWireNode({ dataRoot, setup, host, freshRoot: false });
      activeNode = coldClaim;
      const afterBDeadline = () => new Date(Date.now() + 10_800_000).toISOString();
      await coldClaim.boot();
      await coldClaim.connectHost(HEPOCH_E1);
      coldClaim.startHostPump();
      await coldClaim.maintenance(afterBDeadline);
      await coldClaim.authorizePendingCaptureAbandon(REQ('1021'));
      host.interceptBridgeClose = 'drop-reply';
      host.interceptSandboxDelete = 'drop-reply';
      const claimPass = coldClaim.maintenance(afterBDeadline);
      void claimPass.catch(() => undefined);

      await vi.waitFor(() => expect(host.bridgeCloses.length).toBeGreaterThanOrEqual(1), {
        timeout: 15_000,
      });
      const firstBridgeClose = host.bridgeCloses[0]!;
      expect(firstBridgeClose.incarnationId).toBe(createdX.incarnationId);
      expect(firstBridgeClose.attachmentGeneration).toBe(createdX.storage.attachmentGeneration);

      const bridgeReplayReply = await coldClaim.postJson(
        '/api/nanohost/transport/effects/bridge.close/result',
        {
          requestId: firstBridgeClose.requestId,
          state: 'closed',
        }
      );
      expect(bridgeReplayReply.status).toBe(204);

      await vi.waitFor(() => expect(host.deletes.length).toBe(1), { timeout: 6_000 });
      const firstDelete = host.deletes[0]!;
      expect(firstDelete.incarnationId).toBe(createdX.incarnationId);
      expect(firstDelete.originHeader).toBe(HEPOCH_E1);
      expect(firstDelete.originalStorage).toBeUndefined();
      expect(firstDelete.requestId).toBe(creatorDeleteId);

      await coldClaim.crashProcess();
      await claimPass.catch(() => undefined);

      host.interceptBridgeClose = 'auto';
      host.interceptSandboxDelete = 'hold';
      const cold = await openRealWireNode({ dataRoot, setup, host, freshRoot: false });
      activeNode = cold;
      await cold.boot();
      await cold.connectHost(HEPOCH_E1);
      void cold.maintenance(afterBDeadline);

      await delay(50);
      const secondPoll = await cold.postJson('/api/nanohost/transport/effects/sandbox.delete', {});
      expect(secondPoll.status).toBe(204);
      expect(host.deletes).toHaveLength(1);

      const resultReply = await cold.postJson(
        '/api/nanohost/transport/effects/sandbox.delete/result',
        {
          requestId: creatorDeleteId,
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

      host.interceptStorageInspect = 'auto';
      cold.startHostPump();
      await vi.waitFor(
        async () => {
          await cold.maintenance(afterBDeadline);
          expect(cold.readIngressSealed(createdX.incarnationId)).toBe(true);
          const bindings = await cold.listStorageBindings();
          expect(bindings[0]?.state).toBe('idle');
          expect(requireSchedulerExecutionAttempt(cold.coreDb, bAttemptId).phase).toBe('closed');
        },
        { timeout: 6_000 }
      );
      await cold.crashProcess();
    } finally {
      const db = activeNode?.coreDb;
      await activeNode?.crashProcess();
      await disposeTestStore(dataRoot, ...(db ? [db] : []));
    }
  }, 60_000);

  it('(b) observes one read-only historical observation on E2 with creator-derived Delete ID, origin header, and storage selector after warm A->B failure and settles Native seal and cover [S5-6-EXACT-DELETE, S5-6-COVER-JOIN, S5-EPOCH-G1, S5-M6-REP]', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-s5-w1-2b-'));
    const setup = createTestAgentSetup({ requiredCapabilities: [] });
    const host = createHostPeerState();
    let activeNode: Awaited<ReturnType<typeof openRealWireNode>> | undefined;
    try {
      const live = await openRealWireNode({ dataRoot, setup, host, freshRoot: true });
      activeNode = live;
      await live.connectHost(HEPOCH_E1);
      live.startHostPump();

      const turnA = await live.startTask(REQ('201'), 'W1-2b creator A turn');
      await vi.waitFor(() => expect(host.launchedTurns.has(turnA)).toBe(true), { timeout: 15_000 });
      expect(host.creates).toHaveLength(1);
      const createdX = host.creates[0]!;
      expect(createdX.storage.attachmentGeneration).toBeGreaterThanOrEqual(1);
      const creatorDeleteId = computeCanonicalCreatorDeleteId(createdX);
      for (const priorId of observedCreatorIdsAcrossRuns) {
        expect(creatorDeleteId).not.toBe(priorId);
      }
      observedCreatorIdsAcrossRuns.push(creatorDeleteId);

      await live.reportFinalStatus(turnA, 'completed', 'A done');
      await vi.waitFor(
        () => {
          expect(live.store.getTurnById(turnA).status).toBe('completed');
          expect(listOpenSchedulerExecutionAttempts(live.coreDb)).toHaveLength(0);
        },
        { timeout: 6_000 }
      );
      await delay(40);

      const threadB = await live.store.createThread(
        DEMO_WORKSPACE_ID,
        'W1-2b Warm Successor Thread'
      );
      const turnB = await live.startTask(
        REQ('202'),
        'W1-2b warm B crash into E2',
        DEMO_WORKSPACE_ID,
        threadB.id
      );
      await vi.waitFor(() => expect(host.launchedTurns.has(turnB)).toBe(true), { timeout: 6_000 });
      const bAttemptId = listOpenSchedulerExecutionAttempts(live.coreDb)[0]!.attemptId;
      const e1DeleteCount = host.deletes.length;
      await live.crashProcess();

      const afterBDeadline = () => new Date(Date.now() + 10_800_000).toISOString();
      host.interceptSandboxDelete = 'auto';
      host.activeBridge = null;
      const cold = await openRealWireNode({ dataRoot, setup, host, freshRoot: false });
      activeNode = cold;
      await cold.boot();
      await cold.connectHost(HEPOCH_E2);
      cold.startHostPump();

      await vi.waitFor(
        async () => {
          await cold.maintenance(afterBDeadline);
          await cold.authorizePendingCaptureAbandon(REQ('2022'));
          expect(host.deletes.length).toBeGreaterThan(e1DeleteCount);
        },
        { timeout: 6_000 }
      );

      const e2Deletes = host.deletes.slice(e1DeleteCount);
      expect(e2Deletes.every((entry) => entry.originHeader === HEPOCH_E1)).toBe(true);
      expect(
        e2Deletes.every(
          (entry) =>
            entry.originalStorage?.storageRef === createdX.storage.storageRef &&
            entry.originalStorage?.scopeDigest === createdX.storage.scopeDigest &&
            entry.originalStorage?.attachmentGeneration === createdX.storage.attachmentGeneration
        )
      ).toBe(true);
      expect(e2Deletes[0]?.requestId).toBe(creatorDeleteId);

      await vi.waitFor(
        async () => {
          await cold.maintenance(afterBDeadline);
          expect(cold.readIngressSealed(createdX.incarnationId)).toBe(true);
          const bindings = await cold.listStorageBindings();
          expect(bindings[0]?.state).toBe('idle');
          expect(requireSchedulerExecutionAttempt(cold.coreDb, bAttemptId).phase).toBe('closed');
        },
        { timeout: 6_000 }
      );
      await cold.crashProcess();
    } finally {
      const db = activeNode?.coreDb;
      await activeNode?.crashProcess();
      await disposeTestStore(dataRoot, ...(db ? [db] : []));
    }
  }, 60_000);

  it('(c) carries authorized cleanup for drained idle X with all members disposed while refusing ordinary ingress around and after Stop [S5-INGRESS-SEAL, S5-6-EXACT-DELETE, S5-M6-REP]', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-s5-w1-2c-'));
    const setup = createTestAgentSetup({ requiredCapabilities: [] });
    const host = createHostPeerState();
    let activeNode: Awaited<ReturnType<typeof openRealWireNode>> | undefined;
    try {
      const live = await openRealWireNode({ dataRoot, setup, host, freshRoot: true });
      activeNode = live;
      await live.connectHost(HEPOCH_E1);
      live.startHostPump();

      const turnA = await live.startTask(REQ('301'), 'W1-2c creator A turn');
      await vi.waitFor(() => expect(host.launchedTurns.has(turnA)).toBe(true), { timeout: 6_000 });
      expect(host.creates).toHaveLength(1);
      const createdX = host.creates[0]!;
      const originalBridge = host.activeBridge!;
      expect(originalBridge.incarnationId).toBe(createdX.incarnationId);
      const creatorDeleteId = computeCanonicalCreatorDeleteId(createdX);
      for (const priorId of observedCreatorIdsAcrossRuns) {
        expect(creatorDeleteId).not.toBe(priorId);
      }
      observedCreatorIdsAcrossRuns.push(creatorDeleteId);

      await live.reportFinalStatus(turnA, 'completed', 'A completed idle');
      await vi.waitFor(
        () => {
          expect(live.store.getTurnById(turnA).status).toBe('completed');
          expect(listOpenSchedulerExecutionAttempts(live.coreDb)).toHaveLength(0);
        },
        { timeout: 6_000 }
      );
      await delay(40);

      const threadDisposeTrigger = await live.store.createThread(
        DEMO_WORKSPACE_ID,
        'W1-2c Dispose Member Trigger Thread'
      );
      host.holdSessionOpen = true;
      const turnDisposeTrigger = await live.startTask(
        REQ('3012'),
        'W1-2c trigger A member close then cancel before B opens',
        DEMO_WORKSPACE_ID,
        threadDisposeTrigger.id
      );
      await vi.waitFor(
        () => {
          const closedA = [...host.bindings.values()].some((map) =>
            [...map.values()].some((entry) => entry.state === 'closed')
          );
          expect(closedA).toBe(true);
        },
        { timeout: 6_000 }
      );
      const interruptTrigger = await live.app.request(
        ...operationRequest(
          'turn.interrupt',
          {
            workspaceId: DEMO_WORKSPACE_ID,
            threadId: threadDisposeTrigger.id,
            turnId: turnDisposeTrigger,
          },
          { body: JSON.stringify({ requestId: REQ('3013') }) }
        )
      );
      expect([200, 202]).toContain(interruptTrigger.status);
      host.holdSessionOpen = false;
      await vi.waitFor(
        () => {
          expect(['cancelled', 'interrupted', 'failed']).toContain(
            live.store.getTurnById(turnDisposeTrigger).status
          );
          expect(listOpenSchedulerExecutionAttempts(live.coreDb)).toHaveLength(0);
        },
        { timeout: 6_000 }
      );
      await delay(40);

      const workspace2 = await live.store.createWorkspace('W1-2c Evicting Workspace');
      recordWorkspaceOwnerMembership({
        coreDb: live.coreDb,
        ownerUserId: FIXTURE_LOCAL_USER_ID,
        workspaceId: workspace2.id,
      });
      const threadC = await live.store.createThread(workspace2.id, 'W1-2c Evicting Thread');

      host.interceptSandboxDelete = 'hold';
      const turnC = await live.startTask(
        REQ('302'),
        'W1-2c incompatible Turn C evicting idle X',
        workspace2.id,
        threadC.id
      );

      await vi.waitFor(
        async () => {
          const poll = await live.postJson('/api/nanohost/transport/effects/sandbox.delete', {});
          if (poll.status !== 200) throw new Error('Waiting for idle X sandbox.delete carriage.');
          const command = JSON.parse(poll.body.toString('utf8')) as Record<string, unknown>;
          host.deletes.push({
            requestId: String(command.requestId),
            incarnationId: String(command.incarnationId),
            sandboxId: String(command.sandboxId),
            backendSessionId: String(command.backendSessionId),
            leaseId: String(command.leaseId),
            packageSnapshotId: String(command.packageSnapshotId),
            originHeader: undefined,
            originalStorage: undefined,
          });
        },
        { timeout: 6_000 }
      );

      const deleteForX = host.deletes[0]!;
      expect(deleteForX.incarnationId).toBe(createdX.incarnationId);
      expect(deleteForX.requestId).toBe(creatorDeleteId);

      const threadD = await live.store.createThread(
        DEMO_WORKSPACE_ID,
        'W1-2c Same-Workspace Contender During Stop'
      );
      const turnD = await live.startTask(
        REQ('303'),
        'W1-2c contender refused from entering draining X around Stop',
        DEMO_WORKSPACE_ID,
        threadD.id
      );
      await delay(50);
      expect(host.launchedTurns.has(turnD)).toBe(false);
      const pollDrainedX = await live.postJson(
        '/worker-control/harness/poll',
        {
          schemaVersion: 2,
          releaseIdentity: projectWorkerReleaseIdentity(TEST_WORKER_RELEASE_IDENTITY),
        },
        {
          'x-openkit-integration-binding': originalBridge.sandboxIntegrationBindingRef,
          'x-openkit-sandbox-binding': originalBridge.sandboxBindingRef,
        }
      );
      expect([204, 403, 409]).toContain(pollDrainedX.status);

      const stopReply = await live.postJson(
        '/api/nanohost/transport/effects/sandbox.delete/result',
        {
          requestId: deleteForX.requestId,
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

      host.interceptSandboxDelete = 'auto';
      await vi.waitFor(() => expect(host.launchedTurns.has(turnC)).toBe(true), { timeout: 6_000 });
      expect(host.creates.length).toBeGreaterThanOrEqual(2);
      const createdXPrime = host.creates[1]!;
      expect(createdXPrime.incarnationId).not.toBe(createdX.incarnationId);
      expect(computeCanonicalCreatorDeleteId(createdXPrime)).not.toBe(creatorDeleteId);

      const pollStoppedX = await live.postJson(
        '/worker-control/harness/poll',
        {
          schemaVersion: 2,
          releaseIdentity: projectWorkerReleaseIdentity(TEST_WORKER_RELEASE_IDENTITY),
        },
        {
          'x-openkit-integration-binding': originalBridge.sandboxIntegrationBindingRef,
          'x-openkit-sandbox-binding': originalBridge.sandboxBindingRef,
        }
      );
      expect([204, 403, 409]).toContain(pollStoppedX.status);

      await live.reportFinalStatus(turnC, 'completed', 'C completed on X prime');
      await vi.waitFor(() => expect(live.store.getTurnById(turnC).status).toBe('completed'), {
        timeout: 15_000,
      });
      await vi.waitFor(() => expect(host.launchedTurns.has(turnD)).toBe(true), { timeout: 6_000 });
      expect(host.creates.length).toBe(3);
      expect(host.creates[2]!.incarnationId).not.toBe(createdX.incarnationId);
      await live.reportFinalStatus(turnD, 'completed', 'D completed on fresh incarnation');
      await vi.waitFor(() => expect(live.store.getTurnById(turnD).status).toBe('completed'), {
        timeout: 15_000,
      });
      await live.crashProcess();
    } finally {
      const db = activeNode?.coreDb;
      await activeNode?.crashProcess();
      await disposeTestStore(dataRoot, ...(db ? [db] : []));
    }
  }, 60_000);

  it('(d) sends storage.inspect with incarnation-keyed requestId and exact two-field payload on uncaptured epoch loss without HTTP 400 [S5-EPOCH-G1, S5-M6-REP]', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-s5-w1-2d-'));
    const setup = createTestAgentSetup({ requiredCapabilities: [] });
    const host = createHostPeerState();
    let activeNode: Awaited<ReturnType<typeof openRealWireNode>> | undefined;
    try {
      const live = await openRealWireNode({ dataRoot, setup, host, freshRoot: true });
      activeNode = live;
      await live.connectHost(HEPOCH_E1);
      live.startHostPump();

      const turnA = await live.startTask(REQ('401'), 'W1-2d uncaptured E1 turn');
      await vi.waitFor(
        () => {
          if (live.getPumpError()) throw live.getPumpError();
          const current = live.store.getTurnById(turnA);
          if (current.status === 'failed' || current.status === 'interrupted') {
            throw new Error(
              `turnA failed early: ${JSON.stringify(current.error)} creates=${host.creates.length}`
            );
          }
          expect(host.launchedTurns.has(turnA)).toBe(true);
        },
        { timeout: 6_000 }
      );
      expect(host.creates).toHaveLength(1);
      const createdX = host.creates[0]!;
      const originalBridge = host.activeBridge!;
      expect(originalBridge.incarnationId).toBe(createdX.incarnationId);
      const creatorDeleteId = computeCanonicalCreatorDeleteId(createdX);
      for (const priorId of observedCreatorIdsAcrossRuns) {
        expect(creatorDeleteId).not.toBe(priorId);
      }
      observedCreatorIdsAcrossRuns.push(creatorDeleteId);
      await live.reportFinalStatus(turnA, 'completed', 'A0 baseline completed');
      await vi.waitFor(
        () => {
          expect(live.store.getTurnById(turnA).status).toBe('completed');
          expect(listOpenSchedulerExecutionAttempts(live.coreDb)).toHaveLength(0);
        },
        { timeout: 6_000 }
      );
      await delay(40);

      const turnA1 = await live.startTask(REQ('402'), 'W1-2d uncaptured E1 turn');
      await vi.waitFor(() => expect(host.launchedTurns.has(turnA1)).toBe(true), { timeout: 6_000 });
      // Crash live Core while A1 is open and uncaptured on E1, then restart Host directly into E2 (uncaptured epoch loss).
      await live.crashProcess();

      host.interceptSandboxDelete = 'auto';
      host.activeBridge = null;
      const cold = await openRealWireNode({ dataRoot, setup, host, freshRoot: false });
      activeNode = cold;
      const afterDeadline = () => new Date(Date.now() + 10_800_000).toISOString();
      await cold.boot();
      await cold.connectHost(HEPOCH_E2);
      cold.startHostPump();

      await cold.maintenance(afterDeadline);
      await cold.authorizePendingCaptureAbandon(REQ('4021'));

      await vi.waitFor(
        async () => {
          if (cold.getPumpError()) throw cold.getPumpError();
          await cold.maintenance(afterDeadline);
          expect(host.storageInspections.length).toBeGreaterThanOrEqual(1);
        },
        { timeout: 6_000 }
      );

      const inspected = host.storageInspections[0]!;
      expect(inspected.requestId).toBe(
        workerEnvironmentEffectRequestId(createdX.incarnationId, 'storage.inspect')
      );
      expect(inspected.keys).toEqual(['attachmentGeneration', 'storageRef']);
      expect(inspected.storageRef).toBe(createdX.storage.storageRef);
      expect(inspected.attachmentGeneration).toBe(createdX.storage.attachmentGeneration);

      await vi.waitFor(
        async () => {
          if (cold.getPumpError()) throw cold.getPumpError();
          await cold.maintenance(afterDeadline);
          const bindings = await cold.listStorageBindings();
          expect(bindings[0]?.currentSandboxBindingRef).toBeNull();
          expect(['idle', 'unknown']).toContain(bindings[0]?.state);
        },
        { timeout: 6_000 }
      );
      await cold.crashProcess();
    } finally {
      const db = activeNode?.coreDb;
      await activeNode?.crashProcess();
      await disposeTestStore(dataRoot, ...(db ? [db] : []));
    }
  }, 60_000);
});
