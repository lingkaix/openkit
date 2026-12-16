import { createHash } from 'node:crypto';
import { mkdtempSync, renameSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import {
  StartTaskModeResponseSchema,
  SubmitConversationResponseSchema,
} from '@openkit/app-api-schemas';
import { deriveEntityId, workspaceIdForOwner } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { createDefaultWorkerControlGateway } from './app.js';
import { prepareAuditEvent } from './audit-events.js';
import { createOpenKitAccessTokenRecord } from './auth/access-token-store.js';
import { finishCapabilityCall, startCapabilityCall } from './capability/usage-ledger.js';
import {
  createInMemoryRuntimeConfigSnapshot,
  createRuntimeConfigManager,
  loadRuntimeConfig,
} from './config/runtime-config.js';
import * as knowledgeOwners from './knowledge-operations.js';
import { artifactReferenceItemId } from './lib/artifact-reference-id.js';
import { SimulatedTurnExecutor } from './lib/simulator.js';
import type { FsStore } from './lib/store.js';
import { classifyDirectTaskCheckpointAfterSchedulerRecovery } from './mode-entry-routes.js';
import { ProviderRegistry } from './providers/registry.js';
import { recordAgentEnvironmentPackageSnapshot } from './runtime/aep-snapshot-ledger.js';
import * as attemptRecords from './runtime/execution-attempt-records.js';
import {
  acceptSchedulerExecutionObservation,
  closeSchedulerExecutionAttemptWithFence,
  listSchedulerExecutionAttemptsForTurn,
  markSchedulerExecutionAttemptClosing,
  recordSchedulerExecutionOperation,
  requireSchedulerExecutionAttempt,
  schedulerExecutionCorrelation,
} from './runtime/execution-attempts.js';
import { runIdempotentCommand } from './runtime/idempotent-command.js';
import { NanoHostEffectNotEnqueuedError } from './runtime/nanohost-session-dispatch.js';
import * as productTurnOwners from './runtime/product-turn-start.js';
import { getSchedulerPreparationClaims } from './runtime/scheduler-dispatch-loop.js';
import { createConfiguredWorkerLifecycleRuntime } from './runtime/turn-executor-factory.js';
import type { TurnStartRuntimeContext } from './runtime/types.js';
import {
  markWorkerBackendWorkspaceHandoffComplete,
  recordWorkerBackendSessionMaterializing,
  transitionWorkerBackendSessionState,
} from './runtime/worker-backend-sessions.js';
import * as checkpointOwners from './runtime/worker-checkpoints.js';
import { getWorkerCheckpoint } from './runtime/worker-checkpoints.js';
import { WorkerGovernanceCapacityUnavailableError } from './runtime/worker-governance-backend.js';
import * as loopOwners from './runtime/worker-turn-loop.js';
import { bindWorkerCheckpointToPreparedSession } from './runtime/worker-turn-loop.js';
import {
  listQueuedSchedulerAdmissionEntries,
  listSchedulerAdmissionEntriesForWorkspace,
} from './scheduler-records.js';
import { FileStorageAdmission } from './storage/artifacts/file-admission.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './storage/control-store-worker-client.js';
import { openCoreDb, openWorkspaceDb, serverStoragePath } from './storage/db.js';
import { ensureConfigTemplateSurface } from './storage/fs-layout.js';
import { applyMigrations } from './storage/migrate.js';
import {
  mutateAdmittedTestNanoHost,
  openAdmittedTestNanoHost,
  readAdmittedNanoHostNamed,
  testNanoHostRecoveryJoins,
} from './test-support/admitted-nanohost.js';
import { createTestAgentSetup, createTestGatewayConfig } from './test-support/agent-environment.js';
import {
  createApp,
  createAppWithLocalIdentity,
  createAppWithWorkspaceAuthority,
  prepareTestAppOptions,
  prepareWorkspaceAuthorityFixture,
} from './test-support/app.js';
import { createDemoStore, DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from './test-support/demo-store.js';
import { testEntityId } from './test-support/entity-ids.js';
import { ensureLocalUser } from './test-support/local-user.js';
import {
  conversationBody,
  observeExecutionAttempts,
  SELECTED_CHOICE,
} from './test-support/mode-entry-fixture.js';
import {
  admitTestNativeEnvironmentForRoot,
  recordTestNativeRuntimeTarget,
} from './test-support/native-environment.js';
import { createNativeTaskAdmissionFixture } from './test-support/native-task-admission.js';
import { operationRequest } from './test-support/operation-request.js';
import { stageTestResidentWorker } from './test-support/poll-worker.js';
import { resolveAgentEnvironmentPackage } from './test-support/prepared-agent-environment.js';
import { TEST_WORKER_RELEASE_IDENTITY } from './test-support/release-identity.js';
import { createModeledNanoHostObjectExchange } from './test-support/stock-nanohost-peer.js';
import {
  assertTaskDurableAdmissionResponse,
  mutateQuiescentCheckpoint,
  TASK_DURABLE_ADMISSION_CASES,
} from './test-support/task-durable-admission-case.js';
import { admitTestWorkerTurn } from './test-support/thread-session-report.js';
import { recordWorkspaceOwnerMembership } from './test-support/workspace-membership.js';

/** Models an accepted completed Worker over real Core preparation without physical Native effects. */
/** Binds the Demo Workspace's loaded Policy snapshot to the Core opening before native storage admission. */
async function bindDemoWorkspaceNativePolicy(coreDb: ReturnType<typeof openCoreDb>) {
  const manager = createRuntimeConfigManager({ dataRoot: coreDb.dataRoot });
  await manager.bindNativePolicyPublication(coreDb);
  return manager;
}

class CompletingTurnExecutor extends SimulatedTurnExecutor {
  public readonly usesSandboxTurnAdmission = true;
  /** Uses the same Core authority as the application; pure refusal fixtures may omit it. */
  public constructor(
    protected readonly fixtureOptions: { coreDb?: ReturnType<typeof openCoreDb> } = {}
  ) {
    super(fixtureOptions);
  }

  /** Completes the fixture's real target publication before scheduler admission can observe it. */
  public static async create(fixtureOptions: { coreDb?: ReturnType<typeof openCoreDb> } = {}) {
    const executor = new CompletingTurnExecutor(fixtureOptions);
    if (fixtureOptions.coreDb) {
      vi.stubEnv('OPENKIT_INTERNAL_SELF_CHECK_EXECUTOR', '1');
      onTestFinished(() => vi.unstubAllEnvs());
      await recordTestNativeRuntimeTarget(fixtureOptions.coreDb);
    }
    return executor;
  }

  /** Binds the exact prepared checkpoint and commits original submit intent before the modeled effect. */
  protected async beginTurn(
    store: FsStore,
    turnId: string,
    context: TurnStartRuntimeContext,
    input: string
  ): Promise<void> {
    const coreDb = this.fixtureOptions.coreDb;
    if (!coreDb || !context.attemptId || !context.launchId)
      throw new Error('Worker fixture lacks exact Core preparation.');
    const turn = store.getTurnById(turnId);
    const db = openWorkspaceDb(coreDb.dataRoot, workspaceIdForOwner(turn.owner));
    try {
      await bindWorkerCheckpointToPreparedSession({
        coreDb,
        workspaceDb: db,
        store,
        workspaceId: workspaceIdForOwner(turn.owner),
        threadId: turn.threadId,
        turnId,
        requestId: context.requestId ?? null,
        launchId: context.launchId,
        attemptId: context.attemptId,
      });
      const environmentPackage = await resolveAgentEnvironmentPackage({
        coreDb,
        launchId: context.launchId,
        agentSetup: context.agentSetup!,
        backend: { kind: 'openshell' },
        createdAt: new Date().toISOString(),
        requestId: context.requestId ?? null,
        turn,
        turnInput: input,
        triggerActor: turn.triggerActor,
        workspaceRoots: context.workspaceRoots,
        ...(context.workspaceMcpServerCatalog
          ? { workspaceMcpServerCatalog: context.workspaceMcpServerCatalog }
          : {}),
        ...(context.workspaceDataSourceCatalog
          ? { workspaceDataSourceCatalog: context.workspaceDataSourceCatalog }
          : {}),
        ...(context.workspaceSourceRefs
          ? { workspaceSourceRefs: context.workspaceSourceRefs }
          : {}),
      });
      await recordAgentEnvironmentPackageSnapshot(db, {
        environmentPackage,
        createdAt: new Date().toISOString(),
      });
      const target = await recordTestNativeRuntimeTarget(coreDb);
      const backendSession = await recordWorkerBackendSessionMaterializing(coreDb, {
        backendLineage: { imageRef: environmentPackage.runtime.image.ref, kind: 'reference' },
        backendVersion: null,
        identity: {
          launchId: context.launchId,
          backendKind: 'openshell',
          backendSessionId: testEntityId('sbxi', environmentPackage.snapshotId),
          deploymentId: target.deploymentId,
          packageSnapshotId: environmentPackage.snapshotId,
          runtimeTargetId: target.targetId,
          stagingDirectoryRef: `server/runtime/worker-backend-sessions/${environmentPackage.snapshotId}`,
          transientProviderInstanceId: null,
        },
        lineage: { workspaceId: workspaceIdForOwner(turn.owner), threadId: turn.threadId, turnId },
        sandboxBindingRef: requireSchedulerExecutionAttempt(coreDb, context.attemptId).bindingRef!,
      });
      await markWorkerBackendWorkspaceHandoffComplete(coreDb, {
        attemptId: backendSession.attemptId,
      });
      admitTestWorkerTurn(store, turn, context.launchId, {
        attemptId: context.attemptId,
        environmentPackageSnapshotId: environmentPackage.snapshotId,
      });
    } finally {
      db.sqlite.close();
    }
    const attempt = await recordSchedulerExecutionOperation(coreDb, {
      attemptId: context.attemptId,
      operationId: `modeled:${turnId}`,
      submission: true,
    });
    await acceptSchedulerExecutionObservation(
      coreDb,
      await this.submit({ ...schedulerExecutionCorrelation(attempt), deadline: attempt.deadline! })
    );
    await context.onSubmissionSettled?.();
  }

  /** Settles this explicit model's six barriers after its held product/closeout work; it owns no physical resident. */
  protected async releaseTurn(context: TurnStartRuntimeContext): Promise<void> {
    const coreDb = this.fixtureOptions.coreDb!;
    // This test double creates no native process; its exact private cleanup projection settles alongside its owned modeled barriers.
    await transitionWorkerBackendSessionState(coreDb, {
      attemptId: context.attemptId!,
      fromState: 'materializing',
      toState: 'cleanup-pending',
    });
    await transitionWorkerBackendSessionState(coreDb, {
      attemptId: context.attemptId!,
      fromState: 'cleanup-pending',
      toState: 'physical-cleaned',
    });
    await transitionWorkerBackendSessionState(coreDb, {
      attemptId: context.attemptId!,
      fromState: 'physical-cleaned',
      toState: 'cleaned',
    });
    const closing = await markSchedulerExecutionAttemptClosing(coreDb, {
      attemptId: context.attemptId!,
      cause: 'turn-completed',
    });
    const correlation = schedulerExecutionCorrelation(closing);
    const proof = {
      terminalHandoff: true,
      output: true,
      evidence: true,
      outsideWorkspaceCollection: true,
      integrationDrain: true,
      routesRevoked: true,
    } as const;
    const result = await this.release({ ...correlation, proof });
    await closeSchedulerExecutionAttemptWithFence(coreDb, {
      correlation,
      proof,
      fenceRef: result.fenceRef!,
    });
  }

  /** Captured scheduler start contexts, including the forwarded Worker storage choice. */
  public readonly startContexts: TurnStartRuntimeContext[] = [];

  /**
   * Records the launch context and emits one unique completed Worker outcome.
   *
   * @param store Store that owns the Worker Turn.
   * @param turnId Turn to complete.
   * @param input Worker prompt retained on the assistant Item.
   * @param context Scheduler start context.
   */
  public override async startTurn(
    store: FsStore,
    turnId: string,
    input: string,
    context: TurnStartRuntimeContext = { requestId: null, workspaceRoots: [] }
  ): Promise<void> {
    await this.beginTurn(store, turnId, context, input);
    await this.publishCompletedTurn(store, turnId, input, context);
    await this.releaseTurn(context);
  }

  /** Publishes canonical terminal product state; release is decided separately. */
  protected async publishCompletedTurn(
    store: FsStore,
    turnId: string,
    input: string,
    context: TurnStartRuntimeContext
  ): Promise<void> {
    this.startContexts.push(context);
    const turn = store.getTurnById(turnId);
    if (!turn.agentId) {
      throw new Error('Conversation worker turn requires a selected agent id.');
    }
    const completedAt = turn.startedAt ?? new Date().toISOString();
    await store.createItem({
      id: testEntityId('it', `it_assistant_${turnId}`),
      owner: { kind: 'workspace', workspaceId: workspaceIdForOwner(turn.owner) },
      threadId: turn.threadId,
      turnId,
      type: 'assistant-message',
      status: 'completed',
      text: input,
      createdAt: completedAt,
      completedAt,
    });
    const completedTurn = await store.updateTurn(turnId, {
      completedAt,
      status: 'completed',
    });
    await markSchedulerExecutionAttemptClosing(this.fixtureOptions.coreDb!, {
      attemptId: context.attemptId!,
      cause: 'turn-completed',
      outcomeRef: `turn:${turnId}:completed`,
    });
    store.emitTurnEvent(turnId, {
      event: 'turn.completed',
      requestId: context.requestId ?? null,
      workspaceId: workspaceIdForOwner(turn.owner),
      threadId: turn.threadId,
      turnId,
      data: { type: 'turn-completed', stopReason: 'completed', turn: completedTurn },
    });
  }
}

/**
 * Holds `startTurn` unresolved until the test releases completion.
 *
 * The conversation.submit route already reaches this executor. Holding completion lets the test observe whether that route accepts the durable Worker tuple before Worker closeout.
 */
class HoldingTurnExecutor extends CompletingTurnExecutor {
  /** Uses the fixture-owned data root to inspect committed admission bytes. */
  public constructor(private readonly fixtureCoreDb: ReturnType<typeof openCoreDb>) {
    super({ coreDb: fixtureCoreDb });
  }
  /** Number of actual executor entries, including unresolved launches. */
  public launches = 0;
  /** Holds the original submit response for the data-root admission exclusion regression. */
  public holdSubmitResponse = false;
  /** Models an accepted response whose settlement is delayed, without replaying submission. */
  public override async submit(input: Parameters<SimulatedTurnExecutor['submit']>[0]) {
    const result = await super.submit(input);
    if (this.holdSubmitResponse) {
      this.launched.resolve();
      await this.completion.promise;
    }
    return result;
  }
  /** Checkpoint observed at executor entry, before completion or response delivery. */
  public checkpointAtLaunch: ReturnType<typeof getWorkerCheckpoint> = null;
  /** Exact request bytes received by the held executor before completion. */
  public readonly inputs: string[] = [];
  /** Controlled closeout failure after canonical completion. */
  public failCloseout = false;
  /** Resolves once the route has invoked `startTurn`. */
  public readonly launched = Promise.withResolvers<void>();
  /** Resolves when the test allows Worker closeout. */
  public readonly completion = Promise.withResolvers<void>();
  /** Resolves after closeout finishes or fails. */
  public readonly finished = Promise.withResolvers<void>();

  /**
   * Signals launch, waits for the test release, then emits the completed Worker outcome.
   *
   * @param store Store that owns the Worker Turn.
   * @param turnId Turn to complete after release.
   * @param input Worker prompt retained on the assistant Item.
   * @param context Scheduler start context.
   */
  public override async startTurn(
    store: FsStore,
    turnId: string,
    input: string,
    context: TurnStartRuntimeContext = { requestId: null, workspaceRoots: [] }
  ): Promise<void> {
    const launchedTurn = store.getTurnById(turnId);
    this.launches += 1;
    this.inputs.push(input);
    try {
      await this.beginTurn(store, turnId, context, input);
      const checkpointDb = openWorkspaceDb(
        this.fixtureCoreDb.dataRoot,
        workspaceIdForOwner(launchedTurn.owner)
      );
      try {
        this.checkpointAtLaunch = getWorkerCheckpoint(
          checkpointDb,
          workspaceIdForOwner(launchedTurn.owner),
          launchedTurn.threadId,
          turnId
        );
      } finally {
        checkpointDb.sqlite.close();
      }
      this.launched.resolve();
      await this.completion.promise;
      const turn = store.getTurnById(turnId);
      const at = turn.startedAt ?? new Date().toISOString();
      await store.createItem({
        id: deriveEntityId('it', ['task-user', turnId]),
        owner: { kind: 'workspace', workspaceId: workspaceIdForOwner(turn.owner) },
        threadId: turn.threadId,
        turnId,
        type: 'user-message',
        status: 'completed',
        text: input,
        actor: turn.triggerActor,
        createdAt: at,
        completedAt: at,
      });
      await this.publishCompletedTurn(store, turnId, input, context);
      if (this.failCloseout) throw new Error('Controlled worker closeout failure.');
      await this.releaseTurn(context);
    } finally {
      this.finished.resolve();
    }
  }
}

/**
 * Computes the canonical SHA-256 digest for exact UTF-8 Artifact content.
 *
 * @param content Exact Artifact body.
 * @returns Lowercase digest with the required prefix.
 */
function artifactDigest(content: string): string {
  return `sha256:${createHash('sha256').update(content, 'utf8').digest('hex')}`;
}

/**
 * Creates one imported Markdown Artifact visible to conversation attachment.
 *
 * @param store Store that owns Demo Workspace artifacts.
 * @param input Artifact identity and body.
 * @returns Created Artifact.
 */
function createImportedMarkdownArtifact(
  store: FsStore,
  input: {
    readonly id: string;
    readonly title: string;
    readonly body: string;
    readonly requestId: string;
  }
): ReturnType<FsStore['createArtifact']> {
  const timestamp = new Date().toISOString();
  const contentDigest = artifactDigest(input.body);
  return store.createArtifact({
    id: input.id,
    workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    threadId: null,
    turnId: null,
    kind: 'file',
    title: input.title,
    status: 'ready',
    summary: null,
    version: 1,
    content: { format: 'markdown', body: input.body },
    contentDigest,
    lastMutationRequestId: input.requestId,
    origin: {
      kind: 'imported',
      sourceKind: 'direct-import',
      sourceId: input.requestId,
      sourceDigest: contentDigest,
      actor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
      requestId: input.requestId,
      recordedAt: timestamp,
    },
    createdAt: timestamp,
    updatedAt: timestamp,
  });
}

/**
 * Expected durable Artifact-reference Item fields for one accepted conversation Turn.
 *
 * @param input Artifact snapshot, conversation request id, and owning Turn.
 * @returns Matcher fields preserved through acceptance and replay.
 */
function expectedArtifactReferenceItem(input: {
  readonly artifact: ReturnType<FsStore['createArtifact']>;
  readonly requestId: string;
  readonly turnId: string;
}) {
  return {
    artifactId: input.artifact.id,
    artifactVersion: input.artifact.version,
    id: artifactReferenceItemId(input.artifact.id, input.turnId),
    lastMutationRequestId: input.requestId,
    status: 'completed',
    summary: input.artifact.summary,
    title: input.artifact.title,
    type: 'artifact-reference',
  };
}

describe('conversation.submit legacy Knowledge Manager replay', () => {
  it('returns the stored no-citation explanation from a same-Thread receipt', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-legacy-knowledge-replay-'));
    const coreDb = openCoreDb(dataRoot);
    try {
      applyMigrations(coreDb);
      const userId = ensureLocalUser(coreDb);
      const store = await createDemoStore({ dataRoot });
      const workspaceId = DEMO_WORKSPACE_ID;
      const threadId = DEMO_THREAD_ID;
      recordWorkspaceOwnerMembership({ coreDb, ownerUserId: userId, workspaceId });
      const actor = { kind: 'user' as const, id: userId };
      const requestId = '0190f4c8-0000-7000-8000-000000000864';
      const input = 'What does the notebook say?';
      const targetRef = 'internal-role:knowledge-manager';
      const turnId = deriveEntityId('tu', {
        command: 'conversation.submit',
        actor,
        workspaceId,
        threadId,
        requestId,
      });
      const answerText = 'No supported evidence was found.';
      const knowledgeAnswer = {
        threadId: testEntityId('th', 'legacy-knowledge-manager-run'),
        turnId: testEntityId('tu', 'legacy-knowledge-manager-run'),
        answer: answerText,
        citations: [],
        uncertainty: 'The notebook has no matching evidence.',
      };
      await runIdempotentCommand({
        store,
        command: 'conversation.submit',
        requestId,
        scope: { actorId: userId, workspaceId, threadId },
        input: {
          artifactRefs: [],
          input,
          logicalModelId: null,
          targetRef,
          workerStorageChoice: undefined,
        },
        responseKind: 'turn',
        responseId: () => turnId,
        inflightCommands: new WeakMap(),
        replay: () => {
          throw new Error('The historical fixture must be fresh.');
        },
        execute: async (receipt) => {
          const turn = await store.createTurn(workspaceId, threadId, input, actor, null, {
            turnId,
            agentId: 'knowledge-manager',
          });
          const at = turn.startedAt!;
          await store.createItem({
            id: deriveEntityId('it', ['chat-user', turn.id]),
            owner: turn.owner,
            threadId,
            turnId,
            type: 'user-message',
            status: 'completed',
            actor,
            text: input,
            createdAt: at,
            completedAt: at,
          });
          const workspaceDb = openWorkspaceDb(dataRoot, workspaceId);
          try {
            const call = await startCapabilityCall({
              workspaceDb,
              workspaceId,
              authorityActor: actor,
              family: 'knowledge',
              operation: 'knowledge.ask',
              capabilityId: 'knowledge.ask',
              requestId: null,
              providerRef: null,
              serviceRef: 'knowledge-manager',
              redactionClass: 'metadata-only',
              summary: 'Knowledge question.',
              threadId,
              turnId,
            });
            await finishCapabilityCall({
              workspaceDb,
              callId: call.id,
              status: 'succeeded',
              deliveredKnowledgeAnswer: JSON.stringify(knowledgeAnswer),
            });
          } finally {
            workspaceDb.sqlite.close();
          }
          const answer = {
            id: deriveEntityId('it', ['chat-answer', turn.id]),
            owner: turn.owner,
            threadId,
            turnId,
            type: 'assistant-message' as const,
            status: 'completed' as const,
            text: answerText,
            createdAt: at,
            completedAt: at,
          };
          const { responseKind: _, ...original } = receipt;
          return store.completeTurn(
            turnId,
            { status: 'completed', completedAt: at },
            {
              items: [answer],
              requestId,
              command: {
                audit: prepareAuditEvent({
                  workspaceId,
                  threadId,
                  turnId,
                  requestId,
                  actor,
                  category: 'command',
                  action: 'conversation.submit',
                  resource: `turn:${turnId}`,
                  outcome: 'succeeded',
                  summary: 'Historical conversation result published.',
                  now: new Date(receipt.createdAt),
                }),
                receipt: {
                  ...original,
                  response: {
                    kind: 'turn',
                    id: turnId,
                    conversationMetadata: {
                      targetRef,
                      logicalModelId: 'test-default',
                      receivingWorkspaceId: workspaceId,
                      receivingThreadId: threadId,
                      resultKind: 'knowledge-answer',
                      status: 200,
                      downstream: null,
                    },
                  },
                },
              },
            }
          );
        },
      });

      const app = createAppWithWorkspaceAuthority({ coreDb, dataRoot, store });
      const replay = await app.request(
        ...operationRequest(
          'conversation.submit',
          { workspaceId, threadId },
          {
            body: conversationBody({ input, requestId, targetRef }),
            headers: { 'content-type': 'application/json' },
            method: 'POST',
          }
        )
      );
      expect(replay.status, await replay.clone().text()).toBe(200);
      expect(SubmitConversationResponseSchema.parse(await replay.json())).toMatchObject({
        outcome: 'answered',
        explanation: 'The Knowledge Manager found insufficient Workspace evidence.',
        turn: { id: turnId, threadId },
        item: {
          id: deriveEntityId('it', ['chat-answer', turnId]),
          threadId,
          turnId,
          text: answerText,
        },
      });
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });
});

describe('conversation.submit worker storage choice', () => {
  it('rejects oversized objectives before worker effects and starts the exact 2000-character boundary', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-conversation-objective-limit-'));
    const coreDb = openCoreDb(dataRoot);
    applyMigrations(coreDb);
    ensureLocalUser(coreDb);
    const store = await createDemoStore({ dataRoot });
    const workerSetup = createTestAgentSetup({
      requiredCapabilities: ['trusted-worker-inference-relay'],
    });
    const nanoHostStorage = await admitTestNativeEnvironmentForRoot(coreDb, workerSetup.manifest);
    const policyManager = await bindDemoWorkspaceNativePolicy(coreDb);
    const native = await createNativeTaskAdmissionFixture(coreDb, store, {
      readRuntimeConfig: () => policyManager.current(),
    });
    const executor = native.executor;
    const itemPublications: {
      itemId: string;
      input: Parameters<typeof store.refreshDisplayProjectionItem>[1];
      completion: ReturnType<typeof store.refreshDisplayProjectionItem>;
    }[] = [];
    const refreshDisplayProjectionItem = store.refreshDisplayProjectionItem.bind(store);
    const publicationObservation = vi
      .spyOn(store, 'refreshDisplayProjectionItem')
      .mockImplementation((...args) => {
        const completion = refreshDisplayProjectionItem(...args);
        if (typeof args[0] === 'string')
          itemPublications.push({ itemId: args[0], input: args[1], completion });
        return completion;
      });
    const workerLoops: ReturnType<typeof loopOwners.runWorkerTurnLoop>[] = [];
    const originalLoop = loopOwners.runWorkerTurnLoop;
    const loopObservation = vi.spyOn(loopOwners, 'runWorkerTurnLoop').mockImplementation((args) => {
      const pending = originalLoop(args);
      if (args.store === store) workerLoops.push(pending);
      return pending;
    });
    const app = createAppWithWorkspaceAuthority({
      agentManifests: [workerSetup.manifest],
      coreDb,
      nanoHostStorage,
      dataRoot,
      fileAdmission: native.fileAdmission,
      workerControlGateway: native.workerControlGateway,
      openKitConfig: { defaults: { defaultAgentId: workerSetup.manifest.id } },
      store,
      turnExecutor: executor,
    });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    const threadsBefore = store.listThreads('ws_00000000-0000-7000-8000-000000000001');
    const submit = (input: string, requestId: string) =>
      app.request(
        ...operationRequest(
          'conversation.submit',
          {
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
            threadId: 'th_00000000-0000-7000-8000-000000000001',
          },
          {
            body: conversationBody({ input, requestId, targetRef: 'new-task-worker' }),
            headers: { 'content-type': 'application/json' },
            method: 'POST',
          }
        )
      );

    try {
      const rejected = await submit('x'.repeat(2073), '0190f4c8-0000-7000-8000-000000000601');
      expect(rejected.status).toBe(400);
      await expect(rejected.json()).resolves.toMatchObject({
        code: 'invalid_request',
      });
      expect(store.listThreads('ws_00000000-0000-7000-8000-000000000001')).toEqual(threadsBefore);
      for (const thread of threadsBefore) {
        expect(store.listThreadTurns('ws_00000000-0000-7000-8000-000000000001', thread.id)).toEqual(
          []
        );
      }
      expect(
        listSchedulerAdmissionEntriesForWorkspace(coreDb, {
          statuses: ['queued', 'admitted', 'denied', 'cancelled', 'expired'],
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        })
      ).toEqual([]);
      expect(executor.launches).toBe(0);

      const input = 'x'.repeat(2000);
      const response = await submit(input, '0190f4c8-0000-7000-8000-000000000602');
      expect(response.status, await response.clone().text()).toBe(202);
      const accepted = SubmitConversationResponseSchema.parse(await response.json());
      const workerScope = {
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: accepted.turn.threadId,
        turnId: accepted.turn.id,
      };
      const createdThreads = store
        .listThreads(workerScope.workspaceId)
        .filter((thread) => !threadsBefore.some((before) => before.id === thread.id));
      expect(createdThreads).toEqual([
        expect.objectContaining({
          id: workerScope.threadId,
          parentThreadId: 'th_00000000-0000-7000-8000-000000000001',
          visibility: 'workspace',
        }),
      ]);
      expect(store.listThreadTurns(workerScope.workspaceId, workerScope.threadId)).toHaveLength(1);
      expect(accepted.turn.agentId).toBe(workerSetup.manifest.id);
      await executor.launched.promise;
      // Task structured input preserves every accepted objective byte through native delivery.
      expect(JSON.parse(executor.inputs[0]!).objective).toBe(input);
      executor.completion.resolve();
      await executor.execution;
      await Promise.all(workerLoops);
      await vi.waitFor(() => {
        const attempts = listSchedulerExecutionAttemptsForTurn(coreDb, workerScope);
        expect(attempts.length).toBeGreaterThan(0);
        expect(attempts.every((attempt) => attempt.phase === 'closed')).toBe(true);
        expect(
          itemPublications.some(
            (publication) =>
              publication.itemId === accepted.item.id &&
              'level' in publication.input &&
              publication.input.level === 'info'
          )
        ).toBe(true);
      });
      await Promise.all(itemPublications.map((publication) => publication.completion));
      const completed = await app.request(...operationRequest('turn.read', workerScope));
      expect(completed.status).toBe(200);
      expect(await completed.json()).toMatchObject({ id: workerScope.turnId, status: 'completed' });
      expect(executor.launches).toBe(1);
    } finally {
      executor.completion.resolve();
      try {
        // Always join the actual loop, including when an earlier assertion or execution failed.
        await Promise.allSettled([
          ...(executor.launches ? [executor.execution] : []),
          ...workerLoops,
        ]);
        await Promise.allSettled(itemPublications.map((publication) => publication.completion));
      } finally {
        publicationObservation.mockRestore();
        if (loopOwners.runWorkerTurnLoop === loopObservation) loopObservation.mockRestore();
        await native.restore();
        await shutdownControlStoreWorkerClient();
        coreDb.sqlite.close();
        rmSync(dataRoot, { force: true, recursive: true });
      }
    }
  });

  it('rejects a supplied choice on an inapplicable target before effects', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-native-http-'));
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      rmSync(dataRoot, { recursive: true, force: true });
    });
    const store = await createDemoStore({ dataRoot });
    const workerSetup = createTestAgentSetup();
    const thread = await store.createThread(
      'ws_00000000-0000-7000-8000-000000000001',
      'Running worker'
    );
    const { coreDb } = prepareWorkspaceAuthorityFixture({ store });
    await stageTestResidentWorker(coreDb!, {
      workspaceId: DEMO_WORKSPACE_ID,
      threadId: thread.id,
      agentId: workerSetup.manifest.id,
      principalId: ensureLocalUser(coreDb!),
      launchId: 'launch_00000000-0000-713e-88a7-b182503728ab',
    });
    const app = createApp({
      coreDb: coreDb!,
      agentManifests: [workerSetup.manifest],
      openKitConfig: { defaults: { defaultAgentId: workerSetup.manifest.id } },
      store,
      turnExecutor: await CompletingTurnExecutor.create(),
    });

    const home = store.listWorkspaces().find((workspace) => workspace.kind === 'personal')!;
    const timeline = await store.createThread(home.id, 'Timeline', undefined, 'conversation', {
      visibility: 'private',
      privateOwnerUserId: 'usr_00000000-0000-7000-8000-000000000001',
    });
    const assistantRes = await app.request(
      ...operationRequest(
        'conversation.submit',
        {
          workspaceId: home.id,
          threadId: timeline.id,
        },
        {
          body: conversationBody({
            input: 'Answer from Assistant.',
            requestId: 'req_choice_assistant',
            targetRef: 'internal-role:assistant',
            workerStorageChoice: SELECTED_CHOICE,
          }),
          headers: { 'content-type': 'application/json' },
          method: 'POST',
        }
      )
    );
    expect(assistantRes.status).toBe(409);
    await expect(assistantRes.json()).resolves.toMatchObject({
      code: 'worker_storage_choice_not_applicable',
    });
    expect(
      store.listThreadTurns(
        'ws_00000000-0000-7000-8000-000000000001',
        'th_00000000-0000-7000-8000-000000000001'
      )
    ).toEqual([]);
    expect(store.listCommandRequests()).toEqual([]);

    const runningRes = await app.request(
      ...operationRequest(
        'conversation.submit',
        { workspaceId: 'ws_00000000-0000-7000-8000-000000000001', threadId: thread.id },
        {
          body: conversationBody({
            input: 'Continue this Worker.',
            requestId: 'req_choice_running',
            targetRef: `running-worker:${encodeURIComponent(thread.id)}:${encodeURIComponent(workerSetup.manifest.id)}`,
            workerStorageChoice: { kind: 'fresh' },
          }),
          headers: { 'content-type': 'application/json' },
          method: 'POST',
        }
      )
    );
    expect(runningRes.status).toBe(409);
    await expect(runningRes.json()).resolves.toMatchObject({
      code: 'worker_storage_choice_not_applicable',
    });
    expect(store.listThreadTurns('ws_00000000-0000-7000-8000-000000000001', thread.id)).toEqual([]);
  });

  it('forwards the exact choice on new-task-worker and conflicts when the choice changes', async () => {
    vi.stubEnv('OPENKIT_INTERNAL_SELF_CHECK_EXECUTOR', '1');
    onTestFinished(() => vi.unstubAllEnvs());
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-conversation-storage-choice-'));
    const coreDb = openCoreDb(dataRoot);
    applyMigrations(coreDb);
    ensureLocalUser(coreDb);
    const store = await createDemoStore({ dataRoot });
    await recordTestNativeRuntimeTarget(coreDb);
    const fileAdmission = new FileStorageAdmission(dataRoot, () => 1_000_000_000n);
    const executor = Object.assign(new SimulatedTurnExecutor({ coreDb, fileAdmission }), {
      startContexts: [] as TurnStartRuntimeContext[],
    });
    const started = Promise.withResolvers<{ turnId: string; execution: Promise<void> }>();
    const originalStart = executor.startTurn.bind(executor);
    vi.spyOn(executor, 'startTurn').mockImplementation((...args) => {
      executor.startContexts.push(args[3]!);
      const execution = originalStart(...args);
      started.resolve({ turnId: args[1], execution });
      return execution;
    });
    const workerSetup = createTestAgentSetup();
    const nanoHostStorage = await admitTestNativeEnvironmentForRoot(coreDb, workerSetup.manifest);
    const app = createAppWithWorkspaceAuthority({
      agentManifests: [workerSetup.manifest],
      coreDb,
      nanoHostStorage,
      fileAdmission,
      openKitConfig: { defaults: { defaultAgentId: workerSetup.manifest.id } },
      store,
      turnExecutor: executor,
    });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    const requestId = '0190f4c8-0000-7000-8000-000000000401';
    const input = 'Implement the focused Task Mode fix.';
    const body = conversationBody({
      input,
      requestId,
      targetRef: 'new-task-worker',
      workerStorageChoice: SELECTED_CHOICE,
    });

    const loops = vi.spyOn(loopOwners, 'runWorkerTurnLoop');
    const publications = vi.spyOn(store, 'refreshDisplayProjectionItem');
    try {
      const response = await app.request(
        ...operationRequest(
          'conversation.submit',
          {
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
            threadId: 'th_00000000-0000-7000-8000-000000000001',
          },
          {
            body,
            headers: { 'content-type': 'application/json' },
            method: 'POST',
          }
        )
      );
      expect(response.status, await response.clone().text()).toBe(202);
      const accepted = SubmitConversationResponseSchema.parse(await response.json());
      const receipts = structuredClone(store.listCommandRequests());
      expect(receipts).toContainEqual(
        expect.objectContaining({
          command: 'conversation.submit',
          requestId,
          response: expect.objectContaining({
            kind: 'turn',
            id: accepted.turn.id,
          }),
        })
      );
      const threadIds = store.listThreads(accepted.receivingWorkspaceId).map((thread) => thread.id);
      const observedStart = await started.promise;
      expect(observedStart.turnId).toBe(accepted.turn.id);
      await observedStart.execution;
      // Replay is after the actual scheduler closeout, not merely the executor's terminal publication.
      await Promise.all(
        loops.mock.results
          .filter((result) => result.type === 'return')
          .map((result) => result.value)
      );
      await Promise.all(
        publications.mock.results
          .filter(
            (result, index) =>
              result.type === 'return' && typeof publications.mock.calls[index]?.[0] === 'string'
          )
          .map((result) => result.value)
      );
      await vi.waitFor(() => expect(executor.startContexts).toHaveLength(1));
      const admittedChoice = { ...SELECTED_CHOICE, goalId: null, taskId: null };
      expect(executor.startContexts[0]?.workerStorageChoice).toEqual(admittedChoice);
      expect(
        listSchedulerAdmissionEntriesForWorkspace(coreDb, {
          statuses: ['admitted'],
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        })
      ).toEqual([expect.objectContaining({ workerStorageChoice: admittedChoice })]);

      const replay = await app.request(
        ...operationRequest(
          'conversation.submit',
          {
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
            threadId: 'th_00000000-0000-7000-8000-000000000001',
          },
          {
            body,
            headers: { 'content-type': 'application/json' },
            method: 'POST',
          }
        )
      );
      expect(replay.status, await replay.clone().text()).toBe(202);
      const replayed = SubmitConversationResponseSchema.parse(await replay.json());
      // Replay preserves lineage; the receiving Worker's Items can advance after the response.
      expect(replayed).toMatchObject({
        outcome: accepted.outcome,
        handoff: accepted.handoff,
        originatingWorkspaceId: accepted.originatingWorkspaceId,
        originatingThreadId: accepted.originatingThreadId,
        receivingWorkspaceId: accepted.receivingWorkspaceId,
        receivingThreadId: accepted.receivingThreadId,
        targetRef: accepted.targetRef,
        logicalModelId: accepted.logicalModelId,
        turn: {
          id: accepted.turn.id,
          owner: accepted.turn.owner,
          threadId: accepted.turn.threadId,
          triggerActor: accepted.turn.triggerActor,
          agentId: accepted.turn.agentId,
        },
        item: {
          id: accepted.item.id,
          owner: accepted.item.owner,
          threadId: accepted.item.threadId,
          turnId: accepted.item.turnId,
          type: accepted.item.type,
          createdAt: accepted.item.createdAt,
        },
      });
      expect(executor.startContexts).toHaveLength(1);

      const conflict = await app.request(
        ...operationRequest(
          'conversation.submit',
          {
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
            threadId: 'th_00000000-0000-7000-8000-000000000001',
          },
          {
            body: conversationBody({
              input,
              requestId,
              targetRef: 'new-task-worker',
              workerStorageChoice: { kind: 'fresh' },
            }),
            headers: { 'content-type': 'application/json' },
            method: 'POST',
          }
        )
      );
      expect(conflict.status).toBe(409);
      await expect(conflict.json()).resolves.toMatchObject({ code: 'idempotency_key_conflict' });
      expect(executor.startContexts).toHaveLength(1);
      expect(store.listCommandRequests()).toEqual(expect.arrayContaining(receipts));
      expect(store.listCommandRequests()).toHaveLength(receipts.length);
      expect(store.listThreads(accepted.receivingWorkspaceId).map((thread) => thread.id)).toEqual(
        expect.arrayContaining(threadIds)
      );
      expect(store.listThreads(accepted.receivingWorkspaceId)).toHaveLength(threadIds.length);
      expect(
        store
          .listThreadTurns(accepted.receivingWorkspaceId, accepted.receivingThreadId)
          .map((turn) => turn.id)
      ).toEqual([accepted.turn.id]);
      expect(
        listSchedulerAdmissionEntriesForWorkspace(coreDb, {
          statuses: ['queued', 'admitted', 'denied', 'cancelled', 'expired'],
          workspaceId: accepted.receivingWorkspaceId,
        })
      ).toEqual([
        expect.objectContaining({
          turnId: accepted.turn.id,
          threadId: accepted.receivingThreadId,
          workerStorageChoice: admittedChoice,
        }),
      ]);
    } finally {
      await Promise.allSettled(
        loops.mock.results
          .filter((result) => result.type === 'return')
          .map((result) => result.value)
      );
      await Promise.allSettled(
        publications.mock.results
          .filter(
            (result, index) =>
              result.type === 'return' && typeof publications.mock.calls[index]?.[0] === 'string'
          )
          .map((result) => result.value)
      );
      publications.mockRestore();
      if (loopOwners.runWorkerTurnLoop === loops) loops.mockRestore();
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
      rmSync(dataRoot, { force: true, recursive: true });
    }
  });
});

describe('task.start objective limit', () => {
  it('rejects an input over 2000 characters before any task effect', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-task-objective-limit-'));
    const coreDb = openCoreDb(dataRoot);
    applyMigrations(coreDb);
    ensureLocalUser(coreDb);
    const store = await createDemoStore({ dataRoot });
    const native = await createNativeTaskAdmissionFixture(coreDb, store);
    const executor = native.executor;
    const workerSetup = createTestAgentSetup({
      requiredCapabilities: ['trusted-worker-inference-relay'],
    });
    const nanoHostStorage = await admitTestNativeEnvironmentForRoot(coreDb, workerSetup.manifest);
    const app = createAppWithWorkspaceAuthority({
      agentManifests: [workerSetup.manifest],
      coreDb,
      nanoHostStorage,
      dataRoot,
      fileAdmission: native.fileAdmission,
      workerControlGateway: native.workerControlGateway,
      openKitConfig: { defaults: { defaultAgentId: workerSetup.manifest.id } },
      store,
      turnExecutor: executor,
    });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
    const threadsBefore = store.listThreads(workspaceId);
    try {
      const rejected = await app.request(
        ...operationRequest(
          'task.start',
          {
            workspaceId,
            threadId: 'th_00000000-0000-7000-8000-000000000001',
          },
          {
            body: JSON.stringify({
              input: 'x'.repeat(2001),
              requestId: '0190f4c8-0000-7000-8000-000000000611',
            }),
            headers: { 'content-type': 'application/json' },
            method: 'POST',
          }
        )
      );
      expect(rejected.status, await rejected.clone().text()).toBe(400);
      await expect(rejected.json()).resolves.toMatchObject({
        code: 'invalid_request',
        message: 'Too big: expected string to have <=2000 characters',
      });
      expect(store.listThreads(workspaceId)).toEqual(threadsBefore);
      for (const thread of threadsBefore) {
        expect(store.listThreadTurns(workspaceId, thread.id)).toEqual([]);
      }
      expect(
        listSchedulerAdmissionEntriesForWorkspace(coreDb, {
          statuses: ['queued', 'admitted', 'denied', 'cancelled', 'expired'],
          workspaceId,
        })
      ).toEqual([]);
      expect(store.listCommandRequests().filter((entry) => entry.command === 'task.start')).toEqual(
        []
      );
      const checkpointDb = openWorkspaceDb(dataRoot, workspaceId);
      try {
        expect(checkpointDb.sqlite.prepare('SELECT * FROM worker_turn_checkpoints').all()).toEqual(
          []
        );
      } finally {
        checkpointDb.sqlite.close();
      }
      expect(executor.launches).toBe(0);
    } finally {
      await native.restore();
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
      rmSync(dataRoot, { force: true, recursive: true });
    }
  });
});

describe('conversation.submit worker acceptance wait', () => {
  it('accepts the durable running Worker tuple with a historical pinned Artifact before completion', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-conversation-accept-before-complete-'));
    const coreDb = openCoreDb(dataRoot);
    applyMigrations(coreDb);
    ensureLocalUser(coreDb);
    const store = await createDemoStore({ dataRoot });
    const workerSetup = createTestAgentSetup({
      requiredCapabilities: ['trusted-worker-inference-relay'],
    });
    const nanoHostStorage = await admitTestNativeEnvironmentForRoot(coreDb, workerSetup.manifest);
    const policyManager = await bindDemoWorkspaceNativePolicy(coreDb);
    const native = await createNativeTaskAdmissionFixture(coreDb, store, {
      readRuntimeConfig: () => policyManager.current(),
    });
    const executor = native.executor;
    const itemPublications: {
      itemId: string;
      input: Parameters<typeof store.refreshDisplayProjectionItem>[1];
      completion: ReturnType<typeof store.refreshDisplayProjectionItem>;
    }[] = [];
    const refreshDisplayProjectionItem = store.refreshDisplayProjectionItem.bind(store);
    const publicationObservation = vi
      .spyOn(store, 'refreshDisplayProjectionItem')
      .mockImplementation((...args) => {
        const completion = refreshDisplayProjectionItem(...args);
        if (typeof args[0] === 'string')
          itemPublications.push({ itemId: args[0], input: args[1], completion });
        return completion;
      });
    const workerLoops: ReturnType<typeof loopOwners.runWorkerTurnLoop>[] = [];
    const originalLoop = loopOwners.runWorkerTurnLoop;
    const loopObservation = vi.spyOn(loopOwners, 'runWorkerTurnLoop').mockImplementation((args) => {
      const pending = originalLoop(args);
      if (args.store === store) workerLoops.push(pending);
      return pending;
    });
    const app = createAppWithWorkspaceAuthority({
      agentManifests: [workerSetup.manifest],
      coreDb,
      nanoHostStorage,
      dataRoot,
      fileAdmission: native.fileAdmission,
      workerControlGateway: native.workerControlGateway,
      openKitConfig: { defaults: { defaultAgentId: workerSetup.manifest.id } },
      store,
      turnExecutor: executor,
    });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    const requestId = '0190f4c8-0000-7000-8000-000000000501';
    const artifact = createImportedMarkdownArtifact(store, {
      id: 'ar_00000000-0000-7659-a019-91948394f91d',
      title: 'Task context',
      body: 'Read this material.',
      requestId,
    });
    const artifactRefs = [{ artifactId: artifact.id, artifactVersion: artifact.version }];

    const publicationThread = await store.createThread(
      artifact.workspaceId,
      'Advance selected Artifact'
    );
    await store.commitArtifactVersion({
      workspaceId: artifact.workspaceId,
      threadId: publicationThread.id,
      artifactId: artifact.id,
      expectedArtifactVersion: 1,
      actor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
      requestId: '0190f4c8-0000-7000-8000-000000000502',
      recordedAt: new Date().toISOString(),
      title: 'Later context',
      summary: null,
      content: { format: 'text', body: 'This newer version must not replace selected v1.' },
    });

    const replayAcceptedRequest = (targetApp = app) =>
      targetApp.request(
        ...operationRequest(
          'conversation.submit',
          {
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
            threadId: 'th_00000000-0000-7000-8000-000000000001',
          },
          {
            body: conversationBody({
              artifactRefs,
              input: 'Keep this Task Worker running.',
              requestId,
              targetRef: 'new-task-worker',
            }),
            headers: { 'content-type': 'application/json' },
            method: 'POST',
          }
        )
      );
    const pending = replayAcceptedRequest();

    try {
      await Promise.race([
        executor.launched.promise,
        pending.then(async (response) => {
          if (response.status === 202) return executor.launched.promise;
          throw new Error(
            `Submission returned before Worker launch: ${response.status} ${await response.text()}`
          );
        }),
      ]);
      const receivingThreads = store
        .listThreads('ws_00000000-0000-7000-8000-000000000001')
        .filter((thread) => thread.parentThreadId === 'th_00000000-0000-7000-8000-000000000001');
      expect(receivingThreads).toHaveLength(1);
      const receiving = receivingThreads[0]!;
      const workerTurn = store
        .listThreadTurns('ws_00000000-0000-7000-8000-000000000001', receiving.id)
        .at(-1);
      expect(workerTurn?.status).toBe('running');

      let acceptedBeforeRelease = false;
      let closedBeforeRelease = false;
      void pending.then(() => {
        acceptedBeforeRelease = true;
      });
      void executor.finished.promise.then(() => {
        closedBeforeRelease = true;
      });
      await setImmediate();
      expect(acceptedBeforeRelease).toBe(true);
      expect(closedBeforeRelease).toBe(false);

      const workerScope = {
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: workerTurn!.threadId,
        turnId: workerTurn!.id,
      };
      const currentAttempt = listSchedulerExecutionAttemptsForTurn(coreDb, workerScope).find(
        (attempt) => attempt.launchId === store.getTurnLineage(workerTurn!)?.launchId
      );
      expect(
        currentAttempt,
        'The launched Turn must have its exact durable attempt.'
      ).toBeDefined();
      expect(executor.checkpointAtLaunch).toMatchObject({
        stage: 'running_worker',
        workerSessionId: currentAttempt!.launchId,
        stopReason: null,
      });
      // Artifact history and pinned Context input resolve v1 after the current head advances (S16).
      expect(store.getArtifact(artifact.workspaceId, artifact.id).version).toBe(2);
      const delivered = JSON.parse(executor.inputs[0]!);
      expect(delivered.objective).toBe('Keep this Task Worker running.');
      expect(delivered.contextRefs).toContainEqual({
        kind: 'artifact',
        id: artifact.id,
        artifactVersion: artifact.version,
      });
      const response = await pending;
      expect(response.status, await response.clone().text()).toBe(202);
      const accepted = SubmitConversationResponseSchema.parse(await response.json());
      expect(accepted.turn.items).toContainEqual(
        expect.objectContaining(
          expectedArtifactReferenceItem({ artifact, requestId, turnId: accepted.turn.id })
        )
      );
      expect(accepted).toMatchObject({
        outcome: 'accepted',
        receivingThreadId: receiving.id,
        turn: expect.objectContaining({ id: workerTurn!.id }),
      });
      expect(
        store.getCommandRequest('conversation.submit', requestId, {
          actorId: 'usr_00000000-0000-7000-8000-000000000001',
          threadId: 'th_00000000-0000-7000-8000-000000000001',
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        })
      ).toMatchObject({
        command: 'conversation.submit',
        requestId,
        response: expect.objectContaining({
          kind: 'turn',
          id: workerTurn!.id,
          conversationMetadata: expect.objectContaining({
            resultKind: 'worker-turn',
            status: 202,
          }),
        }),
      });
      expect(['pending', 'running']).toContain(accepted.turn.status);
      const originReferences = () =>
        store
          .listThreadItems(workerScope.workspaceId, 'th_00000000-0000-7000-8000-000000000001')
          .filter((item) => item.type === 'status' && item.causationId === accepted.turn.id);
      expect(originReferences()).toHaveLength(1);
      expect(originReferences()[0]).toMatchObject({
        type: 'status',
        status: 'completed',
        summary: expect.stringContaining(receiving.id),
      });
      const originReference = structuredClone(originReferences()[0]);
      const receipt = structuredClone(
        store.getCommandRequest('conversation.submit', requestId, {
          actorId: 'usr_00000000-0000-7000-8000-000000000001',
          threadId: 'th_00000000-0000-7000-8000-000000000001',
          workspaceId: workerScope.workspaceId,
        })
      );
      const replay = await replayAcceptedRequest();
      expect(replay.status, await replay.clone().text()).toBe(202);
      expect(SubmitConversationResponseSchema.parse(await replay.json())).toEqual(
        SubmitConversationResponseSchema.parse({
          ...accepted,
          turn: store.getTurnById(accepted.turn.id),
          item: store
            .listThreadItems('ws_00000000-0000-7000-8000-000000000001', accepted.turn.threadId)
            .find((item) => item.id === accepted.item.id),
        })
      );
      expect(
        store
          .listWorkspaceItemRevisions('ws_00000000-0000-7000-8000-000000000001')
          .filter((item) => item.id === accepted.item.id)
      ).toHaveLength(1);
      await store.updateItem(accepted.item.id, { title: 'Worker Turn failed' });
      const contradictedReplay = await replayAcceptedRequest();
      expect(contradictedReplay.status).toBe(409);
      await expect(contradictedReplay.json()).resolves.toMatchObject({
        code: 'recovery_required',
      });
      await store.updateItem(accepted.item.id, { title: accepted.item.title });
      const workspaceDb = openWorkspaceDb(dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
      const checkpoint = getWorkerCheckpoint(
        workspaceDb,
        'ws_00000000-0000-7000-8000-000000000001',
        receiving.id,
        accepted.turn.id
      )!;
      try {
        // Deliberately contradict the already admitted request; setup used only real owners.
        await mutateQuiescentCheckpoint(() =>
          workspaceDb.sqlite
            .prepare(
              'UPDATE worker_turn_checkpoints SET request_input_hash = ? WHERE checkpoint_id = ?'
            )
            .run('0'.repeat(64), checkpoint.checkpointId)
        );
        const replay = await replayAcceptedRequest();
        expect(replay.status).toBe(409);
        await expect(replay.json()).resolves.toMatchObject({ code: 'recovery_required' });
      } finally {
        await mutateQuiescentCheckpoint(() =>
          workspaceDb.sqlite
            .prepare(
              'UPDATE worker_turn_checkpoints SET request_input_hash = ? WHERE checkpoint_id = ?'
            )
            .run(checkpoint.requestInputHash, checkpoint.checkpointId)
        );
        workspaceDb.sqlite.close();
      }
      expect((await replayAcceptedRequest()).status).toBe(202);
      expect(
        store.getCommandRequest('conversation.submit', requestId, {
          actorId: 'usr_00000000-0000-7000-8000-000000000001',
          threadId: 'th_00000000-0000-7000-8000-000000000001',
          workspaceId: workerScope.workspaceId,
        })
      ).toEqual(receipt);
      // Task exact replay preserves one receiving Task, admission and native launch.
      expect(executor.launches).toBe(1);
      expect(
        listSchedulerAdmissionEntriesForWorkspace(coreDb, {
          workspaceId: workerScope.workspaceId,
          statuses: ['queued', 'admitted', 'denied', 'cancelled', 'expired'],
        })
      ).toHaveLength(1);
      expect(
        store
          .listThreads(workerScope.workspaceId)
          .filter((thread) => thread.parentThreadId === 'th_00000000-0000-7000-8000-000000000001')
          .map((thread) => thread.id)
      ).toEqual([receiving.id]);
      expect(store.listThreadTurns(workerScope.workspaceId, receiving.id)).toHaveLength(1);
      executor.completion.resolve();
      await executor.execution;
      await Promise.all(workerLoops);
      await vi.waitFor(() => {
        const attempts = listSchedulerExecutionAttemptsForTurn(coreDb, workerScope);
        expect(attempts.length).toBeGreaterThan(0);
        expect(attempts.every((attempt) => attempt.phase === 'closed')).toBe(true);
        expect(
          itemPublications.some(
            (publication) =>
              publication.itemId === accepted.item.id &&
              'level' in publication.input &&
              publication.input.level === 'info'
          )
        ).toBe(true);
      });
      await Promise.all(itemPublications.map((publication) => publication.completion));
      const completed = await app.request(...operationRequest('turn.read', workerScope));
      expect(completed.status).toBe(200);
      expect(await completed.json()).toMatchObject({ id: workerScope.turnId, status: 'completed' });
      const reloaded = await createDemoStore({ dataRoot });
      const restarted = createAppWithWorkspaceAuthority({
        agentManifests: [workerSetup.manifest],
        coreDb,
        nanoHostStorage,
        dataRoot,
        fileAdmission: native.fileAdmission,
        workerControlGateway: native.workerControlGateway,
        openKitConfig: { defaults: { defaultAgentId: workerSetup.manifest.id } },
        store: reloaded,
        turnExecutor: executor,
      });
      const replayAfterRestart = await replayAcceptedRequest(restarted);
      expect(replayAfterRestart.status, await replayAfterRestart.clone().text()).toBe(202);
      expect(
        reloaded
          .listThreadItems(workerScope.workspaceId, 'th_00000000-0000-7000-8000-000000000001')
          .filter((item) => item.type === 'status' && item.causationId === accepted.turn.id)
      ).toEqual([originReference]);
      expect(reloaded.listThreadTurns(workerScope.workspaceId, receiving.id)).toHaveLength(1);
      expect(executor.launches).toBe(1);
    } finally {
      executor.completion.resolve();
      await pending.catch(() => undefined);
      try {
        await Promise.allSettled([
          ...(executor.launches ? [executor.execution] : []),
          ...workerLoops,
        ]);
        await Promise.allSettled(itemPublications.map((publication) => publication.completion));
      } finally {
        publicationObservation.mockRestore();
        if (loopOwners.runWorkerTurnLoop === loopObservation) loopObservation.mockRestore();
        await native.restore();
        await shutdownControlStoreWorkerClient();
        coreDb.sqlite.close();
        rmSync(dataRoot, { force: true, recursive: true });
      }
    }
  });

  it('refuses selected Worker replay when the attempt enters closing before the admission snapshot', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-conversation-replay-closing-'));
    const coreDb = openCoreDb(dataRoot);
    applyMigrations(coreDb);
    const ownerUserId = ensureLocalUser(coreDb);
    const store = await createDemoStore({ dataRoot });
    const scope = {
      workspaceId: DEMO_WORKSPACE_ID,
      threadId: DEMO_THREAD_ID,
    };
    recordWorkspaceOwnerMembership({
      coreDb,
      workspaceId: scope.workspaceId,
      ownerUserId,
    });
    const policyManager = await bindDemoWorkspaceNativePolicy(coreDb);
    const native = await createNativeTaskAdmissionFixture(coreDb, store, {
      readRuntimeConfig: () => policyManager.current(),
    });
    const executor = native.executor;
    const runWorkerTurnLoop = loopOwners.runWorkerTurnLoop;
    const workerLoops: ReturnType<typeof runWorkerTurnLoop>[] = [];
    const loopObservation = vi.spyOn(loopOwners, 'runWorkerTurnLoop').mockImplementation((args) => {
      const pending = runWorkerTurnLoop(args);
      if (args.store === store) workerLoops.push(pending);
      return pending;
    });
    try {
      const workerSetup = createTestAgentSetup({
        requiredCapabilities: ['trusted-worker-inference-relay'],
      });
      const nanoHostStorage = await admitTestNativeEnvironmentForRoot(coreDb, workerSetup.manifest);
      const app = createAppWithWorkspaceAuthority({
        agentManifests: [workerSetup.manifest],
        coreDb,
        nanoHostStorage,
        dataRoot,
        fileAdmission: native.fileAdmission,
        workerControlGateway: native.workerControlGateway,
        openKitConfig: { defaults: { defaultAgentId: workerSetup.manifest.id } },
        store,
        turnExecutor: executor,
      });
      const body = conversationBody({
        input: 'Keep this Task Worker running.',
        requestId: '0190f4c8-0000-7000-8000-000000000503',
        targetRef: 'new-task-worker',
      });
      const submit = () =>
        app.request(
          ...operationRequest('conversation.submit', scope, {
            body,
            headers: { 'content-type': 'application/json' },
            method: 'POST',
          })
        );
      const accepted = await submit();
      expect(accepted.status, await accepted.clone().text()).toBe(202);
      const { turn } = SubmitConversationResponseSchema.parse(await accepted.json());
      await executor.launched.promise;
      const workerScope = { ...scope, threadId: turn.threadId, turnId: turn.id };
      const running = store.getTurnById(turn.id);
      expect(running.status).toBe('running');
      const [attempt] = listSchedulerExecutionAttemptsForTurn(coreDb, workerScope);
      expect(attempt).toMatchObject({
        phase: 'open',
        launchId: store.getTurnLineage(running)?.launchId,
      });

      const writer = openCoreDb(dataRoot);
      const verifyAcceptedTurnLineage = productTurnOwners.verifyAcceptedTurnLineage;
      let committedPhase: string | undefined;
      const interleave = vi
        .spyOn(productTurnOwners, 'verifyAcceptedTurnLineage')
        .mockImplementationOnce((input) => {
          // The writer commits after any earlier phase read and before the shared snapshot opens.
          committedPhase = writer.sqlite
            .transaction(() =>
              attemptRecords.markSchedulerExecutionAttemptClosing(writer, {
                attemptId: attempt!.attemptId,
                cause: 'preparation-or-execution-failed',
              })
            )
            .immediate().phase;
          return verifyAcceptedTurnLineage(input);
        });
      let replay: Response;
      try {
        replay = await submit();
      } finally {
        interleave.mockRestore();
        writer.sqlite.close();
      }
      expect(committedPhase).toBe('closing');
      expect(store.getTurnById(turn.id).status).toBe('running');
      const laterReplay = await submit();
      expect(laterReplay.status).toBe(409);
      await expect(laterReplay.json()).resolves.toMatchObject({ code: 'recovery_required' });
      expect(executor.launches).toBe(1);
      expect(replay.status).toBe(409);
      await expect(replay.json()).resolves.toMatchObject({ code: 'recovery_required' });
    } finally {
      executor.completion.resolve();
      try {
        await Promise.allSettled([
          ...(executor.launches ? [executor.execution] : []),
          ...workerLoops,
        ]);
      } finally {
        loopObservation.mockRestore();
        native.restore();
        await shutdownControlStoreWorkerClient();
        coreDb.sqlite.close();
        rmSync(dataRoot, { force: true, recursive: true });
      }
    }
  });

  it.each([false, true])(
    'replays the original failed Task after native image preparation refusal only when cleanup completes (%s)',
    async (cleanupFails) => {
      const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-task-image-refusal-'));
      const coreDb = openCoreDb(dataRoot);
      const fileAdmission = new FileStorageAdmission(dataRoot, () => 1_000_000n);
      applyMigrations(coreDb);
      ensureLocalUser(coreDb);
      const store = await createDemoStore({ dataRoot });
      recordWorkspaceOwnerMembership({
        coreDb,
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      });
      const setup = createTestAgentSetup({
        requiredCapabilities: ['trusted-worker-inference-relay'],
      });
      const target = await recordTestNativeRuntimeTarget(coreDb);
      const nativeStorage = await admitTestNativeEnvironmentForRoot(coreDb, setup.manifest);
      const effect = vi.fn(async (request: { kind: string; requestId?: string }) => {
        expect(request.kind).toBe('image.acquire');
        const refusal = new NanoHostEffectNotEnqueuedError('image.acquire', request.requestId!);
        refusal.message = 'Controlled native image preparation refusal.';
        throw refusal;
      });
      const runtime = createConfiguredWorkerLifecycleRuntime({
        releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
        fileAdmission,
        coreDb,
        store,
        env: {},
        workerControlGateway: createDefaultWorkerControlGateway(coreDb, undefined, nativeStorage),
        nanoHostRecovery: testNanoHostRecoveryJoins(nativeStorage),
        nanoHostSessionDispatch: {
          objectExchange: createModeledNanoHostObjectExchange({
            effect,
            sharedLifecycle: {
              coreDb,
              storage: nativeStorage.value,
              targetId: target.targetId,
              identityId: target.identityId,
              deploymentId: target.deploymentId,
              physicalEpoch: target.physicalEpoch!,
              connectionGeneration: target.connectionGeneration,
              receiptStoreId: target.receiptStoreId!,
            },
          }),
          effect,
          async poll() {
            return null;
          },
          async result() {},
          async route() {
            throw new Error('No native route.');
          },
        },
      });
      const started = Promise.withResolvers<{ turnId: string; completion: Promise<void> }>();
      const startTurn = runtime.turnExecutor.startTurn.bind(runtime.turnExecutor);
      let completion: Promise<void> | undefined;
      const execution = vi
        .spyOn(runtime.turnExecutor, 'startTurn')
        .mockImplementation((...args) => {
          completion = startTurn(...args);
          started.resolve({ turnId: args[1], completion });
          return completion;
        });
      const cleanupOwner = nativeStorage.value.owner;
      const commitCleanup = cleanupOwner.commitCleanupOnly.bind(cleanupOwner);
      const cleanup = vi
        .spyOn(cleanupOwner, 'commitCleanupOnly')
        .mockImplementation(async (input) =>
          cleanupFails && input.classification.kind === 'image'
            ? { state: 'unavailable', owner: 'nanohost', reason: 'recovery-required' }
            : commitCleanup(input)
        );
      const taskObservation = vi.spyOn(productTurnOwners, 'observeTurnAdmission');
      const app = createAppWithWorkspaceAuthority({
        fileAdmission,
        coreDb,
        dataRoot,
        store,
        nanoHostStorage: nativeStorage,
        turnExecutor: runtime.turnExecutor,
        agentManifests: [setup.manifest],
        openKitConfig: { defaults: { defaultAgentId: setup.manifest.id } },
      });
      const submit = () =>
        app.request(
          ...operationRequest(
            'task.start',
            {
              workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
              threadId: 'th_00000000-0000-7000-8000-000000000001',
            },
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                requestId: '0190f4c8-0000-7000-8000-000000000699',
                input: 'Implement one bounded change.',
              }),
            }
          )
        );
      try {
        const accepted = await submit();
        expect(accepted.status, await accepted.clone().text()).toBe(202);
        const original = await accepted.json();
        // Admission does not await asynchronous Context Package preparation or failure publication.
        const observed = await started.promise;
        expect(observed.turnId).toBe(original.turn.id);
        await expect(observed.completion).rejects.toThrow(
          'Controlled native image preparation refusal.'
        );
        await vi.waitFor(() => expect(store.getTurnById(original.turn.id).status).toBe('failed'));
        await vi.waitFor(() =>
          expect(runtime.turnExecutor.isTurnExecutionActive?.(original.turn.id)).toBe(false)
        );
        const observedTask = taskObservation.mock.results[0];
        expect(taskObservation).toHaveBeenCalledOnce();
        if (observedTask?.type !== 'return') throw new Error('Task observer did not return.');
        expect((await observedTask.value.accepted).id).toBe(original.turn.id);
        // The snapshot concerns completed closeout, not only the executor's earlier rejection.
        await expect(observedTask.value.closeout).rejects.toThrow(
          'Controlled native image preparation refusal.'
        );
        const before = observeExecutionAttempts(coreDb);
        expect(effect).toHaveBeenCalledOnce();
        expect(cleanup).toHaveBeenCalledWith(
          expect.objectContaining({
            classification: { kind: 'image', decision: 'not-enqueued' },
          })
        );
        const replay = await submit();
        expect(replay.status, await replay.clone().text()).toBe(cleanupFails ? 409 : 202);
        if (cleanupFails)
          await expect(replay.json()).resolves.toMatchObject({ code: 'recovery_required' });
        else
          expect(StartTaskModeResponseSchema.parse(await replay.json())).toMatchObject({
            state: 'failed',
            turn: { id: original.turn.id, status: 'failed' },
          });
        expect(observeExecutionAttempts(coreDb)).toEqual(before);
        expect(effect).toHaveBeenCalledOnce();
        const attempts = listSchedulerExecutionAttemptsForTurn(coreDb, {
          workspaceId: DEMO_WORKSPACE_ID,
          threadId: original.turn.threadId,
          turnId: original.turn.id,
        });
        expect(attempts).toHaveLength(1);
        expect(attempts[0]?.launchId).toBeTruthy();
        expect(store.getTurnLineage(store.getTurnById(original.turn.id))?.launchId).toBe(
          attempts[0]?.launchId
        );
      } finally {
        await completion?.catch(() => undefined);
        cleanup.mockRestore();
        execution.mockRestore();
        await shutdownControlStoreWorkerClient();
        coreDb.sqlite.close();
      }
    }
  );

  it.each([false, true])(
    'preserves failure owners after acceptance (projection failure: %s)',
    async (projectionFailure) => {
      const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-conversation-accept-failure-'));
      const coreDb = openCoreDb(dataRoot);
      applyMigrations(coreDb);
      ensureLocalUser(coreDb);
      const store = await createDemoStore({ dataRoot });
      const policyManager = await bindDemoWorkspaceNativePolicy(coreDb);
      const native = await createNativeTaskAdmissionFixture(coreDb, store, {
        readRuntimeConfig: () => policyManager.current(),
      });
      const executor = native.executor;
      const workerLoops: ReturnType<typeof loopOwners.runWorkerTurnLoop>[] = [];
      const originalLoop = loopOwners.runWorkerTurnLoop;
      const loopObservation = vi
        .spyOn(loopOwners, 'runWorkerTurnLoop')
        .mockImplementation((args) => {
          const pending = originalLoop(args);
          if (args.store === store) workerLoops.push(pending);
          return pending;
        });
      const workerSetup = createTestAgentSetup({
        requiredCapabilities: ['trusted-worker-inference-relay'],
      });
      const nanoHostStorage = await admitTestNativeEnvironmentForRoot(coreDb, workerSetup.manifest);
      const app = createAppWithWorkspaceAuthority({
        agentManifests: [workerSetup.manifest],
        coreDb,
        nanoHostStorage,
        dataRoot,
        fileAdmission: native.fileAdmission,
        workerControlGateway: native.workerControlGateway,
        store,
        turnExecutor: executor,
        openKitConfig: { defaults: { defaultAgentId: workerSetup.manifest.id } },
      });
      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      });
      const requestId = '0190f4c8-0000-7000-8000-000000000502';
      const artifact = createImportedMarkdownArtifact(store, {
        id: 'ar_00000000-0000-74d6-92c6-39a9c2b53457',
        title: 'Task context',
        body: 'Keep this context.',
        // Use a distinct import request ID so chat and worker artifact-reference items do not collide with the Artifact head.
        requestId: '0190f4c8-0000-7000-8000-000000000500',
      });
      const body = conversationBody({
        input: 'Keep this Task Worker running.',
        requestId,
        targetRef: 'new-task-worker',
        artifactRefs: [{ artifactId: artifact.id, artifactVersion: artifact.version }],
      });
      const submit = () =>
        app.request(
          ...operationRequest(
            'conversation.submit',
            {
              workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
              threadId: 'th_00000000-0000-7000-8000-000000000001',
            },
            {
              body,
              headers: { 'content-type': 'application/json' },
              method: 'POST',
            }
          )
        );
      let accepted: ReturnType<typeof SubmitConversationResponseSchema.parse> | undefined;
      const itemPublications: {
        itemId: string;
        turnStatus: string | undefined;
        completion: ReturnType<typeof store.refreshDisplayProjectionItem>;
      }[] = [];
      const refreshDisplayProjectionItem = store.refreshDisplayProjectionItem.bind(store);
      const publicationObservation = vi
        .spyOn(store, 'refreshDisplayProjectionItem')
        .mockImplementation((...args) => {
          const turnStatus = accepted && store.getTurnById(accepted.turn.id).status;
          const failedResult =
            typeof args[0] === 'string' && args[0] === accepted?.item.id && turnStatus === 'failed';
          const completion =
            projectionFailure && failedResult
              ? Promise.reject(new Error('Controlled result publication loss.'))
              : refreshDisplayProjectionItem(...args);
          if (typeof args[0] === 'string')
            itemPublications.push({ itemId: args[0], turnStatus, completion });
          return completion;
        });
      const pending = submit();
      try {
        await executor.launched.promise;
        const response = await pending;
        expect(response.status, await response.clone().text()).toBe(202);
        accepted = SubmitConversationResponseSchema.parse(await response.json());
        const turnId = accepted.turn.id;
        const workerScope = {
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          threadId: accepted.turn.threadId,
          turnId,
        };
        const receiptScope = {
          actorId: 'usr_00000000-0000-7000-8000-000000000001',
          threadId: 'th_00000000-0000-7000-8000-000000000001',
          workspaceId: workerScope.workspaceId,
        };
        const receipt = structuredClone(
          store.getCommandRequest('conversation.submit', requestId, receiptScope)
        );
        const threadIds = store
          .listThreads(workerScope.workspaceId)
          .map((thread) => thread.id)
          .sort();
        expect(['pending', 'running']).toContain(accepted.turn.status);
        expect(accepted.turn.agentId).toBe(workerSetup.manifest.id);
        expect(store.getThread(workerScope.workspaceId, workerScope.threadId).parentThreadId).toBe(
          receiptScope.threadId
        );
        const reference = expectedArtifactReferenceItem({ artifact, requestId, turnId });
        expect(accepted.turn.items).toContainEqual(expect.objectContaining(reference));
        expect(JSON.parse(executor.inputs[0]!)).toMatchObject({
          objective: 'Keep this Task Worker running.',
          contextRefs: expect.arrayContaining([
            { kind: 'artifact', id: artifact.id, artifactVersion: artifact.version },
          ]),
        });
        expect(executor.nativeLineage).toMatchObject(workerScope);
        native.peerFaults.failedFinal = true;
        const releaseFault = new Error('Controlled final release hold.');
        vi.mocked(executor.executionBackend!.release).mockImplementationOnce(async () => {
          throw releaseFault;
        });
        executor.completion.resolve();
        await expect(executor.execution).rejects.toBeDefined();
        await Promise.allSettled(workerLoops);
        const nativeFinal = await readAdmittedNanoHostNamed(coreDb, 'nanohost.worker-final', [
          executor.nativeLineage!,
        ]);
        const current = store.getTurnById(turnId);
        const attempts = listSchedulerExecutionAttemptsForTurn(coreDb, workerScope);
        const workspaceDb = openWorkspaceDb(dataRoot, workerScope.workspaceId);
        let checkpoint: ReturnType<typeof getWorkerCheckpoint>;
        try {
          checkpoint = getWorkerCheckpoint(
            workspaceDb,
            workerScope.workspaceId,
            workerScope.threadId,
            turnId
          );
        } finally {
          workspaceDb.sqlite.close();
        }
        expect(nativeFinal).toMatchObject({ status: 'failed', stopReason: 'error' });
        expect(native.peerFaults.failedExportPaths).toHaveLength(0);
        // A failed native final is transport evidence; the real Core owner must publish failure.
        expect(current.status).toBe('failed');
        expect(current.items).toContainEqual(expect.objectContaining(reference));
        expect(store.getTurnEvents(turnId)).toContainEqual(
          expect.objectContaining({
            event: 'turn.completed',
            data: expect.objectContaining({ type: 'turn-completed', stopReason: 'error' }),
          })
        );
        expect(checkpoint).toMatchObject({
          requestId,
          workerSessionId: executor.nativeLineage!.launchId,
        });
        expect(attempts).toEqual([expect.objectContaining({ phase: 'closing' })]);
        expect(executor.releaseResults).not.toContainEqual(
          expect.objectContaining({ state: 'released' })
        );
        await vi.waitFor(() =>
          expect(
            itemPublications.some(
              (publication) =>
                publication.itemId === accepted!.item.id && publication.turnStatus === 'failed'
            )
          ).toBe(true)
        );
        const publication = itemPublications.find(
          (entry) => entry.itemId === accepted!.item.id && entry.turnStatus === 'failed'
        )!;
        const acknowledged = await publication.completion.then(
          () => true,
          () => false
        );
        expect(acknowledged).toBe(!projectionFailure);
        if (projectionFailure)
          expect(
            store.getTurnById(turnId).items.find((item) => item.id === accepted!.item.id)
          ).toEqual(accepted.item);
        const read = await app.request(...operationRequest('turn.read', workerScope));
        expect(read.status).toBe(200);
        expect(await read.json()).toMatchObject({ id: turnId, status: 'failed' });
        const replay = await submit();
        expect(replay.status).toBe(409);
        await expect(replay.json()).resolves.toMatchObject({ code: 'recovery_required' });
        expect(store.getCommandRequest('conversation.submit', requestId, receiptScope)).toEqual(
          receipt
        );
        expect(store.listThreadTurns(workerScope.workspaceId, current.threadId)).toHaveLength(1);
        expect(
          store
            .listThreads(workerScope.workspaceId)
            .map((thread) => thread.id)
            .sort()
        ).toEqual(threadIds);
        expect(
          listSchedulerAdmissionEntriesForWorkspace(coreDb, {
            workspaceId: workerScope.workspaceId,
            statuses: ['queued', 'admitted', 'denied', 'cancelled', 'expired'],
          })
        ).toHaveLength(1);
        expect(
          store.listCommandRequests().filter((entry) => entry.command === 'task.start')
        ).toHaveLength(0);
        expect(executor.launches).toBe(1);
      } finally {
        executor.completion.resolve();
        await pending.catch(() => undefined);
        try {
          await Promise.allSettled([
            ...(executor.launches ? [executor.execution] : []),
            ...workerLoops,
          ]);
          await Promise.allSettled(itemPublications.map((publication) => publication.completion));
        } finally {
          publicationObservation.mockRestore();
          if (loopOwners.runWorkerTurnLoop === loopObservation) loopObservation.mockRestore();
          await native.restore();
          await shutdownControlStoreWorkerClient();
          coreDb.sqlite.close();
          rmSync(dataRoot, { force: true, recursive: true });
        }
      }
    }
  );

  it('retains accepted final evidence when persistent export loss holds closeout', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-conversation-export-loss-'));
    const coreDb = openCoreDb(dataRoot);
    applyMigrations(coreDb);
    ensureLocalUser(coreDb);
    const store = await createDemoStore({ dataRoot });
    const policyManager = await bindDemoWorkspaceNativePolicy(coreDb);
    const native = await createNativeTaskAdmissionFixture(coreDb, store, {
      readRuntimeConfig: () => policyManager.current(),
    });
    const executor = native.executor;
    const workerSetup = createTestAgentSetup({
      requiredCapabilities: ['trusted-worker-inference-relay'],
    });
    const nanoHostStorage = await admitTestNativeEnvironmentForRoot(coreDb, workerSetup.manifest);
    const app = createAppWithWorkspaceAuthority({
      agentManifests: [workerSetup.manifest],
      coreDb,
      nanoHostStorage,
      dataRoot,
      fileAdmission: native.fileAdmission,
      workerControlGateway: native.workerControlGateway,
      store,
      turnExecutor: executor,
      openKitConfig: { defaults: { defaultAgentId: workerSetup.manifest.id } },
    });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    const requestId = '0190f4c8-0000-7000-8000-000000000503';
    const pending = app.request(
      ...operationRequest(
        'conversation.submit',
        {
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          threadId: 'th_00000000-0000-7000-8000-000000000001',
        },
        {
          body: conversationBody({
            input: 'Keep this Task Worker running.',
            requestId,
            targetRef: 'new-task-worker',
          }),
          headers: { 'content-type': 'application/json' },
          method: 'POST',
        }
      )
    );
    try {
      await executor.launched.promise;
      const response = await pending;
      expect(response.status, await response.clone().text()).toBe(202);
      const accepted = SubmitConversationResponseSchema.parse(await response.json());
      const workerScope = {
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: accepted.turn.threadId,
        turnId: accepted.turn.id,
      };
      native.peerFaults.failedFinal = true;
      native.peerFaults.failFileExport = true;
      executor.completion.resolve();
      await vi.waitFor(
        () => {
          expect(native.peerFaults.failedExportPaths.length).toBeGreaterThan(0);
        },
        { timeout: 10_000 }
      );
      const nativeFinal = await readAdmittedNanoHostNamed(coreDb, 'nanohost.worker-final', [
        executor.nativeLineage!,
      ]);
      const attempts = listSchedulerExecutionAttemptsForTurn(coreDb, workerScope);
      expect(nativeFinal).toMatchObject({ status: 'failed', stopReason: 'error' });
      expect(attempts).toEqual([expect.objectContaining({ phase: 'closing', fenceRef: null })]);
      expect(vi.mocked(executor.executionBackend!.release)).not.toHaveBeenCalled();
      expect(executor.releaseResults).not.toContainEqual(
        expect.objectContaining({ state: 'released' })
      );
    } finally {
      executor.completion.resolve();
      const stopCleanup = new Promise((resolve) => setTimeout(resolve, 1_000));
      await Promise.race([pending.catch(() => undefined), stopCleanup]);
      void native.restore();
      await Promise.race([shutdownControlStoreWorkerClient(), stopCleanup]);
      coreDb.sqlite.close();
      rmSync(dataRoot, { force: true, recursive: true });
    }
  });
});

// Simulated continuity still resolves against explicit fixture-owned confirmed image evidence.
vi.mock('./runtime/agent-environment.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./runtime/agent-environment.js')>();
  const { withTestPreparedNativeEnvironment } = await import(
    './test-support/native-environment.js'
  );
  return withTestPreparedNativeEnvironment(actual);
});

describe('mode command failure diagnostics', () => {
  it.each(['conversation', 'task'] as const)(
    'returns missing image admission through the real %s route before Worker launch',
    async (mode) => {
      const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-mode-image-admission-'));
      const coreDb = openCoreDb(dataRoot);
      applyMigrations(coreDb);
      ensureLocalUser(coreDb);
      const store = await createDemoStore({ dataRoot });
      const setup = createTestAgentSetup({ imageRef: `sha256:${'d'.repeat(64)}` });
      const executor = await CompletingTurnExecutor.create({ coreDb });
      const nanoHostStorage = await admitTestNativeEnvironmentForRoot(coreDb, setup.manifest);
      const app = createApp({
        coreDb,
        dataRoot,
        nanoHostStorage,
        store,
        turnExecutor: executor,
        runtimeConfigManager: createRuntimeConfigManager({
          dataRoot,
          initialSnapshot: createInMemoryRuntimeConfigSnapshot({
            dataRoot,
            agentManifests: [setup.manifest],
            gatewayConfig: createTestGatewayConfig(),
            providerRegistry: new ProviderRegistry([
              {
                id: 'agent-openrouter',
                displayName: 'Test provider',
                kind: 'local',
                defaultModel: 'openai/gpt-5.2',
                models: ['openai/gpt-5.2'],
              },
            ]),
            openKitConfig: { defaults: { defaultAgentId: setup.manifest.id } },
            workspaceConfigs: [
              {
                workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
                path: join(
                  dataRoot,
                  'workspaces/ws_00000000-0000-7000-8000-000000000001/config/workspace.jsonc'
                ),
                config: {
                  schemaVersion: 1,
                  workspace: { name: 'Demo Workspace', defaultAgentId: setup.manifest.id },
                },
              },
            ],
          }),
        }),
      });
      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      });
      const thread =
        mode === 'conversation'
          ? store.getThread(
              'ws_00000000-0000-7000-8000-000000000001',
              'th_00000000-0000-7000-8000-000000000001'
            )
          : await store.createThread('ws_00000000-0000-7000-8000-000000000001', 'Task admission');
      // The generic App fixture admits synthetic defaults; retain acquisition but remove admission.
      await mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
        sqlite.prepare('UPDATE worker_image_settlements SET native_environment_json = NULL').run()
      );
      // Bypass this module's automatic admission wrapper at the actual scheduler preview seam.
      const actual = await vi.importActual<typeof import('./runtime/agent-environment.js')>(
        './runtime/agent-environment.js'
      );
      vi.spyOn(executor, 'prepareLaunchForTurn').mockImplementation(async (_store, input) => {
        await actual.resolveSessionCompatibilityKey({
          ...input,
          launchId: input.freshLaunchId,
          triggerActor: input.turn.triggerActor,
          coreDb,
          readNanoHostEnvironment: nanoHostStorage.value.owner.readSnapshot,
          backend: { kind: 'openshell' },
        });
        throw new Error('Missing image admission unexpectedly succeeded.');
      });
      const diagnostics = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const requestId = '0190f4c8-0000-7000-8000-000000000951';
        const response = await app.request(
          ...operationRequest(
            mode === 'conversation' ? 'conversation.submit' : 'task.start',
            { workspaceId: 'ws_00000000-0000-7000-8000-000000000001', threadId: thread.id },
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body:
                mode === 'conversation'
                  ? conversationBody({
                      input: 'Implement a bounded README correction.',
                      requestId,
                      targetRef: `warm-worker:${setup.manifest.id}:default`,
                    })
                  : JSON.stringify({ input: 'Implement a bounded README correction.', requestId }),
            }
          )
        );
        expect(response.status, await response.clone().text()).toBe(202);
        const accepted = await response.json();
        const acceptedTurnId = accepted.turn.id;
        await vi.waitFor(() => expect(store.getTurnById(acceptedTurnId).status).toBe('failed'));
        await vi.waitFor(() =>
          expect(
            observeExecutionAttempts(coreDb).find((attempt) => attempt.turn_id === acceptedTurnId)
              ?.phase
          ).toBe('closed')
        );
        expect(store.getTurnById(acceptedTurnId).error).toMatchObject({
          code: 'worker_preparation_failed',
          message: `Agent "${setup.manifest.id}" requires Worker environment preparation and activation before starting work; verified image defaults are unavailable.`,
        });
        expect(
          observeExecutionAttempts(coreDb).find((attempt) => attempt.turn_id === acceptedTurnId)
        ).toMatchObject({ disposition: 'not_accepted', operation_id: null });
        expect(executor.startContexts).toEqual([]);
        await vi.waitFor(() =>
          expect(diagnostics).toHaveBeenCalledWith(
            'scheduler_dispatch_failed_after_admission',
            expect.any(String)
          )
        );
      } finally {
        if (console.error === diagnostics) diagnostics.mockRestore();
        await shutdownControlStoreWorkerClient();
        coreDb.sqlite.close();
        rmSync(dataRoot, { recursive: true, force: true });
      }
    }
  );

  it.each(['conversation', 'task'] as const)(
    'logs a redacted unexpected %s command error at the existing console sink',
    async (mode) => {
      const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-mode-unexpected-error-'));
      const coreDb = openCoreDb(dataRoot);
      applyMigrations(coreDb);
      ensureLocalUser(coreDb);
      const store = await createDemoStore({ dataRoot });
      const app = createApp({ coreDb, dataRoot, store });
      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      });
      const thread =
        mode === 'conversation'
          ? store.getThread(
              'ws_00000000-0000-7000-8000-000000000001',
              'th_00000000-0000-7000-8000-000000000001'
            )
          : await store.createThread('ws_00000000-0000-7000-8000-000000000001', 'Task diagnostics');
      const diagnostics = vi.spyOn(console, 'error').mockImplementation(() => {});
      // Fail inside command execution, after request authorization has read the Workspace.
      vi.spyOn(store, 'getCommandRequest').mockImplementation(() => {
        throw new Error('Unexpected command defect; token=synthetic-canary');
      });
      try {
        const requestId = '0190f4c8-0000-7000-8000-000000000952';
        const response = await app.request(
          ...operationRequest(
            mode === 'conversation' ? 'conversation.submit' : 'task.start',
            { workspaceId: 'ws_00000000-0000-7000-8000-000000000001', threadId: thread.id },
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body:
                mode === 'conversation'
                  ? conversationBody({
                      input: 'Hello',
                      requestId,
                      targetRef: 'internal-role:assistant',
                    })
                  : JSON.stringify({ input: 'Implement a bounded README correction.', requestId }),
            }
          )
        );
        expect(await response.json()).toMatchObject({
          code: mode === 'conversation' ? 'chat_mode_failed' : 'task_mode_start_failed',
        });
        expect(diagnostics.mock.calls).toEqual([
          [
            mode === 'conversation' ? 'chat_mode_failed' : 'task_mode_start_failed',
            'Unexpected command defect; token=[redacted]',
          ],
        ]);
      } finally {
        await shutdownControlStoreWorkerClient();
        coreDb.sqlite.close();
        rmSync(dataRoot, { recursive: true, force: true });
      }
    }
  );
});

describe('Task durable admission response', () => {
  it('refuses a denied Task capability before worker or scheduler effects', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-task-denied-'));
    const coreDb = openCoreDb(dataRoot);
    applyMigrations(coreDb);
    ensureLocalUser(coreDb);
    const store = await createDemoStore({ dataRoot });
    const executor = await CompletingTurnExecutor.create({ coreDb });
    const setup = createTestAgentSetup();
    const app = createApp({
      mode: 'server',
      coreDb,
      dataRoot,
      store,
      turnExecutor: executor,
      agentManifests: [setup.manifest],
    });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    const token = createOpenKitAccessTokenRecord(coreDb, {
      ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      scope: 'workspace-readonly',
      workspaceIds: ['ws_00000000-0000-7000-8000-000000000001'],
      expiresAt: '2099-01-01T00:00:00.000Z',
    });
    try {
      const response = await app.request(
        ...operationRequest(
          'task.start',
          {
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
            threadId: 'th_00000000-0000-7000-8000-000000000001',
          },
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${token.secret}`,
            },
            body: JSON.stringify({
              requestId: '0190f4c8-0000-7000-8000-000000000605',
              input:
                'Read issue 110 of lingkaix/openkit with the github MCP tools and reply with its title.',
            }),
          }
        )
      );
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'workspace_access_denied' });
      expect(executor.startContexts).toHaveLength(0);
      expect(
        store.listThreadTurns(
          'ws_00000000-0000-7000-8000-000000000001',
          'th_00000000-0000-7000-8000-000000000001'
        )
      ).toEqual([]);
      expect(store.listCommandRequests()).toHaveLength(0);
      expect(
        listSchedulerAdmissionEntriesForWorkspace(coreDb, {
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          statuses: ['queued', 'admitted', 'denied', 'cancelled', 'expired'],
        })
      ).toHaveLength(0);
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });

  // The held completion proves admission ordering; this budget covers real fixture setup.
  it.each(TASK_DURABLE_ADMISSION_CASES.filter(({ entry }) => entry !== 'remote-mcp'))(
    'returns $entry admission for "$input" before the held worker finishes',
    assertTaskDurableAdmissionResponse,
    60_000
  );
});

describe('exact Task Agent selection', () => {
  /** Creates real operation, Coordinator, scheduler and replay owners, with capacity held before execution. */
  async function fixture() {
    const dataRoot = mkdtempSync(join(tmpdir(), 'exact-task-agent-'));
    const coreDb = openCoreDb(dataRoot);
    applyMigrations(coreDb);
    ensureLocalUser(coreDb);
    const store = await createDemoStore({ dataRoot });
    const executor = new HoldingTurnExecutor(coreDb);
    const preferred = createTestAgentSetup({ agentId: 'agent_preferred' }).manifest;
    const selected = createTestAgentSetup({ agentId: 'agent_selected' }).manifest;
    const makeApp = (ownerStore = store, manifests = [preferred, selected]) =>
      createAppWithWorkspaceAuthority({
        coreDb,
        dataRoot,
        store: ownerStore,
        turnExecutor: executor,
        agentManifests: manifests,
        openKitConfig: { defaults: { defaultAgentId: preferred.id } },
      });
    const app = makeApp();
    recordWorkspaceOwnerMembership({
      coreDb,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
    });
    const prepare = vi
      .spyOn(executor, 'prepareLaunchForTurn')
      .mockRejectedValue(new WorkerGovernanceCapacityUnavailableError());
    const requestId = '0190f4c8-0000-7000-8000-000000000133';
    const scope = {
      actorId: 'usr_00000000-0000-7000-8000-000000000001',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      threadId: 'th_00000000-0000-7000-8000-000000000001',
    };
    const post = (target: typeof app, choice: { agentId?: string; modelId?: string } = {}) =>
      target.request(
        ...operationRequest(
          'task.start',
          { workspaceId: scope.workspaceId, threadId: scope.threadId },
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ requestId, input: 'Implement a focused change.', ...choice }),
          }
        )
      );
    /** Observes the existing effect owners, rather than inferring no effect from a refusal response. */
    const effects = () => {
      const db = openWorkspaceDb(dataRoot, scope.workspaceId);
      try {
        return {
          turns: store.listThreadTurns(scope.workspaceId, scope.threadId),
          items: store.listThreadItems(scope.workspaceId, scope.threadId),
          receipts: store.listCommandRequests(),
          admissions: listSchedulerAdmissionEntriesForWorkspace(coreDb, {
            workspaceId: scope.workspaceId,
            statuses: ['queued', 'admitted', 'cancelled', 'denied', 'expired'],
          }),
          attempts: observeExecutionAttempts(coreDb),
          checkpoints: db.sqlite.prepare('SELECT * FROM worker_turn_checkpoints').all(),
        };
      } finally {
        db.sqlite.close();
      }
    };
    /** Lets the capacity refusal finish before a stable observation or fixture disposal. */
    const settlePreparation = async () => {
      await setImmediate();
      await Promise.allSettled([...getSchedulerPreparationClaims(coreDb).values()]);
    };
    return {
      app,
      coreDb,
      dataRoot,
      effects,
      executor,
      makeApp,
      post,
      preferred,
      prepare,
      requestId,
      scope,
      selected,
      settlePreparation,
      store,
      /** Releases only this fixture after its background preparation has settled. */
      async cleanup() {
        await settlePreparation();
        prepare.mockRestore();
        await shutdownControlStoreWorkerClient();
        coreDb.sqlite.close();
        rmSync(dataRoot, { recursive: true, force: true });
      },
    };
  }

  it('admits the freshly shipped Pi Agent with current Gateway supply', async () => {
    const f = await fixture();
    try {
      ensureConfigTemplateSurface(f.dataRoot);
      const pi = loadRuntimeConfig(f.dataRoot).agentManifests.find(
        (agent) => agent.id === 'agent_pi'
      );
      expect(pi).toBeDefined();
      const gateway = createTestGatewayConfig();
      const app = createAppWithWorkspaceAuthority({
        coreDb: f.coreDb,
        dataRoot: f.dataRoot,
        store: f.store,
        turnExecutor: f.executor,
        agentManifests: [pi!],
        gatewayConfig: {
          ...gateway,
          logicalModels: [{ ...gateway.logicalModels[0]!, id: 'smart' }],
        },
        providerRegistry: new ProviderRegistry([
          {
            id: 'agent-openrouter',
            displayName: 'Available Gateway Provider',
            kind: 'local',
            models: ['openai/gpt-5.2'],
          },
        ]),
      });
      const response = await f.post(app, { agentId: 'agent_pi' });
      expect(response.status, await response.clone().text()).toBe(202);
      const { turn } = StartTaskModeResponseSchema.parse(await response.json());
      expect(turn).toMatchObject({ agentId: 'agent_pi', status: 'pending' });
      await f.settlePreparation();
      expect(f.prepare).toHaveBeenCalled();
      expect(f.effects().admissions).toEqual([
        expect.objectContaining({ turnId: turn.id, requestedAgentId: 'agent_pi' }),
      ]);
      // Readiness selects a candidate; the existing activation/capacity owner still gates launch.
      expect(f.executor.launches).toBe(0);
    } finally {
      await f.cleanup();
    }
  });

  it.each(['omitted', 'supplied'] as const)(
    'keeps %s selection and replay identity through duplicate admission and changed readiness',
    async (selector) => {
      const f = await fixture();
      const choice = selector === 'supplied' ? { agentId: f.selected.id } : {};
      const expectedAgentId = selector === 'supplied' ? f.selected.id : f.preferred.id;
      // Fixed canonical bytes make adding a null/default selector observable for old commands.
      const canonicalInput =
        selector === 'supplied'
          ? '{"agentId":"agent_selected","input":"Implement a focused change."}'
          : '{"input":"Implement a focused change."}';
      const expectedHash = `sha256:${createHash('sha256').update(canonicalInput).digest('hex')}`;
      try {
        const responses = await Promise.all([f.post(f.app, choice), f.post(f.app, choice)]);
        const turns = [];
        for (const response of responses) {
          expect(response.status, await response.clone().text()).toBe(202);
          turns.push(StartTaskModeResponseSchema.parse(await response.json()).turn);
        }
        const turn = turns[0]!;
        expect(turn).toMatchObject({ agentId: expectedAgentId, status: 'pending' });
        expect(turns[1]).toEqual(turn);
        expect(
          f.store.listThreadTurns(
            'ws_00000000-0000-7000-8000-000000000001',
            'th_00000000-0000-7000-8000-000000000001'
          )
        ).toHaveLength(1);
        expect(f.store.getCommandRequest('task.start', f.requestId, f.scope)).toMatchObject({
          inputHash: expectedHash,
          response: { kind: 'turn', id: turn.id },
        });
        const db = openWorkspaceDb(f.dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
        try {
          expect(
            getWorkerCheckpoint(
              db,
              'ws_00000000-0000-7000-8000-000000000001',
              'th_00000000-0000-7000-8000-000000000001',
              turn.id
            )
          ).toMatchObject({
            requestInputHash: expectedHash,
          });
        } finally {
          db.sqlite.close();
        }
        await f.settlePreparation();
        const beforeReplay = f.effects();
        expect(beforeReplay.admissions).toHaveLength(1);
        expect(f.executor.launches).toBe(0);

        // Reopen the durable store with the original Agent unavailable and a different ready supply.
        const remaining = createTestAgentSetup({ agentId: 'agent_replacement' }).manifest;
        const reloaded = await createDemoStore({ dataRoot: f.dataRoot });
        const restarted = f.makeApp(reloaded, [remaining]);
        const preparationCount = f.prepare.mock.calls.length;
        const replay = await f.post(restarted, choice);
        expect(replay.status, await replay.clone().text()).toBe(202);
        expect(StartTaskModeResponseSchema.parse(await replay.json()).turn).toEqual(turn);
        const changedSelectors =
          selector === 'supplied'
            ? [{}, { agentId: remaining.id }]
            : [{ agentId: expectedAgentId }];
        for (const changed of changedSelectors) {
          const conflict = await f.post(restarted, changed);
          expect(conflict.status, await conflict.clone().text()).toBe(409);
          expect(await conflict.json()).toMatchObject({ code: 'idempotency_key_conflict' });
        }
        expect(f.effects()).toEqual(beforeReplay);
        expect(f.prepare).toHaveBeenCalledTimes(preparationCount);
        expect(f.executor.launches).toBe(0);
      } finally {
        await f.cleanup();
      }
    }
  );

  it('replays the accepted Task without duplicating effects', async () => {
    // Inline T1 admission publishes the original attempt at acceptance, and the native
    // writer refuses a second attempt for the same admission, so the concurrent scheduler
    // attempt publication this regression test once interleaved can no longer exist. The
    // exactly-once refusal stays covered in execution-attempt-native; this test keeps the
    // replay idempotency property.
    const f = await fixture();
    try {
      const accepted = await f.post(f.app);
      expect(accepted.status, await accepted.clone().text()).toBe(202);
      const { turn } = StartTaskModeResponseSchema.parse(await accepted.json());
      await f.settlePreparation();
      const before = f.effects();
      expect(before.admissions).toEqual([
        expect.objectContaining({ status: 'admitted', turnId: turn.id }),
      ]);
      const replay = await f.post(f.app);
      expect(replay.status, await replay.clone().text()).toBe(202);
      expect(StartTaskModeResponseSchema.parse(await replay.json()).turn.id).toBe(turn.id);
      const laterReplay = await f.post(f.app);
      expect(laterReplay.status, await laterReplay.clone().text()).toBe(202);
      expect(StartTaskModeResponseSchema.parse(await laterReplay.json()).turn.id).toBe(turn.id);
      const after = f.effects();
      expect(after.turns).toEqual(before.turns);
      expect(after.receipts).toEqual(before.receipts);
      expect(after.attempts).toEqual(before.attempts);
      expect(f.executor.launches).toBe(0);
    } finally {
      await f.cleanup();
    }
  });
  it.each(['missing', 'blocked', 'disabled', 'unknown', 'degraded'] as const)(
    'refuses a %s exact Agent before effects without using the ready preferred Agent',
    async (readiness) => {
      const f = await fixture();
      try {
        const selected = {
          ...f.selected,
          readiness: { status: readiness === 'missing' ? ('ready' as const) : readiness },
        };
        const app = f.makeApp(
          f.store,
          readiness === 'missing' ? [f.preferred] : [f.preferred, selected]
        );
        const before = f.effects();
        const response = await f.post(app, { agentId: f.selected.id });
        expect(response.status, await response.clone().text()).toBe(409);
        expect(await response.json()).toMatchObject({ code: 'task_mode_not_delegated' });
        expect(f.effects()).toEqual(before);
        expect(f.prepare).not.toHaveBeenCalled();
        expect(f.executor.launches).toBe(0);
      } finally {
        await f.cleanup();
      }
    }
  );

  it('preserves the typed model refusal for an exactly selected Agent', async () => {
    const f = await fixture();
    try {
      const before = f.effects();
      const response = await f.post(f.app, {
        agentId: f.selected.id,
        modelId: 'other-model',
      });
      expect(response.status, await response.clone().text()).toBe(400);
      expect(await response.json()).toMatchObject({ code: 'model_not_supported_by_agent' });
      expect(
        f.store.listThreadTurns(
          'ws_00000000-0000-7000-8000-000000000001',
          'th_00000000-0000-7000-8000-000000000001'
        )
      ).toEqual(before.turns);
      expect(f.effects().admissions).toEqual(before.admissions);
      expect(f.prepare).not.toHaveBeenCalled();
      expect(f.executor.launches).toBe(0);
    } finally {
      await f.cleanup();
    }
  });

  it('admits an exact Agent with an unavailable preferred model when an allowed healthy model is requested', async () => {
    const f = await fixture();
    const healthyModelId = 'openai/gpt-5.2';
    try {
      const selected = {
        ...f.selected,
        models: {
          preferredLogicalModelId: 'unavailable-preferred-model',
          allowedLogicalModelIds: 'all' as const,
        },
      };
      const gateway = createTestGatewayConfig();
      const app = createAppWithWorkspaceAuthority({
        coreDb: f.coreDb,
        dataRoot: f.dataRoot,
        store: f.store,
        turnExecutor: f.executor,
        agentManifests: [f.preferred, selected],
        openKitConfig: { defaults: { defaultAgentId: f.preferred.id } },
        gatewayConfig: {
          ...gateway,
          logicalModels: [
            ...gateway.logicalModels,
            {
              ...gateway.logicalModels[0]!,
              id: selected.models.preferredLogicalModelId,
              routes: [
                {
                  id: 'unavailable-route',
                  providerProfileId: 'unavailable-provider',
                  providerModel: healthyModelId,
                },
              ],
            },
          ],
        },
        providerRegistry: new ProviderRegistry([
          {
            id: 'agent-openrouter',
            displayName: 'Healthy local Provider',
            kind: 'local',
            models: [healthyModelId],
          },
          {
            id: 'unavailable-provider',
            displayName: 'Missing-key Provider',
            kind: 'llm-gateway',
            vendor: 'openai',
            baseUrl: 'https://inference.example.invalid/v1',
            models: [healthyModelId],
            secretRef: 'vault://vault_00000000-0000-7256-b454-e714d6ce8135',
          },
        ]),
        providerCredentialResolver: () => null,
      });
      const response = await f.post(app, { agentId: selected.id, modelId: healthyModelId });
      expect(response.status, await response.clone().text()).toBe(202);
      const { turn } = StartTaskModeResponseSchema.parse(await response.json());
      expect(turn).toMatchObject({ agentId: selected.id, status: 'pending' });
      await f.settlePreparation();
      const effects = f.effects();
      expect(effects.turns).toHaveLength(1);
      expect(effects.receipts).toHaveLength(1);
      expect(effects.checkpoints).toHaveLength(1);
      expect(effects.admissions).toEqual([
        expect.objectContaining({
          turnId: turn.id,
          requestedAgentId: selected.id,
          modelId: healthyModelId,
        }),
      ]);
      expect(f.executor.launches).toBe(0);
    } finally {
      await f.cleanup();
    }
  });

  it('refuses an unavailable requested model before Knowledge even when the exact Agent preferred model is healthy', async () => {
    const f = await fixture();
    const healthyModelId = 'openai/gpt-5.2';
    const unavailableModelId = 'unavailable-requested-model';
    const knowledge = vi
      .spyOn(knowledgeOwners, 'createTaskKnowledgePreparation')
      .mockRejectedValue(
        new Error('Unexpected Knowledge preparation for an unavailable requested model.')
      );
    try {
      const selected = {
        ...f.selected,
        models: { preferredLogicalModelId: healthyModelId, allowedLogicalModelIds: 'all' as const },
      };
      const gateway = createTestGatewayConfig();
      const app = createAppWithWorkspaceAuthority({
        coreDb: f.coreDb,
        dataRoot: f.dataRoot,
        store: f.store,
        turnExecutor: f.executor,
        agentManifests: [f.preferred, selected],
        openKitConfig: { defaults: { defaultAgentId: f.preferred.id } },
        gatewayConfig: {
          ...gateway,
          logicalModels: [
            ...gateway.logicalModels,
            {
              ...gateway.logicalModels[0]!,
              id: unavailableModelId,
              routes: [
                {
                  id: 'unavailable-route',
                  providerProfileId: 'unavailable-provider',
                  providerModel: healthyModelId,
                },
              ],
            },
          ],
        },
        providerRegistry: new ProviderRegistry([
          {
            id: 'agent-openrouter',
            displayName: 'Healthy local Provider',
            kind: 'local',
            models: [healthyModelId],
          },
          {
            id: 'unavailable-provider',
            displayName: 'Missing-key Provider',
            kind: 'llm-gateway',
            vendor: 'openai',
            baseUrl: 'https://inference.example.invalid/v1',
            models: [healthyModelId],
            secretRef: 'vault://vault_00000000-0000-74f1-9f1c-de471b56860f',
          },
        ]),
        providerCredentialResolver: () => null,
      });
      const before = f.effects();
      const response = await f.post(app, { agentId: selected.id, modelId: unavailableModelId });
      expect(response.status, await response.clone().text()).toBe(409);
      expect(knowledge).not.toHaveBeenCalled();
      expect(await response.json()).toMatchObject({ code: 'task_mode_not_delegated' });
      expect(f.effects()).toEqual(before);
      expect(f.prepare).not.toHaveBeenCalled();
      expect(f.executor.launches).toBe(0);
    } finally {
      if (knowledgeOwners.createTaskKnowledgePreparation === knowledge) knowledge.mockRestore();
      await f.cleanup();
    }
  });

  it.each(['missing-control-binary', 'unsupported-resources'] as const)(
    'refuses exact Agent setup with %s before Knowledge or durable effects',
    async (ineligibility) => {
      const f = await fixture();
      // Knowledge is downstream of eligibility. Fail at its real entry if admission crosses it.
      const knowledge = vi
        .spyOn(knowledgeOwners, 'createTaskKnowledgePreparation')
        .mockRejectedValue(new Error('Unexpected Knowledge preparation for an ineligible Agent.'));
      try {
        const selected =
          ineligibility === 'missing-control-binary'
            ? {
                ...f.selected,
                runtime: {
                  ...f.selected.runtime,
                  binaries: f.selected.runtime.binaries.filter(
                    (binary) => binary.id !== 'openkit-worker-shim'
                  ),
                },
              }
            : { ...f.selected, resources: { 'unenforced-test-resource': { limit: 2 } } };
        const app = f.makeApp(f.store, [f.preferred, selected]);
        const before = f.effects();
        const response = await f.post(app, { agentId: f.selected.id });
        expect(response.status, await response.clone().text()).toBe(409);
        expect(knowledge).not.toHaveBeenCalled();
        expect(await response.json()).toMatchObject({ code: 'task_mode_not_delegated' });
        expect(f.effects()).toEqual(before);
        expect(f.prepare).not.toHaveBeenCalled();
        expect(f.executor.launches).toBe(0);
      } finally {
        if (knowledgeOwners.createTaskKnowledgePreparation === knowledge) knowledge.mockRestore();
        await f.cleanup();
      }
    }
  );
});

/** Holds duplicate sessionless promotions on either side of the first native clear snapshot. */
async function replaySessionlessTaskConcurrently(input: {
  store: FsStore;
  requestId: string;
  turnId: string;
  replay: () => Response | Promise<Response>;
}): Promise<Response[]> {
  const client = getControlStoreWorkerClient();
  const capability = client.workspaceCapability.bind(client);
  const firstPromotion = Promise.withResolvers<void>();
  const releasePromotion = Promise.withResolvers<void>();
  const secondReceipt = Promise.withResolvers<void>();
  const firstComparison = Promise.withResolvers<void>();
  const secondPromotion = Promise.withResolvers<void>();
  const firstResponse = Promise.withResolvers<void>();
  let promotions = 0;
  let comparisons = 0;
  let secondStarted = false;
  let first: Promise<Response> | undefined;
  let second: Promise<Response> | undefined;
  const writes = vi.spyOn(client, 'workspaceCapability').mockImplementation(async (db, command) => {
    if (command.kind === 'checkpoint' && command.input.turnId === input.turnId) {
      const mutation = command.input;
      if (mutation.kind === 'update' && mutation.stage === 'failed') {
        if (++promotions === 1) {
          firstPromotion.resolve();
          await releasePromotion.promise;
        } else if (promotions === 2) {
          await firstComparison.promise;
          try {
            const now = new Date(Date.parse(mutation.now) + 1000).toISOString();
            return await capability(db, { ...command, input: { ...mutation, now } });
          } finally {
            secondPromotion.resolve();
          }
        }
      }
      if (mutation.kind === 'clear-terminal') {
        if (++comparisons === 1) {
          firstComparison.resolve();
          if (promotions > 1) await secondPromotion.promise;
        } else if (promotions > 1) {
          // A stale compare must still see the retained row while handling its result.
          await firstResponse.promise;
        }
      }
    }
    return capability(db, command);
  });
  const readReceipt = input.store.getCommandRequest.bind(input.store);
  const receipts = vi.spyOn(input.store, 'getCommandRequest').mockImplementation((...args) => {
    const record = readReceipt(...args);
    if (
      secondStarted &&
      args[0] === 'task.start' &&
      args[1] === input.requestId &&
      record?.response.id === input.turnId
    )
      secondReceipt.resolve();
    return record;
  });
  try {
    first = Promise.resolve(input.replay()).finally(() => firstResponse.resolve());
    await Promise.race([firstPromotion.promise, first]);
    expect(promotions).toBe(1);
    secondStarted = true;
    second = Promise.resolve(input.replay());
    await Promise.race([secondReceipt.promise, second]);
    await setImmediate();
    releasePromotion.resolve();
    return await Promise.all([first, second]);
  } finally {
    releasePromotion.resolve();
    firstComparison.resolve();
    firstResponse.resolve();
    await Promise.allSettled([first, second]);
    receipts.mockRestore();
    writes.mockRestore();
  }
}

describe('route B queued Task receipts', () => {
  it.each(['direct', 'selected-conversation'] as const)(
    'acknowledges capacity waiting through %s and replays the original pending Turn after reload',
    async (entry) => {
      const dataRoot = mkdtempSync(join(tmpdir(), 'route-b-queued-receipt-'));
      const coreDb = openCoreDb(dataRoot);
      applyMigrations(coreDb);
      ensureLocalUser(coreDb);
      const store = await createDemoStore({ dataRoot });
      const executor = new HoldingTurnExecutor(coreDb);
      const setup = createTestAgentSetup();
      const makeApp = (ownerStore: FsStore) =>
        createAppWithWorkspaceAuthority({
          coreDb,
          dataRoot,
          store: ownerStore,
          turnExecutor: executor,
          agentManifests: [setup.manifest],
          openKitConfig: { defaults: { defaultAgentId: setup.manifest.id } },
        });
      const app = makeApp(store);
      recordWorkspaceOwnerMembership({
        coreDb,
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      });
      const command = entry === 'direct' ? 'task.start' : 'conversation.submit';
      const requestId = '0190f4c8-0000-7000-8000-000000000999';
      const scope = {
        actorId: 'usr_00000000-0000-7000-8000-000000000001',
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: 'th_00000000-0000-7000-8000-000000000001',
      };
      const post = (
        target: typeof app,
        identity = requestId,
        text = 'Implement a focused change and run its tests.'
      ) =>
        target.request(
          ...operationRequest(
            command,
            {
              workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
              threadId: 'th_00000000-0000-7000-8000-000000000001',
            },
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                requestId: identity,
                input: text,
                ...(entry === 'selected-conversation'
                  ? { targetRef: 'new-task-worker', artifactRefs: [] }
                  : {}),
              }),
            }
          )
        );
      const prepare = vi
        .spyOn(executor, 'prepareLaunchForTurn')
        .mockRejectedValue(new WorkerGovernanceCapacityUnavailableError());
      try {
        const response = await post(app);
        expect(response.status, await response.clone().text()).toBe(202);
        const accepted = await response.json();
        const turn = accepted.turn;
        expect(turn).toMatchObject({ status: 'pending' });
        expect(turn).not.toHaveProperty('launchId');
        expect(store.getTurnLineage(store.getTurnById(turn.id))?.launchId).toBeNull();
        const queued = listQueuedSchedulerAdmissionEntries(coreDb);
        expect(queued).toHaveLength(1);
        expect(queued[0]).toMatchObject({
          turnId: turn.id,
          threadId: turn.threadId,
          status: 'queued',
        });
        expect(store.getTurnById(turn.id)).toEqual(turn);
        expect(store.getCommandRequest(command, requestId, scope)).toMatchObject({
          response: { kind: 'turn', id: turn.id },
        });
        expect(executor.launches).toBe(0);
        const reloaded = await createDemoStore({ dataRoot });
        const replay = await post(makeApp(reloaded));
        expect(replay.status, await replay.clone().text()).toBe(202);
        expect((await replay.json()).turn.id).toBe(turn.id);
        expect(listQueuedSchedulerAdmissionEntries(coreDb)).toEqual(queued);
        const conflict = await post(makeApp(reloaded), requestId, 'Different immutable input.');
        expect(conflict.status).toBe(409);
        expect(await conflict.json()).toMatchObject({ code: 'idempotency_key_conflict' });
        expect(listQueuedSchedulerAdmissionEntries(coreDb)).toEqual(queued);
        const oversized = await post(makeApp(reloaded), requestId, 'x'.repeat(2001));
        expect(oversized.status, await oversized.clone().text()).toBe(409);
        expect(await oversized.json()).toMatchObject({ code: 'idempotency_key_conflict' });
        expect(listQueuedSchedulerAdmissionEntries(coreDb)).toEqual(queued);
        expect(reloaded.getCommandRequest(command, requestId, scope)).toMatchObject({
          response: { kind: 'turn', id: turn.id },
        });
        expect(executor.launches).toBe(0);
      } finally {
        prepare.mockRestore();
        await shutdownControlStoreWorkerClient();
        coreDb.sqlite.close();
        rmSync(dataRoot, { recursive: true, force: true });
      }
    }
  );

  it.each([
    { failPreparation: false, entry: 'direct' },
    { failPreparation: true, entry: 'direct', replayBeforeCollection: false },
    { failPreparation: true, entry: 'direct', replayBeforeCollection: true },
    { failPreparation: true, entry: 'direct', replayBeforeCollection: 'concurrent' },
    { failPreparation: true, entry: 'selected-conversation' },
    { failPreparation: true, entry: 'direct', proofGap: 'retained-operation' },
    { failPreparation: true, entry: 'direct', proofGap: 'input' },
    { failPreparation: true, entry: 'direct', proofGap: 'owner-missing' },
    { failPreparation: true, entry: 'direct', proofGap: 'owner-unreadable' },
    { failPreparation: true, entry: 'direct', proofGap: 'owner-effect' },
  ] as const)(
    'publishes the receipt while preparation is held through $entry and preserves the original Turn on later failure=$failPreparation replayBeforeCollection=$replayBeforeCollection proofGap=$proofGap',
    async ({ failPreparation, entry, ...scenario }) => {
      const dataRoot = mkdtempSync(join(tmpdir(), 'route-b-held-preparation-'));
      const coreDb = openCoreDb(dataRoot);
      applyMigrations(coreDb);
      ensureLocalUser(coreDb);
      const store = await createDemoStore({ dataRoot });
      const executor = new HoldingTurnExecutor(coreDb);
      const setup = createTestAgentSetup();
      const nanoHostStorage = await admitTestNativeEnvironmentForRoot(coreDb, setup.manifest);
      const nativePath = serverStoragePath(dataRoot, 'nanohost');
      const options = prepareTestAppOptions({
        dataRoot,
        store,
        turnExecutor: executor,
        agentManifests: [setup.manifest],
        openKitConfig: { defaults: { defaultAgentId: setup.manifest.id } },
      });
      let app = createAppWithLocalIdentity({ ...options, coreDb, nanoHostStorage });
      recordWorkspaceOwnerMembership({
        coreDb,
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      });
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const originalPrepare = executor.prepareLaunchForTurn.bind(executor);
      const prepare = vi
        .spyOn(executor, 'prepareLaunchForTurn')
        .mockImplementation(async (...args) => {
          entered.resolve();
          await release.promise;
          if (failPreparation)
            throw new Error('Controlled preparation failure before native submission.');
          return originalPrepare(...args);
        });
      const requestId = '0190f4c8-0000-7000-8000-000000000993';
      const concurrentReplay =
        'replayBeforeCollection' in scenario && scenario.replayBeforeCollection === 'concurrent';
      const taskObservation = concurrentReplay
        ? vi.spyOn(productTurnOwners, 'observeTurnAdmission')
        : undefined;
      let observed: Response | undefined;
      const pending = Promise.resolve(
        app.request(
          ...operationRequest(
            entry === 'direct' ? 'task.start' : 'conversation.submit',
            {
              workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
              threadId: 'th_00000000-0000-7000-8000-000000000001',
            },
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                requestId,
                input: 'Implement a focused change and run its tests.',
                ...(entry === 'selected-conversation'
                  ? { targetRef: 'new-task-worker', artifactRefs: [] }
                  : {}),
              }),
            }
          )
        )
      ).then((response) => {
        observed = response;
        return response;
      });
      try {
        await entered.promise;
        await setImmediate();
        expect(
          observed?.status,
          'Receipt must be delivered before test-owned preparation release.'
        ).toBe(202);
        const accepted = await observed!.json();
        const admittedId = accepted.turn.id;
        expect(
          store.getCommandRequest(
            entry === 'direct' ? 'task.start' : 'conversation.submit',
            requestId,
            {
              actorId: 'usr_00000000-0000-7000-8000-000000000001',
              workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
              threadId: 'th_00000000-0000-7000-8000-000000000001',
            }
          )
        ).toMatchObject({ response: { kind: 'turn', id: admittedId } });
        expect(executor.launches).toBe(0);
        release.resolve();
        if (failPreparation) {
          await vi.waitFor(() => expect(store.getTurnById(admittedId).status).toBe('failed'));
          expect(executor.launches).toBe(0);
          expect(
            listSchedulerAdmissionEntriesForWorkspace(coreDb, {
              workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
              statuses: ['queued', 'admitted', 'cancelled', 'denied'],
            }).map((row) => row.turnId)
          ).toEqual([admittedId]);
          await vi.waitFor(() => {
            const attempt = observeExecutionAttempts(coreDb).find((a) => a.turn_id === admittedId);
            const observed = attempt
              ? attemptRecords.requireSchedulerExecutionAttempt(coreDb, attempt.attempt_id)
              : undefined;
            expect({
              ...attempt,
              outcome_ref: observed?.outcomeRef,
              fence_ref: observed?.fenceRef,
            }).toMatchObject({
              phase: 'closed',
              disposition: 'not_accepted',
              launch_id: null,
              input_ref: null,
              binding_ref: null,
              operation_id: null,
              outcome_ref: null,
              fence_ref: null,
            });
          });
          const checkpointDb = openWorkspaceDb(dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
          try {
            if (entry === 'selected-conversation') {
              await vi.waitFor(() =>
                expect(
                  getWorkerCheckpoint(
                    checkpointDb,
                    'ws_00000000-0000-7000-8000-000000000001',
                    'th_00000000-0000-7000-8000-000000000001',
                    admittedId
                  )
                ).toBeNull()
              );
              expect(
                store.getCommandRequest('task.start', requestId, {
                  actorId: 'usr_00000000-0000-7000-8000-000000000001',
                  workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
                  threadId: 'th_00000000-0000-7000-8000-000000000001',
                })
              ).toBeNull();
              expect(store.getTurnById(admittedId)).toMatchObject({
                id: admittedId,
                status: 'failed',
              });
              expect(store.getTurnLineage(store.getTurnById(admittedId))?.launchId).toBeNull();
              return;
            }
            const checkpoint = getWorkerCheckpoint(
              checkpointDb,
              'ws_00000000-0000-7000-8000-000000000001',
              'th_00000000-0000-7000-8000-000000000001',
              admittedId
            )!;
            expect(checkpoint).toMatchObject({ stage: 'preparing', workerSessionId: null });
            expect(
              store
                .getTurnById(admittedId)
                .items.some((item) => item.id === deriveEntityId('it', ['task-user', admittedId]))
            ).toBe(false);
            /** Replays the original admitted command without another worker launch. */
            const replay = () =>
              app.request(
                ...operationRequest(
                  'task.start',
                  {
                    workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
                    threadId: 'th_00000000-0000-7000-8000-000000000001',
                  },
                  {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({
                      requestId,
                      input: 'Implement a focused change and run its tests.',
                    }),
                  }
                )
              );
            const attemptId = observeExecutionAttempts(coreDb).find(
              (a) => a.turn_id === admittedId
            )!.attempt_id;
            const proofGap = 'proofGap' in scenario ? scenario.proofGap : undefined;
            if (
              proofGap === 'owner-missing' ||
              proofGap === 'owner-unreadable' ||
              proofGap === 'owner-effect'
            ) {
              if (proofGap === 'owner-missing')
                await getControlStoreWorkerClient().closeServerOwner(dataRoot, 'nanohost');
              const movedPath = `${nativePath}.held`;
              const nativeFault = proofGap !== 'owner-effect';
              if (nativeFault) renameSync(nativePath, movedPath);
              const nativeWrite =
                proofGap === 'owner-effect'
                  ? new Database(nativePath, { fileMustExist: true })
                  : null;
              try {
                nativeWrite
                  ?.prepare(`INSERT INTO worker_control_sequence_fingerprints
                    (workspace_id, thread_id, turn_id, launch_id, package_snapshot_id,
                     request_id, operation, sequence, fingerprint, accepted_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
                  .run(
                    checkpoint.workspaceId,
                    checkpoint.threadId,
                    admittedId,
                    'launch_00000000-0000-7000-8000-000000000001',
                    'aep_00000000-0000-7000-8000-000000000001',
                    requestId,
                    'heartbeat',
                    1,
                    createHash('sha256').update('accepted heartbeat').digest('hex'),
                    new Date().toISOString()
                  );
                const attemptBefore = observeExecutionAttempts(coreDb);
                const turnBefore = store.getTurnById(admittedId);
                const eventsBefore = store.getTurnEvents(admittedId);
                const refused = await replay();
                const reason =
                  proofGap === 'owner-effect'
                    ? 'The sessionless Task has contradictory execution evidence.'
                    : 'The sessionless Task NanoHost evidence is unavailable.';
                expect(refused.status, await refused.clone().text()).toBe(409);
                expect(await refused.json()).toMatchObject({ code: 'recovery_required' });
                await expect(
                  classifyDirectTaskCheckpointAfterSchedulerRecovery({
                    coreDb,
                    store,
                    workspaceDb: checkpointDb,
                    checkpoint,
                  })
                ).rejects.toMatchObject({ code: 'recovery_required', message: reason });
                expect(
                  getWorkerCheckpoint(
                    checkpointDb,
                    checkpoint.workspaceId,
                    checkpoint.threadId,
                    admittedId
                  )
                ).toEqual(checkpoint);
                expect(observeExecutionAttempts(coreDb)).toEqual(attemptBefore);
                expect(store.getTurnById(admittedId)).toEqual(turnBefore);
                expect(store.getTurnEvents(admittedId)).toEqual(eventsBefore);
                expect(executor.launches).toBe(0);
              } finally {
                try {
                  nativeWrite
                    ?.prepare('DELETE FROM worker_control_sequence_fingerprints WHERE turn_id = ?')
                    .run(admittedId);
                } finally {
                  nativeWrite?.close();
                  if (nativeFault) renameSync(movedPath, nativePath);
                }
              }
              if (proofGap === 'owner-missing') {
                const reopened = await openAdmittedTestNanoHost(coreDb);
                app = createAppWithLocalIdentity({ ...options, coreDb, nanoHostStorage: reopened });
              }
              const recovered = await replay();
              expect(recovered.status, await recovered.clone().text()).toBe(202);
              expect(await recovered.json()).toMatchObject({
                state: 'failed',
                turn: { id: admittedId, status: 'failed' },
              });
              expect(executor.launches).toBe(0);
              expect(prepare).toHaveBeenCalledTimes(1);
              expect(observeExecutionAttempts(coreDb)).toHaveLength(1);
              return;
            }
            if (proofGap === 'retained-operation') {
              const original = coreDb.sqlite.prepare(
                'UPDATE scheduler_execution_attempts SET operation_id = ? WHERE attempt_id = ?'
              );
              original.run('retained-original-operation', attemptId);
              try {
                const before = await replay();
                expect(
                  before.status,
                  'The retained Core operation must prevent pre-effect replay.'
                ).toBe(409);
                expect(await before.json()).toMatchObject({ code: 'recovery_required' });
                expect(
                  getWorkerCheckpoint(
                    checkpointDb,
                    'ws_00000000-0000-7000-8000-000000000001',
                    'th_00000000-0000-7000-8000-000000000001',
                    admittedId
                  )
                ).toEqual(checkpoint);
                await expect(
                  classifyDirectTaskCheckpointAfterSchedulerRecovery({
                    coreDb,
                    store,
                    workspaceDb: checkpointDb,
                    checkpoint,
                  })
                ).rejects.toMatchObject({ code: 'recovery_required' });
                const after = await replay();
                expect(
                  after.status,
                  'Attempted collection must preserve contradictory proof.'
                ).toBe(409);
                expect(await after.json()).toMatchObject({ code: 'recovery_required' });
                expect(
                  getWorkerCheckpoint(
                    checkpointDb,
                    'ws_00000000-0000-7000-8000-000000000001',
                    'th_00000000-0000-7000-8000-000000000001',
                    admittedId
                  )
                ).toEqual(checkpoint);
              } finally {
                original.run(null, attemptId);
              }
              expect(executor.launches).toBe(0);
              expect(prepare).toHaveBeenCalledTimes(1);
              expect(observeExecutionAttempts(coreDb)).toHaveLength(1);
              return;
            }
            if (proofGap === 'input') {
              const { input_id: inputId } = coreDb.sqlite
                .prepare('SELECT input_id FROM scheduler_admission_entries WHERE turn_id = ?')
                .get(admittedId) as { input_id: string };
              const { input_bytes: originalInput } = checkpointDb.sqlite
                .prepare('SELECT input_bytes FROM workspace_work_inputs WHERE input_id = ?')
                .get(inputId) as { input_bytes: Buffer };
              const changed = JSON.parse(originalInput.toString('utf8'));
              changed.objective = 'Contradictory retained instruction';
              const changedInput = Buffer.from(JSON.stringify(changed));
              const updateOwnerInput = checkpointDb.sqlite.prepare(
                'UPDATE workspace_work_inputs SET input_bytes = ? WHERE input_id = ? AND turn_id = ?'
              );
              expect(updateOwnerInput.run(changedInput, inputId, admittedId).changes).toBe(1);
              const before = await replay();
              expect(
                before.status,
                'Retained checkpoint must reject changed admission input.'
              ).toBe(409);
              expect(await before.json()).toMatchObject({ code: 'recovery_required' });
              expect(
                getWorkerCheckpoint(
                  checkpointDb,
                  'ws_00000000-0000-7000-8000-000000000001',
                  'th_00000000-0000-7000-8000-000000000001',
                  admittedId
                )
              ).toEqual(checkpoint);
              expect(updateOwnerInput.run(originalInput, inputId, admittedId).changes).toBe(1);
              await expect(
                classifyDirectTaskCheckpointAfterSchedulerRecovery({
                  coreDb,
                  store,
                  workspaceDb: checkpointDb,
                  checkpoint,
                })
              ).resolves.toBe('complete');
              expect(
                getWorkerCheckpoint(
                  checkpointDb,
                  'ws_00000000-0000-7000-8000-000000000001',
                  'th_00000000-0000-7000-8000-000000000001',
                  admittedId
                )
              ).toBeNull();
              expect(updateOwnerInput.run(changedInput, inputId, admittedId).changes).toBe(1);
              const after = await replay();
              expect(
                after.status,
                'Collected checkpoint must still reject changed admission input.'
              ).toBe(409);
              expect(await after.json()).toMatchObject({ code: 'recovery_required' });
              expect(
                getWorkerCheckpoint(
                  checkpointDb,
                  'ws_00000000-0000-7000-8000-000000000001',
                  'th_00000000-0000-7000-8000-000000000001',
                  admittedId
                )
              ).toBeNull();
              expect(executor.launches).toBe(0);
              expect(prepare).toHaveBeenCalledTimes(1);
              expect(observeExecutionAttempts(coreDb)).toHaveLength(1);
              return;
            }
            for (const patch of [
              { disposition: 'unknown', operation_id: 'possible-native-effect' },
              { input_ref: 'unexpected-package' },
              { binding_ref: 'unexpected-binding' },
              { phase: 'closing' },
            ]) {
              const columns = Object.keys(patch);
              coreDb.sqlite
                .prepare(
                  `UPDATE scheduler_execution_attempts SET ${columns.map((column) => `${column} = ?`).join(', ')} WHERE attempt_id = ?`
                )
                .run(...Object.values(patch), attemptId);
              await expect(
                classifyDirectTaskCheckpointAfterSchedulerRecovery({
                  coreDb,
                  store,
                  workspaceDb: checkpointDb,
                  checkpoint,
                })
              ).rejects.toMatchObject({ code: 'recovery_required' });
              const rejected = await replay();
              expect(rejected.status).toBe(409);
              expect(await rejected.json()).toMatchObject({ code: 'recovery_required' });
              expect(
                getWorkerCheckpoint(
                  checkpointDb,
                  'ws_00000000-0000-7000-8000-000000000001',
                  'th_00000000-0000-7000-8000-000000000001',
                  admittedId
                )
              ).toEqual(checkpoint);
              coreDb.sqlite
                .prepare(
                  `UPDATE scheduler_execution_attempts SET phase = 'closed', disposition = 'not_accepted', operation_id = NULL, input_ref = NULL, binding_ref = NULL WHERE attempt_id = ?`
                )
                .run(attemptId);
            }
            const events = vi.spyOn(store, 'getTurnEvents').mockReturnValueOnce([]);
            await expect(
              classifyDirectTaskCheckpointAfterSchedulerRecovery({
                coreDb,
                store,
                workspaceDb: checkpointDb,
                checkpoint,
              })
            ).rejects.toMatchObject({ code: 'recovery_required' });
            events.mockRestore();
            await expect(
              classifyDirectTaskCheckpointAfterSchedulerRecovery({
                coreDb,
                store,
                workspaceDb: checkpointDb,
                checkpoint: { ...checkpoint, requestInputHash: 'contradictory-hash' },
              })
            ).rejects.toMatchObject({ code: 'recovery_required' });
            if (concurrentReplay) {
              const closeout = taskObservation?.mock.results.find(
                (result) => result.type === 'return'
              )?.value.closeout;
              expect(closeout).toBeDefined();
              await expect(closeout).rejects.toThrow();
              expect(store.getTurnLineage(store.getTurnById(admittedId))?.launchId).toBeNull();
              expect(checkpoint.stopReason).toBeNull();
              const responses = await replaySessionlessTaskConcurrently({
                store,
                requestId,
                turnId: admittedId,
                replay,
              });
              const bodies = await Promise.all(responses.map((response) => response.json()));
              expect(
                responses.map((response) => response.status),
                JSON.stringify(bodies)
              ).toEqual([202, 202]);
              for (const body of bodies)
                expect(body).toMatchObject({
                  state: 'failed',
                  turn: {
                    id: admittedId,
                    status: 'failed',
                    error: store.getTurnById(admittedId).error,
                  },
                });
            } else if ('replayBeforeCollection' in scenario && scenario.replayBeforeCollection) {
              const response = await replay();
              expect(response.status, await response.clone().text()).toBe(202);
              expect(await response.json()).toMatchObject({
                state: 'failed',
                turn: {
                  id: admittedId,
                  status: 'failed',
                  error: store.getTurnById(admittedId).error,
                },
              });
            } else {
              await expect(
                classifyDirectTaskCheckpointAfterSchedulerRecovery({
                  coreDb,
                  store: await createDemoStore({ dataRoot }),
                  workspaceDb: checkpointDb,
                  checkpoint,
                })
              ).resolves.toBe('complete');
            }
            expect(
              getWorkerCheckpoint(
                checkpointDb,
                'ws_00000000-0000-7000-8000-000000000001',
                'th_00000000-0000-7000-8000-000000000001',
                admittedId
              )
            ).toBeNull();
            expect(
              checkpointOwners.listExportableWorkerCheckpoints(
                checkpointDb,
                'ws_00000000-0000-7000-8000-000000000001'
              )
            ).toEqual([]);
            const response = await replay();
            expect(response.status, await response.clone().text()).toBe(202);
            expect(await response.json()).toMatchObject({
              state: 'failed',
              turn: {
                id: admittedId,
                status: 'failed',
                error: store.getTurnById(admittedId).error,
              },
            });
            expect(executor.launches).toBe(0);
            expect(prepare).toHaveBeenCalledTimes(1);
            expect(observeExecutionAttempts(coreDb)).toHaveLength(1);
            // Collected checkpoints do not weaken the retained failure and execution proof.
            const terminalEvents = vi.spyOn(store, 'getTurnEvents').mockReturnValue([]);
            const partial = await replay();
            expect(partial.status).toBe(409);
            expect(await partial.json()).toMatchObject({ code: 'recovery_required' });
            terminalEvents.mockRestore();
            coreDb.sqlite
              .prepare('UPDATE scheduler_execution_attempts SET input_ref = ? WHERE attempt_id = ?')
              .run('unexpected-package-after-collection', attemptId);
            const contradictory = await replay();
            expect(contradictory.status).toBe(409);
            expect(await contradictory.json()).toMatchObject({ code: 'recovery_required' });
            coreDb.sqlite
              .prepare(
                'UPDATE scheduler_execution_attempts SET input_ref = NULL WHERE attempt_id = ?'
              )
              .run(attemptId);
            expect(
              getWorkerCheckpoint(
                checkpointDb,
                'ws_00000000-0000-7000-8000-000000000001',
                'th_00000000-0000-7000-8000-000000000001',
                admittedId
              )
            ).toBeNull();
            expect(executor.launches).toBe(0);
            expect(prepare).toHaveBeenCalledTimes(1);
          } finally {
            checkpointDb.sqlite.close();
          }
        } else {
          await executor.launched.promise;
          expect(executor.launches).toBe(1);
          expect(store.getTurnById(admittedId).id).toBe(admittedId);
        }
      } finally {
        release.resolve();
        executor.completion.resolve();
        await pending;
        if (executor.launches) await executor.finished.promise;
        await setImmediate();
        taskObservation?.mockRestore();
        prepare.mockRestore();
        await shutdownControlStoreWorkerClient();
        coreDb.sqlite.close();
        rmSync(dataRoot, { recursive: true, force: true });
      }
    }
  );
});

// Restore shared callables before native drain; a timed-out body can still finish later.
afterEach(async () => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  await shutdownControlStoreWorkerClient();
});
