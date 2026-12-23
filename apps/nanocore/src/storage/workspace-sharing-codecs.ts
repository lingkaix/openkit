import { UserIdSchema, WorkspaceIdSchema } from '@openkit/protocol';
import { OpenKitAccessTokenScopeSchema } from '@openkit/protocol/retained';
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
