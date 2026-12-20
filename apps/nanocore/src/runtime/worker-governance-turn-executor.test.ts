import { sandboxFixture } from '../test-support/sandbox-fixture.js';
// openkit-test-platform: posix

import { execFileSync } from 'node:child_process';
import {
  createHash,
  generateKeyPairSync,
  type KeyObject,
  randomUUID,
  verify as verifySignature,
} from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import {
  CapabilityUsageResponseSchema,
  KnowledgeManagerDraftProposalResponseSchema,
  ListThreadItemsResponseSchema,
  ListWorkspaceAuditEventsResponseSchema,
  ListWorkspaceEvidenceBundlesResponseSchema,
  ListWorkspaceRuntimeEvidenceResponseSchema,
  operationToolName,
  PreviewKnowledgeSchemaResponseSchema,
  type WorkspaceInputSnapshot,
  type WorkspaceMaterializationRecord,
} from '@openkit/app-api-schemas';
import {
  AgentEnvironmentCredentialDeclarationSchema,
  type AgentEnvironmentPackage,
  type AgentEnvironmentValidationDiagnostic,
  materializeWorkspaceRoots,
  validateAgentEnvironmentPackageForBackend,
  type WorkerGovernanceBackendCapabilities,
  WorkspaceConfigSchema,
} from '@openkit/config-schema';
import {
  type ActorRef,
  allocateEntityId,
  canonicalJsonText,
  deriveEntityId,
  formatReferenceUri,
  workspaceIdForOwner,
  writeRetainedV1,
} from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import {
  buildWorkerCanonicalTerminalEventRecord,
  type WorkerCanonicalEventRecord,
  WorkerCanonicalEventRecordSchema,
  type WorkerLineage,
  type WorkerRuntimeNativeOriginIndexEntry,
  WorkerRuntimeNativeOriginIndexEntrySchema,
  type WorkerRuntimeRawStreamManifest,
  WorkerRuntimeRawStreamManifestSchema,
  workerSessionInputPaths,
} from '@openkit/worker-protocol';
import { Hono } from 'hono';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  type MockInstance,
  onTestFinished,
  vi,
} from 'vitest';
import { createDefaultWorkerControlGateway } from '../app.js';
import { getArtifactReview } from '../artifact-reviews.js';
import { listWorkspaceAuditEvents } from '../audit-events.js';
import {
  createOpenKitAccessTokenRecord,
  revokeOpenKitAccessTokenRecord,
} from '../auth/access-token-store.js';
import * as operationAuthorizer from '../auth/operation-authorizer.js';
import { isThreadVisible } from '../auth/thread-visibility.js';
import { disableCanonicalUser } from '../auth/user-lifecycle.js';
import { scopeAdmissionFailures } from '../bootstrap/readiness.js';
import { finishCapabilityCall, startCapabilityCall } from '../capability/usage-ledger.js';
import { createAdministrationConfiguration } from '../config/administration-configuration.js';
import { parseJsoncObject } from '../config/jsonc.js';
import { readDefaultKnowledgeBaseId } from '../config/knowledge-base.js';
import { loadOpenKitConfig } from '../config/openkit-config.js';
import {
  createInMemoryRuntimeConfigSnapshot,
  createRuntimeConfigManager,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import { RuntimeConfigFileService } from '../config/runtime-config-files.js';
import * as knowledgeOverviewReader from '../context/knowledge-overview.js';
import * as materialSourceReader from '../context/material-source-files.js';
import { admitModelRequest } from '../context/model-request-admission.js';
import { parseWorkerContextPackageTrace } from '../context/worker-context-package.js';
import { readStrictWorkerContextPackageDigest } from '../context/worker-context-projection.js';
import { listWorkspaceEvidenceBundles } from '../evidence-bundles.js';
import {
  pinKnowledgeManagerExecution,
  runKnowledgeManagerAgent,
} from '../internal-agents/knowledge-manager-agent.js';
import { askKnowledgeAgent } from '../knowledge/knowledge-agent.js';
import { maintainKnowledgeAgent } from '../knowledge/knowledge-agent-maintenance.js';
import { KnowledgeNotebook } from '../knowledge/notebook.js';
import { commandRequestExpiresAt, commandRequestKey, FsStore } from '../lib/store.js';
import type {
  LLMGatewayDispatchContext,
  LLMGatewayProviderDispatcher,
} from '../llm/provider-dispatcher.js';
import { type DeterministicPolicyParticipant, PolicyInterception } from '../policy/interception.js';
import { listExportableWorkspacePermissionDecisions } from '../policy/permission-decisions.js';
import { ProviderRegistry } from '../providers/registry.js';
import {
  prepareAuthorizedWorkspaceNotebookRead,
  prepareWorkspaceNotebookWorkHandoffs,
  readAuthorizedWorkspaceNotebookPages,
} from '../retrieval-knowledge-adapter.js';
import { closeRetrievalServices } from '../retrieval-service.js';
import {
  createSchedulerAdmissionEntry,
  requireSchedulerAdmissionEntry,
} from '../scheduler-records.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import { artifactFilePayloadPath } from '../storage/artifacts/file-records.js';
import { withCanonicalFileWriteAdmission } from '../storage/canonical-write-capacity.js';
import {
  getControlStoreWorkerClient,
  type NanoHostOwnerBinding,
  shutdownControlStoreWorkerClient,
  WORKSPACE_MUTATION_LATE_PUBLISHERS,
} from '../storage/control-store-worker-client.js';
import { type CoreDb, openCoreDb, openWorkspaceDb, type WorkspaceDb } from '../storage/db.js';
import { workspaceDbPath } from '../storage/fs-layout.js';
import { retrieveWorkspaceKnowledge } from '../storage/index-rebuild.js';
import {
  applyMigrations as applyCoreMigrations,
  applyScopedMigrations,
} from '../storage/migrate.js';
import { readNanoHostRecoveryLease } from '../storage/nanohost-recovery-native.js';
import { readRetainedNanoHostSubmission } from '../storage/nanohost-submitted-lease.js';
import { nanoHostWorkerLineage } from '../storage/nanohost-worker-binding.js';
import { readRetrievalTrace, retrievalTraceRelativePath } from '../storage/retrieval-traces.js';
import { readTurnSandboxRun } from '../storage/turn-launch-records.js';
import { readThreadResumeProof } from '../storage/work-turn-admission-read.js';
import { launchesRoot, nativeProductScope } from '../storage/workspace-file-records.js';
import { verifyAndMigrateExistingScopedDatabases } from '../storage/workspace-storage-migration.js';
import {
  currentAdmittedTestNanoHostOwner,
  openAdmittedTestNanoHost,
  readAdmittedBackendSession,
  readAdmittedNanoHostNamed,
  readAdmittedTestNanoHost,
  testWorkerExecutorNanoHostJoins,
} from '../test-support/admitted-nanohost.js';
import {
  createTestAgentSetup,
  createTestGatewayConfig,
} from '../test-support/agent-environment.js';
import {
  createAppWithLocalIdentity as createApp,
  createAppWithWorkspaceAuthority,
  createTestSessionActor,
} from '../test-support/app.js';
import { createDemoStore, seedDemoWorkspace } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { recordTestExecutionAttempt } from '../test-support/execution-attempt.js';
import { knowledgeOperationRequest } from '../test-support/knowledge-operation.js';
import {
  knowledgePageFixture,
  serializeKnowledgePageFixture,
} from '../test-support/knowledge-page.js';
import {
  ensureLocalUser,
  FIXTURE_LOCAL_USER_ID as LOCAL_USER_ID,
} from '../test-support/local-user.js';
import { withNanoHostObjectExchange } from '../test-support/nanohost-object-adapter.js';
import {
  retainPreparedTestNanoHostSubmission,
  seedTestNanoHostWorkerLaunch,
  seedTestWorkerControlReceipt,
} from '../test-support/nanohost-worker-lease.js';
import {
  admitTestNativeEnvironmentForRoot,
  recordTestNativeRuntimeTarget,
} from '../test-support/native-environment.js';
import {
  createNativeCommandTurn,
  createNativeTaskAdmissionFixture,
} from '../test-support/native-task-admission.js';
import { operationRequest } from '../test-support/operation-request.js';
import { resolveAgentEnvironmentPackage } from '../test-support/prepared-agent-environment.js';
import { TEST_WORKER_RELEASE_IDENTITY } from '../test-support/release-identity.js';
import { writeManagedThreadPolicyFixture } from '../test-support/resource-policy.js';
import { readRetainedBodyBytes } from '../test-support/retained-body-observation.js';
import {
  createTestQueueEntry,
  schedulerFixtureInput,
} from '../test-support/scheduler-admissions.js';
import { createTestServerWorkStore } from '../test-support/server-work-store.js';
import { closeTestCoreDb, createTestWorkspaceDb } from '../test-support/store.js';
import { admitTestThreadRun } from '../test-support/thread-session-report.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { admitPlacementTestMember } from '../test-support/workspace-membership-location.js';
import { readTestWorkspaceNotebookSelection } from '../test-support/workspace-notebook.js';
import { recordTestWorkspaceReviewMaterialization } from '../test-support/workspace-sync.js';
import { createVaultGrant, getVaultGrant, revokeVaultGrant } from '../vault/vault-grants.js';
import {
  advanceActiveVaultReferenceVersion,
  createVaultReference,
} from '../vault/vault-references.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import { listVaultUseRecords } from '../vault/vault-use-records.js';
import { listVaultInjectionPlans } from '../vault-injection-plans.js';
import { listVaultInjectionReceipts } from '../vault-injection-receipts.js';
import {
  bindThreadMaterial,
  createWorkspaceMaterial,
  excludeThreadMaterial,
  getWorkspaceMaterialRevision,
  saveWorkspaceMaterialRevision,
  selectQueuedThreadMaterialRevision,
} from '../workspace-materials.js';
import * as snapshotLedger from './aep-snapshot-ledger.js';
import { requireAgentEnvironmentPackageSnapshot } from './aep-snapshot-ledger.js';
import { DeterministicAgentPreparationError } from './agent-preparation-error.js';
import { conversationTaskThreadId, conversationTaskTurnId } from './conversation-identity.js';
import { createCredentialHelperHandler } from './credential-helper-exchange.js';
import * as attempts from './execution-attempt-records.js';
import { createExecutionStepJournalReader, readExecutionJournalRoot } from './execution-journal.js';
import type { ExecutionJournalRef } from './execution-step-journal.js';
import { readGoalTaskPolicyContext, requiredTaskTurn } from './goal-task-policy-context.js';
import { commandInputHash, type IdempotentCommandReceipt } from './idempotent-command.js';
import type { NanoHostSessionEffectRequest } from './nanohost-session-dispatch.js';
import { dispatchOpenkitWorkTool } from './openkit-work-mcp.js';
import { TurnStartValidationError } from './orchestrator.js';
import { raiseRecordedPendingRequest } from './pending-request-flow.js';
import {
  frozenPendingOutcomeInput,
  readPendingRequest,
  renderPendingOutcomeItems,
} from './pending-requests.js';
import {
  WorkerProviderCredentialBindingSchema,
  type WorkerProviderProtectionProof,
} from './provider-credential-binding.js';
import { listWorkspaceRuntimeEvidence } from './runtime-evidence.js';
import { readFrozenSchedulerInput } from './scheduler-dispatch-frozen-input.js';
import {
  PENDING_WORKER_TRIGGER_INPUT,
  readFrozenSchedulerInputForTurn,
} from './scheduler-dispatch-input.js';
import { runSchedulerRecoveryMaintenance } from './scheduler-restart-recovery.js';
import { createConfiguredWorkerLifecycleRuntime } from './turn-executor-factory.js';
import {
  createWorkerCheckpointContextDiagnostics,
  getWorkerCheckpoint,
  upsertWorkerCheckpoint,
} from './worker-checkpoints.js';
import { WorkerControlGateway } from './worker-control-gateway.js';
import { waitForWorkerControlFinalStatus } from './worker-control-records.js';
import {
  WORKER_ARTIFACT_COLLECTION_INVALID,
  WORKER_ARTIFACT_RECOVERY_REQUIRED,
  type WorkerGovernanceBackend,
  type WorkerGovernanceEvidenceRecord,
  type WorkerGovernanceMaterializationRecord,
  type WorkerGovernanceWorkspaceChangeRecord,
  WorkerInputRecoveryRequiredError,
  WorkerNativeProofValidationError,
} from './worker-governance-backend.js';
import {
  prepareWorkerTurnContextPackage,
  sessionCompatibilityKeyFromPackage,
  WorkerGovernanceTurnExecutor,
  type WorkerGovernanceTurnExecutorOptions,
} from './worker-governance-turn-executor.js';
import {
  createWorkerRuntimeOriginRef,
  type ImportWorkerRuntimeProvenanceInput,
  importWorkerRuntimeProvenance,
} from './worker-runtime-provenance.js';
import {
  type AdmittedWorkerStorageAttachment,
  workerStorageDefaultWorkSlotRef,
} from './worker-storage-bindings.js';
import type { WorkerTranscriptPayload } from './worker-transcript.js';
import { getFilesystemWorkspaceStagingRoot } from './workspace-filesystem-staging.js';
import {
  listBackendWorkspaceHandles,
  listWorkspaceChangeSets,
  listWorkspaceInputSnapshots,
  listWorkspaceMaterializationRecords,
  listWorkspaceSyncReviews,
} from './workspace-sync-records.js';

const TURN_ROOT_NATIVE_ID = '019f1000-0000-7000-8000-000000000001';
const TURN_CHILD_NATIVE_ID = '019f1000-0000-7000-8000-000000000002';
const TURN_CHILD_B_NATIVE_ID = '019f1000-0000-7000-8000-000000000003';
const TURN_NATIVE_SESSION_ID = '019f1000-0000-7000-8000-000000000010';
const TURN_CHILD_RAW_MESSAGE = 'private child raw answer must not become a canonical item';

/** Initializes Core and local User authority before native Workspace fixture publication. */
function applyMigrations(coreDb: CoreDb): void {
  applyCoreMigrations(coreDb);
  ensureLocalUser(coreDb);
}

/**
 * Opens the migrated workspace database used by worker governance tests.
 *
 * @param coreDb Core database whose data root owns the workspace database.
 * @returns Migrated workspace database handle.
 */
function openTestWorkspaceDb(coreDb: CoreDb): WorkspaceDb {
  const workspaceDb = openWorkspaceDb(coreDb.dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
  applyScopedMigrations(workspaceDb);
  return workspaceDb;
}

/** Dispatches the scheduler lease that authorizes one executor fixture. */
async function recordExecutorAttempt(
  coreDb: CoreDb,
  input: {
    readonly launchId: string;
    readonly packageSnapshotId: string;
    readonly sandboxBindingRef: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly workspaceId?: string;
    readonly requestId?: string;
    readonly turnInput?: string;
    readonly admittedAt?: string;
    readonly triggerActor?: ActorRef;
    readonly serverAdminTokenId?: string;
    readonly useConfiguredRuntimeTarget?: true;
  }
): Promise<void> {
  if (!input.useConfiguredRuntimeTarget) {
    await recordTestNativeRuntimeTarget(coreDb, 'runtime-target-test', {
      deploymentId: 'deployment_fake_executor',
      identityId: 'identity_fake_executor',
      allocationAt: '2026-07-15T00:00:00.000Z',
      readyAt: '2026-07-15T00:00:01.000Z',
    });
  }
  const entry = await createTestQueueEntry(coreDb, {
    backendId: 'nanohost',
    triggerActor: input.triggerActor ?? {
      kind: 'user',
      id: 'usr_00000000-0000-7000-8000-000000000001',
    },
    ...(input.serverAdminTokenId ? { serverAdminTokenId: input.serverAdminTokenId } : {}),
    profileRef: 'profile_worker',
    queueEntryId: `queue_${input.turnId}`,
    requestId: input.requestId ?? `request:${input.turnId}`,
    requestedAgentId: 'agent_codex_host',
    threadId: input.threadId,
    turnId: input.turnId,
    text: input.turnInput ?? 'Run governed worker',
    workspaceId: input.workspaceId ?? 'ws_00000000-0000-7000-8000-000000000001',
    now: () => input.admittedAt ?? '2026-07-15T00:00:01.000Z',
  });
  recordTestExecutionAttempt(coreDb, {
    entry,
    attemptId: testEntityId('attempt', `lease_${input.turnId}`),
    launchId: input.launchId,
    inputRef: input.packageSnapshotId,
    bindingRef: input.sandboxBindingRef,
    sessionCompatibilityKey: 'fixture-compatibility',
    now: () => input.admittedAt ?? '2026-07-15T00:00:02.000Z',
  });
}

/**
 * Supplies the precise owner handoff for tests whose external Worker is a model.
 * `completeModeledTurn`: `true` publishes a completed Native final; `'publish'` publishes the terminal
 * data of the case's own modeled `awaitWorkerCompletion` as the Native final, the deciding proof
 * production closeout requires. Use `'owner'` for cases that exercise first submission as well.
 */
async function createAdmittedModeledWorkerExecutor(
  options: WorkerGovernanceTurnExecutorOptions & { coreDb: CoreDb },
  completeModeledTurn: boolean | 'publish' = false,
  admission: 'retained' | 'owner' = 'retained'
) {
  const { coreDb } = options;
  const {
    value: { owner },
  } = await admitTestNativeEnvironmentForRoot(coreDb, createTestAgentSetup().manifest);
  const finals = new Map<string, string>();
  if (completeModeledTurn) {
    // A case may already spy on the transcript; extend its implementation instead of re-entering the spy.
    const current = options.backend.collectTranscript;
    const implementation =
      (vi.isMockFunction(current) ? current.getMockImplementation() : undefined) ??
      (vi.isMockFunction(current)
        ? (Object.getPrototypeOf(options.backend) as typeof options.backend).collectTranscript
        : current);
    const collect = (...args: Parameters<typeof current>) =>
      implementation.apply(options.backend, args);
    vi.spyOn(options.backend, 'collectTranscript').mockImplementation(async (...args) => {
      const transcript = await collect(...args);
      const final = finals.get(args[0]);
      if (!final) return transcript;
      return {
        ...transcript,
        eventsJsonl: [transcript.eventsJsonl?.trimEnd(), final, '']
          .filter((line) => line !== undefined)
          .join('\n'),
      };
    });
  }
  return new WorkerGovernanceTurnExecutor({
    ...options,
    readNanoHostEnvironment: owner.readSnapshot,
    commitNanoHostCloseout: owner.classifyRecovery,
    ...(completeModeledTurn
      ? {
          async awaitWorkerCompletion(pkg: AgentEnvironmentPackage, attemptId: string) {
            const original = readRetainedNanoHostSubmission(coreDb, attemptId);
            if (!original) throw new Error('Modeled completion has no original Core grant.');
            // The Worker reports the lineage of its original submission.
            const lineage = nanoHostWorkerLineage(original);
            const modeled =
              completeModeledTurn === 'publish'
                ? await options.awaitWorkerCompletion!(pkg, attemptId)
                : undefined;
            const acceptedAt = modeled?.acceptedAt ?? options.now?.() ?? new Date().toISOString();
            const terminalData = modeled
              ? {
                  status: modeled.status,
                  stopReason: modeled.stopReason,
                  ...(modeled.diagnostics ? { diagnostics: modeled.diagnostics } : {}),
                }
              : ({ status: 'completed', stopReason: 'completed' } as const);
            await owner.workerControlFinalStatus({
              lineage,
              sandboxBindingRef: original.lease.grant.bindingRef!,
              tokenHash: 'a'.repeat(64),
              payload: {
                terminalData,
                acceptedAt,
                eventAcceptedAt: acceptedAt,
                sequence: 1,
              },
            });
            const accepted = await readAdmittedNanoHostNamed(coreDb, 'nanohost.worker-final', [
              lineage,
            ]);
            if (!accepted) throw new Error('Modeled completion has no acknowledged Native final.');
            finals.set(
              pkg.snapshotId,
              JSON.stringify(
                buildWorkerCanonicalTerminalEventRecord({
                  lineage,
                  sequence: 1,
                  data: terminalData,
                })
              )
            );
            return accepted;
          },
        }
      : {}),
    async admitNanoHostSubmission({ attemptId, observedAt = new Date().toISOString() }) {
      const attempt = attempts.requireSchedulerExecutionAttempt(coreDb, attemptId);
      if (readRetainedNanoHostSubmission(coreDb, attemptId))
        return { state: 'inspect-original', attempt };
      const anchor = await readAdmittedBackendSession(coreDb, attemptId);
      if (!anchor || anchor.workspaceHandoffState !== 'complete')
        throw new Error('The modeled Worker has no exact admitted materialization.');
      const target = await owner.readRuntimeTarget(anchor.runtimeTargetId);
      if (target.state !== 'ready' || !target.value)
        throw new Error('The modeled Worker has no admitted RuntimeTarget.');
      if (admission === 'owner') {
        const decision = await owner.firstSubmission({ attemptId, observedAt });
        if (decision.state !== 'admitted-now') return decision;
      } else {
        const entry = requireSchedulerAdmissionEntry(coreDb, attempt.queueEntryId);
        const placement = {
          runtimeTargetId: target.value.targetId,
          identityId: target.value.identityId,
          deploymentId: anchor.deploymentId,
          physicalEpoch: anchor.originPhysicalEpoch,
          connectionGeneration: target.value.connectionGeneration,
          workspaceId: anchor.workspaceId,
          threadId: anchor.threadId,
          launchId: anchor.launchId,
        };
        retainPreparedTestNanoHostSubmission(coreDb, {
          admission: entry,
          attemptId,
          targetId: target.value.targetId,
          generation: String(target.value.connectionGeneration),
          observedAt,
          authorityRefs: [entry.queueEntryId, commandInputHash(placement)],
        });
      }
      await seedTestNanoHostWorkerLaunch(
        coreDb,
        attemptId,
        {
          launchId: anchor.launchId,
          packageSnapshotId: anchor.packageSnapshotId,
          workerControlTokenHash: 'a'.repeat(64),
          workerInferenceTokenHash: 'b'.repeat(64),
          workerCapabilityTokenHash: 'c'.repeat(64),
        },
        observedAt
      );
      return {
        state: 'admitted-now',
        attempt: attempts.requireSchedulerExecutionAttempt(coreDb, attemptId),
      };
    },
  });
}

/** Observes an accepted final before an injected closeout fault and replays its original owner. */
function observeAcceptedCloseoutFault(
  coreDb: CoreDb,
  store: FsStore,
  turnId: string,
  backend: FakeWorkerGovernanceBackend,
  executor: WorkerGovernanceTurnExecutor
) {
  const attemptId = testEntityId('attempt', `lease_${turnId}`);
  const readFinal = async () =>
    (await readAdmittedNanoHostNamed(coreDb, 'nanohost.core-final-readback', [attemptId, null]))
      .readback;
  const readAttempt = () => attempts.requireSchedulerExecutionAttempt(coreDb, attemptId);
  const readExclusions = (executionId: string) =>
    coreDb.sqlite
      .prepare('SELECT exclusion_refs_json FROM control_executions WHERE id = ?')
      .pluck()
      .get(executionId);
  const terminalEvents = () =>
    store.getTurnEvents(turnId).filter((event) => event.event === 'turn.completed');
  const captureOriginal = async () => {
    const final = await readFinal();
    if (final?.state !== 'settled') throw new Error('Closeout fault has no accepted final.');
    expect(final.terminalData).toMatchObject({ status: 'completed', stopReason: 'completed' });
    const executionId = final.grant.execution.executionId;
    const exclusions = readExclusions(executionId);
    expect(exclusions).toEqual(expect.any(String));
    expect(JSON.parse(String(exclusions)).length).toBeGreaterThan(0);
    return { final, attempt: readAttempt(), executionId, exclusions };
  };
  let original: Awaited<ReturnType<typeof captureOriginal>> | undefined;
  const modeledBackend: WorkerGovernanceBackend = backend;
  const transcript = vi.mocked(modeledBackend.collectTranscript);
  const collect = transcript.getMockImplementation()!;
  transcript.mockImplementation(async (...args) => {
    original ??= await captureOriginal();
    return collect(...args);
  });
  const requireOriginal = () => {
    if (!original) throw new Error('Closeout did not read the original accepted evidence.');
    return original;
  };

  return {
    async expectHeld() {
      const { final, attempt, executionId, exclusions } = requireOriginal();
      expect(await readFinal()).toEqual(final);
      expect(readAttempt()).toMatchObject({
        attemptId: attempt.attemptId,
        queueEntryId: attempt.queueEntryId,
        workspaceId: attempt.workspaceId,
        threadId: attempt.threadId,
        turnId: attempt.turnId,
        launchId: attempt.launchId,
        bindingRef: attempt.bindingRef,
        inputRef: attempt.inputRef,
        operationId: attempt.operationId,
        phase: 'closing',
        fenceRef: null,
      });
      expect(readExclusions(executionId)).toEqual(exclusions);
      expect(terminalEvents()).toHaveLength(0);
      expect(
        coreDb.sqlite
          .prepare(
            "SELECT COUNT(*) FROM control_execution_steps WHERE execution_id = ? AND step_id = 'worker-terminal-release' AND state = 'completed'"
          )
          .pluck()
          .get(executionId)
      ).toBe(0);
    },
    async retryAndReplay() {
      const { final } = requireOriginal();
      const pkg = backend.lastPackage;
      if (!pkg) throw new Error('Closeout fault has no retained package.');
      const resume = async () => {
        const session = await readAdmittedBackendSession(coreDb, attemptId);
        if (!session) throw new Error('Closeout retry lost the original backend session.');
        return executor.resumeAcceptedFinalStatus(store, pkg, session, final);
      };
      expect(backend.calls.filter((call) => call === 'cleanupSession')).toHaveLength(1);
      for (const _ of ['retry', 'replay']) {
        await expect(resume()).resolves.toBe('completed');
        expect(store.getTurnById(turnId)).toMatchObject({ status: 'completed' });
        expect(store.getTurnLineage(store.getTurnById(turnId))?.launchId).toBe(pkg.scope.launchId);
        expect(terminalEvents()).toEqual([
          expect.objectContaining({ data: expect.objectContaining({ stopReason: 'completed' }) }),
        ]);
        expect(backend.calls.filter((call) => call === 'cleanupSession')).toHaveLength(1);
      }
    },
  };
}

/** Starts one fixture Worker with a real admission and lease for its exact package lineage. */
async function startWithExecutorAttempt(
  coreDb: CoreDb,
  executor: WorkerGovernanceTurnExecutor,
  store: FsStore,
  turn: ReturnType<FsStore['getTurnById']>,
  launchId: string,
  admittedAt: string,
  input: string,
  context: NonNullable<Parameters<WorkerGovernanceTurnExecutor['startTurn']>[3]>
): Promise<void> {
  const sandboxBindingRef = `lease-binding:${turn.id}`;
  await recordExecutorAttempt(coreDb, {
    admittedAt,
    launchId,
    packageSnapshotId: `aepsnap_${turn.id}_${launchId}`,
    sandboxBindingRef,
    threadId: turn.threadId,
    turnId: turn.id,
    triggerActor: context.triggerActor ?? turn.triggerActor,
    workspaceId: workspaceIdForOwner(turn.owner),
    requestId: context.requestId,
    turnInput: input,
  });
  return executor.startTurn(store, turn.id, input, {
    ...context,
    launchId,
    attemptId: testEntityId('attempt', `lease_${turn.id}`),
    sandboxBindingRef,
  });
}

/**
 * Runs one Git command in a temporary test repository.
 *
 * @param cwd Repository working directory.
 * @param args Fixed Git arguments.
 * @returns Captured stdout.
 */
function runTestGit(cwd: string, args: readonly string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

/** Builds original command facts for the fixture's single native Turn admission. */
function turnStartFixtureReceipt(
  requestId: string,
  scope: IdempotentCommandReceipt['scope'],
  inputHash: string
): IdempotentCommandReceipt {
  const createdAt = new Date().toISOString();
  return {
    key: commandRequestKey('turn.start', requestId, scope),
    command: 'turn.start',
    requestId,
    scope,
    inputHash,
    responseKind: 'turn',
    createdAt,
    expiresAt: commandRequestExpiresAt(createdAt),
  };
}

/**
 * Creates one worker turn with an explicit test-manifest agent assignment.
 *
 * @param store Store that owns the turn.
 * @param workspaceId Workspace that owns the turn.
 * @param threadId Thread that owns the turn.
 * @param input User-facing turn input.
 * @param turnId Optional exact Turn identity.
 * @param commandReceipt Original receipt committed with this Turn admission.
 * @returns Persisted turn with its exact agent assignment.
 */
async function createAssignedTurn(
  store: FsStore,
  workspaceId: string,
  threadId: string,
  input: string,
  turnId?: string,
  commandReceipt?: IdempotentCommandReceipt,
  sourceRequestId?: string,
  /** Frozen T1: a sandbox-admitted Worker Turn stays Queued until its T1 commit. */
  queued = false
) {
  if (sourceRequestId) {
    if (commandReceipt) throw new Error('The original command owner creates its receipt.');
    const { turn } = await createNativeCommandTurn(
      store,
      { requestId: sourceRequestId, agentId: 'agent_codex_host' },
      workspaceId,
      threadId,
      input,
      { kind: 'user', id: LOCAL_USER_ID },
      null,
      { ...(turnId ? { turnId } : {}) }
    );
    return turn;
  }
  const turn = await store.createTurn(
    workspaceId,
    threadId,
    input,
    {
      kind: 'user',
      id: 'usr_00000000-0000-7000-8000-000000000001',
    },
    null,
    {
      ...(turnId ? { turnId } : {}),
      ...(queued
        ? {
            status: 'pending' as const,
            agentId: 'agent_codex_host',
            executorKind: 'worker' as const,
          }
        : {}),
      ...(commandReceipt
        ? {
            commandReceipt,
            triggerSource: { kind: 'user-input' as const, summary: 'Direct Worker input.' },
            ...(!turnId
              ? {
                  turnId: deriveEntityId('tu', [
                    JSON.stringify({ kind: 'user', id: LOCAL_USER_ID }),
                    workspaceId,
                    threadId,
                    commandReceipt.requestId,
                    null,
                  ]),
                }
              : {}),
          }
        : {}),
    }
  );
  if (queued) return turn;
  return await store.updateTurn(turn.id, {
    agentId: 'agent_codex_host',
  });
}

function _releasedFixtureVolume(
  coreDb: CoreDb,
  target: AdmittedWorkerStorageAttachment['target'],
  launchId: string,
  threadId: string
) {
  const sandboxRuntimeId = testEntityId('sbxi', launchId);
  const runtime = {
    adapterId: 'codex',
    adapterVersion: '0.153.4',
    harnessBindingRef: `harness-binding:${sandboxRuntimeId}`,
    harnessCompatibilityKey: 'd'.repeat(64),
    harnessInstanceId: `harness:${sandboxRuntimeId}`,
    imageDigest: `sha256:${'b'.repeat(64)}`,
    originPhysicalEpoch: target.physicalEpoch!,
    sandboxBindingRef: `binding:${sandboxRuntimeId}`,
    sandboxCompatibilityKey: 'a'.repeat(64),
    sandboxIntegrationBindingRef: `integration:${sandboxRuntimeId}`,
    sandboxRuntimeId,
    runtimeTargetId: target.targetId,
    timestamp: new Date().toISOString(),
  };
  return sandboxFixture(coreDb)('released', {
    runtime,
    volume: {
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      threadId,
      responsibleUserId: LOCAL_USER_ID,
      launchId,
      layout: {
        family: 'openkit-worker',
        version: '1',
        uid: 1000,
        gid: 1000,
        workingDirectory: '/tmp/openkit-bootstrap',
        platform: { architecture: 'amd64', os: 'linux' },
        targets: [{ target: '/sandbox' }, { target: '/workspace' }],
      },
    },
  });
}

/** Binds the historical reservation fixture to a real, undispatched Core preparation. */
async function _prepareFixtureStorageAttachment(
  coreDb: CoreDb,
  owner: Pick<NanoHostOwnerBinding, 'readSnapshot' | 'writeStorageAttachment'>,
  target: AdmittedWorkerStorageAttachment['target'],
  name: string
) {
  const entry = await createTestQueueEntry(coreDb, {
    backendId: 'nanohost',
    queueEntryId: `queue_fixture_${name}`,
    threadId: 'th_00000000-0000-7000-8000-000000000001',
    turnId: testEntityId('tu', `tu_fixture_${name}`),
    workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    text: 'Prepare the modeled retained-storage association.',
    triggerActor: { kind: 'user', id: LOCAL_USER_ID },
    requestedAgentId: 'agent_codex_host',
  });
  const { attemptId } = attempts.createSchedulerExecutionAttempt(coreDb, {
    entry,
    preparationInput: { admission: entry },
  });
  return {
    attemptId,
    target,
    readSnapshot: owner.readSnapshot,
    write: owner.writeStorageAttachment,
    authorizeContributor: () => true,
    expectedAttempt: { expectedAttemptBackendId: 'nanohost' },
  } satisfies AdmittedWorkerStorageAttachment;
}

async function _closeModeledParticipantAttempt(coreDb: CoreDb, turnId: string) {
  const attemptId = testEntityId('attempt', turnId);
  const operation = attempts.recordSchedulerExecutionOperation(coreDb, {
    attemptId,
    operationId: `submit:${turnId}`,
    submission: true,
  });
  attempts.acceptSchedulerExecutionObservation(coreDb, {
    ...attempts.schedulerExecutionCorrelation(operation),
    disposition: 'accepted',
    execution: 'pending',
    fenceRef: null,
    outcomeRef: null,
  });
  const closing = attempts.markSchedulerExecutionAttemptClosing(coreDb, {
    attemptId,
    cause: 'turn-completed',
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
  const released = await new FakeWorkerGovernanceBackend().release({ ...correlation, proof });
  attempts.closeSchedulerExecutionAttemptWithFence(coreDb, {
    correlation,
    proof,
    fenceRef: released.fenceRef!,
  });
}

/** A Workspace run becomes a native resume source only after its conditional report. */
async function recordEarlierWorkerRun(
  coreDb: CoreDb,
  store: FsStore,
  launchId: string,
  options: {
    digest?: string | null | false;
    createdAt?: string;
    threadId?: string;
    storage?: { storageRef: string; workSlotRef: string; attachmentGeneration?: number };
  } = {}
) {
  const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
  const threadId = options.threadId ?? 'th_00000000-0000-7000-8000-000000000001';
  const actor = { kind: 'user' as const, id: LOCAL_USER_ID };
  const turnInput = 'Earlier native conversation';
  const turn = await store.createTurn(workspaceId, threadId, turnInput, actor, null, {
    agentId: 'agent_codex_host',
    executorKind: 'worker',
    status: 'pending',
    ...(options.createdAt ? { startedAt: options.createdAt } : {}),
  });
  const environmentPackage = await resolveAgentEnvironmentPackage({
    coreDb,
    captureCoverage: { scope: 'server', value: 'off' },
    agentSetup: createTestAgentSetup(),
    launchId: launchId,
    backend: { kind: 'openshell' },
    createdAt: turn.startedAt!,
    triggerActor: actor,
    turn,
    turnInput,
    workspaceCwd: null,
    workspaceRoots: [],
  });
  const db = openTestWorkspaceDb(coreDb);
  try {
    await snapshotLedger.recordAgentEnvironmentPackageSnapshot(db, {
      environmentPackage,
      createdAt: turn.startedAt!,
    });
    const retainedStorage = {
      storageRef: 'wst_00000000-0000-7ac8-9f6c-13552db6aa87',
      workSlotRef: workerStorageDefaultWorkSlotRef(workspaceId, threadId),
      attachmentGeneration: 1,
      ...options.storage,
    };
    if (options.digest !== false) {
      const run = admitTestThreadRun(db, threadId, turn.id, launchId, {
        harnessKind: 'codex',
        attemptId: testEntityId('attempt', turn.id),
        environmentPackageSnapshotId: environmentPackage.snapshotId,
        retainedStorage,
      });
      if (options.digest) run.report(options.digest);
      run.finish();
    }
    return {
      workspaceId,
      threadId,
      turnId: turn.id,
      launchId,
      environmentPackage,
      retainedStorage,
    };
  } finally {
    db.sqlite.close();
  }
}
function reportedLaunch(coreDb: CoreDb, threadId: string) {
  const db = openTestWorkspaceDb(coreDb);
  try {
    return readThreadResumeProof(db.sqlite, db.workspaceId, threadId);
  } finally {
    db.sqlite.close();
  }
}
function originalRun(
  coreDb: CoreDb,
  turn: Pick<ReturnType<FsStore['getTurnById']>, 'id' | 'threadId'>
) {
  const db = openTestWorkspaceDb(coreDb);
  try {
    return readTurnSandboxRun(db.sqlite, {
      workspaceId: db.workspaceId,
      threadId: turn.threadId,
      turnId: turn.id,
    });
  } finally {
    db.sqlite.close();
  }
}

/**
 * Derives the expected Task worker Turn identity from one complete command scope.
 *
 * @param command Direct or Chat-subordinate Task command discriminator.
 * @param actorId Authenticated actor identity.
 * @param workspaceId Owning Workspace identity.
 * @param threadId Owning Thread identity.
 * @param requestId Outer command request identity.
 * @returns Deterministic Task worker Turn identity.
 */
function expectedTaskModeTurnId(
  command: 'conversation.submit.task' | 'task.start',
  actorId: string,
  workspaceId: string,
  threadId: string,
  requestId: string
): string {
  if (command === 'task.start') {
    return deriveEntityId('tu', { command, actorId, workspaceId, threadId, requestId });
  }
  const actor = { kind: 'user' as const, id: actorId };
  const receivingThreadId = conversationTaskThreadId(actor, workspaceId, threadId, requestId);
  return conversationTaskTurnId(actor, workspaceId, threadId, receivingThreadId, requestId);
}
/** Publishes ordinary Worker input with its native command cause, context checkpoint and Knowledge. */
async function createWorkerContextExecutorFixture(
  name: string,
  options: {
    /** Publishes the preceding question through its native owner before this receiving Turn exists. */
    readonly prepareThread?: (store: FsStore, threadId: string) => Promise<void>;
    readonly captureValue?: 'on' | 'off';
    readonly attemptAdmittedAt?: string;
    /** Exact owner-produced Artifact selected before admission and package preparation. */
    readonly selectedArtifact?: { readonly id: string; readonly artifactVersion: number };
    /** Native outcome and turn.start delivery have no Task checkpoint to prepare. */
    readonly prepareTaskCheckpoint?: boolean;
    readonly materialContent?: string;
    readonly materialSensitivity?: 'public' | 'internal' | 'restricted';
    readonly knowledge?: Parameters<typeof seedDemoWorkspace>[2];
    readonly maxContextTokens?: number;
    readonly retrievalTraceOwner?: 'thread-before-turn' | 'turn';
    /** The caller publishes its own Knowledge and binds its selected trace before launch. */
    readonly skipInitialKnowledgeSelection?: boolean;
    readonly useConfiguredRuntimeTarget?: true;
    readonly turnId?: string;
    readonly originatingThreadId?: string;
    readonly workerRequest?: string;
    /** Original turn.start input whose replay is exercised after native admission. */
    readonly turnStartReceipt?: { readonly input: string; readonly profileId: string };
    /** Creates the Turn Queued for the sandbox admission path (T1 makes it Running). */
    readonly queuedTurn?: boolean;
  } = {}
) {
  const dataRoot = mkdtempSync(join(tmpdir(), `openkit-governance-context-${name}-`));
  const coreDb = openCoreDb(dataRoot);
  applyMigrations(coreDb);
  // These Context Package scenarios own Demo only; keep its real publisher, not Quick Chat.
  ensureLocalUser(coreDb);
  const store = new FsStore({ dataRoot });
  await seedDemoWorkspace(store, LOCAL_USER_ID, options.knowledge);
  if (options.captureValue)
    store.setLiveCaptureCoverage({ scope: 'server', value: options.captureValue });
  recordWorkspaceOwnerMembership({
    coreDb,
    ownerUserId: LOCAL_USER_ID,
    workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
  });
  const requestId = '00000000-0000-4000-8000-000000000270';
  const threadId = options.originatingThreadId
    ? conversationTaskThreadId(
        { kind: 'user', id: LOCAL_USER_ID },
        'ws_00000000-0000-7000-8000-000000000001',
        options.originatingThreadId,
        requestId
      )
    : 'th_00000000-0000-7000-8000-000000000001';
  if (options.originatingThreadId) {
    await store.createThread(
      'ws_00000000-0000-7000-8000-000000000001',
      'Receiving Task',
      threadId,
      'conversation',
      {
        visibility: 'workspace',
        threadSource: 'worker',
        parentThreadId: options.originatingThreadId,
      }
    );
  }

  const retrievalTraceId = 'krt_0190f4c8-0000-7000-8000-000000000397';
  const retrievalTraceOwner = options.retrievalTraceOwner ?? 'turn';
  if (retrievalTraceOwner === 'thread-before-turn' && !options.skipInitialKnowledgeSelection) {
    await retrieveWorkspaceKnowledge({
      access: {
        actor: { kind: 'user', id: LOCAL_USER_ID },
        coreDb,
        outputThreadId: threadId,
        store,
      },
      caller: 'task-mode',
      dataRoot,
      limit: 5,
      pinnedReferences: [],
      query: 'Prepare worker context',
      traceId: retrievalTraceId,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
  }
  await options.prepareThread?.(store, threadId);
  const turn = await createAssignedTurn(
    store,
    'ws_00000000-0000-7000-8000-000000000001',
    threadId,
    'Prepare worker context',
    options.turnId,
    options.turnStartReceipt
      ? turnStartFixtureReceipt(
          requestId,
          { workspaceId: 'ws_00000000-0000-7000-8000-000000000001', threadId },
          commandInputHash({
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
            threadId,
            requestId,
            input: options.turnStartReceipt.input,
            profileId: options.turnStartReceipt.profileId,
          })
        )
      : !options.turnId && !options.originatingThreadId
        ? turnStartFixtureReceipt(
            requestId,
            { workspaceId: 'ws_00000000-0000-7000-8000-000000000001', threadId },
            commandInputHash({
              workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
              threadId,
              requestId,
              input: 'Prepare worker context',
              profileId: 'profile_worker',
            })
          )
        : undefined,
    undefined,
    options.queuedTurn
  );
  const contextItemId = testEntityId('it', `it_context_${name}`);
  const maxContextTokens = options.maxContextTokens ?? 12000;
  const workerRequest =
    options.workerRequest ??
    JSON.stringify({
      schemaVersion: 1,
      objective: 'Prepare the accepted worker context.',
      acceptanceCriteria: ['The requested context is available.'],
      contextRefs: [
        { kind: 'item', id: contextItemId },
        ...(options.selectedArtifact ? [{ kind: 'artifact', ...options.selectedArtifact }] : []),
      ],
      resources: [],
      expectedArtifacts: [],
      constraints: { maxContextTokens, maxWorkerIterations: 1 },
      verification: [{ kind: 'manual', description: 'Inspect the worker context.' }],
      reviewPolicy: {
        required: true,
        reviewers: ['human'],
        instructions: 'Review the accepted context.',
      },
      escalationConditions: [],
      reviewContext: null,
    });
  await store.createItem({
    completedAt: turn.startedAt,
    createdAt: turn.startedAt ?? new Date().toISOString(),
    id: contextItemId,
    status: 'completed',
    text: 'Existing Thread context.',
    threadId: turn.threadId,
    turnId: turn.id,
    type: 'assistant-message',
    owner: { kind: 'workspace', workspaceId: workspaceIdForOwner(turn.owner) },
  });
  const launchId = testEntityId('launch', `as_context_${name}`);
  const sandboxBindingRef = `lease-binding:context-${name}`;
  await recordExecutorAttempt(coreDb, {
    admittedAt: options.attemptAdmittedAt ?? new Date().toISOString(),
    launchId,
    packageSnapshotId: `aepsnap_${turn.id}_${launchId}`,
    requestId,
    sandboxBindingRef,
    threadId: turn.threadId,
    turnId: turn.id,
    turnInput: workerRequest,
    ...(options.useConfiguredRuntimeTarget ? { useConfiguredRuntimeTarget: true } : {}),
  });
  const retrievalTraceRef = {
    scopeId:
      retrievalTraceOwner === 'thread-before-turn'
        ? `retrieval-trace/thread/${workspaceIdForOwner(turn.owner)}/${turn.threadId}`
        : `retrieval-trace/turn/${workspaceIdForOwner(turn.owner)}/${turn.threadId}/${turn.id}`,
    objectId: retrievalTraceId,
  };
  if (retrievalTraceOwner === 'turn' && !options.skipInitialKnowledgeSelection) {
    await retrieveWorkspaceKnowledge({
      access: {
        actor: turn.triggerActor,
        coreDb,
        outputThreadId: turn.threadId,
        outputTurnId: turn.id,
        store,
      },
      caller: 'task-mode',
      dataRoot,
      limit: 5,
      pinnedReferences: [],
      query: 'Prepare worker context',
      traceId: retrievalTraceId,
      workspaceId: workspaceIdForOwner(turn.owner),
    });
  }
  const workspaceDb = openTestWorkspaceDb(coreDb);
  if (options.prepareTaskCheckpoint !== false)
    await upsertWorkerCheckpoint(workspaceDb, {
      goalId: null,
      taskId: null,
      iteration: 0,
      requestId,
      requestInputHash: commandInputHash({}),
      stage: 'preparing',
      threadId: turn.threadId,
      turnId: turn.id,
      workspaceId: workspaceIdForOwner(turn.owner),
      diagnosticsSummary: createWorkerCheckpointContextDiagnostics({
        contextDigest: commandInputHash(workerRequest),
        contextRefs: [{ kind: 'item', id: contextItemId }],
        knowledgeSelectionInput:
          options.workerRequest || options.skipInitialKnowledgeSelection
            ? null
            : { retrievalTraceRef },
        repositoryResourceId: 'repo_default',
      }),
    });
  const materialContent = options.materialContent ?? '# Exact queued context\n';
  const materialContentDigest = turnRuntimeSha256(Buffer.from(materialContent, 'utf8'));
  const material = createWorkspaceMaterial(workspaceDb, {
    acceptedAt: '2026-07-18T01:00:00.000Z',
    actor: { kind: 'user', id: LOCAL_USER_ID },
    kind: 'markdown',
    requestId: `request_create_context_${name}`,
    sensitivity: options.materialSensitivity ?? 'internal',
    title: 'Context material',
  });
  const revision = saveWorkspaceMaterialRevision(workspaceDb, {
    acceptedAt: '2026-07-18T01:00:01.000Z',
    actor: { kind: 'user', id: LOCAL_USER_ID },
    content: materialContent,
    contentDigest: materialContentDigest,
    expectedRevisionId: null,
    materialId: material.materialId,
    requestId: `request_save_context_${name}`,
  });
  bindThreadMaterial(workspaceDb, {
    acceptedAt: '2026-07-18T01:00:02.000Z',
    expectedBindingState: 'not_bound',
    materialId: material.materialId,
    requestId: `request_bind_context_${name}`,
    threadId: turn.threadId,
  });
  const queuedMaterial = selectQueuedThreadMaterialRevision(workspaceDb, turn.threadId);
  workspaceDb.sqlite.close();
  const packageRoot = join(
    dataRoot,
    'workspaces',
    workspaceIdForOwner(turn.owner),
    'threads',
    turn.threadId,
    'turns',
    turn.id,
    'context-package'
  );
  return {
    launchId,
    contextItemId,
    coreDb,
    get notebook() {
      return readTestWorkspaceNotebookSelection(dataRoot, workspaceIdForOwner(turn.owner)).notebook;
    },
    material,
    materialContentDigest,
    packageRoot,
    queuedMaterial,
    requestId,
    retrievalTraceRef,
    revision,
    sandboxBindingRef,
    store,
    tracePath: `${packageRoot}.json`,
    turn,
    workerRequest,
  };
}

it.each(['ordinary', 'task', 'unresolved', 'contradictory'] as const)(
  'classifies Worker context from its native Turn cause (%s)',
  async (cause) => {
    const turnId =
      cause === 'ordinary'
        ? undefined
        : cause === 'task' || cause === 'contradictory'
          ? expectedTaskModeTurnId(
              'task.start',
              LOCAL_USER_ID,
              'ws_00000000-0000-7000-8000-000000000001',
              'th_00000000-0000-7000-8000-000000000001',
              '00000000-0000-4000-8000-000000000270'
            )
          : allocateEntityId('tu');
    const fixture = await createWorkerContextExecutorFixture(`native-cause-${cause}`, {
      ...(turnId ? { turnId } : {}),
      ...(cause === 'contradictory'
        ? { turnStartReceipt: { input: 'Prepare worker context', profileId: 'profile_worker' } }
        : {}),
    });
    const db = openTestWorkspaceDb(fixture.coreDb);
    const lineage = {
      workspaceId: workspaceIdForOwner(fixture.turn.owner),
      threadId: fixture.turn.threadId,
      turnId: fixture.turn.id,
      launchId: fixture.launchId,
      packageSnapshotId: `aepsnap_${fixture.turn.id}_${fixture.launchId}`,
    };
    try {
      const input = { coreDb: fixture.coreDb, db, lineage };
      if (cause === 'ordinary') {
        expect(
          getWorkerCheckpoint(db, lineage.workspaceId, lineage.threadId, lineage.turnId)
        ).not.toBeNull();
        expect(readGoalTaskPolicyContext({ ...input, store: fixture.store })).toBeNull();
        // Receipt retention is not the lifetime of this native ordinary Turn's cause.
        vi.setSystemTime(new Date(Date.now() + 8 * 24 * 60 * 60 * 1000));
        try {
          expect(readGoalTaskPolicyContext({ ...input, store: fixture.store })).toBeNull();
        } finally {
          vi.useRealTimers();
        }
      } else {
        if (cause === 'task') expect(requiredTaskTurn(input)?.turnId).toBe(lineage.turnId);
        if (cause === 'contradictory') expect(() => requiredTaskTurn(input)).toThrow();
        expect(() => readGoalTaskPolicyContext({ ...input, store: fixture.store })).toThrow(
          'Goal Task Policy context requires current exact owner facts.'
        );
      }
    } finally {
      db.sqlite.close();
      fixture.coreDb.sqlite.close();
    }
  }
);

/**
 * Prepares one direct-Task-shaped S39 checkpoint under an explicit Turn identity.
 *
 * @param name Stable isolated fixture suffix.
 * @param turnId Exact Turn identity presented to S39.
 * @returns Prepared Context Package state when S39 accepts the identity.
 */
async function prepareNullKnowledgeTaskContext(name: string, turnId: string) {
  const fixture = await createWorkerContextExecutorFixture(name, {
    turnId,
    originatingThreadId: 'th_00000000-0000-7000-8000-000000000001',
  });
  const workspaceDb = openTestWorkspaceDb(fixture.coreDb);
  const checkpoint = getWorkerCheckpoint(
    workspaceDb,
    workspaceIdForOwner(fixture.turn.owner),
    fixture.turn.threadId,
    fixture.turn.id
  )!;
  await upsertWorkerCheckpoint(workspaceDb, {
    diagnosticsSummary: null,
    goalId: null,
    iteration: checkpoint.iteration,
    requestId: checkpoint.requestId,
    requestInputHash: checkpoint.requestInputHash,
    stage: 'preparing',
    taskId: null,
    threadId: fixture.turn.threadId,
    turnId: fixture.turn.id,
    workspaceId: workspaceIdForOwner(fixture.turn.owner),
  });

  try {
    return await prepareWorkerTurnContextPackage(
      fixture.coreDb,
      workspaceDb,
      fixture.store,
      getWorkerCheckpoint(
        workspaceDb,
        workspaceIdForOwner(fixture.turn.owner),
        fixture.turn.threadId,
        fixture.turn.id
      )!,
      {
        launchId: testEntityId('launch', 'launch_00000000-0000-77fe-a8c9-41ee91fa0b94'),
        requestId: fixture.requestId,
        threadId: fixture.turn.threadId,
        turnId: fixture.turn.id,
        workerRequest: fixture.workerRequest,
        workspaceId: workspaceIdForOwner(fixture.turn.owner),
      },
      new FileStorageAdmission(fixture.coreDb.dataRoot, () => 0n)
    );
  } finally {
    workspaceDb.sqlite.close();
    fixture.coreDb.sqlite.close();
  }
}

/**
 * Creates one isolated workspace-change ingress fixture with trusted lineage records.
 *
 * @param name Stable test-case slug used for ids and temporary roots.
 * @param strategy Workspace synchronization strategy emitted by the worker.
 * @returns Ingress dependencies and a valid baseline worker change record.
 */
async function createWorkspaceChangeIngressFixture(name: string, strategy: 'git' | 'filesystem') {
  const timestamp = '2026-07-11T00:00:00.000Z';
  const requestId = '00000000-0000-4000-8000-000000000260';
  const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
  const resourceId = 'repo';
  const reviewId = `swr_ingress_${name}`;
  const changeSetId = `wcs_ingress_${name}`;
  const inputSnapshotId = `wis_ingress_${name}`;
  const materializationRecordId = `wmr_ingress_${name}`;
  const repositoryPath = mkdtempSync(join(tmpdir(), `openkit-ingress-${name}-repository-`));
  const stagingRootPath = mkdtempSync(join(tmpdir(), `openkit-ingress-${name}-staging-`));
  const targetRootPath = mkdtempSync(join(tmpdir(), `openkit-ingress-${name}-target-`));
  const dataRoot = mkdtempSync(join(tmpdir(), `openkit-ingress-${name}-data-`));

  runTestGit(repositoryPath, ['init', '-b', 'main']);
  runTestGit(repositoryPath, ['config', 'user.email', 'repository@example.invalid']);
  runTestGit(repositoryPath, ['config', 'user.name', 'Repository User']);
  writeFileSync(join(repositoryPath, 'README.md'), '# Demo\n', 'utf8');
  runTestGit(repositoryPath, ['add', 'README.md']);
  runTestGit(repositoryPath, ['commit', '-m', 'initial']);
  const baseCommit = runTestGit(repositoryPath, ['rev-parse', 'HEAD']).trim();
  writeFileSync(join(repositoryPath, 'README.md'), '# Demo\n\nReviewed.\n', 'utf8');
  const patchText = runTestGit(repositoryPath, [
    'diff',
    '--binary',
    '--no-ext-diff',
    '--',
    'README.md',
  ]);
  writeFileSync(join(repositoryPath, 'README.md'), '# Demo\n', 'utf8');
  const patchDigest = `sha256:${createHash('sha256').update(patchText).digest('hex')}`;
  const beforeDigest = `sha256:${'1'.repeat(64)}`;
  const afterDigest = `sha256:${'2'.repeat(64)}`;
  const workspaceDb = openWorkspaceDb(dataRoot, workspaceId);
  applyScopedMigrations(workspaceDb);

  const storeDataRoot = mkdtempSync(join(tmpdir(), `openkit-ingress-${name}-store-`));
  const store = await createDemoStore({ dataRoot: storeDataRoot });
  const turn = await createAssignedTurn(
    store,
    workspaceId,
    'th_00000000-0000-7000-8000-000000000001',
    `Validate ${name}`
  );
  const executor = new WorkerGovernanceTurnExecutor({
    backend: new FakeWorkerGovernanceBackend(),
    createLaunchId: () => testEntityId('launch', `as_ingress_${name}`),
    environmentBackend: {
      kind: 'openshell',
    },
    now: () => timestamp,
  });
  const environmentPackage = {
    agent: { agentId: turn.agentId },
    scope: {
      launchId: testEntityId('launch', `as_ingress_${name}`),
      triggerActor: turn.triggerActor,
      requestId,
      threadId: turn.threadId,
      turnId: turn.id,
      workspaceId,
    },
  } as AgentEnvironmentPackage;
  const version =
    strategy === 'git'
      ? { commit: baseCommit, contentDigest: null }
      : { commit: null, contentDigest: beforeDigest };
  const inputSnapshot = {
    backend: { capabilitySummary: [], kind: 'openshell', label: 'OpenShell worker backend' },
    base: version,
    createdAt: timestamp,
    generatedFiles: [],
    id: inputSnapshotId,
    ignoredPaths: [],
    pathScope: [resourceId],
    resourceId,
    resourceKind: strategy === 'git' ? 'git_repository' : 'filesystem',
    strategy,
    workspaceId,
    writableRoots: [resourceId],
  } satisfies WorkspaceInputSnapshot;
  const materializationRecord = {
    backendKind: 'openshell',
    base: version,
    createdAt: timestamp,
    id: materializationRecordId,
    inputSnapshotId,
    materializedRootRef: `/workspace/${resourceId}`,
    policyDigest: `sha256:${'3'.repeat(64)}`,
    readinessEvidence: [],
    strategy,
    workerSessionId: `session_ingress_${name}`,
    workspaceId,
  } satisfies WorkspaceMaterializationRecord;
  const record = {
    changeSet: {
      artifactIds: [],
      base: version,
      bundle: null,
      changedPaths: [{ binary: false, path: 'README.md', status: 'modified' }],
      createdAt: timestamp,
      evidenceRefs: [{ kind: 'worker', ref: turn.id }],
      head:
        strategy === 'git'
          ? { commit: 'f'.repeat(baseCommit.length), contentDigest: null }
          : { commit: null, contentDigest: afterDigest },
      id: changeSetId,
      inputSnapshotId,
      materializationRecordId,
      patch:
        strategy === 'git'
          ? {
              bytes: Buffer.byteLength(patchText, 'utf8'),
              digest: patchDigest,
              ref: 'worker-session://workspace.patch',
            }
          : null,
      redaction: { notes: [], status: 'no-sensitive-content-found' },
      resourceId,
      strategy,
      workspaceId,
    },
    filesystemApply:
      strategy === 'filesystem'
        ? {
            before: {
              contentDigest: beforeDigest,
              createdAt: timestamp,
              entries: [],
              resourceId,
              workspaceId,
            },
            stagingRootPath,
            targetRootPath,
          }
        : null,
    patchPayload:
      strategy === 'git'
        ? {
            bytes: Buffer.byteLength(patchText, 'utf8'),
            digest: patchDigest,
            mediaType: 'text/x-diff',
            text: patchText,
          }
        : null,
    review: {
      actionCenterRowId: `workspace-review:${reviewId}`,
      changeSetId,
      createdAt: timestamp,
      diffSummary: { additions: 1, deletions: 0, filesChanged: 1 },
      id: reviewId,
      riskSummary: 'One changed path staged for human review.',
      staging:
        strategy === 'git'
          ? {
              branch: `openkit/review/${reviewId}`,
              ref: `staging://workspace/${changeSetId}`,
              strategy: 'git_worktree',
            }
          : {
              branch: null,
              ref: `filesystem-staging://${reviewId}`,
              strategy: 'filesystem_staging',
            },
      status: 'pending',
      updatedAt: timestamp,
      validation: [],
      workspaceId,
    },
  } satisfies WorkerGovernanceWorkspaceChangeRecord;

  return {
    artifactId: deriveEntityId('ar', ['workspace_changes', turn.id, reviewId]),
    environmentPackage,
    executor,
    inputSnapshot,
    materializationRecord,
    record,
    repositoryPath,
    requestId,
    reviewBranchRef: `refs/heads/openkit/review/${reviewId}`,
    reviewId,
    store,
    storeDataRoot,
    timestamp,
    workspaceDb,
    workspaceId,
  };
}

/**
 * Invokes the executor's workspace-change ingress boundary with explicit trusted lineage.
 *
 * @param fixture Isolated ingress fixture.
 * @param record Worker-emitted change record to validate.
 * @param inputStrategy Optional trusted input strategy override.
 * @param materializationStrategy Optional trusted materialization strategy override.
 * @returns Promise settled after validation and any accepted persistence.
 */
async function ingestWorkspaceChangeFixture(
  fixture: ReturnType<typeof createWorkspaceChangeIngressFixture>,
  record: WorkerGovernanceWorkspaceChangeRecord,
  inputStrategy?: 'git' | 'filesystem',
  materializationStrategy?: 'git' | 'filesystem'
): Promise<void> {
  recordTestWorkspaceReviewMaterialization(fixture.workspaceDb, {
    artifactId: fixture.artifactId,
    ...record,
  });
  const executor = fixture.executor as unknown as {
    createWorkspaceChangeArtifacts(
      store: FsStore,
      environmentPackage: AgentEnvironmentPackage,
      records: readonly WorkerGovernanceWorkspaceChangeRecord[],
      workspaceDb: WorkspaceDb | null,
      inputSnapshots: readonly WorkspaceInputSnapshot[],
      materializationRecords: readonly WorkspaceMaterializationRecord[],
      recordedAt: string
    ): Promise<void>;
  };

  await executor.createWorkspaceChangeArtifacts(
    fixture.store,
    fixture.environmentPackage,
    [record],
    fixture.workspaceDb,
    [{ ...fixture.inputSnapshot, strategy: inputStrategy ?? fixture.inputSnapshot.strategy }],
    [
      {
        ...fixture.materializationRecord,
        strategy: materializationStrategy ?? fixture.materializationRecord.strategy,
      },
    ],
    fixture.timestamp
  );
}

/**
 * Checks whether one exact Git reference exists in a test repository.
 *
 * @param repositoryPath Test repository path.
 * @param reference Exact full Git reference.
 * @returns True only when the reference exists.
 */
function testGitRefExists(repositoryPath: string, reference: string): boolean {
  try {
    runTestGit(repositoryPath, ['show-ref', '--verify', '--quiet', reference]);
    return true;
  } catch {
    return false;
  }
}

/** Observes the Core attempt phase without projecting the retired grant or physical accounting. */
function _observeExecutionAttempts(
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

/** Supplies a supported, credential-free remote source for lifecycle fixtures that need a workspace input. */
function remoteGitInputFixture() {
  const commit = 'a'.repeat(40);
  return {
    workspaceRoots: [
      {
        id: 'repo',
        access: 'read-write' as const,
        sourceKind: 'remote-git' as const,
        sourceCommit: commit,
        workerPath: '/workspace/openkit',
      },
    ],
    workspaceSourceRefs: { repo: 'repo' },
    workspaceDataSourceCatalog: {
      schemaVersion: 1 as const,
      sources: [
        {
          id: 'repo',
          displayName: 'Repository',
          kind: 'git' as const,
          locator: { commit, url: 'https://example.invalid/repo.git' },
          access: 'read-write' as const,
          allowedSlotKinds: ['worktree' as const],
          sensitivity: 'internal' as const,
          status: 'active' as const,
        },
      ],
    },
  };
}

/** The Boot recovery selection when this fixture root holds an admitted NanoHost opening. */
/** Adapts a carriage-shaped effect implementation into the object exchange surface that
 * production now drives: each image object call is translated back into the recorded
 * effect-shaped request so the controlled-refusal injections and exact-call assertions
 * stay exact. Sandbox and storage object methods carry explicit refusals. */
function _objectExchangeDispatchFromEffect(
  effectImpl: (request: NanoHostSessionEffectRequest) => Promise<unknown>,
  extras: Record<string, unknown> = {}
): NanoHostSessionDispatch {
  return {
    objectExchange: {
      async runImageObject(call: {
        readonly objectId: string;
        readonly operation: 'image.acquire' | 'image.build' | 'image.inspect';
        readonly spec: Record<string, unknown>;
      }) {
        return effectImpl({
          input: call.spec,
          kind: call.operation,
          requestId: call.objectId,
        } as NanoHostSessionEffectRequest);
      },
      async startSandboxObject() {
        throw new Error('The fixture admits no sandbox object start.');
      },
      async stopSandboxObject() {
        throw new Error('The fixture admits no sandbox object stop.');
      },
      async awaitSandboxBridgeOpen() {
        throw new Error('The fixture admits no bridge open.');
      },
      async closeSandboxBridge() {
        throw new Error('The fixture admits no bridge close.');
      },
      async runStorageObject() {
        throw new Error('The fixture admits no storage object operation.');
      },
    },
    async route() {
      throw new Error('Unexpected route.');
    },
    ...extras,
  } as unknown as NanoHostSessionDispatch;
}

describe('WorkerGovernanceTurnExecutor', () => {
  it('holds original Worker outcome delivery when the reopened manifest presents a different order', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-worker-original-manifest-'));
    let coreDb = openCoreDb(dataRoot);
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      if (coreDb.sqlite.open) coreDb.sqlite.close();
      rmSync(dataRoot, { recursive: true, force: true });
    });
    applyMigrations(coreDb);
    const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
    const threadId = 'th_00000000-0000-7000-8000-000000000001';
    const triggerActor = { kind: 'user', id: LOCAL_USER_ID } as const;
    const store = await createDemoStore({ dataRoot });
    recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId: LOCAL_USER_ID });
    const turn = await store.createTurn(
      workspaceId,
      threadId,
      PENDING_WORKER_TRIGGER_INPUT,
      triggerActor,
      undefined,
      { status: 'pending', agentId: 'agent_codex_host', executorKind: 'worker' }
    );
    const scope = { workspaceId, threadId, turnId: turn.id };
    const owner = { kind: 'workspace', workspaceId } as const;
    const members = ['approval-a', 'approval-b'].map((requestId) => {
      const text = JSON.stringify({ requestId });
      return { inputId: requestId, text, digest: sha256Hex(text) };
    });
    const manifest = (ordered: typeof members) =>
      JSON.stringify(ordered.map(({ inputId, digest }) => ({ inputId, digest })));
    const original = manifest(members);
    const inputRef = { owner, inputId: turn.id, digest: sha256Hex(original) };
    const workspace = openTestWorkspaceDb(coreDb);
    try {
      const insert = workspace.sqlite.prepare(`INSERT INTO workspace_work_inputs
        (input_id, thread_id, turn_id, invocation_id, input_digest, input_bytes, schema_version)
        VALUES (?, ?, ?, ?, ?, ?, 1)`);
      workspace.sqlite
        .transaction(() => {
          for (const row of [
            ...members,
            { inputId: turn.id, text: original, digest: inputRef.digest },
          ])
            insert.run(row.inputId, threadId, turn.id, turn.id, row.digest, Buffer.from(row.text));
        })
        .immediate();
    } finally {
      workspace.sqlite.close();
    }
    const requestId = '00000000-0000-4000-8000-000000000293';
    const entry = createSchedulerAdmissionEntry(coreDb, {
      ...scope,
      backendId: 'nanohost',
      inputRef,
      queueEntryId: `queue_${turn.id}`,
      requestId,
      triggerActor,
      requestedAgentId: 'agent_codex_host',
    });
    const launchId = testEntityId('launch', 'as_frozen_worker_delivery');
    const attemptId = testEntityId('attempt', 'frozen-worker-delivery');
    const sandboxBindingRef = 'fixture-original-delivery-binding';
    recordTestExecutionAttempt(coreDb, {
      entry,
      attemptId,
      launchId,
      inputRef: `aepsnap_${turn.id}_${launchId}`,
      bindingRef: sandboxBindingRef,
      sessionCompatibilityKey: 'fixture-original-delivery-compatibility',
      now: () => '2026-07-15T00:00:02.000Z',
    });
    expect(
      readFrozenSchedulerInput(dataRoot, scope, entry.inputRef)?.map(({ text }) => text)
    ).toEqual(members.map(({ text }) => text));

    await shutdownControlStoreWorkerClient();
    coreDb.sqlite.close();
    coreDb = openCoreDb(dataRoot);
    const reopened = openTestWorkspaceDb(coreDb);
    try {
      const reordered = manifest([...members].reverse());
      expect(
        reopened.sqlite
          .prepare(
            'UPDATE workspace_work_inputs SET input_digest = ?, input_bytes = ? WHERE input_id = ?'
          )
          .run(sha256Hex(reordered), Buffer.from(reordered), turn.id).changes
      ).toBe(1);
    } finally {
      reopened.sqlite.close();
    }
    expect(readFrozenSchedulerInputForTurn(dataRoot, scope)?.map(({ text }) => text)).toEqual(
      [...members].reverse().map(({ text }) => text)
    );
    expect(readFrozenSchedulerInput(dataRoot, scope, entry.inputRef)).toBeNull();
    const backend = new FakeWorkerGovernanceBackend();
    const executor = new WorkerGovernanceTurnExecutor({ backend, coreDb });
    const prepare = vi.spyOn(executor, 'prepareLaunchForTurn');
    const attempt = attempts.requireSchedulerExecutionAttempt(coreDb, attemptId);
    const reopenedStore = new FsStore({ dataRoot });
    await expect(
      executor.startTurn(reopenedStore, turn.id, PENDING_WORKER_TRIGGER_INPUT, {
        attemptId,
        launchId,
        agentSetup: createTestAgentSetup(),
        requestId,
        sandboxBindingRef,
        triggerActor,
        workspaceCwd: null,
        workspaceRoots: [],
      })
    ).rejects.toBeInstanceOf(WorkerInputRecoveryRequiredError);
    expect(prepare).not.toHaveBeenCalled();
    expect(backend.calls).toEqual([]);
    expect(attempts.requireSchedulerExecutionAttempt(coreDb, attemptId)).toEqual(attempt);
  });

  it('closes Harness length as a blocked Task after fencing with zero successor launches', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-native-length-seam-'));
    const coreDb = openCoreDb(dataRoot);
    applyMigrations(coreDb);
    ensureLocalUser(coreDb);
    const store = await createDemoStore({ dataRoot });
    recordWorkspaceOwnerMembership({
      coreDb,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      ownerUserId: LOCAL_USER_ID,
    });
    // The real configured runtime and Harness round trip run; only the outside peer is modeled.
    const native = await createNativeTaskAdmissionFixture(coreDb, store);
    const setup = createTestAgentSetup({
      requiredCapabilities: ['trusted-worker-inference-relay'],
    });
    const nanoHostStorage = await admitTestNativeEnvironmentForRoot(coreDb, setup.manifest);
    const fenceEntered = Promise.withResolvers<void>();
    const permitFence = Promise.withResolvers<void>();
    const executionBackend = native.executor.executionBackend!;
    const release = executionBackend.release;
    // Observe the release fence on top of the fixture's own observation.
    executionBackend.release = async (...args) => {
      fenceEntered.resolve();
      await permitFence.promise;
      return release.apply(executionBackend, args);
    };
    const app = createAppWithWorkspaceAuthority({
      coreDb,
      dataRoot,
      store,
      nanoHostStorage,
      fileAdmission: native.fileAdmission,
      turnExecutor: native.executor,
      workerControlGateway: native.workerControlGateway,
      agentManifests: [setup.manifest],
      openKitConfig: { defaults: { defaultAgentId: setup.manifest.id } },
    });
    const requestId = '0190f4c8-0000-7000-8000-000000000698';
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
            body: JSON.stringify({ requestId, input: 'One bounded attempt.' }),
          }
        )
      );
    try {
      const accepted = await submit();
      expect(accepted.status, await accepted.clone().text()).toBe(202);
      const original = await accepted.json();
      await native.executor.launched.promise;
      // The Worker reports Harness length through the Worker control authority; the shim's
      // native-length to blocked/length mapping is covered by `packages/worker-shim/src/turn.test.ts`.
      const lineage = native.executor.nativeLineage!;
      const data = {
        status: 'blocked',
        stopReason: 'length',
        evidenceManifestDigests: {},
      } as const;
      native.outside.transcripts
        .get(lineage.turnId)!
        .events.push(buildWorkerCanonicalTerminalEventRecord({ lineage, sequence: 1, data }));
      expect(
        (
          await native.workerControlGateway.recordFinalStatus({
            authorization: `Bearer ${native.executionFor(original.turn.id).workerControlToken}`,
            tokenFamily: 'worker-control',
            lineage,
            sequence: 1,
            ...data,
          })
        ).accepted
      ).toBe(true);
      for (const harness of native.outside.bindings.values())
        for (const binding of harness.values())
          if (binding.turnId === lineage.turnId) binding.state = 'completed';
      await Promise.race([
        fenceEntered.promise,
        delay(15_000).then(() => {
          throw new Error('Expected release fence was not reached.');
        }),
      ]);
      expect(originalRun(coreDb, original.turn)?.launch.launchId).toBe(lineage.launchId);
      const db = openTestWorkspaceDb(coreDb);
      try {
        expect(
          getWorkerCheckpoint(
            db,
            'ws_00000000-0000-7000-8000-000000000001',
            original.turn.threadId,
            original.turn.id
          )
        ).not.toBeNull();
        permitFence.resolve();
        // The outside peer's delivery join ends only after the Worker Turn has settled; join that
        // settlement before completion so the peer never publishes a second final.
        await vi.waitFor(() => {
          expect(store.getTurnById(original.turn.id).status).toBe('completed');
          expect(
            attempts.listSchedulerExecutionAttemptsForTurn(coreDb, {
              workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
              threadId: original.turn.threadId,
              turnId: original.turn.id,
            })[0]
          ).toMatchObject({ phase: 'closed', fenceRef: expect.any(String) });
        });
        await native.executionFor(original.turn.id).executionSettled;
        native.executor.completion.resolve();
      } finally {
        db.sqlite.close();
      }
      expect(store.getTurnById(original.turn.id).status).toBe('completed');
      const replay = await submit();
      expect(replay.status, await replay.clone().text()).toBe(202);
      const collectedDb = openTestWorkspaceDb(coreDb);
      try {
        expect(
          getWorkerCheckpoint(
            collectedDb,
            'ws_00000000-0000-7000-8000-000000000001',
            original.turn.threadId,
            original.turn.id
          )
        ).toBeNull();
      } finally {
        collectedDb.sqlite.close();
      }
      expect(await replay.json()).toMatchObject({
        state: 'blocked',
        turn: { id: original.turn.id, status: 'completed' },
      });
      expect(store.getTurnEvents(original.turn.id)).toContainEqual(
        expect.objectContaining({
          event: 'turn.completed',
          data: expect.objectContaining({ stopReason: 'length' }),
        })
      );
      const attempt = attempts.listSchedulerExecutionAttemptsForTurn(coreDb, {
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: original.turn.threadId,
        turnId: original.turn.id,
      });
      expect(attempt).toHaveLength(1);
      expect(attempt[0]).toMatchObject({ phase: 'closed', fenceRef: expect.any(String) });
      expect(native.executor.launches).toBe(1);
      expect(originalRun(coreDb, original.turn)?.launch.launchId).toBe(attempt[0]!.launchId);
    } finally {
      permitFence.resolve();
      native.executor.completion.resolve();
      if (native.executor.launches) await Promise.allSettled([native.executor.execution]);
      await native.restore();
      coreDb.sqlite.close();
    }
  });

  it('refuses the r35 host-dir source during AEP preparation with zero backend dispatch', async () => {
    const fixture = await createWorkerContextExecutorFixture('r35-host-dir');
    const backend = new FakeWorkerGovernanceBackend();
    Object.assign(backend, { prepareHarnessContinuity: async () => 'absent' as const });
    const executor = new WorkerGovernanceTurnExecutor({
      // Keep the existing deterministic fixture clock across the native owner boundary.
      now: () => new Date().toISOString(),
      fileAdmission: new FileStorageAdmission(fixture.coreDb.dataRoot, () => 0n),
      backend,
      coreDb: fixture.coreDb,
    });
    const workspaceRoots = materializeWorkspaceRoots({
      config: {
        schemaVersion: 1,
        id: 'ws_00000000-0000-7000-8000-000000000001',
        name: 'Demo',
        workspace: {
          name: 'Demo',
          roots: [
            {
              id: 'r35-output',
              kind: 'host-dir',
              path: 'r35-outputs',
              access: 'read-write',
              createIfMissing: true,
            },
          ],
        },
      },
      workspaceRoot: fixture.coreDb.dataRoot,
      createMissing: true,
    });
    try {
      await expect(
        executor.prepareLaunchForTurn(fixture.store, {
          agentSetup: createTestAgentSetup(),
          freshLaunchId: fixture.launchId,
          requestId: fixture.requestId,
          turn: fixture.turn,
          turnInput: fixture.workerRequest,
          workspaceRoots,
        })
      ).rejects.toThrow(
        'Only credential-free remote Git sources can be materialized into a work slot in this release. Folder and other source kinds are not supported yet. Work without a source input still runs.'
      );
      expect(backend.calls).toEqual([]);
      const commit = 'a'.repeat(40);
      await expect(
        executor.prepareLaunchForTurn(fixture.store, {
          agentSetup: createTestAgentSetup(),
          freshLaunchId: fixture.launchId,
          requestId: fixture.requestId,
          turn: fixture.turn,
          turnInput: fixture.workerRequest,
          workspaceRoots: [
            {
              id: 'repo',
              access: 'read-write',
              sourceKind: 'remote-git',
              sourceCommit: commit,
              workerPath: '/workspace/openkit',
            },
          ],
          workspaceSourceRefs: { repo: 'main-repo' },
          workspaceDataSourceCatalog: {
            schemaVersion: 1,
            sources: [
              {
                id: 'main-repo',
                displayName: 'Main repository',
                kind: 'git',
                locator: { commit, url: 'https://example.invalid/repo.git' },
                access: 'read-write',
                allowedSlotKinds: ['worktree'],
                sensitivity: 'internal',
                status: 'active',
              },
            ],
          },
        })
      ).resolves.toMatchObject({ launchId: fixture.launchId });
      expect(backend.calls).toEqual([]);
    } finally {
      fixture.coreDb.sqlite.close();
    }
  });

  it('closes a real preparation failure before snapshot publication without backend submission or missing-snapshot maintenance (#108)', async () => {
    const fixture = await createWorkerContextExecutorFixture('pre-snapshot-108');
    const backend = new FakeWorkerGovernanceBackend();
    const executor = new WorkerGovernanceTurnExecutor({
      fileAdmission: new FileStorageAdmission(fixture.coreDb.dataRoot, () => 0n),
      backend,
      coreDb: fixture.coreDb,
      createLaunchId: () => fixture.launchId,
      now: () => '2026-07-15T00:00:03.000Z',
    });
    const client = getControlStoreWorkerClient();
    const journal = client.journal.bind(client);
    const failedPublication = vi.spyOn(client, 'journal').mockImplementation(async (db, input) => {
      if (input.kind !== 'aep-snapshot-record') return journal(db, input);
      throw new Error('Controlled snapshot preparation refusal before publication.');
    });
    try {
      const failure = await executor
        .startTurn(fixture.store, fixture.turn.id, fixture.workerRequest, {
          attemptId: testEntityId('attempt', `lease_${fixture.turn.id}`),
          launchId: fixture.launchId,
          agentSetup: createTestAgentSetup(),
          requestId: fixture.requestId,
          sandboxBindingRef: fixture.sandboxBindingRef,
          triggerActor: fixture.turn.triggerActor,
          workspaceRoots: [],
        })
        .catch((error: unknown) => error);
      expect(
        failedPublication.mock.calls.filter(([, input]) => input.kind === 'aep-snapshot-record')
      ).toHaveLength(1);
      expect(failure).toBeInstanceOf(Error);
      expect(backend.calls).not.toContain('materialize');
      expect(backend.calls).not.toContain('submit');
      const workspace = openTestWorkspaceDb(fixture.coreDb);
      try {
        expect(
          snapshotLedger.listExportableAgentEnvironmentPackageSnapshots(
            workspace,
            'ws_00000000-0000-7000-8000-000000000001'
          )
        ).toEqual([]);
      } finally {
        workspace.sqlite.close();
      }
      const original = fixture.store.getTurnById(fixture.turn.id);
      expect(original).toMatchObject({ id: fixture.turn.id, status: 'failed' });
      const attemptTable = fixture.coreDb.sqlite
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='scheduler_execution_attempts'"
        )
        .get();
      const retainedAttempts = attemptTable
        ? fixture.coreDb.sqlite
            .prepare('SELECT * FROM scheduler_execution_attempts WHERE turn_id = ?')
            .all(fixture.turn.id)
        : [];
      expect(retainedAttempts).toEqual([
        expect.objectContaining({
          phase: 'closed',
          disposition: 'not_accepted',
          turn_id: fixture.turn.id,
        }),
      ]);
      failedPublication.mockRestore();
      await expect(
        runSchedulerRecoveryMaintenance(fixture.coreDb, {
          executionBackend: backend,
          store: fixture.store,
          now: () => '2026-07-15T00:00:04.000Z',
          projectRecoveredTurn: async () => ({ status: 'failed' }),
        })
      ).resolves.toBeUndefined();
      await expect(
        runSchedulerRecoveryMaintenance(fixture.coreDb, {
          executionBackend: backend,
          store: fixture.store,
          now: () => '2026-07-15T00:00:05.000Z',
          projectRecoveredTurn: async () => ({ status: 'failed' }),
        })
      ).resolves.toBeUndefined();
      const reloaded = new FsStore({ dataRoot: fixture.coreDb.dataRoot });
      expect(reloaded.getTurnById(fixture.turn.id)).toEqual(original);
      expect(
        reloaded.listThreadItems('ws_00000000-0000-7000-8000-000000000001', fixture.turn.threadId)
      ).toEqual(
        fixture.store.listThreadItems(
          'ws_00000000-0000-7000-8000-000000000001',
          fixture.turn.threadId
        )
      );
      expect(backend.calls).not.toContain('submit');
    } finally {
      failedPublication.mockRestore();
      fixture.coreDb.sqlite.close();
    }
  });

  it.each(['backend', 'typed-preview', 'native-proof', 'retained-aep'] as const)(
    'retains safe capacity inspection cause and request correlation: %s',
    async (scenario) => {
      const store = await createDemoStore();
      const turn = await createAssignedTurn(
        store,
        'ws_00000000-0000-7000-8000-000000000001',
        'th_00000000-0000-7000-8000-000000000001',
        'Capacity inspection'
      );
      const backend = new FakeWorkerGovernanceBackend();
      const cause =
        scenario === 'typed-preview'
          ? new TurnStartValidationError('preparation_refused', 'Fixed preparation refusal.', 403)
          : scenario === 'native-proof'
            ? new WorkerNativeProofValidationError('package-binding-lineage/attachment-target', {
                proofLaunchId: testEntityId('launch', 'as_original_proof'),
                packageSnapshotId: 'snapshot_original_proof',
                attemptId: 'attempt_00000000-0000-796a-82fb-183d3b0a7399',
                originPhysicalEpoch: 'hepoch_019af584-0000-7abc-8123-456789abcdef',
                attachmentPhysicalEpoch: 'hepoch_019af584-0001-7abc-8123-456789abcdef',
              })
            : scenario === 'retained-aep'
              ? new snapshotLedger.AgentEnvironmentSnapshotReadError(
                  new Error('credential-canary /private/package-path received=secret')
                )
              : Object.assign(
                  new Error('credential-canary /private/package-path received=secret'),
                  {
                    name: 'secret-error-name',
                  }
                );
      if (cause instanceof WorkerNativeProofValidationError && cause.diagnostic) {
        Object.assign(cause.diagnostic, {
          packageBytes: 'credential-canary /private/package-path',
        });
      }
      Object.assign(backend, {
        inspectMaterializationCapacity: () => {
          throw cause;
        },
      });
      const executor = new WorkerGovernanceTurnExecutor({
        // Keep the existing deterministic fixture clock across the native owner boundary.
        now: () => new Date().toISOString(),
        backend,
      });
      // Fault only the guarded preview/inspector boundary; admission and refusal stay production-owned.
      Object.assign(executor, {
        previewAgentEnvironmentPackage: () => {
          if (scenario === 'typed-preview') throw cause;
          return {};
        },
      });
      const appLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        const input = {
          agentSetup: createTestAgentSetup(),
          freshLaunchId: testEntityId('launch', 'as_capacity_cause'),
          requestId: 'request_capacity_cause',
          turn,
          turnInput: 'Capacity inspection',
          workspaceCwd: null,
          workspaceRoots: [],
        };
        let refusal: unknown;
        try {
          await (
            executor as unknown as {
              requireMaterializationCapacity(id: string, preparation: typeof input): Promise<void>;
            }
          ).requireMaterializationCapacity(input.freshLaunchId, input);
        } catch (error) {
          refusal = error;
        }
        if (scenario === 'typed-preview') expect(refusal).toBe(cause);
        else {
          expect(refusal).toMatchObject({ code: 'recovery_required', status: 409, cause });
          expect(Object.keys(refusal as Error)).not.toContain('cause');
          expect(JSON.stringify(refusal)).not.toContain('secret-error-name');
          expect((refusal as Error).message).toContain(
            'The worker backend materialization capacity cannot be safely inspected.'
          );
          expect((refusal as Error).message).toContain(
            scenario === 'native-proof'
              ? 'WorkerNativeProofValidationError'
              : scenario === 'retained-aep'
                ? 'AgentEnvironmentSnapshotReadError'
                : 'Error'
          );
          expect((refusal as Error).message).toContain(
            scenario === 'native-proof'
              ? 'package-binding-lineage/attachment-target'
              : 'materialization-capacity-inspection'
          );
          expect((refusal as Error).message).not.toMatch(
            /credential-canary|package-path|received|secret-error-name/
          );
        }
        expect(backend.calls).toEqual([]);
        expect(store.getTurnLineage(turn)?.launchId).toBe(null);
        expect(appLog).toHaveBeenCalledTimes(1);
        const log = JSON.parse(appLog.mock.calls[0]![0] as string);
        expect(log).toEqual({
          event: 'worker.admission.capacity-inspection-failed',
          errorCode: 'recovery_required',
          requestId: input.requestId,
          workspaceId: workspaceIdForOwner(turn.owner),
          threadId: turn.threadId,
          agentId: input.agentSetup.manifest.id,
          launchId: input.freshLaunchId,
          ...(scenario === 'native-proof'
            ? {
                proofLaunchId: testEntityId('launch', 'as_original_proof'),
                packageSnapshotId: 'snapshot_original_proof',
                attemptId: 'attempt_00000000-0000-796a-82fb-183d3b0a7399',
                originPhysicalEpoch: 'hepoch_019af584-0000-7abc-8123-456789abcdef',
                attachmentPhysicalEpoch: 'hepoch_019af584-0001-7abc-8123-456789abcdef',
              }
            : {}),
          errorClass:
            scenario === 'native-proof'
              ? 'WorkerNativeProofValidationError'
              : scenario === 'typed-preview'
                ? 'TurnStartValidationError'
                : scenario === 'retained-aep'
                  ? 'AgentEnvironmentSnapshotReadError'
                  : 'Error',
          ...(scenario === 'retained-aep'
            ? { causeMessage: 'The retained record could not be read.' }
            : {}),
          message:
            scenario === 'native-proof'
              ? 'Retained native-session proof disagrees with its original binding and package provenance.'
              : 'Worker backend materialization capacity inspection failed.',
          causeCode:
            scenario === 'native-proof'
              ? 'package-binding-lineage/attachment-target'
              : 'materialization-capacity-inspection',
          failedCheck:
            scenario === 'native-proof'
              ? 'package-binding-lineage/attachment-target'
              : 'materialization-capacity-inspection',
        });
        expect(JSON.stringify(log)).not.toMatch(
          /credential-canary|package-path|received|secret-error-name/
        );
      } finally {
        appLog.mockRestore();
      }
    }
  );

  it('advertises interrupts only with the worker-control gateway and a backend interrupt channel', () => {
    const backend = new FakeWorkerGovernanceBackend();
    const interruptible = interruptibleBackend();
    const withoutGateway = new WorkerGovernanceTurnExecutor({
      // Keep the existing deterministic fixture clock across the native owner boundary.
      now: () => new Date().toISOString(),
      backend: interruptible,
    });
    const withoutChannel = new WorkerGovernanceTurnExecutor({
      // Keep the existing deterministic fixture clock across the native owner boundary.
      now: () => new Date().toISOString(),
      backend,
      workerControlGateway: new WorkerControlGateway(),
    });
    const withBoth = new WorkerGovernanceTurnExecutor({
      // Keep the existing deterministic fixture clock across the native owner boundary.
      now: () => new Date().toISOString(),
      backend: interruptible,
      workerControlGateway: new WorkerControlGateway(),
    });

    expect(withoutGateway.capabilities.interrupts).toBe(false);
    expect(withoutChannel.capabilities.interrupts).toBe(false);
    expect(withBoth.capabilities.interrupts).toBe(true);
  });

  it.each([
    { expectedStatus: 'completed', mode: 'exact' },
    { expectedStatus: 'failed', mode: 'missing' },
    { expectedStatus: 'failed', mode: 'many-missing' },
    { expectedStatus: 'failed', mode: 'invalid-json' },
    { expectedStatus: 'failed', mode: 'conflict' },
    { expectedStatus: 'failed', mode: 'artifact-invalid' },
  ] as const)(
    'reconciles $mode transcript events against durable live acceptance',
    async ({ expectedStatus, mode }) => {
      const appLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const coreDb = openCoreDb(
        mkdtempSync(join(tmpdir(), `openkit-governance-live-events-${mode}-`))
      );
      applyMigrations(coreDb);
      const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId: LOCAL_USER_ID,
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      });
      const turn = await createAssignedTurn(
        store,
        'ws_00000000-0000-7000-8000-000000000001',
        'th_00000000-0000-7000-8000-000000000001',
        `Reconcile ${mode} worker events`
      );
      const backend = new FakeWorkerGovernanceBackend();
      backend.artifactCollectionInvalid = mode === 'artifact-invalid';
      backend.eventsJsonlFactory = async (environmentPackage) => {
        if (mode === 'invalid-json') {
          return '{private-transcript-payload\n';
        }
        const lineage: WorkerLineage = {
          launchId: environmentPackage.scope.launchId,
          packageSnapshotId: environmentPackage.snapshotId,
          requestId: environmentPackage.scope.requestId,
          threadId: environmentPackage.scope.threadId,
          turnId: environmentPackage.scope.turnId,
          workspaceId: environmentPackage.scope.workspaceId,
        };
        const transcriptRecord = WorkerCanonicalEventRecordSchema.parse({
          event: { data: { status: 'private-transcript-payload' }, type: 'worker.heartbeat' },
          kind: 'event',
          lineage,
          schemaVersion: 1,
          sequence: 0,
        });

        if (mode !== 'missing' && mode !== 'many-missing') {
          const acceptedRecord: WorkerCanonicalEventRecord =
            mode === 'conflict'
              ? WorkerCanonicalEventRecordSchema.parse({
                  ...transcriptRecord,
                  event: { data: { status: 'different' }, type: 'worker.heartbeat' },
                })
              : transcriptRecord;
          await seedTestWorkerControlReceipt(coreDb, {
            acceptedAt: '2026-07-15T00:00:00.000Z',
            lineage,
            operation: 'event_append',
            record: acceptedRecord,
            recordKey: String(acceptedRecord.sequence),
            sequence: acceptedRecord.sequence,
          });
        }

        return mode === 'many-missing'
          ? Array.from({ length: 40 }, (_, sequence) =>
              JSON.stringify({ ...transcriptRecord, sequence })
            ).join('\n')
          : `${JSON.stringify(transcriptRecord)}\n`;
      };
      const executor = await createAdmittedModeledWorkerExecutor(
        {
          fileAdmission: new FileStorageAdmission(coreDb.dataRoot, () => 0n),
          backend,
          coreDb,
          createLaunchId: () => testEntityId('launch', `as_governance_live_events_${mode}`),
          environmentBackend: {
            kind: 'openshell',
          },
          now: () => '2026-07-15T00:00:01.000Z',
        },
        mode === 'exact'
      );
      const requestId = {
        conflict: '00000000-0000-4000-8000-000000000233',
        exact: '00000000-0000-4000-8000-000000000231',
        missing: '00000000-0000-4000-8000-000000000232',
        'many-missing': '00000000-0000-4000-8000-000000000235',
        'invalid-json': '00000000-0000-4000-8000-000000000236',
        'artifact-invalid': '00000000-0000-4000-8000-000000000234',
      }[mode];
      const run = startWithExecutorAttempt(
        coreDb,
        executor,
        store,
        turn,
        testEntityId('launch', `as_governance_live_events_${mode}`),
        '2026-07-15T00:00:00.000Z',
        `Reconcile ${mode} worker events`,
        {
          agentSetup: createTestAgentSetup(),
          requestId,
          triggerActor: turn.triggerActor,
          workspaceRoots: [],
        }
      );

      if (mode === 'exact') {
        await expect(run).resolves.toBeUndefined();
      } else if (mode === 'artifact-invalid') {
        await expect(run).rejects.toMatchObject({ code: 'invalid_request', status: 400 });
        expect(backend.calls.at(-1)).toBe('cleanupSession');
      } else {
        await expect(run).rejects.toThrow('Worker transcript event reconciliation failed');
        const diagnosticCode =
          mode === 'conflict'
            ? 'worker_transcript_live_event_conflict'
            : mode === 'invalid-json'
              ? 'worker_transcript_invalid_json'
              : 'worker_transcript_live_event_missing';
        const sequences =
          mode === 'many-missing'
            ? `${JSON.stringify(Array.from({ length: 32 }, (_, sequence) => sequence))}; omittedSequences=8`
            : mode === 'invalid-json'
              ? '[]'
              : '[0]';
        const detail = `${diagnosticCode}; rejectedEventSequences=${sequences}`;
        expect(store.getTurnById(turn.id).error).toMatchObject({
          code: 'worker_governance_turn_failed',
          message: expect.stringContaining(detail),
        });
        expect(appLog).toHaveBeenCalledWith(expect.stringContaining(detail));
        expect(
          (await createDemoStore({ dataRoot: coreDb.dataRoot })).getTurnById(turn.id).error
        ).toEqual(store.getTurnById(turn.id).error);
        expect(appLog.mock.calls.flat().join(' ')).not.toContain('private-transcript-payload');
        expect(store.getTurnById(turn.id).error?.message).not.toContain(
          'private-transcript-payload'
        );
      }
      expect(store.getTurnById(turn.id).status).toBe(expectedStatus);
      appLog.mockRestore();
      coreDb.sqlite.close();
    }
  );

  it('submits one live Artifact proposal through the accepted Context Package trace', async () => {
    const fixture = await createWorkerContextExecutorFixture('artifact-review');
    const {
      launchId,
      coreDb,
      material,
      materialContentDigest,
      requestId,
      revision,
      sandboxBindingRef,
      store,
      turn,
      workerRequest,
    } = fixture;
    const artifactBytes = Buffer.from('# Proposed material revision\n', 'utf8');
    const backend = new FakeWorkerGovernanceBackend();
    let artifactId: string | undefined;
    const launch = backend.submit.bind(backend);
    vi.spyOn(backend, 'submit').mockImplementation(async (input) => {
      const environmentPackage = backend.lastPackage!;
      const workspaceDb = openTestWorkspaceDb(coreDb);
      try {
        const result = await dispatchOpenkitWorkTool(
          {
            coreDb,
            store,
            workspaceDb,
            environmentPackage,
            fileAdmission: new FileStorageAdmission(coreDb.dataRoot, () => 0n),
            captureArtifact: async () => ({
              byteLength: artifactBytes.byteLength,
              contentDigest: turnRuntimeSha256(artifactBytes),
              source: Readable.from([artifactBytes]),
              remove: async () => {},
              credentialCheckValues: (await backend.collectTranscript()).credentialCheckValues!,
            }),
          },
          'work_artifact_submit',
          {
            requestId: 'request_material_submission',
            path: `${environmentPackage.workspace.outputs[0]!.path}/report.md`,
            kind: 'report',
            mediaType: 'text/markdown',
            title: 'Governed worker report',
            materialProposal: {
              baseContentDigest: materialContentDigest,
              baseRevisionId: revision.revisionId,
              materialId: material.materialId,
            },
          }
        );
        artifactId = result.structuredContent.artifactId as string;
      } finally {
        workspaceDb.sqlite.close();
      }
      return launch(input);
    });
    const executor = await createAdmittedModeledWorkerExecutor(
      {
        fileAdmission: new FileStorageAdmission(coreDb.dataRoot, () => 0n),
        backend,
        coreDb,
        createLaunchId: () => launchId,
        environmentBackend: {
          kind: 'openshell',
        },
        now: () => new Date().toISOString(),
      },
      true,
      'owner'
    );

    try {
      await executor.startTurn(store, turn.id, workerRequest, {
        attemptId: testEntityId('attempt', `lease_${turn.id}`),
        launchId,
        agentSetup: createTestAgentSetup(),
        requestId,
        sandboxBindingRef,
        triggerActor: turn.triggerActor,
        workspaceRoots: [],
      });

      const packageSnapshotId = backend.lastPackage?.snapshotId;
      expect(packageSnapshotId).toBeTruthy();
      expect(artifactId).toEqual(expect.any(String));
      expect(store.getArtifact(workspaceIdForOwner(turn.owner), artifactId!)).toMatchObject({
        content: {
          format: 'file',
          mediaType: 'text/markdown',
          byteLength: artifactBytes.byteLength,
        },
        contentDigest: turnRuntimeSha256(artifactBytes),
        origin: {
          kind: 'turn-output',
          requestId: 'request_material_submission',
          threadId: turn.threadId,
          turnId: turn.id,
        },
        status: 'ready',
        version: 1,
      });
      expect(
        readFileSync(
          artifactFilePayloadPath(
            join(coreDb.dataRoot, 'workspaces', workspaceIdForOwner(turn.owner)),
            artifactId!,
            1
          )
        )
      ).toEqual(artifactBytes);
      const workspaceDb = openTestWorkspaceDb(coreDb);
      expect(getArtifactReview(workspaceDb, artifactId!, 1)).toMatchObject({
        artifactId,
        artifactVersion: 1,
        decision: null,
        materialProposal: {
          baseContentDigest: materialContentDigest,
          baseRevisionId: revision.revisionId,
          materialId: material.materialId,
        },
        sourceAgentId: turn.agentId,
        sourceThreadId: turn.threadId,
        sourceTurnId: turn.id,
      });
      workspaceDb.sqlite.close();
      ensureLocalUser(coreDb);
      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId: LOCAL_USER_ID,
        workspaceId: workspaceIdForOwner(turn.owner),
      });
      const app = createAppWithWorkspaceAuthority({ coreDb, dataRoot: coreDb.dataRoot, store });
      const applied = await app.request('/api/app/operations/artifact.review.decide', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-openkit-request-id': 'apply_exact_file_proposal',
        },
        body: JSON.stringify({
          workspaceId: workspaceIdForOwner(turn.owner),
          artifactId,
          artifactVersion: 1,
          decision: 'accepted',
        }),
      });
      expect(applied.status, await applied.clone().text()).toBe(200);
      const verifyDb = openTestWorkspaceDb(coreDb);
      try {
        const appliedReview = getArtifactReview(verifyDb, artifactId!, 1);
        expect(appliedReview.appliedMaterialRevisionId).not.toBeNull();
        expect(
          getWorkspaceMaterialRevision(
            verifyDb,
            material.materialId,
            appliedReview.appliedMaterialRevisionId!
          ).content
        ).toBe(artifactBytes.toString('utf8'));
      } finally {
        verifyDb.sqlite.close();
      }
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('rejects stale runtime authority before publishing worker output', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-governance-stale-publication-'));
    const coreDb = openCoreDb(dataRoot);
    applyMigrations(coreDb);
    const store = await createDemoStore({ dataRoot });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: LOCAL_USER_ID,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    const turn = await createAssignedTurn(
      store,
      'ws_00000000-0000-7000-8000-000000000001',
      'th_00000000-0000-7000-8000-000000000001',
      'Do not publish stale output'
    );
    const backend = new FakeWorkerGovernanceBackend();
    const collectTranscript = backend.collectTranscript.bind(backend);
    vi.spyOn(backend, 'collectTranscript').mockImplementation(async () => {
      const transcript = { ...(await collectTranscript()) };
      delete transcript.itemsJsonl;
      coreDb.sqlite.transaction(() => {
        disableCanonicalUser(coreDb, LOCAL_USER_ID, new Date('2026-07-15T00:00:02.000Z'));
      })();
      return transcript;
    });
    const runtimeProvenanceImporter = vi.fn(importWorkerRuntimeProvenance);
    const executor = await createAdmittedModeledWorkerExecutor({
      fileAdmission: new FileStorageAdmission(coreDb.dataRoot, () => 0n),
      backend,
      coreDb,
      createLaunchId: () => testEntityId('launch', 'as_governance_stale_publication_1'),
      environmentBackend: {
        kind: 'openshell',
      },
      now: () => '2026-07-15T00:00:03.000Z',
      runtimeProvenanceImporter,
    });

    try {
      await expect(
        startWithExecutorAttempt(
          coreDb,
          executor,
          store,
          turn,
          testEntityId('launch', 'as_governance_stale_publication_1'),
          '2026-07-15T00:00:00.000Z',
          'Do not publish stale output',
          {
            agentSetup: createTestAgentSetup({
              requiredCapabilities: [
                'trusted-worker-inference-relay',
                'worker.runtime-provenance.v1',
              ],
            }),
            requestId: '00000000-0000-4000-8000-000000000235',
            triggerActor: turn.triggerActor,
            workspaceRoots: [],
          }
        )
      ).rejects.toMatchObject({ code: 'workspace_access_denied', status: 403 });

      expect(backend.calls).toEqual([
        'materialize',
        'submit',
        'collectEvidence',
        'collectTranscript',
        'cleanupSession',
      ]);
      expect(runtimeProvenanceImporter).not.toHaveBeenCalled();
      expect(store.listArtifacts(workspaceIdForOwner(turn.owner))).toEqual([]);
      const workspaceDb = openTestWorkspaceDb(coreDb);
      expect(listWorkspaceEvidenceBundles(workspaceDb, workspaceIdForOwner(turn.owner))).toEqual(
        []
      );
      workspaceDb.sqlite.close();
      expect(store.getTurnById(turn.id)).toMatchObject({
        error: { code: 'workspace_access_denied' },
        status: 'interrupted',
      });
      expect(store.getTurnLineage(turn)?.launchId).toBe(
        testEntityId('launch', 'as_governance_stale_publication_1')
      );
    } finally {
      coreDb.sqlite.close();
    }
  });

  it.each(['workspace.write', 'artifact.write', 'deletion', 'allowed'] as const)(
    'fences release collection publication with current %s authority',
    async (mode) => {
      const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-collection-publication-'));
      const coreDb = openCoreDb(dataRoot);
      applyMigrations(coreDb);
      const fixture = await createWorkspaceChangeIngressFixture(`publication_${mode}`, 'git');
      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId: LOCAL_USER_ID,
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      });
      const publicationDb = openWorkspaceDb(dataRoot, fixture.workspaceId);
      applyScopedMigrations(publicationDb);
      publicationDb.sqlite.close();
      const authority = vi
        .spyOn(operationAuthorizer, 'currentWorkerLineageWorkspaceAuthority')
        .mockImplementation((_db, _lineage, operation) => (operation === mode ? null : 'owner'));
      const executor = new WorkerGovernanceTurnExecutor({
        // Keep the existing deterministic fixture clock across the native owner boundary.
        now: () => new Date().toISOString(),
        fileAdmission: new FileStorageAdmission(coreDb.dataRoot, () => 0n),
        backend: new FakeWorkerGovernanceBackend(),
        coreDb,
        environmentBackend: { kind: 'openshell' },
      });
      // This test isolates publication authorization; the real Git handoff tests exercise ingress bytes and review staging.
      const publish = vi
        .spyOn(
          executor as unknown as {
            createWorkspaceChangeArtifacts: (...args: unknown[]) => Promise<void>;
          },
          'createWorkspaceChangeArtifacts'
        )
        .mockResolvedValue();
      try {
        if (mode === 'deletion')
          await getControlStoreWorkerClient().closeWorkspaceMutations(
            dataRoot,
            fixture.workspaceId
          );
        const run = executor.publishWorkspaceCollections(
          fixture.store,
          fixture.environmentPackage,
          [fixture.record]
        );
        if (mode === 'allowed') {
          await expect(run).resolves.toBeUndefined();
          expect(publish).toHaveBeenCalledOnce();
          expect(publish.mock.calls[0]?.[2]).toEqual([fixture.record]);
          expect(authority.mock.calls.map((call) => [call[2], call[3]])).toEqual([
            ['workspace.write', true],
            ['artifact.write', true],
          ]);
          // The publisher must release its admission after staging.
          await expect(
            getControlStoreWorkerClient().closeWorkspaceMutations(dataRoot, fixture.workspaceId)
          ).resolves.toBeUndefined();
        } else {
          await expect(run).rejects.toMatchObject({ code: 'workspace_access_denied', status: 403 });
          expect(publish).not.toHaveBeenCalled();
        }
      } finally {
        authority.mockRestore();
        publish.mockRestore();
        fixture.workspaceDb.sqlite.close();
        coreDb.sqlite.close();
        await shutdownControlStoreWorkerClient();
        rmSync(dataRoot, { force: true, recursive: true });
      }
    }
  );

  it('rejects worker output after the Workspace deletion fence closes', async () => {
    expect(WORKSPACE_MUTATION_LATE_PUBLISHERS).toEqual(['worker-turn-closeout']);
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-governance-deletion-fence-'));
    const coreDb = openCoreDb(dataRoot);
    applyMigrations(coreDb);
    const store = await createDemoStore({ dataRoot });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: LOCAL_USER_ID,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    const turn = await createAssignedTurn(
      store,
      'ws_00000000-0000-7000-8000-000000000001',
      'th_00000000-0000-7000-8000-000000000001',
      'Do not publish fenced output'
    );
    await recordExecutorAttempt(coreDb, {
      launchId: testEntityId('launch', 'as_governance_deletion_fence_1'),
      packageSnapshotId: `aepsnap_${turn.id}_${testEntityId('launch', 'as_governance_deletion_fence_1')}`,
      requestId: '00000000-0000-4000-8000-000000000236',
      sandboxBindingRef: `lease-binding:${turn.id}`,
      threadId: turn.threadId,
      triggerActor: turn.triggerActor,
      turnId: turn.id,
      turnInput: 'Do not publish fenced output',
      workspaceId: workspaceIdForOwner(turn.owner),
    });
    const backend = new FakeWorkerGovernanceBackend();
    const workspaceId = workspaceIdForOwner(turn.owner);
    const collectTranscript = backend.collectTranscript.bind(backend);
    vi.spyOn(backend, 'collectTranscript').mockImplementation(async () => {
      const transcript = await collectTranscript();
      await getControlStoreWorkerClient().closeWorkspaceMutations(
        dataRoot,
        workspaceIdForOwner(turn.owner)
      );
      return transcript;
    });
    const executor = await createAdmittedModeledWorkerExecutor({
      fileAdmission: new FileStorageAdmission(coreDb.dataRoot, () => 0n),
      backend,
      coreDb,
      createLaunchId: () => testEntityId('launch', 'as_governance_deletion_fence_1'),
      environmentBackend: { kind: 'openshell' },
      now: () => '2026-07-15T00:00:03.000Z',
    });

    try {
      await expect(
        executor.startTurn(store, turn.id, 'Do not publish fenced output', {
          attemptId: testEntityId('attempt', `lease_${turn.id}`),
          launchId: testEntityId('launch', 'as_governance_deletion_fence_1'),
          sandboxBindingRef: `lease-binding:${turn.id}`,
          agentSetup: createTestAgentSetup(),
          requestId: '00000000-0000-4000-8000-000000000236',
          triggerActor: turn.triggerActor,
          workspaceRoots: [],
        })
      ).rejects.toMatchObject({ code: 'workspace_access_denied', status: 403 });
      expect(store.listArtifacts(workspaceIdForOwner(turn.owner))).toEqual([]);
      expect(store.getTurnById(turn.id)).toMatchObject({
        error: { code: 'workspace_access_denied' },
        status: 'interrupted',
      });
      expect(backend.collectTranscript).toHaveBeenCalledOnce();
      expect(getControlStoreWorkerClient().isWorkspaceLifecycleClosed(dataRoot, workspaceId)).toBe(
        true
      );
    } finally {
      coreDb.sqlite.close();
      await shutdownControlStoreWorkerClient();
      rmSync(dataRoot, { force: true, recursive: true });
    }
  });

  it('refuses unadvertised runtime provenance before backend effects with a deterministic error', async () => {
    const coreDb = openCoreDb(mkdtempSync(join(tmpdir(), 'openkit-provenance-admission-')));
    applyMigrations(coreDb);
    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: LOCAL_USER_ID,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    const turn = await createAssignedTurn(
      store,
      'ws_00000000-0000-7000-8000-000000000001',
      'th_00000000-0000-7000-8000-000000000001',
      'Require unsupported provenance'
    );
    const backend = new FakeWorkerGovernanceBackend();
    const validation = vi
      .spyOn(backend, 'validatePackage')
      .mockImplementation(async (...args: [AgentEnvironmentPackage]) => {
        const environmentPackage = args[0];
        return validateAgentEnvironmentPackageForBackend(environmentPackage, {
          capabilities: environmentPackage.backend.requiredCapabilities.filter(
            (capability) => capability !== 'worker.runtime-provenance.v1'
          ),
          dynamicCapabilities: [],
          kind: 'openshell',
        });
      });
    const executor = new WorkerGovernanceTurnExecutor({
      fileAdmission: new FileStorageAdmission(coreDb.dataRoot, () => 0n),
      backend,
      coreDb,
      now: () => '2026-07-15T00:00:01.000Z',
    });
    try {
      const execution = startWithExecutorAttempt(
        coreDb,
        executor,
        store,
        turn,
        testEntityId('launch', 'as_unsupported_provenance'),
        '2026-07-15T00:00:00.000Z',
        'Require unsupported provenance',
        {
          agentSetup: createTestAgentSetup({
            requiredCapabilities: [
              'trusted-worker-inference-relay',
              'worker.runtime-provenance.v1',
            ],
          }),
          triggerActor: turn.triggerActor,
          workspaceRoots: [],
        }
      );
      const failure = await execution.catch((error: unknown) => error);
      expect(validation).toHaveBeenCalledOnce();
      expect(backend.calls).toEqual([]);
      expect(failure).toBeInstanceOf(DeterministicAgentPreparationError);
      expect(failure).toMatchObject({
        message:
          'Backend openshell does not support required capability worker.runtime-provenance.v1.',
      });
      expect(store.getTurnLineage(turn)?.launchId).toBe(null);
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('imports worker transcript records and tears down the materialized backend session', async () => {
    const coreDb = openCoreDb(mkdtempSync(join(tmpdir(), 'openkit-governance-records-')));

    applyMigrations(coreDb);

    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: LOCAL_USER_ID,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    const turn = await createAssignedTurn(
      store,
      'ws_00000000-0000-7000-8000-000000000001',
      'th_00000000-0000-7000-8000-000000000001',
      'Run in OpenShell'
    );
    await store.updateTurn(turn.id, { agentId: 'agent_opencode_host' });
    const completedAt = new Date(
      new Date(turn.startedAt ?? Date.now()).getTime() + 1000
    ).toISOString();
    const backend = new FakeWorkerGovernanceBackend({
      sandboxName: testEntityId('sbxi', 'sandbox_governance_1'),
    });
    const cleanupSession = vi.spyOn(backend, 'cleanupSession');
    const executor = await createAdmittedModeledWorkerExecutor(
      {
        fileAdmission: new FileStorageAdmission(coreDb.dataRoot, () => 0n),
        backend,
        coreDb,
        createLaunchId: () => testEntityId('launch', 'as_governance_1'),
        environmentBackend: {
          kind: 'openshell',
        },
        now: () => completedAt,
      },
      true
    );

    await startWithExecutorAttempt(
      coreDb,
      executor,
      store,
      turn,
      testEntityId('launch', 'as_governance_1'),
      completedAt,
      'Run in OpenShell',
      {
        agentSetup: createTestAgentSetup({
          agentId: 'agent_opencode_host',
          displayName: 'OpenCode Agent',
          provider: {
            model: 'gpt-5-codex',
            origin: 'server-providers',
            providerId: 'agent-openrouter',
            secretRef: null,
          },
        }),
        requestId: '00000000-0000-4000-8000-000000000201',
        triggerActor: {
          kind: 'automation',
          id: 'auto_00000000-0000-7e2e-a60f-87453e67b1c8',
          responsibleUserId: 'usr_00000000-0000-7000-8000-000000000001',
        },
        workspaceCwd: null,
        ...remoteGitInputFixture(),
      }
    );

    expect(backend.calls).toEqual([
      'materialize',
      'submit',
      'collectEvidence',
      'collectTranscript',
      'collectWorkspaceChanges',
      'cleanupSession',
    ]);
    expect(cleanupSession).toHaveBeenCalledOnce();
    expect(cleanupSession.mock.calls[0]).toHaveLength(1);
    expect(backend.lastPackage?.extensions.openkit).toMatchObject({
      turnInput: 'Run in OpenShell',
    });
    expect(backend.lastPackage?.scope.triggerActor).toEqual({
      kind: 'automation',
      id: 'auto_00000000-0000-7e2e-a60f-87453e67b1c8',
      responsibleUserId: 'usr_00000000-0000-7000-8000-000000000001',
    });
    expect(backend.lastPackage?.agent).toEqual({
      agentId: 'agent_opencode_host',
      capabilityRequests: [],
      displayName: 'OpenCode Agent',
      instructions: [],
      profileId: 'default',
      profileKind: null,
      runtimeKind: 'codex',
      runtimeVersion: 'test',
    });
    expect(backend.lastPackage?.llm.routes[0]?.model).toBe('openai/gpt-5.2');
    const expectedWorktree = `/workspace/worktrees/${workerStorageDefaultWorkSlotRef(
      workspaceIdForOwner(turn.owner),
      turn.threadId
    )}`;
    expect(backend.lastPackage?.runtime.command.workingDirectory).toBe(expectedWorktree);
    expect(backend.lastContext?.workspaceRoots).toEqual([
      expect.objectContaining({
        id: 'repo',
        sourceKind: 'remote-git',
        workerPath: '/workspace/openkit',
      }),
    ]);
    expect(store.getTurnById(turn.id)).toMatchObject({
      agentId: 'agent_opencode_host',
      agentProfileId: 'default',
      status: 'completed',
      completedAt,
    });
    expect(store.getTurnLineage(turn)?.launchId).toBe(testEntityId('launch', 'as_governance_1'));
    expect(backend.lastPackage?.snapshotId).toBe(
      `aepsnap_${turn.id}_${testEntityId('launch', 'as_governance_1')}`
    );
    expect(sessionCompatibilityKeyFromPackage(backend.lastPackage!)).toMatch(
      /^sha256:[0-9a-f]{64}$/
    );
    expect(store.getTurnById(turn.id)).not.toHaveProperty('environmentPackageSnapshot');
    expect(
      store
        .listThreadItems(
          'ws_00000000-0000-7000-8000-000000000001',
          'th_00000000-0000-7000-8000-000000000001'
        )
        .filter((item) => item.type === 'assistant-message')
    ).toEqual([
      expect.objectContaining({
        text: 'Governed worker completed the task.',
        status: 'completed',
      }),
    ]);
    expect(store.listArtifacts('ws_00000000-0000-7000-8000-000000000001')).toEqual([]);
    const workspaceDb = openTestWorkspaceDb(coreDb);
    expect(
      listWorkspaceInputSnapshots(workspaceDb, 'ws_00000000-0000-7000-8000-000000000001')
    ).toEqual([
      expect.objectContaining({
        id: expect.stringMatching(/^wis_/),
        resourceId: 'repo',
        strategy: 'git',
      }),
    ]);
    expect(
      listWorkspaceMaterializationRecords(workspaceDb, 'ws_00000000-0000-7000-8000-000000000001')
    ).toEqual([
      expect.objectContaining({
        id: expect.stringMatching(/^wmr_/),
        inputSnapshotId: expect.stringMatching(/^wis_/),
        materializedRootRef: expectedWorktree,
        workerSessionId: testEntityId('sbxi', 'sandbox_governance_1'),
      }),
    ]);
    expect(
      listBackendWorkspaceHandles(workspaceDb, 'ws_00000000-0000-7000-8000-000000000001')
    ).toEqual([
      expect.objectContaining({
        cleanupStatus: 'cleaned',
        packageSnapshotId: `aepsnap_${turn.id}_${testEntityId('launch', 'as_governance_1')}`,
        workerSessionId: testEntityId('sbxi', 'sandbox_governance_1'),
      }),
    ]);
    expect(
      listWorkspaceRuntimeEvidence(workspaceDb, 'ws_00000000-0000-7000-8000-000000000001').filter(
        (record) => record.phase === 'teardown'
      )
    ).toEqual([
      expect.objectContaining({
        launchId: testEntityId('launch', 'as_governance_1'),
        backendType: 'openshell',
        backendVersion: '0.0.63',
        outcome: 'succeeded',
        phase: 'teardown',
        placement: 'local',
        stopReason: 'completed',
        summary: 'Worker backend teardown succeeded.',
        threadId: 'th_00000000-0000-7000-8000-000000000001',
        turnId: turn.id,
        workerImage: 'openkit/worker-codex:dev',
      }),
    ]);
    expect(listWorkspaceChangeSets(workspaceDb, 'ws_00000000-0000-7000-8000-000000000001')).toEqual(
      []
    );
    expect(
      listWorkspaceSyncReviews(workspaceDb, 'ws_00000000-0000-7000-8000-000000000001')
    ).toEqual([]);
    expect(
      requireAgentEnvironmentPackageSnapshot(
        workspaceDb,
        'ws_00000000-0000-7000-8000-000000000001',
        `aepsnap_${turn.id}_${testEntityId('launch', 'as_governance_1')}`
      )
    ).toMatchObject({
      snapshotId: `aepsnap_${turn.id}_${testEntityId('launch', 'as_governance_1')}`,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      turnId: turn.id,
      launchId: testEntityId('launch', 'as_governance_1'),
      agentId: 'agent_opencode_host',
    });

    workspaceDb.sqlite.close();
    coreDb.sqlite.close();
  });

  it.each(['failed', 'completed', 'over-16-kib'] as const)(
    'preserves accepted diagnostics in one failure closeout log: %s',
    async (kind) => {
      const coreDb = openCoreDb(mkdtempSync(join(tmpdir(), 'openkit-failure-log-')));
      applyMigrations(coreDb);
      const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId: LOCAL_USER_ID,
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      });
      const turn = await createAssignedTurn(
        store,
        'ws_00000000-0000-7000-8000-000000000001',
        'th_00000000-0000-7000-8000-000000000001',
        'Inspect failure diagnostics'
      );
      const diagnostics = {
        ...(kind === 'over-16-kib'
          ? Object.fromEntries(
              Array.from({ length: 17 }, (_, index) => [`summary${index}`, 'x'.repeat(1000)])
            )
          : {}),
        timeline: JSON.stringify({
          startedAt: '2026-10-05T00:00:00.000Z',
          entries: Array.from({ length: 8 }, (_, ms) => ({
            label: 'heartbeat',
            reason: 'accepted',
            ms,
            durationMs: 0,
          })),
          dropped: 0,
        }),
      };
      const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const executor = await createAdmittedModeledWorkerExecutor(
        {
          fileAdmission: new FileStorageAdmission(coreDb.dataRoot, () => 0n),
          awaitWorkerCompletion: async () => ({
            acceptedAt: '2026-07-15T00:00:03.000Z',
            status: kind === 'completed' ? 'completed' : 'failed',
            stopReason: kind === 'completed' ? 'completed' : 'error',
            diagnostics,
          }),
          backend: new FakeWorkerGovernanceBackend(),
          coreDb,
          createLaunchId: () => testEntityId('launch', 'as_failure_log'),
          environmentBackend: { kind: 'openshell' },
          now: () => '2026-07-15T00:00:03.000Z',
        },
        'publish'
      );
      try {
        await startWithExecutorAttempt(
          coreDb,
          executor,
          store,
          turn,
          testEntityId('launch', 'as_failure_log'),
          '2026-07-15T00:00:00.000Z',
          'Inspect failure diagnostics',
          {
            agentSetup: createTestAgentSetup(),
            requestId: '00000000-0000-4000-8000-000000000253',
            triggerActor: turn.triggerActor,
            workspaceRoots: [],
          }
        );
        // Other fixed diagnostic owners may also write stderr during the same Turn.
        const failureRecords = log.mock.calls
          .map(([line]) => JSON.parse(String(line)))
          .filter((record) => record.event === 'worker.turn.failed');
        if (kind === 'completed') {
          expect(failureRecords).toHaveLength(0);
        } else {
          expect(failureRecords).toHaveLength(1);
          const record = failureRecords[0];
          expect(record).toMatchObject({
            event: 'worker.turn.failed',
            turnId: turn.id,
            status: 'failed',
            diagnostics: { timeline: diagnostics.timeline },
          });
          expect(record.diagnostics).toEqual(diagnostics);
          expect(record).not.toHaveProperty('droppedDiagnostics');
          if (kind === 'over-16-kib') {
            const bytes = Buffer.byteLength(JSON.stringify(diagnostics));
            expect(bytes).toBeGreaterThan(16 * 1024);
            expect(bytes).toBeLessThan(64 * 1024);
            expect(Object.keys(diagnostics).at(-1)).toBe('timeline');
          }
        }
      } finally {
        log.mockRestore();
        coreDb.sqlite.close();
      }
    }
  );

  it.each([
    'none',
    'native-cause',
    'native-summary',
    'stream-failed',
    'unsupported-feature',
    'unsupported-later-success',
    'unsupported-other-package',
    'unknown-code',
  ] as const)(
    'collects durable outputs and preserves a failed worker status with %s inference',
    async (inference) => {
      const coreDb = openCoreDb(mkdtempSync(join(tmpdir(), 'openkit-governance-failed-status-')));
      applyMigrations(coreDb);
      const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId: LOCAL_USER_ID,
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      });
      const turn = await createAssignedTurn(
        store,
        'ws_00000000-0000-7000-8000-000000000001',
        'th_00000000-0000-7000-8000-000000000001',
        'Observe failed worker status'
      );
      const launchId = testEntityId('launch', 'as_failed_status_1');
      const packageSnapshotId = `aepsnap_${turn.id}_${launchId}`;
      const sandboxBindingRef = 'lease-binding:failed-status';
      // Scheduler dispatch carries the admission request into the Turn start, as production does.
      const requestId = '00000000-0000-4000-8000-000000000253';
      await recordExecutorAttempt(coreDb, {
        launchId,
        packageSnapshotId,
        requestId,
        sandboxBindingRef,
        threadId: turn.threadId,
        turnId: turn.id,
      });
      const backend = new FakeWorkerGovernanceBackend();
      const executor = await createAdmittedModeledWorkerExecutor(
        {
          fileAdmission: new FileStorageAdmission(coreDb.dataRoot, () => 0n),
          awaitWorkerCompletion: async () => {
            backend.calls.push('awaitWorkerCompletion');
            if (
              inference !== 'none' &&
              inference !== 'native-cause' &&
              inference !== 'native-summary'
            ) {
              const workspaceDb = openWorkspaceDb(coreDb.dataRoot, workspaceIdForOwner(turn.owner));
              try {
                const call = await startCapabilityCall({
                  callId: 'cap_00000000-0000-7f2b-b135-926773b575d9',
                  workspaceDb,
                  workspaceId: workspaceIdForOwner(turn.owner),
                  threadId: turn.threadId,
                  turnId: turn.id,
                  launchId,
                  packageSnapshotId:
                    inference === 'other-package' || inference === 'unsupported-other-package'
                      ? 'aepsnap_other'
                      : packageSnapshotId,
                  authorityActor: { kind: 'user', id: ensureLocalUser(coreDb) },
                  capabilityId: 'llm.responses',
                  family: 'llm',
                  operation: 'responses',
                  serviceRef: 'worker-inference-gateway',
                  redactionClass: 'metadata-only',
                  now: new Date('2026-07-15T00:00:01Z'),
                });
                await finishCapabilityCall({
                  workspaceDb,
                  callId: call.id,
                  status: 'failed',
                  errorCode: inference.startsWith('unsupported-')
                    ? 'unsupported_gateway_feature'
                    : inference === 'unknown-code'
                      ? 'unknown-internal-detail'
                      : 'worker_inference_stream_failed',
                });
                if (inference === 'later-success' || inference === 'unsupported-later-success') {
                  const retry = await startCapabilityCall({
                    ...call.context,
                    callId: 'cap_00000000-0000-7158-864b-fa1dd313e4c0',
                    workspaceDb,
                    now: new Date('2026-07-15T00:00:02Z'),
                  });
                  await finishCapabilityCall({
                    workspaceDb,
                    callId: retry.id,
                    status: 'succeeded',
                  });
                }
              } finally {
                workspaceDb.sqlite.close();
              }
            }
            return {
              acceptedAt: '2026-07-15T00:00:03.000Z',
              status: 'failed' as const,
              stopReason: 'error',
              ...(inference === 'native-cause'
                ? {
                    diagnostics: {
                      failureCause: 'DeepSeek model returned a completed response with no content.',
                    },
                  }
                : inference === 'native-summary'
                  ? { diagnostics: { native: 'Native setup failed' } }
                  : {}),
            };
          },
          backend,
          coreDb,
          createLaunchId: () => launchId,
          environmentBackend: {
            kind: 'openshell',
          },
          now: () => '2026-07-15T00:00:03.000Z',
        },
        'publish'
      );

      await expect(
        executor.startTurn(store, turn.id, 'Observe failed worker status', {
          attemptId: testEntityId('attempt', `lease_${turn.id}`),
          launchId,
          agentSetup: createTestAgentSetup(),
          requestId,
          sandboxBindingRef,
          triggerActor: turn.triggerActor,
          workspaceRoots: [],
        })
      ).resolves.toBeUndefined();
      expect(backend.calls).toEqual([
        'materialize',
        'submit',
        'awaitWorkerCompletion',
        'collectEvidence',
        'collectTranscript',
        'collectWorkspaceChanges',
        'cleanupSession',
      ]);
      expect(store.getTurnById(turn.id).status).toBe('failed');
      const expectedError = {
        code:
          inference === 'unsupported-feature'
            ? 'unsupported_gateway_feature'
            : 'worker_governance_turn_failed',
        message:
          inference === 'unsupported-feature'
            ? 'The Gateway cannot preserve the requested features for the selected model route. Choose a compatible model route and start a new Task in the same Thread to continue its native conversation. If you need a fresh native conversation, start the Task in a new Thread.'
            : inference === 'native-cause'
              ? 'DeepSeek model returned a completed response with no content.'
              : inference === 'native-summary'
                ? 'Native setup failed'
                : 'Worker reported terminal status: failed.' +
                  (inference === 'stream-failed'
                    ? ' Last worker inference stream failed before completion.'
                    : ''),
      };
      expect(store.getTurnById(turn.id).error).toEqual(expectedError);
      if (inference === 'native-cause') {
        for (const canary of [
          ['sk', 'reviewerSyntheticToken123'].join('-'),
          '/private/customer/project/payroll.txt',
          'CONFIDENTIAL_PROMPT_CANARY',
        ])
          expect(store.getTurnById(turn.id).error?.message).not.toContain(canary);
      }
      expect(store.getTurnEvents(turn.id)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            data: expect.objectContaining({
              stopReason: 'error',
              type: 'turn-completed',
              turn: expect.objectContaining({ error: expectedError }),
            }),
            event: 'turn.completed',
          }),
        ])
      );
      coreDb.sqlite.close();
    }
  );

  it('keeps the interrupted Turn and original launch after an aborted final', async () => {
    const coreDb = openCoreDb(mkdtempSync(join(tmpdir(), 'openkit-governance-retained-')));
    applyMigrations(coreDb);
    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: LOCAL_USER_ID,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    const turn = await createAssignedTurn(
      store,
      'ws_00000000-0000-7000-8000-000000000001',
      'th_00000000-0000-7000-8000-000000000001',
      'Interrupt a resident worker'
    );
    const launchId = testEntityId('launch', 'as_retained_1');
    const sandboxBindingRef = 'lease-binding:retained';
    await recordExecutorAttempt(coreDb, {
      requestId: '00000000-0000-4000-8000-000000000256',
      launchId,
      packageSnapshotId: `aepsnap_${turn.id}_${launchId}`,
      sandboxBindingRef,
      threadId: turn.threadId,
      turnId: turn.id,
    });
    const backend = new FakeWorkerGovernanceBackend();
    const executor = await createAdmittedModeledWorkerExecutor(
      {
        fileAdmission: new FileStorageAdmission(coreDb.dataRoot, () => 0n),
        awaitWorkerCompletion: async () => ({
          acceptedAt: '2026-07-15T00:00:03.000Z',
          status: 'interrupted' as const,
          stopReason: 'aborted',
        }),
        backend,
        coreDb,
        createLaunchId: () => launchId,
        now: () => '2026-07-15T00:00:03.000Z',
      },
      'publish'
    );

    try {
      await executor.startTurn(store, turn.id, 'Interrupt a resident worker', {
        attemptId: testEntityId('attempt', `lease_${turn.id}`),
        launchId,
        agentSetup: createTestAgentSetup(),
        requestId: '00000000-0000-4000-8000-000000000256',
        sandboxBindingRef,
        triggerActor: turn.triggerActor,
        workspaceRoots: [],
      });

      expect(store.getTurnById(turn.id)).toMatchObject({
        error: { code: 'worker_governance_turn_cancelled' },
        status: 'interrupted',
      });
      expect(store.getTurnLineage(turn)?.launchId).toBe(launchId);
      expect(backend.calls.at(-1)).toBe('cleanupSession');
    } finally {
      coreDb.sqlite.close();
    }
  });

  it.each([false, true])(
    'continues without a report or backend binding with earlier run=%s',
    async (prior) => {
      const coreDb = openCommitFixtureCore();
      const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId: LOCAL_USER_ID,
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      });
      if (prior)
        await recordEarlierWorkerRun(coreDb, store, testEntityId('launch', 'as_unproved_old'));
      const turn = await createAssignedTurn(
        store,
        'ws_00000000-0000-7000-8000-000000000001',
        'th_00000000-0000-7000-8000-000000000001',
        'Continue without native proof'
      );
      const backend = new FakeWorkerGovernanceBackend();
      backend.prepareHarnessContinuity = async () => 'absent';
      const executor = new WorkerGovernanceTurnExecutor({
        // Keep the existing deterministic fixture clock across the native owner boundary.
        now: () => new Date().toISOString(),
        fileAdmission: new FileStorageAdmission(coreDb.dataRoot, () => 0n),
        backend,
        coreDb,
        readNanoHostEnvironment: await readCommitFixtureEnvironment(coreDb),
      });
      const input = {
        agentSetup: createTestAgentSetup(),
        freshLaunchId: testEntityId('launch', 'as_unproved_next'),
        requestId: null,
        turn,
        turnInput: 'Continue without native proof',
        workspaceRoots: [],
      };
      const prepared = await executor.prepareLaunchForTurn(store, input);
      expect(prepared.launchId).toBe(input.freshLaunchId);
      expect(prepared.workerStorageChoice).toBeUndefined();
      acquireCommitFixtureAttempt(coreDb, input, 'attempt_00000000-0000-7013-9cb3-2da0ca46ed8e');
      expect(
        await executor.commitPreparedLaunchForTurn(store, {
          prepared,
          preparation: input,
          attemptId: 'attempt_00000000-0000-7013-9cb3-2da0ca46ed8e',
        })
      ).toBeUndefined();
      expect(reportedLaunch(coreDb, turn.threadId)).toBeNull();
      expect(backend.calls).toEqual([]);
    }
  );

  it.each(['missing', 'fresh', 'different-storage', 'different-slot'])(
    'refuses continuation before planning or effects when attachment choice is $0',
    async (violation) => {
      const coreDb = openCommitFixtureCore();
      const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId: LOCAL_USER_ID,
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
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
          db.sqlite.close();
        }
      }
      const backend = new FakeWorkerGovernanceBackend();
      const inspect = vi.fn(async () => 'absent' as const);
      Object.assign(backend, { prepareHarnessContinuity: inspect });
      const executor = new WorkerGovernanceTurnExecutor({
        // Keep the existing deterministic fixture clock across the native owner boundary.
        now: () => new Date().toISOString(),
        backend,
        coreDb,
      });
      const turn = await createAssignedTurn(
        store,
        'ws_00000000-0000-7000-8000-000000000001',
        'th_00000000-0000-7000-8000-000000000001',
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
      if (violation !== 'missing')
        expect(reportedLaunch(coreDb, turn.threadId)?.nativeHandleDigest).toBe('a'.repeat(64));
    }
  );

  it('rejects a changed or missing attachment generation on the original live launch', async () => {
    const f = await launchFinalReviewWorker(
      'ready_generation',
      async (coreDb) => {
        const agentSetup = createTestAgentSetup({
          requiredCapabilities: ['trusted-worker-inference-relay'],
        });
        await admitTestNativeEnvironmentForRoot(coreDb, agentSetup.manifest);
        return { agentSetup };
      },
      { realNative: true }
    );
    try {
      const run = originalRun(f.coreDb, f.turn)!;
      const { retainedStorage, launchId } = run.launch;
      const digest = 'a'.repeat(64);
      for (const attachmentGeneration of [retainedStorage.attachmentGeneration + 1, undefined]) {
        await expect(
          f.executor.recordNativeHandleDigest(f.store, launchId, digest, {
            ...retainedStorage,
            attachmentGeneration: attachmentGeneration!,
          })
        ).rejects.toThrow('Worker report conflicts with its launch');
        expect(originalRun(f.coreDb, f.turn)).toEqual(run);
      }
      await f.admitted.complete();
      await f.executor.recordNativeHandleDigest(f.store, launchId, digest, retainedStorage);
      expect(reportedLaunch(f.coreDb, f.turn.threadId)).toMatchObject({
        launchId,
        nativeHandleDigest: digest,
        retainedStorage,
      });
      await expect(
        f.executor.recordNativeHandleDigest(f.store, launchId, 'b'.repeat(64), retainedStorage)
      ).rejects.toThrow();
      expect(reportedLaunch(f.coreDb, f.turn.threadId)?.nativeHandleDigest).toBe(digest);
    } finally {
      await f.dispose();
    }
  });

  it.each([
    {
      expected: { digest: 'b'.repeat(64), locator: testEntityId('launch', 'as_a_newer') },
      name: 'uses the last report even when the clock moves backwards',
      sessions: [
        {
          createdAt: '2026-07-15T00:00:03.000Z',
          digest: 'a'.repeat(64),
          id: testEntityId('launch', 'as_z_older'),
        },
        {
          createdAt: '2026-07-15T00:00:02.000Z',
          digest: 'b'.repeat(64),
          id: testEntityId('launch', 'as_a_newer'),
        },
      ],
    },
    {
      expected: { digest: 'a'.repeat(64), locator: testEntityId('launch', 'as_z_older') },
      name: 'preserves the previous report across a later run without proof',
      sessions: [
        {
          createdAt: '2026-07-15T00:00:01.000Z',
          digest: 'a'.repeat(64),
          id: testEntityId('launch', 'as_z_older'),
        },
        {
          createdAt: '2026-07-15T00:00:02.000Z',
          digest: null,
          id: testEntityId('launch', 'as_a_newer'),
        },
      ],
    },
    {
      expected: null,
      name: 'starts a new conversation when neither run reported a handle',
      sessions: [
        {
          createdAt: '2026-07-15T00:00:01.000Z',
          digest: null,
          id: testEntityId('launch', 'as_z_older'),
        },
        {
          createdAt: '2026-07-15T00:00:02.000Z',
          digest: null,
          id: testEntityId('launch', 'as_a_newer'),
        },
      ],
    },
    {
      expected: { digest: 'b'.repeat(64), locator: testEntityId('launch', 'as_a_newer') },
      name: 'uses the reported binding even when creation timestamps tie',
      sessions: [
        {
          createdAt: '2026-07-15T00:00:02.000Z',
          digest: 'a'.repeat(64),
          id: testEntityId('launch', 'as_z_older'),
        },
        {
          createdAt: '2026-07-15T00:00:02.000Z',
          digest: 'b'.repeat(64),
          id: testEntityId('launch', 'as_a_newer'),
        },
      ],
    },
  ])('selects the successor resume pair: $name', async ({ expected, sessions }) => {
    const coreDb = openCoreDb(mkdtempSync(join(tmpdir(), 'openkit-governance-predecessor-')));
    applyMigrations(coreDb);
    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: LOCAL_USER_ID,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    for (const session of sessions) {
      await recordEarlierWorkerRun(coreDb, store, session.id, {
        createdAt: session.createdAt,
        digest: session.digest,
      });
    }
    const backend = new FakeWorkerGovernanceBackend();
    const executor = await createAdmittedModeledWorkerExecutor(
      {
        // Keep the existing deterministic fixture clock across the native owner boundary.
        now: () => new Date().toISOString(),
        fileAdmission: new FileStorageAdmission(coreDb.dataRoot, () => 0n),
        backend,
        coreDb,
      },
      true
    );
    const turn = await createAssignedTurn(
      store,
      'ws_00000000-0000-7000-8000-000000000001',
      'th_00000000-0000-7000-8000-000000000001',
      'Successor turn'
    );
    try {
      const started = startWithExecutorAttempt(
        coreDb,
        executor,
        store,
        turn,
        testEntityId('launch', 'as_successor'),
        new Date().toISOString(),
        'Successor turn',
        {
          agentSetup: createTestAgentSetup(),
          requestId: '00000000-0000-4000-8000-000000000272',
          triggerActor: turn.triggerActor,
          workspaceRoots: [],
        }
      );
      await started;
      expect(backend.lastContext?.nativeResume).toEqual(expected);
    } finally {
      coreDb.sqlite.close();
    }
  });

  it.each([
    {
      finalStatus: 'completed',
      stopReason: 'completed',
      turnStatus: 'completed',
    },
    {
      finalStatus: 'completed',
      stopReason: 'completed',
      turnStatus: 'completed',
      routeHashEcho: true,
    },
    {
      artifactRecoveryRequired: true,
      finalStatus: 'completed',
      stopReason: 'completed',
      turnStatus: 'completed',
    },
    {
      artifactCollectionInvalid: true,
      finalStatus: 'completed',
      stopReason: 'completed',
      turnStatus: 'completed',
    },
    {
      artifactCollectionInvalid: true,
      finalStatus: 'completed',
      stopReason: 'completed',
      terminalProjectionFailure: 'turn',
      turnStatus: 'completed',
    },
    {
      finalStatus: 'blocked',
      stopReason: 'length',
      turnStatus: 'completed',
    },
    {
      finalStatus: 'blocked',
      stopReason: 'budget_exhausted',
      turnStatus: 'completed',
    },
    {
      finalStatus: 'cancelled',
      stopReason: 'aborted',
      turnStatus: 'interrupted',
    },
    {
      finalStatus: 'interrupted',
      stopReason: 'aborted',
      turnStatus: 'interrupted',
    },
    {
      finalStatus: 'failed',
      stopReason: 'error',
      turnStatus: 'failed',
    },
    {
      finalStatus: 'degraded',
      stopReason: 'error',
      turnStatus: 'failed',
    },
    {
      finalStatus: 'lost',
      stopReason: 'error',
      turnStatus: 'failed',
    },
  ] as const)(
    'resumes the normal closeout path after restart for $finalStatus/$stopReason',
    async (testCase) => {
      const { finalStatus, stopReason, turnStatus } = testCase;
      const requestId = '00000000-0000-4000-8000-000000000254';
      const coreDb = openCoreDb(mkdtempSync(join(tmpdir(), 'openkit-governance-completion-gate-')));
      applyMigrations(coreDb);
      const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId: LOCAL_USER_ID,
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      });
      const turn = await createAssignedTurn(
        store,
        'ws_00000000-0000-7000-8000-000000000001',
        'th_00000000-0000-7000-8000-000000000001',
        'Wait for durable worker completion'
      );
      const launchId = testEntityId('launch', 'as_completion_gate_1');
      const packageSnapshotId = `aepsnap_${turn.id}_${launchId}`;
      const sandboxBindingRef = 'lease-binding:completion-gate';
      await recordExecutorAttempt(coreDb, {
        launchId,
        packageSnapshotId,
        requestId,
        sandboxBindingRef,
        threadId: turn.threadId,
        turnId: turn.id,
      });
      const backend = new FakeWorkerGovernanceBackend();
      backend.artifactRecoveryRequired = 'artifactRecoveryRequired' in testCase;
      backend.artifactCollectionInvalid = 'artifactCollectionInvalid' in testCase;
      if ('routeHashEcho' in testCase) {
        backend.assistantText = `Echo ${[17, 34, 51].map((byte) => Buffer.alloc(32, byte).toString('base64url')).join(' ')}.`;
      }
      const completion = new Promise<void>(() => {});
      let reportWaiterStarted!: () => void;
      const waiterStarted = new Promise<void>((resolve) => {
        reportWaiterStarted = resolve;
      });
      let awaitedEnvironmentPackage: AgentEnvironmentPackage | null = null;
      let awaitedLeaseId: string | null = null;
      const awaitWorkerCompletion = vi.fn(
        async (environmentPackage: AgentEnvironmentPackage, leaseId: string) => {
          awaitedEnvironmentPackage = environmentPackage;
          awaitedLeaseId = leaseId;
          reportWaiterStarted();
          await completion;
        }
      );
      // The factory mounts the Worker executor with its admitted NanoHost joins.
      const executor = await createAdmittedModeledWorkerExecutor({
        fileAdmission: new FileStorageAdmission(coreDb.dataRoot, () => 0n),
        awaitWorkerCompletion,
        backend,
        coreDb,
        createLaunchId: () => launchId,
        environmentBackend: {
          kind: 'openshell',
        },
        now: () => '2026-07-15T00:00:03.000Z',
      });
      const execution = executor.startTurn(store, turn.id, 'Wait for durable worker completion', {
        attemptId: testEntityId('attempt', `lease_${turn.id}`),
        launchId,
        agentSetup: createTestAgentSetup(),
        requestId,
        sandboxBindingRef,
        triggerActor: turn.triggerActor,
        workspaceRoots: [],
      });

      const firstBoundary = await Promise.race([
        waiterStarted.then(() => 'waiter-started' as const),
        execution.then(() => 'execution-finished' as const),
      ]);

      expect(firstBoundary).toBe('waiter-started');
      expect(awaitWorkerCompletion).toHaveBeenCalledTimes(1);
      expect(awaitedEnvironmentPackage).toMatchObject({ snapshotId: packageSnapshotId });
      expect(awaitedLeaseId).toBe(testEntityId('attempt', `lease_${turn.id}`));
      expect(backend.calls).toEqual(['materialize', 'submit']);
      const session = await readAdmittedBackendSession(
        coreDb,
        testEntityId('attempt', `lease_${turn.id}`)
      );
      if (!awaitedEnvironmentPackage || !session) {
        throw new Error('Restart fixture did not reach the durable launch boundary.');
      }
      const original = readRetainedNanoHostSubmission(coreDb, session.attemptId);
      const admittedOwner = currentAdmittedTestNanoHostOwner(coreDb);
      if (!original || !admittedOwner) throw new Error('Restart fixture has no original grant.');
      const lineage = nanoHostWorkerLineage(original);
      const acceptedAt = '2026-07-15T00:00:04.000Z';
      const terminalData = {
        status: finalStatus,
        stopReason,
        ...(finalStatus === 'failed'
          ? {
              diagnostics: {
                failureCause: 'DeepSeek model returned a completed response with no content.',
              },
            }
          : {}),
      };
      await admittedOwner.workerControlFinalStatus({
        lineage,
        sandboxBindingRef,
        tokenHash: 'a'.repeat(64),
        payload: { sequence: 1, terminalData, acceptedAt, eventAcceptedAt: acceptedAt },
      });
      const readback = (
        await readAdmittedNanoHostNamed(coreDb, 'nanohost.core-final-readback', [
          session.attemptId,
          null,
        ])
      ).readback;
      if (readback?.state !== 'settled') throw new Error('Restart fixture has no committed final.');
      const finalEvent = JSON.stringify(
        buildWorkerCanonicalTerminalEventRecord({ lineage, sequence: 1, data: terminalData })
      );
      const collectTranscript = backend.collectTranscript.bind(backend);
      vi.spyOn(backend, 'collectTranscript').mockImplementation(async (...args) => {
        const transcript = await collectTranscript(...args);
        return {
          ...transcript,
          eventsJsonl: [transcript.eventsJsonl?.trimEnd(), finalEvent, '']
            .filter((line) => line !== undefined)
            .join('\n'),
        };
      });
      const reopensStore = finalStatus === 'failed' || 'routeHashEcho' in testCase;
      const reopenedCoreDb = reopensStore ? openCoreDb(coreDb.dataRoot) : coreDb;
      const reopenedStore = reopensStore
        ? await createDemoStore({ dataRoot: coreDb.dataRoot })
        : store;
      const restartedOwner = currentAdmittedTestNanoHostOwner(reopenedCoreDb);
      if (!restartedOwner) throw new Error('Restart fixture has no admitted NanoHost owner.');
      // The restarted executor mounts the modeled Worker join set: this direct start has no
      // scheduler-consumed turn.start receipt, which terminal scope release proves separately.
      const { releaseTerminalScopes: _scopeRelease, ...restartJoins } =
        testWorkerExecutorNanoHostJoins({ value: { owner: restartedOwner } });
      const restartedExecutor = new WorkerGovernanceTurnExecutor({
        fileAdmission: new FileStorageAdmission(reopenedCoreDb.dataRoot, () => 0n),
        backend,
        coreDb: reopenedCoreDb,
        environmentBackend: {
          kind: 'openshell',
        },
        now: () => '2026-07-15T00:00:04.000Z',
        ...restartJoins,
      });

      if ('artifactRecoveryRequired' in testCase || 'artifactCollectionInvalid' in testCase) {
        const cleanupSession = vi.spyOn(backend, 'cleanupSession');
        const terminalEvents = () =>
          store.getTurnEvents(turn.id).filter((event) => event.event === 'turn.completed');
        const readSession = async () => {
          const retained = await readAdmittedBackendSession(coreDb, session.attemptId);
          if (!retained) throw new Error('Restart recovery lost the original backend session.');
          return retained;
        };
        const executionId = readback.grant.execution.executionId;
        const readExclusions = () =>
          coreDb.sqlite
            .prepare('SELECT exclusion_refs_json FROM control_executions WHERE id = ?')
            .pluck()
            .get(executionId);
        const releaseReceipts = () =>
          coreDb.sqlite
            .prepare(
              "SELECT COUNT(*) FROM control_execution_steps WHERE execution_id = ? AND step_id = 'worker-terminal-release' AND state = 'completed'"
            )
            .pluck()
            .get(executionId);
        const exclusions = readExclusions();
        expect(exclusions).toEqual(expect.any(String));
        expect(JSON.parse(String(exclusions)).length).toBeGreaterThan(0);
        const expectHeld = async () => {
          expect(
            (
              await readAdmittedNanoHostNamed(coreDb, 'nanohost.core-final-readback', [
                session.attemptId,
                null,
              ])
            ).readback
          ).toEqual(readback);
          expect(store.getTurnById(turn.id)).toMatchObject({ status: 'running' });
          expect(store.getTurnLineage(turn)?.launchId).toBe(launchId);
          expect(
            attempts.requireSchedulerExecutionAttempt(coreDb, session.attemptId)
          ).toMatchObject({
            phase: 'closing',
            fenceRef: null,
          });
          expect(readExclusions()).toEqual(exclusions);
          expect(terminalEvents()).toHaveLength(0);
          expect(releaseReceipts()).toBe(0);
          expect(restartedExecutor.isTurnExecutionActive(turn.id)).toBe(false);
        };
        const resume = async () => {
          const recovery = restartedExecutor.resumeAcceptedFinalStatus(
            store,
            awaitedEnvironmentPackage,
            await readSession(),
            readback
          );
          expect(restartedExecutor.isTurnExecutionActive(turn.id)).toBe(true);
          return recovery;
        };

        const missing = 'artifactRecoveryRequired' in testCase;
        await expect(resume()).rejects.toThrow(
          missing
            ? 'Restored Worker Artifact collection requires recovery.'
            : 'Invalid Worker Artifact collection.'
        );
        await expectHeld();
        expect(cleanupSession).not.toHaveBeenCalled();

        backend.artifactRecoveryRequired = false;
        backend.artifactCollectionInvalid = false;
        if ('terminalProjectionFailure' in testCase) {
          const fault = new Error('injected restart Turn persistence failure');
          const writer = vi
            .spyOn(getControlStoreWorkerClient(), 'terminal')
            .mockRejectedValueOnce(fault);
          try {
            await expect(resume()).rejects.toThrow(fault.message);
            expect(writer).toHaveBeenCalledOnce();
            expect(writer.mock.calls[0]?.[1]).toMatchObject({
              turn: { record: { id: turn.id, status: 'completed' } },
              products: expect.not.arrayContaining([expect.objectContaining({ kind: 'launch' })]),
            });
            await expectHeld();
          } finally {
            writer.mockRestore();
          }
        }

        const expectCompleted = async () => {
          expect(store.getTurnById(turn.id)).toMatchObject({ status: 'completed' });
          expect(store.getTurnLineage(turn)?.launchId).toBe(launchId);
          expect(await readSession()).toMatchObject({ state: 'cleaned' });
          expect(terminalEvents()).toEqual([
            expect.objectContaining({
              data: expect.objectContaining({ type: 'turn-completed', stopReason: 'completed' }),
            }),
          ]);
          expect(cleanupSession).toHaveBeenCalledOnce();
          expect(cleanupSession).toHaveBeenCalledWith(expect.any(Object));
          expect(backend.calls.filter((call) => call === 'submit')).toHaveLength(1);
          expect(restartedExecutor.isTurnExecutionActive(turn.id)).toBe(false);
        };
        await expect(resume()).resolves.toBe(turnStatus);
        await expectCompleted();
        await expect(resume()).resolves.toBe(turnStatus);
        await expectCompleted();
        coreDb.sqlite.close();
        return;
      }

      const recovery = restartedExecutor.resumeAcceptedFinalStatus(
        reopenedStore,
        awaitedEnvironmentPackage,
        session,
        readback
      );
      expect(restartedExecutor.isTurnExecutionActive(turn.id)).toBe(true);
      await expect(recovery).resolves.toBe(turnStatus);
      expect(restartedExecutor.isTurnExecutionActive(turn.id)).toBe(false);

      expect(backend.calls).toEqual([
        'materialize',
        'submit',
        'collectEvidence',
        'collectTranscript',
        'collectWorkspaceChanges',
        'cleanupSession',
      ]);
      if (reopenedCoreDb !== coreDb) reopenedCoreDb.sqlite.close();
      const durableStore = reopensStore
        ? await createDemoStore({ dataRoot: coreDb.dataRoot })
        : store;
      if ('routeHashEcho' in testCase) {
        expect(
          durableStore.listThreadItems(workspaceIdForOwner(turn.owner), turn.threadId)
        ).toContainEqual(
          expect.objectContaining({
            type: 'assistant-message',
            text: 'Echo [redacted] [redacted] [redacted].',
          })
        );
        const historyDb = openTestWorkspaceDb(coreDb);
        const scope = nativeProductScope(coreDb.dataRoot, turn.owner);
        const history = (
          historyDb.sqlite
            .prepare(
              "SELECT content_json FROM control_product_entries WHERE kind='item' AND turn_id=? ORDER BY sequence"
            )
            .all(turn.id) as { content_json: string }[]
        )
          .map((row) => {
            return readRetainedBodyBytes(
              scope.contentMount.root,
              JSON.parse(row.content_json)
            ).toString('utf8');
          })
          .join('\n');
        historyDb.sqlite.close();
        for (const byte of [17, 34, 51])
          expect(history).not.toContain(Buffer.alloc(32, byte).toString('base64url'));
      }
      expect(durableStore.getTurnLineage(turn)?.launchId).toBe(launchId);
      expect(durableStore.getTurnById(turn.id)).toMatchObject({
        status: turnStatus,
      });
      if (finalStatus === 'failed') {
        expect(durableStore.getTurnById(turn.id).error).toEqual({
          code: 'worker_governance_turn_failed',
          message: 'DeepSeek model returned a completed response with no content.',
        });
        for (const canary of [
          ['sk', 'reviewerSyntheticToken123'].join('-'),
          '/private/customer/project/payroll.txt',
          'CONFIDENTIAL_PROMPT_CANARY',
        ])
          expect(durableStore.getTurnById(turn.id).error?.message).not.toContain(canary);
      }
      if (stopReason === 'aborted') {
        expect(durableStore.getTurnById(turn.id).status).toBe('interrupted');
        expect(durableStore.getTurnLineage(turn)?.launchId).toBe(launchId);
      }
      expect(
        durableStore.getTurnEvents(turn.id).find((event) => event.event === 'turn.completed')
      ).toMatchObject({ data: { stopReason } });
      expect(
        await readAdmittedBackendSession(coreDb, testEntityId('attempt', `lease_${turn.id}`))
      ).toMatchObject({ state: 'cleaned' });
      coreDb.sqlite.close();
    }
  );

  it('reconciles worker inference with runtime provenance before one canonical outer result', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-governance-provenance-success-'));
    const coreDb = openCoreDb(dataRoot);
    applyMigrations(coreDb);
    const store = await createDemoStore({ dataRoot });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: LOCAL_USER_ID,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    const turn = await createAssignedTurn(
      store,
      'ws_00000000-0000-7000-8000-000000000001',
      'th_00000000-0000-7000-8000-000000000001',
      'Import governed runtime provenance'
    );
    const backend = new FakeWorkerGovernanceBackend({
      capabilities: [
        'container',
        'transcript-sink',
        'worker-control',
        'trusted-worker-inference-relay',
        'worker.runtime-provenance.v1',
      ],
    });
    let capture: TurnRuntimeProvenanceCapture | null = null;
    backend.runtimeProvenanceFactory = (environmentPackage) => {
      capture = createTurnRuntimeProvenanceCapture(
        mkdtempSync(join(tmpdir(), 'openkit-governance-provenance-capture-')),
        environmentPackage,
        null,
        'per-stream'
      );
      return capture.collection;
    };
    const sandboxBindingRef = 'lease-binding:provenance-blackbox-1';
    const workerControlToken = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
    const workerInferenceToken = 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
    const workerCapabilityToken = 'CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC';
    const workerControlGateway = new WorkerControlGateway({
      resolveTokenBinding: () => ({ status: 'accepted' }),
    });
    const workerRequests: Array<{ prompt_cache_key?: string }> = [];
    const llmGatewayDispatcher = {
      createResponses: vi.fn(
        async (
          _provider: unknown,
          request: { model: string; prompt_cache_key?: string },
          context: LLMGatewayDispatchContext
        ) => {
          // This controlled Provider has a complete empty native output before public conversion.
          const source = context.transport?.rawOutput;
          const settle = source?.sourceStarted();
          try {
            source?.sourceEvent();
            workerRequests.push(request);
            context.onUsage?.({ input_tokens: 3, output_tokens: 1, total_tokens: 4 });
            return {
              id: 'resp_provenance_blackbox',
              model: request.model,
              object: 'response' as const,
              output: [],
              status: 'completed' as const,
            };
          } finally {
            settle?.();
          }
        }
      ),
    } as unknown as LLMGatewayProviderDispatcher;
    const app = createApp({
      coreDb,
      gatewayConfig: createTestGatewayConfig(),
      llmGatewayDispatcher,
      mode: 'local',
      providerCredentialResolver: (secretRef) =>
        secretRef === 'test:provenance-api-key' ? 'synthetic-provenance-api-key' : null,
      providerRegistry: new ProviderRegistry([
        {
          defaultModel: 'openai/gpt-5.2',
          displayName: 'Agent OpenRouter',
          id: 'agent-openrouter',
          kind: 'llm-gateway',
          models: ['openai/gpt-5.2'],
          secretRef: 'test:provenance-api-key',
          vendor: 'openrouter',
        },
      ]),
      store,
      workerControlGateway,
    });
    const materialize = backend.materialize.bind(backend);
    vi.spyOn(backend, 'materialize').mockImplementation(async (environmentPackage, context) => {
      workerControlGateway.registerSession(environmentPackage, {
        sandboxBindingRef,
        workerCapabilityToken,
        workerControlToken,
        workerInferenceToken,
      });
      return materialize(environmentPackage, context);
    });

    /**
     * Posts one canonical Codex worker-inference request through the authenticated relay route.
     *
     * @param nativeThreadId Runtime-native origin thread.
     * @param nativeCacheLineageId Runtime-native cache lineage.
     * @param parentNativeThreadId Optional runtime-native parent thread.
     * @param options Optional body overrides and expected response status.
     * @returns Worker inference route response.
     */
    async function postWorkerInference(
      nativeThreadId: string,
      nativeCacheLineageId: string,
      parentNativeThreadId?: string,
      options: { body?: Record<string, unknown>; expectedStatus?: number } = {}
    ): Promise<Response> {
      const response = await app.request('/api/worker-inference/v1/responses', {
        body: JSON.stringify({
          input: 'Deterministic worker inference',
          model: 'openai/gpt-5.2',
          openkit_runtime_hint: {
            runtimeFamily: 'codex',
            nativeSessionId: TURN_NATIVE_SESSION_ID,
            nativeThreadId,
            nativeCacheLineageId,
            ...(parentNativeThreadId ? { parentNativeThreadId, subagentKind: 'thread_spawn' } : {}),
          },
          ...options.body,
        }),
        headers: {
          authorization: `Bearer ${workerInferenceToken}`,
          'content-type': 'application/json',
        },
        method: 'POST',
      });

      expect(response.status, await response.clone().text()).toBe(options.expectedStatus ?? 200);
      return response;
    }

    const collectTranscript = backend.collectTranscript.bind(backend);
    vi.spyOn(backend, 'collectTranscript').mockImplementation(async () => {
      await postWorkerInference(TURN_ROOT_NATIVE_ID, 'cache_shared');
      await postWorkerInference(TURN_CHILD_NATIVE_ID, 'cache_child_a', TURN_ROOT_NATIVE_ID);
      await postWorkerInference(TURN_CHILD_B_NATIVE_ID, 'cache_shared', TURN_ROOT_NATIVE_ID);
      const bypassResponse = await postWorkerInference(
        TURN_ROOT_NATIVE_ID,
        'cache_shared',
        undefined,
        { body: { provider_id: 'public-default' }, expectedStatus: 403 }
      );
      await expect(bypassResponse.json()).resolves.toMatchObject({
        error: { code: 'worker_inference_lineage_mismatch' },
      });
      expect(workerRequests).toHaveLength(3);
      return collectTranscript();
    });
    let importedCapture: unknown = null;
    const runtimeProvenanceImporter = vi.fn(async (input: ImportWorkerRuntimeProvenanceInput) => {
      backend.calls.push('importRuntimeProvenance');
      expect(
        store
          .listThreadItems(
            'ws_00000000-0000-7000-8000-000000000001',
            'th_00000000-0000-7000-8000-000000000001'
          )
          .filter((item) => item.turnId === turn.id && item.type === 'assistant-message')
      ).toEqual([]);
      expect(capture).not.toBeNull();
      importedCapture = input.capture;
      return importWorkerRuntimeProvenance(input);
    });
    const executor = await createAdmittedModeledWorkerExecutor(
      {
        fileAdmission: new FileStorageAdmission(coreDb.dataRoot, () => 0n),
        backend,
        coreDb,
        createLaunchId: () => testEntityId('launch', 'as_governance_provenance_success_1'),
        environmentBackend: {
          kind: 'openshell',
        },
        now: () => '2026-07-13T00:00:01.000Z',
        runtimeProvenanceImporter,
      },
      true
    );

    try {
      await startWithExecutorAttempt(
        coreDb,
        executor,
        store,
        turn,
        testEntityId('launch', 'as_governance_provenance_success_1'),
        '2026-07-13T00:00:00.000Z',
        'Import governed runtime provenance',
        {
          agentSetup: createTestAgentSetup({
            provider: {
              model: 'openai/gpt-5.2',
              origin: 'server-providers',
              providerId: 'agent-openrouter',
              secretRef: null,
            },
            requiredCapabilities: [
              'trusted-worker-inference-relay',
              'worker.runtime-provenance.v1',
            ],
          }),
          requestId: '00000000-0000-4000-8000-000000000220',
          triggerActor: turn.triggerActor,
          workspaceRoots: [],
        }
      );

      expect(runtimeProvenanceImporter).toHaveBeenCalledOnce();
      expect(importedCapture).toEqual({
        nativeOriginIndexPath: capture?.nativeOriginIndexPath,
        rawStreamPaths: capture?.rawStreamPaths,
        streamManifestPath: capture?.streamManifestPath,
      });
      expect(backend.calls.indexOf('importRuntimeProvenance')).toBeGreaterThan(
        backend.calls.indexOf('collectTranscript')
      );
      expect(backend.calls.indexOf('importRuntimeProvenance')).toBeLessThan(
        backend.calls.indexOf('collectWorkspaceChanges')
      );
      const evidenceResponse = await app.request(
        ...operationRequest(
          'evidence.bundle-list',
          { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
          {}
        )
      );
      expect(evidenceResponse.status, await evidenceResponse.clone().text()).toBe(200);
      const evidence = ListWorkspaceEvidenceBundlesResponseSchema.parse(
        await evidenceResponse.json()
      );
      const rawBundle = evidence.evidenceBundles.find(
        (bundle) => bundle.sourceKind === 'worker-runtime-provenance-raw'
      );
      const indexBundle = evidence.evidenceBundles.find(
        (bundle) => bundle.sourceKind === 'worker-runtime-provenance-index'
      );
      expect(
        evidence.evidenceBundles.filter(
          (bundle) => bundle.sourceKind === 'worker-runtime-provenance-raw'
        )
      ).toHaveLength(1);
      expect(
        evidence.evidenceBundles.filter(
          (bundle) => bundle.sourceKind === 'worker-runtime-provenance-index'
        )
      ).toHaveLength(1);
      expect(rawBundle).toMatchObject({
        importStatus: 'promoted',
        rawEvidenceRefs: [],
        retentionClass: 'restricted-raw',
      });
      expect(indexBundle).toMatchObject({
        importStatus: 'promoted',
        retentionClass: 'turn-evidence',
      });
      expect(indexBundle?.summary).toContain('4 streams');
      expect(indexBundle?.summary).toContain('2 children');
      expect(indexBundle?.summary).toContain('3/3 gateway calls reconciled');
      const upstreamCacheKeys = workerRequests.map((request) => request.prompt_cache_key);
      expect(upstreamCacheKeys).toEqual([
        expect.stringMatching(/^openkit:responses:[a-f0-9]{32}$/),
        expect.stringMatching(/^openkit:responses:[a-f0-9]{32}$/),
        expect.stringMatching(/^openkit:responses:[a-f0-9]{32}$/),
      ]);
      expect(upstreamCacheKeys[0]).toBe(upstreamCacheKeys[2]);
      expect(upstreamCacheKeys[1]).not.toBe(upstreamCacheKeys[2]);
      expect(JSON.stringify(workerRequests)).not.toContain('cache_shared');
      expect(JSON.stringify(workerRequests)).not.toContain('cache_child_a');

      const usageResponse = await app.request(
        ...operationRequest(
          'usage.read',
          { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
          {}
        )
      );
      expect(usageResponse.status, await usageResponse.clone().text()).toBe(200);
      const usage = CapabilityUsageResponseSchema.parse(await usageResponse.json());
      const workerCalls = usage.capabilityCalls.filter(
        (call) => call.serviceRef === 'worker-inference-gateway'
      );
      const packageSnapshotId = backend.lastPackage!.snapshotId;
      const rootOriginRef = createWorkerRuntimeOriginRef(packageSnapshotId, TURN_ROOT_NATIVE_ID);
      const childOriginRef = createWorkerRuntimeOriginRef(packageSnapshotId, TURN_CHILD_NATIVE_ID);
      const childBOriginRef = createWorkerRuntimeOriginRef(
        packageSnapshotId,
        TURN_CHILD_B_NATIVE_ID
      );
      const callsByOrigin = new Map(workerCalls.map((call) => [call.runtimeOriginRef, call]));
      const workerCallIds = new Set(workerCalls.map((call) => call.id));
      expect(workerCalls).toHaveLength(3);
      expect(new Set(workerCalls.map((call) => call.packageSnapshotId))).toEqual(
        new Set([packageSnapshotId])
      );
      expect(new Set(workerCalls.map((call) => call.requestId))).toHaveProperty('size', 3);
      expect(new Set(workerCalls.map((call) => call.runtimeOriginRef))).toEqual(
        new Set([rootOriginRef, childOriginRef, childBOriginRef])
      );
      expect(callsByOrigin.get(rootOriginRef)?.runtimeCacheLineageRef).toBe(
        callsByOrigin.get(childBOriginRef)?.runtimeCacheLineageRef
      );
      expect(callsByOrigin.get(childOriginRef)?.runtimeCacheLineageRef).not.toBe(
        callsByOrigin.get(childBOriginRef)?.runtimeCacheLineageRef
      );
      expect(
        new Set(
          usage.usageRecords
            .filter((record) => workerCallIds.has(record.capabilityCallId))
            .map((record) => record.capabilityCallId)
        )
      ).toEqual(workerCallIds);

      const auditResponse = await app.request(
        ...operationRequest(
          'audit.workspace-list',
          { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
          {}
        )
      );
      expect(auditResponse.status, await auditResponse.clone().text()).toBe(200);
      const audit = ListWorkspaceAuditEventsResponseSchema.parse(await auditResponse.json());
      const linkedFinishEvents = audit.auditEvents.filter(
        (event) =>
          event.action === 'capability.finish' &&
          event.capabilityCallId !== null &&
          workerCallIds.has(event.capabilityCallId)
      );
      expect(new Set(linkedFinishEvents.map((event) => event.capabilityCallId))).toEqual(
        workerCallIds
      );
      expect(linkedFinishEvents.every((event) => event.outcome === 'succeeded')).toBe(true);

      const runtimeEvidenceResponse = await app.request(
        ...operationRequest(
          'evidence.runtime-list',
          { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
          {}
        )
      );
      expect(runtimeEvidenceResponse.status, await runtimeEvidenceResponse.clone().text()).toBe(
        200
      );
      const runtimeEvidence = ListWorkspaceRuntimeEvidenceResponseSchema.parse(
        await runtimeEvidenceResponse.json()
      ).runtimeEvidence.filter((record) => record.phase === 'transcript-collection');
      expect(runtimeEvidence).toEqual([
        expect.objectContaining({
          outcome: 'succeeded',
          phase: 'transcript-collection',
        }),
      ]);
      expect(runtimeEvidence[0]?.evidenceBundleIds).toHaveLength(2);
      const itemsResponse = await app.request('/api/app/operations/thread.items', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          threadId: 'th_00000000-0000-7000-8000-000000000001',
        }),
      });
      expect(itemsResponse.status, await itemsResponse.clone().text()).toBe(200);
      const turnItems = ListThreadItemsResponseSchema.parse(
        await itemsResponse.json()
      ).items.filter((item) => item.turnId === turn.id);
      expect(turnItems.filter((item) => item.type === 'assistant-message')).toEqual([
        expect.objectContaining({
          text: 'Governed worker completed the task.',
          type: 'assistant-message',
        }),
      ]);
      expect(JSON.stringify(turnItems)).not.toContain(TURN_CHILD_RAW_MESSAGE);
      expect(store.getTurnById(turn.id)).toMatchObject({ status: 'completed' });
    } finally {
      coreDb.sqlite.close();
    }
  });

  it.each(['missing', 'tampered', 'unmapped', 'withheld-transcript'] as const)(
    'fails the outer turn while retaining %s runtime provenance quarantine evidence',
    async (failure) => {
      const dataRoot = mkdtempSync(join(tmpdir(), `openkit-governance-provenance-${failure}-`));
      const coreDb = openCoreDb(dataRoot);
      applyMigrations(coreDb);
      const store = await createDemoStore({ dataRoot });
      if (failure === 'withheld-transcript')
        store.setLiveCaptureCoverage({ scope: 'server', value: 'on' });
      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId: LOCAL_USER_ID,
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      });
      const turn = await createAssignedTurn(
        store,
        'ws_00000000-0000-7000-8000-000000000001',
        'th_00000000-0000-7000-8000-000000000001',
        `Reject ${failure} runtime provenance`
      );
      const backend = new FakeWorkerGovernanceBackend({
        capabilities: [
          'container',
          'transcript-sink',
          'worker-control',
          'trusted-worker-inference-relay',
          'worker.runtime-provenance.v1',
        ],
      });
      backend.runtimeProvenanceFactory = (environmentPackage) =>
        createTurnRuntimeProvenanceCapture(
          mkdtempSync(join(tmpdir(), `openkit-governance-provenance-${failure}-capture-`)),
          environmentPackage,
          failure
        ).collection;
      const runtimeProvenanceImporter = vi.fn(async (input: ImportWorkerRuntimeProvenanceInput) => {
        backend.calls.push('importRuntimeProvenance');
        return importWorkerRuntimeProvenance(input);
      });
      const executor = await createAdmittedModeledWorkerExecutor({
        fileAdmission: new FileStorageAdmission(coreDb.dataRoot, () => 0n),
        backend,
        coreDb,
        createLaunchId: () => testEntityId('launch', `as_governance_provenance_${failure}_1`),
        environmentBackend: {
          kind: 'openshell',
        },
        now: () => '2026-07-13T00:00:01.000Z',
        runtimeProvenanceImporter,
      });

      try {
        await expect(
          startWithExecutorAttempt(
            coreDb,
            executor,
            store,
            turn,
            testEntityId('launch', `as_governance_provenance_${failure}_1`),
            '2026-07-13T00:00:00.000Z',
            `Reject ${failure} runtime provenance`,
            {
              agentSetup: createTestAgentSetup({
                provider: {
                  model: 'openai/gpt-5.2',
                  origin: 'server-providers',
                  providerId: 'agent-openrouter',
                  secretRef: null,
                },
                requiredCapabilities: [
                  'trusted-worker-inference-relay',
                  'worker.runtime-provenance.v1',
                ],
              }),
              requestId: `00000000-0000-4000-8000-${failure === 'missing' ? '000000000221' : failure === 'tampered' ? '000000000222' : '000000000223'}`,
              triggerActor: turn.triggerActor,
              workspaceRoots: [],
            }
          )
        ).rejects.toThrow();

        expect(runtimeProvenanceImporter).toHaveBeenCalledOnce();
        await expect(runtimeProvenanceImporter.mock.results[0]!.value).resolves.toMatchObject({
          complete: false,
          indexBundleId: null,
        });
        if (failure === 'withheld-transcript')
          expect(backend.lastPackage!.observability.captureCoverage).toMatchObject({ value: 'on' });
        expect(backend.calls.at(-1)).toBe('cleanupSession');
        expect(store.getTurnById(turn.id)).toMatchObject({ status: 'failed' });
        expect(
          store
            .listThreadItems(
              'ws_00000000-0000-7000-8000-000000000001',
              'th_00000000-0000-7000-8000-000000000001'
            )
            .filter((item) => item.turnId === turn.id && item.type === 'assistant-message')
        ).toEqual([]);
        const workspaceDb = openTestWorkspaceDb(coreDb);
        expect(
          listWorkspaceEvidenceBundles(workspaceDb, 'ws_00000000-0000-7000-8000-000000000001')
        ).toEqual([
          expect.objectContaining({
            importStatus: 'quarantined',
            sourceKind: 'worker-runtime-provenance-raw',
          }),
        ]);
        const runtimeEvidence = listWorkspaceRuntimeEvidence(
          workspaceDb,
          'ws_00000000-0000-7000-8000-000000000001'
        ).filter((record) => record.phase === 'transcript-collection');
        expect(runtimeEvidence).toEqual([
          expect.objectContaining({
            outcome: 'failed',
            phase: 'transcript-collection',
          }),
        ]);
        expect(runtimeEvidence[0]?.evidenceBundleIds).toHaveLength(1);
        expect(runtimeEvidence[0]?.errorCode).toBe('worker_runtime_provenance_invalid');
        expect(runtimeEvidence[0]?.workerImage).toBeNull();
        if (failure === 'withheld-transcript') {
          const bundles = listWorkspaceEvidenceBundles(
            workspaceDb,
            workspaceIdForOwner(turn.owner)
          );
          expect(bundles[0]!.rawEvidenceRefs).not.toContainEqual(
            expect.objectContaining({ ref: 'raw/stream-0000.jsonl' })
          );
          expect(bundles[0]!.redactedEvidenceRefs).toEqual([]);
          expect(
            existsSync(
              join(
                dataRoot,
                'workspaces',
                workspaceIdForOwner(turn.owner),
                'evidence',
                'backend',
                bundles[0]!.id,
                'raw',
                'stream-0000.jsonl'
              )
            )
          ).toBe(false);
        }
        workspaceDb.sqlite.close();
      } finally {
        coreDb.sqlite.close();
      }
    }
  );

  it('rejects missing durable capture history without falling back to current settings or launching', async () => {
    const coreDb = openCoreDb(mkdtempSync(join(tmpdir(), 'openkit-missing-capture-')));
    applyMigrations(coreDb);
    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: LOCAL_USER_ID,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    const turn = await createAssignedTurn(
      store,
      'ws_00000000-0000-7000-8000-000000000001',
      'th_00000000-0000-7000-8000-000000000001',
      'Reject missing binding'
    );
    await shutdownControlStoreWorkerClient();
    const retainedDb = openTestWorkspaceDb(coreDb);
    try {
      retainedDb.sqlite
        .prepare(
          "UPDATE control_turns SET revision=revision+1, record_json=json_remove(record_json, '$.captureCoverage') WHERE id=?"
        )
        .run(turn.id);
    } finally {
      retainedDb.sqlite.close();
    }
    store.setLiveCaptureCoverage({ scope: 'server', value: 'on' });
    const backend = new FakeWorkerGovernanceBackend();
    const executor = new WorkerGovernanceTurnExecutor({
      // Keep the existing deterministic fixture clock across the native owner boundary.
      now: () => new Date().toISOString(),
      fileAdmission: new FileStorageAdmission(coreDb.dataRoot, () => 0n),
      backend,
      coreDb,
      environmentBackend: { kind: 'openshell' },
    });
    try {
      await expect(
        startWithExecutorAttempt(
          coreDb,
          executor,
          store,
          turn,
          testEntityId('launch', 'as_missing_capture'),
          new Date().toISOString(),
          'Reject missing binding',
          {
            agentSetup: createTestAgentSetup(),
            requestId: '00000000-0000-4000-8000-000000000299',
            triggerActor: turn.triggerActor,
            workspaceRoots: [],
          }
        )
      ).rejects.toMatchObject({ code: 'recovery_required' });
      expect(backend.calls).toEqual([]);
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('binds the trusted provider selection into the materialized package', async () => {
    const coreDb = openCoreDb(mkdtempSync(join(tmpdir(), 'openkit-governance-admitted-')));
    applyMigrations(coreDb);
    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: LOCAL_USER_ID,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    const turn = await createAssignedTurn(
      store,
      'ws_00000000-0000-7000-8000-000000000001',
      'th_00000000-0000-7000-8000-000000000001',
      'Run trusted worker inference'
    );
    const backend = new FakeWorkerGovernanceBackend();
    const executor = await createAdmittedModeledWorkerExecutor(
      {
        // Keep the existing deterministic fixture clock across the native owner boundary.
        now: () => new Date().toISOString(),
        fileAdmission: new FileStorageAdmission(coreDb.dataRoot, () => 0n),
        coreDb,
        backend,
        createLaunchId: () => testEntityId('launch', 'as_governance_relay_1'),
        environmentBackend: {
          kind: 'openshell',
        },
      },
      true
    );

    await startWithExecutorAttempt(
      coreDb,
      executor,
      store,
      turn,
      testEntityId('launch', 'as_governance_relay_1'),
      new Date().toISOString(),
      'Run trusted worker inference',
      {
        agentSetup: createTestAgentSetup({
          requiredCapabilities: ['trusted-worker-inference-relay'],
        }),
        requestId: '00000000-0000-4000-8000-000000000214',
        triggerActor: turn.triggerActor,
        workspaceCwd: '/workspace/repo',
        workspaceRoots: [],
      }
    );

    expect(backend.lastPackage?.llm.routes).toEqual([
      expect.objectContaining({
        model: 'openai/gpt-5.2',
        providerInstanceId: 'openkit-gateway',
      }),
    ]);
    expect(backend.lastPackage).not.toHaveProperty('providers');
    coreDb.sqlite.close();
  });

  it.each(['utf8', 'non-utf8'] as const)(
    'retains worker Git evidence without staging a host branch: $0',
    async (format) => {
      const fixture = await createWorkspaceChangeIngressFixture('staged_review_branch', 'git');
      const stagedBytes =
        format === 'utf8' ? Buffer.from('# Demo\n\nReviewed.\n') : Buffer.from([98, 255, 10]);
      writeFileSync(join(fixture.repositoryPath, 'README.md'), stagedBytes);
      const patchBytes = execFileSync(
        'git',
        ['diff', '--binary', '--full-index', '--no-ext-diff'],
        {
          cwd: fixture.repositoryPath,
        }
      );
      writeFileSync(join(fixture.repositoryPath, 'README.md'), '# Demo\n');
      const digest = `sha256:${createHash('sha256').update(patchBytes).digest('hex')}`;
      const record: WorkerGovernanceWorkspaceChangeRecord = {
        ...fixture.record,
        changeSet: {
          ...fixture.record.changeSet,
          patch: { ...fixture.record.changeSet.patch!, digest, bytes: patchBytes.length },
        },
        patchPayload: {
          mediaType: 'text/x-diff',
          digest,
          bytes: patchBytes.length,
          text: patchBytes.toString(format === 'utf8' ? 'utf8' : 'base64'),
          ...(format === 'non-utf8' ? { encoding: 'base64' as const } : {}),
        },
      };
      const baseCommit = runTestGit(fixture.repositoryPath, ['rev-parse', 'HEAD']).trim();
      const initialStatus = runTestGit(fixture.repositoryPath, ['status', '--short']);
      const initialWorktrees = runTestGit(fixture.repositoryPath, [
        'worktree',
        'list',
        '--porcelain',
      ]);

      recordTestWorkspaceReviewMaterialization(fixture.workspaceDb, {
        artifactId: fixture.artifactId,
        ...record,
      });

      await ingestWorkspaceChangeFixture(fixture, record);

      const branchCommit = record.changeSet.head.commit;
      expect(() =>
        runTestGit(fixture.repositoryPath, ['rev-parse', '--verify', fixture.reviewBranchRef])
      ).toThrow();
      expect(listWorkspaceSyncReviews(fixture.workspaceDb, fixture.workspaceId)).toEqual([
        expect.objectContaining({
          artifactId: fixture.artifactId,
          patchPayload: record.patchPayload,
        }),
      ]);
      expect(runTestGit(fixture.repositoryPath, ['rev-parse', 'HEAD']).trim()).toBe(baseCommit);
      expect(runTestGit(fixture.repositoryPath, ['status', '--short'])).toBe(initialStatus);
      expect(runTestGit(fixture.repositoryPath, ['worktree', 'list', '--porcelain'])).toBe(
        initialWorktrees
      );
      expect(listWorkspaceChangeSets(fixture.workspaceDb, fixture.workspaceId)).toEqual([
        expect.objectContaining({
          head: expect.objectContaining({ commit: branchCommit }),
          id: record.changeSet.id,
        }),
      ]);
      const artifact = fixture.store.getArtifact(fixture.workspaceId, fixture.artifactId);
      const body = JSON.stringify(
        {
          changeSet: {
            ...record.changeSet,
            head: { ...record.changeSet.head, commit: branchCommit },
          },
          patchPayload: record.patchPayload,
          review: record.review,
        },
        null,
        2
      );
      expect(artifact).toMatchObject({
        content: { body, format: 'json' },
        contentDigest: `sha256:${createHash('sha256').update(body, 'utf8').digest('hex')}`,
        lastMutationRequestId: fixture.requestId,
        origin: {
          kind: 'turn-output',
          requestId: fixture.requestId,
          threadId: fixture.environmentPackage.scope.threadId,
          turnId: fixture.environmentPackage.scope.turnId,
        },
        status: 'ready',
        version: 1,
      });
      expect(
        fixture.store.getTurnEvents(fixture.environmentPackage.scope.turnId).map((event) => ({
          event: event.event,
          requestId: event.requestId,
          type: event.data.type,
        }))
      ).toEqual([
        { event: 'item.created', requestId: fixture.requestId, type: 'item-created' },
        { event: 'item.completed', requestId: fixture.requestId, type: 'item-completed' },
        { event: 'artifact.created', requestId: fixture.requestId, type: 'artifact-created' },
      ]);
      fixture.workspaceDb.sqlite.close();
    }
  );

  it('accepts equivalent workspace bases with different object key order', async () => {
    const fixture = await createWorkspaceChangeIngressFixture('equivalent_base_key_order', 'git');
    const record = {
      ...fixture.record,
      changeSet: {
        ...fixture.record.changeSet,
        base: {
          contentDigest: fixture.record.changeSet.base.contentDigest,
          commit: fixture.record.changeSet.base.commit,
        },
      },
    } satisfies WorkerGovernanceWorkspaceChangeRecord;

    await ingestWorkspaceChangeFixture(fixture, record);

    expect(listWorkspaceSyncReviews(fixture.workspaceDb, fixture.workspaceId)).toEqual([
      expect.objectContaining({ review: expect.objectContaining({ id: fixture.reviewId }) }),
    ]);
    fixture.workspaceDb.sqlite.close();
  });

  it('rejects a workspace review without package request proof before Artifact or Review writes', async () => {
    const fixture = await createWorkspaceChangeIngressFixture(
      'missing_package_request_proof',
      'git'
    );
    const createArtifact = vi.spyOn(fixture.store, 'createArtifact');

    fixture.environmentPackage.scope.requestId = null;

    try {
      await expect(ingestWorkspaceChangeFixture(fixture, fixture.record)).rejects.toThrow();
      expect(createArtifact).not.toHaveBeenCalled();
      expect(listWorkspaceSyncReviews(fixture.workspaceDb, fixture.workspaceId)).toEqual([]);
    } finally {
      createArtifact.mockRestore();
      fixture.workspaceDb.sqlite.close();
    }
  });

  it('stores worker Git evidence in the owner-independent workspace', async () => {
    const fixture = await createWorkspaceChangeIngressFixture('actor_scope', 'git');
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-governance-actor-scope-'));
    const coreDb = openCoreDb(dataRoot);
    applyMigrations(coreDb);
    const store = await createDemoStore({ dataRoot });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: LOCAL_USER_ID,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    const workspace = store.listWorkspaces().find((candidate) => candidate.kind === 'code');
    if (!workspace) {
      throw new Error('Demo workspace was not created.');
    }
    const thread = store.listThreads(workspace.id)[0];
    if (!thread) {
      throw new Error('Demo thread was not created.');
    }
    const turn = await createAssignedTurn(
      store,
      workspace.id,
      thread.id,
      'Persist workspace review records'
    );
    const setupDb = openWorkspaceDb(dataRoot, workspace.id);
    applyScopedMigrations(setupDb);
    setupDb.sqlite.close();
    const backend = new FakeWorkerGovernanceBackend();
    const collectWorkspaceChanges = vi
      .spyOn(backend, 'collectWorkspaceChanges')
      .mockImplementation(async () => {
        if (!backend.lastPackage) {
          throw new Error('Workspace package was not materialized.');
        }
        const commit = backend.lastPackage.workspace.inputs[0]?.source.commit;
        if (typeof commit !== 'string') {
          throw new Error('Workspace package did not capture its Git base.');
        }
        const base = { commit, contentDigest: null };
        return [
          {
            ...fixture.record,
            changeSet: {
              ...fixture.record.changeSet,
              base,
              evidenceRefs: [{ kind: 'worker', ref: turn.id }],
              inputSnapshotId: `wis_${backend.lastPackage.snapshotId}_repo`,
              materializationRecordId: `wmr_${backend.lastPackage.snapshotId}_repo`,
              workspaceId: workspace.id,
            },
            review: {
              ...fixture.record.review,
              workspaceId: workspace.id,
            },
          },
        ];
      });
    const executor = await createAdmittedModeledWorkerExecutor(
      {
        fileAdmission: new FileStorageAdmission(coreDb.dataRoot, () => 0n),
        backend,
        coreDb,
        createLaunchId: () => testEntityId('launch', 'as_actor_scope_1'),
        environmentBackend: {
          kind: 'openshell',
        },
        now: () => fixture.timestamp,
      },
      true
    );
    let startError: unknown = null;

    try {
      try {
        await startWithExecutorAttempt(
          coreDb,
          executor,
          store,
          turn,
          testEntityId('launch', 'as_actor_scope_1'),
          fixture.timestamp,
          'Persist workspace review records',
          {
            agentSetup: createTestAgentSetup(),
            requestId: '00000000-0000-4000-8000-000000000203',
            triggerActor: turn.triggerActor,
            workspaceCwd: null,
            workspaceDataSourceCatalog: {
              schemaVersion: 1,
              sources: [
                {
                  id: 'repo',
                  displayName: 'Remote Git source',
                  kind: 'git',
                  access: 'read-write',
                  allowedSlotKinds: ['worktree'],
                  sensitivity: 'internal',
                  status: 'active',
                  locator: {
                    url: 'https://example.invalid/source.git',
                    commit: fixture.record.changeSet.base.commit!,
                  },
                },
              ],
            },
            workspaceSourceRefs: { repo: 'repo' },
            workspaceRoots: [
              {
                access: 'read-write',
                id: 'repo',
                sourceKind: 'remote-git',
                sourceCommit: fixture.record.changeSet.base.commit!,
                workerPath: '/workspace/repo',
              },
            ],
          }
        );
      } catch (error) {
        startError = error;
      }

      const workspaceDb = openWorkspaceDb(dataRoot, workspace.id);
      applyScopedMigrations(workspaceDb);
      try {
        expect.soft(startError).toBeNull();
        expect.soft(listWorkspaceInputSnapshots(workspaceDb, workspace.id)).toHaveLength(1);
        expect.soft(listWorkspaceSyncReviews(workspaceDb, workspace.id)).toEqual([]);
        expect.soft(listWorkspaceChangeSets(workspaceDb, workspace.id)).toEqual([]);
        const evidence = store.getArtifact(
          workspace.id,
          deriveEntityId('ar', ['workspace_changes', turn.id, fixture.reviewId])
        );
        expect(evidence).toMatchObject({
          workspaceId: workspace.id,
          origin: { threadId: turn.threadId, turnId: turn.id },
          title: 'Git work evidence',
          content: { format: 'json' },
        });
        const body = JSON.parse(evidence.content.body);
        expect(body).toMatchObject({
          changeSet: {
            id: fixture.record.changeSet.id,
            workspaceId: workspace.id,
            resourceId: 'repo',
          },
          patchPayload: fixture.record.patchPayload,
        });
        expect(body).not.toHaveProperty('review');
      } finally {
        workspaceDb.sqlite.close();
      }
    } finally {
      collectWorkspaceChanges.mockRestore();
      fixture.workspaceDb.sqlite.close();
      coreDb.sqlite.close();
    }
  });

  it('retains a complete Artifact for exact retry when later ingress persistence fails', async () => {
    const fixture = await createWorkspaceChangeIngressFixture('artifact_compensation', 'git');
    const createArtifact = fixture.store.createArtifact.bind(fixture.store);
    const publication = vi
      .spyOn(fixture.store, 'createArtifact')
      .mockImplementation(async (artifact) => {
        const created = await createArtifact(artifact);

        if (artifact.id === fixture.artifactId) {
          throw new Error('artifact persistence failed after write');
        }
        return created;
      });

    recordTestWorkspaceReviewMaterialization(fixture.workspaceDb, {
      artifactId: fixture.artifactId,
      ...fixture.record,
    });

    await expect(ingestWorkspaceChangeFixture(fixture, fixture.record)).rejects.toThrow(
      'artifact persistence failed after write'
    );

    const retainedArtifact = fixture.store.getArtifact(fixture.workspaceId, fixture.artifactId);
    expect(
      (await createDemoStore({ dataRoot: fixture.storeDataRoot })).getArtifact(
        fixture.workspaceId,
        fixture.artifactId
      )
    ).toEqual(retainedArtifact);
    expect(testGitRefExists(fixture.repositoryPath, fixture.reviewBranchRef)).toBe(false);
    expect(listWorkspaceChangeSets(fixture.workspaceDb, fixture.workspaceId)).toEqual([]);
    expect(listWorkspaceSyncReviews(fixture.workspaceDb, fixture.workspaceId)).toEqual([]);

    publication.mockRestore();
    // The fixture timestamp is fixed. A wall-clock gap is not part of the replay.
    await ingestWorkspaceChangeFixture(fixture, fixture.record);

    expect(fixture.store.listArtifacts(fixture.workspaceId)).toEqual([retainedArtifact]);
    expect(listWorkspaceSyncReviews(fixture.workspaceDb, fixture.workspaceId)).toEqual([
      expect.objectContaining({ artifactId: fixture.artifactId }),
    ]);
    fixture.workspaceDb.sqlite.close();
  });

  it('retains a refinement-only candidate without staging a Git review branch', async () => {
    const fixture = await createWorkspaceChangeIngressFixture('refinement_only', 'git');
    const record = {
      ...fixture.record,
      review: {
        ...fixture.record.review,
        staging: { ...fixture.record.review.staging, branch: null },
        validation: [
          {
            command: 'workspace-snapshot-apply',
            status: 'failed' as const,
            ref: null,
          },
        ],
      },
    };
    try {
      await expect(ingestWorkspaceChangeFixture(fixture, record)).resolves.toBeUndefined();
      expect(testGitRefExists(fixture.repositoryPath, fixture.reviewBranchRef)).toBe(false);
      expect(listWorkspaceSyncReviews(fixture.workspaceDb, fixture.workspaceId)).toEqual([
        expect.objectContaining({
          review: expect.objectContaining({ staging: expect.objectContaining({ branch: null }) }),
        }),
      ]);
      expect(listWorkspaceChangeSets(fixture.workspaceDb, fixture.workspaceId)).toHaveLength(1);
      expect(listWorkspaceAuditEvents(fixture.workspaceDb, fixture.workspaceId)).toEqual([
        expect.objectContaining({
          action: 'workspace.review.stage',
          actor: {
            kind: 'agent',
            id: fixture.environmentPackage.agent.agentId,
            responsibleUserId: 'usr_00000000-0000-7000-8000-000000000001',
          },
          agentId: fixture.environmentPackage.agent.agentId,
          launchId: fixture.environmentPackage.scope.launchId,
          requestId: fixture.environmentPackage.scope.requestId,
          threadId: fixture.environmentPackage.scope.threadId,
          turnId: fixture.environmentPackage.scope.turnId,
        }),
      ]);
    } finally {
      fixture.workspaceDb.sqlite.close();
    }
  });

  const rejectedIngressCases: readonly {
    readonly inputStrategy?: 'git' | 'filesystem';
    readonly materializationStrategy?: 'git' | 'filesystem';
    readonly mutate: (
      record: WorkerGovernanceWorkspaceChangeRecord
    ) => WorkerGovernanceWorkspaceChangeRecord;
    readonly name: string;
    readonly strategy: 'git' | 'filesystem';
  }[] = [
    ...(['accepted'] as const).map((status) => ({
      mutate: (record: WorkerGovernanceWorkspaceChangeRecord) => ({
        ...record,
        review: { ...record.review, status },
      }),
      name: `non-pending ${status} review`,
      strategy: 'git' as const,
    })),
    {
      mutate: (record) => ({
        ...record,
        review: {
          ...record.review,
          staging: {
            branch: null,
            ref: `filesystem-staging://${record.review.id}`,
            strategy: 'filesystem_staging',
          },
        },
      }),
      name: 'Git change set with filesystem staging',
      strategy: 'git',
    },
    {
      mutate: (record) => ({
        ...record,
        review: {
          ...record.review,
          staging: {
            branch: `openkit/review/${record.review.id}`,
            ref: `staging://workspace/${record.changeSet.id}`,
            strategy: 'git_worktree',
          },
        },
      }),
      name: 'filesystem change set with Git staging',
      strategy: 'filesystem',
    },
    {
      inputStrategy: 'filesystem',
      mutate: (record) => record,
      name: 'change-set and input-snapshot strategy mismatch',
      strategy: 'git',
    },
    {
      materializationStrategy: 'filesystem',
      mutate: (record) => record,
      name: 'change-set and materialization strategy mismatch',
      strategy: 'git',
    },
    {
      mutate: (record) => ({ ...record, filesystemApply: null }),
      name: 'filesystem change set without apply metadata',
      strategy: 'filesystem',
    },
    {
      mutate: (record) => ({
        ...record,
        filesystemApply: record.filesystemApply
          ? {
              ...record.filesystemApply,
              before: {
                ...record.filesystemApply.before,
                workspaceId: 'ws_00000000-0000-71f5-922f-6fd42f52f580',
              },
            }
          : null,
      }),
      name: 'filesystem before snapshot from another workspace',
      strategy: 'filesystem',
    },
    {
      mutate: (record) => ({
        ...record,
        filesystemApply: record.filesystemApply
          ? {
              ...record.filesystemApply,
              before: { ...record.filesystemApply.before, resourceId: 'repo_other' },
            }
          : null,
      }),
      name: 'filesystem before snapshot from another resource',
      strategy: 'filesystem',
    },
    {
      mutate: (record) => ({
        ...record,
        filesystemApply: record.filesystemApply
          ? {
              ...record.filesystemApply,
              before: {
                ...record.filesystemApply.before,
                contentDigest: `sha256:${'9'.repeat(64)}`,
              },
            }
          : null,
      }),
      name: 'filesystem before snapshot with another content digest',
      strategy: 'filesystem',
    },
    {
      mutate: (record) => ({ ...record, patchPayload: null }),
      name: 'Git change set without patch payload',
      strategy: 'git',
    },
    {
      mutate: (record) => ({
        ...record,
        changeSet: { ...record.changeSet, patch: null },
      }),
      name: 'Git change set without patch reference',
      strategy: 'git',
    },
    {
      mutate: (record) => ({
        ...record,
        patchPayload: record.patchPayload
          ? { ...record.patchPayload, digest: `sha256:${'8'.repeat(64)}` }
          : null,
      }),
      name: 'Git patch payload that mismatches its reference',
      strategy: 'git',
    },
  ];

  it('retains Git-source output as evidence without a host repository or apply review', async () => {
    const fixture = await createWorkspaceChangeIngressFixture('vendor_git_evidence', 'git');
    fixture.environmentPackage.workspace = {
      inputs: [{ id: 'repo', access: 'read-write', source: { kind: 'git' } }],
    } as AgentEnvironmentPackage['workspace'];
    try {
      await ingestWorkspaceChangeFixture(fixture, fixture.record);
      expect(
        fixture.store
          .listArtifacts(fixture.workspaceId)
          .find((artifact) => artifact.id === fixture.artifactId)
      ).toMatchObject({ kind: 'diff', title: 'Git work evidence' });
      expect(listWorkspaceSyncReviews(fixture.workspaceDb, fixture.workspaceId)).toEqual([]);
      expect(listWorkspaceChangeSets(fixture.workspaceDb, fixture.workspaceId)).toEqual([]);
      expect(testGitRefExists(fixture.repositoryPath, fixture.reviewBranchRef)).toBe(false);
    } finally {
      fixture.workspaceDb.sqlite.close();
    }
  });

  it('reports a non-secret workspace review actionability reason', async () => {
    const fixture = await createWorkspaceChangeIngressFixture('actionability_reason', 'git');
    let ingressError: unknown;

    try {
      await ingestWorkspaceChangeFixture(fixture, {
        ...fixture.record,
        patchPayload: null,
      });
    } catch (error) {
      ingressError = error;
    }

    expect(ingressError).toMatchObject({
      message: `Workspace review is not actionable (git_patch_invalid): ${fixture.reviewId}`,
    });
    fixture.workspaceDb.sqlite.close();
  });

  it.each(rejectedIngressCases)(
    'rejects $name before review effects',
    async ({ inputStrategy, materializationStrategy, mutate, name, strategy }) => {
      const fixture = await createWorkspaceChangeIngressFixture(
        name.replaceAll(/[^a-z0-9]+/gi, '_').toLowerCase(),
        strategy
      );
      let ingressError: unknown;

      try {
        await ingestWorkspaceChangeFixture(
          fixture,
          mutate(fixture.record),
          inputStrategy,
          materializationStrategy
        );
      } catch (error) {
        ingressError = error;
      }

      expect({
        branchExists: testGitRefExists(fixture.repositoryPath, fixture.reviewBranchRef),
        changeSetIds: listWorkspaceChangeSets(fixture.workspaceDb, fixture.workspaceId).map(
          (changeSet) => changeSet.id
        ),
        filesystemStagingExists: Boolean(
          getFilesystemWorkspaceStagingRoot(
            fixture.workspaceDb,
            fixture.workspaceId,
            fixture.reviewId
          )
        ),
        rejected: ingressError instanceof Error,
        reviewArtifactIds: fixture.store
          .listArtifacts(fixture.workspaceId)
          .filter((artifact) => artifact.id === fixture.artifactId)
          .map((artifact) => artifact.id),
        reviewIds: listWorkspaceSyncReviews(fixture.workspaceDb, fixture.workspaceId).map(
          (item) => item.review.id
        ),
      }).toEqual({
        branchExists: false,
        changeSetIds: [],
        filesystemStagingExists: false,
        rejected: true,
        reviewArtifactIds: [],
        reviewIds: [],
      });
      fixture.workspaceDb.sqlite.close();
    }
  );

  it('rejects a conflicting pre-existing review artifact without overwriting or deleting it', async () => {
    const fixture = await createWorkspaceChangeIngressFixture('conflicting_artifact', 'git');
    const body = 'Unrelated artifact content.';
    const existingArtifact = await fixture.store.createArtifact({
      content: { body, format: 'markdown' },
      contentDigest: `sha256:${createHash('sha256').update(body, 'utf8').digest('hex')}`,
      createdAt: fixture.timestamp,
      id: fixture.artifactId,
      kind: 'diff',
      lastMutationRequestId: fixture.requestId,
      origin: {
        kind: 'turn-output',
        requestId: fixture.requestId,
        threadId: fixture.environmentPackage.scope.threadId,
        turnId: fixture.environmentPackage.scope.turnId,
      },
      status: 'ready',
      summary: 'Existing unrelated artifact.',
      threadId: fixture.environmentPackage.scope.threadId,
      title: 'Existing unrelated artifact',
      turnId: fixture.environmentPackage.scope.turnId,
      updatedAt: fixture.timestamp,
      version: 1,
      workspaceId: fixture.workspaceId,
    });
    let ingressError: unknown;

    try {
      await ingestWorkspaceChangeFixture(fixture, fixture.record);
    } catch (error) {
      ingressError = error;
    }

    expect({
      artifactUnchanged:
        JSON.stringify(fixture.store.getArtifact(fixture.workspaceId, fixture.artifactId)) ===
        JSON.stringify(existingArtifact),
      branchExists: testGitRefExists(fixture.repositoryPath, fixture.reviewBranchRef),
      changeSetIds: listWorkspaceChangeSets(fixture.workspaceDb, fixture.workspaceId).map(
        (changeSet) => changeSet.id
      ),
      rejected: ingressError instanceof Error,
      reviewIds: listWorkspaceSyncReviews(fixture.workspaceDb, fixture.workspaceId).map(
        (item) => item.review.id
      ),
    }).toEqual({
      artifactUnchanged: true,
      branchExists: false,
      changeSetIds: [],
      rejected: true,
      reviewIds: [],
    });
    fixture.workspaceDb.sqlite.close();
  });

  it('passes failedCloseout into backend cleanup after rejected Workspace-change lineage', async () => {
    const coreDb = openCoreDb(mkdtempSync(join(tmpdir(), 'openkit-governance-failed-closeout-')));
    applyMigrations(coreDb);
    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: LOCAL_USER_ID,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    const turn = await createAssignedTurn(
      store,
      'ws_00000000-0000-7000-8000-000000000001',
      'th_00000000-0000-7000-8000-000000000001',
      'Fail missing-target handoff'
    );
    const launchId = testEntityId('launch', 'as_failed_closeout_1');
    const packageSnapshotId = `aepsnap_${turn.id}_${launchId}`;
    const sandboxBindingRef = 'lease-binding:failed-closeout';
    await recordExecutorAttempt(coreDb, {
      launchId,
      packageSnapshotId,
      sandboxBindingRef,
      threadId: turn.threadId,
      turnId: turn.id,
    });
    const backend = new FakeWorkerGovernanceBackend();
    const fixture = await createWorkspaceChangeIngressFixture(
      'failed_closeout_missing_target',
      'git'
    );
    vi.spyOn(backend, 'collectWorkspaceChanges').mockResolvedValue([fixture.record]);
    const cleanupSession = vi.spyOn(backend, 'cleanupSession');
    const executor = await createAdmittedModeledWorkerExecutor({
      fileAdmission: new FileStorageAdmission(coreDb.dataRoot, () => 0n),
      // This failure concerns closeout before a Worker final owns the outcome.
      backend,
      coreDb,
      createLaunchId: () => launchId,
      environmentBackend: {
        kind: 'openshell',
      },
      now: () => '2026-07-15T00:00:03.000Z',
    });

    try {
      await expect(
        executor.startTurn(store, turn.id, 'Fail missing-target handoff', {
          attemptId: testEntityId('attempt', `lease_${turn.id}`),
          launchId,
          agentSetup: createTestAgentSetup(),
          requestId: '00000000-0000-4000-8000-000000000257',
          sandboxBindingRef,
          triggerActor: turn.triggerActor,
          workspaceRoots: [],
        })
      ).rejects.toThrow('Workspace review lineage mismatch');
      expect(cleanupSession).toHaveBeenCalledWith(expect.any(Object), { failedCloseout: true });
    } finally {
      fixture.workspaceDb.sqlite.close();
      coreDb.sqlite.close();
    }
  });

  it('adopts an exact orphan review artifact without rewriting it', async () => {
    const fixture = await createWorkspaceChangeIngressFixture('exact_orphan_artifact', 'git');
    const review = fixture.record.review;
    const body = JSON.stringify(
      {
        changeSet: fixture.record.changeSet,
        patchPayload: fixture.record.patchPayload,
        review,
      },
      null,
      2
    );
    const orphanArtifact = await fixture.store.createArtifact({
      content: { body, format: 'json' },
      contentDigest: `sha256:${createHash('sha256').update(body, 'utf8').digest('hex')}`,
      createdAt: fixture.timestamp,
      id: fixture.artifactId,
      kind: 'diff',
      lastMutationRequestId: fixture.requestId,
      origin: {
        kind: 'turn-output',
        requestId: fixture.requestId,
        threadId: fixture.environmentPackage.scope.threadId,
        turnId: fixture.environmentPackage.scope.turnId,
      },
      status: 'ready',
      summary: review.riskSummary,
      threadId: fixture.environmentPackage.scope.threadId,
      title: 'Workspace changes ready for review',
      turnId: fixture.environmentPackage.scope.turnId,
      updatedAt: fixture.timestamp,
      version: 1,
      workspaceId: fixture.workspaceId,
    });
    const createArtifact = vi.spyOn(fixture.store, 'createArtifact');

    try {
      recordTestWorkspaceReviewMaterialization(fixture.workspaceDb, {
        artifactId: fixture.artifactId,
        ...fixture.record,
      });
      await ingestWorkspaceChangeFixture(fixture, fixture.record);
      await ingestWorkspaceChangeFixture(fixture, fixture.record);

      expect(createArtifact.mock.calls.length).toBe(0);
      expect(fixture.store.getArtifact(fixture.workspaceId, fixture.artifactId)).toEqual(
        orphanArtifact
      );
      expect(listWorkspaceSyncReviews(fixture.workspaceDb, fixture.workspaceId)).toEqual([
        expect.objectContaining({ artifactId: fixture.artifactId, review }),
      ]);
      expect(fixture.store.getTurnEvents(fixture.environmentPackage.scope.turnId)).toEqual([]);
    } finally {
      createArtifact.mockRestore();
      fixture.workspaceDb.sqlite.close();
    }
  });

  // Real package preparation shares gate CPU; policy values, not elapsed time, are the oracle.
  it('passes user-declared sandbox access into the resolved worker package', async () => {
    const coreDb = openCoreDb(mkdtempSync(join(tmpdir(), 'openkit-governance-sandbox-access-')));

    applyMigrations(coreDb);

    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: LOCAL_USER_ID,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    const turn = await createAssignedTurn(
      store,
      'ws_00000000-0000-7000-8000-000000000001',
      'th_00000000-0000-7000-8000-000000000001',
      'Run with sandbox access'
    );
    const backend = new FakeWorkerGovernanceBackend();
    const executor = await createAdmittedModeledWorkerExecutor(
      {
        fileAdmission: new FileStorageAdmission(coreDb.dataRoot, () => 0n),
        backend,
        coreDb,
        createLaunchId: () => testEntityId('launch', 'as_sandbox_access_1'),
        environmentBackend: {
          kind: 'openshell',
        },
        now: () => '2026-06-16T00:00:00.000Z',
      },
      true
    );

    await startWithExecutorAttempt(
      coreDb,
      executor,
      store,
      turn,
      testEntityId('launch', 'as_sandbox_access_1'),
      '2026-06-15T23:59:59.000Z',
      'Run with sandbox access',
      {
        agentSetup: createTestAgentSetup({
          filesystem: [
            {
              access: 'read-write',
              id: 'tool_cache',
              purpose: 'Tool cache',
              targetPath: '/sandbox/.cache/tool',
            },
          ],
          network: [
            {
              host: 'registry.npmjs.org',
              id: 'npm_registry',
              port: 443,
              purpose: 'Install dependencies',
            },
          ],
        }),
        requestId: '00000000-0000-4000-8000-000000000204',
        triggerActor: turn.triggerActor,
        workspaceRoots: [],
      }
    );

    expect(backend.lastPackage?.policy.filesystem?.rules).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'tool_cache',
          workerPath: '/sandbox/.cache/tool',
        }),
      ])
    );
    expect(backend.lastPackage?.policy.network?.rules).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          host: 'registry.npmjs.org',
          id: 'npm_registry',
          port: 443,
        }),
      ])
    );

    coreDb.sqlite.close();
  }, 60_000);

  it.each([{ cleanupError: null, cleanupMessage: null }])(
    'persists primary HTTP facts with cleanup diagnostic $cleanupMessage',
    async ({ cleanupError, cleanupMessage }) => {
      const coreDb = openCoreDb(mkdtempSync(join(tmpdir(), 'openkit-primary-fetch-failure-')));
      applyMigrations(coreDb);
      const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId: LOCAL_USER_ID,
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      });
      const turn = await createAssignedTurn(
        store,
        'ws_00000000-0000-7000-8000-000000000001',
        'th_00000000-0000-7000-8000-000000000001',
        'Observe failed fetch'
      );
      const backend = new FakeWorkerGovernanceBackend();
      const explanation = {
        code: 'git_fetch_http_refused',
        stage: 'workspace_materialization',
        operation: 'git.fetch',
        dependency: 'git_remote',
        producer: 'worker-shim',
        observedAt: '2026-09-22T00:00:00.000Z',
        basis: 'direct_observation',
        subprocess: 'exit',
        httpStatus: 403,
        enforcement: 'unavailable',
        evidence: { availability: 'partial', outputTruncated: false },
      } as const;
      const primaryError = Object.assign(
        new Error('Repository access returned HTTP 403; attribution unavailable.'),
        { explanation }
      );
      vi.spyOn(backend, 'submit').mockImplementation(async (input) => {
        await attempts.acceptSchedulerExecutionObservation(coreDb, await backend.inspect(input));
        throw primaryError;
      });
      if (cleanupError) {
        vi.spyOn(backend, 'cleanupSession').mockImplementationOnce(async () => {
          backend.calls.push('cleanupSession');
          throw cleanupError;
        });
      }
      const executor = await createAdmittedModeledWorkerExecutor({
        fileAdmission: new FileStorageAdmission(coreDb.dataRoot, () => 0n),
        backend,
        coreDb,
        createLaunchId: () => testEntityId('launch', 'as_fetch_failure'),
        environmentBackend: { kind: 'openshell' },
        now: () => '2026-06-16T00:00:00.000Z',
      });
      try {
        const execution = startWithExecutorAttempt(
          coreDb,
          executor,
          store,
          turn,
          testEntityId('launch', 'as_fetch_failure'),
          '2026-06-15T23:59:59.000Z',
          'Observe failed fetch',
          {
            agentSetup: createTestAgentSetup(),
            requestId: '00000000-0000-4000-8000-000000000205',
            triggerActor: turn.triggerActor,
            workspaceRoots: [],
          }
        );
        await expect(execution).rejects.toThrow(
          cleanupError
            ? 'The first backend cleanup attempt failed.'
            : 'Repository access returned HTTP 403'
        );
        expect(store.getTurnById(turn.id)).toMatchObject({
          status: 'failed',
          error: { explanation },
        });
        expect(store.getTurnEvents(turn.id)).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              event: 'turn.completed',
              data: expect.objectContaining({
                turn: expect.objectContaining({ error: expect.objectContaining({ explanation }) }),
              }),
            }),
          ])
        );
        expect(backend.calls.filter((call) => call === 'cleanupSession')).toHaveLength(1);
        if (cleanupError) {
          await expect(execution).rejects.toMatchObject({
            cause: primaryError,
            errors: [primaryError, cleanupError],
          });
          const originalTurn = structuredClone(store.getTurnById(turn.id));
          const originalLaunch = store.getTurnLineage(originalTurn)?.launchId;
          expect(originalLaunch).toBe(testEntityId('launch', 'as_fetch_failure'));
          const originalEvents = structuredClone(store.getTurnEvents(turn.id));
          expect(originalTurn.error).toMatchObject({
            code: 'worker_governance_turn_failed',
            message: `Worker execution failed. ${primaryError.message} The first backend cleanup attempt failed. ${cleanupMessage}`,
          });
          const attemptId = testEntityId('attempt', `lease_${turn.id}`);
          const submitted = readRetainedNanoHostSubmission(coreDb, attemptId);
          if (!submitted) throw new Error('The failed fetch has no original submission.');
          const readAttempt = () => attempts.requireSchedulerExecutionAttempt(coreDb, attemptId);
          const readExclusions = () =>
            readExecutionJournalRoot(coreDb, submitted.lease.grant.execution).exclusionRefs;
          const exclusions = readExclusions();
          expect(exclusions).toEqual(
            expect.arrayContaining([
              `workspace:${submitted.lease.attempt.workspaceId}`,
              `thread:${turn.threadId}`,
              `turn:${turn.id}`,
            ])
          );
          const readCleanup = () =>
            readAdmittedTestNanoHost(coreDb, (sqlite) =>
              readNanoHostRecoveryLease(sqlite, submitted.lease)
            );
          expect(
            (await readAdmittedBackendSession(coreDb, testEntityId('attempt', `lease_${turn.id}`)))
              ?.state
          ).toBe('cleanup-failed');
          const reloaded = await createDemoStore({ dataRoot: coreDb.dataRoot });
          const recovery = {
            executionBackend: backend,
            store: reloaded,
            held: new Map(),
            now: () => '2026-06-16T00:01:00.000Z',
            projectRecoveredTurn: async () => {
              throw new Error('A failed terminal Turn needs no replacement.');
            },
          };
          const original = readCleanup();
          expect(original.session).toMatchObject({
            state: 'cleanup-failed',
            workspaceHandoffState: 'complete',
          });
          expect(original.proof.cleanupOccurrence).toBeUndefined();
          expect(original.proof.physicalCleanup).toBeUndefined();
          // Scheduler inspection cannot manufacture physical cleanup or replace the terminal Turn.
          for (const _ of ['inspect', 'repeat']) {
            await runSchedulerRecoveryMaintenance(coreDb, recovery);
            expect(readAttempt()).toMatchObject({ phase: 'closing', fenceRef: null });
            expect(readExclusions()).toEqual(exclusions);
            const current = readCleanup();
            expect(current.proof).toEqual(original.proof);
            expect(current.session).toMatchObject({
              attemptId,
              state: 'cleanup-failed',
              physicalCleanedAt: null,
              workspaceHandoffState: 'complete',
            });
          }
          expect(backend.calls.filter((call) => call === 'cleanupSession')).toHaveLength(1);
          expect(reloaded.getTurnById(turn.id)).toEqual(originalTurn);
          expect(reloaded.getTurnLineage(originalTurn)?.launchId).toBe(originalLaunch);
          expect(reloaded.getTurnEvents(turn.id)).toEqual(originalEvents);
          expect(originalEvents).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                event: 'turn.completed',
                data: expect.objectContaining({ stopReason: 'error' }),
              }),
            ])
          );
        }
      } finally {
        coreDb.sqlite.close();
      }
    }
  );

  it('closes Workspace readers and resumes the accepted final after cleanup persistence fails', async () => {
    const coreDb = openCoreDb(mkdtempSync(join(tmpdir(), 'openkit-governance-cleanup-status-')));
    applyMigrations(coreDb);

    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: LOCAL_USER_ID,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    const setupDb = openTestWorkspaceDb(coreDb);
    const sqlitePrototype = Object.getPrototypeOf(setupDb.sqlite) as {
      close: typeof setupDb.sqlite.close;
      prepare: typeof setupDb.sqlite.prepare;
    };
    const prepareSpy = vi
      .spyOn(getControlStoreWorkerClient(), 'projectCleanup')
      .mockRejectedValue(new Error('cleanup status persistence failed'));
    // Storage65: observe only this runtime owner's handles, excluding independent ledger inspectors.
    const runtimeReaders = new Set<WorkspaceDb['sqlite']>();
    const close = sqlitePrototype.close;
    const closeSpy =
      vi.fn<
        (
          reader: WorkspaceDb['sqlite'],
          outcome: { readonly: boolean; queryOnly: unknown; wasOpen: boolean; openAfter: boolean }
        ) => void
      >();
    const closeObserver = vi.spyOn(sqlitePrototype, 'close').mockImplementation(function (
      this: WorkspaceDb['sqlite']
    ) {
      if (!runtimeReaders.has(this)) return close.call(this);
      const readonly = this.readonly;
      const wasOpen = this.open;
      let queryOnly: unknown = null;
      if (wasOpen) {
        try {
          queryOnly = this.pragma('query_only', { simple: true });
        } catch (error) {
          queryOnly = { observationError: error instanceof Error ? error.name : 'unknown' };
        }
      }
      try {
        return close.call(this);
      } finally {
        closeSpy(this, { readonly, queryOnly, wasOpen, openAfter: this.open });
      }
    });
    setupDb.sqlite.close();
    closeSpy.mockClear();

    const turn = await createAssignedTurn(
      store,
      'ws_00000000-0000-7000-8000-000000000001',
      'th_00000000-0000-7000-8000-000000000001',
      'Fail cleanup status persistence'
    );
    const backend = new FakeWorkerGovernanceBackend();
    const executor = await createAdmittedModeledWorkerExecutor(
      {
        // Keep the existing deterministic fixture clock across the native owner boundary.
        now: () => new Date().toISOString(),
        fileAdmission: new FileStorageAdmission(coreDb.dataRoot, () => 0n),
        backend,
        coreDb,
        createLaunchId: () => testEntityId('launch', 'as_cleanup_status_1'),
        environmentBackend: {
          kind: 'openshell',
        },
      },
      true,
      'owner'
    );
    const closeout = observeAcceptedCloseoutFault(coreDb, store, turn.id, backend, executor);

    const readerOwner = executor as unknown as {
      openWorkspaceDb(workspaceId: string): WorkspaceDb | null;
    };
    const openReader = readerOwner.openWorkspaceDb.bind(readerOwner);
    const openedReader = vi.spyOn(readerOwner, 'openWorkspaceDb').mockImplementation((id) => {
      const db = openReader(id);
      if (db) {
        expect(db.sqlite.readonly).toBe(true);
        expect(db.sqlite.pragma('query_only', { simple: true })).toBe(1);
        runtimeReaders.add(db.sqlite);
      }
      return db;
    });

    try {
      await expect(
        startWithExecutorAttempt(
          coreDb,
          executor,
          store,
          turn,
          testEntityId('launch', 'as_cleanup_status_1'),
          new Date().toISOString(),
          'Fail cleanup status persistence',
          {
            agentSetup: createTestAgentSetup(),
            requestId: '00000000-0000-4000-8000-000000000207',
            triggerActor: turn.triggerActor,
            ...remoteGitInputFixture(),
          }
        )
      ).rejects.toThrow('cleanup status persistence failed');

      expect(backend.calls.filter((call) => call === 'cleanupSession')).toHaveLength(1);
      expect(store.getTurnById(turn.id)).toMatchObject({ status: 'running' });
      // Every actual runtime-owned physical reader must close once, regardless of stage count.
      expect(runtimeReaders.size).toBeGreaterThan(0);
      expect(closeSpy.mock.calls).toHaveLength(runtimeReaders.size);
      expect(closeSpy.mock.calls.every(([reader]) => runtimeReaders.has(reader))).toBe(true);
      for (const reader of runtimeReaders) {
        const attempts = closeSpy.mock.calls.filter(([actual]) => actual === reader);
        expect(attempts).toHaveLength(1);
        expect(attempts[0]![1]).toEqual({
          readonly: true,
          queryOnly: 1,
          wasOpen: true,
          openAfter: false,
        });
        expect(reader.open).toBe(false);
      }
      const workspaceDb = openTestWorkspaceDb(coreDb);
      try {
        expect(
          listBackendWorkspaceHandles(workspaceDb, 'ws_00000000-0000-7000-8000-000000000001')
        ).toEqual([
          expect.objectContaining({
            cleanupStatus: 'pending',
            workerSessionId: testEntityId('sbxi', testEntityId('launch', 'as_cleanup_status_1')),
          }),
        ]);
      } finally {
        workspaceDb.sqlite.close();
      }
      await closeout.expectHeld();
    } finally {
      openedReader.mockRestore();
      closeObserver.mockRestore();
      prepareSpy.mockRestore();
    }

    await closeout.retryAndReplay();
    coreDb.sqlite.close();
  });

  it('fails with one terminal outcome when workspace storage cannot be opened', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-governance-workspace-open-fail-'));
    const coreDb = openCoreDb(dataRoot);
    applyMigrations(coreDb);

    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: LOCAL_USER_ID,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    const turn = await createAssignedTurn(
      store,
      'ws_00000000-0000-7000-8000-000000000001',
      'th_00000000-0000-7000-8000-000000000001',
      'Fail workspace storage open'
    );
    await recordExecutorAttempt(coreDb, {
      launchId: testEntityId('launch', 'as_workspace_open_fail_1'),
      packageSnapshotId: `aepsnap_${turn.id}_as_workspace_open_fail_1`,
      sandboxBindingRef: `lease-binding:${turn.id}`,
      threadId: turn.threadId,
      turnId: turn.id,
    });
    const healthy = await store.createWorkspace('Healthy quarantine control');
    recordWorkspaceOwnerMembership({ coreDb, ownerUserId: LOCAL_USER_ID, workspaceId: healthy.id });
    await shutdownControlStoreWorkerClient();
    rmSync(workspaceDbPath(dataRoot, 'ws_00000000-0000-7000-8000-000000000001'), { force: true });
    mkdirSync(workspaceDbPath(dataRoot, 'ws_00000000-0000-7000-8000-000000000001'), {
      recursive: true,
    });
    await verifyAndMigrateExistingScopedDatabases(dataRoot);
    const reopenedStore = new FsStore({ dataRoot });
    const executor = new WorkerGovernanceTurnExecutor({
      // Keep the existing deterministic fixture clock across the native owner boundary.
      now: () => new Date().toISOString(),
      fileAdmission: new FileStorageAdmission(coreDb.dataRoot, () => 0n),
      backend: new FakeWorkerGovernanceBackend(),
      coreDb,
      createLaunchId: () => testEntityId('launch', 'as_workspace_open_fail_1'),
      environmentBackend: {
        kind: 'openshell',
      },
    });

    try {
      await expect(
        executor.startTurn(store, turn.id, 'Fail workspace storage open', {
          attemptId: testEntityId('attempt', `lease_${turn.id}`),
          launchId: testEntityId('launch', 'as_workspace_open_fail_1'),
          sandboxBindingRef: `lease-binding:${turn.id}`,
          agentSetup: createTestAgentSetup(),
          requestId: '00000000-0000-4000-8000-000000000208',
          triggerActor: turn.triggerActor,
          workspaceRoots: [],
        })
      ).rejects.toThrow();

      expect(scopeAdmissionFailures(dataRoot)).toContainEqual({
        scope: 'workspace',
        id: workspaceIdForOwner(turn.owner),
        check: 'database',
      });
      const app = createAppWithWorkspaceAuthority({
        coreDb,
        dataRoot,
        store: reopenedStore,
        turnExecutor: executor,
      });
      const refused = await app.request(
        ...operationRequest('workspace.read', {
          workspaceId: workspaceIdForOwner(turn.owner),
        })
      );
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({
        code: 'recovery_required',
        message: expect.stringContaining('quarantined'),
      });
      const available = await app.request(
        ...operationRequest('workspace.read', { workspaceId: healthy.id })
      );
      expect(available.status).toBe(200);
      expect(await available.json()).toMatchObject({ id: healthy.id });
      expect(
        lstatSync(workspaceDbPath(dataRoot, workspaceIdForOwner(turn.owner))).isDirectory()
      ).toBe(true);
      expect(readdirSync(workspaceDbPath(dataRoot, workspaceIdForOwner(turn.owner)))).toEqual([]);
      // Quarantine must also permit new work in an independently healthy Workspace.
      const progress = await app.request(
        ...operationRequest(
          'thread.create',
          { workspaceId: healthy.id },
          {
            body: JSON.stringify({ name: 'Healthy progress', requestId: randomUUID() }),
          }
        )
      );
      expect(progress.status).toBe(200);
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('does not emit completed before failed when workspace storage close fails', async () => {
    const coreDb = openCoreDb(mkdtempSync(join(tmpdir(), 'openkit-governance-close-fail-')));
    applyMigrations(coreDb);
    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: LOCAL_USER_ID,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    const setupDb = openTestWorkspaceDb(coreDb);
    const sqlitePrototype = Object.getPrototypeOf(setupDb.sqlite) as {
      close: typeof setupDb.sqlite.close;
    };
    setupDb.sqlite.close();
    const turn = await createAssignedTurn(
      store,
      'ws_00000000-0000-7000-8000-000000000001',
      'th_00000000-0000-7000-8000-000000000001',
      'Fail workspace storage close'
    );
    const close = sqlitePrototype.close;
    const runtimeReaders = new Set<WorkspaceDb['sqlite']>();
    let injected = false;
    const closeSpy = vi.spyOn(sqlitePrototype, 'close').mockImplementation(function () {
      if (!injected && runtimeReaders.has(this)) {
        injected = true;
        throw new Error('workspace storage close failed');
      }
      return close.call(this);
    });
    const executor = new WorkerGovernanceTurnExecutor({
      // Keep the existing deterministic fixture clock across the native owner boundary.
      now: () => new Date().toISOString(),
      fileAdmission: new FileStorageAdmission(coreDb.dataRoot, () => 0n),
      backend: new FakeWorkerGovernanceBackend(),
      coreDb,
      createLaunchId: () => testEntityId('launch', 'as_workspace_close_fail_1'),
      environmentBackend: {
        kind: 'openshell',
      },
    });

    const readerOwner = executor as unknown as {
      openWorkspaceDb(workspaceId: string): WorkspaceDb | null;
    };
    const openReader = readerOwner.openWorkspaceDb.bind(readerOwner);
    const openedReader = vi.spyOn(readerOwner, 'openWorkspaceDb').mockImplementation((id) => {
      const db = openReader(id);
      if (db) {
        expect(db.sqlite.readonly).toBe(true);
        expect(db.sqlite.pragma('query_only', { simple: true })).toBe(1);
        runtimeReaders.add(db.sqlite);
      }
      return db;
    });

    try {
      await expect(
        startWithExecutorAttempt(
          coreDb,
          executor,
          store,
          turn,
          testEntityId('launch', 'as_workspace_close_fail_1'),
          new Date().toISOString(),
          'Fail workspace storage close',
          {
            agentSetup: createTestAgentSetup(),
            requestId: '00000000-0000-4000-8000-000000000210',
            triggerActor: turn.triggerActor,
            workspaceRoots: [],
          }
        )
      ).rejects.toThrow('workspace storage close failed');

      expect(store.getTurnById(turn.id)).toMatchObject({ status: 'failed' });
      expect(
        store.getTurnEvents(turn.id).filter((event) => event.event === 'turn.completed')
      ).toEqual([
        expect.objectContaining({
          data: expect.objectContaining({ stopReason: 'error' }),
        }),
      ]);
    } finally {
      openedReader.mockRestore();
      closeSpy.mockRestore();
      for (const reader of runtimeReaders) if (reader.open) reader.close();
      coreDb.sqlite.close();
    }
  });

  it('preserves and resumes the accepted final after the shared terminal write fails', async () => {
    const coreDb = openCoreDb(mkdtempSync(join(tmpdir(), 'openkit-governance-admitted-')));
    applyMigrations(coreDb);
    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: LOCAL_USER_ID,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    const turn = await createAssignedTurn(
      store,
      'ws_00000000-0000-7000-8000-000000000001',
      'th_00000000-0000-7000-8000-000000000001',
      'Fail completed turn persistence'
    );
    const client = getControlStoreWorkerClient();
    const terminal = client.terminal.bind(client);
    const updateTurnSpy = vi
      .spyOn(client, 'terminal')
      .mockImplementation(async (database, input) => {
        if (input.turn.record.status === 'completed') {
          throw new Error('completed turn persistence failed');
        }
        return await terminal(database, input);
      });
    const backend = new FakeWorkerGovernanceBackend();
    const executor = await createAdmittedModeledWorkerExecutor(
      {
        // Keep the existing deterministic fixture clock across the native owner boundary.
        now: () => new Date().toISOString(),
        fileAdmission: new FileStorageAdmission(coreDb.dataRoot, () => 0n),
        coreDb,
        backend,
        createLaunchId: () => testEntityId('launch', 'as_completed_turn_persistence_fail_1'),
        environmentBackend: {
          kind: 'openshell',
        },
      },
      true
    );
    const closeout = observeAcceptedCloseoutFault(coreDb, store, turn.id, backend, executor);

    try {
      await expect(
        startWithExecutorAttempt(
          coreDb,
          executor,
          store,
          turn,
          testEntityId('launch', 'as_completed_turn_persistence_fail_1'),
          new Date().toISOString(),
          'Fail completed turn persistence',
          {
            agentSetup: createTestAgentSetup(),
            requestId: '00000000-0000-4000-8000-000000000211',
            triggerActor: turn.triggerActor,
            workspaceRoots: [],
          }
        )
      ).rejects.toThrow('completed turn persistence failed');

      expect(store.getTurnLineage(turn)?.launchId).toBe(
        testEntityId('launch', 'as_completed_turn_persistence_fail_1')
      );
      expect(store.getTurnById(turn.id)).toMatchObject({ status: 'running' });
      await closeout.expectHeld();
    } finally {
      updateTurnSpy.mockRestore();
    }
    await closeout.retryAndReplay();
    coreDb.sqlite.close();
  });

  it('fails terminally when the backend rejects without an error value', async () => {
    const coreDb = openCoreDb(mkdtempSync(join(tmpdir(), 'openkit-governance-admitted-')));
    applyMigrations(coreDb);
    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: LOCAL_USER_ID,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    const turn = await createAssignedTurn(
      store,
      'ws_00000000-0000-7000-8000-000000000001',
      'th_00000000-0000-7000-8000-000000000001',
      'Reject without an error value'
    );
    const backend = new FakeWorkerGovernanceBackend();
    const collectEvidenceSpy = vi.spyOn(backend, 'collectEvidence').mockRejectedValue(undefined);
    const executor = new WorkerGovernanceTurnExecutor({
      // Keep the existing deterministic fixture clock across the native owner boundary.
      now: () => new Date().toISOString(),
      fileAdmission: new FileStorageAdmission(coreDb.dataRoot, () => 0n),
      coreDb,
      backend,
      createLaunchId: () => testEntityId('launch', 'as_falsey_rejection_1'),
      environmentBackend: {
        kind: 'openshell',
      },
    });
    let rejected = false;

    try {
      await startWithExecutorAttempt(
        coreDb,
        executor,
        store,
        turn,
        testEntityId('launch', 'as_falsey_rejection_1'),
        new Date().toISOString(),
        'Reject without an error value',
        {
          agentSetup: createTestAgentSetup(),
          requestId: '00000000-0000-4000-8000-000000000101',
          triggerActor: turn.triggerActor,
          workspaceRoots: [],
        }
      );
    } catch {
      rejected = true;
    } finally {
      collectEvidenceSpy.mockRestore();
    }

    expect({
      rejected,
      status: store.getTurnById(turn.id).status,
      terminalEvents: store
        .getTurnEvents(turn.id)
        .filter((event) => event.event === 'turn.completed'),
    }).toEqual({
      rejected: true,
      status: 'failed',
      terminalEvents: [
        expect.objectContaining({ data: expect.objectContaining({ stopReason: 'error' }) }),
      ],
    });
    coreDb.sqlite.close();
  });

  it('keeps one terminal outcome when completion notification fails before persistence', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-governance-terminal-notify-fail-'));
    const coreDb = openCoreDb(dataRoot);
    applyMigrations(coreDb);
    const store = await createDemoStore({ dataRoot });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: LOCAL_USER_ID,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    const turn = await createAssignedTurn(
      store,
      'ws_00000000-0000-7000-8000-000000000001',
      'th_00000000-0000-7000-8000-000000000001',
      'Fail completion notification'
    );
    const unsubscribe = store.addTurnListener(turn.id, (event) => {
      if (event.data.type === 'turn-completed' && event.data.stopReason === 'completed') {
        throw new Error('completion notification failed before persistence');
      }
    });
    const executor = new WorkerGovernanceTurnExecutor({
      // Keep the existing deterministic fixture clock across the native owner boundary.
      now: () => new Date().toISOString(),
      fileAdmission: new FileStorageAdmission(coreDb.dataRoot, () => 0n),
      coreDb,
      backend: new FakeWorkerGovernanceBackend(),
      createLaunchId: () => testEntityId('launch', 'as_terminal_notify_fail_1'),
      environmentBackend: {
        kind: 'openshell',
      },
    });
    let failure: unknown = null;

    try {
      await startWithExecutorAttempt(
        coreDb,
        executor,
        store,
        turn,
        testEntityId('launch', 'as_terminal_notify_fail_1'),
        new Date().toISOString(),
        'Fail completion notification',
        {
          agentSetup: createTestAgentSetup(),
          requestId: '00000000-0000-4000-8000-000000000102',
          triggerActor: turn.triggerActor,
          workspaceRoots: [],
        }
      );
    } catch (error) {
      failure = error;
    } finally {
      unsubscribe();
    }

    const durableStore = await createDemoStore({ dataRoot });
    const durableTurn = durableStore.getTurnById(turn.id);
    const terminalEvents = durableStore
      .getTurnEvents(turn.id)
      .filter((event) => event.event === 'turn.completed');

    expect(failure).toBeInstanceOf(Error);
    expect(terminalEvents).toHaveLength(1);
    expect(terminalEvents[0]).toMatchObject({
      data: { turn: { status: durableTurn.status } },
    });
    coreDb.sqlite.close();
  });

  it.each(['turn', 'turn-event'] as const)(
    'terminalizes after the failed %s write reports an after-write failure',
    async (failurePoint) => {
      const dataRoot = mkdtempSync(join(tmpdir(), `openkit-governance-${failurePoint}-fail-`));
      const coreDb = openCoreDb(dataRoot);
      applyMigrations(coreDb);
      const store = await createDemoStore({ dataRoot });
      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId: LOCAL_USER_ID,
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      });
      const turn = await createAssignedTurn(
        store,
        'ws_00000000-0000-7000-8000-000000000001',
        'th_00000000-0000-7000-8000-000000000001',
        `Fail ${failurePoint} persistence`
      );
      const backend = new FakeWorkerGovernanceBackend();
      const requestId =
        failurePoint === 'turn'
          ? '00000000-0000-4000-8000-000000000104'
          : '00000000-0000-4000-8000-000000000105';
      const collectEvidenceSpy = vi
        .spyOn(backend, 'collectEvidence')
        .mockRejectedValue(new Error('worker execution failed'));
      let restoreFailure = (): void => {};
      let injected = false;

      if (failurePoint === 'turn') {
        const client = getControlStoreWorkerClient();
        const terminal = client.terminal.bind(client);
        const spy = vi.spyOn(client, 'terminal').mockImplementation(async (database, input) => {
          const committed = await terminal(database, input);
          if (!injected && input.turn.record.status === 'failed') {
            injected = true;
            throw new Error('failed Turn persistence reported failure after write');
          }
          return committed;
        });
        restoreFailure = () => spy.mockRestore();
      } else {
        const emitTurnEvent = store.emitTurnEvent.bind(store);
        const spy = vi.spyOn(store, 'emitTurnEvent').mockImplementation((id, event) => {
          const emitted = emitTurnEvent(id, event);
          if (
            !injected &&
            event.data.type === 'turn-completed' &&
            event.data.turn.status === 'failed'
          ) {
            injected = true;
            throw new Error('failed Turn event reported failure after write');
          }
          return emitted;
        });
        restoreFailure = () => spy.mockRestore();
      }

      const executor = new WorkerGovernanceTurnExecutor({
        // Keep the existing deterministic fixture clock across the native owner boundary.
        now: () => new Date().toISOString(),
        fileAdmission: new FileStorageAdmission(coreDb.dataRoot, () => 0n),
        coreDb,
        backend,
        createLaunchId: () => testEntityId('launch', `as_${failurePoint}_fail_1`),
        environmentBackend: {
          kind: 'openshell',
        },
      });
      let failure: unknown = null;

      try {
        await startWithExecutorAttempt(
          coreDb,
          executor,
          store,
          turn,
          testEntityId('launch', `as_${failurePoint}_fail_1`),
          new Date().toISOString(),
          `Fail ${failurePoint} persistence`,
          {
            agentSetup: createTestAgentSetup(),
            requestId,
            triggerActor: turn.triggerActor,
            workspaceRoots: [],
          }
        );
      } catch (error) {
        failure = error;
      } finally {
        restoreFailure();
        collectEvidenceSpy.mockRestore();
      }
      expect(injected).toBe(true);
      const durableStore = await createDemoStore({ dataRoot });
      expect(failure).toBeInstanceOf(AggregateError);
      expect(durableStore.getTurnById(turn.id)).toMatchObject({ status: 'failed' });
      expect(
        durableStore.getTurnEvents(turn.id).filter((event) => event.event === 'turn.completed')
      ).toEqual([
        expect.objectContaining({
          data: expect.objectContaining({ stopReason: 'error' }),
        }),
      ]);
      coreDb.sqlite.close();
    }
  );

  it('refuses an overview whose selected evidence becomes unavailable during awaited source verification before package publication', async () => {
    const fixture = await createWorkerContextExecutorFixture('overview-revoked-publication');
    const workspaceId = workspaceIdForOwner(fixture.turn.owner);
    const notebook = fixture.notebook;
    const baseRevision = notebook.publishedRevision();
    const admitted = await knowledgeOverviewReader.prepareKnowledgeOverview({
      coreDb: fixture.coreDb,
      store: fixture.store,
      workspaceId,
      threadId: fixture.turn.threadId,
      turnId: fixture.turn.id,
      actor: fixture.turn.triggerActor,
    });
    const projection = JSON.parse(
      admitted.text.slice('<knowledge_overviews>'.length, -'</knowledge_overviews>'.length)
    );
    expect(projection.overviews).toContainEqual(
      expect.objectContaining({
        scope: `workspace:${workspaceId}`,
        notebookRevision: baseRevision,
        content: notebook.readRevision(baseRevision).files['index.md'],
      })
    );
    expect(() => admitted.assertCurrent()).not.toThrow();
    const manifestPath = join(fixture.packageRoot, 'package.json');
    let revoked = false;
    const prepareMaterial = materialSourceReader.prepareMaterialSourceInput;
    // Keep the real source bytes and checks; change current authority only after its awaited stream read.
    const verification = vi
      .spyOn(materialSourceReader, 'prepareMaterialSourceInput')
      .mockImplementation(async (...args) => {
        const prepared = await prepareMaterial(...args);
        return {
          ...prepared,
          source: {
            ...prepared.source,
            open: async function* (signal) {
              for await (const chunk of prepared.source.open(signal)) {
                if (!revoked) {
                  expect(existsSync(fixture.packageRoot)).toBe(true);
                  expect(existsSync(manifestPath)).toBe(false);
                  // Deliberate loss after valid owner setup: the selected immutable Notebook
                  // is unavailable. Reserved Index metadata cannot carry a sensitivity label.
                  rmSync(
                    join(
                      fixture.coreDb.dataRoot,
                      'workspaces',
                      workspaceId,
                      'knowledge',
                      'notebook.git'
                    ),
                    {
                      recursive: true,
                      force: true,
                    }
                  );
                  revoked = true;
                }
                yield chunk;
              }
            },
          },
        };
      });
    const backend = new FakeWorkerGovernanceBackend();
    const submit = vi.spyOn(backend, 'submit');
    const executor = new WorkerGovernanceTurnExecutor({
      fileAdmission: new FileStorageAdmission(fixture.coreDb.dataRoot, () => 0n),
      backend,
      coreDb: fixture.coreDb,
      createLaunchId: () => fixture.launchId,
      environmentBackend: { kind: 'openshell' },
      now: () => '2026-07-15T00:00:03.000Z',
    });
    try {
      await expect(
        executor.startTurn(fixture.store, fixture.turn.id, fixture.workerRequest, {
          attemptId: testEntityId('attempt', `lease_${fixture.turn.id}`),
          launchId: fixture.launchId,
          agentSetup: createTestAgentSetup(),
          requestId: fixture.requestId,
          sandboxBindingRef: fixture.sandboxBindingRef,
          triggerActor: fixture.turn.triggerActor,
          workspaceRoots: [],
        })
      ).rejects.toMatchObject({ code: 'source_unavailable', status: 503 });
      expect(revoked).toBe(true);
      // S39 Knowledge Handling requires current overview authority before package publication.
      expect(existsSync(manifestPath)).toBe(false);
      expect(existsSync(fixture.tracePath)).toBe(false);
      expect(backend.calls).not.toContain('materialize');
      expect(submit).not.toHaveBeenCalled();
    } finally {
      verification.mockRestore();
      submit.mockRestore();
      fixture.coreDb.sqlite.close();
    }
  });

  it.each(['validation', 'launch'] as const)(
    'refuses an overview revoked during awaited %s before later disclosure',
    async (boundary) => {
      const fixture = await createWorkerContextExecutorFixture(`overview-revoked-${boundary}`);
      let current = true;
      const overview = vi
        .spyOn(knowledgeOverviewReader, 'prepareKnowledgeOverview')
        .mockResolvedValue({
          text: 'Bounded overview from a source admitted at preparation.',
          assertCurrent: () => {
            if (!current) throw new Error('Overview source revoked.');
          },
        });
      const backend = new FakeWorkerGovernanceBackend();
      const barrier =
        boundary === 'validation'
          ? vi.spyOn(backend, 'validatePackage').mockImplementation(async () => {
              current = false;
              return [];
            })
          : vi.spyOn(backend, 'prepareLaunch').mockImplementation(async () => {
              current = false;
            });
      const submit = vi.spyOn(backend, 'submit');
      // The App factory's admitted NanoHost reader and cleanup binding: the direct constructor must not
      // send the retired Core backend-session frame when it cleans up after the refusal.
      const storage = await admitTestNativeEnvironmentForRoot(
        fixture.coreDb,
        createTestAgentSetup().manifest
      );
      const executor = new WorkerGovernanceTurnExecutor({
        fileAdmission: new FileStorageAdmission(fixture.coreDb.dataRoot, () => 0n),
        backend,
        coreDb: fixture.coreDb,
        createLaunchId: () => fixture.launchId,
        environmentBackend: { kind: 'openshell' },
        now: () => '2026-07-15T00:00:03.000Z',
        ...testWorkerExecutorNanoHostJoins(storage),
      });
      const attemptId = testEntityId('attempt', `lease_${fixture.turn.id}`);
      try {
        const started = executor.startTurn(fixture.store, fixture.turn.id, fixture.workerRequest, {
          attemptId,
          launchId: fixture.launchId,
          agentSetup: createTestAgentSetup(),
          requestId: fixture.requestId,
          sandboxBindingRef: fixture.sandboxBindingRef,
          triggerActor: fixture.turn.triggerActor,
          workspaceRoots: [],
        });
        if (boundary === 'validation') {
          await expect(started).rejects.toMatchObject({ code: 'source_unavailable', status: 503 });
          expect(backend.calls).not.toContain('materialize');
        } else {
          const failure = await started.then(
            () => undefined,
            (error: unknown) => error
          );
          // The original authority refusal stays first. The pre-submit anchor's physical cleanup holds
          // until K8b's first-cleanup receipt; K8b flips this second error into the terminal receipt.
          expect(failure).toBeInstanceOf(AggregateError);
          expect((failure as AggregateError).errors).toEqual([
            expect.objectContaining({ code: 'source_unavailable', status: 503 }),
            expect.objectContaining({
              code: 'recovery_required',
              message: 'Admitted NanoHost cleanup requires recovery.',
            }),
          ]);
          expect(backend.calls).toContain('materialize');
          // Core closes the never-submitted attempt without an effect.
          expect(
            attempts.requireSchedulerExecutionAttempt(fixture.coreDb, attemptId)
          ).toMatchObject({
            phase: 'closed',
            disposition: 'not_accepted',
            operationId: null,
            deadline: null,
            fenceRef: null,
          });
        }
        expect(submit).not.toHaveBeenCalled();
      } finally {
        overview.mockRestore();
        barrier.mockRestore();
        submit.mockRestore();
        fixture.coreDb.sqlite.close();
      }
    }
  );

  it('prepares the bounded scope overview and tells the Worker where to read it', async () => {
    const fixture = await createWorkerContextExecutorFixture('knowledge-overview');
    const notebook = fixture.notebook;
    const revision = notebook.publishedRevision();
    const index = notebook.readRevision(revision).files['index.md']!;
    const backend = new FakeWorkerGovernanceBackend();
    const executor = await createAdmittedModeledWorkerExecutor(
      {
        fileAdmission: new FileStorageAdmission(fixture.coreDb.dataRoot, () => 0n),
        backend,
        coreDb: fixture.coreDb,
        createLaunchId: () => fixture.launchId,
        environmentBackend: { kind: 'openshell' },
        now: () => new Date().toISOString(),
      },
      true,
      'owner'
    );
    try {
      await executor.startTurn(fixture.store, fixture.turn.id, fixture.workerRequest, {
        attemptId: testEntityId('attempt', `lease_${fixture.turn.id}`),
        launchId: fixture.launchId,
        agentSetup: createTestAgentSetup(),
        requestId: fixture.requestId,
        sandboxBindingRef: fixture.sandboxBindingRef,
        triggerActor: fixture.turn.triggerActor,
        workspaceRoots: [],
      });
      const overview = readFileSync(join(fixture.packageRoot, 'knowledge-overview.md'), 'utf8');
      const projection = JSON.parse(
        overview.slice('<knowledge_overviews>'.length, -'</knowledge_overviews>'.length)
      );
      expect(projection.overviews).toEqual([
        expect.objectContaining({
          scope: `workspace:${workspaceIdForOwner(fixture.turn.owner)}`,
          path: 'index.md',
          notebookRevision: revision,
          contentDigest: turnRuntimeSha256(Buffer.from(index)),
          truncated: false,
          content: index,
        }),
      ]);
      const trace = parseWorkerContextPackageTrace(
        JSON.parse(readFileSync(fixture.tracePath, 'utf8')),
        readFileSync(join(fixture.packageRoot, 'package.json'))
      );
      expect(trace.fileInventory).toContainEqual({
        path: 'knowledge-overview.md',
        byteLength: Buffer.byteLength(overview),
        contentDigest: turnRuntimeSha256(Buffer.from(overview)),
      });
      expect(readFileSync(join(fixture.packageRoot, 'instructions.md'), 'utf8')).toBe(
        fixture.workerRequest
      );
      expect(backend.lastPackage?.extensions?.openkit?.turnInput).toContain(fixture.workerRequest);
      expect(backend.lastPackage?.extensions?.openkit?.turnInput).toContain(
        `${workerSessionInputPaths(fixture.launchId).contextRoot}/knowledge-overview.md`
      );
      expect(backend.lastPackage?.extensions?.openkit?.turnInput).toContain('knowledge_ask');
    } finally {
      fixture.coreDb.sqlite.close();
    }
  });

  it('accepts the exact Artifact Review follow-up request through the S39 boundary', async () => {
    const artifactContent = 'Redo this exact Artifact.';
    const workerRequest = JSON.stringify({
      kind: 'artifact-review-follow-up',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      reviewId: 'arev_00000000-0000-725e-9350-18e29b99fc35',
      artifactId: 'ar_00000000-0000-7f52-a2ff-8f9bfabc26a1',
      artifactVersion: 1,
      contentDigest: `sha256:${createHash('sha256').update(artifactContent).digest('hex')}`,
      artifactContent,
      artifactMediaType: 'text/plain',
      sourceThreadId: 'th_00000000-0000-7000-8000-000000000001',
      sourceTurnId: testEntityId('tu', 'tu_source_review'),
      sourceAgentId: 'agent_codex_host',
      materialProposal: null,
      decision: 'redo',
      feedback: 'Address the missing evidence.',
      decisionRequestId: '00000000-0000-4000-8000-000000000270',
      workerRequestId: '00000000-0000-4000-8000-000000000270',
    });
    const fixture = await createWorkerContextExecutorFixture('artifact-follow-up', {
      workerRequest,
      prepareThread: async (store, threadId) => {
        const source = await createAssignedTurn(
          store,
          'ws_00000000-0000-7000-8000-000000000001',
          threadId,
          'Produce the reviewed Artifact.',
          testEntityId('tu', 'tu_source_review')
        );
        const createdAt = source.startedAt ?? '2026-07-14T00:00:00.000Z';
        await store.createArtifact({
          id: 'ar_00000000-0000-7f52-a2ff-8f9bfabc26a1',
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          threadId: source.threadId,
          turnId: source.id,
          kind: 'report',
          title: 'Reviewed Artifact',
          status: 'ready',
          summary: null,
          version: 1,
          content: { format: 'text', body: artifactContent },
          contentDigest: turnRuntimeSha256(Buffer.from(artifactContent, 'utf8')),
          lastMutationRequestId: 'source_artifact_review',
          origin: {
            kind: 'turn-output',
            threadId: source.threadId,
            turnId: source.id,
            requestId: 'source_artifact_review',
          },
          createdAt,
          updatedAt: createdAt,
        });
        await store.updateTurn(source.id, { status: 'completed', completedAt: source.startedAt! });
      },
    });
    const fileAdmission = new FileStorageAdmission(fixture.coreDb.dataRoot, () => 0n);
    const backend = new FakeWorkerGovernanceBackend();
    const executor = await createAdmittedModeledWorkerExecutor(
      {
        fileAdmission,
        backend,
        coreDb: fixture.coreDb,
        createLaunchId: () => fixture.launchId,
        environmentBackend: {
          kind: 'openshell',
        },
        now: () => new Date().toISOString(),
      },
      true,
      'owner'
    );

    try {
      await executor.startTurn(fixture.store, fixture.turn.id, workerRequest, {
        attemptId: testEntityId('attempt', `lease_${fixture.turn.id}`),
        launchId: fixture.launchId,
        agentSetup: createTestAgentSetup(),
        requestId: fixture.requestId,
        sandboxBindingRef: fixture.sandboxBindingRef,
        triggerActor: fixture.turn.triggerActor,
        workspaceRoots: [],
      });
      expect(readFileSync(join(fixture.packageRoot, 'instructions.md'), 'utf8')).toBe(
        workerRequest
      );
    } finally {
      fixture.coreDb.sqlite.close();
    }
  });

  it.each(['outcome', 'carried'] as const)(
    'preserves checkpoint-free %s delivery before native launch',
    async (cause) => {
      const triggerInput = 'Receive pending request outcomes.';
      const pendingRequestId = 'pending_context_question';
      const laterRequestId = 'pending_context_question_later';
      const now = '2026-07-15T00:00:03.000Z';
      const questions = [
        {
          id: 'tone',
          header: 'Tone',
          question: 'Which tone?',
          options: [],
          isOther: true,
          isSecret: false,
        },
      ];
      const prepareQuestion = async (
        store: FsStore,
        threadId: string,
        requestId: string,
        raisingTurnId: string,
        requestItemId: string
      ) => {
        const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
        const raising = await createAssignedTurn(
          store,
          workspaceId,
          threadId,
          'Ask the preceding question.',
          raisingTurnId
        );
        const requestItem = await store.createItem({
          id: requestItemId,
          owner: { kind: 'workspace', workspaceId },
          threadId,
          turnId: raising.id,
          type: 'user-input-request',
          responsibleUserId: LOCAL_USER_ID,
          userInputRequestId: requestId,
          prompt: 'Which tone?',
          questions,
          status: 'completed',
          createdAt: now,
          completedAt: now,
        });
        return { raising, requestItem, workspaceId, threadId, requestId };
      };
      const raiseQuestion = async (
        store: FsStore,
        question: Awaited<ReturnType<typeof prepareQuestion>>
      ) => {
        const { raising, requestItem, workspaceId, threadId, requestId } = question;
        const db = openWorkspaceDb(store.getDataRoot()!, workspaceId);
        try {
          await raiseRecordedPendingRequest(
            store,
            db.sqlite,
            {
              requestId,
              workspaceId,
              threadId,
              raisingTurnId: raising.id,
              requestItemId: requestItem.id,
              kind: 'user-input',
              requesterKind: 'worker',
              agentId: raising.agentId,
              responsibleUserId: LOCAL_USER_ID,
              questions,
              now,
            },
            requestItem
          );
        } finally {
          db.sqlite.close();
        }
      };
      let laterQuestion: Awaited<ReturnType<typeof prepareQuestion>> | undefined;
      const fixture = await createWorkerContextExecutorFixture(`pending-${cause}`, {
        attemptAdmittedAt: now,
        prepareTaskCheckpoint: false,
        workerRequest: triggerInput,
        ...(cause === 'carried'
          ? { turnStartReceipt: { input: triggerInput, profileId: 'profile_worker' } }
          : {}),
        prepareThread: async (store, threadId) => {
          const originalQuestion = await prepareQuestion(
            store,
            threadId,
            pendingRequestId,
            testEntityId('tu', 'tu_previous_question'),
            'it_00000000-0000-726a-90f0-84fe3c95037f'
          );
          await raiseQuestion(store, originalQuestion);
          await store.completeTurn(originalQuestion.raising.id, {
            status: 'completed',
            completedAt: now,
          });
          laterQuestion = await prepareQuestion(
            store,
            threadId,
            laterRequestId,
            testEntityId('tu', 'tu_next_question'),
            testEntityId('it', 'it_next_question')
          );
          await store.completeTurn(laterQuestion.raising.id, {
            status: 'completed',
            completedAt: now,
          });
        },
      });
      const workspaceDb = openTestWorkspaceDb(fixture.coreDb);
      await fixture.store.applyPendingRequestCommand(workspaceIdForOwner(fixture.turn.owner), {
        action: 'answer',
        workspaceId: workspaceIdForOwner(fixture.turn.owner),
        threadId: fixture.turn.threadId,
        requestId: pendingRequestId,
        actor: { kind: 'user', id: LOCAL_USER_ID },
        answers: { tone: ['Detailed'] },
        now,
      });
      const answered = readPendingRequest(workspaceDb.sqlite, pendingRequestId)!;
      const frozen = {
        ...answered,
        delivery: 'frozen' as const,
        deliveryTurnId: fixture.turn.id,
        deliveryCause: cause,
        publicationTurnId: fixture.turn.id,
        updatedAt: now,
      };
      expect(
        (
          await fixture.store.applyPendingRequestCommand(
            workspaceIdForOwner(fixture.turn.owner),
            {
              action: 'freeze',
              workspaceId: workspaceIdForOwner(fixture.turn.owner),
              threadId: fixture.turn.threadId,
              turnId: fixture.turn.id,
              executor: 'worker',
              agentId: fixture.turn.agentId,
              cause,
              now,
              expected: [{ requestId: pendingRequestId, sourceHash: commandInputHash(answered) }],
              expectedSelection: [pendingRequestId],
              expectedThreadCensus: [pendingRequestId],
            },
            { items: renderPendingOutcomeItems([frozen], fixture.turn.id, now) }
          )
        ).requestIds
      ).toHaveLength(1);
      const frozenInput = frozenPendingOutcomeInput(
        workspaceDb.sqlite,
        fixture.turn.id,
        triggerInput
      );
      const app = createApp({ coreDb: fixture.coreDb, mode: 'local', store: fixture.store });
      const backend = new FakeWorkerGovernanceBackend();
      const nativeLaunch = backend.submit.bind(backend);
      const launch = vi.spyOn(backend, 'submit').mockImplementation(async (...args) => {
        if (cause === 'carried') {
          const replay = await app.request('/api/app/operations/turn.start', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-openkit-request-id': fixture.requestId,
            },
            body: JSON.stringify({
              workspaceId: workspaceIdForOwner(fixture.turn.owner),
              threadId: fixture.turn.threadId,
              input: triggerInput,
              profileId: 'profile_worker',
            }),
          });
          expect(replay.status, await replay.clone().text()).toBe(202);
          expect(await replay.json()).toMatchObject({ id: fixture.turn.id, status: 'running' });
        }
        if (cause === 'outcome') {
          const digest = await readStrictWorkerContextPackageDigest({
            coreDb: fixture.coreDb,
            workspaceDb,
            store: fixture.store,
            threadId: fixture.turn.threadId,
            turnId: fixture.turn.id,
          });
          expect(digest).toMatch(/^ctxpkg_sha256_[a-f0-9]{64}$/);
          expect(readFileSync(join(fixture.packageRoot, 'instructions.md'), 'utf8')).toBe(
            frozenInput
          );
        }
        expect(
          fixture.store
            .listThreadItems(workspaceIdForOwner(fixture.turn.owner), fixture.turn.threadId)
            .find((item) => item.id === deriveEntityId('it', ['task-user', fixture.turn.id]))
        ).toMatchObject({
          type: 'user-message',
          text: cause === 'outcome' ? frozenInput : triggerInput,
          actor:
            cause === 'outcome'
              ? { kind: 'system', id: 'nanocore-pending-request', responsibleUserId: LOCAL_USER_ID }
              : fixture.turn.triggerActor,
        });
        return nativeLaunch(...args);
      });
      const executor = await createAdmittedModeledWorkerExecutor(
        {
          fileAdmission: new FileStorageAdmission(fixture.coreDb.dataRoot, () => 0n),
          backend,
          coreDb: fixture.coreDb,
          createLaunchId: () => fixture.launchId,
          now: () => now,
        },
        true
      );
      const start = () =>
        executor.startTurn(fixture.store, fixture.turn.id, triggerInput, {
          attemptId: testEntityId('attempt', `lease_${fixture.turn.id}`),
          launchId: fixture.launchId,
          agentSetup: createTestAgentSetup(),
          requestId: fixture.requestId,
          sandboxBindingRef: fixture.sandboxBindingRef,
          triggerActor: fixture.turn.triggerActor,
          workspaceRoots: [],
        });
      try {
        const member = workspaceDb.sqlite
          .prepare(`SELECT input_id AS inputId, input_bytes AS bytes FROM workspace_work_inputs
            WHERE invocation_id = ? AND input_id <> ?`)
          .get(fixture.turn.id, fixture.turn.id) as { inputId: string; bytes: Buffer };
        const replaceMember = workspaceDb.sqlite.prepare(
          'UPDATE workspace_work_inputs SET input_bytes = ? WHERE input_id = ?'
        );
        replaceMember.run(Buffer.from('{}'), member.inputId);
        await expect(start()).rejects.toMatchObject({ code: 'recovery_required' });
        expect(backend.calls).toEqual([]);
        expect(launch).not.toHaveBeenCalled();
        replaceMember.run(member.bytes, member.inputId);
        // A second ready outcome changes the Thread census after the original batch froze.
        if (!laterQuestion) throw new Error('Expected the prepared independent question.');
        const laterAnswer = 'Independent ready answer';
        const workspaceId = workspaceIdForOwner(fixture.turn.owner);
        await raiseQuestion(fixture.store, laterQuestion);
        await fixture.store.applyPendingRequestCommand(workspaceId, {
          action: 'answer',
          workspaceId,
          threadId: fixture.turn.threadId,
          requestId: laterRequestId,
          actor: { kind: 'user', id: LOCAL_USER_ID },
          answers: { tone: [laterAnswer] },
          now,
        });
        expect(readPendingRequest(workspaceDb.sqlite, laterRequestId)).toMatchObject({
          delivery: 'undelivered',
          answerMap: { tone: [laterAnswer] },
        });

        await start();
        expect(launch).toHaveBeenCalledOnce();
        expect(backend.lastPackage?.extensions?.openkit?.turnInput).toContain(frozenInput);
        expect(backend.lastPackage?.extensions?.openkit?.turnInput).not.toContain(laterAnswer);
        expect(
          getWorkerCheckpoint(
            workspaceDb,
            workspaceIdForOwner(fixture.turn.owner),
            fixture.turn.threadId,
            fixture.turn.id
          )
        ).toBeNull();
      } finally {
        workspaceDb.sqlite.close();
        fixture.coreDb.sqlite.close();
      }
    }
  );

  it('snapshots only explicitly selected Artifact versions with bounded delivered text', async () => {
    const fixture = await createWorkerContextExecutorFixture('selected-artifact');
    const workspaceDb = openTestWorkspaceDb(fixture.coreDb);
    const admission = new FileStorageAdmission(fixture.coreDb.dataRoot, () => 0n);
    const original = 'Selected original text. '.repeat(300);
    const recordedAt = '2026-10-17T00:00:00.000Z';
    const makeArtifact = (id: string, body: string) =>
      withCanonicalFileWriteAdmission(admission, () =>
        fixture.store.createArtifact({
          id,
          workspaceId: workspaceIdForOwner(fixture.turn.owner),
          threadId: null,
          turnId: null,
          kind: 'file',
          title: id,
          status: 'ready',
          summary: null,
          version: 1,
          content: { format: 'text', body },
          contentDigest: turnRuntimeSha256(Buffer.from(body, 'utf8')),
          lastMutationRequestId: id,
          origin: {
            kind: 'imported',
            sourceKind: 'direct-import',
            sourceId: id,
            sourceDigest: turnRuntimeSha256(Buffer.from(body, 'utf8')),
            actor: { kind: 'user', id: LOCAL_USER_ID },
            requestId: id,
            recordedAt,
          },
          createdAt: recordedAt,
          updatedAt: recordedAt,
        })
      );
    const selected = makeArtifact(allocateEntityId('ar'), original);
    makeArtifact(allocateEntityId('ar'), 'UNSELECTED PRIVATE MARKER');
    const request = JSON.parse(fixture.workerRequest);
    request.contextRefs.push({
      kind: 'artifact',
      id: selected.id,
      artifactVersion: selected.version,
    });
    try {
      const prepared = await prepareWorkerTurnContextPackage(
        fixture.coreDb,
        workspaceDb,
        fixture.store,
        getWorkerCheckpoint(
          workspaceDb,
          workspaceIdForOwner(fixture.turn.owner),
          fixture.turn.threadId,
          fixture.turn.id
        )!,
        {
          launchId: fixture.launchId,
          requestId: fixture.requestId,
          threadId: fixture.turn.threadId,
          turnId: fixture.turn.id,
          workerRequest: JSON.stringify(request),
          workspaceId: workspaceIdForOwner(fixture.turn.owner),
        },
        admission
      );
      const sources = prepared.packageFiles.sourceFiles?.filter(
        (source) => source.source.kind === 'artifact'
      );
      expect(sources).toHaveLength(1);
      expect(sources![0]).toMatchObject({
        source: { artifactVersion: 1, reference: { objectId: selected.id } },
        originalDigest: selected.contentDigest,
        byteLength: Buffer.byteLength(original),
        projection: { kind: 'excerpt', byteLength: 2_048, truncated: true },
      });
      expect(
        prepared.packageFiles.fileInventory.some((file) => file.path.startsWith('originals/'))
      ).toBe(false);
      expect(readFileSync(join(fixture.packageRoot, sources![0]!.packagePath), 'utf8')).toBe(
        original.slice(0, 2_048)
      );
      request.contextRefs[1].artifactVersion = 2;
      await expect(
        prepareWorkerTurnContextPackage(
          fixture.coreDb,
          workspaceDb,
          fixture.store,
          getWorkerCheckpoint(
            workspaceDb,
            workspaceIdForOwner(fixture.turn.owner),
            fixture.turn.threadId,
            fixture.turn.id
          )!,
          {
            launchId: fixture.launchId,
            requestId: fixture.requestId,
            threadId: fixture.turn.threadId,
            turnId: fixture.turn.id,
            workerRequest: JSON.stringify(request),
            workspaceId: workspaceIdForOwner(fixture.turn.owner),
          },
          admission
        )
      ).rejects.toThrow('Artifact');
    } finally {
      workspaceDb.sqlite.close();
      fixture.coreDb.sqlite.close();
    }
  });

  it('refuses a Material policy author revoked across real source preparation while the Worker stays eligible', async () => {
    const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
    const originatingThreadId = 'th_00000000-0000-7000-8000-000000000001';
    const fixture = await createWorkerContextExecutorFixture('material-policy-author-recheck', {
      skipInitialKnowledgeSelection: true,
      originatingThreadId,
      turnId: expectedTaskModeTurnId(
        'conversation.submit.task',
        LOCAL_USER_ID,
        workspaceId,
        originatingThreadId,
        '00000000-0000-4000-8000-000000000270'
      ),
    });
    const workspaceDb = openTestWorkspaceDb(fixture.coreDb);
    const authorId = allocateEntityId('usr');
    const timestamp = new Date().toISOString();
    // Use the existing Core User/member fixture shape; this author is distinct from the caller.
    fixture.coreDb.sqlite
      .prepare(
        "INSERT INTO users (id, display_name, email, email_verified, created_at, updated_at, kind, status) VALUES (?, 'Material Policy author', 'material-policy-author@example.test', 0, ?, ?, 'human', 'active')"
      )
      .run(authorId, Date.now(), Date.now());
    admitPlacementTestMember(fixture.coreDb, workspaceId, authorId, new Date(timestamp));
    writeManagedThreadPolicyFixture({
      dataRoot: fixture.coreDb.dataRoot,
      workspaceId,
      threadId: fixture.turn.threadId,
      userId: LOCAL_USER_ID,
      operations: ['thread.read'],
      agentId: fixture.turn.agentId!,
    });
    const policy = fixture.store.getWorkspaceResourceAccess(workspaceId);
    const permission = policy.statements.find((statement) => statement.kind === 'permission')!;
    const authoredPolicy = {
      ...policy,
      statements: [
        ...policy.statements,
        { ...permission, id: `${permission.id}-caller`, grant: { kind: 'ordinary' as const } },
      ].map((statement) => ({
        ...statement,
        author: { kind: 'human' as const, id: authorId },
        authority: { kind: 'human' as const, userId: authorId },
      })),
    };
    const path = join(
      fixture.coreDb.dataRoot,
      'workspaces',
      workspaceId,
      'config',
      'workspace.jsonc'
    );
    const config = parseJsoncObject(readFileSync(path, 'utf8'));
    const workspace = config.workspace as Record<string, unknown>;
    writeFileSync(
      path,
      JSON.stringify({
        ...config,
        workspace: {
          ...workspace,
          policy: { ...(workspace.policy as Record<string, unknown>), mediation: authoredPolicy },
        },
      })
    );
    const policyInput = { coreDb: fixture.coreDb, workspaceId, policy: authoredPolicy };
    const thread = fixture.store.getThread(workspaceId, fixture.turn.threadId);
    const worker = {
      kind: 'agent' as const,
      userId: LOCAL_USER_ID,
      agentId: fixture.turn.agentId!,
      processId: fixture.launchId,
    };
    const actualPrepare = materialSourceReader.prepareMaterialSourceInput;
    let revoked = false;
    const preparation = vi
      .spyOn(materialSourceReader, 'prepareMaterialSourceInput')
      .mockImplementation(async (...args) => {
        const result = await actualPrepare(...args);
        // S39 current Policy authority must survive this await, not just initial selection.
        expect(
          fixture.coreDb.sqlite.transaction(() => disableCanonicalUser(fixture.coreDb, authorId))()
        ).toMatchObject({ changed: true, user: { userId: authorId, status: 'disabled' } });
        revoked = true;
        return result;
      });
    try {
      expect(operationAuthorizer.readCurrentWorkspacePolicy(policyInput)).toEqual(authoredPolicy);
      expect(isThreadVisible(fixture.store, thread, LOCAL_USER_ID)).toBe(true);
      expect(
        isThreadVisible(fixture.store, thread, LOCAL_USER_ID, false, 'thread.read', worker)
      ).toBe(true);
      const result = await prepareWorkerTurnContextPackage(
        fixture.coreDb,
        workspaceDb,
        fixture.store,
        getWorkerCheckpoint(workspaceDb, workspaceId, fixture.turn.threadId, fixture.turn.id)!,
        {
          launchId: fixture.launchId,
          requestId: fixture.requestId,
          threadId: fixture.turn.threadId,
          turnId: fixture.turn.id,
          workerRequest: fixture.workerRequest,
          workspaceId,
        },
        new FileStorageAdmission(fixture.coreDb.dataRoot, () => 0n)
      ).then(
        () => 'prepared',
        (error: unknown) => error
      );
      expect(revoked).toBe(true);
      expect(preparation).toHaveBeenCalledOnce();
      expect(
        operationAuthorizer.currentWorkspaceAuthority(
          fixture.coreDb,
          workspaceId,
          { kind: 'user', id: LOCAL_USER_ID },
          'thread.read',
          true
        )
      ).not.toBeNull();
      expect(isThreadVisible(fixture.store, thread, LOCAL_USER_ID)).toBe(true);
      expect(
        isThreadVisible(fixture.store, thread, LOCAL_USER_ID, false, 'thread.read', worker)
      ).toBe(true);
      expect(() => operationAuthorizer.readCurrentWorkspacePolicy(policyInput)).toThrow(
        'Workspace Policy author no longer has current authority.'
      );
      expect(result).toMatchObject({ code: 'source_unavailable', status: 503 });
    } finally {
      preparation.mockRestore();
      workspaceDb.sqlite.close();
      fixture.coreDb.sqlite.close();
    }
  }, 60_000);

  it.each([
    {
      name: 'allowed verified candidate fits',
      sensitivity: 'internal',
      denied: false,
      excluded: false,
      budget: 12_000,
      reason: null,
    },
    {
      name: 'worker policy precedes budget',
      sensitivity: 'internal',
      denied: true,
      excluded: false,
      budget: 4_500,
      reason: 'policy_excluded',
    },
    {
      name: 'verified candidate exceeds remaining budget',
      sensitivity: 'internal',
      denied: false,
      excluded: false,
      budget: 4_500,
      reason: 'budget_exceeded',
    },
    {
      name: 'restricted sensitivity precedes policy and budget',
      sensitivity: 'restricted',
      denied: true,
      excluded: false,
      budget: 4_500,
      reason: 'sensitive_content',
    },
    {
      name: 'explicit exclusion precedes restricted sensitivity',
      sensitivity: 'restricted',
      denied: true,
      excluded: true,
      budget: 4_500,
      reason: 'explicit_scope_excluded',
    },
    {
      name: 'malformed current policy is unavailable',
      sensitivity: 'internal',
      denied: false,
      excluded: false,
      budget: 12_000,
      reason: 'source_unavailable',
    },
  ] as const)(
    'Material predicate order: $name',
    async ({ name, sensitivity, denied, excluded, budget, reason }) => {
      const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
      const originatingThreadId = 'th_00000000-0000-7000-8000-000000000001';
      const fixture = await createWorkerContextExecutorFixture(`material-predicate-${name}`, {
        materialContent: 'MATERIAL_PREDICATE_PRIVATE '.repeat(300),
        materialSensitivity: sensitivity,
        maxContextTokens: budget,
        skipInitialKnowledgeSelection: true,
        originatingThreadId,
        turnId: expectedTaskModeTurnId(
          'conversation.submit.task',
          LOCAL_USER_ID,
          workspaceId,
          originatingThreadId,
          '00000000-0000-4000-8000-000000000270'
        ),
      });
      const workspaceDb = openTestWorkspaceDb(fixture.coreDb);
      try {
        // The required request fits independently; only the verified Material loses the allowance.
        expect(() =>
          admitModelRequest({
            payload: { request: fixture.workerRequest, materials: [], sources: [], knowledge: [] },
            contextWindowTokens: budget,
            outputReserveTokens: undefined,
          })
        ).not.toThrow();
        if (excluded)
          excludeThreadMaterial(workspaceDb, {
            acceptedAt: '2026-07-18T00:00:03.000Z',
            expectedBindingState: 'bound',
            expectedInclusionState: 'included',
            expectedQueuedRevisionId: fixture.revision.revisionId,
            materialId: fixture.material.materialId,
            requestId: 'material-predicate-exclusion',
            threadId: fixture.turn.threadId,
          });
        if (denied) {
          writeManagedThreadPolicyFixture({
            dataRoot: fixture.coreDb.dataRoot,
            workspaceId,
            threadId: fixture.turn.threadId,
            userId: LOCAL_USER_ID,
            operations: ['thread.read'],
          });
          const thread = fixture.store.getThread(workspaceId, fixture.turn.threadId);
          expect(isThreadVisible(fixture.store, thread, LOCAL_USER_ID)).toBe(true);
          expect(
            isThreadVisible(fixture.store, thread, LOCAL_USER_ID, false, 'thread.read', {
              kind: 'agent',
              userId: LOCAL_USER_ID,
              agentId: fixture.turn.agentId!,
              processId: fixture.launchId,
            })
          ).toBe(false);
        }
        if (reason === 'source_unavailable') {
          const path = join(
            fixture.coreDb.dataRoot,
            'workspaces',
            workspaceId,
            'config',
            'workspace.jsonc'
          );
          const config = parseJsoncObject(readFileSync(path, 'utf8'));
          writeFileSync(
            path,
            JSON.stringify({
              ...config,
              workspace: {
                ...(config.workspace as Record<string, unknown>),
                policy: { mediation: { schemaVersion: 999, statements: [] } },
              },
            })
          );
        }
        const preparation = prepareWorkerTurnContextPackage(
          fixture.coreDb,
          workspaceDb,
          fixture.store,
          getWorkerCheckpoint(workspaceDb, workspaceId, fixture.turn.threadId, fixture.turn.id)!,
          {
            launchId: fixture.launchId,
            requestId: fixture.requestId,
            threadId: fixture.turn.threadId,
            turnId: fixture.turn.id,
            workerRequest: fixture.workerRequest,
            workspaceId,
          },
          new FileStorageAdmission(fixture.coreDb.dataRoot, () => 0n)
        );
        if (reason === 'source_unavailable') {
          await expect(preparation).rejects.toMatchObject({
            code: 'source_unavailable',
            status: 503,
          });
          return;
        }
        const prepared = await preparation;
        if (reason === null) {
          expect(prepared.materialExclusions).toEqual([]);
          expect(prepared.packageFiles.materialSelections).toEqual([
            expect.objectContaining({
              materialId: fixture.material.materialId,
              revisionId: fixture.revision.revisionId,
            }),
          ]);
        } else {
          // S39 Material predicates record exactly the first matching reason and deliver no excluded source.
          expect(prepared.materialExclusions).toEqual([
            {
              materialId: fixture.material.materialId,
              revisionId: fixture.revision.revisionId,
              sensitivity,
              reason,
            },
          ]);
          expect(prepared.packageFiles.materialSelections).toEqual([]);
          expect(
            prepared.packageFiles.sourceFileInputs?.some(
              (entry) => entry.source.kind === 'material'
            ) ?? false
          ).toBe(false);
          expect(
            prepared.packageFiles.files.some((file) =>
              Buffer.from(file.bytes).includes('MATERIAL_PREDICATE_PRIVATE')
            )
          ).toBe(false);
        }
      } finally {
        workspaceDb.sqlite.close();
        fixture.coreDb.sqlite.close();
      }
    },
    60_000
  );

  it('refuses a superseded Material selection before acceptance', async () => {
    const fixture = await createWorkerContextExecutorFixture('material-selection-superseded');
    const workspaceDb = openTestWorkspaceDb(fixture.coreDb);
    try {
      const prepared = await prepareWorkerTurnContextPackage(
        fixture.coreDb,
        workspaceDb,
        fixture.store,
        getWorkerCheckpoint(
          workspaceDb,
          workspaceIdForOwner(fixture.turn.owner),
          fixture.turn.threadId,
          fixture.turn.id
        )!,
        {
          launchId: fixture.launchId,
          requestId: fixture.requestId,
          threadId: fixture.turn.threadId,
          turnId: fixture.turn.id,
          workerRequest: fixture.workerRequest,
          workspaceId: workspaceIdForOwner(fixture.turn.owner),
        },
        new FileStorageAdmission(fixture.coreDb.dataRoot, () => 0n)
      );
      const original = prepared.packageFiles.sourceFileInputs?.find(
        (entry) => entry.source.kind === 'material'
      );
      expect(original).toBeDefined();
      if (!original) throw new Error('The prepared Material supplier is missing.');
      const content = 'A later queued revision.';
      saveWorkspaceMaterialRevision(workspaceDb, {
        acceptedAt: '2026-07-18T01:00:03.000Z',
        actor: { kind: 'user', id: LOCAL_USER_ID },
        content,
        contentDigest: turnRuntimeSha256(Buffer.from(content, 'utf8')),
        expectedRevisionId: fixture.revision.revisionId,
        materialId: fixture.material.materialId,
        requestId: 'request_supersede_prepared_material',
      });
      await expect(original.open(new AbortController().signal).next()).rejects.toThrow(
        'Current Material source is unavailable.'
      );
    } finally {
      workspaceDb.sqlite.close();
      fixture.coreDb.sqlite.close();
    }
  }, 60_000);

  // The runner includes durable Material admission and publication before exact-byte checks.
  it('delivers a bounded Material excerpt and the exact admitted original without bytes-per-token guessing', async () => {
    const fixture = await createWorkerContextExecutorFixture('binding-budget', {
      materialContent: 'B'.repeat(5_000),
      maxContextTokens: 8_000,
    });
    const {
      launchId,
      coreDb,
      material,
      requestId,
      revision,
      sandboxBindingRef,
      store,
      tracePath,
      turn,
      workerRequest,
    } = fixture;
    const backend = new FakeWorkerGovernanceBackend();
    const launchSpy = vi.spyOn(backend, 'submit');
    const originalChunks: Buffer[] = [];
    // Real imports open in prepareLaunch, after accepted delivery consumes the selection queue.
    const prepareSpy = vi.spyOn(backend, 'prepareLaunch').mockImplementation(async () => {
      const workspaceDb = openTestWorkspaceDb(coreDb);
      try {
        expect(selectQueuedThreadMaterialRevision(workspaceDb, turn.threadId)).toBeNull();
      } finally {
        workspaceDb.sqlite.close();
      }
      const original = backend.lastContext?.contextPackageSources?.find(
        (entry) =>
          entry.source.kind === 'material' &&
          entry.source.reference.objectId === material.materialId &&
          entry.source.revisionId === revision.revisionId
      );
      expect(original).toMatchObject({
        byteLength: 5_000,
        originalDigest: fixture.materialContentDigest,
      });
      if (!original) throw new Error('The exact live Material supplier is missing.');
      for await (const chunk of original.open(new AbortController().signal)) {
        expect(chunk.byteLength).toBeLessThanOrEqual(65_536);
        originalChunks.push(Buffer.from(chunk));
      }
    });
    const executor = await createAdmittedModeledWorkerExecutor(
      {
        fileAdmission: new FileStorageAdmission(coreDb.dataRoot, () => 0n),
        backend,
        coreDb,
        createLaunchId: () => launchId,
        environmentBackend: {
          kind: 'openshell',
        },
        now: () => new Date().toISOString(),
      },
      true,
      'owner'
    );

    try {
      await executor.startTurn(store, turn.id, workerRequest, {
        attemptId: testEntityId('attempt', `lease_${turn.id}`),
        launchId,
        agentSetup: createTestAgentSetup(),
        requestId,
        sandboxBindingRef,
        triggerActor: turn.triggerActor,
        workspaceRoots: [],
      });
      expect(launchSpy).toHaveBeenCalledTimes(1);
      expect(
        parseWorkerContextPackageTrace(
          JSON.parse(readFileSync(tracePath, 'utf8')),
          readFileSync(join(fixture.packageRoot, 'package.json'))
        )
      ).toMatchObject({
        materialExclusions: [],
        materialSelections: [
          {
            materialId: material.materialId,
            revisionId: revision.revisionId,
            contentDigest: fixture.materialContentDigest,
            projection: {
              kind: 'excerpt',
              byteLength: 2_048,
              representationByteLength: 5_000,
              representationDigest: fixture.materialContentDigest,
              truncated: true,
              availability: 'incomplete',
            },
          },
        ],
        sourceFiles: [
          {
            source: { kind: 'material', revisionId: revision.revisionId },
            byteLength: 5_000,
            originalDigest: fixture.materialContentDigest,
          },
        ],
      });
      const reopenedDb = openTestWorkspaceDb(coreDb);
      expect(selectQueuedThreadMaterialRevision(reopenedDb, turn.threadId)).toBeNull();
      const contextRoot = join(
        coreDb.dataRoot,
        'workspaces',
        workspaceIdForOwner(turn.owner),
        'threads',
        turn.threadId,
        'turns',
        turn.id,
        'context-package'
      );
      expect(
        readFileSync(
          join(
            contextRoot,
            'workspace',
            'materials',
            material.materialId,
            `${revision.revisionId}.md`
          ),
          'utf8'
        )
      ).toBe('B'.repeat(2_048));
      expect(prepareSpy).toHaveBeenCalledOnce();
      const originalBytes = Buffer.concat(originalChunks);
      expect(originalBytes.toString('utf8')).toBe('B'.repeat(5_000));
      expect(turnRuntimeSha256(originalBytes)).toBe(fixture.materialContentDigest);
      expect(existsSync(join(contextRoot, 'originals'))).toBe(false);
      reopenedDb.sqlite.close();
    } finally {
      prepareSpy.mockRestore();
      launchSpy.mockRestore();
      coreDb.sqlite.close();
    }
  }, 60_000);

  it('prepares multiple selected Knowledge pages without synchronous ordinary Notebook body reads', async () => {
    const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
    const pages = Array.from({ length: 2 }, (_, index) =>
      knowledgePageFixture(
        {
          id: `prepared-worker-${index}`,
          title: `Prepare worker context ${index}`,
          content: `Prepare worker context guidance ${index}.`,
          createdAt: '2026-07-18T00:00:00.000Z',
          updatedAt: '2026-07-18T00:00:00.000Z',
        },
        { kind: 'workspace', workspaceId }
      )
    );
    const fixture = await createWorkerContextExecutorFixture('prepared-knowledge-pages', {
      knowledge: pages,
      skipInitialKnowledgeSelection: true,
    });
    const workspaceDb = openTestWorkspaceDb(fixture.coreDb);
    try {
      const notebookRevision = fixture.notebook.publishedRevision();
      const knowledgeBaseId = readDefaultKnowledgeBaseId({
        dataRoot: fixture.coreDb.dataRoot,
        scope: { kind: 'workspace', workspaceId },
      });
      const retrieval = await retrieveWorkspaceKnowledge({
        access: {
          actor: fixture.turn.triggerActor,
          coreDb: fixture.coreDb,
          outputThreadId: fixture.turn.threadId,
          outputTurnId: fixture.turn.id,
          store: fixture.store,
        },
        caller: 'task-mode',
        dataRoot: fixture.coreDb.dataRoot,
        limit: 2,
        pinnedReferences: [],
        query: 'Prepare worker context',
        traceId: fixture.retrievalTraceRef.objectId,
        workspaceId,
      });
      expect(retrieval.retrievalTraceRef).toEqual(fixture.retrievalTraceRef);
      expect(retrieval.notebookRevision).toBe(notebookRevision);
      expect(retrieval.selected).toHaveLength(2);
      expect(retrieval.selected.map((entry) => entry.reference.objectId)).toEqual(
        pages.map((page) => page.id)
      );
      for (const [index, page] of pages.entries()) {
        expect(retrieval.selected[index]).toMatchObject({
          reference: {
            objectId: page.id,
            scopeId: `page/workspace/${workspaceId}/${knowledgeBaseId}`,
          },
          revision: notebookRevision,
          contentDigest: turnRuntimeSha256(Buffer.from(page.content)),
          sourceReferences: [],
        });
      }
      const checkpoint = getWorkerCheckpoint(
        workspaceDb,
        workspaceId,
        fixture.turn.threadId,
        fixture.turn.id
      )!;
      await upsertWorkerCheckpoint(workspaceDb, {
        diagnosticsSummary: createWorkerCheckpointContextDiagnostics({
          contextDigest: commandInputHash(fixture.workerRequest),
          contextRefs: [{ kind: 'item', id: fixture.contextItemId }],
          knowledgeSelectionInput: { retrievalTraceRef: fixture.retrievalTraceRef },
          repositoryResourceId: 'repo_default',
        }),
        goalId: null,
        iteration: checkpoint.iteration,
        requestId: checkpoint.requestId,
        requestInputHash: checkpoint.requestInputHash,
        stage: 'preparing',
        taskId: null,
        threadId: fixture.turn.threadId,
        turnId: fixture.turn.id,
        workspaceId,
      });
      // Observe only preparation; setup and retrieval use their own real Notebook readers.
      const reads = vi.spyOn(KnowledgeNotebook.prototype, 'readRevision');
      let prepared: Awaited<ReturnType<typeof prepareWorkerTurnContextPackage>>;
      let bodyReads: unknown[];
      let navigationReads: number;
      try {
        prepared = await prepareWorkerTurnContextPackage(
          fixture.coreDb,
          workspaceDb,
          fixture.store,
          getWorkerCheckpoint(workspaceDb, workspaceId, fixture.turn.threadId, fixture.turn.id)!,
          {
            launchId: fixture.launchId,
            requestId: fixture.requestId,
            threadId: fixture.turn.threadId,
            turnId: fixture.turn.id,
            workerRequest: fixture.workerRequest,
            workspaceId,
          },
          new FileStorageAdmission(fixture.coreDb.dataRoot, () => 0n)
        );
        // S39 navigation reads index.md separately; this seam owns ordinary Page bodies.
        bodyReads = reads.mock.calls.filter(
          ([, paths]) =>
            paths === undefined || paths.some((path) => !['index.md', 'log.md'].includes(path))
        );
        navigationReads = reads.mock.calls.length - bodyReads.length;
      } finally {
        reads.mockRestore();
      }
      // S39 Knowledge Handling binds every selected identity, ordered delivery and exact bytes.
      expect(prepared.knowledgeSelectionInput).toEqual({
        retrievalTraceRef: fixture.retrievalTraceRef,
      });
      expect(prepared.knowledgeExclusions).toEqual([]);
      expect(prepared.packageFiles.knowledgeSelections).toHaveLength(2);
      const delivered = prepared.packageFiles.files.filter((file) =>
        file.path.startsWith('knowledge/pages/')
      );
      expect(delivered.map((file) => file.path)).toEqual(
        pages.map((page) => `knowledge/pages/${page.id}.md`)
      );
      for (const [index, page] of pages.entries()) {
        const bytes = Buffer.from(page.content);
        const digest = turnRuntimeSha256(bytes);
        expect(prepared.packageFiles.knowledgeSelections[index]).toEqual({
          knowledgeBaseId,
          knowledgePageId: page.id,
          notebookRevision,
          contentDigest: digest,
          packagePath: `knowledge/pages/${page.id}.md`,
          sourceRefs: [],
          projection: {
            kind: 'body',
            sourceRevision: notebookRevision,
            representationId: 'original-utf8',
            representationDigest: digest,
            representationByteLength: bytes.byteLength,
            deliveredDigest: digest,
            ranges: [{ start: 0, end: bytes.byteLength }],
            byteLength: bytes.byteLength,
            truncated: false,
            availability: 'available',
          },
        });
        expect(Buffer.from(delivered[index]!.bytes)).toEqual(bytes);
        expect(readFileSync(join(fixture.packageRoot, `knowledge/pages/${page.id}.md`))).toEqual(
          bytes
        );
      }
      expect(
        bodyReads,
        `Reserved navigation reads during preparation: ${navigationReads}`
      ).toHaveLength(0);
    } finally {
      workspaceDb.sqlite.close();
      fixture.coreDb.sqlite.close();
    }
  }, 60_000);

  it('refuses selected Knowledge restricted during real Material source preparation', async () => {
    const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
    const page = knowledgePageFixture(
      {
        id: 'prepared-worker-authority',
        title: 'Prepare worker context',
        content: 'Prepare worker context with currently authorized Knowledge.',
        createdAt: '2026-07-18T00:00:00.000Z',
        updatedAt: '2026-07-18T00:00:00.000Z',
      },
      { kind: 'workspace', workspaceId }
    );
    const fixture = await createWorkerContextExecutorFixture('prepared-knowledge-restricted', {
      knowledge: [page],
    });
    const workspaceDb = openTestWorkspaceDb(fixture.coreDb);
    const notebook = fixture.notebook;
    const originalRevision = notebook.publishedRevision();
    const originalIndex = notebook.readRevision(originalRevision, ['index.md']).files['index.md'];
    const app = createApp({
      coreDb: fixture.coreDb,
      dataRoot: fixture.coreDb.dataRoot,
      mode: 'local',
      store: fixture.store,
    });
    const prepareMaterial = materialSourceReader.prepareMaterialSourceInput;
    let restricted = false;
    const preparation = vi
      .spyOn(materialSourceReader, 'prepareMaterialSourceInput')
      .mockImplementation(async (...args) => {
        const prepared = await prepareMaterial(...args);
        // S39 and Knowledge Core require current authority after this await, even for retained bytes.
        const response = await app.request(
          ...knowledgeOperationRequest(
            'knowledge.notebook.update',
            { workspaceId },
            {
              body: JSON.stringify({
                requestId: randomUUID(),
                baseRevision: originalRevision,
                changes: [
                  {
                    path: page.path,
                    content: page.content.replace(
                      'sensitivity: "normal"',
                      'sensitivity: "confidential"'
                    ),
                  },
                ],
                summary: 'Restrict selected Knowledge during Worker preparation.',
              }),
            }
          )
        );
        expect(response.status, await response.clone().text()).toBe(200);
        restricted = true;
        return prepared;
      });
    try {
      const result = await prepareWorkerTurnContextPackage(
        fixture.coreDb,
        workspaceDb,
        fixture.store,
        getWorkerCheckpoint(workspaceDb, workspaceId, fixture.turn.threadId, fixture.turn.id)!,
        {
          launchId: fixture.launchId,
          requestId: fixture.requestId,
          threadId: fixture.turn.threadId,
          turnId: fixture.turn.id,
          workerRequest: fixture.workerRequest,
          workspaceId,
        },
        new FileStorageAdmission(fixture.coreDb.dataRoot, () => 0n)
      ).then(
        () => 'prepared',
        (error: unknown) => error
      );
      expect(preparation).toHaveBeenCalledOnce();
      expect(restricted, String((result as Error).cause ?? result)).toBe(true);
      expect(result).toMatchObject({
        code: 'workspace_access_denied',
        status: 403,
        message: 'Knowledge trace or source is unavailable.',
      });
      const currentRevision = fixture.notebook.publishedRevision();
      expect(currentRevision).not.toBe(originalRevision);
      expect(notebook.readRevision(currentRevision, [page.path]).files[page.path]).toContain(
        'sensitivity: "confidential"'
      );
      expect(notebook.readRevision(originalRevision, [page.path]).files[page.path]).toBe(
        page.content
      );
      expect(notebook.readRevision(currentRevision, ['index.md']).files['index.md']).toBe(
        originalIndex
      );
      expect(existsSync(join(fixture.packageRoot, 'package.json'))).toBe(false);
      expect(existsSync(fixture.tracePath)).toBe(false);
    } finally {
      preparation.mockRestore();
      workspaceDb.sqlite.close();
      fixture.coreDb.sqlite.close();
    }
  }, 60_000);

  it('prepares selected historical Knowledge bytes after a readable current publication', async () => {
    const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
    const page = knowledgePageFixture(
      {
        id: 'historical-worker-guidance',
        title: 'Prepare worker context',
        content: 'Prepare worker context with original historical guidance.',
        createdAt: '2026-07-18T00:00:00.000Z',
        updatedAt: '2026-07-18T00:00:00.000Z',
      },
      { kind: 'workspace', workspaceId }
    );
    const fixture = await createWorkerContextExecutorFixture('prepared-historical-knowledge', {
      knowledge: [page],
    });
    const workspaceDb = openTestWorkspaceDb(fixture.coreDb);
    try {
      const originalRevision = fixture.notebook.publishedRevision();
      const currentContent = page.content.replace(
        'original historical guidance',
        'new current guidance'
      );
      const app = createApp({
        coreDb: fixture.coreDb,
        dataRoot: fixture.coreDb.dataRoot,
        mode: 'local',
        store: fixture.store,
      });
      const response = await app.request(
        ...knowledgeOperationRequest(
          'knowledge.notebook.update',
          { workspaceId },
          {
            body: JSON.stringify({
              requestId: randomUUID(),
              baseRevision: originalRevision,
              changes: [{ path: page.path, content: currentContent }],
              summary: 'Publish new readable guidance after Task selection.',
            }),
          }
        )
      );
      expect(response.status, await response.clone().text()).toBe(200);
      const currentRevision = fixture.notebook.publishedRevision();
      expect(currentRevision).not.toBe(originalRevision);
      expect(fixture.notebook.readRevision(currentRevision, [page.path]).files[page.path]).toBe(
        currentContent
      );
      const prepared = await prepareWorkerTurnContextPackage(
        fixture.coreDb,
        workspaceDb,
        fixture.store,
        getWorkerCheckpoint(workspaceDb, workspaceId, fixture.turn.threadId, fixture.turn.id)!,
        {
          launchId: fixture.launchId,
          requestId: fixture.requestId,
          threadId: fixture.turn.threadId,
          turnId: fixture.turn.id,
          workerRequest: fixture.workerRequest,
          workspaceId,
        },
        new FileStorageAdmission(fixture.coreDb.dataRoot, () => 0n)
      );
      // S39 delivers the trace-selected revision; a later readable head cannot replace its bytes.
      expect(prepared.knowledgeSelectionInput).toEqual({
        retrievalTraceRef: fixture.retrievalTraceRef,
      });
      expect(prepared.knowledgeExclusions).toEqual([]);
      expect(prepared.packageFiles.knowledgeSelections).toEqual([
        expect.objectContaining({
          knowledgePageId: page.id,
          notebookRevision: originalRevision,
          contentDigest: page.contentDigest,
          projection: expect.objectContaining({
            deliveredDigest: page.contentDigest,
            kind: 'body',
            truncated: false,
          }),
        }),
      ]);
      expect(readFileSync(join(fixture.packageRoot, `knowledge/pages/${page.id}.md`), 'utf8')).toBe(
        page.content
      );
    } finally {
      workspaceDb.sqlite.close();
      fixture.coreDb.sqlite.close();
    }
  }, 60_000);

  it('retains the selected notebook revision when the real package producer excludes Knowledge', async () => {
    const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
    const page = knowledgePageFixture(
      {
        id: 'package-budget-guidance',
        title: 'Prepare worker context',
        content: 'Prepare worker context guidance. '.repeat(200),
        createdAt: '2026-07-18T00:00:00.000Z',
        updatedAt: '2026-07-18T00:00:00.000Z',
      },
      { kind: 'workspace', workspaceId }
    );
    const fixture = await createWorkerContextExecutorFixture('knowledge-exclusion-revision', {
      knowledge: [page],
      maxContextTokens: 4_500,
    });
    const workspaceDb = openTestWorkspaceDb(fixture.coreDb);
    try {
      const notebook = fixture.notebook;
      const notebookRevision = notebook.publishedRevision();
      const prepared = await prepareWorkerTurnContextPackage(
        fixture.coreDb,
        workspaceDb,
        fixture.store,
        getWorkerCheckpoint(workspaceDb, workspaceId, fixture.turn.threadId, fixture.turn.id)!,
        {
          launchId: fixture.launchId,
          requestId: fixture.requestId,
          threadId: fixture.turn.threadId,
          turnId: fixture.turn.id,
          workerRequest: fixture.workerRequest,
          workspaceId,
        },
        new FileStorageAdmission(fixture.coreDb.dataRoot, () => 0n)
      );
      expect(prepared.packageFiles.knowledgeSelections).toEqual([]);
      // S39 records the exact selected page commit, even when no page bytes are delivered.
      expect(prepared.knowledgeExclusions).toEqual([
        {
          knowledgeBaseId: readDefaultKnowledgeBaseId({
            dataRoot: fixture.coreDb.dataRoot,
            scope: { kind: 'workspace', workspaceId },
          }),
          knowledgePageId: page.id,
          notebookRevision,
          contentDigest: page.contentDigest,
          reason: 'budget_exceeded',
        },
      ]);
    } finally {
      workspaceDb.sqlite.close();
      fixture.coreDb.sqlite.close();
    }
  }, 60_000);

  it('persists the exact pre-Turn Thread retrieval reference through the S39 bridge', async () => {
    const fixture = await createWorkerContextExecutorFixture('thread-retrieval-trace', {
      retrievalTraceOwner: 'thread-before-turn',
    });
    const backend = new FakeWorkerGovernanceBackend();
    const executor = await createAdmittedModeledWorkerExecutor(
      {
        fileAdmission: new FileStorageAdmission(fixture.coreDb.dataRoot, () => 0n),
        backend,
        coreDb: fixture.coreDb,
        createLaunchId: () => fixture.launchId,
        environmentBackend: { kind: 'openshell' },
        now: () => new Date().toISOString(),
      },
      true,
      'owner'
    );

    try {
      await executor.startTurn(fixture.store, fixture.turn.id, fixture.workerRequest, {
        attemptId: testEntityId('attempt', `lease_${fixture.turn.id}`),
        launchId: fixture.launchId,
        agentSetup: createTestAgentSetup(),
        requestId: fixture.requestId,
        sandboxBindingRef: fixture.sandboxBindingRef,
        triggerActor: fixture.turn.triggerActor,
        workspaceRoots: [],
      });

      const contextTrace = JSON.parse(readFileSync(fixture.tracePath, 'utf8'));
      expect(contextTrace.knowledgeSelectionInput).toEqual({
        retrievalTraceRef: fixture.retrievalTraceRef,
      });
      expect(
        existsSync(
          join(
            fixture.coreDb.dataRoot,
            'workspaces',
            workspaceIdForOwner(fixture.turn.owner),
            'threads',
            fixture.turn.threadId,
            'retrieval-traces',
            `${fixture.retrievalTraceRef.objectId}.json`
          )
        )
      ).toBe(true);
      expect(
        existsSync(
          join(
            fixture.coreDb.dataRoot,
            'workspaces',
            workspaceIdForOwner(fixture.turn.owner),
            'threads',
            fixture.turn.threadId,
            'turns',
            fixture.turn.id,
            'retrieval-traces',
            `${fixture.retrievalTraceRef.objectId}.json`
          )
        )
      ).toBe(false);
    } finally {
      fixture.coreDb.sqlite.close();
    }
  });

  describe('direct-Task Knowledge delivery and completed-work lineage', {
    concurrent: false,
  }, () => {
    // The original observations share one completed Task; the schema companion owns a fresh fixture.
    type CompletedKnowledgeTask = {
      fixture: Awaited<ReturnType<typeof createWorkerContextExecutorFixture>>;
      app: ReturnType<typeof createApp>;
      launchSpy: MockInstance<WorkerGovernanceBackend['submit']>;
      native: Awaited<ReturnType<typeof createNativeTaskAdmissionFixture>>;
      selectedArtifact: ReturnType<FsStore['createArtifact']>;
      selectedArtifactBytes: string;
      journalRef: ExecutionJournalRef | null;
    };
    let completed: CompletedKnowledgeTask;
    /** Produces one real completed Task and its governed Knowledge through the existing owners. */
    async function prepareCompletedKnowledgeTask(
      retainForCleanup: (value: CompletedKnowledgeTask) => void
    ): Promise<CompletedKnowledgeTask> {
      const selectedArtifactId = allocateEntityId('ar');
      const selectedArtifactBytes = 'Exact selected Artifact history. '.repeat(300);
      let selectedArtifact!: ReturnType<FsStore['createArtifact']>;
      const fixture = await createWorkerContextExecutorFixture('task-knowledge', {
        maxContextTokens: 240_000,
        queuedTurn: true,
        skipInitialKnowledgeSelection: true,
        useConfiguredRuntimeTarget: true,
        selectedArtifact: { id: selectedArtifactId, artifactVersion: 1 },
        prepareThread: async (store) => {
          const recordedAt = new Date().toISOString();
          selectedArtifact = withCanonicalFileWriteAdmission(
            new FileStorageAdmission(store.getDataRoot()!, () => 0n),
            () =>
              store.createArtifact({
                id: selectedArtifactId,
                workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
                threadId: null,
                turnId: null,
                kind: 'file',
                title: 'Schema application selected history',
                status: 'ready',
                summary: null,
                version: 1,
                content: { format: 'text', body: selectedArtifactBytes },
                contentDigest: turnRuntimeSha256(Buffer.from(selectedArtifactBytes, 'utf8')),
                lastMutationRequestId: 'schema598-selected-artifact',
                origin: {
                  kind: 'imported',
                  sourceKind: 'direct-import',
                  sourceId: 'schema598-selected-artifact',
                  sourceDigest: turnRuntimeSha256(Buffer.from(selectedArtifactBytes, 'utf8')),
                  actor: { kind: 'user', id: LOCAL_USER_ID },
                  requestId: 'schema598-selected-artifact',
                  recordedAt,
                },
                createdAt: recordedAt,
                updatedAt: recordedAt,
              })
          );
        },
      });
      const app = createApp({
        coreDb: fixture.coreDb,
        dataRoot: fixture.coreDb.dataRoot,
        mode: 'local',
        store: fixture.store,
      });
      const knowledge = {
        id: 'worker-guidance',
        title: 'Zygomorphic worker guidance',
        content: 'Zygomorphic worker guidance belongs in the existing Context Package.',
      };
      const oversizedKnowledge = {
        id: 'oversized-worker-guidance',
        title: 'Oversized zygomorphic worker guidance',
        content: `Zygomorphic worker guidance that exceeds the package budget.\n${'X'.repeat(55_000)}`,
      };
      // One native human publication preserves both pages' authority without repeating the Git/Audit setup.
      const authoredAt = new Date().toISOString();
      const seeded = await app.request(
        ...knowledgeOperationRequest(
          'knowledge.notebook.update',
          { workspaceId: workspaceIdForOwner(fixture.turn.owner) },
          {
            body: JSON.stringify({
              requestId: randomUUID(),
              baseRevision: fixture.notebook.publishedRevision(),
              changes: [knowledge, oversizedKnowledge].map((entry) => ({
                path: `${entry.id}.md`,
                content: serializeKnowledgePageFixture(
                  {
                    ...entry,
                    createdAt: authoredAt,
                    updatedAt: authoredAt,
                  },
                  { kind: 'workspace', workspaceId: workspaceIdForOwner(fixture.turn.owner) }
                ),
              })),
              summary: 'Seed human-authored Knowledge for direct Task delivery.',
            }),
          }
        )
      );
      expect(seeded.status, await seeded.clone().text()).toBe(200);
      const retrievalTraceId = 'krt_0190f4c8-0000-7000-8000-000000000398';
      const retrievalTraceRef = {
        scopeId: `retrieval-trace/turn/${workspaceIdForOwner(fixture.turn.owner)}/${fixture.turn.threadId}/${fixture.turn.id}`,
        objectId: retrievalTraceId,
      };
      const retrieval = await retrieveWorkspaceKnowledge({
        access: {
          actor: fixture.turn.triggerActor,
          coreDb: fixture.coreDb,
          outputThreadId: fixture.turn.threadId,
          outputTurnId: fixture.turn.id,
          store: fixture.store,
        },
        caller: 'task-mode',
        dataRoot: fixture.coreDb.dataRoot,
        limit: 5,
        pinnedReferences: [],
        query: 'Zygomorphic worker guidance',
        traceId: retrievalTraceId,
        workspaceId: workspaceIdForOwner(fixture.turn.owner),
      });
      const publishedNotebook = fixture.notebook.readRevision(fixture.notebook.publishedRevision());
      expect(publishedNotebook.metadata.producer).toEqual({ kind: 'user', id: LOCAL_USER_ID });
      const publishedPages = publishedNotebook.files;
      const knowledgePageBytes = publishedPages[`${knowledge.id}.md`]!;
      const knowledgePageDigest = turnRuntimeSha256(Buffer.from(knowledgePageBytes, 'utf8'));
      const oversizedKnowledgePageBytes = publishedPages[`${oversizedKnowledge.id}.md`]!;
      const oversizedKnowledgePageDigest = turnRuntimeSha256(
        Buffer.from(oversizedKnowledgePageBytes, 'utf8')
      );
      expect(retrieval.selected).toHaveLength(2);
      expect(retrieval.selected).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            contentDigest: knowledgePageDigest,
            reference: {
              objectId: knowledge.id,
              scopeId: `page/workspace/${workspaceIdForOwner(fixture.turn.owner)}/${readDefaultKnowledgeBaseId({ dataRoot: fixture.coreDb.dataRoot, scope: { kind: 'workspace', workspaceId: workspaceIdForOwner(fixture.turn.owner) } })}`,
            },
            sourceReferences: [],
          }),
          expect.objectContaining({
            contentDigest: oversizedKnowledgePageDigest,
            reference: {
              objectId: oversizedKnowledge.id,
              scopeId: `page/workspace/${workspaceIdForOwner(fixture.turn.owner)}/${readDefaultKnowledgeBaseId({ dataRoot: fixture.coreDb.dataRoot, scope: { kind: 'workspace', workspaceId: workspaceIdForOwner(fixture.turn.owner) } })}`,
            },
            sourceReferences: [],
          }),
        ])
      );

      const workspaceDb = openTestWorkspaceDb(fixture.coreDb);
      const checkpoint = getWorkerCheckpoint(
        workspaceDb,
        workspaceIdForOwner(fixture.turn.owner),
        fixture.turn.threadId,
        fixture.turn.id
      )!;
      await upsertWorkerCheckpoint(workspaceDb, {
        diagnosticsSummary: createWorkerCheckpointContextDiagnostics({
          contextDigest: commandInputHash(fixture.workerRequest),
          contextRefs: [],
          knowledgeSelectionInput: { retrievalTraceRef },
          repositoryResourceId: 'repo_default',
        }),
        goalId: null,
        iteration: checkpoint.iteration,
        requestId: checkpoint.requestId,
        requestInputHash: checkpoint.requestInputHash,
        stage: 'preparing',
        taskId: null,
        threadId: fixture.turn.threadId,
        turnId: fixture.turn.id,
        workspaceId: workspaceIdForOwner(fixture.turn.owner),
      });
      workspaceDb.sqlite.close();

      const setup = createTestAgentSetup({
        requiredCapabilities: ['trusted-worker-inference-relay'],
      });
      await admitTestNativeEnvironmentForRoot(fixture.coreDb, setup.manifest);
      const native = await createNativeTaskAdmissionFixture(fixture.coreDb, fixture.store, {
        readRuntimeConfig: () =>
          createInMemoryRuntimeConfigSnapshot({
            ...loadRuntimeConfig(fixture.coreDb.dataRoot),
            agentManifests: [setup.manifest],
            gatewayConfig: createTestGatewayConfig(),
            providerRegistry: new ProviderRegistry([
              {
                id: 'agent-openrouter',
                displayName: 'Fixture Provider',
                kind: 'local',
                models: ['openai/gpt-5.2'],
              },
            ]),
          }),
      });
      const backend = native.runtime.turnExecutor.executionBackend as WorkerGovernanceBackend;
      const launch = backend.submit.bind(backend);
      const launchSpy = vi.spyOn(backend, 'submit').mockImplementation(async (...args) => {
        if (args[0].turnId !== fixture.turn.id) return launch(...args);
        expect(
          parseWorkerContextPackageTrace(
            JSON.parse(readFileSync(fixture.tracePath, 'utf8')),
            readFileSync(join(fixture.packageRoot, 'package.json'))
          )
        ).toMatchObject({
          goalId: null,
          knowledgeExclusions: [],
          knowledgeSelectionInput: { retrievalTraceRef },
          knowledgeSelections: expect.arrayContaining([
            expect.objectContaining({
              contentDigest: knowledgePageDigest,
              knowledgePageId: knowledge.id,
              knowledgeBaseId: readDefaultKnowledgeBaseId({
                dataRoot: fixture.coreDb.dataRoot,
                scope: { kind: 'workspace', workspaceId: workspaceIdForOwner(fixture.turn.owner) },
              }),
              notebookRevision: fixture.notebook.publishedRevision(),
              packagePath: `knowledge/pages/${knowledge.id}.md`,
              sourceRefs: [],
              projection: expect.objectContaining({ kind: 'body', truncated: false }),
            }),
            expect.objectContaining({
              contentDigest: oversizedKnowledgePageDigest,
              knowledgePageId: oversizedKnowledge.id,
              knowledgeBaseId: readDefaultKnowledgeBaseId({
                dataRoot: fixture.coreDb.dataRoot,
                scope: { kind: 'workspace', workspaceId: workspaceIdForOwner(fixture.turn.owner) },
              }),
              notebookRevision: fixture.notebook.publishedRevision(),
              projection: expect.objectContaining({
                kind: 'excerpt',
                representationDigest: oversizedKnowledgePageDigest,
                sourceRevision: fixture.notebook.publishedRevision(),
                truncated: true,
                availability: 'incomplete',
              }),
            }),
          ]),
          taskId: null,
        });
        expect(
          readFileSync(
            join(fixture.packageRoot, 'knowledge', 'pages', `${knowledge.id}.md`),
            'utf8'
          )
        ).toBe(knowledgePageBytes);
        const excerpt = readFileSync(
          join(fixture.packageRoot, 'knowledge', 'pages', `${oversizedKnowledge.id}.md`),
          'utf8'
        );
        expect(Buffer.byteLength(excerpt)).toBeLessThanOrEqual(2048);
        expect(oversizedKnowledgePageBytes.startsWith(excerpt)).toBe(true);
        expect(excerpt).not.toBe(oversizedKnowledgePageBytes);
        expect(
          fixture.notebook.readRevision(fixture.notebook.publishedRevision()).files[
            `${oversizedKnowledge.id}.md`
          ]
        ).toBe(oversizedKnowledgePageBytes);
        return launch(...args);
      });
      const completed: CompletedKnowledgeTask = {
        fixture,
        app,
        launchSpy,
        native,
        selectedArtifact,
        selectedArtifactBytes,
        journalRef: null,
      };
      // Preserve the existing cleanup owner if launch or later proof fails.
      retainForCleanup(completed);
      // Observe the real producer's admission; do not manufacture a journal identity.
      const turnUpdates = vi.spyOn(fixture.store, 'updateTurn');
      const execution = native.executor.startTurn(
        fixture.store,
        fixture.turn.id,
        fixture.workerRequest,
        {
          attemptId: testEntityId('attempt', `lease_${fixture.turn.id}`),
          launchId: fixture.launchId,
          agentSetup: setup,
          requestId: fixture.requestId,
          sandboxBindingRef: fixture.sandboxBindingRef,
          triggerActor: fixture.turn.triggerActor,
          workspaceRoots: [],
        }
      );
      const worker = native.executionFor(fixture.turn.id);
      try {
        await Promise.race([worker.launched.promise, execution]);
      } finally {
        worker.completion.resolve();
        await execution;
      }
      const admissions = turnUpdates.mock.calls.flatMap(([id, , options]) =>
        id === fixture.turn.id ? [...(options?.journalIntents ?? [])] : []
      );
      expect(admissions.length).toBeGreaterThan(0);
      completed.journalRef = admissions[0]!.execution.ref;
      expect(
        admissions.every(
          (row) => row.execution.ref.executionId === completed.journalRef!.executionId
        )
      ).toBe(true);
      turnUpdates.mockRestore();
      return completed;
    }
    beforeAll(async () => {
      await prepareCompletedKnowledgeTask((value) => {
        completed = value;
      });
    }, 60_000);
    afterAll(async () => {
      if (completed) {
        completed.launchSpy.mockRestore();
        await completed.native.restore();
        completed.fixture.coreDb.sqlite.close();
      }
    });

    /** Proves the original exact lineage through public draft, human decision and retrieval. */
    async function proveCompletedWorkLineage(completed: CompletedKnowledgeTask) {
      const { fixture, app } = completed;
      // Between cases the fixture Store shuts down its Worker; reopen the retained Native reader.
      await openAdmittedTestNanoHost(fixture.coreDb);

      const completedTurn = fixture.store.getTurn(
        workspaceIdForOwner(fixture.turn.owner),
        fixture.turn.threadId,
        fixture.turn.id
      );
      const completedAssistantItems = fixture.store
        .listThreadItems(workspaceIdForOwner(fixture.turn.owner), fixture.turn.threadId)
        .filter(
          (item) =>
            item.turnId === fixture.turn.id &&
            item.type === 'assistant-message' &&
            item.status === 'completed'
        );
      const finalAssistantItem = completedAssistantItems.at(-1)!;
      const earlierAssistantItem = completedAssistantItems[0]!;
      const contextTrace = JSON.parse(readFileSync(fixture.tracePath, 'utf8')) as {
        contextPackageDigest: string;
        goalId: string | null;
        knowledgeSelectionInput: unknown | null;
        taskId: string | null;
      };
      expect(completedTurn.status).toBe('completed');
      expect(contextTrace).toMatchObject({
        goalId: null,
        knowledgeSelectionInput: expect.any(Object),
        taskId: null,
      });
      expect(finalAssistantItem.id).not.toBe(earlierAssistantItem.id);

      const sourceReferences = [
        `context-package:${fixture.turn.id}@${contextTrace.contextPackageDigest}`,
        `item:${finalAssistantItem.id}`,
        `turn:${fixture.turn.id}`,
      ];
      const candidatePageBytes = [
        '---',
        'type: "KnowledgePage"',
        'title: "Direct Task lesson"',
        'schema_version: "openkit-scope-knowledge-schema-v1"',
        'openkit_status: "active"',
        'status: "stable"',
        `scope: ${JSON.stringify({ kind: 'workspace', workspaceId: workspaceIdForOwner(fixture.turn.owner) })}`,
        'required_features: [openkit.knowledge-owner-scope.v1, openkit.knowledge-git-notebook.v1]',
        'openkit_entry_id: "direct-task-lesson"',
        `source_refs: ${JSON.stringify(sourceReferences)}`,
        'review_state: "accepted"',
        'sensitivity: "normal"',
        'freshness: "current"',
        'created_at: "2026-07-19T00:00:00.000Z"',
        'updated_at: "2026-07-19T00:00:00.000Z"',
        '---',
        'The retained direct Task supports this reusable lesson.',
        '',
      ].join('\n');
      const draftRequest = {
        requestId: '00000000-0000-4000-8000-000000000639',
        baseRevision: fixture.notebook.publishedRevision(),
        knowledgePageId: 'direct-task-lesson',
        canonicalPageBytes: candidatePageBytes,
        contentDigest: turnRuntimeSha256(Buffer.from(candidatePageBytes, 'utf8')),
        sourceReferences,
        rationale: 'Retain one source-traceable lesson from the completed direct Task.',
        confidence: 0.8,
      };
      const draftResponse = await app.request(
        ...knowledgeOperationRequest(
          'knowledge.proposal.draft',
          { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(draftRequest),
          }
        )
      );
      expect(draftResponse.status, await draftResponse.clone().text()).toBe(200);
      const drafted = KnowledgeManagerDraftProposalResponseSchema.parse(await draftResponse.json());
      expect(drafted.validation).toEqual({
        conformance: 'scope-schema-valid',
        generatedFromCompletedWorkHistory: true,
      });

      const invalidSourceReferences = sourceReferences.map((reference) =>
        reference === `item:${finalAssistantItem.id}`
          ? `item:${earlierAssistantItem.id}`
          : reference
      );
      const invalidCandidatePageBytes = candidatePageBytes.replace(
        JSON.stringify(sourceReferences),
        JSON.stringify(invalidSourceReferences)
      );
      const invalidDraftResponse = await app.request(
        ...knowledgeOperationRequest(
          'knowledge.proposal.draft',
          { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              requestId: '00000000-0000-4000-8000-000000000640',
              baseRevision: draftRequest.baseRevision,
              knowledgePageId: 'direct-task-lesson',
              canonicalPageBytes: invalidCandidatePageBytes,
              contentDigest: turnRuntimeSha256(Buffer.from(invalidCandidatePageBytes, 'utf8')),
              sourceReferences: invalidSourceReferences,
              rationale: 'An earlier completed Item must not masquerade as final worker output.',
              confidence: 0.8,
            }),
          }
        )
      );
      expect(invalidDraftResponse.status).toBe(400);
      await expect(invalidDraftResponse.json()).resolves.toMatchObject({ code: 'invalid_request' });
      expect(
        fixture.store.listKnowledgeProposals('ws_00000000-0000-7000-8000-000000000001')
      ).toHaveLength(1);

      const decisionRequestId = '00000000-0000-4000-8000-000000000641';
      const decisionInput = {
        requestId: decisionRequestId,
        decision: 'accepted',
        baseRevision: drafted.proposal.baseRevision,
        candidateRevision: drafted.proposal.candidateRevision,
        proposalDigest: fixture.store.knowledgeProposalDigest(
          workspaceIdForOwner(fixture.turn.owner),
          drafted.proposal.id
        ),
      };
      const acceptedDecision = await app.request(
        ...knowledgeOperationRequest(
          'knowledge.proposal.decide',
          {
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
            proposalId: drafted.proposal.id,
          },
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(decisionInput),
          }
        )
      );
      expect(acceptedDecision.status, await acceptedDecision.clone().text()).toBe(200);
      const retrievalResponse = await app.request(
        ...knowledgeOperationRequest(
          'knowledge.retrieval',
          { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              query: 'Direct Task lesson',
              limit: 5,
              pinnedReferences: [],
            }),
          }
        )
      );
      expect(retrievalResponse.status, await retrievalResponse.clone().text()).toBe(200);
      const acceptedRetrieval = (await retrievalResponse.json()) as {
        selected: Array<{
          reference: { scopeId: string; objectId: string };
          sourceReferences: string[];
        }>;
      };
      expect(acceptedRetrieval.selected).toEqual([
        expect.objectContaining({
          reference: {
            scopeId: `page/workspace/${workspaceIdForOwner(fixture.turn.owner)}/${readDefaultKnowledgeBaseId({ dataRoot: fixture.coreDb.dataRoot, scope: { kind: 'workspace', workspaceId: workspaceIdForOwner(fixture.turn.owner) } })}`,
            objectId: 'direct-task-lesson',
          },
          sourceReferences,
        }),
      ]);
      return {
        candidatePageBytes,
        sourceReferences,
        draftRequest,
        drafted,
        decisionRequestId,
        decisionInput,
      };
    }

    /** Proves #598 history preservation at the real schema/S39 seam while a public Task is live. */
    async function* assertLiveSchemaHistory(
      completed: CompletedKnowledgeTask,
      sourceReferences: string[],
      candidatePageBytes: string
    ) {
      const { fixture, native, selectedArtifact, selectedArtifactBytes, journalRef } = completed;
      const workspaceId = workspaceIdForOwner(fixture.turn.owner);
      const workspaceRoot = join(fixture.coreDb.dataRoot, 'workspaces', workspaceId);
      const db = openTestWorkspaceDb(fixture.coreDb);
      const backend = native.runtime.turnExecutor.executionBackend as WorkerGovernanceBackend;
      const submitCount = completed.launchSpy.mock.calls.length;
      const reached = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const collect = backend.collectTranscript.bind(backend);
      // External collection pauses after real submit acknowledgement and all S39 handoff writes.
      const collection = vi
        .spyOn(backend, 'collectTranscript')
        .mockImplementation(async (...args) => {
          reached.resolve();
          await release.promise;
          return collect(...args);
        });
      const turnUpdates = vi.spyOn(fixture.store, 'updateTurn');
      const setup = createTestAgentSetup({
        requiredCapabilities: ['trusted-worker-inference-relay'],
      });
      const executor = native.executor;
      const app = createAppWithWorkspaceAuthority({
        coreDb: fixture.coreDb,
        dataRoot: fixture.coreDb.dataRoot,
        store: fixture.store,
        turnExecutor: executor,
        agentManifests: [setup.manifest],
        openKitConfig: { defaults: { defaultAgentId: setup.manifest.id } },
      });
      const thread = await fixture.store.createThread(workspaceId, 'Live schema history companion');
      let liveTurnId: string | undefined;
      const freeze = vi.spyOn(getControlStoreWorkerClient(), 'tryFreezeWorkspace');
      try {
        const accepted = await app.request(
          ...operationRequest(
            'task.start',
            {
              workspaceId,
              threadId: thread.id,
            },
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                requestId: randomUUID(),
                input: 'Zygomorphic worker guidance',
              }),
            }
          )
        );
        expect(accepted.status, await accepted.clone().text()).toBe(202);
        const acceptedBody = (await accepted.json()) as { turn: { id: string } };
        liveTurnId = acceptedBody.turn.id;
        const worker = native.executionFor(liveTurnId);
        await worker.launched.promise;
        worker.completion.resolve();
        await Promise.race([
          reached.promise,
          worker.execution,
          delay(10_000).then(() => {
            throw new Error('Live Task did not reach external collection after S39 delivery.');
          }),
        ]);
        expect(completed.launchSpy.mock.calls.length - submitCount).toBe(1);
        const liveTurn = fixture.store.getTurnById(liveTurnId);
        expect(['pending', 'running', 'cancel-requested']).toContain(liveTurn.status);
        const liveAdmissions = turnUpdates.mock.calls.flatMap(([id, , options]) =>
          id === liveTurnId ? [...(options?.journalIntents ?? [])] : []
        );
        expect(liveAdmissions.length).toBeGreaterThan(0);
        const liveJournalRef = liveAdmissions[0]!.execution.ref;
        expect(journalRef).not.toBeNull();

        /** Reads exact produced authority and all delivered bytes; no lookup fallback supplies proof. */
        const history = async (turnId: string, ref: ExecutionJournalRef) => {
          const turn = fixture.store.getTurnById(turnId);
          const root = join(workspaceRoot, 'threads', turn.threadId, 'turns', turn.id);
          const traceBytes = readFileSync(join(root, 'context-package.json'));
          const packageBytes = readFileSync(join(root, 'context-package', 'package.json'));
          const trace = parseWorkerContextPackageTrace(
            JSON.parse(traceBytes.toString('utf8')),
            packageBytes
          );
          const digest = await readStrictWorkerContextPackageDigest({
            coreDb: fixture.coreDb,
            store: fixture.store,
            workspaceDb: db,
            threadId: turn.threadId,
            turnId,
          });
          expect(digest).toBe(trace.contextPackageDigest);
          expect(trace.launchId).toBe(fixture.store.getTurnLineage(turn)?.launchId);
          const run = originalRun(fixture.coreDb, turn);
          expect(run?.launch).toMatchObject({
            launchId: trace.launchId,
            packageSnapshotId: trace.packageSnapshotId,
          });
          const aep = requireAgentEnvironmentPackageSnapshot(
            db,
            workspaceId,
            trace.packageSnapshotId
          );
          expect(aep.snapshot.scope).toMatchObject({
            workspaceId,
            threadId: turn.threadId,
            turnId,
            launchId: trace.launchId,
          });
          const leases = attempts.listSchedulerExecutionAttemptsForTurn(fixture.coreDb, {
            workspaceId,
            threadId: turn.threadId,
            turnId,
          });
          expect(leases).toHaveLength(1);
          expect(leases[0]).toMatchObject({
            launchId: trace.launchId,
            inputRef: trace.packageSnapshotId,
          });
          const backendSession = await readAdmittedBackendSession(
            fixture.coreDb,
            leases[0]!.attemptId
          );
          expect(backendSession).toMatchObject({
            workspaceId,
            threadId: turn.threadId,
            turnId,
            launchId: trace.launchId,
            packageSnapshotId: trace.packageSnapshotId,
            workspaceHandoffState: 'complete',
          });
          const journal = createExecutionStepJournalReader(db, ref.owner);
          const execution = await journal.readExecution(ref);
          expect(execution.workId).toBe(turnId);
          expect(execution.definitionVersion).toBe('workspace-worker-turn/v1');
          const ended = await journal.readEndedSteps(ref);
          expect(ended.length).toBeGreaterThan(0);
          const openInvocations = await Promise.all(
            execution.openSteps.map(async (step) => {
              // remainingMs is a derived clock view; every stored invocation field remains exact.
              const { remainingMs: _remainingMs, ...stored } = await journal.readInvocation(step);
              return stored;
            })
          );
          const linkedInspections = await Promise.all(
            [...execution.openSteps, ...ended.map((step) => step.ref)].map((step) =>
              journal.readLinkedInspections(step)
            )
          );
          const retrieval = trace.knowledgeSelectionInput!.retrievalTraceRef;
          expect(readRetrievalTrace(workspaceRoot, retrieval)).not.toBeNull();
          return {
            trace,
            traceBytes,
            packageBytes,
            turn,
            run,
            aep,
            aepBytes: readFileSync(
              join(
                launchesRoot(db),
                trace.launchId,
                'aep-snapshots',
                `${trace.packageSnapshotId}.json`
              )
            ),
            leases,
            backendSession,
            execution,
            ended,
            openInvocations,
            linkedInspections,
            selectedArtifact: fixture.store.getArtifactVersion(
              workspaceId,
              selectedArtifact.id,
              selectedArtifact.version
            ).artifact,
            inputs: listWorkspaceInputSnapshots(db, workspaceId),
            materializations: listWorkspaceMaterializationRecords(db, workspaceId),
            handles: listBackendWorkspaceHandles(db, workspaceId),
            retrievalBytes: readFileSync(
              join(workspaceRoot, retrievalTraceRelativePath(retrieval))
            ),
            files: trace.fileInventory.map((entry) => ({
              path: entry.path,
              bytes: readFileSync(join(root, 'context-package', entry.path)),
            })),
          };
        };
        const before = await history(fixture.turn.id, journalRef!);
        const liveBefore = await history(liveTurnId, liveJournalRef);
        expect(before.execution.phase).toBe('closed');
        expect(['open', 'closing']).toContain(liveBefore.leases[0]!.phase);
        expect(liveBefore.openInvocations.some((step) => step.control.kind === 'collect')).toBe(
          true
        );
        expect(
          liveBefore.openInvocations.every(
            (step) =>
              step.control.workId === liveTurnId &&
              step.control.attemptId === liveBefore.leases[0]!.attemptId
          )
        ).toBe(true);
        expect(before.trace.sourceFiles).toContainEqual(
          expect.objectContaining({
            source: expect.objectContaining({
              kind: 'artifact',
              artifactVersion: selectedArtifact.version,
              reference: expect.objectContaining({ objectId: selectedArtifact.id }),
            }),
            originalDigest: selectedArtifact.contentDigest,
            byteLength: Buffer.byteLength(selectedArtifactBytes),
          })
        );
        expect(
          fixture.store.getArtifactVersion(
            workspaceId,
            selectedArtifact.id,
            selectedArtifact.version
          ).artifact
        ).toEqual(selectedArtifact);
        expect(sourceReferences).toEqual([
          `context-package:${fixture.turn.id}@${before.trace.contextPackageDigest}`,
          `item:${
            fixture.store
              .listThreadItems(workspaceId, fixture.turn.threadId)
              .filter(
                (item) =>
                  item.turnId === fixture.turn.id &&
                  item.type === 'assistant-message' &&
                  item.status === 'completed'
              )
              .at(-1)!.id
          }`,
          `turn:${fixture.turn.id}`,
        ]);
        const selected = readTestWorkspaceNotebookSelection(fixture.coreDb.dataRoot, workspaceId);
        const notebookBytes = selected.notebook.readContent(selected.head.notebookCommit);
        expect(notebookBytes['direct-task-lesson.md']).toBe(candidatePageBytes);
        const originalSchema = selected.scopeSchemaText;
        const candidate = `${originalSchema.trimEnd()}
# Compatible schema with live Worker and immutable history.
`;
        const preview = await app.request(
          ...operationRequest(
            'knowledge.schema.preview',
            { workspaceId },
            {
              body: JSON.stringify({
                requestId: randomUUID(),
                baseRevision: selected.head.notebookCommit,
                schemaText: candidate,
              }),
            }
          )
        );
        expect(preview.status, await preview.clone().text()).toBe(200);
        const reviewed = PreviewKnowledgeSchemaResponseSchema.parse(await preview.json());
        expect(reviewed.inventoryComplete).toBe(true);
        expect(
          reviewed.records.every((row) => row.status === 'valid' && row.diagnostics.length === 0)
        ).toBe(true);
        expect(reviewed.dependencyInventory.map((row) => row.family).sort()).toEqual([
          'indexes',
          'maintenance',
          'proposals',
          'trace-references',
        ]);
        expect(
          reviewed.dependencyInventory.every(
            (row) =>
              row.complete &&
              row.inventoryDigest &&
              row.diagnostics.length === 0 &&
              row.records.every(
                (record) => record.status === 'valid' && record.diagnostics.length === 0
              )
          )
        ).toBe(true);
        const traces = reviewed.dependencyInventory.find(
          (row) => row.family === 'trace-references'
        )!;
        expect(traces.records).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ id: `context-package:${fixture.turn.id}`, status: 'valid' }),
            expect.objectContaining({ id: `context-package:${liveTurnId}`, status: 'valid' }),
          ])
        );
        // Preview and application remain separate public behaviors on the same owned live Task.
        // Keep the same live Task and captured history across this boundary, never a SQL read cut.
        expect(db.sqlite.inTransaction).toBe(false);
        yield;
        // Both strict reads and complete preview MUST pass before the intended old idle-only refusal.
        const requestId = randomUUID();
        const applyInput = {
          requestId,
          baseRevision: reviewed.notebookRevision,
          schemaText: candidate,
          reviewedReport: reviewed,
        };
        const apply = () =>
          app.request(
            ...knowledgeOperationRequest(
              'knowledge.schema.apply',
              { workspaceId },
              { body: JSON.stringify(applyInput) }
            )
          );
        const applied = await apply();
        expect(applied.status, await applied.clone().text()).toBe(200);
        const result = (await applied.json()) as { reportDigest: string };
        expect(freeze).not.toHaveBeenCalled();
        expect(
          getControlStoreWorkerClient().isWorkspaceMutationClosed(
            fixture.coreDb.dataRoot,
            workspaceId
          )
        ).toBe(false);
        expect(await history(fixture.turn.id, journalRef!)).toEqual(before);
        expect(await history(liveTurnId, liveJournalRef)).toEqual(liveBefore);
        const after = readTestWorkspaceNotebookSelection(fixture.coreDb.dataRoot, workspaceId);
        expect(after.head.notebookCommit).toBe(selected.head.notebookCommit);
        expect(after.scopeSchemaText).toBe(candidate);
        expect(after.notebook.readContent(after.head.notebookCommit)).toEqual(notebookBytes);
        const reportBytes = canonicalJsonText(
          writeRetainedV1({
            requiredFeatures: [],
            reviewedReport: reviewed,
            actualReport: reviewed,
          })
        );
        expect(result).toEqual({
          workspaceId,
          notebookRevision: reviewed.notebookRevision,
          baseSchemaDigest: reviewed.baseSchemaDigest,
          candidateSchemaDigest: reviewed.candidateSchemaDigest,
          reportDigest: turnRuntimeSha256(Buffer.from(reportBytes, 'utf8')),
        });
        const schemaHistory = join(workspaceRoot, 'knowledge', 'schema', 'history');
        expect(
          readFileSync(join(schemaHistory, `${reviewed.baseSchemaDigest.slice(7)}.yaml`), 'utf8')
        ).toBe(originalSchema);
        expect(
          readFileSync(
            join(schemaHistory, `${reviewed.candidateSchemaDigest.slice(7)}.yaml`),
            'utf8'
          )
        ).toBe(candidate);
        expect(
          readFileSync(join(schemaHistory, `${result.reportDigest.slice(7)}.json`), 'utf8')
        ).toBe(reportBytes);
        const receipt = fixture.store.getCommandRequest(
          'knowledge.schema.apply',
          requestId,
          { workspaceId, actorId: LOCAL_USER_ID },
          db
        );
        expect(receipt?.response).toEqual({
          kind: 'knowledge_schema_report',
          id: result.reportDigest,
        });
        const audits = listWorkspaceAuditEvents(db, workspaceId).filter(
          (row) => row.requestId === requestId
        );
        expect(audits).toHaveLength(1);
        expect(audits[0]).toMatchObject({
          outcome: 'succeeded',
          resource: `knowledge-schema-report:${result.reportDigest}`,
        });
        const replay = await apply();
        expect(replay.status, await replay.clone().text()).toBe(200);
        expect(await replay.json()).toEqual(result);
        expect(
          fixture.store.getCommandRequest(
            'knowledge.schema.apply',
            requestId,
            { workspaceId, actorId: LOCAL_USER_ID },
            db
          )
        ).toEqual(receipt);
        expect(
          listWorkspaceAuditEvents(db, workspaceId).filter((row) => row.requestId === requestId)
        ).toEqual(audits);
        expect(await history(fixture.turn.id, journalRef!)).toEqual(before);
        expect(await history(liveTurnId, liveJournalRef)).toEqual(liveBefore);
      } finally {
        release.resolve();
        try {
          if (liveTurnId)
            await vi.waitFor(
              () => {
                expect(fixture.store.getTurnById(liveTurnId!).status).toBe('completed');
              },
              { timeout: 10_000 }
            );
        } finally {
          collection.mockRestore();
          turnUpdates.mockRestore();
          freeze.mockRestore();
          db.sqlite.close();
        }
      }
    }

    it('delivers selected Knowledge body and bounded excerpt through S39', () => {
      const { launchSpy } = completed;
      expect(launchSpy).toHaveBeenCalledTimes(1);
    }, 60_000);
    it('proves exact completed-work proposal lineage and refuses unavailable recovery evidence', async () => {
      const { fixture, app } = completed;
      const { candidatePageBytes, draftRequest, drafted, decisionRequestId, decisionInput } =
        await proveCompletedWorkLineage(completed);

      const changedPageBytes = `${candidatePageBytes.replace('review_state: "accepted"', 'review_state: "user-authored"')}Intervening edit.\n`;
      const editedResponse = await app.request(
        ...knowledgeOperationRequest(
          'knowledge.notebook.update',
          { workspaceId: workspaceIdForOwner(fixture.turn.owner) },
          {
            body: JSON.stringify({
              requestId: '00000000-0000-4000-8000-000000000642',
              baseRevision: fixture.notebook.publishedRevision(),
              changes: [{ path: 'direct-task-lesson.md', content: changedPageBytes }],
              summary: 'Intervening human edit',
            }),
          }
        )
      );
      expect(editedResponse.status, await editedResponse.clone().text()).toBe(200);

      const workspaceDb = openTestWorkspaceDb(fixture.coreDb);
      workspaceDb.sqlite
        .prepare(
          `DELETE FROM idempotency_requests
           WHERE command_name = 'knowledge.proposal.draft' AND request_id = ?`
        )
        .run(draftRequest.requestId);
      workspaceDb.sqlite
        .prepare(
          `DELETE FROM idempotency_requests
           WHERE command_name = 'knowledge.proposal.decide' AND request_id = ?`
        )
        .run(decisionRequestId);
      workspaceDb.sqlite
        .prepare('DELETE FROM audit_events WHERE request_id = ?')
        .run(decisionRequestId);
      workspaceDb.sqlite.close();
      rmSync(fixture.tracePath);
      const interruptedReplay = await app.request(
        ...knowledgeOperationRequest(
          'knowledge.proposal.draft',
          { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(draftRequest),
          }
        )
      );
      expect(interruptedReplay.status).toBe(409);
      await expect(interruptedReplay.json()).resolves.toMatchObject({
        code: 'recovery_required',
      });
      expect(
        fixture.store.listKnowledgeProposals('ws_00000000-0000-7000-8000-000000000001')
      ).toHaveLength(1);

      const conflictingResume = await app.request(
        ...knowledgeOperationRequest(
          'knowledge.proposal.decide',
          {
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
            proposalId: drafted.proposal.id,
          },
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(decisionInput),
          }
        )
      );
      expect(conflictingResume.status, await conflictingResume.clone().text()).toBe(409);
      await expect(conflictingResume.json()).resolves.toMatchObject({
        code: 'recovery_required',
      });
      expect(
        fixture.notebook.readRevision(fixture.notebook.publishedRevision()).files[
          'direct-task-lesson.md'
        ]
      ).toBe(changedPageBytes);
    }, 60_000);
    describe('live schema application with independent completed-work history', {
      concurrent: false,
    }, () => {
      let companion: CompletedKnowledgeTask | undefined;
      let lineage: Awaited<ReturnType<typeof proveCompletedWorkLineage>>;
      let history: ReturnType<typeof assertLiveSchemaHistory> | undefined;
      let previewed = false;
      beforeAll(async () => {
        // A separate root admits its own Native owner; the parent still needs its retained read owner.
        const prepared = await prepareCompletedKnowledgeTask((value) => {
          companion = value;
        });
        lineage = await proveCompletedWorkLineage(prepared);
        // Establish the complete public preview in this separately bounded fixture phase.
        // No test finishes before application, so the same live Task stays owned.
        history = assertLiveSchemaHistory(
          companion!,
          lineage.sourceReferences,
          lineage.candidatePageBytes
        );
        expect((await history.next()).done).toBe(false);
        previewed = true;
        // CI 46271878210 exhausted 60s while creating and proving a separate completed Task and previewing a live Task.
        // Use the adjacent schema case's 185s integration budget; real Kernel, Git, S39 and Review setup is not a product latency assertion.
      }, 185_000);
      afterAll(async () => {
        try {
          // Also release the owned live Task if preview failed or application was not reached.
          await history?.return(undefined);
        } finally {
          if (companion) {
            companion.launchSpy.mockRestore();
            await companion.native.restore();
            companion.fixture.coreDb.sqlite.close();
          }
        }
      });
      it('previews complete schema dependencies with exact completed and live Task history and preserves it across schema application and replay', async () => {
        // Keep the owned live Task inside one test lifetime so normal teardown follows its release.
        expect(previewed, 'the real live-Task preview must complete before application').toBe(true);
        expect((await history!.next()).done).toBe(true);
      }, 60_000);
    });
    // This harness covers real Kernel, Git, S39 launch and Review recovery; it is not a product latency oracle.

    it('applies a schema with a retained retrieval trace selecting a completed-work page', async () => {
      let owned: CompletedKnowledgeTask | undefined;
      try {
        const completed = await prepareCompletedKnowledgeTask((value) => {
          owned = value;
        });
        const { fixture, app } = completed;
        const { sourceReferences } = await proveCompletedWorkLineage(completed);
        const { dataRoot } = fixture.coreDb;
        const workspaceId = workspaceIdForOwner(fixture.turn.owner);
        const selected = readTestWorkspaceNotebookSelection(dataRoot, workspaceId);
        const notebookRevision = selected.head.notebookCommit;
        const retrieval = await retrieveWorkspaceKnowledge({
          access: {
            actor: fixture.turn.triggerActor,
            requestActor: { kind: 'local', userId: LOCAL_USER_ID },
            coreDb: fixture.coreDb,
            outputThreadId: fixture.turn.threadId,
            store: fixture.store,
          },
          caller: 'app-api',
          dataRoot,
          workspaceId,
          query: 'Direct Task lesson',
          limit: 1,
          pinnedReferences: [],
          traceId: allocateEntityId('krt'),
        });
        const reference = retrieval.retrievalTraceRef;
        if (!reference) throw new Error('Expected the original Thread retrieval trace.');
        const trace = readRetrievalTrace(join(dataRoot, 'workspaces', workspaceId), reference);
        expect(trace).toMatchObject({
          notebookRevision,
          selected: [
            {
              reference: { objectId: 'direct-task-lesson' },
              revision: notebookRevision,
              contentDigest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
              sourceReferences,
            },
          ],
        });

        const schemaText = `${selected.scopeSchemaText.trimEnd()}\n# Retained completed-work trace.\n`;
        const preview = await app.request(
          ...operationRequest(
            'knowledge.schema.preview',
            { workspaceId },
            {
              body: JSON.stringify({
                requestId: randomUUID(),
                baseRevision: notebookRevision,
                schemaText,
              }),
            }
          )
        );
        expect(preview.status, await preview.clone().text()).toBe(200);
        const reviewedReport = PreviewKnowledgeSchemaResponseSchema.parse(await preview.json());
        expect(reviewedReport.inventoryComplete).toBe(true);
        expect(
          reviewedReport.dependencyInventory.find((row) => row.family === 'trace-references')
            ?.records
        ).toContainEqual({ id: formatReferenceUri(reference), status: 'valid', diagnostics: [] });

        const applied = await app.request(
          ...knowledgeOperationRequest(
            'knowledge.schema.apply',
            { workspaceId },
            {
              body: JSON.stringify({
                requestId: randomUUID(),
                baseRevision: notebookRevision,
                schemaText,
                reviewedReport,
              }),
            }
          )
        );
        expect(applied.status, await applied.clone().text()).toBe(200);
        expect(readTestWorkspaceNotebookSelection(dataRoot, workspaceId).scopeSchemaText).toBe(
          schemaText
        );
      } finally {
        if (owned) {
          owned.launchSpy.mockRestore();
          await owned.native.restore();
          owned.fixture.coreDb.sqlite.close();
        }
      }
      // Real completed-work retrieval plus schema preview and apply. Gate
      // 46212129612 killed the case at 61.4s, so the budget is three times that.
    }, 185_000);

    describe('Knowledge Manager maintenance and ask with completed-work page', () => {
      let owned: CompletedKnowledgeTask | undefined;
      let workspaceId = '';
      let workspaceScope = '';
      let countBeforeLesson = 0;

      beforeAll(async () => {
        const completed = await prepareCompletedKnowledgeTask((value) => {
          owned = value;
        });
        workspaceId = workspaceIdForOwner(completed.fixture.turn.owner);
        const beforeRead = await completed.app.request(
          ...operationRequest('workspace.read', { workspaceId })
        );
        expect(beforeRead.status, await beforeRead.clone().text()).toBe(200);
        countBeforeLesson = (
          (await beforeRead.json()) as { counts: { knowledgeEntryCount: number } }
        ).counts.knowledgeEntryCount;
        await proveCompletedWorkLineage(completed);
        const knowledgeBaseId = readDefaultKnowledgeBaseId({
          dataRoot: completed.fixture.coreDb.dataRoot,
          scope: { kind: 'workspace', workspaceId },
        });
        workspaceScope = `page/workspace/${workspaceId}/${knowledgeBaseId}`;
      }, 120_000);

      afterAll(async () => {
        if (owned) {
          owned.launchSpy.mockRestore();
          await owned.native.restore();
          owned.fixture.coreDb.sqlite.close();
        }
      });

      const createKmRuntime = (
        dataRoot: string,
        store: FsStore,
        createResponses: LLMGatewayProviderDispatcher['createResponses']
      ) => {
        const metadata = { tool_call: true, limit: { context: 64_000, output: 2_000 } };
        const providerRegistry = new ProviderRegistry([
          {
            id: 'fixture',
            displayName: 'Fake transport',
            kind: 'custom',
            baseUrl: 'https://provider.invalid/v1',
            models: ['knowledge-model'],
            modelMetadata: { 'knowledge-model': metadata },
          },
        ]);
        const snapshot = createInMemoryRuntimeConfigSnapshot({
          dataRoot,
          providerRegistry,
          gatewayConfig: {
            schemaVersion: 1,
            enabled: true,
            requiredFeatures: [],
            defaultLogicalModelId: 'knowledge',
            logicalModels: [
              {
                id: 'knowledge',
                displayName: 'knowledge',
                contextManagement: [{ type: 'compaction', compactThreshold: 32_000 }],
                routes: [
                  {
                    id: 'route',
                    providerProfileId: 'fixture',
                    providerModel: 'knowledge-model',
                  },
                ],
              },
            ],
          },
          internalRoleProfiles: {
            schemaVersion: 1,
            profiles: [
              {
                id: 'workspace-knowledge',
                roleId: 'knowledge-manager',
                preferredLogicalModelId: 'knowledge',
                compatibleLogicalModelIds: [],
                requiredLogicalModelCapabilities: ['responses', 'tool-calling'],
                limits: { maxModelTurns: 8, maxToolCalls: 24, deadlineMs: 120_000 },
              },
            ],
          },
          workspaceConfigs: [
            {
              workspaceId,
              path: join(dataRoot, 'workspace.yaml'),
              config: WorkspaceConfigSchema.parse({
                schemaVersion: 1,
                workspace: {
                  name: store.getWorkspace(workspaceId).name,
                  internalRoles: [
                    { roleId: 'knowledge-manager', profileId: 'workspace-knowledge' },
                  ],
                  knowledgeMaintenance: { enabled: true, reviewRequiredPageIds: [] },
                },
              }),
            },
          ],
        });
        return {
          snapshot,
          runtimeConfigManager: createRuntimeConfigManager({ dataRoot, initialSnapshot: snapshot }),
          kmDeps: {
            store,
            runtimeConfig: () => snapshot,
            dispatcher: { createResponses },
            resolveGatewayProvider: (_id: string, model: string) => ({
              id: 'fixture',
              displayName: 'Fake transport',
              adapterId: 'fixture',
              models: [model],
              baseUrl: null,
              apiKey: '',
              requiresApiKey: false,
              gatewayCapabilities: {
                responses: 'native' as const,
                chatCompletions: 'native' as const,
              },
              modelMetadata: { [model]: metadata },
            }),
            openWorkspace: (id: string) => openWorkspaceDb(dataRoot, id),
          },
        };
      };

      const toolCallResponse = (
        name: string,
        args: Record<string, unknown>,
        callId = `call-${name}-${randomUUID()}`
      ) => ({
        id: randomUUID(),
        object: 'response' as const,
        output: [
          {
            type: 'function_call' as const,
            call_id: callId,
            name: operationToolName(name),
            arguments: JSON.stringify(args),
          },
        ],
      });

      it('admits first knowledge.maintain dispatch with a valid completed-work page and preserves admission after a same-revision human edit', async () => {
        const { fixture, app } = owned!;
        await openAdmittedTestNanoHost(fixture.coreDb);
        const dataRoot = fixture.coreDb.dataRoot;

        const workspaceRead = await app.request(
          ...operationRequest('workspace.read', { workspaceId })
        );
        expect(workspaceRead.status, await workspaceRead.clone().text()).toBe(200);
        const workspaceBody = (await workspaceRead.json()) as {
          counts: { knowledgeEntryCount: number };
        };
        expect(workspaceBody.counts.knowledgeEntryCount).toBe(countBeforeLesson + 1);

        let round = 0;
        const seenRequests: unknown[] = [];
        const createResponses = vi.fn(
          async (
            _provider: unknown,
            request: unknown
          ): Promise<Awaited<ReturnType<LLMGatewayProviderDispatcher['createResponses']>>> => {
            round += 1;
            seenRequests.push(request);
            if (round === 1) {
              return toolCallResponse('knowledge.notebook.update', {
                summary: 'Verified active completed-work lesson requires no change.',
              });
            }
            return toolCallResponse('knowledge.result', {
              summary: 'Verified active completed-work lesson requires no change.',
            });
          }
        );
        const initialRuntime = createKmRuntime(dataRoot, fixture.store, createResponses);
        const kmStore = await createTestServerWorkStore(
          fixture.coreDb,
          initialRuntime.runtimeConfigManager
        );
        const { runtimeConfigManager, kmDeps } = createKmRuntime(
          dataRoot,
          kmStore,
          createResponses
        );
        const maintenanceDeps = {
          store: kmStore,
          coreDb: fixture.coreDb,
          runtimeConfigManager,
          openWorkspace: (id: string) => openWorkspaceDb(dataRoot, id),
          inflightCommands: new WeakMap(),
          pin: (run: Parameters<typeof pinKnowledgeManagerExecution>[1]) =>
            pinKnowledgeManagerExecution(kmDeps, run),
          run: (run: Parameters<typeof runKnowledgeManagerAgent>[1]) =>
            runKnowledgeManagerAgent(kmDeps, run),
        };
        const firstResult = await maintainKnowledgeAgent(maintenanceDeps, {
          workspaceId,
          requestId: randomUUID(),
          actor: { kind: 'user', id: LOCAL_USER_ID },
          requestActor: { kind: 'local', userId: LOCAL_USER_ID },
          trigger: 'request',
          instructions: 'Inspect the active completed-work lesson.',
          pageIds: ['direct-task-lesson', 'worker-guidance'],
          sources: [],
          signal: new AbortController().signal,
        });
        expect(createResponses).toHaveBeenCalledTimes(2);
        expect(firstResult.outcome).toBe('no-change');
        expect(JSON.stringify(seenRequests[0])).toContain('direct-task-lesson.md');

        const selected = readTestWorkspaceNotebookSelection(dataRoot, workspaceId);
        const beforeEditRevision = selected.notebook.publishedRevision();
        const currentWorkerGuidance = selected.notebook.readRevision(beforeEditRevision, [
          'worker-guidance.md',
        ]).files['worker-guidance.md']!;
        const humanUpdate = await app.request(
          ...knowledgeOperationRequest(
            'knowledge.notebook.update',
            { workspaceId },
            {
              body: JSON.stringify({
                requestId: randomUUID(),
                baseRevision: beforeEditRevision,
                changes: [
                  {
                    path: 'worker-guidance.md',
                    content: `${currentWorkerGuidance}\nHuman clarification on worker guidance.\n`,
                  },
                ],
                summary: 'Append one line to worker-guidance.md only.',
              }),
            }
          )
        );
        expect(humanUpdate.status, await humanUpdate.clone().text()).toBe(200);

        round = 0;
        seenRequests.length = 0;
        createResponses.mockClear();
        const secondResult = await maintainKnowledgeAgent(maintenanceDeps, {
          workspaceId,
          requestId: randomUUID(),
          actor: { kind: 'user', id: LOCAL_USER_ID },
          requestActor: { kind: 'local', userId: LOCAL_USER_ID },
          trigger: 'request',
          instructions: 'Inspect the active completed-work lesson after human edit.',
          pageIds: ['direct-task-lesson', 'worker-guidance'],
          sources: [],
          signal: new AbortController().signal,
        });
        expect(createResponses).toHaveBeenCalledTimes(2);
        expect(secondResult.outcome).toBe('no-change');
        expect(JSON.stringify(seenRequests[0])).toContain('direct-task-lesson.md');
      }, 60_000);

      it('prepares work-backed inventory handoffs without synchronous Main Core SQLite reads', async () => {
        const { fixture } = owned!;
        await openAdmittedTestNanoHost(fixture.coreDb);
        const dataRoot = fixture.coreDb.dataRoot;
        const target = {
          dataRoot,
          workspaceId,
          access: {
            store: fixture.store,
            coreDb: fixture.coreDb,
            actor: { kind: 'user' as const, id: LOCAL_USER_ID },
            requestActor: { kind: 'local' as const, userId: LOCAL_USER_ID },
          },
        };
        const read = await prepareAuthorizedWorkspaceNotebookRead(target, 'inventory');
        const prepareSpy = vi.spyOn(fixture.coreDb.sqlite, 'prepare');
        let handoffRead: Awaited<ReturnType<typeof prepareWorkspaceNotebookWorkHandoffs>>;
        let preparedSql: string[];
        try {
          handoffRead = await prepareWorkspaceNotebookWorkHandoffs(target, read);
          preparedSql = prepareSpy.mock.calls.map(([sql]) => String(sql));
        } finally {
          prepareSpy.mockRestore();
        }
        expect(preparedSql).toEqual([]);
        expect(handoffRead).toBeTypeOf('function');
        const inventory = readAuthorizedWorkspaceNotebookPages({
          ...target,
          notebookRead: read,
          readNativeBackendHandoff: handoffRead,
          requirePreparedMatch: true,
        });
        expect(inventory.pages.map((page) => page.id)).toContain('direct-task-lesson');
        expect(inventory.pages).toHaveLength(countBeforeLesson + 1);
      }, 60_000);

      it('admits next model round and result after knowledge.page.read of a completed-work page', async () => {
        const { fixture } = owned!;
        await openAdmittedTestNanoHost(fixture.coreDb);
        const dataRoot = fixture.coreDb.dataRoot;
        const lessonPageId = formatReferenceUri({
          scopeId: workspaceScope,
          objectId: 'direct-task-lesson',
        });
        let round = 0;
        const createResponses = vi.fn(
          async (
            _provider: unknown,
            _request: unknown
          ): Promise<Awaited<ReturnType<LLMGatewayProviderDispatcher['createResponses']>>> => {
            round += 1;
            if (round === 1) {
              return toolCallResponse('knowledge.retrieval', {
                query: 'direct Task reusable lesson',
              });
            }
            if (round === 2) {
              return toolCallResponse('knowledge.page.read', {
                pageId: lessonPageId,
              });
            }
            return toolCallResponse('knowledge.result', {
              answer: 'The retained direct Task supports this reusable lesson.',
              citationIds: [lessonPageId],
              uncertainty: 'Server Knowledge is unavailable in this workspace.',
            });
          }
        );
        const initialRuntime = createKmRuntime(dataRoot, fixture.store, createResponses);
        const kmStore = await createTestServerWorkStore(
          fixture.coreDb,
          initialRuntime.runtimeConfigManager
        );
        const { kmDeps } = createKmRuntime(dataRoot, kmStore, createResponses);
        const answer = await askKnowledgeAgent(kmDeps, {
          workspaceId,
          question: 'What does the direct Task reusable lesson state?',
          caller: 'app-api',
          access: {
            store: kmStore,
            coreDb: fixture.coreDb,
            actor: { kind: 'user', id: LOCAL_USER_ID },
            requestActor: { kind: 'local', userId: LOCAL_USER_ID },
          },
          signal: new AbortController().signal,
        });
        expect(createResponses).toHaveBeenCalledTimes(3);
        expect(answer.citations).toHaveLength(1);
        expect(answer.citations[0]!.reference).toContain(lessonPageId);
      }, 60_000);
    });
  });

  it('fails closed when a direct Task checkpoint lacks its governed Knowledge selection', async () => {
    const fixture = await createWorkerContextExecutorFixture('task-knowledge-missing');
    const workspaceDb = openTestWorkspaceDb(fixture.coreDb);
    const checkpoint = getWorkerCheckpoint(
      workspaceDb,
      workspaceIdForOwner(fixture.turn.owner),
      fixture.turn.threadId,
      fixture.turn.id
    )!;
    await upsertWorkerCheckpoint(workspaceDb, {
      diagnosticsSummary: null,
      goalId: null,
      iteration: checkpoint.iteration,
      requestId: checkpoint.requestId,
      requestInputHash: checkpoint.requestInputHash,
      stage: 'preparing',
      taskId: null,
      threadId: fixture.turn.threadId,
      turnId: fixture.turn.id,
      workspaceId: workspaceIdForOwner(fixture.turn.owner),
    });
    workspaceDb.sqlite.close();

    const backend = new FakeWorkerGovernanceBackend();
    const launchSpy = vi.spyOn(backend, 'submit');
    const executor = new WorkerGovernanceTurnExecutor({
      fileAdmission: new FileStorageAdmission(fixture.coreDb.dataRoot, () => 0n),
      backend,
      coreDb: fixture.coreDb,
      createLaunchId: () => fixture.launchId,
      environmentBackend: {
        kind: 'openshell',
      },
      now: () => '2026-07-15T00:00:03.000Z',
    });

    try {
      await expect(
        executor.startTurn(fixture.store, fixture.turn.id, fixture.workerRequest, {
          attemptId: testEntityId('attempt', `lease_${fixture.turn.id}`),
          launchId: fixture.launchId,
          agentSetup: createTestAgentSetup(),
          requestId: fixture.requestId,
          sandboxBindingRef: fixture.sandboxBindingRef,
          triggerActor: fixture.turn.triggerActor,
          workspaceRoots: [],
        })
      ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
      expect(launchSpy).not.toHaveBeenCalled();
      expect(existsSync(fixture.tracePath)).toBe(false);
    } finally {
      launchSpy.mockRestore();
      fixture.coreDb.sqlite.close();
    }
  });

  it.each([
    {
      name: 'direct-task',
      turnId: expectedTaskModeTurnId(
        'task.start',
        LOCAL_USER_ID,
        'ws_00000000-0000-7000-8000-000000000001',
        'th_00000000-0000-7000-8000-000000000001',
        '00000000-0000-4000-8000-000000000270'
      ),
    },
    {
      name: 'actor-mismatch',
      turnId: expectedTaskModeTurnId(
        'conversation.submit.task',
        'usr_00000000-0000-7427-8a95-7db43f754796',
        'ws_00000000-0000-7000-8000-000000000001',
        'th_00000000-0000-7000-8000-000000000001',
        '00000000-0000-4000-8000-000000000270'
      ),
    },
    {
      name: 'workspace-mismatch',
      turnId: expectedTaskModeTurnId(
        'conversation.submit.task',
        LOCAL_USER_ID,
        'ws_00000000-0000-71f5-922f-6fd42f52f580',
        'th_00000000-0000-7000-8000-000000000001',
        '00000000-0000-4000-8000-000000000270'
      ),
    },
    {
      name: 'thread-mismatch',
      turnId: expectedTaskModeTurnId(
        'conversation.submit.task',
        LOCAL_USER_ID,
        'ws_00000000-0000-7000-8000-000000000001',
        testEntityId('th', 'th_00000000-0000-78ce-b458-8347d12d1da2'),
        '00000000-0000-4000-8000-000000000270'
      ),
    },
    {
      name: 'request-mismatch',
      turnId: expectedTaskModeTurnId(
        'conversation.submit.task',
        LOCAL_USER_ID,
        'ws_00000000-0000-7000-8000-000000000001',
        'th_00000000-0000-7000-8000-000000000001',
        '00000000-0000-4000-8000-000000000271'
      ),
    },
  ])('rejects null Knowledge for $name identity', async ({ name, turnId }) => {
    await expect(prepareNullKnowledgeTaskContext(`chat-identity-${name}`, turnId)).rejects.toThrow(
      'Worker Context Package Task Knowledge selection authority is contradictory.'
    );
  });

  it('permits null Knowledge only for the exact Chat-subordinate Task identity', async () => {
    const prepared = await prepareNullKnowledgeTaskContext(
      'chat-identity-exact',
      expectedTaskModeTurnId(
        'conversation.submit.task',
        LOCAL_USER_ID,
        'ws_00000000-0000-7000-8000-000000000001',
        'th_00000000-0000-7000-8000-000000000001',
        '00000000-0000-4000-8000-000000000270'
      )
    );
    expect(prepared.knowledgeSelectionInput).toBeNull();
    expect(prepared.packageFiles.knowledgeSelections).toEqual([]);
    expect(prepared.knowledgeExclusions).toEqual([]);
  });

  it('passes scheduler-owned lineage into backend materialization', async () => {
    const coreDb = openCoreDb(mkdtempSync(join(tmpdir(), 'openkit-governance-binding-')));

    applyMigrations(coreDb);

    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: LOCAL_USER_ID,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    const turn = await createAssignedTurn(
      store,
      'ws_00000000-0000-7000-8000-000000000001',
      'th_00000000-0000-7000-8000-000000000001',
      'Run with scheduler binding'
    );
    const launchId = testEntityId('launch', 'as_governance_binding_1');
    const sandboxBindingRef = 'lease-binding:executor_1';
    await recordExecutorAttempt(coreDb, {
      requestId: '00000000-0000-4000-8000-000000000214',
      launchId,
      packageSnapshotId: `aepsnap_${turn.id}_${launchId}`,
      sandboxBindingRef,
      threadId: turn.threadId,
      turnId: turn.id,
    });
    const backend = new FakeWorkerGovernanceBackend();
    const executor = await createAdmittedModeledWorkerExecutor(
      {
        fileAdmission: new FileStorageAdmission(coreDb.dataRoot, () => 0n),
        backend,
        coreDb,
        createLaunchId: () => testEntityId('launch', 'as_unexpected_random_1'),
        environmentBackend: {
          kind: 'openshell',
        },
        now: () => '2026-07-15T00:00:03.000Z',
      },
      true
    );

    await executor.startTurn(store, turn.id, 'Run with scheduler binding', {
      attemptId: testEntityId('attempt', `lease_${turn.id}`),
      launchId,
      agentSetup: createTestAgentSetup(),
      requestId: '00000000-0000-4000-8000-000000000214',
      sandboxBindingRef,
      triggerActor: turn.triggerActor,
      workspaceRoots: [],
    });

    expect(backend.lastContext?.sandboxBindingRef).toBe('lease-binding:executor_1');
    expect(backend.lastPackage?.scope.launchId).toBe(
      testEntityId('launch', 'as_governance_binding_1')
    );
    expect(backend.lastPackage?.snapshotId).toBe(
      `aepsnap_${turn.id}_${testEntityId('launch', 'as_governance_binding_1')}`
    );
    expect(store.getTurnLineage(turn)?.launchId).toBe(
      testEntityId('launch', 'as_governance_binding_1')
    );

    coreDb.sqlite.close();
  });

  it.each([false, true])(
    'uses exact server-admin admission for nonmember Worker effects (revoked: %s)',
    async (revoked) => {
      const coreDb = openCoreDb(mkdtempSync(join(tmpdir(), 'openkit-governance-admin-lineage-')));
      applyMigrations(coreDb);
      const timestamp = '2026-07-15T00:00:03.000Z';
      coreDb.sqlite
        .prepare(`INSERT INTO users (id, display_name, email, email_verified, created_at, updated_at, kind, status)
      VALUES ('usr_00000000-0000-7916-9acc-f85082f95261', 'Admin Worker', 'admin-worker@example.test', false, ?, ?, 'human', 'active')`)
        .run(Date.parse(timestamp), Date.parse(timestamp));
      createOpenKitAccessTokenRecord(coreDb, {
        expiresAt: '2099-01-01T00:00:00.000Z',
        ownerUserId: 'usr_00000000-0000-7916-9acc-f85082f95261',
        scope: 'server-admin',
        tokenId: 'token_admin_worker_effect',
        workspaceIds: [],
      });
      const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId: LOCAL_USER_ID,
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      });
      const actor = { kind: 'user', id: 'usr_00000000-0000-7916-9acc-f85082f95261' } as const;
      const turn = await store.createTurn(
        'ws_00000000-0000-7000-8000-000000000001',
        'th_00000000-0000-7000-8000-000000000001',
        'Run as nonmember administrator',
        actor
      );
      await store.updateTurn(turn.id, { agentId: 'agent_codex_host' });
      const launchId = testEntityId('launch', 'as_admin_worker_effect');
      const sandboxBindingRef = 'lease-binding:admin-worker-effect';
      await recordExecutorAttempt(coreDb, {
        launchId,
        packageSnapshotId: `aepsnap_${turn.id}_${launchId}`,
        sandboxBindingRef,
        requestId: '00000000-0000-4000-8000-000000000237',
        threadId: turn.threadId,
        turnId: turn.id,
        turnInput: 'Run as nonmember administrator',
        triggerActor: actor,
        serverAdminTokenId: 'token_admin_worker_effect',
      });
      if (revoked) {
        revokeOpenKitAccessTokenRecord(coreDb, 'token_admin_worker_effect', new Date(timestamp));
      }
      const backend = new FakeWorkerGovernanceBackend();
      const executor = revoked
        ? new WorkerGovernanceTurnExecutor({
            fileAdmission: new FileStorageAdmission(coreDb.dataRoot, () => 0n),
            backend,
            coreDb,
            now: () => timestamp,
            ...testWorkerExecutorNanoHostJoins(
              await admitTestNativeEnvironmentForRoot(coreDb, createTestAgentSetup().manifest)
            ),
          })
        : await createAdmittedModeledWorkerExecutor(
            {
              fileAdmission: new FileStorageAdmission(coreDb.dataRoot, () => 0n),
              backend,
              coreDb,
              now: () => timestamp,
            },
            true
          );
      try {
        const execution = executor.startTurn(store, turn.id, 'Run as nonmember administrator', {
          attemptId: testEntityId('attempt', `lease_${turn.id}`),
          launchId,
          agentSetup: createTestAgentSetup(),
          requestId: '00000000-0000-4000-8000-000000000237',
          sandboxBindingRef,
          triggerActor: actor,
          workspaceRoots: [],
        });
        if (revoked) {
          await expect(execution).rejects.toMatchObject({
            code: 'workspace_access_denied',
            status: 403,
          });
          expect(backend.calls).toEqual([]);
        } else {
          await expect(execution).resolves.toBeUndefined();
          expect(backend.calls).toContain('submit');
          expect(store.getTurnById(turn.id)).toMatchObject({ status: 'completed' });
        }
      } finally {
        coreDb.sqlite.close();
      }
    }
  );

  it('rechecks runtime authority before backend materialization', async () => {
    const coreDb = openCoreDb(
      mkdtempSync(join(tmpdir(), 'openkit-governance-prematerialize-authority-'))
    );
    applyMigrations(coreDb);
    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: LOCAL_USER_ID,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    const turn = await createAssignedTurn(
      store,
      'ws_00000000-0000-7000-8000-000000000001',
      'th_00000000-0000-7000-8000-000000000001',
      'Do not materialize stale work'
    );
    const launchId = testEntityId('launch', 'as_prematerialize_authority_1');
    const sandboxBindingRef = 'lease-binding:prematerialize-authority';
    await recordExecutorAttempt(coreDb, {
      launchId,
      packageSnapshotId: `aepsnap_${turn.id}_${launchId}`,
      sandboxBindingRef,
      threadId: turn.threadId,
      turnId: turn.id,
    });
    coreDb.sqlite.transaction(() => {
      disableCanonicalUser(coreDb, LOCAL_USER_ID, new Date('2026-07-15T00:00:02.500Z'));
    })();
    const backend = new FakeWorkerGovernanceBackend();
    const executor = new WorkerGovernanceTurnExecutor({
      fileAdmission: new FileStorageAdmission(coreDb.dataRoot, () => 0n),
      backend,
      coreDb,
      createLaunchId: () => launchId,
      environmentBackend: {
        kind: 'openshell',
      },
      now: () => '2026-07-15T00:00:03.000Z',
    });

    try {
      await expect(
        executor.startTurn(store, turn.id, 'Do not materialize stale work', {
          attemptId: testEntityId('attempt', `lease_${turn.id}`),
          launchId,
          agentSetup: createTestAgentSetup(),
          requestId: '00000000-0000-4000-8000-000000000249',
          sandboxBindingRef,
          triggerActor: turn.triggerActor,
          workspaceRoots: [],
        })
      ).rejects.toMatchObject({ code: 'workspace_access_denied', status: 403 });

      expect(backend.calls).toEqual([]);
      expect(
        await readAdmittedBackendSession(coreDb, testEntityId('attempt', `lease_${turn.id}`))
      ).toBeNull();
      const workspaceDb = openTestWorkspaceDb(coreDb);
      expect(listWorkspaceInputSnapshots(workspaceDb, workspaceIdForOwner(turn.owner))).toEqual([]);
      expect(
        listWorkspaceMaterializationRecords(workspaceDb, workspaceIdForOwner(turn.owner))
      ).toEqual([]);
      workspaceDb.sqlite.close();
      expect(store.getTurnById(turn.id)).toMatchObject({
        error: { code: 'workspace_access_denied' },
        status: 'interrupted',
      });
      expect(store.getTurnLineage(turn)?.launchId).toBe(null);
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('writes a package-scoped backend anchor before incoming materialization effects and cleans it for zero-input turns', async () => {
    const coreDb = openCoreDb(mkdtempSync(join(tmpdir(), 'openkit-governance-anchor-order-')));
    applyMigrations(coreDb);
    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: LOCAL_USER_ID,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    const turn = await createAssignedTurn(
      store,
      'ws_00000000-0000-7000-8000-000000000001',
      'th_00000000-0000-7000-8000-000000000001',
      'Anchor before effect'
    );
    const launchId = testEntityId('launch', 'as_anchor_order_1');
    const packageSnapshotId = `aepsnap_${turn.id}_${launchId}`;
    const sandboxBindingRef = 'lease-binding:anchor-order';
    await recordExecutorAttempt(coreDb, {
      requestId: '00000000-0000-4000-8000-000000000250',
      launchId,
      packageSnapshotId,
      sandboxBindingRef,
      threadId: turn.threadId,
      turnId: turn.id,
    });
    const sandboxName = testEntityId('sbxi', launchId);
    const backend = new FakeWorkerGovernanceBackend({ sandboxName });
    const materialize = backend.materialize.bind(backend);
    const materializeSpy = vi.spyOn(backend, 'materialize').mockImplementation(async (...args) => {
      await args[1]?.beforeMaterialization?.();
      expect(
        await readAdmittedBackendSession(coreDb, testEntityId('attempt', `lease_${turn.id}`))
      ).toMatchObject({
        backendSessionId: sandboxName,
        packageSnapshotId,
        state: 'materializing',
      });
      return materialize(args[0], { ...args[1], beforeMaterialization: undefined });
    });
    const executor = await createAdmittedModeledWorkerExecutor(
      {
        fileAdmission: new FileStorageAdmission(coreDb.dataRoot, () => 0n),
        backend,
        coreDb,
        createLaunchId: () => launchId,
        environmentBackend: {
          kind: 'openshell',
        },
        now: () => '2026-07-15T00:00:03.000Z',
      },
      true
    );

    try {
      await executor.startTurn(store, turn.id, 'Anchor before effect', {
        attemptId: testEntityId('attempt', `lease_${turn.id}`),
        launchId,
        agentSetup: createTestAgentSetup(),
        requestId: '00000000-0000-4000-8000-000000000250',
        sandboxBindingRef,
        triggerActor: turn.triggerActor,
        workspaceRoots: [],
      });

      expect(
        await readAdmittedBackendSession(coreDb, testEntityId('attempt', `lease_${turn.id}`))
      ).toMatchObject({
        state: 'cleaned',
      });
    } finally {
      materializeSpy.mockRestore();
      coreDb.sqlite.close();
    }
  });

  it('records Vault injection receipts only when a Turn opens its binding', async () => {
    // Provider-visibility credentials are refused by the production NanoHost backend (see the
    // 'nanohost-provider' credential-support case), so the first Turn runs on a runtime-file
    // declaration delivered through the real Harness `reference.import`.
    const timestamp = '2026-07-05T00:00:00.000Z';
    const credentialValue = ['ghp', 'governance', 'token'].join('_');
    const referenceId = 'vault_00000000-0000-7d14-9747-33948cb59d1e';
    const grantId = 'grant_00000000-0000-7d98-b1e4-8d2f442e5137';
    const f = await launchFinalReviewWorker(
      'vault_reuse',
      async (coreDb, _store, _turn, launchId) => {
        const vault = createVaultUnlockState({
          backendKind: 'encrypted-file',
          storeDir: join(coreDb.dataRoot, 'server', 'vault'),
        });
        vault.unlock({ masterKey: Buffer.alloc(32, 8) });
        vault.backend().store({
          material: credentialValue,
          metadata: { ownerScope: 'server' },
          referenceId,
        });
        await createVaultReference(coreDb, {
          backendKind: 'encrypted-file',
          backendLocator: `encrypted-file://server/vault/${referenceId}`,
          displayName: 'GitHub read token',
          ownerScope: 'server',
          referenceId,
          secretKind: 'github-token',
          now: () => timestamp,
        });
        await createVaultGrant(coreDb, {
          allowedInjectionPaths: ['runtime-file'],
          expiresAt: '2099-07-05T01:00:00.000Z',
          grantId,
          lifetime: 'launch',
          ownerScope: 'server',
          policyDecisionId: 'pd_00000000-0000-74a7-97bd-a31e71c87579',
          targetLaunchId: launchId,
          vaultReferenceId: referenceId,
          now: () => timestamp,
        });
        const agentSetup = createTestAgentSetup({
          requiredCapabilities: ['trusted-worker-inference-relay'],
          credentialDeclarations: [
            {
              id: 'github_token_file',
              targetPath: '/sandbox/github-token',
              vaultGrantId: grantId,
              visibility: 'runtime-file' as const,
            },
          ],
        });
        await admitTestNativeEnvironmentForRoot(coreDb, agentSetup.manifest);
        const interception = new PolicyInterception();
        return {
          agentSetup,
          vaultBackend: () => vault.backend(),
          policyInterception: () => interception,
        };
      },
      { realNative: true }
    );
    const imports = () =>
      f.native.effects.filter(
        (effect) => effect.kind === 'reference.import' && effect.input.slot === 'runtime-credential'
      );
    try {
      await f.admitted.complete();
      expect(listVaultInjectionReceipts(f.coreDb)).toEqual([
        expect.objectContaining({ launchId: f.launchId, grantId }),
      ]);
      const deliveredImports = imports();
      expect(deliveredImports).toHaveLength(1);
      const receiptsBeforeRefusal = listVaultInjectionReceipts(f.coreDb);
      // M7: the exposed AgentSession binding is not warm-reused. The grant targets the first
      // AgentSession, and the successor resolves its package for the candidate AgentSession.
      let refused: unknown;
      try {
        await admitNativeSuccessorTurn(f, {
          launchId: f.launchId,
          candidateLaunchId: testEntityId('launch', 'as_vault_reuse_candidate'),
          requestId: '00000000-0000-4000-8000-000000000272',
          text: 'Vault reuse 2',
        });
      } catch (error) {
        refused = error;
      }
      expect(refused).toBeInstanceOf(TurnStartValidationError);
      expect(refused).toMatchObject({
        code: 'credential_declaration_invalid',
        message: 'Credential declaration does not match the current grant.',
      });
      expect(listVaultInjectionReceipts(f.coreDb)).toEqual(receiptsBeforeRefusal);
      expect(imports()).toEqual(deliveredImports);
    } finally {
      await f.dispose();
    }
  });

  it.each(['fixture-runtime-file', 'nanohost-runtime-file', 'nanohost-provider'] as const)(
    'admits backend credential support before resolving material: %s',
    async (mode) => {
      const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-governance-runtime-file-'));
      const coreDb = openCoreDb(dataRoot);
      const fileMaterial = randomUUID() + randomUUID();
      const fileTarget = `/sandbox/${randomUUID()}`;
      const vaultUnlockState = createVaultUnlockState({
        backendKind: 'encrypted-file',
        storeDir: join(dataRoot, 'server', 'vault'),
      });
      const timestamp =
        mode === 'fixture-runtime-file' ? '2026-07-05T00:00:00.000Z' : new Date().toISOString();

      applyMigrations(coreDb);
      vaultUnlockState.unlock({ masterKey: Buffer.alloc(32, 10) });
      vaultUnlockState.backend().store({
        material: fileMaterial,
        metadata: { ownerScope: 'server' },
        referenceId: 'vault_00000000-0000-72d1-b90a-e14fea8ea955',
      });
      await createVaultReference(coreDb, {
        backendKind: 'encrypted-file',
        backendLocator: 'encrypted-file://server/vault/vault_00000000-0000-72d1-b90a-e14fea8ea955',
        displayName: 'Codex auth JSON',
        ownerScope: 'server',
        referenceId: 'vault_00000000-0000-72d1-b90a-e14fea8ea955',
        secretKind: 'codex-auth-json',
        now: () => timestamp,
      });
      await createVaultGrant(coreDb, {
        allowedInjectionPaths:
          mode === 'nanohost-provider'
            ? ['runtime-env', 'backend-provider']
            : ['runtime-env', 'runtime-file'],
        grantId: 'grant_00000000-0000-79cb-b598-745f38b7a39a',
        lifetime: 'launch',
        ownerScope: 'server',
        targetLaunchId: testEntityId('launch', 'as_governance_runtime_file_1'),
        vaultReferenceId: 'vault_00000000-0000-72d1-b90a-e14fea8ea955',
        now: () => timestamp,
      });

      const store = await createDemoStore({ dataRoot });
      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId: LOCAL_USER_ID,
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      });
      const turn = await createAssignedTurn(
        store,
        'ws_00000000-0000-7000-8000-000000000001',
        'th_00000000-0000-7000-8000-000000000001',
        'Run Codex auth runtime file',
        undefined,
        undefined,
        '00000000-0000-4000-8000-000000000216'
      );
      const backend = new FakeWorkerGovernanceBackend();
      const interception = new PolicyInterception();
      const supply = vi.spyOn(backend, 'deliverCredentialBinding');
      const fixtureExecutor = await createAdmittedModeledWorkerExecutor(
        {
          fileAdmission: new FileStorageAdmission(coreDb.dataRoot, () => 0n),
          backend,
          coreDb,
          policyInterception: () => interception,
          readRuntimeConfig: () => loadRuntimeConfig(dataRoot),
          createLaunchId: () => testEntityId('launch', 'as_governance_runtime_file_1'),
          environmentBackend: {
            kind: 'openshell',
          },
          now: () => timestamp,
          vaultBackend: () => vaultUnlockState.backend(),
        },
        true
      );

      const effects: NanoHostSessionEffectRequest[] = [];
      const production =
        mode === 'fixture-runtime-file'
          ? null
          : createConfiguredWorkerLifecycleRuntime({
              releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
              coreDb,
              store,
              env: {},
              fileAdmission: new FileStorageAdmission(coreDb.dataRoot, () => 0n),
              vaultBackend: () => vaultUnlockState.backend(),
              nanoHostSessionDispatch: withNanoHostObjectExchange({
                async effect(connectionOrRequest, carriedRequest) {
                  const request =
                    carriedRequest ?? (connectionOrRequest as NanoHostSessionEffectRequest);
                  effects.push(request);
                  throw new Error('Unsupported credentials must refuse before Native effects.');
                },
                async poll() {
                  return null;
                },
                async result() {},
                async route() {
                  throw new Error('Unexpected semantic route.');
                },
              }),
            });
      const executor = production?.turnExecutor ?? fixtureExecutor;
      if (!(executor instanceof WorkerGovernanceTurnExecutor))
        throw new Error('The credential fixture requires the governed Worker executor.');
      const resolve = vi.spyOn(vaultUnlockState.backend(), 'resolve');
      const agentSetup = createTestAgentSetup({
        imageRef: `sha256:${'a'.repeat(64)}`,
        credentialDeclarations: [
          ...(production
            ? [
                {
                  id: 'valid_first',
                  targetEnvVarName: 'VALID_FIRST_SECRET',
                  vaultGrantId: 'grant_00000000-0000-79cb-b598-745f38b7a39a',
                  visibility: 'runtime-env' as const,
                },
              ]
            : []),
          ...(mode === 'nanohost-provider'
            ? [
                {
                  id: 'unsupported_provider',
                  provider: {
                    credentialKey: 'PROVIDER_SECRET',
                    instanceId: 'provider_unsupported',
                    profileId: 'generic',
                    type: 'generic',
                  },
                  vaultGrantId: 'grant_00000000-0000-79cb-b598-745f38b7a39a',
                  visibility: 'sandbox-provider' as const,
                },
              ]
            : [
                {
                  id: 'codex_auth_json',
                  targetPath: fileTarget,
                  vaultGrantId: 'grant_00000000-0000-79cb-b598-745f38b7a39a',
                  visibility: 'runtime-file' as const,
                },
              ]),
        ],
      });
      await admitTestNativeEnvironmentForRoot(coreDb, agentSetup.manifest);

      try {
        const run = startWithExecutorAttempt(
          coreDb,
          executor,
          store,
          turn,
          testEntityId('launch', 'as_governance_runtime_file_1'),
          timestamp,
          'Run Codex auth runtime file',
          {
            agentSetup,
            requestId: '00000000-0000-4000-8000-000000000216',
            triggerActor: turn.triggerActor,
            workspaceRoots: [],
          }
        );

        if (production) {
          if (mode === 'nanohost-provider') {
            await expect(run).rejects.toBeInstanceOf(TurnStartValidationError);
            await expect(run).rejects.toMatchObject({
              code: 'credential_declaration_invalid',
              message: 'Provider access shape is unavailable.',
              status: 400,
            });
          } else {
            await expect(run).rejects.toBeInstanceOf(DeterministicAgentPreparationError);
          }
          // Declaration Shared Resolution Rules and Vault injection: known support precedes release.
          expect(resolve).not.toHaveBeenCalled();
          expect(listVaultInjectionPlans(coreDb)).toEqual([]);
          expect(listVaultUseRecords(coreDb)).toEqual([]);
          expect(listVaultInjectionReceipts(coreDb)).toEqual([]);
          expect(effects).toEqual([]);
          return;
        }
        await run;

        expect(supply.mock.calls.length).toBe(1);
        const delivered = supply.mock.calls[0];
        expect(delivered?.[3] === fileMaterial && delivered?.[4] === 1).toBe(true);
        expect(backend.lastContext?.runtimeFileCredentials?.length).toBe(1);
        expect(
          backend.lastContext?.runtimeFileCredentials?.[0]?.targetPath === fileTarget &&
            !Object.hasOwn(backend.lastContext.runtimeFileCredentials[0], 'credentialValue')
        ).toBe(true);
        expect(listVaultUseRecords(coreDb)).toEqual([
          expect.objectContaining({
            grantId: 'grant_00000000-0000-79cb-b598-745f38b7a39a',
            outcome: 'succeeded',
            resolvingPath: 'grant',
          }),
        ]);
        expect(listVaultInjectionReceipts(coreDb)).toEqual([
          expect.objectContaining({
            launchId: testEntityId('launch', 'as_governance_runtime_file_1'),
            grantId: 'grant_00000000-0000-79cb-b598-745f38b7a39a',
          }),
        ]);
        expect(JSON.stringify(backend.lastPackage).includes(fileMaterial)).toBe(false);
      } finally {
        supply.mockRestore();
        resolve.mockRestore();
        vaultUnlockState.lock();
        coreDb.sqlite.close();
      }
    }
  );
  it.each([false, true])(
    'records runtime-env receipts only after native startup (launch failure: %s)',
    async (launchFails) => {
      const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-governance-runtime-env-'));
      const coreDb = openCoreDb(dataRoot);
      const vaultUnlockState = createVaultUnlockState({
        backendKind: 'encrypted-file',
        storeDir: join(dataRoot, 'server', 'vault'),
      });
      let timestamp = '2026-07-05T00:00:00.000Z';

      applyMigrations(coreDb);
      vaultUnlockState.unlock({ masterKey: Buffer.alloc(32, 10) });
      vaultUnlockState.backend().store({
        material: 'runtime-env-receipt-canary',
        metadata: { ownerScope: 'server' },
        referenceId: 'vault_00000000-0000-718f-ad48-e0181e23673d',
      });
      await createVaultReference(coreDb, {
        backendKind: 'encrypted-file',
        backendLocator: 'encrypted-file://server/vault/vault_00000000-0000-718f-ad48-e0181e23673d',
        displayName: 'Codex auth JSON',
        ownerScope: 'server',
        referenceId: 'vault_00000000-0000-718f-ad48-e0181e23673d',
        secretKind: 'codex-auth-json',
        now: () => timestamp,
      });
      await createVaultGrant(coreDb, {
        allowedInjectionPaths: ['runtime-env'],
        grantId: 'grant_00000000-0000-72fc-8ecb-f139d907c974',
        lifetime: 'launch',
        ownerScope: 'server',
        targetLaunchId: testEntityId('launch', 'as_governance_runtime_env_1'),
        vaultReferenceId: 'vault_00000000-0000-718f-ad48-e0181e23673d',
        now: () => timestamp,
      });

      const store = await createDemoStore({ dataRoot });
      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId: LOCAL_USER_ID,
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      });
      const turn = await createAssignedTurn(
        store,
        'ws_00000000-0000-7000-8000-000000000001',
        'th_00000000-0000-7000-8000-000000000001',
        'Run Codex auth runtime file'
      );
      const backend = new FakeWorkerGovernanceBackend();
      const nativeLaunch = backend.submit.bind(backend);
      vi.spyOn(backend, 'submit').mockImplementation(async (...args) => {
        expect(listVaultInjectionReceipts(coreDb)).toEqual([]);
        if (launchFails) throw new Error('credential_materialization_failed');
        const credentials = backend.lastContext?.runtimeEnvCredentials ?? [];
        const environment = Object.fromEntries(
          credentials.map((entry) => [entry.targetEnvVarName, entry.credentialValue])
        );
        const observed = execFileSync(
          process.execPath,
          [
            '-e',
            "process.stdout.write(String(process.env.GITHUB_TOKEN === 'runtime-env-receipt-canary'))",
          ],
          { env: environment, encoding: 'utf8' }
        );
        expect(observed).toBe('true');
        timestamp = '2026-07-05T00:00:10.000Z';
        return nativeLaunch(...args);
      });
      const executor = await createAdmittedModeledWorkerExecutor(
        {
          fileAdmission: new FileStorageAdmission(coreDb.dataRoot, () => 0n),
          backend,
          coreDb,
          createLaunchId: () => testEntityId('launch', 'as_governance_runtime_env_1'),
          environmentBackend: {
            kind: 'openshell',
          },
          now: () => timestamp,
          vaultBackend: () => vaultUnlockState.backend(),
        },
        true
      );

      try {
        const run = startWithExecutorAttempt(
          coreDb,
          executor,
          store,
          turn,
          testEntityId('launch', 'as_governance_runtime_env_1'),
          timestamp,
          'Run Codex auth runtime file',
          {
            agentSetup: createTestAgentSetup({
              credentialDeclarations: [
                {
                  id: 'codex_auth_json',
                  targetEnvVarName: 'GITHUB_TOKEN',
                  vaultGrantId: 'grant_00000000-0000-72fc-8ecb-f139d907c974',
                  visibility: 'runtime-env',
                },
              ],
            }),
            requestId: '00000000-0000-4000-8000-000000000216',
            triggerActor: turn.triggerActor,
            workspaceRoots: [],
          }
        );

        if (launchFails) {
          await expect(run).rejects.toThrow('credential_materialization_failed');
          expect(listVaultInjectionReceipts(coreDb)).toEqual([]);
          return;
        }
        await run;

        expect(backend.lastContext?.runtimeEnvCredentials).toEqual([
          {
            grantId: 'grant_00000000-0000-72fc-8ecb-f139d907c974',
            planId: listVaultInjectionReceipts(coreDb)[0]!.planId,
            receiptId: listVaultInjectionReceipts(coreDb)[0]!.receiptId,
            credentialValue: 'runtime-env-receipt-canary',
            materialVersion: 1,
            vaultReferenceId: 'vault_00000000-0000-718f-ad48-e0181e23673d',
            targetEnvVarName: 'GITHUB_TOKEN',
          },
        ]);
        expect(listVaultUseRecords(coreDb)).toEqual([
          expect.objectContaining({
            grantId: 'grant_00000000-0000-72fc-8ecb-f139d907c974',
            outcome: 'succeeded',
            resolvingPath: 'grant',
          }),
        ]);
        expect(listVaultInjectionReceipts(coreDb)).toEqual([
          expect.objectContaining({
            launchId: testEntityId('launch', 'as_governance_runtime_env_1'),
            grantId: 'grant_00000000-0000-72fc-8ecb-f139d907c974',
            injectedAt: '2026-07-05T00:00:10.000Z',
          }),
        ]);
        expect(JSON.stringify(backend.lastPackage)).not.toContain('runtime-env-receipt-canary');
      } finally {
        coreDb.sqlite.close();
      }
    }
  );
});

/** One native JSON frame and its restricted origin claims. */
interface TurnRuntimeNativeFrame {
  /** Exact native JSON object retained in the raw stream. */
  record: Record<string, unknown>;
  /** Restricted native-origin fields for this frame. */
  origin: Partial<
    Pick<
      WorkerRuntimeNativeOriginIndexEntry,
      | 'nativeSessionId'
      | 'nativeThreadId'
      | 'parentNativeThreadId'
      | 'nativeTurnId'
      | 'runtimeRole'
      | 'runtimeNickname'
      | 'runtimeDepth'
    >
  >;
}

/** One synthetic raw stream plus its manifest and native-index rows. */
interface TurnRuntimeStream {
  /** Exact raw JSONL bytes. */
  bytes: Buffer;
  /** Native index rows covering every physical frame. */
  entries: WorkerRuntimeNativeOriginIndexEntry[];
  /** Restricted stream manifest row. */
  manifest: WorkerRuntimeRawStreamManifest['streams'][number];
}

/** Backend-local provenance capture returned by the fake transcript collector. */
interface TurnRuntimeProvenanceCapture {
  /** Worker transcript collection projection. */
  collection: NonNullable<WorkerTranscriptPayload['runtimeProvenance']>;
  /** Backend-local native-origin index path. */
  nativeOriginIndexPath: string;
  /** Backend-local synthetic raw stream directory. */
  rawStreamsRoot: string;
  /** Exact backend-local path for every synthetic stream. */
  rawStreamPaths: Record<string, string>;
  /** Backend-local raw stream manifest path. */
  streamManifestPath: string;
}

/**
 * Creates a small complete, missing, digest-tampered, or incompletely mapped runtime forest.
 *
 * @param root Isolated backend-local collection root.
 * @param environmentPackage Provenance-required outer AEP.
 * @param failure Optional collection failure mode.
 * @param streamLayout Whether streams share one directory or use independent staging directories.
 * @returns Backend transcript projection and canonical importer paths.
 */
function createTurnRuntimeProvenanceCapture(
  root: string,
  environmentPackage: AgentEnvironmentPackage,
  failure: 'missing' | 'tampered' | 'unmapped' | 'withheld-transcript' | null = null,
  streamLayout: 'per-stream' | 'shared-root' = 'shared-root'
): TurnRuntimeProvenanceCapture {
  const lineage = turnRuntimeLineage(environmentPackage);
  const rawStreamsRoot = join(root, 'runtime', 'raw');
  const streamManifestPath = join(root, 'runtime', 'raw-streams.json');
  const nativeOriginIndexPath = join(root, 'runtime', 'native-origin-index.jsonl');
  const streams = [
    createTurnRuntimeStream(lineage, 'stream-0000.jsonl', 'primary', [
      {
        record: { thread_id: TURN_ROOT_NATIVE_ID, type: 'thread.started' },
        origin: { nativeThreadId: TURN_ROOT_NATIVE_ID },
      },
      {
        record: {
          item: {
            receiver_thread_ids: [TURN_CHILD_NATIVE_ID, TURN_CHILD_B_NATIVE_ID],
            sender_thread_id: TURN_ROOT_NATIVE_ID,
            status: 'completed',
            tool: 'spawn_agent',
            type: 'collab_tool_call',
          },
          type: 'item.completed',
        },
        origin: { nativeThreadId: TURN_ROOT_NATIVE_ID },
      },
    ]),
    createTurnRuntimeStream(lineage, 'stream-0001.jsonl', 'runtime-thread', [
      {
        record: turnRuntimeSessionMeta(TURN_ROOT_NATIVE_ID),
        origin: {
          nativeSessionId: TURN_NATIVE_SESSION_ID,
          nativeThreadId: TURN_ROOT_NATIVE_ID,
        },
      },
    ]),
    createTurnRuntimeStream(lineage, 'stream-0002.jsonl', 'runtime-thread', [
      {
        record: turnRuntimeSessionMeta(TURN_CHILD_NATIVE_ID, TURN_ROOT_NATIVE_ID),
        origin: {
          nativeSessionId: TURN_NATIVE_SESSION_ID,
          nativeThreadId: TURN_CHILD_NATIVE_ID,
          parentNativeThreadId: TURN_ROOT_NATIVE_ID,
          runtimeDepth: 1,
          runtimeNickname: 'Curie',
          runtimeRole: 'researcher',
        },
      },
      {
        record: {
          payload: {
            content: [{ text: TURN_CHILD_RAW_MESSAGE, type: 'output_text' }],
            role: 'assistant',
            type: 'message',
          },
          timestamp: '2026-07-13T00:00:01.000Z',
          type: 'response_item',
        },
        origin: {
          nativeSessionId: TURN_NATIVE_SESSION_ID,
          nativeThreadId: TURN_CHILD_NATIVE_ID,
          parentNativeThreadId: TURN_ROOT_NATIVE_ID,
          runtimeDepth: 1,
          runtimeNickname: 'Curie',
          runtimeRole: 'researcher',
        },
      },
    ]),
    createTurnRuntimeStream(lineage, 'stream-0003.jsonl', 'runtime-thread', [
      {
        record: turnRuntimeSessionMeta(TURN_CHILD_B_NATIVE_ID, TURN_ROOT_NATIVE_ID),
        origin: {
          nativeSessionId: TURN_NATIVE_SESSION_ID,
          nativeThreadId: TURN_CHILD_B_NATIVE_ID,
          parentNativeThreadId: TURN_ROOT_NATIVE_ID,
          runtimeDepth: 1,
          runtimeNickname: 'Curie',
          runtimeRole: 'researcher',
        },
      },
    ]),
  ];
  const manifest = WorkerRuntimeRawStreamManifestSchema.parse({
    adapterVersion: '0.153.4',
    captureStatus: 'complete',
    lineage,
    primaryStreamRef: 'stream-0000.jsonl',
    runtimeFamily: 'codex',
    schemaVersion: 1,
    streams: streams.map((stream, index) =>
      failure === 'tampered' && index === 2
        ? { ...stream.manifest, sha256: `sha256:${'f'.repeat(64)}` }
        : stream.manifest
    ),
  });
  const rawStreamPaths = Object.fromEntries(
    streams.map((stream, index) => [
      stream.manifest.streamRef,
      streamLayout === 'per-stream'
        ? join(
            root,
            'runtime',
            `staged-${String(index).padStart(4, '0')}`,
            stream.manifest.streamRef
          )
        : join(rawStreamsRoot, stream.manifest.streamRef),
    ])
  );
  for (const stream of streams) {
    const streamPath = rawStreamPaths[stream.manifest.streamRef];
    if (!streamPath) {
      throw new Error(`Missing runtime provenance fixture path for ${stream.manifest.streamRef}.`);
    }
    mkdirSync(dirname(streamPath), { recursive: true });
    writeFileSync(streamPath, stream.bytes);
  }
  writeFileSync(
    nativeOriginIndexPath,
    `${streams
      .flatMap((stream) => stream.entries)
      .map((entry) => JSON.stringify(entry))
      .join('\n')}\n`
  );

  if (failure !== 'missing') {
    writeFileSync(streamManifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  }

  // The native owner still declares this stream, but the backend withholds its bytes.
  if (failure === 'withheld-transcript') {
    rmSync(rawStreamPaths['stream-0000.jsonl']!);
  }

  return {
    collection: {
      diagnostics:
        failure && failure !== 'unmapped'
          ? [
              {
                code: `worker_runtime_provenance_${failure}`,
                message: `Runtime provenance collection is ${failure}.`,
                path: streamManifestPath,
              },
            ]
          : [],
      manifestPath: streamManifestPath,
      missingPaths: failure === 'missing' ? [streamManifestPath] : [],
      nativeOriginIndexPath,
      rawStreamPaths:
        failure === 'unmapped'
          ? Object.fromEntries(
              Object.entries(rawStreamPaths).filter(
                ([streamRef]) => streamRef !== 'stream-0002.jsonl'
              )
            )
          : rawStreamPaths,
    },
    nativeOriginIndexPath,
    rawStreamsRoot,
    rawStreamPaths,
    streamManifestPath,
  };
}

/**
 * Builds one exact LF-framed runtime stream and matching index rows.
 *
 * @param lineage Authoritative outer worker lineage.
 * @param streamRef Synthetic stream reference.
 * @param sourceKind Primary or runtime-thread stream class.
 * @param frames Native frames and adapter origin claims.
 * @returns Exact raw bytes, manifest row, and index rows.
 */
function createTurnRuntimeStream(
  lineage: WorkerLineage,
  streamRef: string,
  sourceKind: 'primary' | 'runtime-thread',
  frames: TurnRuntimeNativeFrame[]
): TurnRuntimeStream {
  const chunks: Buffer[] = [];
  const entries: WorkerRuntimeNativeOriginIndexEntry[] = [];
  let byteOffset = 0;
  for (const [frameSequence, frame] of frames.entries()) {
    const bytes = Buffer.from(`${JSON.stringify(frame.record)}\n`);
    chunks.push(bytes);
    entries.push(
      WorkerRuntimeNativeOriginIndexEntrySchema.parse({
        adapterVersion: '0.153.4',
        byteLength: bytes.byteLength,
        byteOffset,
        eventKind: frame.record.type,
        frameSequence,
        frameSha256: turnRuntimeSha256(bytes),
        lineage,
        ...frame.origin,
        parseStatus: 'parsed',
        runtimeFamily: 'codex',
        schemaVersion: 1,
        streamRef,
      })
    );
    byteOffset += bytes.byteLength;
  }
  const bytes = Buffer.concat(chunks);
  return {
    bytes,
    entries,
    manifest: {
      bytes: bytes.byteLength,
      captureStatus: 'complete',
      frameCount: frames.length,
      sha256: turnRuntimeSha256(bytes),
      sourceKind,
      stableTerminal: true,
      streamRef,
    },
  };
}

/**
 * Builds pinned Codex session metadata for a root or child runtime thread.
 *
 * @param threadId Native thread id.
 * @param parentThreadId Native parent id for a child thread.
 * @returns One Codex rollout session metadata record.
 */
function turnRuntimeSessionMeta(
  threadId: string,
  parentThreadId?: string
): Record<string, unknown> {
  return {
    payload: {
      cwd: '/private/runtime-provenance',
      id: threadId,
      originator: 'codex_exec',
      ...(parentThreadId ? { parent_thread_id: parentThreadId } : {}),
      session_id: TURN_NATIVE_SESSION_ID,
      source: parentThreadId
        ? {
            subagent: {
              thread_spawn: {
                agent_nickname: 'Curie',
                agent_role: 'researcher',
                depth: 1,
                parent_thread_id: parentThreadId,
              },
            },
          }
        : 'exec',
      timestamp: '2026-07-13T00:00:00.000Z',
    },
    timestamp: '2026-07-13T00:00:00.000Z',
    type: 'session_meta',
  };
}

/** Builds authoritative runtime provenance lineage from a materialized AEP. */
function turnRuntimeLineage(environmentPackage: AgentEnvironmentPackage): WorkerLineage {
  return {
    launchId: environmentPackage.scope.launchId,
    packageSnapshotId: environmentPackage.snapshotId,
    requestId: environmentPackage.scope.requestId ?? null,
    threadId: environmentPackage.scope.threadId,
    turnId: environmentPackage.scope.turnId,
    workspaceId: environmentPackage.scope.workspaceId,
  };
}

/** Returns a fake backend that also owns a private Harness interrupt channel. */
function interruptibleBackend() {
  return Object.assign(new FakeWorkerGovernanceBackend(), {
    interruptTurn: vi.fn(async (_packageSnapshotId: string) => undefined),
  });
}

/** Computes one canonical prefixed SHA-256 digest. */
function turnRuntimeSha256(bytes: Uint8Array): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

class FakeWorkerGovernanceBackend implements WorkerGovernanceBackend {
  public readonly id = 'nanohost';
  /** Runs the real delivery callback after preparation, before the modeled process may launch. */
  public async prepareLaunch(
    _materialization: Parameters<WorkerGovernanceBackend['prepareLaunch']>[0],
    _workspace: Parameters<WorkerGovernanceBackend['prepareLaunch']>[1],
    deliver?: Parameters<WorkerGovernanceBackend['prepareLaunch']>[2]
  ): Promise<void> {
    await deliver?.();
  }
  /** Inspection reports only this double's exact accepted operation. */
  public async inspect(input: import('./execution-backend.js').ExecutionBackendCorrelation) {
    return {
      ...input,
      disposition: 'accepted' as const,
      execution: 'terminal' as const,
      fenceRef: null,
      outcomeRef: null,
    };
  }
  /** Cancellation acknowledges the same identity without proving a physical fence. */
  public async cancel(input: import('./execution-backend.js').ExecutionBackendCorrelation) {
    return {
      ...input,
      disposition: 'accepted' as const,
      execution: 'unknown' as const,
      fenceRef: null,
      outcomeRef: null,
    };
  }
  /** Releases only after all real Core closeout barriers reached this external double. */
  public async release(input: Parameters<WorkerGovernanceBackend['release']>[0]) {
    expect(Object.values(input.proof)).toEqual([true, true, true, true, true, true]);
    const { proof: _proof, ...correlation } = input;
    return {
      ...correlation,
      state: 'released' as const,
      fenceRef: `fixture-fence:${input.attemptId}`,
    };
  }
  public readonly calls: string[] = [];
  /** Candidate reply; private comparison evidence never includes echoed route plaintext. */
  public assistantText = 'Governed worker completed the task.';
  public artifactCollectionInvalid = false;
  public artifactRecoveryRequired = false;
  public failTeardown = false;
  public teardownFailuresRemaining = 0;
  public lastContext: Parameters<WorkerGovernanceBackend['materialize']>[1] | null = null;
  public lastPackage: AgentEnvironmentPackage | null = null;
  /** Private comparison evidence acquired only after admitted file delivery. */
  public readonly fileCredentialCheckValues: string[] = [];
  /** Private comparison evidence acquired only through governed Provider delivery. */
  public readonly providerCredentialCheckValues: string[] = [];
  /** Optional canonical event transcript factory used by reconciliation tests. */
  public eventsJsonlFactory:
    | ((environmentPackage: AgentEnvironmentPackage) => string | Promise<string>)
    | null = null;
  public runtimeProvenanceFactory:
    | ((
        environmentPackage: AgentEnvironmentPackage
      ) => NonNullable<WorkerTranscriptPayload['runtimeProvenance']>)
    | null = null;
  private readonly capabilities: string[];
  private readonly materializationStatus:
    | WorkerGovernanceMaterializationRecord['backendStatus']
    | undefined;
  /** Optional sandbox id distinct from package lineage. */
  private readonly sandboxName: string | undefined;

  public constructor(
    options: {
      capabilities?: string[];
      materializationStatus?: WorkerGovernanceMaterializationRecord['backendStatus'];
      /** Product-safe sandbox name returned by materialization. */
      sandboxName?: string;
    } = {}
  ) {
    this.capabilities = options.capabilities ?? ['container', 'transcript-sink', 'worker-control'];
    this.materializationStatus = options.materializationStatus ?? {
      gatewayEndpoint: null,
      gatewayName: 'openshell',
      health: 'ready',
      version: '0.0.63',
    };
    this.sandboxName = options.sandboxName;
  }

  public async describeCapabilities(): Promise<WorkerGovernanceBackendCapabilities> {
    return {
      capabilities: this.capabilities,
      dynamicCapabilities: [],
      kind: 'openshell',
      version: '0.0.63',
    };
  }

  public async validatePackage(): Promise<AgentEnvironmentValidationDiagnostic[]> {
    return [];
  }

  public planSession(environmentPackage: AgentEnvironmentPackage) {
    return {
      launchId: environmentPackage.scope.launchId,
      backendKind: 'openshell' as const,
      backendSessionId: this.sandboxName ?? testEntityId('sbxi', environmentPackage.scope.launchId),
      deploymentId: 'deployment_fake_executor',
      packageSnapshotId: environmentPackage.snapshotId,
      runtimeTargetId: 'runtime-target-test',
      stagingDirectoryRef: `server/runtime/worker-backend-sessions/${environmentPackage.snapshotId}`,
      transientProviderInstanceId: null,
    };
  }

  /** Cleans one exact fake physical session. */
  public async cleanupSession(): Promise<void> {
    this.calls.push('cleanupSession');

    if (this.teardownFailuresRemaining > 0) {
      this.teardownFailuresRemaining -= 1;
      throw new Error('teardown failed');
    }

    if (this.failTeardown) {
      throw new Error('teardown failed');
    }
  }

  public async materialize(
    environmentPackage: AgentEnvironmentPackage,
    context?: Parameters<WorkerGovernanceBackend['materialize']>[1]
  ): Promise<WorkerGovernanceMaterializationRecord> {
    await context?.beforeMaterialization?.();
    this.calls.push('materialize');
    this.lastContext = context ?? null;
    this.lastPackage = environmentPackage;

    return {
      retainedStorage: {
        attachmentGeneration: 1,
        storageRef: 'wst_00000000-0000-7ac8-9f6c-13552db6aa87',
        workSlotRef: workerStorageDefaultWorkSlotRef(
          environmentPackage.scope.workspaceId,
          environmentPackage.scope.threadId
        ),
      },
      backendKind: 'openshell',
      command: {
        argv: environmentPackage.runtime.command.argv,
        workingDirectory: environmentPackage.runtime.command.workingDirectory,
      },
      controlMode: environmentPackage.control.mode,
      packageId: environmentPackage.packageId,
      packageSnapshotId: environmentPackage.snapshotId,
      requiredCapabilities: environmentPackage.backend.requiredCapabilities,
      ...(this.materializationStatus ? { backendStatus: this.materializationStatus } : {}),
      sandbox: {
        name: this.sandboxName ?? testEntityId('sbxi', environmentPackage.scope.launchId),
        source: 'openkit/worker-codex:dev',
        state: 'created' as const,
      },
      workspaceInputs: environmentPackage.workspace.inputs.map((input) => ({
        access: input.access,
        id: input.id,
        kind: input.kind,
        target: sessionWorkspaceInputTarget(environmentPackage, input.id),
      })),
    };
  }

  /** Reads only the exact references actually prepared for this fake placement. */
  public readProviderCredentialBinding(
    packageSnapshotId: string,
    planId: string,
    receiptId: string
  ) {
    if (this.lastPackage?.snapshotId !== packageSnapshotId) return undefined;
    return (this.lastContext?.providerCredentials ?? [])
      .map((value) => WorkerProviderCredentialBindingSchema.parse(value))
      .find((value) => value.planId === planId && value.receiptId === receiptId);
  }

  /** Models only the external protected sink; the real Vault operation owns permission and receipt. */
  public async deliverProviderCredentialBinding(
    packageSnapshotId: string,
    planId: string,
    receiptId: string,
    credentialValue: string,
    materialVersion: number,
    recheckAuthority: () => Promise<void>
  ): Promise<WorkerProviderProtectionProof> {
    await recheckAuthority();
    const binding = this.readProviderCredentialBinding(packageSnapshotId, planId, receiptId);
    if (!binding || binding.materialVersion !== materialVersion)
      throw new Error('Original admitted Provider supply is unavailable.');
    this.calls.push('deliverProviderCredentialBinding');
    this.providerCredentialCheckValues.push(credentialValue);
    const digest = createHash('sha256').update(JSON.stringify(binding.accessShape)).digest('hex');
    return {
      declarationId: binding.declarationId,
      grantId: binding.grantId,
      planId,
      receiptId,
      vaultReferenceId: binding.vaultReferenceId,
      materialVersion,
      mappingVersion: 1,
      openshellRelease: '0.1.10',
      profileDigest: digest,
      expectedPolicyDigest: digest,
      observedPolicyDigest: digest,
      placeholderOnly: true,
      exposure: 'sandbox-provider',
    };
  }

  /** Realizes reference-only file supply after the same admitted authority readback. */
  public async deliverCredentialBinding(
    packageSnapshotId: string,
    planId: string,
    receiptId: string,
    credentialValue: string,
    materialVersion: number,
    recheckAuthority: () => Promise<void>
  ) {
    await recheckAuthority();
    const supplied = this.lastContext?.runtimeFileCredentials?.find(
      (item) => item.planId === planId && item.receiptId === receiptId
    );
    expect(this.lastPackage?.snapshotId === packageSnapshotId).toBe(true);
    expect(supplied?.materialVersion === materialVersion).toBe(true);
    if (!supplied) throw new Error('Admitted private file supply missing.');
    this.fileCredentialCheckValues.push(credentialValue);
    return {
      declarationId: supplied.declarationId,
      planId,
      receiptId,
      materialVersion,
      access: 'read-only' as const,
      realizedProtection: {
        ephemeral: true as const,
        outsideRetainedStorage: true as const,
        excludedFromCapture: true as const,
        excludedFromExport: true as const,
      },
    };
  }

  public async submit(input: Parameters<WorkerGovernanceBackend['submit']>[0]) {
    this.calls.push('submit');
    return {
      ...input,
      disposition: 'accepted' as const,
      execution: 'pending' as const,
      fenceRef: null,
      outcomeRef: null,
      credentialReceipts: input.credentialBindings?.map((binding) => ({
        declarationId: binding.declarationId,
        planId: binding.planId,
        receiptId: binding.receiptId,
        materialVersion: binding.material.version,
        access: binding.access,
        realizedProtection: binding.requiredProtection,
      })),
    };
  }

  public async update(): Promise<AgentEnvironmentValidationDiagnostic[]> {
    return [];
  }

  public async collectEvidence(): Promise<WorkerGovernanceEvidenceRecord[]> {
    this.calls.push('collectEvidence');

    return [];
  }

  public async collectTranscript(): Promise<WorkerTranscriptPayload> {
    this.calls.push('collectTranscript');

    if (this.artifactCollectionInvalid) {
      throw Object.assign(new Error('Invalid Worker Artifact collection.'), {
        code: WORKER_ARTIFACT_COLLECTION_INVALID,
      });
    }
    if (this.artifactRecoveryRequired) {
      throw Object.assign(new Error('Restored Worker Artifact collection requires recovery.'), {
        code: WORKER_ARTIFACT_RECOVERY_REQUIRED,
      });
    }

    if (!this.lastPackage) {
      throw new Error('Package was not materialized.');
    }

    return {
      credentialCheckValues: {
        sensitiveValues: [
          ...this.providerCredentialCheckValues,
          ...(this.lastContext?.runtimeEnvCredentials ?? []).map((item) => item.credentialValue),
          ...this.fileCredentialCheckValues,
          ...(this.lastContext?.sandboxBindingRef ? [this.lastContext.sandboxBindingRef] : []),
        ],
        loopbackDigests: [
          createHash('sha256').update('a'.repeat(43)).digest('hex'),
          createHash('sha256').update('b'.repeat(43)).digest('hex'),
        ],
        routeTokenHashes: {
          workerControl: createHash('sha256').update(Buffer.alloc(32, 17)).digest('hex'),
          inference: createHash('sha256').update(Buffer.alloc(32, 34)).digest('hex'),
          capability: createHash('sha256').update(Buffer.alloc(32, 51)).digest('hex'),
        },
      },
      ...(this.eventsJsonlFactory
        ? { eventsJsonl: await this.eventsJsonlFactory(this.lastPackage) }
        : {}),
      itemsJsonl: `${JSON.stringify({
        schemaVersion: 1,
        kind: 'item',
        lineage: {
          workspaceId: this.lastPackage.scope.workspaceId,
          threadId: this.lastPackage.scope.threadId,
          turnId: this.lastPackage.scope.turnId,
          launchId: this.lastPackage.scope.launchId,
          packageSnapshotId: this.lastPackage.snapshotId,
          requestId: this.lastPackage.scope.requestId,
        },
        sequence: 1,
        item: {
          type: 'assistant-message',
          status: 'completed',
          text: this.assistantText,
        },
      })}\n`,
      ...(this.runtimeProvenanceFactory
        ? { runtimeProvenance: this.runtimeProvenanceFactory(this.lastPackage) }
        : {}),
    };
  }

  public async collectWorkspaceChanges(): Promise<WorkerGovernanceWorkspaceChangeRecord[]> {
    this.calls.push('collectWorkspaceChanges');

    if (!this.lastPackage) {
      throw new Error('Package was not materialized.');
    }

    return [];
  }
}

/**
 * Reads the planned slot target for a package workspace input.
 *
 * @param environmentPackage Package carrying the OpenKit session workspace extension.
 * @param inputId Workspace input id.
 * @returns Worker-visible materialized target path.
 */
function sessionWorkspaceInputTarget(
  environmentPackage: AgentEnvironmentPackage,
  inputId: string
): string {
  const openkit = environmentPackage.extensions.openkit as
    | {
        sessionWorkspace?: {
          layout: { slots: Array<{ id: string; path: string }> };
          materialization: { inputs: Array<{ inputId: string; slotId: string }> };
        };
      }
    | undefined;
  const slotId = openkit?.sessionWorkspace?.materialization.inputs.find(
    (input) => input.inputId === inputId
  )?.slotId;
  const path = openkit?.sessionWorkspace?.layout.slots.find((slot) => slot.id === slotId)?.path;

  if (!path) {
    throw new Error(`session workspace target missing for input: ${inputId}`);
  }

  return path;
}

// This fixture supplies confirmed image evidence; the production resolver and subject checks still run.
vi.mock('../runtime/agent-environment.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../runtime/agent-environment.js')>();
  const { withTestPreparedNativeEnvironment } = await import(
    '../test-support/native-environment.js'
  );
  return withTestPreparedNativeEnvironment(actual);
});

// Independent acceptance: ENGINEER EMPHASIS requires the existing fake placement, not a new harness.
describe('credential carrier neutral placement acceptance', () => {
  it.each([
    'exact',
    'missing',
    'policy-deny',
    'rotated-before-deliver',
    'revoked-before-receipt',
  ] as const)(
    'accepts a static file only with exact actual-protection evidence (%s)',
    async (fault) => {
      const fixture = await createWorkerContextExecutorFixture(`carrier-neutral-${fault}`, {
        attemptAdmittedAt: '2026-07-15T00:00:01.000Z',
      });
      const timestamp = '2026-07-15T00:00:03.000Z';
      let deliveryGateCalls = 0;
      let deliveryGateSettled = false;
      let resolveCountAtGate: number | undefined;
      const interception = new PolicyInterception({
        id: 'synthetic-delivery-deny',
        version: `sha256:${'1'.repeat(64)}`,
        invoke: async ({ proposal }) => {
          deliveryGateCalls += 1;
          resolveCountAtGate = resolveMaterial.mock.calls.length;
          expect(proposal.operation === 'vault.binding-deliver').toBe(true);
          expect(JSON.stringify(proposal).includes(material)).toBe(false);
          if (fault === 'rotated-before-deliver') {
            const rotated = vault
              .backend()
              .rotate({ referenceId, material: randomUUID() + randomUUID() });
            await advanceActiveVaultReferenceVersion(fixture.coreDb, {
              expectedWriterGeneration: 0,
              referenceId,
              currentVersion: rotated.currentVersion,
              now: () => timestamp,
            });
          }
          deliveryGateSettled = true;
          return { decision: fault === 'policy-deny' ? 'deny' : 'allow' };
        },
      });
      let readConfiguration = () => loadRuntimeConfig(fixture.coreDb.dataRoot);
      const material = randomUUID() + randomUUID();
      const targetPath = `/sandbox/${randomUUID()}`;
      const referenceId = testEntityId('vault', randomUUID());
      const grantId = testEntityId('grant', randomUUID());
      const vault = createVaultUnlockState({
        backendKind: 'encrypted-file',
        storeDir: join(fixture.coreDb.dataRoot, 'vault'),
      });
      vault.unlock({
        masterKey: Buffer.from(
          (randomUUID() + randomUUID()).replaceAll('-', '').slice(0, 64),
          'hex'
        ),
      });
      vault.backend().store({ referenceId, material, metadata: { ownerScope: 'server' } });
      await createVaultReference(fixture.coreDb, {
        referenceId,
        ownerScope: 'server',
        displayName: 'Synthetic static file',
        secretKind: 'opaque',
        backendKind: 'encrypted-file',
        backendLocator: `encrypted-file://server/vault/${referenceId}`,
        now: () => timestamp,
      });
      await createVaultGrant(fixture.coreDb, {
        grantId,
        vaultReferenceId: referenceId,
        ownerScope: 'server',
        lifetime: 'launch',
        targetLaunchId: fixture.launchId,
        allowedInjectionPaths: ['runtime-file'],
        now: () => timestamp,
      });
      const resolveMaterial = vi.spyOn(vault.backend(), 'resolve');
      if (fault === 'policy-deny' || fault === 'rotated-before-deliver') {
        const workspaceId = workspaceIdForOwner(fixture.turn.owner);
        const userId = LOCAL_USER_ID;
        const personal = await fixture.store.ensureQuickChatWorkspace(userId);
        const reviewThread = await fixture.store.createThread(
          personal.id,
          'Delivery Policy review',
          allocateEntityId('th'),
          'administration',
          { visibility: 'private', privateOwnerUserId: userId }
        );
        const reviewTurn = await fixture.store.createTurn(
          personal.id,
          reviewThread.id,
          'Deny this delivery before any material resolution.',
          { kind: 'user', id: userId },
          null
        );
        mkdirSync(join(fixture.coreDb.dataRoot, 'config'), { recursive: true });
        const configFile = join(fixture.coreDb.dataRoot, 'config/server.jsonc');
        if (!existsSync(configFile))
          writeFileSync(configFile, JSON.stringify({ schemaVersion: 1 }));
        const manager = createRuntimeConfigManager({ dataRoot: fixture.coreDb.dataRoot });
        const files = new RuntimeConfigFileService({
          dataRoot: fixture.coreDb.dataRoot,
          userId,
          workspaceIds: [workspaceId, personal.id],
          runtimeConfigManager: manager,
          readRuntimeConfigStatus: () => manager.status(),
        });
        const handles: ReturnType<typeof createTestWorkspaceDb>[] = [];
        try {
          const configuration = createAdministrationConfiguration({
            actor: { kind: 'local', userId },
            coreDb: fixture.coreDb,
            store: fixture.store,
            files,
            runtimeConfig: () => manager.current(),
            reload: async () => await manager.reload({ mode: 'safe', dryRun: false }),
            repositoryWorkspaceDb: (id) => {
              const db = createTestWorkspaceDb(fixture.coreDb.dataRoot, id);
              handles.push(db);
              return db;
            },
            inflightCommands: new WeakMap(),
          });
          const principal = { kind: 'human' as const, id: userId };
          const anchor = {
            owner: { kind: 'workspace' as const, workspaceId },
            kind: 'workspace',
            id: workspaceId,
          };
          const scope = {
            subjects: [principal],
            actions: ['vault.use'],
            resources: [{ kind: 'container' as const, container: anchor }],
          };
          const proposed = await configuration.propose(
            {
              targetFamily: 'policy',
              targetId: 'server',
              expectedRevision: files.readFile('server.jsonc').file.revision!,
              changes: {
                rationale: 'Deny default delivery before private material resolution.',
                proposed: {
                  schemaVersion: 1,
                  statements: [
                    {
                      id: 'synthetic-delivery-deny',
                      kind: 'binding',
                      author: principal,
                      authority: { kind: 'human', userId },
                      authoredAt: new Date().toISOString(),
                      state: 'active',
                      scope,
                      lifetime: { anchor },
                      operation: 'vault.binding-deliver',
                      stage: 'decide',
                      mode: 'gate',
                      participant: {
                        kind: 'deterministic',
                        id: 'synthetic-delivery-deny',
                        version: `sha256:${'1'.repeat(64)}`,
                      },
                      inputDisclosure: scope,
                      order: 0,
                      timeoutMs: 5000,
                      failure: 'error',
                      circuit: { failures: 1, recoveryAfterMs: 60000 },
                    },
                  ],
                },
              },
            },
            { threadId: reviewThread.id, turnId: reviewTurn.id, requestId: randomUUID() }
          );
          const applied = await configuration.apply({
            requestId: randomUUID(),
            candidate: proposed.candidate,
            confirmation: proposed.confirmation,
          });
          expect(
            applied.persisted && applied.reload === 'applied',
            'real default-delivery denial was not activated'
          ).toBe(true);
          readConfiguration = () => manager.current();
        } finally {
          for (const db of handles) closeTestCoreDb(db);
        }
      }
      let delivered = false;
      let deliveredOriginal = false;
      const backend = Object.assign(new FakeWorkerGovernanceBackend(), {
        async deliverCredentialBinding(
          packageSnapshotId: string,
          planId: string,
          receiptId: string,
          credentialValue: string,
          materialVersion: number,
          recheckAuthority: () => Promise<void>
        ) {
          await recheckAuthority();
          expect(listVaultInjectionReceipts(fixture.coreDb).length).toBe(0);
          const supplied = backend.lastContext?.runtimeFileCredentials?.[0];
          expect(
            credentialValue === material,
            'private delivery lost the exact original material'
          ).toBe(true);
          expect(
            materialVersion === supplied?.materialVersion && materialVersion === 1,
            'private delivery lost the exact admitted material generation'
          ).toBe(true);
          expect(
            supplied !== undefined && !Object.hasOwn(supplied, 'credentialValue'),
            'preparation carried material before deciding Policy'
          ).toBe(true);
          expect(
            JSON.stringify(backend.lastContext).includes(material),
            'preparation context contains material'
          ).toBe(false);
          expect(backend.lastPackage?.snapshotId === packageSnapshotId).toBe(true);
          expect(supplied?.planId === planId && supplied?.receiptId === receiptId).toBe(true);
          if (!supplied) throw new Error('Admitted private file supply missing.');
          backend.fileCredentialCheckValues.push(credentialValue);
          deliveredOriginal = credentialValue === material && materialVersion === 1;
          delivered = true;
          return {
            declarationId: supplied.declarationId,
            planId,
            receiptId,
            materialVersion: supplied.materialVersion,
            access: 'read-only' as const,
            realizedProtection: {
              ephemeral: true as const,
              outsideRetainedStorage: true as const,
              excludedFromCapture: true as const,
              excludedFromExport: true as const,
            },
          };
        },
      });
      const submit = backend.submit.bind(backend);
      let crossedSubmission = false;
      let returnedEvidence = false;
      const submission = vi.spyOn(backend, 'submit').mockImplementation(async (input) => {
        crossedSubmission = true;
        expect(delivered, 'submission preceded ordinary Vault delivery').toBe(true);
        expect(
          listVaultInjectionReceipts(fixture.coreDb).length,
          'receipt preceded placement proof'
        ).toBe(0);
        const binding = input.credentialBindings?.[0];
        expect(input.credentialBindings?.length, 'neutral admitted supply missing').toBe(1);
        expect(binding !== undefined).toBe(true);
        if (!binding) throw new Error('Neutral binding was not submitted.');
        expect(
          binding.material.referenceId === referenceId &&
            binding.material.version === 1 &&
            binding.material.format === 'utf8'
        ).toBe(true);
        expect(
          binding.target.kind === 'file' &&
            binding.target.path === targetPath &&
            binding.access === 'read-only'
        ).toBe(true);
        expect(binding.requiredProtection).toEqual({
          ephemeral: true,
          outsideRetainedStorage: true,
          excludedFromCapture: true,
          excludedFromExport: true,
        });
        expect(
          JSON.stringify(input).includes(material),
          'material entered reference-only submission'
        ).toBe(false);
        expect(deliveredOriginal, 'private supply lost the admitted original').toBe(true);
        expect(
          /nanohost|openshell|tmpfs|mountflags|driver_?config|epochroot|epoch_root/i.test(
            JSON.stringify(binding)
          ),
          'neutral credential binding contains native realization details'
        ).toBe(false);
        const realizedProtection: Record<string, unknown> = {
          ephemeral: true,
          outsideRetainedStorage: true,
          excludedFromCapture: true,
          excludedFromExport: true,
        };
        const proof: Record<string, unknown> = {
          declarationId: binding.declarationId,
          planId: binding.planId,
          receiptId: binding.receiptId,
          materialVersion: 1,
          access: 'read-only',
          realizedProtection,
        };
        const evidence = fault === 'missing' ? undefined : [proof];
        const observation = await submit(input);
        returnedEvidence = true;
        return {
          ...observation,
          credentialReceipts: evidence as unknown as
            | import('@openkit/config-schema').WorkerCredentialReceipt[]
            | undefined,
        };
      });
      const executor = await createAdmittedModeledWorkerExecutor(
        {
          fileAdmission: new FileStorageAdmission(fixture.coreDb.dataRoot, () => 0n),
          backend,
          coreDb: fixture.coreDb,
          policyInterception: () => interception,
          readRuntimeConfig: () => readConfiguration(),
          createLaunchId: () => fixture.launchId,
          environmentBackend: { kind: 'openshell' },
          now: () => timestamp,
          vaultBackend: () => vault.backend(),
        },
        fault === 'exact'
      );
      const agentSetup = createTestAgentSetup({
        credentialDeclarations: [
          { id: 'static_file', vaultGrantId: grantId, visibility: 'runtime-file', targetPath },
        ],
      });
      await admitTestNativeEnvironmentForRoot(fixture.coreDb, agentSetup.manifest);
      const nativeClient = getControlStoreWorkerClient();
      const nativeVault = nativeClient.vault.bind(nativeClient);
      let revokedAtReceipt = false;
      // Cross after submit and its Main currentness check, then use the real native revocation owner.
      const receiptStage =
        fault === 'revoked-before-receipt'
          ? vi.spyOn(nativeClient, 'vault').mockImplementation((async (
              db,
              kind,
              record,
              beforeSubmit
            ) => {
              if (kind === 'receipt-create' && !revokedAtReceipt) {
                revokedAtReceipt = true;
                expect(delivered && crossedSubmission && returnedEvidence).toBe(true);
                expect(listVaultInjectionReceipts(fixture.coreDb)).toEqual([]);
                await revokeVaultGrant(fixture.coreDb, { grantId });
              }
              return nativeVault(db, kind, record, beforeSubmit);
            }) as typeof nativeClient.vault)
          : undefined;
      try {
        let failed = false;
        await executor
          .startTurn(fixture.store, fixture.turn.id, fixture.workerRequest, {
            attemptId: testEntityId('attempt', `lease_${fixture.turn.id}`),
            launchId: fixture.launchId,
            agentSetup,
            requestId: fixture.requestId,
            sandboxBindingRef: fixture.sandboxBindingRef,
            triggerActor: fixture.turn.triggerActor,
            workspaceRoots: [],
          })
          .catch(() => {
            failed = true;
          });
        if (fault === 'rotated-before-deliver') {
          expect(
            deliveryGateCalls === 1 && deliveryGateSettled,
            'version changed before reaching the actual deciding gate'
          ).toBe(true);
          expect(
            failed && !delivered && !crossedSubmission && !returnedEvidence,
            'rotated initial generation reached placement'
          ).toBe(true);
          expect(resolveCountAtGate).toBe(0);
          expect(
            resolveMaterial,
            'rotated initial generation resolved material'
          ).not.toHaveBeenCalled();
          expect(listVaultInjectionReceipts(fixture.coreDb)).toEqual([]);
          expect(listVaultUseRecords(fixture.coreDb)).toEqual([]);
          const workspaceId = workspaceIdForOwner(fixture.turn.owner);
          const db = createTestWorkspaceDb(fixture.coreDb.dataRoot, workspaceId);
          try {
            const decision = listExportableWorkspacePermissionDecisions(db, workspaceId).find(
              (row) =>
                row.mediation?.operation === 'vault.binding-deliver' &&
                row.mediation.role === 'final'
            );
            // Policy / Commit Semantics records failed currentness as evaluation error.
            // The exact admitted generation changed while the deciding participant awaited.
            expect(decision).toMatchObject({ result: 'error', reasonCode: 'evaluation_error' });
            expect(decision?.mediation?.kernel).toMatchObject({ effect: 'allow' });
            expect(decision?.mediation?.consumedStatements).toEqual([]);
            expect(
              listWorkspaceAuditEvents(db, workspaceId).some(
                (event) => event.id === decision?.auditEventId
              ),
              'failed-currentness delivery lost linked Audit'
            ).toBe(true);
          } finally {
            closeTestCoreDb(db);
          }
          return;
        }
        if (fault === 'policy-deny') {
          expect(
            deliveryGateCalls === 1 && deliveryGateSettled,
            'default delivery did not settle the actual deciding participant'
          ).toBe(true);
          const db = createTestWorkspaceDb(
            fixture.coreDb.dataRoot,
            workspaceIdForOwner(fixture.turn.owner)
          );
          try {
            const decision = listExportableWorkspacePermissionDecisions(
              db,
              workspaceIdForOwner(fixture.turn.owner)
            ).find(
              (row) =>
                row.mediation?.operation === 'vault.binding-deliver' &&
                row.mediation.role === 'final'
            );
            expect(
              decision?.result === (fault === 'policy-deny' ? 'deny' : 'allow') &&
                decision.mediation?.kernel?.effect === 'allow',
              'assessment was not combined with the actual final Kernel'
            ).toBe(true);
            expect(
              listWorkspaceAuditEvents(db, workspaceIdForOwner(fixture.turn.owner)).some(
                (event) => event.id === decision?.auditEventId
              ),
              'deciding delivery lost linked Audit'
            ).toBe(true);
          } finally {
            closeTestCoreDb(db);
          }
          expect(failed, 'refused delivery admitted launch').toBe(true);
          expect(resolveCountAtGate, 'material was resolved before deciding Policy').toBe(0);
          expect(resolveMaterial, 'refused delivery resolved material').not.toHaveBeenCalled();
          expect(
            delivered || crossedSubmission || returnedEvidence,
            'refused delivery reached placement'
          ).toBe(false);
          expect(listVaultInjectionReceipts(fixture.coreDb).length).toBe(0);
          expect(
            listVaultUseRecords(fixture.coreDb).length,
            'refused preparation used Vault material'
          ).toBe(0);
          return;
        }
        expect(crossedSubmission, 'test never reached placement protection attestation').toBe(true);
        expect(returnedEvidence, 'fixture failed before the intended protection result').toBe(true);
        const receipts = listVaultInjectionReceipts(fixture.coreDb);
        if (fault === 'revoked-before-receipt') {
          expect(
            revokedAtReceipt,
            'test did not cross the separate native session receipt stage'
          ).toBe(true);
          expect(getVaultGrant(fixture.coreDb, grantId)?.status).toBe('revoked');
          expect(
            listVaultInjectionPlans(fixture.coreDb).every((plan) => plan.status === 'revoked')
          ).toBe(true);
          expect(resolveMaterial).toHaveBeenCalledTimes(1);
          expect(backend.calls.filter((call) => call === 'submit')).toHaveLength(1);
        }
        expect(failed, 'placement protection did not control Core acceptance').toBe(
          fault !== 'exact'
        );
        expect(receipts.length).toBe(fault === 'exact' ? 1 : 0);
        if (fault === 'exact') {
          const proof: unknown = JSON.parse(receipts[0]!.backendSummary);
          expect(
            typeof proof === 'object' && proof !== null && 'realizedProtection' in proof,
            'durable receipt lost actual protection'
          ).toBe(true);
        }
        const retained = [
          backend.lastPackage?.credentials,
          listVaultInjectionPlans(fixture.coreDb),
          receipts,
          listVaultUseRecords(fixture.coreDb),
        ];
        expect(
          JSON.stringify(retained).includes(material),
          'material entered retained credential evidence'
        ).toBe(false);
        expect(
          /nanohost|openshell|tmpfs|mountflags|driver_?config|epochroot|epoch_root/i.test(
            JSON.stringify(retained)
          ),
          'retained credential contract depends on a native realization'
        ).toBe(false);
      } finally {
        receiptStage?.mockRestore();
        submission.mockRestore();
        resolveMaterial.mockRestore();
        vault.lock();
        fixture.coreDb.sqlite.close();
      }
    }
  );
});
// A receipt for one still-active grant must retain the complete original session admission.
it.each(['unchanged', 'other-grant-revoked'] as const)(
  'retains complete session declaration admission after submit (%s)',
  async (change) => {
    const timestamp = '2026-07-15T00:00:03.000Z';
    const fixture = await createWorkerContextExecutorFixture(
      'carrier-session-complete-declarations',
      { attemptAdmittedAt: timestamp }
    );
    const vault = createVaultUnlockState({
      backendKind: 'encrypted-file',
      storeDir: join(fixture.coreDb.dataRoot, 'vault'),
    });
    vault.unlock({
      masterKey: Buffer.from((randomUUID() + randomUUID()).replaceAll('-', '').slice(0, 64), 'hex'),
    });
    const credentials = [0, 1].map((index) => ({
      declarationId: `static_${index}`,
      grantId: testEntityId('grant', randomUUID()),
      referenceId: testEntityId('vault', randomUUID()),
      material: randomUUID() + randomUUID(),
      targetPath: `/sandbox/synthetic-session-${index}`,
    }));
    const interception = new PolicyInterception();
    let submitted = false;
    let attemptedReceiptGrant: string | undefined;
    const nativeClient = getControlStoreWorkerClient();
    const nativeVault = nativeClient.vault.bind(nativeClient);
    const resolveMaterial = vi.spyOn(vault.backend(), 'resolve');
    const backend = Object.assign(new FakeWorkerGovernanceBackend(), {
      async deliverCredentialBinding(
        packageSnapshotId: string,
        planId: string,
        receiptId: string,
        credentialValue: string,
        materialVersion: number,
        recheckAuthority: () => Promise<void>
      ) {
        await recheckAuthority();
        const prepared = backend.lastContext?.runtimeFileCredentials?.find(
          (row) => row.receiptId === receiptId
        );
        const credential = credentials.find((row) => row.grantId === prepared?.grantId);
        expect(backend.lastPackage?.snapshotId).toBe(packageSnapshotId);
        expect(prepared?.planId).toBe(planId);
        expect(credential).toBeDefined();
        expect(credentialValue).toBe(credential!.material);
        expect(materialVersion).toBe(1);
        expect(listVaultInjectionReceipts(fixture.coreDb)).toEqual([]);
        backend.fileCredentialCheckValues.push(credentialValue);
        return {
          declarationId: credential!.declarationId,
          planId,
          receiptId,
          materialVersion,
          access: 'read-only' as const,
          realizedProtection: {
            ephemeral: true as const,
            outsideRetainedStorage: true as const,
            excludedFromCapture: true as const,
            excludedFromExport: true as const,
          },
        };
      },
    });
    const submit = backend.submit.bind(backend);
    const submission = vi.spyOn(backend, 'submit').mockImplementation(async (input) => {
      expect(input.credentialBindings).toHaveLength(2);
      expect(backend.fileCredentialCheckValues).toHaveLength(2);
      const observation = await submit(input);
      submitted = true;
      return {
        ...observation,
        credentialReceipts: input.credentialBindings!.map((binding) => ({
          declarationId: binding.declarationId,
          planId: binding.planId,
          receiptId: binding.receiptId,
          materialVersion: binding.material.version,
          access: 'read-only' as const,
          realizedProtection: binding.requiredProtection,
        })),
      };
    });
    const receiptStage = vi.spyOn(nativeClient, 'vault').mockImplementation((async (
      db,
      kind,
      record,
      beforeSubmit
    ) => {
      if (kind === 'receipt-create' && attemptedReceiptGrant === undefined) {
        expect(submitted, 'fault occurred before the completed session-open effect').toBe(true);
        attemptedReceiptGrant = (record as { grantId: string }).grantId;
        expect(attemptedReceiptGrant).toBe(credentials[0]!.grantId);
        // The receipt's own grant remains active; only the other original declaration loses authority.
        if (change === 'other-grant-revoked')
          await revokeVaultGrant(fixture.coreDb, { grantId: credentials[1]!.grantId });
      }
      return nativeVault(db, kind, record, beforeSubmit);
    }) as typeof nativeClient.vault);
    try {
      for (const credential of credentials) {
        vault.backend().store({
          referenceId: credential.referenceId,
          material: credential.material,
          metadata: { ownerScope: 'server' },
        });
        await createVaultReference(fixture.coreDb, {
          referenceId: credential.referenceId,
          ownerScope: 'server',
          displayName: 'Synthetic multi-declaration file',
          secretKind: 'opaque',
          backendKind: 'encrypted-file',
          backendLocator: `encrypted-file://server/vault/${credential.referenceId}`,
          now: () => timestamp,
        });
        await createVaultGrant(fixture.coreDb, {
          grantId: credential.grantId,
          vaultReferenceId: credential.referenceId,
          ownerScope: 'server',
          lifetime: 'launch',
          targetLaunchId: fixture.launchId,
          allowedInjectionPaths: ['runtime-file'],
          now: () => timestamp,
        });
      }
      const agentSetup = createTestAgentSetup({
        credentialDeclarations: credentials.map((credential) => ({
          id: credential.declarationId,
          vaultGrantId: credential.grantId,
          visibility: 'runtime-file',
          targetPath: credential.targetPath,
        })),
      });
      await admitTestNativeEnvironmentForRoot(fixture.coreDb, agentSetup.manifest);
      const executor = await createAdmittedModeledWorkerExecutor(
        {
          backend,
          coreDb: fixture.coreDb,
          policyInterception: () => interception,
          readRuntimeConfig: () => loadRuntimeConfig(fixture.coreDb.dataRoot),
          fileAdmission: new FileStorageAdmission(fixture.coreDb.dataRoot, () => 0n),
          createLaunchId: () => fixture.launchId,
          environmentBackend: { kind: 'openshell' },
          now: () => timestamp,
          vaultBackend: () => vault.backend(),
        },
        true
      );
      let refused = false;
      let launchFailure: unknown;
      await executor
        .startTurn(fixture.store, fixture.turn.id, fixture.workerRequest, {
          attemptId: testEntityId('attempt', `lease_${fixture.turn.id}`),
          launchId: fixture.launchId,
          agentSetup,
          requestId: fixture.requestId,
          sandboxBindingRef: fixture.sandboxBindingRef,
          triggerActor: fixture.turn.triggerActor,
          workspaceRoots: [],
        })
        .catch((error: unknown) => {
          launchFailure = error;
          refused = true;
        });
      if (attemptedReceiptGrant === undefined)
        throw new Error('Session declaration fixture refused before the separate receipt stage.', {
          cause: launchFailure,
        });
      expect(attemptedReceiptGrant).toBe(credentials[0]!.grantId);
      expect(refused).toBe(change === 'other-grant-revoked');
      expect(getVaultGrant(fixture.coreDb, credentials[0]!.grantId)?.status).toBe('active');
      expect(getVaultGrant(fixture.coreDb, credentials[1]!.grantId)?.status).toBe(
        change === 'other-grant-revoked' ? 'revoked' : 'active'
      );
      expect(listVaultInjectionReceipts(fixture.coreDb)).toHaveLength(
        change === 'other-grant-revoked' ? 0 : 2
      );
      expect(resolveMaterial).toHaveBeenCalledTimes(2);
      expect(backend.calls.filter((call) => call === 'submit')).toHaveLength(1);
      expect(
        credentials.some((credential) =>
          JSON.stringify([
            backend.lastPackage,
            listVaultInjectionPlans(fixture.coreDb),
            listVaultUseRecords(fixture.coreDb),
          ]).includes(credential.material)
        )
      ).toBe(false);
    } finally {
      receiptStage.mockRestore();
      submission.mockRestore();
      resolveMaterial.mockRestore();
      vault.lock();
      fixture.coreDb.sqlite.close();
    }
  }
);

describe('retained-record failure publication', () => {
  it('terminalizes forced snapshot preparation failure with fixed text before backend effects', async () => {
    const marker = 'ROW_SECRET_X9';
    const fixture = await createWorkerContextExecutorFixture('snapshot-preparation-failure');
    expect(fixture.store.getTurnLineage(fixture.turn)?.launchId).toBeNull();
    expect(originalRun(fixture.coreDb, fixture.turn)).toBeNull();
    const backend = new FakeWorkerGovernanceBackend();
    const client = getControlStoreWorkerClient();
    const journal = client.journal.bind(client);
    const recording = vi.spyOn(client, 'journal').mockImplementation((db, input) => {
      if (input.kind !== 'aep-snapshot-record') return journal(db, input);
      return journal(db, {
        ...input,
        environmentPackage: { ...input.environmentPackage, schemaVersion: marker } as never,
      });
    });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const executor = new WorkerGovernanceTurnExecutor({
      fileAdmission: new FileStorageAdmission(fixture.coreDb.dataRoot, () => 0n),
      backend,
      coreDb: fixture.coreDb,
      createLaunchId: () => fixture.launchId,
      environmentBackend: { kind: 'openshell' },
      now: () => '2026-07-18T01:00:06.000Z',
    });
    try {
      const caught = await executor
        .startTurn(fixture.store, fixture.turn.id, fixture.workerRequest, {
          attemptId: testEntityId('attempt', `lease_${fixture.turn.id}`),
          launchId: fixture.launchId,
          agentSetup: createTestAgentSetup(),
          requestId: fixture.requestId,
          sandboxBindingRef: fixture.sandboxBindingRef,
          triggerActor: fixture.turn.triggerActor,
          workspaceRoots: [],
        })
        .catch((error: unknown) => error);
      expect(
        recording.mock.calls.filter(([, input]) => input.kind === 'aep-snapshot-record')
      ).toHaveLength(1);
      expect((caught as Error).constructor.name, (caught as Error).message).toBe(
        'AgentEnvironmentSnapshotPreparationError'
      );
      expect(backend.calls).not.toContain('materialize');
      expect(backend.calls).not.toContain('submit');
      expect(backend.calls).toEqual([]);
      const turn = fixture.store.getTurnById(fixture.turn.id);
      expect(fixture.store.getTurnLineage(turn)?.launchId).toBeNull();
      expect(turn).toMatchObject({
        status: 'failed',
        error: {
          code: 'worker_governance_turn_failed',
          message: 'The agent environment snapshot could not be prepared.',
        },
      });
      expect(originalRun(fixture.coreDb, turn)).toBeNull();
      const proof = reportedLaunch(fixture.coreDb, turn.threadId);
      expect(proof).toBeNull();
      const terminal = fixture.store
        .getTurnEvents(fixture.turn.id)
        .find((event) => event.event === 'turn.completed');
      expect(terminal).toMatchObject({
        data: { type: 'turn-completed', stopReason: 'error', turn: { error: turn.error } },
      });
      for (const published of [turn, proof, terminal, logged.mock.calls])
        expect(JSON.stringify(published)).not.toContain(marker);
    } finally {
      recording.mockRestore();
      logged.mockRestore();
      fixture.coreDb.sqlite.close();
    }
  });

  it.each([
    ['healthy', false],
    ['syntax', false],
    ['unknown-core', false],
    ['syntax', true],
  ] as const)(
    'publishes %s start with cleanup failure %s safely',
    async (variant, cleanupFails) => {
      const marker = 'ROW_SECRET_X9';
      const fixture = await createWorkerContextExecutorFixture(
        `published-${variant}-${cleanupFails}`
      );
      const backend = new FakeWorkerGovernanceBackend();
      backend.failTeardown = cleanupFails;
      const executorOptions = {
        fileAdmission: new FileStorageAdmission(fixture.coreDb.dataRoot, () => 0n),
        backend,
        coreDb: fixture.coreDb,
        createLaunchId: () => fixture.launchId,
        environmentBackend: { kind: 'openshell' } as const,
        now: () => '2026-07-18T01:00:06.000Z',
      };
      const executor =
        variant === 'healthy'
          ? await createAdmittedModeledWorkerExecutor(
              {
                ...executorOptions,
                now: () => new Date().toISOString(),
              },
              true
            )
          : new WorkerGovernanceTurnExecutor(executorOptions);
      createSchedulerAdmissionEntry(fixture.coreDb, {
        backendId: 'nanohost',
        queueEntryId: 'queue_unrelated',
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: testEntityId('th', 'th_unrelated'),
        turnId: testEntityId('tu', 'tu_unrelated'),
        inputRef: schedulerFixtureInput(
          'ws_00000000-0000-7000-8000-000000000001',
          testEntityId('tu', 'tu_unrelated'),
          'Unrelated private input'
        ),
        triggerActor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
        requestedAgentId: 'agent_codex_host',
        profileRef: null,
      });
      const bytes =
        variant === 'syntax'
          ? marker
          : JSON.stringify({
              kind: 'user',
              id: 'usr_00000000-0000-7000-8000-000000000001',
              ...(variant === 'unknown-core' ? { kind: marker } : {}),
            });
      fixture.coreDb.sqlite
        .prepare(
          "UPDATE scheduler_admission_entries SET status = 'admitted', trigger_actor_json = ? WHERE queue_entry_id = 'queue_unrelated'"
        )
        .run(bytes);
      const materialize = backend.materialize.bind(backend);
      vi.spyOn(backend, 'materialize').mockImplementation(async (...args) => {
        const result = await materialize(...args);
        if (variant !== 'healthy')
          fixture.coreDb.sqlite
            .prepare(
              'UPDATE scheduler_admission_entries SET trigger_actor_json=? WHERE queue_entry_id=?'
            )
            .run(bytes, `queue_${fixture.turn.id}`);
        return result;
      });
      try {
        const start = executor.startTurn(fixture.store, fixture.turn.id, fixture.workerRequest, {
          attemptId: testEntityId('attempt', `lease_${fixture.turn.id}`),
          launchId: fixture.launchId,
          agentSetup: createTestAgentSetup(),
          requestId: fixture.requestId,
          sandboxBindingRef: fixture.sandboxBindingRef,
          triggerActor: fixture.turn.triggerActor,
          workspaceRoots: [],
        });
        if (variant === 'healthy') {
          await start;
          expect(backend.calls).toContain('submit');
          expect(fixture.store.getTurnById(fixture.turn.id).status).toBe('completed');
        } else {
          const caught = await start.catch((error: unknown) => error);
          expect(caught).toBeInstanceOf(AggregateError);
          const primary = (caught as AggregateError).errors[0];
          if (variant === 'syntax') expect((primary as Error).message).toContain(marker);
          else
            expect(primary).toMatchObject({
              issues: expect.arrayContaining([
                expect.objectContaining({
                  code: 'invalid_union',
                  path: [],
                  errors: expect.arrayContaining([
                    expect.arrayContaining([
                      expect.objectContaining({
                        code: 'invalid_value',
                        path: ['kind'],
                        values: ['user'],
                      }),
                    ]),
                  ]),
                }),
              ]),
            });
          expect(backend.calls).toContain('materialize');
          // Corrupt admitted Core facts no longer authorize physical cleanup.
          expect(backend.calls).not.toContain('cleanupSession');
          expect(backend.calls).not.toContain('submit');
          const turn = fixture.store.getTurnById(fixture.turn.id);
          const retainedDb = openTestWorkspaceDb(fixture.coreDb);
          let disk: string;
          try {
            disk = (
              retainedDb.sqlite
                .prepare('SELECT record_json FROM control_turns WHERE id=?')
                .get(fixture.turn.id) as { record_json: string }
            ).record_json;
          } finally {
            retainedDb.sqlite.close();
          }
          // Without a readable original attempt the terminal writer cannot choose a new winner.
          expect(turn.error).toBeNull();
          expect(JSON.parse(disk)).toMatchObject({ error: null });
          const lineage = fixture.store.getTurnLineage(turn);
          const turnEvents = fixture.store.getTurnEvents(fixture.turn.id);
          expect(turnEvents).not.toContainEqual(
            expect.objectContaining({ event: 'turn.completed' })
          );
          const app = createApp({ coreDb: fixture.coreDb, mode: 'local', store: fixture.store });
          const response = await app.request('/api/app/operations/turn.read', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
              threadId: 'th_00000000-0000-7000-8000-000000000001',
              turnId: fixture.turn.id,
            }),
          });
          expect(response.status).toBe(200);
          const body = await response.json();
          expect(body).toMatchObject({ error: turn.error });
          for (const published of [
            disk,
            JSON.stringify(lineage),
            JSON.stringify(turnEvents),
            JSON.stringify(body),
          ])
            expect(published).not.toContain(marker);
        }
        expect(
          fixture.coreDb.sqlite
            .prepare(
              "SELECT trigger_actor_json AS bytes FROM scheduler_admission_entries WHERE queue_entry_id = 'queue_unrelated'"
            )
            .get()
        ).toEqual({ bytes });
      } finally {
        fixture.coreDb.sqlite.close();
      }
    }
  );
});

/** Requires online closeout itself to have released its complete attempt; this observer grants nothing. */
function _completeOwnedTerminalAttempt(db: CoreDb, input: { id: string }) {
  expect(attempts.listSchedulerExecutionAttemptsByTurnId(db, input.id)).toEqual([
    expect.objectContaining({ phase: 'closed', fenceRef: expect.any(String) }),
  ]);
}

const commitFixtureDbs: CoreDb[] = [];
afterEach(async () => {
  await shutdownControlStoreWorkerClient();
  await closeRetrievalServices();
  for (const db of commitFixtureDbs.splice(0)) db.sqlite.close();
});

/** Opens the ordinary authority required by commit-only fixture consumers. */
function openCommitFixtureCore(): CoreDb {
  const db = openCoreDb(mkdtempSync(join(tmpdir(), 'openkit-governance-commit-')));
  applyMigrations(db);
  commitFixtureDbs.push(db);
  return db;
}

/** Opens the same measured image reader used by the ordinary Worker runtime. */
async function readCommitFixtureEnvironment(coreDb: CoreDb) {
  const { value } = await admitTestNativeEnvironmentForRoot(
    coreDb,
    createTestAgentSetup().manifest
  );
  return value.owner.read;
}

/** Acquires Core exclusion before the production commit binds its exact Native preparation. */
function acquireCommitFixtureAttempt(
  db: CoreDb,
  preparation: Parameters<WorkerGovernanceTurnExecutor['prepareLaunchForTurn']>[1],
  attemptId: string,
  now?: () => string
): void {
  const entry = createSchedulerAdmissionEntry(db, {
    backendId: 'nanohost',
    queueEntryId: `queue:${attemptId}`,
    requestId: preparation.requestId,
    threadId: preparation.turn.threadId,
    turnId: preparation.turn.id,
    workspaceId: workspaceIdForOwner(preparation.turn.owner),
    inputRef: schedulerFixtureInput(
      workspaceIdForOwner(preparation.turn.owner),
      preparation.turn.id,
      preparation.turnInput
    ),
    triggerActor: preparation.turn.triggerActor,
    requestedAgentId: preparation.agentSetup.manifest.id,
  });
  attempts.createSchedulerExecutionAttempt(db, {
    entry,
    attemptId,
    preparationInput: { turnInput: preparation.turnInput },
    ...(now ? { now } : {}),
  });
}

/** Publishes and admits one more Turn of the same Thread through the running Native fixture. */
async function admitNativeSuccessorTurn(
  f: NativeFinalReviewWorkerFixture,
  input: {
    launchId: string;
    candidateLaunchId?: string;
    requestId: string;
    text: string;
  }
) {
  const { coreDb, store } = f;
  const workspaceId = f.lineage.workspaceId;
  const threadId = f.lineage.threadId;
  const turnId = deriveEntityId('tu', [
    JSON.stringify({ kind: 'user', id: LOCAL_USER_ID }),
    workspaceId,
    threadId,
    input.requestId,
    null,
  ]);
  const entry = await createTestQueueEntry(coreDb, {
    backendId: 'nanohost',
    triggerActor: { kind: 'user', id: LOCAL_USER_ID },
    queueEntryId: `queue_${turnId}`,
    requestId: input.requestId,
    requestedAgentId: 'agent_codex_host',
    threadId,
    turnId,
    text: input.text,
    workspaceId,
    now: () => new Date().toISOString(),
  });
  await store.createTurn(
    entry.workspaceId,
    entry.threadId,
    input.text,
    entry.triggerActor,
    undefined,
    {
      turnId: entry.turnId,
      status: 'pending',
      agentId: entry.requestedAgentId,
      executorKind: 'worker',
      triggerSource: { kind: 'user-input', summary: 'Direct Worker input.' },
      commandReceipt: turnStartFixtureReceipt(
        input.requestId,
        { workspaceId: entry.workspaceId, threadId: entry.threadId, actorId: LOCAL_USER_ID },
        commandInputHash({ queueEntryId: entry.queueEntryId, turnInput: input.text })
      ),
    }
  );
  const attemptId = testEntityId('attempt', `lease_${turnId}`);
  const admitted = await f.native.admitTurn(entry, {
    attemptId,
    launchId: input.launchId,
    candidateLaunchId: input.candidateLaunchId ?? input.launchId,
  });
  return { entry, attemptId, admitted };
}

/** Launches through the real Core owners and waits on the real durable completion stream; only the external worker is modeled. */
type FinalReviewWorkerPreparation = (
  coreDb: CoreDb,
  store: FsStore,
  turn: ReturnType<FsStore['getTurnById']>,
  launchId: string
) => Promise<{
  agentSetup: ReturnType<typeof createTestAgentSetup>;
  vaultBackend?: ConstructorParameters<typeof WorkerGovernanceTurnExecutor>[0]['vaultBackend'];
  policyInterception?: ConstructorParameters<
    typeof WorkerGovernanceTurnExecutor
  >[0]['policyInterception'];
}>;

type FinalReviewWorkerFixture = {
  coreDb: CoreDb;
  store: FsStore;
  turn: ReturnType<FsStore['getTurnById']>;
  launchId: string;
  attemptId: string;
  lineage: {
    launchId: string;
    packageSnapshotId: string;
    requestId: string;
    threadId: string;
    turnId: string;
    workspaceId: string;
  };
  gateway: ReturnType<typeof createDefaultWorkerControlGateway>;
  backend: ReturnType<typeof interruptibleBackend>;
  executor: WorkerGovernanceTurnExecutor;
  token: string;
  execution: Promise<unknown>;
  settled: () => boolean;
  dispose(): Promise<void>;
};

type NativeAdmissionFixture = Awaited<ReturnType<typeof createNativeTaskAdmissionFixture>>;

type NativeFinalReviewWorkerFixture = Omit<
  FinalReviewWorkerFixture,
  'backend' | 'lineage' | 'executor'
> & {
  executor: NativeAdmissionFixture['executor'];
  lineage: NonNullable<NativeAdmissionFixture['executor']['nativeLineage']>;
  environmentPackage: Awaited<ReturnType<NativeAdmissionFixture['admitTurn']>>['pkg'];
  launchContext: NonNullable<ReturnType<NativeAdmissionFixture['executionFor']>['launchContext']>;
  workerLifecycleRuntime: NativeAdmissionFixture['runtime'];
  runtimeConfigManager: ReturnType<typeof createRuntimeConfigManager>;
  gatewayConfig: ReturnType<typeof createTestGatewayConfig>;
  native: NativeAdmissionFixture;
  admitted: Awaited<ReturnType<NativeAdmissionFixture['admitTurn']>>;
};

type NativeFinalReviewWorkerOptions = Pick<
  NonNullable<Parameters<typeof createNativeTaskAdmissionFixture>[2]>,
  'beforeStaleInterruptPoll' | 'interruptRefusal' | 'requireTerminalSessionClose'
> & {
  /** Observes the fixture before its first Turn is admitted (for example to record Harness commands). */
  onNative?: (native: NativeAdmissionFixture) => void;
};

function launchFinalReviewWorker(
  suffix: string,
  prepare: FinalReviewWorkerPreparation | undefined,
  options: { realNative: true } & NativeFinalReviewWorkerOptions
): Promise<NativeFinalReviewWorkerFixture>;
function launchFinalReviewWorker(
  suffix: string,
  prepare?: FinalReviewWorkerPreparation,
  options?: { realNative?: false }
): Promise<FinalReviewWorkerFixture>;
async function launchFinalReviewWorker(
  suffix: string,
  prepare?: FinalReviewWorkerPreparation,
  options: { realNative?: boolean } & NativeFinalReviewWorkerOptions = {}
): Promise<FinalReviewWorkerFixture | NativeFinalReviewWorkerFixture> {
  const coreDb = openCoreDb(mkdtempSync(join(tmpdir(), 'openkit-final-review-')));
  applyMigrations(coreDb);
  const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
  recordWorkspaceOwnerMembership({
    coreDb,
    ownerUserId: LOCAL_USER_ID,
    workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
  });
  const requestId = '00000000-0000-4000-8000-000000000290';
  let turn: ReturnType<FsStore['getTurnById']>;
  let nativeEntry: ReturnType<typeof createSchedulerAdmissionEntry> | undefined;
  if (options.realNative) {
    const closeoutText = 'Exercise worker closeout';
    const turnId = deriveEntityId('tu', [
      JSON.stringify({ kind: 'user', id: LOCAL_USER_ID }),
      'ws_00000000-0000-7000-8000-000000000001',
      'th_00000000-0000-7000-8000-000000000001',
      requestId,
      null,
    ]);
    nativeEntry = await createTestQueueEntry(coreDb, {
      backendId: 'nanohost',
      triggerActor: { kind: 'user', id: LOCAL_USER_ID },
      queueEntryId: `queue_${turnId}`,
      requestId,
      requestedAgentId: 'agent_codex_host',
      threadId: 'th_00000000-0000-7000-8000-000000000001',
      turnId,
      text: closeoutText,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      now: () => new Date().toISOString(),
    });
    if (!nativeEntry.requestId)
      throw new Error('Canonical native admission omitted its original request id.');
    turn = await store.createTurn(
      nativeEntry.workspaceId,
      nativeEntry.threadId,
      closeoutText,
      nativeEntry.triggerActor,
      undefined,
      {
        turnId: nativeEntry.turnId,
        status: 'pending',
        agentId: nativeEntry.requestedAgentId,
        executorKind: 'worker',
        triggerSource: { kind: 'user-input', summary: 'Direct Worker input.' },
        commandReceipt: turnStartFixtureReceipt(
          nativeEntry.requestId,
          {
            workspaceId: nativeEntry.workspaceId,
            threadId: nativeEntry.threadId,
            actorId: LOCAL_USER_ID,
          },
          commandInputHash({
            queueEntryId: nativeEntry.queueEntryId,
            turnInput: closeoutText,
          })
        ),
      }
    );
  } else {
    turn = await createAssignedTurn(
      store,
      'ws_00000000-0000-7000-8000-000000000001',
      'th_00000000-0000-7000-8000-000000000001',
      'Exercise worker closeout',
      undefined,
      undefined,
      requestId
    );
  }
  const launchId = testEntityId('launch', `as_review_${suffix}`);
  const attemptId = testEntityId('attempt', `lease_${turn.id}`);
  const sandboxBindingRef = `lease-binding:${turn.id}`;
  const lineage = {
    launchId,
    packageSnapshotId: `aepsnap_${turn.id}_${launchId}`,
    requestId,
    threadId: turn.threadId,
    turnId: turn.id,
    workspaceId: workspaceIdForOwner(turn.owner),
  };
  const prepared = prepare ? await prepare(coreDb, store, turn, launchId) : undefined;
  if (options.realNative) {
    if (!prepared || !turn.triggerActor)
      throw new Error('Real native setup requires its actual admitted agent setup and actor.');
    const gatewayConfig = createTestGatewayConfig();
    const configuration = loadRuntimeConfig(coreDb.dataRoot);
    const workspaceId = workspaceIdForOwner(turn.owner);
    const runtimeConfigManager = createRuntimeConfigManager({
      dataRoot: coreDb.dataRoot,
      captureCoverage: store,
      initialSnapshot: createInMemoryRuntimeConfigSnapshot({
        ...configuration,
        dataRoot: coreDb.dataRoot,
        openKitConfig: loadOpenKitConfig(coreDb.dataRoot),
        agentManifests: [prepared.agentSetup.manifest],
        workspaceConfigs: [
          ...configuration.workspaceConfigs.filter((entry) => entry.workspaceId !== workspaceId),
          {
            workspaceId,
            path: join(coreDb.dataRoot, 'workspaces', workspaceId, 'workspace.yaml'),
            config: WorkspaceConfigSchema.parse({
              schemaVersion: 1,
              workspace: {
                name: 'Synthetic native helper admission',
                agents: [
                  {
                    agentId: prepared.agentSetup.manifest.id,
                    credentialBindings: (
                      prepared.agentSetup.manifest.sandbox?.credentialDeclarations ?? []
                    ).flatMap((declaration) =>
                      declaration.requirementId
                        ? [
                            {
                              requirementId: declaration.requirementId,
                              vaultGrantId: declaration.vaultGrantId,
                            },
                          ]
                        : []
                    ),
                  },
                ],
              },
            }),
          },
        ],
        gatewayConfig,
        providerRegistry: new ProviderRegistry([
          {
            id: 'agent-openrouter',
            displayName: 'Synthetic native helper discovery only',
            kind: 'local',
            baseUrl: 'http://127.0.0.1:0/v1',
            models: ['openai/gpt-5.2'],
          },
        ]),
      }),
    });
    const native = await createNativeTaskAdmissionFixture(coreDb, store, {
      ...(prepared.vaultBackend ? { vaultBackend: prepared.vaultBackend } : {}),
      ...(prepared.policyInterception ? { policyInterception: prepared.policyInterception } : {}),
      readRuntimeConfig: () => runtimeConfigManager.current(),
      ...(options.beforeStaleInterruptPoll
        ? { beforeStaleInterruptPoll: options.beforeStaleInterruptPoll }
        : {}),
      ...(options.requireTerminalSessionClose
        ? { requireTerminalSessionClose: options.requireTerminalSessionClose }
        : {}),
      ...(options.interruptRefusal ? { interruptRefusal: options.interruptRefusal } : {}),
    });
    const entry = nativeEntry;
    if (!entry) throw new Error('Real native setup omitted its canonical pending admission.');
    options.onNative?.(native);
    const admitted = await native
      .admitTurn(entry, {
        attemptId,
        launchId,
        candidateLaunchId: launchId,
      })
      .catch(async (error: unknown) => {
        await native.restore();
        coreDb.sqlite.close();
        throw error;
      });
    const actualLineage = native.executor.nativeLineage;
    const actualLaunch = native.executionFor(turn.id);
    const actualToken = actualLaunch.workerControlToken;
    const launchContext = actualLaunch.launchContext;
    if (
      !actualLineage ||
      !actualToken ||
      !launchContext ||
      actualLineage.launchId !== launchId ||
      actualLineage.packageSnapshotId !== admitted.pkg.snapshotId
    ) {
      await admitted.cleanup();
      await native.restore();
      throw new Error('Actual native admission omitted its current package or control credential.');
    }
    let settled = false;
    const execution = admitted.execution.then(
      () => {
        settled = true;
        return null;
      },
      (error: unknown) => {
        settled = true;
        return error;
      }
    );
    return {
      coreDb,
      store,
      turn,
      launchId,
      attemptId: admitted.attempt.attemptId,
      lineage: actualLineage,
      gateway: native.workerControlGateway,
      executor: native.executor,
      token: actualToken,
      environmentPackage: admitted.pkg,
      launchContext,
      workerLifecycleRuntime: native.runtime,
      runtimeConfigManager,
      gatewayConfig,
      native,
      admitted,
      execution,
      settled: () => settled,
      async dispose() {
        await admitted.cleanup();
        await native.restore();
        coreDb.sqlite.close();
      },
    };
  }
  const setup = prepared?.agentSetup ?? createTestAgentSetup();
  const nanoHostStorage = await admitTestNativeEnvironmentForRoot(coreDb, setup.manifest);
  const gateway = createDefaultWorkerControlGateway(coreDb, undefined, nanoHostStorage);
  const backend = interruptibleBackend();
  const materialize = backend.materialize.bind(backend);
  let registration: ReturnType<typeof gateway.registerSession> | undefined;
  backend.materialize = async (pkg, context) => {
    registration = gateway.registerSession(pkg, {
      sandboxBindingRef,
      workerControlToken: Buffer.alloc(32, 17).toString('base64url'),
      workerInferenceToken: Buffer.alloc(32, 34).toString('base64url'),
      workerCapabilityToken: Buffer.alloc(32, 51).toString('base64url'),
    });
    return materialize(pkg, context);
  };
  let notifyWaiting!: () => void;
  const waiting = new Promise<void>((resolve) => {
    notifyWaiting = resolve;
  });
  let settled = false;
  const executor = new WorkerGovernanceTurnExecutor({
    // Keep the existing deterministic fixture clock across the native owner boundary.
    now: () => new Date().toISOString(),
    fileAdmission: new FileStorageAdmission(coreDb.dataRoot, () => 0n),
    backend,
    coreDb,
    ...(prepared?.vaultBackend ? { vaultBackend: prepared.vaultBackend } : {}),
    ...(prepared?.policyInterception ? { policyInterception: prepared.policyInterception } : {}),
    workerControlGateway: gateway,
    readNanoHostEnvironment: nanoHostStorage.value.owner.readSnapshot,
    commitNanoHostCloseout: nanoHostStorage.value.owner.classifyRecovery,
    admitNanoHostSubmission: async (input) => {
      if (!registration) throw new Error('Fixture Worker registration is missing.');
      const decision = await nanoHostStorage.value.owner.firstSubmission(input);
      if (decision.state === 'admitted-now')
        await seedTestNanoHostWorkerLaunch(
          coreDb,
          input.attemptId,
          registration,
          input.observedAt ?? new Date().toISOString()
        );
      return decision;
    },
    awaitWorkerCompletion: (_pkg, exactAttemptId) => {
      const result = waitForWorkerControlFinalStatus(
        coreDb,
        {
          attemptId: exactAttemptId,
          lineage,
        },
        nanoHostStorage.value.owner.readWorkerCompletion
      );
      notifyWaiting();
      return result;
    },
  });
  const execution = startWithExecutorAttempt(
    coreDb,
    executor,
    store,
    turn,
    launchId,
    new Date().toISOString(),
    'Exercise worker closeout',
    {
      agentSetup: setup,
      requestId,
      triggerActor: turn.triggerActor,
      workspaceRoots: [],
    }
  ).then(
    () => {
      settled = true;
      return null;
    },
    (error: unknown) => {
      settled = true;
      return error;
    }
  );
  await Promise.race([
    waiting,
    execution.then((error) => {
      if (error) throw error;
    }),
  ]);
  if (!registration) throw new Error('Fixture Worker did not reach its registered launch.');
  return {
    coreDb,
    store,
    turn,
    launchId,
    attemptId,
    lineage,
    gateway,
    backend,
    executor,
    token: registration.token,
    execution,
    settled: () => settled,
    async dispose() {
      if (!settled) {
        await attempts.markSchedulerExecutionAttemptClosing(coreDb, {
          attemptId,
          cause: 'test-disposal',
        });
        vi.setSystemTime(attempts.requireSchedulerExecutionAttempt(coreDb, attemptId).deadline!);
        await execution;
      }
      coreDb.sqlite.close();
    },
  };
}

// Accepted cut-(b): native helpers use the actual App route, durable gateway and existing Vault/Policy/Audit owners.
// This suite models only external execution through the existing FakeWorkerGovernanceBackend.

/** Admit the intended fixture gate through the real human Policy/configuration owner before use. */
async function activateCoreHelperPolicyBinding(
  fixture: Pick<FinalReviewWorkerFixture, 'coreDb' | 'store'> & {
    lineage: Pick<WorkerLineage, 'workspaceId'>;
  },
  manager: ReturnType<typeof createRuntimeConfigManager>,
  participant: Pick<DeterministicPolicyParticipant, 'id' | 'version'>
): Promise<void> {
  const dataRoot = fixture.coreDb.dataRoot;
  await manager.bindNativePolicyPublication(fixture.coreDb);
  const configRoot = join(dataRoot, 'config');
  mkdirSync(configRoot, { recursive: true });
  const serverFile = join(configRoot, 'server.jsonc');
  if (!existsSync(serverFile)) writeFileSync(serverFile, JSON.stringify({ schemaVersion: 1 }));
  // A real reload must retain the already selected inline Gateway values.
  writeFileSync(join(configRoot, 'gateway.jsonc'), JSON.stringify(manager.current().gatewayConfig));
  createOpenKitAccessTokenRecord(fixture.coreDb, {
    ownerUserId: LOCAL_USER_ID,
    scope: 'server-admin',
    workspaceIds: [],
    expiresAt: '2099-01-01T00:00:00.000Z',
  });
  const personal = await fixture.store.ensureQuickChatWorkspace(LOCAL_USER_ID);
  recordWorkspaceOwnerMembership({
    coreDb: fixture.coreDb,
    workspaceId: personal.id,
    ownerUserId: LOCAL_USER_ID,
  });
  const thread = await fixture.store.createThread(
    personal.id,
    'Admit helper Policy gate',
    undefined,
    'administration',
    { visibility: 'private', privateOwnerUserId: LOCAL_USER_ID }
  );
  const turn = await fixture.store.createTurn(
    personal.id,
    thread.id,
    'Confirm the exact helper gate',
    { kind: 'user', id: LOCAL_USER_ID }
  );
  const container = {
    kind: 'workspace' as const,
    id: fixture.lineage.workspaceId,
    owner: { kind: 'workspace' as const, workspaceId: fixture.lineage.workspaceId },
  };
  const scope = {
    subjects: [{ kind: 'human' as const, id: LOCAL_USER_ID }],
    actions: ['vault.use'],
    resources: [{ kind: 'container' as const, container }],
  };
  const document: import('@openkit/protocol').PolicyDocumentV1 = {
    schemaVersion: 1,
    statements: [
      ...(manager.current().openKitConfig.policy?.mediation?.statements ?? []),
      {
        id: `${participant.id}-gate`,
        kind: 'binding',
        author: { kind: 'human', id: LOCAL_USER_ID },
        authority: { kind: 'human', userId: LOCAL_USER_ID },
        authoredAt: new Date().toISOString(),
        state: 'active',
        scope,
        lifetime: { anchor: container },
        operation: 'vault.binding-deliver',
        stage: 'decide',
        mode: 'gate',
        participant: { kind: 'deterministic', ...participant },
        inputDisclosure: scope,
        order: 0,
        timeoutMs: 100,
        failure: 'error',
        circuit: { failures: 1, recoveryAfterMs: 60_000 },
      },
    ],
  };
  const files = new RuntimeConfigFileService({
    dataRoot,
    userId: LOCAL_USER_ID,
    workspaceIds: [fixture.lineage.workspaceId, personal.id],
    runtimeConfigManager: manager,
    readRuntimeConfigStatus: () => manager.status(),
  });
  const handles = new Map<string, ReturnType<typeof openWorkspaceDb>>();
  const configuration = createAdministrationConfiguration({
    actor: createTestSessionActor(fixture.coreDb, LOCAL_USER_ID),
    coreDb: fixture.coreDb,
    store: fixture.store,
    files,
    runtimeConfig: () => manager.current(),
    reload: () => manager.reload({ mode: 'safe', dryRun: false }),
    repositoryWorkspaceDb: (workspaceId) => {
      let db = handles.get(workspaceId);
      if (!db) {
        db = openWorkspaceDb(dataRoot, workspaceId);
        handles.set(workspaceId, db);
      }
      return db;
    },
    inflightCommands: new WeakMap(),
  });
  try {
    const proposed = await configuration.propose(
      {
        targetFamily: 'policy',
        targetId: 'server',
        expectedRevision: files.readFile('server.jsonc').file.revision!,
        changes: {
          proposed: document,
          rationale: 'Bind the existing deterministic helper gate to its exact Workspace use.',
        },
      },
      { threadId: thread.id, turnId: turn.id, requestId: randomUUID() }
    );
    const applied = await configuration.apply({
      requestId: randomUUID(),
      candidate: proposed.candidate,
      confirmation: proposed.confirmation,
    });
    if (!applied.persisted || applied.reload !== 'applied')
      throw new Error('Helper Policy binding was not activated by its owner.');
  } finally {
    for (const db of handles.values()) db.sqlite.close();
  }
}

/** Encode an independent public SSH string for a request or signature check. */
function coreHelperSshString(value: string | Buffer): Buffer {
  const bytes = typeof value === 'string' ? Buffer.from(value) : value;
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
}

/** Derive only the public SSH blob; no signer or private-key consumer is implemented here. */
function coreHelperPublicBlob(key: KeyObject): Buffer {
  const jwk = key.export({ format: 'jwk' });
  if (jwk.kty === 'OKP' && jwk.crv === 'Ed25519' && jwk.x) {
    return Buffer.concat([
      coreHelperSshString('ssh-ed25519'),
      coreHelperSshString(Buffer.from(jwk.x, 'base64url')),
    ]);
  }
  if (jwk.kty === 'RSA' && jwk.e && jwk.n) {
    const mpint = (value: string) => {
      const bytes = Buffer.from(value, 'base64url');
      return coreHelperSshString(
        bytes[0]! & 0x80 ? Buffer.concat([Buffer.from([0]), bytes]) : bytes
      );
    };
    return Buffer.concat([coreHelperSshString('ssh-rsa'), mpint(jwk.e), mpint(jwk.n)]);
  }
  throw new Error('Unsupported synthetic public key.');
}

/** Verify the complete returned SSH signature with the independent platform crypto verifier. */
function coreHelperVerifySignature(
  encoded: string,
  key: KeyObject,
  data: Buffer,
  flags: number
): void {
  const bytes = Buffer.from(encoded, 'base64');
  expect(bytes.length).toBeGreaterThanOrEqual(8);
  const algorithmLength = bytes.readUInt32BE(0);
  expect(algorithmLength).toBeLessThanOrEqual(bytes.length - 8);
  const algorithm = bytes.subarray(4, 4 + algorithmLength).toString();
  const signatureLength = bytes.readUInt32BE(4 + algorithmLength);
  expect(bytes.length).toBe(8 + algorithmLength + signatureLength);
  expect(
    algorithm === (flags === 0 ? 'ssh-ed25519' : flags === 2 ? 'rsa-sha2-256' : 'rsa-sha2-512')
  ).toBe(true);
  expect(
    verifySignature(
      flags === 0 ? null : flags === 2 ? 'sha256' : 'sha512',
      data,
      key,
      bytes.subarray(8 + algorithmLength)
    )
  ).toBe(true);
}

/** Create fixture data through actual Vault owners, never through rows or successful receipts. */
async function coreHelperCredentialData(
  coreDb: CoreDb,
  turn: ReturnType<FsStore['getTurnById']>,
  launchId: string,
  input: {
    material: string;
    helper?: unknown;
    ssh?: boolean;
    expiresAt?: string | null;
    requiredCapabilities?: AgentEnvironmentPackage['backend']['requiredCapabilities'];
    declarationId?: string;
    sharedVault?: ReturnType<typeof createVaultUnlockState>;
  }
) {
  const workspaceId = workspaceIdForOwner(turn.owner);
  const declarationId = input.declarationId ?? 'core-helper';
  const referenceId = testEntityId(
    'vault',
    input.declarationId === undefined
      ? 'core-helper-reference'
      : `core-helper-reference:${declarationId}`
  );
  const grantId = testEntityId(
    'grant',
    input.declarationId === undefined ? 'core-helper-grant' : `core-helper-grant:${declarationId}`
  );
  const vault =
    input.sharedVault ??
    createVaultUnlockState({
      backendKind: 'encrypted-file',
      storeDir: join(coreDb.dataRoot, 'vault'),
    });
  if (!input.sharedVault) vault.unlock({ masterKey: Buffer.alloc(32, 73) });
  vault.backend().store({
    referenceId,
    material: input.material,
    metadata: { ownerScope: 'workspace', workspaceId },
  });
  await createVaultReference(coreDb, {
    referenceId,
    ownerScope: 'workspace',
    workspaceId,
    displayName: 'Synthetic native helper',
    secretKind: 'opaque',
    backendKind: 'encrypted-file',
  });
  const visibility = input.ssh ? 'external-handle' : 'runtime-token';
  await createVaultGrant(coreDb, {
    grantId,
    vaultReferenceId: referenceId,
    ownerScope: 'workspace',
    workspaceId,
    targetLaunchId: launchId,
    allowedInjectionPaths: [visibility],
    lifetime: 'launch',
    expiresAt: input.expiresAt ?? null,
  });
  const declaration = AgentEnvironmentCredentialDeclarationSchema.parse({
    id: declarationId,
    requirementId: declarationId,
    vaultGrantId: grantId,
    visibility,
    consumer: input.ssh ? 'ssh-agent' : 'credential-helper',
    ...(input.ssh ? {} : { helper: input.helper }),
  });
  const agentSetup = createTestAgentSetup({
    credentialDeclarations: [declaration],
    ...(input.requiredCapabilities === undefined
      ? {}
      : { requiredCapabilities: input.requiredCapabilities }),
  });
  await admitTestNativeEnvironmentForRoot(coreDb, agentSetup.manifest);
  return { vault, referenceId, grantId, agentSetup };
}

/** Assert refusal without printing response bodies or fixture-private material. */
async function coreHelperRefused(response: Response, ...privateValues: string[]): Promise<void> {
  expect(response.status).toBeGreaterThanOrEqual(400);
  const text = await response.text();
  for (const material of privateValues) {
    expect(text.includes(material) || text.includes(JSON.stringify(material).slice(1, -1))).toBe(
      false
    );
  }
}

const coreHelperProcessCases = [
  {
    protocol: 'git',
    helper: { protocol: 'git', scheme: 'https', host: 'opaque-target', path: 'scope' },
    command: {
      protocol: 'git',
      operation: 'get',
      attributes: { protocol: 'https', host: 'opaque-target', path: 'scope' },
    },
    wrong: [
      {
        protocol: 'git',
        operation: 'get',
        attributes: { protocol: 'https', host: 'other-target', path: 'scope' },
      },
      {
        protocol: 'git',
        operation: 'get',
        attributes: { protocol: 'http', host: 'opaque-target', path: 'scope' },
      },
      {
        protocol: 'git',
        operation: 'get',
        attributes: { protocol: 'https', host: 'opaque-target', path: 'other-scope' },
      },
    ],
    credential: { username: 'synthetic-user', password: 'synthetic-git-value' },
    privateValues: ['synthetic-git-value'],
  },
  {
    protocol: 'docker',
    helper: { protocol: 'docker', serverUrl: 'registry-key' },
    command: { protocol: 'docker', operation: 'get', target: 'registry-key' },
    wrong: [{ protocol: 'docker', operation: 'get', target: 'other-registry-key' }],
    credential: { Username: 'synthetic-user', Secret: 'synthetic-docker-value' },
    privateValues: ['synthetic-docker-value'],
  },
  {
    protocol: 'aws',
    helper: { protocol: 'aws' },
    command: { protocol: 'aws', operation: 'get' },
    wrong: [{ protocol: 'docker', operation: 'get', target: 'registry-key' }],
    credential: {
      Version: 1,
      AccessKeyId: 'synthetic-access',
      SecretAccessKey: 'synthetic-aws-value',
      SessionToken: 'synthetic-session-value',
    },
    privateValues: ['synthetic-aws-value', 'synthetic-session-value'],
  },
  {
    protocol: 'kubernetes',
    helper: { protocol: 'kubernetes', apiVersion: 'client.authentication.k8s.io/v1' },
    command: {
      protocol: 'kubernetes',
      operation: 'get',
      apiVersion: 'client.authentication.k8s.io/v1',
      interactive: false,
    },
    wrong: [
      {
        protocol: 'kubernetes',
        operation: 'get',
        apiVersion: 'client.authentication.k8s.io/v1beta1',
        interactive: false,
      },
    ],
    credential: {
      apiVersion: 'client.authentication.k8s.io/v1',
      kind: 'ExecCredential',
      status: { token: 'synthetic-kubernetes-value' },
    },
    privateValues: ['synthetic-kubernetes-value'],
  },
  {
    protocol: 'google',
    helper: {
      protocol: 'google',
      audience: 'synthetic-audience',
      subjectTokenType: 'urn:ietf:params:oauth:token-type:id_token',
    },
    command: {
      protocol: 'google',
      operation: 'get',
      audience: 'synthetic-audience',
      subjectTokenType: 'urn:ietf:params:oauth:token-type:id_token',
    },
    wrong: [
      {
        protocol: 'google',
        operation: 'get',
        audience: 'other-audience',
        subjectTokenType: 'urn:ietf:params:oauth:token-type:id_token',
      },
      {
        protocol: 'google',
        operation: 'get',
        audience: 'synthetic-audience',
        subjectTokenType: 'urn:ietf:params:oauth:token-type:jwt',
      },
    ],
    credential: {
      version: 1,
      success: true,
      token_type: 'urn:ietf:params:oauth:token-type:id_token',
      id_token: 'synthetic.google.value',
    },
    privateValues: ['synthetic.google.value'],
  },
] as const;

describe('Core credential helpers through the actual App and durable fake-backend session', () => {
  it.each(coreHelperProcessCases)(
    '$protocol reauthorizes exact declaration, target, session and grant on every use',
    async (scenario) => {
      let data!: Awaited<ReturnType<typeof coreHelperCredentialData>>;
      let allow = true;
      const proposals: unknown[] = [];
      const policy = new PolicyInterception({
        id: 'core-helper-policy',
        version: `sha256:${'7'.repeat(64)}`,
        invoke: async ({ proposal }) => {
          proposals.push(proposal);
          return { decision: allow ? 'allow' : 'deny' };
        },
      });
      const material = JSON.stringify(scenario.credential);
      const fixture = await launchFinalReviewWorker(
        `helper-${scenario.protocol}`,
        async (coreDb, _store, turn, launchId) => {
          data = await coreHelperCredentialData(coreDb, turn, launchId, {
            material,
            helper: scenario.helper,
          });
          return {
            agentSetup: data.agentSetup,
            vaultBackend: () => data.vault.backend(),
            policyInterception: () => policy,
          };
        }
      );
      const workspaceDb = createTestWorkspaceDb(
        fixture.coreDb.dataRoot,
        fixture.lineage.workspaceId
      );
      const gatewayConfig = createTestGatewayConfig();
      const runtimeConfigManager = createRuntimeConfigManager({
        dataRoot: fixture.coreDb.dataRoot,
        captureCoverage: fixture.store,
        initialSnapshot: createInMemoryRuntimeConfigSnapshot({
          dataRoot: fixture.coreDb.dataRoot,
          openKitConfig: loadOpenKitConfig(fixture.coreDb.dataRoot),
          agentManifests: [],
          gatewayConfig,
        }),
      });
      const realApp = createApp({
        coreDb: fixture.coreDb,
        dataRoot: fixture.coreDb.dataRoot,
        store: fixture.store,
        runtimeConfigManager,
        turnExecutor: fixture.executor,
        workerControlGateway: fixture.gateway,
        vaultUnlockState: data.vault,
        policyInterception: policy,
        gatewayConfig,
      });
      // Dormancy C: test-only private routing precedes the real App's user-auth middleware.
      const credentialHelperHandler = createCredentialHelperHandler({
        gateway: fixture.gateway,
        operations: {
          coreDb: fixture.coreDb,
          dataRoot: fixture.coreDb.dataRoot,
          store: fixture.store,
          runtimeConfigManager,
          turnExecutor: fixture.executor,
          vaultUnlockState: data.vault,
          policyInterception: policy,
          repositoryWorkspaceDb: (workspaceId) =>
            createTestWorkspaceDb(fixture.coreDb.dataRoot, workspaceId),
        },
      });
      const app = new Hono();
      app.post('/api/worker-control/credential-helper', (c) => credentialHelperHandler(c.req.raw));
      app.route('/', realApp);
      const post = (
        command: unknown = scenario.command,
        declarationId = 'core-helper',
        lineage = fixture.lineage,
        token = fixture.token
      ) =>
        app.request('/api/worker-control/credential-helper', {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ lineage, declarationId, request: command }),
        });
      const resolve = vi.spyOn(data.vault.backend(), 'resolve');
      try {
        await activateCoreHelperPolicyBinding(fixture, runtimeConfigManager, {
          id: 'core-helper-policy',
          version: `sha256:${'7'.repeat(64)}`,
        });
        const response = await post();
        expect(response.status).toBe(200);
        const reply = await response.json();
        expect(canonicalJsonText(reply.credential) === canonicalJsonText(scenario.credential)).toBe(
          true
        );
        expect(typeof reply.receiptId).toBe('string');
        expect(reply.receiptId.length).toBeGreaterThan(0);
        expect(reply.materialGeneration === 1).toBe(true);
        const resolved = resolve.mock.calls.length;
        for (const wrong of scenario.wrong)
          await coreHelperRefused(await post(wrong), ...scenario.privateValues);
        await coreHelperRefused(
          await post(scenario.command, 'unadmitted-declaration'),
          ...scenario.privateValues
        );
        await coreHelperRefused(
          await post(scenario.command, 'core-helper', {
            ...fixture.lineage,
            launchId: testEntityId('launch', 'wrong-helper-session'),
          }),
          ...scenario.privateValues
        );
        await coreHelperRefused(
          await post(scenario.command, 'core-helper', fixture.lineage, 'synthetic-invalid-token'),
          ...scenario.privateValues
        );
        expect(resolve.mock.calls.length).toBe(resolved);
        const policyBefore = proposals.length;
        allow = false;
        await coreHelperRefused(await post(), ...scenario.privateValues);
        expect(proposals.length).toBeGreaterThan(policyBefore);
        expect(resolve.mock.calls.length).toBe(resolved);
        allow = true;
        const next = await post();
        expect(next.status).toBe(200);
        expect(
          canonicalJsonText((await next.json()).credential) ===
            canonicalJsonText(scenario.credential)
        ).toBe(true);
        expect(resolve.mock.calls.length).toBe(resolved + 1);
        await revokeVaultGrant(fixture.coreDb, { grantId: data.grantId });
        expect(getVaultGrant(fixture.coreDb, data.grantId)?.status).toBe('revoked');
        await coreHelperRefused(await post(), ...scenario.privateValues);
        expect(resolve.mock.calls.length).toBe(resolved + 1);
        const evidence = JSON.stringify({
          uses: listVaultUseRecords(workspaceDb),
          audits: listWorkspaceAuditEvents(
            workspaceDb,
            fixture.lineage.workspaceId,
            fixture.coreDb
          ),
          proposals,
        });
        for (const value of scenario.privateValues) expect(evidence.includes(value)).toBe(false);
      } finally {
        resolve.mockRestore();
        workspaceDb.sqlite.close();
        await fixture.dispose();
        data.vault.lock();
      }
    }
  );

  it.each(['grant', 'material'] as const)(
    'projects the earlier known %s expiry and refuses its expired boundary',
    async (earlier) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const first = new Date(Date.now() + 60_000).toISOString();
      const second = new Date(Date.now() + 120_000).toISOString();
      const grantExpiry = earlier === 'grant' ? first : second;
      const materialExpiry = earlier === 'material' ? first : second;
      const credential = {
        Version: 1,
        AccessKeyId: 'synthetic-access',
        SecretAccessKey: 'synthetic-expiry-value',
        Expiration: materialExpiry,
      };
      const material = JSON.stringify(credential);
      let data!: Awaited<ReturnType<typeof coreHelperCredentialData>>;
      const policy = new PolicyInterception({
        id: 'core-helper-expiry-policy',
        version: `sha256:${'8'.repeat(64)}`,
        invoke: async () => ({ decision: 'allow' }),
      });
      const fixture = await launchFinalReviewWorker(
        `helper-expiry-${earlier}`,
        async (coreDb, _store, turn, launchId) => {
          data = await coreHelperCredentialData(coreDb, turn, launchId, {
            material,
            helper: { protocol: 'aws' },
            expiresAt: grantExpiry,
          });
          return {
            agentSetup: data.agentSetup,
            vaultBackend: () => data.vault.backend(),
            policyInterception: () => policy,
          };
        }
      );
      const gatewayConfig = createTestGatewayConfig();
      const runtimeConfigManager = createRuntimeConfigManager({
        dataRoot: fixture.coreDb.dataRoot,
        captureCoverage: fixture.store,
        initialSnapshot: createInMemoryRuntimeConfigSnapshot({
          dataRoot: fixture.coreDb.dataRoot,
          openKitConfig: loadOpenKitConfig(fixture.coreDb.dataRoot),
          agentManifests: [],
          gatewayConfig,
        }),
      });
      const realApp = createApp({
        coreDb: fixture.coreDb,
        dataRoot: fixture.coreDb.dataRoot,
        store: fixture.store,
        runtimeConfigManager,
        turnExecutor: fixture.executor,
        workerControlGateway: fixture.gateway,
        vaultUnlockState: data.vault,
        policyInterception: policy,
        gatewayConfig,
      });
      // Dormancy C: test-only private routing precedes the real App's user-auth middleware.
      const credentialHelperHandler = createCredentialHelperHandler({
        gateway: fixture.gateway,
        operations: {
          coreDb: fixture.coreDb,
          dataRoot: fixture.coreDb.dataRoot,
          store: fixture.store,
          runtimeConfigManager,
          turnExecutor: fixture.executor,
          vaultUnlockState: data.vault,
          policyInterception: policy,
          repositoryWorkspaceDb: (workspaceId) =>
            createTestWorkspaceDb(fixture.coreDb.dataRoot, workspaceId),
        },
      });
      const app = new Hono();
      app.post('/api/worker-control/credential-helper', (c) => credentialHelperHandler(c.req.raw));
      app.route('/', realApp);
      const post = () =>
        app.request('/api/worker-control/credential-helper', {
          method: 'POST',
          headers: { authorization: `Bearer ${fixture.token}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            lineage: fixture.lineage,
            declarationId: 'core-helper',
            request: { protocol: 'aws', operation: 'get' },
          }),
        });
      try {
        const response = await post();
        expect(response.status).toBe(200);
        const reply = await response.json();
        expect(Date.parse(reply.credential.Expiration)).toBe(Date.parse(first));
        vi.setSystemTime(new Date(first));
        await coreHelperRefused(await post(), 'synthetic-expiry-value');
      } finally {
        await fixture.dispose();
        data.vault.lock();
        vi.useRealTimers();
      }
    }
  );

  it.each([
    { algorithm: 'ed25519', flags: 0 },
    { algorithm: 'rsa', flags: 2 },
    { algorithm: 'rsa', flags: 4 },
  ] as const)(
    'keeps $algorithm/$flags signing in Core with fresh Use and linked Audit per signature',
    async ({ algorithm, flags }) => {
      const pair =
        algorithm === 'ed25519'
          ? generateKeyPairSync('ed25519')
          : generateKeyPairSync('rsa', { modulusLength: 2048 });
      const material = pair.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
      const keyBlob = coreHelperPublicBlob(pair.publicKey).toString('base64');
      const other =
        algorithm === 'ed25519'
          ? generateKeyPairSync('ed25519')
          : generateKeyPairSync('rsa', { modulusLength: 2048 });
      const wrongKey = coreHelperPublicBlob(other.publicKey).toString('base64');
      let data!: Awaited<ReturnType<typeof coreHelperCredentialData>>;
      let allow = true;
      const proposals: unknown[] = [];
      const policy = new PolicyInterception({
        id: 'core-helper-sign-policy',
        version: `sha256:${'9'.repeat(64)}`,
        invoke: async ({ proposal }) => {
          proposals.push(proposal);
          return { decision: allow ? 'allow' : 'deny' };
        },
      });
      const fixture = await launchFinalReviewWorker(
        `helper-sign-${algorithm}-${flags}`,
        async (coreDb, _store, turn, launchId) => {
          data = await coreHelperCredentialData(coreDb, turn, launchId, {
            material,
            ssh: true,
          });
          return {
            agentSetup: data.agentSetup,
            vaultBackend: () => data.vault.backend(),
            policyInterception: () => policy,
          };
        }
      );
      const workspaceDb = createTestWorkspaceDb(
        fixture.coreDb.dataRoot,
        fixture.lineage.workspaceId
      );
      const gatewayConfig = createTestGatewayConfig();
      const runtimeConfigManager = createRuntimeConfigManager({
        dataRoot: fixture.coreDb.dataRoot,
        captureCoverage: fixture.store,
        initialSnapshot: createInMemoryRuntimeConfigSnapshot({
          dataRoot: fixture.coreDb.dataRoot,
          openKitConfig: loadOpenKitConfig(fixture.coreDb.dataRoot),
          agentManifests: [],
          gatewayConfig,
        }),
      });
      const realApp = createApp({
        coreDb: fixture.coreDb,
        dataRoot: fixture.coreDb.dataRoot,
        store: fixture.store,
        runtimeConfigManager,
        turnExecutor: fixture.executor,
        workerControlGateway: fixture.gateway,
        vaultUnlockState: data.vault,
        policyInterception: policy,
        gatewayConfig,
      });
      // Dormancy C: test-only private routing precedes the real App's user-auth middleware.
      const credentialHelperHandler = createCredentialHelperHandler({
        gateway: fixture.gateway,
        operations: {
          coreDb: fixture.coreDb,
          dataRoot: fixture.coreDb.dataRoot,
          store: fixture.store,
          runtimeConfigManager,
          turnExecutor: fixture.executor,
          vaultUnlockState: data.vault,
          policyInterception: policy,
          repositoryWorkspaceDb: (workspaceId) =>
            createTestWorkspaceDb(fixture.coreDb.dataRoot, workspaceId),
        },
      });
      const app = new Hono();
      app.post('/api/worker-control/credential-helper', (c) => credentialHelperHandler(c.req.raw));
      app.route('/', realApp);
      const post = (request: unknown) =>
        app.request('/api/worker-control/credential-helper', {
          method: 'POST',
          headers: { authorization: `Bearer ${fixture.token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ lineage: fixture.lineage, declarationId: 'core-helper', request }),
        });
      const signData = Buffer.from('synthetic signing input');
      const command = {
        protocol: 'ssh-agent',
        operation: 'sign',
        keyBlob,
        data: signData.toString('base64'),
        flags,
      };
      const resolve = vi.spyOn(data.vault.backend(), 'resolve');
      try {
        await activateCoreHelperPolicyBinding(fixture, runtimeConfigManager, {
          id: 'core-helper-sign-policy',
          version: `sha256:${'9'.repeat(64)}`,
        });
        const identities = await post({ protocol: 'ssh-agent', operation: 'identities' });
        expect(identities.status).toBe(200);
        const list = await identities.json();
        expect(Array.isArray(list.identities)).toBe(true);
        expect(list.identities.length).toBe(1);
        expect(list.identities[0].keyBlob === keyBlob).toBe(true);
        expect(typeof list.identities[0].comment).toBe('string');
        const beforeDeniedList = resolve.mock.calls.length;
        allow = false;
        await coreHelperRefused(
          await post({ protocol: 'ssh-agent', operation: 'identities' }),
          material
        );
        expect(resolve.mock.calls.length).toBe(beforeDeniedList);
        allow = true;
        await coreHelperRefused(await post({ ...command, keyBlob: wrongKey }), material);
        for (const refusedFlags of algorithm === 'rsa' ? [0, 1, 6, 8] : [1, 2, 4, 6, 8]) {
          await coreHelperRefused(await post({ ...command, flags: refusedFlags }), material);
        }
        for (let index = 0; index < 2; index += 1) {
          const before = new Set(listVaultUseRecords(workspaceDb).map((use) => use.useId));
          const resolutions = resolve.mock.calls.length;
          const policyBefore = proposals.length;
          const response = await post(command);
          expect(response.status).toBe(200);
          const reply = await response.json();
          expect(typeof reply.receiptId).toBe('string');
          expect(reply.receiptId.length).toBeGreaterThan(0);
          expect(reply.materialGeneration === 1).toBe(true);
          expect(typeof reply.signature).toBe('string');
          coreHelperVerifySignature(reply.signature, pair.publicKey, signData, flags);
          expect(resolve.mock.calls.length).toBe(resolutions + 1);
          expect(proposals.length).toBeGreaterThan(policyBefore);
          const added = listVaultUseRecords(workspaceDb).filter((use) => !before.has(use.useId));
          expect(added.length).toBe(1);
          const use = added[0]!;
          expect(use.vaultReferenceId === data.referenceId).toBe(true);
          expect(use.grantId === data.grantId).toBe(true);
          expect(use.launchId === fixture.launchId).toBe(true);
          expect(use.outcome === 'succeeded').toBe(true);
          expect(use.materialVersion === 1).toBe(true);
          expect(use.planId).toBeTruthy();
          const audits = listWorkspaceAuditEvents(
            workspaceDb,
            fixture.lineage.workspaceId,
            fixture.coreDb
          );
          expect(audits.some((audit) => audit.id === use.auditEventId)).toBe(true);
          const evidence = JSON.stringify({
            uses: listVaultUseRecords(workspaceDb),
            audits,
            proposals,
            worker: fixture.backend.lastContext,
            package: fixture.backend.lastPackage,
            reply,
          });
          expect(
            evidence.includes(material) || evidence.includes(JSON.stringify(material).slice(1, -1))
          ).toBe(false);
        }
        const resolved = resolve.mock.calls.length;
        await revokeVaultGrant(fixture.coreDb, { grantId: data.grantId });
        await coreHelperRefused(await post(command), material);
        expect(resolve.mock.calls.length).toBe(resolved);
      } finally {
        resolve.mockRestore();
        workspaceDb.sqlite.close();
        await fixture.dispose();
        data.vault.lock();
      }
    }
  );
});
