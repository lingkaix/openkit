import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { revokeOpenKitAccessTokenRecord } from './auth/access-token-store.js';
import { isCanonicalUserOperationAuthorized } from './auth/operation-authorizer.js';
import { appendMemorySuppression } from './knowledge/memory-maintenance.js';
import { KnowledgeNotebook } from './knowledge/notebook.js';
import { createOperationInvocation } from './operation-composition.js';
import { userMemoryRoot } from './storage/fs-layout.js';
import { createApp } from './test-support/app.js';
import { serializeKnowledgePageFixture } from './test-support/knowledge-page.js';
import { ensureLocalUser } from './test-support/local-user.js';
import {
  createTestOperationsAdministrator,
  createTestUserClient,
} from './test-support/operations-delegation.js';
import { remoteMcpInvocation } from './test-support/remote-mcp-invocation.js';
import { createTestCoreDb, createTestStore, disposeTestStore } from './test-support/store.js';
import { createPlacementTestAccount } from './test-support/workspace-membership-location.js';

// Identity / Inbound Credentials and User Memory. The owner follows the credential even for two clients of the same issuer.
it('isolates User client Memory, refuses generic API access and follows issuer revocation', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'private-client-memory-'));
  const coreDb = createTestCoreDb(dataRoot);
  onTestFinished(() => disposeTestStore(dataRoot, coreDb));
  const operator = await createTestOperationsAdministrator(coreDb);
  const store = createTestStore({ dataRoot });
  const app = createApp({ coreDb, dataRoot, store, mode: 'server' });
  const invoke = createOperationInvocation({ coreDb, store, dataRoot, mode: 'server' });
  async function client() {
    const { userId } = createPlacementTestAccount(coreDb);
    const issued = await invoke(
      'token.create',
      {
        scope: 'user',
        forMcpClient: true,
        ownerUserId: userId,
        expiresAt: '2099-01-01T00:00:00.000Z',
      },
      { kind: 'public', actor: operator.actor }
    );
    const actor = {
      kind: 'token' as const,
      userId,
      tokenId: issued.record.tokenId,
      tokenScope: 'user' as const,
      tokenWorkspaceIds: [],
    };
    const request = (operation: string, input: object) =>
      app.request('/mcp', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${issued.token}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: remoteMcpInvocation(operation, input),
        }),
      });
    const call = async (operation: string, input: object) => {
      const reply = await request(operation, input);
      expect(reply.status).toBe(200);
      const { result } = await reply.json();
      return { failed: result.isError === true, body: JSON.parse(result.content[0].text) };
    };
    const create = (pageId: string) =>
      call('memory.create', {
        requestId: randomUUID(),
        baseRevision: null,
        pageId,
        summary: 'Save private page',
        content: serializeKnowledgePageFixture(
          {
            title: 'Private page',
            content: pageId,
            createdAt: '2026-11-16T00:00:00.000Z',
            updatedAt: '2026-11-16T00:00:00.000Z',
          },
          { kind: 'user', userId }
        ),
      });
    return { actor, call, request, create };
  }
  const first = await client();
  const second = await client();
  expect((await first.create('first-private')).failed).toBe(false);
  expect((await second.create('second-private')).failed).toBe(false);
  expect(
    (await first.call('memory.read', { pageId: 'first-private' })).body.page.content
  ).toContain('first-private');
  expect((await second.call('memory.read', { pageId: 'first-private' })).body.page).toBeNull();
  expect(
    (await second.call('memory.read', { pageId: 'first-private', userId: first.actor.userId }))
      .failed
  ).toBe(true);
  expect(
    (await second.call('memory.list', {})).body.pages.map((p: { id: string }) => p.id)
  ).toEqual(['second-private']);
  expect(
    (
      await second.call('memory.source.register', {
        kind: 'document',
        requestId: randomUUID(),
        title: 'Outside the grant',
        content: 'No intake',
      })
    ).body.status
  ).toBe(403);
  expect(isCanonicalUserOperationAuthorized(coreDb, second.actor, 'api.call')).toBe(false);
  revokeOpenKitAccessTokenRecord(coreDb, operator.token.tokenId);
  expect((await second.request('memory.list', {})).status).toBe(401);
});

// User Memory suppression belongs to the client principal even on the HTTP projection.
it('keeps client writes externally influenced and withholds suppressed Source bytes on HTTP', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'personal-client-sources-'));
  const coreDb = createTestCoreDb(dataRoot);
  onTestFinished(() => disposeTestStore(dataRoot, coreDb));
  const userId = ensureLocalUser(coreDb);
  const client = createTestUserClient(coreDb, userId);
  const app = createApp({ coreDb, dataRoot, store: createTestStore({ dataRoot }) });
  const call = async (operation: string, body: object, human = false) => {
    const response = await app.request(`/api/app/operations/${operation}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-openkit-request-id': randomUUID(),
        ...(human ? {} : { authorization: `Bearer ${client.secret}` }),
      },
      body: JSON.stringify(body),
    });
    expect(response.status).toBe(200);
    return response.json();
  };
  const { source } = await call(
    'memory.source.register',
    { kind: 'document', title: 'Cited', content: 'Suppressed document.' },
    true
  );
  const sourceId = source.id;
  const reference = `source:${sourceId}@${source.contentDigest}`;
  const pageId = 'cited';
  const content = serializeKnowledgePageFixture(
    {
      title: 'Cited page',
      content: 'External',
      sourceReferences: [reference],
      createdAt: '2026-11-16T00:00:00.000Z',
      updatedAt: '2026-11-16T00:00:00.000Z',
    },
    { kind: 'user', userId }
  );
  const root = userMemoryRoot(dataRoot, userId);
  const notebook = new KnowledgeNotebook({ repositoryPath: join(root, 'notebook.git') });
  const saved = await call('memory.create', {
    pageId,
    content,
    baseRevision: notebook.publishedRevision(),
    summary: 'Capture cited page',
  });
  expect(notebook.readRevision(saved.notebookRevision).metadata.externallyInfluenced).toBe(true);
  expect((await call('memory.source.read', { sourceId })).source.content).toBe(
    'Suppressed document.'
  );
  appendMemorySuppression(root, {
    userId,
    requestId: randomUUID(),
    pageId,
    lastRevision: saved.notebookRevision,
    digest: `sha256:${createHash('sha256').update(content).digest('hex')}`,
    actorId: userId,
    sourceFingerprints: [reference],
  });
  expect(await call('memory.source.read', { sourceId })).toEqual({ source: null });
  expect(await call('memory.source.list', {})).toEqual({ items: [] });
  expect((await call('memory.source.read', { sourceId }, true)).source.content).toBe(
    'Suppressed document.'
  );
});
