import type Database from 'better-sqlite3';
import {
  enqueueAttentionInDb,
  reconcileIncompleteAttentionAttemptsInDb,
} from '../notifications/attention.js';
import { AttentionDeliverySchema } from '../notifications/attention-codecs.js';
import { OperationError } from '../operation-error-core.js';
import {
  claimCommunicationAttentionInDb,
  settleCommunicationAttentionInDb,
} from './communication-attention-native.js';
import { writeCommunicationDisclosureInDb } from './communication-disclosure-native.js';
import {
  claimChannelOriginInDb,
  settleChannelHandledInDb,
  settleChannelOriginInDb,
  settleChannelRefusalInDb,
  stageChannelEnvelopeInDb,
} from './communication-inbound-native.js';
import {
  issuePairingChallengeInDb,
  pairCommunicationInDb,
  revokePairingChallengesInDb,
  settlePairingAuditInDb,
  unbindCommunicationInDb,
} from './communication-pairing-native.js';
import { applyDiscordRetentionInDb } from './communication-retention-native.js';
import {
  type CommunicationWriterCommand,
  CommunicationWriterCommandSchema,
  type CommunicationWriterReply,
  CommunicationWriterReplySchema,
  CommunicationPairingChangeSchema as PairingChange,
} from './communication-writer-codecs.js';

export {
  type CommunicationWriterCommand,
  CommunicationWriterCommandSchema,
  type CommunicationWriterReply,
  CommunicationWriterReplySchema,
};

/** Runs one closed mutation over the writer admitted to that communication file. */
export function applyCommunicationWriterCommand(
  sqlite: Database.Database,
  deploymentId: string,
  value: CommunicationWriterCommand,
  now: () => number = Date.now,
  readExpiryAgeMs?: () => number | undefined
): CommunicationWriterReply {
  const command = CommunicationWriterCommandSchema.parse(value);
  const stage = command.stage;
  if (
    'authority' in command &&
    'userId' in command.input &&
    command.input.userId !== command.authority.userId
  ) {
    throw new OperationError(
      'channel_authority_unavailable',
      'Current authority unavailable.',
      403
    );
  }
  const currentAuthority = (userId: string) =>
    'authority' in command && command.authority.userId === userId ? command.authority : null;
  const context = { deploymentId, now, currentAuthority };
  switch (stage) {
    case 'stage-envelope':
      if (command.envelope.deploymentId !== deploymentId) {
        throw new OperationError(
          'channel_authority_unavailable',
          'Current authority unavailable.',
          403
        );
      }
      return {
        stage,
        admission: stageChannelEnvelopeInDb(
          sqlite,
          command.envelope,
          command.externalAccountId,
          now()
        ),
      };
    case 'issue-challenge':
      issuePairingChallengeInDb(sqlite, command.input, context);
      return { stage };
    case 'revoke-challenges':
      revokePairingChallengesInDb(sqlite, command.input.userId, context);
      return { stage };
    case 'pair':
      return {
        stage,
        change: PairingChange.parse(pairCommunicationInDb(sqlite, command.input, context)),
      };
    case 'unbind':
      return {
        stage,
        change: PairingChange.parse(unbindCommunicationInDb(sqlite, command.input, context)),
      };
    case 'write-disclosure':
      writeCommunicationDisclosureInDb(sqlite, command.input, now());
      return { stage };
    case 'claim-origin':
      if (command.input.origin.envelope.deploymentId !== deploymentId) {
        throw new OperationError(
          'channel_authority_unavailable',
          'Current authority unavailable.',
          403
        );
      }
      return { stage, claimed: claimChannelOriginInDb(sqlite, command.input) };
    case 'settle-origin':
      settleChannelOriginInDb(sqlite, command.input);
      return { stage };
    case 'settle-refusal':
      if (command.input.envelope.deploymentId !== deploymentId) {
        throw new OperationError(
          'channel_authority_unavailable',
          'Current authority unavailable.',
          403
        );
      }
      settleChannelRefusalInDb(sqlite, command.input);
      return { stage };
    case 'settle-handled':
      settleChannelHandledInDb(sqlite, command.input);
      return { stage };
    case 'discord-retention':
      return {
        stage,
        acknowledgement: applyDiscordRetentionInDb(sqlite, command.input, {
          ...context,
          readExpiryAgeMs,
        }),
      };
    case 'settle-pairing-audit':
      settlePairingAuditInDb(sqlite, command.input);
      return { stage };
    case 'enqueue-attention':
      return {
        stage,
        delivery: AttentionDeliverySchema.parse(
          enqueueAttentionInDb(sqlite, command.input, () => new Date(now()).toISOString())
        ),
      };
    case 'claim-attention':
      return {
        stage,
        delivery: claimCommunicationAttentionInDb(sqlite, command.input, () =>
          new Date(now()).toISOString()
        ),
      };
    case 'settle-attention':
      settleCommunicationAttentionInDb(sqlite, command.input);
      return { stage };
    case 'reconcile-attention':
      return {
        stage,
        changes: reconcileIncompleteAttentionAttemptsInDb(sqlite, () =>
          new Date(now()).toISOString()
        ),
      };
  }
}
