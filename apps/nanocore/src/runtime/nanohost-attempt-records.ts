import { isDeepStrictEqual } from 'node:util';
import type { Database } from 'better-sqlite3';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { OperationError } from '../operation-error.js';
import type { CoreDb } from '../storage/db.js';
import { requireNanoHostSnapshot } from '../storage/nanohost-observation.js';

import {
  findNamedAgentEnvironmentPackageSnapshotAtDataRootAsync,
  sessionCompatibilityKeyFromPackage,
} from './aep-snapshot-ledger.js';
import {
  bindSchedulerExecutionAttemptSession,
  finalizeSchedulerExecutionAttemptInput,
  requireSchedulerExecutionAttempt,
  type SchedulerExecutionAttemptRecord,
} from './execution-attempt-records.js';
import {
  NANO_HOST_HEARTBEAT_BUDGET_MS,
  nanoHostStartupDeadline,
} from './nanohost-attempt-clocks.js';

import type { WorkerControlLineage } from './worker-control-gateway.js';

/** Adapter-private native liveness and credentials extend the generic attempt, never its phases. */
export interface NanoHostExecutionAttemptRecord extends SchedulerExecutionAttemptRecord {
  readonly launchId: string;
  readonly inputRef: string;
  readonly bindingRef: string;
  readonly deadline: string | null;
  readonly sessionCompatibilityKey: string | null;
  readonly heartbeatTimeoutMs: number;
  readonly heartbeatDeadline: string;
  readonly startupDeadline: string;
  readonly lastAcceptedHeartbeatAt: string | null;
  readonly lastWorkerSequence: number | null;
  readonly recoveryState: string | null;
  readonly recoveryDeadline: string | null;
  readonly workerProcessKeyHash: string | null;
  readonly workerControlTokenHash: string | null;
  readonly workerInferenceTokenHash: string | null;
  readonly workerCapabilityTokenHash: string | null;
}

/** JOIN identifies the launch. A current participant identifies the run, even after BIND. */
export function readResidentWorker(
  sqlite: Database,
  scope: { workspaceId: string; threadId: string }
) {
  const rows = drizzle(sqlite).all<{
    id: string;
    threadId: string;
    workspaceId: string;
    agentId: string | null;
    participantId: string | null;
    runId: string | null;
    incarnationId: string | null;
    dbGeneration: number | null;
    state: string | null;
    turnId: string | null;
    occupiedTurnId: string | null;
    releasedAt: string | null;
    environmentPackageSnapshotId: string | null;
    nativeHandleDigest: string | null;
    storageRef: string | null;
    workSlotRef: string | null;
    attachmentGeneration: number | null;
  }>(sql`SELECT b.launch_id AS id,b.workspace_id AS workspaceId,b.thread_id AS threadId,
 p.agent_id AS agentId,p.participant_id AS participantId,p.attempt_id AS runId,
 p.sandbox_incarnation AS incarnationId,p.db_generation AS dbGeneration,p.state,p.turn_id AS turnId,
 b.occupied_turn_id AS occupiedTurnId,b.run_end_at AS releasedAt,
 w.package_snapshot_id AS environmentPackageSnapshotId,
 CASE WHEN b.native_handle_state='ready' THEN b.native_handle_digest END AS nativeHandleDigest,
 p.storage_ref AS storageRef,p.work_slot_ref AS workSlotRef,p.attachment_generation AS attachmentGeneration
 FROM harness_residency b
 LEFT JOIN participant_launches p ON p.workspace_id=b.workspace_id AND p.thread_id=b.thread_id
 AND p.db_generation=b.db_generation AND p.sandbox_incarnation=b.sandbox_incarnation
 AND p.participant_id=b.participant_id AND p.harness_handle_id=b.harness_handle_id
 AND p.harness_instance_id=b.harness_instance_id AND p.launch_id=b.launch_id
 AND p.run_occurrence_id=b.run_occurrence_id AND p.attempt_id=b.run_occurrence_id
 LEFT JOIN worker_backend_sessions w ON w.attempt_id=p.attempt_id AND w.workspace_id=p.workspace_id
 AND w.thread_id=p.thread_id AND w.turn_id=p.turn_id AND w.launch_id=b.launch_id
 WHERE b.workspace_id=${scope.workspaceId} AND b.thread_id=${scope.threadId} LIMIT 2`);
  if (!rows.length) return null;
  const row = rows[0]!;
  if (
    rows.length !== 1 ||
    !row.agentId ||
    !row.runId ||
    !row.environmentPackageSnapshotId ||
    !row.participantId ||
    !row.dbGeneration ||
    !row.incarnationId
  )
    throw new Error('Ambiguous or incomplete resident Worker evidence.');
  const { storageRef, workSlotRef, attachmentGeneration, ...rest } = row;
  return {
    ...rest,
    agentId: row.agentId,
    runId: row.runId,
    environmentPackageSnapshotId: row.environmentPackageSnapshotId,
    participantId: row.participantId,
    dbGeneration: row.dbGeneration,
    incarnationId: row.incarnationId,
    retainedStorage:
      storageRef && workSlotRef && attachmentGeneration
        ? { storageRef, workSlotRef, attachmentGeneration }
        : null,
  };
}

/** A successor may only replace or reuse a resident after its original run ended. */

export async function readReleasedResidentAsync(
  core: CoreDb | null,
  scope: { workspaceId: string; threadId: string },
  launchId: string | undefined
) {
  if (!launchId) return null;
  if (!core) throw new Error('Missing resident Worker owner.');
  const subject = { workspaceId: scope.workspaceId, threadId: scope.threadId };
  const read = () => requireNanoHostSnapshot(core, 'nanohost.resident-worker', [subject]);
  const row = await read();
  if (!row) return null;
  if (row.id !== launchId) throw new Error('Missing original participant release.');
  if (row.state === 'closing') return null;
  if (row.state !== 'claimed' || row.occupiedTurnId || !row.releasedAt)
    throw new Error('Missing original participant release.');
  const pkg = (
    await findNamedAgentEnvironmentPackageSnapshotAtDataRootAsync(
      core.dataRoot,
      scope.workspaceId,
      row.id,
      row.environmentPackageSnapshotId
    )
  )?.snapshot;
  if (!pkg || pkg.scope.threadId !== scope.threadId || pkg.scope.turnId !== row.turnId)
    throw new Error('Invalid resident Worker package.');
  const verified = await read();
  if (!verified) return null;
  if (verified.state === 'closing' && verified.id === row.id) return null;
  if (!isDeepStrictEqual(row, verified))
    throw new Error('Resident Worker changed during package verification.');
  return { ...row, sessionCompatibilityKey: sessionCompatibilityKeyFromPackage(pkg) };
}

/** Only the scheduler input that published this package can locate the receipt owner. */
export function receiptWorkspace(core: CoreDb, launchId: string, packageId: string) {
  const rows = drizzle(core.sqlite).all<{
    workspaceId: string;
  }>(sql`SELECT workspace_id AS workspaceId
 FROM scheduler_execution_attempts WHERE launch_id=${launchId} AND input_ref=${packageId} LIMIT 2`);
  if (rows.length !== 1) throw new Error('Missing unique credential attempt.');
  return rows[0]!.workspaceId;
}

/** Read each member in the selected generation, including reservations without a start. */
export async function listResidentWorkers(core: CoreDb, workspaceId: string) {
  const rows = await requireNanoHostSnapshot(core, 'nanohost.core-residents', [workspaceId]);
  if (
    new Set(rows.map((r) => r.threadId)).size !== rows.length ||
    rows.some((r) => !r.id || !r.updatedAt)
  )
    throw new OperationError('recovery_required', 'Ambiguous Worker inventory.', 409);
  return rows;
}

/** Match occupancy with the exact submitted Core attempt and its package. */
export async function readOccupiedWorker(
  core: CoreDb,
  target: { workspaceId: string; threadId: string; turnId: string },
  allowClosing = false
) {
  const row = await requireNanoHostSnapshot(core, 'nanohost.resident-worker', [
    { workspaceId: target.workspaceId, threadId: target.threadId },
  ]);
  if (
    !row ||
    row.occupiedTurnId !== target.turnId ||
    row.turnId !== target.turnId ||
    (row.state !== 'claimed' && !(allowClosing && row.state === 'closing')) ||
    row.releasedAt
  )
    return null;
  const attempt = requireSchedulerExecutionAttempt(core, row.runId);
  return attempt.workspaceId === target.workspaceId &&
    attempt.threadId === target.threadId &&
    attempt.turnId === target.turnId &&
    attempt.launchId === row.id &&
    attempt.inputRef === row.environmentPackageSnapshotId &&
    attempt.operationId &&
    (attempt.phase === 'open' || (allowClosing && attempt.phase === 'closing'))
    ? row
    : null;
}

/** No other run of this Turn can prove or disprove a capacity refusal. */
export function hasNoWorkerPlacement(sqlite: Database, attemptId: string) {
  return !drizzle(
    sqlite
  ).get(sql`SELECT 1 FROM worker_backend_sessions WHERE attempt_id=${attemptId}
 UNION ALL SELECT 1 FROM sandbox_participants WHERE attempt_id=${attemptId} LIMIT 1`);
}

/** Core-only frames cannot write Native liveness or publish a Native receipt. */
function nativeWriterRequired(): never {
  throw new OperationError(
    'operation_storage_unavailable',
    'NanoHost attempt mutation requires the admitted Native writer.',
    503
  );
}

/** Input used to accept one execution attempt heartbeat. */
export interface AcceptNanoHostAttemptHeartbeatInput {
  /** Stable execution attempt id. */
  readonly attemptId: string;
  /** Last worker sequence observed in the heartbeat. */
  readonly workerSequence: number;
  /** Heartbeat timeout in milliseconds from the accepted heartbeat timestamp. */
  readonly heartbeatTimeoutMs: number;
  /** Optional sequence-zero commitment to the worker process's reconnect key. */
  readonly workerProcessKeyHash?: string;
  /** Optional deterministic clock. */
  readonly now?: () => string;
}

/** Input used to accept a worker heartbeat through its durable sandbox binding. */
export interface AcceptNanoHostAttemptHeartbeatByBindingInput
  extends ResolveNanoHostAttemptTokenBindingInput {
  /** Worker sequence accepted by the worker-control gateway. */
  readonly workerSequence: number;
  /** NanoCore timestamp assigned to the accepted heartbeat. */
  readonly acceptedAt: string;
  /** Optional sequence-zero commitment to the worker process's reconnect key. */
  readonly workerProcessKeyHash?: string;
}

/** Input used to adopt one exact surviving worker process after NanoCore restarts. */
export interface AdoptNanoHostAttemptReconnectInput {
  /** NanoCore acceptance time for deadline checks. */
  readonly acceptedAt: string;
  /** Exact worker-control lineage bound to the attempt. */
  readonly lineage: WorkerControlLineage;
  /** Memory-only key retained by the original worker process. */
  readonly reconnectKey: string;
  /** Non-secret durable sandbox binding reference. */
  readonly sandboxBindingRef: string;
  /** Presented heartbeat sequence. */
  readonly workerSequence: number;
}

/** Route-token families bound independently to one execution attempt. */
export type NanoHostAttemptRouteTokenFamily = 'capability' | 'worker-control' | 'inference';

/** Input used to resolve a durable execution attempt token binding. */
export interface ResolveNanoHostAttemptTokenBindingInput {
  /** Non-secret sandbox binding reference that locates the owning attempt. */
  readonly sandboxBindingRef: string;
  /** Worker-control request lineage. */
  readonly lineage: WorkerControlLineage;
  /** Presented live-memory route token when the call performs authentication. */
  readonly token?: string;
  /** Exact route-token family when the call performs authentication. */
  readonly tokenFamily?: NanoHostAttemptRouteTokenFamily;
  /** Optional deterministic clock used for request-time attempt liveness checks. */
  readonly now?: () => string;
}

/** Input used to bind the three route-token hashes to one live execution attempt. */
export interface BindNanoHostAttemptRouteTokenHashesInput {
  /** Stable execution attempt id. */
  readonly attemptId: string;
  /** Non-secret sandbox binding owned by the same attempt. */
  readonly sandboxBindingRef: string;
  /** Lowercase SHA-256 projection of the worker-control token. */
  readonly workerControlTokenHash: string;
  /** Lowercase SHA-256 projection of the independently generated inference token. */
  readonly workerInferenceTokenHash: string;
  /** Lowercase SHA-256 projection of the independently generated capability token. */
  readonly workerCapabilityTokenHash: string;
  /** Optional deterministic clock used for attempt liveness checks. */
  readonly now?: () => string;
}

/** Stable scheduler-domain failure raised when a attempt cannot accept a worker heartbeat. */
export class NanoHostAttemptHeartbeatRejectedError extends Error {
  /** Stable rejection reason for protocol projection. */
  public readonly reason:
    | 'attempt-not-live'
    | 'sequence-stale'
    | 'heartbeat-already-accepted'
    | 'attempt-changed'
    | 'reconnect-required';

  /**
   * Creates one scheduler heartbeat rejection.
   *
   * @param reason Stable domain rejection reason.
   * @param message Product-safe diagnostic message.
   */
  public constructor(reason: NanoHostAttemptHeartbeatRejectedError['reason'], message: string) {
    super(message);
    this.name = 'NanoHostAttemptHeartbeatRejectedError';
    this.reason = reason;
  }
}

/** Result from resolving a durable execution attempt token binding. */
export type NanoHostAttemptTokenBindingResolution =
  | {
      /** Token binding is valid for a live attempt. */
      readonly status: 'accepted';
      /** Bound live attempt. */
      readonly attempt: NanoHostExecutionAttemptRecord;
    }
  | {
      /** Token binding is not usable. */
      readonly status: 'rejected';
      /** Stable rejection reason. */
      readonly reason:
        | 'binding-not-found'
        | 'lineage-mismatch'
        | 'attempt-not-live'
        | 'reconnect-required';
    };

/** The retired Core heartbeat entry is held; admitted heartbeats use their Native writer. */
export function acceptNanoHostAttemptHeartbeat(
  _coreDb: CoreDb,
  _input: AcceptNanoHostAttemptHeartbeatInput
): NanoHostExecutionAttemptRecord {
  return nativeWriterRequired();
}

/** The retired Core binding entry cannot publish a Native heartbeat. */
export function acceptNanoHostAttemptHeartbeatByBinding(
  _coreDb: CoreDb,
  _input: AcceptNanoHostAttemptHeartbeatByBindingInput
): NanoHostExecutionAttemptRecord {
  return nativeWriterRequired();
}

/** Reconnect proof belongs to the admitted Native heartbeat writer. */
export function adoptNanoHostAttemptReconnect(
  _coreDb: CoreDb,
  _input: AdoptNanoHostAttemptReconnectInput
): NanoHostExecutionAttemptRecord {
  return nativeWriterRequired();
}

/** The Core-only frame holds even when it carries a hash rather than the raw process key. */
export function adoptNanoHostAttemptReconnectHash(
  _coreDb: CoreDb,
  _input: Omit<AdoptNanoHostAttemptReconnectInput, 'reconnectKey'> & {
    readonly processKeyHash: string;
    readonly heartbeatFingerprint?: string;
  }
): NanoHostExecutionAttemptRecord {
  return nativeWriterRequired();
}

/** Route-token hashes are decided with the original admitted NanoHost submission. */
export function bindNanoHostAttemptRouteTokenHashes(
  _coreDb: CoreDb,
  _input: BindNanoHostAttemptRouteTokenHashesInput
): NanoHostExecutionAttemptRecord {
  return nativeWriterRequired();
}

/** Reads the exact original submission, or the clock-only projection before a submit exists. */
export async function requireNanoHostExecutionAttempt(
  coreDb: CoreDb,
  attemptId: string
): Promise<NanoHostExecutionAttemptRecord> {
  const attempt = requireSchedulerExecutionAttempt(coreDb, attemptId);
  const { launchId, inputRef, bindingRef } = attempt;
  if (attempt.backendId !== 'nanohost' || !launchId || !inputRef || !bindingRef)
    throw new Error('NanoHost attempt has no complete preparation binding.');
  if (attempt.deadline !== null)
    return requireNanoHostSnapshot(coreDb, 'nanohost.core-submitted-attempt', [attemptId]);
  const unknownImage =
    attempt.phase === 'closing' &&
    attempt.disposition === 'unknown' &&
    !!attempt.operationId &&
    (await requireNanoHostSnapshot(coreDb, 'nanohost.core-workspace-unknown-image', [
      attempt.workspaceId,
      attempt,
    ]));
  if (!isDeepStrictEqual(attempt, requireSchedulerExecutionAttempt(coreDb, attemptId)))
    throw new Error('NanoHost execution changed during preparation inspection.');

  const startupDeadline = nanoHostStartupDeadline(attempt);
  return {
    ...attempt,
    launchId,
    inputRef,
    bindingRef,
    startupDeadline,
    heartbeatTimeoutMs: NANO_HOST_HEARTBEAT_BUDGET_MS,
    heartbeatDeadline: startupDeadline,
    sessionCompatibilityKey: null,
    lastAcceptedHeartbeatAt: null,
    lastWorkerSequence: null,
    recoveryState: unknownImage ? 'needs-evidence' : null,
    recoveryDeadline: null,
    workerProcessKeyHash: null,
    workerControlTokenHash: null,
    workerInferenceTokenHash: null,
    workerCapabilityTokenHash: null,
  };
}

/** Binds the existing native preparation correlation without fixing or extending the submit deadline. */
export function bindNanoHostAttemptPreparation(
  coreDb: CoreDb,
  input: {
    readonly attemptId: string;
    readonly launchId: string;
    readonly inputRef: string;
    readonly bindingRef: string;
    readonly sessionCompatibilityKey: string;
    readonly now?: () => string;
  }
): void {
  coreDb.sqlite
    .transaction(() => {
      bindSchedulerExecutionAttemptSession(coreDb, input);
      finalizeSchedulerExecutionAttemptInput(coreDb, input);
    })
    .immediate();
}

/** Admitted recovery owns the original reconnect clock and proof. */
export function armNanoHostAttemptReconnect(
  _coreDb: CoreDb,
  _input: {
    readonly attemptId: string;
    readonly classifiedAt: string;
    readonly expectedRecoveryDeadline: string | null;
    readonly now?: () => string;
  }
): void {
  nativeWriterRequired();
}

/** Needs-evidence follows the separate Core close on the admitted recovery owner. */
export function markNanoHostAttemptNeedsEvidence(_coreDb: CoreDb, _attemptId: string): void {
  nativeWriterRequired();
}
