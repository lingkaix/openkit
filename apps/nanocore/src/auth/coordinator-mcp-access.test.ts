import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCoreClient } from '@openkit/core-client';
import { expect, it, onTestFinished } from 'vitest';
import { listServerAuditEvents } from '../audit-events.js';
import { createApp, createLoopbackAppFetch } from '../test-support/app.js';
import { createTestOperationsAdministrator } from '../test-support/operations-delegation.js';
import { createTestCoreDb, createTestStore, disposeTestStore } from '../test-support/store.js';
import { createPlacementTestAccount } from '../test-support/workspace-membership-location.js';

// Identity / Inbound Credentials. A coordinator is an integration for the selected User.
it('attributes remote product work to the coordinator while denying it deployment administration', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'coordinator-authority-'));
  const coreDb = createTestCoreDb(dataRoot);
  onTestFinished(() => disposeTestStore(dataRoot, coreDb));
  const operator = await createTestOperationsAdministrator(coreDb);
  const owner = createPlacementTestAccount(coreDb);
  const app = createApp({ mode: 'server', coreDb, dataRoot, store: createTestStore({ dataRoot }) });
  const baseUrl = 'http://127.0.0.1';
  const send = createLoopbackAppFetch(app);
  const client = createCoreClient({
    baseUrl,
    fetch: send,
    headers: { authorization: 'Bearer ' + operator.token.secret },
  });
  const issued = await client.operations['token.create']({
    scope: 'user',
    forMcpClient: true,
    ownerUserId: owner.userId,
    expiresAt: '2099-01-01T00:00:00.000Z',
  });
  const remote = async (name: string, operation: string, input: object) => {
    const reply = await send(baseUrl + '/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: 'Bearer ' + issued.token,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: { operation, input } },
      }),
    });
    expect(reply.status).toBe(200);
    const { result } = await reply.json();
    return { failed: result.isError === true, body: JSON.parse(result.content[0].text) };
  };
  expect(issued.record).toMatchObject({ ownerUserId: owner.userId, scope: 'user' });
  const created = await remote('openkit_call', 'workspace.create', {
    name: 'Weekly reports',
    requestId: randomUUID(),
  });
  expect(created.failed, created.body.code).toBe(false);
  const read = await remote('openkit_read', 'workspace.read', { workspaceId: created.body.id });
  expect(read.body.name).toBe('Weekly reports');
  expect(
    listServerAuditEvents(coreDb).some(
      (event) =>
        event.action === 'remote-mcp.request' &&
        event.resource === 'operation:workspace.read' &&
        event.outcome === 'succeeded' &&
        event.actor?.kind === 'integration' &&
        event.actor.id === issued.record.tokenId &&
        event.actor.responsibleUserId === owner.userId
    )
  ).toBe(true);
  const denied = await remote('openkit_read', 'diagnostics.app', {});
  expect(denied.failed).toBe(true);
  expect(denied.body.status).toBe(403);
});
