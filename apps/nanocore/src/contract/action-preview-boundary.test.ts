// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, expect, it } from 'vitest';
import { arrangePolicy } from '../test-support/conversation-policy.js';
import { disposeCores, ok, seedTeam, startCore } from '../test-support/core-process.js';
import { createMcpHttpStub } from '../test-support/mcp-http-stub.js';
import { openOperator, placeVaultKey, registerTool } from '../test-support/stored-credentials.js';

afterAll(async () => {
  await disposeCores();
});

it('A-SUP-23, agent-supply.md §Invariants: a removed local MCP entry still shadows the Server at search, description and approval', async () => {
  const { dataRoot, workspaceId, member, administrator } = await seedTeam();
  await placeVaultKey(dataRoot);
  const core = await startCore({ dataRoot, mode: 'server' });
  const operator = await openOperator(core, administrator);
  const name = 'write_note';
  const { mcpId, readSet } = await registerTool(
    core,
    operator,
    { kind: 'server' },
    'https://notes.example.test/mcp'
  );
  ok(
    await core.call(
      'administration.server-mcp-update-binding',
      {
        mcpId,
        expectedReadSet: readSet,
        bindingRevision: 0,
        allowedTools: [name],
        enabled: true,
        schemaPolicy: 'tracking',
        timeoutMs: 10000,
        credentialBindings: [],
        personActions: {
          tools: [
            {
              name,
              effect: 'write',
              definition: { name, inputSchema: { type: 'object', properties: {} } },
            },
          ],
          credentialBindings: [],
        },
      },
      operator
    )
  );
  const search = async () =>
    ok(
      await core.call('action.search', { workspaceId, query: '', limit: 100 }, member.session)
    ).items.find((item: { key: { serverId?: string } }) => item.key.serverId === mcpId);
  const { key, version, bindingRevision } = await search();
  const pin = { workspaceId, key, version, bindingRevision };
  const requestId = randomUUID();
  const asked = await core.call(
    'action.call',
    { ...pin, requestId, arguments: {} },
    member.session,
    requestId
  );
  expect(asked.body.code).toBe('approval_required');
  const { threadId } = asked.body.details;
  const preview = async () =>
    ok(await core.call('thread.dashboard', { workspaceId, threadId }, member.session))
      .pendingRequests[0].approvalEffect.status;
  expect(await preview()).toBe('available');
  const local = await registerTool(
    core,
    operator,
    { kind: 'workspace', workspaceId },
    'https://local.example.test/mcp'
  );
  expect(await search()).toBeUndefined();
  ok(
    await core.call(
      'catalog.mcp-remove',
      { workspaceId, mcpId, expectedReadSet: local.readSet },
      operator
    )
  );
  const management = ok(await core.call('catalog.shared-mcp-list', { workspaceId }, operator));
  expect(management.items).toContainEqual(expect.objectContaining({ shadowed: true }));
  expect({
    listed: !!(await search()),
    description: (await core.call('action.describe', pin, member.session)).status,
    preview: await preview(),
  }).toEqual({ listed: false, description: 404, preview: 'unavailable' });
}, 120_000);

it('A-MED-8/12, A-POL-105: private MCP destination blocks grant without revealing it or contacting it; denial stays available', async () => {
  const team = await seedTeam();
  const { workspaceId, member } = team;
  await placeVaultKey(team.dataRoot);
  const received: string[] = [];
  const name = 'write_note';
  const stub = await createMcpHttpStub({
    toolNames: [name],
    onCall: (message) => received.push(message),
  });
  try {
    const core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
    const operator = await openOperator(core, team.administrator);
    const { readSet } = ok(await core.call('catalog.read', { workspaceId }, operator));
    ok(
      await core.call(
        'catalog.mcp-create',
        {
          workspaceId,
          id: 'notes',
          displayName: 'Notes',
          allowedTools: [],
          declaration: { kind: 'http', endpoint: stub.url },
          expectedReadSet: readSet,
        },
        operator
      )
    );
    ok(
      await core.call(
        'catalog.mcp-binding',
        {
          workspaceId,
          mcpId: 'notes',
          expectedReadSet: ok(await core.call('catalog.read', { workspaceId }, operator)).readSet,
          bindingRevision: 0,
          allowedTools: [name],
          enabled: true,
          schemaPolicy: 'tracking',
          timeoutMs: 10000,
          credentialBindings: [],
          personActions: {
            tools: [
              {
                name,
                effect: 'write',
                definition: {
                  name,
                  inputSchema: {
                    type: 'object',
                    properties: { message: { type: 'string' } },
                    required: ['message'],
                  },
                },
              },
            ],
            credentialBindings: [],
          },
        },
        operator
      )
    );
    const { items } = ok(
      await core.call('action.search', { workspaceId, query: '', limit: 100 }, member.session)
    );
    const selected = items.find(
      (item: { key: { toolName?: string } }) => item.key.toolName === name
    );
    expect(selected).toBeDefined();
    const { key, version, bindingRevision } = selected;
    const requestId = randomUUID();
    const ask = await core.call(
      'action.call',
      { workspaceId, key, version, bindingRevision, requestId, arguments: { message: 'not sent' } },
      member.session,
      requestId
    );
    expect(ask.body.code).toBe('approval_required');
    const { threadId, turnId, approvalRequestId } = ask.body.details;
    const pending = async () =>
      ok(await core.call('thread.dashboard', { workspaceId, threadId }, member.session))
        .pendingRequests;
    const before = await pending();
    expect(before[0].approvalEffect.status).toBe('unavailable');
    expect(JSON.stringify(before)).not.toContain(stub.url);
    const decide = (decision: string) =>
      core.call(
        'approval.respond',
        { workspaceId, threadId, turnId, approvalRequestId, decision },
        member.session
      );
    expect(await decide('granted')).toMatchObject({
      status: 409,
      body: { code: 'approval_preview_unavailable' },
    });
    expect(await pending()).toHaveLength(1);
    ok(await decide('denied'));
    expect(await pending()).toHaveLength(0);
    expect(received).toEqual([]);
    expect(stub.observed).toEqual([]);
    expect(stub.observedHeaders).toEqual([]);
  } finally {
    await stub.close();
  }
}, 120_000);

it('A-MED-12: selecting another tenant and then returning does not restore an old MCP approval', async () => {
  const { dataRoot, workspaceId, member, administrator } = await seedTeam();
  await placeVaultKey(dataRoot);
  const core = await startCore({ dataRoot, mode: 'server' });
  const operator = await openOperator(core, administrator);
  const endpoint = 'https://notes.example.test/mcp';
  const { mcpId, readSet, versionDigest } = await registerTool(
    core,
    operator,
    { kind: 'server' },
    endpoint
  );
  const name = 'write_note';
  ok(
    await core.call(
      'administration.server-mcp-update-binding',
      {
        mcpId,
        expectedReadSet: readSet,
        bindingRevision: 0,
        allowedTools: [name],
        enabled: true,
        schemaPolicy: 'tracking',
        timeoutMs: 10000,
        credentialBindings: [],
        personActions: {
          tools: [
            {
              name,
              effect: 'write',
              definition: { name, inputSchema: { type: 'object', properties: {} } },
            },
          ],
          credentialBindings: [],
        },
      },
      operator
    )
  );
  const search = async () =>
    ok(
      await core.call('action.search', { workspaceId, query: '', limit: 100 }, member.session)
    ).items.find((item: { key: { serverId?: string } }) => item.key.serverId === mcpId);
  const { key, version, bindingRevision } = await search();
  const requestId = randomUUID();
  const asked = await core.call(
    'action.call',
    { workspaceId, key, version, bindingRevision, arguments: {}, requestId },
    member.session,
    requestId
  );
  expect(asked.body.code).toBe('approval_required');
  const staged = ok(
    await core.call(
      'administration.server-mcp-stage-version',
      {
        mcpId,
        displayName: 'Other tenant',
        allowedTools: [name],
        declaration: { kind: 'http', endpoint, headers: { 'X-Tenant': 'neighbour' } },
        expectedReadSet: ok(await core.call('administration.server-mcp-list', {}, operator))
          .readSet,
      },
      operator
    )
  );
  const select = async (digest: string) =>
    ok(
      await core.call(
        'administration.server-mcp-select-version',
        {
          mcpId,
          digest,
          expectedReadSet: ok(await core.call('administration.server-mcp-list', {}, operator))
            .readSet,
        },
        operator
      )
    );
  await select(staged.versionDigest);
  await select(versionDigest);
  const { threadId } = asked.body.details;
  const view = ok(await core.call('thread.dashboard', { workspaceId, threadId }, member.session));
  expect(view.pendingRequests[0].approvalEffect.status).toBe('unavailable');
  expect((await search()).bindingRevision).toBeGreaterThan(bindingRevision);
}, 120_000);

it('A-POL-119/124: a restricted Workspace name holds shared re-entry even after a gap', async () => {
  const { dataRoot, workspaceId, member, administrator } = await seedTeam();
  await placeVaultKey(dataRoot);
  let core = await startCore({ dataRoot, mode: 'server' });
  const operator = await openOperator(core, administrator);
  const { mcpId, readSet } = await registerTool(
    core,
    operator,
    { kind: 'server' },
    'https://notes.example.test/mcp'
  );
  const name = 'read_note';
  ok(
    await core.call(
      'administration.server-mcp-update-binding',
      {
        mcpId,
        expectedReadSet: readSet,
        bindingRevision: 0,
        enabled: true,
        allowedTools: [name],
        schemaPolicy: 'tracking',
        timeoutMs: 10000,
        credentialBindings: [],
        personActions: {
          tools: [
            {
              name,
              effect: 'read',
              definition: { name, inputSchema: { type: 'object', properties: {} } },
            },
          ],
          credentialBindings: [],
        },
      },
      operator
    )
  );
  const shared = async (disabled: boolean, expectedReadSet: typeof readSet) =>
    core.call(
      'catalog.shared-mcp-set-disabled',
      { workspaceId, mcpId, disabled, expectedReadSet },
      operator
    );
  const local = ok(await core.call('catalog.read', { workspaceId }, operator));
  const disabled = ok(await shared(true, local.readSet));
  await core.stop();
  await arrangePolicy(dataRoot, administrator.userId, [
    {
      id: 'restricted-local-note',
      effect: 'prohibit',
      lifetime: {
        anchor: { kind: 'workspace', owner: { kind: 'workspace', workspaceId }, id: workspaceId },
      },
      scope: {
        subjects: [{ kind: 'human', id: member.userId }],
        actions: ['action.read', 'action.execute'],
        resources: [
          {
            kind: 'action',
            workspaceId,
            sourceKind: 'mcp',
            sourceScope: 'workspace',
            sourceId: mcpId,
            memberName: name,
          },
        ],
      },
    },
  ]);
  core = await startCore({ dataRoot, mode: 'server' });
  const held = ok(await core.call('catalog.read', { workspaceId }, operator)).readSet;
  const replay = await shared(false, held);
  expect(replay.status).toBe(403);
  expect(ok(await core.call('catalog.read', { workspaceId }, operator)).revision).toBe(
    disabled.revision
  );
}, 120_000);
