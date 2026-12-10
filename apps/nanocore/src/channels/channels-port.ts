import type { PortOutcome, PortReadBackKey, PortRefusal, PortResult } from '@openkit/protocol';
import type { z } from 'zod';
import type { Actor } from '../auth/identity.js';
import type { AttentionAttemptCompletion } from '../notifications/attention.js';
import type {
  AttentionAttemptClaimSchema,
  AttentionClaimedDeliverySchema,
} from '../notifications/attention-codecs.js';
import type {
  ChannelInboundEffect,
  ChannelInboundOrigin,
  ChannelInboundReceipt,
  CommunicationStore,
  PairingChange,
} from '../storage/communication-port.js';
import type { StorageDecision, StorageResult, StorageStatus } from '../storage/storage-owner.js';
import type { DiscordReply } from './discord-interaction.js';

/** Closed refusal codes returned by P12 `ChannelsPort`. */
export type ChannelsRefusalCode =
  | 'channel_unavailable'
  | 'unbound_account_event'
  | 'challenge_unavailable'
  | 'binding_conflict'
  | 'duplicate_send_claim'
  | 'invalid_signature_or_freshness'
  | 'authority_unavailable'
  | 'second_thread_history_forbidden'
  | 'configuration_invalid';

/** Claimed outbound attention delivery row returned by `CommunicationStore.claimAttentionSend`. */
export type ChannelClaimedOutboundDelivery = z.infer<typeof AttentionClaimedDeliverySchema>;

/** Outbound attention send claim request shape. */
export type ChannelOutboundClaimInput = z.infer<typeof AttentionAttemptClaimSchema>;

/**
 * P12 Channels public port (`apps/nanocore/src/channels/index.ts`).
 * Owns external channel account pairing/revocation, signed inbound event intake and deduplication,
 * and single-claim outbound delivery accounting without creating a second Thread history.
 */
export interface ChannelsPort {
  observeChannelStatus(): PortResult<StorageStatus<'communication'>, ChannelsRefusalCode>;

  beginAccountPairing(input: {
    readonly actor: Actor;
    readonly requestId: string;
  }): Promise<
    PortOutcome<{ readonly challenge: string; readonly expiresAt: number }, ChannelsRefusalCode>
  >;

  unbindAccount(input: {
    readonly actor: Actor;
    readonly userId: string;
    readonly bindingRevision?: string;
    readonly requestId: string;
  }): Promise<
    PortOutcome<PairingChange | { readonly revokedChallenges: true }, ChannelsRefusalCode>
  >;

  handleSignedInbound(input: {
    readonly body: Uint8Array;
    readonly signature: string;
    readonly timestamp: string;
    readonly requestId: string;
    readonly createSeparateChannelHistory?: boolean;
  }): Promise<PortOutcome<DiscordReply, ChannelsRefusalCode>>;

  decideInboundOccurrence(input: {
    readonly origin: ChannelInboundOrigin;
    readonly effect: ChannelInboundEffect;
    readonly requestId: string;
    readonly decide: (
      origin: ChannelInboundOrigin,
      effect: ChannelInboundEffect
    ) => Promise<StorageResult<'control-kernel', StorageDecision<ChannelInboundReceipt>>>;
  }): Promise<
    PortOutcome<
      StorageDecision<ChannelInboundReceipt> | { readonly state: 'refused' | 'inspect-original' },
      ChannelsRefusalCode
    >
  >;

  claimOutboundDelivery(
    input: ChannelOutboundClaimInput & { readonly requestId: string }
  ): Promise<PortOutcome<ChannelClaimedOutboundDelivery, ChannelsRefusalCode>>;

  settleOutboundDelivery(
    input: AttentionAttemptCompletion & { readonly requestId: string }
  ): Promise<PortOutcome<{ readonly settled: true }, ChannelsRefusalCode>>;
}

/** Handle-free narrow dependencies used to bind P12 `ChannelsPort`. */
export interface ChannelsPortDependencies {
  status(): StorageStatus<'communication'>;
  beginPairing(actor: Actor): Promise<{ readonly challenge: string; readonly expiresAt: number }>;
  revokeAccount(actor: Actor): Promise<void>;
  unbindByRevision: CommunicationStore['unbind'];
  handleSignedInteraction(input: {
    readonly body: Uint8Array;
    readonly signature: string;
    readonly timestamp: string;
  }): Promise<DiscordReply>;
  decideInbound: CommunicationStore['decideInbound'];
  claimOutbound: CommunicationStore['claimAttentionSend'];
  settleOutbound: CommunicationStore['settleAttentionSend'];
  classifyFailure(error: unknown): {
    readonly status: 'refused-before-post' | 'unknown-after-post';
    readonly code: ChannelsRefusalCode;
    readonly message: string;
  };
}

function makeChannelsRefusal(
  code: ChannelsRefusalCode,
  message: string,
  requestId?: string
): PortRefusal<ChannelsRefusalCode> {
  return {
    code,
    message,
    owner: 'channels',
    ...(requestId !== undefined ? { requestId } : {}),
  };
}

function makeChannelsReadBackKey(
  operation: string,
  requestId: string,
  correlationId?: string
): PortReadBackKey {
  return {
    owner: 'channels',
    scope: { kind: 'server' },
    operation,
    requestId,
    ...(correlationId !== undefined ? { correlationId } : {}),
  };
}

/** Binds P12 `ChannelsPort` to `openCommunicationDiscordChannel` and `CommunicationStore`. */
export function bindChannelsPort(dependencies: ChannelsPortDependencies): ChannelsPort {
  const settle = async <T>(
    operation: string,
    requestId: string,
    run: () => Promise<T>,
    correlationId?: string
  ): Promise<PortOutcome<T, ChannelsRefusalCode>> => {
    try {
      const value = await run();
      return { status: 'committed', value };
    } catch (error) {
      const classified = dependencies.classifyFailure(error);
      if (classified.status === 'unknown-after-post') {
        return {
          status: 'unknown-after-post',
          readBackKey: makeChannelsReadBackKey(operation, requestId, correlationId),
          reason: classified.message,
        };
      }
      return {
        status: 'refused-before-post',
        refusal: makeChannelsRefusal(classified.code, classified.message, requestId),
      };
    }
  };

  return {
    observeChannelStatus() {
      return { ok: true, value: dependencies.status() };
    },

    beginAccountPairing({ actor, requestId }) {
      return settle('channels.beginAccountPairing', requestId, () =>
        dependencies.beginPairing(actor)
      );
    },

    async unbindAccount({ actor, userId, bindingRevision, requestId }) {
      if (bindingRevision !== undefined) {
        return settle('channels.unbindAccount', requestId, async () => {
          const result = await dependencies.unbindByRevision({ userId, bindingRevision });
          if (result.state !== 'ready') {
            throw new Error(`Communication storage unavailable: ${result.reason}`);
          }
          return result.value;
        });
      }
      return settle('channels.revokeAccount', requestId, async () => {
        await dependencies.revokeAccount(actor);
        return { revokedChallenges: true as const };
      });
    },

    async handleSignedInbound({
      body,
      signature,
      timestamp,
      requestId,
      createSeparateChannelHistory,
    }) {
      if (createSeparateChannelHistory === true) {
        return {
          status: 'refused-before-post',
          refusal: makeChannelsRefusal(
            'second_thread_history_forbidden',
            'Channels relay addressed inputs to Core Entry/History and never own a second Thread history.',
            requestId
          ),
        };
      }
      return settle('channels.handleSignedInbound', requestId, () =>
        dependencies.handleSignedInteraction({ body, signature, timestamp })
      );
    },

    decideInboundOccurrence({ origin, effect, requestId, decide }) {
      return settle('channels.decideInboundOccurrence', requestId, async () => {
        const result = await dependencies.decideInbound(origin, effect, decide);
        if (result.state !== 'ready') {
          throw new Error(`Channel inbound storage unavailable: ${result.reason}`);
        }
        return result.value;
      });
    },

    claimOutboundDelivery({ requestId, ...claimInput }) {
      return settle('channels.claimOutboundDelivery', requestId, async () => {
        const result = await dependencies.claimOutbound(claimInput);
        if (result.state !== 'ready') {
          throw new Error(`Channel outbound claim unavailable: ${result.reason}`);
        }
        return result.value;
      });
    },

    settleOutboundDelivery({ requestId, ...completionInput }) {
      return settle('channels.settleOutboundDelivery', requestId, async () => {
        const result = await dependencies.settleOutbound(completionInput);
        if (result.state !== 'ready') {
          throw new Error(`Channel outbound settlement unavailable: ${result.reason}`);
        }
        return { settled: true as const };
      });
    },
  };
}
