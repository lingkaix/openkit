import {
  type RetrievalTraceReference,
  RetrievalTraceReferenceSchema,
  readRetainedV1,
  type StopReason,
} from '@openkit/protocol';
import { redactInternalAgentText } from '../internal-agents/redaction.js';
import { OperationError } from '../operation-error.js';
import type { WorkspaceDb } from '../storage/db.js';
import { StoredTurnRowV1Schema, TurnStateSchema } from '../storage/retained-work-metadata-v1.js';
import {
  beginWorkerCheckpointOffMain,
  bindWorkerCheckpointOffMain,
  type CollectWorkerCheckpointResult,
  collectWorkerCheckpointOffMain,
  deriveWorkerCheckpointStage,
  findWorkerCheckpointByTurnOffMain,
  getWorkerCheckpointOffMain,
  listExportableWorkerCheckpointsOffMain,
  listThreadWorkerCheckpointsOffMain,
  type WorkerCheckpointRecord,
} from '../storage/worker-checkpoint-storage-ops.js';

export {
  beginWorkerCheckpointOffMain,
  bindWorkerCheckpointOffMain,
  type CollectWorkerCheckpointResult,
  collectWorkerCheckpointOffMain,
  deriveWorkerCheckpointStage,
  findWorkerCheckpointByTurnOffMain,
  getWorkerCheckpointOffMain,
  listExportableWorkerCheckpointsOffMain,
  listThreadWorkerCheckpointsOffMain,
  type WorkerCheckpointRecord,
};

const RetainedRetrievalTraceReferenceSchema = RetrievalTraceReferenceSchema.strip();

interface JoinedWorkerCheckpointRow {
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
  readonly turn_status: string | null;
  readonly turn_thread_id: string | null;
  readonly turn_record_json: string | null;
}

/** Input used to begin preparation for one live worker Turn checkpoint. */
export interface BeginWorkerCheckpointInput {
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
  /** Initial worker iteration count (defaults to 0). */
  readonly iteration?: number;
  /** Optional context package digest used by the worker. */
  readonly contextDigest?: string | null;
  /** Redacted before storage when present. */
  readonly diagnosticsSummary?: string | null;
  /** Optional clock used by deterministic tests. */
  readonly now?: () => string;
}

/** Input used to bind an existing checkpoint to the Turn's stored launch/session. */
export interface BindWorkerCheckpointInput {
  /** Workspace that owns the worker turn. */
  readonly workspaceId: string;
  /** Thread that owns the worker turn. */
  readonly threadId: string;
  /** Turn represented by the checkpoint. */
  readonly turnId: string;
  /** Launch/session id stored for this Turn. */
  readonly workerSessionId: string;
  /** Optional original request id to assert against the checkpoint. */
  readonly requestId?: string;
  /** Optional monotonically non-decreasing iteration count. */
  readonly iteration?: number;
  /** Optional updated context package digest used by the worker. */
  readonly contextDigest?: string | null;
  /** Optional updated diagnostics summary, redacted before storage. */
  readonly diagnosticsSummary?: string | null;
  /** Optional clock used by deterministic tests. */
  readonly now?: () => string;
}

/** Evidence ids attached to a worker terminal checkpoint. */
export interface WorkerCheckpointEvidenceRefs {
  /** Relevant terminal item ids. */
  readonly itemIds: readonly string[];
  /** Relevant terminal artifact ids. */
  readonly artifactIds: readonly string[];
}

/** Product-safe context assembly summary persisted while a worker turn is non-terminal. */
export interface WorkerCheckpointContextAssemblySummary {
  /** Context package digest selected for this worker turn. */
  readonly contextDigest: string;
  /** Source references selected for the worker context package. */
  readonly contextRefs: readonly { readonly kind: string; readonly id: string }[];
  /** Governed Knowledge selection consumed by a direct Task, or null when not requested. */
  readonly knowledgeSelectionInput: { readonly retrievalTraceRef: RetrievalTraceReference } | null;
}

/** Creates the compact diagnostics summary used while worker context is active. */
export function createWorkerCheckpointContextDiagnostics(
  contextAssembly: WorkerCheckpointContextAssemblySummary
): string {
  return JSON.stringify({ contextAssembly });
}

/** Creates the compact diagnostics summary used for terminal worker evidence. */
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

/** Reads a context assembly summary from checkpoint diagnostics. */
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

/** Reads terminal evidence ids from checkpoint diagnostics. */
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

/** Reads one worker checkpoint synchronously (legacy cross-lane read seam; prefer `getWorkerCheckpointOffMain`). */
export function getWorkerCheckpoint(
  workspaceDb: Pick<WorkspaceDb, 'sqlite'>,
  workspaceId: string,
  threadId: string,
  turnId: string
): WorkerCheckpointRecord | null {
  const row = workspaceDb.sqlite
    .prepare(
      `${workerCheckpointSelectSql()}
      WHERE c.workspace_id = ? AND c.thread_id = ? AND c.turn_id = ?`
    )
    .get(workspaceId, threadId, turnId) as JoinedWorkerCheckpointRow | undefined;

  return row ? mapJoinedWorkerCheckpointRow(row) : null;
}

/** Reads uncleared checkpoints for one authorized Thread (legacy cross-lane read seam; prefer `listThreadWorkerCheckpointsOffMain`). */
export function listThreadWorkerCheckpoints(
  workspaceDb: Pick<WorkspaceDb, 'sqlite'>,
  workspaceId: string,
  threadId: string
): WorkerCheckpointRecord[] {
  const rows = workspaceDb.sqlite
    .prepare(`${workerCheckpointSelectSql()} WHERE c.workspace_id = ? AND c.thread_id = ?`)
    .all(workspaceId, threadId) as JoinedWorkerCheckpointRow[];
  return rows.map(mapJoinedWorkerCheckpointRow);
}

/** Lists all worker checkpoints for one workspace in export order (legacy cross-lane read seam; prefer `listExportableWorkerCheckpointsOffMain`). */
export function listExportableWorkerCheckpoints(
  workspaceDb: Pick<WorkspaceDb, 'sqlite'>,
  workspaceId: string
): WorkerCheckpointRecord[] {
  return (
    workspaceDb.sqlite
      .prepare(
        `${workerCheckpointSelectSql()}
        WHERE c.workspace_id = ?
        ORDER BY c.updated_at ASC, c.checkpoint_id ASC`
      )
      .all(workspaceId) as JoinedWorkerCheckpointRow[]
  ).map(mapJoinedWorkerCheckpointRow);
}

function workerCheckpointSelectSql(): string {
  return `SELECT
    c.checkpoint_id,
    c.workspace_id,
    c.thread_id,
    c.turn_id,
    c.goal_id,
    c.task_id,
    c.request_id,
    c.request_input_hash,
    c.stage,
    c.iteration,
    c.worker_session_id,
    c.context_digest,
    c.stop_reason,
    c.diagnostics_summary,
    c.replay_instruction,
    c.created_at,
    c.updated_at,
    t.status AS turn_status,
    t.thread_id AS turn_thread_id,
    t.record_json AS turn_record_json
    FROM worker_turn_checkpoints c
    LEFT JOIN control_turns t ON t.id = c.turn_id`;
}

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

function mapJoinedWorkerCheckpointRow(row: JoinedWorkerCheckpointRow): WorkerCheckpointRecord {
  if (
    row.turn_status === null ||
    row.turn_record_json === null ||
    row.turn_thread_id !== row.thread_id
  ) {
    throw new Error('Worker checkpoint Turn lineage is missing or contradictory.');
  }
  const state = TurnStateSchema.parse(row.turn_status);
  const stored = readRetainedV1(JSON.parse(row.turn_record_json) as Record<string, unknown>, (v) =>
    StoredTurnRowV1Schema.parse(v)
  );
  const derived = deriveWorkerCheckpointStage(row, { state, stored });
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

/** Begins checkpoint preparation for one live Turn through the registered Execution operation off-Main. */
export async function beginWorkerCheckpoint(
  db: Pick<WorkspaceDb, 'dataRoot' | 'workspaceId'>,
  input: BeginWorkerCheckpointInput
): Promise<WorkerCheckpointRecord> {
  if (db.workspaceId !== input.workspaceId) {
    throw new OperationError(
      'invalid_request',
      'Checkpoint workspace does not match selected Workspace scope.',
      400
    );
  }
  return beginWorkerCheckpointOffMain(db.dataRoot, {
    workspaceId: db.workspaceId,
    threadId: input.threadId,
    turnId: input.turnId,
    goalId: input.goalId ?? null,
    taskId: input.taskId ?? null,
    requestId: input.requestId,
    requestInputHash: input.requestInputHash,
    iteration: input.iteration ?? 0,
    contextDigest: input.contextDigest ?? null,
    diagnosticsSummary: redactOptionalText(input.diagnosticsSummary),
    timestamp: input.now?.() ?? new Date().toISOString(),
  });
}

/** Binds an existing checkpoint to the Turn's stored launch/session through the registered Execution operation off-Main. */
export async function bindWorkerCheckpoint(
  db: Pick<WorkspaceDb, 'dataRoot' | 'workspaceId'>,
  input: BindWorkerCheckpointInput
): Promise<WorkerCheckpointRecord> {
  if (db.workspaceId !== input.workspaceId) {
    throw new OperationError(
      'invalid_request',
      'Checkpoint workspace does not match selected Workspace scope.',
      400
    );
  }
  return bindWorkerCheckpointOffMain(db.dataRoot, {
    workspaceId: db.workspaceId,
    threadId: input.threadId,
    turnId: input.turnId,
    workerSessionId: input.workerSessionId,
    ...(input.requestId !== undefined ? { requestId: input.requestId } : {}),
    ...(input.iteration !== undefined ? { iteration: input.iteration } : {}),
    ...(input.contextDigest !== undefined ? { contextDigest: input.contextDigest } : {}),
    ...(input.diagnosticsSummary !== undefined
      ? { diagnosticsSummary: redactOptionalText(input.diagnosticsSummary) }
      : {}),
    timestamp: input.now?.() ?? new Date().toISOString(),
  });
}

/** Collects a checkpoint for an ended, collectable Turn through the registered Execution operation off-Main. */
export async function collectWorkerCheckpoint(
  db: Pick<WorkspaceDb, 'dataRoot' | 'workspaceId'>,
  input: { readonly workspaceId: string; readonly threadId: string; readonly turnId: string }
): Promise<CollectWorkerCheckpointResult> {
  if (db.workspaceId !== input.workspaceId) {
    throw new OperationError(
      'invalid_request',
      'Checkpoint workspace does not match selected Workspace scope.',
      400
    );
  }
  return collectWorkerCheckpointOffMain(db.dataRoot, db.workspaceId, input.threadId, input.turnId);
}
