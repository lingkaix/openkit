import { describe, expect, it } from 'vitest';

import {
  createOpenKitAccessTokenSecret,
  hashOpenKitAccessTokenSecret,
  verifyOpenKitAccessTokenSecret,
} from './access-token.js';
import {
  evaluateNanoHostTransportTokenUsability,
  NANOHOST_TRANSPORT_TOKEN_SCOPE,
  NANOHOST_TRANSPORT_TOKEN_TYPE,
} from './nanohost-transport-token.js';

/**
 * S-2b-1 Unit 2 red: NanoHost transport token class helpers.
 *
 * Contract: `legacy:docs/specs/20260802-nanohost_runtime_and_transport.md` requires a
 * dedicated `nanohost-transport` Token class that reuses `okt_` create/hash/verify
 * from `access-token.ts` and must not admit human remote-access scopes.
 *
 * Prefer fail-on-absence: this file imports `./nanohost-transport-token.js`, which
 * does not exist yet. Do not implement the production module here.
 */
describe('NanoHost transport token class', () => {
  it('exposes closed nanohost-transport type and scope, not human scopes', () => {
    expect(NANOHOST_TRANSPORT_TOKEN_TYPE).toBe('nanohost-transport');
    expect(NANOHOST_TRANSPORT_TOKEN_SCOPE).toBe('nanohost-transport');
    expect(NANOHOST_TRANSPORT_TOKEN_TYPE).not.toBe('server-admin');
    expect(NANOHOST_TRANSPORT_TOKEN_SCOPE).not.toBe('workspace');
    expect(NANOHOST_TRANSPORT_TOKEN_SCOPE).not.toBe('workspace-readonly');
  });

  it('evaluates usability for the nanohost-transport class', () => {
    const now = new Date('2026-08-08T00:00:00.000Z');

    expect(
      evaluateNanoHostTransportTokenUsability(
        {
          expiresAt: '2026-08-09T00:00:00.000Z',
          status: 'active',
        },
        now
      )
    ).toEqual({ usable: true });
    expect(
      evaluateNanoHostTransportTokenUsability(
        {
          expiresAt: '2026-08-07T00:00:00.000Z',
          status: 'active',
        },
        now
      )
    ).toEqual({ reason: 'expired', usable: false });
  });

  it.each([
    {
      name: 'revoked',
      token: {
        expiresAt: '2026-08-09T00:00:00.000Z',
        status: 'revoked' as const,
      },
      result: { reason: 'revoked' as const, usable: false as const },
    },
    {
      name: 'expired status with a future expiry',
      token: {
        expiresAt: '2026-08-09T00:00:00.000Z',
        status: 'expired' as const,
      },
      result: { reason: 'expired' as const, usable: false as const },
    },
    {
      name: 'rotated inside the overlap window',
      token: {
        expiresAt: '2026-08-09T00:00:00.000Z',
        rotationOverlapExpiresAt: '2026-08-08T00:00:01.000Z',
        status: 'rotated' as const,
      },
      result: { usable: true as const },
    },
    {
      name: 'rotated after the overlap window',
      token: {
        expiresAt: '2026-08-09T00:00:00.000Z',
        rotationOverlapExpiresAt: '2026-08-07T00:00:00.000Z',
        status: 'rotated' as const,
      },
      result: { reason: 'rotated' as const, usable: false as const },
    },
    {
      name: 'rotated with a null overlap',
      token: {
        expiresAt: '2026-08-09T00:00:00.000Z',
        rotationOverlapExpiresAt: null,
        status: 'rotated' as const,
      },
      result: { reason: 'rotated' as const, usable: false as const },
    },
    {
      name: 'rotated with an absent overlap',
      token: {
        expiresAt: '2026-08-09T00:00:00.000Z',
        status: 'rotated' as const,
      },
      result: { reason: 'rotated' as const, usable: false as const },
    },
  ])('refuses or admits a $name transport token', ({ token, result }) => {
    expect(
      evaluateNanoHostTransportTokenUsability(token, new Date('2026-08-08T00:00:00.000Z'))
    ).toEqual(result);
  });

  it('relies on okt_ secret hashing that does not echo the secret', () => {
    const secret = createOpenKitAccessTokenSecret();
    const hash = hashOpenKitAccessTokenSecret(secret);

    expect(secret).toMatch(/^okt_/);
    expect(hash).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(hash).not.toContain(secret);
    expect(verifyOpenKitAccessTokenSecret(secret, hash)).toBe(true);
  });
});
