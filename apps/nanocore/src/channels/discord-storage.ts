import { randomUUID } from 'node:crypto';
import {
  ApprovalRequestIdSchema,
  RequestIdSchema,
  ThreadIdSchema,
  UserIdSchema,
  UserInputRequestIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { z } from 'zod';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { isCanonicalUserActiveInTx } from '../auth/canonical-user-records.js';
import { resolveSessionDeploymentAdminTokenIdInTx } from '../auth/identity-tx.js';
import {
  ANSWERS_NO_RECORD,
  defineOwnerStorageOperations,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteContext,
} from '../storage/core-write-operation-table.js';
import { parseStorageCaller, type StorageCaller } from '../storage/storage-caller.js';
import { discordFreshnessMs, discordTransportSnowflake } from './discord-interaction.js';

const person = z.strictObject({ caller: z.unknown().transform(parseStorageCaller) });
const account = discordTransportSnowflake;
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const binding = z.strictObject({
  userId: UserIdSchema,
  revision: z.uuid(),
  externalAccountId: account,
  pairedAt: z.int().nonnegative(),
});
export type DiscordBinding = z.output<typeof binding>;
const disclosure = z.strictObject({
  userId: UserIdSchema,
  revision: z.uuid(),
  externalAccountId: account,
  workspaceId: WorkspaceIdSchema,
  threadId: ThreadIdSchema,
  requestId: z.union([ApprovalRequestIdSchema, UserInputRequestIdSchema]),
  kind: z.enum(['approval', 'user-input']),
  tokenDigest: digest,
  contentDigest: digest,
});
const envelope = z.strictObject({
  requestId: RequestIdSchema,
  eventId: account,
  applicationId: account,
  payloadDigest: digest,
});
type Envelope = z.output<typeof envelope>;
const common = { families: ['core'] as const, bindSubject: () => 'core' };
const write = {
  ...common,
  kind: 'write' as const,
  receipt: { mode: 'none' as const },
  answer: ANSWERS_NO_RECORD,
};
const verified = () => ({ allowed: true as const, grant: null });
function parse<T>(schema: z.ZodType<T>, input: unknown) {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new StorageOperationRefusalError('invalid_request');
  return parsed.data;
}
export function authorizePerson({ tx }: StorageReadContext, { caller }: { caller: StorageCaller }) {
  if (caller.kind !== 'user' || !isCanonicalUserActiveInTx(tx, caller.userId))
    throw new StorageOperationRefusalError('forbidden');
  return { allowed: true as const, grant: caller.userId };
}
export function selected(
  tx: StorageReadTx,
  selector: 'external_account_id' | 'user_id',
  id: string
) {
  const row = tx.get<DiscordBinding>(
    `SELECT user_id AS userId,revision,external_account_id AS externalAccountId,paired_at AS pairedAt FROM channel_account_bindings WHERE channel_kind='discord' AND ${selector}=? AND revoked_at IS NULL`,
    id
  );
  if (!row || !isCanonicalUserActiveInTx(tx, row.userId)) return null;
  const result = binding.safeParse(row);
  if (!result.success) throw new StorageOperationRefusalError('recovery_required');
  return result.data;
}
function audit(
  ctx: StorageWriteContext,
  userId: string,
  revision: string,
  action: 'bind' | 'unbind',
  requestId: string
) {
  const administrator =
    resolveSessionDeploymentAdminTokenIdInTx(ctx.tx, userId, new Date(ctx.now)) !== null;
  appendAuditEvent(
    ctx.tx,
    prepareAuditEvent({
      actor: { kind: 'user', id: userId },
      category: 'command',
      action: `channel.discord.${action}`,
      resource: `discord:binding:${revision}`,
      requestId,
      outcome: 'succeeded',
      summary: `Discord ${action}. Deployment administrator at the time: ${administrator ? 'yes' : 'no'}.`,
      now: new Date(ctx.now),
    })
  );
}
function requireBinding(ctx: StorageReadContext, input: z.output<typeof disclosure>) {
  const live = selected(ctx.tx, 'external_account_id', input.externalAccountId);
  if (!live || live.userId !== input.userId || live.revision !== input.revision)
    throw new StorageOperationRefusalError('forbidden');
  return { allowed: true as const, grant: live };
}

/** Only the authenticated Discord entry may reserve an occurrence. Neither secret nor answer bytes cross the wire. */
export const discordStorage = defineOwnerStorageOperations('Channels', {
  inbound: {
    ...common,
    kind: 'write',
    op: 'channel.inbound',
    authorize: verified,
    validateInput: (input: unknown) => parse(envelope, input),
    validateOutput: (value: unknown) => RequestIdSchema.parse(value),
    receipt: {
      mode: 'required',
      commandName: 'channel.inbound',
      ttlMs: null,
      keyFromInput: (input: Envelope) => ({
        requestId: input.requestId,
        scope: { channel: 'discord' },
        semanticInput: {
          eventId: input.eventId,
          applicationId: input.applicationId,
          payloadDigest: input.payloadDigest,
        },
        responseKind: 'storage-receipt',
        responseId: input.requestId,
      }),
      authorizeReplay: verified,
      checkPriorEffectOnMiss: (tx: StorageReadTx, input: Envelope) => {
        if (
          tx.get(
            "SELECT 1 FROM idempotency_requests WHERE command_name='channel.inbound' AND request_id=?",
            input.requestId
          )
        )
          throw new StorageOperationRefusalError('recovery_required');
      },
    },
    answer: {
      requested: (_ctx, input: Envelope) => input.requestId,
      key: (id: string) => id,
      project: (_tx, _input, { receipt }) => {
        if (!receipt) throw new StorageOperationRefusalError('recovery_required');
        return receipt.responseId;
      },
    },
    handler: () => {},
  },
  mine: {
    ...common,
    kind: 'read',
    op: 'channel.discord.binding',
    authorize: authorizePerson,
    validateInput: (input: unknown) => parse(person, input),
    validateOutput: (value: unknown) => binding.nullable().parse(value),
    handler: (ctx, _input, userId: string) => selected(ctx.tx, 'user_id', userId),
  },
  resolve: {
    ...common,
    kind: 'read',
    op: 'channel.discord.resolve',
    authorize: verified,
    validateInput: (input: unknown) => parse(account, input),
    validateOutput: (value: unknown) => binding.nullable().parse(value),
    handler: (ctx, id: string) => selected(ctx.tx, 'external_account_id', id),
  },
  challenge: {
    ...write,
    op: 'channel.discord.challenge',
    authorize: authorizePerson,
    validateInput: (input: unknown) => parse(person.extend({ digest }), input),
    validateOutput: (value: unknown) => z.int().positive().parse(value),
    handler: (ctx: StorageWriteContext, { digest }: { digest: string }, userId: string) => {
      const expiresAt = Date.parse(ctx.now) + discordFreshnessMs;
      ctx.tx.run(
        "INSERT INTO channel_pairing_challenges(digest,channel_kind,user_id,expires_at) VALUES (?,'discord',?,?)",
        digest,
        userId,
        expiresAt
      );
      return expiresAt;
    },
  },
  pair: {
    ...write,
    op: 'channel.discord.bind',
    authorize: verified,
    validateInput: (input: unknown) =>
      parse(
        z.strictObject({ externalAccountId: account, digest, requestId: RequestIdSchema }),
        input
      ),
    validateOutput: (value: unknown) => z.boolean().parse(value),
    handler: (
      ctx: StorageWriteContext,
      input: { externalAccountId: string; digest: string; requestId: string }
    ) => {
      const { tx } = ctx;
      const now = Date.parse(ctx.now);
      const challenge = tx.get<{ userId: string }>(
        "SELECT user_id AS userId FROM channel_pairing_challenges WHERE channel_kind='discord' AND digest=? AND consumed_at IS NULL AND expires_at>?",
        input.digest,
        now
      );
      if (!challenge || !isCanonicalUserActiveInTx(tx, challenge.userId)) return false;
      const { userId } = challenge;
      if (
        tx.get(
          "SELECT 1 FROM channel_account_bindings WHERE channel_kind='discord' AND revoked_at IS NULL AND (external_account_id=? OR user_id=?)",
          input.externalAccountId,
          userId
        )
      )
        return false;
      if (
        tx.run(
          'UPDATE channel_pairing_challenges SET consumed_at=? WHERE digest=? AND consumed_at IS NULL AND expires_at>?',
          now,
          input.digest,
          now
        ).changes !== 1
      )
        return false;
      const revision = randomUUID();
      tx.run(
        "INSERT INTO channel_account_bindings(revision,channel_kind,external_account_id,user_id,paired_at) VALUES (?,'discord',?,?,?)",
        revision,
        input.externalAccountId,
        userId,
        now
      );
      audit(ctx, userId, revision, 'bind', input.requestId);
      return true;
    },
  },
  revoke: {
    ...write,
    op: 'channel.discord.unbind',
    authorize: authorizePerson,
    validateInput: (input: unknown) => parse(person.extend({ revision: z.uuid() }), input),
    validateOutput: (value: unknown) => z.boolean().parse(value),
    handler: (ctx: StorageWriteContext, { revision }: { revision: string }, userId: string) => {
      const now = Date.parse(ctx.now);
      if (
        ctx.tx.run(
          "UPDATE channel_account_bindings SET revoked_at=? WHERE channel_kind='discord' AND user_id=? AND revision=? AND revoked_at IS NULL",
          now,
          userId,
          revision
        ).changes !== 1
      )
        throw new StorageOperationRefusalError('not_found');
      ctx.tx.run(
        "UPDATE channel_pairing_challenges SET consumed_at=? WHERE channel_kind='discord' AND user_id=? AND consumed_at IS NULL",
        now,
        userId
      );
      audit(ctx, userId, revision, 'unbind', randomUUID());
      return true;
    },
  },
  disclose: {
    ...write,
    op: 'channel.discord.disclose',
    authorize: requireBinding,
    validateInput: (input: unknown) => parse(disclosure, input),
    validateOutput: (value: unknown) => z.boolean().parse(value),
    handler: (ctx: StorageWriteContext, input: z.output<typeof disclosure>) => {
      ctx.tx.run(
        "INSERT INTO channel_disclosures(token_digest,channel_kind,external_account_id,binding_revision,workspace_id,thread_id,pending_request_id,kind,content_digest,expires_at) VALUES (?,'discord',?,?,?,?,?,?,?,?)",
        input.tokenDigest,
        input.externalAccountId,
        input.revision,
        input.workspaceId,
        input.threadId,
        input.requestId,
        input.kind,
        input.contentDigest,
        Date.parse(ctx.now) + discordFreshnessMs
      );
      return true;
    },
  },
  check: {
    ...common,
    kind: 'read',
    op: 'channel.discord.check',
    authorize: requireBinding,
    validateInput: (input: unknown) => parse(disclosure, input),
    validateOutput: (value: unknown) => z.boolean().parse(value),
    handler: (ctx, input: z.output<typeof disclosure>) =>
      Boolean(
        ctx.tx.get(
          "SELECT 1 FROM channel_disclosures WHERE token_digest=? AND channel_kind='discord' AND external_account_id=? AND binding_revision=? AND workspace_id=? AND thread_id=? AND pending_request_id=? AND kind=? AND content_digest=? AND expires_at>?",
          input.tokenDigest,
          input.externalAccountId,
          input.revision,
          input.workspaceId,
          input.threadId,
          input.requestId,
          input.kind,
          input.contentDigest,
          Date.now()
        )
      ),
  },
});
