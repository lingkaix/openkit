// openkit-test-platform: posix
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import { afterAll, beforeEach, expect, it } from 'vitest';
import { getTurnKnowledge, workspaceHistory } from '../history/work-history.js';
import { endTurn } from '../history/work-history-writes.js';
import {
  getCoreStorageClient,
  shutdownAllCoreStorageClients,
} from '../storage/core-write-entry.js';
import { shutdownFileWorker } from '../storage/file-worker-client.js';
import { CORE_CALLER, EMPTY_CLOSED_THREADS } from '../storage/storage-caller.js';
import { startPrivateTurn } from '../test-support/running-turn.js';
import { page } from '../test-support/workspace-content.js';
import {
  createWorkspaceFixture,
  type WorkspaceFixture,
} from '../test-support/workspace-fixture.js';
import { type KnowledgeAsker, retrieveKnowledge } from './knowledge-retrieval.js';
import { searchedRanges } from './notebook-page-read.js';
import type { NotebookPage, NotebookPages } from './notebook-pages.js';
import { parseOkfDocument } from './okf.js';
import {
  closeRetrievalServices,
  RetrievalService,
  RetrievalServiceError,
} from './retrieval-service.js';
import {
  readTurnRetrievalTraces,
  retrievalTraceRelativePath,
  writeRetrievalTrace,
} from './retrieval-traces.js';

/* What one retrieval promises about its answer and its record, with the real Retrieval Kernel. */

const fixtures: WorkspaceFixture[] = [];
let fixture: WorkspaceFixture;
let userId: string;

beforeEach(async () => {
  userId = allocateEntityId('usr');
  fixture = await createWorkspaceFixture([userId]);
  fixtures.push(fixture);
  mkdirSync(workspaceRoot(), { recursive: true });
});

afterAll(async () => {
  await closeRetrievalServices();
  await shutdownAllCoreStorageClients();
  await shutdownFileWorker();
  for (const used of fixtures) await used.close();
});

const workspaceRoot = () => join(fixture.dataRoot, 'workspaces', fixture.workspaceId);

/** A notebook of open pages that all say the same. */
function notebookOf(
  count: number,
  text = 'The ferry leaves at nine.',
  identity?: { readonly knowledgeBaseId: string; readonly revision: string }
): NotebookPages {
  const { workspaceId } = fixture;
  const knowledgeBaseId = identity?.knowledgeBaseId ?? allocateEntityId('kb');
  const pages = new Map<string, NotebookPage>();
  for (let index = 0; index < count; index++) {
    const id = `page-${index}`;
    const content = page(`Page ${index}`, text, {
      kind: 'workspace',
      workspaceId,
    });
    const document = parseOkfDocument({ path: `${id}.md`, content }).document;
    pages.set(id, {
      id,
      content,
      contentDigest: `sha256:${sha256Hex(content)}`,
      document,
      sensitivity: 'normal',
      sourceReferences: [],
      isOpen: true,
      isSensitive: false,
      textRanges: document
        ? searchedRanges(content, document.body)
        : [{ start: 0, end: Buffer.byteLength(content) }],
      conformance: 'scope-schema-valid',
      validationErrors: [],
    });
  }
  const notebook = {
    ownerRoot: workspaceRoot(),
    ownerScope: { kind: 'workspace', workspaceId },
    revision: identity?.revision ?? 'a'.repeat(64),
    knowledgeBaseId,
    pageScopeId: `page/workspace/${workspaceId}/${knowledgeBaseId}`,
    metadata: { externallyInfluenced: false },
    pages,
    overview: null,
    sources: new Map(),
    exclusionOf: async () => null,
    refresh: async () => notebook,
  } as unknown as NotebookPages;
  return notebook;
}

/** Someone who asks for the work of one running Turn. */
async function asker() {
  const { dataRoot, workspaceId } = fixture;
  const scope = workspaceHistory(dataRoot, workspaceId, {
    kind: 'user',
    userId,
    isDeploymentAdministrator: false,
    closed: EMPTY_CLOSED_THREADS,
  });
  const turn = await startPrivateTurn(scope, userId);
  return {
    scope,
    actor: { kind: 'user', id: userId },
    serverId: 'dep_test',
    caller: 'assistant',
    work: { threadId: turn.threadId, turnId: turn.id },
    toModel: true,
    assertCurrent: async () => undefined,
  } satisfies KnowledgeAsker;
}

const indexes = () => join(workspaceRoot(), 'indexes', 'retrieval');

it('answers only when it saw every page that matches', async () => {
  const all = await retrieveKnowledge(await asker(), { query: 'ferry' }, notebookOf(1000));
  expect(all.selected.length + all.excluded.length).toBe(1000);
  const from = await asker();
  await expect(retrieveKnowledge(from, { query: 'ferry' }, notebookOf(1001))).rejects.toMatchObject(
    { code: 'knowledge_retrieval_failed', status: 409 }
  );
  expect(existsSync(join(workspaceRoot(), 'threads', from.work.threadId))).toBe(false);
}, 60_000);

/** JSON with the members of every object in order, written here so that it cannot follow the code. */
const ordered = (value: unknown): string =>
  Array.isArray(value)
    ? `[${value.map(ordered).join(',')}]`
    : value && typeof value === 'object'
      ? `{${Object.entries(value)
          .sort(([left], [right]) => (left < right ? -1 : 1))
          .map(([name, member]) => `${JSON.stringify(name)}:${ordered(member)}`)
          .join(',')}}`
      : JSON.stringify(value);

it('keeps the digest of the request as retained records have it, and never changes a record', async () => {
  const query = 'ferry';
  const { retrievalTraceRef, ...found } = await retrieveKnowledge(
    await asker(),
    { query, types: ['KnowledgePage'], limit: 2 },
    notebookOf(3)
  );
  const { queryContext, sourceScope, caller, retrievalParameters } = found;
  expect(retrievalParameters).toEqual({
    types: ['KnowledgePage'],
    limit: 2,
    pinnedReferences: [],
    states: ['active'],
    sourceScope: 'workspace',
  });
  const request = {
    query,
    types: ['KnowledgePage'],
    limit: 2,
    pinnedReferences: [],
    states: ['active'],
    sourceScope: 'workspace',
  };
  const digest = createHash('sha256')
    .update(ordered({ queryContext, sourceScope, caller, request }))
    .digest('hex');
  expect(found.requestDigest).toBe(`sha256:${digest}`);
  if (!retrievalTraceRef) throw new Error('The retrieval of a Turn has a record.');
  const path = join(workspaceRoot(), retrievalTraceRelativePath(retrievalTraceRef));
  const stored = readFileSync(path, 'utf8');
  const { schemaVersion: _version, ...trace } = JSON.parse(stored);
  expect(trace).toMatchObject({ requestDigest: found.requestDigest, retrievalParameters });

  await expect(
    writeRetrievalTrace(fixture.dataRoot, { ...trace, createdAt: new Date(0).toISOString() })
  ).rejects.toMatchObject({ code: 'conflict' });
  expect(readFileSync(path, 'utf8')).toBe(stored);
});

/** What a Turn is known to have been given, and the traces that prove it. */
async function givenTo({ scope, work }: Awaited<ReturnType<typeof asker>>) {
  const { dataRoot, workspaceId } = fixture;
  const { traces } = await getTurnKnowledge(scope, work.turnId);
  if (!traces) throw new Error('A new Turn knows what it was given.');
  return {
    named: traces,
    read: await readTurnRetrievalTraces(dataRoot, workspaceId, work.threadId, work.turnId, traces),
  };
}

it('names each trace on its Turn with the digest of its file, also when many come at once', async () => {
  const from = await asker();
  expect(await givenTo(from)).toEqual({ named: [], read: [] });
  const notebook = notebookOf(3);
  const found = await Promise.all(
    Array.from({ length: 6 }, () => retrieveKnowledge(from, { query: 'ferry' }, notebook))
  );
  const references = found.map(({ retrievalTraceRef }) => retrievalTraceRef!);
  const { named, read } = await givenTo(from);
  expect(named.map(({ id }) => id).sort()).toEqual(references.map((ref) => ref.objectId).sort());
  for (const reference of references) {
    const bytes = readFileSync(join(workspaceRoot(), retrievalTraceRelativePath(reference)));
    expect(named).toContainEqual({
      id: reference.objectId,
      contentDigest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
    });
  }
  expect(read.map(({ selected }) => selected.length)).toEqual([3, 3, 3, 3, 3, 3]);
});

it('gives nothing that the Turn does not name, and a file without a name was never given', async () => {
  const from = await asker();
  const first = await retrieveKnowledge(from, { query: 'ferry' }, notebookOf(1));
  const { named, read } = await givenTo(from);
  // As when Core stops after the file is stored and before the Turn names it.
  const { reference } = await writeRetrievalTrace(fixture.dataRoot, {
    ...read[0]!,
    traceId: allocateEntityId('krt'),
  });
  expect(existsSync(join(workspaceRoot(), retrievalTraceRelativePath(reference)))).toBe(true);
  expect(await givenTo(from)).toEqual({ named, read });
  expect(named.map(({ id }) => id)).toEqual([first.retrievalTraceRef?.objectId]);

  // The Turn can name nothing any more, so the search gives nothing.
  await endTurn({ ...from.scope, caller: CORE_CALLER }, from.work.turnId, { outcome: 'completed' });
  await expect(retrieveKnowledge(from, { query: 'ferry' }, notebookOf(1))).rejects.toMatchObject({
    code: 'conflict',
  });
  expect((await givenTo(from)).named).toEqual(named);
});

it('finds a page that is too long for one message to the Kernel, and leaves no copy of it', async () => {
  const long = `${'Überfahrt 🚢 im Winter.\n'.repeat(3000)}The ferry leaves at nine.`;
  const found = await retrieveKnowledge(await asker(), { query: 'ferry' }, notebookOf(2, long));
  expect(found.selected).toHaveLength(2);
  const left = readdirSync(indexes(), { recursive: true, encoding: 'utf8' });
  expect(left.filter((path) => /[a-f0-9]{64}$/.test(path) && path.includes('transport'))).toEqual(
    []
  );
});

it('keeps a committed generation when the publication reply is lost', async () => {
  const notebook = notebookOf(1);
  const original = RetrievalService.prototype.publish;
  let committed: string | undefined;
  let publishes = 0;
  RetrievalService.prototype.publish = async function (view, expected, signal) {
    const generation = await original.call(this, view, expected, signal);
    publishes += 1;
    if (publishes === 1) {
      committed = generation;
      throw new RetrievalServiceError('unavailable', true);
    }
    return generation;
  };
  try {
    const found = await retrieveKnowledge(await asker(), { query: 'ferry' }, notebook);
    expect(found.selected).toHaveLength(1);
    expect(publishes).toBe(1);
    const current = readdirSync(indexes())
      .map((name) => join(indexes(), name, 'CURRENT'))
      .find((path) => existsSync(path));
    expect(current).toBeDefined();
    expect(readFileSync(current!, 'utf8').trim()).toBe(committed);
  } finally {
    RetrievalService.prototype.publish = original;
  }
});

it('publishes the current pages when a failed publication left an earlier index', async () => {
  const first = notebookOf(1);
  expect((await retrieveKnowledge(await asker(), { query: 'ferry' }, first)).selected).toHaveLength(
    1
  );
  const original = RetrievalService.prototype.publish;
  let publishes = 0;
  RetrievalService.prototype.publish = async function (view, expected, signal) {
    publishes += 1;
    if (publishes === 1) throw new RetrievalServiceError('unavailable', true);
    return original.call(this, view, expected, signal);
  };
  try {
    const found = await retrieveKnowledge(
      await asker(),
      { query: 'ferry' },
      notebookOf(2, 'The ferry leaves at nine.', {
        knowledgeBaseId: first.knowledgeBaseId,
        revision: 'b'.repeat(64),
      })
    );
    expect(found.selected).toHaveLength(2);
    expect(publishes).toBeGreaterThan(1);
  } finally {
    RetrievalService.prototype.publish = original;
  }
});

it('publishes the edited page when a failed publication left an earlier index', async () => {
  const first = notebookOf(1);
  expect((await retrieveKnowledge(await asker(), { query: 'ferry' }, first)).selected).toHaveLength(
    1
  );
  const original = RetrievalService.prototype.publish;
  let publishes = 0;
  RetrievalService.prototype.publish = async function (view, expected, signal) {
    publishes += 1;
    if (publishes === 1) throw new RetrievalServiceError('unavailable', true);
    return original.call(this, view, expected, signal);
  };
  try {
    const edited = notebookOf(1, 'The ferry leaves at ten.', {
      knowledgeBaseId: first.knowledgeBaseId,
      revision: 'b'.repeat(64),
    });
    const found = await retrieveKnowledge(await asker(), { query: 'ferry' }, edited);
    expect(found.selected).toHaveLength(1);
    expect(found.selected[0]?.contentDigest).toBe(edited.pages.get('page-0')?.contentDigest);
    expect(publishes).toBeGreaterThan(1);
  } finally {
    RetrievalService.prototype.publish = original;
  }
});

it('keeps a good index when the question is cancelled during the search', async () => {
  const notebook = notebookOf(1);
  expect(
    (await retrieveKnowledge(await asker(), { query: 'ferry' }, notebook)).selected
  ).toHaveLength(1);
  const current = readdirSync(indexes())
    .map((name) => join(indexes(), name, 'CURRENT'))
    .find((path) => existsSync(path));
  expect(current).toBeDefined();
  const before = readFileSync(current!, 'utf8');
  const original = RetrievalService.prototype.search;
  const controller = new AbortController();
  RetrievalService.prototype.search = async function (request, signal) {
    controller.abort();
    return original.call(this, request, signal ?? controller.signal);
  };
  try {
    const cancelled = await asker();
    await expect(
      retrieveKnowledge(
        { ...cancelled, scope: { ...cancelled.scope, signal: controller.signal } },
        { query: 'ferry' },
        notebook
      )
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(existsSync(current!)).toBe(true);
    expect(readFileSync(current!, 'utf8')).toBe(before);
  } finally {
    RetrievalService.prototype.search = original;
  }
});

it('waits with its index while the Workspace is frozen, as it is for a backup', async () => {
  const notebook = notebookOf(1);
  const from = await asker();
  const searches: ReturnType<typeof retrieveKnowledge>[] = [];
  await getCoreStorageClient(fixture.dataRoot).withWorkspaceFreeze(
    fixture.workspaceId,
    async () => {
      searches.push(retrieveKnowledge(from, { query: 'ferry' }, notebook));
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(existsSync(indexes())).toBe(false);
    }
  );
  expect((await searches[0]!).selected).toHaveLength(1);
});

it('refuses an index that disagrees with the pages', async () => {
  const notebook = notebookOf(1);
  const [first] = notebook.pages.values();
  // The search sees the listed page, and the check of its answer finds other bytes for it.
  const pages = new Map(notebook.pages);
  pages.get = () => first && { ...first, contentDigest: `sha256:${'0'.repeat(64)}` };
  await expect(
    retrieveKnowledge(await asker(), { query: 'ferry' }, { ...notebook, pages })
  ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
});
