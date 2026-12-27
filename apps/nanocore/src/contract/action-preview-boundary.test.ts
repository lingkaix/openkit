// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, expect, it } from 'vitest';
import { disposeCores, ok, seedTeam, startCore } from '../test-support/core-process.js';
import { createMcpHttpStub } from '../test-support/mcp-http-stub.js';
import { openOperator, placeVaultKey } from '../test-support/stored-credentials.js';

afterAll(async () => {
  await disposeCores();
});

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
    const { revision } = ok(await core.call('catalog.read', { workspaceId }, operator));
    const created = ok(
      await core.call(
        'catalog.mcp-create',
        {
          workspaceId,
          id: 'notes',
          displayName: 'Notes',
          allowedTools: [],
          declaration: { kind: 'http', endpoint: stub.url },
          expectedRevision: revision,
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
          expectedRevision: created.revision,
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
  } finally {
    await stub.close();
  }
}, 120_000);
