import {
  AuditEventIdSchema,
  AuditEventSchema,
  RequestIdSchema,
  ThreadIdSchema,
  TurnIdSchema,
  UserIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { z } from 'zod';
import { DiscordSnowflakeSchema } from '../channels/discord-snowflake.js';
import {
  AttentionAttemptClaimSchema,
  AttentionClaimedDeliverySchema,
  AttentionDeliverySchema,
  AttentionEnqueueSchema,
} from '../notifications/attention-codecs.js';
import { ControlAttentionAttemptCompletionSchema } from './attention-attempt-completion-codecs.js';

const Digest = z.string().regex(/^[a-f0-9]{64}$/);
const Instant = z.number().int().nonnegative().safe();

export const CommunicationAttentionClaimSchema = AttentionAttemptClaimSchema.extend({
  channel: z.literal('discord'),
  bindingRevision: RequestIdSchema,
});

export const CommunicationDisclosureKeySchema = z.object({
  tokenDigest: Digest,
  externalAccountId: DiscordSnowflakeSchema,
  bindingRevision: RequestIdSchema,
  userId: UserIdSchema,
  workspaceId: WorkspaceIdSchema,
  threadId: ThreadIdSchema,
  pendingRequestId: z.string().min(1),
});

export const CommunicationDisclosureSchema = z.object({
  kind: z.enum(['approval', 'user-input']),
  contentDigest: Digest,
  expiresAt: Instant,
});

export const CommunicationDisclosureWriteSchema = CommunicationDisclosureKeySchema.extend(
  CommunicationDisclosureSchema.shape
).strict();

export type CommunicationDisclosureKey = z.infer<typeof CommunicationDisclosureKeySchema>;
export type CommunicationDisclosureWrite = z.infer<typeof CommunicationDisclosureWriteSchema>;

export const ChannelNativeInputHashSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/);
export const ChannelRefusalCodeSchema = z.string().regex(/^[a-z0-9_-]{1,80}$/);

/** Original version-1 pairing Audit relay identity. */
export const PairingAuditIntentSchema = z.strictObject({
  deploymentId: z.string().min(1),
  sourceOwner: z.literal('communication'),
  verb: z.literal('relay-pairing-audit'),
  occurrenceKey: z.string().min(1),
  requestId: RequestIdSchema,
  target: z.strictObject({ eventId: AuditEventIdSchema }),
  expectedGeneration: RequestIdSchema,
  inputDigest: Digest,
});

const DeleteAccount = z.strictObject({
  kind: z.literal('delete-account'),
  externalAccountId: DiscordSnowflakeSchema,
});

export const DiscordRetentionSelectionSchema = z.discriminatedUnion('kind', [
  DeleteAccount,
  z.strictObject({ kind: z.literal('expire') }),
]);

export const DiscordRetentionCommandSchema = z.strictObject({
  requestId: RequestIdSchema,
  userId: UserIdSchema,
  action: DiscordRetentionSelectionSchema,
});

export type DiscordRetentionCommand = z.infer<typeof DiscordRetentionCommandSchema>;
export type DiscordRetentionSelection = z.infer<typeof DiscordRetentionSelectionSchema>;

export const DiscordRetentionCountsSchema = z.strictObject({
  bindings: Instant,
  challenges: Instant,
  disclosures: Instant,
  redactedInbound: Instant,
  heldInbound: Instant,
});

export const DiscordRetentionAckSchema = DiscordRetentionCountsSchema.extend({
  auditEventId: AuditEventSchema.shape.id,
});

export type DiscordRetentionAck = z.infer<typeof DiscordRetentionAckSchema>;

const Authority = z.strictObject({
  userId: UserIdSchema,
  administratorAtEvent: z.boolean(),
});

const Envelope = z.strictObject({
  deploymentId: z.string().min(1),
  sourceOwner: z.literal('communication'),
  verb: z.literal('channel.inbound'),
  occurrenceKey: z.string().min(1),
  requestId: RequestIdSchema,
  inputDigest: Digest,
});

const Origin = z.strictObject({
  envelope: Envelope,
  workspaceId: WorkspaceIdSchema,
  threadId: ThreadIdSchema,
  turnId: TurnIdSchema,
  pendingRequestId: z.string().min(1),
  userId: UserIdSchema,
  bindingRevision: RequestIdSchema,
  disclosureDigest: Digest,
  operation: z.enum(['question.answer', 'approval.respond']),
});

const Applied = {
  receiptDigest: z.string().min(1),
  disposition: z.literal('applied'),
};

const InboundReceipt = z.strictObject({
  ...Applied,
  intent: Envelope,
  result: z.strictObject({ kind: z.literal('pending-decision'), decisionRef: z.string().min(1) }),
});

const HandledReceipt = z.strictObject({
  ...Applied,
  intent: Envelope,
  result: z.strictObject({ kind: z.literal('handled') }),
});

const PairingReceipt = z.strictObject({
  ...Applied,
  intent: PairingAuditIntentSchema,
  result: z.strictObject({ eventId: AuditEventSchema.shape.id }),
});

/** Closed mutations carried by the shared communication worker channel. */
export const CommunicationWriterCommandSchema = z.discriminatedUnion('stage', [
  z.strictObject({
    stage: z.literal('stage-envelope'),
    envelope: Envelope,
    externalAccountId: DiscordSnowflakeSchema,
  }),
  z.strictObject({
    stage: z.literal('issue-challenge'),
    authority: Authority,
    input: z.strictObject({ userId: UserIdSchema, digest: Digest, expiresAt: Instant }),
  }),
  z.strictObject({
    stage: z.literal('revoke-challenges'),
    authority: Authority,
    input: z.strictObject({ userId: UserIdSchema }),
  }),
  z.strictObject({
    stage: z.literal('pair'),
    authority: Authority,
    input: z.strictObject({
      envelope: Envelope,
      challengeDigest: Digest,
      externalAccountId: DiscordSnowflakeSchema,
    }),
  }),
  z.strictObject({
    stage: z.literal('unbind'),
    authority: Authority,
    input: z.strictObject({ userId: UserIdSchema, bindingRevision: RequestIdSchema }),
  }),
  z.strictObject({
    stage: z.literal('write-disclosure'),
    authority: Authority,
    input: CommunicationDisclosureWriteSchema,
  }),
  z.strictObject({
    stage: z.literal('claim-origin'),
    input: z.strictObject({ origin: Origin, inputHash: ChannelNativeInputHashSchema }),
  }),
  z.strictObject({
    stage: z.literal('settle-origin'),
    input: z.strictObject({
      origin: Origin,
      inputHash: ChannelNativeInputHashSchema,
      receipt: InboundReceipt,
    }),
  }),
  z.strictObject({
    stage: z.literal('settle-refusal'),
    input: z.strictObject({
      envelope: Envelope,
      origin: Origin.nullable(),
      code: ChannelRefusalCodeSchema,
    }),
  }),
  z.strictObject({ stage: z.literal('settle-handled'), input: HandledReceipt }),
  z.strictObject({
    stage: z.literal('discord-retention'),
    authority: Authority,
    input: DiscordRetentionCommandSchema,
  }),
  z.strictObject({ stage: z.literal('settle-pairing-audit'), input: PairingReceipt }),
  z.strictObject({ stage: z.literal('enqueue-attention'), input: AttentionEnqueueSchema }),
  z.strictObject({ stage: z.literal('claim-attention'), input: CommunicationAttentionClaimSchema }),
  z.strictObject({
    stage: z.literal('settle-attention'),
    input: ControlAttentionAttemptCompletionSchema,
  }),
  z.strictObject({ stage: z.literal('reconcile-attention') }),
]);

export type CommunicationWriterCommand = z.infer<typeof CommunicationWriterCommandSchema>;

export const CommunicationPairingChangeSchema = z.strictObject({
  bindingRevision: RequestIdSchema,
  audit: AuditEventSchema,
  relay: PairingAuditIntentSchema,
});

/** Durable results acknowledged after the owning worker commits. */
export const CommunicationWriterReplySchema = z.discriminatedUnion('stage', [
  z.strictObject({
    stage: z.literal('stage-envelope'),
    admission: z.enum(['staged-now', 'inspect-original', 'conflict']),
  }),
  z.strictObject({ stage: z.literal('issue-challenge') }),
  z.strictObject({ stage: z.literal('revoke-challenges') }),
  z.strictObject({
    stage: z.literal('pair'),
    change: CommunicationPairingChangeSchema,
  }),
  z.strictObject({
    stage: z.literal('unbind'),
    change: CommunicationPairingChangeSchema,
  }),
  z.strictObject({ stage: z.literal('write-disclosure') }),
  z.strictObject({ stage: z.literal('claim-origin'), claimed: z.boolean() }),
  z.strictObject({ stage: z.literal('settle-origin') }),
  z.strictObject({ stage: z.literal('settle-refusal') }),
  z.strictObject({ stage: z.literal('settle-handled') }),
  z.strictObject({
    stage: z.literal('discord-retention'),
    acknowledgement: DiscordRetentionAckSchema.nullable(),
  }),
  z.strictObject({ stage: z.literal('settle-pairing-audit') }),
  z.strictObject({ stage: z.literal('enqueue-attention'), delivery: AttentionDeliverySchema }),
  z.strictObject({ stage: z.literal('claim-attention'), delivery: AttentionClaimedDeliverySchema }),
  z.strictObject({ stage: z.literal('settle-attention') }),
  z.strictObject({
    stage: z.literal('reconcile-attention'),
    changes: z.number().int().nonnegative(),
  }),
]);

export type CommunicationWriterReply = z.infer<typeof CommunicationWriterReplySchema>;
