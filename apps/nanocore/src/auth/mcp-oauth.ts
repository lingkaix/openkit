import { createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { MCP_OAUTH_OPERATION_DEFINITIONS, operationHttpPath } from '@openkit/app-api-schemas';
import { allocateEntityId } from '@openkit/protocol';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import type { BrowserAuth, CoreApp, CoreServices } from '../composition/core-module.js';
import { isLoopbackHost } from '../lib/loopback-host.js';
import { type FamilyImplementations, publicOperationActor } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import {
  readAdmittedServerPolicy,
  withAdmittedPolicySnapshot,
} from '../policy/admitted-document.js';
import { requireRouteOn, requireRouteStillOn } from '../route-exposure.js';
import {
  AccessTokenClientNameSchema,
  createOpenKitAccessTokenSecret,
  hashOpenKitAccessTokenSecret,
  normalizeOpenKitAccessTokenScope,
} from './access-token.js';
import { resolveBetterAuthSecret } from './better-auth.js';
import type { Actor } from './identity.js';
import {
  applyAccessTokenLifecycleOffMain,
  isCanonicalUserActiveOffMain,
} from './identity-storage.js';
import { presentControlFacts } from './identity-tx.js';

/** Only the configured origin can name the authorization server and its protected resource. */
export async function browserSignIn(
  { runtimeConfig, mode, dataRoot }: CoreServices,
  auth: BrowserAuth
) {
  const issuer = runtimeConfig.current().openKitConfig.server?.publicBaseUrl;
  if (!issuer) return { reason: 'Set server.publicBaseUrl to use browser sign-in.' };
  const origin = new URL(issuer);
  const loopback = isLoopbackHost(origin.hostname);
  if (!loopback && origin.protocol !== 'https:')
    return { reason: 'Browser sign-in requires HTTPS outside loopback.' };
  if (mode === 'server' && !auth.betterAuth) return { reason: 'Account sign-in is unavailable.' };
  if (
    mode === 'local' &&
    (!loopback ||
      !auth.localUserId ||
      !(await isCanonicalUserActiveOffMain(dataRoot, auth.localUserId)))
  )
    return { reason: 'Local sign-in needs an active local account and a loopback address.' };
  return { issuer };
}

function validReturn(value: string) {
  if (
    value.length > 1024 ||
    !/^https?:\/\/[^/?#@]+(?:[/?]|$)/i.test(value) ||
    /[\s\\#\p{Cc}\p{Bidi_Control}]/u.test(value) ||
    !URL.canParse(value)
  )
    return false;
  const url = new URL(value);
  return (
    !['code', 'error', 'iss', 'state'].some((name) => url.searchParams.has(name)) &&
    (url.protocol === 'https:' || isLoopbackHost(url.hostname))
  );
}

// RFC 8252 §7.3 permits a new listener port. Keep every other byte, including path and query.
function registeredAddress(uri: string) {
  const url = new URL(uri);
  return url.protocol === 'http:' && isLoopbackHost(url.hostname)
    ? uri.replace(/^(http:\/\/(?:\[[^\]]+\]|[^:/?#]+)):\d+(?=[/?]|$)/i, '$1')
    : uri;
}

const UNNAMED_CLIENT_NAME = 'Unnamed client';

const registration = z.object({
  client_name: AccessTokenClientNameSchema.optional(),
  redirect_uris: z.array(z.string().refine(validReturn)).min(1).max(4),
  token_endpoint_auth_method: z.literal('none').default('none'),
  grant_types: z
    .array(z.string())
    .refine((v) => v.includes('authorization_code'))
    .optional(),
  response_types: z
    .array(z.string())
    .refine((v) => v.includes('code'))
    .optional(),
});

interface RequestDetails {
  clientId: string;
  redirectUri: string;
  resource: string;
  challenge: string;
}

interface Consent extends RequestDetails {
  clientName: string | null;
  state: string | null;
  canWrite: boolean;
  userId: string;
  until: number;
  maxExpiry: number;
}

interface Grant extends RequestDetails {
  clientName: string | null;
  actor: Actor;
  until: number;
  tokenId: string;
  expiresAt: string;
  scope: 'workspace' | 'workspace-readonly';
  workspaceIds: string[];
}

function signingKey(mode: CoreServices['mode']) {
  if (mode === 'local' && (process.env.BETTER_AUTH_SECRET?.trim().length ?? 0) < 32)
    return randomBytes(32);
  return hkdfSync(
    'sha256',
    resolveBetterAuthSecret(process.env, mode),
    'openkit-mcp-oauth-v1',
    'signing',
    32
  );
}

function parameters(text: string) {
  const fields = new URLSearchParams(text);
  return fields.size === new Set(fields.keys()).size ? fields : new URLSearchParams();
}

const invalidRequest = () =>
  new OperationError(
    'invalid_request',
    'This connection request is invalid or has expired. Start again in the client.',
    400
  );

/** One instance per Core. Only a one-minute authorization code needs a live entry. */
export function createMcpOAuth(services: CoreServices) {
  const { dataRoot, mode } = services;
  const codes = new Map<string, Grant>();
  let key: ReturnType<typeof signingKey>;
  let auth: BrowserAuth;

  async function origin() {
    const { issuer, reason } = await browserSignIn(services, auth);
    if (!issuer) throw new OperationError('mcp_sign_in_unavailable', reason!, 503);
    return issuer;
  }

  function signature(domain: string, body: string) {
    key ??= signingKey(mode);
    return createHmac('sha256', key).update(domain).update('\0').update(body).digest('base64url');
  }
  function sign(domain: string, value: object) {
    const body = Buffer.from(JSON.stringify(value)).toString('base64url');
    return `${body}.${signature(domain, body)}`;
  }
  function verify<T>(domain: string, value: string): T | undefined {
    const [body, tag, extra] = value.split('.');
    if (!body || !tag || extra !== undefined) return;
    const expected = Buffer.from(signature(domain, body));
    const supplied = Buffer.from(tag);
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return;
    return JSON.parse(Buffer.from(body, 'base64url').toString()) as T;
  }

  async function memberships(actor: Actor) {
    const { items } = await services.invoke('workspace.list', {}, { kind: 'public', actor });
    return items
      .filter((item) => item.membershipStatus === 'active')
      .map(({ workspace: { id, name } }) => ({ id, name }));
  }

  const operations: FamilyImplementations<typeof MCP_OAUTH_OPERATION_DEFINITIONS> = {
    'mcp.oauth-preview': async ({ query }, context) => {
      const issuer = await origin();
      const actor = publicOperationActor(context);
      const fields = parameters(query);
      const clientId = fields.get('client_id') ?? '';
      const client = verify<{
        readonly client_name: string | null;
        readonly redirect_uris: readonly string[];
      }>(`client:${issuer}`, clientId);
      if (!client)
        throw new OperationError('invalid_client', 'The client must register again.', 400);
      const redirectUri = fields.get('redirect_uri') ?? '';
      const challenge = fields.get('code_challenge') ?? '';
      const resource = `${issuer}/mcp`;
      const scopes = fields.get('scope')?.split(' ');
      const state = fields.get('state');
      if (
        fields.get('response_type') !== 'code' ||
        fields.get('resource') !== resource ||
        (state !== null && !/^[ -~]{1,4096}$/.test(state)) ||
        fields.get('code_challenge_method') !== 'S256' ||
        !/^[\w-]{43}$/.test(challenge) ||
        scopes?.some((scope) => scope !== 'workspace' && scope !== 'workspace-readonly') ||
        !validReturn(redirectUri) ||
        !client.redirect_uris.some(
          (uri) => registeredAddress(uri) === registeredAddress(redirectUri)
        )
      )
        throw invalidRequest();
      const workspaces = await memberships(actor);
      const maxExpiry = Date.now() + 30 * 86400000;
      const canWrite = !scopes || scopes.includes('workspace');
      const consentToken = sign(`consent:${issuer}`, {
        clientId,
        clientName: client.client_name,
        redirectUri,
        resource,
        challenge,
        state,
        canWrite,
        userId: actor.userId,
        until: Date.now() + 600000,
        maxExpiry,
      } satisfies Consent);
      return {
        userId: actor.userId,
        clientName: client.client_name ?? UNNAMED_CLIENT_NAME,
        redirectUri,
        resource,
        workspaces,
        consentToken,
        canWrite,
        expiresAt: new Date(maxExpiry).toISOString(),
      };
    },

    'mcp.oauth-approve': async ({ consentToken, resource, choice }, context) => {
      const issuer = await origin();
      const actor = publicOperationActor(context);
      const consent = verify<Consent>(`consent:${issuer}`, consentToken);
      if (
        !consent ||
        consent.userId !== actor.userId ||
        consent.until <= Date.now() ||
        resource !== `${issuer}/mcp` ||
        consent.resource !== resource
      )
        throw new OperationError(
          'connection_offer_ended',
          'This connection offer has ended or is no longer valid. Start again in the client.',
          409
        );

      const redirect = (name: 'code' | 'error', value: string) => {
        const response = new URLSearchParams({ [name]: value, iss: issuer });
        if (consent.state !== null) response.set('state', consent.state);
        // Appending preserves the client's own query exactly, including its percent encoding.
        return consent.redirectUri + (consent.redirectUri.includes('?') ? '&' : '?') + response;
      };
      if (choice.decision === 'deny') return { redirectTo: redirect('error', 'access_denied') };

      const active = new Set((await memberships(actor)).map(({ id }) => id));
      const { expiresAt, workspaceIds, access } = choice;
      await context.recheckAdmission?.();
      const now = Date.now();
      if (
        workspaceIds.some((id) => !active.has(id)) ||
        (access === 'write' && !consent.canWrite) ||
        Date.parse(expiresAt) <= now ||
        Date.parse(expiresAt) > consent.maxExpiry
      )
        throw new OperationError(
          'connection_choice_refused',
          'This connection choice is no longer allowed. Reload this page and choose again.',
          409
        );
      for (const [code, grant] of codes) if (grant.until <= now) codes.delete(code);
      if (codes.size >= 128)
        throw new OperationError(
          'temporarily_unavailable',
          'Too many pending connections. Try again in one minute.',
          429
        );
      const code = randomBytes(32).toString('base64url');
      const tokenId = allocateEntityId('tok');
      codes.set(code, {
        clientId: consent.clientId,
        clientName: consent.clientName,
        redirectUri: consent.redirectUri,
        resource,
        challenge: consent.challenge,
        actor,
        scope: access === 'write' ? 'workspace' : 'workspace-readonly',
        workspaceIds,
        expiresAt,
        tokenId,
        until: now + 60000,
      });
      return { redirectTo: redirect('code', code), tokenId, expiresAt };
    },
  };

  async function exchange(fields: URLSearchParams, issuer: string) {
    const code = fields.get('code') ?? '';
    const grant = codes.get(code);
    // Claim before any await, including the check of current authority.
    codes.delete(code);
    const verifier = fields.get('code_verifier') ?? '';
    if (
      !grant ||
      grant.until <= Date.now() ||
      grant.resource !== `${issuer}/mcp` ||
      fields.get('resource') !== grant.resource ||
      fields.get('client_id') !== grant.clientId ||
      fields.get('redirect_uri') !== grant.redirectUri ||
      !/^[\w.~-]{43,128}$/.test(verifier) ||
      createHash('sha256').update(verifier).digest('base64url') !== grant.challenge
    )
      return;
    const { actor, tokenId, scope, workspaceIds, expiresAt, clientName } = grant;
    const secret = createOpenKitAccessTokenSecret();
    const result = await withAdmittedPolicySnapshot(services, () => {
      requireRouteStillOn(services, 'POST /api/oauth/token');
      const serverPolicy = readAdmittedServerPolicy(services);
      return applyAccessTokenLifecycleOffMain(
        dataRoot,
        {
          kind: 'issue',
          actor: presentControlFacts(actor),
          ownerUserId: actor.userId,
          forMcpClient: true,
          selfMcpOAuth: true,
          clientName,
          expiresAt,
          ...normalizeOpenKitAccessTokenScope(scope, workspaceIds),
          token: { tokenId, tokenHash: hashOpenKitAccessTokenSecret(secret) },
        },
        { serverPolicy: serverPolicy ?? undefined }
      );
    });
    if (result.kind !== 'issue') return;
    return {
      access_token: secret,
      token_type: 'Bearer',
      scope,
      expires_in: Math.max(0, Math.floor((Date.parse(expiresAt) - Date.now()) / 1000)),
    };
  }

  function routes(app: CoreApp, browser: BrowserAuth) {
    auth = browser;
    for (const path of [
      '/.well-known/oauth-protected-resource',
      '/.well-known/oauth-protected-resource/mcp',
    ] as const) {
      app.get(path, async (c) => {
        await requireRouteOn(services, `GET ${path}`);
        const issuer = await origin();
        return c.json({
          resource: `${issuer}/mcp`,
          authorization_servers: [issuer],
          bearer_methods_supported: ['header'],
        });
      });
    }
    app.get('/.well-known/oauth-authorization-server', async (c) => {
      await requireRouteOn(services, 'GET /.well-known/oauth-authorization-server');
      const issuer = await origin();
      return c.json({
        issuer,
        authorization_endpoint: `${issuer}/oauth/authorize`,
        registration_endpoint: `${issuer}/api/oauth/register`,
        token_endpoint: `${issuer}/api/oauth/token`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code'],
        token_endpoint_auth_methods_supported: ['none'],
        code_challenge_methods_supported: ['S256'],
        authorization_response_iss_parameter_supported: true,
      });
    });
    // Other sites, even origins allowed for ordinary API use, cannot approve a connection.
    for (const id of Object.keys(MCP_OAUTH_OPERATION_DEFINITIONS))
      app.use(operationHttpPath(id), async (c, next) => {
        if (c.req.header('origin') !== (await origin()))
          throw new OperationError('cors_origin_forbidden', 'Use the OpenKit sign-in page.', 403);
        return next();
      });
    const limit = bodyLimit({
      maxSize: 16384,
      onError: (c) => c.json({ error: 'invalid_request' }, 413),
    });
    app.post('/api/oauth/register', limit, async (c) => {
      await requireRouteOn(services, 'POST /api/oauth/register');
      const issuer = await origin();
      const parsed = registration.safeParse(
        c.req.header('content-type')?.split(';')[0]?.trim() === 'application/json'
          ? await c.req.json().catch(() => null)
          : null
      );
      if (!parsed.success) {
        const invalidUri = parsed.error.issues.some((issue) => issue.path[0] === 'redirect_uris');
        return c.json(
          { error: invalidUri ? 'invalid_redirect_uri' : 'invalid_client_metadata' },
          400
        );
      }
      const { client_name, redirect_uris } = parsed.data;
      const client_id = sign(`client:${issuer}`, {
        client_name: client_name ?? null,
        redirect_uris,
      });
      return c.json(
        {
          client_id,
          client_name: client_name ?? UNNAMED_CLIENT_NAME,
          redirect_uris,
          token_endpoint_auth_method: 'none',
          grant_types: ['authorization_code'],
          response_types: ['code'],
        },
        201
      );
    });
    app.post('/api/oauth/token', limit, async (c) => {
      await requireRouteOn(services, 'POST /api/oauth/token');
      const issuer = await origin();
      if (
        c.req.header('content-type')?.split(';')[0]?.trim() !== 'application/x-www-form-urlencoded'
      )
        return c.json({ error: 'invalid_request' }, 400);
      const fields = parameters(await c.req.text());
      if (fields.get('grant_type') !== 'authorization_code')
        return c.json({ error: 'unsupported_grant_type' }, 400);
      const result = await exchange(fields, issuer);
      c.header('Pragma', 'no-cache');
      return result ? c.json(result) : c.json({ error: 'invalid_grant' }, 400);
    });
  }
  return { operations, routes };
}
