import {
  ArtifactIdSchema,
  ThreadIdSchema,
  TimestampSchema,
  TurnIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import {
  BackendWorkspaceHandleSchema,
  StagedWorkspaceReviewDiffSummarySchema,
  StagedWorkspaceReviewSchema,
  StagedWorkspaceReviewStatusSchema,
  WorkerOutputManifestSchema,
  WorkspaceApplyPlanSchema,
  WorkspaceApplyResultSchema,
  WorkspaceChangedPathSchema,
  WorkspaceChangeSetSchema,
  WorkspaceInputSnapshotSchema,
  WorkspaceMaterializationRecordSchema,
  WorkspaceQuarantineRecordSchema,
  WorkspaceReconciliationRecordSchema,
  WorkspaceRecoveryDecisionSchema,
  WorkspaceSyncReviewDecisionSchema,
  WorkspaceSyncReviewItemSchema,
  WorkspaceSyncReviewPatchPayloadSchema,
} from '@openkit/protocol/retained';
import { z } from 'zod';

/** Live-computed summary of paths in a cumulative candidate that still match an earlier refused review. */
export const PreviouslyRefusedChangesSchema = z
  .object({
    paths: z.array(z.string().min(1)),
    reviewIds: z.array(z.string().min(1)),
  })
  .strict();

/** What baseline a candidate diff compares against. */
export const TurnComparisonScopeSchema = z.enum([
  'since_last_accepted',
  'since_work_start',
  'accepted_before_restore',
  'accepted_unknown',
]);

/** Whether Core can attribute exact paths to this Turn or an earlier Turn's files were unavailable. */
export const TurnAttributionStatusSchema = z.enum(['exact', 'unavailable_prior_turn']);

/** One path attributed to a single Turn, including paths reverted back to the baseline. */
export const TurnAttributedPathSchema = z
  .object({
    path: z.string().min(1),
    status: z.enum(['added', 'modified', 'deleted', 'renamed', 'mode_changed', 'reverted']),
    binary: z.boolean(),
    oldPermissions: z.string().optional(),
    newPermissions: z.string().optional(),
  })
  .strict();

/** App API review projection carrying derived read-time status without mutating retained records. */
export const WorkspaceSyncReviewViewSchema = WorkspaceSyncReviewItemSchema.extend({
  superseded: z.boolean().optional(),
  comparisonScope: TurnComparisonScopeSchema.optional(),
  unchangedAcceptedCount: z.number().int().nonnegative().nullable().optional(),
  previouslyRefused: PreviouslyRefusedChangesSchema.optional(),
}).strict();

/** App API response listing workspace synchronization reviews for one workspace (settled contract). */
export const ListWorkspaceSyncReviewsResponseSchema = z
  .object({
    items: z.array(WorkspaceSyncReviewItemSchema),
  })
  .strict();

/** App API response reading one workspace synchronization review by id. */
export const GetWorkspaceSyncReviewResponseSchema = WorkspaceSyncReviewViewSchema;

/** Request payload for recording one durable workspace synchronization review decision. */
export const SubmitWorkspaceSyncReviewDecisionRequestSchema = z
  .object({
    decision: WorkspaceSyncReviewDecisionSchema,
    requestId: z.string().min(1).optional(),
    message: z.string().min(1).optional(),
  })
  .strict();

/** Response payload after recording one durable workspace synchronization review decision. */
export const SubmitWorkspaceSyncReviewDecisionResponseSchema = z
  .object({
    review: StagedWorkspaceReviewSchema,
    workspaceApplyResult: WorkspaceApplyResultSchema.nullable().optional(),
  })
  .strict();

/** Request payload for recording one workspace recovery decision. */
export const SubmitWorkspaceRecoveryDecisionRequestSchema = z
  .object({
    decision: WorkspaceRecoveryDecisionSchema,
    requestId: z.string().min(1).optional(),
    message: z.string().min(1).optional(),
  })
  .strict();

/** Response payload after recording one workspace recovery decision. */
export const SubmitWorkspaceRecoveryDecisionResponseSchema = z
  .object({
    reconciliationRecord: WorkspaceReconciliationRecordSchema,
  })
  .strict();

/** App API response listing durable workspace input snapshots for one workspace. */
export const ListWorkspaceInputSnapshotsResponseSchema = z
  .object({
    items: z.array(WorkspaceInputSnapshotSchema),
  })
  .strict();

/** App API response listing durable workspace materialization records for one workspace. */
export const ListWorkspaceMaterializationRecordsResponseSchema = z
  .object({
    items: z.array(WorkspaceMaterializationRecordSchema),
  })
  .strict();

/** App API response listing durable backend workspace handles for one workspace. */
export const ListBackendWorkspaceHandlesResponseSchema = z
  .object({
    items: z.array(BackendWorkspaceHandleSchema),
  })
  .strict();

/** App API response listing durable worker output manifests for one workspace. */
export const ListWorkerOutputManifestsResponseSchema = z
  .object({
    items: z.array(WorkerOutputManifestSchema),
  })
  .strict();

/** App API response listing durable workspace change sets for one workspace. */
export const ListWorkspaceChangeSetsResponseSchema = z
  .object({
    items: z.array(WorkspaceChangeSetSchema),
  })
  .strict();

/** App API response listing durable staged workspace reviews for one workspace. */
export const ListStagedWorkspaceReviewsResponseSchema = z
  .object({
    items: z.array(StagedWorkspaceReviewSchema),
  })
  .strict();

/** App API response listing durable workspace apply results for one workspace. */
export const ListWorkspaceApplyPlansResponseSchema = z
  .object({
    items: z.array(WorkspaceApplyPlanSchema),
  })
  .strict();

/** App API response listing durable workspace reconciliation records for one workspace. */
export const ListWorkspaceReconciliationRecordsResponseSchema = z
  .object({
    items: z.array(WorkspaceReconciliationRecordSchema),
  })
  .strict();

/** App API response listing durable workspace quarantine records for one workspace. */
export const ListWorkspaceQuarantineRecordsResponseSchema = z
  .object({
    items: z.array(WorkspaceQuarantineRecordSchema),
  })
  .strict();

/** App API response listing durable workspace apply results for one workspace. */
export const ListWorkspaceApplyResultsResponseSchema = z
  .object({
    items: z.array(WorkspaceApplyResultSchema),
  })
  .strict();

/** App API response reading one durable workspace apply result by id. */
export const GetWorkspaceApplyResultResponseSchema = WorkspaceApplyResultSchema;

/** Live review link for a Turn's non-Git Worker file changes. */
export const TurnWorkspaceChangesReviewSummarySchema = z
  .object({
    reviewId: z.string().min(1),
    changeSetId: z.string().min(1),
    artifactId: ArtifactIdSchema,
    status: StagedWorkspaceReviewStatusSchema,
    superseded: z.boolean(),
    canDecide: z.boolean(),
    previouslyRefused: PreviouslyRefusedChangesSchema,
    updatedAt: TimestampSchema,
  })
  .strict();

/** App API response reading one Turn's collected Worker file changes and optional non-Git review. */
export const GetTurnWorkspaceChangesResponseSchema = z
  .object({
    workspaceId: WorkspaceIdSchema,
    threadId: ThreadIdSchema,
    turnId: TurnIdSchema,
    status: z.enum(['changed', 'unchanged', 'unavailable', 'none']),
    sourceKind: z.enum(['git', 'non_git']).nullable(),
    comparisonScope: TurnComparisonScopeSchema.nullable(),
    unchangedAcceptedCount: z.number().int().nonnegative().nullable(),
    isDirectoryEmpty: z.boolean().optional(),
    turnAttribution: TurnAttributionStatusSchema.nullable(),
    unavailableCause: z.string().min(1).nullable(),
    collectionId: z.string().min(1).nullable(),
    turnChangedPaths: z.array(TurnAttributedPathSchema),
    changedPaths: z.array(WorkspaceChangedPathSchema),
    diffSummary: StagedWorkspaceReviewDiffSummarySchema.nullable(),
    patchPayload: WorkspaceSyncReviewPatchPayloadSchema.nullable(),
    review: TurnWorkspaceChangesReviewSummarySchema.nullable(),
  })
  .strict();

/** App API response type reading one Turn's collected Worker file changes. */
export type GetTurnWorkspaceChangesResponse = z.infer<typeof GetTurnWorkspaceChangesResponseSchema>;
/** Review summary attached to one Turn's non-Git file changes. */
export type TurnWorkspaceChangesReviewSummary = z.infer<
  typeof TurnWorkspaceChangesReviewSummarySchema
>;

/** Preserved App live type inferred from the retained input snapshot codec. */
export type WorkspaceInputSnapshot = z.infer<typeof WorkspaceInputSnapshotSchema>;
/** Preserved App live type inferred from the retained materialization record codec. */
export type WorkspaceMaterializationRecord = z.infer<typeof WorkspaceMaterializationRecordSchema>;
/** App API response listing workspace synchronization reviews for one workspace. */
export type ListWorkspaceSyncReviewsResponse = z.infer<
  typeof ListWorkspaceSyncReviewsResponseSchema
>;
/** App API response reading one workspace synchronization review by id. */
export type GetWorkspaceSyncReviewResponse = z.infer<typeof GetWorkspaceSyncReviewResponseSchema>;
/** Request payload for recording one durable workspace synchronization review decision. */
export type SubmitWorkspaceSyncReviewDecisionRequest = z.infer<
  typeof SubmitWorkspaceSyncReviewDecisionRequestSchema
>;
/** Response payload after recording one durable workspace synchronization review decision. */
export type SubmitWorkspaceSyncReviewDecisionResponse = z.infer<
  typeof SubmitWorkspaceSyncReviewDecisionResponseSchema
>;
/** Request payload for recording one workspace recovery decision. */
export type SubmitWorkspaceRecoveryDecisionRequest = z.infer<
  typeof SubmitWorkspaceRecoveryDecisionRequestSchema
>;
/** Response payload after recording one workspace recovery decision. */
export type SubmitWorkspaceRecoveryDecisionResponse = z.infer<
  typeof SubmitWorkspaceRecoveryDecisionResponseSchema
>;
/** App API response listing durable workspace input snapshots for one workspace. */
export type ListWorkspaceInputSnapshotsResponse = z.infer<
  typeof ListWorkspaceInputSnapshotsResponseSchema
>;
/** App API response listing durable workspace materialization records for one workspace. */
export type ListWorkspaceMaterializationRecordsResponse = z.infer<
  typeof ListWorkspaceMaterializationRecordsResponseSchema
>;
/** App API response listing durable backend workspace handles for one workspace. */
export type ListBackendWorkspaceHandlesResponse = z.infer<
  typeof ListBackendWorkspaceHandlesResponseSchema
>;
/** App API response listing durable worker output manifests for one workspace. */
export type ListWorkerOutputManifestsResponse = z.infer<
  typeof ListWorkerOutputManifestsResponseSchema
>;
/** App API response listing durable workspace change sets for one workspace. */
export type ListWorkspaceChangeSetsResponse = z.infer<typeof ListWorkspaceChangeSetsResponseSchema>;
/** App API response listing durable staged workspace reviews for one workspace. */
export type ListStagedWorkspaceReviewsResponse = z.infer<
  typeof ListStagedWorkspaceReviewsResponseSchema
>;
/** App API response listing durable workspace apply results for one workspace. */
export type ListWorkspaceApplyPlansResponse = z.infer<typeof ListWorkspaceApplyPlansResponseSchema>;
/** App API response listing durable workspace reconciliation records for one workspace. */
export type ListWorkspaceReconciliationRecordsResponse = z.infer<
  typeof ListWorkspaceReconciliationRecordsResponseSchema
>;
/** App API response listing durable workspace quarantine records for one workspace. */
export type ListWorkspaceQuarantineRecordsResponse = z.infer<
  typeof ListWorkspaceQuarantineRecordsResponseSchema
>;
/** App API response listing durable workspace apply results for one workspace. */
export type ListWorkspaceApplyResultsResponse = z.infer<
  typeof ListWorkspaceApplyResultsResponseSchema
>;
/** App API response reading one durable workspace apply result by id. */
export type GetWorkspaceApplyResultResponse = z.infer<typeof GetWorkspaceApplyResultResponseSchema>;
