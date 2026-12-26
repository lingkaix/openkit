import { randomUUID } from 'node:crypto';
import {
  ApprovalRequestIdSchema,
  RequestIdSchema,
  ThreadIdSchema,
  TurnIdSchema,
  UserIdSchema,
  UserInputQuestionSchema,
  UserInputRequestIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { z } from 'zod';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { isCanonicalUserActiveInTx } from '../auth/canonical-user-records.js';
import { resolveSessionDeploymentAdminTokenIdInTx } from '../auth/identity-tx.js';
import type { AnswerGateInput, GateRecord, RespondGateInput } from '../runtime/gate.js';
import {
  ANSWERS_NO_RECORD,
  defineOwnerStorageOperations,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteContext,
  type StorageWriteTx,
  storageIdempotencyKey,
} from '../storage/core-write-operation-table.js';
import { parseStorageCaller, type StorageCaller } from '../storage/storage-caller.js';
import {
  discordFreshnessMs,
  discordTransportSnowflake,
  discordView,
  discordViewDigest,
} from './discord-interaction.js';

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
const origin = disclosure
  .pick({ userId: true, revision: true, workspaceId: true, threadId: true, requestId: true })
  .extend({ turnId: TurnIdSchema, operation: z.enum(['approval.respond', 'question.answer']) });
const envelope = z.strictObject({
  origin: origin.nullable(),
  externalAccountId: account,
  requestId: RequestIdSchema,
  eventId: account,
  applicationId: account,
  payloadDigest: digest,
});
type Envelope = z.output<typeof envelope>;
export type DiscordResponseOrigin = z.output<typeof origin>;
const occurrence = envelope.omit({ origin: true });
type Occurrence = z.output<typeof occurrence>;
const semanticInput = ({ applicationId, eventId, payloadDigest }: Occurrence) => ({
  applicationId,
  eventId,
  payloadDigest,
});
const kept = z.strictObject({ origin: origin.nullable() });
const recordedScope = z.object({
  channel: z.literal('discord'),
  applicationId: account,
  eventId: account,
  externalAccountId: account.optional(),
  origin: z.unknown(),
});

/** The original occurrence is independent of the current binding and whether the Gate is still pending. */
function prior(tx: StorageReadTx, input: Occurrence) {
  const row = tx.get<{
    key: string;
    scope: string;
    hash: string;
    kind: string;
    responseId: string;
    expiresAt: string | null;
  }>(
    `SELECT request_key AS key,scope_json AS scope,input_hash AS hash,response_kind AS kind,response_id AS responseId,expires_at AS expiresAt
       FROM idempotency_requests WHERE command_name='channel.inbound' AND request_id=?`,
    input.requestId
  );
  if (!row) return null;
  const raw: unknown = JSON.parse(row.scope);
  const parsed = recordedScope.safeParse(raw);
  if (
    !parsed.success ||
    row.kind !== 'storage-receipt' ||
    row.responseId !== input.requestId ||
    row.expiresAt !== null ||
    row.key !== storageIdempotencyKey('channel.inbound', input.requestId, parsed.data)
  )
    throw new StorageOperationRefusalError('recovery_required');
  const scope = parsed.data;
  if (
    scope.applicationId !== input.applicationId ||
    scope.eventId !== input.eventId ||
    row.hash !== sha256CanonicalJson(semanticInput(input)) ||
    (scope.externalAccountId !== undefined && scope.externalAccountId !== input.externalAccountId)
  )
    throw new StorageOperationRefusalError('idempotency_key_conflict');
  // Historical attribution that was not recorded is unknown, never filled in from today's binding.
  if (!scope.externalAccountId) return { origin: null };
  const response = origin.nullable().safeParse(scope.origin);
  if (!response.success) throw new StorageOperationRefusalError('recovery_required');
  return { origin: response.data };
}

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

const proofSchema = disclosure.pick({ revision: true, tokenDigest: true });
export type ChannelProof = z.output<typeof proofSchema>;

function disclosed(tx: StorageReadTx, input: z.output<typeof disclosure>) {
  return Boolean(
    tx.get(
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
  );
}

/** The Workspace transaction sees a current Core view and the actual Gate, not a claim about either. */
export function requireChannelProof(
  tx: StorageReadTx | undefined,
  gate: GateRecord | null,
  input: RespondGateInput | AnswerGateInput
) {
  const proof = parse(proofSchema, input.channelProof);
  const deny = () => new StorageOperationRefusalError('forbidden');
  if (
    !tx ||
    !gate ||
    gate.responsibleUserId !== input.actorId ||
    gate.threadId !== input.threadId ||
    gate.workspaceId !== input.workspaceId
  )
    throw deny();
  const binding = selected(tx, 'user_id', input.actorId);
  const view = discordView(gate);
  if (
    !binding ||
    binding.revision !== proof.revision ||
    view.status !== 'available' ||
    !view.responseAllowed
  )
    throw deny();
  if ('approvalRequestId' in input) {
    if (
      view.kind !== 'approval' ||
      input.decision !== 'denied' ||
      gate.raisingTurnId !== input.turnId ||
      gate.requestId !== input.approvalRequestId
    )
      throw deny();
  } else {
    const questions = UserInputQuestionSchema.array().safeParse(gate.questions);
    if (
      view.kind !== 'user-input' ||
      gate.requestId !== input.userInputRequestId ||
      !questions.success ||
      questions.data.length !== Object.keys(input.answers).length ||
      questions.data.some((q) => !Object.hasOwn(input.answers, q.id))
    )
      throw deny();
  }
  if (
    !disclosed(tx, {
      ...proof,
      externalAccountId: binding.externalAccountId,
      userId: input.actorId,
      workspaceId: gate.workspaceId,
      threadId: gate.threadId,
      kind: gate.kind,
      requestId: gate.requestId,
      contentDigest: discordViewDigest(view),
    })
  )
    throw deny();
}

/** Only the authenticated Discord entry may reserve an occurrence. Neither secret nor answer bytes cross the wire. */
export const discordStorage = defineOwnerStorageOperations('Channels', {
  prior: {
    ...common,
    kind: 'read',
    op: 'channel.discord.prior',
    authorize: verified,
    validateInput: (v: unknown) => parse(occurrence, v),
    validateOutput: (v: unknown) => kept.nullable().parse(v),
    handler: ({ tx }, input: Occurrence) => prior(tx, input),
  },
  inbound: {
    ...common,
    kind: 'write',
    op: 'channel.inbound',
    authorize: ({ tx }, input: Envelope) => {
      const source = input.origin;
      const live = source ? selected(tx, 'external_account_id', input.externalAccountId) : null;
      if (source && (!live || live.userId !== source.userId || live.revision !== source.revision))
        throw new StorageOperationRefusalError('forbidden');
      return verified();
    },
    validateInput: (input: unknown) => parse(envelope, input),
    validateOutput: (value: unknown) => RequestIdSchema.parse(value),
    receipt: {
      mode: 'required',
      commandName: 'channel.inbound',
      ttlMs: null,
      keyFromInput: (input: Envelope) => ({
        requestId: input.requestId,
        scope: {
          channel: 'discord',
          applicationId: input.applicationId,
          eventId: input.eventId,
          externalAccountId: input.externalAccountId,
          origin: input.origin,
        },
        semanticInput: semanticInput(input),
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
          throw new StorageOperationRefusalError('idempotency_key_conflict');

        return 'never-happened';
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
  paired: {
    ...common,
    kind: 'read',
    op: 'channel.discord.paired-users',
    authorize: verified,
    validateInput: (v: unknown) => parse(z.null(), v),
    validateOutput: (v: unknown) => UserIdSchema.array().parse(v),
    handler: ({ tx }) =>
      tx
        .all<{ id: string }>(
          "SELECT u.id FROM channel_account_bindings b JOIN users u ON b.user_id=u.id WHERE b.channel_kind='discord' AND b.revoked_at IS NULL AND u.status='active' ORDER BY u.id"
        )
        .map((row) => row.id),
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
    handler: (ctx, input: z.output<typeof disclosure>) => disclosed(ctx.tx, input),
  },
});

interface ChannelAccountBindingRow {
  readonly revision: string;
  readonly channel_kind: string;
  readonly external_account_id: string;
  readonly user_id: string;
  readonly paired_at: number;
  readonly revoked_at: number | null;
}

/** Read-only snapshot of Discord channel pairings from a replaced Core database for restore reconciliation. */
export interface RestoreChannelBindingsSnapshot {
  readonly rows: readonly ChannelAccountBindingRow[];
}

/** Result counts from reconciling Discord pairings, challenges, and disclosures during whole-deployment restore. */
export interface ReconcileChannelsOnRestoreResult {
  readonly endedChannelBindings: number;
  readonly endedChannelChallenges: number;
  readonly endedChannelDisclosures: number;
}

/** Reads channel account bindings from one read-only Core database for restore comparison. */
export function readChannelBindingsForRestoreInTx(
  tx: StorageReadTx
): RestoreChannelBindingsSnapshot {
  const rows = tx.all<ChannelAccountBindingRow>(
    `SELECT revision, channel_kind, external_account_id, user_id, paired_at, revoked_at
     FROM channel_account_bindings`
  );
  return { rows };
}

/**
 * Reconciles channel pairings, open pairing challenges, and disclosures in a staged Core restore
 * database. Challenges and disclosures always end; pairings stay active only when active with the
 * same revision and identity on both sides and an active User (A-IDN-13, A-FLT-74).
 */
export function reconcileChannelsOnRestoreInTx(
  stagedTx: StorageWriteTx,
  replaced: RestoreChannelBindingsSnapshot | null,
  now: Date
): ReconcileChannelsOnRestoreResult {
  const nowMs = now.getTime();
  const endedChannelChallenges = stagedTx.run(
    'UPDATE channel_pairing_challenges SET consumed_at = ? WHERE consumed_at IS NULL',
    nowMs
  ).changes;
  const endedChannelDisclosures = stagedTx.run('DELETE FROM channel_disclosures').changes;

  if (!replaced) {
    const endedChannelBindings = stagedTx.run(
      'UPDATE channel_account_bindings SET revoked_at = ? WHERE revoked_at IS NULL',
      nowMs
    ).changes;
    return { endedChannelBindings, endedChannelChallenges, endedChannelDisclosures };
  }

  const replacedByRevision = new Map(replaced.rows.map((row) => [row.revision, row]));
  const stagedActive = stagedTx.all<ChannelAccountBindingRow>(
    `SELECT revision, channel_kind, external_account_id, user_id, paired_at, revoked_at
     FROM channel_account_bindings
     WHERE revoked_at IS NULL`
  );
  let endedChannelBindings = 0;
  for (const row of stagedActive) {
    const present = replacedByRevision.get(row.revision);
    const activeOnBoth =
      isCanonicalUserActiveInTx(stagedTx, row.user_id) &&
      present !== undefined &&
      present.revoked_at === null &&
      present.channel_kind === row.channel_kind &&
      present.external_account_id === row.external_account_id &&
      present.user_id === row.user_id;
    if (!activeOnBoth) {
      stagedTx.run(
        'UPDATE channel_account_bindings SET revoked_at = ? WHERE revision = ? AND revoked_at IS NULL',
        present?.revoked_at ?? nowMs,
        row.revision
      );
      endedChannelBindings += 1;
    }
  }

  return { endedChannelBindings, endedChannelChallenges, endedChannelDisclosures };
}
