import {
  GetWorkspaceSyncReviewResponseSchema,
  type SubmitWorkspaceSyncReviewDecisionResponse,
} from '@openkit/app-api-schemas';
import type { ActorRef, ArtifactSchema } from '@openkit/protocol';
import { compareCodeUnits } from '@openkit/protocol';
import {
  type WorkspaceApplyPlan,
  WorkspaceApplyPlanSchema,
  type WorkspaceApplyResult,
  type WorkspaceSyncReviewDecision,
  type WorkspaceSyncReviewItem,
} from '@openkit/protocol/retained';
import type { z } from 'zod';
import { auditAuthenticationFromActor } from '../auth/audit-attribution.js';
import type { Actor } from '../auth/identity.js';
import { authorizeWorkspace, currentWorkspaceAuthority } from '../auth/operation-authorizer.js';
import { StoreRecordNotFoundError } from '../lib/store-errors.js';
import {
  OperationError,
  TurnStartValidationError,
  WORKSPACE_ACCESS_DENIED,
} from '../operation-error.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import type { WorkspaceDb } from '../storage/db.js';
import type { StorageCaller } from '../storage/storage-caller.js';
import {
  publishWorkspaceReviewDecision,
  publishWorkspaceReviewFinish,
} from '../storage/workspace-review-publication.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import {
  type FilesSyncReviewDecisionContext,
  filesSyncStorageOperations,
} from '../storage-operations/files.js';
import {
  applyStagedFilesystemChanges,
  cleanupCommittedFilesystemRollback,
} from './filesystem-workspace-sync.js';
import { recordWorkspaceApplyPlan } from './workspace-apply-plans.js';
import type { FilesystemWorkspaceStagingRootRecord } from './workspace-filesystem-staging.js';
import {
  listWorkspaceSyncReviews,
  parseWorkspaceSyncReviewItem,
} from './workspace-sync-records.js';

/** Process-local command tails keyed by workspace and review id. */
const workspaceReviewDecisionTails = new Map<string, Promise<void>>();

/** Parsed artifact read model used by workspace-review projections. */
type ArtifactReadModel = z.infer<typeof ArtifactSchema>;

/**
 * Parses one workspace synchronization review artifact into a public App API item.
 *
 * @param artifact Artifact candidate from the workspace store.
 * @returns Parsed workspace sync review item, or null when the artifact is not one.
 */
export function parseWorkspaceSyncReviewArtifact(
  artifact: ArtifactReadModel
): WorkspaceSyncReviewItem | null {
  if (artifact.content.format !== 'json') {
    return null;
  }

  try {
    const parsed = JSON.parse(artifact.content.body) as unknown;

    return GetWorkspaceSyncReviewResponseSchema.parse({
      ...(parsed && typeof parsed === 'object' ? parsed : {}),
      artifactId: artifact.id,
    });
  } catch {
    return null;
  }
}

/**
 * Lists parsed workspace synchronization review artifacts in stable newest-first order.
 *
 * @param artifacts Workspace artifact candidates.
 * @returns Parsed workspace sync review items.
 */
export function listWorkspaceSyncReviewArtifacts(
  artifacts: readonly ArtifactReadModel[]
): WorkspaceSyncReviewItem[] {
  return artifacts
    .map(parseWorkspaceSyncReviewArtifact)
    .filter((item): item is WorkspaceSyncReviewItem => item !== null)
    .sort((left, right) => compareCodeUnits(right.review.updatedAt, left.review.updatedAt));
}

/**
 * Lists workspace reviews without mutating artifact or durable state.
 *
 * Durable review lifecycle state takes precedence over immutable artifact snapshots.
 *
 * @param artifacts Workspace artifact candidates.
 * @param workspaceDb Open workspace-scope database handle.
 * @param workspaceId Workspace whose reviews should be listed.
 * @returns Durable and artifact-only reviews in stable newest-first order.
 */
export function listWorkspaceSyncReviewsForRead(
  artifacts: readonly ArtifactReadModel[],
  workspaceDb: WorkspaceDb,
  workspaceId: string
): WorkspaceSyncReviewItem[] {
  const durableReviews = listWorkspaceSyncReviews(workspaceDb, workspaceId);
  const durableReviewIds = new Set(durableReviews.map((item) => item.review.id));

  return [
    ...durableReviews,
    ...listWorkspaceSyncReviewArtifacts(artifacts).filter(
      (item) => !durableReviewIds.has(item.review.id)
    ),
  ].sort((left, right) => compareCodeUnits(right.review.updatedAt, left.review.updatedAt));
}

/**
 * Resolves one durable workspace review decision and its optional apply result.
 *
 * The command owns review lifecycle transitions while strategy-specific modules own external
 * effects and compensation. Replaying an already-recorded matching terminal decision is read-only.
 *
 * @param input Current actor authority, Workspace database, review identity, and decision.
 * @returns Durable review response shared by both App API decision routes.
 * @throws StoreRecordNotFoundError for missing reviews, OperationError for known refusals, or the unchanged unexpected application failure.
 */
export async function decideWorkspaceSyncReview(input: {
  readonly authorityActor: ActorRef;
  /** Authenticated public context for current credential re-evaluation; internal callers retain their actor authority path. */
  readonly requestActor?: Actor;
  readonly caller: StorageCaller;
  readonly coreDb?: { readonly dataRoot: string } | undefined;
  readonly dataRoot: string;
  readonly decidedAt: string;
  readonly decision: WorkspaceSyncReviewDecision;
  readonly requestId: string;
  readonly reviewId: string;
  readonly store?: unknown;
  readonly workspaceId: string;
}): Promise<SubmitWorkspaceSyncReviewDecisionResponse> {
  const key = `${input.workspaceId}\0${input.reviewId}`;
  const previous = workspaceReviewDecisionTails.get(key) ?? Promise.resolve();
  let release = (): void => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.catch(() => {}).then(() => gate);
  workspaceReviewDecisionTails.set(key, tail);
  await previous.catch(() => {});

  try {
    return await executeWorkspaceSyncReviewDecision(input);
  } finally {
    release();
    if (workspaceReviewDecisionTails.get(key) === tail) {
      workspaceReviewDecisionTails.delete(key);
    }
  }
}

/**
 * Executes one serialized workspace-review decision.
 *
 * @param input Canonical workspace-review command input.
 * @returns Durable review response.
 */
async function executeWorkspaceSyncReviewDecision(
  input: Parameters<typeof decideWorkspaceSyncReview>[0]
): Promise<SubmitWorkspaceSyncReviewDecisionResponse> {
  const { dataRoot, workspaceId, reviewId, caller } = input;
  const workspaceRef = { dataRoot, workspaceId };
  const readTarget = await workspaceTarget(dataRoot, workspaceId, { access: 'read' });
  const decisionContext = (await getCoreStorageClient(dataRoot).read(
    readTarget,
    filesSyncStorageOperations.ops.syncList,
    {
      workspaceId,
      caller,
      query: { kind: 'review-decision-context', reviewId },
    }
  )) as FilesSyncReviewDecisionContext | null;

  if (!decisionContext) {
    throw new StoreRecordNotFoundError(`Workspace synchronization review not found: ${reviewId}`);
  }
  const review = parseWorkspaceSyncReviewItem(decisionContext.review, false);
  if (decisionContext.hasConflictingArtifactReview) {
    throw new TurnStartValidationError(
      'recovery_required',
      'The Artifact has conflicting Review authorities and requires recovery.',
      409
    );
  }

  if (review.review.status !== 'pending') {
    if (review.review.status !== input.decision) {
      throw new OperationError(
        'workspace_sync_review_failed',
        `Workspace synchronization review is already resolved: ${reviewId}`,
        404
      );
    }

    const workspaceApplyResult = input.decision === 'accepted' ? decisionContext.applyResult : null;
    if (input.decision === 'accepted' && !workspaceApplyResult) {
      throw new StoreRecordNotFoundError(`Workspace apply result not found: war_${reviewId}`);
    }
    if (
      workspaceApplyResult &&
      (workspaceApplyResult.reviewId !== reviewId ||
        workspaceApplyResult.changeSetId !== review.changeSet.id ||
        workspaceApplyResult.workspaceId !== workspaceId)
    ) {
      throw new OperationError(
        'workspace_sync_review_failed',
        `Workspace apply result lineage mismatch: ${reviewId}`,
        404
      );
    }
    if (workspaceApplyResult && review.changeSet.strategy === 'filesystem') {
      const staging = decisionContext.staging;
      if (staging) {
        await cleanupCommittedFilesystemRollback({
          changeSetId: review.changeSet.id,
          reviewId,
          stagingRoot: staging.stagingRootPath,
          stagingRootIdentity: staging.stagingRootIdentity,
          targetRoot: staging.targetRootPath,
          targetRootIdentity: staging.targetRootIdentity,
          workspaceId,
        });
      }
    }

    return {
      review: review.review,
      workspaceApplyResult,
    };
  }

  const requireEffectAuthority = (): void => {
    if (!input.coreDb) return;
    const effectAuthority = input.requestActor
      ? input.authorityActor.kind === 'user' &&
        input.authorityActor.id === input.requestActor.userId &&
        authorizeWorkspace(input.coreDb, input.requestActor, workspaceId, {
          mutating: true,
          policyOperation: 'review.apply',
        })
      : currentWorkspaceAuthority(
          input.coreDb,
          workspaceId,
          input.authorityActor,
          'review.apply',
          true
        );
    if (!effectAuthority) {
      throw new TurnStartValidationError(
        WORKSPACE_ACCESS_DENIED.code,
        WORKSPACE_ACCESS_DENIED.message,
        WORKSPACE_ACCESS_DENIED.status
      );
    }
  };

  if (input.decision !== 'accepted') {
    const decided = await publishWorkspaceReviewDecision(
      workspaceRef,
      {
        actor: input.authorityActor,
        ...(input.requestActor
          ? { authentication: auditAuthenticationFromActor(input.requestActor) }
          : {}),
        requestId: input.requestId,
        reviewId,
        status: input.decision,
        updatedAt: input.decidedAt,
        workspaceId,
      },
      review.changeSet.id,
      requireEffectAuthority,
      caller
    );
    return { review: decided.review, workspaceApplyResult: null };
  }

  if (review.changeSet.strategy !== 'filesystem')
    throw new OperationError(
      'workspace_sync_review_failed',
      'Git review application is unavailable; publish through the selected vendor MCP.',
      404
    );
  const staging = requireFilesystemWorkspaceStaging(decisionContext.staging, review);
  requireEffectAuthority();
  const plan = await recordWorkspaceApplyPlanForReview(
    workspaceRef,
    review,
    input.decidedAt,
    requireEffectAuthority,
    caller
  );
  requireEffectAuthority();
  let finished:
    | {
        readonly review: SubmitWorkspaceSyncReviewDecisionResponse['review'];
        readonly workspaceApplyResult: WorkspaceApplyResult;
      }
    | undefined;
  await applyWorkspaceSyncReviewFilesystem({
    appliedAt: plan.createdAt,
    persistResult: async (appliedResult) => {
      finished = await publishWorkspaceReviewFinish(
        workspaceRef,
        {
          actor: input.authorityActor,
          ...(input.requestActor
            ? { authentication: auditAuthenticationFromActor(input.requestActor) }
            : {}),
          requestId: input.requestId,
          reviewId: input.reviewId,
          workspaceId: input.workspaceId,
          updatedAt: input.decidedAt,
          result: appliedResult,
        },
        caller
      );
    },
    review,
    staging,
  });

  if (!finished) {
    throw new OperationError(
      'workspace_sync_review_failed',
      `Workspace synchronization finish result is unavailable: ${reviewId}`,
      503
    );
  }
  return finished;
}

/**
 * Applies one accepted filesystem review through its internal staging root.
 *
 * @param input Filesystem review, validated staging target, and application timestamp.
 * @returns Product-safe filesystem apply result.
 */
async function applyWorkspaceSyncReviewFilesystem(input: {
  readonly appliedAt: string;
  readonly persistResult: (result: WorkspaceApplyResult) => void | Promise<void>;
  readonly review: WorkspaceSyncReviewItem;
  readonly staging: FilesystemWorkspaceStagingRootRecord;
}): Promise<WorkspaceApplyResult> {
  const { review, appliedAt, staging } = input;

  if (review.changeSet.strategy !== 'filesystem') {
    throw new OperationError(
      'workspace_sync_review_failed',
      `Workspace review is not filesystem-backed: ${review.review.id}`,
      404
    );
  }

  return applyStagedFilesystemChanges({
    appliedAt,
    before: staging.before,
    changeSet: review.changeSet,
    reviewId: review.review.id,
    persistResult: input.persistResult,
    stagingRoot: staging.stagingRootPath,
    stagingRootIdentity: staging.stagingRootIdentity,
    targetRoot: staging.targetRootPath,
    targetRootIdentity: staging.targetRootIdentity,
    workspaceId: review.review.workspaceId,
  });
}

/**
 * Requires the exact filesystem target tuple for one pending review.
 *
 * @param workspaceDb Workspace database owning the review target.
 * @param review Pending filesystem review.
 * @returns Matching staging and target-root record.
 * @throws OperationError when the target tuple is missing or contradictory.
 */
function requireFilesystemWorkspaceStaging(
  staging: FilesystemWorkspaceStagingRootRecord | null,
  review: WorkspaceSyncReviewItem
): FilesystemWorkspaceStagingRootRecord {
  if (!staging) {
    throw new OperationError(
      'workspace_sync_review_failed',
      `Filesystem workspace staging root is not available: ${review.review.id}`,
      404
    );
  }
  if (staging.changeSetId !== review.changeSet.id) {
    throw new OperationError(
      'workspace_sync_review_failed',
      `Filesystem workspace staging change set mismatch: ${review.review.id}`,
      404
    );
  }
  if (
    staging.workspaceId !== review.review.workspaceId ||
    staging.reviewId !== review.review.id ||
    staging.before.workspaceId !== review.review.workspaceId ||
    staging.before.resourceId !== review.changeSet.resourceId ||
    staging.before.contentDigest !== review.changeSet.base.contentDigest
  ) {
    throw new OperationError(
      'workspace_sync_review_failed',
      `Filesystem workspace staging lineage mismatch: ${review.review.id}`,
      404
    );
  }
  return staging;
}

/**
 * Records the existing durable apply plan for one accepted review off-Main.
 */
function recordWorkspaceApplyPlanForReview(
  workspaceRef: Pick<WorkspaceDb, 'dataRoot' | 'workspaceId'>,
  review: WorkspaceSyncReviewItem,
  createdAt: string,
  beforeSubmit: () => void,
  caller: StorageCaller
): Promise<WorkspaceApplyPlan> {
  return recordWorkspaceApplyPlan(
    workspaceRef,
    WorkspaceApplyPlanSchema.parse({
      approvalState: 'approved',
      baselineChecks: review.review.validation,
      binaryRisks: review.changeSet.changedPaths
        .filter((path) => path.binary)
        .map((path) => path.path),
      changeSetId: review.changeSet.id,
      createdAt,
      id: `wap_${review.review.id}`,
      pathConflicts: [],
      permissionChanges: review.changeSet.changedPaths
        .filter(
          (path) =>
            path.oldPermissions &&
            path.newPermissions &&
            path.newPermissions !== path.oldPermissions
        )
        .map((path) => path.path),
      plannedWrites: review.changeSet.changedPaths.flatMap((path) =>
        path.oldPath ? [path.oldPath, path.path] : [path.path]
      ),
      policyChecks: [],
      reviewId: review.review.id,
      strategy: review.changeSet.strategy,
      workspaceId: review.review.workspaceId,
    }),
    beforeSubmit,
    caller
  );
}
