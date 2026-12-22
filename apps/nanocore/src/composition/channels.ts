import { createDiscordOwner } from '../channels/discord-owner.js';
import { createDiscordRestTransport } from '../channels/discord-rest.js';
import { discordStorage } from '../channels/discord-storage.js';
import { registerDiscordInteractionRoutes } from '../discord-interaction-routes.js';
import { createDelivery } from '../notifications/delivery.js';
import { OperationError } from '../operation-error.js';
import { resolveEnvSecretRef } from '../providers/registry.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { coreTarget } from '../storage/workspace-target.js';
import type { CoreModule, CoreServices } from './core-module.js';

export function createChannelsModule(services: CoreServices): CoreModule {
  const { dataRoot, runtimeConfig } = services;
  const { channels, server } = runtimeConfig.current().openKitConfig;
  const config = channels?.discord;
  const discord =
    config && server?.publicBaseUrl
      ? createDiscordOwner(services, config, server.publicBaseUrl)
      : null;
  const ref = config?.botTokenRef;
  const transport =
    ref && server?.publicBaseUrl
      ? createDiscordRestTransport({
          publicBaseUrl: server.publicBaseUrl,
          resolveBotToken: async () => resolveEnvSecretRef(ref),
        })
      : null;
  const delivery = createDelivery(services, transport);
  return {
    owner: 'Channels',
    start: delivery.start,
    selfAuthenticatedRoutes: (app) =>
      registerDiscordInteractionRoutes({ app, config, services: () => ({ discord }) }),
    operations: {
      'notification.list': (input, { caller }) => delivery.list(input, caller),
      'notification.send': (input, { caller }) => delivery.send(input, caller),
      'channel.discord.status': async (_, { caller }) => {
        const row = await getCoreStorageClient(dataRoot).read(
          coreTarget(dataRoot),
          discordStorage.ops.mine,
          { caller }
        );
        return {
          configured: !!discord,
          sendingAvailable: !!ref && !!resolveEnvSecretRef(ref),
          binding: row ? { discordUserId: row.externalAccountId, pairedAt: row.pairedAt } : null,
        };
      },
      'channel.discord.pair': async (_, { caller }) => {
        if (!discord)
          throw new OperationError('channel_unavailable', 'Discord is unavailable.', 503);
        return discord.beginPairing(caller);
      },
    },
  };
}
