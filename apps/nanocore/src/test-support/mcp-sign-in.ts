import { createHash, randomBytes } from 'node:crypto';
import {
  applyStandingConfig,
  type Caller,
  type Core,
  ok,
  readStandingConfig,
  SERVER_RUNTIME_KEY,
  WEB_ORIGIN,
} from './core-process.js';

export const callback = 'http://127.0.0.1:49152/callback';
export const clientState = 'pending + /?&=';

/**
 * An administrator sets or clears the public address of a running Core; later requests use it.
 * In server mode the caller is an operator Token, because a Web session made before the address
 * changes no longer signs in after it; in local mode it is the local person on loopback.
 */
export async function configureSignIn(
  core: Core,
  administrator: Caller,
  publicBaseUrl?: string
): Promise<void> {
  const current = await readStandingConfig(core, administrator, SERVER_RUNTIME_KEY);
  const { publicBaseUrl: _previous, ...server } = current.document?.server ?? {};
  await applyStandingConfig(
    core,
    administrator,
    SERVER_RUNTIME_KEY,
    {
      ...current.document,
      server: publicBaseUrl === undefined ? server : { ...server, publicBaseUrl },
    },
    current,
    publicBaseUrl === undefined
      ? 'Clear the public address.'
      : 'Set the public address for browser sign-in.'
  );
}

export const registerClient = (at: Core, uri = callback) =>
  at.request('/api/oauth/register', {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'Desktop', redirect_uris: [uri] }),
  });

/** Holds the verifier on the client side only. */
export function authorization(clientId: string, origin = WEB_ORIGIN, uri = callback) {
  const verifier = randomBytes(32).toString('base64url');
  const common = { client_id: clientId, resource: `${origin}/mcp`, redirect_uri: uri };
  const query = new URLSearchParams({
    ...common,
    response_type: 'code',
    state: clientState,
    code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  });
  return {
    query,
    exchange: (at: Core, redirectTo: string, changes = {}) =>
      at.request('/api/oauth/token', {
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          ...common,
          grant_type: 'authorization_code',
          code_verifier: verifier,
          code: new URL(redirectTo).searchParams.get('code')!,
          ...changes,
        }),
      }),
  };
}

/** Uses only the public operations of the person who is in the browser. */
export async function connection(
  at: Core,
  caller: Record<string, string>,
  clientId?: string,
  uri?: string
) {
  const request = authorization(
    clientId ?? ok(await registerClient(at)).client_id,
    caller.origin,
    uri
  );
  const offer = ok(await at.call('mcp.oauth-preview', { query: request.query.toString() }, caller));
  return { ...request, offer };
}
