import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import {
  ApiErrorSchema,
  deriveEntityId,
  ProductTurnSchema,
  TurnReadProjectionSchema,
  TurnSchema,
  workspaceIdForOwner,
} from '@openkit/protocol';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { type AgentManifest, AuthoredAgentConfigSchema } from './agents/manifest.js';
import { createOpenKitAccessTokenRecord } from './auth/access-token-store.js';
import type { BetterAuthServer } from './auth/middleware.js';
import { parseJsoncObject } from './config/jsonc.js';
import {
  createInMemoryRuntimeConfigSnapshot,
  createRuntimeConfigManager,
  loadRuntimeConfig,
} from './config/runtime-config.js';
import { SimulatedTurnExecutor } from './lib/simulator.js';
import type { FsStore } from './lib/store.js';
import { ProviderRegistry } from './providers/registry.js';
import {
  bindSchedulerExecutionAttemptSession as bindAttemptOnConnection,
  closeSchedulerExecutionAttemptWithoutEffects as closeAttemptOnConnection,
  createSchedulerExecutionAttempt,
  recordSchedulerExecutionOperation as recordOperationOnConnection,
  requireSchedulerExecutionAttempt,
} from './runtime/execution-attempt-records.js';
import * as executionAttempts from './runtime/execution-attempts.js';
import {
  acceptSchedulerExecutionObservation,
  closeSchedulerExecutionAttemptWithFence,
  listSchedulerExecutionAttemptsForTurn,
  markSchedulerExecutionAttemptClosing,
  recordSchedulerExecutionOperation,
  schedulerExecutionCorrelation,
} from './runtime/execution-attempts.js';
import { requireNanoHostExecutionAttempt } from './runtime/nanohost-attempt-records.js';
import { raiseRecordedPendingRequest } from './runtime/pending-request-flow.js';
import * as productTurnOwners from './runtime/product-turn-start.js';
import { startSchedulerDispatchRetryService } from './runtime/scheduler-dispatch-service.js';
import type {
  CommitPreparedAgentSessionForTurnInput,
  PrepareAgentSessionForTurnInput,
  PreparedAgentSessionForTurn,
  TurnCommandRuntimeContext,
  TurnExecutor,
  TurnStartRuntimeContext,
} from './runtime/types.js';
import * as workerLoopOwners from './runtime/worker-turn-loop.js';
import * as schedulerOwners from './scheduler-records.js';
import { closeWorkspaceProductReadHandles } from './storage/control-store-product-records.js';
import { shutdownControlStoreWorkerClient } from './storage/control-store-worker-client.js';
import type { CoreDb } from './storage/db.js';
import { openCoreDb, openWorkspaceDb } from './storage/db.js';
import { applyMigrations, applyScopedMigrations } from './storage/migrate.js';
import { createTestAgentSetup, createTestGatewayConfig } from './test-support/agent-environment.js';
import {
  type CreateAppOptions,
  createAppWithWorkspaceAuthority as createApp,
} from './test-support/app.js';
import { createDemoStore, DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from './test-support/demo-store.js';
import { testEntityId } from './test-support/entity-ids.js';
import { ensureLocalUser } from './test-support/local-user.js';
import { admitTestNativeEnvironmentForRoot } from './test-support/native-environment.js';
import { createNativeTaskAdmissionFixture } from './test-support/native-task-admission.js';
import { operationRequest } from './test-support/operation-request.js';
import { schedulerFixtureInput } from './test-support/scheduler-admissions.js';
import { disposeTestStore } from './test-support/store.js';
import { interruptProductTurn } from './turn-routes.js';
import { recordWorkspaceOwnerMembership } from './workspace-membership.js';

const LOCAL_ACTOR = { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' } as const;

/**
 * Returns the local provider registry that matches `createTestAgentSetup()`.
 *
 * @returns Registry containing the test OpenRouter profile.
 */
function testProviderRegistry(): ProviderRegistry {
  return new ProviderRegistry([
    {
      displayName: 'Agent OpenRouter',
      id: 'agent-openrouter',
      kind: 'local',
      models: ['openai/gpt-5.2'],
    },
  ]);
}

/** Minimal turn executor that records route calls and applies deterministic turn transitions. */
class RecordingTurnExecutor implements TurnExecutor {
  public readonly capabilities: TurnExecutor['capabilities'];
  public readonly eventFamilies: TurnExecutor['eventFamilies'] = [];
  public interruptCalls = 0;
  public startCalls = 0;
  protected readonly completeStarts: boolean;
  public coreDb?: CoreDb;
  public executionBackend?: SimulatedTurnExecutor;

  /**
   * Creates a route-level executor with explicit start and interrupt behavior.
   *
   * @param options Whether starts complete synchronously and interrupts are supported.
   */
  public constructor(
    options: { readonly completeStarts?: boolean; readonly interrupts?: boolean } = {}
  ) {
    this.capabilities = {
      approvals: false,
      artifacts: false,
      interrupts: options.interrupts ?? true,
      questions: false,
      workspaceConfig: true,
      workspaceKnowledgeEditing: false,
    };
    this.completeStarts = options.completeStarts ?? true;
  }

  /**
   * Admits one fresh AgentSession for a Thread that has no current runtime owner.
   *
   * @param _store Store inspected by runtime-owned executors; unused for this fresh fixture.
   * @param input Static AEP inputs for the future Turn.
   * @returns Fresh AgentSession identity and compatibility key.
   */
  public async prepareAgentSessionForTurn(
    _store: FsStore,
    input: PrepareAgentSessionForTurnInput
  ): Promise<PreparedAgentSessionForTurn> {
    if (!this.executionBackend)
      throw new Error('Recording fixture has no configured Core backend.');
    return this.executionBackend.prepareAgentSessionForTurn(_store, input);
  }

  /**
   * No-op post-dispatch commit for this recording executor, which never replaces a predecessor.
   *
   * @param _store Store mutated by replacement commits; unused here.
   * @param _input Prepared decision retained after lease acquisition.
   */
  public async commitPreparedAgentSessionForTurn(
    _store: FsStore,
    _input: CommitPreparedAgentSessionForTurnInput
  ): Promise<void> {
    if (!this.executionBackend)
      throw new Error('Recording fixture has no configured Core backend.');
    await this.executionBackend.commitPreparedAgentSessionForTurn(_store, _input);
  }

  /**
   * Records one start and optionally completes the created turn synchronously.
   *
   * @param store Store that owns the turn.
   * @param turnId Turn selected by the scheduler.
   * @param _input User input accepted for the turn.
   * @param _context Scheduler-owned runtime context.
   */
  public async startTurn(
    store: FsStore,
    turnId: string,
    _input: string,
    _context: TurnStartRuntimeContext = { requestId: null, workspaceRoots: [] }
  ): Promise<void> {
    this.startCalls += 1;
    await this.beginModeledTurn(store, turnId, _context);
    if (this.completeStarts) {
      await this.publishCompletedTurn(store, turnId, _context);
      await this.releaseModeledTurn(store, turnId);
    }
  }

  /** Records the modeled original submission under actual prepared Core authority. */
  protected async beginModeledTurn(
    store: FsStore,
    turnId: string,
    context: TurnStartRuntimeContext
  ): Promise<void> {
    if (!this.coreDb || !this.executionBackend || !context.attemptId || !context.agentSessionId)
      throw new Error('Modeled Turn has no exact Core preparation.');
    const turn = store.getTurnById(turnId);
    const timestamp = new Date().toISOString();
    await store.createAgentSession({
      id: context.agentSessionId,
      agentId: turn.agentId!,
      workspaceId: workspaceIdForOwner(turn.owner),
      threadId: turn.threadId,
      status: 'busy',
      message: null,
      createdAt: timestamp,
      updatedAt: timestamp,
    });
    const attempt = await recordSchedulerExecutionOperation(this.coreDb, {
      attemptId: context.attemptId,
      operationId: `recording:${turnId}`,
      submission: true,
    });
    await acceptSchedulerExecutionObservation(
      this.coreDb,
      await this.executionBackend.submit({
        ...schedulerExecutionCorrelation(attempt),
        deadline: attempt.deadline!,
      })
    );
    context.onSubmissionSettled?.();
  }

  /** Publishes terminal product state while retaining execution until the fixture's closeout gate. */
  protected async publishCompletedTurn(
    store: FsStore,
    turnId: string,
    context: TurnStartRuntimeContext
  ): Promise<void> {
    const turn = await store.completeTurn(
      turnId,
      { completedAt: new Date().toISOString(), status: 'completed' },
      { requestId: context.requestId }
    );
    await markSchedulerExecutionAttemptClosing(this.coreDb!, {
      attemptId: context.attemptId!,
      cause: 'turn-completed',
      outcomeRef: `turn:${turnId}:completed`,
    });
    const completedEvent = await store.publishSettledTurnEvent(turnId, {
      event: 'turn.completed',
      requestId: context.requestId,
      workspaceId: workspaceIdForOwner(turn.owner),
      threadId: turn.threadId,
      turnId,
      data: { type: 'turn-completed', stopReason: 'completed', turn },
    });
    store.emitTurnEvent(turnId, completedEvent);
  }

  /** Releases only this modeled executor's complete barriers; it owns no Native output or physical resident. */
  protected async releaseModeledTurn(store: FsStore, turnId: string): Promise<void> {
    const turn = store.getTurnById(turnId);
    for (const attempt of listSchedulerExecutionAttemptsForTurn(this.coreDb!, {
      workspaceId: workspaceIdForOwner(turn.owner),
      threadId: turn.threadId,
      turnId,
    })) {
      if (attempt.phase === 'closed') continue;
      const closing = await markSchedulerExecutionAttemptClosing(this.coreDb!, {
        attemptId: attempt.attemptId,
        cause: `turn-${turn.status}`,
        outcomeRef: `turn:${turnId}:${turn.status}`,
      });
      const proof = {
        terminalHandoff: true,
        output: true,
        evidence: true,
        outsideWorkspaceCollection: true,
        integrationDrain: true,
        routesRevoked: true,
      } as const;
      const correlation = schedulerExecutionCorrelation(closing);
      const released = await this.executionBackend!.release({ ...correlation, proof });
      await closeSchedulerExecutionAttemptWithFence(this.coreDb!, {
        correlation,
        proof,
        fenceRef: released.fenceRef!,
      });
    }
  }

  /**
   * Records one interrupt and marks the selected turn interrupted.
   *
   * @param store Store that owns the turn.
   * @param turnId Turn selected by the route.
   * @param _context Request correlation context.
   */
  public async interruptTurn(
    store: FsStore,
    turnId: string,
    _context: TurnCommandRuntimeContext = { requestId: null }
  ): Promise<void> {
    this.interruptCalls += 1;
    await store.updateTurn(turnId, {
      completedAt: new Date().toISOString(),
      status: 'interrupted',
    });
    if (this.coreDb) await this.releaseModeledTurn(store, turnId);
  }
}

/**
 * Keeps executor completion unresolved so admission can be observed independently.
 */
class HoldingTurnExecutor extends RecordingTurnExecutor {
  /** Signals actual executor entry, separately from command admission refusal. */
  public readonly launched = Promise.withResolvers<void>();
  /** Test-owned release of worker terminal publication. */
  public readonly completion = Promise.withResolvers<void>();
  /** Signals stored terminal status while executor cleanup is still held. */
  public readonly terminalPublished = Promise.withResolvers<void>();
  /** Test-owned release of executor cleanup after terminal publication. */
  public readonly cleanup = Promise.withResolvers<void>();
  /** Signals executor settlement, including controlled failure. */
  public readonly finished = Promise.withResolvers<void>();
  /** Whether the held executor has actually settled. */
  public completionObserved = false;

  /** @param fail Whether the admitted worker fails after release. */
  public constructor(private readonly fail: boolean) {
    super();
  }

  /**
   * Holds completion, then publishes a terminal Turn or a controlled startup failure.
   *
   * @param store Store that owns the admitted Turn.
   * @param turnId Exact scheduler-selected Turn.
   * @param _input Admitted worker input; the held-response fixture does not consume it.
   * @param context Existing scheduler runtime context.
   */
  public override async startTurn(
    store: FsStore,
    turnId: string,
    _input: string,
    context: TurnStartRuntimeContext = { requestId: null, workspaceRoots: [] }
  ): Promise<void> {
    this.startCalls += 1;
    await this.beginModeledTurn(store, turnId, context);
    this.launched.resolve();
    try {
      await this.completion.promise;
      if (this.fail) {
        await store.updateTurn(turnId, {
          completedAt: new Date().toISOString(),
          status: 'failed',
          error: { code: 'worker_start_failed', message: 'Controlled admitted failure.' },
        });
        throw new Error('Controlled admitted failure.');
      }
      // The recording fixture has no backend cleanup or evidence to materialize.
      await this.publishCompletedTurn(store, turnId, context);
      this.terminalPublished.resolve();
      await this.cleanup.promise;
      await this.releaseModeledTurn(store, turnId);
    } finally {
      this.completionObserved = true;
      this.finished.resolve();
    }
  }
}

/**
 * Creates a scheduler-backed app with an admitted Agent configuration.
 *
 * @param executor Turn executor installed in the app.
 * @param slug Stable temporary-directory label.
 * @param workerPlacement Configured scheduler placement.
 * @param manifest Exact authored Agent configuration admitted by the app.
 * @param persist Whether to use real Workspace SQLite for durable receipt observations.
 * @param config Runtime selection and model catalog overrides for the fixture.
 * @returns App, product store and Core database fixture.
 */
async function createSchedulerFixture(
  executor: RecordingTurnExecutor,
  slug: string,
  workerPlacement: 'local' | 'remote' = 'local',
  manifest: AgentManifest = createTestAgentSetup().manifest,
  persist = false,
  config?: Pick<CreateAppOptions, 'openKitConfig' | 'gatewayConfig'>
) {
  const dataRoot = mkdtempSync(join(tmpdir(), `openkit-turn-routes-${slug}-`));
  const coreDb = openCoreDb(dataRoot);
  applyMigrations(coreDb);
  // Prepare fixture-owned image evidence before any asynchronous native Core writer can start.
  const nanoHostStorage = await admitTestNativeEnvironmentForRoot(coreDb, manifest);
  const store = await createDemoStore({ dataRoot, ...(persist ? { coreDb } : {}) });
  executor.coreDb = coreDb;
  executor.executionBackend = new SimulatedTurnExecutor({ coreDb });
  const finishExecution = observeRecordingExecution(executor);
  ensureLocalUser(coreDb);
  recordWorkspaceOwnerMembership({
    coreDb,
    ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
    workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
  });
  const app = createApp({
    nanoHostStorage,
    ...config,
    agentManifests: [manifest],
    coreDb,
    providerRegistry: testProviderRegistry(),
    store,
    turnExecutor: executor,
    workerPlacement,
  });
  return {
    app,
    coreDb,
    dataRoot,
    store,
    finishExecution,
  };
}

/** Captures the original modeled execution and joins its exact Turn and final native release ACK. */
function observeRecordingExecution(executor: RecordingTurnExecutor) {
  const started = Promise.withResolvers<{ turnId: string; execution: Promise<void> }>();
  const originalStart = executor.startTurn.bind(executor);
  // Keep an earlier caller spy intact; replacing its implementation would call the same spy recursively.
  executor.startTurn = (...args) => {
    const execution = originalStart(...args);
    started.resolve({ turnId: args[1], execution });
    return execution;
  };
  return async (turnId: string) => {
    const observed = await started.promise;
    expect(observed.turnId).toBe(turnId);
    await observed.execution;
  };
}

/**
 * Creates public Turn operations over real native admission and a controlled outside peer.
 * @param slug Unique temporary-root label for the scenario.
 * @returns Real product owners, the native peer, and explicit execution/cleanup joins.
 */
async function createNativeTurnFixture(slug: string) {
  const dataRoot = mkdtempSync(join(tmpdir(), `openkit-native-turn-${slug}-`));
  const coreDb = openCoreDb(dataRoot);
  applyMigrations(coreDb);
  ensureLocalUser(coreDb);
  const store = await createDemoStore({ dataRoot, coreDb });
  const manifest = createTestAgentSetup({
    requiredCapabilities: ['trusted-worker-inference-relay'],
  }).manifest;
  const config = createRuntimeConfigManager({
    dataRoot,
    initialSnapshot: createInMemoryRuntimeConfigSnapshot({
      ...loadRuntimeConfig(dataRoot),
      agentManifests: [manifest],
      gatewayConfig: createTestGatewayConfig(),
      providerRegistry: testProviderRegistry(),
    }),
  });
  const nanoHostStorage = await admitTestNativeEnvironmentForRoot(coreDb, manifest);
  const native = await createNativeTaskAdmissionFixture(coreDb, store, {
    readRuntimeConfig: () => config.current(),
  });
  const admissions = vi.spyOn(productTurnOwners, 'observeTurnAdmission');
  const submissions = vi.spyOn(native.executor.executionBackend!, 'submit');
  const app = createApp({
    coreDb,
    dataRoot,
    store,
    turnExecutor: native.executor,
    nanoHostStorage,
    runtimeConfigManager: config,
    fileAdmission: native.fileAdmission,
    workerControlGateway: native.workerControlGateway,
  });
  const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
  recordWorkspaceOwnerMembership({ coreDb, ownerUserId: LOCAL_ACTOR.id, workspaceId });
  return {
    app,
    coreDb,
    dataRoot,
    store,
    native,
    async waitForLaunch(turnId: string) {
      await native.executionFor(turnId).launched.promise;
      const session = store.getAgentSession(store.getTurnById(turnId).agentSessionId!);
      const index = submissions.mock.calls.findIndex(
        ([input]) => input.inputRef === session.environmentPackageSnapshotId
      );
      expect(index).toBeGreaterThanOrEqual(0);
      const result = submissions.mock.results[index]!;
      if (result.type !== 'return') throw new Error('Native submit did not return its promise.');
      // Join real submit: peer acceptance precedes the native delivery journal acknowledgement.
      expect(await result.value).toMatchObject({ disposition: 'accepted' });
    },
    async finish() {
      await Promise.all(
        admissions.mock.results.filter((r) => r.type === 'return').map((r) => r.value.closeout)
      );
    },
    async cleanup() {
      const failures: unknown[] = [];
      try {
        for (const thread of store.listThreads(workspaceId))
          for (const turn of store.listThreadTurns(workspaceId, thread.id))
            native.executionFor(turn.id).completion.resolve();
        const settled = await Promise.allSettled(
          admissions.mock.results.filter((r) => r.type === 'return').map((r) => r.value.closeout)
        );
        for (const result of settled)
          if (result.status === 'rejected') failures.push(result.reason);
      } catch (error) {
        failures.push(error);
      } finally {
        await native.restore();
        admissions.mockRestore();
        submissions.mockRestore();
        try {
          await shutdownControlStoreWorkerClient();
          coreDb.sqlite.close();
          rmSync(dataRoot, { recursive: true, force: true });
        } catch (error) {
          failures.push(error);
        }
      }
      // Report cleanup separately so the original assertion remains the primary failure.
      expect.soft(failures, 'Native Turn fixture cleanup failures').toEqual([]);
    },
  };
}

/** Creates session authentication from one test-only user header. */
function createHeaderAuthStub(): BetterAuthServer {
  return {
    api: {
      getSession: async ({ headers }) => {
        const userId = headers.get('x-user-id');
        return userId ? { session: { id: `session_${userId}` }, user: { id: userId } } : null;
      },
    },
    handler: async () => Response.json({ status: 'auth-ok' }),
  };
}

/** Creates a server-mode scheduler fixture with an owner and an editor in one Workspace. */
async function createSharedSchedulerFixture(executor: RecordingTurnExecutor, slug: string) {
  const dataRoot = mkdtempSync(join(tmpdir(), `openkit-turn-routes-shared-${slug}-`));
  const coreDb = openCoreDb(dataRoot);
  applyMigrations(coreDb);
  ensureLocalUser(coreDb);
  const now = Date.now();
  const timestamp = new Date(now).toISOString();
  coreDb.sqlite
    .prepare(
      `INSERT INTO users (
        id, display_name, email, email_verified, created_at, updated_at, kind
      ) VALUES ('usr_00000000-0000-73d4-904a-d4c4b905df7c', 'Other User', 'other@example.com', false, ?, ?, 'human')`
    )
    .run(now, now);
  const store = await createDemoStore({ dataRoot, coreDb });
  recordWorkspaceOwnerMembership({
    coreDb,
    ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
    workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
  });
  coreDb.sqlite
    .prepare(
      `INSERT INTO workspace_members (
        workspace_id, user_id, status, invitation_id,
        joined_at, removed_at, revision, created_at, updated_at
      ) VALUES ('ws_00000000-0000-7000-8000-000000000001', 'usr_00000000-0000-73d4-904a-d4c4b905df7c', 'active', NULL, ?, NULL, 1, ?, ?)`
    )
    .run(timestamp, timestamp, timestamp);

  executor.coreDb = coreDb;
  executor.executionBackend = new SimulatedTurnExecutor({ coreDb });
  const finishExecution = observeRecordingExecution(executor);
  const app = createApp({
    agentManifests: [createTestAgentSetup().manifest],
    auth: createHeaderAuthStub(),
    coreDb,
    mode: 'server',
    providerRegistry: testProviderRegistry(),
    store,
    turnExecutor: executor,
  });
  return { app, coreDb, dataRoot, store, finishExecution };
}

/**
 * Observes the latest execution attempt for one product Turn.
 *
 * @param coreDb Open Core database.
 * @param turnId Product turn id.
 * @returns Stored attempt phase, when present.
 */
function readTurnAttempt(coreDb: CoreDb, turnId: string) {
  const exists = coreDb.sqlite
    .prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='scheduler_execution_attempts'"
    )
    .get();
  return exists
    ? (coreDb.sqlite
        .prepare(
          'SELECT phase FROM scheduler_execution_attempts WHERE turn_id = ? ORDER BY rowid DESC LIMIT 1'
        )
        .get(turnId) as { readonly phase: string } | undefined)
    : undefined;
}

/**
 * Reproduces the scheduler-owned deterministic turn id for failed-start orphan checks.
 *
 * @param canonicalActorRef Canonical serialized trigger ActorRef.
 * @param workspaceId Workspace id.
 * @param threadId Thread id.
 * @param requestId Turn-start request id.
 * @returns Scheduler-owned turn id.
 */
function schedulerTurnId(
  canonicalActorRef: string,
  workspaceId: string,
  threadId: string,
  requestId: string
): string {
  return deriveEntityId('tu', [canonicalActorRef, workspaceId, threadId, requestId, null]);
}

describe('generic turn routes', () => {
  it('starts and completes work with an explicit empty Agent input list', async () => {
    const executor = new RecordingTurnExecutor();
    const manifest = { ...createTestAgentSetup().manifest, workspace: { inputs: [] } };
    const fixture = await createSchedulerFixture(executor, 'empty-input', 'local', manifest);
    try {
      const response = await fixture.app.request(
        ...operationRequest(
          'turn.start',
          {},
          {
            body: JSON.stringify({
              workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
              threadId: 'th_00000000-0000-7000-8000-000000000001',
              agentId: manifest.id,
              input: 'Organize the supplied context',
              requestId: '00000000-0000-4000-8000-000000000399',
            }),
          }
        )
      );
      expect(response.status).toBe(202);
      const turn = TurnSchema.parse(await response.json());
      expect(turn.triggerSource).toEqual({ kind: 'user-input', summary: 'Direct Worker input.' });
      await fixture.finishExecution(turn.id);
      await vi.waitFor(() => expect(executor.startCalls).toBe(1));
      await vi.waitFor(() =>
        expect(
          fixture.store.getTurn(
            'ws_00000000-0000-7000-8000-000000000001',
            'th_00000000-0000-7000-8000-000000000001',
            turn.id
          ).status
        ).toBe('completed')
      );
    } finally {
      fixture.coreDb.sqlite.close();
    }
  });
  it('reads one turn through its owning workspace and thread path', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-turn-read-'));
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeWorkspaceProductReadHandles(dataRoot);
      rmSync(dataRoot, { recursive: true, force: true });
    });
    const store = await createDemoStore({ dataRoot });
    const turn = await store.createTurn(
      'ws_00000000-0000-7000-8000-000000000001',
      'th_00000000-0000-7000-8000-000000000001',
      'Read this turn',
      LOCAL_ACTOR
    );
    const app = createApp({ store, turnExecutor: new RecordingTurnExecutor() });

    const response = await app.request('/api/app/operations/turn.read', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: 'th_00000000-0000-7000-8000-000000000001',
        turnId: turn.id,
      }),
    });

    expect(response.status).toBe(200);
    expect(TurnReadProjectionSchema.parse(await response.json())).toEqual({
      ...turn,
      contextPackageDigest: null,
    });
  });

  it('omits AgentSession identity from ordinary turn reads while the durable Turn retains it', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-native-http-'));
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      rmSync(dataRoot, { recursive: true, force: true });
    });
    const store = await createDemoStore({ dataRoot });
    const turn = await store.createTurn(
      'ws_00000000-0000-7000-8000-000000000001',
      'th_00000000-0000-7000-8000-000000000001',
      'Hide AgentSession identity',
      LOCAL_ACTOR
    );
    await store.createAgentSession({
      id: 'as_00000000-0000-7271-8ba3-bea82b217022',
      agentId: 'agent_codex_host',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      threadId: 'th_00000000-0000-7000-8000-000000000001',
      status: 'ready',
      message: null,
      createdAt: turn.startedAt!,
      updatedAt: turn.startedAt!,
    });
    await store.updateTurn(turn.id, { agentSessionId: 'as_00000000-0000-7271-8ba3-bea82b217022' });
    const app = createApp({ store, turnExecutor: new RecordingTurnExecutor() });

    const response = await app.request('/api/app/operations/turn.read', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: 'th_00000000-0000-7000-8000-000000000001',
        turnId: turn.id,
      }),
    });
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(JSON.stringify(body)).not.toContain('agentSessionId');
    expect(
      store.getTurn(
        'ws_00000000-0000-7000-8000-000000000001',
        'th_00000000-0000-7000-8000-000000000001',
        turn.id
      ).agentSessionId
    ).toBe('as_00000000-0000-7271-8ba3-bea82b217022');
  });

  it('does not read a turn through a different workspace or thread path', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-turn-read-'));
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeWorkspaceProductReadHandles(dataRoot);
      rmSync(dataRoot, { recursive: true, force: true });
    });
    const store = await createDemoStore({ dataRoot });
    const turn = await store.createTurn(
      'ws_00000000-0000-7000-8000-000000000001',
      'th_00000000-0000-7000-8000-000000000001',
      'Keep this turn scoped',
      LOCAL_ACTOR
    );
    const app = createApp({ store, turnExecutor: new RecordingTurnExecutor() });

    for (const path of [
      `/api/workspaces/ws_7d54f339-a119-5221-bbbf-bfbf3e8a3f28/threads/th_00000000-0000-7000-8000-000000000001/turns/${turn.id}`,
      `/api/workspaces/ws_00000000-0000-7000-8000-000000000001/threads/th_00000000-0000-70ca-938d-c2a0530f9882/turns/${turn.id}`,
    ]) {
      const [, , , workspaceId, , threadId, , turnId] = path.split('/');
      const response = await app.request('/api/app/operations/turn.read', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ workspaceId, threadId, turnId }),
      });

      expect(response.status).toBe(404);
      expect(ApiErrorSchema.parse(await response.json()).code).toBe('not_found');
    }
  });

  it('rejects an interrupt scope mismatch before executor or store mutation', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-turn-route-'));
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeWorkspaceProductReadHandles(dataRoot);
      rmSync(dataRoot, { recursive: true, force: true });
    });
    const store = await createDemoStore({ dataRoot });
    const turn = await store.createTurn(
      'ws_00000000-0000-7000-8000-000000000001',
      'th_00000000-0000-7000-8000-000000000001',
      'Do not interrupt across scopes',
      LOCAL_ACTOR
    );
    const executor = new RecordingTurnExecutor();
    const app = createApp({ store, turnExecutor: executor });

    const response = await app.request(
      ...operationRequest(
        'turn.interrupt',
        {
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          threadId: 'th_00000000-0000-70ca-938d-c2a0530f9882',
          turnId: turn.id,
        },
        {
          method: 'POST',
          body: JSON.stringify({
            requestId: '00000000-0000-4000-8000-000000000306',
            threadId: turn.threadId,
            turnId: turn.id,
            workspaceId: workspaceIdForOwner(turn.owner),
          }),
          headers: { 'content-type': 'application/json' },
        }
      )
    );
    const payload = (await response.json()) as { readonly code?: string };

    expect({
      commandRecords: store.listCommandRequests().length,
      executorCalls: executor.interruptCalls,
      responseCode: payload.code,
      responseStatus: response.status,
      turnStatus: store.getTurn(workspaceIdForOwner(turn.owner), turn.threadId, turn.id).status,
    }).toEqual({
      commandRecords: 0,
      executorCalls: 0,
      responseCode: 'not_found',
      responseStatus: 404,
      turnStatus: 'running',
    });
  });

  it('returns typed unsupported without mutating when the executor cannot interrupt', async () => {
    const executor = new RecordingTurnExecutor({ interrupts: false, completeStarts: false });
    const started = vi.spyOn(executor, 'startTurn');
    const { app, store, coreDb, finishExecution } = await createSchedulerFixture(
      executor,
      'unsupported-interrupt'
    );
    try {
      const start = await app.request(
        ...operationRequest(
          'turn.start',
          {},
          {
            body: JSON.stringify({
              workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
              threadId: 'th_00000000-0000-7000-8000-000000000001',
              agentId: 'agent_codex_host',
              input: 'Unsupported interrupt',
              requestId: '00000000-0000-4000-8000-000000000308',
            }),
          }
        )
      );
      expect(start.status).toBe(202);
      const turn = TurnSchema.parse(await start.json());
      await finishExecution(turn.id);
      await vi.waitFor(() => expect(executor.startCalls).toBe(1));
      // The call counter precedes the original native submission acknowledgement.
      await started.mock.results[0]!.value;
      await setImmediate();
      const before = store.listCommandRequests();

      const response = await app.request(
        ...operationRequest(
          'turn.interrupt',
          {
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
            threadId: 'th_00000000-0000-7000-8000-000000000001',
            turnId: turn.id,
          },
          {
            method: 'POST',
            body: JSON.stringify({
              requestId: '00000000-0000-4000-8000-000000000307',
              threadId: turn.threadId,
              turnId: turn.id,
              workspaceId: workspaceIdForOwner(turn.owner),
            }),
            headers: { 'content-type': 'application/json' },
          }
        )
      );
      const payload = (await response.json()) as { readonly code?: string };

      expect({
        commandRecords: store.listCommandRequests().length,
        executorCalls: executor.interruptCalls,
        responseCode: payload.code,
        responseStatus: response.status,
        turnStatus: store.getTurn(workspaceIdForOwner(turn.owner), turn.threadId, turn.id).status,
      }).toEqual({
        commandRecords: before.length,
        executorCalls: 0,
        responseCode: 'interrupts_not_supported',
        responseStatus: 501,
        turnStatus: 'running',
      });
      expect(store.listCommandRequests()).toEqual(before);
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('does not rewrite a terminal turn through a new interrupt command', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-turn-route-'));
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeWorkspaceProductReadHandles(dataRoot);
      rmSync(dataRoot, { recursive: true, force: true });
    });
    const store = await createDemoStore({ dataRoot });
    const created = await store.createTurn(
      'ws_00000000-0000-7000-8000-000000000001',
      'th_00000000-0000-7000-8000-000000000001',
      'Already complete',
      LOCAL_ACTOR
    );
    const turn = await store.updateTurn(created.id, {
      completedAt: '2026-07-12T00:00:00.000Z',
      status: 'completed',
    });
    const executor = new RecordingTurnExecutor();
    const app = createApp({ store, turnExecutor: executor });

    const response = await app.request(
      ...operationRequest(
        'turn.interrupt',
        {
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          threadId: 'th_00000000-0000-7000-8000-000000000001',
          turnId: turn.id,
        },
        {
          method: 'POST',
          body: JSON.stringify({
            requestId: '00000000-0000-4000-8000-000000000308',
            threadId: turn.threadId,
            turnId: turn.id,
            workspaceId: workspaceIdForOwner(turn.owner),
          }),
          headers: { 'content-type': 'application/json' },
        }
      )
    );
    const payload = (await response.json()) as { readonly code?: string };
    const storedTurn = store.getTurn(workspaceIdForOwner(turn.owner), turn.threadId, turn.id);

    expect({
      commandRecords: store.listCommandRequests().length,
      completedAtUnchanged: storedTurn.completedAt === turn.completedAt,
      executorCalls: executor.interruptCalls,
      responseCode: payload.code,
      responseStatus: response.status,
      turnStatus: storedTurn.status,
    }).toEqual({
      commandRecords: 0,
      completedAtUnchanged: true,
      executorCalls: 0,
      responseCode: 'turn_not_interruptible',
      responseStatus: 409,
      turnStatus: 'completed',
    });
  });

  it('rejects a UserInput Gate response from a different Workspace editor', async () => {
    const executor = new RecordingTurnExecutor({ completeStarts: false });
    const fixture = await createSharedSchedulerFixture(executor, 'responsible-user');
    const startRequestId = '00000000-0000-4000-8000-000000000410';

    try {
      const startResponse = await fixture.app.request(
        ...operationRequest(
          'turn.start',
          {},
          {
            method: 'POST',
            body: JSON.stringify({
              agentId: 'agent_codex_host',
              input: 'Pause for the responsible user.',
              requestId: startRequestId,
              threadId: 'th_00000000-0000-7000-8000-000000000001',
              workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
            }),
            headers: {
              'content-type': 'application/json',
              'x-user-id': 'usr_00000000-0000-7000-8000-000000000001',
            },
          }
        )
      );
      expect(startResponse.status, await startResponse.clone().text()).toBe(202);
      const turn = TurnSchema.parse(await startResponse.json());
      await vi.waitFor(() => expect(executor.startCalls).toBe(1));
      await setImmediate();
      const acceptedAt = turn.startedAt ?? new Date().toISOString();
      const requestItem: Parameters<FsStore['createItem']>[0] = {
        id: testEntityId('it', `it_responsible_user_${turn.id}`),
        owner: { kind: 'workspace', workspaceId: workspaceIdForOwner(turn.owner) },
        threadId: turn.threadId,
        turnId: turn.id,
        type: 'user-input-request',
        status: 'completed',
        responsibleUserId: 'usr_00000000-0000-7000-8000-000000000001',
        userInputRequestId: `ui_responsible_user_${turn.id}`,
        prompt: 'Only the responsible user may answer.',
        questions: [
          {
            id: 'choice',
            header: 'Choice',
            question: 'Continue?',
            options: null,
            isOther: false,
            isSecret: false,
          },
        ],
        createdAt: acceptedAt,
        completedAt: acceptedAt,
      };
      const workspaceDb = openWorkspaceDb(
        fixture.dataRoot,
        'ws_00000000-0000-7000-8000-000000000001'
      );
      try {
        applyScopedMigrations(workspaceDb);
        await raiseRecordedPendingRequest(
          fixture.store,
          workspaceDb.sqlite,
          {
            requestId: requestItem.userInputRequestId,
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
            threadId: 'th_00000000-0000-7000-8000-000000000001',
            raisingTurnId: turn.id,
            requestItemId: requestItem.id,
            kind: 'user-input',
            requesterKind: 'assistant',
            responsibleUserId: 'usr_00000000-0000-7000-8000-000000000001',
            questions: requestItem.type === 'user-input-request' ? requestItem.questions : [],
            questionDigest: 'digest-responsible-user',
            now: acceptedAt,
          },
          requestItem
        );
      } finally {
        workspaceDb.sqlite.close();
      }

      const response = await fixture.app.request(
        ...operationRequest(
          'question.answer',
          { userInputRequestId: requestItem.userInputRequestId },
          {
            method: 'POST',
            body: JSON.stringify({
              answers: { choice: ['Continue'] },
              requestId: '00000000-0000-4000-8000-000000000411',
              threadId: 'th_00000000-0000-7000-8000-000000000001',
              userInputRequestId: requestItem.userInputRequestId,
              workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
            }),
            headers: {
              'content-type': 'application/json',
              'x-user-id': 'usr_00000000-0000-73d4-904a-d4c4b905df7c',
            },
          }
        )
      );

      expect(response.status, await response.clone().text()).toBe(403);
      expect(ApiErrorSchema.parse(await response.json()).code).toBe('workspace_access_denied');
      expect(
        fixture.store.getTurn(
          'ws_00000000-0000-7000-8000-000000000001',
          'th_00000000-0000-7000-8000-000000000001',
          turn.id
        ).status
      ).toBe('running');
      expect(
        fixture.store
          .listThreadItems(
            'ws_00000000-0000-7000-8000-000000000001',
            'th_00000000-0000-7000-8000-000000000001'
          )
          .filter((item) => item.type === 'user-input-response')
      ).toEqual([]);
    } finally {
      fixture.coreDb.sqlite.close();
    }
  });

  it.each(['manifest', 'shim', 'environment', 'configuration', 'transient'] as const)(
    'preserves pre-acceptance validation and fails an accepted Turn in place after preparation refusal: %s',
    async (failure) => {
      const executor = new RecordingTurnExecutor();
      const manifest = createTestAgentSetup().manifest;
      if (failure === 'manifest' || failure === 'shim') {
        const missingPath =
          failure === 'manifest' ? '/usr/local/bin/node' : '/usr/local/bin/openkit-worker-shim';
        manifest.runtime.binaries = manifest.runtime.binaries.filter(
          (binary) => binary.path !== missingPath
        );
      } else if (failure === 'environment') {
        manifest.runtime.environment = { OPENKIT_AGENT_PACKAGE: 'authored-conflict' };
      } else if (failure === 'configuration') {
        manifest.requiredFeatures = ['unsupported.preparation.feature'];
        // A recoverable catalog gap cannot make an independent input-bound refusal retryable.
        manifest.models.preferredLogicalModelId = 'unavailable-model';
      }
      const prepare = vi.spyOn(executor, 'prepareAgentSessionForTurn');
      if (failure === 'transient') {
        // Identical text is not evidence of deterministic manifest resolution failure.
        prepare.mockRejectedValue(
          new Error('Agent manifest does not declare required control binary: /usr/local/bin/node')
        );
      }
      const fixture = await createSchedulerFixture(
        executor,
        `preparation-${failure}`,
        'local',
        manifest
      );
      const requestId = '00000000-0000-4000-8000-000000000399';
      const itemsBefore = fixture.store.listThreadItems(
        'ws_00000000-0000-7000-8000-000000000001',
        'th_00000000-0000-7000-8000-000000000001'
      );
      try {
        const response = await fixture.app.request(
          ...operationRequest(
            'turn.start',
            {},
            {
              method: 'POST',
              body: JSON.stringify({
                agentId: manifest.id,
                input: 'Prepare this admitted Agent',
                requestId,
                threadId: 'th_00000000-0000-7000-8000-000000000001',
                workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
              }),
              headers: { 'content-type': 'application/json' },
            }
          )
        );
        const preAcceptance =
          failure === 'configuration' || failure === 'manifest' || failure === 'shim';
        if (preAcceptance) {
          expect(response.status).toBe(409);
          expect(ApiErrorSchema.parse(await response.json()).code).toBe('agent_not_ready');
        } else {
          expect(response.status).toBe(202);
          const accepted = TurnSchema.parse(await response.json());
          expect(accepted.id).toBe(
            schedulerTurnId(
              JSON.stringify(LOCAL_ACTOR),
              'ws_00000000-0000-7000-8000-000000000001',
              'th_00000000-0000-7000-8000-000000000001',
              requestId
            )
          );
          await vi.waitFor(() => {
            expect(readTurnAttempt(fixture.coreDb, accepted.id)?.phase).toBe('closed');
            expect(fixture.store.getTurnById(accepted.id).status).toBe('failed');
          });
          expect(fixture.store.getTurnById(accepted.id)).toMatchObject({
            status: 'failed',
            error: { code: 'worker_preparation_failed', message: expect.any(String) },
          });
          expect(
            fixture.coreDb.sqlite
              .prepare(
                'SELECT disposition, operation_id FROM scheduler_execution_attempts WHERE turn_id = ?'
              )
              .get(accepted.id)
          ).toEqual({ disposition: 'not_accepted', operation_id: null });
          expect(
            fixture.store.getCommandRequest('turn.start', requestId, {
              workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
              threadId: 'th_00000000-0000-7000-8000-000000000001',
            })
          ).toMatchObject({ response: { kind: 'turn', id: accepted.id } });
        }
        const readAdmission = () =>
          fixture.coreDb.sqlite
            .prepare(
              'SELECT queue_entry_id AS queueEntryId, status FROM scheduler_admission_entries WHERE request_id = ?'
            )
            .all(requestId);
        const admissions = readAdmission();
        expect(admissions).toEqual(
          preAcceptance
            ? []
            : [
                {
                  queueEntryId: `queue_${requestId}_${createHash('sha256')
                    .update(
                      `${JSON.stringify(LOCAL_ACTOR)}:ws_00000000-0000-7000-8000-000000000001:th_00000000-0000-7000-8000-000000000001:${requestId}`
                    )
                    .digest('hex')
                    .slice(0, 16)}`,
                  status: 'admitted',
                },
              ]
        );
        if (preAcceptance) {
          expect(
            fixture.coreDb.sqlite
              .prepare('SELECT attempt_id FROM scheduler_execution_attempts')
              .all()
          ).toEqual([]);
          expect(
            fixture.store.listThreadTurns(
              'ws_00000000-0000-7000-8000-000000000001',
              'th_00000000-0000-7000-8000-000000000001'
            )
          ).toEqual([]);
          expect(fixture.store.listCommandRequests()).toEqual([]);
          expect(
            fixture.store.listThreadItems(
              'ws_00000000-0000-7000-8000-000000000001',
              'th_00000000-0000-7000-8000-000000000001'
            )
          ).toEqual(itemsBefore);
        }
        expect(prepare).toHaveBeenCalledTimes(preAcceptance ? 0 : 1);
        expect(executor.startCalls).toBe(0);
        const snapshot = createInMemoryRuntimeConfigSnapshot({
          agentManifests: [manifest],
          dataRoot: fixture.coreDb.dataRoot,
          gatewayConfig: createTestGatewayConfig(),
          providerRegistry: testProviderRegistry(),
        });
        const service = startSchedulerDispatchRetryService({
          coreDb: fixture.coreDb,
          store: fixture.store,
          turnExecutor: executor,
          executionBackend: executor.executionBackend!,
          runtimeConfigSnapshot: () => snapshot,
          intervalMs: 30_000,
          setInterval: () => null,
          clearInterval: () => {},
        });
        try {
          const result = await service.runOnce();
          expect(result?.terminalResult).toEqual({ status: 'queued', reason: 'no-queued-entry' });
          expect(prepare).toHaveBeenCalledTimes(preAcceptance ? 0 : 1);
          expect(readAdmission()).toEqual(admissions);
          expect(executor.startCalls).toBe(0);
        } finally {
          service.stop();
        }
      } finally {
        fixture.coreDb.sqlite.close();
      }
    }
  );

  it('closes the execution attempt when a new Turn completes synchronously', async () => {
    const executor = new RecordingTurnExecutor();
    const fixture = await createSchedulerFixture(executor, 'completed-lease');

    try {
      const response = await fixture.app.request(
        ...operationRequest(
          'turn.start',
          {},
          {
            method: 'POST',
            body: JSON.stringify({
              agentId: 'agent_codex_host',
              input: 'Complete synchronously',
              requestId: '00000000-0000-4000-8000-000000000301',
              threadId: 'th_00000000-0000-7000-8000-000000000001',
              workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
            }),
            headers: { 'content-type': 'application/json' },
          }
        )
      );
      const turn = TurnSchema.parse(await response.json());

      expect(response.status).toBe(202);
      expect(turn.status).toBe('pending');
      await fixture.finishExecution(turn.id);
      await vi.waitFor(() =>
        expect(readTurnAttempt(fixture.coreDb, turn.id)?.phase).toBe('closed')
      );
      expect(fixture.store.getTurnById(turn.id).status).toBe('completed');
      expect(readTurnAttempt(fixture.coreDb, turn.id)).toEqual({
        phase: 'closed',
      });
    } finally {
      fixture.coreDb.sqlite.close();
    }
  });

  it('acknowledges and launches a product Turn in a remote deployment', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-07-06T00:00:00.000Z'));
    const liveness = Promise.withResolvers<ReturnType<typeof requireNanoHostExecutionAttempt>>();
    const executor = new RecordingTurnExecutor();
    const startTurn = executor.startTurn.bind(executor);
    executor.startTurn = async (...args) => {
      try {
        liveness.resolve(requireNanoHostExecutionAttempt(executor.coreDb!, args[3]!.attemptId!));
      } catch (error) {
        liveness.reject(error);
      }
      await startTurn(...args);
    };
    const admissions = vi.spyOn(productTurnOwners, 'observeTurnAdmission');
    let fixture: Awaited<ReturnType<typeof createSchedulerFixture>> | undefined;
    let primaryError: unknown;
    let hasPrimaryError = false;
    const cleanupFailures: unknown[] = [];

    try {
      fixture = await createSchedulerFixture(executor, 'remote-placement', 'remote');
      const response = await fixture.app.request(
        ...operationRequest(
          'turn.start',
          {},
          {
            method: 'POST',
            body: JSON.stringify({
              agentId: 'agent_codex_host',
              input: 'Run on the remote target',
              requestId: '00000000-0000-4000-8000-000000000309',
              threadId: 'th_00000000-0000-7000-8000-000000000001',
              workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
            }),
            headers: { 'content-type': 'application/json' },
          }
        )
      );
      expect(response.status).toBe(202);
      const turn = TurnSchema.parse(await response.json());
      await vi.waitFor(() => expect(executor.startCalls).toBe(1));
      // Observe the exact prepared attempt before the modeled submit, through the Native projection.
      const nativeLiveness = await liveness.promise;
      expect(nativeLiveness).toMatchObject({ turnId: turn.id, backendId: 'nanohost' });
      expect(
        Date.parse(nativeLiveness.startupDeadline) - Date.parse(nativeLiveness.createdAt)
      ).toBe(1_500_000);
      // Before the first heartbeat, startup remains the effective liveness gate.
      expect(nativeLiveness.lastAcceptedHeartbeatAt).toBeNull();
      expect(nativeLiveness.heartbeatDeadline).toBe(nativeLiveness.startupDeadline);
      expect(nativeLiveness.heartbeatTimeoutMs).toBe(30_000);
    } catch (error) {
      hasPrimaryError = true;
      primaryError = error;
    } finally {
      try {
        if (fixture) {
          try {
            await Promise.all(
              admissions.mock.results
                .filter((result) => result.type === 'return')
                .map((result) => result.value.closeout)
            );
            expect(
              readTurnAttempt(
                fixture.coreDb,
                fixture.store.listThreadTurns(
                  'ws_00000000-0000-7000-8000-000000000001',
                  'th_00000000-0000-7000-8000-000000000001'
                )[0]!.id
              )?.phase
            ).toBe('closed');
          } catch (error) {
            cleanupFailures.push(error);
          } finally {
            try {
              fixture.coreDb.sqlite.close();
            } catch (error) {
              cleanupFailures.push(error);
            }
          }
        }
      } finally {
        try {
          admissions.mockRestore();
        } finally {
          vi.useRealTimers();
        }
      }
    }
    if (hasPrimaryError) {
      expect.soft(cleanupFailures, 'Remote Turn fixture cleanup failures').toEqual([]);
      throw primaryError;
    }
    if (cleanupFailures.length > 0)
      throw cleanupFailures.length === 1
        ? cleanupFailures[0]
        : new AggregateError(cleanupFailures, 'Remote Turn fixture cleanup failed.');
  });

  it('releases the exact native Turn after a supported interrupt', async () => {
    const fixture = await createNativeTurnFixture('interrupt');
    const { app, store, native } = fixture;
    const scope = {
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      threadId: 'th_00000000-0000-7000-8000-000000000001',
    };
    const input = {
      ...scope,
      agentId: 'agent_codex_host',
      input: 'Wait for Stop.',
      requestId: '00000000-0000-4000-8000-000000000302',
    };
    try {
      const started = await app.request(
        ...operationRequest('turn.start', {}, { body: JSON.stringify(input) })
      );
      expect(started.status).toBe(202);
      const original = ProductTurnSchema.parse(await started.json());
      await fixture.waitForLaunch(original.id);
      const history = structuredClone(
        store.getTurnById(original.id).items.filter((item) => item.status === 'completed')
      );
      expect(history.length).toBeGreaterThan(0);
      const interrupted = await app.request(
        ...operationRequest(
          'turn.interrupt',
          { ...scope, turnId: original.id },
          {
            body: JSON.stringify({
              ...scope,
              turnId: original.id,
              requestId: '00000000-0000-4000-8000-000000000303',
            }),
          }
        )
      );
      expect(interrupted.status).toBe(200);
      expect(ProductTurnSchema.parse(await interrupted.json()).id).toBe(original.id);
      await native.executionFor(original.id).execution;
      await fixture.finish();
      expect(store.getTurnById(original.id).status).toBe('interrupted');
      // Protocol Turn Interruption: finalized history survives; fresh work needs settled exclusion.
      expect(store.getTurnById(original.id).items).toEqual(expect.arrayContaining(history));
      expect(native.executor.launches).toBe(1);
      const successor = await app.request(
        ...operationRequest(
          'turn.start',
          {},
          {
            body: JSON.stringify({ ...input, requestId: '00000000-0000-4000-8000-000000000305' }),
          }
        )
      );
      expect(successor.status).toBe(202);
      const next = ProductTurnSchema.parse(await successor.json());
      expect(next.id).not.toBe(original.id);
      await fixture.waitForLaunch(next.id);
      expect(store.getTurnById(original.id).status).toBe('interrupted');
      expect(native.executor.launches).toBe(2);
    } finally {
      await fixture.cleanup();
    }
  });

  it('replays a successful turn start before revalidating mutable Agent configuration', async () => {
    const executor = new RecordingTurnExecutor();
    const manifest = createTestAgentSetup().manifest;
    const fixture = await createSchedulerFixture(
      executor,
      'configuration-replay',
      'local',
      manifest
    );
    const body = {
      agentId: 'agent_codex_host',
      input: 'Replay this completed turn',
      requestId: '00000000-0000-4000-8000-000000000304',
      threadId: 'th_00000000-0000-7000-8000-000000000001',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    };

    try {
      const firstResponse = await fixture.app.request(
        ...operationRequest(
          'turn.start',
          {},
          {
            method: 'POST',
            body: JSON.stringify(body),
            headers: { 'content-type': 'application/json' },
          }
        )
      );
      const firstTurn = TurnSchema.parse(await firstResponse.json());
      await fixture.finishExecution(firstTurn.id);
      await vi.waitFor(() =>
        expect(readTurnAttempt(fixture.coreDb, firstTurn.id)?.phase).toBe('closed')
      );
      manifest.requiredFeatures = ['unsupported.replay.feature'];

      const replayResponse = await fixture.app.request(
        ...operationRequest(
          'turn.start',
          {},
          {
            method: 'POST',
            body: JSON.stringify(body),
            headers: { 'content-type': 'application/json' },
          }
        )
      );
      const replayPayload = (await replayResponse.json()) as { readonly id?: string };

      expect({
        executorStarts: executor.startCalls,
        firstStatus: firstResponse.status,
        replayedTurnId: replayPayload.id,
        replayStatus: replayResponse.status,
      }).toEqual({
        executorStarts: 1,
        firstStatus: 202,
        replayedTurnId: firstTurn.id,
        replayStatus: 202,
      });
    } finally {
      fixture.coreDb.sqlite.close();
    }
  });

  it('starts and replays a direct turn under one presented cross-Workspace admin token', async () => {
    const executor = new RecordingTurnExecutor();
    const admissions = vi.spyOn(productTurnOwners, 'observeTurnAdmission');
    let fixture: Awaited<ReturnType<typeof createSharedSchedulerFixture>> | undefined;

    try {
      fixture = await createSharedSchedulerFixture(executor, 'admin-direct-turn');
      const now = Date.now();
      fixture.coreDb.sqlite
        .prepare(
          `INSERT INTO users (
            id, display_name, email, email_verified, created_at, updated_at, kind, status
          ) VALUES ('usr_00000000-0000-79cf-b70a-b5595737412e', 'Admin', 'admin-nomember@example.com', false, ?, ?, 'human', 'active')`
        )
        .run(now, now);
      const issued = createOpenKitAccessTokenRecord(fixture.coreDb, {
        expiresAt: '2099-01-01T00:00:00.000Z',
        ownerUserId: 'usr_00000000-0000-79cf-b70a-b5595737412e',
        scope: 'server-admin',
        workspaceIds: [],
      });
      const body = {
        agentId: 'agent_codex_host',
        input: 'Run the directly requested task.',
        requestId: '00000000-0000-4000-8000-000000000304',
        threadId: 'th_00000000-0000-7000-8000-000000000001',
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      };
      const request = () =>
        fixture!.app.request(
          ...operationRequest(
            'turn.start',
            {},
            {
              method: 'POST',
              body: JSON.stringify(body),
              headers: {
                authorization: `Bearer ${issued.secret}`,
                'content-type': 'application/json',
              },
            }
          )
        );
      const first = await request();
      expect(first.status, await first.clone().text()).toBe(202);
      const turn = TurnSchema.parse(await first.json());
      expect(
        fixture.coreDb.sqlite
          .prepare(
            `SELECT server_admin_token_id AS tokenId, trigger_actor_json AS triggerActorJson
             FROM scheduler_admission_entries WHERE turn_id = ?`
          )
          .get(turn.id)
      ).toEqual({
        tokenId: issued.tokenId,
        triggerActorJson: JSON.stringify({
          kind: 'user',
          id: 'usr_00000000-0000-79cf-b70a-b5595737412e',
        }),
      });
      await fixture.finishExecution(turn.id);
      await vi.waitFor(() =>
        expect(readTurnAttempt(fixture.coreDb, turn.id)?.phase).toBe('closed')
      );
      expect(readTurnAttempt(fixture.coreDb, turn.id)?.phase).toBe('closed');
      const replay = await request();
      expect(replay.status, await replay.clone().text()).toBe(202);
      expect(TurnSchema.parse(await replay.json()).id).toBe(turn.id);
      expect(executor.startCalls).toBe(1);
      expect(
        fixture.coreDb.sqlite
          .prepare('SELECT COUNT(*) AS count FROM scheduler_admission_entries WHERE turn_id = ?')
          .get(turn.id)
      ).toEqual({ count: 1 });
    } finally {
      try {
        fixture?.coreDb.sqlite.close();
      } finally {
        admissions.mockRestore();
      }
    }
  });

  it('rejects an invalid thread before scheduler, store, or source-context side effects', async () => {
    const executor = new RecordingTurnExecutor({ completeStarts: false });
    const fixture = await createSchedulerFixture(executor, 'invalid-thread');
    const requestId = '00000000-0000-4000-8000-000000000305';
    const threadId = 'th_00000000-0000-70ca-938d-c2a0530f9882';
    const turnId = schedulerTurnId(
      JSON.stringify({ kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' }),
      'ws_00000000-0000-7000-8000-000000000001',
      threadId,
      requestId
    );
    const sourceCatalogPath = join(
      fixture.coreDb.dataRoot,
      'workspaces',
      'ws_00000000-0000-7000-8000-000000000001',
      'config',
      'data-sources.jsonc'
    );
    rmSync(sourceCatalogPath, { force: true });

    try {
      const response = await fixture.app.request(
        ...operationRequest(
          'turn.start',
          {},
          {
            method: 'POST',
            body: JSON.stringify({
              agentId: 'agent_codex_host',
              input: 'Do not admit an invalid thread',
              requestId,
              threadId,
              workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
            }),
            headers: { 'content-type': 'application/json' },
          }
        )
      );
      const payload = (await response.json()) as { readonly code?: string };
      const admissionCount = (
        fixture.coreDb.sqlite
          .prepare('SELECT COUNT(*) AS count FROM scheduler_admission_entries WHERE request_id = ?')
          .get(requestId) as { readonly count: number }
      ).count;
      let orphanTurnExists = true;
      try {
        fixture.store.getTurnById(turnId);
      } catch {
        orphanTurnExists = false;
      }

      expect({
        attemptCount: readTurnAttempt(fixture.coreDb, turnId) ? 1 : 0,
        admissionCount,
        commandRecords: fixture.store.listCommandRequests().length,
        executorStarts: executor.startCalls,
        orphanTurnExists,
        responseCode: payload.code,
        responseStatus: response.status,
        sourceCatalogExists: existsSync(sourceCatalogPath),
      }).toEqual({
        attemptCount: 0,
        admissionCount: 0,
        commandRecords: 0,
        executorStarts: 0,
        orphanTurnExists: false,
        responseCode: 'not_found',
        responseStatus: 404,
        sourceCatalogExists: false,
      });
    } finally {
      fixture.coreDb.sqlite.close();
    }
  });
});

// Simulated continuity receives fixture-owned confirmed image evidence before metadata resolution.
vi.mock('./runtime/agent-environment.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./runtime/agent-environment.js')>();
  const { withTestPreparedNativeEnvironment } = await import(
    './test-support/native-environment.js'
  );
  return withTestPreparedNativeEnvironment(actual);
});

describe('Core Turn durable admission response', () => {
  it.each(['turn.start', 'conversation.submit'] as const)(
    '%s refuses the shipped disabled DeepSeek Agent before publishing work',
    async (operation) => {
      const path = new URL('../data-templates/config/agents/deepseek.agent.jsonc', import.meta.url);
      const manifest = AuthoredAgentConfigSchema.parse(
        parseJsoncObject(readFileSync(path, 'utf8'), path.pathname)
      );
      const executor = new RecordingTurnExecutor();
      const { app, coreDb, dataRoot, store } = await createSchedulerFixture(
        executor,
        'disabled-deepseek',
        'local',
        manifest,
        true,
        {
          openKitConfig: { defaults: { defaultAgentId: manifest.id } },
          gatewayConfig: createTestGatewayConfig({ logicalModelId: 'smart' }),
        }
      );
      const admissions = vi.spyOn(productTurnOwners, 'observeTurnAdmission');
      const workerLoops = vi.spyOn(workerLoopOwners, 'runWorkerTurnLoop');
      const prepare = vi.spyOn(executor, 'prepareAgentSessionForTurn');
      const requestId = '00000000-0000-4000-8000-000000000992';

      const scope = { workspaceId: DEMO_WORKSPACE_ID, threadId: DEMO_THREAD_ID };
      const selection =
        operation === 'turn.start'
          ? { agentId: manifest.id, profileId: 'default', modelId: 'smart' }
          : { targetRef: 'new-task-worker', logicalModelId: 'smart' };
      try {
        const response = await app.request(
          ...operationRequest(operation, scope, {
            body: JSON.stringify({ ...selection, input: 'Run a bounded worker.', requestId }),
          })
        );
        // Join any dispatch that the operation started before testing for effects.
        await Promise.allSettled([
          ...admissions.mock.results.map((result) => result.value.closeout),
          ...workerLoops.mock.results.map((result) => result.value),
        ]);

        expect.soft(response.status).toBe(409);
        expect.soft(await response.json()).toMatchObject({
          code: 'agent_not_ready',
          message: 'Agent agent_deepseek readiness is disabled.',
        });
        expect
          .soft(coreDb.sqlite.prepare('SELECT 1 FROM scheduler_admission_entries LIMIT 1').get())
          .toBeUndefined();
        expect
          .soft(
            store
              .listThreads(DEMO_WORKSPACE_ID)
              .flatMap(({ id }) => store.listThreadTurns(DEMO_WORKSPACE_ID, id))
          )
          .toEqual([]);
        expect.soft(store.listCommandRequests()).toEqual([]);
        expect(prepare).not.toHaveBeenCalled();
        expect(executor.startCalls).toBe(0);
      } finally {
        admissions.mockRestore();
        workerLoops.mockRestore();
        await disposeTestStore(dataRoot, coreDb);
      }
    }
  );

  it.each(['http', 'remote-mcp', 'failure'] as const)(
    'returns %s admission and receipt before worker completion',
    async (entry) => {
      const executor = new HoldingTurnExecutor(entry === 'failure');
      const { app, coreDb, dataRoot, store } = await createSchedulerFixture(
        executor,
        entry,
        'local',
        createTestAgentSetup().manifest,
        true
      );
      const requestId = '00000000-0000-4000-8000-000000000991';
      const scope = {
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: 'th_00000000-0000-7000-8000-000000000001',
      };
      const input = {
        ...scope,
        agentId: 'agent_codex_host',
        input: 'Run a bounded worker.',
        requestId,
      };
      const token =
        entry === 'remote-mcp'
          ? createOpenKitAccessTokenRecord(coreDb, {
              ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
              scope: 'workspace',
              workspaceIds: ['ws_00000000-0000-7000-8000-000000000001'],
              expiresAt: '2099-01-01T00:00:00.000Z',
            })
          : null;
      /** Invokes the actual HTTP or MCP call binding. */
      const submit = (text = input.input) =>
        token
          ? app.request('http://127.0.0.1/mcp', {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                accept: 'application/json, text/event-stream',
                authorization: `Bearer ${token.secret}`,
              },
              body: JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                method: 'tools/call',
                params: {
                  name: 'openkit_call',
                  arguments: { operation: 'turn.start', input: { ...input, input: text } },
                },
              }),
            })
          : app.request('/api/app/operations/turn.start', {
              method: 'POST',
              headers: { 'content-type': 'application/json', 'x-openkit-request-id': requestId },
              body: JSON.stringify({ ...input, input: text }),
            });
      let responseObserved = false;
      let receiptAtResponse: undefined | ReturnType<FsStore['getCommandRequest']>;
      const pending = Promise.resolve(submit()).then((response) => {
        receiptAtResponse = store.getCommandRequest('turn.start', requestId, scope);
        responseObserved = true;
        return response;
      });
      try {
        await pending;
        expect(responseObserved).toBe(true);
        expect(executor.completionObserved).toBe(false);
        const response = await pending;
        expect(response.status).toBe(token ? 200 : 202);
        const wire = await response.json();
        if (token) expect(wire.result.isError).not.toBe(true);
        const turn = ProductTurnSchema.parse(
          token ? JSON.parse(wire.result.content[0].text) : wire
        );
        expect(['pending', 'running']).toContain(turn.status);
        expect(turn.completedAt).toBeNull();
        const receipt = receiptAtResponse!;
        expect(receipt).toMatchObject({
          command: 'turn.start',
          requestId,
          response: { kind: 'turn', id: turn.id },
        });
        // A second store reads the already-published receipt from Workspace SQLite.
        expect(
          (await createDemoStore({ dataRoot, coreDb })).getCommandRequest(
            'turn.start',
            requestId,
            scope
          )
        ).toEqual(receipt);

        const replay = await submit();
        expect(replay.status).toBe(token ? 200 : 202);
        const replayWire = await replay.json();
        expect(
          ProductTurnSchema.parse(
            token ? JSON.parse(replayWire.result.content[0].text) : replayWire
          ).id
        ).toBe(turn.id);
        expect(executor.completionObserved).toBe(false);
        const conflict = await submit('Different semantic input.');
        expect(conflict.status).toBe(token ? 200 : 409);
        const refused = await conflict.json();
        if (token) expect(refused.result.isError).toBe(true);
        expect(token ? JSON.parse(refused.result.content[0].text) : refused).toMatchObject({
          code: 'idempotency_key_conflict',
        });
        // Launch is a separate eventual predicate; a receipt may precede this tick.
        await vi.waitFor(() => expect(executor.startCalls).toBe(1));
        expect(readTurnAttempt(coreDb, turn.id)?.phase).toBe('open');
        expect(store.listThreadTurns(scope.workspaceId, scope.threadId)).toHaveLength(1);
        executor.completion.resolve();
        if (entry !== 'failure') {
          await executor.terminalPublished.promise;
          expect(store.getTurnById(turn.id).status).toBe('completed');
          expect(readTurnAttempt(coreDb, turn.id)?.phase).toBe('closing');

          let replayObserved = false;
          const closingReplay = Promise.resolve(submit()).then((r) => {
            replayObserved = true;
            return r;
          });
          await closingReplay;
          expect(replayObserved).toBe(true);
          // D119: this terminal owner tuple still lacks release proof. Replay refuses without waiting or resubmitting.
          const closingResponse = await closingReplay;
          expect(closingResponse.status).toBe(token ? 200 : 409);
          const closingWire = await closingResponse.json();
          if (token) expect(closingWire.result.isError).toBe(true);
          expect(
            token ? JSON.parse(closingWire.result.content[0].text) : closingWire
          ).toMatchObject({
            code: 'recovery_required',
          });
          expect(executor.completionObserved).toBe(false);
          expect(readTurnAttempt(coreDb, turn.id)?.phase).toBe('closing');
          executor.cleanup.resolve();
        }
        await executor.finished.promise;
        await vi.waitFor(() =>
          expect(readTurnAttempt(coreDb, turn.id)?.phase).toBe(
            entry === 'failure' ? 'closing' : 'closed'
          )
        );
        await setImmediate();
        if (entry === 'failure') {
          // Executor entry makes execution possible; this Error supplies no fence or handoff.
          const retained = readTurnAttempt(coreDb, turn.id);
          expect(retained?.phase).toBe('closing');
          expect(store.getTurnById(turn.id).status).toBe('failed');
          const reload = openCoreDb(dataRoot);
          try {
            expect(readTurnAttempt(reload, turn.id)).toEqual(retained);
          } finally {
            reload.sqlite.close();
          }
          expect(executor.startCalls).toBe(1);

          return;
        }
        const terminal = await submit();
        expect(terminal.status).toBe(token ? 200 : 202);
        const terminalWire = await terminal.json();
        expect(
          ProductTurnSchema.parse(
            token ? JSON.parse(terminalWire.result.content[0].text) : terminalWire
          )
        ).toMatchObject({ id: turn.id, status: 'completed' });
        const lease = readTurnAttempt(coreDb, turn.id);
        expect((await submit()).status).toBe(token ? 200 : 202);
        expect(readTurnAttempt(coreDb, turn.id)).toEqual(lease);

        expect(store.getCommandRequest('turn.start', requestId, scope)).toEqual(receipt);
        expect(executor.startCalls).toBe(1);
        expect(
          schedulerOwners.listSchedulerAdmissionEntriesForWorkspace(coreDb, {
            workspaceId: scope.workspaceId,
            statuses: ['queued', 'admitted', 'denied', 'cancelled', 'expired'],
          })
        ).toHaveLength(1);
      } finally {
        executor.completion.resolve();
        executor.cleanup.resolve();
        await pending.catch(() => undefined);
        if (executor.startCalls) await executor.finished.promise;
        await setImmediate();
        await shutdownControlStoreWorkerClient();
        coreDb.sqlite.close();
        rmSync(dataRoot, { recursive: true, force: true });
      }
    }
  );
});

describe('Core Turn receipt recovery boundary', () => {
  it.each(['wrong-kind', 'missing-turn'] as const)(
    'refuses %s replay authority without changing the receipt or launching another Turn',
    async (fault) => {
      const fixture = await createNativeTurnFixture(fault);
      const { app, coreDb, dataRoot, store, native } = fixture;
      const scope = {
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: 'th_00000000-0000-7000-8000-000000000001',
      };
      const input = {
        ...scope,
        agentId: 'agent_codex_host',
        input: 'Keep the original worker held during receipt replay.',
        requestId: '00000000-0000-4000-8000-000000000993',
      };
      /** Invokes the canonical operation with unchanged request identity and semantic input. */
      const submit = () =>
        app.request(...operationRequest('turn.start', {}, { body: JSON.stringify(input) }));
      try {
        const response = await submit();
        expect(response.status).toBe(202);
        const turn = ProductTurnSchema.parse(await response.json());
        await fixture.waitForLaunch(turn.id);
        const receipt = store.getCommandRequest('turn.start', input.requestId, scope)!;
        expect(receipt.response).toEqual({ kind: 'turn', id: turn.id });
        const validReplay = await submit();
        expect(validReplay.status).toBe(202);
        expect(ProductTurnSchema.parse(await validReplay.json()).id).toBe(turn.id);
        // Change only the result pointer; request identity and hash still select replay.
        const corrupted = {
          ...receipt,
          response:
            fault === 'wrong-kind'
              ? {
                  ...receipt.response,
                  kind: 'workspace' as const,
                  id: testEntityId('ws', 'wrong-kind'),
                }
              : { ...receipt.response, id: testEntityId('tu', 'missing-turn') },
        };
        // Deliberate scoped fault after native publication; never manufacture the original receipt.
        const db = openWorkspaceDb(dataRoot, scope.workspaceId);
        try {
          expect(
            db.sqlite
              .prepare(`UPDATE idempotency_requests SET response_kind = ?, response_id = ?
            WHERE request_key = ? AND response_kind = 'turn' AND response_id = ?`)
              .run(corrupted.response.kind, corrupted.response.id, receipt.key, turn.id).changes
          ).toBe(1);
        } finally {
          db.sqlite.close();
        }
        const turns = store.listThreadTurns(scope.workspaceId, scope.threadId);
        const admissions = schedulerOwners.listSchedulerAdmissionEntriesForWorkspace(coreDb, {
          workspaceId: scope.workspaceId,
          statuses: ['queued', 'admitted', 'denied', 'cancelled', 'expired'],
        });
        const replay = await submit();
        expect(native.executor.launches).toBe(1);
        expect(['pending', 'running']).toContain(store.getTurnById(turn.id).status);
        expect(store.listThreadTurns(scope.workspaceId, scope.threadId)).toEqual(turns);
        expect(
          schedulerOwners.listSchedulerAdmissionEntriesForWorkspace(coreDb, {
            workspaceId: scope.workspaceId,
            statuses: ['queued', 'admitted', 'denied', 'cancelled', 'expired'],
          })
        ).toEqual(admissions);
        expect(store.getCommandRequest('turn.start', input.requestId, scope)).toEqual(corrupted);
        expect(
          (await createDemoStore({ dataRoot, coreDb })).getCommandRequest(
            'turn.start',
            input.requestId,
            scope
          )
        ).toEqual(corrupted);
        expect(replay.status).toBe(409);
        expect(ApiErrorSchema.parse(await replay.json())).toMatchObject({
          code: 'recovery_required',
        });
      } finally {
        await fixture.cleanup();
      }
    }
  );
});

describe('Core Turn fast terminal admission', () => {
  it('publishes the admission receipt without waiting for already-terminal worker cleanup', async () => {
    const executor = new HoldingTurnExecutor(false);
    executor.completion.resolve();
    const { app, coreDb, dataRoot, store } = await createSchedulerFixture(
      executor,
      'fast-terminal',
      'local',
      createTestAgentSetup().manifest,
      true
    );
    const scope = {
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      threadId: 'th_00000000-0000-7000-8000-000000000001',
    };
    const requestId = '00000000-0000-4000-8000-000000000992';
    const pending = app.request(
      ...operationRequest(
        'turn.start',
        {},
        {
          body: JSON.stringify({
            ...scope,
            agentId: 'agent_codex_host',
            input: 'Finish before cleanup.',
            requestId,
          }),
        }
      )
    );
    let responseObserved = false;
    void pending.then(() => {
      responseObserved = true;
    });
    try {
      await executor.terminalPublished.promise;
      await setImmediate();
      expect(responseObserved).toBe(true);
      expect(executor.completionObserved).toBe(false);
      const response = await pending;
      expect(response.status).toBe(202);
      const turn = ProductTurnSchema.parse(await response.json());
      expect(turn.status).toBe('pending');
      expect(store.getTurnById(turn.id).status).toBe('completed');
      expect(store.getCommandRequest('turn.start', requestId, scope)).toMatchObject({
        response: { kind: 'turn', id: turn.id },
      });
      expect(readTurnAttempt(coreDb, turn.id)?.phase).toBe('closing');
      executor.cleanup.resolve();
      await executor.finished.promise;
      await vi.waitFor(() => expect(readTurnAttempt(coreDb, turn.id)?.phase).toBe('closed'));
    } finally {
      executor.cleanup.resolve();
      await pending.catch(() => undefined);
      await executor.finished.promise;
      await setImmediate();
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });
});

describe('Stop scheduler snapshot', () => {
  async function withAttempt(
    ids: readonly [string, string, string],
    run: (fx: {
      readonly store: Awaited<ReturnType<typeof createDemoStore>>;
      readonly coreDb: CoreDb;
      readonly writer: CoreDb;
      readonly turn: Awaited<ReturnType<Awaited<ReturnType<typeof createDemoStore>>['createTurn']>>;
      readonly attemptId: string;
      readonly queueEntryId: string;
      readonly stopRequestId: string;
    }) => Promise<void>
  ) {
    const [queueEntryId, admissionRequestId, stopRequestId] = ids;
    const dataRoot = mkdtempSync(join(tmpdir(), `openkit-turn-interrupt-${queueEntryId}-`));
    const store = await createDemoStore({ dataRoot });
    const coreDb = openCoreDb(dataRoot);
    const writer = openCoreDb(dataRoot);
    const workspaceId = DEMO_WORKSPACE_ID;
    const threadId = DEMO_THREAD_ID;
    ensureLocalUser(coreDb);
    recordWorkspaceOwnerMembership({ coreDb, ownerUserId: LOCAL_ACTOR.id, workspaceId });
    const turn = await store.createTurn(workspaceId, threadId, queueEntryId, LOCAL_ACTOR);
    const entry = schedulerOwners.createSchedulerAdmissionEntry(coreDb, {
      backendId: 'nanohost',
      queueEntryId,
      requestId: admissionRequestId,
      workspaceId,
      threadId,
      turnId: turn.id,
      inputRef: schedulerFixtureInput(workspaceId, turn.id, queueEntryId),
      requestedAgentId: 'agent_codex_host',
      triggerActor: LOCAL_ACTOR,
      now: () => '2026-12-06T00:00:00.000Z',
    });
    const attempt = createSchedulerExecutionAttempt(coreDb, {
      entry,
      preparationInput: { admission: entry },
      now: () => '2026-12-06T00:00:00.000Z',
    });
    try {
      await run({
        store,
        coreDb,
        writer,
        turn,
        attemptId: attempt.attemptId,
        queueEntryId,
        stopRequestId,
      });
    } finally {
      writer.sqlite.close();
      coreDb.sqlite.close();
      await shutdownControlStoreWorkerClient();
      closeWorkspaceProductReadHandles(dataRoot);
      rmSync(dataRoot, { recursive: true, force: true });
    }
  }

  /** Commits once, on the first Stop write r2 or r3 reaches. `closeOnly` skips the mark hook. */
  function armStopWrite(closeOnly: boolean, commit: () => void): Array<{ mockRestore(): void }> {
    let raced = false;
    const once = () => {
      if (raced) return;
      raced = true;
      commit();
    };
    const originalMark = executionAttempts.markSchedulerExecutionAttemptClosing;
    const originalWrappedClose = executionAttempts.closeSchedulerExecutionAttemptWithoutEffects;
    const originalStopClose = executionAttempts.closeUnsubmittedStopAttempt;
    const spies = [];
    if (!closeOnly)
      spies.push(
        vi
          .spyOn(executionAttempts, 'markSchedulerExecutionAttemptClosing')
          .mockImplementationOnce(async (db, input) => {
            once();
            return originalMark(db, input);
          })
      );
    spies.push(
      vi
        .spyOn(executionAttempts, 'closeSchedulerExecutionAttemptWithoutEffects')
        .mockImplementationOnce(async (db, input) => {
          once();
          return originalWrappedClose(db, input);
        })
    );
    if (originalStopClose)
      spies.push(
        vi
          .spyOn(executionAttempts, 'closeUnsubmittedStopAttempt')
          .mockImplementationOnce((db, input) => {
            once();
            return originalStopClose(db, input);
          })
      );
    return spies;
  }

  function publishingExecutor(): RecordingTurnExecutor {
    const executor = new RecordingTurnExecutor();
    executor.interruptTurn = async (store, turnId, context) => {
      executor.interruptCalls += 1;
      await store.completeTurn(
        turnId,
        {
          completedAt: new Date().toISOString(),
          error: { code: 'turn_cancelled', message: 'Stopped after submission.' },
          status: 'interrupted',
        },
        { command: context.command, requestId: context.requestId, stopReason: 'aborted' }
      );
    };
    return executor;
  }

  async function stop(
    fx: {
      readonly store: Awaited<ReturnType<typeof createDemoStore>>;
      readonly coreDb: CoreDb;
      readonly turn: { readonly id: string };
      readonly stopRequestId: string;
    },
    turnExecutor: RecordingTurnExecutor = new RecordingTurnExecutor()
  ) {
    return interruptProductTurn({
      store: fx.store,
      inflightCommands: new WeakMap(),
      coreDb: fx.coreDb,
      turnExecutor,
      workspaceId: DEMO_WORKSPACE_ID,
      threadId: DEMO_THREAD_ID,
      turnId: fx.turn.id,
      requestId: fx.stopRequestId,
    });
  }

  it('cancels the Turn and its admission when a backend-busy requeue commits between the Stop reads', async () => {
    await withAttempt(
      [
        'queue_interrupt_snapshot',
        '00000000-0000-4000-8000-000000009899',
        '00000000-0000-4000-8000-000000009890',
      ],
      async (fx) => {
        const readAttempts = executionAttempts.listSchedulerExecutionAttemptsForTurn;
        const interleave = vi.spyOn(executionAttempts, 'listSchedulerExecutionAttemptsForTurn');
        interleave.mockImplementationOnce((_db, lineage) => {
          closeAttemptOnConnection(fx.writer, {
            attemptId: fx.attemptId,
            noOutstandingEffects: true,
            cause: 'backend_busy',
            requeue: true,
          });
          return readAttempts(fx.coreDb, lineage);
        });
        try {
          expect((await stop(fx)).status).toBe('cancelled');
          expect(
            schedulerOwners.requireSchedulerAdmissionEntry(fx.coreDb, fx.queueEntryId).status
          ).toBe('cancelled');
          expect(requireSchedulerExecutionAttempt(fx.coreDb, fx.attemptId).terminalCause).toBe(
            'backend_busy'
          );
          expect(interleave).toHaveBeenCalled();
        } finally {
          interleave.mockRestore();
        }
      }
    );
  });

  it('hands a submitted attempt to interruptTurn when submission lands before the unsubmitted close', async () => {
    await withAttempt(
      [
        'queue_interrupt_submit',
        '00000000-0000-4000-8000-000000009891',
        '00000000-0000-4000-8000-000000009892',
      ],
      async (fx) => {
        const races = armStopWrite(false, () => {
          recordOperationOnConnection(fx.writer, {
            attemptId: fx.attemptId,
            operationId: 'op_submitted_race',
            submission: false,
          });
        });
        const executor = publishingExecutor();
        try {
          const stopped = await stop(fx, executor);
          const row = requireSchedulerExecutionAttempt(fx.coreDb, fx.attemptId);
          expect(executor.interruptCalls).toBe(1);
          expect(stopped.status).toBe('interrupted');
          expect(row.operationId).toBe('op_submitted_race');
          expect(row.terminalCause).not.toBe('turn-cancelled');
          expect(row.phase).not.toBe('closed');
          expect(
            schedulerOwners.requireSchedulerAdmissionEntry(fx.coreDb, fx.queueEntryId).status
          ).toBe('admitted');
        } finally {
          for (const race of races) race.mockRestore();
        }
      }
    );
  });

  it('keeps backend_busy when a requeue lands before the unsubmitted close', async () => {
    await withAttempt(
      [
        'queue_interrupt_requeue',
        '00000000-0000-4000-8000-000000009893',
        '00000000-0000-4000-8000-000000009894',
      ],
      async (fx) => {
        const races = armStopWrite(true, () => {
          closeAttemptOnConnection(fx.writer, {
            attemptId: fx.attemptId,
            noOutstandingEffects: true,
            cause: 'backend_busy',
            requeue: true,
          });
        });
        try {
          expect((await stop(fx)).status).toBe('cancelled');
          const row = requireSchedulerExecutionAttempt(fx.coreDb, fx.attemptId);
          expect(
            schedulerOwners.requireSchedulerAdmissionEntry(fx.coreDb, fx.queueEntryId).status
          ).toBe('cancelled');
          expect(row.phase).toBe('closed');
          expect(row.terminalCause).toBe('backend_busy');
        } finally {
          for (const race of races) race.mockRestore();
        }
      }
    );
  });

  it('terminalizes the bound AgentSession when a session bind lands before the unsubmitted close', async () => {
    const agentSessionId = 'as_00000000-0000-7000-8000-000000009895';
    await withAttempt(
      [
        'queue_interrupt_session',
        '00000000-0000-4000-8000-000000009896',
        '00000000-0000-4000-8000-000000009897',
      ],
      async (fx) => {
        const timestamp = fx.turn.startedAt ?? '2026-12-06T00:00:00.000Z';
        await fx.store.createAgentSession({
          id: agentSessionId,
          agentId: 'agent_codex_host',
          workspaceId: DEMO_WORKSPACE_ID,
          threadId: DEMO_THREAD_ID,
          status: 'ready',
          message: null,
          createdAt: timestamp,
          updatedAt: timestamp,
        });
        const races = armStopWrite(false, () => {
          bindAttemptOnConnection(fx.writer, { attemptId: fx.attemptId, agentSessionId });
        });
        try {
          expect((await stop(fx)).status).toBe('cancelled');
          expect(fx.store.getAgentSession(agentSessionId).status).toBe('interrupted');
          expect(requireSchedulerExecutionAttempt(fx.coreDb, fx.attemptId).agentSessionId).toBe(
            agentSessionId
          );
        } finally {
          for (const race of races) race.mockRestore();
        }
      }
    );
  });
});

// Drain and stop the native fixture owner before the next test can remove or reuse its roots.
afterEach(async () => {
  await shutdownControlStoreWorkerClient();
});
