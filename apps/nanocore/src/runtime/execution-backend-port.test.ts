import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDefaultWorkerControlGateway } from '../app.js';
import { commandRequestExpiresAt, commandRequestKey } from '../lib/store.js';
import { ProviderRegistry } from '../providers/registry.js';
import {
  type CoreSchedulerQueueEntry,
  cancelSchedulerAdmissionEntry,
  createSchedulerAdmissionEntry,
  listQueuedSchedulerAdmissionEntries,
  requireSchedulerAdmissionEntry,
} from '../scheduler-records.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import * as dbOwner from '../storage/db.js';
import { openCoreDb } from '../storage/db.js';
import { applyMigrations } from '../storage/migrate.js';
import {
  testNanoHostRecoveryJoins,
  testWorkerExecutorNanoHostJoins,
} from '../test-support/admitted-nanohost.js';
import {
  createTestAgentSetup,
  createTestGatewayConfig,
} from '../test-support/agent-environment.js';
import { controlWorkerRequest } from '../test-support/control-native-transport.js';
import { createDemoStore } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import {
  admitTestNativeEnvironmentForRoot,
  recordTestNativeRuntimeTarget,
} from '../test-support/native-environment.js';
import { TEST_WORKER_RELEASE_IDENTITY } from '../test-support/release-identity.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import * as attemptRecords from './execution-attempt-records.js';
import { requireSchedulerExecutionAttempt } from './execution-attempt-records.js';
import * as executionAttempts from './execution-attempts.js';
import { createExecutionStepJournalReader } from './execution-journal.js';
import { commandInputHash } from './idempotent-command.js';
import {
  NanoHostEffectNotEnqueuedError,
  type NanoHostSessionDispatch,
  type NanoHostSessionEffectRequest,
} from './nanohost-session-dispatch.js';
import {
  type RunSchedulerDispatchLoopInput,
  runSchedulerDispatchLoop,
} from './scheduler-dispatch-loop.js';
import { stageSchedulerStartInput } from './scheduler-input-staging.js';
import {
  type RunSchedulerRestartRecoveryInput,
  runSchedulerRecoveryMaintenance,
  runSchedulerRestartRecovery,
} from './scheduler-restart-recovery.js';
import { createConfiguredWorkerLifecycleRuntime } from './turn-executor-factory.js';
import { WorkerControlGateway } from './worker-control-gateway.js';
import type { WorkerGovernanceBackend } from './worker-governance-backend.js';
import { WorkerGovernanceTurnExecutor } from './worker-governance-turn-executor.js';
import * as workerTurnFailure from './worker-turn-failure.js';

/** Semantic correlation at the four-operation port; physical proof is deliberately opaque. */
interface Correlation {
  readonly attemptId: string;
  readonly backendId: string;
  readonly bindingRef: string | null;
  readonly inputRef: string;
  readonly operationId: string;
}

/** A test-only backend observation; no NanoHost proof fields or process keys exist here. */
interface Observation extends Correlation {
  readonly disposition: 'not_accepted' | 'accepted' | 'unknown';
  readonly execution: 'pending' | 'running' | 'terminal' | 'unknown';
  readonly fenceRef: string | null;
  readonly outcomeRef: string | null;
}

/** Observes the attempt at actual backend call time, including the before-call uncertainty commit. */
function attempts(db: ReturnType<typeof openCoreDb>): Record<string, unknown>[] {
  const exists = db.sqlite
    .prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='scheduler_execution_attempts'"
    )
    .get();
  if (!exists) return [];
  const rows = db.sqlite
    .prepare('SELECT * FROM scheduler_execution_attempts ORDER BY rowid')
    .all() as Record<string, unknown>[];
  // The backend, outcome and fence are no longer attempt columns; read them from their owners
  // through the production attempt projection.
  return rows.map((row) => {
    const projected = requireSchedulerExecutionAttempt(db, String(row.attempt_id));
    return {
      ...row,
      backend_id: projected.backendId,
      outcome_ref: projected.outcomeRef,
      fence_ref: projected.fenceRef,
    };
  });
}

/** The production Native backend id; admitted Native materialization requires it on the attempt. */
const FIXTURE_BACKEND_ID = 'nanohost';

/** Composes the real queue, dispatch, Store and maintenance with an external-effect double. */
async function fixture(
  disposition: Observation['disposition'] = 'accepted',
  _placement: 'local' | 'remote' = 'local',
  holdSubmitResponse = false,
  options: {
    readonly cancelWithoutFence?: boolean;
    readonly lateCreate?: boolean;
    readonly useRootDeploymentForTarget?: boolean;
  } = {}
) {
  const db = openCoreDb(mkdtempSync(join(tmpdir(), 'route-b-port-')));
  applyMigrations(db);
  ensureLocalUser(db);
  const store = await createDemoStore({ dataRoot: db.dataRoot });
  recordWorkspaceOwnerMembership({
    coreDb: db,
    workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
  });

  const setup = createTestAgentSetup();
  const nanoHostStorage = await admitTestNativeEnvironmentForRoot(db, setup.manifest);
  const snapshots: Record<string, unknown>[][] = [];
  const effectCalls: Correlation[] = [];
  const nativeStarts: Correlation[] = [];
  let physicalCapacityAvailable = true;
  let submitted = Promise.withResolvers<void>();
  let lostSubmitHeld = false;
  const submitResponse = Promise.withResolvers<void>();
  const dispatchErrors: unknown[] = [];
  // Admitted Native submission checks the attempt's real journal clock, so the fixture clock is real
  // and records its readings for the exact-budget assertion.
  const clockReadings: number[] = [];
  const clock = () => {
    const reading = Date.now();
    clockReadings.push(reading);
    return new Date(reading).toISOString();
  };
  const observations = new Map<string, Observation | null>();
  const port = {
    id: FIXTURE_BACKEND_ID,
    submit: vi.fn(async (input: Correlation & { readonly deadline: string }) => {
      snapshots.push(attempts(db));
      effectCalls.push(input);
      const result = physicalCapacityAvailable ? disposition : 'not_accepted';
      if (result !== 'not_accepted') nativeStarts.push(input);
      const reply = {
        ...input,
        disposition: result,
        execution: result === 'accepted' ? 'pending' : 'unknown',
        fenceRef: null,
        outcomeRef: null,
      };
      // A held external response leaves the real before-call unknown intent open.
      // Exact inspect stays null until that reply is delivered.
      submitted.resolve();
      if (holdSubmitResponse && !(options.lateCreate && lostSubmitHeld)) {
        lostSubmitHeld = true;
        await submitResponse.promise;
      }
      observations.set(input.attemptId, reply);
      return reply;
    }),
    inspect: vi.fn(async (input: Correlation): Promise<Observation | null> => {
      return observations.get(input.attemptId) ?? null;
    }),
    cancel: vi.fn(
      async (input: Correlation): Promise<Observation> => ({
        ...input,
        disposition: options.cancelWithoutFence ? 'unknown' : 'accepted',
        execution: 'unknown',
        fenceRef: null,
        outcomeRef: null,
      })
    ),
    release: vi.fn(async (input: Correlation) => ({
      ...input,
      state: 'pending' as const,
      fenceRef: null,
    })),
  };
  // Production owns the preparation, effect-capable operation record, and submission crossing.
  // The double owns only external backend behavior; it never grants Core authority.
  // The RuntimeTarget is retained by the admitted NanoHost owner; the same allocate and ready tuple.
  await recordTestNativeRuntimeTarget(db, 'fixture-target', {
    ...(options.useRootDeploymentForTarget ? {} : { deploymentId: 'fixture-deployment' }),
    identityId: 'fixture-identity',
    allocationAt: '2026-10-06T00:00:00.000Z',
    readyAt: '2026-10-06T00:00:00.000Z',
    physicalEpoch: 'hepoch_019af584-0000-7abc-8123-456789abcdef',
  });
  const controlGateway = createDefaultWorkerControlGateway(db, undefined, nanoHostStorage);
  const cleanupSession = vi.fn(async () => undefined);
  const backend: WorkerGovernanceBackend = {
    ...port,
    describeCapabilities: async () => ({
      kind: 'openshell',
      capabilities: ['container', 'transcript-sink', 'worker-control'],
      dynamicCapabilities: [],
      version: '0.0.63',
    }),
    validatePackage: async () => [],
    prepareHarnessContinuity: async () => 'absent',
    inspectMaterializationCapacity: () =>
      physicalCapacityAvailable ? 'available' : 'capacity-saturated',
    planSession: (aep) => ({
      launchId: aep.scope.launchId,
      packageSnapshotId: aep.snapshotId,
      backendKind: 'openshell',
      backendSessionId: testEntityId('sbxi', aep.scope.launchId),
      deploymentId: 'fixture-deployment',
      runtimeTargetId: 'fixture-target',
      stagingDirectoryRef: `server/runtime/worker-backend-sessions/${aep.snapshotId}`,
      transientProviderInstanceId: null,
    }),
    materialize: async (aep, context) => {
      await context?.beforeMaterialization?.();
      // The external materialization fixture publishes its exact live control registration.
      controlGateway.registerSession(aep);
      return {
        backendKind: 'openshell',
        packageId: aep.packageId,
        packageSnapshotId: aep.snapshotId,
        controlMode: aep.control.mode,
        command: { ...aep.runtime.command },
        workspaceInputs: [],
        requiredCapabilities: aep.backend.requiredCapabilities,
      };
    },
    prepareLaunch: async () => undefined,
    cleanupSession,
    interruptTurn: async () => undefined,
    update: async () => [],
    collectEvidence: async () => [],
    collectWorkspaceChanges: async () => [],
    collectTranscript: async () => ({}),
  };
  const executor = new WorkerGovernanceTurnExecutor({
    ...testWorkerExecutorNanoHostJoins(nanoHostStorage),
    fileAdmission: new FileStorageAdmission(db.dataRoot, () => 0n),
    coreDb: db,
    backend,
    workerControlGateway: controlGateway,
    now: clock,
    awaitWorkerCompletion: () => new Promise(() => {}),
  });
  const providerRegistry = new ProviderRegistry([
    {
      id: 'agent-openrouter',
      displayName: 'Port fixture',
      kind: 'local',
      models: ['openai/gpt-5.2'],
    },
  ]);
  const dispatchInput: RunSchedulerDispatchLoopInput = {
    coreDb: db,
    store,
    turnExecutor: executor,
    agentManifests: [setup.manifest],
    providerRegistry,
    gatewayConfig: createTestGatewayConfig(),
    executionBackend: port,
    maxDispatches: 1,
    now: clock,
  };
  const recoveryInput: RunSchedulerRestartRecoveryInput = {
    store,
    executionBackend: port,
    now: dispatchInput.now!,
    projectRecoveredTurn: async (subject) => ({
      status: store.getTurnById(subject.turnId).status as 'failed',
    }),
  };
  const queue = async (
    suffix: string,
    threadId = 'th_00000000-0000-7000-8000-000000000001',
    workspaceId = 'ws_00000000-0000-7000-8000-000000000001'
  ) => {
    const turnId = testEntityId('tu', `turn_port_${suffix}`);
    const input = {
      requestId: testEntityId('tu', `request_port_${suffix}`).slice(3),
      workspaceId,
      threadId,
      input: 'Execute exactly once.',
      agentId: setup.manifest.id,
    };
    const scope = {
      actorId: 'usr_00000000-0000-7000-8000-000000000001',
      workspaceId: input.workspaceId,
      threadId,
    };
    const createdAt = new Date().toISOString();
    if (threadId !== 'th_00000000-0000-7000-8000-000000000001')
      await store.createThread(workspaceId, suffix, threadId);
    await store.createTurn(
      input.workspaceId,
      threadId,
      input.input,
      { kind: 'user', id: scope.actorId },
      null,
      {
        turnId,
        agentId: input.agentId,
        commandReceipt: {
          key: commandRequestKey('turn.start', input.requestId, scope),
          command: 'turn.start',
          requestId: input.requestId,
          scope,
          inputHash: commandInputHash(input),
          responseKind: 'turn',
          createdAt,
          expiresAt: commandRequestExpiresAt(createdAt),
        },
        status: 'pending',
        executorKind: 'worker',
      }
    );
    const admissionInput: Parameters<typeof createSchedulerAdmissionEntry>[1] & {
      backendId: string;
    } = {
      backendId: port.id,
      queueEntryId: `queue_port_${suffix}`,
      requestId: input.requestId,
      turnId,
      workspaceId: input.workspaceId,
      threadId,
      inputRef: await stageSchedulerStartInput(
        db.dataRoot,
        { workspaceId: input.workspaceId, threadId, turnId },
        input.requestId,
        input.input
      ),
      requestedAgentId: input.agentId,
      triggerActor: { kind: 'user', id: scope.actorId },
      now: dispatchInput.now!,
    };
    return createSchedulerAdmissionEntry(db, admissionInput);
  };
  return {
    db,
    store,
    executor,
    port,
    cleanupSession,
    queue,
    snapshots,
    effectCalls,
    nativeStarts,
    clockReadings,
    setPhysicalCapacityAvailable(available: boolean) {
      physicalCapacityAvailable = available;
    },
    dispatchInput,
    recoveryInput,
    observe(value: Observation | null) {
      const subject = value?.attemptId ?? effectCalls[0]?.attemptId;
      if (subject) observations.set(subject, value);
    },
    dispatchErrors,
    settleSubmitResponse: () => submitResponse.resolve(),
    dispatch: async () => {
      submitted = Promise.withResolvers<void>();
      const dispatched = runSchedulerDispatchLoop(dispatchInput);
      // The real executor waits for detached completion. Observe the production submit without
      // claiming that its still-running invocation or closeout has completed.
      await Promise.race([dispatched.then(() => undefined), submitted.promise]);
      void dispatched.catch((error: unknown) => dispatchErrors.push(error));
    },
    maintain: () => runSchedulerRecoveryMaintenance(db, recoveryInput),
  };
}

// Only the image peer is faulted. The scheduler and admitted owners are the production path.
async function imagePreparationFixture(
  prepareImage: (request: NanoHostSessionEffectRequest) => Promise<unknown>,
  options: {
    readonly useRootDeploymentForTarget?: boolean;
    readonly refuseImageInspection?: true;
  } = {}
) {
  const f = await fixture('accepted', 'local', false, options);
  const setup = createTestAgentSetup({
    requiredCapabilities: ['trusted-worker-inference-relay'],
  });
  const nativeStorage = await admitTestNativeEnvironmentForRoot(f.db, setup.manifest);
  const effects = vi.fn(async (request: NanoHostSessionEffectRequest) => {
    if (request.kind === 'image.inspect' && options.refuseImageInspection)
      throw new Error('The original acquired image could not pass validation.');
    expect(request.kind).toBe('image.acquire');
    return await prepareImage(request);
  });
  const runtime = createConfiguredWorkerLifecycleRuntime({
    releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
    coreDb: f.db,
    store: f.store,
    env: {},
    workerControlGateway: new WorkerControlGateway(),
    // Production joins the admitted NanoHost owner; the fixture runs that configuration.
    nanoHostRecovery: testNanoHostRecoveryJoins(nativeStorage),
    nanoHostSessionDispatch: {
      objectExchange: {
        async runImageObject(call: {
          readonly objectId: string;
          readonly operation: 'image.acquire' | 'image.build' | 'image.inspect';
          readonly spec: Record<string, unknown>;
        }) {
          return effects({
            input: call.spec,
            kind: call.operation,
            requestId: call.objectId,
          } as NanoHostSessionEffectRequest);
        },
        async startSandboxObject() {
          throw new Error('Image preparation admits no startSandboxObject.');
        },
        async stopSandboxObject() {
          throw new Error('Image preparation admits no stopSandboxObject.');
        },
        async awaitSandboxBridgeOpen() {
          throw new Error('Image preparation admits no awaitSandboxBridgeOpen.');
        },
        async closeSandboxBridge() {
          throw new Error('Image preparation admits no closeSandboxBridge.');
        },
        async runStorageObject() {
          throw new Error('Image preparation admits no runStorageObject.');
        },
      },
      async route() {
        throw new Error('No native route.');
      },
    } as unknown as NanoHostSessionDispatch,
  });
  const input = {
    ...f.dispatchInput,
    now: () => new Date().toISOString(),
    agentManifests: [setup.manifest],
    turnExecutor: runtime.turnExecutor,
    executionBackend: runtime.turnExecutor.executionBackend!,
  };
  return { f, effects, input, runtime, nativeStorage };
}

// Read the original Workspace root and its immutable image/release steps under scope admission.
async function readImagePreparationJournal(
  db: ReturnType<typeof openCoreDb>,
  entry: CoreSchedulerQueueEntry
) {
  const workspace = dbOwner.openAdmittedWorkspaceReadDb(db.dataRoot, entry.workspaceId);
  try {
    const rows = workspace.sqlite
      .prepare('SELECT id FROM control_executions WHERE work_id = ?')
      .all(entry.turnId) as { id: string }[];
    expect(rows).toHaveLength(1);
    const ref = {
      owner: { kind: 'workspace' as const, workspaceId: entry.workspaceId },
      executionId: rows[0]!.id,
    };
    const reader = createExecutionStepJournalReader(workspace, ref.owner);
    return { root: await reader.readExecution(ref), steps: await reader.readEndedSteps(ref) };
  } finally {
    workspace.sqlite.close();
  }
}

describe('execution backend port through real Core coordination', () => {
  it('keeps a lost-authority claim refusal while an unresolved writer holds the Workspace', async () => {
    const f = await fixture('unknown', 'local', true);
    f.port.cancel.mockImplementation(async (correlation) => ({
      ...correlation,
      disposition: 'unknown',
      execution: 'unknown',
      fenceRef: null,
      outcomeRef: null,
    }));
    const post = Worker.prototype.postMessage;
    let revoked = false;
    let revocationFault: unknown;
    const requests = vi.spyOn(Worker.prototype, 'postMessage');
    try {
      // A's submitted attempt holds the Workspace. Its unknown submit response keeps that hold.
      await f.queue('authority-holder');
      await f.dispatch();
      const holder = f.effectCalls[0]!;
      f.settleSubmitResponse();
      await vi.waitFor(() =>
        expect(attempts(f.db).find((row) => row.attempt_id === holder.attemptId)?.phase).toBe(
          'closing'
        )
      );
      const b = await f.queue('authority-lost', 'th_00000000-0000-7a11-83a9-10eb8b40019b');
      const admission = requireSchedulerAdmissionEntry(f.db, b.queueEntryId);
      // Main selected B under its current authority. The responsible User is disabled before Core
      // decides B's claim, so Core refuses B for lost authority while A still holds the Workspace.
      // The claim request is posted after that commit. The Worker can hold the Core write lock, so
      // the revocation retries a busy lock without blocking Main.
      const revoke = async () => {
        for (;;) {
          try {
            f.db.sqlite
              .prepare("UPDATE users SET status = 'disabled', disabled_at = ? WHERE id = ?")
              .run(new Date().toISOString(), 'usr_00000000-0000-7000-8000-000000000001');
            return;
          } catch (error) {
            if (!(error instanceof Error && 'code' in error && error.code === 'SQLITE_BUSY')) {
              revocationFault = error;
              return;
            }
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
        }
      };
      requests.mockImplementation(function (
        this: Worker,
        ...args: Parameters<Worker['postMessage']>
      ) {
        const message: unknown = controlWorkerRequest(args[0]);
        if (
          revoked === false &&
          typeof message === 'object' &&
          message !== null &&
          'operation' in message &&
          message.operation === 'execution-attempt' &&
          'input' in message &&
          typeof message.input === 'object' &&
          message.input !== null &&
          'kind' in message.input &&
          message.input.kind === 'create'
        ) {
          revoked = true;
          void revoke().then(() => post.apply(this, args));
          return;
        }
        return post.apply(this, args);
      });
      const dispatched = f.dispatch().then(
        () => undefined,
        (error: unknown) => error
      );
      const outcome = await dispatched;
      expect(revoked).toBe(true);
      expect(revocationFault).toBeUndefined();
      expect(outcome).toBeInstanceOf(Error);
      expect((outcome as Error).message).toBe(
        'The exact queued admission is no longer dispatchable.'
      );
      expect(
        attempts(f.db).find((row) => row.attempt_id === holder.attemptId)?.phase,
        'A still holds the Workspace when Main handles the refusal.'
      ).toBe('closing');
      expect(attempts(f.db).filter((row) => row.turn_id === b.turnId)).toEqual([]);
      expect(requireSchedulerAdmissionEntry(f.db, b.queueEntryId)).toEqual(admission);
      expect(f.port.submit).toHaveBeenCalledOnce();
    } finally {
      requests.mockRestore();
      f.db.sqlite.close();
    }
  });

  it('releases a consumed original image result after read-only image validation fails', async () => {
    const { f, effects, input } = await imagePreparationFixture(
      async () => ({ digest: `sha256:${'a'.repeat(64)}` }),
      { refuseImageInspection: true }
    );
    try {
      const first = await f.queue('native-first');
      await expect(runSchedulerDispatchLoop(input)).rejects.toThrow(
        'The original acquired image could not pass validation.'
      );
      expect(effects.mock.calls.map(([request]) => request.kind)).toEqual([
        'image.acquire',
        'image.inspect',
      ]);
      const attempt = requireSchedulerExecutionAttempt(f.db, String(attempts(f.db)[0]!.attempt_id));
      expect(attempt).toMatchObject({
        phase: 'closed',
        operationId: effects.mock.calls[0]![0].requestId,
        fenceRef: expect.any(String),
      });
      const { root, steps } = await readImagePreparationJournal(f.db, first);
      expect(root).toMatchObject({ phase: 'closed', exclusionRefs: [] });
      expect(steps).toContainEqual(
        expect.objectContaining({
          state: 'completed',
          control: expect.objectContaining({
            kind: 'consume-receipt',
            operationId: attempt.operationId,
          }),
        })
      );
    } finally {
      f.db.sqlite.close();
    }
  });

  it('keeps the second FIFO Task sessionless while real NanoHost image acquisition is pending', async () => {
    const held = Promise.withResolvers<void>();
    const { f, effects, input } = await imagePreparationFixture(async () => {
      await held.promise;
      throw new Error('Controlled image refusal after acquisition entry.');
    });
    const first = await f.queue('native-first');
    const second = await f.queue('native-second', testEntityId('th', 'thread_native_second'));
    const preparing = runSchedulerDispatchLoop(input).catch((error: unknown) => error);
    try {
      await vi.waitFor(
        () =>
          expect(effects, JSON.stringify(f.store.getTurnById(first.turnId))).toHaveBeenCalledOnce(),
        { timeout: 2000 }
      );
      expect(attempts(f.db)[0]).toMatchObject({ operation_id: expect.any(String), deadline: null });
      const overlap = await runSchedulerDispatchLoop(input);
      expect(overlap.startedTurns).toEqual([]);
      expect(effects).toHaveBeenCalledOnce();
      expect(f.store.getTurnById(second.turnId)).toMatchObject({ status: 'pending' });
      expect(f.store.getTurnLineage(f.store.getTurnById(second.turnId))?.launchId).toBeNull();
    } finally {
      held.resolve();
      await preparing;
      f.db.sqlite.close();
    }
  });

  it('keeps an unknown image result on its original scope while the next FIFO Task prepares', async () => {
    const { f, effects, input } = await imagePreparationFixture(async () => {
      throw new Error('Controlled image refusal after acquisition entry.');
    });
    try {
      const first = await f.queue('native-first');
      const second = await f.queue('native-second', testEntityId('th', 'thread_native_second'));
      const preparation = await runSchedulerDispatchLoop(input).catch((error: unknown) => error);
      expect(preparation).toBeInstanceOf(Error);
      expect(effects).toHaveBeenCalledOnce();
      expect(requireSchedulerAdmissionEntry(f.db, first.queueEntryId).status).toBe('admitted');
      const [original] = attempts(f.db);
      const attempt = requireSchedulerExecutionAttempt(f.db, String(original?.attempt_id));
      expect(attempt).toMatchObject({
        turnId: first.turnId,
        phase: 'closing',
        disposition: 'unknown',
        outcomeRef: null,
        operationId: effects.mock.calls[0]![0].requestId,
      });
      expect(attempt.bindingRef).toEqual(expect.any(String));
      const journal = await readImagePreparationJournal(f.db, first);
      expect(journal.steps).toContainEqual(
        expect.objectContaining({
          state: 'unknown',
          control: expect.objectContaining({
            kind: 'resolve-setup',
            attemptId: attempt.attemptId,
            operationId: attempt.operationId,
          }),
        })
      );
      expect(journal.root.exclusionRefs).toEqual([attempt.attemptId, attempt.bindingRef]);
      expect(requireSchedulerAdmissionEntry(f.db, second.queueEntryId).status).toBe('queued');

      const secondPreparation = await runSchedulerDispatchLoop(input).catch(
        (error: unknown) => error
      );
      expect(effects, JSON.stringify(secondPreparation)).toHaveBeenCalledTimes(2);
      expect(attempts(f.db)).toHaveLength(2);
      expect(requireSchedulerAdmissionEntry(f.db, second.queueEntryId).status).toBe('admitted');
      expect(attempts(f.db)[1]).toMatchObject({ turn_id: second.turnId });
      expect(requireSchedulerExecutionAttempt(f.db, attempt.attemptId)).toMatchObject({
        phase: 'closing',
        outcomeRef: null,
      });
      expect((await readImagePreparationJournal(f.db, first)).root).toMatchObject({
        ref: journal.root.ref,
        exclusionRefs: journal.root.exclusionRefs,
      });
    } finally {
      f.db.sqlite.close();
    }
  });

  // K8b unit 2 (U2-PRE) owns the proved pre-submit close and exact release.
  it('closes and releases the original preparation after an exact image pre-enqueue refusal', async () => {
    const { f, effects, input } = await imagePreparationFixture(async (request) => {
      expect(request.requestId).toEqual(expect.any(String));
      throw new NanoHostEffectNotEnqueuedError('image.acquire', request.requestId!);
    });
    try {
      const first = await f.queue('native-first');
      const failure = await runSchedulerDispatchLoop(input).catch((error: unknown) => error);
      expect(effects).toHaveBeenCalledOnce();
      expect(attempts(f.db)).toHaveLength(1);
      const attempt = requireSchedulerExecutionAttempt(f.db, String(attempts(f.db)[0]!.attempt_id));
      const { root, steps } = await readImagePreparationJournal(f.db, first);
      expect(failure).toBeInstanceOf(NanoHostEffectNotEnqueuedError);
      expect(steps).toContainEqual(
        expect.objectContaining({
          state: 'failed',
          control: expect.objectContaining({
            kind: 'resolve-setup',
            attemptId: attempt.attemptId,
            operationId: effects.mock.calls[0]![0].requestId,
            outputRefs: [],
          }),
        })
      );
      expect(attempt).toMatchObject({
        turnId: first.turnId,
        phase: 'closed',
        disposition: 'not_accepted',
      });
      expect(root).toMatchObject({ phase: 'closed', exclusionRefs: [] });
      expect(steps).toContainEqual(
        expect.objectContaining({
          state: 'completed',
          control: expect.objectContaining({ kind: 'release', attemptId: attempt.attemptId }),
        })
      );
    } finally {
      f.db.sqlite.close();
    }
  });

  // U2-PRE-UNKNOWN takes the fenced exit through U2-P11 when the original Epoch has ended.

  it.each(['local', 'remote'] as const)(
    'uses the same configured backend id for %s with adapter-specific proof kept opaque',
    async (placement) => {
      const f = await fixture('accepted', placement);
      try {
        await f.queue('configured');
        await f.dispatch();
        expect(f.port.submit).toHaveBeenCalledOnce();
        expect(f.effectCalls[0]).toMatchObject({ backendId: FIXTURE_BACKEND_ID });
        const atCall = f.snapshots[0]![0]!;
        expect(atCall).toMatchObject({
          phase: 'open',
          disposition: 'unknown',
          backend_id: FIXTURE_BACKEND_ID,
        });
        expect(atCall.operation_id).toBe(f.effectCalls[0]!.operationId);
        expect(atCall.attempt_id).toBe(f.effectCalls[0]!.attemptId);
        expect(f.effectCalls[0]!.inputRef).toEqual(expect.any(String));
        expect(f.effectCalls[0]!.bindingRef).toEqual(expect.any(String));
      } finally {
        f.db.sqlite.close();
      }
    }
  );

  it('closes definite busy only after no reservation, keeping the same queued admission and Turn for a new attempt', async () => {
    const f = await fixture('accepted', 'local', true);
    try {
      f.setPhysicalCapacityAvailable(false);
      const entry = await f.queue('busy');
      await f.dispatch();
      expect(f.port.submit).not.toHaveBeenCalled();
      const first = attempts(f.db)[0]!;
      expect(first).toMatchObject({
        phase: 'closed',
        disposition: 'not_accepted',
        operation_id: null,
      });
      expect(requireSchedulerAdmissionEntry(f.db, entry.queueEntryId).status).toBe('queued');
      expect(f.store.getTurnById(entry.turnId)).toMatchObject({
        id: entry.turnId,
        status: 'pending',
      });
      await f.dispatch();
      expect(f.port.submit).not.toHaveBeenCalled();
      expect(attempts(f.db)).toHaveLength(2);
      expect(attempts(f.db)[1]!.attempt_id).not.toBe(first.attempt_id);

      const start = vi.spyOn(f.executor, 'startTurn');
      const completeTurn = vi.spyOn(f.store, 'completeTurn');
      const openWorkspace = dbOwner.openAdmittedWorkspaceReadDb;
      const trackReader = (db: dbOwner.WorkspaceDb) => ({
        db,
        close: vi.spyOn(db.sqlite, 'close'),
      });
      const reopened: ReturnType<typeof trackReader>[] = [];
      const open = vi
        .spyOn(dbOwner, 'openAdmittedWorkspaceReadDb')
        .mockImplementation((...args) => {
          const reader = openWorkspace(...args);
          if (!f.db.sqlite.open && args[0] === f.db.dataRoot && args[1] === entry.workspaceId)
            reopened.push(trackReader(reader));
          return reader;
        });
      const hold = vi.spyOn(workerTurnFailure, 'acceptedWorkerFinalCloseoutHold');
      const readAttemptStatus = executionAttempts.readWorkerAttemptStatus;
      const observed: { exception?: unknown; openAtThrow?: boolean } = {};
      const classification = vi
        .spyOn(executionAttempts, 'readWorkerAttemptStatus')
        .mockImplementation(async (db, attemptId) => {
          try {
            return await readAttemptStatus(db, attemptId);
          } catch (exception) {
            if (db === f.db && !('exception' in observed)) {
              observed.exception = exception;
              observed.openAtThrow = reopened[0]?.db.sqlite.open;
            }
            throw exception;
          }
        });
      try {
        f.setPhysicalCapacityAvailable(true);
        await f.dispatch();
        expect(f.port.submit).toHaveBeenCalledOnce();
        expect(f.effectCalls[0]!.attemptId).not.toBe(first.attempt_id);
        expect(
          f.store
            .listThreadTurns(
              'ws_00000000-0000-7000-8000-000000000001',
              'th_00000000-0000-7000-8000-000000000001'
            )
            .map((turn) => turn.id)
        ).toContain(entry.turnId);
        expect(
          f.db.sqlite.prepare('SELECT COUNT(*) AS count FROM scheduler_admission_entries').get()
        ).toEqual({ count: 1 });

        // The fixture returns on submit observation, before the executor has consumed the reply.
        const execution = start.mock.results[0]?.value;
        expect(start).toHaveBeenCalledOnce();
        expect(f.executor.isTurnExecutionActive(entry.turnId)).toBe(true);
        f.db.sqlite.close();
        f.settleSubmitResponse();
        const failure = await execution.then(
          () => {
            throw new Error('Expected the held failure close to reject.');
          },
          (error: unknown) => error
        );
        expect(failure).toBeInstanceOf(AggregateError);
        if (!(failure instanceof AggregateError)) throw new Error('Expected a held failure close.');
        expect(failure.message).toBe('Core Worker failure close is held.');
        expect(failure.errors).toHaveLength(2);
        expect(hold).toHaveBeenCalledBefore(classification);
        const primary = hold.mock.calls[0]?.[0];
        expect(primary).toBeInstanceOf(Error);
        expect(primary).not.toBe(observed.exception);
        expect(failure.errors[0]).toBe(primary);
        expect(failure.cause).toBe(primary);
        expect(failure.errors[1]).toBe(observed.exception);
        expect(observed.exception).toMatchObject({ message: 'Core attempt owner is unavailable.' });
        expect(reopened).toHaveLength(1);
        expect(observed.openAtThrow).toBe(true);
        expect(completeTurn).not.toHaveBeenCalled();
        expect(f.cleanupSession).not.toHaveBeenCalled();
        expect(f.port.cancel).not.toHaveBeenCalled();
        expect(f.port.release).not.toHaveBeenCalled();
        expect(reopened[0]!.close).toHaveBeenCalledOnce();
        expect(reopened[0]!.db.sqlite.open).toBe(false);
      } finally {
        f.settleSubmitResponse();
        // Preserve the failing owner assertion and let the regular shutdown hook drain on take-out.
        for (const { db, close } of reopened) {
          if (db.sqlite.open) db.sqlite.close();
          close.mockRestore();
        }
        classification.mockRestore();
        hold.mockRestore();
        open.mockRestore();
        completeTurn.mockRestore();
        start.mockRestore();
      }
    } finally {
      if (f.db.sqlite.open) f.db.sqlite.close();
    }
  });

  it.each(['exact', 'conflicting'] as const)(
    'keeps the first closed outcome immutable after a %s late result and storage reload',
    async (kind) => {
      const f = await fixture('not_accepted');
      try {
        const entry = await f.queue('late-closed');
        await f.dispatch();
        expect(f.port.submit).toHaveBeenCalledOnce();
        const correlation = f.effectCalls[0]!;
        await vi.waitFor(() => expect(f.dispatchErrors).toHaveLength(1));
        attemptRecords.closeSchedulerExecutionAttemptWithoutEffects(f.db, {
          attemptId: correlation.attemptId,
          noOutstandingEffects: true,
          cause: 'whole-fixture-refusal',
        });
        const closed = attempts(f.db).find((row) => row.attempt_id === correlation.attemptId)!;
        expect(closed.phase).toBe('closed');
        expect(closed.terminal_cause).toEqual(expect.any(String));
        expect(closed.outcome_ref).toBeDefined();
        /** Projects only closed-core facts; evidence, diagnostics and timestamps may refine. */
        const protectedFacts = (db: typeof f.db) => {
          const rows = attempts(db);
          const row = rows.find((candidate) => candidate.attempt_id === correlation.attemptId);
          expect(row).toBeDefined();
          expect(rows.filter((candidate) => candidate.phase !== 'closed')).toEqual([]);
          expect(rows.map((candidate) => candidate.attempt_id)).toEqual([correlation.attemptId]);
          return {
            attemptId: row!.attempt_id,
            phase: row!.phase,
            firstTerminalCause: row!.terminal_cause,
            outcome: row!.outcome_ref,
            disposition: row!.disposition,
            operationId: row!.operation_id,
            fenceRef: row!.fence_ref,
          };
        };
        const protectedFirst = protectedFacts(f.db);
        const observation: Observation = {
          ...correlation,
          disposition: kind === 'exact' ? 'not_accepted' : 'accepted',
          execution: kind === 'exact' ? 'unknown' : 'terminal',
          outcomeRef: kind === 'exact' ? null : 'conflicting-success',
          fenceRef: null,
        };
        // Deliver the candidate to the real result consumer, even when closed attempts are not polled.
        // This private action binding must move with its owner; a fake observation setter is no ingestion proof.
        const ingest = async (db: typeof f.db) => {
          const accepted = attemptRecords.acceptSchedulerExecutionObservation(db, observation);
          // Failed closeout now retains its canonical outcome before closure; contradictory evidence must be refused.
          if (kind === 'conflicting' && protectedFirst.outcome !== null)
            expect(accepted).toBeNull();
          else {
            expect(accepted?.attemptId).toBe(correlation.attemptId);
            expect(accepted?.phase).toBe('closed');
          }
          expect(protectedFacts(db)).toEqual(protectedFirst);
          expect(f.port.submit).toHaveBeenCalledOnce();
          expect(f.nativeStarts).toEqual([]);
        };
        await ingest(f.db);
        // Submitted refusal retains admitted history; it is no longer a queued cancellation target.
        expect(requireSchedulerAdmissionEntry(f.db, entry.queueEntryId).status).toBe('admitted');
        await f.maintain();
        await f.dispatch();
        expect(protectedFacts(f.db)).toEqual(protectedFirst);
        const root = f.db.dataRoot;
        const reloaded = openCoreDb(root);
        try {
          const recovery = { ...f.recoveryInput, store: await createDemoStore({ dataRoot: root }) };
          const _boot = await runSchedulerRestartRecovery(reloaded, recovery);
          await runSchedulerRecoveryMaintenance(reloaded, recovery);
          await runSchedulerDispatchLoop({
            ...f.dispatchInput,
            coreDb: reloaded,
            store: recovery.store,
          });
          await ingest(reloaded);
          expect(protectedFacts(reloaded)).toEqual(protectedFirst);
          expect(f.port.submit).toHaveBeenCalledOnce();
        } finally {
          reloaded.sqlite.close();
        }
      } finally {
        f.db.sqlite.close();
      }
    }
  );

  it('keeps durable queued cancellation sessionless without backend submission', async () => {
    const f = await fixture();
    try {
      const entry = await f.queue('cancelled');
      cancelSchedulerAdmissionEntry(f.db, {
        queueEntryId: entry.queueEntryId,
        workspaceId: entry.workspaceId,
      });
      await f.dispatch();
      expect(f.port.submit).not.toHaveBeenCalled();
      expect(f.store.getTurnLineage(f.store.getTurnById(entry.turnId))?.launchId).toBeNull();
      expect(attempts(f.db)).toEqual([]);
      expect(listQueuedSchedulerAdmissionEntries(f.db)).toEqual([]);
      expect(requireSchedulerAdmissionEntry(f.db, entry.queueEntryId).status).toBe('cancelled');
    } finally {
      f.db.sqlite.close();
    }
  });
});

// Drain and stop the native fixture owner before the next test can remove or reuse its roots.
afterEach(async () => {
  await shutdownControlStoreWorkerClient();
});
