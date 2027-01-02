import {
  type HumanAttentionAction,
  type HumanAttentionRow,
  operationHttpPath,
} from '@openkit/app-api-schemas';
import type {
  WorkspaceReconciliationRecord,
  WorkspaceSyncReviewItem,
} from '@openkit/protocol/retained';
import type { AttentionSource } from '../entry/attention.js';
import { filesSyncStorageOperations } from '../files/files-storage-operations.js';
import { createMaterialOperationImplementations } from '../files/material-operation-implementations.js';
import { createWorkspaceSyncOperationImplementations } from '../files/workspace-sync-operations.js';
import { readTurnStarts, workspaceHistory } from '../history/work-history.js';
import { readArtifact } from '../history/workspace-artifacts.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { workspaceTarget } from '../storage/workspace-target.js';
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

/** Opens the recovery list, or abandons the record. Resume, staging and quarantine refuse a waiting capture. */
function recoveryActions(): HumanAttentionAction[] {
  return [
    {
      kind: 'open_artifact',
      label: 'Open recovery',
      method: 'POST',
      href: operationHttpPath('sync.reconciliation-list'),
    },
    {
      kind: 'abort',
      label: 'Abandon',
      method: 'POST',
      href: operationHttpPath('sync.recovery-decide'),
    },
  ];
}

function recoveryRow(record: WorkspaceReconciliationRecord): HumanAttentionRow {
  return {
    id: `workspace-recovery:${record.id}`,
    kind: 'blocked_turn',
    workspaceId: record.workspaceId,
    title: 'Workspace recovery needs review',
    summary: 'A recovery is waiting. Abandon releases the retained backend and keeps the evidence.',
    severity: 'blocked',
    createdAt: record.startedAt,
    recommendedAction: 'Open the recovery, or abandon it and keep the evidence.',
    source: {
      type: 'workspace_recovery',
      reconciliationRecordId: record.id,
      workspaceId: record.workspaceId,
      triggerReason: record.triggerReason,
      stateAfter: 'requires-human',
      affectedRecordIds: [...record.affectedRecordIds],
      evidenceBundleIds: [...record.evidenceBundleIds],
      requiredHumanDecision: record.requiredHumanDecision,
    },
    actions: recoveryActions(),
  };
}

/**
 * Names the Thread of a review only when this caller can see the Turn that produced it.
 * Checks the collection origin first (for Worker-captured reviews), then falls back to the Artifact.
 */
async function visibleReviewTurn(
  dataRoot: string,
  workspaceId: string,
  context: AdmittedOperationContext,
  artifactId: string,
  collectionOrigin?: { readonly threadId: string; readonly turnId: string } | undefined
): Promise<{ threadId: string; turnId: string } | undefined> {
  const history = {
    ...workspaceHistory(dataRoot, workspaceId, context.caller),
    signal: context.signal,
  };
  if (collectionOrigin) {
    try {
      const start = (await readTurnStarts(history, [collectionOrigin.turnId])).get(
        collectionOrigin.turnId
      );
      if (start?.threadId === collectionOrigin.threadId) {
        return { threadId: collectionOrigin.threadId, turnId: collectionOrigin.turnId };
      }
    } catch {
      return undefined;
    }
    return undefined;
  }
  try {
    const { artifact } = await readArtifact(history, artifactId);
    const { origin } = artifact;
    if (
      artifact.workspaceId !== workspaceId ||
      origin.kind !== 'turn-output' ||
      artifact.threadId !== origin.threadId ||
      artifact.turnId !== origin.turnId
    ) {
      return undefined;
    }
    const start = (await readTurnStarts(history, [origin.turnId])).get(origin.turnId);
    if (start?.threadId !== origin.threadId) return undefined;
    return { threadId: origin.threadId, turnId: origin.turnId };
  } catch {
    return undefined;
  }
}

function createWorkspaceReviewAttentionSource(dataRoot: string): AttentionSource {
  return async ({ workspaceId, context, threadIds }) => {
    // Staged Workspace Reviews and recovery records are Workspace-scoped, not filtered to one Thread.
    if (threadIds !== undefined) return [];
    const target = await workspaceTarget(dataRoot, workspaceId, {
      access: 'read',
      signal: context.signal,
    });
    const read = <T>(query: { readonly kind: 'attention-reviews' | 'reconciliations' }) =>
      getCoreStorageClient(dataRoot).read(
        target,
        filesSyncStorageOperations.ops.syncList,
        { workspaceId, caller: context.caller, query },
        { signal: context.signal }
      ) as Promise<T>;
    const [result, records] = await Promise.all([
      read<{
        readonly reviews: readonly WorkspaceSyncReviewItem[];
        readonly conflictingArtifactIds: readonly string[];
        readonly originByChangeSetId: Record<
          string,
          { readonly threadId: string; readonly turnId: string }
        >;
      }>({ kind: 'attention-reviews' }),
      read<readonly WorkspaceReconciliationRecord[]>({ kind: 'reconciliations' }),
    ]);
    const conflicting = new Set(result.conflictingArtifactIds);
    const rows: HumanAttentionRow[] = [];
    for (const item of result.reviews) {
      const inspectOnlyRecovery = conflicting.has(item.artifactId);
      if (!inspectOnlyRecovery && item.review.status !== 'pending') continue;
      const collectionOrigin = result.originByChangeSetId[item.changeSet.id];
      const place = await visibleReviewTurn(
        dataRoot,
        workspaceId,
        context,
        item.artifactId,
        collectionOrigin
      );
      if (collectionOrigin && !place) continue;
      rows.push({
        id: item.review.actionCenterRowId,
        kind: 'workspace_review',
        workspaceId: item.review.workspaceId,
        artifactId: item.artifactId,
        ...(place ?? {}),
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
    for (const record of records) {
      if (record.stateAfter === 'requires-human') rows.push(recoveryRow(record));
    }
    return rows;
  };
}

/** Files: Workspace Materials, sync and review operations, and attention for reviews and recovery. */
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
