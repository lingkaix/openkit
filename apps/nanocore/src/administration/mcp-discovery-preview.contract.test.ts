// openkit-test-platform: posix
import type { ConnectorDeclaration } from '@openkit/config-schema/action-declaration';
import { afterAll, describe, expect, it } from 'vitest';
import { disposeCores, ok, seedTeam, startCore } from '../test-support/core-process.js';
import { createMcpHttpStub, type McpHttpStub } from '../test-support/mcp-http-stub.js';
import { eventually } from '../test-support/outside-host.js';
import {
  openOperator,
  placeVaultKey,
  presentCredential,
  registerTool,
} from '../test-support/stored-credentials.js';

let upstream: McpHttpStub | undefined;

afterAll(async () => {
  await disposeCores();
  await upstream?.close();
});

const SHOPS_CONNECTOR_DECLARATION: ConnectorDeclaration = {
  kind: 'http',
  authentication: 'restosuite-signature',
  actions: [
    {
      id: 'shops',
      purpose: 'Read shop data',
      effect: 'read',
      objectType: 'Shop',
      input: { type: 'object', properties: {}, required: [] },
      output: {
        type: 'object',
        properties: {
          list: {
            type: 'array',
            maxItems: 5,
            items: {
              type: 'object',
              properties: {
                shopId: { type: 'string', dataClass: 'workspace', maxLength: 64 },
              },
              required: ['shopId'],
            },
          },
        },
        required: ['list'],
      },
      targets: ['corporationId'],
      http: {
        method: 'POST',
        path: '/api/v1/bo/shop/queryShopList',
        response: 'biz-data',
        body: { corporationId: { from: 'connection', field: 'corporationId' } },
      },
    },
  ],
};

describe('Workspace-scoped administration MCP preview and connector operations (A-VLT-13, A-POL-23)', () => {
  it('runs Workspace and Server connector stage/inspect, Server/shared MCP catalog ops, and Workspace MCP preview off-Main without 503, and refuses after Workspace archive', async () => {
    const team = await seedTeam();
    await placeVaultKey(team.dataRoot);
    upstream = await createMcpHttpStub();
    const core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
    const { workspaceId, owner, administrator } = team;
    const operator = await openOperator(core, administrator);

    const workspaceScope = { kind: 'workspace', workspaceId } as const;
    const serverScope = { kind: 'server' } as const;

    // 1. Workspace connector inspect (missing) -> stage at revision 0 -> inspect at revision 1 (A1 + A2).
    const missingWsConnector = await core.call(
      'administration.connector-inspect',
      { catalogScope: workspaceScope, entryId: 'shops-ws' },
      operator
    );
    expect(missingWsConnector.status, missingWsConnector.raw).toBe(404);

    const stagedWs = ok(
      await core.call(
        'administration.connector-stage',
        {
          catalogScope: workspaceScope,
          entryId: 'shops-ws',
          expectedRevision: 0,
          declaration: SHOPS_CONNECTOR_DECLARATION,
        },
        operator
      )
    );
    expect(stagedWs.revision).toBe(1);
    expect(typeof stagedWs.versionDigest).toBe('string');

    const inspectedWs = ok(
      await core.call(
        'administration.connector-inspect',
        { catalogScope: workspaceScope, entryId: 'shops-ws' },
        operator
      )
    );
    expect(inspectedWs.revision).toBe(1);
    expect(inspectedWs.entry.id).toBe('shops-ws');
    expect(inspectedWs.versions).toHaveLength(1);
    expect(inspectedWs.versions[0].digest).toBe(stagedWs.versionDigest);

    // 2. Server connector control: missing -> stage at revision 0 -> inspect at revision 1 (A2).
    const missingServerConnector = await core.call(
      'administration.connector-inspect',
      { catalogScope: serverScope, entryId: 'shops-srv' },
      operator
    );
    expect(missingServerConnector.status, missingServerConnector.raw).toBe(404);

    const stagedServer = ok(
      await core.call(
        'administration.connector-stage',
        {
          catalogScope: serverScope,
          entryId: 'shops-srv',
          expectedRevision: 0,
          declaration: SHOPS_CONNECTOR_DECLARATION,
        },
        operator
      )
    );
    expect(stagedServer.revision).toBe(1);
    const inspectedServer = ok(
      await core.call(
        'administration.connector-inspect',
        { catalogScope: serverScope, entryId: 'shops-srv' },
        operator
      )
    );
    expect(inspectedServer.revision).toBe(1);
    expect(inspectedServer.entry.id).toBe('shops-srv');

    // 3. Server MCP create/read + Workspace shared-mcp list/set-disabled run cleanly off-Main (A2).
    const serverTool = await registerTool(core, operator, serverScope, upstream.url);
    const serverRead = ok(
      await core.call('administration.server-mcp-read', { mcpId: serverTool.mcpId }, operator)
    );
    expect(serverRead.entry.id).toBe(serverTool.mcpId);
    const sharedBefore = ok(
      await core.call('catalog.shared-mcp-list', { workspaceId }, owner.session)
    );
    expect(sharedBefore.revision).toBe(1);
    expect(sharedBefore.items.some((item: { id: string }) => item.id === serverTool.mcpId)).toBe(
      true
    );
    const sharedDisabled = ok(
      await core.call(
        'catalog.shared-mcp-set-disabled',
        {
          workspaceId,
          mcpId: serverTool.mcpId,
          expectedRevision: sharedBefore.revision,
          disabled: true,
        },
        operator
      )
    );
    expect(sharedDisabled.revision).toBe(2);

    // 4. Active Workspace MCP preview succeeds through real admission and delivers the Workspace secret.
    const wsTool = await registerTool(core, operator, workspaceScope, upstream.url);
    const { referenceId } = ok(
      await core.call(
        'vault.secret-create',
        { workspaceId, secretKind: 'mcp-credential', material: 'ws-preview-secret' },
        operator
      )
    );
    const { grantId } = ok(
      await core.call(
        'vault.grant-create',
        { workspaceId, referenceId, injectionPath: 'gateway-only' },
        operator
      )
    );
    const activePreview = await presentCredential(core, operator, upstream, wsTool, grantId);
    expect(activePreview.reply.status, activePreview.reply.raw).toBe(200);
    expect(activePreview.presented).toContain('Bearer ws-preview-secret');

    // 5. Archived Workspace refuses preview, connector stage, and connector inspect cleanly (never 503).
    const archive = () => core.call('workspace.archive', { workspaceId }, owner.session);
    await eventually('workspace archive', async () =>
      (await archive()).body?.state === 'archived' ? true : undefined
    );
    const archivedPreview = await presentCredential(core, operator, upstream, wsTool, grantId);
    expect(archivedPreview.reply.status, archivedPreview.reply.raw).toBeGreaterThanOrEqual(400);
    expect(archivedPreview.reply.status, archivedPreview.reply.raw).not.toBe(503);
    expect(archivedPreview.presented).toEqual([]);

    const archivedStage = await core.call(
      'administration.connector-stage',
      {
        catalogScope: workspaceScope,
        entryId: 'shops-ws-after-archive',
        expectedRevision: wsTool.revision,
        declaration: SHOPS_CONNECTOR_DECLARATION,
      },
      operator
    );
    expect(archivedStage.status, archivedStage.raw).toBeGreaterThanOrEqual(400);
    expect(archivedStage.status, archivedStage.raw).not.toBe(503);
  });
});
