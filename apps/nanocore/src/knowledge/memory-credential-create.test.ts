import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { closeRetrievalServices } from '../retrieval-service.js';
import { userMemoryRoot } from '../storage/fs-layout.js';
import { createAppWithWorkspaceAuthority } from '../test-support/app.js';
import { serializeKnowledgePageFixture } from '../test-support/knowledge-page.js';
import { FIXTURE_LOCAL_USER_ID } from '../test-support/local-user.js';
import { createTestStore, disposeTestStore } from '../test-support/store.js';

function createFreshMemoryApp() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'memory-credential-create-'));
  const store = createTestStore({ dataRoot });
  const app = createAppWithWorkspaceAuthority({ dataRoot, store });
  return {
    app,
    dataRoot,
    userId: FIXTURE_LOCAL_USER_ID,
    close: async () => {
      await closeRetrievalServices();
      await disposeTestStore(dataRoot);
    },
  };
}

describe('first User Memory create', () => {
  it('holds a fresh User Memory page whose frontmatter value contains a credential form', async () => {
    const { app, dataRoot, userId, close } = createFreshMemoryApp();
    onTestFinished(close);
    const token = `${'okt_'}${'a'.repeat(12)}`;
    const content = serializeKnowledgePageFixture(
      {
        title: token,
        content: 'Ordinary prose with no credential form in the body.\n',
        createdAt: '2026-10-17T00:00:00.000Z',
        updatedAt: '2026-10-17T00:00:00.000Z',
      },
      { kind: 'user', userId }
    );
    const response = await app.request('/api/app/operations/memory.create', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-openkit-request-id': randomUUID(),
      },
      body: JSON.stringify({
        baseRevision: null,
        pageId: 'preferences',
        content,
        summary: 'First public save',
      }),
    });
    const body = (await response.json()) as { code?: string; message?: string };
    expect(response.status).toBe(409);
    expect(body.code).toBe('review_required');
    expect(JSON.stringify(body)).not.toContain(token);
    expect(existsSync(join(userMemoryRoot(dataRoot, userId), 'notebook.git'))).toBe(false);
  });
});
