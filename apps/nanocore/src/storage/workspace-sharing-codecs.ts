import { UserIdSchema, WorkspaceIdSchema } from '@openkit/protocol';
import {
  AuthorizedWorkspaceSummarySchema,
  OpenKitAccessTokenScopeSchema,
  WorkspaceAccessRecoveryStateSchema,
  WorkspaceInvitationSchema,
  WorkspaceMemberSchema,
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
      code: z.literal('invalid_request'),
      message: z.literal('Invitation expiry must be in the future and within seven days.'),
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
