export { listWorkerOutputManifests } from '../storage/workspace-handoff-read.js';
export { updateBackendWorkspaceHandleCleanupStatus } from '../storage/workspace-materialization-records.js';

import { listWorkerOutputManifests } from '../storage/workspace-handoff-read.js';

export {
  listBackendWorkspaceHandles,
  listWorkspaceInputSnapshots,
  listWorkspaceMaterializationRecords,
  requireCompleteBackendWorkspaceHandleHandoff,
} from '../storage/workspace-handoff-read.js';

import {
  listBackendWorkspaceHandles,
  listPayloadRows,
  listWorkspaceInputSnapshots,
  listWorkspaceMaterializationRecords,
} from '../storage/workspace-handoff-read.js';

export type { RecordWorkspaceSyncReviewInput } from '../storage/workspace-stage-review-records.js';

import {
  recordWorkspaceInputSnapshot,
  recordWorkspaceMaterializationRecord,
} from '../storage/workspace-materialization-records.js';
import { listWorkspaceSyncReviews } from '../storage/workspace-review-records.js';

export {
  getWorkspaceSyncReview,
  listWorkspaceSyncReviews,
  parseWorkspaceSyncReviewItem,
  type UpdateWorkspaceSyncReviewDecisionInput,
  updateWorkspaceSyncReviewDecision,
} from '../storage/workspace-review-records.js';

import {
  type BackendWorkspaceHandle,
  type StagedWorkspaceReview,
  type WorkerOutputManifest,
  type WorkspaceChangeSet,
  WorkspaceChangeSetReaderSchema,
  type WorkspaceInputSnapshot,
  type WorkspaceMaterializationRecord,
  type WorkspaceSyncReviewPatchPayload,
} from '@openkit/protocol/retained';
import type { StorageReadTx, StorageWriteTx } from '../storage/core-write-operation-table.js';
import type { WorkspaceDb } from '../storage/db.js';

/** Exported staged review row without duplicating its backing change set. */
export interface ExportedStagedWorkspaceReview {
  /** Artifact id that carries review artifacts. */
  readonly artifactId: string;
  /** Stored staged review payload. */
  readonly review: StagedWorkspaceReview;
  /** Optional redacted patch payload retained for review UX. */
  readonly patchPayload: WorkspaceSyncReviewPatchPayload | null;
}

/** Complete workspace sync row-family bundle for export. */
export interface ExportableWorkspaceSyncRecords {
  /** Durable input snapshots. */
  readonly inputSnapshots: readonly WorkspaceInputSnapshot[];
  /** Durable materialization records. */
  readonly materializationRecords: readonly WorkspaceMaterializationRecord[];
  /** Durable redacted backend workspace handles. */
  readonly backendWorkspaceHandles: readonly BackendWorkspaceHandle[];
  /** Durable worker output manifests. */
  readonly workerOutputManifests: readonly WorkerOutputManifest[];
  /** Durable worker-produced change sets. */
  readonly changeSets: readonly WorkspaceChangeSet[];
  /** Durable staged review rows. */
  readonly stagedReviews: readonly ExportedStagedWorkspaceReview[];
}

/**
 * Persists durable workspace input snapshots.
 *
 * @param workspaceDb Open workspace-scope database handle.
 * @param snapshots Input snapshots to persist.
 * @returns Stored input snapshots.
 */
export function recordWorkspaceInputSnapshots(
  tx: StorageWriteTx,
  snapshots: readonly WorkspaceInputSnapshot[]
): WorkspaceInputSnapshot[] {
  return snapshots.map((snapshot) => recordWorkspaceInputSnapshot(tx, snapshot));
}

/**
 * Persists durable workspace materialization records.
 *
 * @param tx Confined storage write transaction.
 * @param records Materialization records to persist.
 * @returns Stored materialization records.
 */
export function recordWorkspaceMaterializationRecords(
  tx: StorageWriteTx,
  records: readonly WorkspaceMaterializationRecord[]
): WorkspaceMaterializationRecord[] {
  return records.map((record) => recordWorkspaceMaterializationRecord(tx, record));
}

/**
 * Lists durable workspace change sets for one workspace.
 *
 * @param tx Confined storage read transaction.
 * @param workspaceId Workspace id.
 * @returns Stored change sets in newest-first order.
 */
export function listWorkspaceChangeSets(
  tx: StorageReadTx,
  workspaceId: string
): WorkspaceChangeSet[] {
  return listPayloadRows(tx, 'workspace_change_sets', workspaceId, WorkspaceChangeSetReaderSchema);
}

/**
 * Lists the full workspace synchronization row family in dependency order.
 *
 * @param tx Confined storage read transaction.
 * @param workspaceDb Open workspace-scope database handle for review projection.
 * @param workspaceId Workspace id.
 * @returns Exportable workspace sync row bundle.
 */
export function listExportableWorkspaceSyncRecords(
  tx: StorageReadTx,
  workspaceDb: Pick<WorkspaceDb, 'sqlite'>,
  workspaceId: string
): ExportableWorkspaceSyncRecords {
  return {
    inputSnapshots: [...listWorkspaceInputSnapshots(tx, workspaceId)].reverse(),
    materializationRecords: [...listWorkspaceMaterializationRecords(tx, workspaceId)].reverse(),
    backendWorkspaceHandles: [...listBackendWorkspaceHandles(tx, workspaceId)].reverse(),
    workerOutputManifests: [...listWorkerOutputManifests(tx, workspaceId)].reverse(),
    changeSets: [...listWorkspaceChangeSets(tx, workspaceId)].reverse(),
    stagedReviews: [...listWorkspaceSyncReviews(workspaceDb, workspaceId)]
      .reverse()
      .map((item) => ({
        artifactId: item.artifactId,
        patchPayload: item.patchPayload,
        review: item.review,
      })),
  };
}
