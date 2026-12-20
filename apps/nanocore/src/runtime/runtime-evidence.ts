import { createHash } from 'node:crypto';
import { readRetainedV1, writeRetainedV1 } from '@openkit/protocol';
import {
  type RuntimeEvidenceRecord,
  RuntimeEvidenceRecordSchema,
  type WorkspaceMaterializationRecord,
} from '@openkit/protocol/retained';
import type { TerminalTurnPublication } from '../lib/store.js';
import { listWorkspaceExecutionIdsByWorkId } from '../storage/control-store-read-metadata.js';
import type { WorkspaceDb } from '../storage/db.js';
import {
  decodeExecutionJournalSpan,
  readExecutionJournalInvocation,
  readExecutionJournalRoot,
  WORKSPACE_WORKER_TURN_EXECUTION_DEFINITION,
} from './execution-journal.js';
import { StoredRuntimeEvidenceV1Schema } from './runtime-evidence-v1.js';
import type { WorkerCheckpointRecord } from './worker-checkpoints.js';

interface RuntimeEvidenceRow {
  readonly schemaVersion: unknown;
  readonly runtime_evidence_id: string;
  readonly workspace_id: string;
  readonly thread_id: string | null;
  readonly turn_id: string | null;
  readonly goal_id: string | null;
  readonly task_id: string | null;
  readonly launch_id: string | null;
  readonly backend_type: string | null;
  readonly backend_version: string | null;
  readonly placement: RuntimeEvidenceRecord['placement'];
  readonly phase: RuntimeEvidenceRecord['phase'];
  readonly summary: string;
  readonly policy_digest: string | null;
  readonly worker_image: string | null;
  readonly sandbox_summary: string | null;
  readonly capability_summary: string | null;
  readonly upload_manifest_json: string;
  readonly download_manifest_json: string;
  readonly transcript_summary: string | null;
  readonly workspace_change_summary: string | null;
  readonly control_summary: string | null;
  readonly outcome: RuntimeEvidenceRecord['outcome'];
  readonly exit_code: number | null;
  readonly signal: string | null;
  readonly stop_reason: string | null;
  readonly error_code: string | null;
  readonly error_message: string | null;
  readonly redacted_stdout_summary: string | null;
  readonly redacted_stderr_summary: string | null;
  readonly evidence_bundle_ids_json: string;
  readonly content_digests_json: string;
  readonly required_features_json: string;
  readonly created_at: string;
  readonly started_at: string | null;
  readonly completed_at: string | null;
  readonly collected_at: string | null;
}

/** Input for one automatic worker runtime provenance evidence record. */
export interface RecordWorkerRuntimeProvenanceEvidenceInput {
  /** Agent Environment Package snapshot that owns the capture. */
  packageSnapshotId: string;
  /** SHA-256 of the exact admitted AEP Policy content, independent of its human-readable label. */
  policyDigest: string;
  /** Workspace that owns the outer turn. */
  workspaceId: string;
  /** Outer OpenKit thread id. */
  threadId: string;
  /** Outer OpenKit turn id. */
  turnId: string;
  /** Outer worker launch ID. */
  launchId: string;
  /** Governance backend family. */
  backendType: string;
  /** Governance backend version. */
  backendVersion: string | null;
  /** Governance backend placement. */
  placement: RuntimeEvidenceRecord['placement'];
  /** Product-safe transcript collection summary. */
  summary: string;
  /** Automatically produced evidence bundle ids. */
  evidenceBundleIds: string[];
  /** Digests of the retained and normalized evidence. */
  contentDigests: string[];
  /** Transcript collection outcome. */
  outcome: RuntimeEvidenceRecord['outcome'];
  /** Stable failure code when transcript collection fails. */
  errorCode?: string | null;
  /** Product-safe failure message when transcript collection fails. */
  errorMessage?: string | null;
  /** Collection timestamp. */
  collectedAt: string;
}

/** Input for one normalized physical worker backend teardown record. */
export interface RecordWorkerBackendTeardownEvidenceInput {
  /** AgentSession whose backend resources were torn down. */
  readonly launchId: string;
  /** Governance backend family. */
  readonly backendType: string;
  /** Governance backend version when reported. */
  readonly backendVersion: string | null;
  /** Timestamp of the final teardown attempt. */
  readonly completedAt: string;
  /** Durable proof that physical teardown completed. */
  readonly outcome: 'succeeded';
  /** Agent Environment Package snapshot that owned the backend resources. */
  readonly packageSnapshotId: string;
  /** Governance backend placement. */
  readonly placement: RuntimeEvidenceRecord['placement'];
  /** Thread that owns the worker turn. */
  readonly threadId: string;
  /** Turn whose backend resources were torn down. */
  readonly turnId: string;
  /** Worker image used by the backend. */
  readonly workerImage: string | null;
  /** Workspace that owns the worker turn. */
  readonly workspaceId: string;
}

/**
 * Records package-scoped transcript collection evidence for worker runtime provenance.
 *
 * @param workspaceDb Open workspace database handle.
 * @param input Product-safe runtime provenance summary and bundle linkage.
 * @returns Stored runtime evidence record.
 */
export function recordWorkerRuntimeProvenanceEvidence(
  workspaceDb: Pick<WorkspaceDb, 'sqlite'>,
  input: RecordWorkerRuntimeProvenanceEvidenceInput
): RuntimeEvidenceRecord {
  const record = RuntimeEvidenceRecordSchema.parse({
    id: createWorkerRuntimeProvenanceEvidenceId(input.packageSnapshotId),
    workspaceId: input.workspaceId,
    threadId: input.threadId,
    turnId: input.turnId,
    goalId: null,
    taskId: null,
    launchId: input.launchId,
    backendType: input.backendType,
    backendVersion: input.backendVersion,
    placement: input.placement,
    phase: 'transcript-collection',
    summary: input.summary,
    policyDigest: input.policyDigest,
    workerImage: null,
    sandboxSummary: null,
    capabilitySummary: 'worker runtime provenance',
    uploadManifest: [],
    downloadManifest: [],
    transcriptSummary: input.summary,
    workspaceChangeSummary: null,
    controlSummary: null,
    outcome: input.outcome,
    exitCode: null,
    signal: null,
    stopReason: null,
    errorCode: input.errorCode ?? null,
    errorMessage: input.errorMessage ?? null,
    redactedStdoutSummary: null,
    redactedStderrSummary: null,
    evidenceBundleIds: input.evidenceBundleIds,
    contentDigests: input.contentDigests,
    requiredFeatures: ['runtime.evidence.v1', 'worker.runtime-provenance.v1'],
    createdAt: input.collectedAt,
    startedAt: null,
    completedAt: input.collectedAt,
    collectedAt: input.collectedAt,
  });

  return insertRuntimeEvidence(workspaceDb, record);
}

/**
 * Records the final physical teardown outcome for one governed worker backend.
 *
 * @param workspaceDb Open workspace database handle.
 * @param input Product-safe backend teardown identity and outcome.
 * @returns Stored runtime evidence record.
 */
export function recordWorkerBackendTeardownEvidence(
  workspaceDb: Pick<WorkspaceDb, 'sqlite'>,
  input: RecordWorkerBackendTeardownEvidenceInput
): RuntimeEvidenceRecord {
  const checkpointLineage = workspaceDb.sqlite
    .prepare(
      `SELECT goal_id, task_id
      FROM worker_turn_checkpoints
      WHERE workspace_id = ? AND thread_id = ? AND turn_id = ?
      LIMIT 1`
    )
    .get(input.workspaceId, input.threadId, input.turnId) as
    | { goal_id: string | null; task_id: string | null }
    | undefined;
  const stopReason = 'completed';
  const record = RuntimeEvidenceRecordSchema.parse({
    id: workerBackendTeardownEvidenceId(input.packageSnapshotId),
    workspaceId: input.workspaceId,
    threadId: input.threadId,
    turnId: input.turnId,
    goalId: checkpointLineage?.goal_id ?? null,
    taskId: checkpointLineage?.task_id ?? null,
    launchId: input.launchId,
    backendType: input.backendType,
    backendVersion: input.backendVersion,
    placement: input.placement,
    phase: 'teardown',
    summary: 'Worker backend teardown succeeded.',
    policyDigest: null,
    workerImage: input.workerImage,
    sandboxSummary: null,
    capabilitySummary: 'worker backend teardown',
    uploadManifest: [],
    downloadManifest: [],
    transcriptSummary: null,
    workspaceChangeSummary: null,
    controlSummary: 'Backend cleanup completed.',
    outcome: input.outcome,
    exitCode: null,
    signal: null,
    stopReason,
    errorCode: null,
    errorMessage: null,
    redactedStdoutSummary: null,
    redactedStderrSummary: null,
    evidenceBundleIds: [],
    contentDigests: [
      `sha256:${createHash('sha256')
        .update(
          JSON.stringify({
            backendType: input.backendType,
            backendVersion: input.backendVersion,
            outcome: input.outcome,
            packageSnapshotId: input.packageSnapshotId,
            stopReason,
          })
        )
        .digest('hex')}`,
    ],
    requiredFeatures: ['runtime.evidence.v1'],
    createdAt: input.completedAt,
    startedAt: null,
    completedAt: input.completedAt,
    collectedAt: input.completedAt,
  });

  return insertRuntimeEvidence(workspaceDb, record);
}

/**
 * Records normalized runtime evidence for a terminal worker checkpoint.
 *
 * @param workspaceDb Open workspace database handle.
 * @param checkpoint Terminal worker checkpoint.
 * @returns Stored runtime evidence record.
 */
export function recordWorkerCheckpointRuntimeEvidence(
  workspaceDb: Pick<WorkspaceDb, 'sqlite'>,
  checkpoint: WorkerCheckpointRecord
): RuntimeEvidenceRecord {
  const record = RuntimeEvidenceRecordSchema.parse({
    id: createRuntimeEvidenceId(checkpoint.checkpointId),
    workspaceId: checkpoint.workspaceId,
    threadId: checkpoint.threadId,
    turnId: checkpoint.turnId,
    goalId: checkpoint.goalId,
    taskId: checkpoint.taskId,
    launchId: checkpoint.workerSessionId,
    backendType: checkpoint.workerSessionId ? 'openshell' : null,
    backendVersion: null,
    placement: 'local',
    phase: 'checkpoint',
    summary: `Worker checkpoint terminal: ${checkpoint.stage}.`,
    policyDigest: null,
    workerImage: null,
    sandboxSummary: null,
    capabilitySummary: 'worker turn checkpoint',
    uploadManifest: [],
    downloadManifest: [],
    transcriptSummary: summarizeCheckpointDiagnostics(checkpoint.diagnosticsSummary),
    workspaceChangeSummary: null,
    controlSummary: null,
    outcome: checkpoint.stage === 'completed' ? 'succeeded' : 'failed',
    exitCode: checkpoint.stage === 'completed' ? 0 : null,
    signal: null,
    stopReason: checkpoint.stopReason,
    errorCode: null,
    errorMessage: null,
    redactedStdoutSummary: null,
    redactedStderrSummary:
      checkpoint.stage === 'failed'
        ? checkpointFailureSummary(checkpoint.diagnosticsSummary)
        : null,
    evidenceBundleIds: [],
    contentDigests: [digestRuntimeEvidence(checkpoint)],
    requiredFeatures: ['runtime.evidence.v1'],
    createdAt: checkpoint.updatedAt,
    startedAt: null,
    completedAt: checkpoint.updatedAt,
    collectedAt: checkpoint.updatedAt,
  });

  return insertRuntimeEvidence(workspaceDb, record);
}

/**
 * Records normalized runtime evidence for workspace materialization readiness.
 *
 * @param workspaceDb Open workspace database handle.
 * @param record Durable materialization record.
 * @returns Stored runtime evidence record.
 */
export function recordMaterializationRuntimeEvidence(
  workspaceDb: Pick<WorkspaceDb, 'sqlite'>,
  record: WorkspaceMaterializationRecord
): RuntimeEvidenceRecord {
  const runtimeEvidence = RuntimeEvidenceRecordSchema.parse({
    id: createRuntimeEvidenceId(record.id),
    workspaceId: record.workspaceId,
    threadId: null,
    turnId: null,
    goalId: null,
    taskId: null,
    // Materialization retains a native worker handle, not a logical AgentSession owner.
    launchId: null,
    backendType: record.backendKind,
    backendVersion: materializationBackendVersion(record),
    placement: 'unknown',
    phase: 'capability-negotiation',
    summary: `Workspace materialization recorded: strategy ${record.strategy}, backend ${record.backendKind}`,
    policyDigest: record.policyDigest,
    workerImage: null,
    sandboxSummary: `materialized root ${record.materializedRootRef}`,
    capabilitySummary: materializationCapabilitySummary(record),
    uploadManifest: [],
    downloadManifest: [],
    transcriptSummary: null,
    workspaceChangeSummary: null,
    controlSummary: null,
    outcome: 'succeeded',
    exitCode: null,
    signal: null,
    stopReason: null,
    errorCode: null,
    errorMessage: null,
    redactedStdoutSummary: null,
    redactedStderrSummary: null,
    evidenceBundleIds: [`evb_workspace_materialization_${record.id}`],
    contentDigests: [record.policyDigest],
    requiredFeatures: ['runtime.evidence.v1'],
    createdAt: record.createdAt,
    startedAt: record.createdAt,
    completedAt: record.createdAt,
    collectedAt: record.createdAt,
  });

  return insertRuntimeEvidence(workspaceDb, runtimeEvidence);
}

/**
 * Lists workspace runtime evidence in durable order.
 *
 * @param workspaceDb Open workspace database handle.
 * @param workspaceId Workspace id to list.
 * @returns Runtime evidence rows.
 */
export function listWorkspaceRuntimeEvidence(
  workspaceDb: Pick<WorkspaceDb, 'sqlite'>,
  workspaceId: string
): RuntimeEvidenceRecord[] {
  return (
    workspaceDb.sqlite
      .prepare(
        `SELECT schema_version AS schemaVersion, *
        FROM runtime_evidence
        WHERE workspace_id = ?
        ORDER BY created_at, runtime_evidence_id`
      )
      .all(workspaceId) as RuntimeEvidenceRow[]
  ).map(runtimeEvidenceFromRow);
}

/**
 * Reads the runtime evidence recorded for one worker checkpoint.
 *
 * The id is the same deterministic key recordWorkerCheckpointRuntimeEvidence writes.
 * A missing row means that checkpoint was never promoted to a terminal stage.
 *
 * @param workspaceDb Open workspace database handle.
 * @param checkpointId Stable worker checkpoint id.
 * @returns Retained runtime evidence, or null when no row exists.
 */
export function readWorkerCheckpointRuntimeEvidence(
  workspaceDb: Pick<WorkspaceDb, 'sqlite'>,
  checkpointId: string
): RuntimeEvidenceRecord | null {
  const row = workspaceDb.sqlite
    .prepare(
      `SELECT schema_version AS schemaVersion, *
      FROM runtime_evidence
      WHERE runtime_evidence_id = ?`
    )
    .get(createRuntimeEvidenceId(checkpointId)) as RuntimeEvidenceRow | undefined;
  return row ? runtimeEvidenceFromRow(row) : null;
}

/** Allowlisted last observation for one exact run; this conveys no runtime liveness or raw evidence body. */
export function readLatestThreadRuntimeObservation(
  workspaceDb: Pick<WorkspaceDb, 'sqlite'>,
  workspaceId: string,
  threadId: string,
  turnId: string,
  nowMs = Date.now()
) {
  const row = workspaceDb.sqlite
    .prepare(`SELECT schema_version AS schemaVersion,* FROM runtime_evidence
    WHERE workspace_id=? AND thread_id=? AND turn_id=? ORDER BY created_at DESC,runtime_evidence_id DESC LIMIT 1`)
    .get(workspaceId, threadId, turnId) as RuntimeEvidenceRow | undefined;
  if (!row) return null;
  const evidence = runtimeEvidenceFromRow(row);
  if (
    evidence.requiredFeatures.some(
      (feature) => !['runtime.evidence.v1', 'worker.runtime-provenance.v1'].includes(feature)
    )
  )
    throw new TypeError('Unsupported runtime observation features.');
  const observedAt =
    evidence.collectedAt ?? evidence.completedAt ?? evidence.startedAt ?? evidence.createdAt;
  return {
    phase: evidence.phase,
    outcome: evidence.outcome,
    placement: evidence.placement,
    observedAt,
    ageSeconds: Math.max(0, Math.floor((nowMs - Date.parse(observedAt)) / 1000)),
  };
}

/**
 * Replays imported workspace runtime evidence rows.
 *
 * @param workspaceDb Open target workspace database handle.
 * @param records Runtime evidence rows to import.
 */
export function importWorkspaceRuntimeEvidence(
  workspaceDb: Pick<WorkspaceDb, 'sqlite'>,
  records: readonly RuntimeEvidenceRecord[]
): void {
  for (const record of records) {
    insertRuntimeEvidence(workspaceDb, StoredRuntimeEvidenceV1Schema.parse(record));
  }
}

function createRuntimeEvidenceId(checkpointId: string): string {
  return `rte_${createHash('sha256').update(checkpointId).digest('hex').slice(0, 24)}`;
}

/** Names the single teardown record for the original package. */
export function workerBackendTeardownEvidenceId(packageSnapshotId: string): string {
  return createRuntimeEvidenceId(`worker-backend-teardown:${packageSnapshotId}`);
}

/**
 * Returns the deterministic RuntimeEvidence id for one provenance package snapshot.
 *
 * @param packageSnapshotId Package snapshot that owns the evidence.
 * @returns Deterministic runtime evidence id.
 */
export function createWorkerRuntimeProvenanceEvidenceId(packageSnapshotId: string): string {
  return createRuntimeEvidenceId(`worker-runtime-provenance:${packageSnapshotId}`);
}

function materializationBackendVersion(record: WorkspaceMaterializationRecord): string | null {
  const version = record.readinessEvidence
    .map((evidence) => evidence.ref)
    .find((ref) => ref.startsWith('version:'));

  return version ? version.slice('version:'.length) : null;
}

function materializationCapabilitySummary(record: WorkspaceMaterializationRecord): string | null {
  const summary = [...new Set(record.readinessEvidence.map((evidence) => evidence.kind))].join(
    ', '
  );

  return summary || null;
}

function digestRuntimeEvidence(checkpoint: WorkerCheckpointRecord): string {
  return `sha256:${createHash('sha256')
    .update(
      JSON.stringify({
        checkpointId: checkpoint.checkpointId,
        stage: checkpoint.stage,
        stopReason: checkpoint.stopReason,
        updatedAt: checkpoint.updatedAt,
      })
    )
    .digest('hex')}`;
}

function summarizeCheckpointDiagnostics(diagnosticsSummary: string | null): string | null {
  if (!diagnosticsSummary) {
    return null;
  }

  try {
    const parsed = JSON.parse(diagnosticsSummary) as {
      artifactIds?: unknown[];
      itemIds?: unknown[];
    };
    const itemCount = Array.isArray(parsed.itemIds) ? parsed.itemIds.length : 0;
    const artifactCount = Array.isArray(parsed.artifactIds) ? parsed.artifactIds.length : 0;

    return itemCount > 0 || artifactCount > 0
      ? `${itemCount} item${itemCount === 1 ? '' : 's'}, ${artifactCount} artifact${artifactCount === 1 ? '' : 's'}`
      : null;
  } catch {
    return null;
  }
}

/**
 * Reads the product-safe failure summary without exposing checkpoint recovery metadata.
 *
 * @param diagnosticsSummary Redacted checkpoint diagnostics.
 * @returns Structured failure summary, legacy redacted text, or null.
 */
function checkpointFailureSummary(diagnosticsSummary: string | null): string | null {
  if (!diagnosticsSummary) {
    return null;
  }

  try {
    const parsed = JSON.parse(diagnosticsSummary) as { failureSummary?: unknown } | null;
    return parsed && typeof parsed.failureSummary === 'string' && parsed.failureSummary.length > 0
      ? parsed.failureSummary
      : null;
  } catch {
    return diagnosticsSummary;
  }
}

function runtimeEvidenceFromRow(row: RuntimeEvidenceRow): RuntimeEvidenceRecord {
  readRetainedV1(row, () => undefined);
  return StoredRuntimeEvidenceV1Schema.parse({
    id: row.runtime_evidence_id,
    workspaceId: row.workspace_id,
    threadId: row.thread_id,
    turnId: row.turn_id,
    goalId: row.goal_id,
    taskId: row.task_id,
    launchId: row.launch_id,
    backendType: row.backend_type,
    backendVersion: row.backend_version,
    placement: row.placement,
    phase: row.phase,
    summary: row.summary,
    policyDigest: row.policy_digest,
    workerImage: row.worker_image,
    sandboxSummary: row.sandbox_summary,
    capabilitySummary: row.capability_summary,
    uploadManifest: JSON.parse(row.upload_manifest_json) as unknown,
    downloadManifest: JSON.parse(row.download_manifest_json) as unknown,
    transcriptSummary: row.transcript_summary,
    workspaceChangeSummary: row.workspace_change_summary,
    controlSummary: row.control_summary,
    outcome: row.outcome,
    exitCode: row.exit_code,
    signal: row.signal,
    stopReason: row.stop_reason,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    redactedStdoutSummary: row.redacted_stdout_summary,
    redactedStderrSummary: row.redacted_stderr_summary,
    evidenceBundleIds: JSON.parse(row.evidence_bundle_ids_json) as unknown,
    contentDigests: JSON.parse(row.content_digests_json) as unknown,
    requiredFeatures: JSON.parse(row.required_features_json) as unknown,
    createdAt: row.created_at,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    collectedAt: row.collected_at,
  });
}

/** Keeps the immutable replay comparison and insertion on the same supplied owning SQLite handle. */
function insertRuntimeEvidence(
  workspaceDb: Pick<WorkspaceDb, 'sqlite'>,
  input: RuntimeEvidenceRecord
): RuntimeEvidenceRecord {
  const record = StoredRuntimeEvidenceV1Schema.parse(input);
  const existingRow = workspaceDb.sqlite
    .prepare(
      'SELECT schema_version AS schemaVersion, * FROM runtime_evidence WHERE runtime_evidence_id = ?'
    )
    .get(record.id) as RuntimeEvidenceRow | undefined;
  if (existingRow) {
    const existing = runtimeEvidenceFromRow(existingRow);
    if (JSON.stringify(existing) !== JSON.stringify(record)) {
      throw new Error(`Runtime evidence replay conflict: ${record.id}`);
    }
    return existing;
  }
  workspaceDb.sqlite
    .prepare(
      `INSERT INTO runtime_evidence (
        schema_version,
        runtime_evidence_id,
        workspace_id,
        thread_id,
        turn_id,
        goal_id,
        task_id,
        launch_id,
        backend_type,
        backend_version,
        placement,
        phase,
        summary,
        policy_digest,
        worker_image,
        sandbox_summary,
        capability_summary,
        upload_manifest_json,
        download_manifest_json,
        transcript_summary,
        workspace_change_summary,
        control_summary,
        outcome,
        exit_code,
        signal,
        stop_reason,
        error_code,
        error_message,
        redacted_stdout_summary,
        redacted_stderr_summary,
        evidence_bundle_ids_json,
        content_digests_json,
        required_features_json,
        created_at,
        started_at,
        completed_at,
        collected_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      writeRetainedV1({}).schemaVersion,
      record.id,
      record.workspaceId,
      record.threadId,
      record.turnId,
      record.goalId,
      record.taskId,
      record.launchId,
      record.backendType,
      record.backendVersion,
      record.placement,
      record.phase,
      record.summary,
      record.policyDigest,
      record.workerImage,
      record.sandboxSummary,
      record.capabilitySummary,
      JSON.stringify(record.uploadManifest),
      JSON.stringify(record.downloadManifest),
      record.transcriptSummary,
      record.workspaceChangeSummary,
      record.controlSummary,
      record.outcome,
      record.exitCode,
      record.signal,
      record.stopReason,
      record.errorCode,
      record.errorMessage,
      record.redactedStdoutSummary,
      record.redactedStderrSummary,
      JSON.stringify(record.evidenceBundleIds),
      JSON.stringify(record.contentDigests),
      JSON.stringify(record.requiredFeatures),
      record.createdAt,
      record.startedAt,
      record.completedAt,
      record.collectedAt
    );

  return record;
}

/** The recovery writer and the registered Workspace reader decide from the same original journal. */
export function readWorkerTerminalFacts(
  workspaceDb: WorkspaceDb,
  turnId: string,
  outcome: 'completed' | 'failed' | 'cancelled' | 'interrupted',
  attemptId?: string
) {
  const roots = listWorkspaceExecutionIdsByWorkId(workspaceDb, turnId);
  if (roots.length === 0) return null;
  if (roots.length !== 1)
    throw new Error('Worker terminal publication requires its original unique execution.');
  const ref = {
    owner: { kind: 'workspace' as const, workspaceId: workspaceDb.workspaceId },
    executionId: roots[0]!.id,
  };
  const root = readExecutionJournalRoot(workspaceDb, ref);
  if (
    root.definitionVersion !== WORKSPACE_WORKER_TURN_EXECUTION_DEFINITION ||
    root.workId !== turnId
  )
    throw new Error('Worker terminal journal definition or lineage conflicts.');
  const obligations = workspaceDb.sqlite
    .prepare(`SELECT step_id AS id, state, json_extract(control_json,'$.kind') AS kind,
      json_extract(control_json,'$.attemptId') AS attemptId FROM control_execution_steps
      WHERE execution_id=? AND json_extract(control_json,'$.kind') IN ('terminal-publication','release')`)
    .all(ref.executionId) as {
    id: string;
    kind: string;
    state: string;
    attemptId: string | null;
  }[];
  const terminals = obligations.filter((step) => step.kind === 'terminal-publication');
  const terminal = terminals.filter((step) =>
    attemptId === undefined
      ? terminals.length === 1 || step.state !== 'cancelled'
      : step.attemptId === attemptId
  );
  const release = obligations.filter(
    (step) => step.kind === 'release' && step.attemptId === terminal[0]?.attemptId
  );
  if (terminal.length !== 1 || release.length !== 1)
    throw new Error('Worker terminal journal requires original terminal and release obligations.');
  const terminalStep = readExecutionJournalInvocation(workspaceDb, {
    execution: ref,
    stepId: terminal[0]!.id,
  });
  const releaseStep = readExecutionJournalInvocation(workspaceDb, {
    execution: ref,
    stepId: release[0]!.id,
  });
  const evidence = listWorkspaceRuntimeEvidence(workspaceDb, workspaceDb.workspaceId).filter(
    (record) => record.turnId === turnId
  );
  if (!['failed', 'cancelled', 'interrupted'].includes(outcome) && !evidence.length)
    throw new Error('Worker terminal publication requires actual runtime evidence.');
  const publication = {
    execution: {
      executionId: ref.executionId,
      terminalStepId: terminal[0]!.id,
      cleanupStepId: release[0]!.id,
      expectedRevision: root.revision,
    },
    evidence: evidence.map((record) => writeRetainedV1(record)),
  } satisfies TerminalTurnPublication;
  return { publication, root, terminal: terminalStep, release: releaseStep };
}

/** A release refusal cancels only the original terminal obligation paired with an open release. */
export function readWorkerTerminalFence(
  workspaceDb: WorkspaceDb,
  input: { readonly turnId: string; readonly attemptId: string; readonly refusalRef: string }
) {
  const facts = readWorkerTerminalFacts(workspaceDb, input.turnId, 'failed', input.attemptId);
  if (!facts) throw new Error('Worker terminal publication requires its original execution.');
  const { root, terminal, release } = facts;
  const execution = root.ref;
  const fence = {
    workspaceId: workspaceDb.workspaceId,
    executionId: execution.executionId,
    stepId: terminal.ref.stepId,
  };
  if (
    root.phase !== 'open' ||
    terminal.control.attemptId !== input.attemptId ||
    release.control.attemptId !== input.attemptId ||
    release.state !== 'intent'
  )
    throw new Error('Sandbox release refusal no longer owns the original Workspace Turn.');
  if (
    terminal.state === 'cancelled' &&
    terminal.control.outputRefs.length === 1 &&
    terminal.control.outputRefs[0] === input.refusalRef
  )
    return { fence, settlement: null };
  if (terminal.state !== 'intent')
    throw new Error('Sandbox release refusal lost the Workspace terminal publication race.');
  const row = workspaceDb.sqlite
    .prepare(
      'SELECT span_json AS span FROM control_execution_steps WHERE execution_id = ? AND step_id = ?'
    )
    .get(execution.executionId, terminal.ref.stepId) as { span: string };
  const span = decodeExecutionJournalSpan(JSON.parse(row.span));
  return {
    fence,
    settlement: {
      ref: terminal.ref,
      expectedExecutionRevision: root.revision,
      state: 'cancelled' as const,
      outputRefs: [input.refusalRef],
      span: {
        ...span,
        endTimeUnixNano: BigInt(Date.now()) * 1_000_000n,
        status: { code: 'ERROR' as const },
      },
      nextPhase: root.phase,
      terminalCause: root.terminalCause,
      exclusionRefs: root.exclusionRefs,
    },
  };
}
