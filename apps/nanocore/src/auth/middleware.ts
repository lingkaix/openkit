import {
  OPERATION_DEFINITIONS,
  operationHttpPath,
  operationUsesBootstrapSecret,
} from '@openkit/app-api-schemas';
import type { OpenKitConfig } from '@openkit/config-schema';
import { ApiErrorSchema, PROTOCOL_VERSION } from '@openkit/protocol';
import type { MiddlewareHandler } from 'hono';
import { prepareServerAuditEvent } from '../audit-events.js';
import type { CoreMode } from '../config/mode.js';
import { getControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import type { CoreDb } from '../storage/db.js';
import {
  type Actor,
  type AuthSessionIdentity,
  actorFromRequest,
  actorFromSession,
} from './identity.js';
import { isLoopbackHost } from './loopback-host.js';
import { isNanoHostTransportAdmissionPath } from './nanohost-transport-admission.js';
import { NANOHOST_TRANSPORT_TOKEN_SCOPE } from './nanohost-transport-token.js';
import type { WorkspaceAccess } from './operation-authorizer.js';
import { permitsRemoteMcp } from './operation-authorizer.js';

/**
 * Minimal Better Auth server surface used by NanoCore middleware.
 */
export interface BetterAuthServer {
  /** Bind App CORS and SDK checks to one request before either reads a body. */
  withAdmission?<T>(config: Pick<OpenKitConfig, 'auth' | 'server'>, proceed: () => T): T;
  /** Better Auth API helpers. */
  api: {
    /** Validates request headers and returns the active session if present. */
    getSession: (context: { headers: Headers }) => Promise<AuthSessionIdentity | null>;
  };
  /** Better Auth route handler for /api/auth/*. */
  handler: (request: Request, peerAddress?: string) => Promise<Response>;
}

/**
 * Hono variable shape installed by the auth middleware.
 */
export interface AuthVariables {
  /** Authenticated or implicit request actor. */
  actor: Actor;
  /** Trusted actorless bootstrap admission after secure transport and ordinary credential refusal. */
  bootstrapSecretAdmission?: true;
  /** Optional centralized Workspace authorization result for the current operation. */
  workspaceAccess?: WorkspaceAccess;
}

/**
 * Verified bearer access token result.
 */
interface AccessTokenVerification {
  /** Durable token id. */
  tokenId: string;
  /** Request actor resolved from the token owner. */
  actor: Actor;
}

/**
 * Verifies a presented bearer token secret.
 */
type AccessTokenVerifier = (
  secret: string,
  request: Request
) => AccessTokenVerification | null | Promise<AccessTokenVerification | null>;

/** Checks whether one canonical user may authenticate. */
type CanonicalUserActiveVerifier = (userId: string) => boolean | Promise<boolean>;

/** Resolves the non-secret server-admin token id that currently grants a session derived deployment-admin authority. */
type SessionDeploymentAdminResolver = (userId: string) => string | null | Promise<string | null>;

/**
 * Optional auth middleware dependencies.
 */
interface AuthMiddlewareOptions {
  deniedMcp?: (actor: Actor) => Promise<void>;
  /** Original native Server Audit owner; never supplied by a request. */
  coreDb?: CoreDb;
  /** Unique recorded local User selected at trusted app construction; never a caller input. */
  localUserId?: string;
  /** Verifier for OpenKit `okt_` bearer tokens. */
  accessTokenVerifier?: AccessTokenVerifier;
  /** Verifier for the canonical lifecycle status of local and session users. */
  canonicalUserActive?: CanonicalUserActiveVerifier;
  /** Optional resolver for derived session deployment-admin authority. Missing fails closed. */
  sessionDeploymentAdmin?: SessionDeploymentAdminResolver;
}

/**
 * Creates the NanoCore auth facade middleware.
 *
 * @param mode Resolved NanoCore runtime mode.
 * @param auth Optional Better Auth server.
 * @param options Optional authentication middleware dependencies.
 * @returns Hono middleware that records an actor and continues the request.
 */
export function createAuthMiddleware(
  mode: CoreMode,
  auth?: BetterAuthServer,
  options: AuthMiddlewareOptions = {}
): MiddlewareHandler<{ Variables: AuthVariables }> {
  // Process-local, bounded source history; no admission, throttling or retained counter state.
  const failedSources = new Map<
    string,
    { startedAt: number; count: number; publication?: Promise<void> }
  >();
  async function recordBearerFailure(context: Parameters<MiddlewareHandler>[0]): Promise<void> {
    const coreDb = options.coreDb;
    if (!coreDb) return;
    const env = context.env as { incoming?: unknown; server?: { incoming?: unknown } } | undefined;
    const incoming = env?.incoming ?? env?.server?.incoming;
    const source = (incoming as { socket?: { remoteAddress?: unknown } } | null)?.socket
      ?.remoteAddress;
    // Host, URL and forwarding text cannot manufacture the physical peer identity.
    if (typeof source !== 'string' || source.length === 0) return;
    const now = Date.now();
    let entry = failedSources.get(source);
    if (!entry || now < entry.startedAt || now - entry.startedAt >= 900_000) {
      entry = { startedAt: now, count: 0 };
    }
    failedSources.delete(source);
    failedSources.set(source, entry);
    if (failedSources.size > 1024) {
      const oldest = failedSources.keys().next().value;
      if (oldest !== undefined) failedSources.delete(oldest);
    }
    entry.count = Math.min(100, entry.count + 1);
    if (entry.count === 100 && !entry.publication) {
      // One in-flight publication per crossing, also for concurrent rejected requests.
      entry.publication = (async () => {
        await getControlStoreWorkerClient().standaloneAudit(coreDb, {
          stage: 'auth.failure-threshold',
          event: prepareServerAuditEvent({
            coreDb,
            action: 'auth.failure-threshold',
            category: 'system',
            actor: null,
            outcome: 'failed',
            resource: null,
            severity: 'warning',
            summary: '{"kind":"bearer","keyKind":"source","window":900000,"count":100}',
          }),
        });
      })().catch((error: unknown) => {
        // Publication failure never converts credential refusal into admission or throttling.
        console.error('Bearer failure threshold Audit unavailable.', error);
      });
    }
    await entry.publication;
  }
  return async (c, next) => {
    const bootstrap = isBootstrapOperationPath(c.req.method, c.req.path);
    if (bootstrap || isPublicRoute(c.req.method, c.req.path)) {
      if (
        mode === 'server' &&
        c.req.method === 'POST' &&
        (bootstrap || isNanoHostTransportAdmissionPath(c.req.path)) &&
        !acceptsSecretTransport(c)
      ) {
        return insecureTransport(c);
      }

      // Bootstrap authenticates its secret at its native owner, never through a session or bearer.
      if (
        bootstrap &&
        (c.req.header('authorization') ||
          (await auth?.api.getSession({ headers: c.req.raw.headers })))
      )
        return unauthorized(c);
      if (bootstrap) c.set('bootstrapSecretAdmission', true);
      await next();
      return;
    }

    // Remote MCP always requires a presented Token, including on a local-mode listener.
    if (mode === 'local' && c.req.path !== '/mcp') {
      const env = c.env as { incoming?: unknown; server?: { incoming?: unknown } } | undefined;
      const incoming = env?.incoming ?? env?.server?.incoming;
      const peer =
        incoming === undefined
          ? new URL(c.req.url).hostname
          : ((incoming as { socket?: { remoteAddress?: string } } | null)?.socket?.remoteAddress ??
            '');
      // Forwarding may reduce local trust, never establish it instead of the physical peer.
      if (
        !isLoopbackHost(peer) ||
        c.req
          .header('x-forwarded-for')
          ?.split(',')
          .some((address) => !isLoopbackHost(address.trim()))
      )
        return unauthorized(c);
    }

    const bearerToken = readBearerToken(c.req.raw);
    if (c.req.raw.headers.has('authorization')) {
      if (!bearerToken) return unauthorized(c);
      if (!acceptsSecretTransport(c)) {
        return insecureTransport(c);
      }

      const token = await options.accessTokenVerifier?.(bearerToken, c.req.raw);

      if (!token) {
        await recordBearerFailure(c);
        return unauthorized(c);
      }

      // NanoHost transport Tokens authenticate only the NanoCore-to-NanoHost
      // transport. Product and server-admin App API paths must reject them.
      if ((token.actor as { tokenScope?: string }).tokenScope === NANOHOST_TRANSPORT_TOKEN_SCOPE) {
        return unauthorized(c);
      }

      const actor: Actor = { ...token.actor, kind: 'token', tokenId: token.tokenId };
      if (c.req.path === '/mcp' && !permitsRemoteMcp(actor.tokenScope)) {
        await options.deniedMcp?.(actor);
        return c.json(
          {
            error: {
              code: 'core.auth.scope_forbidden',
              message: 'Credential is not eligible for MCP.',
            },
          },
          403
        );
      }
      c.set('actor', actor);
      await next();
      return;
    }

    if (c.req.path === '/mcp') return unauthorized(c);

    // Only credential-free local requests may use the implicit identity.
    if (mode === 'local') {
      if (!options.localUserId) return unauthorized(c);
      const actor = actorFromRequest(c.req.raw, mode, options.localUserId);
      if (options.canonicalUserActive && !(await options.canonicalUserActive(actor.userId))) {
        return unauthorized(c);
      }

      c.set('actor', actor);
      await next();
      return;
    }

    const session = await auth?.api.getSession({ headers: c.req.raw.headers });

    if (!session) {
      return unauthorized(c);
    }

    if (options.canonicalUserActive && !(await options.canonicalUserActive(session.user.id))) {
      return unauthorized(c);
    }

    const actor = actorFromSession(session);
    const adminTokenId = options.sessionDeploymentAdmin
      ? await options.sessionDeploymentAdmin(session.user.id)
      : null;
    c.set('actor', adminTokenId ? { ...actor, adminTokenId } : actor);
    await next();
  };
}

/**
 * Checks whether a route is public before auth enforcement.
 *
 * @param method HTTP method.
 * @param path Request path.
 * @returns True when the route is public in server mode.
 */
function isPublicRoute(method: string, path: string): boolean {
  if (path.startsWith('/api/auth/')) {
    return true;
  }

  // Native NanoHost transport paths authenticate through the bound physical
  // connection and must not enter the product / server-admin App API actor path.
  if (method === 'POST' && isNanoHostTransportAdmissionPath(path)) {
    return true;
  }
  if (
    method === 'POST' &&
    (path === '/api/nanohost/transport/objects/exchange' ||
      path.startsWith('/api/nanohost/transport/objects/bytes/'))
  ) {
    return true;
  }

  return method === 'GET' && (path === '/api/health' || path === '/api/meta');
}

/**
 * Reads the bearer token from a request.
 *
 * @param request HTTP request.
 * @returns Bearer token or null.
 */
function readBearerToken(request: Request): string | null {
  const authorization = request.headers.get('authorization') ?? '';
  const match = /^Bearer\s+(.+)$/i.exec(authorization);
  return match?.[1]?.trim() || null;
}

/**
 * Checks whether one request may carry a plaintext secret credential.
 *
 * @param context Hono request context carrying Node connection bindings in production.
 * @returns True when HTTPS is used or plaintext is loopback-only.
 */
function acceptsSecretTransport(context: Parameters<MiddlewareHandler>[0]): boolean {
  const env = context.env as
    | {
        incoming?: unknown;
        server?: { incoming?: unknown };
      }
    | undefined;
  const incoming = env?.incoming ?? env?.server?.incoming;

  if (incoming !== undefined) {
    const socket = (
      incoming as {
        socket?: {
          encrypted?: boolean;
          remoteAddress?: string;
        };
      } | null
    )?.socket;

    if (!socket) {
      return false;
    }

    return socket.encrypted === true || isLoopbackHost(socket.remoteAddress ?? '');
  }

  const url = new URL(context.req.url);
  if (url.protocol === 'https:') {
    return true;
  }

  if (url.protocol !== 'http:') {
    return false;
  }

  return isLoopbackHost(url.hostname);
}

/**
 * Creates a uniform auth failure response without echoing credential material.
 *
 * @param c Hono context.
 * @returns JSON response.
 */
function unauthorized(c: Parameters<MiddlewareHandler>[0]) {
  if (c.req.path === '/mcp') c.header('WWW-Authenticate', 'Bearer');
  return c.json(
    ApiErrorSchema.parse({
      protocolVersion: PROTOCOL_VERSION,
      code: 'core.auth.unauthenticated',
      message: 'Authentication required.',
    }),
    401
  );
}

/**
 * Creates a transport failure response without verifying or echoing credential material.
 *
 * @param c Hono context.
 * @returns JSON response.
 */
function insecureTransport(c: Parameters<MiddlewareHandler>[0]) {
  return c.json(
    ApiErrorSchema.parse({
      protocolVersion: PROTOCOL_VERSION,
      code: 'core.auth.insecure_transport',
      message: 'Bearer token authentication requires HTTPS outside loopback.',
    }),
    400
  );
}

/** Public actorless admission is derived exclusively from the selected operation credential. */
function isBootstrapOperationPath(method: string, path: string): boolean {
  return (
    method === 'POST' &&
    Object.entries(OPERATION_DEFINITIONS).some(
      ([id, definition]) =>
        operationUsesBootstrapSecret(definition) && operationHttpPath(id) === path
    )
  );
}
