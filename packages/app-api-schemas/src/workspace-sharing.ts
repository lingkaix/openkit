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
} from '@openkit/protocol/retained';
import { z } from 'zod';
import { workspaceRepositorySupplySchema } from './workspace-repository-operations.js';

/** Flat Workspace read with caller-specific relationship metadata, separate from the durable record. */
export const WorkspaceReadResponseSchema = WorkspaceAccessRelationSchema.safeExtend({
  ...WorkspaceRecordSchema.shape,
  repositorySupply: workspaceRepositorySupplySchema.optional(),
  deletionPending: z.boolean().optional(),
});

/** The backups that outlive a deleted Workspace. */
export const RemainingBackupIdsSchema = z
  .array(WorkspaceBackupIdSchema)
  .optional()
  .describe(
    'The backups that are left of the deleted Workspace, the newest first. Each stays until an administrator removes it. Absent when Core could not list them.'
  );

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
    remainingBackupIds: RemainingBackupIdsSchema,
  }).strict(),
]);

const SafeDisplayLabelSchema = z.string().min(1).nullable();
const [ActiveWorkspaceMemberVariant, RemovedWorkspaceMemberVariant] = WorkspaceMemberSchema.options;
const [
  PendingWorkspaceInvitationVariant,
  ExpiredWorkspaceInvitationVariant,
  AcceptedWorkspaceInvitationVariant,
  DeclinedWorkspaceInvitationVariant,
  RevokedWorkspaceInvitationVariant,
] = WorkspaceInvitationSchema.options;

const AuthorizedInvitationLabelsShape = {
  workspaceName: SafeDisplayLabelSchema.optional(),
  inviterName: SafeDisplayLabelSchema.optional(),
  inviteeName: SafeDisplayLabelSchema.optional(),
};

const ClearedInvitationLabelsShape = {
  workspaceName: z.null().optional(),
  inviterName: z.null().optional(),
  inviteeName: z.null().optional(),
};

/** Public member list projection carrying an authorized display label for active members only. */
export const WorkspaceMemberProjectionSchema = z.union([
  ActiveWorkspaceMemberVariant.extend({
    displayName: SafeDisplayLabelSchema.optional(),
  }).strict(),
  RemovedWorkspaceMemberVariant.extend({
    displayName: z.null().optional(),
  }).strict(),
]);

/** Public invitation list projection carrying authorized labels only on entitled active records. */
export const WorkspaceInvitationProjectionSchema = z.union([
  PendingWorkspaceInvitationVariant.extend(AuthorizedInvitationLabelsShape).strict(),
  ExpiredWorkspaceInvitationVariant.extend(ClearedInvitationLabelsShape).strict(),
  AcceptedWorkspaceInvitationVariant.extend(AuthorizedInvitationLabelsShape).strict(),
  DeclinedWorkspaceInvitationVariant.extend(ClearedInvitationLabelsShape).strict(),
  RevokedWorkspaceInvitationVariant.extend(ClearedInvitationLabelsShape).strict(),
]);

/** Response listing every Workspace authorized for the current caller. */
export const ListAuthorizedWorkspacesResponseSchema = z
  .object({ items: z.array(AuthorizedWorkspaceSummarySchema) })
  .strict();

/** Response listing Workspace memberships visible to the current caller. */
export const ListWorkspaceMembersResponseSchema = z
  .object({ items: z.array(WorkspaceMemberProjectionSchema) })
  .strict();

/** Response listing Workspace invitations visible to the current caller. */
export const ListWorkspaceInvitationsResponseSchema = z
  .object({ items: z.array(WorkspaceInvitationProjectionSchema) })
  .strict();

/** Only the addressee gets the reference for the existing decline operation. */
export const WorkspaceInvitationPreviewResponseSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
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
/** Response listing every Workspace authorized for the current caller. */
export type ListAuthorizedWorkspacesResponse = z.infer<
  typeof ListAuthorizedWorkspacesResponseSchema
>;
/** Public member list projection with optional authorized display label. */
export type WorkspaceMemberProjection = z.infer<typeof WorkspaceMemberProjectionSchema>;
/** Public invitation list projection with optional authorized display labels. */
export type WorkspaceInvitationProjection = z.infer<typeof WorkspaceInvitationProjectionSchema>;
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
/** Safe current record returned by one Workspace sharing revision conflict. */
export type WorkspaceRevisionConflictDetails = z.infer<
  typeof WorkspaceRevisionConflictDetailsSchema
>;
/** Closed typed error family for Workspace sharing operations. */
export type WorkspaceSharingError = z.infer<typeof WorkspaceSharingErrorSchema>;
