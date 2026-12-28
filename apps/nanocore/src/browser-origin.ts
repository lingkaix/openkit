import type { MiddlewareHandler } from 'hono';
import { cors } from 'hono/cors';
import { asApiError } from './api-errors.js';
import { isLoopbackHost } from './auth/loopback-host.js';
import type { BetterAuthServer } from './auth/middleware.js';
import type { CoreMode } from './config/mode.js';
import type { OpenKitConfig } from './config/openkit-config.js';

/**
 * Admits credentialed browser requests only from the configured origins.
 *
 * A local deployment also accepts pages that the same machine serves. The configuration is read once
 * for each request, and the authentication routes of that request use the same reading.
 */
export function createBrowserOriginCheck(input: {
  readonly mode: CoreMode;
  readonly config: () => OpenKitConfig;
  readonly betterAuth?: BetterAuthServer | undefined;
}): MiddlewareHandler {
  const { mode, betterAuth } = input;
  const allow = cors({
    credentials: true,
    exposeHeaders: [
      'X-OpenKit-Content-Digest',
      'X-OpenKit-Byte-Length',
      'Retry-After',
      'X-OpenKit-Retry-Context',
    ],
    origin: (origin) => origin,
  });
  return async (context, next) => {
    const config = input.config();
    const proceed = betterAuth?.withAdmission
      ? () => betterAuth.withAdmission!(config, next)
      : next;
    const origin = context.req.header('origin') ?? '';
    if (!origin) return proceed();
    const allowed =
      config.server?.cors?.origins?.includes(origin) ||
      config.server?.publicBaseUrl === origin ||
      (mode === 'local' && isLoopbackOrigin(origin));
    if (!allowed) {
      const noConfiguredServerOrigin =
        mode === 'server' && !config.server?.publicBaseUrl && !config.server?.cors?.origins?.length;
      return asApiError(
        noConfiguredServerOrigin
          ? 'Browser origin is not allowed because no browser origin is configured on this server. Set server.publicBaseUrl: before first administrator setup, stop NanoCore and run "openkit-operator bootstrap set-browser-origin --data-root <DATA_ROOT> --origin <exact-origin>"; after setup, update server.runtime/default as an administrator.'
          : 'Browser origin is not allowed.',
        'cors_origin_forbidden',
        403
      );
    }
    return allow(context, proceed);
  };
}

function isLoopbackOrigin(origin: string): boolean {
  if (!URL.canParse(origin)) return false;
  const url = new URL(origin);
  return (
    url.origin === origin &&
    (url.protocol === 'http:' || url.protocol === 'https:') &&
    isLoopbackHost(url.hostname)
  );
}
