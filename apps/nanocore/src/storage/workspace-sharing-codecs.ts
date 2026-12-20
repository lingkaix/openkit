import { UserIdSchema, WorkspaceIdSchema, WorkspaceRecordSchema } from '@openkit/protocol';
import {
  AcceptWorkspaceInvitationRequestSchema,
  AuthorizedWorkspaceSummarySchema,
  CreateWorkspaceInvitationRequestSchema,
  DeclineWorkspaceInvitationRequestSchema,
  DisableUserRequestSchema,
  LeaveWorkspaceRequestSchema,
  OpenKitAccessTokenScopeSchema,
  RecoverWorkspaceAccessRequestSchema,
  RemoveWorkspaceMemberRequestSchema,
  RetireQuarantinedWorkspaceRequestSchema,
  RevokeWorkspaceInvitationRequestSchema,
  TransferWorkspaceOwnershipRequestSchema,
  WorkspaceAccessRecoveryStateSchema,
  WorkspaceInvitationSchema,
  WorkspaceMemberSchema,
  WorkspaceRetirementResponseSchema,
} from '@openkit/protocol/retained';
import { z } from 'zod';

const actor = z
  .object({
    userId: UserIdSchema,
    kind: z.enum(['local', 'session', 'token']),
    sessionId: z.string().optional(),
    tokenId: z.string().optional(),
    tokenScope: OpenKitAccessTokenScopeSchema.optional(),
    tokenWorkspaceIds: z.array(WorkspaceIdSchema).optional(),
    adminTokenId: z.string().optional(),
  })
  .strict();

/** Existing authenticated actor wire facts, shared by Core lifecycle tuples. */
export { actor as ControlCoreSharingActorSchema };

const receipt = z
  .object({
    key: z.string().min(1),
    command: z.enum([
      'workspace.invitation.create',
      'workspace.invitation.accept',
      'workspace.invitation.decline',
      'workspace.invitation.revoke',
      'workspace.member.remove',
      'workspace.leave',
      'workspace.ownership.transfer',
      'workspace.access.recover',
      'user.disable',
    ]),
    requestId: z.string().min(1),
    scope: z.record(z.string(), z.string()),
    inputHash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    responseKind: z.enum([
      'workspace_invitation',
      'workspace_member',
      'workspace',
      'workspace_recovery',
      'user',
    ]),
    createdAt: z.string().datetime(),
    expiresAt: z.string().datetime(),
  })
  .strict();
const common = { actor, receipt };
const WorkspaceMemberRowDataSchema = z.strictObject({
  workspace_id: WorkspaceIdSchema,
  user_id: UserIdSchema,
  status: z.enum(['active', 'removed']),
  invitation_id: z.string().nullable(),
  joined_at: z.string(),
  removed_at: z.string().nullable(),
  revision: z.number().int().positive(),
  created_at: z.string(),
  updated_at: z.string(),
});

const WorkspaceInvitationRowDataSchema = z.strictObject({
  invitation_id: z.string().min(1),
  workspace_id: WorkspaceIdSchema,
  invitee_user_id: UserIdSchema,
  inviter_user_id: UserIdSchema,
  status: z.enum(['pending', 'accepted', 'declined', 'revoked']),
  expires_at: z.string(),
  accepted_at: z.string().nullable(),
  declined_at: z.string().nullable(),
  revoked_at: z.string().nullable(),
  revision: z.number().int().positive(),
  created_at: z.string(),
  updated_at: z.string(),
});

export const WorkspaceMembershipSnapshotWireSchema = z.strictObject({
  dataRoot: z.string().min(1),
  workspaceId: WorkspaceIdSchema,
  generation: z.number().int().positive(),
  members: z.array(WorkspaceMemberRowDataSchema),
  invitations: z.array(WorkspaceInvitationRowDataSchema),
});

/** Complete existing Core command tuple, including only the authenticated actor and exact domain request. */
export const ControlCoreSharingSchema = z.discriminatedUnion('command', [
  z.strictObject({
    command: z.literal('workspace.membership.query'),
    mode: z.enum(['workspace', 'all']),
    targetWorkspaceId: WorkspaceIdSchema.optional(),
    afterWorkspaceId: WorkspaceIdSchema.optional(),
    selection: z.strictObject({
      memberUserIds: z.array(UserIdSchema).max(256).optional(),
      inviteeUserId: UserIdSchema.optional(),
      invitationId: z.string().min(1).max(128).optional(),
      listMembers: z.boolean().optional(),
      listInvitations: z.boolean().optional(),
    }),
  }),
  z.strictObject({
    command: z.literal('workspace.membership.reconcile-restore'),
    targetWorkspaceId: WorkspaceIdSchema,
    candidateDbPath: z.string().min(1),
    nowIso: z.string().datetime(),
  }),
  z.strictObject({
    command: z.literal('workspace.membership.seed-move'),
    targetWorkspaceId: WorkspaceIdSchema,
    candidateDbPath: z.string().min(1),
    targetOwnerId: UserIdSchema,
    targetMemberUserIds: z.array(UserIdSchema),
    nowIso: z.string().datetime(),
  }),
  z.strictObject({
    command: z.literal('workspace.retire-quarantined'),
    actor,
    request: RetireQuarantinedWorkspaceRequestSchema,
  }),
  z
    .object({
      ...common,
      command: z.literal('workspace.invitation.create'),
      workspaceId: WorkspaceIdSchema,
      request: CreateWorkspaceInvitationRequestSchema,
    })
    .strict(),
  z
    .object({
      ...common,
      command: z.literal('workspace.invitation.accept'),
      invitationId: z.string().min(1),
      request: AcceptWorkspaceInvitationRequestSchema,
    })
    .strict(),
  z
    .object({
      ...common,
      command: z.literal('workspace.invitation.decline'),
      invitationId: z.string().min(1),
      request: DeclineWorkspaceInvitationRequestSchema,
    })
    .strict(),
  z
    .object({
      ...common,
      command: z.literal('workspace.invitation.revoke'),
      workspaceId: WorkspaceIdSchema,
      invitationId: z.string().min(1),
      request: RevokeWorkspaceInvitationRequestSchema,
    })
    .strict(),
  z
    .object({
      ...common,
      command: z.literal('workspace.member.remove'),
      workspaceId: WorkspaceIdSchema,
      memberUserId: UserIdSchema,
      request: RemoveWorkspaceMemberRequestSchema,
    })
    .strict(),
  z
    .object({
      ...common,
      command: z.literal('workspace.leave'),
      workspaceId: WorkspaceIdSchema,
      memberUserId: UserIdSchema,
      request: LeaveWorkspaceRequestSchema,
    })
    .strict(),
  z
    .object({
      ...common,
      command: z.literal('workspace.ownership.transfer'),
      workspaceId: WorkspaceIdSchema,
      workspace: WorkspaceRecordSchema,
      request: TransferWorkspaceOwnershipRequestSchema,
    })
    .strict(),
  z
    .object({
      ...common,
      command: z.literal('workspace.access.recover'),
      workspaceId: WorkspaceIdSchema,
      request: RecoverWorkspaceAccessRequestSchema,
    })
    .strict(),
  z
    .object({
      ...common,
      command: z.literal('user.disable'),
      targetUserId: UserIdSchema,
      request: DisableUserRequestSchema,
    })
    .strict(),
]);
/** Closed family input; its metadata uses the existing cloned-envelope reservation. */
export type ControlCoreSharing = z.infer<typeof ControlCoreSharingSchema>;
/** Main adds the original receipt and the existing non-authority Workspace projection after native preparation. */
export type CoreSharingDraft = ControlCoreSharing extends infer T
  ? T extends ControlCoreSharing
    ? T extends {
        command:
          | 'workspace.retire-quarantined'
          | 'workspace.membership.query'
          | 'workspace.membership.reconcile-restore'
          | 'workspace.membership.seed-move';
      }
      ? never
      : Omit<T, 'receipt' | 'workspace'>
    : never
  : never;
/** Complete current domain responses, never truncated or reread after acknowledgement. */
export const ControlCoreSharingResultSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('membership-snapshots'),
    value: z.array(WorkspaceMembershipSnapshotWireSchema),
    nextWorkspaceId: WorkspaceIdSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal('membership-reconciled'),
  }),
  z.strictObject({ kind: z.literal('retirement'), value: WorkspaceRetirementResponseSchema }),
  z.object({ kind: z.literal('invitation'), value: WorkspaceInvitationSchema }).strict(),
  z.object({ kind: z.literal('member'), value: WorkspaceMemberSchema }).strict(),
  z.object({ kind: z.literal('workspace'), value: AuthorizedWorkspaceSummarySchema }).strict(),
  z.object({ kind: z.literal('recovery'), value: WorkspaceAccessRecoveryStateSchema }).strict(),
  z
    .object({
      kind: z.literal('user'),
      // Preserve the original mutation snapshot; public timestamp validation still follows the ACK and hook.
      value: z
        .object({ userId: UserIdSchema, status: z.literal('disabled'), disabledAt: z.string() })
        .strict(),
    })
    .strict(),
]);
/** Typed success emitted only after the outer FULL commit. */
export type ControlCoreSharingResult = z.infer<typeof ControlCoreSharingResultSchema>;
const refusalBase = { operation: z.literal('core-sharing') };
/** Exact original public refusals; mixed status, message or current-record families fail closed. */
export const ControlCoreSharingRefusalSchema = z.union([
  z.strictObject({
    ...refusalBase,
    code: z.literal('revision_conflict'),
    message: z.literal('Workspace registry revision changed.'),
    status: z.literal(409),
  }),
  z.strictObject({
    ...refusalBase,
    code: z.literal('workspace_deletion_in_progress'),
    message: z.literal('Another deletion request owns this Workspace.'),
    status: z.literal(409),
  }),
  z
    .object({
      ...refusalBase,
      code: z.literal('workspace_access_denied'),
      message: z.literal('Workspace access denied.'),
      status: z.literal(403),
    })
    .strict(),
  z
    .object({
      ...refusalBase,
      code: z.literal('invitee_unavailable'),
      message: z.literal('The invitation target is unavailable.'),
      status: z.literal(404),
    })
    .strict(),
  z
    .object({
      ...refusalBase,
      code: z.literal('owner_transfer_required'),
      message: z.literal('Workspace ownership must be transferred first.'),
      status: z.literal(409),
    })
    .strict(),
  z
    .object({
      ...refusalBase,
      code: z.literal('quick_chat_not_shareable'),
      message: z.literal('Personal Workspaces cannot be shared.'),
      status: z.literal(409),
    })
    .strict(),
  z
    .object({
      ...refusalBase,
      code: z.literal('recovery_required'),
      message: z.literal('The command outcome cannot be proven from its current durable owners.'),
      status: z.literal(409),
    })
    .strict(),
  z
    .object({
      ...refusalBase,
      code: z.literal('recovery_required'),
      message: z.literal('The command effect exists without its matching receipt.'),
      status: z.literal(409),
    })
    .strict(),
  z
    .object({
      ...refusalBase,
      code: z.literal('deployment_admin_required'),
      message: z.literal('Current deployment administrator authority is required.'),
      status: z.literal(403),
    })
    .strict(),
  z
    .object({
      ...refusalBase,
      code: z.literal('idempotency_key_conflict'),
      message: z.literal('The requestId was already used for different command input.'),
      status: z.literal(409),
    })
    .strict(),
  z
    .object({
      ...refusalBase,
      code: z.literal('invalid_request'),
      message: z.literal('The retained record could not be read.'),
      status: z.literal(400),
    })
    .strict(),
  z
    .object({
      ...refusalBase,
      code: z.literal('invitation_not_pending'),
      message: z.literal('Workspace invitation is not pending.'),
      status: z.literal(409),
      details: z.object({ current: WorkspaceInvitationSchema }).strict(),
    })
    .strict(),
  z
    .object({
      ...refusalBase,
      code: z.literal('revision_conflict'),
      message: z.literal('Workspace invitation revision conflict.'),
      status: z.literal(409),
      details: z
        .object({ current: WorkspaceInvitationSchema, resource: z.literal('invitation') })
        .strict(),
    })
    .strict(),
  z
    .object({
      ...refusalBase,
      code: z.literal('revision_conflict'),
      message: z.literal('Workspace membership revision conflict.'),
      status: z.literal(409),
      details: z
        .object({ current: WorkspaceMemberSchema, resource: z.literal('membership') })
        .strict(),
    })
    .strict(),
  z
    .object({
      ...refusalBase,
      code: z.literal('revision_conflict'),
      message: z.literal('Workspace recovery revision conflict.'),
      status: z.literal(409),
      details: z
        .object({
          current: WorkspaceAccessRecoveryStateSchema,
          resource: z.literal('workspace_recovery'),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      ...refusalBase,
      code: z.literal('revision_conflict'),
      message: z.literal('Workspace revision conflict.'),
      status: z.literal(409),
      details: z
        .object({ current: AuthorizedWorkspaceSummarySchema, resource: z.literal('workspace') })
        .strict(),
    })
    .strict(),
]);
/** Family-only refusal, not an extension of unrelated native error details. */
export type ControlCoreSharingRefusal = z.infer<typeof ControlCoreSharingRefusalSchema> & {
  readonly kind?: never;
};
