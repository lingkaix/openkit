import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { createOpenKitAccessTokenSecret } from './access-token.js';
import type { Actor } from './identity.js';
import { type AuthVariables, type BetterAuthServer, createAuthMiddleware } from './middleware.js';

describe('createAuthMiddleware', () => {
  // Local identity contract: a presented bearer retains its owner and coarse bounds;
  // authentication refusal cannot become implicit-local administrator admission.
  it.each(['workspace', 'workspace-readonly'] as const)(
    'preserves a presented local-mode %s bearer instead of installing the local actor',
    async (tokenScope) => {
      const secret = createOpenKitAccessTokenSecret();
      const tokenId = 'tok_00000000-0000-71d2-a336-a862021357ff';
      const actor = {
        kind: 'token' as const,
        tokenScope,
        tokenWorkspaceIds: ['ws_00000000-0000-7f29-bd5e-f9ef21ea57f9'],
        userId: 'usr_00000000-0000-7837-b2a3-59c3cee3392b',
      };
      let verifierCalls = 0;
      const app = new Hono<{ Variables: AuthVariables }>();
      app.use(
        '*',
        createAuthMiddleware('local', undefined, {
          accessTokenVerifier: (presented) => {
            verifierCalls += 1;
            return presented === secret ? { actor, tokenId } : null;
          },
          localUserId: 'usr_00000000-0000-7000-8000-000000000001',
        })
      );
      app.get('/api/private', (c) => c.json(c.get('actor')));
      app.post('/mcp', (c) => c.json(c.get('actor')));
      const response = await app.request('/api/private', {
        headers: { authorization: `Bearer ${secret}` },
      });
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ ...actor, tokenId });
      expect(verifierCalls).toBe(1);

      // Credential-free local admission remains distinct from bearer-only MCP.
      const local = await app.request('/api/private');
      expect(local.status).toBe(200);
      await expect(local.json()).resolves.toEqual({
        kind: 'local',
        userId: 'usr_00000000-0000-7000-8000-000000000001',
      });
      expect((await app.request('/mcp', { method: 'POST' })).status).toBe(401);
      const mcp = await app.request('/mcp', {
        headers: { authorization: `Bearer ${secret}` },
        method: 'POST',
      });
      expect(mcp.status).toBe(200);
      await expect(mcp.json()).resolves.toEqual({ ...actor, tokenId });
      expect(verifierCalls).toBe(2);
    }
  );

  it.each(['unusable', 'malformed'] as const)(
    'refuses a %s local-mode bearer without reaching the protected handler',
    async (credentialState) => {
      let verifierCalls = 0;
      let handlerReached = false;
      const app = new Hono<{ Variables: AuthVariables }>();
      app.use(
        '/api/*',
        createAuthMiddleware('local', undefined, {
          accessTokenVerifier: () => {
            verifierCalls += 1;
            return null;
          },
          localUserId: 'usr_00000000-0000-7000-8000-000000000001',
        })
      );
      app.get('/api/private', (c) => {
        handlerReached = true;
        return c.json(c.get('actor'));
      });
      const response = await app.request('/api/private', {
        headers: {
          authorization:
            credentialState === 'malformed'
              ? 'Bearer'
              : `Bearer ${createOpenKitAccessTokenSecret()}`,
        },
      });
      expect(response.status).toBe(401);
      await expect(response.json()).resolves.toMatchObject({
        code: 'core.auth.unauthenticated',
        message: 'Authentication required.',
      });
      expect(handlerReached).toBe(false);
      expect(verifierCalls).toBe(credentialState === 'malformed' ? 0 : 1);
    }
  );

  it('fails closed for disabled implicit local and session users', async () => {
    const localApp = new Hono<{ Variables: AuthVariables }>();
    localApp.use(
      '/api/*',
      createAuthMiddleware('local', undefined, { canonicalUserActive: () => false })
    );
    localApp.get('/api/private', (c) => c.json(c.get('actor')));

    const sessionApp = new Hono<{ Variables: AuthVariables }>();
    const auth: BetterAuthServer = {
      api: {
        getSession: async () => ({ user: { id: 'usr_00000000-0000-7e63-b85a-c188de8ee1c3' } }),
      },
      handler: async () => new Response(null, { status: 404 }),
    };
    sessionApp.use(
      '/api/*',
      createAuthMiddleware('server', auth, { canonicalUserActive: () => false })
    );
    sessionApp.get('/api/private', (c) => c.json(c.get('actor')));

    expect((await localApp.request('/api/private')).status).toBe(401);
    expect((await sessionApp.request('/api/private')).status).toBe(401);
  });

  it('passes through local-mode requests and exposes the local actor', async () => {
    const app = new Hono<{ Variables: AuthVariables }>();

    app.use(
      '/api/*',
      createAuthMiddleware('local', undefined, {
        localUserId: 'usr_00000000-0000-7000-8000-000000000001',
      })
    );
    app.get('/api/private', (c) => c.json(c.get('actor')));

    const res = await app.request('/api/private');

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      userId: 'usr_00000000-0000-7000-8000-000000000001',
      kind: 'local',
    });
  });

  it.each([
    {
      name: 'direct non-loopback plaintext',
      peer: '203.0.113.10',
      encrypted: false,
      forwarded: undefined,
    },
    {
      name: 'direct non-loopback TLS',
      peer: '203.0.113.10',
      encrypted: true,
      forwarded: undefined,
    },
    {
      name: 'non-loopback peer claiming loopback forwarding',
      peer: '203.0.113.10',
      encrypted: false,
      forwarded: '127.0.0.1',
    },
    {
      name: 'loopback proxy carrying a non-loopback caller',
      peer: '127.0.0.1',
      encrypted: false,
      forwarded: '203.0.113.10',
    },
  ])('refuses implicit local authority for $name', async ({ peer, encrypted, forwarded }) => {
    const app = new Hono<{ Variables: AuthVariables }>();
    let protectedHandlerReached = false;
    app.use(
      '/api/*',
      createAuthMiddleware('local', undefined, {
        localUserId: 'usr_00000000-0000-7000-8000-000000000001',
      })
    );
    app.get('/api/private', (c) => {
      protectedHandlerReached = true;
      return c.json(c.get('actor'));
    });

    // A loopback Host never grants authority to a network peer or forwarded caller.
    const response = await app.request(
      new Request(`${encrypted ? 'https' : 'http'}://127.0.0.1/api/private`, {
        headers: forwarded === undefined ? {} : { 'x-forwarded-for': forwarded },
      }),
      undefined,
      { incoming: { socket: { remoteAddress: peer, encrypted } } }
    );

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toMatchObject({ code: 'core.auth.unauthenticated' });
    expect(protectedHandlerReached).toBe(false);
  });

  it('authenticates server-mode bearer access tokens without exposing token material', async () => {
    const token = 'okt_FAKE_0';
    const app = new Hono<{ Variables: AuthVariables }>();

    app.use(
      '/api/*',
      createAuthMiddleware('server', undefined, {
        accessTokenVerifier: async (secret) =>
          secret === token
            ? {
                actor: { userId: 'usr_00000000-0000-7837-b2a3-59c3cee3392b', kind: 'token' },
                tokenId: 'tok_00000000-0000-71d2-a336-a862021357ff',
              }
            : null,
      })
    );
    app.get('/api/private', (c) => c.json(c.get('actor')));

    const ok = await app.request('/api/private', {
      headers: { authorization: `Bearer ${token}` },
    });
    const denied = await app.request('/api/private', {
      headers: { authorization: 'Bearer okt_FAKE_1' },
    });

    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({
      userId: 'usr_00000000-0000-7837-b2a3-59c3cee3392b',
      kind: 'token',
      tokenId: 'tok_00000000-0000-71d2-a336-a862021357ff',
    });
    expect(denied.status).toBe(401);
    expect(await denied.text()).not.toContain('okt_FAKE_1');
  });

  it('refuses bearer tokens over non-loopback plaintext HTTP before verification', async () => {
    let verifierCalls = 0;
    const app = new Hono<{ Variables: AuthVariables }>();

    app.use(
      '/api/*',
      createAuthMiddleware('server', undefined, {
        accessTokenVerifier: async () => {
          verifierCalls += 1;
          return {
            actor: { userId: 'usr_00000000-0000-7837-b2a3-59c3cee3392b', kind: 'token' },
            tokenId: 'tok_00000000-0000-71d2-a336-a862021357ff',
          };
        },
      })
    );
    app.get('/api/private', (c) => c.json(c.get('actor')));

    const denied = await app.request(
      new Request('http://203.0.113.10/api/private', {
        headers: { authorization: 'Bearer okt_FAKE_0' },
      })
    );
    const body = await denied.json();

    expect(denied.status).toBe(400);
    expect(body.code).toBe('core.auth.insecure_transport');
    expect(JSON.stringify(body)).not.toContain('okt_FAKE_0');
    expect(verifierCalls).toBe(0);
  });

  it('does not treat a hostname beginning with 127 as a loopback address', async () => {
    let verifierCalls = 0;
    const app = new Hono<{ Variables: AuthVariables }>();

    app.use(
      '/api/*',
      createAuthMiddleware('server', undefined, {
        accessTokenVerifier: async () => {
          verifierCalls += 1;
          return {
            actor: { userId: 'usr_00000000-0000-7837-b2a3-59c3cee3392b', kind: 'token' },
            tokenId: 'tok_00000000-0000-71d2-a336-a862021357ff',
          };
        },
      })
    );
    app.get('/api/private', (c) => c.json(c.get('actor')));

    const denied = await app.request(
      new Request('http://127.evil.example/api/private', {
        headers: { authorization: 'Bearer okt_FAKE_0' },
      })
    );

    expect(denied.status).toBe(400);
    expect(verifierCalls).toBe(0);
  });

  it('accepts bearer tokens over loopback plaintext HTTP', async () => {
    const app = new Hono<{ Variables: AuthVariables }>();

    app.use(
      '/api/*',
      createAuthMiddleware('server', undefined, {
        accessTokenVerifier: async () => ({
          actor: { userId: 'usr_00000000-0000-7837-b2a3-59c3cee3392b', kind: 'token' },
          tokenId: 'tok_00000000-0000-71d2-a336-a862021357ff',
        }),
      })
    );
    app.get('/api/private', (c) => c.json(c.get('actor')));

    const ok = await app.request(
      new Request('http://127.0.0.1/api/private', {
        headers: { authorization: 'Bearer okt_FAKE_0' },
      })
    );

    expect(ok.status).toBe(200);
  });

  it('uses the actual peer instead of a loopback Host header for bearer transport', async () => {
    let verifierCalls = 0;
    const app = new Hono<{ Variables: AuthVariables }>();

    app.use(
      '/api/*',
      createAuthMiddleware('server', undefined, {
        accessTokenVerifier: async () => {
          verifierCalls += 1;
          return {
            actor: { userId: 'usr_00000000-0000-7837-b2a3-59c3cee3392b', kind: 'token' },
            tokenId: 'tok_00000000-0000-71d2-a336-a862021357ff',
          };
        },
      })
    );
    app.get('/api/private', (c) => c.json(c.get('actor')));

    const denied = await app.request(
      new Request('https://127.0.0.1/api/private', {
        headers: { authorization: 'Bearer okt_FAKE_0' },
      }),
      undefined,
      {
        incoming: {
          socket: {
            remoteAddress: '203.0.113.10',
            remoteFamily: 'IPv4',
            remotePort: 43123,
          },
        },
      }
    );

    expect(denied.status).toBe(400);
    await expect(denied.json()).resolves.toMatchObject({ code: 'core.auth.insecure_transport' });
    expect(verifierCalls).toBe(0);
  });

  it('accepts bearer transport from an encrypted Node socket regardless of the request URL', async () => {
    const app = new Hono<{ Variables: AuthVariables }>();

    app.use(
      '/api/*',
      createAuthMiddleware('server', undefined, {
        accessTokenVerifier: async () => ({
          actor: { userId: 'usr_00000000-0000-7837-b2a3-59c3cee3392b', kind: 'token' },
          tokenId: 'tok_00000000-0000-71d2-a336-a862021357ff',
        }),
      })
    );
    app.get('/api/private', (c) => c.json(c.get('actor')));

    const allowed = await app.request(
      new Request('http://public.example/api/private', {
        headers: { authorization: 'Bearer okt_FAKE_0' },
      }),
      undefined,
      {
        incoming: {
          socket: {
            encrypted: true,
            remoteAddress: '203.0.113.10',
            remoteFamily: 'IPv4',
            remotePort: 43123,
          },
        },
      }
    );

    expect(allowed.status).toBe(200);
  });

  it('uses the request URL only when no Node connection binding exists', async () => {
    const app = new Hono<{ Variables: AuthVariables }>();

    app.use(
      '/api/*',
      createAuthMiddleware('server', undefined, {
        accessTokenVerifier: async () => ({
          actor: { userId: 'usr_00000000-0000-7837-b2a3-59c3cee3392b', kind: 'token' },
          tokenId: 'tok_00000000-0000-71d2-a336-a862021357ff',
        }),
      })
    );
    app.get('/api/private', (c) => c.json(c.get('actor')));

    const allowed = await app.request(
      new Request('https://public.example/api/private', {
        headers: { authorization: 'Bearer okt_FAKE_0' },
      })
    );

    expect(allowed.status).toBe(200);
  });

  it('accepts plaintext bearer transport from an actual loopback peer', async () => {
    const app = new Hono<{ Variables: AuthVariables }>();

    app.use(
      '/api/*',
      createAuthMiddleware('server', undefined, {
        accessTokenVerifier: async () => ({
          actor: { userId: 'usr_00000000-0000-7837-b2a3-59c3cee3392b', kind: 'token' },
          tokenId: 'tok_00000000-0000-71d2-a336-a862021357ff',
        }),
      })
    );
    app.get('/api/private', (c) => c.json(c.get('actor')));

    const ok = await app.request(
      new Request('http://public.example/api/private', {
        headers: { authorization: 'Bearer okt_FAKE_0' },
      }),
      undefined,
      {
        incoming: {
          socket: {
            remoteAddress: '::ffff:127.0.0.1',
            remoteFamily: 'IPv6',
            remotePort: 43123,
          },
        },
      }
    );

    expect(ok.status).toBe(200);
  });

  it('authenticates without inferring Workspace authorization from HTTP requests', async () => {
    let membershipVerifierCalls = 0;
    const options = {
      accessTokenVerifier: async () => ({
        actor: {
          userId: 'usr_00000000-0000-7837-b2a3-59c3cee3392b',
          kind: 'token' as const,
          tokenScope: 'workspace-readonly' as const,
          tokenWorkspaceIds: [
            'ws_00000000-0000-7f29-bd5e-f9ef21ea57f9',
            'ws_00000000-0000-7c47-bbc0-d7fccb581796',
            'ws_00000000-0000-7cb9-b186-f0d729d2a660',
          ],
        },
        tokenId: 'tok_00000000-0000-71d2-a336-a862021357ff',
      }),
      workspaceMembershipVerifier: async () => {
        membershipVerifierCalls += 1;
        return true;
      },
    };
    const tokenApp = new Hono<{ Variables: AuthVariables }>();

    tokenApp.use('*', createAuthMiddleware('server', undefined, options));
    tokenApp.post('/api/app/workspaces/:workspaceId/mutate', async (c) =>
      c.json(await c.req.json())
    );
    tokenApp.post('/api/approvals/:approvalRequestId/respond', async (c) =>
      c.json(await c.req.json())
    );
    tokenApp.post('/v1/responses', async (c) => c.json(await c.req.json()));

    for (const request of [
      {
        path: '/api/app/workspaces/ws_00000000-0000-7f29-bd5e-f9ef21ea57f9/mutate',
        body: { action: 'path-owned' },
      },
      {
        path: '/api/approvals/ap_1/respond',
        body: { action: 'body-owned', workspaceId: 'ws_00000000-0000-7c47-bbc0-d7fccb581796' },
      },
      {
        path: '/v1/responses',
        body: { metadata: { openkit: { workspaceId: 'ws_00000000-0000-7cb9-b186-f0d729d2a660' } } },
      },
    ]) {
      const response = await tokenApp.request(request.path, {
        method: 'POST',
        headers: {
          authorization: 'Bearer okt_FAKE_0',
          'content-type': 'application/json',
        },
        body: JSON.stringify(request.body),
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual(request.body);
    }

    const sessionApp = new Hono<{ Variables: AuthVariables }>();
    const auth: BetterAuthServer = {
      api: {
        getSession: async () => ({ user: { id: 'usr_00000000-0000-7691-add4-fc1fc8769319' } }),
      },
      handler: async () => new Response(null, { status: 404 }),
    };

    sessionApp.use('*', createAuthMiddleware('server', auth, options));
    sessionApp.post('/api/app/workspaces/:workspaceId/mutate', (c) => c.json(c.get('actor')));

    const sessionResponse = await sessionApp.request(
      '/api/app/workspaces/ws_00000000-0000-7f29-bd5e-f9ef21ea57f9/mutate',
      {
        method: 'POST',
      }
    );

    expect(sessionResponse.status).toBe(200);
    await expect(sessionResponse.json()).resolves.toEqual({
      kind: 'session',
      userId: 'usr_00000000-0000-7691-add4-fc1fc8769319',
    });
    expect(membershipVerifierCalls).toBe(0);
  });

  /**
   * Presented `nanohost-transport` material MUST NOT become a
   * product or `server-admin` actor on App API product paths
   * (`legacy:docs/specs/20260802-nanohost_runtime_and_transport.md`).
   */
  it('rejects presented nanohost-transport material on product App API paths', async () => {
    const nanohostSecret = 'okt_FAKE_2';
    const app = new Hono<{ Variables: AuthVariables }>();

    app.use(
      '/api/*',
      createAuthMiddleware('server', undefined, {
        accessTokenVerifier: async (secret) =>
          secret === nanohostSecret
            ? {
                actor: {
                  kind: 'token',
                  // Simulate nanohost-transport material resolving into the product actor path.
                  tokenScope: 'nanohost-transport',
                  userId: 'integration_nanohost_primary',
                } as unknown as Actor,
                tokenId: 'tok_00000000-0000-7bbe-a61a-71522edc5ac3',
              }
            : null,
      })
    );
    app.get('/api/app/workspaces', (c) => c.json(c.get('actor')));
    app.post('/api/app/operations/credential.list', (c) => c.json(c.get('actor')));

    for (const path of ['/api/app/workspaces', '/api/app/operations/credential.list']) {
      const denied = await app.request(path, {
        ...(path.endsWith('credential.list') ? { method: 'POST', body: '{}' } : {}),
        headers: { authorization: `Bearer ${nanohostSecret}` },
      });
      const body = await denied.text();

      expect(denied.status).toBe(401);
      expect(body).not.toContain(nanohostSecret);
      expect(JSON.parse(body).code).toBe('core.auth.unauthenticated');
      expect(body).not.toContain('server-admin');
      expect(body).not.toContain('integration_nanohost_primary');
    }
  });

  it('rejects a nanohost-transport bearer on remote MCP', async () => {
    const secret = createOpenKitAccessTokenSecret();
    let handlerReached = false;
    const app = new Hono<{ Variables: AuthVariables }>();
    app.use(
      '*',
      createAuthMiddleware('server', undefined, {
        accessTokenVerifier: async (presented) =>
          presented === secret
            ? {
                actor: {
                  kind: 'token',
                  tokenScope: 'nanohost-transport',
                  userId: 'usr_00000000-0000-7837-b2a3-59c3cee3392b',
                } as unknown as Actor,
                tokenId: 'tok_00000000-0000-71d2-a336-a862021357ff',
              }
            : null,
      })
    );
    app.post('/mcp', (c) => {
      handlerReached = true;
      return c.json(c.get('actor'));
    });

    const denied = await app.request('/mcp', {
      method: 'POST',
      headers: { authorization: `Bearer ${secret}` },
    });

    expect(denied.status).toBe(401);
    await expect(denied.json()).resolves.toMatchObject({ code: 'core.auth.unauthenticated' });
    expect(handlerReached).toBe(false);
  });

  it('refuses a bearer when the Node connection binding has no socket', async () => {
    let verifierCalls = 0;
    const app = new Hono<{ Variables: AuthVariables }>();
    app.use(
      '/api/*',
      createAuthMiddleware('server', undefined, {
        accessTokenVerifier: async () => {
          verifierCalls += 1;
          return {
            actor: { userId: 'usr_00000000-0000-7837-b2a3-59c3cee3392b', kind: 'token' },
            tokenId: 'tok_00000000-0000-71d2-a336-a862021357ff',
          };
        },
      })
    );
    app.get('/api/private', (c) => c.json(c.get('actor')));

    const denied = await app.request(
      new Request('https://127.0.0.1/api/private', {
        headers: { authorization: 'Bearer okt_FAKE_0' },
      }),
      undefined,
      { incoming: {} }
    );

    expect(denied.status).toBe(400);
    await expect(denied.json()).resolves.toMatchObject({ code: 'core.auth.insecure_transport' });
    expect(verifierCalls).toBe(0);
  });
});
