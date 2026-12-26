import { allocateEntityId, type PolicyDocumentV1 } from '@openkit/protocol';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { coreTarget } from '../storage/workspace-target.js';
import { createOpenKitAccessTokenSecret, hashOpenKitAccessTokenSecret } from './access-token.js';
import type { OpenKitAccessTokenRecord } from './access-token-store.js';
import type { ChannelTokenGrant, ChannelTokenSettlement } from './channel-token-tx.js';
import type { Actor } from './identity.js';
import { identityStorageOps } from './identity-storage.js';
import { presentControlFacts } from './identity-tx.js';

/** Reads the Tokens of one person's Channel, the newest first. No other Token is decoded. */
export async function readChannelTokens(
  dataRoot: string,
  input: { readonly owner: string; readonly channel: string }
): Promise<readonly OpenKitAccessTokenRecord[]> {
  return getCoreStorageClient(dataRoot).read(
    coreTarget(dataRoot),
    identityStorageOps.channelTokensRead,
    { owner: input.owner, channel: input.channel }
  );
}

/**
 * Replaces the Token of one Channel for its signed-in owner. Null means that the owner may not do it now.
 *
 * Core selects this Token by its Channel and never by a secret, so nobody gets the secret.
 */
export async function grantChannelToken(
  dataRoot: string,
  input: Pick<ChannelTokenGrant, 'operation' | 'channel' | 'scope' | 'workspaceIds'> & {
    readonly actor: Actor;
    readonly serverPolicy: PolicyDocumentV1 | null;
  }
): Promise<OpenKitAccessTokenRecord | null> {
  const { actor, serverPolicy, ...grant } = input;
  const tokenHash = hashOpenKitAccessTokenSecret(createOpenKitAccessTokenSecret());
  const { value } = await getCoreStorageClient(dataRoot).write(
    coreTarget(dataRoot),
    identityStorageOps.channelTokenGrant,
    {
      ...grant,
      actor: presentControlFacts(actor),
      token: { tokenId: allocateEntityId('tok'), tokenHash },
      ...(serverPolicy ? { serverPolicy } : {}),
    }
  );
  return value;
}

/** Ends the Channel Tokens that fit none of the live records, and returns how many ended. */
export async function settleChannelTokens(
  dataRoot: string,
  input: Omit<ChannelTokenSettlement, 'actor'> & { readonly actor: Actor | null }
): Promise<number> {
  const { value } = await getCoreStorageClient(dataRoot).write(
    coreTarget(dataRoot),
    identityStorageOps.channelTokensSettle,
    { ...input, actor: input.actor && presentControlFacts(input.actor) }
  );
  return value.length;
}
