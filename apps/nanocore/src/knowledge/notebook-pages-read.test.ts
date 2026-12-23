// openkit-test-platform: posix
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { afterAll, expect, it } from 'vitest';
import { shutdownFileWorker } from '../storage/file-worker-client.js';
import { page } from '../test-support/workspace-content.js';
import { KnowledgeNotebook } from './notebook.js';
import { readStoredNotebook } from './notebook-pages.js';

afterAll(async () => {
  await shutdownFileWorker();
});

it.each([false, true] as const)(
  'keeps externallyInfluenced %s when it reads a stored notebook',
  async (externallyInfluenced) => {
    const root = mkdtempSync(join(tmpdir(), 'notebook-pages-read-'));
    try {
      const workspaceId = allocateEntityId('ws');
      const knowledgeBaseId = allocateEntityId('kb');
      const repositoryPath = join(root, 'notebook.git');
      const notebook = new KnowledgeNotebook({ repositoryPath });
      const revision = notebook.initialize({
        files: {
          'page-0.md': page('Page 0', 'The ferry leaves at nine.', {
            kind: 'workspace',
            workspaceId,
          }),
        },
        metadata: {
          summary: 'Create a stored notebook',
          changeRequest: { requestId: 'pages-read', inputDigest: `sha256:${'1'.repeat(64)}` },
          producer: { kind: 'user', id: allocateEntityId('usr') },
          authority: { kind: 'direct', instructionReference: 'fixture:pages-read' },
          sourceReferences: [],
          externallyInfluenced,
        },
      });
      const stored = await readStoredNotebook(
        {
          ownerRoot: root,
          rawRoot: join(root, 'raw'),
          ownerScope: { kind: 'workspace', workspaceId },
          notebook,
          revision,
          knowledgeBaseId,
          scopeSchemaText: '',
        },
        async () => new Map(),
        undefined
      );
      expect(stored.metadata.externallyInfluenced).toBe(externallyInfluenced);
      expect(stored.metadata).not.toHaveProperty('revision');
      expect(stored.metadata).not.toHaveProperty('entries');
      expect(stored.metadata).not.toHaveProperty('parentRevision');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
);
