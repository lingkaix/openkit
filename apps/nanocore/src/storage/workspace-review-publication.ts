import type {
  StagedWorkspaceReview,
  WorkspaceApplyResult,
  WorkspaceSyncReviewItem,
} from '@openkit/protocol/retained';
import { OperationError } from '../operation-error-core.js';
import { filesSyncStorageOperations } from '../storage-operations/files.js';
import { getCoreStorageClient } from './core-write-entry.js';
import type { WorkspaceDb } from './db.js';
import { CORE_CALLER, type StorageCaller } from './storage-caller.js';
import {
  type ControlWorkspaceReviewDecision,
  ControlWorkspaceReviewDecisionSchema,
  type ControlWorkspaceReviewFinish,
  ControlWorkspaceReviewFinishSchema,
} from './workspace-review-codecs.js';
import { workspaceTarget } from './workspace-target.js';

/** Publishes the original nonaccepted Review/Audit tuple through the shared storage worker. */
export async function publishWorkspaceReviewDecision(
  workspaceDb: Pick<WorkspaceDb, 'dataRoot' | 'workspaceId'>,
  input: ControlWorkspaceReviewDecision,
  _changeSetId: string,
  beforeSubmit: () => void,
  caller: StorageCaller = CORE_CALLER
): Promise<WorkspaceSyncReviewItem> {
  const parsed = ControlWorkspaceReviewDecisionSchema.parse(input);
  const target = await workspaceTarget(workspaceDb.dataRoot, workspaceDb.workspaceId, {
    access: 'write',
  });
  beforeSubmit();
  const outcome = await getCoreStorageClient(workspaceDb.dataRoot).write(
    target,
    filesSyncStorageOperations.ops.reviewDecide,
    { workspaceId: workspaceDb.workspaceId, caller, decision: parsed }
  );
  return outcome.value;
}

/** Publishes the complete original accepted finish through the shared storage worker. */
export async function publishWorkspaceReviewFinish(
  workspaceDb: Pick<WorkspaceDb, 'dataRoot' | 'workspaceId'>,
  input: ControlWorkspaceReviewFinish,
  caller: StorageCaller = CORE_CALLER
): Promise<{
  readonly review: StagedWorkspaceReview;
  readonly workspaceApplyResult: WorkspaceApplyResult;
}> {
  const parsed = ControlWorkspaceReviewFinishSchema.parse(input);
  const target = await workspaceTarget(workspaceDb.dataRoot, workspaceDb.workspaceId, {
    access: 'write',
  });
  const outcome = await getCoreStorageClient(workspaceDb.dataRoot).write(
    target,
    filesSyncStorageOperations.ops.reviewFinish,
    { workspaceId: workspaceDb.workspaceId, caller, finish: parsed }
  );
  if (outcome.value.outcome === 'refused') {
    const { code, blockingTurnId } = outcome.value;
    if (code === 'review_superseded') {
      throw new OperationError(
        'review_superseded',
        'This review was replaced by a newer change on this work slot.',
        409
      );
    }
    if (code === 'slot_collection_active') {
      throw new OperationError(
        'slot_collection_active',
        blockingTurnId
          ? `Cannot accept while Turn ${blockingTurnId} still has uncollected files on this work slot.`
          : 'Cannot accept while file collection is still active on this work slot.',
        409,
        blockingTurnId ? { details: { blockingTurnId } } : undefined
      );
    }
    throw new OperationError(
      'base_changed',
      'Workspace snapshot accepted base changed during apply.',
      409
    );
  }
  return {
    review: outcome.value.review,
    workspaceApplyResult: outcome.value.workspaceApplyResult,
  };
}
