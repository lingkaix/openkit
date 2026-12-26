import type {
  StagedWorkspaceReview,
  WorkspaceApplyResult,
  WorkspaceSyncReviewItem,
} from '@openkit/protocol/retained';
import { OperationError } from '../operation-error-core.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import type { WorkspaceDb } from '../storage/db.js';
import { CORE_CALLER, type StorageCaller } from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { filesSyncStorageOperations } from '../storage-operations/files.js';
import {
  type ControlWorkspaceReviewDecision,
  ControlWorkspaceReviewDecisionSchema,
  type ControlWorkspaceReviewFinish,
  ControlWorkspaceReviewFinishSchema,
} from './workspace-review-codecs.js';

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
    const { code, blockingTurnId, reason, detail } = outcome.value;
    if (code === 'review_superseded') {
      throw new OperationError(
        'review_superseded',
        'Newer files arrived on this place. Open the newer review; it includes these changes.',
        409
      );
    }
    if (code === 'recovery_required') {
      console.warn('Workspace review accept needs recovery.', {
        operation: 'files.review.finish',
        owner: 'Execution',
        check: detail ?? 'place-sandbox-state-unreadable',
        stage: 'execute',
      });
      throw new OperationError(
        'recovery_required',
        'Core cannot read the state of the Sandbox that holds these files. An operator must repair it.',
        409
      );
    }
    if (code === 'slot_collection_active') {
      const subject = blockingTurnId ? `Turn ${blockingTurnId}` : 'another run';
      const capitalizedSubject = blockingTurnId ? `Turn ${blockingTurnId}` : 'Another run';
      const message =
        reason === 'fenced_answer_held'
          ? `Core is still storing files that it received from ${subject}. Try again in a moment.`
          : reason === 'host_unreachable'
            ? `The Host that holds these files cannot be reached right now, so files from ${subject} may still arrive. Accept after the Host is back, or ask an administrator.`
            : reason === 'sandbox_stopping'
              ? `Core is still finishing cleanup and file collection for ${subject}. Accept after it finishes; any remaining changes will be in a newer review.`
              : reason === 'sandbox_lost'
                ? `Core is still confirming that the Sandbox of ${subject} has ended, so its files may still arrive. Try again later, or ask an administrator.`
                : `${capitalizedSubject} may still change or deliver files here. Accept after its files are collected; its changes will be in a newer review.`;
      throw new OperationError(
        'slot_collection_active',
        message,
        409,
        blockingTurnId ? { details: { blockingTurnId } } : undefined
      );
    }
    throw new OperationError(
      'base_changed',
      "This place's accepted files changed after you opened this review. Open the current review.",
      409
    );
  }
  return {
    review: outcome.value.review,
    workspaceApplyResult: outcome.value.workspaceApplyResult,
  };
}
