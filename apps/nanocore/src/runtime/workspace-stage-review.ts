import { getCoreStorageClient } from '../storage/core-write-entry.js';
import type { WorkspaceDb } from '../storage/db.js';
import { CORE_CALLER, type StorageCaller } from '../storage/storage-caller.js';
import {
  type ControlWorkspaceStageReview,
  ControlWorkspaceStageReviewSchema,
} from '../storage/workspace-stage-review-codecs.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { filesSyncStorageOperations } from '../storage-operations/files.js';

/** Publishes the original complete StageReview off-Main through the shared storage worker. */
export async function publishWorkspaceStageReview(
  db: Pick<WorkspaceDb, 'dataRoot' | 'workspaceId'>,
  input: ControlWorkspaceStageReview,
  caller: StorageCaller = CORE_CALLER
): Promise<void> {
  const exact = ControlWorkspaceStageReviewSchema.parse(input);
  if (exact.workspaceId !== db.workspaceId) throw new Error('Workspace stage scope mismatch.');
  const target = await workspaceTarget(db.dataRoot, db.workspaceId, { access: 'write' });
  await getCoreStorageClient(db.dataRoot).write(
    target,
    filesSyncStorageOperations.ops.stageReviewPublish,
    { workspaceId: db.workspaceId, caller, stageReview: exact }
  );
}
