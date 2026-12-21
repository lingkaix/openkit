import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import type { HostObjectStatus } from '@openkit/protocol';
import {
  buildWorkerCanonicalTerminalEventRecord,
  type WorkerLineage,
} from '@openkit/worker-protocol';
import { afterAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { createApp, createDefaultWorkerControlGateway } from '../app.js';
import { createNanoHostTransportSessionAuthority } from '../auth/nanohost-transport-session.js';
import {
  createInMemoryRuntimeConfigSnapshot,
  createRuntimeConfigManager,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import { FsStore } from '../lib/store.js';
import { ProviderRegistry } from '../providers/registry.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import type { CoreDb } from '../storage/db.js';
import {
  currentAdmittedTestNanoHostOwner,
  openAdmittedTestNanoHost,
  readAdmittedNanoHostNamed,
  readAdmittedResidentWorker,
  testNanoHostRecoveryJoins,
} from '../test-support/admitted-nanohost.js';
import {
  createTestAgentSetup,
  createTestGatewayConfig,
} from '../test-support/agent-environment.js';
import { createDemoStore, DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import {
  connectTestNanoHost,
  enrollTestNanoHost,
  serveTestNanoHostTransport,
  type TestHarnessBindings,
  type TestHarnessCommand,
  testNanoHostConfig,
} from '../test-support/nanohost-peer.js';
import { createNativeFactoryCoreDb } from '../test-support/native-factory-admission.js';
import { testImageInspected } from '../test-support/native-turn.js';
import { invoke } from '../test-support/operation-request.js';
import { stageTestResidentWorker } from '../test-support/poll-worker.js';
import { TEST_WORKER_RELEASE_IDENTITY } from '../test-support/release-identity.js';
import { stockCreateReceipt } from '../test-support/stock-nanohost-peer.js';
import { closeTestCoreDb } from '../test-support/store.js';
import { admitTestWorkerTurn } from '../test-support/thread-session-report.js';
import {
  FakeWorkerGovernanceBackend,
  interruptibleBackend,
} from '../test-support/worker-governance-executor.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { interruptProductTurn } from '../turn-routes.js';
import * as attempts from './execution-attempt-records.js';
import { createNanoHostSessionDispatch } from './nanohost-session-dispatch.js';
import { runSchedulerDispatchLoop } from './scheduler-dispatch-loop.js';
import { createConfiguredWorkerLifecycleRuntime } from './turn-executor-factory.js';
import { WorkerControlGateway } from './worker-control-gateway.js';
import {
  type WorkerGovernanceBackend,
  WorkerGovernanceTurnExecutor,
} from './worker-governance-turn-executor.js';

const createdRoots: string[] = [];

afterAll(async () => {
  await shutdownControlStoreWorkerClient();
  for (const root of createdRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createInterruptibleModeledBackend() {
  const calls: string[] = [];
  const backend = {
    calls,
    id: 'nanohost',
    describeCapabilities: async () => ({
      capabilities: ['container', 'transcript-sink', 'worker-control'] as const,
      dynamicCapabilities: [] as const,
      kind: 'openshell' as const,
      version: '0.0.63',
    }),
    validatePackage: async () => [],
    planSession: (pkg: AgentEnvironmentPackage) => ({
      launchId: pkg.scope.launchId,
      backendKind: 'openshell' as const,
      backendSessionId: testEntityId('sbxi', pkg.scope.launchId),
      deploymentId: 'deployment_interrupt_fixture',
      packageSnapshotId: pkg.snapshotId,
      runtimeTargetId: 'runtime-target-test',
      stagingDirectoryRef: `server/runtime/worker-backend-sessions/${pkg.snapshotId}`,
      transientProviderInstanceId: null,
    }),
    materialize: async (pkg: AgentEnvironmentPackage) => {
      calls.push('materialize');
      return {
        identity: backend.planSession(pkg),
        materializationEvidence: [],
        workspaceInputs: [],
      };
    },
    prepareLaunch: async () => {
      calls.push('prepareLaunch');
    },
    submit: async (input: Parameters<WorkerGovernanceBackend['submit']>[0]) => {
      calls.push('submit');
      return {
        ...input,
        disposition: 'accepted' as const,
        execution: 'pending' as const,
        fenceRef: null,
        outcomeRef: null,
      };
    },
    inspect: async (input: Parameters<WorkerGovernanceBackend['inspect']>[0]) => ({
      ...input,
      disposition: 'accepted' as const,
      execution: 'unknown' as const,
      fenceRef: null,
      outcomeRef: null,
    }),
    cancel: async (input: Parameters<WorkerGovernanceBackend['cancel']>[0]) => ({
      ...input,
      disposition: 'accepted' as const,
      execution: 'unknown' as const,
      fenceRef: null,
      outcomeRef: null,
    }),
    collectEvidence: async () => {
      calls.push('collectEvidence');
      return [];
    },
    collectTranscript: async () => {
      calls.push('collectTranscript');
      return { itemsJsonl: '' };
    },
    collectWorkspaceChanges: async () => {
      calls.push('collectWorkspaceChanges');
      return [];
    },
    release: async (input: Parameters<WorkerGovernanceBackend['release']>[0]) => {
      const { proof: _proof, ...correlation } = input;
      return {
        ...correlation,
        state: 'released' as const,
        fenceRef: `fixture-fence:${input.attemptId}`,
      };
    },
    cleanupSession: async () => {
      calls.push('cleanupSession');
    },
    interruptTurn: vi.fn(async () => {}),
  };
  return backend;
}

interface LiveNativeInterruptFixture {
  readonly coreDb: CoreDb;
  readonly store: FsStore;
  readonly executor: WorkerGovernanceTurnExecutor;
  readonly backend: WorkerGovernanceBackend;
  readonly gateway: WorkerControlGateway;
  readonly turnId: string;
  readonly attemptId: string;
  readonly lineage: WorkerLineage;
  readonly token: string;
  setExportEventsJsonl(jsonl: string): void;
  setInterruptRefusal(reasonCode: 'stale' | 'conflict' | null): void;
  dispose(): Promise<void>;
}

/**
 * Establishes an actual live native submission, residence, participant, and matching lease
 * through one real connected NanoHost peer before any interrupt is issued.
 */
async function launchLiveNativeInterruptTurn(suffix: string): Promise<LiveNativeInterruptFixture> {
  const coreDb = await createNativeFactoryCoreDb(`openkit-live-interrupt-${suffix}-`);
  createdRoots.push(coreDb.dataRoot);
  const ownerUserId = ensureLocalUser(coreDb);
  const nanohostConfig = testNanoHostConfig(coreDb.dataRoot);
  const serverConfigRoot = join(coreDb.dataRoot, 'config');
  mkdirSync(serverConfigRoot, { recursive: true });
  writeFileSync(
    join(serverConfigRoot, 'server.jsonc'),
    JSON.stringify({ schemaVersion: 1, mode: 'local', nanohost: nanohostConfig }, null, 2)
  );

  const agentSetup = createTestAgentSetup({ requiredCapabilities: [] });
  const storage = await openAdmittedTestNanoHost(coreDb);
  const store = new FsStore({ dataRoot: coreDb.dataRoot });
  const fileAdmission = new FileStorageAdmission(coreDb.dataRoot, () => 0n);
  const configManager = createRuntimeConfigManager({
    dataRoot: coreDb.dataRoot,
    initialSnapshot: createInMemoryRuntimeConfigSnapshot({
      ...loadRuntimeConfig(coreDb.dataRoot),
      dataRoot: coreDb.dataRoot,
      agentManifests: [agentSetup.manifest],
      gatewayConfig: createTestGatewayConfig(),
      providerRegistry: new ProviderRegistry([
        {
          id: 'agent-openrouter',
          displayName: 'Live interrupt fixture provider',
          kind: 'local',
          baseUrl: 'http://127.0.0.1:0/v1',
          models: ['openai/gpt-5.2'],
        },
      ]),
    }),
  });
  await configManager.bindNativePolicyPublication(coreDb);

  const sessionAuthority = createNanoHostTransportSessionAuthority();
  const nanoHostSessionDispatch = createNanoHostSessionDispatch({
    coreDb,
    nativeStorage: storage,
    sessionAuthority,
    fileAdmission,
  });
  const gateway = createDefaultWorkerControlGateway(coreDb, undefined, storage);
  const runtime = createConfiguredWorkerLifecycleRuntime({
    nanoHostRecovery: testNanoHostRecoveryJoins(storage),
    releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
    fileAdmission,
    coreDb,
    store,
    readRuntimeConfig: () => configManager.current(),
    env: {},
    workerControlGateway: gateway,
    nanoHostSessionDispatch,
  });
  const app = createApp({
    coreDb,
    dataRoot: coreDb.dataRoot,
    store,
    mode: 'local',
    nanoHostStorage: storage,
    nanohostTransportSessionAuthority: sessionAuthority,
    nanoHostSessionDispatch,
    workerLifecycleRuntime: runtime,
    workerControlGateway: gateway,
    fileAdmission,
    releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
    runtimeConfigManager: configManager,
  });
  const transport = await serveTestNanoHostTransport(app);
  const secret = await enrollTestNanoHost(storage.value, nanohostConfig, ownerUserId);
  const host = await connectTestNanoHost({ transport, secret });
  await host.open();

  const workspace = await invoke(app, 'workspace.create', {
    requestId: randomUUID(),
    name: `Live interrupt ${suffix}`,
  });
  const thread = await invoke(app, 'thread.create', {
    requestId: randomUUID(),
    workspaceId: workspace.id,
    name: 'Interrupt Thread',
    visibility: 'workspace',
  });
  const workspaceId = workspace.id;
  const threadId = thread.id;

  const requestId = '00000000-0000-4000-8000-000000000290';
  const started = await invoke(app, 'task.start', {
    workspaceId,
    threadId,
    input: 'Exercise live native interrupt',
    requestId,
    agentId: agentSetup.manifest.id,
  });
  const turnId = started.turn.id;

  const imageDigest = `sha256:${'a'.repeat(64)}`;
  const answered = new Set<string>();
  const createFacts = new Map<string, Record<string, unknown>>();
  const createStorage = new Map<
    string,
    { storageRef: string; scopeDigest: string; attachmentGeneration: number }
  >();
  let bindings: TestHarnessBindings | undefined;
  let sandboxAbsent = false;
  let aep: AgentEnvironmentPackage | undefined;
  let exportEventsJsonl: string | null = null;
  let interruptRefusal: 'stale' | 'conflict' | null = null;
  let stopped = false;

  const ready = Promise.withResolvers<{
    readonly lineage: WorkerLineage;
    readonly token: string;
    readonly attemptId: string;
  }>();
  const dispatch = runSchedulerDispatchLoop({
    coreDb,
    store,
    turnExecutor: runtime.turnExecutor,
    executionBackend: (runtime.turnExecutor as WorkerGovernanceTurnExecutor).executionBackend!,
    ...configManager.current(),
    maxDispatches: 1,
  }).catch((error) => {
    if (!stopped) ready.reject(error);
  });
  const pollBody = { schemaVersion: 2, releaseIdentity: TEST_WORKER_RELEASE_IDENTITY };
  const report = (status: HostObjectStatus) => host.exchange([status]);

  const answerObject = async (object: (typeof host.desired)[number]) => {
    if (object.kind === 'image' && object.want === 'run') {
      await report(
        object.spec.operation === 'acquire'
          ? {
              id: object.id,
              kind: 'image',
              phase: 'succeeded',
              attempt: 1,
              result: { digest: imageDigest },
            }
          : testImageInspected(object.id, { digest: imageDigest })
      );
    } else if (object.kind === 'sandbox' && object.want === 'run' && !createFacts.has(object.id)) {
      const spec = object.spec;
      const epoch = host.host.physicalEpoch;
      const facts: Record<string, unknown> = {
        requestId: spec.createRequestId,
        ...stockCreateReceipt(
          { ...(spec.createInput ?? {}), sandboxId: spec.sandboxId, storage: spec.storage },
          epoch
        ).live,
      };
      createFacts.set(object.id, facts);
      if (spec.storage) {
        createStorage.set(object.id, {
          storageRef: spec.storage.storageRef,
          scopeDigest: spec.storage.scopeDigest,
          attachmentGeneration: spec.storage.attachmentGeneration,
        });
      }
      await report({
        id: object.id,
        kind: 'sandbox',
        phase: 'attempting',
        attempt: 1,
        step: 'bridge.open',
        startedAtMs: 0,
        deadlineMs: 0,
        facts,
      });
    } else if (object.kind === 'sandbox' && object.want === 'run') {
      await report({
        id: object.id,
        kind: 'sandbox',
        phase: 'running',
        attempt: 1,
        facts: { ...createFacts.get(object.id), bridgeOpen: true },
      });
      bindings = {
        integrationBindingRef: object.spec.sandboxIntegrationBindingRef,
        sandboxBindingRef: object.spec.sandboxBindingRef,
      };
    } else if (object.kind === 'sandbox' && object.want === 'absent') {
      await report({
        id: object.id,
        kind: 'sandbox',
        phase: 'releasing',
        attempt: 1,
        step: 'bridge.close',
        startedAtMs: 0,
        deadlineMs: 0,
      });
      const epoch = host.host.physicalEpoch;
      const attachedStorage = createStorage.get(object.id);
      await report({
        id: object.id,
        kind: 'sandbox',
        phase: 'absent',
        proof: {
          kind: 'exact_stop',
          incarnationId: object.spec.incarnationId,
          sandboxId: object.spec.sandboxId,
          originPhysicalEpoch: epoch,
          observingPhysicalEpoch: epoch,
          writerObservation: attachedStorage
            ? {
                state: 'detached',
                storageRef: attachedStorage.storageRef,
                scopeDigest: attachedStorage.scopeDigest,
                attachmentGeneration: attachedStorage.attachmentGeneration,
              }
            : {},
        },
      });
      sandboxAbsent = true;
    } else if (object.kind === 'transfer' && object.want === 'run') {
      const spec = object.spec;
      let result: Record<string, unknown>;
      if (spec.operation === 'import') {
        const source = await host.importSource(object.id);
        if (source.status !== 200)
          throw new Error(`Import ${spec.relativePath} refused ${source.status}.`);
        if (spec.slot === 'package-config') aep = JSON.parse(source.bytes.toString('utf8'));
        result = {
          requestId: object.id,
          byteLength: source.bytes.byteLength,
          reference: `sandbox://${spec.sandboxId}/${spec.slot}/${spec.relativePath}`,
        };
      } else if (spec.operation === 'collect') {
        result =
          spec.mode === 'baseline'
            ? {
                requestId: object.id,
                outcome: 'baseline',
                head: {
                  tree: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
                  manifest: 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391',
                },
              }
            : { requestId: object.id, outcome: 'no_new_head', unstable: false };
      } else {
        const bytes = spec.relativePath.endsWith('events.jsonl')
          ? Buffer.from(exportEventsJsonl ?? '', 'utf8')
          : spec.relativePath.endsWith('items.jsonl') || spec.presence === 'required'
            ? Buffer.alloc(0)
            : null;
        if (bytes === null) {
          result = { requestId: object.id, state: 'absent' };
        } else {
          const upload = await host.exportUpload({
            objectId: object.id,
            slot: spec.slot,
            relativePath: spec.relativePath,
            bytes,
          });
          if (upload.status !== 204)
            throw new Error(`Export ${spec.relativePath} refused ${upload.status}: ${upload.body}`);
          result = {
            requestId: object.id,
            byteLength: bytes.byteLength,
            sha256: upload.sha256,
            state: 'exported',
          };
        }
      }
      await report({ id: object.id, kind: 'transfer', phase: 'succeeded', attempt: 1, result });
    }
  };

  const loop = (async () => {
    try {
      while (!stopped) {
        await host.exchange();
        for (const object of host.desired) {
          const key = `${object.id}\u0000${object.want}\u0000${createFacts.has(object.id)}`;
          if (answered.has(key)) continue;
          answered.add(key);
          await answerObject(object);
        }
        if (bindings && !sandboxAbsent) {
          const reply = await host.harnessPoll(bindings, pollBody);
          if (reply.status === 200) {
            const command = JSON.parse(reply.body) as TestHarnessCommand;
            if (command.operation === 'session.open') {
              await host.settleHarness(bindings, command, {
                maxActiveTurns: command.body.maxActiveTurns,
                nativeHandleDigest: null,
                nativeHandleState: 'pending',
                state: 'open',
              });
            } else if (command.operation === 'turn.start') {
              if (!aep) throw new Error('turn.start arrived before package import.');
              const token = String(command.body.workerControlToken);
              const lineage: WorkerLineage = {
                launchId: aep.scope.launchId,
                packageSnapshotId: aep.snapshotId,
                requestId: aep.scope.requestId,
                threadId: aep.scope.threadId,
                turnId: aep.scope.turnId,
                workspaceId: aep.scope.workspaceId,
              };
              await host.settleHarness(bindings, command, {
                nativeHandleDigest: null,
                nativeHandleState: 'pending',
                state: 'started',
              });
              const attempt = attempts.listSchedulerExecutionAttemptsByTurnId(coreDb, turnId)[0];
              if (!attempt) throw new Error('Live native Turn has no open execution attempt.');
              ready.resolve({ lineage, token, attemptId: attempt.attemptId });
            } else if (command.operation === 'turn.interrupt') {
              if (interruptRefusal) {
                await host.settleHarness(
                  bindings,
                  command,
                  { reasonCode: interruptRefusal },
                  'refused'
                );
              } else {
                await host.settleHarness(bindings, command, { state: 'interrupted' });
              }
            } else if (command.operation === 'session.inspect') {
              await host.settleHarness(bindings, command, {
                childState: 'absent',
                cleanupState: 'clean',
                nativeHandleDigest: null,
                nativeHandleState: 'pending',
                state: 'open',
              });
            } else if (command.operation === 'session.close') {
              await host.settleHarness(bindings, command, {
                childState: 'absent',
                privateState: 'absent',
                state: 'closed',
              });
            }
          } else if (reply.status !== 204 && !sandboxAbsent && !stopped) {
            throw new Error(`Harness poll refused ${reply.status}: ${reply.body}`);
          }
        }
        await delay(5);
      }
    } catch (error) {
      if (!stopped) ready.reject(error);
    }
  })();

  onTestFinished(async () => {
    stopped = true;
    await loop.catch(() => undefined);
  });

  const live = await ready.promise;
  await vi.waitFor(() => expect(runtime.turnExecutor.isTurnExecutionActive(turnId)).toBe(true), {
    timeout: 15_000,
  });

  const backend = (runtime.turnExecutor as unknown as { readonly backend: WorkerGovernanceBackend })
    .backend;

  return {
    coreDb,
    store,
    executor: runtime.turnExecutor,
    backend,
    gateway,
    turnId,
    attemptId: live.attemptId,
    lineage: live.lineage,
    token: live.token,
    setExportEventsJsonl(jsonl: string) {
      exportEventsJsonl = jsonl;
    },
    setInterruptRefusal(reasonCode: 'stale' | 'conflict' | null) {
      interruptRefusal = reasonCode;
    },
    async dispose() {
      stopped = true;
      await loop.catch(() => undefined);
      void dispatch;
      await host.disconnect().catch(() => undefined);
      await transport.close().catch(() => undefined);
      await shutdownControlStoreWorkerClient();
      closeTestCoreDb(coreDb);
    },
  };
}

async function bindInterruptAttempt(
  coreDb: CoreDb,
  store: FsStore,
  gateway: WorkerControlGateway,
  scenario = 'active'
) {
  const workspaceId = DEMO_WORKSPACE_ID;
  const threadId = DEMO_THREAD_ID;
  const ownerUserId = ensureLocalUser(coreDb);
  // Make NanoHost storage available unconditionally so missing-participant omits ONLY the participant.
  await openAdmittedTestNanoHost(coreDb);
  const turn = await store.createTurn(
    workspaceId,
    threadId,
    'Keep the one-shot worker running',
    { kind: 'user', id: ownerUserId },
    null,
    { status: 'pending', executorKind: 'worker', agentId: 'agent_codex_host' }
  );
  const launchId = testEntityId('launch', turn.id);
  const packageSnapshotId = `aepsnap_interrupt_${turn.id}`;
  const attemptId = testEntityId('attempt', turn.id);
  if (scenario !== 'missing-participant') {
    await stageTestResidentWorker(coreDb, {
      workspaceId,
      threadId,
      turnId: turn.id,
      principalId: ownerUserId,
      agentId: 'agent_codex_host',
      launchId,
      packageSnapshotId,
      occupied: scenario !== 'released-participant',
    });
    admitTestWorkerTurn(store, turn, launchId, {
      attemptId,
      harnessKind: 'codex',
      environmentPackageSnapshotId: packageSnapshotId,
    });
    const operation = attempts.recordSchedulerExecutionOperation(coreDb, {
      attemptId,
      operationId: `submit:${turn.id}`,
      submission: true,
    });
    attempts.acceptSchedulerExecutionObservation(coreDb, {
      ...attempts.schedulerExecutionCorrelation(operation),
      disposition: 'accepted',
      execution: 'pending',
      fenceRef: null,
      outcomeRef: null,
    });
    if (scenario === 'terminal-turn')
      await store.updateTurn(turn.id, {
        completedAt: new Date().toISOString(),
        status: 'interrupted',
      });
  }
  if (scenario !== 'missing-package-snapshot')
    gateway.registerSession({
      scope: {
        launchId: scenario === 'wrong-launch' ? testEntityId('launch', 'other') : launchId,
        requestId: null,
        threadId,
        turnId: scenario === 'lineage-mismatch' ? testEntityId('tu', 'other') : turn.id,
        workspaceId,
      },
      snapshotId:
        scenario === 'package-snapshot-mismatch' ? `${packageSnapshotId}_other` : packageSnapshotId,
    } as AgentEnvironmentPackage);
  return {
    turn,
    attemptId,
    launchId,
    packageSnapshotId,
    readParticipant: () => readAdmittedResidentWorker(coreDb, { workspaceId, threadId }),
  };
}

describe('worker turn interrupt evidence and refusal boundaries', () => {
  it.each([
    { reason: undefined, cause: 'turn-cancelled', status: 'interrupted', stopReason: 'aborted' },
    {
      reason: 'budget_exhausted',
      cause: 'raw-output-exhausted',
      status: 'completed',
      stopReason: 'budget_exhausted',
    },
    { reason: 'error', cause: 'raw-output-unavailable', status: 'failed', stopReason: 'error' },
  ] as const)(
    'preserves exact native stop evidence for $cause and closes as $stopReason',
    async ({ reason, cause, status, stopReason }) => {
      const f = await launchLiveNativeInterruptTurn(`stop_${cause}`);
      try {
        expect(f.executor.isTurnExecutionActive(f.turnId)).toBe(true);
        // The cancellation-only first final preserves exact evidence without overriding the interrupted Turn.
        f.setExportEventsJsonl(
          `${JSON.stringify(
            buildWorkerCanonicalTerminalEventRecord({
              lineage: f.lineage,
              sequence: 1,
              data: { status: 'cancelled', stopReason: 'aborted' },
            })
          )}\n`
        );
        await f.executor.interruptTurn(f.store, f.turnId, reason ? { stopReason: reason } : {});
        expect(attempts.requireSchedulerExecutionAttempt(f.coreDb, f.attemptId)).toMatchObject({
          phase: 'closing',
          terminalCause: cause,
        });
        await f.gateway.recordFinalStatus({
          authorization: `Bearer ${f.token}`,
          lineage: f.lineage,
          sequence: 1,
          status: 'cancelled',
          stopReason: 'aborted',
        });
        const acceptedFinal = await readAdmittedNanoHostNamed(f.coreDb, 'nanohost.worker-final', [
          f.lineage,
        ]);
        expect(acceptedFinal).toMatchObject({
          status: 'cancelled',
          stopReason: 'aborted',
        });

        await vi.waitFor(
          () => {
            expect(f.store.getTurnById(f.turnId).status).toBe(status);
          },
          { timeout: 15_000 }
        );
        const terminal = f.store.getTurnById(f.turnId);
        expect(terminal.status).toBe(status);
        expect(f.store.getTurnEvents(f.turnId)).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              event: 'turn.completed',
              data: expect.objectContaining({ type: 'turn-completed', stopReason }),
            }),
          ])
        );
        expect(
          await readAdmittedNanoHostNamed(f.coreDb, 'nanohost.worker-final', [f.lineage])
        ).toEqual(acceptedFinal);
        await vi.waitFor(
          () => {
            expect(attempts.listSchedulerExecutionAttemptsByTurnId(f.coreDb, f.turnId)).toEqual([
              expect.objectContaining({ phase: 'closed', fenceRef: expect.any(String) }),
            ]);
          },
          { timeout: 15_000 }
        );
      } finally {
        await f.dispose();
      }
    },
    60_000
  );

  it.each([
    { reasonCode: 'stale', owner: 'different lease' },
    { reasonCode: 'stale', owner: 'unresolved owner' },
    { reasonCode: 'conflict', owner: 'different lease' },
  ] as const)(
    'keeps the refusal boundary for a $reasonCode interrupt with a $owner',
    async ({ reasonCode, owner }) => {
      const f = await launchLiveNativeInterruptTurn(
        `refusal_${reasonCode}_${owner.replace(/\s+/g, '_')}`
      );
      const requestId = '00000000-0000-4000-8000-000000000292';
      const { workspaceId, threadId, turnId, launchId } = f.lineage;
      const readReceipt = vi.spyOn(f.store, 'getCommandRequest');
      const refusal = Object.assign(
        new Error(`NanoHost Harness turn.interrupt refused: ${reasonCode}.`),
        {
          reasonCode,
          harnessInterrupt: {
            launchId,
            turnId,
            leaseId: owner === 'different lease' ? 'different-lease' : f.attemptId,
          },
        }
      );
      const cancelSpy = vi.spyOn(f.backend, 'cancel').mockImplementationOnce(async () => {
        if (owner === 'unresolved owner') readReceipt.mockReturnValueOnce(null);
        throw refusal;
      });
      try {
        const stopped = interruptProductTurn({
          coreDb: f.coreDb,
          store: f.store,
          turnExecutor: f.executor,
          inflightCommands: new WeakMap(),
          workspaceId,
          threadId,
          turnId,
          requestId,
        });
        if (owner === 'different lease') {
          await expect(stopped).rejects.toBe(refusal);
        } else {
          await expect(stopped).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
        }
      } finally {
        cancelSpy?.mockRestore();
        readReceipt.mockRestore();
        await f.dispose();
      }
    },
    60_000
  );

  it('delegates exactly one same-attempt interrupt to the backend without owning terminal lifecycle', async () => {
    const coreDb = await createNativeFactoryCoreDb('openkit-interrupt-delegate-');
    createdRoots.push(coreDb.dataRoot);
    const ownerUserId = ensureLocalUser(coreDb);
    await createDemoStore({ dataRoot: coreDb.dataRoot });
    await shutdownControlStoreWorkerClient();
    recordWorkspaceOwnerMembership({ coreDb, ownerUserId, workspaceId: DEMO_WORKSPACE_ID });
    await shutdownControlStoreWorkerClient();
    const store = new FsStore({ dataRoot: coreDb.dataRoot });
    try {
      const backend = createInterruptibleModeledBackend();
      const workerControlGateway = new WorkerControlGateway();
      const { turn, attemptId, packageSnapshotId, readParticipant } = await bindInterruptAttempt(
        coreDb,
        store,
        workerControlGateway
      );
      const cancel = vi.spyOn(backend, 'cancel');
      const executor = new WorkerGovernanceTurnExecutor({
        now: () => new Date().toISOString(),
        fileAdmission: new FileStorageAdmission(coreDb.dataRoot, () => 0n),
        backend,
        coreDb,
        workerControlGateway,
      });
      const turnBeforeInterrupt = store.getTurnById(turn.id);
      const participantBeforeInterrupt = await readParticipant();
      const eventsBeforeInterrupt = store.getTurnEvents(turn.id);

      await executor.interruptTurn(store, turn.id, { requestId: 'req_interrupt_exact' });

      expect(cancel).toHaveBeenCalledExactlyOnceWith(
        attempts.schedulerExecutionCorrelation(
          attempts.requireSchedulerExecutionAttempt(coreDb, attemptId)
        )
      );
      expect(backend.interruptTurn).not.toHaveBeenCalled();
      expect(attempts.requireSchedulerExecutionAttempt(coreDb, attemptId)).toMatchObject({
        phase: 'closing',
        terminalCause: 'turn-cancelled',
      });
      await expect(executor.interruptTurn(store, turn.id)).rejects.toThrow(
        'Turn has no live worker attempt'
      );
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(workerControlGateway.getSessionSnapshot(packageSnapshotId)).not.toHaveProperty(
        'commands'
      );
      expect(store.getTurnById(turn.id)).toEqual(turnBeforeInterrupt);
      expect(await readParticipant()).toEqual(participantBeforeInterrupt);
      expect(store.getTurnEvents(turn.id)).toEqual(eventsBeforeInterrupt);
      expect(backend.calls).toEqual([]);
    } finally {
      await shutdownControlStoreWorkerClient();
      closeTestCoreDb(coreDb);
    }
  });

  it.each([
    'missing-participant',
    'released-participant',
    'terminal-turn',
    'lineage-mismatch',
    'wrong-launch',
    'missing-package-snapshot',
    'package-snapshot-mismatch',
  ])('fails closed for %s interrupt without reaching the backend', async (scenario) => {
    const coreDb = await createNativeFactoryCoreDb(`openkit-interrupt-fail-${scenario}-`);
    createdRoots.push(coreDb.dataRoot);
    const ownerUserId = ensureLocalUser(coreDb);
    await createDemoStore({ dataRoot: coreDb.dataRoot });
    await shutdownControlStoreWorkerClient();
    recordWorkspaceOwnerMembership({ coreDb, ownerUserId, workspaceId: DEMO_WORKSPACE_ID });
    await shutdownControlStoreWorkerClient();
    const store = new FsStore({ dataRoot: coreDb.dataRoot });
    try {
      const workerControlGateway = new WorkerControlGateway();
      const backend = createInterruptibleModeledBackend();
      const cancel = vi.spyOn(backend, 'cancel');
      const executor = new WorkerGovernanceTurnExecutor({ coreDb, backend, workerControlGateway });
      const { turn, attemptId } = await bindInterruptAttempt(
        coreDb,
        store,
        workerControlGateway,
        scenario
      );
      const before = store.getTurnById(turn.id);
      await expect(
        executor.interruptTurn(store, turn.id, { requestId: `req_${scenario}` })
      ).rejects.toThrow(
        ['missing-participant', 'released-participant', 'terminal-turn'].includes(scenario)
          ? 'Turn has no live worker attempt'
          : 'Turn worker lineage is not live and exact'
      );
      expect(backend.interruptTurn).not.toHaveBeenCalled();
      expect(cancel).not.toHaveBeenCalled();
      expect(store.getTurnById(turn.id)).toEqual(before);
      if (scenario !== 'missing-participant')
        expect(attempts.requireSchedulerExecutionAttempt(coreDb, attemptId).phase).toBe('open');
    } finally {
      await shutdownControlStoreWorkerClient();
      closeTestCoreDb(coreDb);
    }
  });

  it('interrupts a NanoHost Turn only through its materialized Harness session', async () => {
    const coreDb = await createNativeFactoryCoreDb('openkit-interrupt-harness-only-');
    createdRoots.push(coreDb.dataRoot);
    try {
      const workerControlGateway = new WorkerControlGateway({
        now: () => '2026-08-12T00:00:00.000Z',
      });
      const owner = currentAdmittedTestNanoHostOwner(coreDb);
      const runtime = createConfiguredWorkerLifecycleRuntime({
        releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
        coreDb,
        ...(owner ? { nanoHostRecovery: testNanoHostRecoveryJoins({ value: { owner } }) } : {}),
        readRuntimeConfig: () => loadRuntimeConfig(coreDb.dataRoot),
        env: {},
        workerControlGateway,
      });
      const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
      const turn = await store.createTurn(
        'ws_00000000-0000-7000-8000-000000000001',
        'th_00000000-0000-7000-8000-000000000001',
        'Interrupt the configured worker',
        { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
        null,
        {
          turnId: testEntityId('tu', 'turn_factory_interrupt'),
          status: 'pending',
          executorKind: 'worker',
          agentId: 'agent_codex_host',
        }
      );
      const launchId = testEntityId('launch', 'as_factory_interrupt');
      const packageSnapshotId = 'aepsnap_factory_interrupt';
      admitTestWorkerTurn(store, turn, launchId, {
        environmentPackageSnapshotId: packageSnapshotId,
        retainedStorage: {
          storageRef: testEntityId('wst', turn.id),
          workSlotRef: 'worker',
          attachmentGeneration: 1,
        },
      });
      const priorPackageSnapshotId = `${packageSnapshotId}_prior`;
      const workspaceId = turn.owner.kind === 'workspace' ? turn.owner.workspaceId : '';
      workerControlGateway.registerSession({
        scope: {
          launchId,
          requestId: null,
          threadId: turn.threadId,
          turnId: turn.id,
          workspaceId,
        },
        snapshotId: priorPackageSnapshotId,
      } as AgentEnvironmentPackage);
      workerControlGateway.registerSession({
        scope: {
          launchId,
          requestId: null,
          threadId: turn.threadId,
          turnId: turn.id,
          workspaceId,
        },
        snapshotId: packageSnapshotId,
      } as AgentEnvironmentPackage);

      await expect(
        runtime.turnExecutor.interruptTurn(store, turn.id, {
          requestId: 'req_factory_interrupt',
        })
      ).rejects.toThrow('Turn has no live worker attempt');

      // No worker command queue exists to fall back to.
      for (const snapshotId of [priorPackageSnapshotId, packageSnapshotId]) {
        expect(workerControlGateway.getSessionSnapshot(snapshotId)).not.toHaveProperty('commands');
      }
    } finally {
      await shutdownControlStoreWorkerClient();
      closeTestCoreDb(coreDb);
    }
  });

  it('advertises interrupts only with the worker-control gateway and a backend interrupt channel', () => {
    const backend = new FakeWorkerGovernanceBackend();
    const interruptible = interruptibleBackend();
    const withoutGateway = new WorkerGovernanceTurnExecutor({
      now: () => new Date().toISOString(),
      backend: interruptible,
    });
    const withoutChannel = new WorkerGovernanceTurnExecutor({
      now: () => new Date().toISOString(),
      backend,
      workerControlGateway: new WorkerControlGateway(),
    });
    const withBoth = new WorkerGovernanceTurnExecutor({
      now: () => new Date().toISOString(),
      backend: interruptible,
      workerControlGateway: new WorkerControlGateway(),
    });

    expect(withoutGateway.capabilities.interrupts).toBe(false);
    expect(withoutChannel.capabilities.interrupts).toBe(false);
    expect(withBoth.capabilities.interrupts).toBe(true);
  });
});
