import {
  ApiErrorSchema,
  InvitationIdSchema,
  RequestIdSchema,
  WorkspaceIdSchema,
  WorkspaceRecordSchema,
} from '@openkit/protocol';
import {
  AuthorizedWorkspaceSummarySchema,
  NonPendingWorkspaceInvitationSchema,
  WorkspaceAccessRecoveryStateSchema,
  WorkspaceAccessRelationSchema,
  WorkspaceBackupIdSchema,
  WorkspaceInvitationSchema,
  WorkspaceMemberSchema,
  WorkspaceMembershipStatusSchema,
  WorkspaceRevisionSchema,
  WorkspaceSnapshotReportSchema,
} from '@openkit/protocol/retained';
import { z } from 'zod';
import { workspaceRepositorySupplySchema } from './workspace-repository-operations.js';

/** Flat Workspace read with caller-specific relationship metadata, separate from the durable record. */
export const WorkspaceReadResponseSchema = WorkspaceAccessRelationSchema.safeExtend({
  ...WorkspaceRecordSchema.shape,
  repositorySupply: workspaceRepositorySupplySchema.optional(),
  deletionPending: z.boolean().optional(),
});

/** Safe progress projection for one Workspace deletion request. */
const WorkspaceDeletionStateBaseSchema = z.object({
  workspaceId: WorkspaceIdSchema,
  requestId: RequestIdSchema,
  recoveryBackupId: WorkspaceBackupIdSchema.nullable(),
  closureId: z.string().min(1).nullable(),
  retainedStaging: z.boolean(),
});

/** Safe progress projection for one Workspace deletion request. */
export const WorkspaceDeletionStateSchema = z.discriminatedUnion('status', [
  WorkspaceDeletionStateBaseSchema.extend({
    status: z.literal('active'),
    phase: z.enum(['requested', 'fenced', 'blocked']),
  }).strict(),
  WorkspaceDeletionStateBaseSchema.extend({
    status: z.literal('deleting'),
    phase: z.enum(['deleting', 'exported', 'closure-sealed', 'staged']),
  }).strict(),
  WorkspaceDeletionStateBaseSchema.extend({
    status: z.literal('deleted'),
    phase: z.enum(['deleted', 'cleaned']),
  }).strict(),
]);

/** Request that restores the original deleted Workspace from its final operational backup. */
export const RecoverDeletedWorkspaceRequestSchema = z
  .object({
    requestId: RequestIdSchema,
    deletionRequestId: RequestIdSchema,
  })
  .strict();

/** Response listing every Workspace authorized for the current caller. */
export const ListAuthorizedWorkspacesResponseSchema = z
  .object({ items: z.array(AuthorizedWorkspaceSummarySchema) })
  .strict();

/** Response listing Workspace memberships visible to the current caller. */
export const ListWorkspaceMembersResponseSchema = z
  .object({ items: z.array(WorkspaceMemberSchema) })
  .strict();

/** Response listing Workspace invitations visible to the current caller. */
export const ListWorkspaceInvitationsResponseSchema = z
  .object({ items: z.array(WorkspaceInvitationSchema) })
  .strict();

/** Only the addressee gets the reference for the existing decline operation. */
export const WorkspaceInvitationPreviewResponseSchema = z.strictObject({
  workspaceName: z.string().min(1).nullable(),
  inviterName: z.string().min(1).nullable(),
  membershipStatus: WorkspaceMembershipStatusSchema.nullable(),
  addressedInvitation: z
    .strictObject({
      invitationId: InvitationIdSchema,
      revision: WorkspaceRevisionSchema,
    })
    .optional(),
});

/** Response returned after one invitation mutation. */
export const WorkspaceInvitationMutationResponseSchema = z
  .object({
    invitation: WorkspaceInvitationSchema,
    inviteLink: z.string().min(1).optional(),
  })
  .strict();

/** Response returned after one membership mutation. */
export const WorkspaceMemberMutationResponseSchema = z
  .object({ member: WorkspaceMemberSchema })
  .strict();

/** Response returned after ownership transfer. */
export const WorkspaceOwnershipMutationResponseSchema = z
  .object({ workspace: AuthorizedWorkspaceSummarySchema })
  .strict();

/** Response returned by Workspace access recovery reads and mutations. */
export const WorkspaceAccessRecoveryResponseSchema = z
  .object({ recovery: WorkspaceAccessRecoveryStateSchema })
  .strict();

/** Response returned while or after one Workspace deletion advances. */
export const WorkspaceDeletionResponseSchema = z
  .object({ deletion: WorkspaceDeletionStateSchema })
  .strict();

/** Response returned after recovering one deleted Workspace. */
export const RecoverDeletedWorkspaceResponseSchema = WorkspaceSnapshotReportSchema;

/** Safe current record returned by one Workspace sharing revision conflict. */
export const WorkspaceRevisionConflictDetailsSchema = z.discriminatedUnion('resource', [
  z
    .object({ resource: z.literal('workspace'), current: AuthorizedWorkspaceSummarySchema })
    .strict(),
  z.object({ resource: z.literal('membership'), current: WorkspaceMemberSchema }).strict(),
  z.object({ resource: z.literal('invitation'), current: WorkspaceInvitationSchema }).strict(),
  z
    .object({
      resource: z.literal('workspace_recovery'),
      current: WorkspaceAccessRecoveryStateSchema,
    })
    .strict(),
]);

/** Workspace sharing failure that intentionally exposes no record details. */
const WorkspaceSharingErrorWithoutDetailsSchema = ApiErrorSchema.extend({
  code: z.enum([
    'workspace_access_denied',
    'invitee_unavailable',
    'quick_chat_not_shareable',
    'owner_transfer_required',
    'personal_workspace_not_deletable',
  ]),
  details: z.never().optional(),
}).strict();

/** Failure returned when an invitation no longer permits a terminal transition. */
const WorkspaceInvitationNotPendingErrorSchema = ApiErrorSchema.extend({
  code: z.literal('invitation_not_pending'),
  details: z.object({ current: NonPendingWorkspaceInvitationSchema }).strict(),
}).strict();

/** Failure returned when a Workspace sharing compare-and-set predicate is stale. */
const WorkspaceRevisionConflictErrorSchema = ApiErrorSchema.extend({
  code: z.literal('revision_conflict'),
  details: WorkspaceRevisionConflictDetailsSchema,
}).strict();

/** Failure returned when retention policy blocks Workspace deletion. */
const WorkspaceDeletionBlockedErrorSchema = ApiErrorSchema.extend({
  code: z.literal('workspace_deletion_blocked'),
  details: z.object({ holdRecordIds: z.array(z.string().min(1)) }).strict(),
}).strict();

/** Failure returned when a restore would replace a damaged Workspace and nobody accepted that. */
const WorkspaceDamagedErrorSchema = ApiErrorSchema.extend({
  code: z.literal('workspace_damaged'),
  details: z
    .object({
      damageDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
      failedChecks: z.array(z.string().min(1)).min(1),
    })
    .strict(),
}).strict();

/** Failure returned when another request already owns Workspace deletion. */
const WorkspaceDeletionInProgressErrorSchema = ApiErrorSchema.extend({
  code: z.literal('workspace_deletion_in_progress'),
  details: WorkspaceDeletionStateSchema,
}).strict();

/** Closed typed error family for Workspace sharing operations. */
export const WorkspaceSharingErrorSchema = z.union([
  WorkspaceSharingErrorWithoutDetailsSchema,
  WorkspaceInvitationNotPendingErrorSchema,
  WorkspaceRevisionConflictErrorSchema,
  WorkspaceDeletionBlockedErrorSchema,
  WorkspaceDamagedErrorSchema,
  WorkspaceDeletionInProgressErrorSchema,
]);

/** Safe progress projection for one Workspace deletion request. */
export type WorkspaceDeletionState = z.infer<typeof WorkspaceDeletionStateSchema>;
/** Request that restores the original deleted Workspace from its final operational backup. */
export type RecoverDeletedWorkspaceRequest = z.infer<typeof RecoverDeletedWorkspaceRequestSchema>;
/** Response listing every Workspace authorized for the current caller. */
export type ListAuthorizedWorkspacesResponse = z.infer<
  typeof ListAuthorizedWorkspacesResponseSchema
>;
/** Response listing Workspace memberships visible to the current caller. */
export type ListWorkspaceMembersResponse = z.infer<typeof ListWorkspaceMembersResponseSchema>;
/** Response listing Workspace invitations visible to the current caller. */
export type ListWorkspaceInvitationsResponse = z.infer<
  typeof ListWorkspaceInvitationsResponseSchema
>;
/** Response returned after one invitation mutation. */
export type WorkspaceInvitationMutationResponse = z.infer<
  typeof WorkspaceInvitationMutationResponseSchema
>;
/** Response returned after one membership mutation. */
export type WorkspaceMemberMutationResponse = z.infer<typeof WorkspaceMemberMutationResponseSchema>;
/** Response returned after ownership transfer. */
export type WorkspaceOwnershipMutationResponse = z.infer<
  typeof WorkspaceOwnershipMutationResponseSchema
>;
/** Response returned by Workspace access recovery reads and mutations. */
export type WorkspaceAccessRecoveryResponse = z.infer<typeof WorkspaceAccessRecoveryResponseSchema>;
/** Response returned while or after one Workspace deletion advances. */
export type WorkspaceDeletionResponse = z.infer<typeof WorkspaceDeletionResponseSchema>;
/** Response returned after recovering one deleted Workspace. */
export type RecoverDeletedWorkspaceResponse = z.infer<typeof RecoverDeletedWorkspaceResponseSchema>;
/** Safe current record returned by one Workspace sharing revision conflict. */
export type WorkspaceRevisionConflictDetails = z.infer<
  typeof WorkspaceRevisionConflictDetailsSchema
>;
/** Closed typed error family for Workspace sharing operations. */
export type WorkspaceSharingError = z.infer<typeof WorkspaceSharingErrorSchema>;
