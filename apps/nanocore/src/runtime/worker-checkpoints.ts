import { isDeepStrictEqual } from 'node:util';
import {
  type ActorRef,
  deriveEntityId,
  type RetrievalTraceReference,
  RetrievalTraceReferenceSchema,
  type StopReason,
  type Turn,
} from '@openkit/protocol';
import { recordWorkspaceAuditEvent } from '../audit-events.js';
import {
  finishCapabilityCallInDb as finishCapabilityCall,
  recordUsageInDb as recordUsage,
  startCapabilityCallInDb as startCapabilityCall,
} from '../capability/usage-ledger-native.js';
import { redactInternalAgentText } from '../internal-agents/redaction.js';
import { ControlProductPreconditionError } from '../storage/control-product-writer.js';
import type { ControlCheckpointCommandInput } from '../storage/control-store-checkpoints.js';
import { presentControlFacts } from '../storage/control-store-input.js';
import { readProduct } from '../storage/control-store-product-records.js';
import { getControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import type { WorkspaceDb } from '../storage/db.js';
import { StoredTurnV1Schema } from '../storage/retained-work-metadata-v1.js';
import { launchForTurn } from '../storage/turn-launch-records.js';
import {
  readWorkerCheckpointRuntimeEvidence,
  recordWorkerCheckpointRuntimeEvidence,
} from './runtime-evidence.js';
import {
  isTerminalWorkerTurnStage,
  taskModeStateForStopReason,
  turnStatusForCanonicalWorkerStopReason,
  WORKER_TURN_STAGES,
  type WorkerTurnStage,
  workerTurnStageForStopReason,
} from './worker-stage.js';

const RetainedRetrievalTraceReferenceSchema = RetrievalTraceReferenceSchema.strip();

/**
 * Stored worker checkpoint record.
 */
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

/**
 * Input used to create or replace a worker checkpoint.
 */
export interface UpsertWorkerCheckpointInput {
  /** Workspace that owns the worker turn. */
  readonly workspaceId: string;
  /** Thread that owns the worker turn. */
  readonly threadId: string;
  /** Turn represented by the checkpoint. */
  readonly turnId: string;
  /** Optional goal id associated with the worker turn. */
  readonly goalId?: string | null;
  /** Optional goal task id associated with the worker turn. */
  readonly taskId?: string | null;
  /** Command request that owns this worker envelope. */
  readonly requestId: string;
  /** Hash of the canonical command input without raw request content. */
  readonly requestInputHash: string;
  /** Recovery stage recorded for the worker turn. */
  readonly stage: WorkerTurnStage;
  /** Worker iteration count at the checkpoint. */
  readonly iteration: number;
  /** Optional host worker session id. */
  readonly workerSessionId?: string | null;
  /** Optional context package digest used by the worker. */
  readonly contextDigest?: string | null;
  /** Optional terminal stop reason when known. */
  readonly stopReason?: StopReason | null;
  /** Redacted before storage when present. */
  readonly diagnosticsSummary?: string | null;
  /** Optional clock used by deterministic tests. */
  readonly now?: () => string;
}

/**
 * Input used to update an existing worker checkpoint.
 */
export interface UpdateWorkerCheckpointInput {
  /** Exact actor responsible for the worker effect; used only for process-local usage attribution. */
  readonly authorityActor: ActorRef;
  /** Workspace that owns the worker turn. */
  readonly workspaceId: string;
  /** Thread that owns the worker turn. */
  readonly threadId: string;
  /** Turn represented by the checkpoint. */
  readonly turnId: string;
  /** Optional updated worker stage. */
  readonly stage?: WorkerTurnStage;
  /** Optional updated iteration count. */
  readonly iteration?: number;
  /** Optional updated worker session id. */
  readonly workerSessionId?: string | null;
  /** Optional updated context package digest. */
  readonly contextDigest?: string | null;
  /** Optional updated stop reason. */
  readonly stopReason?: StopReason | null;
  /** Optional updated diagnostics summary, redacted before storage. */
  readonly diagnosticsSummary?: string | null;
  /** Optional clock used by deterministic tests. */
  readonly now?: () => string;
}

/**
 * Evidence ids attached to a worker terminal checkpoint.
 */
export interface WorkerCheckpointEvidenceRefs {
  /** Relevant terminal item ids. */
  readonly itemIds: readonly string[];
  /** Relevant terminal artifact ids. */
  readonly artifactIds: readonly string[];
}

/**
 * Product-safe context assembly summary persisted while a worker turn is non-terminal.
 */
export interface WorkerCheckpointContextAssemblySummary {
  /** Context package digest selected for this worker turn. */
  readonly contextDigest: string;
  /** Source references selected for the worker context package. */
  readonly contextRefs: readonly { readonly kind: string; readonly id: string }[];
  /** Governed Knowledge selection consumed by a direct Task, or null when not requested. */
  readonly knowledgeSelectionInput: { readonly retrievalTraceRef: RetrievalTraceReference } | null;
}

/**
 * Creates the compact diagnostics summary used while worker context is active.
 *
 * @param contextAssembly Product-safe context assembly summary.
 * @returns JSON diagnostics summary.
 */
export function createWorkerCheckpointContextDiagnostics(
  contextAssembly: WorkerCheckpointContextAssemblySummary
): string {
  return JSON.stringify({ contextAssembly });
}

/**
 * Creates the compact diagnostics summary used for terminal worker evidence.
 *
 * @param evidence Terminal evidence ids returned by a worker.
 * @param contextAssembly Product-safe context assembly summary to preserve for recovery.
 * @param failureSummary Product-safe worker failure summary to preserve for RuntimeEvidence.
 * @returns JSON diagnostics summary, or null when there is no evidence.
 */
export function createWorkerCheckpointEvidenceDiagnostics(
  evidence: WorkerCheckpointEvidenceRefs,
  contextAssembly?: WorkerCheckpointContextAssemblySummary | null,
  failureSummary?: string | null
): string | null {
  return evidence.itemIds.length > 0 ||
    evidence.artifactIds.length > 0 ||
    contextAssembly ||
    failureSummary
    ? JSON.stringify({
        itemIds: evidence.itemIds,
        artifactIds: evidence.artifactIds,
        ...(contextAssembly ? { contextAssembly } : {}),
        ...(failureSummary ? { failureSummary: redactInternalAgentText(failureSummary) } : {}),
      })
    : null;
}

/**
 * Reads a context assembly summary from checkpoint diagnostics.
 *
 * @param diagnosticsSummary Stored checkpoint diagnostics text.
 * @returns Context assembly summary, or null when unavailable.
 */
export function parseWorkerCheckpointContextAssembly(
  diagnosticsSummary: string | null
): WorkerCheckpointContextAssemblySummary | null {
  if (!diagnosticsSummary) {
    return null;
  }

  try {
    const parsed = JSON.parse(diagnosticsSummary) as { contextAssembly?: unknown };
    const summary = parsed.contextAssembly;
    if (!summary || typeof summary !== 'object' || Array.isArray(summary)) {
      return null;
    }

    const record = summary as Record<string, unknown>;
    const contextRefs = record.contextRefs;
    if (typeof record.contextDigest !== 'string' || !Array.isArray(contextRefs)) {
      return null;
    }

    const normalizedContextRefs: { kind: string; id: string }[] = [];
    for (const reference of contextRefs) {
      if (reference === null || typeof reference !== 'object' || Array.isArray(reference)) {
        return null;
      }
      const ref = reference as Record<string, unknown>;
      if (typeof ref.kind !== 'string' || typeof ref.id !== 'string') {
        return null;
      }
      normalizedContextRefs.push({ kind: ref.kind, id: ref.id });
    }

    const knowledgeSelectionInput = record.knowledgeSelectionInput;
    let normalizedKnowledgeSelectionInput: { retrievalTraceRef: RetrievalTraceReference } | null =
      null;
    if (knowledgeSelectionInput !== null) {
      if (
        !knowledgeSelectionInput ||
        typeof knowledgeSelectionInput !== 'object' ||
        Array.isArray(knowledgeSelectionInput)
      ) {
        return null;
      }
      const retrievalTraceRef = RetainedRetrievalTraceReferenceSchema.safeParse(
        (knowledgeSelectionInput as Record<string, unknown>).retrievalTraceRef
      );
      if (!retrievalTraceRef.success) {
        return null;
      }
      normalizedKnowledgeSelectionInput = { retrievalTraceRef: retrievalTraceRef.data };
    }

    return {
      contextDigest: record.contextDigest,
      contextRefs: normalizedContextRefs,
      knowledgeSelectionInput: normalizedKnowledgeSelectionInput,
    };
  } catch {
    return null;
  }
}

/**
 * Reads terminal evidence ids from checkpoint diagnostics.
 *
 * @param diagnosticsSummary Stored checkpoint diagnostics text.
 * @returns Terminal evidence ids, or null when the summary is not an evidence record.
 */
export function parseWorkerCheckpointEvidence(
  diagnosticsSummary: string | null
): WorkerCheckpointEvidenceRefs | null {
  if (!diagnosticsSummary) {
    return null;
  }

  try {
    const parsed = JSON.parse(diagnosticsSummary) as {
      itemIds?: unknown;
      artifactIds?: unknown;
    };
    if (
      !Array.isArray(parsed.itemIds) ||
      !parsed.itemIds.every((itemId) => typeof itemId === 'string') ||
      !Array.isArray(parsed.artifactIds) ||
      !parsed.artifactIds.every((artifactId) => typeof artifactId === 'string')
    ) {
      return null;
    }

    return { itemIds: parsed.itemIds, artifactIds: parsed.artifactIds };
  } catch {
    return null;
  }
}

/**
 * Creates or replaces one worker checkpoint.
 *
 * @param workspaceDb Open workspace-scope database handle.
 * @param input Worker checkpoint input.
 * @returns Stored worker checkpoint record.
 */
export function upsertWorkerCheckpointInDb(
  workspaceDb: WorkspaceDb,
  input: UpsertWorkerCheckpointInput
): WorkerCheckpointRecord {
  const checkpointId = createWorkerCheckpointId(input.workspaceId, input.threadId, input.turnId);
  const timestamp = input.now?.() ?? new Date().toISOString();

  workspaceDb.sqlite
    .prepare(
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
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(checkpoint_id) DO UPDATE SET
        goal_id = excluded.goal_id,
        task_id = excluded.task_id,
        stage = excluded.stage,
        iteration = excluded.iteration,
        worker_session_id = excluded.worker_session_id,
        context_digest = excluded.context_digest,
        stop_reason = excluded.stop_reason,
        diagnostics_summary = excluded.diagnostics_summary,
        replay_instruction = excluded.replay_instruction,
        updated_at = excluded.updated_at`
    )
    .run(
      checkpointId,
      input.workspaceId,
      input.threadId,
      input.turnId,
      input.goalId ?? null,
      input.taskId ?? null,
      input.requestId,
      input.requestInputHash,
      input.stage,
      input.iteration,
      input.workerSessionId ?? null,
      input.contextDigest ?? null,
      input.stopReason ?? null,
      redactOptionalText(input.diagnosticsSummary),
      0,
      timestamp,
      timestamp
    );

  const checkpoint = requireWorkerCheckpoint(
    workspaceDb,
    input.workspaceId,
    input.threadId,
    input.turnId
  );
  return checkpoint;
}

/**
 * Updates an existing worker checkpoint or acknowledges an identical terminal record.
 *
 * A missing row is an idempotent success only when retained checkpoint evidence proves this
 * same closeout: the same Turn, scope, stage, and stop reason. The sealed Turn and its one
 * task.start receipt must agree. Collection may delete the checkpoint row before the original
 * writer arrives. Every other absence still throws.
 *
 * @param workspaceDb Open workspace-scope database handle.
 * @param input Worker checkpoint update input.
 * @returns Updated worker checkpoint record.
 * @throws Error when the checkpoint does not exist or the update contradicts its terminal state.
 */
export type TaskStartTurnReceiptReader = (
  sqlite: WorkspaceDb['sqlite'],
  turnId: string
) => readonly {
  readonly scopeJson: string;
  readonly requestId: string;
  readonly inputHash: string;
  readonly expiresAt: string;
}[];

export function updateWorkerCheckpointInDb(
  workspaceDb: WorkspaceDb,
  input: UpdateWorkerCheckpointInput,
  readTaskStartReceipts?: TaskStartTurnReceiptReader
): WorkerCheckpointRecord {
  const existing = getWorkerCheckpoint(
    workspaceDb,
    input.workspaceId,
    input.threadId,
    input.turnId
  );
  if (!existing) {
    const collected = acknowledgedCollectedTaskCheckpoint(
      workspaceDb,
      input,
      readTaskStartReceipts
    );
    if (!collected) {
      throw new Error(
        `Worker checkpoint not found: ${input.workspaceId}/${input.threadId}/${input.turnId}`
      );
    }
    return collected;
  }
  const next = {
    ...existing,
    stage: input.stage ?? existing.stage,
    iteration: input.iteration ?? existing.iteration,
    workerSessionId: input.workerSessionId ?? existing.workerSessionId,
    contextDigest: input.contextDigest ?? existing.contextDigest,
    stopReason: input.stopReason ?? existing.stopReason,
    diagnosticsSummary:
      input.diagnosticsSummary === undefined
        ? existing.diagnosticsSummary
        : redactOptionalText(input.diagnosticsSummary),
  };
  if (isTerminalWorkerTurnStage(existing.stage)) {
    if (!isDeepStrictEqual(existing, next)) throw new ControlProductPreconditionError();
    // A collector can already hold this full record for native comparison.
    return existing;
  }
  const timestamp = input.now?.() ?? new Date().toISOString();

  workspaceDb.sqlite
    .prepare(
      `UPDATE worker_turn_checkpoints
      SET
        stage = ?,
        iteration = ?,
        worker_session_id = ?,
        context_digest = ?,
        stop_reason = ?,
        diagnostics_summary = ?,
        updated_at = ?
      WHERE checkpoint_id = ?`
    )
    .run(
      next.stage,
      next.iteration,
      next.workerSessionId,
      next.contextDigest,
      next.stopReason,
      next.diagnosticsSummary,
      timestamp,
      existing.checkpointId
    );

  const checkpoint = requireWorkerCheckpoint(
    workspaceDb,
    input.workspaceId,
    input.threadId,
    input.turnId
  );
  recordTerminalCheckpointEvidence(workspaceDb, existing, checkpoint, input.authorityActor);
  return checkpoint;
}

/**
 * Reads one worker checkpoint.
 *
 * @param workspaceDb Open workspace-scope database handle.
 * @param workspaceId Workspace id.
 * @param threadId Thread id.
 * @param turnId Turn id.
 * @returns Worker checkpoint record, or null.
 */
export function getWorkerCheckpoint(
  workspaceDb: Pick<WorkspaceDb, 'sqlite'>,
  workspaceId: string,
  threadId: string,
  turnId: string
): WorkerCheckpointRecord | null {
  const row = workspaceDb.sqlite
    .prepare(
      `${workerCheckpointSelectSql()}
      WHERE workspace_id = ? AND thread_id = ? AND turn_id = ?`
    )
    .get(workspaceId, threadId, turnId) as WorkerCheckpointRow | undefined;

  return row ? mapWorkerCheckpointRow(row) : null;
}

/**
 * Reads uncleared checkpoints for one already-authorized Thread, including missing-Turn lineage.
 *
 * @param workspaceDb Open workspace-scope database handle.
 * @param workspaceId Workspace id.
 * @param threadId Authorized Thread id.
 * @returns Unordered recorded checkpoints without inspecting another Thread.
 */
export function listThreadWorkerCheckpoints(
  workspaceDb: Pick<WorkspaceDb, 'sqlite'>,
  workspaceId: string,
  threadId: string
): WorkerCheckpointRecord[] {
  const rows = workspaceDb.sqlite
    .prepare(`${workerCheckpointSelectSql()} WHERE workspace_id = ? AND thread_id = ?`)
    .all(workspaceId, threadId) as WorkerCheckpointRow[];
  return rows.map(mapWorkerCheckpointRow);
}

/**
 * Deletes one worker checkpoint.
 *
 * @param workspaceDb Open workspace-scope database handle.
 * @param workspaceId Workspace id.
 * @param threadId Thread id.
 * @param turnId Turn id.
 * @returns True when a checkpoint row was deleted.
 */
export function clearWorkerCheckpointInDb(
  workspaceDb: Pick<WorkspaceDb, 'sqlite'>,
  workspaceId: string,
  threadId: string,
  turnId: string
): boolean {
  const result = workspaceDb.sqlite
    .prepare('DELETE FROM worker_turn_checkpoints WHERE checkpoint_id = ?')
    .run(createWorkerCheckpointId(workspaceId, threadId, turnId));

  return result.changes > 0;
}

/**
 * Lists worker checkpoints that still need recovery materialization for one workspace.
 *
 * @param workspaceDb Open workspace-scope database handle.
 * @returns Recoverable worker checkpoints in deterministic order.
 */
export function listRecoverableWorkerCheckpoints(
  workspaceDb: Pick<WorkspaceDb, 'sqlite'>
): WorkerCheckpointRecord[] {
  return (
    workspaceDb.sqlite
      .prepare(
        `${workerCheckpointSelectSql()}
        ORDER BY updated_at ASC, checkpoint_id ASC`
      )
      .all() as WorkerCheckpointRow[]
  )
    .map(mapWorkerCheckpointRow)
    .filter((checkpoint) => checkpoint.stage !== 'completed');
}

/**
 * Lists all worker checkpoints for one workspace in stable export order.
 *
 * @param workspaceDb Open workspace-scope database handle.
 * @param workspaceId Workspace id.
 * @returns Worker checkpoint rows in oldest-first order.
 */
export function listExportableWorkerCheckpoints(
  workspaceDb: Pick<WorkspaceDb, 'sqlite'>,
  workspaceId: string
): WorkerCheckpointRecord[] {
  return (
    workspaceDb.sqlite
      .prepare(
        `${workerCheckpointSelectSql()}
        WHERE workspace_id = ?
        ORDER BY updated_at ASC, checkpoint_id ASC`
      )
      .all(workspaceId) as WorkerCheckpointRow[]
  ).map(mapWorkerCheckpointRow);
}

/** Distinguishes descriptive checkpoint notes from retained runtime evidence. */
export function classifyWorkerCheckpointDiagnostics(
  diagnosticsSummary: string | null
): 'none' | 'evidence' | 'unreadable' {
  if (diagnosticsSummary === null || diagnosticsSummary.trim() === '') return 'none';
  const looksStructured =
    diagnosticsSummary.trim().startsWith('{') || diagnosticsSummary.trim().startsWith('[');
  let parsed: unknown;
  try {
    parsed = JSON.parse(diagnosticsSummary);
  } catch {
    return looksStructured ? 'unreadable' : 'none';
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return 'unreadable';
  }
  const record = parsed as Record<string, unknown>;
  if ('itemIds' in record && !Array.isArray(record.itemIds)) return 'unreadable';
  if ('artifactIds' in record && !Array.isArray(record.artifactIds)) return 'unreadable';
  if ('contextAssembly' in record) return 'evidence';
  const itemIds = record.itemIds;
  const artifactIds = record.artifactIds;
  if (
    (Array.isArray(itemIds) && itemIds.length > 0) ||
    (Array.isArray(artifactIds) && artifactIds.length > 0)
  ) {
    return 'evidence';
  }
  return 'none';
}

/** Tests a Task's terminal outcome against its exact Turn and any still-retained checkpoint. */
export function hasTerminalTaskWorkerOutcome(
  db: Pick<WorkspaceDb, 'sqlite' | 'workspaceId'>,
  turn: Pick<Turn, 'id' | 'threadId' | 'status'>,
  reason: StopReason
): boolean {
  if (
    turn.status !== turnStatusForCanonicalWorkerStopReason(reason) ||
    taskModeStateForStopReason(reason) === 'blocked'
  )
    return false;

  const retained = db.sqlite
    .prepare(`${workerCheckpointSelectSql()} WHERE workspace_id = ? AND turn_id = ? LIMIT 2`)
    .all(db.workspaceId, turn.id) as WorkerCheckpointRow[];
  if (retained.length > 1) return false;
  const [row] = retained;
  return (
    !row ||
    (row.thread_id === turn.threadId &&
      row.stage === workerTurnStageForStopReason(reason) &&
      row.stop_reason === reason)
  );
}

/**
 * Builds the shared worker checkpoint SELECT fragment.
 *
 * @returns SQL fragment selecting every checkpoint column.
 */
function workerCheckpointSelectSql(): string {
  return `SELECT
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
}

/**
 * Creates the stable checkpoint id.
 *
 * @param workspaceId Workspace id.
 * @param threadId Thread id.
 * @param turnId Turn id.
 * @returns Stable checkpoint id.
 */
function createWorkerCheckpointId(workspaceId: string, threadId: string, turnId: string): string {
  return `${workspaceId}:${threadId}:${turnId}`;
}

/**
 * Records the first terminal transition for one worker checkpoint.
 *
 * @param workspaceDb Open workspace-scope database handle.
 * @param previous Previous checkpoint record, or null for new rows.
 * @param checkpoint Current checkpoint record.
 * @param authorityActor Exact actor responsible for the worker effect.
 */
function recordTerminalCheckpointEvidence(
  workspaceDb: WorkspaceDb,
  previous: WorkerCheckpointRecord | null,
  checkpoint: WorkerCheckpointRecord,
  authorityActor: ActorRef
): void {
  if (
    !previous ||
    !isTerminalWorkerTurnStage(checkpoint.stage) ||
    isTerminalWorkerTurnStage(previous.stage)
  ) {
    return;
  }

  recordWorkerCheckpointRuntimeEvidence(workspaceDb, checkpoint);
  recordTerminalCheckpointRuntimeUsage(workspaceDb, checkpoint, authorityActor);
  recordWorkspaceAuditEvent({
    action: 'worker.checkpoint.terminal',
    actor: authorityActor,
    launchId: checkpoint.workerSessionId,
    requestId: checkpoint.requestId,
    category: 'system',
    now: new Date(checkpoint.updatedAt),
    outcome: checkpoint.stage === 'completed' ? 'succeeded' : 'failed',
    resource: `worker-checkpoint:${checkpoint.checkpointId}`,
    severity: checkpoint.stage === 'completed' ? 'info' : 'warning',
    summary: `Worker checkpoint terminal: ${checkpoint.stage}`,
    threadId: checkpoint.threadId,
    turnId: checkpoint.turnId,
    workspaceDb,
    workspaceId: checkpoint.workspaceId,
  });
}

/**
 * Records one runtime usage measurement for a terminal worker checkpoint.
 *
 * @param workspaceDb Open workspace-scope database handle.
 * @param checkpoint Current terminal checkpoint.
 * @param authorityActor Exact actor responsible for the worker effect.
 */
function recordTerminalCheckpointRuntimeUsage(
  workspaceDb: WorkspaceDb,
  checkpoint: WorkerCheckpointRecord,
  authorityActor: ActorRef
): void {
  const now = new Date(checkpoint.updatedAt);
  const call = startCapabilityCall({
    launchId: checkpoint.workerSessionId,
    authorityActor,
    callId: deriveEntityId('cap', ['runtime', checkpoint.checkpointId]),
    capabilityId: 'runtime.worker_turn',
    family: 'runtime',
    operation: 'worker.checkpoint.terminal',
    providerRef: 'nanocore-runtime',
    redactionClass: 'metadata-only',
    serviceRef: 'worker-checkpoint',
    summary: `Worker checkpoint terminal: ${checkpoint.stage}`,
    threadId: checkpoint.threadId,
    turnId: checkpoint.turnId,
    workspaceDb,
    workspaceId: checkpoint.workspaceId,
    now,
  });

  recordUsage({
    call,
    records: [
      {
        category: 'runtime',
        providerRef: 'nanocore-runtime',
        quantity: 1,
        source: 'worker-checkpoint-terminal',
        unit: 'sandbox_sessions',
      },
    ],
    workspaceDb,
    now,
  });
  finishCapabilityCall({
    callId: call.id,
    status: checkpoint.stage === 'completed' ? 'succeeded' : 'failed',
    workspaceDb,
    now,
  });
}

/**
 * Acknowledges one original terminal write after collection already removed its row.
 *
 * The proof is the retained runtime_evidence checkpoint row for this Turn, with the same
 * scope, stage, and stop reason, plus the sealed Turn and its one unexpired task.start
 * receipt. The function does not recreate the row or record a second terminal usage event.
 *
 * @param workspaceDb Open workspace-scope database handle inside the checkpoint transaction.
 * @param input Terminal update the original writer is trying to publish.
 * @returns In-memory acknowledgement of the proved outcome, or null when proof is absent.
 */
function acknowledgedCollectedTaskCheckpoint(
  workspaceDb: WorkspaceDb,
  input: UpdateWorkerCheckpointInput,
  readTaskStartReceipts?: TaskStartTurnReceiptReader
): WorkerCheckpointRecord | null {
  const stage = input.stage;
  const stopReason = input.stopReason ?? null;
  if (!stage || !stopReason || !isTerminalWorkerTurnStage(stage)) return null;
  if (workerTurnStageForStopReason(stopReason) !== stage) return null;
  if (input.iteration !== undefined && input.iteration !== 0) return null;

  let turn: ReturnType<typeof StoredTurnV1Schema.parse>;
  try {
    const row = readProduct(
      workspaceDb.sqlite,
      { kind: 'workspace', workspaceId: input.workspaceId },
      'turn',
      input.turnId
    );
    const parsed = StoredTurnV1Schema.safeParse(row?.record);
    if (!parsed.success) return null;
    turn = parsed.data;
  } catch {
    return null;
  }
  if (
    turn.id !== input.turnId ||
    turn.threadId !== input.threadId ||
    turn.owner.kind !== 'workspace' ||
    turn.owner.workspaceId !== input.workspaceId ||
    turn.triggerActor.kind !== input.authorityActor.kind ||
    turn.triggerActor.id !== input.authorityActor.id ||
    turn.status !== turnStatusForCanonicalWorkerStopReason(stopReason) ||
    !turn.completedAt
  ) {
    return null;
  }
  const sessionId = launchForTurn(workspaceDb.sqlite, turn);
  if (input.workerSessionId !== undefined && input.workerSessionId !== sessionId) return null;

  if (!readTaskStartReceipts) return null;
  const receipts = readTaskStartReceipts(workspaceDb.sqlite, input.turnId);
  if (receipts.length !== 1) return null;
  const receipt = receipts[0]!;
  const now = input.now?.() ?? new Date().toISOString();
  if (!(typeof receipt.expiresAt === 'string' && receipt.expiresAt > now)) return null;
  let scope: { actorId?: unknown; workspaceId?: unknown; threadId?: unknown };
  try {
    const parsed = JSON.parse(receipt.scopeJson) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    scope = parsed as { actorId?: unknown; workspaceId?: unknown; threadId?: unknown };
  } catch {
    return null;
  }
  if (
    scope.actorId !== input.authorityActor.id ||
    scope.workspaceId !== input.workspaceId ||
    scope.threadId !== input.threadId ||
    receipt.requestId.length === 0 ||
    receipt.inputHash.length === 0
  ) {
    return null;
  }
  const checkpointId = createWorkerCheckpointId(input.workspaceId, input.threadId, input.turnId);
  const evidence = readWorkerCheckpointRuntimeEvidence(workspaceDb, checkpointId);
  if (
    !evidence ||
    evidence.phase !== 'checkpoint' ||
    evidence.workspaceId !== input.workspaceId ||
    evidence.threadId !== input.threadId ||
    evidence.turnId !== input.turnId ||
    evidence.goalId !== null ||
    evidence.taskId !== null ||
    evidence.launchId !== sessionId ||
    evidence.summary !== `Worker checkpoint terminal: ${stage}.` ||
    evidence.stopReason !== stopReason
  ) {
    return null;
  }
  const createdAt = turn.startedAt ?? turn.completedAt;
  return {
    checkpointId,
    workspaceId: input.workspaceId,
    threadId: input.threadId,
    turnId: input.turnId,
    goalId: null,
    taskId: null,
    requestId: receipt.requestId,
    requestInputHash: receipt.inputHash,
    stage,
    iteration: 0,
    workerSessionId: sessionId,
    contextDigest: input.contextDigest ?? null,
    stopReason,
    diagnosticsSummary:
      input.diagnosticsSummary === undefined ? null : redactOptionalText(input.diagnosticsSummary),
    replayInstruction: false,
    createdAt,
    updatedAt: turn.completedAt,
  };
}

/**
 * Reads one checkpoint or throws a readable error.
 *
 * @param workspaceDb Open workspace-scope database handle.
 * @param workspaceId Workspace id.
 * @param threadId Thread id.
 * @param turnId Turn id.
 * @returns Worker checkpoint record.
 * @throws Error when the checkpoint does not exist.
 */
function requireWorkerCheckpoint(
  workspaceDb: WorkspaceDb,
  workspaceId: string,
  threadId: string,
  turnId: string
): WorkerCheckpointRecord {
  const checkpoint = getWorkerCheckpoint(workspaceDb, workspaceId, threadId, turnId);

  if (!checkpoint) {
    throw new Error(`Worker checkpoint not found: ${workspaceId}/${threadId}/${turnId}`);
  }

  return checkpoint;
}

/**
 * Redacts optional diagnostics text.
 *
 * @param value Optional diagnostics text.
 * @returns Redacted diagnostics text or null.
 */
function redactOptionalText(value: string | null | undefined): string | null {
  if (value === undefined || value === null) {
    return null;
  }

  const evidence = parseWorkerCheckpointEvidence(value);
  const contextAssembly = parseWorkerCheckpointContextAssembly(value);
  if (evidence) {
    const parsed = JSON.parse(value) as { failureSummary?: unknown };
    const failureSummary = typeof parsed.failureSummary === 'string' ? parsed.failureSummary : null;
    return createWorkerCheckpointEvidenceDiagnostics(evidence, contextAssembly, failureSummary);
  }
  if (contextAssembly) {
    return createWorkerCheckpointContextDiagnostics(contextAssembly);
  }
  return redactInternalAgentText(value);
}

/**
 * Maps a worker checkpoint row to the store record. The SQL row is raw text, so an unsupported
 * retained stage fails closed against the accepted vocabulary.
 *
 * @param row Worker checkpoint row.
 * @returns Worker checkpoint record.
 */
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

/** Submits only the owned checkpoint mutation and checks its acknowledged record shape. */
async function writeCheckpointMutation(
  db: Pick<WorkspaceDb, 'dataRoot' | 'workspaceId'>,
  input: Extract<ControlCheckpointCommandInput, { kind: 'upsert' | 'update' }>
): Promise<WorkerCheckpointRecord> {
  const result = await getControlStoreWorkerClient().workspaceCapability(db, {
    kind: 'checkpoint',
    input,
  });
  if (!result || typeof result !== 'object' || !('checkpointId' in result))
    throw new TypeError('Invalid native checkpoint result.');
  return result;
}
/** Publishes a checkpoint through the owning native transaction before returning its record. */
export function upsertWorkerCheckpoint(
  db: Pick<WorkspaceDb, 'dataRoot' | 'workspaceId'>,
  input: UpsertWorkerCheckpointInput
): Promise<WorkerCheckpointRecord> {
  const { now, ...facts } = input;
  return writeCheckpointMutation(
    db,
    presentControlFacts({ kind: 'upsert', ...facts, now: now?.() ?? new Date().toISOString() })
  );
}
/** Publishes a checkpoint transition with its original terminal evidence and usage tuple. */
export function updateWorkerCheckpoint(
  db: Pick<WorkspaceDb, 'dataRoot' | 'workspaceId'>,
  input: UpdateWorkerCheckpointInput
): Promise<WorkerCheckpointRecord> {
  const { now, ...facts } = input;
  return writeCheckpointMutation(
    db,
    presentControlFacts({ kind: 'update', ...facts, now: now?.() ?? new Date().toISOString() })
  );
}
