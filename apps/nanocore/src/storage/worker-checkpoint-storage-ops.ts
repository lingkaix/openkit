import { isDeepStrictEqual } from 'node:util';
import {
  type ActorRef,
  ActorRefSchema,
  type StopReason,
  StopReasonSchema,
} from '@openkit/protocol';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { readTurnRow } from '../runtime/history-records.js';
import {
  isTerminalWorkerTurnStage,
  turnStatusForCanonicalWorkerStopReason,
  WORKER_TURN_STAGES,
  type WorkerTurnStage,
  workerTurnStageForStopReason,
} from '../runtime/worker-stage.js';
import { getCoreStorageClient } from './core-write-entry.js';
import {
  ANSWERS_NO_RECORD,
  defineOwnerStorageOperations,
  type StorageAuthorityDecision,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteTx,
} from './core-write-operation-table.js';
import {
  authorizeWorkspaceCaller,
  CORE_CALLER,
  parseStorageCaller,
  type StorageCaller,
} from './storage-caller.js';
import { workspaceTarget } from './workspace-target.js';

/** Stored worker checkpoint record. */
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
  /** Recovery stage recorded for the worker turn. */
  readonly stage: WorkerTurnStage;
  /** Worker iteration count at the checkpoint. */
  readonly iteration: number;
  /** Optional host worker session id. */
  readonly workerSessionId: string | null;
  /** Optional context package digest used by the worker. */
  readonly contextDigest: string | null;
  /** Optional terminal stop reason when known. */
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

interface UpsertCheckpointPayload {
  readonly caller: StorageCaller;
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly goalId: string | null;
  readonly taskId: string | null;
  readonly requestId: string;
  readonly requestInputHash: string;
  readonly stage: WorkerTurnStage;
  readonly iteration: number;
  readonly workerSessionId: string | null;
  readonly contextDigest: string | null;
  readonly stopReason: StopReason | null;
  readonly diagnosticsSummary: string | null;
  readonly timestamp: string;
}

interface UpdateCheckpointPayload {
  readonly caller: StorageCaller;
  readonly authorityActor: ActorRef;
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly stage?: WorkerTurnStage | undefined;
  readonly iteration?: number | undefined;
  readonly workerSessionId?: string | null | undefined;
  readonly contextDigest?: string | null | undefined;
  readonly stopReason?: StopReason | null | undefined;
  readonly diagnosticsSummary?: string | null | undefined;
  readonly timestamp: string;
}

interface ClearCheckpointPayload {
  readonly caller: StorageCaller;
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
}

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

function mapWorkerCheckpointRow(row: WorkerCheckpointRow): WorkerCheckpointRecord {
  const stage = WORKER_TURN_STAGES.find((candidate) => candidate === row.stage);
  if (stage === undefined) {
    throw new Error('Worker checkpoint stage is unsupported.');
  }
  return {
    checkpointId: row.checkpoint_id,
    workspaceId: row.workspace_id,
    threadId: row.thread_id,
    turnId: row.turn_id,
    goalId: row.goal_id,
    taskId: row.task_id,
    requestId: row.request_id,
    requestInputHash: row.request_input_hash,
    stage,
    iteration: row.iteration,
    workerSessionId: row.worker_session_id,
    contextDigest: row.context_digest,
    stopReason: row.stop_reason,
    diagnosticsSummary: row.diagnostics_summary,
    replayInstruction: false,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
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

function assertStage(value: unknown, check: string): WorkerTurnStage {
  if (typeof value !== 'string') invalid(check);
  const matched = WORKER_TURN_STAGES.find((candidate) => candidate === value);
  if (!matched) invalid(check);
  return matched;
}

function assertOptionalStopReason(value: unknown, check: string): StopReason | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const parsed = StopReasonSchema.safeParse(value);
  if (!parsed.success) invalid(check);
  return parsed.data;
}

function stageRank(stage: WorkerTurnStage): number {
  if (stage === 'preparing') return 0;
  if (stage === 'running_worker') return 1;
  return 2;
}

function conflict(check: string): never {
  throw new StorageOperationRefusalError('worker_checkpoint_conflict', {
    owner: 'Execution',
    check,
    stage: 'execute',
  });
}

/** Enforces that terminal stages carry a matching stopReason and non-terminal stages carry null. */
function assertStageStopReasonConsistent(
  stage: WorkerTurnStage,
  stopReason: StopReason | null
): void {
  if (isTerminalWorkerTurnStage(stage)) {
    if (stopReason === null || workerTurnStageForStopReason(stopReason) !== stage) {
      conflict('stage-stop-reason');
    }
    return;
  }
  if (stopReason !== null) {
    conflict('non-terminal-stop-reason');
  }
}

/** Binds a checkpoint write to the stored Turn's actual parent Thread in this Workspace (RG-A6). */
function requireTurnParentBindingInTx(
  tx: StorageReadTx,
  workspaceId: string,
  threadId: string,
  turnId: string
) {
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

function authorizeCoreOnly(
  _ctx: StorageReadContext,
  payload: { readonly caller: StorageCaller }
): StorageAuthorityDecision<StorageCaller> {
  return payload.caller.kind === 'core'
    ? { allowed: true, grant: CORE_CALLER }
    : { allowed: false, refusal: 'forbidden' };
}

/** Reads one worker checkpoint inside an active Workspace storage transaction. */
export function readWorkerCheckpointInTx(
  tx: StorageReadTx,
  workspaceId: string,
  threadId: string,
  turnId: string
): WorkerCheckpointRecord | null {
  const row = tx.get<WorkerCheckpointRow>(
    `${CHECKPOINT_SELECT_SQL} WHERE workspace_id = ? AND thread_id = ? AND turn_id = ?`,
    workspaceId,
    threadId,
    turnId
  );
  return row ? mapWorkerCheckpointRow(row) : null;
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

/** Acknowledges an identical terminal write after collection already removed the checkpoint row. */
function acknowledgeCollectedCheckpointInTx(
  tx: StorageReadTx,
  input: UpdateCheckpointPayload
): WorkerCheckpointRecord | null {
  const stage = input.stage;
  const stopReason = input.stopReason ?? null;
  if (!stage || !stopReason || !isTerminalWorkerTurnStage(stage)) return null;
  if (workerTurnStageForStopReason(stopReason) !== stage) return null;
  if (input.iteration !== undefined && input.iteration !== 0) return null;

  const turnRow = readTurnRow(
    tx,
    { kind: 'workspace', workspaceId: input.workspaceId },
    input.turnId
  );
  if (!turnRow) return null;
  const turn = turnRow.turn;
  if (
    turn.id !== input.turnId ||
    turn.threadId !== input.threadId ||
    !isDeepStrictEqual(turn.triggerActor, input.authorityActor) ||
    turn.status !== turnStatusForCanonicalWorkerStopReason(stopReason) ||
    !turn.completedAt
  ) {
    return null;
  }

  const checkpointId = createWorkerCheckpointId(input.workspaceId, input.threadId, input.turnId);
  const evidence = tx.get<{
    readonly workspace_id: string;
    readonly thread_id: string | null;
    readonly turn_id: string | null;
    readonly goal_id: string | null;
    readonly task_id: string | null;
    readonly launch_id: string | null;
    readonly phase: string;
    readonly summary: string;
    readonly stop_reason: string | null;
  }>(
    `SELECT workspace_id, thread_id, turn_id, goal_id, task_id, launch_id, phase, summary, stop_reason
     FROM runtime_evidence
     WHERE runtime_evidence_id = ?`,
    `ev_ckpt_${checkpointId}`
  );
  if (
    !evidence ||
    evidence.phase !== 'checkpoint' ||
    evidence.workspace_id !== input.workspaceId ||
    evidence.thread_id !== input.threadId ||
    evidence.turn_id !== input.turnId ||
    evidence.goal_id !== null ||
    evidence.task_id !== null ||
    evidence.summary !== `Worker checkpoint terminal: ${stage}.` ||
    evidence.stop_reason !== stopReason
  ) {
    return null;
  }
  if (input.workerSessionId !== undefined && input.workerSessionId !== evidence.launch_id) {
    return null;
  }

  const receipt = tx.get<{
    readonly request_id: string;
    readonly input_hash: string;
    readonly scope_json: string;
    readonly expires_at: string;
  }>(
    `SELECT request_id, input_hash, scope_json, expires_at
     FROM idempotency_requests
     WHERE command = 'task.start' AND response_kind = 'turn' AND response_id = ?
     LIMIT 2`,
    input.turnId
  );
  if (
    !receipt ||
    !(typeof receipt.expires_at === 'string' && receipt.expires_at > input.timestamp)
  ) {
    return null;
  }
  let scope: { actorId?: unknown; workspaceId?: unknown; threadId?: unknown };
  try {
    const parsed = JSON.parse(receipt.scope_json) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    scope = parsed as { actorId?: unknown; workspaceId?: unknown; threadId?: unknown };
  } catch {
    return null;
  }
  if (
    scope.actorId !== input.authorityActor.id ||
    scope.workspaceId !== input.workspaceId ||
    scope.threadId !== input.threadId ||
    receipt.request_id.length === 0 ||
    receipt.input_hash.length === 0
  ) {
    return null;
  }

  return {
    checkpointId,
    workspaceId: input.workspaceId,
    threadId: input.threadId,
    turnId: input.turnId,
    goalId: null,
    taskId: null,
    requestId: receipt.request_id,
    requestInputHash: receipt.input_hash,
    stage,
    iteration: 0,
    workerSessionId: evidence.launch_id,
    contextDigest: input.contextDigest ?? null,
    stopReason,
    diagnosticsSummary: input.diagnosticsSummary ?? null,
    replayInstruction: false,
    createdAt: turn.startedAt ?? turn.completedAt,
    updatedAt: turn.completedAt,
  };
}

function projectUpdatedCheckpointInTx(
  tx: StorageReadTx,
  input: UpdateCheckpointPayload
): WorkerCheckpointRecord {
  const current = readWorkerCheckpointInTx(tx, input.workspaceId, input.threadId, input.turnId);
  if (current) return current;
  const collected = acknowledgeCollectedCheckpointInTx(tx, input);
  if (collected) return collected;
  throw new StorageOperationRefusalError('worker_checkpoint_not_found', {
    owner: 'Execution',
    check: 'checkpoint-project',
    stage: 'project',
  });
}

function upsertCheckpointInTx(tx: StorageWriteTx, p: UpsertCheckpointPayload): void {
  assertStageStopReasonConsistent(p.stage, p.stopReason);
  requireTurnParentBindingInTx(tx, p.workspaceId, p.threadId, p.turnId);

  const existing = readWorkerCheckpointInTx(tx, p.workspaceId, p.threadId, p.turnId);
  if (existing) {
    if (
      existing.requestId !== p.requestId ||
      existing.requestInputHash !== p.requestInputHash ||
      existing.goalId !== p.goalId ||
      existing.taskId !== p.taskId
    ) {
      conflict('checkpoint-identity');
    }
    const candidate: WorkerCheckpointRecord = {
      ...existing,
      stage: p.stage,
      iteration: p.iteration,
      workerSessionId: p.workerSessionId,
      contextDigest: p.contextDigest,
      stopReason: p.stopReason,
      diagnosticsSummary: p.diagnosticsSummary,
    };
    if (isTerminalWorkerTurnStage(existing.stage)) {
      if (!isDeepStrictEqual(existing, candidate)) {
        conflict('terminal-immutable');
      }
      return;
    }
    if (isTerminalWorkerTurnStage(p.stage)) {
      conflict('terminal-via-update-only');
    }
    if (stageRank(p.stage) < stageRank(existing.stage) || p.iteration < existing.iteration) {
      conflict('stage-regression');
    }
    if (existing.workerSessionId !== null && p.workerSessionId !== existing.workerSessionId) {
      conflict('session-immutable');
    }
    if (isDeepStrictEqual(existing, candidate)) {
      return;
    }
    tx.run(
      `UPDATE worker_turn_checkpoints
       SET stage = ?,
           iteration = ?,
           worker_session_id = ?,
           context_digest = ?,
           stop_reason = ?,
           diagnostics_summary = ?,
           updated_at = ?
       WHERE checkpoint_id = ?`,
      p.stage,
      p.iteration,
      p.workerSessionId,
      p.contextDigest,
      p.stopReason,
      p.diagnosticsSummary,
      p.timestamp,
      existing.checkpointId
    );
    return;
  }

  if (isTerminalWorkerTurnStage(p.stage)) {
    conflict('terminal-via-update-only');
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
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
    checkpointId,
    p.workspaceId,
    p.threadId,
    p.turnId,
    p.goalId,
    p.taskId,
    p.requestId,
    p.requestInputHash,
    p.stage,
    p.iteration,
    p.workerSessionId,
    p.contextDigest,
    p.stopReason,
    p.diagnosticsSummary,
    p.timestamp,
    p.timestamp
  );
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
      return mapWorkerCheckpointRow(rows[0]!);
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
        .map(mapWorkerCheckpointRow),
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
        .map(mapWorkerCheckpointRow),
  },

  'execution.worker-checkpoint.upsert': {
    op: 'execution.worker-checkpoint.upsert',
    kind: 'write',
    families: ['workspace'],
    validateInput: (payload: unknown): UpsertCheckpointPayload => {
      const obj = assertObject(payload, 'execution.worker-checkpoint.upsert');
      if (
        typeof obj.iteration !== 'number' ||
        !Number.isInteger(obj.iteration) ||
        obj.iteration < 0
      ) {
        invalid('iteration');
      }
      return {
        caller: parseStorageCaller(obj.caller),
        workspaceId: assertNonEmptyString(obj.workspaceId, 'workspaceId'),
        threadId: assertNonEmptyString(obj.threadId, 'threadId'),
        turnId: assertNonEmptyString(obj.turnId, 'turnId'),
        goalId: assertOptionalNullableString(obj.goalId, 'goalId') ?? null,
        taskId: assertOptionalNullableString(obj.taskId, 'taskId') ?? null,
        requestId: assertNonEmptyString(obj.requestId, 'requestId'),
        requestInputHash: assertNonEmptyString(obj.requestInputHash, 'requestInputHash'),
        stage: assertStage(obj.stage, 'stage'),
        iteration: obj.iteration,
        workerSessionId:
          assertOptionalNullableString(obj.workerSessionId, 'workerSessionId') ?? null,
        contextDigest: assertOptionalNullableString(obj.contextDigest, 'contextDigest') ?? null,
        stopReason: assertOptionalStopReason(obj.stopReason, 'stopReason') ?? null,
        diagnosticsSummary:
          assertOptionalNullableString(obj.diagnosticsSummary, 'diagnosticsSummary') ?? null,
        timestamp: assertNonEmptyString(obj.timestamp, 'timestamp'),
      };
    },
    bindSubject: (p: UpsertCheckpointPayload) => `workspace:${p.workspaceId}`,
    authorize: authorizeCoreOnly,
    validateOutput: (value: unknown): WorkerCheckpointRecord => value as WorkerCheckpointRecord,
    answer: {
      requested: (_ctx, p: UpsertCheckpointPayload) =>
        createWorkerCheckpointId(p.workspaceId, p.threadId, p.turnId),
      key: (result: WorkerCheckpointRecord) => result.checkpointId,
      project: (tx, p: UpsertCheckpointPayload) =>
        requireWorkerCheckpointInTx(tx, p.workspaceId, p.threadId, p.turnId),
    },
    receipt: { mode: 'none' },
    handler: (ctx, p: UpsertCheckpointPayload): void => {
      upsertCheckpointInTx(ctx.tx, p);
    },
  },

  'execution.worker-checkpoint.update': {
    op: 'execution.worker-checkpoint.update',
    kind: 'write',
    families: ['workspace'],
    validateInput: (payload: unknown): UpdateCheckpointPayload => {
      const obj = assertObject(payload, 'execution.worker-checkpoint.update');
      const actor = ActorRefSchema.safeParse(obj.authorityActor);
      if (!actor.success) invalid('authorityActor');
      if (
        obj.iteration !== undefined &&
        (typeof obj.iteration !== 'number' || !Number.isInteger(obj.iteration) || obj.iteration < 0)
      ) {
        invalid('iteration');
      }
      return {
        caller: parseStorageCaller(obj.caller),
        authorityActor: actor.data,
        workspaceId: assertNonEmptyString(obj.workspaceId, 'workspaceId'),
        threadId: assertNonEmptyString(obj.threadId, 'threadId'),
        turnId: assertNonEmptyString(obj.turnId, 'turnId'),
        ...(obj.stage !== undefined ? { stage: assertStage(obj.stage, 'stage') } : {}),
        ...(obj.iteration !== undefined ? { iteration: obj.iteration } : {}),
        ...(obj.workerSessionId !== undefined
          ? {
              workerSessionId: assertOptionalNullableString(obj.workerSessionId, 'workerSessionId'),
            }
          : {}),
        ...(obj.contextDigest !== undefined
          ? { contextDigest: assertOptionalNullableString(obj.contextDigest, 'contextDigest') }
          : {}),
        ...(obj.stopReason !== undefined
          ? { stopReason: assertOptionalStopReason(obj.stopReason, 'stopReason') }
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
    bindSubject: (p: UpdateCheckpointPayload) => `workspace:${p.workspaceId}`,
    authorize: authorizeCoreOnly,
    validateOutput: (value: unknown): WorkerCheckpointRecord => value as WorkerCheckpointRecord,
    answer: {
      requested: (_ctx, p: UpdateCheckpointPayload) =>
        createWorkerCheckpointId(p.workspaceId, p.threadId, p.turnId),
      key: (result: WorkerCheckpointRecord) => result.checkpointId,
      project: (tx, p: UpdateCheckpointPayload) => projectUpdatedCheckpointInTx(tx, p),
    },
    receipt: { mode: 'none' },
    handler: (ctx, p: UpdateCheckpointPayload): void => {
      const turnRow = requireTurnParentBindingInTx(ctx.tx, p.workspaceId, p.threadId, p.turnId);
      if (!isDeepStrictEqual(turnRow.turn.triggerActor, p.authorityActor)) {
        conflict('authority-actor');
      }
      const existing = readWorkerCheckpointInTx(ctx.tx, p.workspaceId, p.threadId, p.turnId);
      if (!existing) {
        const collected = acknowledgeCollectedCheckpointInTx(ctx.tx, p);
        if (!collected) {
          throw new StorageOperationRefusalError('worker_checkpoint_not_found', {
            owner: 'Execution',
            check: 'checkpoint-exists',
            stage: 'load',
          });
        }
        return;
      }
      const next: WorkerCheckpointRecord = {
        ...existing,
        stage: p.stage ?? existing.stage,
        iteration: p.iteration ?? existing.iteration,
        workerSessionId:
          p.workerSessionId === undefined ? existing.workerSessionId : p.workerSessionId,
        contextDigest: p.contextDigest === undefined ? existing.contextDigest : p.contextDigest,
        stopReason: p.stopReason === undefined ? existing.stopReason : p.stopReason,
        diagnosticsSummary:
          p.diagnosticsSummary === undefined ? existing.diagnosticsSummary : p.diagnosticsSummary,
      };
      assertStageStopReasonConsistent(next.stage, next.stopReason);
      if (isTerminalWorkerTurnStage(existing.stage)) {
        if (!isDeepStrictEqual(existing, next)) {
          conflict('terminal-immutable');
        }
        return;
      }
      if (
        stageRank(next.stage) < stageRank(existing.stage) ||
        next.iteration < existing.iteration
      ) {
        conflict('stage-regression');
      }
      if (existing.workerSessionId !== null && next.workerSessionId !== existing.workerSessionId) {
        conflict('session-immutable');
      }
      ctx.tx.run(
        `UPDATE worker_turn_checkpoints
         SET stage = ?,
             iteration = ?,
             worker_session_id = ?,
             context_digest = ?,
             stop_reason = ?,
             diagnostics_summary = ?,
             updated_at = ?
         WHERE checkpoint_id = ?`,
        next.stage,
        next.iteration,
        next.workerSessionId,
        next.contextDigest,
        next.stopReason,
        next.diagnosticsSummary,
        p.timestamp,
        existing.checkpointId
      );
      if (isTerminalWorkerTurnStage(next.stage)) {
        appendAuditEvent(
          ctx.tx,
          prepareAuditEvent({
            action: 'worker.checkpoint.terminal',
            actor: p.authorityActor,
            launchId: next.workerSessionId,
            requestId: existing.requestId,
            category: 'system',
            now: new Date(p.timestamp),
            outcome: next.stage === 'completed' ? 'succeeded' : 'failed',
            resource: `worker-checkpoint:${existing.checkpointId}`,
            severity: next.stage === 'completed' ? 'info' : 'warning',
            summary: `Worker checkpoint terminal: ${next.stage}`,
            threadId: existing.threadId,
            turnId: existing.turnId,
            workspaceId: existing.workspaceId,
          })
        );
      }
    },
  },

  'execution.worker-checkpoint.clear': {
    op: 'execution.worker-checkpoint.clear',
    kind: 'write',
    families: ['workspace'],
    validateInput: (payload: unknown): ClearCheckpointPayload => {
      const obj = assertObject(payload, 'execution.worker-checkpoint.clear');
      return {
        caller: parseStorageCaller(obj.caller),
        workspaceId: assertNonEmptyString(obj.workspaceId, 'workspaceId'),
        threadId: assertNonEmptyString(obj.threadId, 'threadId'),
        turnId: assertNonEmptyString(obj.turnId, 'turnId'),
      };
    },
    bindSubject: (p: ClearCheckpointPayload) => `workspace:${p.workspaceId}`,
    authorize: authorizeCoreOnly,
    validateOutput: (value: unknown): { readonly cleared: boolean } =>
      value as { readonly cleared: boolean },
    answer: ANSWERS_NO_RECORD,
    receipt: { mode: 'none' },
    handler: (ctx, p: ClearCheckpointPayload): { readonly cleared: boolean } => {
      const result = ctx.tx.run(
        'DELETE FROM worker_turn_checkpoints WHERE checkpoint_id = ?',
        createWorkerCheckpointId(p.workspaceId, p.threadId, p.turnId)
      );
      return { cleared: result.changes > 0 };
    },
  },
});

export const workerCheckpointStorageOps = {
  get: workerCheckpointStorageOperations.ops['execution.worker-checkpoint.get'],
  findByTurn: workerCheckpointStorageOperations.ops['execution.worker-checkpoint.find-by-turn'],
  listThread: workerCheckpointStorageOperations.ops['execution.worker-checkpoint.list-thread'],
  listWorkspace:
    workerCheckpointStorageOperations.ops['execution.worker-checkpoint.list-workspace'],
  upsert: workerCheckpointStorageOperations.ops['execution.worker-checkpoint.upsert'],
  update: workerCheckpointStorageOperations.ops['execution.worker-checkpoint.update'],
  clear: workerCheckpointStorageOperations.ops['execution.worker-checkpoint.clear'],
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

/** Clears one worker checkpoint off-Main through the shared storage worker. */
export async function clearWorkerCheckpointOffMain(
  dataRoot: string,
  workspaceId: string,
  threadId: string,
  turnId: string
): Promise<boolean> {
  const target = await workspaceTarget(dataRoot, workspaceId, { access: 'write' });
  const { value } = await getCoreStorageClient(dataRoot).write(
    target,
    workerCheckpointStorageOps.clear,
    {
      caller: CORE_CALLER,
      workspaceId,
      threadId,
      turnId,
    }
  );
  return value.cleared;
}
