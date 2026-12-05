import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDefaultWorkerControlGateway } from '../app.js';
import { bindBootNanoHostAttemptRecovery } from '../bootstrap/nanohost-recovery.js';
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
import {
  createAppWithLocalIdentity as createApp,
  createAppWithWorkspaceAuthority,
} from '../test-support/app.js';
import { createDemoStore } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import {
  admitTestNativeEnvironmentForRoot,
  recordTestNativeRuntimeTarget,
  transitionTestNativeRuntimeTarget,
} from '../test-support/native-environment.js';
import { operationRequest } from '../test-support/operation-request.js';
import { TEST_WORKER_RELEASE_IDENTITY } from '../test-support/release-identity.js';
import { recordWorkspaceOwnerMembership } from '../workspace-membership.js';
import * as attemptRecords from './execution-attempt-records.js';
import {
  EXECUTION_ATTEMPT_BUDGET_MS,
  requireSchedulerExecutionAttempt,
} from './execution-attempt-records.js';
import { createExecutionStepJournalReader } from './execution-journal.js';
import { commandInputHash } from './idempotent-command.js';
import {
  type RunNanoHostAttemptRecoveryInput,
  runNanoHostAttemptRecoveryMaintenance,
} from './nanohost-attempt-recovery.js';
import {
  NanoHostEffectNotEnqueuedError,
  type NanoHostSessionEffectRequest,
} from './nanohost-session-dispatch.js';
import { startSchedulerAttemptMaintenanceService } from './scheduler-attempt-maintenance-service.js';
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
import { getWorkerBackendSession } from './worker-backend-session-records.js';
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
    prepareAgentSessionContinuity: async () => 'absent',
    inspectMaterializationCapacity: () =>
      physicalCapacityAvailable ? 'available' : 'capacity-saturated',
    planSession: (aep) => ({
      agentSessionId: aep.scope.agentSessionId,
      packageSnapshotId: aep.snapshotId,
      backendKind: 'openshell',
      backendSessionId: `fixture-${aep.scope.agentSessionId}`,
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
      effect: effects,
      async poll() {
        return null;
      },
      async result() {},
      async fileExportResult() {
        throw new Error('Image preparation admits no file export.');
      },
      async workspaceCollectResult() {
        throw new Error('Image preparation admits no collection.');
      },
      async imageBuildInput() {
        throw new Error('The original operation is image acquisition.');
      },
      async route() {
        throw new Error('No native route.');
      },
    },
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
        const message: unknown = args[0];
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
      expect(
        f.store.listThreadAgentSessions('ws_00000000-0000-7000-8000-000000000001', second.threadId)
      ).toEqual([]);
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
  it('releases an expired unknown image preparation only after its original Epoch is fenced', async () => {
    const { f, effects, input, runtime, nativeStorage } = await imagePreparationFixture(
      async () => {
        throw new Error('Controlled image refusal after acquisition entry.');
      },
      { useRootDeploymentForTarget: true }
    );
    try {
      const first = await f.queue('native-first');
      await runSchedulerDispatchLoop(input).catch(() => undefined);
      expect(effects).toHaveBeenCalledOnce();
      expect(attempts(f.db)).toHaveLength(1);
      const original = requireSchedulerExecutionAttempt(
        f.db,
        String(attempts(f.db)[0]!.attempt_id)
      );
      const operationId = effects.mock.calls[0]![0].requestId;
      expect(operationId).toEqual(expect.any(String));
      expect(original).toMatchObject({
        turnId: first.turnId,
        operationId,
        deadline: null,
        phase: 'closing',
        disposition: 'unknown',
        outcomeRef: null,
      });
      const before = await readImagePreparationJournal(f.db, first);
      const unknownImage = before.steps.find(
        (step) =>
          step.control.kind === 'resolve-setup' &&
          step.control.attemptId === original.attemptId &&
          step.control.operationId === operationId
      );
      expect(unknownImage?.state).toBe('unknown');
      expect(before.root.exclusionRefs).toEqual([original.attemptId, original.bindingRef]);

      const owner = nativeStorage.value.owner;
      const anchor = owner.read((sqlite) =>
        getWorkerBackendSession({ sqlite }, original.attemptId)
      );
      if (anchor.state !== 'ready' || !anchor.value)
        throw new Error('Original anchor is required.');
      const target = owner.readRuntimeTarget(anchor.value.runtimeTargetId);
      if (target.state !== 'ready' || !target.value)
        throw new Error('Original target is required.');
      expect(target.value).toMatchObject({
        ready: true,
        deploymentId: anchor.value.deploymentId,
        physicalEpoch: anchor.value.originPhysicalEpoch,
      });

      if (!unknownImage?.control.deadlineUnixNano)
        throw new Error('The original image allowance is missing.');
      const deadline = Number(unknownImage.control.deadlineUnixNano / 1_000_000n);
      const expired = new Date(deadline + 1).toISOString();
      let recoveryTime = new Date(deadline - 1).toISOString();
      const recoveryInput: RunNanoHostAttemptRecoveryInput = {
        store: f.store,
        executionBackend: input.executionBackend,
        admittedNanoHostRecovery: {
          state: 'ready' as const,
          value: bindBootNanoHostAttemptRecovery(owner, {
            coreDb: f.db,
            reconcileAcceptedFinalStatus: runtime.reconcileAcceptedFinalStatus,
          }),
        },
        now: () => recoveryTime,
        reconcileExecutions: () => runtime.executionReconciler.runOnce(),
        cleanupBackendSession: runtime.cleanupBackendSession,
        awaitPreparedBackendCleanup: runtime.awaitPreparedBackendCleanup,
        prepareBackendCleanup: runtime.prepareBackendCleanup,
        ...(runtime.cleanupPreparation ? { cleanupPreparation: runtime.cleanupPreparation } : {}),
        ...(runtime.releaseRecoveryScopes
          ? { releaseRecoveryScopes: runtime.releaseRecoveryScopes }
          : {}),
        restoreBackendSession: runtime.restoreBackendSession,
        isTurnExecutionActive: runtime.isTurnExecutionActive,
        projectRecoveredTurn: async ({ turnId }) => {
          expect(turnId).toBe(first.turnId);
          expect(f.store.getTurnById(turnId).status).toBe('failed');
          return { status: 'failed' };
        },
      };

      // Recovery at expiry alone has no evidence to clear this scope.
      await runSchedulerRecoveryMaintenance(f.db, recoveryInput);
      await runNanoHostAttemptRecoveryMaintenance(f.db, recoveryInput).catch(() => undefined);
      expect(requireSchedulerExecutionAttempt(f.db, original.attemptId).phase).toBe('closing');
      expect((await readImagePreparationJournal(f.db, first)).root.exclusionRefs).toEqual(
        before.root.exclusionRefs
      );

      // Record a fresh, predecessor-fenced Epoch through the admitted target writer.
      const { targetId, identityId, deploymentId, connectionGeneration } = target.value;
      const placement = {
        targetId,
        identityId,
        deploymentId,
        observedAt: new Date(deadline - 2).toISOString(),
      };
      const allocated = await transitionTestNativeRuntimeTarget(f.db, {
        kind: 'allocate',
        ...placement,
      });
      expect(allocated.connectionGeneration).toBeGreaterThan(connectionGeneration);
      const newEpoch = 'hepoch_019af584-0001-7abc-8123-456789abcdef';
      expect(newEpoch).not.toBe(anchor.value.originPhysicalEpoch);
      const ready = await transitionTestNativeRuntimeTarget(f.db, {
        kind: 'ready',
        ...placement,
        connectionGeneration: allocated.connectionGeneration,
        predecessorFenced: true,
        freshEmpty: true,
        ready: true,
        physicalEpoch: newEpoch,
      });
      expect(ready).toMatchObject({
        ...placement,
        connectionGeneration: allocated.connectionGeneration,
        predecessorFenced: true,
        freshEmpty: true,
        ready: true,
        physicalEpoch: newEpoch,
      });

      await expect(runNanoHostAttemptRecoveryMaintenance(f.db, recoveryInput)).rejects.toThrow(
        'Native attempt recovery failed.'
      );
      expect(requireSchedulerExecutionAttempt(f.db, original.attemptId).phase).toBe('closing');
      expect((await readImagePreparationJournal(f.db, first)).root.exclusionRefs).toEqual(
        before.root.exclusionRefs
      );
      recoveryTime = expired;
      const recovery = await runNanoHostAttemptRecoveryMaintenance(f.db, recoveryInput).catch(
        (error: unknown) => error
      );
      expect(
        owner.read((sqlite) => getWorkerBackendSession({ sqlite }, original.attemptId))
      ).toMatchObject({ state: 'ready', value: { state: 'cleaned' } });
      const after = await readImagePreparationJournal(f.db, first);
      expect(
        after.steps.filter(({ control }) => control.kind === 'release').map(({ state }) => state)
      ).toEqual(['completed']);
      expect(recovery).toBeUndefined();
      expect(effects).toHaveBeenCalledOnce();
      expect(attempts(f.db)).toHaveLength(1);
      expect(requireSchedulerExecutionAttempt(f.db, original.attemptId)).toMatchObject({
        phase: 'closed',
        fenceRef: expect.any(String),
      });
      expect(after.steps).toContainEqual(unknownImage);
      expect(after.root).toMatchObject({
        ref: before.root.ref,
        phase: 'closed',
        exclusionRefs: [],
      });
    } finally {
      f.db.sqlite.close();
    }
  });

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
      const classify = workerTurnFailure.acceptedWorkerFinalCloseoutHold;
      const observed: { exception?: unknown; openAtThrow?: boolean } = {};
      const classification = vi
        .spyOn(workerTurnFailure, 'acceptedWorkerFinalCloseoutHold')
        .mockImplementation((error, evidence) => {
          try {
            return classify(error, evidence);
          } catch (exception) {
            if (evidence !== true && evidence?.coreDb === f.db && !('exception' in observed)) {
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
        await expect(execution).rejects.toThrow('The database connection is not open');
        await expect(execution).rejects.toBe(observed.exception);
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
        open.mockRestore();
        completeTurn.mockRestore();
        start.mockRestore();
      }
    } finally {
      if (f.db.sqlite.open) f.db.sqlite.close();
    }
  });

  it.each(['accepted', 'unknown'] as const)(
    'inspects %s pending work across maintenance and restart without another native start',
    async (disposition) => {
      const f = await fixture(disposition);
      try {
        const entry = await f.queue('pending');
        await f.dispatch();
        expect(f.port.submit).toHaveBeenCalledOnce();
        const original = f.effectCalls[0]!;
        await f.dispatch();
        await f.maintain();
        const _boot = await runSchedulerRestartRecovery(f.db, f.recoveryInput);
        expect(f.port.submit).toHaveBeenCalledOnce();
        expect(f.port.cancel).not.toHaveBeenCalled();
        await runSchedulerRecoveryMaintenance(f.db, f.recoveryInput);
        expect(f.port.inspect).toHaveBeenCalled();
        for (const [inspection] of f.port.inspect.mock.calls)
          expect(inspection).toMatchObject({
            attemptId: original.attemptId,
            operationId: original.operationId,
            backendId: original.backendId,
          });
        expect(f.port.submit).toHaveBeenCalledOnce();
        expect(attempts(f.db).filter((attempt) => attempt.phase !== 'closed')).toEqual([
          expect.objectContaining({ attempt_id: original.attemptId, turn_id: entry.turnId }),
        ]);
      } finally {
        f.db.sqlite.close();
      }
    }
  );

  it.each(['open', 'closing'] as const)(
    'keeps %s exclusion local while an independent Thread gets a durable queued receipt',
    async (phase) => {
      const f = await fixture('unknown', 'local', true);
      f.port.cancel.mockImplementation(async (correlation) => ({
        ...correlation,
        disposition: 'unknown',
        execution: 'unknown',
        fenceRef: null,
        outcomeRef: null,
      }));
      try {
        const a = await f.queue('exclusive');
        await f.dispatch();
        expect(f.port.submit).toHaveBeenCalledOnce();
        const original = f.effectCalls[0]!;
        if (phase === 'closing') {
          // Exclusion belongs to the attempt owner even while the external submit response is absent.
          attemptRecords.markSchedulerExecutionAttemptClosing(f.db, {
            attemptId: original.attemptId,
            cause: 'turn-cancelled',
            now: f.dispatchInput.now,
          });
          await f.maintain();
        }
        const held = attempts(f.db).find((row) => row.attempt_id === original.attemptId)!;
        expect(held.phase).toBe(phase);
        expect(held.disposition).toBe('unknown');
        // This coordination seam constructs collisions that public one-Turn-per-Thread validation forbids.
        const acquire = (
          db: typeof f.db,
          candidate: {
            entry: ReturnType<typeof createSchedulerAdmissionEntry>;
            attemptId: string;
            agentSessionId: string;
          }
        ) =>
          db.sqlite
            .transaction(() => {
              const acquired = attemptRecords.createSchedulerExecutionAttempt(db, {
                entry: candidate.entry,
                attemptId: candidate.attemptId,
                preparationInput: { admission: candidate.entry },
              });
              return attemptRecords.bindSchedulerExecutionAttemptSession(db, {
                attemptId: acquired.attemptId,
                agentSessionId: candidate.agentSessionId,
              });
            })
            .immediate();
        expect(acquire, 'The record owner must expose conditional attempt acquisition.').toBeTypeOf(
          'function'
        );
        const candidateFor = (
          entry: ReturnType<typeof createSchedulerAdmissionEntry>,
          attemptId: string,
          sessionId: string
        ) => ({
          entry,
          attemptId,
          agentSessionId: sessionId,
        });
        // Direct acquisition under A's genuine Workspace hold stays refused for an independent Thread.
        const sameWorkspace = await f.queue(
          'same-workspace',
          'th_00000000-0000-7a11-83a9-10eb8b400194'
        );
        const beforeHeld = attempts(f.db);
        expect(() =>
          acquire(
            f.db,
            candidateFor(
              sameWorkspace,
              testEntityId('attempt', 'same-workspace-attempt'),
              testEntityId('as', 'same-workspace-session')
            )
          )
        ).toThrow(/Execution placement has an unresolved writer/);
        expect(attempts(f.db)).toEqual(beforeHeld);
        expect(requireSchedulerAdmissionEntry(f.db, sameWorkspace.queueEntryId).status).toBe(
          'queued'
        );
        cancelSchedulerAdmissionEntry(f.db, {
          queueEntryId: sameWorkspace.queueEntryId,
          workspaceId: sameWorkspace.workspaceId,
        });
        // Positive control in another Workspace prevents a missing prerequisite or unconditional
        // refusal from proving exclusion.
        const other = await f.store.createWorkspace('Independent placement');
        recordWorkspaceOwnerMembership({
          coreDb: f.db,
          workspaceId: other.id,
          ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
        });
        const control = await f.queue(
          'control',
          'th_00000000-0000-7a11-83a9-10eb8b400195',
          other.id
        );
        await acquire(
          f.db,
          candidateFor(
            control,
            testEntityId('attempt', 'control-attempt'),
            testEntityId('as', 'control-session')
          )
        );
        expect(attempts(f.db)).toContainEqual(
          expect.objectContaining({
            attempt_id: testEntityId('attempt', 'control-attempt'),
            phase: 'open',
            turn_id: control.turnId,
          })
        );
        for (const collision of ['turn', 'thread', 'session'] as const) {
          // Thread collision is negative-only Core input; it grants no product Turn authority.
          const entry =
            collision === 'turn'
              ? a
              : collision === 'thread'
                ? createSchedulerAdmissionEntry(f.db, {
                    ...a,
                    queueEntryId: 'queue_port_collision-thread',
                    requestId: testEntityId('tu', 'request_port_collision-thread').slice(3),
                    turnId: testEntityId('tu', 'turn_port_collision-thread'),
                    now: f.dispatchInput.now,
                  })
                : await f.queue(
                    `collision-${collision}`,
                    'th_00000000-0000-751d-bedc-6ab13a59afef',
                    other.id
                  );
          const candidate = candidateFor(
            entry,
            testEntityId('attempt', `competing-${collision}`),
            collision === 'session'
              ? String(held.agent_session_id)
              : testEntityId('as', `other-session-${collision}`)
          );
          const before = attempts(f.db);
          expect(() => acquire(f.db, candidate)).toThrow(
            collision === 'turn'
              ? /queued admission/
              : collision === 'thread'
                ? /Execution placement has an unresolved writer/
                : /Selected AgentSession has an unresolved writer/
          );
          expect(
            attempts(f.db),
            `A competing ${collision} cannot acquire execution authority.`
          ).toEqual(before);
          expect(f.port.submit).toHaveBeenCalledOnce();
          if (collision !== 'turn')
            cancelSchedulerAdmissionEntry(f.db, {
              queueEntryId: entry.queueEntryId,
              workspaceId: entry.workspaceId,
            });
        }
        // The positive control opened no external operation. Its local no-effect release removes only that control.
        const close = attemptRecords.closeSchedulerExecutionAttemptWithoutEffects;
        expect(close).toBeTypeOf('function');
        await close(f.db, {
          attemptId: testEntityId('attempt', 'control-attempt'),
          cause: 'turn-start-failed',
          noOutstandingEffects: true,
        });
        expect(
          attempts(f.db).find(
            (row) => row.attempt_id === testEntityId('attempt', 'control-attempt')
          )?.phase
        ).toBe('closed');
        // Acquisition made this control admitted; retain that history after its no-effect close.
        expect(requireSchedulerAdmissionEntry(f.db, control.queueEntryId).status).toBe('admitted');
        const setup = createTestAgentSetup();
        await f.store.createThread(
          'ws_00000000-0000-7000-8000-000000000001',
          'Independent',
          'th_00000000-0000-7034-bb1e-225363d49699'
        );
        const appInput: Parameters<typeof createAppWithWorkspaceAuthority>[0] = {
          coreDb: f.db,
          store: f.store,
          turnExecutor: f.executor,
          agentManifests: [setup.manifest],
          providerRegistry: f.dispatchInput.providerRegistry,
          gatewayConfig: f.dispatchInput.gatewayConfig,
        };
        // Delay B only to observe its receipt; the external backend separately proves occupied capacity.
        f.setPhysicalCapacityAvailable(false);
        const gate = Promise.withResolvers<void>();
        const prepare = WorkerGovernanceTurnExecutor.prototype.prepareAgentSessionForTurn.bind(
          f.executor
        );
        const delayed = vi
          .spyOn(f.executor, 'prepareAgentSessionForTurn')
          .mockImplementation(async (store, input) => {
            if (input.turn.threadId === 'th_00000000-0000-7034-bb1e-225363d49699')
              await gate.promise;
            return prepare(store, input);
          });
        const post = (app: ReturnType<typeof createAppWithWorkspaceAuthority>) =>
          app.request(
            ...operationRequest(
              'turn.start',
              {},
              {
                body: JSON.stringify({
                  workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
                  threadId: 'th_00000000-0000-7034-bb1e-225363d49699',
                  agentId: setup.manifest.id,
                  input: 'Independent bounded work.',
                  requestId: '00000000-0000-4000-8000-00000000c303',
                }),
              }
            )
          );
        try {
          const app = createAppWithWorkspaceAuthority(appInput);
          const response = await post(app);
          expect(response.status).toBe(202);
          const b = await response.json();
          expect(b.status).toBe('pending');
          expect(listQueuedSchedulerAdmissionEntries(f.db)).toContainEqual(
            expect.objectContaining({ turnId: b.id })
          );
          expect((await (await post(app)).json()).id).toBe(b.id);
          expect(f.effectCalls).toHaveLength(1);
          gate.resolve();
          // D85 holds the data-root preparation claim until the unknown submit response settles.
          await f.dispatch();
          expect(f.port.submit).toHaveBeenCalledOnce();
          expect(attempts(f.db).find((row) => row.attempt_id === original.attemptId)?.phase).toBe(
            phase
          );
          f.settleSubmitResponse();
          await vi.waitFor(() =>
            expect(attempts(f.db).find((row) => row.attempt_id === original.attemptId)?.phase).toBe(
              'closing'
            )
          );
          // FIFO under the hold: capacity is available, but A's unresolved writer still holds the
          // Workspace. B stays queued in its FIFO position with no attempt and no backend call.
          f.setPhysicalCapacityAvailable(true);
          await f.dispatch();
          expect(f.port.submit).toHaveBeenCalledOnce();
          expect(attempts(f.db).filter((row) => row.turn_id === b.id)).toEqual([]);
          expect(listQueuedSchedulerAdmissionEntries(f.db)).toContainEqual(
            expect.objectContaining({ turnId: b.id })
          );
          // Cross-Workspace: the dispatch pass skips held B and selects the next eligible FIFO
          // entry, a later admission in another Workspace. A's exclusion stays local.
          const c = await f.queue(
            'cross-workspace',
            'th_00000000-0000-7a11-83a9-10eb8b400196',
            other.id
          );
          await f.dispatch();
          await vi.waitFor(() => expect(f.nativeStarts).toHaveLength(2));
          expect(f.port.submit).toHaveBeenCalledTimes(2);
          expect(f.effectCalls[1]!.attemptId).toBe(
            attempts(f.db).find((row) => row.turn_id === c.turnId)?.attempt_id
          );
          expect(attempts(f.db).filter((row) => row.turn_id === b.id)).toEqual([]);
          expect(listQueuedSchedulerAdmissionEntries(f.db)).toContainEqual(
            expect.objectContaining({ turnId: b.id })
          );
          expect(attempts(f.db).find((row) => row.attempt_id === original.attemptId)?.phase).toBe(
            'closing'
          );
          const reloaded = openCoreDb(f.db.dataRoot);
          try {
            const recovery = {
              ...f.recoveryInput,
              store: await createDemoStore({ dataRoot: f.db.dataRoot }),
            };
            const _boot = await runSchedulerRestartRecovery(reloaded, recovery);
            await runSchedulerRecoveryMaintenance(reloaded, recovery);
            await runSchedulerDispatchLoop({
              ...f.dispatchInput,
              coreDb: reloaded,
              store: recovery.store,
            });
            // The hold and B's FIFO position survive restart; no backend call repeats.
            expect(
              attempts(reloaded).find((row) => row.attempt_id === original.attemptId)?.phase
            ).toBe('closing');
            expect(attempts(reloaded).filter((row) => row.turn_id === b.id)).toEqual([]);
            expect(listQueuedSchedulerAdmissionEntries(reloaded)).toContainEqual(
              expect.objectContaining({ turnId: b.id })
            );
            expect(f.port.submit).toHaveBeenCalledTimes(2);
            expect(f.nativeStarts).toHaveLength(2);
          } finally {
            reloaded.sqlite.close();
          }
        } finally {
          gate.resolve();
          delayed.mockRestore();
        }
      } finally {
        f.db.sqlite.close();
      }
    }
  );

  it.each([
    'missing',
    'stale-attempt',
    'wrong-operation',
    'wrong-backend',
    'wrong-binding',
  ] as const)('keeps the exact fence on %s inspection evidence', async (kind) => {
    const f = await fixture('unknown');
    try {
      await f.queue('inspect');
      await f.dispatch();
      expect(f.port.submit).toHaveBeenCalledOnce();
      const original = f.effectCalls[0]!;
      const correlation = {
        ...original,
        ...(kind === 'stale-attempt'
          ? { attemptId: testEntityId('attempt', 'stale-attempt') }
          : {}),
        ...(kind === 'wrong-operation' ? { operationId: 'wrong-operation' } : {}),
        ...(kind === 'wrong-backend' ? { backendId: 'other-backend' } : {}),
        ...(kind === 'wrong-binding' ? { bindingRef: 'other-binding' } : {}),
      };
      f.observe(
        kind === 'missing'
          ? null
          : {
              ...correlation,
              disposition: 'not_accepted',
              execution: 'terminal',
              outcomeRef: null,
              fenceRef: 'opaque-other-proof',
            }
      );
      await f.maintain();
      expect(f.port.inspect).toHaveBeenCalled();
      const current = attempts(f.db).find((attempt) => attempt.attempt_id === original.attemptId)!;
      expect(['open', 'closing']).toContain(current.phase);
      expect(current.disposition).toBe('unknown');
      await f.dispatch();
      expect(f.port.submit).toHaveBeenCalledOnce();
    } finally {
      f.db.sqlite.close();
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
      expect(f.store.listThreadAgentSessions(entry.workspaceId, entry.threadId)).toEqual([]);
      expect(attempts(f.db)).toEqual([]);
      expect(listQueuedSchedulerAdmissionEntries(f.db)).toEqual([]);
      expect(requireSchedulerAdmissionEntry(f.db, entry.queueEntryId).status).toBe('cancelled');
    } finally {
      f.db.sqlite.close();
    }
  });

  it('revokes a possibly submitted attempt before exact cancellation and cannot reopen it from a late accepted result', async () => {
    const f = await fixture('accepted');
    try {
      const entry = await f.queue('cancel-after-submit');
      await f.dispatch();
      expect(f.port.submit).toHaveBeenCalledOnce();
      const original = f.effectCalls[0]!;
      const atCancel: Record<string, unknown>[][] = [];
      f.port.cancel.mockImplementation(async (correlation) => {
        atCancel.push(attempts(f.db));
        return {
          ...correlation,
          disposition: 'accepted',
          execution: 'unknown',
          fenceRef: null,
          outcomeRef: null,
        };
      });
      const appInput: Parameters<typeof createApp>[0] = {
        coreDb: f.db,
        store: f.store,
        turnExecutor: f.executor,
      };
      const response = await createApp(appInput).request(
        ...operationRequest(
          'turn.interrupt',
          {
            workspaceId: entry.workspaceId,
            threadId: entry.threadId,
            turnId: entry.turnId,
          },
          { body: JSON.stringify({ requestId: '00000000-0000-4000-8000-00000000c301' }) }
        )
      );
      expect(response.status).toBeLessThan(300);
      await f.maintain();
      expect(f.port.cancel).toHaveBeenCalledOnce();
      expect(f.port.cancel.mock.calls[0]![0]).toMatchObject({
        attemptId: original.attemptId,
        backendId: original.backendId,
        bindingRef: original.bindingRef,
      });
      expect(atCancel[0]).toEqual([
        expect.objectContaining({ phase: 'closing', turn_id: entry.turnId }),
      ]);
      expect(attempts(f.db)[0]!.phase).toBe('closing');
      f.observe({
        ...original,
        disposition: 'accepted',
        execution: 'running',
        fenceRef: null,
        outcomeRef: null,
      });
      await f.maintain();
      await f.dispatch();
      expect(attempts(f.db)[0]!.phase).toBe('closing');
      expect(f.port.submit).toHaveBeenCalledOnce();
      expect(f.port.release).not.toHaveBeenCalled();
      expect(f.port.cancel).toHaveBeenCalledOnce();
    } finally {
      f.db.sqlite.close();
    }
  });

  it('fixes the submit deadline at 7200 seconds and never extends it while inspecting unresolved work', async () => {
    const f = await fixture('unknown');
    try {
      // This single case obtains the submit budget from production, not this legacy fixture option.
      await f.queue('absolute-deadline');
      await f.dispatch();
      expect(f.port.submit).toHaveBeenCalledOnce();
      const submitted = f.port.submit.mock.calls[0]![0];
      // The deadline is exactly one fixture clock reading plus the 7200 second budget.
      const startedAt = Date.parse(submitted.deadline) - 7_200_000;
      expect(f.clockReadings).toContain(startedAt);
      const original = attempts(f.db)[0]!;
      expect(Number.isFinite(Date.parse(String(original.deadline)))).toBe(true);
      expect(original.deadline).toBe(submitted.deadline);
      for (const now of [10_000, 7_199_999, 7_200_000].map((offset) =>
        new Date(startedAt + offset).toISOString()
      )) {
        await runSchedulerRecoveryMaintenance(f.db, {
          ...f.recoveryInput,
          now: () => now,
        });
        expect(attempts(f.db)[0]!.deadline).toBe(original.deadline);
      }
      expect(f.port.submit).toHaveBeenCalledOnce();
      expect(attempts(f.db)[0]!.phase).not.toBe('closed');
    } finally {
      f.db.sqlite.close();
    }
  });

  it('does no port effects during pre-listen classification and serializes original-operation inspection after listen', async () => {
    const f = await fixture('unknown');
    try {
      await f.queue('boot');
      await f.dispatch();
      expect(f.port.submit).toHaveBeenCalledOnce();
      // Settle the live failed closeout first, so this check measures only pre-listen recovery effects.
      await vi.waitFor(() => expect(f.dispatchErrors).toHaveLength(1));
      const liveReleaseCalls = f.port.release.mock.calls.length;
      const gate = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      let concurrent = 0;
      let peak = 0;
      f.port.inspect.mockImplementation(async () => {
        peak = Math.max(peak, ++concurrent);
        entered.resolve();
        await gate.promise;
        concurrent -= 1;
        return null;
      });
      const _boot = await runSchedulerRestartRecovery(f.db, f.recoveryInput);
      expect(f.port.inspect).not.toHaveBeenCalled();
      expect(f.port.cancel).not.toHaveBeenCalled();
      expect(f.port.release).toHaveBeenCalledTimes(liveReleaseCalls);
      const service = startSchedulerAttemptMaintenanceService({
        intervalMs: 30_000,
        setInterval: () => 'fixture-timer',
        clearInterval: () => undefined,
        runRecoveryMaintenance: {
          scheduler: () => runSchedulerRecoveryMaintenance(f.db, f.recoveryInput),
          native: async () => {},
          checkpoints: async () => {},
        },
      });
      try {
        const first = service.runOnce();
        await entered.promise;
        const overlap = service.runOnce();
        expect(overlap).toBe(first);
        gate.resolve();
        await Promise.all([first, overlap]);
      } finally {
        gate.resolve();
        await service.stop();
      }
      expect(peak).toBe(1);
      expect(f.port.submit).toHaveBeenCalledOnce();
    } finally {
      f.db.sqlite.close();
    }
  });

  it('does not release on native terminal or stop acknowledgement without complete Core handoff barriers', async () => {
    const f = await fixture('accepted');
    try {
      const entry = await f.queue('terminal');
      await f.dispatch();
      expect(f.port.submit).toHaveBeenCalledOnce();
      const correlation = f.effectCalls[0]!;
      f.observe({
        ...correlation,
        disposition: 'accepted',
        execution: 'terminal',
        outcomeRef: 'opaque-native-terminal',
        fenceRef: null,
      });
      await f.maintain();
      expect(f.port.release).not.toHaveBeenCalled();
      expect(
        attempts(f.db).find((attempt) => attempt.attempt_id === correlation.attemptId)!.phase
      ).not.toBe('closed');
      expect(f.store.getTurnById(entry.turnId).status).not.toBe('completed');
    } finally {
      f.db.sqlite.close();
    }
  });

  it('keeps a lost submit unknown and closing after a null inspect, a fenceless kill ack, and a late create on another thread', async () => {
    const f = await fixture('accepted', 'local', true, {
      cancelWithoutFence: true,
      lateCreate: true,
    });
    try {
      await f.queue('lost-reply');
      await f.dispatch();
      expect(f.port.submit).toHaveBeenCalledOnce();
      const original = f.effectCalls[0]!;
      const lost = attempts(f.db).find((row) => row.attempt_id === original.attemptId)!;
      expect(lost.disposition).toBe('unknown');
      expect(lost.phase).toBe('open');
      const deadline = String(lost.deadline);
      await runSchedulerRecoveryMaintenance(f.db, {
        ...f.recoveryInput,
        now: () => new Date(Date.parse(deadline) + 1).toISOString(),
      });
      expect(f.port.cancel).toHaveBeenCalledOnce();
      expect(f.port.cancel.mock.calls[0]![0]).toMatchObject({
        attemptId: original.attemptId,
        operationId: original.operationId,
        bindingRef: original.bindingRef,
      });
      await expect(f.port.cancel.mock.results[0]!.value).resolves.toMatchObject({
        disposition: 'unknown',
        fenceRef: null,
      });
      expect(f.port.inspect).toHaveBeenCalled();
      const inspectResults = await Promise.all(
        f.port.inspect.mock.results.map((result) => result.value)
      );
      const originalInspects = f.port.inspect.mock.calls
        .map((call, index) => ({ input: call[0], result: inspectResults[index] }))
        .filter((item) => item.input?.attemptId === original.attemptId);
      expect(originalInspects.length).toBeGreaterThan(0);
      for (const item of originalInspects) expect(item.result).toBeNull();
      const afterKill = attempts(f.db).find((row) => row.attempt_id === original.attemptId)!;
      expect(afterKill).toMatchObject({
        attempt_id: original.attemptId,
        binding_ref: original.bindingRef,
        disposition: 'unknown',
        fence_ref: null,
        operation_id: original.operationId,
        phase: 'closing',
      });
      expect(afterKill.disposition).not.toBe('not_accepted');
      expect(afterKill.phase).not.toBe('closed');
      // The lost original still holds its Workspace, so the late create runs in another Workspace.
      const siblingWorkspace = await f.store.createWorkspace('Late create placement');
      recordWorkspaceOwnerMembership({
        coreDb: f.db,
        workspaceId: siblingWorkspace.id,
        ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      });
      const siblingThread = 'th_00000000-0000-7c17-8000-000000000171';
      const sibling = await f.queue('late-create', siblingThread, siblingWorkspace.id);
      await f.dispatch();
      await vi.waitFor(() =>
        expect(f.effectCalls.some((call) => call.attemptId !== original.attemptId)).toBe(true)
      );
      const late = f.effectCalls.find((call) => call.attemptId !== original.attemptId)!;
      expect(late.attemptId).not.toBe(original.attemptId);
      expect(late.bindingRef).not.toBe(original.bindingRef);
      expect(late.operationId).not.toBe(original.operationId);
      // Backend entry precedes the native observation ACK; join its durable publication.
      await vi.waitFor(() =>
        expect(attempts(f.db).find((row) => row.turn_id === sibling.turnId)).toMatchObject({
          attempt_id: late.attemptId,
          disposition: 'accepted',
          turn_id: sibling.turnId,
        })
      );
      const siblingAttempt = attempts(f.db).find((row) => row.turn_id === sibling.turnId)!;
      expect(siblingAttempt.phase).not.toBe('closed');
      expect(siblingAttempt.terminal_cause).not.toBe('backend-busy');
      const stillLost = attempts(f.db).find((row) => row.attempt_id === original.attemptId)!;
      expect(stillLost).toMatchObject({
        attempt_id: original.attemptId,
        binding_ref: original.bindingRef,
        disposition: 'unknown',
        operation_id: original.operationId,
        phase: 'closing',
      });
      expect(f.effectCalls.filter((call) => call.attemptId === original.attemptId)).toHaveLength(1);
      expect(f.nativeStarts.filter((call) => call.attemptId === original.attemptId)).toHaveLength(
        1
      );
      await runSchedulerRestartRecovery(f.db, f.recoveryInput);
      await runSchedulerRecoveryMaintenance(f.db, {
        ...f.recoveryInput,
        now: () => new Date(Date.parse(deadline) + 1).toISOString(),
      });
      expect(f.effectCalls.filter((call) => call.attemptId === original.attemptId)).toHaveLength(1);
      expect(f.nativeStarts.filter((call) => call.attemptId === original.attemptId)).toHaveLength(
        1
      );
      expect(attempts(f.db).find((row) => row.attempt_id === original.attemptId)).toMatchObject({
        disposition: 'unknown',
        phase: 'closing',
      });
    } finally {
      f.settleSubmitResponse();
      await new Promise((resolve) => setImmediate(resolve));
      f.db.sqlite.close();
    }
  });
});

// Drain and stop the native fixture owner before the next test can remove or reuse its roots.
afterEach(async () => {
  await shutdownControlStoreWorkerClient();
});
