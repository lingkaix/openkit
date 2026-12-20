import {
  BackendWorkspaceHandleSchema,
  StagedWorkspaceReviewSchema,
  WorkerOutputManifestSchema,
  WorkspaceApplyPlanSchema,
  WorkspaceApplyResultSchema,
  WorkspaceChangeSetSchema,
  WorkspaceInputSnapshotSchema,
  WorkspaceMaterializationRecordSchema,
  WorkspaceQuarantineRecordSchema,
  WorkspaceReconciliationRecordSchema,
  WorkspaceRecoveryDecisionSchema,
  WorkspaceSyncReviewDecisionSchema,
  WorkspaceSyncReviewItemSchema,
} from '@openkit/protocol/retained';
import { z } from 'zod';

/** App API response listing workspace synchronization reviews for one workspace. */
export const ListWorkspaceSyncReviewsResponseSchema = z
  .object({
    items: z.array(WorkspaceSyncReviewItemSchema),
  })
  .strict();

/** App API response reading one workspace synchronization review by id. */
export const GetWorkspaceSyncReviewResponseSchema = WorkspaceSyncReviewItemSchema;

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
