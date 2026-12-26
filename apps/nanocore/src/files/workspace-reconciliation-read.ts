import { isDeepStrictEqual } from 'node:util';
import { readRetainedV1 } from '@openkit/protocol';
import type { WorkspaceReconciliationRecord } from '@openkit/protocol/retained';
import type { StorageReadTx } from '../storage/core-write-operation-table.js';
import {
  type readWorkspaceCollection,
  type WorkspaceCollectionIdentity,
  WorkspaceCollectionIdentitySchema,
} from './workspace-snapshot-chain.js';
import { StoredWorkspaceReconciliationRecordV1Schema } from './workspace-sync-outcomes-v1.js';

/**
 * Lists durable workspace reconciliation records for one workspace.
 *
 * @param workspaceDb Open workspace-scope database handle.
 * @param workspaceId Workspace id.
 * @returns Stored reconciliation records in newest-first order.
 */
export function listWorkspaceReconciliationRecords(
  tx: StorageReadTx,
  workspaceId: string
): WorkspaceReconciliationRecord[] {
  return tx
    .all<{ schemaVersion: unknown; payload_json: string }>(
      `SELECT schema_version AS schemaVersion,payload_json
       FROM workspace_reconciliation_records
       WHERE workspace_id = ?
       ORDER BY started_at ASC, reconciliation_record_id ASC`,
      workspaceId
    )
    .map((row) =>
      readRetainedV1(row, () =>
        StoredWorkspaceReconciliationRecordV1Schema.parse(JSON.parse(row.payload_json))
      )
    )
    .reverse();
}

/** Original backend facts that a destructive gate compares; a Native capture anchor carries them. */
interface WorkspaceCaptureGateAnchor {
  readonly attemptId: string;
  readonly workspaceId: string;
  readonly launchId: string;
  readonly packageSnapshotId: string;
  readonly backendSessionId: string;
  readonly sandboxBindingRef: string;
}

/** Recognizes an already resolved original capture without requiring its publication owner. */
export function matchesCompletedWorkspaceCaptureRecovery(
  record: WorkspaceReconciliationRecord,
  anchor: WorkspaceCaptureGateAnchor,
  identity: WorkspaceCollectionIdentity,
  receipt: Pick<NonNullable<ReturnType<typeof readWorkspaceCollection>>, 'result'>
): boolean {
  const summary = record.backendHandleSummary;
  return (
    record.stateAfter === 'recovered' &&
    record.stateBefore === 'requires-human' &&
    record.requiredHumanDecision === null &&
    record.retentionDecision === 'teardown-backend' &&
    record.finishedAt === receipt.result.collectedAt &&
    record.workspaceId === identity.workspaceId &&
    [anchor.attemptId, anchor.launchId, anchor.packageSnapshotId].every((id) =>
      record.affectedRecordIds.includes(id)
    ) &&
    summary.attemptId === anchor.attemptId &&
    summary.backendSessionId === anchor.backendSessionId &&
    summary.sandboxBindingRef === anchor.sandboxBindingRef &&
    isDeepStrictEqual(WorkspaceCollectionIdentitySchema.parse(summary.identity), identity) &&
    (summary.candidateDigest === null ||
      (receipt.result.outcome === 'candidate' && summary.candidateDigest === receipt.result.sha256))
  );
}
