// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  auth,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
  type StoredOAuthClientInformation,
  type StoredOAuthTokens,
} from '@modelcontextprotocol/client';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { BirdApp } from '../test-support/app-actions.js';
import {
  arrangeActionRules,
  arrangeConversationPolicy,
  arrangeSwitchedOff,
} from '../test-support/conversation-policy.js';
import {
  type Caller,
  type Core,
  copyRoot,
  disposeCores,
  fixtureRoot,
  joinWorkspace,
  ok,
  openSession,
  removeMember,
  seedTeam,
  startCore,
  WEB_ORIGIN,
} from '../test-support/core-process.js';
import {
  configureSignIn,
  connection,
  callback as redirect,
  registerClient,
  clientState as state,
} from '../test-support/mcp-sign-in.js';
import {
  configureModelProvider,
  proposePolicy,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
import { closeAgents, connectAgent, issueToken } from '../test-support/outside-agent.js';
import { openOperator } from '../test-support/stored-credentials.js';

// A-IDN-5, A-IDN-7, A-IDN-8, A-IDN-28 and the public MCP authorization code flow.
const issuer = WEB_ORIGIN;
const resource = `${issuer}/mcp`;
let team: Awaited<ReturnType<typeof seedTeam>>;
let core: Core;
let browser: Caller;

beforeAll(async () => {
  team = await seedTeam();
  // Sign in at the public origin so the session cookies have the HTTPS prefix.
  const configured = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
  await configureSignIn(
    configured,
    await openOperator(configured, await openSession(configured, 'administrator')),
    issuer
  );
  team = {
    ...team,
    member: await openSession(configured, 'member'),
    owner: await openSession(configured, 'owner'),
    administrator: await openSession(configured, 'administrator'),
  };
  await configured.stop();
  browser = { ...team.member.session, origin: issuer };
  core = await startCore({ dataRoot: await copyRoot(team.dataRoot), mode: 'server' });
});
afterAll(async () => {
  await closeAgents();
  await disposeCores();
});

it('publishes session authentication for browser decisions and keeps bearer access on ordinary operations', async () => {
  const { paths } = ok(await core.request('/api/openapi.json', { method: 'GET' }, browser));
  const security = (name: string) => paths[`/api/app/operations/${name}`].post.security;
  expect(security('mcp.oauth-preview')).toEqual([{ sessionCookie: [] }]);
  expect(security('mcp.oauth-approve')).toEqual([{ sessionCookie: [] }]);
  expect(security('workspace.list')).toContainEqual({ bearerAuth: [] });
});

it('connects the MCP SDK through discovery, browser approval and exchange for exactly the chosen Workspace', async () => {
  const api = await core.send('/api/openapi.json', { method: 'GET' });
  expect(api.status).toBe(401);
  expect(api.headers.has('www-authenticate')).toBe(false);
  const challenge = await core.send('/mcp');
  expect(challenge.status).toBe(401);
  const metadata = `${issuer}/.well-known/oauth-protected-resource/mcp`;
  expect(challenge.headers.get('www-authenticate')).toContain(`resource_metadata="${metadata}"`);
  const bare = await core.send('/.well-known/oauth-protected-resource', { method: 'GET' });
  expect(await bare.json()).toMatchObject({ resource, authorization_servers: [issuer] });
  const serverMetadata = await core.request('/.well-known/oauth-authorization-server', {
    method: 'GET',
  });
  expect(serverMetadata.body).toMatchObject({
    issuer,
    authorization_response_iss_parameter_supported: true,
    code_challenge_methods_supported: ['S256'],
    grant_types_supported: ['authorization_code'],
  });
  expect(serverMetadata.body).not.toHaveProperty('client_id_metadata_document_supported');

  let client: StoredOAuthClientInformation | undefined;
  let tokens: StoredOAuthTokens | undefined;
  let discovery: OAuthDiscoveryState | undefined;
  let authorize: URL | undefined;
  let verifier = '';
  const provider: OAuthClientProvider = {
    redirectUrl: redirect,
    clientMetadata: {
      client_name: 'Desktop',
      redirect_uris: [redirect],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code'],
      response_types: ['code'],
    },
    clientInformation: () => client,
    saveClientInformation(value) {
      client = value;
    },
    tokens: () => tokens,
    saveTokens(value) {
      tokens = value;
    },
    state: () => state,
    redirectToAuthorization(url) {
      authorize = url;
    },
    codeVerifier: () => verifier,
    saveCodeVerifier(value) {
      verifier = value;
    },
    discoveryState: () => discovery,
    saveDiscoveryState(value) {
      discovery = value;
    },
  };
  // Route the deployment's public origin to its ephemeral test listener. The SDK does the protocol.
  const options = {
    serverUrl: resource,
    resourceMetadataUrl: new URL(metadata),
    fetchFn: (url: string | URL, init?: RequestInit) => {
      const target = new URL(url);
      expect(target.origin).toBe(issuer);
      return core.send(target.pathname + target.search, { method: 'GET', ...init });
    },
  };
  expect(await auth(provider, options)).toBe('REDIRECT');
  expect(authorize?.pathname).toBe('/oauth/authorize');
  const preview = ok(await core.call('mcp.oauth-preview', { query: authorize!.search }, browser));
  expect(preview.clientName).toBe('Desktop');
  expect(preview.userId).toBe(team.member.userId);
  const other = preview.workspaces.find((item: { id: string }) => item.id !== team.workspaceId);
  expect(other).toBeDefined();
  const approved = ok(await decide(core, preview));
  const response = new URL(approved.redirectTo).searchParams;
  expect(response.get('state')).toBe(state);
  expect(response.get('iss')).toBe(issuer);
  expect(
    await auth(provider, {
      ...options,
      authorizationCode: response.get('code')!,
      iss: response.get('iss')!,
    })
  ).toBe('AUTHORIZED');
  expect(tokens?.scope).toBe('workspace-readonly');
  expect(tokens?.refresh_token).toBeUndefined();
  expect(tokens?.expires_in).toBeGreaterThan(0);

  const agent = await connectAgent(core, tokens!.access_token);
  const { items } = ok(await core.call('credential.list', {}, team.member.session));
  const listed = items.find((entry: { id: string }) => entry.id === approved.tokenId);
  expect(listed).toMatchObject({
    integrationId: approved.tokenId,
    record: {
      tokenId: approved.tokenId,
      workspaceIds: [team.workspaceId],
      expiresAt: approved.expiresAt,
    },
  });
  expect((await agent.use('thread_list', { workspaceId: team.workspaceId })).refused).toBe(false);
  const later = ok(await core.call('workspace.create', { name: 'Later' }, team.owner.session)).id;
  await joinWorkspace(core, later, team.owner, team.member);
  for (const workspaceId of [other.id, later]) {
    expect((await agent.use('thread_list', { workspaceId })).answer.code).toBe(
      'workspace_access_denied'
    );
  }
  expect(
    (
      await agent.call(
        'goal.create',
        { workspaceId: team.workspaceId, intent: 'Read only' },
        randomUUID()
      )
    ).refused
  ).toBe(true);
  ok(
    await core.call(
      'credential.revoke',
      { kind: 'access-token', id: approved.tokenId },
      team.member.session
    )
  );
  await expect(agent.use('thread_list', { workspaceId: team.workspaceId })).rejects.toThrow();
  expect(
    (await core.send('/mcp', {}, { authorization: `Bearer ${tokens!.access_token}` })).status
  ).toBe(401);
});

interface Offer {
  consentToken: string;
  resource: string;
  expiresAt: string;
}
function decide(at: Core, offer: Offer, changes = {}, caller = browser) {
  const { consentToken, resource, expiresAt } = offer;
  return at.call(
    'mcp.oauth-approve',
    {
      consentToken,
      resource,
      choice: {
        decision: 'approve',
        workspaceIds: [team.workspaceId],
        access: 'read',
        expiresAt,
      },
      ...changes,
    },
    caller
  );
}

async function server() {
  return startCore({ dataRoot: await copyRoot(team.dataRoot), mode: 'server' });
}

it('binds the exact callback except for the loopback listener port and returns denial with the original state', async () => {
  const client = ok(await registerClient(core)).client_id;
  const { query, offer, exchange } = await connection(
    core,
    browser,
    client,
    redirect.replace('49152', '49153')
  );
  expect(offer.redirectUri).toBe(query.get('redirect_uri'));
  const denied = ok(await decide(core, offer, { choice: { decision: 'deny' } }));
  const target = new URL(denied.redirectTo);
  expect(Object.fromEntries(target.searchParams)).toEqual({
    error: 'access_denied',
    state,
    iss: issuer,
  });
  expect(denied.tokenId).toBeUndefined();
  const approved = ok(await decide(core, offer));
  const wrong = await exchange(core, approved.redirectTo, { redirect_uri: redirect });
  expect(wrong.body).toEqual({ error: 'invalid_grant' });

  for (const [key, value] of [
    ['client_id', `${client}x`],
    ['client_id', 'https://client.example.invalid/id'],
    ['redirect_uri', `${redirect}/extra`],
    ['redirect_uri', redirect.replace('127.0.0.1', 'localhost')],
    ['redirect_uri', 'javascript:void(0)'],
    ['resource', issuer],
    ['resource', ''],
    ['response_type', 'token'],
    ['code_challenge_method', 'plain'],
    ['code_challenge', ''],
    ['scope', 'user'],
  ] as const) {
    const invalid = new URLSearchParams(query);
    if (value) invalid.set(key, value);
    else invalid.delete(key);
    const reply = await core.call('mcp.oauth-preview', { query: invalid.toString() }, browser);
    expect(reply.status, key).toBe(400);
    expect(reply.body.redirectTo).toBeUndefined();
    expect(reply.raw).not.toMatch(/^location:/im);
  }
  query.append('redirect_uri', redirect);
  expect((await core.call('mcp.oauth-preview', { query: query.toString() }, browser)).status).toBe(
    400
  );
});

it('bounds registration by payload and address and admits HTTPS without the loopback port exception', async () => {
  const at = await server();
  const address = 'https://client.example.invalid/return?from=a%20b~';
  const first = await registerClient(at, address);
  expect(first.status).toBe(201);
  expect(first.raw.includes('cache-control: no-store')).toBe(true);
  const { query, offer } = await connection(at, browser, first.body.client_id, address);
  const denied = ok(await decide(at, offer, { choice: { decision: 'deny' } }));
  expect(denied.redirectTo.startsWith(`${address}&error=access_denied`)).toBe(true);
  query.set('redirect_uri', address.replace('/return', ':444/return'));
  expect((await at.call('mcp.oauth-preview', { query: query.toString() }, browser)).status).toBe(
    400
  );
  expect((await registerClient(at, address + 'a'.repeat(16384))).status).toBe(413);
  for (const uri of [
    'http://client.example.invalid/',
    'custom://client/',
    'javascript:void(0)',
    'data:text/plain,client',
    'https://user@client.example.invalid/',
    `${address}#`,
    `${address}&code=reserved`,
    address + 'a'.repeat(1024),
  ])
    expect((await registerClient(at, uri)).body).toEqual({ error: 'invalid_redirect_uri' });
  // The App proxy can be the immediate peer for every desktop client.
  for (let index = 0; index < 11; index++) {
    const reply = await registerClient(at, `http://127.0.0.1:${49152 + index}/callback`);
    expect(reply.status).toBe(201);
  }
});

it('requires the same person and origin at approval, an exact resource, active memberships and an end date', async () => {
  const { query, offer } = await connection(core, browser);
  const { token } = await issueToken(core, team.administrator, team.member, { scope: 'user' });
  for (const secret of [team.setup.token, token]) {
    const bearer = { origin: issuer, authorization: `Bearer ${secret}` };
    expect((await core.call('mcp.oauth-preview', { query: query.toString() }, bearer)).status).toBe(
      403
    );
    expect((await decide(core, offer, {}, bearer)).status).toBe(403);
  }
  const ended = { status: 409, body: { code: 'connection_offer_ended' } };
  const choiceRefused = { status: 409, body: { code: 'connection_choice_refused' } };
  const wrongPerson = await decide(core, offer, {}, { origin: issuer, ...team.owner.session });
  expect(wrongPerson).toMatchObject(ended);
  for (const caller of [
    team.member.session,
    { ...team.member.session, origin: 'https://other.example.invalid' },
  ])
    expect((await decide(core, offer, {}, caller)).status).toBe(403);
  const choice = {
    decision: 'approve',
    workspaceIds: [team.workspaceId],
    access: 'read',
    expiresAt: offer.expiresAt,
  };
  const other = ok(await core.call('workspace.create', { name: 'Closed' }, team.owner.session)).id;
  for (const changed of [{ resource: issuer }, { consentToken: `${offer.consentToken}x` }])
    expect(await decide(core, offer, changed)).toMatchObject(ended);
  for (const changed of [
    { workspaceIds: [team.workspaceId, other] },
    { expiresAt: new Date(0).toISOString() },
    { expiresAt: new Date(Date.parse(offer.expiresAt) + 1).toISOString() },
  ]) {
    const refused = await decide(core, offer, { choice: { ...choice, ...changed } });
    expect(refused, JSON.stringify(changed)).toMatchObject(choiceRefused);
    expect(refused.body.message).not.toBe(wrongPerson.body.message);
  }
  for (const changed of [
    { resource: undefined },
    ...[{ workspaceIds: [] }, { workspaceIds: undefined }, { access: 'user' }].map((overrides) => ({
      choice: { ...choice, ...overrides },
    })),
  ])
    expect((await decide(core, offer, changed)).status).toBe(400);
  query.set('scope', 'workspace-readonly');
  const limited = ok(await core.call('mcp.oauth-preview', { query: query.toString() }, browser));
  expect(limited.canWrite).toBe(false);
  expect(await decide(core, limited, { choice: { ...choice, access: 'write' } })).toMatchObject(
    choiceRefused
  );
  expect(
    (
      await core.call(
        'token.create',
        {
          scope: 'workspace',
          workspaceIds: [team.workspaceId],
          expiresAt: offer.expiresAt,
          forMcpClient: true,
        },
        team.member.session
      )
    ).status
  ).toBe(403);
  const page = await core.send('/oauth/authorize', { method: 'GET' });
  expect(page.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
  expect(page.headers.get('x-frame-options')).toBe('DENY');
});

it('exchanges a code at most once and checks the verifier, client and resource on every exchange', async () => {
  const { offer, exchange } = await connection(core, browser);
  const { redirectTo } = ok(await decide(core, offer));
  const replies = await Promise.all([exchange(core, redirectTo), exchange(core, redirectTo)]);
  expect(replies.map((r) => r.status).sort()).toEqual([200, 400]);
  const refused = replies.find((r) => r.status === 400)!;
  expect(refused.body).toEqual({ error: 'invalid_grant' });
  for (const changed of [
    { code: randomUUID() },
    { code_verifier: 'a'.repeat(43) },
    { client_id: 'unknown' },
    { resource: issuer },
    { resource: '' },
  ]) {
    const next = ok(await decide(core, offer));
    const invalid = await exchange(core, next.redirectTo, changed);
    expect([invalid.status, invalid.body]).toEqual([refused.status, refused.body]);
  }
  const again = await exchange(core, redirectTo);
  expect([again.status, again.body]).toEqual([refused.status, refused.body]);
});

it('drops codes on restart, keeps the server registration and rechecks membership before issuing', async () => {
  let at = await server();
  const { offer, exchange, query } = await connection(at, browser);
  const first = ok(await decide(at, offer));
  await at.stop();
  at = await startCore({ dataRoot: at.dataRoot, mode: 'server' });
  expect((await exchange(at, first.redirectTo)).body).toEqual({ error: 'invalid_grant' });
  const preview = ok(await at.call('mcp.oauth-preview', { query: query.toString() }, browser));
  const approved = ok(await decide(at, preview));
  await removeMember(at, team.workspaceId, team.owner, team.member);
  expect(await decide(at, preview)).toMatchObject({
    status: 409,
    body: { code: 'connection_choice_refused' },
  });
  expect((await exchange(at, approved.redirectTo)).body).toEqual({ error: 'invalid_grant' });
});

it('refuses exchange when the person signs out after approving the connection', async () => {
  const at = await server();
  const { offer, exchange } = await connection(at, browser);
  const { redirectTo } = ok(await decide(at, offer));
  const signOut = { headers: { 'content-type': 'application/json' }, body: '{}' };
  expect((await at.request('/api/auth/sign-out', signOut, browser)).status).toBe(200);
  const refused = await exchange(at, redirectTo);
  expect([refused.status, refused.body]).toEqual([400, { error: 'invalid_grant' }]);
});

it('honours an explicit write choice and a shorter lifetime, then refuses a disabled person at exchange and use', async () => {
  const at = await server();
  const { offer, exchange } = await connection(at, browser);
  const expiresAt = new Date(Date.now() + 3600000).toISOString();
  const choice = {
    decision: 'approve',
    workspaceIds: [team.workspaceId],
    access: 'write',
    expiresAt,
  };
  const { redirectTo } = ok(await decide(at, offer, { choice }));
  const granted = ok(await exchange(at, redirectTo));
  expect(granted.scope).toBe('workspace');
  expect(granted.expires_in).toBeLessThanOrEqual(3600);
  const agent = await connectAgent(at, granted.access_token);
  expect(
    (
      await agent.call(
        'goal.create',
        { workspaceId: team.workspaceId, intent: 'Write notes' },
        randomUUID()
      )
    ).refused
  ).toBe(false);
  const pending = ok(await decide(at, offer));
  ok(
    await at.call('user.disable', { targetUserId: team.member.userId }, team.administrator.session)
  );
  expect((await exchange(at, pending.redirectTo)).body).toEqual({ error: 'invalid_grant' });
  await expect(agent.use('thread_list', { workspaceId: team.workspaceId })).rejects.toThrow();
});

it.each([undefined, 'http://core.example.invalid'])(
  'keeps manual Tokens usable with browser sign-in unavailable at %s',
  async (publicBaseUrl) => {
    const at = await startCore({ dataRoot: await copyRoot(team.dataRoot), mode: 'server' });
    await configureSignIn(at, await openOperator(at, team.administrator), publicBaseUrl);
    const discovery = await at.request('/.well-known/oauth-authorization-server', {
      method: 'GET',
    });
    expect(discovery.status).toBe(503);
    expect(discovery.body.message).toMatch(/publicBaseUrl|HTTPS/);
    const member = await openSession(at, 'member');
    const caller = { ...member.session, origin: issuer };
    expect((await at.call('mcp.oauth-preview', { query: 'test' }, caller)).status).toBe(503);
    expect((await at.send('/mcp')).headers.get('www-authenticate')).toBe('Bearer');
    const { token } = await issueToken(at, await openSession(at, 'administrator'), team.member, {
      scope: 'workspace',
      workspaceIds: [team.workspaceId],
    });
    expect(
      (await (await connectAgent(at, token)).use('thread_list', { workspaceId: team.workspaceId }))
        .refused
    ).toBe(false);
  }
);

it('connects the local person on loopback, requires fresh registration on restart and refuses a public local address', async () => {
  const dataRoot = join(await fixtureRoot(), 'local');
  const origin = 'http://127.0.0.1:8080';
  let at = await startCore({ dataRoot });
  // The local person on loopback is the administrator of a local Core.
  await configureSignIn(at, { origin }, origin);
  const { offer, query, exchange } = await connection(at, { origin });
  const choice = {
    decision: 'approve',
    workspaceIds: [offer.workspaces[0].id],
    access: 'read',
    expiresAt: offer.expiresAt,
  };
  const approved = ok(await decide(at, offer, { choice }, { origin }));
  const granted = ok(await exchange(at, approved.redirectTo));
  expect(granted.scope).toBe('workspace-readonly');
  await at.stop();
  at = await startCore({ dataRoot });
  const old = await at.call('mcp.oauth-preview', { query: query.toString() }, { origin });
  expect(old.body.code).toBe('invalid_client');
  await connection(at, { origin });
  await configureSignIn(at, { origin }, issuer);
  await at.stop();
  at = await startCore({ dataRoot });
  expect(
    (await at.request('/.well-known/oauth-protected-resource', { method: 'GET' })).body.message
  ).toMatch(/loopback/);
  expect((await connectAgent(at, granted.access_token)).client).toBeDefined();
});

it('withdraws discovery and both browser operations when the MCP entry is off', async () => {
  const dataRoot = await copyRoot(team.dataRoot);
  await arrangeSwitchedOff(dataRoot, team.administrator.userId, 'mcp');
  const at = await startCore({ dataRoot, mode: 'server' });
  expect((await at.send('/mcp')).headers.get('www-authenticate')).toBe('Bearer');
  const { query, offer } = await connection(core, browser);
  expect((await at.call('mcp.oauth-preview', { query: query.toString() }, browser)).status).toBe(
    403
  );
  expect((await decide(at, offer)).status).toBe(403);
});

it('checks a new Server Policy prohibition at preview, approval and exchange', async () => {
  const dataRoot = await copyRoot(team.dataRoot);
  const provider = await startModelProvider();
  const { administrator, member } = team;
  await arrangeConversationPolicy(dataRoot, administrator.userId);
  const at = await startCore({ dataRoot, mode: 'server' });
  await configureModelProvider(at, administrator.session, provider);
  const { offer, query, exchange } = await connection(at, browser);
  const pending = ok(await decide(at, offer));
  const anchor = { owner: { kind: 'server' }, kind: 'server', id: 'server' };
  const restriction = {
    id: 'restrict-member',
    kind: 'permission',
    state: 'active',
    effect: 'prohibit',
    grant: { kind: 'ordinary' },
    author: { kind: 'human', id: administrator.userId },
    authority: { kind: 'human', userId: administrator.userId },
    authoredAt: new Date().toISOString(),
    lifetime: { anchor },
    scope: {
      subjects: [{ kind: 'human', id: member.userId }],
      actions: ['api.call'],
      resources: [{ kind: 'container', container: anchor }],
    },
  };
  const proposal = await proposePolicy(at, provider, administrator, (document) => ({
    ...document,
    statements: [...document.statements, restriction],
  }));
  ok(await at.call('administration.configuration-apply', proposal, administrator.session));
  expect((await at.call('mcp.oauth-preview', { query: query.toString() }, browser)).status).toBe(
    403
  );
  expect((await decide(at, offer)).status).toBe(403);
  expect((await exchange(at, pending.redirectTo)).body).toEqual({ error: 'invalid_grant' });
});

it('ends access for a call still waiting for a person when the Token is revoked', async () => {
  const { member, workspaceId, administrator, owner } = team;
  const dataRoot = await copyRoot(team.dataRoot);
  await arrangeActionRules(dataRoot, administrator.userId, [
    { workspaceId, userId: member.userId, right: 'action.execute', effect: 'require_approval' },
  ]);
  const at = await startCore({ dataRoot, mode: 'server' });
  const birds = await BirdApp.create(at, workspaceId, owner);
  const { offer, exchange } = await connection(at, browser);
  const choice = {
    decision: 'approve',
    workspaceIds: [workspaceId],
    access: 'write',
    expiresAt: offer.expiresAt,
  };
  const granted = ok(await decide(at, offer, { choice }));
  const agent = await connectAgent(at, ok(await exchange(at, granted.redirectTo)).access_token);
  const call = (await birds.find(agent))({ kind: 'heron' });
  const { answer } = await agent.call('action.call', call);
  expect(answer.code).toBe('approval_required');
  const { threadId, turnId, approvalRequestId } = answer.details;
  const pending = async () =>
    ok(await at.call('thread.dashboard', { workspaceId, threadId }, member.session))
      .pendingRequests;
  expect(await pending()).toHaveLength(1);
  ok(
    await at.call(
      'credential.revoke',
      { kind: 'access-token', id: granted.tokenId },
      member.session
    )
  );
  await at.call(
    'approval.respond',
    { workspaceId, threadId, turnId, approvalRequestId, decision: 'granted' },
    member.session
  );
  expect(await pending()).toHaveLength(0);
  expect(await birds.records()).toEqual([]);
  // A second integration has its own identity and cannot claim the first one's request.
  const next = ok(await decide(at, offer, { choice }));
  const other = await connectAgent(at, ok(await exchange(at, next.redirectTo)).access_token);
  expect((await other.call('action.call', call)).answer.code).toBe('idempotency_key_conflict');
  expect(await birds.records()).toEqual([]);
});

it('limits outstanding codes and expires a code after one minute without ending the registration', async () => {
  const dataRoot = await copyRoot(team.dataRoot);
  // Move the process clock, including storage workers, after the browser has returned the code.
  const clock = join(await fixtureRoot(), 'later');
  const module = `import { existsSync } from 'node:fs';
    const now = Date.now;
    const marker = ${JSON.stringify(clock)};
    Date.now = () => now() + (existsSync(marker + '-end') ? 601000 : existsSync(marker) ? 61000 : 0);`;
  const at = await startCore({
    dataRoot,
    mode: 'server',
    env: { NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(module)}` },
  });
  const { offer, exchange } = await connection(at, browser);
  const first = ok(await decide(at, offer));
  for (let i = 1; i < 128; i++) ok(await decide(at, offer));
  const full = await decide(at, offer);
  expect(full).toMatchObject({ status: 429, body: { code: 'temporarily_unavailable' } });
  expect(full.body.redirectTo).toBeUndefined();
  await writeFile(clock, '');
  const expired = await exchange(at, first.redirectTo);
  expect([expired.status, expired.body]).toEqual([400, { error: 'invalid_grant' }]);
  const renewed = ok(await decide(at, offer));
  expect((await exchange(at, renewed.redirectTo)).status).toBe(200);
  await writeFile(`${clock}-end`, '');
  const endedAfterExpiry = await decide(at, offer);
  expect(endedAfterExpiry).toMatchObject({ status: 409, body: { code: 'connection_offer_ended' } });
  expect(endedAfterExpiry.body.message).not.toBe(full.body.message);
});

it('keeps the consented client name on the Token across rotation and shows it beside the person in Thread reads', async () => {
  const { member, owner, administrator, workspaceId } = team;
  const dataRoot = await copyRoot(team.dataRoot);
  await arrangeActionRules(dataRoot, administrator.userId, [
    { workspaceId, userId: member.userId, right: 'action.execute', effect: 'require_approval' },
  ]);
  const at = await startCore({ dataRoot, mode: 'server' });
  const memberName = ok(
    await at.call(
      'user.lookup',
      { selector: { targetUserId: member.userId } },
      administrator.session
    )
  ).displayName as string;

  const connectNamed = async (clientName?: string) => {
    const registered = ok(
      await at.request('/api/oauth/register', {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ...(clientName === undefined ? {} : { client_name: clientName }),
          redirect_uris: [redirect],
        }),
      })
    );
    const { offer, exchange } = await connection(at, browser, registered.client_id);
    expect(offer.clientName).toBe(clientName ?? 'Unnamed client');
    const choice = {
      decision: 'approve',
      workspaceIds: [workspaceId],
      access: 'write',
      expiresAt: offer.expiresAt,
    };
    const approved = ok(await decide(at, offer, { choice }));
    const granted = ok(await exchange(at, approved.redirectTo));
    return {
      tokenId: approved.tokenId as string,
      token: granted.access_token as string,
      agent: await connectAgent(at, granted.access_token),
    };
  };

  const claude = await connectNamed('Claude Code');
  const cursor = await connectNamed('Cursor');
  const unnamed = await connectNamed();
  const manual = await issueToken(at, administrator, member, {
    scope: 'workspace',
    workspaceIds: [workspaceId],
    forMcpClient: true,
  });
  const manualAgent = await connectAgent(at, manual.token);
  const birds = await BirdApp.create(at, workspaceId, owner);

  const startInOwnThread = async (
    agent: Awaited<ReturnType<typeof connectAgent>>,
    kind: string
  ) => {
    const call = (await birds.find(agent))({ kind });
    const { answer } = await agent.call('action.call', call);
    expect(answer.code, JSON.stringify(answer)).toBe('approval_required');
    return answer.details.threadId as string;
  };

  const claudeThread = await startInOwnThread(claude.agent, 'heron');
  const cursorThread = await startInOwnThread(cursor.agent, 'egret');
  const unnamedThread = await startInOwnThread(unnamed.agent, 'ibis');
  const manualThread = await startInOwnThread(manualAgent, 'plover');

  // Rotating the consented Token preserves its client name on the successor Token.
  const rotated = ok(
    await at.call(
      'token.rotate',
      { tokenId: claude.tokenId, graceSeconds: 0 },
      administrator.session
    )
  ) as { token: string };
  const claudeRotatedAgent = await connectAgent(at, rotated.token);
  const rotatedThread = await startInOwnThread(claudeRotatedAgent, 'curlew');

  const integrationDisplayName = async (threadId: string) => {
    const timeline = ok(
      await at.call('thread.timeline', { workspaceId, threadId }, member.session)
    ) as { participants: Array<{ kind: string; id: string; displayName: string }> };
    const dashboard = ok(
      await at.call('thread.dashboard', { workspaceId, threadId }, administrator.session)
    ) as { participants: Array<{ kind: string; id: string; displayName: string }> };
    const timelineActor = timeline.participants.find((p) => p.kind === 'integration');
    const dashboardActor = dashboard.participants.find((p) => p.kind === 'integration');
    expect(timelineActor, `timeline ${JSON.stringify(timeline.participants)}`).toBeDefined();
    expect(dashboardActor, `dashboard ${JSON.stringify(dashboard.participants)}`).toBeDefined();
    expect(timelineActor!.displayName).toBe(dashboardActor!.displayName);
    expect(timelineActor!.displayName).not.toContain('tok_');
    return timelineActor!.displayName;
  };

  expect(await integrationDisplayName(claudeThread)).toBe(`${memberName}'s agent (Claude Code)`);
  expect(await integrationDisplayName(rotatedThread)).toBe(`${memberName}'s agent (Claude Code)`);
  expect(await integrationDisplayName(cursorThread)).toBe(`${memberName}'s agent (Cursor)`);
  expect(await integrationDisplayName(unnamedThread)).toBe(`${memberName}'s agent`);
  expect(await integrationDisplayName(manualThread)).toBe(`${memberName}'s agent`);
});
