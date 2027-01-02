import { AccessTokenIdSchema, WorkspaceIdSchema } from '@openkit/protocol';
import type { z } from 'zod';
import {
  StorageOperationRefusalError,
  type StorageReadContext,
} from '../storage/core-write-operation-table.js';
import { ChannelTokensQuerySchema, listChannelTokensInTx } from './channel-token-tx.js';
import {
  CoreAuthorityReadInputSchema,
  readCoreAuthorityInTx,
  readWorkspaceMembershipInTx,
} from './identity-storage.js';

/** The identities selected by the admitted inbox read. No credential enters the request. */
export const InboxAuthorityReadSchema = ChannelTokensQuerySchema.extend({
  tokenId: AccessTokenIdSchema,
  workspaceId: WorkspaceIdSchema,
  extraUserIds: CoreAuthorityReadInputSchema.shape.extraUserIds,
  includeAdminTokensForUserIds: CoreAuthorityReadInputSchema.shape.includeAdminTokensForUserIds,
});

/** Read the same facts as Workspace admission, together with the pending request in this worker turn. */
export function readInboxAuthorityInTx(
  ctx: StorageReadContext,
  input: z.infer<typeof InboxAuthorityReadSchema>
) {
  const { dataRoot, coreTx, generation } = ctx;
  if (!dataRoot || !coreTx || !generation)
    throw new StorageOperationRefusalError('recovery_required');
  const { owner, channel, tokenId, workspaceId, extraUserIds, includeAdminTokensForUserIds } =
    input;
  const { authority } = readCoreAuthorityInTx(coreTx, {
    dataRoot,
    mode: 'workspace',
    targetWorkspaceId: workspaceId,
    actor: { kind: 'token', userId: owner, tokenId },
    extraUserIds,
    includeAdminTokensForUserIds,
  });
  const current = authority.workspaces[workspaceId];
  if (
    current?.generation !== generation ||
    current.status !== 'active' ||
    current.lifecycleState !== 'active' ||
    current.deleteAfter ||
    !authority.users[owner]?.active
  )
    return null;
  const membership = readWorkspaceMembershipInTx(ctx.tx, {
    dataRoot,
    workspaceId,
    generation,
    selection: { memberUserIds: Object.keys(authority.users) },
  });
  return {
    authority,
    snapshots: [membership],
    tokens: listChannelTokensInTx(coreTx, { owner, channel }),
  };
}
