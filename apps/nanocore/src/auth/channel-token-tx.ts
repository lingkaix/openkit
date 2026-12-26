import { AccessTokenIdSchema, PolicyDocumentV1Schema, UserIdSchema } from '@openkit/protocol';
import { CreateOpenKitAccessTokenRequestSchema } from '@openkit/protocol/retained';
import { z } from 'zod';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import type { StorageReadTx, StorageWriteTx } from '../storage/core-write-operation-table.js';
import { ControlCoreSharingActorSchema } from '../storage/workspace-sharing-codecs.js';
import { ChannelEndsSchema, ControlAccessTokenVerificationSchema } from './access-token.js';
import type { OpenKitAccessTokenRecord } from './access-token-store.js';
import { isCanonicalUserActiveInTx } from './canonical-user-records.js';
import type { Actor } from './identity.js';
import {
  evaluateCoreAuthorizationInTx,
  getOpenKitAccessTokenRecordInTx,
  insertOpenKitAccessTokenRecordInTx,
  permitsNativeEntryInTx,
  presentControlFacts,
  recordTokenLifecycleAuditInTx,
} from './identity-tx.js';

const DAY_MS = 86_400_000;

/** The request to replace the authority of one Channel. The secret of the new Token is never kept. */
export const ChannelTokenGrantSchema = z.strictObject({
  actor: ControlCoreSharingActorSchema,
  operation: z.enum(['channel.confirm', 'channel.update']),
  channel: ChannelEndsSchema,
  scope: CreateOpenKitAccessTokenRequestSchema.shape.scope.exclude(['server-admin']),
  workspaceIds: CreateOpenKitAccessTokenRequestSchema.shape.workspaceIds,
  token: z.strictObject({
    tokenId: AccessTokenIdSchema,
    tokenHash: ControlAccessTokenVerificationSchema.shape.expectedHash,
  }),
  serverPolicy: PolicyDocumentV1Schema.optional(),
});
export type ChannelTokenGrant = z.infer<typeof ChannelTokenGrantSchema>;

/** The request to end every Channel Token that fits none of the records. */
export const ChannelTokenSettlementSchema = z.strictObject({
  /** The person whose change ended them. Null when Core compares by itself. */
  actor: ControlCoreSharingActorSchema.nullable(),
  /** The Channels that the change touched. Null means every Channel. */
  channels: z.array(z.string().min(1)).nullable(),
  live: z.array(ChannelEndsSchema),
});
export type ChannelTokenSettlement = z.infer<typeof ChannelTokenSettlementSchema>;

export const ChannelTokensQuerySchema = z.strictObject({
  owner: UserIdSchema,
  channel: z.string().min(1),
});
export type ChannelTokensQuery = z.infer<typeof ChannelTokensQuerySchema>;

/** The Channel that a Token names. A row that is no valid JSON names none. */
const NAMED = (member: 'id' | 'ends') =>
  `CASE WHEN json_valid(principal_ref_json) THEN json_extract(principal_ref_json, '$.channel.${member}') END`;

/** Reads the Tokens of one Channel of one person, the newest first. */
export function listChannelTokensInTx(
  tx: StorageReadTx,
  { owner, channel }: ChannelTokensQuery
): OpenKitAccessTokenRecord[] {
  return tx
    .all<{ readonly tokenId: string }>(
      `SELECT token_id AS tokenId FROM openkit_access_tokens
       WHERE owner_user_id = ? AND ${NAMED('id')} = ?
       ORDER BY issued_at DESC, token_id DESC`,
      owner,
      channel
    )
    .map(({ tokenId }) => getOpenKitAccessTokenRecordInTx(tx, tokenId)!);
}

/**
 * Ends the active Channel Tokens that `isLive` does not keep. The rows are not decoded, so a damaged one
 * ends too and keeps nobody else from an answer.
 */
function endChannelTokensInTx(
  tx: StorageWriteTx,
  actor: Actor | null,
  now: Date,
  isLive: (named: { readonly id: string; readonly ends: string }) => boolean
): string[] {
  const ended = tx
    .all<{ readonly tokenId: string; readonly id: string; readonly ends: string }>(
      `SELECT token_id AS tokenId, ${NAMED('id')} AS id, ${NAMED('ends')} AS ends
       FROM openkit_access_tokens
       WHERE status = 'active' AND ${NAMED('id')} IS NOT NULL`
    )
    .filter((named) => !isLive(named));
  for (const { tokenId } of ended) {
    tx.run(
      `UPDATE openkit_access_tokens SET status = 'revoked', revoked_at = ?
       WHERE token_id = ? AND status = 'active'`,
      now.toISOString(),
      tokenId
    );
    if (actor) recordTokenLifecycleAuditInTx(tx, 'auth.token.revoke', { tokenId }, actor, now);
    else
      appendAuditEvent(
        tx,
        prepareAuditEvent({
          workspaceId: null,
          action: 'auth.token.revoke',
          category: 'system',
          actor: { kind: 'system', id: 'openkit-channels', responsibleUserId: null },
          outcome: 'succeeded',
          resource: `auth-token:${tokenId}`,
          severity: 'info',
          now,
          summary: `Access token ${tokenId} revoked, because it fits no present Channel.`,
        })
      );
  }
  return ended.map(({ tokenId }) => tokenId);
}

/** Ends what the present records do not carry any more, and returns the ended Tokens. */
export function settleChannelTokensInTx(
  tx: StorageWriteTx,
  { actor, channels, live }: ChannelTokenSettlement,
  now: Date
): string[] {
  const touched = channels && new Set(channels);
  const present = new Map(live.map(({ id, ends }) => [id, ends]));
  return endChannelTokensInTx(
    tx,
    actor && presentControlFacts(actor),
    now,
    ({ id, ends }) => (touched !== null && !touched.has(id)) || present.get(id) === ends
  );
}

/**
 * Gives one Channel its only Token, for exactly these two ends, and ends the earlier ones in the same
 * transaction. Only the signed-in owner can do this, and the Token never has administrator rights.
 *
 * The caller proved the rights on the inside end just before. This transaction repeats what the Core
 * database decides: the credential, the person and the Policy of the server.
 */
export function grantChannelTokenInTx(
  tx: StorageWriteTx,
  input: ChannelTokenGrant,
  now: Date
): OpenKitAccessTokenRecord | null {
  const actor = presentControlFacts(input.actor);
  const owner = actor.userId;
  if (
    actor.kind === 'token' ||
    !permitsNativeEntryInTx(tx, actor, input.operation) ||
    !isCanonicalUserActiveInTx(tx, owner) ||
    evaluateCoreAuthorizationInTx(
      tx,
      actor,
      { kind: 'user' },
      'api.call',
      true,
      now,
      input.serverPolicy
    ).effect !== 'allow'
  )
    return null;
  endChannelTokensInTx(tx, actor, now, ({ id }) => id !== input.channel.id);
  const { tokenId } = input.token;
  const record = insertOpenKitAccessTokenRecordInTx(tx, {
    ...input.token,
    ownerUserId: owner,
    principalRef: { kind: 'integration', id: tokenId, channel: input.channel },
    issuerRef: { kind: 'user', id: owner },
    scope: input.scope,
    workspaceIds: input.workspaceIds,
    issuedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + 365 * DAY_MS).toISOString(),
  });
  recordTokenLifecycleAuditInTx(tx, 'auth.token.issue', record, actor, now);
  return record;
}
