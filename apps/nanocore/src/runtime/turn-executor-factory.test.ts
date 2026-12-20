import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect as connectHttp2, createServer as createHttp2Server } from 'node:http2';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { MessagePort, Worker as NativeWorker } from 'node:worker_threads';
import { getRequestListener } from '@hono/node-server';
import {
  type AgentEnvironmentPackage,
  AgentEnvironmentPackageSchema,
  AuthoredAgentConfigSchema,
  planSessionWorkspaceMaterialization,
  type SessionWorkspaceMaterializationPlan,
  WORKSPACE_RESOURCE_POLICY_FEATURE,
  WorkspaceConfigSchema,
} from '@openkit/config-schema';
import { deriveEntityId, isRecord, workspaceIdForOwner } from '@openkit/protocol';
import { Hono } from 'hono';
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { createDefaultWorkerControlGateway } from '../app.js';
import { createOpenKitAccessTokenRecord } from '../auth/access-token-store.js';
import type { AuthVariables } from '../auth/middleware.js';
import {
  createNanoHostTransportSessionAuthority,
  readNanoHostPhysicalConnectionContext,
} from '../auth/nanohost-transport-session.js';
import { importWorkspaceSkill, skillSnapshotPath } from '../catalog/resource-catalog.js';
import {
  createInMemoryRuntimeConfigSnapshot,
  createRuntimeConfigManager,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import { KnowledgeNotebook } from '../knowledge/notebook.js';
import { SimulatedTurnExecutor } from '../lib/simulator.js';
import { commandRequestExpiresAt, commandRequestKey, FsStore } from '../lib/store.js';
import { PolicyInterception } from '../policy/interception.js';
import { ProviderRegistry } from '../providers/registry.js';
import * as attemptActionOwners from '../scheduler-records.js';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import {
  ControlStoreWorkerError,
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from '../storage/control-store-worker-client.js';
import * as coreJournalNative from '../storage/core-journal-native.js';
import { inspectAcceptedNanoHostFinalInDb } from '../storage/core-journal-native.js';
import {
  openCoreDb,
  openWorkspaceDb,
  openWorkspaceReadDb,
  readWorkspaceLifecycle,
} from '../storage/db.js';
import { ensureLayout, readDataRootLayoutMarker, workspaceDbPath } from '../storage/fs-layout.js';
import {
  readDurableOriginalCommitByKey,
  readDurableOriginalCommitByRequestId,
} from '../storage/lifecycle-commit-p03.js';
import { applyMigrations, applyScopedMigrations } from '../storage/migrate.js';
import { readNanoHostPhysicalEpochHistory } from '../storage/nanohost-epoch-invalidation.js';
import { requireNanoHostSnapshot } from '../storage/nanohost-observation.js';
import { readNanoHostRecoveryLease } from '../storage/nanohost-recovery-native.js';
import { readRetainedNanoHostSubmission } from '../storage/nanohost-submitted-lease.js';
import { transitionAdmittedNanoHostRuntimeTarget } from '../storage/nanohost-transport-owner.js';
import { nanoHostWorkerLineage } from '../storage/nanohost-worker-binding.js';
import { SandboxTurnAdmissionSchema } from '../storage/sandbox-turn-admission-codecs.js';
import {
  readPublishedTurnRun,
  readThreadResumeProof,
} from '../storage/work-turn-admission-read.js';
import { refuseWorkerFinalEvidence } from '../storage/worker-control-final-status-codecs.js';
import {
  commitWorkspaceLifecycle,
  runWorkspaceLifecycleExclusive,
} from '../storage/workspace-lifecycle.js';
import { readWorkspaceQueueInput } from '../storage/workspace-queue-inputs.js';
import {
  assertAdmittedNanoHostReady,
  currentAdmittedTestNanoHostOwner,
  currentAdmittedTestNanoHostStorage,
  mutateAdmittedTestNanoHost,
  mutateStoppedTestNanoHost,
  openAdmittedTestNanoHost,
  readAdmittedBackendSession,
  readAdmittedNanoHostNamed,
  readStoppedTestNanoHost,
  readTestEvidence,
  reopenAdmittedTestNanoHost,
  testNanoHostRecoveryJoins,
} from '../test-support/admitted-nanohost.js';
import {
  createTestAgentSetup,
  createTestGatewayConfig,
} from '../test-support/agent-environment.js';
import { createAppWithWorkspaceAuthority } from '../test-support/app.js';
import {
  controlWorkerReply,
  controlWorkerRequest,
  heldCoreIdleCommit,
  releaseCommit,
} from '../test-support/control-native-transport.js';
import {
  createDemoStore,
  createDemoWorkspaceForUser,
  DEMO_THREAD_ID,
  DEMO_WORKSPACE_ID,
} from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import {
  queueTestPreparedHarnessOperation,
  recordTestExecutionAttempt,
} from '../test-support/execution-attempt.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { testNanoHostParticipantOwner } from '../test-support/nanohost-harness.js';
import {
  retainPreparedTestNanoHostSubmission,
  submitTestNanoHostWorkerLease,
} from '../test-support/nanohost-worker-lease.js';
import {
  admitTestNativeEnvironment,
  admitTestNativeEnvironmentForRoot,
  recordTestNativeRuntimeTarget,
  transitionTestNativeRuntimeTargetFields,
} from '../test-support/native-environment.js';
import {
  createNativeCommandTurn,
  createNativeTaskAdmissionFixture,
  publishNativeTaskFixturePolicy,
} from '../test-support/native-task-admission.js';
import { notebookImportFixture } from '../test-support/notebook-import.js';
import { operationRequest } from '../test-support/operation-request.js';
import { TEST_WORKER_RELEASE_IDENTITY } from '../test-support/release-identity.js';
import { managedThreadPolicy } from '../test-support/resource-policy.js';
import { sandboxFixture } from '../test-support/sandbox-fixture.js';
import {
  fixtureSandboxIdentity as nanoHostBackendSessionId,
  fixtureSandboxIdentity as nanoHostSandboxId,
  nanoHostIncarnationIdFromBackendSessionId as nanoHostSandboxIdFromBackendSessionId,
} from '../test-support/sandbox-identity.js';
import {
  createTestHarnessOnReadySandbox,
  setTestNanoHostSandboxSlots,
  testVolumeAllocation,
} from '../test-support/sandbox-volume-fixture.js';
import {
  createTestQueueEntry,
  schedulerFixtureInput,
} from '../test-support/scheduler-admissions.js';
import {
  createModeledNanoHostObjectExchange,
  stockCreateReceipt,
  stockExactStopProof,
  TEST_CREATE_RECEIPT_STORE_ID,
  TEST_NANOHOST_PHYSICAL_EPOCH,
  withStockIdleDeleteReception,
  withStockNanoHostStopPeer,
} from '../test-support/stock-nanohost-peer.js';
import { admitTestThreadRun } from '../test-support/thread-session-report.js';
import {
  readPublishedWorkspaceRevision,
  recordWorkspaceOwnerMembership,
} from '../test-support/workspace-membership.js';
import { readOwnerMembershipRow } from '../test-support/workspace-membership-location.js';
import { type VaultBackend, VaultBackendError } from '../vault/vault-backend.js';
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
  recordAgentEnvironmentPackageSnapshot,
  requireAgentEnvironmentPackageSnapshot,
} from './aep-snapshot-ledger.js';
import {
  resolveAgentEnvironmentPackageMetadataAsync as resolveMetadata,
  resolveAgentEnvironmentPackage as resolvePackage,
} from './agent-environment.js';
import * as attempts from './execution-attempt-records.js';
import {
  acceptSchedulerExecutionObservation,
  schedulerExecutionCorrelation,
} from './execution-attempt-records.js';
import * as nativeAttemptOwners from './execution-attempts.js';
import * as journalOwners from './execution-journal.js';
import { createExecutionStepJournalReader } from './execution-journal.js';
import { readConsumedIdleDelete } from './execution-reconciler.js';
import type { ExecutionInvocation, ExecutionJournalRef } from './execution-step-journal.js';
import { commandInputHash } from './idempotent-command.js';
import {
  type readResidentWorker,
  requireNanoHostExecutionAttempt,
} from './nanohost-attempt-records.js';
import * as nanoHostEffectIdentity from './nanohost-effect-identity.js';
import {
  createNanoHostEffectRequest,
  nanoHostIncarnationIdFromBackendSessionId,
} from './nanohost-effect-identity.js';
import * as harnessRecords from './nanohost-harness.js';
import {
  getNanoHostRuntimeTarget,
  NanoHostCleanupFencePendingError,
} from './nanohost-runtime-target.js';
import {
  createNanoHostSessionDispatch,
  type NanoHostSessionDispatch,
  type NanoHostSessionEffectRequest,
  registerNanoHostSessionEffectRoutes,
  registerNanoHostSessionSemanticRoutes,
} from './nanohost-session-dispatch.js';
import * as productOwners from './product-turn-start.js';
import { recordWorkerBackendTeardownEvidence } from './runtime-evidence.js';
import { startSchedulerAttemptMaintenanceService } from './scheduler-attempt-maintenance-service.js';
import * as schedulerOwners from './scheduler-dispatch-loop.js';
import {
  getSchedulerPreparationClaims,
  runSchedulerDispatchLoop,
} from './scheduler-dispatch-loop.js';
import { createConfiguredWorkerLifecycleRuntime as createWorkerLifecycleOwner } from './turn-executor-factory.js';
import * as backendSessionWriters from './worker-backend-sessions.js';
import {
  getWorkerBackendSession,
  markWorkerBackendWorkspaceHandoffComplete,
  recordWorkerBackendSessionMaterializing,
} from './worker-backend-sessions.js';
import { getWorkerCheckpoint } from './worker-checkpoints.js';
import { WorkerControlGateway } from './worker-control-gateway.js';
import {
  openShellFilesystemGrantsFromPackagePolicy,
  type WorkerGovernanceBackend,
  type WorkerGovernanceBackendSessionIdentity,
  WorkerGovernanceCapacityUnavailableError,
  workerCredentialFileBinding,
} from './worker-governance-backend.js';
import {
  beginWorkerTurnJournalStep,
  endWorkerTurnJournalRelease,
  endWorkerTurnJournalStep,
  endWorkerTurnMaterialization,
  prepareWorkerTurnJournalIntents,
  type WorkerGovernanceTurnExecutor,
} from './worker-governance-turn-executor.js';
import * as storageOwners from './worker-storage-bindings.js';
import {
  type AdmittedWorkerStorageAttachment,
  activateWorkerStorageAttachment,
  createAndReserveWorkerStorageAttachment,
  getWorkerStorageBinding,
  getWorkerStorageBindingForSandbox,
  type listWorkerStorageBindings,
  markWorkerStorageAttachmentUnknown,
  reserveWorkerStorageAttachment,
  type WorkerStorageAudienceSelection,
  type WorkerStorageContributor,
  workerStorageDefaultWorkSlotRef,
} from './worker-storage-bindings.js';
import { workerTurnTerminalPublication } from './worker-turn-failure.js';
import {
  acceptWorkspaceBaseline,
  authorizeWorkspaceBaselineInitialization,
} from './workspace-snapshot-chain.js';

// The shared hook preserves the real typed commands, Worker and SQLite COMMIT.
vi.mock('node:worker_threads', async (load) => {
  const actual = await load<typeof import('node:worker_threads')>();
  const { nativeCommitWorker } = await import('../test-support/control-native-transport.js');
  return { ...actual, Worker: nativeCommitWorker(actual.Worker) };
});

/**
 * Seeds image evidence in the admitted NanoHost file of an already admitted fixture root (synchronous, so
 * existing call sites keep their shape). The retired Core table is absent; a root without an admitted
 * NanoHost opening refuses here instead of seeding Core.
 */
async function admitFactoryNativeEnvironment(
  coreDb: ReturnType<typeof openCoreDb>,
  manifest: Parameters<typeof admitTestNativeEnvironment>[1]
): Promise<void> {
  await mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
    admitTestNativeEnvironment({ sqlite }, manifest)
  );
}

async function preparedInput<T extends Parameters<typeof resolveMetadata>[0]>(
  input: T
): Promise<T & { coreDb: ReturnType<typeof openCoreDb> }> {
  // Metadata-only cases share the admitted factory root seeded before the cases.
  const coreDb = input.coreDb ?? factoryCoreDb;
  await admitFactoryNativeEnvironment(coreDb, input.agentSetup.manifest);
  return { ...input, coreDb };
}
const resolveAgentEnvironmentPackage: typeof resolvePackage = async (input) =>
  resolvePackage(await preparedInput(input));
const _resolveAgentEnvironmentPackageMetadata = async (
  input: Parameters<typeof resolveMetadata>[0]
) => resolveMetadata(await preparedInput(input));

const fixtureDatabases: ReturnType<typeof openCoreDb>[] = [];
afterAll(() => {
  for (const coreDb of fixtureDatabases.splice(0)) {
    if (coreDb.sqlite.open) coreDb.sqlite.close();
    rmSync(coreDb.dataRoot, { recursive: true, force: true });
  }
});

/** Creates the durable deployment identity required by real executor construction. */
async function createFactoryCoreDb() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-turn-executor-factory-'));
  ensureLayout(dataRoot);
  const coreDb = openCoreDb(dataRoot);
  fixtureDatabases.push(coreDb);
  applyMigrations(coreDb);
  // Image evidence is retained by the admitted NanoHost file; the retired Core table is absent.
  for (const adapter of ['codex', 'pi', 'opencode'])
    await admitTestNativeEnvironmentForRoot(coreDb, createTestAgentSetup({ adapter }).manifest);
  for (const digit of ['1', '2', '3', '4', '5', '6', '7', 'a', 'f'])
    await admitTestNativeEnvironmentForRoot(
      coreDb,
      createTestAgentSetup({ imageRef: `sha256:${digit.repeat(64)}` }).manifest
    );
  return coreDb;
}

/** Reads one storage binding through the admitted owner's named snapshot. */
async function readFactoryStorageBinding(
  coreDb: ReturnType<typeof openCoreDb>,
  storageRef: string
) {
  const owner = currentAdmittedTestNanoHostOwner(coreDb);
  if (!owner) throw new Error('NanoHost fixture read: missing');
  const result = await owner.readSnapshot('nanohost.storage-binding-by-ref', { storageRef });
  switch (result.state) {
    case 'ready':
      return result.value;
    case 'unavailable':
      throw new Error(`NanoHost fixture read: ${result.reason}`);
    default: {
      const unreachable: never = result;
      throw new Error(`NanoHost fixture read: ${String(unreachable)}`);
    }
  }
}

/** Reads the workspace storage ledger through the admitted owner's named snapshot. */
async function readFactoryWorkspaceBindings(
  coreDb: ReturnType<typeof openCoreDb>,
  workspaceId: string
) {
  const owner = currentAdmittedTestNanoHostOwner(coreDb);
  if (!owner) throw new Error('NanoHost fixture read: missing');
  const result = await owner.readSnapshot('nanohost.worker-storage-binding', { workspaceId });
  switch (result.state) {
    case 'ready':
      return result.value;
    case 'unavailable':
      throw new Error(`NanoHost fixture read: ${result.reason}`);
    default: {
      const unreachable: never = result;
      throw new Error(`NanoHost fixture read: ${String(unreachable)}`);
    }
  }
}

// Collection runs in worker threads without the control-store client; seed once before the cases.
let factoryCoreDb: ReturnType<typeof openCoreDb>;
beforeAll(async () => {
  factoryCoreDb = await createFactoryCoreDb();
});
// Cases that restart the control-store client drop every admitted opening; rejoin the shared root as boot does.
beforeEach(async () => {
  try {
    await assertAdmittedNanoHostReady(factoryCoreDb);
  } catch {
    await reopenAdmittedTestNanoHost(factoryCoreDb);
  }
});

/** Returns the fixed persistent-image facts used by NanoHost materialization fixtures. */
function nanoHostImageInspection(request: Pick<NanoHostSessionEffectRequest, 'input'>) {
  return {
    releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
    digest: request.input.imageDigest,
    environmentDefaults: {
      defaultsDigest: 'sha256:44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a',
      values: {},
    },
    platform: { architecture: 'amd64', os: 'linux' },
    storageLayout: {
      family: 'openkit-worker',
      gid: 1000,
      targets: [{ target: '/openkit/threads' }, { target: '/sandbox' }, { target: '/workspace' }],
      uid: 1000,
      version: '1',
      workingDirectory: '/tmp/openkit-bootstrap',
    },
  };
}

/** Returns the exact host-proved storage attachment for one sandbox.create fixture. */
function nanoHostSandboxCreated(
  request: NanoHostSessionEffectRequest,
  physicalEpoch = TEST_NANOHOST_PHYSICAL_EPOCH
) {
  return stockCreateReceipt(request.input, physicalEpoch).consumer;
}

const _FACTORY_RESIDENT_EPOCH = TEST_NANOHOST_PHYSICAL_EPOCH;

/** Inserts one active human user used by factory storage fixtures. */
function insertFactoryUser(
  coreDb: Awaited<ReturnType<typeof createFactoryCoreDb>>,
  userId: string
): void {
  coreDb.sqlite
    .prepare(
      `INSERT OR IGNORE INTO users (
         id, display_name, email, email_verified, kind, status, created_at, updated_at
       ) VALUES (?, ?, ?, 0, 'human', 'active', 0, 0)`
    )
    .run(userId, userId, `${userId}@worker-fixture.openkit.invalid`);
}

function originalLaunch(
  core: ReturnType<typeof openCoreDb>,
  scope: { workspaceId: string; threadId: string; turnId: string }
) {
  const db = openWorkspaceReadDb(core.dataRoot, scope.workspaceId);
  try {
    const run = readPublishedTurnRun(db.sqlite, scope);
    if (!run) throw new Error('Expected an original Worker T1.');
    return run.launch;
  } finally {
    db.sqlite.close();
  }
}

function threadProof(
  core: ReturnType<typeof openCoreDb>,
  scope: { workspaceId: string; threadId: string }
) {
  const db = openWorkspaceReadDb(core.dataRoot, scope.workspaceId);
  try {
    return readThreadResumeProof(db.sqlite, scope.workspaceId, scope.threadId);
  } finally {
    db.sqlite.close();
  }
}

/** Imports the fixture Workspace once, owned by the given user, before any Turn runs in it. */
async function ensureFactoryWorkspace(
  coreDb: Awaited<ReturnType<typeof createFactoryCoreDb>>,
  workspaceId: string,
  ownerUserId: string
): Promise<FsStore> {
  const store = new FsStore({ dataRoot: coreDb.dataRoot });
  try {
    store.getWorkspace(workspaceId);
  } catch {
    const fixture = createDemoWorkspaceForUser(ownerUserId);
    await store.importWorkspaceSnapshot({
      ...notebookImportFixture({
        workspaceId,
        knowledge: [],
      }),
      artifacts: [],
      itemRevisions: [],
      knowledge: [],
      threads: [],
      turnEvents: [],
      turns: [],
      workspace: {
        ...fixture.workspace,
        counts: { artifactCount: 0, knowledgeEntryCount: 0, threadCount: 0 },
        id: workspaceId,
      },
    });
  }
  return store;
}

/** Creates the current user, Workspace registry, and Thread facts required by storage admission. */
async function authorizeNanoHostPackage(
  coreDb: Awaited<ReturnType<typeof createFactoryCoreDb>>,
  environmentPackage: AgentEnvironmentPackage,
  options: {
    readonly membership?: boolean;
    readonly ownerUserId?: string;
  } = {}
): Promise<void> {
  const triggerActor = environmentPackage.scope.triggerActor;
  const userId = triggerActor.kind === 'user' ? triggerActor.id : triggerActor.responsibleUserId;
  if (!userId) throw new Error('Test package requires one responsible user.');
  const ownerUserId = options.ownerUserId ?? userId;
  insertFactoryUser(coreDb, userId);
  insertFactoryUser(coreDb, ownerUserId);
  const store = await ensureFactoryWorkspace(
    coreDb,
    environmentPackage.scope.workspaceId,
    ownerUserId
  );
  try {
    store.getThread(environmentPackage.scope.workspaceId, environmentPackage.scope.threadId);
  } catch {
    await store.createThread(
      environmentPackage.scope.workspaceId,
      'Worker storage fixture',
      environmentPackage.scope.threadId
    );
  }
  recordWorkspaceOwnerMembership({
    coreDb,
    ownerUserId,
    workspaceId: environmentPackage.scope.workspaceId,
  });
  if (
    options.membership === false &&
    readOwnerMembershipRow(coreDb, environmentPackage.scope.workspaceId, userId)
  ) {
    throw new Error('Nonmember fixture accidentally recorded requester membership.');
  }
}

/** Records the exact originating admission and prepared Core attempt for one Worker package. */
function bindNanoHostWorkerLineage(
  coreDb: Awaited<ReturnType<typeof createFactoryCoreDb>>,
  environmentPackage: AgentEnvironmentPackage,
  input: {
    readonly attemptId: string;
    readonly sandboxBindingRef: string;
    readonly queueEntryId?: string;
    readonly serverAdminTokenId?: string | null;
  }
): void {
  // Package authorship time is retained history; this newly acquired Native authority is live now.
  const now = new Date().toISOString();
  const existingAdmission = coreDb.sqlite
    .prepare(
      `SELECT queue_entry_id AS queueEntryId, status
       FROM scheduler_admission_entries
       WHERE turn_id = ? AND status IN ('queued', 'admitted')`
    )
    .get(environmentPackage.scope.turnId) as
    | { readonly queueEntryId: string; readonly status: string }
    | undefined;
  const queueEntryId =
    existingAdmission?.queueEntryId ?? input.queueEntryId ?? `queue:${input.attemptId}`;
  if (!existingAdmission) {
    createSchedulerAdmissionEntry(coreDb, {
      backendId: 'nanohost',
      now: () => now,
      queueEntryId,
      requestId: environmentPackage.scope.requestId ?? null,
      requestedAgentId: environmentPackage.agent.agentId,
      serverAdminTokenId: input.serverAdminTokenId ?? null,
      threadId: environmentPackage.scope.threadId,
      triggerActor: environmentPackage.scope.triggerActor,
      turnId: environmentPackage.scope.turnId,
      inputRef: schedulerFixtureInput(
        environmentPackage.scope.workspaceId,
        environmentPackage.scope.turnId,
        'Factory worker storage fixture'
      ),
      workspaceId: environmentPackage.scope.workspaceId,
    });
  }
  if (
    !coreDb.sqlite
      .prepare('SELECT 1 FROM scheduler_execution_attempts WHERE attempt_id = ?')
      .get(input.attemptId)
  ) {
    const admittedEntry = attemptActionOwners.requireSchedulerAdmissionEntry(coreDb, queueEntryId);
    const workSlotRef = (
      environmentPackage.extensions.openkit as { workerStorage?: { workSlotRef?: string } }
    ).workerStorage?.workSlotRef;
    recordTestExecutionAttempt(coreDb, {
      entry: admittedEntry,
      attemptId: input.attemptId,
      launchId: environmentPackage.scope.launchId,
      inputRef: environmentPackage.snapshotId,
      bindingRef: input.sandboxBindingRef,
      sessionCompatibilityKey: (
        environmentPackage.extensions.openkit as {
          sessionWorkspace: SessionWorkspaceMaterializationPlan;
        }
      ).sessionWorkspace.compatibilityKey.digest,
      ...(workSlotRef
        ? {
            retirementSelection: {
              version: 1 as const,
              queueEntryId: admittedEntry.queueEntryId,
              admissionHash: admittedEntry.inputHash,
              workspaceId: environmentPackage.scope.workspaceId,
              threadId: environmentPackage.scope.threadId,
              turnId: environmentPackage.scope.turnId,
              launchId: environmentPackage.scope.launchId,
              packageSnapshotId: environmentPackage.snapshotId,
              agentId: environmentPackage.agent.agentId,
              workSlotRef,
              storageChoice: null,
              credentialDeclarations: [...environmentPackage.credentials.declarations],
              capabilityIds: [...environmentPackage.backend.requiredCapabilities],
              harnessLoginReferenceId: null,
            },
          }
        : {}),
      now: () => now,
    });
  }
}

/** Publishes the Worker's final status through the admitted Native owner, as the Worker Control route does. */
async function _publishTestNanoHostWorkerFinal(
  coreDb: Awaited<ReturnType<typeof createFactoryCoreDb>>,
  packageSnapshotId: string,
  terminalData: Parameters<
    NonNullable<ReturnType<typeof currentAdmittedTestNanoHostOwner>>['workerControlFinalStatus']
  >[0]['payload']['terminalData'] = {
    status: 'completed',
    stopReason: 'completed',
    evidenceManifestDigests: {},
  },
  acceptedAt = '2026-09-06T00:00:01.000Z',
  sequence = 1
) {
  const { attemptId } = coreDb.sqlite
    .prepare('SELECT attempt_id AS attemptId FROM scheduler_execution_attempts WHERE input_ref = ?')
    .get(packageSnapshotId) as { readonly attemptId: string };
  const original = readRetainedNanoHostSubmission(coreDb, attemptId);
  const owner = currentAdmittedTestNanoHostOwner(coreDb);
  if (!original || !owner)
    throw new Error('Fixture final has no original Core grant or admitted owner.');
  // The Worker presents the control token issued to its Sandbox; the route admits only its hash.
  const submitted = await requireNanoHostExecutionAttempt(coreDb, attemptId);
  const tokenHash = submitted.workerControlTokenHash;
  if (!tokenHash) throw new Error('Fixture final has no issued Worker control token.');
  await owner.workerControlFinalStatus({
    lineage: nanoHostWorkerLineage(original),
    sandboxBindingRef: original.lease.grant.bindingRef!,
    tokenHash,
    payload: { terminalData, acceptedAt, eventAcceptedAt: acceptedAt, sequence },
  });
}

/** Records the Workspace owner's original materialization evidence before NanoHost acknowledges handoff. */
async function _publishFactoryWorkspaceHandoff(
  coreDb: Awaited<ReturnType<typeof createFactoryCoreDb>>,
  environmentPackage: AgentEnvironmentPackage,
  materialization: Parameters<WorkerGovernanceBackend['prepareLaunch']>[0]
) {
  const { recordWorkspaceBackendHandoff } = await import('./workspace-backend-handoff.js');
  const { buildWorkspaceInputSnapshots, buildWorkspaceMaterializationRecords } = await import(
    './workspace-materializer.js'
  );
  const workspaceDb = openWorkspaceDb(coreDb.dataRoot, environmentPackage.scope.workspaceId);
  try {
    const createdAt = environmentPackage.createdAt;
    const backendKind = 'openshell';
    const inputSnapshots = buildWorkspaceInputSnapshots({
      backendKind,
      backendCapabilities: materialization.requiredCapabilities,
      createdAt,
      environmentPackage,
    }).map((snapshot) => {
      const commit = materialization.workspaceBaseCommits?.[snapshot.resourceId];
      return commit ? { ...snapshot, base: { ...snapshot.base, commit } } : snapshot;
    });
    await recordWorkspaceBackendHandoff(
      workspaceDb,
      inputSnapshots,
      buildWorkspaceMaterializationRecords({
        createdAt,
        inputSnapshots,
        materialization: { ...materialization, backendKind },
      })
    );
  } finally {
    workspaceDb.sqlite.close();
  }
}

/** Drives the actual preparation and submission crossings of a directly-authored Native fixture. */
async function _submitTestNanoHostTurn(
  coreDb: Awaited<ReturnType<typeof createFactoryCoreDb>>,
  backend: WorkerGovernanceBackend,
  materialization: Parameters<WorkerGovernanceBackend['prepareLaunch']>[0],
  credentialBindings?: Parameters<WorkerGovernanceBackend['submit']>[0]['credentialBindings']
) {
  const attempt = coreDb.sqlite
    .prepare(
      'SELECT attempt_id AS attemptId, workspace_id AS workspaceId FROM scheduler_execution_attempts WHERE input_ref = ?'
    )
    .get(materialization.packageSnapshotId) as { attemptId: string; workspaceId: string };
  expect(attempt, 'Native submission must name the prepared package owner.').toBeDefined();
  // The configured executor moves the materialized session through its Workspace handoff before launch.
  const session = readTestEvidence(coreDb, (sqlite) =>
    sqlite
      .prepare(
        `SELECT state, workspace_handoff_state AS handoff FROM worker_backend_sessions WHERE attempt_id = ?`
      )
      .get(attempt.attemptId)
  ) as { readonly state: string; readonly handoff: string } | undefined;
  const owner = currentAdmittedTestNanoHostOwner(coreDb);
  if (owner && session?.state === 'materializing')
    await transitionWorkerBackendSessionState(coreDb, {
      attemptId: attempt.attemptId,
      fromState: 'materializing',
      toState: 'materialized',
    });
  if (owner && session && session.handoff !== 'complete')
    await owner.backendSession({ kind: 'handoff', attemptId: attempt.attemptId });
  const workspaceDb = openWorkspaceDb(coreDb.dataRoot, attempt.workspaceId);
  try {
    await backend.prepareLaunch(materialization, workspaceDb);
  } finally {
    workspaceDb.sqlite.close();
  }
  // Production retains the original submission decision as a Core journal grant
  // (`owner.firstSubmission`); the admitted Harness `turn.start` requires it.
  const { queueEntryId, workspaceId, threadId, launchId } =
    attempts.requireSchedulerExecutionAttempt(coreDb, attempt.attemptId);
  const admission = attemptActionOwners.requireSchedulerAdmissionEntry(coreDb, queueEntryId);
  const placement = readTestEvidence(coreDb, (sqlite) => {
    const session = getWorkerBackendSession({ sqlite }, attempt.attemptId);
    const target = session?.runtimeTargetId
      ? getNanoHostRuntimeTarget({ sqlite }, session.runtimeTargetId)
      : null;
    if (!session || !target || !launchId)
      throw new Error('Fixture submission requires the original Native placement.');
    return {
      runtimeTargetId: target.targetId,
      identityId: target.identityId,
      deploymentId: session.deploymentId,
      physicalEpoch: session.originPhysicalEpoch,
      connectionGeneration: target.connectionGeneration,
      workspaceId,
      threadId,
      launchId,
    };
  });
  retainPreparedTestNanoHostSubmission(coreDb, {
    admission,
    attemptId: attempt.attemptId,
    targetId: placement.runtimeTargetId,
    generation: String(placement.connectionGeneration),
    observedAt: new Date().toISOString(),
    authorityRefs: [queueEntryId, commandInputHash(placement)],
  });
  const submission = attempts.requireSchedulerExecutionAttempt(coreDb, attempt.attemptId);
  const observation = await backend.submit({
    ...(credentialBindings ? { credentialBindings } : {}),
    ...schedulerExecutionCorrelation(submission),
    deadline: submission.deadline!,
  });
  expect(acceptSchedulerExecutionObservation(coreDb, observation)).not.toBeNull();
  return observation;
}

/** Observes the actual queue commit before dispatch, within the caller's original case bound. */
async function _waitForFactoryHarnessCommand(
  coreDb: Awaited<ReturnType<typeof createFactoryCoreDb>>
) {
  const queued = Promise.withResolvers<void>();
  const queue = harnessRecords.queueNanoHostHarnessOperation;
  const observation = vi
    .spyOn(harnessRecords, 'queueNanoHostHarnessOperation')
    .mockImplementation(async (...args) => {
      const sequence = await queue(...args);
      if (args[0] === coreDb) queued.resolve();
      return sequence;
    });
  onTestFinished(() => observation.mockRestore());
  const dispatch = async () => {
    const integration = (await readTestEvidence(coreDb, (sqlite) =>
      sqlite
        .prepare(`SELECT sandbox_integration_binding_ref AS integrationRef
        FROM sandbox_runtime_records ORDER BY created_at LIMIT 1`)
        .get()
    )) as { readonly integrationRef: string } | undefined;
    return {
      command: integration
        ? await dispatchNanoHostHarnessOperation(coreDb, {
            sandboxIntegrationBindingRef: integration.integrationRef,
          })
        : null,
      integrationRef: integration?.integrationRef ?? '',
    };
  };
  try {
    const current = await dispatch();
    if (current.command) return current;
    await queued.promise;
    return await dispatch();
  } finally {
    observation.mockRestore();
  }
}

/** Admits the real Turn binding and original execution obligations before a backend fixture effect. */
async function admitFactoryTurnJournal(
  coreDb: Awaited<ReturnType<typeof createFactoryCoreDb>>,
  environmentPackage: AgentEnvironmentPackage,
  attemptId: string,
  identity: WorkerGovernanceBackendSessionIdentity
): Promise<void> {
  const store = new FsStore({ dataRoot: coreDb.dataRoot });
  try {
    store.getTurnById(environmentPackage.scope.turnId);
  } catch {
    await store.createTurn(
      environmentPackage.scope.workspaceId,
      environmentPackage.scope.threadId,
      'Factory backend fixture',
      environmentPackage.scope.triggerActor,
      null,
      {
        turnId: environmentPackage.scope.turnId,
        status: 'pending',
        agentId: environmentPackage.agent.agentId,
        executorKind: 'worker',
        captureCoverage: { scope: 'server', value: 'off' },
        agentAdmission: {
          threadId: environmentPackage.scope.threadId,
          scopeKind: 'chat',
          scopeRef: environmentPackage.scope.threadId,
          originalKey: `chat:${environmentPackage.scope.turnId}`,
        },
      }
    );
  }
  const workspaceDb = openWorkspaceDb(coreDb.dataRoot, environmentPackage.scope.workspaceId);
  try {
    if (
      workspaceDb.sqlite
        .prepare('SELECT 1 FROM control_executions WHERE work_id=?')
        .get(environmentPackage.scope.turnId)
    )
      return;
    const attempt = attempts.requireSchedulerExecutionAttempt(coreDb, attemptId);
    const journalIntents = await prepareWorkerTurnJournalIntents(
      workspaceDb,
      environmentPackage,
      attempt,
      {
        backendKind: identity.backendKind,
        targetId: identity.runtimeTargetId,
        allocationRef: attempt.bindingRef,
      }
    );
    await store.updateTurn(
      environmentPackage.scope.turnId,
      {
        agentId: environmentPackage.agent.agentId,
      },
      { journalIntents }
    );
  } finally {
    workspaceDb.sqlite.close();
  }
}

/** Adds the already-owned pre-effect backend anchor for direct backend-unit materialization. */
async function anchorNanoHostMaterialization(
  coreDb: Awaited<ReturnType<typeof createFactoryCoreDb>>,
  backend: WorkerGovernanceBackend,
  environmentPackage: AgentEnvironmentPackage,
  nativeCoreOwner = false,
  originalBackendSessionId?: string
): Promise<void> {
  const workspaceDb = openWorkspaceDb(coreDb.dataRoot, environmentPackage.scope.workspaceId);
  try {
    applyScopedMigrations(workspaceDb);
    if (AgentEnvironmentPackageSchema.safeParse(environmentPackage).success)
      await recordAgentEnvironmentPackageSnapshot(workspaceDb, {
        environmentPackage,
        createdAt: environmentPackage.createdAt,
      });
  } finally {
    workspaceDb.sqlite.close();
  }
  const internal = backend as WorkerGovernanceBackend & {
    requireAttemptId(packageSnapshotId: string): string;
  };
  const planned = await backend.planSession(environmentPackage);
  const identity =
    originalBackendSessionId === undefined
      ? planned
      : { ...planned, backendSessionId: originalBackendSessionId };
  let leaseId: string;
  try {
    leaseId = internal.requireAttemptId(environmentPackage.snapshotId);
  } catch {
    leaseId = testEntityId('attempt', `lease-fixture:${environmentPackage.snapshotId}`);
  }
  if (
    readTestEvidence(coreDb, (sqlite) =>
      sqlite.prepare('SELECT 1 FROM worker_backend_sessions WHERE attempt_id = ?').get(leaseId)
    )
  ) {
    return;
  }
  const target = await readAdmittedNanoHostNamed(coreDb, 'nanohost.runtime-target', {
    targetId: identity.runtimeTargetId,
  });
  if (!target?.physicalEpoch) throw new Error('Test materialization requires a physical Epoch.');
  let lease = coreDb.sqlite
    .prepare(
      'SELECT binding_ref AS sandboxBindingRef FROM scheduler_execution_attempts WHERE attempt_id = ?'
    )
    .get(leaseId) as { readonly sandboxBindingRef: string } | undefined;
  if (!lease) {
    const sandboxBindingRef = `lease-binding:${leaseId}`;
    bindNanoHostWorkerLineage(coreDb, environmentPackage, {
      attemptId: leaseId,
      sandboxBindingRef,
    });
    lease = { sandboxBindingRef };
  }
  await admitFactoryTurnJournal(coreDb, environmentPackage, leaseId, identity);
  if (nativeCoreOwner) {
    await recordWorkerBackendSessionMaterializing(coreDb, {
      identity,
      backendVersion: '0.0.99',
      backendLineage:
        environmentPackage.runtime.image.kind === 'reference'
          ? { kind: 'reference', imageRef: environmentPackage.runtime.image.ref }
          : {
              kind: 'build',
              buildArgumentsDigest: environmentPackage.runtime.image.argumentsDigest,
              buildContextDigest: environmentPackage.runtime.image.contextDigest,
              buildInputDigest: environmentPackage.runtime.image.input.digest,
              resultingImageDigest: `sha256:${'c'.repeat(64)}`,
            },
      lineage: environmentPackage.scope,
      sandboxBindingRef: lease.sandboxBindingRef,
      now: () => environmentPackage.createdAt,
    });
    return;
  }
  await mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
    sqlite
      .prepare(
        `INSERT INTO worker_backend_sessions (
         attempt_id, workspace_id, thread_id, turn_id, launch_id,
         package_snapshot_id, backend_kind, deployment_id, backend_version,
         backend_session_id, runtime_target_id, origin_physical_epoch,
         backend_lineage_json, sandbox_binding_ref, staging_directory_ref,
         transient_provider_instance_id, workspace_handoff_state, state,
         created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '0.0.99', ?, ?, ?, ?, ?, ?, ?,
         'pending', 'materializing', ?, ?)`
      )
      .run(
        leaseId,
        environmentPackage.scope.workspaceId,
        environmentPackage.scope.threadId,
        environmentPackage.scope.turnId,
        identity.launchId,
        identity.packageSnapshotId,
        identity.backendKind,
        identity.deploymentId,
        identity.backendSessionId,
        identity.runtimeTargetId,
        target.physicalEpoch,
        JSON.stringify(
          environmentPackage.runtime.image.kind === 'reference'
            ? { imageRef: environmentPackage.runtime.image.ref }
            : {
                buildArgumentsDigest: environmentPackage.runtime.image.argumentsDigest,
                buildContextDigest: environmentPackage.runtime.image.contextDigest,
                buildInputDigest: environmentPackage.runtime.image.input.digest,
                resultingImageDigest: `sha256:${'c'.repeat(64)}`,
              }
        ),
        lease?.sandboxBindingRef ?? `lease-binding:${leaseId}`,
        identity.stagingDirectoryRef,
        identity.transientProviderInstanceId,
        environmentPackage.createdAt,
        environmentPackage.createdAt
      )
  );
}

/** Reads the current Workspace audience through the same admitted owner and attempt lineage as production. */
function authorizeWorkerStorageContributorPrefix(
  coreDb: ReturnType<typeof openCoreDb>,
  attemptId: string | undefined,
  readSnapshot: AdmittedWorkerStorageAttachment['readSnapshot'] | undefined,
  authorize: (contributor: WorkerStorageContributor) => boolean = () => true
): WorkerStorageAudienceSelection['authorizeContributors'] {
  return async (contributors) => {
    if (!attemptId || !readSnapshot) {
      throw new Error('Worker storage fixture authorization requires an admitted attempt owner.');
    }
    if (!contributors.length) return { authorizedContributorRefs: [], proof: null };
    const attempt = attempts.requireSchedulerExecutionAttempt(coreDb, attemptId);
    const admission = attemptActionOwners.requireSchedulerAdmissionEntry(
      coreDb,
      attempt.queueEntryId
    );
    if (!attempt.launchId || !attempt.inputRef) {
      throw new Error('Worker storage fixture authorization requires a bound package attempt.');
    }
    const workspaceConfig = loadRuntimeConfig(coreDb.dataRoot).workspaceConfigs.find(
      (entry) => entry.workspaceId === attempt.workspaceId
    );
    const policy = workspaceConfig
      ? (workspaceConfig.config.workspace.policy?.mediation ?? { schemaVersion: 1, statements: [] })
      : null;
    const result = await readSnapshot('nanohost.core-workspace-storage-audience', [
      attempt.workspaceId,
      {
        workspaceId: attempt.workspaceId,
        threadId: attempt.threadId,
        turnId: attempt.turnId,
        triggerActor: admission.triggerActor,
        launchId: attempt.launchId,
        packageSnapshotId: attempt.inputRef,
        agentId: admission.requestedAgentId,
      },
      policy,
      contributors.map(({ workspaceId, threadId, contributorRef }) => ({
        workspaceId,
        threadId,
        contributorRef,
      })),
    ]);
    if (result.state !== 'ready') throw new Error(`NanoHost audience read: ${result.reason}`);
    const audience = result.value;
    const expected: string[] = [];
    for (const contributor of contributors) {
      if (!authorize(contributor)) break;
      expected.push(contributor.contributorRef);
    }
    if (
      expected.length !== audience.authorizedContributorRefs.length ||
      expected.some((ref, index) => audience.authorizedContributorRefs[index] !== ref)
    ) {
      throw new Error(
        'Worker storage fixture authorization predicate disagrees with the current Workspace audience.'
      );
    }
    return audience;
  };
}

/**
 * The backend's admitted storage attachment (`storageAttachmentAdmission`, keep identical): the open attempt's
 * exact ready RuntimeTarget on the root's admitted NanoHost owner. Undefined when the root has no admitted owner.
 */
async function _admittedTestStorageAttachment(
  coreDb: Awaited<ReturnType<typeof createFactoryCoreDb>>,
  attemptId: string,
  runtimeTargetId: string
): Promise<AdmittedWorkerStorageAttachment | undefined> {
  const nanoHost = currentAdmittedTestNanoHostOwner(coreDb);
  if (!nanoHost) return undefined;
  const target = await nanoHost.readRuntimeTarget(runtimeTargetId);
  if (target.state !== 'ready' || !target.value) return undefined;
  return {
    attemptId,
    target: target.value,
    readSnapshot: nanoHost.readSnapshot,
    write: nanoHost.writeStorageAttachment,
    expectedAttempt: { expectedAttemptBackendId: 'nanohost' },
  };
}

/**
 * Seeds an uncertain retained-storage association through the admitted Native storage writer, which owns the
 * `mark-unknown` transition after K8. Falls back to the legacy publisher on a root without an admitted owner.
 */
async function _markTestWorkerStorageUnknown(
  coreDb: Awaited<ReturnType<typeof createFactoryCoreDb>>,
  input: Parameters<typeof markWorkerStorageAttachmentUnknown>[1]
) {
  const owner = currentAdmittedTestNanoHostOwner(coreDb);
  return owner
    ? owner.workerStorageBinding({ ...input, kind: 'mark-unknown' })
    : markWorkerStorageAttachmentUnknown(coreDb, input);
}

/** Adds the attached retained-storage owner required by one directly-authored Sandbox fixture. */
async function _attachNanoHostStorageFixture(
  coreDb: Awaited<ReturnType<typeof createFactoryCoreDb>>,
  input: {
    readonly launchId: string;
    readonly deploymentId: string;
    readonly runtimeTargetId: string;
    readonly sandboxBindingRef: string;
    readonly threadId: string;
    readonly workspaceId: string;
  }
) {
  const layout = {
    family: 'openkit-worker',
    gid: 1000,
    platform: { architecture: 'amd64', os: 'linux' },
    targets: [{ target: '/sandbox' }, { target: '/workspace' }],
    uid: 1000,
    version: '1',
    workingDirectory: '/tmp/openkit-bootstrap',
  };
  // Production reserves the storage inside the Thread's open attempt, on the admitted NanoHost owner.
  const attemptId = coreDb.sqlite
    .prepare(
      `SELECT attempt_id FROM scheduler_execution_attempts WHERE thread_id = ? AND phase = 'open'
       ORDER BY created_at DESC, attempt_id DESC LIMIT 1`
    )
    .pluck()
    .get(input.threadId) as string | undefined;
  const reserveAndActivate = async (owner: AdmittedWorkerStorageAttachment | undefined) => {
    const reserved = await createAndReserveWorkerStorageAttachment(
      coreDb,
      {
        ...testVolumeAllocation(
          owner?.target.physicalEpoch ?? TEST_NANOHOST_PHYSICAL_EPOCH,
          new Date().toISOString(),
          input.sandboxBindingRef
        ),
        launchId: input.launchId,
        authorizeContributors: authorizeWorkerStorageContributorPrefix(
          coreDb,
          owner?.attemptId ?? attemptId,
          owner?.readSnapshot ?? currentAdmittedTestNanoHostOwner(coreDb)?.readSnapshot
        ),
        deploymentId: input.deploymentId,
        layout,
        purpose: 'work',
        responsibleUserId: 'usr_00000000-0000-7696-8ea8-dab52c9a8217',
        runtimeTargetId: input.runtimeTargetId,
        threadId: input.threadId,
        workspaceId: input.workspaceId,
      },
      owner
    );
    return await activateWorkerStorageAttachment(
      coreDb,
      {
        attachmentGeneration: reserved.attachmentGeneration,
        expectedRevision: reserved.revision,
        sandboxBindingRef: input.sandboxBindingRef,
        createOriginPhysicalEpoch: owner?.target.physicalEpoch ?? TEST_NANOHOST_PHYSICAL_EPOCH,
        storageRef: reserved.storageRef,
        targets: reserved.targets.map((target) => ({ ...target, initialized: true })),
      },
      owner
    );
  };
  // A Thread without an open attempt got its attached storage from an earlier attempt, as in production.
  if (!attemptId)
    return withHistoryStorageAttempt(
      coreDb,
      {
        label: `attach_${input.sandboxBindingRef}`,
        runtimeTargetId: input.runtimeTargetId,
        threadId: input.threadId,
        workspaceId: input.workspaceId,
      },
      reserveAndActivate
    );
  const nanoHost =
    currentAdmittedTestNanoHostOwner(coreDb) ??
    (await reopenAdmittedTestNanoHost(coreDb)).value.owner;
  const target = await nanoHost.readRuntimeTarget(input.runtimeTargetId);
  // Without a ready target the fixture keeps the unowned call, which production refuses.
  return reserveAndActivate(
    target.state === 'ready' && target.value
      ? {
          attemptId,
          target: target.value,
          readSnapshot: nanoHost.readSnapshot,
          write: nanoHost.writeStorageAttachment,
          expectedAttempt: { expectedAttemptBackendId: 'nanohost' },
        }
      : undefined
  );
}

/**
 * Runs storage history seeds inside one earlier attempt of the Thread, as production does: its queued
 * admission, an open attempt through the attempt owner, the storage writes bound to that attempt on the
 * admitted NanoHost owner, then a close without effects. Production refuses a storage write without an
 * attempt (the attempt-less owner gate is not wired), so history storage cannot be seeded outside one.
 */
async function withHistoryStorageAttempt<Value>(
  coreDb: ReturnType<typeof openCoreDb>,
  input: {
    readonly label: string;
    readonly runtimeTargetId: string;
    readonly threadId: string;
    readonly workspaceId: string;
    /** A live sibling keeps its attempt open after the storage writes. */
    readonly keepOpen?: boolean;
  },
  run: (owner: AdmittedWorkerStorageAttachment) => Promise<Value>
): Promise<Value> {
  let ownerUserId = coreDb.sqlite
    .prepare('SELECT owner_user_id FROM workspace_registry WHERE workspace_id = ?')
    .pluck()
    .get(input.workspaceId) as string | undefined;
  if (!ownerUserId) {
    // A Workspace that does not exist yet is owned by the factory packages' default trigger user,
    // as `authorizeNanoHostPackage` later records it.
    ownerUserId = 'usr_00000000-0000-7353-b5d8-71f1d581a738';
    insertFactoryUser(coreDb, ownerUserId);
    await ensureFactoryWorkspace(coreDb, input.workspaceId, ownerUserId);
    recordWorkspaceOwnerMembership({ coreDb, ownerUserId, workspaceId: input.workspaceId });
  }
  const entry = await createTestQueueEntry(coreDb, {
    backendId: 'nanohost',
    queueEntryId: `queue:history_${input.label}`,
    requestedAgentId: 'agent_worker',
    text: 'Earlier Turn that prepared the retained storage.',
    threadId: input.threadId,
    triggerActor: { kind: 'user', id: ownerUserId },
    turnId: testEntityId('tu', `history_${input.label}`),
    workspaceId: input.workspaceId,
  });
  const { attemptId } = await nativeAttemptOwners.createSchedulerExecutionAttempt(coreDb, {
    entry,
    preparationInput: { admission: entry },
  });
  const nanoHost =
    currentAdmittedTestNanoHostOwner(coreDb) ??
    (await reopenAdmittedTestNanoHost(coreDb)).value.owner;
  const target = await nanoHost.readRuntimeTarget(input.runtimeTargetId);
  if (target.state !== 'ready' || !target.value)
    throw new Error('History storage fixture target is not ready.');
  try {
    return await run({
      attemptId,
      target: target.value,
      readSnapshot: nanoHost.readSnapshot,
      write: nanoHost.writeStorageAttachment,
      expectedAttempt: { expectedAttemptBackendId: 'nanohost' },
    });
  } finally {
    if (!input.keepOpen)
      await nativeAttemptOwners.closeSchedulerExecutionAttemptWithoutEffects(coreDb, {
        attemptId,
        cause: 'worker-final-phase',
        noOutstandingEffects: true,
      });
  }
}

/** Completes the compatibility inputs omitted by narrow backend test fixtures. */
async function completeNanoHostPackage(input: {
  readonly [key: string]: unknown;
  readonly agentSetup?: ReturnType<typeof createTestAgentSetup>;
  readonly scope: Record<string, unknown>;
  readonly snapshotId: string;
  readonly workspace?: Record<string, unknown>;
}): Promise<AgentEnvironmentPackage> {
  const { agentSetup, ...packageInput } = input;
  const base = await resolveAgentEnvironmentPackage({
    captureCoverage: { scope: 'server', value: 'off' },
    launchId: String(input.scope.launchId ?? testEntityId('launch', 'as_factory_fixture')),
    agentSetup: agentSetup ?? createTestAgentSetup(),
    backend: { kind: 'openshell' },
    createdAt: '2026-08-21T00:00:00.000Z',
    requestId: 'request_factory_fixture',
    triggerActor: { kind: 'user', id: 'usr_00000000-0000-7353-b5d8-71f1d581a738' },
    turn: {
      completedAt: null,
      configVersion: null,
      durationMs: null,
      error: null,
      id: String(input.scope.turnId ?? testEntityId('tu', 'turn_factory_fixture')),
      items: [],
      startedAt: '2026-08-21T00:00:00.000Z',
      status: 'running',
      threadId: String(input.scope.threadId ?? 'th_00000000-0000-79ee-a2d0-3fba4a9c8530'),
      triggerActor: { kind: 'user', id: 'usr_00000000-0000-7353-b5d8-71f1d581a738' },
      owner: {
        kind: 'workspace',
        workspaceId: String(input.scope.workspaceId ?? 'ws_00000000-0000-7d70-aab0-c1f50b525f79'),
      },
    },
    turnInput: 'Run fixture',
    workspaceCwd: '/workspace',
    workspaceRoots: [],
  });
  // These image-effect fixtures represent retained pre-environment-aware packages.
  // New-resolution and native-environment regressions use explicit admitted records.
  delete base.runtime.environment;
  const runtime = input.runtime as Partial<AgentEnvironmentPackage['runtime']> | undefined;
  const extensions = input.extensions as AgentEnvironmentPackage['extensions'] | undefined;
  const baseOpenkit = base.extensions.openkit as Record<string, unknown>;
  const inputOpenkit = extensions?.openkit as Record<string, unknown> | undefined;
  const environmentPackage = {
    ...base,
    ...packageInput,
    runtime: {
      ...base.runtime,
      ...runtime,
      image: runtime?.image ?? base.runtime.image,
    },
    scope: { ...base.scope, requestId: `request:${input.scope.turnId}`, ...input.scope },
    workspace: { ...base.workspace, ...input.workspace },
    extensions: {
      ...base.extensions,
      ...extensions,
      openkit: { ...baseOpenkit, ...inputOpenkit },
    },
  } as AgentEnvironmentPackage;
  if (!inputOpenkit || !('workerStorage' in inputOpenkit)) {
    (environmentPackage.extensions.openkit as Record<string, unknown>).workerStorage = {
      ...(baseOpenkit.workerStorage as Record<string, unknown>),
      workSlotRef: workerStorageDefaultWorkSlotRef(
        environmentPackage.scope.workspaceId,
        environmentPackage.scope.threadId
      ),
    };
  }
  // Explicitly authored fixture changes need their own canonical key; resolver-produced AEPs bypass this fixture.
  if (!inputOpenkit || !('sessionWorkspace' in inputOpenkit)) {
    (environmentPackage.extensions.openkit as Record<string, unknown>).sessionWorkspace =
      planSessionWorkspaceMaterialization({ environmentPackage });
  }
  return environmentPackage;
}

/** Admits the unpublished successor whose independent claim authorizes resident retirement. */
async function admitFactoryRetirementSuccessor(
  coreDb: ReturnType<typeof openCoreDb>,
  store: FsStore,
  resident: AgentEnvironmentPackage,
  label: string
) {
  const environmentPackage = await completeNanoHostPackage({
    snapshotId: `snapshot_${label}`,
    runtime: resident.runtime,
    scope: {
      ...resident.scope,
      requestId: testEntityId('tu', `${label}_request`).slice(3),
      turnId: testEntityId('tu', label),
      launchId: testEntityId('launch', label),
    },
  });
  const scope = environmentPackage.scope;
  await store.createTurn(
    scope.workspaceId,
    scope.threadId,
    'Retire the original resident',
    scope.triggerActor,
    null,
    { turnId: scope.turnId, agentId: environmentPackage.agent.agentId }
  );
  const admissionAttemptId = testEntityId('attempt', label);
  bindNanoHostWorkerLineage(coreDb, environmentPackage, {
    attemptId: admissionAttemptId,
    sandboxBindingRef: `lease-binding:${label}`,
  });
  return { environmentPackage, admissionAttemptId, admissionLaunchId: scope.launchId };
}

/** Seeds an already accepted retained slot as an explicit starting fact of continuity fixtures. */
function _seedAcceptedRetainedSlot(
  coreDb: Awaited<ReturnType<typeof createFactoryCoreDb>>,
  environmentPackage: AgentEnvironmentPackage,
  storage: Awaited<ReturnType<typeof createAndReserveWorkerStorageAttachment>>,
  workSlot: string
): void {
  const db = openWorkspaceDb(coreDb.dataRoot, environmentPackage.scope.workspaceId);
  try {
    applyScopedMigrations(db);
    const identity = {
      workspaceId: environmentPackage.scope.workspaceId,
      storageRef: storage.storageRef,
      scopeDigest: storage.scopeDigest,
      attachmentGeneration: storage.attachmentGeneration,
      sandboxId: 'historical-sandbox',
      workSlot,
      collectionId: 'baseline',
      launchId: environmentPackage.scope.launchId,
      threadId: environmentPackage.scope.threadId,
      turnId: environmentPackage.scope.turnId,
      packageSnapshotId: environmentPackage.snapshotId,
    };
    authorizeWorkspaceBaselineInitialization(db, identity);
    const head = {
      tree: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
      manifest: 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391',
    };
    acceptWorkspaceBaseline(db, identity, head, head.tree);
  } finally {
    db.sqlite.close();
  }
}

/** Seeds one ready RuntimeTarget row and its monotone Host history row in Native SQLite. */
async function _seedTestNativeRuntimeTargetRow(
  coreDb: Awaited<ReturnType<typeof createFactoryCoreDb>>,
  input: {
    readonly targetId: string;
    readonly identityId: string;
    readonly deploymentId: string;
    readonly connectionGeneration: number;
    readonly physicalEpoch: string;
    readonly observedAt: string;
  }
) {
  await mutateAdmittedTestNanoHost(coreDb, (sqlite) => {
    sqlite
      .prepare(
        `INSERT INTO nanohost_runtime_targets (
           target_id, identity_id, deployment_id, connection_generation,
           predecessor_fenced, ready, fresh_empty, physical_epoch, receipt_store_id,
           observed_at, slot_count, lifecycle_state
         ) VALUES (?, ?, ?, ?, 1, 1, 1, ?, ?, ?, 1, 'Online')`
      )
      .run(
        input.targetId,
        input.identityId,
        input.deploymentId,
        input.connectionGeneration,
        input.physicalEpoch,
        TEST_CREATE_RECEIPT_STORE_ID,
        input.observedAt
      );
    sqlite
      .prepare(
        `INSERT OR IGNORE INTO nanohost_physical_epochs (
           deployment_id, runtime_target_id, physical_epoch, closed_up_to_generation
         ) VALUES (?, ?, ?, 0)`
      )
      .run(input.deploymentId, input.targetId, input.physicalEpoch);
  });
}

/** Retains one coherent historical Create and its immutable original writer pin (S5-ORIGINAL-CENSUS). */
async function _retainFixtureOriginalCreate(
  coreDb: Awaited<ReturnType<typeof createFactoryCoreDb>>,
  attemptId: string,
  incarnationId: string,
  storage: NonNullable<ReturnType<typeof getWorkerStorageBinding>>,
  connectionGeneration: number,
  originPhysicalEpoch: string
) {
  const { nanoHostCreateReservationRef } = await import('./execution-journal.js');
  const { pinNanoHostOriginalReservation } = await import('./worker-backend-session-records.js');
  const { requireNanoHostSnapshot } = await import('../storage/nanohost-observation.js');
  const bindingRef = storage.currentSandboxBindingRef!;
  expect(bindingRef).toBe('sandbox-binding-capacity-guard');
  const attempt = attempts.requireSchedulerExecutionAttempt(coreDb, attemptId);
  expect(attempt.bindingRef).toBe(bindingRef);
  const packageSnapshotId = attempt.inputRef!;
  const backendSessionId = nanoHostBackendSessionId(incarnationId, packageSnapshotId);
  const sandboxId = nanoHostSandboxId(incarnationId);
  await mutateAdmittedTestNanoHost(coreDb, (sqlite) => {
    expect(getWorkerBackendSession({ sqlite }, attemptId)).toMatchObject({
      backendSessionId,
      sandboxBindingRef: bindingRef,
    });
    pinNanoHostOriginalReservation({ sqlite }, coreDb, {
      attemptId,
      workspaceId: attempt.workspaceId,
      threadId: attempt.threadId,
      launchId: attempt.launchId!,
      runtimeTargetId: storage.runtimeTargetId,
      incarnationId,
      sandboxId,
      attachment: {
        kind: 'attached',
        storageRef: storage.storageRef,
        volumeId: storage.storageRef,
        attachmentGeneration: storage.attachmentGeneration,
        volumeGeneration: storage.attachmentGeneration,
      },
    });
  });
  const { requestId } = createNanoHostEffectRequest(
    { packageSnapshotId, backendSessionId },
    attemptId,
    'sandbox.create',
    {
      incarnationId,
      sandboxId,
      storage: {
        storageRef: storage.storageRef,
        scopeDigest: storage.scopeDigest,
        attachmentGeneration: storage.attachmentGeneration,
      },
    }
  );
  const store = new FsStore({ dataRoot: coreDb.dataRoot });
  const reservation = (state: 'prepared' | 'requested') =>
    nanoHostCreateReservationRef(requestId!, storage.attachmentGeneration, state);
  const intent = await beginWorkerTurnJournalStep(
    store,
    { dataRoot: coreDb.dataRoot, workspaceId: attempt.workspaceId },
    attempt.turnId,
    'materialize',
    { operation: 'sandbox.create', requestId, sequence: null, bindingRef },
    {
      attemptId,
      operationId: requestId,
      deadline: null,
      additionalAuthorityRef: reservation('prepared'),
      target: {
        backendKind: 'nanohost',
        targetId: storage.runtimeTargetId,
        allocationRef: bindingRef,
      },
      inputRefs: [
        attempt.turnId,
        packageSnapshotId,
        storage.storageRef,
        String(storage.attachmentGeneration),
        'identity_capacity_guard',
        String(connectionGeneration),
        originPhysicalEpoch,
      ],
    }
  );
  await store.writeWorkspaceExecutionJournalIntent(attempt.workspaceId, {
    ...intent,
    control: {
      ...intent.control,
      authorityRefs: intent.control.authorityRefs.map((ref) =>
        ref === reservation('prepared') ? reservation('requested') : ref
      ),
    },
  });
  const current = attempts.requireSchedulerExecutionAttempt(coreDb, attemptId);
  const proof = await requireNanoHostSnapshot(coreDb, 'nanohost.core-workspace-create-proof', [
    current.workspaceId,
    current,
    storage.runtimeTargetId,
    originPhysicalEpoch,
    'observe',
  ]);
  expect(proof?.subject.create.requestId).toBe(requestId);
}

type FactoryNanoHostPeerEffect = (
  requestOrConnection: object,
  carriedRequest?: NanoHostSessionEffectRequest
) => Promise<unknown>;

/** Fixture-only effect injection; production reaches it solely through the modeled object exchange. */
type FactoryNanoHostSessionDispatch = NanoHostSessionDispatch & {
  peerEffect: FactoryNanoHostPeerEffect;
};

/** Attaches a modeled `NanoHostObjectExchange` in-place so late peer overrides still intercept object calls. */
function withModeledObjectExchange<T extends FactoryNanoHostSessionDispatch>(
  dispatch: T,
  sharedLifecycle?: Parameters<typeof createModeledNanoHostObjectExchange>[0]['sharedLifecycle']
): T {
  const mutable = dispatch as T & {
    objectExchange?: NanoHostSessionDispatch['objectExchange'];
  };
  mutable.objectExchange = createModeledNanoHostObjectExchange({
    ...(sharedLifecycle ? { sharedLifecycle } : {}),
    effect: (request) => dispatch.peerEffect(request),
  });
  return dispatch;
}

/** Records NanoHost effects while optionally mutating authority during image.inspect. */
function createFactoryNanoHostDispatch(
  effects: NanoHostSessionEffectRequest[],
  hooks: {
    onImport?: (request: NanoHostSessionEffectRequest) => Promise<Record<string, unknown>>;
    onInspect?: () => void;
    inspectStorage?: (request: NanoHostSessionEffectRequest) => unknown;
    onRetirement?: () => void;
    onCollection?: (request: NanoHostSessionEffectRequest) => Promise<Record<string, unknown>>;
    onExport?: (request: NanoHostSessionEffectRequest) => Promise<Record<string, unknown>>;
    physicalEpoch?: string | (() => string);
  } = {}
): FactoryNanoHostSessionDispatch {
  return withModeledObjectExchange({
    async peerEffect(requestOrConnection: object, carriedRequest?: NanoHostSessionEffectRequest) {
      const request = carriedRequest ?? (requestOrConnection as NanoHostSessionEffectRequest);
      effects.push(request);
      if (request.kind === 'storage.inspect' && hooks.inspectStorage)
        return hooks.inspectStorage(request);
      if (request.kind === 'image.acquire')
        return {
          digest: String(request.input.imageReference).startsWith('sha256:')
            ? request.input.imageReference
            : `sha256:${'a'.repeat(64)}`,
        };
      if (request.kind === 'image.build') return { digest: `sha256:${'a'.repeat(64)}` };
      if (request.kind === 'image.inspect') {
        hooks.onInspect?.();
        return nanoHostImageInspection(request);
      }
      if (request.kind === 'sandbox.create') {
        const epoch =
          typeof hooks.physicalEpoch === 'function' ? hooks.physicalEpoch() : hooks.physicalEpoch;
        return nanoHostSandboxCreated(request, epoch);
      }
      if (request.kind === 'bridge.open') {
        return { accepted: true, integrationReady: true, state: 'open' };
      }
      if (request.kind === 'workspace.collect')
        return hooks.onCollection
          ? await hooks.onCollection(request)
          : request.input.mode === 'baseline'
            ? {
                requestId: request.requestId,
                outcome: 'baseline',
                head: {
                  tree: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
                  manifest: 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391',
                },
              }
            : { requestId: request.requestId, outcome: 'no_new_head', unstable: false };
      if (request.kind === 'file.export' && hooks.onExport) return await hooks.onExport(request);
      if (request.kind === 'reference.import')
        return hooks.onImport ? await hooks.onImport(request) : { state: 'imported' };
      if (request.kind === 'bridge.close' || request.kind === 'sandbox.delete') {
        hooks.onRetirement?.();
        const epoch =
          typeof hooks.physicalEpoch === 'function' ? hooks.physicalEpoch() : hooks.physicalEpoch;
        return request.kind === 'bridge.close'
          ? { state: 'closed' }
          : stockExactStopProof(request.input, epoch ?? TEST_NANOHOST_PHYSICAL_EPOCH);
      }
      throw new Error(`Unexpected NanoHost effect: ${request.kind}`);
    },
    async poll() {
      return null;
    },
    async result() {},
    async route() {
      throw new Error('Unexpected semantic route.');
    },
  });
}

/**
 * Materializes until storage activation aborts, leaving a created Sandbox and a reserved association.
 *
 * @param label Fixture identity suffix.
 * @param hooks Optional delete-time mutation or failure.
 * @returns The live attempt, still in `materializing`, with the activation trigger removed.
 */
async function _failLivePartialSandboxActivation(
  label: string,
  hooks: {
    readonly deleteError?: Error;
    readonly duringDelete?: (
      coreDb: Awaited<ReturnType<typeof createFactoryCoreDb>>,
      storageRef: string
    ) => void;
  } = {}
) {
  const coreDb = await createFactoryCoreDb();
  const effects: NanoHostSessionEffectRequest[] = [];
  const expectResultOnly = vi.fn(async () => {
    throw new Error('unexpected result-only recovery');
  });
  const sessionDispatch: NanoHostSessionDispatch = withModeledObjectExchange({
    async peerEffect(requestOrConnection: object, carriedRequest?: NanoHostSessionEffectRequest) {
      const request = carriedRequest ?? (requestOrConnection as NanoHostSessionEffectRequest);
      effects.push(request);
      if (request.kind === 'image.acquire') return { digest: `sha256:${'a'.repeat(64)}` };
      if (request.kind === 'image.inspect') return nanoHostImageInspection(request);
      if (request.kind === 'sandbox.create') return nanoHostSandboxCreated(request);
      if (request.kind === 'bridge.close' || request.kind === 'sandbox.delete') {
        if (request.kind === 'bridge.close') return { state: 'closed' };
        const original = effects.find(({ kind }) => kind === 'sandbox.create')!;
        const storageRef = String((original.input.storage as Record<string, unknown>).storageRef);
        hooks.duringDelete?.(coreDb, storageRef);
        if (hooks.deleteError) throw hooks.deleteError;
        return stockExactStopProof(request.input, TEST_NANOHOST_PHYSICAL_EPOCH);
      }
      throw new Error(`Unexpected NanoHost effect ${request.kind}.`);
    },
    expectResultOnly,
    async poll() {
      return null;
    },
    async result() {},
    async route() {
      throw new Error('Unexpected semantic route.');
    },
  });
  const environmentPackage = await completeNanoHostPackage({
    runtime: {
      image: { kind: 'reference', pullPolicy: 'if-not-present', ref: 'openkit/worker:test' },
    },
    scope: {
      launchId: testEntityId('launch', `as_${label}`),
      threadId: testEntityId('th', `thread_${label}`),
      turnId: testEntityId('tu', `turn_${label}`),
      workspaceId: testEntityId('ws', `ws_${label}`),
    },
    snapshotId: `aepsnap_${label}`,
  });
  await mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
    sqlite
      .prepare(
        `INSERT INTO nanohost_runtime_targets (
         target_id, identity_id, deployment_id, connection_generation,
         predecessor_fenced, ready, fresh_empty, physical_epoch, receipt_store_id, observed_at, slot_count, lifecycle_state
       ) VALUES (?, ?, ?, 1, 1, 1, 1, ?, '${TEST_CREATE_RECEIPT_STORE_ID}', ?, 1, 'Online')`
      )
      .run(
        `target_${label}`,
        `identity_${label}`,
        `deployment_${label}`,
        TEST_NANOHOST_PHYSICAL_EPOCH,
        environmentPackage.createdAt
      )
  );
  const runtime = createConfiguredWorkerLifecycleRuntime({
    releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
    coreDb,
    env: {},
    nanoHostSessionDispatch: sessionDispatch,
    workerControlGateway: new WorkerControlGateway(),
  });
  const backend = (
    runtime.turnExecutor as unknown as {
      readonly backend: WorkerGovernanceBackend & {
        requireAttemptId(packageSnapshotId: string): string;
        readonly sessions: Map<string, unknown>;
      };
    }
  ).backend;
  const leaseId = testEntityId('attempt', `lease_${label}`);
  backend.requireAttemptId = () => leaseId;
  await authorizeNanoHostPackage(coreDb, environmentPackage);
  await anchorNanoHostMaterialization(coreDb, backend, environmentPackage);
  // A persistent trigger is visible to the physical worker connection. A TEMP trigger would
  // remain local to this read-side fixture and would no longer exercise the native transaction.
  await mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
    sqlite.exec(`CREATE TRIGGER abort_${label}_activation
    BEFORE UPDATE ON worker_storage_bindings
    WHEN OLD.state = 'reserved' AND NEW.state = 'attached'
    BEGIN
      SELECT RAISE(ABORT, 'test activation write failure');
    END`)
  );
  try {
    await expect(
      backend.materialize(environmentPackage, {
        sandboxBindingRef: factoryPackageBinding(coreDb, environmentPackage),
        workspaceRoots: [],
      })
    ).rejects.toMatchObject({
      code: 'constraint',
      commit: 'not-committed',
      name: ControlStoreWorkerError.name,
    });
  } finally {
    await mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
      sqlite.exec(`DROP TRIGGER abort_${label}_activation`)
    );
  }
  const reserved = readTestEvidence(coreDb, (sqlite) =>
    sqlite
      .prepare(
        `SELECT storage_ref AS storageRef FROM worker_storage_bindings WHERE state = 'reserved'`
      )
      .get()
  ) as { readonly storageRef: string };
  expect(
    await readFactoryStorageBinding(coreDb, { storageRef: reserved.storageRef }.storageRef)
  ).toMatchObject({
    currentSandboxBindingRef: null,
    state: 'reserved',
  });
  expect(backend.sessions.has(environmentPackage.snapshotId)).toBe(false);
  expect(
    readTestEvidence(coreDb, (sqlite) =>
      sqlite.prepare('SELECT COUNT(*) AS count FROM sandbox_runtime_records').get()
    )
  ).toEqual({ count: 0 });
  expect(effects.map((effect) => effect.kind)).toEqual([
    'image.acquire',
    'image.inspect',
    'sandbox.create',
  ]);
  const identity = await backend.planSession(environmentPackage);
  await expect(runtime.cleanupBackendSession(identity)).rejects.toBeInstanceOf(
    NanoHostCleanupFencePendingError
  );
  expect(expectResultOnly).not.toHaveBeenCalled();
  expect(effects).toHaveLength(3);
  const create = effects[2]!;
  const recoverCreate = async () => {
    if (!create.consumeResult) throw new Error('The original Create consumer is unavailable.');
    await create.consumeResult(nanoHostSandboxCreated(create));
  };
  const cleanup = async () => {
    if (!runtime.cleanupPreparation)
      throw new Error('The preparation cleanup owner is unavailable.');
    const current = attempts.requireSchedulerExecutionAttempt(coreDb, leaseId);
    const closing =
      current.phase === 'open'
        ? attempts.markSchedulerExecutionAttemptClosing(coreDb, {
            attemptId: leaseId,
            cause: 'turn-start-failed',
          })
        : current;
    return runtime.cleanupPreparation(
      closing,
      () => true,
      () => new Date().toISOString()
    );
  };
  return {
    cleanup,
    coreDb,
    effects,
    environmentPackage,
    expectResultOnly,
    identity,
    leaseId,
    recoverCreate,
    storageRef: reserved.storageRef,
  };
}

/** Builds one nonmember server-admin AEP with live admission, plan, and lease records. */
async function prepareNonmemberAdminWorkerStorage(label: string) {
  const coreDb = await createFactoryCoreDb();
  const effects: NanoHostSessionEffectRequest[] = [];
  const hooks: { onInspect?: () => void } = {};
  const adminUserId = 'usr_00000000-0000-7608-82c1-24d471dc8ebe';
  const ownerUserId = 'usr_00000000-0000-7616-b399-55d24068709b';
  const tokenId = `token_${label}`;
  const workspaceId = testEntityId('ws', `workspace_${label}`);
  const environmentPackage = await completeNanoHostPackage({
    scope: {
      launchId: testEntityId('launch', `as_${label}`),
      threadId: testEntityId('th', `thread_${label}`),
      turnId: testEntityId('tu', `turn_${label}`),
      triggerActor: { kind: 'user', id: adminUserId },
      workspaceId,
    },
    snapshotId: `aepsnap_${label}`,
  });
  await mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
    sqlite
      .prepare(
        `INSERT INTO nanohost_runtime_targets (
         target_id, identity_id, deployment_id, connection_generation,
         predecessor_fenced, ready, fresh_empty, physical_epoch, receipt_store_id, observed_at, slot_count, lifecycle_state
       ) VALUES (?, ?, ?, 1, 1, 1, 1, '${TEST_NANOHOST_PHYSICAL_EPOCH}', '${TEST_CREATE_RECEIPT_STORE_ID}', ?, 1, 'Online')`
      )
      .run(
        `target_${label}`,
        `identity_${label}`,
        `deployment_${label}`,
        environmentPackage.createdAt
      )
  );
  await authorizeNanoHostPackage(coreDb, environmentPackage, {
    membership: false,
    ownerUserId,
  });
  createOpenKitAccessTokenRecord(coreDb, {
    expiresAt: '2099-01-01T00:00:00.000Z',
    ownerUserId: adminUserId,
    scope: 'server-admin',
    tokenId,
    workspaceIds: [],
  });
  bindNanoHostWorkerLineage(coreDb, environmentPackage, {
    attemptId: testEntityId('attempt', `lease-fixture:${environmentPackage.snapshotId}`),
    sandboxBindingRef: `lease-binding:${label}`,
    serverAdminTokenId: tokenId,
  });
  const currentConfiguration = createInMemoryRuntimeConfigSnapshot({
    dataRoot: coreDb.dataRoot,
    workspaceConfigs: loadRuntimeConfig(coreDb.dataRoot).workspaceConfigs,
  });
  await publishNativeTaskFixturePolicy(coreDb, currentConfiguration);
  const nanoHostStorage = currentAdmittedTestNanoHostStorage(coreDb);
  if (!nanoHostStorage) throw new Error('Fixture has no admitted NanoHost storage.');
  const runtime = createConfiguredWorkerLifecycleRuntime({
    releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
    readRuntimeConfig: () => currentConfiguration,
    coreDb,
    env: {},
    nanoHostSessionDispatch: withStockIdleDeleteReception(
      coreDb,
      withModeledObjectExchange(createFactoryNanoHostDispatch(effects, hooks), {
        coreDb,
        storage: nanoHostStorage,
        targetId: `target_${label}`,
        identityId: `identity_${label}`,
        deploymentId: `deployment_${label}`,
        physicalEpoch: TEST_NANOHOST_PHYSICAL_EPOCH,
        connectionGeneration: 1,
        receiptStoreId: TEST_CREATE_RECEIPT_STORE_ID,
      })
    ),
    workerControlGateway: new WorkerControlGateway(),
  });
  const backend = (runtime.turnExecutor as unknown as { readonly backend: WorkerGovernanceBackend })
    .backend;
  await anchorNanoHostMaterialization(coreDb, backend, environmentPackage);
  return {
    currentConfiguration,
    adminUserId,
    backend,
    coreDb,
    effects,
    environmentPackage,
    hooks,
    ownerUserId,
    runtime,
    tokenId,
    workspaceId,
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

// Production writes Harness and backend-session rows through the admitted NanoHost owner (`turn-executor-factory.ts`
// `harnessWriter`, the configured `nanoHostRecovery` joins). Fixture seeds of the same rows use that owner when the
// root has one; a root without an admitted opening keeps the Core frame and its refusal.
function fixtureHarnessWriter(coreDb: ReturnType<typeof openCoreDb>) {
  return currentAdmittedTestNanoHostOwner(coreDb) ?? coreDb;
}
const createNanoHostHarnessRuntime = (
  coreDb: ReturnType<typeof openCoreDb>,
  input: Parameters<typeof harnessRecords.createNanoHostHarnessRuntime>[1]
) => createTestHarnessOnReadySandbox(coreDb, fixtureHarnessWriter(coreDb), input);
const openNanoHostHarnessHandle = (
  coreDb: ReturnType<typeof openCoreDb>,
  input: Parameters<typeof harnessRecords.openNanoHostHarnessHandle>[1]
) => harnessRecords.openNanoHostHarnessHandle(fixtureHarnessWriter(coreDb), input);
const markNanoHostHarnessOperationUnknown = (
  coreDb: ReturnType<typeof openCoreDb>,
  input: Parameters<typeof harnessRecords.markNanoHostHarnessOperationUnknown>[1]
) => harnessRecords.markNanoHostHarnessOperationUnknown(fixtureHarnessWriter(coreDb), input);
const dispatchNanoHostHarnessOperation = (
  coreDb: ReturnType<typeof openCoreDb>,
  input: Parameters<typeof harnessRecords.dispatchNanoHostHarnessOperation>[1]
) => {
  const owner = currentAdmittedTestNanoHostOwner(coreDb);
  return owner
    ? owner.harnessTurnLifecycle.dispatch(input)
    : harnessRecords.dispatchNanoHostHarnessOperation(coreDb, input, {
        owner: coreDb,
        participantOwner: testNanoHostParticipantOwner,
      });
};
const queueNanoHostHarnessOperation = (
  coreDb: ReturnType<typeof openCoreDb>,
  input: Parameters<typeof queueTestPreparedHarnessOperation>[1]
) =>
  queueTestPreparedHarnessOperation(
    coreDb,
    input,
    currentAdmittedTestNanoHostOwner(coreDb)?.harnessTurnLifecycle
  );
const _settleNanoHostHarnessOperation = (
  coreDb: ReturnType<typeof openCoreDb>,
  input: Parameters<typeof harnessRecords.settleNanoHostHarnessOperation>[1]
) =>
  harnessRecords.settleNanoHostHarnessOperation(
    coreDb,
    input,
    currentAdmittedTestNanoHostOwner(coreDb)?.harnessTurnLifecycle,
    testNanoHostParticipantOwner
  );
const transitionWorkerBackendSessionState = async (
  coreDb: ReturnType<typeof openCoreDb>,
  input: Parameters<typeof backendSessionWriters.transitionWorkerBackendSessionState>[1]
) => {
  const owner = currentAdmittedTestNanoHostOwner(coreDb);
  if (!owner) return backendSessionWriters.transitionWorkerBackendSessionState(coreDb, input);
  const { now, ...facts } = input;
  return owner.backendSession({
    kind: 'transition',
    ...facts,
    ...(now ? { observedAt: now() } : {}),
  }) as ReturnType<typeof backendSessionWriters.transitionWorkerBackendSessionState>;
};

/** Reads current authored Policy after each fixture creates its owned Workspace. */
function createConfiguredWorkerLifecycleRuntime(
  options: Parameters<typeof createWorkerLifecycleOwner>[0] = {}
) {
  // Production always joins the admitted NanoHost owner (`app.ts`, `index.ts`); the fixture runs that configuration.
  const owner =
    options.coreDb && !options.nanoHostRecovery
      ? currentAdmittedTestNanoHostOwner(options.coreDb)
      : undefined;
  return createWorkerLifecycleOwner({
    ...options,
    ...(owner ? { nanoHostRecovery: testNanoHostRecoveryJoins({ value: { owner } }) } : {}),
    readRuntimeConfig:
      options.readRuntimeConfig ??
      (() =>
        options.coreDb
          ? loadRuntimeConfig(options.coreDb.dataRoot)
          : createInMemoryRuntimeConfigSnapshot({ dataRoot: null })),
  });
}

describe('createConfiguredTurnExecutor', () => {
  async function arrangeD17Restart(
    adoptionPoll: 'exact' | 'first-mismatch' | 'repeat-mismatch',
    observeAdoptionFirstPoll?: (reply: { status: number; body: string }) => void,
    places?: number,
    afterAdoptionReceipt?: () => Promise<void>
  ) {
    const coreDb = await createFactoryCoreDb();
    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    const ownerUserId = ensureLocalUser(coreDb);
    const workspaceId = DEMO_WORKSPACE_ID;
    recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId });
    const manifest = createTestAgentSetup({
      imageRef: `sha256:${'a'.repeat(64)}`,
      requiredCapabilities: ['trusted-worker-inference-relay'],
    }).manifest;
    const freshManifest = createTestAgentSetup({
      agentId: 'agent_codex_fresh_slot',
      imageRef: `sha256:${'c'.repeat(64)}`,
      requiredCapabilities: ['trusted-worker-inference-relay'],
    }).manifest;
    await admitTestNativeEnvironmentForRoot(coreDb, freshManifest);
    const config = loadRuntimeConfig(coreDb.dataRoot);
    const options = {
      adoptionPoll,
      ...(observeAdoptionFirstPoll ? { observeAdoptionFirstPoll } : {}),
      ...(afterAdoptionReceipt ? { afterAdoptionReceipt } : {}),
      readRuntimeConfig: () =>
        createInMemoryRuntimeConfigSnapshot({
          ...config,
          ...(places
            ? {
                openKitConfig: {
                  ...config.openKitConfig,
                  nanohost: { ...config.openKitConfig.nanohost, maxActiveTurnsPerSandbox: places },
                },
              }
            : {}),
          agentManifests: [manifest, freshManifest],
          gatewayConfig: createTestGatewayConfig(),
          providerRegistry: new ProviderRegistry([
            {
              id: 'agent-openrouter',
              displayName: 'D17 proof',
              kind: 'local',
              models: ['openai/gpt-5.2'],
            },
          ]),
        }),
    };
    const makeEntry = async (
      seed: string,
      freshThreadId?: string,
      selectedStorage?: Parameters<typeof createTestQueueEntry>[1]['workerStorageChoice']
    ) => {
      const entry = await createTestQueueEntry(coreDb, {
        backendId: 'nanohost',
        queueEntryId: `queue:d17:${seed}`,
        requestId: testEntityId('tu', `d17-request-${seed}`).slice(3),
        requestedAgentId: freshThreadId ? freshManifest.id : manifest.id,
        workspaceId,
        threadId: freshThreadId ?? DEMO_THREAD_ID,
        turnId: testEntityId('tu', `d17-turn-${seed}`),
        ...(freshThreadId
          ? { workerStorageChoice: { kind: 'fresh', goalId: null, taskId: null } }
          : selectedStorage
            ? { workerStorageChoice: selectedStorage }
            : {}),
        text: `Use the ${seed} binding.`,
        triggerActor: { kind: 'user', id: ownerUserId },
      });
      await publishFactoryAdmission(store, entry);
      return entry;
    };
    const launchId = testEntityId('launch', 'd17-original-session');
    const firstAttemptId = testEntityId('attempt', 'd17-original-attempt');
    const first = await createNativeTaskAdmissionFixture(coreDb, store, options);
    onTestFinished(async () => {
      await first.restore();
    });
    const original = await first.admitTurn(await makeEntry('original'), {
      attemptId: firstAttemptId,
      launchId,
      candidateLaunchId: launchId,
    });
    onTestFinished(original.cleanup);
    await original.complete();
    const originalAnchor = await readAdmittedBackendSession(coreDb, firstAttemptId);
    expect(originalAnchor?.originalPlacement).toBeDefined();
    await first.restore();
    const restarted = await createNativeTaskAdmissionFixture(coreDb, store, options, first.outside);
    onTestFinished(async () => {
      await restarted.restore();
    });
    return {
      coreDb,
      store,
      workspaceId,
      originalAnchor,
      firstAttemptId,
      launchId,
      makeEntry,
      restarted,
    };
  }

  it('SC-01/D17/T1: a pre-boot Claimed member is inspected while the successor is Queued and BIND reuses its place', async () => {
    const polls: Array<{
      response: { status: number; body: string };
      turnStatus: string;
      t1: unknown;
    }> = [];
    let readCut!: () => { turnStatus: string; t1: unknown };
    const f = await arrangeD17Restart(
      'exact',
      (response) => polls.push({ response, ...readCut() }),
      1
    );
    const entry = await f.makeEntry('successor-t1');
    const attemptId = testEntityId('attempt', 'd17-successor-t1');
    readCut = () => {
      const db = openWorkspaceReadDb(f.coreDb.dataRoot, f.workspaceId);
      try {
        return {
          turnStatus: f.store.getTurnById(entry.turnId).status,
          t1: readDurableOriginalCommitByRequestId(db.sqlite, entry.turnId),
        };
      } finally {
        db.sqlite.close();
      }
    };
    const original = f.originalAnchor!.originalPlacement!;
    const census = async () => {
      const snapshot = await readAdmittedNanoHostNamed(f.coreDb, 'nanohost.prebind-census', [
        { sandboxBindingRef: f.originalAnchor!.sandboxBindingRef },
      ]);
      if (!snapshot || snapshot.sandbox.sandboxRuntimeId !== original.incarnationId)
        throw new Error('The retained pre-boot Sandbox census is unavailable.');
      const adoption = readTestEvidence(
        f.coreDb,
        (sqlite) =>
          sqlite
            .prepare(
              'SELECT adoption_boot_id AS boot FROM sandbox_runtime_records WHERE sandbox_runtime_id=?'
            )
            .get(original.incarnationId) as { boot: string | null } | undefined
      );
      return {
        sandbox: {
          epoch: snapshot.sandbox.physicalEpoch,
          revision: snapshot.sandbox.membershipRevision,
          places: snapshot.sandbox.maxActiveTurns,
          boot: adoption?.boot ?? null,
        },
        members: snapshot.rows.map((row) => ({
          id: row.participantId,
          state: row.participantState,
        })),
      };
    };
    const before = await census();
    expect(before.sandbox).toMatchObject({ epoch: original.originalEpoch, places: 1, boot: null });
    expect(before.members).toMatchObject([{ state: 'claimed' }]);
    const firstRun = await readAdmittedNanoHostNamed(f.coreDb, 'nanohost.core-workspace-run', [
      f.workspaceId,
      { attemptId: f.firstAttemptId, mode: 'preflight' },
    ]);
    expect(firstRun?.durable).toMatchObject({
      attemptId: f.firstAttemptId,
      incarnationId: original.incarnationId,
      participantId: before.members[0]!.id,
    });
    const successor = await f.restarted.admitTurn(entry, {
      attemptId,
      launchId: f.launchId,
      candidateLaunchId: testEntityId('launch', 'd17-successor-t1-alternate'),
    });
    onTestFinished(successor.cleanup);
    expect(polls).toHaveLength(1);
    expect
      .soft(polls[0])
      .toMatchObject({ turnStatus: 'pending', t1: null, response: { status: 200 } });
    const inspect = JSON.parse(polls[0]!.response.body);
    expect(inspect.operation).toBe('session.inspect');
    expect(inspect.runOccurrenceId ?? null).toBeNull();
    expect(inspect.body).not.toHaveProperty('runOccurrenceId');
    const after = await census();
    expect(after.sandbox).toMatchObject({ ...before.sandbox, boot: expect.any(String) });
    expect(after.members).toMatchObject([{ id: before.members[0]!.id, state: 'claimed' }]);
    const bind = readTestEvidence(f.coreDb, (sqlite) =>
      readDurableOriginalCommitByKey(
        sqlite,
        `participant-bind:${before.members[0]!.id}:${attemptId}`
      )
    );
    expect.soft(bind).toMatchObject({ requestId: attemptId, committedState: 'Claimed' });
    if (bind)
      expect(JSON.parse(bind.intentJson)).toMatchObject({
        participantId: before.members[0]!.id,
        turnId: entry.turnId,
        sandboxRuntimeId: original.incarnationId,
        runOccurrenceId: attemptId,
      });
    expect(readCut()).toMatchObject({ turnStatus: 'running', t1: { edgeId: 'T1' } });
    expect(f.restarted.effects.filter(({ kind }) => kind === 'sandbox.create')).toHaveLength(1);
    expect(f.restarted.effects.filter(({ kind }) => kind === 'sandbox.delete')).toEqual([]);
    await successor.complete();
  });

  it('SC-09/D17: stale storage selection refuses before inspecting any retained pre-boot member', async () => {
    const f = await arrangeD17Restart(
      'exact',
      () => {
        throw new Error('The stale storage selection sent a pre-bind inspect.');
      },
      1
    );
    const original = f.originalAnchor!;
    const read = () =>
      readTestEvidence(f.coreDb, (sqlite) => ({
        storage: getWorkerStorageBindingForSandbox({ sqlite }, original),
        sandbox: sqlite
          .prepare('SELECT * FROM sandbox_runtime_records WHERE sandbox_runtime_id=?')
          .get(original.originalPlacement!.incarnationId),
        members: sqlite
          .prepare(
            'SELECT * FROM sandbox_participants WHERE sandbox_incarnation=? ORDER BY participant_id'
          )
          .all(original.originalPlacement!.incarnationId),
      }));
    const retained = read();
    expect(retained.storage?.state).toBe('attached');
    expect(retained.storage?.currentWorkSlotRef).toBeTruthy();
    const entry = await f.makeEntry('stale-t1', undefined, {
      kind: 'selected',
      purpose: 'work',
      goalId: null,
      taskId: null,
      storageRef: retained.storage!.storageRef,
      expectedRevision: retained.storage!.revision - 1,
      reuseWorkSlotRef: retained.storage!.currentWorkSlotRef!,
    });
    await expect(
      f.restarted.admitTurn(entry, {
        attemptId: testEntityId('attempt', 'd17-stale-t1'),
        launchId: f.launchId,
        candidateLaunchId: testEntityId('launch', 'd17-stale-t1-no-replacement'),
      })
    ).rejects.toThrow();
    expect(f.restarted.adoptionCarriages).toEqual([]);
    expect(f.restarted.effects.filter(({ kind }) => kind === 'sandbox.delete')).toEqual([]);
    expect(read()).toEqual(retained);
    expect(f.store.getTurnById(entry.turnId)).toMatchObject({
      status: 'failed',
      error: { code: 'revision_conflict' },
    });
    const workspace = openWorkspaceReadDb(f.coreDb.dataRoot, f.workspaceId);
    try {
      expect(readDurableOriginalCommitByRequestId(workspace.sqlite, entry.turnId)).toMatchObject({
        edgeId: 'T2',
      });
    } finally {
      workspace.sqlite.close();
    }
  });

  it('SC-05/D17: an accepted old-Epoch inspect cannot authorize adoption or BIND after a new H2', async () => {
    const nextEpoch = 'hepoch_019af584-0001-7abc-8123-456789abcdef';
    const attemptId = testEntityId('attempt', 'd17-epoch-race');
    let advance!: () => Promise<void>;
    let advanced = false;
    const f = await arrangeD17Restart('exact', undefined, 1, () => advance());
    const { incarnationId, originalEpoch, targetId } = f.originalAnchor!.originalPlacement!;
    const currentTarget = async () =>
      await readAdmittedNanoHostNamed(f.coreDb, 'nanohost.runtime-target', { targetId: targetId });
    const adoption = () =>
      readTestEvidence(f.coreDb, (sqlite) =>
        sqlite
          .prepare(`SELECT adoption_boot_id AS boot, adoption_membership_revision AS revision
        FROM sandbox_runtime_records WHERE sandbox_runtime_id=?`)
          .get(incarnationId)
      );
    const originalMember = readTestEvidence(
      f.coreDb,
      (sqlite) =>
        sqlite
          .prepare('SELECT participant_id FROM sandbox_participants WHERE sandbox_incarnation=?')
          .pluck()
          .get(incarnationId) as string
    );
    advance = async () => {
      expect(f.restarted.adoptionCarriages).toMatchObject([
        { firstStatus: 200, resultStatus: 204 },
      ]);
      expect(adoption()).toEqual({ boot: null, revision: null });
      const old = (await currentTarget())!;
      expect(old.physicalEpoch).toBe(originalEpoch);
      const allocated = await transitionTestNativeRuntimeTargetFields('allocate', f.coreDb, {
        identityId: old.identityId,
        deploymentId: old.deploymentId,
        targetId,
        observedAt: new Date().toISOString(),
      });
      // A rebooted daemon reports an empty census, not the old process on the new Epoch.
      await withStockNanoHostStopPeer(
        f.coreDb,
        { ...allocated, physicalEpoch: nextEpoch },
        async () => {
          expect(await currentTarget()).toMatchObject({
            ready: true,
            physicalEpoch: nextEpoch,
            connectionGeneration: old.connectionGeneration + 1,
          });
          advanced = true;
        }
      );
    };
    const entry = await f.makeEntry('epoch-change');
    const outcome = await f.restarted
      .admitTurn(entry, {
        attemptId,
        launchId: f.launchId,
        candidateLaunchId: testEntityId('launch', 'd17-epoch-race-candidate'),
      })
      .then(
        (admitted) => ({ admitted }),
        (error: unknown) => ({ error })
      );
    if ('admitted' in outcome) onTestFinished(outcome.admitted.cleanup);
    expect(advanced, 'The real replacement H2 must reach Online before checking adoption.').toBe(
      true
    );
    expect(adoption()).toEqual({ boot: null, revision: null });
    expect(
      readTestEvidence(f.coreDb, (sqlite) =>
        readDurableOriginalCommitByKey(sqlite, `participant-bind:${originalMember}:${attemptId}`)
      )
    ).toBeNull();
    const db = openWorkspaceReadDb(f.coreDb.dataRoot, f.workspaceId);
    try {
      // A fresh placement is allowed; no committed T1 can use the old incarnation.
      const t1 = db.sqlite
        .prepare(`SELECT intent_json FROM lifecycle_original_commits
        WHERE edge_id='T1' AND request_id=?`)
        .all(entry.turnId);
      expect(JSON.stringify(t1)).not.toContain(incarnationId);
    } finally {
      db.sqlite.close();
    }
  }, 120_000);

  it('L0/G1/G2: cross-DB replay retains one exact T1 and a delayed older-run report cannot rewrite the Thread', async () => {
    const writer = getControlStoreWorkerClient();
    const journal = writer.journal.bind(writer);
    const firstAttemptId = testEntityId('attempt', 'd17-original-attempt');
    let delayed: Parameters<typeof journal> | undefined;
    const hold = vi.spyOn(writer, 'journal').mockImplementation(async (...args) => {
      if (
        args[1].kind === 'record-sandbox-turn-session' &&
        args[1].reservation.attemptId === firstAttemptId
      ) {
        delayed = args;
        return 'null';
      }
      return journal(...args);
    });
    onTestFinished(() => {
      hold.mockRestore();
    });
    const f = await arrangeD17Restart('exact', undefined, 1);
    hold.mockRestore();
    const original = f.originalAnchor!;
    const entry = await f.makeEntry('cross-db-replay');
    const attemptId = testEntityId('attempt', 't1-cross-db-replay');
    const successor = await f.restarted.admitTurn(entry, {
      attemptId,
      launchId: f.launchId,
      candidateLaunchId: testEntityId('launch', 't1-cross-db-replay-candidate'),
    });
    onTestFinished(successor.cleanup);
    const workspace = <T>(read: (db: ReturnType<typeof openWorkspaceReadDb>['sqlite']) => T) => {
      const scoped = openWorkspaceReadDb(f.coreDb.dataRoot, f.workspaceId);
      try {
        return read(scoped.sqlite);
      } finally {
        scoped.sqlite.close();
      }
    };
    const t1For = (turnId: string) =>
      workspace((sqlite) => {
        const row = sqlite
          .prepare(`SELECT original_key AS key FROM lifecycle_original_commits
        WHERE edge_id='T1' AND request_id=?`)
          .all(turnId) as { key: string }[];
        expect(row).toHaveLength(1);
        return readDurableOriginalCommitByKey(sqlite, row[0]!.key)!;
      });
    const receipt = t1For(entry.turnId);
    const intent = JSON.parse(receipt.intentJson);
    const reservation = SandboxTurnAdmissionSchema.parse(intent.sandboxAdmission);
    const prior = t1For(original.turnId);
    const previous = SandboxTurnAdmissionSchema.parse(
      JSON.parse(prior.intentJson).sandboxAdmission
    );
    const native = () =>
      readTestEvidence(f.coreDb, (sqlite) => ({
        member: sqlite
          .prepare(`SELECT participant_id, state, run_occurrence_id
        FROM sandbox_participants WHERE sandbox_incarnation=? ORDER BY participant_id`)
          .all(reservation.incarnationId),
        revision: sqlite
          .prepare(`SELECT membership_revision FROM sandbox_runtime_records
        WHERE sandbox_runtime_id=?`)
          .pluck()
          .get(reservation.incarnationId),
        claim: readDurableOriginalCommitByKey(
          sqlite,
          `participant-run:${attemptId}:${reservation.operationId}`
        ),
        previousReport: readDurableOriginalCommitByKey(
          sqlite,
          `participant-run-session:${previous.attemptId}`
        ),
      }));
    const thread = () =>
      workspace(
        (sqlite) =>
          sqlite
            .prepare('SELECT revision, record_json FROM control_threads WHERE id=?')
            .get(entry.threadId) as { revision: number; record_json: string }
      );
    const before = native();
    const beforeThread = thread();
    expect(JSON.parse(beforeThread.record_json).threadBinding).toMatchObject({
      currentRun: attemptId,
    });
    expect(before.member).toEqual([
      {
        participant_id: intent.sandboxParticipantId,
        state: 'claimed',
        run_occurrence_id: attemptId,
      },
    ]);
    expect(before.claim).toMatchObject({ committedState: 'Claimed' });
    expect(before.previousReport).toMatchObject({ committedState: 'SessionReported' });
    const locator = (attempt: string) => ({
      dataRoot: f.coreDb.dataRoot,
      attempt: attempts.requireSchedulerExecutionAttempt(f.coreDb, attempt),
    });
    const replay = (input = reservation) =>
      writer.journal(locator(attemptId), {
        kind: 'admit-sandbox-turn',
        reservation: input,
      });
    expect(JSON.parse(await replay())).toEqual({
      threadRevision: intent.threadRevision,
      turnRevision: intent.turnRevision,
    });
    const changedSession =
      reservation.requestedSession === null ? `sha256:${'d'.repeat(64)}` : null;
    await expect(replay({ ...reservation, requestedSession: changedSession })).rejects.toThrow();
    const { digest } = JSON.parse(before.previousReport!.intentJson) as { digest: string };
    const older = `turn-session-report:${previous.attemptId}`;
    const history = () => workspace((sqlite) => readDurableOriginalCommitByKey(sqlite, older));
    // Reconciliation has already delivered the Native digest. Delayed delivery is an exact replay.
    const recovered = history();
    expect(recovered).toMatchObject({ committedState: 'SessionReported' });
    expect(delayed?.[1]).toEqual({
      kind: 'record-sandbox-turn-session',
      reservation: previous,
      digest,
    });
    await expect(journal(...delayed!)).resolves.toBe('null');
    const retained = history();
    expect(retained).toEqual(recovered);
    expect(JSON.parse(retained!.intentJson)).toMatchObject({
      runId: previous.attemptId,
      sessionRef: `sha256:${digest}`,
    });
    await expect(journal(...delayed!)).resolves.toBe('null');
    await expect(
      journal(delayed![0], {
        kind: 'record-sandbox-turn-session',
        reservation: previous,
        digest: digest === 'e'.repeat(64) ? 'f'.repeat(64) : 'e'.repeat(64),
      })
    ).rejects.toThrow();
    expect(history()).toEqual(retained);
    expect(t1For(entry.turnId)).toEqual(receipt);
    expect(thread()).toEqual(beforeThread);
    expect(native()).toEqual(before);
    expect(f.restarted.executor.launches).toBe(1);
    await successor.complete();
  }, 120_000);

  it.each(['first-mismatch', 'repeat-mismatch'] as const)(
    'D17: a %s pins only the original and admits an independent fresh slot',
    async (adoptionPoll) => {
      const {
        coreDb,
        store,
        workspaceId,
        originalAnchor,
        firstAttemptId,
        launchId,
        makeEntry,
        restarted,
      } = await arrangeD17Restart(adoptionPoll);
      const { incarnationId, targetId: runtimeTargetId } = originalAnchor!.originalPlacement!;
      await mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
        setTestNanoHostSandboxSlots(sqlite, runtimeTargetId, 2)
      );
      const attemptId = testEntityId('attempt', 'd17-refused-warm');
      await expect(
        restarted.admitTurn(await makeEntry('refused-warm'), {
          attemptId,
          launchId,
          candidateLaunchId: testEntityId('launch', 'd17-refused-candidate'),
        })
      ).rejects.toThrow('Native admission returned without its Turn.');
      const slots = () =>
        readTestEvidence(coreDb, (sqlite) =>
          sqlite
            .prepare(`SELECT
        sandbox_runtime_id AS id, sandbox_binding_ref AS bindingRef, lifecycle_state AS state,
        whole_retirement_pinned AS pinned, adoption_boot_id AS adoption
        FROM sandbox_runtime_records WHERE runtime_target_id=? AND lifecycle_state<>'stopped'
        ORDER BY sandbox_runtime_id`)
            .all(runtimeTargetId)
        );
      const held = {
        id: incarnationId,
        bindingRef: originalAnchor!.sandboxBindingRef,
        state: 'closing',
        pinned: 1,
        adoption: null,
      };
      expect(slots()).toEqual([held]);
      const isRepeat = adoptionPoll === 'repeat-mismatch';
      expect(restarted.adoptionCarriages).toEqual([
        expect.objectContaining(
          isRepeat
            ? { firstStatus: 200, repeatStatus: 200, resultStatus: 204 }
            : { firstStatus: 204 }
        ),
      ]);
      const { harnessInstanceId, operationId, sequence } = restarted.adoptionCarriages[0]!;
      expect(
        readTestEvidence(coreDb, (sqlite) =>
          sqlite
            .prepare(`SELECT
        operation_state AS state, operation_id AS operationId, next_sequence AS nextSequence
        FROM harness_instance_records WHERE harness_instance_id=?`)
            .get(harnessInstanceId)
        )
      ).toEqual(
        isRepeat
          ? { state: 'settled', operationId, nextSequence: sequence + 1 }
          : { state: 'idle', operationId: null, nextSequence: sequence }
      );
      expect(attempts.requireSchedulerExecutionAttempt(coreDb, attemptId)).toMatchObject({
        phase: 'closed',
        bindingRef: null,
      });
      const freshThread = await store.createThread(workspaceId, 'Independent D17 selection');
      const freshAttempt = testEntityId('attempt', 'd17-independent-attempt');
      const freshSession = testEntityId('launch', 'd17-independent-session');
      const fresh = await restarted.admitTurn(await makeEntry('independent', freshThread.id), {
        attemptId: freshAttempt,
        launchId: freshSession,
        candidateLaunchId: freshSession,
      });
      onTestFinished(fresh.cleanup);
      const anchor = await readAdmittedBackendSession(coreDb, freshAttempt);
      expect(anchor?.originalPlacement).toMatchObject({
        targetId: runtimeTargetId,
        originalEpoch: originalAnchor!.originPhysicalEpoch,
      });
      expect(anchor?.originalPlacement?.incarnationId).not.toBe(incarnationId);
      expect(slots()).toHaveLength(2);
      expect(slots()).toContainEqual(held);
      expect(await readAdmittedBackendSession(coreDb, firstAttemptId)).toEqual(originalAnchor);
      expect(restarted.effects.filter((effect) => effect.kind === 'sandbox.create')).toHaveLength(
        2
      );
      await fresh.complete();
    }
  );

  async function arrangeIdleSlotTraversal(heldId: string) {
    const coreDb = await createFactoryCoreDb();
    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    const ownerUserId = ensureLocalUser(coreDb);
    const workspaceId = DEMO_WORKSPACE_ID;
    recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId });
    const manifest = createTestAgentSetup({
      imageRef: `sha256:${'a'.repeat(64)}`,
      requiredCapabilities: ['trusted-worker-inference-relay'],
    }).manifest;
    const native = await createNativeTaskAdmissionFixture(coreDb, store, {
      readRuntimeConfig: () =>
        createInMemoryRuntimeConfigSnapshot({
          ...loadRuntimeConfig(coreDb.dataRoot),
          agentManifests: [manifest],
          gatewayConfig: createTestGatewayConfig(),
          providerRegistry: new ProviderRegistry([
            {
              id: 'agent-openrouter',
              displayName: 'Slot traversal',
              kind: 'local',
              models: ['openai/gpt-5.2'],
            },
          ]),
        }),
    });
    onTestFinished(async () => {
      await native.restore();
    });
    const turnId = testEntityId('tu', 'slot-traversal-idle');
    const attemptId = testEntityId('attempt', 'slot-traversal-idle');
    const launchId = testEntityId('launch', 'slot-traversal-idle');
    const entry = await createTestQueueEntry(coreDb, {
      backendId: 'nanohost',
      queueEntryId: 'queue:slot-traversal-idle',
      requestId: testEntityId('tu', 'slot-traversal-request').slice(3),
      requestedAgentId: manifest.id,
      workspaceId,
      threadId: DEMO_THREAD_ID,
      turnId,
      text: 'Leave the original resident idle.',
      triggerActor: { kind: 'user', id: ownerUserId },
    });
    await publishFactoryAdmission(store, entry);
    const idle = await native.admitTurn(entry, {
      attemptId,
      launchId,
      candidateLaunchId: launchId,
    });
    onTestFinished(async () => {
      await idle.cleanup();
    });
    await idle.complete();
    expect(attempts.requireSchedulerExecutionAttempt(coreDb, attemptId).phase).toBe('closed');
    const record = (await readAdmittedBackendSession(coreDb, attemptId))!;
    const idleId = record.originalPlacement?.incarnationId;
    expect(idleId).toBeDefined();
    const timestamp = new Date().toISOString();
    const sibling = testVolumeAllocation(
      record.originPhysicalEpoch,
      timestamp,
      'unproved-original-stop-slot',
      heldId
    );
    // Simulate the admitted two-slot census. This does not enable dual physical provider Create.
    sandboxFixture(coreDb)('stage', {
      slots: 2,
      allocation: {
        ...sibling.sandboxAllocation,
        runtimeTargetId: record.runtimeTargetId,
        timestamp,
      },
      stop: { sandboxRuntimeId: heldId, stopRequestId: 'unproved-slot-stop', timestamp },
    });
    const slots = () =>
      readTestEvidence(coreDb, (sqlite) =>
        sqlite
          .prepare(
            `SELECT sandbox_runtime_id AS id, lifecycle_state AS state FROM sandbox_runtime_records
       WHERE runtime_target_id=? ORDER BY sandbox_runtime_id`
          )
          .all(record.runtimeTargetId)
      );
    const backend = native.executor.executionBackend as unknown as {
      inspectIncompatibleIdleSandbox(
        pkg: typeof idle.pkg,
        force: boolean,
        runtimeTargetId: string
      ): unknown;
    };
    return { backend, idle, idleId, native, record, slots };
  }

  it('rr-host-census-slots: Core looks past an occupied unproved Stop to the idle live slot', async () => {
    const firstId = 'sbxi_00000000-0000-7000-8000-000000000001';
    const { backend, idle, idleId, native, record, slots } =
      await arrangeIdleSlotTraversal(firstId);
    const before = slots();
    expect(before).toEqual([
      { id: firstId, state: 'closing' },
      { id: idleId, state: 'open' },
    ]);
    const effects = native.effects.length;
    expect(
      await backend.inspectIncompatibleIdleSandbox(idle.pkg, true, record.runtimeTargetId)
    ).toMatchObject({
      sandboxRuntimeId: idleId,
      sandboxBindingRef: record.sandboxBindingRef,
    });
    expect(slots()).toEqual(before);
    expect(native.effects).toHaveLength(effects);
  });

  it('rr-host-census-slots: the first idle slot remains selectable with a later held sibling', async () => {
    const heldId = 'sbxi_ffffffff-ffff-7000-8000-000000000001';
    const { backend, idle, idleId, native, record, slots } = await arrangeIdleSlotTraversal(heldId);
    const before = slots();
    expect(before).toEqual([
      { id: idleId, state: 'open' },
      { id: heldId, state: 'closing' },
    ]);
    const effects = native.effects.length;
    expect(
      await backend.inspectIncompatibleIdleSandbox(idle.pkg, true, record.runtimeTargetId)
    ).toMatchObject({
      sandboxRuntimeId: idleId,
      sandboxBindingRef: record.sandboxBindingRef,
    });
    expect(slots()).toEqual(before);
    expect(native.effects).toHaveLength(effects);
  });

  it('SC-63 busy predicate: boot pins an exact live run, not the same Claimed participant after run settlement', async () => {
    const coreDb = await createFactoryCoreDb();
    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    const ownerUserId = ensureLocalUser(coreDb);
    const workspaceId = DEMO_WORKSPACE_ID;
    recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId });
    const manifest = createTestAgentSetup({
      imageRef: `sha256:${'a'.repeat(64)}`,
      requiredCapabilities: ['trusted-worker-inference-relay'],
    }).manifest;
    const native = await createNativeTaskAdmissionFixture(coreDb, store, {
      readRuntimeConfig: () =>
        createInMemoryRuntimeConfigSnapshot({
          ...loadRuntimeConfig(coreDb.dataRoot),
          agentManifests: [manifest],
          gatewayConfig: createTestGatewayConfig(),
          providerRegistry: new ProviderRegistry([
            {
              id: 'agent-openrouter',
              displayName: 'Boot binding fixture',
              kind: 'local',
              models: ['openai/gpt-5.2'],
            },
          ]),
        }),
    });
    onTestFinished(async () => {
      await native.restore();
    });
    const turnId = testEntityId('tu', 'boot-pin-live-run');
    const attemptId = testEntityId('attempt', 'boot-pin-live-run');
    const launchId = testEntityId('launch', 'boot-pin-live-run');
    const entry = await createTestQueueEntry(coreDb, {
      backendId: 'nanohost',
      queueEntryId: 'queue:boot-pin-live-run',
      requestId: testEntityId('tu', 'boot-pin-live-run-request').slice(3),
      requestedAgentId: manifest.id,
      workspaceId,
      threadId: DEMO_THREAD_ID,
      turnId,
      text: 'Keep the exact native run open.',
      triggerActor: { kind: 'user', id: ownerUserId },
    });
    await publishFactoryAdmission(store, entry);
    const run = await native.admitTurn(entry, {
      attemptId,
      launchId,
      candidateLaunchId: launchId,
    });
    onTestFinished(async () => {
      await run.cleanup();
    });
    const readBack = () =>
      readTestEvidence(coreDb, (sqlite) => {
        const backend = getWorkerBackendSession({ sqlite }, attemptId)!;
        const incarnation = backend.originalPlacement?.incarnationId;
        expect(incarnation).toBeDefined();
        const member = sqlite
          .prepare(`SELECT participant_id AS id, state FROM participant_launches
        WHERE sandbox_incarnation = ? AND launch_id = ?`)
          .get(incarnation, launchId);
        const binding = sqlite
          .prepare(`SELECT occupied_turn_id AS turn, occupied_attempt_id AS attempt
        FROM harness_residency WHERE launch_id = ? AND sandbox_incarnation = ? AND run_occurrence_id = ?`)
          .get(launchId, incarnation, attemptId);
        return { incarnation, member, binding, image: sqlite.serialize() };
      });
    const boot = async (cut: Awaited<ReturnType<typeof readBack>>) => {
      // Reopen an exact stopped Native image on disk so SQLite can open its WAL-mode header.
      const root = mkdtempSync(join(tmpdir(), 'boot-pin-image-'));
      const path = join(root, 'nanohost.sqlite');
      writeFileSync(path, cut.image);
      // The pin operation now writes through a native product writer. Run it on a real
      // Worker against the stopped image, without changing the Main-thread guard.
      const worker = new NativeWorker(
        `
        const { workerData: cut, parentPort: reply } = require('node:worker_threads');
        const Sqlite = require(cut.databaseModule);
        import(cut.owner).then(({ pinBusySurvivingSandboxesAtBootInTransaction: pin }) => {
          const db = new Sqlite(cut.path, { fileMustExist: true });
          try {
            const pinned = db.transaction(() => pin(db, { timestamp: new Date().toISOString() })).immediate();
            const sandbox = db.prepare('SELECT lifecycle_state AS state, whole_retirement_pinned AS pinned FROM sandbox_runtime_records WHERE sandbox_runtime_id = ?').get(cut.incarnation);
            reply.postMessage({ pinned, sandbox });
          } finally {
            db.close();
          }
        });
      `,
        {
          eval: true,
          workerData: {
            path,
            incarnation: cut.incarnation,
            databaseModule: createRequire(import.meta.url).resolve('better-sqlite3'),
            owner: join(
              tmpdir(),
              'nanocore-worker',
              'dist',
              'storage',
              'sandbox-allocation-native.js'
            ),
          },
        }
      );
      try {
        const [result] = await once(worker, 'message');
        return result;
      } finally {
        await worker.terminate();
        rmSync(root, { recursive: true, force: true });
      }
    };
    expect(store.getTurnById(turnId).status).toBe('running');
    const busy = await readBack();
    expect(busy.member).toMatchObject({ id: expect.any(String), state: 'claimed' });
    expect(busy.binding).toEqual({ turn: turnId, attempt: attemptId });
    expect(await boot(busy)).toEqual({
      pinned: [busy.incarnation],
      sandbox: { state: 'closing', pinned: 1 },
    });
    await run.complete();
    const idle = await readBack();
    expect(idle.incarnation).toBe(busy.incarnation);
    expect(idle.member).toEqual(busy.member);
    expect(idle.binding).toEqual({ turn: null, attempt: null });
    expect(await boot(idle)).toEqual({ pinned: [], sandbox: { state: 'open', pinned: 0 } });
  });

  it('rechecks the anchored physical Epoch immediately before effect dispatch', async () => {
    const coreDb = await createFactoryCoreDb();
    // A production placement carries the Data Root layout marker's deployment (the Epoch fence reserves it).
    const deploymentId = readDataRootLayoutMarker(coreDb.dataRoot).deploymentId;
    const inspection = nanoHostImageInspection({
      input: { imageDigest: `sha256:${'d'.repeat(64)}` },
    });
    const effect = vi.fn(async () => inspection);
    const sessionDispatch = withModeledObjectExchange({
      peerEffect: effect,
      async poll() {
        return null;
      },
      async result() {},
      async route() {
        throw new Error('Unexpected semantic route.');
      },
    } satisfies NanoHostSessionDispatch);
    try {
      const first = await transitionTestNativeRuntimeTargetFields('allocate', coreDb, {
        deploymentId,
        identityId: 'identity_epoch_race',
        observedAt: '2026-08-21T00:00:00.000Z',
        targetId: 'target_epoch_race',
      });
      await transitionTestNativeRuntimeTargetFields('ready', coreDb, {
        ...first,
        freshEmpty: true,
        observedAt: '2026-08-21T00:00:01.000Z',
        physicalEpoch: 'hepoch_019af584-0000-7abc-8123-456789abcdef',
        predecessorFenced: true,
        ready: true,
      });
      const identity: WorkerGovernanceBackendSessionIdentity = {
        launchId: testEntityId('launch', 'as_epoch_race'),
        backendKind: 'openshell',
        backendSessionId: nanoHostBackendSessionId(
          testEntityId('sbxi', 'epoch-race'),
          'aepsnap_epoch_race'
        ),
        deploymentId,
        packageSnapshotId: 'aepsnap_epoch_race',
        runtimeTargetId: 'target_epoch_race',
        stagingDirectoryRef: 'runtime-staging/epoch-race',
        transientProviderInstanceId: null,
      };
      await mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
        sqlite
          .prepare(
            `INSERT INTO worker_backend_sessions (
             attempt_id, workspace_id, thread_id, turn_id, launch_id,
             package_snapshot_id, backend_kind, deployment_id, backend_session_id,
             runtime_target_id, origin_physical_epoch, backend_lineage_json,
             sandbox_binding_ref, staging_directory_ref, workspace_handoff_state,
             state, created_at, updated_at
           ) VALUES ('${testEntityId('attempt', 'lease_epoch_race')}', 'ws_00000000-0000-75f7-b25a-09c4b172778e', 'th_00000000-0000-7f4f-88a5-4b398f8f889d',
             'tu_00000000-0000-72bc-acff-63dafcde7826', ?, ?, 'openshell', ?, ?, ?, ?, ?,
             'sandbox-binding-epoch-race', ?, 'pending', 'materializing', ?, ?)`
          )
          .run(
            identity.launchId,
            identity.packageSnapshotId,
            identity.deploymentId,
            identity.backendSessionId,
            identity.runtimeTargetId,
            'hepoch_019af584-0000-7abc-8123-456789abcdef',
            JSON.stringify({ imageRef: 'openkit/worker:test' }),
            identity.stagingDirectoryRef,
            '2026-08-21T00:00:01.000Z',
            '2026-08-21T00:00:01.000Z'
          )
      );
      const epochPackage = await completeNanoHostPackage({
        scope: {
          launchId: identity.launchId,
          workspaceId: 'ws_00000000-0000-75f7-b25a-09c4b172778e',
          threadId: 'th_00000000-0000-7f4f-88a5-4b398f8f889d',
          turnId: testEntityId('tu', 'turn_epoch_race'),
        },
        snapshotId: identity.packageSnapshotId,
      });
      await authorizeNanoHostPackage(coreDb, epochPackage);
      bindNanoHostWorkerLineage(coreDb, epochPackage, {
        attemptId: testEntityId('attempt', 'lease_epoch_race'),
        sandboxBindingRef: 'sandbox-binding-epoch-race',
      });
      const runtime = createConfiguredWorkerLifecycleRuntime({
        releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
        coreDb,
        env: {},
        nanoHostSessionDispatch: sessionDispatch,
        workerControlGateway: new WorkerControlGateway(),
      });
      const backend = (
        runtime.turnExecutor as unknown as {
          readonly backend: {
            effect(
              identity: WorkerGovernanceBackendSessionIdentity,
              leaseId: string,
              operation: 'image.inspect',
              input: Readonly<Record<string, unknown>>
            ): Promise<Record<string, unknown>>;
            requireAttemptId(packageSnapshotId: string): string;
          };
        }
      ).backend;
      backend.requireAttemptId = () => testEntityId('attempt', 'lease_epoch_race');
      await anchorNanoHostMaterialization(
        coreDb,
        backend as unknown as WorkerGovernanceBackend,
        epochPackage
      );
      await admitFactoryTurnJournal(
        coreDb,
        epochPackage,
        testEntityId('attempt', 'lease_epoch_race'),
        identity
      );
      await expect(
        backend.effect(identity, testEntityId('attempt', 'lease_epoch_race'), 'image.inspect', {
          imageDigest: `sha256:${'d'.repeat(64)}`,
        })
      ).resolves.toEqual(inspection);
      const replacement = await transitionTestNativeRuntimeTargetFields('allocate', coreDb, {
        deploymentId: identity.deploymentId,
        identityId: 'identity_epoch_race',
        observedAt: '2026-08-21T00:00:02.000Z',
        targetId: identity.runtimeTargetId,
      });
      await transitionTestNativeRuntimeTargetFields('ready', coreDb, {
        ...replacement,
        freshEmpty: true,
        observedAt: '2026-08-21T00:00:03.000Z',
        physicalEpoch: 'hepoch_019af584-0001-7abc-8123-456789abcdef',
        predecessorFenced: true,
        ready: true,
      });
      await expect(
        backend.effect(identity, testEntityId('attempt', 'lease_epoch_race'), 'image.inspect', {
          imageDigest: `sha256:${'d'.repeat(64)}`,
        })
      ).rejects.toThrow(/physical Epoch changed/i);
      expect(effect).toHaveBeenCalledTimes(1);
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('denies a fresh AgentSession before lease acquisition when RuntimeTarget is missing', async () => {
    const coreDb = await createFactoryCoreDb();
    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    const turn = await store.updateTurn(
      (
        await store.createTurn(
          'ws_00000000-0000-7000-8000-000000000001',
          'th_00000000-0000-7000-8000-000000000001',
          'Require configured NanoHost readiness',
          { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
          null
        )
      ).id,
      { agentId: 'agent_codex_host' }
    );
    const runtime = createConfiguredWorkerLifecycleRuntime({
      releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
      coreDb,
      env: {},
      workerControlGateway: new WorkerControlGateway(),
    });
    try {
      await expect(
        runtime.turnExecutor.prepareLaunchForTurn?.(store, {
          agentSetup: createTestAgentSetup(),
          freshLaunchId: 'launch_00000000-0000-7d6e-a3d8-9e0d90e77ae0',
          requestId: 'req-missing-runtime-target',
          turn,
          turnInput: turn.input,
          workspaceRoots: [],
        })
      ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('refuses AgentSession continuity admission itself while Worker Control restore is held', async () => {
    const coreDb = await createFactoryCoreDb();
    class HeldGateway extends WorkerControlGateway {
      public override restoreHeld(): boolean {
        return true;
      }
    }
    const runtime = createConfiguredWorkerLifecycleRuntime({
      releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
      coreDb,
      env: {},
      workerControlGateway: new HeldGateway(),
    });
    const backend = (
      runtime.turnExecutor as unknown as { readonly backend: WorkerGovernanceBackend }
    ).backend;
    try {
      await expect(
        backend.prepareHarnessContinuity?.({
          sessionCompatibilityKey: `sha256:${'f'.repeat(64)}`,
          launchId: 'launch_00000000-0000-75cf-8a90-5e33ce6f37f4',
          reuseAllowed: true,
          threadId: 'th_00000000-0000-7000-8000-000000000001',
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        })
      ).rejects.toMatchObject({
        message: 'Worker Control restore is held.',
        name: 'WorkerGovernanceCapacityUnavailableError',
      });
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('does not close a predecessor or acquire a lease while RuntimeTarget is unready', async () => {
    const { coreDb, store, launchId, firstAttemptId, originalAnchor, restarted, makeEntry } =
      await arrangeD17Restart('exact');
    const entry = await makeEntry('unready');
    const turn = store.getTurnById(entry.turnId);
    const readResident = () =>
      readTestEvidence(coreDb, (sqlite) =>
        sqlite
          .prepare(`SELECT r.participant_state, r.run_occurrence_id, r.native_handle_state,
        r.occupied_turn_id, h.operation_state, h.next_sequence
        FROM harness_residency r JOIN harness_instance_records h USING (harness_instance_id)
        WHERE r.launch_id=? AND r.workspace_id=? AND r.thread_id=?`)
          .get(launchId, entry.workspaceId, entry.threadId)
      );
    const before = readResident();
    expect(before).toMatchObject({
      participant_state: 'claimed',
      run_occurrence_id: firstAttemptId,
      occupied_turn_id: null,
    });
    const target = (await readAdmittedNanoHostNamed(coreDb, 'nanohost.runtime-target', {
      targetId: originalAnchor!.runtimeTargetId!,
    }))!;
    await transitionTestNativeRuntimeTargetFields('allocate', coreDb, {
      targetId: target.targetId,
      identityId: target.identityId,
      deploymentId: target.deploymentId,
      observedAt: new Date().toISOString(),
    });
    const effects = restarted.effects.length;
    await expect(
      restarted.executor.prepareLaunchForTurn(store, {
        agentSetup: createTestAgentSetup({
          imageRef: `sha256:${'a'.repeat(64)}`,
          requiredCapabilities: ['trusted-worker-inference-relay'],
        }),
        freshLaunchId: testEntityId('launch', 'unready-candidate'),
        requestId: entry.requestId,
        turn,
        turnInput: turn.input,
        workspaceRoots: [],
      })
    ).rejects.toBeInstanceOf(WorkerGovernanceCapacityUnavailableError);
    expect(readResident()).toEqual(before);
    expect(restarted.effects).toHaveLength(effects);
    expect(attempts.listSchedulerExecutionAttemptsByTurnId(coreDb, entry.turnId)).toEqual([]);
  });

  it.each([
    {
      cleanupFailed: false,
      dispatched: false,
      expected: 'NanoHost Harness harness.drain result outage budget expired: never-dispatched.',
      label: 'never-polled',
    },
    {
      cleanupFailed: false,
      dispatched: true,
      expected:
        'NanoHost Harness harness.drain result outage budget expired: dispatched-awaiting-result.',
      label: 'dispatched no-result',
    },
    {
      cleanupFailed: true,
      dispatched: false,
      expected: 'NanoHost Harness harness.drain result outage cleanup failed: never-dispatched.',
      label: 'never-polled cleanup-failure',
    },
    {
      cleanupFailed: true,
      dispatched: true,
      expected:
        'NanoHost Harness harness.drain result outage cleanup failed: dispatched-awaiting-result.',
      label: 'dispatched no-result cleanup-failure',
    },
  ] as const)(
    'rejects and fences a $label Harness operation from its enqueue deadline',
    async ({ cleanupFailed, dispatched, expected }) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-08-21T00:00:00.000Z'));
      const coreDb = await createFactoryCoreDb();
      try {
        await mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite
            .prepare(
              `INSERT INTO nanohost_runtime_targets (
               target_id, identity_id, deployment_id, connection_generation,
               predecessor_fenced, ready, fresh_empty, physical_epoch, receipt_store_id, observed_at, slot_count, lifecycle_state
             ) VALUES ('target_never_polled', 'identity_never_polled',
                       'deployment_never_polled', 1, 1, 1, 1,
                       '${TEST_NANOHOST_PHYSICAL_EPOCH}', '${TEST_CREATE_RECEIPT_STORE_ID}', ?, 1, 'Online')`
            )
            .run('2026-08-21T00:00:00.000Z')
        );
        await createNanoHostHarnessRuntime(coreDb, {
          adapterId: 'codex',
          adapterVersion: '0.153.4',
          harnessBindingRef: 'harness-binding-never-polled',
          harnessCompatibilityKey: 'd'.repeat(64),
          harnessInstanceId: 'harness-never-polled',
          imageDigest: `sha256:${'a'.repeat(64)}`,
          originPhysicalEpoch: 'hepoch_019af584-0000-7abc-8123-456789abcdef',
          sandboxBindingRef: 'sandbox-binding-never-polled',
          sandboxCompatibilityKey: 'b'.repeat(64),
          sandboxIntegrationBindingRef: 'integration-never-polled',
          sandboxRuntimeId: 'sandbox-runtime-never-polled',
          runtimeTargetId: 'target_never_polled',
          timestamp: '2026-08-21T00:00:00.000Z',
        });
        const runtime = createConfiguredWorkerLifecycleRuntime({
          releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
          coreDb,
          env: {},
          workerControlGateway: new WorkerControlGateway(),
        });
        const backend = (
          runtime.turnExecutor as unknown as {
            readonly backend: WorkerGovernanceBackend & {
              queueAndWaitForHarnessOperation(
                session: unknown,
                operation: 'harness.drain',
                body: Readonly<Record<string, unknown>>
              ): Promise<Readonly<Record<string, unknown>>>;
            };
          }
        ).backend;
        const environmentPackage = await completeNanoHostPackage({
          scope: {
            workspaceId: testEntityId('ws', 'harness-deadline'),
            threadId: testEntityId('th', 'harness-deadline'),
            turnId: testEntityId('tu', 'harness-deadline'),
            launchId: testEntityId('launch', 'harness-deadline'),
          },
          snapshotId: 'snapshot-harness-deadline',
        });
        await authorizeNanoHostPackage(coreDb, environmentPackage);
        await anchorNanoHostMaterialization(coreDb, backend, environmentPackage);
        const attemptId = (
          coreDb.sqlite
            .prepare('SELECT attempt_id FROM scheduler_execution_attempts WHERE input_ref=?')
            .get(environmentPackage.snapshotId) as { attempt_id: string }
        ).attempt_id;
        const session: {
          environmentPackage: AgentEnvironmentPackage;
          attemptId: string;
          harnessBindingRef: string;
          harnessInstanceId: string;
          pendingHarnessOperation: { operationId: string | null } | null;
        } = {
          environmentPackage,
          attemptId,
          harnessBindingRef: 'harness-binding-never-polled',
          harnessInstanceId: 'harness-never-polled',
          pendingHarnessOperation: null,
        };
        const queue = harnessRecords.queueNanoHostHarnessOperation;
        let queued!: () => void;
        const queuedCommand = new Promise<void>((resolve) => {
          queued = resolve;
        });
        const queueObservation = vi
          .spyOn(harnessRecords, 'queueNanoHostHarnessOperation')
          .mockImplementation(async (...args) => {
            const sequence = await queue(...args);
            queued();
            return sequence;
          });
        const pending = backend.queueAndWaitForHarnessOperation(session, 'harness.drain', {});
        void pending.catch(() => undefined);
        await Promise.race([queuedCommand, pending]);
        const queuedResult = queueObservation.mock.results.at(-1);
        if (!queuedResult || queuedResult.type !== 'return')
          throw new Error('Expected the Harness queue owner result.');
        await queuedResult.value;
        queueObservation.mockRestore();
        if (dispatched) {
          const command = await dispatchNanoHostHarnessOperation(coreDb, {
            sandboxIntegrationBindingRef: 'integration-never-polled',
            now: () => new Date().toISOString(),
          });
          if (!command || !session.pendingHarnessOperation) {
            throw new Error('Expected a dispatched harness.drain command.');
          }
          session.pendingHarnessOperation.operationId = command.operationId;
        }
        if (cleanupFailed) {
          await mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
            sqlite
              .prepare('DELETE FROM harness_instance_records WHERE harness_instance_id = ?')
              .run('harness-never-polled')
          );
        }
        await vi.advanceTimersByTimeAsync(300_000);
        await expect(pending).rejects.toMatchObject({ message: expected });
        if (cleanupFailed) {
          return;
        }
        expect(
          await dispatchNanoHostHarnessOperation(coreDb, {
            sandboxIntegrationBindingRef: 'integration-never-polled',
            now: () => new Date().toISOString(),
          })
        ).toBeNull();
        expect(
          readTestEvidence(coreDb, (sqlite) =>
            sqlite
              .prepare(
                'SELECT operation_state AS operationState, lifecycle_state AS lifecycleState FROM harness_instance_records WHERE harness_instance_id = ?'
              )
              .get('harness-never-polled')
          )
        ).toEqual({ lifecycleState: 'failed', operationState: 'unknown' });
      } finally {
        vi.useRealTimers();
        coreDb.sqlite.close();
      }
    }
  );

  // Static cut B: completed native protection is evidence, never grant or Policy authority.

  // Static cut B: revoke through the live executor owner, not a backend-only resident.
  it.for([
    [
      'withdraws a live Provider grant and joins whole-Sandbox removal before revocation succeeds',
      false,
    ],
    ['finishes Provider revocation without consulting a Session final projection', true],
  ] as const)(
    '%s',
    async ([_title, unreadableFinal], { signal, onTestFinished }) => {
      const coreDb = await createFactoryCoreDb();
      const ownerUserId = ensureLocalUser(coreDb);
      const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
      const workspaceId = DEMO_WORKSPACE_ID;
      recordWorkspaceOwnerMembership({ coreDb, ownerUserId, workspaceId });
      const vault = createVaultUnlockState({
        backendKind: 'encrypted-file',
        storeDir: join(coreDb.dataRoot, 'vault'),
      });
      vault.unlock({
        masterKey: Buffer.from(
          randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', ''),
          'hex'
        ),
      });
      const referenceId = testEntityId('vault', randomUUID());
      const grantId = testEntityId('grant', randomUUID());
      const material = randomUUID() + randomUUID();
      const turnEntered = Promise.withResolvers<harnessRecords.NanoHostHarnessCommand>();
      const turnRelease = Promise.withResolvers<void>();
      const deleteEntered = Promise.withResolvers<void>();
      const deleteRelease = Promise.withResolvers<void>();
      let native: Awaited<ReturnType<typeof createNativeTaskAdmissionFixture>> | undefined;
      let admission: Promise<unknown> | undefined;
      let execution: Promise<void> | undefined;
      let claim: Promise<unknown> | undefined;
      let revoke: Promise<Response> | undefined;
      let claimSettled = false;
      let revokeSettled = false;
      let closing = false;
      let ownedCompletion: (() => void) | undefined;
      let restoreAccept: (() => void) | undefined;
      let restoreScheduler: (() => void) | undefined;
      let restoreEffect: (() => void) | undefined;
      const unblock = () => {
        closing = true;
        turnRelease.resolve();
        deleteRelease.resolve();
        ownedCompletion?.();
      };
      signal.addEventListener('abort', unblock, { once: true });
      try {
        vault
          .backend()
          .store({ referenceId, material, metadata: { ownerScope: 'workspace', workspaceId } });
        await createVaultReference(coreDb, {
          referenceId,
          ownerScope: 'workspace',
          workspaceId,
          displayName: 'Synthetic live Provider',
          secretKind: 'opaque',
          backendKind: 'encrypted-file',
          backendLocator: `encrypted-file://workspace/vault/${referenceId}`,
        });
        await createVaultGrant(coreDb, {
          grantId,
          vaultReferenceId: referenceId,
          ownerScope: 'workspace',
          workspaceId,
          lifetime: 'workspace',
          allowedInjectionPaths: ['backend-provider'],
        });
        const base = loadRuntimeConfig(coreDb.dataRoot);
        // Match the existing native carrier fixture's authored Gateway/relay context exactly.
        const gatewayConfig = createTestGatewayConfig();
        const logicalModelId = gatewayConfig.defaultLogicalModelId;
        if (
          !logicalModelId ||
          !gatewayConfig.logicalModels.some((model) => model.id === logicalModelId)
        )
          throw new Error('Live Provider fixture requires its existing configured default model.');
        const setup = createTestAgentSetup({
          logicalModelId,
          requiredCapabilities: ['trusted-worker-inference-relay'],
        });
        await admitFactoryNativeEnvironment(coreDb, setup.manifest);
        const authored = AuthoredAgentConfigSchema.parse({
          ...setup.manifest,
          sandbox: {
            ...setup.manifest.sandbox,
            credentialDeclarations: [
              {
                id: 'live_provider',
                requirementId: 'live_provider',
                purpose: 'Use the granted static HTTP Provider.',
                required: true,
                visibility: 'sandbox-provider',
                provider: {
                  instanceId: 'live-provider-fixture',
                  type: 'generic',
                  credentialKey: 'GITHUB_TOKEN',
                  profileId: 'github_mcp',
                },
              },
            ],
          },
        });
        expect(base.workspaceConfigs.some((source) => source.workspaceId === workspaceId)).toBe(
          true
        );
        const configuration = createInMemoryRuntimeConfigSnapshot({
          ...base,
          dataRoot: coreDb.dataRoot,
          gatewayConfig: {
            ...gatewayConfig,
            providerAccessShapes: [
              {
                id: 'github_mcp',
                credentialKey: 'GITHUB_TOKEN',
                endpoints: [
                  {
                    name: 'github_api',
                    host: 'api.github.com',
                    port: 443,
                    binaries: ['/usr/bin/curl'],
                  },
                ],
              },
            ],
          },
          agentManifests: [authored],
          providerRegistry: new ProviderRegistry([
            {
              id: 'agent-openrouter',
              displayName: 'Static Provider relay metadata only',
              kind: 'local',
              baseUrl: 'http://127.0.0.1:0/v1',
              models: ['openai/gpt-5.2'],
            },
          ]),
          workspaceConfigs: base.workspaceConfigs.map((source) =>
            source.workspaceId !== workspaceId
              ? source
              : {
                  ...source,
                  config: WorkspaceConfigSchema.parse({
                    ...source.config,
                    workspace: {
                      ...source.config.workspace,
                      agents: [
                        {
                          agentId: authored.id,
                          credentialBindings: [
                            { requirementId: 'live_provider', vaultGrantId: grantId },
                          ],
                        },
                      ],
                    },
                  }),
                }
          ),
        });
        const interception = new PolicyInterception();
        native = await createNativeTaskAdmissionFixture(coreDb, store, {
          readRuntimeConfig: () => configuration,
          vaultBackend: () => vault.backend(),
          policyInterception: () => interception,
        });
        const f = native;
        const app = createAppWithWorkspaceAuthority({
          ...configuration,
          coreDb,
          store,
          dataRoot: coreDb.dataRoot,
          localUserId: ownerUserId,
          turnExecutor: f.executor,
          workerControlGateway: f.workerControlGateway,
          vaultUnlockState: vault,
          policyInterception: interception,
        });
        // Double only the existing external placement effect; retain its original invocation and receiver.
        const exchange = f.sessionDispatch.objectExchange;
        if (!exchange)
          throw new Error('Expected NanoHost objectExchange on live admission fixture.');
        const stopSandbox = exchange.stopSandboxObject.bind(exchange);
        const runTransfer = exchange.runTransferObject.bind(exchange);
        const stopSpy = vi
          .spyOn(exchange, 'stopSandboxObject')
          .mockImplementation(async (request) => {
            deleteEntered.resolve();
            await deleteRelease.promise;
            return stopSandbox(request);
          });
        const transferSpy = vi
          .spyOn(exchange, 'runTransferObject')
          .mockImplementation(async (request) => {
            const binding =
              request.operation === 'reference.import' && request.spec.operation === 'import'
                ? (request.importPayload?.providerBinding as Record<string, unknown> | undefined)
                : undefined;
            if (!binding) return runTransfer(request);
            const result = await runTransfer({ ...request, consumeResult: undefined });
            expect(binding).toMatchObject({
              declarationId: 'live_provider',
              grantId,
              vaultReferenceId: referenceId,
              materialVersion: 1,
            });
            expect(binding.accessShape).toBeDefined();
            expect(JSON.stringify(request).includes(material)).toBe(false);
            const policy = createHash('sha256')
              .update('admitted-live-provider-effective-policy')
              .digest('hex');
            const enriched = {
              ...result,
              providerProtection: {
                declarationId: binding.declarationId,
                grantId,
                planId: binding.planId,
                receiptId: binding.receiptId,
                vaultReferenceId: referenceId,
                materialVersion: 1,
                mappingVersion: 1,
                openshellRelease: '0.1.10',
                profileDigest: createHash('sha256')
                  .update(JSON.stringify(binding.accessShape))
                  .digest('hex'),
                expectedPolicyDigest: policy,
                observedPolicyDigest: policy,
                placeholderOnly: true,
                exposure: 'sandbox-provider',
              },
            };
            await request.consumeResult?.(enriched);
            return enriched;
          });
        restoreEffect = () => {
          stopSpy.mockRestore();
          transferSpy.mockRestore();
        };
        const originalScheduler = schedulerOwners.runSchedulerDispatchLoop;
        if (vi.isMockFunction(originalScheduler))
          throw new Error('Unexpected mutable Scheduler alias.');
        const schedulerObservation = vi
          .spyOn(schedulerOwners, 'runSchedulerDispatchLoop')
          .mockImplementation((input) => {
            const original = originalScheduler(input);
            if (input.coreDb === coreDb) {
              const claims = [...schedulerOwners.getSchedulerPreparationClaims(coreDb).values()];
              expect(claims).toHaveLength(1);
              claim = claims[0];
              void claim!.then(
                () => {
                  claimSettled = true;
                },
                () => {
                  claimSettled = true;
                }
              );
            }
            return original;
          });
        restoreScheduler = () => schedulerObservation.mockRestore();
        const startOwner = f.executor.startTurn;
        if (!vi.isMockFunction(startOwner)) throw new Error('Native start observation is absent.');
        const startImplementation: typeof f.executor.startTurn | undefined =
          startOwner.getMockImplementation();
        if (!startImplementation) throw new Error('Native start implementation is absent.');
        startOwner.mockImplementation((...args: Parameters<typeof f.executor.startTurn>) => {
          const original = startImplementation.apply(f.executor, args);
          execution = original;
          void original.catch(() => {});
          return original;
        });
        const acceptOwner = f.runtime.acceptNanoHostHarnessCommand.bind(f.runtime);
        const acceptObservation = vi
          .spyOn(f.runtime, 'acceptNanoHostHarnessCommand')
          .mockImplementation(async (...args) => {
            const wire = await acceptOwner(...args);
            if (wire?.operation === 'turn.start') {
              // Cache completion only after the actual owned wire exists; never create a future gate in cleanup.
              const completion = f.executionFor(String(wire.body.turnId)).completion;
              ownedCompletion = () => completion.resolve();
              turnEntered.resolve(wire);
              if (closing) ownedCompletion();
              await turnRelease.promise;
            }
            return wire;
          });
        restoreAccept = () => acceptObservation.mockRestore();
        const commandRequestId = randomUUID();
        const entry = await createTestQueueEntry(coreDb, {
          backendId: 'nanohost',
          queueEntryId: `queue:${randomUUID()}`,
          requestId: commandRequestId,
          requestedAgentId: authored.id,
          workspaceId,
          threadId: DEMO_THREAD_ID,
          turnId: deriveEntityId('tu', [
            JSON.stringify({ kind: 'user', id: ownerUserId }),
            workspaceId,
            DEMO_THREAD_ID,
            commandRequestId,
            null,
          ]),
          text: 'Use the live static Provider.',
          triggerActor: { kind: 'user', id: ownerUserId },
        });
        await createNativeCommandTurn(
          store,
          { requestId: commandRequestId, agentId: authored.id },
          entry.workspaceId,
          entry.threadId,
          readFactoryAdmissionInput(store, entry),
          entry.triggerActor,
          undefined,
          { turnId: entry.turnId, status: 'pending', executorKind: 'worker' }
        );
        const launchId = testEntityId('launch', randomUUID());
        admission = f.admitTurn(entry, {
          attemptId: testEntityId('attempt', randomUUID()),
          launchId,
          candidateLaunchId: launchId,
        });
        void admission.catch(() => {});
        const wire = await Promise.race([
          turnEntered.promise,
          admission.then(() => {
            throw new Error('Admission completed without the held actual start wire.');
          }),
        ]);
        expect(wire.body.turnId).toBe(entry.turnId);
        expect(execution).toBeDefined();
        expect(claim).toBeDefined();
        const receipt = listVaultInjectionReceipts(coreDb).find((item) => item.grantId === grantId);
        expect(receipt).toMatchObject({ revocationStatus: 'active' });
        expect(
          listVaultInjectionPlans(coreDb).find((plan) => plan.planId === receipt!.planId)
        ).toMatchObject({
          packageSnapshotId: wire.body.packageSnapshotId,
          grantId,
          injectionVisibility: 'backend-provider',
        });
        revoke = Promise.resolve(
          app.request(
            ...operationRequest(
              'vault.grant-revoke',
              {
                workspaceId,
                grantId,
              },
              { method: 'POST', headers: { 'content-type': 'application/json' } }
            )
          )
        );
        void revoke.then(
          () => {
            revokeSettled = true;
          },
          () => {
            revokeSettled = true;
          }
        );
        await vi.waitFor(() => expect(getVaultGrant(coreDb, grantId)?.status).toBe('revoked'));
        await vi.waitFor(() => {
          const withdrawnReceipt = listVaultInjectionReceipts(coreDb).find(
            (item) => item.receiptId === receipt!.receiptId
          );
          expect(withdrawnReceipt).toBeDefined();
          expect(withdrawnReceipt!.revocationStatus).not.toBe('active');
        });
        // Let the original start delivery proceed so the live owner can interrupt and close that same execution.
        turnRelease.resolve();
        await Promise.race([
          deleteEntered.promise,
          revoke.then(() => {
            throw new Error('Revocation returned without actual whole-Sandbox removal.');
          }),
        ]);
        expect(revokeSettled).toBe(false);
        expect(claimSettled).toBe(false);
        expect(
          listVaultInjectionReceipts(coreDb)
            .filter((item) => item.grantId === grantId)
            .every((item) => item.revocationStatus !== 'active')
        ).toBe(true);
        const originalAttemptId = String(wire.body.leaseId);
        const original = readRetainedNanoHostSubmission(coreDb, originalAttemptId);
        if (!original) throw new Error('Grant removal has no original submitted attempt.');
        const originalExclusions = journalOwners.readExecutionJournalRoot(
          coreDb,
          original.lease.grant.execution
        ).exclusionRefs;
        expect(originalExclusions.length).toBeGreaterThan(0);
        // Fault only the main-process session projection, not the in-flight cleanup writer.
        const finalRead = unreadableFinal
          ? vi
              .spyOn(coreJournalNative, 'readNanoHostFinalCloseDecision')
              .mockImplementation(refuseWorkerFinalEvidence)
          : undefined;
        if (finalRead)
          onTestFinished(() => {
            finalRead.mockRestore();
          });
        deleteRelease.resolve();
        const response = await revoke;
        expect(response.status, await response.text()).toBe(200);
        if (finalRead) expect(finalRead).not.toHaveBeenCalled();
        // Stop may lawfully refuse the held startup ACK. Join original work, not a reconstructed success.
        await Promise.allSettled([admission, execution!, claim!]);
        expect(claimSettled).toBe(true);
        expect(f.effects.some((request) => request.kind === 'sandbox.delete')).toBe(true);
        const deletes = f.effects.filter((request) => request.kind === 'sandbox.delete');
        expect(deletes).toHaveLength(1);
        const create = f.effects.find((request) => request.kind === 'sandbox.create');
        expect(create).toBeDefined();
        expect(deletes[0]!.input.sandboxId).toBe(create!.input.sandboxId);
        expect(store.getTurnById(entry.turnId)).toMatchObject({ status: 'running' });
        expect(originalLaunch(coreDb, entry).launchId).toBe(launchId);
        expect(
          await requireNanoHostSnapshot(coreDb, 'nanohost.resident-worker', [entry])
        ).toBeNull();
        expect(attempts.requireSchedulerExecutionAttempt(coreDb, originalAttemptId)).toMatchObject({
          phase: 'closing',
          disposition: 'accepted',
          fenceRef: null,
        });
        expect(
          readTestEvidence(coreDb, (sqlite) =>
            inspectAcceptedNanoHostFinalInDb(coreDb, sqlite, originalAttemptId)
          )
        ).toEqual({ state: 'no-native-final' });
        expect(
          store.getTurnEvents(entry.turnId).filter((event) => event.event === 'turn.completed')
        ).toEqual([]);
        expect(
          journalOwners.readExecutionJournalRoot(coreDb, original.lease.grant.execution)
            .exclusionRefs
        ).toEqual(originalExclusions);
        expect(
          coreDb.sqlite
            .prepare(`SELECT step_id FROM control_execution_steps
        WHERE execution_id=? AND state='completed' AND json_extract(control_json,'$.kind')='release'`)
            .all(original.lease.grant.execution.executionId)
        ).toEqual([]);
        expect(getVaultGrant(coreDb, grantId)?.status).toBe('revoked');
        expect(
          listVaultInjectionReceipts(coreDb).find((item) => item.receiptId === receipt!.receiptId)
        ).toBeDefined();
        expect(
          listVaultInjectionReceipts(coreDb)
            .filter((item) => item.grantId === grantId)
            .every((item) => item.revocationStatus !== 'active')
        ).toBe(true);
        expect(JSON.stringify(f.effects).includes(material)).toBe(false);
      } finally {
        unblock();
        await Promise.allSettled(
          [admission, execution, claim, revoke].filter(
            (value): value is Promise<unknown> => value !== undefined
          )
        );
        restoreAccept?.();
        restoreScheduler?.();
        restoreEffect?.();
        await native?.restore();
        await shutdownControlStoreWorkerClient();
        vault.lock();
        if (coreDb.sqlite.open) coreDb.sqlite.close();
        signal.removeEventListener('abort', unblock);
      }
    },
    60_000
  );

  it.each([
    { authored: undefined, bound: 20 },
    { authored: 8, bound: 8 },
  ])(
    'refuses unproved co-residency before effects despite configured capacity $bound',
    async ({ authored, bound }) => {
      const coreDb = await createFactoryCoreDb();
      const dataRoot = coreDb.dataRoot;
      const store = await createDemoStore({ dataRoot });
      const ownerUserId = ensureLocalUser(coreDb);
      const workspaceId = DEMO_WORKSPACE_ID;
      recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId });
      const threadIds = [0, 1].map((index) => testEntityId('th', `unproved-${bound}-${index}`));
      for (const id of threadIds) await store.createThread(workspaceId, 'Isolation admission', id);
      const manifest = createTestAgentSetup({
        imageRef: `sha256:${'a'.repeat(64)}`,
        requiredCapabilities: ['trusted-worker-inference-relay'],
      }).manifest;
      await admitFactoryNativeEnvironment(coreDb, manifest);
      const config = loadRuntimeConfig(dataRoot);
      const configuration = createInMemoryRuntimeConfigSnapshot({
        ...config,
        ...(authored === undefined
          ? {}
          : {
              openKitConfig: {
                ...config.openKitConfig,
                nanohost: { ...config.openKitConfig.nanohost, maxActiveTurnsPerSandbox: authored },
              },
            }),
        agentManifests: [manifest],
        gatewayConfig: createTestGatewayConfig(),
        providerRegistry: new ProviderRegistry([
          {
            id: 'agent-openrouter',
            displayName: 'Isolation admission',
            kind: 'local',
            models: ['openai/gpt-5.2'],
          },
        ]),
      });
      const native = await createNativeTaskAdmissionFixture(coreDb, store, {
        readRuntimeConfig: () => configuration,
      });
      const backend = native.executor.executionBackend as WorkerGovernanceBackend;
      let first: Awaited<ReturnType<typeof native.admitTurn>> | undefined;
      let secondStarted = false;
      const secondTurnId = testEntityId('tu', `unproved-${bound}-1`);
      const commands = vi.spyOn(native.runtime, 'acceptNanoHostHarnessCommand');
      try {
        const firstSessionId = testEntityId('launch', `unproved-${bound}-0`);
        const firstEntry = await createTestQueueEntry(coreDb, {
          backendId: 'nanohost',
          queueEntryId: `queue:unproved-${bound}-0`,
          requestId: testEntityId('tu', `unproved-request-${bound}-0`).slice(3),
          requestedAgentId: manifest.id,
          workspaceId,
          threadId: threadIds[0]!,
          turnId: testEntityId('tu', `unproved-${bound}-0`),
          text: 'Hold the first admitted Turn.',
          triggerActor: { kind: 'user', id: ownerUserId },
        });
        await publishFactoryAdmission(store, firstEntry);
        first = await native.admitTurn(firstEntry, {
          attemptId: testEntityId('attempt', `unproved-${bound}-0`),
          launchId: firstSessionId,
          candidateLaunchId: firstSessionId,
        });
        const storage = (await readFactoryStorageBinding(
          coreDb,
          originalLaunch(coreDb, firstEntry).retainedStorage.storageRef
        ))!;
        const second = await createTestQueueEntry(coreDb, {
          backendId: 'nanohost',
          queueEntryId: `queue:unproved-${bound}-1`,
          requestId: testEntityId('tu', `unproved-request-${bound}-1`).slice(3),
          requestedAgentId: manifest.id,
          workspaceId,
          threadId: threadIds[1]!,
          turnId: secondTurnId,
          text: 'Request another binding without complete co-residency proof.',
          triggerActor: { kind: 'user', id: ownerUserId },
          workerStorageChoice: {
            kind: 'selected',
            storageRef: storage.storageRef,
            expectedRevision: storage.revision,
            purpose: 'work',
            goalId: null,
            taskId: null,
          },
        });
        await publishFactoryAdmission(store, second);
        const beforeEffects = native.effects.length;
        const beforeCommands = commands.mock.calls.length;
        const dispatch = runSchedulerDispatchLoop({
          coreDb,
          store,
          turnExecutor: native.executor,
          executionBackend: backend,
          agentManifests: configuration.agentManifests,
          gatewayConfig: configuration.gatewayConfig,
          providerRegistry: configuration.providerRegistry,
          workspaceConfigs: configuration.workspaceConfigs,
          workspaceMcpServerCatalogs: configuration.workspaceMcpServerCatalogs,
          maxDispatches: 1,
          createAttemptId: () => testEntityId('attempt', `unproved-${bound}-1`),
          createLaunchId: () => testEntityId('launch', `unproved-${bound}-1`),
        });
        // A regression must fail on observed acceptance, not hang on uncompleted work.
        const unexpectedStart = native.executionFor(secondTurnId).launched.promise.then(() => {
          secondStarted = true;
          native.executionFor(secondTurnId).completion.resolve();
          return dispatch;
        });
        const result = await Promise.race([dispatch, unexpectedStart]);
        secondStarted = result.startedTurns.length > 0;
        expect(result.startedTurns).toEqual([]);
        // Replaced per A8 P10 ruling (a). The first Turn's unresolved writer holds the Workspace and
        // the selected storage. The Core claim refuses the second Turn before the backend. The second
        // Turn keeps its original durable admission and gets no attempt.
        expect(result.terminalResult).toMatchObject({ status: 'queued', reason: 'thread-busy' });
        expect(
          attempts.listSchedulerExecutionAttemptsForTurn(coreDb, {
            workspaceId,
            threadId: threadIds[1]!,
            turnId: secondTurnId,
          })
        ).toEqual([]);
        expect(
          attemptActionOwners.requireSchedulerAdmissionEntry(coreDb, second.queueEntryId)
        ).toEqual(second);
        expect(native.effects).toHaveLength(beforeEffects);
        expect(commands.mock.calls).toHaveLength(beforeCommands);
        expect(
          readTestEvidence(coreDb, (sqlite) =>
            sqlite.prepare('SELECT COUNT(*) AS count FROM harness_handles').get()
          )
        ).toEqual({ count: 1 });
        expect(
          readTestEvidence(coreDb, (sqlite) =>
            sqlite.prepare('SELECT max_active_turns AS capacity FROM sandbox_runtime_records').get()
          )
        ).toEqual({ capacity: bound });
        expect(store.getTurnById(firstEntry.turnId).status).toBe('running');
        expect(store.getTurnById(secondTurnId).status).toBe('pending');
      } finally {
        if (secondStarted) {
          const work = native.executionFor(secondTurnId);
          work.completion.resolve();
          await work.execution.catch(() => undefined);
        }
        await first?.cleanup();
        commands.mockRestore();
        await native.restore();
        await shutdownControlStoreWorkerClient();
        coreDb.sqlite.close();
      }
    }
  );

  it('rejects a selected Skill corrupted after preview before materialization eviction or effects', async () => {
    const coreDb = await createFactoryCoreDb();
    const dataRoot = coreDb.dataRoot;
    const ownerUserId = ensureLocalUser(coreDb);
    const store = await createDemoStore({ dataRoot });
    const workspaceDb = openWorkspaceDb(dataRoot, DEMO_WORKSPACE_ID);
    const workspaceId = DEMO_WORKSPACE_ID;
    const threadId = DEMO_THREAD_ID;
    recordWorkspaceOwnerMembership({ coreDb, ownerUserId, workspaceId });
    let manifest = createTestAgentSetup({
      imageRef: `sha256:${'a'.repeat(64)}`,
      requiredCapabilities: ['trusted-worker-inference-relay'],
    }).manifest;
    const configuration = createInMemoryRuntimeConfigSnapshot({
      ...loadRuntimeConfig(dataRoot),
      gatewayConfig: createTestGatewayConfig(),
      providerRegistry: new ProviderRegistry([
        {
          id: 'agent-openrouter',
          displayName: 'Skill fixture',
          kind: 'local',
          models: ['openai/gpt-5.2'],
        },
      ]),
    });
    const native = await createNativeTaskAdmissionFixture(coreDb, store, {
      readRuntimeConfig: () => ({ ...configuration, agentManifests: [manifest] }),
    });
    const commands = vi.spyOn(native.runtime, 'acceptNanoHostHarnessCommand');
    const registration = vi.spyOn(native.workerControlGateway, 'registerSession');
    const launchId = testEntityId('launch', 'as_skill_pre_effect');
    let resident: ReturnType<typeof readResidentWorker>;
    let storage: ReturnType<typeof listWorkerStorageBindings> = [];
    let originalTurn: ReturnType<FsStore['getTurnById']> | undefined;
    let history: ReturnType<typeof requireAgentEnvironmentPackageSnapshot> | undefined;
    const storageScope = { workspaceId, authorizeContributor: () => true };
    try {
      for (const label of ['resident', 'corrupt', 'reuse']) {
        manifest = { ...manifest, skills: label === 'corrupt' ? [{ id: 'repo-guidelines' }] : [] };
        const attemptId = testEntityId('attempt', `skill_pre_effect_${label}`);
        const turnId = testEntityId('tu', `skill_pre_effect_${label}`);
        const entry = await createTestQueueEntry(coreDb, {
          backendId: 'nanohost',
          queueEntryId: `queue:${attemptId}`,
          requestId: testEntityId('tu', `request_skill_pre_effect_${label}`).slice(3),
          requestedAgentId: manifest.id,
          workspaceId,
          threadId,
          turnId,
          text: 'Use selected Skill',
          triggerActor: { kind: 'user', id: ownerUserId },
        });
        await publishFactoryAdmission(store, entry);
        const admission = {
          attemptId,
          launchId,
          candidateLaunchId: testEntityId('launch', `skill_pre_effect_${label}`),
        };
        if (label === 'resident') admission.candidateLaunchId = launchId;
        if (label === 'corrupt') {
          const { version } = importWorkspaceSkill({
            activate: true,
            createdAt: '2026-10-17T00:00:00.000Z',
            dataRoot,
            displayName: 'Repo guidelines',
            expectedRevision: 0,
            producer: entry.triggerActor,
            tree: [
              {
                kind: 'file',
                path: 'SKILL.md',
                contentBase64: Buffer.from(
                  '---\nname: repo-guidelines\ndescription: Repository guidance.\n---\nRead this Skill.\n'
                ).toString('base64'),
              },
            ],
            workspaceId,
          });
          const snapshot = skillSnapshotPath(
            dataRoot,
            workspaceId,
            'repo-guidelines',
            version.digest
          );
          const corruptContent = 'corrupt after preview: private-skill-content-r570';
          let previewed = false;
          let beforeEffects = native.effects.length;
          const prepare = native.executor.prepareLaunchForTurn!.bind(native.executor);
          const postPreviewCorruption = vi
            .spyOn(native.executor, 'prepareLaunchForTurn')
            .mockImplementation(async (...args) => {
              const preview = await prepare(...args);
              expect(preview.replacementRequired).toBe(true);
              expect(preview.currentResident?.id).toBe(resident!.id);
              previewed = true;
              beforeEffects = native.effects.length;
              commands.mockClear();
              registration.mockClear();
              writeFileSync(join(snapshot, 'SKILL.md'), corruptContent);
              return preview;
            });
          try {
            await expect(native.admitTurn(entry, admission)).rejects.toThrow();
          } finally {
            postPreviewCorruption.mockRestore();
          }
          expect(previewed).toBe(true);
          const failed = store.getTurnById(turnId);
          expect(failed).toMatchObject({
            status: 'failed',
            error: { code: 'worker_preparation_failed' },
          });
          expect(failed.error?.message).toMatch(/Skill|snapshot|integrity|digest|inventory/i);
          const publicFailure = JSON.stringify(failed.error);
          for (const privateValue of [dataRoot, snapshot, corruptContent])
            expect(publicFailure.includes(privateValue)).toBe(false);
          expect(native.effects.slice(beforeEffects).map((effect) => effect.kind)).toEqual([]);
          expect(commands.mock.calls.length).toBe(0);
          expect(registration.mock.calls.length).toBe(0);
          expect(native.executor.inputs).toEqual(['Use selected Skill']);
          expect(
            await requireNanoHostSnapshot(coreDb, 'nanohost.resident-worker', [entry])
          ).toEqual(resident);
          expect(store.getTurnLineage(failed)?.launchId).toBeNull();
          expect(await readFactoryWorkspaceBindings(coreDb, storageScope.workspaceId)).toEqual(
            storage.map((binding) => ({ ...binding, updatedAt: expect.any(String) }))
          );
          expect(store.getTurnById(originalTurn!.id)).toEqual(originalTurn);
          expect(
            requireAgentEnvironmentPackageSnapshot(workspaceDb, workspaceId, history!.snapshotId)
          ).toEqual(history);
          continue;
        }
        const admitted = await native.admitTurn(entry, admission);
        try {
          await admitted.complete();
          expect(store.getTurnById(turnId).status).toBe('completed');
          expect(originalLaunch(coreDb, entry).launchId).toBe(launchId);
          if (label === 'resident') {
            resident = await requireNanoHostSnapshot(coreDb, 'nanohost.resident-worker', [entry]);
            originalTurn = structuredClone(store.getTurnById(turnId));
            history = requireAgentEnvironmentPackageSnapshot(
              workspaceDb,
              workspaceId,
              admitted.pkg.snapshotId
            );
            expect(resident).toMatchObject({
              id: launchId,
              occupiedTurnId: null,
              nativeHandleDigest: expect.any(String),
              retainedStorage: expect.any(Object),
            });
            storage = await readFactoryWorkspaceBindings(coreDb, storageScope.workspaceId);
            expect(storage.length).toBeGreaterThan(0);
          } else {
            expect(
              await requireNanoHostSnapshot(coreDb, 'nanohost.resident-worker', [entry])
            ).toMatchObject({
              occupiedTurnId: null,
              id: resident!.id,
            });
            expect(
              commands.mock.calls.filter(([command]) => command.operation === 'session.open').length
            ).toBe(0);
          }
        } finally {
          await admitted.cleanup();
        }
      }
    } finally {
      commands.mockRestore();
      registration.mockRestore();
      await native.restore();
      workspaceDb.sqlite.close();
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  // S4 crosses the real producer, retained binding, native evidence owner and public cold capture consumer.

  it('restores the exact injected Vault version and refuses unavailable or incomplete evidence', async () => {
    const referenceId = testEntityId('vault', 'collection-versions');
    const grantId = testEntityId('grant', 'collection-versions');
    const originalMaterial = randomUUID();
    const currentMaterial = randomUUID();
    let currentVersion = 7;
    let workspaceId = '';
    const resolveMaterial = (input: { referenceId: string; version?: number }) =>
      input.version === 7 ? originalMaterial : currentMaterial;
    const resolve = vi.fn(resolveMaterial);
    const vault = {
      kind: 'encrypted-file',
      health: vi.fn(() => ({
        kind: 'encrypted-file',
        state: 'available',
        diagnostic: 'available',
      })),
      listReferences: () => [
        {
          referenceId,
          backendKind: 'encrypted-file',
          ownerScope: 'workspace',
          workspaceId,
          currentVersion,
          versionCount: currentVersion,
          revoked: false,
        },
      ],
      // This fixture retains version 7 through advancement to 8; validation must not resolve it again.
      assertResolutionCurrent: (input: { referenceId: string; version?: number }) => {
        if (input.referenceId !== referenceId)
          throw new VaultBackendError('reference-not-found', 'Synthetic reference is unavailable.');
        const version = input.version ?? currentVersion;
        if (!Number.isSafeInteger(version) || version <= 0)
          throw new VaultBackendError('backend-unavailable', 'Synthetic version is invalid.');
        if (version < 7 || version > currentVersion)
          throw new VaultBackendError('reference-not-found', 'Synthetic version is unavailable.');
      },
      resolve,
    } as unknown as VaultBackend;
    const coreDb = await createFactoryCoreDb();
    const ownerUserId = ensureLocalUser(coreDb);
    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    workspaceId = DEMO_WORKSPACE_ID;
    recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId });
    const launchId = testEntityId('launch', 'collection-versions');
    const setup = createTestAgentSetup({
      imageRef: `sha256:${'a'.repeat(64)}`,
      requiredCapabilities: ['trusted-worker-inference-relay'],
      credentialDeclarations: [
        {
          id: 'collection-version',
          requirementId: 'collection-version',
          visibility: 'runtime-env',
          targetEnvVarName: 'TOKEN',
        },
      ],
    });
    await createVaultReference(coreDb, {
      referenceId,
      ownerScope: 'workspace',
      workspaceId,
      displayName: 'Collection version fixture',
      secretKind: 'github-token',
      backendKind: 'encrypted-file',
      backendLocator: 'synthetic-collection-reference',
    });
    for (let version = 2; version <= 7; version++)
      await advanceActiveVaultReferenceVersion(coreDb, {
        expectedWriterGeneration: 0,
        referenceId,
        currentVersion: version,
      });
    await createVaultGrant(coreDb, {
      grantId,
      vaultReferenceId: referenceId,
      ownerScope: 'workspace',
      workspaceId,
      targetAgentId: setup.manifest.id,
      targetLaunchId: launchId,
      allowedInjectionPaths: ['runtime-env'],
      lifetime: 'workspace',
    });
    const runtimeConfig = loadRuntimeConfig(coreDb.dataRoot);
    const configuration = createInMemoryRuntimeConfigSnapshot({
      ...runtimeConfig,
      agentManifests: [setup.manifest],
      workspaceConfigs: [
        ...runtimeConfig.workspaceConfigs.filter((entry) => entry.workspaceId !== workspaceId),
        {
          workspaceId,
          path: join(coreDb.dataRoot, 'workspaces', workspaceId, 'workspace.yaml'),
          config: WorkspaceConfigSchema.parse({
            schemaVersion: 1,
            workspace: {
              name: 'Collection version fixture',
              agents: [
                {
                  agentId: setup.manifest.id,
                  credentialBindings: [
                    { requirementId: 'collection-version', vaultGrantId: grantId },
                  ],
                },
              ],
            },
          }),
        },
      ],
      gatewayConfig: createTestGatewayConfig(),
      providerRegistry: new ProviderRegistry([
        {
          id: 'agent-openrouter',
          displayName: 'Collection version fixture',
          kind: 'local',
          models: ['openai/gpt-5.2'],
        },
      ]),
    });
    const native = await createNativeTaskAdmissionFixture(coreDb, store, {
      readRuntimeConfig: () => configuration,
      vaultBackend: () => vault,
    });
    // Delivery proof precedes receipt publication; join the original session's actual native ACK.
    const receiptSettled = Promise.withResolvers<void>();
    void receiptSettled.promise.catch(() => undefined);
    const nativeClient = getControlStoreWorkerClient();
    const nativeVault = nativeClient.vault.bind(nativeClient);
    const receiptObservation = vi.spyOn(nativeClient, 'vault').mockImplementation(((
      db,
      kind,
      record,
      beforeSubmit
    ) => {
      const result = nativeVault(db, kind, record, beforeSubmit);
      const receipt = record as { readonly grantId?: string; readonly launchId?: string };
      if (
        db === coreDb &&
        kind === 'receipt-create' &&
        receipt.grantId === grantId &&
        receipt.launchId === launchId
      ) {
        void result.then(() => receiptSettled.resolve(), receiptSettled.reject);
      }
      return result;
    }) as typeof nativeClient.vault);
    onTestFinished(() => receiptObservation.mockRestore());
    const backend = native.executor.executionBackend as WorkerGovernanceBackend & {
      readonly sessions: Map<string, unknown>;
    };
    const workspaceDb = openWorkspaceDb(coreDb.dataRoot, workspaceId);
    const admitted: Awaited<ReturnType<typeof native.admitTurn>>[] = [];
    const admit = async (label: string) => {
      const turnId = testEntityId('tu', `collection-versions-${label}`);
      const entry = await createTestQueueEntry(coreDb, {
        backendId: 'nanohost',
        queueEntryId: `queue:collection-versions-${label}`,
        requestId: turnId.slice(3),
        requestedAgentId: setup.manifest.id,
        workspaceId,
        threadId: DEMO_THREAD_ID,
        turnId,
        text: 'Collect with original credential authority.',
        triggerActor: { kind: 'user', id: ownerUserId },
      });
      await publishFactoryAdmission(store, entry);
      const turn = await native.admitTurn(entry, {
        attemptId: testEntityId('attempt', `collection-versions-${label}`),
        launchId,
        candidateLaunchId: launchId,
      });
      admitted.push(turn);
      await native.waitForStartup(turnId);
      // Reused Turns keep this session-static receipt; they do not create another receipt.
      await receiptSettled.promise;
      return turn;
    };
    const failures: unknown[] = [];
    try {
      const original = await admit('original');
      const f = { coreDb, backend, environmentPackage: original.pkg };
      const collector = backend as unknown as {
        restoreCollectionRuntimeCredentials(
          session: unknown,
          workspaceDb: ReturnType<typeof openWorkspaceDb>
        ): Promise<Record<string, string>>;
      };
      const real = backend.sessions.get(original.pkg.snapshotId) as {
        harnessHandleId: string;
        environmentPackage: AgentEnvironmentPackage;
        runtimeCredentialValues: Record<string, string> | null;
      };
      const originalPlan = listVaultInjectionPlans(f.coreDb).find(
        (plan) =>
          plan.packageSnapshotId === real.environmentPackage.snapshotId && plan.grantId === grantId
      );
      expect(originalPlan, 'Setup must retain the original producer plan.').toBeDefined();
      expect(listVaultInjectionReceipts(f.coreDb)).toContainEqual(
        expect.objectContaining({
          planId: originalPlan!.planId,
          grantId,
          launchId: real.environmentPackage.scope.launchId,
        })
      );
      // Current version moves to 8 while the original one-shot Sandbox is still live.
      await advanceActiveVaultReferenceVersion(f.coreDb, {
        expectedWriterGeneration: 0,
        referenceId,
        currentVersion: 8,
      });
      currentVersion = 8;
      // Losing live material requires an audited reread of the exact original version.
      const originalUseDb = workspaceDb;
      {
        const previous = new Set(listVaultUseRecords(originalUseDb).map((use) => use.useId));
        resolve.mockClear();
        real.runtimeCredentialValues = null;
        expect(await collector.restoreCollectionRuntimeCredentials(real, workspaceDb)).toEqual({
          TOKEN: originalMaterial,
        });
        expect(resolve).toHaveBeenCalledExactlyOnceWith({ referenceId, version: 7 });
        const uses = listVaultUseRecords(originalUseDb).filter((use) => !previous.has(use.useId));
        expect(uses).toEqual([
          expect.objectContaining({
            grantId,
            planId: originalPlan!.planId,
            vaultReferenceId: referenceId,
            materialVersion: 7,
            outcome: 'succeeded',
            launchId: real.environmentPackage.scope.launchId,
          }),
        ]);
      }
      const validVersions = (
        readTestEvidence(f.coreDb, (sqlite) =>
          sqlite
            .prepare(
              `SELECT runtime_env_check_versions_json AS versions
               FROM harness_handles
               WHERE harness_handle_id = ?`
            )
            .get(real.harnessHandleId)
        ) as { versions: string }
      ).versions;
      const write = async (versions: string | null) =>
        await mutateAdmittedTestNanoHost(f.coreDb, (sqlite) =>
          sqlite
            .prepare(
              `UPDATE harness_handles
               SET runtime_env_check_versions_json = ?
               WHERE harness_handle_id = ?`
            )
            .run(versions, real.harnessHandleId)
        );
      const useDb = workspaceDb;
      {
        const previous = new Set(listVaultUseRecords(useDb).map((use) => use.useId));
        resolve.mockClear();
        real.runtimeCredentialValues = null;
        expect(await collector.restoreCollectionRuntimeCredentials(real, workspaceDb)).toEqual({
          TOKEN: originalMaterial,
        });
        real.runtimeCredentialValues = null;
        expect(await collector.restoreCollectionRuntimeCredentials(real, workspaceDb)).toEqual({
          TOKEN: originalMaterial,
        });
        expect(resolve).toHaveBeenNthCalledWith(1, { referenceId, version: 7 });
        expect(resolve).toHaveBeenNthCalledWith(2, { referenceId, version: 7 });
        const uses = listVaultUseRecords(useDb).filter((use) => !previous.has(use.useId));
        // Vault-Use Audit Emission requires evidence for each actual original-version resolution.
        expect.soft(uses).toHaveLength(2);
        for (const use of uses)
          expect.soft(use).toMatchObject({
            grantId,
            planId: originalPlan!.planId,
            vaultReferenceId: referenceId,
            materialVersion: 7,
            outcome: 'succeeded',
            launchId: real.environmentPackage.scope.launchId,
          });
      }
      for (const versions of [
        null,
        'invalid',
        '{}',
        '[null]',
        '[]',
        JSON.stringify([
          { targetEnvVarName: 'TOKEN', vaultReferenceId: referenceId, materialVersion: 0 },
        ]),
        JSON.stringify([
          {
            targetEnvVarName: 'TOKEN',
            vaultReferenceId: referenceId,
            materialVersion: Number.MAX_SAFE_INTEGER + 1,
          },
        ]),
        JSON.stringify([{ targetEnvVarName: 'TOKEN', vaultReferenceId: '', materialVersion: 7 }]),
      ]) {
        await write(versions);
        await expect(
          collector.restoreCollectionRuntimeCredentials(real, workspaceDb)
        ).rejects.toThrow('check_values_unavailable');
      }
      // Old env/ref/version-only evidence grants no original authority.
      await write(
        JSON.stringify([
          { targetEnvVarName: 'TOKEN', vaultReferenceId: referenceId, materialVersion: 7 },
        ])
      );
      const resolutionsBeforeMissingLineage = resolve.mock.calls.length;
      await expect
        .soft(collector.restoreCollectionRuntimeCredentials(real, workspaceDb))
        .rejects.toThrow('check_values_unavailable');
      expect.soft(resolve).toHaveBeenCalledTimes(resolutionsBeforeMissingLineage);
      await write(validVersions);
      vi.mocked(vault.health).mockReturnValueOnce({
        kind: 'encrypted-file',
        state: 'unavailable',
        diagnostic: 'unavailable',
      } as ReturnType<VaultBackend['health']>);
      await expect(
        collector.restoreCollectionRuntimeCredentials(real, workspaceDb)
      ).rejects.toThrow('check_values_unavailable');
      resolve.mockImplementation(() => {
        throw new Error('version expired');
      });
      await expect(
        collector.restoreCollectionRuntimeCredentials(real, workspaceDb)
      ).rejects.toThrow('check_values_unavailable');
      expect(
        JSON.stringify(
          readTestEvidence(f.coreDb, (sqlite) =>
            sqlite.prepare('SELECT runtime_env_check_versions_json FROM harness_handles').all()
          )
        )
      ).not.toContain(originalMaterial);
      resolve.mockImplementation(resolveMaterial);
      // Only deliberate negative faults alter retained authority after its real owners created it.
      workspaceDb.sqlite
        .prepare("UPDATE vault_grants SET issuance = 'imported-history' WHERE grant_id = ?")
        .run(grantId);
      try {
        const resolutions = resolve.mock.calls.length;
        await expect
          .soft(collector.restoreCollectionRuntimeCredentials(real, workspaceDb))
          .rejects.toThrow('check_values_unavailable');
        expect.soft(resolve).toHaveBeenCalledTimes(resolutions);
      } finally {
        workspaceDb.sqlite
          .prepare("UPDATE vault_grants SET issuance = 'target' WHERE grant_id = ?")
          .run(grantId);
      }
      await write(validVersions);
      const readHandleFields = () =>
        readTestEvidence(f.coreDb, (sqlite) =>
          sqlite
            .prepare(
              `SELECT schema_version AS schemaVersion, runtime_env_check_versions_json AS versions
               FROM harness_handles WHERE harness_handle_id = ?`
            )
            .get(real.harnessHandleId)
        ) as { schemaVersion: number; versions: string };
      const savedBinding = readHandleFields();
      const rewriteBinding = async (schemaVersion: number, versions: string) =>
        await mutateAdmittedTestNanoHost(f.coreDb, (sqlite) =>
          sqlite
            .prepare(
              `UPDATE harness_handles
               SET schema_version = ?, runtime_env_check_versions_json = ?
               WHERE harness_handle_id = ?`
            )
            .run(schemaVersion, versions, real.harnessHandleId)
        );
      await rewriteBinding(2, '{');
      const corruptedBinding = readHandleFields();
      expect(corruptedBinding).toEqual({ schemaVersion: 2, versions: '{' });
      const retained = f.coreDb.sqlite.serialize();
      const resolutions = resolve.mock.calls.length;
      await expect(
        collector.restoreCollectionRuntimeCredentials(real, workspaceDb)
      ).rejects.toMatchObject({
        name: 'WorkspaceCollectionError',
        outcome: 'recovery_required',
        cause: 'check_values_unavailable',
      });
      expect(resolve).toHaveBeenCalledTimes(resolutions);
      expect(readHandleFields()).toEqual(corruptedBinding);
      expect(f.coreDb.sqlite.serialize().equals(retained)).toBe(true);
      await rewriteBinding(savedBinding.schemaVersion, savedBinding.versions);
      expect(readHandleFields()).toEqual(savedBinding);
      await original.complete();
      expect(store.getTurnById(original.pkg.scope.turnId)).toMatchObject({ status: 'completed' });
      resolve.mockClear();
      real.runtimeCredentialValues = null;
      await expect(
        collector.restoreCollectionRuntimeCredentials(real, workspaceDb)
      ).rejects.toThrow('check_values_unavailable');
      expect(resolve).not.toHaveBeenCalled();
      // M7 and participant_contract.admission.bind require a live resident for reuse.
      const resident = () =>
        readTestEvidence(f.coreDb, (sqlite) =>
          sqlite
            .prepare(
              "SELECT participant_id FROM participant_launches WHERE launch_id = ? AND state IN ('claimed', 'closing')"
            )
            .all(launchId)
        );
      expect(resident()).toEqual([]);
      await expect(admit('successor')).rejects.toThrow(/participant run reservation/i);
      expect(resident()).toEqual([]);
      // Cached material still requires current original-grant authority before it can be used.
      real.runtimeCredentialValues = { TOKEN: originalMaterial };
      await revokeVaultGrant(f.coreDb, { grantId });
      const resolutionsAfterRevocation = resolve.mock.calls.length;
      await expect
        .soft(collector.restoreCollectionRuntimeCredentials(real, workspaceDb))
        .rejects.toThrow('check_values_unavailable');
      expect.soft(resolve).toHaveBeenCalledTimes(resolutionsAfterRevocation);
    } catch (cause) {
      failures.push(cause);
    }
    for (const turn of admitted) {
      try {
        await turn.cleanup();
      } catch (cause) {
        failures.push(cause);
      }
    }
    try {
      await native.restore();
    } catch (cause) {
      failures.push(cause);
    }
    workspaceDb.sqlite.close();
    coreDb.sqlite.close();
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1)
      throw new AggregateError(failures, 'Vault version scenario and cleanup failed.');
  });

  it('findDurableSandboxBinding keeps the retained incarnation when the AgentSession or package points elsewhere', async () => {
    const coreDb = await createFactoryCoreDb();
    try {
      await mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
        sqlite
          .prepare(
            `INSERT INTO nanohost_runtime_targets (
             target_id, identity_id, deployment_id, connection_generation,
             predecessor_fenced, ready, fresh_empty, physical_epoch, receipt_store_id, observed_at, slot_count, lifecycle_state
           ) VALUES ('target_lookup', 'identity_lookup', 'deployment_lookup', 1, 1, 1, 1, '${TEST_NANOHOST_PHYSICAL_EPOCH}', '${TEST_CREATE_RECEIPT_STORE_ID}', ?, 4, 'Online')`
          )
          .run('2026-08-21T00:00:00.000Z')
      );
      const runtime = createConfiguredWorkerLifecycleRuntime({
        releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
        coreDb,
        env: {},
        workerControlGateway: new WorkerControlGateway(),
      });
      const backend = (
        runtime.turnExecutor as unknown as {
          readonly backend: {
            findDurableSandboxBinding(
              identity: WorkerGovernanceBackendSessionIdentity
            ): { readonly sandboxBindingRef: string } | null;
          };
        }
      ).backend;
      const originalIncarnation = testEntityId('sbxi', 'lookup_a');
      const otherIncarnation = testEntityId('sbxi', 'lookup_unmatched');
      await createNanoHostHarnessRuntime(coreDb, {
        adapterId: 'codex',
        adapterVersion: '0.153.4',
        harnessBindingRef: 'harness-binding-lookup-a',
        harnessCompatibilityKey: 'd'.repeat(64),
        harnessInstanceId: 'harness-lookup-a',
        imageDigest: `sha256:${'1'.repeat(64)}`,
        originPhysicalEpoch: 'hepoch_019af584-0000-7abc-8123-456789abcdef',
        sandboxBindingRef: 'sandbox-binding-lookup-a',
        sandboxCompatibilityKey: 'c'.repeat(64),
        sandboxIntegrationBindingRef: 'integration-sandbox-binding-lookup-a',
        sandboxRuntimeId: originalIncarnation,
        runtimeTargetId: 'target_lookup',
        timestamp: '2026-08-21T00:00:00.000Z',
      });
      const nonProjectingIdentity: WorkerGovernanceBackendSessionIdentity = {
        launchId: testEntityId('launch', 'as_lookup_none'),
        backendKind: 'openshell',
        backendSessionId: nanoHostBackendSessionId(otherIncarnation, 'aepsnap_lookup_none'),
        deploymentId: 'deployment_lookup',
        packageSnapshotId: 'aepsnap_lookup_none',
        runtimeTargetId: 'target_lookup',
        stagingDirectoryRef: 'server/runtime/worker-backend-sessions/aepsnap_lookup_none',
        transientProviderInstanceId: null,
      };
      expect(await backend.findDurableSandboxBinding(nonProjectingIdentity)).toBeNull();

      await createNanoHostHarnessRuntime(coreDb, {
        adapterId: 'codex',
        adapterVersion: '0.153.4',
        harnessBindingRef: 'harness-binding-lookup-dup',
        harnessCompatibilityKey: 'd'.repeat(64),
        harnessInstanceId: 'harness-lookup-dup',
        imageDigest: `sha256:${'2'.repeat(64)}`,
        originPhysicalEpoch: 'hepoch_019af584-0000-7abc-8123-456789abcdef',
        sandboxBindingRef: 'sandbox-binding-lookup-dup',
        sandboxCompatibilityKey: 'd'.repeat(64),
        sandboxIntegrationBindingRef: 'integration-sandbox-binding-lookup-dup',
        sandboxRuntimeId: 'sandbox-runtime-lookup-dup',
        runtimeTargetId: 'target_lookup',
        timestamp: '2026-08-21T00:00:00.000Z',
      });
      const ambiguousAgent = testEntityId('launch', 'as_lookup_ambiguous');
      await openNanoHostHarnessHandle(coreDb, {
        bindingCompatibilityKey: 'e'.repeat(64),
        launchId: ambiguousAgent,
        harnessHandleId: 'binding-lookup-dup',
        effectiveSetupGeneration: 1,
        harnessInstanceId: 'harness-lookup-dup',
        threadId: 'th_00000000-0000-79ee-8305-d2c3357bd6fa',
        timestamp: '2026-08-21T00:00:00.000Z',
        workspaceId: 'ws_00000000-0000-7372-b5d3-9ed01d53b7fc',
      });
      expect(
        (
          await backend.findDurableSandboxBinding({
            ...nonProjectingIdentity,
            backendSessionId: nanoHostBackendSessionId(originalIncarnation, 'aepsnap_lookup_none'),
          })
        )?.sandboxBindingRef
      ).toBe('sandbox-binding-lookup-a');
      expect(
        (
          await backend.findDurableSandboxBinding({
            ...nonProjectingIdentity,
            launchId: ambiguousAgent,
            backendSessionId: nanoHostBackendSessionId(
              originalIncarnation,
              'aepsnap_lookup_ambiguous'
            ),
            packageSnapshotId: 'aepsnap_lookup_ambiguous',
            stagingDirectoryRef: 'server/runtime/worker-backend-sessions/aepsnap_lookup_ambiguous',
          })
        )?.sandboxBindingRef
      ).toBe('sandbox-binding-lookup-a');

      await createNanoHostHarnessRuntime(coreDb, {
        adapterId: 'codex',
        adapterVersion: '0.153.4',
        harnessBindingRef: 'harness-binding-lookup-worker',
        harnessCompatibilityKey: 'd'.repeat(64),
        harnessInstanceId: 'harness-lookup-worker',
        imageDigest: `sha256:${'3'.repeat(64)}`,
        originPhysicalEpoch: 'hepoch_019af584-0000-7abc-8123-456789abcdef',
        sandboxBindingRef: 'sandbox-binding-lookup-worker',
        sandboxCompatibilityKey: 'b'.repeat(64),
        sandboxIntegrationBindingRef: 'integration-sandbox-binding-lookup-worker',
        sandboxRuntimeId: testEntityId('sbxi', 'lookup_worker'),
        runtimeTargetId: 'target_lookup',
        timestamp: '2026-08-21T00:00:00.000Z',
      });
      await mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
        sqlite
          .prepare(
            `INSERT INTO worker_backend_sessions (
             attempt_id, workspace_id, thread_id, turn_id, launch_id,
             package_snapshot_id, backend_kind, deployment_id, backend_session_id,
             runtime_target_id, origin_physical_epoch, backend_lineage_json, sandbox_binding_ref,
             staging_directory_ref, workspace_handoff_state, state, created_at, updated_at
           ) VALUES (
             '${testEntityId('attempt', 'lease_lookup_worker')}', 'ws_00000000-0000-7372-b5d3-9ed01d53b7fc', 'th_00000000-0000-75af-a582-f592a850d0e6',
             'tu_00000000-0000-7963-abd2-3651e8c769fa', '${testEntityId('launch', 'as_lookup_worker')}', 'aepsnap_lookup_worker', 'openshell',
             'deployment_lookup', '${nanoHostBackendSessionId(testEntityId('sbxi', 'lookup_worker'), 'aepsnap_lookup_worker')}', 'target_lookup',
             '${TEST_NANOHOST_PHYSICAL_EPOCH}', '{"imageRef":"registry.example/worker"}',
             'sandbox-binding-lookup-worker',
             'server/runtime/worker-backend-sessions/aepsnap_lookup_worker',
             'pending', 'cleanup-pending', ?, ?
           )`
          )
          .run('2026-08-21T00:00:00.000Z', '2026-08-21T00:00:00.000Z')
      );
      const workerIdentity: WorkerGovernanceBackendSessionIdentity = {
        ...nonProjectingIdentity,
        launchId: testEntityId('launch', 'as_lookup_worker'),
        backendSessionId: nanoHostBackendSessionId(
          testEntityId('sbxi', 'lookup_worker'),
          'aepsnap_lookup_worker'
        ),
        packageSnapshotId: 'aepsnap_lookup_worker',
        stagingDirectoryRef: 'server/runtime/worker-backend-sessions/aepsnap_lookup_worker',
      };
      expect((await backend.findDurableSandboxBinding(workerIdentity))?.sandboxBindingRef).toBe(
        'sandbox-binding-lookup-worker'
      );
      await expect(
        backend.findDurableSandboxBinding({
          ...workerIdentity,
          backendSessionId: nanoHostBackendSessionId(otherIncarnation, 'aepsnap_lookup_worker'),
        })
      ).rejects.toThrow('NanoHost cleanup lineage does not match the requested runtime owner.');

      await createNanoHostHarnessRuntime(coreDb, {
        adapterId: 'codex',
        adapterVersion: '0.153.4',
        harnessBindingRef: 'harness-binding-lookup-agent',
        harnessCompatibilityKey: 'd'.repeat(64),
        harnessInstanceId: 'harness-lookup-agent',
        imageDigest: `sha256:${'4'.repeat(64)}`,
        originPhysicalEpoch: 'hepoch_019af584-0000-7abc-8123-456789abcdef',
        sandboxBindingRef: 'sandbox-binding-lookup-agent',
        sandboxCompatibilityKey: '9'.repeat(64),
        sandboxIntegrationBindingRef: 'integration-sandbox-binding-lookup-agent',
        sandboxRuntimeId: testEntityId('sbxi', 'lookup_agent'),
        runtimeTargetId: 'target_lookup',
        timestamp: '2026-08-21T00:00:00.000Z',
      });
      await openNanoHostHarnessHandle(coreDb, {
        bindingCompatibilityKey: 'e'.repeat(64),
        launchId: testEntityId('launch', 'as_lookup_agent'),
        harnessHandleId: 'binding-lookup-agent',
        effectiveSetupGeneration: 1,
        harnessInstanceId: 'harness-lookup-agent',
        threadId: 'th_00000000-0000-745f-8011-8eeba156aed6',
        timestamp: '2026-08-21T00:00:00.000Z',
        workspaceId: 'ws_00000000-0000-7372-b5d3-9ed01d53b7fc',
      });
      const agentIdentity: WorkerGovernanceBackendSessionIdentity = {
        ...nonProjectingIdentity,
        launchId: testEntityId('launch', 'as_lookup_agent'),
        backendSessionId: nanoHostBackendSessionId(
          testEntityId('sbxi', 'lookup_agent'),
          'aepsnap_lookup_agent'
        ),
        packageSnapshotId: 'aepsnap_lookup_agent',
        stagingDirectoryRef: 'server/runtime/worker-backend-sessions/aepsnap_lookup_agent',
      };
      expect((await backend.findDurableSandboxBinding(agentIdentity))?.sandboxBindingRef).toBe(
        'sandbox-binding-lookup-agent'
      );
      expect(
        await backend.findDurableSandboxBinding({
          ...agentIdentity,
          backendSessionId: nanoHostBackendSessionId(otherIncarnation, 'aepsnap_lookup_agent'),
        })
      ).toBeNull();
      await expect(
        backend.findDurableSandboxBinding({
          ...agentIdentity,
          runtimeTargetId: 'target_lookup_missing',
        })
      ).rejects.toThrow('NanoHost cleanup lineage does not match the requested runtime owner.');
      await expect(
        backend.findDurableSandboxBinding({
          ...agentIdentity,
          deploymentId: 'deployment_lookup_mismatch',
        })
      ).rejects.toThrow('NanoHost cleanup lineage does not match the requested runtime owner.');
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('widens a Harness-unknown operation to the owning Sandbox reuse fence', async () => {
    const coreDb = await createFactoryCoreDb();
    try {
      await mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
        sqlite
          .prepare(
            `INSERT INTO nanohost_runtime_targets (
             target_id, identity_id, deployment_id, connection_generation,
             predecessor_fenced, ready, fresh_empty, physical_epoch, receipt_store_id, observed_at, slot_count, lifecycle_state
           ) VALUES ('target_harness_unknown', 'identity_harness_unknown', 'deployment_harness_unknown', 1, 1, 1, 1, '${TEST_NANOHOST_PHYSICAL_EPOCH}', '${TEST_CREATE_RECEIPT_STORE_ID}', ?, 1, 'Online')`
          )
          .run('2026-08-21T00:00:00.000Z')
      );
      await createNanoHostHarnessRuntime(coreDb, {
        adapterId: 'codex',
        adapterVersion: '0.153.4',
        harnessBindingRef: 'harness-binding-unknown',
        harnessCompatibilityKey: 'd'.repeat(64),
        harnessInstanceId: 'harness-unknown',
        imageDigest: `sha256:${'c'.repeat(64)}`,
        originPhysicalEpoch: 'hepoch_019af584-0000-7abc-8123-456789abcdef',
        sandboxBindingRef: 'sandbox-binding-unknown',
        sandboxCompatibilityKey: 'd'.repeat(64),
        sandboxIntegrationBindingRef: 'integration-sandbox-binding-unknown',
        sandboxRuntimeId: 'sandbox-runtime-unknown',
        runtimeTargetId: 'target_harness_unknown',
        timestamp: '2026-08-21T00:00:00.000Z',
      });
      await queueNanoHostHarnessOperation(coreDb, {
        body: {},
        harnessInstanceId: 'harness-unknown',
        operation: 'harness.drain',
        timestamp: '2026-08-21T00:00:01.000Z',
      });
      const command = await dispatchNanoHostHarnessOperation(coreDb, {
        now: () => '2026-08-21T00:00:02.000Z',
        sandboxIntegrationBindingRef: 'integration-sandbox-binding-unknown',
      });
      if (!command) {
        throw new Error('Expected one dispatched Harness command.');
      }

      await markNanoHostHarnessOperationUnknown(coreDb, {
        harnessBindingRef: 'harness-binding-unknown',
        operationId: command.operationId,
        timestamp: '2026-08-21T00:00:03.000Z',
      });

      expect(
        readTestEvidence(coreDb, (sqlite) =>
          sqlite
            .prepare(
              `SELECT lifecycle_state AS lifecycleState, health_state AS healthState,
                    drain_state AS drainState, cleanup_state AS cleanupState
             FROM sandbox_runtime_records WHERE sandbox_runtime_id = 'sandbox-runtime-unknown'`
            )
            .get()
        )
      ).not.toEqual({
        cleanupState: 'clean',
        drainState: 'accepting',
        healthState: 'ready',
        lifecycleState: 'open',
      });
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('isolates unproved co-residency while retaining static inputs and private Context namespaces', async () => {
    const coreDb = await createFactoryCoreDb();
    try {
      await mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
        sqlite
          .prepare(
            `INSERT INTO nanohost_runtime_targets (
             target_id, identity_id, deployment_id, connection_generation,
             predecessor_fenced, ready, fresh_empty, physical_epoch, receipt_store_id, observed_at, slot_count, lifecycle_state
           ) VALUES ('target_factory_compatibility', 'identity_factory_compatibility', 'deployment_factory_compatibility', 1, 1, 1, 1, '${TEST_NANOHOST_PHYSICAL_EPOCH}', '${TEST_CREATE_RECEIPT_STORE_ID}', ?, 1, 'Online')`
          )
          .run('2026-08-21T00:00:00.000Z')
      );
      const runtime = createConfiguredWorkerLifecycleRuntime({
        releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
        coreDb,
        env: {},
        workerControlGateway: new WorkerControlGateway(),
      });
      const backend = (
        runtime.turnExecutor as unknown as {
          readonly backend: WorkerGovernanceBackend;
        }
      ).backend;
      const packageFor = (
        turnId: string,
        overrides: {
          readonly actorId?: string;
          readonly mountLabel?: string;
          readonly sensitivity?: string;
        } = {}
      ) =>
        ({
          agent: { runtimeKind: 'codex', runtimeVersion: '0.153.4' },
          backend: {},
          capabilities: {},
          control: { adapter: { targetRuntime: 'codex' } },
          credentials: { declarations: [] },
          extensions: {
            openkit: {
              workerStorage: {
                workSlotRef: workerStorageDefaultWorkSlotRef(
                  'ws_00000000-0000-7b28-a22f-e9264be03c98',
                  `${testEntityId('th', `thread-${turnId}`)}`
                ),
              },
            },
          },
          llm: {},
          policy: {
            filesystem: {
              rules: [
                {
                  access: 'read-only',
                  id: 'openkit-context-package',
                  workerPath: `/openkit/sessions/${testEntityId('launch', `agent-session-${turnId}`)}/context`,
                },
              ],
            },
          },
          resources: {},
          runtime: { image: { kind: 'reference', ref: 'openkit/worker:test' } },
          schemaVersion: 1,
          scope: {
            launchId: testEntityId('launch', `agent-session-${turnId}`),
            threadId: testEntityId('th', `thread-${turnId}`),
            triggerActor: {
              kind: 'user',
              id: overrides.actorId ?? 'usr_00000000-0000-762e-acbb-d80b6f0e8f34',
            },
            turnId: testEntityId('tu', `turn-${turnId}`),
            workspaceId: 'ws_00000000-0000-7b28-a22f-e9264be03c98',
          },
          snapshotId: `snapshot-${turnId}`,
          supply: { services: [] },
          vault: {},
          workspace: {
            generatedFiles: [
              {
                access: 'read-only',
                contentRef: `agent-environment-package://snapshot-${turnId}`,
                id: 'agent-environment-package',
                target: `/openkit/sessions/${testEntityId('launch', `agent-session-${turnId}`)}/config/package.json`,
              },
            ],
            inputs: [
              {
                access: 'read-only',
                id: `context_${testEntityId('tu', `turn-${turnId}`)}`,
                kind: 'generated',
                materialization: {
                  contentDigest: `sha256:${turnId.repeat(64).slice(0, 64)}`,
                  slotId: 'context',
                  strategy: 'filesystem',
                },
                source: {
                  kind: 'generated',
                  pathRef: `threads/${testEntityId('th', `thread-${turnId}`)}/turns/${testEntityId('tu', `turn-${turnId}`)}/context-package`,
                },
                target: `/openkit/sessions/${testEntityId('launch', `agent-session-${turnId}`)}/context`,
              },
              {
                access: 'read-only',
                id: 'workspace-source',
                kind: 'directory',
                mount: { label: overrides.mountLabel ?? 'primary' },
                source: {
                  kind: 'workspace-dir',
                  pathRef: 'workspace-root://source',
                  sensitivity: overrides.sensitivity ?? 'internal',
                },
                target: '/workspace/inputs/source',
              },
            ],
            outputs: [
              {
                id: 'turn-output-root',
                path: `/openkit/sessions/${testEntityId('launch', `agent-session-${turnId}`)}/outputs`,
                registerAsArtifacts: true,
                retention: 'sync-on-turn-end',
              },
            ],
            root: '/workspace',
          },
        }) as AgentEnvironmentPackage;
      const planFor = async (environmentPackage: AgentEnvironmentPackage) =>
        (await backend.planSession(environmentPackage)).backendSessionId;
      const keyFor = async (environmentPackage: AgentEnvironmentPackage) =>
        nanoHostEffectIdentity.nanoHostIncarnationIdFromBackendSessionId(
          await planFor(environmentPackage)
        );
      const baselinePackage = await packageFor('a');
      const baseline = await keyFor(baselinePackage);

      expect(await keyFor(await packageFor('b'))).not.toBe(baseline);
      expect(await planFor(await packageFor('b'))).not.toBe(await planFor(baselinePackage));
      expect(
        await keyFor(await packageFor('a', { actorId: 'usr_00000000-0000-7de9-993f-8088d6e797b7' }))
      ).not.toBe(baseline);
      expect(await keyFor(await packageFor('a', { mountLabel: 'secondary' }))).not.toBe(baseline);
      expect(await keyFor(await packageFor('a', { sensitivity: 'restricted' }))).not.toBe(baseline);
      expect(
        await keyFor({ ...baselinePackage, resources: { cpu: { limitMillicores: 1000 } } })
      ).not.toBe(baseline);
      expect(
        await keyFor({
          ...baselinePackage,
          runtime: { ...baselinePackage.runtime, process: { user: 'worker' } },
        })
      ).not.toBe(baseline);

      expect(openShellFilesystemGrantsFromPackagePolicy(baselinePackage)).toEqual([
        { access: 'read-only', path: '/openkit/sessions' },
      ]);
      for (const change of [
        (value: AgentEnvironmentPackage) => {
          value.policy.filesystem!.rules[0] = {
            access: 'read-only',
            id: 'other-rule',
            workerPath: value.workspace.inputs[0]!.target,
          };
        },
        (value: AgentEnvironmentPackage) => {
          value.workspace.generatedFiles[0]!.target = value.workspace.inputs[0]!.target;
        },
        (value: AgentEnvironmentPackage) => {
          value.workspace.inputs[0]!.source.pathRef = `other/${value.scope.turnId}`;
        },
      ]) {
        const first = await packageFor('a');
        const second = await packageFor('b');
        change(first);
        change(second);
        expect(await keyFor(first)).not.toBe(await keyFor(second));
      }
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('interrupts a NanoHost Turn only through its materialized Harness session', async () => {
    const coreDb = await createFactoryCoreDb();
    try {
      const workerControlGateway = new WorkerControlGateway({
        now: () => '2026-08-12T00:00:00.000Z',
      });
      const runtime = createConfiguredWorkerLifecycleRuntime({
        releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
        coreDb,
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
      const db = openWorkspaceDb(coreDb.dataRoot, workspaceIdForOwner(turn.owner));
      try {
        db.sqlite.transaction(() =>
          admitTestThreadRun(db, turn.threadId, turn.id, launchId, {
            environmentPackageSnapshotId: packageSnapshotId,
            retainedStorage: {
              storageRef: testEntityId('wst', turn.id),
              workSlotRef: 'worker',
              attachmentGeneration: 1,
            },
          })
        )();
      } finally {
        db.sqlite.close();
      }
      const priorPackageSnapshotId = `${packageSnapshotId}_prior`;
      workerControlGateway.registerSession({
        scope: {
          launchId,
          requestId: null,
          threadId: turn.threadId,
          turnId: turn.id,
          workspaceId: workspaceIdForOwner(turn.owner),
        },
        snapshotId: priorPackageSnapshotId,
      } as AgentEnvironmentPackage);
      workerControlGateway.registerSession({
        scope: {
          launchId,
          requestId: null,
          threadId: turn.threadId,
          turnId: turn.id,
          workspaceId: workspaceIdForOwner(turn.owner),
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
      coreDb.sqlite.close();
    }
  });

  it.each([
    {
      expected: true,
      inspection: { cleanupState: 'clean', digest: 'a'.repeat(64), state: 'open' },
      name: 'keeps a proved binding reusable after an unsuccessful later Turn',
      proved: 'a'.repeat(64),
      recorded: ['a'.repeat(64)],
      resume: null,
    },
    {
      expected: false,
      inspection: { cleanupState: 'clean', digest: 'b'.repeat(64), state: 'open' },
      name: 'refuses reuse when the handle digest changed',
      proved: 'a'.repeat(64),
      recorded: [],
      resume: null,
    },
    {
      expected: false,
      inspection: { cleanupState: 'clean', digest: null, state: 'open' },
      name: 'refuses reuse of a first Turn that ended without completion or proof',
      proved: null,
      recorded: [],
      resume: null,
    },
    {
      expected: false,
      inspection: { cleanupState: 'clean', digest: 'c'.repeat(64), state: 'open' },
      name: 'records the proof of a first Turn that ended without completion but refuses reuse',
      proved: null,
      recorded: ['c'.repeat(64)],
      resume: null,
    },
    {
      expected: false,
      inspection: { cleanupState: 'pending', digest: 'a'.repeat(64), state: 'failed' },
      name: 'refuses reuse of a failed binding',
      proved: 'a'.repeat(64),
      recorded: ['a'.repeat(64)],
      resume: null,
    },
    {
      expected: false,
      inspection: { cleanupState: 'clean', digest: 'd'.repeat(64), state: 'failed' },
      name: 'records the ready proof of a failed first binding and refuses reuse',
      proved: null,
      recorded: ['d'.repeat(64)],
      resume: null,
    },
    {
      expected: false,
      inspection: { cleanupState: 'clean', digest: 'b'.repeat(64), state: 'open' },
      name: 'refuses a ready proof that disagrees with the carried resume digest',
      proved: null,
      recorded: [],
      resume: 'a'.repeat(64),
    },
    {
      expected: false,
      inspection: { cleanupState: 'clean', digest: 'a'.repeat(64), state: 'open' },
      name: 'records a first ready proof that agrees with the carried resume and refuses reuse without completion',
      proved: null,
      recorded: ['a'.repeat(64)],
      resume: 'a'.repeat(64),
    },
    {
      expected: 'throws',
      inspection: { cleanupState: 'pending', digest: 'a'.repeat(64), state: 'active' },
      name: 'rejects an inspection that has not reached the Turn barrier',
      proved: 'a'.repeat(64),
      recorded: ['a'.repeat(64)],
      resume: null,
    },
  ] as const)(
    'terminal inspection $name',
    async ({ expected, inspection, proved, recorded, resume }) => {
      const coreDb = await createFactoryCoreDb();
      try {
        const runtime = createConfiguredWorkerLifecycleRuntime({
          releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
          coreDb,
          env: {},
          workerControlGateway: new WorkerControlGateway(),
        });
        const backend = (
          runtime.turnExecutor as unknown as {
            readonly backend: {
              inspectTerminalHarnessSession(session: unknown): Promise<void>;
              queueAndWaitForHarnessOperation(
                session: unknown,
                operation: string,
                body: Readonly<Record<string, unknown>>
              ): Promise<Readonly<Record<string, unknown>>>;
            };
          }
        ).backend;
        const retainedStorage = {
          storageRef: 'wst_00000000-0000-7ac8-9f6c-13552db6aa87',
          workSlotRef: 'slot-inspect',
        };
        const environmentPackage = {
          extensions: { openkit: { workerStorage: { workSlotRef: retainedStorage.workSlotRef } } },
          scope: {
            launchId: testEntityId('launch', 'as_factory_inspect'),
            requestId: null,
            threadId: DEMO_THREAD_ID,
            turnId: testEntityId('tu', 'turn_factory_inspect'),
            workspaceId: DEMO_WORKSPACE_ID,
          },
          snapshotId: 'aepsnap_factory_inspect',
        } as AgentEnvironmentPackage;
        const ownerUserId = ensureLocalUser(coreDb);
        const { launchId, threadId, turnId, workspaceId } = environmentPackage.scope;
        recordWorkspaceOwnerMembership({ coreDb, ownerUserId, workspaceId });
        const entry = createSchedulerAdmissionEntry(coreDb, {
          backendId: 'nanohost',
          queueEntryId: 'terminal-inspection-fixture',
          requestedAgentId: 'agent_codex_host',
          workspaceId,
          threadId,
          turnId,
          inputRef: schedulerFixtureInput(
            workspaceId,
            turnId,
            'Inspect the original terminal session'
          ),
          triggerActor: { kind: 'user', id: ownerUserId },
        });
        const submitted = await submitTestNanoHostWorkerLease(
          coreDb,
          entry,
          'fixture-terminal-inspection-binding',
          {
            launchId,
            packageSnapshotId: environmentPackage.snapshotId,
            workerControlTokenHash: 'a'.repeat(64),
            workerInferenceTokenHash: 'b'.repeat(64),
            workerCapabilityTokenHash: 'c'.repeat(64),
          },
          { attemptId: testEntityId('attempt', 'attempt_factory_inspect') }
        );
        const anchor = await readAdmittedBackendSession(coreDb, submitted.attemptId);
        if (!anchor)
          throw new Error('Terminal inspection fixture has no admitted original anchor.');
        const recordedDigests: string[] = [];
        const binding = {
          bindingCompatibilityKey: 'compatibility',
          harnessHandleId: 'binding_factory_inspect',
          nativeHandleDigest: proved as string | null,
          nextTurnSequence: 2,
        };
        const session = {
          harnessHandleId: 'binding_factory_inspect',
          environmentPackage,
          attemptId: submitted.attemptId,
          identity: anchor,
          nativeResume: resume
            ? {
                digest: resume,
                locator: testEntityId('launch', 'as_factory_predecessor'),
              }
            : null,
          nativeSessionReusable: false,
          recordNativeHandleDigest: (digest: string, actualStorage: typeof retainedStorage) => {
            expect(actualStorage).toEqual(retainedStorage);
            recordedDigests.push(digest);
          },
          sharedHarness: {
            sandbox: { workerStorageBinding: { storageRef: retainedStorage.storageRef } },
            adapterId: 'codex',
            bindings: new Map([[environmentPackage.scope.launchId, binding]]),
          },
          terminalInspectionComplete: false,
          turnStopSettlement: Promise.resolve(),
        };
        const operations: string[] = [];
        backend.queueAndWaitForHarnessOperation = async (_session, operation) => {
          operations.push(operation);
          return {
            // A resident host is still running at the barrier; child state is not the proof.
            childState: 'running',
            cleanupState: inspection.cleanupState,
            nativeHandleDigest: inspection.digest,
            nativeHandleState: inspection.digest ? 'ready' : 'pending',
            state: inspection.state,
          };
        };

        if (expected === 'throws') {
          await expect(backend.inspectTerminalHarnessSession(session)).rejects.toThrow(
            'terminal session inspection is incompatible'
          );
          expect(session.terminalInspectionComplete).toBe(false);
          // Rejection of the barrier keeps the already accepted proof on the binding.
          expect(binding.nativeHandleDigest).toBe(recorded.at(-1) ?? proved);
        } else {
          await backend.inspectTerminalHarnessSession(session);
          expect(session).toMatchObject({
            nativeSessionReusable: expected,
            terminalInspectionComplete: true,
          });
          expect(binding.nativeHandleDigest).toBe(recorded.at(-1) ?? proved);
        }
        // Any exact ready proof reaches the AgentSession owner whether or not reuse follows.
        expect(recordedDigests).toEqual(recorded);
        // Inspection alone never closes the binding; closeout decides that from reusability.
        expect(operations).toEqual(['session.inspect']);
      } finally {
        coreDb.sqlite.close();
      }
    }
  );

  it('refuses terminal inspection before dispatch when the AgentSession recorder is absent', async () => {
    const coreDb = await createFactoryCoreDb();
    try {
      const runtime = createConfiguredWorkerLifecycleRuntime({
        releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
        coreDb,
        env: {},
        workerControlGateway: new WorkerControlGateway(),
      });
      const backend = (
        runtime.turnExecutor as unknown as {
          readonly backend: {
            inspectTerminalHarnessSession(session: unknown): Promise<void>;
            queueAndWaitForHarnessOperation(
              session: unknown,
              operation: string,
              body: Readonly<Record<string, unknown>>
            ): Promise<Readonly<Record<string, unknown>>>;
          };
        }
      ).backend;
      const operations: string[] = [];
      const session = {
        environmentPackage: {
          scope: {
            launchId: testEntityId('launch', 'as_factory_inspect'),
            requestId: null,
            threadId: 'th_00000000-0000-728a-9acc-1d67cef1f13c',
            turnId: testEntityId('tu', 'turn_factory_inspect'),
            workspaceId: 'ws_00000000-0000-7af6-9cee-9356913f50cf',
          },
          snapshotId: 'aepsnap_factory_inspect',
        },
        recordNativeHandleDigest: null,
        sharedHarness: { bindings: new Map() },
        terminalInspectionComplete: false,
        turnStopSettlement: Promise.resolve(),
      };
      backend.queueAndWaitForHarnessOperation = async () => {
        operations.push('session.inspect');
        return {
          cleanupState: 'clean',
          nativeHandleDigest: 'a'.repeat(64),
          nativeHandleState: 'ready',
          state: 'failed',
        };
      };
      await expect(backend.inspectTerminalHarnessSession(session)).rejects.toThrow(
        'NanoHost terminal inspection requires its AgentSession recorder before dispatch.'
      );
      expect(operations).toEqual([]);
      expect(session.terminalInspectionComplete).toBe(false);
    } finally {
      coreDb.sqlite.close();
    }
  });

  it.each(['failure', 'mismatch'] as const)(
    'acquires an exact local digest before inspection and stops when acquisition fails (%s)',
    async (acquisitionResult) => {
      const coreDb = await createFactoryCoreDb();
      const effects: NanoHostSessionEffectRequest[] = [];
      const localDigest = `sha256:${'d'.repeat(64)}`;
      const suffix =
        acquisitionResult === 'failure' ? 'factory_newest_lease' : `acquire_${acquisitionResult}`;
      const turnId = testEntityId('tu', `turn_${suffix}`);
      const attemptId = testEntityId('attempt', `lease_${suffix}`);
      const launchId = testEntityId('launch', `as_${suffix}`);
      const setup = createTestAgentSetup({
        imageRef: localDigest,
        requiredCapabilities: ['trusted-worker-inference-relay'],
      });
      setup.manifest.runtime.image = { kind: 'reference', pullPolicy: 'never', ref: localDigest };
      const ownerUserId = ensureLocalUser(coreDb);
      const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
      recordWorkspaceOwnerMembership({ coreDb, ownerUserId, workspaceId: DEMO_WORKSPACE_ID });
      await recordTestNativeRuntimeTarget(coreDb);
      await admitFactoryNativeEnvironment(coreDb, setup.manifest);
      const entry = await createTestQueueEntry(coreDb, {
        backendId: 'nanohost',
        queueEntryId: `queue:${attemptId}`,
        requestId: testEntityId('tu', `request_${suffix}`).slice(3),
        requestedAgentId: setup.manifest.id,
        threadId: DEMO_THREAD_ID,
        turnId,
        text: 'Acquire the exact local image.',
        triggerActor: { kind: 'user', id: ownerUserId },
        workspaceId: DEMO_WORKSPACE_ID,
      });
      await publishFactoryAdmission(store, entry);
      let preparationObserved = false;
      const nativeStorage = await reopenAdmittedTestNanoHost(coreDb);
      const runtime = createConfiguredWorkerLifecycleRuntime({
        nanoHostRecovery: testNanoHostRecoveryJoins(nativeStorage),
        releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
        coreDb,
        store,
        env: {},
        fileAdmission: new FileStorageAdmission(coreDb.dataRoot, () => 1_000_000_000n),
        workerControlGateway: createDefaultWorkerControlGateway(coreDb, undefined, nativeStorage),
        nanoHostSessionDispatch: withModeledObjectExchange({
          async peerEffect(requestOrConnection: object, carried?: NanoHostSessionEffectRequest) {
            const request = carried ?? (requestOrConnection as NanoHostSessionEffectRequest);
            effects.push(request);
            if (request.kind === 'image.acquire') {
              const original = attempts.requireSchedulerExecutionAttempt(coreDb, attemptId);
              expect(store.getTurnLineage(store.getTurnById(turnId))?.launchId).toBe(launchId);
              expect(await readAdmittedBackendSession(coreDb, attemptId)).toMatchObject({
                turnId,
                launchId,
              });
              // Scheduler Admission And Launch: the original preparation excludes a second grant.
              expect(() =>
                recordTestExecutionAttempt(coreDb, {
                  entry,
                  attemptId: testEntityId('attempt', `duplicate_${suffix}`),
                  launchId,
                  inputRef: original.inputRef!,
                  bindingRef: original.bindingRef!,
                  sessionCompatibilityKey: 'duplicate-refused',
                  now: () => new Date().toISOString(),
                })
              ).toThrow('no longer dispatchable');
              preparationObserved = true;
              if (acquisitionResult === 'failure')
                throw new Error('exact local image is unavailable');
              return {
                digest: acquisitionResult === 'mismatch' ? `sha256:${'e'.repeat(64)}` : localDigest,
              };
            }
            if (request.kind === 'image.inspect') return nanoHostImageInspection(request);
            if (request.kind === 'sandbox.create') throw new Error('Sandbox creation reached');
            throw new Error(`Unexpected image trial effect: ${request.kind}`);
          },
          poll: async () => null,
          async result() {},
          async route() {
            throw new Error('Unexpected semantic route.');
          },
        }),
      });
      const dispatch = () =>
        runSchedulerDispatchLoop({
          coreDb,
          store,
          turnExecutor: runtime.turnExecutor,
          executionBackend: runtime.turnExecutor.executionBackend!,
          agentManifests: [setup.manifest],
          gatewayConfig: createTestGatewayConfig(),
          maxDispatches: 1,
          createAttemptId: () => attemptId,
          createLaunchId: () => launchId,
          providerRegistry: new ProviderRegistry([
            {
              id: 'agent-openrouter',
              displayName: 'Image fixture',
              kind: 'local',
              models: ['openai/gpt-5.2'],
            },
          ]),
        });
      try {
        const failure = await dispatch().catch((error: unknown) => error);
        const messages = (error: unknown): string[] =>
          error instanceof AggregateError
            ? [error.message, ...error.errors.flatMap(messages)]
            : [error instanceof Error ? error.message : String(error)];
        expect(failure).toBeInstanceOf(Error);
        expect(
          preparationObserved,
          'The real native preparation must reach image acquisition.'
        ).toBe(true);
        expect(messages(failure)).toContain(
          acquisitionResult === 'failure'
            ? 'exact local image is unavailable'
            : acquisitionResult === 'mismatch'
              ? 'NanoHost local image acquisition returned a different digest.'
              : 'Sandbox creation reached'
        );
        // NanoHost Image Acquisition And Build forbids inspection/create after refusal or mismatch.
        expect(effects.map((effect) => effect.kind)).toEqual(
          acquisitionResult === 'match'
            ? ['image.acquire', 'image.inspect', 'sandbox.create']
            : ['image.acquire']
        );
        const anchor = (await readAdmittedBackendSession(coreDb, attemptId))!;
        expect(anchor).toMatchObject({ turnId, launchId, attemptId });
        expect(effects[0]?.input).toMatchObject({
          imageReference: localDigest,
        });
        if (acquisitionResult !== 'match') {
          expect(await readFactoryWorkspaceBindings(coreDb, entry.workspaceId)).toEqual([]);
          return;
        }
        expect(effects[1]?.input).toEqual({ imageDigest: localDigest });
        expect(effects[2]?.input).toMatchObject({
          imageDigest: localDigest,
          leaseId: attemptId,
          backendSessionId: anchor.backendSessionId,
          packageSnapshotId: anchor.packageSnapshotId,
        });
        // The original Create receipt must resolve before wider cleanup can claim a command.
        expect(effects[2]?.requestId).toMatch(/^[0-9a-f]{64}$/);
        expect(anchor).toMatchObject({ state: 'materializing', physicalCleanedAt: null });
        expect(
          await readFactoryStorageBinding(
            coreDb,
            {
              storageRef: (effects[2]!.input.storage as { storageRef: string }).storageRef,
            }.storageRef
          )
        ).toMatchObject({ state: 'reserved', currentSandboxBindingRef: null });
        const original = attempts.requireSchedulerExecutionAttempt(coreDb, attemptId);
        expect(original).toMatchObject({
          disposition: 'unknown',
          operationId: effects[2]?.requestId,
          phase: 'closing',
          fenceRef: null,
        });
        await expect(runtime.cleanupBackendSession(anchor)).rejects.toBeInstanceOf(
          NanoHostCleanupFencePendingError
        );
        const competing = await createTestQueueEntry(coreDb, {
          ...entry,
          queueEntryId: `queue:${attemptId}:competing`,
          requestId: testEntityId('tu', 'request_acquire_match_competing').slice(3),
          turnId: testEntityId('tu', 'turn_acquire_match_competing'),
          text: readFactoryAdmissionInput(store, entry),
        });
        await publishFactoryAdmission(store, competing);
        expect((await dispatch()).startedTurns).toEqual([]);
        expect(effects).toHaveLength(3);
        expect(attempts.requireSchedulerExecutionAttempt(coreDb, attemptId)).toEqual(original);
        expect(await readAdmittedBackendSession(coreDb, attemptId)).toEqual(anchor);
      } finally {
        await shutdownControlStoreWorkerClient();
        coreDb.sqlite.close();
      }
    }
  );

  // These independent Tasks retain their original 60-second local runner budget.
  it.each([
    'active',
    'closeout',
    'late-capacity',
    'materialization-forced-retirement-guard',
  ] as const)(
    'keeps an independent Task queued until one-Sandbox release: %s',
    async (scenario) => {
      const coreDb = await createFactoryCoreDb();
      const ownerUserId = ensureLocalUser(coreDb);
      const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
      const workspaceId = DEMO_WORKSPACE_ID;
      recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId });
      const threadIds = ['first', 'second'].map((label) => testEntityId('th', `th_busy_${label}`));
      for (const threadId of threadIds)
        await store.createThread(workspaceId, 'Independent Task', threadId);
      const setup = createTestAgentSetup({
        requiredCapabilities: ['trusted-worker-inference-relay'],
      });
      // Under custody D2, distinct Threads in the same Workspace share compatible Sandboxes;
      // use a second image for the independent Task so it still proves physical one-Sandbox retirement.
      const secondSetup = createTestAgentSetup({
        agentId: 'agent_busy_independent_second',
        imageRef: `sha256:${'b'.repeat(64)}`,
        requiredCapabilities: ['trusted-worker-inference-relay'],
      });
      await admitFactoryNativeEnvironment(coreDb, secondSetup.manifest);
      const initial = createInMemoryRuntimeConfigSnapshot({
        ...loadRuntimeConfig(coreDb.dataRoot),
        agentManifests: [setup.manifest, secondSetup.manifest],
        gatewayConfig: createTestGatewayConfig(),
        providerRegistry: new ProviderRegistry([
          {
            id: 'agent-openrouter',
            displayName: 'Busy fixture',
            kind: 'local',
            models: ['openai/gpt-5.2'],
          },
        ]),
        openKitConfig: {
          defaults: { defaultAgentId: setup.manifest.id },
          nanohost: {
            maxActiveTurnsPerSandbox: scenario === 'active' || scenario === 'closeout' ? 1 : 2,
          },
        },
      });
      const reduced = createInMemoryRuntimeConfigSnapshot({
        ...initial,
        openKitConfig: { ...initial.openKitConfig, nanohost: { maxActiveTurnsPerSandbox: 1 } },
      });
      const raised = createInMemoryRuntimeConfigSnapshot({
        ...initial,
        openKitConfig: { ...initial.openKitConfig, nanohost: { maxActiveTurnsPerSandbox: 4 } },
      });
      let configuration = initial;
      const config = createRuntimeConfigManager({
        dataRoot: coreDb.dataRoot,
        initialSnapshot: initial,
      });
      const configRead = vi.spyOn(config, 'current').mockImplementation(() => configuration);
      const native = await createNativeTaskAdmissionFixture(coreDb, store, {
        shareDesiredLifecycle: true,
        readRuntimeConfig: () => config.current(),
      });
      const executor = native.executor;
      const backend = executor.executionBackend as WorkerGovernanceBackend;
      const held = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const collect = backend.collectTranscript.bind(backend);
      const collection = vi
        .spyOn(backend, 'collectTranscript')
        .mockImplementation(async (...args) => {
          const transcript = await collect(...args);
          if (scenario === 'closeout') {
            held.resolve();
            await release.promise;
          }
          return transcript;
        });
      const inspect = backend.inspectMaterializationCapacity!.bind(backend);
      const continuity = backend.prepareHarnessContinuity!.bind(backend);
      const delayedGuard =
        scenario === 'late-capacity' || scenario === 'materialization-forced-retirement-guard';
      let staleObservation = delayedGuard;
      let secondCommitted = false;
      const emptyContinuity = await continuity({
        launchId: testEntityId('launch', 'busy-empty-observation'),
        threadId: threadIds[1]!,
        workspaceId,
        reuseAllowed: true,
      });
      expect(emptyContinuity).toBe('absent');
      // Bounded missed-observation fault: early checks see the pre-resident target.
      // The materialization/retirement owner below remains real and must refuse
      // against the actual first binding without opening or deleting anything.
      const earlyContinuity = vi
        .spyOn(backend, 'prepareHarnessContinuity')
        .mockImplementation(async (input) => {
          try {
            return await continuity(input);
          } catch (error) {
            // Lose only this early busy observation; retain real continuity work
            // and every other refusal. Final materialization receives no stale read.
            if (
              staleObservation &&
              input.threadId === threadIds[1] &&
              error instanceof WorkerGovernanceCapacityUnavailableError
            )
              return emptyContinuity;
            throw error;
          }
        });
      const earlyCapacity = vi
        .spyOn(backend, 'inspectMaterializationCapacity')
        .mockImplementation(async (pkg) =>
          staleObservation &&
          pkg.scope.threadId === threadIds[1] &&
          (!secondCommitted || scenario === 'materialization-forced-retirement-guard')
            ? 'available'
            : inspect(pkg)
        );
      const commit = executor.commitPreparedLaunchForTurn!.bind(executor);
      const commitObservation = vi
        .spyOn(executor, 'commitPreparedLaunchForTurn')
        .mockImplementation(async (...args) => {
          const result = await commit(...args);
          if (args[1].preparation.turn.threadId === threadIds[1]) {
            secondCommitted = true;
            if (scenario === 'late-capacity' && staleObservation) configuration = reduced;
          }
          return result;
        });
      const materialize = backend.materialize.bind(backend);
      const materializationCapacity: string[] = [];
      const materialization = vi
        .spyOn(backend, 'materialize')
        .mockImplementation(async (...args) => {
          if (args[0].scope.threadId === threadIds[1])
            materializationCapacity.push(await inspect(args[0]));
          return materialize(...args);
        });
      const commandObservation = vi.spyOn(native.runtime, 'acceptNanoHostHarnessCommand');
      const admissions = vi.spyOn(productOwners, 'observeTurnAdmission');
      const dispatches = vi.spyOn(schedulerOwners, 'runSchedulerDispatchLoop');
      const app = createAppWithWorkspaceAuthority({
        coreDb,
        dataRoot: coreDb.dataRoot,
        store,
        turnExecutor: executor,
        runtimeConfigManager: config,
        fileAdmission: native.fileAdmission,
        workerControlGateway: native.workerControlGateway,
      });
      const workspaceDb = openWorkspaceDb(coreDb.dataRoot, workspaceId);
      const requestIds = [
        '00000000-0000-4000-8000-000000000300',
        '00000000-0000-4000-8000-000000000301',
      ];
      const post = (index: number) =>
        app.request(
          ...operationRequest(
            'task.start',
            { workspaceId, threadId: threadIds[index]! },
            {
              body: JSON.stringify({
                ...(index === 1 ? { agentId: secondSetup.manifest.id } : {}),
                requestId: requestIds[index],
                input: 'Run an independent Task and complete once capacity is released.',
              }),
            }
          )
        );
      let admitted: Awaited<ReturnType<typeof native.admitTurn>> | undefined;
      try {
        const firstResponse = await post(0);
        expect(firstResponse.status, await firstResponse.clone().text()).toBe(202);
        const first = (await firstResponse.json()).turn as ReturnType<FsStore['getTurnById']>;
        const firstWork = native.executionFor(first.id);
        const firstCloseout = admissions.mock.results.find((result) => result.type === 'return')!
          .value.closeout;
        await Promise.race([firstWork.launched.promise, firstCloseout]);
        const firstAttempt = await vi.waitFor(() => {
          const attempt = attempts.listSchedulerExecutionAttemptsForTurn(coreDb, {
            workspaceId,
            threadId: first.threadId,
            turnId: first.id,
          })[0]!;
          expect(attempt).toMatchObject({
            phase: 'open',
            disposition: 'accepted',
            deadline: expect.any(String),
          });
          return attempt;
        });
        if (scenario === 'closeout') {
          firstWork.completion.resolve();
          await Promise.race([held.promise, firstWork.execution]);
        }
        expect(store.getTurnById(first.id).status).toBe('running');
        expect(executor.releaseResults).toEqual([]);
        const firstSession = originalLaunch(coreDb, firstAttempt);
        expect(firstSession.launchId).toBe(firstAttempt.launchId);
        expect(
          await requireNanoHostSnapshot(coreDb, 'nanohost.resident-worker', [firstAttempt])
        ).toMatchObject({
          id: firstAttempt.launchId,
          occupiedTurnId: scenario === 'closeout' ? null : first.id,
        });
        const firstStorage = await readFactoryStorageBinding(
          coreDb,
          firstSession.retainedStorage!.storageRef
        );
        expect(firstStorage).toMatchObject({
          state: 'attached',
          currentSandboxBindingRef: expect.any(String),
        });
        const firstBinding = await readAdmittedThreadHandleLaunch(coreDb, {
          workspaceId,
          threadId: first.threadId,
        });
        expect(firstBinding).toEqual({ launchId: firstAttempt.launchId });
        const effectsBefore = native.effects.length;
        const secondResponse = await post(1);
        expect(secondResponse.status, await secondResponse.clone().text()).toBe(202);
        const second = (await secondResponse.json()).turn as ReturnType<FsStore['getTurnById']>;
        expect(second.threadId).not.toBe(first.threadId);
        expect(second.id).not.toBe(first.id);
        const entry = attemptActionOwners
          .listQueuedSchedulerAdmissionEntries(coreDb)
          .find((candidate) => candidate.turnId === second.id)!;
        expect(entry).toMatchObject({
          status: 'queued',
          workspaceId,
          threadId: threadIds[1],
          requestId: requestIds[1],
        });
        expect(entry.workerStorageChoice).toBeNull();
        const secondScope = { workspaceId, threadId: second.threadId, turnId: second.id };
        const scope = { workspaceId, threadId: second.threadId, actorId: ownerUserId };
        const receipt = store.getCommandRequest('task.start', requestIds[1]!, scope);
        const checkpoint = getWorkerCheckpoint(
          workspaceDb,
          workspaceId,
          second.threadId,
          second.id
        );
        expect(receipt).toMatchObject({ response: { kind: 'turn', id: second.id } });
        expect(checkpoint).toMatchObject({
          stage: 'preparing',
          workerSessionId: null,
          turnId: second.id,
        });
        const eventsBefore = store.getTurnEvents(second.id);
        const { execution } = await vi.waitFor(() => {
          const index = dispatches.mock.calls.findIndex(
            ([input]) => input.callerQueueEntryId === entry.queueEntryId
          );
          const result = dispatches.mock.results[index];
          if (result?.type !== 'return') throw new Error('Original Task dispatch has not entered.');
          return { execution: result.value };
        });
        const deferred = await execution;
        // Replaced per A8 P10 ruling (a). The first Task's unresolved writer holds the Workspace, so
        // the Core claim refuses the second Task before any backend capacity check. The second Task
        // keeps its original durable admission. It gets no attempt and causes no backend contact.
        expect(deferred).toMatchObject({
          startedTurns: [],
          terminalResult: { status: 'queued', reason: 'thread-busy' },
        });
        expect(attempts.listSchedulerExecutionAttemptsForTurn(coreDb, secondScope)).toEqual([]);
        expect(
          attemptActionOwners.requireSchedulerAdmissionEntry(coreDb, entry.queueEntryId)
        ).toEqual(entry);
        const secondContact = () => [
          ...earlyContinuity.mock.calls.filter(([input]) => input.threadId === second.threadId),
          ...earlyCapacity.mock.calls.filter(([pkg]) => pkg.scope.threadId === second.threadId),
          ...commitObservation.mock.calls.filter(
            ([, input]) => input.preparation.turn.threadId === second.threadId
          ),
          ...materialization.mock.calls.filter(([pkg]) => pkg.scope.threadId === second.threadId),
        ];
        expect(secondContact()).toEqual([]);
        expect(secondCommitted).toBe(false);
        expect(materializationCapacity).toEqual([]);
        expect(native.effects.slice(effectsBefore)).toEqual([]);
        const finalGuard = scenario === 'materialization-forced-retirement-guard';
        if (delayedGuard) {
          // Replaced per A8 P10 r1 review. The Core hold now refuses before these backend guards,
          // so each decision is witnessed at the backend owner. The probe is the first Task's real
          // package. It has the resident's compatibility key, so it passes the incompatible
          // resident refusal and reaches the capacity and retirement decisions. Capacity counts
          // held attempts.
          const [probe, firstContext] = materialization.mock.calls.find(
            ([pkg]) => pkg.scope.threadId === first.threadId
          )!;
          const probeEffects = native.effects.length;
          const published: string[] = [];
          const publication = () => {
            published.push(probe.snapshotId);
          };
          expect(configuration.openKitConfig.nanohost?.maxActiveTurnsPerSandbox).toBe(2);
          // Accepted rc2 N=1 model: the active/Closing original holds the sole slot until custody release.
          expect(await inspect(probe)).toBe('capacity-saturated');
          if (scenario === 'late-capacity') {
            // A late reduction of the configured capacity still refuses the compatible probe.
            // Accepted rc2 N=1 clamps the resident limit to 1.
            configuration = reduced;
            expect(await inspect(probe)).toBe('capacity-saturated');
            expect(native.runtime.readNanoHostResidentTurnLimit()).toBe(1);
            await expect(
              materialize(probe, { ...firstContext!, beforeMaterialization: publication })
            ).rejects.toBeInstanceOf(WorkerGovernanceCapacityUnavailableError);
            configuration = initial;
          }
          if (finalGuard) {
            // The fresh-storage choice forces retirement of the compatible resident. The live first
            // Task refuses that retirement.
            await expect(
              materialize(probe, {
                ...firstContext!,
                beforeMaterialization: publication,
                workerStorageChoice: { kind: 'fresh', goalId: null, taskId: null },
              })
            ).rejects.toBeInstanceOf(WorkerGovernanceCapacityUnavailableError);
          }
          expect(published).toEqual([]);
          expect(native.effects).toHaveLength(probeEffects);
        }
        const retainedAttempt = attempts.requireSchedulerExecutionAttempt(
          coreDb,
          firstAttempt.attemptId
        );
        expect(attempts.schedulerExecutionCorrelation(retainedAttempt)).toEqual(
          attempts.schedulerExecutionCorrelation(firstAttempt)
        );
        expect(retainedAttempt).toMatchObject({
          queueEntryId: firstAttempt.queueEntryId,
          workspaceId,
          threadId: first.threadId,
          turnId: first.id,
          launchId: firstSession.launchId,
          preparationInputJson: firstAttempt.preparationInputJson,
          deadline: firstAttempt.deadline,
          disposition: 'accepted',
        });
        // Terminal evidence can advance closing while the same exclusion remains held.
        expect(['open', 'closing']).toContain(retainedAttempt.phase);
        for (const field of ['terminalCause', 'outcomeRef', 'fenceRef'] as const)
          if (firstAttempt[field] !== null)
            expect(retainedAttempt[field]).toBe(firstAttempt[field]);
        expect(
          await readAdmittedThreadHandleLaunch(coreDb, {
            workspaceId,
            threadId: first.threadId,
          })
        ).toEqual(firstBinding);
        // Creation and update timestamps do not identify the retained attachment.
        const {
          createdAt: _storageCreatedAt,
          updatedAt: _storageUpdatedAt,
          ...storageAuthority
        } = firstStorage!;
        expect(
          await readFactoryStorageBinding(coreDb, firstSession.retainedStorage!.storageRef)
        ).toMatchObject(storageAuthority);
        expect(
          await requireNanoHostSnapshot(coreDb, 'nanohost.resident-worker', [firstAttempt])
        ).toMatchObject({
          id: firstAttempt.launchId,
          occupiedTurnId: scenario === 'closeout' ? null : first.id,
        });
        expect(store.getTurnById(second.id)).toMatchObject({
          id: second.id,
          status: 'pending',
          error: null,
          completedAt: null,
        });
        expect(store.getTurnLineage(store.getTurnById(second.id))?.launchId).toBeNull();
        expect(store.getTurnEvents(second.id)).toEqual(eventsBefore);
        expect(
          store
            .getTurnEvents(second.id)
            .filter(
              (event) => event.event === 'turn.completed' && event.data.type === 'turn-completed'
            )
        ).toEqual([]);
        expect(
          attemptActionOwners.requireSchedulerAdmissionEntry(coreDb, entry.queueEntryId)
        ).toEqual(entry);
        expect(store.getCommandRequest('task.start', requestIds[1]!, scope)).toEqual(receipt);
        expect(getWorkerCheckpoint(workspaceDb, workspaceId, second.threadId, second.id)).toEqual(
          checkpoint
        );
        expect(
          await requireNanoHostSnapshot(coreDb, 'nanohost.resident-worker', [
            { workspaceId, threadId: second.threadId },
          ])
        ).toBeNull();
        for (const effect of native.effects.slice(effectsBefore))
          expect(['image.acquire', 'image.inspect']).toContain(effect.kind);
        expect(native.effects.filter((effect) => effect.kind === 'sandbox.create')).toHaveLength(1);
        expect(
          commandObservation.mock.calls
            .filter(([command]) => command.operation === 'turn.start')
            .map(([command]) => command.body.turnId)
        ).toEqual([first.id]);
        for (const [command] of commandObservation.mock.calls)
          expect(['session.open', 'session.inspect', 'turn.start']).toContain(command.operation);
        expect(executor.releaseResults).toEqual([]);
        // No attempt or backend contact for the second Task while the first Task holds the Workspace.
        expect(attempts.listSchedulerExecutionAttemptsForTurn(coreDb, secondScope)).toEqual([]);
        expect(secondContact()).toEqual([]);
        staleObservation = false;
        configuration = scenario === 'late-capacity' ? raised : initial;
        if (scenario === 'late-capacity')
          expect(native.runtime.readNanoHostResidentTurnLimit()).toBe(1);
        release.resolve();
        firstWork.completion.resolve();
        await firstWork.execution;
        await firstCloseout;
        const closedFirst = attempts.requireSchedulerExecutionAttempt(
          coreDb,
          firstAttempt.attemptId
        );
        expect(closedFirst).toMatchObject({
          phase: 'closed',
          disposition: 'accepted',
          fenceRef: expect.any(String),
        });
        expect(executor.releaseResults).toEqual([
          expect.objectContaining({
            attemptId: firstAttempt.attemptId,
            inputRef: firstAttempt.inputRef,
            state: 'released',
            fenceRef: closedFirst.fenceRef,
          }),
        ]);
        expect(store.getTurnById(first.id).status).toBe('completed');
        if (delayedGuard) {
          const [probe] = materialization.mock.calls.find(
            ([pkg]) => pkg.scope.threadId === first.threadId
          )!;
          expect(await inspect(probe)).toBe('available');
        }
        const attemptId = testEntityId('attempt', 'attempt_busy_after_release');
        const launchId = testEntityId('launch', 'as_busy_second');
        // The same durable admission resumes after the release. Core created no attempt for it.
        expect(attempts.listSchedulerExecutionAttemptsForTurn(coreDb, secondScope)).toEqual([]);
        expect(
          attemptActionOwners.requireSchedulerAdmissionEntry(coreDb, entry.queueEntryId)
        ).toEqual(entry);
        admitted = await native.admitTurn(entry, {
          attemptId,
          launchId,
          candidateLaunchId: launchId,
        });
        expect(admitted.pkg.scope).toMatchObject({
          workspaceId,
          threadId: second.threadId,
          turnId: second.id,
          requestId: requestIds[1],
          launchId,
        });
        if (scenario === 'late-capacity')
          expect(native.runtime.readNanoHostResidentTurnLimit()).toBe(1);
        expect((await admitted.complete()).startedTurns).toHaveLength(1);
        await Promise.all(
          admissions.mock.results
            .filter((result) => result.type === 'return')
            .map((result) => result.value.closeout)
        );
        expect(store.getTurnById(second.id).status).toBe('completed');
        expect(originalLaunch(coreDb, admitted.pkg.scope).launchId).toBe(launchId);
        const closedSecond = attempts.requireSchedulerExecutionAttempt(coreDb, attemptId);
        expect(closedSecond).toMatchObject({
          phase: 'closed',
          disposition: 'accepted',
          fenceRef: expect.any(String),
        });
        expect(executor.releaseResults[1]).toMatchObject({
          attemptId,
          inputRef: admitted.pkg.snapshotId,
          state: 'released',
          fenceRef: closedSecond.fenceRef,
        });
        expect(executor.releaseResults).toHaveLength(2);
        expect(originalLaunch(coreDb, admitted.pkg.scope).retainedStorage.storageRef).not.toBe(
          firstStorage!.storageRef
        );
        expect(store.getCommandRequest('task.start', requestIds[1]!, scope)).toEqual(receipt);
        const commands = commandObservation.mock.calls.map(([command]) => command);
        const starts = commands.filter((command) => command.operation === 'turn.start');
        expect(starts.map((command) => command.body.turnId)).toEqual([first.id, second.id]);
        expect(starts.map((command) => command.body.packageSnapshotId)).toEqual([
          firstAttempt.inputRef,
          admitted.pkg.snapshotId,
        ]);
        expect(starts.map((command) => command.body.launchId)).toEqual([
          firstAttempt.launchId,
          launchId,
        ]);
        const commandWires = await Promise.all(
          commandObservation.mock.results.flatMap((result) =>
            result.type === 'return' ? [result.value] : []
          )
        );
        const authorities = commandWires.flatMap((wire) =>
          wire.operation === 'turn.start'
            ? [createHash('sha256').update(String(wire.body.workerControlToken)).digest('hex')]
            : []
        );
        expect(new Set(authorities).size).toBe(2);
        for (const command of commands)
          expect(['session.open', 'session.inspect', 'session.close', 'turn.start']).toContain(
            command.operation
          );
        expect(new Set(commands.map((command) => command.operationId)).size).toBe(commands.length);
        const allowed = [
          'image.acquire',
          'image.inspect',
          'sandbox.create',
          'bridge.open',
          'reference.import',
          'file.export',
          'workspace.collect',
          'bridge.close',
          'sandbox.delete',
          'storage.inspect',
        ];
        for (const effect of native.effects) expect(allowed).toContain(effect.kind);
        expect(new Set(native.effects.map((effect) => effect.requestId)).size).toBe(
          native.effects.length
        );
        const creates = native.effects.flatMap((effect, index) =>
          effect.kind === 'sandbox.create' ? [index] : []
        );
        expect(creates).toHaveLength(2);
        expect(
          native.effects.findIndex((effect) => effect.kind === 'sandbox.delete')
        ).toBeGreaterThan(creates[0]!);
        expect(native.effects.findIndex((effect) => effect.kind === 'sandbox.delete')).toBeLessThan(
          creates[1]!
        );
        expect(
          attempts
            .listSchedulerExecutionAttemptsForTurn(coreDb, secondScope)
            .map((attempt) => attempt.attemptId)
          // Replaced per A8 P10 ruling (a): the held claim committed no busy attempt.
        ).toEqual([attemptId]);
      } finally {
        staleObservation = false;
        configuration = initial;
        release.resolve();
        for (const threadId of threadIds)
          for (const turn of store.listThreadTurns(workspaceId, threadId))
            native.executionFor(turn.id).completion.resolve();
        await admitted?.cleanup();
        await Promise.allSettled([...getSchedulerPreparationClaims(coreDb).values()]);
        // Failed assertions may leave accepted queued Tasks; cancel only through their public owner.
        for (const entry of attemptActionOwners
          .listQueuedSchedulerAdmissionEntries(coreDb)
          .filter((entry) => threadIds.includes(entry.threadId))) {
          await app.request(
            ...operationRequest('scheduler.cancel', {
              workspaceId,
              queueEntryId: entry.queueEntryId,
            })
          );
        }
        await Promise.allSettled(
          admissions.mock.results
            .filter((result) => result.type === 'return')
            .map((result) => result.value.closeout)
        );
        await Promise.allSettled(
          vi
            .mocked(executor.startTurn)
            .mock.results.filter((result) => result.type === 'return')
            .map((result) => result.value)
        );
        earlyContinuity.mockRestore();
        earlyCapacity.mockRestore();
        collection.mockRestore();
        commitObservation.mockRestore();
        materialization.mockRestore();
        commandObservation.mockRestore();
        dispatches.mockRestore();
        admissions.mockRestore();
        configRead.mockRestore();
        await native.restore();
        await shutdownControlStoreWorkerClient();
        workspaceDb.sqlite.close();
        coreDb.sqlite.close();
      }
    },
    60_000
  );

  it('defers the held-placement claim refusal with its FIFO priority when the holder releases before dispatch classifies it', async () => {
    const coreDb = await createFactoryCoreDb();
    const ownerUserId = ensureLocalUser(coreDb);
    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    const workspaceId = DEMO_WORKSPACE_ID;
    recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId });
    const threadIds = ['first', 'second', 'third'].map((label) =>
      testEntityId('th', `th_reply_${label}`)
    );
    for (const threadId of threadIds)
      await store.createThread(workspaceId, 'Independent Task', threadId);
    // A later Task in another Workspace shares no scope with the deferred claim.
    const other = await store.createWorkspace('Disjoint placement');
    recordWorkspaceOwnerMembership({ coreDb, workspaceId: other.id, ownerUserId });
    const disjointThreadId = testEntityId('th', 'th_reply_disjoint');
    await store.createThread(other.id, 'Disjoint Task', disjointThreadId);
    const setup = createTestAgentSetup({
      requiredCapabilities: ['trusted-worker-inference-relay'],
    });
    const initial = createInMemoryRuntimeConfigSnapshot({
      ...loadRuntimeConfig(coreDb.dataRoot),
      agentManifests: [setup.manifest],
      gatewayConfig: createTestGatewayConfig(),
      providerRegistry: new ProviderRegistry([
        {
          id: 'agent-openrouter',
          displayName: 'Reply fixture',
          kind: 'local',
          models: ['openai/gpt-5.2'],
        },
      ]),
      openKitConfig: {
        defaults: { defaultAgentId: setup.manifest.id },
        nanohost: { maxActiveTurnsPerSandbox: 1 },
      },
    });
    const config = createRuntimeConfigManager({
      dataRoot: coreDb.dataRoot,
      initialSnapshot: initial,
    });
    const native = await createNativeTaskAdmissionFixture(coreDb, store, {
      readRuntimeConfig: () => config.current(),
    });
    const executor = native.executor;
    const admissions = vi.spyOn(productOwners, 'observeTurnAdmission');
    const dispatches = vi.spyOn(schedulerOwners, 'runSchedulerDispatchLoop');
    const app = createAppWithWorkspaceAuthority({
      coreDb,
      dataRoot: coreDb.dataRoot,
      store,
      turnExecutor: executor,
      runtimeConfigManager: config,
      fileAdmission: native.fileAdmission,
      workerControlGateway: native.workerControlGateway,
    });
    const requestIds = [
      '00000000-0000-4000-8000-000000000310',
      '00000000-0000-4000-8000-000000000311',
      '00000000-0000-4000-8000-000000000312',
      '00000000-0000-4000-8000-000000000313',
    ];
    const post = (index: number) =>
      app.request(
        ...operationRequest(
          'task.start',
          index === 3
            ? { workspaceId: other.id, threadId: disjointThreadId }
            : { workspaceId, threadId: threadIds[index]! },
          {
            body: JSON.stringify({
              requestId: requestIds[index],
              input: 'Run an independent Task and complete once the Workspace is released.',
            }),
          }
        )
      );
    // The predecessor's release does not commit while the claim's Worker reply is unhandled. The
    // race window is after the client returns the typed claim refusal and before dispatch classifies
    // it. Hold that typed refusal at this claim reply boundary.
    const claim = nativeAttemptOwners.createSchedulerExecutionAttempt;
    const captured = Promise.withResolvers<() => void>();
    let heldReply = false;
    const claims = vi
      .spyOn(nativeAttemptOwners, 'createSchedulerExecutionAttempt')
      .mockImplementation(async (...args) => {
        try {
          return await claim(...args);
        } catch (error) {
          if (
            !heldReply &&
            error instanceof nativeAttemptOwners.ExecutionAttemptRefusal &&
            error.message === 'Execution placement has an unresolved writer.'
          ) {
            heldReply = true;
            const read = Promise.withResolvers<void>();
            captured.resolve(read.resolve);
            await read.promise;
          }
          throw error;
        }
      });
    let deliver: (() => void) | undefined;
    let secondResponse: ReturnType<typeof post> | undefined;
    let admitted: Awaited<ReturnType<typeof native.admitTurn>> | undefined;
    try {
      const firstResponse = await post(0);
      expect(firstResponse.status, await firstResponse.clone().text()).toBe(202);
      const first = (await firstResponse.json()).turn as ReturnType<FsStore['getTurnById']>;
      const firstWork = native.executionFor(first.id);
      const firstCloseout = admissions.mock.results.find((result) => result.type === 'return')!
        .value.closeout;
      await Promise.race([firstWork.launched.promise, firstCloseout]);
      const firstAttempt = await vi.waitFor(() => {
        const attempt = attempts.listSchedulerExecutionAttemptsForTurn(coreDb, {
          workspaceId,
          threadId: first.threadId,
          turnId: first.id,
        })[0]!;
        expect(attempt).toMatchObject({ phase: 'open', disposition: 'accepted' });
        return attempt;
      });
      const workspaceHeld = () =>
        journalOwners.kernelSchedulerScopeIsHeld(coreDb, [`workspace:${workspaceId}`]);
      expect(workspaceHeld()).toBe(true);
      secondResponse = post(1);
      deliver = await captured.promise;
      const entry = attemptActionOwners
        .listQueuedSchedulerAdmissionEntries(coreDb)
        .find((candidate) => candidate.threadId === threadIds[1])!;
      expect(entry).toMatchObject({ status: 'queued', workspaceId, threadId: threadIds[1] });
      const secondScope = { workspaceId, threadId: entry.threadId, turnId: entry.turnId };
      // A younger independent Task in the same Workspace completes its publication behind the
      // held claim.
      const thirdResponse = await post(2);
      expect(thirdResponse.status, await thirdResponse.clone().text()).toBe(202);
      const younger = attemptActionOwners
        .listQueuedSchedulerAdmissionEntries(coreDb)
        .find((candidate) => candidate.threadId === threadIds[2])!;
      expect(younger).toMatchObject({ status: 'queued', workspaceId, threadId: threadIds[2] });
      const youngerScope = { workspaceId, threadId: younger.threadId, turnId: younger.turnId };
      const disjointResponse = await post(3);
      expect(disjointResponse.status, await disjointResponse.clone().text()).toBe(202);
      const disjoint = attemptActionOwners
        .listQueuedSchedulerAdmissionEntries(coreDb)
        .find((candidate) => candidate.threadId === disjointThreadId)!;
      expect(disjoint).toMatchObject({ status: 'queued', workspaceId: other.id });
      // The first Task's exact release commits before dispatch handles the held refusal.
      firstWork.completion.resolve();
      await firstWork.execution;
      await firstCloseout;
      await vi.waitFor(
        () =>
          expect(
            attempts.requireSchedulerExecutionAttempt(coreDb, firstAttempt.attemptId)
          ).toMatchObject({ phase: 'closed', fenceRef: expect.any(String) }),
        { timeout: 30_000 }
      );
      expect(workspaceHeld()).toBe(false);
      const effectsBefore = native.effects.length;
      deliver();
      deliver = undefined;
      const { execution } = await vi.waitFor(() => {
        const index = dispatches.mock.calls.findIndex(
          ([input]) => input.callerQueueEntryId === entry.queueEntryId
        );
        const result = dispatches.mock.results[index];
        if (result?.type !== 'return') throw new Error('Original Task dispatch has not entered.');
        return { execution: result.value };
      });
      // The deciding Core refusal named the held placement. Dispatch defers it although a later
      // read of the placement is false. The second Task keeps its original durable admission.
      // The later Task in another Workspace shares no scope with it and dispatches in this pass.
      const pass = await execution;
      expect(pass.startedTurns.map((started) => started.dispatch.entry.queueEntryId)).toEqual([
        disjoint.queueEntryId,
      ]);
      const disjointAttempt = pass.startedTurns[0]!.dispatch.attempt;
      expect(disjointAttempt).toMatchObject({ workspaceId: other.id, turnId: disjoint.turnId });
      expect((await secondResponse).status).toBe(202);
      expect(attempts.listSchedulerExecutionAttemptsForTurn(coreDb, secondScope)).toEqual([]);
      expect(
        attemptActionOwners.requireSchedulerAdmissionEntry(coreDb, entry.queueEntryId)
      ).toEqual(entry);
      // Only the disjoint dispatch has effects: its own lease, and the first Task's idle Sandbox
      // eviction that it needs. No effect names another lease.
      expect(
        native.effects
          .slice(effectsBefore)
          .map((effect) => (effect.input as { readonly leaseId?: string }).leaseId)
          .filter(
            (leaseId) =>
              leaseId !== undefined &&
              leaseId !== disjointAttempt.attemptId &&
              leaseId !== firstAttempt.attemptId
          )
      ).toEqual([]);
      // The deferred Task keeps its FIFO priority for the released Workspace. The younger Task
      // stays queued with no attempt until the deferred Task gets the first claim.
      expect(attempts.listSchedulerExecutionAttemptsForTurn(coreDb, youngerScope)).toEqual([]);
      expect(
        attemptActionOwners.requireSchedulerAdmissionEntry(coreDb, younger.queueEntryId)
      ).toEqual(younger);
      // The disjoint Task completes and releases before the next pass needs the Sandbox.
      const disjointWork = native.executionFor(disjoint.turnId);
      disjointWork.completion.resolve();
      await disjointWork.execution;
      await vi.waitFor(
        () =>
          expect(
            attempts.requireSchedulerExecutionAttempt(coreDb, disjointAttempt.attemptId)
          ).toMatchObject({ phase: 'closed', fenceRef: expect.any(String) }),
        { timeout: 30_000 }
      );
      const launchId = testEntityId('launch', 'as_reply_second');
      admitted = await native.admitTurn(entry, {
        attemptId: testEntityId('attempt', 'attempt_reply_second'),
        launchId,
        candidateLaunchId: launchId,
      });
      expect(admitted.attempt).toMatchObject({ turnId: entry.turnId, phase: 'open' });
      expect(attempts.listSchedulerExecutionAttemptsForTurn(coreDb, youngerScope)).toEqual([]);
      expect(
        attemptActionOwners.requireSchedulerAdmissionEntry(coreDb, younger.queueEntryId)
      ).toEqual(younger);
    } finally {
      deliver?.();
      claims.mockRestore();
      await admitted?.cleanup();
      for (const threadId of threadIds)
        for (const turn of store.listThreadTurns(workspaceId, threadId))
          native.executionFor(turn.id).completion.resolve();
      for (const turn of store.listThreadTurns(other.id, disjointThreadId))
        native.executionFor(turn.id).completion.resolve();
      await secondResponse?.catch(() => undefined);
      await Promise.allSettled([...getSchedulerPreparationClaims(coreDb).values()]);
      for (const entry of attemptActionOwners
        .listQueuedSchedulerAdmissionEntries(coreDb)
        .filter((entry) => threadIds.includes(entry.threadId))) {
        await app.request(
          ...operationRequest('scheduler.cancel', {
            workspaceId,
            queueEntryId: entry.queueEntryId,
          })
        );
      }
      await Promise.allSettled(
        admissions.mock.results
          .filter((result) => result.type === 'return')
          .map((result) => result.value.closeout)
      );
      await Promise.allSettled(
        vi
          .mocked(executor.startTurn)
          .mock.results.filter((result) => result.type === 'return')
          .map((result) => result.value)
      );
      admissions.mockRestore();
      dispatches.mockRestore();
      await native.restore();
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  }, 120_000);

  it('dispatches a younger fresh-storage Task while a deferred Task waits only on its held selected storage', async () => {
    type FactoryManifest = ReturnType<typeof createTestAgentSetup>['manifest'];
    const coreDb = await createFactoryCoreDb();
    const dataRoot = coreDb.dataRoot;
    const ownerUserId = ensureLocalUser(coreDb);
    const workspaceId = testEntityId('ws', 'workspace_storage_only_hold');
    const threadIds = ['codex', 'opencode', 'held', 'fresh'].map((label) =>
      testEntityId('th', `thread_storage_only_${label}`)
    );
    const store = new FsStore({ dataRoot });
    const fixture = createDemoWorkspaceForUser(ownerUserId);
    await store.importWorkspaceSnapshot({
      workspace: {
        ...fixture.workspace,
        id: workspaceId,
        counts: { threadCount: 1, artifactCount: 0, knowledgeEntryCount: 0 },
      },
      threads: [
        { ...fixture.thread, id: threadIds[0]!, owner: { kind: 'workspace', workspaceId } },
      ],
      turns: [],
      knowledge: [],
      artifacts: [],
      itemRevisions: [],
      turnEvents: [],
      ...notebookImportFixture({ workspaceId, knowledge: [], userId: ownerUserId }),
    });
    for (const threadId of threadIds.slice(1))
      await store.createThread(workspaceId, 'Storage-only hold', threadId);
    recordWorkspaceOwnerMembership({ coreDb, ownerUserId, workspaceId });
    const [codex, opencode] = ['codex', 'opencode'].map(
      (adapter) =>
        createTestAgentSetup({
          adapter,
          agentId: `agent-${adapter}`,
          imageRef: `sha256:${'f'.repeat(64)}`,
          requiredCapabilities: ['trusted-worker-inference-relay'],
        }).manifest
    ) as [FactoryManifest, FactoryManifest];
    for (const manifest of [codex, opencode]) await admitFactoryNativeEnvironment(coreDb, manifest);
    const configuration = createInMemoryRuntimeConfigSnapshot({
      ...loadRuntimeConfig(dataRoot),
      agentManifests: [codex, opencode],
      gatewayConfig: createTestGatewayConfig(),
      providerRegistry: new ProviderRegistry([
        {
          id: 'agent-openrouter',
          displayName: 'Storage-only hold fixture',
          kind: 'local',
          models: ['openai/gpt-5.2'],
        },
      ]),
    });
    const native = await createNativeTaskAdmissionFixture(coreDb, store, {
      readRuntimeConfig: () => configuration,
    });
    const queue = async (
      label: string,
      threadId: string,
      manifest: FactoryManifest,
      storage?: { readonly storageRef: string; readonly revision: number }
    ) => {
      const entry = await createTestQueueEntry(coreDb, {
        backendId: 'nanohost',
        queueEntryId: `queue:${testEntityId('attempt', `lease_storage_only_${label}`)}`,
        requestId: testEntityId('tu', `request_storage_only_${label}`).slice(3),
        requestedAgentId: manifest.id,
        workspaceId,
        threadId,
        turnId: testEntityId('tu', `turn_storage_only_${label}`),
        text: `Run ${label}`,
        workerStorageChoice: storage
          ? {
              expectedRevision: storage.revision,
              goalId: null,
              kind: 'selected',
              purpose: 'work',
              storageRef: storage.storageRef,
              taskId: null,
            }
          : undefined,
        triggerActor: { kind: 'user', id: ownerUserId },
      });
      await publishFactoryAdmission(store, entry);
      return entry;
    };
    const admit = (entry: Awaited<ReturnType<typeof queue>>, label: string) =>
      native.admitTurn(entry, {
        attemptId: testEntityId('attempt', `lease_storage_only_${label}`),
        launchId: testEntityId('launch', `as_storage_only_${label}`),
        candidateLaunchId: testEntityId('launch', `as_storage_only_${label}`),
      });
    const retainedStorage = async () =>
      (await readFactoryStorageBinding(
        coreDb,
        originalLaunch(coreDb, {
          workspaceId,
          threadId: threadIds[0]!,
          turnId: testEntityId('tu', 'turn_storage_only_codex'),
        }).retainedStorage.storageRef
      ))!;
    const claim = nativeAttemptOwners.createSchedulerExecutionAttempt;
    const claimed: { readonly turnId: string; readonly refusal?: string }[] = [];
    const claims = vi
      .spyOn(nativeAttemptOwners, 'createSchedulerExecutionAttempt')
      .mockImplementation(async (...args) => {
        try {
          const attempt = await claim(...args);
          claimed.push({ turnId: args[1].entry.turnId });
          return attempt;
        } catch (error) {
          claimed.push({
            turnId: args[1].entry.turnId,
            refusal:
              error instanceof nativeAttemptOwners.ExecutionAttemptRefusal ? error.reason : 'other',
          });
          throw error;
        }
      });
    let younger: Awaited<ReturnType<typeof admit>> | undefined;
    try {
      // Complete the real retained-storage handoff, then give a separate execution a Volume-only hold.
      for (const [label, threadId, manifest] of [
        ['codex', threadIds[0]!, codex],
        ['opencode', threadIds[1]!, opencode],
      ] as const) {
        const admitted = await admit(
          await queue(
            label,
            threadId,
            manifest,
            label === 'codex' ? undefined : await retainedStorage()
          ),
          label
        );
        try {
          expect((await admitted.complete()).startedTurns).toHaveLength(1);
        } finally {
          await admitted.cleanup();
        }
      }
      const storage = await retainedStorage();
      const target = await readAdmittedNanoHostNamed(coreDb, 'nanohost.runtime-target', {
        targetId: storage.runtimeTargetId,
      });
      if (!target?.ready) throw new Error('Volume hold fixture requires its ready Native target.');
      const holder = await queue(
        'volume-holder',
        (await store.createThread(workspaceId, 'Volume holder')).id,
        opencode,
        storage
      );
      const holderAttemptId = testEntityId('attempt', 'lease_storage_only_holder');
      const now = () => new Date().toISOString();
      recordTestExecutionAttempt(coreDb, {
        entry: holder,
        attemptId: holderAttemptId,
        launchId: testEntityId('launch', 'as_storage_only_holder'),
        inputRef: 'volume-holder-package',
        bindingRef: 'volume-holder-binding',
        now,
      });
      retainPreparedTestNanoHostSubmission(coreDb, {
        admission: holder,
        attemptId: holderAttemptId,
        targetId: target.targetId,
        generation: String(target.connectionGeneration),
        observedAt: now(),
        exclusionRefs: [storage.storageRef],
      });
      expect(journalOwners.kernelSchedulerScopeIsHeld(coreDb, [storage.storageRef])).toBe(true);
      expect(journalOwners.kernelSchedulerScopeIsHeld(coreDb, [`workspace:${workspaceId}`])).toBe(
        false
      );
      const held = await queue('held', threadIds[2]!, codex, storage);
      const fresh = await queue('fresh', threadIds[3]!, codex);
      claimed.length = 0;
      // One pass: the older Task is refused on its held storage only. The younger Task shares the
      // Workspace but no held scope, so it dispatches in the same pass.
      younger = await admit(fresh, 'fresh');
      expect(claimed).toEqual([
        { turnId: held.turnId, refusal: 'placement-held' },
        { turnId: fresh.turnId },
      ]);
      expect(younger.attempt).toMatchObject({ turnId: fresh.turnId, phase: 'open' });
      expect(
        attempts.listSchedulerExecutionAttemptsForTurn(coreDb, {
          workspaceId,
          threadId: held.threadId,
          turnId: held.turnId,
        })
      ).toEqual([]);
      expect(attemptActionOwners.requireSchedulerAdmissionEntry(coreDb, held.queueEntryId)).toEqual(
        held
      );
      expect(journalOwners.kernelSchedulerScopeIsHeld(coreDb, [storage.storageRef])).toBe(true);
    } finally {
      claims.mockRestore();
      await younger?.cleanup();
      await native.restore();
      coreDb.sqlite.close();
    }
  }, 120_000);

  it('gives a deferred Task the next claim when its holder releases after a younger Task passes selection', async () => {
    const coreDb = await createFactoryCoreDb();
    const dataRoot = coreDb.dataRoot;
    const ownerUserId = ensureLocalUser(coreDb);
    const workspaceId = testEntityId('ws', 'workspace_claim_order');
    const threadIds = ['holder', 'deferred', 'younger'].map((label) =>
      testEntityId('th', `thread_claim_order_${label}`)
    );
    const store = new FsStore({ dataRoot });
    const fixture = createDemoWorkspaceForUser(ownerUserId);
    await store.importWorkspaceSnapshot({
      workspace: {
        ...fixture.workspace,
        id: workspaceId,
        counts: { threadCount: 1, artifactCount: 0, knowledgeEntryCount: 0 },
      },
      threads: [
        { ...fixture.thread, id: threadIds[0]!, owner: { kind: 'workspace', workspaceId } },
      ],
      turns: [],
      knowledge: [],
      artifacts: [],
      itemRevisions: [],
      turnEvents: [],
      ...notebookImportFixture({ workspaceId, knowledge: [], userId: ownerUserId }),
    });
    for (const threadId of threadIds.slice(1))
      await store.createThread(workspaceId, 'Claim order', threadId);
    recordWorkspaceOwnerMembership({ coreDb, ownerUserId, workspaceId });
    const codex = createTestAgentSetup({
      adapter: 'codex',
      agentId: 'agent-codex',
      imageRef: `sha256:${'f'.repeat(64)}`,
      requiredCapabilities: ['trusted-worker-inference-relay'],
    }).manifest;
    await admitFactoryNativeEnvironment(coreDb, codex);
    const configuration = createInMemoryRuntimeConfigSnapshot({
      ...loadRuntimeConfig(dataRoot),
      agentManifests: [codex],
      gatewayConfig: createTestGatewayConfig(),
      providerRegistry: new ProviderRegistry([
        {
          id: 'agent-openrouter',
          displayName: 'Claim order fixture',
          kind: 'local',
          models: ['openai/gpt-5.2'],
        },
      ]),
    });
    const native = await createNativeTaskAdmissionFixture(coreDb, store, {
      readRuntimeConfig: () => configuration,
    });
    const queue = async (label: string, threadId: string) => {
      const entry = await createTestQueueEntry(coreDb, {
        backendId: 'nanohost',
        queueEntryId: `queue:${testEntityId('attempt', `lease_claim_order_${label}`)}`,
        requestId: testEntityId('tu', `request_claim_order_${label}`).slice(3),
        requestedAgentId: codex.id,
        workspaceId,
        threadId,
        turnId: testEntityId('tu', `turn_claim_order_${label}`),
        text: `Run ${label}`,
        triggerActor: { kind: 'user', id: ownerUserId },
      });
      await publishFactoryAdmission(store, entry);
      return entry;
    };
    const admit = (entry: Awaited<ReturnType<typeof queue>>, label: string) =>
      native.admitTurn(entry, {
        attemptId: testEntityId('attempt', `lease_claim_order_${label}`),
        launchId: testEntityId('launch', `as_claim_order_${label}`),
        candidateLaunchId: testEntityId('launch', `as_claim_order_${label}`),
      });
    const workspaceHeld = () =>
      journalOwners.kernelSchedulerScopeIsHeld(coreDb, [`workspace:${workspaceId}`]);
    const claim = nativeAttemptOwners.createSchedulerExecutionAttempt;
    const claimed: { readonly turnId: string; readonly refusal?: string }[] = [];
    let beforeClaim: ((turnId: string) => Promise<void>) | undefined;
    const claims = vi
      .spyOn(nativeAttemptOwners, 'createSchedulerExecutionAttempt')
      .mockImplementation(async (...args) => {
        await beforeClaim?.(args[1].entry.turnId);
        try {
          const attempt = await claim(...args);
          claimed.push({ turnId: args[1].entry.turnId });
          return attempt;
        } catch (error) {
          claimed.push({
            turnId: args[1].entry.turnId,
            refusal:
              error instanceof nativeAttemptOwners.ExecutionAttemptRefusal ? error.reason : 'other',
          });
          throw error;
        }
      });
    let holder: Awaited<ReturnType<typeof admit>> | undefined;
    let winner: Awaited<ReturnType<typeof admit>> | undefined;
    try {
      holder = await admit(await queue('holder', threadIds[0]!), 'holder');
      expect(workspaceHeld()).toBe(true);
      const deferred = await queue('deferred', threadIds[1]!);
      const younger = await queue('younger', threadIds[2]!);
      // The pass refuses the older Task on the held Workspace and selects the younger Task. The
      // holder's exact release commits after that selection and before the younger claim reaches
      // Core.
      let released = false;
      beforeClaim = async (turnId) => {
        if (turnId !== younger.turnId) return;
        beforeClaim = undefined;
        expect(workspaceHeld()).toBe(true);
        await holder!.complete();
        await vi.waitFor(() => expect(workspaceHeld()).toBe(false), { timeout: 30_000 });
        released = true;
      };
      claimed.length = 0;
      await expect(admit(younger, 'younger')).rejects.toThrow(
        'Native admission returned without its Turn.'
      );
      expect(released).toBe(true);
      // The younger claim is refused in its own Core transaction: the older deferred Task is
      // eligible now and keeps its FIFO priority. Both Tasks keep their original admissions.
      expect(claimed).toEqual([
        { turnId: deferred.turnId, refusal: 'placement-held' },
        { turnId: younger.turnId, refusal: 'placement-held' },
      ]);
      for (const entry of [deferred, younger]) {
        expect(
          attempts.listSchedulerExecutionAttemptsForTurn(coreDb, {
            workspaceId,
            threadId: entry.threadId,
            turnId: entry.turnId,
          })
        ).toEqual([]);
        expect(
          attemptActionOwners.requireSchedulerAdmissionEntry(coreDb, entry.queueEntryId)
        ).toEqual(entry);
      }
      // The next pass gives the older Task the first claim. The younger Task stays queued.
      claimed.length = 0;
      winner = await admit(deferred, 'deferred');
      expect(claimed).toEqual([{ turnId: deferred.turnId }]);
      expect(winner.attempt).toMatchObject({ turnId: deferred.turnId, phase: 'open' });
      expect(
        attempts.listSchedulerExecutionAttemptsForTurn(coreDb, {
          workspaceId,
          threadId: younger.threadId,
          turnId: younger.turnId,
        })
      ).toEqual([]);
      expect(
        attemptActionOwners.requireSchedulerAdmissionEntry(coreDb, younger.queueEntryId)
      ).toEqual(younger);
    } finally {
      claims.mockRestore();
      await winner?.cleanup();
      await holder?.cleanup();
      await native.restore();
      coreDb.sqlite.close();
    }
  }, 120_000);

  // One completed proof per group. Later cases copy that data root and run only their own fault.
  beforeAll(async () => {
    ordinaryProofTemplate = await buildOrdinaryProofTemplate();
  }, 180_000);

  // R0: Fault Tolerance, Release By Proof and Original Cleanup Readback. A qualified
  // replacement proves physical absence; only the current Host can attest writer availability.
  it.each([
    { name: 'R0-P1: same Thread resumes after both owners restart' },
    { name: 'R0-P1: missing native resume evidence fails explicitly', resume: 'missing' },
    { name: 'R0-P1: mismatched native resume evidence fails explicitly', resume: 'different' },
    { name: 'R0-P3: Host-only restart retires the resident despite live Core entries', live: true },
    {
      name: 'R0-P4: C covers A after B died before readiness ACK (R0-P7: C detaches)',
      secondHost: 'unready',
    },
    {
      name: 'R0-P4: C covers A after B became ready (R0-P7: B detached before Core read)',
      secondHost: 'ready',
    },
    { name: 'R0-P6: an insufficient closure watermark keeps the claim', guard: 'watermark' },
    { name: 'R0-P6: stale connection readiness keeps the claim', guard: 'stale' },
    { name: 'R0-P6: a different receipt store cannot release the claim', guard: 'store' },
    { name: 'R0-P7: an attached writer cannot be reused', writer: 'attached' },
    { name: 'R0-P7: a quarantined writer cannot be reused', writer: 'quarantined' },
    { name: 'R0-P7: an unknown writer cannot be reused', writer: 'unknown' },
    { name: 'R0-P7: a different generation cannot be reused', writer: 'conflicted' },
    {
      name: 'R0-P12: duplicate readiness and Core restart do not release the current Sandbox',
      replay: true,
    },
    { name: 'R0-P14: a pre-witness resident remains visibly held', guard: 'legacy' },
  ] satisfies Array<{
    name: string;
    live?: boolean;
    secondHost?: 'unready' | 'ready';
    guard?: 'watermark' | 'stale' | 'store' | 'legacy';
    writer?: 'attached' | 'quarantined' | 'unknown' | 'conflicted';
    resume?: 'missing' | 'different';
    replay?: boolean;
  }>)(
    '$name',
    async ({ live, secondHost, guard, writer, resume, replay }) => {
      const proof = requireOrdinaryProof();
      let coreDb = live ? await createFactoryCoreDb() : openClonedFactoryCoreDb(proof.root);
      const { dataRoot } = coreDb;
      let store = live ? await createDemoStore({ dataRoot }) : new FsStore({ dataRoot });
      const ownerUserId = ensureLocalUser(coreDb);
      const { workspaceId, threadId } = proof.first.entry;
      recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId });
      const manifest = createTestAgentSetup({
        adapter: 'codex',
        agentId: 'agent_proof_0',
        imageRef: `sha256:${'a'.repeat(64)}`,
        requiredCapabilities: ['trusted-worker-inference-relay'],
      }).manifest;
      if (live) {
        await store.createThread(workspaceId, 'Native continuity', threadId);
        await admitFactoryNativeEnvironment(coreDb, manifest);
      }
      const readRuntimeConfig = () =>
        createInMemoryRuntimeConfigSnapshot({
          ...loadRuntimeConfig(dataRoot),
          agentManifests: [manifest],
          gatewayConfig: createTestGatewayConfig(),
          providerRegistry: new ProviderRegistry([
            {
              id: 'agent-openrouter',
              displayName: 'Proof fixture',
              kind: 'local',
              models: ['openai/gpt-5.2'],
            },
          ]),
        });
      const queue = async (label: string) => {
        const attemptId = testEntityId('attempt', `r0_${label}`);
        const launchId = testEntityId('launch', `r0_${label}`);
        const entry = await createTestQueueEntry(coreDb, {
          backendId: 'nanohost',
          queueEntryId: `queue:${attemptId}`,
          requestId: testEntityId('tu', `r0_request_${label}`).slice(3),
          requestedAgentId: manifest.id,
          workspaceId,
          threadId,
          turnId: testEntityId('tu', `r0_turn_${label}`),
          text: `Continue the native conversation: ${label}`,
          triggerActor: { kind: 'user', id: ownerUserId },
        });
        await publishFactoryAdmission(store, entry);
        return { entry, attemptId, launchId, candidateLaunchId: launchId };
      };
      const former = await recordTestNativeRuntimeTarget(coreDb);
      const epochB = 'hepoch_019af584-fffe-7abc-8123-456789abcdef';
      const epochC = 'hepoch_019af584-ffff-7abc-8123-456789abcdef';
      const close = (target: typeof former) =>
        transitionTestNativeRuntimeTargetFields('close', coreDb, {
          targetId: target.targetId,
          closedGeneration: target.connectionGeneration,
          authoritativeGeneration: null,
          observedAt: new Date().toISOString(),
        });
      const allocate = (target: typeof former) =>
        transitionTestNativeRuntimeTargetFields('allocate', coreDb, {
          targetId: target.targetId,
          identityId: target.identityId,
          deploymentId: target.deploymentId,
          observedAt: new Date().toISOString(),
        });
      const readiness = (target: typeof former, physicalEpoch: string) => ({
        ...target,
        physicalEpoch,
        predecessorFenced: true,
        ready: true,
        freshEmpty: true,
        receiptStoreId: former.receiptStoreId!,
        observedAt: new Date().toISOString(),
      });
      const readBackend = (attemptId: string) => readAdmittedBackendSession(coreDb, attemptId);
      const readResident = (incarnationId: string) =>
        readTestEvidence(coreDb, (sqlite) =>
          sqlite
            .prepare('SELECT * FROM sandbox_runtime_records WHERE sandbox_runtime_id = ?')
            .get(incarnationId)
        );
      const readHarness = (incarnationId: string) =>
        readTestEvidence(coreDb, (sqlite) =>
          sqlite
            .prepare('SELECT * FROM harness_instance_records WHERE sandbox_runtime_id = ?')
            .all(incarnationId)
        );
      let writerReleasedBy: string | null = null;
      let inspectWriter: NonNullable<
        Parameters<typeof createNativeTaskAdmissionFixture>[2]
      >['inspectStorage'];
      const openNative = (outside?: FactoryOutside) =>
        createNativeTaskAdmissionFixture(
          coreDb,
          store,
          {
            readRuntimeConfig,
            resumeEvidence: resume,
            inspectStorage: (request) => {
              if (!inspectWriter)
                throw new Error('Writer inspected before the original attachment exists.');
              return inspectWriter(request);
            },
          },
          outside
        );
      let native = await openNative(live ? undefined : seedFactoryOutside(proof.effects));
      let joined: Awaited<ReturnType<typeof native.admitTurn>> | undefined;
      let reopened: ReturnType<typeof openCoreDb> | undefined;
      let reopenedNative: Awaited<ReturnType<typeof createNativeTaskAdmissionFixture>> | undefined;
      try {
        let first: Pick<typeof proof.first, 'entry' | 'attemptId' | 'launchId'> = proof.first;
        if (live) {
          first = await queue('one');
          const turn = await native.admitTurn(first.entry, {
            ...first,
            candidateLaunchId: first.launchId,
          });
          try {
            await turn.complete();
          } finally {
            await turn.cleanup();
          }
        }
        expect(store.getTurnById(first.entry.turnId).status).toBe('completed');
        const history = store.getTurnEvents(first.entry.turnId);
        const prior = threadProof(coreDb, first.entry)!;
        expect(prior.launchId).toBe(first.launchId);
        const original = (await readBackend(first.attemptId))!;
        const incarnation = nanoHostIncarnationIdFromBackendSessionId(original.backendSessionId);
        const readStorage = async () =>
          await readFactoryStorageBinding(coreDb, prior.retainedStorage.storageRef);
        const storage = (await readStorage())!;
        expect(original.originPhysicalEpoch).toBe(former.physicalEpoch);
        expect(await readResident(incarnation)).toBeDefined();
        expect(readHarness(incarnation)).not.toEqual([]);
        expect(storage.currentSandboxBindingRef).not.toBeNull();
        const legacyBackend = guard === 'legacy' ? native.executor.executionBackend! : undefined;
        const legacyPlan =
          legacyBackend &&
          (await (async () => {
            const workspaceDb = openWorkspaceDb(dataRoot, workspaceId);
            try {
              return await legacyBackend.planSession(
                requireAgentEnvironmentPackageSnapshot(
                  workspaceDb,
                  workspaceId,
                  original.packageSnapshotId
                ).snapshot
              );
            } finally {
              workspaceDb.sqlite.close();
            }
          })());
        if (guard === 'legacy') {
          // Model retained pre-witness rows, not a data migration by the runtime under test.
          await mutateAdmittedTestNanoHost(coreDb, (sqlite) => {
            sqlite
              .prepare(`UPDATE sandbox_runtime_records SET origin_physical_epoch = 'pre-witness',
            lifecycle_state = 'lost', health_state = 'unknown', drain_state = 'draining',
            cleanup_state = 'unknown' WHERE sandbox_runtime_id = ?`)
              .run(incarnation);
            // A pre-witness session cannot have an original placement that names a physical Epoch.
            sqlite
              .prepare(
                `UPDATE worker_backend_sessions
                 SET origin_physical_epoch = 'pre-witness', original_placement_json = NULL
                 WHERE attempt_id = ?`
              )
              .run(first.attemptId);
          });
        }
        const resident = await readResident(incarnation);
        const harness = readHarness(incarnation);
        inspectWriter = async ({ input, requestId }) => {
          const observing = await readAdmittedNanoHostNamed(coreDb, 'nanohost.runtime-target', {
            targetId: former.targetId,
          });
          expect(observing).toMatchObject({ ready: true, physicalEpoch: epochC });
          // NanoHost reports quarantine as unknown with metadata. An unreadable association
          // returns unknown without metadata; a generation mismatch can show a later writer.
          const state =
            writer === 'quarantined'
              ? 'unknown'
              : (writer ?? (writerReleasedBy ? 'available' : 'attached'));
          const attachment =
            writer === 'conflicted'
              ? { generation: storage.attachmentGeneration + 1, sandboxId: 'nh-later-writer' }
              : writer === 'attached' || !writerReleasedBy
                ? {
                    generation: storage.attachmentGeneration,
                    sandboxId: nanoHostSandboxId(incarnation),
                  }
                : null;
          return {
            requestId,
            storageRef: input.storageRef,
            state,
            attachment,
            capacity: { availableBytes: 100, totalBytes: 200 },
            scopeDigest: writer === 'unknown' ? null : storage.scopeDigest,
            layoutDigest: writer === 'unknown' ? null : storage.layoutDigest,
            targets:
              writer === 'unknown'
                ? []
                : storage.targets.map(({ initialized, target, volumeRef }) => ({
                    initialized,
                    target,
                    volumeRef,
                  })),
          };
        };
        const { outside } = native;
        const effectsBefore = outside.effects.length;
        const commands: Array<{
          operation: string;
          harness: string;
          attempt: unknown;
          session: unknown;
          resume: unknown;
        }> = [];
        const observeCommands = () => {
          const accept = native.runtime.acceptNanoHostHarnessCommand;
          const commandsObserver = vi
            .spyOn(native.runtime, 'acceptNanoHostHarnessCommand')
            .mockImplementation(async (request) => {
              const wire = await accept(request);
              commands.push({
                operation: wire.operation,
                harness: wire.harnessInstanceId,
                attempt: wire.body.leaseId,
                session: wire.body.launchId,
                resume: wire.body.resume,
              });
              return wire;
            });
          onTestFinished(() => {
            commandsObserver.mockRestore();
          });
        };
        observeCommands();
        // This is Host process loss, not Core adoption of the outside peer's old bindings.
        outside.bindings.clear();
        outside.integrationBindingRef = undefined;
        // The successor's allocation can fence Vault holders without an admitted Host close.
        // In that cut, the origin's Native closure watermark must not advance.
        if (guard !== 'watermark') await close(former);
        let successor = await allocate(former);
        if (secondHost === 'ready') {
          const b = await transitionTestNativeRuntimeTargetFields(
            'ready',
            coreDb,
            readiness(successor, epochB)
          );
          writerReleasedBy = epochB; // B dies after detaching, before Core reads the writer.
          await close(b);
          successor = await allocate(former);
        } else if (secondHost === 'unready') {
          // B's connection ends before any readiness ACK, so B never detaches the writer.
          await close(successor);
          successor = await allocate(former);
        }
        const ready = readiness(successor, epochC);
        if (guard === 'stale') {
          await expect(
            transitionTestNativeRuntimeTargetFields('ready', coreDb, {
              ...ready,
              connectionGeneration: former.connectionGeneration,
            })
          ).rejects.toThrow();
        } else if (guard === 'store') {
          await transitionTestNativeRuntimeTargetFields('ready', coreDb, {
            ...ready,
            receiptStoreId: 'd'.repeat(64),
          }).catch((error: unknown) => {
            // Refusal at readiness or at replacement both preserve A.
            expect(error).toMatchObject({
              message: 'NanoHost fixture transition: recovery-required',
            });
          });
        } else if (guard !== 'foreign') {
          await transitionTestNativeRuntimeTargetFields('ready', coreDb, ready);
          writerReleasedBy ??= epochC;
        }
        if (guard === 'watermark') {
          const originHistory = readTestEvidence(coreDb, (sqlite) =>
            readNanoHostPhysicalEpochHistory(sqlite, {
              deploymentId: former.deploymentId,
              runtimeTargetId: former.targetId,
              physicalEpoch: former.physicalEpoch!,
            })
          );
          expect(originHistory).not.toBeNull();
          expect(originHistory!.closedUpToGeneration).toBeLessThan(former.connectionGeneration);
          expect(originHistory!.fenceProofRef).toBeNull();
        }
        let reconnectedReady: ReturnType<typeof readiness> | undefined;
        if (replay) {
          // Cut after Host readiness and detachment, before Core asks to use the old Volume.
          await native.restore();
          await shutdownControlStoreWorkerClient();
          coreDb.sqlite.close();
          coreDb = openCoreDb(dataRoot);
          store = new FsStore({ dataRoot });
          native = await openNative(outside);
          observeCommands();
          const reconnected = await allocate(former);
          reconnectedReady = readiness(reconnected, epochC);
          await transitionTestNativeRuntimeTargetFields('ready', coreDb, reconnectedReady);
        }
        const queued = await queue('two');
        const admission = native.admitTurn(queued.entry, queued);
        const [result] = await Promise.allSettled([admission]);
        if (result!.status === 'fulfilled') joined = result!.value;
        const effects = outside.effects.slice(effectsBefore);
        const noHistoricalDelete = () =>
          expect(
            effects.some(
              ({ kind, input, ...request }) =>
                kind === 'sandbox.delete' &&
                ('stopObservation' in request || input.incarnationId === incarnation)
            )
          ).toBe(false);
        if (guard) {
          expect(result!.status).toBe('rejected');
          expect(store.getTurnById(queued.entry.turnId).status).toBe('pending');
          expect(
            attempts.isSchedulerExecutionBusyRefusal(
              attempts.requireSchedulerExecutionAttempt(coreDb, queued.attemptId)
            ),
            'the original capacity remains visibly occupied'
          ).toBe(true);
          expect(effects.filter(({ kind }) => kind === 'sandbox.create')).toEqual([]);
          if (guard === 'watermark' || guard === 'store') {
            expect(readResident(incarnation)).toMatchObject({
              ...(resident as Record<string, unknown>),
              lifecycle_state: 'lost',
              health_state: 'unknown',
              drain_state: 'draining',
              cleanup_state: 'unknown',
              membership_revision:
                (resident as { membership_revision: number }).membership_revision + 1,
              updated_at: expect.any(String),
            });
          } else {
            expect(readResident(incarnation)).toEqual(resident);
          }
          expect(readHarness(incarnation)).toEqual(harness);
          expect(await readStorage()).toEqual(storage);
          expect(
            effects.some(
              ({ kind, input }) =>
                kind === 'storage.inspect' && input.storageRef === storage.storageRef
            )
          ).toBe(false);
          expect(outside.effects).toHaveLength(effectsBefore);
          noHistoricalDelete();
          if (legacyBackend && legacyPlan) {
            await expect(
              legacyBackend.cleanupSession(legacyPlan),
              'legacy hold must give a governed exit'
            ).rejects.toThrow(/cold backup.*release maintainer/);
            expect(outside.effects).toHaveLength(effectsBefore);
          }
          return;
        }
        if (!writer && !resume)
          expect(result!.status, 'Turn 2 must start after the qualified replacement').toBe(
            'fulfilled'
          );
        const writerRead = effects.find(
          ({ kind, input }) =>
            kind === 'storage.inspect' &&
            input.storageRef === storage.storageRef &&
            input.attachmentGeneration === storage.attachmentGeneration
        );
        expect(
          writerRead,
          'must re-read the original writer through storage.inspect'
        ).toBeDefined();
        const creates = effects.filter(({ kind }) => kind === 'sandbox.create');
        noHistoricalDelete();
        expect(effects.some(({ kind }) => kind === 'storage.purge')).toBe(false);
        if (writer) {
          expect(
            creates.some(
              ({ input }) =>
                isRecord(input.storage) && input.storage.storageRef === storage.storageRef
            )
          ).toBe(false);
          const retained = await readStorage();
          expect(retained).toMatchObject({
            storageRef: storage.storageRef,
            targets: storage.targets,
          });
          const incomingBinding = (await readBackend(queued.attemptId))?.sandboxBindingRef;
          if (incomingBinding) expect(retained!.currentSandboxBindingRef).not.toBe(incomingBinding);
          return;
        }
        expect(creates).toHaveLength(1);
        expect(effects.indexOf(writerRead!)).toBeLessThan(effects.indexOf(creates[0]!));
        expect(creates[0]!.input.incarnationId).not.toBe(incarnation);
        expect(creates[0]!.input.storage).toMatchObject({
          storageRef: storage.storageRef,
          attachmentGeneration: storage.attachmentGeneration + 1,
        });
        expect(commands).toContainEqual(
          expect.objectContaining({
            operation: 'session.open',
            resume: { locator: prior.launchId, digest: prior.nativeHandleDigest },
          })
        );
        const oldHarnesses = harness.map(
          (row) => (row as { harness_instance_id: string }).harness_instance_id
        );
        expect(
          commands.every(
            ({ attempt, session, harness }) =>
              attempt !== first.attemptId &&
              session !== first.launchId &&
              !oldHarnesses.includes(harness)
          )
        ).toBe(true);
        if (resume) {
          expect(result!.status).toBe('rejected');
          expect(commands.filter(({ operation }) => operation === 'turn.start')).toEqual([]);
          expect(store.getTurnById(queued.entry.turnId)).toMatchObject({
            status: 'failed',
            error: { code: expect.any(String) },
          });
        } else {
          expect(
            (await joined!.complete()).startedTurns.map(({ handle }) => handle.turn.id)
          ).toEqual([queued.entry.turnId]);
          expect(store.getTurnById(queued.entry.turnId).status).toBe('completed');
          expect((await readBackend(queued.attemptId))?.originPhysicalEpoch).toBe(epochC);
          expect(readResident(incarnation)).toMatchObject({ lifecycle_state: 'stopped' });
          expect(readHarness(incarnation)).toMatchObject([
            { drain_state: 'draining', operation_state: 'settled' },
          ]);
          expect(
            readTestEvidence(coreDb, (sqlite) =>
              sqlite
                .prepare('SELECT state FROM participant_launches WHERE sandbox_incarnation = ?')
                .all(incarnation)
            )
          ).toEqual([{ state: 'disposed' }]);
        }
        expect(store.getTurnEvents(first.entry.turnId)).toEqual(history);
        expect(store.getTurnById(first.entry.turnId).status).toBe('completed');
        if (replay) {
          const newIncarnation = String(creates[0]!.input.incarnationId);
          const current = await readResident(newIncarnation);
          const currentHarness = readHarness(newIncarnation);
          const currentStorage = await readStorage();
          expect(current).toBeDefined();
          expect(currentHarness).not.toEqual([]);
          expect(currentStorage?.state).toBe('attached');
          const effectCount = outside.effects.length;
          await joined!.cleanup();
          await native.restore();
          await shutdownControlStoreWorkerClient();
          reopened = openCoreDb(dataRoot);
          reopenedNative = await createNativeTaskAdmissionFixture(
            reopened,
            new FsStore({ dataRoot }),
            { readRuntimeConfig },
            outside
          );
          await transitionTestNativeRuntimeTargetFields(
            'ready',
            reopened,
            reconnectedReady ?? ready
          );
          expect(await readResident(newIncarnation)).toEqual(current);
          expect(
            readTestEvidence(reopened, (sqlite) =>
              sqlite
                .prepare('SELECT * FROM harness_instance_records WHERE sandbox_runtime_id = ?')
                .all(newIncarnation)
            )
          ).toEqual(currentHarness);
          expect(
            await readFactoryStorageBinding(reopened, { storageRef: storage.storageRef }.storageRef)
          ).toEqual(currentStorage);
          expect(outside.effects).toHaveLength(effectCount);
        }
      } finally {
        await joined?.cleanup();
        await reopenedNative?.restore();
        reopened?.sqlite.close();
        await native.restore();
        coreDb.sqlite.close();
      }
    },
    60_000
  );

  // Four durable admissions need the same runner budget as adjacent lifecycle fixtures.
  it('dispatches distinct Thread Sandboxes when OpenCode returns after DeepSeek eviction', async () => {
    const coreDb = await createFactoryCoreDb();
    const ownerUserId = ensureLocalUser(coreDb);
    const workspaceId = DEMO_WORKSPACE_ID;
    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    recordWorkspaceOwnerMembership({ coreDb, ownerUserId, workspaceId });
    const manifests = ['opencode', 'deepseek'].map(
      (adapter) =>
        createTestAgentSetup({
          adapter,
          agentId: `agent_${adapter}`,
          requiredCapabilities: ['trusted-worker-inference-relay'],
        }).manifest
    );
    for (const manifest of manifests) await admitFactoryNativeEnvironment(coreDb, manifest);
    const readRuntimeConfig = () =>
      createInMemoryRuntimeConfigSnapshot({
        ...loadRuntimeConfig(coreDb.dataRoot),
        agentManifests: manifests,
        gatewayConfig: createTestGatewayConfig(),
        providerRegistry: new ProviderRegistry([
          {
            id: 'agent-openrouter',
            displayName: 'Thread eviction',
            kind: 'local',
            models: ['openai/gpt-5.2'],
          },
        ]),
      });
    const native = await createNativeTaskAdmissionFixture(coreDb, store, { readRuntimeConfig });
    const commands: { operation: string; launchId: unknown }[] = [];
    const accept = native.runtime.acceptNanoHostHarnessCommand.bind(native.runtime);
    const received = vi
      .spyOn(native.runtime, 'acceptNanoHostHarnessCommand')
      .mockImplementation(async (command) => {
        const wire = await accept(command);
        commands.push({ operation: wire.operation, launchId: wire.body.launchId });
        return wire;
      });
    try {
      let previousSandbox: unknown;
      let previousSession: string | undefined;
      const sandboxIds: unknown[] = [];
      for (const [index, agent] of [0, 1, 0, 1].entries()) {
        const manifest = manifests[agent]!;
        const thread = await store.createThread(workspaceId, `Replacement ${index}`);
        const attemptId = testEntityId('attempt', `eviction_owner_${index}`);
        const launchId = testEntityId('launch', `eviction_owner_${index}`);
        const entry = await createTestQueueEntry(coreDb, {
          backendId: 'nanohost',
          queueEntryId: `queue:${attemptId}`,
          requestId: testEntityId('tu', `eviction_request_${index}`).slice(3),
          requestedAgentId: manifest.id,
          workspaceId,
          threadId: thread.id,
          turnId: testEntityId('tu', `eviction_turn_${index}`),
          text: 'Complete a reusable Turn',
          triggerActor: { kind: 'user', id: ownerUserId },
        });
        await publishFactoryAdmission(store, entry);
        const before = native.effects.length;
        const beforeCommands = commands.length;
        const admitted = await native.admitTurn(entry, {
          attemptId,
          launchId,
          candidateLaunchId: launchId,
        });
        try {
          const start = [
            { operation: 'session.open', launchId },
            { operation: 'turn.start', launchId },
          ];
          expect(commands.slice(beforeCommands)).toEqual(
            index === 0
              ? start
              : [{ operation: 'session.close', launchId: previousSession }, ...start]
          );
          previousSession = launchId;
          const placement = native.effects.slice(before);
          const physical = placement.filter(({ kind }) =>
            ['bridge.close', 'sandbox.delete', 'sandbox.create'].includes(kind)
          );
          expect(physical.map(({ kind }) => kind)).toEqual(
            index === 0 ? ['sandbox.create'] : ['bridge.close', 'sandbox.delete', 'sandbox.create']
          );
          if (index > 0) {
            expect(physical[0]!.input.sandboxId).toBe(previousSandbox);
            expect(physical[1]!.input.sandboxId).toBe(previousSandbox);
            const retirement = placement.filter(
              ({ kind, input }) =>
                (kind === 'workspace.collect' && input.mode === 'capture') ||
                [
                  'bridge.close',
                  'sandbox.delete',
                  'image.acquire',
                  'image.inspect',
                  'sandbox.create',
                ].includes(kind)
            );
            expect(retirement.map(({ kind }) => kind)).toEqual([
              'workspace.collect',
              'bridge.close',
              'sandbox.delete',
              'image.acquire',
              'image.inspect',
              'sandbox.create',
            ]);
          }
          previousSandbox = physical.at(-1)!.input.sandboxId;
          expect(previousSandbox).toEqual(expect.any(String));
          expect(sandboxIds).not.toContain(previousSandbox);
          sandboxIds.push(previousSandbox);
          const beforeCloseout = native.effects.length;
          const beforeInspection = commands.length;
          await admitted.complete();
          expect(commands.slice(beforeInspection)).toEqual([
            { operation: 'session.inspect', launchId },
          ]);
          expect(store.getTurnById(entry.turnId).status).toBe('completed');
          expect(store.getTurnLineage(store.getTurnById(entry.turnId))?.launchId).toBe(launchId);
          const closed = attempts.requireSchedulerExecutionAttempt(coreDb, attemptId);
          expect(closed).toMatchObject({
            phase: 'closed',
            terminalCause: expect.any(String),
            outcomeRef: `turn:${entry.turnId}:completed`,
            fenceRef: expect.any(String),
          });
          expect(
            native.effects.slice(beforeCloseout).some(({ kind }) => kind === 'sandbox.delete')
          ).toBe(false);
          expect(
            await readTestEvidence(coreDb, (sqlite) =>
              sqlite
                .prepare(
                  `SELECT participant_state, cleanup_state, occupied_turn_id, occupied_attempt_id
             FROM harness_residency WHERE launch_id = ? AND run_occurrence_id = ?`
                )
                .get(launchId, attemptId)
            )
          ).toEqual({
            participant_state: 'claimed',
            cleanup_state: 'clean',
            occupied_turn_id: null,
            occupied_attempt_id: null,
          });
        } finally {
          await admitted.cleanup();
        }
      }
    } finally {
      received.mockRestore();
      await native.restore();
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  }, 60_000);

  it('retires the original writer after a refused warm member close without replay', async () => {
    const coreDb = await createFactoryCoreDb();
    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    const workspaceId = DEMO_WORKSPACE_ID;
    const ownerUserId = ensureLocalUser(coreDb);
    recordWorkspaceOwnerMembership({ coreDb, ownerUserId, workspaceId });
    const thread = await store.createThread(workspaceId, 'Warm close fallback');
    const models = ['openai/gpt-5.2', 'openai/gpt-5.4'];
    let logicalModelId = models[0]!;
    const readRuntimeConfig = () => {
      const privateRoute = { providerProfileId: 'agent-openrouter', providerModel: logicalModelId };
      return createInMemoryRuntimeConfigSnapshot({
        ...loadRuntimeConfig(coreDb.dataRoot),
        agentManifests: [
          createTestAgentSetup({
            logicalModelId,
            privateRoute,
            imageRef: `sha256:${'a'.repeat(64)}`,
            requiredCapabilities: ['trusted-worker-inference-relay'],
          }).manifest,
        ],
        gatewayConfig: createTestGatewayConfig({ logicalModelId, privateRoute }),
        providerRegistry: new ProviderRegistry([
          { id: 'agent-openrouter', displayName: 'Warm close fallback', kind: 'local', models },
        ]),
      });
    };
    await admitFactoryNativeEnvironment(coreDb, readRuntimeConfig().agentManifests[0]!);
    const native = await createNativeTaskAdmissionFixture(coreDb, store, { readRuntimeConfig });
    const commands = vi.spyOn(native.runtime, 'acceptNanoHostHarnessCommand');
    const results = vi.spyOn(native.runtime, 'acceptNanoHostHarnessResult');
    const enteredDelete = Promise.withResolvers<NanoHostSessionEffectRequest>();
    const allowDelete = Promise.withResolvers<void>();
    const stopExchange = native.sessionDispatch.objectExchange!;
    const stopSandbox = stopExchange.stopSandboxObject.bind(stopExchange);
    const holdDelete = vi
      .spyOn(stopExchange, 'stopSandboxObject')
      .mockImplementation(async (request) => {
        const reply = await stopSandbox(request);
        // The peer has deleted the Sandbox, but the original writer has not received proof.
        enteredDelete.resolve({
          kind: 'sandbox.delete',
          requestId: request.deleteRequestId,
          input: {
            incarnationId: request.incarnationId,
            sandboxId: request.sandboxId,
            originPhysicalEpoch: request.originPhysicalEpoch,
          },
        });
        await allowDelete.promise;
        return reply;
      });
    const joins: Array<() => Promise<void>> = [];
    const admit = async (label: string) => {
      const manifest = readRuntimeConfig().agentManifests[0]!;
      await admitFactoryNativeEnvironment(coreDb, manifest);
      const attemptId = testEntityId('attempt', `warm_close_fallback_${label}`);
      const launchId = testEntityId('launch', `warm_close_fallback_${label}`);
      const entry = await createTestQueueEntry(coreDb, {
        backendId: 'nanohost',
        queueEntryId: `queue:${attemptId}`,
        requestId: testEntityId('tu', `warm_close_fallback_request_${label}`).slice(3),
        requestedAgentId: manifest.id,
        workspaceId,
        threadId: thread.id,
        turnId: testEntityId('tu', `warm_close_fallback_turn_${label}`),
        text: `Run ${label} with the selected model.`,
        triggerActor: { kind: 'user', id: ownerUserId },
      });
      await publishFactoryAdmission(store, entry);
      const admitted = await native.admitTurn(entry, {
        attemptId,
        launchId,
        candidateLaunchId: launchId,
      });
      joins.push(admitted.cleanup);
      return admitted;
    };
    let c: ReturnType<typeof admit> | undefined;
    try {
      const a = await admit('a');
      await a.complete();
      const anchor = (await readAdmittedBackendSession(coreDb, a.attempt.attemptId))!;
      const incarnationId = nanoHostIncarnationIdFromBackendSessionId(anchor.backendSessionId);
      const original = native.effects.find(({ kind }) => kind === 'sandbox.create')!;
      const storage = readTestEvidence(coreDb, (sqlite) =>
        getWorkerStorageBindingForSandbox({ sqlite }, anchor)
      )!;
      const claim = () =>
        readTestEvidence(coreDb, (sqlite) =>
          sqlite
            .prepare(
              'SELECT state FROM sandbox_participants WHERE sandbox_incarnation=? AND thread_id=?'
            )
            .get(incarnationId, anchor.threadId)
        );
      const physical = () =>
        native.effects.filter(({ kind }) => ['bridge.close', 'sandbox.delete'].includes(kind));
      native.peerFaults.closeRefusal = 'conflict';
      logicalModelId = models[1]!;
      await expect(admit('b')).rejects.toThrow();
      expect(physical()).toEqual([]);
      expect(claim()).toEqual({ state: 'closing' });
      native.peerFaults.closeRefusal = undefined;
      logicalModelId = models[0]!;
      c = admit('c');
      const cut = await Promise.race([
        enteredDelete.promise,
        c.then(
          () => 'admitted',
          () => 'refused'
        ),
      ]);
      if (typeof cut === 'string') throw new Error(`C ${cut} before the original physical Delete.`);
      const close = commands.mock.calls
        .map(([command]) => command)
        .filter(({ operation }) => operation === 'session.close');
      expect(close).toHaveLength(1);
      expect(results.mock.calls.map(([result]) => result)).toContainEqual(
        expect.objectContaining({
          operationId: close[0]!.operationId,
          disposition: 'refused',
          body: { reasonCode: 'conflict' },
        })
      );
      expect(
        physical().map(({ kind, input }) => [kind, input.incarnationId, input.sandboxId])
      ).toEqual([
        ['bridge.close', incarnationId, original.input.sandboxId],
        ['sandbox.delete', incarnationId, original.input.sandboxId],
      ]);
      expect(cut).toMatchObject({
        kind: 'sandbox.delete',
        input: { incarnationId, sandboxId: original.input.sandboxId },
      });
      expect(
        readTestEvidence(coreDb, (sqlite) =>
          sqlite
            .prepare('SELECT drain_state FROM sandbox_runtime_records WHERE sandbox_runtime_id=?')
            .get(incarnationId)
        )
      ).toEqual({ drain_state: 'draining' });
      expect(claim()).toEqual({ state: 'closing' });
      expect(await readFactoryStorageBinding(coreDb, storage.storageRef)).toMatchObject({
        state: 'attached',
        attachmentGeneration: storage.attachmentGeneration,
        currentSandboxBindingRef: anchor.sandboxBindingRef,
      });
      expect(native.effects.filter(({ kind }) => kind === 'sandbox.create')).toHaveLength(1);
      allowDelete.resolve();
      const successor = await c;
      expect(claim()).toEqual({ state: 'disposed' });
      expect(successor.attempt.disposition).toBe('accepted');
      const creates = native.effects.filter(({ kind }) => kind === 'sandbox.create');
      expect(creates).toHaveLength(2);
      expect(creates[1]!.input.incarnationId).not.toBe(incarnationId);
      expect(
        physical().map(({ kind, input }) => [kind, input.incarnationId, input.sandboxId])
      ).toEqual([
        ['bridge.close', incarnationId, original.input.sandboxId],
        ['sandbox.delete', incarnationId, original.input.sandboxId],
      ]);
      expect(
        commands.mock.calls.filter(([command]) => command.operation === 'session.close')
      ).toHaveLength(1);
    } finally {
      allowDelete.resolve();
      await c?.catch(() => undefined);
      for (const join of joins.reverse()) await join();
      holdDelete.mockRestore();
      results.mockRestore();
      commands.mockRestore();
      await native.restore();
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  }, 60_000);

  function claimCapacityResident(
    coreDb: ReturnType<typeof openCoreDb>,
    sandboxRuntimeId: string,
    attemptId: string,
    turnId: string,
    timestamp: string,
    storage?: {
      readonly storageRef: string;
      readonly attachmentGeneration: number;
      readonly currentWorkSlotRef: string | null;
    }
  ) {
    const proof = {
      incarnationId: sandboxRuntimeId,
      originalKey: `start-${attemptId}`,
      timestamp,
      harnessId: 'harness-capacity-guard',
      handleId: 'binding-capacity-guard',
      sequence: 1,
    };
    sandboxFixture(coreDb)('join', {
      participantId: testEntityId('sp', attemptId),
      dbGeneration: 1,
      workspaceId: 'ws_00000000-0000-7ba9-891a-e2ba53e69f41',
      threadId: 'th_00000000-0000-7e51-97fc-1eab919d6dc2',
      launchId: testEntityId('launch', 'as_capacity_guard_resident'),
      attemptId,
      turnId,
      runOccurrenceId: attemptId,
      physicalGroupId: attemptId,
      agentId: 'agent_worker',
      principalId: 'fixture-principal',
      role: 'worker',
      sandboxRuntimeId,
      harnessInstanceId: proof.harnessId,
      harnessHandleId: proof.handleId,
      harnessSequence: 1,
      sharingGroup: proof.harnessId,
      exposureDigest: 'digest',
      exposureVersion: '1',
      launchSpecDigest: 'spec',
      originalLaunchRef: createHash('sha256').update(attemptId).digest('hex'),
      originalPlacementRef: `worker_backend_sessions:${attemptId}`,
      ...(storage
        ? {
            volumeId: storage.storageRef,
            volumeGeneration: storage.attachmentGeneration,
            storageRef: storage.storageRef,
            attachmentGeneration: storage.attachmentGeneration,
            ...(storage.currentWorkSlotRef ? { workSlotRef: storage.currentWorkSlotRef } : {}),
          }
        : {}),
      timestamp,
    });
    return proof;
  }

  it.each(['busy', 'uncertain'] as const)(
    'reports one incompatible %s resident as saturated without a second Sandbox effect',
    async (residentState) => {
      const coreDb = await createFactoryCoreDb();
      const effects: NanoHostSessionEffectRequest[] = [];
      try {
        await mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite
            .prepare(
              `INSERT INTO nanohost_runtime_targets (
               target_id, identity_id, deployment_id, connection_generation,
               predecessor_fenced, ready, fresh_empty, physical_epoch, receipt_store_id, observed_at, slot_count, lifecycle_state
             ) VALUES ('target_capacity_guard', 'identity_capacity_guard',
                       'deployment_capacity_guard', 1, 1, 1, 1, '${TEST_NANOHOST_PHYSICAL_EPOCH}', '${TEST_CREATE_RECEIPT_STORE_ID}', ?, 1, 'Online')`
            )
            .run('2026-09-06T00:00:00.000Z')
        );
        await createNanoHostHarnessRuntime(coreDb, {
          adapterId: 'codex',
          adapterVersion: '0.153.4',
          harnessBindingRef: 'harness-binding-capacity-guard',
          harnessCompatibilityKey: 'c'.repeat(64),
          harnessInstanceId: 'harness-capacity-guard',
          imageDigest: `sha256:${'1'.repeat(64)}`,
          originPhysicalEpoch: 'hepoch_019af584-0000-7abc-8123-456789abcdef',
          sandboxBindingRef: 'sandbox-binding-capacity-guard',
          sandboxCompatibilityKey: 'b'.repeat(64),
          sandboxIntegrationBindingRef: 'integration-binding-capacity-guard',
          sandboxRuntimeId: testEntityId('sbxi', 'sandbox-runtime-capacity-guard'),
          runtimeTargetId: 'target_capacity_guard',
          timestamp: '2026-09-06T00:00:00.000Z',
        });
        await openNanoHostHarnessHandle(coreDb, {
          bindingCompatibilityKey: 'd'.repeat(64),
          launchId: testEntityId('launch', 'as_capacity_guard_resident'),
          harnessHandleId: 'binding-capacity-guard',
          effectiveSetupGeneration: 1,
          harnessInstanceId: 'harness-capacity-guard',
          threadId: 'th_00000000-0000-7e51-97fc-1eab919d6dc2',
          timestamp: '2026-09-06T00:00:00.000Z',
          workspaceId: 'ws_00000000-0000-7ba9-891a-e2ba53e69f41',
        });
        if (residentState === 'busy') {
          const attemptId = testEntityId('attempt', 'lease_busy');
          const turnId = 'tu_00000000-0000-7c04-875c-717df339cee2';
          const proof = claimCapacityResident(
            coreDb,
            testEntityId('sbxi', 'sandbox-runtime-capacity-guard'),
            attemptId,
            turnId,
            '2026-09-06T00:00:00.000Z'
          );
          sandboxFixture(coreDb)('settleRun', {
            ...proof,
            result: { operation: 'turn.start', attemptId, turnId },
          });
        } else {
          await mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
            sqlite
              .prepare(
                `UPDATE sandbox_runtime_records
               SET lifecycle_state = 'lost', health_state = 'unknown',
                   drain_state = 'draining', cleanup_state = 'unknown'
               WHERE sandbox_runtime_id = '${testEntityId('sbxi', 'sandbox-runtime-capacity-guard')}'`
              )
              .run()
          );
        }
        const sessionDispatch: NanoHostSessionDispatch = withModeledObjectExchange({
          async peerEffect(
            requestOrConnection: object,
            carriedRequest?: NanoHostSessionEffectRequest
          ) {
            effects.push(carriedRequest ?? (requestOrConnection as NanoHostSessionEffectRequest));
            return {};
          },
          async poll() {
            return null;
          },
          async result() {},
          async route() {
            throw new Error('Unexpected semantic route.');
          },
        });
        const runtime = createConfiguredWorkerLifecycleRuntime({
          releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
          coreDb,
          env: {},
          nanoHostSessionDispatch: sessionDispatch,
          workerControlGateway: new WorkerControlGateway(),
        });
        const backend = (
          runtime.turnExecutor as unknown as { readonly backend: WorkerGovernanceBackend }
        ).backend;
        const desiredPackage = await completeNanoHostPackage({
          runtime: {
            image: { kind: 'reference', pullPolicy: 'never', ref: `sha256:${'2'.repeat(64)}` },
          },
          scope: {
            launchId: testEntityId('launch', 'as_capacity_guard_desired'),
            threadId: 'th_00000000-0000-7cc2-ae24-9531d997b506',
            turnId: testEntityId('tu', 'turn_capacity_guard_desired'),
            workspaceId: 'ws_00000000-0000-78c9-9512-ae197f839de0',
          },
          snapshotId: 'snapshot_capacity_guard_desired',
        });

        expect(await backend.inspectMaterializationCapacity?.(desiredPackage)).toBe(
          'capacity-saturated'
        );
        expect(effects).toEqual([]);
        expect(
          readTestEvidence(coreDb, (sqlite) =>
            sqlite.prepare('SELECT COUNT(*) AS count FROM sandbox_runtime_records').get()
          )
        ).toEqual({ count: 1 });
      } finally {
        coreDb.sqlite.close();
      }
    }
  );

  // A failed Turn retains its valid idle Session; accepted native proof survives Core restart.
  it.each([{ failedTurn: false, concurrentRevisionAdvance: false, missingStorage: true }])(
    'preserves exact storage authority through native restart: failedTurn=$failedTurn concurrent=$concurrentRevisionAdvance missingStorage=$missingStorage',
    async ({ concurrentRevisionAdvance, missingStorage, failedTurn }) => {
      let coreDb = await createFactoryCoreDb();
      const dataRoot = coreDb.dataRoot;
      let native: Awaited<ReturnType<typeof createNativeTaskAdmissionFixture>> | undefined;
      const joins: Array<() => Promise<void>> = [];
      let restoreRelease: (() => void) | undefined;
      let restoreOpenObservation: (() => void) | undefined;
      try {
        const scopePackage = await completeNanoHostPackage({
          scope: {
            launchId: testEntityId('launch', 'as_restart_selected_idle'),
            threadId: 'th_00000000-0000-70b7-8999-770fc3deeb0f',
            triggerActor: { kind: 'user', id: 'usr_00000000-0000-7696-8ea8-dab52c9a8217' },
            turnId: testEntityId('tu', 'turn_restart_selected_previous'),
            workspaceId: 'ws_00000000-0000-7666-b81a-a9189af9b625',
          },
          snapshotId: 'snapshot_restart_selected_previous',
        });
        await authorizeNanoHostPackage(coreDb, scopePackage);
        let store = new FsStore({ dataRoot });
        let setup = createTestAgentSetup({
          imageRef: `sha256:${'4'.repeat(64)}`,
          requiredCapabilities: ['trusted-worker-inference-relay'],
        });
        const readRuntimeConfig = () =>
          createInMemoryRuntimeConfigSnapshot({
            ...loadRuntimeConfig(dataRoot),
            agentManifests: [setup.manifest],
            gatewayConfig: createTestGatewayConfig(),
            providerRegistry: new ProviderRegistry([
              {
                id: 'agent-openrouter',
                displayName: 'Restart-selected fixture provider',
                kind: 'local',
                models: ['openai/gpt-5.2'],
              },
            ]),
          });
        native = await createNativeTaskAdmissionFixture(coreDb, store, { readRuntimeConfig });
        const outside = native.outside;
        const preOpen: Readonly<{
          retainedStorage?: unknown;
          generation?: number;
          readFailed?: boolean;
        }>[] = [];
        const acceptOpen = native.runtime.acceptNanoHostHarnessCommand;
        const openObservation = vi
          .spyOn(native.runtime, 'acceptNanoHostHarnessCommand')
          .mockImplementation(async (request) => {
            const command = await acceptOpen(request);
            if (command.operation === 'session.open') {
              try {
                const session = originalLaunch(coreDb, scopePackage.scope);
                expect(session.launchId).toBe(command.body.launchId);
                const attachment = await readFactoryStorageBinding(
                  coreDb,
                  session.retainedStorage.storageRef
                );
                preOpen.push(
                  Object.freeze({
                    retainedStorage: session.retainedStorage
                      ? Object.freeze({ ...session.retainedStorage })
                      : session.retainedStorage,
                    generation: attachment?.attachmentGeneration,
                  })
                );
              } catch {
                preOpen.push(Object.freeze({ readFailed: true }));
              }
            }
            return command;
          });
        restoreOpenObservation = () => openObservation.mockRestore();
        native.peerFaults.failedFinal = failedTurn;
        const previous = await createTestQueueEntry(coreDb, {
          backendId: 'nanohost',
          queueEntryId: 'queue_restart_selected_previous',
          requestId: '00000000-0000-4000-8000-00000000e500',
          requestedAgentId: setup.manifest.id,
          threadId: scopePackage.scope.threadId,
          turnId: scopePackage.scope.turnId,
          text: 'Establish retained native work before restart.',
          triggerActor: scopePackage.scope.triggerActor,
          workspaceId: scopePackage.scope.workspaceId,
        });
        await publishFactoryAdmission(store, previous);
        const original = await native.admitTurn(previous, {
          attemptId: testEntityId('attempt', 'attempt_restart_selected_previous'),
          launchId: scopePackage.scope.launchId,
          candidateLaunchId: scopePackage.scope.launchId,
        });
        joins.push(original.cleanup);
        await original.complete();
        await joins.pop()!();
        // Continuity Decision: observe pre-open facts without throwing into native dispatch.
        expect(preOpen.length).toBeGreaterThan(0);
        for (const fact of preOpen) {
          expect(fact.readFailed).not.toBe(true);
          expect(fact.generation).toBeGreaterThan(0);
          expect(fact.retainedStorage).toMatchObject({ attachmentGeneration: fact.generation });
        }
        const predecessor = threadProof(coreDb, previous)!;
        expect(predecessor).toMatchObject({
          launchId: scopePackage.scope.launchId,
          turnId: previous.turnId,
          nativeHandleDigest: expect.any(String),
        });
        const previousTurn = store.getTurnById(previous.turnId);
        expect(previousTurn.status).toBe(failedTurn ? 'failed' : 'completed');
        await expect(
          native.executor.recordNativeHandleDigest(
            store,
            predecessor.launchId,
            predecessor.nativeHandleDigest,
            {
              ...predecessor.retainedStorage,
              attachmentGeneration: predecessor.retainedStorage.attachmentGeneration + 1,
            },
            predecessor.packageSnapshotId,
            previous.turnId
          )
        ).rejects.toThrow('Worker report conflicts with its launch.');
        expect(threadProof(coreDb, previous)).toEqual(predecessor);
        const closed = attempts.requireSchedulerExecutionAttempt(
          coreDb,
          original.attempt.attemptId
        );
        expect(closed).toMatchObject({ phase: 'closed', fenceRef: expect.any(String) });
        expect(native.executor.releaseResults).toContainEqual(
          expect.objectContaining({
            attemptId: closed.attemptId,
            state: 'released',
            fenceRef: closed.fenceRef,
          })
        );
        if (!predecessor.retainedStorage) throw new Error('Native predecessor storage is absent.');
        const retained = (await readFactoryStorageBinding(
          coreDb,
          predecessor.retainedStorage.storageRef
        ))!;
        expect(retained).toMatchObject({
          state: 'attached',
          attachmentGeneration: expect.any(Number),
        });
        expect(
          await Promise.all(
            openObservation.mock.results.flatMap((result) =>
              result.type === 'return' ? [result.value] : []
            )
          )
        ).toContainEqual(expect.objectContaining({ operation: 'session.open' }));
        restoreOpenObservation();
        restoreOpenObservation = undefined;
        await native.restore();
        native = undefined;
        await shutdownControlStoreWorkerClient();
        if (missingStorage) {
          // Deliberate stopped-owner fault: preserve the accepted pair and historical attachment.
          await mutateStoppedTestNanoHost(coreDb, (sqlite) =>
            sqlite
              .prepare('DELETE FROM worker_storage_contributors WHERE storage_ref = ?')
              .run(retained.storageRef)
          );
          await mutateStoppedTestNanoHost(coreDb, (sqlite) =>
            sqlite
              .prepare('DELETE FROM worker_storage_bindings WHERE storage_ref = ?')
              .run(retained.storageRef)
          );
        }
        coreDb.sqlite.close();
        coreDb = openCoreDb(dataRoot);
        store = new FsStore({ dataRoot });
        // Continuity Decision: reopen preserves the original attachment fact.
        expect(threadProof(coreDb, previous)).toEqual(predecessor);
        expect(originalLaunch(coreDb, previous).retainedStorage).toEqual({
          ...predecessor.retainedStorage,
          attachmentGeneration: retained.attachmentGeneration,
        });
        // A real environment change requires replacement; it does not erase the predecessor proof.
        setup = createTestAgentSetup({
          imageRef: `sha256:${'5'.repeat(64)}`,
          requiredCapabilities: ['trusted-worker-inference-relay'],
        });
        // The owner is stopped here; seed the new image evidence in its NanoHost file as Core was seeded before K8.
        await mutateStoppedTestNanoHost(coreDb, (sqlite) =>
          admitTestNativeEnvironment({ sqlite }, setup.manifest)
        );
        let earned: ReturnType<typeof getWorkerStorageBinding> | undefined;
        let competing: ReturnType<typeof getWorkerStorageBinding> | undefined;
        const releaseOwner = storageOwners.releaseWorkerStorageAttachment;
        let originalRelease: Parameters<typeof releaseOwner> | undefined;
        const release = vi
          .spyOn(storageOwners, 'releaseWorkerStorageAttachment')
          .mockImplementation(async (...args) => {
            const result = await releaseOwner(...args);
            if (result.storageRef === retained.storageRef) {
              expect(args[2]).toEqual(expect.any(Function));
              expect(args[1]).toMatchObject({
                storageRef: retained.storageRef,
                sandboxBindingRef: retained.currentSandboxBindingRef,
                attachmentGeneration: retained.attachmentGeneration,
                expectedRevision: retained.revision,
                cleanupProved: true,
              });
              earned = result;
              originalRelease = args;
            }
            return result;
          });
        restoreRelease = () => release.mockRestore();
        native = await createNativeTaskAdmissionFixture(
          coreDb,
          store,
          { readRuntimeConfig },
          outside
        );
        native.peerFaults.failedFinal = false;
        const beforeEffects = outside.effects.length;
        const successor = await createTestQueueEntry(coreDb, {
          ...previous,
          queueEntryId: 'queue_restart_selected',
          requestId: '00000000-0000-4000-8000-00000000e501',
          turnId: testEntityId('tu', 'turn_restart_selected_next'),
          text: 'Continue from the exact retained native attachment.',
          workerStorageChoice: {
            kind: 'selected',
            expectedRevision: retained.revision,
            storageRef: retained.storageRef,
            reuseWorkSlotRef: predecessor.retainedStorage.workSlotRef,
            purpose: 'work',
            goalId: null,
            taskId: null,
          },
        });
        await publishFactoryAdmission(store, successor);
        const startupRefusal = new Error('Controlled post-retirement startup refusal.');
        if (concurrentRevisionAdvance)
          // The competing attempt must acquire its own Workspace claim after this one closes.
          vi.mocked(native.executor.startTurn).mockRejectedValueOnce(startupRefusal);
        const incoming = native.admitTurn(successor, {
          attemptId: testEntityId('attempt', 'lease_restart_selected_next'),
          launchId: testEntityId('launch', 'as_restart_selected_next'),
          candidateLaunchId: testEntityId('launch', 'as_restart_selected_next'),
        });
        if (missingStorage) {
          await expect(incoming).rejects.toMatchObject({ code: 'recovery_required' });
        } else if (concurrentRevisionAdvance) {
          await expect(incoming).rejects.toBeInstanceOf(Error);
          await expect(incoming).rejects.toBe(startupRefusal);
          expect(
            attempts.requireSchedulerExecutionAttempt(
              coreDb,
              testEntityId('attempt', 'lease_restart_selected_next')
            )
          ).toMatchObject({ phase: 'closed', operationId: null });
          if (!earned || !originalRelease)
            throw new Error('The original physical release did not acknowledge.');
          const anchor = await readAdmittedBackendSession(coreDb, closed.attemptId);
          if (!anchor) throw new Error('The release lost its original backend session.');
          const receipt = readConsumedIdleDelete(coreDb, anchor);
          const deletion = outside.effects
            .slice(beforeEffects)
            .find(({ kind }) => kind === 'sandbox.delete');
          if (!deletion) throw new Error('The original Sandbox deletion was not observed.');
          expect(receipt).toMatchObject({ kind: 'idle-deleted', requestId: deletion.requestId });
          const idle = earned;
          competing = await withHistoryStorageAttempt(
            coreDb,
            {
              label: 'restart_selected_competing',
              runtimeTargetId: idle.runtimeTargetId,
              threadId: scopePackage.scope.threadId,
              workspaceId: scopePackage.scope.workspaceId,
              keepOpen: true,
            },
            async (owner) => {
              const reservation = await reserveWorkerStorageAttachment(
                coreDb,
                {
                  ...testVolumeAllocation(
                    owner.target.physicalEpoch,
                    new Date().toISOString(),
                    'sandbox-binding:restart_selected_competing',
                    testEntityId('sbxi', 'restart_selected_competing')
                  ),
                  launchId: testEntityId('launch', 'as_restart_selected_competing'),
                  authorizeContributors: authorizeWorkerStorageContributorPrefix(
                    coreDb,
                    owner.attemptId,
                    owner.readSnapshot
                  ),
                  expectedRevision: idle.revision,
                  layout: idle.layout,
                  purpose: 'work',
                  responsibleUserId: scopePackage.scope.triggerActor.id,
                  runtimeTargetId: idle.runtimeTargetId,
                  storageRef: idle.storageRef,
                  threadId: scopePackage.scope.threadId,
                  workspaceId: scopePackage.scope.workspaceId,
                },
                owner
              );
              expect(attempts.requireSchedulerExecutionAttempt(coreDb, owner.attemptId).phase).toBe(
                'open'
              );
              return reservation;
            }
          );
          await expect(releaseOwner(...originalRelease)).rejects.toMatchObject({
            code: 'revision_conflict',
          });
          expect(readConsumedIdleDelete(coreDb, anchor)).toEqual(receipt);
          expect(competing.attachmentGeneration).toBe(retained.attachmentGeneration + 1);
        } else {
          const admitted = await incoming;
          joins.push(admitted.cleanup);
          await admitted.complete();
          await joins.pop()!();
        }
        const effects = outside.effects.slice(beforeEffects);
        const creates = effects.filter((effect) => effect.kind === 'sandbox.create');
        if (missingStorage) {
          expect(effects).toEqual([]);
          expect(release).not.toHaveBeenCalled();
          expect(await readFactoryStorageBinding(coreDb, retained.storageRef)).toBeNull();
          expect(
            await readFactoryWorkspaceBindings(coreDb, scopePackage.scope.workspaceId)
          ).toEqual([]);
          expect(threadProof(coreDb, previous)).toEqual(predecessor);
        } else {
          expect(earned).toMatchObject({
            storageRef: retained.storageRef,
            revision: retained.revision + 1,
            state: 'idle',
            attachmentGeneration: retained.attachmentGeneration,
          });
          expect(
            release.mock.calls.filter(([, input]) => input.storageRef === retained.storageRef)
          ).toHaveLength(1);
          expect(effects.filter(({ kind }) => kind === 'bridge.close')).toHaveLength(1);
          expect(effects.filter(({ kind }) => kind === 'sandbox.delete')).toHaveLength(1);
          if (concurrentRevisionAdvance) {
            expect(competing).toMatchObject({ revision: earned!.revision + 1, state: 'reserved' });
            expect(await readFactoryStorageBinding(coreDb, retained.storageRef)).toEqual(competing);
            expect(creates).toEqual([]);
          } else {
            expect(creates).toHaveLength(1);
            // Persistent Worker Volumes: a new attachment has its own historical generation.
            expect(originalLaunch(coreDb, successor).retainedStorage).toEqual({
              ...predecessor.retainedStorage,
              attachmentGeneration: retained.attachmentGeneration + 1,
            });
            expect(creates[0]!.input.storage).toMatchObject({
              storageRef: retained.storageRef,
              attachmentGeneration: retained.attachmentGeneration + 1,
            });
            expect(await readFactoryStorageBinding(coreDb, retained.storageRef)).toMatchObject({
              state: 'attached',
              revision: earned!.revision + 2,
              storageRef: retained.storageRef,
              attachmentGeneration: retained.attachmentGeneration + 1,
              targets: retained.targets,
            });
          }
          expect(
            await requireNanoHostSnapshot(coreDb, 'nanohost.resident-worker', [previous])?.id
          ).not.toBe(predecessor.launchId);
        }
        expect(originalLaunch(coreDb, previous)).toEqual({
          launchId: predecessor.launchId,
          packageSnapshotId: predecessor.packageSnapshotId,
          retainedStorage: predecessor.retainedStorage,
        });
        expect(store.getTurnById(previous.turnId)).toEqual(previousTurn);
        expect(attempts.requireSchedulerExecutionAttempt(coreDb, closed.attemptId)).toEqual(closed);
      } finally {
        for (const join of joins) await join();
        restoreOpenObservation?.();
        await native?.restore();
        restoreRelease?.();
        await shutdownControlStoreWorkerClient();
        coreDb.sqlite.close();
      }
    },
    60_000
  );

  it('refuses contradictory runtime-file lineage and unsupported Providers before effects', async () => {
    const coreDb = await createFactoryCoreDb();
    const effects: NanoHostSessionEffectRequest[] = [];
    const sessionDispatch = withModeledObjectExchange({
      async peerEffect(request: NanoHostSessionEffectRequest) {
        effects.push(request);
        if (request.kind === 'image.acquire') return { digest: `sha256:${'e'.repeat(64)}` };
        if (request.kind === 'image.inspect') return nanoHostImageInspection(request);
        if (request.kind === 'sandbox.create') {
          return nanoHostSandboxCreated(request);
        }
        if (request.kind === 'workspace.collect')
          return request.input.mode === 'baseline'
            ? {
                requestId: request.requestId,
                outcome: 'baseline',
                head: {
                  tree: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
                  manifest: 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391',
                },
              }
            : { requestId: request.requestId, outcome: 'no_new_head', unstable: false };
        if (request.kind === 'reference.import') return { state: 'imported' };
        throw new Error(`Unexpected NanoHost effect: ${request.kind}`);
      },
      async poll() {
        return null;
      },
      async result() {},
      async route() {
        throw new Error('Unexpected semantic route.');
      },
    } satisfies NanoHostSessionDispatch);
    try {
      await mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
        sqlite
          .prepare(
            `INSERT INTO nanohost_runtime_targets (
             target_id, identity_id, deployment_id, connection_generation,
             predecessor_fenced, ready, fresh_empty, physical_epoch, receipt_store_id, observed_at, slot_count, lifecycle_state
           ) VALUES ('target_credentials', 'identity_credentials', 'deployment_credentials', 1, 1, 1, 1, '${TEST_NANOHOST_PHYSICAL_EPOCH}', '${TEST_CREATE_RECEIPT_STORE_ID}', ?, 1, 'Online')`
          )
          .run('2026-08-21T00:00:00.000Z')
      );
      const runtime = createConfiguredWorkerLifecycleRuntime({
        releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
        coreDb,
        env: {},
        nanoHostSessionDispatch: sessionDispatch,
        workerControlGateway: new WorkerControlGateway(),
      });
      const backend = (
        runtime.turnExecutor as unknown as {
          readonly backend: WorkerGovernanceBackend & {
            requireAttemptId(packageSnapshotId: string): string;
          };
        }
      ).backend;
      backend.requireAttemptId = () => testEntityId('attempt', 'lease-credentials');
      const grantId = testEntityId('grant', randomUUID());
      const referenceId = testEntityId('vault', randomUUID());
      const targetPath = `/sandbox/${randomUUID()}/${randomUUID()}`;
      const environmentPackage = await completeNanoHostPackage({
        scope: {
          launchId: testEntityId('launch', 'agent-session-credentials'),
          threadId: 'th_00000000-0000-7e27-9ef5-642b88a2b99c',
          turnId: 'tu_00000000-0000-7cc1-90b4-e57137ac6003',
          workspaceId: 'ws_00000000-0000-7095-90fc-d79041a2f1c4',
        },
        snapshotId: 'snapshot-credentials',
        credentials: {
          declarations: [
            { id: 'static_file', visibility: 'runtime-file', vaultGrantId: grantId, targetPath },
          ],
        },
      });

      await authorizeNanoHostPackage(coreDb, environmentPackage);
      await anchorNanoHostMaterialization(coreDb, backend, environmentPackage);

      const prepared = {
        declarationId: 'static_file',
        grantId,
        planId: `plan_${environmentPackage.snapshotId}_static_file`,
        receiptId: `receipt_${environmentPackage.snapshotId}_static_file`,
        vaultReferenceId: referenceId,
        materialVersion: 1,
        targetPath,
      };
      // The accepted static-file feature replaces blanket refusal. Exact lineage and
      // the four required protections remain mandatory before any placement effect.
      expect(workerCredentialFileBinding(prepared)).toEqual({
        declarationId: prepared.declarationId,
        planId: prepared.planId,
        receiptId: prepared.receiptId,
        material: { referenceId, version: 1, format: 'utf8' },
        target: { kind: 'file', path: targetPath },
        access: 'read-only',
        requiredProtection: {
          ephemeral: true,
          outsideRetainedStorage: true,
          excludedFromCapture: true,
          excludedFromExport: true,
        },
      });
      for (const patch of [
        { declarationId: 'different_declaration' },
        { grantId: testEntityId('grant', randomUUID()) },
        { planId: `plan_${randomUUID()}` },
        { receiptId: `receipt_${randomUUID()}` },
        { targetPath: `/sandbox/${randomUUID()}/${randomUUID()}` },
        { materialVersion: 0 },
      ]) {
        await expect(
          backend.materialize(environmentPackage, {
            sandboxBindingRef: factoryPackageBinding(coreDb, environmentPackage),
            runtimeFileCredentials: [{ ...prepared, ...patch }],
            workspaceRoots: [],
          })
        ).rejects.toThrow();
        expect(effects).toEqual([]);
        expect(
          readTestEvidence(coreDb, (sqlite) =>
            sqlite.prepare('SELECT COUNT(*) AS count FROM worker_storage_bindings').get()
          )
        ).toEqual({ count: 0 });
      }

      await expect(
        backend.materialize(environmentPackage, {
          providerCredentials: [
            {
              credentialKey: 'EXAMPLE_TOKEN',
              credentialValue: 'provider-secret',
              providerInstanceId: 'provider-example',
              providerType: 'generic',
            },
          ],
          workspaceRoots: [],
        })
      ).rejects.toThrow('Provider credential materialization is not supported');
      expect(effects).toEqual([]);
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('materializes a nonmember server-admin Task through exact admission lease lineage', async () => {
    const fixture = await prepareNonmemberAdminWorkerStorage('admin_success');
    try {
      expect(
        readOwnerMembershipRow(fixture.coreDb, fixture.workspaceId, fixture.adminUserId)
      ).toBeUndefined();
      await fixture.backend.materialize(fixture.environmentPackage, {
        sandboxBindingRef: factoryPackageBinding(fixture.coreDb, fixture.environmentPackage),
        workspaceRoots: [],
      });
      expect(fixture.effects.map((effect) => effect.kind)).toEqual([
        'image.acquire',
        'image.inspect',
        'sandbox.create',
      ]);
      const sandboxEffect = fixture.effects.find((effect) => effect.kind === 'sandbox.create');
      if (!sandboxEffect) throw new Error('Expected Sandbox creation effect.');
      const storage = sandboxEffect.input.storage as { storageRef: string };
      expect(
        (await readFactoryStorageBinding(fixture.coreDb, storage.storageRef))?.contributors.map(
          (contributor) => contributor.responsibleUserId
        )
      ).toEqual([fixture.adminUserId]);
    } finally {
      fixture.coreDb.sqlite.close();
    }
  });

  it.each(['owner', 'new member', 'removed member', 'deleting'] as const)(
    'checks the first Worker Turn against post-load Workspace mutations: %s',
    async (member) => {
      const coreDb = await createFactoryCoreDb();
      const ownerUserId = ensureLocalUser(coreDb);
      const inviteeId = testEntityId('usr', 'fresh_workspace_member');
      if (member === 'new member' || member === 'removed member')
        insertFactoryUser(coreDb, inviteeId);
      const store = new FsStore({ dataRoot: coreDb.dataRoot });
      const previousWorkspace =
        member === 'removed member' || member === 'deleting'
          ? await store.createWorkspace('Loaded before revocation')
          : undefined;
      if (previousWorkspace)
        recordWorkspaceOwnerMembership({ coreDb, ownerUserId, workspaceId: previousWorkspace.id });
      const manifest = createTestAgentSetup({
        imageRef: `sha256:${'a'.repeat(64)}`,
        requiredCapabilities: ['trusted-worker-inference-relay'],
      }).manifest;
      await admitFactoryNativeEnvironment(coreDb, manifest);
      const manager = createRuntimeConfigManager({
        dataRoot: coreDb.dataRoot,
        initialSnapshot: createInMemoryRuntimeConfigSnapshot({
          ...loadRuntimeConfig(coreDb.dataRoot),
          openKitConfig: { defaults: { defaultAgentId: manifest.id } },
          agentManifests: [manifest],
          gatewayConfig: createTestGatewayConfig(),
          providerRegistry: new ProviderRegistry([
            {
              id: 'agent-openrouter',
              displayName: 'Fresh Workspace admission',
              kind: 'local',
              models: ['openai/gpt-5.2'],
            },
          ]),
        }),
      });
      await manager.bindNativePolicyPublication(coreDb);
      let viewerUserId = ownerUserId;
      const native = await createNativeTaskAdmissionFixture(coreDb, store, {
        readRuntimeConfig: () => manager.current(),
      });
      const app = createAppWithWorkspaceAuthority({
        coreDb,
        store,
        mode: 'server',
        auth: {
          api: { getSession: async () => ({ user: { id: viewerUserId } }) },
          handler: async () => new Response(null, { status: 404 }),
        },
        runtimeConfigManager: manager,
        turnExecutor: native.executor,
        fileAdmission: native.fileAdmission,
        workerControlGateway: native.workerControlGateway,
      });
      let admitted: Awaited<ReturnType<typeof native.admitTurn>> | undefined;
      try {
        const created = previousWorkspace
          ? undefined
          : await app.request(
              ...operationRequest(
                'workspace.create',
                { name: 'Created after load' },
                {
                  headers: { 'x-openkit-request-id': randomUUID() },
                }
              )
            );
        if (created) expect(created.status, await created.clone().text()).toBe(201);
        const workspace = previousWorkspace ?? ((await created!.json()) as { id: string });
        const threadResponse = await app.request(
          ...operationRequest(
            'thread.create',
            {
              workspaceId: workspace.id,
              name: 'First Worker Turn',
              visibility: 'workspace',
            },
            { headers: { 'x-openkit-request-id': randomUUID() } }
          )
        );
        expect(threadResponse.status, await threadResponse.clone().text()).toBe(200);
        const thread = (await threadResponse.json()) as { id: string };
        if (member === 'new member' || member === 'removed member') {
          const invitationResponse = await app.request(
            ...operationRequest(
              'workspace.invitation-create',
              {
                workspaceId: workspace.id,
                inviteeEmail: `${inviteeId}@worker-fixture.openkit.invalid`,
              },
              { headers: { 'x-openkit-request-id': randomUUID() } }
            )
          );
          expect(invitationResponse.status, await invitationResponse.clone().text()).toBe(201);
          const { invitation } = (await invitationResponse.json()) as {
            invitation: { invitationId: string; revision: number };
          };
          viewerUserId = inviteeId;
          const accepted = await app.request(
            ...operationRequest(
              'workspace.my-invitation-accept',
              {
                invitationId: invitation.invitationId,
                expectedRevision: invitation.revision,
              },
              { headers: { 'x-openkit-request-id': randomUUID() } }
            )
          );
          expect(accepted.status, await accepted.clone().text()).toBe(200);
          if (member === 'removed member') {
            viewerUserId = ownerUserId;
            const removed = await app.request(
              ...operationRequest(
                'workspace.member-remove',
                {
                  workspaceId: workspace.id,
                  targetUserId: inviteeId,
                  expectedRevision: 1,
                },
                { headers: { 'x-openkit-request-id': randomUUID() } }
              )
            );
            expect(removed.status, await removed.clone().text()).toBe(200);
            viewerUserId = inviteeId;
          }
        }
        if (member === 'deleting') {
          const owner = { coreDb, workspaceId: workspace.id };
          await runWorkspaceLifecycleExclusive(owner, async (archiveFreeze) => {
            const active = readWorkspaceLifecycle(coreDb.sqlite, workspace.id)!;
            const archiving = await commitWorkspaceLifecycle(owner, archiveFreeze, 'W4', active, {
              actor: { kind: 'session', userId: ownerUserId },
              deleteAfter: false,
            });
            await commitWorkspaceLifecycle(owner, archiveFreeze, 'W5', archiving);
          });
          const revision = readPublishedWorkspaceRevision(coreDb, workspace.id);
          const client = getControlStoreWorkerClient();
          const freeze = await client.tryFreezeWorkspace(coreDb.dataRoot, workspace.id, () => []);
          if (freeze.status !== 'frozen') throw new Error('Idle test Workspace must freeze.');
          try {
            await client.workspaceDeletion(
              `core:${coreDb.sqlite.name}`,
              {
                stage: 'begin',
                actor: { kind: 'session', userId: ownerUserId },
                workspaceId: workspace.id,
                originalOwnerUserId: ownerUserId,
                expectedRegistryRevision: revision,
              },
              freeze
            );
          } finally {
            freeze.release();
          }
        }
        if (member === 'removed member' || member === 'deleting') {
          // The snapshot already contains this Workspace. Live Core revocation alone must refuse the next command.
          expect(
            manager.current().workspaceConfigs.some((entry) => entry.workspaceId === workspace.id)
          ).toBe(true);
          const refused = await app.request(
            ...operationRequest(
              'turn.start',
              {
                workspaceId: workspace.id,
                threadId: thread.id,
                agentId: manifest.id,
                input: 'Do not admit a revoked Workspace or member.',
              },
              { headers: { 'x-openkit-request-id': randomUUID() } }
            )
          );
          expect(refused.status, await refused.clone().text()).toBe(403);
          expect(await refused.json()).toMatchObject({ code: 'workspace_access_denied' });
          expect(native.effects.some((effect) => effect.kind === 'sandbox.create')).toBe(false);
          return;
        }
        const started = await app.request(
          ...operationRequest(
            'turn.start',
            {
              workspaceId: workspace.id,
              threadId: thread.id,
              input: 'Run the first default Worker Turn in this new Workspace.',
            },
            { headers: { 'x-openkit-request-id': randomUUID() } }
          )
        );
        expect(started.status, await started.clone().text()).toBe(202);
        const turn = (await started.json()) as { id: string };
        const entry = attemptActionOwners
          .listQueuedSchedulerAdmissionEntries(coreDb)
          .find((entry) => entry.turnId === turn.id);
        expect(entry).toBeDefined();
        expect(entry!.requestedAgentId).toBe(manifest.id);
        const launchId = testEntityId('launch', 'fresh_workspace_snapshot');
        admitted = await native.admitTurn(entry!, {
          attemptId: testEntityId('attempt', 'fresh_workspace_snapshot'),
          launchId,
          candidateLaunchId: launchId,
        });
        expect((await admitted.complete()).startedTurns).toHaveLength(1);
        expect(native.effects.some((effect) => effect.kind === 'sandbox.create')).toBe(true);
        expect(store.getTurnById(turn.id).status).toBe('completed');
      } finally {
        await admitted?.cleanup();
        await native.restore();
        await shutdownControlStoreWorkerClient();
        coreDb.sqlite.close();
      }
    }
  );

  it('admits canonical shared Thread storage without opening unrelated Knowledge', async () => {
    const coreDb = await createFactoryCoreDb();
    const ownerUserId = ensureLocalUser(coreDb);
    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    recordWorkspaceOwnerMembership({ coreDb, ownerUserId, workspaceId: DEMO_WORKSPACE_ID });
    const manifest = createTestAgentSetup({
      imageRef: `sha256:${'a'.repeat(64)}`,
      requiredCapabilities: ['trusted-worker-inference-relay'],
    }).manifest;
    await admitFactoryNativeEnvironment(coreDb, manifest);
    const configuration = createInMemoryRuntimeConfigSnapshot({
      ...loadRuntimeConfig(coreDb.dataRoot),
      agentManifests: [manifest],
      gatewayConfig: createTestGatewayConfig(),
      providerRegistry: new ProviderRegistry([
        {
          id: 'agent-openrouter',
          displayName: 'Storage audience fixture',
          kind: 'local',
          models: ['openai/gpt-5.2'],
        },
      ]),
    });
    const native = await createNativeTaskAdmissionFixture(coreDb, store, {
      readRuntimeConfig: () => configuration,
    });
    const backend = native.executor.executionBackend as WorkerGovernanceBackend;
    const materialize = backend.materialize.bind(backend);
    let openedNotebook = false;
    const materialization = vi.spyOn(backend, 'materialize').mockImplementation(async (...args) => {
      // Knowledge is a separate family; its content cannot decide storage audience eligibility.
      const notebook = vi.spyOn(KnowledgeNotebook.prototype, 'publishedRevision');
      notebook.mockImplementation(() => {
        openedNotebook = true;
        throw new Error('Unrelated Knowledge is unavailable.');
      });
      try {
        return await materialize(...args);
      } finally {
        notebook.mockRestore();
      }
    });
    let admitted: Awaited<ReturnType<typeof native.admitTurn>> | undefined;
    try {
      const entry = await createTestQueueEntry(coreDb, {
        backendId: 'nanohost',
        queueEntryId: 'queue:storage-audience-metadata',
        requestId: '00000000-0000-4000-8000-00000000e800',
        requestedAgentId: manifest.id,
        workspaceId: DEMO_WORKSPACE_ID,
        threadId: DEMO_THREAD_ID,
        turnId: testEntityId('tu', 'storage_audience_metadata'),
        text: 'Use the current shared Thread audience.',
        triggerActor: { kind: 'user', id: ownerUserId },
      });
      await publishFactoryAdmission(store, entry);
      const launchId = testEntityId('launch', 'storage_audience_metadata');
      const admission = native.admitTurn(entry, {
        attemptId: testEntityId('attempt', 'storage_audience_metadata'),
        launchId,
        candidateLaunchId: launchId,
      });
      admitted = await admission.catch(() => undefined);
      expect(openedNotebook, 'Storage audience admission opened unrelated Knowledge.').toBe(false);
      expect(admitted).toBeDefined();
      expect((await admitted!.complete()).startedTurns).toHaveLength(1);
      expect(store.getTurnById(entry.turnId).status).toBe('completed');
    } finally {
      await admitted?.cleanup();
      materialization.mockRestore();
      await native.restore();
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  it('refuses retained storage after current named Thread Policy revokes the exact Agent', async () => {
    const fixture = await prepareNonmemberAdminWorkerStorage('resource_policy_revoked');
    const boundary = WorkspaceConfigSchema.parse({
      schemaVersion: 1,
      requiredFeatures: [WORKSPACE_RESOURCE_POLICY_FEATURE],
      workspace: {
        name: 'Managed retained storage',
        policy: {
          mediation: managedThreadPolicy({
            workspaceId: fixture.workspaceId,
            threadId: fixture.environmentPackage.scope.threadId,
            userId: fixture.adminUserId,
            agentId: fixture.environmentPackage.agent.agentId,
            operations: ['thread.read'],
          }),
        },
      },
    });
    fixture.currentConfiguration.workspaceConfigs.find(
      (entry) => entry.workspaceId === fixture.workspaceId
    )!.config = boundary;
    fixture.hooks.onInspect = () => {
      const policy = boundary.workspace.policy!.mediation;
      policy.statements = policy.statements.filter(
        (statement) => statement.kind === 'managed-boundary'
      );
    };
    try {
      await expect(
        fixture.backend.materialize(fixture.environmentPackage, {
          sandboxBindingRef: factoryPackageBinding(fixture.coreDb, fixture.environmentPackage),
          workspaceRoots: [],
        })
      ).rejects.toMatchObject({ code: 'authorization_denied', name: 'WorkerStorageBindingError' });
      expect(fixture.effects.map((effect) => effect.kind)).toEqual([
        'image.acquire',
        'image.inspect',
      ]);
    } finally {
      fixture.coreDb.sqlite.close();
    }
  });

  it('rechecks contributor authority after the native storage reservation ACK', async () => {
    const fixture = await prepareNonmemberAdminWorkerStorage('admin_revoked_after_storage_ack');
    const createOwner = storageOwners.createAndReserveWorkerStorageAttachment;
    let reserved: Awaited<ReturnType<typeof createOwner>> | undefined;
    const create = vi
      .spyOn(storageOwners, 'createAndReserveWorkerStorageAttachment')
      .mockImplementation(async (...args) => {
        reserved = await createOwner(...args);
        fixture.coreDb.sqlite
          .prepare(
            "UPDATE openkit_access_tokens SET status = 'revoked', revoked_at = ? WHERE token_id = ?"
          )
          .run(new Date().toISOString(), fixture.tokenId);
        return reserved;
      });
    try {
      await expect(
        fixture.backend.materialize(fixture.environmentPackage, {
          sandboxBindingRef: factoryPackageBinding(fixture.coreDb, fixture.environmentPackage),
          workspaceRoots: [],
        })
      ).rejects.toMatchObject({
        code: 'authorization_denied',
        message: 'Worker storage contributor audience is no longer authorized.',
        name: 'WorkerStorageBindingError',
      });
      expect(create).toHaveBeenCalledOnce();
      expect(reserved).toBeDefined();
      // Under S2/A6, authority revocation after V1/Allocating ACK commits Stopping while retaining
      // the Volume lock until DestroySandbox/StoppedAck settles S12 + V2.
      expect(
        readTestEvidence(fixture.coreDb, (sqlite) =>
          sqlite
            .prepare(
              'SELECT lifecycle_state, drain_state FROM sandbox_runtime_records WHERE sandbox_binding_ref = ?'
            )
            .get(reserved!.currentSandboxBindingRef)
        )
      ).toEqual({ lifecycle_state: 'closing', drain_state: 'draining' });
      expect(
        await readFactoryStorageBinding(
          fixture.coreDb,
          { storageRef: reserved!.storageRef }.storageRef
        )
      ).toEqual(reserved);
      expect(fixture.effects.map((effect) => effect.kind)).toEqual([
        'image.acquire',
        'image.inspect',
      ]);
      expect(fixture.effects.map((effect) => effect.kind)).not.toContain('sandbox.create');
      expect(fixture.effects.map((effect) => effect.kind)).not.toContain('bridge.open');
    } finally {
      create.mockRestore();
      fixture.coreDb.sqlite.close();
    }
  });

  it.each(['cleanup', 'eviction'] as const)(
    'preserves the shared resident after a pre-dispatch %s failure',
    async (path) => {
      const label = `no_effect_${path}`;
      const coreDb = await createFactoryCoreDb();
      const dataRoot = coreDb.dataRoot;
      const ownerUserId = ensureLocalUser(coreDb);
      const store = await createDemoStore({ dataRoot });
      recordWorkspaceOwnerMembership({ coreDb, ownerUserId, workspaceId: DEMO_WORKSPACE_ID });
      const manifest = createTestAgentSetup({
        imageRef: `sha256:${'a'.repeat(64)}`,
        requiredCapabilities: ['trusted-worker-inference-relay'],
      }).manifest;
      const configuration = createInMemoryRuntimeConfigSnapshot({
        ...loadRuntimeConfig(dataRoot),
        agentManifests: [manifest],
        gatewayConfig: createTestGatewayConfig(),
        providerRegistry: new ProviderRegistry([
          {
            id: 'agent-openrouter',
            displayName: 'Resident fixture',
            kind: 'local',
            models: ['openai/gpt-5.2'],
          },
        ]),
      });
      const options = { readRuntimeConfig: () => configuration };
      const f = await createNativeTaskAdmissionFixture(coreDb, store, options);
      let original: Awaited<ReturnType<typeof f.admitTurn>> | undefined;
      // Join native work and stop its sole peer before closing the caller-owned Core.
      onTestFinished(async () => {
        await original?.cleanup();
        await f.restore();
        await shutdownControlStoreWorkerClient();
        coreDb.sqlite.close();
      });
      const attemptId = testEntityId('attempt', `lease_${label}`);
      const launchId = testEntityId('launch', `as_${label}`);
      const entry = await createTestQueueEntry(coreDb, {
        backendId: 'nanohost',
        queueEntryId: `queue:${attemptId}`,
        requestId: testEntityId('tu', `request_${label}`).slice(3),
        requestedAgentId: manifest.id,
        workspaceId: DEMO_WORKSPACE_ID,
        threadId: DEMO_THREAD_ID,
        turnId: testEntityId('tu', `turn_${label}`),
        text: 'Complete the original resident Turn',
        triggerActor: { kind: 'user', id: ownerUserId },
      });
      await publishFactoryAdmission(store, entry);
      original = await f.admitTurn(entry, {
        attemptId,
        launchId,
        candidateLaunchId: launchId,
      });
      await original.complete();
      const resident = original.pkg;
      const backend = (f.runtime.turnExecutor as WorkerGovernanceTurnExecutor)
        .executionBackend as WorkerGovernanceBackend;
      const native = backend as typeof backend & {
        createCleanupRecoveryResult(...args: unknown[]): unknown;
        deleteSandbox(...args: unknown[]): Promise<void>;
      };
      const sibling = store.getTurnById(resident.scope.turnId);
      expect(sibling.status).toBe('completed');
      const incoming = await completeNanoHostPackage({
        ...(path === 'eviction'
          ? {
              runtime: {
                image: { kind: 'reference', pullPolicy: 'never', ref: `sha256:${'2'.repeat(64)}` },
              },
            }
          : {}),
        scope: {
          ...resident.scope,
          launchId: testEntityId('launch', `as_incoming_${path}`),
          threadId: testEntityId('th', `thread_incoming_${path}`),
          turnId: testEntityId('tu', `turn_incoming_${path}`),
        },
        snapshotId: `snapshot_incoming_${path}`,
      });
      await authorizeNanoHostPackage(coreDb, incoming);
      await anchorNanoHostMaterialization(coreDb, backend, incoming);
      const own = observeExecutionAttempts(coreDb).find(
        (row) => row.turn_id === incoming.scope.turnId
      )!;
      const beforeEffects = f.effects.length;
      const residentLifecycle = readTestEvidence(coreDb, (sqlite) =>
        sqlite
          .prepare(
            'SELECT lifecycle_state, health_state, drain_state, cleanup_state FROM sandbox_runtime_records'
          )
          .get()
      );
      const failure = new Error('Cleanup failed before dispatch.');
      const injection =
        path === 'cleanup'
          ? vi.spyOn(native, 'createCleanupRecoveryResult').mockImplementation(() => {
              throw failure;
            })
          : vi.spyOn(native, 'deleteSandbox').mockRejectedValue(failure);
      try {
        if (path === 'eviction') {
          const materialization = backend.materialize(incoming, {
            sandboxBindingRef: factoryPackageBinding(coreDb, incoming),
            workspaceRoots: [],
          });
          await expect(materialization).rejects.toBeInstanceOf(
            WorkerGovernanceCapacityUnavailableError
          );
        }
        attempts.closeSchedulerExecutionAttemptWithoutEffects(coreDb, {
          attemptId: String(own.attempt_id),
          cause: 'turn-start-failed',
          noOutstandingEffects: true,
        });
        if (path === 'cleanup')
          await backend.cleanupSession(await backend.planSession(incoming)).catch((error) => {
            expect(error).toBe(failure);
          });
        if (path === 'eviction') expect(injection).toHaveBeenCalledOnce();
        expect(
          f.effects
            .slice(beforeEffects)
            .filter((effect) => effect.kind === 'bridge.close' || effect.kind === 'sandbox.delete')
        ).toEqual([]);
        expect(
          readTestEvidence(coreDb, (sqlite) =>
            sqlite
              .prepare(
                'SELECT lifecycle_state, health_state, drain_state, cleanup_state FROM sandbox_runtime_records'
              )
              .get()
          )
        ).toEqual(residentLifecycle);
        expect(
          readTestEvidence(coreDb, (sqlite) =>
            sqlite
              .prepare('SELECT lifecycle_state, drain_state FROM harness_instance_records')
              .get()
          )
        ).toEqual({ lifecycle_state: 'open', drain_state: 'accepting' });
        expect(store.getTurnById(sibling.id)).toEqual(sibling);
        expect(
          attempts.requireSchedulerExecutionAttempt(coreDb, String(own.attempt_id))
        ).toMatchObject({
          phase: 'closed',
          disposition: 'not_accepted',
          operationId: null,
          terminalCause: 'turn-start-failed',
        });
      } finally {
        injection.mockRestore();
      }
    }
  );

  /** Proves the real idle result handoff with either an unfinished or an ended unknown original. */
  async function _assertIdleResultConsumption(
    originalOutcome: 'intent' | 'unknown',
    resultCase: 'deleted' | 'effect-failed' = 'deleted',
    freezeBeforeResult = false,
    closeNativeBeforeReplay = false,
    inspectBeforeRetirement = false
  ) {
    let workspaceRef: ExecutionJournalRef | undefined;
    const baseLabel =
      originalOutcome === 'unknown'
        ? 'bridge_unknown_late_result'
        : 'bridge_closed_delete_refused_live';
    const label = `${baseLabel}${
      resultCase === 'effect-failed'
        ? '_effect_failed'
        : freezeBeforeResult
          ? '_frozen'
          : closeNativeBeforeReplay
            ? '_native_closed'
            : inspectBeforeRetirement
              ? '_detached_inspection'
              : ''
    }`;
    const attemptId = testEntityId('attempt', `lease_${label}`);
    // This case needs an actually closed Worker Turn root, beyond the backend-only idle fixture.
    const coreDb = await createFactoryCoreDb();
    const dataRoot = coreDb.dataRoot;
    const ownerUserId = ensureLocalUser(coreDb);
    const store = await createDemoStore({ dataRoot });
    const journalScopes: { kind: string; phase: string; status: string }[] = [];
    const journalRequests = new Map<number, string>();
    const journalInputs: Array<{
      kind: 'idle-intent';
      intentJson: string;
      processWitness: string;
    }> = [];
    const observeJournalScope = (kind: string, phase: string) => {
      const cut = getControlStoreWorkerClient().tryFreezeWorkspace(
        dataRoot,
        DEMO_WORKSPACE_ID,
        () => []
      );
      journalScopes.push({ kind, phase, status: cut.status });
      if (cut.status === 'frozen') cut.release();
    };
    const postJournal = NativeWorker.prototype.postMessage;
    const journalPosts = vi
      .spyOn(NativeWorker.prototype, 'postMessage')
      .mockImplementation(function (
        this: NativeWorker,
        ...args: Parameters<NativeWorker['postMessage']>
      ) {
        const message = controlWorkerRequest(args[0]);
        if (message?.operation === 'core-journal' && message.input.kind.startsWith('idle-')) {
          journalRequests.set(message.id, message.input.kind);
          if (message.input.kind === 'idle-intent') {
            journalInputs.push(structuredClone(message.input));
          }
          observeJournalScope(message.input.kind, 'post');
        }
        return Reflect.apply(postJournal, this, args);
      });
    const postPrivateResult = MessagePort.prototype.postMessage;
    const privateResultPosts = vi
      .spyOn(MessagePort.prototype, 'postMessage')
      .mockImplementation(function (
        this: MessagePort,
        ...args: Parameters<MessagePort['postMessage']>
      ) {
        const message = controlWorkerRequest(args[0]);
        if (
          message &&
          typeof message === 'object' &&
          'operation' in message &&
          message.operation === 'core-journal' &&
          'input' in message &&
          message.input &&
          typeof message.input === 'object' &&
          'kind' in message.input &&
          message.input.kind === 'idle-delete-result' &&
          'id' in message &&
          typeof message.id === 'number'
        ) {
          journalRequests.set(message.id, message.input.kind);
          observeJournalScope(message.input.kind, 'post');
        }
        return Reflect.apply(postPrivateResult, this, args);
      });
    const emitJournal = NativeWorker.prototype.emit;
    const journalAcks = vi.spyOn(NativeWorker.prototype, 'emit').mockImplementation(function (
      this: NativeWorker,
      event,
      ...args
    ) {
      const reply = controlWorkerReply(args[0]);
      if (event === 'message' && reply?.status === 'ok' && reply.operation === 'core-journal') {
        const kind = journalRequests.get(reply.id);
        if (kind) observeJournalScope(kind, 'ack');
      }
      return emitJournal.call(this, event, ...args);
    });
    // A setup failure before the case's `finally` must not leave these prototype spies for later cases.
    onTestFinished(() => {
      journalPosts.mockRestore();
      privateResultPosts.mockRestore();
      journalAcks.mockRestore();
    });
    recordWorkspaceOwnerMembership({ coreDb, ownerUserId, workspaceId: DEMO_WORKSPACE_ID });
    const manifest = createTestAgentSetup({
      imageRef: `sha256:${'a'.repeat(64)}`,
      requiredCapabilities: ['trusted-worker-inference-relay'],
    }).manifest;
    const options = {
      readRuntimeConfig: () =>
        createInMemoryRuntimeConfigSnapshot({
          ...loadRuntimeConfig(dataRoot),
          agentManifests: [manifest],
          gatewayConfig: createTestGatewayConfig(),
          providerRegistry: new ProviderRegistry([
            {
              id: 'agent-openrouter',
              displayName: 'Idle cleanup fixture',
              kind: 'local',
              models: ['openai/gpt-5.2'],
            },
          ]),
        }),
    };
    const nativeFixture = await createNativeTaskAdmissionFixture(coreDb, store, options);
    const entry = await createTestQueueEntry(coreDb, {
      backendId: 'nanohost',
      queueEntryId: `queue:${attemptId}`,
      requestId: testEntityId('tu', `request_${label}`).slice(3),
      requestedAgentId: manifest.id,
      workspaceId: DEMO_WORKSPACE_ID,
      threadId: DEMO_THREAD_ID,
      turnId: testEntityId('tu', `turn_${label}`),
      text: 'Complete the original resident Turn',
      triggerActor: { kind: 'user', id: ownerUserId },
    });
    // Preserve the fixture's journal registration while observing acknowledged owner output.
    const writeIntent = vi
      .mocked(store.writeWorkspaceExecutionJournalIntent)
      .getMockImplementation();
    if (!writeIntent) throw new Error('Native admission has no real journal observer.');
    const prepared = vi
      .spyOn(store, 'writeWorkspaceExecutionJournalIntent')
      .mockImplementation(async (...args) => {
        const invocation = await writeIntent(...args);
        if (args[1].execution.workId === entry.turnId) workspaceRef = invocation.ref.execution;
        return invocation;
      });
    await publishFactoryAdmission(store, entry);
    const launchId = testEntityId('launch', `as_${label}`);
    const admitted = await nativeFixture.admitTurn(entry, {
      attemptId,
      launchId,
      candidateLaunchId: launchId,
    });
    onTestFinished(async () => {
      await admitted.cleanup();
      await nativeFixture.restore();
    });
    await admitted.complete();
    const f = {
      coreDb,
      runtime: nativeFixture.runtime,
      backend: nativeFixture.executor.executionBackend as WorkerGovernanceBackend,
      environmentPackage: admitted.pkg,
    };
    prepared.mockRestore();
    if (!workspaceRef) throw new Error('Resident fixture has no admitted Workspace journal.');
    const historicalRef = workspaceRef;
    const pkg = f.environmentPackage;
    const anchor = (await readAdmittedBackendSession(f.coreDb, attemptId))!;
    const target = (await readAdmittedNanoHostNamed(f.coreDb, 'nanohost.runtime-target', {
      targetId: anchor.runtimeTargetId,
    }))!;
    let nativeStorage: Awaited<ReturnType<typeof openAdmittedTestNanoHost>> | undefined;
    if (originalOutcome === 'intent') {
      expect(target).toMatchObject({
        deploymentId: readDataRootLayoutMarker(dataRoot).deploymentId,
        physicalEpoch: anchor.originPhysicalEpoch,
        ready: true,
      });
      nativeStorage = {
        state: 'ready',
        owner: 'nanohost',
        value: currentAdmittedTestNanoHostStorage(coreDb)!,
      };
    }
    const native = f.backend as unknown as {
      sessionDispatch: NanoHostSessionDispatch;
      evictIncompatibleIdleSandbox(
        pkg: AgentEnvironmentPackage,
        admissionAttemptId: string,
        force: boolean
      ): Promise<unknown>;
    };
    const readHistorical = async () => {
      const db = openWorkspaceDb(f.coreDb.dataRoot, pkg.scope.workspaceId);
      try {
        const reader = createExecutionStepJournalReader(db, historicalRef.owner);
        return {
          root: await reader.readExecution(historicalRef),
          steps: await reader.readEndedSteps(historicalRef),
        };
      } finally {
        db.sqlite.close();
      }
    };
    const historical = await readHistorical();
    const originalTurn = store.getTurnById(pkg.scope.turnId);
    expect(originalTurn.status).toBe('completed');
    const originalAttempt = attempts.requireSchedulerExecutionAttempt(f.coreDb, attemptId);
    let currentDb = f.coreDb;
    let runtime = f.runtime;
    let recoveryBackend: WorkerGovernanceBackend = f.backend;
    const authority = createNanoHostTransportSessionAuthority();
    let dispatch = createNanoHostSessionDispatch({
      coreDb: f.coreDb,
      sessionAuthority: authority,
    });
    // Unknown-original recovery uses the same real result receiver as bridge effects.
    native.sessionDispatch.expectResultOnly = (...args) => dispatch.expectResultOnly!(...args);
    // Select only actual committed originals by the public physical request identity.
    const originalRef = (
      db: ReturnType<typeof openCoreDb>,
      request: NanoHostSessionEffectRequest
    ) => {
      const matches = db.sqlite
        .prepare(`SELECT execution_id, step_id
        FROM control_execution_steps
        WHERE json_extract(invocation_json, '$.carriage.requestId') = ?
          AND json_extract(control_json, '$.definitionVersion') = 'core-idle-cleanup/v1'
          AND json_extract(control_json, '$.kind') <> 'consume-receipt'`)
        .all(request.requestId) as { execution_id: string; step_id: string }[];
      expect(matches).toHaveLength(1);
      return {
        execution: { owner: { kind: 'server' as const }, executionId: matches[0]!.execution_id },
        stepId: matches[0]!.step_id,
      };
    };
    const readIdleDeleteConsumption = (
      db: ReturnType<typeof openCoreDb>,
      request: NanoHostSessionEffectRequest
    ) => {
      const ref = originalRef(db, request);
      const rows = db.sqlite
        .prepare(`SELECT execution_id AS executionId, step_id AS stepId,
            invocation_json AS invocationJson
          FROM control_execution_steps
          WHERE inspected_execution_id = ? AND inspected_step_id = ?
            AND state = 'completed'
            AND json_extract(control_json, '$.kind') = 'consume-receipt'
          ORDER BY ordinal`)
        .all(ref.execution.executionId, ref.stepId) as Array<{
        executionId: string;
        stepId: string;
        invocationJson: string;
      }>;
      expect(rows).toHaveLength(1);
      return {
        ref: rows[0]!,
        invocation: JSON.parse(rows[0]!.invocationJson) as {
          carriage: {
            idleDeleteReceipt?: {
              observer: {
                connectionGeneration: number;
                deploymentId: string;
                identityId: string;
                physicalEpoch: string;
                targetId: string;
              };
              result: Record<string, unknown>;
            };
          };
        },
      };
    };
    let expectedDeleteRequest: NanoHostSessionEffectRequest | undefined;
    let bridgeRef: ExecutionInvocation['ref'] | undefined;
    let bridgeRequest: NanoHostSessionEffectRequest | undefined;
    let deleteRequest: NanoHostSessionEffectRequest | undefined;
    let idleWriter: ReturnType<typeof getWorkerStorageBindingForSandbox> | null = null;
    const queued = Promise.withResolvers<void>();
    const pendingAbort = new AbortController();
    const recoveryAbort = new AbortController();
    const outsideEffect = native.sessionDispatch.effect.bind(native.sessionDispatch);
    const effect = vi.spyOn(native.sessionDispatch, 'effect').mockImplementation((...args) => {
      const request = (args[1] ?? args[0]) as NanoHostSessionEffectRequest;
      if (request.kind !== 'bridge.close') return outsideEffect(request);
      bridgeRequest = request;
      bridgeRef = originalRef(currentDb, request);
      expectedDeleteRequest = createNanoHostEffectRequest(anchor, attemptId, 'sandbox.delete', {
        attemptId,
        sandboxId: request.input.sandboxId,
      });
      // Normal Sandbox Drain And End requires durable exclusion before bridge contact.
      expect(
        readTestEvidence(currentDb, (sqlite) =>
          sqlite
            .prepare(
              'SELECT drain_state FROM sandbox_runtime_records WHERE sandbox_binding_ref = ?'
            )
            .get(anchor.sandboxBindingRef)
        )
      ).toEqual({ drain_state: 'draining' });
      expect(
        readTestEvidence(currentDb, (sqlite) =>
          sqlite
            .prepare(
              `SELECT h.drain_state FROM harness_instance_records h
         JOIN sandbox_runtime_records s ON s.sandbox_runtime_id = h.sandbox_runtime_id
         WHERE s.sandbox_binding_ref = ?`
            )
            .all(anchor.sandboxBindingRef)
        )
      ).toEqual([{ drain_state: 'draining' }]);
      const pending = dispatch.effect({
        ...request,
        signal: request.signal
          ? AbortSignal.any([request.signal, pendingAbort.signal])
          : pendingAbort.signal,
      });
      queued.resolve();
      return pending;
    });
    // Read only actual owner output; neither a definition name nor a journal row is fabricated.
    const readCleanup = async (db: ReturnType<typeof openCoreDb>) => {
      const reader = createExecutionStepJournalReader(db, { kind: 'server' });
      const bridge = await reader.readInvocation(originalRef(db, bridgeRequest!));
      expect(bridge, 'bridge result has no durable Core invocation').toBeDefined();
      const ref = bridge!.ref.execution;
      const ended = await reader.readEndedSteps(ref);
      expect(bridge!.state).toBe(originalOutcome === 'unknown' ? 'unknown' : 'completed');
      expect(bridge!.carriage.operation).toBe('bridge.close');
      expect(bridge!.control.target?.targetId).toBe(anchor.runtimeTargetId);
      const lineage = JSON.stringify(bridge, (_key, value) =>
        typeof value === 'bigint' ? value.toString() : value
      );
      expect(lineage).toContain(anchor.originPhysicalEpoch);
      expect(lineage).toContain(anchor.sandboxBindingRef);
      const consumed = ended.find(
        (entry) => entry.control.kind === 'consume-receipt' && entry.state === 'completed'
      );
      expect(consumed, 'bridge outcome has no durable consume step').toBeDefined();
      if (originalOutcome === 'unknown') expect(bridge!.control.outputRefs).toEqual([]);
      else expect(bridge!.control.outputRefs.length).toBeGreaterThan(0);
      const root = await reader.readExecution(ref);
      expect(root.workId).not.toBe(pkg.scope.turnId);
      expect(ref).not.toEqual(historicalRef);
      return { bridge, consumed, root, ended };
    };
    let beforeAck: Awaited<ReturnType<typeof readCleanup>> | undefined;
    let failureBeforeAck: { receiptCount: number; state: string } | undefined;
    let routeError: Error | undefined;
    const path = '/api/nanohost/transport/effects/bridge.close';
    // Rebind the ordinary routes to each cold Core and its real receiver.
    const routes = () => {
      const app = new Hono<{ Variables: AuthVariables }>();
      app.onError((error, context) => {
        routeError = error;
        return context.body(null, 500);
      });
      app.use(`${path}/result`, async (context, next) => {
        await next();
        // Hono has not returned the response to the native H2 listener yet.
        if (context.res.status === 204) beforeAck = await readCleanup(currentDb);
      });
      app.use('/api/nanohost/transport/effects/sandbox.delete/result', async (context, next) => {
        await next();
        if (context.res.status !== 204) return;
        const reader = createExecutionStepJournalReader(currentDb, { kind: 'server' });
        const invocation = await reader.readInvocation(originalRef(currentDb, deleteRequest!));
        if (resultCase === 'effect-failed') {
          const receiptCount = currentDb.sqlite
            .prepare(`SELECT COUNT(*) AS total FROM control_execution_steps
              WHERE inspected_execution_id = ? AND inspected_step_id = ?
                AND state = 'completed'
                AND json_extract(control_json, '$.kind') = 'consume-receipt'`)
            .get(invocation.ref.execution.executionId, invocation.ref.stepId) as {
            total: number;
          };
          failureBeforeAck = { receiptCount: receiptCount.total, state: invocation.state };
          return;
        }
        expect(invocation.state).toBe('completed');
        expect(invocation.carriage.requestId).toBe(deleteRequest!.requestId);
        const linked = await reader.readLinkedInspections(invocation.ref);
        expect(
          linked.some(
            ({ inspection }) =>
              inspection.state === 'completed' &&
              inspection.control.kind === 'consume-receipt' &&
              inspection.control.operationId === deleteRequest!.requestId &&
              inspection.control.inputRefs[0] === invocation.control.outputRefs[0]
          )
        ).toBe(true);
        const receipt = readIdleDeleteConsumption(currentDb, deleteRequest!).invocation.carriage
          .idleDeleteReceipt;
        expect(receipt).toEqual({
          observer: {
            connectionGeneration: target.connectionGeneration,
            deploymentId: target.deploymentId,
            identityId: target.identityId,
            physicalEpoch: anchor.originPhysicalEpoch,
            targetId: target.targetId,
          },
          result: {
            requestId: deleteRequest!.requestId,
            ...stockExactStopProof(deleteRequest!.input, anchor.originPhysicalEpoch),
            ...(idleWriter && {
              writerObservation: {
                state: 'detached',
                storageRef: idleWriter.storageRef,
                scopeDigest: idleWriter.scopeDigest,
                attachmentGeneration: idleWriter.attachmentGeneration,
              },
            }),
          },
        });
      });
      registerNanoHostSessionSemanticRoutes({
        releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
        app,
        coreDb: currentDb,
        dispatch,
        nanoHostConfig: target,
        ...(nativeStorage ? { nativeStorage } : {}),
      });
      registerNanoHostSessionEffectRoutes({ app, dispatch });
      return getRequestListener(app.fetch);
    };
    let listener = routes();
    const maintain = () =>
      runNanoHostAttemptRecoveryMaintenance(currentDb, {
        executionBackend: recoveryBackend,
        store,
        cleanupBackendSession: runtime.cleanupBackendSession,
        reconcileExecutions: () => runtime.executionReconciler.runOnce(),
        prepareBackendCleanup: runtime.prepareBackendCleanup,
        restoreBackendSession: runtime.restoreBackendSession,
        reconcileAcceptedFinalStatus: runtime.reconcileAcceptedFinalStatus,
        projectRecoveredTurn: async () => {
          throw new Error('Idle cleanup must not publish another historical Turn outcome.');
        },
      });
    let physical: object | undefined;
    let connectionGeneration = target.connectionGeneration;
    const server = createHttp2Server(async (request, response) => {
      const acceptedPhysical = readNanoHostPhysicalConnectionContext(request)!;
      if (physical !== acceptedPhysical) {
        physical = acceptedPhysical;
        authority.admit({
          identityId: target.identityId,
          connectionGeneration,
          physicalConnection: physical,
        });
        await dispatch.readiness!(
          physical,
          Buffer.from(
            JSON.stringify({
              physicalEpoch: anchor.originPhysicalEpoch,
              receiptStoreId: TEST_CREATE_RECEIPT_STORE_ID,
            })
          ),
          admittedReadinessTarget({ ...target, coreDb: f.coreDb })
        );
      }
      void listener(request, response);
    });
    let client: ReturnType<typeof connectHttp2> | undefined;
    let cold: ReturnType<typeof openCoreDb> | undefined;
    let closing: Promise<unknown> | undefined;
    let maintenance: ReturnType<typeof startSchedulerAttemptMaintenanceService> | undefined;
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string')
        throw new Error('Missing idle cleanup test address.');
      client = connectHttp2(`http://127.0.0.1:${address.port}`);
      const post = async (route: string, body: unknown) => {
        const stream = client!.request({
          ':method': 'POST',
          ':path': route,
          'content-type': 'application/json',
        });
        const headers = once(stream, 'response');
        stream.end(JSON.stringify(body));
        const [received] = await headers;
        const chunks: Buffer[] = [];
        for await (const chunk of stream) chunks.push(Buffer.from(chunk));
        return { status: received[':status'], body: Buffer.concat(chunks).toString() };
      };
      // The fixture target has a distinct identity; admit its actual native readiness selector.
      expect((await post('/fixture/readiness', {})).status).toBe(404);
      const expectedBridge = createNanoHostEffectRequest(anchor, attemptId, 'bridge.close', {
        attemptId,
        sandboxId: nanoHostSandboxIdFromBackendSessionId(anchor.backendSessionId),
      });
      const successor = await admitFactoryRetirementSuccessor(coreDb, store, pkg, `${label}_next`);
      const intentAck = await heldCoreIdleCommit('intent', expectedBridge.requestId!, () =>
        native.evictIncompatibleIdleSandbox(
          successor.environmentPackage,
          successor.admissionAttemptId,
          true
        )
      );
      closing = intentAck.result;
      try {
        // Intent exists durably, but its real native FULL reply still gates Host contact.
        expect(bridgeRequest).toBeUndefined();
        const committed = await createExecutionStepJournalReader(currentDb, {
          kind: 'server',
        }).readInvocation(originalRef(currentDb, expectedBridge));
        expect(committed.state).toBe('intent');
        expect(intentAck.completed()).toBe(false);
        expect(await recoveryBackend.inspectMaterializationCapacity?.(pkg)).toBe(
          'capacity-saturated'
        );
        expect(await readHistorical()).toEqual(historical);
        expect(store.getTurnById(pkg.scope.turnId)).toEqual(originalTurn);
        expect(attempts.requireSchedulerExecutionAttempt(currentDb, attemptId)).toEqual(
          originalAttempt
        );
      } finally {
        releaseCommit();
      }
      void closing.catch(() => undefined);
      await Promise.race([
        queued.promise,
        closing.then(() => {
          throw new Error('Idle cleanup completed without bridge contact.');
        }),
      ]);
      const command = await post(path, {});
      expect(command.status).toBe(200);
      expect(JSON.parse(command.body).requestId).toBe(bridgeRequest!.requestId);
      expect(bridgeRef).toBeDefined();
      const unfinished = await createExecutionStepJournalReader(currentDb, {
        kind: 'server',
      }).readInvocation(bridgeRef!);
      expect(unfinished.state).toBe('intent');
      expect(unfinished.control.outputRefs).toEqual([]);
      expect(historical.root.phase).toBe('closed');
      expect(originalAttempt.phase).toBe('closed');
      // Deliberate post-setup refusal on the actual Worker INSERT, before any delete contact.
      expect(expectedDeleteRequest).toBeDefined();
      currentDb.sqlite.exec(`CREATE TRIGGER reject_idle_delete_intent
        BEFORE INSERT ON control_execution_steps
        WHEN json_extract(NEW.invocation_json, '$.carriage.operation') = 'sandbox.delete'
          AND json_extract(NEW.invocation_json, '$.carriage.requestId') = '${expectedDeleteRequest!.requestId}'
          AND json_extract(NEW.control_json, '$.definitionVersion') = 'core-idle-cleanup/v1'
        BEGIN SELECT RAISE(ABORT, 'injected idle delete intent refusal'); END`);

      const settlementBytes = () => ({
        roots: currentDb.sqlite
          .prepare('SELECT * FROM control_executions WHERE id = ?')
          .all(bridgeRef!.execution.executionId),
        steps: currentDb.sqlite
          .prepare(`SELECT * FROM control_execution_steps
          WHERE execution_id = ? ORDER BY ordinal`)
          .all(bridgeRef!.execution.executionId),
      });
      const liveResultOnly = vi.spyOn(dispatch, 'expectResultOnly');
      const liveEffects = vi.spyOn(dispatch, 'effect');
      onTestFinished(() => {
        liveResultOnly.mockRestore();
        liveEffects.mockRestore();
      });
      if (originalOutcome === 'unknown') {
        // DX Unknown command/result: the live real producer must end its accepted wait unknown.
        pendingAbort.abort();
        await expect(closing).rejects.toThrow(
          'NanoHost original effect allowance ended; outcome requires inspection.'
        );
      }
      const unknownSnapshot =
        originalOutcome === 'unknown'
          ? {
              bytes: settlementBytes(),
              invocation: await createExecutionStepJournalReader(currentDb, {
                kind: 'server',
              }).readInvocation(bridgeRef!),
              ended: await createExecutionStepJournalReader(currentDb, {
                kind: 'server',
              }).readEndedSteps(bridgeRef!.execution),
              root: await createExecutionStepJournalReader(currentDb, {
                kind: 'server',
              }).readExecution(bridgeRef!.execution),
            }
          : undefined;
      if (unknownSnapshot) {
        expect(unknownSnapshot.invocation.state).toBe('unknown');
        expect(unknownSnapshot.invocation.control.outputRefs).toEqual([]);
        expect(unknownSnapshot.ended).toHaveLength(1);
        expect(unknownSnapshot.ended[0]!.span.status.code).toBe('ERROR');
        expect(unknownSnapshot.ended[0]!.span.endTimeUnixNano).toBeGreaterThan(0n);
        expect(unknownSnapshot.root.phase).toBe('closing');
        expect(unknownSnapshot.root.terminalCause).toBe('idle-unknown');
        expect(unknownSnapshot.root.exclusionRefs.length).toBeGreaterThan(0);
        expect(unknownSnapshot.bytes.steps).toHaveLength(1);
      }
      if (unknownSnapshot) {
        // DX373: observe the real live backend/reconciler handoff before cold reopening can hide it.
        await expect(runtime.executionReconciler.runOnce()).resolves.toBeUndefined();
        expect(liveResultOnly).toHaveBeenCalledTimes(1);
        expect(
          liveResultOnly.mock.calls[0]![0].map(({ kind, requestId, originPhysicalEpoch }) => ({
            kind,
            requestId,
            originPhysicalEpoch,
          }))
        ).toEqual([
          {
            kind: 'bridge.close',
            requestId: bridgeRequest!.requestId,
            originPhysicalEpoch: anchor.originPhysicalEpoch,
          },
        ]);
        expect(liveEffects).not.toHaveBeenCalled();
        expect(await dispatch.poll(physical!, 'bridge.close')).toBeNull();
        expect(settlementBytes()).toStrictEqual(unknownSnapshot.bytes);
        expect(journalOwners.hasIdleCleanupExecution(currentDb, anchor)).toBe(true);
        expect(await recoveryBackend.inspectMaterializationCapacity?.(pkg)).toBe(
          'capacity-saturated'
        );
        expect(await readHistorical()).toEqual(historical);
        expect(store.getTurnById(pkg.scope.turnId)).toEqual(originalTurn);
        expect(attempts.requireSchedulerExecutionAttempt(currentDb, attemptId)).toEqual(
          originalAttempt
        );
        // Fail the live original consumer's real native transaction. Its retained slot must survive.
        currentDb.sqlite.exec(`CREATE TRIGGER reject_live_idle_bridge_consumption
          BEFORE UPDATE ON control_execution_steps
          WHEN json_extract(NEW.control_json, '$.kind') = 'consume-receipt'
            AND json_extract(NEW.invocation_json, '$.carriage.requestId') = '${bridgeRequest!.requestId}'
          BEGIN SELECT RAISE(ABORT, 'injected live idle bridge consumption refusal'); END`);
        try {
          await expect(
            dispatch.result(physical!, 'bridge.close', {
              requestId: bridgeRequest!.requestId,
              sandboxId: bridgeRequest!.input.sandboxId,
              state: 'closed',
            })
          ).rejects.toMatchObject({
            name: ControlStoreWorkerError.name,
            code: 'constraint',
            commit: 'not-committed',
          });
          expect(settlementBytes()).toStrictEqual(unknownSnapshot.bytes);
          expect(beforeAck).toBeUndefined();
          expect(liveEffects).not.toHaveBeenCalled();
          expect(await dispatch.poll(physical!, 'bridge.close')).toBeNull();
        } finally {
          currentDb.sqlite.exec('DROP TRIGGER reject_live_idle_bridge_consumption');
        }
      }
      // The original variant cuts before abort; the unknown variant joins live result-only ownership.
      await runtime.executionReconciler.stop();
      liveResultOnly.mockRestore();
      liveEffects.mockRestore();
      await nativeFixture.restore();
      await shutdownControlStoreWorkerClient();
      currentDb.sqlite.close();
      pendingAbort.abort();
      await closing.catch(() => undefined);
      effect.mockRestore();
      cold = openCoreDb(f.coreDb.dataRoot);
      currentDb = cold;
      nativeStorage = await openAdmittedTestNanoHost(currentDb);
      dispatch = createNanoHostSessionDispatch({ coreDb: currentDb, sessionAuthority: authority });
      runtime = createConfiguredWorkerLifecycleRuntime({
        releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
        coreDb: currentDb,
        store,
        ...options,
        env: {},
        nanoHostSessionDispatch: dispatch,
        workerControlGateway: new WorkerControlGateway(),
      });
      recoveryBackend = (runtime.turnExecutor as WorkerGovernanceTurnExecutor).executionBackend;
      listener = routes();
      await dispatch.readiness!(
        physical!,
        Buffer.from(
          JSON.stringify({
            physicalEpoch: anchor.originPhysicalEpoch,
            receiptStoreId: TEST_CREATE_RECEIPT_STORE_ID,
          })
        ),
        admittedReadinessTarget({ ...target, coreDb: currentDb })
      );
      const waitingEffects = vi.spyOn(dispatch, 'effect');
      const resultOnly = vi.spyOn(dispatch, 'expectResultOnly');
      onTestFinished(() => {
        waitingEffects.mockRestore();
        resultOnly.mockRestore();
      });
      const awaitingResult = unknownSnapshot?.invocation ?? unfinished;
      if (unknownSnapshot) expect(settlementBytes()).toStrictEqual(unknownSnapshot.bytes);
      const checkpoints = vi.fn(async () => {});
      maintenance = startSchedulerAttemptMaintenanceService({
        intervalMs: 30_000,
        runRecoveryMaintenance: { scheduler: async () => {}, native: maintain, checkpoints },
        setInterval: () => 'idle-result-only-test',
        clearInterval: () => {},
      });
      for (let pass = 0; pass < (unknownSnapshot ? 1 : 2); pass += 1) {
        await maintenance.runOnce();
        expect(checkpoints).toHaveBeenCalledTimes(pass + 1);
        expect(waitingEffects).not.toHaveBeenCalled();
        const stillWaiting = await createExecutionStepJournalReader(currentDb, {
          kind: 'server',
        }).readInvocation(bridgeRef!);
        expect(stillWaiting).toEqual({ ...awaitingResult, remainingMs: expect.any(Number) });
        expect(stillWaiting.remainingMs).toBeLessThanOrEqual(awaitingResult.remainingMs);
        // DX Physical Receipt Consumption: unfinished ownership cannot become orphan cleanup.
        expect(journalOwners.hasIdleCleanupExecution(currentDb, anchor)).toBe(true);
        expect(await readHistorical()).toEqual(historical);
        expect(store.getTurnById(pkg.scope.turnId)).toEqual(originalTurn);
        expect(await recoveryBackend.inspectMaterializationCapacity?.(pkg)).toBe(
          'capacity-saturated'
        );
      }
      await maintenance.stop();
      expect(resultOnly).toHaveBeenCalledTimes(1);
      expect(
        resultOnly.mock.calls[0]![0].map(({ kind, requestId, originPhysicalEpoch }) => ({
          kind,
          requestId,
          originPhysicalEpoch,
        }))
      ).toEqual([
        {
          kind: 'bridge.close',
          requestId: bridgeRequest!.requestId,
          originPhysicalEpoch: anchor.originPhysicalEpoch,
        },
      ]);
      const result = {
        requestId: bridgeRequest!.requestId,
        sandboxId: bridgeRequest!.input.sandboxId,
        state: 'closed',
      };
      const originalSettlement = settlementBytes();
      // Fail the final consumption update after the original outcome and consumption INSERT.
      currentDb.sqlite.exec(`CREATE TRIGGER reject_idle_bridge_consumption
        BEFORE UPDATE ON control_execution_steps
        WHEN json_extract(NEW.control_json, '$.kind') = 'consume-receipt'
          AND json_extract(NEW.invocation_json, '$.carriage.requestId') = '${bridgeRequest!.requestId}'
        BEGIN SELECT RAISE(ABORT, 'injected idle bridge consumption refusal'); END`);
      currentDb.sqlite.pragma('query_only = ON');
      try {
        await expect(dispatch.result(physical!, 'bridge.close', result)).rejects.toMatchObject({
          name: ControlStoreWorkerError.name,
          code: 'constraint',
          commit: 'not-committed',
        });
        const refused = await post(`${path}/result`, result);
        expect(refused.status).toBeGreaterThanOrEqual(400);
        expect(refused.status).toBeLessThan(600);
        expect(beforeAck).toBeUndefined();
        expect(settlementBytes()).toStrictEqual(originalSettlement);
        expect(
          await createExecutionStepJournalReader(currentDb, { kind: 'server' }).readInvocation(
            bridgeRef!
          )
        ).toEqual({ ...awaitingResult, remainingMs: expect.any(Number) });
        expect(waitingEffects).not.toHaveBeenCalled();
        expect(journalOwners.hasIdleCleanupExecution(currentDb, anchor)).toBe(true);
        expect(await recoveryBackend.inspectMaterializationCapacity?.(pkg)).toBe(
          'capacity-saturated'
        );
        expect(await readHistorical()).toEqual(historical);
        expect(store.getTurnById(pkg.scope.turnId)).toEqual(originalTurn);
        expect(attempts.requireSchedulerExecutionAttempt(currentDb, attemptId)).toEqual(
          originalAttempt
        );
      } finally {
        currentDb.sqlite.pragma('query_only = OFF');
        currentDb.sqlite.exec('DROP TRIGGER reject_idle_bridge_consumption');
      }
      let resultReleased = false;
      const originalResultWait = resultOnly.mock.results[0]!;
      if (originalResultWait.type !== 'return') throw new Error('Missing real result-only wait.');
      void originalResultWait.value.then(
        () => {
          resultReleased = true;
        },
        () => {}
      );
      let ack: Awaited<ReturnType<typeof post>>;
      currentDb.sqlite.pragma('query_only = ON');
      try {
        const settlementAck = await heldCoreIdleCommit(
          unknownSnapshot ? 'late-settlement' : 'settlement',
          bridgeRequest!.requestId!,
          () => post(`${path}/result`, result)
        );
        try {
          // The exact tuple is committed, but neither HTTP ACK nor dependent work may publish.
          expect((await readCleanup(currentDb)).bridge.state).toBe(
            unknownSnapshot ? 'unknown' : 'completed'
          );
          if (unknownSnapshot)
            expect(settlementBytes().steps[0]).toStrictEqual(unknownSnapshot.bytes.steps[0]);
          expect(settlementAck.completed()).toBe(false);
          expect(resultReleased).toBe(false);
          expect(beforeAck).toBeUndefined();
          expect(
            currentDb.sqlite
              .prepare('SELECT 1 FROM control_executions WHERE work_id = ?')
              .get(expectedDeleteRequest!.requestId)
          ).toBeUndefined();
          expect(waitingEffects).not.toHaveBeenCalled();
          expect(
            readTestEvidence(currentDb, (sqlite) =>
              sqlite
                .prepare(`SELECT 1 FROM sandbox_runtime_records
            WHERE sandbox_binding_ref = ?`)
                .get(anchor.sandboxBindingRef)
            )
          ).toBeDefined();
          expect(await recoveryBackend.inspectMaterializationCapacity?.(pkg)).toBe(
            'capacity-saturated'
          );
          expect(await readHistorical()).toEqual(historical);
          expect(store.getTurnById(pkg.scope.turnId)).toEqual(originalTurn);
          expect(attempts.requireSchedulerExecutionAttempt(currentDb, attemptId)).toEqual(
            originalAttempt
          );
        } finally {
          releaseCommit();
        }
        ack = await settlementAck.result;
      } finally {
        releaseCommit();
        currentDb.sqlite.pragma('query_only = OFF');
      }
      if (routeError) throw routeError;
      expect(ack.status).toBe(204);
      expect(resultReleased).toBe(true);
      expect(beforeAck).toBeDefined();
      expect(waitingEffects).not.toHaveBeenCalled();
      if (unknownSnapshot) {
        // DX Physical Receipt Consumption: later inspection adds evidence, never original success.
        const retained = await readCleanup(currentDb);
        const retainedBytes = settlementBytes();
        expect(retainedBytes.steps).toHaveLength(2);
        expect(retainedBytes.steps[0]).toStrictEqual(unknownSnapshot.bytes.steps[0]);
        expect(retained.bridge).toEqual(unknownSnapshot.invocation);
        expect(retained.root.phase).toBe('closing');
        expect(retained.root.terminalCause).toBe(unknownSnapshot.root.terminalCause);
        expect(retained.root.exclusionRefs).toEqual(unknownSnapshot.root.exclusionRefs);
        const linked = await createExecutionStepJournalReader(currentDb, {
          kind: 'server',
        }).readLinkedInspections(bridgeRef!);
        expect(linked).toHaveLength(1);
        expect(linked[0]!.inspection).toEqual(retained.consumed);
        expect(retained.consumed!.ref.stepId).toBe(`${bridgeRef!.stepId}:consume`);
        expect(retained.consumed!.control.operationId).toBe(bridgeRequest!.requestId);
        expect(retained.consumed!.control.inputRefs).toEqual([
          commandInputHash({ sandboxId: result.sandboxId, state: result.state }),
        ]);
        expect(retained.consumed!.control.outputRefs).toEqual(retained.consumed!.control.inputRefs);
        expect(retained.bridge).toEqual(beforeAck!.bridge);
        expect(retained.consumed).toEqual(beforeAck!.consumed);
        expect(journalOwners.hasIdleCleanupExecution(currentDb, anchor)).toBe(true);
        expect(await recoveryBackend.inspectMaterializationCapacity?.(pkg)).toBe(
          'capacity-saturated'
        );
        expect(await readHistorical()).toEqual(historical);
        expect(store.getTurnById(pkg.scope.turnId)).toEqual(originalTurn);
        expect(attempts.requireSchedulerExecutionAttempt(currentDb, attemptId)).toEqual(
          originalAttempt
        );
        await runtime.executionReconciler.stop();
        await shutdownControlStoreWorkerClient();
        waitingEffects.mockRestore();
        resultOnly.mockRestore();
        currentDb.sqlite.close();
        cold = openCoreDb(f.coreDb.dataRoot);
        currentDb = cold;
        nativeStorage = await openAdmittedTestNanoHost(currentDb);
        expect(settlementBytes()).toStrictEqual(retainedBytes);
        expect(await readCleanup(currentDb)).toEqual(retained);
        dispatch = createNanoHostSessionDispatch({
          coreDb: currentDb,
          sessionAuthority: authority,
        });
        runtime = createConfiguredWorkerLifecycleRuntime({
          releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
          coreDb: currentDb,
          store,
          ...options,
          env: {},
          nanoHostSessionDispatch: dispatch,
          workerControlGateway: new WorkerControlGateway(),
        });
        recoveryBackend = (runtime.turnExecutor as WorkerGovernanceTurnExecutor).executionBackend;
        listener = routes();
        await dispatch.readiness!(
          physical!,
          Buffer.from(
            JSON.stringify({
              physicalEpoch: anchor.originPhysicalEpoch,
              receiptStoreId: TEST_CREATE_RECEIPT_STORE_ID,
            })
          ),
          admittedReadinessTarget({ ...target, coreDb: currentDb })
        );
        const contacts = vi.spyOn(dispatch, 'effect');
        try {
          await expect(dispatch.result(physical!, 'bridge.close', result)).resolves.toBeUndefined();
          await expect(
            dispatch.result(physical!, 'bridge.close', {
              ...result,
              sandboxId: 'unrelated-resident',
            })
          ).rejects.toThrow();
          expect(settlementBytes()).toStrictEqual(retainedBytes);
          await expect(dispatch.poll(physical!, 'bridge.close')).resolves.toBeNull();
          await expect(dispatch.poll(physical!, 'sandbox.delete')).resolves.toBeNull();
          // Remove the test fault so retained uncertainty alone must prevent a new delete.
          currentDb.sqlite.exec('DROP TRIGGER reject_idle_delete_intent');
          // General maintenance can skip an already-consumed unknown; its exact public join must refuse.
          await maintain();
          await expect(
            runtime.executionReconciler.reconcileIdleCleanup({
              launchId: anchor.launchId,
              backendKind: anchor.backendKind,
              backendSessionId: anchor.backendSessionId,
              deploymentId: anchor.deploymentId,
              packageSnapshotId: anchor.packageSnapshotId,
              runtimeTargetId: anchor.runtimeTargetId,
              stagingDirectoryRef: anchor.stagingDirectoryRef,
              transientProviderInstanceId: anchor.transientProviderInstanceId,
            })
          ).rejects.toSatisfy((failure: unknown) => {
            const causes = (error: unknown, depth = 0): unknown[] =>
              error instanceof AggregateError && depth < 3 && error.errors.length <= 8
                ? error.errors.flatMap((cause) => causes(cause, depth + 1))
                : [error];
            const original = causes(failure);
            return (
              original.length > 0 &&
              original.every((error) => error instanceof NanoHostCleanupFencePendingError)
            );
          });
          expect(contacts).not.toHaveBeenCalled();
          expect(settlementBytes()).toStrictEqual(retainedBytes);
          expect(
            currentDb.sqlite
              .prepare(`SELECT 1 FROM control_execution_steps
              WHERE json_extract(invocation_json, '$.carriage.requestId') = ?`)
              .get(expectedDeleteRequest!.requestId)
          ).toBeUndefined();
          expect(
            currentDb.sqlite
              .prepare('SELECT 1 FROM control_executions WHERE work_id = ?')
              .get(expectedDeleteRequest!.requestId)
          ).toBeUndefined();
          expect(journalOwners.hasIdleCleanupExecution(currentDb, anchor)).toBe(true);
          expect(await recoveryBackend.inspectMaterializationCapacity?.(pkg)).toBe(
            'capacity-saturated'
          );
          expect(await readHistorical()).toEqual(historical);
          expect(store.getTurnById(pkg.scope.turnId)).toEqual(originalTurn);
          expect(attempts.requireSchedulerExecutionAttempt(currentDb, attemptId)).toEqual(
            originalAttempt
          );
        } finally {
          contacts.mockRestore();
        }
        return;
      }
      // The recovered result alone commits consumption. Maintenance owns subsequent delete admission.
      closing = maintain();
      void closing.catch(() => undefined);
      await expect(closing).rejects.toSatisfy((failure: unknown) => {
        // A real definite native non-commit replaces the retired Main Error identity oracle.
        const causes = (error: unknown, depth = 0): unknown[] =>
          error instanceof AggregateError && depth < 3 && error.errors.length <= 8
            ? error.errors.flatMap((cause) => causes(cause, depth + 1))
            : [error];
        const original = causes(failure);
        return (
          original.length > 0 &&
          original.every(
            (error) =>
              error instanceof ControlStoreWorkerError &&
              error.code === 'constraint' &&
              error.commit === 'not-committed'
          )
        );
      });
      expect(expectedDeleteRequest).toBeDefined();
      expect(expectedDeleteRequest!.requestId).not.toBe(bridgeRequest!.requestId);
      expect(
        currentDb.sqlite
          .prepare('SELECT 1 FROM control_executions WHERE work_id = ?')
          .get(expectedDeleteRequest!.requestId)
      ).toBeUndefined();
      expect(
        currentDb.sqlite
          .prepare(`SELECT 1 FROM control_execution_steps
          WHERE json_extract(invocation_json, '$.carriage.requestId') = ?`)
          .get(expectedDeleteRequest!.requestId)
      ).toBeUndefined();
      expect(waitingEffects).not.toHaveBeenCalled();
      expect(await recoveryBackend.inspectMaterializationCapacity?.(pkg)).toBe(
        'capacity-saturated'
      );
      const retained = await readCleanup(currentDb);
      expect(retained.root.phase).toBe('closed');
      // Exact ownership is independent of candidate discovery and CLOSED root terminality.
      expect(journalOwners.hasIdleCleanupExecution(currentDb, anchor)).toBe(true);
      expect(retained.bridge).toEqual(beforeAck!.bridge);
      expect(retained.consumed).toEqual(beforeAck!.consumed);
      expect(await readHistorical()).toEqual(historical);
      expect(store.getTurnById(pkg.scope.turnId)).toEqual(originalTurn);
      expect(attempts.requireSchedulerExecutionAttempt(currentDb, attemptId)).toEqual(
        originalAttempt
      );
      await runtime.executionReconciler.stop();
      await shutdownControlStoreWorkerClient();
      waitingEffects.mockRestore();
      resultOnly.mockRestore();
      currentDb.sqlite.close();
      cold = openCoreDb(f.coreDb.dataRoot);
      currentDb = cold;
      nativeStorage = await openAdmittedTestNanoHost(currentDb);
      expect(await readCleanup(cold)).toEqual(retained);
      expect(journalOwners.hasIdleCleanupExecution(cold, anchor)).toBe(true);
      expect(await readHistorical()).toEqual(historical);
      const reopenedCoreClient = getControlStoreWorkerClient();
      const reopened = createNanoHostSessionDispatch({ coreDb: cold, sessionAuthority: authority });
      dispatch = reopened;
      runtime = createConfiguredWorkerLifecycleRuntime({
        releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
        coreDb: currentDb,
        store,
        ...options,
        env: {},
        nanoHostSessionDispatch: dispatch,
        workerControlGateway: new WorkerControlGateway(),
      });
      recoveryBackend = (runtime.turnExecutor as WorkerGovernanceTurnExecutor).executionBackend;
      listener = routes();
      await reopened.readiness!(
        physical!,
        Buffer.from(
          JSON.stringify({
            physicalEpoch: anchor.originPhysicalEpoch,
            receiptStoreId: TEST_CREATE_RECEIPT_STORE_ID,
          })
        ),
        admittedReadinessTarget({ ...target, coreDb: cold })
      );
      await expect(reopened.result(physical!, 'bridge.close', result)).resolves.toBeUndefined();
      await expect(
        reopened.result(physical!, 'bridge.close', { ...result, sandboxId: 'unrelated-resident' })
      ).rejects.toThrow();
      expect(await readCleanup(cold)).toEqual(retained);
      await expect(reopened.poll(physical!, 'bridge.close')).resolves.toBeNull();
      await expect(reopened.poll(physical!, 'sandbox.delete')).resolves.toBeNull();
      currentDb.sqlite.exec('DROP TRIGGER reject_idle_delete_intent');
      const refusedEffects = vi.spyOn(reopened, 'effect');
      const coreClient = reopenedCoreClient;
      const coreJournal = coreClient.coreJournal.bind(coreClient);
      try {
        for (const fact of [
          'attempt-fence',
          'anchor-origin',
          'current-epoch',
          'predecessor',
        ] as const) {
          let observed = false;
          const beforeAnchor = await readAdmittedBackendSession(currentDb, attemptId);
          const { placementJson } = readTestEvidence(currentDb, (sqlite) =>
            sqlite
              .prepare(
                'SELECT original_placement_json AS placementJson FROM worker_backend_sessions WHERE attempt_id = ?'
              )
              .get(attemptId)
          ) as { placementJson: string };
          expect(beforeAnchor?.originalPlacement?.originalEpoch).toBe(anchor.originPhysicalEpoch);
          const beforeTarget = await readAdmittedNanoHostNamed(
            currentDb,
            'nanohost.runtime-target',
            { targetId: anchor.runtimeTargetId }
          );
          const originalTarget = readTestEvidence(currentDb, (sqlite) =>
            sqlite
              .prepare(
                'SELECT ready, physical_epoch FROM nanohost_runtime_targets WHERE target_id = ?'
              )
              .get(anchor.runtimeTargetId)
          ) as { ready: number; physical_epoch: string | null };
          const originalBridgeRevision = (
            currentDb.sqlite
              .prepare('SELECT revision FROM control_executions WHERE id = ?')
              .get(bridgeRef!.execution.executionId) as { revision: number }
          ).revision;
          expect(originalTarget.ready).toBe(1);
          expect(originalTarget.physical_epoch).toBe(anchor.originPhysicalEpoch);
          expect(originalAttempt.fenceRef).not.toBeNull();
          const fenceStep = currentDb.sqlite
            .prepare(`
            SELECT step.*
            FROM control_execution_steps AS step, json_each(step.control_json, '$.outputRefs') AS output
            WHERE step.execution_id = ? AND step.state = 'completed'
              AND json_extract(step.control_json, '$.kind') = 'release'
              AND output.value = ?
          `)
            .all(`scheduler-lifecycle:${attemptId}`, `fence:${originalAttempt.fenceRef}`) as ({
            execution_id: string;
            step_id: string;
          } & Record<string, string | number | null>)[];
          expect(fenceStep).toHaveLength(1);
          const originalFence = fenceStep[0]!;
          let removedFence = false;
          let nativeRefusal: unknown;
          const observer = vi
            .spyOn(coreClient, 'coreJournal')
            .mockImplementation(async (database, input) => {
              if (
                input.kind !== 'idle-intent' ||
                input.attemptId !== attemptId ||
                JSON.parse(input.intentJson).carriage.operation !== 'sandbox.delete'
              )
                return coreJournal(database, input);
              expect(observed).toBe(false);
              observed = true;
              expect(database).toBe(`core:${currentDb.sqlite.name}`);
              expect(input.predecessor?.ref).toEqual(bridgeRef);
              expect(input.predecessor?.revision).toBe(originalBridgeRevision);
              const resume = await coreClient.pauseForDataRootBackup(database);
              let pending: ReturnType<typeof coreJournal> | undefined;
              try {
                // Original typed operation, queued only after immutable preparation and prior lifecycle work.
                pending = coreJournal(database, input);
                void pending.catch(() => undefined);
                await nextTurn();
                expect(
                  currentDb.sqlite
                    .prepare('SELECT 1 FROM control_executions WHERE work_id = ?')
                    .get(expectedDeleteRequest!.requestId)
                ).toBeUndefined();
                expect(refusedEffects).not.toHaveBeenCalled();
                if (fact === 'attempt-fence') {
                  // Exact at-rest missing release record, not an attempt to update an immutable receipt.
                  removedFence =
                    currentDb.sqlite
                      .prepare(`
                    DELETE FROM control_execution_steps WHERE execution_id = ? AND step_id = ?
                  `)
                      .run(originalFence.execution_id, originalFence.step_id).changes === 1;
                  expect(removedFence).toBe(true);
                  expect(
                    attempts.requireSchedulerExecutionAttempt(currentDb, attemptId).fenceRef
                  ).toBeNull();
                } else if (fact === 'anchor-origin') {
                  // S5-ORIGINAL-CENSUS: a decodable foreign anchor is distinct from a corrupt pin.
                  const foreignEpoch = 'hepoch_019af584-0001-7abc-8123-456789abcdef';
                  await mutateAdmittedTestNanoHost(currentDb, (sqlite) => {
                    expect(
                      sqlite
                        .prepare(`UPDATE worker_backend_sessions
                      SET origin_physical_epoch = ?, original_placement_json = ? WHERE attempt_id = ?`)
                        .run(
                          foreignEpoch,
                          JSON.stringify({
                            ...JSON.parse(placementJson),
                            originalEpoch: foreignEpoch,
                          }),
                          attemptId
                        ).changes
                    ).toBe(1);
                  });
                } else if (fact === 'current-epoch')
                  await mutateAdmittedTestNanoHost(currentDb, (sqlite) =>
                    sqlite
                      .prepare(
                        'UPDATE nanohost_runtime_targets SET physical_epoch = ? WHERE target_id = ?'
                      )
                      .run('hepoch_019af584-0001-7abc-8123-456789abcdef', anchor.runtimeTargetId)
                  );
                else
                  currentDb.sqlite
                    .prepare('UPDATE control_executions SET revision = revision + 1 WHERE id = ?')
                    .run(bridgeRef!.execution.executionId);
                resume();
                // Fail before returning unexpected authority to the physical producer.
                await expect(pending).rejects.toMatchObject({ name: 'Error' });
                try {
                  return await pending;
                } catch (error) {
                  // Only the original native domain refusal can satisfy this case, not an observer assertion.
                  expect(error).toBeInstanceOf(Error);
                  expect(error).toMatchObject({ name: 'Error' });
                  expect(error).not.toBeInstanceOf(ControlStoreWorkerError);
                  nativeRefusal = error;
                  throw error;
                }
              } finally {
                resume();
                await pending?.catch(() => undefined);
                // Restore only the exact prior owner-produced field after the negative command settles.
                if (fact === 'attempt-fence') {
                  if (removedFence) {
                    const columns = Object.keys(originalFence);
                    expect(
                      currentDb.sqlite
                        .prepare(`
                      INSERT INTO control_execution_steps (${columns.join(', ')})
                      VALUES (${columns.map(() => '?').join(', ')})
                    `)
                        .run(...Object.values(originalFence)).changes
                    ).toBe(1);
                  }
                } else if (fact === 'anchor-origin')
                  await mutateAdmittedTestNanoHost(currentDb, (sqlite) =>
                    sqlite
                      .prepare(
                        'UPDATE worker_backend_sessions SET origin_physical_epoch = ?, original_placement_json = ? WHERE attempt_id = ?'
                      )
                      .run(anchor.originPhysicalEpoch, placementJson, attemptId)
                  );
                else if (fact === 'current-epoch')
                  await mutateAdmittedTestNanoHost(currentDb, (sqlite) =>
                    sqlite
                      .prepare(
                        'UPDATE nanohost_runtime_targets SET physical_epoch = ? WHERE target_id = ?'
                      )
                      .run(originalTarget.physical_epoch, anchor.runtimeTargetId)
                  );
                else
                  currentDb.sqlite
                    .prepare('UPDATE control_executions SET revision = ? WHERE id = ?')
                    .run(originalBridgeRevision, bridgeRef!.execution.executionId);
              }
            });
          try {
            await expect(maintain()).rejects.toSatisfy((failure: unknown) => {
              const causes = (error: unknown, depth = 0): unknown[] =>
                error instanceof AggregateError && depth < 3 && error.errors.length <= 8
                  ? error.errors.flatMap((cause) => causes(cause, depth + 1))
                  : [error];
              const original = causes(failure);
              return (
                nativeRefusal !== undefined &&
                original.length > 0 &&
                original.every((error) => error === nativeRefusal)
              );
            });
            expect(observed).toBe(true);
          } finally {
            observer.mockRestore();
          }
          expect(refusedEffects).not.toHaveBeenCalled();
          expect(
            currentDb.sqlite
              .prepare('SELECT 1 FROM control_executions WHERE work_id = ?')
              .get(expectedDeleteRequest!.requestId)
          ).toBeUndefined();
          expect(
            currentDb.sqlite
              .prepare(`SELECT 1 FROM control_execution_steps
            WHERE json_extract(invocation_json, '$.carriage.requestId') = ?`)
              .get(expectedDeleteRequest!.requestId)
          ).toBeUndefined();
          expect(await readCleanup(currentDb)).toEqual(retained);
          expect(await recoveryBackend.inspectMaterializationCapacity?.(pkg)).toBe(
            'capacity-saturated'
          );
          expect(await readHistorical()).toEqual(historical);
          expect(store.getTurnById(pkg.scope.turnId)).toEqual(originalTurn);
          expect(attempts.requireSchedulerExecutionAttempt(currentDb, attemptId)).toEqual(
            originalAttempt
          );
          expect(await readAdmittedBackendSession(currentDb, attemptId)).toEqual(beforeAnchor);
          expect(
            await readAdmittedNanoHostNamed(currentDb, 'nanohost.runtime-target', {
              targetId: anchor.runtimeTargetId,
            })
          ).toEqual(beforeTarget);
        }
      } finally {
        refusedEffects.mockRestore();
      }
      const deleteQueued = Promise.withResolvers<void>();
      let idleInspection: unknown;
      idleWriter = inspectBeforeRetirement
        ? readTestEvidence(currentDb, (sqlite) =>
            getWorkerStorageBindingForSandbox({ sqlite }, anchor)
          )
        : null;
      if (inspectBeforeRetirement) expect(idleWriter).not.toBeNull();
      const forward = reopened.effect.bind(reopened);
      const resumed = vi.spyOn(reopened, 'effect').mockImplementation((...args) => {
        const request = (args[1] ?? args[0]) as NanoHostSessionEffectRequest;
        expect(request.kind).toBe('sandbox.delete');
        deleteRequest = request;
        const pending = forward({
          ...request,
          ...(inspectBeforeRetirement
            ? {
                async consumeResult(result: Readonly<Record<string, unknown>>) {
                  if (nativeStorage?.state !== 'ready')
                    throw new Error('Idle inspection has no admitted Native owner.');
                  expect(readConsumedIdleDelete(currentDb, anchor)?.result).toMatchObject({
                    writerObservation: { state: 'detached' },
                  });
                  const owner = nativeStorage.value.owner;
                  const subject = {
                    workspaceId: anchor.workspaceId,
                    incarnationId: String(request.input.incarnationId),
                    targetId: anchor.runtimeTargetId,
                    originPhysicalEpoch: anchor.originPhysicalEpoch,
                    timestamp: new Date().toISOString(),
                  };
                  await expect(
                    owner.admitRetirementInspection({
                      ...subject,
                      incarnationId: testEntityId('sbxi', 'unrelated-idle-detachment'),
                    })
                  ).resolves.toBeNull();
                  idleInspection = await owner.admitRetirementInspection(subject);
                  await expect(owner.admitRetirementInspection(subject)).resolves.toBeNull();
                  await request.consumeResult?.(result);
                },
              }
            : {}),
          signal: AbortSignal.any([
            ...(request.signal ? [request.signal] : []),
            recoveryAbort.signal,
          ]),
        });
        deleteQueued.resolve();
        return pending;
      });
      onTestFinished(() => resumed.mockRestore());
      const consumedOnly = vi.spyOn(reopened, 'expectResultOnly');
      onTestFinished(() => consumedOnly.mockRestore());
      closing = maintain();
      void closing.catch(() => undefined);
      await Promise.race([
        deleteQueued.promise,
        closing.then(() => {
          throw new Error('Cold maintenance completed without the first actual delete.');
        }),
      ]);
      expect(resumed).toHaveBeenCalledTimes(1);
      expect(
        consumedOnly.mock.calls
          .flatMap(([entries]) => entries)
          .some((entry) => entry.kind === 'bridge.close')
      ).toBe(false);
      expect(deleteRequest!.requestId).toBe(expectedDeleteRequest!.requestId);
      expect(deleteRequest!.input.sandboxId).toBe(bridgeRequest!.input.sandboxId);
      expect(await readCleanup(currentDb)).toEqual(retained);
      expect(await recoveryBackend.inspectMaterializationCapacity?.(pkg)).toBe(
        'capacity-saturated'
      );
      const deletePath = '/api/nanohost/transport/effects/sandbox.delete';
      const admittedDelete = await post(deletePath, {});
      expect(admittedDelete.status).toBe(200);
      expect(JSON.parse(admittedDelete.body).requestId).toBe(deleteRequest!.requestId);
      expect(await recoveryBackend.inspectMaterializationCapacity?.(pkg)).toBe(
        'capacity-saturated'
      );
      const exactDeleteResult =
        resultCase === 'effect-failed'
          ? { requestId: deleteRequest!.requestId, failureCode: 'effect_failed' as const }
          : {
              requestId: deleteRequest!.requestId,
              ...stockExactStopProof(deleteRequest!.input, anchor.originPhysicalEpoch),
              ...(idleWriter
                ? {
                    writerObservation: {
                      state: 'detached' as const,
                      storageRef: idleWriter.storageRef,
                      scopeDigest: idleWriter.scopeDigest,
                      attachmentGeneration: idleWriter.attachmentGeneration,
                    },
                  }
                : {}),
            };
      const deleteIntent = journalInputs.find(
        (input) =>
          input.kind === 'idle-intent' &&
          JSON.parse(input.intentJson).carriage.requestId === deleteRequest!.requestId
      );
      if (!deleteIntent) throw new Error('Idle Delete has no retained Core intent input.');
      const deleteRef = originalRef(currentDb, deleteRequest!);
      const deleteReader = createExecutionStepJournalReader(currentDb, {
        kind: 'server',
      });
      const beforeGenericPublication = await deleteReader.readInvocation(deleteRef);
      expect(beforeGenericPublication.state).toBe('intent');
      const deleteRoot = await deleteReader.readExecution(deleteRef.execution);
      const retainedDelete = currentDb.sqlite
        .prepare(`SELECT parent_step_id AS parentStepId, control_json AS controlJson,
          invocation_json AS invocationJson, span_json AS spanJson
          FROM control_execution_steps WHERE execution_id = ? AND step_id = ?`)
        .get(deleteRef.execution.executionId, deleteRef.stepId) as {
        controlJson: string;
        invocationJson: string;
        parentStepId: string | null;
        spanJson: string;
      };
      const retainedInvocation = JSON.parse(retainedDelete.invocationJson);
      const exactRetainedIntent = journalOwners.encodeExecutionJournalValue({
        execution: {
          ref: deleteRoot.ref,
          definitionVersion: deleteRoot.definitionVersion,
          workId: deleteRoot.workId,
          fingerprint: deleteRoot.fingerprint,
          exclusionRefs: deleteRoot.exclusionRefs,
          span: { ...deleteRoot.span, endTimeUnixNano: null, status: { code: 'UNSET' } },
        },
        stepId: deleteRef.stepId,
        parentStepId: retainedDelete.parentStepId,
        parent: retainedInvocation.parent,
        carriage: retainedInvocation.carriage,
        inspectedStep: null,
        control: { ...JSON.parse(retainedDelete.controlJson), outputRefs: [] },
        span: {
          ...JSON.parse(retainedDelete.spanJson),
          endTimeUnixNano: null,
          status: { code: 'UNSET' },
        },
      });
      const coreClientForBypass = getControlStoreWorkerClient();
      await expect(
        coreClientForBypass.coreJournal(`core:${currentDb.sqlite.name}`, {
          kind: 'idle-settle',
          intentJson: exactRetainedIntent,
          state: 'completed',
          resultFingerprint: commandInputHash(
            stockExactStopProof(deleteRequest!.input, anchor.originPhysicalEpoch)
          ),
          processWitness: deleteIntent.processWitness,
        })
      ).rejects.toBeDefined();
      expect(
        await createExecutionStepJournalReader(currentDb, { kind: 'server' }).readInvocation(
          deleteRef
        )
      ).toEqual({ ...beforeGenericPublication, remainingMs: expect.any(Number) });
      if (freezeBeforeResult) {
        if (nativeStorage?.state !== 'ready')
          throw new Error('Workspace result fixture has no admitted Native owner.');
        const receiverBeforeBackup = nativeStorage.value.owner.receiveEffectResult;
        expect(receiverBeforeBackup).toEqual(expect.any(Function));
        const resumeBackup = await coreClientForBypass.pauseForDataRootBackup();
        try {
          expect(nativeStorage.value.owner.receiveEffectResult).toBeUndefined();
        } finally {
          resumeBackup();
        }
        expect(nativeStorage.value.owner.receiveEffectResult).toEqual(expect.any(Function));
        expect(nativeStorage.value.owner.receiveEffectResult).not.toBe(receiverBeforeBackup);
        const frozen = await getControlStoreWorkerClient().tryFreezeWorkspace(
          dataRoot,
          DEMO_WORKSPACE_ID,
          () => []
        );
        expect(frozen.status).toBe('frozen');
        if (frozen.status !== 'frozen') throw new Error('Workspace result fixture did not freeze.');
        try {
          const refused = await post(`${deletePath}/result`, exactDeleteResult);
          expect(refused.status, refused.body).toBe(503);
          expect(
            await createExecutionStepJournalReader(currentDb, { kind: 'server' }).readInvocation(
              deleteRef
            )
          ).toEqual({ ...beforeGenericPublication, remainingMs: expect.any(Number) });
          expect(readConsumedIdleDelete(currentDb, anchor)).toBeNull();
        } finally {
          frozen.release();
        }
      }
      const acceptedDeleteResult = await post(`${deletePath}/result`, exactDeleteResult);
      if (routeError) throw routeError;
      expect(acceptedDeleteResult.status, acceptedDeleteResult.body).toBe(204);
      const acceptedReader = createExecutionStepJournalReader(currentDb, { kind: 'server' });
      const acceptedInvocation = await acceptedReader.readInvocation(deleteRef);
      const acceptedRoot = await acceptedReader.readExecution(deleteRef.execution);
      const acceptedLinks = await acceptedReader.readLinkedInspections(deleteRef);
      const { requestId: _acceptedRequestId, ...acceptedOutcome } = exactDeleteResult;
      expect(acceptedInvocation).toMatchObject({
        state: resultCase === 'effect-failed' ? 'failed' : 'completed',
        carriage: { requestId: deleteRequest!.requestId },
        control: { outputRefs: [commandInputHash(acceptedOutcome)] },
      });
      expect(acceptedRoot.phase).toBe(resultCase === 'effect-failed' ? 'closing' : 'closed');
      expect(
        acceptedLinks.filter(
          ({ inspection }) =>
            inspection.state === 'completed' && inspection.control.kind === 'consume-receipt'
        )
      ).toHaveLength(1);
      if (resultCase === 'effect-failed') {
        expect(failureBeforeAck).toEqual({ receiptCount: 1, state: 'failed' });
        expect(
          readIdleDeleteConsumption(currentDb, deleteRequest!).invocation.carriage.idleDeleteReceipt
        ).toEqual({
          observer: {
            connectionGeneration: target.connectionGeneration,
            deploymentId: target.deploymentId,
            identityId: target.identityId,
            physicalEpoch: anchor.originPhysicalEpoch,
            targetId: target.targetId,
          },
          result: exactDeleteResult,
        });
        await expect(closing).rejects.toSatisfy((failure: unknown) => {
          const causes = (error: unknown, depth = 0): unknown[] => {
            if (depth >= 4) return [error];
            if (error instanceof AggregateError)
              return [error, ...error.errors.flatMap((cause) => causes(cause, depth + 1))];
            if (error instanceof Error && error.cause)
              return [error, ...causes(error.cause, depth + 1)];
            return [error];
          };
          return causes(failure).some(
            (error) => error instanceof Error && error.message.includes('effect_failed')
          );
        });
        await runtime.executionReconciler.stop();
      }
      if (closeNativeBeforeReplay) {
        await closing;
        await runtime.executionReconciler.stop();
        if (nativeStorage?.state !== 'ready') {
          throw new Error('Native close witness has no admitted RuntimeTarget owner.');
        }
        const privatePostsBeforeClose = journalScopes.filter(
          ({ kind, phase }) => kind === 'idle-delete-result' && phase === 'post'
        ).length;
        await expect(
          transitionAdmittedNanoHostRuntimeTarget(nativeStorage.value, {
            kind: 'close',
            authoritativeGeneration: null,
            closedGeneration: target.connectionGeneration,
            observedAt: new Date().toISOString(),
            targetId: target.targetId,
          })
        ).resolves.toMatchObject({ state: 'ready', value: { ready: false } });
        const refusedAfterNativeClose = await post(`${deletePath}/result`, exactDeleteResult);
        expect(refusedAfterNativeClose.status, refusedAfterNativeClose.body).toBe(409);
        expect(
          journalScopes.filter(
            ({ kind, phase }) => kind === 'idle-delete-result' && phase === 'post'
          ).length
        ).toBeGreaterThan(privatePostsBeforeClose);
      } else {
        // A lost response ACK rejoins a successful proof, while a failure needs a new generation.
        expect((await post(`${deletePath}/result`, exactDeleteResult)).status).toBe(
          resultCase === 'effect-failed' ? 409 : 204
        );
      }
      if (resultCase === 'effect-failed') {
        const predecessorPhysical = physical;
        const predecessorClosed = once(predecessorPhysical as NodeJS.EventEmitter, 'close');
        client!.destroy();
        await predecessorClosed;
        expect(authority.authoritativeGeneration(target.identityId)).toBeNull();
        if (nativeStorage?.state !== 'ready') {
          throw new Error('Failure reconnect has no admitted RuntimeTarget owner.');
        }
        await expect(
          transitionAdmittedNanoHostRuntimeTarget(nativeStorage.value, {
            kind: 'close',
            authoritativeGeneration: null,
            closedGeneration: connectionGeneration,
            observedAt: new Date().toISOString(),
            targetId: target.targetId,
          })
        ).resolves.toMatchObject({ state: 'ready', value: { ready: false } });
        const successor = await transitionAdmittedNanoHostRuntimeTarget(nativeStorage.value, {
          kind: 'allocate',
          deploymentId: target.deploymentId,
          identityId: target.identityId,
          observedAt: new Date().toISOString(),
          targetId: target.targetId,
        });
        expect(successor).toMatchObject({ state: 'ready' });
        if (successor.state !== 'ready' || !successor.value) {
          throw new Error('Failure reconnect did not allocate a Native successor.');
        }
        connectionGeneration = successor.value.connectionGeneration;
        client = connectHttp2(`http://127.0.0.1:${address.port}`);
        expect((await post('/fixture/readiness', {})).status).toBe(404);
        expect(authority.mayCarryWork(predecessorPhysical!)).toBe(false);
        expect(authority.connectionGeneration(physical!)).toBe(connectionGeneration);
        expect((await post(`${deletePath}/result`, exactDeleteResult)).status).toBe(204);
      }
      expect(
        (
          await post(`${deletePath}/result`, {
            ...exactDeleteResult,
            requestId: bridgeRequest!.requestId,
          })
        ).status
      ).toBeGreaterThanOrEqual(400);
      const retainedDeleteReceipt = readIdleDeleteConsumption(currentDb, deleteRequest!).invocation
        .carriage.idleDeleteReceipt;
      expect(retainedDeleteReceipt).toEqual({
        observer: {
          connectionGeneration: target.connectionGeneration,
          deploymentId: target.deploymentId,
          identityId: target.identityId,
          physicalEpoch: anchor.originPhysicalEpoch,
          targetId: target.targetId,
        },
        result: exactDeleteResult,
      });
      if (resultCase === 'effect-failed') {
        expect(readConsumedIdleDelete(currentDb, anchor)).toBeNull();
        expect(await recoveryBackend.inspectMaterializationCapacity?.(pkg)).toBe(
          'capacity-saturated'
        );
      } else {
        const deleteReceipt = readConsumedIdleDelete(currentDb, anchor);
        expect(deleteReceipt).toEqual({
          kind: 'idle-deleted',
          observedAt: expect.any(String),
          observer: retainedDeleteReceipt!.observer,
          requestId: deleteRequest!.requestId,
          result: exactDeleteResult,
        });
        await closing;
        if (inspectBeforeRetirement) {
          expect(idleInspection).toMatchObject({
            incarnationId: deleteRequest!.input.incarnationId,
            storageRef: idleWriter?.storageRef,
            attachmentGeneration: idleWriter?.attachmentGeneration,
            revision: idleWriter?.revision,
            detachedStopDigest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
          });
        }
        expect(await recoveryBackend.inspectMaterializationCapacity?.(pkg)).toBe(
          closeNativeBeforeReplay ? 'capacity-saturated' : 'available'
        );
      }
      expect(resumed).toHaveBeenCalledTimes(1);
      expect(await readCleanup(currentDb)).toEqual(retained);
      expect(await readHistorical()).toEqual(historical);
      expect(store.getTurnById(pkg.scope.turnId)).toEqual(originalTurn);
      expect(attempts.requireSchedulerExecutionAttempt(currentDb, attemptId)).toEqual(
        originalAttempt
      );
      expect(journalScopes).toEqual(
        expect.arrayContaining([
          { kind: 'idle-intent', phase: 'post', status: 'busy' },
          { kind: 'idle-intent', phase: 'ack', status: 'busy' },
          { kind: 'idle-settle', phase: 'post', status: 'busy' },
          { kind: 'idle-settle', phase: 'ack', status: 'busy' },
          { kind: 'idle-delete-result', phase: 'post', status: 'busy' },
          { kind: 'idle-delete-result', phase: 'ack', status: 'busy' },
        ])
      );
      expect(journalScopes.every(({ status }) => status === 'busy')).toBe(true);
    } finally {
      journalPosts.mockRestore();
      privateResultPosts.mockRestore();
      journalAcks.mockRestore();
      releaseCommit();
      const executionsStopped = Promise.allSettled([runtime.executionReconciler.stop()]);
      await maintenance?.stop();
      client?.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      pendingAbort.abort();
      recoveryAbort.abort();
      await closing?.catch(() => undefined);
      await executionsStopped;
      await nativeFixture.restore();
      effect.mockRestore();
      prepared.mockRestore();
      cold?.sqlite.close();
      if (f.coreDb.sqlite.open) f.coreDb.sqlite.close();
    }
  }

  // Real closed Worker Turn and idle-bridge consumption. Local intent was
  // 14992ms; 55000/3 is 18333.

  // Same owner, unknown original. Local 14652ms, under the same 55000 budget.
});

/** Establishes a positively fenced predecessor, using the native release owner when the fixture has live backend handles. */
async function _closeFactoryAttempt(
  db: ReturnType<typeof openCoreDb>,
  attemptId: string,
  outcomeRef: string | null = null,
  releaseOwner: Pick<WorkerGovernanceBackend, 'release'> = new SimulatedTurnExecutor({
    coreDb: db,
  }),
  nativeCoreOwner = false,
  cleanup?: () => Promise<void>
) {
  // An admitted fixture root keeps the backend session in NanoHost; read and hand off through its owner.
  const owner = currentAdmittedTestNanoHostOwner(db);
  const readSession = async () =>
    owner
      ? await readAdmittedBackendSession(db, attemptId)
      : getWorkerBackendSession(db, attemptId);
  const submitted = attempts.requireSchedulerExecutionAttempt(db, attemptId);
  if (owner && submitted.operationId && submitted.phase !== 'closed')
    return closeAdmittedFactoryAttempt(db, owner, submitted, outcomeRef, releaseOwner, cleanup);
  await cleanup?.();
  const native = await readSession();
  if (native && native.state !== 'cleaned') {
    if (!['cleanup-pending', 'cleanup-failed', 'physical-cleaned'].includes(native.state))
      await transitionWorkerBackendSessionState(db, {
        attemptId,
        fromState: native.state,
        toState: 'cleanup-pending',
      });
    const stage = (await readSession())!;
    if (stage.state !== 'physical-cleaned')
      await transitionWorkerBackendSessionState(db, {
        attemptId,
        fromState: stage.state,
        toState: 'physical-cleaned',
      });
    if ((await readSession())!.workspaceHandoffState !== 'complete')
      await (owner
        ? owner.backendSession({ kind: 'handoff', attemptId })
        : markWorkerBackendWorkspaceHandoffComplete(db, { attemptId }));
    await transitionWorkerBackendSessionState(db, {
      attemptId,
      fromState: 'physical-cleaned',
      toState: 'cleaned',
    });
  }
  const current = attempts.requireSchedulerExecutionAttempt(db, attemptId);
  if (current.phase === 'closed') return current;
  if (!current.operationId)
    return (
      nativeCoreOwner
        ? nativeAttemptOwners.closeSchedulerExecutionAttemptWithoutEffects
        : attempts.closeSchedulerExecutionAttemptWithoutEffects
    )(db, {
      attemptId,
      cause: 'worker-final-phase',
      noOutstandingEffects: true,
    });
  const closingInput = { attemptId, cause: 'worker-final-phase', outcomeRef };
  const closing = nativeCoreOwner
    ? await nativeAttemptOwners.markSchedulerExecutionAttemptClosing(db, closingInput)
    : attempts.markSchedulerExecutionAttemptClosing(db, closingInput);
  const proof = {
    terminalHandoff: true,
    output: true,
    evidence: true,
    outsideWorkspaceCollection: true,
    integrationDrain: true,
    routesRevoked: true,
  } as const;
  const released = await releaseOwner.release({
    ...attempts.schedulerExecutionCorrelation(closing),
    proof,
  });
  expect(released.state).toBe('released');
  return (
    nativeCoreOwner
      ? nativeAttemptOwners.closeSchedulerExecutionAttemptWithFence
      : attempts.closeSchedulerExecutionAttemptWithFence
  )(db, {
    correlation: attempts.schedulerExecutionCorrelation(closing),
    fenceRef: released.fenceRef!,
    proof,
  });
}

/**
 * Closes one submitted admitted NanoHost attempt in the executor's order (`cleanupBackendLifecycle`, then
 * `releaseTerminalAttempt`): the Core closing tuple first, then each Native closeout stage through the admitted
 * recovery writer, which retains the physical-cleanup receipt the release requires, then release and fence.
 */
async function closeAdmittedFactoryAttempt(
  db: ReturnType<typeof openCoreDb>,
  owner: NonNullable<ReturnType<typeof currentAdmittedTestNanoHostOwner>>,
  submitted: ReturnType<typeof attempts.requireSchedulerExecutionAttempt>,
  outcomeRef: string | null,
  releaseOwner: Pick<WorkerGovernanceBackend, 'release'>,
  cleanup?: () => Promise<void>
) {
  const { attemptId } = submitted;
  const closing =
    submitted.phase === 'closing'
      ? submitted
      : await nativeAttemptOwners.markSchedulerExecutionAttemptClosing(db, {
          attemptId,
          cause: 'worker-final-phase',
          outcomeRef,
        });
  const advance = async (
    stage: 'cleanup-pending' | 'physical-cleaned' | 'workspace-handoff' | 'cleaned',
    cleanupResult?: Extract<
      Parameters<typeof owner.classifyRecovery>[0],
      { kind: 'transition' }
    >['cleanupResult']
  ) => {
    // Only a Native stage advance needs the original submission; a refused-before-submit attempt has none.
    const original = readRetainedNanoHostSubmission(db, attemptId);
    if (!original) throw new Error('Fixture closeout has no original Core grant.');
    const { session, proof, target } = await readTestEvidence(db, (sqlite) => {
      const current = readNanoHostRecoveryLease(sqlite, original.lease);
      return {
        ...current,
        target: getNanoHostRuntimeTarget({ sqlite }, current.session.runtimeTargetId),
      };
    });
    const expected = {
      lease: original.lease,
      expectedSession: session,
      expectedRecovery: proof,
      observedAt: new Date().toISOString(),
    };
    const result = await owner.classifyRecovery(
      stage === 'workspace-handoff'
        ? { ...expected, kind: stage }
        : stage === 'cleaned'
          ? { ...expected, kind: 'finish-cleanup' }
          : {
              ...expected,
              kind: 'transition',
              toState: stage,
              target: target!,
              ...(cleanupResult ? { cleanupResult } : {}),
            }
    );
    if (result.state !== 'ready') throw new Error(`Fixture closeout ${stage}: ${result.reason}`);
    return result.value;
  };
  let session = await readAdmittedBackendSession(db, attemptId);
  if (session && session.state !== 'cleaned') {
    if (!['cleanup-pending', 'cleanup-failed', 'physical-cleaned'].includes(session.state))
      session = await advance('cleanup-pending');
    if (session.state !== 'physical-cleaned') {
      if (!cleanup) throw new Error('Fixture closeout has no original cleanup owner.');
      const store = new FsStore({ dataRoot: db.dataRoot });
      const workspace = { dataRoot: db.dataRoot, workspaceId: session.workspaceId };
      const original = await beginWorkerTurnJournalStep(
        store,
        workspace,
        session.turnId,
        'inspect-cleanup',
        undefined,
        closing
      );
      await cleanup();
      await endWorkerTurnJournalStep(store, workspace, original, 'completed', [
        session.backendSessionId,
      ]);
      session = await advance('physical-cleaned', {
        kind: 'workspace-cleaned',
        step: { execution: original.execution.ref, stepId: original.stepId },
        invocationId: original.control.invocationId,
      });
    }
    if (session.workspaceHandoffState !== 'complete') session = await advance('workspace-handoff');
    await advance('cleaned');
  }
  const proof = {
    terminalHandoff: true,
    output: true,
    evidence: true,
    outsideWorkspaceCollection: true,
    integrationDrain: true,
    routesRevoked: true,
  } as const;
  const correlation = attempts.schedulerExecutionCorrelation(closing);
  const released = await releaseOwner.release({ ...correlation, proof });
  expect(released.state).toBe('released');
  const closed = await nativeAttemptOwners.closeSchedulerExecutionAttemptWithFence(db, {
    correlation,
    fenceRef: released.fenceRef!,
    proof,
  });
  if (!cleanup || !session) return closed;

  const workspace = openWorkspaceDb(db.dataRoot, session.workspaceId);
  const store = new FsStore({ dataRoot: db.dataRoot });
  try {
    // These backend-only tests model an already collected, empty terminal fixture.
    // Its physical teardown is observed above and its start still has the actual Harness ACK.
    await endWorkerTurnMaterialization(
      store,
      workspace,
      session.turnId,
      'completed',
      [],
      session.attemptId
    );
    for (const operation of [
      'worker.collect.transcript',
      'worker.collect.capture',
      'worker.collect.publication',
    ]) {
      const intent = await beginWorkerTurnJournalStep(
        store,
        workspace,
        session.turnId,
        'collect',
        {
          operation,
          requestId: session.turnId,
          sequence: null,
          bindingRef: session.sandboxBindingRef,
        },
        closed
      );
      await endWorkerTurnJournalStep(store, workspace, intent, 'completed');
    }
    const completedAt = new Date().toISOString();
    recordWorkerBackendTeardownEvidence(workspace, {
      ...session,
      backendType: session.backendKind,
      completedAt,
      placement: 'local',
      workerImage: null,
      outcome: 'succeeded',
    });
    await store.completeTurn(
      session.turnId,
      {
        completedAt,
        error: null,
        status: 'completed',
      },
      {
        ...(await workerTurnTerminalPublication(
          workspace,
          session.turnId,
          'completed',
          session.attemptId
        )),
        stopReason: 'completed',
      }
    );
    await endWorkerTurnJournalRelease(store, workspace, session.turnId, released.fenceRef!, {
      attemptId: session.attemptId,
    });
    await owner.releaseTerminalScopes(session.attemptId, released.fenceRef!);
  } finally {
    workspace.sqlite.close();
  }
  return closed;
}

/** Reads the Thread's native AgentSession occupancy from the admitted NanoHost file, where K8 moved it. */
async function readAdmittedThreadHandleLaunch(
  coreDb: ReturnType<typeof openCoreDb>,
  input: Parameters<typeof harnessRecords.readNanoHostThreadHandleLaunch>[1]
) {
  return readAdmittedNanoHostNamed(coreDb, 'nanohost.thread-handle', [input]);
}

/**
 * The App passes its admitted NanoHost storage with each RuntimeTarget readiness
 * (`nanohost-session-dispatch.ts` readiness route); an admitted fixture root does the same.
 */
function admittedReadinessTarget<Target extends { readonly coreDb: ReturnType<typeof openCoreDb> }>(
  target: Target
) {
  const nativeStorage = currentAdmittedTestNanoHostStorage(target.coreDb);
  return nativeStorage ? { ...target, nativeStorage } : target;
}

/** Resolves the original staged input for the fixture's pending Turn and receipt. */
function readFactoryAdmissionInput(
  store: FsStore,
  entry: ReturnType<typeof createSchedulerAdmissionEntry>
): string {
  const dataRoot = store.getDataRoot();
  if (!dataRoot) throw new Error('Factory fixture has no Workspace input owner.');
  const original = readWorkspaceQueueInput(dataRoot, entry, entry.inputRef);
  if (!original || original.originalInvocationId !== (entry.requestId ?? entry.queueEntryId)) {
    throw new Error('Factory fixture has no verified original Workspace input.');
  }
  return original.text;
}

/** Publishes the same pending Turn and ordinary receipt produced by the command owner before dispatch. */
async function publishFactoryAdmission(
  store: FsStore,
  entry: ReturnType<typeof createSchedulerAdmissionEntry>
) {
  const turnInput = readFactoryAdmissionInput(store, entry);
  const createdAt = new Date().toISOString();
  const scope = {
    workspaceId: entry.workspaceId,
    threadId: entry.threadId,
    actorId:
      entry.triggerActor.kind === 'user'
        ? entry.triggerActor.id
        : entry.triggerActor.responsibleUserId!,
  };
  await store.createTurn(
    entry.workspaceId,
    entry.threadId,
    turnInput,
    entry.triggerActor,
    undefined,
    {
      turnId: entry.turnId,
      status: 'pending',
      agentId: entry.requestedAgentId,
      executorKind: 'worker',
      commandReceipt: {
        key: commandRequestKey('turn.start', entry.requestId, scope),
        command: 'turn.start',
        requestId: entry.requestId,
        scope,
        inputHash: commandInputHash({
          queueEntryId: entry.queueEntryId,
          turnInput,
        }),
        responseKind: 'turn',
        createdAt,
        expiresAt: commandRequestExpiresAt(createdAt),
      },
    }
  );
}

/** Carries the exact already-prepared Core binding at the direct Native materialization boundary. */
function factoryPackageBinding(
  db: ReturnType<typeof openCoreDb>,
  pkg: AgentEnvironmentPackage
): string | undefined {
  return (
    db.sqlite
      .prepare(
        'SELECT binding_ref AS bindingRef FROM scheduler_execution_attempts WHERE input_ref=? ORDER BY rowid DESC LIMIT 1'
      )
      .get(pkg.snapshotId) as { bindingRef: string } | undefined
  )?.bindingRef;
}

// Register first: Vitest finishes in reverse order, so each test joins its peer before its writer.
beforeEach(() => {
  onTestFinished(async () => {
    await shutdownControlStoreWorkerClient();
  });
});

// FAILURE-SCOPE #444: retired content cannot authorize execution or poison healthy target admission.
describe('retired Workspace resident isolation', () => {
  beforeAll(async () => {
    retirementCheckpoint = await buildRetirementCheckpoint();
  }, 180_000);

  it.each([
    'accepted',
    'delete-failed',
    'missing-package',
    'conflicting-package',
    'conflicting-recorded-work-slot',
    'without-projection',
    'without-projection-delete-failed',
    'without-projection-missing-proof',
    'without-projection-corrupt-proof',
    'without-projection-unknown-required-feature',
    'without-projection-conflicting-digest',
    'without-projection-conflicting-snapshot',
    'without-projection-conflicting-storage',
    'without-projection-conflicting-generation',
    'without-projection-conflicting-work-slot',
  ] as const)(
    'preserves native proof and retained storage during same-epoch retirement: %s',
    async (proof) => {
      const { refuseScope, isScopeAdmitted } = await import('../bootstrap/readiness.js');
      const { openControlStoreProductReadHandle } = await import(
        '../storage/control-store-product-records.js'
      );
      const { getWorkspaceRegistryLifecycleFact, retireQuarantinedWorkspaceRegistry } =
        await import('../workspace-sharing.js');
      const retainedOnly = proof.startsWith('without-projection');
      const accepted = proof === 'accepted' || proof === 'without-projection';
      const deleteFailed =
        proof === 'delete-failed' || proof === 'without-projection-delete-failed';
      const savedRetirement = requireRetirementCheckpoint();
      const coreDb = openClonedFactoryCoreDb(savedRetirement.acceptedRoot);
      const dataRoot = coreDb.dataRoot;
      const ownerUserId = ensureLocalUser(coreDb);
      let store = new FsStore({ dataRoot });
      const retiredWorkspaceId = DEMO_WORKSPACE_ID;
      const healthy = { id: savedRetirement.healthyWorkspaceId };
      const healthyThread = { id: savedRetirement.healthyThreadId };
      const retiredAgentSetup = createTestAgentSetup({
        adapter: 'codex',
        agentId: 'agent_retired_scope',
        requiredCapabilities: ['trusted-worker-inference-relay'],
      });
      const manifest = retiredAgentSetup.manifest;
      const snapshot = createInMemoryRuntimeConfigSnapshot({
        ...loadRuntimeConfig(dataRoot),
        agentManifests: [manifest],
        gatewayConfig: createTestGatewayConfig(),
        providerRegistry: new ProviderRegistry([
          {
            id: 'agent-openrouter',
            displayName: 'Retirement fixture',
            kind: 'local',
            models: ['openai/gpt-5.2'],
          },
        ]),
      });
      const retirementOutside = seedFactoryOutside(savedRetirement.effects);
      let native = await createNativeTaskAdmissionFixture(
        coreDb,
        store,
        { readRuntimeConfig: () => snapshot },
        retirementOutside
      );
      const joins: Array<() => Promise<void>> = [];
      /** Publishes an actual pending Turn and its receipt through the existing command test builder. */
      const admission = async (index: number, workspaceId: string, threadId: string) => {
        const attemptId = testEntityId('attempt', `failure_scope_${proof}_${index}`);
        const launchId = testEntityId('launch', `failure_scope_${proof}_${index}`);
        const entry = await createTestQueueEntry(coreDb, {
          backendId: 'nanohost',
          queueEntryId: `queue:${attemptId}`,
          requestId: testEntityId('tu', `failure_scope_request_${proof}_${index}`).slice(3),
          requestedAgentId: manifest.id,
          workspaceId,
          threadId,
          turnId: testEntityId('tu', `failure_scope_${proof}_${index}`),
          text: 'Inspect exact retirement isolation.',
          triggerActor: { kind: 'user', id: ownerUserId },
        });
        await publishFactoryAdmission(store, entry);
        return { entry, attemptId, launchId, candidateLaunchId: launchId };
      };
      try {
        const first = savedRetirement.first;
        const resident = { pkg: savedRetirement.pkg, cleanup: async () => undefined };
        joins.push(resident.cleanup);
        const original = threadProof(coreDb, first.entry)!;
        expect(original).toMatchObject({
          launchId: first.launchId,
          turnId: first.entry.turnId,
          nativeHandleDigest: 'a'.repeat(64),
          retainedStorage: expect.any(Object),
        });
        expect(attempts.requireSchedulerExecutionAttempt(coreDb, first.attemptId).phase).toBe(
          'closed'
        );
        let alternateWorkSlotRef: string | undefined;
        let alternateContributorRef: string | undefined;
        if (proof === 'conflicting-recorded-work-slot') {
          const contributorThread = await store.createThread(
            retiredWorkspaceId,
            'Eligible alternative storage contributor'
          );
          const attached = (await readFactoryStorageBinding(
            coreDb,
            original.retainedStorage!.storageRef
          ))!;
          const contributor = await admission(3, retiredWorkspaceId, contributorThread.id);
          // The contributor package resolves the agent that its admission requests.
          const contributorPackage = await completeNanoHostPackage({
            agentSetup: retiredAgentSetup,
            scope: {
              workspaceId: retiredWorkspaceId,
              threadId: contributorThread.id,
              launchId: contributor.launchId,
              turnId: contributor.entry.turnId,
              requestId: contributor.entry.requestId,
              triggerActor: contributor.entry.triggerActor,
            },
          });
          if (!attached.currentSandboxBindingRef)
            throw new Error('The original resident was not attached.');
          const effectsBeforeContributor = [...native.effects];
          bindNanoHostWorkerLineage(coreDb, contributorPackage, {
            attemptId: contributor.attemptId,
            sandboxBindingRef: attached.currentSandboxBindingRef,
          });
          const owner = currentAdmittedTestNanoHostOwner(coreDb)!;
          const target = await owner.readRuntimeTarget(attached.runtimeTargetId);
          if (target.state !== 'ready' || !target.value || !target.value.ready)
            throw new Error('The retained storage lacks its ready Native target.');
          const authorizeContributors = authorizeWorkerStorageContributorPrefix(
            coreDb,
            contributor.attemptId,
            owner.readSnapshot,
            (candidate) =>
              candidate.workspaceId === retiredWorkspaceId &&
              candidate.responsibleUserId === ownerUserId
          );
          const shared = await storageOwners.admitWorkerStorageContributor(
            coreDb,
            {
              authorizeContributors,
              expectedRevision: attached.revision,
              layout: attached.layout,
              purpose: 'work',
              responsibleUserId: ownerUserId,
              storageRef: attached.storageRef,
              threadId: contributorThread.id,
              workspaceId: retiredWorkspaceId,
            },
            {
              target: target.value,
              attemptId: contributor.attemptId,
              readSnapshot: owner.readSnapshot,
              write: owner.writeStorageAttachment,
              expectedAttempt: {
                expectedAttemptBackendId: 'nanohost',
                expectedAttemptBindingRef: attached.currentSandboxBindingRef ?? '',
                expectedAttemptInputRef: contributorPackage.snapshotId,
                expectedAttemptLaunchId: contributor.launchId ?? '',
              },
            }
          );
          expect(
            attempts.requireSchedulerExecutionAttempt(coreDb, contributor.attemptId).operationId
          ).toBeNull();
          expect(native.effects).toEqual(effectsBeforeContributor);
          // This preparation only added a contributor to the original generation. It never dispatched.
          expect(
            await nativeAttemptOwners.closeSchedulerExecutionAttemptWithoutEffects(coreDb, {
              attemptId: contributor.attemptId,
              cause: 'turn-start-failed',
              noOutstandingEffects: true,
            })
          ).toMatchObject({ phase: 'closed', operationId: null, fenceRef: null });
          const alternate = shared.contributors.find(
            (contributor) => contributor.threadId === contributorThread.id
          )!;
          alternateContributorRef = alternate.contributorRef;
          alternateWorkSlotRef = alternate.workSlotRef;
          expect(alternateWorkSlotRef).not.toBe(original.retainedStorage!.workSlotRef);
        }
        let storageBefore = (await readFactoryStorageBinding(
          coreDb,
          original.retainedStorage!.storageRef
        ))!;
        const anchorBefore = (await readAdmittedBackendSession(coreDb, first.attemptId))!;
        const targetBefore = await recordTestNativeRuntimeTarget(coreDb);
        expect(anchorBefore.originPhysicalEpoch).toBe(targetBefore.physicalEpoch);
        const snapshotPath = join(
          dataRoot,
          'workspaces',
          retiredWorkspaceId,
          'runtime/launches',
          original.launchId,
          'aep-snapshots',
          `${resident.pkg.snapshotId}.json`
        );
        const acceptedBytes = readFileSync(snapshotPath);
        const second = await admission(2, healthy.id, healthyThread.id);
        // Fault injection follows a complete native Turn and acknowledged proof; it cannot create a fixture record.
        if (proof === 'missing-package') rmSync(snapshotPath);
        if (proof === 'conflicting-package') {
          const retained = JSON.parse(acceptedBytes.toString('utf8'));
          retained.snapshot.scope.threadId = healthyThread.id;
          retained.contentDigest = createHash('sha256')
            .update(JSON.stringify(retained.snapshot))
            .digest('hex');
          writeFileSync(snapshotPath, JSON.stringify(retained));
        }
        if (proof === 'conflicting-recorded-work-slot') {
          // Continuity Decision: contributor eligibility cannot replace the exact accepted attachment.
          // Named corruption fault: align an existing contributor with the altered historical slot.
          // All recorded Thread/storage joins then agree; only the accepted AEP proves the mismatch.
          const accepted = JSON.parse(acceptedBytes.toString('utf8'));
          expect(accepted.contentDigest).toBe(
            createHash('sha256').update(JSON.stringify(accepted.snapshot)).digest('hex')
          );
          expect(accepted.snapshot.extensions.openkit.workerStorage.workSlotRef).toBe(
            original.retainedStorage!.workSlotRef
          );
          await Promise.all(joins.map((join) => join()));
          await native.restore();
          const outside = native.outside;
          await shutdownControlStoreWorkerClient();
          const contributorChanged = await mutateStoppedTestNanoHost(coreDb, (sqlite) =>
            sqlite
              .prepare(
                'UPDATE worker_storage_contributors SET thread_id = ? WHERE contributor_ref = ? AND storage_ref = ? AND attachment_generation = ?'
              )
              .run(
                first.entry.threadId,
                alternateContributorRef!,
                original.retainedStorage!.storageRef,
                original.retainedStorage!.attachmentGeneration
              )
          );
          expect(contributorChanged.changes).toBe(1);
          const damaged = openWorkspaceDb(dataRoot, retiredWorkspaceId);
          try {
            for (const [state, path] of [
              ['Running', '$.launch.retainedStorage.workSlotRef'],
              ['SessionReported', '$.retainedStorage.workSlotRef'],
            ] as const) {
              expect(
                damaged.sqlite
                  .prepare(`UPDATE lifecycle_original_commits
                SET intent_json=json_set(intent_json, ?, ?)
                WHERE object_name='Turn' AND request_id=? AND committed_state=?`)
                  .run(path, alternateWorkSlotRef!, first.entry.turnId, state).changes
              ).toBe(1);
            }
          } finally {
            damaged.sqlite.close();
          }
          const corruptedSession = threadProof(coreDb, first.entry)!;
          expect(corruptedSession.retainedStorage).toEqual({
            ...original.retainedStorage,
            workSlotRef: alternateWorkSlotRef,
          });
          storageBefore = await readStoppedTestNanoHost(coreDb, (sqlite) =>
            getWorkerStorageBinding({ sqlite }, original.retainedStorage!)
          )!;
          expect(storageBefore.contributors).toContainEqual(
            expect.objectContaining({
              attachmentGeneration: corruptedSession.retainedStorage!.attachmentGeneration,
              contributorRef: alternateContributorRef,
              responsibleUserId: ownerUserId,
              storageRef: corruptedSession.retainedStorage!.storageRef,
              threadId: first.entry.threadId,
              workspaceId: first.entry.workspaceId,
              workSlotRef: corruptedSession.retainedStorage!.workSlotRef,
            })
          );
          expect(readFileSync(snapshotPath)).toEqual(acceptedBytes);
          native = await createNativeTaskAdmissionFixture(
            coreDb,
            store,
            {
              readRuntimeConfig: () => snapshot,
            },
            outside
          );
        }
        const reportKey = `turn-session-report:${first.attemptId}`;
        const readReport = (sqlite: typeof coreDb.sqlite) =>
          sqlite
            .prepare('SELECT intent_json FROM lifecycle_original_commits WHERE original_key=?')
            .pluck()
            .get(reportKey) as string;
        if (proof === 'without-projection-unknown-required-feature') {
          const retained = JSON.parse(acceptedBytes.toString('utf8'));
          retained.requiredFeatures = ['unsupported-cleanup-semantics'];
          writeFileSync(snapshotPath, JSON.stringify(retained));
        }
        let recorded: string;
        const before = openWorkspaceReadDb(dataRoot, retiredWorkspaceId);
        try {
          recorded = readReport(before.sqlite);
          expect(JSON.parse(recorded)).toMatchObject({
            turnId: first.entry.turnId,
            launchId: original.launchId,
            packageSnapshotId: original.packageSnapshotId,
            sessionRef: `sha256:${original.nativeHandleDigest}`,
            retainedStorage: threadProof(coreDb, first.entry)!.retainedStorage,
          });
        } finally {
          before.sqlite.close();
        }
        const retainedBytes = existsSync(snapshotPath) ? readFileSync(snapshotPath) : null;
        if (retainedOnly) {
          for (const join of joins.splice(0)) await join();
          await native.restore();
          await shutdownControlStoreWorkerClient();
          // Simulate a quarantined Workspace without product projections. Keep the exact T1.
          const historical = openWorkspaceDb(dataRoot, retiredWorkspaceId);
          try {
            const report = JSON.parse(recorded);
            switch (proof) {
              case 'without-projection-missing-proof':
                delete report.nativeReceipt;
                break;
              case 'without-projection-corrupt-proof':
                report.sessionRef = 'invalid';
                break;
              case 'without-projection-conflicting-digest':
                report.sessionRef = `sha256:${'b'.repeat(64)}`;
                break;
              case 'without-projection-conflicting-snapshot':
                report.packageSnapshotId += '_other';
                break;
              case 'without-projection-conflicting-storage':
                report.retainedStorage.storageRef = testEntityId(
                  'wst',
                  'unrelated_retirement_storage'
                );
                break;
              case 'without-projection-conflicting-generation':
                report.retainedStorage.attachmentGeneration++;
                break;
              case 'without-projection-conflicting-work-slot':
                report.retainedStorage.workSlotRef = 'unrelated-retirement-slot';
                break;
            }
            if (
              !(accepted || deleteFailed || proof === 'without-projection-unknown-required-feature')
            ) {
              const damaged = JSON.stringify(report);
              expect(damaged).not.toBe(recorded);
              expect(
                historical.sqlite
                  .prepare(
                    'UPDATE lifecycle_original_commits SET intent_json=? WHERE original_key=? AND intent_json=?'
                  )
                  .run(damaged, reportKey, recorded).changes
              ).toBe(1);
              recorded = damaged;
              expect(() => threadProof(coreDb, first.entry)).toThrow();
            }
            // Clear dependent native projections in FK order; original AEP and Core lineage stay intact.
            historical.sqlite.exec(`DELETE FROM control_work_observations;
            DELETE FROM control_product_entries;
            DELETE FROM control_turns;
            DELETE FROM control_threads;
            DELETE FROM control_workspaces;`);
            expect(historical.sqlite.pragma('foreign_keys', { simple: true })).toBe(1);
            expect(historical.sqlite.pragma('foreign_key_check')).toEqual([]);
            expect(historical.sqlite.prepare('SELECT id FROM control_workspaces').all()).toEqual(
              []
            );
            expect(historical.sqlite.prepare('SELECT id FROM control_turns').all()).toEqual([]);
          } finally {
            historical.sqlite.close();
          }
        }
        refuseScope(dataRoot, { scope: 'workspace', id: retiredWorkspaceId, check: 'recovery' });
        const registry = getWorkspaceRegistryLifecycleFact(coreDb, retiredWorkspaceId)!;
        coreDb.sqlite.transaction(() =>
          retireQuarantinedWorkspaceRegistry({
            coreDb,
            workspaceId: retiredWorkspaceId,
            expectedRegistryRevision: registry.registryRevision,
          })
        )();
        refuseScope(dataRoot, { scope: 'workspace', id: retiredWorkspaceId, check: 'retired' });
        if (retainedOnly) {
          store = new FsStore({ dataRoot });
          // Terminal replay hydration has its own Main clock; no native work runs in this read window.
          vi.useFakeTimers({ toFake: ['Date'] });
          try {
            vi.setSystemTime(vi.getRealSystemTime() + attempts.EXECUTION_ATTEMPT_BUDGET_MS);
            const originalAttempt = attempts.requireSchedulerExecutionAttempt(
              coreDb,
              first.attemptId
            );
            expect(originalAttempt.phase).toBe('closed');
            expect(Date.parse(originalAttempt.deadline!)).toBeLessThanOrEqual(Date.now());
            native = await createNativeTaskAdmissionFixture(
              coreDb,
              store,
              {
                readRuntimeConfig: () => snapshot,
              },
              native.outside
            );
          } finally {
            vi.useRealTimers();
          }
        }
        const effectsBefore = [...native.effects];
        const sandboxId = effectsBefore.find((effect) => effect.kind === 'sandbox.create')!.input
          .sandboxId;
        let deleteObserved = false;
        const push = native.outside.effects.push.bind(native.outside.effects);
        const physicalPeer = vi
          .spyOn(native.outside.effects, 'push')
          .mockImplementation((...requests) => {
            const count = push(...requests);
            for (const request of requests)
              if (request.kind === 'sandbox.delete') {
                deleteObserved = true;
                // No Host result exists yet: the old writer must still own its attachment and capacity.
                expect(
                  readTestEvidence(coreDb, (sqlite) =>
                    getWorkerStorageBinding(
                      { sqlite },
                      { storageRef: original.retainedStorage!.storageRef }
                    )
                  )!.currentSandboxBindingRef
                ).not.toBeNull();
                expect(request.input).toMatchObject({
                  sandboxId,
                  leaseId: first.attemptId,
                  packageSnapshotId: resident.pkg.snapshotId,
                  backendSessionId: anchorBefore.backendSessionId,
                });
                if (deleteFailed) throw new Error('Outside peer cannot prove physical deletion.');
              }
            return count;
          });
        const newCommands: harnessRecords.NanoHostHarnessCommand[] = [];
        const accept = native.runtime.acceptNanoHostHarnessCommand;
        const observe = vi
          .spyOn(native.runtime, 'acceptNanoHostHarnessCommand')
          .mockImplementation(async (request) => {
            const command = await accept(request);
            newCommands.push(command);
            return command;
          });
        // Accepted ruling: a non-admitted owner must never enter the writing default recorder.
        const recorder = vi.spyOn(native.executor, 'recordNativeHandleDigest');
        const capacityLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        try {
          if (
            retainedOnly &&
            (accepted || deleteFailed || proof === 'without-projection-unknown-required-feature')
          ) {
            const backend = (native.runtime.turnExecutor as WorkerGovernanceTurnExecutor)
              .executionBackend!;
            const desired = {
              ...resident.pkg,
              scope: {
                ...resident.pkg.scope,
                workspaceId: healthy.id,
                threadId: healthyThread.id,
                launchId: second.launchId,
                turnId: second.entry.turnId,
              },
            };
            // Saved state loaded into this runtime has no process-table Sandbox.
            await expect(backend.inspectMaterializationCapacity!(desired)).resolves.toBe(
              'capacity-saturated'
            );
            expect(native.effects).toEqual(effectsBefore);
            expect(
              await readFactoryStorageBinding(coreDb, original.retainedStorage!.storageRef)
            ).toEqual(storageBefore);
            expect(await readAdmittedBackendSession(coreDb, first.attemptId)).toEqual(anchorBefore);
            expect(recorder.mock.calls.some(([, id]) => id === original.launchId)).toBe(false);
          }
          if (accepted) {
            // The saved resident is not in this process table, so the successor Turn does not start
            // and the predecessor Sandbox is not deleted.
            await expect(native.admitTurn(second.entry, second)).rejects.toThrow(
              'Native admission returned without its Turn.'
            );
            expect(deleteObserved).toBe(false);
            expect(native.effects).toEqual(effectsBefore);
            expect(
              await readFactoryStorageBinding(coreDb, original.retainedStorage!.storageRef)
            ).toEqual(storageBefore);
            expect(await readAdmittedBackendSession(coreDb, first.attemptId)).toEqual(anchorBefore);
            expect(store.getTurnById(second.entry.turnId).status).toBe('pending');
            expect((await recordTestNativeRuntimeTarget(coreDb)).physicalEpoch).toBe(
              targetBefore.physicalEpoch
            );
          } else {
            await expect(native.admitTurn(second.entry, second)).rejects.toThrow();
            expect(deleteObserved).toBe(false);
            expect(native.effects).toEqual(effectsBefore);
            expect(await readAdmittedBackendSession(coreDb, first.attemptId)).toEqual(anchorBefore);
            expect(
              await readFactoryStorageBinding(coreDb, original.retainedStorage!.storageRef)
            ).toEqual(storageBefore);
            expect(newCommands.some((command) => command.operation === 'turn.start')).toBe(false);
          }
          expect(recorder.mock.calls.some(([, id]) => id === original.launchId)).toBe(false);
          expect(
            newCommands.some(
              (command) =>
                ['session.open', 'turn.start'].includes(command.operation) &&
                command.body.launchId === original.launchId
            )
          ).toBe(false);
          // Read-only owner observation proves retained native provenance; it grants no executable admission.
          const retainedReader = openControlStoreProductReadHandle(
            workspaceDbPath(dataRoot, retiredWorkspaceId),
            { kind: 'workspace', workspaceId: retiredWorkspaceId }
          );
          try {
            if (retainedOnly) {
              // Cleanup-only reads must not resurrect native or executable authority.
              expect(retainedReader.get('workspace', retiredWorkspaceId)).toBeUndefined();
              expect(retainedReader.get('turn', first.entry.turnId)).toBeUndefined();
            }
            expect(readReport(retainedReader.sqlite)).toEqual(recorded);
          } finally {
            retainedReader.close();
          }
          expect(isScopeAdmitted(dataRoot, 'workspace', retiredWorkspaceId)).toBe(false);
          expect(() => store.getWorkspace(retiredWorkspaceId)).toThrow(
            expect.objectContaining({ code: 'recovery_required' })
          );
          await expect(
            store.createThread(retiredWorkspaceId, 'Must remain retired')
          ).rejects.toMatchObject({ code: 'recovery_required' });
          expect(existsSync(snapshotPath) ? readFileSync(snapshotPath) : null).toEqual(
            retainedBytes
          );
        } finally {
          observe.mockRestore();
          physicalPeer.mockRestore();
          recorder.mockRestore();
          capacityLog.mockRestore();
        }
      } finally {
        for (const join of joins) await join();
        await native.restore();
        await shutdownControlStoreWorkerClient();
        coreDb.sqlite.close();
      }
    },
    60_000
  );
});

const extraCheckpointRoots: string[] = [];

afterAll(() => {
  for (const root of extraCheckpointRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type FactoryOutside = NonNullable<Parameters<typeof createNativeTaskAdmissionFixture>[3]>;

type OrdinaryProofTemplate = {
  root: string;
  first: {
    entry: ReturnType<typeof createSchedulerAdmissionEntry>;
    attemptId: string;
    launchId: string;
  };
  packageSnapshotId: string;
  effects: NanoHostSessionEffectRequest[];
};

type RetirementCheckpoint = {
  acceptedRoot: string;
  healthyWorkspaceId: string;
  healthyThreadId: string;
  first: {
    entry: ReturnType<typeof createSchedulerAdmissionEntry>;
    attemptId: string;
    launchId: string;
    candidateLaunchId: string;
  };
  pkg: AgentEnvironmentPackage;
  effects: NanoHostSessionEffectRequest[];
};

let ordinaryProofTemplate: OrdinaryProofTemplate | undefined;
let retirementCheckpoint: RetirementCheckpoint | undefined;

/** Returns the shared ordinary proof after its beforeAll copy has been built. */
function requireOrdinaryProof() {
  if (!ordinaryProofTemplate) throw new Error('Ordinary proof checkpoint is absent.');
  return ordinaryProofTemplate;
}

/** Returns the shared retirement proof after its beforeAll copy has been built. */
function requireRetirementCheckpoint() {
  if (!retirementCheckpoint) throw new Error('Retirement checkpoint is absent.');
  return retirementCheckpoint;
}

/** Copies a sealed data root into a new directory without nesting the source. */
function cloneFactoryDataRoot(source: string) {
  const dest = mkdtempSync(join(tmpdir(), 'openkit-turn-executor-factory-'));
  rmSync(dest, { recursive: true, force: true });
  cpSync(source, dest, { recursive: true });
  return dest;
}

/** Opens a private copy and registers it for the file's existing data-root cleanup. */
function openClonedFactoryCoreDb(source: string) {
  const coreDb = openCoreDb(cloneFactoryDataRoot(source));
  fixtureDatabases.push(coreDb);
  return coreDb;
}

/** Checkpoints every open database, then stores an independent template directory. */
function captureFactoryRoot(
  coreDb: ReturnType<typeof openCoreDb>,
  workspaceIds: readonly string[]
) {
  for (const workspaceId of workspaceIds) {
    const workspaceDb = openWorkspaceDb(coreDb.dataRoot, workspaceId);
    workspaceDb.sqlite.pragma('wal_checkpoint(TRUNCATE)');
    workspaceDb.sqlite.close();
  }
  coreDb.sqlite.pragma('wal_checkpoint(TRUNCATE)');
  const root = cloneFactoryDataRoot(coreDb.dataRoot);
  extraCheckpointRoots.push(root);
  return root;
}

/** Builds the outside log the next cold runtime must already contain. */
function seedFactoryOutside(effects: NanoHostSessionEffectRequest[]): FactoryOutside {
  return {
    bindings: new Map(),
    integrationBindingRef: undefined,
    transcripts: new Map(),
    effects: JSON.parse(JSON.stringify(effects)) as NanoHostSessionEffectRequest[],
    peerFaults: {
      failedFinal: false,
      failFileExport: false,
      closeRefusal: undefined,
      failSandboxDelete: false,
      failedExportPaths: [],
    },
  };
}

/** Runs the shared successful ordinary proof once, after stop and before any scenario fault. */
async function buildOrdinaryProofTemplate(): Promise<OrdinaryProofTemplate> {
  const coreDb = await createFactoryCoreDb();
  const dataRoot = coreDb.dataRoot;
  const ownerUserId = ensureLocalUser(coreDb);
  const store = await createDemoStore({ dataRoot });
  const workspaceId = DEMO_WORKSPACE_ID;
  recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId });
  const threadIds = ['a', 'b'].map((label) => testEntityId('th', `proof_base_${label}`));
  for (const threadId of threadIds)
    await store.createThread(workspaceId, 'Native continuity', threadId);
  const manifests = ['codex', 'pi'].map(
    (adapter, index) =>
      createTestAgentSetup({
        adapter,
        agentId: `agent_proof_${index}`,
        imageRef: `sha256:${(index ? 'b' : 'a').repeat(64)}`,
        requiredCapabilities: ['trusted-worker-inference-relay'],
      }).manifest
  );
  for (const manifest of manifests) await admitFactoryNativeEnvironment(coreDb, manifest);
  const readRuntimeConfig = () =>
    createInMemoryRuntimeConfigSnapshot({
      ...loadRuntimeConfig(dataRoot),
      agentManifests: manifests,
      gatewayConfig: createTestGatewayConfig(),
      providerRegistry: new ProviderRegistry([
        {
          id: 'agent-openrouter',
          displayName: 'Proof fixture',
          kind: 'local',
          models: ['openai/gpt-5.2'],
        },
      ]),
    });
  const native = await createNativeTaskAdmissionFixture(coreDb, store, { readRuntimeConfig });
  const attemptId = testEntityId('attempt', 'proof_base_1');
  const launchId = testEntityId('launch', 'proof_base_1');
  const entry = await createTestQueueEntry(coreDb, {
    backendId: 'nanohost',
    queueEntryId: `queue:${attemptId}`,
    requestId: testEntityId('tu', 'request_proof_base_1').slice(3),
    requestedAgentId: manifests[0]!.id,
    workspaceId,
    threadId: threadIds[0]!,
    turnId: testEntityId('tu', 'proof_base_1'),
    text: 'Native proof 1',
    triggerActor: { kind: 'user', id: ownerUserId },
  });
  await publishFactoryAdmission(store, entry);
  const admitted = await native.admitTurn(entry, {
    attemptId,
    launchId,
    candidateLaunchId: launchId,
  });
  await admitted.complete();
  await admitted.cleanup();
  await native.restore();
  await shutdownControlStoreWorkerClient();
  const effects = JSON.parse(
    JSON.stringify(native.outside.effects)
  ) as NanoHostSessionEffectRequest[];
  const root = captureFactoryRoot(coreDb, [workspaceId]);
  coreDb.sqlite.close();
  return {
    root,
    first: { entry, attemptId, launchId },
    packageSnapshotId: admitted.pkg.snapshotId,
    effects,
  };
}

/** Runs the shared retirement proof once. Tables stay present so each proof can apply its own fault. */
async function buildRetirementCheckpoint(): Promise<RetirementCheckpoint> {
  const coreDb = await createFactoryCoreDb();
  const dataRoot = coreDb.dataRoot;
  const ownerUserId = ensureLocalUser(coreDb);
  const store = await createDemoStore({ dataRoot });
  const retiredWorkspaceId = DEMO_WORKSPACE_ID;
  const healthy = await store.createWorkspace('Healthy retirement sibling');
  for (const workspaceId of [retiredWorkspaceId, healthy.id])
    recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId });
  const healthyThread = await store.createThread(healthy.id, 'Healthy worker');
  const manifest = createTestAgentSetup({
    adapter: 'codex',
    agentId: 'agent_retired_scope',
    requiredCapabilities: ['trusted-worker-inference-relay'],
  }).manifest;
  await admitFactoryNativeEnvironment(coreDb, manifest);
  const readRuntimeConfig = () =>
    createInMemoryRuntimeConfigSnapshot({
      ...loadRuntimeConfig(dataRoot),
      agentManifests: [manifest],
      gatewayConfig: createTestGatewayConfig(),
      providerRegistry: new ProviderRegistry([
        {
          id: 'agent-openrouter',
          displayName: 'Retirement fixture',
          kind: 'local',
          models: ['openai/gpt-5.2'],
        },
      ]),
    });
  const native = await createNativeTaskAdmissionFixture(coreDb, store, { readRuntimeConfig });
  const attemptId = testEntityId('attempt', 'failure_scope_base_1');
  const launchId = testEntityId('launch', 'failure_scope_base_1');
  const entry = await createTestQueueEntry(coreDb, {
    backendId: 'nanohost',
    queueEntryId: `queue:${attemptId}`,
    requestId: testEntityId('tu', 'failure_scope_request_base_1').slice(3),
    requestedAgentId: manifest.id,
    workspaceId: retiredWorkspaceId,
    threadId: DEMO_THREAD_ID,
    turnId: testEntityId('tu', 'failure_scope_base_1'),
    text: 'Inspect exact retirement isolation.',
    triggerActor: { kind: 'user', id: ownerUserId },
  });
  await publishFactoryAdmission(store, entry);
  const admitted = await native.admitTurn(entry, {
    attemptId,
    launchId,
    candidateLaunchId: launchId,
  });
  await admitted.complete();
  expect(threadProof(coreDb, entry)).toMatchObject({
    launchId: launchId,
    turnId: entry.turnId,
    nativeHandleDigest: 'a'.repeat(64),
    retainedStorage: expect.any(Object),
  });
  expect(await requireNanoHostSnapshot(coreDb, 'nanohost.resident-worker', [entry])).toMatchObject({
    id: launchId,
    occupiedTurnId: null,
  });
  const effects = JSON.parse(
    JSON.stringify(native.outside.effects)
  ) as NanoHostSessionEffectRequest[];
  const acceptedRoot = captureFactoryRoot(coreDb, [retiredWorkspaceId, healthy.id]);
  await admitted.cleanup();
  await native.restore();
  await shutdownControlStoreWorkerClient();
  coreDb.sqlite.close();
  return {
    acceptedRoot,
    healthyWorkspaceId: healthy.id,
    healthyThreadId: healthyThread.id,
    first: { entry, attemptId, launchId, candidateLaunchId: launchId },
    pkg: admitted.pkg,
    effects,
  };
}
