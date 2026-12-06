import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { userMemoryRoot } from '../storage/fs-layout.js';
import { serializeKnowledgePageFixture } from '../test-support/knowledge-page.js';
import { createFreshMemoryApp } from '../test-support/memory-app.js';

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
