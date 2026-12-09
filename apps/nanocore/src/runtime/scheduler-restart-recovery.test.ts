import { createHash, randomUUID } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect, isDeepStrictEqual } from 'node:util';
import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import {
  type ActorRef,
  readRetainedV1,
  workspaceIdForOwner,
  writeRetainedV1,
} from '@openkit/protocol';
import { workerSessionInputPaths } from '@openkit/worker-protocol';
import Database from 'better-sqlite3';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { observeAppUpdatePreflight } from '../app-update/preflight.js';
import { createOpenKitAccessTokenRecord } from '../auth/access-token-store.js';
import { createBetterAuth } from '../auth/better-auth.js';
import {
  type BootNanoHostCleanupOwners,
  bindBootNanoHostAttemptRecovery,
  cleanupNanoHostPreparation,
} from '../bootstrap/nanohost-recovery.js';
import { finishCapabilityCall, startCapabilityCall } from '../capability/usage-ledger.js';
import {
  createInMemoryRuntimeConfigSnapshot,
  createRuntimeConfigManager,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import { listStoredWorkspaceEvidenceBundles } from '../evidence-bundles.js';
import { SimulatedTurnExecutor } from '../lib/simulator.js';
import { commandRequestExpiresAt, commandRequestKey, FsStore } from '../lib/store.js';
import type { PiAiGatewayClient } from '../llm/pi-ai-client.js';
import { ProviderRegistry } from '../providers/registry.js';
import {
  type CoreSchedulerQueueEntry,
  createSchedulerAdmissionEntry,
  listQueuedSchedulerAdmissionEntries,
  requireSchedulerAdmissionEntry,
  requireSchedulerExecutionAttemptAdmissionContext,
} from '../scheduler-records.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import {
  readAppliedNanoHostPhysicalEpochFence,
  readCommandRequestRecordsFromSqlite,
  vaultEpochMayAuthorizeWriter,
} from '../storage/command-request-records.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from '../storage/control-store-worker-client.js';
import * as dbOwner from '../storage/db.js';
import { openCoreDb, openWorkspaceDb, serverStoragePath } from '../storage/db.js';
import { readDataRootLayoutMarker, workspaceDbPath } from '../storage/fs-layout.js';
import { publishImmutableProductJson } from '../storage/immutable-content.js';
import { applyMigrations, applyScopedMigrations } from '../storage/migrate.js';
import {
  prepareNanoHostCleanupOccurrence,
  readNanoHostCleanupOnly,
  readNanoHostPhysicalCleanupReceipt,
  readNanoHostRecoveryLease,
} from '../storage/nanohost-recovery-native.js';
import { readRetainedNanoHostSubmission } from '../storage/nanohost-submitted-lease.js';
import { StoredEventPayloadV1Schema } from '../storage/retained-work-events-v1.js';
import { StoredItemV1Schema } from '../storage/retained-work-items-v1.js';
import { readBlockers } from '../storage/workspace-backup.js';
import { nativeProductScope } from '../storage/workspace-file-records.js';
import { verifyAndMigrateExistingScopedDatabases } from '../storage/workspace-storage-migration.js';
import {
  bumpAdmittedTestStorageRevision,
  currentAdmittedTestNanoHostOwner,
  mutateAdmittedTestNanoHost,
  openAdmittedTestNanoHost,
  readAdmittedTestNanoHost,
  seedAdmittedTestNanoHost,
  testNanoHostRecoveryJoins,
} from '../test-support/admitted-nanohost.js';
import {
  createTestAgentSetup,
  createTestGatewayConfig,
} from '../test-support/agent-environment.js';
import { createAppWithLocalIdentity as createApp } from '../test-support/app.js';
import {
  bootTestNanoHost,
  keepTestDirectNanoHostRecovery,
  testBootNanoHostRecovery,
} from '../test-support/boot-nanohost-recovery.js';
import { confirmContextDefaultsForApp } from '../test-support/context-defaults.js';
import {
  createDemoStore,
  createDemoWorkspaceForUser,
  DEMO_WORKSPACE_ID,
  retainSharedAssistantTurn,
  seedDemoWorkspace,
  seedRetainedPersonalWorkspace,
} from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { recordTestExecutionAttempt } from '../test-support/execution-attempt.js';
import {
  ensureLocalUser,
  FIXTURE_LOCAL_USER_ID as LOCAL_USER_ID,
} from '../test-support/local-user.js';
import { traceMainIo } from '../test-support/main-io-trace.js';
import {
  postTestNativeWorkerHeartbeat,
  readTestNativeAttemptEvidence,
  removeTestNativeWorkerAnchor,
  retainPreparedTestNanoHostSubmission,
  seedTestNanoHostCompletedWorkspaceHandoff,
  seedTestNanoHostHeartbeat,
  seedTestNanoHostWorkerLaunch,
  submitTestNanoHostWorkerLease,
} from '../test-support/nanohost-worker-lease.js';
import {
  admitTestNativeEnvironmentForRoot,
  recordTestNativeRuntimeTarget,
  transitionTestNativeRuntimeTarget,
} from '../test-support/native-environment.js';
import { createS5LiveCoreFixture } from '../test-support/native-task-admission.js';
import { notebookImportFixture } from '../test-support/notebook-import.js';
import { operationRequest } from '../test-support/operation-request.js';
import { asPiAiGatewayClientDouble } from '../test-support/pi-ai-gateway-client-double.js';
import { resolveAgentEnvironmentPackage } from '../test-support/prepared-agent-environment.js';
import { TEST_WORKER_RELEASE_IDENTITY } from '../test-support/release-identity.js';
import { workspaceMembershipDecisionFixture } from '../test-support/resource-policy.js';
import { readRetainedBodyBytes } from '../test-support/retained-body-observation.js';
import {
  createTestQueueEntry,
  schedulerFixtureInput,
} from '../test-support/scheduler-admissions.js';
import { createTestServerWorkStore } from '../test-support/server-work-store.js';
import {
  postStockNanoHost,
  stockCreateReceipt,
  stockExactStopProof,
  TEST_CREATE_RECEIPT_STORE_ID,
  TEST_NANOHOST_PHYSICAL_EPOCH,
  withStockNanoHostStopPeer,
} from '../test-support/stock-nanohost-peer.js';
import {
  createTestStore,
  disposeTestStore,
  openTestNativeWorkspace,
  shutdownTestStoreWorker,
} from '../test-support/store.js';
import { reconcileWorkerMcpItems } from '../worker-mcp-routes.js';
import { recordWorkspaceOwnerMembership } from '../workspace-membership.js';
import { acceptWorkspaceInvitation, createWorkspaceInvitation } from '../workspace-sharing.js';
import {
  listExportableAgentEnvironmentPackageSnapshots,
  recordAgentEnvironmentPackageSnapshot,
  requireAgentEnvironmentPackageSnapshot,
} from './aep-snapshot-ledger.js';
import { recordCoreHarnessConsumption } from './core-journal-records.js';
import * as attempts from './execution-attempt-records.js';
import * as m4FenceOwner from './execution-attempts.js';
import { kernelSchedulerScopeIsHeld } from './execution-journal.js';
import type { ExecutionJournalIntent } from './execution-step-journal.js';
import { commandInputHash, type IdempotentCommandReceipt } from './idempotent-command.js';
import {
  adoptNanoHostAttemptReconnect,
  isNanoHostAttemptReconnectEligible,
  requireNanoHostExecutionAttempt,
} from './nanohost-attempt-records.js';
import {
  classifyNanoHostAttemptsAfterRestart,
  hasNanoHostAttemptPreEffectProof,
  type RunNanoHostAttemptRecoveryInput,
  runNanoHostAttemptRecoveryMaintenance,
} from './nanohost-attempt-recovery.js';
import { readOriginalNanoHostEffectCensus } from './nanohost-create-journal.js';
import {
  createNanoHostEffectRequest,
  createNanoHostInitialImageRequest,
  nanoHostBackendSessionId,
  nanoHostIncarnationIdFromBackendSessionId,
  nanoHostSandboxId,
} from './nanohost-effect-identity.js';
import {
  deriveNanoHostAgentSessionCompatibilityKey,
  openNanoHostAgentSessionBinding,
} from './nanohost-harness.js';
import { getNanoHostRuntimeTarget } from './nanohost-runtime-target-records.js';
import type {
  NanoHostSessionDispatch,
  NanoHostSessionEffectRequest,
} from './nanohost-session-dispatch.js';
import {
  raiseRecordedPendingRequest,
  recoverPendingRequestsAtBoot,
} from './pending-request-flow.js';
import {
  listThreadPendingRequests,
  readPendingRequest,
  renderPendingOutcomeItems,
} from './pending-requests.js';
import { listWorkspaceRuntimeEvidence } from './runtime-evidence.js';
import { subscribeSchedulerCapacityWake } from './scheduler-capacity-wake.js';
import { runSchedulerDispatchLoop } from './scheduler-dispatch-loop.js';
import { startSchedulerDispatchRetryService } from './scheduler-dispatch-service.js';
import {
  runSchedulerRecoveryMaintenance,
  runSchedulerRestartRecovery,
} from './scheduler-restart-recovery.js';
import { createConfiguredWorkerLifecycleRuntime } from './turn-executor-factory.js';
import type { TurnExecutor } from './types.js';
import { projectWorkerBackendCleanup } from './worker-backend-cleanup-projection.js';
import {
  getWorkerBackendSessionByPackage,
  readNanoHostWorkerRouteBinding,
} from './worker-backend-session-records.js';
import {
  getWorkerBackendSession,
  listWorkerBackendSessions,
  markWorkerBackendWorkspaceHandoffComplete,
  recordWorkerBackendSessionMaterializing,
  type WorkerBackendSessionState,
  workerBackendImageIdentity,
} from './worker-backend-sessions.js';
import { getWorkerCheckpoint, upsertWorkerCheckpoint } from './worker-checkpoints.js';
import { WorkerControlGateway, type WorkerControlLineage } from './worker-control-gateway.js';
import { writeWorkerControlAcceptedRecord } from './worker-control-records.js';
import { createWorkerEnvironmentRuntimeEffects } from './worker-environment-runtime-effects.js';
import type { WorkerGovernanceBackend } from './worker-governance-backend.js';
import {
  agentSessionCompatibilityKeyFromPackage,
  beginWorkerTurnJournalStep,
  endWorkerTurnJournalStep,
  prepareWorkerTurnJournalIntents,
  WorkerGovernanceTurnExecutor,
} from './worker-governance-turn-executor.js';
import { resolveInterruptedWorkerRetryDecision } from './worker-recovery.js';
import {
  type AdmittedWorkerStorageAttachment,
  activateWorkerStorageAttachment,
  createAndReserveWorkerStorageAttachment,
  getWorkerStorageBinding,
} from './worker-storage-bindings.js';
import * as workerTurnFailure from './worker-turn-failure.js';
import {
  terminalizeGovernedWorkerTurn,
  workerTurnTerminalPublication,
} from './worker-turn-failure.js';
import {
  buildWorkspaceInputSnapshots,
  buildWorkspaceMaterializationRecords,
} from './workspace-materializer.js';
import {
  listWorkspaceReconciliationRecords,
  resolveWorkspaceReconciliationRecord,
} from './workspace-reconciliation-records.js';
import {
  preserveRawWorkspaceCapture,
  readRawWorkspaceCapture,
} from './workspace-snapshot-chain.js';
import {
  listBackendWorkspaceHandles,
  listWorkspaceMaterializationRecords,
  recordWorkspaceInputSnapshots,
  recordWorkspaceMaterializationRecords,
} from './workspace-sync-records.js';

const fixtureDatabases: ReturnType<typeof openCoreDb>[] = [];
let failedStartBaseRoot: string | undefined;
vi.mock('better-sqlite3', async (load) => {
  const actual = await load<{ default: typeof Database }>();
  const { traceMainDatabase } = await import('../test-support/main-io-trace.js');
  return { ...actual, default: traceMainDatabase(actual.default) };
});

/** Measures the product recovery path without including fixture state assertions. */
async function traceCoverMainIo<T>(phase: string, run: () => Promise<T>): Promise<T> {
  const { counts, value } = await traceMainIo(run);
  process.stdout.write(`S5-V4-L2-F8-MAIN-IO ${JSON.stringify({ [phase]: counts })}\n`);
  return value;
}

afterEach(async () => {
  await shutdownTestStoreWorker();
  for (const coreDb of fixtureDatabases.splice(0)) {
    if (coreDb.sqlite.open) coreDb.sqlite.close();
    rmSync(coreDb.dataRoot, { recursive: true, force: true });
  }
});

/** Prepares the identical Demo Store base that every failed-start fixture copies. */
beforeAll(async () => {
  const base = openCoreDb(mkdtempSync(join(tmpdir(), 'openkit-scheduler-restart-base-')));
  failedStartBaseRoot = base.dataRoot;
  try {
    applyMigrations(base);
    ensureLocalUser(base);
    await createDemoStore({ dataRoot: base.dataRoot });
    recordWorkspaceOwnerMembership({
      coreDb: base,
      ownerUserId: LOCAL_USER_ID,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
  } finally {
    base.sqlite.close();
    await shutdownControlStoreWorkerClient();
  }
});

afterAll(() => {
  if (failedStartBaseRoot) rmSync(failedStartBaseRoot, { recursive: true, force: true });
});

/** Publishes native Demo storage before membership; explicit import fixtures retain their own publication. */
async function createMigratedCoreDb(registerDemoMembership = true) {
  const coreDb = openCoreDb(mkdtempSync(join(tmpdir(), 'openkit-scheduler-restart-')));
  fixtureDatabases.push(coreDb);
  applyMigrations(coreDb);
  ensureLocalUser(coreDb);
  if (registerDemoMembership) {
    await createDemoStore({ dataRoot: coreDb.dataRoot });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: LOCAL_USER_ID,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
  }
  return coreDb;
}

/** Copies the prepared Demo Store bytes so every fixture starts from one identical base. */
function createFailedStartBase() {
  if (!failedStartBaseRoot) throw new Error('Failed-start base template is not prepared.');
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-scheduler-restart-'));
  cpSync(failedStartBaseRoot, dataRoot, { recursive: true });
  const coreDb = openCoreDb(dataRoot);
  fixtureDatabases.push(coreDb);
  return coreDb;
}

/** Maps a fixture alias to the same schema-valid request identity at every correlation point. */
function fixtureRequestId(alias: string): string {
  return testEntityId('tu', `scheduler-request:${alias}`).slice(3);
}

/** Prepares original command facts for the supplied or default Thread before native admission. */
function prepareTestReceipt(
  suffix: string,
  createdAt: string,
  threadId = testEntityId('th', `th_${suffix}`)
): IdempotentCommandReceipt {
  const requestId = fixtureRequestId(`request_${suffix}`);
  const scope = {
    actorId: LOCAL_USER_ID,
    workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    threadId,
  };
  return {
    key: commandRequestKey('turn.start', requestId, scope),
    command: 'turn.start',
    requestId,
    inputHash: commandInputHash({ queueEntryId: `queue_${suffix}` }),
    scope,
    responseKind: 'turn',
    createdAt,
    expiresAt: commandRequestExpiresAt(createdAt),
  };
}

/** Persists the failed-start crash boundary, optionally with an outcome awaiting delivery. */
async function createFailedStartFixture(
  suffix: string,
  outcome = false,
  anchored = true,
  finalized = true,
  workspaceInputIds: readonly string[] = [],
  // A submitted failed start launched before its cleanup (production order); 'unlaunched' holds the
  // original grant but failed before launch, straight to cleanup.
  anchorSubmission: 'launched' | 'unlaunched' | 'retired-core-operation' = 'launched',
  // Keeps the prepared attempt open (production state before any failed start) for fixtures that continue it.
  leaveAttemptOpen = false,
  precedingBusyHistory = false
) {
  const coreDb = createFailedStartBase();
  await openAdmittedTestNanoHost(coreDb);
  const dataRoot = coreDb.dataRoot;
  const store = new FsStore({ dataRoot });
  const threadId = testEntityId('th', `th_${suffix}`);
  const turnId = testEntityId('tu', `turn_${suffix}`);
  const agentSessionId = testEntityId('as', `as_${suffix}`);
  const packageSnapshotId = `aepsnap_${testEntityId('tu', `turn_${suffix}`)}_${testEntityId('as', `as_${suffix}`)}`;
  await store.createThread(
    'ws_00000000-0000-7000-8000-000000000001',
    'Recover failed start',
    threadId
  );
  const workspaceDb = openWorkspaceDb(dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
  applyScopedMigrations(workspaceDb);
  if (outcome) {
    const raising = await store.createTurn(
      'ws_00000000-0000-7000-8000-000000000001',
      threadId,
      'Ask for input',
      { kind: 'user', id: LOCAL_USER_ID },
      null,
      { agentId: 'agent_codex_host', executorKind: 'worker', startedAt: '2026-07-05T00:00:00.000Z' }
    );
    const questions = [
      {
        id: 'path',
        header: 'Path',
        question: 'Which path?',
        options: null,
        isOther: true,
        isSecret: false,
      },
    ];
    const requestItem = await store.createItem({
      id: testEntityId('it', `it_request_${suffix}`),
      owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
      threadId,
      turnId: raising.id,
      type: 'user-input-request',
      responsibleUserId: LOCAL_USER_ID,
      status: 'completed',
      userInputRequestId: `input_${suffix}`,
      prompt: 'Which path?',
      questions,
      createdAt: raising.startedAt!,
      completedAt: raising.startedAt!,
    });
    await raiseRecordedPendingRequest(
      store,
      workspaceDb.sqlite,
      {
        requestId: `input_${suffix}`,
        requestItemId: testEntityId('it', `it_request_${suffix}`),
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId,
        raisingTurnId: raising.id,
        kind: 'user-input',
        requesterKind: 'worker',
        agentId: 'agent_codex_host',
        responsibleUserId: LOCAL_USER_ID,
        questions,
        questionDigest: `digest_${suffix}`,
        now: '2026-07-05T00:00:00.000Z',
      },
      requestItem
    );
    await store.updateTurn(raising.id, {
      status: 'completed',
      completedAt: '2026-07-05T00:00:00.000Z',
    });
    await store.applyPendingRequestCommand(workspaceDb.workspaceId, {
      action: 'answer',
      workspaceId: workspaceDb.workspaceId,
      threadId,
      requestId: `input_${suffix}`,
      actor: { kind: 'user', id: LOCAL_USER_ID },
      answers: { path: ['src'] },
      now: '2026-07-05T00:00:00.000Z',
    });
  }
  if (finalized || anchored) {
    await store.createAgentSession({
      id: agentSessionId,
      agentId: 'agent_codex_host',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      threadId,
      status: 'busy',
      message: null,
      ...(finalized || anchored ? { environmentPackageSnapshotId: packageSnapshotId } : {}),
      createdAt: '2026-07-05T00:00:01.000Z',
      updatedAt: '2026-07-05T00:00:01.000Z',
    });
  }
  const turn = await store.createTurn(
    'ws_00000000-0000-7000-8000-000000000001',
    threadId,
    `Run ${suffix}`,
    { kind: 'user', id: LOCAL_USER_ID },
    null,
    {
      turnId,
      startedAt: '2026-07-05T00:00:01.000Z',
      agentId: 'agent_codex_host',
      status: 'pending',
      executorKind: 'worker',
      commandReceipt: prepareTestReceipt(suffix, new Date().toISOString()),
    }
  );
  if (outcome) {
    const now = '2026-07-05T00:00:01.000Z';
    const sources = listThreadPendingRequests(
      workspaceDb.sqlite,
      workspaceDb.workspaceId,
      threadId
    );
    const frozen = sources.map((record) => ({
      ...record,
      delivery: 'frozen' as const,
      deliveryTurnId: turnId,
      deliveryCause: 'outcome' as const,
      publicationTurnId: turnId,
      updatedAt: now,
    }));
    await store.applyPendingRequestCommand(
      workspaceDb.workspaceId,
      {
        action: 'freeze',
        workspaceId: workspaceDb.workspaceId,
        threadId,
        turnId,
        executor: 'worker',
        agentId: 'agent_codex_host',
        cause: 'outcome',
        now,
        expected: sources.map((record) => ({
          requestId: record.requestId,
          sourceHash: commandInputHash(record),
        })),
        expectedSelection: sources.map((record) => record.requestId),
        expectedThreadCensus: sources.map((record) => record.requestId),
      },
      { items: renderPendingOutcomeItems(frozen, turnId, now) }
    );
  }
  await store.updateTurn(turnId, { status: 'running' });
  dispatchLease(
    coreDb,
    suffix,
    { kind: 'user', id: LOCAL_USER_ID },
    false,
    finalized || anchored,
    undefined,
    undefined,
    undefined,
    undefined,
    precedingBusyHistory
  );
  if (finalized || anchored) {
    const environmentPackage = await recordTestAgentEnvironmentPackage(workspaceDb, {
      suffix,
      workspaceInputIds,
    });
    const attempt = attempts.requireSchedulerExecutionAttempt(
      coreDb,
      testEntityId('attempt', `lease_${suffix}`)
    );
    const journalIntents = prepareWorkerTurnJournalIntents(
      workspaceDb,
      environmentPackage,
      attempt,
      null
    );
    await store.updateTurn(turnId, { agentSessionId }, { journalIntents });
  }
  // Before binding, a refused planned Session has no product Session or native execution to invent.
  if (anchored) {
    await recordBackendSession(
      coreDb,
      suffix,
      'cleaned',
      undefined,
      anchorSubmission === 'launched' ? true : anchorSubmission
    );
    const anchor = readAdmittedTestNanoHost(coreDb, (sqlite) =>
      getWorkerBackendSession({ sqlite }, testEntityId('attempt', `lease_${suffix}`))
    )!;
    const environmentPackage = requireAgentEnvironmentPackageSnapshot(
      workspaceDb,
      'ws_00000000-0000-7000-8000-000000000001',
      packageSnapshotId
    ).snapshot;
    const projection = await projectWorkerBackendCleanup(workspaceDb, {
      agentSessionId,
      backendType: 'openshell',
      backendVersion: anchor.backendVersion,
      backendSessionId: anchor.backendSessionId,
      completedAt: anchor.physicalCleanedAt!,
      environmentPackage,
      outcome: 'succeeded',
      packageSnapshotId,
      placement: 'local',
      threadId,
      turnId,
      workerImage: workerBackendImageIdentity(anchor.backendLineage),
      workspaceHandoffState: anchor.workspaceHandoffState,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    expect(projection.workspaceHandoffComplete).toBe(true);
    // A launched anchor completed its Native handoff before launch (production order); only an
    // unlaunched anchor still carries the pending marker.
    if (anchor.workspaceHandoffState === 'pending')
      await markWorkerBackendWorkspaceHandoffComplete(coreDb, {
        attemptId: anchor.attemptId,
        now: () => anchor.physicalCleanedAt!,
      });
  }
  if (leaveAttemptOpen) {
    // The caller continues the open attempt.
  } else if (anchored) {
    const closing = attempts.markSchedulerExecutionAttemptClosing(coreDb, {
      attemptId: testEntityId('attempt', `lease_${suffix}`),
      cause: 'turn-start-failed',
      now: () => '2026-07-05T00:00:08.000Z',
    });
    // The controlled cleanup leaves no surviving worker, output, collection or integration stream. The exact original operation remains unknown: this fence proves release, not absence of prior effects. Startup failure handoff is decided; its product publication may remain partial.
    const proof = {
      terminalHandoff: true,
      output: true,
      evidence: true,
      outsideWorkspaceCollection: true,
      integrationDrain: true,
      routesRevoked: true,
    } as const;
    const correlation = attempts.schedulerExecutionCorrelation(closing);
    const release = await new SimulatedTurnExecutor({ coreDb }).release({ ...correlation, proof });
    attempts.closeSchedulerExecutionAttemptWithFence(coreDb, {
      correlation,
      proof,
      fenceRef: release.fenceRef!,
      now: () => '2026-07-05T00:00:08.000Z',
    });
  } else
    attempts.closeSchedulerExecutionAttemptWithoutEffects(coreDb, {
      attemptId: testEntityId('attempt', `lease_${suffix}`),
      noOutstandingEffects: true,
      cause: 'turn-start-failed',
      now: () => '2026-07-05T00:00:08.000Z',
    });
  workspaceDb.sqlite.close();
  coreDb.sqlite.close();
  const restartedCore = openCoreDb(dataRoot);
  const restartedStore = new FsStore({ dataRoot });
  const workerDelivery = { startTurn: vi.fn(async () => {}) };
  const pending = {
    coreDb: restartedCore,
    agentAuthority: () => true,
    workerDelivery,
    openWorkspace: (workspaceId: string) => {
      const db = openWorkspaceDb(dataRoot, workspaceId);
      applyScopedMigrations(db);
      return db;
    },
  };
  restartedStore.startPendingRequestDelivery(pending);
  if (finalized) await recoverPendingRequestsAtBoot(restartedStore, pending);
  const input = {
    store: restartedStore,
    now: () => '2026-10-03T00:00:00.000Z',
    executionBackend: new SimulatedTurnExecutor({ coreDb: restartedCore }),
    // Admitted product-boundary double for recovery selection/publication, not index.ts composition.
    // The scenario supplies a failed-start outcome independent of anchor shape; the real Turn
    // lifecycle owner performs all product writes and pending-request hooks. This double neither
    // selects eligible attempts nor proves bootstrap's diagnostic mapping or physical fencing.
    projectRecoveredTurn: vi.fn(async function (
      this: import('./scheduler-restart-recovery.js').RunSchedulerRestartRecoveryInput,
      subject: import('./scheduler-restart-recovery.js').PreAnchorRecoveryContext
    ) {
      const admission = requireSchedulerExecutionAttemptAdmissionContext(
        restartedCore,
        subject.attemptId
      );
      const currentTurn = this.store!.getTurnById(subject.turnId);
      const db = openWorkspaceDb(dataRoot, subject.workspaceId);
      let deliveryUnknown: boolean;
      try {
        const deliveries = db.sqlite
          .prepare('SELECT delivery FROM pending_requests WHERE delivery_turn_id = ?')
          .all(subject.turnId) as Array<{ delivery: string }>;
        deliveryUnknown = deliveries.some((record) => record.delivery === 'delivery-unknown');
      } finally {
        db.sqlite.close();
      }
      const diagnostic =
        currentTurn.error ??
        (deliveryUnknown
          ? { code: 'delivery_unknown', message: 'Outcome delivery could not be proved.' }
          : {
              code: 'worker_governance_turn_failed',
              message: 'The worker attempt failed to start.',
            });
      const result = await terminalizeGovernedWorkerTurn({
        agentSessionId: subject.agentSessionId,
        completedAt: this.now?.() ?? new Date().toISOString(),
        errorCode: diagnostic.code,
        message: diagnostic.message,
        outcome: 'failed',
        requestId: admission.requestId,
        store: this.store!,
        turnId: subject.turnId,
      });
      if (
        result.status !== 'completed' &&
        result.status !== 'failed' &&
        result.status !== 'interrupted' &&
        result.status !== 'cancelled' &&
        result.status !== 'missing'
      )
        throw new Error(`Recovery did not terminalize Turn: ${result.status}`);
      return { status: result.status };
    }),
  };
  return {
    coreDb: restartedCore,
    store: restartedStore,
    attemptId: testEntityId('attempt', `lease_${suffix}`),
    requestId: fixtureRequestId(`request_${suffix}`),
    dataRoot,
    threadId,
    turnId,
    agentSessionId,
    input,
    pending,
    workerDelivery,
    turn,
  };
}

/** Observes the Core attempt phase without projecting the retired grant or physical accounting. */
function observeExecutionAttempts(
  coreDb: ReturnType<typeof openCoreDb>
): Record<string, unknown>[] {
  const present = coreDb.sqlite
    .prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='scheduler_execution_attempts'"
    )
    .get();
  return present
    ? (coreDb.sqlite
        .prepare('SELECT * FROM scheduler_execution_attempts ORDER BY rowid')
        .all() as Record<string, unknown>[])
    : [];
}

/** Existing failed-start fixture used to measure and challenge the retained recovery proof. */
type FailedStartFixture = Awaited<ReturnType<typeof createFailedStartFixture>>;

/** Counts owner statements, including calls through cached prepared statements. */
function countRecoverySqlExecutions(coreDb: ReturnType<typeof openCoreDb>) {
  const statement = coreDb.sqlite.prepare('SELECT 1');
  const prototype = Object.getPrototypeOf(statement) as Database.Statement;
  const counts = { executions: 0, reads: 0 };
  const nativePath = serverStoragePath(coreDb.dataRoot, 'nanohost');
  const restore: Array<() => void> = [];
  for (const method of ['get', 'all', 'iterate', 'run'] as const) {
    const descriptor = Object.getOwnPropertyDescriptor(prototype, method)!;
    const original = prototype[method];
    Object.defineProperty(prototype, method, {
      ...descriptor,
      value: function (this: Database.Statement, ...parameters: unknown[]) {
        if (this.database === coreDb.sqlite || this.database.name === nativePath) {
          counts.executions++;
          if (/^\s*(SELECT|WITH|EXPLAIN)\b/i.test(this.source)) counts.reads++;
        }
        return Reflect.apply(original, this, parameters);
      },
    });
    restore.push(() => Object.defineProperty(prototype, method, descriptor));
  }
  return {
    counts,
    restore: () => {
      for (const undo of restore.reverse()) undo();
    },
  };
}

/** Records one safe busy refusal through its owners, then copies that exact history shape in one transaction. */
function seedRecoveryBusyHistory(f: FailedStartFixture, count: number): string | null {
  if (count === 0) return null;
  const attemptId = f.attemptId;
  const firstId = testEntityId('attempt', `busy_${f.turnId}_0`);
  f.coreDb.sqlite
    .prepare("UPDATE scheduler_admission_entries SET status = 'queued' WHERE turn_id = ?")
    .run(f.turnId);
  const entry = requireSchedulerExecutionAttemptAdmissionContext(f.coreDb, attemptId);
  attempts.createSchedulerExecutionAttempt(f.coreDb, {
    entry,
    attemptId: firstId,
    preparationInput: { admission: entry },
    now: () => '2026-07-05T00:00:00.000Z',
  });
  attempts.bindSchedulerExecutionAttemptSession(f.coreDb, {
    attemptId: firstId,
    agentSessionId: testEntityId('as', `as_${firstId}`),
  });
  attempts.closeSchedulerExecutionAttemptWithoutEffects(f.coreDb, {
    attemptId: firstId,
    noOutstandingEffects: true,
    cause: 'backend-busy',
  });
  const columns = f.coreDb.sqlite.pragma('table_info(scheduler_execution_attempts)') as Array<{
    name: string;
  }>;
  const select = columns
    .map(({ name }) => (name === 'attempt_id' || name === 'agent_session_id' ? '?' : name))
    .join(', ');
  const copy = f.coreDb.sqlite.prepare(`INSERT INTO scheduler_execution_attempts
    (${columns.map(({ name }) => name).join(', ')}) SELECT ${select}
    FROM scheduler_execution_attempts WHERE attempt_id = ?`);
  f.coreDb.sqlite.transaction(() => {
    for (let index = 1; index < count; index++) {
      const id = testEntityId('attempt', `busy_${f.turnId}_${index}`);
      copy.run(id, testEntityId('as', `as_${id}`), firstId);
    }
  })();
  return firstId;
}

/** Freezes the already-decided product outcome before repeated maintenance revalidates its proof. */
async function terminalizeRecoveryCostFixture(f: FailedStartFixture): Promise<void> {
  f.coreDb.sqlite
    .prepare(
      "UPDATE scheduler_execution_attempts SET disposition = 'not_accepted', operation_id = NULL, deadline = NULL WHERE attempt_id = ?"
    )
    .run(f.attemptId);
  await terminalizeGovernedWorkerTurn({
    store: f.store,
    turnId: f.turnId,
    agentSessionId: f.agentSessionId,
    requestId: f.requestId,
    completedAt: '2026-07-05T00:00:08.000Z',
    outcome: 'failed',
    errorCode: 'worker_governance_turn_failed',
    message: 'NanoHost one-Sandbox capacity is occupied or unproved.',
  });
}

/** Hashes the same ordered JSON array without retaining every history row and its full JSON string together. */
function recoveryAttemptDigest(coreDb: ReturnType<typeof openCoreDb>): string {
  const hash = createHash('sha256').update('[');
  let first = true;
  for (const row of coreDb.sqlite
    .prepare('SELECT * FROM scheduler_execution_attempts ORDER BY rowid')
    .iterate()) {
    if (!first) hash.update(',');
    hash.update(JSON.stringify(row));
    first = false;
  }
  return hash.update(']').digest('hex');
}

/** Includes every generic and native attempt byte while keeping large-history failure output bounded. */
function recoveryProofSnapshot(f: FailedStartFixture) {
  return {
    turn: f.store.getTurnById(f.turnId),
    session: f.store.getAgentSession(f.agentSessionId),
    events: f.store.getTurnEvents(f.turnId),
    attempts: recoveryAttemptDigest(f.coreDb),
    backends: readAdmittedTestNanoHost(f.coreDb, (sqlite) =>
      sqlite.prepare('SELECT * FROM worker_backend_sessions ORDER BY rowid').all()
    ),
    bindings: readAdmittedTestNanoHost(f.coreDb, (sqlite) =>
      sqlite.prepare('SELECT * FROM agent_session_runtime_bindings ORDER BY rowid').all()
    ),
  };
}

/** Observes all existing effect ports without replacing the native or generic proof owner. */
function recoveryCostInput(f: FailedStartFixture) {
  const effects = {
    cleanupBackendSession: vi.fn(async () => {
      throw new Error('Recovery must not replay backend cleanup.');
    }),
    restoreBackendSession: vi.fn(async () => {}),
    reconcileAcceptedFinalStatus: vi.fn(async () => {}),
  };
  const backendSpies = (['submit', 'inspect', 'cancel', 'release'] as const).map((method) =>
    vi.spyOn(f.input.executionBackend, method)
  );
  const input = testRecoveryInput(f.coreDb, {
    ...f.input,
    ...effects,
    prepareBackendCleanup: () => false,
    reconcileExecutions: async () => {},
  });
  return {
    input,
    assertNoEffects: (message?: string) => {
      for (const effect of [...Object.values(effects), ...backendSpies])
        expect(effect, message).not.toHaveBeenCalled();
      expect(f.input.projectRecoveredTurn, message).not.toHaveBeenCalled();
      expect(f.workerDelivery.startTurn, message).not.toHaveBeenCalled();
    },
    restore: () => {
      for (const spy of backendSpies) spy.mockRestore();
    },
  };
}

/** Attaches contradictory Native evidence to the selected busy-history sibling. */
function recordRecoverySiblingNativeEvidence(
  f: FailedStartFixture,
  siblingId: string,
  field: 'worker_recovery_json' | 'worker_route_binding_json',
  key: string,
  value: string | number
): void {
  const sibling = attempts.requireSchedulerExecutionAttempt(f.coreDb, siblingId);
  const written = mutateAdmittedTestNanoHost(f.coreDb, (sqlite) =>
    sqlite
      .prepare(`INSERT INTO worker_backend_sessions (
      attempt_id, workspace_id, thread_id, turn_id, agent_session_id, package_snapshot_id,
      backend_kind, deployment_id, backend_session_id, staging_directory_ref,
      workspace_handoff_state, state, created_at, updated_at, runtime_target_id,
      origin_physical_epoch, backend_lineage_json, sandbox_binding_ref, ${field}
    )
    SELECT ?, ?, ?, ?, ?, ?, backend_kind, deployment_id, ?, ?,
      'pending', 'cleaned', created_at, updated_at, runtime_target_id,
      origin_physical_epoch, backend_lineage_json, ?, ?
    FROM worker_backend_sessions WHERE attempt_id = ?`)
      .run(
        siblingId,
        sibling.workspaceId,
        sibling.threadId,
        sibling.turnId,
        sibling.agentSessionId ?? testEntityId('as', siblingId),
        `unproved-package:${siblingId}`,
        `unproved-backend:${siblingId}`,
        `server/runtime/worker-backend-sessions/${siblingId}`,
        `unproved-binding:${siblingId}`,
        JSON.stringify({ version: 1, [key]: value }),
        f.attemptId
      )
  );
  if (written.changes !== 1)
    throw new Error('Sibling evidence requires the fixture RuntimeTarget.');
}

/** Adds retained runtime proof with independently chosen Session, Turn, and Attempt associations. */
async function recordRecoverySiblingBinding(
  f: FailedStartFixture,
  siblingId: string,
  match: 'session' | 'turn' | 'attempt' | 'unrelated',
  state: string
) {
  const timestamp = f.input.now();
  await seedAdmittedTestNanoHost(f.coreDb, (sqlite) => {
    sqlite
      .prepare(`INSERT INTO sandbox_runtime_records
    (sandbox_runtime_id, runtime_target_id, origin_physical_epoch, sandbox_binding_ref,
     sandbox_integration_binding_ref, sandbox_compatibility_key, image_digest, environment_class,
     max_open_sessions, max_harnesses, max_active_turns, lifecycle_state, health_state, drain_state,
     cleanup_state, created_at, updated_at)
    VALUES ('sandbox_cost', 'runtime-target-test', ?, 'sandbox-cost', 'integration-cost', ?, ?, 'test',
      2, 2, 1, 'open', 'ready', 'accepting', 'unknown', ?, ?)`)
      .run(TEST_NANOHOST_PHYSICAL_EPOCH, 'a'.repeat(64), 'a'.repeat(64), timestamp, timestamp);
    sqlite
      .prepare(`INSERT INTO harness_instance_records
    (harness_instance_id, sandbox_runtime_id, harness_binding_ref, harness_compatibility_key,
     runtime_family, adapter_id, adapter_version, protocol_version, capabilities_json, max_open_sessions,
     max_active_turns, open_session_count, active_turn_count, lifecycle_state, drain_state, next_sequence,
     operation_state, created_at, updated_at)
    VALUES ('harness_cost', 'sandbox_cost', 'harness-cost', ?, 'codex', 'codex', 'test', 1, '[]',
      2, 1, 1, 1, 'open', 'accepting', 1, 'idle', ?, ?)`)
      .run('a'.repeat(64), timestamp, timestamp);
    sqlite
      .prepare(`INSERT INTO agent_session_runtime_bindings
    (agent_session_runtime_binding_id, harness_instance_id, agent_session_id, workspace_id, thread_id,
     agent_session_compatibility_key, effective_setup_generation, native_handle_state, lifecycle_state,
     current_turn_id, current_attempt_id, next_turn_sequence, cleanup_state, created_at, updated_at, image_digest)
    VALUES ('binding_cost', 'harness_cost', ?, 'ws_00000000-0000-7000-8000-000000000001', 'th_00000000-0000-7000-8000-000000000164', ?, 1, ?, ?, ?, ?, 1, 'unknown', ?, ?, ?)`)
      .run(
        match === 'session'
          ? testEntityId('as', `as_${siblingId}`)
          : testEntityId('as', 'as_unrelated_binding'),
        'a'.repeat(64),
        state === 'malformed' ? '' : 'absent',
        state === 'malformed' ? 'closed' : state,
        match === 'turn' ? f.turnId : testEntityId('tu', 'turn_unrelated_binding'),
        match === 'attempt' ? siblingId : testEntityId('attempt', 'attempt_unrelated_binding'),
        timestamp,
        timestamp,
        'a'.repeat(64)
      );
  });
}

describe('failed-start busy-history proof cost (#164)', () => {
  it('counts executions of already prepared SQLite reads', async () => {
    const coreDb = await createMigratedCoreDb();
    const cached = coreDb.sqlite.prepare('SELECT 1');
    const counter = countRecoverySqlExecutions(coreDb);
    try {
      cached.get();
      cached.get();
      cached.all();
      Array.from(cached.iterate());
      cached.run();
      expect(counter.counts).toEqual({ executions: 5, reads: 5 });
    } finally {
      counter.restore();
      coreDb.sqlite.close();
    }
  });

  // Three migrated fixtures and 37,800 history rows need setup time; SQL reads remain the oracle.
  it('bounds executed SQL reads across 0, 378 and 37800 settled siblings on repeated passes', async () => {
    const measurements: Array<{
      siblings: number;
      pass: number;
      elapsedMs: number;
      executions: number;
      reads: number;
    }> = [];
    for (const siblings of [0, 378, 37800]) {
      const f = await createFailedStartFixture(
        `cost_${siblings}`,
        false,
        true,
        true,
        [],
        'retired-core-operation'
      );
      // Test value (11-22): low-quality recovery witness, kept until replaced. Its seed has no original
      // submitted Core grant, so it passes only on the direct (pre-Boot) recovery input.
      keepTestDirectNanoHostRecovery(f.coreDb);
      await terminalizeRecoveryCostFixture(f);
      seedRecoveryBusyHistory(f, siblings);
      const before = recoveryProofSnapshot(f);
      expect(before.attempts).toBe(
        createHash('sha256')
          .update(JSON.stringify(observeExecutionAttempts(f.coreDb)))
          .digest('hex')
      );
      const recovery = recoveryCostInput(f);
      const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        for (let pass = 1; pass <= 2; pass++) {
          const counter = countRecoverySqlExecutions(f.coreDb);
          const startedAt = performance.now();
          try {
            await runNanoHostAttemptRecoveryMaintenance(f.coreDb, recovery.input);
          } finally {
            const elapsedMs = performance.now() - startedAt;
            counter.restore();
            const observation = { siblings, pass, elapsedMs, ...counter.counts };
            measurements.push(observation);
            console.info('failed_start_busy_history_cost', JSON.stringify(observation));
          }
          expect(recoveryProofSnapshot(f)).toEqual(before);
          recovery.assertNoEffects();
        }
        const uninstrumentedStart = performance.now();
        await runNanoHostAttemptRecoveryMaintenance(f.coreDb, recovery.input);
        console.info(
          'failed_start_busy_history_elapsed',
          JSON.stringify({
            siblings,
            pass: 3,
            instrumented: false,
            elapsedMs: performance.now() - uninstrumentedStart,
          })
        );
        expect(recoveryProofSnapshot(f)).toEqual(before);
        recovery.assertNoEffects();
        expect(log).not.toHaveBeenCalled();
      } finally {
        log.mockRestore();
        recovery.restore();
        f.coreDb.sqlite.close();
      }
    }
    // Permit one fixed set of the five existing proof reads beyond the no-history work.
    // The bound is independent of sibling count and cannot be met by caching prepare().
    for (const observation of measurements) {
      const fixed = measurements.find(
        (entry) => entry.siblings === 0 && entry.pass === observation.pass
      )!;
      expect(observation.reads, JSON.stringify(observation)).toBeLessThanOrEqual(fixed.reads + 5);
    }
    // The SQL-count oracle is unchanged; this budget also covers three durable fixtures and history snapshots.
  }, 60_000);

  it('preserves refusal and terminal history for sibling variants', async () => {
    const variants = [
      ['phase-open', 'phase', 'open'],
      ['phase-closing', 'phase', 'closing'],
      ['accepted', 'disposition', 'accepted'],
      ['unknown', 'disposition', 'unknown'],
      ['operation', 'operation_id', 'unproved-operation'],
      ['empty-operation', 'operation_id', ''],
      ['other-terminal', 'terminal_cause', 'execution-failed'],
      ['missing-terminal', 'terminal_cause', null],
      ['invalid-deadline', 'deadline', 'invalid'],
      ['invalid-created-at', 'created_at', 'invalid'],
      ['empty-binding', 'binding_ref', ''],
      ['heartbeat', 'lastAcceptedHeartbeatAt', '2026-07-05T00:00:00.000Z', 'worker_recovery_json'],
      ['sequence-zero', 'lastWorkerSequence', 0, 'worker_recovery_json'],
      ['process-key', 'workerProcessKeyHash', 'a'.repeat(64), 'worker_recovery_json'],
      ['control-token', 'control', 'a'.repeat(64), 'worker_route_binding_json'],
      ['inference-token', 'inference', 'b'.repeat(64), 'worker_route_binding_json'],
      ['capability-token', 'capability', 'c'.repeat(64), 'worker_route_binding_json'],
      ['empty-heartbeat', 'lastAcceptedHeartbeatAt', '', 'worker_recovery_json'],
      ['empty-process-key', 'workerProcessKeyHash', '', 'worker_recovery_json'],
      ['empty-token', 'control', '', 'worker_route_binding_json'],
    ] as const;
    const f = await createFailedStartFixture(
      'cost_conflict',
      false,
      true,
      true,
      [],
      'retired-core-operation'
    );
    try {
      await terminalizeRecoveryCostFixture(f);
      const siblingId = seedRecoveryBusyHistory(f, 3)!;
      const baseline = recoveryProofSnapshot(f);
      for (const [name, column, value, nativeField] of variants) {
        const label = `sibling ${name}`;
        const original = f.coreDb.sqlite
          .prepare('SELECT * FROM scheduler_execution_attempts WHERE attempt_id = ?')
          .get(siblingId) as Record<string, string | number | null>;
        const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
        try {
          if (nativeField)
            recordRecoverySiblingNativeEvidence(f, siblingId, nativeField, column, value!);
          else
            f.coreDb.sqlite
              .prepare(`UPDATE scheduler_execution_attempts SET ${column} = ? WHERE attempt_id = ?`)
              .run(value, siblingId);
          const before = recoveryProofSnapshot(f);
          const recovery = recoveryCostInput(f);
          try {
            for (let pass = 0; pass < 2; pass++) {
              await expect(
                runNanoHostAttemptRecoveryMaintenance(f.coreDb, recovery.input),
                label
              ).rejects.toThrow();
              expect(recoveryProofSnapshot(f), label).toEqual(before);
              recovery.assertNoEffects(label);
            }
          } finally {
            recovery.restore();
          }
          if (nativeField)
            mutateAdmittedTestNanoHost(f.coreDb, (sqlite) =>
              sqlite
                .prepare('DELETE FROM worker_backend_sessions WHERE attempt_id = ?')
                .run(siblingId)
            );
          else
            f.coreDb.sqlite
              .prepare(`UPDATE scheduler_execution_attempts SET ${column} = ? WHERE attempt_id = ?`)
              .run(original[column], siblingId);
          expect(recoveryProofSnapshot(f), label).toEqual(baseline);
        } finally {
          log.mockRestore();
        }
      }
    } finally {
      f.coreDb.sqlite.close();
    }
  });

  it.each([
    ['session', 'active'],
    ['session', 'closed'],
    ['session', 'unknown'],
    ['session', 'malformed'],
    ['turn', 'active'],
    ['turn', 'closed'],
    ['turn', 'unknown'],
    ['attempt', 'active'],
    ['attempt', 'closed'],
    ['attempt', 'unknown'],
    ['unrelated', 'closed'],
  ] as const)('checks sibling binding %s %s without replay', async (match, state) => {
    const label = `sibling binding ${match} ${state}`;
    const f = await createFailedStartFixture(
      `cost_binding_${match}_${state}`,
      false,
      true,
      true,
      [],
      'retired-core-operation'
    );
    // Test value (11-22): low-quality recovery witness, kept until replaced. Its seed has no original
    // submitted Core grant, so it passes only on the direct (pre-Boot) recovery input.
    if (match === 'unrelated') keepTestDirectNanoHostRecovery(f.coreDb);
    await terminalizeRecoveryCostFixture(f);
    const siblingId = seedRecoveryBusyHistory(f, 3)!;
    const baseline = recoveryProofSnapshot(f);
    await recordRecoverySiblingBinding(f, siblingId, match, state);
    const before = recoveryProofSnapshot(f);
    const recovery = recoveryCostInput(f);
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (let pass = 0; pass < 2; pass++) {
        const result = runNanoHostAttemptRecoveryMaintenance(f.coreDb, recovery.input);
        if (match === 'unrelated') await expect(result, label).resolves.toBeUndefined();
        else await expect(result, label).rejects.toThrow();
        expect(recoveryProofSnapshot(f), label).toEqual(before);
        recovery.assertNoEffects(label);
      }
    } finally {
      log.mockRestore();
      recovery.restore();
    }
    await seedAdmittedTestNanoHost(f.coreDb, (sqlite) => {
      sqlite
        .prepare(
          'DELETE FROM agent_session_runtime_bindings WHERE agent_session_runtime_binding_id = ?'
        )
        .run('binding_cost');
    });
    await seedAdmittedTestNanoHost(f.coreDb, (sqlite) => {
      sqlite
        .prepare('DELETE FROM harness_instance_records WHERE harness_instance_id = ?')
        .run('harness_cost');
    });
    await seedAdmittedTestNanoHost(f.coreDb, (sqlite) => {
      sqlite
        .prepare('DELETE FROM sandbox_runtime_records WHERE sandbox_runtime_id = ?')
        .run('sandbox_cost');
    });
    expect(recoveryProofSnapshot(f), label).toEqual(baseline);
    f.coreDb.sqlite.close();
  });

  it('refuses sibling backend association variants', async () => {
    const variants = ['cleaned', 'unknown', 'malformed'] as const;
    for (const proof of variants) {
      const label = `sibling backend ${proof}`;
      const f = await createFailedStartFixture(
        `cost_backend_${proof}`,
        false,
        true,
        true,
        [],
        'retired-core-operation'
      );
      await terminalizeRecoveryCostFixture(f);
      const siblingId = seedRecoveryBusyHistory(f, 3)!;
      const baseline = recoveryProofSnapshot(f);
      const columns = readAdmittedTestNanoHost(f.coreDb, (sqlite) =>
        sqlite.pragma('table_info(worker_backend_sessions)')
      ) as Array<{ name: string }>;
      const replacements: Record<string, string> = {
        attempt_id: siblingId,
        agent_session_id: testEntityId('as', `as_${siblingId}`),
        package_snapshot_id: 'package_sibling_backend',
        staging_directory_ref: 'server/runtime/worker-backend-sessions/sibling',
        backend_session_id: testNanoHostBackendSessionId('sibling'),
        sandbox_binding_ref: 'sibling-backend-binding',
        ...(proof === 'unknown' ? { state: 'unknown' } : {}),
        ...(proof === 'malformed' ? { backend_lineage_json: 'invalid-json' } : {}),
      };
      const keys = columns.filter(({ name }) => name in replacements).map(({ name }) => name);
      await seedAdmittedTestNanoHost(f.coreDb, (sqlite) => {
        sqlite
          .prepare(`INSERT INTO worker_backend_sessions (${columns.map(({ name }) => name).join(', ')})
      SELECT ${columns.map(({ name }) => (name in replacements ? '?' : name)).join(', ')}
      FROM worker_backend_sessions WHERE attempt_id = ?`)
          .run(...keys.map((name) => replacements[name]), f.attemptId);
      });
      const before = recoveryProofSnapshot(f);
      const recovery = recoveryCostInput(f);
      const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        for (let pass = 0; pass < 2; pass++) {
          await expect(
            runNanoHostAttemptRecoveryMaintenance(f.coreDb, recovery.input),
            label
          ).rejects.toThrow();
          expect(recoveryProofSnapshot(f), label).toEqual(before);
          recovery.assertNoEffects(label);
        }
      } finally {
        log.mockRestore();
        recovery.restore();
      }
      await seedAdmittedTestNanoHost(f.coreDb, (sqlite) => {
        sqlite.prepare('DELETE FROM worker_backend_sessions WHERE attempt_id = ?').run(siblingId);
      });
      expect(recoveryProofSnapshot(f), label).toEqual(baseline);
      f.coreDb.sqlite.close();
    }
  });
});

/** Records the three no-effect deferrals before the original attempt owns its Core grant. */
function recordFixtureBusyAttempts(
  coreDb: ReturnType<typeof openCoreDb>,
  entry: CoreSchedulerQueueEntry,
  suffix: string,
  requeueOriginal = false
): void {
  const requeue = () =>
    coreDb.sqlite
      .prepare("UPDATE scheduler_admission_entries SET status = 'queued' WHERE turn_id = ?")
      .run(entry.turnId);
  for (let index = 0; index < 3; index += 1) {
    requeue();
    const busy = attempts.createSchedulerExecutionAttempt(coreDb, {
      entry,
      attemptId: testEntityId('attempt', `busy_${suffix}_${index}`),
      preparationInput: { admission: entry },
      now: () => '2026-07-05T00:00:00.000Z',
    });
    attempts.bindSchedulerExecutionAttemptSession(coreDb, {
      attemptId: busy.attemptId,
      agentSessionId: testEntityId('as', `as_busy_${suffix}_${index}`),
    });
    attempts.closeSchedulerExecutionAttemptWithoutEffects(coreDb, {
      attemptId: busy.attemptId,
      noOutstandingEffects: true,
      cause: 'backend-busy',
    });
  }
  if (requeueOriginal) requeue();
}

describe('terminal failed-start product recovery', () => {
  it.each([
    'closed-busy',
    'open',
    'closing',
    'unknown-operation',
    'native-evidence',
    'cleanup-failed',
    'cleanup-unknown',
  ] as const)('checks repeated failed-start settlement with busy history: %s', async (proof) => {
    const suffix = `busy_history_${proof}`;
    const uncertainCleanup = proof === 'cleanup-failed' || proof === 'cleanup-unknown';
    const f = await createFailedStartFixture(
      suffix,
      false,
      true,
      true,
      [],
      uncertainCleanup ? 'launched' : 'retired-core-operation',
      false,
      uncertainCleanup
    );
    const attemptId = testEntityId('attempt', `lease_${suffix}`);
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      // Match the terminal no-operation failure after capacity deferrals, with a cleaned anchor in the same physical Epoch; cleanup controls retain the original uncertain operation.
      if (!uncertainCleanup) {
        f.coreDb.sqlite
          .prepare(
            "UPDATE scheduler_execution_attempts SET disposition = 'not_accepted', operation_id = NULL, deadline = NULL WHERE attempt_id = ?"
          )
          .run(attemptId);
        recordFixtureBusyAttempts(
          f.coreDb,
          requireSchedulerExecutionAttemptAdmissionContext(f.coreDb, attemptId),
          suffix
        );
      }
      const competingId = testEntityId('attempt', `busy_${suffix}_0`);
      if (proof === 'open' || proof === 'closing')
        f.coreDb.sqlite
          .prepare('UPDATE scheduler_execution_attempts SET phase = ? WHERE attempt_id = ?')
          .run(proof, competingId);
      else if (proof === 'unknown-operation')
        f.coreDb.sqlite
          .prepare(
            "UPDATE scheduler_execution_attempts SET disposition = 'unknown', operation_id = 'unproved-operation' WHERE attempt_id = ?"
          )
          .run(competingId);
      else if (proof === 'native-evidence')
        recordRecoverySiblingNativeEvidence(
          f,
          competingId,
          'worker_recovery_json',
          'lastWorkerSequence',
          1
        );
      else if (proof === 'cleanup-failed')
        await seedAdmittedTestNanoHost(f.coreDb, (sqlite) => {
          sqlite
            .prepare(
              "UPDATE worker_backend_sessions SET state = 'cleanup-failed', physical_cleaned_at = NULL WHERE attempt_id = ?"
            )
            .run(attemptId);
        });
      else if (proof === 'cleanup-unknown')
        await seedAdmittedTestNanoHost(f.coreDb, (sqlite) => {
          sqlite
            .prepare(
              'UPDATE worker_backend_sessions SET physical_cleaned_at = NULL WHERE attempt_id = ?'
            )
            .run(attemptId);
        });
      await terminalizeGovernedWorkerTurn({
        store: f.store,
        turnId: f.turnId,
        agentSessionId: f.agentSessionId,
        requestId: fixtureRequestId(`request_${suffix}`),
        completedAt: '2026-07-05T00:00:08.000Z',
        outcome: 'failed',
        errorCode: 'worker_governance_turn_failed',
        message: 'NanoHost one-Sandbox capacity is occupied or unproved.',
      });
      const terminal = f.store.getTurnById(f.turnId);
      const events = f.store.getTurnEvents(f.turnId);
      const session = f.store.getAgentSession(f.agentSessionId);
      const beforeAttempts = observeExecutionAttempts(f.coreDb);
      const cleanup = vi.fn(async () => {
        throw new Error('Backend cleanup is unproved.');
      });
      const recovery = testRecoveryInput(f.coreDb, { ...f.input, cleanupBackendSession: cleanup });
      const results: PromiseSettledResult<void>[] = [];
      for (let pass = 0; pass < 2; pass += 1)
        results.push(
          ...(await Promise.allSettled([runNanoHostAttemptRecoveryMaintenance(f.coreDb, recovery)]))
        );
      const warnings = log.mock.calls
        .map(([line]) => JSON.parse(line))
        .filter(
          (record) =>
            record.attributes['openkit.error.code'] ===
            'scheduler.native_failed_start_recovery_required'
        );
      expect(warnings).toHaveLength(proof === 'closed-busy' ? 0 : 2);
      expect(results.map((result) => result.status)).toEqual(
        proof === 'closed-busy' ? ['fulfilled', 'fulfilled'] : ['rejected', 'rejected']
      );
      for (const result of results)
        if (result.status === 'rejected')
          expect(result.reason.errors).toContainEqual(
            expect.objectContaining({
              message:
                proof === 'cleanup-failed' || proof === 'cleanup-unknown'
                  ? 'recovery_required: Failed-start backend cleanup is not definite for this exact attempt.'
                  : 'recovery_required: Failed-start attempt has a competing execution owner.',
            })
          );
      if (proof === 'closed-busy') {
        expect(log).not.toHaveBeenCalled();
        expect(cleanup).not.toHaveBeenCalled();
      }
      for (const warning of warnings)
        expect(warning.attributes['openkit.attempt.id']).toBe(attemptId);
      expect(f.store.getTurnById(f.turnId)).toEqual(terminal);
      expect(f.store.getTurnEvents(f.turnId)).toEqual(events);
      expect(events.filter((event) => event.event === 'turn.completed')).toHaveLength(1);
      expect(f.store.getAgentSession(f.agentSessionId)).toEqual(session);
      expect(observeExecutionAttempts(f.coreDb)).toEqual(beforeAttempts);
      expect(recovery.projectRecoveredTurn).not.toHaveBeenCalled();
      expect(f.workerDelivery.startTurn).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
      f.coreDb.sqlite.close();
    }
  });

  it('settles a proved pre-effect outcome preparation failure without a never-published snapshot or its own delivery retry (#108)', async () => {
    const f = await createFailedStartFixture('pre_snapshot_108', true, false, false);
    const cleanup = vi.fn(async () => {
      throw new Error('Nothing was submitted or reserved to clean.');
    });
    const beforeItems = f.store.listThreadItems(
      'ws_00000000-0000-7000-8000-000000000001',
      f.threadId
    );
    const input = { ...f.input, cleanupBackendSession: cleanup };
    try {
      const db = openWorkspaceDb(f.dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
      try {
        expect(
          listExportableAgentEnvironmentPackageSnapshots(
            db,
            'ws_00000000-0000-7000-8000-000000000001'
          )
        ).toEqual([]);
        expect(readPendingRequest(db.sqlite, 'input_pre_snapshot_108')).toMatchObject({
          delivery: 'frozen',
          deliveryTurnId: f.turnId,
        });
      } finally {
        db.sqlite.close();
      }
      expect(
        readAdmittedTestNanoHost(f.coreDb, (sqlite) =>
          getWorkerBackendSession({ sqlite }, testEntityId('attempt', 'lease_pre_snapshot_108'))
        )
      ).toBeNull();
      expect(
        readAdmittedTestNanoHost(f.coreDb, (sqlite) =>
          sqlite.prepare('SELECT COUNT(*) AS count FROM worker_control_records').get()
        )
      ).toEqual({ count: 0 });
      await recoverTestStartup(f.coreDb, input);
      expect(cleanup).not.toHaveBeenCalled();
      await expect(drainTestRecovery(f.coreDb, input)).resolves.toBeUndefined();
      const terminal = f.store.getTurnById(f.turnId);
      expect(terminal.status).toBe('failed');
      expect(terminal.id).toBe(f.turnId);
      const settledDb = openWorkspaceDb(f.dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
      try {
        expect(readPendingRequest(settledDb.sqlite, 'input_pre_snapshot_108')).toMatchObject({
          delivery: 'undelivered',
        });
      } finally {
        settledDb.sqlite.close();
      }
      expect(f.workerDelivery.startTurn).not.toHaveBeenCalled();
      await expect(drainTestRecovery(f.coreDb, input)).resolves.toBeUndefined();
      const reopened = openCoreDb(f.dataRoot);
      try {
        const reloaded = new FsStore({ dataRoot: f.dataRoot });
        await expect(
          runRestartRecoveryThroughMaintenance(reopened, { ...input, store: reloaded })
        ).resolves.toBeDefined();
        expect(reloaded.getTurnById(f.turnId)).toEqual(terminal);
        expect(
          reloaded.listThreadItems('ws_00000000-0000-7000-8000-000000000001', f.threadId)
        ).toEqual(beforeItems);
        expect(
          reloaded.getTurnEvents(f.turnId).filter((event) => event.event === 'turn.completed')
        ).toHaveLength(1);
      } finally {
        reopened.sqlite.close();
      }
      expect(cleanup).not.toHaveBeenCalled();
      expect(f.workerDelivery.startTurn).not.toHaveBeenCalled();
    } finally {
      f.coreDb.sqlite.close();
    }
  });

  it.each([
    'decided',
    'missing-call',
    'wrong-session',
    'wrong-package',
    'wrong-agent',
    'post-terminal',
    'changed-call',
    'running-call',
    'unknown-status',
    'changed-extra-item',
    'changed-prior-item',
  ] as const)(
    'checks %s publication after boot MCP backfill before failed-start settlement',
    async (proof) => {
      const suffix = `mcp_backfill_${proof}`;
      const f = await createFailedStartFixture(suffix);
      const completedAt = new Date(Date.parse(f.turn.startedAt!) + 1_000).toISOString();
      f.input.now = () => new Date(Date.parse(completedAt) + 60_000).toISOString();
      const callId = testEntityId('cap', `cap_${suffix}`);
      const itemId = testEntityId('it', `it_${suffix}`);
      try {
        for (let index = 0; index < 4; index += 1) {
          await f.store.createItem({
            id: testEntityId('it', `it_prior_${suffix}_${index}`),
            owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
            threadId: f.threadId,
            turnId: f.turnId,
            type: 'status',
            status: 'completed',
            level: 'warning',
            title: 'Worker accepted',
            summary: 'The worker attempt was admitted.',
            createdAt: f.turn.startedAt!,
            completedAt: f.turn.startedAt!,
          });
        }
        const db = openWorkspaceDb(f.dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
        try {
          const pkg = requireAgentEnvironmentPackageSnapshot(
            db,
            'ws_00000000-0000-7000-8000-000000000001',
            `aepsnap_${testEntityId('tu', `turn_${suffix}`)}_${testEntityId('as', `as_${suffix}`)}`
          ).snapshot;
          await startCapabilityCall({
            workspaceDb: db,
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
            threadId: f.threadId,
            turnId: f.turnId,
            agentId: f.turn.agentId,
            agentSessionId: f.agentSessionId,
            packageSnapshotId: pkg.snapshotId,
            authorityActor: f.turn.triggerActor,
            callId,
            itemId,
            capabilityId: 'mcp.call-tool',
            family: 'mcp',
            operation: 'mcp.call-tool',
            providerRef: 'github',
            serviceRef: 'mcp-tool:create_branch',
            redactionClass: 'metadata-only',
            now: new Date(Date.parse(completedAt) - 200),
          });
          await finishCapabilityCall({
            workspaceDb: db,
            callId,
            status: 'denied',
            errorCode: 'mcp-denied',
            now: new Date(Date.parse(completedAt) + (proof === 'post-terminal' ? 100 : -100)),
          });
        } finally {
          db.sqlite.close();
        }
        const decided = await publishFixtureTerminal(f, {
          status: 'failed',
          completedAt,
          error: { code: 'worker_governance_turn_failed', message: 'The worker failed.' },
        });
        const terminalEvent = f.store
          .getTurnEventsForExport(f.turnId)
          .find((event) => event.event === 'turn.completed')!;
        f.store.emitTurnEvent(
          f.turnId,
          await f.store.publishSettledTurnEvent(f.turnId, terminalEvent)
        );
        const eventsSource = f;
        expect(f.store.getTurnById(f.turnId).status).toBe('failed');
        const eventsBefore = readNativeEventBytes(eventsSource);
        await shutdownControlStoreWorkerClient();
        await verifyAndMigrateExistingScopedDatabases(f.dataRoot);
        const store = new FsStore({ dataRoot: f.dataRoot });
        expect(await reconcileWorkerMcpItems(f.dataRoot, store)).toBe(1);
        expect(await reconcileWorkerMcpItems(f.dataRoot, store)).toBe(0);
        expect(store.getTurnById(f.turnId).items).toHaveLength(5);
        expect(store.getTurnById(f.turnId).items[4]).toMatchObject({
          id: itemId,
          causationId: callId,
          tool: 'create_branch',
          status: 'declined',
          arguments: null,
          result: null,
          error: 'mcp-denied',
        });
        await shutdownControlStoreWorkerClient();
        const changed = openWorkspaceDb(f.dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
        try {
          if (proof === 'missing-call')
            changed.sqlite.prepare('DELETE FROM capability_calls WHERE call_id = ?').run(callId);
          if (proof === 'wrong-session')
            changed.sqlite
              .prepare('UPDATE capability_calls SET agent_session_id = ? WHERE call_id = ?')
              .run(testEntityId('as', 'as_foreign'), callId);
          if (proof === 'wrong-package')
            changed.sqlite
              .prepare('UPDATE capability_calls SET package_snapshot_id = ? WHERE call_id = ?')
              .run('aepsnap_foreign', callId);
          if (proof === 'wrong-agent')
            changed.sqlite
              .prepare('UPDATE capability_calls SET agent_id = ? WHERE call_id = ?')
              .run('agent_foreign', callId);
          if (proof === 'changed-call')
            changed.sqlite
              .prepare('UPDATE capability_calls SET service_ref = ? WHERE call_id = ?')
              .run('mcp-tool:delete_branch', callId);
          if (proof === 'running-call' || proof === 'unknown-status')
            changed.sqlite
              .prepare('UPDATE capability_calls SET status = ? WHERE call_id = ?')
              .run(proof === 'running-call' ? 'running' : 'unrecognized', callId);
        } finally {
          changed.sqlite.close();
        }
        if (proof === 'changed-prior-item' || proof === 'changed-extra-item') {
          // A stopped retained-data snapshot carries the deliberate extra immutable revision.
          const item = store.getTurnById(f.turnId).items[proof === 'changed-prior-item' ? 0 : 4]!;
          await appendRetainedItemRevision(f, writeRetainedV1({ ...item, status: 'failed' }));
        }
        const currentStore = new FsStore({ dataRoot: f.dataRoot });
        const before = currentStore.getTurnById(f.turnId);
        const input = { ...f.input, store: currentStore };
        if (proof === 'decided') {
          await drainTestRecovery(f.coreDb, input);
          const durable = new FsStore({ dataRoot: f.dataRoot });
          expect(durable.getTurnById(f.turnId)).toEqual(before);
          expect(durable.getAgentSession(f.agentSessionId)).toMatchObject({
            status: 'failed',
            message: decided.error!.message,
            updatedAt: completedAt,
          });
          expect(
            durable
              .getTurnEvents(f.turnId)
              .filter((event) => event.event === 'agent.session.updated')
          ).toHaveLength(1);
          await drainTestRecovery(f.coreDb, input);
          expect(new FsStore({ dataRoot: f.dataRoot }).getAgentSession(f.agentSessionId)).toEqual(
            durable.getAgentSession(f.agentSessionId)
          );
        } else {
          await expect(drainTestRecovery(f.coreDb, input)).rejects.toSatisfy((error: unknown) =>
            hasRecoveryFailure(
              error,
              'recovery_required: Failed-start terminal publication contradicts its decided Turn.'
            )
          );
          expect(
            new FsStore({ dataRoot: f.dataRoot }).getAgentSession(f.agentSessionId).status
          ).toBe('busy');
        }
        const terminalBefore = eventsBefore
          .split('\n')
          .filter(Boolean)
          .map((line) => readRetainedV1(JSON.parse(line), StoredEventPayloadV1Schema.parse))
          .find((event) => event.event === 'turn.completed');
        expect(
          currentStore.getTurnEvents(f.turnId).find((event) => event.event === 'turn.completed')
        ).toEqual(terminalBefore);
        expect(new FsStore({ dataRoot: f.dataRoot }).getTurnById(f.turnId)).toEqual(before);
        expect(f.workerDelivery.startTurn).not.toHaveBeenCalled();
      } finally {
        f.coreDb.sqlite.close();
      }
    }
  );

  it.each(['maintenance', 'ordinary-owner'] as const)(
    'leaves complete %s publication unchanged across later passes and display refreshes',
    async (owner) => {
      const f = await createFailedStartFixture(`repeat_${owner}`, owner === 'maintenance');
      // Test value (11-22): low-quality recovery witness, kept until replaced. Its seed has no original
      // submitted Core grant, so it passes only on the direct (pre-Boot) recovery input.
      if (owner === 'ordinary-owner') keepTestDirectNanoHostRecovery(f.coreDb);
      let timestamp = f.input.now();
      f.input.now = () => timestamp;
      try {
        const display = await f.store.createItem({
          id: testEntityId('it', `it_display_${owner}`),
          owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
          threadId: f.threadId,
          turnId: f.turnId,
          type: 'status',
          status: 'completed',
          level: 'warning',
          title: 'Worker Turn accepted',
          summary: 'Conversation continued with agent_codex_host.',
          createdAt: f.input.now(),
          completedAt: f.input.now(),
        });
        await recoverTestStartup(f.coreDb, f.input);
        if (owner === 'maintenance') {
          await drainTestRecovery(f.coreDb, f.input);
        } else {
          await terminalizeGovernedWorkerTurn({
            store: f.store,
            turnId: f.turnId,
            agentSessionId: f.agentSessionId,
            requestId: fixtureRequestId(`request_repeat_${owner}`),
            completedAt: f.input.now(),
            errorCode: 'worker_governance_turn_failed',
            message: 'Worker turn ended without success.',
            outcome: 'failed',
          });
        }
        const eventsSource = f;
        expect(f.store.getTurnById(f.turnId).status).toBe('failed');
        const eventsBefore = readNativeEventBytes(eventsSource);
        const published = f.store
          .getTurnEvents(f.turnId)
          .find((event) => event.event === 'turn.completed');
        expect(published?.data).toMatchObject({
          type: 'turn-completed',
          stopReason: 'error',
          turn: { status: 'failed' },
        });
        const decided = f.store.getTurnById(f.turnId);
        const session = f.store.getAgentSession(f.agentSessionId);
        expect(session.status).toBe('failed');
        expect(
          f.store.getTurnEvents(f.turnId).filter((event) => event.event === 'turn.completed')
        ).toHaveLength(1);
        timestamp = '2026-10-03T00:01:00.000Z';
        await drainTestRecovery(f.coreDb, f.input);
        expect(f.store.getTurnById(f.turnId)).toEqual(decided);
        expect(f.store.getAgentSession(f.agentSessionId)).toEqual(session);
        expect(readNativeEventBytes(eventsSource)).toBe(eventsBefore);

        // Core Protocol admits only these named display fields after the terminal snapshot.
        await f.store.refreshDisplayProjectionItem(display.id, {
          title: 'Worker Turn failed',
          summary: 'Worker turn ended without success.',
        });
        const restarted = new FsStore({ dataRoot: f.dataRoot });
        const current = restarted.getTurnById(f.turnId);
        expect(published?.data.type).toBe('turn-completed');
        if (published?.data.type !== 'turn-completed')
          throw new Error('Missing terminal snapshot.');
        expect(
          Object.keys(current).filter(
            (key) =>
              !isDeepStrictEqual(
                current[key as keyof typeof current],
                published.data.turn[key as keyof typeof current]
              )
          )
        ).toEqual(['items']);
        expect(current.items.find((item) => item.id === display.id)).toMatchObject({
          level: 'warning',
          title: 'Worker Turn failed',
          summary: 'Worker turn ended without success.',
        });
        expect(current.items).toEqual(
          published.data.turn.items.map((item) =>
            item.id === display.id
              ? {
                  ...item,
                  title: 'Worker Turn failed',
                  summary: 'Worker turn ended without success.',
                }
              : item
          )
        );
        expect(published.data.turn.items.find((item) => item.id === display.id)).toMatchObject({
          level: 'warning',
          title: 'Worker Turn accepted',
          summary: 'Conversation continued with agent_codex_host.',
        });
        const lease = readTestNativeAttemptEvidence(
          f.coreDb,
          testEntityId('attempt', `lease_repeat_${owner}`)
        );
        const backend = readAdmittedTestNanoHost(f.coreDb, (sqlite) =>
          getWorkerBackendSession({ sqlite }, lease.attemptId)
        );
        const db = openWorkspaceDb(f.dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
        const pending = readPendingRequest(db.sqlite, `input_repeat_${owner}`);
        db.sqlite.close();
        for (let pass = 0; pass < 2; pass += 1) {
          timestamp = new Date(Date.parse(timestamp) + 60_000).toISOString();
          await drainTestRecovery(f.coreDb, {
            ...f.input,
            store: restarted,
          });
          const durable = new FsStore({ dataRoot: f.dataRoot });
          expect(durable.getTurnById(f.turnId)).toEqual(current);
          expect(durable.getAgentSession(f.agentSessionId)).toEqual(session);
          expect(readNativeEventBytes(eventsSource)).toBe(eventsBefore);
          expect(readTestNativeAttemptEvidence(f.coreDb, lease.attemptId)).toEqual(lease);
          expect(
            readAdmittedTestNanoHost(f.coreDb, (sqlite) =>
              getWorkerBackendSession({ sqlite }, lease.attemptId)
            )
          ).toEqual(backend);
          const after = openWorkspaceDb(f.dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
          expect(readPendingRequest(after.sqlite, `input_repeat_${owner}`)).toEqual(pending);
          after.sqlite.close();
        }
        expect(f.workerDelivery.startTurn).not.toHaveBeenCalled();
      } finally {
        f.coreDb.sqlite.close();
      }
    }
  );

  // Test value (11-22): 'agent', 'session', 'error-code', 'error-message' and 'completion-time'
  // were deleted as duplicates. Like 'status', they reach the one whole-Turn isDeepStrictEqual
  // branch (nanohost-attempt-recovery.ts "Failed-start terminal publication contradicts its decided
  // Turn"). 'stop-reason' is its own condition.
  it.each(['status', 'stop-reason'] as const)(
    'preserves a contradictory terminal %s and still maintains an independent lease',
    async (contradiction) => {
      const suffix = `publication_${contradiction}`;
      const f = await createFailedStartFixture(suffix);
      let timestamp = f.input.now();
      f.input.now = () => timestamp;
      try {
        const running = f.store.getTurnById(f.turnId);
        const decided = {
          ...running,
          status: 'failed' as const,
          completedAt: f.input.now(),
          durationMs: running.startedAt
            ? Math.max(0, Date.parse(f.input.now()) - Date.parse(running.startedAt))
            : running.durationMs,
          error: { code: 'worker_governance_turn_failed', message: 'The worker failed.' },
        };
        await publishFixtureTerminal(f, {
          status: decided.status,
          completedAt: decided.completedAt,
          error: decided.error,
        });
        const originalEvent = f.store
          .getTurnEventsForExport(f.turnId)
          .find((event) => event.event === 'turn.completed')!;
        await replaceRetainedEntry(
          f,
          'event',
          `${f.turnId}:${originalEvent.sequence}`,
          writeRetainedV1({
            ...originalEvent,
            data: {
              type: 'turn-completed',
              stopReason: contradiction === 'stop-reason' ? 'aborted' : 'error',
              turn: {
                ...decided,
                ...(contradiction === 'status' ? { status: 'interrupted' as const } : {}),
              },
            },
          })
        );
        const sibling = `z_after_publication_${contradiction}`;
        const siblingWorkspaceId = await createIndependentRecoveryWorkspace(f.coreDb, f.store);
        await f.store.createThread(
          siblingWorkspaceId,
          'Independent worker',
          testEntityId('th', `th_${sibling}`)
        );
        await f.store.createAgentSession({
          id: testEntityId('as', `as_${sibling}`),
          agentId: 'agent_codex_host',
          workspaceId: siblingWorkspaceId,
          threadId: testEntityId('th', `th_${sibling}`),
          status: 'busy',
          message: null,
          environmentPackageSnapshotId: `aepsnap_${testEntityId('tu', `turn_${sibling}`)}_${testEntityId('as', `as_${sibling}`)}`,
          createdAt: f.input.now(),
          updatedAt: f.input.now(),
        });
        await f.store.createTurn(
          siblingWorkspaceId,
          testEntityId('th', `th_${sibling}`),
          'Independent work',
          { kind: 'user', id: LOCAL_USER_ID },
          null,
          {
            turnId: testEntityId('tu', `turn_${sibling}`),
            agentId: 'agent_codex_host',
            agentSessionId: testEntityId('as', `as_${sibling}`),
            status: 'running',
            executorKind: 'worker',
          }
        );
        dispatchLease(
          f.coreDb,
          sibling,
          undefined,
          false,
          undefined,
          undefined,
          undefined,
          undefined,
          siblingWorkspaceId
        );
        const siblingWorkspace = openWorkspaceDb(f.dataRoot, siblingWorkspaceId);
        try {
          await recordTestAgentEnvironmentPackage(siblingWorkspace, {
            suffix: sibling,
            workspaceInputIds: [],
          });
        } finally {
          siblingWorkspace.sqlite.close();
        }
        await admitFixtureJournal(f.coreDb, f.store, sibling);
        await recordBackendSession(f.coreDb, sibling, 'launching', undefined, true);
        const siblingAttemptId = testEntityId('attempt', `lease_${sibling}`);
        beginOwnedAttemptCloseout(f.coreDb, {
          attemptId: siblingAttemptId,
          firstTerminalCause: 'turn-start-failed',
          outcome: 'failed',
        });
        await acknowledgeFixturePhysicalCleanup(
          f.coreDb,
          siblingAttemptId,
          '2026-07-05T00:00:07.000Z'
        );
        expect(
          observeExecutionAttempts(f.coreDb)
            .filter((attempt) => attempt.phase !== 'closed')
            .map((attempt) => attempt.turn_id)
            .sort()
        ).toEqual([testEntityId('tu', `turn_${sibling}`)]);
        expect(
          attempts.requireSchedulerExecutionAttempt(
            f.coreDb,
            testEntityId('attempt', `lease_${suffix}`)
          )
        ).toMatchObject({
          phase: 'closed',
          fenceRef: `self-check:${testEntityId('attempt', `lease_${suffix}`)}`,
        });
        const store = new FsStore({ dataRoot: f.dataRoot });
        const before = store.getTurnById(f.turnId);
        const session = store.getAgentSession(f.agentSessionId);
        const events = store.getTurnEventsForExport(f.turnId);
        const publication = store
          .getTurnEvents(f.turnId)
          .find((event) => event.event === 'turn.completed');
        if (publication?.data.type !== 'turn-completed')
          throw new Error('Missing contradictory snapshot.');
        const differingFields = Object.keys(before).filter(
          (key) =>
            !isDeepStrictEqual(
              before[key as keyof typeof before],
              publication.data.turn[key as keyof typeof before]
            )
        );
        expect(differingFields).toEqual(contradiction === 'stop-reason' ? [] : ['status']);
        const input = { ...f.input, store, cleanupBackendSession: vi.fn(async () => {}) };
        const completedAt = '2026-10-03T00:01:00.000Z';
        for (let pass = 0; pass < 2; pass += 1) {
          timestamp = new Date(Date.parse(timestamp) + 60_000).toISOString();
          await expect(drainTestRecovery(f.coreDb, input)).rejects.toSatisfy((error: unknown) =>
            hasRecoveryFailure(
              error,
              'recovery_required: Failed-start terminal publication contradicts its decided Turn.'
            )
          );
          const durable = new FsStore({ dataRoot: f.dataRoot });
          expect(durable.getTurnById(f.turnId)).toEqual(before);
          expect(durable.getAgentSession(f.agentSessionId)).toEqual(session);
          expect(durable.getTurnEventsForExport(f.turnId)).toEqual(events);
          expect(
            observeExecutionAttempts(f.coreDb).find(
              (attempt) => attempt.attempt_id === testEntityId('attempt', `lease_${sibling}`)
            )?.phase
          ).toBe('closed');
          expect(
            readAdmittedTestNanoHost(f.coreDb, (sqlite) =>
              getWorkerBackendSession({ sqlite }, testEntityId('attempt', `lease_${sibling}`))
            )?.state
          ).toBe('cleaned');
          expect(durable.getTurnById(testEntityId('tu', `turn_${sibling}`))).toMatchObject({
            status: 'failed',
            completedAt,
            error: { code: 'worker_governance_turn_failed' },
          });
          expect(durable.getAgentSession(testEntityId('as', `as_${sibling}`))).toMatchObject({
            status: 'failed',
            updatedAt: completedAt,
          });
          expect(
            durable
              .getTurnEvents(testEntityId('tu', `turn_${sibling}`))
              .filter((event) => event.event === 'turn.completed')
          ).toHaveLength(1);
        }
        expect(input.cleanupBackendSession).not.toHaveBeenCalled();
      } finally {
        f.coreDb.sqlite.close();
      }
    }
  );

  it('settles unknown delivery and admits an Assistant conversation without claiming worker continuity', async () => {
    const f = await createFailedStartFixture('unknown_outcome', true);
    try {
      await recoverTestStartup(f.coreDb, f.input);
      expect(f.store.getTurnById(f.turnId).status).toBe('running');
      await drainTestRecovery(f.coreDb, f.input);
      expect(f.store.getTurnById(f.turnId)).toMatchObject({
        status: 'failed',
        completedAt: f.input.now(),
        error: { code: 'delivery_unknown' },
      });
      // Failed is the existing AgentSession owner's terminal, non-reusable closure.
      expect(f.store.getAgentSession(f.agentSessionId).status).toBe('failed');
      const db = openWorkspaceDb(f.dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
      expect(readPendingRequest(db.sqlite, 'input_unknown_outcome')).toMatchObject({
        delivery: 'delivery-unknown',
        deliveryTurnId: f.turnId,
      });
      db.sqlite.close();
      expect(
        f.store
          .listThreadTurns('ws_00000000-0000-7000-8000-000000000001', f.threadId)
          .every((turn) =>
            ['completed', 'failed', 'cancelled', 'interrupted'].includes(turn.status)
          )
      ).toBe(true);
      // This case continues the original shared Thread after worker recovery, without reusing its session.
      await retainSharedAssistantTurn(
        f.store,
        'ws_00000000-0000-7000-8000-000000000001',
        f.threadId,
        LOCAL_USER_ID
      );
      const assistantStore = await createTestServerWorkStore(f.coreDb);
      const executor = new SimulatedTurnExecutor({ coreDb: f.coreDb });
      const createResponses = vi.fn<PiAiGatewayClient['createResponses']>().mockResolvedValue({
        id: 'response_recovered_thread',
        object: 'response',
        status: 'completed',
        model: 'openai/gpt-5.2',
        output: [
          {
            type: 'message',
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text: 'Fresh conversation admitted.' }],
          },
        ],
      });
      const app = createApp(
        await confirmContextDefaultsForApp({
          coreDb: f.coreDb,
          dataRoot: f.dataRoot,
          store: assistantStore,
          turnExecutor: executor,
          agentManifests: [createTestAgentSetup().manifest],
          gatewayConfig: createTestGatewayConfig(),
          llmPiAiClient: asPiAiGatewayClientDouble({
            createResponses,
          }),
          providerRegistry: new ProviderRegistry([
            {
              displayName: 'Fixture',
              id: 'agent-openrouter',
              kind: 'local',
              models: ['openai/gpt-5.2'],
            },
          ]),
        })
      );
      const response = await app.request(
        ...operationRequest(
          'conversation.submit',
          { workspaceId: 'ws_00000000-0000-7000-8000-000000000001', threadId: f.threadId },
          {
            body: JSON.stringify({
              requestId: '00000000-0000-4000-8000-000000000179',
              targetRef: 'internal-role:assistant',
              input: 'Continue with a fresh task.',
            }),
          }
        )
      );
      const body = await response.json();
      expect(response.status, JSON.stringify(body)).toBe(200);
      expect(createResponses).toHaveBeenCalledOnce();
      expect(body).toMatchObject({
        receivingWorkspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        receivingThreadId: f.threadId,
        turn: {
          owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
          threadId: f.threadId,
          triggerActor: { kind: 'user', id: LOCAL_USER_ID },
        },
      });
      expect(body.turn.id).not.toBe(f.turnId);
      expect(body.turn.agentSessionId).not.toBe(f.agentSessionId);
      expect(f.store.getTurnById(body.turn.id).threadId).toBe(f.threadId);
      await recoverPendingRequestsAtBoot(f.store, f.pending);
      expect(f.workerDelivery.startTurn).not.toHaveBeenCalled();
      const after = openWorkspaceDb(f.dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
      expect(readPendingRequest(after.sqlite, 'input_unknown_outcome')?.delivery).toBe(
        'delivery-unknown'
      );
      after.sqlite.close();
    } finally {
      f.coreDb.sqlite.close();
    }
  });

  it('rejects a queued originating admission before changing outcome delivery or product state', async () => {
    const f = await createFailedStartFixture('queued_admission', true, false);
    f.coreDb.sqlite
      .prepare("UPDATE scheduler_admission_entries SET status = 'queued' WHERE turn_id = ?")
      .run(f.turnId);
    const turn = f.store.getTurnById(f.turnId);
    const session = f.store.getAgentSession(f.agentSessionId);
    const events = f.store.getTurnEvents(f.turnId);
    const admission = f.coreDb.sqlite
      .prepare('SELECT * FROM scheduler_admission_entries WHERE turn_id = ?')
      .get(f.turnId);
    const db = openWorkspaceDb(f.dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
    const delivery = readPendingRequest(db.sqlite, 'input_queued_admission');
    db.sqlite.close();
    try {
      await expect(runRestartRecoveryThroughMaintenance(f.coreDb, f.input)).rejects.toSatisfy(
        (error: unknown) => hasRecoveryFailure(error, /recovery_required/)
      );
      expect(f.store.getTurnById(f.turnId)).toEqual(turn);
      expect(f.store.getAgentSession(f.agentSessionId)).toEqual(session);
      expect(f.store.getTurnEvents(f.turnId)).toEqual(events);
      expect(
        f.coreDb.sqlite
          .prepare('SELECT * FROM scheduler_admission_entries WHERE turn_id = ?')
          .get(f.turnId)
      ).toEqual(admission);
      const after = openWorkspaceDb(f.dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
      expect(readPendingRequest(after.sqlite, 'input_queued_admission')).toEqual(delivery);
      after.sqlite.close();
      expect(f.workerDelivery.startTurn).not.toHaveBeenCalled();
    } finally {
      f.coreDb.sqlite.close();
    }
  });

  it('recovers direct Task admission and successor continuity on the same Thread', async () => {
    const suffix = 'worker_conversation';
    const f = await createFailedStartFixture(suffix, true, false, true, [], 'unlaunched', true);
    await recordBackendSession(f.coreDb, suffix, 'materialized', undefined, 'unlaunched');
    attempts.markSchedulerExecutionAttemptClosing(f.coreDb, {
      attemptId: f.attemptId,
      cause: 'turn-start-failed',
      now: () => '2026-07-05T00:00:08.000Z',
    });
    const setup = createTestAgentSetup();
    await admitTestNativeEnvironmentForRoot(f.coreDb, setup.manifest);
    const siblingWorkspaceId = await createIndependentRecoveryWorkspace(f.coreDb, f.store);
    await prepareReconnectLease(
      f.coreDb,
      'worker_conversation_sibling',
      true,
      undefined,
      undefined,
      siblingWorkspaceId
    );
    const native = await openAdmittedTestNanoHost(f.coreDb);
    const runtime = createConfiguredWorkerLifecycleRuntime({
      env: {},
      coreDb: f.coreDb,
      store: f.store,
      nanoHostRecovery: testNanoHostRecoveryJoins(native),
    });
    const recoveryInput = {
      ...f.input,
      now: () => '2026-07-05T00:01:00.000Z',
      executionBackend: runtime.turnExecutor.executionBackend!,
      releaseRecoveryScopes: runtime.releaseRecoveryScopes,
      cleanupPreparation: fixturePreparationCleanup(f.coreDb),
      restoreBackendSession: async () => {},
    };
    await recoverTestStartup(f.coreDb, recoveryInput);
    const live = requireNanoHostExecutionAttempt(
      f.coreDb,
      testEntityId('attempt', 'lease_worker_conversation_sibling')
    );
    const liveBackend = readAdmittedTestNanoHost(f.coreDb, (sqlite) =>
      getWorkerBackendSession({ sqlite }, live.attemptId)
    );
    expect(liveBackend).not.toBeNull();
    let finishSubmit!: () => void;
    const submitGate = new Promise<void>((resolve) => {
      finishSubmit = resolve;
    });
    let acknowledgeSubmit!: (result: PromiseSettledResult<void>) => void;
    const submitAcknowledgement = new Promise<PromiseSettledResult<void>>((resolve) => {
      acknowledgeSubmit = resolve;
    });
    const executionBackend = new SimulatedTurnExecutor({ coreDb: f.coreDb });
    const backend: WorkerGovernanceBackend = {
      id: executionBackend.id,
      submit: vi.fn(async (input) => {
        const accepted = await Promise.resolve()
          .then(() => {
            const attempt = attempts.requireSchedulerExecutionAttempt(f.coreDb, input.attemptId);
            seedTestNanoHostWorkerLaunch(
              f.coreDb,
              input.attemptId,
              {
                agentSessionId: attempt.agentSessionId!,
                packageSnapshotId: attempt.inputRef!,
                workerControlTokenHash: 'a'.repeat(64),
                workerInferenceTokenHash: 'b'.repeat(64),
                workerCapabilityTokenHash: 'c'.repeat(64),
              },
              new Date().toISOString()
            );
            return executionBackend.submit(input);
          })
          .catch((error: unknown) => {
            acknowledgeSubmit({ status: 'rejected', reason: error });
            throw error;
          });
        acknowledgeSubmit({ status: 'fulfilled', value: undefined });
        await submitGate;
        return accepted;
      }),
      inspect: vi.fn((input) => executionBackend.inspect(input)),
      cancel: vi.fn((input) => executionBackend.cancel(input)),
      release: vi.fn((input) => executionBackend.release(input)),
      prepareLaunch: vi.fn(async () => undefined),
      describeCapabilities: async () => ({
        capabilities: ['container', 'transcript-sink', 'worker-control'],
        dynamicCapabilities: [],
        kind: 'openshell',
        version: 'test',
      }),
      validatePackage: async () => [],
      planSession: (pkg) => ({
        agentSessionId: pkg.scope.agentSessionId,
        backendKind: 'openshell',
        backendSessionId: testNanoHostBackendSessionId(pkg.scope.turnId),
        deploymentId: testDeploymentId(f.coreDb),
        packageSnapshotId: pkg.snapshotId,
        runtimeTargetId: 'runtime-target-test',
        stagingDirectoryRef: `server/runtime/worker-backend-sessions/${pkg.snapshotId}`,
        transientProviderInstanceId: null,
      }),
      prepareAgentSessionContinuity: vi.fn(async () => 'absent' as const),
      materialize: vi.fn(async (pkg, context) => {
        await context?.beforeMaterialization?.();
        return {
          backendKind: 'openshell',
          backendStatus: {
            gatewayEndpoint: null,
            gatewayName: 'openshell',
            health: 'ready',
            version: 'test',
          },
          command: {
            argv: pkg.runtime.command.argv,
            workingDirectory: pkg.runtime.command.workingDirectory,
          },
          controlMode: pkg.control.mode,
          packageId: pkg.packageId,
          packageSnapshotId: pkg.snapshotId,
          requiredCapabilities: pkg.backend.requiredCapabilities,
          workspaceInputs: pkg.workspace.inputs.map((input) => {
            const sessionWorkspace = (
              pkg.extensions.openkit as {
                sessionWorkspace: {
                  layout: { slots: Array<{ id: string; path: string }> };
                  materialization: { inputs: Array<{ inputId: string; slotId: string }> };
                };
              }
            ).sessionWorkspace;
            const slotId = sessionWorkspace.materialization.inputs.find(
              (entry) => entry.inputId === input.id
            )?.slotId;
            const target = sessionWorkspace.layout.slots.find((slot) => slot.id === slotId)?.path;
            if (!target) throw new Error(`Fixture workspace target missing for ${input.id}.`);
            return { access: input.access, id: input.id, kind: input.kind, target };
          }),
          sandbox: {
            name: testNanoHostBackendSessionId(pkg.scope.turnId),
            source: 'openkit/worker-codex:dev',
            state: 'created',
          },
        };
      }),
      cleanupSession: vi.fn(async () => {}),
      update: async () => [],
      collectEvidence: async () => [],
      collectTranscript: async () => ({ itemsJsonl: '' }),
      collectWorkspaceChanges: async () => [],
    };
    const executor = new WorkerGovernanceTurnExecutor({
      fileAdmission: new FileStorageAdmission(f.coreDb.dataRoot, () => 0n),
      backend,
      coreDb: f.coreDb,
      readNanoHostEnvironment: (query) => native.value.owner.read(query),
      admitNanoHostSubmission: native.value.owner.firstSubmission,
    });
    const prepare = vi.spyOn(executor, 'prepareAgentSessionForTurn');
    const startTurn = executor.startTurn.bind(executor);
    const starts = vi.spyOn(executor, 'startTurn').mockImplementation(async (...args) => {
      try {
        return await startTurn(...args);
      } catch (error) {
        acknowledgeSubmit({ status: 'rejected', reason: error });
        throw error;
      }
    });
    const app = createApp(
      await confirmContextDefaultsForApp({
        coreDb: f.coreDb,
        dataRoot: f.dataRoot,
        store: f.store,
        turnExecutor: executor,
        runtimeConfigManager: createRuntimeConfigManager({
          dataRoot: f.dataRoot,
          initialSnapshot: createInMemoryRuntimeConfigSnapshot({
            dataRoot: f.dataRoot,
            agentManifests: [setup.manifest],
            gatewayConfig: createTestGatewayConfig(),
            providerRegistry: new ProviderRegistry([
              {
                displayName: 'Fixture',
                id: 'agent-openrouter',
                kind: 'local',
                models: ['openai/gpt-5.2'],
              },
            ]),
            workspaceConfigs: [
              {
                workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
                path: join(
                  f.dataRoot,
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
      })
    );
    const submit = (requestId: string) =>
      app.request(
        ...operationRequest(
          'task.start',
          { workspaceId: 'ws_00000000-0000-7000-8000-000000000001', threadId: f.threadId },
          {
            body: JSON.stringify({
              requestId,
              agentId: setup.manifest.id,
              input: 'Implement the bounded recovery follow-up.',
            }),
          }
        )
      );
    try {
      const refused = await submit('00000000-0000-4000-8000-000000000901');
      expect(refused.status, await refused.clone().text()).toBe(409);
      expect(await refused.json()).toMatchObject({
        code: 'thread_busy',
        message: 'Thread already has a nonterminal Turn.',
      });
      expect(prepare).not.toHaveBeenCalled();
      expect(backend.prepareAgentSessionContinuity).not.toHaveBeenCalled();
      expect(starts).not.toHaveBeenCalled();
      await drainTestRecovery(f.coreDb, recoveryInput);
      await drainTestRecovery(f.coreDb, recoveryInput);
      expect(readFixtureScopedReleaseCount(f.coreDb, f.attemptId)).toBe(1);
      expect(f.store.getTurnById(f.turnId)).toMatchObject({
        status: 'failed',
        error: { code: 'delivery_unknown' },
      });
      const admitted = await submit('00000000-0000-4000-8000-000000000902');
      const body = await admitted.json();
      expect(admitted.status, JSON.stringify(body)).toBe(202);
      expect(body).toMatchObject({
        turn: {
          owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
          threadId: f.threadId,
          agentId: setup.manifest.id,
          triggerActor: { kind: 'user', id: LOCAL_USER_ID },
        },
      });
      expect(body.turn.id).not.toBe(f.turnId);
      // Queue acceptance does not acknowledge native start. Observe the receiver before its reply.
      const submitResult = await submitAcknowledgement;
      if (submitResult.status === 'rejected') throw submitResult.reason;
      // Product responses omit private AgentSession lineage; read its durable Turn and lease owners.
      const successorAgentSessionId = f.store.getTurnById(body.turn.id).agentSessionId;
      expect(successorAgentSessionId).toBeTruthy();
      expect(
        f.store.getAgentSession(successorAgentSessionId!),
        JSON.stringify(f.store.getTurnById(body.turn.id).error)
      ).toMatchObject({
        id: successorAgentSessionId,
        status: 'busy',
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: f.threadId,
        agentId: setup.manifest.id,
      });
      expect(successorAgentSessionId).not.toBe(f.agentSessionId);
      expect(backend.prepareAgentSessionContinuity).toHaveBeenCalled();
      expect(starts).toHaveBeenCalledTimes(1);
      expect(backend.submit).toHaveBeenCalledTimes(1);
      expect(backend.materialize).toHaveBeenCalledTimes(1);
      const launchedPackage = vi.mocked(backend.materialize).mock.calls[0]![0];
      expect(launchedPackage.scope).toMatchObject({
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: f.threadId,
        turnId: body.turn.id,
        agentSessionId: successorAgentSessionId,
        requestId: '00000000-0000-4000-8000-000000000902',
      });
      const attempt = observeExecutionAttempts(f.coreDb).find(
        (row) => row.turn_id === body.turn.id
      );
      expect(attempt).toMatchObject({
        agent_session_id: successorAgentSessionId,
        workspace_id: 'ws_00000000-0000-7000-8000-000000000001',
        thread_id: f.threadId,
      });
      const submitted = vi.mocked(backend.submit).mock.calls[0]![0];
      const successor = attempts.requireSchedulerExecutionAttempt(f.coreDb, submitted.attemptId);
      expect(attempt!.attempt_id).toBe(successor.attemptId);
      expect(successor).toMatchObject({
        phase: 'open',
        disposition: 'unknown',
        inputRef: launchedPackage.snapshotId,
        fenceRef: null,
      });
      expect(submitted).toEqual({
        ...attempts.schedulerExecutionCorrelation(successor),
        deadline: successor.deadline,
      });
      expect(backend.cancel).not.toHaveBeenCalled();
      expect(backend.release).not.toHaveBeenCalled();
      expect(backend.prepareLaunch).toHaveBeenCalledTimes(1);
      const launchWorkspaceDb = vi.mocked(backend.prepareLaunch).mock.calls[0]![1];
      expect(launchWorkspaceDb).toMatchObject({
        scope: 'workspace',
        dataRoot: f.dataRoot,
        workspaceId: launchedPackage.scope.workspaceId,
      });
      expect(launchWorkspaceDb.sqlite.name).toBe(
        workspaceDbPath(f.dataRoot, launchedPackage.scope.workspaceId)
      );
      expect(backend.prepareLaunch).toHaveBeenCalledWith(
        await vi.mocked(backend.materialize).mock.results[0]!.value,
        launchWorkspaceDb
      );
      await recoverPendingRequestsAtBoot(f.store, f.pending);
      const db = openWorkspaceDb(f.dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
      expect(readPendingRequest(db.sqlite, 'input_worker_conversation')).toMatchObject({
        delivery: 'delivery-unknown',
        deliveryTurnId: f.turnId,
      });
      expect(
        db.sqlite
          .prepare('SELECT request_id FROM pending_requests WHERE delivery_turn_id = ?')
          .all(body.turn.id)
      ).toEqual([]);
      db.sqlite.close();
      expect(f.workerDelivery.startTurn).not.toHaveBeenCalled();
      // Scheduler 68/103 binds exclusion, deadlines and exact reconnect facts; an inspection's
      // observation timestamp is not liveness authority. Scheduler 111 preserves unrelated residency.
      expect(requireNanoHostExecutionAttempt(f.coreDb, live.attemptId)).toEqual({
        ...live,
        updatedAt: expect.any(String),
      });
      expect(
        readAdmittedTestNanoHost(f.coreDb, (sqlite) =>
          getWorkerBackendSession({ sqlite }, live.attemptId)
        )
      ).toEqual(liveBackend);
    } finally {
      finishSubmit();
      await Promise.allSettled(starts.mock.results.map((result) => result.value));
      await new Promise<void>((resolve) => setImmediate(resolve));
      prepare.mockRestore();
      starts.mockRestore();
      f.coreDb.sqlite.close();
    }
  }, 60_000);

  it.each([true, false])(
    'settles an ordinary failed-start worker with anchored cleanup %s',
    async (anchored) => {
      const f = await createFailedStartFixture(`ordinary_${anchored}`, false, anchored);
      const lifecycleOwner = vi.spyOn(workerTurnFailure, 'terminalizeGovernedWorkerTurn');
      try {
        await runRestartRecoveryThroughMaintenance(f.coreDb, f.input);
        expect(f.store.getTurnById(f.turnId)).toMatchObject({
          status: 'failed',
          error: { code: 'worker_governance_turn_failed' },
        });
        expect(f.store.getAgentSession(f.agentSessionId).status).toBe('failed');
        // Either the admitted product-boundary callback or direct recovery composition may invoke
        // this existing lifecycle owner; invocation count and anchor shape do not decide closeout.
        expect(lifecycleOwner).toHaveBeenCalledWith(
          expect.objectContaining({
            store: f.store,
            turnId: f.turnId,
            agentSessionId: f.agentSessionId,
            outcome: 'failed',
            errorCode: 'worker_governance_turn_failed',
          })
        );
        const terminal = f.store.getTurnById(f.turnId);
        expect(f.store.getTurnEvents(f.turnId)).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
              threadId: f.threadId,
              turnId: f.turnId,
              event: 'turn.completed',
              data: { type: 'turn-completed', stopReason: 'error', turn: terminal },
            }),
            expect.objectContaining({
              event: 'agent.session.updated',
              data: expect.objectContaining({
                type: 'agent-session-updated',
                agentSession: expect.objectContaining({ id: f.agentSessionId, status: 'failed' }),
              }),
            }),
          ])
        );
      } finally {
        lifecycleOwner.mockRestore();
        f.coreDb.sqlite.close();
      }
    }
  );

  it('finishes a crash after the decided delivery failure without replacing its bytes or duplicating publications', async () => {
    const f = await createFailedStartFixture('partial_delivery', true);
    await publishFixtureTerminal(f, {
      status: 'failed',
      completedAt: '2026-10-02T23:59:00.000Z',
      error: { code: 'delivery_unknown', message: 'Outcome delivery could not be proved.' },
    });
    const decided = f.store.getTurnById(f.turnId);
    try {
      await runRestartRecoveryThroughMaintenance(f.coreDb, f.input);
      await drainTestRecovery(f.coreDb, f.input);
      expect(f.store.getTurnById(f.turnId)).toEqual(decided);
      expect(f.store.getAgentSession(f.agentSessionId).status).toBe('failed');
      const events = f.store.getTurnEvents(f.turnId);
      expect(events.filter((event) => event.event === 'turn.completed')).toHaveLength(1);
      expect(events.find((event) => event.event === 'turn.completed')?.data).toMatchObject({
        stopReason: 'error',
        turn: decided,
      });
      expect(events.filter((event) => event.event === 'agent.session.updated')).toHaveLength(1);
    } finally {
      f.coreDb.sqlite.close();
    }
  });

  it.each([
    'package',
    'request',
    'route-token',
    'anchor',
    'runtime-binding',
    'stale-session',
  ] as const)(
    'leaves contradictory %s lineage recovery-required without product writes',
    async (contradiction) => {
      const f = await createFailedStartFixture(
        `contradictory_${contradiction}`,
        false,
        ['package', 'request', 'route-token', 'runtime-binding'].includes(contradiction),
        true,
        [],
        // A Worker route binding contradicts only an anchor that never launched.
        contradiction === 'route-token' ? 'unlaunched' : 'launched'
      );
      if (contradiction === 'package')
        await f.store.updateAgentSession(f.agentSessionId, {
          environmentPackageSnapshotId: 'aepsnap_other',
        });
      if (contradiction === 'request')
        f.coreDb.sqlite
          .prepare('UPDATE scheduler_admission_entries SET request_id = ? WHERE turn_id = ?')
          .run('request_other', f.turnId);
      if (contradiction === 'route-token')
        mutateAdmittedTestNanoHost(f.coreDb, (sqlite) => {
          const changed = sqlite
            .prepare(`UPDATE worker_backend_sessions
            SET worker_route_binding_json = json_set(COALESCE(worker_route_binding_json, '{"version":1}'), '$.control', ?)
            WHERE attempt_id = ?`)
            .run('a'.repeat(64), f.attemptId);
          if (changed.changes !== 1)
            throw new Error('Route fault requires its exact Native anchor.');
        });
      if (contradiction === 'anchor')
        f.coreDb.sqlite
          .prepare(
            "UPDATE scheduler_execution_attempts SET operation_id = 'lost-submission' WHERE turn_id = ?"
          )
          .run(f.turnId);
      if (contradiction === 'stale-session')
        await f.store.updateAgentSession(f.agentSessionId, { stale: true });
      if (contradiction === 'runtime-binding') {
        await seedAdmittedTestNanoHost(f.coreDb, (sqlite) => {
          sqlite
            .prepare(`INSERT INTO sandbox_runtime_records
        (sandbox_runtime_id, runtime_target_id, origin_physical_epoch, sandbox_binding_ref,
         sandbox_integration_binding_ref, sandbox_compatibility_key, image_digest, environment_class,
         max_open_sessions, max_harnesses, max_active_turns, lifecycle_state, health_state, drain_state,
         cleanup_state, created_at, updated_at)
        VALUES ('sandbox_contradictory', 'runtime-target-test', ?, 'sandbox-binding-contradictory',
         'integration-binding-contradictory', ?, ?, 'test', 2, 2, 1, 'open', 'ready', 'accepting', 'unknown', ?, ?)`)
            .run(
              TEST_NANOHOST_PHYSICAL_EPOCH,
              'a'.repeat(64),
              'a'.repeat(64),
              f.input.now(),
              f.input.now()
            );
        });
        await seedAdmittedTestNanoHost(f.coreDb, (sqlite) => {
          sqlite
            .prepare(`INSERT INTO harness_instance_records
        (harness_instance_id, sandbox_runtime_id, harness_binding_ref, harness_compatibility_key,
         runtime_family, adapter_id, adapter_version, protocol_version, capabilities_json, max_open_sessions,
         max_active_turns, open_session_count, active_turn_count, lifecycle_state, drain_state, next_sequence,
         operation_state, created_at, updated_at)
        VALUES ('harness_contradictory', 'sandbox_contradictory', 'harness-binding-contradictory', ?,
         'codex', 'codex', 'test', 1, '[]', 2, 1, 1, 1, 'open', 'accepting', 1, 'idle', ?, ?)`)
            .run('a'.repeat(64), f.input.now(), f.input.now());
        });
        await seedAdmittedTestNanoHost(f.coreDb, (sqlite) => {
          sqlite
            .prepare(`INSERT INTO agent_session_runtime_bindings
      (agent_session_runtime_binding_id, harness_instance_id, agent_session_id, workspace_id, thread_id,
       agent_session_compatibility_key, effective_setup_generation, native_handle_state, lifecycle_state,
       current_turn_id, current_attempt_id, next_turn_sequence, cleanup_state, created_at, updated_at, image_digest)
      VALUES (?, ?, ?, ?, ?, ?, 1, 'absent', 'active', ?, ?, 1, 'unknown', ?, ?, ?)`)
            .run(
              'binding_contradictory',
              'harness_contradictory',
              f.agentSessionId,
              'ws_00000000-0000-7000-8000-000000000001',
              f.threadId,
              'a'.repeat(64),
              f.turnId,
              testEntityId('attempt', `lease_contradictory_${contradiction}`),
              f.input.now(),
              f.input.now(),
              'a'.repeat(64)
            );
        });
      }
      const before = f.store.getTurnById(f.turnId);
      try {
        await expect(runRestartRecoveryThroughMaintenance(f.coreDb, f.input)).rejects.toSatisfy(
          (error: unknown) => hasRecoveryFailure(error, /recovery_required/)
        );
        expect(f.store.getTurnById(f.turnId)).toEqual(before);
        expect(f.store.getAgentSession(f.agentSessionId).status).toBe('busy');
        expect(f.store.getTurnEvents(f.turnId)).toEqual([]);
      } finally {
        f.coreDb.sqlite.close();
      }
    }
  );

  it.each(['session', 'terminal-event'] as const)(
    'retries a real failed %s write after the Turn decision survives a product-store reload',
    async (missing) => {
      const f = await createFailedStartFixture(`write_failure_${missing}`, true);
      if (missing === 'session') {
        // The crash retained the decided Turn before its Session publication; recovery owns that remaining write.
        await publishFixtureTerminal(f, {
          status: 'failed',
          completedAt: f.input.now(),
          error: { code: 'delivery_unknown', message: 'Outcome delivery could not be proved.' },
        });
      }
      const client = getControlStoreWorkerClient();
      const terminal = client.terminal.bind(client);
      const fault =
        missing === 'session'
          ? vi
              .spyOn(client, 'products')
              .mockRejectedValueOnce(new Error('Injected session write failure.'))
          : vi.spyOn(client, 'terminal').mockImplementationOnce(async (...args) => {
              await terminal(...args);
              throw new Error('Injected terminal event failure.');
            });
      try {
        await recoverTestStartup(f.coreDb, f.input);
        await expect(drainTestRecovery(f.coreDb, f.input)).rejects.toSatisfy((error: unknown) =>
          hasRecoveryFailure(
            error,
            /recovery_required: Governed worker turn terminalization encountered partial persistence errors/
          )
        );
        const decided = f.store.getTurnById(f.turnId);
        expect(decided).toMatchObject({ status: 'failed', error: { code: 'delivery_unknown' } });
        fault.mockRestore();
        const restarted = new FsStore({ dataRoot: f.dataRoot });
        const input = { ...f.input, store: restarted };
        await drainTestRecovery(f.coreDb, input);
        await drainTestRecovery(f.coreDb, input);
        expect(restarted.getTurnById(f.turnId)).toEqual(decided);
        expect(restarted.getAgentSession(f.agentSessionId).status).toBe('failed');
        expect(
          restarted.getTurnEvents(f.turnId).filter((event) => event.event === 'turn.completed')
        ).toHaveLength(1);
        expect(
          restarted
            .getTurnEvents(f.turnId)
            .filter((event) => event.event === 'agent.session.updated')
        ).toHaveLength(1);
        expect(f.workerDelivery.startTurn).not.toHaveBeenCalled();
      } finally {
        fault.mockRestore();
        f.coreDb.sqlite.close();
      }
    }
  );

  it('preserves an authoritative typed refusal and proved outcome delivery while repairing publication', async () => {
    const f = await createFailedStartFixture('typed_refusal', true);
    const db = openWorkspaceDb(f.dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
    db.sqlite
      .prepare(
        "UPDATE pending_requests SET delivery = 'delivered', held_result_json = NULL WHERE delivery_turn_id = ?"
      )
      .run(f.turnId);
    const proved = readPendingRequest(db.sqlite, 'input_typed_refusal');
    db.sqlite.close();
    await publishFixtureTerminal(f, {
      status: 'failed',
      completedAt: '2026-10-02T23:59:00.000Z',
      error: { code: 'native_admission_refused', message: 'An authoritative native refusal.' },
    });
    const decided = f.store.getTurnById(f.turnId);
    try {
      await runRestartRecoveryThroughMaintenance(f.coreDb, f.input);
      await drainTestRecovery(f.coreDb, f.input);
      expect(f.store.getTurnById(f.turnId)).toEqual(decided);
      expect(f.store.getAgentSession(f.agentSessionId)).toMatchObject({
        status: 'failed',
        message: decided.error!.message,
      });
      expect(
        f.store.getTurnEvents(f.turnId).filter((event) => event.event === 'turn.completed')
      ).toHaveLength(1);
      const after = openWorkspaceDb(f.dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
      expect(readPendingRequest(after.sqlite, 'input_typed_refusal')).toEqual(proved);
      after.sqlite.close();
      expect(f.workerDelivery.startTurn).not.toHaveBeenCalled();
    } finally {
      f.coreDb.sqlite.close();
    }
  });

  it('preserves a live sibling and its exact awaiting-reconnect attempt', async () => {
    const f = await createFailedStartFixture('beside_live');
    f.input.now = () => '2026-07-05T00:01:00.000Z';
    const workspaceId = await createIndependentRecoveryWorkspace(f.coreDb, f.store);
    await prepareReconnectLease(
      f.coreDb,
      'surviving_sibling',
      true,
      undefined,
      undefined,
      workspaceId
    );
    const live = requireNanoHostExecutionAttempt(
      f.coreDb,
      testEntityId('attempt', 'lease_surviving_sibling')
    );
    try {
      const input = { ...f.input, restoreBackendSession: async () => {} };
      await recoverTestStartup(f.coreDb, input);
      const armed = requireNanoHostExecutionAttempt(f.coreDb, live.attemptId);
      expect(armed).toMatchObject({ phase: 'open', recoveryState: 'awaiting-reconnect' });
      await drainTestRecovery(f.coreDb, input);
      expect(requireNanoHostExecutionAttempt(f.coreDb, live.attemptId)).toEqual({
        ...armed,
        updatedAt: expect.any(String),
      });
      expect(f.store.getTurnById(f.turnId).status).toBe('failed');
    } finally {
      f.coreDb.sqlite.close();
    }
  });

  it.each(['checkpoint', 'accepted-final', 'live-owner'] as const)(
    'leaves an existing %s with its owner',
    async (owner) => {
      const suffix = `existing_${owner}`;
      const f = await createFailedStartFixture(suffix);
      if (owner === 'checkpoint') {
        const db = openWorkspaceDb(f.dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
        db.sqlite
          .prepare(`INSERT INTO worker_turn_checkpoints
        (checkpoint_id, workspace_id, thread_id, turn_id, request_id, request_input_hash, stage, iteration, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 'running_worker', 1, ?, ?)`)
          .run(
            `checkpoint_${suffix}`,
            'ws_00000000-0000-7000-8000-000000000001',
            f.threadId,
            f.turnId,
            fixtureRequestId(`request_${suffix}`),
            'a'.repeat(64),
            f.input.now(),
            f.input.now()
          );
        db.sqlite.close();
      }
      if (owner === 'accepted-final')
        mutateAdmittedTestNanoHost(f.coreDb, (sqlite) =>
          writeWorkerControlAcceptedRecord(
            { sqlite },
            {
              acceptedAt: f.input.now(),
              lineage: {
                agentSessionId: f.agentSessionId,
                packageSnapshotId: `aepsnap_${testEntityId('tu', `turn_${suffix}`)}_${testEntityId('as', `as_${suffix}`)}`,
                requestId: fixtureRequestId(`request_${suffix}`),
                threadId: f.threadId,
                turnId: f.turnId,
                workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
              },
              operation: 'final_status',
              record: { sequence: 1, status: 'completed', stopReason: 'completed' },
              recordKey: '1',
              sandboxBindingRef: `lease-binding:lease_${suffix}`,
              sequence: 1,
            }
          )
        );
      const before = f.store.getTurnById(f.turnId);
      const session = f.store.getAgentSession(f.agentSessionId);
      try {
        const recovery = runRestartRecoveryThroughMaintenance(f.coreDb, {
          ...f.input,
          isTurnExecutionActive: () => owner === 'live-owner',
        });
        if (owner === 'checkpoint')
          await expect(recovery).rejects.toThrow('Native attempt recovery failed');
        else await recovery;
        expect(f.store.getTurnById(f.turnId)).toEqual(before);
        expect(f.store.getAgentSession(f.agentSessionId)).toEqual(session);
        expect(f.store.getTurnEvents(f.turnId)).toEqual([]);
      } finally {
        f.coreDb.sqlite.close();
      }
    }
  );
});

/** Current recovery dependencies supplied by each bounded record fixture. */
type RecoveryFixtureInput = Partial<RunNanoHostAttemptRecoveryInput> &
  Pick<RunNanoHostAttemptRecoveryInput, 'projectRecoveredTurn'>;

/** Supplies the explicit in-process effect owner for record-level restart fixtures. */
function testRecoveryInput(
  coreDb: Awaited<ReturnType<typeof createMigratedCoreDb>>,
  input: Partial<RunNanoHostAttemptRecoveryInput> &
    Pick<RunNanoHostAttemptRecoveryInput, 'projectRecoveredTurn'>
): RunNanoHostAttemptRecoveryInput {
  return {
    executionBackend: new SimulatedTurnExecutor({ coreDb }),
    cleanupBackendSession: async () => {},
    reconcileExecutions: async () => {},
    prepareBackendCleanup: () => false,
    restoreBackendSession: async () => {},
    reconcileAcceptedFinalStatus: async () => {},
    // Boot passes the admitted NanoHost recovery of the same root (index.ts); an explicit input still wins.
    ...bootRecovery(coreDb),
    ...input,
  };
}

/** The Boot recovery selection when this fixture root holds an admitted NanoHost opening. */
function bootRecovery(coreDb: Awaited<ReturnType<typeof createMigratedCoreDb>>) {
  const admittedNanoHostRecovery = testBootNanoHostRecovery(coreDb);
  return admittedNanoHostRecovery ? { admittedNanoHostRecovery } : {};
}

/** Seeds an already-acknowledged deletion through the original Native claim and result writes. */
async function acknowledgeFixturePhysicalCleanup(
  coreDb: ReturnType<typeof openCoreDb>,
  attemptId: string,
  observedAt: string,
  finish = false
) {
  const owner = currentAdmittedTestNanoHostOwner(coreDb);
  const lease = readRetainedNanoHostSubmission(coreDb, attemptId)?.lease;
  if (!owner || !lease) throw new Error('Fixture cleanup needs the original grant and writer.');
  const current = () =>
    readAdmittedTestNanoHost(coreDb, (sqlite) => {
      const { session, proof } = readNanoHostRecoveryLease(sqlite, lease);
      const target = getNanoHostRuntimeTarget({ sqlite }, session.runtimeTargetId);
      if (!target) throw new Error('Fixture cleanup needs its original target.');
      return { lease, expectedSession: session, expectedRecovery: proof, target, observedAt };
    });
  const before = current();
  const retained = before.expectedRecovery.cleanupOccurrence;
  const occurrence =
    retained ??
    prepareNanoHostCleanupOccurrence(before.expectedSession, before.target, 'sandbox.delete');
  if (!retained) {
    const claimed = await owner.classifyRecovery({
      ...before,
      kind: 'transition',
      toState: 'cleanup-pending',
      cleanupOccurrence: occurrence,
    });
    if (claimed.state !== 'ready') throw new Error('Fixture cleanup claim did not commit.');
  }
  const result = await owner.classifyRecovery({
    ...current(),
    kind: 'transition',
    toState: 'physical-cleaned',
    cleanupResult: { kind: 'deleted', requestId: occurrence.deleteRequestId },
  });
  if (result.state !== 'ready') throw new Error('Fixture cleanup result did not commit.');
  if (finish) {
    const { target: _target, ...expected } = current();
    const finished = await owner.classifyRecovery({ ...expected, kind: 'finish-cleanup' });
    if (finished.state !== 'ready') throw new Error('Fixture cleanup did not finish.');
    return finished.value;
  }
  return result.value;
}

/** Exercises the admitted Boot writers and configured lifecycle for the original Native anchor. */
function testClaimedRecovery(
  coreDb: Awaited<ReturnType<typeof createMigratedCoreDb>>,
  nanoHostSessionDispatch?: NanoHostSessionDispatch,
  reconcileAcceptedFinalStatus?: Parameters<typeof testBootNanoHostRecovery>[1],
  store?: FsStore,
  inspectDetachedStorage?: BootNanoHostCleanupOwners['inspectDetachedStorage']
) {
  const owner = currentAdmittedTestNanoHostOwner(coreDb);
  if (!owner) throw new Error('The exact NanoHost opening is absent.');
  const runtime = createConfiguredWorkerLifecycleRuntime({
    env: {},
    coreDb,
    releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
    nanoHostSessionDispatch,
    ...(store ? { store, readRuntimeConfig: () => loadRuntimeConfig(coreDb.dataRoot) } : {}),
    nanoHostRecovery: testNanoHostRecoveryJoins({ value: { owner } }),
  });
  const physical = vi.fn<BootNanoHostCleanupOwners['cleanupClaimedBackendSession']>(
    async (identity, carriage) => {
      if (nanoHostSessionDispatch) return runtime.cleanupClaimedBackendSession(identity, carriage);
      const original = readAdmittedTestNanoHost(coreDb, (sqlite) => {
        const session = getWorkerBackendSessionByPackage({ sqlite }, identity.packageSnapshotId);
        const lease = session && readRetainedNanoHostSubmission(coreDb, session.attemptId)?.lease;
        return lease && readNanoHostRecoveryLease(sqlite, lease);
      });
      const occurrence = original?.proof.cleanupOccurrence;
      if (!occurrence || occurrence.physicalEpoch !== original.session.originPhysicalEpoch)
        throw new Error('The fixture has no exact original Stop claim.');
      carriage.assertCurrent();
      if (carriage.stopOccurrence) {
        expect(carriage.stopOccurrence).toEqual(occurrence);
        const incarnationId = nanoHostIncarnationIdFromBackendSessionId(identity.backendSessionId);
        return {
          kind: 'epoch-fenced',
          proof: {
            ...stockExactStopProof(
              { incarnationId, sandboxId: nanoHostSandboxId(incarnationId) },
              occurrence.physicalEpoch
            ),
            proofKind: 'epoch-fenced',
            observingPhysicalEpoch: carriage.target.physicalEpoch!,
            requestId: occurrence.deleteRequestId,
          },
          observer: carriage.target,
        };
      }
      if (occurrence.firstOperation === 'bridge.close')
        carriage.admit({ kind: 'bridge.close', requestId: occurrence.firstRequestId });
      carriage.admit({ kind: 'sandbox.delete', requestId: occurrence.deleteRequestId });
      return { kind: 'deleted', requestId: occurrence.deleteRequestId };
    }
  );
  const commitOrphanAudit = vi.fn(owner.commitOrphanAudit);
  const retire = vi.fn<BootNanoHostCleanupOwners['commitOrphanRetirement']>((input, audit) =>
    owner.classifyRecovery({ ...input, audit })
  );
  const recovery = bindBootNanoHostAttemptRecovery(
    owner,
    {
      coreDb,
      reconcileAcceptedFinalStatus:
        reconcileAcceptedFinalStatus ?? runtime.reconcileAcceptedFinalStatus,
    },
    {
      isTurnExecutionActive: runtime.isTurnExecutionActive,
      cleanupClaimedBackendSession: physical,
      restoreClaimedCleanupResult: runtime.restoreClaimedCleanupResult,
      inspectIdleCleanup: (identity) => runtime.executionReconciler.inspectIdleCleanup(identity),
      commitPhysicalTransition: (transition, authorize) =>
        owner.classifyRecovery(transition, authorize ? { authorize } : undefined),
      commitOrphanAudit,
      commitOrphanRetirement: retire,
      ...(inspectDetachedStorage ? { inspectDetachedStorage } : {}),
    }
  );
  return {
    owner,
    recovery,
    physical,
    commitOrphanAudit,
    retire,
    runtime,
    input: {
      admittedNanoHostRecovery: { state: 'ready', value: recovery },
      firstClaimedCleanupOperation: runtime.firstClaimedCleanupOperation,
      isTurnExecutionActive: runtime.isTurnExecutionActive,
      restoreBackendSession: runtime.restoreBackendSession,
      cleanupBackendSession: vi.fn(async () => {
        throw new Error('The retired physical callback cannot dispatch.');
      }),
      now: () => '2026-07-05T00:01:00.000Z',
      ...(store
        ? {
            store,
            executionBackend: runtime.turnExecutor.executionBackend!,
            releaseRecoveryScopes: runtime.releaseRecoveryScopes!,
          }
        : {}),
      projectRecoveredTurn: async (subject) => {
        if (!store) return { status: 'failed' as const };
        const admission = requireSchedulerExecutionAttemptAdmissionContext(
          coreDb,
          subject.attemptId
        );
        const result = await terminalizeGovernedWorkerTurn({
          agentSessionId: subject.agentSessionId,
          completedAt: new Date().toISOString(),
          errorCode: 'worker_governance_restart_recovery',
          message: 'Worker interrupted during recovery.',
          outcome: 'interrupted',
          requestId: admission.requestId,
          store,
          turnId: subject.turnId,
        });
        if (result.status !== 'interrupted') throw new Error('Expected the interrupted original.');
        return { status: result.status };
      },
    } satisfies RecoveryFixtureInput,
  };
}

/** Models a definite external deletion after the admitted recovery writer claims the original command. */
function testFixtureClaimedRecovery(coreDb: Awaited<ReturnType<typeof createMigratedCoreDb>>) {
  const boot = testClaimedRecovery(coreDb);
  const physical = boot.physical.getMockImplementation()!;
  const drain: typeof drainTestRecovery = (db, input) => {
    boot.physical.mockImplementation(async (identity, carriage) => {
      await input.cleanupBackendSession?.(identity);
      const session = readAdmittedTestNanoHost(db, (sqlite) =>
        getWorkerBackendSessionByPackage({ sqlite }, identity.packageSnapshotId)
      );
      if (!session) throw new Error('The original cleanup anchor is absent.');
      const { deleteRequestId: requestId } = prepareNanoHostCleanupOccurrence(
        session,
        carriage.target,
        'sandbox.delete'
      );
      carriage.admit({ kind: 'sandbox.delete', requestId });
      return { kind: 'deleted', requestId };
    });
    return drainTestRecovery(db, {
      ...boot.input,
      ...input,
      firstClaimedCleanupOperation: () => 'sandbox.delete',
    });
  };
  const settleFenced: typeof drainTestRecovery = (db, input) => {
    boot.physical.mockImplementation(physical);
    return drainTestRecovery(db, { ...boot.input, ...input });
  };
  return { drain, settleFenced, physical: boot.physical };
}

/** Counts only the completed release for this exact Core execution. */
function readFixtureScopedReleaseCount(coreDb: ReturnType<typeof openCoreDb>, attemptId: string) {
  return (
    coreDb.sqlite
      .prepare(
        "SELECT COUNT(*) AS count FROM control_execution_steps WHERE execution_id=? AND step_id='worker-terminal-release' AND state='completed'"
      )
      .get(attemptId) as { count: number }
  ).count;
}

/** Acknowledges the original delete through the admitted preparation owner. */
function fixturePreparationCleanup(
  coreDb: ReturnType<typeof openCoreDb>
): NonNullable<RunNanoHostAttemptRecoveryInput['cleanupPreparation']> {
  return (attempt, authorize, now, finish) => {
    const owner = currentAdmittedTestNanoHostOwner(coreDb);
    if (!owner) throw new Error('The original preparation owner is unavailable.');
    return cleanupNanoHostPreparation(
      coreDb,
      owner,
      attempt,
      () => 'sandbox.delete',
      async (_identity, carriage) => {
        const requestId = readAdmittedTestNanoHost(
          coreDb,
          (sqlite) => readNanoHostCleanupOnly(sqlite, attempt)?.proof?.occurrence?.deleteRequestId
        );
        if (!requestId) throw new Error('Fixture needs its original preparation delete.');
        carriage.admit({ kind: 'sandbox.delete', requestId });
        return { kind: 'deleted', requestId };
      },
      authorize,
      now,
      finish
    );
  };
}

/** Reports a new authenticated Epoch for the original target with no carried effects. */
async function fenceTestRecoveryEpoch(
  coreDb: Awaited<ReturnType<typeof createMigratedCoreDb>>,
  observedAt = '2026-07-05T00:00:59.000Z',
  physicalEpoch = 'hepoch_019af584-0001-7abc-8123-456789abcdef'
) {
  const owner = currentAdmittedTestNanoHostOwner(coreDb)!;
  const result = owner.readRuntimeTarget('runtime-target-test');
  if (result.state !== 'ready' || !result.value) throw new Error('The original target is absent.');
  const { targetId, identityId, deploymentId } = result.value;
  const coordinate = { targetId, identityId, deploymentId, observedAt };
  const allocated = await transitionTestNativeRuntimeTarget(coreDb, {
    kind: 'allocate',
    ...coordinate,
  });
  return transitionTestNativeRuntimeTarget(coreDb, {
    kind: 'ready',
    ...coordinate,
    connectionGeneration: allocated.connectionGeneration,
    ready: true,
    freshEmpty: true,
    predecessorFenced: true,
    physicalEpoch,
    receiptStoreId: TEST_CREATE_RECEIPT_STORE_ID,
  });
}

/** Readmits the modeled peer that can complete an original same-Epoch Stop. */
function readmitFixtureOriginalEpoch(coreDb: CoreDb) {
  return fenceTestRecoveryEpoch(coreDb, undefined, TEST_NANOHOST_PHYSICAL_EPOCH);
}

/** Exercises the two independent startup owners in the order used by index.ts. */
async function recoverTestStartup(
  coreDb: Awaited<ReturnType<typeof createMigratedCoreDb>>,
  input: Parameters<typeof testRecoveryInput>[1]
) {
  await bootTestNanoHost(coreDb);
  const current = testRecoveryInput(coreDb, input);
  const recovery = await runSchedulerRestartRecovery(coreDb, current);
  const nativeRecovery = await classifyNanoHostAttemptsAfterRestart(coreDb, current);
  return {
    ...recovery,
    failedAttemptIds: [
      ...new Set([...recovery.failedAttemptIds, ...nativeRecovery.failedAttemptIds]),
    ],
  };
}

/** Exercises Generic inspection and then the separate Native post-listener drain. */
async function drainTestRecovery(
  coreDb: Awaited<ReturnType<typeof createMigratedCoreDb>>,
  input: Parameters<typeof testRecoveryInput>[1]
) {
  await bootTestNanoHost(coreDb);
  const current = testRecoveryInput(coreDb, input);
  await runSchedulerRecoveryMaintenance(coreDb, current);
  await runNanoHostAttemptRecoveryMaintenance(coreDb, current);
}

/** Runs startup classification followed by the existing post-listener recovery owners. */
async function runRestartRecoveryThroughMaintenance(
  coreDb: Awaited<ReturnType<typeof createMigratedCoreDb>>,
  input: Parameters<typeof testRecoveryInput>[1]
) {
  const recovery = await recoverTestStartup(coreDb, input);
  await drainTestRecovery(coreDb, input);
  return recovery;
}

/** Records one scheduler-recovery package with an explicit or default trigger actor. */
async function recordTestAgentEnvironmentPackage(
  workspaceDb: ReturnType<typeof openWorkspaceDb>,
  input: {
    readonly suffix: string;
    readonly threadId?: string;
    readonly triggerActor?: ActorRef;
    readonly workspaceInputIds: readonly string[];
  }
): Promise<AgentEnvironmentPackage> {
  const coreDb = openCoreDb(workspaceDb.dataRoot);
  try {
    const setup = createTestAgentSetup();
    await admitTestNativeEnvironmentForRoot(coreDb, setup.manifest);
    const sourceCommit = 'a'.repeat(40);
    const triggerActor = input.triggerActor ?? { kind: 'user' as const, id: LOCAL_USER_ID };
    const environmentPackage = await resolveAgentEnvironmentPackage({
      coreDb,
      captureCoverage: { scope: 'server', value: 'off' },
      agentSetup: setup,
      agentSessionId: testEntityId('as', `as_${input.suffix}`),
      triggerActor,
      backend: { kind: 'openshell' },
      requestId: fixtureRequestId(`request_${input.suffix}`),
      turn: {
        id: testEntityId('tu', `turn_${input.suffix}`),
        owner: { kind: 'workspace', workspaceId: workspaceDb.workspaceId },
        threadId: input.threadId ?? testEntityId('th', `th_${input.suffix}`),
        triggerActor,
        items: [],
        status: 'running',
        error: null,
        configVersion: null,
        startedAt: '2026-07-05T00:00:01.000Z',
        completedAt: null,
        durationMs: null,
      },
      turnInput: `Run ${input.suffix}`,
      workspaceCwd: '/workspace',
      workspaceRoots: input.workspaceInputIds.map((id) => ({
        access: 'read-write' as const,
        id,
        sourceKind: 'remote-git' as const,
        sourceCommit,
        workerPath: `/workspace/${id}`,
      })),
      workspaceSourceRefs: Object.fromEntries(input.workspaceInputIds.map((id) => [id, id])),
      workspaceDataSourceCatalog: {
        schemaVersion: 1,
        requiredFeatures: [],
        extensions: {},
        sources: input.workspaceInputIds.map((id) => ({
          id,
          displayName: id,
          kind: 'git' as const,
          locator: { commit: sourceCommit, url: 'https://example.invalid/recovery.git' },
          access: 'read-write' as const,
          allowedSlotKinds: ['worktree' as const],
          sensitivity: 'internal' as const,
          status: 'active' as const,
          syncHints: {},
          requiredFeatures: [],
          extensions: {},
        })),
      },
    });
    await recordAgentEnvironmentPackageSnapshot(workspaceDb, {
      createdAt: '2026-07-05T00:00:01.000Z',
      environmentPackage,
    });
    return environmentPackage;
  } finally {
    coreDb.sqlite.close();
  }
}

/** An independent writer must not share the held Workspace scope of the original attempt. */
async function createIndependentRecoveryWorkspace(
  coreDb: Awaited<ReturnType<typeof createMigratedCoreDb>>,
  store: FsStore
): Promise<string> {
  const workspace = await store.createWorkspace('Independent recovery');
  recordWorkspaceOwnerMembership({ coreDb, ownerUserId: LOCAL_USER_ID, workspaceId: workspace.id });
  return workspace.id;
}

/** Persists the exact Generic and Native preparation boundary before any acknowledgement. */
function dispatchLease(
  coreDb: Awaited<ReturnType<typeof createMigratedCoreDb>>,
  suffix: string,
  triggerActor: ActorRef = { kind: 'user', id: LOCAL_USER_ID },
  submitted = true,
  nativePrepared = true,
  threadId = testEntityId('th', `th_${suffix}`),
  admittedAt = '2026-07-05T00:00:01.000Z',
  admittedSubmission = false,
  workspaceId = 'ws_00000000-0000-7000-8000-000000000001',
  precedingBusyHistory = false
): void {
  const responsible =
    triggerActor.kind === 'user' ? triggerActor.id : triggerActor.responsibleUserId;
  if (responsible !== LOCAL_USER_ID) {
    const at = Date.parse('2026-07-05T00:00:00.000Z');
    coreDb.sqlite
      .prepare(
        "INSERT OR IGNORE INTO users (id, display_name, email, email_verified, created_at, updated_at, kind, status) VALUES (?, ?, ?, 0, ?, ?, 'human', 'active')"
      )
      .run(responsible, responsible, `${responsible}@restart.invalid`, at, at);
    coreDb.sqlite
      .prepare(
        "INSERT OR IGNORE INTO workspace_members (workspace_id, user_id, status, invitation_id, joined_at, removed_at, revision, created_at, updated_at) VALUES (?, ?, 'active', NULL, ?, NULL, 1, ?, ?)"
      )
      .run(
        workspaceId,
        responsible,
        '2026-07-05T00:00:00.000Z',
        '2026-07-05T00:00:00.000Z',
        '2026-07-05T00:00:00.000Z'
      );
  }
  const turnId = testEntityId('tu', `turn_${suffix}`);
  const entry = createSchedulerAdmissionEntry(coreDb, {
    backendId: 'nanohost',
    triggerActor,
    queueEntryId: `queue_${suffix}`,
    requestId: fixtureRequestId(`request_${suffix}`),
    requestedAgentId: 'agent_codex_host',
    threadId,
    turnId,
    inputRef: schedulerFixtureInput(workspaceId, turnId, `Run ${suffix}`),
    workspaceId,
    now: () => admittedAt,
  });
  if (precedingBusyHistory) recordFixtureBusyAttempts(coreDb, entry, suffix, true);
  if (admittedSubmission) {
    const agentSessionId = testEntityId('as', `as_${suffix}`);
    submitTestNanoHostWorkerLease(
      coreDb,
      entry,
      `lease-binding:lease_${suffix}`,
      {
        agentSessionId,
        packageSnapshotId: `aepsnap_${turnId}_${agentSessionId}`,
        workerControlTokenHash: 'a'.repeat(64),
        workerInferenceTokenHash: 'b'.repeat(64),
        workerCapabilityTokenHash: 'c'.repeat(64),
      },
      {
        attemptId: testEntityId('attempt', `lease_${suffix}`),
        observedAt: new Date(Date.parse(admittedAt) + 1_000).toISOString(),
      }
    );
    return;
  }
  if (!nativePrepared) {
    const attempt = attempts.createSchedulerExecutionAttempt(coreDb, {
      entry,
      attemptId: testEntityId('attempt', `lease_${suffix}`),
      preparationInput: { admission: entry },
      now: () => new Date(Date.parse(admittedAt) + 1_000).toISOString(),
    });
    attempts.bindSchedulerExecutionAttemptSession(coreDb, {
      attemptId: attempt.attemptId,
      agentSessionId: testEntityId('as', `as_${suffix}`),
      now: () => new Date(Date.parse(admittedAt) + 1_000).toISOString(),
    });
  } else {
    const attemptId = testEntityId('attempt', `lease_${suffix}`);
    const observedAt = new Date(Date.parse(admittedAt) + 1_000).toISOString();
    recordTestExecutionAttempt(coreDb, {
      entry,
      attemptId,
      agentSessionId: testEntityId('as', `as_${suffix}`),
      inputRef: `aepsnap_${testEntityId('tu', `turn_${suffix}`)}_${testEntityId('as', `as_${suffix}`)}`,
      bindingRef: `lease-binding:lease_${suffix}`,
      sessionCompatibilityKey: 'sha256:restart-fixture',
      now: () => observedAt,
    });
    // A submitted lease holds the production Core grant (operationId = commandInputHash of the submit).
    if (submitted)
      retainPreparedTestNanoHostSubmission(coreDb, {
        admission: entry,
        attemptId,
        targetId: 'runtime-target-test',
        generation: '1',
        observedAt,
      });
  }
}

/** Returns the non-reversible lease binding for one memory-only reconnect key. */
function reconnectKeyHash(reconnectKey: string): string {
  return createHash('sha256').update(Buffer.from(reconnectKey, 'base64url')).digest('base64url');
}

/**
 * Presents one Worker reconnect heartbeat to the admitted owner, as the Worker control gateway does
 * (`worker-control-gateway.ts` publish): the request lineage, the launch's control-token hash and the
 * hashed process key. Production has no separate adoption step.
 */
async function presentReconnectHeartbeat(
  coreDb: Awaited<ReturnType<typeof createMigratedCoreDb>>,
  input: {
    readonly acceptedAt: string;
    readonly lineage: WorkerControlLineage;
    readonly reconnectKey: string;
    readonly sandboxBindingRef: string;
    readonly workerSequence: number;
  }
) {
  const { value: native } = await openAdmittedTestNanoHost(coreDb);
  return native.owner.workerControlHeartbeat({
    sandboxBindingRef: input.sandboxBindingRef,
    lineage: input.lineage,
    // The launching anchor registered this control-token hash (`recordBackendSession`).
    tokenHash: 'a'.repeat(64),
    payload: {
      acceptedAt: input.acceptedAt,
      reconnectProcessKeyHash: reconnectKeyHash(input.reconnectKey),
      request: {
        schemaVersion: 2,
        lineage: input.lineage,
        operation: 'heartbeat',
        sequence: input.workerSequence,
        body: { status: 'running' },
      },
    },
  });
}

/** Creates one deterministic canonical 256-bit process key for a test worker. */
function reconnectKeyFor(suffix: string): string {
  return createHash('sha256').update(`process-key-${suffix}`).digest('base64url');
}

/**
 * Seeds one anchored worker with optional durable proof that child execution started.
 *
 * @param coreDb Open Core database.
 * @param suffix Stable test identity suffix.
 * @param postLaunch Whether to record the first post-launch heartbeat.
 * @param reconnectKey Memory-only worker process key.
 * @param threadId Original Worker Thread.
 * @param workspaceId Workspace that owns the admission.
 * @param at Translates fixture times to a shared restart clock.
 * @returns Worker lineage and reconnect key.
 */
async function prepareReconnectLease(
  coreDb: Awaited<ReturnType<typeof createMigratedCoreDb>>,
  suffix: string,
  postLaunch = true,
  reconnectKey = reconnectKeyFor(suffix),
  threadId = testEntityId('th', `th_${suffix}`),
  workspaceId?: string,
  at = (timestamp: string) => timestamp
): Promise<{ readonly lineage: WorkerControlLineage; readonly reconnectKey: string }> {
  dispatchLease(
    coreDb,
    suffix,
    undefined,
    false,
    true,
    threadId,
    at('2026-07-05T00:00:01.000Z'),
    false,
    workspaceId
  );
  await recordBackendSession(coreDb, suffix, 'launching', threadId, true, at);
  const attemptId = testEntityId('attempt', `lease_${suffix}`);
  const submitted = attempts.requireSchedulerExecutionAttempt(coreDb, attemptId);
  attempts.acceptSchedulerExecutionObservation(
    coreDb,
    await new SimulatedTurnExecutor({ coreDb }).submit({
      ...attempts.schedulerExecutionCorrelation(submitted),
      deadline: submitted.deadline!,
    })
  );
  seedTestNanoHostHeartbeat(coreDb, {
    heartbeatTimeoutMs: 30_000,
    attemptId: testEntityId('attempt', `lease_${suffix}`),
    now: () => at('2026-07-05T00:00:05.000Z'),
    workerProcessKeyHash: reconnectKeyHash(reconnectKey),
    workerSequence: 0,
  });
  if (postLaunch) {
    seedTestNanoHostHeartbeat(coreDb, {
      heartbeatTimeoutMs: 30_000,
      attemptId: testEntityId('attempt', `lease_${suffix}`),
      now: () => at('2026-07-05T00:00:06.000Z'),
      workerSequence: 1,
    });
  }

  return {
    lineage: {
      agentSessionId: testEntityId('as', `as_${suffix}`),
      packageSnapshotId: `aepsnap_${testEntityId('tu', `turn_${suffix}`)}_${testEntityId('as', `as_${suffix}`)}`,
      requestId: fixtureRequestId(`request_${suffix}`),
      threadId,
      turnId: testEntityId('tu', `turn_${suffix}`),
      workspaceId: submitted.workspaceId,
    },
    reconnectKey,
  };
}

/** Retains the exact Core submit and then loses only its acknowledged Native backend anchor. */
async function loseOriginalBackendAnchor(
  coreDb: Awaited<ReturnType<typeof createMigratedCoreDb>>,
  suffix: string,
  disposition: 'accepted' | 'unknown' = 'unknown'
) {
  dispatchLease(coreDb, suffix, undefined, false);
  await recordBackendSession(coreDb, suffix, 'launching', undefined, true);
  const attemptId = testEntityId('attempt', `lease_${suffix}`);
  const submitted = attempts.requireSchedulerExecutionAttempt(coreDb, attemptId);
  expect(submitted.operationId).toBe(fixtureSubmitOperationId(suffix));
  const retained =
    disposition === 'accepted'
      ? attempts.acceptSchedulerExecutionObservation(
          coreDb,
          await new SimulatedTurnExecutor({ coreDb }).submit({
            ...attempts.schedulerExecutionCorrelation(submitted),
            deadline: submitted.deadline!,
          })
        )
      : submitted;
  expect(retained.disposition).toBe(disposition);
  expect(
    readAdmittedTestNanoHost(coreDb, (sqlite) => getWorkerBackendSession({ sqlite }, attemptId))
  ).toMatchObject({ attemptId, state: 'launching' });
  removeTestNativeWorkerAnchor(coreDb, attemptId);
  expect(
    readAdmittedTestNanoHost(coreDb, (sqlite) => getWorkerBackendSession({ sqlite }, attemptId))
  ).toBeNull();
  return retained;
}

/** The original submit operationId the production grant writer derives for one fixture suffix. */
function fixtureSubmitOperationId(suffix: string): string {
  return commandInputHash({
    attemptId: testEntityId('attempt', `lease_${suffix}`),
    inputRef: `aepsnap_${testEntityId('tu', `turn_${suffix}`)}_${testEntityId('as', `as_${suffix}`)}`,
    operation: 'submit',
  });
}

/** The deployment identity of the Data Root: production placements always carry the layout marker's value. */
function testDeploymentId(coreDb: Awaited<ReturnType<typeof createMigratedCoreDb>>): string {
  return readDataRootLayoutMarker(coreDb.dataRoot).deploymentId;
}

/** Returns one production-shaped NanoHost backend attempt identity for a fixture suffix. */
function testNanoHostBackendSessionId(suffix: string): string {
  const turnId = testEntityId('tu', `turn_${suffix}`);
  const agentSessionId = testEntityId('as', `as_${suffix}`);
  return nanoHostBackendSessionId(
    testEntityId('sbxi', suffix),
    `aepsnap_${turnId}_${agentSessionId}`
  );
}

/** Retains the original submit grant through the production Core grant writer for one fixture attempt. */
function retainFixtureSubmission(
  coreDb: Awaited<ReturnType<typeof createMigratedCoreDb>>,
  attemptId: string,
  observedAt?: string
): void {
  const prepared = attempts.requireSchedulerExecutionAttempt(coreDb, attemptId);
  const admission = requireSchedulerAdmissionEntry(coreDb, prepared.queueEntryId);
  const placement = readAdmittedTestNanoHost(coreDb, (sqlite) => {
    const session = getWorkerBackendSession({ sqlite }, attemptId);
    const target = session && getNanoHostRuntimeTarget({ sqlite }, session.runtimeTargetId);
    if (!session || !target || session.originPhysicalEpoch !== target.physicalEpoch)
      throw new Error('Fixture submission has no original Native placement.');
    return {
      runtimeTargetId: target.targetId,
      identityId: target.identityId,
      deploymentId: session.deploymentId,
      physicalEpoch: session.originPhysicalEpoch,
      connectionGeneration: target.connectionGeneration,
      workspaceId: session.workspaceId,
      threadId: session.threadId,
      agentSessionId: session.agentSessionId,
    };
  });
  retainPreparedTestNanoHostSubmission(coreDb, {
    admission,
    attemptId,
    targetId: placement.runtimeTargetId,
    generation: String(placement.connectionGeneration),
    observedAt: observedAt ?? prepared.createdAt,
    authorityRefs: [admission.queueEntryId, commandInputHash(placement)],
  });
}

/** Records one durable backend anchor and advances it to the requested state. */
async function recordBackendSession(
  coreDb: Awaited<ReturnType<typeof createMigratedCoreDb>>,
  suffix: string,
  state: WorkerBackendSessionState = 'materializing',
  threadId = testEntityId('th', `th_${suffix}`),
  submitAfterAnchor: boolean | 'unlaunched' | 'retired-core-operation' = false,
  at = (timestamp: string) => timestamp
): Promise<void> {
  await recordTestNativeRuntimeTarget(coreDb, 'runtime-target-test', {
    deploymentId: testDeploymentId(coreDb),
    identityId: 'identity-test',
    allocationAt: at('2026-07-05T00:00:00.000Z'),
    readyAt: at('2026-07-05T00:00:01.000Z'),
  });
  const attemptId = testEntityId('attempt', `lease_${suffix}`);
  const { workspaceId } = attempts.requireSchedulerExecutionAttempt(coreDb, attemptId);
  const workspaceDb = openWorkspaceDb(coreDb.dataRoot, workspaceId);
  try {
    applyScopedMigrations(workspaceDb);
    if (
      !listExportableAgentEnvironmentPackageSnapshots(workspaceDb, workspaceId).some(
        (record) =>
          record.snapshotId ===
          `aepsnap_${testEntityId('tu', `turn_${suffix}`)}_${testEntityId('as', `as_${suffix}`)}`
      )
    ) {
      await recordTestAgentEnvironmentPackage(workspaceDb, {
        suffix,
        threadId,
        workspaceInputIds: [],
      });
    }
  } finally {
    workspaceDb.sqlite.close();
  }
  await recordWorkerBackendSessionMaterializing(coreDb, {
    backendLineage: { imageRef: 'openkit/worker-codex:dev', kind: 'reference' },
    backendVersion: '0.0.99',
    identity: {
      agentSessionId: testEntityId('as', `as_${suffix}`),
      backendKind: 'openshell',
      backendSessionId: testNanoHostBackendSessionId(suffix),
      deploymentId: testDeploymentId(coreDb),
      packageSnapshotId: `aepsnap_${testEntityId('tu', `turn_${suffix}`)}_${testEntityId('as', `as_${suffix}`)}`,
      runtimeTargetId: 'runtime-target-test',
      stagingDirectoryRef: `server/runtime/worker-backend-sessions/aepsnap_${testEntityId('tu', `turn_${suffix}`)}_${testEntityId('as', `as_${suffix}`)}`,
      transientProviderInstanceId: null,
    },
    lineage: {
      threadId,
      turnId: testEntityId('tu', `turn_${suffix}`),
      workspaceId,
    },
    now: () => at('2026-07-05T00:00:03.000Z'),
    sandboxBindingRef: `lease-binding:lease_${suffix}`,
  });
  // A launching anchor takes its original submit grant from the production Core grant writer
  // (operationId = commandInputHash of the submit) after its Native handoff, as production does.
  const retainSubmission = () => retainFixtureSubmission(coreDb, attemptId);
  // Production binds the Worker routes with the original submit grant (the launching step below). A
  // submitted anchor that reached cleanup therefore launched first, unless it failed before launch
  // ('unlaunched'); an earlier anchor holds the grant without a Native launch.
  const cleanupPath: WorkerBackendSessionState[] =
    state === 'cleanup-pending'
      ? ['cleanup-pending']
      : state === 'cleanup-failed'
        ? ['cleanup-pending', 'cleanup-failed']
        : state === 'physical-cleaned'
          ? ['cleanup-pending', 'physical-cleaned']
          : state === 'cleaned'
            ? ['cleanup-pending', 'physical-cleaned', 'cleaned']
            : [];
  const launchedFirst = submitAfterAnchor === true && cleanupPath.length > 0;
  if (
    (submitAfterAnchor === true && !launchedFirst && state !== 'launching') ||
    submitAfterAnchor === 'unlaunched'
  )
    retainSubmission();
  // Kept only for seeds whose later sibling attempts share this Workspace: a production grant holds the
  // Workspace scope that no recovery or non-accepted closeout releases (fixtures-7 md, product rows).
  if (submitAfterAnchor === 'retired-core-operation' && state !== 'launching') {
    const prepared = attempts.requireSchedulerExecutionAttempt(coreDb, attemptId);
    attempts.recordSchedulerExecutionOperation(coreDb, {
      attemptId,
      operationId: `operation_${suffix}`,
      submission: true,
      now: () => prepared.createdAt,
    });
  }
  const path: WorkerBackendSessionState[] =
    state === 'materializing'
      ? []
      : state === 'materialized'
        ? ['materialized']
        : state === 'launching' || launchedFirst
          ? ['materialized', 'launching', ...cleanupPath]
          : cleanupPath;
  const { value: native } = await openAdmittedTestNanoHost(coreDb);
  let fromState: WorkerBackendSessionState = 'materializing';
  for (const toState of path) {
    if (toState === 'launching') {
      // Production launches only a submitted anchor whose Native Workspace handoff is complete.
      if (submitAfterAnchor !== true)
        throw new Error('A launching anchor requires its original submission.');
      // The modeled backend has no Workspace handle rows for the owner's handoff gate to verify.
      seedTestNanoHostCompletedWorkspaceHandoff(coreDb, attemptId);
      retainSubmission();
      seedTestNanoHostWorkerLaunch(
        coreDb,
        attemptId,
        {
          agentSessionId: testEntityId('as', `as_${suffix}`),
          packageSnapshotId: `aepsnap_${testEntityId('tu', `turn_${suffix}`)}_${testEntityId('as', `as_${suffix}`)}`,
          workerControlTokenHash: 'a'.repeat(64),
          workerInferenceTokenHash: 'b'.repeat(64),
          workerCapabilityTokenHash: 'c'.repeat(64),
        },
        at('2026-07-05T00:00:07.000Z')
      );
      fromState = toState;
      continue;
    }
    await native.owner.backendSession({
      kind: 'transition',
      fromState,
      attemptId,
      toState,
      observedAt: at('2026-07-05T00:00:07.000Z'),
    });
    fromState = toState;
  }
}

/** Records the production-shaped workspace handoff for one immutable package. */
function recordCanonicalWorkspaceHandoff(
  workspaceDb: ReturnType<typeof openWorkspaceDb>,
  environmentPackage: AgentEnvironmentPackage,
  createdAt: string
): void {
  const coreDb = openCoreDb(workspaceDb.dataRoot);
  let backendSessionId: string;
  try {
    const owner = readAdmittedTestNanoHost(coreDb, (sqlite) =>
      listWorkerBackendSessions({ sqlite })
    ).find(
      (record) =>
        record.agentSessionId === environmentPackage.scope.agentSessionId &&
        record.packageSnapshotId === environmentPackage.snapshotId
    );
    if (!owner) throw new Error('Fixture requires its exact recorded native backend session.');
    backendSessionId = owner.backendSessionId;
  } finally {
    coreDb.sqlite.close();
  }

  const inputSnapshots = recordWorkspaceInputSnapshots(
    workspaceDb,
    buildWorkspaceInputSnapshots({
      backendCapabilities: ['trusted-worker-inference-relay'],
      backendKind: 'openshell',
      createdAt,
      environmentPackage,
    })
  );
  recordWorkspaceMaterializationRecords(
    workspaceDb,
    buildWorkspaceMaterializationRecords({
      createdAt,
      inputSnapshots,
      materialization: {
        backendKind: 'openshell',
        backendStatus: { health: 'ready', version: '0.0.99' },
        packageSnapshotId: environmentPackage.snapshotId,
        requiredCapabilities: environmentPackage.backend.requiredCapabilities,
        sandbox: {
          name: backendSessionId,
          state: 'created',
        },
        workspaceInputs: environmentPackage.workspace.inputs.map((input) => ({
          id: input.id,
          target: input.target,
        })),
      },
    })
  );
}

/** Resolves actual retained recovery records through the existing human decision owner. */
function abandonRetainedWorkspaceRecovery(
  workspaceDb: ReturnType<typeof openWorkspaceDb>,
  decidedAt: string
): void {
  // Workspace Synchronization 582–592 requires exact evidence evaluation before teardown;
  // 608 permits a terminal human decision to authorize teardown of the retained backend.
  const handles = listBackendWorkspaceHandles(
    workspaceDb,
    'ws_00000000-0000-7000-8000-000000000001'
  );
  expect(handles.length).toBeGreaterThan(0);
  const records = listWorkspaceReconciliationRecords(
    workspaceDb,
    'ws_00000000-0000-7000-8000-000000000001'
  );
  for (const handle of handles) {
    expect(handle.cleanupStatus).toBe('pending');
    expect(records).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          affectedRecordIds: expect.arrayContaining([handle.id, handle.materializationRecordId]),
          stateAfter: 'requires-human',
          retentionDecision: 'retain-backend',
          finishedAt: null,
        }),
      ])
    );
  }
  for (const record of records.filter((candidate) =>
    handles.some((handle) => candidate.affectedRecordIds.includes(handle.id))
  )) {
    expect(record.requiredHumanDecision).toBeTruthy();
    expect(
      resolveWorkspaceReconciliationRecord({
        workspaceDb,
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        reconciliationRecordId: record.id,
        decision: 'abandon',
        decidedAt,
      })
    ).toMatchObject({
      stateBefore: 'requires-human',
      stateAfter: 'unrecoverable',
      retentionDecision: 'teardown-backend',
      requiredHumanDecision: null,
      finishedAt: decidedAt,
    });
  }
}

/** Executor that fails if a recovered admission is dispatched again. */
class RejectRecoveredTurnExecutor implements TurnExecutor {
  public readonly capabilities = {
    approvals: false,
    artifacts: false,
    interrupts: false,
    questions: false,
    workspaceConfig: false,
    workspaceKnowledgeEditing: false,
  };
  public readonly eventFamilies = ['turn.started'] as const;
  public readonly itemTypes = ['status'] as const;
  public readonly calls: string[] = [];

  /** Records the forbidden redispatch before failing the test. */
  public async startTurn(_store: FsStore, turnId: string): Promise<void> {
    this.calls.push(turnId);
    throw new Error(`Recovered turn was dispatched again: ${turnId}`);
  }

  /** No-op because restart recovery never invokes commands. */
  public async interruptTurn(): Promise<void> {}
}

/**
 * Seeds a launched anchor whose Workspace handoff rows were never published (the modeled backend
 * completes the Native handoff marker before launch, as production orders it; no Workspace rows exist).
 */
async function createHeldHandoffFixture(
  suffix: string,
  fenced: boolean,
  anchorState: 'launching' | 'physical-cleaned' | 'unpublished' = 'launching'
) {
  const f = await createFailedStartFixture(
    suffix,
    false,
    false,
    true,
    ['source'],
    'launched',
    true
  );
  const attemptId = testEntityId('attempt', `lease_${suffix}`);
  const unpublished = anchorState === 'unpublished';
  await recordBackendSession(
    f.coreDb,
    suffix,
    unpublished ? 'materialized' : anchorState,
    undefined,
    unpublished ? 'unlaunched' : true
  );
  // Storage attaches during preparation, through the admitted Native owner while the attempt is still open.
  const { value: nativeStorage } = await openAdmittedTestNanoHost(f.coreDb);
  const storageTarget = readAdmittedTestNanoHost(f.coreDb, (sqlite) =>
    getNanoHostRuntimeTarget({ sqlite }, 'runtime-target-test')
  );
  if (!storageTarget) throw new Error('Fixture requires its recorded RuntimeTarget.');
  const storageOwner: AdmittedWorkerStorageAttachment = {
    attemptId,
    target: storageTarget,
    read: nativeStorage.owner.read,
    write: nativeStorage.owner.writeStorageAttachment,
    authorizeContributor: () => true,
    isCurrentAttempt: () =>
      attempts.requireSchedulerExecutionAttempt(f.coreDb, attemptId).phase === 'open',
  };
  const reserved = await createAndReserveWorkerStorageAttachment(
    f.coreDb,
    {
      agentSessionId: f.agentSessionId,
      authorizeContributor: () => true,
      deploymentId: testDeploymentId(f.coreDb),
      runtimeTargetId: 'runtime-target-test',
      threadId: f.threadId,
      workspaceId: workspaceIdForOwner(f.turn.owner),
      purpose: 'work',
      responsibleUserId: LOCAL_USER_ID,
      layout: {
        family: 'openkit-worker',
        gid: 1000,
        uid: 1000,
        version: '1',
        platform: { architecture: 'amd64', os: 'linux' },
        targets: [{ target: '/sandbox' }, { target: '/workspace' }],
        workingDirectory: '/tmp/openkit-bootstrap',
      },
    },
    storageOwner
  );
  const storage = await activateWorkerStorageAttachment(
    f.coreDb,
    {
      attachmentGeneration: reserved.attachmentGeneration,
      expectedRevision: reserved.revision,
      sandboxBindingRef: `lease-binding:lease_${suffix}`,
      storageRef: reserved.storageRef,
      targets: reserved.targets.map((target) => ({ ...target, initialized: true })),
    },
    storageOwner
  );
  if (unpublished) {
    const closing = attempts.markSchedulerExecutionAttemptClosing(f.coreDb, {
      attemptId,
      cause: 'restart-native-recovery',
      now: () => '2026-07-05T00:00:08.000Z',
    });
    const original = readAdmittedTestNanoHost(f.coreDb, (sqlite) =>
      readNanoHostCleanupOnly(sqlite, closing)
    );
    if (!original) throw new Error('Fixture requires its unpublished preparation.');
    const claimed = await nativeStorage.owner.commitCleanupOnly({
      attemptId,
      observationHash: commandInputHash({ attempt: closing, ...original }),
      target: storageTarget,
      observedAt: '2026-07-05T00:00:09.000Z',
      classification: {
        kind: 'claim',
        occurrence: prepareNanoHostCleanupOccurrence(
          original.session,
          storageTarget,
          'sandbox.delete'
        ),
      },
    });
    if (claimed.state !== 'ready')
      throw new Error('Fixture cleanup claim did not commit before the fence.');
  } else {
    // The launched controls retain their original Native reconnect proof.
    f.coreDb.sqlite
      .prepare(`UPDATE scheduler_execution_attempts
    SET phase='closing', terminal_cause='restart-native-recovery'
    WHERE attempt_id=?`)
      .run(attemptId);
    mutateAdmittedTestNanoHost(f.coreDb, (sqlite) => {
      sqlite
        .prepare(`UPDATE worker_backend_sessions
        SET worker_recovery_json = json_set(COALESCE(worker_recovery_json, '{"version":1}'), '$.recoveryState', 'needs-evidence')
        WHERE attempt_id = ?`)
        .run(attemptId);
    });
  }
  await f.store.updateAgentSession(f.agentSessionId, {
    retainedStorage: {
      storageRef: storage.storageRef,
      workSlotRef: storage.contributors[0]!.workSlotRef,
      attachmentGeneration: storage.attachmentGeneration,
    },
  });
  const effects: unknown[] = [];
  let originalStopRequestId: string | undefined;
  const runtime = createConfiguredWorkerLifecycleRuntime({
    releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
    coreDb: f.coreDb,
    store: f.store,
    env: {},
    workerControlGateway: new WorkerControlGateway(),
    ...(unpublished
      ? { nanoHostRecovery: testNanoHostRecoveryJoins({ value: nativeStorage }) }
      : {}),
    nanoHostSessionDispatch: {
      async effect(request) {
        if (
          request.kind === 'sandbox.delete' &&
          originalStopRequestId &&
          request.requestId === originalStopRequestId &&
          request.cleanupCarriage
        ) {
          originalStopRequestId = undefined;
          request.cleanupCarriage.admit({ kind: 'sandbox.delete', requestId: request.requestId });
          (await request.beforeDelivery?.())?.();
          const result = stockExactStopProof(request.input, storageTarget.physicalEpoch!);
          await request.consumeResult?.(result);
          return result;
        }
        effects.push(request);
        throw new Error('No physical delivery is permitted.');
      },
      async poll() {
        return null;
      },
      async result() {},
      async route() {
        throw new Error('No route survives the lost worker.');
      },
    },
  });
  if (fenced) {
    const generation = await transitionTestNativeRuntimeTarget(f.coreDb, {
      kind: 'allocate',
      deploymentId: testDeploymentId(f.coreDb),
      identityId: 'identity-test',
      observedAt: '2026-07-05T00:01:00.000Z',
      targetId: 'runtime-target-test',
    });
    await transitionTestNativeRuntimeTarget(f.coreDb, {
      kind: 'ready',
      connectionGeneration: generation.connectionGeneration,
      deploymentId: generation.deploymentId,
      identityId: generation.identityId,
      targetId: generation.targetId,
      freshEmpty: true,
      predecessorFenced: true,
      ready: true,
      observedAt: '2026-07-05T00:01:01.000Z',
      physicalEpoch: 'hepoch_019af584-0001-7abc-8123-456789abcdef',
      receiptStoreId: TEST_CREATE_RECEIPT_STORE_ID,
    });
  }
  await bootTestNanoHost(f.coreDb);
  const input = testRecoveryInput(f.coreDb, {
    store: f.store,
    executionBackend: runtime.turnExecutor.executionBackend!,
    cleanupBackendSession: runtime.cleanupBackendSession,
    ...(unpublished
      ? {
          cleanupPreparation: runtime.cleanupPreparation,
          releaseRecoveryScopes: runtime.releaseRecoveryScopes,
        }
      : {}),
    now: () => '2026-07-05T00:02:00.000Z',
    projectRecoveredTurn: async (subject) => {
      const result = await terminalizeGovernedWorkerTurn({
        store: f.store,
        turnId: subject.turnId,
        agentSessionId: subject.agentSessionId,
        requestId: fixtureRequestId(`request_${suffix}`),
        completedAt: '2026-07-05T00:02:00.000Z',
        outcome: 'interrupted',
        errorCode: 'worker_governance_restart_recovery',
        message: 'Worker execution was interrupted during scheduler recovery.',
      });
      if (result.status === 'pending' || result.status === 'running')
        throw new Error('Turn remains active.');
      return { status: result.status };
    },
  });
  const acknowledgeOriginalStop = async () => {
    const attempt = attempts.requireSchedulerExecutionAttempt(f.coreDb, attemptId);
    const { original, target } = readAdmittedTestNanoHost(f.coreDb, (sqlite) => ({
      original: readNanoHostCleanupOnly(sqlite, attempt),
      target: getNanoHostRuntimeTarget({ sqlite }, 'runtime-target-test'),
    }));
    const occurrence = original?.proof?.occurrence;
    if (!original || !occurrence || target?.physicalEpoch !== occurrence.physicalEpoch)
      throw new Error('The fixture has no admitted exact Stop in its original Epoch.');
    const { backendKind, ...identity } = original.session;
    if (backendKind !== 'openshell') throw new Error('The fixture has no NanoHost Stop owner.');
    originalStopRequestId = occurrence.deleteRequestId;
    const result = await runtime.cleanupClaimedBackendSession(
      { ...identity, backendKind },
      {
        target,
        cleanupOnly: true,
        captureReadOnly: true,
        assertCurrent() {
          expect(
            readAdmittedTestNanoHost(f.coreDb, (sqlite) => readNanoHostCleanupOnly(sqlite, attempt))
          ).toEqual(original);
        },
        admit: (command) =>
          expect(command).toEqual({
            kind: 'sandbox.delete',
            requestId: occurrence.deleteRequestId,
          }),
      }
    );
    expect(originalStopRequestId).toBeUndefined();
    if (result.kind !== 'deleted') throw new Error('The original Stop did not prove cleanup.');
    const acknowledged = await nativeStorage.owner.commitCleanupOnly({
      attemptId,
      observationHash: commandInputHash({ attempt, ...original }),
      target,
      observedAt: input.now!(),
      classification: { kind: 'result', result },
    });
    expect(acknowledged).toMatchObject({ state: 'ready', value: { state: 'physical-cleaned' } });
  };
  return {
    ...f,
    attemptId,
    input,
    effects,
    storage,
    acknowledgeOriginalStop,
    clock: { now: input.now!() },
  };
}

describe('scheduler restart recovery', () => {
  it.each(['ordinary', 'release-failure'] as const)(
    'FS-CORE T2a settles a lost unpublished handoff from the original Stop receipt: %s',
    async (boundary) => {
      const f = await createHeldHandoffFixture('fs_core_lost_handoff', false, 'unpublished');
      try {
        if (boundary === 'release-failure')
          vi.spyOn(f.input.executionBackend, 'release').mockRejectedValueOnce(
            new Error('Injected lost release acknowledgement.')
          );
        expect(
          readBlockers({
            coreDb: f.coreDb,
            store: f.store,
            workspaceId: workspaceIdForOwner(f.turn.owner),
          })
        ).toContainEqual(expect.objectContaining({ kind: 'worker-attempt' }));
        // First cold cleanup has no original result. The next pass reads the exact Stop receipt.
        await Promise.allSettled([runNanoHostAttemptRecoveryMaintenance(f.coreDb, f.input)]);
        await f.acknowledgeOriginalStop();
        await fenceTestRecoveryEpoch(f.coreDb);
        if (boundary === 'release-failure') {
          await expect(runNanoHostAttemptRecoveryMaintenance(f.coreDb, f.input)).rejects.toSatisfy(
            (error: unknown) => hasRecoveryFailure(error, 'Injected lost release acknowledgement.')
          );
          expect(attempts.requireSchedulerExecutionAttempt(f.coreDb, f.attemptId).phase).toBe(
            'closing'
          );
          expect(
            readAdmittedTestNanoHost(f.coreDb, (sqlite) =>
              getWorkerBackendSession({ sqlite }, f.attemptId)
            )
          ).toMatchObject({
            state: 'cleaned',
            workspaceHandoffState: 'complete',
          });
        }
        await expect(
          runNanoHostAttemptRecoveryMaintenance(f.coreDb, f.input)
        ).resolves.toBeUndefined();
        expect(f.store.getTurnById(f.turnId)).toMatchObject({
          status: 'interrupted',
          error: { code: 'worker_governance_restart_recovery' },
        });
        expect(
          observeAppUpdatePreflight({
            coreDb: f.coreDb,
            store: f.store,
            inflightCommands: new WeakMap(),
          }).state
        ).toBe('idle');
        expect(
          readBlockers({
            coreDb: f.coreDb,
            store: f.store,
            workspaceId: workspaceIdForOwner(f.turn.owner),
          }).filter((blocker) => blocker.kind === 'worker-attempt')
        ).toEqual([]);
        expect(f.effects).toEqual([]);
        expect(
          readAdmittedTestNanoHost(f.coreDb, (sqlite) =>
            getWorkerStorageBinding({ sqlite }, { storageRef: f.storage.storageRef })
          )
        ).toMatchObject({
          state: 'idle',
          storageRef: f.storage.storageRef,
          targets: f.storage.targets,
        });
        expect(f.store.getAgentSession(f.agentSessionId).retainedStorage).toEqual({
          storageRef: f.storage.storageRef,
          workSlotRef: f.storage.contributors[0]!.workSlotRef,
          attachmentGeneration: f.storage.attachmentGeneration,
        });
        await assertRecoveryClosedAndNextTurnAdmitted(f);
      } finally {
        f.coreDb.sqlite.close();
      }
    }
  );

  it.each(['launching', 'physical-cleaned'] as const)(
    'FS-CORE T2a holds an unpublished handoff with %s cleanup while the original Epoch is unfenced',
    async (state) => {
      const f = await createHeldHandoffFixture('fs_core_unfenced_handoff', false, state);
      try {
        const cleanup = vi.spyOn(f.input, 'cleanupBackendSession');
        await runNanoHostAttemptRecoveryMaintenance(f.coreDb, f.input);
        expect(f.store.getTurnById(f.turnId).status).toBe('running');
        expect(requireNanoHostExecutionAttempt(f.coreDb, f.attemptId)).toMatchObject({
          phase: 'closing',
          recoveryState: 'needs-evidence',
        });
        expect(
          readAdmittedTestNanoHost(f.coreDb, (sqlite) =>
            getWorkerBackendSession({ sqlite }, f.attemptId)
          )
        ).toMatchObject({
          state,
          physicalCleanedAt: state === 'physical-cleaned' ? expect.any(String) : null,
          workspaceHandoffState: 'complete',
        });
        expect(cleanup).not.toHaveBeenCalled();
        expect(
          readAdmittedTestNanoHost(f.coreDb, (sqlite) =>
            getWorkerStorageBinding({ sqlite }, { storageRef: f.storage.storageRef })
          )
        ).toEqual(f.storage);
        expect(f.effects).toEqual([]);
      } finally {
        f.coreDb.sqlite.close();
      }
    }
  );

  it('FS-CORE T2a leaves a different backend untouched during native maintenance after listen', async () => {
    const f = await createHeldHandoffFixture('fs_core_other_backend', true);
    try {
      const attempt = attempts.requireSchedulerExecutionAttempt(f.coreDb, f.attemptId);
      const backend = readAdmittedTestNanoHost(f.coreDb, (sqlite) =>
        getWorkerBackendSession({ sqlite }, f.attemptId)
      );
      // The maintenance pass of a different execution backend owns none of this NanoHost attempt.
      const otherBackend = Object.create(f.input.executionBackend, {
        id: { value: 'unavailable-backend' },
      });
      const cleanup = vi.spyOn(f.input, 'cleanupBackendSession');
      await expect(
        runNanoHostAttemptRecoveryMaintenance(f.coreDb, {
          ...f.input,
          executionBackend: otherBackend,
        })
      ).resolves.toBeUndefined();
      expect(attempts.requireSchedulerExecutionAttempt(f.coreDb, f.attemptId)).toEqual(attempt);
      expect(
        readAdmittedTestNanoHost(f.coreDb, (sqlite) =>
          getWorkerBackendSession({ sqlite }, f.attemptId)
        )
      ).toEqual(backend);
      expect(f.store.getTurnById(f.turnId).status).toBe('running');
      expect(cleanup).not.toHaveBeenCalled();
      expect(f.effects).toEqual([]);
    } finally {
      f.coreDb.sqlite.close();
    }
  });

  it('FS-CORE T2a preserves handoff rows published while cleanup acknowledgement is pending', async () => {
    const f = await createHeldHandoffFixture('fs_core_late_handoff', false, 'unpublished');
    const cleanup = f.input.cleanupPreparation;
    if (!cleanup) throw new Error('Fixture requires the admitted preparation cleanup owner.');
    const workspaceId = workspaceIdForOwner(f.turn.owner);
    const original = attempts.requireSchedulerExecutionAttempt(f.coreDb, f.attemptId);
    const readPreparation = () =>
      readAdmittedTestNanoHost(f.coreDb, (sqlite) => readNanoHostCleanupOnly(sqlite, original));
    let published = false;
    let publishedHandles: ReturnType<typeof listBackendWorkspaceHandles> | undefined;
    let publishedMaterializations:
      | ReturnType<typeof listWorkspaceMaterializationRecords>
      | undefined;
    const recoveryInput = {
      ...f.input,
      cleanupPreparation: async (...args: Parameters<typeof cleanup>) => {
        const acknowledged = await cleanup(...args);
        if (
          acknowledged === 'untouched-resident' ||
          acknowledged.state !== 'physical-cleaned' ||
          published ||
          args[3]
        )
          return acknowledged;
        const db = openWorkspaceDb(f.dataRoot, workspaceId);
        try {
          expect(readPreparation()).toMatchObject({
            session: {
              state: 'physical-cleaned',
              workspaceHandoffState: 'pending',
              physicalCleanedAt: expect.any(String),
            },
            proof: { physicalCleanup: { observedAt: acknowledged.physicalCleanedAt } },
          });
          expect(listBackendWorkspaceHandles(db, workspaceId)).toEqual([]);
          expect(listWorkspaceMaterializationRecords(db, workspaceId)).toEqual([]);
          expect(listWorkspaceReconciliationRecords(db, workspaceId)).toEqual([]);
          const pkg = requireAgentEnvironmentPackageSnapshot(
            db,
            db.workspaceId,
            attempts.requireSchedulerExecutionAttempt(f.coreDb, f.attemptId).inputRef!
          ).snapshot;
          recordCanonicalWorkspaceHandoff(db, pkg, '2026-07-05T00:01:59.000Z');
          publishedHandles = listBackendWorkspaceHandles(db, workspaceId);
          publishedMaterializations = listWorkspaceMaterializationRecords(db, workspaceId);
          published = true;
        } finally {
          db.sqlite.close();
        }
        return acknowledged;
      },
    };
    try {
      expect(readPreparation()).toMatchObject({
        session: {
          state: 'cleanup-pending',
          workspaceHandoffState: 'pending',
          physicalCleanedAt: null,
        },
        proof: { occurrence: expect.any(Object) },
      });
      await Promise.allSettled([runNanoHostAttemptRecoveryMaintenance(f.coreDb, recoveryInput)]);
      await f.acknowledgeOriginalStop();
      await runNanoHostAttemptRecoveryMaintenance(f.coreDb, recoveryInput);
      expect(published).toBe(true);
      expect(f.store.getTurnById(f.turnId).status).toBe('interrupted');
      expect(attempts.requireSchedulerExecutionAttempt(f.coreDb, f.attemptId).phase).toBe('closed');
      const db = openWorkspaceDb(f.dataRoot, workspaceIdForOwner(f.turn.owner));
      try {
        expect(listBackendWorkspaceHandles(db, db.workspaceId)).toHaveLength(1);
        expect(listWorkspaceMaterializationRecords(db, db.workspaceId)).toHaveLength(1);
        expect(listWorkspaceReconciliationRecords(db, db.workspaceId)).toContainEqual(
          expect.objectContaining({
            stateAfter: 'requires-human',
            retentionDecision: 'teardown-backend',
          })
        );
        const handles = listBackendWorkspaceHandles(db, db.workspaceId);
        const materializations = listWorkspaceMaterializationRecords(db, db.workspaceId);
        const decisions = listWorkspaceReconciliationRecords(db, db.workspaceId);
        expect(decisions).toHaveLength(1);
        expect(decisions[0]?.affectedRecordIds).toEqual([materializations[0]!.id, handles[0]!.id]);
        const original = attempts.requireSchedulerExecutionAttempt(f.coreDb, f.attemptId);
        const receipt = readAdmittedTestNanoHost(
          f.coreDb,
          (sqlite) => readNanoHostCleanupOnly(sqlite, original)?.proof?.physicalCleanup
        );
        expect(decisions[0]?.backendReachability.checkedAt).toBe(receipt?.observedAt);
        // Only the existing cleanup projection advances the published handles.
        expect(handles).toEqual(
          publishedHandles?.map((handle) => ({
            ...handle,
            cleanupStatus: 'cleaned',
            updatedAt: receipt?.observedAt,
          }))
        );
        expect(materializations).toEqual(publishedMaterializations);
        await runNanoHostAttemptRecoveryMaintenance(f.coreDb, recoveryInput);
        expect(listBackendWorkspaceHandles(db, db.workspaceId)).toEqual(handles);
        expect(listWorkspaceMaterializationRecords(db, db.workspaceId)).toEqual(materializations);
        expect(listWorkspaceReconciliationRecords(db, db.workspaceId)).toEqual(decisions);
      } finally {
        db.sqlite.close();
      }
      expect(f.effects).toEqual([]);
    } finally {
      f.coreDb.sqlite.close();
    }
  });

  it.each(['complete', 'partial'] as const)(
    'FS-CORE T2a retains %s unpublished raw Workspace output after the Epoch fence',
    async (boundary) => {
      const f = await createHeldHandoffFixture(`fs_core_raw_capture_${boundary}`, true);
      try {
        const pkg = attempts.requireSchedulerExecutionAttempt(f.coreDb, f.attemptId).inputRef!;
        const identity = {
          workspaceId: workspaceIdForOwner(f.turn.owner),
          threadId: f.threadId,
          turnId: f.turnId,
          agentSessionId: f.agentSessionId,
          packageSnapshotId: pkg,
          storageRef: f.storage.storageRef,
          workSlot: f.storage.contributors[0]!.workSlotRef,
          attachmentGeneration: f.storage.attachmentGeneration,
          scopeDigest: f.storage.scopeDigest,
          sandboxId: nanoHostSandboxId(testEntityId('sbxi', `fs_core_raw_capture_${boundary}`)),
          collectionId: `release-${createHash('sha256').update(pkg).digest('hex')}`,
        };
        const raw = join(
          f.dataRoot,
          'workspaces',
          identity.workspaceId,
          'evidence/backend/workspace-capture',
          identity.collectionId
        );
        const bytes = Buffer.from('unpublished Workspace output must survive recovery');
        if (boundary === 'complete') {
          const stage = join(f.dataRoot, 'server/runtime/raw-staging');
          mkdirSync(stage, { recursive: true });
          writeFileSync(join(stage, 'complete'), bytes);
          await preserveRawWorkspaceCapture({
            dataRoot: f.dataRoot,
            identity,
            staged: { bytes, path: join(stage, 'complete') },
            admission: new FileStorageAdmission(f.dataRoot, () => 0n),
            result: {
              outcome: 'candidate',
              sha256: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
              byteLength: bytes.length,
              head: { tree: '1'.repeat(40), manifest: '2'.repeat(40) },
              previousHead: { tree: '3'.repeat(40), manifest: '4'.repeat(40) },
              acceptedBase: { tree: '3'.repeat(40), manifest: '4'.repeat(40) },
              unstable: false,
            },
          });
        } else {
          mkdirSync(raw, { recursive: true });
          writeFileSync(join(raw, 'complete'), bytes);
        }
        const cleanup = vi.spyOn(f.input, 'cleanupBackendSession');
        if (boundary === 'complete') {
          await expect(
            runNanoHostAttemptRecoveryMaintenance(f.coreDb, f.input)
          ).resolves.toBeUndefined();
          expect((await readRawWorkspaceCapture(f.dataRoot, identity))?.candidate).toEqual(bytes);
          const db = openWorkspaceDb(f.dataRoot, identity.workspaceId);
          try {
            expect(listWorkspaceReconciliationRecords(db, identity.workspaceId)).toContainEqual(
              expect.objectContaining({
                stateAfter: 'requires-human',
                retentionDecision: 'retain-backend',
              })
            );
            expect(listStoredWorkspaceEvidenceBundles(db, identity.workspaceId)).toContainEqual(
              expect.objectContaining({
                sourceKind: 'workspace-capture-raw',
                contentDigests: [`sha256:${createHash('sha256').update(bytes).digest('hex')}`],
              })
            );
          } finally {
            db.sqlite.close();
          }
        } else {
          await expect(runNanoHostAttemptRecoveryMaintenance(f.coreDb, f.input)).rejects.toThrow(
            'Native attempt recovery failed'
          );
        }
        expect(readFileSync(join(raw, 'complete'))).toEqual(bytes);
        expect(cleanup).not.toHaveBeenCalled();
        expect(f.store.getTurnById(f.turnId).status).toBe('running');
        expect(attempts.requireSchedulerExecutionAttempt(f.coreDb, f.attemptId).phase).toBe(
          'closing'
        );
        expect(
          readAdmittedTestNanoHost(f.coreDb, (sqlite) =>
            getWorkerBackendSession({ sqlite }, f.attemptId)
          )?.physicalCleanedAt
        ).toBeNull();
        expect(
          readAdmittedTestNanoHost(f.coreDb, (sqlite) =>
            getWorkerStorageBinding({ sqlite }, { storageRef: f.storage.storageRef })
          )
        ).toEqual(f.storage);
        expect(f.effects).toEqual([]);
      } finally {
        f.coreDb.sqlite.close();
      }
    }
  );

  async function witnessOriginalCleanupUnknown(state: 'cleanup-pending' | 'cleanup-failed') {
    const coreDb = await createMigratedCoreDb();
    const suffix = 'result_only_unknown_fence';
    const leaseId = testEntityId('attempt', `lease_${suffix}`);
    const runtimeTargetId = 'runtime-target-test';
    const effects: NanoHostSessionEffectRequest[] = [];
    const stopObservations: NanoHostSessionEffectRequest[] = [];
    const observeUnknown: Array<() => Promise<void>> = [];
    const resultOnlyRejectors: Array<(error: Error) => void> = [];
    let resultOnlyRegistrations = 0;
    const cleanupExpectations: unknown[] = [];
    let rejectedResultOnlyRegistrations = 0;
    const sessionDispatch: NanoHostSessionDispatch = {
      async effect(
        requestOrConnection: object,
        carriedRequest?: NanoHostSessionEffectRequest
      ): Promise<unknown> {
        const request = carriedRequest ?? (requestOrConnection as NanoHostSessionEffectRequest);
        if (request.kind === 'sandbox.delete' && request.stopObservation) {
          stopObservations.push(request);
          const { original, observer } = request.stopObservation;
          return {
            state: 'deleted',
            proofKind: 'epoch-fenced',
            incarnationId: request.input.incarnationId,
            sandboxId: request.input.sandboxId,
            originPhysicalEpoch: original.physicalEpoch,
            observingPhysicalEpoch: observer.physicalEpoch,
          };
        }
        effects.push(request);
        return {};
      },
      expectResultOnly(expectations) {
        const [expectation] = expectations;
        if (expectation?.kind !== 'sandbox.delete' || !expectation.consumeUnknown)
          throw new Error('The exact cleanup expectation has no unknown settlement owner.');
        const { consumeResult: _consumeResult, consumeUnknown, ...coordinate } = expectation;
        observeUnknown.push(consumeUnknown);
        cleanupExpectations.push(structuredClone([coordinate]));
        resultOnlyRegistrations += 1;
        const result = new Promise<never>((_, reject) => resultOnlyRejectors.push(reject));
        // Observe the controlled rejection before recovery reaches its awaited cleanup owner.
        void result.catch(() => undefined);
        return result;
      },
      async poll() {
        return null;
      },
      async result() {},
      async route() {
        throw new Error('Unexpected semantic route.');
      },
    };

    const createRuntime = () => testClaimedRecovery(coreDb, sessionDispatch);
    const recoveryInput = (
      fixture: ReturnType<typeof createRuntime>,
      now: () => string
    ): RecoveryFixtureInput => ({ ...fixture.input, now });
    const expectFencedAuthority = () => {
      const backendSession = readAdmittedTestNanoHost(coreDb, (sqlite) =>
        getWorkerBackendSession({ sqlite }, leaseId)
      );
      expect(['cleanup-pending', 'cleanup-failed']).toContain(backendSession?.state);
      expect(backendSession?.physicalCleanedAt).toBeNull();
      expect(['open', 'closing']).toContain(
        observeExecutionAttempts(coreDb).find((attempt) => attempt.attempt_id === leaseId)?.phase
      );

      expect(effects).toEqual([]);
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite
            .prepare(
              `SELECT
               (SELECT COUNT(*) FROM sandbox_runtime_records) AS sandboxes,
               (SELECT COUNT(*) FROM harness_instance_records) AS harnesses,
               (SELECT COUNT(*) FROM agent_session_runtime_bindings) AS bindings`
            )
            .get()
        )
      ).toEqual({ bindings: 0, harnesses: 0, sandboxes: 0 });
    };
    const rejectUnexpectedRegistrations = () => {
      while (rejectedResultOnlyRegistrations < resultOnlyRejectors.length) {
        resultOnlyRejectors[rejectedResultOnlyRegistrations]?.(
          new Error('Old result-only cleanup expectation must not be registered again.')
        );
        rejectedResultOnlyRegistrations += 1;
      }
    };
    const expectMaintenanceFenced = async (input: RecoveryFixtureInput, registrations = 1) => {
      const maintenance = drainTestRecovery(coreDb, input);
      rejectUnexpectedRegistrations();
      await expect(maintenance).rejects.toThrow();
      expect.soft(resultOnlyRegistrations).toBe(registrations);
      expectFencedAuthority();
    };

    try {
      dispatchLease(coreDb, suffix, undefined, false);
      await recordBackendSession(coreDb, suffix, 'launching', undefined, true);
      attempts.markSchedulerExecutionAttemptClosing(coreDb, {
        attemptId: leaseId,
        cause: 'restart-native-recovery',
        now: () => '2026-07-05T00:00:08.000Z',
      });
      const lease = readRetainedNanoHostSubmission(coreDb, leaseId)!.lease;
      const owner = currentAdmittedTestNanoHostOwner(coreDb)!;
      const initial = readAdmittedTestNanoHost(coreDb, (sqlite) => ({
        ...readNanoHostRecoveryLease(sqlite, lease),
        target: getNanoHostRuntimeTarget({ sqlite }, runtimeTargetId)!,
      }));
      const claim = await owner.classifyRecovery({
        kind: 'transition',
        toState: 'cleanup-pending',
        lease,
        target: initial.target,
        expectedSession: initial.session,
        expectedRecovery: initial.proof,
        cleanupOccurrence: prepareNanoHostCleanupOccurrence(
          initial.session,
          initial.target,
          'sandbox.delete'
        ),
        observedAt: '2026-07-05T00:00:09.000Z',
      });
      if (claim.state !== 'ready')
        throw new Error('Fixture original cleanup claim was not acknowledged.');
      if (state === 'cleanup-failed') {
        const pending = readAdmittedTestNanoHost(coreDb, (sqlite) =>
          readNanoHostRecoveryLease(sqlite, lease)
        );
        const failed = await owner.classifyRecovery({
          kind: 'transition',
          toState: 'cleanup-failed',
          lease,
          target: initial.target,
          expectedSession: pending.session,
          expectedRecovery: pending.proof,
          observedAt: '2026-07-05T00:00:10.000Z',
        });
        expect(failed).toMatchObject({ state: 'ready', value: { state: 'cleanup-failed' } });
      }
      expectFencedAuthority();

      const initialRuntime = createRuntime();
      let recoveryTime = '2026-07-05T00:01:00.000Z';
      const initialInput = recoveryInput(initialRuntime, () => recoveryTime);
      await recoverTestStartup(coreDb, initialInput);
      expect(resultOnlyRegistrations).toBe(1);
      const sameCoordinatorReadyAt = '2026-07-05T00:01:01.000Z';
      await transitionTestNativeRuntimeTarget(coreDb, {
        kind: 'ready',
        connectionGeneration: 1,
        deploymentId: testDeploymentId(coreDb),
        freshEmpty: true,
        identityId: 'identity-test',
        observedAt: sameCoordinatorReadyAt,
        physicalEpoch: 'hepoch_019af584-0000-7abc-8123-456789abcdef',
        receiptStoreId: TEST_CREATE_RECEIPT_STORE_ID,
        predecessorFenced: true,
        ready: true,
        targetId: runtimeTargetId,
      });
      recoveryTime = '2026-07-05T00:01:02.000Z';
      await observeUnknown[0]!();
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) => getWorkerBackendSession({ sqlite }, leaseId))
      ).toMatchObject({ state, physicalCleanedAt: null, updatedAt: recoveryTime });
      resultOnlyRejectors[0]?.(
        new Error('NanoHost accepted effect outcome is unknown; successor connection fenced.')
      );
      rejectedResultOnlyRegistrations = 1;
      const initialMaintenance = drainTestRecovery(coreDb, initialInput);
      await expect(initialMaintenance).rejects.toSatisfy((error: unknown) =>
        hasRecoveryFailure(error, /unknown/i)
      );
      expectFencedAuthority();
      const fenceObservedAt = readAdmittedTestNanoHost(coreDb, (sqlite) =>
        getWorkerBackendSession({ sqlite }, leaseId)
      )?.updatedAt;
      if (!fenceObservedAt) {
        throw new Error('Poll-first unknown did not retain a durable backend fence time.');
      }
      expect(fenceObservedAt).toBe(recoveryTime);
      expect(
        readAdmittedTestNanoHost(
          coreDb,
          (sqlite) => readNanoHostRecoveryLease(sqlite, lease).proof.physicalCleanup
        )
      ).toBeUndefined();
      await expectMaintenanceFenced(initialInput);

      await seedAdmittedTestNanoHost(coreDb, (sqlite) => {
        sqlite
          .prepare(
            `UPDATE nanohost_runtime_targets
           SET predecessor_fenced = 1, ready = 1, fresh_empty = 1,
               physical_epoch = ?, observed_at = ?
           WHERE target_id = ?`
          )
          .run(
            TEST_NANOHOST_PHYSICAL_EPOCH,
            new Date(Date.parse(fenceObservedAt) - 1).toISOString(),
            runtimeTargetId
          );
      });
      await expectMaintenanceFenced(initialInput);

      await shutdownControlStoreWorkerClient();
      await openAdmittedTestNanoHost(coreDb);
      const restartedRuntime = createRuntime();
      const restartedInput = recoveryInput(restartedRuntime, () => '2026-07-05T00:01:03.000Z');
      await recoverTestStartup(coreDb, restartedInput);
      expect.soft(resultOnlyRegistrations).toBe(2);
      expect(cleanupExpectations[1]).toEqual(cleanupExpectations[0]);
      await observeUnknown[1]!();
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) => getWorkerBackendSession({ sqlite }, leaseId))
          ?.updatedAt
      ).toBe(fenceObservedAt);
      expectFencedAuthority();

      const successorObservedAt = (offsetMs: number) =>
        new Date(Date.parse(fenceObservedAt) + offsetMs).toISOString();
      const successor = await transitionTestNativeRuntimeTarget(coreDb, {
        kind: 'allocate',
        deploymentId: testDeploymentId(coreDb),
        identityId: 'identity-test',
        observedAt: successorObservedAt(-500),
        targetId: runtimeTargetId,
      });
      const recordSuccessorReady = (offsetMs: number) =>
        transitionTestNativeRuntimeTarget(coreDb, {
          kind: 'ready',
          connectionGeneration: successor.connectionGeneration,
          deploymentId: testDeploymentId(coreDb),
          freshEmpty: true,
          identityId: 'identity-test',
          observedAt: successorObservedAt(offsetMs),
          physicalEpoch: 'hepoch_019af584-0001-7abc-8123-456789abcdef',
          receiptStoreId: TEST_CREATE_RECEIPT_STORE_ID,
          predecessorFenced: true,
          ready: true,
          targetId: runtimeTargetId,
        });
      for (const offsetMs of [-500, 0]) {
        await recordSuccessorReady(offsetMs);
        await expectMaintenanceFenced(restartedInput, 2);
        expect(
          readAdmittedTestNanoHost(
            coreDb,
            (sqlite) => readNanoHostRecoveryLease(sqlite, lease).proof.physicalCleanup
          )
        ).toBeUndefined();
      }
      for (const [predecessorFenced, ready, freshEmpty] of [
        [0, 1, 1],
        [1, 0, 1],
        [1, 1, 0],
      ] as const) {
        // The admitted target writer refuses incomplete readiness. Inject only these reader faults.
        await seedAdmittedTestNanoHost(coreDb, (sqlite) => {
          sqlite
            .prepare(
              `UPDATE nanohost_runtime_targets
               SET predecessor_fenced = ?, ready = ?, fresh_empty = ?,
                   physical_epoch = ?, observed_at = ?
               WHERE target_id = ?`
            )
            .run(
              predecessorFenced,
              ready,
              freshEmpty,
              ready === 1 ? 'hepoch_019af584-0001-7abc-8123-456789abcdef' : null,
              successorObservedAt(1),
              runtimeTargetId
            );
        });
        await expectMaintenanceFenced(restartedInput, 2);
      }

      await recordSuccessorReady(2);
      const finalMaintenance = drainTestRecovery(coreDb, restartedInput);
      rejectUnexpectedRegistrations();
      await expect(finalMaintenance).rejects.toSatisfy((error: unknown) =>
        hasRecoveryFailure(error, 'NanoHost original cleanup outcome is unknown.')
      );

      expect(resultOnlyRegistrations).toBe(2);
      expect(cleanupExpectations).toHaveLength(2);
      expect(cleanupExpectations[1]).toEqual(cleanupExpectations[0]);
      expect(effects).toEqual([]);
      expect(stopObservations).toEqual([
        expect.objectContaining({
          kind: 'sandbox.delete',
          requestId:
            initial.proof.cleanupOccurrence?.deleteRequestId ??
            prepareNanoHostCleanupOccurrence(initial.session, initial.target, 'sandbox.delete')
              .deleteRequestId,
          stopObservation: {
            original: expect.objectContaining({ physicalEpoch: initial.target.physicalEpoch }),
            observer: expect.objectContaining({
              connectionGeneration: successor.connectionGeneration,
              physicalEpoch: 'hepoch_019af584-0001-7abc-8123-456789abcdef',
            }),
          },
        }),
      ]);
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) => getWorkerBackendSession({ sqlite }, leaseId))
      ).toMatchObject({
        state,
      });
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) => getWorkerBackendSession({ sqlite }, leaseId))
          ?.physicalCleanedAt
      ).toBeNull();
      expect(
        observeExecutionAttempts(coreDb).find((attempt) => attempt.attempt_id === leaseId)?.phase
      ).toBe('closing');
    } finally {
      coreDb.sqlite.close();
    }
  }

  it('retains a poll-first unknown fence through a scoped successor Stop observation', () =>
    witnessOriginalCleanupUnknown('cleanup-pending'));
  it('retains the poll-first unknown fence after the original cleanup failed', () =>
    witnessOriginalCleanupUnknown('cleanup-failed'));

  it('requires the exact attempt, backend/package, original process, and next sequence at adoption', async () => {
    for (const mismatch of [
      'none',
      'binding',
      'backend',
      'package',
      'process',
      'sequence',
      'epoch',
    ] as const) {
      const coreDb = await createMigratedCoreDb(false);
      try {
        // These seven isolated adoption variants use only Demo, not a private Quick Chat home.
        await seedDemoWorkspace(createTestStore({ dataRoot: coreDb.dataRoot }));
        recordWorkspaceOwnerMembership({
          coreDb,
          ownerUserId: LOCAL_USER_ID,
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        });
        const suffix = `lineage_${mismatch}`;
        const fixture = await prepareReconnectLease(coreDb, suffix);
        await recoverTestStartup(coreDb, {
          now: () => '2026-07-05T00:01:00.000Z',
          projectRecoveredTurn: async () => ({ status: 'failed' }),
        });
        if (mismatch === 'backend')
          await seedAdmittedTestNanoHost(coreDb, (sqlite) => {
            sqlite
              .prepare('UPDATE worker_backend_sessions SET agent_session_id=? WHERE attempt_id=?')
              .run(testEntityId('as', 'as_other'), testEntityId('attempt', `lease_${suffix}`));
          });
        if (mismatch === 'package')
          await seedAdmittedTestNanoHost(coreDb, (sqlite) => {
            sqlite
              .prepare(
                'UPDATE worker_backend_sessions SET package_snapshot_id=? WHERE attempt_id=?'
              )
              .run('aepsnap_other', testEntityId('attempt', `lease_${suffix}`));
          });
        if (mismatch === 'epoch')
          await seedAdmittedTestNanoHost(coreDb, (sqlite) => {
            sqlite
              .prepare('UPDATE nanohost_runtime_targets SET physical_epoch=?')
              .run('hepoch_019af584-0001-7abc-8123-456789abcdef');
          });
        // Production adopts in the reconnect heartbeat itself (`recordNanoHostRecoveryHeartbeat`).
        const adopt = () =>
          presentReconnectHeartbeat(coreDb, {
            acceptedAt: '2026-07-05T00:01:01.000Z',
            lineage: fixture.lineage,
            reconnectKey: mismatch === 'process' ? reconnectKeyFor('other') : fixture.reconnectKey,
            sandboxBindingRef:
              mismatch === 'binding' ? 'wrong-binding' : `lease-binding:lease_${suffix}`,
            workerSequence: mismatch === 'sequence' ? 3 : 2,
          });
        if (mismatch === 'none') {
          await expect(adopt()).resolves.toMatchObject({
            duplicate: false,
            nextExpectedSequence: 3,
          });
          expect(
            requireNanoHostExecutionAttempt(coreDb, testEntityId('attempt', `lease_${suffix}`))
          ).toMatchObject({
            phase: 'open',
            recoveryState: null,
            lastWorkerSequence: 2,
          });
        } else {
          // The complete Native anchor row (recovery proof included): a refused adoption writes nothing.
          // The backend/package faults make the Core evidence reader refuse, so the row is read directly.
          const nativeAnchor = () =>
            readAdmittedTestNanoHost(coreDb, (sqlite) =>
              sqlite
                .prepare('SELECT * FROM worker_backend_sessions WHERE attempt_id = ?')
                .get(testEntityId('attempt', `lease_${suffix}`))
            );
          const before = nativeAnchor();
          // Keep the original Native domain reasons for backend lineage and process authority.
          // A sanitized writer error leaves those witnesses red while we still check retained state.
          await expect.soft(adopt()).rejects.toMatchObject({
            name: 'ControlStoreWorkerError',
            commit: 'not-committed',
            ...{
              binding: { domain: { code: 'worker_control_unauthorized', status: 401 } },
              backend: {
                domain: {
                  operation: 'worker-control-heartbeat',
                  code: 'worker_control_lease_not_live',
                  message: 'NanoHost recovery has no original native lease.',
                  status: 403,
                },
              },
              package: { domain: { code: 'worker_control_unauthorized', status: 401 } },
              process: {
                domain: {
                  operation: 'worker-control-heartbeat',
                  code: 'worker_control_identity_conflict',
                  message: 'NanoHost heartbeat has no exact reconnect authority.',
                  status: 409,
                },
              },
              sequence: { domain: { code: 'worker_control_sequence_stale', status: 409 } },
              epoch: { domain: { code: 'worker_control_lease_not_live', status: 403 } },
            }[mismatch],
          });
          expect(nativeAnchor()).toEqual(before);
        }
      } finally {
        coreDb.sqlite.close();
      }
    }
  });

  it('fails pre-anchor acquired leases and cancels their admission entries', async () => {
    const coreDb = await createMigratedCoreDb();

    try {
      dispatchLease(coreDb, 'prelaunch', { kind: 'user', id: LOCAL_USER_ID }, false);

      await recoverTestStartup(coreDb, {
        now: () => '2026-07-05T00:01:00.000Z',
        projectRecoveredTurn: async () => ({ status: 'failed' as const }),
      });
      expect(
        observeExecutionAttempts(coreDb).find(
          (attempt) => attempt.attempt_id === testEntityId('attempt', 'lease_prelaunch')
        )?.phase
      ).toBe('closed');
      expect(listQueuedSchedulerAdmissionEntries(coreDb)).toEqual([]);
    } finally {
      coreDb.sqlite.close();
    }
  });

  it.each([true, false])(
    'reports recovery required for a cleaned unused failed-start anchor with a running checkpoint (%s)',
    async (checkpointed) => {
      const suffix = `cleaned_unused_checkpoint_${checkpointed}`;
      const f = await createFailedStartFixture(suffix, false, false, true, ['source']);
      const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        f.coreDb.sqlite
          .prepare("UPDATE scheduler_execution_attempts SET phase = 'open' WHERE attempt_id = ?")
          .run(testEntityId('attempt', `lease_${suffix}`));
        await recordBackendSession(f.coreDb, suffix, 'cleaned');
        f.coreDb.sqlite
          .prepare("UPDATE scheduler_execution_attempts SET phase = 'closed' WHERE attempt_id = ?")
          .run(testEntityId('attempt', `lease_${suffix}`));
        await seedAdmittedTestNanoHost(f.coreDb, (sqlite) => {
          sqlite
            .prepare(
              'UPDATE worker_backend_sessions SET physical_cleaned_at = ? WHERE attempt_id = ?'
            )
            .run('2026-10-08T04:30:35.231Z', testEntityId('attempt', `lease_${suffix}`));
        });
        await f.store.updateAgentSession(f.agentSessionId, { status: 'created' });
        const db = openWorkspaceDb(f.dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
        try {
          expect(
            listBackendWorkspaceHandles(db, 'ws_00000000-0000-7000-8000-000000000001')
          ).toEqual([]);
          expect(
            listWorkspaceMaterializationRecords(db, 'ws_00000000-0000-7000-8000-000000000001')
          ).toEqual([]);
          if (checkpointed)
            db.sqlite
              .prepare(`INSERT INTO worker_turn_checkpoints
            (checkpoint_id, workspace_id, thread_id, turn_id, request_id, request_input_hash,
             stage, iteration, worker_session_id, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, 'running_worker', 1, ?, ?, ?)`)
              .run(
                `checkpoint_${suffix}`,
                'ws_00000000-0000-7000-8000-000000000001',
                f.threadId,
                f.turnId,
                fixtureRequestId(`request_${suffix}`),
                'a'.repeat(64),
                f.agentSessionId,
                f.input.now(),
                f.input.now()
              );
          const checkpoint = db.sqlite.prepare('SELECT * FROM worker_turn_checkpoints').get();
          const anchor = readAdmittedTestNanoHost(f.coreDb, (sqlite) =>
            getWorkerBackendSession({ sqlite }, testEntityId('attempt', `lease_${suffix}`))
          )!;
          const attempt = readTestNativeAttemptEvidence(
            f.coreDb,
            testEntityId('attempt', `lease_${suffix}`)
          );
          const turn = f.store.getTurnById(f.turnId);
          const session = f.store.getAgentSession(f.agentSessionId);
          expect(anchor).toMatchObject({
            state: 'cleaned',
            workspaceHandoffState: 'pending',
            physicalCleanedAt: '2026-10-08T04:30:35.231Z',
          });
          expect(attempt).toMatchObject({
            phase: 'closed',
            disposition: 'not_accepted',
            terminalCause: 'turn-start-failed',
            operationId: null,
            deadline: null,
            outcomeRef: null,
            fenceRef: null,
            lastAcceptedHeartbeatAt: null,
            lastWorkerSequence: null,
            workerProcessKeyHash: null,
            workerControlTokenHash: null,
            workerInferenceTokenHash: null,
            workerCapabilityTokenHash: null,
          });
          expect(session).toMatchObject({ status: 'created', nativeHandleDigest: null });
          expect(turn).toMatchObject({ status: 'running', completedAt: null, error: null });
          expect(
            readAdmittedTestNanoHost(f.coreDb, (sqlite) =>
              sqlite.prepare('SELECT COUNT(*) AS count FROM agent_session_runtime_bindings').get()
            )
          ).toEqual({ count: 0 });
          await transitionTestNativeRuntimeTarget(f.coreDb, {
            kind: 'close',
            targetId: 'runtime-target-test',
            closedGeneration: 1,
            authoritativeGeneration: null,
            observedAt: '2026-10-08T04:30:36.000Z',
          });
          const allocated = await transitionTestNativeRuntimeTarget(f.coreDb, {
            kind: 'allocate',
            deploymentId: testDeploymentId(f.coreDb),
            identityId: 'identity-test',
            observedAt: '2026-10-08T04:30:37.000Z',
            targetId: 'runtime-target-test',
          });
          await transitionTestNativeRuntimeTarget(f.coreDb, {
            kind: 'ready',
            connectionGeneration: allocated.connectionGeneration,
            deploymentId: allocated.deploymentId,
            identityId: allocated.identityId,
            targetId: allocated.targetId,
            freshEmpty: true,
            observedAt: '2026-10-08T04:30:38.000Z',
            physicalEpoch: 'hepoch_019af584-0001-7abc-8123-456789abcdef',
            receiptStoreId: TEST_CREATE_RECEIPT_STORE_ID,
            predecessorFenced: true,
            ready: true,
          });
          const recovery = testRecoveryInput(f.coreDb, {
            ...f.input,
            now: () => '2026-10-08T15:20:00.000Z',
          });
          for (let pass = 0; pass < 6; pass++) {
            const result = await Promise.allSettled([
              runNanoHostAttemptRecoveryMaintenance(f.coreDb, recovery),
            ]);
            expect(f.store.getTurnById(f.turnId).status).toBe(checkpointed ? 'running' : 'failed');
            if (checkpointed) {
              expect(log.mock.calls).toHaveLength(pass + 1);
              expect(JSON.parse(log.mock.calls[pass][0])).toMatchObject({
                severityText: 'WARN',
                body: 'Failed-start product settlement check failed.',
                attributes: {
                  'openkit.error.code': 'scheduler.native_failed_start_recovery_required',
                  'openkit.turn.id': f.turnId,
                  'openkit.attempt.id': attempt.attemptId,
                },
              });
              expect(f.store.getTurnById(f.turnId)).toEqual(turn);
              expect(f.store.getAgentSession(f.agentSessionId)).toEqual(session);
              expect(f.store.getTurnEvents(f.turnId)).toEqual([]);
            } else {
              expect(log).not.toHaveBeenCalled();
              expect(
                f.store.getTurnEvents(f.turnId).filter((event) => event.event === 'turn.completed')
              ).toMatchObject([{ event: 'turn.completed', data: { stopReason: 'error' } }]);
            }
            expect(result[0].status).toBe(checkpointed ? 'rejected' : 'fulfilled');
            if (result[0].status === 'rejected')
              expect(
                hasRecoveryFailure(
                  result[0].reason,
                  'recovery_required: Failed-start nonterminal Turn retains checkpoint-owned closeout.'
                )
              ).toBe(true);
            expect(db.sqlite.prepare('SELECT * FROM worker_turn_checkpoints').get()).toEqual(
              checkpoint
            );
            expect(
              readAdmittedTestNanoHost(f.coreDb, (sqlite) =>
                getWorkerBackendSession({ sqlite }, attempt.attemptId)
              )
            ).toEqual(anchor);
            expect(readTestNativeAttemptEvidence(f.coreDb, attempt.attemptId)).toEqual(attempt);
          }
          expect(f.workerDelivery.startTurn).not.toHaveBeenCalled();
        } finally {
          db.sqlite.close();
        }
      } finally {
        log.mockRestore();
        f.coreDb.sqlite.close();
      }
    }
  );

  it.each([
    { partial: false, workspaceInputIds: [] },
    { partial: true, workspaceInputIds: [] },
    { partial: false, workspaceInputIds: ['source'] },
    { partial: true, workspaceInputIds: ['source'] },
  ])(
    'terminalizes a no-operation failed start and retains its cleanup-failed unused anchor untouched ($partial, $workspaceInputIds)',
    async ({ partial, workspaceInputIds }) => {
      const suffix = `no_effect_cleanup_failure_${partial}_${workspaceInputIds.length}`;
      const f = await createFailedStartFixture(suffix, false, false, true, workspaceInputIds);
      try {
        f.coreDb.sqlite
          .prepare("UPDATE scheduler_execution_attempts SET phase = 'open' WHERE attempt_id = ?")
          .run(testEntityId('attempt', `lease_${suffix}`));
        await recordBackendSession(f.coreDb, suffix, 'cleanup-failed');
        f.coreDb.sqlite
          .prepare("UPDATE scheduler_execution_attempts SET phase = 'closed' WHERE attempt_id = ?")
          .run(testEntityId('attempt', `lease_${suffix}`));
        await f.store.updateAgentSession(f.agentSessionId, { status: 'created' });
        expect({
          attempts: f.coreDb.sqlite
            .prepare('SELECT COUNT(*) FROM scheduler_execution_attempts')
            .pluck()
            .get(),
          ...readAdmittedTestNanoHost(
            f.coreDb,
            (sqlite) =>
              sqlite
                .prepare(`SELECT
          (SELECT COUNT(*) FROM agent_session_runtime_bindings) AS bindings,
          (SELECT COUNT(*) FROM harness_instance_records) AS harnesses,
          (SELECT COUNT(*) FROM sandbox_runtime_records) AS sandboxes`)
                .get() as Record<string, unknown>
          ),
        }).toEqual({ attempts: 1, bindings: 0, harnesses: 0, sandboxes: 0 });
        const anchor = readAdmittedTestNanoHost(f.coreDb, (sqlite) =>
          getWorkerBackendSession({ sqlite }, testEntityId('attempt', `lease_${suffix}`))
        )!;
        const originalAttempt = readTestNativeAttemptEvidence(
          f.coreDb,
          testEntityId('attempt', `lease_${suffix}`)
        );
        expect(anchor).toMatchObject({
          state: 'cleanup-failed',
          workspaceHandoffState: 'pending',
          physicalCleanedAt: null,
        });
        expect(originalAttempt).toMatchObject({
          phase: 'closed',
          disposition: 'not_accepted',
          operationId: null,
          deadline: null,
          lastAcceptedHeartbeatAt: null,
          lastWorkerSequence: null,
          workerProcessKeyHash: null,
          workerControlTokenHash: null,
          workerInferenceTokenHash: null,
          workerCapabilityTokenHash: null,
          terminalCause: 'turn-start-failed',
        });
        await transitionTestNativeRuntimeTarget(f.coreDb, {
          kind: 'close',
          targetId: 'runtime-target-test',
          closedGeneration: 1,
          authoritativeGeneration: null,
          observedAt: '2026-10-08T04:30:00.000Z',
        });
        const allocated = await transitionTestNativeRuntimeTarget(f.coreDb, {
          kind: 'allocate',
          deploymentId: testDeploymentId(f.coreDb),
          identityId: 'identity-test',
          observedAt: '2026-10-08T04:30:01.000Z',
          targetId: 'runtime-target-test',
        });
        await transitionTestNativeRuntimeTarget(f.coreDb, {
          kind: 'ready',
          connectionGeneration: allocated.connectionGeneration,
          deploymentId: allocated.deploymentId,
          identityId: allocated.identityId,
          targetId: allocated.targetId,
          freshEmpty: true,
          observedAt: '2026-10-08T04:30:02.000Z',
          physicalEpoch: 'hepoch_019af584-0001-7abc-8123-456789abcdef',
          receiptStoreId: TEST_CREATE_RECEIPT_STORE_ID,
          predecessorFenced: true,
          ready: true,
        });
        // Keep later work before product admission while the first Turn still owns the Thread.
        const admission = await createTestQueueEntry(f.coreDb, {
          queueEntryId: `queued_${suffix}`,
          backendId: 'nanohost',
          workspaceId: workspaceIdForOwner(f.turn.owner),
          threadId: f.threadId,
          turnId: testEntityId('tu', `queued_${suffix}`),
          requestedAgentId: 'agent_codex_host',
          triggerActor: f.turn.triggerActor,
          text: 'Later queued work',
        });
        expect(() => f.store.getTurnById(admission.turnId)).toThrow();
        if (partial)
          vi.spyOn(f.store, 'emitTurnEvent').mockImplementationOnce(() => {
            throw new Error('Injected partial terminal publication.');
          });
        // An unsubmitted failed-start anchor has no original grant for the orphan census, which skips it
        // (nanohost-attempt-recovery.ts), so cleanup is never attempted and its failed state is retained.
        const unusedAnchorCleanup = vi.fn(async () => {
          throw new Error('Unused anchor cleanup unavailable.');
        });
        const recovery = testRecoveryInput(f.coreDb, {
          ...f.input,
          cleanupBackendSession: unusedAnchorCleanup,
        });
        if (partial)
          await expect(runNanoHostAttemptRecoveryMaintenance(f.coreDb, recovery)).rejects.toSatisfy(
            (error: unknown) =>
              hasRecoveryFailure(
                error,
                'Governed worker turn terminalization encountered partial persistence errors.'
              )
          );
        else
          await expect(
            runNanoHostAttemptRecoveryMaintenance(f.coreDb, recovery)
          ).resolves.toBeUndefined();
        await expect(
          runNanoHostAttemptRecoveryMaintenance(f.coreDb, recovery)
        ).resolves.toBeUndefined();
        expect(unusedAnchorCleanup).not.toHaveBeenCalled();
        expect(
          requireSchedulerExecutionAttemptAdmissionContext(
            f.coreDb,
            testEntityId('attempt', `lease_${suffix}`)
          ).status
        ).toBe('admitted');
        expect(listQueuedSchedulerAdmissionEntries(f.coreDb)).toContainEqual(admission);
        expect(f.store.getTurnById(f.turnId)).toMatchObject({
          status: 'failed',
          error: {
            code: 'worker_governance_turn_failed',
            message: 'The worker attempt failed to start.',
          },
        });
        expect(
          attempts.requireSchedulerExecutionAttempt(
            f.coreDb,
            testEntityId('attempt', `lease_${suffix}`)
          )
        ).toMatchObject({
          phase: 'closed',
          operationId: null,
          terminalCause: 'turn-start-failed',
        });
        expect(() => f.store.getTurnById(admission.turnId)).toThrow();
        expect(
          f.store.getTurnEvents(f.turnId).filter((event) => event.event === 'turn.completed')
        ).toMatchObject([{ data: { stopReason: 'error' } }]);
        expect(new FsStore({ dataRoot: f.dataRoot }).getTurnById(f.turnId)).toEqual(
          f.store.getTurnById(f.turnId)
        );
        const terminal = f.store.getTurnById(f.turnId);
        const session = f.store.getAgentSession(f.agentSessionId);
        const events = f.store.getTurnEvents(f.turnId);
        expect(session.status).toBe('failed');
        expect(
          readAdmittedTestNanoHost(f.coreDb, (sqlite) =>
            getWorkerBackendSession({ sqlite }, testEntityId('attempt', `lease_${suffix}`))
          )
        ).toEqual(anchor);
        expect(
          readTestNativeAttemptEvidence(f.coreDb, testEntityId('attempt', `lease_${suffix}`))
        ).toEqual(originalAttempt);
        f.coreDb.sqlite.close();
        const restartedCore = openCoreDb(f.dataRoot);
        try {
          const restartedStore = new FsStore({ dataRoot: f.dataRoot });
          const restartedInput = testRecoveryInput(restartedCore, {
            ...recovery,
            store: restartedStore,
            executionBackend: new SimulatedTurnExecutor({ coreDb: restartedCore }),
          });
          await recoverTestStartup(restartedCore, restartedInput);
          for (let pass = 0; pass < 6; pass++)
            await expect(drainTestRecovery(restartedCore, restartedInput)).resolves.toBeUndefined();
          expect(unusedAnchorCleanup).not.toHaveBeenCalled();
          expect(restartedStore.getTurnById(f.turnId)).toEqual(terminal);
          expect(restartedStore.getAgentSession(f.agentSessionId)).toEqual(session);
          expect(restartedStore.getTurnEvents(f.turnId)).toEqual(events);
          expect(
            readAdmittedTestNanoHost(restartedCore, (sqlite) =>
              getWorkerBackendSession({ sqlite }, testEntityId('attempt', `lease_${suffix}`))
            )
          ).toEqual(anchor);
          expect(
            readTestNativeAttemptEvidence(restartedCore, testEntityId('attempt', `lease_${suffix}`))
          ).toEqual(originalAttempt);
          expect(() => restartedStore.getTurnById(admission.turnId)).toThrow();
          expect(f.workerDelivery.startTurn).not.toHaveBeenCalled();
        } finally {
          restartedCore.sqlite.close();
        }
      } finally {
        vi.restoreAllMocks();
        f.coreDb.sqlite.close();
      }
    }
  );

  it.each(['materialization', 'handle', 'native-evidence', 'operation', 'accepted'] as const)(
    'refuses unused-anchor failed-start settlement with unproved %s',
    async (proof) => {
      const suffix = `no_effect_unproved_${proof}`;
      const f = await createFailedStartFixture(suffix, false, false, true, ['source']);
      const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        f.coreDb.sqlite
          .prepare("UPDATE scheduler_execution_attempts SET phase = 'open' WHERE attempt_id = ?")
          .run(testEntityId('attempt', `lease_${suffix}`));
        await recordBackendSession(f.coreDb, suffix, 'cleanup-failed');
        f.coreDb.sqlite
          .prepare("UPDATE scheduler_execution_attempts SET phase = 'closed' WHERE attempt_id = ?")
          .run(testEntityId('attempt', `lease_${suffix}`));
        const db = openWorkspaceDb(f.dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
        try {
          if (proof === 'native-evidence')
            mutateAdmittedTestNanoHost(f.coreDb, (sqlite) => {
              sqlite
                .prepare(`UPDATE worker_backend_sessions
                  SET worker_recovery_json = json_set(COALESCE(worker_recovery_json, '{"version":1}'), '$.lastWorkerSequence', 1)
                  WHERE attempt_id = ?`)
                .run(testEntityId('attempt', `lease_${suffix}`));
            });
          else if (proof === 'operation')
            f.coreDb.sqlite
              .prepare(
                'UPDATE scheduler_execution_attempts SET operation_id = ? WHERE attempt_id = ?'
              )
              .run('unproved-operation', testEntityId('attempt', `lease_${suffix}`));
          else if (proof === 'accepted')
            f.coreDb.sqlite
              .prepare(
                "UPDATE scheduler_execution_attempts SET disposition = 'accepted' WHERE attempt_id = ?"
              )
              .run(testEntityId('attempt', `lease_${suffix}`));
          else {
            const pkg = requireAgentEnvironmentPackageSnapshot(
              db,
              'ws_00000000-0000-7000-8000-000000000001',
              `aepsnap_${testEntityId('tu', `turn_${suffix}`)}_${testEntityId('as', `as_${suffix}`)}`
            ).snapshot;
            recordCanonicalWorkspaceHandoff(db, pkg, '2026-07-05T00:00:04.000Z');
            if (proof === 'materialization')
              db.sqlite.prepare('DELETE FROM backend_workspace_handles').run();
            else {
              // The retained handle alone must not be mistaken for an unpublished handoff.
              db.sqlite.prepare('DELETE FROM workspace_materialization_records').run();
            }
          }
        } finally {
          db.sqlite.close();
        }
        const turn = f.store.getTurnById(f.turnId);
        const session = f.store.getAgentSession(f.agentSessionId);
        const anchor = readAdmittedTestNanoHost(f.coreDb, (sqlite) =>
          getWorkerBackendSession({ sqlite }, testEntityId('attempt', `lease_${suffix}`))
        );
        const recovery = testRecoveryInput(f.coreDb, {
          ...f.input,
          cleanupBackendSession: async () => {
            throw new Error('Unused anchor cleanup unavailable.');
          },
        });
        for (let pass = 0; pass < 2; pass++)
          await expect(runNanoHostAttemptRecoveryMaintenance(f.coreDb, recovery)).rejects.toThrow(
            'Native attempt recovery failed'
          );
        expect(
          log.mock.calls.map(([line]) => JSON.parse(line).attributes['openkit.error.code'])
        ).toContain('scheduler.native_failed_start_recovery_required');
        expect(f.store.getTurnById(f.turnId)).toEqual(turn);
        expect(f.store.getAgentSession(f.agentSessionId)).toEqual(session);
        expect(
          readAdmittedTestNanoHost(f.coreDb, (sqlite) =>
            getWorkerBackendSession({ sqlite }, testEntityId('attempt', `lease_${suffix}`))
          )
        ).toEqual(anchor);
        expect(f.store.getTurnEvents(f.turnId)).toEqual([]);
        expect(f.workerDelivery.startTurn).not.toHaveBeenCalled();
      } finally {
        log.mockRestore();
        f.coreDb.sqlite.close();
      }
    }
  );

  it('preserves a backend-busy no-effect deferral as the same queued Turn', async () => {
    const suffix = 'no_effect_backend_busy';
    const f = await createFailedStartFixture(suffix, false, false, true);
    try {
      f.coreDb.sqlite
        .prepare(
          "UPDATE scheduler_execution_attempts SET terminal_cause = 'backend-busy' WHERE attempt_id = ?"
        )
        .run(testEntityId('attempt', `lease_${suffix}`));
      f.coreDb.sqlite
        .prepare("UPDATE scheduler_admission_entries SET status = 'queued' WHERE turn_id = ?")
        .run(f.turnId);
      const pending = await f.store.updateTurn(f.turnId, { status: 'pending' });
      await runNanoHostAttemptRecoveryMaintenance(f.coreDb, testRecoveryInput(f.coreDb, f.input));
      expect(new FsStore({ dataRoot: f.dataRoot }).getTurnById(f.turnId)).toEqual(pending);
      expect(listQueuedSchedulerAdmissionEntries(f.coreDb).map((entry) => entry.turnId)).toContain(
        f.turnId
      );
      expect(f.store.getTurnEvents(f.turnId)).toEqual([]);
    } finally {
      f.coreDb.sqlite.close();
    }
  });

  it('retains a closed no-effect attempt and retries its failed product projection after listen', async () => {
    const coreDb = await createMigratedCoreDb();
    const suffix = 'prelaunch_projection_retry';
    let projectionAttempts = 0;

    try {
      dispatchLease(coreDb, suffix, { kind: 'user', id: LOCAL_USER_ID }, false);

      await expect(
        recoverTestStartup(coreDb, {
          now: () => '2026-07-05T00:01:00.000Z',
          projectRecoveredTurn: async () => {
            projectionAttempts += 1;
            throw new Error('pre-anchor product projection failed');
          },
        })
      ).resolves.toMatchObject({ failedAttemptIds: [testEntityId('attempt', `lease_${suffix}`)] });
      expect(
        observeExecutionAttempts(coreDb).find(
          (attempt) => attempt.attempt_id === testEntityId('attempt', `lease_${suffix}`)
        )?.phase
      ).toBe('closed');

      await drainTestRecovery(coreDb, {
        now: () => '2026-07-05T00:01:01.000Z',
        projectRecoveredTurn: async () => {
          projectionAttempts += 1;
          return { status: 'failed' as const };
        },
      });

      expect(projectionAttempts).toBe(2);
      expect(
        observeExecutionAttempts(coreDb).find(
          (attempt) => attempt.attempt_id === testEntityId('attempt', `lease_${suffix}`)
        )?.phase
      ).toBe('closed');
    } finally {
      coreDb.sqlite.close();
    }
  });

  it.each(['retain', 'second-handle-fault'] as const)(
    'preserves takeover recovery stages with query-only Main: %s',
    async (boundary) => {
      const coreDb = await createMigratedCoreDb();
      // Finish Demo publication before the existing stopped scalar admission/image fixtures.
      await shutdownControlStoreWorkerClient();
      const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
      const workspaceDb = openWorkspaceDb(coreDb.dataRoot, workspaceId);
      const suffix = `native_takeover_${boundary}`;
      const attemptId = testEntityId('attempt', `lease_${suffix}`);
      const client = getControlStoreWorkerClient();
      const scope = nativeProductScope(coreDb.dataRoot, { kind: 'workspace', workspaceId });
      const database = `workspace:${scope.path}`;
      const cleanup = vi.fn(async () => undefined);
      const project = vi.fn(async () => ({ status: 'failed' as const }));
      const actualOpen = dbOwner.openAdmittedWorkspaceReadDb;
      const queryOnlyReaders: ReturnType<typeof dbOwner.openAdmittedWorkspaceReadDb>[] = [];
      let opening: { mockRestore: () => void } | undefined;
      try {
        applyScopedMigrations(workspaceDb);
        dispatchLease(coreDb, suffix, undefined, false);
        const environmentPackage = await recordTestAgentEnvironmentPackage(workspaceDb, {
          suffix,
          workspaceInputIds: ['repo', 'docs'],
        });
        await recordBackendSession(coreDb, suffix, 'launching', undefined, true);
        // The Workspace writer remains closed from setup through handoff publication and fault DDL.
        recordCanonicalWorkspaceHandoff(
          workspaceDb,
          environmentPackage,
          '2026-07-05T00:00:10.000Z'
        );
        const handles = listBackendWorkspaceHandles(workspaceDb, workspaceId);
        const materializations = listWorkspaceMaterializationRecords(workspaceDb, workspaceId);
        const evidence = listStoredWorkspaceEvidenceBundles(workspaceDb, workspaceId);
        const runtimeEvidence = listWorkspaceRuntimeEvidence(workspaceDb, workspaceId);
        const before = requireNanoHostExecutionAttempt(coreDb, attemptId);
        expect(handles).toHaveLength(2);
        expect(handles.every((handle) => handle.cleanupStatus === 'pending')).toBe(true);
        expect(listWorkspaceReconciliationRecords(workspaceDb, workspaceId)).toEqual([]);
        if (boundary === 'second-handle-fault') {
          // Core Storage preserves these separate autocommit stages: only the later INSERT fails.
          workspaceDb.sqlite.exec(`CREATE TRIGGER refuse_second_takeover_stage
            BEFORE INSERT ON workspace_reconciliation_records
            WHEN NEW.trigger_reason = 'backend_takeover' AND EXISTS (
              SELECT 1 FROM workspace_reconciliation_records
              WHERE workspace_id = NEW.workspace_id AND trigger_reason = 'backend_takeover'
            ) BEGIN SELECT RAISE(ABORT, 'second takeover stage refused'); END`);
        }
        await client.open({
          database,
          path: scope.path,
          dataRoot: coreDb.dataRoot,
          create: false,
          initialize: 'workspace',
          productOwner: scope.owner,
          contentMount: scope.contentMount,
        });
        // Call through to every actual recovery reader. Native SQL is in the real Worker.
        opening = vi.spyOn(dbOwner, 'openAdmittedWorkspaceReadDb').mockImplementation((...args) => {
          const db = actualOpen(...args);
          if (args[0] === coreDb.dataRoot && args[1] === workspaceId) {
            expect(db.sqlite.readonly).toBe(true);
            db.sqlite.pragma('query_only = ON');
            expect(db.sqlite.pragma('query_only', { simple: true })).toBe(1);
            queryOnlyReaders.push(db);
          }
          return db;
        });
        workspaceDb.sqlite.pragma('query_only = ON');
        const timestamp = new Date(Date.parse(before.startupDeadline) + 1_000).toISOString();
        expect(Date.parse(timestamp)).toBeGreaterThan(Date.parse(before.startupDeadline));
        const input = testRecoveryInput(coreDb, {
          cleanupBackendSession: cleanup,
          now: () => timestamp,
          projectRecoveredTurn: project,
        });
        const recovery = runNanoHostAttemptRecoveryMaintenance(coreDb, input);
        if (boundary === 'second-handle-fault') {
          await expect(recovery).rejects.toMatchObject({
            errors: [expect.objectContaining({ code: 'constraint', commit: 'not-committed' })],
          });
        } else {
          await recovery;
        }
        expect(queryOnlyReaders.length).toBeGreaterThan(0);
        const records = listWorkspaceReconciliationRecords(workspaceDb, workspaceId);
        expect(records).toHaveLength(boundary === 'retain' ? 2 : 1);
        expect(new Set(records.map((record) => record.id)).size).toBe(records.length);
        const retainedHandles = boundary === 'retain' ? handles : handles.slice(0, 1);
        for (const handle of retainedHandles) {
          const record = records.find((row) => row.affectedRecordIds.includes(handle.id));
          expect(record).toMatchObject({
            affectedRecordIds: [handle.materializationRecordId, handle.id],
            backendHandleSummary: {
              backendKind: handle.backendKind,
              cleanupStatus: handle.cleanupStatus,
              handleId: handle.id,
              workerSessionId: handle.workerSessionId,
            },
            backendReachability: {
              checkedAt: timestamp,
              detail: before.terminalCause,
              status: 'unavailable',
            },
            collectedOutputManifestIds: [],
            finishedAt: null,
            quarantineRefs: [],
            retentionDecision: 'retain-backend',
            startedAt: timestamp,
            stateAfter: 'requires-human',
            stateBefore: before.phase,
            triggerReason: 'backend_takeover',
            workspaceId,
          });
          expect(record!.requiredHumanDecision).toBeTruthy();
          expect(record!.evidenceBundleIds.length).toBeGreaterThan(0);
          for (const id of record!.evidenceBundleIds)
            expect(evidence.find((bundle) => bundle.id === id)).toMatchObject({
              workspaceId,
              sourceKind: 'workspace-materialization',
              importStatus: 'promoted',
            });
        }
        const rows = workspaceDb.sqlite
          .prepare(
            'SELECT * FROM workspace_reconciliation_records ORDER BY reconciliation_record_id'
          )
          .all();
        if (boundary === 'retain') {
          // A deliberate maintenance replay sees current pending evidence and preserves original bytes/time.
          await runNanoHostAttemptRecoveryMaintenance(coreDb, {
            ...input,
            now: () => new Date(Date.parse(timestamp) + 60_000).toISOString(),
          });
          expect(listWorkspaceReconciliationRecords(workspaceDb, workspaceId)).toEqual(records);
          expect(
            workspaceDb.sqlite
              .prepare(
                'SELECT * FROM workspace_reconciliation_records ORDER BY reconciliation_record_id'
              )
              .all()
          ).toEqual(rows);
        }
        expect(cleanup).not.toHaveBeenCalled();
        expect(project).not.toHaveBeenCalled();
        expect(
          readAdmittedTestNanoHost(coreDb, (sqlite) =>
            getWorkerBackendSession({ sqlite }, attemptId)
          )
        ).toMatchObject({
          physicalCleanedAt: null,
        });
        expect(requireNanoHostExecutionAttempt(coreDb, attemptId)).toMatchObject({
          phase: 'closing',
        });
        expect(listBackendWorkspaceHandles(workspaceDb, workspaceId)).toEqual(handles);
        expect(listWorkspaceMaterializationRecords(workspaceDb, workspaceId)).toEqual(
          materializations
        );
        expect(listStoredWorkspaceEvidenceBundles(workspaceDb, workspaceId)).toEqual(evidence);
        expect(listWorkspaceRuntimeEvidence(workspaceDb, workspaceId)).toEqual(runtimeEvidence);
        // Join the actual writer close, then inspect the committed prefix through a new Main connection.
        await client.close(database);
        const cold = actualOpen(coreDb.dataRoot, workspaceId);
        try {
          cold.sqlite.pragma('query_only = ON');
          expect(listWorkspaceReconciliationRecords(cold, workspaceId)).toEqual(records);
          expect(
            cold.sqlite
              .prepare(
                'SELECT * FROM workspace_reconciliation_records ORDER BY reconciliation_record_id'
              )
              .all()
          ).toEqual(rows);
          expect(listBackendWorkspaceHandles(cold, workspaceId)).toEqual(handles);
          expect(listWorkspaceMaterializationRecords(cold, workspaceId)).toEqual(materializations);
          expect(listStoredWorkspaceEvidenceBundles(cold, workspaceId)).toEqual(evidence);
          expect(listWorkspaceRuntimeEvidence(cold, workspaceId)).toEqual(runtimeEvidence);
        } finally {
          cold.sqlite.close();
        }
      } finally {
        opening?.mockRestore();
        workspaceDb.sqlite.close();
        coreDb.sqlite.close();
      }
    }
  );

  it.each([
    ['restart_workspace', ['repo']],
    ['restart_zero_input', []],
  ] as const)(
    'projects %s cleanup once after its recovery decision permits teardown',
    async (suffix, workspaceInputIds) => {
      const coreDb = await createMigratedCoreDb();
      const workspaceDb = openWorkspaceDb(
        coreDb.dataRoot,
        'ws_00000000-0000-7000-8000-000000000001'
      );

      try {
        applyScopedMigrations(workspaceDb);
        dispatchLease(coreDb, suffix, undefined, false);
        const environmentPackage = await recordTestAgentEnvironmentPackage(workspaceDb, {
          suffix,
          workspaceInputIds,
        });
        await recordBackendSession(coreDb, suffix, 'launching', undefined, true);
        if (workspaceInputIds.length > 0) {
          recordCanonicalWorkspaceHandoff(
            workspaceDb,
            environmentPackage,
            '2026-07-05T00:00:10.000Z'
          );
        }

        await readmitFixtureOriginalEpoch(coreDb);
        const boot = testClaimedRecovery(coreDb);
        const cleanup = boot.physical;
        const project = vi.fn(async () => ({ status: 'failed' as const }));
        await runRestartRecoveryThroughMaintenance(coreDb, {
          ...boot.input,
          now: () => '2026-07-05T00:01:00.000Z',
          projectRecoveredTurn: project,
        });
        if (workspaceInputIds.length > 0) {
          expect(cleanup).not.toHaveBeenCalled();
          expect(project).not.toHaveBeenCalled();
          expect(
            readAdmittedTestNanoHost(coreDb, (sqlite) =>
              getWorkerBackendSession({ sqlite }, testEntityId('attempt', `lease_${suffix}`))
            )
          ).toMatchObject({
            physicalCleanedAt: null,
          });
          expect(
            attempts.requireSchedulerExecutionAttempt(
              coreDb,
              testEntityId('attempt', `lease_${suffix}`)
            )
          ).toMatchObject({
            phase: 'closing',
            operationId: fixtureSubmitOperationId(suffix),
            disposition: 'unknown',
            fenceRef: null,
          });
          expect(
            listWorkspaceRuntimeEvidence(
              workspaceDb,
              'ws_00000000-0000-7000-8000-000000000001'
            ).filter((record) => record.phase === 'teardown')
          ).toEqual([]);
          abandonRetainedWorkspaceRecovery(workspaceDb, '2026-07-05T00:01:01.000Z');
          await drainTestRecovery(coreDb, {
            ...boot.input,
            now: () => '2026-07-05T00:01:02.000Z',
            projectRecoveredTurn: project,
          });
        }
        expect(cleanup).toHaveBeenCalledTimes(1);
        await recoverTestStartup(coreDb, {
          ...boot.input,
          now: () => '2026-07-05T00:02:00.000Z',
          projectRecoveredTurn: async () => ({ status: 'failed' as const }),
        });

        expect(cleanup).toHaveBeenCalledTimes(1);
        expect(boot.input.cleanupBackendSession).not.toHaveBeenCalled();
        expect(
          listBackendWorkspaceHandles(workspaceDb, 'ws_00000000-0000-7000-8000-000000000001')
        ).toEqual(
          workspaceInputIds.length > 0
            ? [expect.objectContaining({ cleanupStatus: 'cleaned' })]
            : []
        );
        expect(
          listWorkspaceRuntimeEvidence(
            workspaceDb,
            'ws_00000000-0000-7000-8000-000000000001'
          ).filter((record) => record.phase === 'teardown')
        ).toEqual([
          expect.objectContaining({
            agentSessionId: testEntityId('as', `as_${suffix}`),
            outcome: 'succeeded',
            stopReason: 'completed',
          }),
        ]);
      } finally {
        workspaceDb.sqlite.close();
        coreDb.sqlite.close();
      }
    }
  );

  it('repairs a pending exact handoff without changing physical cleanup evidence time', async () => {
    const suffix = 'restart_handoff_marker_repair';
    const { coreDb, store, attemptId, turnId, requestId, agentSessionId } =
      await createFailedStartFixture(suffix, false, false, true, ['repo'], 'unlaunched', true);
    const workspaceId = workspaceIdForOwner(store.getTurnById(turnId).owner);
    const workspaceDb = openWorkspaceDb(coreDb.dataRoot, workspaceId);
    let timestamp = '2026-07-05T00:01:00.000Z';

    try {
      const prepared = attempts.requireSchedulerExecutionAttempt(coreDb, attemptId);
      const environmentPackage = requireAgentEnvironmentPackageSnapshot(
        workspaceDb,
        workspaceId,
        prepared.inputRef!
      ).snapshot;
      await recordBackendSession(coreDb, suffix, 'materialized', undefined, 'unlaunched');
      recordCanonicalWorkspaceHandoff(workspaceDb, environmentPackage, '2026-07-05T00:00:10.000Z');
      const closing = attempts.markSchedulerExecutionAttemptClosing(coreDb, {
        attemptId,
        cause: 'restart-native-recovery',
        now: () => '2026-07-05T00:00:11.000Z',
      });
      const native = await openAdmittedTestNanoHost(coreDb);
      const runtime = createConfiguredWorkerLifecycleRuntime({
        env: {},
        coreDb,
        store,
        nanoHostRecovery: testNanoHostRecoveryJoins(native),
      });
      const readPreparation = () => {
        const attempt = attempts.requireSchedulerExecutionAttempt(coreDb, attemptId);
        return readAdmittedTestNanoHost(coreDb, (sqlite) =>
          readNanoHostCleanupOnly(sqlite, attempt)
        );
      };
      const before = readPreparation();
      expect(before).toMatchObject({
        session: {
          state: 'materialized',
          physicalCleanedAt: null,
          workspaceHandoffState: 'pending',
        },
        proof: null,
      });
      const handles = listBackendWorkspaceHandles(workspaceDb, workspaceId);
      const materializations = listWorkspaceMaterializationRecords(workspaceDb, workspaceId);
      expect(handles).toHaveLength(1);
      expect(materializations).toHaveLength(1);

      const cleanup = vi.fn(async () => {
        timestamp = '2026-07-05T00:01:03.000Z';
      });
      const project = vi.fn(async () => {
        throw new Error('product projection crash after handoff repair');
      });
      const readTeardown = () =>
        listWorkspaceRuntimeEvidence(workspaceDb, workspaceId).filter(
          (record) => record.phase === 'teardown'
        );
      const recovery = {
        store,
        executionBackend: runtime.turnExecutor.executionBackend!,
        releaseRecoveryScopes: runtime.releaseRecoveryScopes,
        cleanupPreparation: async (attempt, authorize, now, finish) => {
          const acknowledged = await cleanupNanoHostPreparation(
            coreDb,
            native.value.owner,
            attempt,
            () => 'sandbox.delete',
            async (_identity, carriage) => {
              const requestId = readPreparation()?.proof?.occurrence?.deleteRequestId;
              if (!requestId) throw new Error('Fixture needs the original cleanup claim.');
              carriage.admit({ kind: 'sandbox.delete', requestId });
              await cleanup();
              return { kind: 'deleted', requestId };
            },
            authorize,
            now,
            finish
          );
          if (!finish && cleanup.mock.calls.length === 1 && project.mock.calls.length === 0)
            expect(acknowledged).toMatchObject({
              state: 'physical-cleaned',
              physicalCleanedAt: '2026-07-05T00:01:03.000Z',
            });
          return acknowledged;
        },
        cleanupBackendSession: cleanup,
        now: () => timestamp,
        projectRecoveredTurn: project,
      } satisfies Parameters<typeof testRecoveryInput>[1];

      const first = await runRestartRecoveryThroughMaintenance(coreDb, recovery).catch(
        (error: unknown) => error
      );
      expect.soft(cleanup).not.toHaveBeenCalled();
      expect.soft(project).not.toHaveBeenCalled();
      expect(first).not.toBeInstanceOf(Error);
      expect(readPreparation()).toEqual(before);
      expect(attempts.requireSchedulerExecutionAttempt(coreDb, attemptId)).toEqual(closing);
      expect(listBackendWorkspaceHandles(workspaceDb, workspaceId)).toEqual(handles);
      expect(listWorkspaceMaterializationRecords(workspaceDb, workspaceId)).toEqual(
        materializations
      );
      expect(readTeardown()).toEqual([]);
      abandonRetainedWorkspaceRecovery(workspaceDb, '2026-07-05T00:01:01.000Z');
      timestamp = '2026-07-05T00:01:02.000Z';

      await expect(runRestartRecoveryThroughMaintenance(coreDb, recovery)).rejects.toSatisfy(
        (error: unknown) =>
          hasRecoveryFailure(error, 'product projection crash after handoff repair')
      );
      const repaired = readPreparation();
      expect(repaired).toMatchObject({
        session: {
          physicalCleanedAt: '2026-07-05T00:01:03.000Z',
          state: 'cleaned',
          updatedAt: '2026-07-05T00:01:03.000Z',
          workspaceHandoffState: 'complete',
        },
        proof: { physicalCleanup: { observedAt: '2026-07-05T00:01:03.000Z' } },
      });
      expect(cleanup).toHaveBeenCalledTimes(1);
      expect(project).toHaveBeenCalledTimes(1);
      expect(attempts.requireSchedulerExecutionAttempt(coreDb, attemptId)).toEqual(closing);
      const teardown = readTeardown();
      expect(teardown).toEqual([
        expect.objectContaining({
          completedAt: '2026-07-05T00:01:03.000Z',
          outcome: 'succeeded',
        }),
      ]);

      await runRestartRecoveryThroughMaintenance(coreDb, {
        ...recovery,
        cleanupBackendSession: async () => {
          throw new Error('Physical cleanup must not replay after marker repair.');
        },
        now: () => '2026-07-05T00:02:00.000Z',
        projectRecoveredTurn: async () => {
          await terminalizeGovernedWorkerTurn({
            store,
            turnId,
            agentSessionId,
            requestId,
            completedAt: '2026-07-05T00:02:00.000Z',
            outcome: 'interrupted',
            errorCode: 'worker_governance_restart_recovery',
            message: 'Worker execution was interrupted during scheduler recovery.',
          });
          return { status: 'interrupted' as const };
        },
      });
      expect(cleanup).toHaveBeenCalledTimes(1);
      expect(readTeardown()).toEqual(teardown);
      expect(attempts.requireSchedulerExecutionAttempt(coreDb, attemptId)).toMatchObject({
        phase: 'closed',
        fenceRef: `worker-backend:${attemptId}:2026-07-05T00:01:03.000Z`,
      });
    } finally {
      workspaceDb.sqlite.close();
      coreDb.sqlite.close();
    }
  });

  it('preserves exclusion when Core claims a handoff whose Workspace rows are missing', async () => {
    const coreDb = await createMigratedCoreDb();
    const workspaceDb = openWorkspaceDb(coreDb.dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
    const suffix = 'restart_missing_workspace_handle';

    try {
      applyScopedMigrations(workspaceDb);
      dispatchLease(coreDb, suffix, undefined, false);
      const environmentPackage = await recordTestAgentEnvironmentPackage(workspaceDb, {
        suffix,
        workspaceInputIds: ['repo'],
      });
      // The launching seed already completed the Native handoff, which production requires before launch.
      await recordBackendSession(coreDb, suffix, 'launching', undefined, true);
      await readmitFixtureOriginalEpoch(coreDb);
      const boot = testClaimedRecovery(coreDb);

      await expect(
        runRestartRecoveryThroughMaintenance(coreDb, {
          ...boot.input,
          now: () => '2026-07-05T00:01:00.000Z',
          projectRecoveredTurn: async () => ({ status: 'failed' as const }),
        })
      ).resolves.toMatchObject({ failedAttemptIds: [] });
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          getWorkerBackendSession({ sqlite }, testEntityId('attempt', `lease_${suffix}`))
        )
      ).toMatchObject({
        physicalCleanedAt: null,
      });
      expect(boot.physical).not.toHaveBeenCalled();
      expect(
        attempts.requireSchedulerExecutionAttempt(
          coreDb,
          testEntityId('attempt', `lease_${suffix}`)
        )
      ).toMatchObject({
        phase: 'closing',
        operationId: fixtureSubmitOperationId(suffix),
        disposition: 'unknown',
        fenceRef: null,
      });
      expect(
        requireNanoHostExecutionAttempt(coreDb, testEntityId('attempt', `lease_${suffix}`))
          .recoveryState
      ).toBe('needs-evidence');

      recordCanonicalWorkspaceHandoff(workspaceDb, environmentPackage, '2026-07-05T00:01:01.000Z');
      await runRestartRecoveryThroughMaintenance(coreDb, {
        ...boot.input,
        now: () => '2026-07-05T00:01:02.000Z',
        projectRecoveredTurn: async () => ({ status: 'failed' as const }),
      });

      expect(boot.physical).not.toHaveBeenCalled();
      abandonRetainedWorkspaceRecovery(workspaceDb, '2026-07-05T00:01:03.000Z');
      await drainTestRecovery(coreDb, {
        ...boot.input,
        now: () => '2026-07-05T00:01:04.000Z',
        projectRecoveredTurn: async () => ({ status: 'failed' as const }),
      });
      expect(boot.physical).toHaveBeenCalledOnce();
      expect(boot.input.cleanupBackendSession).not.toHaveBeenCalled();
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          getWorkerBackendSession({ sqlite }, testEntityId('attempt', `lease_${suffix}`))
        )
      ).toMatchObject({
        state: 'cleaned',
      });
      expect(
        observeExecutionAttempts(coreDb).find(
          (attempt) => attempt.attempt_id === testEntityId('attempt', `lease_${suffix}`)
        )?.phase
      ).toBe('closing');
    } finally {
      workspaceDb.sqlite.close();
      coreDb.sqlite.close();
    }
  });

  it('rejects a workspace handle owned by a different physical backend session', async () => {
    const coreDb = await createMigratedCoreDb();
    const workspaceDb = openWorkspaceDb(coreDb.dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
    const suffix = 'restart_mismatched_workspace_handle';

    try {
      applyScopedMigrations(workspaceDb);
      dispatchLease(coreDb, suffix, undefined, false);
      const environmentPackage = await recordTestAgentEnvironmentPackage(workspaceDb, {
        suffix,
        workspaceInputIds: ['repo'],
      });
      await recordBackendSession(coreDb, suffix, 'physical-cleaned', undefined, true);
      recordCanonicalWorkspaceHandoff(workspaceDb, environmentPackage, '2026-07-05T00:00:10.000Z');
      const row = workspaceDb.sqlite
        .prepare(
          'SELECT backend_workspace_handle_id AS id, payload_json AS payloadJson FROM backend_workspace_handles LIMIT 1'
        )
        .get() as { id: string; payloadJson: string };
      workspaceDb.sqlite
        .prepare(
          'UPDATE backend_workspace_handles SET payload_json = ? WHERE backend_workspace_handle_id = ?'
        )
        .run(
          JSON.stringify({
            ...(JSON.parse(row.payloadJson) as Record<string, unknown>),
            workerSessionId: 'openkit-as_attacker',
          }),
          row.id
        );

      await expect(
        runRestartRecoveryThroughMaintenance(coreDb, {
          cleanupBackendSession: async () => {
            throw new Error('Physical cleanup must not replay.');
          },
          now: () => '2026-07-05T00:01:00.000Z',
          projectRecoveredTurn: async () => ({ status: 'failed' as const }),
        })
      ).rejects.toSatisfy((error: unknown) =>
        hasRecoveryFailure(error, 'backend handle handoff is incomplete')
      );
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          getWorkerBackendSession({ sqlite }, testEntityId('attempt', `lease_${suffix}`))
        )
      ).toMatchObject({
        state: 'physical-cleaned',
      });
      expect(
        listWorkspaceRuntimeEvidence(workspaceDb, 'ws_00000000-0000-7000-8000-000000000001').filter(
          (record) => record.phase === 'teardown'
        )
      ).toEqual([]);
      expect(['open', 'closing']).toContain(
        observeExecutionAttempts(coreDb).find(
          (attempt) => attempt.attempt_id === testEntityId('attempt', `lease_${suffix}`)
        )?.phase
      );
    } finally {
      workspaceDb.sqlite.close();
      coreDb.sqlite.close();
    }
  });

  it.each([
    ['before heartbeat', false, 'launching'],
    ['after heartbeat', true, 'launching'],
  ] as const)(
    'cleans and terminalizes an anchored lease %s before releasing capacity',
    async (_description, heartbeat, anchorState) => {
      const coreDb = await createMigratedCoreDb();
      const suffix = heartbeat ? 'restart_anchor_live' : 'restart_anchor_acquired';
      const leaseId = testEntityId('attempt', `lease_${suffix}`);
      const cleanupObservations: unknown[] = [];

      try {
        dispatchLease(coreDb, suffix, undefined, false);
        await recordBackendSession(coreDb, suffix, anchorState, undefined, true);
        if (heartbeat) {
          seedTestNanoHostHeartbeat(coreDb, {
            heartbeatTimeoutMs: 900_000,
            attemptId: testEntityId('attempt', `lease_${suffix}`),
            now: () => '2026-07-05T00:00:10.000Z',
            workerSequence: 1,
          });
        }

        await readmitFixtureOriginalEpoch(coreDb);
        const boot = testClaimedRecovery(coreDb);
        const physical = boot.physical.getMockImplementation()!;
        boot.physical.mockImplementation(async (session, carriage) => {
          cleanupObservations.push({
            anchor: readAdmittedTestNanoHost(coreDb, (sqlite) =>
              getWorkerBackendSession({ sqlite }, leaseId)
            ),
            phase: attempts.requireSchedulerExecutionAttempt(coreDb, leaseId).phase,
          });
          return physical(session, carriage);
        });
        const original = requireNanoHostExecutionAttempt(coreDb, leaseId);
        expect(Boolean(original.lastAcceptedHeartbeatAt)).toBe(heartbeat);
        await runRestartRecoveryThroughMaintenance(coreDb, {
          ...boot.input,
          projectRecoveredTurn: async () => ({ status: 'failed' as const }),
          now: () => '2026-07-05T00:01:00.000Z',
        });

        expect(boot.input.cleanupBackendSession).not.toHaveBeenCalled();
        expect(requireNanoHostExecutionAttempt(coreDb, leaseId).lastAcceptedHeartbeatAt).toBe(
          original.lastAcceptedHeartbeatAt
        );
        expect(cleanupObservations).toEqual([
          {
            anchor: expect.objectContaining({ state: 'cleanup-pending' }),
            phase: 'closing',
          },
        ]);
        expect(
          readAdmittedTestNanoHost(coreDb, (sqlite) =>
            getWorkerBackendSession({ sqlite }, testEntityId('attempt', `lease_${suffix}`))
          )
        ).toMatchObject({
          state: 'cleaned',
        });
        expect(
          observeExecutionAttempts(coreDb).find(
            (attempt) => attempt.attempt_id === testEntityId('attempt', `lease_${suffix}`)
          )?.phase
        ).toBe('closing');
      } finally {
        coreDb.sqlite.close();
      }
    }
  );

  it('prepares exact result-only cleanup lineage before post-listener maintenance [S5-6-EXACT-DELETE]', async () => {
    const coreDb = await createMigratedCoreDb();
    const workspaceDb = openWorkspaceDb(coreDb.dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
    const suffix = 'restart_cleanup_retry';
    const attemptId = testEntityId('attempt', `lease_${suffix}`);

    try {
      applyScopedMigrations(workspaceDb);
      dispatchLease(coreDb, suffix, undefined, false);
      await recordBackendSession(coreDb, suffix, 'launching', undefined, true);
      seedTestNanoHostHeartbeat(coreDb, {
        heartbeatTimeoutMs: 900_000,
        attemptId,
        now: () => '2026-07-05T00:00:10.000Z',
        workerSequence: 1,
      });
      attempts.markSchedulerExecutionAttemptClosing(coreDb, {
        attemptId,
        cause: 'restart-native-recovery',
      });
      // Commit the original claim before simulating loss of its producer process.
      const first = testClaimedRecovery(coreDb);
      const lease = readRetainedNanoHostSubmission(coreDb, attemptId)!.lease;
      const initial = readAdmittedTestNanoHost(coreDb, (sqlite) => ({
        ...readNanoHostRecoveryLease(sqlite, lease),
        target: getNanoHostRuntimeTarget({ sqlite }, 'runtime-target-test')!,
      }));
      const occurrence = prepareNanoHostCleanupOccurrence(
        initial.session,
        initial.target,
        'bridge.close'
      );
      await expect(
        first.owner.classifyRecovery({
          kind: 'transition',
          toState: 'cleanup-pending',
          lease,
          expectedSession: initial.session,
          expectedRecovery: initial.proof,
          target: initial.target,
          cleanupOccurrence: occurrence,
          observedAt: first.input.now(),
        })
      ).resolves.toMatchObject({ state: 'ready', value: { state: 'cleanup-pending' } });
      expect(first.physical).not.toHaveBeenCalled();

      await shutdownControlStoreWorkerClient();
      await openAdmittedTestNanoHost(coreDb);
      const effect = vi.fn<NanoHostSessionDispatch['effect']>(async () => {
        throw new Error('The original cleanup may have been sent before restart.');
      });
      const expectResultOnly = vi.fn<NonNullable<NanoHostSessionDispatch['expectResultOnly']>>(
        () =>
          Promise.withResolvers<
            Awaited<ReturnType<NonNullable<NanoHostSessionDispatch['expectResultOnly']>>>
          >().promise
      );
      let observedAt = '2026-07-05T00:01:00.000Z';
      const boot = testClaimedRecovery(coreDb, {
        effect,
        expectResultOnly,
        async poll() {
          return null;
        },
        async result() {},
        async fileExportResult() {},
        async workspaceCollectResult() {},
        async imageBuildInput() {},
        async route() {
          throw new Error('Recovery does not use the Worker route.');
        },
      });
      const teardown = () =>
        listWorkspaceRuntimeEvidence(workspaceDb, workspaceDb.workspaceId).filter(
          (record) => record.phase === 'teardown'
        );
      const input = { ...boot.input, now: () => observedAt };
      await expect(recoverTestStartup(coreDb, input)).resolves.toMatchObject({
        failedAttemptIds: [],
      });
      expect(expectResultOnly).toHaveBeenCalledExactlyOnceWith([
        {
          kind: 'sandbox.delete',
          originPhysicalEpoch: initial.session.originPhysicalEpoch,
          requestId: occurrence.deleteRequestId,
          cleanupTarget: occurrence,
          consumeResult: expect.any(Function),
          consumeUnknown: expect.any(Function),
        },
      ]);
      expect(boot.physical).not.toHaveBeenCalled();
      expect(effect).not.toHaveBeenCalled();
      expect(teardown()).toEqual([]);
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) => getWorkerBackendSession({ sqlite }, attemptId))
      ).toMatchObject({
        state: 'cleanup-pending',
        backendSessionId: testNanoHostBackendSessionId(suffix),
        packageSnapshotId: initial.session.packageSnapshotId,
        physicalCleanedAt: null,
      });

      await expect(drainTestRecovery(coreDb, input)).rejects.toSatisfy((error: unknown) =>
        hasRecoveryFailure(error, 'no exact physical cleanup acknowledgement')
      );
      expect(boot.physical).not.toHaveBeenCalled();
      expect(teardown()).toEqual([]);
      const settledAt = '2026-07-05T00:01:02.000Z';
      observedAt = settledAt;
      const incarnationId = nanoHostIncarnationIdFromBackendSessionId(
        initial.session.backendSessionId
      );
      const [expectation] = expectResultOnly.mock.calls[0]![0];
      if (!expectation?.consumeResult)
        throw new Error('Fixture requires the original result consumer.');
      await expect(
        expectation.consumeResult(
          stockExactStopProof(
            { incarnationId, sandboxId: nanoHostSandboxId(incarnationId) },
            initial.session.originPhysicalEpoch
          )
        )
      ).rejects.toThrow();
      expect(boot.physical).not.toHaveBeenCalled();
      expect(effect).not.toHaveBeenCalled();
      expect(boot.input.cleanupBackendSession).not.toHaveBeenCalled();
      expect(attempts.requireSchedulerExecutionAttempt(coreDb, attemptId).phase).toBe('closing');
      expect(teardown()).toEqual([]);
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) => getWorkerBackendSession({ sqlite }, attemptId))
      ).toMatchObject({ state: 'cleanup-pending', physicalCleanedAt: null });
    } finally {
      workspaceDb.sqlite.close();
      coreDb.sqlite.close();
    }
  });

  it.each([
    'ordinary',
    'before release',
    'retirement storage inspection',
    'retirement storage inspection reports attached writer',
    'retirement storage inspection failure replay',
    'retirement storage inspection result immediately after Host reconnect',
    'retirement storage inspection result after Host reconnect',
    'retirement storage inspection result after Core restart',
    'retirement storage inspection at a changed revision',
    'after exact fence before cover',
    'cross-Epoch after exact fence before cover (FIXR1-1)',
    'second successor after exact fence before cover (S5-CLOSE-ACK)',
    'after release before O18',
  ] as const)(
    'cleans the qualified same-Epoch result on the exact retained legacy lineage (%s) [S5-6-COVER-JOIN]',
    async (cut) => {
      const cleanups: Array<() => Promise<void>> = [];
      const live = await createS5LiveCoreFixture(
        (cleanup) => cleanups.push(cleanup),
        'retained-exact-result',
        {
          registerMembership: (coreDb) =>
            recordWorkspaceOwnerMembership({
              coreDb,
              ownerUserId: LOCAL_USER_ID,
              workspaceId: DEMO_WORKSPACE_ID,
            }),
          providerRegistry: new ProviderRegistry([
            {
              defaultModel: 'openai/gpt-5.2',
              displayName: 'S5 witness inference provider',
              id: 'agent-openrouter',
              kind: 'local',
              models: ['openai/gpt-5.2'],
            },
          ]),
        }
      );
      const coreDb = live.coreDb;
      let restoreFault: { mockRestore(): void } | undefined;
      const changesInspectionRevision =
        cut === 'retirement storage inspection at a changed revision';
      const inspectionAttached = cut === 'retirement storage inspection reports attached writer';
      const inspectionFailureReplay = cut === 'retirement storage inspection failure replay';
      const inspectionReconnectImmediate =
        cut === 'retirement storage inspection result immediately after Host reconnect';
      const inspectionReconnect =
        cut === 'retirement storage inspection result after Host reconnect';
      const inspectionRestart = cut === 'retirement storage inspection result after Core restart';
      const inspectsStorage =
        cut === 'retirement storage inspection' ||
        changesInspectionRevision ||
        inspectionAttached ||
        inspectionFailureReplay ||
        inspectionReconnectImmediate ||
        inspectionReconnect ||
        inspectionRestart;
      const secondSuccessor =
        cut === 'second successor after exact fence before cover (S5-CLOSE-ACK)';
      const crossEpoch =
        secondSuccessor || cut === 'cross-Epoch after exact fence before cover (FIXR1-1)';
      const beforeCover = cut === 'after exact fence before cover' || crossEpoch;
      let phase = 'initial readiness';
      const workspaceDb = openWorkspaceDb(
        coreDb.dataRoot,
        'ws_00000000-0000-7000-8000-000000000001'
      );
      try {
        if (crossEpoch) {
          const initial = readAdmittedTestNanoHost(
            coreDb,
            (sqlite) => getNanoHostRuntimeTarget({ sqlite }, 'target_local')!
          );
          expect(initial.connectionGeneration).toBe(1);
          const observedAt = new Date().toISOString();
          await transitionTestNativeRuntimeTarget(coreDb, { kind: 'restart', observedAt });
          const { deploymentId, identityId, targetId, physicalEpoch, receiptStoreId } = initial;
          const coordinate = { deploymentId, identityId, targetId, observedAt };
          const next = await transitionTestNativeRuntimeTarget(coreDb, {
            kind: 'allocate',
            ...coordinate,
          });
          expect(next.connectionGeneration).toBe(2);
          await transitionTestNativeRuntimeTarget(coreDb, {
            kind: 'ready',
            ...coordinate,
            connectionGeneration: 2,
            physicalEpoch: physicalEpoch!,
            receiptStoreId: receiptStoreId!,
            predecessorFenced: true,
            freshEmpty: true,
            ready: true,
          });
        }
        phase = 'original Turn admission';
        const turnId = await live.startTask(
          '019af588-0000-7000-8000-000000000233',
          'Retain the original exact cleanup result.'
        );
        await live.native.executionFor(turnId).launched.promise;
        const [originalAttempt] = live.readOpenAttempts();
        if (!originalAttempt) throw new Error('Fixture requires the real submitted original.');
        const { attemptId } = originalAttempt;
        const [binding] = live.readStorageBindings();
        expect(binding?.state).toBe('attached');
        await vi.waitFor(
          () => {
            const workspace = dbOwner.openAdmittedWorkspaceReadDb(
              coreDb.dataRoot,
              originalAttempt.workspaceId
            );
            try {
              const census = readOriginalNanoHostEffectCensus(workspace, originalAttempt);
              expect(
                census?.leaves.find(
                  ({ original }) => original.carriage.operation === 'worker.turn.start.wait'
                )?.original.state
              ).toBe('completed');
            } finally {
              workspace.sqlite.close();
            }
          },
          { timeout: 8000 }
        );
        const waiting =
          cut === 'before release' || secondSuccessor
            ? await (async () => {
                for (const index of [1, 2]) {
                  const thread = await live.store.createThread(
                    originalAttempt.workspaceId,
                    `FIFO waiting ${index}`
                  );
                  await live.startTask(
                    `019af588-0000-7000-8000-00000000024${index}`,
                    `FIFO witness ${index}`,
                    originalAttempt.workspaceId,
                    thread.id
                  );
                }
                const queue = listQueuedSchedulerAdmissionEntries(coreDb);
                expect(queue).toHaveLength(2);
                // The in-process crash must not publish a live failure on behalf of the lost Core.
                const terminal = vi
                  .spyOn(live.store, 'completeTurn')
                  .mockRejectedValue(new Error('Lost Core before terminal publication.'));
                cleanups.push(async () => {
                  terminal.mockRestore();
                });
                return queue;
              })()
            : undefined;
        phase = 'original cleanup claim';
        await m4FenceOwner.markSchedulerExecutionAttemptClosing(coreDb, {
          attemptId,
          cause: 'restart-native-recovery',
        });
        // Commit the original claim before simulating loss of its producer process.
        const first = testClaimedRecovery(coreDb);
        const lease = readRetainedNanoHostSubmission(coreDb, attemptId)!.lease;
        const initial = readAdmittedTestNanoHost(coreDb, (sqlite) => ({
          ...readNanoHostRecoveryLease(sqlite, lease),
          target: getNanoHostRuntimeTarget({ sqlite }, 'target_local')!,
        }));
        const occurrence = prepareNanoHostCleanupOccurrence(
          initial.session,
          initial.target,
          'bridge.close'
        );
        if (!originalAttempt.deadline)
          throw new Error('Fixture requires the original retained deadline.');
        const clock = Math.max(Date.now(), Date.parse(originalAttempt.deadline) + 10);
        const at = (delay: number) => new Date(clock + delay).toISOString();
        await expect(
          first.owner.classifyRecovery({
            kind: 'transition',
            toState: 'cleanup-pending',
            lease,
            expectedSession: initial.session,
            expectedRecovery: initial.proof,
            target: initial.target,
            cleanupOccurrence: occurrence,
            observedAt: at(0),
          })
        ).resolves.toMatchObject({ state: 'ready', value: { state: 'cleanup-pending' } });
        expect(first.physical).not.toHaveBeenCalled();

        await live.crashCore();
        cleanups.push(() => disposeTestStore(coreDb.dataRoot, coreDb));
        await openAdmittedTestNanoHost(coreDb);
        const restart = async (db: typeof coreDb, observedAt: string) => {
          expect(
            readAdmittedTestNanoHost(db, (sqlite) =>
              sqlite.prepare('SELECT target_id AS targetId FROM nanohost_runtime_targets').all()
            )
          ).toEqual([{ targetId: initial.target.targetId }]);
          const target = await transitionTestNativeRuntimeTarget(db, {
            kind: 'restart',
            observedAt,
          }).catch((error: unknown) => {
            const native = readAdmittedTestNanoHost(db, (sqlite) =>
              sqlite
                .prepare(`SELECT
              ready, connection_generation AS generation, json_extract(vault_epoch_fence_json,'$.placement.generation') AS fenceGeneration,
              json_extract(vault_epoch_fence_json,'$.receipt.disposition') AS disposition FROM nanohost_runtime_targets`)
                .get()
            );
            const core = db.sqlite
              .prepare(`SELECT json_extract(response_json,'$.intent.expectedGeneration') AS generation,
              json_extract(response_json,'$.disposition') AS disposition FROM idempotency_requests
              WHERE command_name='fence-vault-epoch'`)
              .all();
            throw new Error(`Restart fence state: ${JSON.stringify({ native, core })}`, {
              cause: error,
            });
          });
          expect(target).toMatchObject({ ready: false, physicalEpoch: null });
        };
        const reconnect = async (
          db: typeof coreDb,
          observedAt: string,
          physicalEpoch = initial.target.physicalEpoch!
        ) => {
          const { deploymentId, identityId, targetId, receiptStoreId } = initial.target;
          const coordinate = { deploymentId, identityId, targetId, observedAt };
          const allocated = await transitionTestNativeRuntimeTarget(db, {
            kind: 'allocate',
            ...coordinate,
          });
          expect(allocated.connectionGeneration).toBeGreaterThan(occurrence.connectionGeneration);
          await transitionTestNativeRuntimeTarget(db, {
            kind: 'ready',
            ...coordinate,
            connectionGeneration: allocated.connectionGeneration,
            physicalEpoch: physicalEpoch!,
            receiptStoreId: receiptStoreId!,
            predecessorFenced: true,
            freshEmpty: true,
            ready: true,
          });
          return allocated.connectionGeneration;
        };
        if (!crossEpoch)
          await restart(coreDb, inspectsStorage ? new Date().toISOString() : at(1000));
        const effect = vi.fn<NanoHostSessionDispatch['effect']>(async () => {
          throw new Error('The original cleanup may have been sent before restart.');
        });
        const expectResultOnly = vi.fn<NonNullable<NanoHostSessionDispatch['expectResultOnly']>>(
          () =>
            Promise.withResolvers<
              Awaited<ReturnType<NonNullable<NanoHostSessionDispatch['expectResultOnly']>>>
            >().promise
        );
        let observedAt = at(1000);
        let inspectionRequestId: string | undefined;
        let retainedInspectionReply: Readonly<Record<string, unknown>> | undefined;
        let inspectionFailure: unknown;
        let inspectWithPeer: BootNanoHostCleanupOwners['inspectDetachedStorage'];
        const inspectionAcknowledgements: number[] = [];
        const inspectStorage: BootNanoHostCleanupOwners['inspectDetachedStorage'] = async (
          input
        ) => {
          if (!inspectWithPeer) throw new Error('Missing authenticated inspection connection.');
          try {
            return await inspectWithPeer(input);
          } catch (error) {
            inspectionFailure = error;
            throw error;
          }
        };
        const makeBoot = (db: typeof coreDb, store?: FsStore) =>
          testClaimedRecovery(
            db,
            {
              effect,
              expectResultOnly,
              async poll() {
                return null;
              },
              async result() {},
              async fileExportResult() {},
              async workspaceCollectResult() {},
              async imageBuildInput() {},
              async route() {
                throw new Error('Recovery does not use the Worker route.');
              },
            },
            undefined,
            store,
            inspectsStorage ? inspectStorage : undefined
          );
        const boot = makeBoot(coreDb);
        const teardown = () =>
          listWorkspaceRuntimeEvidence(workspaceDb, workspaceDb.workspaceId).filter(
            (record) => record.phase === 'teardown'
          );
        const input = { ...boot.input, now: () => observedAt };
        phase = 'boot kept the original cleanup claim';
        const startRecovery = () => recoverTestStartup(coreDb, input);
        const started =
          cut === 'ordinary'
            ? await traceCoverMainIo('boot', startRecovery)
            : await startRecovery();
        expect(started).toMatchObject({ failedAttemptIds: [] });
        expect(expectResultOnly).toHaveBeenCalledExactlyOnceWith([
          {
            kind: 'sandbox.delete',
            originPhysicalEpoch: initial.session.originPhysicalEpoch,
            requestId: occurrence.deleteRequestId,
            cleanupTarget: occurrence,
            consumeResult: expect.any(Function),
            consumeUnknown: expect.any(Function),
          },
        ]);
        expect(boot.physical).not.toHaveBeenCalled();
        expect(effect).not.toHaveBeenCalled();
        expect(teardown()).toEqual([]);
        expect(
          readAdmittedTestNanoHost(coreDb, (sqlite) =>
            getWorkerBackendSession({ sqlite }, attemptId)
          )
        ).toMatchObject({
          state: 'cleanup-pending',
          backendSessionId: initial.session.backendSessionId,
          packageSnapshotId: initial.session.packageSnapshotId,
          physicalCleanedAt: null,
        });

        const observingGeneration = crossEpoch
          ? readAdmittedTestNanoHost(
              coreDb,
              (sqlite) =>
                getNanoHostRuntimeTarget({ sqlite }, initial.target.targetId)!.connectionGeneration
            )
          : await reconnect(coreDb, inspectsStorage ? new Date().toISOString() : at(1001));
        const originalFencePlacement = {
          deploymentId: occurrence.deploymentId,
          runtimeTargetId: occurrence.targetId,
          physicalEpoch: occurrence.physicalEpoch,
          minimumGeneration: observingGeneration,
        };
        if (crossEpoch) {
          expect(occurrence.connectionGeneration).toBe(2);
          expect(observingGeneration).toBe(2);
          expect(
            readAppliedNanoHostPhysicalEpochFence(coreDb, originalFencePlacement, null)
          ).toBeNull();
          expect(
            readAdmittedTestNanoHost(coreDb, (sqlite) =>
              sqlite
                .prepare(`SELECT
              closed_up_to_generation AS closedUpToGeneration, fenced_by_epoch AS fencedByEpoch,
              fence_proof_ref AS fenceProofRef FROM nanohost_physical_epochs
              WHERE deployment_id=? AND runtime_target_id=? AND physical_epoch=?`)
                .get(
                  originalFencePlacement.deploymentId,
                  originalFencePlacement.runtimeTargetId,
                  originalFencePlacement.physicalEpoch
                )
            )
          ).toEqual({ closedUpToGeneration: 1, fencedByEpoch: null, fenceProofRef: null });
        }
        // Real Workspace source handles hold before physical cleanup; do not turn that hold into a send.
        await drainTestRecovery(coreDb, input);
        expect(boot.physical).not.toHaveBeenCalled();
        expect(teardown()).toEqual([]);
        const settledAt = at(2000);
        observedAt = settledAt;
        const incarnationId = nanoHostIncarnationIdFromBackendSessionId(
          initial.session.backendSessionId
        );
        const [expectation] = expectResultOnly.mock.calls[0]![0];
        if (expectation?.kind !== 'sandbox.delete' || !expectation.consumeResult)
          throw new Error('Fixture requires the original Stop consumer.');
        const { consumeResult } = expectation;
        const exact = stockExactStopProof(
          { incarnationId, sandboxId: nanoHostSandboxId(incarnationId) },
          initial.session.originPhysicalEpoch
        );
        await expect(consumeResult(exact)).rejects.toThrow();
        expect(attempts.requireSchedulerExecutionAttempt(coreDb, attemptId).fenceRef).toBeNull();
        expect(live.readStorageBindings()[0]).toEqual(binding);
        expect(teardown()).toEqual([]);
        const reply = {
          ...exact,
          writerObservation: {
            state: 'detached',
            storageRef: binding!.storageRef,
            scopeDigest: binding!.scopeDigest,
            attachmentGeneration: binding!.attachmentGeneration,
          },
        };
        phase = 'retain original exact Stop';
        let recoveredDb = coreDb;
        let recovered = boot;
        if (cut === 'ordinary') {
          await traceCoverMainIo('exact-stop', () => consumeResult(reply));
        } else if (inspectsStorage) {
          await consumeResult(reply);
        } else {
          if (cut === 'before release') {
            restoreFault = vi
              .spyOn(m4FenceOwner, 'commitClosingSchedulerAttemptFence')
              .mockRejectedValueOnce(new Error('Controlled Core loss at the exact Stop cut.'));
          } else {
            const write = boot.owner.harnessLifecycle;
            restoreFault = vi
              .spyOn(boot.owner, 'harnessLifecycle')
              .mockImplementation(async (mutation) => {
                if (beforeCover && mutation.kind === 'sandbox.seal-stopped-ingress')
                  throw new Error('Controlled Core loss at the exact Stop cut.');
                await write(mutation);
                if (
                  cut === 'after release before O18' &&
                  mutation.kind === 'worker-retirement.cover'
                )
                  throw new Error('Controlled Core loss at the exact Stop cut.');
              });
          }
          await expect(consumeResult(reply)).rejects.toThrow(
            'Controlled Core loss at the exact Stop cut.'
          );
          restoreFault.mockRestore();
          restoreFault = undefined;
          expect(
            readAdmittedTestNanoHost(coreDb, (sqlite) =>
              getWorkerBackendSession({ sqlite }, attemptId)
            )
          ).toMatchObject({ state: 'cleanup-pending', physicalCleanedAt: null });
          const coveredBeforeCrash = cut === 'after release before O18';
          expect(live.readStorageBindings()[0]).toMatchObject({
            state: coveredBeforeCrash ? 'unknown' : 'attached',
            currentSandboxBindingRef: coveredBeforeCrash ? null : binding!.currentSandboxBindingRef,
          });
          if (beforeCover) {
            expect(attempts.requireSchedulerExecutionAttempt(coreDb, attemptId).fenceRef).toBe(
              commandInputHash({ ...reply, requestId: occurrence.deleteRequestId })
            );
          }
          phase = 'covered close and successor readiness';
          await shutdownTestStoreWorker();
          recoveredDb = dbOwner.openCoreDb(coreDb.dataRoot);
          const reopened = recoveredDb;
          cleanups.push(async () => {
            if (reopened.sqlite.open) reopened.sqlite.close();
          });
          await openAdmittedTestNanoHost(recoveredDb);
          await restart(recoveredDb, at(2001));
          recovered = makeBoot(
            recoveredDb,
            waiting ? createTestStore({ dataRoot: recoveredDb.dataRoot }) : undefined
          );
          await expect(
            recoverTestStartup(recoveredDb, { ...recovered.input, now: input.now })
          ).resolves.toMatchObject({ failedAttemptIds: [] });
          const successorGeneration = await reconnect(
            recoveredDb,
            at(2002),
            crossEpoch ? 'hepoch_019af584-ffff-7abc-8123-456789abcdef' : undefined
          );
          if (crossEpoch) {
            expect(successorGeneration).toBe(3);
            expect(
              readAdmittedTestNanoHost(recoveredDb, (sqlite) =>
                sqlite
                  .prepare(`SELECT
              json_extract(vault_epoch_fence_json, '$.placement.generation') AS closedGeneration,
              json_extract(vault_epoch_fence_json, '$.receipt.intent.expectedGeneration') AS receiptGeneration,
              json_extract(vault_epoch_fence_json, '$.receipt.disposition') AS disposition
              FROM nanohost_runtime_targets`)
                  .get()
              )
            ).toEqual({
              closedGeneration: '2',
              receiptGeneration: '1',
              disposition: 'applied',
            });
            expect(
              recoveredDb.sqlite
                .prepare(`SELECT json_extract(response_json, '$.intent.expectedGeneration') AS generation
              FROM idempotency_requests WHERE command_name = 'fence-vault-epoch'`)
                .all()
            ).toEqual([{ generation: '1' }]);
          }
          expect(expectResultOnly).toHaveBeenCalledTimes(1);
          if (secondSuccessor) {
            // No maintenance on E2/3. The next restart replaces the rolling E1/2 slot.
            await restart(recoveredDb, at(2003));
            expect(
              await reconnect(recoveredDb, at(2004), 'hepoch_019af585-ffff-7abc-8123-456789abcdef')
            ).toBe(4);
            expect(
              readAdmittedTestNanoHost(recoveredDb, (sqlite) =>
                sqlite
                  .prepare(`SELECT
              json_extract(vault_epoch_fence_json, '$.placement.generation') AS generation
              FROM nanohost_runtime_targets`)
                  .get()
              )
            ).toEqual({ generation: '3' });
            expect(
              readAdmittedTestNanoHost(recoveredDb, (sqlite) =>
                sqlite
                  .prepare(`SELECT
              closed_up_to_generation AS generation FROM nanohost_physical_epochs
              WHERE deployment_id=? AND runtime_target_id=? AND physical_epoch=?`)
                  .get(
                    originalFencePlacement.deploymentId,
                    originalFencePlacement.runtimeTargetId,
                    originalFencePlacement.physicalEpoch
                  )
              )
            ).toEqual({ generation: 2 });
            const historical = readAppliedNanoHostPhysicalEpochFence(
              recoveredDb,
              originalFencePlacement,
              null
            );
            // S5-M4-FENCE and S5-EPOCH-G1: fence references use one sha256:-tagged canonical digest.
            expect(historical).toMatchObject({
              coveredGeneration: 2,
              fencedByEpoch: 'hepoch_019af584-ffff-7abc-8123-456789abcdef',
              receipt: { receiptDigest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/) },
            });
            expect(
              readAppliedNanoHostPhysicalEpochFence(
                recoveredDb,
                originalFencePlacement,
                historical!.receipt.receiptDigest
              )
            ).toEqual(historical);
            expect(
              readAppliedNanoHostPhysicalEpochFence(
                recoveredDb,
                originalFencePlacement,
                historical!.receipt.receiptDigest.slice('sha256:'.length)
              )
            ).toBeNull();
            expect(
              readAppliedNanoHostPhysicalEpochFence(recoveredDb, originalFencePlacement, 'foreign')
            ).toBeNull();
            expect(
              readAppliedNanoHostPhysicalEpochFence(
                recoveredDb,
                {
                  ...originalFencePlacement,
                  minimumGeneration: 3,
                },
                null
              )
            ).toBeNull();
          }
        }
        const maintenance = () =>
          drainTestRecovery(recoveredDb, { ...recovered.input, now: input.now });
        let wakes = 0;
        const unsubscribe = subscribeSchedulerCapacityWake(recoveredDb.dataRoot, () => {
          wakes += 1;
        });
        cleanups.push(async () => {
          unsubscribe();
        });
        const recoveryEntry = (entry: CoreSchedulerQueueEntry) =>
          requireSchedulerAdmissionEntry(recoveredDb, entry.queueEntryId, {
            workspaceId: entry.workspaceId,
          });
        if (waiting) expect(waiting.map(recoveryEntry)).toEqual(waiting);
        phase = secondSuccessor
          ? 'E3/4 maintenance with saved E1/2 Stop'
          : 'successor maintenance with saved exact Stop';
        let inspectionMaintenanceFailure: unknown;
        const receiptCutComplete = new Error('D11 receipt cut completed.');
        if (inspectsStorage) {
          const runtime = readAdmittedTestNanoHost(coreDb, (sqlite) =>
            getNanoHostRuntimeTarget({ sqlite }, initial.target.targetId)
          );
          if (!runtime?.physicalEpoch || !binding)
            throw new Error('Missing original inspection target.');
          await withStockNanoHostStopPeer(
            coreDb,
            { ...runtime, physicalEpoch: runtime.physicalEpoch },
            async (dispatch, peer, reconnectPeer) => {
              inspectWithPeer = async (input) => {
                const effects = createWorkerEnvironmentRuntimeEffects(
                  dispatch,
                  TEST_WORKER_RELEASE_IDENTITY
                );
                const inspecting = effects.inspectStorage(input);
                const path = '/api/nanohost/transport/effects/storage.inspect';
                const command = await Promise.race([
                  vi.waitFor(async () => {
                    const response = await postStockNanoHost(peer, path, {});
                    expect(response.status).toBe(200);
                    return JSON.parse(response.body);
                  }),
                  inspecting.then(() => {
                    throw new Error('Inspection completed before the original poll.');
                  }),
                ]);
                inspectionRequestId = command.requestId;
                expect(command).toMatchObject({
                  storageRef: binding.storageRef,
                  attachmentGeneration: binding.attachmentGeneration,
                });
                const bytes = {
                  requestId: command.requestId,
                  // Change only the Host state. The state alone must prevent release.
                  state: inspectionAttached ? 'attached' : 'available',
                  storageRef: binding.storageRef,
                  attachment: null,
                  scopeDigest: binding.scopeDigest,
                  layoutDigest: binding.layoutDigest,
                  capacity: { availableBytes: 4096, totalBytes: 8192 },
                  targets: binding.targets
                    .filter((target) => target.active)
                    .map(({ target, volumeRef }) => ({ target, volumeRef, initialized: true })),
                };
                retainedInspectionReply = bytes;
                if (inspectionFailureReplay) {
                  const failure = {
                    requestId: command.requestId,
                    failureCode: 'effect_failed',
                  };
                  inspectionAcknowledgements.push(
                    (await postStockNanoHost(peer, `${path}/result`, failure)).status
                  );
                  await expect(inspecting).rejects.toThrow(/effect.failed/i);
                  throw receiptCutComplete;
                }
                if (inspectionReconnectImmediate || inspectionReconnect) {
                  const generation = await reconnect(coreDb, new Date().toISOString());
                  const successor = readAdmittedTestNanoHost(coreDb, (sqlite) =>
                    getNanoHostRuntimeTarget({ sqlite }, initial.target.targetId)
                  );
                  if (!successor?.physicalEpoch)
                    throw new Error('Missing successor inspection target.');
                  expect(generation).toBeGreaterThan(runtime.connectionGeneration);
                  peer.destroy();
                  const successorPeer = await reconnectPeer({
                    ...successor,
                    physicalEpoch: successor.physicalEpoch,
                  });
                  if (inspectionReconnect) {
                    expect(await postStockNanoHost(successorPeer, path, {})).toEqual({
                      status: 204,
                      body: '',
                    });
                  }
                  expect(await postStockNanoHost(successorPeer, `${path}/result`, bytes)).toEqual({
                    status: 204,
                    body: '',
                  });
                  await inspecting;
                  throw receiptCutComplete;
                }
                if (inspectionRestart) {
                  void inspecting.catch(() => undefined);
                  throw receiptCutComplete;
                }
                inspectionAcknowledgements.push(
                  (await postStockNanoHost(peer, `${path}/result`, bytes)).status
                );
                const inspection = await inspecting;
                inspectionAcknowledgements.push(
                  (await postStockNanoHost(peer, `${path}/result`, bytes)).status
                );
                if (changesInspectionRevision) {
                  expect(bumpAdmittedTestStorageRevision(coreDb, binding)).toBe(1);
                }
                return inspection;
              };
              await maintenance().catch((error: unknown) => {
                inspectionMaintenanceFailure = error;
              });
            }
          );
          if (inspectionRestart && inspectionFailure === receiptCutComplete) {
            await shutdownTestStoreWorker();
            coreDb.sqlite.close();
            const restarted = dbOwner.openCoreDb(coreDb.dataRoot);
            cleanups.push(async () => {
              if (restarted.sqlite.open) restarted.sqlite.close();
            });
            await openAdmittedTestNanoHost(restarted);
            await restart(restarted, new Date().toISOString());
            const generation = await reconnect(restarted, new Date().toISOString());
            expect(generation).toBeGreaterThan(runtime.connectionGeneration);
            const successor = readAdmittedTestNanoHost(restarted, (sqlite) =>
              getNanoHostRuntimeTarget({ sqlite }, initial.target.targetId)
            );
            if (!successor?.physicalEpoch || !retainedInspectionReply)
              throw new Error('Missing restarted inspection target.');
            await withStockNanoHostStopPeer(
              restarted,
              { ...successor, physicalEpoch: successor.physicalEpoch },
              async (_dispatch, peer) => {
                expect(
                  await postStockNanoHost(
                    peer,
                    '/api/nanohost/transport/effects/storage.inspect/result',
                    retainedInspectionReply!
                  )
                ).toEqual({ status: 204, body: '' });
              }
            );
            expect(
              restarted.sqlite
                .prepare(`SELECT e.phase AS phase, s.state AS state
                  FROM control_executions e JOIN control_execution_steps s ON e.id=s.execution_id
                  WHERE e.id=? AND json_extract(s.control_json,'$.kind')='consume-receipt'`)
                .get(`storage-inspect:${inspectionRequestId}`)
            ).toEqual({ phase: 'closed', state: 'completed' });
            return;
          }
          if (
            (inspectionFailureReplay || inspectionReconnectImmediate || inspectionReconnect) &&
            inspectionFailure === receiptCutComplete
          ) {
            if (inspectionFailureReplay) {
              if (!runtime.physicalEpoch || !inspectionRequestId)
                throw new Error('Missing same-generation inspection receipt.');
              await withStockNanoHostStopPeer(
                coreDb,
                { ...runtime, physicalEpoch: runtime.physicalEpoch },
                async (_dispatch, freshPeer) => {
                  inspectionAcknowledgements.push(
                    (
                      await postStockNanoHost(
                        freshPeer,
                        '/api/nanohost/transport/effects/storage.inspect/result',
                        { requestId: inspectionRequestId!, failureCode: 'effect_failed' }
                      )
                    ).status
                  );
                  expect(inspectionAcknowledgements).toEqual([204, 409]);
                  expect(
                    (
                      await postStockNanoHost(
                        freshPeer,
                        '/api/nanohost/transport/effects/image.inspect/result',
                        { requestId: inspectionRequestId!, failureCode: 'effect_failed' }
                      )
                    ).status
                  ).not.toBe(204);
                }
              );
            }
            if (inspectionReconnectImmediate || inspectionReconnect) {
              expect(
                recoveredDb.sqlite
                  .prepare(`SELECT e.phase AS phase, s.state AS state
                    FROM control_executions e JOIN control_execution_steps s ON e.id=s.execution_id
                    WHERE e.id=? AND json_extract(s.control_json,'$.kind')='consume-receipt'`)
                  .get(`storage-inspect:${inspectionRequestId}`)
              ).toEqual({ phase: 'closed', state: 'completed' });
            }
            return;
          }
          if (inspectionFailure) throw inspectionFailure;
          expect(inspectionAcknowledgements).toEqual([204, 204]);
          expect(inspectionRequestId).toEqual(expect.any(String));
          expect(
            recoveredDb.sqlite
              .prepare(`SELECT e.phase AS phase, s.state AS state
                FROM control_executions e JOIN control_execution_steps s ON e.id=s.execution_id
                WHERE e.id=? AND json_extract(s.control_json,'$.kind')='consume-receipt'`)
              .get(`storage-inspect:${inspectionRequestId}`)
          ).toEqual({ phase: 'closed', state: 'completed' });
          if (inspectionAttached) {
            expect(inspectionMaintenanceFailure).toBeInstanceOf(AggregateError);
            expect(live.readStorageBindings()[0]).toEqual(binding);
            return;
          }
          if (changesInspectionRevision) {
            expect(inspectionMaintenanceFailure).toBeInstanceOf(AggregateError);
            expect(live.readStorageBindings()[0]).toEqual({
              ...binding,
              revision: binding!.revision + 1,
            });
            await maintenance();
            expect(inspectionAcknowledgements).toEqual([204, 204]);
            expect(live.readStorageBindings()[0]).toMatchObject({
              state: 'unknown',
              revision: binding!.revision + 2,
              attachmentGeneration: binding!.attachmentGeneration,
              currentSandboxBindingRef: null,
            });
            return;
          }
          if (inspectionMaintenanceFailure) throw inspectionMaintenanceFailure;
          expect(live.readStorageBindings()[0]).toMatchObject({
            state: 'idle',
            revision: binding!.revision + 1,
            attachmentGeneration: binding!.attachmentGeneration,
          });
          const readReceipt = () =>
            coreDb.sqlite
              .prepare('SELECT phase, revision FROM control_executions WHERE id=?')
              .get(`storage-inspect:${inspectionRequestId}`);
          const committedInspection = readReceipt();
          await restart(coreDb, new Date().toISOString());
          const replayGeneration = await reconnect(coreDb, new Date().toISOString());
          expect(replayGeneration).toBeGreaterThan(runtime.connectionGeneration);
          const target = readAdmittedTestNanoHost(coreDb, (sqlite) =>
            getNanoHostRuntimeTarget({ sqlite }, initial.target.targetId)
          );
          if (!target?.physicalEpoch || !retainedInspectionReply)
            throw new Error('Missing original inspection receipt for reconnect.');
          await withStockNanoHostStopPeer(
            coreDb,
            { ...target, physicalEpoch: target.physicalEpoch },
            async (_dispatch, peer) => {
              expect(
                await postStockNanoHost(
                  peer,
                  '/api/nanohost/transport/effects/storage.inspect/result',
                  retainedInspectionReply!
                )
              ).toEqual({ status: 204, body: '' });
            }
          );
          expect(readReceipt()).toEqual(committedInspection);
          return;
        }

        if (cut === 'after release before O18') await traceCoverMainIo('replay', maintenance);
        else await maintenance();
        if (cut !== 'ordinary') {
          expect(
            readAdmittedTestNanoHost(recoveredDb, (sqlite) =>
              getWorkerBackendSession({ sqlite }, attemptId)
            )
          ).toMatchObject({ state: 'physical-cleaned', physicalCleanedAt: settledAt });
          expect(wakes).toBe(0);
          if (secondSuccessor) {
            expect(
              readAdmittedTestNanoHost(recoveredDb, (sqlite) => ({
                session: getWorkerBackendSession({ sqlite }, attemptId)?.state,
                originalClose: sqlite
                  .prepare(`SELECT closed_up_to_generation FROM nanohost_physical_epochs
                    WHERE deployment_id=? AND runtime_target_id=? AND physical_epoch=?`)
                  .pluck()
                  .get(
                    originalFencePlacement.deploymentId,
                    originalFencePlacement.runtimeTargetId,
                    originalFencePlacement.physicalEpoch
                  ),
              }))
            ).toEqual({ session: 'physical-cleaned', originalClose: 2 });
          }
          if (waiting) expect(waiting.map(recoveryEntry)).toEqual(waiting);
          await maintenance();
        }
        if (crossEpoch && !secondSuccessor) {
          const historical = readAppliedNanoHostPhysicalEpochFence(
            recoveredDb,
            originalFencePlacement,
            null
          );
          // S5-M4-FENCE and S5-EPOCH-G1: fence references use one sha256:-tagged canonical digest.
          expect(historical).toMatchObject({
            coveredGeneration: 2,
            fencedByEpoch: 'hepoch_019af584-ffff-7abc-8123-456789abcdef',
            receipt: { receiptDigest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/) },
          });
          expect(
            readAppliedNanoHostPhysicalEpochFence(
              recoveredDb,
              originalFencePlacement,
              historical!.receipt.receiptDigest
            )
          ).toEqual(historical);
          expect(
            readAppliedNanoHostPhysicalEpochFence(
              recoveredDb,
              originalFencePlacement,
              historical!.receipt.receiptDigest.slice('sha256:'.length)
            )
          ).toBeNull();
          expect(
            readAppliedNanoHostPhysicalEpochFence(
              recoveredDb,
              {
                ...originalFencePlacement,
                minimumGeneration: 3,
              },
              null
            )
          ).toBeNull();
          expect(
            readAppliedNanoHostPhysicalEpochFence(recoveredDb, originalFencePlacement, 'foreign')
          ).toBeNull();
        }
        expect(recovered.physical).not.toHaveBeenCalled();
        expect(boot.physical).not.toHaveBeenCalled();
        expect(effect).not.toHaveBeenCalled();
        expect(boot.input.cleanupBackendSession).not.toHaveBeenCalled();
        expect(
          readAdmittedTestNanoHost(recoveredDb, (sqlite) =>
            getWorkerBackendSession({ sqlite }, attemptId)
          )
        ).toMatchObject({ state: 'cleaned', physicalCleanedAt: settledAt });
        expect(attempts.requireSchedulerExecutionAttempt(recoveredDb, attemptId).phase).toBe(
          waiting ? 'closed' : 'closing'
        );
        if (waiting) {
          expect(wakes).toBe(1);
          const stop = startSchedulerDispatchRetryService({
            coreDb: recoveredDb,
            store: recovered.input.store!,
            turnExecutor: recovered.runtime.turnExecutor,
            executionBackend: recovered.runtime.turnExecutor.executionBackend!,
            intervalMs: 30_000,
            setInterval: () => 0,
            clearInterval: () => {},
            runtimeConfigSnapshot: () =>
              createInMemoryRuntimeConfigSnapshot({
                dataRoot: recoveredDb.dataRoot,
                agentManifests: [live.setup.manifest],
                gatewayConfig: createTestGatewayConfig(),
                providerRegistry: new ProviderRegistry([]),
                workspaceConfigs: loadRuntimeConfig(recoveredDb.dataRoot).workspaceConfigs,
                openKitConfig: {},
              }),
          });
          cleanups.push(async () => {
            stop.stop();
          });
          await vi.waitFor(
            () => {
              expect(recoveryEntry(waiting[0]!)).toMatchObject({ status: 'admitted' });
            },
            { timeout: 8000 }
          );
          expect(recoveryEntry(waiting[1]!)).toEqual(waiting[1]);
        }
        const scope = {
          deploymentId: occurrence.deploymentId,
          runtimeTargetId: occurrence.targetId,
          physicalEpoch: occurrence.physicalEpoch,
        };
        expect(vaultEpochMayAuthorizeWriter(recoveredDb, { ...scope, generation: '2' })).toBe(
          false
        );
        expect(vaultEpochMayAuthorizeWriter(recoveredDb, { ...scope, generation: '3' })).toBe(
          false
        );
        expect(
          recoveredDb.sqlite
            .prepare(
              `SELECT count(*) FROM idempotency_requests WHERE command_name='fence-vault-epoch'`
            )
            .pluck()
            .get()
        ).toBe(secondSuccessor ? 2 : 1);
        expect(teardown()).toEqual([
          expect.objectContaining({ outcome: 'succeeded', completedAt: settledAt }),
        ]);
      } catch (error) {
        throw new Error(`Recovery witness failed at ${phase}.`, { cause: error });
      } finally {
        restoreFault?.mockRestore();
        workspaceDb.sqlite.close();
        for (const cleanup of cleanups.reverse()) await cleanup();
      }
    },
    60_000
  );

  it('terminalizes a cleaned releasing anchor without cleanup, redispatch, or adoption', async () => {
    const coreDb = await createMigratedCoreDb();
    const suffix = 'restart_already_cleaned';
    // Test value (11-22): low-quality recovery witness, kept until replaced. Its seed has no original
    // submitted Core grant, so it passes only on the direct (pre-Boot) recovery input.
    keepTestDirectNanoHostRecovery(coreDb);
    let cleanupCalls = 0;

    try {
      dispatchLease(coreDb, suffix, undefined, false);
      await recordBackendSession(coreDb, suffix, 'cleaned', undefined, true);
      seedTestNanoHostHeartbeat(coreDb, {
        heartbeatTimeoutMs: 900_000,
        attemptId: testEntityId('attempt', `lease_${suffix}`),
        now: () => '2026-07-05T00:00:10.000Z',
        workerSequence: 1,
      });
      beginOwnedAttemptCloseout(coreDb, {
        attemptId: testEntityId('attempt', `lease_${suffix}`),
        now: () => '2026-07-05T00:00:11.000Z',
        firstTerminalCause: 'worker-final-status',
      });

      await runRestartRecoveryThroughMaintenance(coreDb, {
        cleanupBackendSession: async () => {
          cleanupCalls += 1;
        },
        projectRecoveredTurn: async () => ({ status: 'failed' as const }),
        now: () => '2026-07-05T00:01:00.000Z',
      });

      expect(cleanupCalls).toBe(0);
      expect(
        observeExecutionAttempts(coreDb).find(
          (attempt) => attempt.attempt_id === testEntityId('attempt', `lease_${suffix}`)
        )?.phase
      ).toBe('closing');
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('cleans a stale exact anchored session while preserving exclusion until cleanup', async () => {
    const coreDb = await createMigratedCoreDb();
    const suffix = 'restart_stale_anchor';

    try {
      dispatchLease(coreDb, suffix, undefined, false);
      await recordBackendSession(coreDb, suffix, 'launching', undefined, true);
      coreDb.sqlite
        .prepare(
          "UPDATE scheduler_execution_attempts SET phase = 'closing', terminal_cause = 'heartbeat-timeout' WHERE attempt_id = ?"
        )
        .run(testEntityId('attempt', `lease_${suffix}`));

      await readmitFixtureOriginalEpoch(coreDb);
      const boot = testClaimedRecovery(coreDb);
      await runRestartRecoveryThroughMaintenance(coreDb, {
        ...boot.input,
        now: () => '2026-07-05T00:01:00.000Z',
        projectRecoveredTurn: async () => ({ status: 'failed' as const }),
      });

      expect(boot.physical).toHaveBeenCalledOnce();
      expect(boot.input.cleanupBackendSession).not.toHaveBeenCalled();
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          getWorkerBackendSession({ sqlite }, testEntityId('attempt', `lease_${suffix}`))
        )
      ).toMatchObject({
        state: 'cleaned',
      });
      expect(
        observeExecutionAttempts(coreDb).find(
          (attempt) => attempt.attempt_id === testEntityId('attempt', `lease_${suffix}`)
        )?.phase
      ).toBe('closing');
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('preserves terminal handoff before closing an expired physically cleaned attempt', async () => {
    const coreDb = await createMigratedCoreDb();
    const suffix = 'restart_cleaned_expired_release';
    const projectionStates: unknown[] = [];

    try {
      dispatchLease(coreDb, suffix, undefined, false);
      await recordBackendSession(coreDb, suffix, 'launching', undefined, true);
      beginOwnedAttemptCloseout(coreDb, {
        attemptId: testEntityId('attempt', `lease_${suffix}`),
        now: () => '2026-07-05T00:00:10.000Z',
        firstTerminalCause: 'worker-final-status',
      });
      const attemptId = testEntityId('attempt', `lease_${suffix}`);
      const deadline = readRetainedNanoHostSubmission(coreDb, attemptId)!.lease.grant.deadline;
      const target = await readmitFixtureOriginalEpoch(coreDb);
      const boot = testClaimedRecovery(coreDb);
      await expect(
        drainTestRecovery(coreDb, {
          ...boot.input,
          projectRecoveredTurn: async () => {
            throw new Error('Terminal handoff paused.');
          },
        })
      ).rejects.toSatisfy((error: unknown) =>
        hasRecoveryFailure(error, 'Terminal handoff paused.')
      );
      const readReceipt = () => {
        const { lease } = readRetainedNanoHostSubmission(coreDb, attemptId)!;
        return readAdmittedTestNanoHost(coreDb, (sqlite) =>
          readNanoHostPhysicalCleanupReceipt(sqlite, lease, target)
        );
      };
      const receipt = readReceipt();
      expect(receipt).toMatchObject({ observedAt: boot.input.now() });
      const expiredAt = new Date(Date.parse(deadline) + 1).toISOString();
      await runRestartRecoveryThroughMaintenance(coreDb, {
        ...boot.input,
        now: () => expiredAt,
        projectRecoveredTurn: async () => {
          projectionStates.push(
            observeExecutionAttempts(coreDb).find(
              (attempt) => attempt.attempt_id === testEntityId('attempt', `lease_${suffix}`)
            )?.phase
          );
          return { status: 'failed' as const };
        },
      });

      expect(boot.physical).toHaveBeenCalledOnce();
      expect(boot.input.cleanupBackendSession).not.toHaveBeenCalled();
      expect(readReceipt()).toMatchObject({
        observedAt: receipt?.observedAt,
        cleanup: receipt?.cleanup,
        occurrence: receipt?.occurrence,
      });
      expect(readRetainedNanoHostSubmission(coreDb, attemptId)!.lease.grant.deadline).toBe(
        deadline
      );
      expect(projectionStates).toEqual(['closing']);
      expect(
        observeExecutionAttempts(coreDb).find(
          (attempt) => attempt.attempt_id === testEntityId('attempt', `lease_${suffix}`)
        )?.phase
      ).toBe('closing');
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('closes an already completed product attempt after complete recovery and admits its next Turn', async () => {
    const f = await createFinalReviewRecoveryFixture('restart_completed_product', 'completed');
    try {
      await runRestartRecoveryThroughMaintenance(f.coreDb, f.input);
      expect(f.store.getTurnById(f.turnId).status).toBe('completed');
      await assertRecoveryClosedAndNextTurnAdmitted(f);
    } finally {
      f.coreDb.sqlite.close();
    }
  });

  it('keeps a physically cleaned attempt closing until product terminal projection succeeds', async () => {
    const coreDb = await createMigratedCoreDb();
    const suffix = 'restart_projection_retry';
    let projectionAttempts = 0;

    try {
      dispatchLease(coreDb, suffix, undefined, false);
      await recordBackendSession(coreDb, suffix, 'launching', undefined, true);
      await readmitFixtureOriginalEpoch(coreDb);
      const boot = testClaimedRecovery(coreDb);

      await expect(
        runRestartRecoveryThroughMaintenance(coreDb, {
          ...boot.input,
          now: () => '2026-07-05T00:01:00.000Z',
          projectRecoveredTurn: async () => {
            projectionAttempts += 1;
            throw new Error('product store write failed');
          },
        })
      ).rejects.toSatisfy((error: unknown) =>
        hasRecoveryFailure(error, 'product store write failed')
      );
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          getWorkerBackendSession({ sqlite }, testEntityId('attempt', `lease_${suffix}`))
        )
      ).toMatchObject({
        state: 'physical-cleaned',
      });
      expect(['open', 'closing']).toContain(
        observeExecutionAttempts(coreDb).find(
          (attempt) => attempt.attempt_id === testEntityId('attempt', `lease_${suffix}`)
        )?.phase
      );

      await runRestartRecoveryThroughMaintenance(coreDb, {
        ...boot.input,
        now: () => '2026-07-05T00:01:01.000Z',
        projectRecoveredTurn: async () => {
          projectionAttempts += 1;
          return { status: 'failed' as const };
        },
      });
      expect(boot.physical).toHaveBeenCalledTimes(1);
      expect(boot.input.cleanupBackendSession).not.toHaveBeenCalled();
      expect(projectionAttempts).toBe(2);
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          getWorkerBackendSession({ sqlite }, testEntityId('attempt', `lease_${suffix}`))
        )
      ).toMatchObject({
        state: 'cleaned',
      });
      expect(
        observeExecutionAttempts(coreDb).find(
          (attempt) => attempt.attempt_id === testEntityId('attempt', `lease_${suffix}`)
        )?.phase
      ).toBe('closing');
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('replays a cleaned zero-input teardown at a later time without duplicating evidence', async () => {
    const coreDb = await createMigratedCoreDb();
    const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
    const workspaceDb = openWorkspaceDb(coreDb.dataRoot, workspaceId);
    const suffix = 'restart_cleaned_evidence_replay';
    const attemptId = testEntityId('attempt', `lease_${suffix}`);

    try {
      applyScopedMigrations(workspaceDb);
      dispatchLease(coreDb, suffix, undefined, false);
      await recordTestAgentEnvironmentPackage(workspaceDb, { suffix, workspaceInputIds: [] });
      await recordBackendSession(coreDb, suffix, 'launching', undefined, true);
      const target = await readmitFixtureOriginalEpoch(coreDb);
      const boot = testClaimedRecovery(coreDb);
      const readReceipt = (db: typeof coreDb) => {
        const { lease } = readRetainedNanoHostSubmission(db, attemptId)!;
        return readAdmittedTestNanoHost(db, (sqlite) =>
          readNanoHostPhysicalCleanupReceipt(sqlite, lease, target)
        );
      };
      const readTeardown = (db: typeof workspaceDb) =>
        listWorkspaceRuntimeEvidence(db, workspaceId).filter(
          (record) => record.phase === 'teardown'
        );

      await expect(
        runRestartRecoveryThroughMaintenance(coreDb, {
          ...boot.input,
          now: () => '2026-07-05T00:01:00.000Z',
          projectRecoveredTurn: async () => {
            throw new Error('crash after cleanup projection');
          },
        })
      ).rejects.toSatisfy((error: unknown) =>
        hasRecoveryFailure(error, 'crash after cleanup projection')
      );
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          getWorkerBackendSession({ sqlite }, testEntityId('attempt', `lease_${suffix}`))
        )
      ).toMatchObject({
        state: 'physical-cleaned',
        updatedAt: '2026-07-05T00:01:00.000Z',
      });
      expect(
        listWorkspaceRuntimeEvidence(workspaceDb, 'ws_00000000-0000-7000-8000-000000000001').filter(
          (record) => record.phase === 'teardown'
        )
      ).toHaveLength(1);

      const receipt = readReceipt(coreDb);
      expect(receipt).toMatchObject({ observedAt: '2026-07-05T00:01:00.000Z' });
      const teardown = readTeardown(workspaceDb);
      expect(teardown[0]?.completedAt).toBe(receipt?.observedAt);
      expect(readFixtureScopedReleaseCount(coreDb, attemptId)).toBe(0);
      await shutdownControlStoreWorkerClient();
      const reopened = openCoreDb(coreDb.dataRoot);
      const reopenedWorkspace = openWorkspaceDb(coreDb.dataRoot, workspaceId);
      try {
        await openAdmittedTestNanoHost(reopened);
        expect(readReceipt(reopened)).toEqual(receipt);
        expect(readTeardown(reopenedWorkspace)).toEqual(teardown);
        const restarted = testClaimedRecovery(reopened);
        await runRestartRecoveryThroughMaintenance(reopened, {
          ...restarted.input,
          now: () => '2026-07-05T00:05:00.000Z',
          projectRecoveredTurn: async () => ({ status: 'failed' as const }),
        });
        expect(restarted.physical).not.toHaveBeenCalled();
        expect(restarted.input.cleanupBackendSession).not.toHaveBeenCalled();
        expect(readReceipt(reopened)).toMatchObject({
          observedAt: receipt?.observedAt,
          cleanup: receipt?.cleanup,
          occurrence: receipt?.occurrence,
          grant: receipt?.grant,
        });
        expect(readTeardown(reopenedWorkspace)).toEqual(teardown);
        expect(readFixtureScopedReleaseCount(reopened, attemptId)).toBe(0);
      } finally {
        reopenedWorkspace.sqlite.close();
        reopened.sqlite.close();
      }

      expect(boot.physical).toHaveBeenCalledTimes(1);
      expect(boot.input.cleanupBackendSession).not.toHaveBeenCalled();
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          getWorkerBackendSession({ sqlite }, testEntityId('attempt', `lease_${suffix}`))
        )
      ).toMatchObject({
        state: 'cleaned',
      });
      expect(
        listWorkspaceRuntimeEvidence(workspaceDb, 'ws_00000000-0000-7000-8000-000000000001').filter(
          (record) => record.phase === 'teardown'
        )
      ).toHaveLength(1);
      expect(
        observeExecutionAttempts(coreDb).find(
          (attempt) => attempt.attempt_id === testEntityId('attempt', `lease_${suffix}`)
        )?.phase
      ).toBe('closing');
    } finally {
      workspaceDb.sqlite.close();
      coreDb.sqlite.close();
    }
  });

  it('projects a pre-anchor product turn once and prevents its durable admission from redispatch', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-restart-product-projection-'));
    const coreDb = openCoreDb(dataRoot);
    applyMigrations(coreDb);
    const store = await createDemoStore({ dataRoot });
    const turnId = testEntityId('tu', 'turn_restart_product_projection');
    const agentSessionId = testEntityId('as', 'as_restart_product_projection');
    const turn = await store.createTurn(
      'ws_00000000-0000-7000-8000-000000000001',
      'th_00000000-0000-7000-8000-000000000001',
      'Recover this turn',
      { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
      null,
      { turnId }
    );
    await store.createAgentSession({
      agentId: 'agent_codex_host',
      createdAt: turn.startedAt ?? '2026-07-05T00:00:01.000Z',
      id: agentSessionId,
      message: null,
      status: 'busy',
      threadId: turn.threadId,
      updatedAt: turn.startedAt ?? '2026-07-05T00:00:01.000Z',
      workspaceId: workspaceIdForOwner(turn.owner),
    });
    ensureLocalUser(coreDb);
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: LOCAL_USER_ID,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    const admission = await createTestQueueEntry(coreDb, {
      backendId: 'nanohost',
      triggerActor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
      queueEntryId: 'queue_product_projection',
      requestId: 'request_product_projection',
      requestedAgentId: 'agent_codex_host',
      threadId: turn.threadId,
      turnId,
      text: 'Recover this turn',
      workspaceId: workspaceIdForOwner(turn.owner),
      now: () => '2026-07-05T00:00:01.000Z',
    });
    attempts.createSchedulerExecutionAttempt(coreDb, {
      entry: admission,
      attemptId: testEntityId('attempt', 'lease_product_projection'),
      preparationInput: { admission },
      now: () => '2026-07-05T00:00:02.000Z',
    });
    attempts.bindSchedulerExecutionAttemptSession(coreDb, {
      attemptId: testEntityId('attempt', 'lease_product_projection'),
      agentSessionId,
    });
    const project = async () => {
      const result = await terminalizeGovernedWorkerTurn({
        agentSessionId,
        completedAt: '2026-07-05T00:01:00.000Z',
        errorCode: 'worker_governance_restart_recovery',
        message: 'Worker execution stopped during NanoCore restart recovery.',
        outcome: 'failed',
        requestId: null,
        store: new FsStore({ dataRoot }),
        turnId,
      });
      expect(result.status).toBe('failed');
      return { status: 'failed' as const };
    };

    try {
      await recoverTestStartup(coreDb, {
        cleanupBackendSession: async () => {
          throw new Error('Pre-anchor recovery must not clean a backend session.');
        },
        now: () => '2026-07-05T00:01:00.000Z',
        projectRecoveredTurn: project,
      });
      await recoverTestStartup(coreDb, {
        cleanupBackendSession: async () => {
          throw new Error('Terminal recovery must not clean a backend session.');
        },
        now: () => '2026-07-05T00:01:01.000Z',
        projectRecoveredTurn: project,
      });

      const restartedStore = new FsStore({ dataRoot });
      expect(restartedStore.getTurnById(turnId)).toMatchObject({
        error: {
          code: 'worker_governance_restart_recovery',
          message: 'Worker execution stopped during NanoCore restart recovery.',
        },
        status: 'failed',
      });
      expect(restartedStore.getAgentSession(agentSessionId)).toMatchObject({
        message: 'Worker execution stopped during NanoCore restart recovery.',
        status: 'failed',
      });
      expect(
        restartedStore
          .getTurnEvents(turnId)
          .filter(
            (event) =>
              event.event === 'turn.completed' &&
              event.data.type === 'turn-completed' &&
              event.data.stopReason === 'error'
          )
      ).toHaveLength(1);
      expect(
        observeExecutionAttempts(coreDb).find(
          (attempt) => attempt.attempt_id === testEntityId('attempt', 'lease_product_projection')
        )?.phase
      ).toBe('closed');

      const turnExecutor = new RejectRecoveredTurnExecutor();
      const retry = await runSchedulerDispatchLoop({
        agentManifests: [
          {
            adapter: 'custom-http',
            deployments: ['local'],
            displayName: 'Codex Agent',
            id: 'agent_codex_host',
            kind: 'custom',
            runtime: 'custom',
            version: '0.0.2',
          },
        ],
        coreDb,
        heartbeatTimeoutMs: 30_000,
        maxDispatches: 1,
        providerRegistry: new ProviderRegistry([]),
        store: restartedStore,
        turnExecutor,
      });
      expect(retry.startedTurns).toEqual([]);
      expect(retry.terminalResult).toEqual({ reason: 'no-queued-entry', status: 'queued' });
      expect(turnExecutor.calls).toEqual([]);
    } finally {
      coreDb.sqlite.close();
    }
  });

  // D72 retires Native health labels as Core phases; D151 forbids absence-derived proof.
  it.each([
    ['open', 'unknown'],
    ['open', 'accepted'],
    ['closing', 'unknown'],
    ['closing', 'accepted'],
  ] as const)(
    'reports a lost Native anchor and retains the original %s/%s operation',
    async (phase, disposition) => {
      const coreDb = await createMigratedCoreDb();
      const suffix = `restart_missing_anchor_${phase}_${disposition}`;
      const cleanup = vi.fn(async () => {});
      const project = vi.fn(async () => ({ status: 'failed' as const }));
      try {
        let row = await loseOriginalBackendAnchor(coreDb, suffix, disposition);
        if (phase === 'closing')
          row = attempts.markSchedulerExecutionAttemptClosing(coreDb, {
            attemptId: row.attemptId,
            cause: 'restart-inspection',
            now: () => '2026-07-05T00:00:09.000Z',
          });
        const input = {
          now: () => '2026-07-05T00:01:00.000Z',
          cleanupBackendSession: cleanup,
          projectRecoveredTurn: project,
        };
        expect(await recoverTestStartup(coreDb, input)).toEqual({
          preparationFailedAttemptIds: [],
          failedAttemptIds: [row.attemptId],
        });
        const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
        try {
          await expect(drainTestRecovery(coreDb, input)).rejects.toSatisfy((error: unknown) =>
            hasRecoveryFailure(error, 'NanoHost recovery owner is unavailable.')
          );
          expect(log.mock.calls.map(([line]) => JSON.parse(line))).toContainEqual(
            expect.objectContaining({
              attributes: expect.objectContaining({
                'openkit.error.code': 'scheduler.native_attempt_recovery_failed',
                'openkit.attempt.id': row.attemptId,
                'openkit.turn.id': row.turnId,
              }),
            })
          );
        } finally {
          log.mockRestore();
        }
        expect(attempts.requireSchedulerExecutionAttempt(coreDb, row.attemptId)).toEqual({
          ...row,
          updatedAt: expect.any(String),
        });
        expect(cleanup).not.toHaveBeenCalled();
        expect(project).not.toHaveBeenCalled();
      } finally {
        coreDb.sqlite.close();
      }
    }
  );

  it('fails a stale pre-anchor lease that has no accepted launch heartbeat', async () => {
    const coreDb = await createMigratedCoreDb();
    const suffix = 'restart_missing_anchor_stale_prelaunch';

    try {
      dispatchLease(coreDb, suffix, { kind: 'user', id: LOCAL_USER_ID }, false);
      coreDb.sqlite
        .prepare(
          "UPDATE scheduler_execution_attempts SET phase = 'closing', terminal_cause = 'startup-timeout' WHERE attempt_id = ?"
        )
        .run(testEntityId('attempt', `lease_${suffix}`));

      await recoverTestStartup(coreDb, {
        now: () => '2026-07-05T00:03:00.000Z',
        projectRecoveredTurn: async () => ({ status: 'failed' as const }),
      });

      expect(
        observeExecutionAttempts(coreDb).find(
          (attempt) => attempt.attempt_id === testEntityId('attempt', `lease_${suffix}`)
        )?.phase
      ).toBe('closed');
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('R22 preserves exclusion for a stale post-launch attempt without a durable backend anchor', async () => {
    const coreDb = await createMigratedCoreDb();
    const suffix = 'restart_missing_anchor_stale_launched';
    const attemptId = testEntityId('attempt', `lease_${suffix}`);
    try {
      const { value: storage } = await openAdmittedTestNanoHost(coreDb);
      dispatchLease(coreDb, suffix, undefined, true, true, undefined, undefined, true);
      const original = attempts.requireSchedulerExecutionAttempt(coreDb, attemptId);
      await postTestNativeWorkerHeartbeat(storage.owner, {
        sandboxBindingRef: original.bindingRef!,
        tokenHash: 'a'.repeat(64),
        sequence: 1,
        observedAt: '2026-07-05T00:00:10.000Z',
        lineage: {
          workspaceId: original.workspaceId,
          threadId: original.threadId,
          turnId: original.turnId,
          agentSessionId: original.agentSessionId!,
          packageSnapshotId: original.inputRef!,
          requestId: fixtureRequestId(`request_${suffix}`),
        },
      });
      removeTestNativeWorkerAnchor(coreDb, attemptId);
      attempts.markSchedulerExecutionAttemptClosing(coreDb, {
        attemptId,
        cause: 'heartbeat-timeout',
        now: () => '2026-07-05T00:01:00.000Z',
      });
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          hasNanoHostAttemptPreEffectProof(coreDb, attemptId, { sqlite })
        )
      ).toBe(false);
      const neverMutate = vi.fn(async () => {
        throw new Error('Recovery cannot act without the original Native anchor.');
      });
      const input = testRecoveryInput(coreDb, {
        now: () => '2026-07-05T00:01:00.000Z',
        projectRecoveredTurn: async () => ({ status: 'failed' as const }),
        admittedNanoHostRecovery: {
          state: 'ready',
          value: {
            owner: storage.owner,
            close: neverMutate,
            commit: neverMutate,
            cleanup: neverMutate,
            reconcileFinal: neverMutate,
          },
        },
      });
      const recovery = await runSchedulerRestartRecovery(coreDb, input);
      expect(recovery).toEqual({ preparationFailedAttemptIds: [], failedAttemptIds: [] });
      await expect(classifyNanoHostAttemptsAfterRestart(coreDb, input)).resolves.toEqual({
        failedAttemptIds: [attemptId],
      });
      expect(neverMutate).not.toHaveBeenCalled();
      expect(attempts.requireSchedulerExecutionAttempt(coreDb, attemptId)).toMatchObject({
        operationId: original.operationId,
        fenceRef: null,
      });
      expect(['open', 'closing']).toContain(
        observeExecutionAttempts(coreDb).find((row) => row.attempt_id === attemptId)?.phase
      );
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('does not treat a stale starting lease without a heartbeat as proven pre-anchor', async () => {
    const coreDb = await createMigratedCoreDb();
    const suffix = 'restart_missing_anchor_stale_starting';

    try {
      const original = await loseOriginalBackendAnchor(coreDb, suffix);
      attempts.markSchedulerExecutionAttemptClosing(coreDb, {
        attemptId: original.attemptId,
        cause: 'heartbeat-timeout',
        now: () => '2026-07-05T00:02:00.000Z',
      });

      const recovery = await recoverTestStartup(coreDb, {
        now: () => '2026-07-05T00:01:00.000Z',
        projectRecoveredTurn: async () => ({ status: 'failed' as const }),
      });
      expect(recovery).toEqual({
        preparationFailedAttemptIds: [],
        failedAttemptIds: [original.attemptId],
      });
      expect(attempts.requireSchedulerExecutionAttempt(coreDb, original.attemptId)).toMatchObject({
        operationId: original.operationId,
        fenceRef: null,
      });
      expect(['open', 'closing']).toContain(
        observeExecutionAttempts(coreDb).find(
          (attempt) => attempt.attempt_id === testEntityId('attempt', `lease_${suffix}`)
        )?.phase
      );
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('fails closed for an expired closing attempt without authoritative cleanup proof', async () => {
    const coreDb = await createMigratedCoreDb();
    const suffix = 'restart_missing_anchor_expired_releasing';

    try {
      const original = await loseOriginalBackendAnchor(coreDb, suffix);
      beginOwnedAttemptCloseout(coreDb, {
        attemptId: original.attemptId,
        now: () => '2026-07-05T00:00:10.000Z',
        firstTerminalCause: 'worker-final-status',
      });

      const recovery = await recoverTestStartup(coreDb, {
        now: () => '2026-07-05T00:06:00.000Z',
        projectRecoveredTurn: async () => ({ status: 'failed' as const }),
      });
      expect(recovery).toEqual({
        preparationFailedAttemptIds: [],
        failedAttemptIds: [original.attemptId],
      });
      expect(attempts.requireSchedulerExecutionAttempt(coreDb, original.attemptId)).toMatchObject({
        operationId: original.operationId,
        fenceRef: null,
      });
      expect(
        observeExecutionAttempts(coreDb).find(
          (attempt) => attempt.attempt_id === testEntityId('attempt', `lease_${suffix}`)
        )?.phase
      ).toBe('closing');
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('projects recovery into the owner-independent workspace for a non-local admission user', async () => {
    const coreDb = await createMigratedCoreDb();
    const workspaceDb = openWorkspaceDb(coreDb.dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
    const suffix = 'restart_owner_workspace';
    const triggerActor = {
      kind: 'automation',
      id: 'auto_00000000-0000-73dc-834d-c91037b20d64',
      responsibleUserId: 'usr_00000000-0000-7177-883a-d86169c75e9b',
    } as const;

    try {
      applyScopedMigrations(workspaceDb);
      dispatchLease(coreDb, suffix, triggerActor, false);
      await recordTestAgentEnvironmentPackage(workspaceDb, {
        suffix,
        triggerActor,
        workspaceInputIds: [],
      });
      await recordBackendSession(coreDb, suffix, 'launching', undefined, true);
      await readmitFixtureOriginalEpoch(coreDb);
      const boot = testClaimedRecovery(coreDb);

      await runRestartRecoveryThroughMaintenance(coreDb, {
        ...boot.input,
        now: () => '2026-07-05T00:01:00.000Z',
        projectRecoveredTurn: async () => ({ status: 'failed' as const }),
      });

      expect(boot.physical).toHaveBeenCalledOnce();
      expect(boot.input.cleanupBackendSession).not.toHaveBeenCalled();
      expect(
        listWorkspaceRuntimeEvidence(workspaceDb, 'ws_00000000-0000-7000-8000-000000000001').filter(
          (record) => record.phase === 'teardown'
        )
      ).toHaveLength(1);
    } finally {
      workspaceDb.sqlite.close();
      coreDb.sqlite.close();
    }
  });

  it('rejects restart recovery when the package trigger actor differs from admission', async () => {
    const coreDb = await createMigratedCoreDb();
    const workspaceDb = openWorkspaceDb(coreDb.dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
    const suffix = 'restart_actor_mismatch';
    let cleanupCalls = 0;

    try {
      applyScopedMigrations(workspaceDb);
      dispatchLease(
        coreDb,
        suffix,
        {
          kind: 'automation',
          id: 'auto_00000000-0000-77b8-960a-a219c6ca839d',
          responsibleUserId: 'usr_00000000-0000-7177-883a-d86169c75e9b',
        },
        false
      );
      await recordTestAgentEnvironmentPackage(workspaceDb, {
        suffix,
        triggerActor: {
          kind: 'automation',
          id: 'auto_00000000-0000-727a-ad55-397eb258b17f',
          responsibleUserId: 'usr_00000000-0000-7177-883a-d86169c75e9b',
        },
        workspaceInputIds: [],
      });
      await recordBackendSession(coreDb, suffix, 'launching', undefined, true);

      await expect(
        runRestartRecoveryThroughMaintenance(coreDb, {
          cleanupBackendSession: async () => {
            cleanupCalls += 1;
          },
          now: () => '2026-07-05T00:01:00.000Z',
          projectRecoveredTurn: async () => ({ status: 'failed' as const }),
        })
      ).rejects.toSatisfy((error: unknown) =>
        hasRecoveryFailure(error, 'does not match scheduler trigger actor')
      );

      // AEP 273/293 and Scheduler 76 keep contradictory authority from cleanup effects.
      expect(cleanupCalls).toBe(0);
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          getWorkerBackendSession({ sqlite }, testEntityId('attempt', `lease_${suffix}`))
        )
      ).toMatchObject({
        physicalCleanedAt: null,
      });
      expect(
        attempts.requireSchedulerExecutionAttempt(
          coreDb,
          testEntityId('attempt', `lease_${suffix}`)
        )
      ).toMatchObject({
        phase: 'closing',
        operationId: fixtureSubmitOperationId(suffix),
        disposition: 'unknown',
        fenceRef: null,
      });
    } finally {
      workspaceDb.sqlite.close();
      coreDb.sqlite.close();
    }
  });

  it('attempts every anchored cleanup before reporting aggregated restart failure', async () => {
    const coreDb = await createMigratedCoreDb();
    const cleanupCalls: string[] = [];

    const recover = runRestartRecoveryThroughMaintenance;
    try {
      dispatchLease(coreDb, 'aggregate_a', undefined, false);
      const siblingWorkspace = await createIndependentRecoveryWorkspace(
        coreDb,
        new FsStore({ dataRoot: coreDb.dataRoot })
      );
      dispatchLease(
        coreDb,
        'aggregate_b',
        undefined,
        false,
        true,
        undefined,
        undefined,
        false,
        siblingWorkspace
      );
      await recordBackendSession(coreDb, 'aggregate_a', 'launching', undefined, true);
      await recordBackendSession(coreDb, 'aggregate_b', 'launching', undefined, true);
      await readmitFixtureOriginalEpoch(coreDb);
      const boot = testClaimedRecovery(coreDb);
      const physical = boot.physical.getMockImplementation()!;
      const runRestartRecoveryThroughMaintenance: typeof recover = (db, input) => {
        boot.physical.mockImplementation(async (identity, carriage) => {
          await input.cleanupBackendSession?.(identity);
          return physical(identity, carriage);
        });
        return recover(db, { ...boot.input, ...input });
      };

      await expect(
        runRestartRecoveryThroughMaintenance(coreDb, {
          cleanupBackendSession: async (session) => {
            cleanupCalls.push(session.backendSessionId);
            if (session.backendSessionId === testNanoHostBackendSessionId('aggregate_a')) {
              throw new Error('aggregate cleanup A failed');
            }
          },
          now: () => '2026-07-05T00:01:00.000Z',
          projectRecoveredTurn: async () => ({ status: 'failed' as const }),
        })
      ).rejects.toSatisfy((error: unknown) =>
        hasRecoveryFailure(error, 'aggregate cleanup A failed')
      );

      expect(cleanupCalls).toEqual([
        testNanoHostBackendSessionId('aggregate_a'),
        testNanoHostBackendSessionId('aggregate_b'),
      ]);
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          getWorkerBackendSession({ sqlite }, testEntityId('attempt', 'lease_aggregate_a'))
        )
      ).toMatchObject({
        state: 'cleanup-failed',
      });
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          getWorkerBackendSession({ sqlite }, testEntityId('attempt', 'lease_aggregate_b'))
        )
      ).toMatchObject({
        state: 'cleaned',
      });
      expect(
        observeExecutionAttempts(coreDb).find(
          (attempt) => attempt.attempt_id === testEntityId('attempt', 'lease_aggregate_b')
        )?.phase
      ).toBe('closing');
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('fences mismatched product lineage before any physical cleanup', async () => {
    const coreDb = await createMigratedCoreDb();
    let cleanupCalls = 0;

    try {
      dispatchLease(coreDb, 'mismatched_package', undefined, false);
      await recordBackendSession(coreDb, 'mismatched_package', 'launching', undefined, true);
      await seedAdmittedTestNanoHost(coreDb, (sqlite) => {
        sqlite
          .prepare('UPDATE worker_backend_sessions SET thread_id = ? WHERE attempt_id = ?')
          .run('thread_attacker', testEntityId('attempt', 'lease_mismatched_package'));
      });

      await expect(
        recoverTestStartup(coreDb, {
          cleanupBackendSession: async () => {
            cleanupCalls += 1;
          },
          now: () => '2026-07-05T00:01:00.000Z',
          projectRecoveredTurn: async () => ({ status: 'failed' as const }),
        })
      ).resolves.toMatchObject({
        failedAttemptIds: [testEntityId('attempt', 'lease_mismatched_package')],
      });

      expect(cleanupCalls).toBe(0);
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          getWorkerBackendSession({ sqlite }, testEntityId('attempt', 'lease_mismatched_package'))
        )
      ).toMatchObject({
        state: 'launching',
      });
      expect(['open', 'closing']).toContain(
        observeExecutionAttempts(coreDb).find(
          (attempt) => attempt.attempt_id === testEntityId('attempt', 'lease_mismatched_package')
        )?.phase
      );
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('boots with an unowned backend anchor and retires it after definite cleanup', async () => {
    const coreDb = await createMigratedCoreDb();

    try {
      dispatchLease(coreDb, 'orphan_anchor', undefined, false);
      await recordBackendSession(coreDb, 'orphan_anchor', 'launching', undefined, true);
      // Retain the canonical Core owner: D111 retires residency with no live attempt, while missing ownership remains fenced.
      const closing = attempts.markSchedulerExecutionAttemptClosing(coreDb, {
        attemptId: testEntityId('attempt', 'lease_orphan_anchor'),
        cause: 'modeled-terminal-handoff',
      });
      const proof = {
        terminalHandoff: true,
        output: true,
        evidence: true,
        outsideWorkspaceCollection: true,
        integrationDrain: true,
        routesRevoked: true,
      } as const;
      const correlation = attempts.schedulerExecutionCorrelation(closing);
      const released = await new SimulatedTurnExecutor({ coreDb }).release({
        ...correlation,
        proof,
      });
      attempts.closeSchedulerExecutionAttemptWithFence(coreDb, {
        correlation,
        proof,
        fenceRef: released.fenceRef!,
      });

      const before = attempts.requireSchedulerExecutionAttempt(coreDb, closing.attemptId);
      await readmitFixtureOriginalEpoch(coreDb);
      const boot = testClaimedRecovery(coreDb);
      await recoverTestStartup(coreDb, boot.input);
      expect(boot.physical).not.toHaveBeenCalled();
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          getWorkerBackendSession({ sqlite }, testEntityId('attempt', 'lease_orphan_anchor'))
        )
      ).toMatchObject({
        state: 'launching',
      });

      await drainTestRecovery(coreDb, boot.input);
      expect(boot.physical).toHaveBeenCalledTimes(1);
      expect(boot.input.cleanupBackendSession).not.toHaveBeenCalled();
      expect(attempts.requireSchedulerExecutionAttempt(coreDb, closing.attemptId)).toEqual(before);
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          getWorkerBackendSession({ sqlite }, testEntityId('attempt', 'lease_orphan_anchor'))
        )
      ).toMatchObject({
        state: 'cleaned',
      });

      expect(
        coreDb.sqlite
          .prepare(
            "SELECT action FROM audit_events WHERE action = 'scheduler.orphan-backend-retired'"
          )
          .get()
      ).toEqual({ action: 'scheduler.orphan-backend-retired' });
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('keeps an unowned effect-capable binding fenced when physical cleanup fails', async () => {
    const coreDb = await createMigratedCoreDb();
    try {
      dispatchLease(coreDb, 'orphan_cleanup_failure', undefined, false);
      await recordBackendSession(coreDb, 'orphan_cleanup_failure', 'launching', undefined, true);
      // Retain the canonical Core owner: D111 retires residency with no live attempt, while missing ownership remains fenced.
      const closing = attempts.markSchedulerExecutionAttemptClosing(coreDb, {
        attemptId: testEntityId('attempt', 'lease_orphan_cleanup_failure'),
        cause: 'modeled-terminal-handoff',
      });
      const proof = {
        terminalHandoff: true,
        output: true,
        evidence: true,
        outsideWorkspaceCollection: true,
        integrationDrain: true,
        routesRevoked: true,
      } as const;
      const correlation = attempts.schedulerExecutionCorrelation(closing);
      const released = await new SimulatedTurnExecutor({ coreDb }).release({
        ...correlation,
        proof,
      });
      attempts.closeSchedulerExecutionAttemptWithFence(coreDb, {
        correlation,
        proof,
        fenceRef: released.fenceRef!,
      });
      const boot = testClaimedRecovery(coreDb);
      boot.physical.mockRejectedValueOnce(new Error('backend unavailable'));
      await recoverTestStartup(coreDb, boot.input);
      await expect(drainTestRecovery(coreDb, boot.input)).rejects.toSatisfy((error: unknown) =>
        hasRecoveryFailure(error, 'backend unavailable')
      );
      expect(boot.physical).toHaveBeenCalledTimes(1);
      expect(boot.commitOrphanAudit).not.toHaveBeenCalled();
      expect(boot.input.cleanupBackendSession).not.toHaveBeenCalled();
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          getWorkerBackendSession(
            { sqlite },
            testEntityId('attempt', 'lease_orphan_cleanup_failure')
          )
        )
      ).toMatchObject({
        state: 'cleanup-failed',
      });
    } finally {
      coreDb.sqlite.close();
    }
  });

  /** Makes the FC4 orphan fixture prove its original cleanup through the admitted Boot owner. */
  async function preparedOrphanRetirement(coreDb: CoreDb, suffix: string) {
    dispatchLease(coreDb, suffix, undefined, false);
    await recordBackendSession(coreDb, suffix, 'launching', undefined, true);
    // Retain the canonical Core owner: D111 retires residency with no live attempt, while missing ownership remains fenced.
    const closing = attempts.markSchedulerExecutionAttemptClosing(coreDb, {
      attemptId: testEntityId('attempt', `lease_${suffix}`),
      cause: 'modeled-terminal-handoff',
    });
    const proof = {
      terminalHandoff: true,
      output: true,
      evidence: true,
      outsideWorkspaceCollection: true,
      integrationDrain: true,
      routesRevoked: true,
    } as const;
    const correlation = attempts.schedulerExecutionCorrelation(closing);
    const released = await new SimulatedTurnExecutor({ coreDb }).release({
      ...correlation,
      proof,
    });
    attempts.closeSchedulerExecutionAttemptWithFence(coreDb, {
      correlation,
      proof,
      fenceRef: released.fenceRef!,
    });
    const target = await readmitFixtureOriginalEpoch(coreDb);
    const first = testClaimedRecovery(coreDb);
    const lease = readRetainedNanoHostSubmission(coreDb, closing.attemptId)!.lease;
    const { session, proof: originalProof } = readAdmittedTestNanoHost(coreDb, (sqlite) =>
      readNanoHostRecoveryLease(sqlite, lease)
    );
    const { backendKind, ...placement } = session;
    if (backendKind !== 'openshell') throw new Error('Expected the original NanoHost binding.');
    const original = await first.recovery.claimCleanup({
      lease,
      session,
      proof: originalProof,
      identity: {
        backendKind,
        agentSessionId: placement.agentSessionId,
        backendSessionId: placement.backendSessionId,
        deploymentId: placement.deploymentId,
        packageSnapshotId: placement.packageSnapshotId,
        runtimeTargetId: placement.runtimeTargetId,
        stagingDirectoryRef: placement.stagingDirectoryRef,
        transientProviderInstanceId: placement.transientProviderInstanceId,
      },
      target,
      finalDecision: null,
      firstOperation: 'bridge.close',
      authorize: () => true,
      now: first.input.now,
    });
    expect(original).toMatchObject({ state: 'ready', value: { observedAt: first.input.now() } });
    expect(first.physical).toHaveBeenCalledOnce();
    expect(
      readAdmittedTestNanoHost(coreDb, (sqlite) =>
        readNanoHostPhysicalCleanupReceipt(sqlite, lease, target)
      )
    ).toMatchObject({ observedAt: first.input.now() });
    return { lease, first };
  }

  describe('native orphan backend retirement tuple', () => {
    it.each([
      {
        title:
          'commits only the exact cleaned transition and original Server Audit, then reopens both',
        auditFault: false,
      },
      {
        title: 'rolls the cleaned transition and Audit back together on a real Audit SQL fault',
        auditFault: true,
      },
    ])('$title', async ({ auditFault }) => {
      const coreDb = await createMigratedCoreDb();
      try {
        const { lease } = await preparedOrphanRetirement(coreDb, 'orphan_tuple');
        const native = () =>
          readAdmittedTestNanoHost(
            coreDb,
            (sqlite) =>
              sqlite
                .prepare('SELECT * FROM worker_backend_sessions WHERE attempt_id=?')
                .get(lease.attempt.attemptId) as Record<string, unknown>
          );
        const audits = () =>
          coreDb.sqlite
            .prepare('SELECT * FROM audit_events ORDER BY audit_event_id')
            .all() as Record<string, unknown>[];
        const original = native();
        const before = audits();
        const current = readAdmittedTestNanoHost(coreDb, (sqlite) =>
          readNanoHostRecoveryLease(sqlite, lease)
        );
        const observedAt = '2026-07-05T00:01:01.000Z';
        const input = {
          kind: 'retire-orphan' as const,
          lease,
          expectedSession: current.session,
          expectedRecovery: current.proof,
          observedAt,
        };
        let boot = testClaimedRecovery(coreDb);
        if (auditFault) {
          coreDb.sqlite.exec(`CREATE TRIGGER reject_orphan_retirement_audit BEFORE INSERT ON audit_events
            WHEN NEW.action = 'scheduler.orphan-backend-retired'
            BEGIN SELECT RAISE(ABORT, 'orphan retirement Audit fault'); END`);
          try {
            await expect(boot.recovery.commit(input)).resolves.toMatchObject({
              state: 'unavailable',
            });
            expect(boot.commitOrphanAudit).toHaveBeenCalledOnce();
            await expect(boot.commitOrphanAudit.mock.results[0]!.value).rejects.toMatchObject({
              code: 'constraint',
              commit: 'not-committed',
            });
            expect(boot.retire).not.toHaveBeenCalled();
            expect(native()).toEqual(original);
            expect(audits()).toEqual(before);
            await shutdownControlStoreWorkerClient();
            await openAdmittedTestNanoHost(coreDb);
            expect(native()).toEqual(original);
            expect(audits()).toEqual(before);
          } finally {
            coreDb.sqlite.exec('DROP TRIGGER IF EXISTS reject_orphan_retirement_audit');
          }
          boot = testClaimedRecovery(coreDb);
        }
        await expect(boot.recovery.commit(input)).resolves.toMatchObject({
          state: 'ready',
          value: { state: 'cleaned', updatedAt: observedAt },
        });
        expect(native()).toEqual({ ...original, state: 'cleaned', updated_at: observedAt });
        const after = audits();
        expect(after).toHaveLength(before.length + 1);
        expect(
          after.filter(
            (row) => !before.some((prior) => prior.audit_event_id === row.audit_event_id)
          )
        ).toEqual([
          expect.objectContaining({
            schema_version: 1,
            action: 'scheduler.orphan-backend-retired',
            category: 'system',
            outcome: 'succeeded',
            resource: `server:worker-backend-session:${lease.attempt.attemptId}`,
            severity: 'warning',
            summary: 'Unowned worker backend session physically cleaned and retired.',
            workspace_id: lease.attempt.workspaceId,
            thread_id: lease.attempt.threadId,
            turn_id: lease.attempt.turnId,
            agent_session_id: lease.attempt.agentSessionId,
          }),
        ]);
        expect(boot.commitOrphanAudit).toHaveBeenCalledOnce();
        expect(boot.retire).toHaveBeenCalledOnce();
        expect(boot.physical).not.toHaveBeenCalled();
        expect(coreDb.sqlite.inTransaction).toBe(false);
        const cleaned = native();
        await shutdownControlStoreWorkerClient();
        await openAdmittedTestNanoHost(coreDb);
        const replay = testClaimedRecovery(coreDb);
        await drainTestRecovery(coreDb, replay.input);
        expect(native()).toEqual(cleaned);
        expect(audits()).toEqual(after);
        expect(replay.commitOrphanAudit).not.toHaveBeenCalled();
        expect(replay.physical).not.toHaveBeenCalled();
      } finally {
        coreDb.sqlite.close();
      }
    });
  });

  it('finishes retirement of an orphan already physically cleaned before restart', async () => {
    const coreDb = await createMigratedCoreDb();
    try {
      await preparedOrphanRetirement(coreDb, 'orphan_physical_cleaned');
      await shutdownControlStoreWorkerClient();
      await openAdmittedTestNanoHost(coreDb);
      const boot = testClaimedRecovery(coreDb);
      boot.commitOrphanAudit.mockImplementationOnce(async (input) => {
        await boot.owner.commitOrphanAudit(input);
        throw new Error('Original Audit acknowledgement was lost.');
      });
      const retire = boot.retire.getMockImplementation()!;
      boot.retire.mockImplementationOnce((input, audit) =>
        retire(input, { ...audit, requestId: `${audit.requestId}-conflict` })
      );
      await recoverTestStartup(coreDb, boot.input);
      await expect(drainTestRecovery(coreDb, boot.input)).rejects.toSatisfy((error: unknown) =>
        hasRecoveryFailure(error, 'requires the original writer acknowledgement')
      );
      expect(boot.physical).not.toHaveBeenCalled();
      expect(boot.commitOrphanAudit).toHaveBeenCalledOnce();
      const audit = coreDb.sqlite.prepare(
        "SELECT audit_event_id, request_id, created_at FROM audit_events WHERE action='scheduler.orphan-backend-retired'"
      );
      const records = audit.all();
      expect(records).toEqual([
        expect.objectContaining({
          audit_event_id: expect.any(String),
          request_id: expect.any(String),
          created_at: boot.input.now(),
        }),
      ]);
      await shutdownControlStoreWorkerClient();
      await openAdmittedTestNanoHost(coreDb);
      const resumed = testClaimedRecovery(coreDb);
      await drainTestRecovery(coreDb, resumed.input);
      expect(audit.all()).toEqual(records);
      expect(resumed.physical).not.toHaveBeenCalled();
      expect(resumed.commitOrphanAudit).not.toHaveBeenCalled();
      expect(resumed.retire).toHaveBeenCalledOnce();
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          getWorkerBackendSession(
            { sqlite },
            testEntityId('attempt', 'lease_orphan_physical_cleaned')
          )
        )
      ).toMatchObject({
        state: 'cleaned',
      });
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('retires a terminal lease backend anchor without changing that lease', async () => {
    const coreDb = await createMigratedCoreDb();

    try {
      dispatchLease(coreDb, 'terminal_dirty_anchor', undefined, false);
      await recordBackendSession(coreDb, 'terminal_dirty_anchor', 'launching', undefined, true);
      const closing = attempts.markSchedulerExecutionAttemptClosing(coreDb, {
        attemptId: testEntityId('attempt', 'lease_terminal_dirty_anchor'),
        cause: 'terminal-product-handoff',
      });
      const proof = {
        terminalHandoff: true,
        output: true,
        evidence: true,
        outsideWorkspaceCollection: true,
        integrationDrain: true,
        routesRevoked: true,
      } as const;
      attempts.closeSchedulerExecutionAttemptWithFence(coreDb, {
        correlation: attempts.schedulerExecutionCorrelation(closing),
        proof,
        fenceRef: 'modeled-terminal-native-residency',
      });

      const before = attempts.requireSchedulerExecutionAttempt(coreDb, closing.attemptId);
      await readmitFixtureOriginalEpoch(coreDb);
      const boot = testClaimedRecovery(coreDb);
      await recoverTestStartup(coreDb, boot.input);
      expect(boot.physical).not.toHaveBeenCalled();
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          getWorkerBackendSession(
            { sqlite },
            testEntityId('attempt', 'lease_terminal_dirty_anchor')
          )
        )
      ).toMatchObject({
        state: 'launching',
      });

      await drainTestRecovery(coreDb, boot.input);
      expect(boot.physical).toHaveBeenCalledTimes(1);
      expect(boot.input.cleanupBackendSession).not.toHaveBeenCalled();
      expect(attempts.requireSchedulerExecutionAttempt(coreDb, closing.attemptId)).toEqual(before);
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          getWorkerBackendSession(
            { sqlite },
            testEntityId('attempt', 'lease_terminal_dirty_anchor')
          )
        )
      ).toMatchObject({
        state: 'cleaned',
      });

      expect(
        observeExecutionAttempts(coreDb).find(
          (attempt) => attempt.attempt_id === testEntityId('attempt', 'lease_terminal_dirty_anchor')
        )?.phase
      ).toBe('closed');
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('records each unowned effect-capable binding cleanup independently', async () => {
    const coreDb = await createMigratedCoreDb();
    const store = new FsStore({ dataRoot: coreDb.dataRoot });
    try {
      const secondWorkspace = await createIndependentRecoveryWorkspace(coreDb, store);
      for (const suffix of ['shared_first', 'shared_second']) {
        dispatchLease(
          coreDb,
          suffix,
          undefined,
          false,
          true,
          undefined,
          undefined,
          false,
          suffix === 'shared_second' ? secondWorkspace : undefined
        );
        await recordBackendSession(coreDb, suffix, 'launching', undefined, true);
        // Retain the canonical Core owner: D111 retires residency with no live attempt, while missing ownership remains fenced.
        const closing = attempts.markSchedulerExecutionAttemptClosing(coreDb, {
          attemptId: testEntityId('attempt', `lease_${suffix}`),
          cause: 'modeled-terminal-handoff',
        });
        const proof = {
          terminalHandoff: true,
          output: true,
          evidence: true,
          outsideWorkspaceCollection: true,
          integrationDrain: true,
          routesRevoked: true,
        } as const;
        const correlation = attempts.schedulerExecutionCorrelation(closing);
        const released = await new SimulatedTurnExecutor({ coreDb }).release({
          ...correlation,
          proof,
        });
        attempts.closeSchedulerExecutionAttemptWithFence(coreDb, {
          correlation,
          proof,
          fenceRef: released.fenceRef!,
        });
      }
      const survivorWorkspace = await createIndependentRecoveryWorkspace(coreDb, store);
      await prepareReconnectLease(
        coreDb,
        'unrelated_survivor',
        true,
        undefined,
        undefined,
        survivorWorkspace,
        (at) => new Date(Date.parse(at) + 45_000).toISOString()
      );
      const unrelated = readAdmittedTestNanoHost(coreDb, (sqlite) =>
        getWorkerBackendSession({ sqlite }, testEntityId('attempt', 'lease_unrelated_survivor'))
      );
      await recoverTestStartup(coreDb, {
        now: () => '2026-07-05T00:01:00.000Z',
        projectRecoveredTurn: async () => ({ status: 'failed' as const }),
      });
      const recovery = testFixtureClaimedRecovery(coreDb);
      let cleanupCalls = 0;
      await recovery.drain(coreDb, {
        cleanupBackendSession: async () => {
          cleanupCalls += 1;
        },
        now: () => '2026-07-05T00:01:00.000Z',
        projectRecoveredTurn: async () => ({ status: 'failed' as const }),
      });
      expect(cleanupCalls).toBe(2);
      for (const suffix of ['shared_first', 'shared_second']) {
        expect(
          readAdmittedTestNanoHost(coreDb, (sqlite) =>
            getWorkerBackendSession({ sqlite }, testEntityId('attempt', `lease_${suffix}`))
          )
        ).toMatchObject({
          state: 'cleaned',
        });
      }

      expect(
        coreDb.sqlite
          .prepare(
            "SELECT COUNT(*) AS count FROM audit_events WHERE action = 'scheduler.orphan-backend-retired'"
          )
          .get()
      ).toEqual({ count: 2 });
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          getWorkerBackendSession({ sqlite }, testEntityId('attempt', 'lease_unrelated_survivor'))
        )
      ).toEqual(unrelated);
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('records one exact cleanup independently while the other failed boundary stays fenced', async () => {
    const coreDb = await createMigratedCoreDb();
    const store = new FsStore({ dataRoot: coreDb.dataRoot });
    try {
      const secondWorkspace = await createIndependentRecoveryWorkspace(coreDb, store);
      for (const suffix of ['failed_shared_first', 'failed_shared_second']) {
        dispatchLease(
          coreDb,
          suffix,
          undefined,
          false,
          true,
          undefined,
          undefined,
          false,
          suffix === 'failed_shared_second' ? secondWorkspace : undefined
        );
        await recordBackendSession(coreDb, suffix, 'launching', undefined, true);
        // Retain the canonical Core owner: D111 retires residency with no live attempt, while missing ownership remains fenced.
        const closing = attempts.markSchedulerExecutionAttemptClosing(coreDb, {
          attemptId: testEntityId('attempt', `lease_${suffix}`),
          cause: 'modeled-terminal-handoff',
        });
        const proof = {
          terminalHandoff: true,
          output: true,
          evidence: true,
          outsideWorkspaceCollection: true,
          integrationDrain: true,
          routesRevoked: true,
        } as const;
        const correlation = attempts.schedulerExecutionCorrelation(closing);
        const released = await new SimulatedTurnExecutor({ coreDb }).release({
          ...correlation,
          proof,
        });
        attempts.closeSchedulerExecutionAttemptWithFence(coreDb, {
          correlation,
          proof,
          fenceRef: released.fenceRef!,
        });
      }
      const survivorWorkspace = await createIndependentRecoveryWorkspace(coreDb, store);
      await prepareReconnectLease(
        coreDb,
        'unrelated_survivor',
        true,
        undefined,
        undefined,
        survivorWorkspace,
        (at) => new Date(Date.parse(at) + 45_000).toISOString()
      );
      const unrelated = readAdmittedTestNanoHost(coreDb, (sqlite) =>
        getWorkerBackendSession({ sqlite }, testEntityId('attempt', 'lease_unrelated_survivor'))
      );
      await recoverTestStartup(coreDb, {
        now: () => '2026-07-05T00:01:00.000Z',
        projectRecoveredTurn: async () => ({ status: 'failed' as const }),
      });
      const recovery = testFixtureClaimedRecovery(coreDb);
      const drainTestRecovery = recovery.drain;
      await expect(
        drainTestRecovery(coreDb, {
          cleanupBackendSession: async (session) => {
            if (session.agentSessionId === testEntityId('as', 'as_failed_shared_second'))
              throw new Error('second cleanup unavailable');
          },
          now: () => '2026-07-05T00:01:00.000Z',
          projectRecoveredTurn: async () => ({ status: 'failed' as const }),
        })
      ).rejects.toSatisfy((error: unknown) =>
        hasRecoveryFailure(error, 'second cleanup unavailable')
      );
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          getWorkerBackendSession({ sqlite }, testEntityId('attempt', 'lease_failed_shared_first'))
        )
      ).toMatchObject({
        state: 'cleaned',
      });
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          getWorkerBackendSession({ sqlite }, testEntityId('attempt', 'lease_failed_shared_second'))
        )
      ).toMatchObject({
        state: 'cleanup-failed',
      });
      expect(
        coreDb.sqlite
          .prepare(
            "SELECT COUNT(*) AS count FROM audit_events WHERE action = 'scheduler.orphan-backend-retired'"
          )
          .get()
      ).toEqual({ count: 1 });

      await fenceTestRecoveryEpoch(coreDb, '2026-07-05T00:01:59.000Z');
      await expect(
        recovery.settleFenced(coreDb, {
          now: () => '2026-07-05T00:02:00.000Z',
          projectRecoveredTurn: async () => ({ status: 'failed' as const }),
        })
      ).rejects.toBeInstanceOf(AggregateError);
      await expect(recovery.physical.mock.results.at(-1)?.value).resolves.toMatchObject({
        kind: 'epoch-fenced',
        proof: { originPhysicalEpoch: TEST_NANOHOST_PHYSICAL_EPOCH },
      });
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          getWorkerBackendSession({ sqlite }, testEntityId('attempt', 'lease_failed_shared_first'))
        )
      ).toMatchObject({
        state: 'cleaned',
      });
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          getWorkerBackendSession({ sqlite }, testEntityId('attempt', 'lease_failed_shared_second'))
        )
      ).toMatchObject({
        state: 'cleanup-failed',
        physicalCleanedAt: null,
      });
      expect(
        coreDb.sqlite
          .prepare(
            "SELECT COUNT(*) AS count FROM audit_events WHERE action = 'scheduler.orphan-backend-retired'"
          )
          .get()
      ).toEqual({ count: 1 });
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          getWorkerBackendSession({ sqlite }, testEntityId('attempt', 'lease_unrelated_survivor'))
        )
      ).toEqual(unrelated);
    } finally {
      coreDb.sqlite.close();
    }
  });
});

describe('minimal scheduler reconnect contract', () => {
  it('cleans a sequence-zero-only process without claiming it launched work', async () => {
    const coreDb = await createMigratedCoreDb();

    try {
      await prepareReconnectLease(coreDb, 'prelaunch_only', false);
      const attemptId = testEntityId('attempt', 'lease_prelaunch_only');
      const original = requireNanoHostExecutionAttempt(coreDb, attemptId);
      expect(original.lastWorkerSequence).toBe(0);
      await readmitFixtureOriginalEpoch(coreDb);
      const boot = testClaimedRecovery(coreDb);
      await runRestartRecoveryThroughMaintenance(coreDb, {
        ...boot.input,
        now: () => '2026-07-05T00:01:00.000Z',
        projectRecoveredTurn: async () => ({ status: 'failed' as const }),
      });

      expect(boot.physical).toHaveBeenCalledOnce();
      expect(boot.input.cleanupBackendSession).not.toHaveBeenCalled();
      expect(requireNanoHostExecutionAttempt(coreDb, attemptId)).toMatchObject({
        lastAcceptedHeartbeatAt: original.lastAcceptedHeartbeatAt,
        lastWorkerSequence: 0,
      });
      expect(
        observeExecutionAttempts(coreDb).find(
          (attempt) => attempt.attempt_id === testEntityId('attempt', 'lease_prelaunch_only')
        )?.phase
      ).toBe('closing');
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('arms one bounded awaiting-reconnect lease without extending its deadline on replay', async () => {
    const coreDb = await createMigratedCoreDb();
    let projectionCalls = 0;

    try {
      await prepareReconnectLease(coreDb, 'bounded_reconnect');
      await runRestartRecoveryThroughMaintenance(coreDb, {
        cleanupBackendSession: async () => {
          throw new Error('An eligible survivor must not be cleaned before its deadline.');
        },
        now: () => '2026-07-05T00:01:00.000Z',
        projectRecoveredTurn: async () => {
          projectionCalls += 1;
          return { status: 'failed' as const };
        },
        restoreBackendSession: async () => {},
      });
      const first = requireNanoHostExecutionAttempt(
        coreDb,
        testEntityId('attempt', 'lease_bounded_reconnect')
      );
      const reconnectWindowMs =
        Date.parse(first.recoveryDeadline ?? '') - Date.parse('2026-07-05T00:01:00.000Z');

      expect(first).toMatchObject({ recoveryState: 'awaiting-reconnect', phase: 'open' });
      expect(reconnectWindowMs).toBe(300_000);

      await recoverTestStartup(coreDb, {
        cleanupBackendSession: async () => {
          throw new Error(
            'A replayed boot must not clean a survivor before its original deadline.'
          );
        },
        now: () => '2026-07-05T00:01:01.000Z',
        projectRecoveredTurn: async () => {
          projectionCalls += 1;
          return { status: 'failed' as const };
        },
        restoreBackendSession: async () => {},
      });

      expect(
        requireNanoHostExecutionAttempt(coreDb, testEntityId('attempt', 'lease_bounded_reconnect'))
      ).toMatchObject({
        recoveryDeadline: first.recoveryDeadline,
        recoveryState: 'awaiting-reconnect',
      });
      expect(projectionCalls).toBe(0);
    } finally {
      coreDb.sqlite.close();
    }
  });

  it.each(['backend', 'first-deadline', 'expired'] as const)(
    'refuses a reconnect arm after FIFO %s authority changes without extending the first deadline',
    async (conflict) => {
      const coreDb = await createMigratedCoreDb();
      const suffix = `fifo_reconnect_${conflict}`;
      // Reuse the existing real reconnect fixture: submitted execution, backend anchor,
      // complete handoff and the sequence-zero plus post-launch heartbeat owners.
      await prepareReconnectLease(coreDb, suffix);
      const attemptId = testEntityId('attempt', `lease_${suffix}`);
      const before = requireNanoHostExecutionAttempt(coreDb, attemptId);
      const backendBefore = readAdmittedTestNanoHost(coreDb, (sqlite) =>
        getWorkerBackendSession({ sqlite }, attemptId)
      )!;
      const classifiedAt = '2026-07-05T00:01:00.000Z';
      const firstDeadline = '2026-07-05T00:06:00.000Z';
      expect(isNanoHostAttemptReconnectEligible(before, backendBefore, classifiedAt)).toBe(true);
      expect(before).toMatchObject({ phase: 'open', recoveryState: null, recoveryDeadline: null });
      const client = getControlStoreWorkerClient();
      const { value: native } = await openAdmittedTestNanoHost(coreDb);
      const lease = readRetainedNanoHostSubmission(coreDb, attemptId)!.lease;
      const observed = readAdmittedTestNanoHost(coreDb, (sqlite) =>
        readNanoHostRecoveryLease(sqlite, lease)
      );
      // The owner's writes queue on the admitted NanoHost file, so the existing capture hold takes that key.
      const database = `server-owner:${serverStoragePath(coreDb.dataRoot, 'nanohost')}`;
      // The existing capture hold retains request order and real admission slots; it replaces no writer.
      const resume = await client.pauseForDataRootBackup(database);
      const pending: Promise<unknown>[] = [];
      try {
        coreDb.sqlite.pragma('query_only = ON');
        expect(coreDb.sqlite.pragma('query_only', { simple: true })).toBe(1);
        const arm = (observedAt: string, classifiedAt: string, expectedRecovery = observed.proof) =>
          native.owner.classifyRecovery({
            kind: 'arm-reconnect',
            classifiedAt,
            lease,
            expectedSession: observed.session,
            expectedRecovery,
            observedAt,
          });
        const earlier =
          conflict === 'backend'
            ? native.owner.backendSession({
                kind: 'transition',
                attemptId,
                fromState: 'launching',
                toState: 'cleanup-pending',
                observedAt: classifiedAt,
              })
            : arm(classifiedAt, classifiedAt);
        pending.push(earlier);
        let settled = false;
        // The expired replay presents the first accepted window exactly and arrives at its deadline.
        const stale = (
          conflict === 'expired'
            ? arm('2026-07-05T00:06:00.000Z', '2026-07-05T00:01:01.000Z', {
                ...observed.proof,
                recoveryState: 'awaiting-reconnect',
                recoveryDeadline: firstDeadline,
              })
            : arm('2026-07-05T00:01:01.000Z', '2026-07-05T00:01:01.000Z')
        ).then(
          (value) => {
            settled = true;
            return { ok: true as const, value };
          },
          (error: unknown) => {
            settled = true;
            return { ok: false as const, error };
          }
        );
        pending.push(stale);
        expect(settled).toBe(false);
        // The admitted reader refuses reads while an owner write is pending, so the held file is read directly.
        const heldNanoHost = new Database(serverStoragePath(coreDb.dataRoot, 'nanohost'), {
          fileMustExist: true,
          readonly: true,
        });
        try {
          expect(readNanoHostRecoveryLease(heldNanoHost, lease).attempt).toEqual(before);
          expect(getWorkerBackendSession({ sqlite: heldNanoHost }, attemptId)).toEqual(
            backendBefore
          );
        } finally {
          heldNanoHost.close();
        }
        resume();
        await earlier;
        const refused = await stale;
        // The owner answers a stale CAS with its typed recovery-required refusal instead of throwing.
        expect(refused).toEqual({
          ok: true,
          value: { state: 'unavailable', owner: 'nanohost', reason: 'recovery-required' },
        });
        if (conflict === 'backend') {
          expect(
            readAdmittedTestNanoHost(coreDb, (sqlite) =>
              getWorkerBackendSession({ sqlite }, attemptId)
            )
          ).toMatchObject({
            state: 'cleanup-pending',
          });
          expect(requireNanoHostExecutionAttempt(coreDb, attemptId)).toEqual(before);
        } else {
          // NanoHost bounded reconnect: the first accepted 300-second window survives a queued stale/expired replay exactly.
          expect(requireNanoHostExecutionAttempt(coreDb, attemptId)).toEqual({
            ...before,
            recoveryState: 'awaiting-reconnect',
            recoveryDeadline: firstDeadline,
          });
          expect(
            readAdmittedTestNanoHost(coreDb, (sqlite) =>
              getWorkerBackendSession({ sqlite }, attemptId)
            )
          ).toEqual(backendBefore);
        }
      } finally {
        resume();
        await Promise.allSettled(pending);
      }
    }
  );

  /** Materializes one restorable survivor through the real backend and the admitted Native owner. */
  async function materializeReconnectSurvivor(
    coreDb: Awaited<ReturnType<typeof createMigratedCoreDb>>,
    store: FsStore
  ) {
    const suffix = 'graceful_same_epoch_reconnect';
    const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
    // The dispatch fixture creates the attempt two seconds into the timeline.
    let epochShift = Date.now() - Date.parse('2026-07-05T00:00:02.000Z');
    const at = (value: string) => new Date(Date.parse(value) + epochShift).toISOString();
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: LOCAL_USER_ID,
      workspaceId,
    });
    await store.createThread(
      workspaceId,
      'Same-Epoch restart fixture',
      testEntityId('th', `th_${suffix}`)
    );
    await store.createAgentSession({
      agentId: 'agent_codex_host',
      createdAt: at('2026-07-05T00:00:01.000Z'),
      environmentPackageSnapshotId: `aepsnap_${testEntityId('tu', `turn_${suffix}`)}_${testEntityId('as', `as_${suffix}`)}`,
      id: testEntityId('as', `as_${suffix}`),
      message: null,
      policySnapshotId: 'worker_turn_launch_policy',
      sessionCompatibilityKey: null,
      status: 'busy',
      threadId: testEntityId('th', `th_${suffix}`),
      updatedAt: at('2026-07-05T00:00:01.000Z'),
      workspaceId,
      workspaceRoots: [],
    });
    // Real materialization precedes submitted/native ownership; it cannot create over a live lease.
    dispatchLease(
      coreDb,
      suffix,
      undefined,
      false,
      true,
      testEntityId('th', `th_${suffix}`),
      at('2026-07-05T00:00:01.000Z')
    );
    await recordBackendSession(coreDb, suffix, 'materializing');
    const fixture = {
      reconnectKey: reconnectKeyFor(suffix),
      lineage: {
        agentSessionId: testEntityId('as', `as_${suffix}`),
        packageSnapshotId: `aepsnap_${testEntityId('tu', `turn_${suffix}`)}_${testEntityId('as', `as_${suffix}`)}`,
        requestId: fixtureRequestId(`request_${suffix}`),
        threadId: testEntityId('th', `th_${suffix}`),
        turnId: testEntityId('tu', `turn_${suffix}`),
        workspaceId,
      },
    };
    const leaseId = testEntityId('attempt', `lease_${suffix}`);
    const sandboxBindingRef = attempts.requireSchedulerExecutionAttempt(coreDb, leaseId)
      .bindingRef!;
    const runtimeTargetId = readAdmittedTestNanoHost(coreDb, (sqlite) =>
      getWorkerBackendSession({ sqlite }, leaseId)
    )!.runtimeTargetId;
    // The real backend restoration must join the same target selected by the original admission.
    await seedAdmittedTestNanoHost(coreDb, (sqlite) => {
      sqlite
        .prepare('UPDATE nanohost_runtime_targets SET target_id = ? WHERE target_id = ?')
        .run(runtimeTargetId, 'runtime-target-test');
    });
    await seedAdmittedTestNanoHost(coreDb, (sqlite) => {
      sqlite
        .prepare('UPDATE worker_backend_sessions SET runtime_target_id = ? WHERE attempt_id = ?')
        .run(runtimeTargetId, leaseId);
    });
    let cleanupRegistrations = 0;
    const effects: NanoHostSessionEffectRequest[] = [];
    const sessionDispatch: NanoHostSessionDispatch = {
      async effect(
        requestOrConnection: object,
        carriedRequest?: NanoHostSessionEffectRequest
      ): Promise<unknown> {
        const request = carriedRequest ?? (requestOrConnection as NanoHostSessionEffectRequest);
        effects.push(request);
        if (request.kind === 'image.acquire') {
          return { digest: request.input.imageReference };
        }
        if (request.kind === 'image.inspect') {
          return {
            releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
            digest: request.input.imageDigest,
            environmentDefaults: {
              defaultsDigest:
                'sha256:44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a',
              values: {},
            },
            platform: { architecture: 'amd64', os: 'linux' },
            storageLayout: {
              family: 'openkit-worker',
              gid: 1000,
              targets: [
                { target: '/openkit/threads' },
                { target: '/sandbox' },
                { target: '/workspace' },
              ],
              uid: 1000,
              version: '1',
              workingDirectory: '/tmp/openkit-bootstrap',
            },
          };
        }
        if (request.kind === 'sandbox.create') {
          return stockCreateReceipt(request.input, TEST_NANOHOST_PHYSICAL_EPOCH).consumer;
        }
        throw new Error(`Unexpected NanoHost effect: ${request.kind}`);
      },
      expectResultOnly() {
        cleanupRegistrations += 1;
        return new Promise<never>(() => undefined);
      },
      async poll() {
        return null;
      },
      async result() {},
      async route() {
        throw new Error('Unexpected semantic route.');
      },
    };

    const workspaceDb = openWorkspaceDb(coreDb.dataRoot, workspaceId);
    let environmentPackage: AgentEnvironmentPackage;
    try {
      applyScopedMigrations(workspaceDb);
      environmentPackage = requireAgentEnvironmentPackageSnapshot(
        workspaceDb,
        workspaceId,
        `aepsnap_${testEntityId('tu', `turn_${suffix}`)}_${testEntityId('as', `as_${suffix}`)}`
      ).snapshot;
    } finally {
      workspaceDb.sqlite.close();
    }

    const initialRuntime = createConfiguredWorkerLifecycleRuntime({
      releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
      coreDb,
      store,
      readRuntimeConfig: () => loadRuntimeConfig(coreDb.dataRoot),
      env: {},
      nanoHostSessionDispatch: sessionDispatch,
      nanoHostRecovery: testNanoHostRecoveryJoins(await openAdmittedTestNanoHost(coreDb)),
      workerControlGateway: new WorkerControlGateway(),
    });
    const initialBackend = (
      initialRuntime.turnExecutor as unknown as {
        readonly backend: {
          materialize(
            environmentPackage: AgentEnvironmentPackage,
            context: { readonly workspaceRoots: []; readonly sandboxBindingRef: string }
          ): Promise<unknown>;
          planSession(environmentPackage: AgentEnvironmentPackage): {
            readonly backendSessionId: string;
          };
        };
      }
    ).backend;
    await seedAdmittedTestNanoHost(coreDb, (sqlite) => {
      sqlite
        .prepare(
          `UPDATE worker_backend_sessions
         SET backend_session_id = ?
         WHERE attempt_id = ?`
        )
        .run(initialBackend.planSession(environmentPackage).backendSessionId, leaseId);
    });
    // Admit the actual Workspace journal before native materialization, on its live clock.
    await store.createTurn(
      environmentPackage.scope.workspaceId,
      environmentPackage.scope.threadId,
      'Same-Epoch restart fixture',
      environmentPackage.scope.triggerActor,
      null,
      {
        turnId: environmentPackage.scope.turnId,
        agentId: environmentPackage.agent.agentId,
        executorKind: 'worker',
      }
    );
    const journalDb = openWorkspaceDb(coreDb.dataRoot, environmentPackage.scope.workspaceId);
    try {
      const journalIntents = prepareWorkerTurnJournalIntents(
        journalDb,
        environmentPackage,
        attempts.requireSchedulerExecutionAttempt(coreDb, leaseId),
        { backendKind: 'openshell', targetId: runtimeTargetId, allocationRef: sandboxBindingRef }
      );
      await store.updateTurn(
        environmentPackage.scope.turnId,
        { agentSessionId: environmentPackage.scope.agentSessionId },
        { journalIntents }
      );
    } finally {
      journalDb.sqlite.close();
    }
    await initialBackend.materialize(environmentPackage, {
      workspaceRoots: [],
      sandboxBindingRef,
    });
    // Core stamps the retained preparation clock during its ACK, after the attempt projection's
    // updatedAt. Order the replay timeline from the completed preparation, not updatedAt + 1 ms.
    const submissionInstant = '2026-07-05T00:00:07.000Z';
    epochShift = Date.now() - Date.parse(submissionInstant);
    const submittedAt = at(submissionInstant);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(submittedAt));
    try {
      // The owner launches only a submitted anchor whose Native Workspace handoff is complete.
      const { value: native } = await openAdmittedTestNanoHost(coreDb);
      await native.owner.backendSession({
        kind: 'transition',
        fromState: 'materializing',
        attemptId: leaseId,
        toState: 'materialized',
        observedAt: submittedAt,
      });
      seedTestNanoHostCompletedWorkspaceHandoff(coreDb, leaseId);
      // The real materialization already holds the preparation grant: the submit grant joins it through
      // the owner's first submission on the materialized, handed-off anchor, as the Worker executor does.
      await native.owner.firstSubmission({ attemptId: leaseId, observedAt: submittedAt });
      seedTestNanoHostWorkerLaunch(
        coreDb,
        leaseId,
        {
          agentSessionId: environmentPackage.scope.agentSessionId,
          packageSnapshotId: environmentPackage.snapshotId,
          workerControlTokenHash: 'a'.repeat(64),
          workerInferenceTokenHash: 'b'.repeat(64),
          workerCapabilityTokenHash: 'c'.repeat(64),
        },
        submittedAt
      );
      const submitted = attempts.requireSchedulerExecutionAttempt(coreDb, leaseId);
      attempts.acceptSchedulerExecutionObservation(
        coreDb,
        await new SimulatedTurnExecutor({ coreDb }).submit({
          ...attempts.schedulerExecutionCorrelation(submitted),
          deadline: submitted.deadline!,
        })
      );
      seedTestNanoHostHeartbeat(coreDb, {
        attemptId: leaseId,
        heartbeatTimeoutMs: 30_000,
        workerProcessKeyHash: reconnectKeyHash(fixture.reconnectKey),
        workerSequence: 0,
      });
      seedTestNanoHostHeartbeat(coreDb, {
        attemptId: leaseId,
        heartbeatTimeoutMs: 30_000,
        workerSequence: 1,
      });
    } finally {
      vi.useRealTimers();
    }
    const harness = readAdmittedTestNanoHost(coreDb, (sqlite) =>
      sqlite
        .prepare(
          `SELECT h.adapter_id AS adapterId, h.adapter_version AS adapterVersion,
                h.harness_compatibility_key AS harnessCompatibilityKey,
                h.harness_instance_id AS harnessInstanceId
         FROM harness_instance_records h
         JOIN sandbox_runtime_records s ON s.sandbox_runtime_id = h.sandbox_runtime_id
         WHERE s.origin_physical_epoch = ?`
        )
        .get(TEST_NANOHOST_PHYSICAL_EPOCH)
    ) as {
      readonly adapterId: 'codex';
      readonly adapterVersion: string;
      readonly harnessCompatibilityKey: string;
      readonly harnessInstanceId: string;
    };
    const agentSessionCompatibilityKey = deriveNanoHostAgentSessionCompatibilityKey({
      adapterId: harness.adapterId,
      adapterVersion: harness.adapterVersion,
      harnessCompatibilityKey: harness.harnessCompatibilityKey,
      sessionCompatibilityKey: agentSessionCompatibilityKeyFromPackage(environmentPackage),
      threadId: environmentPackage.scope.threadId,
    });
    await openNanoHostAgentSessionBinding((await openAdmittedTestNanoHost(coreDb)).value.owner, {
      agentSessionCompatibilityKey,
      agentSessionId: environmentPackage.scope.agentSessionId,
      agentSessionRuntimeBindingId: `binding_${suffix}`,
      effectiveSetupGeneration: 1,
      harnessInstanceId: harness.harnessInstanceId,
      threadId: environmentPackage.scope.threadId,
      timestamp: at('2026-07-05T00:00:07.000Z'),
      workspaceId: environmentPackage.scope.workspaceId,
    });
    const createRestartRuntime = async () =>
      createConfiguredWorkerLifecycleRuntime({
        releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
        coreDb,
        store,
        readRuntimeConfig: () => loadRuntimeConfig(coreDb.dataRoot),
        env: {},
        nanoHostSessionDispatch: sessionDispatch,
        nanoHostRecovery: testNanoHostRecoveryJoins(await openAdmittedTestNanoHost(coreDb)),
        workerControlGateway: new WorkerControlGateway(),
      });
    return {
      at,
      fixture,
      leaseId,
      sandboxBindingRef,
      runtimeTargetId,
      environmentPackage,
      agentSessionCompatibilityKey,
      effects,
      cleanupRegistrations: () => cleanupRegistrations,
      createRestartRuntime,
    };
  }

  it('hydrates one same-Epoch survivor while readiness is absent and rejects a different Epoch', async () => {
    const coreDb = await createMigratedCoreDb(false);
    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    try {
      const {
        at,
        fixture,
        leaseId,
        sandboxBindingRef,
        runtimeTargetId,
        environmentPackage,
        agentSessionCompatibilityKey,
        effects,
        cleanupRegistrations,
        createRestartRuntime,
      } = await materializeReconnectSurvivor(coreDb, store);
      effects.length = 0;
      await transitionTestNativeRuntimeTarget(coreDb, {
        kind: 'close',
        authoritativeGeneration: null,
        closedGeneration: 1,
        observedAt: at('2026-07-05T00:00:08.000Z'),
        targetId: runtimeTargetId,
      });

      const restartedRuntime = await createRestartRuntime();
      await expect(
        restartedRuntime.restoreBackendSession(
          readAdmittedTestNanoHost(coreDb, (sqlite) =>
            getWorkerBackendSession({ sqlite }, leaseId)
          )!
        )
      ).resolves.toBeUndefined();
      await recoverTestStartup(coreDb, {
        cleanupBackendSession: restartedRuntime.cleanupBackendSession,
        now: () => at('2026-07-05T00:01:00.000Z'),
        reconcileExecutions: () => restartedRuntime.executionReconciler.runOnce(),
        prepareBackendCleanup: restartedRuntime.prepareBackendCleanup,
        projectRecoveredTurn: async () => ({ status: 'failed' }),
        restoreBackendSession: restartedRuntime.restoreBackendSession,
      });

      expect(['open', 'closing']).toContain(
        observeExecutionAttempts(coreDb).find((attempt) => attempt.attempt_id === leaseId)?.phase
      );
      expect(requireNanoHostExecutionAttempt(coreDb, leaseId)).toMatchObject({
        recoveryState: 'awaiting-reconnect',
      });
      expect(cleanupRegistrations()).toBe(0);
      expect(effects).toEqual([]);
      const restartedBackend = (
        restartedRuntime.turnExecutor as unknown as {
          readonly backend: {
            prepareAgentSessionContinuity(input: {
              readonly agentSessionCompatibilityKey: string;
              readonly agentSessionId: string;
              readonly reuseAllowed: true;
              readonly threadId: string;
              readonly workspaceId: string;
            }): Promise<unknown>;
          };
        }
      ).backend;
      await expect(
        restartedBackend.prepareAgentSessionContinuity({
          agentSessionCompatibilityKey,
          agentSessionId: environmentPackage.scope.agentSessionId,
          reuseAllowed: true,
          threadId: environmentPackage.scope.threadId,
          workspaceId: environmentPackage.scope.workspaceId,
        })
      ).rejects.toThrow(/not ready for admission/i);
      await expect(
        presentReconnectHeartbeat(coreDb, {
          acceptedAt: at('2026-07-05T00:01:01.000Z'),
          lineage: fixture.lineage,
          reconnectKey: fixture.reconnectKey,
          sandboxBindingRef,
          workerSequence: 2,
        })
      ).rejects.toMatchObject({
        name: 'ControlStoreWorkerError',
        commit: 'not-committed',
        domain: { code: 'worker_control_lease_not_live', status: 403 },
      });

      const sameGeneration = await transitionTestNativeRuntimeTarget(coreDb, {
        kind: 'allocate',
        deploymentId: testDeploymentId(coreDb),
        identityId: 'identity-test',
        observedAt: at('2026-07-05T00:01:02.000Z'),
        targetId: runtimeTargetId,
      });
      await transitionTestNativeRuntimeTarget(coreDb, {
        kind: 'ready',
        connectionGeneration: sameGeneration.connectionGeneration,
        deploymentId: sameGeneration.deploymentId,
        identityId: sameGeneration.identityId,
        targetId: sameGeneration.targetId,
        freshEmpty: true,
        observedAt: at('2026-07-05T00:01:03.000Z'),
        physicalEpoch: 'hepoch_019af584-0000-7abc-8123-456789abcdef',
        receiptStoreId: TEST_CREATE_RECEIPT_STORE_ID,
        predecessorFenced: true,
        ready: true,
      });
      await expect(
        presentReconnectHeartbeat(coreDb, {
          acceptedAt: at('2026-07-05T00:01:04.000Z'),
          lineage: fixture.lineage,
          reconnectKey: fixture.reconnectKey,
          sandboxBindingRef,
          workerSequence: 2,
        })
      ).resolves.toMatchObject({ duplicate: false });
      expect(requireNanoHostExecutionAttempt(coreDb, leaseId)).toMatchObject({
        recoveryState: null,
        phase: 'open',
      });

      await transitionTestNativeRuntimeTarget(coreDb, {
        kind: 'close',
        authoritativeGeneration: null,
        closedGeneration: sameGeneration.connectionGeneration,
        observedAt: at('2026-07-05T00:01:05.000Z'),
        targetId: runtimeTargetId,
      });
      const differentGeneration = await transitionTestNativeRuntimeTarget(coreDb, {
        kind: 'allocate',
        deploymentId: testDeploymentId(coreDb),
        identityId: 'identity-test',
        observedAt: at('2026-07-05T00:01:06.000Z'),
        targetId: runtimeTargetId,
      });
      await transitionTestNativeRuntimeTarget(coreDb, {
        kind: 'ready',
        connectionGeneration: differentGeneration.connectionGeneration,
        deploymentId: differentGeneration.deploymentId,
        identityId: differentGeneration.identityId,
        targetId: differentGeneration.targetId,
        freshEmpty: true,
        observedAt: at('2026-07-05T00:01:07.000Z'),
        physicalEpoch: 'hepoch_019af584-0001-7abc-8123-456789abcdef',
        receiptStoreId: TEST_CREATE_RECEIPT_STORE_ID,
        predecessorFenced: true,
        ready: true,
      });
      await expect(
        presentReconnectHeartbeat(coreDb, {
          acceptedAt: at('2026-07-05T00:01:08.000Z'),
          lineage: fixture.lineage,
          reconnectKey: fixture.reconnectKey,
          sandboxBindingRef,
          workerSequence: 3,
        })
      ).rejects.toMatchObject({
        name: 'ControlStoreWorkerError',
        commit: 'not-committed',
        domain: { code: 'worker_control_lease_not_live', status: 403 },
      });
    } finally {
      coreDb.sqlite.close();
    }
  });

  /** Exercises the same failed restore across the original Core close outcomes. */
  async function witnessFailedBootRestore(
    closeOutcome: 'acknowledged' | 'rolled-back' | 'lost-receipt'
  ): Promise<void> {
    const coreDb = await createMigratedCoreDb(false);
    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    try {
      const sibling = await materializeReconnectSurvivor(coreDb, store);
      sibling.effects.length = 0;
      const workspaceId = await createIndependentRecoveryWorkspace(coreDb, store);
      const suffix = 'restore_failure';
      const attemptId = testEntityId('attempt', `lease_${suffix}`);
      const fixture = await prepareReconnectLease(
        coreDb,
        suffix,
        true,
        reconnectKeyFor(suffix),
        testEntityId('th', `th_${suffix}`),
        workspaceId,
        sibling.at
      );
      const readLease = () => readRetainedNanoHostSubmission(coreDb, attemptId)!.lease;
      const originalGrant = readLease().grant;
      const sandboxBindingRef = originalGrant.bindingRef!;
      const { value: native } = await openAdmittedTestNanoHost(coreDb);
      await expect(
        postTestNativeWorkerHeartbeat(native.owner, {
          lineage: fixture.lineage,
          sandboxBindingRef,
          tokenHash: 'a'.repeat(64),
          sequence: 2,
          observedAt: sibling.at('2026-07-05T00:00:08.000Z'),
        })
      ).resolves.toMatchObject({ duplicate: false, nextExpectedSequence: 3 });
      const readRecovery = () =>
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          readNanoHostRecoveryLease(sqlite, readLease())
        );
      const readFingerprints = () =>
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite
            .prepare(
              `SELECT sequence, fingerprint, accepted_at FROM worker_control_sequence_fingerprints
               WHERE agent_session_id = ? AND package_snapshot_id = ? ORDER BY sequence`
            )
            .all(fixture.lineage.agentSessionId, fixture.lineage.packageSnapshotId)
        );

      // Retain an earlier Boot's first arm through the exact Native writer.
      const firstBootAt = sibling.at('2026-07-05T00:01:00.000Z');
      const unarmed = readRecovery();
      expect(
        isNanoHostAttemptReconnectEligible(unarmed.attempt, unarmed.session, firstBootAt)
      ).toBe(true);
      await expect(
        native.owner.classifyRecovery({
          kind: 'arm-reconnect',
          lease: readLease(),
          expectedSession: unarmed.session,
          expectedRecovery: unarmed.proof,
          classifiedAt: firstBootAt,
          observedAt: firstBootAt,
        })
      ).resolves.toMatchObject({ state: 'ready' });
      const first = readRecovery();
      expect(first.proof).toMatchObject({
        lastWorkerSequence: 2,
        recoveryDeadline: sibling.at('2026-07-05T00:06:00.000Z'),
        recoveryState: 'awaiting-reconnect',
      });
      const scopes = [`workspace:${workspaceId}`, `thread:${fixture.lineage.threadId}`];
      const scopeHolds = () =>
        scopes.map((scope) => [
          kernelSchedulerScopeIsHeld(coreDb, [scope]),
          kernelSchedulerScopeIsHeld(coreDb, [scope], attemptId),
        ]);
      const originalHolds = scopeHolds();
      expect(originalHolds).toEqual([
        [true, false],
        [true, false],
      ]);
      const fingerprints = readFingerprints();
      expect(fingerprints).toEqual([expect.objectContaining({ sequence: 2 })]);

      // Make the immutable package unreadable to the real Boot restore callback.
      const { agentSessionId, packageSnapshotId } = fixture.lineage;
      const snapshot = join(
        coreDb.dataRoot,
        'workspaces',
        workspaceId,
        'runtime',
        'agent-sessions',
        agentSessionId,
        'aep-snapshots',
        `${packageSnapshotId}.json`
      );
      expect(readFileSync(snapshot, 'utf8')).toContain(packageSnapshotId);
      writeFileSync(snapshot, '{');

      if (closeOutcome === 'rolled-back') {
        coreDb.sqlite.exec(`CREATE TRIGGER refuse_failed_restore_close
          BEFORE UPDATE OF phase ON scheduler_execution_attempts
          WHEN OLD.attempt_id = '${attemptId}' AND OLD.phase = 'open' AND NEW.phase = 'closing'
          BEGIN SELECT RAISE(ABORT, 'failed restore close refused'); END`);
      }
      const runtime = await sibling.createRestartRuntime();
      const projectRecoveredTurn = vi.fn(async () => ({ status: 'failed' as const }));
      const restartOwner = currentAdmittedTestNanoHostOwner(coreDb)!;
      const close = restartOwner.closeRecovery;
      const lostReceipt =
        closeOutcome === 'lost-receipt'
          ? vi.spyOn(restartOwner, 'closeRecovery').mockImplementationOnce(async (input) => {
              expect.soft(await close(input)).toMatchObject({
                state: 'ready',
                value: { attemptId, phase: 'closing' },
              });
              return { state: 'unavailable', owner: 'control-kernel', reason: 'recovery-required' };
            })
          : null;
      expect(
        await recoverTestStartup(coreDb, {
          executionBackend: runtime.turnExecutor.executionBackend!,
          cleanupBackendSession: runtime.cleanupBackendSession,
          now: () => sibling.at('2026-07-05T00:01:02.000Z'),
          prepareBackendCleanup: runtime.prepareBackendCleanup,
          projectRecoveredTurn,
          restoreBackendSession: runtime.restoreBackendSession,
        })
      ).toMatchObject({ failedAttemptIds: [attemptId] });
      if (lostReceipt) {
        expect(lostReceipt).toHaveBeenCalledTimes(1);
        lostReceipt.mockRestore();
      }
      const beforeHeartbeat = readRecovery();
      if (closeOutcome === 'rolled-back') expect.soft(beforeHeartbeat.attempt.phase).toBe('open');
      else expect.soft(beforeHeartbeat.attempt.phase).toBe('closing');
      expect.soft(beforeHeartbeat.session).toEqual(first.session);
      expect
        .soft(beforeHeartbeat.proof)
        .toEqual({ ...first.proof, recoveryState: 'needs-evidence' });
      expect.soft(readLease().grant).toEqual(originalGrant);
      expect.soft(scopeHolds()).toEqual(originalHolds);
      expect.soft(sibling.effects).toEqual([]);
      expect.soft(sibling.cleanupRegistrations()).toBe(0);
      expect.soft(projectRecoveredTurn).not.toHaveBeenCalled();
      expect.soft(requireNanoHostExecutionAttempt(coreDb, sibling.leaseId)).toMatchObject({
        phase: 'open',
        recoveryState: 'awaiting-reconnect',
      });

      // Present the original process key at the exact next sequence to the admitted heartbeat owner.
      const acceptedAt = sibling.at('2026-07-05T00:01:03.000Z');
      await expect
        .soft(
          presentReconnectHeartbeat(coreDb, {
            ...fixture,
            acceptedAt,
            sandboxBindingRef,
            workerSequence: 3,
          })
        )
        .rejects.toMatchObject({
          name: 'ControlStoreWorkerError',
          commit: 'not-committed',
          domain: { code: 'worker_control_lease_not_live', status: 403 },
        });
      expect.soft(readRecovery()).toEqual(beforeHeartbeat);
      expect.soft(readFingerprints()).toEqual(fingerprints);
      await expect(
        presentReconnectHeartbeat(coreDb, {
          ...sibling.fixture,
          acceptedAt,
          sandboxBindingRef: sibling.sandboxBindingRef,
          workerSequence: 2,
        })
      ).resolves.toMatchObject({ duplicate: false, nextExpectedSequence: 3 });
    } finally {
      coreDb.sqlite.close();
    }
  }

  it('uses existing cleanup when read-only backend restoration fails before arming', () =>
    witnessFailedBootRestore('acknowledged'));

  it('holds a failed restore against reconnect when the exact Core close rolls back', () =>
    witnessFailedBootRestore('rolled-back'));

  it('reads back the exact failed-restore close when the Core receipt is lost', () =>
    witnessFailedBootRestore('lost-receipt'));

  it('adopts only the original process at the exact next sequence', async () => {
    const coreDb = await createMigratedCoreDb();

    try {
      const fixture = await prepareReconnectLease(coreDb, 'exact_reconnect');
      await recoverTestStartup(coreDb, {
        now: () => '2026-07-05T00:01:00.000Z',
        projectRecoveredTurn: async () => ({ status: 'failed' as const }),
        restoreBackendSession: async () => {},
      });
      const armed = requireNanoHostExecutionAttempt(
        coreDb,
        testEntityId('attempt', 'lease_exact_reconnect')
      );

      expect(armed).toMatchObject({ lastWorkerSequence: 1, recoveryState: 'awaiting-reconnect' });

      // Production adopts in the reconnect heartbeat itself: the original process key at the exact
      // next sequence (`recordNanoHostRecoveryHeartbeat`).
      await expect(
        presentReconnectHeartbeat(coreDb, {
          acceptedAt: '2026-07-05T00:01:01.000Z',
          lineage: fixture.lineage,
          reconnectKey: fixture.reconnectKey,
          sandboxBindingRef: 'lease-binding:lease_exact_reconnect',
          workerSequence: 2,
        })
      ).resolves.toMatchObject({ duplicate: false, nextExpectedSequence: 3 });
      expect(
        requireNanoHostExecutionAttempt(coreDb, testEntityId('attempt', 'lease_exact_reconnect'))
      ).toMatchObject({
        heartbeatDeadline: '2026-07-05T00:01:31.000Z',
        lastWorkerSequence: 2,
        phase: 'open',
        recoveryDeadline: null,
        recoveryState: null,
      });
    } finally {
      coreDb.sqlite.close();
    }
  });

  it.each(['key', 'lineage', 'sequence', 'deadline'] as const)(
    'rejects reconnect when %s does not match the armed lease',
    async (mismatch) => {
      const coreDb = await createMigratedCoreDb();

      try {
        const suffix = `reject_${mismatch}`;
        const fixture = await prepareReconnectLease(coreDb, suffix);
        await recoverTestStartup(coreDb, {
          now: () => '2026-07-05T00:01:00.000Z',
          projectRecoveredTurn: async () => ({ status: 'failed' as const }),
          restoreBackendSession: async () => {},
        });
        const armed = requireNanoHostExecutionAttempt(
          coreDb,
          testEntityId('attempt', `lease_${suffix}`)
        );
        const lineage =
          mismatch === 'lineage'
            ? { ...fixture.lineage, turnId: testEntityId('tu', 'turn_from_another_worker') }
            : fixture.lineage;

        await expect
          .soft(
            presentReconnectHeartbeat(coreDb, {
              acceptedAt:
                mismatch === 'deadline'
                  ? (armed.recoveryDeadline ?? '2026-07-05T00:01:00.000Z')
                  : '2026-07-05T00:01:01.000Z',
              lineage,
              reconnectKey:
                mismatch === 'key' ? reconnectKeyFor('wrong-process') : fixture.reconnectKey,
              sandboxBindingRef: `lease-binding:lease_${suffix}`,
              workerSequence: mismatch === 'sequence' ? 3 : 2,
            })
          )
          .rejects.toMatchObject({
            name: 'ControlStoreWorkerError',
            commit: 'not-committed',
            ...{
              // A generic writer error must not satisfy the wrong-key refusal.
              key: {
                domain: {
                  operation: 'worker-control-heartbeat',
                  code: 'worker_control_identity_conflict',
                  message: 'NanoHost heartbeat has no exact reconnect authority.',
                  status: 409,
                },
              },
              lineage: { domain: { code: 'worker_control_lineage_mismatch', status: 403 } },
              sequence: { domain: { code: 'worker_control_sequence_stale', status: 409 } },
              deadline: { domain: { code: 'worker_control_lease_not_live', status: 403 } },
            }[mismatch],
          });
        expect(
          requireNanoHostExecutionAttempt(coreDb, testEntityId('attempt', `lease_${suffix}`))
        ).toMatchObject({
          lastWorkerSequence: 1,
          recoveryDeadline: armed.recoveryDeadline,
          recoveryState: 'awaiting-reconnect',
        });
        if (mismatch === 'key') {
          // The refused transaction leaves the exact next fingerprint available to the owner.
          await expect(
            presentReconnectHeartbeat(coreDb, {
              acceptedAt: '2026-07-05T00:01:01.000Z',
              lineage: fixture.lineage,
              reconnectKey: fixture.reconnectKey,
              sandboxBindingRef: `lease-binding:lease_${suffix}`,
              workerSequence: 2,
            })
          ).resolves.toMatchObject({ duplicate: false, nextExpectedSequence: 3 });
        }
      } finally {
        coreDb.sqlite.close();
      }
    }
  );

  it('closes an expired reconnect attempt through complete recovery and admits its next Turn', async () => {
    const f = await createFinalReviewRecoveryFixture('reconnect_timeout', 'running');
    const original = requireSchedulerExecutionAttemptAdmissionContext(f.coreDb, f.attemptId);
    const db = openWorkspaceDb(f.coreDb.dataRoot, original.workspaceId);
    try {
      const receipt = readCommandRequestRecordsFromSqlite(db.sqlite).find(
        (record) => record.command === 'turn.start' && record.response.id === f.turnId
      );
      if (!receipt) throw new Error('Original Worker admission receipt is missing.');
      expect(receipt.requestId).toBe(original.requestId);
      const checkpoint = await upsertWorkerCheckpoint(db, {
        workspaceId: original.workspaceId,
        threadId: original.threadId,
        turnId: original.turnId,
        requestId: receipt.requestId,
        requestInputHash: receipt.inputHash,
        workerSessionId: f.agentSessionId,
        stage: 'running_worker',
        iteration: 0,
      });
      await f.restart();
      await recoverTestStartup(f.coreDb, f.input);
      const armed = requireNanoHostExecutionAttempt(f.coreDb, f.attemptId);
      if (!armed.inputRef || !armed.bindingRef) throw new Error('Native binding is missing.');
      expect(armed.recoveryState).toBe('awaiting-reconnect');
      if (!armed.recoveryDeadline) throw new Error('Restart did not arm exact reconnect.');
      f.clock.now = armed.recoveryDeadline;
      await drainExpiredReconnectFixture(f);
      expect(f.store.getTurnById(f.turnId).status).toBe('interrupted');
      expect(f.store.getAgentSession(f.agentSessionId).status).toBe('interrupted');
      expect(requireNanoHostExecutionAttempt(f.coreDb, f.attemptId)).toMatchObject({
        phase: 'closed',
        fenceRef: expect.any(String),
        inputRef: armed.inputRef,
      });
      expect(() =>
        adoptNanoHostAttemptReconnect(f.coreDb, {
          acceptedAt: f.clock.now,
          lineage: {
            ...original,
            agentSessionId: f.agentSessionId,
            packageSnapshotId: armed.inputRef,
          },
          reconnectKey: reconnectKeyFor('reconnect_timeout'),
          sandboxBindingRef: armed.bindingRef,
          workerSequence: armed.lastWorkerSequence! + 1,
        })
      ).toThrow();
      const decision = resolveInterruptedWorkerRetryDecision(f.coreDb, f.store, db, checkpoint);
      expect(decision.status).toBe('eligible');
      // Worker Reliability, Interrupted Retry Eligibility: release preserves original execution.
      const scope = { workspaceId: original.workspaceId, threadId: f.threadId, turnId: f.turnId };
      const turnBefore = f.store.getTurnById(f.turnId);
      const sessionBefore = f.store.getAgentSession(f.agentSessionId);
      const attemptsBefore = attempts.listSchedulerExecutionAttemptsForTurn(f.coreDb, scope);
      const backendBefore = readAdmittedTestNanoHost(f.coreDb, (sqlite) =>
        getWorkerBackendSession({ sqlite }, f.attemptId)
      );
      expect(backendBefore).toMatchObject({
        state: 'cleaned',
        physicalCleanedAt: expect.any(String),
        workspaceHandoffState: 'complete',
      });
      const turnsBefore = f.store.listThreadTurns(scope.workspaceId, scope.threadId);
      const queueBefore = listQueuedSchedulerAdmissionEntries(f.coreDb);
      const checkpointBefore = getWorkerCheckpoint(db, scope.workspaceId, scope.threadId, f.turnId);
      // Keep the real native command and its seven-day receipt on the fixture clock.
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(f.clock.now));
      const executor = new RejectRecoveredTurnExecutor();
      const app = createApp({
        coreDb: f.coreDb,
        dataRoot: f.coreDb.dataRoot,
        store: f.store,
        turnExecutor: executor,
      });
      const listed = await app.request(...operationRequest('recovery.worker-list', {}));
      expect(listed.status, await listed.clone().text()).toBe(200);
      expect(await listed.json()).toMatchObject({
        items: [
          {
            ...scope,
            stage: 'running_worker',
            choices: expect.arrayContaining([expect.objectContaining({ kind: 'retry' })]),
          },
        ],
      });
      expect(getWorkerCheckpoint(db, scope.workspaceId, scope.threadId, f.turnId)).toEqual(
        checkpointBefore
      );
      const requestId = fixtureRequestId('recovery-public-retry');
      const recoveryReceipts: unknown[] = [];
      for (let delivery = 0; delivery < 2; delivery += 1) {
        const response = await app.request(
          ...operationRequest('recovery.checkpoint-retry', scope, {
            body: JSON.stringify({ requestId }),
          })
        );
        expect(response.status, await response.clone().text()).toBe(200);
        expect(await response.json()).toEqual({ outcome: 'released_for_retry', turnId: f.turnId });
        const stored = f.store.getCommandRequest('worker.recovery.retry', requestId, scope, db);
        expect(stored).toMatchObject({
          command: 'worker.recovery.retry',
          requestId,
          scope,
          response: { kind: 'turn', id: f.turnId },
        });
        recoveryReceipts.push(stored);
        expect(getWorkerCheckpoint(db, scope.workspaceId, scope.threadId, f.turnId)).toBeNull();
        expect(f.store.getTurnById(f.turnId)).toEqual(turnBefore);
        expect(f.store.getAgentSession(f.agentSessionId)).toEqual(sessionBefore);
        expect(attempts.listSchedulerExecutionAttemptsForTurn(f.coreDb, scope)).toEqual(
          attemptsBefore
        );
        expect(
          readAdmittedTestNanoHost(f.coreDb, (sqlite) =>
            getWorkerBackendSession({ sqlite }, f.attemptId)
          )
        ).toEqual(backendBefore);
        expect(f.store.listThreadTurns(scope.workspaceId, scope.threadId)).toEqual(turnsBefore);
        expect(listQueuedSchedulerAdmissionEntries(f.coreDb)).toEqual(queueBefore);
        expect(executor.calls).toEqual([]);
      }
      expect(recoveryReceipts[1]).toEqual(recoveryReceipts[0]);
      expect(
        readCommandRequestRecordsFromSqlite(db.sqlite).find(
          (record) => record.command === 'turn.start' && record.response.id === f.turnId
        )
      ).toEqual(receipt);
      const afterRelease = await app.request(...operationRequest('recovery.worker-list', {}));
      expect(afterRelease.status, await afterRelease.clone().text()).toBe(200);
      expect(await afterRelease.json()).toEqual({ items: [] });
      await assertRecoveryClosedAndNextTurnAdmitted(f);
    } finally {
      vi.useRealTimers();
      db.sqlite.close();
      f.coreDb.sqlite.close();
    }
  });

  it.each(['JSON', 'schema'] as const)(
    'classifies corrupt retained snapshot %s during retry receipt replay without logging decoder content',
    async (corruption) => {
      const f = await createFinalReviewRecoveryFixture(`corrupt_retry_${corruption}`, 'running');
      const original = requireSchedulerExecutionAttemptAdmissionContext(f.coreDb, f.attemptId);
      const db = openWorkspaceDb(f.coreDb.dataRoot, original.workspaceId);
      const loggedErrors = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const admission = readCommandRequestRecordsFromSqlite(db.sqlite).find(
          (record) => record.command === 'turn.start' && record.response.id === f.turnId
        );
        if (!admission) throw new Error('Original Worker admission receipt is missing.');
        expect(admission.requestId).toBe(original.requestId);
        const checkpoint = await upsertWorkerCheckpoint(db, {
          workspaceId: original.workspaceId,
          threadId: original.threadId,
          turnId: original.turnId,
          requestId: admission.requestId,
          requestInputHash: admission.inputHash,
          workerSessionId: f.agentSessionId,
          stage: 'running_worker',
          iteration: 0,
        });
        await f.restart();
        await recoverTestStartup(f.coreDb, f.input);
        const armed = requireNanoHostExecutionAttempt(f.coreDb, f.attemptId);
        if (!armed.inputRef || !armed.bindingRef || !armed.recoveryDeadline)
          throw new Error('Restart did not retain the exact native reconnect boundary.');
        expect(armed.recoveryState).toBe('awaiting-reconnect');
        f.clock.now = armed.recoveryDeadline;
        await drainExpiredReconnectFixture(f);
        expect(f.store.getTurnById(f.turnId).status).toBe('interrupted');
        expect(f.store.getAgentSession(f.agentSessionId).status).toBe('interrupted');
        expect(requireNanoHostExecutionAttempt(f.coreDb, f.attemptId)).toMatchObject({
          phase: 'closed',
          fenceRef: expect.any(String),
          inputRef: armed.inputRef,
        });
        expect(
          readAdmittedTestNanoHost(f.coreDb, (sqlite) =>
            getWorkerBackendSession({ sqlite }, f.attemptId)
          )
        ).toMatchObject({
          state: 'cleaned',
          physicalCleanedAt: expect.any(String),
          workspaceHandoffState: 'complete',
        });
        expect(
          resolveInterruptedWorkerRetryDecision(f.coreDb, f.store, db, checkpoint).status
        ).toBe('eligible');
        const scope = { workspaceId: original.workspaceId, threadId: f.threadId, turnId: f.turnId };
        const turnBefore = f.store.getTurnById(f.turnId);
        const sessionBefore = f.store.getAgentSession(f.agentSessionId);
        const attemptsBefore = attempts.listSchedulerExecutionAttemptsForTurn(f.coreDb, scope);
        const backendBefore = readAdmittedTestNanoHost(f.coreDb, (sqlite) =>
          getWorkerBackendSession({ sqlite }, f.attemptId)
        );
        const turnsBefore = f.store.listThreadTurns(scope.workspaceId, scope.threadId);
        const queueBefore = listQueuedSchedulerAdmissionEntries(f.coreDb);
        // Keep the real native command and its seven-day receipt on the fixture clock.
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date(f.clock.now));
        const executor = new RejectRecoveredTurnExecutor();
        const app = createApp({
          coreDb: f.coreDb,
          dataRoot: f.coreDb.dataRoot,
          store: f.store,
          turnExecutor: executor,
        });
        const requestId = fixtureRequestId(`corrupt-retry:${corruption}`);
        const request = () =>
          app.request('/api/app/operations/recovery.checkpoint-retry', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-openkit-request-id': requestId },
            body: JSON.stringify({ ...scope, requestId }),
          });

        // Reliability: the real retry receipt commits before terminal checkpoint cleanup.
        // Fault only that cleanup, so the aborted checkpoint and receipt are produced by their owner.
        await shutdownControlStoreWorkerClient();
        db.sqlite.exec(`CREATE TRIGGER retain_retry_checkpoint BEFORE DELETE ON worker_turn_checkpoints
        BEGIN SELECT RAISE(ABORT, 'Controlled retry cleanup refusal'); END`);
        await openTestNativeWorkspace(db);
        const first = await request();
        expect(first.status).toBeGreaterThanOrEqual(400);
        const receipt = f.store.getCommandRequest('worker.recovery.retry', requestId, scope, db);
        expect(receipt).toMatchObject({
          command: 'worker.recovery.retry',
          requestId,
          scope,
          response: { kind: 'turn', id: f.turnId },
        });
        const aborted = getWorkerCheckpoint(db, scope.workspaceId, scope.threadId, scope.turnId);
        expect(aborted).toMatchObject({ stage: 'aborted', stopReason: 'aborted' });
        expect(f.store.getTurnById(f.turnId)).toEqual(turnBefore);
        expect(executor.calls).toEqual([]);

        await shutdownControlStoreWorkerClient();
        db.sqlite.exec('DROP TRIGGER retain_retry_checkpoint');
        await openTestNativeWorkspace(db);
        await openAdmittedTestNanoHost(f.coreDb);
        // Corrupt the actual retained package only after the original public retry wrote its receipt.
        const marker = 'ROW_SECRET_X9';
        const snapshot = join(
          f.coreDb.dataRoot,
          'workspaces',
          scope.workspaceId,
          'runtime',
          'agent-sessions',
          f.agentSessionId,
          'aep-snapshots',
          `${armed.inputRef}.json`
        );
        expect(readFileSync(snapshot, 'utf8')).toContain(armed.inputRef);
        writeFileSync(snapshot, corruption === 'JSON' ? marker : JSON.stringify(marker));
        const response = await request();
        expect.soft(response.status).toBe(400);
        expect.soft(inspect(loggedErrors.mock.calls)).not.toContain(marker);
        expect.soft(response.headers.get('content-type')).toContain('application/json');
        await expect(response.json()).resolves.toMatchObject({
          code: 'recovery_retry_failed',
          message: 'The retained record could not be read.',
        });
        expect(getWorkerCheckpoint(db, scope.workspaceId, scope.threadId, scope.turnId)).toEqual(
          aborted
        );
        expect(f.store.getTurnById(f.turnId).status).toBe('interrupted');
        expect(f.store.getTurnById(f.turnId)).toEqual(turnBefore);
        expect(f.store.getCommandRequest('worker.recovery.retry', requestId, scope, db)).toEqual(
          receipt
        );
        expect(f.store.getAgentSession(f.agentSessionId)).toEqual(sessionBefore);
        expect(attempts.listSchedulerExecutionAttemptsForTurn(f.coreDb, scope)).toEqual(
          attemptsBefore
        );
        expect(
          readAdmittedTestNanoHost(f.coreDb, (sqlite) =>
            getWorkerBackendSession({ sqlite }, f.attemptId)
          )
        ).toEqual(backendBefore);
        expect(f.store.listThreadTurns(scope.workspaceId, scope.threadId)).toEqual(turnsBefore);
        expect(listQueuedSchedulerAdmissionEntries(f.coreDb)).toEqual(queueBefore);
        expect(executor.calls).toEqual([]);
      } finally {
        vi.useRealTimers();
        loggedErrors.mockRestore();
        await shutdownControlStoreWorkerClient();
        if (db.sqlite.open) {
          db.sqlite.exec('DROP TRIGGER IF EXISTS retain_retry_checkpoint');
          db.sqlite.close();
        }
        f.coreDb.sqlite.close();
      }
    }
  );

  it('keeps retained private recovery history scoped to members and current administrators', async () => {
    const coreDb = await createMigratedCoreDb(false);
    const store = new FsStore({ dataRoot: coreDb.dataRoot });
    const auth = createBetterAuth(coreDb, { env: {} });
    const email = [randomUUID(), 'example.invalid'].join('@');
    const signup = await auth.handler(
      new Request('http://127.0.0.1:3000/api/auth/sign-up/email', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email, name: 'Recovery member', password: randomUUID() }),
      })
    );
    expect(signup.status).toBe(200);
    const otherUserId = ((await signup.json()) as { user: { id: string } }).user.id;
    const cookie = signup.headers.get('set-cookie')?.split(';')[0];
    if (!cookie) throw new Error('Original registration session is missing.');
    const workspace = createDemoWorkspaceForUser(LOCAL_USER_ID).workspace;
    const threads: ReturnType<FsStore['listThreads']> = [];
    const origins: { threadId: string; marker: string }[] = [];
    for (const [index, userId] of [LOCAL_USER_ID, otherUserId].entries()) {
      const history = new FsStore();
      const { retained } = await seedRetainedPersonalWorkspace(history, userId, workspace);
      if (!retained) throw new Error('Canonical retained private history is missing.');
      threads.push(...history.listThreads(workspace.id));
      origins.push({ threadId: retained.id, marker: `PRIVATE_RECOVERY_${index}_715` });
    }
    await store.importWorkspaceSnapshot({
      workspace,
      threads,
      turns: [],
      knowledge: [],
      itemRevisions: [],
      artifacts: [],
      agentSessions: [],
      turnEvents: [],
      ...notebookImportFixture({ workspaceId: workspace.id, knowledge: [] }),
    });
    recordWorkspaceOwnerMembership({
      coreDb,
      workspaceId: workspace.id,
      ownerUserId: LOCAL_USER_ID,
    });
    const joined = coreDb.sqlite.transaction(() => {
      const invitation = createWorkspaceInvitation({
        authorization: workspaceMembershipDecisionFixture(coreDb, LOCAL_USER_ID, workspace.id),
        coreDb,
        workspaceId: workspace.id,
        inviterUserId: LOCAL_USER_ID,
        inviteeEmail: email,
      });
      if (invitation.kind !== 'created') throw new Error('Real member invitation was refused.');
      return acceptWorkspaceInvitation({
        coreDb,
        workspaceId: workspace.id,
        inviteeUserId: otherUserId,
        invitationId: invitation.invitation.invitationId,
        expectedRevision: invitation.invitation.revision,
      });
    })();
    expect(joined.kind).toBe('accepted');
    const shared = await store.createThread(workspace.id, 'Shared recovery history');
    origins.push({ threadId: shared.id, marker: 'SHARED_RECOVERY_715' });
    const subjects: Awaited<ReturnType<typeof createFinalReviewRecoveryFixture>>[] = [];
    const db = openWorkspaceDb(coreDb.dataRoot, workspace.id);
    try {
      for (const [index, origin] of origins.entries()) {
        const suffix = `audience_original_715_${index}`;
        const f = await createFinalReviewRecoveryFixture(suffix, 'running', {
          coreDb,
          store,
          threadId: origin.threadId,
        });
        const original = requireSchedulerExecutionAttemptAdmissionContext(coreDb, f.attemptId);
        const receipt = readCommandRequestRecordsFromSqlite(db.sqlite).find(
          (record) => record.command === 'turn.start' && record.response.id === f.turnId
        );
        if (!receipt) throw new Error('Original Worker admission receipt is missing.');
        expect(receipt.scope.threadId).toBe(origin.threadId);
        expect(receipt.requestId).toBe(original.requestId);
        const checkpoint = await upsertWorkerCheckpoint(db, {
          workspaceId: original.workspaceId,
          threadId: original.threadId,
          turnId: original.turnId,
          requestId: receipt.requestId,
          requestInputHash: receipt.inputHash,
          workerSessionId: f.agentSessionId,
          stage: 'running_worker',
          iteration: 0,
          diagnosticsSummary: origin.marker,
        });
        await f.restart();
        await recoverTestStartup(coreDb, f.input);
        const armed = requireNanoHostExecutionAttempt(coreDb, f.attemptId);
        if (!armed.recoveryDeadline) throw new Error('Restart did not arm exact reconnect.');
        expect(
          requireAgentEnvironmentPackageSnapshot(db, workspace.id, armed.inputRef).snapshot.scope
            .threadId
        ).toBe(origin.threadId);
        f.clock.now = armed.recoveryDeadline;
        await drainExpiredReconnectFixture(f);
        expect(store.getTurnById(f.turnId).status).toBe('interrupted');
        expect(store.getAgentSession(f.agentSessionId).status).toBe('interrupted');
        expect(store.getThread(workspace.id, f.threadId)).toMatchObject(
          index < 2
            ? { visibility: 'private', privateOwnerUserId: [LOCAL_USER_ID, otherUserId][index] }
            : { visibility: 'workspace' }
        );
        expect(requireNanoHostExecutionAttempt(coreDb, f.attemptId)).toMatchObject({
          phase: 'closed',
          fenceRef: expect.any(String),
        });
        expect(
          readAdmittedTestNanoHost(coreDb, (sqlite) =>
            getWorkerBackendSession({ sqlite }, f.attemptId)
          )
        ).toMatchObject({
          threadId: origin.threadId,
          state: 'cleaned',
          workspaceHandoffState: 'complete',
          physicalCleanedAt: expect.any(String),
        });
        expect(() =>
          adoptNanoHostAttemptReconnect(coreDb, {
            acceptedAt: f.clock.now,
            lineage: {
              ...original,
              agentSessionId: f.agentSessionId,
              packageSnapshotId: armed.inputRef,
            },
            reconnectKey: reconnectKeyFor(suffix),
            sandboxBindingRef: armed.bindingRef,
            workerSequence: armed.lastWorkerSequence! + 1,
          })
        ).toThrow();
        expect(resolveInterruptedWorkerRetryDecision(coreDb, store, db, checkpoint).status).toBe(
          'eligible'
        );
        // Interrupted Retry Eligibility permits inspection of contradictory non-Goal lineage.
        if (index < 2) {
          await openTestNativeWorkspace(db);
          await upsertWorkerCheckpoint(db, {
            workspaceId: checkpoint.workspaceId,
            threadId: checkpoint.threadId,
            turnId: checkpoint.turnId,
            goalId: f.threadId,
            taskId: checkpoint.taskId,
            requestId: checkpoint.requestId,
            requestInputHash: checkpoint.requestInputHash,
            stage: checkpoint.stage,
            iteration: checkpoint.iteration,
            workerSessionId: checkpoint.workerSessionId,
            contextDigest: checkpoint.contextDigest,
            stopReason: checkpoint.stopReason,
            diagnosticsSummary: checkpoint.diagnosticsSummary,
          });
        }
        subjects.push(f);
      }
      const tokens = [LOCAL_USER_ID, otherUserId].map((ownerUserId) =>
        createOpenKitAccessTokenRecord(coreDb, {
          ownerUserId,
          scope: 'workspace',
          workspaceIds: [workspace.id],
          expiresAt: '2999-01-01T00:00:00.000Z',
        })
      );
      const admin = createOpenKitAccessTokenRecord(coreDb, {
        ownerUserId: otherUserId,
        scope: 'server-admin',
        workspaceIds: [],
        expiresAt: '2999-01-01T00:00:00.000Z',
      });
      const views = [
        {
          headers: new Headers({ authorization: `Bearer ${tokens[0]!.secret}` }),
          visible: [0, 2],
          hidden: 1,
        },
        {
          headers: new Headers({ authorization: `Bearer ${tokens[1]!.secret}` }),
          visible: [1, 2],
          hidden: 0,
        },
        {
          headers: new Headers({ authorization: `Bearer ${admin.secret}` }),
          visible: [0, 1, 2],
          hidden: null,
        },
        { headers: new Headers({ cookie }), visible: [0, 1, 2], hidden: null },
      ];
      const before = subjects.map((f) => ({
        thread: store.getThread(workspace.id, f.threadId),
        turn: store.getTurnById(f.turnId),
        session: store.getAgentSession(f.agentSessionId),
        checkpoint: getWorkerCheckpoint(db, workspace.id, f.threadId, f.turnId),
      }));
      const app = createApp({ auth, coreDb, dataRoot: coreDb.dataRoot, mode: 'server', store });
      const getTurn = vi.spyOn(store, 'getTurn');
      const getSession = vi.spyOn(store, 'getAgentSession');
      try {
        for (const view of views) {
          getTurn.mockClear();
          getSession.mockClear();
          const response = await app.request(
            ...operationRequest(
              'recovery.worker-list',
              {},
              {
                headers: view.headers,
              }
            )
          );
          expect(response.status, await response.clone().text()).toBe(200);
          const text = await response.text();
          const body = JSON.parse(text) as {
            items: { threadId: string; turnId: string; choices: { kind: string }[] }[];
          };
          expect(body.items.map((row) => row.threadId).sort()).toEqual(
            view.visible.map((index) => subjects[index]!.threadId).sort()
          );
          expect(body.items.map((row) => row.turnId).sort()).toEqual(
            view.visible.map((index) => subjects[index]!.turnId).sort()
          );
          if (view.hidden !== null) {
            const hidden = subjects[view.hidden]!;
            for (const marker of [hidden.threadId, hidden.turnId, origins[view.hidden]!.marker])
              expect(text).not.toContain(marker);
            expect(getTurn.mock.calls.some(([, threadId]) => threadId === hidden.threadId)).toBe(
              false
            );
            expect(getSession.mock.calls.some(([id]) => id === hidden.agentSessionId)).toBe(false);
          }
          for (const index of view.visible) {
            const visible = subjects[index]!;
            expect(text).toContain(origins[index]!.marker);
            expect(getTurn.mock.calls.some(([, threadId]) => threadId === visible.threadId)).toBe(
              true
            );
            expect(getSession.mock.calls.some(([id]) => id === visible.agentSessionId)).toBe(true);
          }
          for (const row of body.items)
            expect(row.choices.some((choice) => choice.kind === 'retry')).toBe(
              row.threadId === shared.id
            );
          for (const [index, f] of subjects.entries()) {
            expect(store.getThread(workspace.id, f.threadId)).toEqual(before[index]!.thread);
            expect(store.getTurnById(f.turnId)).toEqual(before[index]!.turn);
            expect(store.getAgentSession(f.agentSessionId)).toEqual(before[index]!.session);
            expect(getWorkerCheckpoint(db, workspace.id, f.threadId, f.turnId)).toEqual(
              before[index]!.checkpoint
            );
          }
        }
      } finally {
        getTurn.mockRestore();
        getSession.mockRestore();
      }
    } finally {
      db.sqlite.close();
    }
  });

  it.each(['proved', 'proved-interrupted', 'unknown', 'partial'] as const)(
    'classifies failed preparation with Context input and zero handles without repeated cleanup: %s',
    async (proof) => {
      const f = await createFinalReviewRecoveryFixture(
        `early_image_${proof}`,
        'failed-preparation',
        undefined,
        proof === 'partial' ? undefined : proof === 'unknown' ? 'unknown' : 'proved'
      );
      const original = f.store.getTurnById(f.turnId);
      if (proof === 'partial') {
        dispatchLease(f.coreDb, 'early_image_sibling', undefined, false);
        await recordBackendSession(f.coreDb, 'early_image_sibling', undefined, undefined, true);
      } else {
        const siblingWorkspace = await createIndependentRecoveryWorkspace(f.coreDb, f.store);
        await prepareReconnectLease(
          f.coreDb,
          'early_image_sibling',
          true,
          undefined,
          undefined,
          siblingWorkspace,
          (at) => new Date(Date.parse(at) + 45_000).toISOString()
        );
        await recoverTestStartup(f.coreDb, f.input);
      }
      const sibling = readAdmittedTestNanoHost(f.coreDb, (sqlite) =>
        getWorkerBackendSession({ sqlite }, testEntityId('attempt', 'lease_early_image_sibling'))
      );
      const db = openWorkspaceDb(f.coreDb.dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
      const cleanup = vi.fn(f.input.cleanupBackendSession);
      const release = vi.spyOn(f.input.executionBackend, 'release');
      try {
        const pkg = requireAgentEnvironmentPackageSnapshot(
          db,
          'ws_00000000-0000-7000-8000-000000000001',
          `aepsnap_${f.turnId}_${f.agentSessionId}`
        ).snapshot;
        expect(pkg.workspace.inputs).toMatchObject([
          { access: 'read-only', id: `context_${f.turnId}`, source: { kind: 'generated' } },
        ]);
        if (proof === 'partial') {
          recordCanonicalWorkspaceHandoff(db, pkg, '2026-07-05T00:00:04.000Z');
          db.sqlite.prepare('DELETE FROM backend_workspace_handles').run();
        }
        const input = { ...f.input, cleanupBackendSession: cleanup };
        const beforeUnknown =
          proof === 'unknown'
            ? attempts.requireSchedulerExecutionAttempt(f.coreDb, f.attemptId)
            : undefined;
        let interruptedAttempt: ReturnType<
          typeof attempts.requireSchedulerExecutionAttempt
        > | null = null;
        if (proof === 'proved-interrupted') {
          release.mockRejectedValueOnce(new Error('release interrupted after handoff publication'));
          await expect(drainTestRecovery(f.coreDb, input)).rejects.toThrow(
            'Native attempt recovery failed.'
          );
          expect(
            readAdmittedTestNanoHost(f.coreDb, (sqlite) =>
              getWorkerBackendSession({ sqlite }, f.attemptId)
            )
          ).toMatchObject({
            state: 'cleaned',
            workspaceHandoffState: 'complete',
          });
          interruptedAttempt = attempts.requireSchedulerExecutionAttempt(f.coreDb, f.attemptId);
          expect(interruptedAttempt).toMatchObject({
            phase: 'closing',
            terminalCause: 'execution-failed',
            outcomeRef: `turn:${f.turnId}:failed`,
            fenceRef: null,
          });
          expect(f.store.getTurnById(f.turnId)).toEqual(original);
        }
        const evidenceBeforeRetry = listWorkspaceRuntimeEvidence(
          db,
          'ws_00000000-0000-7000-8000-000000000001'
        );
        if (proof === 'partial')
          await expect(drainTestRecovery(f.coreDb, input)).rejects.toThrow(
            'Native attempt recovery failed.'
          );
        else {
          await expect(drainTestRecovery(f.coreDb, input)).resolves.toBeUndefined();
          const evidence = listWorkspaceRuntimeEvidence(
            db,
            'ws_00000000-0000-7000-8000-000000000001'
          );
          if (interruptedAttempt) expect(evidence).toEqual(evidenceBeforeRetry);
          f.clock.now = '2026-07-05T00:01:30.000Z';
          await expect(drainTestRecovery(f.coreDb, input)).resolves.toBeUndefined();
          expect(
            listWorkspaceRuntimeEvidence(db, 'ws_00000000-0000-7000-8000-000000000001')
          ).toEqual(evidence);
        }
        expect(f.store.getTurnById(f.turnId)).toEqual(original);
        expect(cleanup).not.toHaveBeenCalled();
        const proved = proof === 'proved' || proof === 'proved-interrupted';
        expect(release).toHaveBeenCalledTimes(proof === 'proved-interrupted' ? 2 : proved ? 1 : 0);
        const finalAttempt = attempts.requireSchedulerExecutionAttempt(f.coreDb, f.attemptId);
        expect(finalAttempt.phase).toBe(proved ? 'closed' : 'closing');
        if (interruptedAttempt) {
          expect(finalAttempt).toMatchObject({
            terminalCause: interruptedAttempt.terminalCause,
            outcomeRef: interruptedAttempt.outcomeRef,
            fenceRef: expect.any(String),
          });
          expect(release.mock.calls[1]).toEqual(release.mock.calls[0]);
          expect(release.mock.results.filter((result) => result.type === 'return')).toHaveLength(2);
          await expect(release.mock.results[0]?.value).rejects.toThrow(
            'release interrupted after handoff publication'
          );
          await expect(release.mock.results[1]?.value).resolves.toMatchObject({
            state: 'released',
          });
        }
        expect(
          readAdmittedTestNanoHost(f.coreDb, (sqlite) =>
            getWorkerBackendSession(
              { sqlite },
              testEntityId('attempt', 'lease_early_image_sibling')
            )
          )
        ).toEqual(sibling);
        if (proof !== 'partial') {
          expect(
            listBackendWorkspaceHandles(db, 'ws_00000000-0000-7000-8000-000000000001')
          ).toEqual([]);
          expect(
            listWorkspaceMaterializationRecords(db, 'ws_00000000-0000-7000-8000-000000000001')
          ).toEqual([]);
        }
        if (proof === 'unknown') {
          expect(attempts.requireSchedulerExecutionAttempt(f.coreDb, f.attemptId)).toEqual(
            beforeUnknown
          );
          expect(f.effect).not.toHaveBeenCalled();
          expect(requireNanoHostExecutionAttempt(f.coreDb, f.attemptId)).toMatchObject({
            recoveryState: 'needs-evidence',
            disposition: 'unknown',
            outcomeRef: null,
            fenceRef: null,
          });
        }
        expect(f.store.listArtifacts('ws_00000000-0000-7000-8000-000000000001')).toEqual([]);
        if (proved)
          await assertRecoveryClosedAndNextTurnAdmitted({
            ...f,
            agentSessionId: await createRecoverySuccessor(f),
          });
      } finally {
        db.sqlite.close();
        f.coreDb.sqlite.close();
      }
    }
  );

  it('finishes failed-start cleanup before the real NanoHost release can close its attempt', async () => {
    const f = await createFinalReviewRecoveryFixture('failed_start_release_order', 'failed-start');
    try {
      await drainTestRecovery(f.coreDb, f.input);
      await drainTestRecovery(f.coreDb, f.input);
      expect(readFixtureScopedReleaseCount(f.coreDb, f.attemptId)).toBe(1);
      const recovered = attempts.requireSchedulerExecutionAttempt(f.coreDb, f.attemptId);
      const beforeProof = readAdmittedTestNanoHost(f.coreDb, (sqlite) => {
        const original = readNanoHostCleanupOnly(sqlite, recovered);
        if (!original?.proof?.physicalCleanup) return null;
        return (
          sqlite
            .prepare(
              'SELECT worker_recovery_json AS proof FROM worker_backend_sessions WHERE attempt_id=?'
            )
            .get(f.attemptId) as { proof: string }
        ).proof;
      });
      if (!beforeProof) throw new Error('The original failed-start cleanup receipt is absent.');
      const replaceProof = (proof: string | null) =>
        mutateAdmittedTestNanoHost(f.coreDb, (sqlite) =>
          sqlite
            .prepare('UPDATE worker_backend_sessions SET worker_recovery_json=? WHERE attempt_id=?')
            .run(proof, f.attemptId)
        );
      replaceProof(null);
      try {
        await expect(drainTestRecovery(f.coreDb, f.input)).rejects.toSatisfy((error: unknown) =>
          hasRecoveryFailure(error, 'Failed-start preparation has no exact committed release.')
        );
        expect(attempts.requireSchedulerExecutionAttempt(f.coreDb, f.attemptId)).toEqual(recovered);
        expect(readFixtureScopedReleaseCount(f.coreDb, f.attemptId)).toBe(1);
      } finally {
        replaceProof(beforeProof);
      }
      await drainTestRecovery(f.coreDb, f.input);
      expect(f.store.getTurnById(f.turnId).status).toBe('failed');
      await assertRecoveryClosedAndNextTurnAdmitted({
        ...f,
        agentSessionId: await createRecoverySuccessor(f),
      });
    } finally {
      f.coreDb.sqlite.close();
    }
  });

  it.each(['cleanup-pending', 'physical-cleaned', 'cleaned'] as const)(
    'defers %s to a live lifecycle owner and delegates accepted final-status closeout after it exits',
    async (state) => {
      const coreDb = await createMigratedCoreDb();
      const suffix = `live_owner_${state}`;
      const leaseId = testEntityId('attempt', `lease_${suffix}`);
      let active = true;
      const cleanupBackendSession = vi.fn(async () => {});
      const reconcileAcceptedFinalStatus = vi.fn<
        NonNullable<RecoveryFixtureInput['reconcileAcceptedFinalStatus']>
      >(async () => {});
      const projectRecoveredTurn = vi.fn(async () => ({ status: 'completed' as const }));
      try {
        dispatchLease(coreDb, suffix, undefined, false);
        await recordBackendSession(coreDb, suffix, 'launching', undefined, true);
        const { value: native } = await openAdmittedTestNanoHost(coreDb);
        // Boot delegates only after reading the paired Core and Native final receipts.
        await native.owner.workerControlFinalStatus({
          lineage: {
            agentSessionId: testEntityId('as', `as_${suffix}`),
            packageSnapshotId: `aepsnap_${testEntityId('tu', `turn_${suffix}`)}_${testEntityId('as', `as_${suffix}`)}`,
            requestId: fixtureRequestId(`request_${suffix}`),
            threadId: testEntityId('th', `th_${suffix}`),
            turnId: testEntityId('tu', `turn_${suffix}`),
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          },
          sandboxBindingRef: `lease-binding:lease_${suffix}`,
          tokenHash: 'a'.repeat(64),
          payload: {
            acceptedAt: '2026-07-05T00:00:07.000Z',
            eventAcceptedAt: '2026-07-05T00:00:07.000Z',
            sequence: 1,
            terminalData: {
              status: 'completed',
              stopReason: 'completed',
              evidenceManifestDigests: {},
            },
          },
        });
        const closeoutStates = ['cleanup-pending', 'physical-cleaned', 'cleaned'] as const;
        let fromState: WorkerBackendSessionState = 'launching';
        const boot = testClaimedRecovery(coreDb, undefined, async (session) => {
          await reconcileAcceptedFinalStatus(session);
        });
        for (const toState of closeoutStates) {
          if (toState === 'cleanup-pending' && state === 'cleanup-pending') {
            const lease = readRetainedNanoHostSubmission(coreDb, leaseId)!.lease;
            const observed = readAdmittedTestNanoHost(coreDb, (sqlite) => ({
              ...readNanoHostRecoveryLease(sqlite, lease),
              target: getNanoHostRuntimeTarget({ sqlite }, 'runtime-target-test')!,
            }));
            await expect(
              native.owner.classifyRecovery({
                kind: 'transition',
                toState,
                lease,
                expectedSession: observed.session,
                expectedRecovery: observed.proof,
                target: observed.target,
                cleanupOccurrence: prepareNanoHostCleanupOccurrence(
                  observed.session,
                  observed.target,
                  'bridge.close'
                ),
                observedAt: '2026-07-05T00:00:07.000Z',
              })
            ).resolves.toMatchObject({ state: 'ready', value: { state: 'cleanup-pending' } });
            break;
          }
          const transition = await native.owner.backendSession({
            kind: 'transition',
            fromState,
            attemptId: leaseId,
            toState,
            observedAt: '2026-07-05T00:00:07.000Z',
          });
          expect(transition.state).toBe(toState);
          if (toState === state) break;
          fromState = toState;
        }
        const original = readAdmittedTestNanoHost(coreDb, (sqlite) =>
          getWorkerBackendSession({ sqlite }, leaseId)
        );
        const input: RecoveryFixtureInput = {
          admittedNanoHostRecovery: boot.input.admittedNanoHostRecovery,
          ...(state === 'cleanup-pending'
            ? { firstClaimedCleanupOperation: boot.input.firstClaimedCleanupOperation }
            : {}),
          cleanupBackendSession,
          reconcileAcceptedFinalStatus,
          isTurnExecutionActive: (turnId) =>
            active && turnId === testEntityId('tu', `turn_${suffix}`),
          projectRecoveredTurn,
        };
        await drainTestRecovery(coreDb, input);
        expect(
          readAdmittedTestNanoHost(coreDb, (sqlite) => getWorkerBackendSession({ sqlite }, leaseId))
        ).toEqual(original);
        expect(
          observeExecutionAttempts(coreDb).find((attempt) => attempt.attempt_id === leaseId)?.phase
        ).toBe('closing');
        expect(cleanupBackendSession).not.toHaveBeenCalled();
        expect(projectRecoveredTurn).not.toHaveBeenCalled();
        expect(reconcileAcceptedFinalStatus).not.toHaveBeenCalled();
        expect(boot.physical).not.toHaveBeenCalled();
        active = false;
        if (state === 'cleanup-pending') {
          await expect(drainTestRecovery(coreDb, input)).rejects.toSatisfy((error: unknown) =>
            hasRecoveryFailure(error, 'requires its original physical result')
          );
          expect(reconcileAcceptedFinalStatus).not.toHaveBeenCalled();
          expect(boot.physical).not.toHaveBeenCalled();
          await acknowledgeFixturePhysicalCleanup(coreDb, leaseId, new Date().toISOString());
        }
        await drainTestRecovery(coreDb, input);
        expect(reconcileAcceptedFinalStatus).toHaveBeenCalledTimes(1);
        expect(cleanupBackendSession).not.toHaveBeenCalled();
        expect(projectRecoveredTurn).not.toHaveBeenCalled();
        const delegated = readAdmittedTestNanoHost(coreDb, (sqlite) =>
          getWorkerBackendSession({ sqlite }, leaseId)
        );
        expect(reconcileAcceptedFinalStatus).toHaveBeenCalledWith(delegated);
        if (state === 'cleanup-pending') {
          expect(delegated).toMatchObject({
            attemptId: original?.attemptId,
            backendSessionId: original?.backendSessionId,
            state: 'physical-cleaned',
            physicalCleanedAt: expect.any(String),
          });
          expect(boot.physical).not.toHaveBeenCalled();
        } else {
          expect(delegated).toEqual(original);
          expect(boot.physical).not.toHaveBeenCalled();
        }
        expect(
          observeExecutionAttempts(coreDb).find((attempt) => attempt.attempt_id === leaseId)?.phase
        ).toBe('closing');
      } finally {
        coreDb.sqlite.close();
      }
    }
  );

  it('keeps an accepted completed final-status closeout with its owner before listen', async () => {
    const coreDb = await createMigratedCoreDb();
    let cleanupCalls = 0;
    let closeoutCalls = 0;
    let fallbackProjectionCalls = 0;
    let prepareCleanupCalls = 0;

    try {
      const suffix = 'accepted_final_status';
      const fixture = await prepareReconnectLease(coreDb, suffix);
      beginOwnedAttemptCloseout(coreDb, {
        attemptId: testEntityId('attempt', `lease_${suffix}`),
        now: () => '2026-07-05T00:00:06.000Z',
        firstTerminalCause: 'worker-final-status',
      });
      mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
        writeWorkerControlAcceptedRecord(
          { sqlite },
          {
            acceptedAt: '2026-07-05T00:00:07.000Z',
            lineage: fixture.lineage,
            operation: 'final_status',
            record: { sequence: 1, status: 'completed', stopReason: 'completed' },
            recordKey: '1',
            sandboxBindingRef: `lease-binding:lease_${suffix}`,
            sequence: 1,
          }
        )
      );
      const original = readAdmittedTestNanoHost(coreDb, (sqlite) =>
        getWorkerBackendSession({ sqlite }, testEntityId('attempt', `lease_${suffix}`))
      );
      await recoverTestStartup(coreDb, {
        cleanupBackendSession: async () => {
          cleanupCalls += 1;
        },
        now: () => '2026-07-05T00:01:00.000Z',
        reconcileExecutions: async () => {},
        prepareBackendCleanup: () => {
          prepareCleanupCalls += 1;
          return false;
        },
        projectRecoveredTurn: async (session) => {
          fallbackProjectionCalls += 1;
          expect(session).toMatchObject({
            agentSessionId: testEntityId('as', `as_${suffix}`),
            attemptId: testEntityId('attempt', `lease_${suffix}`),
            packageSnapshotId: `aepsnap_${testEntityId('tu', `turn_${suffix}`)}_${testEntityId('as', `as_${suffix}`)}`,
            threadId: testEntityId('th', `th_${suffix}`),
            turnId: testEntityId('tu', `turn_${suffix}`),
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          });
          return { status: 'failed' as const };
        },
        reconcileAcceptedFinalStatus: async () => {
          closeoutCalls += 1;
          return { status: 'completed' as const };
        },
      });

      expect({ cleanupCalls, closeoutCalls, fallbackProjectionCalls }).toEqual({
        cleanupCalls: 0,
        closeoutCalls: 0,
        fallbackProjectionCalls: 0,
      });
      // Startup classification never prepares or moves backend cleanup; only post-listen maintenance does.
      expect(prepareCleanupCalls).toBe(0);
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          getWorkerBackendSession({ sqlite }, testEntityId('attempt', `lease_${suffix}`))
        )
      ).toEqual(original);
      expect(
        observeExecutionAttempts(coreDb).find(
          (attempt) => attempt.attempt_id === testEntityId('attempt', `lease_${suffix}`)
        )?.phase
      ).toBe('closing');
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('keeps an accepted ask-user final-status closeout with its owner before listen', async () => {
    const coreDb = await createMigratedCoreDb();
    let cleanupCalls = 0;
    let closeoutCalls = 0;
    let fallbackProjectionCalls = 0;

    try {
      const suffix = 'accepted_ask_user';
      const fixture = await prepareReconnectLease(coreDb, suffix);
      beginOwnedAttemptCloseout(coreDb, {
        attemptId: testEntityId('attempt', `lease_${suffix}`),
        now: () => '2026-07-05T00:00:06.000Z',
        firstTerminalCause: 'worker-final-status',
      });
      mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
        writeWorkerControlAcceptedRecord(
          { sqlite },
          {
            acceptedAt: '2026-07-05T00:00:07.000Z',
            lineage: fixture.lineage,
            operation: 'final_status',
            record: { sequence: 1, status: 'blocked', stopReason: 'ask_user' },
            recordKey: '1',
            sandboxBindingRef: `lease-binding:lease_${suffix}`,
            sequence: 1,
          }
        )
      );

      const original = readAdmittedTestNanoHost(coreDb, (sqlite) =>
        getWorkerBackendSession({ sqlite }, testEntityId('attempt', `lease_${suffix}`))
      );
      await recoverTestStartup(coreDb, {
        cleanupBackendSession: async () => {
          cleanupCalls += 1;
        },
        now: () => '2026-07-05T00:01:00.000Z',
        reconcileExecutions: async () => {},
        prepareBackendCleanup: () => false,
        projectRecoveredTurn: async () => {
          fallbackProjectionCalls += 1;
          return { status: 'failed' as const };
        },
        reconcileAcceptedFinalStatus: async () => {
          closeoutCalls += 1;
          return { status: 'interrupted' as const };
        },
      });

      expect({ cleanupCalls, closeoutCalls, fallbackProjectionCalls }).toEqual({
        cleanupCalls: 0,
        closeoutCalls: 0,
        fallbackProjectionCalls: 0,
      });
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          getWorkerBackendSession({ sqlite }, testEntityId('attempt', `lease_${suffix}`))
        )
      ).toEqual(original);
      expect(
        observeExecutionAttempts(coreDb).find(
          (attempt) => attempt.attempt_id === testEntityId('attempt', `lease_${suffix}`)
        )?.phase
      ).toBe('closing');
    } finally {
      coreDb.sqlite.close();
    }
  });
});

/** Revokes current Core authority without inferring any of the adapter's six release proofs. */
function beginOwnedAttemptCloseout(
  db: ReturnType<typeof openCoreDb>,
  input: {
    readonly attemptId: string;
    readonly firstTerminalCause: string;
    readonly outcome?: string;
    readonly now?: () => string;
  }
) {
  return attempts.markSchedulerExecutionAttemptClosing(db, {
    attemptId: input.attemptId,
    cause: input.firstTerminalCause,
    ...(input.now ? { now: input.now } : {}),
  });
}

/** Matches the deciding error through the current recovery owners' aggregate boundaries. */
function hasRecoveryFailure(error: unknown, expected: string | RegExp): boolean {
  if (error instanceof AggregateError)
    return error.errors.some((cause) => hasRecoveryFailure(cause, expected));
  if (!(error instanceof Error)) return false;
  return typeof expected === 'string'
    ? error.message.includes(expected)
    : expected.test(error.message);
}

/** Records the original launch consumption and completed collection for a zero-input fixture. */
async function recordFixtureAcceptedHandoffs(
  coreDb: ReturnType<typeof openCoreDb>,
  store: FsStore,
  workspace: ReturnType<typeof openWorkspaceDb>,
  materialize: ExecutionJournalIntent,
  attemptId: string,
  observedAt: string
): Promise<void> {
  const lease = readRetainedNanoHostSubmission(coreDb, attemptId)?.lease;
  if (!lease) throw new Error('Fixture completion needs its original grant.');
  const route = readAdmittedTestNanoHost(coreDb, (sqlite) =>
    readNanoHostWorkerRouteBinding({ sqlite }, lease.grant)
  );
  if (!route) throw new Error('Fixture completion needs the original Harness result identity.');
  const { attempt, grant } = lease;
  await endWorkerTurnJournalStep(store, workspace, materialize, 'completed');
  for (const operation of [
    'worker.collect.transcript',
    'worker.collect.capture',
    'worker.collect.publication',
  ]) {
    const collection = await beginWorkerTurnJournalStep(
      store,
      workspace,
      attempt.turnId,
      'collect',
      {
        operation,
        requestId: attempt.turnId,
        bindingRef: grant.bindingRef,
        sequence: null,
      }
    );
    await endWorkerTurnJournalStep(store, workspace, collection, 'completed');
  }
  const key = {
    harnessBindingRef: `fixture:${route.harnessInstanceId}:${attemptId}`,
    operationId: route.harnessOperationId,
    sequence: route.harnessSequence,
    resultFingerprint: commandInputHash({ operationId: route.harnessOperationId }),
  };
  const stepId = `fixture-original-turn-start-consume:${attemptId}`;
  const consume = {
    ...materialize,
    stepId,
    control: {
      ...materialize.control,
      kind: 'consume-receipt' as const,
      invocationId: stepId,
      inputRefs: [key.resultFingerprint],
    },
    carriage: {
      operation: 'turn.start',
      bindingRef: key.harnessBindingRef,
      requestId: key.operationId,
      sequence: key.sequence,
    },
    span: { ...materialize.span, spanId: 'd'.repeat(16) },
  };
  await store.writeWorkspaceExecutionJournalIntent(workspace.workspaceId, consume);
  coreDb.sqlite.transaction(() =>
    recordCoreHarnessConsumption(
      coreDb,
      key,
      JSON.stringify({
        workspaceId: workspace.workspaceId,
        turnId: attempt.turnId,
        executionId: consume.execution.ref.executionId,
        stepId,
      }),
      observedAt
    )
  )();
  await endWorkerTurnJournalStep(store, workspace, consume, 'completed', [key.resultFingerprint]);
}

/** Retains the original image occurrence and obtains the Core grant only after a definite result. */
async function recordFixtureInitialImage(
  coreDb: ReturnType<typeof openCoreDb>,
  store: FsStore,
  workspace: ReturnType<typeof openWorkspaceDb>,
  pkg: AgentEnvironmentPackage,
  attemptId: string,
  imageProof: 'proved' | 'unknown'
): Promise<void> {
  const anchor = readAdmittedTestNanoHost(coreDb, (sqlite) =>
    getWorkerBackendSession({ sqlite }, attemptId)
  );
  if (!anchor) throw new Error('The original preparation anchor is absent.');
  const { kind, requestId } = createNanoHostInitialImageRequest(anchor, attemptId, pkg);
  const admittedAt = '2026-07-05T00:00:04.000Z';
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(admittedAt));
  try {
    const attempt = attempts.recordSchedulerExecutionOperation(coreDb, {
      attemptId,
      operationId: requestId,
      now: () => admittedAt,
    });
    const original = await beginWorkerTurnJournalStep(
      store,
      workspace,
      attempt.turnId,
      'resolve-setup',
      { operation: kind, requestId, bindingRef: attempt.bindingRef, sequence: null },
      {
        attemptId,
        operationId: requestId,
        deadline: '2026-07-05T00:15:04.000Z',
        target: {
          backendKind: 'nanohost',
          targetId: anchor.runtimeTargetId,
          allocationRef: attempt.bindingRef,
        },
      }
    );
    if (imageProof === 'unknown') {
      await endWorkerTurnJournalStep(store, workspace, original, 'unknown');
      return;
    }
    const result = commandInputHash({ digest: pkg.runtime.environment?.imageDigest });
    await endWorkerTurnJournalStep(store, workspace, original, 'completed', [result]);
    attempts.acceptSchedulerExecutionObservation(coreDb, {
      ...attempts.schedulerExecutionCorrelation(attempt),
      disposition: 'accepted',
      execution: 'pending',
      fenceRef: null,
      outcomeRef: null,
    });
  } finally {
    vi.useRealTimers();
  }
  const owner = currentAdmittedTestNanoHostOwner(coreDb);
  if (!owner) throw new Error('The original preparation owner is unavailable.');
  await owner.backendSession({
    kind: 'transition',
    fromState: 'materializing',
    toState: 'materialized',
    attemptId,
    observedAt: admittedAt,
  });
  retainFixtureSubmission(coreDb, attemptId, admittedAt);
}

/** Retains original product and Native crash facts; imported origins precede admission. */
async function createFinalReviewRecoveryFixture(
  suffix: string,
  boundary: 'running' | 'completed' | 'failed-start' | 'failed-preparation',
  retainedOriginal?: { coreDb: ReturnType<typeof openCoreDb>; store: FsStore; threadId: string },
  imageProof?: 'proved' | 'unknown'
) {
  const coreDb = retainedOriginal?.coreDb ?? (await createMigratedCoreDb(false));
  const store = retainedOriginal?.store ?? (await createDemoStore({ dataRoot: coreDb.dataRoot }));
  if (retainedOriginal && boundary !== 'running') throw new Error('Expected running origin.');
  if (store.getDataRoot() !== coreDb.dataRoot) throw new Error('Original Store and Core differ.');
  const imagePreparation = boundary === 'failed-preparation' && imageProof !== undefined;
  recordWorkspaceOwnerMembership({
    coreDb,
    ownerUserId: LOCAL_USER_ID,
    workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
  });
  const threadId = retainedOriginal?.threadId ?? testEntityId('th', `th_${suffix}`);
  if (retainedOriginal) store.getThread('ws_00000000-0000-7000-8000-000000000001', threadId);
  const turnId = testEntityId('tu', `turn_${suffix}`);
  const agentSessionId = testEntityId('as', `as_${suffix}`);
  const attemptId = testEntityId('attempt', `lease_${suffix}`);
  const packageSnapshotId = `aepsnap_${testEntityId('tu', `turn_${suffix}`)}_${testEntityId('as', `as_${suffix}`)}`;
  if (!retainedOriginal)
    await store.createThread(
      'ws_00000000-0000-7000-8000-000000000001',
      'Recover exact worker',
      threadId
    );
  await store.createAgentSession({
    id: agentSessionId,
    agentId: 'agent_codex_host',
    workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    threadId,
    status: 'busy',
    message: null,
    environmentPackageSnapshotId: packageSnapshotId,
    createdAt: '2026-07-05T00:00:01.000Z',
    updatedAt: '2026-07-05T00:00:01.000Z',
  });
  await store.createTurn(
    'ws_00000000-0000-7000-8000-000000000001',
    threadId,
    `Run ${suffix}`,
    { kind: 'user', id: LOCAL_USER_ID },
    null,
    {
      turnId,
      agentId: 'agent_codex_host',
      agentSessionId,
      status: 'pending',
      executorKind: 'worker',
      startedAt: '2026-07-05T00:00:01.000Z',
      commandReceipt: prepareTestReceipt(suffix, '2026-07-05T00:00:01.000Z', threadId),
    }
  );
  await store.updateTurn(turnId, { status: 'running' });
  if (boundary === 'running')
    await prepareReconnectLease(coreDb, suffix, true, reconnectKeyFor(suffix), threadId);
  else {
    if (imagePreparation) {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-07-05T00:00:02.000Z'));
      try {
        dispatchLease(coreDb, suffix, undefined, false);
      } finally {
        vi.useRealTimers();
      }
    } else dispatchLease(coreDb, suffix, undefined, false);
    if (boundary === 'failed-preparation') {
      const workspace = openWorkspaceDb(coreDb.dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
      try {
        applyScopedMigrations(workspace);
        const contextRoot = mkdtempSync(join(tmpdir(), 'openkit-recovery-context-'));
        const context = '# Original bounded Task Context\n';
        writeFileSync(join(contextRoot, 'context.md'), context);
        const setup = createTestAgentSetup();
        await admitTestNativeEnvironmentForRoot(coreDb, setup.manifest);
        await recordAgentEnvironmentPackageSnapshot(workspace, {
          createdAt: '2026-07-05T00:00:03.000Z',
          environmentPackage: await resolveAgentEnvironmentPackage({
            coreDb,
            agentSetup: setup,
            agentSessionId,
            backend: { kind: 'openshell' },
            requestId: fixtureRequestId(`request_${suffix}`),
            triggerActor: { kind: 'user', id: LOCAL_USER_ID },
            turn: store.getTurnById(turnId),
            turnInput: `Run ${suffix}`,
            workspaceRoots: [],
            preparedContextPackage: {
              contentDigest: `sha256:${createHash('sha256').update(context).digest('hex')}`,
              workspaceRoot: {
                access: 'read-only',
                id: `context_${turnId}`,
                sourceKind: 'materialized-dir',
                sourcePath: contextRoot,
                workerPath: workerSessionInputPaths(agentSessionId).contextRoot,
              },
            },
          }),
        });
      } finally {
        workspace.sqlite.close();
      }
    }
    await recordBackendSession(
      coreDb,
      suffix,
      boundary === 'completed'
        ? 'launching'
        : boundary === 'failed-preparation'
          ? imagePreparation
            ? 'materializing'
            : 'cleaned'
          : 'materialized',
      threadId,
      boundary === 'failed-start' ? 'unlaunched' : boundary !== 'failed-preparation'
    );
  }
  const [materialize] = await admitFixtureJournal(coreDb, store, suffix);
  const db = openWorkspaceDb(coreDb.dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
  try {
    applyScopedMigrations(db);
    const pkg = requireAgentEnvironmentPackageSnapshot(
      db,
      'ws_00000000-0000-7000-8000-000000000001',
      packageSnapshotId
    ).snapshot;
    if (boundary === 'running' || boundary === 'completed')
      recordCanonicalWorkspaceHandoff(db, pkg, '2026-07-05T00:00:04.000Z');
    else if (imagePreparation) {
      await recordFixtureInitialImage(coreDb, store, db, pkg, attemptId, imageProof!);
    } else if (boundary === 'failed-preparation') {
      const anchor = readAdmittedTestNanoHost(coreDb, (sqlite) =>
        getWorkerBackendSession({ sqlite }, attemptId)
      )!;
      const request = createNanoHostEffectRequest(anchor, attemptId, 'image.acquire', {
        imageReference:
          pkg.runtime.environment?.imageDigest ?? (pkg.runtime.image as { ref: string }).ref,
      });
      const intent = attempts.recordSchedulerExecutionOperation(coreDb, {
        attemptId,
        operationId: request.requestId!,
      });
      attempts.acceptSchedulerExecutionObservation(coreDb, {
        ...attempts.schedulerExecutionCorrelation(intent),
        disposition: 'not_accepted',
        execution: 'unknown',
        fenceRef: null,
        outcomeRef: null,
      });
    }
  } finally {
    db.sqlite.close();
  }
  if (
    (boundary === 'running' || boundary === 'completed') &&
    readAdmittedTestNanoHost(coreDb, (sqlite) => getWorkerBackendSession({ sqlite }, attemptId))
      ?.workspaceHandoffState === 'pending'
  )
    await markWorkerBackendWorkspaceHandoffComplete(coreDb, { attemptId });
  if (boundary === 'completed' || boundary === 'running') {
    const workspace = openWorkspaceDb(coreDb.dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
    try {
      if (boundary === 'completed') {
        const original = attempts.requireSchedulerExecutionAttempt(coreDb, attemptId);
        attempts.acceptSchedulerExecutionObservation(coreDb, {
          ...attempts.schedulerExecutionCorrelation(original),
          disposition: 'accepted',
          execution: 'terminal',
          fenceRef: null,
          outcomeRef: null,
        });
      }
      if (!materialize) throw new Error('Fixture handoffs need the original Workspace execution.');
      await recordFixtureAcceptedHandoffs(
        coreDb,
        store,
        workspace,
        materialize,
        attemptId,
        '2026-07-05T00:00:07.000Z'
      );
    } finally {
      workspace.sqlite.close();
    }
  }
  if (boundary === 'completed') {
    const workspace = openWorkspaceDb(coreDb.dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
    try {
      const pkg = requireAgentEnvironmentPackageSnapshot(
        workspace,
        workspace.workspaceId,
        packageSnapshotId
      ).snapshot;
      attempts.markSchedulerExecutionAttemptClosing(coreDb, {
        attemptId,
        cause: 'restart-native-recovery',
        now: () => '2026-07-05T00:00:07.000Z',
      });
      const anchor = await acknowledgeFixturePhysicalCleanup(
        coreDb,
        attemptId,
        '2026-07-05T00:00:07.000Z',
        true
      );
      await projectWorkerBackendCleanup(workspace, {
        agentSessionId,
        backendType: 'openshell',
        backendVersion: anchor.backendVersion,
        backendSessionId: anchor.backendSessionId,
        completedAt: anchor.physicalCleanedAt!,
        environmentPackage: pkg,
        outcome: 'succeeded',
        packageSnapshotId,
        placement: 'local',
        threadId,
        turnId,
        workerImage: workerBackendImageIdentity(anchor.backendLineage),
        workspaceHandoffState: anchor.workspaceHandoffState,
        workspaceId: workspace.workspaceId,
      });
      await store.completeTurn(
        turnId,
        { status: 'completed', completedAt: '2026-07-05T00:00:08.000Z' },
        {
          ...(await workerTurnTerminalPublication(workspace, turnId)),
          requestId: fixtureRequestId(`request_${suffix}`),
        }
      );
    } finally {
      workspace.sqlite.close();
    }
    await terminalizeGovernedWorkerTurn({
      store,
      turnId,
      agentSessionId,
      requestId: fixtureRequestId(`request_${suffix}`),
      completedAt: '2026-07-05T00:00:08.000Z',
      outcome: 'interrupted',
      errorCode: 'worker_governance_restart_recovery',
      message: 'Recover original worker.',
    });
  } else if (boundary === 'failed-preparation') {
    attempts.markSchedulerExecutionAttemptClosing(coreDb, {
      attemptId,
      cause: 'execution-failed',
      ...(imagePreparation ? { now: () => '2026-07-05T00:00:08.000Z' } : {}),
    });
    await terminalizeGovernedWorkerTurn({
      store,
      turnId,
      agentSessionId,
      requestId: fixtureRequestId(`request_${suffix}`),
      completedAt: '2026-07-05T00:00:08.000Z',
      outcome: 'failed',
      errorCode: 'worker_governance_turn_failed',
      message: 'Original image refusal.',
    });
  } else if (boundary === 'failed-start') {
    attempts.markSchedulerExecutionAttemptClosing(coreDb, {
      attemptId,
      cause: 'turn-start-failed',
      now: () => '2026-07-05T00:00:08.000Z',
    });
  }
  const effect = vi.fn<NanoHostSessionDispatch['effect']>(async () => {
    throw new Error('Recovery cannot launch or replay a worker.');
  });
  const buildRuntime = async () =>
    createConfiguredWorkerLifecycleRuntime({
      releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
      coreDb,
      store,
      env: {},
      workerControlGateway: new WorkerControlGateway(),
      nanoHostRecovery: testNanoHostRecoveryJoins(await openAdmittedTestNanoHost(coreDb)),
      nanoHostSessionDispatch: {
        effect,
        async poll() {
          return null;
        },
        async result() {},
        async route() {
          throw new Error('No worker route is admitted during closeout.');
        },
        async fileExportResult() {
          throw new Error('No outside file export is pending.');
        },
        async workspaceCollectResult() {
          throw new Error('This package has no Workspace inputs.');
        },
        async imageBuildInput() {
          throw new Error('Recovery cannot rebuild the worker image.');
        },
      },
    });
  const clock = { now: '2026-07-05T00:01:00.000Z' };
  let runtime = await buildRuntime();
  const input: RunNanoHostAttemptRecoveryInput = {
    store,
    executionBackend: runtime.turnExecutor.executionBackend!,
    ...(boundary !== 'failed-preparation' || imagePreparation
      ? {
          releaseRecoveryScopes: (attemptId, fenceRef) =>
            runtime.releaseRecoveryScopes!(attemptId, fenceRef),
        }
      : {}),
    ...(imagePreparation || boundary === 'failed-start'
      ? { cleanupPreparation: fixturePreparationCleanup(coreDb) }
      : {}),
    now: () => clock.now,
    // A definite external cleanup reply is modeled; the production owners record exact cleanup,
    // project handoff, publish the canonical outcome, derive barriers and invoke real Native release.
    cleanupBackendSession: async () => {},
    reconcileExecutions: async () => {},
    prepareBackendCleanup: () => false,
    restoreBackendSession: async () => {},
    reconcileAcceptedFinalStatus: async () => {
      throw new Error('This attempt has no final report.');
    },
    projectRecoveredTurn: async (subject) => {
      const admission = requireSchedulerExecutionAttemptAdmissionContext(coreDb, subject.attemptId);
      const result = await terminalizeGovernedWorkerTurn({
        store,
        turnId: subject.turnId,
        agentSessionId: subject.agentSessionId,
        requestId: admission.requestId,
        completedAt: input.now!(),
        outcome: boundary === 'failed-start' ? 'failed' : 'interrupted',
        errorCode:
          boundary === 'failed-start'
            ? 'worker_governance_turn_failed'
            : 'worker_governance_restart_recovery',
        message: 'Worker execution was interrupted during scheduler recovery.',
      });
      if (result.status === 'pending' || result.status === 'running')
        throw new Error('Canonical recovery publication remains incomplete.');
      return { status: result.status };
    },
  };
  /**
   * Restarts the process as Boot does: the control store exits, then the Core file and the persisted
   * NanoHost owner are rejoined and the Worker lifecycle runtime is composed on them before recovery.
   */
  const restart = async () => {
    await shutdownControlStoreWorkerClient();
    runtime = await buildRuntime();
    input.executionBackend = runtime.turnExecutor.executionBackend!;
  };
  return {
    coreDb,
    store,
    threadId,
    turnId,
    agentSessionId,
    attemptId,
    input,
    clock,
    restart,
    effect,
  };
}

/** Returns the original delete reply to the admitted owner after the fixture reconnect window expires. */
async function drainExpiredReconnectFixture(
  f: Awaited<ReturnType<typeof createFinalReviewRecoveryFixture>>
): Promise<void> {
  const recovery = testFixtureClaimedRecovery(f.coreDb);
  await recovery.drain(f.coreDb, f.input);
}

/** Decides release using actual fenced closure and same-Thread/same-AgentSession admission, never cleanup counts. */
async function assertRecoveryClosedAndNextTurnAdmitted(
  f: Awaited<ReturnType<typeof createFinalReviewRecoveryFixture>>
) {
  expect(
    readAdmittedTestNanoHost(f.coreDb, (sqlite) => getWorkerBackendSession({ sqlite }, f.attemptId))
  ).toMatchObject({
    state: 'cleaned',
    physicalCleanedAt: expect.any(String),
    workspaceHandoffState: 'complete',
  });
  expect(attempts.requireSchedulerExecutionAttempt(f.coreDb, f.attemptId)).toMatchObject({
    phase: 'closed',
    fenceRef: expect.any(String),
  });
  const nextTurnId = testEntityId('tu', `${f.turnId}:next`);
  await f.store.createTurn(
    'ws_00000000-0000-7000-8000-000000000001',
    f.threadId,
    'New authorized work',
    { kind: 'user', id: LOCAL_USER_ID },
    null,
    {
      turnId: nextTurnId,
      agentId: 'agent_codex_host',
      agentSessionId: f.agentSessionId,
      executorKind: 'worker',
      status: 'pending',
    }
  );
  const entry = await createTestQueueEntry(f.coreDb, {
    backendId: 'nanohost',
    triggerActor: { kind: 'user', id: LOCAL_USER_ID },
    queueEntryId: `queue_${nextTurnId}`,
    requestId: `request_${nextTurnId}`,
    requestedAgentId: 'agent_codex_host',
    threadId: f.threadId,
    turnId: nextTurnId,
    text: 'New authorized work',
    workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    now: () => f.clock.now,
  });
  const next = attempts.createSchedulerExecutionAttempt(f.coreDb, {
    entry,
    attemptId: testEntityId('attempt', `attempt_${nextTurnId}`),
    preparationInput: { admission: entry },
    now: () => f.clock.now,
  });
  expect(
    attempts.bindSchedulerExecutionAttemptSession(f.coreDb, {
      attemptId: next.attemptId,
      agentSessionId: f.agentSessionId,
      now: () => f.clock.now,
    })
  ).toMatchObject({
    phase: 'open',
    threadId: f.threadId,
    agentSessionId: f.agentSessionId,
    turnId: nextTurnId,
  });
}

/** Publishes a fixture's decided outcome through the original native terminal owner without changing its Session. */
async function publishFixtureTerminal(
  f: Pick<FailedStartFixture, 'store' | 'dataRoot' | 'turnId' | 'requestId'>,
  patch: Parameters<FsStore['updateTurn']>[1]
) {
  const db = openWorkspaceDb(f.dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
  try {
    return await f.store.completeTurn(f.turnId, patch, {
      ...(await workerTurnTerminalPublication(db, f.turnId, patch.status as 'failed')),
      requestId: f.requestId,
    });
  } finally {
    db.sqlite.close();
  }
}

/** Admits original journal obligations through their existing producer before modeled recovery effects. */
async function admitFixtureJournal(
  coreDb: ReturnType<typeof openCoreDb>,
  store: FsStore,
  suffix: string
): Promise<ExecutionJournalIntent[]> {
  const attempt = attempts.requireSchedulerExecutionAttempt(
    coreDb,
    testEntityId('attempt', `lease_${suffix}`)
  );
  const db = openWorkspaceDb(coreDb.dataRoot, attempt.workspaceId);
  try {
    const turnId = testEntityId('tu', `turn_${suffix}`);
    if (db.sqlite.prepare('SELECT 1 FROM control_executions WHERE work_id=?').get(turnId))
      return [];
    const pkg = requireAgentEnvironmentPackageSnapshot(
      db,
      db.workspaceId,
      attempt.inputRef!
    ).snapshot;
    const journalIntents = prepareWorkerTurnJournalIntents(db, pkg, attempt, null);
    await store.updateTurn(turnId, { agentSessionId: attempt.agentSessionId! }, { journalIntents });
    return journalIntents;
  } finally {
    db.sqlite.close();
  }
}

/** Reads the exact immutable native event bytes in order, retaining the historical line-oriented byte oracle. */
function readNativeEventBytes(f: Pick<FailedStartFixture, 'dataRoot' | 'turnId'>): string {
  const scope = nativeProductScope(f.dataRoot, {
    kind: 'workspace',
    workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
  });
  const db = openWorkspaceDb(
    f.dataRoot,
    scope.owner.kind === 'workspace' ? scope.owner.workspaceId : ''
  );
  try {
    const rows = db.sqlite
      .prepare(
        "SELECT content_json FROM control_product_entries WHERE kind='event' AND turn_id=? ORDER BY sequence"
      )
      .all(f.turnId) as { content_json: string }[];
    return rows
      .map((row) => {
        const bytes = readRetainedBodyBytes(
          scope.contentMount.root,
          JSON.parse(row.content_json)
        ).toString('utf8');
        return `${bytes}\n`;
      })
      .join('');
  } finally {
    db.sqlite.close();
  }
}

/** Replaces only one deliberately contradictory retained reference under stopped-writer phase exclusion. */
async function replaceRetainedEntry(
  f: Pick<FailedStartFixture, 'dataRoot' | 'turnId'>,
  kind: 'event',
  id: string,
  value: unknown
): Promise<void> {
  const scope = nativeProductScope(f.dataRoot, {
    kind: 'workspace',
    workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
  });
  const content = await publishImmutableProductJson(
    scope.contentMount,
    scope.owner,
    join(f.dataRoot, 'staging'),
    value
  );
  await shutdownControlStoreWorkerClient();
  const db = openWorkspaceDb(f.dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
  try {
    db.sqlite
      .prepare(
        'UPDATE control_product_entries SET content_json=? WHERE kind=? AND turn_id=? AND id=?'
      )
      .run(JSON.stringify(content), kind, f.turnId, id);
  } finally {
    db.sqlite.close();
  }
}

/** Adds the intended invalid retained Item revision without permitting a live sealed-Turn write. */
async function appendRetainedItemRevision(
  f: Pick<FailedStartFixture, 'dataRoot' | 'turnId'>,
  value: unknown
): Promise<void> {
  const item = StoredItemV1Schema.parse(value);
  const scope = nativeProductScope(f.dataRoot, {
    kind: 'workspace',
    workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
  });
  const content = await publishImmutableProductJson(
    scope.contentMount,
    scope.owner,
    join(f.dataRoot, 'staging'),
    value
  );
  await shutdownControlStoreWorkerClient();
  const db = openWorkspaceDb(f.dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
  try {
    const prior = db.sqlite
      .prepare(
        "SELECT revision,identity_json FROM control_product_entries WHERE kind='item' AND turn_id=? AND id=? ORDER BY revision DESC LIMIT 1"
      )
      .get(f.turnId, item.id) as { revision: number; identity_json: string };
    const next = db.sqlite
      .prepare(
        "SELECT max(sequence)+1 AS sequence FROM control_product_entries WHERE kind='item' AND turn_id=?"
      )
      .get(f.turnId) as { sequence: number };
    db.sqlite
      .prepare(
        "INSERT INTO control_product_entries (kind,turn_id,sequence,id,revision,schema_version,content_json,identity_json) VALUES ('item',?,?,?,?,1,?,?)"
      )
      .run(
        f.turnId,
        next.sequence,
        item.id,
        prior.revision + 1,
        JSON.stringify(content),
        prior.identity_json
      );
  } finally {
    db.sqlite.close();
  }
}

/** Admits a fresh canonical successor after the failed predecessor is retained as history; it grants no runtime resume proof. */
async function createRecoverySuccessor(
  f: Awaited<ReturnType<typeof createFinalReviewRecoveryFixture>>
): Promise<string> {
  const predecessor = f.store.getAgentSession(f.agentSessionId);
  const successor = await f.store.createAgentSession({
    id: testEntityId('as', `${f.agentSessionId}:successor`),
    agentId: predecessor.agentId,
    workspaceId: predecessor.workspaceId,
    threadId: f.threadId,
    status: 'created',
    message: null,
    createdAt: f.clock.now,
    updatedAt: f.clock.now,
  });
  expect(successor.id).not.toBe(predecessor.id);
  expect(f.store.getAgentSession(predecessor.id)).toEqual(predecessor);
  return successor.id;
}
