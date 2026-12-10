import { IdempotencyKeyConflictError, OperationError } from '../operation-error.js';
import type { CommunicationStore } from '../storage/communication-port.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-client.js';
import { bindChannelsPort, type ChannelsPort, type ChannelsRefusalCode } from './channels-port.js';
import {
  type CommunicationDiscordChannelOptions,
  openCommunicationDiscordChannel,
} from './discord-owner.js';

export * from './channels-port.js';

/** Composition wiring inputs for NanoCore's production P12 `ChannelsPort`. */
export interface ProductionChannelsPortOptions {
  readonly communicationStore: CommunicationStore;
  readonly discordOptions: CommunicationDiscordChannelOptions;
}

function classifyChannelsError(error: unknown): {
  readonly status: 'refused-before-post' | 'unknown-after-post';
  readonly code: ChannelsRefusalCode;
  readonly message: string;
} {
  if (error instanceof ControlStoreWorkerError) {
    return {
      status: error.commit === 'unknown' ? 'unknown-after-post' : 'refused-before-post',
      code: 'channel_unavailable',
      message: error.message,
    };
  }
  if (error instanceof IdempotencyKeyConflictError) {
    return {
      status: 'refused-before-post',
      code: 'duplicate_send_claim',
      message: error.message,
    };
  }
  if (error instanceof OperationError) {
    switch (error.code) {
      case 'channel_configuration_invalid':
        return {
          status: 'refused-before-post',
          code: 'configuration_invalid',
          message: error.message,
        };
      case 'channel_authority_unavailable':
        return {
          status: 'refused-before-post',
          code: 'authority_unavailable',
          message: error.message,
        };
      case 'channel_challenge_unavailable':
        return {
          status: 'refused-before-post',
          code: 'challenge_unavailable',
          message: error.message,
        };
      case 'channel_binding_conflict':
        return {
          status: 'refused-before-post',
          code: 'binding_conflict',
          message: error.message,
        };
      case 'channel_account_unbound':
        return {
          status: 'refused-before-post',
          code: 'unbound_account_event',
          message: error.message,
        };
      default:
        return {
          status: 'refused-before-post',
          code:
            error.status === 401
              ? 'invalid_signature_or_freshness'
              : error.status === 409
                ? 'duplicate_send_claim'
                : 'channel_unavailable',
          message: error.message,
        };
    }
  }
  const message = error instanceof Error ? error.message : 'Channel operation failed.';
  return {
    status: 'refused-before-post',
    code: message.toLowerCase().includes('signature')
      ? 'invalid_signature_or_freshness'
      : 'channel_unavailable',
    message,
  };
}

/** Creates the production P12 `ChannelsPort` bound to `openCommunicationDiscordChannel` and `CommunicationStore`. */
export function createProductionChannelsPort(options: ProductionChannelsPortOptions): ChannelsPort {
  const opened = openCommunicationDiscordChannel(options.discordOptions);
  const requireDiscord = () => {
    if (opened.state !== 'ready') {
      throw new OperationError(
        'channel_unavailable',
        `Discord channel owner is unavailable (${opened.reason}).`,
        503
      );
    }
    return opened.value;
  };

  return bindChannelsPort({
    status: () => options.communicationStore.status(),
    beginPairing: (actor) => requireDiscord().beginPairing(actor),
    revokeAccount: (actor) => requireDiscord().revoke(actor),
    unbindByRevision: (input) => options.communicationStore.unbind(input),
    handleSignedInteraction: (input) => requireDiscord().handleSignedInteraction(input),
    decideInbound: (origin, effect, decide) =>
      options.communicationStore.decideInbound(origin, effect, decide),
    claimOutbound: (input) => options.communicationStore.claimAttentionSend(input),
    settleOutbound: (input) => options.communicationStore.settleAttentionSend(input),
    classifyFailure: classifyChannelsError,
  });
}
