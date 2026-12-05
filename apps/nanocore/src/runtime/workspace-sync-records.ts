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

export {
  type RecordWorkspaceSyncReviewInput,
  recordWorkerOutputManifest,
  recordWorkspaceSyncReview,
} from '../storage/workspace-stage-review-records.js';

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
} from '@openkit/app-api-schemas';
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
  workspaceDb: Pick<WorkspaceDb, 'sqlite'>,
  snapshots: readonly WorkspaceInputSnapshot[]
): WorkspaceInputSnapshot[] {
  return snapshots.map((snapshot) => recordWorkspaceInputSnapshot(workspaceDb, snapshot));
}

/**
 * Persists durable workspace materialization records.
 *
 * @param workspaceDb Open workspace-scope database handle.
 * @param records Materialization records to persist.
 * @returns Stored materialization records.
 */
export function recordWorkspaceMaterializationRecords(
  workspaceDb: WorkspaceDb,
  records: readonly WorkspaceMaterializationRecord[]
): WorkspaceMaterializationRecord[] {
  return workspaceDb.sqlite.transaction(() =>
    records.map((record) => recordWorkspaceMaterializationRecord(workspaceDb, record))
  )();
}

/**
 * Lists durable workspace change sets for one workspace.
 *
 * @param workspaceDb Open workspace-scope database handle.
 * @param workspaceId Workspace id.
 * @returns Stored change sets in newest-first order.
 */
export function listWorkspaceChangeSets(
  workspaceDb: Pick<WorkspaceDb, 'sqlite'>,
  workspaceId: string
): WorkspaceChangeSet[] {
  return listPayloadRows(
    workspaceDb,
    'workspace_change_sets',
    workspaceId,
    WorkspaceChangeSetReaderSchema
  );
}

/**
 * Lists the full workspace synchronization row family in dependency order.
 *
 * @param workspaceDb Open workspace-scope database handle.
 * @param workspaceId Workspace id.
 * @returns Exportable workspace sync row bundle.
 */
export function listExportableWorkspaceSyncRecords(
  workspaceDb: Pick<WorkspaceDb, 'sqlite'>,
  workspaceId: string
): ExportableWorkspaceSyncRecords {
  return {
    inputSnapshots: [...listWorkspaceInputSnapshots(workspaceDb, workspaceId)].reverse(),
    materializationRecords: [
      ...listWorkspaceMaterializationRecords(workspaceDb, workspaceId),
    ].reverse(),
    backendWorkspaceHandles: [...listBackendWorkspaceHandles(workspaceDb, workspaceId)].reverse(),
    workerOutputManifests: [...listWorkerOutputManifests(workspaceDb, workspaceId)].reverse(),
    changeSets: [...listWorkspaceChangeSets(workspaceDb, workspaceId)].reverse(),
    stagedReviews: [...listWorkspaceSyncReviews(workspaceDb, workspaceId)]
      .reverse()
      .map((item) => ({
        artifactId: item.artifactId,
        patchPayload: item.patchPayload,
        review: item.review,
      })),
  };
}
