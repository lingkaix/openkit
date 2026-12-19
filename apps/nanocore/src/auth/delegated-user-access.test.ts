import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { expect, it, onTestFinished } from 'vitest';
import { listServerAuditEvents } from '../audit-events.js';
import { createApp } from '../test-support/app.js';
import { createMcpHttpStub } from '../test-support/mcp-http-stub.js';
import { createPendingRequestFixture } from '../test-support/pending-request.js';
import { createTestCoreDb, createTestStore, disposeTestStore } from '../test-support/store.js';
import {
  createPlacementTestAccount,
  readOwnerMembershipRow,
} from '../test-support/workspace-membership-location.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import {
  createOpenKitAccessTokenRecord,
  listOpenKitAccessTokenRecords,
  revokeOpenKitAccessTokenRecord,
} from './access-token-store.js';
import { ensureServerBootstrapToken } from './bootstrap-token.js';

// Identity / Inbound Credentials and Policy / Technical Administration.
// Use the public bootstrap ceremony so a second admin with the same owner is distinguishable.
const expiresAt = '2099-01-01T00:00:00.000Z';
async function fixture() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'user-delegation-'));
  const coreDb = createTestCoreDb(dataRoot);
  onTestFinished(() => disposeTestStore(dataRoot, coreDb));
  const ownerUserId = allocateEntityId('usr');
  const bootstrap = ensureServerBootstrapToken(coreDb)!;
  const store = createTestStore({ dataRoot });
  const vaultUnlockState = createVaultUnlockState({
    backendKind: 'encrypted-file',
    storeDir: join(dataRoot, 'server/vault'),
  });
  vaultUnlockState.unlock({ masterKey: Buffer.alloc(32, 8) });
  onTestFinished(() => vaultUnlockState.lock());
  const app = createApp({
    vaultUnlockState,
    store,
    mode: 'server',
    dataRoot,
    coreDb,
    auth: {
      api: {
        getSession: async ({ headers }) =>
          headers.has('x-test-session') ? { user: { id: ownerUserId } } : null,
      },
      handler: async () => new Response(null, { status: 404 }),
    },
  });
  function call(operation: string, input: Record<string, unknown>, bearer?: string) {
    const { requestId, ...body } = input;
    return app.request('http://127.0.0.1/api/app/operations/' + operation, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(bearer
          ? { authorization: 'Bearer ' + bearer }
          : operation === 'bootstrap.consume'
            ? {}
            : { 'x-test-session': '1' }),
        ...(typeof requestId === 'string' ? { 'x-openkit-request-id': requestId } : {}),
      },
      body: JSON.stringify(body),
    });
  }
  const response = await call('bootstrap.consume', {
    ownerUserId,
    token: bootstrap.token,
    displayName: 'Owner',
    email: ['owner', 'example.invalid'].join('@'),
    password: randomUUID(),
    tokenExpiresAt: expiresAt,
  });
  expect(response.status).toBe(201);
  const original = (await response.json()).token as string;
  const ops = createOpenKitAccessTokenRecord(coreDb, {
    ownerUserId,
    scope: 'server-admin',
    workspaceIds: [],
    expiresAt,
  });
  const grant = (enabled: boolean, bearer?: string) =>
    call('token.set-delegation', { tokenId: ops.tokenId, enabled }, bearer);
  const issue = (bearer?: string) =>
    call('token.create', { scope: 'user', forMcpClient: true, expiresAt }, bearer);
  const remote = (bearer: string, params?: { name: string; arguments: Record<string, unknown> }) =>
    app.request('http://127.0.0.1/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + bearer,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        method: params ? 'tools/call' : 'tools/list',
        id: 1,
        ...(params ? { params } : {}),
      }),
    });
  return {
    dataRoot,
    store,
    call,
    grant,
    issue,
    listTools: remote,
    ops,
    original,
    coreDb,
    ownerUserId,
  };
}

it('refuses even an unmarked administrator before MCP discovery', async () => {
  const f = await fixture();
  expect((await f.listTools(f.original)).status).toBe(403);
  expect((await f.listTools(f.ops.secret)).status).toBe(403);
  expect(
    listServerAuditEvents(f.coreDb).some(
      (event) =>
        event.action === 'remote-mcp.request' &&
        event.outcome === 'denied' &&
        event.actor?.kind === 'integration' &&
        event.actor.id === f.ops.tokenId
    )
  ).toBe(true);
  expect(
    (
      await f.listTools(f.original, {
        name: 'openkit_read',
        arguments: { operation: 'diagnostics.app', input: {} },
      })
    ).status
  ).toBe(403);
});

it('projects current delegation and exact owner controls without disclosing credential material', async () => {
  const f = await fixture();
  const other = createPlacementTestAccount(f.coreDb);
  const foreign = createOpenKitAccessTokenRecord(f.coreDb, {
    ownerUserId: other.userId,
    scope: 'server-admin',
    workspaceIds: [],
    expiresAt,
  });
  const inventory = async (bearer?: string) => {
    const response = await f.call('credential.list', {}, bearer);
    expect(response.status).toBe(200);
    const value = await response.json();
    expect(JSON.stringify(value).includes(f.ops.secret)).toBe(false);
    const target = (id: string) =>
      value.items.find((item: { id: string }) => item.id === id)?.operationsDelegation;
    return {
      owner: value.canManageOperationsDelegation,
      operator: target(f.ops.tokenId),
      foreign: target(foreign.tokenId),
    };
  };
  const available = { enabled: false, canGrant: true, canRevoke: false };
  const blocked = { enabled: false, canGrant: false, canRevoke: false };
  expect(await inventory()).toEqual({ owner: true, operator: available, foreign: blocked });
  expect(await inventory(f.ops.secret)).toEqual({
    owner: false,
    operator: blocked,
    foreign: blocked,
  });
  expect(
    (await f.call('token.set-delegation', { tokenId: foreign.tokenId, enabled: true })).status
  ).toBe(403);
  expect((await f.grant(true)).status).toBe(200);
  expect(await inventory(f.original)).toEqual({
    owner: true,
    operator: { enabled: true, canGrant: false, canRevoke: true },
    foreign: blocked,
  });
  expect(await inventory(f.ops.secret)).toEqual({
    owner: false,
    operator: { ...blocked, enabled: true },
    foreign: blocked,
  });
  expect((await f.grant(false)).status).toBe(200);
  expect(await inventory()).toEqual({ owner: true, operator: available, foreign: blocked });
  revokeOpenKitAccessTokenRecord(f.coreDb, f.ops.tokenId);
  expect((await inventory()).operator).toEqual(blocked);
});

it('limits an in-place administrator delegation to the owner grant and revokes it immediately', async () => {
  const f = await fixture();
  const before = listOpenKitAccessTokenRecords(f.coreDb).length;
  expect((await f.issue(f.ops.secret)).status).toBe(403);
  expect((await f.grant(true, f.ops.secret)).status).toBe(403);
  expect((await f.grant(true, f.original)).status).toBe(200);
  expect((await f.listTools(f.ops.secret)).status).toBe(403);
  expect(
    (await f.call('token.create', { scope: 'server-admin', expiresAt }, f.ops.secret)).status
  ).toBe(403);
  expect(
    (await f.call('token.rotate', { tokenId: f.ops.tokenId, graceSeconds: 0 }, f.ops.secret)).status
  ).toBe(403);
  expect(listOpenKitAccessTokenRecords(f.coreDb)).toHaveLength(before);
  expect((await f.issue(f.ops.secret)).status).toBe(201);
  expect((await f.grant(false)).status).toBe(200);
  expect((await f.issue(f.ops.secret)).status).toBe(403);
  expect(listOpenKitAccessTokenRecords(f.coreDb)).toHaveLength(before + 1);
  const events = listServerAuditEvents(f.coreDb);
  expect(
    events.some(
      (e) =>
        e.action === 'auth.token.delegation.grant' &&
        e.actor?.kind === 'integration' &&
        e.outcome === 'succeeded'
    )
  ).toBe(true);
  expect(
    events.some(
      (e) =>
        e.action === 'auth.token.delegation.revoke' &&
        e.actor?.kind === 'user' &&
        e.outcome === 'succeeded'
    )
  ).toBe(true);
});

it('lets a User delegate create and manage a new Workspace without inheriting administration, and stops at issuer revocation', async () => {
  const f = await fixture();
  expect((await f.grant(true)).status).toBe(200);
  const issued = await f.issue(f.ops.secret);
  expect(issued.status).toBe(201);
  const client = (await issued.json()).token as string;
  expect((await f.listTools(client)).status).toBe(200);
  const created = await f.call(
    'workspace.create',
    { name: 'Planning', requestId: randomUUID() },
    client
  );
  expect(created.status).toBe(201);
  const workspaceId = (await created.json()).id;
  const rename = (name: string) =>
    f.call('workspace.update', { workspaceId, name, requestId: randomUUID() }, client);
  expect((await rename('Ready')).status).toBe(200);
  const read = await f.listTools(client, {
    name: 'openkit_read',
    arguments: { operation: 'workspace.read', input: { workspaceId } },
  });
  expect(read.status).toBe(200);
  const { result } = await read.json();
  expect(result.isError).not.toBe(true);
  expect(JSON.parse(result.content[0].text).name).toBe('Ready');
  expect((await f.call('diagnostics.app', {}, client)).status).toBe(403);
  expect((await f.issue(client)).status).toBe(403);
  revokeOpenKitAccessTokenRecord(f.coreDb, f.ops.tokenId);
  expect((await rename('Forbidden')).status).toBe(401);
  expect((await (await f.call('workspace.read', { workspaceId })).json()).name).toBe('Ready');
});

it('keeps human credential administration available while denying agents identity changes', async () => {
  const f = await fixture();
  expect((await f.grant(true)).status).toBe(200);
  const created = await f.call('token.create', { scope: 'server-admin', expiresAt });
  expect(created.status).toBe(201);
  const { record } = await created.json();
  const target = { tokenId: record.tokenId };
  expect((await f.call('token.my-admin-default', target, f.ops.secret)).status).toBe(403);
  expect((await f.call('token.my-admin-default', target)).status).toBe(200);
  const rotate = { ...target, graceSeconds: 0 };
  expect((await f.call('token.rotate', rotate, f.ops.secret)).status).toBe(403);
  const rotated = await f.call('token.rotate', rotate);
  expect(rotated.status).toBe(200);
  const successor = await rotated.json();
  const revoke = { kind: 'access-token', id: successor.record.tokenId };
  expect((await f.call('credential.revoke', revoke, f.ops.secret)).status).toBe(403);
  expect((await f.call('diagnostics.app', {}, successor.token)).status).toBe(200);
  expect((await f.call('credential.revoke', revoke)).status).toBe(200);
  expect((await f.call('diagnostics.app', {}, successor.token)).status).toBe(401);
  expect(JSON.stringify(listServerAuditEvents(f.coreDb)).includes(successor.token)).toBe(false);
});

it('admits only delegated administrators to supply changes and follows current administrator status', async () => {
  const f = await fixture();
  const input = {
    id: 'shared',
    displayName: 'Shared',
    allowedTools: ['echo'],
    declaration: { kind: 'http', endpoint: 'https://mcp.example.test/mcp' },
    expectedRevision: 0,
    requestId: randomUUID(),
  };
  const create = (secret?: string) => f.call('administration.server-mcp-create', input, secret);
  const list = () => f.call('administration.server-mcp-list', {});
  expect((await f.call('diagnostics.app', {}, f.ops.secret)).status).toBe(200);
  expect((await create()).status).toBe(403);
  expect((await create(f.ops.secret)).status).toBe(403);
  const client = (await (await f.issue()).json()).token;
  expect((await create(client)).status).toBe(403);
  expect((await (await list()).json()).revision).toBe(0);
  expect((await f.grant(true)).status).toBe(200);
  const created = await create(f.ops.secret);
  expect(created.ok).toBe(true);
  expect((await (await list()).json()).revision).toBe(1);
  expect((await f.grant(false)).status).toBe(200);
  expect((await create(f.ops.secret)).status).toBe(403);
  expect((await (await list()).json()).revision).toBe(1);
  for (const record of listOpenKitAccessTokenRecords(f.coreDb))
    if (record.scope === 'server-admin') revokeOpenKitAccessTokenRecord(f.coreDb, record.tokenId);
  expect((await list()).status).toBe(403);
  expect((await f.grant(true)).status).toBe(403);
});

it('accepts only own invitations and loses Workspace authority when membership ends', async () => {
  const f = await fixture();
  const target = createPlacementTestAccount(f.coreDb);
  const workspaceId = (
    await (await f.call('workspace.create', { name: 'Reports', requestId: randomUUID() })).json()
  ).id;
  const issue = await f.call('token.create', {
    scope: 'user',
    forMcpClient: true,
    ownerUserId: target.userId,
    expiresAt,
  });
  expect(issue.status).toBe(201);
  const client = (await issue.json()).token;
  const read = () => f.call('workspace.read', { workspaceId }, client);
  expect((await read()).status).toBe(403);
  const invite = () =>
    f.call(
      'workspace.invitation-create',
      { workspaceId, inviteeEmail: target.email, requestId: randomUUID() },
      f.ops.secret
    );
  expect((await invite()).status).toBe(403);
  expect((await f.grant(true)).status).toBe(200);
  const invited = await invite();
  expect(invited.status).toBe(201);
  const { invitation } = await invited.json();
  const accept = (secret: string) =>
    f.call(
      'workspace.my-invitation-accept',
      {
        invitationId: invitation.invitationId,
        expectedRevision: invitation.revision,
        requestId: randomUUID(),
      },
      secret
    );
  const other = (await (await f.issue()).json()).token;
  expect((await accept(f.original)).status).toBe(403);
  expect((await accept(other)).ok).toBe(false);
  expect((await read()).status).toBe(403);
  expect((await accept(client)).status).toBe(200);
  expect((await read()).status).toBe(200);
  const remove = (secret?: string) =>
    f.call(
      'workspace.member-remove',
      { workspaceId, targetUserId: target.userId, expectedRevision: 1, requestId: randomUUID() },
      secret
    );
  expect((await remove(other)).status).toBe(403);
  expect((await remove(f.ops.secret)).status).toBe(403);
  expect(readOwnerMembershipRow(f.coreDb, workspaceId, target.userId)?.status).toBe('active');
  expect((await remove()).status).toBe(200);
  expect((await read()).status).toBe(403);
});

it('leaves a real approval pending for the human even with operations delegation', async () => {
  const f = await fixture();
  const workspaceId = (
    await (await f.call('workspace.create', { name: 'Review', requestId: randomUUID() })).json()
  ).id;
  const { id: threadId } = await f.store.createThread(workspaceId, 'Review');
  const { id: turnId } = await f.store.createTurn(workspaceId, threadId, 'Review', {
    kind: 'user',
    id: f.ownerUserId,
  });
  const approvalRequestId = 'ap_review_apply';
  const requestItemId = allocateEntityId('it');
  const now = new Date().toISOString();
  const approval = {
    kind: 'permission' as const,
    title: 'Review',
    description: 'Apply this review.',
  };
  f.store.createApproval({
    ...approval,
    id: approvalRequestId,
    workspaceId,
    threadId,
    turnId,
    status: 'pending',
    createdAt: now,
    resolvedAt: null,
  });
  await f.store.createItem({
    ...approval,
    id: requestItemId,
    owner: { kind: 'workspace', workspaceId },
    threadId,
    turnId,
    type: 'approval-request',
    status: 'completed',
    approvalRequestId,
    createdAt: now,
    completedAt: now,
  });
  const pending = createPendingRequestFixture({ coreDb: f.coreDb, store: f.store, workspaceId });
  onTestFinished(() => pending.close());
  await pending.raise({
    requestId: approvalRequestId,
    workspaceId,
    threadId,
    raisingTurnId: turnId,
    requestItemId,
    kind: 'approval',
    requesterKind: 'person',
    responsibleUserId: f.ownerUserId,
    governedIntent: { action: 'review.apply' },
    approval,
    now,
  });
  const approve = (secret?: string) =>
    f.call(
      'approval.respond',
      {
        workspaceId,
        threadId,
        turnId,
        approvalRequestId,
        decision: 'granted',
        requestId: randomUUID(),
      },
      secret
    );
  expect((await f.grant(true)).status).toBe(200);
  const client = (await (await f.issue()).json()).token;
  for (const agent of [client, f.ops.secret]) {
    expect((await approve(agent)).status).toBe(403);
    expect(f.store.getApproval(approvalRequestId).status).toBe('pending');
  }
  expect((await approve()).status).toBe(200);
  expect(f.store.getApproval(approvalRequestId).status).toBe('granted');
});

it('attributes temporary credentialed preview to the delegated principal', async () => {
  const f = await fixture();
  const server = await createMcpHttpStub();
  onTestFinished(() => server.close());
  const invoke = (operation: string, input: Record<string, unknown>) =>
    f.call(operation, { ...input, requestId: randomUUID() }, f.ops.secret);
  const material = randomUUID();
  const secret = () => invoke('vault.server-mcp-secret-create', { material });
  expect((await secret()).status).toBe(403);
  expect((await f.grant(true)).status).toBe(200);
  const creation = await invoke('administration.server-mcp-create', {
    id: 'preview-example',
    displayName: 'Example',
    allowedTools: [],
    expectedRevision: 0,
    declaration: { kind: 'http', endpoint: server.url },
  });
  expect(creation.ok).toBe(true);
  const { versionDigest } = await creation.json();
  const reference = await secret();
  expect(reference.ok).toBe(true);
  const grant = await invoke('vault.server-mcp-grant-create', {
    referenceId: (await reference.json()).referenceId,
    targetCapabilityId: 'mcp.list-tools',
  });
  expect(grant.ok).toBe(true);
  const credentialBindings = [
    {
      slot: 'authorization',
      vaultGrantId: (await grant.json()).grantId,
      sink: { kind: 'header', name: 'Authorization' },
    },
  ];
  const before = readdirSync(join(f.dataRoot, 'workspaces'));
  const result = await f.call(
    'administration.mcp-discovery-preview',
    {
      catalogScope: { kind: 'server' },
      mcpId: 'preview-example',
      versionDigest,
      expectedRevision: 1,
      expectedBindingRevision: null,
      timeoutMs: 2000,
      credentialBindings,
    },
    f.ops.secret
  );
  expect(result.status).toBe(200);
  const body = await result.json();
  expect(body.tools).toMatchObject([{ name: 'echo' }]);
  expect(server.observedHeaders.some((h) => h.get('authorization') === material)).toBe(true);
  expect(readdirSync(join(f.dataRoot, 'workspaces'))).toEqual(before);
  const audit = listServerAuditEvents(f.coreDb);
  const starting = audit.find((e) => e.action === 'mcp.server.lifecycle.starting');
  expect(starting?.actor?.kind).toBe('integration');
  expect(starting?.actor?.id === f.ops.tokenId).toBe(true);
  expect(starting?.requestId).toBeTruthy();
  expect(starting?.workspaceId).toBeNull();
  expect(JSON.stringify([body, audit]).includes(material)).toBe(false);
});

it.each(['JSON', 'schema'])(
  'protects corrupt snapshots on administrator export (%s)',
  async (kind) => {
    const f = await fixture();
    const workspaceId = (
      await (await f.call('workspace.create', { name: 'Snapshot', requestId: randomUUID() })).json()
    ).id;
    const dir = join(
      f.dataRoot,
      'workspaces',
      workspaceId,
      'runtime',
      'launches',
      allocateEntityId('launch'),
      'aep-snapshots'
    );
    mkdirSync(dir, { recursive: true });
    const marker = 'private-corrupt-snapshot-canary';
    writeFileSync(
      join(dir, 'aepsnap_corrupt.json'),
      kind === 'JSON' ? marker : JSON.stringify(marker)
    );
    const response = await f.call('workspace.export', { workspaceId }, f.ops.secret);
    expect(response.status).toBe(500);
    expect((await response.text()).includes(marker)).toBe(false);
  }
);

it('prevents member or Web installation through the Catalog and permits a delegated operator', async () => {
  const f = await fixture();
  const workspaceId = (
    await (
      await f.call('workspace.create', { name: 'Admitted supply', requestId: randomUUID() })
    ).json()
  ).id;
  const client = (await (await f.issue()).json()).token;
  const input = {
    workspaceId,
    id: 'example',
    displayName: 'Example',
    allowedTools: ['echo'],
    declaration: { kind: 'http', endpoint: 'https://mcp.example.test/mcp' },
    expectedRevision: 0,
    requestId: randomUUID(),
  };
  const create = (secret?: string) => f.call('catalog.mcp-create', input, secret);
  expect((await create()).status).toBe(403);
  expect((await create(client)).status).toBe(403);
  const reply = await f.listTools(client, {
    name: 'openkit_call',
    arguments: { operation: 'catalog.mcp-create', input },
  });
  expect(reply.status).toBe(200);
  const { result } = await reply.json();
  expect(result.isError).toBe(true);
  expect(JSON.parse(result.content[0].text).status).toBe(403);
  expect((await f.grant(true)).status).toBe(200);
  const installed = await create(f.ops.secret);
  expect(installed.status).toBe(201);
  expect((await installed.json()).revision).toBe(1);
  expect((await f.call('catalog.mcp-list', { workspaceId }, client)).status).toBe(200);
});

it('does not turn fixed or read-only access into User delegation', async () => {
  const f = await fixture();
  const create = (bearer?: string) =>
    f.call('workspace.create', { name: 'One', requestId: randomUUID() }, bearer);
  const workspaceId = (await (await create()).json()).id;
  const other = (await (await create()).json()).id;
  expect((await f.grant(true)).status).toBe(200);
  for (const scope of ['workspace', 'workspace-readonly']) {
    const issued = await f.call(
      'token.create',
      { scope, workspaceIds: [workspaceId], expiresAt },
      f.ops.secret
    );
    expect(issued.status).toBe(201);
    const client = (await issued.json()).token;
    expect((await f.call('workspace.read', { workspaceId }, client)).status).toBe(200);
    expect((await f.call('workspace.read', { workspaceId: other }, client)).status).toBe(403);
    expect((await create(client)).status).toBe(403);
    expect(
      (
        await f.call(
          'workspace.update',
          { workspaceId, name: scope, requestId: randomUUID() },
          client
        )
      ).status
    ).toBe(scope === 'workspace' ? 200 : 403);
  }
  expect((await (await f.call('workspace.read', { workspaceId })).json()).name).toBe('workspace');
});

it('requires a current delegation for connector publication but keeps administrator inspection available', async () => {
  const f = await fixture();
  const target = { catalogScope: { kind: 'server' }, entryId: 'shops' };
  const fields = { type: 'object', properties: {}, required: [] };
  const declaration = {
    kind: 'http',
    authentication: 'restosuite-signature',
    actions: [
      {
        id: 'shops',
        purpose: 'List authorized shops',
        effect: 'read',
        objectType: 'Shop',
        targets: ['corporationId'],
        input: fields,
        output: {
          type: 'object',
          properties: { shopId: { type: 'string', maxLength: 64, dataClass: 'workspace' } },
          required: ['shopId'],
        },
        http: {
          method: 'POST',
          path: '/api/v1/bo/shop/queryShopList',
          response: 'biz-data',
          body: { corporationId: { from: 'connection', field: 'corporationId' } },
        },
      },
    ],
  };
  const stage = (bearer?: string) =>
    f.call(
      'administration.connector-stage',
      {
        ...target,
        declaration,
        expectedRevision: 0,
        requestId: randomUUID(),
      },
      bearer
    );
  expect((await stage()).status).toBe(403);
  expect((await stage(f.ops.secret)).status).toBe(403);
  expect((await f.grant(true)).status).toBe(200);
  expect((await stage(f.ops.secret)).status).toBe(200);
  expect(listServerAuditEvents(f.coreDb)).toContainEqual(
    expect.objectContaining({
      action: 'administration.connector-stage',
      outcome: 'succeeded',
      actor: expect.objectContaining({ kind: 'integration', id: f.ops.tokenId }),
    })
  );
  expect((await f.grant(false)).status).toBe(200);
  for (const command of ['administration.connector-disable', 'administration.connector-remove']) {
    expect(
      (
        await f.call(
          command,
          { ...target, expectedRevision: 1, requestId: randomUUID() },
          f.ops.secret
        )
      ).status
    ).toBe(403);
  }
  const state = await f.call('administration.connector-inspect', target, f.ops.secret);
  expect(state.status).toBe(200);
  expect(await state.json()).toMatchObject({ revision: 1, versions: [{ declaration }] });
});

it('preserves membership conflicts and the committed receipt for a human owner while denying remote removal', async () => {
  const f = await fixture();
  const target = createPlacementTestAccount(f.coreDb);
  const workspaceId = (
    await (await f.call('workspace.create', { name: 'Sharing', requestId: randomUUID() })).json()
  ).id;
  const member = await f.call('token.create', {
    scope: 'user',
    forMcpClient: true,
    ownerUserId: target.userId,
    expiresAt,
  });
  expect(member.status).toBe(201);
  const invited = await f.call('workspace.invitation-create', {
    workspaceId,
    inviteeEmail: target.email,
    requestId: randomUUID(),
  });
  expect(invited.status).toBe(201);
  const { invitation } = await invited.json();
  const accepted = await f.call(
    'workspace.my-invitation-accept',
    {
      invitationId: invitation.invitationId,
      expectedRevision: invitation.revision,
      requestId: randomUUID(),
    },
    (await member.json()).token
  );
  expect(accepted.status).toBe(200);
  const read = () => readOwnerMembershipRow(f.coreDb, workspaceId, target.userId);
  const before = read();
  const stale = {
    workspaceId,
    targetUserId: target.userId,
    expectedRevision: 2,
    requestId: randomUUID(),
  };
  const operation = 'workspace.member-remove';
  const client = (await (await f.issue()).json()).token;
  const remote = await f.listTools(client, {
    name: 'openkit_call',
    arguments: { operation, input: stale },
  });
  expect(remote.status).toBe(200);
  const { result } = await remote.json();
  expect(result.isError).toBe(true);
  const refusal = JSON.parse(result.content[0].text);
  expect(refusal.status).toBe(403);
  expect(refusal.details?.current).toBeUndefined();
  expect(read()).toEqual(before);
  const conflict = await f.call(operation, stale);
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toMatchObject({
    code: 'revision_conflict',
    details: {
      resource: 'membership',
      current: { userId: target.userId, revision: 1, status: 'active' },
    },
  });
  expect(read()).toEqual(before);

  // The refused requests left the key free. Only the successful removal can be replayed.
  const corrected = { ...stale, expectedRevision: 1 };
  const removed = await f.call(operation, corrected);
  expect(removed.status).toBe(200);
  const committed = read();
  expect(committed?.status).toBe('removed');
  const mismatch = await f.call(operation, stale);
  expect(mismatch.status).toBe(409);
  expect(await mismatch.json()).toMatchObject({ code: 'idempotency_key_conflict' });
  expect(read()).toEqual(committed);
  const replay = await f.call(operation, corrected);
  expect(replay.status).toBe(200);
  expect(await replay.json()).toEqual(await removed.json());
  expect(read()).toEqual(committed);
});
