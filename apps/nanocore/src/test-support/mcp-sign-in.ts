import { createHash, randomBytes } from 'node:crypto';
import {
  applyStandingConfig,
  type Core,
  ok,
  type Person,
  readStandingConfig,
  SERVER_RUNTIME_KEY,
  WEB_ORIGIN,
} from './core-process.js';
import { openOperator } from './stored-credentials.js';

export const callback = 'http://127.0.0.1:49152/callback';
export const clientState = 'pending + /?&=';

/** An administrator sets or clears the public address of a running Core; later requests use it. */
export async function configureSignIn(
  core: Core,
  administrator: Person,
  publicBaseUrl?: string
): Promise<void> {
  const operator = await openOperator(core, administrator);
  const current = await readStandingConfig(core, operator, SERVER_RUNTIME_KEY);
  const { publicBaseUrl: _previous, ...server } = current.document?.server ?? {};
  await applyStandingConfig(
    core,
    operator,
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

/**
 * The host operator sets the public address of a stopped Data Root that has no administrator yet.
 * Decision 9032 owns this path and it has not landed, so the setup refuses instead of writing the retired `config/server.jsonc`.
 */
export async function setStoppedPublicAddress(_dataRoot: string, _publicBaseUrl: string) {
  throw new Error(
    'Missing owner path (9032): the host operator cannot yet set the public address of a stopped Data Root.'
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
