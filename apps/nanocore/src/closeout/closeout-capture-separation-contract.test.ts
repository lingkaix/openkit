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
const REQ = (suffix: string) => `019af595-0000-7000-8000-${suffix.padStart(12, '0')}`;

const BASELINE_PAIR = {
  tree: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
  manifest: 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391',
};
const B_EDIT_PAIR = {
  tree: '3333333333333333333333333333333333333333',
  manifest: '4444444444444444444444444444444444444444',
};
const B_IDENTIFIABLE_EDIT_BYTES = Buffer.from('B-identifiable-edit-after-launch-capture\n', 'utf8');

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

interface TimelineEntry {
  readonly kind: 'collect' | 'harness' | 'delete';
  readonly detail: string;
  readonly packageSnapshotId?: string;
  readonly agentSessionId?: string;
  readonly turnId?: string | null;
  readonly candidateBytes?: string;
}

interface CaptureSeparationHostState {
  currentEpoch: string;
  timeline: TimelineEntry[];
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
  collects: Array<{
    readonly requestId: string;
    readonly mode: string;
    readonly packageSnapshotId: string;
    readonly previousHead: { readonly tree: string; readonly manifest: string };
    readonly acceptedBase: { readonly tree: string; readonly manifest: string };
    readonly deliveredCandidateBytes: string | null;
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
      readonly status: 'completed' | 'failed';
      readonly stopReason: 'completed' | 'error';
      readonly text: string;
    }
  >;
  pendingGuestEdit: {
    active: boolean;
    head: { readonly tree: string; readonly manifest: string };
    bytes: Buffer;
  } | null;
  failNextCaptureMode: 'none' | 'effect_failed';
  armFailCaptureAfterNextSessionClose?: boolean;
}

async function openCaptureSeparationFixture(dataRoot: string, host: CaptureSeparationHostState) {
  const setup = createTestAgentSetup({ requiredCapabilities: [] });
  const coreDb = createTestCoreDb(dataRoot);
  const store = createTestStore({ dataRoot });
  ensureLocalUser(coreDb);
  await seedDemoWorkspace(store, FIXTURE_LOCAL_USER_ID, []);
  recordWorkspaceOwnerMembership({
    coreDb,
    ownerUserId: FIXTURE_LOCAL_USER_ID,
    workspaceId: DEMO_WORKSPACE_ID,
  });
  const nanoHostStorage = await admitTestNativeEnvironmentForRoot(coreDb, setup.manifest);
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
      displayName: 'S5 W1-5 wire provider',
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
        credentialRef: 's5-w1-5-fixture',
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
    intervalMs: 60,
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
    openKitConfig: readRuntimeConfig().openKitConfig,
    providerRegistry,
    releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
    store,
    turnExecutor: workerLifecycleRuntime.turnExecutor,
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
      const poll = await postJson(`/api/nanohost/transport/effects/${op}`, {});
      if (poll.status === 204 || poll.status === 503) continue;
      if (poll.status !== 200) {
        throw new Error(`Host poll ${op} failed with ${poll.status}`);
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
        host.creates.push({
          requestId,
          incarnationId: String(command.incarnationId),
          sandboxId: String(command.sandboxId),
          storage: command.storage as CaptureSeparationHostState['creates'][number]['storage'],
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
        const mode = String(command.mode);
        const packageSnapshotId = String(command.packageSnapshotId ?? '');
        const previousHead =
          (command.previousHead as { tree: string; manifest: string }) ?? BASELINE_PAIR;
        const acceptedBase =
          (command.acceptedBase as { tree: string; manifest: string }) ?? BASELINE_PAIR;

        if (mode === 'baseline') {
          host.collects.push({
            requestId,
            mode,
            packageSnapshotId,
            previousHead: BASELINE_PAIR,
            acceptedBase: BASELINE_PAIR,
            deliveredCandidateBytes: null,
          });
          host.timeline.push({ kind: 'collect', detail: 'baseline', packageSnapshotId });
          const reply = await postJson('/api/nanohost/transport/effects/workspace.collect/result', {
            requestId,
            outcome: 'baseline',
            head: BASELINE_PAIR,
          });
          expect(reply.status).toBe(204);
          continue;
        }

        if (host.failNextCaptureMode === 'effect_failed') {
          host.failNextCaptureMode = 'none';
          host.collects.push({
            requestId,
            mode,
            packageSnapshotId,
            previousHead,
            acceptedBase,
            deliveredCandidateBytes: null,
          });
          host.timeline.push({ kind: 'collect', detail: 'effect_failed', packageSnapshotId });
          const reply = await postJson('/api/nanohost/transport/effects/workspace.collect/result', {
            requestId,
            outcome: 'effect_failed',
          });
          expect(reply.status).toBe(204);
          continue;
        }

        if (
          host.pendingGuestEdit?.active &&
          (host.pendingGuestEdit.head.tree !== previousHead.tree ||
            host.pendingGuestEdit.head.manifest !== previousHead.manifest)
        ) {
          const edit = host.pendingGuestEdit;
          edit.active = false;
          const sha256 = `sha256:${createHash('sha256').update(edit.bytes).digest('hex')}`;
          const candidateText = edit.bytes.toString('utf8');
          host.collects.push({
            requestId,
            mode,
            packageSnapshotId,
            previousHead,
            acceptedBase,
            deliveredCandidateBytes: candidateText,
          });
          host.timeline.push({
            kind: 'collect',
            detail: 'candidate',
            packageSnapshotId,
            candidateBytes: candidateText,
          });
          const reply = await postBytes(
            '/api/nanohost/transport/effects/workspace.collect/result',
            edit.bytes,
            {
              'x-openkit-request-id': requestId,
              'x-openkit-head': `${edit.head.tree} ${edit.head.manifest}`,
              'x-openkit-previous-head': `${previousHead.tree} ${previousHead.manifest}`,
              'x-openkit-accepted-base': `${acceptedBase.tree} ${acceptedBase.manifest}`,
              'x-openkit-unstable': 'false',
              'x-openkit-byte-length': String(edit.bytes.byteLength),
              'x-openkit-sha256': sha256,
            }
          );
          expect(reply.status).toBe(204);
          continue;
        }

        host.collects.push({
          requestId,
          mode,
          packageSnapshotId,
          previousHead,
          acceptedBase,
          deliveredCandidateBytes: null,
        });
        host.timeline.push({ kind: 'collect', detail: 'no_new_head', packageSnapshotId });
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
        host.timeline.push({ kind: 'delete', detail: incarnationId });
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
        progressed = true;
        const cmd = JSON.parse(harnessPoll.body.toString('utf8')) as {
          harnessInstanceId: string;
          operationId: string;
          sequence: number;
          operation: string;
          body: Record<string, unknown>;
        };
        const agentSessionId = String(cmd.body.agentSessionId);
        const turnId = typeof cmd.body.turnId === 'string' ? cmd.body.turnId : null;
        host.timeline.push({
          kind: 'harness',
          detail: cmd.operation,
          agentSessionId,
          turnId,
          packageSnapshotId:
            typeof cmd.body.packageSnapshotId === 'string' ? cmd.body.packageSnapshotId : undefined,
        });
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
          if (host.armFailCaptureAfterNextSessionClose) {
            host.armFailCaptureAfterNextSessionClose = false;
            host.failNextCaptureMode = 'effect_failed';
          }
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
      while (pumpRunning && !stopped.signal.aborted) {
        const progressed = await stepHostOnce().catch((error) => {
          if (stopped.signal.aborted || !pumpRunning) return false;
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

  async function listReconciliationRecords(workspaceId = DEMO_WORKSPACE_ID) {
    const response = await app.request(
      ...operationRequest('sync.reconciliation-list', { workspaceId })
    );
    expect(response.status).toBe(200);
    const json = (await response.json()) as {
      items: Array<{
        id: string;
        stateAfter: string;
        retentionDecision: string;
      }>;
    };
    return json.items;
  }

  async function decideRecoveryAbandon(
    reconciliationRecordId: string,
    requestId: string,
    workspaceId = DEMO_WORKSPACE_ID
  ) {
    const response = await app.request(
      ...operationRequest(
        'sync.recovery-decide',
        { workspaceId, reconciliationRecordId },
        {
          body: JSON.stringify({
            workspaceId,
            reconciliationRecordId,
            decision: 'abandon',
            requestId,
          }),
        }
      )
    );
    return response;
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
        // Ignore stop error during teardown.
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
    connectHost,
    startHostPump,
    startTask,
    reportFinalStatus,
    listReconciliationRecords,
    decideRecoveryAbandon,
    closeFixture,
    boot: () => classifyNanoHostAttemptsAfterRestart(coreDb, recoveryInput),
    maintenance: () => runNanoHostAttemptRecoveryMaintenance(coreDb, recoveryInput),
    reconcile: () => workerLifecycleRuntime.executionReconciler.runOnce(),
    getPumpError: () => pumpError,
  };
}

describe('W1-5 capture separation across launch, departure, and failed-boundary discard [S5-4-RELEASE-PROOF]', () => {
  it('(a) collects B departure edit made after B launch capture on an existing cursor before C first command on warm A->B->C handoff [S5-4-RELEASE-PROOF]', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-s5-w1-5a-'));
    const host: CaptureSeparationHostState = {
      currentEpoch: HEPOCH_E1,
      timeline: [],
      creates: [],
      deletes: [],
      collects: [],
      activeBridge: null,
      bindings: new Map(),
      launchedTurns: new Map(),
      reportedTurns: new Map(),
      pendingGuestEdit: null,
      failNextCaptureMode: 'none',
    };
    let fixture: Awaited<ReturnType<typeof openCaptureSeparationFixture>> | undefined;
    try {
      fixture = await openCaptureSeparationFixture(dataRoot, host);
      await fixture.connectHost(HEPOCH_E1);
      fixture.startHostPump();

      const turnA = await fixture.startTask(REQ('101'), 'W1-5a Turn A establish baseline cursor');
      await vi.waitFor(
        () => {
          if (fixture!.getPumpError()) throw fixture!.getPumpError();
          expect(host.launchedTurns.has(turnA)).toBe(true);
        },
        { timeout: 15_000 }
      );
      await fixture.reportFinalStatus(turnA, 'completed', 'A completed');
      await vi.waitFor(
        () => {
          expect(fixture!.store.getTurnById(turnA).status).toBe('completed');
          expect(listOpenSchedulerExecutionAttempts(fixture!.coreDb)).toHaveLength(0);
        },
        { timeout: 5_000 }
      );
      await delay(40);

      // Pivot to threadPivot so DEMO_THREAD_ID's initial binding closes while DEMO_THREAD_ID's cursor stays persisted.
      const threadPivot = await fixture.store.createThread(DEMO_WORKSPACE_ID, 'W1-5a Pivot Thread');
      const turnPivot = await fixture.startTask(
        REQ('101b'),
        'W1-5a pivot Turn to close A binding while keeping DEMO_THREAD_ID cursor',
        DEMO_WORKSPACE_ID,
        threadPivot.id
      );
      await vi.waitFor(() => expect(host.launchedTurns.has(turnPivot)).toBe(true), {
        timeout: 5_000,
      });
      await fixture.reportFinalStatus(turnPivot, 'completed', 'Pivot completed');
      await vi.waitFor(
        () => {
          expect(fixture!.store.getTurnById(turnPivot).status).toBe('completed');
          expect(listOpenSchedulerExecutionAttempts(fixture!.coreDb)).toHaveLength(0);
        },
        { timeout: 5_000 }
      );
      await delay(40);

      // Now B runs on DEMO_THREAD_ID, opening a fresh binding on DEMO_THREAD_ID's existing cursor (triggering B's launch capture!).
      const turnB = await fixture.startTask(
        REQ('102'),
        'W1-5a Turn B fresh binding on existing DEMO_THREAD_ID cursor',
        DEMO_WORKSPACE_ID,
        DEMO_THREAD_ID
      );
      await vi.waitFor(
        () => {
          if (fixture!.getPumpError()) throw fixture!.getPumpError();
          expect(host.launchedTurns.has(turnB)).toBe(true);
        },
        { timeout: 5_000 }
      );
      const bLaunched = host.launchedTurns.get(turnB)!;
      const bLaunchCollects = host.collects.filter(
        (entry) =>
          entry.packageSnapshotId === bLaunched.packageSnapshotId && entry.mode === 'capture'
      );
      expect(bLaunchCollects.length).toBeGreaterThanOrEqual(1);

      await fixture.reportFinalStatus(turnB, 'completed', 'B completed');
      await vi.waitFor(
        () => {
          expect(fixture!.store.getTurnById(turnB).status).toBe('completed');
          expect(listOpenSchedulerExecutionAttempts(fixture!.coreDb)).toHaveLength(0);
        },
        { timeout: 5_000 }
      );
      await delay(40);

      // B's warm resident binding records an identifiable edit in /workspace after B's launch/turn-end capture and before B departs for C.
      host.pendingGuestEdit = {
        active: true,
        head: B_EDIT_PAIR,
        bytes: B_IDENTIFIABLE_EDIT_BYTES,
      };
      const timelineBeforeC = host.timeline.length;

      const threadC = await fixture.store.createThread(
        DEMO_WORKSPACE_ID,
        'W1-5a Warm Successor Thread C'
      );
      const turnC = await fixture.startTask(
        REQ('103'),
        'W1-5a Turn C warm handoff after B edit',
        DEMO_WORKSPACE_ID,
        threadC.id
      );
      await vi.waitFor(
        () => {
          if (fixture!.getPumpError()) throw fixture!.getPumpError();
          expect(host.launchedTurns.has(turnC)).toBe(true);
        },
        { timeout: 5_000 }
      );
      const cLaunched = host.launchedTurns.get(turnC)!;

      const eventsDuringBToC = host.timeline.slice(timelineBeforeC);
      const bDepartureCandidateIndex = eventsDuringBToC.findIndex(
        (entry) =>
          entry.kind === 'collect' &&
          entry.detail === 'candidate' &&
          entry.packageSnapshotId === bLaunched.packageSnapshotId &&
          entry.candidateBytes === B_IDENTIFIABLE_EDIT_BYTES.toString('utf8')
      );
      const cFirstCommandIndex = eventsDuringBToC.findIndex(
        (entry) => entry.kind === 'harness' && entry.agentSessionId === cLaunched.agentSessionId
      );

      expect(bDepartureCandidateIndex).toBeGreaterThanOrEqual(0);
      expect(cFirstCommandIndex).toBeGreaterThan(bDepartureCandidateIndex);
      for (const deleteIndex of eventsDuringBToC
        .map((entry, idx) => (entry.kind === 'delete' ? idx : -1))
        .filter((idx) => idx >= 0)) {
        expect(bDepartureCandidateIndex).toBeLessThan(deleteIndex);
      }

      await fixture.reportFinalStatus(turnC, 'completed', 'C completed');
      await vi.waitFor(() => expect(fixture!.store.getTurnById(turnC).status).toBe('completed'), {
        timeout: 5_000,
      });
    } finally {
      const db = fixture?.coreDb;
      await fixture?.closeFixture();
      await disposeTestStore(dataRoot, ...(db ? [db] : []));
    }
  }, 60_000);

  it('(b) records failed-boundary launch capture for recovery and authorizes scoped discard via sync.recovery-decide before destructive carriage without suppressing a later Turn scan [S5-4-RELEASE-PROOF]', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-s5-w1-5b-'));
    const host: CaptureSeparationHostState = {
      currentEpoch: HEPOCH_E1,
      timeline: [],
      creates: [],
      deletes: [],
      collects: [],
      activeBridge: null,
      bindings: new Map(),
      launchedTurns: new Map(),
      reportedTurns: new Map(),
      pendingGuestEdit: null,
      failNextCaptureMode: 'none',
    };
    let fixture: Awaited<ReturnType<typeof openCaptureSeparationFixture>> | undefined;
    try {
      fixture = await openCaptureSeparationFixture(dataRoot, host);
      await fixture.connectHost(HEPOCH_E1);
      fixture.startHostPump();

      const turnA = await fixture.startTask(REQ('201'), 'W1-5b Turn A baseline');
      await vi.waitFor(() => expect(host.launchedTurns.has(turnA)).toBe(true), { timeout: 15_000 });
      await fixture.reportFinalStatus(turnA, 'completed', 'A completed');
      await vi.waitFor(
        () => {
          expect(fixture!.store.getTurnById(turnA).status).toBe('completed');
          expect(listOpenSchedulerExecutionAttempts(fixture!.coreDb)).toHaveLength(0);
        },
        { timeout: 5_000 }
      );
      await delay(40);

      // Pivot to threadPivot so DEMO_THREAD_ID's initial binding closes while DEMO_THREAD_ID's cursor stays persisted.
      const threadPivot = await fixture.store.createThread(DEMO_WORKSPACE_ID, 'W1-5b Pivot Thread');
      const turnPivot = await fixture.startTask(
        REQ('201b'),
        'W1-5b pivot Turn to close A binding',
        DEMO_WORKSPACE_ID,
        threadPivot.id
      );
      await vi.waitFor(() => expect(host.launchedTurns.has(turnPivot)).toBe(true), {
        timeout: 5_000,
      });
      await fixture.reportFinalStatus(turnPivot, 'completed', 'Pivot completed');
      await vi.waitFor(
        () => {
          expect(fixture!.store.getTurnById(turnPivot).status).toBe('completed');
          expect(listOpenSchedulerExecutionAttempts(fixture!.coreDb)).toHaveLength(0);
        },
        { timeout: 5_000 }
      );
      await delay(40);

      // Inject a capture failure on B's launch boundary on DEMO_THREAD_ID's existing cursor right after Pivot's session.close settles.
      host.armFailCaptureAfterNextSessionClose = true;
      const turnB = await fixture.startTask(
        REQ('202'),
        'W1-5b Turn B launch boundary failure on existing cursor',
        DEMO_WORKSPACE_ID,
        DEMO_THREAD_ID
      );

      await vi.waitFor(
        () => {
          expect(['failed', 'interrupted']).toContain(fixture!.store.getTurnById(turnB).status);
        },
        { timeout: 6_000 }
      );

      const records = await fixture.listReconciliationRecords();
      const pendingRecords = records.filter((item) => item.stateAfter === 'requires-human');
      expect(pendingRecords.length).toBeGreaterThanOrEqual(1);
      for (const pending of pendingRecords) {
        expect(host.deletes).toHaveLength(0);
        const decisionRes = await fixture.decideRecoveryAbandon(pending.id, randomUUID());
        expect(decisionRes.status).toBe(200);
      }

      // Run one warm Turn on threadPivot so X has an active resident binding before ws2 evicts X (isolating W1-5b scoped capture discard from W1-2c all-disposed idle P12).
      const turnPivot2 = await fixture.startTask(
        REQ('203a'),
        'W1-5b warm Turn after scoped discard before eviction',
        DEMO_WORKSPACE_ID,
        threadPivot.id
      );
      await vi.waitFor(() => expect(host.launchedTurns.has(turnPivot2)).toBe(true), {
        timeout: 6_000,
      });
      await fixture.reportFinalStatus(turnPivot2, 'completed', 'Pivot2 completed');
      await vi.waitFor(
        () => {
          expect(fixture!.store.getTurnById(turnPivot2).status).toBe('completed');
          expect(listOpenSchedulerExecutionAttempts(fixture!.coreDb)).toHaveLength(0);
        },
        { timeout: 5_000 }
      );
      await delay(40);

      // Trigger eviction of X via a second Workspace so destructive carriage runs after authorized discard, then verify DEMO_WORKSPACE_ID Turn D still captures edits.
      const ws2 = await fixture.store.createWorkspace('W1-5b Eviction Workspace');
      recordWorkspaceOwnerMembership({
        coreDb: fixture.coreDb,
        ownerUserId: FIXTURE_LOCAL_USER_ID,
        workspaceId: ws2.id,
      });
      const threadEvict = await fixture.store.createThread(ws2.id, 'W1-5b Evict Thread');
      const turnEvict = await fixture.startTask(
        REQ('203b'),
        'W1-5b evict X after authorized discard',
        ws2.id,
        threadEvict.id
      );
      await vi.waitFor(
        () => {
          expect(host.deletes.length).toBeGreaterThanOrEqual(1);
          expect(host.launchedTurns.has(turnEvict)).toBe(true);
        },
        { timeout: 6_000 }
      );
      await fixture.reportFinalStatus(turnEvict, 'completed', 'Evict turn completed');
      await vi.waitFor(
        () => {
          expect(fixture!.store.getTurnById(turnEvict).status).toBe('completed');
          expect(listOpenSchedulerExecutionAttempts(fixture!.coreDb)).toHaveLength(0);
        },
        { timeout: 5_000 }
      );
      await delay(40);

      // Verify scoped discard of B's failed boundary does not suppress capture on a subsequent fresh Turn D.
      const threadD = await fixture.store.createThread(
        DEMO_WORKSPACE_ID,
        'W1-5b Subsequent Fresh Turn D'
      );
      const collectsBeforeD = host.collects.length;
      const turnD = await fixture.startTask(
        REQ('204'),
        'W1-5b Turn D after scoped discard',
        DEMO_WORKSPACE_ID,
        threadD.id
      );
      await vi.waitFor(() => expect(host.launchedTurns.has(turnD)).toBe(true), { timeout: 6_000 });
      host.pendingGuestEdit = {
        active: true,
        head: B_EDIT_PAIR,
        bytes: Buffer.from('D-subsequent-edit-not-suppressed\n', 'utf8'),
      };
      await fixture.reportFinalStatus(turnD, 'completed', 'D completed');
      await vi.waitFor(() => expect(fixture!.store.getTurnById(turnD).status).toBe('completed'), {
        timeout: 5_000,
      });
      const collectsForD = host.collects.slice(collectsBeforeD);
      expect(
        collectsForD.some(
          (entry) => entry.deliveredCandidateBytes === 'D-subsequent-edit-not-suppressed\n'
        )
      ).toBe(true);
    } finally {
      const db = fixture?.coreDb;
      await fixture?.closeFixture();
      await disposeTestStore(dataRoot, ...(db ? [db] : []));
    }
  }, 60_000);
});
