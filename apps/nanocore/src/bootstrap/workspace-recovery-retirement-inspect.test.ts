import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import type { HostObjectStatus } from '@openkit/protocol';
import { allocateEntityId, canonicalJsonText } from '@openkit/protocol';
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
import { localCoreJournalIntent } from '../runtime/core-journal-records.js';
import * as attempts from '../runtime/execution-attempt-records.js';
import {
  CORE_WORKSPACE_RECOVERY_EXECUTION_DEFINITION,
  createExecutionStepJournalReader,
  readExecutionJournalRoot,
  retirementInspectionRef,
  writeRetirementInspectionStep,
} from '../runtime/execution-journal.js';
import { createNanoHostEffectRequest } from '../runtime/nanohost-effect-identity.js';
import { createNanoHostSessionDispatch } from '../runtime/nanohost-session-dispatch.js';
import { runSchedulerDispatchLoop } from '../runtime/scheduler-dispatch-loop.js';
import { createConfiguredWorkerLifecycleRuntime } from '../runtime/turn-executor-factory.js';
import { readNanoHostCreatorForSession } from '../runtime/worker-backend-session-records.js';
import type { WorkerGovernanceBackendSessionIdentity } from '../runtime/worker-governance-backend.js';
import type { WorkerGovernanceTurnExecutor } from '../runtime/worker-governance-turn-executor.js';
import { getWorkerStorageBindingForSandbox } from '../runtime/worker-storage-binding-records.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import { commandInputHash } from '../storage/control-store-input.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { readDataRootLayoutMarker } from '../storage/fs-layout.js';
import { controlExecutionSteps, controlExecutions } from '../storage/schema/index.js';
import { createWorkspaceBackup, WORKSPACE_BACKUP_POLICY } from '../storage/workspace-backup.js';
import {
  listWorkspaceRecoveryPredecessors,
  prepareRecoveryExecution,
  recoveryReport,
} from '../storage/workspace-recovery-journal.js';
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
  type TestNanoHostState,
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
import { closeTestCoreDb, createTestCoreDb } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { isScopeAdmitted, scopeAuthorityFailure } from './readiness.js';
import { restoreWorkspaceRecoveryAdmission } from './workspace-recovery.js';

const createdRoots: string[] = [];

afterAll(() => {
  for (const root of createdRoots) {
    rmSync(root, { force: true, recursive: true });
  }
});

const IMAGE_DIGEST = `sha256:${'a'.repeat(64)}`;
const NATIVE_HANDLE_DIGEST = 'b'.repeat(64);
const POLL_BODY = { schemaVersion: 2, releaseIdentity: TEST_WORKER_RELEASE_IDENTITY };
const TEST_DIGEST = `sha256:${'c'.repeat(64)}`;

/** Seeds a genuine detached-writer retirement inspection through real Core, Native, and HTTP/2 exchange. */
async function seedRealRetirementInspection(label: string) {
  const coreDb = await createNativeFactoryCoreDb(`openkit-boot-retire-${label}-`);
  const dataRoot = coreDb.dataRoot;
  createdRoots.push(dataRoot);
  const workspaceId = DEMO_WORKSPACE_ID;
  const userId = ensureLocalUser(coreDb);
  await createDemoStore({ dataRoot });
  await shutdownControlStoreWorkerClient();
  recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId: userId });
  await shutdownControlStoreWorkerClient();
  const store = new FsStore({ dataRoot });

  const nanohostConfig = testNanoHostConfig(dataRoot);
  const serverConfigRoot = join(dataRoot, 'config');
  mkdirSync(serverConfigRoot, { recursive: true });
  writeFileSync(
    join(serverConfigRoot, 'server.jsonc'),
    JSON.stringify({ schemaVersion: 1, mode: 'local', nanohost: nanohostConfig }, null, 2)
  );

  const manifest = createTestAgentSetup({
    imageRef: IMAGE_DIGEST,
    requiredCapabilities: ['trusted-worker-inference-relay'],
  }).manifest;
  const storage = await openAdmittedTestNanoHost(coreDb);
  let onHarnessActivity: (() => void) | undefined;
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
  const fileAdmission = new FileStorageAdmission(dataRoot, () => 0n);
  const configManager = createRuntimeConfigManager({
    dataRoot,
    initialSnapshot: createInMemoryRuntimeConfigSnapshot({
      ...loadRuntimeConfig(dataRoot),
      dataRoot,
      agentManifests: [manifest],
      gatewayConfig: createTestGatewayConfig(),
      providerRegistry: new ProviderRegistry([
        {
          id: 'agent-openrouter',
          displayName: 'Boot retire inspect fixture',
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
    dataRoot,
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
  const exchange = nanoHostSessionDispatch.objectExchange!;
  const targetId = nanohostConfig.identityId;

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

  let pumpActive = false;
  let pumpDirty = false;
  let lastFp = '';
  const readFp = async () => {
    const desired = await exchange.readDesiredSet(targetId);
    return `${desired.revision}:${desired.records.length}`;
  };
  let harnessPollPending = false;
  const kickPump = (force = false) => {
    if (turn1Done) return;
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
          if (turn1Done) return;
          if (!harnessPollPending) {
            if (
              attempts.requireSchedulerExecutionAttempt(coreDb, turn1AttemptId).phase === 'closed'
            ) {
              turn1Done = true;
              break;
            }
            if ((await readFp()) === lastFp) continue;
          }
          harnessPollPending = false;
          lastFp = await readFp();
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
          if (!turn1Done && (await readFp()) !== lastFp) {
            pumpDirty = true;
          }
        } while (pumpDirty && !turn1Done);
        if (turn1Done) turn1Closed.resolve();
      } catch (error) {
        driverError = error;
        turn1Closed.reject(error);
      } finally {
        pumpActive = false;
      }
    })();
  };

  const turn1AttemptId = testEntityId('attempt', `boot-pred-${label}`);
  const turn1TurnId = testEntityId('tu', `boot-pred-${label}`);
  const unsubCore = storage.value.v2!.subscribeCoreCommits(() => kickPump(false));
  onHarnessActivity = () => {
    if (!turn1Done) kickPump(true);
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
    queueEntryId: `queue:boot-pred-${label}`,
    requestId: testEntityId('tu', `boot-pred-req-${label}`).slice(3),
    requestedAgentId: manifest.id,
    workspaceId,
    threadId: DEMO_THREAD_ID,
    turnId: turn1TurnId,
    text: `Boot predecessor turn ${label}`,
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
    createLaunchId: () => testEntityId('launch', `boot-pred-${label}`),
  });
  expect(dispatch1.startedTurns).toHaveLength(1);
  kickPump(true);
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
  await runtime.executionReconciler.stop();

  const creatorRun = (await readAdmittedBackendSession(coreDb, turn1AttemptId))!;
  const creator = readTestEvidence(coreDb, (sqlite) =>
    readNanoHostCreatorForSession({ sqlite }, creatorRun)
  )!;
  const incarnationId = nanoHostIncarnationIdFromBackendSessionId(creator.backendSessionId);
  const volume = readTestEvidence(coreDb, (sqlite) =>
    getWorkerStorageBindingForSandbox({ sqlite }, creatorRun)
  )!;
  expect(volume).toMatchObject({ state: 'attached' });
  const workspaceCleanupReceipts = (
    await readAdmittedNanoHostNamed(coreDb, 'nanohost.core-capture-release', [
      creatorRun.sandboxBindingRef,
    ])
  ).receipts;
  expect(workspaceCleanupReceipts).toHaveLength(1);

  const backend = (runtime.turnExecutor as WorkerGovernanceTurnExecutor)
    .executionBackend as unknown as {
    durableBackendSessionIdentity(row: typeof creatorRun): WorkerGovernanceBackendSessionIdentity;
    effect(
      identity: WorkerGovernanceBackendSessionIdentity,
      attemptId: string,
      kind: 'sandbox.delete',
      input: Record<string, unknown>,
      epoch: string
    ): Promise<unknown>;
  };
  const identity = backend.durableBackendSessionIdentity(creatorRun);
  const subject = { attemptId: creatorRun.attemptId, sandboxId: incarnationId };
  const originalDelete = createNanoHostEffectRequest(
    { ...identity, attemptId: creatorRun.attemptId },
    creatorRun.attemptId,
    'sandbox.delete',
    subject
  );
  const owner = storage.value.owner;
  await owner.harnessLifecycle({
    kind: 'sandbox.fence',
    sandboxBindingRef: creatorRun.sandboxBindingRef,
    timestamp: new Date().toISOString(),
  });

  const deleteArrived = Promise.withResolvers<void>();
  let deleteSeen = false;
  const unsubDelete = storage.value.v2!.subscribeCoreCommits(() => {
    void exchange.readDesiredObject(targetId, incarnationId).then((row) => {
      if (!deleteSeen && row?.kind === 'sandbox' && row.want === 'absent') {
        deleteSeen = true;
        deleteArrived.resolve();
      }
    });
  });
  let deleteError: unknown;
  const deleting = backend
    .effect(
      identity,
      creatorRun.attemptId,
      'sandbox.delete',
      subject,
      creatorRun.originPhysicalEpoch
    )
    .catch((err: unknown) => {
      deleteError = err;
    });
  try {
    await deleteArrived.promise;
    await host.exchange();
    await host.exchange([
      {
        id: incarnationId,
        kind: 'sandbox',
        phase: 'absent',
        proof: {
          kind: 'exact_stop',
          sandboxId: incarnationId,
          incarnationId,
          originPhysicalEpoch: creatorRun.originPhysicalEpoch,
          observingPhysicalEpoch: creatorRun.originPhysicalEpoch,
          writerObservation: {
            state: 'detached',
            storageRef: volume.storageRef,
            scopeDigest: volume.scopeDigest,
            attachmentGeneration: volume.attachmentGeneration,
          },
        },
      },
    ]);
    await deleting;
    if (deleteError) throw deleteError;
  } finally {
    unsubDelete();
  }

  const idleCandidates = await readAdmittedNanoHostNamed(coreDb, 'nanohost.core-idle-candidates', [
    null,
  ]);
  const idleCandidate = idleCandidates.candidates.find(
    (entry) => entry.ref.execution.executionId === `idle-cleanup:${originalDelete.requestId}`
  );
  expect(idleCandidate).toBeDefined();
  const idleOwner = await readAdmittedNanoHostNamed(coreDb, 'nanohost.core-idle-owner', [
    creatorRun.packageSnapshotId,
    idleCandidate!,
  ]);
  const deleteReadback = idleOwner.release!;

  const inspection = (await owner.admitRetirementInspection({
    workspaceId,
    incarnationId,
    targetId: creatorRun.runtimeTargetId,
    originPhysicalEpoch: creatorRun.originPhysicalEpoch,
    timestamp: new Date().toISOString(),
  }))!;
  expect(inspection).not.toBeNull();
  const inspectRef = retirementInspectionRef(inspection.requestId);
  const spec = {
    operation: 'inspect' as const,
    storageRef: inspection.storageRef,
    attachmentGeneration: inspection.attachmentGeneration,
  };
  const validInspectionResult = stockReleasedWriterInspection(
    {
      kind: 'storage.inspect',
      requestId: inspection.requestId,
      input: {
        storageRef: inspection.storageRef,
        attachmentGeneration: inspection.attachmentGeneration,
      },
    },
    volume
  );

  let closed = false;
  const closeBeforeRestart = async () => {
    if (closed) return;
    closed = true;
    await runtime.executionReconciler.stop();
    await host.disconnect().catch(() => undefined);
    await transport.close().catch(() => undefined);
    await shutdownControlStoreWorkerClient();
    closeTestCoreDb(coreDb);
  };

  /** Reopens Core on the same dataRoot and reconnects the same outside Host (bumped connectionGeneration). */
  const reopenWithSameHost = async (hostState: TestNanoHostState) => {
    const reopenedCore = createTestCoreDb(dataRoot);
    const reopenedStore = new FsStore({ dataRoot });
    const reopenedStorage = await openAdmittedTestNanoHost(reopenedCore);
    const reopenedConfig = createRuntimeConfigManager({
      dataRoot,
      initialSnapshot: createInMemoryRuntimeConfigSnapshot({
        ...loadRuntimeConfig(dataRoot),
        dataRoot,
        agentManifests: [manifest],
        gatewayConfig: createTestGatewayConfig(),
        providerRegistry: new ProviderRegistry([
          {
            id: 'agent-openrouter',
            displayName: 'Boot retire inspect reopened',
            kind: 'local',
            models: ['openai/gpt-5.2'],
          },
        ]),
      }),
    });
    await reopenedConfig.bindNativePolicyPublication(reopenedCore);
    const reopenedAuthority = createNanoHostTransportSessionAuthority();
    const reopenedFileAdmission = new FileStorageAdmission(dataRoot, () => 0n);
    const reopenedDispatch = createNanoHostSessionDispatch({
      coreDb: reopenedCore,
      nativeStorage: reopenedStorage,
      sessionAuthority: reopenedAuthority,
      fileAdmission: reopenedFileAdmission,
    });
    const reopenedGateway = createDefaultWorkerControlGateway(
      reopenedCore,
      undefined,
      reopenedStorage
    );
    const reopenedRuntime = createConfiguredWorkerLifecycleRuntime({
      nanoHostRecovery: testNanoHostRecoveryJoins(reopenedStorage),
      releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
      fileAdmission: reopenedFileAdmission,
      coreDb: reopenedCore,
      store: reopenedStore,
      readRuntimeConfig: () => reopenedConfig.current(),
      env: {},
      workerControlGateway: reopenedGateway,
      nanoHostSessionDispatch: reopenedDispatch,
    });
    await reopenedRuntime.executionReconciler.stop();
    const reopenedApp = createApp({
      coreDb: reopenedCore,
      dataRoot,
      store: reopenedStore,
      mode: 'local',
      nanoHostStorage: reopenedStorage,
      nanohostTransportSessionAuthority: reopenedAuthority,
      nanoHostSessionDispatch: reopenedDispatch,
      workerLifecycleRuntime: reopenedRuntime,
      workerControlGateway: reopenedGateway,
      fileAdmission: reopenedFileAdmission,
      releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
      runtimeConfigManager: reopenedConfig,
    });
    const reopenedTransport = await serveTestNanoHostTransport(reopenedApp);
    const reconnectedHost = await connectTestNanoHost({
      transport: reopenedTransport,
      secret,
      host: hostState,
    });
    const nextGeneration = await reconnectedHost.open();
    const disposeReopened = async () => {
      await reopenedRuntime.executionReconciler.stop();
      await reconnectedHost.disconnect().catch(() => undefined);
      await reopenedTransport.close().catch(() => undefined);
      await shutdownControlStoreWorkerClient();
      closeTestCoreDb(reopenedCore);
    };
    return {
      coreDb: reopenedCore,
      owner: reopenedStorage.value.owner,
      exchange: reopenedDispatch.objectExchange!,
      host: reconnectedHost,
      generation: nextGeneration,
      dispose: disposeReopened,
    };
  };

  return {
    dataRoot,
    coreDb,
    store,
    userId,
    workspaceId,
    targetId,
    host,
    hostState: host.host,
    initialGeneration: host.generation!,
    exchange,
    owner,
    creatorRun,
    incarnationId,
    volume,
    workspaceCleanupReceipts,
    deleteReadback,
    inspection,
    inspectRef,
    spec,
    validInspectionResult,
    closeBeforeRestart,
    reopenWithSameHost,
  };
}

describe('workspace recovery boot and predecessor isolation for retirement inspections', () => {
  it('14a: open retirement inspection survives reopened boot, settles on bumped generation, and releases; failed/unknown stay fail-closed', async () => {
    const f = await seedRealRetirementInspection('14a-succeed');
    try {
      expect(readExecutionJournalRoot(f.coreDb, f.inspectRef.execution).phase).toBe('open');
      expect(await f.exchange.readDesiredObject(f.targetId, f.inspection.requestId)).toMatchObject({
        want: 'run',
        forgottenAt: null,
      });
      await f.closeBeforeRestart();

      // Reopen Core before any Host reconnect: boot must succeed and keep wsA admitted.
      const bootCore = createTestCoreDb(f.dataRoot);
      try {
        expect(() => restoreWorkspaceRecoveryAdmission(bootCore)).not.toThrow();
        expect(isScopeAdmitted(f.dataRoot, 'workspace', f.workspaceId)).toBe(true);
        expect(listWorkspaceRecoveryPredecessors(bootCore)).toEqual([]);
      } finally {
        closeTestCoreDb(bootCore);
      }

      // Reconnect same physicalEpoch with bumped connectionGeneration, settle Sync 1+2, and release.
      const reopened = await f.reopenWithSameHost(f.hostState);
      try {
        expect(reopened.generation).toBeGreaterThan(f.initialGeneration);
        await reopened.host.exchange();
        expect(reopened.host.desired).toContainEqual(
          expect.objectContaining({
            id: f.inspection.requestId,
            kind: 'storage',
            want: 'run',
          })
        );
        await reopened.host.exchange([
          {
            id: f.inspection.requestId,
            kind: 'storage',
            phase: 'succeeded',
            attempt: 1,
            result: f.validInspectionResult,
          },
        ]);
        // Duplicate admission returns null because the original intent is already retained.
        await expect(
          reopened.owner.admitRetirementInspection({
            workspaceId: f.workspaceId,
            incarnationId: f.incarnationId,
            targetId: f.creatorRun.runtimeTargetId,
            originPhysicalEpoch: f.creatorRun.originPhysicalEpoch,
            timestamp: new Date().toISOString(),
          })
        ).resolves.toBeNull();
        await expect(
          reopened.owner.harnessLifecycle({
            kind: 'sandbox.remove-by-binding',
            sandboxBindingRef: f.creatorRun.sandboxBindingRef,
            proof: {
              hostDeleteReceipt: f.deleteReadback.result,
              workspaceCleanupReceipts: f.workspaceCleanupReceipts,
              storageInspectionRequestId: f.inspection.requestId,
            },
          })
        ).resolves.toBe('released');
        const releasedVolume = await readAdmittedNanoHostNamed(
          reopened.coreDb,
          'nanohost.storage-binding-by-ref',
          { storageRef: f.volume.storageRef }
        );
        expect(releasedVolume).toMatchObject({
          storageRef: f.volume.storageRef,
          state: 'idle',
          attachmentGeneration: f.volume.attachmentGeneration,
        });
      } finally {
        await reopened.dispose();
      }
    } finally {
      await f.closeBeforeRestart();
    }

    // Fail-closed sub-cases: Host reports failed or unknown after reopen; subsequent boot succeeds and release stays incomplete.
    for (const outcome of ['failed', 'unknown'] as const) {
      const fx = await seedRealRetirementInspection(`14a-${outcome}`);
      try {
        await fx.closeBeforeRestart();
        const reopened = await fx.reopenWithSameHost(fx.hostState);
        try {
          await reopened.host.exchange();
          await reopened.host.exchange([
            outcome === 'failed'
              ? {
                  id: fx.inspection.requestId,
                  kind: 'storage',
                  phase: 'failed',
                  attempt: 1,
                  cause: 'inspect_failed',
                  residue: 'none',
                }
              : {
                  id: fx.inspection.requestId,
                  kind: 'storage',
                  phase: 'unknown',
                  attempt: 1,
                  what: 'effect',
                  inspection: 'indeterminate',
                },
          ]);
        } finally {
          await reopened.dispose();
        }

        const bootAgain = createTestCoreDb(fx.dataRoot);
        try {
          expect(() => restoreWorkspaceRecoveryAdmission(bootAgain)).not.toThrow();
          expect(isScopeAdmitted(fx.dataRoot, 'workspace', fx.workspaceId)).toBe(true);
          expect(listWorkspaceRecoveryPredecessors(bootAgain)).toEqual([]);
          const storageAgain = await openAdmittedTestNanoHost(bootAgain);
          await expect(
            storageAgain.value.owner.harnessLifecycle({
              kind: 'sandbox.remove-by-binding',
              sandboxBindingRef: fx.creatorRun.sandboxBindingRef,
              proof: {
                hostDeleteReceipt: fx.deleteReadback.result,
                workspaceCleanupReceipts: fx.workspaceCleanupReceipts,
                storageInspectionRequestId: fx.inspection.requestId,
              },
            })
          ).resolves.toBe('incomplete');
          const stillAttached = await readAdmittedNanoHostNamed(
            bootAgain,
            'nanohost.storage-binding-by-ref',
            { storageRef: fx.volume.storageRef }
          );
          expect(stillAttached).toMatchObject({
            storageRef: fx.volume.storageRef,
            state: 'attached',
            attachmentGeneration: fx.volume.attachmentGeneration,
          });
        } finally {
          await shutdownControlStoreWorkerClient();
          closeTestCoreDb(bootAgain);
        }
      } finally {
        await fx.closeBeforeRestart();
      }
    }
  }, 60_000);

  it('14b: settled Forget before Sync 3 omission survives reopened boot, releases immediately, and commits forgottenAt on Sync 3', async () => {
    const f = await seedRealRetirementInspection('14b-pre-omission');
    try {
      await f.host.exchange();
      await f.host.exchange([
        {
          id: f.inspection.requestId,
          kind: 'storage',
          phase: 'succeeded',
          attempt: 1,
          result: f.validInspectionResult,
        },
      ]);
      expect(await f.exchange.readDesiredObject(f.targetId, f.inspection.requestId)).toMatchObject({
        want: 'forget',
        settledAt: expect.any(String),
        forgottenAt: null,
      });
      expect(readExecutionJournalRoot(f.coreDb, f.inspectRef.execution).phase).toBe('closed');
      await f.closeBeforeRestart();

      const bootCore = createTestCoreDb(f.dataRoot);
      try {
        expect(() => restoreWorkspaceRecoveryAdmission(bootCore)).not.toThrow();
        expect(isScopeAdmitted(f.dataRoot, 'workspace', f.workspaceId)).toBe(true);
        expect(listWorkspaceRecoveryPredecessors(bootCore)).toEqual([]);
      } finally {
        closeTestCoreDb(bootCore);
      }

      const reopened = await f.reopenWithSameHost(f.hostState);
      try {
        await expect(
          reopened.owner.harnessLifecycle({
            kind: 'sandbox.remove-by-binding',
            sandboxBindingRef: f.creatorRun.sandboxBindingRef,
            proof: {
              hostDeleteReceipt: f.deleteReadback.result,
              workspaceCleanupReceipts: f.workspaceCleanupReceipts,
              storageInspectionRequestId: f.inspection.requestId,
            },
          })
        ).resolves.toBe('released');
        // Sync 3 omission after reconnect commits forgottenAt.
        await reopened.host.exchange();
        expect(
          await reopened.exchange.readDesiredObject(f.targetId, f.inspection.requestId)
        ).toMatchObject({
          want: 'forget',
          forgottenAt: expect.any(String),
        });
      } finally {
        await reopened.dispose();
      }
    } finally {
      await f.closeBeforeRestart();
    }
  }, 60_000);

  it('A1 schedule: exposed withdrawal followed by valid succeeded keeps want=absent, survives reopened boot, and releases', async () => {
    const f = await seedRealRetirementInspection('a1-withdraw-succeed');
    try {
      // Sync 1 exposes the inspection (contactLevel = 1).
      await f.host.exchange();
      await f.exchange.withdrawStorageObject(f.inspection.requestId, f.targetId);
      // Sync 2 delivers a valid succeeded report after withdrawal: :consume commits while want stays absent.
      await f.host.exchange([
        {
          id: f.inspection.requestId,
          kind: 'storage',
          phase: 'succeeded',
          attempt: 1,
          result: f.validInspectionResult,
        },
      ]);
      expect(await f.exchange.readDesiredObject(f.targetId, f.inspection.requestId)).toMatchObject({
        want: 'absent',
        settledAt: expect.any(String),
        forgottenAt: null,
        lastStatus: expect.objectContaining({ phase: 'succeeded' }),
      });
      expect(readExecutionJournalRoot(f.coreDb, f.inspectRef.execution).phase).toBe('closed');
      expect(
        await createExecutionStepJournalReader(
          f.coreDb,
          f.inspectRef.execution.owner
        ).readInvocation(f.inspectRef)
      ).toMatchObject({ state: 'completed' });
      await f.closeBeforeRestart();

      const bootCore = createTestCoreDb(f.dataRoot);
      try {
        expect(() => restoreWorkspaceRecoveryAdmission(bootCore)).not.toThrow();
        expect(isScopeAdmitted(f.dataRoot, 'workspace', f.workspaceId)).toBe(true);
        expect(listWorkspaceRecoveryPredecessors(bootCore)).toEqual([]);
        const storageAgain = await openAdmittedTestNanoHost(bootCore);
        await expect(
          storageAgain.value.owner.harnessLifecycle({
            kind: 'sandbox.remove-by-binding',
            sandboxBindingRef: f.creatorRun.sandboxBindingRef,
            proof: {
              hostDeleteReceipt: f.deleteReadback.result,
              workspaceCleanupReceipts: f.workspaceCleanupReceipts,
              storageInspectionRequestId: f.inspection.requestId,
            },
          })
        ).resolves.toBe('released');
      } finally {
        await shutdownControlStoreWorkerClient();
        closeTestCoreDb(bootCore);
      }
    } finally {
      await f.closeBeforeRestart();
    }
  }, 60_000);

  it('14c: after Sync 3 omission, reopened boot and unscoped predecessor scan both succeed', async () => {
    const f = await seedRealRetirementInspection('14c-post-omission');
    try {
      await f.host.exchange();
      await f.host.exchange([
        {
          id: f.inspection.requestId,
          kind: 'storage',
          phase: 'succeeded',
          attempt: 1,
          result: f.validInspectionResult,
        },
      ]);
      // Sync 3 omission commits forgottenAt.
      await f.host.exchange();
      expect(await f.exchange.readDesiredObject(f.targetId, f.inspection.requestId)).toMatchObject({
        want: 'forget',
        settledAt: expect.any(String),
        forgottenAt: expect.any(String),
      });
      await f.closeBeforeRestart();

      const bootCore = createTestCoreDb(f.dataRoot);
      try {
        expect(() => restoreWorkspaceRecoveryAdmission(bootCore)).not.toThrow();
        expect(isScopeAdmitted(f.dataRoot, 'workspace', f.workspaceId)).toBe(true);
        expect(listWorkspaceRecoveryPredecessors(bootCore)).toEqual([]);
      } finally {
        closeTestCoreDb(bootCore);
      }
    } finally {
      await f.closeBeforeRestart();
    }
  }, 60_000);

  it('mixed healthy + prepared Workspace refusal: excludes retirement inspection, refuses wsB, and keeps wsA admitted', async () => {
    const f = await seedRealRetirementInspection('mixed-refusal');
    try {
      const wsB = (await f.store.createWorkspace('Prepared Recovery Workspace')).id;
      await f.store.createThread(wsB, 'Backup seed thread');
      recordWorkspaceOwnerMembership({
        coreDb: f.coreDb,
        workspaceId: wsB,
        ownerUserId: f.userId,
      });
      await f.closeBeforeRestart();

      // Create a genuine sealed backup of wsB outside dataRoot and prepare a real core-workspace-recovery/v1 execution.
      const backupId = allocateEntityId('wsbak');
      const backupParent = mkdtempSync(join(tmpdir(), 'openkit-boot-backup-'));
      createdRoots.push(backupParent);
      const stagingParent = join(backupParent, 'staging');
      mkdirSync(stagingParent, { recursive: true });
      const bundleRoot = join(backupParent, backupId);
      const deploymentId = readDataRootLayoutMarker(f.dataRoot).deploymentId;
      const backup = await createWorkspaceBackup({
        ...WORKSPACE_BACKUP_POLICY,
        stagingParent,
        admission: new FileStorageAdmission(backupParent, () => 0n),
        source: { kind: 'stopped-data-root', dataRoot: f.dataRoot },
        workspaceId: wsB,
        expectedSourceDeploymentId: deploymentId,
        expectedRelease: { version: '0.1.0-boot-test', buildId: 'boot-test' },
        backupId,
        bundleRoot,
        purpose: 'backup',
      });
      const prepCore = createTestCoreDb(f.dataRoot);
      try {
        const requestId = randomUUID();
        const candidate = join(`${f.dataRoot}.workspace-recovery-${requestId}`, 'workspaces', wsB);
        prepareRecoveryExecution(prepCore, requestId, candidate, {
          input: {
            command: 'restore',
            dataRoot: f.dataRoot,
            bundleRoot,
            workspaceId: wsB,
            requestId,
            acknowledgeLostSafety: false,
          },
          manifest: backup.manifest,
          capture: backup.report,
          result: recoveryReport('restore', 'prepared', backup.report),
        });
      } finally {
        closeTestCoreDb(prepCore);
      }

      // Reopen Core: boot succeeds, wsB is refused with check='recovery', wsA remains admitted.
      const bootCore = createTestCoreDb(f.dataRoot);
      try {
        expect(() => restoreWorkspaceRecoveryAdmission(bootCore)).not.toThrow();
        expect(isScopeAdmitted(f.dataRoot, 'workspace', wsB)).toBe(false);
        expect(scopeAuthorityFailure(f.dataRoot, 'workspace', wsB)).toMatchObject({
          scope: 'workspace',
          id: wsB,
          check: 'recovery',
        });
        expect(isScopeAdmitted(f.dataRoot, 'workspace', f.workspaceId)).toBe(true);
      } finally {
        closeTestCoreDb(bootCore);
      }
    } finally {
      await f.closeBeforeRestart();
    }
  }, 60_000);

  it('fail-closed controls: malformed zero-step v1/v2, missing Host row, and non-inspect carriage still refuse boot', async () => {
    const workId = 'd'.repeat(64);

    // 1 & 2: Zero-step storage-inspect:<64-hex> under v1 and v2.
    for (const definitionVersion of [
      CORE_WORKSPACE_RECOVERY_EXECUTION_DEFINITION,
      'core-workspace-recovery/v2',
    ]) {
      const dir = mkdtempSync(join(tmpdir(), 'openkit-boot-zero-step-'));
      createdRoots.push(dir);
      const seed = createTestCoreDb(dir);
      try {
        seed.db
          .insert(controlExecutions)
          .values({
            id: `storage-inspect:${workId}`,
            definitionVersion,
            workId,
            schemaVersion: 1,
            ownerJson: '{"kind":"server"}',
            phase: 'closed',
            revision: 1,
            inputFingerprint: TEST_DIGEST,
            exclusionRefsJson: '[]',
            spanJson: '{"startTimeUnixNano":"1","endTimeUnixNano":"2"}',
          })
          .run();
      } finally {
        closeTestCoreDb(seed);
      }
      const reopened = createTestCoreDb(dir);
      try {
        expect(() => restoreWorkspaceRecoveryAdmission(reopened)).toThrow(/ws_/);
      } finally {
        closeTestCoreDb(reopened);
      }
    }

    // 3: Step present without linked host_desired_objects retirementInspection row.
    {
      const dir = mkdtempSync(join(tmpdir(), 'openkit-boot-no-host-row-'));
      createdRoots.push(dir);
      const seed = createTestCoreDb(dir);
      try {
        const ref = retirementInspectionRef(workId);
        seed.db.transaction(() => {
          writeRetirementInspectionStep(
            seed,
            localCoreJournalIntent({
              definitionVersion: CORE_WORKSPACE_RECOVERY_EXECUTION_DEFINITION,
              executionId: ref.execution.executionId,
              stepId: ref.stepId,
              workId,
              fingerprint: commandInputHash({ workId, kind: 'missing-host-row' }),
              kind: 'inspect-cleanup',
              actorId: 'system:nanohost-storage-inspect',
              inputRefs: [canonicalJsonText({ requestId: workId })],
              authorityRefs: [TEST_DIGEST],
              carriage: {
                operation: 'storage.inspect',
                requestId: workId,
                sequence: null,
                bindingRef: 'wst_missing_host_row',
              },
              timestamp: '2026-12-20T00:00:00.000Z',
            })
          );
        });
      } finally {
        closeTestCoreDb(seed);
      }
      const reopened = createTestCoreDb(dir);
      try {
        expect(() => restoreWorkspaceRecoveryAdmission(reopened)).toThrow(/ws_/);
      } finally {
        closeTestCoreDb(reopened);
      }
    }

    // 4: Root carrying a non-storage.inspect step (even with a matching host_desired_objects row).
    {
      const f = await seedRealRetirementInspection('wrong-carriage');
      try {
        const fakeId = 'e'.repeat(64);
        await f.exchange.upsertDesiredObject(
          f.targetId,
          {
            id: fakeId,
            kind: 'storage',
            want: 'run',
            spec: {
              operation: 'inspect',
              storageRef: 'wst_wrong_carriage',
              attachmentGeneration: 1,
            },
          },
          { retirementInspection: true },
          undefined,
          f.creatorRun.originPhysicalEpoch
        );
        const badIntent = localCoreJournalIntent({
          definitionVersion: CORE_WORKSPACE_RECOVERY_EXECUTION_DEFINITION,
          executionId: `storage-inspect:${fakeId}`,
          stepId: `effect:${fakeId}`,
          workId: fakeId,
          fingerprint: commandInputHash({ fakeId, kind: 'wrong-carriage' }),
          kind: 'inspect-cleanup',
          actorId: 'system:nanohost-storage-inspect',
          inputRefs: [canonicalJsonText({ requestId: fakeId })],
          authorityRefs: [TEST_DIGEST],
          carriage: {
            operation: 'storage.purge',
            requestId: fakeId,
            sequence: null,
            bindingRef: 'wst_wrong_carriage',
          },
          timestamp: '2026-12-20T00:00:00.000Z',
        });
        f.coreDb.db.transaction(() => {
          f.coreDb.db
            .insert(controlExecutions)
            .values({
              id: `storage-inspect:${fakeId}`,
              definitionVersion: CORE_WORKSPACE_RECOVERY_EXECUTION_DEFINITION,
              workId: fakeId,
              schemaVersion: 1,
              ownerJson: '{"kind":"server"}',
              phase: 'open',
              revision: 1,
              inputFingerprint: TEST_DIGEST,
              exclusionRefsJson: '[]',
              spanJson: '{"startTimeUnixNano":"1","endTimeUnixNano":null}',
            })
            .run();
          f.coreDb.db
            .insert(controlExecutionSteps)
            .values({
              executionId: `storage-inspect:${fakeId}`,
              stepId: `effect:${fakeId}`,
              schemaVersion: 1,
              ordinal: 1,
              state: 'intent',
              invocationId: badIntent.control.invocationId,
              controlJson: JSON.stringify(badIntent.control),
              invocationJson: JSON.stringify({
                parent: null,
                carriage: badIntent.carriage,
                clock: {
                  processWitness: 'test-witness',
                  admittedUnixNano: '1',
                  admittedMonotonicNano: '1',
                },
              }),
              spanJson: '{"startTimeUnixNano":"1","endTimeUnixNano":null}',
              inspectedExecutionId: null,
              inspectedStepId: null,
            })
            .run();
        });
        await f.closeBeforeRestart();

        const reopened = createTestCoreDb(f.dataRoot);
        try {
          expect(() => restoreWorkspaceRecoveryAdmission(reopened)).toThrow(/ws_/);
        } finally {
          closeTestCoreDb(reopened);
        }
      } finally {
        await f.closeBeforeRestart();
      }
    }
  }, 60_000);
});
