import type { HttpBindings } from '@hono/node-server';
import { RESPONSE_ALREADY_SENT } from '@hono/node-server/utils/response';
import { OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { asApiError, asOperationError } from './api-errors.js';
import { browserSignIn } from './auth/mcp-oauth.js';
import type { AuthVariables } from './auth/middleware.js';
import { createRequestAuthentication } from './auth/request-authentication.js';
import { createBrowserOriginCheck } from './browser-origin.js';
import type { CoreComposition } from './composition/compose.js';
import type { BrowserAuth, CoreApp } from './composition/core-module.js';
import { recordRemoteMcpRequest } from './entry/remote-mcp-audit.js';
import { createAppOpenApiDocument } from './openapi.js';
import { projectOperationError } from './operation-error.js';
import { registerOperationJsonRoutes } from './operation-json-routes.js';
import { isRouteOn, requireServedRoutes } from './route-exposure.js';
import { createHttpTelemetryMiddleware } from './telemetry.js';

const CONTENT_SECURITY_POLICY = "script-src 'self'; object-src 'none'; base-uri 'self'";

/** The physical connection, as the Node adapter hands it to a request. */
type NodeConnection = {
  readonly incoming?: { readonly socket?: { readonly remoteAddress?: string } };
};

/**
 * Builds the HTTP application over the composed modules.
 *
 * A request passes the browser-origin check and authentication before it reaches a route. The only
 * exceptions are the routes that a module declares as self-authenticated, such as those of a Worker
 * that presents its own launch credential.
 */
export function createApp(
  input: {
    readonly composition: CoreComposition;
  } & BrowserAuth
): CoreApp {
  const { composition, localUserId, betterAuth } = input;
  const { services, modules } = composition;
  const { dataRoot, mode, runtimeConfig } = services;
  const app: CoreApp = new Hono<{ Variables: AuthVariables }>();

  // The storage can fail before any route, when Core reads who is asking. The library for sessions puts
  // its own error around that failure.
  app.onError((error, c) => {
    const known = projectOperationError(error) ?? projectOperationError(error.cause);
    if (known) return asOperationError(error, known);
    if (error instanceof HTTPException) return error.getResponse();
    // The client closed the connection, and the work for it stopped. That is no fault of Core, and nobody
    // reads the answer. The request log keeps the status that proxies use for it. The HTTP server can give
    // plain text as the reason of the abort, and then the error here only has that text as its cause.
    const { aborted, reason } = c.req.raw.signal;
    if (aborted && (error.name === 'AbortError' || error === reason || error.cause === reason))
      return new Response(null, { status: 499 });
    console.error(error);
    return c.text('Internal Server Error', 500);
  });
  app.use(async (c, next) => {
    // A native transport response is sent directly and never returns through this handler.
    const { outgoing } = (c.env ?? {}) as Partial<HttpBindings>;
    outgoing?.setHeader?.('Content-Security-Policy', CONTENT_SECURITY_POLICY);
    await next();
    if (c.res === RESPONSE_ALREADY_SENT) return;
    if (c.req.path === '/oauth/authorize') {
      c.header('Content-Security-Policy', `${CONTENT_SECURITY_POLICY}; frame-ancestors 'none'`);
      c.header('X-Frame-Options', 'DENY');
    } else c.header('Content-Security-Policy', CONTENT_SECURITY_POLICY);
  });
  app.use(createHttpTelemetryMiddleware());
  app.use(async (c, next) => {
    if (startsProductWork(c.req.method, c.req.path) && !services.readiness().acceptingProductWork)
      return asApiError(
        'NanoCore is not accepting product work during the current boot readiness state.',
        'product_work_unavailable',
        503
      );
    return next();
  });

  const browserOrigin = createBrowserOriginCheck({
    mode,
    config: () => runtimeConfig.current().openKitConfig,
    betterAuth,
  });
  for (const module of modules) module.selfAuthenticatedRoutes?.(app, browserOrigin);

  const authenticate = createRequestAuthentication({
    dataRoot,
    mode,
    localUserId,
    betterAuth,
    deniedMcp: (actor) => recordRemoteMcpRequest(services.admission, actor, { outcome: 'denied' }),
  });
  app.use('/mcp', async (c, next) => {
    await next();
    c.res.headers.set('Cache-Control', 'no-store');
    if (c.res.status === 401) {
      const { issuer } = await browserSignIn(services, input);
      if (issuer && (await isRouteOn(services, 'POST /mcp')))
        c.header(
          'WWW-Authenticate',
          `Bearer resource_metadata="${issuer}/.well-known/oauth-protected-resource/mcp"`
        );
    }
  });
  for (const path of ['/api/*', '/v1/*', '/mcp']) app.use(path, browserOrigin, authenticate);

  if (betterAuth)
    app.all('/api/auth/*', (c) => {
      const env = (c.env ?? {}) as NodeConnection & { readonly server?: NodeConnection };
      const peer = (env.incoming ?? env.server?.incoming)?.socket?.remoteAddress;
      return betterAuth.handler(c.req.raw, peer);
    });
  const openApiJson = JSON.stringify(createAppOpenApiDocument());
  app.get('/api/openapi.json', (c) =>
    c.body(openApiJson, 200, { 'content-type': 'application/json' })
  );
  for (const module of modules) module.routes?.(app, { localUserId, betterAuth });
  registerOperationJsonRoutes({
    app,
    invoke: services.invoke,
    fileBodies: composition.fileBodies,
    trackMutating: composition.trackMutating,
  });
  requireServedRoutes(app.routes, betterAuth ? [] : ['ALL /api/auth/*']);
  return app;
}

/** Tells whether a request can start or change product work. */
function startsProductWork(method: string, path: string): boolean {
  if (method === 'POST' && (path === '/api/oauth/token' || path === '/api/channels/program'))
    return true;
  if (method === 'POST' && path.startsWith('/api/app/operations/')) {
    const id = path.slice('/api/app/operations/'.length);
    return (
      Object.hasOwn(OPERATION_DEFINITIONS, id) &&
      OPERATION_DEFINITIONS[id as keyof typeof OPERATION_DEFINITIONS].mutating
    );
  }
  if (method === 'POST' && (path === '/v1/chat/completions' || path === '/v1/responses'))
    return true;
  return (
    ['DELETE', 'PATCH', 'POST', 'PUT'].includes(method) &&
    (path.startsWith('/api/workspaces/') || path.startsWith('/api/app/workspaces/'))
  );
}
