import type { SYNC_OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import {
  GetTurnWorkspaceChangesResponseSchema,
  GetWorkspaceApplyResultResponseSchema,
  GetWorkspaceSyncReviewResponseSchema,
  ListBackendWorkspaceHandlesResponseSchema,
  ListStagedWorkspaceReviewsResponseSchema,
  ListWorkerOutputManifestsResponseSchema,
  ListWorkspaceApplyPlansResponseSchema,
  ListWorkspaceApplyResultsResponseSchema,
  ListWorkspaceChangeSetsResponseSchema,
  ListWorkspaceInputSnapshotsResponseSchema,
  ListWorkspaceMaterializationRecordsResponseSchema,
  ListWorkspaceQuarantineRecordsResponseSchema,
  ListWorkspaceReconciliationRecordsResponseSchema,
  ListWorkspaceSyncReviewsResponseSchema,
  SubmitWorkspaceRecoveryDecisionResponseSchema,
  SubmitWorkspaceSyncReviewDecisionResponseSchema,
} from '@openkit/app-api-schemas';
import type {
  BackendWorkspaceHandle,
  StagedWorkspaceReview,
  WorkerOutputManifest,
  WorkspaceApplyPlan,
  WorkspaceApplyResult,
  WorkspaceChangeSet,
  WorkspaceInputSnapshot,
  WorkspaceMaterializationRecord,
  WorkspaceQuarantineRecord,
  WorkspaceReconciliationRecord,
  WorkspaceSyncReviewItem,
} from '@openkit/protocol/retained';
import { z } from 'zod';
import { publishedErrorMessage } from '../api-errors.js';
import type { Actor } from '../auth/identity.js';
import {
  authorizeWorkspace,
  currentWorkspaceAuthority,
  isCurrentDeploymentAdministrator,
} from '../auth/operation-authorizer.js';
import { KernelCommandError } from '../generative-kernel/errors.js';
import { KnowledgePageValidationError } from '../knowledge/okf.js';
import { StoreRecordNotFoundError } from '../lib/store-errors.js';
import type { AdmittedOperationContext, OperationImplementations } from '../operation-contract.js';
import {
  IdempotencyKeyConflictError,
  OperationError,
  TurnStartValidationError,
  WORKSPACE_ACCESS_DENIED,
} from '../operation-error.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import type { WorkspaceDb } from '../storage/db.js';
import { CORE_CALLER, type StorageCaller } from '../storage/storage-caller.js';
import type { StoredTurnWorkspaceChanges } from '../storage/workspace-candidate-diff.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import {
  type FilesSyncListQuery,
  filesSyncStorageOperations,
} from '../storage-operations/files.js';
import { PendingRequestCommandError } from './pending-request-error.js';
import { decideWorkspaceSyncReview } from './workspace-review-application.js';

function requireSelectedWorkspaceLineage(
  workspaceId: string,
  childWorkspaceId: string | null
): void {
  if (childWorkspaceId !== workspaceId) {
    throw new OperationError(
      WORKSPACE_ACCESS_DENIED.code,
      WORKSPACE_ACCESS_DENIED.message,
      WORKSPACE_ACCESS_DENIED.status
    );
  }
}

function commandFailure(error: unknown, code: string): Error {
  if (error instanceof OperationError) return error;
  if (
    error instanceof IdempotencyKeyConflictError ||
    error instanceof KernelCommandError ||
    error instanceof TurnStartValidationError ||
    error instanceof KnowledgePageValidationError ||
    error instanceof PendingRequestCommandError
  ) {
    return new OperationError(error.code, error.message, error.status);
  }
  if (
    error instanceof StoreRecordNotFoundError ||
    error instanceof SyntaxError ||
    error instanceof z.ZodError
  ) {
    return new OperationError(code, publishedErrorMessage(error), 404, { cause: error });
  }
  throw error;
}

function callerForContext(
  authorityOwner: { readonly dataRoot: string } | undefined,
  context: AdmittedOperationContext
): StorageCaller {
  if (context.kind === 'public') {
    return {
      kind: 'user',
      userId: context.actor.userId,
      isDeploymentAdministrator: authorityOwner
        ? isCurrentDeploymentAdministrator(authorityOwner, context.actor)
        : false,
    };
  }
  if (context.kind === 'worker' && context.actorRef.kind === 'user') {
    return { kind: 'user', userId: context.actorRef.id, isDeploymentAdministrator: false };
  }
  return CORE_CALLER;
}

async function readSyncOffMain<T>(
  dataRoot: string,
  workspaceId: string,
  caller: StorageCaller,
  query: FilesSyncListQuery
): Promise<T> {
  const target = await workspaceTarget(dataRoot, workspaceId, { access: 'read' });
  return (await getCoreStorageClient(dataRoot).read(
    target,
    filesSyncStorageOperations.ops.syncList,
    {
      workspaceId,
      caller,
      query,
    }
  )) as T;
}

/** Joins the 15 synchronization App API definitions to the shared off-Main Files storage worker. */
export function createWorkspaceSyncOperationImplementations({
  admission,
  coreDb,
  dataRoot: explicitDataRoot,
}: {
  readonly admission?: { readonly dataRoot: string } | undefined;
  readonly coreDb?: { readonly dataRoot: string } | undefined;
  readonly dataRoot?: string | null | undefined;
  readonly inflightCommands?: unknown;
  readonly repositoryWorkspaceDb?: ((workspaceId: string) => WorkspaceDb) | undefined;
  readonly store?: unknown;
}) {
  const authorityOwner = admission ?? coreDb;
  const resolveDataRoot = (): string => {
    const root = explicitDataRoot ?? admission?.dataRoot ?? coreDb?.dataRoot;
    if (!root) {
      throw new OperationError(
        'operation_storage_unavailable',
        'Workspace synchronization storage is unavailable.',
        503
      );
    }
    return root;
  };

  return {
    'sync.review-list': async (logicalInput, context) => {
      try {
        const items = await readSyncOffMain<WorkspaceSyncReviewItem[]>(
          resolveDataRoot(),
          logicalInput.workspaceId,
          callerForContext(authorityOwner, context),
          { kind: 'reviews' }
        );
        return ListWorkspaceSyncReviewsResponseSchema.parse({ items });
      } catch (error) {
        throw commandFailure(error, 'not_found');
      }
    },
    'sync.review-read': async (logicalInput, context) => {
      try {
        const review = await readSyncOffMain<WorkspaceSyncReviewItem | null>(
          resolveDataRoot(),
          logicalInput.workspaceId,
          callerForContext(authorityOwner, context),
          { kind: 'review', reviewId: logicalInput.reviewId }
        );
        requireSelectedWorkspaceLineage(
          logicalInput.workspaceId,
          review?.review.workspaceId ?? null
        );
        return GetWorkspaceSyncReviewResponseSchema.parse(review);
      } catch (error) {
        if (error instanceof OperationError) throw error;
        throw commandFailure(error, 'not_found');
      }
    },
    'sync.review-decide': async (logicalInput, context) => {
      const actor = context.actorRef;
      try {
        const { workspaceId, reviewId, ...input } = logicalInput;
        const dataRoot = resolveDataRoot();
        const caller = callerForContext(authorityOwner, context);
        const owner = await readSyncOffMain<WorkspaceSyncReviewItem | null>(
          dataRoot,
          workspaceId,
          caller,
          { kind: 'review', reviewId }
        );
        requireSelectedWorkspaceLineage(workspaceId, owner?.review.workspaceId ?? null);
        const response = await decideWorkspaceSyncReview({
          authorityActor: { kind: 'user', id: actor.id },
          ...(context.kind === 'public' ? { requestActor: context.actor as Actor } : {}),
          caller,
          coreDb: authorityOwner,
          dataRoot,
          decidedAt: new Date().toISOString(),
          decision: input.decision,
          requestId: input.requestId,
          reviewId,
          workspaceId,
        });
        if (authorityOwner) {
          const currentAuthority =
            context.kind === 'worker'
              ? currentWorkspaceAuthority(
                  authorityOwner,
                  workspaceId,
                  context.actorRef,
                  'review.apply',
                  true
                )
              : authorizeWorkspace(authorityOwner, context.actor, workspaceId, {
                  mutating: true,
                  policyOperation: 'review.apply',
                });
          if (!currentAuthority) {
            throw new OperationError(
              WORKSPACE_ACCESS_DENIED.code,
              WORKSPACE_ACCESS_DENIED.message,
              WORKSPACE_ACCESS_DENIED.status
            );
          }
        }
        return SubmitWorkspaceSyncReviewDecisionResponseSchema.parse(response);
      } catch (error) {
        if (error instanceof OperationError) throw error;
        throw commandFailure(error, 'workspace_sync_review_failed');
      }
    },
    'sync.input-snapshot-list': async (logicalInput, context) => {
      try {
        const items = await readSyncOffMain<WorkspaceInputSnapshot[]>(
          resolveDataRoot(),
          logicalInput.workspaceId,
          callerForContext(authorityOwner, context),
          { kind: 'input-snapshots' }
        );
        return ListWorkspaceInputSnapshotsResponseSchema.parse({ items });
      } catch (error) {
        throw commandFailure(error, 'not_found');
      }
    },
    'sync.materialization-list': async (logicalInput, context) => {
      try {
        const items = await readSyncOffMain<WorkspaceMaterializationRecord[]>(
          resolveDataRoot(),
          logicalInput.workspaceId,
          callerForContext(authorityOwner, context),
          { kind: 'materializations' }
        );
        return ListWorkspaceMaterializationRecordsResponseSchema.parse({ items });
      } catch (error) {
        throw commandFailure(error, 'not_found');
      }
    },
    'sync.backend-handle-list': async (logicalInput, context) => {
      try {
        const items = await readSyncOffMain<BackendWorkspaceHandle[]>(
          resolveDataRoot(),
          logicalInput.workspaceId,
          callerForContext(authorityOwner, context),
          { kind: 'backend-handles' }
        );
        return ListBackendWorkspaceHandlesResponseSchema.parse({ items });
      } catch (error) {
        throw commandFailure(error, 'not_found');
      }
    },
    'sync.output-manifest-list': async (logicalInput, context) => {
      try {
        const items = await readSyncOffMain<WorkerOutputManifest[]>(
          resolveDataRoot(),
          logicalInput.workspaceId,
          callerForContext(authorityOwner, context),
          { kind: 'output-manifests' }
        );
        return ListWorkerOutputManifestsResponseSchema.parse({ items });
      } catch (error) {
        throw commandFailure(error, 'not_found');
      }
    },
    'sync.change-set-list': async (logicalInput, context) => {
      try {
        const items = await readSyncOffMain<WorkspaceChangeSet[]>(
          resolveDataRoot(),
          logicalInput.workspaceId,
          callerForContext(authorityOwner, context),
          { kind: 'change-sets' }
        );
        return ListWorkspaceChangeSetsResponseSchema.parse({ items });
      } catch (error) {
        throw commandFailure(error, 'not_found');
      }
    },
    'sync.staged-review-list': async (logicalInput, context) => {
      try {
        const items = await readSyncOffMain<StagedWorkspaceReview[]>(
          resolveDataRoot(),
          logicalInput.workspaceId,
          callerForContext(authorityOwner, context),
          { kind: 'staged-reviews' }
        );
        return ListStagedWorkspaceReviewsResponseSchema.parse({ items });
      } catch (error) {
        throw commandFailure(error, 'not_found');
      }
    },
    'sync.apply-result-list': async (logicalInput, context) => {
      try {
        const items = await readSyncOffMain<WorkspaceApplyResult[]>(
          resolveDataRoot(),
          logicalInput.workspaceId,
          callerForContext(authorityOwner, context),
          { kind: 'apply-results' }
        );
        return ListWorkspaceApplyResultsResponseSchema.parse({ items });
      } catch (error) {
        throw commandFailure(error, 'not_found');
      }
    },
    'sync.apply-plan-list': async (logicalInput, context) => {
      try {
        const items = await readSyncOffMain<WorkspaceApplyPlan[]>(
          resolveDataRoot(),
          logicalInput.workspaceId,
          callerForContext(authorityOwner, context),
          { kind: 'apply-plans' }
        );
        return ListWorkspaceApplyPlansResponseSchema.parse({ items });
      } catch (error) {
        throw commandFailure(error, 'not_found');
      }
    },
    'sync.reconciliation-list': async (logicalInput, context) => {
      try {
        const items = await readSyncOffMain<WorkspaceReconciliationRecord[]>(
          resolveDataRoot(),
          logicalInput.workspaceId,
          callerForContext(authorityOwner, context),
          { kind: 'reconciliations' }
        );
        return ListWorkspaceReconciliationRecordsResponseSchema.parse({ items });
      } catch (error) {
        throw commandFailure(error, 'not_found');
      }
    },
    'sync.recovery-decide': async (logicalInput, context) => {
      try {
        const { workspaceId, reconciliationRecordId, ...input } = logicalInput;
        const dataRoot = resolveDataRoot();
        const caller = callerForContext(authorityOwner, context);
        const target = await workspaceTarget(dataRoot, workspaceId, { access: 'write' });
        const outcome = await getCoreStorageClient(dataRoot).write(
          target,
          filesSyncStorageOperations.ops.recoveryDecide,
          {
            workspaceId,
            reconciliationRecordId,
            requestId: input.requestId,
            decision: input.decision,
            decidedAt: new Date().toISOString(),
            caller,
          }
        );
        return SubmitWorkspaceRecoveryDecisionResponseSchema.parse({
          reconciliationRecord: outcome.value,
        });
      } catch (error) {
        if (error instanceof OperationError) throw error;
        throw commandFailure(error, 'workspace_recovery_decision_failed');
      }
    },
    'sync.quarantine-list': async (logicalInput, context) => {
      try {
        const items = await readSyncOffMain<WorkspaceQuarantineRecord[]>(
          resolveDataRoot(),
          logicalInput.workspaceId,
          callerForContext(authorityOwner, context),
          { kind: 'quarantines' }
        );
        return ListWorkspaceQuarantineRecordsResponseSchema.parse({ items });
      } catch (error) {
        throw commandFailure(error, 'not_found');
      }
    },
    'sync.apply-result-read': async (logicalInput, context) => {
      try {
        const result = await readSyncOffMain<WorkspaceApplyResult | null>(
          resolveDataRoot(),
          logicalInput.workspaceId,
          callerForContext(authorityOwner, context),
          { kind: 'apply-result', applyResultId: logicalInput.applyResultId }
        );
        requireSelectedWorkspaceLineage(logicalInput.workspaceId, result?.workspaceId ?? null);
        return GetWorkspaceApplyResultResponseSchema.parse(result);
      } catch (error) {
        if (error instanceof OperationError) throw error;
        throw commandFailure(error, 'not_found');
      }
    },
    'sync.turn-changes': async (logicalInput, context) => {
      try {
        const dataRoot = resolveDataRoot();
        const caller = callerForContext(authorityOwner, context);
        const stored = await readSyncOffMain<StoredTurnWorkspaceChanges>(
          dataRoot,
          logicalInput.workspaceId,
          caller,
          { kind: 'turn-changes', threadId: logicalInput.threadId, turnId: logicalInput.turnId }
        );
        const mayApply = !authorityOwner
          ? true
          : context.kind === 'worker'
            ? Boolean(
                currentWorkspaceAuthority(
                  authorityOwner,
                  logicalInput.workspaceId,
                  context.actorRef,
                  'review.apply',
                  true
                )
              )
            : Boolean(
                authorizeWorkspace(authorityOwner, context.actor, logicalInput.workspaceId, {
                  mutating: true,
                  policyOperation: 'review.apply',
                })
              );
        return GetTurnWorkspaceChangesResponseSchema.parse({
          ...stored,
          review: stored.review
            ? {
                ...stored.review,
                canDecide: mayApply && stored.review.status === 'pending',
              }
            : null,
        });
      } catch (error) {
        if (error instanceof OperationError) throw error;
        throw commandFailure(error, 'not_found');
      }
    },
  } satisfies Pick<OperationImplementations, keyof typeof SYNC_OPERATION_DEFINITIONS>;
}
