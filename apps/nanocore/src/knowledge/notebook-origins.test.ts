// openkit-test-platform: posix
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { allocateEntityId, KnowledgeContentReferenceSchema } from '@openkit/protocol';
import { expect, it, onTestFinished, vi } from 'vitest';
import { shutdownFileWorker } from '../storage/file-worker-client.js';
import { page } from '../test-support/workspace-content.js';
import { KnowledgeNotebook } from './notebook.js';
import { readNotebookOrigins } from './notebook-origins.js';
import { createDefaultScopeKnowledgeSchemaText } from './okf.js';
import { serializeSourcePointer } from './source-pointers.js';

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

it('batches multi-comparison content loads on one revision into a single Git read and stops on abort', async () => {
  const root = mkdtempSync(join(tmpdir(), 'notebook-origins-batch-'));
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
  const turnA = allocateEntityId('tu');
  const turnB = allocateEntityId('tu');
  const paths = Array.from({ length: 40 }, (_, i) => `page-${String(i).padStart(2, '0')}.md`);
  const revision = notebook.initialize({
    files: Object.fromEntries(
      paths.map((path, index) => [
        path,
        page(`Note ${index}`, 'Body text.', ownerScope, [`turn:${index < 20 ? turnA : turnB}`]),
      ])
    ),
    metadata: {
      summary: 'Seed batch origins',
      changeRequest: { requestId: 'batch', inputDigest: `sha256:${'2'.repeat(64)}` },
      producer: { kind: 'user', id: allocateEntityId('usr') },
      authority: { kind: 'direct', instructionReference: 'fixture:batch' },
      sourceReferences: [],
    },
  });

  const readSpy = vi.spyOn(notebook, 'readContentAsync');
  const comparisons = paths.map((path) => ({ before: null, after: revision, paths: [path] }));
  const result = await readNotebookOrigins(notebook, identity, comparisons);
  expect(result).toHaveLength(40);
  expect(result[0]?.texts[0]?.after?.turnIds).toEqual([turnA]);
  expect(result[39]?.texts[0]?.after?.turnIds).toEqual([turnB]);
  // All 40 comparisons target the same revision, so content must be loaded in one batch rather than 40 calls.
  expect(readSpy).toHaveBeenCalledTimes(1);
  readSpy.mockRestore();

  // An aborted signal stops readNotebookOrigins mid-batch without processing remaining comparisons.
  const controller = new AbortController();
  const originalRead = KnowledgeNotebook.prototype.readContentAsync;
  const abortSpy = vi
    .spyOn(notebook, 'readContentAsync')
    .mockImplementationOnce(async (...args) => {
      const files = await originalRead.apply(notebook, args);
      controller.abort(new Error('cancelled-origins-batch'));
      return files;
    });
  await expect(
    readNotebookOrigins(notebook, identity, comparisons, { signal: controller.signal })
  ).rejects.toThrow('cancelled-origins-batch');
  expect(abortSpy).toHaveBeenCalledTimes(1);
});

it('batches distinct registered Source pointer reads across pages and preserves transitive references', async () => {
  const root = mkdtempSync(join(tmpdir(), 'notebook-origins-sources-batch-'));
  onTestFinished(async () => {
    await shutdownFileWorker();
    rmSync(root, { recursive: true, force: true });
  });
  const notebook = new KnowledgeNotebook({ repositoryPath: join(root, 'notebook.git') });
  const workspaceId = allocateEntityId('ws');
  const knowledgeBaseId = allocateEntityId('kb');
  const ownerScope = { kind: 'workspace' as const, workspaceId };
  const scopeSchemaText = createDefaultScopeKnowledgeSchemaText('2026-12-01T00:00:00.000Z');
  const identity = { ownerScope, knowledgeBaseId, scopeSchemaText };
  const now = '2026-12-01T00:00:00.000Z';

  const files: Record<string, string> = {};
  const sourcePointers: Record<string, string> = {};
  const paths: string[] = [];
  const expectedThreadByPath = new Map<string, string>();
  for (let i = 0; i < 120; i++) {
    const sourceId = allocateEntityId('ks');
    const threadId = allocateEntityId('th');
    const raw = `Private source body ${i}`;
    const contentDigest = `sha256:${createHash('sha256').update(raw, 'utf8').digest('hex')}`;
    sourcePointers[sourceId] = serializeSourcePointer({
      ownerScope,
      knowledgeBaseId,
      scopeSchemaText,
      source: {
        id: sourceId,
        kind: 'transcript',
        title: `Source ${i}`,
        uri: null,
        contentDigest,
        originatingThreadId: threadId,
        originatingTurnId: null,
        originatingFileId: null,
        capturedAt: now,
        createdAt: now,
        updatedAt: now,
      },
      fields: {
        uri: null,
        capturedAt: now,
        originatingThreadId: threadId,
        originatingTurnId: null,
        originatingFileId: null,
        contentRef: KnowledgeContentReferenceSchema.parse({
          knowledgeBaseId,
          contentDigest,
          range: null,
          availability: 'available',
          locator: { ownerScope, mount: 'managed', path: `sources/${sourceId}.txt` },
        }),
        byteLength: Buffer.byteLength(raw, 'utf8'),
        mediaType: 'text/plain',
        sourceKind: 'transcript',
        captureChannel: 'knowledge.source.register',
      },
    });
    const path = `page-${String(i).padStart(3, '0')}.md`;
    paths.push(path);
    expectedThreadByPath.set(path, threadId);
    files[path] = page(`Note ${i}`, `Cites distinct source ${i}.`, ownerScope, [
      `source:${sourceId}@${contentDigest}`,
    ]);
  }
  // Add one transitive page citing page-000 (which itself cites a registered Source pointer).
  const pageScopeId = `workspace/${workspaceId}/${knowledgeBaseId}`;
  files['transitive.md'] = page('Transitive', 'Cites page-000.', ownerScope, [
    `openkit:page/${pageScopeId}/page-000`,
  ]);
  expectedThreadByPath.set('transitive.md', expectedThreadByPath.get('page-000.md')!);
  const revision = notebook.initialize({
    files,
    sourcePointers,
    scopeSchemaText,
    metadata: {
      summary: 'Seed 120 distinct registered source pointers',
      changeRequest: { requestId: 'src-batch', inputDigest: `sha256:${'3'.repeat(64)}` },
      producer: { kind: 'user', id: allocateEntityId('usr') },
      authority: { kind: 'direct', instructionReference: 'fixture:src-batch' },
      sourceReferences: [],
    },
  });

  const readSpy = vi.spyOn(notebook, 'readContentAsync');
  const [answer] = await readNotebookOrigins(notebook, identity, [
    { before: null, after: revision, paths: [...paths, 'transitive.md'] },
  ]);
  expect(answer?.texts).toHaveLength(121);
  for (const text of answer?.texts ?? []) {
    expect(text.after?.threadIds).toEqual([expectedThreadByPath.get(text.path)!]);
  }
  // One batched page read + one batched read for all 120 registered Source pointers (never 120 calls).
  expect(readSpy.mock.calls.length).toBeLessThanOrEqual(2);
  readSpy.mockRestore();

  // When pages and sources are prepared together (as in app.search), readNotebookOrigins performs
  // zero additional ls-tree or cat-file reads for the 120 distinct registered Source pointers.
  const prepared = await notebook.withPreparedReadsAsync([revision], { sources: true });
  const gitSpy = vi.spyOn(
    prepared as unknown as { gitBytesAsync: (...args: unknown[]) => Promise<Buffer> },
    'gitBytesAsync'
  );
  const [preparedAnswer] = await readNotebookOrigins(prepared, identity, [
    { before: null, after: revision, paths: [...paths, 'transitive.md'] },
  ]);
  expect(preparedAnswer?.texts).toHaveLength(121);
  for (const text of preparedAnswer?.texts ?? []) {
    expect(text.after?.threadIds).toEqual([expectedThreadByPath.get(text.path)!]);
  }
  const gitSubcommands = gitSpy.mock.calls.map(([args]) => (args as readonly string[])[0]);
  expect(gitSubcommands).not.toContain('ls-tree');
  expect(gitSubcommands).not.toContain('cat-file');
  gitSpy.mockRestore();
});
