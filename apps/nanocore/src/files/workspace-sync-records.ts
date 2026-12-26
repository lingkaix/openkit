export {
  listWorkerOutputManifests,
  listWorkspaceInputSnapshots,
  listWorkspaceMaterializationRecords,
} from './workspace-handoff-read.js';

import { listPayloadRows } from './workspace-handoff-read.js';

export {
  getWorkspaceSyncReview,
  listWorkspaceSyncReviews,
  parseWorkspaceSyncReviewItem,
  type UpdateWorkspaceSyncReviewDecisionInput,
  updateWorkspaceSyncReviewDecision,
} from './workspace-review-records.js';
export type { RecordWorkspaceSyncReviewInput } from './workspace-stage-review-records.js';

import {
  type WorkspaceChangeSet,
  WorkspaceChangeSetReaderSchema,
} from '@openkit/protocol/retained';
import type { StorageReadTx } from '../storage/core-write-operation-table.js';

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
