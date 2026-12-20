// openkit-test-platform: posix

import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { allocateEntityId, ContentReferenceSchema } from '@openkit/protocol';
import { RetrieveKnowledgeRequestSchema } from '@openkit/protocol/retained';
import { describe, expect, it, onTestFinished } from 'vitest';
import { disableCanonicalUser } from './auth/user-lifecycle.js';
import { readDefaultKnowledgeBaseId } from './config/knowledge-base.js';
import { createRuntimeConfigManager } from './config/runtime-config.js';
import { openAssistantTimeline } from './internal-agents/assistant-timeline.js';
import {
  applyMemoryForget,
  checkMemoryForgetIntent,
  prepareMemoryForgetCommand,
} from './knowledge/memory-forget.js';
import {
  editMemoryPage,
  readMemoryPage,
  readMemoryUser,
  recordMemorySuppression,
  saveMemoryPage,
} from './knowledge/memory-lifecycle.js';
import { KnowledgeNotebook } from './knowledge/notebook.js';
import { parseOkfDocument, updateOkfFrontmatter } from './knowledge/okf.js';
import {
  readUserKnowledgeSource,
  registerUserKnowledgeSource,
} from './knowledge/scoped-knowledge-sources.js';
import { initializeScopedNotebookNative } from './knowledge/scoped-notebook-owner.js';
import { parseSourcePointer } from './knowledge/source-pointers.js';
import { readManagedSourceText } from './knowledge/source-reading.js';
import { FsStore } from './lib/store.js';
import { createPendingRequestOperationImplementations } from './pending-request-operations.js';
import {
  collectUserMemoryInventory,
  prepareAuthorizedMemoryUser,
  readAuthorizedUserMemoryPages,
} from './retrieval-knowledge-adapter.js';
import { closeRetrievalServices } from './retrieval-service.js';
import { openCoreDb, openUserDb, openWorkspaceDb } from './storage/db.js';
import {
  assertKnowledgeRetrievalTraceReadable,
  resolveWorkspaceKnowledgeRetrievalPages,
  retrieveUserMemory,
} from './storage/index-rebuild.js';
import { applyMigrations, applyScopedMigrations } from './storage/migrate.js';
import {
  publishRetrievalTrace,
  readRetrievalTrace,
  retrievalTraceRelativePath,
} from './storage/retrieval-traces.js';
import { serializeKnowledgePageFixture } from './test-support/knowledge-page.js';
import { notebookImportFixture } from './test-support/notebook-import.js';
import { createTestServerWorkStore } from './test-support/server-work-store.js';
import { createTestStore, shutdownTestStoreWorker } from './test-support/store.js';
import {
  admitTestWorkerTurn,
  continueTestWorkerThread,
} from './test-support/thread-session-report.js';
import { recordWorkspaceOwnerMembership } from './test-support/workspace-membership.js';
import { admitPlacementTestMember } from './test-support/workspace-membership-location.js';

const aliceId = 'usr_00000000-0000-7000-8000-000000000001';
const bobId = 'usr_00000000-0000-7000-8000-000000000002';
const marker = 'meridianMemoryMarker';
const foreignDeploymentId = 'dep_00000000-0000-7000-8000-000000000001';

/** Real canonical Users, private Timelines, Git notebooks and the ordinary Kernel service own all effects. */
async function fixture(imported = false, withServerWork = true) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'memory-retrieval-'));
  const coreDb = openCoreDb(dataRoot);
  applyMigrations(coreDb);
  for (const userId of [aliceId, bobId])
    coreDb.sqlite
      .prepare(
        "INSERT INTO users (id, kind, display_name, email, email_verified, created_at, updated_at) VALUES (?, 'human', 'Memory owner', ?, 0, ?, ?)"
      )
      .run(userId, [userId, 'example.invalid'].join('@'), Date.now(), Date.now());
  const store = withServerWork
    ? await createTestServerWorkStore(coreDb)
    : createTestStore({ dataRoot });
  const importedWorkspaceId = allocateEntityId('ws');
  const workspace = await (imported
    ? store.importWorkspaceSnapshot({
        workspace: {
          id: importedWorkspaceId,
          name: 'Imported Memory output context',
          kind: 'general',
          status: 'active',
          counts: { threadCount: 0, artifactCount: 0, knowledgeEntryCount: 0 },
          createdAt: '2026-10-17T00:00:00.000Z',
          updatedAt: '2026-10-17T00:00:00.000Z',
          importedFrom: {
            sourceDeploymentId: foreignDeploymentId,
            sourceWorkspaceId: allocateEntityId('ws'),
            exportCreatedAt: '2026-10-17T00:00:00.000Z',
            manifestDigest: `sha256:${'0'.repeat(64)}`,
          },
        },
        threads: [],
        turns: [],
        knowledge: [],
        itemRevisions: [],
        artifacts: [],
        turnEvents: [],
        ...notebookImportFixture({
          workspaceId: importedWorkspaceId,
          knowledge: [],
          userId: aliceId,
        }),
      })
    : store.createWorkspace('Memory search', {
        requestId: randomUUID(),
        producer: { kind: 'user', id: aliceId },
        instructionReference: 'test:memory-search',
      }));
  const workspaceId = workspace.id;
  const workspaceDb = openWorkspaceDb(dataRoot, workspaceId);
  applyScopedMigrations(workspaceDb);
  const runtimeConfigManager = createRuntimeConfigManager({ dataRoot });
  const inflightCommands = new WeakMap();
  const users = [];
  for (const userId of [aliceId, bobId]) {
    if (userId === aliceId)
      recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId: userId });
    else admitPlacementTestMember(coreDb, workspaceId, userId, new Date(Date.now()));
    const openedUserDb = openUserDb(dataRoot, userId);
    applyScopedMigrations(openedUserDb);
    openedUserDb.sqlite.close();
    const actor = { kind: 'session' as const, userId };
    const writer = {
      coreDb,
      userDb: await readMemoryUser(dataRoot, userId),
      workspaceDb,
      actor,
      store,
      runtimeConfigManager,
      inflightCommands,
    };
    const baseRevision = await initializeScopedNotebookNative(
      {
        ...writer,
        target: { kind: 'user' },
        initialization: { requestId: randomUUID(), instructionReference: 'test:memory-search' },
      },
      store
    );
    writer.userDb = await readMemoryUser(dataRoot, userId);
    const timeline = await openAssistantTimeline(store, workspaceId, userId, 'Private Assistant');
    const access = {
      coreDb,
      userDb: writer.userDb,
      store,
      requestActor: actor,
      actor: { kind: 'user' as const, id: userId },
      outputThreadId: timeline.id,
    };
    const refreshUserDb = async () => {
      const fresh = await readMemoryUser(dataRoot, userId);
      writer.userDb = fresh;
      access.userDb = fresh;
    };
    const query = () => ({
      dataRoot,
      workspaceId,
      access,
      caller: 'app-api' as const,
      query: marker,
    });
    const save = async (
      base: string,
      pageId: string,
      body: string,
      sourceReferences: string[] = []
    ) => {
      await refreshUserDb();
      const content = serializeKnowledgePageFixture(
        {
          title: 'Personal preference',
          content: body,
          sourceReferences,
          createdAt: '2026-10-17T00:00:00.000Z',
          updatedAt: '2026-10-17T00:00:00.000Z',
        },
        { kind: 'user', userId }
      );
      const saved = await saveMemoryPage(writer, {
        requestId: randomUUID(),
        baseRevision: base,
        pageId,
        content,
        summary: 'Save personal search evidence',
      });
      await refreshUserDb();
      return saved;
    };
    users.push({ writer, access, query, save, refreshUserDb, timeline, baseRevision });
  }
  onTestFinished(async () => {
    await closeRetrievalServices();
    workspaceDb.sqlite.close();
    coreDb.sqlite.close();
    await shutdownTestStoreWorker();
    rmSync(dataRoot, { recursive: true, force: true });
  });
  return {
    alice: users[0]!,
    bob: users[1]!,
    dataRoot,
    coreDb,
    store,
    workspaceId,
    workspaceRoot: join(dataRoot, 'workspaces', workspaceId),
  };
}

it('delivers only the pinned self Memory root and withholds it after suppression', async () => {
  const f = await fixture();
  const target = { ...f.alice.query(), pageIds: ['index'] };
  const overview = readAuthorizedUserMemoryPages(target);
  expect(overview.notebookRevision).toBe(f.alice.baseRevision);
  expect(overview.pages.map(({ id }) => id)).toEqual(['index']);
  expect(readAuthorizedUserMemoryPages(f.alice.query()).pages).toEqual([]);
  expect(() =>
    readAuthorizedUserMemoryPages({
      ...target,
      access: { ...target.access, outputThreadId: f.bob.timeline.id },
    })
  ).toThrow();
  const saved = await f.alice.save(f.alice.baseRevision, 'preference', 'Private preference');
  const page = readMemoryPage(f.alice.writer, 'preference')!;
  recordMemorySuppression(f.alice.writer, {
    requestId: randomUUID(),
    pageId: 'preference',
    notebookRevision: saved.notebookRevision,
    digest: page.digest,
  });
  expect(() => readAuthorizedUserMemoryPages(target)).toThrow('Memory page is unavailable.');
});

describe('governed current-self Memory search', () => {
  it('selects only self pages with exact User references and a private trace in an imported Workspace, independent of another User corpus', async () => {
    const f = await fixture(true);
    await f.store.archiveThread(f.workspaceId, f.alice.timeline.id);
    const saved = await f.alice.save(
      f.alice.baseRevision,
      'preferences',
      `${marker} ALICE_PRIVATE_BODY`
    );
    const first = await retrieveUserMemory(f.alice.query());
    await f.bob.save(f.bob.baseRevision, 'preferences', `${marker} BOB_PRIVATE_BODY ${marker}`);
    const result = await retrieveUserMemory(f.alice.query());
    expect(f.store.getThread(f.workspaceId, f.alice.timeline.id).status).toBe('archived');
    const page = readMemoryPage(f.alice.writer, 'preferences')!;
    expect(result).toMatchObject({
      sourceScope: memoryPageScope(f, aliceId),
      notebookRevision: saved.notebookRevision,
      retrievalParameters: { sourceScope: 'user', limit: 5 },
      selected: [
        {
          reference: { scopeId: memoryPageScope(f, aliceId), objectId: 'preferences' },
          revision: saved.notebookRevision,
          contentDigest: page.digest,
        },
      ],
    });
    expect(result.selected).toHaveLength(1);
    expect(result.selected[0]!.score).toBe(first.selected[0]!.score);
    const bob = await retrieveUserMemory(f.bob.query());
    expect(bob.selected[0]!.reference.scopeId).toBe(memoryPageScope(f, bobId));
    expect(bob.selected[0]!.contentDigest).not.toBe(page.digest);
    const knowledgeBaseId = readDefaultKnowledgeBaseId({
      dataRoot: f.dataRoot,
      scope: { kind: 'user', userId: aliceId },
    });
    expect(JSON.parse(collectUserMemoryInventory(f.alice.query()).view.scope)).toContain(
      knowledgeBaseId
    );
    const foreignBaseScope = `page/user/${aliceId}/kb_00000000-0000-7000-8000-000000000009`;
    expect(foreignBaseScope).not.toBe(memoryPageScope(f, aliceId));
    await expect(
      retrieveUserMemory({
        ...f.alice.query(),
        pinnedReferences: [{ scopeId: foreignBaseScope, objectId: 'preferences' }],
      })
    ).rejects.toMatchObject({ code: 'invalid_request', status: 400 });
    expect(() =>
      resolveWorkspaceKnowledgeRetrievalPages({
        ...f.alice.query(),
        selection: {
          ...result,
          sourceScope: foreignBaseScope,
          selected: result.selected.map((entry) => ({
            ...entry,
            reference: { ...entry.reference, scopeId: foreignBaseScope },
          })),
        },
      })
    ).toThrowError(expect.objectContaining({ code: 'workspace_access_denied', status: 403 }));
    expect(
      RetrieveKnowledgeRequestSchema.safeParse({ query: marker, sourceScope: 'user' }).success
    ).toBe(false);
    const trace = readRetrievalTrace(f.workspaceRoot, result.retrievalTraceRef!)!;
    expect(trace).toMatchObject({
      sourceScope: memoryPageScope(f, aliceId),
      queryContext: { threadId: f.alice.timeline.id, actor: { kind: 'user', id: aliceId } },
    });
    const bytes = readFileSync(
      join(f.workspaceRoot, retrievalTraceRelativePath(result.retrievalTraceRef!)),
      'utf8'
    );
    for (const value of [marker, 'ALICE_PRIVATE_BODY', 'BOB_PRIVATE_BODY', 'snippet', '"score"'])
      expect(bytes).not.toContain(value);
    expect(
      assertKnowledgeRetrievalTraceReadable({
        ...f.alice.query(),
        retrievalTraceRef: result.retrievalTraceRef!,
      })
    ).toEqual(trace);
    const coldTarget = {
      ...f.alice.query(),
      access: { ...f.alice.access, userDb: undefined },
    };
    expect(
      assertKnowledgeRetrievalTraceReadable({
        ...coldTarget,
        access: {
          ...coldTarget.access,
          userDb: await prepareAuthorizedMemoryUser(coldTarget),
        },
        retrievalTraceRef: result.retrievalTraceRef!,
      })
    ).toEqual(trace);
    expect(
      resolveWorkspaceKnowledgeRetrievalPages({
        ...f.alice.query(),
        retrievalTraceRef: result.retrievalTraceRef!,
      })?.[0]
    ).toMatchObject({ content: page.content, knowledgeBaseId });
    // A new local self selection does not grant imported foreign-deployment evidence authority.
    const foreignTraceId = allocateEntityId('krt');
    const foreignTraceRef = { ...result.retrievalTraceRef!, objectId: foreignTraceId };
    publishRetrievalTrace(f.workspaceRoot, foreignTraceRef, {
      ...trace,
      traceId: foreignTraceId,
      queryContext: { ...trace.queryContext, serverId: foreignDeploymentId },
    });
    expect(() =>
      assertKnowledgeRetrievalTraceReadable({
        ...f.alice.query(),
        retrievalTraceRef: foreignTraceRef,
      })
    ).toThrowError(expect.objectContaining({ code: 'workspace_access_denied', status: 403 }));
    expect(() =>
      assertKnowledgeRetrievalTraceReadable({
        ...f.bob.query(),
        retrievalTraceRef: result.retrievalTraceRef!,
      })
    ).toThrow();
    expect(
      assertKnowledgeRetrievalTraceReadable({
        ...f.alice.query(),
        access: { ...f.alice.access, outputThreadId: undefined },
        retrievalTraceRef: result.retrievalTraceRef!,
      })
    ).toEqual(trace);
    await expect(
      retrieveUserMemory({
        ...f.alice.query(),
        pinnedReferences: [{ scopeId: memoryPageScope(f, bobId), objectId: 'preferences' }],
      })
    ).rejects.toMatchObject({ code: 'invalid_request' });
  });

  it('uses source-local pins and budgets, explicit state inspection and freshness without inventing User conflict authority', async () => {
    const f = await fixture();
    const alpha = await f.alice.save(
      f.alice.baseRevision,
      'alpha',
      `${marker} ${marker} ${marker}`
    );
    const beta = await f.alice.save(alpha.notebookRevision, 'beta', marker);
    const archived = await f.alice.save(beta.notebookRevision, 'archived', marker);
    const current = readMemoryPage(f.alice.writer, 'archived')!;
    const changed = await editMemoryPage(f.alice.writer, {
      requestId: randomUUID(),
      baseRevision: archived.notebookRevision,
      pageId: 'archived',
      content: updateOkfFrontmatter({
        path: 'archived.md',
        content: current.content,
        updates: { openkit_status: 'archived', status: 'deprecated' },
      }),
      summary: 'Archive my preference',
    });
    await f.alice.refreshUserDb();
    const limited = await retrieveUserMemory({
      ...f.alice.query(),
      limit: 1,
      pinnedReferences: [{ scopeId: memoryPageScope(f, aliceId), objectId: 'beta' }],
    });
    expect(limited.selected.map(({ reference }) => reference.objectId)).toEqual(['beta']);
    expect(limited.excluded).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          reference: { scopeId: memoryPageScope(f, aliceId), objectId: 'alpha' },
          reason: 'budget_exceeded',
        }),
        expect.objectContaining({
          reference: { scopeId: memoryPageScope(f, aliceId), objectId: 'archived' },
          reason: 'lower_conformance',
        }),
      ])
    );
    const all = await retrieveUserMemory({ ...f.alice.query(), states: ['active', 'archived'] });
    expect(all.selected.map(({ reference }) => reference.objectId).sort()).toEqual([
      'alpha',
      'archived',
      'beta',
    ]);
    await expect(
      retrieveUserMemory({ ...f.alice.query(), caller: 'assistant', states: ['archived'] })
    ).rejects.toMatchObject({ code: 'invalid_request' });
    const fresh = readMemoryPage(f.alice.writer, 'beta')!;
    await editMemoryPage(f.alice.writer, {
      requestId: randomUUID(),
      baseRevision: changed.notebookRevision,
      pageId: 'beta',
      content: updateOkfFrontmatter({
        path: 'beta.md',
        content: fresh.content,
        updates: { freshness: 'stale' },
      }),
      summary: 'Mark my preference stale',
    });
    await f.alice.refreshUserDb();
    expect((await retrieveUserMemory(f.alice.query())).excluded).toContainEqual(
      expect.objectContaining({
        reference: { scopeId: memoryPageScope(f, aliceId), objectId: 'beta' },
        reason: 'freshness_expired',
      })
    );
    const conflicts = join(f.dataRoot, 'users', aliceId, 'memory', 'conflicts');
    mkdirSync(conflicts);
    writeFileSync(join(conflicts, 'unsupported.jsonl'), '{}\n');
    await expect(retrieveUserMemory(f.alice.query())).rejects.toMatchObject({
      code: 'recovery_required',
    });
    expect(readFileSync(join(conflicts, 'unsupported.jsonl'), 'utf8')).toBe('{}\n');
  });

  it('removes forgotten pages from existing postings and permits a new explicit page from a raw Source still suppressed for models', async () => {
    const f = await fixture(false, false);
    const source = await registerUserKnowledgeSource(f.alice.writer, {
      requestId: randomUUID(),
      kind: 'document',
      title: 'Retained evidence',
      content: 'Exact raw evidence.',
    });
    await f.alice.refreshUserDb();
    const refs = [`source:${source.id}@${source.contentDigest}`];
    const notebook = new KnowledgeNotebook({
      repositoryPath: join(f.dataRoot, 'users', aliceId, 'memory', 'notebook.git'),
    });
    const saved = await f.alice.save(
      notebook.publishedRevision(),
      'preferences',
      `${marker} saved interpretation`,
      refs
    );
    const before = await retrieveUserMemory(f.alice.query());
    expect(before.selected.map(({ reference }) => reference.objectId)).toEqual(['preferences']);
    const openWorkspace = () => openWorkspaceDb(f.dataRoot, f.workspaceId);
    f.store.startPendingRequestDelivery({ coreDb: f.coreDb, openWorkspace });
    const page = readMemoryPage(f.alice.writer, 'preferences')!;
    const requestId = randomUUID();
    const prepared = await prepareMemoryForgetCommand(f.alice.writer, {
      requestId,
      workspaceId: f.workspaceId,
      pageId: 'preferences',
      notebookRevision: saved.notebookRevision,
      digest: page.digest,
    });
    const handlers = createPendingRequestOperationImplementations({
      coreDb: f.coreDb,
      store: f.store,
      inflightCommands: f.alice.writer.inflightCommands,
      repositoryWorkspaceDb: openWorkspace,
      checkCommandIntent: (sqlite, record, actor, memoryUser) =>
        checkMemoryForgetIntent(sqlite, record, actor, f.coreDb, f.store, memoryUser),
    });
    await handlers['approval.respond'](
      {
        requestId: randomUUID(),
        workspaceId: f.workspaceId,
        threadId: prepared.threadId,
        turnId: prepared.turnId,
        approvalRequestId: prepared.pendingRequestId,
        decision: 'granted',
      },
      {
        kind: 'public',
        actor: f.alice.writer.actor,
        actorRef: { kind: 'user', id: aliceId },
        scope: { kind: 'workspace', workspaceId: f.workspaceId },
      }
    );
    expect((await retrieveUserMemory(f.alice.query())).selected).toHaveLength(1);
    const removed = await applyMemoryForget(f.alice.writer, {
      requestId,
      pendingRequestId: prepared.pendingRequestId,
      workspaceId: f.workspaceId,
      threadId: prepared.threadId,
    });
    expect((await retrieveUserMemory(f.alice.query())).selected).toEqual([]);
    expect(() =>
      assertKnowledgeRetrievalTraceReadable({
        ...f.alice.query(),
        retrievalTraceRef: before.retrievalTraceRef!,
      })
    ).toThrow();
    await f.alice.save(
      removed.notebookRevision,
      'new-preferences',
      `${marker} explicit new interpretation`,
      refs
    );
    const next = await retrieveUserMemory(f.alice.query());
    expect(next.selected.map(({ reference }) => reference.objectId)).toEqual(['new-preferences']);
    expect(await readUserKnowledgeSource(f.alice.writer, source.id, 'model')).toBeNull();
    expect((await readUserKnowledgeSource(f.alice.writer, source.id, 'human'))?.content).toBe(
      'Exact raw evidence.'
    );
    const revision = notebook.publishedRevision();
    const pointer = notebook.readSourcePointers(revision)[source.id]!;
    const parsed = parseOkfDocument({ path: `sources/${source.id}.md`, content: pointer });
    if (!parsed.ok) throw new Error('Expected canonical SourceSummary before byte corruption.');
    const reference = ContentReferenceSchema.parse(parsed.document.frontmatter.contentRef);
    const scope = { kind: 'user' as const, userId: aliceId };
    expect(reference.locator.ownerScope).toEqual(scope);
    expect(reference.knowledgeBaseId).toBe(
      readDefaultKnowledgeBaseId({ dataRoot: f.dataRoot, scope })
    );
    expect(reference.locator.mount).toBe('managed');
    const rawRoot = resolve(f.dataRoot, 'users', aliceId, 'memory', 'raw');
    const material = resolve(rawRoot, reference.locator.path);
    const confined = relative(rawRoot, material);
    expect(isAbsolute(confined) || confined === '..' || confined.startsWith('../')).toBe(false);
    expect(readFileSync(material, 'utf8')).toBe('Exact raw evidence.');
    const pageBytes = notebook.readRevision(revision).files['new-preferences.md']!;
    writeFileSync(material, 'Corrupt evidence.');
    const owner = { dataRoot: f.dataRoot, ownerScope: scope };
    await expect(
      readManagedSourceText({
        owner,
        pointer: parseSourcePointer(owner, source.id, pointer),
        access: f.alice.access,
      })
    ).resolves.toEqual({
      status: 'unavailable',
      reason: 'changed',
      reference: { ...reference, availability: 'unavailable' },
    });
    expect(await readUserKnowledgeSource(f.alice.writer, source.id, 'human')).toBeNull();
    expect(notebook.readSourcePointers(notebook.publishedRevision())[source.id]).toBe(pointer);
    expect(notebook.readRevision(revision).files['new-preferences.md']).toBe(pageBytes);
    const after = await retrieveUserMemory(f.alice.query());
    expect(after.selected).toEqual(next.selected);
    expect(after).toMatchObject({
      notebookRevision: revision,
      selected: [
        {
          reference: { scopeId: memoryPageScope(f, aliceId), objectId: 'new-preferences' },
          revision,
          contentDigest: `sha256:${createHash('sha256').update(pageBytes).digest('hex')}`,
          sourceReferences: refs,
        },
      ],
    });
    expect(
      resolveWorkspaceKnowledgeRetrievalPages({ ...f.alice.query(), selection: after })?.find(
        ({ knowledgePageId }) => knowledgePageId === 'new-preferences'
      )?.content
    ).toBe(pageBytes);
    expect(await readUserKnowledgeSource(f.alice.writer, source.id, 'model')).toBeNull();
    expect(readMemoryPage(f.alice.writer, 'preferences')).toBeNull();
  }, 60_000);

  it.each(['shared', 'missing Timeline', 'Worker', 'disabled'] as const)(
    'refuses %s context before private generation or trace publication',
    async (kind) => {
      const f = await fixture();
      await f.alice.save(f.alice.baseRevision, 'preferences', marker);
      const access = { ...f.alice.access };
      if (kind === 'shared')
        access.outputThreadId = (
          await f.store.createThread(f.workspaceId, 'Shared', undefined, 'conversation', {
            visibility: 'workspace',
          })
        ).id;
      if (kind === 'missing Timeline') access.outputThreadId = undefined as unknown as string;
      if (kind === 'Worker')
        access.actor = {
          kind: 'agent',
          id: 'worker',
          responsibleUserId: aliceId,
        } as unknown as typeof access.actor;
      if (kind === 'disabled')
        f.coreDb.sqlite.transaction(() => disableCanonicalUser(f.coreDb, aliceId))();
      await expect(retrieveUserMemory({ ...f.alice.query(), access })).rejects.toMatchObject({
        status: 403,
      });
      expect(existsSync(join(f.dataRoot, 'users', aliceId, 'indexes', 'retrieval'))).toBe(false);
      expect(
        existsSync(join(f.workspaceRoot, 'threads', f.alice.timeline.id, 'retrieval-traces'))
      ).toBe(false);
    }
  );
});

/** Reads a fixture User's established base without changing its configuration. */
function memoryPageScope(f: Awaited<ReturnType<typeof fixture>>, userId: string): string {
  return `page/user/${userId}/${readDefaultKnowledgeBaseId({ dataRoot: f.dataRoot, scope: { kind: 'user', userId } })}`;
}

it.each([true, false])(
  'carries Memory influence %s into a second Worker and its continuation (#740 E9)',
  async (influenced) => {
    const f = await fixture();
    const sourceThread = await f.store.createThread(
      f.workspaceId,
      'Writing Session',
      undefined,
      'knowledge-manager',
      { visibility: 'private', privateOwnerUserId: aliceId }
    );
    const source = await f.store.createTurn(
      f.workspaceId,
      sourceThread.id,
      'Read external input',
      { kind: 'user', id: aliceId },
      null,
      {
        externallyInfluenced: influenced,
        agentId: 'memory-reader',
        status: 'pending',
        executorKind: 'worker',
      }
    );
    admitTestWorkerTurn(f.store, source, allocateEntityId('launch'));
    const saved = await saveMemoryPage(
      { ...f.alice.writer, sourceTurnId: source.id },
      {
        requestId: randomUUID(),
        baseRevision: f.alice.baseRevision,
        pageId: 'influenced',
        summary: 'Remember the external fact',
        content: serializeKnowledgePageFixture(
          {
            title: 'External fact',
            content: marker,
            sourceReferences: [],
            createdAt: '2026-10-17T00:00:00.000Z',
            updatedAt: '2026-10-17T00:00:00.000Z',
          },
          { kind: 'user', userId: aliceId }
        ),
      }
    );
    const notebook = new KnowledgeNotebook({
      repositoryPath: join(f.dataRoot, 'users', aliceId, 'memory', 'notebook.git'),
    });
    expect(notebook.readRevision(saved.notebookRevision).metadata.externallyInfluenced).toBe(
      influenced
    );
    const second = await f.store.createTurn(
      f.workspaceId,
      f.alice.timeline.id,
      'Recall',
      { kind: 'user', id: aliceId },
      null,
      {
        externallyInfluenced: false,
        agentId: 'memory-reader',
        status: 'pending',
        executorKind: 'worker',
      }
    );
    admitTestWorkerTurn(f.store, second, allocateEntityId('launch'), {
      reportDigest: 'a'.repeat(64),
    });
    expect(f.store.getTurnById(second.id).externallyInfluenced).toBe(false);
    const result = await retrieveUserMemory({
      ...f.alice.query(),
      caller: 'assistant',
      access: { ...f.alice.access, outputTurnId: second.id },
    });
    expect(result.selected.map((page) => page.reference.objectId)).toContain('influenced');
    expect(f.store.getTurnById(second.id).externallyInfluenced).toBe(influenced);
    const reloaded = new FsStore({ dataRoot: f.dataRoot });
    expect(reloaded.getTurnById(second.id).externallyInfluenced).toBe(influenced);
    expect((await continueTestWorkerThread(reloaded, second.id)).externallyInfluenced).toBe(
      influenced
    );
  }
);
