import { createHash, randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type Core, ok, WEB_ORIGIN } from './core-process.js';

export const callback = 'http://127.0.0.1:49152/callback';
export const clientState = 'pending + /?&=';

/** Set the public address before starting a copy of the deployment. */
export async function configureSignIn(root: string, publicBaseUrl?: string) {
  const file = join(root, 'config', 'server.jsonc');
  const config = JSON.parse(await readFile(file, 'utf8'));
  config.server = { ...config.server, publicBaseUrl };
  await writeFile(file, JSON.stringify(config));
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
