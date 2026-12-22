import { createHash } from 'node:crypto';
import { readRetainedV1, writeRetainedV1 } from '@openkit/protocol';
import {
  type BackendWorkspaceHandle,
  BackendWorkspaceHandleReaderSchema,
  BackendWorkspaceHandleSchema,
  type EvidenceBundleRecord,
  type RuntimeEvidenceRecord,
  RuntimeEvidenceRecordSchema,
  type WorkspaceInputSnapshot,
  WorkspaceInputSnapshotReaderSchema,
  WorkspaceInputSnapshotSchema,
  type WorkspaceMaterializationRecord,
  WorkspaceMaterializationRecordReaderSchema,
  WorkspaceMaterializationRecordSchema,
} from '@openkit/protocol/retained';
import {
  type RuntimeEvidenceRow,
  runtimeEvidenceFromRow,
  StoredRuntimeEvidenceV1Schema,
} from '../runtime/runtime-evidence-v1.js';
import type { StorageWriteTx } from './core-write-operation-table.js';

const HANDOFF_REFUSAL_PREFIXES = {
  snapshot_conflict: 'Workspace input snapshot replay conflict',
  materialization_conflict: 'Workspace materialization replay conflict',
  materialization_not_recorded: 'Workspace materialization was not recorded',
  handle_conflict: 'Backend workspace handle replay conflict',
} as const;

/** Closed replay refusal for Workspace input snapshot and materialization handoffs. */
export class WorkspaceBackendHandoffRefusal extends Error {
  constructor(
    readonly code: keyof typeof HANDOFF_REFUSAL_PREFIXES,
    readonly recordId: string
  ) {
    super(`${HANDOFF_REFUSAL_PREFIXES[code]}: ${recordId}`);
  }
}

interface RecordWorkspaceMaterializationRecordOptions {
  readonly promoteEvidence?: boolean;
  readonly recordEvidence?: (bundle: EvidenceBundleRecord) => void;
}

/** Persists one original input snapshot, preserving exact replay. */
export function recordWorkspaceInputSnapshot(
  tx: StorageWriteTx,
  snapshot: WorkspaceInputSnapshot
): WorkspaceInputSnapshot {
  const parsed = WorkspaceInputSnapshotSchema.parse(snapshot);
  const existing = tx.get<{ schemaVersion: unknown; payload_json: string }>(
    `SELECT schema_version AS schemaVersion, payload_json
     FROM workspace_input_snapshots
     WHERE workspace_id = ? AND input_snapshot_id = ?`,
    parsed.workspaceId,
    parsed.id
  );
  if (existing) {
    const stored = WorkspaceInputSnapshotReaderSchema.parse(
      readRetainedV1(existing, () => JSON.parse(existing.payload_json)) as unknown
    );
    if (JSON.stringify(stored) !== JSON.stringify(parsed)) {
      throw new WorkspaceBackendHandoffRefusal('snapshot_conflict', parsed.id);
    }
    return stored;
  }
  tx.run(
    `INSERT INTO workspace_input_snapshots (
      schema_version,
      input_snapshot_id,
      workspace_id,
      resource_id,
      strategy,
      payload_json,
      created_at,
      updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    writeRetainedV1({}).schemaVersion,
    parsed.id,
    parsed.workspaceId,
    parsed.resourceId,
    parsed.strategy,
    JSON.stringify(parsed),
    parsed.createdAt,
    parsed.createdAt
  );
  return parsed;
}

/** Persists one original materialization with its handle and evidence. */
export function recordWorkspaceMaterializationRecord(
  tx: StorageWriteTx,
  record: WorkspaceMaterializationRecord,
  options: RecordWorkspaceMaterializationRecordOptions = {}
): WorkspaceMaterializationRecord {
  const parsed = WorkspaceMaterializationRecordSchema.parse(record);
  const existing = tx.get<{ schemaVersion: unknown; payload_json: string }>(
    `SELECT schema_version AS schemaVersion, payload_json
     FROM workspace_materialization_records
     WHERE workspace_id = ? AND materialization_record_id = ?`,
    parsed.workspaceId,
    parsed.id
  );
  if (existing) {
    const stored = WorkspaceMaterializationRecordReaderSchema.parse(
      readRetainedV1(existing, () => JSON.parse(existing.payload_json)) as unknown
    );
    if (JSON.stringify(stored) !== JSON.stringify(parsed)) {
      throw new WorkspaceBackendHandoffRefusal('materialization_conflict', parsed.id);
    }
  } else {
    const inserted = tx.run(
      `INSERT INTO workspace_materialization_records (
        schema_version,
        materialization_record_id,
        workspace_id,
        input_snapshot_id,
        package_snapshot_id,
        worker_session_id,
        strategy,
        payload_json,
        created_at,
        updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      writeRetainedV1({}).schemaVersion,
      parsed.id,
      parsed.workspaceId,
      parsed.inputSnapshotId,
      parsed.packageSnapshotId,
      parsed.workerSessionId,
      parsed.strategy,
      JSON.stringify(parsed),
      parsed.createdAt,
      parsed.createdAt
    );
    if (inserted.changes === 0) {
      throw new WorkspaceBackendHandoffRefusal('materialization_not_recorded', parsed.id);
    }
  }
  if (options.promoteEvidence === false) {
    return parsed;
  }

  recordBackendWorkspaceHandle(tx, inferBackendWorkspaceHandle(parsed), true);
  options.recordEvidence?.({
    id: `evb_workspace_materialization_${parsed.id}`,
    workspaceId: parsed.workspaceId,
    threadId: null,
    goalId: null,
    turnId: null,
    launchId: null,
    backendType: parsed.backendKind,
    sourceKind: 'workspace-materialization',
    summary: `Workspace materialization recorded: strategy ${parsed.strategy}, backend ${parsed.backendKind}`,
    rawEvidenceRefs: [],
    redactedEvidenceRefs: parsed.readinessEvidence,
    contentDigests: [parsed.policyDigest],
    retentionClass: 'workspace-audit',
    sensitivityClass: 'product-safe',
    importStatus: 'promoted',
    requiredFeatures: ['evidence.bundle.v1'],
    createdAt: parsed.createdAt,
  });
  recordMaterializationRuntimeEvidence(tx, parsed);
  return parsed;
}

/** Persists one original backend handle, preserving mutable cleanup progress on exact replay. */
export function recordBackendWorkspaceHandle(
  tx: StorageWriteTx,
  handle: BackendWorkspaceHandle,
  preserveCleanupProgress = false
): void {
  const parsed = BackendWorkspaceHandleSchema.parse(handle);
  const existing = tx.get<{ schemaVersion: unknown; payload_json: string }>(
    `SELECT schema_version AS schemaVersion, payload_json
     FROM backend_workspace_handles
     WHERE workspace_id = ? AND backend_workspace_handle_id = ?`,
    parsed.workspaceId,
    parsed.id
  );
  if (existing) {
    const stored = BackendWorkspaceHandleReaderSchema.parse(
      readRetainedV1(existing, () => JSON.parse(existing.payload_json)) as unknown
    );
    const replayed = preserveCleanupProgress
      ? { ...parsed, cleanupStatus: stored.cleanupStatus, updatedAt: stored.updatedAt }
      : parsed;
    if (JSON.stringify(stored) !== JSON.stringify(replayed)) {
      throw new WorkspaceBackendHandoffRefusal('handle_conflict', parsed.id);
    }
    return;
  }
  tx.run(
    `INSERT INTO backend_workspace_handles (
      schema_version,
      backend_workspace_handle_id,
      workspace_id,
      materialization_record_id,
      backend_kind,
      package_snapshot_id,
      worker_session_id,
      payload_json,
      created_at,
      updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    writeRetainedV1({}).schemaVersion,
    parsed.id,
    parsed.workspaceId,
    parsed.materializationRecordId,
    parsed.backendKind,
    parsed.packageSnapshotId,
    parsed.workerSessionId,
    JSON.stringify(parsed),
    parsed.createdAt,
    parsed.updatedAt
  );
}

/** Derives the original redacted handle from a materialization. */
function inferBackendWorkspaceHandle(
  record: WorkspaceMaterializationRecord
): BackendWorkspaceHandle {
  return BackendWorkspaceHandleSchema.parse({
    backendKind: record.backendKind,
    cleanupStatus: 'pending',
    createdAt: record.createdAt,
    id: `bwh_${record.id}`,
    materializationRecordId: record.id,
    packageSnapshotId: record.packageSnapshotId,
    retention: 'until-reconciliation',
    transportRefs: [{ kind: 'materialized-root', ref: record.materializedRootRef }],
    updatedAt: record.createdAt,
    workerSessionId: record.workerSessionId,
    workspaceId: record.workspaceId,
  });
}

/**
 * Updates backend workspace handle cleanup status for one AEP package.
 *
 * @param workspaceDb Open workspace-scope database handle.
 * @param workspaceId Workspace id.
 * @param packageSnapshotId AEP package snapshot id stored on backend handles.
 * @param cleanupStatus New cleanup status.
 * @param updatedAt Update timestamp.
 * @returns Updated backend handles in stable order.
 */
export function updateBackendWorkspaceHandleCleanupStatus(
  tx: StorageWriteTx,
  workspaceId: string,
  packageSnapshotId: string,
  cleanupStatus: BackendWorkspaceHandle['cleanupStatus'],
  updatedAt: string
): BackendWorkspaceHandle[] {
  const rows = tx.all<{ schemaVersion: unknown; payload_json: string }>(
    `SELECT schema_version AS schemaVersion, payload_json
     FROM backend_workspace_handles
     WHERE workspace_id = ? AND package_snapshot_id = ?
     ORDER BY created_at ASC, backend_workspace_handle_id ASC`,
    workspaceId,
    packageSnapshotId
  );
  const resolved = rows.map((row) => {
    const handle = BackendWorkspaceHandleReaderSchema.parse(
      readRetainedV1(row, () => JSON.parse(row.payload_json)) as unknown
    );
    const effectiveCleanupStatus =
      cleanupStatus === 'retained' && ['cleaned', 'failed'].includes(handle.cleanupStatus)
        ? handle.cleanupStatus
        : cleanupStatus;

    if (effectiveCleanupStatus === handle.cleanupStatus) {
      return { changed: false, handle, retained: row.payload_json };
    }

    return {
      changed: true,
      retained: row.payload_json,
      handle: BackendWorkspaceHandleSchema.parse({
        ...handle,
        cleanupStatus: effectiveCleanupStatus,
        updatedAt,
      }),
    };
  });

  for (const { changed, handle, retained } of resolved) {
    if (!changed) {
      continue;
    }
    tx.run(
      `UPDATE backend_workspace_handles
       SET payload_json = ?, updated_at = ?
       WHERE workspace_id = ? AND backend_workspace_handle_id = ?`,
      JSON.stringify({
        ...JSON.parse(retained),
        cleanupStatus: handle.cleanupStatus,
        updatedAt: handle.updatedAt,
      }),
      updatedAt,
      workspaceId,
      handle.id
    );
  }

  return resolved.map(({ handle }) => handle);
}

function recordMaterializationRuntimeEvidence(
  tx: StorageWriteTx,
  record: WorkspaceMaterializationRecord
): RuntimeEvidenceRecord {
  const versionRef = record.readinessEvidence
    .map((evidence) => evidence.ref)
    .find((ref) => ref.startsWith('version:'));
  const capabilitySummary =
    [...new Set(record.readinessEvidence.map((evidence) => evidence.kind))].join(', ') || null;
  const runtimeEvidence = StoredRuntimeEvidenceV1Schema.parse(
    RuntimeEvidenceRecordSchema.parse({
      id: `rte_${createHash('sha256').update(record.id).digest('hex').slice(0, 24)}`,
      workspaceId: record.workspaceId,
      threadId: null,
      turnId: null,
      goalId: null,
      taskId: null,
      launchId: null,
      backendType: record.backendKind,
      backendVersion: versionRef ? versionRef.slice('version:'.length) : null,
      placement: 'unknown',
      phase: 'capability-negotiation',
      summary: `Workspace materialization recorded: strategy ${record.strategy}, backend ${record.backendKind}`,
      policyDigest: record.policyDigest,
      workerImage: null,
      sandboxSummary: `materialized root ${record.materializedRootRef}`,
      capabilitySummary,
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
    })
  );
  const existingRow = tx.get<RuntimeEvidenceRow>(
    'SELECT schema_version AS schemaVersion, * FROM runtime_evidence WHERE runtime_evidence_id = ?',
    runtimeEvidence.id
  );
  if (existingRow) {
    const existing = runtimeEvidenceFromRow(existingRow);
    if (JSON.stringify(existing) !== JSON.stringify(runtimeEvidence)) {
      throw new Error(`Runtime evidence replay conflict: ${runtimeEvidence.id}`);
    }
    return existing;
  }
  tx.run(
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
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    writeRetainedV1({}).schemaVersion,
    runtimeEvidence.id,
    runtimeEvidence.workspaceId,
    runtimeEvidence.threadId,
    runtimeEvidence.turnId,
    runtimeEvidence.goalId,
    runtimeEvidence.taskId,
    runtimeEvidence.launchId,
    runtimeEvidence.backendType,
    runtimeEvidence.backendVersion,
    runtimeEvidence.placement,
    runtimeEvidence.phase,
    runtimeEvidence.summary,
    runtimeEvidence.policyDigest,
    runtimeEvidence.workerImage,
    runtimeEvidence.sandboxSummary,
    runtimeEvidence.capabilitySummary,
    JSON.stringify(runtimeEvidence.uploadManifest),
    JSON.stringify(runtimeEvidence.downloadManifest),
    runtimeEvidence.transcriptSummary,
    runtimeEvidence.workspaceChangeSummary,
    runtimeEvidence.controlSummary,
    runtimeEvidence.outcome,
    runtimeEvidence.exitCode,
    runtimeEvidence.signal,
    runtimeEvidence.stopReason,
    runtimeEvidence.errorCode,
    runtimeEvidence.errorMessage,
    runtimeEvidence.redactedStdoutSummary,
    runtimeEvidence.redactedStderrSummary,
    JSON.stringify(runtimeEvidence.evidenceBundleIds),
    JSON.stringify(runtimeEvidence.contentDigests),
    JSON.stringify(runtimeEvidence.requiredFeatures),
    runtimeEvidence.createdAt,
    runtimeEvidence.startedAt,
    runtimeEvidence.completedAt,
    runtimeEvidence.collectedAt
  );
  return runtimeEvidence;
}
