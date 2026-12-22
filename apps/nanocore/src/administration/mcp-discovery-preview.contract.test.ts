// openkit-test-platform: posix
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

describe('Workspace-scoped administration MCP preview and connector inspection (A-VLT-13, A-POL-23)', () => {
  it('loads Workspace authority off-Main for administration.mcp-discovery-preview and administration.connector-inspect without 503, and refuses once the Workspace is archived', async () => {
    const team = await seedTeam();
    await placeVaultKey(team.dataRoot);
    upstream = await createMcpHttpStub();
    const core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
    const { workspaceId, owner, administrator } = team;
    const operator = await openOperator(core, administrator);

    const owned = { kind: 'workspace', workspaceId } as const;
    const tool = await registerTool(core, operator, owned, upstream.url);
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

    // Active Workspace: administration.mcp-discovery-preview succeeds through real admission and delivers the Workspace secret.
    const activePreview = await presentCredential(core, operator, upstream, tool, grantId);
    expect(activePreview.reply.status, activePreview.reply.raw).toBe(200);
    expect(activePreview.presented).toContain('Bearer ws-preview-secret');

    // Active Workspace: administration.connector-inspect loads Workspace authority off-Main and answers 404 (not 503).
    const missingConnector = await core.call(
      'administration.connector-inspect',
      { catalogScope: owned, entryId: 'missing-connector' },
      operator
    );
    expect(missingConnector.status, missingConnector.raw).toBe(404);

    // Archived Workspace: preview refuses cleanly (never 503 authority_snapshot_unavailable) and delivers no secret.
    const archive = () => core.call('workspace.archive', { workspaceId }, owner.session);
    await eventually('workspace archive', async () =>
      (await archive()).body?.state === 'archived' ? true : undefined
    );
    const archivedPreview = await presentCredential(core, operator, upstream, tool, grantId);
    expect(archivedPreview.reply.status, archivedPreview.reply.raw).toBeGreaterThanOrEqual(400);
    expect(archivedPreview.reply.status, archivedPreview.reply.raw).not.toBe(503);
    expect(archivedPreview.presented).toEqual([]);
  });
});
