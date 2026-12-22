import {
  type ActorRef,
  type RetrievalTraceReference,
  RetrievalTraceReferenceSchema,
  type StopReason,
} from '@openkit/protocol';
import { redactInternalAgentText } from '../internal-agents/redaction.js';
import { OperationError } from '../operation-error.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import type { WorkspaceDb } from '../storage/db.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import {
  clearWorkerCheckpointOffMain,
  findWorkerCheckpointByTurnOffMain,
  getWorkerCheckpointOffMain,
  listExportableWorkerCheckpointsOffMain,
  listThreadWorkerCheckpointsOffMain,
  type WorkerCheckpointRecord,
  workerCheckpointStorageOps,
} from '../storage/worker-checkpoint-storage-ops.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { WORKER_TURN_STAGES, type WorkerTurnStage } from './worker-stage.js';

export {
  clearWorkerCheckpointOffMain,
  findWorkerCheckpointByTurnOffMain,
  getWorkerCheckpointOffMain,
  listExportableWorkerCheckpointsOffMain,
  listThreadWorkerCheckpointsOffMain,
  type WorkerCheckpointRecord,
};

const RetainedRetrievalTraceReferenceSchema = RetrievalTraceReferenceSchema.strip();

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

/** Input used to create or replace a worker checkpoint. */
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

/** Input used to update an existing worker checkpoint. */
export interface UpdateWorkerCheckpointInput {
  /** Exact actor responsible for the worker effect. */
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
      WHERE workspace_id = ? AND thread_id = ? AND turn_id = ?`
    )
    .get(workspaceId, threadId, turnId) as WorkerCheckpointRow | undefined;

  return row ? mapWorkerCheckpointRow(row) : null;
}

/** Reads uncleared checkpoints for one authorized Thread (legacy cross-lane read seam; prefer `listThreadWorkerCheckpointsOffMain`). */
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

/** Lists all worker checkpoints for one workspace in export order (legacy cross-lane read seam; prefer `listExportableWorkerCheckpointsOffMain`). */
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

/** Publishes a checkpoint through the registered Execution storage operation off-Main. */
export async function upsertWorkerCheckpoint(
  db: Pick<WorkspaceDb, 'dataRoot' | 'workspaceId'>,
  input: UpsertWorkerCheckpointInput
): Promise<WorkerCheckpointRecord> {
  if (db.workspaceId !== input.workspaceId) {
    throw new OperationError(
      'invalid_request',
      'Checkpoint workspace does not match selected Workspace scope.',
      400
    );
  }
  const target = await workspaceTarget(db.dataRoot, db.workspaceId, { access: 'write' });
  const { value } = await getCoreStorageClient(db.dataRoot).write(
    target,
    workerCheckpointStorageOps.upsert,
    {
      caller: CORE_CALLER,
      workspaceId: db.workspaceId,
      threadId: input.threadId,
      turnId: input.turnId,
      goalId: input.goalId ?? null,
      taskId: input.taskId ?? null,
      requestId: input.requestId,
      requestInputHash: input.requestInputHash,
      stage: input.stage,
      iteration: input.iteration,
      workerSessionId: input.workerSessionId ?? null,
      contextDigest: input.contextDigest ?? null,
      stopReason: input.stopReason ?? null,
      diagnosticsSummary: redactOptionalText(input.diagnosticsSummary),
      timestamp: input.now?.() ?? new Date().toISOString(),
    }
  );
  return value;
}

/** Publishes a checkpoint transition through the registered Execution storage operation off-Main. */
export async function updateWorkerCheckpoint(
  db: Pick<WorkspaceDb, 'dataRoot' | 'workspaceId'>,
  input: UpdateWorkerCheckpointInput
): Promise<WorkerCheckpointRecord> {
  if (db.workspaceId !== input.workspaceId) {
    throw new OperationError(
      'invalid_request',
      'Checkpoint workspace does not match selected Workspace scope.',
      400
    );
  }
  const target = await workspaceTarget(db.dataRoot, db.workspaceId, { access: 'write' });
  const { value } = await getCoreStorageClient(db.dataRoot).write(
    target,
    workerCheckpointStorageOps.update,
    {
      caller: CORE_CALLER,
      authorityActor: input.authorityActor,
      workspaceId: db.workspaceId,
      threadId: input.threadId,
      turnId: input.turnId,
      ...(input.stage !== undefined ? { stage: input.stage } : {}),
      ...(input.iteration !== undefined ? { iteration: input.iteration } : {}),
      ...(input.workerSessionId !== undefined ? { workerSessionId: input.workerSessionId } : {}),
      ...(input.contextDigest !== undefined ? { contextDigest: input.contextDigest } : {}),
      ...(input.stopReason !== undefined ? { stopReason: input.stopReason } : {}),
      ...(input.diagnosticsSummary !== undefined
        ? { diagnosticsSummary: redactOptionalText(input.diagnosticsSummary) }
        : {}),
      timestamp: input.now?.() ?? new Date().toISOString(),
    }
  );
  return value;
}
