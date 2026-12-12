import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import type Database from 'better-sqlite3';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import type { z } from 'zod';
import type { BootNanoHostRecovery } from '../bootstrap/nanohost-recovery.js';
import type { UndeliveredRefusalSuccessorSchema } from '../storage/core-journal-codecs.js';
import type { NanoHostFinalCloseDecision } from '../storage/core-journal-native.js';
import type { CoreDb, WorkspaceDb } from '../storage/db.js';
import {
  type NanoHostRecoveryLease,
  type NanoHostRecoveryMutation,
  readNanoHostCleanupOnly,
  type readNanoHostPhysicalCleanupReceipt,
  type readNanoHostRecoveryLease,
} from '../storage/nanohost-recovery-native.js';
import type { AdmittedNanoHostTransportStorage } from '../storage/nanohost-transport-owner.js';
import type { StorageResult } from '../storage/storage-owner.js';
import {
  requireSchedulerExecutionAttempt,
  type SchedulerExecutionAttemptRecord,
} from './execution-attempts.js';
import type { NanoHostRuntimeTargetRecord } from './nanohost-runtime-target-records.js';
import {
  getWorkerBackendSession,
  type WorkerBackendSessionRecord,
} from './worker-backend-session-records.js';
import type { AcceptedWorkerFinalStatus } from './worker-control-records.js';
import type { WorkerGovernanceBackendSessionIdentity } from './worker-governance-backend.js';
import {
  listBackendWorkspaceHandles,
  listWorkspaceMaterializationRecords,
} from './workspace-sync-records.js';

/** A2 binds the selected read handle and the original Core decision plus Native FULL writer. */
export interface AdmittedNanoHostAttemptRecovery {
  readonly owner: Pick<AdmittedNanoHostTransportStorage['owner'], 'read'>;
  readonly claimCleanup?: BootNanoHostRecovery['claimCleanup'];
  readonly restoreClaimResult?: BootNanoHostRecovery['restoreClaimResult'];
  readonly restorePreparationResult?: BootNanoHostRecovery['restorePreparationResult'];
  readonly settleClaimAbsence?: BootNanoHostRecovery['settleClaimAbsence'];
  readonly settleIdleClaimResult?: BootNanoHostRecovery['settleIdleClaimResult'];
  recoverUndeliveredSuccessor?(
    attempt: Pick<SchedulerExecutionAttemptRecord, 'attemptId' | 'workspaceId'>,
    stage: z.output<typeof UndeliveredRefusalSuccessorSchema>['stage']
  ): Promise<void>;
  /** The Core writer compares the current original lease and the exact Native liveness observation. */
  close(input: {
    readonly lease: NanoHostRecoveryLease;
    readonly session: WorkerBackendSessionRecord;
    readonly proof: ReturnType<typeof readNanoHostRecoveryLease>['proof'];
    readonly cause: string;
    readonly observedAt: string;
    readonly outcomeRef?: string;
    /** K8b: hash of the final decision this close consumes. The Core close transaction recomputes it. */
    readonly finalHash?: string;
  }): Promise<StorageResult<'nanohost' | 'control-kernel', SchedulerExecutionAttemptRecord>>;
  /**
   * Verifies the original accepted Native final against its Core observation receipt (K8b).
   * An exact settled match goes to guarded closeout and returns `closed`. A `native-only` readback means that the
   * Native pair matches the original intake and that complete Core history proves the receipt absent.
   * Any other proof holds by throwing.
   */
  reconcileFinal(
    lease: NanoHostRecoveryLease,
    session: WorkerBackendSessionRecord,
    final: AcceptedWorkerFinalStatus
  ): Promise<'closed' | Extract<NanoHostFinalCloseDecision, { readonly state: 'native-only' }>>;
  commit(
    input: NanoHostRecoveryMutation,
    cleanup?: {
      /** Runs under the existing Core hold before posting the first Native cleanup transition. */
      readonly authorize: () => boolean;
      /** Joins the first cleanup only after the claim write releases its posting holds. */
      readonly handoff?: (session: WorkerBackendSessionRecord) => Promise<void>;
    }
  ): Promise<StorageResult<'nanohost' | 'control-kernel', WorkerBackendSessionRecord>>;
  /** Rechecks this exact target and the same decided cleanup scope at the physical carriage boundary. */
  cleanup(
    identity: WorkerGovernanceBackendSessionIdentity,
    target: NanoHostRuntimeTargetRecord,
    lease: NanoHostRecoveryLease
  ): Promise<
    StorageResult<
      'nanohost' | 'control-kernel',
      NonNullable<ReturnType<typeof readNanoHostPhysicalCleanupReceipt>>
    >
  >;
}

/** Verifies that the Core attempt and physical anchor have identical authority lineage. */
function assertSessionMatchesAttempt(
  session: WorkerBackendSessionRecord,
  row: Pick<
    SchedulerExecutionAttemptRecord,
    'attemptId' | 'workspaceId' | 'threadId' | 'turnId' | 'agentSessionId' | 'inputRef'
  >
): void {
  if (
    session.attemptId !== row.attemptId ||
    session.workspaceId !== row.workspaceId ||
    session.threadId !== row.threadId ||
    session.turnId !== row.turnId ||
    session.agentSessionId !== row.agentSessionId ||
    session.packageSnapshotId !== row.inputRef
  ) {
    throw new Error(
      `Worker backend session ${session.attemptId} does not match scheduler lineage.`
    );
  }
}

/** Verifies that the immutable package snapshot owns the exact persisted session lineage. */
function assertEnvironmentPackageMatchesSession(
  environmentPackage: AgentEnvironmentPackage,
  session: WorkerBackendSessionRecord
): void {
  const { scope } = environmentPackage;
  if (
    environmentPackage.snapshotId !== session.packageSnapshotId ||
    scope.workspaceId !== session.workspaceId ||
    scope.threadId !== session.threadId ||
    scope.turnId !== session.turnId ||
    scope.agentSessionId !== session.agentSessionId ||
    environmentPackage.backend.preferred !== session.backendKind ||
    !runtimeImageMatchesBackendLineage(environmentPackage.runtime.image, session.backendLineage)
  ) {
    throw new Error(
      `Agent environment package ${environmentPackage.snapshotId} does not match backend session lineage.`
    );
  }
}

/** Checks immutable AEP reference/build inputs against the persisted backend lineage. */
function runtimeImageMatchesBackendLineage(
  image: AgentEnvironmentPackage['runtime']['image'],
  lineage: WorkerBackendSessionRecord['backendLineage']
): boolean {
  if (image.kind === 'reference') {
    return 'imageRef' in lineage && lineage.imageRef === image.ref;
  }
  return (
    'buildArgumentsDigest' in lineage &&
    lineage.buildArgumentsDigest === image.argumentsDigest &&
    lineage.buildContextDigest === image.contextDigest &&
    lineage.buildInputDigest === image.input.digest
  );
}

/**
 * Proves definite non-acceptance against retained backend-owned execution evidence.
 *
 * A closed phase never erases heartbeat, sequence, process or credential evidence.
 * Compatibility planning alone is pre-effect and therefore does not contradict this proof.
 *
 * @param coreDb Existing attempt, runtime binding and backend owners.
 * @param attemptId Exact attempt whose absence of execution must be established.
 * @param nativeDb Admitted Native evidence connection for the sessionless Task reader.
 * @returns Whether no native execution evidence or competing binding remains.
 * @throws Error when the exact generic attempt is absent or invalid.
 */
export function hasNanoHostAttemptPreEffectProof(
  coreDb: CoreDb,
  attemptId: string,
  nativeDb?: Pick<Parameters<typeof getWorkerBackendSession>[0], 'sqlite'>
): boolean {
  return (
    nativeDb !== undefined &&
    hasNanoHostPreEffectEvidence(
      nativeDb.sqlite,
      requireSchedulerExecutionAttempt(coreDb, attemptId)
    )
  );
}

function hasNanoHostPreEffectEvidence(
  sqlite: Database.Database,
  attempt: SchedulerExecutionAttemptRecord
): boolean {
  return (
    attempt.disposition === 'not_accepted' &&
    attempt.operationId === null &&
    !getWorkerBackendSession({ sqlite }, attempt.attemptId) &&
    hasNanoHostAttemptNoExecutionEvidence(sqlite, attempt)
  );
}

/** Reads retained Native evidence without treating a closed attempt as proof of non-execution. */
function hasNanoHostAttemptNoExecutionEvidence(
  sqlite: Database.Database,
  attempt: SchedulerExecutionAttemptRecord
): boolean {
  const retained = sqlite
    .prepare(`SELECT worker_recovery_json IS NOT NULL AS recovery,
    worker_route_binding_json IS NOT NULL AS route FROM worker_backend_sessions WHERE attempt_id=?`)
    .get(attempt.attemptId) as { readonly recovery: number; readonly route: number } | undefined;
  return !(
    retained?.route ||
    (retained?.recovery && !readNanoHostCleanupOnly(sqlite, attempt)?.proof) ||
    sqlite
      .prepare(`SELECT 1 FROM worker_control_sequence_fingerprints
      WHERE turn_id = ? AND (? IS NULL OR package_snapshot_id = ?) LIMIT 1`)
      .get(attempt.turnId, attempt.inputRef, attempt.inputRef) ||
    sqlite
      .prepare(`SELECT 1 FROM worker_control_records
      WHERE turn_id = ? AND (? IS NULL OR package_snapshot_id = ?) LIMIT 1`)
      .get(attempt.turnId, attempt.inputRef, attempt.inputRef) ||
    drizzle(sqlite).get(sql`SELECT 1 FROM harness_residency
      WHERE agent_session_id = ${attempt.agentSessionId} OR occupied_turn_id = ${attempt.turnId} OR occupied_attempt_id = ${attempt.attemptId} LIMIT 1`)
  );
}

/**
 * Proves the cleaned, unused NanoHost preparation boundary for checkpoint-owned failed-start closeout.
 *
 * Pending handoff remains untouched because no materialization or handle was published. This does not grant cleanup or release authority.
 * @param coreDb Native attempt, binding and backend owners.
 * @param workspaceDb Exact Workspace materialization owners.
 * @param environmentPackage Original immutable package.
 * @param attemptId Original failed attempt.
 * @returns Whether the exact cleaned anchor positively proves no Worker was submitted.
 * @throws Error when retained native or package lineage is unreadable or contradictory.
 */
export function hasNanoHostUnusedFailedStartAnchorProof(
  coreDb: CoreDb,
  workspaceDb: WorkspaceDb,
  environmentPackage: AgentEnvironmentPackage,
  attemptId: string,
  nativeDb?: Pick<Parameters<typeof getWorkerBackendSession>[0], 'sqlite'>
): boolean {
  if (!nativeDb) return false;
  const attempt = requireSchedulerExecutionAttempt(coreDb, attemptId);
  const backend = getWorkerBackendSession(nativeDb, attemptId);
  if (
    !backend ||
    backend.state !== 'cleaned' ||
    !backend.physicalCleanedAt ||
    attempt.phase !== 'closed' ||
    attempt.disposition !== 'not_accepted' ||
    attempt.terminalCause !== 'turn-start-failed' ||
    attempt.operationId !== null ||
    attempt.deadline !== null ||
    attempt.outcomeRef !== null ||
    attempt.fenceRef !== null ||
    !hasNanoHostAttemptNoExecutionEvidence(nativeDb.sqlite, attempt)
  )
    return false;
  if (backend.sandboxBindingRef !== attempt.bindingRef) return false;
  assertSessionMatchesAttempt(backend, attempt);
  assertEnvironmentPackageMatchesSession(environmentPackage, backend);
  return (
    !listBackendWorkspaceHandles(workspaceDb, attempt.workspaceId).some(
      (handle) => handle.packageSnapshotId === environmentPackage.snapshotId
    ) &&
    !listWorkspaceMaterializationRecords(workspaceDb, attempt.workspaceId).some(
      (record) => record.packageSnapshotId === environmentPackage.snapshotId
    )
  );
}
