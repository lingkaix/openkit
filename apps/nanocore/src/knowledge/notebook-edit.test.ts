// openkit-test-platform: posix
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { allocateEntityId } from '@openkit/protocol';
import { afterAll, expect, it, onTestFinished } from 'vitest';
import { shutdownFileWorker } from '../storage/file-worker-client.js';
import { page } from '../test-support/workspace-content.js';
import { KnowledgeNotebook } from './notebook.js';
import {
  attributeNotebookPages,
  checkNotebookEdit,
  extractPageSourceRefs,
  pageScopeOf,
  validateNotebookOffMain,
} from './notebook-edit.js';
import {
  validateNotebookCandidate,
  validateNotebookCandidateAsync,
} from './notebook-validation.js';
import { attributedNotebookPageBytes, createDefaultScopeKnowledgeSchemaText } from './okf.js';

afterAll(async () => shutdownFileWorker());

const ownerScope = { kind: 'workspace' as const, workspaceId: allocateEntityId('ws') };
const editActor = { kind: 'user' as const, id: allocateEntityId('usr') };
const notebook = {
  ownerScope,
  knowledgeBaseId: allocateEntityId('kb'),
  scopeSchemaText: createDefaultScopeKnowledgeSchemaText('2026-12-01T00:00:00.000Z'),
  baseFiles: { 'index.md': '---\nokf_version: "0.3"\n---\n# Notebook\n' },
  sources: new Map(),
  reviewState: 'user-authored' as const,
  readableWork: null,
};
const note = (body: string, refs: string[] = []) => page('Note', body, ownerScope, refs);
const check = (changes: Record<string, string | null>) =>
  checkNotebookEdit({ ...notebook, changes, editActor });

it('extracts the same references as parsing the exact output of attribution and restore', async () => {
  const reference = `turn:${allocateEntityId('tu')}`;
  const previousContent = note('Kept', [reference]);
  const pages = [
    { path: 'edited.md', content: note('Changed', [reference]), previousContent: null },
    { path: 'same.md', content: previousContent, previousContent },
    {
      path: 'metadata.md',
      content: previousContent.replace('human:fixture', 'human:other'),
      previousContent,
    },
    { path: 'index.md', content: notebook.baseFiles['index.md'], previousContent: null },
  ];
  const attributed = await attributeNotebookPages({
    ownerScope,
    reviewState: 'user-authored',
    editActor,
    pages,
  });
  const restored = await attributeNotebookPages({ ownerScope, reviewState: 'delegated', pages });
  for (const { path, content } of pages) {
    for (const result of [attributed, restored]) {
      const entry = result.get(path);
      if (!entry || 'refused' in entry) throw new Error('Missing page attribution.');
      expect(entry.references).toEqual(extractPageSourceRefs(path, entry.content));
    }
    expect(restored.get(path)).toMatchObject({
      content: attributedNotebookPageBytes(path, content, ownerScope, 'delegated'),
    });
  }
  expect(attributed.get('metadata.md')).toEqual({
    content: previousContent,
    references: [reference],
  });
  expect(attributed.get('same.md')).toEqual({ content: previousContent, references: [reference] });
});

it('admits exactly the work cited by the attributed bytes of the edit', async () => {
  const turnId = allocateEntityId('tu');
  const reference = `turn:${turnId}`;
  const requested: string[] = [];
  const changes = {
    'first.md': note('First', [reference]),
    'second.md': note('Second', [reference]),
  };
  const edit = await checkNotebookEdit({
    ...notebook,
    editActor,
    changes,
    readableWork: async (turnIds, itemIds) => {
      requested.push(...turnIds);
      return { turnIds, itemIds };
    },
  });
  expect(requested).toEqual([turnId]);
  expect(edit.sourceReferences).toEqual([reference]);
  for (const path of Object.keys(changes)) {
    const content = edit.changes[path]!;
    expect(content).toContain(`human:${editActor.id}`);
    expect(extractPageSourceRefs(path, content)).toEqual([reference]);
  }
});

it('keeps the first refusal in edit order when a Source is unavailable', async () => {
  const source = { '@sources/missing.md': 'unavailable' };
  const malformed = { 'bad.md': 'missing frontmatter' };
  await expect(check({ ...malformed, ...source })).rejects.toMatchObject({
    code: 'invalid_request',
    diagnostics: ['okf.missing_frontmatter'],
  });
  await expect(check({ ...source, ...malformed })).rejects.toMatchObject({
    status: 403,
    code: 'workspace_access_denied',
  });
});

it('checks only changed bytes for review after notebook validation succeeds', async () => {
  const pattern = `okt_${'d'.repeat(12)}`;
  const content = note(pattern);
  await expect(check({ 'entry.md': content })).rejects.toMatchObject({ code: 'review_required' });
  await expect(
    check({ 'entry.md': note(`${pattern} [Missing](absent.md)`) })
  ).rejects.toMatchObject({
    code: 'invalid_request',
    diagnostics: expect.arrayContaining(['notebook.unresolved_page_link']),
  });
  const baseFiles = { ...notebook.baseFiles, 'prior.md': content };
  const edit = await checkNotebookEdit({
    ...notebook,
    editActor,
    baseFiles,
    changes: { 'prior.md': content, 'added.md': note('New') },
  });
  expect(edit.changes['prior.md']).toBe(content);
});

it('refuses the edit if the worker exits during attribution and stamps the next edit', async () => {
  await shutdownFileWorker();
  const changes = { 'entry.md': note('Write once.') };
  const interrupted = check(changes);
  await Promise.all([
    expect(interrupted).rejects.toMatchObject({ code: 'io_error' }),
    shutdownFileWorker(),
  ]);
  const next = await check(changes);
  expect(next.changes['entry.md']).toContain(`human:${editActor.id}`);
});

it('reports the same ordered validation errors across several groups of pages', async () => {
  const input = {
    ownerScope,
    scopeSchemaText: notebook.scopeSchemaText,
    pageScopeId: pageScopeOf(ownerScope, notebook.knowledgeBaseId),
    registeredSources: new Map<string, string>(),
    resolvedReferences: new Map<string, ReadonlySet<string>>(),
  };
  const entries = Array.from({ length: 35 }, (_, i) => [
    `report-${String(34 - i).padStart(2, '0')}.md`,
    i === 17 ? 'missing frontmatter' : note(i % 16 === 0 ? '[Missing](absent.md)' : 'No links.'),
  ]);
  const candidateFiles = { ...notebook.baseFiles, ...Object.fromEntries(entries) };
  const expected = validateNotebookCandidate({
    ...input,
    base: { files: notebook.baseFiles },
    candidate: { files: candidateFiles },
  });
  expect(expected.errors.map(({ pageId, code }) => [pageId, code])).toEqual([
    ['report-02', 'notebook.unresolved_page_link'],
    ['report-17', 'notebook.invalid_document'],
    ['report-18', 'notebook.unresolved_page_link'],
    ['report-34', 'notebook.unresolved_page_link'],
  ]);
  const actual = await validateNotebookOffMain({
    ...input,
    baseFiles: notebook.baseFiles,
    candidateFiles,
  });
  expect(actual).toEqual(expected);
});

it('publishes only the checked bytes when another notebook changes during validation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'notebook-edit-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const target = new KnowledgeNotebook({ repositoryPath: join(root, 'target.git') });
  const other = new KnowledgeNotebook({ repositoryPath: join(root, 'other.git') });
  const metadata = {
    summary: 'Project notes',
    changeRequest: { requestId: 'notes', inputDigest: `sha256:${'1'.repeat(64)}` },
    producer: editActor,
    authority: { kind: 'direct' as const, instructionReference: 'fixture:notes' },
    sourceReferences: [],
  };
  const baseRevision = target.initialize({ files: notebook.baseFiles, metadata });
  const otherBase = other.initialize({ files: notebook.baseFiles, metadata });
  const changes = Object.fromEntries(
    Array.from({ length: 32 }, (_, i) => [`note-${i}.md`, note(`Version ${i}`)])
  );
  const files = { ...notebook.baseFiles, ...changes };
  const edit = {
    ...metadata,
    changeRequest: { requestId: 'write', inputDigest: `sha256:${'2'.repeat(64)}` },
  };
  const publish = setImmediate().then(() =>
    other.prepareAndPublishSync({
      baseRevision: otherBase,
      changes: { 'note-31.md': note('Other revision') },
      metadata: edit,
    })
  );
  const checked = await validateNotebookCandidateAsync({
    ownerScope,
    base: { files: notebook.baseFiles },
    candidate: { files },
    scopeSchemaText: notebook.scopeSchemaText,
    registeredSources: new Map(),
    resolvedReferences: new Map(),
  });
  const headAtEnd = other.publishedRevision();
  expect(headAtEnd).toBe(await publish);
  expect(headAtEnd).not.toBe(otherBase);
  expect(checked.errors).toEqual([]);
  const revision = target.prepareAndPublishSync({ baseRevision, changes, metadata: edit });
  expect(target.readRevision(revision).files).toEqual(files);

  // An invalid page in the final group after yielding is still caught while another notebook writes.
  const invalidFiles = {
    ...files,
    'note-31.md': note('Broken link [Missing](absent.md)'),
  };
  const secondPublish = setImmediate().then(() =>
    other.prepareAndPublishSync({
      baseRevision: headAtEnd,
      changes: { 'note-31.md': note('Another concurrent revision') },
      metadata: {
        ...metadata,
        changeRequest: { requestId: 'write-2', inputDigest: `sha256:${'3'.repeat(64)}` },
      },
    })
  );
  const invalidChecked = await validateNotebookCandidateAsync({
    ownerScope,
    base: { files: notebook.baseFiles },
    candidate: { files: invalidFiles },
    scopeSchemaText: notebook.scopeSchemaText,
    registeredSources: new Map(),
    resolvedReferences: new Map(),
  });
  expect(other.publishedRevision()).toBe(await secondPublish);
  expect(invalidChecked.errors).toContainEqual(
    expect.objectContaining({ pageId: 'note-31', code: 'notebook.unresolved_page_link' })
  );
});
