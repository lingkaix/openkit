import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import type { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { apiErrorPayload } from './api-errors.js';
import type { AuthVariables } from './auth/middleware.js';
import type { ChannelServices } from './channel-services.js';
import { discordPrivateReply, verifyDiscordInteraction } from './channels/discord-interaction.js';
import type { OpenKitConfig } from './config/openkit-config.js';
import { OperationError } from './operation-error.js';

/** Registers Discord's separately signed entry before ordinary App authentication middleware. */
export function registerDiscordInteractionRoutes(input: {
  readonly app: Hono<{ Variables: AuthVariables }>;
  readonly config: NonNullable<OpenKitConfig['channels']>['discord'];
  readonly services: () => ChannelServices | undefined;
  readonly exposureAvailable?: () => boolean;
}): void {
  input.app.post(
    '/api/channels/discord/interactions',
    bodyLimit({
      maxSize: 65_536,
      onError: (c) => {
        c.header('Cache-Control', 'no-store');
        return c.json(
          apiErrorPayload({
            code: 'payload_too_large',
            message: 'Discord input exceeds the size limit.',
          }),
          413
        );
      },
    }),
    async (c) => {
      c.header('Cache-Control', 'no-store');
      const config = input.config;
      const services = input.services();
      const discord = services?.discord;
      const recoverAttention = services?.recoverAttention;
      if (!config || !discord)
        return c.json(
          apiErrorPayload({
            code: 'channel_unavailable',
            message: 'Discord is unavailable.',
          }),
          503
        );
      // Let the body-limit owner handle streamed overflow before domain-error translation.
      const body = new Uint8Array(await c.req.arrayBuffer());
      try {
        const verified = verifyDiscordInteraction({
          body,
          signature: c.req.header('x-signature-ed25519') ?? '',
          timestamp: c.req.header('x-signature-timestamp') ?? '',
          applicationId: config.applicationId,
          publicKey: config.publicKey,
        });
        if (input.exposureAvailable && !input.exposureAvailable())
          throw new OperationError('route_group_unavailable', 'Resource is unavailable.', 403);
        const work = discord.handleVerified(verified).then((reply) => {
          queueMicrotask(async () => {
            try {
              await recoverAttention?.();
            } catch {
              /* A transport binding never decides a Core request. */
            }
          });
          return reply;
        });
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          // Discord's inline acknowledgement deadline is three seconds. An unfinished owner keeps its durable receipt.
          const deadline = new Promise<ReturnType<typeof discordPrivateReply>>((resolve) => {
            timer = setTimeout(
              () =>
                resolve(
                  discordPrivateReply(
                    'The response is still being checked. Inspect the request in OpenKit before retrying.'
                  )
                ),
              2_000
            );
          });
          return c.json(await Promise.race([work, deadline]));
        } finally {
          if (timer) clearTimeout(timer);
        }
      } catch (error) {
        try {
          logRedactedErrorCause('replaced_error', error);
        } catch {
          // A cause log cannot replace the fixed result.
        }
        if (error instanceof OperationError)
          return c.json(
            apiErrorPayload({ code: error.code, message: 'Discord input was refused.' }),
            error.status as 400 | 401 | 403 | 409 | 503
          );
        return c.json(
          apiErrorPayload({
            code: 'discord_input_failed',
            message: 'Discord input could not be processed.',
          }),
          503
        );
      }
    }
  );
}
