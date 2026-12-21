import { z } from 'zod';
import {
  InvitationIdSchema,
  RequestIdSchema,
  UserIdSchema,
  WorkspaceIdSchema,
} from '../common/ids.js';
import { TimestampSchema } from '../common/timestamps.js';
import { WorkspaceRecordSchema } from './workspace.js';

/** Durable lifecycle state of one Workspace membership. */
export const WorkspaceMembershipStatusSchema = z.enum(['active', 'removed']);

/** Current Workspace eligibility, independent of the caller's actual membership or ownership. */
export const WorkspaceAccessCauseSchema = z.enum(['membership', 'administrator']);

/** Actual retained relationship and current access cause; administrator eligibility grants no membership. */
export const WorkspaceAccessRelationSchema = z
  .object({
    ownerUserId: UserIdSchema,
    membershipStatus: WorkspaceMembershipStatusSchema.nullable(),
    accessCause: WorkspaceAccessCauseSchema,
  })
  .superRefine((value, context) => {
    if (value.accessCause === 'membership' && value.membershipStatus !== 'active') {
      context.addIssue({
        code: 'custom',
        path: ['membershipStatus'],
        message: 'Membership access requires active membership.',
      });
    }
  });

/** Current invitation outcome, including the computed expired projection. */
export const WorkspaceInvitationEffectiveStatusSchema = z.enum([
  'pending',
  'expired',
  'accepted',
  'declined',
  'revoked',
]);

/** Positive revision used by Workspace sharing compare-and-set mutations. */
export const WorkspaceRevisionSchema = z.number().int().positive();

/** Closed projection returned after one canonical user is disabled. */
export const UserLifecycleSummarySchema = z
  .object({
    userId: UserIdSchema,
    status: z.literal('disabled'),
    disabledAt: TimestampSchema,
  })
  .strict();

/** Authorized Workspace projection returned to one current caller. */
export const AuthorizedWorkspaceSummarySchema = WorkspaceAccessRelationSchema.safeExtend({
  workspace: WorkspaceRecordSchema,
  isOwner: z.boolean(),
  registryRevision: WorkspaceRevisionSchema,
  membershipRevision: WorkspaceRevisionSchema.nullable(),
}).strict();

/** Administrator-safe Workspace access recovery projection. */
export const WorkspaceAccessRecoveryStateSchema = z
  .object({
    workspaceId: WorkspaceIdSchema,
    ownerUserId: UserIdSchema,
    administratorMembershipStatus: WorkspaceMembershipStatusSchema.nullable(),
    registryRevision: WorkspaceRevisionSchema,
  })
  .strict();

/** Fields shared by every Workspace membership projection variant. */
const WorkspaceMemberBaseSchema = z.object({
  workspaceId: WorkspaceIdSchema,
  userId: UserIdSchema,
  invitationId: InvitationIdSchema.nullable(),
  joinedAt: TimestampSchema,
  revision: WorkspaceRevisionSchema,
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});

/** Closed public projection of one Workspace membership. */
export const WorkspaceMemberSchema = z.union([
  WorkspaceMemberBaseSchema.extend({
    status: z.literal('active'),
    isOwner: z.boolean(),
    removedAt: z.null(),
  }).strict(),
  WorkspaceMemberBaseSchema.extend({
    status: z.literal('removed'),
    isOwner: z.literal(false),
    removedAt: TimestampSchema,
  }).strict(),
]);

/** Fields shared by every Workspace invitation projection variant. */
const WorkspaceInvitationBaseSchema = z.object({
  invitationId: InvitationIdSchema,
  workspaceId: WorkspaceIdSchema,
  inviteeUserId: UserIdSchema.nullable(),
  inviterUserId: UserIdSchema,
  expiresAt: TimestampSchema,
  revision: WorkspaceRevisionSchema,
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});

/** Pending invitation projection with no terminal decision. */
const PendingWorkspaceInvitationSchema = WorkspaceInvitationBaseSchema.extend({
  effectiveStatus: z.literal('pending'),
  acceptedAt: z.null(),
  declinedAt: z.null(),
  revokedAt: z.null(),
}).strict();

/** Deadline-expired invitation projection with no terminal decision. */
const ExpiredWorkspaceInvitationSchema = WorkspaceInvitationBaseSchema.extend({
  effectiveStatus: z.literal('expired'),
  acceptedAt: z.null(),
  declinedAt: z.null(),
  revokedAt: z.null(),
}).strict();

/** Accepted invitation projection. */
const AcceptedWorkspaceInvitationSchema = WorkspaceInvitationBaseSchema.extend({
  inviteeUserId: UserIdSchema,
  effectiveStatus: z.literal('accepted'),
  acceptedAt: TimestampSchema,
  declinedAt: z.null(),
  revokedAt: z.null(),
}).strict();

/** Declined invitation projection. */
const DeclinedWorkspaceInvitationSchema = WorkspaceInvitationBaseSchema.extend({
  inviteeUserId: UserIdSchema,
  effectiveStatus: z.literal('declined'),
  acceptedAt: z.null(),
  declinedAt: TimestampSchema,
  revokedAt: z.null(),
}).strict();

/** Revoked invitation projection. */
const RevokedWorkspaceInvitationSchema = WorkspaceInvitationBaseSchema.extend({
  effectiveStatus: z.literal('revoked'),
  acceptedAt: z.null(),
  declinedAt: z.null(),
  revokedAt: TimestampSchema,
}).strict();

/** Closed public projection of one Workspace invitation. */
export const WorkspaceInvitationSchema = z.union([
  PendingWorkspaceInvitationSchema,
  ExpiredWorkspaceInvitationSchema,
  AcceptedWorkspaceInvitationSchema,
  DeclinedWorkspaceInvitationSchema,
  RevokedWorkspaceInvitationSchema,
]);

/** Invitation projection that can no longer accept a terminal transition. */
export const NonPendingWorkspaceInvitationSchema = z.union([
  ExpiredWorkspaceInvitationSchema,
  AcceptedWorkspaceInvitationSchema,
  DeclinedWorkspaceInvitationSchema,
  RevokedWorkspaceInvitationSchema,
]);

/** Registry lifecycle, distinct from the Workspace content record's product status. */
export const WorkspaceRegistryStatusSchema = z.enum(['active', 'deleting', 'deleted', 'retired']);

/** Retained retirement is neither deletion, physical cleanup nor a recovery export. */
export const WorkspaceRetirementResponseSchema = z
  .object({
    retirement: z
      .object({
        workspaceId: WorkspaceIdSchema,
        ownerUserId: UserIdSchema,
        registryRevision: WorkspaceRevisionSchema,
        status: z.literal('retired'),
        dataRetained: z.literal(true),
        storageReclaimed: z.literal(false),
      })
      .strict(),
  })
  .strict();

/** Durable phase of one Workspace deletion request. */
export const WorkspaceDeletionPhaseSchema = z.enum([
  'requested',
  'fenced',
  'blocked',
  'deleting',
  'exported',
  'closure-sealed',
  'staged',
  'deleted',
  'cleaned',
]);

/** Response returned after one canonical user is disabled. */
export const DisableUserResponseSchema = z.object({ user: UserLifecycleSummarySchema }).strict();

/** Creates a targeted or one-time link Workspace invitation; User ID selection stays administrator-only. */
export const CreateWorkspaceInvitationRequestSchema = z
  .strictObject({
    requestId: RequestIdSchema,
    inviteeEmail: z.string().email().optional(),
    inviteeUserId: UserIdSchema.optional(),
    delivery: z.enum(['link']).optional(),
    expiresAt: TimestampSchema.optional(),
  })
  .refine((value) => !(value.inviteeEmail !== undefined && value.inviteeUserId !== undefined), {
    message: 'Provide at most one invitee.',
  });

/** Redeems one Workspace invitation link carrying a one-time code for the authenticated User. */
export const RedeemWorkspaceInvitationRequestSchema = z
  .strictObject({
    requestId: RequestIdSchema,
    workspaceId: WorkspaceIdSchema.optional(),
    code: z.string().min(1).max(256).optional(),
    link: z.string().min(1).max(1024).optional(),
  })
  .refine((value) => (value.code === undefined) !== (value.link === undefined), {
    message: 'Provide exactly one of code or link.',
  });

/** Shared request body for one invitation terminal transition. */
const WorkspaceInvitationTransitionRequestSchema = z
  .object({
    requestId: RequestIdSchema,
    expectedRevision: WorkspaceRevisionSchema,
  })
  .strict();

/** Request that accepts one pending Workspace invitation. */
export const AcceptWorkspaceInvitationRequestSchema = WorkspaceInvitationTransitionRequestSchema;

/** Request that declines one pending Workspace invitation. */
export const DeclineWorkspaceInvitationRequestSchema = WorkspaceInvitationTransitionRequestSchema;

/** Request that revokes one pending Workspace invitation. */
export const RevokeWorkspaceInvitationRequestSchema = WorkspaceInvitationTransitionRequestSchema;

/** Shared request body for removing one current Workspace membership. */
const WorkspaceMembershipRemovalRequestSchema = z
  .object({
    requestId: RequestIdSchema,
    expectedRevision: WorkspaceRevisionSchema,
  })
  .strict();

/** Request that removes one non-owner Workspace member. */
export const RemoveWorkspaceMemberRequestSchema = WorkspaceMembershipRemovalRequestSchema;

/** Request that removes the current caller's non-owner Workspace membership. */
export const LeaveWorkspaceRequestSchema = WorkspaceMembershipRemovalRequestSchema;

/** Request that transfers Workspace ownership to one active member. */
export const TransferWorkspaceOwnershipRequestSchema = z
  .object({
    requestId: RequestIdSchema,
    targetUserId: UserIdSchema,
    expectedRegistryRevision: WorkspaceRevisionSchema,
  })
  .strict();

/** Administrator-only bounded action for restoring the caller's Workspace access. */
export const RecoverWorkspaceAccessRequestSchema = z
  .object({
    action: z.enum(['add-self-as-member', 'transfer-ownership-to-self']),
    requestId: RequestIdSchema,
    expectedRegistryRevision: WorkspaceRevisionSchema,
  })
  .strict();

/** Request that disables one exact canonical user. */
export const DisableUserRequestSchema = z.object({ requestId: RequestIdSchema }).strict();

/** Administrator command that retains quarantined data without reclaiming storage. */
export const RetireQuarantinedWorkspaceRequestSchema = z
  .object({
    workspaceId: WorkspaceIdSchema,
    requestId: RequestIdSchema,
    expectedRegistryRevision: WorkspaceRevisionSchema,
    confirmation: z.string(),
  })
  .strict();

/** Owner-confirmed request that permanently deletes one Workspace. */
export const DeleteWorkspaceRequestSchema = z
  .object({
    requestId: RequestIdSchema,
    expectedRegistryRevision: WorkspaceRevisionSchema,
    confirmation: z.string().min(1),
  })
  .strict()
  .superRefine((value, context) => {
    const prefix = 'permanently-delete-workspace:';
    const suffix = `:${value.expectedRegistryRevision}`;
    if (
      !value.confirmation.startsWith(prefix) ||
      !value.confirmation.endsWith(suffix) ||
      value.confirmation.length <= prefix.length + suffix.length
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Confirmation must bind a Workspace and the expected registry revision.',
        path: ['confirmation'],
      });
    }
  });

/** Durable lifecycle state of one Workspace membership. */
export type WorkspaceMembershipStatus = z.infer<typeof WorkspaceMembershipStatusSchema>;
/** Current Workspace eligibility, independent of the caller's actual membership or ownership. */
export type WorkspaceAccessCause = z.infer<typeof WorkspaceAccessCauseSchema>;
/** Actual retained relationship and current access cause. */
export type WorkspaceAccessRelation = z.infer<typeof WorkspaceAccessRelationSchema>;
/** Current invitation outcome, including the computed expired projection. */
export type WorkspaceInvitationEffectiveStatus = z.infer<
  typeof WorkspaceInvitationEffectiveStatusSchema
>;
/** Closed projection returned after one canonical user is disabled. */
export type UserLifecycleSummary = z.infer<typeof UserLifecycleSummarySchema>;
/** Authorized Workspace projection returned to one current caller. */
export type AuthorizedWorkspaceSummary = z.infer<typeof AuthorizedWorkspaceSummarySchema>;
/** Administrator-safe Workspace access recovery projection. */
export type WorkspaceAccessRecoveryState = z.infer<typeof WorkspaceAccessRecoveryStateSchema>;
/** Closed public projection of one Workspace membership. */
export type WorkspaceMember = z.infer<typeof WorkspaceMemberSchema>;
/** Closed public projection of one Workspace invitation. */
export type WorkspaceInvitation = z.infer<typeof WorkspaceInvitationSchema>;
/** Registry lifecycle status. */
export type WorkspaceRegistryStatus = z.infer<typeof WorkspaceRegistryStatusSchema>;
/** Safe retirement result, without content or physical-cleanup inference. */
export type WorkspaceRetirementResponse = z.infer<typeof WorkspaceRetirementResponseSchema>;
/** Durable phase of one Workspace deletion request. */
export type WorkspaceDeletionPhase = z.infer<typeof WorkspaceDeletionPhaseSchema>;
/** Response returned after one canonical user is disabled. */
export type DisableUserResponse = z.infer<typeof DisableUserResponseSchema>;
/** Request that creates one Workspace invitation. */
export type CreateWorkspaceInvitationRequest = z.infer<
  typeof CreateWorkspaceInvitationRequestSchema
>;
/** Request that redeems one Workspace invitation link. */
export type RedeemWorkspaceInvitationRequest = z.infer<
  typeof RedeemWorkspaceInvitationRequestSchema
>;
/** Request that accepts one pending Workspace invitation. */
export type AcceptWorkspaceInvitationRequest = z.infer<
  typeof AcceptWorkspaceInvitationRequestSchema
>;
/** Request that declines one pending Workspace invitation. */
export type DeclineWorkspaceInvitationRequest = z.infer<
  typeof DeclineWorkspaceInvitationRequestSchema
>;
/** Request that revokes one pending Workspace invitation. */
export type RevokeWorkspaceInvitationRequest = z.infer<
  typeof RevokeWorkspaceInvitationRequestSchema
>;
/** Request that removes one non-owner Workspace member. */
export type RemoveWorkspaceMemberRequest = z.infer<typeof RemoveWorkspaceMemberRequestSchema>;
/** Request that removes the current caller's non-owner Workspace membership. */
export type LeaveWorkspaceRequest = z.infer<typeof LeaveWorkspaceRequestSchema>;
/** Request that transfers Workspace ownership to one active member. */
export type TransferWorkspaceOwnershipRequest = z.infer<
  typeof TransferWorkspaceOwnershipRequestSchema
>;
/** Administrator-only bounded request for restoring the caller's Workspace access. */
export type RecoverWorkspaceAccessRequest = z.infer<typeof RecoverWorkspaceAccessRequestSchema>;
/** Request that disables one exact canonical user. */
export type DisableUserRequest = z.infer<typeof DisableUserRequestSchema>;
/** Exact native retained-retirement input. */
export type RetireQuarantinedWorkspaceRequest = z.infer<
  typeof RetireQuarantinedWorkspaceRequestSchema
>;
/** Owner-confirmed request that permanently deletes one Workspace. */
export type DeleteWorkspaceRequest = z.infer<typeof DeleteWorkspaceRequestSchema>;
