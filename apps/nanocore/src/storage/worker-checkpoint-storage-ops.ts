import {
  compareCodeUnits,
  LaunchIdSchema,
  type StopReason,
  WorkerStorageTargetIdSchema,
} from '@openkit/protocol';
import type { RetryInterruptedWorkerCheckpointResponse } from '@openkit/protocol/retained';
import { z } from 'zod';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { isCanonicalUserActiveInTx } from '../auth/canonical-user-records.js';
import { WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import { SandboxTurnAdmissionSchema } from '../runtime/execution-step-journal.js';
import { readThreadRow, readTurnRow, type TurnRow } from '../runtime/history-records.js';
import type { WorkerTurnStage } from '../runtime/worker-stage.js';
import { getCoreStorageClient } from './core-write-entry.js';
import {
  ANSWERS_NO_RECORD,
  defineOwnerStorageOperations,
  type EarlierRequest,
  type StorageAuthorityDecision,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteTx,
} from './core-write-operation-table.js';
import { selectEffectiveAttemptForTurnInTx } from './execution-turn-storage-ops.js';
import type { TurnState } from './retained-work-metadata-v1.js';
import {
  authorizeWorkspaceCaller,
  CORE_CALLER,
  mayReadThreadRecord,
  parseStorageCaller,
  type StorageCaller,
} from './storage-caller.js';
import { decodeStoredTurnRow, type StoredTurnColumns } from './turn-record.js';
import {
  readWorkerRecoveryCloseoutOffMain,
  type WorkerRecoveryCloseoutProof,
  WorkerRecoveryCloseoutProofSchema,
} from './worker-backend-session-storage-ops.js';
import { workspaceTarget } from './workspace-target.js';

/** Stored worker checkpoint record with stage and stopReason derived from the stored Turn and session binding. */
export interface WorkerCheckpointRecord {
  /** Stable checkpoint id derived from workspace, thread, and turn ids. */
  readonly checkpointId: string;
  /** Workspace that owns the worker turn. */
  readonly workspaceId: string;
  /** Thread that owns the worker turn. */
  readonly threadId: string;
  /** Turn represented by the checkpoint. */
  readonly turnId: string;
  /** Optional goal id associated with the worker turn. */
  readonly goalId: string | null;
  /** Optional goal task id associated with the worker turn. */
  readonly taskId: string | null;
  /** Command request that owns this worker envelope. */
  readonly requestId: string;
  /** Hash of the canonical command input without raw request content. */
  readonly requestInputHash: string;
  /** Stage derived from the stored Turn lifecycle and bound session. */
  readonly stage: WorkerTurnStage;
  /** Worker iteration count at the checkpoint. */
  readonly iteration: number;
  /** Bound host worker launch/session id when running, or null during preparation. */
  readonly workerSessionId: string | null;
  /** Optional context package digest used by the worker. */
  readonly contextDigest: string | null;
  /** Terminal stop reason derived from the ended Turn, or null while live. */
  readonly stopReason: StopReason | null;
  /** Redacted checkpoint diagnostics summary. */
  readonly diagnosticsSummary: string | null;
  /** Checkpoints are recovery records, not replay instructions. */
  readonly replayInstruction: false;
  /** ISO timestamp for checkpoint creation. */
  readonly createdAt: string;
  /** ISO timestamp for latest checkpoint update. */
  readonly updatedAt: string;
}

/** One recoverable worker checkpoint paired with its derived retry eligibility. */
export interface WorkerCheckpointRecoveryEntry {
  readonly checkpoint: WorkerCheckpointRecord;
  readonly retryEligible: boolean;
}

interface WorkerCheckpointRow {
  readonly checkpoint_id: string;
  readonly workspace_id: string;
  readonly thread_id: string;
  readonly turn_id: string;
  readonly goal_id: string | null;
  readonly task_id: string | null;
  readonly request_id: string;
  readonly request_input_hash: string;
  readonly stage: string;
  readonly iteration: number;
  readonly worker_session_id: string | null;
  readonly context_digest: string | null;
  readonly stop_reason: StopReason | null;
  readonly diagnostics_summary: string | null;
  readonly replay_instruction: 0 | 1;
  readonly created_at: string;
  readonly updated_at: string;
}

interface GetCheckpointPayload {
  readonly caller: StorageCaller;
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
}

interface FindCheckpointByTurnPayload {
  readonly caller: StorageCaller;
  readonly workspaceId: string;
  readonly turnId: string;
}

interface ListThreadCheckpointsPayload {
  readonly caller: StorageCaller;
  readonly workspaceId: string;
  readonly threadId: string;
}

interface ListWorkspaceCheckpointsPayload {
  readonly caller: StorageCaller;
  readonly workspaceId: string;
}

interface BeginCheckpointPayload {
  readonly caller: StorageCaller;
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly goalId: string | null;
  readonly taskId: string | null;
  readonly requestId: string;
  readonly requestInputHash: string;
  readonly iteration: number;
  readonly contextDigest: string | null;
  readonly diagnosticsSummary: string | null;
  readonly timestamp: string;
}

interface BindCheckpointPayload {
  readonly caller: StorageCaller;
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly workerSessionId: string;
  readonly requestId?: string | undefined;
  readonly iteration?: number | undefined;
  readonly diagnosticsSummary?: string | null | undefined;
  readonly timestamp: string;
}

interface RecordTakenContextPayload {
  readonly caller: StorageCaller;
  readonly workspaceId: string;
  readonly turnId: string;
  readonly workerSessionId: string;
  readonly contextDigest: string;
}

/** A Turn whose Worker started with what Core placed for it. */
export interface TakenContext {
  readonly threadId: string;
  readonly turnId: string;
  /** The Context Package that this Worker started with. Null when the start itself is not on record. */
  readonly digest: string | null;
  /** Whether Core has it on record that it placed a package for this Worker. */
  readonly wasPlaced: boolean;
  /** Whether the Turn still goes on. */
  readonly isUnfinished: boolean;
}

interface RetryWorkerCheckpointPayload {
  readonly caller: StorageCaller;
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly requestId: string;
  readonly timestamp: string;
  readonly backendCloseout: WorkerRecoveryCloseoutProof;
}

const CONFIRMED_INTERRUPTION_CAUSES = new Set([
  'aborted',
  'turn_interrupted',
  'interrupted',
  'cancelled',
]);

const RETRY_RELEASED_DIAGNOSTICS_SUMMARY =
  'Interrupted worker attempt released for a later fresh start.';
const RETRY_RELEASED_AUDIT_ACTION = 'worker.recovery.retry_released';

function encodeRetryReleasedDiagnostics(requestId: string, userId: string): string {
  return JSON.stringify({
    retryReleasedByRequestId: requestId,
    retryReleasedByUserId: userId,
    summary: RETRY_RELEASED_DIAGNOSTICS_SUMMARY,
  });
}

function readRetryReleasedRecord(
  diagnosticsSummary: string | null
): { readonly requestId: string; readonly userId: string | null } | null {
  if (!diagnosticsSummary) return null;
  if (diagnosticsSummary === RETRY_RELEASED_DIAGNOSTICS_SUMMARY) {
    return { requestId: '', userId: null };
  }
  try {
    const parsed = JSON.parse(diagnosticsSummary) as {
      retryReleasedByRequestId?: unknown;
      retryReleasedByUserId?: unknown;
    };
    if (typeof parsed.retryReleasedByRequestId !== 'string') return null;
    return {
      requestId: parsed.retryReleasedByRequestId,
      userId:
        typeof parsed.retryReleasedByUserId === 'string' ? parsed.retryReleasedByUserId : null,
    };
  } catch {
    return null;
  }
}

const RETRY_ALLOWED_KEYS = new Set([
  'caller',
  'workspaceId',
  'threadId',
  'turnId',
  'requestId',
  'timestamp',
  'backendCloseout',
]);

const LaunchEvidenceSchema = z.strictObject({
  launchId: LaunchIdSchema,
  packageSnapshotId: z.string().min(1),
  retainedStorage: z.strictObject({
    storageRef: WorkerStorageTargetIdSchema,
    workSlotRef: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/),
    attachmentGeneration: z.number().int().positive(),
  }),
});

const BEGIN_ALLOWED_KEYS = new Set([
  'caller',
  'workspaceId',
  'threadId',
  'turnId',
  'goalId',
  'taskId',
  'requestId',
  'requestInputHash',
  'iteration',
  'contextDigest',
  'diagnosticsSummary',
  'timestamp',
]);

const BIND_ALLOWED_KEYS = new Set([
  'caller',
  'workspaceId',
  'threadId',
  'turnId',
  'workerSessionId',
  'requestId',
  'iteration',
  'diagnosticsSummary',
  'timestamp',
]);

const CHECKPOINT_SELECT_SQL = `SELECT
  checkpoint_id,
  workspace_id,
  thread_id,
  turn_id,
  goal_id,
  task_id,
  request_id,
  request_input_hash,
  stage,
  iteration,
  worker_session_id,
  context_digest,
  stop_reason,
  diagnostics_summary,
  replay_instruction,
  created_at,
  updated_at
  FROM worker_turn_checkpoints`;

/** Creates the stable checkpoint id for one Turn in a Workspace Thread. */
export function createWorkerCheckpointId(
  workspaceId: string,
  threadId: string,
  turnId: string
): string {
  return `${workspaceId}:${threadId}:${turnId}`;
}

function isEndedTurnState(state: TurnState): boolean {
  return state === 'Completed' || state === 'Failed' || state === 'Cancelled';
}

/**
 * Derives checkpoint stage and stopReason from the authoritative stored Turn and bound session.
 *
 * A Worker checkpoint has no independent lifecycle state: ended Turns derive their terminal stage
 * and stopReason directly from `control_turns`, live Turns with a bound session derive
 * `running_worker`, and unbound live Turns derive `preparing`.
 */
export function deriveWorkerCheckpointStage(
  row: { readonly worker_session_id: string | null },
  turnRow: Pick<TurnRow, 'state' | 'stored'>
): { readonly stage: WorkerTurnStage; readonly stopReason: StopReason | null } {
  if (isEndedTurnState(turnRow.state)) {
    if (turnRow.state === 'Completed') {
      const reason = turnRow.stored.terminalReason;
      if (reason === undefined || reason === 'completed') {
        return { stage: 'completed', stopReason: 'completed' };
      }
      if (reason === 'length' || reason === 'budget_exhausted') {
        return { stage: 'completed', stopReason: reason };
      }
      throw new StorageOperationRefusalError('recovery_required', {
        owner: 'Execution',
        check: 'checkpoint-turn-terminal-reason',
        stage: 'read',
      });
    }
    if (turnRow.state === 'Failed') {
      return { stage: 'failed', stopReason: 'error' };
    }
    return { stage: 'aborted', stopReason: 'aborted' };
  }
  if (row.worker_session_id !== null && row.worker_session_id.length > 0) {
    return { stage: 'running_worker', stopReason: null };
  }
  return { stage: 'preparing', stopReason: null };
}

function projectCheckpointWithTurn(
  row: WorkerCheckpointRow,
  turnRow: TurnRow
): WorkerCheckpointRecord {
  const derived = deriveWorkerCheckpointStage(row, turnRow);
  return {
    checkpointId: row.checkpoint_id,
    workspaceId: row.workspace_id,
    threadId: row.thread_id,
    turnId: row.turn_id,
    goalId: row.goal_id,
    taskId: row.task_id,
    requestId: row.request_id,
    requestInputHash: row.request_input_hash,
    stage: derived.stage,
    iteration: row.iteration,
    workerSessionId: row.worker_session_id,
    contextDigest: row.context_digest,
    stopReason: derived.stopReason,
    diagnosticsSummary: row.diagnostics_summary,
    replayInstruction: false,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function projectCheckpointRowInTx(
  tx: StorageReadTx,
  row: WorkerCheckpointRow
): WorkerCheckpointRecord {
  const turnRow = readTurnRow(
    tx,
    { kind: 'workspace', workspaceId: row.workspace_id },
    row.turn_id
  );
  if (!turnRow || turnRow.turn.id !== row.turn_id || turnRow.turn.threadId !== row.thread_id) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Execution',
      check: 'checkpoint-turn-lineage',
      stage: 'read',
    });
  }
  return projectCheckpointWithTurn(row, turnRow);
}

function invalid(check: string): never {
  throw new StorageOperationRefusalError('invalid_request', {
    owner: 'Execution',
    check,
    stage: 'validate',
  });
}

function assertObject(value: unknown, check: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid(check);
  return value as Record<string, unknown>;
}

function assertAllowedKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  check: string
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) invalid(`${check}:${key}`);
  }
}

function assertNonEmptyString(value: unknown, check: string): string {
  if (typeof value !== 'string' || value.length === 0) invalid(check);
  return value;
}

function assertOptionalNullableString(value: unknown, check: string): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string') invalid(check);
  return value;
}

function assertNonNegativeInteger(value: unknown, check: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    invalid(check);
  }
  return value;
}

function conflict(check: string): never {
  throw new StorageOperationRefusalError('worker_checkpoint_conflict', {
    owner: 'Execution',
    check,
    stage: 'execute',
  });
}

function readRawWorkerCheckpointInTx(
  tx: StorageReadTx,
  workspaceId: string,
  threadId: string,
  turnId: string
): WorkerCheckpointRow | null {
  return (
    tx.get<WorkerCheckpointRow>(
      `${CHECKPOINT_SELECT_SQL} WHERE workspace_id = ? AND thread_id = ? AND turn_id = ?`,
      workspaceId,
      threadId,
      turnId
    ) ?? null
  );
}

/** Binds a checkpoint write to the stored Turn's actual parent Thread in this Workspace (RG-A6). */
function requireTurnParentBindingInTx(
  tx: StorageReadTx,
  workspaceId: string,
  threadId: string,
  turnId: string
): TurnRow {
  const turnRow = readTurnRow(tx, { kind: 'workspace', workspaceId }, turnId);
  if (!turnRow || turnRow.turn.id !== turnId || turnRow.turn.threadId !== threadId) {
    conflict('turn-thread-binding');
  }
  const otherThreadRow = tx.get<{ readonly thread_id: string }>(
    `SELECT thread_id
     FROM worker_turn_checkpoints
     WHERE workspace_id = ? AND turn_id = ? AND thread_id <> ?
     LIMIT 1`,
    workspaceId,
    turnId,
    threadId
  );
  if (otherThreadRow) {
    conflict('turn-duplicate-thread');
  }
  return turnRow;
}

function readWorkspaceT1LaunchIdInTx(
  tx: StorageReadTx,
  workspaceId: string,
  threadId: string,
  turnId: string,
  turnRow: TurnRow
): string | null {
  const runId = turnRow.stored.runOccurrenceId;
  if (runId === undefined || runId.startsWith(`turn-admit:${turnId}:`)) return null;
  const rows = tx.all<{ readonly key: string; readonly intent: string }>(
    `SELECT original_key AS key, intent_json AS intent
     FROM lifecycle_original_commits
     WHERE request_id = ? AND edge_id = 'T1'
       AND owner_module = 'History' AND object_name = 'Turn' AND committed_state = 'Running'
       AND json_extract(intent_json, '$.runOccurrenceId') = ?
     LIMIT 2`,
    turnId,
    runId
  );
  if (rows.length !== 1) conflict('launch-binding-t1-missing');
  try {
    const fact = z.record(z.string(), z.unknown()).parse(JSON.parse(rows[0]!.intent));
    const reservation = SandboxTurnAdmissionSchema.parse(fact.sandboxAdmission);
    const participantId = fact.sandboxParticipantId;
    if (
      rows[0]!.key !== `turn-admit:${turnId}:${reservation.expectedTurnRevision}` ||
      fact.threadId !== threadId ||
      fact.turnId !== turnId ||
      fact.harnessKind !== reservation.harnessKind ||
      reservation.workspaceId !== workspaceId ||
      reservation.threadId !== threadId ||
      reservation.turnId !== turnId ||
      reservation.attemptId !== runId ||
      typeof participantId !== 'string' ||
      participantId.length === 0 ||
      fact.participantClaimRef !== `participant-run:${runId}:${reservation.operationId}`
    ) {
      conflict('launch-binding-t1-contradiction');
    }
    return LaunchEvidenceSchema.parse(fact.launch).launchId;
  } catch (error) {
    if (error instanceof StorageOperationRefusalError) throw error;
    throw new StorageOperationRefusalError(
      'worker_checkpoint_conflict',
      { owner: 'Execution', check: 'launch-binding-t1-invalid', stage: 'execute' },
      { cause: error }
    );
  }
}

function readWorkspaceMaterializationLaunchIdInTx(
  tx: StorageReadTx,
  turnId: string
): string | null {
  const rows = tx.all<{
    readonly executionId: string;
    readonly launchId: string | null;
    readonly attemptId: string | null;
  }>(
    `SELECT e.id AS executionId,
            json_extract(s.control_json, '$.authorityRefs[1]') AS launchId,
            json_extract(s.control_json, '$.attemptId') AS attemptId
     FROM control_executions e
     JOIN control_execution_steps s ON s.execution_id = e.id
     WHERE e.work_id = ?
       AND json_extract(s.invocation_json, '$.carriage.operation') = 'worker.materialize'
       AND json_extract(s.control_json, '$.authorityRefs[0]') = e.work_id
       AND json_extract(s.control_json, '$.authorityRefs[2]') = json_extract(s.control_json, '$.attemptId')
     ORDER BY s.ordinal ASC`,
    turnId
  );
  if (rows.length === 0) return null;
  const distinct = new Set(
    rows.map((row) => row.launchId).filter((id): id is string => Boolean(id))
  );
  if (distinct.size === 1 && rows.every((row) => row.launchId === rows[0]!.launchId)) {
    const parsed = LaunchIdSchema.safeParse(rows[0]!.launchId);
    if (!parsed.success) conflict('launch-binding-materialize-invalid');
    return parsed.data;
  }
  if (rows.length === 2 && rows[0]!.executionId === rows[1]!.executionId && rows[0]!.attemptId) {
    const fenced = tx.get<{ readonly fenced: number }>(
      `SELECT 1 AS fenced
       FROM control_execution_steps
       WHERE execution_id = ?
         AND state = 'completed'
         AND json_extract(control_json, '$.attemptId') = ?
         AND json_extract(invocation_json, '$.carriage.operation') = 'worker.release'
         AND json_extract(control_json, '$.outputRefs[0]') LIKE 'sandbox-release-refusal:%'
       LIMIT 1`,
      rows[0]!.executionId,
      rows[0]!.attemptId
    );
    if (fenced?.fenced === 1) {
      const parsed = LaunchIdSchema.safeParse(rows[1]!.launchId);
      if (!parsed.success) conflict('launch-binding-materialize-invalid');
      return parsed.data;
    }
  }
  conflict('launch-binding-materialize-conflict');
}

function readCoreAttemptLaunchIdInTx(
  coreTx: StorageReadTx,
  workspaceId: string,
  threadId: string,
  turnId: string
): string | null {
  const { effectiveAttempt, nonBusyAttempts } = selectEffectiveAttemptForTurnInTx(coreTx, {
    workspaceId,
    threadId,
    turnId,
  });
  if (!effectiveAttempt) return null;
  if (nonBusyAttempts.length > 2) conflict('launch-binding-attempt-ambiguous');
  if (
    nonBusyAttempts.length === 2 &&
    (nonBusyAttempts[0]!.phase !== 'closed' || nonBusyAttempts[0]!.launchId === null)
  ) {
    conflict('launch-binding-attempt-ambiguous');
  }
  return effectiveAttempt.launchId;
}

/**
 * Verifies that `workerSessionId` matches the exact launch/session stored for this Turn across all
 * present durable owners (Workspace T1 admission, Workspace materialization journal, Core attempt).
 */
function assertStoredLaunchBindingForTurnInTx(
  tx: StorageReadTx,
  coreTx: StorageReadTx,
  workspaceId: string,
  threadId: string,
  turnId: string,
  turnRow: TurnRow,
  workerSessionId: string
): void {
  const sources = [
    readWorkspaceT1LaunchIdInTx(tx, workspaceId, threadId, turnId, turnRow),
    readWorkspaceMaterializationLaunchIdInTx(tx, turnId),
    readCoreAttemptLaunchIdInTx(coreTx, workspaceId, threadId, turnId),
  ].filter((id): id is string => id !== null && id.length > 0);
  if (sources.length === 0) {
    conflict('launch-binding-missing');
  }
  const unique = new Set(sources);
  if (unique.size !== 1) {
    conflict('launch-binding-contradiction');
  }
  if (!unique.has(workerSessionId)) {
    conflict('launch-binding-mismatch');
  }
}

function authorizeCoreOnly(
  _ctx: StorageReadContext,
  payload: { readonly caller: StorageCaller }
): StorageAuthorityDecision<StorageCaller> {
  return payload.caller.kind === 'core'
    ? { allowed: true, grant: CORE_CALLER }
    : { allowed: false, refusal: 'forbidden' };
}

function authorizeLiveWorkspaceCaller(
  ctx: StorageReadContext,
  workspaceId: string,
  caller: StorageCaller
): StorageAuthorityDecision<StorageCaller> {
  const decision = authorizeWorkspaceCaller(ctx, workspaceId, caller);
  if (!decision.allowed) return decision;
  if (caller.kind === 'user') {
    if (!ctx.coreTx || !isCanonicalUserActiveInTx(ctx.coreTx, caller.userId)) {
      return { allowed: false, refusal: WORKSPACE_ACCESS_DENIED.code };
    }
  }
  return decision;
}

type InterruptedWorkerRetryEligibility =
  | 'eligible'
  | 'inspect-only'
  | 'reconnect-pending'
  | 'stale'
  | 'recovery-required';

/**
 * Evaluates whether a stored checkpoint and Turn satisfy the interrupted-worker closeout
 * predicate and continuation authority.
 *
 * Requires:
 * - Original attempt row in `preparing` or `running_worker` with no stored terminal StopReason
 * - Durably `interrupted` Turn whose outcome is not `worker_outcome_unknown`
 * - Single closed, accepted non-busy execution attempt with confirmed interruption cause
 * - Verified NanoHost backend/sandbox/participant/volume closeout when provided
 * - Distinguishes live/adopted attempts (`stale`) from awaiting-reconnect (`reconnect-pending`)
 */
function evaluateInterruptedWorkerRetryInTx(
  tx: StorageReadTx,
  coreTx: StorageReadTx,
  row: WorkerCheckpointRow,
  turnRow: TurnRow,
  backendCloseout?: WorkerRecoveryCloseoutProof
): InterruptedWorkerRetryEligibility {
  if (
    !row.worker_session_id ||
    row.worker_session_id.length === 0 ||
    (row.stage !== 'preparing' && row.stage !== 'running_worker') ||
    row.stop_reason !== null
  ) {
    return 'recovery-required';
  }
  const t1LaunchId = readWorkspaceT1LaunchIdInTx(
    tx,
    row.workspace_id,
    row.thread_id,
    row.turn_id,
    turnRow
  );
  if (t1LaunchId !== null && t1LaunchId !== row.worker_session_id) {
    return 'recovery-required';
  }
  const selected = selectEffectiveAttemptForTurnInTx(coreTx, {
    workspaceId: row.workspace_id,
    threadId: row.thread_id,
    turnId: row.turn_id,
  });
  if (selected.nonBusyAttempts.length !== 1 || !selected.effectiveAttempt) {
    return 'recovery-required';
  }
  const attempt = selected.effectiveAttempt;
  if (attempt.launchId !== row.worker_session_id) {
    return 'recovery-required';
  }
  const admission = coreTx.get<{ readonly request_id: string | null }>(
    `SELECT request_id
     FROM scheduler_admission_entries
     WHERE queue_entry_id = ? AND workspace_id = ? AND thread_id = ? AND turn_id = ?`,
    attempt.queueEntryId,
    row.workspace_id,
    row.thread_id,
    row.turn_id
  );
  if (!admission || (admission.request_id !== null && admission.request_id !== row.request_id)) {
    return 'recovery-required';
  }

  // Live or adopted attempt is stale; only an explicit awaiting-reconnect window is reconnect-pending.
  if (attempt.phase === 'open') {
    if (backendCloseout?.status === 'reconnect-pending') {
      return 'reconnect-pending';
    }
    if (backendCloseout?.status === 'recovery-required') {
      return 'recovery-required';
    }
    return 'stale';
  }
  if (attempt.phase === 'closing') {
    if (backendCloseout?.status === 'reconnect-pending') {
      return 'reconnect-pending';
    }
    return 'recovery-required';
  }
  if (attempt.phase !== 'closed') {
    return 'recovery-required';
  }
  if (!isEndedTurnState(turnRow.state)) {
    return 'stale';
  }
  if (
    turnRow.turn.status !== 'interrupted' ||
    turnRow.turn.error?.code === 'worker_outcome_unknown' ||
    attempt.disposition !== 'accepted' ||
    !attempt.terminalCause ||
    !CONFIRMED_INTERRUPTION_CAUSES.has(attempt.terminalCause)
  ) {
    return 'recovery-required';
  }
  if (backendCloseout !== undefined) {
    if (backendCloseout.status === 'reconnect-pending') return 'reconnect-pending';
    if (backendCloseout.status === 'stale') return 'stale';
    if (
      backendCloseout.status !== 'closed-clean' ||
      backendCloseout.attemptId !== attempt.attemptId ||
      backendCloseout.launchId !== row.worker_session_id ||
      (attempt.inputRef !== null && backendCloseout.packageSnapshotId !== attempt.inputRef)
    ) {
      return 'recovery-required';
    }
  }
  const newerTurn = tx.get<{ readonly present: number }>(
    `SELECT 1 AS present
     FROM control_turns
     WHERE thread_id = ? AND admission_order > ?
     LIMIT 1`,
    row.thread_id,
    turnRow.admissionOrder
  );
  if (newerTurn?.present === 1) {
    return 'stale';
  }
  const alreadyReleased =
    readRetryReleasedRecord(row.diagnostics_summary) !== null ||
    tx.get<{ readonly present: number }>(
      `SELECT 1 AS present
       FROM audit_events
       WHERE workspace_id = ? AND thread_id = ? AND turn_id = ? AND action = ?
       LIMIT 1`,
      row.workspace_id,
      row.thread_id,
      row.turn_id,
      RETRY_RELEASED_AUDIT_ACTION
    )?.present === 1;
  if (alreadyReleased) {
    return 'stale';
  }
  if (row.goal_id !== null || row.task_id !== null) {
    return 'inspect-only';
  }
  return 'eligible';
}

function findEarlierRetryReleaseInTx(
  tx: StorageReadTx,
  p: RetryWorkerCheckpointPayload
): EarlierRequest {
  if (p.caller.kind !== 'user') return 'never-happened';
  const userId = p.caller.userId;
  const row = readRawWorkerCheckpointInTx(tx, p.workspaceId, p.threadId, p.turnId);
  const released = row ? readRetryReleasedRecord(row.diagnostics_summary) : null;
  const checkpointMatch =
    released !== null && released.requestId === p.requestId && released.userId === userId;
  const auditMatch =
    !checkpointMatch &&
    tx.get<{ readonly turnId: string }>(
      `SELECT turn_id AS turnId
       FROM audit_events
       WHERE workspace_id = ? AND thread_id = ? AND turn_id = ?
         AND action = ? AND request_id = ?
         AND json_extract(actor_json, '$.kind') = 'user'
         AND json_extract(actor_json, '$.id') = ?
       LIMIT 1`,
      p.workspaceId,
      p.threadId,
      p.turnId,
      RETRY_RELEASED_AUDIT_ACTION,
      p.requestId,
      userId
    ) !== undefined;
  if (!checkpointMatch && !auditMatch) return 'never-happened';
  const turnRow = readTurnRow(tx, { kind: 'workspace', workspaceId: p.workspaceId }, p.turnId);
  if (!turnRow || turnRow.turn.threadId !== p.threadId || turnRow.turn.status !== 'interrupted') {
    return 'key-used';
  }
  return { repeats: p.turnId };
}

/** Reads one worker checkpoint inside an active Workspace storage transaction with derived stage. */
export function readWorkerCheckpointInTx(
  tx: StorageReadTx,
  workspaceId: string,
  threadId: string,
  turnId: string
): WorkerCheckpointRecord | null {
  const row = readRawWorkerCheckpointInTx(tx, workspaceId, threadId, turnId);
  return row ? projectCheckpointRowInTx(tx, row) : null;
}

function requireWorkerCheckpointInTx(
  tx: StorageReadTx,
  workspaceId: string,
  threadId: string,
  turnId: string
): WorkerCheckpointRecord {
  const checkpoint = readWorkerCheckpointInTx(tx, workspaceId, threadId, turnId);
  if (!checkpoint) {
    throw new StorageOperationRefusalError('worker_checkpoint_not_found', {
      owner: 'Execution',
      check: 'checkpoint-row',
      stage: 'project',
    });
  }
  return checkpoint;
}

function beginCheckpointInTx(tx: StorageWriteTx, p: BeginCheckpointPayload): void {
  const turnRow = requireTurnParentBindingInTx(tx, p.workspaceId, p.threadId, p.turnId);
  if (isEndedTurnState(turnRow.state)) {
    conflict('turn-ended');
  }
  const existing = readRawWorkerCheckpointInTx(tx, p.workspaceId, p.threadId, p.turnId);
  if (existing) {
    if (
      existing.worker_session_id === null &&
      existing.request_id === p.requestId &&
      existing.request_input_hash === p.requestInputHash &&
      existing.goal_id === p.goalId &&
      existing.task_id === p.taskId &&
      existing.iteration === p.iteration &&
      existing.context_digest === p.contextDigest &&
      existing.diagnostics_summary === p.diagnosticsSummary
    ) {
      return;
    }
    conflict('checkpoint-already-exists');
  }

  const checkpointId = createWorkerCheckpointId(p.workspaceId, p.threadId, p.turnId);
  tx.run(
    `INSERT INTO worker_turn_checkpoints (
      checkpoint_id,
      workspace_id,
      thread_id,
      turn_id,
      goal_id,
      task_id,
      request_id,
      request_input_hash,
      stage,
      iteration,
      worker_session_id,
      context_digest,
      stop_reason,
      diagnostics_summary,
      replay_instruction,
      created_at,
      updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'preparing', ?, NULL, ?, NULL, ?, 0, ?, ?)`,
    checkpointId,
    p.workspaceId,
    p.threadId,
    p.turnId,
    p.goalId,
    p.taskId,
    p.requestId,
    p.requestInputHash,
    p.iteration,
    p.contextDigest,
    p.diagnosticsSummary,
    p.timestamp,
    p.timestamp
  );
}

function bindCheckpointInTx(
  tx: StorageWriteTx,
  coreTx: StorageReadTx,
  p: BindCheckpointPayload
): void {
  const turnRow = requireTurnParentBindingInTx(tx, p.workspaceId, p.threadId, p.turnId);
  if (turnRow.state !== 'Running') {
    conflict('turn-not-running');
  }
  const existing = readRawWorkerCheckpointInTx(tx, p.workspaceId, p.threadId, p.turnId);
  if (!existing) {
    throw new StorageOperationRefusalError('worker_checkpoint_not_found', {
      owner: 'Execution',
      check: 'checkpoint-exists',
      stage: 'load',
    });
  }
  if (p.requestId !== undefined && p.requestId !== existing.request_id) {
    conflict('checkpoint-identity');
  }
  assertStoredLaunchBindingForTurnInTx(
    tx,
    coreTx,
    p.workspaceId,
    p.threadId,
    p.turnId,
    turnRow,
    p.workerSessionId
  );
  if (existing.worker_session_id !== null && existing.worker_session_id !== p.workerSessionId) {
    conflict('session-immutable');
  }
  const nextIteration = p.iteration ?? existing.iteration;
  if (nextIteration < existing.iteration) {
    conflict('iteration-regression');
  }
  const nextDiagnosticsSummary =
    p.diagnosticsSummary === undefined ? existing.diagnostics_summary : p.diagnosticsSummary;

  if (
    existing.worker_session_id === p.workerSessionId &&
    existing.stage === 'running_worker' &&
    existing.stop_reason === null &&
    nextIteration === existing.iteration &&
    nextDiagnosticsSummary === existing.diagnostics_summary
  ) {
    return;
  }

  tx.run(
    `UPDATE worker_turn_checkpoints
     SET stage = 'running_worker',
         iteration = ?,
         worker_session_id = ?,
         stop_reason = NULL,
         diagnostics_summary = ?,
         updated_at = ?
     WHERE checkpoint_id = ?`,
    nextIteration,
    p.workerSessionId,
    nextDiagnosticsSummary,
    p.timestamp,
    existing.checkpoint_id
  );
}

/**
 * Lists the Turns whose Worker took what was placed for it.
 *
 * The checkpoint names the package once the Worker answered its start. Before 0.2.0 it named the
 * request of a Task there, so for such a Turn, and after a crash around the start, it needs something
 * that came back from the Worker: the end of its work, its transcript, or a call that it made.
 *
 * The Turns of one Thread come with the last one that started first.
 */
export function listTakenContextsInTx(
  tx: StorageReadTx,
  of: { readonly turnId?: string; readonly threadId?: string } = {}
): TakenContext[] {
  const { turnId, threadId } = of;
  const rows = tx.all<
    Pick<TakenContext, 'threadId' | 'turnId' | 'digest'> & { readonly isUnfinished: number }
  >(
    `SELECT t.thread_id AS threadId, t.id AS turnId, c.context_digest AS digest,
       t.status NOT IN ('Completed', 'Failed', 'Cancelled') AS isUnfinished
     FROM control_turns t LEFT JOIN worker_turn_checkpoints c
       ON c.turn_id = t.id AND c.context_digest GLOB 'ctxpkg_sha256_*'
     WHERE ${turnId === undefined ? '' : 't.id = ? AND'}
       ${threadId === undefined ? '' : 't.thread_id = ? AND'} (
       c.turn_id IS NOT NULL
       OR t.status = 'Completed'
       OR EXISTS (SELECT 1 FROM runtime_evidence e WHERE e.turn_id = t.id
         AND e.phase = 'transcript-collection' AND e.outcome = 'succeeded')
       OR EXISTS (SELECT 1 FROM capability_calls a WHERE a.turn_id = t.id
         AND a.package_snapshot_id IS NOT NULL))`,
    ...[turnId, threadId].filter((value) => value !== undefined)
  );
  // Only the identity of the record names the Turn, so all of them are read once, and only when a start is not on record.
  const placed = new Set(
    rows.some(({ digest }) => !digest)
      ? tx
          .all<{ readonly id: string }>(
            `SELECT materialization_record_id AS id FROM workspace_materialization_records
             WHERE materialization_record_id GLOB 'wmr_*_context_*'`
          )
          .map(({ id }) => id.slice(id.lastIndexOf('_context_') + '_context_'.length))
      : []
  );
  return rows
    .map((row) => {
      const stored = tx.get<StoredTurnColumns>(
        `SELECT id, thread_id, status, schema_version, revision, record_json, admission_order
         FROM control_turns WHERE id = ?`,
        row.turnId
      );
      const turn = stored ? decodeStoredTurnRow(stored) : null;
      return {
        ...row,
        wasPlaced: row.digest !== null || placed.has(row.turnId),
        isUnfinished: row.isUnfinished === 1,
        startedAt: turn?.turn.startedAt ?? '',
      };
    })
    .sort((left, right) => {
      const started = compareCodeUnits(right.startedAt, left.startedAt);
      return started !== 0 ? started : compareCodeUnits(right.turnId, left.turnId);
    })
    .map(({ startedAt: _startedAt, ...row }) => row);
}

/** Registered Execution storage operations for `worker_turn_checkpoints`. */
export const workerCheckpointStorageOperations = defineOwnerStorageOperations('Execution', {
  'execution.worker-checkpoint.get': {
    op: 'execution.worker-checkpoint.get',
    kind: 'read',
    families: ['workspace'],
    validateInput: (payload: unknown): GetCheckpointPayload => {
      const obj = assertObject(payload, 'execution.worker-checkpoint.get');
      return {
        caller: parseStorageCaller(obj.caller),
        workspaceId: assertNonEmptyString(obj.workspaceId, 'workspaceId'),
        threadId: assertNonEmptyString(obj.threadId, 'threadId'),
        turnId: assertNonEmptyString(obj.turnId, 'turnId'),
      };
    },
    bindSubject: (p: GetCheckpointPayload) => `workspace:${p.workspaceId}`,
    authorize: (ctx, p: GetCheckpointPayload) =>
      authorizeWorkspaceCaller(ctx, p.workspaceId, p.caller),
    validateOutput: (value: unknown): WorkerCheckpointRecord | null =>
      value as WorkerCheckpointRecord | null,
    handler: (ctx, p: GetCheckpointPayload): WorkerCheckpointRecord | null =>
      readWorkerCheckpointInTx(ctx.tx, p.workspaceId, p.threadId, p.turnId),
  },

  'execution.worker-checkpoint.find-by-turn': {
    op: 'execution.worker-checkpoint.find-by-turn',
    kind: 'read',
    families: ['workspace'],
    validateInput: (payload: unknown): FindCheckpointByTurnPayload => {
      const obj = assertObject(payload, 'execution.worker-checkpoint.find-by-turn');
      return {
        caller: parseStorageCaller(obj.caller),
        workspaceId: assertNonEmptyString(obj.workspaceId, 'workspaceId'),
        turnId: assertNonEmptyString(obj.turnId, 'turnId'),
      };
    },
    bindSubject: (p: FindCheckpointByTurnPayload) => `workspace:${p.workspaceId}`,
    authorize: (ctx, p: FindCheckpointByTurnPayload) =>
      authorizeWorkspaceCaller(ctx, p.workspaceId, p.caller),
    validateOutput: (value: unknown): WorkerCheckpointRecord | null =>
      value as WorkerCheckpointRecord | null,
    handler: (ctx, p: FindCheckpointByTurnPayload): WorkerCheckpointRecord | null => {
      const turnRow = readTurnRow(
        ctx.tx,
        { kind: 'workspace', workspaceId: p.workspaceId },
        p.turnId
      );
      if (!turnRow) return null;
      const rows = ctx.tx.all<WorkerCheckpointRow>(
        `${CHECKPOINT_SELECT_SQL} WHERE workspace_id = ? AND turn_id = ? LIMIT 2`,
        p.workspaceId,
        p.turnId
      );
      if (rows.length !== 1 || rows[0]!.thread_id !== turnRow.turn.threadId) return null;
      return projectCheckpointWithTurn(rows[0]!, turnRow);
    },
  },

  'execution.worker-checkpoint.list-thread': {
    op: 'execution.worker-checkpoint.list-thread',
    kind: 'read',
    families: ['workspace'],
    validateInput: (payload: unknown): ListThreadCheckpointsPayload => {
      const obj = assertObject(payload, 'execution.worker-checkpoint.list-thread');
      return {
        caller: parseStorageCaller(obj.caller),
        workspaceId: assertNonEmptyString(obj.workspaceId, 'workspaceId'),
        threadId: assertNonEmptyString(obj.threadId, 'threadId'),
      };
    },
    bindSubject: (p: ListThreadCheckpointsPayload) => `workspace:${p.workspaceId}`,
    authorize: (ctx, p: ListThreadCheckpointsPayload) =>
      authorizeWorkspaceCaller(ctx, p.workspaceId, p.caller),
    validateOutput: (value: unknown): WorkerCheckpointRecord[] => value as WorkerCheckpointRecord[],
    handler: (ctx, p: ListThreadCheckpointsPayload): WorkerCheckpointRecord[] =>
      ctx.tx
        .all<WorkerCheckpointRow>(
          `${CHECKPOINT_SELECT_SQL} WHERE workspace_id = ? AND thread_id = ?`,
          p.workspaceId,
          p.threadId
        )
        .map((row) => projectCheckpointRowInTx(ctx.tx, row)),
  },

  'execution.worker-checkpoint.list-workspace': {
    op: 'execution.worker-checkpoint.list-workspace',
    kind: 'read',
    families: ['workspace'],
    validateInput: (payload: unknown): ListWorkspaceCheckpointsPayload => {
      const obj = assertObject(payload, 'execution.worker-checkpoint.list-workspace');
      return {
        caller: parseStorageCaller(obj.caller),
        workspaceId: assertNonEmptyString(obj.workspaceId, 'workspaceId'),
      };
    },
    bindSubject: (p: ListWorkspaceCheckpointsPayload) => `workspace:${p.workspaceId}`,
    authorize: (ctx, p: ListWorkspaceCheckpointsPayload) =>
      authorizeWorkspaceCaller(ctx, p.workspaceId, p.caller),
    validateOutput: (value: unknown): WorkerCheckpointRecord[] => value as WorkerCheckpointRecord[],
    handler: (ctx, p: ListWorkspaceCheckpointsPayload): WorkerCheckpointRecord[] =>
      ctx.tx
        .all<WorkerCheckpointRow>(
          `${CHECKPOINT_SELECT_SQL} WHERE workspace_id = ? ORDER BY updated_at ASC, checkpoint_id ASC`,
          p.workspaceId
        )
        .map((row) => projectCheckpointRowInTx(ctx.tx, row)),
  },

  'execution.worker-checkpoint.begin': {
    op: 'execution.worker-checkpoint.begin',
    kind: 'write',
    families: ['workspace'],
    validateInput: (payload: unknown): BeginCheckpointPayload => {
      const obj = assertObject(payload, 'execution.worker-checkpoint.begin');
      assertAllowedKeys(obj, BEGIN_ALLOWED_KEYS, 'begin');
      return {
        caller: parseStorageCaller(obj.caller),
        workspaceId: assertNonEmptyString(obj.workspaceId, 'workspaceId'),
        threadId: assertNonEmptyString(obj.threadId, 'threadId'),
        turnId: assertNonEmptyString(obj.turnId, 'turnId'),
        goalId: assertOptionalNullableString(obj.goalId, 'goalId') ?? null,
        taskId: assertOptionalNullableString(obj.taskId, 'taskId') ?? null,
        requestId: assertNonEmptyString(obj.requestId, 'requestId'),
        requestInputHash: assertNonEmptyString(obj.requestInputHash, 'requestInputHash'),
        iteration:
          obj.iteration === undefined ? 0 : assertNonNegativeInteger(obj.iteration, 'iteration'),
        contextDigest: assertOptionalNullableString(obj.contextDigest, 'contextDigest') ?? null,
        diagnosticsSummary:
          assertOptionalNullableString(obj.diagnosticsSummary, 'diagnosticsSummary') ?? null,
        timestamp: assertNonEmptyString(obj.timestamp, 'timestamp'),
      };
    },
    bindSubject: (p: BeginCheckpointPayload) => `workspace:${p.workspaceId}`,
    authorize: authorizeCoreOnly,
    validateOutput: (value: unknown): WorkerCheckpointRecord => value as WorkerCheckpointRecord,
    answer: {
      requested: (_ctx, p: BeginCheckpointPayload) =>
        createWorkerCheckpointId(p.workspaceId, p.threadId, p.turnId),
      key: (result: WorkerCheckpointRecord) => result.checkpointId,
      project: (tx, p: BeginCheckpointPayload) =>
        requireWorkerCheckpointInTx(tx, p.workspaceId, p.threadId, p.turnId),
    },
    receipt: { mode: 'none' },
    handler: (ctx, p: BeginCheckpointPayload): void => {
      beginCheckpointInTx(ctx.tx, p);
    },
  },

  'execution.worker-checkpoint.bind': {
    op: 'execution.worker-checkpoint.bind',
    kind: 'write',
    families: ['workspace'],
    readsCore: true,
    validateInput: (payload: unknown): BindCheckpointPayload => {
      const obj = assertObject(payload, 'execution.worker-checkpoint.bind');
      assertAllowedKeys(obj, BIND_ALLOWED_KEYS, 'bind');
      return {
        caller: parseStorageCaller(obj.caller),
        workspaceId: assertNonEmptyString(obj.workspaceId, 'workspaceId'),
        threadId: assertNonEmptyString(obj.threadId, 'threadId'),
        turnId: assertNonEmptyString(obj.turnId, 'turnId'),
        workerSessionId: assertNonEmptyString(obj.workerSessionId, 'workerSessionId'),
        ...(obj.requestId !== undefined
          ? { requestId: assertNonEmptyString(obj.requestId, 'requestId') }
          : {}),
        ...(obj.iteration !== undefined
          ? { iteration: assertNonNegativeInteger(obj.iteration, 'iteration') }
          : {}),
        ...(obj.diagnosticsSummary !== undefined
          ? {
              diagnosticsSummary: assertOptionalNullableString(
                obj.diagnosticsSummary,
                'diagnosticsSummary'
              ),
            }
          : {}),
        timestamp: assertNonEmptyString(obj.timestamp, 'timestamp'),
      };
    },
    bindSubject: (p: BindCheckpointPayload) => `workspace:${p.workspaceId}`,
    authorize: authorizeCoreOnly,
    validateOutput: (value: unknown): WorkerCheckpointRecord => value as WorkerCheckpointRecord,
    answer: {
      requested: (_ctx, p: BindCheckpointPayload) =>
        createWorkerCheckpointId(p.workspaceId, p.threadId, p.turnId),
      key: (result: WorkerCheckpointRecord) => result.checkpointId,
      project: (tx, p: BindCheckpointPayload) =>
        requireWorkerCheckpointInTx(tx, p.workspaceId, p.threadId, p.turnId),
    },
    receipt: { mode: 'none' },
    handler: (ctx, p: BindCheckpointPayload): void => {
      if (!ctx.coreTx) {
        throw new StorageOperationRefusalError('recovery_required', {
          owner: 'Execution',
          check: 'bind-core-view',
          stage: 'execute',
        });
      }
      bindCheckpointInTx(ctx.tx, ctx.coreTx, p);
    },
  },

  'execution.worker-checkpoint.record-taken-context': {
    op: 'execution.worker-checkpoint.record-taken-context',
    kind: 'write',
    families: ['workspace'],
    validateInput: (payload: unknown): RecordTakenContextPayload => {
      const obj = assertObject(payload, 'execution.worker-checkpoint.record-taken-context');
      return {
        caller: parseStorageCaller(obj.caller),
        workspaceId: assertNonEmptyString(obj.workspaceId, 'workspaceId'),
        turnId: assertNonEmptyString(obj.turnId, 'turnId'),
        workerSessionId: assertNonEmptyString(obj.workerSessionId, 'workerSessionId'),
        contextDigest: assertNonEmptyString(obj.contextDigest, 'contextDigest'),
      };
    },
    bindSubject: (p: RecordTakenContextPayload) => `workspace:${p.workspaceId}`,
    authorize: authorizeCoreOnly,
    validateOutput: (value: unknown) => value as { readonly ok: true },
    answer: ANSWERS_NO_RECORD,
    receipt: { mode: 'none' },
    // It stays true whatever became of the Turn since then.
    handler: ({ tx }, p: RecordTakenContextPayload) => {
      const { changes } = tx.run(
        `UPDATE worker_turn_checkpoints SET context_digest = ?
         WHERE workspace_id = ? AND turn_id = ? AND worker_session_id = ?`,
        p.contextDigest,
        p.workspaceId,
        p.turnId,
        p.workerSessionId
      );
      if (changes !== 1) conflict('checkpoint-identity');
      return { ok: true as const };
    },
  },

  'execution.worker-checkpoint.find-taken-context': {
    op: 'execution.worker-checkpoint.find-taken-context',
    kind: 'read',
    families: ['workspace'],
    validateInput: (payload: unknown): FindCheckpointByTurnPayload => {
      const obj = assertObject(payload, 'execution.worker-checkpoint.find-taken-context');
      return {
        caller: parseStorageCaller(obj.caller),
        workspaceId: assertNonEmptyString(obj.workspaceId, 'workspaceId'),
        turnId: assertNonEmptyString(obj.turnId, 'turnId'),
      };
    },
    bindSubject: (p: FindCheckpointByTurnPayload) => `workspace:${p.workspaceId}`,
    authorize: (ctx, p: FindCheckpointByTurnPayload) =>
      authorizeWorkspaceCaller(ctx, p.workspaceId, p.caller),
    validateOutput: (value: unknown): TakenContext | null => value as TakenContext | null,
    handler: ({ tx }, p: FindCheckpointByTurnPayload): TakenContext | null =>
      listTakenContextsInTx(tx, { turnId: p.turnId })[0] ?? null,
  },

  'execution.worker-checkpoint.list-taken-contexts': {
    op: 'execution.worker-checkpoint.list-taken-contexts',
    kind: 'read',
    families: ['workspace'],
    validateInput: (payload: unknown): ListThreadCheckpointsPayload => {
      const obj = assertObject(payload, 'execution.worker-checkpoint.list-taken-contexts');
      return {
        caller: parseStorageCaller(obj.caller),
        workspaceId: assertNonEmptyString(obj.workspaceId, 'workspaceId'),
        threadId: assertNonEmptyString(obj.threadId, 'threadId'),
      };
    },
    bindSubject: (p: ListThreadCheckpointsPayload) => `workspace:${p.workspaceId}`,
    authorize: (ctx, p: ListThreadCheckpointsPayload) =>
      authorizeWorkspaceCaller(ctx, p.workspaceId, p.caller),
    validateOutput: (value: unknown): TakenContext[] => value as TakenContext[],
    handler: ({ tx }, { threadId }: ListThreadCheckpointsPayload): TakenContext[] =>
      listTakenContextsInTx(tx, { threadId }),
  },

  'execution.worker-recovery.list-workspace': {
    op: 'execution.worker-recovery.list-workspace',
    kind: 'read',
    families: ['workspace'],
    readsCore: true,
    validateInput: (payload: unknown): ListWorkspaceCheckpointsPayload => {
      const obj = assertObject(payload, 'execution.worker-recovery.list-workspace');
      return {
        caller: parseStorageCaller(obj.caller),
        workspaceId: assertNonEmptyString(obj.workspaceId, 'workspaceId'),
      };
    },
    bindSubject: (p: ListWorkspaceCheckpointsPayload) => `workspace:${p.workspaceId}`,
    authorize: (ctx, p: ListWorkspaceCheckpointsPayload) =>
      authorizeLiveWorkspaceCaller(ctx, p.workspaceId, p.caller),
    validateOutput: (value: unknown): WorkerCheckpointRecoveryEntry[] =>
      value as WorkerCheckpointRecoveryEntry[],
    handler: (ctx, p: ListWorkspaceCheckpointsPayload): WorkerCheckpointRecoveryEntry[] => {
      if (!ctx.coreTx) {
        throw new StorageOperationRefusalError('recovery_required', {
          owner: 'Execution',
          check: 'recovery-list-core-view',
          stage: 'read',
        });
      }
      const owner = { kind: 'workspace' as const, workspaceId: p.workspaceId };
      const rows = ctx.tx.all<WorkerCheckpointRow>(
        `${CHECKPOINT_SELECT_SQL} WHERE workspace_id = ? ORDER BY updated_at ASC, checkpoint_id ASC`,
        p.workspaceId
      );
      const entries: WorkerCheckpointRecoveryEntry[] = [];
      for (const row of rows) {
        const threadRow = readThreadRow(ctx.tx, owner, row.thread_id);
        if (!threadRow || !mayReadThreadRecord(threadRow.thread, p.caller)) continue;
        const turnRow = readTurnRow(ctx.tx, owner, row.turn_id);
        if (
          !turnRow ||
          turnRow.turn.id !== row.turn_id ||
          turnRow.turn.threadId !== row.thread_id
        ) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Execution',
            check: 'checkpoint-turn-lineage',
            stage: 'read',
          });
        }
        const eligibility = evaluateInterruptedWorkerRetryInTx(ctx.tx, ctx.coreTx, row, turnRow);
        if (eligibility !== 'eligible' && eligibility !== 'inspect-only') continue;
        const checkpoint = projectCheckpointWithTurn(row, turnRow);
        entries.push({
          checkpoint,
          retryEligible: eligibility === 'eligible',
        });
      }
      return entries;
    },
  },

  'execution.worker-recovery.retry': {
    op: 'execution.worker-recovery.retry',
    kind: 'write',
    families: ['workspace'],
    readsCore: true,
    validateInput: (payload: unknown): RetryWorkerCheckpointPayload => {
      const obj = assertObject(payload, 'execution.worker-recovery.retry');
      assertAllowedKeys(obj, RETRY_ALLOWED_KEYS, 'retry');
      const closeoutParsed = WorkerRecoveryCloseoutProofSchema.safeParse(obj.backendCloseout);
      if (!closeoutParsed.success) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Execution',
          check: 'backendCloseout',
          stage: 'validate',
        });
      }
      return {
        caller: parseStorageCaller(obj.caller),
        workspaceId: assertNonEmptyString(obj.workspaceId, 'workspaceId'),
        threadId: assertNonEmptyString(obj.threadId, 'threadId'),
        turnId: assertNonEmptyString(obj.turnId, 'turnId'),
        requestId: assertNonEmptyString(obj.requestId, 'requestId'),
        timestamp: assertNonEmptyString(obj.timestamp, 'timestamp'),
        backendCloseout: closeoutParsed.data,
      };
    },
    bindSubject: (p: RetryWorkerCheckpointPayload) => `workspace:${p.workspaceId}`,
    authorize: (ctx, p: RetryWorkerCheckpointPayload) => {
      if (p.caller.kind !== 'user') {
        return { allowed: false, refusal: WORKSPACE_ACCESS_DENIED.code };
      }
      return authorizeLiveWorkspaceCaller(ctx, p.workspaceId, p.caller);
    },
    validateOutput: (value: unknown): RetryInterruptedWorkerCheckpointResponse =>
      value as RetryInterruptedWorkerCheckpointResponse,
    answer: {
      requested: (_ctx, p: RetryWorkerCheckpointPayload) => p.turnId,
      key: (result: RetryInterruptedWorkerCheckpointResponse) => result.turnId,
      project: (tx, p: RetryWorkerCheckpointPayload): RetryInterruptedWorkerCheckpointResponse => {
        const turnRow = readTurnRow(
          tx,
          { kind: 'workspace', workspaceId: p.workspaceId },
          p.turnId
        );
        if (
          !turnRow ||
          turnRow.turn.threadId !== p.threadId ||
          turnRow.turn.status !== 'interrupted'
        ) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Execution',
            check: 'retry-turn-interrupted',
            stage: 'project',
          });
        }
        return {
          outcome: 'released_for_retry',
          turnId: p.turnId,
        };
      },
    },
    receipt: {
      mode: 'required',
      commandName: 'worker.recovery.retry',
      keyFromInput: (p: RetryWorkerCheckpointPayload) => ({
        requestId: p.requestId,
        scope: {
          actorId: p.caller.kind === 'user' ? p.caller.userId : 'core',
          workspaceId: p.workspaceId,
          threadId: p.threadId,
          turnId: p.turnId,
        },
        semanticInput: {},
        responseKind: 'turn',
        responseId: p.turnId,
      }),
      authorizeReplay: (ctx, p: RetryWorkerCheckpointPayload) => {
        if (p.caller.kind !== 'user') {
          return { allowed: false, refusal: WORKSPACE_ACCESS_DENIED.code };
        }
        const decision = authorizeLiveWorkspaceCaller(ctx, p.workspaceId, p.caller);
        if (!decision.allowed) return decision;
        const threadRow = readThreadRow(
          ctx.tx,
          { kind: 'workspace', workspaceId: p.workspaceId },
          p.threadId
        );
        if (!threadRow || !mayReadThreadRecord(threadRow.thread, p.caller)) {
          return { allowed: false, refusal: 'not_found' };
        }
        return decision;
      },
      checkPriorEffectOnMiss: (tx, p: RetryWorkerCheckpointPayload) =>
        findEarlierRetryReleaseInTx(tx, p),
    },
    handler: (ctx, p: RetryWorkerCheckpointPayload, grant): void => {
      const caller = grant as Extract<StorageCaller, { readonly kind: 'user' }>;
      if (!ctx.coreTx) {
        throw new StorageOperationRefusalError('recovery_required', {
          owner: 'Execution',
          check: 'retry-core-view',
          stage: 'execute',
        });
      }
      const owner = { kind: 'workspace' as const, workspaceId: p.workspaceId };
      const threadRow = readThreadRow(ctx.tx, owner, p.threadId);
      if (!threadRow || !mayReadThreadRecord(threadRow.thread, caller)) {
        throw new StorageOperationRefusalError('not_found', {
          owner: 'Execution',
          check: 'retry-thread-visibility',
          stage: 'load',
        });
      }
      const turnRow = readTurnRow(ctx.tx, owner, p.turnId);
      const existing = readRawWorkerCheckpointInTx(ctx.tx, p.workspaceId, p.threadId, p.turnId);
      if (
        !turnRow ||
        turnRow.turn.id !== p.turnId ||
        turnRow.turn.threadId !== p.threadId ||
        !existing
      ) {
        throw new StorageOperationRefusalError('recovery_required', {
          owner: 'Execution',
          check: 'retry-checkpoint-lineage',
          stage: 'load',
        });
      }
      const eligibility = evaluateInterruptedWorkerRetryInTx(
        ctx.tx,
        ctx.coreTx,
        existing,
        turnRow,
        p.backendCloseout
      );
      if (eligibility === 'reconnect-pending') {
        throw new StorageOperationRefusalError('worker_reconnect_pending', {
          owner: 'Execution',
          check: 'retry-reconnect-pending',
          stage: 'execute',
        });
      }
      if (eligibility === 'stale') {
        throw new StorageOperationRefusalError('worker_recovery_stale', {
          owner: 'Execution',
          check: 'retry-stale',
          stage: 'execute',
        });
      }
      if (eligibility !== 'eligible') {
        throw new StorageOperationRefusalError('recovery_required', {
          owner: 'Execution',
          check: `retry-${eligibility}`,
          stage: 'execute',
        });
      }
      ctx.tx.run(
        `UPDATE worker_turn_checkpoints
         SET diagnostics_summary = ?,
             updated_at = ?
         WHERE checkpoint_id = ?`,
        encodeRetryReleasedDiagnostics(p.requestId, caller.userId),
        p.timestamp,
        existing.checkpoint_id
      );
      const at = new Date(p.timestamp);
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          workspaceId: p.workspaceId,
          threadId: p.threadId,
          turnId: p.turnId,
          requestId: p.requestId,
          actor: { kind: 'user', id: caller.userId },
          launchId: existing.worker_session_id,
          category: 'command',
          action: RETRY_RELEASED_AUDIT_ACTION,
          resource: existing.checkpoint_id,
          outcome: 'succeeded',
          summary: RETRY_RELEASED_DIAGNOSTICS_SUMMARY,
          now: at,
          occurredAt: at,
        })
      );
    },
  },
});

export const workerCheckpointStorageOps = {
  get: workerCheckpointStorageOperations.ops['execution.worker-checkpoint.get'],
  findByTurn: workerCheckpointStorageOperations.ops['execution.worker-checkpoint.find-by-turn'],
  listThread: workerCheckpointStorageOperations.ops['execution.worker-checkpoint.list-thread'],
  listWorkspace:
    workerCheckpointStorageOperations.ops['execution.worker-checkpoint.list-workspace'],
  begin: workerCheckpointStorageOperations.ops['execution.worker-checkpoint.begin'],
  bind: workerCheckpointStorageOperations.ops['execution.worker-checkpoint.bind'],
  recordTakenContext:
    workerCheckpointStorageOperations.ops['execution.worker-checkpoint.record-taken-context'],
  findTakenContext:
    workerCheckpointStorageOperations.ops['execution.worker-checkpoint.find-taken-context'],
  listTakenContexts:
    workerCheckpointStorageOperations.ops['execution.worker-checkpoint.list-taken-contexts'],
  listWorkspaceRecovery:
    workerCheckpointStorageOperations.ops['execution.worker-recovery.list-workspace'],
  retry: workerCheckpointStorageOperations.ops['execution.worker-recovery.retry'],
} as const;

/** Reads one worker checkpoint off-Main through the shared storage worker. */
export async function getWorkerCheckpointOffMain(
  dataRoot: string,
  workspaceId: string,
  threadId: string,
  turnId: string,
  caller: StorageCaller = CORE_CALLER
): Promise<WorkerCheckpointRecord | null> {
  const target = await workspaceTarget(dataRoot, workspaceId, { access: 'read' });
  return getCoreStorageClient(dataRoot).read(target, workerCheckpointStorageOps.get, {
    caller,
    workspaceId,
    threadId,
    turnId,
  });
}

/** Locates a single worker checkpoint by Turn id off-Main (backs `readers.recoveryCheckpoint`). */
export async function findWorkerCheckpointByTurnOffMain(
  dataRoot: string,
  workspaceId: string,
  turnId: string,
  caller: StorageCaller = CORE_CALLER
): Promise<WorkerCheckpointRecord | null> {
  const target = await workspaceTarget(dataRoot, workspaceId, { access: 'read' });
  return getCoreStorageClient(dataRoot).read(target, workerCheckpointStorageOps.findByTurn, {
    caller,
    workspaceId,
    turnId,
  });
}

/** Lists worker checkpoints for one Thread off-Main through the shared storage worker. */
export async function listThreadWorkerCheckpointsOffMain(
  dataRoot: string,
  workspaceId: string,
  threadId: string,
  caller: StorageCaller = CORE_CALLER
): Promise<WorkerCheckpointRecord[]> {
  const target = await workspaceTarget(dataRoot, workspaceId, { access: 'read' });
  return getCoreStorageClient(dataRoot).read(target, workerCheckpointStorageOps.listThread, {
    caller,
    workspaceId,
    threadId,
  });
}

/** Lists all worker checkpoints for one Workspace in stable export order off-Main. */
export async function listExportableWorkerCheckpointsOffMain(
  dataRoot: string,
  workspaceId: string,
  caller: StorageCaller = CORE_CALLER
): Promise<WorkerCheckpointRecord[]> {
  const target = await workspaceTarget(dataRoot, workspaceId, { access: 'read' });
  return getCoreStorageClient(dataRoot).read(target, workerCheckpointStorageOps.listWorkspace, {
    caller,
    workspaceId,
  });
}

/** Begins checkpoint preparation for a live Turn off-Main. */
export async function beginWorkerCheckpointOffMain(
  dataRoot: string,
  input: Omit<BeginCheckpointPayload, 'caller'>
): Promise<WorkerCheckpointRecord> {
  const target = await workspaceTarget(dataRoot, input.workspaceId, { access: 'write' });
  const { value } = await getCoreStorageClient(dataRoot).write(
    target,
    workerCheckpointStorageOps.begin,
    { caller: CORE_CALLER, ...input }
  );
  return value;
}

/** Binds an existing checkpoint to the Turn's stored launch/session off-Main. */
export async function bindWorkerCheckpointOffMain(
  dataRoot: string,
  input: Omit<BindCheckpointPayload, 'caller'>
): Promise<WorkerCheckpointRecord> {
  const target = await workspaceTarget(dataRoot, input.workspaceId, { access: 'write' });
  const { value } = await getCoreStorageClient(dataRoot).write(
    target,
    workerCheckpointStorageOps.bind,
    { caller: CORE_CALLER, ...input }
  );
  return value;
}

/** Records the Context Package that a Worker started with, once that Worker answered its start. */
export async function recordTakenContextOffMain(
  dataRoot: string,
  input: Omit<RecordTakenContextPayload, 'caller'>
): Promise<void> {
  const target = await workspaceTarget(dataRoot, input.workspaceId, { access: 'write' });
  await getCoreStorageClient(dataRoot).write(
    target,
    workerCheckpointStorageOps.recordTakenContext,
    { caller: CORE_CALLER, ...input }
  );
}

/** Tells whether the Worker of one Turn took what was placed for it. Null when nothing shows it. */
export async function findTakenContextOffMain(
  dataRoot: string,
  { workspaceId, turnId }: { readonly workspaceId: string; readonly turnId: string },
  signal?: AbortSignal
): Promise<TakenContext | null> {
  const target = await workspaceTarget(dataRoot, workspaceId, { access: 'read', signal });
  return getCoreStorageClient(dataRoot).read(
    target,
    workerCheckpointStorageOps.findTakenContext,
    { caller: CORE_CALLER, workspaceId, turnId },
    signal ? { signal } : undefined
  );
}

/** Lists the Turns of one Thread whose Worker took what was placed for it, the last one first. */
export async function listTakenContextsOffMain(
  dataRoot: string,
  { workspaceId, threadId }: { readonly workspaceId: string; readonly threadId: string },
  signal?: AbortSignal
): Promise<TakenContext[]> {
  const target = await workspaceTarget(dataRoot, workspaceId, { access: 'read', signal });
  return getCoreStorageClient(dataRoot).read(
    target,
    workerCheckpointStorageOps.listTakenContexts,
    { caller: CORE_CALLER, workspaceId, threadId },
    signal ? { signal } : undefined
  );
}

/**
 * Lists authoritatively interrupted worker checkpoints whose scheduler and backend closeout are
 * complete in one Workspace off-Main.
 */
export async function listWorkspaceWorkerRecoveryOffMain(
  dataRoot: string,
  workspaceId: string,
  caller: StorageCaller,
  signal?: AbortSignal
): Promise<WorkerCheckpointRecoveryEntry[]> {
  const target = await workspaceTarget(dataRoot, workspaceId, { access: 'read', signal });
  const candidates = await getCoreStorageClient(dataRoot).read(
    target,
    workerCheckpointStorageOps.listWorkspaceRecovery,
    { caller, workspaceId },
    signal ? { signal } : undefined
  );
  if (candidates.length === 0) return [];
  const proofs = await readWorkerRecoveryCloseoutOffMain(
    dataRoot,
    {
      workspaceId,
      candidates: candidates.map(({ checkpoint }) => ({
        threadId: checkpoint.threadId,
        turnId: checkpoint.turnId,
      })),
    },
    signal ? { signal } : undefined
  );
  return candidates.filter(({ checkpoint }) => {
    const proof = proofs[checkpoint.turnId];
    return (
      proof?.status === 'closed-clean' &&
      checkpoint.workerSessionId !== null &&
      proof.launchId === checkpoint.workerSessionId
    );
  });
}

/** Releases one authoritatively interrupted worker attempt for a later fresh start off-Main. */
export async function retryInterruptedWorkerCheckpointOffMain(
  dataRoot: string,
  input: Omit<RetryWorkerCheckpointPayload, 'backendCloseout'>,
  signal?: AbortSignal
): Promise<RetryInterruptedWorkerCheckpointResponse> {
  const target = await workspaceTarget(dataRoot, input.workspaceId, { access: 'write', signal });
  const client = getCoreStorageClient(dataRoot);
  const replayed = await client.findReplay(
    target,
    workerCheckpointStorageOps.retry,
    { ...input, backendCloseout: { status: 'recovery-required' } },
    signal ? { signal } : undefined
  );
  if (replayed !== null) {
    return replayed.value;
  }
  const proofs = await readWorkerRecoveryCloseoutOffMain(
    dataRoot,
    {
      workspaceId: input.workspaceId,
      candidates: [{ threadId: input.threadId, turnId: input.turnId }],
      now: input.timestamp,
    },
    signal ? { signal } : undefined
  );
  const backendCloseout: WorkerRecoveryCloseoutProof = proofs[input.turnId] ?? {
    status: 'recovery-required',
  };
  const { value } = await client.write(
    target,
    workerCheckpointStorageOps.retry,
    { ...input, backendCloseout },
    signal ? { signal } : undefined
  );
  return value;
}
