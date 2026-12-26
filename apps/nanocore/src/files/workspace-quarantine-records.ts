import { readRetainedV1 } from '@openkit/protocol';
import type { WorkspaceQuarantineRecord } from '@openkit/protocol/retained';
import type { StorageReadTx } from '../storage/core-write-operation-table.js';
import { StoredWorkspaceQuarantineRecordV1Schema } from './workspace-sync-outcomes-v1.js';

interface WorkspaceQuarantineRecordRow {
  readonly schemaVersion: unknown;
  readonly payload_json: string;
}

/**
 * Lists durable workspace quarantine records for one workspace.
 *
 * @param tx Confined storage read transaction.
 * @param workspaceId Workspace id.
 * @returns Stored quarantine records in newest-first order.
 */
export function listWorkspaceQuarantineRecords(
  tx: StorageReadTx,
  workspaceId: string
): WorkspaceQuarantineRecord[] {
  return tx
    .all<WorkspaceQuarantineRecordRow>(
      `SELECT schema_version AS schemaVersion,payload_json
       FROM workspace_quarantine_records
       WHERE workspace_id = ?
       ORDER BY created_at ASC, quarantine_record_id ASC`,
      workspaceId
    )
    .map((row) =>
      readRetainedV1(row, () =>
        StoredWorkspaceQuarantineRecordV1Schema.parse(JSON.parse(row.payload_json))
      )
    )
    .reverse();
}
