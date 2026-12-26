// openkit-test-platform: posix
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { allocateEntityId } from '@openkit/protocol';
import { expect, it, onTestFinished, vi } from 'vitest';
import { shutdownFileWorker } from '../storage/file-worker-client.js';
import { page } from '../test-support/workspace-content.js';
import { KnowledgeNotebook } from './notebook.js';
import { readNotebookOrigins } from './notebook-origins.js';
import { createDefaultScopeKnowledgeSchemaText } from './okf.js';

it('reads one revision when a writer replaces pages between groups of origins', async () => {
  const root = mkdtempSync(join(tmpdir(), 'notebook-origins-'));
  onTestFinished(async () => {
    await shutdownFileWorker();
    rmSync(root, { recursive: true, force: true });
  });
  const notebook = new KnowledgeNotebook({ repositoryPath: join(root, 'notebook.git') });
  const ownerScope = { kind: 'workspace' as const, workspaceId: allocateEntityId('ws') };
  const identity = {
    ownerScope,
    knowledgeBaseId: allocateEntityId('kb'),
    scopeSchemaText: createDefaultScopeKnowledgeSchemaText('2026-12-01T00:00:00.000Z'),
  };
  const metadata = {
    summary: 'Record notes',
    changeRequest: { requestId: 'notes', inputDigest: `sha256:${'1'.repeat(64)}` },
    producer: { kind: 'user' as const, id: allocateEntityId('usr') },
    authority: { kind: 'direct' as const, instructionReference: 'fixture:notes' },
    sourceReferences: [],
  };
  const before = allocateEntityId('tu');
  const after = allocateEntityId('tu');
  const note = (turn: string) => page('Note', 'Project log.', ownerScope, [`turn:${turn}`]);
  const paths = Array.from({ length: 32 }, (_, i) => `page-${String(i).padStart(2, '0')}.md`);
  const revision = notebook.initialize({
    files: Object.fromEntries(paths.map((path) => [path, note(before)])),
    metadata,
  });
  // Queue the write only after the pinned texts have arrived, so Git's own awaits cannot run it early.
  let write: Promise<string> | undefined;
  const read = notebook.readContentAsync.bind(notebook);
  vi.spyOn(notebook, 'readContentAsync').mockImplementationOnce(async (...args) => {
    const files = await read(...args);
    write = setImmediate().then(() =>
      notebook.prepareAndPublishSync({
        baseRevision: revision,
        changes: { 'page-29.md': null, 'page-30.md': note(after), 'extra.md': note(after) },
        metadata: {
          ...metadata,
          changeRequest: { requestId: 'more', inputDigest: `sha256:${'2'.repeat(64)}` },
        },
      })
    );
    return files;
  });
  const [first] = await readNotebookOrigins(notebook, identity, [
    { before: null, after: revision, paths },
  ]);
  const headWhenReadEnded = notebook.publishedRevision();
  const next = await write;
  expect(headWhenReadEnded).not.toBe(revision);
  expect(headWhenReadEnded).toBe(next);
  expect(first?.texts.map(({ path }) => path)).toEqual(paths);
  for (const text of first?.texts ?? []) expect(text.after?.turnIds).toEqual([before]);
  const [second] = await readNotebookOrigins(notebook, identity, [
    { before: null, after: headWhenReadEnded },
  ]);
  expect(second?.texts.find(({ path }) => path === 'page-30.md')?.after?.turnIds).toEqual([after]);
  expect(second?.texts.some(({ path }) => path === 'page-29.md')).toBe(false);
  expect(second?.texts.some(({ path }) => path === 'extra.md')).toBe(true);
});
