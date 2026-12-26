import { readRetainedV1, writeRetainedV1 } from '@openkit/protocol';
import {
  type WorkspaceInputSnapshot,
  WorkspaceInputSnapshotReaderSchema,
  WorkspaceInputSnapshotSchema,
  type WorkspaceMaterializationRecord,
  WorkspaceMaterializationRecordReaderSchema,
  WorkspaceMaterializationRecordSchema,
} from '@openkit/protocol/retained';
import type { StorageWriteTx } from '../storage/core-write-operation-table.js';

const HANDOFF_REFUSAL_PREFIXES = {
  snapshot_conflict: 'Workspace input snapshot replay conflict',
  materialization_conflict: 'Workspace materialization replay conflict',
  materialization_not_recorded: 'Workspace materialization was not recorded',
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

/** Persists one original materialization, preserving exact replay. */
export function recordWorkspaceMaterializationRecord(
  tx: StorageWriteTx,
  record: WorkspaceMaterializationRecord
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
  return parsed;
}
