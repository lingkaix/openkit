import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { isMainThread, parentPort } from 'node:worker_threads';
import {
  WORKER_CREDENTIAL_FILE_REQUIREMENT,
  WorkerCredentialReceiptSchema,
} from '@openkit/config-schema';
import { readRetainedV1, responsibleUserIdForActor, ThreadSchema } from '@openkit/protocol';
import type Database from 'better-sqlite3';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import {
  getNanoHostTransportTokenRecord,
  isNanoHostTransportIdentityActive,
} from '../auth/nanohost-transport-token-store.js';
import {
  currentScheduledTurnWorkspaceAuthority,
  currentSchedulerAdmissionWorkspaceAuthority,
  currentWorkerLineageWorkspaceAuthority,
  DeploymentAdminRequiredError,
  readCurrentWorkspacePolicy,
} from '../auth/operation-authorizer.js';
import { canDiscloseThreadToAudience, isThreadVisible } from '../auth/thread-visibility.js';
import {
  registerWorkspaceMembershipReader,
  workspaceMemberReadColumns,
} from '../auth/workspace-membership-context.js';
import { listStoredWorkspaceEvidenceBundles } from '../evidence-bundles.js';
import {
  getAttentionForRecipientInDb,
  pageAttentionForRecipientInDb,
} from '../notifications/attention.js';
import { readPolicyStatementUseCount } from '../policy/permission-decisions.js';
import {
  type CleanupProjection,
  type CleanupProjectionInput,
  type EpochObservation,
  projectCleanupItem,
  type ReadRuntimeCleanupViewInput,
  type RuntimeCleanupItem,
  type RuntimeCleanupView,
  type RuntimeSource,
  type RuntimeSourceCoverage,
  requireCleanupAdministrator,
  requireCleanupBudgets,
  runtimeSources,
} from '../runtime/administrator-cleanup-view.js';
import {
  findNamedAgentEnvironmentPackageSnapshot,
  requireAgentEnvironmentPackageSnapshot,
} from '../runtime/aep-snapshot-ledger.js';
import {
  hasCoreIdleCleanupConsumption,
  readCoreIdleDeleteReceipt,
  readSandboxReleaseRefusalFence,
} from '../runtime/core-journal-records.js';
import {
  prepareNativeExecutionEvidence,
  type ReadCheckpointNativeEvidence,
} from '../runtime/execution-attempt-checkpoint-proof.js';
import {
  isSchedulerExecutionBusyRefusal,
  listOpenSchedulerExecutionAttempts,
  listSchedulerExecutionAttemptsForTurn,
  readReleasedSandboxRefusalPredecessor,
  readSchedulerExecutionAttemptPrefix,
  requireSchedulerExecutionAttempt,
  type SchedulerExecutionAttemptRecord,
  schedulerExecutionCorrelation,
} from '../runtime/execution-attempt-records.js';
import {
  CORE_IDLE_CLEANUP_EXECUTION_DEFINITION,
  hasIdleCleanupExecution,
  listExecutionCandidates,
  readExecutionJournalEndedStep,
  readExecutionJournalInvocation,
  readExecutionJournalLinkedInspections,
  readExecutionJournalRoot,
  WORKSPACE_WORKER_TURN_EXECUTION_DEFINITION,
} from '../runtime/execution-journal.js';
import {
  inspectIdleDisposition,
  readConsumedIdleDelete,
  selectIdleCleanup,
} from '../runtime/execution-reconciler.js';
import type { ExecutionStepKind } from '../runtime/execution-step-journal.js';
import { readHarnessLoginBinding } from '../runtime/harness-login-authority.js';
import {
  assertCurrentSchedulerRetirementSelection,
  readHarnessLoginThread,
} from '../runtime/harness-login-selection.js';
import { commandInputHash } from '../runtime/idempotent-command.js';
import { nonClosedSandboxAttempts } from '../runtime/idle-cleanup-records.js';
import { nanoHostStartupDeadline } from '../runtime/nanohost-attempt-clocks.js';
import { hasNoWorkerPlacement, readResidentWorker } from '../runtime/nanohost-attempt-records.js';
import {
  hasNanoHostAttemptPreEffectProof,
  hasNanoHostUnusedFailedStartAnchorProof,
} from '../runtime/nanohost-attempt-recovery.js';
import { readNanoHostWorkspaceCaptureAnchors } from '../runtime/nanohost-capture-anchors.js';
import { readCreateOccurrence } from '../runtime/nanohost-create-journal.js';
import {
  hasAppliedLiveCreate,
  mayRetireCreateReceipt,
  readJournalCreateSubject,
} from '../runtime/nanohost-create-settlement.js';
import {
  deriveNanoHostSandboxDeleteRequestId,
  NANOHOST_SANDBOX_DELETE_OPERATION,
  nanoHostExactDeleteDigest,
  nanoHostIncarnationIdFromBackendSessionId,
} from '../runtime/nanohost-effect-identity.js';
import {
  hasRc2SandboxParticipantClaim,
  hasStoppedParticipantRun,
  inspectNanoHostHarnessContinuity,
  type NanoHostHarnessContinuityInspection,
  nanoHostPackageCompatibilityKeys,
  readConsumedNanoHostHarnessResult,
  readIdleSandboxHarnesses,
  readNanoHostHarnessCloseReceiver,
  readNanoHostHarnessSlot,
  readNanoHostIdleCloseAuthority,
  readNanoHostPreBindCensus,
  readNanoHostReadyBindingCleanup,
  readNanoHostThreadHandleLaunch,
  readUnboundNanoHostRetiredResident,
  readWarmClosingParticipant,
} from '../runtime/nanohost-harness-records.js';
import { readPriorEpochQualification } from '../runtime/nanohost-prior-epoch.js';
import {
  getNanoHostRuntimeTarget,
  requireNanoHostPhysicalEpoch,
  requireStoredNanoHostPhysicalEpoch,
} from '../runtime/nanohost-runtime-target-records.js';
import { captureThreadContinuityInSnapshot } from '../runtime/native-resume-selection.js';
import type { WorkerProviderCredentialBinding } from '../runtime/provider-credential-binding.js';
import { readWorkerTerminalFacts, readWorkerTerminalFence } from '../runtime/runtime-evidence.js';
import type { RuntimeCredentialWithdrawal } from '../runtime/types.js';
import {
  getWorkerBackendSession,
  getWorkerBackendSessionByPackage,
  matchesNanoHostSandboxBindingIncarnation,
  readNanoHostCreatorForMember,
  readNanoHostCreatorForSession,
  readNanoHostOriginalPlacement,
  readNanoHostOriginalPlacementForSandbox,
  type WorkerBackendSessionRecord,
  workerBackendImageIdentity,
} from '../runtime/worker-backend-session-records.js';
import { getWorkerControlAcceptedFinalStatus } from '../runtime/worker-control-final-receipt.js';
import { readWorkerControlDuplicateReceipt } from '../runtime/worker-control-final-status.js';
import type { WorkerControlLineage } from '../runtime/worker-control-gateway.js';
import { planWorkerControlRestore } from '../runtime/worker-control-rebuild.js';
import {
  listWorkerControlAcceptedEvents,
  workerObservationRecordId,
} from '../runtime/worker-control-records.js';
import { listWorkerControlRejectedEvidenceForWorkspace } from '../runtime/worker-control-rejected-evidence.js';
import { matchesAcceptedWorkerControlSequence } from '../runtime/worker-control-sequences.js';
import { assertCurrentWorkerCredentialAuthority } from '../runtime/worker-credential-authority.js';
import { readAdmittedWorkerImageEnvironment } from '../runtime/worker-image-settlements-records.js';
import type { WorkerStorageContributor } from '../runtime/worker-storage-binding-records.js';
import {
  getWorkerStorageBinding,
  getWorkerStorageBindingForSandbox,
  isWorkspaceWorkerStorageProvedAbsent,
  listWorkerStorageBindings,
  readWorkspaceStorageCleanupCensus,
  selectWorkerStorageBinding,
  WorkerStorageBindingError,
  type WorkerStorageSelectionInput,
} from '../runtime/worker-storage-binding-records.js';
import { listWorkspaceReconciliationRecords } from '../runtime/workspace-reconciliation-read.js';
import {
  readWorkspaceBaselineIdentity,
  readWorkspaceCollection,
  readWorkspaceSnapshotCursor,
  requireWorkspaceBaselineInitialization,
  type WorkspaceCollectionIdentity,
  WorkspaceCollectionIdentitySchema,
  type WorkspaceSnapshotCursor,
} from '../runtime/workspace-snapshot-chain.js';
import {
  findSchedulerAdmissionForTurn,
  requireSchedulerExecutionAttemptAdmissionContext,
} from '../scheduler-records.js';
import { getVaultInjectionPlan } from '../vault-injection-plans.js';
import {
  getVaultInjectionReceipt,
  listVaultInjectionReceipts,
} from '../vault-injection-receipts.js';
import {
  getCommandRequestRecordFromDb,
  readAppliedNanoHostPhysicalEpochFence,
} from './command-request-records.js';
import { readCommunicationDisclosure } from './communication-disclosure-native.js';
import { readChannelInboundProof } from './communication-inbound-native.js';
import {
  readCommunicationBinding,
  readCommunicationBindingForAccount,
  readPairingChallengeUser,
  readPendingPairingAuditInDb,
} from './communication-pairing-native.js';
import { readWorkerCollectionLoss } from './control-store-input.js';
import {
  openControlStoreProductReadHandle,
  readProduct,
  readThreadItemPosition,
} from './control-store-product-records.js';
import {
  listWorkspaceExecutionIdsByWorkId,
  readSandboxResidentByBindingRefs,
} from './control-store-read-metadata.js';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import {
  hasClosedNanoHostImageRefusalRelease,
  hasCoreWorkerFinalIntake,
  inspectAcceptedNanoHostFinalInDb,
  nanoHostTerminalReleaseWorkspaceStep,
  readCoreWorkerFailureClose,
  readOriginalWorkerRetirementCover,
  verifyNanoHostCleanupSubmitPlacement,
} from './core-journal-native.js';
import type { OpeningGeneration, ReaderGeneration } from './core-write-lifecycle.js';
import type { CoreWriteOriginalKey, CoreWriteReadbackEvidence } from './core-write-original-key.js';
import { executeProductReadback } from './core-write-readback-worker.js';
import type {
  AsyncReadResult,
  BoundedSnapshotReadRequest,
  CaptureGateReadRequest,
  CoreWriteReadQueryMap,
  CoreWriteReadQueryName,
  RetainedReadCut,
} from './core-write-reads.js';
import {
  bindCoreSqlite,
  bindWorkspaceSqlite,
  type CoreDb,
  readWorkspaceLifecycle,
  type WorkspaceDb,
} from './db.js';
import {
  coreDbPath,
  serverStoragePath,
  userDbPath,
  workspaceDbPath,
  workspaceGenerationPath,
} from './fs-layout.js';
import {
  readActiveParticipantLaunchesWithJoinCommit,
  readDurableOriginalCommitByKey,
  readDurableOriginalCommitByRequestId,
} from './lifecycle-commit-p03.js';
import { hasPendingUserMigrations } from './migrate.js';
import {
  createNanoHostCoreReads,
  executeBoundedSnapshotRead,
  matchesNativeSandboxStopReceipt,
  runInVerifiedShortSnapshot,
  type VerifiedReadOpening,
} from './nanohost-core-reads.js';
import {
  readClosedNanoHostEpochCoverage,
  readNanoHostEpochInvalidation,
} from './nanohost-epoch-invalidation-native.js';
import {
  hasExclusiveNanoHostCleanupOnly,
  readAdmittedNanoHostAttempt,
  readNanoHostCleanupOnly,
  readNanoHostInitialImageDecision,
  readNanoHostPhysicalCleanupReceipt,
  readNanoHostPreparationOccurrence,
  readNanoHostRecoveryLease,
  readRestartUnusedNanoHostPreparation,
  readUnenqueuedNanoHostCleanup,
  verifyNanoHostPreparationCleanupPlacement,
} from './nanohost-recovery-native.js';
import { readIdleReleaseAuthorization } from './nanohost-retirement-native.js';
import { readRetainedNanoHostSubmission } from './nanohost-submitted-lease.js';
import {
  inspectNanoHostWorkerBinding,
  nanoHostWorkerBindingLiveness,
  readOriginalNanoHostWorkerCoordinates,
  resolveAdmittedNanoHostFinalBinding,
  resolveAdmittedNanoHostWorkerBinding,
} from './nanohost-worker-binding.js';
import { NATIVE_THREAD_LOGIN_FEATURE, NativeThreadLoginSchema } from './native-thread-login.js';
import {
  hasLiveSandboxTurnReservation,
  hasParticipantLaunchOriginalCommit,
  readParticipantRunReservation,
  readSandboxTurnAdmission,
  releasedPreT1Bind,
} from './sandbox-turn-admission-reads.js';
import { workspaceMembers } from './schema/workspace-membership.js';
import { serverWorkProductQueries } from './server-thread-records.js';
import { readServerCallUsageIds } from './server-work-call.js';
import { inspectServerWorkContainmentEvidence } from './server-work-evidence.js';
import {
  isServerWorkPublished,
  readServerWorkIntent,
  readServerWorkLocalReceipt,
  readStagedServerWork,
} from './server-work-intents.js';
import {
  readTaskNativeExecution,
  readTaskRetirementAddressesForHarnessClose,
  readTaskRetirementAddressesForJ2,
  readTaskRetirementAddressesForSandboxStop,
} from './task-execution-census.js';
import {
  readThreadReadReceipt,
  readThreadReadReceiptByteSize,
} from './thread-read-membership-native.js';
import { readOriginalTurnRun } from './turn-launch-records.js';
import { userProductQueries } from './user-memory-records.js';
import {
  readControlWorkObservations,
  readControlWorkObservationTurnBinding,
} from './work-observations.js';
import {
  readQueuedSandboxTurn,
  readThreadResumeProof,
  reconstructDurableHarnessSessionSelection,
} from './work-turn-admission-read.js';
import { readWorkerFinalEvidenceOrNull } from './worker-control-final-status-codecs.js';
import {
  AgentEnvironmentSnapshotReadError,
  nativeProductScope,
  readNativeProduct,
  readNativeThreadItem,
  WorkspaceSystemRecordSchema,
} from './workspace-file-records.js';
import { readAdmittedTaskForTurn } from './workspace-task-native.js';

/** Only this worker can associate an owner query with an executable reader. */
function requireIdleEvidence<Value>(
  result: { state: 'ready'; value: Value } | { state: 'unavailable' }
): Value {
  if (result.state !== 'ready') throw new Error('Idle cleanup evidence unavailable.');
  return result.value;
}

function idleRelease(pair: NativeCorePair, anchor: WorkerBackendSessionRecord) {
  const creator = readNanoHostCreatorForSession(pair, anchor);
  const release = creator && readIdleReleaseAuthorization(pair.core, anchor, creator);
  if (!release) return null;
  const stopped = matchesNativeSandboxStopReceipt(pair.sqlite, {
    objectId: release.result.incarnationId,
    originalKey: release.result.requestId,
    meta: {
      sandboxBindingRef: anchor.sandboxBindingRef,
      deleteRequestId: release.result.requestId,
    },
  });
  return { ...release, stopped };
}

const userQueries = {
  'user.statement-uses': (
    db: import('./db.js').UserDb,
    reference: Parameters<typeof readPolicyStatementUseCount>[1]
  ) => readPolicyStatementUseCount(db, reference),
  'user.command-receipt': getCommandRequestRecordFromDb,
  ...userProductQueries,
  'user.readiness': (db: import('./db.js').UserDb) => !hasPendingUserMigrations(db.sqlite),
  'user.thread-membership': readThreadReadReceipt,
  'user.thread-window': (
    db: import('./db.js').UserDb,
    workspaceId: string,
    threadId: string,
    maxBytes: number
  ) => {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new Error('Invalid receipt budget.');
    const bytes = readThreadReadReceiptByteSize(db, workspaceId, threadId);
    return {
      bytes,
      items: bytes > maxBytes ? null : readThreadReadReceipt(db, workspaceId, threadId),
    };
  },
} as const;
function residentLaunches(sqlite: Database.Database, sandboxBindingRef: string) {
  return drizzle(sqlite)
    .values<string[]>(sql`SELECT p.launch_id FROM participant_launches p
          JOIN sandbox_runtime_records s ON s.sandbox_runtime_id=p.sandbox_incarnation
          WHERE s.sandbox_binding_ref=${sandboxBindingRef} AND p.state IN ('claimed','closing')`)
    .flat();
}
/** Only known state and opaque target columns enter the projection, never private payloads. */
const sourceSelects: Record<Exclude<RuntimeSource, 'execution-attempt'>, string> = {
  'backend-session': `SELECT attempt_id, workspace_id, thread_id, turn_id, launch_id,
    state, workspace_handoff_state, physical_cleaned_at, updated_at, runtime_target_id,
    origin_physical_epoch, deployment_id
    FROM worker_backend_sessions ORDER BY attempt_id LIMIT ?`,
  'harness-handle': `SELECT harness_handle_id, launch_id,
    workspace_id, thread_id, participant_state, occupied_turn_id, cleanup_state, updated_at
    FROM harness_residency ORDER BY harness_handle_id LIMIT ?`,
  'sandbox-runtime': `SELECT sandbox_runtime_id, runtime_target_id, lifecycle_state,
    health_state, drain_state, cleanup_state, updated_at, origin_physical_epoch
    FROM sandbox_runtime_records ORDER BY sandbox_runtime_id LIMIT ?`,
  'worker-storage': `SELECT storage_ref, workspace_id, runtime_target_id, state, revision,
    purged_at, updated_at,
    (current_sandbox_binding_ref IS NULL AND current_work_slot_ref IS NULL) AS unattached,
    EXISTS (SELECT 1 FROM worker_storage_contributors AS contributor
      WHERE contributor.storage_ref = worker_storage_bindings.storage_ref) AS has_contributors
    FROM worker_storage_bindings ORDER BY storage_ref LIMIT ?`,
};

/** Worker-only. Both handles are already inside their verified short snapshots. */
function projectRuntimeCleanupView(
  coreDb: CoreDb,
  params: CleanupProjectionInput,
  native?: Database.Database
): CleanupProjection {
  try {
    const view = projectSources({ ...params, coreDb, now: new Date(params.observedAt) }, native);
    return { kind: 'view', view };
  } catch (error) {
    return {
      kind:
        error instanceof DeploymentAdminRequiredError
          ? 'denied'
          : error instanceof RangeError
            ? 'budget'
            : 'unavailable',
    };
  }
}

function projectSources(
  input: ReadRuntimeCleanupViewInput,
  native: Database.Database | undefined
): RuntimeCleanupView {
  requireCleanupAdministrator(input);
  const observedAt = input.now.toISOString();
  requireCleanupBudgets(input);
  const result: RuntimeCleanupView = {
    observedAt,
    items: [],
    sources: runtimeSources.map((source) => ({
      source,
      availability: 'available',
      incomplete: false,
      reasons: [],
    })),
    incomplete: false,
  };
  // Stage at most one bounded prefix, reserving the complete five-source envelope. Unvisited
  // source facts are provisional until the loop observes them or records its stopping reason.
  // Coverage flags can grow; the final admission below tightens only the staged prefix.
  if (metadataBytes(result) > input.maxBytes) {
    throw new RangeError('The runtime cleanup byte budget cannot carry source coverage.');
  }

  let itemBytes = 0;
  let remainingWork = input.maxEntries + 1;
  let exhausted: 'count_limit' | 'byte_limit' | undefined;
  function markUnavailable(coverage: RuntimeSourceCoverage) {
    coverage.availability = 'unavailable';
    coverage.incomplete = true;
    coverage.reasons = ['source_unavailable'];
  }

  function observeSource(coverage: RuntimeSourceCoverage, sqlite: Database.Database) {
    // A denied source must never become a successful partial disclosure, even after a limit.
    requireCleanupAdministrator(input);
    if (exhausted || result.items.length === input.maxEntries || remainingWork === 0) {
      markUnavailable(coverage);
      coverage.reasons.unshift(exhausted ?? 'count_limit');
      return;
    }
    try {
      if (coverage.source !== 'sandbox-runtime') {
        input.coreDb.sqlite.prepare('SELECT status FROM workspace_registry LIMIT 0').get();
      }
      const limit = Math.min(input.maxEntries - result.items.length + 1, remainingWork);
      const rows =
        coverage.source === 'execution-attempt'
          ? readSchedulerExecutionAttemptPrefix(input.coreDb, limit)
          : sqlite.prepare(sourceSelects[coverage.source]).iterate(limit);
      for (const row of rows) {
        remainingWork -= 1;
        if (result.items.length === input.maxEntries) {
          exhausted = 'count_limit';
          break;
        }
        const facts =
          coverage.source === 'execution-attempt'
            ? projectAttempt((row as () => SchedulerExecutionAttemptRecord)())
            : row;
        const item = projectRecord(input.coreDb, sqlite, coverage.source, facts, observedAt);
        const addedBytes = jsonBytes(item) + (result.items.length > 0 ? 1 : 0);
        if (metadataBytes(result) + itemBytes + addedBytes > input.maxBytes) {
          exhausted = 'byte_limit';
          break;
        }
        result.items.push(item);
        itemBytes += addedBytes;
      }
      if (remainingWork === 0 && !exhausted) exhausted = 'count_limit';
      if (exhausted) {
        coverage.incomplete = true;
        coverage.reasons = [exhausted];
      }
    } catch {
      // Keep previously admitted rows. No identifier from the unavailable record is returned.
      markUnavailable(coverage);
    }
    if (metadataBytes(result) + itemBytes > input.maxBytes) exhausted = 'byte_limit';
  }

  const [execution, ...nativeSources] = result.sources;
  observeSource(execution!, input.coreDb.sqlite);
  for (const source of nativeSources) {
    if (native) observeSource(source, native);
    else {
      requireCleanupAdministrator(input);
      markUnavailable(source);
      if (exhausted || result.items.length === input.maxEntries)
        source.reasons.unshift(exhausted ?? 'count_limit');
    }
  }
  requireCleanupAdministrator(input);
  result.incomplete = result.sources.some((source) => source.incomplete);
  // Admission includes actual coverage metadata, not only item bytes. No new source reads or
  // retries occur while trimming at most maxEntries already validated observations.
  while (jsonBytes(result) > input.maxBytes && result.items.length > 0) {
    const omitted = result.items.pop()!;
    const coverage = result.sources.find((entry) => entry.source === omitted.source)!;
    coverage.incomplete = true;
    if (!coverage.reasons.includes('byte_limit')) coverage.reasons.push('byte_limit');
    result.incomplete = true;
  }
  if (jsonBytes(result) > input.maxBytes) {
    throw new RangeError('The runtime cleanup byte budget cannot carry source coverage.');
  }
  return result;
}

/** Measures the exact compact JSON encoding used by the shared response bound. */
function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

/** Reserves every known coverage fact before staging another item. */
function metadataBytes(result: RuntimeCleanupView): number {
  return jsonBytes({
    ...result,
    items: [],
    incomplete: result.sources.some((source) => source.incomplete),
  });
}

function projectAttempt(attempt: SchedulerExecutionAttemptRecord) {
  return {
    attempt_id: attempt.attemptId,
    workspace_id: attempt.workspaceId,
    thread_id: attempt.threadId,
    turn_id: attempt.turnId,
    launch_id: attempt.launchId,
    phase: attempt.phase,
    disposition: attempt.disposition,
    updated_at: attempt.updatedAt,
  };
}

/** The registry status, not the lifecycle projection, selects the retirement reader. */
function cleanupWorkspaceStatus(core: CoreDb, workspaceId: string): string | undefined {
  return core.sqlite
    .prepare('SELECT status FROM workspace_registry WHERE workspace_id = ?')
    .pluck()
    .get(workspaceId) as string | undefined;
}

/** Admits a fixed source target before the public schema selects its known fields. */
function projectRecord(
  coreDb: CoreDb,
  sourceDb: Database.Database,
  source: RuntimeSource,
  raw: unknown,
  observedAt: string
): RuntimeCleanupItem {
  const row = raw as Record<string, unknown>;
  if (source !== 'sandbox-runtime') {
    const status =
      typeof row.workspace_id === 'string'
        ? cleanupWorkspaceStatus(coreDb, row.workspace_id)
        : undefined;
    if (!status || !['active', 'deleting', 'deleted', 'retired'].includes(status)) {
      throw new Error('Cleanup source scope is unavailable.');
    }
  }
  if (source === 'worker-storage' && row.has_contributors !== 0) {
    // Legacy private-volume metadata still depends on current contributor/Thread source access.
    // Core rows alone cannot establish that audience; this read never opens Workspace content.
    throw new Error('Cleanup source audience is unavailable.');
  }
  const epoch =
    source === 'backend-session' || source === 'sandbox-runtime'
      ? observeEpoch(sourceDb, row)
      : undefined;
  return projectCleanupItem(epoch, source, row, observedAt);
}

/**
 * Compares only current, owner-qualified stored Epoch witnesses. A disconnected target or a
 * different deployment cannot turn old source state into current cleanup proof.
 */
function observeEpoch(sqlite: Database.Database, row: Record<string, unknown>): EpochObservation {
  try {
    if (typeof row.runtime_target_id !== 'string' || typeof row.origin_physical_epoch !== 'string')
      return { relation: 'unknown', reason: 'missing' };
    requireStoredNanoHostPhysicalEpoch(row.origin_physical_epoch);
    const target = getNanoHostRuntimeTarget({ sqlite }, row.runtime_target_id);
    if (!target) return { relation: 'unknown', reason: 'missing' };
    if (row.deployment_id !== undefined && target.deploymentId !== row.deployment_id)
      return { relation: 'unknown', reason: 'contradictory' };
    if (!target.predecessorFenced || !target.ready || !target.freshEmpty || !target.physicalEpoch)
      return { relation: 'unknown', reason: 'stale' };
    requireNanoHostPhysicalEpoch(target.physicalEpoch);
    return {
      relation: target.physicalEpoch === row.origin_physical_epoch ? 'same' : 'different',
      reason: 'missing',
    };
  } catch {
    return { relation: 'unknown', reason: 'unavailable' };
  }
}

const localOwnerQueries = {
  'nanohost.fencing-target': (sqlite: Database.Database, identityId: string) => {
    const rows = drizzle(sqlite).all<{ targetId: string }>(sql`
      SELECT target_id AS targetId FROM nanohost_runtime_targets
      WHERE identity_id = ${identityId} LIMIT 2
    `);
    if (!rows.length) return null;
    if (rows.length !== 1) throw new Error('Ambiguous NanoHost fencing target.');
    const target = getNanoHostRuntimeTarget({ sqlite }, rows[0]!.targetId);
    if (!target || target.identityId !== identityId)
      throw new Error('NanoHost fencing identity changed.');
    return { targetId: target.targetId, connectionGeneration: target.connectionGeneration };
  },
  'nanohost.physical-epoch-fence': (
    sqlite: Database.Database,
    placement: Parameters<typeof readAppliedNanoHostPhysicalEpochFence>[0],
    fenceRef: string | null
  ) => readAppliedNanoHostPhysicalEpochFence(placement, fenceRef, sqlite),
  'nanohost.unknown-close': (
    sqlite: Database.Database,
    binding: {
      harnessInstanceId: string;
      harnessBindingRef: string;
      launchId: string;
      harnessHandleId: string;
    }
  ) =>
    !!sqlite
      .prepare(
        `SELECT operation_id AS operationId FROM harness_instance_records
               WHERE harness_instance_id = ? AND harness_binding_ref = ?
                 AND operation = 'session.close' AND operation_state = 'unknown'
                 AND operation_id IS NOT NULL
                 AND json_extract(command_body_json, '$.launchId') = ?
                 AND json_extract(command_body_json, '$.harnessHandleId') = ?`
      )
      .get(
        binding.harnessInstanceId,
        binding.harnessBindingRef,
        binding.launchId,
        binding.harnessHandleId
      ),
  'nanohost.stop-committed': (
    sqlite: Database.Database,
    requestId: string,
    sandboxBindingRef: string,
    incarnationId: string,
    originPhysicalEpoch: string
  ) => {
    const committed = readDurableOriginalCommitByKey(sqlite, `stop-complete:${requestId}`);
    if (
      committed?.ownerModule !== 'Execution' ||
      committed.objectName !== 'Sandbox' ||
      committed.committedState !== 'Stopped' ||
      committed.requestId !== requestId ||
      (committed.edgeId !== 'S12' && committed.edgeId !== 'S13')
    )
      return false;
    const exact = JSON.parse(committed.intentJson);
    return (
      exact.sandboxBindingRef === sandboxBindingRef &&
      exact.sandboxRuntimeId === incarnationId &&
      exact.originPhysicalEpoch === originPhysicalEpoch &&
      exact.proofKind === 'stopped_ack'
    );
  },
  'nanohost.absent-operations': (sqlite: Database.Database, sandboxRuntimeId: string) =>
    sqlite
      .prepare(
        `SELECT harness_binding_ref AS harnessBindingRef, operation_state AS operationState,
                operation_id AS operationId
         FROM harness_instance_records WHERE sandbox_runtime_id = ?`
      )
      .all(sandboxRuntimeId) as Array<{
      readonly harnessBindingRef: string;
      readonly operationId: string | null;
      readonly operationState: string;
    }>,
  'nanohost.durable-sandbox': (
    sqlite: Database.Database,
    packageSnapshotId: string,
    incarnation: string
  ) => {
    const owner = { sqlite };
    return {
      anchor: getWorkerBackendSessionByPackage(owner, packageSnapshotId),
      durableSandbox: owner.sqlite
        .prepare(
          `SELECT s.sandbox_binding_ref AS sandboxBindingRef,
                s.sandbox_runtime_id AS sandboxRuntimeId,
                s.sandbox_compatibility_key AS sandboxCompatibilityKey,
                s.runtime_target_id AS runtimeTargetId,
                t.deployment_id AS deploymentId,
                s.lifecycle_state AS lifecycleState,
                s.health_state AS healthState,
                s.drain_state AS drainState,
                s.cleanup_state AS cleanupState,
                s.origin_physical_epoch AS originPhysicalEpoch,
                s.updated_at AS updatedAt
         FROM sandbox_runtime_records s
         LEFT JOIN nanohost_runtime_targets t ON t.target_id = s.runtime_target_id
         WHERE s.sandbox_runtime_id = ?`
        )
        .get(incarnation) as
        | {
            readonly cleanupState: string;
            readonly deploymentId: string | null;
            readonly drainState: string;
            readonly healthState: string;
            readonly lifecycleState: string;
            readonly originPhysicalEpoch: string;
            readonly runtimeTargetId: string;
            readonly sandboxBindingRef: string;
            readonly sandboxCompatibilityKey: string;
            readonly sandboxRuntimeId: string;
            readonly updatedAt: string;
          }
        | undefined,
    };
  },
  'nanohost.ready-handles': (sqlite: Database.Database, bindingRef: string) =>
    drizzle(sqlite).all(sql`
      SELECT b.launch_id AS launchId,
        b.harness_handle_id AS harnessHandleId,
        h.harness_instance_id AS harnessInstanceId, h.harness_binding_ref AS harnessBindingRef,
        h.harness_compatibility_key AS harnessCompatibilityKey, b.native_handle_digest AS nativeHandleDigest
      FROM harness_handles b JOIN harness_instance_records h ON h.harness_instance_id = b.harness_instance_id
      JOIN sandbox_runtime_records s ON s.sandbox_runtime_id = h.sandbox_runtime_id
      WHERE s.sandbox_binding_ref = ${bindingRef} AND b.native_handle_state = 'ready'`) as Array<
      Omit<NanoHostHarnessContinuityInspection, 'reusable'>
    >,
  'nanohost.close-sandbox': (sqlite: Database.Database, bindingRef: string) =>
    sqlite
      .prepare(
        `SELECT sandbox_runtime_id AS id, drain_state AS drainState FROM sandbox_runtime_records WHERE sandbox_binding_ref=?`
      )
      .get(bindingRef) as { id: string; drainState: string } | undefined,
  'nanohost.disposed-unused': (sqlite: Database.Database, binding: string, attemptId: string) =>
    residentLaunches(sqlite, binding).length === 0 &&
    !!sqlite
      .prepare("SELECT 1 FROM sandbox_participants WHERE attempt_id=? AND state='disposed' LIMIT 1")
      .get(attemptId),
  'nanohost.failed-reservations': (
    sqlite: Database.Database,
    workspaceId: string,
    launchId: string,
    threadId: string,
    deploymentId: string,
    runtimeTargetId: string
  ) =>
    listWorkerStorageBindings({ sqlite }, { authorizeContributor: () => true, workspaceId }).filter(
      (binding) =>
        (binding.state === 'attached' || binding.state === 'unknown') &&
        binding.reservationLaunchId === launchId &&
        binding.currentThreadId === threadId &&
        binding.deploymentId === deploymentId &&
        binding.runtimeTargetId === runtimeTargetId
    ),
  'nanohost.resident-launches': residentLaunches,

  'nanohost.run-admission': readSandboxTurnAdmission,
  'nanohost.previous-session': (
    sqlite: Database.Database,
    input: {
      launchId: string;
      packageSnapshotId: string;
      sandboxBindingRef: string;
      runtimeTargetId: string;
      originPhysicalEpoch: string;
    }
  ) =>
    drizzle(sqlite).get<{ attemptId: string; packageSnapshotId: string }>(sql`
              SELECT attempt_id AS attemptId, package_snapshot_id AS packageSnapshotId
              FROM worker_backend_sessions w WHERE launch_id=${input.launchId}
                AND package_snapshot_id<>${input.packageSnapshotId}
                AND sandbox_binding_ref=${input.sandboxBindingRef}
                AND runtime_target_id=${input.runtimeTargetId}
                AND origin_physical_epoch=${input.originPhysicalEpoch}
                AND NOT EXISTS (${releasedPreT1Bind(sql`w.attempt_id`)})
              ORDER BY created_at DESC, attempt_id DESC LIMIT 1`),
  'nanohost.create-intent': (sqlite: Database.Database, exactRequestId: string) => {
    const original = readDurableOriginalCommitByKey(sqlite, `create:${exactRequestId}`);
    if (!original) return null;
    const retained = JSON.parse(original.intentJson) as {
      attemptId?: string;
      originPhysicalEpoch?: string;
      sandboxRuntimeId?: string;
      storageRef?: string;
      attachmentGeneration?: number;
    };
    const placement = retained.attemptId
      ? getWorkerBackendSession({ sqlite }, retained.attemptId)?.originalPlacement
      : undefined;
    if (placement && placement.incarnationId !== retained.sandboxRuntimeId) return null;
    return retained;
  },
  'nanohost.create-settled': (sqlite: Database.Database, requestId: string) =>
    readDurableOriginalCommitByRequestId(sqlite, requestId)?.originalKey.startsWith(
      'create-settle:'
    ) ?? false,
  'nanohost.harness-close-drain': (
    sqlite: Database.Database,
    incarnation: string,
    binding: string,
    targetId: string,
    epoch: string,
    claimedAt: string,
    instanceId: string,
    harnessRef: string
  ) => ({
    target: getNanoHostRuntimeTarget({ sqlite }, targetId),
    matches: !!sqlite
      .prepare(`SELECT 1 FROM sandbox_runtime_records s
          JOIN harness_instance_records h ON h.sandbox_runtime_id=s.sandbox_runtime_id
          WHERE s.sandbox_runtime_id=? AND s.sandbox_binding_ref=? AND s.runtime_target_id=?
          AND s.origin_physical_epoch=? AND s.updated_at=? AND s.drain_state='draining'
          AND s.lifecycle_state='open' AND s.health_state='ready' AND s.cleanup_state='clean'
          AND h.harness_instance_id=? AND h.harness_binding_ref=? AND h.lifecycle_state='open'
          AND h.drain_state='draining' AND h.active_turn_count=0`)
      .get(incarnation, binding, targetId, epoch, claimedAt, instanceId, harnessRef),
  }),
  'nanohost.member-creator': (
    sqlite: Database.Database,
    backendSessionId: string,
    attemptId: string
  ) => readNanoHostCreatorForMember({ sqlite }, backendSessionId, attemptId),

  'nanohost.matches-incarnation': (
    sqlite: Database.Database,
    bindingRef: string,
    backendSessionId: string
  ) => matchesNanoHostSandboxBindingIncarnation({ sqlite }, bindingRef, backendSessionId),
  'nanohost.retired-resident': (
    sqlite: Database.Database,
    bindingRef: string,
    workspaceId: string
  ) => readUnboundNanoHostRetiredResident({ sqlite }, bindingRef, workspaceId),
  'nanohost.prebind-census': (
    sqlite: Database.Database,
    input: Parameters<typeof readNanoHostPreBindCensus>[1]
  ) => readNanoHostPreBindCensus({ sqlite }, input),
  'nanohost.retained-harness': (
    sqlite: Database.Database,
    sandboxKey: string,
    harnessKey: string
  ) =>
    !!sqlite
      .prepare(`SELECT 1 FROM sandbox_runtime_records s
           JOIN harness_instance_records h ON h.sandbox_runtime_id = s.sandbox_runtime_id
           WHERE s.sandbox_compatibility_key = ? AND h.harness_compatibility_key = ?
             AND s.lifecycle_state <> 'stopped'`)
      .get(sandboxKey, harnessKey),
  'nanohost.warm-closing': (
    sqlite: Database.Database,
    instanceId: string,
    body: Parameters<typeof readWarmClosingParticipant>[2]
  ) => readWarmClosingParticipant({ sqlite }, instanceId, body),
  'nanohost.control-omission': (
    sqlite: Database.Database,
    input: Parameters<typeof matchesAcceptedWorkerControlSequence>[1]
  ) => matchesAcceptedWorkerControlSequence({ sqlite }, input),
  'nanohost.workspace-deletion-volumes': (sqlite: Database.Database, workspaceId: string) =>
    readWorkspaceStorageCleanupCensus({ sqlite }, workspaceId),
  'nanohost.workspace-storage-absent': (sqlite: Database.Database, workspaceId: string) =>
    isWorkspaceWorkerStorageProvedAbsent({ sqlite }, workspaceId),
  'nanohost.rejected-evidence': (sqlite: Database.Database, workspaceId: string) =>
    listWorkerControlRejectedEvidenceForWorkspace({ sqlite }, workspaceId),

  'communication.binding': readCommunicationBinding,
  'communication.account': readCommunicationBindingForAccount,
  'communication.challenge-user': readPairingChallengeUser,
  'communication.disclosure': readCommunicationDisclosure,
  'communication.inbound-proof': readChannelInboundProof,
  'communication.delivery': (sqlite: Database.Database, id: string, userId: string) =>
    getAttentionForRecipientInDb(sqlite, id, userId, () => true),
  'communication.recipient-page': (
    sqlite: Database.Database,
    userId: string,
    page: Parameters<typeof pageAttentionForRecipientInDb>[2]
  ) => pageAttentionForRecipientInDb(sqlite, userId, page, () => true),
  'nanohost.available': (_db: Database.Database) => true,
  'nanohost.resident-worker': readResidentWorker,
  'nanohost.deletion-volume': (sqlite: Database.Database, storageRef: string) => {
    const binding = getWorkerStorageBinding({ sqlite }, { storageRef });
    const target =
      binding?.state === 'purge-pending'
        ? getNanoHostRuntimeTarget({ sqlite }, binding.runtimeTargetId)
        : null;
    return { binding, target };
  },
  'nanohost.checkpoint-effects': (
    sqlite: Database.Database,
    requests: readonly Parameters<ReadCheckpointNativeEvidence>[]
  ) => {
    const read = prepareNativeExecutionEvidence(sqlite);
    return requests.map(([turnId, leases]) => read(turnId, leases));
  },
  'nanohost.containment-members': (
    sqlite: Database.Database,
    backendSessionIds: readonly string[]
  ) => {
    const selectedSessions = new Set<string>();
    for (const backendSessionId of backendSessionIds) {
      const members = drizzle(sqlite).all(sql`SELECT b.launch_id AS launchId,
          b.schema_version AS schemaVersion, h.schema_version AS harnessSchemaVersion
          FROM harness_handles b
          JOIN harness_instance_records h ON h.harness_instance_id=b.harness_instance_id
          WHERE h.sandbox_runtime_id=${nanoHostIncarnationIdFromBackendSessionId(backendSessionId)}`) as {
        launchId: string;
        schemaVersion: unknown;
        harnessSchemaVersion: unknown;
      }[];
      for (const row of members) {
        readRetainedV1(row, () => row);
        readRetainedV1({ schemaVersion: row.harnessSchemaVersion }, () => row);
        selectedSessions.add(row.launchId);
      }
    }
    return [...selectedSessions];
  },
  'nanohost.containment-placement': (sqlite: Database.Database, attemptId: string) => {
    const member = getWorkerBackendSession({ sqlite }, attemptId);
    const placement = member && readNanoHostCreatorForSession({ sqlite }, member);
    return member && placement ? { member, placement } : null;
  },
  'nanohost.containment-resident': (
    sqlite: Database.Database,
    binding: string,
    epoch: string | null
  ) =>
    !!drizzle(sqlite).get(
      sql`SELECT 1 FROM sandbox_runtime_records WHERE sandbox_binding_ref=${binding} AND (${epoch} IS NULL OR origin_physical_epoch=${epoch}) AND lifecycle_state<>'stopped'`
    ),
  'nanohost.launch-committed': hasParticipantLaunchOriginalCommit,
  'nanohost.worker-events': (sqlite: Database.Database, lineage: WorkerControlLineage) =>
    listWorkerControlAcceptedEvents({ sqlite }, lineage),
  'nanohost.refusal-anchor': (
    sqlite: Database.Database,
    attemptId: string,
    storageRef: string | null
  ) => ({
    anchor: getWorkerBackendSession({ sqlite }, attemptId),
    hold: storageRef === null ? null : getWorkerStorageBinding({ sqlite }, { storageRef }),
  }),
  'nanohost.image-environment': (
    sqlite: Database.Database,
    input: {
      readonly imageDigest: string | null;
      readonly inputDigest: string;
      readonly mode: 'defaults' | 'audience';
    }
  ) => {
    let digest = input.imageDigest;
    if (!digest) {
      const matches = drizzle(sqlite).all<{ imageDigest: string }>(
        sql`SELECT DISTINCT image_digest AS imageDigest FROM worker_image_settlements WHERE input_digest=${input.inputDigest} AND outcome='success' AND native_environment_json IS NOT NULL LIMIT 2`
      );
      if (matches.length === 1) digest = matches[0]!.imageDigest;
    }
    const defaults = digest ? readAdmittedWorkerImageEnvironment({ sqlite }, digest) : null;
    const rows =
      !defaults || input.mode !== 'audience'
        ? []
        : (drizzle(
            sqlite
          ).all(sql`SELECT b.schema_version AS schemaVersion, h.schema_version AS harnessSchemaVersion, b.workspace_id AS workspaceId, b.thread_id AS threadId, b.participant_state AS participantState, b.cleanup_state AS cleanupState, h.lifecycle_state AS harnessState, s.lifecycle_state AS sandboxState, t.ready AS targetReady, t.physical_epoch AS physicalEpoch, s.origin_physical_epoch AS originEpoch,
        b.native_environment_json AS environment, b.native_environment_applied AS applied FROM harness_residency b JOIN harness_instance_records h ON h.harness_instance_id = b.harness_instance_id LEFT JOIN sandbox_runtime_records s ON s.sandbox_runtime_id = h.sandbox_runtime_id LEFT JOIN nanohost_runtime_targets t ON t.target_id = s.runtime_target_id WHERE b.native_environment_json IS NOT NULL`) as {
            schemaVersion: unknown;
            harnessSchemaVersion: unknown;
            workspaceId: string;
            threadId: string;
            participantState: string | null;
            cleanupState: string;
            harnessState: string;
            sandboxState: string | null;
            targetReady: number | null;
            physicalEpoch: string | null;
            originEpoch: string | null;
            environment: string;
            applied: number;
          }[]);

    return { defaults, rows };
  },
  'nanohost.simulator-target': (sqlite: Database.Database) => {
    const rows = drizzle(sqlite).all<{ targetId: string }>(
      sql`SELECT target_id AS targetId FROM nanohost_runtime_targets WHERE ready=1 AND fresh_empty=1 AND predecessor_fenced=1 LIMIT 2`
    );
    return rows.length === 1 ? rows[0]! : null;
  },
  'nanohost.simulator-final': (
    sqlite: Database.Database,
    attemptId: string,
    lineage: WorkerControlLineage
  ) => ({
    backendSession: getWorkerBackendSession({ sqlite }, attemptId),
    accepted: getWorkerControlAcceptedFinalStatus({ sqlite }, lineage),
  }),
  'nanohost.thread-handle': (
    sqlite: Database.Database,
    scope: Parameters<typeof readNanoHostThreadHandleLaunch>[1]
  ) => readNanoHostThreadHandleLaunch({ sqlite }, scope),
  'nanohost.continuity-targets': (sqlite: Database.Database) =>
    sqlite
      .prepare(
        `SELECT predecessor_fenced AS predecessorFenced, ready, physical_epoch AS physicalEpoch
         FROM nanohost_runtime_targets`
      )
      .all() as Array<{ physicalEpoch: string | null; predecessorFenced: 0 | 1; ready: 0 | 1 }>,
  'nanohost.capture-anchors': (sqlite: Database.Database, binding: string) =>
    readNanoHostWorkspaceCaptureAnchors({ sqlite }, binding),
  'nanohost.sandbox-storage': (sqlite: Database.Database, sandboxBindingRef: string) =>
    getWorkerStorageBindingForSandbox({ sqlite }, { sandboxBindingRef }),
  'nanohost.worker-peers': (sqlite: Database.Database, scope: WorkerControlLineage) => {
    if (getWorkerControlAcceptedFinalStatus({ sqlite }, scope)) return null;
    return drizzle(sqlite).all(sql`
      SELECT peer.harness_handle_id AS bindingId,
             m.agent_id AS agentId,peer.launch_id AS launchId, peer.workspace_id AS workspaceId,
             peer.thread_id AS threadId, peer_harness.adapter_id AS runtime
      FROM harness_residency caller
      JOIN harness_instance_records caller_harness ON caller_harness.harness_instance_id = caller.harness_instance_id
      JOIN sandbox_runtime_records physical ON physical.sandbox_runtime_id = caller_harness.sandbox_runtime_id
      JOIN nanohost_runtime_targets target ON target.target_id = physical.runtime_target_id
      JOIN harness_instance_records peer_harness ON peer_harness.sandbox_runtime_id = caller_harness.sandbox_runtime_id
      JOIN harness_handles peer ON peer.harness_instance_id = peer_harness.harness_instance_id
      JOIN participant_launches m ON m.harness_handle_id=peer.harness_handle_id AND m.launch_id=peer.launch_id
       AND m.workspace_id=peer.workspace_id AND m.thread_id=peer.thread_id AND m.state='claimed' AND m.sandbox_incarnation=physical.sandbox_runtime_id
      WHERE caller.workspace_id = ${scope.workspaceId} AND caller.thread_id = ${scope.threadId} AND caller.launch_id = ${scope.launchId}
        AND caller.occupied_turn_id = ${scope.turnId} AND caller.occupied_turn_id IS NOT NULL AND caller.occupied_attempt_id IS NOT NULL
        AND target.ready=1 AND target.fresh_empty=1 AND target.predecessor_fenced=1
        AND target.physical_epoch=physical.origin_physical_epoch
        AND peer.launch_id <> caller.launch_id
      ORDER BY peer.harness_handle_id
    `) as Array<{
      bindingId: string;
      agentId: string;
      launchId: string;
      workspaceId: string;
      threadId: string;
      runtime: string;
    }>;
  },
  'nanohost.worker-final': (sqlite: Database.Database, lineage: WorkerControlLineage) =>
    getWorkerControlAcceptedFinalStatus({ sqlite }, lineage),
  'nanohost.worker-duplicate': (
    sqlite: Database.Database,
    lineage: WorkerControlLineage,
    operation: 'artifact_notice' | 'supply_refresh_ack',
    recordKey: string
  ) => readWorkerControlDuplicateReceipt({ sqlite }, lineage, operation, recordKey),
  'nanohost.observation-evidence': (
    sqlite: Database.Database,
    lineage: WorkerControlLineage,
    sequence: number,
    fingerprint: string
  ) => {
    const existing = drizzle(sqlite).get<{
      schemaVersion: unknown;
      recordJson: string;
    }>(sql`SELECT schema_version AS schemaVersion, record_json AS recordJson
      FROM worker_control_records WHERE launch_id=${lineage.launchId} AND package_snapshot_id=${lineage.packageSnapshotId}
      AND operation='event_append' AND record_key=${String(sequence)}`);
    const fingerprintMatches = matchesAcceptedWorkerControlSequence(
      { sqlite },
      { lineage, sequence, fingerprint, operation: 'event_append' }
    );
    const bindings = drizzle(sqlite).all<{
      attemptId: string;
    }>(sql`SELECT attempt_id AS attemptId FROM worker_backend_sessions
      WHERE workspace_id=${lineage.workspaceId} AND thread_id=${lineage.threadId} AND turn_id=${lineage.turnId}
      AND launch_id=${lineage.launchId} AND package_snapshot_id=${lineage.packageSnapshotId} LIMIT 2`);
    const backend =
      bindings.length === 1 ? getWorkerBackendSession({ sqlite }, bindings[0]!.attemptId) : null;
    const identity = backend ? workerBackendImageIdentity(backend.backendLineage) : null;
    const digest = identity?.match(/(?:^|@)(sha256:[a-f0-9]{64})$/)?.[1];
    return { existing, fingerprintMatches, digest };
  },
  'nanohost.bind-reservation': (sqlite: Database.Database, attemptId: string) =>
    readParticipantRunReservation(sqlite, attemptId)?.kind === 'bind',
  'nanohost.turn-effects': (sqlite: Database.Database, turnId: string) =>
    readTaskNativeExecution(sqlite, turnId, () => true),
  'nanohost.report-owner': (sqlite: Database.Database, launchId: string) =>
    drizzle(sqlite).all<{ attemptId: string; packageId: string }>(sql`
 SELECT p.attempt_id AS attemptId,w.package_snapshot_id AS packageId
 FROM participant_launches p JOIN worker_backend_sessions w ON p.attempt_id=w.attempt_id
 AND w.launch_id=p.launch_id AND w.workspace_id=p.workspace_id AND w.thread_id=p.thread_id AND w.turn_id=p.turn_id
 WHERE p.launch_id=${launchId} AND p.state IN ('claimed','closing') LIMIT 2`),
  'nanohost.idle-creator': (
    sqlite: Database.Database,
    session: Parameters<ReturnType<typeof createNanoHostCoreReads>['readCreator']>[0]
  ) => requireIdleEvidence(createNanoHostCoreReads(sqlite).readCreator(session)),
  'nanohost.resident-placement': (sqlite: Database.Database, storageRef: string) => {
    const binding = getWorkerStorageBinding({ sqlite }, { storageRef });
    const ref = binding?.currentSandboxBindingRef;
    const placement = ref
      ? drizzle(sqlite).get<{ imageDigest: string; health: string; cleanup: string }>(sql`
      SELECT image_digest AS imageDigest, health_state AS health, cleanup_state AS cleanup
      FROM sandbox_runtime_records WHERE sandbox_binding_ref = ${ref}`)
      : undefined;
    return { binding, placement };
  },
  // Thread visibility stays with the calling store. Restrict the candidate set before transfer.
  'nanohost.environment-list': (sqlite: Database.Database, workspaceId: string, userId: string) =>
    listWorkerStorageBindings(
      { sqlite },
      {
        workspaceId,
        authorizeContributor: (c) =>
          c.workspaceId === workspaceId && c.responsibleUserId === userId,
      }
    ),
  'nanohost.environment-group': (
    sqlite: Database.Database,
    replaceNow: { workspaceId: string; threadId: string }
  ) => {
    const selectedRows = drizzle(
      sqlite
    ).all(sql`SELECT b.thread_id AS threadId, b.occupied_turn_id AS turnId,
              s.sandbox_runtime_id AS sandboxRuntimeId,
              s.sandbox_binding_ref AS sandboxBindingRef
       FROM harness_residency b
       JOIN harness_instance_records h ON h.harness_instance_id = b.harness_instance_id
       JOIN sandbox_runtime_records s ON s.sandbox_runtime_id = h.sandbox_runtime_id
       WHERE b.workspace_id = ${replaceNow.workspaceId} AND b.thread_id = ${replaceNow.threadId}
         AND b.participant_state='claimed'`) as Array<{
      readonly sandboxBindingRef: string;
      readonly sandboxRuntimeId: string;
      readonly threadId: string;
      readonly turnId: string | null;
    }>;
    if (selectedRows.length !== 1) return null;
    const selected = selectedRows[0]!;
    const memberRows = drizzle(
      sqlite
    ).all(sql`SELECT b.workspace_id AS workspaceId, b.thread_id AS threadId,
              b.occupied_turn_id AS turnId
       FROM harness_residency b
       JOIN harness_instance_records h ON h.harness_instance_id = b.harness_instance_id
       WHERE h.sandbox_runtime_id = ${selected.sandboxRuntimeId}
         AND b.participant_state IS NOT NULL
       ORDER BY b.thread_id, b.harness_handle_id`) as Array<{
      readonly threadId: string;
      readonly turnId: string | null;
      readonly workspaceId: string;
    }>;
    const binding = getWorkerStorageBindingForSandbox(
      { sqlite },
      {
        sandboxBindingRef: selected.sandboxBindingRef,
      }
    );
    return { selected, memberRows, binding };
  },
  'nanohost.environment-audiences': (sqlite: Database.Database, storageRefs: readonly string[]) =>
    storageRefs.map((storageRef) => getWorkerStorageBinding({ sqlite }, { storageRef })),
  'nanohost.environment-selection': (
    sqlite: Database.Database,
    input: Omit<WorkerStorageSelectionInput, 'layout' | 'authorizeContributor'>
  ) => {
    const owner = { sqlite };
    const binding = getWorkerStorageBinding(owner, { storageRef: input.storageRef });
    if (!binding || binding.workspaceId !== input.workspaceId || binding.state === 'purged')
      return null;
    const sameAudience = (c: (typeof binding.contributors)[number]) =>
      c.workspaceId === input.workspaceId && c.responsibleUserId === input.responsibleUserId;
    if (!binding.contributors.every(sameAudience)) return null;
    try {
      const selected = selectWorkerStorageBinding(owner, {
        ...input,
        layout: binding.layout,
        authorizeContributor: sameAudience,
      });
      return { binding: selected, refusal: null };
    } catch (error) {
      if (!(error instanceof WorkerStorageBindingError)) throw error;
      return { binding, refusal: { code: error.code, message: error.message } };
    }
  },
  'nanohost.attachment-evidence': (sqlite: Database.Database, storageRef: string) => {
    try {
      return {
        kind: 'binding',
        binding: getWorkerStorageBinding({ sqlite }, { storageRef }),
      } as const;
    } catch (error) {
      if (error instanceof WorkerStorageBindingError)
        return { kind: 'refused', code: error.code, message: error.message } as const;
      if (error instanceof TypeError && error.message === 'Unsupported retained record format.')
        return { kind: 'unsupported' } as const;
      throw error;
    }
  },
  'nanohost.transport-identity': (
    sqlite: Database.Database,
    identityId: string,
    deploymentId: string
  ) => isNanoHostTransportIdentityActive({ sqlite }, identityId, deploymentId),
  'nanohost.transport-delivery': (sqlite: Database.Database, tokenId: string) => {
    const token = getNanoHostTransportTokenRecord({ sqlite }, tokenId);
    if (
      !token ||
      !isNanoHostTransportIdentityActive(
        { sqlite },
        token.ownerNanoHostIdentityId,
        token.deploymentId
      )
    )
      return null;
    const row = sqlite
      .prepare(
        'SELECT COUNT(*) AS count FROM nanohost_transport_tokens WHERE owner_nanohost_identity_id = ? AND deployment_id = ?'
      )
      .get(token.ownerNanoHostIdentityId, token.deploymentId) as { count: number };
    return { token, issuanceGeneration: row.count };
  },
  'nanohost.sandbox-resident': readSandboxResidentByBindingRefs,
  'nanohost.epoch-coverage': readClosedNanoHostEpochCoverage,
  'nanohost.epoch-invalidation': readNanoHostEpochInvalidation,
  'nanohost.retirement-harness-close': readTaskRetirementAddressesForHarnessClose,
  'nanohost.retirement-sandbox-stop': readTaskRetirementAddressesForSandboxStop,
  'nanohost.retirement-j2': readTaskRetirementAddressesForJ2,
  'nanohost.retirement-idle-attempt': (sqlite: Database.Database, attemptId: string) => {
    const session = getWorkerBackendSession({ sqlite }, attemptId);
    return session?.originalPlacement
      ? readTaskRetirementAddressesForSandboxStop(sqlite, session.originalPlacement.incarnationId)
      : [];
  },
  'nanohost.backend-launch-state': (sqlite: Database.Database, attemptId: string) => {
    try {
      return getWorkerBackendSession({ sqlite }, attemptId);
    } catch (error) {
      if (error instanceof TypeError && error.message === 'Unsupported retained record format.')
        return 'unsupported' as const;
      throw error;
    }
  },
  'server-work.intent': readServerWorkIntent,
  'server-work.observation-binding': (
    sqlite: Database.Database,
    threadId: string,
    turnId: string
  ) => readControlWorkObservationTurnBinding(sqlite, { kind: 'server' }, { threadId, turnId }),
  'server-work.observation-cutoff': (sqlite: Database.Database, threadId: string, turnId: string) =>
    readControlWorkObservationTurnBinding(sqlite, { kind: 'server' }, { threadId, turnId }).turn
      .observationCutoff?.summary,
  'server-work.staged': readStagedServerWork,
  'server-work.local-receipt': readServerWorkLocalReceipt,
  'server-work.usage-ids': readServerCallUsageIds,
  'server-work.published': isServerWorkPublished,
  'server-work.containment': inspectServerWorkContainmentEvidence,
  'communication.pending-pairing-audit': readPendingPairingAuditInDb,
} as const;

const ownerQueries: typeof localOwnerQueries & typeof serverWorkProductQueries = {
  ...localOwnerQueries,
  ...serverWorkProductQueries,
};

type NativeCorePair = { core: CoreDb; sqlite: Database.Database };
function cleanupObservation(
  { core, sqlite }: NativeCorePair,
  attempt: ReturnType<typeof requireSchedulerExecutionAttempt>,
  unenqueued: import('./nanohost-recovery-codecs.js').NanoHostUnenqueuedTurnStart | null,
  workspace?: WorkspaceDb
) {
  const actual = requireSchedulerExecutionAttempt(core, attempt.attemptId);
  const original = readNanoHostCleanupOnly(sqlite, actual);
  const target = original && getNanoHostRuntimeTarget({ sqlite }, original.session.runtimeTargetId);
  if (
    !original ||
    !target ||
    !target.ready ||
    !target.freshEmpty ||
    !target.predecessorFenced ||
    !target.physicalEpoch ||
    !isDeepStrictEqual(actual, attempt) ||
    core.sqlite
      .prepare(`SELECT 1 FROM scheduler_execution_attempts
          WHERE attempt_id<>? AND phase<>'closed' AND
            (turn_id=? OR launch_id=? OR binding_ref=?) LIMIT 1`)
      .get(attempt.attemptId, attempt.turnId, attempt.launchId, attempt.bindingRef) ||
    (unenqueued
      ? !readUnenqueuedNanoHostCleanup(sqlite, actual, original, target, unenqueued)
      : !workspace && !hasExclusiveNanoHostCleanupOnly(sqlite, original.session))
  )
    return null;
  if (workspace) {
    if (workspace.workspaceId !== attempt.workspaceId) return null;
    const pkg = findNamedAgentEnvironmentPackageSnapshot(
      workspace,
      actual.workspaceId,
      original.session.launchId,
      original.session.packageSnapshotId
    );
    if (
      !pkg ||
      !readNanoHostReadyBindingCleanup(
        core,
        sqlite,
        workspace,
        pkg.snapshot,
        actual,
        original,
        target
      )
    )
      return null;
  }
  return { ...original, target };
}

function hasCleanupClaim({ core, sqlite }: NativeCorePair, attemptId: string) {
  const original = readRetainedNanoHostSubmission(core, attemptId);
  if (!original) return false;
  const { session, proof } = readNanoHostRecoveryLease(sqlite, original.lease);
  return ['cleanup-pending', 'cleanup-failed'].includes(session.state) && !!proof.cleanupOccurrence;
}

function submittedAttempt({ core, sqlite }: NativeCorePair, attemptId: string) {
  const original = readRetainedNanoHostSubmission(core, attemptId);
  if (!original) throw new Error('Missing original NanoHost submission.');
  return readNanoHostRecoveryLease(sqlite, original.lease).attempt;
}
/** Keep only the original fields compared at fixed-effect admission and delivery. */
function fixedEffectAttempt(core: CoreDb, attemptId: string) {
  const {
    phase,
    backendId,
    launchId,
    workspaceId,
    threadId,
    turnId,
    inputRef,
    bindingRef,
    deadline,
  } = requireSchedulerExecutionAttempt(core, attemptId);
  return {
    attemptId,
    phase,
    backendId,
    launchId,
    workspaceId,
    threadId,
    turnId,
    inputRef,
    bindingRef,
    deadline,
  };
}

/** A snapshot belongs to the latest admitted attempt for its immutable input. */
function packageAttemptId(core: CoreDb, packageSnapshotId: string) {
  const row = drizzle(core.sqlite).get<{ attemptId: string }>(sql`
    SELECT attempt_id AS attemptId FROM scheduler_execution_attempts
    WHERE input_ref = ${packageSnapshotId}
    ORDER BY created_at DESC, attempt_id DESC LIMIT 1`);
  return row?.attemptId ?? null;
}

function harnessProvenance({ core, sqlite }: NativeCorePair, attemptId: string, launchId: string) {
  const anchor = getWorkerBackendSession({ sqlite }, attemptId);
  const durableReservation = readParticipantRunReservation(sqlite, attemptId);
  const attachment = drizzle(sqlite).get(sql`SELECT b.harness_handle_id AS harnessHandleId,
              b.binding_compatibility_key AS bindingCompatibilityKey,
              b.workspace_id AS workspaceId, b.thread_id AS threadId,
              b.native_handle_state AS nativeHandleState, b.native_handle_digest AS nativeHandleDigest,
              h.harness_instance_id AS harnessInstanceId, h.harness_binding_ref AS harnessBindingRef,
              h.harness_compatibility_key AS harnessCompatibilityKey,
              s.sandbox_compatibility_key AS sandboxCompatibilityKey,
              s.sandbox_runtime_id AS sandboxRuntimeId,
              s.sandbox_binding_ref AS sandboxBindingRef, s.runtime_target_id AS runtimeTargetId,
              s.origin_physical_epoch AS originPhysicalEpoch,
              t.deployment_id AS deploymentId
       FROM harness_handles b
       JOIN harness_instance_records h ON h.harness_instance_id = b.harness_instance_id
       JOIN sandbox_runtime_records s ON s.sandbox_runtime_id = h.sandbox_runtime_id
       JOIN nanohost_runtime_targets t ON t.target_id = s.runtime_target_id
       WHERE b.launch_id = ${launchId}`) as
    | {
        harnessHandleId: string;
        bindingCompatibilityKey: string;
        workspaceId: string;
        threadId: string;
        nativeHandleState: string;
        nativeHandleDigest: string | null;
        harnessInstanceId: string;
        harnessBindingRef: string;
        harnessCompatibilityKey: string;
        sandboxCompatibilityKey: string;
        sandboxRuntimeId: string;
        sandboxBindingRef: string;
        runtimeTargetId: string;
        originPhysicalEpoch: string;
        deploymentId: string;
      }
    | undefined;
  const lease = core.sqlite
    .prepare(
      `SELECT workspace_id AS workspaceId, thread_id AS threadId, turn_id AS turnId,
              launch_id AS launchId, input_ref AS inputRef,
              binding_ref AS bindingRef
       FROM scheduler_execution_attempts WHERE attempt_id = ?`
    )
    .get(attemptId) as
    | {
        workspaceId: string;
        threadId: string;
        turnId: string;
        launchId: string;
        inputRef: string;
        bindingRef: string;
      }
    | undefined;
  const admission = lease
    ? requireSchedulerExecutionAttemptAdmissionContext(core, attemptId)
    : undefined;
  const packageAttempt = lease?.inputRef ? packageAttemptId(core, lease.inputRef) : null;
  return { anchor, durableReservation, attachment, lease, admission, packageAttempt };
}
function releaseProof(
  { core, sqlite }: NativeCorePair,
  expected: ReturnType<typeof requireSchedulerExecutionAttempt>,
  anchor: WorkerBackendSessionRecord,
  workspace?: WorkspaceDb
) {
  const attempt = requireSchedulerExecutionAttempt(core, expected.attemptId);
  const owner = { sqlite };
  if (
    !isDeepStrictEqual(expected, attempt) ||
    !isDeepStrictEqual(getWorkerBackendSession(owner, attempt.attemptId), anchor)
  )
    return null;
  const original = readRetainedNanoHostSubmission(core, attempt.attemptId);
  const target = getNanoHostRuntimeTarget(owner, anchor.runtimeTargetId);
  if (!target) return null;
  const preparation = readNanoHostCleanupOnly(sqlite, attempt);
  if (!original) {
    // A pre-T1 BIND releases the accepted preparation by its run end, not a Host delete.
    if (
      preparation &&
      !preparation.proof &&
      attempt.terminalCause === 'restart-interrupted' &&
      attempt.deadline === null &&
      attempt.disposition === 'accepted'
    ) {
      return (
        drizzle(owner.sqlite).get<{ released: number }>(releasedPreT1Bind(attempt.attemptId)) ??
        null
      );
    }
    const cleanup = preparation?.proof?.physicalCleanup;
    if (!preparation?.proof?.readyBindingProof || !cleanup) return null;
    if (!workspace) return 'workspace' as const;
    const pkg = findNamedAgentEnvironmentPackageSnapshot(
      workspace,
      attempt.workspaceId,
      anchor.launchId,
      anchor.packageSnapshotId
    );
    return pkg &&
      readNanoHostReadyBindingCleanup(
        core,
        owner.sqlite,
        workspace,
        pkg.snapshot,
        attempt,
        preparation,
        target
      )
      ? cleanup
      : null;
  }
  const verifyPlacement = (session: WorkerBackendSessionRecord) =>
    verifyNanoHostCleanupSubmitPlacement(core, owner.sqlite, original.lease, session);
  if (preparation) {
    const cleanup = preparation.proof?.physicalCleanup;
    return cleanup &&
      verifyNanoHostPreparationCleanupPlacement(
        original.lease,
        preparation.session,
        cleanup,
        target
      ) &&
      verifyPlacement(preparation.session)
      ? cleanup
      : null;
  }
  const physical = readNanoHostPhysicalCleanupReceipt(
    owner.sqlite,
    original.lease,
    target,
    verifyPlacement
  );
  if (
    physical &&
    'proofKind' in physical.cleanup &&
    physical.cleanup.proofKind === 'worker-retirement-coverage'
  ) {
    if (!workspace) return 'workspace' as const;
    const coverage = readOriginalWorkerRetirementCover(owner, workspace, attempt);
    if (
      !coverage ||
      coverage.acknowledgement.coverDigest !== physical.cleanup.coverDigest ||
      !isDeepStrictEqual(coverage.acknowledgement.retirementRef, physical.cleanup.retirementRef)
    )
      return null;
  }
  return physical;
}
type CredentialConsumer = Parameters<typeof assertCurrentWorkerCredentialAuthority>[1];

interface FileDeclarationRef {
  readonly declarationId: string;
  readonly targetPath: string;
  readonly referenceId: string;
  readonly version: number;
}

/** The file body is not part of the read protocol. Only the declared material generation is. */
function runtimeFileExpiry(core: CoreDb, consumer: CredentialConsumer, file: FileDeclarationRef) {
  const declaration = consumer.credentials.declarations.find(
    (item) => item.id === file.declarationId
  );
  if (declaration?.visibility !== 'runtime-file' || declaration.targetPath !== file.targetPath)
    throw new Error('Credential carriage contradicts its admitted declaration.');
  const { grant, reference } = assertCurrentWorkerCredentialAuthority(
    core,
    consumer,
    () => new Date().toISOString(),
    declaration
  );
  if (
    grant.grantId !== declaration.vaultGrantId ||
    reference.referenceId !== file.referenceId ||
    reference.currentVersion !== file.version
  )
    throw new Error('Credential carriage material generation changed.');
  return grant.expiresAt;
}

/** Verify persisted Provider authority in the same snapshot as the calling launch or delivery. */
function providerExpiry(
  core: CoreDb,
  consumer: CredentialConsumer,
  binding: WorkerProviderCredentialBinding
) {
  const declaration = consumer.credentials.declarations.find(
    (value) => value.id === binding.declarationId
  );
  if (!declaration || declaration.visibility !== 'sandbox-provider')
    throw new Error('Provider declaration is unavailable.');
  const { grant, reference } = assertCurrentWorkerCredentialAuthority(
    core,
    consumer,
    () => new Date().toISOString(),
    declaration
  );
  const plan = getVaultInjectionPlan(core, binding.planId);
  if (
    grant.grantId !== binding.grantId ||
    reference.referenceId !== binding.vaultReferenceId ||
    reference.currentVersion !== binding.materialVersion ||
    !plan ||
    plan.status !== 'active' ||
    plan.grantId !== binding.grantId ||
    plan.packageSnapshotId !== consumer.snapshotId ||
    plan.injectionVisibility !== 'backend-provider' ||
    plan.targetEnvVarName !== binding.credentialKey ||
    !currentWorkerLineageWorkspaceAuthority(
      core,
      { ...consumer.scope, packageSnapshotId: consumer.snapshotId },
      'network.egress',
      true
    )
  )
    throw new Error(
      'Provider supply has no current exact grant, generation and network authority.'
    );
  return grant.expiresAt;
}

function carriageCredentials(core: CoreDb, consumer: CredentialConsumer) {
  return consumer.credentials.declarations.map((declaration) => {
    const { grant, reference } = assertCurrentWorkerCredentialAuthority(
      core,
      consumer,
      () => new Date().toISOString(),
      declaration
    );
    return {
      id: declaration.id,
      expiresAt: grant.expiresAt,
      referenceId: reference.referenceId,
      currentVersion: reference.currentVersion,
    };
  });
}

const pairedQueries = {
  'nanohost.core-prebind-selection': (
    { core, sqlite }: NativeCorePair,
    lineage: Parameters<typeof findSchedulerAdmissionForTurn>[1],
    sandboxCompatibilityKey: string
  ) => {
    const incoming = findSchedulerAdmissionForTurn(core, lineage);
    const choice = incoming?.workerStorageChoice;
    if (!incoming || choice?.kind === 'fresh') return null;
    const owner = { sqlite };
    const binding =
      choice?.kind === 'selected'
        ? getWorkerStorageBinding(owner, { storageRef: choice.storageRef })
        : null;
    const selected =
      choice?.kind !== 'selected'
        ? readNanoHostPreBindCensus(owner, { sandboxCompatibilityKey })
        : binding?.currentSandboxBindingRef
          ? readNanoHostPreBindCensus(owner, {
              sandboxBindingRef: binding.currentSandboxBindingRef,
            })
          : null;
    return { queueEntryId: incoming.queueEntryId, choice, selected };
  },
  'nanohost.core-handle-evidence': (
    { sqlite }: NativeCorePair,
    input: {
      harnessHandleId: string;
      harnessInstanceId: string;
      launchId: string;
      workspaceId: string;
      threadId: string;
    }
  ) => {
    const row = sqlite
      .prepare(`SELECT schema_version AS schemaVersion,runtime_env_check_versions_json AS versions,
      inference_loopback_credential_digest AS inference,capability_loopback_credential_digest AS capability
      FROM harness_handles WHERE harness_handle_id=? AND harness_instance_id=? AND launch_id=? AND workspace_id=? AND thread_id=?`)
      .get(
        input.harnessHandleId,
        input.harnessInstanceId,
        input.launchId,
        input.workspaceId,
        input.threadId
      ) as
      | {
          schemaVersion: unknown;
          versions: string | null;
          inference: string | null;
          capability: string | null;
        }
      | undefined;
    if (row) readRetainedV1(row, () => row);
    return row;
  },
  'nanohost.core-idle-started': ({ core }: NativeCorePair, requestId: string) =>
    !!drizzle(core.sqlite).get(
      sql`SELECT 1 FROM control_executions WHERE id = ${'idle-cleanup:' + requestId}`
    ),
  'nanohost.core-idle-retained': (
    { core }: NativeCorePair,
    requestId: string,
    attemptId: string
  ) => {
    const original = readExecutionJournalInvocation(core, {
      execution: { owner: { kind: 'server' }, executionId: 'idle-cleanup:' + requestId },
      stepId: 'effect:' + requestId,
    });
    if (original.control.attemptId !== attemptId || original.carriage.requestId !== requestId)
      throw new Error('Retained idle Delete has a different original owner.');
    return original.state === 'completed' || original.state === 'failed'
      ? (readCoreIdleDeleteReceipt(core, original)?.result ?? null)
      : null;
  },
  'nanohost.core-package-attempt': ({ core }: NativeCorePair, snapshotId: string) => {
    const id = packageAttemptId(core, snapshotId);
    return id ? fixedEffectAttempt(core, id) : null;
  },
  'nanohost.core-startup-refusal': (
    { core, sqlite }: NativeCorePair,
    expected: SchedulerExecutionAttemptRecord,
    targetId: string
  ) => {
    const original = readRetainedNanoHostSubmission(core, expected.attemptId);
    const target = getNanoHostRuntimeTarget({ sqlite }, targetId);
    if (
      !original ||
      !isDeepStrictEqual(original.lease.attempt, expected) ||
      !target?.physicalEpoch ||
      String(target.connectionGeneration) !== original.lease.grant.generation
    )
      return null;
    return {
      requestId: original.requestId,
      operationId: original.lease.grant.operationId,
      physicalEpoch: target.physicalEpoch,
      deploymentId: target.deploymentId,
      connectionGeneration: target.connectionGeneration,
    };
  },
  'nanohost.core-placement-target': (
    { core, sqlite }: NativeCorePair,
    attemptId: string,
    targetId: string
  ) => ({
    attempt: requireSchedulerExecutionAttempt(core, attemptId),
    target: getNanoHostRuntimeTarget({ sqlite }, targetId),
  }),
  'nanohost.core-slot-candidate': ({ core }: NativeCorePair, attemptId: string) => {
    const attempt = requireSchedulerExecutionAttempt(core, attemptId);
    return attempt.phase === 'closing' &&
      attempt.disposition === 'unknown' &&
      attempt.deadline === null
      ? attempt
      : null;
  },
  'nanohost.core-backend-epoch': (
    { core, sqlite }: NativeCorePair,
    targetId: string,
    snapshotId: string
  ) => {
    const attemptId = packageAttemptId(core, snapshotId);
    return {
      session: attemptId ? getWorkerBackendSession({ sqlite }, attemptId) : null,
      target: getNanoHostRuntimeTarget({ sqlite }, targetId),
    };
  },
  'nanohost.core-idle-candidates': ({ core, sqlite }: NativeCorePair, cursor: string | null) => {
    const limit = 128;
    const draining = requireIdleEvidence(
      createNanoHostCoreReads(sqlite).listDrainingResidents(cursor, limit)
    );
    // Stopped residents leave the draining index before Core can consume their outbox row.
    // Merge the pending keys into the same binding page so a crash needs no new Host sequence.
    const pending = drizzle(core.sqlite).all<{ binding: string }>(sql`
      SELECT DISTINCT json_extract(s.invocation_json, '$.carriage.bindingRef') AS binding
      FROM control_executions r JOIN control_execution_steps s
        ON s.execution_id=r.id AND s.step_id='effect:' || r.work_id
      WHERE r.id GLOB 'idle-cleanup:*' AND r.definition_version=${CORE_IDLE_CLEANUP_EXECUTION_DEFINITION}
        AND r.phase <> 'closed' AND s.state='intent'
        AND json_extract(s.invocation_json, '$.carriage.operation')='sandbox.delete'
        AND json_extract(s.invocation_json, '$.carriage.bindingRef') > ${cursor ?? ''}
      ORDER BY binding LIMIT ${limit + 1}`);
    const bindings = [
      ...new Set([...draining.bindings, ...pending.map((row) => row.binding)]),
    ].sort();
    return listExecutionCandidates(core, cursor, {
      state: 'ready',
      value: {
        bindings: bindings.slice(0, limit),
        next: bindings.length > limit || draining.next !== null ? bindings[limit - 1]! : null,
      },
    });
  },
  'nanohost.core-cleanup-anchor': (
    { core, sqlite }: NativeCorePair,
    snapshotId: string,
    options: { wholeSandbox?: boolean; inspectIdle?: boolean; participants?: boolean }
  ) => {
    const attemptId = packageAttemptId(core, snapshotId);
    if (!attemptId) throw new Error('Cleanup has no durable admission.');
    const attempt = requireSchedulerExecutionAttempt(core, attemptId);
    const anchor = getWorkerBackendSession({ sqlite }, attemptId);
    const creator = anchor && readNanoHostCreatorForSession({ sqlite }, anchor);
    return {
      attempt,
      anchor,
      creator,
      launches:
        options.participants && anchor ? residentLaunches(sqlite, anchor.sandboxBindingRef) : null,
      stopped: !!options.wholeSandbox && !!anchor && hasStoppedParticipantRun({ sqlite }, anchor),
      idleStarted:
        !!options.inspectIdle &&
        !!anchor &&
        attempt.phase === 'closed' &&
        hasIdleCleanupExecution(core, anchor, creator),
    };
  },
  'nanohost.core-proof-anchor': (
    { core, sqlite }: NativeCorePair,
    inspection: { harnessHandleId: string; harnessInstanceId: string; launchId: string },
    retirement: { sandboxBindingRef: string; originPhysicalEpoch: string } | null
  ) => {
    const anchors = drizzle(sqlite).all<
      Pick<
        WorkerBackendSessionRecord,
        | 'attemptId'
        | 'workspaceId'
        | 'threadId'
        | 'turnId'
        | 'packageSnapshotId'
        | 'sandboxBindingRef'
        | 'runtimeTargetId'
        | 'originPhysicalEpoch'
      > & { schemaVersion: unknown }
    >(sql`SELECT a.schema_version AS schemaVersion, a.attempt_id AS attemptId,
          a.workspace_id AS workspaceId, a.thread_id AS threadId,
          a.turn_id AS turnId, a.package_snapshot_id AS packageSnapshotId,
          a.sandbox_binding_ref AS sandboxBindingRef, a.runtime_target_id AS runtimeTargetId,
          a.origin_physical_epoch AS originPhysicalEpoch FROM participant_launches p
          JOIN worker_backend_sessions a ON a.attempt_id=p.run_occurrence_id AND a.attempt_id=p.attempt_id AND a.workspace_id=p.workspace_id AND a.thread_id=p.thread_id AND a.turn_id=p.turn_id AND a.launch_id=p.launch_id
          JOIN sandbox_runtime_records s ON s.sandbox_runtime_id=p.sandbox_incarnation AND s.sandbox_binding_ref=a.sandbox_binding_ref
          AND s.runtime_target_id=a.runtime_target_id AND s.origin_physical_epoch=a.origin_physical_epoch
          WHERE p.harness_handle_id=${inspection.harnessHandleId} AND p.harness_instance_id=${inspection.harnessInstanceId}
          AND p.launch_id=${inspection.launchId} AND p.state IN ('claimed','closing')
          LIMIT 2`);
    const anchor = anchors[0];
    if (
      !anchor ||
      anchors.length !== 1 ||
      (retirement &&
        (anchor.sandboxBindingRef !== retirement.sandboxBindingRef ||
          anchor.originPhysicalEpoch !== retirement.originPhysicalEpoch))
    )
      return null;
    readRetainedV1(anchor, () => anchor);
    return {
      anchor,
      workspaceStatus: cleanupWorkspaceStatus(core, anchor.workspaceId),
      storage: getWorkerStorageBindingForSandbox(
        { sqlite },
        { sandboxBindingRef: anchor.sandboxBindingRef }
      ),
      unused: !!drizzle(sqlite).get(releasedPreT1Bind(anchor.attemptId)),
    };
  },
  'nanohost.core-idle-owner': (
    { core, sqlite }: NativeCorePair,
    snapshotId: string,
    candidate: Parameters<typeof selectIdleCleanup>[2] | 'journal' | null
  ) => {
    const attemptId = packageAttemptId(core, snapshotId);
    if (!attemptId) throw new Error('Idle cleanup has no admitted package.');
    const attempt = requireSchedulerExecutionAttempt(core, attemptId);
    const anchor = getWorkerBackendSession({ sqlite }, attemptId);
    if (
      !anchor ||
      anchor.packageSnapshotId !== snapshotId ||
      anchor.workspaceId !== attempt.workspaceId ||
      anchor.threadId !== attempt.threadId ||
      anchor.turnId !== attempt.turnId ||
      anchor.launchId !== attempt.launchId ||
      anchor.sandboxBindingRef !== attempt.bindingRef ||
      attempt.inputRef !== snapshotId
    )
      throw new Error('Idle cleanup lost its exact attempt and resident.');
    const refusal = readSandboxReleaseRefusalFence(
      core,
      anchor.sandboxBindingRef,
      anchor.runtimeTargetId,
      anchor.originPhysicalEpoch,
      attemptId
    );
    const owner = {
      anchor,
      refusal,
      workspaceStatus: cleanupWorkspaceStatus(core, anchor.workspaceId),
      triggerActor:
        candidate === 'journal'
          ? requireSchedulerExecutionAttemptAdmissionContext(core, attemptId).triggerActor
          : null,
      closed: attempt.phase === 'closed' && !!attempt.fenceRef,
    };
    if (!candidate || candidate === 'journal')
      return { ...owner, root: null, consumedOperation: null, sameEpoch: false, release: null };
    const { ref } = candidate;
    if (ref.execution.owner.kind !== 'server')
      throw new Error('Idle cleanup requires its Core journal.');
    const root = readExecutionJournalRoot(core, ref.execution);
    const original = readExecutionJournalInvocation(core, ref);
    if (
      root.revision !== candidate.revision ||
      original.control.attemptId !== attemptId ||
      original.control.target?.targetId !== anchor.runtimeTargetId ||
      original.carriage.bindingRef !== anchor.sandboxBindingRef
    )
      throw new Error('Selected idle cleanup revision or owner changed.');
    const consumedOperation =
      original.state === 'completed' &&
      original.control.outputRefs.length === 1 &&
      /^sha256:[0-9a-f]{64}$/.test(original.control.outputRefs[0]!) &&
      hasCoreIdleCleanupConsumption(core, original)
        ? original.carriage.operation
        : null;
    const target = getNanoHostRuntimeTarget({ sqlite }, anchor.runtimeTargetId);
    const sameEpoch =
      !!target?.ready &&
      target.predecessorFenced &&
      target.physicalEpoch === anchor.originPhysicalEpoch;
    const release =
      original.carriage.operation === NANOHOST_SANDBOX_DELETE_OPERATION
        ? idleRelease({ core, sqlite }, anchor)
        : null;
    return { ...owner, root, consumedOperation, sameEpoch, release };
  },
  'nanohost.core-idle-selection': (
    { core, sqlite }: NativeCorePair,
    candidate: Parameters<typeof selectIdleCleanup>[2]
  ) =>
    selectIdleCleanup(core, createNanoHostCoreReads(sqlite), candidate, (session) => {
      const release = idleRelease({ core, sqlite }, session);
      if (!release) return null;
      return release.stopped ? (release.pending ? 'pump' : null) : 'release';
    }) ?? null,
  'nanohost.core-idle-disposition': (
    { core, sqlite }: NativeCorePair,
    identity: Parameters<typeof inspectIdleDisposition>[2]
  ) => inspectIdleDisposition(core, createNanoHostCoreReads(sqlite), identity),
  'nanohost.core-steer-evidence': (pair: NativeCorePair, workspaceId: string, threadId: string) => {
    const { sqlite } = pair;
    const rows = drizzle(
      sqlite
    ).all(sql`SELECT b.occupied_turn_id AS turnId, h.schema_version AS version,h.operation,h.operation_state AS state,
          h.command_body_json AS command,h.result_json AS result,
          b.occupied_attempt_id AS attempt,b.harness_handle_id AS binding,b.launch_id AS session,
          b.next_turn_sequence AS sequence
          FROM harness_residency b
          JOIN harness_instance_records h ON h.harness_instance_id=b.harness_instance_id
          JOIN sandbox_runtime_records s ON s.sandbox_runtime_id=h.sandbox_runtime_id
          JOIN nanohost_runtime_targets t ON t.target_id=s.runtime_target_id
          WHERE b.workspace_id=${workspaceId} AND b.thread_id=${threadId} AND h.operation='turn.steer' AND b.occupied_turn_id IS NOT NULL
            AND t.ready=1 AND t.fresh_empty=1 AND t.predecessor_fenced=1
            AND t.physical_epoch=s.origin_physical_epoch AND h.lifecycle_state='open'`) as {
      turnId: string;
      version: number;
      operation: string;
      state: string;
      command: string;
      result: string | null;
      attempt: string;
      binding: string;
      session: string;
      sequence: number;
    }[];
    return rows.map((row) => {
      try {
        const {
          lastAcceptedHeartbeatAt,
          startupDeadline,
          heartbeatDeadline,
          phase,
          recoveryState,
          workspaceId,
          threadId,
          turnId,
          launchId,
          inputRef,
        } = submittedAttempt(pair, row.attempt);
        return {
          ...row,
          lease: {
            lastAcceptedHeartbeatAt,
            startupDeadline,
            heartbeatDeadline,
            phase,
            recoveryState,
            workspaceId,
            threadId,
            turnId,
            launchId,
            inputRef,
          },
        };
      } catch {
        return { ...row, lease: null };
      }
    });
  },
  'nanohost.core-provenance': harnessProvenance,
  'nanohost.core-helper-comparison': (
    { core, sqlite }: NativeCorePair,
    lineage: WorkerControlLineage,
    receiptId: string
  ) => {
    if (getWorkerControlAcceptedFinalStatus({ sqlite }, lineage)) return false;
    const receipt = getVaultInjectionReceipt(core, receiptId);
    return (
      !!receipt &&
      receipt.launchId === lineage.launchId &&
      receipt.backendSummary.startsWith('credential-helper:') &&
      receipt.backendSummary.endsWith(':get-produced')
    );
  },
  'nanohost.core-closing-owner': (
    { core, sqlite }: NativeCorePair,
    backendId: string,
    correlationHash: string,
    attemptId: string
  ) => {
    const attempt = requireSchedulerExecutionAttempt(core, attemptId);
    if (
      attempt.phase !== 'closing' ||
      attempt.backendId !== backendId ||
      commandInputHash(schedulerExecutionCorrelation(attempt)) !== correlationHash
    )
      return null;
    return { attempt, anchor: getWorkerBackendSession({ sqlite }, attemptId) };
  },
  'nanohost.core-release-resident': (
    { core, sqlite }: NativeCorePair,
    expected: SchedulerExecutionAttemptRecord,
    anchor: WorkerBackendSessionRecord
  ) => {
    const { attemptId, launchId } = expected;
    if (
      !launchId ||
      !isDeepStrictEqual(requireSchedulerExecutionAttempt(core, attemptId), expected) ||
      !isDeepStrictEqual(getWorkerBackendSession({ sqlite }, attemptId), anchor)
    )
      return null;
    const resident = drizzle(
      sqlite
    ).get(sql`SELECT b.run_end_at AS endedAt, b.run_occurrence_id AS runId, b.cleanup_state AS cleanupState,
      b.occupied_turn_id AS turnId, b.occupied_attempt_id AS attemptId, h.lifecycle_state AS harnessState,
      h.drain_state AS drainState, s.cleanup_state AS sandboxCleanup
      FROM harness_residency b JOIN harness_instance_records h ON h.harness_instance_id = b.harness_instance_id
      JOIN sandbox_runtime_records s ON s.sandbox_runtime_id = h.sandbox_runtime_id WHERE b.launch_id = ${launchId}`) as
      | {
          endedAt: string | null;
          runId: string | null;
          cleanupState: string;
          turnId: string | null;
          attemptId: string | null;
          harnessState: string;
          drainState: string;
          sandboxCleanup: string;
        }
      | undefined;
    return { resident };
  },
  'nanohost.core-release-proof': (
    pair: NativeCorePair,
    attempt: Parameters<typeof releaseProof>[1],
    anchor: WorkerBackendSessionRecord
  ) => releaseProof(pair, attempt, anchor),
  'nanohost.core-idle-delete': (
    { core, sqlite }: NativeCorePair,
    anchor: WorkerBackendSessionRecord
  ) => {
    const current = getWorkerBackendSession({ sqlite }, anchor.attemptId);
    if (
      !current ||
      current.backendSessionId !== anchor.backendSessionId ||
      current.packageSnapshotId !== anchor.packageSnapshotId ||
      current.workspaceId !== anchor.workspaceId ||
      current.threadId !== anchor.threadId ||
      current.launchId !== anchor.launchId ||
      current.sandboxBindingRef !== anchor.sandboxBindingRef ||
      current.originPhysicalEpoch !== anchor.originPhysicalEpoch ||
      current.runtimeTargetId !== anchor.runtimeTargetId ||
      current.deploymentId !== anchor.deploymentId
    )
      return null;
    const creator = readNanoHostCreatorForSession({ sqlite }, current);
    return creator && readConsumedIdleDelete(core, current, creator);
  },
  'nanohost.core-cleanup-state': (
    { core, sqlite }: NativeCorePair,
    input: {
      attemptId: string;
      backendId: string;
      launchId: string;
      packageSnapshotId: string;
      targetId: string;
    }
  ) => {
    const expected = requireSchedulerExecutionAttempt(core, input.attemptId);
    if (
      expected.backendId !== input.backendId ||
      expected.launchId !== input.launchId ||
      expected.inputRef !== input.packageSnapshotId ||
      packageAttemptId(core, input.packageSnapshotId) !== input.attemptId
    )
      throw new Error('Cleanup attempt lineage changed.');
    const target = getNanoHostRuntimeTarget({ sqlite }, input.targetId);
    const untouched =
      ['closing', 'closed'].includes(expected.phase) &&
      ['unknown', 'not_accepted'].includes(expected.disposition) &&
      expected.operationId === null &&
      expected.deadline === null &&
      !sqlite
        .prepare('SELECT 1 FROM harness_residency WHERE occupied_attempt_id = ?')
        .get(expected.attemptId) &&
      !sqlite
        .prepare(
          'SELECT 1 FROM worker_backend_sessions WHERE attempt_id = ? AND (worker_route_binding_json IS NOT NULL OR worker_recovery_json IS NOT NULL)'
        )
        .get(expected.attemptId);
    return {
      untouched,
      closed: expected.phase === 'closed',
      epoch: target?.ready && target.predecessorFenced ? target.physicalEpoch : null,
    };
  },
  'nanohost.core-submitted-attempt': submittedAttempt,
  'nanohost.core-transcript-lease': (
    pair: NativeCorePair,
    attemptId: string,
    lineage: WorkerControlLineage
  ) => {
    const matches = listSchedulerExecutionAttemptsForTurn(pair.core, lineage).filter(
      (lease) =>
        lease.attemptId === attemptId &&
        lease.launchId === lineage.launchId &&
        lease.inputRef === lineage.packageSnapshotId &&
        !isSchedulerExecutionBusyRefusal(lease)
    );
    if (matches.length !== 1) return null;
    const {
      bindingRef,
      workerControlTokenHash,
      workerInferenceTokenHash,
      workerCapabilityTokenHash,
    } = submittedAttempt(pair, attemptId);
    return {
      bindingRef,
      workerControlTokenHash,
      workerInferenceTokenHash,
      workerCapabilityTokenHash,
    };
  },
  'nanohost.core-carriage': (
    pair: NativeCorePair,
    input: {
      harnessInstanceId: string;
      bindingRef: string;
      operationId: string;
      sequence: number;
      harnessHandleId: unknown;
      launchId: unknown;
      original: Parameters<typeof readSandboxTurnAdmission>[1] | null;
      launch: {
        attemptId: string;
        consumer: CredentialConsumer;
        providers: readonly WorkerProviderCredentialBinding[];
        workspaceId: string;
        incarnationId: string;
        sandboxBindingRef: string;
        storageRef: string;
        launchId: string;
        bindingId: string;
        originalLaunchRef?: string;
        submittedId: string | null;
      } | null;
    }
  ) => {
    const { core, sqlite } = pair;
    const currentBinding = drizzle(
      sqlite
    ).get(sql`SELECT h.schema_version AS schemaVersion, b.schema_version AS bindingSchemaVersion,
          h.lifecycle_state AS harnessState,
          h.drain_state AS harnessDrain, s.lifecycle_state AS sandboxState,
          s.health_state AS sandboxHealth, s.drain_state AS sandboxDrain, s.cleanup_state AS sandboxCleanup
          FROM harness_instance_records h JOIN harness_handles b
            ON b.harness_instance_id = h.harness_instance_id
          JOIN sandbox_runtime_records s ON s.sandbox_runtime_id = h.sandbox_runtime_id
          WHERE h.harness_instance_id = ${input.harnessInstanceId} AND h.harness_binding_ref = ${input.bindingRef} AND h.operation_id = ${input.operationId} AND h.operation_sequence = ${input.sequence}
            AND h.operation_state = 'dispatched' AND b.harness_handle_id = ${input.harnessHandleId}
            AND b.launch_id = ${input.launchId}`) as
      | {
          schemaVersion: unknown;
          bindingSchemaVersion: unknown;
          harnessState: string;
          harnessDrain: string;
          sandboxState: string;
          sandboxHealth: string;
          sandboxDrain: string;
          sandboxCleanup: string;
        }
      | undefined;
    const proof = input.original ? readSandboxTurnAdmission(sqlite, input.original) : null;
    const launch = input.launch;
    if (!launch) return { proof, currentBinding, admission: null };
    const workspace = readWorkspaceLifecycle(core.sqlite, launch.workspaceId);
    if (
      workspace?.state !== 'active' ||
      workspace.generation === null ||
      !hasRc2SandboxParticipantClaim(
        { sqlite },
        {
          workspaceId: launch.workspaceId,
          dbGeneration: workspace.generation,
          incarnationId: launch.incarnationId,
          launchId: launch.launchId,
          bindingId: launch.bindingId,
          harnessInstanceId: input.harnessInstanceId,
          ...(launch.originalLaunchRef ? { originalLaunchRef: launch.originalLaunchRef } : {}),
        }
      )
    )
      throw new Error('NanoHost carriage requires the original rc2 participant claim.');
    if (!('workspaceDb' in pair) || !pair.workspaceDb)
      throw new Error('Launch requires its Workspace.');
    const { consumer, attemptId } = launch;
    const attempt = fixedEffectAttempt(core, attemptId);
    if (
      attempt.inputRef !== consumer.snapshotId ||
      attempt.workspaceId !== launch.workspaceId ||
      attempt.launchId !== launch.launchId ||
      consumer.scope.launchId !== launch.launchId ||
      consumer.scope.workspaceId !== launch.workspaceId
    )
      throw new Error('NanoHost launch lost its original admission.');
    assertCurrentSchedulerRetirementSelection(core, {
      attemptId,
      stage: 'carriage',
      expectedPackageSnapshotId: consumer.snapshotId,
      whenPresent: true,
    });
    const credentials = carriageCredentials(core, consumer);
    const providerExpiries = launch.providers.map((binding) =>
      providerExpiry(core, consumer, binding)
    );
    return {
      proof,
      currentBinding,
      admission: {
        attempt,
        credentials,
        providerExpiries,
        resident: residentLaunches(sqlite, launch.sandboxBindingRef).includes(launch.launchId),
        storage: getWorkerStorageBinding({ sqlite }, { storageRef: launch.storageRef }),
        native: launch.submittedId ? submittedAttempt(pair, launch.submittedId) : null,
        generation: workspace.generation,
      },
    };
  },
  'nanohost.core-harness-slot': (
    { core, sqlite }: NativeCorePair,
    input: Parameters<typeof readNanoHostHarnessSlot>[2]
  ) => readNanoHostHarnessSlot(core, { sqlite }, input),
  'nanohost.core-harness-attempt': ({ core }: NativeCorePair, attemptId: string) =>
    requireSchedulerExecutionAttempt(core, attemptId),
  'nanohost.core-idle-close': (
    { core, sqlite }: NativeCorePair,
    input: Parameters<typeof readNanoHostIdleCloseAuthority>[1],
    expected?: SchedulerExecutionAttemptRecord
  ) => {
    if (
      expected &&
      !isDeepStrictEqual(requireSchedulerExecutionAttempt(core, expected.attemptId), expected)
    )
      throw new Error('NanoHost idle close producer changed during inspection.');
    return readNanoHostIdleCloseAuthority(core, input, { sqlite });
  },
  'nanohost.core-dispatched-close': (
    { core, sqlite }: NativeCorePair,
    input: Parameters<typeof readNanoHostIdleCloseAuthority>[1],
    operationId: string,
    sequence: number
  ) => {
    const currentReceipt = readNanoHostIdleCloseAuthority(core, input, { sqlite });
    const dispatched = sqlite
      .prepare(`SELECT schema_version AS schemaVersion FROM harness_instance_records
            WHERE harness_instance_id = ? AND harness_binding_ref = ? AND operation = 'session.close'
              AND operation_state = 'dispatched' AND operation_id = ? AND operation_sequence = ?`)
      .get(input.harnessInstanceId, input.harnessBindingRef, operationId, sequence);
    if (dispatched) readRetainedV1(dispatched, () => dispatched);
    return { currentReceipt, dispatched: !!dispatched };
  },
  'nanohost.core-cleanup-claimed': hasCleanupClaim,
  'nanohost.core-fixed-effect': (
    pair: NativeCorePair & { workspaceDb?: WorkspaceDb },
    input: {
      attemptId: string;
      backendId: string;
      targetId: string;
      originPhysicalEpoch: string;
      packageSnapshotId: string;
      incarnationId: string;
      cleanupIncarnation: string | null;
      checkSiblings: boolean;
      captureReadOnly: boolean;
      checkPlacement: boolean;
      checkClaim: boolean;
      collectionStorageRef: string | null;
      journalRef: Parameters<typeof readExecutionJournalInvocation>[1] | null;
    }
  ) => {
    const { core, sqlite } = pair;
    const { attemptId, targetId, originPhysicalEpoch, cleanupIncarnation } = input;
    const db = { sqlite };
    const attempt = fixedEffectAttempt(core, attemptId);
    const session = getWorkerBackendSession(db, attemptId);
    const target = getNanoHostRuntimeTarget(db, targetId);
    if (
      !target?.ready ||
      !target.predecessorFenced ||
      target.physicalEpoch !== originPhysicalEpoch ||
      session?.packageSnapshotId !== input.packageSnapshotId ||
      session.runtimeTargetId !== targetId ||
      session.originPhysicalEpoch !== originPhysicalEpoch ||
      attempt.inputRef !== session.packageSnapshotId ||
      packageAttemptId(core, input.packageSnapshotId) !== attemptId ||
      attempt.backendId !== input.backendId
    )
      return null;
    const cleanupTarget =
      cleanupIncarnation === null
        ? undefined
        : (sqlite
            .prepare(`SELECT sandbox_binding_ref AS sandboxBindingRef
        FROM sandbox_runtime_records WHERE sandbox_runtime_id = ?
          AND origin_physical_epoch = ? AND runtime_target_id = ?`)
            .get(cleanupIncarnation, originPhysicalEpoch, targetId) as
            | { sandboxBindingRef: string }
            | undefined);
    const bindingRef =
      cleanupTarget?.sandboxBindingRef ?? (input.captureReadOnly ? attempt.bindingRef : null);
    const anchors = bindingRef ? readNanoHostWorkspaceCaptureAnchors(db, bindingRef) : undefined;
    const siblings =
      cleanupTarget || input.checkSiblings
        ? nonClosedSandboxAttempts(
            core,
            input.backendId,
            { scope: attempt, snapshotId: input.packageSnapshotId },
            targetId,
            originPhysicalEpoch,
            input.incarnationId,
            db
          )
            .filter((other) => other.attemptId !== attemptId)
            .map((other) => {
              const anchor = getWorkerBackendSession(db, other.attemptId);
              const binding = !!(
                cleanupTarget &&
                anchor &&
                drizzle(sqlite).get(sql`SELECT 1
              FROM harness_residency b JOIN harness_instance_records h
                ON h.harness_instance_id=b.harness_instance_id
              JOIN sandbox_runtime_records s ON s.sandbox_runtime_id=h.sandbox_runtime_id
              WHERE b.launch_id=${anchor.launchId} AND b.workspace_id=${anchor.workspaceId} AND b.thread_id=${anchor.threadId}
                AND s.runtime_target_id=${targetId} AND s.origin_physical_epoch=${originPhysicalEpoch}
                AND s.sandbox_binding_ref=${cleanupTarget.sandboxBindingRef} AND b.run_occurrence_id=${other.attemptId} AND b.run_end_at IS NOT NULL
                AND b.cleanup_state='clean' AND b.occupied_turn_id IS NULL
                AND b.occupied_attempt_id IS NULL AND h.operation_state IN ('idle','settled')`)
              );
              const sibling = requireSchedulerExecutionAttempt(core, other.attemptId);
              const closing =
                !!anchor &&
                sibling.phase === 'closing' &&
                sibling.inputRef === anchor.packageSnapshotId &&
                sibling.launchId === anchor.launchId &&
                sibling.turnId === anchor.turnId &&
                sibling.workspaceId === anchor.workspaceId &&
                sibling.threadId === anchor.threadId;
              return { attemptId: other.attemptId, anchor, binding, closing };
            })
        : [];
    const placement = session.originalPlacement;
    // A Workspace capture can belong to a later member, not the creator of the Sandbox.
    const storageRef =
      input.collectionStorageRef ??
      (placement?.attachment.kind === 'attached' ? placement.attachment.storageRef : null);
    const ref = input.journalRef;
    let invocation = null;
    if (ref) {
      const journalDb = ref.execution.owner.kind === 'server' ? core : pair.workspaceDb;
      if (
        !journalDb ||
        (journalDb.scope === 'workspace' && journalDb.workspaceId !== attempt.workspaceId)
      )
        throw new Error('Fixed effect lost its original journal owner.');
      const current = readExecutionJournalInvocation(journalDb, ref);
      // Recheck Create access on the same generation as the original intent and placement.
      if (
        input.checkPlacement &&
        (journalDb.scope !== 'workspace' ||
          !currentSchedulerAdmissionWorkspaceAuthority(
            core,
            requireSchedulerExecutionAttemptAdmissionContext(core, attemptId),
            'runtime.launch',
            true
          ))
      )
        throw new Error('NanoHost Create launch authority was revoked before delivery.');
      invocation = {
        state: current.state,
        clock: current.clock,
        deadlineUnixNano: current.control.deadlineUnixNano,
      };
    }
    return {
      invocation,
      cleanupTarget,
      attempt,
      refusalFence:
        !!cleanupTarget &&
        !!readSandboxReleaseRefusalFence(
          core,
          cleanupTarget.sandboxBindingRef,
          targetId,
          originPhysicalEpoch,
          attemptId
        ),
      workspace: input.checkPlacement
        ? readWorkspaceLifecycle(core.sqlite, attempt.workspaceId)
        : null,
      siblings,
      anchors,
      placement,
      target,
      retainedLaunches: cleanupTarget
        ? residentLaunches(sqlite, cleanupTarget.sandboxBindingRef)
        : null,
      claimed: input.checkClaim && hasCleanupClaim(pair, attemptId),
      liveStorage: storageRef === null ? undefined : getWorkerStorageBinding(db, { storageRef }),
    };
  },
  'nanohost.core-cleanup-observation': (
    pair: NativeCorePair,
    attempt: Parameters<typeof cleanupObservation>[1],
    unenqueued: Parameters<typeof cleanupObservation>[2]
  ) => cleanupObservation(pair, attempt, unenqueued),
  'nanohost.core-freeze-obstructions': (
    { core, sqlite }: NativeCorePair,
    workspaceId: string,
    requirePurged: boolean
  ) => {
    const sessionIds = sqlite
      .prepare(
        "SELECT attempt_id FROM worker_backend_sessions WHERE workspace_id=? AND (state<>'cleaned' OR physical_cleaned_at IS NULL)"
      )
      .pluck()
      .all(workspaceId) as string[];
    const sessions = sessionIds.map((id) => {
      const row = getWorkerBackendSession({ sqlite }, id);
      if (!row) throw new Error('Missing physical session authority.');
      return row;
    });
    const storage = (
      sqlite
        .prepare(
          requirePurged
            ? "SELECT storage_ref FROM worker_storage_bindings WHERE workspace_id=? AND state<>'purged'"
            : "SELECT storage_ref FROM worker_storage_bindings WHERE workspace_id=? AND state NOT IN ('idle','purged')"
        )
        .pluck()
        .all(workspaceId) as string[]
    ).map((storageRef) => {
      const binding = getWorkerStorageBinding({ sqlite }, { storageRef });
      if (!binding) throw new Error('Missing storage authority.');
      return binding;
    });
    const bindings = drizzle(sqlite).all(
      sql`SELECT schema_version AS schemaVersion,launch_id AS id,thread_id AS threadId FROM harness_handles WHERE workspace_id=${workspaceId}
          UNION SELECT 1,launch_id,thread_id FROM participant_launches WHERE workspace_id=${workspaceId} AND state IN ('claimed','closing')`
    ) as { schemaVersion: number; id: string; threadId: string }[];
    for (const row of bindings) {
      if (!row.id) throw new Error('Missing participant launch.');
      readRetainedV1(row, () => undefined);
    }
    // A terminal Core row alone does not prove release of a submitted Native placement.
    const unproved = (
      core.sqlite
        .prepare(
          `SELECT attempt_id FROM scheduler_execution_attempts WHERE workspace_id=?
             AND phase='closed' AND disposition <> 'not_accepted'`
        )
        .pluck()
        .all(workspaceId) as string[]
    ).some((id) => {
      const attempt = requireSchedulerExecutionAttempt(core, id);
      if (attempt.backendId !== 'nanohost') return false;
      const { session } = readAdmittedNanoHostAttempt(core, sqlite, attempt);
      return (
        session.state !== 'cleaned' ||
        session.physicalCleanedAt === null ||
        session.workspaceHandoffState !== 'complete'
      );
    });
    return { sessions, storage, bindings, unproved };
  },
  'nanohost.core-reuse-placement': (
    { core, sqlite }: NativeCorePair,
    input: Parameters<typeof readNanoHostOriginalPlacementForSandbox>[1] & { workspaceId: string }
  ) => ({
    original: readNanoHostOriginalPlacementForSandbox({ sqlite }, input),
    workspace: readWorkspaceLifecycle(core.sqlite, input.workspaceId),
  }),
  'nanohost.core-retirement-claim': (
    { core }: NativeCorePair,
    attemptId: string,
    backendId: string,
    scope: { launchId: string; workspaceId: string; threadId: string; turnId: string },
    unsubmitted: boolean
  ) => {
    const attempt = requireSchedulerExecutionAttempt(core, attemptId);
    return (
      attempt.phase === 'open' &&
      attempt.operationId === null &&
      attempt.backendId === backendId &&
      attempt.launchId === scope.launchId &&
      attempt.workspaceId === scope.workspaceId &&
      attempt.threadId === scope.threadId &&
      attempt.turnId === scope.turnId &&
      (!unsubmitted || (attempt.disposition === 'not_accepted' && attempt.deadline === null))
    );
  },
  'nanohost.core-capture-owner': ({ core, sqlite }: NativeCorePair, attemptId: string) => {
    if (requireSchedulerExecutionAttempt(core, attemptId).phase !== 'closed') return null;
    const anchor = getWorkerBackendSession({ sqlite }, attemptId);
    if (!anchor) throw new Error('Idle capture lost its original backend session.');
    return anchor;
  },
  'nanohost.core-capacity': (
    { core, sqlite }: NativeCorePair,
    backendId: string,
    environmentPackage: Parameters<typeof nonClosedSandboxAttempts>[2],
    runtimeTargetId: string,
    localAttempts: readonly { attemptId: string; sandboxBindingRef: string }[]
  ) => {
    const native = { sqlite };
    const current = getNanoHostRuntimeTarget(native, runtimeTargetId);
    if (
      !current?.ready ||
      !current.predecessorFenced ||
      !current.physicalEpoch ||
      current.slotCount === undefined
    )
      return null;
    const { identityId, deploymentId, connectionGeneration, physicalEpoch, slotCount, freshEmpty } =
      current;
    const target = {
      targetId: runtimeTargetId,
      identityId,
      deploymentId,
      connectionGeneration,
      physicalEpoch,
      slotCount,
    };
    const sandboxes = drizzle(sqlite).all<{
      readonly cleanupState: string;
      readonly drainState: string;
      readonly healthState: string;
      readonly lifecycleState: string;
      readonly originPhysicalEpoch: string;
      readonly sandboxBindingRef: string;
      readonly sandboxCompatibilityKey: string;
      readonly sandboxRuntimeId: string;
      readonly maxActiveTurns: number;
    }>(sql`
        SELECT sandbox_runtime_id AS sandboxRuntimeId,
              sandbox_binding_ref AS sandboxBindingRef,
              sandbox_compatibility_key AS sandboxCompatibilityKey,
              origin_physical_epoch AS originPhysicalEpoch,
              lifecycle_state AS lifecycleState, health_state AS healthState,
              drain_state AS drainState, cleanup_state AS cleanupState,
              max_active_turns AS maxActiveTurns
        FROM sandbox_runtime_records
        WHERE runtime_target_id = ${runtimeTargetId} AND lifecycle_state <> 'stopped'
        ORDER BY sandbox_runtime_id
      `);
    const unplaced =
      sandboxes.length === 0
        ? nonClosedSandboxAttempts(
            core,
            backendId,
            environmentPackage,
            runtimeTargetId,
            physicalEpoch,
            undefined,
            native
          )
        : [];
    const priorResident = sandboxes.some((s) => s.originPhysicalEpoch !== physicalEpoch)
      ? readResidentWorker(sqlite, environmentPackage.scope)
      : null;
    return {
      target,
      freshEmpty,
      unplaced,
      priorResident,
      closedAttempts: localAttempts
        .filter(
          ({ attemptId, sandboxBindingRef }) =>
            sandboxes.some((sandbox) => sandbox.sandboxBindingRef === sandboxBindingRef) &&
            requireSchedulerExecutionAttempt(core, attemptId).phase === 'closed'
        )
        .map((value) => value.attemptId),
      sandboxes: sandboxes.map((sandbox) => {
        const sandboxOriginPhysicalEpoch = requireStoredNanoHostPhysicalEpoch(
          sandbox.originPhysicalEpoch
        );
        const { sandboxBindingRef } = sandbox;
        const harnesses = readIdleSandboxHarnesses(native, sandbox.sandboxRuntimeId);
        const launchIds = drizzle(sqlite)
          .values<string[]>(sql`SELECT p.launch_id FROM participant_launches p
          JOIN sandbox_runtime_records s ON s.sandbox_runtime_id=p.sandbox_incarnation
          WHERE s.sandbox_binding_ref=${sandboxBindingRef} AND p.state IN ('claimed','closing')`)
          .flat();
        const activeBindings = drizzle(sqlite).all(sql`
        SELECT b.occupied_attempt_id AS attemptId, b.harness_handle_id AS bindingId
        FROM harness_residency b JOIN harness_instance_records h
          ON h.harness_instance_id = b.harness_instance_id
        WHERE h.sandbox_runtime_id = ${sandbox.sandboxRuntimeId} AND b.occupied_turn_id IS NOT NULL
      `) as Array<{ attemptId: string; bindingId: string }>;
        const bindings = drizzle(sqlite).all(sql`SELECT b.launch_id AS launchId,
                b.harness_handle_id AS harnessHandleId,
                b.harness_instance_id AS harnessInstanceId,
                h.harness_binding_ref AS harnessBindingRef,
                h.harness_compatibility_key AS harnessCompatibilityKey,
                b.participant_state AS participantState,
                b.occupied_turn_id AS currentTurnId,
                b.occupied_attempt_id AS currentAttemptId,
                b.cleanup_state AS cleanupState,
                b.native_handle_state AS nativeHandleState,
                b.native_handle_digest AS nativeHandleDigest
         FROM harness_residency b
         JOIN harness_instance_records h ON h.harness_instance_id = b.harness_instance_id
         WHERE h.sandbox_runtime_id = ${sandbox.sandboxRuntimeId}
         ORDER BY b.harness_handle_id`) as Array<{
          readonly launchId: string;
          readonly harnessHandleId: string;
          readonly cleanupState: string;
          readonly currentAttemptId: string | null;
          readonly currentTurnId: string | null;
          readonly harnessBindingRef: string;
          readonly harnessCompatibilityKey: string;
          readonly harnessInstanceId: string;
          readonly participantState: 'claimed' | 'closing' | null;
          readonly nativeHandleState: string;
          readonly nativeHandleDigest: string | null;
        }>;
        const retainedHandles = drizzle(sqlite)
          .values<string[]>(
            sql`SELECT harness_instance_id FROM harness_handles WHERE workspace_id = ${environmentPackage.scope.workspaceId} AND thread_id = ${environmentPackage.scope.threadId}`
          )
          .flat();
        const domainAttempts = nonClosedSandboxAttempts(
          core,
          backendId,
          environmentPackage,
          runtimeTargetId,
          sandboxOriginPhysicalEpoch,
          sandbox.sandboxRuntimeId,
          native
        );
        const openAttempt = !!drizzle(core.sqlite).get(
          sql`SELECT 1 FROM scheduler_execution_attempts WHERE binding_ref = ${sandbox.sandboxBindingRef} AND phase <> 'closed' LIMIT 1`
        );
        const retirementOwner = (() => {
          if (sandboxOriginPhysicalEpoch === 'pre-witness') return null;
          const placement = readNanoHostOriginalPlacementForSandbox(native, {
            sandboxBindingRef: sandbox.sandboxBindingRef,
            runtimeTargetId,
            originPhysicalEpoch: sandboxOriginPhysicalEpoch,
            incarnationId: sandbox.sandboxRuntimeId,
          });
          if (
            !placement ||
            placement.deploymentId !== target.deploymentId ||
            placement.hostId !== target.identityId ||
            readWorkspaceLifecycle(core.sqlite, placement.workspaceId)?.generation !==
              placement.dbGeneration
          )
            return null;
          return getWorkerBackendSession(native, placement.originalCreatorAttemptId);
        })();

        return {
          ...sandbox,
          harnesses,
          launchIds,
          activeBindings,
          bindings,
          retainedHandles,
          domainAttempts,
          openAttempt,
          conflictingLaunch: bindings.some((binding) =>
            drizzle(core.sqlite).get(sql`
            SELECT 1 FROM scheduler_execution_attempts a
            JOIN scheduler_admission_entries q
              ON q.queue_entry_id=a.queue_entry_id AND q.workspace_id=a.workspace_id
              AND q.thread_id=a.thread_id AND q.turn_id=a.turn_id
            WHERE a.launch_id = ${binding.launchId}
              AND a.phase <> 'closed'
              AND NOT (a.workspace_id = ${environmentPackage.scope.workspaceId}
                AND a.thread_id = ${environmentPackage.scope.threadId}
                AND a.turn_id = ${environmentPackage.scope.turnId}
                AND q.backend_id = ${backendId} AND a.phase = 'open' AND a.operation_id IS NULL)
            LIMIT 1
          `)
          ),
          retirementOwner,
        };
      }),
    };
  },
  'nanohost.core-login-session': (
    { core, sqlite }: NativeCorePair,
    input: Parameters<typeof readHarnessLoginBinding>[2]
  ) => {
    if (
      !readHarnessLoginBinding(core, sqlite, input, new Date().toISOString()) ||
      packageAttemptId(core, input.packageSnapshotId) !== input.leaseId
    )
      return null;
    const anchor = getWorkerBackendSession({ sqlite }, input.leaseId);
    if (
      !anchor ||
      anchor.packageSnapshotId !== input.packageSnapshotId ||
      anchor.runtimeTargetId !== input.runtimeTargetId ||
      anchor.originPhysicalEpoch !== input.physicalEpoch
    )
      return null;
    const attempt = fixedEffectAttempt(core, input.leaseId);
    return attempt.phase === 'open' && attempt.inputRef === input.packageSnapshotId
      ? attempt.deadline
      : null;
  },
  'nanohost.core-login-binding': (
    { core, sqlite }: NativeCorePair,
    input: Parameters<typeof readHarnessLoginBinding>[2],
    now: string
  ) => readHarnessLoginBinding(core, sqlite, input, now),
  'nanohost.core-control-token': (
    { core, sqlite }: NativeCorePair,
    input: Parameters<typeof resolveAdmittedNanoHostWorkerBinding>[2]
  ) => resolveAdmittedNanoHostWorkerBinding(core, sqlite, input),
  'nanohost.core-final-token': (
    { core, sqlite }: NativeCorePair,
    input: Parameters<typeof resolveAdmittedNanoHostFinalBinding>[2]
  ) => resolveAdmittedNanoHostFinalBinding(core, sqlite, input),
  'nanohost.core-control-restore': ({ core, sqlite }: NativeCorePair) =>
    planWorkerControlRestore(core, { sqlite }),
  'nanohost.core-residents': ({ core, sqlite }: NativeCorePair, workspaceId: string) => {
    const generation = readWorkspaceLifecycle(core.sqlite, workspaceId)?.generation;
    if (!generation) throw new Error('Worker generation is unavailable.');
    return readActiveParticipantLaunchesWithJoinCommit(sqlite, workspaceId, generation);
  },
  'nanohost.core-archive-census': (
    { core: coreDb, sqlite }: NativeCorePair,
    workspaceId: string,
    deleting: boolean
  ) => {
    const native = {
      incarnations: sqlite
        .prepare(
          'SELECT attempt_id FROM worker_backend_sessions WHERE workspace_id = ? ORDER BY attempt_id'
        )
        .pluck()
        .all(workspaceId) as string[],
      liveSandboxes: drizzle(sqlite)
        .values<string[]>(sql`
          WITH sandbox_owners AS (
            SELECT sandbox.sandbox_runtime_id, session.workspace_id
            FROM sandbox_runtime_records sandbox JOIN worker_backend_sessions session
              ON session.sandbox_binding_ref = sandbox.sandbox_binding_ref
              AND session.runtime_target_id = sandbox.runtime_target_id
              AND session.origin_physical_epoch = sandbox.origin_physical_epoch
            UNION
            SELECT harness.sandbox_runtime_id, binding.workspace_id
            FROM harness_instance_records harness JOIN harness_handles binding
              ON binding.harness_instance_id = harness.harness_instance_id
          )
          SELECT sandbox_runtime_id FROM sandbox_runtime_records sandbox
          WHERE sandbox.lifecycle_state <> 'stopped' AND (NOT EXISTS (
            SELECT 1 FROM sandbox_owners o WHERE o.sandbox_runtime_id = sandbox.sandbox_runtime_id
          ) OR EXISTS (
            SELECT 1 FROM sandbox_owners o WHERE o.sandbox_runtime_id = sandbox.sandbox_runtime_id
              AND o.workspace_id = ${workspaceId}
          ))
          UNION
          SELECT attempt_id FROM worker_backend_sessions WHERE workspace_id = ${workspaceId}
            AND (state <> 'cleaned' OR physical_cleaned_at IS NULL)
          ORDER BY 1
        `)
        .flat(),
      volumes: sqlite
        .prepare(
          deleting
            ? "SELECT storage_ref FROM worker_storage_bindings WHERE workspace_id = ? AND state <> 'purged' ORDER BY storage_ref"
            : "SELECT storage_ref FROM worker_storage_bindings WHERE workspace_id = ? AND state NOT IN ('idle', 'purged') ORDER BY storage_ref"
        )
        .pluck()
        .all(workspaceId) as string[],
    };
    const submitted = coreDb.sqlite
      .prepare(`
    SELECT a.attempt_id FROM scheduler_execution_attempts a
    JOIN scheduler_admission_entries q ON q.queue_entry_id = a.queue_entry_id
    WHERE a.workspace_id = ? AND q.backend_id = 'nanohost' AND
      (a.phase <> 'closed' OR a.disposition <> 'not_accepted')
  `)
      .pluck()
      .all(workspaceId) as string[];
    return {
      ...native,
      incarnations: [...new Set([...native.incarnations, ...submitted])],
    };
  },
  'nanohost.core-containment': (
    { core: coreDb, sqlite }: NativeCorePair,
    launchIds: readonly string[],
    withdrawal: RuntimeCredentialWithdrawal | null
  ) => {
    const selectedSessions = new Set(launchIds);
    const grantIds = withdrawal ? new Set(withdrawal.grantIds) : undefined;
    const open = listOpenSchedulerExecutionAttempts(coreDb).filter(
      (attempt) => attempt.launchId !== null && selectedSessions.has(attempt.launchId)
    );
    const retained = listVaultInjectionReceipts(coreDb).filter(
      (receipt) =>
        receipt.launchId &&
        selectedSessions.has(receipt.launchId) &&
        (!grantIds || grantIds.has(receipt.grantId))
    );
    const uses = withdrawal?.unacknowledged ?? [];
    const cleanups = new Map<string, WorkerBackendSessionRecord>();
    const exposureOwners = new Map<string, WorkerBackendSessionRecord>();
    const owner = { sqlite };
    const addOriginal = (anchor: WorkerBackendSessionRecord, exposed: boolean) => {
      const attempt = requireSchedulerExecutionAttempt(coreDb, anchor.attemptId);
      if (
        attempt.bindingRef !== anchor.sandboxBindingRef ||
        attempt.inputRef !== anchor.packageSnapshotId ||
        attempt.workspaceId !== anchor.workspaceId ||
        attempt.threadId !== anchor.threadId ||
        attempt.turnId !== anchor.turnId ||
        attempt.launchId !== anchor.launchId
      )
        throw new Error('Credential exposure has contradictory original placement lineage.');
      const creator = readNanoHostCreatorForSession(owner, anchor);
      if (!creator) {
        if (!exposed) return; // No resident has been proved for this in-flight preparation.
        throw new Error('Credential containment requires the original creator placement.');
      }
      exposureOwners.set(anchor.attemptId, anchor);
      cleanups.set(creator.sandboxBindingRef, creator);
    };
    for (const evidence of [...retained, ...uses]) {
      if ('exposureClass' in evidence && evidence.exposureClass === 'mediated-handle') continue;
      const plan = evidence.planId && getVaultInjectionPlan(coreDb, evidence.planId);
      if (!plan || plan.grantId !== evidence.grantId)
        throw new Error('Credential containment requires the original injection plan.');
      if (
        plan.injectionVisibility === 'gateway-only' ||
        plan.backendCapabilityRequirement === 'worker-control'
      )
        continue;
      if (!plan.packageSnapshotId)
        throw new Error('Credential containment requires the original package.');
      const anchor =
        'attemptId' in evidence && evidence.attemptId
          ? getWorkerBackendSession(owner, evidence.attemptId)
          : getWorkerBackendSessionByPackage(owner, plan.packageSnapshotId);
      if (
        !anchor ||
        anchor.packageSnapshotId !== plan.packageSnapshotId ||
        anchor.launchId !== evidence.launchId
      )
        throw new Error('Credential containment requires the original exposed attempt.');
      addOriginal(anchor, true);
    }
    for (const attempt of open) {
      const anchor = getWorkerBackendSession(owner, attempt.attemptId);
      if (anchor) addOriginal(anchor, false);
    }
    if (!cleanups.size && !open.length && selectedSessions.size)
      throw new Error('Credential containment has no exact original owner.');
    return { cleanups: [...cleanups], exposureOwners: [...exposureOwners] };
  },
  'nanohost.core-final-readback': (
    { core, sqlite }: NativeCorePair,
    attemptId: string,
    lineage: WorkerControlLineage | null
  ) => ({
    accepted: lineage ? getWorkerControlAcceptedFinalStatus({ sqlite }, lineage) : null,
    readback: readWorkerFinalEvidenceOrNull(
      inspectAcceptedNanoHostFinalInDb,
      core,
      sqlite,
      attemptId
    ),
  }),
  'nanohost.core-consumed-result': (
    { core, sqlite }: NativeCorePair,
    result: Parameters<typeof readConsumedNanoHostHarnessResult>[1]
  ) => readConsumedNanoHostHarnessResult(core, result, { sqlite }),
  'nanohost.core-artifact-lease': (
    { core, sqlite }: NativeCorePair,
    attemptId: string,
    lineage: WorkerControlLineage
  ) => {
    const attempt = requireSchedulerExecutionAttempt(core, attemptId);
    if (!attempt.bindingRef || getWorkerControlAcceptedFinalStatus({ sqlite }, lineage))
      return null;
    const input = { lineage, sandboxBindingRef: attempt.bindingRef };
    const original = readOriginalNanoHostWorkerCoordinates(core, sqlite, input);
    if (!original || original.lease.attempt.attemptId !== attemptId) return null;
    const native = inspectNanoHostWorkerBinding(sqlite, original, input);
    if (
      native.status !== 'accepted' ||
      nanoHostWorkerBindingLiveness(native, new Date().toISOString()).status !== 'accepted'
    )
      return null;
    return {
      attemptId: attempt.attemptId,
      heartbeatDeadline: native.proof.heartbeatDeadline,
      deadline: native.attempt.deadline,
    };
  },
  'nanohost.core-continuity': (
    { core, sqlite }: NativeCorePair,
    scope: Parameters<typeof inspectNanoHostHarnessContinuity>[1],
    requireCurrent: boolean
  ) => {
    if (
      requireCurrent &&
      readNanoHostThreadHandleLaunch({ sqlite }, scope)?.launchId !== scope.launchId
    )
      return null;
    return inspectNanoHostHarnessContinuity(core, scope, { sqlite });
  },
  'nanohost.core-inspect': (
    { core, sqlite }: NativeCorePair,
    backendId: string,
    correlationHash: string,
    attemptId: string
  ) => {
    const attempt = requireSchedulerExecutionAttempt(core, attemptId);
    if (
      attempt.backendId !== backendId ||
      commandInputHash(schedulerExecutionCorrelation(attempt)) !== correlationHash
    )
      return null;
    const anchor = getWorkerBackendSession({ sqlite }, attempt.attemptId);
    const submissionId = commandInputHash({
      attemptId: attempt.attemptId,
      inputRef: attempt.inputRef,
      operation: 'submit',
    });
    // Active binding ownership outlives the shared command cell, which siblings may already use.
    const native =
      attempt.operationId === submissionId && anchor
        ? drizzle(sqlite).get<{ incarnationId: string }>(sql`
        SELECT s.sandbox_runtime_id AS incarnationId
        FROM harness_residency b
        JOIN harness_instance_records h ON h.harness_instance_id = b.harness_instance_id
        JOIN sandbox_runtime_records s ON s.sandbox_runtime_id = h.sandbox_runtime_id
        JOIN nanohost_runtime_targets r ON r.target_id = s.runtime_target_id
        JOIN worker_backend_sessions w ON w.attempt_id = b.occupied_attempt_id
        WHERE b.launch_id = ${attempt.launchId} AND b.occupied_attempt_id = ${attempt.attemptId} AND b.occupied_turn_id = ${attempt.turnId}
          AND b.workspace_id = ${attempt.workspaceId} AND b.thread_id = ${attempt.threadId} AND b.occupied_turn_id IS NOT NULL
          AND w.package_snapshot_id = ${attempt.inputRef} AND w.launch_id = b.launch_id
          AND w.workspace_id = b.workspace_id AND w.thread_id = b.thread_id AND w.turn_id = b.occupied_turn_id
          AND s.runtime_target_id = ${anchor.runtimeTargetId} AND s.origin_physical_epoch = ${anchor.originPhysicalEpoch}
          AND r.physical_epoch = s.origin_physical_epoch AND r.ready = 1
          AND h.lifecycle_state = 'open' AND h.active_turn_count > 0 AND s.lifecycle_state = 'open'
      `)
        : undefined;
    const nativeAccepted =
      !!native &&
      !!anchor &&
      nanoHostIncarnationIdFromBackendSessionId(anchor.backendSessionId) === native.incarnationId;
    const final =
      attempt.launchId && attempt.inputRef
        ? getWorkerControlAcceptedFinalStatus(
            { sqlite },
            {
              launchId: attempt.launchId,
              packageSnapshotId: attempt.inputRef,
              requestId: requireSchedulerExecutionAttemptAdmissionContext(core, attempt.attemptId)
                .requestId,
              workspaceId: attempt.workspaceId,
              threadId: attempt.threadId,
              turnId: attempt.turnId,
            }
          )
        : null;
    return {
      disposition: final || nativeAccepted ? ('accepted' as const) : attempt.disposition,
      execution: final
        ? ('terminal' as const)
        : anchor?.state === 'launching' && nativeAccepted
          ? ('running' as const)
          : ('unknown' as const),
      fenceRef: attempt.fenceRef,
      outcomeRef: attempt.outcomeRef,
    };
  },
  'nanohost.core-capture-release': ({ core, sqlite }: NativeCorePair, binding: string) => {
    const anchors = readNanoHostWorkspaceCaptureAnchors({ sqlite }, binding);
    const receipts = anchors.flatMap(({ attemptId }) => {
      const original = readRetainedNanoHostSubmission(core, attemptId);
      const receipt =
        original && readNanoHostRecoveryLease(sqlite, original.lease).proof.workspaceCleanup;
      return receipt ? [{ attemptId, receipt }] : [];
    });
    return { anchors, receipts };
  },
  'nanohost.core-retirable-reservation': ({ core, sqlite }: NativeCorePair, attemptId: string) => {
    const attempt = requireSchedulerExecutionAttempt(core, attemptId);
    const retirable =
      attempt.backendId === 'nanohost' &&
      attempt.deadline === null &&
      ((attempt.phase === 'closing' &&
        (attempt.terminalCause === 'restart-interrupted' ||
          attempt.terminalCause === 'execution-failed')) ||
        (attempt.phase === 'closed' &&
          attempt.operationId === null &&
          attempt.terminalCause === 'turn-start-failed'));
    return retirable && hasLiveSandboxTurnReservation(sqlite, attemptId);
  },
  'nanohost.core-unused-fence': (
    { core, sqlite }: NativeCorePair,
    expected: SchedulerExecutionAttemptRecord
  ) => {
    const attempt = requireSchedulerExecutionAttempt(core, expected.attemptId);
    if (
      !isDeepStrictEqual(attempt, expected) ||
      attempt.deadline !== null ||
      attempt.operationId === null
    )
      throw new Error('Worker preparation changed before release.');
    const observed = readNanoHostCleanupOnly(sqlite, attempt);
    const proof = observed?.proof;
    return observed?.session.state === 'cleaned' &&
      proof?.physicalCleanup &&
      (proof.imageDecision || (proof.occurrence && !proof.readyBindingProof))
      ? proof.physicalCleanup.observedAt
      : null;
  },
  'nanohost.core-unused-attempt': ({ core, sqlite }: NativeCorePair, attemptId: string) => {
    const attempt = requireSchedulerExecutionAttempt(core, attemptId);
    return readNanoHostCleanupOnly(sqlite, attempt) ? attempt : null;
  },
  'nanohost.core-closeout': ({ core, sqlite }: NativeCorePair, attemptId: string) => {
    const original = readRetainedNanoHostSubmission(core, attemptId);
    if (!original || original.lease.attempt.phase !== 'closing' || original.lease.attempt.fenceRef)
      return null;
    const { lease } = original;
    const current = readNanoHostRecoveryLease(sqlite, lease);
    const target = getNanoHostRuntimeTarget({ sqlite }, current.session.runtimeTargetId);
    if (
      !target?.ready ||
      (target.physicalEpoch !== current.session.originPhysicalEpoch && !target.freshEmpty) ||
      !target.predecessorFenced ||
      target.deploymentId !== current.session.deploymentId
    )
      return null;
    if (
      ['physical-cleaned', 'cleaned'].includes(current.session.state)
        ? !readNanoHostPhysicalCleanupReceipt(sqlite, lease, target, (original) =>
            verifyNanoHostCleanupSubmitPlacement(core, sqlite, lease, original)
          )
        : target.physicalEpoch !== current.session.originPhysicalEpoch
    )
      return null;
    return { ...current, lease, target };
  },
  'nanohost.core-completion': (
    { core, sqlite }: NativeCorePair,
    attemptId: string,
    lineage: WorkerControlLineage
  ) => {
    const original = readRetainedNanoHostSubmission(core, attemptId);
    if (!original) return null;
    return {
      attempt: original.lease.attempt,
      deadline: original.lease.grant.deadline,
      requestId: original.requestId,
      accepted: getWorkerControlAcceptedFinalStatus({ sqlite }, lineage),
      native: readNanoHostRecoveryLease(sqlite, original.lease).attempt,
    };
  },

  'nanohost.core-no-placement': (
    { core, sqlite }: NativeCorePair,
    original: ReturnType<typeof requireSchedulerExecutionAttempt>
  ) =>
    isDeepStrictEqual(requireSchedulerExecutionAttempt(core, original.attemptId), original) &&
    hasNoWorkerPlacement(sqlite, original.attemptId),
  'nanohost.core-pre-effect': ({ core, sqlite }: NativeCorePair, attemptId: string) =>
    hasNanoHostAttemptPreEffectProof(core, attemptId, { sqlite }),
  'nanohost.core-task-execution': (
    { core, sqlite }: NativeCorePair,
    scope: Parameters<typeof listSchedulerExecutionAttemptsForTurn>[1]
  ) => {
    const attempts = listSchedulerExecutionAttemptsForTurn(core, scope).filter(
      (attempt) => !isSchedulerExecutionBusyRefusal(attempt)
    );
    const [attempt] = attempts;
    const effects =
      attempts.length > 1 ||
      readTaskNativeExecution(
        sqlite,
        scope.turnId,
        () => !attempt || hasNanoHostAttemptPreEffectProof(core, attempt.attemptId, { sqlite })
      );
    return { attempt, effects };
  },
  'nanohost.core-cleanup-view': (
    { core, sqlite }: NativeCorePair,
    params: CleanupProjectionInput
  ) => projectRuntimeCleanupView(core, params, sqlite),
  'nanohost.core-maintenance-hold': ({ core, sqlite }: NativeCorePair, attemptId: string) => {
    const attempt = requireSchedulerExecutionAttempt(core, attemptId);
    if (attempt.backendId !== 'nanohost' || attempt.phase !== 'closing') return null;
    const evidence = readAdmittedNanoHostAttempt(core, sqlite, attempt);
    return evidence.proof.recoveryState === 'needs-evidence' ? attempt : null;
  },
} as const;
type WorkspaceEvidence = NativeCorePair & { workspaceDb: WorkspaceDb };

// The synchronous authorizer may consult only the Workspace already pinned by this
// verified read. No second opener, retained connection or membership cache.
let membershipPeer: WorkspaceDb | undefined;
const membershipQueries = {
  'nanohost.core-workspace-storage-audience': (
    { core, workspaceDb }: WorkspaceEvidence,
    workspaceId: string,
    lineage: Parameters<typeof currentScheduledTurnWorkspaceAuthority>[1] & {
      readonly launchId: string;
      readonly packageSnapshotId: string;
      readonly agentId: string;
    },
    policy: unknown,
    contributors: readonly Pick<
      WorkerStorageContributor,
      'contributorRef' | 'threadId' | 'workspaceId'
    >[]
  ) => {
    const requester = responsibleUserIdForActor(lineage.triggerActor);
    const authorized: string[] = [];
    if (
      !requester ||
      workspaceId !== lineage.workspaceId ||
      !contributors.length ||
      !currentScheduledTurnWorkspaceAuthority(core, lineage, 'runtime.launch', true)
    )
      return authorized;
    const attempts = listSchedulerExecutionAttemptsForTurn(core, lineage).filter(
      (a) => a.phase !== 'closed'
    );
    const attempt = attempts.length === 1 ? attempts[0] : null;
    if (
      !attempt ||
      attempt.phase !== 'open' ||
      attempt.disposition === 'unknown' ||
      (attempt.launchId !== null && attempt.launchId !== lineage.launchId) ||
      (attempt.inputRef !== null && attempt.inputRef !== lineage.packageSnapshotId) ||
      attempt.deadline !== null ||
      (attempt.launchId !== null && nanoHostStartupDeadline(attempt) <= new Date().toISOString())
    )
      return authorized;
    const owner = { kind: 'workspace' as const, workspaceId };
    const workspace = WorkspaceSystemRecordSchema.parse(
      readProduct(workspaceDb.sqlite, owner, 'workspace', workspaceId)?.record
    );
    const readThread = (threadId: string) => {
      const result = ThreadSchema.safeParse(
        readProduct(workspaceDb.sqlite, owner, 'thread', threadId)?.record
      );
      return result.success &&
        result.data.id === threadId &&
        result.data.owner.kind === 'workspace' &&
        result.data.owner.workspaceId === workspaceId
        ? result.data
        : null;
    };
    let currentPolicy: ReturnType<typeof readCurrentWorkspacePolicy> | undefined;
    const audienceOwner = {
      getDataRoot: () => core.dataRoot,
      personalWorkspaceCore: core,
      getWorkspace: () => workspace,
      getThread: (id: string, threadId: string) => {
        const thread = id === workspaceId && readThread(threadId);
        if (!thread) throw new Error('Worker storage Thread is unavailable.');
        return thread;
      },
      getWorkspaceResourceAccess: (id: string) => {
        if (id !== workspaceId || !policy)
          throw new Error('Current Workspace Policy is unavailable.');
        currentPolicy ??= readCurrentWorkspacePolicy({
          coreDb: core,
          workspaceId,
          policy,
        });
        return currentPolicy;
      },
    };
    const destination = readThread(lineage.threadId);
    // Selection and attachment both stop at the first denial in the stored contributor order.
    for (const contributor of contributors) {
      if (contributor.workspaceId !== workspaceId) break;
      const thread =
        contributor.threadId === lineage.threadId ? destination : readThread(contributor.threadId);
      if (
        !thread ||
        !isThreadVisible(audienceOwner, thread, requester, false, 'thread.read', {
          kind: 'agent',
          userId: requester,
          agentId: lineage.agentId,
          processId: lineage.launchId,
        }) ||
        !canDiscloseThreadToAudience(audienceOwner, thread, destination)
      )
        break;
      authorized.push(contributor.contributorRef);
    }
    return authorized;
  },
  'nanohost.core-workspace-prebind': (
    { core, sqlite }: WorkspaceEvidence,
    workspaceId: string,
    lineage: Parameters<typeof currentScheduledTurnWorkspaceAuthority>[1],
    expected: Pick<
      NonNullable<ReturnType<(typeof pairedQueries)['nanohost.core-prebind-selection']>>,
      'queueEntryId' | 'choice'
    >,
    sandboxBindingRef: string
  ) => {
    const queued = findSchedulerAdmissionForTurn(core, lineage);
    if (
      workspaceId !== lineage.workspaceId ||
      queued?.queueEntryId !== expected.queueEntryId ||
      !isDeepStrictEqual(queued.workerStorageChoice, expected.choice)
    )
      return null;
    const preparing = listSchedulerExecutionAttemptsForTurn(core, lineage).find(
      (attempt) => attempt.queueEntryId === expected.queueEntryId && attempt.phase === 'open'
    );
    if (
      !preparing ||
      preparing.disposition !== 'not_accepted' ||
      preparing.operationId !== null ||
      preparing.deadline !== null ||
      !currentScheduledTurnWorkspaceAuthority(core, lineage, 'runtime.launch', true)
    )
      return null;
    return readNanoHostPreBindCensus({ sqlite }, { sandboxBindingRef });
  },
  'nanohost.core-workspace-steer': (
    pair: WorkspaceEvidence,
    workspaceId: string,
    target: {
      workspaceId: string;
      threadId: string;
      turnId: string;
      attemptId: string;
      harnessInstanceId: string;
      harnessHandleId: string;
      launchId: string;
    },
    inspectSlot: boolean,
    consumer: CredentialConsumer,
    delivery: { inputItemId: string; inputDigest: string } | null
  ) => {
    const { core, sqlite } = pair;
    const native = submittedAttempt(pair, target.attemptId);
    const attempt = requireSchedulerExecutionAttempt(core, target.attemptId);
    if (
      workspaceId !== target.workspaceId ||
      consumer.scope.workspaceId !== workspaceId ||
      consumer.scope.threadId !== target.threadId ||
      consumer.scope.turnId !== target.turnId ||
      consumer.scope.launchId !== target.launchId ||
      attempt.inputRef !== consumer.snapshotId ||
      attempt.workspaceId !== workspaceId ||
      attempt.threadId !== target.threadId ||
      attempt.turnId !== target.turnId ||
      attempt.launchId !== target.launchId
    )
      throw new Error('Steer lost its original Task lineage.');
    const credentials = carriageCredentials(core, consumer);
    const row = drizzle(
      sqlite
    ).get(sql`SELECT b.schema_version AS bindingVersion,h.schema_version AS harnessVersion,
      h.lifecycle_state AS lifecycle,h.drain_state AS drain,
      h.operation_state AS state,h.result_fingerprint AS fingerprint,
      CASE WHEN length(CAST(h.result_json AS BLOB))<=65536 THEN h.result_json ELSE NULL END AS result,
      h.result_json IS NOT NULL AS hasResult
      FROM harness_residency b JOIN harness_instance_records h ON h.harness_instance_id=b.harness_instance_id
      WHERE b.harness_handle_id=${target.harnessHandleId} AND b.harness_instance_id=${target.harnessInstanceId} AND b.launch_id=${target.launchId}
        AND b.workspace_id=${target.workspaceId} AND b.thread_id=${target.threadId} AND b.occupied_turn_id=${target.turnId} AND b.occupied_attempt_id=${target.attemptId} AND b.occupied_turn_id IS NOT NULL`) as
      | {
          bindingVersion: number;
          harnessVersion: number;
          lifecycle: string;
          drain: string;
          state: string;
          fingerprint: string | null;
          result: string | null;
          hasResult: number;
        }
      | undefined;
    if (!row) return { native, credentials, binding: null, text: null };
    const { result, ...binding } = row;
    let consumed = false;
    if (inspectSlot && result && ['idle', 'settled'].includes(binding.state)) {
      const {
        consumption: _consumption,
        consumerContext: _context,
        ...envelope
      } = JSON.parse(result);
      consumed = !!readConsumedNanoHostHarnessResult(core, envelope, { sqlite });
    }
    let text: string | null = null;
    if (delivery) {
      const generation = readWorkspaceLifecycle(core.sqlite, workspaceId)?.generation;
      if (!generation) throw new Error('Steer Workspace generation is unavailable.');
      const scope = {
        ...nativeProductScope(
          core.dataRoot,
          { kind: 'workspace' as const, workspaceId },
          undefined,
          generation
        ),
        sqlite: pair.workspaceDb.sqlite,
      };
      const thread = ThreadSchema.parse(
        readNativeProduct(scope, 'thread', target.threadId)?.record
      );
      if (
        thread.owner.kind !== 'workspace' ||
        thread.owner.workspaceId !== workspaceId ||
        thread.id !== target.threadId
      )
        throw new Error('Steer Thread owner changed.');
      const position = readThreadItemPosition(scope.sqlite, target.threadId, delivery.inputItemId);
      const item =
        position?.turnId === target.turnId
          ? readNativeThreadItem(scope, target.threadId, delivery.inputItemId)
          : undefined;
      if (
        item?.type === 'user-message' &&
        item.turnId === target.turnId &&
        item.actor.kind === 'user' &&
        createHash('sha256').update(item.text).digest('hex') === delivery.inputDigest
      )
        text = item.text;
    }
    return {
      native,
      credentials,
      text,
      binding: { ...binding, resultAvailable: !!result, consumed },
    };
  },
  'nanohost.core-workspace-retirement-admission': (
    { core }: WorkspaceEvidence,
    workspaceId: string,
    attemptId: string,
    turnId: string
  ) => {
    const attempt = requireSchedulerExecutionAttempt(core, attemptId);
    return (
      attempt.phase === 'open' &&
      attempt.workspaceId === workspaceId &&
      attempt.turnId === turnId &&
      readWorkspaceLifecycle(core.sqlite, workspaceId)?.state === 'active' &&
      currentSchedulerAdmissionWorkspaceAuthority(
        core,
        requireSchedulerExecutionAttemptAdmissionContext(core, attemptId),
        'runtime.launch',
        true
      )
    );
  },
  'nanohost.core-workspace-collection-effect': (
    pair: WorkspaceEvidence,
    workspaceId: string,
    subject: Parameters<(typeof pairedQueries)['nanohost.core-fixed-effect']>[1],
    identity: WorkspaceCollectionIdentity,
    cursor: WorkspaceSnapshotCursor | null,
    idle: boolean
  ) => {
    const facts = pairedQueries['nanohost.core-fixed-effect'](pair, subject);
    if (!facts || !subject.journalRef) return null;
    const { attempt } = facts;
    if (
      attempt.workspaceId !== workspaceId ||
      identity.workspaceId !== workspaceId ||
      identity.launchId !== attempt.launchId ||
      identity.threadId !== attempt.threadId ||
      identity.turnId !== attempt.turnId ||
      identity.packageSnapshotId !== attempt.inputRef ||
      identity.storageRef !== subject.collectionStorageRef ||
      !isDeepStrictEqual(readWorkspaceSnapshotCursor(pair.workspaceDb, identity), cursor)
    )
      return null;
    if (cursor === null) {
      requireWorkspaceBaselineInitialization(pair.workspaceDb, identity);
    } else if (
      readWorkspaceCollection(pair.workspaceDb, identity) ||
      (idle &&
        !listWorkspaceReconciliationRecords(pair.workspaceDb, workspaceId).some(
          (record) =>
            record.id === `wrr_capture_${identity.collectionId}` &&
            record.stateAfter === 'requires-human'
        ))
    )
      return null;
    return facts;
  },
  'nanohost.core-workspace-fixed-effect': (
    pair: WorkspaceEvidence,
    workspaceId: string,
    subject: Parameters<(typeof pairedQueries)['nanohost.core-fixed-effect']>[1]
  ) => {
    const owner = subject.journalRef?.execution.owner;
    if (owner?.kind !== 'workspace' || owner.workspaceId !== workspaceId)
      throw new Error('Fixed effect requires its original Workspace.');
    return pairedQueries['nanohost.core-fixed-effect'](pair, subject);
  },
  'nanohost.core-workspace-comparison': (
    pair: WorkspaceEvidence,
    workspaceId: string,
    input: Parameters<(typeof pairedQueries)['nanohost.core-handle-evidence']>[1],
    consumer: CredentialConsumer
  ) => {
    if (
      input.workspaceId !== workspaceId ||
      consumer.scope.workspaceId !== workspaceId ||
      input.launchId !== consumer.scope.launchId ||
      input.threadId !== consumer.scope.threadId
    )
      throw new Error('Credential comparison has no exact handle owner.');
    const { core, workspaceDb } = pair;
    const row = pairedQueries['nanohost.core-handle-evidence'](pair, input);
    if (!row) throw new Error('Credential comparison has no original handle.');
    const versions = JSON.parse(row.versions ?? 'null') as Array<{
      targetEnvVarName?: string;
      targetPath?: string;
      vaultReferenceId: string;
      materialVersion: number;
      grantId: string;
      planId: string;
      receiptId: string;
    }>;
    const declared = consumer.credentials.declarations
      .flatMap((item) =>
        item.visibility === 'runtime-env'
          ? [item.targetEnvVarName]
          : item.visibility === 'runtime-file'
            ? [item.targetPath]
            : []
      )
      .sort();
    if (
      !Array.isArray(versions) ||
      !isDeepStrictEqual(
        [...new Set(versions.map((item) => item.targetPath ?? item.targetEnvVarName))].sort(),
        declared
      ) ||
      new Set(versions.map((item) => item.receiptId)).size !== versions.length
    )
      throw new Error('Original credential comparison set is contradictory.');
    const evidence = versions.map((item) => {
      const timestamp = new Date().toISOString();
      const file = item.targetPath !== undefined;
      const target = file ? item.targetPath : item.targetEnvVarName;
      if (typeof target !== 'string' || (file && item.targetEnvVarName !== undefined))
        throw new Error('Original credential target is unavailable.');
      const generations = versions.filter(
        (value) => (value.targetPath ?? value.targetEnvVarName) === target
      );
      const generation = generations.indexOf(item);
      if (!file && generations.length !== 1)
        throw new Error('Environment comparison lineage is contradictory.');
      if (
        typeof item.vaultReferenceId !== 'string' ||
        !item.vaultReferenceId ||
        typeof item.grantId !== 'string' ||
        !item.grantId ||
        typeof item.planId !== 'string' ||
        !item.planId ||
        typeof item.receiptId !== 'string' ||
        !item.receiptId ||
        !Number.isSafeInteger(item.materialVersion) ||
        item.materialVersion <= 0
      )
        throw new Error('Original Vault injection evidence is unavailable.');
      const plan = getVaultInjectionPlan(core, item.planId);
      if (
        !plan ||
        plan.grantId !== item.grantId ||
        plan.status !== 'active' ||
        plan.injectionVisibility !== (file ? 'runtime-file' : 'runtime-env') ||
        plan.targetEnvVarName !== (file ? null : target) ||
        plan.targetPath !== (file ? target : null) ||
        plan.capabilityId !== null ||
        plan.backendCapabilityRequirement !==
          (file ? JSON.stringify(WORKER_CREDENTIAL_FILE_REQUIREMENT) : 'runtime-env') ||
        !plan.packageSnapshotId
      )
        throw new Error('Original Vault injection plan is unavailable.');
      const original = requireAgentEnvironmentPackageSnapshot(
        workspaceDb,
        consumer.scope.workspaceId,
        plan.packageSnapshotId
      ).snapshot;
      const declarations = original.credentials.declarations.filter(
        (declaration) =>
          (file
            ? declaration.visibility === 'runtime-file' && declaration.targetPath === target
            : declaration.visibility === 'runtime-env' &&
              declaration.targetEnvVarName === target) && declaration.vaultGrantId === item.grantId
      );
      if (
        declarations.length !== 1 ||
        original.scope.workspaceId !== consumer.scope.workspaceId ||
        original.scope.threadId !== consumer.scope.threadId ||
        original.scope.launchId !== consumer.scope.launchId ||
        original.agent.agentId !== consumer.agent.agentId
      )
        throw new Error('Original Vault injection package does not own this binding.');
      const receipt = getVaultInjectionReceipt(core, item.receiptId);
      if (
        !receipt ||
        receipt.planId !== item.planId ||
        receipt.grantId !== item.grantId ||
        receipt.launchId !== consumer.scope.launchId ||
        receipt.capabilityCallId !== null ||
        receipt.revocationStatus !==
          (file && generation < generations.length - 1 ? 'revoked' : 'active') ||
        (receipt.expiresAt !== null && receipt.expiresAt <= timestamp)
      )
        throw new Error('Original successful Vault injection receipt is unavailable.');
      let fileProof: ReturnType<typeof WorkerCredentialReceiptSchema.parse> | null = null;
      if (file) {
        const { replacesReceiptId, ...proof } = JSON.parse(receipt.backendSummary) as Record<
          string,
          unknown
        >;
        if (
          replacesReceiptId !==
          (generation === 0 ? undefined : generations[generation - 1]!.receiptId)
        )
          throw new Error('Credential replacement receipt chain is contradictory.');
        fileProof = WorkerCredentialReceiptSchema.parse(proof);
      }
      const { grant, reference } = assertCurrentWorkerCredentialAuthority(
        core,
        consumer,
        () => timestamp,
        declarations[0]!
      );
      if (reference.referenceId !== item.vaultReferenceId || grant.ownerScope === 'user')
        throw new Error('Original Vault reference does not match its grant.');
      const originalGrants = original.vault.grants.filter((entry) => entry.id === item.grantId);
      if (
        originalGrants.length !== 1 ||
        originalGrants[0]!.vaultRefId !== item.vaultReferenceId ||
        originalGrants[0]!.scope !== grant.lifetime ||
        (originalGrants[0]!.expiresAt ?? null) !== grant.expiresAt ||
        (grant.lifetime === 'turn' && original.scope.turnId !== consumer.scope.turnId) ||
        (receipt && receipt.expiresAt !== grant.expiresAt)
      )
        throw new Error('Original Vault lifetime does not authorize this consumer.');
      const {
        referenceId,
        ownerScope,
        workspaceId: referenceWorkspaceId,
        userId,
        backendKind,
        currentVersion,
      } = reference;
      return {
        reference: {
          referenceId,
          ownerScope,
          workspaceId: referenceWorkspaceId,
          userId,
          backendKind,
          currentVersion,
        },
        ownerScope: grant.ownerScope,
        expiresAt: grant.expiresAt,
        target,
        file,
        generation,
        declarationId: declarations[0]!.id,
        grantId: item.grantId,
        planId: item.planId,
        receiptId: item.receiptId,
        materialVersion: item.materialVersion,
        fileProof,
      };
    });
    const helperProduced = !!drizzle(core.sqlite).get(sql`
      SELECT 1 FROM vault_injection_receipts WHERE launch_id = ${input.launchId}
      AND backend_summary LIKE 'credential-helper:%:get-produced' LIMIT 1`);
    return { evidence, helperProduced };
  },
  'nanohost.core-workspace-file-authority': (
    { core }: WorkspaceEvidence,
    workspaceId: string,
    attemptId: string,
    consumer: CredentialConsumer,
    file: FileDeclarationRef,
    checkAll: boolean
  ) => {
    const attempt = fixedEffectAttempt(core, attemptId);
    if (
      consumer.scope.workspaceId !== workspaceId ||
      attempt.workspaceId !== workspaceId ||
      attempt.inputRef !== consumer.snapshotId ||
      attempt.launchId !== consumer.scope.launchId ||
      attempt.threadId !== consumer.scope.threadId ||
      attempt.turnId !== consumer.scope.turnId
    )
      throw new Error('Credential carriage lost its original execution.');
    const expiresAt = runtimeFileExpiry(core, consumer, file);
    const expiries = checkAll
      ? carriageCredentials(core, consumer).map((value) => value.expiresAt)
      : [expiresAt];
    return { attempt, expiresAt, expiries };
  },
  'nanohost.core-workspace-file-effect': (
    pair: WorkspaceEvidence,
    workspaceId: string,
    subject: Parameters<(typeof pairedQueries)['nanohost.core-fixed-effect']>[1],
    consumer: CredentialConsumer,
    file: FileDeclarationRef
  ) => {
    const facts = pairedQueries['nanohost.core-fixed-effect'](pair, subject);
    if (
      !facts ||
      consumer.snapshotId !== subject.packageSnapshotId ||
      consumer.scope.workspaceId !== workspaceId ||
      facts.attempt.workspaceId !== workspaceId ||
      facts.attempt.launchId !== consumer.scope.launchId ||
      facts.attempt.turnId !== consumer.scope.turnId ||
      facts.attempt.threadId !== consumer.scope.threadId
    )
      throw new Error('Credential delivery no longer has its original attempt.');
    return { facts, expiresAt: runtimeFileExpiry(pair.core, consumer, file) };
  },
  'nanohost.core-workspace-provider-authority': (
    { core }: WorkspaceEvidence,
    workspaceId: string,
    consumer: CredentialConsumer,
    bindings: readonly WorkerProviderCredentialBinding[],
    requireReceipt: boolean
  ) =>
    bindings.map((binding) => {
      if (workspaceId !== consumer.scope.workspaceId)
        throw new Error('Provider Workspace changed.');
      const expiresAt = providerExpiry(core, consumer, binding);
      if (requireReceipt) {
        const receipt = getVaultInjectionReceipt(core, binding.receiptId);
        if (
          !receipt ||
          receipt.revocationStatus !== 'active' ||
          receipt.planId !== binding.planId ||
          receipt.grantId !== binding.grantId ||
          receipt.launchId !== consumer.scope.launchId
        )
          throw new Error('Provider canonical receipt is incomplete.');
      }
      return expiresAt;
    }),
  'nanohost.core-workspace-provider-effect': (
    pair: WorkspaceEvidence,
    workspaceId: string,
    subject: Parameters<(typeof pairedQueries)['nanohost.core-fixed-effect']>[1],
    consumer: CredentialConsumer,
    binding: WorkerProviderCredentialBinding
  ) => {
    if (
      consumer.snapshotId !== subject.packageSnapshotId ||
      consumer.scope.workspaceId !== workspaceId
    )
      throw new Error('Provider effect belongs to a different package.');
    const facts = pairedQueries['nanohost.core-fixed-effect'](pair, subject);
    if (
      !facts ||
      facts.attempt.workspaceId !== workspaceId ||
      facts.attempt.launchId !== consumer.scope.launchId
    )
      throw new Error('Provider delivery no longer has its original attempt.');
    return { facts, expiresAt: providerExpiry(pair.core, consumer, binding) };
  },
  'nanohost.core-workspace-carriage': (
    pair: WorkspaceEvidence,
    workspaceId: string,
    input: Parameters<(typeof pairedQueries)['nanohost.core-carriage']>[1]
  ) => {
    if (input.launch?.workspaceId !== workspaceId) throw new Error('Missing launch Workspace.');
    return pairedQueries['nanohost.core-carriage'](pair, input);
  },
  'nanohost.core-workspace-member-close': (
    pair: WorkspaceEvidence,
    workspaceId: string,
    input: Parameters<typeof readNanoHostIdleCloseAuthority>[1],
    operationId: string,
    sequence: number,
    successorAttemptId: string
  ) => {
    // B09 eligibility can lapse after the Native member seal; a lapse drains A.
    assertCurrentSchedulerRetirementSelection(pair.core, {
      attemptId: successorAttemptId,
      stage: 'seal',
      warmHandoff: true,
      expectedWorkspaceId: workspaceId,
    });
    return pairedQueries['nanohost.core-dispatched-close'](pair, input, operationId, sequence);
  },
};
function readLoginThread(db: WorkspaceDb, threadId: string) {
  const thread = readProduct(
    db.sqlite,
    { kind: 'workspace', workspaceId: db.workspaceId },
    'thread',
    threadId
  );
  if (!thread) throw new Error('NanoHost Login Thread is unavailable.');
  return thread.record;
}
const captureQueries = {
  'core.retained-capture-records': (
    db: WorkspaceDb,
    workspaceId: string,
    collectionIds: readonly string[]
  ) => {
    const records = listWorkspaceReconciliationRecords(db, workspaceId);
    return {
      databasePath: db.sqlite.name,
      records: records.filter((row) => collectionIds.some((id) => row.id === `wrr_capture_${id}`)),
    };
  },
  'core.retained-capture-attachment': (
    db: WorkspaceDb,
    workspaceId: string,
    threadId: string,
    turnId: string,
    attemptId: string
  ) => {
    const { launch } = readOriginalTurnRun(db.sqlite, workspaceId, threadId, turnId, attemptId);
    const turn = readProduct(db.sqlite, { kind: 'workspace', workspaceId }, 'turn', turnId)?.record;
    return {
      threadId: turn?.threadId,
      agentId: turn?.agentId,
      launchId: launch.launchId,
      packageSnapshotId: launch.packageSnapshotId,
      retainedStorage: launch.retainedStorage,
    };
  },
  'core.retained-capture-collection': (
    db: WorkspaceDb,
    workspaceId: string,
    storageRef: string,
    workSlot: string,
    collectionId: string
  ) => {
    const retained = db.sqlite
      .prepare(
        'SELECT schema_version AS schemaVersion, identity_json AS identity FROM workspace_snapshot_collections WHERE workspace_id=? AND storage_ref=? AND work_slot=? AND collection_id=?'
      )
      .get(workspaceId, storageRef, workSlot, collectionId) as
      | { schemaVersion: unknown; identity: string }
      | undefined;
    if (!retained) return null;
    const identity = readRetainedV1(retained, () =>
      WorkspaceCollectionIdentitySchema.parse(JSON.parse(retained.identity))
    );
    if (
      identity.workspaceId !== workspaceId ||
      identity.storageRef !== storageRef ||
      identity.workSlot !== workSlot ||
      identity.collectionId !== collectionId
    )
      throw new Error('Workspace collection row conflicts with its identity.');
    const receipt = readWorkspaceCollection(db, identity);
    if (!receipt) throw new Error('Workspace collection disappeared during verification.');
    return { identity, result: receipt.result, hasCandidate: receipt.candidate !== null };
  },
  'core.retained-capture-bundle': (db: WorkspaceDb, workspaceId: string, collectionId: string) =>
    listStoredWorkspaceEvidenceBundles(db, workspaceId).find(
      (row) => row.id === `evb_capture_${collectionId}`
    ) ?? null,
} as const;
const retainedWorkspaceQueries = {
  'nanohost.core-workspace-historical-package': (
    { workspaceDb }: WorkspaceEvidence,
    workspaceId: string,
    _status: string | undefined
  ) => ({ workspaceId, databasePath: workspaceDb.sqlite.name }),
  'nanohost.core-workspace-retiring-proof': (
    { workspaceDb, core }: WorkspaceEvidence,
    workspaceId: string,
    _status: string | undefined,
    threadId: string,
    attemptId: string,
    attachmentGeneration: number | undefined
  ) => {
    const report = readThreadResumeProof(workspaceDb.sqlite, workspaceId, threadId);
    const generation = report?.retainedStorage.attachmentGeneration;
    const predecessor =
      generation !== undefined &&
      attachmentGeneration !== undefined &&
      generation !== attachmentGeneration &&
      readReleasedSandboxRefusalPredecessor(
        core,
        requireSchedulerExecutionAttempt(core, attemptId),
        attemptId
      ) !== null;
    return { report, predecessor };
  },
} as const;
const workspaceQueries = {
  ...retainedWorkspaceQueries,
  'nanohost.core-workspace-close-replay': (
    { core, sqlite, workspaceDb }: WorkspaceEvidence,
    workspaceId: string,
    result: Parameters<typeof readConsumedNanoHostHarnessResult>[1],
    threadId: string
  ) => {
    const consumed = readConsumedNanoHostHarnessResult(core, result, { sqlite });
    if (
      !consumed?.operations.includes('session.close') ||
      consumed.receiver?.workspaceId !== workspaceId ||
      consumed.receiver.threadId !== threadId
    )
      return false;
    const record = readLoginThread(workspaceDb, threadId);
    return (
      !Object.hasOwn(record, 'login') &&
      (!Array.isArray(record.requiredFeatures) ||
        !record.requiredFeatures.includes(NATIVE_THREAD_LOGIN_FEATURE))
    );
  },
  'nanohost.core-workspace-transcript': (
    { sqlite, workspaceDb }: WorkspaceEvidence,
    workspaceId: string,
    lineage: WorkerControlLineage
  ) => {
    if (lineage.workspaceId !== workspaceId) throw new Error('Transcript Workspace owner changed.');
    const published = new Set<string>();
    let afterSequence = 0;
    for (;;) {
      const page = readControlWorkObservations(
        workspaceDb.sqlite,
        { kind: 'workspace', workspaceId },
        {
          threadId: lineage.threadId,
          turnId: lineage.turnId,
          afterSequence,
          limit: 128,
        }
      );
      for (const row of page) if (row.type === 'content.published') published.add(row.id);
      if (page.length < 128) break;
      afterSequence = page.at(-1)!.seq;
    }
    return listWorkerControlAcceptedEvents({ sqlite }, lineage).filter(
      ({ event }) =>
        event.type === 'observation.recorded' &&
        event.data.content.state === 'expected' &&
        !published.has(
          `${workerObservationRecordId(lineage.packageSnapshotId, event.data.observationId)}:publication`
        )
    );
  },
  'nanohost.core-workspace-login-thread': (
    { workspaceDb }: WorkspaceEvidence,
    workspaceId: string,
    threadId: string
  ) => {
    if (workspaceDb.workspaceId !== workspaceId) throw new Error('Login Workspace changed.');
    return readHarnessLoginThread(workspaceDb, threadId);
  },
  'nanohost.core-workspace-login-departure': (
    { sqlite, workspaceDb }: WorkspaceEvidence,
    workspaceId: string,
    input: Parameters<typeof readNanoHostHarnessCloseReceiver>[1],
    runtimeTargetId: string
  ) => {
    const receiver = readNanoHostHarnessCloseReceiver({ sqlite }, input);
    if (receiver.workspaceId !== workspaceId)
      throw new Error('NanoHost Login close receiver scope conflicts.');
    const record = readLoginThread(workspaceDb, receiver.threadId);
    const target = getNanoHostRuntimeTarget({ sqlite }, runtimeTargetId);
    return {
      receiver,
      login: Object.hasOwn(record, 'login') ? NativeThreadLoginSchema.parse(record.login) : null,
      target:
        target?.ready && target.predecessorFenced && target.physicalEpoch
          ? {
              physicalEpoch: target.physicalEpoch,
              connectionGeneration: target.connectionGeneration,
            }
          : null,
    };
  },
  'nanohost.core-workspace-login-open': (
    { sqlite, workspaceDb }: WorkspaceEvidence,
    workspaceId: string,
    threadId: string,
    path: string
  ) => {
    if (workspaceDb.sqlite.name !== path)
      throw new Error('NanoHost session.open Workspace generation changed.');
    const record = readLoginThread(workspaceDb, threadId);
    return {
      currentHandle: readNanoHostThreadHandleLaunch({ sqlite }, { workspaceId, threadId }),
      login: Object.hasOwn(record, 'login') ? NativeThreadLoginSchema.parse(record.login) : null,
    };
  },
  ...membershipQueries,
  'nanohost.core-workspace-revocation': (
    { core, sqlite, workspaceDb }: WorkspaceEvidence,
    workspaceId: string,
    anchor: WorkerBackendSessionRecord,
    input: {
      backendId: string;
      correlationHash: string;
      declarationId: string;
      planId: string;
      receiptId: string;
    }
  ) => {
    const attempt = requireSchedulerExecutionAttempt(core, anchor.attemptId);
    if (
      attempt.backendId !== input.backendId ||
      commandInputHash(schedulerExecutionCorrelation(attempt)) !== input.correlationHash ||
      !isDeepStrictEqual(anchor, getWorkerBackendSession({ sqlite }, anchor.attemptId)) ||
      anchor.packageSnapshotId !== attempt.inputRef ||
      anchor.launchId !== attempt.launchId ||
      workspaceId !== attempt.workspaceId ||
      anchor.workspaceId !== workspaceId ||
      anchor.threadId !== attempt.threadId
    )
      throw new Error('Credential revocation has no exact placement authority.');
    // Withdrawal needs the original binding, not a fresh grant that may already be revoked.
    const { snapshot } = requireAgentEnvironmentPackageSnapshot(
      workspaceDb,
      workspaceId,
      anchor.packageSnapshotId
    );
    const declaration = snapshot.credentials.declarations.find(
      (value) => value.id === input.declarationId
    );
    const plan = getVaultInjectionPlan(core, input.planId);
    const receipt = getVaultInjectionReceipt(core, input.receiptId);
    if (
      !declaration ||
      (declaration.visibility !== 'runtime-file' &&
        declaration.visibility !== 'sandbox-provider') ||
      !plan ||
      plan.grantId !== declaration.vaultGrantId ||
      (declaration.visibility === 'runtime-file'
        ? plan.targetPath !== declaration.targetPath
        : plan.injectionVisibility !== 'backend-provider' ||
          plan.targetEnvVarName !== declaration.provider.credentialKey) ||
      receipt?.planId !== plan.planId ||
      receipt.launchId !== attempt.launchId
    )
      throw new Error('Credential revocation contradicts its exact binding.');
    return declaration;
  },
  'nanohost.core-workspace-unknown-image': (
    { core, sqlite, workspaceDb }: WorkspaceEvidence,
    workspaceId: string,
    attempt: ReturnType<typeof requireSchedulerExecutionAttempt>
  ) => {
    if (
      attempt.workspaceId !== workspaceId ||
      !isDeepStrictEqual(attempt, requireSchedulerExecutionAttempt(core, attempt.attemptId))
    )
      throw new Error('Original image attempt changed.');
    const retained = readNanoHostCleanupOnly(sqlite, attempt);
    if (!retained) return false;
    const { session } = retained;
    const target = getNanoHostRuntimeTarget({ sqlite }, session.runtimeTargetId);
    if (!target) return false;
    const pkg = findNamedAgentEnvironmentPackageSnapshot(
      workspaceDb,
      workspaceId,
      session.launchId,
      session.packageSnapshotId
    );
    return (
      !!pkg &&
      readNanoHostInitialImageDecision(
        workspaceDb,
        pkg.snapshot,
        attempt,
        session,
        target,
        new Date().toISOString()
      ) === 'unknown-hold'
    );
  },
  'nanohost.core-workspace-release-proof': (
    pair: WorkspaceEvidence,
    workspaceId: string,
    attempt: Parameters<typeof releaseProof>[1],
    anchor: WorkerBackendSessionRecord
  ) => {
    if (workspaceId !== attempt.workspaceId) return null;
    return releaseProof(pair, attempt, anchor, pair.workspaceDb);
  },
  'nanohost.core-workspace-provenance': (
    pair: WorkspaceEvidence,
    workspaceId: string,
    attemptId: string,
    launchId: string,
    snapshotId: string
  ) => {
    const proof = harnessProvenance(pair, attemptId, launchId);
    if (
      proof.lease?.workspaceId !== workspaceId ||
      proof.lease.launchId !== launchId ||
      proof.lease.inputRef !== snapshotId
    )
      throw new Error('Worker provenance does not match the original Workspace and launch.');
    const record = requireAgentEnvironmentPackageSnapshot(
      pair.workspaceDb,
      workspaceId,
      snapshotId
    );
    const resume = proof.durableReservation
      ? reconstructDurableHarnessSessionSelection(pair.workspaceDb, proof.durableReservation).resume
      : null;
    return {
      ...proof,
      record: {
        snapshot: record.snapshot,
        compatibility: nanoHostPackageCompatibilityKeys(record.retainedSnapshot),
      },
      resume,
    };
  },
  'nanohost.core-workspace-create-proof': (
    { core, sqlite, workspaceDb }: WorkspaceEvidence,
    workspaceId: string,
    expected: ReturnType<typeof requireSchedulerExecutionAttempt>,
    targetId: string,
    physicalEpoch: string,
    mode: 'observe' | 'applied' | 'retire'
  ) => {
    const attempt = requireSchedulerExecutionAttempt(core, expected.attemptId);
    if (workspaceId !== attempt.workspaceId || !isDeepStrictEqual(expected, attempt)) return null;
    const target = getNanoHostRuntimeTarget({ sqlite }, targetId);
    if (!target?.ready || target.physicalEpoch !== physicalEpoch) return null;
    const owner = { sqlite };
    const anchor = getWorkerBackendSession(owner, attempt.attemptId);
    // A warm member can observe its creator's retained Create. It cannot apply or
    // retire a receipt on the creator's behalf.
    if (mode === 'observe' && anchor && !anchor.originalPlacement) {
      if (
        anchor.workspaceId !== workspaceId ||
        anchor.threadId !== attempt.threadId ||
        anchor.turnId !== attempt.turnId ||
        anchor.launchId !== attempt.launchId ||
        anchor.sandboxBindingRef !== attempt.bindingRef ||
        anchor.packageSnapshotId !== attempt.inputRef
      )
        return null;
      const creator = readNanoHostCreatorForSession(owner, anchor);
      if (!creator || creator.workspaceId !== workspaceId) return null;
      const original = requireSchedulerExecutionAttempt(core, creator.attemptId);
      const subject = readJournalCreateSubject(workspaceDb, original, creator, target, {
        generation: readWorkspaceLifecycle(core.sqlite, workspaceId)?.generation,
        original: readNanoHostOriginalPlacement(
          owner,
          `worker_backend_sessions:${creator.attemptId}`
        ),
      });
      return subject ? { subject, applied: false, retired: false } : null;
    }
    const subject = readJournalCreateSubject(workspaceDb, attempt, anchor, target, null);
    if (!subject) return null;
    return {
      subject,
      applied:
        mode === 'applied' &&
        hasAppliedLiveCreate(workspaceDb, attempt, subject, physicalEpoch, sqlite),
      retired: mode === 'retire' && mayRetireCreateReceipt(workspaceDb, attempt, subject, sqlite),
    };
  },
  'nanohost.core-workspace-cleanup-observation': (
    evidence: WorkspaceEvidence,
    workspaceId: string,
    attempt: Parameters<typeof cleanupObservation>[1],
    unenqueued: Parameters<typeof cleanupObservation>[2]
  ) =>
    workspaceId === attempt.workspaceId
      ? cleanupObservation(evidence, attempt, unenqueued, evidence.workspaceDb)
      : null,
  'nanohost.core-workspace-epoch': readPriorEpochQualification,
  'nanohost.core-workspace-collection': (
    { workspaceDb }: WorkspaceEvidence,
    workspaceId: string,
    identity: WorkspaceCollectionIdentity,
    mode: 'baseline' | 'capture'
  ) => {
    if (identity.workspaceId !== workspaceId)
      throw new Error('Workspace collection owner changed.');
    if (mode === 'baseline') requireWorkspaceBaselineInitialization(workspaceDb, identity);
    const recorded = mode === 'capture' && !!readWorkspaceCollection(workspaceDb, identity);
    return {
      recorded,
      cursor: recorded ? null : readWorkspaceSnapshotCursor(workspaceDb, identity),
    };
  },
  'nanohost.core-workspace-baseline': (
    { core, workspaceDb }: WorkspaceEvidence,
    workspaceId: string,
    identity: WorkspaceCollectionIdentity,
    purpose:
      | { kind: 'materialize' }
      | { kind: 'initialize'; attemptId: string }
      | { kind: 'submit'; original: SchedulerExecutionAttemptRecord }
  ) => {
    if (identity.workspaceId !== workspaceId) throw new Error('Workspace baseline owner changed.');
    const cursor = readWorkspaceSnapshotCursor(workspaceDb, identity);
    if (purpose.kind === 'initialize') {
      const attempt = requireSchedulerExecutionAttempt(core, purpose.attemptId);
      if (
        attempt.workspaceId !== workspaceId ||
        attempt.turnId !== identity.turnId ||
        attempt.launchId !== identity.launchId
      )
        throw new Error('Workspace baseline lost its original attempt.');
      return {
        kind: purpose.kind,
        cursor,
        canReplace:
          !cursor && !!readReleasedSandboxRefusalPredecessor(core, attempt, purpose.attemptId),
      };
    }
    const baseline = cursor ? readWorkspaceBaselineIdentity(workspaceDb, identity) : null;
    if (baseline && baseline.workspaceId !== workspaceId)
      throw new Error('Workspace baseline lineage changed.');
    if (purpose.kind === 'materialize')
      return {
        kind: purpose.kind,
        cursor,
        initialPackage: baseline
          ? requireAgentEnvironmentPackageSnapshot(
              workspaceDb,
              workspaceId,
              baseline.packageSnapshotId
            ).snapshot
          : null,
      };
    const attempt = requireSchedulerExecutionAttempt(core, purpose.original.attemptId);
    if (
      !isDeepStrictEqual(attempt, purpose.original) ||
      attempt.workspaceId !== workspaceId ||
      attempt.launchId !== identity.launchId ||
      attempt.inputRef !== identity.packageSnapshotId
    )
      throw new Error('Native submit lost its original attempt.');
    const retainedRecord = findNamedAgentEnvironmentPackageSnapshot(
      workspaceDb,
      workspaceId,
      identity.launchId,
      identity.packageSnapshotId
    );
    const baselinePackage = baseline
      ? findNamedAgentEnvironmentPackageSnapshot(
          workspaceDb,
          workspaceId,
          baseline.launchId,
          baseline.packageSnapshotId
        )?.snapshot
      : null;
    return {
      kind: purpose.kind,
      cursor,
      baseline,
      retainedRecord: retainedRecord && {
        snapshot: retainedRecord.snapshot,
        compatibility: nanoHostPackageCompatibilityKeys(retainedRecord.retainedSnapshot),
      },
      baselineScope: baselinePackage?.scope,
    };
  },
  'nanohost.core-workspace-run': (
    { core, sqlite, workspaceDb }: WorkspaceEvidence,
    workspaceId: string,
    request:
      | { attemptId: string; mode: 'preflight' }
      | {
          attemptId: string;
          mode: 'task' | 'reserve';
          expected: SchedulerExecutionAttemptRecord;
          sandboxBindingRef: string | null;
        }
  ) => {
    const attempt = requireSchedulerExecutionAttempt(core, request.attemptId);
    if (
      attempt.workspaceId !== workspaceId ||
      (request.mode !== 'preflight' && !isDeepStrictEqual(request.expected, attempt))
    )
      throw new Error('Participant reservation execution changed before launch.');
    const task =
      request.mode === 'preflight'
        ? null
        : readAdmittedTaskForTurn(workspaceDb.sqlite, workspaceId, attempt.turnId);
    const taskClaim = task
      ? {
          state: task.state,
          taskId: task.taskId,
          dbGeneration: task.dbGeneration,
          goalId: task.parent.kind === 'goal' ? task.parent.goalId : null,
        }
      : null;
    const durable =
      request.mode === 'task' ? null : readParticipantRunReservation(sqlite, request.attemptId);
    const rebuilt =
      durable && request.mode === 'reserve'
        ? reconstructDurableHarnessSessionSelection(workspaceDb, durable)
        : null;
    const queued =
      !durable && request.mode !== 'task'
        ? readQueuedSandboxTurn(workspaceDb.sqlite, attempt, () =>
            captureThreadContinuityInSnapshot(workspaceDb, attempt.threadId)
          )
        : null;
    const storage =
      request.mode === 'reserve' && !durable && request.sandboxBindingRef
        ? getWorkerStorageBindingForSandbox(
            { sqlite },
            { sandboxBindingRef: request.sandboxBindingRef }
          )
        : null;
    return {
      threadId: attempt.threadId,
      task: taskClaim,
      durable,
      rebuilt: rebuilt ? { operation: rebuilt.operation, resume: rebuilt.resume } : null,
      queued,
      storage,
      workspace: queued ? readWorkspaceLifecycle(core.sqlite, workspaceId) : null,
    };
  },
  'nanohost.core-workspace-slot': (
    { core, sqlite, workspaceDb: workspace }: WorkspaceEvidence,
    workspaceId: string,
    original: ReturnType<typeof requireSchedulerExecutionAttempt>
  ) => {
    const attempt = requireSchedulerExecutionAttempt(core, original.attemptId);
    if (attempt.workspaceId !== workspaceId || !isDeepStrictEqual(attempt, original)) return true;
    const cleanup = readNanoHostCleanupOnly(sqlite, attempt);
    if (!cleanup || cleanup.session.state !== 'materializing') return true;
    const { session } = cleanup;
    const target = getNanoHostRuntimeTarget({ sqlite }, session.runtimeTargetId);
    const pkg = findNamedAgentEnvironmentPackageSnapshot(
      workspace,
      attempt.workspaceId,
      session.launchId,
      session.packageSnapshotId
    )?.snapshot;
    return (
      !target ||
      !pkg ||
      readCreateOccurrence(workspace, attempt) !== null ||
      readNanoHostInitialImageDecision(
        workspace,
        pkg,
        attempt,
        session,
        target,
        attempt.updatedAt
      ) !== 'unknown-hold'
    );
  },
  'nanohost.core-workspace-cleanup-create': (
    { core, sqlite, workspaceDb }: WorkspaceEvidence,
    workspaceId: string,
    original: ReturnType<typeof requireSchedulerExecutionAttempt>
  ) => {
    const attempt = requireSchedulerExecutionAttempt(core, original.attemptId);
    if (
      attempt.workspaceId !== workspaceId ||
      attempt.deadline !== null ||
      !isDeepStrictEqual(original, attempt)
    )
      return null;
    const cleanup = readNanoHostCleanupOnly(sqlite, attempt);
    if (!cleanup || cleanup.session.workspaceId !== workspaceId) return null;
    const target = getNanoHostRuntimeTarget({ sqlite }, cleanup.session.runtimeTargetId);
    if (!target) return null;
    return {
      initial: { ...cleanup, target },
      subject: readJournalCreateSubject(workspaceDb, attempt, cleanup.session, target, null),
    };
  },
  'nanohost.core-workspace-unused-preparation': (
    { core, sqlite, workspaceDb }: WorkspaceEvidence,
    workspaceId: string,
    original: ReturnType<typeof requireSchedulerExecutionAttempt>
  ) => {
    const attempt = requireSchedulerExecutionAttempt(core, original.attemptId);
    if (
      attempt.workspaceId !== workspaceId ||
      !attempt.launchId ||
      !attempt.inputRef ||
      !isDeepStrictEqual(attempt, original)
    )
      return null;
    const pkg = findNamedAgentEnvironmentPackageSnapshot(
      workspaceDb,
      workspaceId,
      attempt.launchId,
      attempt.inputRef
    )?.snapshot;
    return pkg
      ? (readRestartUnusedNanoHostPreparation(core, sqlite, workspaceDb, pkg, attempt) ?? null)
      : null;
  },
  'nanohost.core-workspace-create-pending': (
    { core, workspaceDb }: WorkspaceEvidence,
    workspaceId: string,
    original: ReturnType<typeof requireSchedulerExecutionAttempt>
  ) => {
    const attempt = requireSchedulerExecutionAttempt(core, original.attemptId);
    if (attempt.workspaceId !== workspaceId || !isDeepStrictEqual(original, attempt))
      throw new Error('Create preparation admission changed.');
    return (
      !!attempt.operationId &&
      readCreateOccurrence(workspaceDb, attempt)?.requestId === attempt.operationId
    );
  },
  'nanohost.core-workspace-preparation-occurrence': (
    { core, sqlite, workspaceDb }: WorkspaceEvidence,
    workspaceId: string,
    original: ReturnType<typeof requireSchedulerExecutionAttempt>,
    observedAt: string
  ) => {
    const attempt = requireSchedulerExecutionAttempt(core, original.attemptId);
    if (attempt.workspaceId !== workspaceId || !isDeepStrictEqual(attempt, original)) return null;
    const cleanup = readNanoHostCleanupOnly(sqlite, attempt);
    if (!cleanup || cleanup.session.workspaceId !== workspaceId) return null;
    const { session } = cleanup;
    const target = getNanoHostRuntimeTarget({ sqlite }, session.runtimeTargetId);
    const pkg = findNamedAgentEnvironmentPackageSnapshot(
      workspaceDb,
      workspaceId,
      session.launchId,
      session.packageSnapshotId
    )?.snapshot;
    if (!pkg || !target) return null;
    const occurrence = readNanoHostPreparationOccurrence(
      workspaceDb,
      sqlite,
      pkg,
      attempt,
      session,
      target,
      cleanup
    );
    if (!occurrence) return null;
    const decision =
      occurrence === 'image'
        ? readNanoHostInitialImageDecision(workspaceDb, pkg, attempt, session, target, observedAt)
        : undefined;
    return { initial: { ...cleanup, target }, occurrence, decision };
  },
  'nanohost.core-workspace-image-release': (
    { core, sqlite, workspaceDb }: WorkspaceEvidence,
    workspaceId: string,
    original: ReturnType<typeof requireSchedulerExecutionAttempt>
  ) => {
    const attempt = requireSchedulerExecutionAttempt(core, original.attemptId);
    return (
      attempt.workspaceId === workspaceId &&
      isDeepStrictEqual(attempt, original) &&
      hasClosedNanoHostImageRefusalRelease(core, attempt, {
        native: sqlite,
        workspace: workspaceDb,
      })
    );
  },
  'nanohost.core-workspace-never-submitted': (
    { core: coreDb, sqlite, workspaceDb }: WorkspaceEvidence,
    workspaceId: string,
    original: ReturnType<typeof requireSchedulerExecutionAttempt>,
    packageHash: string
  ) => {
    if (original.workspaceId !== workspaceId) return false;
    const attempts = listSchedulerExecutionAttemptsForTurn(coreDb, original);
    const attempt = attempts.find((row) => row.attemptId === original.attemptId);
    if (!attempt?.inputRef || !isDeepStrictEqual(attempt, original)) return false;
    const pkg = requireAgentEnvironmentPackageSnapshot(
      workspaceDb,
      workspaceId,
      attempt.inputRef
    ).snapshot;
    if (commandInputHash(pkg) !== packageHash) return false;
    const launchId = attempt.launchId;
    const owner = { sqlite };
    if (
      attempts.some(
        (sibling, index) =>
          sibling.attemptId !== attempt.attemptId &&
          (!isSchedulerExecutionBusyRefusal(sibling) ||
            index >= attempts.indexOf(attempt) ||
            sibling.createdAt > attempt.createdAt ||
            !hasNanoHostAttemptPreEffectProof(coreDb, sibling.attemptId, owner))
      )
    )
      return false;
    if (
      sqlite
        .prepare(`SELECT 1 FROM worker_backend_sessions
          WHERE (turn_id = ? OR launch_id = ?) AND attempt_id <> ? LIMIT 1`)
        .get(attempt.turnId, launchId, attempt.attemptId)
    )
      return false;
    if (
      sqlite
        .prepare(`SELECT 1 FROM worker_control_records WHERE turn_id = @turn
        UNION ALL SELECT 1 FROM worker_control_rejected_evidence WHERE turn_id = @turn
        UNION ALL SELECT 1 FROM worker_control_sequence_fingerprints WHERE turn_id = @turn LIMIT 1`)
        .get({ turn: attempt.turnId })
    )
      return false;
    return attempt.terminalCause === 'restart-before-effects'
      ? hasNanoHostAttemptPreEffectProof(coreDb, attempt.attemptId, owner) ||
          readRestartUnusedNanoHostPreparation(coreDb, sqlite, workspaceDb, pkg, attempt)?.session
            .state === 'cleaned'
      : hasNanoHostUnusedFailedStartAnchorProof(coreDb, workspaceDb, pkg, attempt.attemptId, owner);
  },
} as const;
type OwnerQueries = typeof ownerQueries &
  typeof captureQueries &
  typeof pairedQueries &
  typeof workspaceQueries &
  typeof userQueries;
export type OwnerReadQueries = {
  readonly [Name in keyof OwnerQueries]: {
    readonly params: Parameters<OwnerQueries[Name]> extends [unknown, ...infer Args]
      ? Readonly<Args>
      : never;
    readonly result: ReturnType<OwnerQueries[Name]>;
  };
};

function workerTurnAdmissionRoot(
  db: WorkspaceDb,
  { turnId, predecessor }: CoreWriteReadQueryMap['workspace.worker-turn-root']['params']
): CoreWriteReadQueryMap['workspace.worker-turn-root']['result'] {
  if (!predecessor) {
    if (listWorkspaceExecutionIdsByWorkId(db, turnId).length !== 0)
      throw new Error('Worker journal requires its original unexecuted admission.');
    return null;
  }
  const root = workerTurnRoot(db, turnId);
  const steps = db.sqlite
    .prepare(
      `SELECT step_id AS stepId FROM control_execution_steps
       WHERE execution_id=? AND json_extract(control_json,'$.kind')='terminal-publication' LIMIT 2`
    )
    .all(root.ref.executionId) as { stepId: string }[];
  const terminal =
    steps.length === 1
      ? readExecutionJournalInvocation(db, { execution: root.ref, stepId: steps[0]!.stepId })
      : null;
  if (
    root.phase !== 'open' ||
    terminal?.state !== 'cancelled' ||
    terminal.control.attemptId !== predecessor.attemptId ||
    !isDeepStrictEqual(terminal.control.outputRefs, [predecessor.fenceRef])
  )
    throw new Error('Successor requires the exact predecessor Workspace fence.');
  return root;
}

function workerTurnRoot(db: WorkspaceDb, turnId: string) {
  const executions = listWorkspaceExecutionIdsByWorkId(db, turnId);
  if (executions.length !== 1)
    throw new Error('Worker Turn requires exactly one admitted execution.');
  const ref = {
    owner: { kind: 'workspace' as const, workspaceId: db.workspaceId },
    executionId: executions[0]!.id,
  };
  const root = readExecutionJournalRoot(db, ref);
  if (
    root.definitionVersion !== WORKSPACE_WORKER_TURN_EXECUTION_DEFINITION ||
    root.workId !== turnId
  )
    throw new Error('Worker Turn journal definition or owner conflicts.');
  return root;
}

function workerTurnJournal(
  db: WorkspaceDb,
  { turnId, selection }: CoreWriteReadQueryMap['workspace.worker-turn-journal']['params']
): CoreWriteReadQueryMap['workspace.worker-turn-journal']['result'] {
  const root = workerTurnRoot(db, turnId);
  const ref = root.ref;
  if (selection.kind === 'root') return { kind: 'root', root };
  if (selection.kind === 'ended') {
    if (selection.executionId !== ref.executionId)
      throw new Error('Worker Turn execution changed.');
    return { kind: 'ended', steps: endedJournalSteps(db, root) };
  }
  const expected = selection.ref.execution;
  if (
    expected.executionId !== ref.executionId ||
    expected.owner.kind !== 'workspace' ||
    expected.owner.workspaceId !== db.workspaceId
  )
    throw new Error('Worker Turn invocation owner changed.');
  const step = { execution: ref, stepId: selection.ref.stepId };
  return selection.kind === 'linked'
    ? { kind: 'linked', links: readExecutionJournalLinkedInspections(db, step) }
    : { kind: 'invocation', invocation: readExecutionJournalInvocation(db, step) };
}

function endedJournalSteps(db: WorkspaceDb, root: ReturnType<typeof readExecutionJournalRoot>) {
  const rows = db.sqlite
    .prepare(
      "SELECT step_id FROM control_execution_steps WHERE execution_id = ? AND state <> 'intent' ORDER BY ordinal"
    )
    .all(root.ref.executionId) as { step_id: string }[];
  return rows.map(({ step_id }) =>
    readExecutionJournalEndedStep(db, { execution: root.ref, stepId: step_id }, root)
  );
}

/** Project the six original occurrences from a single verified Workspace WAL snapshot. */
function releaseSteps(
  db: WorkspaceDb,
  attempt: CoreWriteReadQueryMap['workspace.release-steps']['params']
): CoreWriteReadQueryMap['workspace.release-steps']['result'] {
  const executions = listWorkspaceExecutionIdsByWorkId(db, attempt.turnId);
  if (executions.length !== 1)
    throw new ControlStoreWorkerError('owner-recovery-required', 'not-committed');
  const ref = {
    owner: { kind: 'workspace' as const, workspaceId: attempt.workspaceId },
    executionId: executions[0]!.id,
  };
  const root = readExecutionJournalRoot(db, ref);
  const completed = endedJournalSteps(db, root)
    .filter((step) => step.state === 'completed' && step.control.attemptId === attempt.attemptId)
    .map((step) => ({ step, carriage: readExecutionJournalInvocation(db, step.ref).carriage }));
  const proof = (kind: ExecutionStepKind, operation: string) => {
    const matches = completed.filter(
      ({ step, carriage }) =>
        carriage.operation === operation &&
        (step.control.kind === kind ||
          (kind === 'collect' &&
            step.control.kind === 'inspect-cleanup' &&
            readWorkerCollectionLoss(step.control.outputRefs)?.operation === operation))
    );
    if (matches.length !== 1)
      throw new ControlStoreWorkerError('owner-recovery-required', 'not-committed');
    return nanoHostTerminalReleaseWorkspaceStep(matches[0]!.step, matches[0]!.carriage);
  };
  return {
    workspaceExecutionId: ref.executionId,
    workspaceSteps: {
      terminal: proof('terminal-publication', 'worker.terminal-publication'),
      output: proof('collect', 'worker.collect.publication'),
      evidence: proof('collect', 'worker.collect.transcript'),
      collection: proof('collect', 'worker.collect.capture'),
      consume: proof('consume-receipt', 'turn.start'),
      release: proof('release', 'worker.release'),
    },
  };
}

function containmentDelete(
  workspace: WorkspaceDb,
  { member, placement }: CoreWriteReadQueryMap['workspace.containment-delete']['params']
): CoreWriteReadQueryMap['workspace.containment-delete']['result'] {
  const { attemptId, turnId, workspaceId, sandboxBindingRef } = member;
  const sandboxId = nanoHostIncarnationIdFromBackendSessionId(member.backendSessionId);
  // B carries the Delete in its own journal, keyed by the incarnation's creator.
  if (nanoHostIncarnationIdFromBackendSessionId(placement.backendSessionId) !== sandboxId)
    throw new Error('Containment Delete does not name the original Sandbox incarnation.');
  const requestId = deriveNanoHostSandboxDeleteRequestId(placement, placement.attemptId, sandboxId);
  const rows = workspace.sqlite
    .prepare(`SELECT e.id AS executionId, s.step_id AS stepId
            FROM control_executions e JOIN control_execution_steps s ON e.id=s.execution_id
            WHERE e.work_id=? AND e.definition_version=?
              AND json_extract(s.control_json,'$.attemptId')=?
              AND json_extract(s.control_json,'$.kind')='inspect-cleanup'
              AND json_extract(s.invocation_json,'$.carriage.operation')='sandbox.delete'
              AND json_extract(s.invocation_json,'$.carriage.requestId')=? LIMIT 2`)
    .all(turnId, WORKSPACE_WORKER_TURN_EXECUTION_DEFINITION, attemptId, requestId) as {
    executionId: string;
    stepId: string;
  }[];
  if (!rows.length) return 'missing';
  if (rows.length !== 1) return 'unproved';
  const { executionId, stepId } = rows[0]!;
  const deletion = readExecutionJournalInvocation(workspace, {
    execution: { owner: { kind: 'workspace', workspaceId }, executionId },
    stepId,
  });
  const result = nanoHostExactDeleteDigest(placement);
  if (
    deletion.state !== 'completed' ||
    deletion.control.kind !== 'inspect-cleanup' ||
    deletion.control.operationId !== requestId ||
    deletion.carriage.bindingRef !== sandboxBindingRef ||
    deletion.control.target?.targetId !== placement.runtimeTargetId ||
    !isDeepStrictEqual(deletion.control.outputRefs, [result])
  )
    return 'unproved';
  const consumed = readExecutionJournalLinkedInspections(workspace, deletion.ref).filter(
    ({ inspection }) =>
      inspection.state === 'completed' &&
      inspection.control.kind === 'consume-receipt' &&
      inspection.control.attemptId === attemptId &&
      inspection.control.operationId === requestId &&
      inspection.control.fingerprint ===
        commandInputHash({ child: deletion.control.fingerprint, result }) &&
      isDeepStrictEqual(inspection.control.inputRefs, [result]) &&
      isDeepStrictEqual(inspection.control.outputRefs, [result])
  );
  return consumed.length === 1 ? 'consumed' : 'unproved';
}

function executeSnapshot(
  opening: VerifiedReadOpening,
  request: BoundedSnapshotReadRequest,
  readerGeneration: ReaderGeneration,
  [corePeer, workspacePeer]: readonly (VerifiedReadOpening | undefined)[],
  cut?: RetainedReadCut
) {
  const selection = cut?.workspace;
  if (selection) {
    const root = opening.dataRoot;
    const core = request.queryName.startsWith('core.') ? opening : corePeer;
    const workspace = core === opening ? corePeer : workspacePeer;
    const mismatch = () => ({
      state: 'unavailable' as const,
      kind: 'opening-mismatch' as const,
      reason: 'Retained Workspace selection changed.',
    });
    if (
      !root ||
      !core ||
      opening.openingGeneration !== request.expectedOpeningGeneration ||
      core.path !== coreDbPath(root) ||
      core.dataRoot !== root ||
      !workspace ||
      workspace.dataRoot !== root ||
      workspace.path !==
        workspaceGenerationPath(
          join(root, 'workspaces', selection.workspaceId),
          selection.workspaceId,
          selection.generation
        )
    )
      return mismatch();
    return runInVerifiedShortSnapshot(
      core,
      core.openingGeneration,
      request.deadline,
      (coreSqlite) => {
        const coreDb = bindCoreSqlite(coreSqlite, root);
        const lifecycle = readWorkspaceLifecycle(coreSqlite, selection.workspaceId);
        if (
          (lifecycle ? lifecycle.generation : 1) !== selection.generation ||
          (lifecycle?.revision ?? 0) !== selection.revision ||
          cleanupWorkspaceStatus(coreDb, selection.workspaceId) !== selection.status
        )
          return mismatch();
        return runInVerifiedShortSnapshot(
          workspace,
          workspace.openingGeneration,
          request.deadline,
          (sqlite) => {
            const workspaceId = selection.workspaceId;
            openControlStoreProductReadHandle(
              workspace.path,
              { kind: 'workspace', workspaceId },
              sqlite
            );
            const workspaceDb = bindWorkspaceSqlite(sqlite, root, workspaceId);
            if (cut.anchors)
              return executeBoundedSnapshotRead(
                opening,
                request,
                readerGeneration,
                cut.anchors,
                workspaceDb
              );
            if (Object.hasOwn(captureQueries, request.queryName)) {
              const params = request.params;
              if (!Array.isArray(params) || params[0] !== workspaceId || core !== opening)
                return mismatch();
              const query = captureQueries[request.queryName as keyof typeof captureQueries];
              return {
                state: 'value' as const,
                openingGeneration: opening.openingGeneration,
                readerGeneration,
                value: Reflect.apply(query, undefined, [workspaceDb, ...params]),
              };
            }
            const params = request.params;
            if (
              !Array.isArray(params) ||
              params[0] !== workspaceId ||
              params[1] !== selection.status ||
              opening.path !== serverStoragePath(root, 'nanohost') ||
              !Object.hasOwn(retainedWorkspaceQueries, request.queryName)
            )
              return mismatch();
            const query =
              retainedWorkspaceQueries[request.queryName as keyof typeof retainedWorkspaceQueries];
            return runInVerifiedShortSnapshot(
              opening,
              request.expectedOpeningGeneration,
              request.deadline,
              (native) => ({
                state: 'value' as const,
                openingGeneration: opening.openingGeneration,
                readerGeneration,
                value: Reflect.apply(query, undefined, [
                  { core: coreDb, sqlite: native, workspaceDb },
                  ...params,
                ]),
              })
            );
          }
        );
      }
    );
  }
  if (Object.hasOwn(retainedWorkspaceQueries, request.queryName))
    return {
      state: 'unavailable' as const,
      kind: 'opening-mismatch' as const,
      reason: 'Retained Workspace peer is missing.',
    };
  if (Object.hasOwn(userQueries, request.queryName)) {
    const name = request.queryName as keyof typeof userQueries;
    const scope = request.userScope;
    if (
      !scope ||
      !Array.isArray(request.params) ||
      opening.path !== userDbPath(scope.dataRoot, scope.userId) ||
      opening.databaseKey !== `user:${opening.path}`
    )
      return { state: 'failed-verification' as const, reason: 'Invalid User snapshot binding.' };
    const args = request.params;
    return runInVerifiedShortSnapshot(
      opening,
      request.expectedOpeningGeneration,
      request.deadline,
      (sqlite) => {
        const db = {
          scope: 'user' as const,
          dataRoot: scope.dataRoot,
          userId: scope.userId,
          sqlite,
        };
        if (name !== 'user.readiness' && hasPendingUserMigrations(sqlite))
          return {
            state: 'failed-verification' as const,
            reason: 'User storage requires migration.',
          };
        return {
          state: 'value' as const,
          openingGeneration: opening.openingGeneration,
          readerGeneration,
          value: Reflect.apply(userQueries[name], undefined, [db, ...args]),
        };
      }
    );
  }
  const withWorkspace = Object.hasOwn(workspaceQueries, request.queryName);
  if (withWorkspace || Object.hasOwn(pairedQueries, request.queryName)) {
    const root = opening.dataRoot;
    if (
      !corePeer ||
      !root ||
      corePeer.dataRoot !== root ||
      corePeer.path !== coreDbPath(root) ||
      opening.path !== serverStoragePath(root, 'nanohost') ||
      !Array.isArray(request.params)
    )
      return { state: 'failed-verification' as const, reason: 'Invalid Native/Core pair.' };
    const params = request.params;
    const query = withWorkspace
      ? workspaceQueries[request.queryName as keyof typeof workspaceQueries]
      : pairedQueries[request.queryName as keyof typeof pairedQueries];
    return runInVerifiedShortSnapshot(
      corePeer,
      corePeer.openingGeneration,
      request.deadline,
      (coreSqlite) =>
        runInVerifiedShortSnapshot(
          opening,
          request.expectedOpeningGeneration,
          request.deadline,
          (sqlite) => {
            const execute = (workspaceDb?: WorkspaceDb) => ({
              state: 'value' as const,
              openingGeneration: opening.openingGeneration,
              readerGeneration,
              value: Reflect.apply(query, undefined, [
                { core: bindCoreSqlite(coreSqlite, root), sqlite, workspaceDb },
                ...params,
              ]),
            });
            if (!withWorkspace) return execute();
            const workspaceId = params[0];
            if (
              !workspacePeer ||
              typeof workspaceId !== 'string' ||
              workspacePeer.dataRoot !== root ||
              workspacePeer.path !== workspaceDbPath(root, workspaceId)
            )
              return { state: 'failed-verification' as const, reason: 'Invalid Workspace peer.' };
            return runInVerifiedShortSnapshot(
              workspacePeer,
              workspacePeer.openingGeneration,
              request.deadline,
              (workspace) => {
                const db = bindWorkspaceSqlite(workspace, root, workspaceId);
                if (!Object.hasOwn(membershipQueries, request.queryName)) return execute(db);
                if (membershipPeer) throw new Error('Nested Workspace authority observation.');
                membershipPeer = db;
                try {
                  return execute(db);
                } finally {
                  membershipPeer = undefined;
                }
              }
            );
          }
        )
    );
  }
  if (
    request.queryName === 'workspace.harness-invocation' ||
    request.queryName === 'core.idle-invocation'
  ) {
    const root = opening.dataRoot;
    const ref = request.params as CoreWriteReadQueryMap['workspace.harness-invocation']['params'];
    const owner = ref.execution.owner;
    if (
      !root ||
      (request.queryName === 'core.idle-invocation'
        ? owner.kind !== 'server' ||
          opening.path !== coreDbPath(root) ||
          !ref.execution.executionId.startsWith('idle-cleanup:')
        : owner.kind !== 'workspace' || opening.path !== workspaceDbPath(root, owner.workspaceId))
    )
      return { state: 'failed-verification' as const, reason: 'Invalid invocation owner.' };
    return runInVerifiedShortSnapshot(
      opening,
      request.expectedOpeningGeneration,
      request.deadline,
      (sqlite) => ({
        state: 'value',
        openingGeneration: opening.openingGeneration,
        readerGeneration,
        value: readExecutionJournalInvocation(
          owner.kind === 'workspace'
            ? bindWorkspaceSqlite(sqlite, root, owner.workspaceId)
            : bindCoreSqlite(sqlite, root),
          ref
        ),
      })
    );
  }
  if (
    request.queryName === 'core.scheduler-attempt' ||
    request.queryName === 'core.worker-attempt-status' ||
    request.queryName === 'core.worker-refused-submission' ||
    request.queryName === 'core.worker-failure-close'
  ) {
    const { attemptId, path } =
      request.params as CoreWriteReadQueryMap['core.scheduler-attempt']['params'];
    const root = opening.dataRoot;
    if (!root || opening.path !== path || opening.path !== coreDbPath(root))
      return { state: 'failed-verification' as const, reason: 'Invalid Core attempt binding.' };
    return runInVerifiedShortSnapshot<CoreWriteReadQueryMap[typeof request.queryName]['result']>(
      opening,
      request.expectedOpeningGeneration,
      request.deadline,
      (sqlite) => {
        const core = bindCoreSqlite(sqlite, root);
        const reply = {
          state: 'value' as const,
          openingGeneration: opening.openingGeneration,
          readerGeneration,
        };
        if (request.queryName === 'core.worker-failure-close')
          return { ...reply, value: readCoreWorkerFailureClose(core, attemptId) };
        const attempt = requireSchedulerExecutionAttempt(core, attemptId);
        if (request.queryName === 'core.worker-attempt-status')
          return {
            ...reply,
            value: { attempt, finalIntake: hasCoreWorkerFinalIntake(core, attemptId) },
          };
        if (
          request.queryName === 'core.worker-refused-submission' &&
          attempt.operationId !== null &&
          readRetainedNanoHostSubmission(core, attemptId)
        )
          return { ...reply, value: null };
        return { ...reply, value: attempt };
      }
    );
  }
  if (request.queryName === 'core.cleanup-view') {
    const root = opening.dataRoot;
    if (!root || opening.path !== coreDbPath(root))
      return { state: 'failed-verification' as const, reason: 'Invalid cleanup binding.' };
    return runInVerifiedShortSnapshot(
      opening,
      request.expectedOpeningGeneration,
      request.deadline,
      (sqlite) => ({
        state: 'value',
        openingGeneration: opening.openingGeneration,
        readerGeneration,
        value: projectRuntimeCleanupView(
          bindCoreSqlite(sqlite, root),
          request.params as CleanupProjectionInput
        ),
      })
    );
  }
  if (request.queryName === 'workspace.containment-delete') {
    const params =
      request.params as CoreWriteReadQueryMap['workspace.containment-delete']['params'];
    const root = opening.dataRoot;
    const { workspaceId } = params.member;
    if (!root || opening.path !== workspaceDbPath(root, workspaceId))
      return { state: 'failed-verification' as const, reason: 'Invalid containment binding.' };
    return runInVerifiedShortSnapshot(
      opening,
      request.expectedOpeningGeneration,
      request.deadline,
      (sqlite) => ({
        state: 'value',
        openingGeneration: opening.openingGeneration,
        readerGeneration,
        value: containmentDelete(bindWorkspaceSqlite(sqlite, root, workspaceId), params),
      })
    );
  }
  if (request.queryName === 'workspace.control-package') {
    const params = request.params as CoreWriteReadQueryMap['workspace.control-package']['params'];
    return runInVerifiedShortSnapshot(
      opening,
      request.expectedOpeningGeneration,
      request.deadline,
      (sqlite) => {
        if (
          !opening.dataRoot ||
          opening.path !== workspaceDbPath(opening.dataRoot, params.workspaceId) ||
          !readProduct(
            sqlite,
            { kind: 'workspace', workspaceId: params.workspaceId },
            'workspace',
            params.workspaceId
          )
        )
          return {
            state: 'failed-verification' as const,
            reason: 'Invalid Worker package Workspace.',
          };
        const db = bindWorkspaceSqlite(sqlite, opening.dataRoot, params.workspaceId);
        let value: CoreWriteReadQueryMap['workspace.control-package']['result'];
        try {
          const { snapshot, contentDigest } = requireAgentEnvironmentPackageSnapshot(
            db,
            params.workspaceId,
            params.snapshotId
          );
          value = { snapshot, contentDigest };
        } catch (error) {
          if (!(error instanceof AgentEnvironmentSnapshotReadError)) throw error;
          value = null;
        }
        return {
          state: 'value' as const,
          openingGeneration: opening.openingGeneration,
          readerGeneration,
          value,
        };
      }
    );
  }
  if (request.queryName === 'workspace.terminal-publication') {
    const params =
      request.params as CoreWriteReadQueryMap['workspace.terminal-publication']['params'];
    const root = opening.dataRoot;
    if (!root || opening.path !== workspaceDbPath(root, params.workspaceId))
      return {
        state: 'failed-verification' as const,
        reason: 'Invalid terminal Workspace binding.',
      };
    return runInVerifiedShortSnapshot(
      opening,
      request.expectedOpeningGeneration,
      request.deadline,
      (sqlite) => {
        const db = bindWorkspaceSqlite(sqlite, root, params.workspaceId);
        const value =
          params.kind === 'fence'
            ? { kind: params.kind, ...readWorkerTerminalFence(db, params) }
            : {
                kind: params.kind,
                publication:
                  readWorkerTerminalFacts(
                    db,
                    params.turnId,
                    params.outcome,
                    params.attemptId ?? undefined
                  )?.publication ?? null,
              };
        return {
          state: 'value',
          openingGeneration: opening.openingGeneration,
          readerGeneration,
          value,
        };
      }
    );
  }
  if (request.queryName === 'workspace.worker-turn-coverage') {
    const { workspaceId, threadId, turnId } =
      request.params as CoreWriteReadQueryMap['workspace.worker-turn-coverage']['params'];
    if (!opening.dataRoot || opening.path !== workspaceDbPath(opening.dataRoot, workspaceId))
      return { state: 'failed-verification' as const, reason: 'Invalid Worker capture Workspace.' };
    return runInVerifiedShortSnapshot(
      opening,
      request.expectedOpeningGeneration,
      request.deadline,
      (sqlite) => ({
        state: 'value',
        openingGeneration: opening.openingGeneration,
        readerGeneration,
        value: readControlWorkObservationTurnBinding(
          sqlite,
          { kind: 'workspace', workspaceId },
          { threadId, turnId }
        ).coverage,
      })
    );
  }
  if (
    request.queryName === 'workspace.worker-turn-journal' ||
    request.queryName === 'workspace.worker-turn-root'
  ) {
    const params = request.params as CoreWriteReadQueryMap[
      | 'workspace.worker-turn-journal'
      | 'workspace.worker-turn-root']['params'];
    const root = opening.dataRoot;
    if (
      !root ||
      opening.path !== params.path ||
      opening.path !== workspaceDbPath(root, params.workspaceId)
    )
      return {
        state: 'failed-verification' as const,
        reason: 'Invalid Worker Turn Workspace binding.',
      };
    return runInVerifiedShortSnapshot(
      opening,
      request.expectedOpeningGeneration,
      request.deadline,
      (sqlite) => ({
        state: 'value',
        openingGeneration: opening.openingGeneration,
        readerGeneration,
        value:
          request.queryName === 'workspace.worker-turn-root'
            ? workerTurnAdmissionRoot(
                bindWorkspaceSqlite(sqlite, root, params.workspaceId),
                params as CoreWriteReadQueryMap['workspace.worker-turn-root']['params']
              )
            : workerTurnJournal(
                bindWorkspaceSqlite(sqlite, root, params.workspaceId),
                params as CoreWriteReadQueryMap['workspace.worker-turn-journal']['params']
              ),
      })
    );
  }
  if (request.queryName === 'workspace.release-steps') {
    const params = request.params as CoreWriteReadQueryMap['workspace.release-steps']['params'];
    return runInVerifiedShortSnapshot(
      opening,
      request.expectedOpeningGeneration,
      request.deadline,
      (sqlite) => {
        if (
          !opening.dataRoot ||
          opening.identity !== params.workspaceIdentity ||
          opening.path !== workspaceDbPath(opening.dataRoot, params.workspaceId)
        )
          return { state: 'failed-verification', reason: 'Invalid workspace release binding.' };
        const db = bindWorkspaceSqlite(sqlite, opening.dataRoot, params.workspaceId);
        return {
          state: 'value',
          openingGeneration: opening.openingGeneration,
          readerGeneration,
          value: releaseSteps(db, params),
        };
      }
    );
  }
  if (!Object.hasOwn(ownerQueries, request.queryName))
    return executeBoundedSnapshotRead(opening, request, readerGeneration);
  const name = request.queryName as keyof typeof ownerQueries;
  const owner = name.startsWith('communication.')
    ? 'communication'
    : name.startsWith('nanohost.')
      ? 'nanohost'
      : 'server-work';
  return runInVerifiedShortSnapshot<OwnerReadQueries[keyof OwnerQueries]['result']>(
    opening,
    request.expectedOpeningGeneration,
    request.deadline,
    (sqlite) => {
      if (
        !opening.dataRoot ||
        opening.path !== serverStoragePath(opening.dataRoot, owner) ||
        !Array.isArray(request.params)
      )
        return { state: 'failed-verification', reason: 'Invalid owner snapshot binding.' };
      const read = ownerQueries[name];
      return {
        state: 'value',
        openingGeneration: opening.openingGeneration,
        readerGeneration,
        value: Reflect.apply(read, undefined, [sqlite, ...request.params]),
      };
    }
  );
}

/** Maximum concurrent in-flight bounded reads tracked by one read worker before returning `reader-pool-exhausted`. */
export const CORE_WRITE_READ_WORKER_MAX_INFLIGHT = 64;

/** Private request messages accepted by the dedicated off-Main bounded snapshot read worker (W6). */
export type CoreWriteReadWorkerRequest =
  | {
      readonly kind: 'read-register-opening';
      readonly id: number;
      readonly opening: VerifiedReadOpening;
    }
  | {
      readonly kind: 'read-unregister-opening';
      readonly id: number;
      readonly databaseKey: string;
      readonly openingGeneration: OpeningGeneration;
    }
  | {
      readonly kind: 'read-snapshot';
      readonly id: number;
      readonly request: BoundedSnapshotReadRequest;
      readonly peers: readonly VerifiedReadOpening[];
      readonly cut?: RetainedReadCut | undefined;
    }
  | {
      readonly kind: 'read-capture-gate';
      readonly id: number;
      readonly request: CaptureGateReadRequest;
      readonly peers: readonly VerifiedReadOpening[];
      readonly cut?: RetainedReadCut | undefined;
    }
  | {
      readonly kind: 'read-product-readback';
      readonly id: number;
      readonly databaseKey: string;
      readonly originalKey: CoreWriteOriginalKey;
      readonly inputDigest: string;
      readonly frozenCommand?: unknown;
      readonly expectedProductDigest?: string | undefined;
      readonly writerRealEndObserved?: boolean | undefined;
      readonly attemptStartedAtMs?: number | undefined;
    }
  | {
      readonly kind: 'read-shutdown';
      readonly id: number;
    };

/** Private reply messages emitted by the dedicated off-Main bounded snapshot read worker (W6). */
export type CoreWriteReadWorkerReply =
  | {
      readonly kind: 'read-register-opening-ok';
      readonly id: number;
      readonly databaseKey: string;
      readonly openingGeneration: OpeningGeneration;
    }
  | {
      readonly kind: 'read-unregister-opening-ok';
      readonly id: number;
      readonly databaseKey: string;
      readonly drainedReaderGeneration: ReaderGeneration;
    }
  | {
      readonly kind: 'read-snapshot-reply';
      readonly id: number;
      readonly result: AsyncReadResult<CoreWriteReadQueryMap[CoreWriteReadQueryName]['result']>;
    }
  | {
      readonly kind: 'read-capture-gate-reply';
      readonly id: number;
      readonly result: AsyncReadResult<CoreWriteReadQueryMap['nanohost.capture-gate']['result']>;
    }
  | {
      readonly kind: 'read-product-readback-reply';
      readonly id: number;
      readonly evidence: CoreWriteReadbackEvidence;
    }
  | {
      readonly kind: 'read-shutdown-ok';
      readonly id: number;
    };

/**
 * Stateful in-worker dispatcher for bounded WAL snapshot reads.
 * Exported for unit testing and embedded inside the dedicated read worker entrypoint below.
 */
export function createCoreWriteReadWorkerState(
  maxInFlight: number = CORE_WRITE_READ_WORKER_MAX_INFLIGHT
) {
  const openings = new Map<string, VerifiedReadOpening>();
  let nextReaderGeneration = 0;
  let activeReads = 0;

  const allocateReaderGeneration = (): ReaderGeneration => {
    nextReaderGeneration += 1;
    return nextReaderGeneration as ReaderGeneration;
  };

  function handleMessage(message: CoreWriteReadWorkerRequest): CoreWriteReadWorkerReply {
    switch (message.kind) {
      case 'read-register-opening': {
        openings.set(message.opening.databaseKey, { ...message.opening, closing: false });
        return {
          kind: 'read-register-opening-ok',
          id: message.id,
          databaseKey: message.opening.databaseKey,
          openingGeneration: message.opening.openingGeneration,
        };
      }
      case 'read-unregister-opening': {
        const current = openings.get(message.databaseKey);
        if (current && current.openingGeneration === message.openingGeneration) {
          openings.delete(message.databaseKey);
        }
        return {
          kind: 'read-unregister-opening-ok',
          id: message.id,
          databaseKey: message.databaseKey,
          drainedReaderGeneration: nextReaderGeneration as ReaderGeneration,
        };
      }
      case 'read-snapshot': {
        if (activeReads >= maxInFlight) {
          return {
            kind: 'read-snapshot-reply',
            id: message.id,
            result: {
              state: 'unavailable',
              kind: 'reader-pool-exhausted',
              reason: `Bounded read worker exceeded max in-flight limit (${maxInFlight}).`,
            },
          };
        }
        const opening = openings.get(message.request.databaseKey);
        if (!opening) {
          return {
            kind: 'read-snapshot-reply',
            id: message.id,
            result: {
              state: 'unavailable',
              kind: 'not-open',
              reason: `Database opening ${message.request.databaseKey} is not registered on read worker.`,
            },
          };
        }
        activeReads += 1;
        const rg = allocateReaderGeneration();
        try {
          const peers = message.peers.map((expected) => {
            const peer = openings.get(expected.databaseKey);
            return peer &&
              peer.openingGeneration === expected.openingGeneration &&
              peer.identity === expected.identity &&
              peer.path === expected.path
              ? peer
              : undefined;
          });
          const result = executeSnapshot(opening, message.request, rg, peers, message.cut);
          return {
            kind: 'read-snapshot-reply',
            id: message.id,
            result,
          };
        } finally {
          activeReads -= 1;
        }
      }
      case 'read-capture-gate': {
        const { input, ...header } = message.request;
        const reply = handleMessage({
          kind: 'read-snapshot',
          id: message.id,
          peers: message.peers,
          cut: message.cut,
          request: { ...header, queryName: 'nanohost.capture-gate', params: input },
        });
        if (reply.kind !== 'read-snapshot-reply') throw new Error('Invalid capture reply.');
        return {
          kind: 'read-capture-gate-reply',
          id: message.id,
          result: reply.result as AsyncReadResult<
            CoreWriteReadQueryMap['nanohost.capture-gate']['result']
          >,
        };
      }
      case 'read-product-readback': {
        const opening = openings.get(message.databaseKey);
        if (!opening) {
          return {
            kind: 'read-product-readback-reply',
            id: message.id,
            evidence: {
              kind: 'still-unknown',
              originalKey: message.originalKey,
              reason: 'reattach-failed',
            },
          };
        }
        const evidence = executeProductReadback(opening, {
          originalKey: message.originalKey,
          inputDigest: message.inputDigest,
          ...(message.frozenCommand !== undefined ? { frozenCommand: message.frozenCommand } : {}),
          ...(message.expectedProductDigest !== undefined
            ? { expectedProductDigest: message.expectedProductDigest }
            : {}),
          writerRealEndObserved: message.writerRealEndObserved ?? false,
          ...(message.attemptStartedAtMs !== undefined
            ? { attemptStartedAtMs: message.attemptStartedAtMs }
            : {}),
        });
        return {
          kind: 'read-product-readback-reply',
          id: message.id,
          evidence,
        };
      }

      case 'read-shutdown': {
        openings.clear();
        return {
          kind: 'read-shutdown-ok',
          id: message.id,
        };
      }
    }
  }

  return {
    handleMessage,
    openings,
  };
}

// Run as dedicated off-Main read worker only when launched as a worker thread entrypoint.
if (!isMainThread && parentPort !== null) {
  const port = parentPort;
  registerWorkspaceMembershipReader({
    readWorkspaceSnapshot(dataRoot, workspaceId, generation, selection) {
      const peer = membershipPeer;
      const keys = selection?.memberUserIds;
      if (
        !peer ||
        peer.dataRoot !== dataRoot ||
        peer.workspaceId !== workspaceId ||
        peer.sqlite.name !==
          workspaceGenerationPath(
            join(dataRoot, 'workspaces', workspaceId),
            workspaceId,
            generation
          ) ||
        !selection ||
        !keys?.length ||
        keys.length > 2 ||
        selection.listMembers ||
        selection.listInvitations ||
        selection.invitationId !== undefined ||
        selection.inviteeUserId !== undefined
      )
        return null;
      const members = drizzle(peer.sqlite)
        .select(workspaceMemberReadColumns)
        .from(workspaceMembers)
        .where(
          and(
            eq(workspaceMembers.workspaceId, workspaceId),
            inArray(workspaceMembers.userId, [...keys])
          )
        )
        .all();
      return { dataRoot, workspaceId, generation, members, invitations: [] };
    },
    closeHandle() {
      /* The enclosing verified snapshot owns the handle. */
    },
  });
  const state = createCoreWriteReadWorkerState();
  port.on('message', (value: CoreWriteReadWorkerRequest) => {
    const reply = state.handleMessage(value);
    port.postMessage(reply);
    if (value.kind === 'read-shutdown') {
      port.close();
    }
  });
}
