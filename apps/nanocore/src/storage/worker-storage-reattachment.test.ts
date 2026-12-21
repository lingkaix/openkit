import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import { afterAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  createInMemoryRuntimeConfigSnapshot,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import type { FsStore } from '../lib/store.js';
import { ProviderRegistry } from '../providers/registry.js';
import * as attempts from '../runtime/execution-attempt-records.js';
import { recordSchedulerExecutionOperation } from '../runtime/execution-attempt-records.js';
import { createNanoHostEffectRequest } from '../runtime/nanohost-effect-identity.js';
import type { NanoHostSessionEffectRequest } from '../runtime/nanohost-session-dispatch.js';
import * as productOwners from '../runtime/product-turn-start.js';
import { admitCoreScheduler } from '../runtime/scheduler-admission-operations.js';
import { runSchedulerDispatchLoop } from '../runtime/scheduler-dispatch-loop.js';
import { stageSchedulerStartInput } from '../runtime/scheduler-input-staging.js';
import * as factoryOwners from '../runtime/turn-executor-factory.js';
import {
  type WorkerGovernanceBackend,
  WorkerGovernanceTurnExecutor,
} from '../runtime/worker-governance-turn-executor.js';
import {
  type getWorkerStorageBinding,
  getWorkerStorageBindingForSandbox,
} from '../runtime/worker-storage-binding-records.js';
import * as storageOwners from '../runtime/worker-storage-bindings.js';
import { workerStorageDefaultWorkSlotRef } from '../runtime/worker-storage-bindings.js';
import type {
  createSchedulerAdmissionEntry,
  SchedulerWorkerStorageChoice,
} from '../scheduler-records.js';
import {
  currentAdmittedTestNanoHostOwner,
  readTestEvidence,
} from '../test-support/admitted-nanohost.js';
import {
  createTestAgentSetup,
  createTestGatewayConfig,
} from '../test-support/agent-environment.js';
import { createDemoStore, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import {
  ensureLocalUser,
  FIXTURE_LOCAL_USER_ID as LOCAL_USER_ID,
} from '../test-support/local-user.js';
import { admitTestNativeEnvironmentForRoot } from '../test-support/native-environment.js';
import {
  createNativeFactoryCoreDb,
  originalLaunch,
  publishFactoryAdmission,
  readFactoryResidentWorker,
  readFactoryStorageBinding,
  threadProof,
} from '../test-support/native-factory-admission.js';
import { createNativeTaskAdmissionFixture } from '../test-support/native-task-admission.js';
import { closeTestCoreDb, createTestCoreDb } from '../test-support/store.js';
import {
  createAssignedTurn,
  DEFAULT_WORKER_THREAD_ID,
  DEFAULT_WORKER_WORKSPACE_ID,
  FakeWorkerGovernanceBackend,
  openTestWorkspaceDb,
  recordEarlierWorkerRun,
  reportedLaunch,
} from '../test-support/worker-governance-executor.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import type { CoreSchedulerInput } from './control-store-admission-codecs.js';
import { shutdownControlStoreWorkerClient } from './control-store-worker-client.js';

describe('worker selected storage reattachment and startup failure handling', () => {
  const createdRoots: string[] = [];

  afterAll(async () => {
    await shutdownControlStoreWorkerClient();
    for (const root of createdRoots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    null,
    'predecessor-effectful',
    'predecessor-effectful-capture-wait',
    'eviction-cleanup-required',
    'eviction-delete-failed',
    'eviction-live-cleanup',
  ] as const)(
    'reattaches selected storage or surfaces startup failure: %s',
    async (scenario) => {
      const eviction = scenario?.startsWith('eviction-') ?? false;
      const deleteFails = scenario?.endsWith('delete-failed') ?? false;
      const coreDb = await createNativeFactoryCoreDb('openkit-storage-reattach-');
      const dataRoot = coreDb.dataRoot;
      createdRoots.push(dataRoot);
      const ownerUserId = ensureLocalUser(coreDb);
      const store = await createDemoStore({ dataRoot });
      const workspaceId = DEMO_WORKSPACE_ID;
      const threadId = 'th_00000000-0000-7915-a6f9-62c39f405597';
      await store.createThread(workspaceId, 'Retained storage replacement', threadId);
      recordWorkspaceOwnerMembership({ coreDb, ownerUserId, workspaceId });
      const setupFor = (image: string, adapter: 'codex' | 'opencode' = 'codex') =>
        createTestAgentSetup({
          adapter,
          agentId: 'agent_codex_host',
          imageRef: `sha256:${image.repeat(64)}`,
          requiredCapabilities: ['trusted-worker-inference-relay'],
        });
      let setup = setupFor('1');
      const readRuntimeConfig = () =>
        createInMemoryRuntimeConfigSnapshot({
          ...loadRuntimeConfig(dataRoot),
          agentManifests: [setup.manifest],
          gatewayConfig: createTestGatewayConfig(),
          providerRegistry: new ProviderRegistry([
            {
              id: 'agent-openrouter',
              displayName: 'Storage replacement fixture',
              kind: 'local',
              models: ['openai/gpt-5.2'],
            },
          ]),
        });
      const { createConfiguredWorkerLifecycleRuntime: construct } = await vi.importActual<
        typeof factoryOwners
      >('../runtime/turn-executor-factory.js');
      let deleteFailure: Error | undefined;
      const failedDeletes: NanoHostSessionEffectRequest[] = [];
      const retirementObservations: Array<{ actual: unknown; expected: unknown }> = [];
      const construction = vi
        .spyOn(factoryOwners, 'createConfiguredWorkerLifecycleRuntime')
        .mockImplementation((options = {}) => {
          const dispatch = options.nanoHostSessionDispatch!;
          const baseExchange = dispatch.objectExchange!;
          const observeRetirement = async (sandboxId: string) => {
            if (scenario === 'predecessor-effectful-capture-wait') return;
            try {
              const entry = entries.at(-1)!;
              retirementObservations.push({
                actual: {
                  input: { sandboxId },
                  drain: readTestEvidence(coreDb, (sqlite) =>
                    sqlite.prepare('SELECT drain_state FROM sandbox_runtime_records').get()
                  ),
                  capacity: await backend.inspectMaterializationCapacity?.(priorPackage!),
                  storage: await readFactoryStorageBinding(coreDb, choice!.storageRef),
                  attempt: attempts.listSchedulerExecutionAttemptsForTurn(coreDb, entry).at(-1),
                },
                expected: {
                  input: {
                    sandboxId: outside.effects.find((effect) => effect.kind === 'sandbox.create')!
                      .input.sandboxId,
                  },
                  drain: { drain_state: 'draining' },
                  capacity: 'capacity-saturated',
                  storage: {
                    currentSandboxBindingRef: selected!.currentSandboxBindingRef,
                    attachmentGeneration: selected!.attachmentGeneration,
                  },
                  attempt: {
                    queueEntryId: entry.queueEntryId,
                    turnId: entry.turnId,
                    phase: 'open',
                    operationId: null,
                    deadline: null,
                  },
                },
              });
            } catch (error) {
              retirementObservations.push({ actual: { error }, expected: { error: null } });
            }
          };
          return construct({
            ...options,
            nanoHostSessionDispatch: {
              ...dispatch,
              objectExchange: {
                ...baseExchange,
                async closeSandboxBridge(request) {
                  await observeRetirement(request.sandboxId);
                  return baseExchange.closeSandboxBridge(request);
                },
                async stopSandboxObject(request) {
                  await observeRetirement(request.sandboxId);
                  const synthetic: NanoHostSessionEffectRequest = {
                    kind: 'sandbox.delete',
                    requestId: request.deleteRequestId,
                    input: {
                      incarnationId: request.incarnationId,
                      sandboxId: request.sandboxId,
                      originPhysicalEpoch: request.originPhysicalEpoch,
                    },
                  };
                  if (deleteFails) {
                    failedDeletes.push(synthetic);
                    const error = new Error('Controlled delete failure.');
                    deleteFailure ??= error;
                    throw error;
                  }
                  return baseExchange.stopSandboxObject(request);
                },
                async recoverSandboxObject(request) {
                  if (deleteFails) {
                    throw deleteFailure ?? new Error('Controlled delete failure.');
                  }
                  return baseExchange.recoverSandboxObject(request);
                },
              },
            },
          });
        });
      onTestFinished(() => construction.mockRestore());
      const native = await createNativeTaskAdmissionFixture(coreDb, store, { readRuntimeConfig });
      const outside = native.outside;
      const effects = outside.effects;
      const backend = native.executor.executionBackend as WorkerGovernanceBackend;
      const effectfulClaim =
        scenario === 'predecessor-effectful' || scenario === 'predecessor-effectful-capture-wait';
      const continuity = effectfulClaim ? vi.spyOn(backend, 'prepareHarnessContinuity') : null;
      const acceptCommand = native.runtime.acceptNanoHostHarnessCommand.bind(native.runtime);
      const commands = vi.spyOn(native.runtime, 'acceptNanoHostHarnessCommand');
      let incomingIntent: string | undefined;
      const recordIncomingOperation = async () => {
        const input = continuity?.mock.calls.findLast(
          ([value]) => value.admissionAttemptId && !value.reuseAllowed
        )?.[0];
        const pkg = input?.environmentPackage;
        if (!input?.admissionAttemptId || !pkg?.runtime.environment) {
          throw new Error('Incoming native preparation ownership is absent.');
        }
        const attempt = attempts.requireSchedulerExecutionAttempt(coreDb, input.admissionAttemptId);
        expect(attempt).toMatchObject({
          phase: 'open',
          disposition: 'not_accepted',
          operationId: null,
          deadline: null,
          launchId: pkg.scope.launchId,
          inputRef: pkg.snapshotId,
          workspaceId: pkg.scope.workspaceId,
          threadId: pkg.scope.threadId,
          turnId: pkg.scope.turnId,
        });
        const request = createNanoHostEffectRequest(
          await backend.planSession(pkg),
          input.admissionAttemptId,
          'image.acquire',
          { imageReference: pkg.runtime.environment.imageDigest }
        );
        incomingIntent = request.requestId!;
        // Record the possible operation without delivering it to Native.
        return recordSchedulerExecutionOperation(coreDb, {
          attemptId: input.admissionAttemptId,
          operationId: incomingIntent,
        });
      };
      if (scenario === 'predecessor-effectful') {
        commands.mockImplementation(async (command) => {
          if (command.operation === 'session.close') await recordIncomingOperation();
          return acceptCommand(command);
        });
      }
      const results = vi.spyOn(native.runtime, 'acceptNanoHostHarnessResult');
      const readIdleCleanupExecutions = () =>
        coreDb.sqlite
          .prepare("SELECT id FROM control_executions WHERE id LIKE 'idle-cleanup:%' ORDER BY id")
          .all();
      let idleCleanupBeforeCapture: unknown[] | undefined;
      const captureOwner = backend as unknown as {
        assertWorkspaceCaptureSettled(
          bindingRef: string | null,
          readOnly?: boolean
        ): Promise<Set<string>>;
      };
      const capture = captureOwner.assertWorkspaceCaptureSettled.bind(captureOwner);
      const captureWait =
        scenario === 'predecessor-effectful-capture-wait'
          ? vi
              .spyOn(captureOwner, 'assertWorkspaceCaptureSettled')
              .mockImplementation(async (...args) => {
                const pending = capture(...args);
                const close = commands.mock.calls
                  .map(([command]) => command)
                  .find((command) => command.operation === 'session.close');
                if (
                  !incomingIntent &&
                  args[0] === selected?.currentSandboxBindingRef &&
                  close &&
                  results.mock.calls.some(
                    ([result]) =>
                      result.operationId === close.operationId && result.disposition === 'refused'
                  )
                ) {
                  idleCleanupBeforeCapture = readIdleCleanupExecutions();
                  await recordIncomingOperation();
                }
                return pending;
              })
          : undefined;
      const release = vi.spyOn(storageOwners, 'releaseWorkerStorageAttachment');
      const atomicReleases: Array<{
        readonly sandboxBindingRef: string;
        readonly proof: unknown;
        readonly releasedBinding: ReturnType<typeof getWorkerStorageBinding>;
      }> = [];
      const admittedOwner = currentAdmittedTestNanoHostOwner(coreDb)!;
      const originalHarnessLifecycle = admittedOwner.harnessLifecycle.bind(admittedOwner);
      const atomicReleaseSpy = vi
        .spyOn(admittedOwner, 'harnessLifecycle')
        .mockImplementation(async (input) => {
          const result = await originalHarnessLifecycle(input);
          if (input.kind === 'sandbox.remove-by-binding' && result === 'released') {
            const releasedBinding = selected
              ? await readFactoryStorageBinding(coreDb, selected.storageRef)
              : null;
            atomicReleases.push({
              sandboxBindingRef: input.sandboxBindingRef,
              proof: input.proof,
              releasedBinding,
            });
          }
          return result;
        });
      const collected = Promise.withResolvers<void>();
      const proceed = Promise.withResolvers<void>();
      const collect = backend.collectTranscript.bind(backend);
      const collection = vi
        .spyOn(backend, 'collectTranscript')
        .mockImplementation(async (...args) => {
          const transcript = await collect(...args);
          collected.resolve();
          await proceed.promise;
          return transcript;
        });
      const joins: Array<() => Promise<void>> = [];
      const entries: ReturnType<typeof createSchedulerAdmissionEntry>[] = [];
      const receipts: ReturnType<FsStore['getCommandRequest']>[] = [];
      const scope = { workspaceId, threadId, actorId: ownerUserId };
      /** Creates queue state through its native owner before the existing Turn/receipt publication. */
      const createAdmission = async ({
        text,
        ...input
      }: Omit<Extract<CoreSchedulerInput, { mode: 'create' }>['entry'], 'inputRef'> & {
        text: string;
      }) => {
        const inputRef = await stageSchedulerStartInput(
          coreDb.dataRoot,
          input,
          input.requestId ?? input.queueEntryId,
          text
        );
        const result = await admitCoreScheduler(coreDb, {
          mode: 'create',
          entry: { ...input, inputRef },
        });
        if (result.kind !== 'queue') throw new Error('Expected a native scheduler queue entry.');
        return result.entry;
      };
      let priorPackage: AgentEnvironmentPackage | undefined;
      let predecessor: ReturnType<typeof threadProof> | undefined;
      let selected: ReturnType<typeof getWorkerStorageBinding> | undefined;
      let choice: Extract<SchedulerWorkerStorageChoice, { kind: 'selected' }> | undefined;
      let pendingAdmission: ReturnType<typeof native.admitTurn> | undefined;
      try {
        for (const [index, label] of ['a', 'b'].entries()) {
          const launchId = testEntityId('launch', `as_idle_eviction_${label}`);
          const attemptId = testEntityId('attempt', `lease-snapshot_idle_eviction_${label}`);
          const admissionInput = {
            backendId: 'nanohost',
            queueEntryId: `queue:idle-eviction-${label}`,
            requestId: testEntityId('tu', `request_idle_eviction_${label}`).slice(3),
            requestedAgentId: setup.manifest.id,
            workspaceId,
            threadId:
              index && eviction
                ? (await store.createThread(workspaceId, 'Eviction request')).id
                : threadId,
            turnId: testEntityId('tu', `turn_idle_eviction_${label}`),
            text: `Continue retained work ${label}`,
            workerStorageChoice: choice,
            triggerActor: { kind: 'user' as const, id: ownerUserId },
          };
          const entry = await createAdmission(admissionInput);
          await publishFactoryAdmission(store, entry);
          entries.push(entry);
          const receipt = store.getCommandRequest('turn.start', entry.requestId, {
            ...scope,
            threadId: entry.threadId,
          });
          expect(receipt?.response).toEqual({ kind: 'turn', id: entry.turnId });
          receipts.push(receipt);
          if (index) {
            const dispatch = () =>
              runSchedulerDispatchLoop({
                coreDb,
                store,
                turnExecutor: native.executor,
                executionBackend: backend,
                ...readRuntimeConfig(),
                maxDispatches: 1,
                createAttemptId: () => attemptId,
                createLaunchId: () => launchId,
              });
            if (scenario && !eviction) {
              native.peerFaults.closeRefusal = 'cleanup_required';
              if (effectfulClaim) {
                try {
                  await expect(dispatch()).rejects.toMatchObject({ code: 'recovery_required' });
                } finally {
                  if (captureWait) {
                    expect(idleCleanupBeforeCapture).toBeDefined();
                    expect({
                      bridgeClose: effects.filter(({ kind }) => kind === 'bridge.close').length,
                      sandboxDelete: effects.filter(({ kind }) => kind === 'sandbox.delete').length,
                      attachmentRelease: release.mock.calls.length + atomicReleases.length,
                      successorStart: commands.mock.calls.filter(
                        ([command]) =>
                          command.operation === 'turn.start' && command.body.turnId === entry.turnId
                      ).length,
                    }).toEqual({
                      bridgeClose: 0,
                      sandboxDelete: 0,
                      attachmentRelease: 0,
                      successorStart: 0,
                    });
                    expect(readIdleCleanupExecutions()).toEqual(idleCleanupBeforeCapture);
                  }
                }
                expect(incomingIntent).toMatch(/^[0-9a-f]{64}$/);
                expect(effects.some(({ requestId }) => requestId === incomingIntent)).toBe(false);
                const uncertain = attempts.requireSchedulerExecutionAttempt(coreDb, attemptId);
                expect(uncertain).toMatchObject({
                  phase: 'closing',
                  disposition: 'unknown',
                  operationId: incomingIntent,
                  deadline: null,
                });
                expect(attempts.isSchedulerExecutionBusyRefusal(uncertain)).toBe(false);
                expect(attempts.listSchedulerExecutionAttemptsForTurn(coreDb, entry)).toHaveLength(
                  1
                );
                expect(store.getTurnById(entry.turnId)).toMatchObject({
                  status: 'failed',
                  error: { code: 'worker_preparation_failed' },
                });
                expect(store.getTurnById(entries[0]!.turnId).status).toBe('completed');
                expect(originalLaunch(coreDb, entries[0]!)).toMatchObject({
                  launchId: predecessor!.launchId,
                  retainedStorage: predecessor!.retainedStorage,
                });
                expect(await readFactoryStorageBinding(coreDb, choice!.storageRef)).toEqual(
                  selected
                );
                expect(
                  readTestEvidence(coreDb, (sqlite) =>
                    sqlite.prepare('SELECT drain_state FROM harness_instance_records').all()
                  )
                ).toEqual([{ drain_state: 'draining' }]);
                expect(
                  readTestEvidence(coreDb, (sqlite) =>
                    sqlite
                      .prepare(
                        'SELECT drain_state FROM sandbox_runtime_records WHERE sandbox_binding_ref = ?'
                      )
                      .get(selected!.currentSandboxBindingRef)
                  )
                ).toEqual({ drain_state: 'draining' });
                expect(release).not.toHaveBeenCalled();
                expect(atomicReleases).toHaveLength(0);
                const closes = commands.mock.calls
                  .map(([command]) => command)
                  .filter((command) => command.operation === 'session.close');
                expect(closes).toHaveLength(1);
                expect(
                  results.mock.calls.find(
                    ([result]) => result.operationId === closes[0]!.operationId
                  )?.[0]
                ).toMatchObject({
                  disposition: 'refused',
                  body: { reasonCode: 'cleanup_required' },
                });
                expect(
                  commands.mock.calls
                    .filter(([command]) => command.operation === 'turn.start')
                    .map(([command]) => command.body.turnId)
                ).toEqual([entries[0]!.turnId]);
                const before = [effects.length, commands.mock.calls.length];
                expect(
                  (
                    await runSchedulerDispatchLoop({
                      coreDb,
                      store,
                      turnExecutor: native.executor,
                      executionBackend: backend,
                      ...readRuntimeConfig(),
                    })
                  ).startedTurns
                ).toEqual([]);
                expect([effects.length, commands.mock.calls.length]).toEqual(before);
                expect(attempts.requireSchedulerExecutionAttempt(coreDb, attemptId)).toEqual(
                  uncertain
                );
                for (const [i, original] of entries.entries()) {
                  expect(
                    store.getCommandRequest('turn.start', original.requestId, {
                      ...scope,
                      threadId: original.threadId,
                    })
                  ).toEqual(receipts[i]);
                }
                return;
              }
            }
            if (eviction) {
              native.peerFaults.closeRefusal =
                scenario === 'eviction-live-cleanup' ? 'conflict' : 'cleanup_required';
              if (deleteFails || scenario === 'eviction-live-cleanup') {
                if (scenario === 'eviction-live-cleanup') {
                  // The predecessor Sandbox is not in this process table. The new Turn queues
                  // occupied; the live cleanup conflict is not attempted.
                  expect(await dispatch()).toMatchObject({
                    startedTurns: [],
                    terminalResult: { status: 'queued', reason: 'backend-busy' },
                  });
                  expect(
                    attempts.isSchedulerExecutionBusyRefusal(
                      attempts.requireSchedulerExecutionAttempt(coreDb, attemptId)
                    )
                  ).toBe(true);
                  expect(store.getTurnById(entry.turnId).status).toBe('pending');
                  expect(await readFactoryStorageBinding(coreDb, choice!.storageRef)).toEqual(
                    selected
                  );
                  expect(effects.filter((effect) => effect.kind === 'sandbox.delete')).toEqual([]);
                  expect(effects.filter((effect) => effect.kind === 'sandbox.create')).toHaveLength(
                    1
                  );
                  expect(release).not.toHaveBeenCalled();
                  expect(atomicReleases).toHaveLength(0);
                  expect(originalLaunch(coreDb, entries[0]!)).toMatchObject({
                    launchId: predecessor!.launchId,
                    retainedStorage: predecessor!.retainedStorage,
                  });
                  return;
                }
                expect(await dispatch()).toMatchObject({
                  startedTurns: [],
                  terminalResult: { status: 'queued', reason: 'backend-busy' },
                });
                expect(
                  attempts.isSchedulerExecutionBusyRefusal(
                    attempts.requireSchedulerExecutionAttempt(coreDb, attemptId)
                  )
                ).toBe(true);
                expect(store.getTurnById(entry.turnId).status).toBe('pending');
                expect(store.getTurnLineage(store.getTurnById(entry.turnId))?.launchId).toBeNull();
                const retained = (await readFactoryStorageBinding(coreDb, choice!.storageRef))!;
                expect.soft(retained).toMatchObject({
                  storageRef: selected!.storageRef,
                  targets: selected!.targets,
                  attachmentGeneration: selected!.attachmentGeneration,
                  currentWorkSlotRef: selected!.currentWorkSlotRef,
                  currentSandboxBindingRef: selected!.currentSandboxBindingRef,
                  state: 'attached',
                });
                expect(failedDeletes).toHaveLength(1);
                expect
                  .soft(
                    readTestEvidence(coreDb, (sqlite) =>
                      sqlite
                        .prepare(
                          'SELECT lifecycle_state FROM sandbox_runtime_records WHERE sandbox_binding_ref = ?'
                        )
                        .pluck()
                        .get(selected!.currentSandboxBindingRef)
                    )
                  )
                  .toMatch(/^(closing|lost)$/);
                expect(release).not.toHaveBeenCalled();
                expect(atomicReleases).toHaveLength(0);
                expect(originalLaunch(coreDb, entries[0]!)).toMatchObject({
                  launchId: predecessor!.launchId,
                  retainedStorage: predecessor!.retainedStorage,
                });
                expect(
                  commands.mock.calls.filter(([command]) => command.operation === 'session.close')
                ).toHaveLength(1);
                const close = commands.mock.calls.find(
                  ([command]) => command.operation === 'session.close'
                )![0];
                expect(close.body.launchId).toBe(predecessor!.launchId);
                expect(results.mock.calls.at(-1)?.[0]).toMatchObject({
                  harnessInstanceId: close.harnessInstanceId,
                  operationId: close.operationId,
                  sequence: close.sequence,
                  disposition: 'refused',
                  body: { reasonCode: 'cleanup_required' },
                });
                expect(
                  commands.mock.calls
                    .filter(([command]) => command.operation === 'turn.start')
                    .map(([command]) => command.body.turnId)
                ).toEqual([entries[0]!.turnId]);
                const before = [effects.length, commands.mock.calls.length];
                expect(
                  (
                    await runSchedulerDispatchLoop({
                      coreDb,
                      store,
                      turnExecutor: native.executor,
                      executionBackend: backend,
                      ...readRuntimeConfig(),
                    })
                  ).startedTurns
                ).toEqual([]);
                expect([effects.length, commands.mock.calls.length]).toEqual(before);
                expect(await readFactoryStorageBinding(coreDb, choice!.storageRef)).toEqual(
                  retained
                );
                expect(failedDeletes).toHaveLength(1);
                expect(effects.filter((effect) => effect.kind === 'sandbox.create')).toHaveLength(
                  1
                );
                expect(effects.filter((effect) => effect.kind === 'sandbox.delete')).toHaveLength(
                  0
                );
                for (const [i, original] of entries.entries()) {
                  expect(
                    store.getCommandRequest('turn.start', original.requestId, {
                      ...scope,
                      threadId: original.threadId,
                    })
                  ).toEqual(receipts[i]);
                }
                return;
              }
            }
          }
          pendingAdmission = native.admitTurn(entry, {
            attemptId,
            launchId,
            candidateLaunchId: launchId,
          });
          const admitted = await pendingAdmission;
          joins.push(admitted.cleanup);
          pendingAdmission = undefined;
          const current = originalLaunch(coreDb, entry);
          expect(current.launchId).toBe(launchId);
          expect((await readFactoryResidentWorker(coreDb, entry))?.nativeHandleDigest).toBe(
            !index || eviction ? null : 'a'.repeat(64)
          );
          if (!index) {
            priorPackage = admitted.pkg;
            selected = (await readFactoryStorageBinding(
              coreDb,
              current.retainedStorage!.storageRef
            ))!;
            expect(selected).toMatchObject({
              state: 'attached',
              currentWorkSlotRef: workerStorageDefaultWorkSlotRef(workspaceId, threadId),
            });
            choice = {
              kind: 'selected',
              storageRef: selected.storageRef,
              expectedRevision: selected.revision,
              reuseWorkSlotRef: current.retainedStorage!.workSlotRef,
              purpose: 'work',
              goalId: null,
              taskId: null,
            };
            const incoming = () =>
              productOwners.startProductTurn({
                coreDb,
                store,
                snapshot: readRuntimeConfig(),
                turnExecutor: native.executor,
                providerCredentialResolver: () => null,
                workerPlacement: 'remote',
                triggerActor: entry.triggerActor,
                input: {
                  workspaceId,
                  threadId,
                  requestId: testEntityId('tu', 'request_idle_eviction_b').slice(3),
                  input: 'Continue retained work b',
                  agentId: setup.manifest.id,
                },
              });
            // Protocol, Turn Semantics: reject same-Thread input before creating a second nonterminal Turn.
            const beforeBusy = effects.length;
            await expect(incoming()).rejects.toMatchObject({ code: 'thread_busy' });
            expect(effects).toHaveLength(beforeBusy);
            const completing = admitted.complete();
            await Promise.race([collected.promise, admitted.execution]);
            const beforeCollectingBusy = effects.length;
            await expect(incoming()).rejects.toMatchObject({ code: 'thread_busy' });
            expect(effects).toHaveLength(beforeCollectingBusy);
            expect(store.listThreadTurns(workspaceId, threadId).map((turn) => turn.id)).toEqual([
              entry.turnId,
            ]);
            expect(effects.filter((effect) => effect.kind === 'sandbox.delete')).toHaveLength(0);
            proceed.resolve();
            await completing;
            predecessor = threadProof(coreDb, entry)!;
            expect(predecessor.nativeHandleDigest).toBe('a'.repeat(64));
            expect(await readFactoryStorageBinding(coreDb, choice.storageRef)).toEqual(selected);
            setup = setupFor('2');
            const resident = await readFactoryResidentWorker(coreDb, entry);
            const before = [effects.length, commands.mock.calls.length];
            const stale = await createAdmission({
              ...admissionInput,
              queueEntryId: 'queue:idle-eviction-stale',
              requestId: testEntityId('tu', 'request_idle_eviction_stale').slice(3),
              turnId: testEntityId('tu', 'turn_idle_eviction_stale'),
              workerStorageChoice: { ...choice, expectedRevision: selected.revision - 1 },
            });
            await publishFactoryAdmission(store, stale);
            const staleAttemptId = testEntityId('attempt', 'idle_eviction_stale');
            const staleDispatch = runSchedulerDispatchLoop({
              coreDb,
              store,
              turnExecutor: native.executor,
              executionBackend: backend,
              ...readRuntimeConfig(),
              maxDispatches: 1,
              createAttemptId: () => staleAttemptId,
              createLaunchId: () => testEntityId('launch', 'idle_eviction_stale'),
            });
            await expect(staleDispatch).rejects.toBeInstanceOf(
              storageOwners.WorkerStorageBindingError
            );
            await expect(staleDispatch).rejects.toMatchObject({ code: 'revision_conflict' });
            expect(attempts.requireSchedulerExecutionAttempt(coreDb, staleAttemptId)).toMatchObject(
              {
                queueEntryId: stale.queueEntryId,
                turnId: stale.turnId,
                phase: 'closed',
                operationId: null,
              }
            );
            expect(store.getTurnById(stale.turnId)).toMatchObject({
              status: 'failed',
              error: { code: 'worker_preparation_failed' },
            });
            expect([effects.length, commands.mock.calls.length]).toEqual(before);
            expect(await readFactoryResidentWorker(coreDb, entry)).toEqual(resident);
            expect(await readFactoryStorageBinding(coreDb, choice.storageRef)).toEqual(selected);
          } else {
            const reattached = (await readFactoryStorageBinding(
              coreDb,
              current.retainedStorage!.storageRef
            ))!;
            expect(
              effects.filter((effect) => effect.kind === 'sandbox.create').at(-1)!.input.storage
            ).toMatchObject({
              storageRef: reattached.storageRef,
              attachmentGeneration: reattached.attachmentGeneration,
              targets: reattached.targets
                .filter(({ active }) => active)
                .map(({ target, volumeRef }) => ({ target, volumeRef })),
            });
            expect(current.retainedStorage).toEqual({
              ...predecessor!.retainedStorage,
              attachmentGeneration: reattached.attachmentGeneration,
            });
            expect((await readFactoryResidentWorker(coreDb, entries[0]!))?.id).not.toBe(
              predecessor!.launchId
            );
            expect(atomicReleases).toHaveLength(1);
            expect(atomicReleases[0]!.sandboxBindingRef).toBe(selected!.currentSandboxBindingRef);
            expect(atomicReleases[0]!.proof).toMatchObject({
              hostDeleteReceipt: { state: 'deleted' },
              storageInspectionRequestId: expect.any(String),
              workspaceCleanupReceipts: expect.any(Array),
            });
            const released = atomicReleases[0]!.releasedBinding!;
            expect(released).toMatchObject({
              state: 'idle',
              currentSandboxBindingRef: null,
              targets: selected!.targets,
              attachmentGeneration: selected!.attachmentGeneration,
              revision: selected!.revision + 1,
            });
            expect(reattached).toMatchObject({
              state: 'attached',
              storageRef: selected!.storageRef,
              targets: selected!.targets,
              attachmentGeneration: selected!.attachmentGeneration + 1,
              currentWorkSlotRef: predecessor!.retainedStorage!.workSlotRef,
            });
            expect(reattached.revision).toBeGreaterThan(released.revision);
            expect(
              readTestEvidence(coreDb, (sqlite) =>
                getWorkerStorageBindingForSandbox(
                  { sqlite },
                  {
                    sandboxBindingRef: selected!.currentSandboxBindingRef!,
                  }
                )
              )
            ).toBeNull();
            expect(
              readTestEvidence(coreDb, (sqlite) =>
                getWorkerStorageBindingForSandbox(
                  { sqlite },
                  {
                    sandboxBindingRef: reattached.currentSandboxBindingRef!,
                  }
                )
              )
            ).toEqual(reattached);
            await admitted.complete();
            expect(threadProof(coreDb, entry)?.nativeHandleDigest).toBe('a'.repeat(64));
          }
          expect(store.getTurnById(entry.turnId).status).toBe('completed');
          expect(originalLaunch(coreDb, entry).launchId).toBe(launchId);
          expect(attempts.requireSchedulerExecutionAttempt(coreDb, attemptId)).toMatchObject({
            phase: 'closed',
            inputRef: admitted.pkg.snapshotId,
            fenceRef: expect.any(String),
          });
          expect(native.executor.releaseResults.at(-1)).toMatchObject({
            attemptId,
            state: 'released',
            inputRef: admitted.pkg.snapshotId,
            fenceRef: expect.any(String),
          });
        }
        expect(originalLaunch(coreDb, entries[0]!)).toMatchObject({
          launchId: predecessor!.launchId,
          retainedStorage: predecessor!.retainedStorage,
        });
        const actual = commands.mock.calls.map(([command]) => command);
        const opens = actual.filter((command) => command.operation === 'session.open');
        expect(opens.map((command) => command.body.resume)).toEqual([
          null,
          eviction
            ? null
            : { locator: predecessor!.launchId, digest: predecessor!.nativeHandleDigest },
        ]);
        const close = actual.find((command) => command.operation === 'session.close')!;
        expect(
          results.mock.calls
            .map(([result]) => result)
            .find((result) => result.operationId === close.operationId)
        ).toMatchObject(
          scenario
            ? { disposition: 'refused', body: { reasonCode: 'cleanup_required' } }
            : {
                disposition: 'succeeded',
                body: { state: 'closed', privateState: 'absent', childState: 'absent' },
              }
        );
        expect(actual.filter((command) => command.operation === 'session.close')).toHaveLength(1);
        expect(actual.indexOf(close)).toBeLessThan(actual.indexOf(opens[1]!));
        expect(opens[1]!.body.harnessHandleId).not.toBe(opens[0]!.body.harnessHandleId);
        expect(effects.filter((effect) => effect.kind === 'sandbox.delete')).toHaveLength(1);
        const creates = effects.filter((effect) => effect.kind === 'sandbox.create');
        expect(creates).toHaveLength(2);
        expect(effects.findIndex((effect) => effect.kind === 'sandbox.delete')).toBeLessThan(
          effects.indexOf(creates[1]!)
        );
        const after = effects.length;
        expect(
          (
            await runSchedulerDispatchLoop({
              coreDb,
              store,
              turnExecutor: native.executor,
              executionBackend: backend,
              ...readRuntimeConfig(),
            })
          ).startedTurns
        ).toEqual([]);
        expect(effects).toHaveLength(after);
        expect(commands.mock.calls.length).toBe(actual.length);
        expect(
          commands.mock.calls
            .map(([command]) => command)
            .filter((command) => command.operation === 'turn.start')
            .map((command) => command.body.turnId)
        ).toEqual(entries.slice(0, 2).map((entry) => entry.turnId));
        for (const [index, entry] of entries.entries()) {
          expect(
            store.getCommandRequest('turn.start', entry.requestId, {
              ...scope,
              threadId: entry.threadId,
            })
          ).toEqual(receipts[index]);
        }
        expect(await readFactoryResidentWorker(coreDb, entries.at(-1)!)).toMatchObject({
          id: opens[1]!.body.launchId,
          occupiedTurnId: null,
        });
      } finally {
        try {
          proceed.resolve();
          if (pendingAdmission) {
            await pendingAdmission.then(
              (admitted) => admitted.cleanup(),
              () => undefined
            );
          }
          captureWait?.mockRestore();
          for (const join of joins) await join();
          collection.mockRestore();
          continuity?.mockRestore();
          release.mockRestore();
          atomicReleaseSpy.mockRestore();
          commands.mockRestore();
          results.mockRestore();
          await native.restore();
          coreDb.sqlite.close();
        } finally {
          for (const { actual, expected } of retirementObservations) {
            expect(actual).toMatchObject(expected);
          }
        }
      }
    },
    60_000
  );

  it.each(['missing', 'fresh', 'different-storage', 'different-slot'])(
    'refuses continuation before planning or effects when attachment choice is $0',
    async (violation) => {
      const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-governance-choice-'));
      const coreDb = createTestCoreDb(dataRoot);
      ensureLocalUser(coreDb);
      onTestFinished(async () => {
        await shutdownControlStoreWorkerClient();
        closeTestCoreDb(coreDb);
        rmSync(dataRoot, { force: true, recursive: true });
      });

      const store = await createDemoStore({ dataRoot });
      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId: LOCAL_USER_ID,
        workspaceId: DEFAULT_WORKER_WORKSPACE_ID,
      });
      const predecessorId = testEntityId('launch', 'as_choice_predecessor');
      const retainedStorage = {
        storageRef: 'wst_00000000-0000-7ac8-9f6c-13552db6aa87',
        workSlotRef: 'slot-exact',
      };
      const predecessor = await recordEarlierWorkerRun(coreDb, store, predecessorId, {
        digest: 'a'.repeat(64),
        storage: retainedStorage,
      });
      if (violation === 'missing') {
        const db = openTestWorkspaceDb(coreDb);
        try {
          expect(
            db.sqlite
              .prepare(
                "UPDATE lifecycle_original_commits SET intent_json=json_remove(intent_json,'$.launch.retainedStorage') WHERE request_id=? AND edge_id='T1' AND object_name='Turn'"
              )
              .run(predecessor.turnId).changes
          ).toBe(1);
        } finally {
          closeTestCoreDb(db);
        }
      }
      const backend = new FakeWorkerGovernanceBackend();
      const inspect = vi.fn(async () => 'absent' as const);
      Object.assign(backend, { prepareHarnessContinuity: inspect });
      const executor = new WorkerGovernanceTurnExecutor({
        now: () => new Date().toISOString(),
        backend,
        coreDb,
        readNanoHostEnvironment: (
          await admitTestNativeEnvironmentForRoot(coreDb, createTestAgentSetup().manifest)
        ).value.owner.readSnapshot,
      });
      const turn = await createAssignedTurn(
        store,
        DEFAULT_WORKER_WORKSPACE_ID,
        DEFAULT_WORKER_THREAD_ID,
        'Continue'
      );
      const workerStorageChoice =
        violation === 'missing'
          ? undefined
          : violation === 'fresh'
            ? { kind: 'fresh' as const, goalId: null, taskId: null }
            : {
                kind: 'selected' as const,
                purpose: 'work' as const,
                goalId: null,
                taskId: null,
                expectedRevision: 7,
                storageRef:
                  violation === 'different-storage'
                    ? 'wst_00000000-0000-72b5-8dfe-61bf01a36ec3'
                    : retainedStorage.storageRef,
                reuseWorkSlotRef:
                  violation === 'different-slot' ? 'different' : retainedStorage.workSlotRef,
              };
      await expect(
        executor.prepareLaunchForTurn(store, {
          agentSetup: createTestAgentSetup(),
          freshLaunchId: testEntityId('launch', 'as_choice_next'),
          requestId: null,
          turn,
          turnInput: 'Continue',
          workspaceCwd: null,
          workspaceRoots: [],
          ...(workerStorageChoice ? { workerStorageChoice } : {}),
        })
      ).rejects.toMatchObject({
        code: violation === 'missing' ? 'recovery_required' : 'worker_storage_choice_conflict',
      });
      expect(inspect).not.toHaveBeenCalled();
      expect(backend.calls).toEqual([]);
      if (violation !== 'missing') {
        expect(reportedLaunch(coreDb, turn.threadId)?.nativeHandleDigest).toBe('a'.repeat(64));
      }
    }
  );
});
