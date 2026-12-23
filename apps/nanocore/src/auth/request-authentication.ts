import type { CoreMode } from '../config/mode.js';
import { verifyOpenKitAccessTokenRecord } from './access-token-verification.js';
import type { Actor } from './identity.js';
import {
  isCanonicalUserActiveOffMain,
  resolveSessionDeploymentAdminTokenIdOffMain,
} from './identity-storage.js';
import { type BetterAuthServer, createAuthMiddleware } from './middleware.js';

/**
 * Authenticates every request of the App listener.
 *
 * Each check reads the current Core records off the main thread, so a revoked credential or a
 * disabled person is refused from the next request on.
 */
export function createRequestAuthentication(input: {
  readonly dataRoot: string;
  readonly mode: CoreMode;
  /** The one person of a local deployment. */
  readonly localUserId?: string | undefined;
  readonly betterAuth?: BetterAuthServer | undefined;
  /** Records that `/mcp` refused a valid Token because of its kind. */
  readonly deniedMcp?: ((actor: Actor) => Promise<void>) | undefined;
}): ReturnType<typeof createAuthMiddleware> {
  const { dataRoot, mode, localUserId, betterAuth, deniedMcp } = input;
  return createAuthMiddleware(mode, betterAuth, {
    dataRoot,
    ...(localUserId === undefined ? {} : { localUserId }),
    ...(deniedMcp ? { deniedMcp } : {}),
    canonicalUserActive: (userId) => isCanonicalUserActiveOffMain(dataRoot, userId),
    sessionDeploymentAdmin: (userId) =>
      resolveSessionDeploymentAdminTokenIdOffMain(dataRoot, userId),
    accessTokenVerifier: async (secret, request) => {
      const token = await verifyOpenKitAccessTokenRecord(
        { dataRoot },
        secret,
        describeClient(request)
      );
      if (!token) return null;
      return {
        tokenId: token.tokenId,
        actor: {
          userId: token.ownerUserId,
          kind: 'token',
          tokenId: token.tokenId,
          tokenScope: token.scope,
          tokenWorkspaceIds: token.workspaceIds,
        },
      };
    },
  });
}

/** Names the client in a token's last-use summary. */
function describeClient(request: Request): { readonly channel: string; readonly source: string } {
  const { pathname } = new URL(request.url);
  if (pathname === '/mcp') return { channel: 'remote-mcp', source: 'remote-mcp' };
  return {
    channel:
      safeLabel(request.headers.get('x-openkit-client-channel')) ??
      (pathname.startsWith('/api/app/') ? 'app-api' : 'core-api'),
    source: safeLabel(request.headers.get('x-openkit-client-source')) ?? pathname,
  };
}

/** Accepts a label that the caller supplied unless it can hold a credential. */
function safeLabel(value: string | null): string | null {
  const label = value?.trim();
  return !label || label.includes('okt_') ? null : label.slice(0, 80);
}
