import { readRetainedV1 } from '@openkit/protocol';
import {
  type WorkerOutputManifest,
  WorkerOutputManifestReaderSchema,
  type WorkspaceInputSnapshot,
  WorkspaceInputSnapshotReaderSchema,
  type WorkspaceMaterializationRecord,
  WorkspaceMaterializationRecordReaderSchema,
} from '@openkit/protocol/retained';
import type { StorageReadTx } from '../storage/core-write-operation-table.js';

/**
 * Lists durable workspace input snapshots for one workspace.
 *
 * @param workspaceDb Open workspace-scope database handle.
 * @param workspaceId Workspace id.
 * @returns Stored input snapshots in newest-first order.
 */
export function listWorkspaceInputSnapshots(
  tx: StorageReadTx,
  workspaceId: string
): WorkspaceInputSnapshot[] {
  return listPayloadRows(
    tx,
    'workspace_input_snapshots',
    workspaceId,
    WorkspaceInputSnapshotReaderSchema
  );
}

/**
 * Lists durable workspace materialization records for one workspace.
 *
 * @param tx Confined storage read transaction.
 * @param workspaceId Workspace id.
 * @returns Stored materialization records in newest-first order.
 */
export function listWorkspaceMaterializationRecords(
  tx: StorageReadTx,
  workspaceId: string
): WorkspaceMaterializationRecord[] {
  return listPayloadRows(
    tx,
    'workspace_materialization_records',
    workspaceId,
    WorkspaceMaterializationRecordReaderSchema
  );
}

/** One input of a Worker, and the place where it was put for it. */
export interface WorkspaceHandoff {
  readonly input: WorkspaceInputSnapshot;
  readonly materialization: WorkspaceMaterializationRecord;
}

interface PayloadRow {
  readonly schemaVersion: unknown;
  readonly payload_json: string;
}

/** Reads the original pair for a Worker input. Conflicting indexed and retained facts prove no delivery. */
export function readWorkspaceHandoffInTx(
  tx: StorageReadTx,
  workspaceId: string,
  inputSnapshotId: string,
  materializationRecordId: string
): WorkspaceHandoff | null {
  const snapshot = tx.get<
    PayloadRow & { resource_id: string; strategy: string; created_at: string }
  >(
    `SELECT schema_version AS schemaVersion, payload_json, resource_id, strategy, created_at
     FROM workspace_input_snapshots WHERE workspace_id = ? AND input_snapshot_id = ?`,
    workspaceId,
    inputSnapshotId
  );
  const placement = tx.get<
    PayloadRow & {
      package_snapshot_id: string;
      worker_session_id: string;
      strategy: string;
      created_at: string;
    }
  >(
    `SELECT schema_version AS schemaVersion, payload_json, package_snapshot_id, worker_session_id,
            strategy, created_at FROM workspace_materialization_records
     WHERE workspace_id = ? AND materialization_record_id = ? AND input_snapshot_id = ?`,
    workspaceId,
    materializationRecordId,
    inputSnapshotId
  );
  if (!snapshot || !placement) return null;
  let input: WorkspaceInputSnapshot;
  let materialization: WorkspaceMaterializationRecord;
  try {
    input = payloadOf(snapshot, WorkspaceInputSnapshotReaderSchema);
    materialization = payloadOf(placement, WorkspaceMaterializationRecordReaderSchema);
  } catch {
    // A damaged or unsupported retained pair cannot establish what was handed to the Worker.
    return null;
  }
  if (
    input.id !== inputSnapshotId ||
    input.workspaceId !== workspaceId ||
    input.resourceId !== snapshot.resource_id ||
    input.strategy !== snapshot.strategy ||
    input.createdAt !== snapshot.created_at ||
    materialization.id !== materializationRecordId ||
    materialization.workspaceId !== workspaceId ||
    materialization.inputSnapshotId !== inputSnapshotId ||
    materialization.packageSnapshotId !== placement.package_snapshot_id ||
    materialization.workerSessionId !== placement.worker_session_id ||
    materialization.strategy !== placement.strategy ||
    materialization.createdAt !== placement.created_at
  )
    return null;
  return { input, materialization };
}

/** Reads what was put into the place of the Worker that one package belongs to. */
export function readMaterializationsOfPackage(
  tx: StorageReadTx,
  workspaceId: string,
  packageSnapshotId: string
): WorkspaceMaterializationRecord[] {
  return tx
    .all<PayloadRow>(
      `SELECT schema_version AS schemaVersion, payload_json FROM workspace_materialization_records
       WHERE workspace_id = ? AND package_snapshot_id = ?`,
      workspaceId,
      packageSnapshotId
    )
    .map((row) => payloadOf(row, WorkspaceMaterializationRecordReaderSchema));
}

function payloadOf<T>(row: PayloadRow, schema: { parse(value: unknown): T }): T {
  return schema.parse(readRetainedV1(row, () => JSON.parse(row.payload_json)) as unknown);
}

/**
 * Lists JSON payload rows from one workspace sync table.
 *
 * @param workspaceDb Open workspace-scope database handle.
 * @param tableName Workspace sync table name.
 * @param workspaceId Workspace id.
 * @param schema Payload schema parser.
 * @returns Parsed payloads in newest-first order.
 */
export function listPayloadRows<T>(
  tx: StorageReadTx,
  tableName:
    | 'workspace_input_snapshots'
    | 'workspace_materialization_records'
    | 'worker_output_manifests'
    | 'workspace_change_sets',
  workspaceId: string,
  schema: { parse(value: unknown): T }
): T[] {
  const steps = readPayloadRowsSteps(tx, tableName, workspaceId, schema);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/** Shares the original complete owner predicate in released native contributions. */
function* readPayloadRowsSteps<T>(
  tx: StorageReadTx,
  tableName:
    | 'workspace_input_snapshots'
    | 'workspace_materialization_records'
    | 'worker_output_manifests'
    | 'workspace_change_sets',
  workspaceId: string,
  schema: { parse(value: unknown): T }
): Generator<void, T[], void> {
  const result: T[] = [];
  let after: { createdAt: string; rowid: string } | undefined;
  for (;;) {
    const rows = tx.all<{
      pageRowid: string;
      pageCreatedAt: string;
      schemaVersion: unknown;
      payload_json: string;
    }>(
      `SELECT CAST(rowid AS TEXT) AS pageRowid, created_at AS pageCreatedAt,
        schema_version AS schemaVersion, payload_json
      FROM ${tableName}
      WHERE workspace_id = ?
        ${after ? 'AND (created_at > ? OR (created_at = ? AND rowid > ?))' : ''}
      ORDER BY created_at ASC, rowid ASC LIMIT 128`,
      workspaceId,
      ...(after ? [after.createdAt, after.createdAt, after.rowid] : [])
    );
    if (!rows.length) return result.reverse();
    const page = rows.map(({ pageRowid: _pageRowid, pageCreatedAt: _pageCreatedAt, ...row }) =>
      schema.parse(readRetainedV1(row, () => JSON.parse(row.payload_json)) as unknown)
    );
    result.push(...page);
    const last = rows.at(-1)!;
    after = { createdAt: last.pageCreatedAt, rowid: last.pageRowid };
    yield;
  }
}

/**
 * Lists durable worker output manifests for one workspace.
 *
 * @param tx Confined storage read transaction.
 * @param workspaceId Workspace id.
 * @returns Stored output manifests in newest-first order.
 */
export function listWorkerOutputManifests(
  tx: StorageReadTx,
  workspaceId: string
): WorkerOutputManifest[] {
  return listPayloadRows(
    tx,
    'worker_output_manifests',
    workspaceId,
    WorkerOutputManifestReaderSchema
  );
}
