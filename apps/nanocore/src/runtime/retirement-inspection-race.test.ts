import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import type { HostObjectStatus } from '@openkit/protocol';
import {
  buildWorkerCanonicalTerminalEventRecord,
  type WorkerLineage,
} from '@openkit/worker-protocol';
import { afterAll, describe, expect, it } from 'vitest';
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
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from '../storage/control-store-worker-client.js';
import {
  openAdmittedTestNanoHost,
  readAdmittedBackendSession,
  readAdmittedNanoHostNamed,
  readTestEvidence,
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
import {
  createNativeFactoryCoreDb,
  publishFactoryAdmission,
} from '../test-support/native-factory-admission.js';
import { testImageInspected } from '../test-support/native-turn.js';
import { TEST_WORKER_RELEASE_IDENTITY } from '../test-support/release-identity.js';
import { nanoHostIncarnationIdFromBackendSessionId } from '../test-support/sandbox-identity.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import {
  stockCreateReceipt,
  stockReleasedWriterInspection,
} from '../test-support/stock-nanohost-peer.js';
import { closeTestCoreDb } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import * as attempts from './execution-attempt-records.js';
import { createExecutionStepJournalReader, retirementInspectionRef } from './execution-journal.js';
import {
  createNanoHostEffectRequest,
  workerEnvironmentEffectRequestId,
} from './nanohost-effect-identity.js';
import { NanoHostObjectExchangeError } from './nanohost-object-exchange.js';
import {
  createNanoHostSessionDispatch,
  NanoHostEffectNotEnqueuedError,
} from './nanohost-session-dispatch.js';
import { runSchedulerDispatchLoop } from './scheduler-dispatch-loop.js';
import { createConfiguredWorkerLifecycleRuntime } from './turn-executor-factory.js';
import { readNanoHostCreatorForSession } from './worker-backend-session-records.js';
import type { WorkerGovernanceBackendSessionIdentity } from './worker-governance-backend.js';
import type { WorkerGovernanceTurnExecutor } from './worker-governance-turn-executor.js';
import { getWorkerStorageBindingForSandbox } from './worker-storage-binding-records.js';

const createdRoots: string[] = [];

afterAll(() => {
  for (const root of createdRoots) {
    rmSync(root, { force: true, recursive: true });
  }
});

const IMAGE_DIGEST = `sha256:${'a'.repeat(64)}`;
const NATIVE_HANDLE_DIGEST = 'b'.repeat(64);
const POLL_BODY = { schemaVersion: 2, releaseIdentity: TEST_WORKER_RELEASE_IDENTITY };

interface V2ObserverHooks {
  onSubscribe?: () => void;
  onReadDesiredObject?: (objectKey: string, result: unknown) => Promise<void> | void;
  onReadSnapshot?: (query: string, result: unknown) => Promise<void> | void;
}

/** Event-driven harness with real Core, Native, SessionDispatch, ObjectExchange, and HTTP/2 peer (zero sleeps). */
async function setupPredecessorFixture(label: string, v2Hooks?: V2ObserverHooks) {
  const coreDb = await createNativeFactoryCoreDb(`openkit-retire-race-${label}-`);
  createdRoots.push(coreDb.dataRoot);
  const workspaceId = DEMO_WORKSPACE_ID;
  const userId = ensureLocalUser(coreDb);
  await createDemoStore({ dataRoot: coreDb.dataRoot });
  await shutdownControlStoreWorkerClient();
  recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId: userId });
  await shutdownControlStoreWorkerClient();
  const store = new FsStore({ dataRoot: coreDb.dataRoot });

  const siblingWorkspace = await store.createWorkspace(`Sibling ${label}`);
  const siblingThread = await store.createThread(siblingWorkspace.id, `Sibling Thread ${label}`);
  recordWorkspaceOwnerMembership({
    coreDb,
    workspaceId: siblingWorkspace.id,
    ownerUserId: userId,
  });
  await shutdownControlStoreWorkerClient();

  const nanohostConfig = testNanoHostConfig(coreDb.dataRoot);
  const serverConfigRoot = join(coreDb.dataRoot, 'config');
  mkdirSync(serverConfigRoot, { recursive: true });
  writeFileSync(
    join(serverConfigRoot, 'server.jsonc'),
    JSON.stringify({ schemaVersion: 1, mode: 'local', nanohost: nanohostConfig }, null, 2)
  );

  const manifest = createTestAgentSetup({
    imageRef: IMAGE_DIGEST,
    requiredCapabilities: ['trusted-worker-inference-relay'],
  }).manifest;

  const rawStorage = await openAdmittedTestNanoHost(coreDb);
  const realV2 = rawStorage.value.v2!;
  const wrappedV2 = v2Hooks
    ? {
        ...realV2,
        subscribeCoreCommits(listener: () => void) {
          v2Hooks.onSubscribe?.();
          return realV2.subscribeCoreCommits(listener);
        },
        async readCoreSnapshot<K extends Parameters<typeof realV2.readCoreSnapshot>[0]>(
          query: K,
          params: Parameters<typeof realV2.readCoreSnapshot<K>>[1],
          deadline: Parameters<typeof realV2.readCoreSnapshot<K>>[2],
          signal?: Parameters<typeof realV2.readCoreSnapshot<K>>[3]
        ) {
          const result = await realV2.readCoreSnapshot(query, params, deadline, signal);
          if (
            query === 'nanohost.desired-object' &&
            typeof params === 'object' &&
            params !== null &&
            'objectKey' in params &&
            typeof (params as { objectKey?: unknown }).objectKey === 'string'
          ) {
            await v2Hooks.onReadDesiredObject?.(
              (params as { objectKey: string }).objectKey,
              result
            );
          }
          return result;
        },
      }
    : realV2;
  let onHarnessActivity: (() => void) | undefined;
  const origHarnessLifecycle = rawStorage.value.owner.harnessLifecycle;
  (rawStorage.value.owner as { harnessLifecycle: typeof origHarnessLifecycle }).harnessLifecycle =
    async (...args) => {
      const result = await origHarnessLifecycle.apply(rawStorage.value.owner, args);
      onHarnessActivity?.();
      return result;
    };
  if (v2Hooks?.onReadSnapshot) {
    const origReadSnapshot = rawStorage.value.owner.readSnapshot;
    const onReadSnapshot = v2Hooks.onReadSnapshot;
    (rawStorage.value.owner as { readSnapshot: typeof origReadSnapshot }).readSnapshot = (async (
      query: Parameters<typeof origReadSnapshot>[0],
      params: Parameters<typeof origReadSnapshot>[1]
    ) => {
      const result = await origReadSnapshot.call(rawStorage.value.owner, query, params);
      await onReadSnapshot(String(query), result);
      return result;
    }) as typeof origReadSnapshot;
  }
  const storage = v2Hooks
    ? { state: 'ready' as const, value: { ...rawStorage.value, v2: wrappedV2 } }
    : rawStorage;
  const rawJoins = testNanoHostRecoveryJoins(storage);
  const nanoHostRecovery = {
    ...rawJoins,
    harnessTurnLifecycle: rawJoins.harnessTurnLifecycle
      ? new Proxy(rawJoins.harnessTurnLifecycle, {
          get(target, prop, receiver) {
            const value = Reflect.get(target, prop, receiver);
            if (typeof value !== 'function') return value;
            return async (...args: unknown[]) => {
              const result = await (value as (...a: unknown[]) => unknown).apply(target, args);
              onHarnessActivity?.();
              return result;
            };
          },
        })
      : undefined,
  };
  const fileAdmission = new FileStorageAdmission(coreDb.dataRoot, () => 0n);
  const configManager = createRuntimeConfigManager({
    dataRoot: coreDb.dataRoot,
    initialSnapshot: createInMemoryRuntimeConfigSnapshot({
      ...loadRuntimeConfig(coreDb.dataRoot),
      dataRoot: coreDb.dataRoot,
      agentManifests: [manifest],
      gatewayConfig: createTestGatewayConfig(),
      providerRegistry: new ProviderRegistry([
        {
          id: 'agent-openrouter',
          displayName: 'Retirement inspection race fixture',
          kind: 'local',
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
    nanoHostRecovery,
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
  const secret = await enrollTestNanoHost(storage.value, nanohostConfig, userId);
  const host = await connectTestNanoHost({ transport, secret });
  await host.open();

  const answered = new Set<string>();
  const createFacts = new Map<string, Record<string, unknown>>();
  let bindings: TestHarnessBindings | undefined;
  let aep: AgentEnvironmentPackage | undefined;
  let exportEventsJsonl = '';
  let turn1Done = false;
  const turn1Closed = Promise.withResolvers<void>();
  let driverError: unknown;

  const report = (status: HostObjectStatus) => host.exchange([status]);

  const drainHarness = async (): Promise<void> => {
    if (!bindings || turn1Done) return;
    for (;;) {
      const reply = await host.harnessPoll(bindings, POLL_BODY);
      if (reply.status === 204) return;
      if (reply.status !== 200)
        throw new Error(`Harness poll refused ${reply.status}: ${reply.body}`);
      const command = JSON.parse(reply.body) as TestHarnessCommand;
      if (command.operation === 'session.open') {
        await host.settleHarness(bindings, command, {
          maxActiveTurns: command.body.maxActiveTurns,
          nativeHandleDigest: NATIVE_HANDLE_DIGEST,
          nativeHandleState: 'ready',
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
          nativeHandleDigest: NATIVE_HANDLE_DIGEST,
          nativeHandleState: 'ready',
          state: 'started',
        });
        exportEventsJsonl = `${JSON.stringify(
          buildWorkerCanonicalTerminalEventRecord({
            lineage,
            sequence: 1,
            data: { status: 'completed', stopReason: 'completed' },
          })
        )}\n`;
        await gateway.recordFinalStatus({
          authorization: `Bearer ${token}`,
          lineage,
          sequence: 1,
          status: 'completed',
          stopReason: 'completed',
        });
      } else if (command.operation === 'session.inspect') {
        await host.settleHarness(bindings, command, {
          childState: 'absent',
          cleanupState: 'clean',
          nativeHandleDigest: NATIVE_HANDLE_DIGEST,
          nativeHandleState: 'ready',
          state: 'open',
        });
      } else if (command.operation === 'session.close') {
        await host.settleHarness(bindings, command, {
          childState: 'absent',
          privateState: 'absent',
          state: 'closed',
        });
        turn1Done = true;
        return;
      }
    }
  };

  let turn1PumpActive = false;
  let turn1PumpDirty = false;
  let lastTurn1DesiredFp = '';
  const readDesiredFp = async () => {
    const desiredSet = await nanoHostSessionDispatch.objectExchange!.readDesiredSet(
      nanohostConfig.identityId
    );
    return `${desiredSet.revision}:${desiredSet.records.length}`;
  };
  // Harness commands can arrive during a poll without changing the desired objects.
  let harnessPollPending = false;
  const kickTurn1Pump = (force = false) => {
    if (turn1Done) return;
    harnessPollPending ||= force;
    if (turn1PumpActive) {
      turn1PumpDirty = true;
      return;
    }
    turn1PumpActive = true;
    void (async () => {
      try {
        do {
          turn1PumpDirty = false;
          if (turn1Done) return;
          if (!harnessPollPending) {
            if (
              attempts.requireSchedulerExecutionAttempt(coreDb, turn1AttemptId).phase === 'closed'
            ) {
              turn1Done = true;
              break;
            }
            const fp = await readDesiredFp();
            if (fp === lastTurn1DesiredFp) continue;
          }
          harnessPollPending = false;
          lastTurn1DesiredFp = await readDesiredFp();
          await host.exchange();
          for (const object of [...host.desired]) {
            if (object.kind === 'sandbox' && object.want === 'absent') continue;
            if (object.kind === 'storage') continue;
            const key = `${object.id}\u0000${object.want}\u0000${createFacts.has(object.id)}`;
            if (answered.has(key)) continue;
            answered.add(key);
            if (object.kind === 'image' && object.want === 'run') {
              await report(
                object.spec.operation === 'acquire'
                  ? {
                      id: object.id,
                      kind: 'image',
                      phase: 'succeeded',
                      attempt: 1,
                      result: { digest: IMAGE_DIGEST },
                    }
                  : testImageInspected(object.id, { digest: IMAGE_DIGEST })
              );
            } else if (
              object.kind === 'sandbox' &&
              object.want === 'run' &&
              !createFacts.has(object.id)
            ) {
              const spec = object.spec;
              const facts: Record<string, unknown> = {
                requestId: spec.createRequestId,
                ...stockCreateReceipt(
                  { ...(spec.createInput ?? {}), sandboxId: spec.sandboxId, storage: spec.storage },
                  host.host.physicalEpoch
                ).live,
              };
              createFacts.set(object.id, facts);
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
              await report({
                id: object.id,
                kind: 'sandbox',
                phase: 'running',
                attempt: 1,
                facts: { ...facts, bridgeOpen: true },
              });
              bindings = {
                integrationBindingRef: object.spec.sandboxIntegrationBindingRef,
                sandboxBindingRef: object.spec.sandboxBindingRef,
              };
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
                  ? Buffer.from(exportEventsJsonl, 'utf8')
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
                    throw new Error(`Export ${spec.relativePath} refused ${upload.status}.`);
                  result = {
                    requestId: object.id,
                    byteLength: bytes.byteLength,
                    sha256: upload.sha256,
                    state: 'exported',
                  };
                }
              }
              await report({
                id: object.id,
                kind: 'transfer',
                phase: 'succeeded',
                attempt: 1,
                result,
              });
            }
          }
          await drainHarness();
          if (
            !turn1Done &&
            attempts.requireSchedulerExecutionAttempt(coreDb, turn1AttemptId).phase === 'closed'
          ) {
            turn1Done = true;
          }
          if (!turn1Done && (await readDesiredFp()) !== lastTurn1DesiredFp) {
            turn1PumpDirty = true;
          }
        } while (turn1PumpDirty && !turn1Done);
        if (turn1Done) turn1Closed.resolve();
      } catch (error) {
        driverError = error;
        turn1Closed.reject(error);
      } finally {
        turn1PumpActive = false;
      }
    })();
  };

  const turn1AttemptId = testEntityId('attempt', `race-pred-${label}`);
  const turn1TurnId = testEntityId('tu', `race-pred-${label}`);
  const unsubCore = storage.value.v2!.subscribeCoreCommits(() => kickTurn1Pump(false));
  onHarnessActivity = () => {
    if (!turn1Done) kickTurn1Pump(true);
  };
  const realStartTurn = runtime.turnExecutor.startTurn.bind(runtime.turnExecutor);
  let turn1Execution: Promise<void> | undefined;
  runtime.turnExecutor.startTurn = ((...args: Parameters<typeof realStartTurn>) => {
    const p = realStartTurn(...args);
    if (args[1] === turn1TurnId) turn1Execution = p;
    return p;
  }) as typeof runtime.turnExecutor.startTurn;

  const entry1 = await createTestQueueEntry(coreDb, {
    backendId: 'nanohost',
    queueEntryId: `queue:race-pred-${label}`,
    requestId: testEntityId('tu', `race-pred-req-${label}`).slice(3),
    requestedAgentId: manifest.id,
    workspaceId,
    threadId: DEMO_THREAD_ID,
    turnId: turn1TurnId,
    text: `Predecessor turn ${label}`,
    triggerActor: { kind: 'user', id: userId },
  });
  await publishFactoryAdmission(store, entry1);
  const dispatch1 = await runSchedulerDispatchLoop({
    coreDb,
    store,
    turnExecutor: runtime.turnExecutor,
    executionBackend: (runtime.turnExecutor as WorkerGovernanceTurnExecutor).executionBackend!,
    ...configManager.current(),
    maxDispatches: 1,
    createAttemptId: () => turn1AttemptId,
    createLaunchId: () => testEntityId('launch', `race-pred-${label}`),
  });
  expect(dispatch1.startedTurns).toHaveLength(1);
  kickTurn1Pump(true);
  expect(turn1Execution).toBeDefined();
  await Promise.race([
    turn1Execution!,
    turn1Closed.promise.then(() => {
      if (driverError) throw driverError;
    }),
  ]);
  turn1Done = true;
  if (driverError) throw driverError;
  runtime.turnExecutor.startTurn = realStartTurn;
  onHarnessActivity = undefined;
  unsubCore();

  const creatorRun = (await readAdmittedBackendSession(coreDb, turn1AttemptId))!;
  const creator = readTestEvidence(coreDb, (sqlite) =>
    readNanoHostCreatorForSession({ sqlite }, creatorRun)
  )!;
  const incarnationId = nanoHostIncarnationIdFromBackendSessionId(creator.backendSessionId);
  const volume = readTestEvidence(coreDb, (sqlite) =>
    getWorkerStorageBindingForSandbox({ sqlite }, creatorRun)
  )!;
  expect(volume).toMatchObject({ state: 'attached' });
  const inspectRequestId = workerEnvironmentEffectRequestId(incarnationId, 'storage.inspect');

  const cleanup = async () => {
    onHarnessActivity = undefined;
    (rawStorage.value.owner as { harnessLifecycle: typeof origHarnessLifecycle }).harnessLifecycle =
      origHarnessLifecycle;
    await runtime.executionReconciler.stop();
    await host.disconnect().catch(() => undefined);
    await transport.close().catch(() => undefined);
    await shutdownControlStoreWorkerClient();
    closeTestCoreDb(coreDb);
  };

  return {
    coreDb,
    store,
    storage,
    userId,
    workspaceId,
    siblingWorkspaceId: siblingWorkspace.id,
    siblingThreadId: siblingThread.id,
    siblingManifest: manifest,
    configManager,
    nanoHostSessionDispatch,
    runtime,
    host,
    bindings: bindings!,
    setOnHarnessActivity(cb: (() => void) | undefined) {
      onHarnessActivity = cb;
    },
    creatorRun,
    creator,
    incarnationId,
    sandboxBindingRef: creatorRun.sandboxBindingRef,
    volume,
    inspectRequestId,
    targetId: nanohostConfig.identityId,
    cleanup,
  };
}

/** Drives one real sibling Turn through eviction and stops as soon as the sibling's own image.acquire is emitted. */
async function runSiblingEvictionOrder(
  order: 'forget-before-verify' | 'verify-before-forget' | 'early-exact-stop'
) {
  const isEarlyExactStop = order === 'early-exact-stop';
  const waiterParked = Promise.withResolvers<void>();
  const absentSnapshotEntered = Promise.withResolvers<void>();
  const releaseAbsentSnapshot = Promise.withResolvers<void>();
  let targetInspectId: string | undefined;
  let targetIncarnationId: string | undefined;
  let sawInspectRead = false;
  let retirementWaiterSubscribed = false;
  let peerReading = false;
  let heldAbsentRead = false;

  const v2Hooks: V2ObserverHooks | undefined =
    order === 'verify-before-forget'
      ? {
          onSubscribe() {
            if (sawInspectRead) {
              retirementWaiterSubscribed = true;
            }
          },
          onReadDesiredObject(objectKey) {
            if (!targetInspectId || objectKey !== targetInspectId) return;
            if (retirementWaiterSubscribed) {
              waiterParked.resolve();
            } else {
              sawInspectRead = true;
            }
          },
        }
      : isEarlyExactStop
        ? {
            // A1 snapshot gate: hold the first committed Absent snapshot returned to the
            // bridge caller (works on both base :10067 and post-fix closeSandboxBridge),
            // leaving Sync and peer reads unblocked.
            async onReadDesiredObject(objectKey, result) {
              if (
                heldAbsentRead ||
                peerReading ||
                !targetIncarnationId ||
                objectKey !== targetIncarnationId
              ) {
                return;
              }
              const observed = result as {
                state?: string;
                value?: { kind?: string; want?: string } | null;
              };
              if (
                observed?.state === 'value' &&
                observed.value?.kind === 'sandbox' &&
                observed.value?.want === 'absent'
              ) {
                heldAbsentRead = true;
                absentSnapshotEntered.resolve();
                await releaseAbsentSnapshot.promise;
              }
            },
          }
        : undefined;

  const f = await setupPredecessorFixture(order, v2Hooks);
  targetInspectId = f.inspectRequestId;
  targetIncarnationId = f.incarnationId;
  try {
    const exchange = f.nanoHostSessionDispatch.objectExchange!;
    const runStorageEntered = Promise.withResolvers<void>();
    const releaseRunStorage = Promise.withResolvers<void>();
    const siblingImageIssued = Promise.withResolvers<{ id: string; imageReference: string }>();

    const preExistingDesired = await exchange.readDesiredSet(f.targetId);
    const preExistingImageIds = new Set(
      preExistingDesired.records
        .filter((record) => record.kind === 'image')
        .map((record) => record.objectId)
    );

    // Order 1 gate: pause right before forwarding to the real objectExchange.runStorageObject.
    if (order === 'forget-before-verify') {
      const realRunStorage = exchange.runStorageObject.bind(exchange);
      exchange.runStorageObject = async (request) => {
        if (request.retirementInspection) {
          runStorageEntered.resolve();
          await releaseRunStorage.promise;
        }
        return realRunStorage(request);
      };
    }

    // Event-driven Host peer for sibling eviction: serves bridge.close and sandbox.delete (detached writer),
    // holds storage.inspect for explicit barrier ordering, and captures sibling image.acquire.
    let bridgeCloseServed = false;
    let sandboxDeleteServed = false;
    const evictionAnswered = new Set<string>();
    let evictionPumpActive = false;
    let evictionPumpDirty = false;
    let lastEvictionDesiredFp = '';
    let stopPump = false;
    let pumpError: unknown;
    const readEvictionDesiredFp = async () => {
      const desiredSet = await exchange.readDesiredSet(f.targetId);
      const sandboxRow = desiredSet.records.find((row) => row.objectId === f.incarnationId);
      const idleRegistered = sandboxRow?.settlementMeta?.idleDeleteReceiptRequired === true ? 1 : 0;
      return `${desiredSet.revision}:${desiredSet.records.length}:${idleRegistered}`;
    };
    const readDesiredForPeer = async (objectId: string) => {
      peerReading = true;
      try {
        return await exchange.readDesiredObject(f.targetId, objectId);
      } finally {
        peerReading = false;
      }
    };
    const hasIdleDeleteRegistered = async () => {
      const sandboxRow = await readDesiredForPeer(f.incarnationId);
      return sandboxRow?.settlementMeta?.idleDeleteReceiptRequired === true;
    };
    let harnessPollPending = false;
    const kickEvictionPump = (force = false) => {
      if (stopPump) return;
      harnessPollPending ||= force;
      if (evictionPumpActive) {
        evictionPumpDirty = true;
        return;
      }
      evictionPumpActive = true;
      void (async () => {
        try {
          do {
            evictionPumpDirty = false;
            if (stopPump) return;
            if (!harnessPollPending && (await readEvictionDesiredFp()) === lastEvictionDesiredFp)
              continue;
            harnessPollPending = false;
            lastEvictionDesiredFp = await readEvictionDesiredFp();
            await f.host.exchange();
            for (const object of [...f.host.desired]) {
              if (
                object.kind === 'transfer' &&
                object.want === 'run' &&
                object.spec.operation === 'collect' &&
                !evictionAnswered.has(object.id)
              ) {
                evictionAnswered.add(object.id);
                await f.host.exchange([
                  {
                    id: object.id,
                    kind: 'transfer',
                    phase: 'succeeded',
                    attempt: 1,
                    result: {
                      requestId: object.id,
                      outcome: 'no_new_head',
                      unstable: false,
                    },
                  },
                ]);
                continue;
              }
              if (
                object.kind === 'sandbox' &&
                object.id === f.incarnationId &&
                object.want === 'absent' &&
                !sandboxDeleteServed
              ) {
                if (!bridgeCloseServed) {
                  bridgeCloseServed = true;
                  await f.host.exchange([
                    {
                      id: f.incarnationId,
                      kind: 'sandbox',
                      phase: 'releasing',
                      attempt: 1,
                      step: 'bridge.close',
                      startedAtMs: 0,
                      deadlineMs: 0,
                    },
                  ]);
                }
                if (isEarlyExactStop) {
                  // Wait until the bridge caller has read the committed want='absent' snapshot
                  // and is held before resuming, then settle exact_stop while no idle-delete
                  // obligation is registered yet.
                  await absentSnapshotEntered.promise;
                  expect(await hasIdleDeleteRegistered()).toBe(false);
                } else if (!(await hasIdleDeleteRegistered())) {
                  continue;
                }
                sandboxDeleteServed = true;
                await f.host.exchange([
                  {
                    id: f.incarnationId,
                    kind: 'sandbox',
                    phase: 'absent',
                    proof: {
                      kind: 'exact_stop',
                      sandboxId: f.incarnationId,
                      incarnationId: f.incarnationId,
                      originPhysicalEpoch: f.creatorRun.originPhysicalEpoch,
                      observingPhysicalEpoch: f.creatorRun.originPhysicalEpoch,
                      writerObservation: {
                        state: 'detached',
                        storageRef: f.volume.storageRef,
                        scopeDigest: f.volume.scopeDigest,
                        attachmentGeneration: f.volume.attachmentGeneration,
                      },
                    },
                  },
                ]);
                if (isEarlyExactStop) {
                  const forgottenRow = await readDesiredForPeer(f.incarnationId);
                  expect(forgottenRow).toMatchObject({
                    want: 'forget',
                    lastStatus: expect.objectContaining({ phase: 'absent' }),
                  });
                  const attachedBeforeInspect = await readAdmittedNanoHostNamed(
                    f.coreDb,
                    'nanohost.storage-binding-by-ref',
                    { storageRef: f.volume.storageRef }
                  );
                  expect(attachedBeforeInspect).toMatchObject({
                    storageRef: f.volume.storageRef,
                    state: 'attached',
                    attachmentGeneration: f.volume.attachmentGeneration,
                  });
                  releaseAbsentSnapshot.resolve();
                }
                // Stop auto-exchanging once sandbox.delete is served so storage.inspect Syncs are strictly barrier-controlled.
                stopPump = true;
                return;
              }
            }
            if (!sandboxDeleteServed && !stopPump) {
              for (;;) {
                const reply = await f.host.harnessPoll(f.bindings, POLL_BODY);
                if (reply.status !== 200) break;
                const command = JSON.parse(reply.body) as TestHarnessCommand;
                if (command.operation === 'session.close') {
                  await f.host.settleHarness(f.bindings, command, {
                    childState: 'absent',
                    privateState: 'absent',
                    state: 'closed',
                  });
                }
              }
            }
            if (!stopPump && (await readEvictionDesiredFp()) !== lastEvictionDesiredFp) {
              evictionPumpDirty = true;
            }
          } while (evictionPumpDirty && !stopPump);
        } catch (error) {
          pumpError = error;
        } finally {
          evictionPumpActive = false;
        }
      })();
    };

    const unsubEviction = f.storage.value.v2!.subscribeCoreCommits(() => kickEvictionPump(false));
    f.setOnHarnessActivity(() => {
      if (!stopPump) kickEvictionPump(true);
    });
    const siblingAttemptId = testEntityId('attempt', `race-sib-${order}`);
    const siblingTurnId = testEntityId('tu', `race-sib-${order}`);
    const siblingEntry = await createTestQueueEntry(f.coreDb, {
      backendId: 'nanohost',
      queueEntryId: `queue:race-sib-${order}`,
      requestId: testEntityId('tu', `race-sib-req-${order}`).slice(3),
      requestedAgentId: f.siblingManifest.id,
      workspaceId: f.siblingWorkspaceId,
      threadId: f.siblingThreadId,
      turnId: siblingTurnId,
      text: `Sibling turn ${order}`,
      triggerActor: { kind: 'user', id: f.userId },
    });
    await publishFactoryAdmission(f.store, siblingEntry);

    const siblingDispatched = runSchedulerDispatchLoop({
      coreDb: f.coreDb,
      store: f.store,
      turnExecutor: f.runtime.turnExecutor,
      executionBackend: (f.runtime.turnExecutor as WorkerGovernanceTurnExecutor).executionBackend!,
      ...f.configManager.current(),
      maxDispatches: 1,
      createAttemptId: () => siblingAttemptId,
      createLaunchId: () => testEntityId('launch', `race-sib-${order}`),
    });
    const siblingDispatchOutcome = siblingDispatched.then(
      (result) => ({ kind: 'dispatched' as const, result }),
      (error) => ({ kind: 'rejected' as const, error })
    );
    kickEvictionPump(true);

    const serveRetirementInspection = async () => {
      // Sync 1: receive storage.inspect want=run.
      await f.host.exchange();
      const desiredInspect = f.host.desired.find(
        (obj) => obj.id === f.inspectRequestId && obj.kind === 'storage' && obj.want === 'run'
      );
      expect(desiredInspect).toBeDefined();
      // Sync 2: report valid detached storage inspection success -> Core settles :consume and transitions want -> forget.
      await f.host.exchange([
        {
          id: f.inspectRequestId,
          kind: 'storage',
          phase: 'succeeded',
          attempt: 1,
          result: stockReleasedWriterInspection(
            {
              kind: 'storage.inspect',
              requestId: f.inspectRequestId,
              input: {
                storageRef: f.volume.storageRef,
                attachmentGeneration: f.volume.attachmentGeneration,
              },
            },
            f.volume
          ),
        },
      ]);
    };

    const awaitBarrierOrEarlyExit = async (name: string, barrier: Promise<void>) => {
      const winner = await Promise.race([
        barrier.then(() => ({ kind: 'barrier' as const })),
        siblingDispatchOutcome.then((d) => ({ kind: 'early' as const, d })),
      ]);
      if (winner.kind === 'early') {
        throw new Error(
          `Sibling dispatch exited before ${name}: ${
            winner.d.kind === 'rejected' ? String(winner.d.error) : JSON.stringify(winner.d.result)
          }`,
          winner.d.kind === 'rejected' ? { cause: winner.d.error } : undefined
        );
      }
    };

    if (isEarlyExactStop) {
      const inspectAdmitted = Promise.withResolvers<void>();
      const checkInspectAdmitted = async () => {
        const row = await exchange.readDesiredObject(f.targetId, f.inspectRequestId);
        if (row?.kind === 'storage' && row.want === 'run') inspectAdmitted.resolve();
      };
      const unsubInspect = f.storage.value.v2!.subscribeCoreCommits(() => {
        void checkInspectAdmitted();
      });
      try {
        void checkInspectAdmitted();
        await awaitBarrierOrEarlyExit('storageInspectAdmitted', inspectAdmitted.promise);
      } finally {
        unsubInspect();
      }
      if (pumpError) throw pumpError;
      await serveRetirementInspection();
    } else if (order === 'forget-before-verify') {
      await awaitBarrierOrEarlyExit('runStorageEntered', runStorageEntered.promise);
      if (pumpError) throw pumpError;
      await serveRetirementInspection();
      const settledRow = await exchange.readDesiredObject(f.targetId, f.inspectRequestId);
      expect(settledRow).toMatchObject({
        want: 'forget',
        lastStatus: expect.objectContaining({ phase: 'succeeded' }),
      });
      const inspectRef = retirementInspectionRef(f.inspectRequestId);
      expect(
        await createExecutionStepJournalReader(f.coreDb, inspectRef.execution.owner).readInvocation(
          inspectRef
        )
      ).toMatchObject({ state: 'completed' });
      releaseRunStorage.resolve();
    } else {
      await awaitBarrierOrEarlyExit('waiterParked', waiterParked.promise);
      if (pumpError) throw pumpError;
      const beforeSyncRow = await exchange.readDesiredObject(f.targetId, f.inspectRequestId);
      expect(beforeSyncRow).toMatchObject({
        want: 'run',
        contactLevel: 0,
        lastStatus: null,
      });
      await serveRetirementInspection();
    }

    // Observe the sibling Turn's own image.acquire (or early eviction/dispatch failure) via core commits (zero sleeps).
    let siblingFailed = false;
    const siblingTerminal = Promise.withResolvers<string>();
    const checkSiblingProgress = async () => {
      const desiredSet = await exchange.readDesiredSet(f.targetId);
      const imageObj = desiredSet.objects.find(
        (obj) =>
          obj.kind === 'image' &&
          obj.want === 'run' &&
          obj.spec.operation === 'acquire' &&
          obj.spec.imageReference === IMAGE_DIGEST &&
          !preExistingImageIds.has(obj.id)
      );
      if (imageObj && imageObj.kind === 'image' && imageObj.spec.operation === 'acquire') {
        siblingImageIssued.resolve({
          id: imageObj.id,
          imageReference: imageObj.spec.imageReference,
        });
        return;
      }
      const attempt = attempts.requireSchedulerExecutionAttempt(f.coreDb, siblingAttemptId);
      if (attempt.phase === 'closed') {
        siblingFailed = true;
        siblingTerminal.resolve(`attempt closed (${attempt.terminalCause ?? 'unknown'})`);
      }
    };
    const unsubProgress = f.storage.value.v2!.subscribeCoreCommits(() => {
      void checkSiblingProgress();
    });
    try {
      void checkSiblingProgress();
      const outcome = await Promise.race([
        siblingImageIssued.promise.then((img) => ({ kind: 'issued' as const, img })),
        siblingTerminal.promise.then((detail) => ({ kind: 'failed' as const, detail })),
        siblingDispatchOutcome.then((d) =>
          d.kind === 'rejected'
            ? { kind: 'failed' as const, detail: String(d.error) }
            : d.result.startedTurns.length === 0
              ? {
                  kind: 'failed' as const,
                  detail: `dispatch returned 0 startedTurns (${JSON.stringify(d.result.terminalResult)})`,
                }
              : siblingImageIssued.promise.then((img) => ({ kind: 'issued' as const, img }))
        ),
      ]);
      expect(
        outcome,
        siblingFailed || outcome.kind === 'failed'
          ? `Sibling Turn failed before issuing image.acquire (eviction failed): ${outcome.kind === 'failed' ? outcome.detail : ''}`
          : undefined
      ).toEqual({
        kind: 'issued',
        img: {
          id: expect.any(String),
          imageReference: IMAGE_DIGEST,
        },
      });
      const issuedId = outcome.kind === 'issued' ? outcome.img.id : '';
      expect(preExistingImageIds.has(issuedId)).toBe(false);
      // Confirm Host exchange actually emits the sibling's own image.acquire to the peer.
      const hostSet = await f.host.exchange();
      expect(hostSet.objects).toContainEqual(
        expect.objectContaining({
          id: issuedId,
          kind: 'image',
          want: 'run',
          spec: { operation: 'acquire', imageReference: IMAGE_DIGEST },
        })
      );
      // Confirm predecessor Sandbox stopped and volume binding released to idle.
      const predecessorSandbox = await readAdmittedNanoHostNamed(
        f.coreDb,
        'nanohost.durable-sandbox',
        [f.creatorRun.packageSnapshotId, f.incarnationId]
      );
      expect(predecessorSandbox?.durableSandbox).toMatchObject({ lifecycleState: 'stopped' });
      const releasedVolume = await readAdmittedNanoHostNamed(
        f.coreDb,
        'nanohost.storage-binding-by-ref',
        { storageRef: f.volume.storageRef }
      );
      expect(releasedVolume).toMatchObject({
        storageRef: f.volume.storageRef,
        state: 'idle',
        attachmentGeneration: f.volume.attachmentGeneration,
      });
      // Terminate the sibling's image.acquire cleanly so no Turn remains active during fixture teardown.
      await f.host.exchange([
        {
          id: issuedId,
          kind: 'image',
          phase: 'failed',
          attempt: 1,
          cause: 'effect_failed',
          residue: 'none',
        },
      ]);
      await siblingDispatchOutcome;
    } finally {
      stopPump = true;
      f.setOnHarnessActivity(undefined);
      unsubProgress();
      unsubEviction();
    }
  } finally {
    releaseAbsentSnapshot.resolve();
    await f.cleanup();
  }
}

/** 15c (C2): empty writerObservation before idle-delete registration holds want=absent and attached binding until matching detachment and inspection complete release. */
async function runIdleEmptyWriterControl() {
  const absentSnapshotEntered = Promise.withResolvers<void>();
  const releaseAbsentSnapshot = Promise.withResolvers<void>();
  let targetIncarnationId: string | undefined;
  let peerReading = false;
  let heldAbsentRead = false;

  const f = await setupPredecessorFixture('15c-empty-writer', {
    // C2 snapshot gate: hold the first committed Absent snapshot returned to the bridge caller
    // until the empty exact_stop readback completes, guaranteeing pre-registration ordering.
    async onReadDesiredObject(objectKey, result) {
      if (
        heldAbsentRead ||
        peerReading ||
        !targetIncarnationId ||
        objectKey !== targetIncarnationId
      ) {
        return;
      }
      const observed = result as {
        state?: string;
        value?: { kind?: string; want?: string } | null;
      };
      if (
        observed?.state === 'value' &&
        observed.value?.kind === 'sandbox' &&
        observed.value?.want === 'absent'
      ) {
        heldAbsentRead = true;
        absentSnapshotEntered.resolve();
        await releaseAbsentSnapshot.promise;
      }
    },
  });
  targetIncarnationId = f.incarnationId;
  try {
    const exchange = f.nanoHostSessionDispatch.objectExchange!;
    const readDesiredForPeer = async (objectId: string) => {
      peerReading = true;
      try {
        return await exchange.readDesiredObject(f.targetId, objectId);
      } finally {
        peerReading = false;
      }
    };
    const backend = (f.runtime.turnExecutor as WorkerGovernanceTurnExecutor)
      .executionBackend as unknown as {
      durableBackendSessionIdentity(
        row: typeof f.creatorRun
      ): WorkerGovernanceBackendSessionIdentity;
    };
    const identity = backend.durableBackendSessionIdentity(f.creatorRun);

    const preExistingDesired = await exchange.readDesiredSet(f.targetId);
    const preExistingImageIds = new Set(
      preExistingDesired.records
        .filter((record) => record.kind === 'image')
        .map((record) => record.objectId)
    );

    const siblingAttemptId = testEntityId('attempt', 'race-sib-15c');
    const siblingEntry = await createTestQueueEntry(f.coreDb, {
      backendId: 'nanohost',
      queueEntryId: 'queue:race-sib-15c',
      requestId: testEntityId('tu', 'race-sib-req-15c').slice(3),
      requestedAgentId: f.siblingManifest.id,
      workspaceId: f.siblingWorkspaceId,
      threadId: f.siblingThreadId,
      turnId: testEntityId('tu', 'race-sib-15c'),
      text: 'Sibling turn 15c',
      triggerActor: { kind: 'user', id: f.userId },
    });
    await publishFactoryAdmission(f.store, siblingEntry);

    // Event-driven peer: serves session.close, workspace.collect, releasing bridge.close, and
    // immediately delivers an EMPTY writerObservation exact_stop BEFORE idle-delete registers.
    const emptyStopDelivered = Promise.withResolvers<void>();
    const answered = new Set<string>();
    let bridgeCloseServed = false;
    let pumpActive = false;
    let pumpDirty = false;
    let lastFp = '';
    let stopPump = false;
    let pumpError: unknown;
    const readFp = async () => {
      const set = await exchange.readDesiredSet(f.targetId);
      return `${set.revision}:${set.records.length}`;
    };
    let harnessPollPending = false;
    const kickPump = (force = false) => {
      if (stopPump) return;
      harnessPollPending ||= force;
      if (pumpActive) {
        pumpDirty = true;
        return;
      }
      pumpActive = true;
      void (async () => {
        try {
          do {
            pumpDirty = false;
            if (stopPump) return;
            if (!harnessPollPending && (await readFp()) === lastFp) continue;
            harnessPollPending = false;
            lastFp = await readFp();
            await f.host.exchange();
            for (const object of [...f.host.desired]) {
              if (
                object.kind === 'transfer' &&
                object.want === 'run' &&
                object.spec.operation === 'collect' &&
                !answered.has(object.id)
              ) {
                answered.add(object.id);
                await f.host.exchange([
                  {
                    id: object.id,
                    kind: 'transfer',
                    phase: 'succeeded',
                    attempt: 1,
                    result: { requestId: object.id, outcome: 'no_new_head', unstable: false },
                  },
                ]);
                continue;
              }
              if (
                object.kind === 'sandbox' &&
                object.id === f.incarnationId &&
                object.want === 'absent' &&
                !bridgeCloseServed
              ) {
                bridgeCloseServed = true;
                // Wait until the bridge caller is held on its committed want='absent' snapshot so it
                // cannot advance to sandbox.delete before the empty exact_stop commits and is read back.
                await absentSnapshotEntered.promise;
                const beforeEmpty = await readDesiredForPeer(f.incarnationId);
                expect(beforeEmpty).toMatchObject({
                  want: 'absent',
                  settlementMeta: expect.objectContaining({
                    stopMode: 'idle',
                    bridgeCloseObligationRegistered: true,
                    deleteObligationRegistered: true,
                  }),
                });
                expect(beforeEmpty?.settlementMeta?.idleDeleteReceiptRequired).not.toBe(true);
                await f.host.exchange([
                  {
                    id: f.incarnationId,
                    kind: 'sandbox',
                    phase: 'releasing',
                    attempt: 1,
                    step: 'bridge.close',
                    startedAtMs: 0,
                    deadlineMs: 0,
                  },
                ]);
                // Deliver exact_stop with EMPTY writerObservation strictly before idle-delete registration.
                await f.host.exchange([
                  {
                    id: f.incarnationId,
                    kind: 'sandbox',
                    phase: 'absent',
                    proof: {
                      kind: 'exact_stop',
                      sandboxId: f.incarnationId,
                      incarnationId: f.incarnationId,
                      originPhysicalEpoch: f.creatorRun.originPhysicalEpoch,
                      observingPhysicalEpoch: f.creatorRun.originPhysicalEpoch,
                      writerObservation: {},
                    },
                  },
                ]);
                const afterEmpty = await readDesiredForPeer(f.incarnationId);
                expect(afterEmpty).toMatchObject({
                  want: 'absent',
                  lastStatus: expect.objectContaining({ phase: 'absent' }),
                  settlementMeta: expect.objectContaining({
                    stopMode: 'idle',
                    deleteObligationRegistered: true,
                  }),
                });
                expect(afterEmpty?.settlementMeta?.idleDeleteReceiptRequired).not.toBe(true);
                expect(
                  await readAdmittedNanoHostNamed(f.coreDb, 'nanohost.storage-binding-by-ref', {
                    storageRef: f.volume.storageRef,
                  })
                ).toMatchObject({
                  storageRef: f.volume.storageRef,
                  state: 'attached',
                  attachmentGeneration: f.volume.attachmentGeneration,
                });
                releaseAbsentSnapshot.resolve();
                stopPump = true;
                emptyStopDelivered.resolve();
                return;
              }
            }
            if (!stopPump) {
              for (;;) {
                const reply = await f.host.harnessPoll(f.bindings, POLL_BODY);
                if (reply.status !== 200) break;
                const command = JSON.parse(reply.body) as TestHarnessCommand;
                if (command.operation === 'session.close') {
                  await f.host.settleHarness(f.bindings, command, {
                    childState: 'absent',
                    privateState: 'absent',
                    state: 'closed',
                  });
                }
              }
            }
            if (!stopPump && (await readFp()) !== lastFp) pumpDirty = true;
          } while (pumpDirty && !stopPump);
        } catch (error) {
          pumpError = error;
          emptyStopDelivered.reject(error);
        } finally {
          pumpActive = false;
        }
      })();
    };

    const unsubPump = f.storage.value.v2!.subscribeCoreCommits(() => kickPump(false));
    f.setOnHarnessActivity(() => {
      if (!stopPump) kickPump(true);
    });
    const siblingDispatch1 = runSchedulerDispatchLoop({
      coreDb: f.coreDb,
      store: f.store,
      turnExecutor: f.runtime.turnExecutor,
      executionBackend: (f.runtime.turnExecutor as WorkerGovernanceTurnExecutor).executionBackend!,
      ...f.configManager.current(),
      maxDispatches: 1,
      createAttemptId: () => siblingAttemptId,
      createLaunchId: () => testEntityId('launch', 'race-sib-15c-1'),
    });
    kickPump(true);
    try {
      await emptyStopDelivered.promise;
    } finally {
      stopPump = true;
      f.setOnHarnessActivity(undefined);
      unsubPump();
    }
    if (pumpError) throw pumpError;

    // C2: deleteObligationRegistered=true holds want='absent' (no early Forget) and volume stays attached.
    expect(await exchange.readDesiredObject(f.targetId, f.incarnationId)).toMatchObject({
      want: 'absent',
      settlementMeta: expect.objectContaining({
        stopMode: 'idle',
        deleteObligationRegistered: true,
      }),
    });
    expect(
      await readAdmittedNanoHostNamed(f.coreDb, 'nanohost.storage-binding-by-ref', {
        storageRef: f.volume.storageRef,
      })
    ).toMatchObject({
      storageRef: f.volume.storageRef,
      state: 'attached',
      attachmentGeneration: f.volume.attachmentGeneration,
    });

    // Wait for idle-delete registration + sibling dispatch #1 to settle without releasing the slot.
    const idleDeleteRegistered = Promise.withResolvers<void>();
    const checkIdleDelete = async () => {
      const row = await exchange.readDesiredObject(f.targetId, f.incarnationId);
      if (row?.settlementMeta?.idleDeleteReceiptRequired === true) idleDeleteRegistered.resolve();
    };
    const unsubIdle = f.storage.value.v2!.subscribeCoreCommits(() => {
      void checkIdleDelete();
    });
    try {
      void checkIdleDelete();
      await idleDeleteRegistered.promise;
    } finally {
      unsubIdle();
    }
    const dispatch1Outcome = await siblingDispatch1.then(
      (result) => ({ kind: 'dispatched' as const, result }),
      (error) => ({ kind: 'rejected' as const, error })
    );
    if (dispatch1Outcome.kind === 'dispatched') {
      expect(dispatch1Outcome.result.startedTurns).toHaveLength(0);
    } else {
      expect(dispatch1Outcome.error).toMatchObject({ status: 409, code: 'recovery_required' });
    }

    // Still no premature Forget, no binding release, and no storage.inspect under empty writerObservation.
    expect(await exchange.readDesiredObject(f.targetId, f.incarnationId)).toMatchObject({
      want: 'absent',
      settlementMeta: expect.objectContaining({
        stopMode: 'idle',
        deleteObligationRegistered: true,
        idleDeleteReceiptRequired: true,
      }),
    });
    expect(
      await readAdmittedNanoHostNamed(f.coreDb, 'nanohost.storage-binding-by-ref', {
        storageRef: f.volume.storageRef,
      })
    ).toMatchObject({
      storageRef: f.volume.storageRef,
      state: 'attached',
      attachmentGeneration: f.volume.attachmentGeneration,
    });
    expect(await exchange.readDesiredObject(f.targetId, f.inspectRequestId)).toBeNull();

    // Deliver matching detached writerObservation -> desired-object-decide.ts:2301-2306 completes the proof.
    await f.host.exchange([
      {
        id: f.incarnationId,
        kind: 'sandbox',
        phase: 'absent',
        proof: {
          kind: 'exact_stop',
          sandboxId: f.incarnationId,
          incarnationId: f.incarnationId,
          originPhysicalEpoch: f.creatorRun.originPhysicalEpoch,
          observingPhysicalEpoch: f.creatorRun.originPhysicalEpoch,
          writerObservation: {
            state: 'detached',
            storageRef: f.volume.storageRef,
            scopeDigest: f.volume.scopeDigest,
            attachmentGeneration: f.volume.attachmentGeneration,
          },
        },
      },
    ]);

    // Reconciler now admits storage.inspect, Host serves inspection, binding releases to idle, outbox pumps to Forget.
    const inspectAdmitted = Promise.withResolvers<void>();
    const checkInspect = async () => {
      const row = await exchange.readDesiredObject(f.targetId, f.inspectRequestId);
      if (row?.kind === 'storage' && row.want === 'run') inspectAdmitted.resolve();
    };
    const unsubInspect = f.storage.value.v2!.subscribeCoreCommits(() => {
      void checkInspect();
    });
    const reconciling = f.runtime.executionReconciler.reconcileIdleCleanup(identity);
    try {
      void checkInspect();
      await inspectAdmitted.promise;
    } finally {
      unsubInspect();
    }
    await f.host.exchange();
    await f.host.exchange([
      {
        id: f.inspectRequestId,
        kind: 'storage',
        phase: 'succeeded',
        attempt: 1,
        result: stockReleasedWriterInspection(
          {
            kind: 'storage.inspect',
            requestId: f.inspectRequestId,
            input: {
              storageRef: f.volume.storageRef,
              attachmentGeneration: f.volume.attachmentGeneration,
            },
          },
          f.volume
        ),
      },
    ]);
    await reconciling;

    expect(await exchange.readDesiredObject(f.targetId, f.incarnationId)).toMatchObject({
      want: 'forget',
    });
    expect(
      await readAdmittedNanoHostNamed(f.coreDb, 'nanohost.storage-binding-by-ref', {
        storageRef: f.volume.storageRef,
      })
    ).toMatchObject({
      storageRef: f.volume.storageRef,
      state: 'idle',
      attachmentGeneration: f.volume.attachmentGeneration,
    });
    const predecessorSandbox = await readAdmittedNanoHostNamed(
      f.coreDb,
      'nanohost.durable-sandbox',
      [f.creatorRun.packageSnapshotId, f.incarnationId]
    );
    expect(predecessorSandbox?.durableSandbox).toMatchObject({ lifecycleState: 'stopped' });

    // Confirm the released slot admits a sibling Turn and emits its own image.acquire.
    const siblingEntry2 = await createTestQueueEntry(f.coreDb, {
      backendId: 'nanohost',
      queueEntryId: 'queue:race-sib-15c-2',
      requestId: testEntityId('tu', 'race-sib-req-15c-2').slice(3),
      requestedAgentId: f.siblingManifest.id,
      workspaceId: f.siblingWorkspaceId,
      threadId: f.siblingThreadId,
      turnId: testEntityId('tu', 'race-sib-15c-2'),
      text: 'Sibling turn 15c after release',
      triggerActor: { kind: 'user', id: f.userId },
    });
    await publishFactoryAdmission(f.store, siblingEntry2);
    const siblingImageIssued = Promise.withResolvers<string>();
    const checkSiblingImg = async () => {
      const desiredSet = await exchange.readDesiredSet(f.targetId);
      const imageObj = desiredSet.objects.find(
        (obj) =>
          obj.kind === 'image' &&
          obj.want === 'run' &&
          obj.spec.operation === 'acquire' &&
          obj.spec.imageReference === IMAGE_DIGEST &&
          !preExistingImageIds.has(obj.id)
      );
      if (imageObj) siblingImageIssued.resolve(imageObj.id);
    };
    const unsubImg = f.storage.value.v2!.subscribeCoreCommits(() => {
      void checkSiblingImg();
    });
    const siblingDispatch2 = runSchedulerDispatchLoop({
      coreDb: f.coreDb,
      store: f.store,
      turnExecutor: f.runtime.turnExecutor,
      executionBackend: (f.runtime.turnExecutor as WorkerGovernanceTurnExecutor).executionBackend!,
      ...f.configManager.current(),
      maxDispatches: 1,
      createAttemptId: () => testEntityId('attempt', 'race-sib-15c-2'),
      createLaunchId: () => testEntityId('launch', 'race-sib-15c-2'),
    }).then(
      (result) => ({ kind: 'dispatched' as const, result }),
      (error) => ({ kind: 'rejected' as const, error })
    );
    try {
      void checkSiblingImg();
      const issuedId = await siblingImageIssued.promise;
      await f.host.exchange();
      await f.host.exchange([
        {
          id: issuedId,
          kind: 'image',
          phase: 'failed',
          attempt: 1,
          cause: 'effect_failed',
          residue: 'none',
        },
      ]);
      await siblingDispatch2;
    } finally {
      unsubImg();
    }
  } finally {
    releaseAbsentSnapshot.resolve();
    await f.cleanup();
  }
}

/** 15d (C1): tests both real delivery windows of idle sandbox.delete via the actual sibling eviction caller and reconciler. */
async function runIdleDeleteDeliveryWindowControl(window: 'window-a' | 'window-b') {
  const retainedReadEntered = Promise.withResolvers<void>();
  const releaseRetainedRead = Promise.withResolvers<void>();
  const stopSandboxEntered = Promise.withResolvers<void>();
  const releaseStopSandbox = Promise.withResolvers<void>();
  let armedRetainedGate = false;
  let heldRetainedRead = false;

  const f = await setupPredecessorFixture(
    `15d-${window}`,
    window === 'window-a'
      ? {
          async onReadSnapshot(query, result) {
            if (!armedRetainedGate || heldRetainedRead || query !== 'nanohost.core-idle-retained') {
              return;
            }
            const observed = result as { state?: string; value?: unknown };
            if (observed?.state === 'ready' && observed.value === null) {
              heldRetainedRead = true;
              retainedReadEntered.resolve();
              await releaseRetainedRead.promise;
            }
          },
        }
      : undefined
  );
  try {
    const exchange = f.nanoHostSessionDispatch.objectExchange!;
    const owner = f.storage.value.owner;
    const backend = (f.runtime.turnExecutor as WorkerGovernanceTurnExecutor)
      .executionBackend as unknown as {
      durableBackendSessionIdentity(
        row: typeof f.creatorRun
      ): WorkerGovernanceBackendSessionIdentity;
    };
    const identity = backend.durableBackendSessionIdentity(f.creatorRun);
    const originalDelete = createNanoHostEffectRequest(
      f.creator,
      f.creatorRun.attemptId,
      'sandbox.delete',
      { attemptId: f.creatorRun.attemptId, sandboxId: f.incarnationId }
    );
    const preExistingDesired = await exchange.readDesiredSet(f.targetId);
    const preExistingImageIds = new Set(
      preExistingDesired.records
        .filter((record) => record.kind === 'image')
        .map((record) => record.objectId)
    );

    // Instrument stopSandboxObject and executionReconciler.runOnce before sibling eviction starts.
    let stopSandboxCalls = 0;
    let stopSandboxResult: Record<string, unknown> | undefined;
    const stopSandboxDone = Promise.withResolvers<void>();
    const realStopSandbox = exchange.stopSandboxObject.bind(exchange);
    exchange.stopSandboxObject = async (request) => {
      stopSandboxCalls += 1;
      if (window === 'window-b' && request.incarnationId === f.incarnationId) {
        expect(request.alreadyWithdrawn).toBe(true);
        expect(request.idleDeleteReceiptRequired).toBe(true);
        stopSandboxEntered.resolve();
        await releaseStopSandbox.promise;
      }
      const value = await realStopSandbox(request);
      if (request.incarnationId === f.incarnationId) {
        stopSandboxResult = value;
        stopSandboxDone.resolve();
      }
      return value;
    };

    const runOnceErrors: unknown[] = [];
    const realRunOnce = f.runtime.executionReconciler.runOnce.bind(f.runtime.executionReconciler);
    f.runtime.executionReconciler.runOnce = () => {
      const promise = realRunOnce();
      void promise.catch((error) => {
        runOnceErrors.push(error);
      });
      return promise;
    };

    // Event-driven eviction peer: serves session.close, workspace.collect, and releasing bridge.close,
    // then stops so our window gate drives exact_stop + retirement + pump deterministically.
    const answered = new Set<string>();
    let bridgeCloseServed = false;
    let pumpActive = false;
    let pumpDirty = false;
    let lastFp = '';
    let stopPump = false;
    let pumpError: unknown;
    const readFp = async () => {
      const set = await exchange.readDesiredSet(f.targetId);
      return `${set.revision}:${set.records.length}`;
    };
    // Harness activity need not change the desired set. Keep its poll pending across awaits.
    let harnessPollPending = false;
    const kickPump = (force = false) => {
      if (stopPump) return;
      harnessPollPending ||= force;
      if (pumpActive) {
        pumpDirty = true;
        return;
      }
      pumpActive = true;
      void (async () => {
        try {
          do {
            pumpDirty = false;
            if (stopPump) return;
            if (!harnessPollPending && (await readFp()) === lastFp) continue;
            harnessPollPending = false;
            lastFp = await readFp();
            await f.host.exchange();
            for (const object of [...f.host.desired]) {
              if (
                object.kind === 'transfer' &&
                object.want === 'run' &&
                object.spec.operation === 'collect' &&
                !answered.has(object.id)
              ) {
                answered.add(object.id);
                await f.host.exchange([
                  {
                    id: object.id,
                    kind: 'transfer',
                    phase: 'succeeded',
                    attempt: 1,
                    result: { requestId: object.id, outcome: 'no_new_head', unstable: false },
                  },
                ]);
                continue;
              }
              if (
                object.kind === 'sandbox' &&
                object.id === f.incarnationId &&
                object.want === 'absent' &&
                !bridgeCloseServed
              ) {
                bridgeCloseServed = true;
                if (window === 'window-a') armedRetainedGate = true;
                await f.host.exchange([
                  {
                    id: f.incarnationId,
                    kind: 'sandbox',
                    phase: 'releasing',
                    attempt: 1,
                    step: 'bridge.close',
                    startedAtMs: 0,
                    deadlineMs: 0,
                  },
                ]);
                stopPump = true;
                return;
              }
            }
            if (!stopPump) {
              for (;;) {
                const reply = await f.host.harnessPoll(f.bindings, POLL_BODY);
                if (reply.status !== 200) break;
                const command = JSON.parse(reply.body) as TestHarnessCommand;
                if (command.operation === 'session.close') {
                  await f.host.settleHarness(f.bindings, command, {
                    childState: 'absent',
                    privateState: 'absent',
                    state: 'closed',
                  });
                }
              }
            }
            if (!stopPump && (await readFp()) !== lastFp) pumpDirty = true;
          } while (pumpDirty && !stopPump);
        } catch (error) {
          pumpError = error;
        } finally {
          pumpActive = false;
        }
      })();
    };

    const siblingAttemptId = testEntityId('attempt', `race-sib-15d-${window}`);
    const siblingEntry = await createTestQueueEntry(f.coreDb, {
      backendId: 'nanohost',
      queueEntryId: `queue:race-sib-15d-${window}`,
      requestId: testEntityId('tu', `race-sib-req-15d-${window}`).slice(3),
      requestedAgentId: f.siblingManifest.id,
      workspaceId: f.siblingWorkspaceId,
      threadId: f.siblingThreadId,
      turnId: testEntityId('tu', `race-sib-15d-${window}`),
      text: `Sibling turn 15d ${window}`,
      triggerActor: { kind: 'user', id: f.userId },
    });
    await publishFactoryAdmission(f.store, siblingEntry);

    const unsubPump = f.storage.value.v2!.subscribeCoreCommits(() => kickPump(false));
    f.setOnHarnessActivity(() => {
      if (!stopPump) kickPump(true);
    });
    const siblingDispatchOutcome = runSchedulerDispatchLoop({
      coreDb: f.coreDb,
      store: f.store,
      turnExecutor: f.runtime.turnExecutor,
      executionBackend: (f.runtime.turnExecutor as WorkerGovernanceTurnExecutor).executionBackend!,
      ...f.configManager.current(),
      maxDispatches: 1,
      createAttemptId: () => siblingAttemptId,
      createLaunchId: () => testEntityId('launch', `race-sib-15d-${window}`),
    }).then(
      (result) => ({ kind: 'dispatched' as const, result }),
      (error) => ({ kind: 'rejected' as const, error })
    );
    kickPump(true);

    const completeDeleteAndPumpToForget = async () => {
      const workspaceCleanupReceipts = (
        await readAdmittedNanoHostNamed(f.coreDb, 'nanohost.core-capture-release', [
          f.sandboxBindingRef,
        ])
      ).receipts;
      expect(workspaceCleanupReceipts).toHaveLength(1);
      await f.host.exchange([
        {
          id: f.incarnationId,
          kind: 'sandbox',
          phase: 'absent',
          proof: {
            kind: 'exact_stop',
            sandboxId: f.incarnationId,
            incarnationId: f.incarnationId,
            originPhysicalEpoch: f.creatorRun.originPhysicalEpoch,
            observingPhysicalEpoch: f.creatorRun.originPhysicalEpoch,
            writerObservation: {
              state: 'detached',
              storageRef: f.volume.storageRef,
              scopeDigest: f.volume.scopeDigest,
              attachmentGeneration: f.volume.attachmentGeneration,
            },
          },
        },
      ]);
      const idleCandidates = await readAdmittedNanoHostNamed(
        f.coreDb,
        'nanohost.core-idle-candidates',
        [null]
      );
      const idleCandidate = idleCandidates.candidates.find(
        (entry) => entry.ref.execution.executionId === `idle-cleanup:${originalDelete.requestId}`
      )!;
      const idleOwner = await readAdmittedNanoHostNamed(f.coreDb, 'nanohost.core-idle-owner', [
        f.creatorRun.packageSnapshotId,
        idleCandidate,
      ]);
      const deleteReadback = idleOwner.release!;
      const inspection = (await owner.admitRetirementInspection({
        workspaceId: f.workspaceId,
        incarnationId: f.incarnationId,
        targetId: f.creatorRun.runtimeTargetId,
        originPhysicalEpoch: f.creatorRun.originPhysicalEpoch,
        timestamp: new Date().toISOString(),
      }))!;
      await f.host.exchange();
      await f.host.exchange([
        {
          id: inspection.requestId,
          kind: 'storage',
          phase: 'succeeded',
          attempt: 1,
          result: stockReleasedWriterInspection(
            {
              kind: 'storage.inspect',
              requestId: inspection.requestId,
              input: {
                storageRef: f.volume.storageRef,
                attachmentGeneration: f.volume.attachmentGeneration,
              },
            },
            f.volume
          ),
        },
      ]);
      await expect(
        owner.harnessLifecycle({
          kind: 'sandbox.remove-by-binding',
          sandboxBindingRef: f.sandboxBindingRef,
          proof: {
            hostDeleteReceipt: deleteReadback.result,
            workspaceCleanupReceipts,
            storageInspectionRequestId: inspection.requestId,
          },
        })
      ).resolves.toBe('released');
      await getControlStoreWorkerClient().pumpNativeHandoffOutbox({
        databaseKey: f.storage.value.v2!.coreOpening.databaseKey,
        targetId: f.targetId,
        objectId: f.incarnationId,
        handoffKind: 'sandbox-runtime',
      });
      expect(await exchange.readDesiredObject(f.targetId, f.incarnationId)).toMatchObject({
        want: 'forget',
        settlementMeta: expect.objectContaining({
          stopMode: 'idle',
          idleDeleteReceiptRequired: true,
        }),
      });
      const deleteStep = await createExecutionStepJournalReader(f.coreDb, {
        kind: 'server',
      }).readInvocation({
        execution: {
          owner: { kind: 'server' },
          executionId: `idle-cleanup:${originalDelete.requestId}`,
        },
        stepId: `effect:${originalDelete.requestId}`,
      });
      expect(deleteStep).toMatchObject({ state: 'completed' });
    };

    const siblingImageIssued = Promise.withResolvers<string>();
    const checkSiblingImg = async () => {
      const desiredSet = await exchange.readDesiredSet(f.targetId);
      const imageObj = desiredSet.objects.find(
        (obj) =>
          obj.kind === 'image' &&
          obj.want === 'run' &&
          obj.spec.operation === 'acquire' &&
          obj.spec.imageReference === IMAGE_DIGEST &&
          !preExistingImageIds.has(obj.id)
      );
      if (imageObj) siblingImageIssued.resolve(imageObj.id);
    };
    const unsubImg = f.storage.value.v2!.subscribeCoreCommits(() => {
      void checkSiblingImg();
    });

    try {
      if (window === 'window-a') {
        // Wait until turn-executor-factory.ts:9723 returned null from nanohost.core-idle-retained.
        await retainedReadEntered.promise;
        if (pumpError) throw pumpError;
        await completeDeleteAndPumpToForget();
        releaseRetainedRead.resolve();

        // Reconciler catches :9887-9900 allowance error and recognizes the durable disposition
        // (execution-reconciler.ts:240-253), letting the sibling Turn immediately issue image.acquire.
        void checkSiblingImg();
        const issuedId = await siblingImageIssued.promise;
        expect(stopSandboxCalls).toBe(0);
        expect(
          runOnceErrors.some(
            (err) =>
              err instanceof AggregateError &&
              err.errors.some(
                (inner) =>
                  inner instanceof Error &&
                  inner.message ===
                    'NanoHost fixed-effect original native allowance is unavailable.'
              )
          )
        ).toBe(true);
        expect(await f.runtime.executionReconciler.inspectIdleCleanup(identity)).not.toBeNull();
        await f.host.exchange();
        await f.host.exchange([
          {
            id: issuedId,
            kind: 'image',
            phase: 'failed',
            attempt: 1,
            cause: 'effect_failed',
            residue: 'none',
          },
        ]);
        await siblingDispatchOutcome;
      } else {
        // Wait until :9887-9900 passed and stopSandboxObject({ alreadyWithdrawn: true, idleDeleteReceiptRequired: true }) entered.
        await stopSandboxEntered.promise;
        if (pumpError) throw pumpError;
        await completeDeleteAndPumpToForget();
        releaseStopSandbox.resolve();

        await stopSandboxDone.promise;
        expect(stopSandboxCalls).toBe(1);
        expect(stopSandboxResult).toMatchObject({
          state: 'deleted',
          proofKind: 'exact',
          sandboxId: f.incarnationId,
          incarnationId: f.incarnationId,
        });
        expect(runOnceErrors).toHaveLength(0);
        void checkSiblingImg();
        const issuedId = await siblingImageIssued.promise;
        await f.host.exchange();
        await f.host.exchange([
          {
            id: issuedId,
            kind: 'image',
            phase: 'failed',
            attempt: 1,
            cause: 'effect_failed',
            residue: 'none',
          },
        ]);
        await siblingDispatchOutcome;
      }
    } finally {
      stopPump = true;
      f.setOnHarnessActivity(undefined);
      unsubImg();
      unsubPump();
    }

    const predecessorSandbox = await readAdmittedNanoHostNamed(
      f.coreDb,
      'nanohost.durable-sandbox',
      [f.creatorRun.packageSnapshotId, f.incarnationId]
    );
    expect(predecessorSandbox?.durableSandbox).toMatchObject({ lifecycleState: 'stopped' });
    expect(
      await readAdmittedNanoHostNamed(f.coreDb, 'nanohost.storage-binding-by-ref', {
        storageRef: f.volume.storageRef,
      })
    ).toMatchObject({
      storageRef: f.volume.storageRef,
      state: 'idle',
      attachmentGeneration: f.volume.attachmentGeneration,
    });
  } finally {
    releaseRetainedRead.resolve();
    releaseStopSandbox.resolve();
    await f.cleanup();
  }
}

/** Seeds a detached-writer retirement inspection ready for direct exchange-level owner controls (zero sleeps). */
async function setupExchangeRetirementControl(label: string, v2Hooks?: V2ObserverHooks) {
  const f = await setupPredecessorFixture(`ctrl-${label}`, v2Hooks);
  await f.runtime.executionReconciler.stop();

  const workspaceCleanupReceipts = (
    await readAdmittedNanoHostNamed(f.coreDb, 'nanohost.core-capture-release', [
      f.sandboxBindingRef,
    ])
  ).receipts;
  expect(workspaceCleanupReceipts).toHaveLength(1);

  const backend = (f.runtime.turnExecutor as WorkerGovernanceTurnExecutor)
    .executionBackend as unknown as {
    durableBackendSessionIdentity(row: typeof f.creatorRun): WorkerGovernanceBackendSessionIdentity;
    effect(
      identity: WorkerGovernanceBackendSessionIdentity,
      attemptId: string,
      kind: 'sandbox.delete',
      input: Record<string, unknown>,
      epoch: string
    ): Promise<unknown>;
  };
  const identity = backend.durableBackendSessionIdentity(f.creatorRun);
  const subject = {
    attemptId: f.creatorRun.attemptId,
    sandboxId: f.incarnationId,
  };
  const originalDelete = createNanoHostEffectRequest(
    f.creator,
    f.creatorRun.attemptId,
    'sandbox.delete',
    subject
  );
  const owner = f.storage.value.owner;
  await owner.harnessLifecycle({
    kind: 'sandbox.fence',
    sandboxBindingRef: f.sandboxBindingRef,
    timestamp: new Date().toISOString(),
  });

  // Drive sandbox.delete with detached writer observation deterministically via commit subscription.
  const deleteAbsentReady = Promise.withResolvers<void>();
  const unsubDelete = f.storage.value.v2!.subscribeCoreCommits(() => {
    void (async () => {
      const row = await f.nanoHostSessionDispatch.objectExchange!.readDesiredObject(
        f.targetId,
        f.incarnationId
      );
      if (row?.want === 'absent') deleteAbsentReady.resolve();
    })();
  });
  const deleting = backend.effect(
    identity,
    f.creatorRun.attemptId,
    'sandbox.delete',
    subject,
    f.creatorRun.originPhysicalEpoch
  );
  try {
    await deleteAbsentReady.promise;
  } finally {
    unsubDelete();
  }
  await f.host.exchange();
  await f.host.exchange([
    {
      id: f.incarnationId,
      kind: 'sandbox',
      phase: 'absent',
      proof: {
        kind: 'exact_stop',
        sandboxId: f.incarnationId,
        incarnationId: f.incarnationId,
        originPhysicalEpoch: f.creatorRun.originPhysicalEpoch,
        observingPhysicalEpoch: f.creatorRun.originPhysicalEpoch,
        writerObservation: {
          state: 'detached',
          storageRef: f.volume.storageRef,
          scopeDigest: f.volume.scopeDigest,
          attachmentGeneration: f.volume.attachmentGeneration,
        },
      },
    },
  ]);
  await deleting;

  const idleCandidates = await readAdmittedNanoHostNamed(
    f.coreDb,
    'nanohost.core-idle-candidates',
    [null]
  );
  const idleCandidate = idleCandidates.candidates.find(
    (entry) => entry.ref.execution.executionId === `idle-cleanup:${originalDelete.requestId}`
  )!;
  const idleOwner = await readAdmittedNanoHostNamed(f.coreDb, 'nanohost.core-idle-owner', [
    f.creatorRun.packageSnapshotId,
    idleCandidate,
  ]);
  const deleteReadback = idleOwner.release!;

  const inspection = (await owner.admitRetirementInspection({
    workspaceId: f.workspaceId,
    incarnationId: f.incarnationId,
    targetId: f.creatorRun.runtimeTargetId,
    originPhysicalEpoch: f.creatorRun.originPhysicalEpoch,
    timestamp: new Date().toISOString(),
  }))!;
  expect(inspection).toBeTruthy();

  const spec = {
    operation: 'inspect' as const,
    storageRef: inspection.storageRef,
    attachmentGeneration: inspection.attachmentGeneration,
  };
  const validResult = stockReleasedWriterInspection(
    {
      kind: 'storage.inspect',
      requestId: inspection.requestId,
      input: {
        storageRef: f.volume.storageRef,
        attachmentGeneration: f.volume.attachmentGeneration,
      },
    },
    f.volume
  );

  const attemptRelease = () =>
    owner.harnessLifecycle({
      kind: 'sandbox.remove-by-binding',
      sandboxBindingRef: f.sandboxBindingRef,
      proof: {
        hostDeleteReceipt: deleteReadback.result,
        workspaceCleanupReceipts,
        storageInspectionRequestId: inspection.requestId,
      },
    });

  return {
    ...f,
    owner,
    exchange: f.nanoHostSessionDispatch.objectExchange!,
    inspection,
    spec,
    validResult,
    attemptRelease,
  };
}

describe('retirement inspection single-admission race', () => {
  it('Order 1 (Forget before verify): completes eviction and issues sibling image.acquire', async () => {
    await runSiblingEvictionOrder('forget-before-verify');
  }, 60_000);

  it('Order 2 (verify before Forget): wakes waiter, completes eviction, and issues sibling image.acquire', async () => {
    await runSiblingEvictionOrder('verify-before-forget');
  }, 60_000);

  it('Early exact_stop before idle-delete registration: Core still dispatches storage.inspect and issues sibling image.acquire', async () => {
    await runSiblingEvictionOrder('early-exact-stop');
  }, 60_000);

  it('15c empty writerObservation holds want=absent and attached binding until matching detachment and inspection', async () => {
    await runIdleEmptyWriterControl();
  }, 60_000);

  it('15d Window A (settled after null retained read, before :9781): intent guard throws before stopSandboxObject and reconciler recognizes disposition', async () => {
    await runIdleDeleteDeliveryWindowControl('window-a');
  }, 60_000);

  it('15d Window B (settled after :9887-9900 allowance check, want=forget): alreadyWithdrawn stopSandboxObject resolves cleanly', async () => {
    await runIdleDeleteDeliveryWindowControl('window-b');
  }, 60_000);

  it('A1 exposed withdrawal (queued then never_started): exits immediately with 503 without releasing storage', async () => {
    const f = await setupExchangeRetirementControl('a1-exposed-withdraw');
    try {
      // Sync 1: expose Run (contactLevel 0 -> 1).
      const sync1 = await f.host.exchange();
      expect(sync1.objects).toContainEqual(
        expect.objectContaining({ id: f.inspection.requestId, kind: 'storage', want: 'run' })
      );
      // Sync 2: Host reports queued (contactLevel -> 2).
      await f.host.exchange([
        { id: f.inspection.requestId, kind: 'storage', phase: 'queued', waitsFor: [] },
      ]);
      // Withdraw to Absent while retirement duty is open.
      await f.exchange.withdrawStorageObject(f.inspection.requestId, f.targetId);
      // Sync 3 (C2): carry queued status and receive want=absent (stamps absentSentRevision).
      const sync3 = await f.host.exchange([
        { id: f.inspection.requestId, kind: 'storage', phase: 'queued', waitsFor: [] },
      ]);
      expect(sync3.objects).toContainEqual(
        expect.objectContaining({ id: f.inspection.requestId, kind: 'storage', want: 'absent' })
      );
      // Sync 4 (C2): Host reports never_started with Sync 3's revision applied -> refused as non-proof while duty stays open.
      await f.host.exchange([
        {
          id: f.inspection.requestId,
          kind: 'storage',
          phase: 'absent',
          proof: { kind: 'never_started' },
        },
      ]);
      const durable = await f.exchange.readDesiredObject(f.targetId, f.inspection.requestId);
      expect(durable).toMatchObject({
        want: 'absent',
        lastStatus: expect.objectContaining({ phase: 'queued' }),
      });

      // Caller supplies neither signal nor deadline: must exit immediately with 503 nanohost_object_unknown.
      await expect(
        f.exchange.runStorageObject({
          operation: 'storage.inspect',
          objectId: f.inspection.requestId,
          retirementInspection: f.inspection,
          spec: f.spec,
        })
      ).rejects.toMatchObject({ status: 503, code: 'nanohost_object_unknown' });

      const inspectRef = retirementInspectionRef(f.inspection.requestId);
      expect(
        await createExecutionStepJournalReader(f.coreDb, inspectRef.execution.owner).readInvocation(
          inspectRef
        )
      ).toMatchObject({ state: 'intent' });
      await expect(f.attemptRelease()).resolves.toBe('incomplete');
    } finally {
      await f.cleanup();
    }
  }, 60_000);

  it('A1 parked waiter exposed withdrawal: wakes and exits with 503 without releasing storage', async () => {
    const waiterParked = Promise.withResolvers<void>();
    let watchKey: string | undefined;
    let subscribed = false;
    const f = await setupExchangeRetirementControl('a1-parked-withdraw', {
      onSubscribe() {
        if (watchKey) subscribed = true;
      },
      onReadDesiredObject(objectKey) {
        if (subscribed && objectKey === watchKey) waiterParked.resolve();
      },
    });
    try {
      watchKey = f.inspection.requestId;
      const running = f.exchange.runStorageObject({
        operation: 'storage.inspect',
        objectId: f.inspection.requestId,
        retirementInspection: f.inspection,
        spec: f.spec,
      });
      await waiterParked.promise;
      await f.host.exchange();
      await f.exchange.withdrawStorageObject(f.inspection.requestId, f.targetId);
      await expect(running).rejects.toMatchObject({ status: 503, code: 'nanohost_object_unknown' });
      await expect(f.attemptRelease()).resolves.toBe('incomplete');
    } finally {
      await f.cleanup();
    }
  }, 60_000);

  it('C1 row 10c: valid success after exposed withdrawal keeps want=absent and returns terminal result', async () => {
    const f = await setupExchangeRetirementControl('c1-success-after-withdraw');
    try {
      await f.host.exchange();
      await f.exchange.withdrawStorageObject(f.inspection.requestId, f.targetId);
      await f.host.exchange([
        {
          id: f.inspection.requestId,
          kind: 'storage',
          phase: 'succeeded',
          attempt: 1,
          result: f.validResult,
        },
      ]);
      const durable = await f.exchange.readDesiredObject(f.targetId, f.inspection.requestId);
      expect(durable).toMatchObject({
        want: 'absent',
        lastStatus: expect.objectContaining({ phase: 'succeeded' }),
      });

      const observed = await f.exchange.runStorageObject({
        operation: 'storage.inspect',
        objectId: f.inspection.requestId,
        retirementInspection: f.inspection,
        spec: f.spec,
      });
      expect(observed).toMatchObject({ storageRef: f.volume.storageRef, state: 'available' });
      await expect(f.attemptRelease()).resolves.toBe('released');
    } finally {
      await f.cleanup();
    }
  }, 60_000);

  it('tombstone (forgottenAt != null) before verify succeeds and monotonic Forget refusal stays intact', async () => {
    const f = await setupExchangeRetirementControl('tombstone-and-forget');
    try {
      await f.host.exchange();
      await f.host.exchange([
        {
          id: f.inspection.requestId,
          kind: 'storage',
          phase: 'succeeded',
          attempt: 1,
          result: f.validResult,
        },
      ]);
      // Sync 3: Host omits forgotten object -> sets forgottenAt.
      await f.host.exchange();
      const tombstoned = await f.exchange.readDesiredObject(f.targetId, f.inspection.requestId);
      expect(tombstoned).toMatchObject({
        want: 'forget',
        forgottenAt: expect.any(String),
      });

      // runStorageObject observes committed terminal success without upserting Run again.
      const observed = await f.exchange.runStorageObject({
        operation: 'storage.inspect',
        objectId: f.inspection.requestId,
        retirementInspection: f.inspection,
        spec: f.spec,
      });
      expect(observed).toMatchObject({ storageRef: f.volume.storageRef, state: 'available' });

      // Direct upsert back to Run is still refused by desired-object-decide.ts.
      await expect(
        f.exchange.upsertDesiredObject(
          f.targetId,
          { id: f.inspection.requestId, kind: 'storage', want: 'run', spec: f.spec },
          { retirementInspection: true }
        )
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof NanoHostObjectExchangeError &&
          err.status === 409 &&
          err.code === 'nanohost_object_spec_conflict'
      );
    } finally {
      await f.cleanup();
    }
  }, 60_000);

  it('mark-0 cancellation exits immediately with 409 nanohost_object_absent (before verify and during wait)', async () => {
    const f1 = await setupExchangeRetirementControl('mark0-before-verify');
    try {
      await f1.exchange.withdrawStorageObject(f1.inspection.requestId, f1.targetId);
      expect(
        await f1.exchange.readDesiredObject(f1.targetId, f1.inspection.requestId)
      ).toMatchObject({
        want: 'forget',
        contactLevel: 0,
        settledAt: expect.any(String),
        lastStatus: null,
      });
      await expect(
        f1.exchange.runStorageObject({
          operation: 'storage.inspect',
          objectId: f1.inspection.requestId,
          retirementInspection: f1.inspection,
          spec: f1.spec,
        })
      ).rejects.toMatchObject({ status: 409, code: 'nanohost_object_absent' });
    } finally {
      await f1.cleanup();
    }

    const waiterParked = Promise.withResolvers<void>();
    let watchKey: string | undefined;
    let subscribed = false;
    const f2 = await setupExchangeRetirementControl('mark0-during-wait', {
      onSubscribe() {
        if (watchKey) subscribed = true;
      },
      onReadDesiredObject(objectKey) {
        if (subscribed && objectKey === watchKey) waiterParked.resolve();
      },
    });
    try {
      watchKey = f2.inspection.requestId;
      const running = f2.exchange.runStorageObject({
        operation: 'storage.inspect',
        objectId: f2.inspection.requestId,
        retirementInspection: f2.inspection,
        spec: f2.spec,
      });
      await waiterParked.promise;
      await f2.exchange.withdrawStorageObject(f2.inspection.requestId, f2.targetId);
      await expect(running).rejects.toMatchObject({ status: 409, code: 'nanohost_object_absent' });
    } finally {
      await f2.cleanup();
    }
  }, 60_000);

  it('Host failed and unknown before verify surface domain outcomes (not 409 regression) and fail closed on unadmitted inspection', async () => {
    const fFailed = await setupExchangeRetirementControl('failed-before-verify');
    try {
      await fFailed.host.exchange();
      await fFailed.host.exchange([
        {
          id: fFailed.inspection.requestId,
          kind: 'storage',
          phase: 'failed',
          attempt: 1,
          cause: 'inspect_failed',
          residue: 'none',
        },
      ]);
      await expect(
        fFailed.exchange.runStorageObject({
          operation: 'storage.inspect',
          objectId: fFailed.inspection.requestId,
          retirementInspection: fFailed.inspection,
          spec: fFailed.spec,
        })
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof NanoHostObjectExchangeError &&
          err.status === 500 &&
          err.code === 'effect_failed'
      );

      // Fail-closed on unadmitted retirement inspection: rejects and writes zero rows.
      const fakeId = 'f'.repeat(64);
      await expect(
        fFailed.exchange.runStorageObject({
          operation: 'storage.inspect',
          objectId: fakeId,
          retirementInspection: { ...fFailed.inspection, requestId: fakeId },
          spec: fFailed.spec,
        })
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof NanoHostEffectNotEnqueuedError &&
          err.operation === 'storage.inspect' &&
          err.requestId === fakeId
      );
      expect(await fFailed.exchange.readDesiredObject(fFailed.targetId, fakeId)).toBeNull();
    } finally {
      await fFailed.cleanup();
    }

    const fUnknown = await setupExchangeRetirementControl('unknown-before-verify');
    try {
      await fUnknown.host.exchange();
      await fUnknown.host.exchange([
        {
          id: fUnknown.inspection.requestId,
          kind: 'storage',
          phase: 'unknown',
          attempt: 1,
          what: 'effect',
          inspection: 'indeterminate',
        },
      ]);
      await expect(
        fUnknown.exchange.runStorageObject({
          operation: 'storage.inspect',
          objectId: fUnknown.inspection.requestId,
          retirementInspection: fUnknown.inspection,
          spec: fUnknown.spec,
        })
      ).rejects.toMatchObject({ status: 503, code: 'nanohost_object_unknown' });
    } finally {
      await fUnknown.cleanup();
    }
  }, 60_000);
});
