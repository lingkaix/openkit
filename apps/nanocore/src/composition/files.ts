import {
  type HumanAttentionAction,
  type HumanAttentionRow,
  operationHttpPath,
} from '@openkit/app-api-schemas';
import type { WorkspaceSyncReviewItem } from '@openkit/protocol/retained';
import type { AttentionSource } from '../attention.js';
import { createMaterialOperationImplementations } from '../material-operation-implementations.js';
import { createWorkspaceSyncOperationImplementations } from '../runtime/workspace-sync-operations.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { filesSyncStorageOperations } from '../storage-operations/files.js';
import type { CoreModule, CoreServices } from './core-module.js';

function workspaceReviewActions(
  artifactId: string | undefined,
  inspectOnlyRecovery: boolean,
  pending: boolean
): HumanAttentionAction[] {
  const reviewHref = operationHttpPath('sync.review-read');
  const decisionHref = operationHttpPath('sync.review-decide');
  const actions: HumanAttentionAction[] = [
    {
      kind: 'open_artifact',
      label: 'Open review',
      method: 'POST',
      href: reviewHref,
      disabled: !artifactId,
      reason: artifactId
        ? 'Open the durable workspace review record.'
        : 'The backing artifact is not available; inspect the durable workspace review record.',
    },
    { kind: 'accepted', label: 'Accept', method: 'POST', href: decisionHref },
    { kind: 'needs_refinement', label: 'Refine', method: 'POST', href: decisionHref },
    { kind: 'rejected', label: 'Reject', method: 'POST', href: decisionHref },
    { kind: 'blocked', label: 'Block', method: 'POST', href: decisionHref },
  ];
  if (inspectOnlyRecovery || !pending) {
    return actions.map((action, index) =>
      index === 0
        ? action
        : {
            ...action,
            disabled: true,
            reason: inspectOnlyRecovery
              ? 'Contradictory Review owners exist for this Artifact; inspect before deciding.'
              : 'This workspace review is no longer pending.',
          }
    );
  }
  return actions;
}

function createWorkspaceReviewAttentionSource(dataRoot: string): AttentionSource {
  return async ({ workspaceId, context, threadId }) => {
    // Staged Workspace Reviews are Workspace-scoped, not filtered to one Thread.
    if (threadId !== undefined) return [];
    const target = await workspaceTarget(dataRoot, workspaceId, {
      access: 'read',
      signal: context.signal,
    });
    const result = (await getCoreStorageClient(dataRoot).read(
      target,
      filesSyncStorageOperations.ops.syncList,
      { workspaceId, caller: context.caller, query: { kind: 'attention-reviews' } },
      { signal: context.signal }
    )) as {
      readonly reviews: readonly WorkspaceSyncReviewItem[];
      readonly conflictingArtifactIds: readonly string[];
    };
    const conflicting = new Set(result.conflictingArtifactIds);
    const rows: HumanAttentionRow[] = [];
    for (const item of result.reviews) {
      const inspectOnlyRecovery = conflicting.has(item.artifactId);
      if (!inspectOnlyRecovery && item.review.status !== 'pending') continue;
      rows.push({
        id: item.review.actionCenterRowId,
        kind: 'workspace_review',
        workspaceId: item.review.workspaceId,
        artifactId: item.artifactId,
        title: 'Review workspace changes',
        summary: item.review.riskSummary,
        severity: inspectOnlyRecovery ? 'risk' : 'needs_input',
        createdAt: item.review.updatedAt,
        recommendedAction: inspectOnlyRecovery
          ? 'Inspect the contradictory Review owners before taking action.'
          : 'Inspect, accept, refine, reject, or block these workspace changes.',
        source: {
          type: 'workspace_review',
          reviewId: item.review.id,
          changeSetId: item.review.changeSetId,
          artifactId: item.artifactId,
          workspaceId: item.review.workspaceId,
          status: item.review.status,
        },
        actions: workspaceReviewActions(
          item.artifactId,
          inspectOnlyRecovery,
          item.review.status === 'pending'
        ),
      });
    }
    return rows;
  };
}

/** Files: Workspace Materials, Workspace filesystem sync/review operations, and review attention. */
export function createFilesModule(services: CoreServices): CoreModule {
  const { admission, dataRoot } = services;
  return {
    owner: 'Files',
    operations: {
      ...createMaterialOperationImplementations({ admission, dataRoot }),
      ...createWorkspaceSyncOperationImplementations({ admission, dataRoot }),
    },
    attention: createWorkspaceReviewAttentionSource(dataRoot),
  };
}
