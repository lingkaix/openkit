// openkit-test-platform: posix

import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { formatReferenceUri } from '@openkit/protocol';
import { KnowledgeRetrievalTraceSchema } from '@openkit/protocol/retained';
import { afterEach, describe, expect, it } from 'vitest';
import { readDefaultKnowledgeBaseId } from '../config/knowledge-base.js';
import type { KnowledgeNotebook } from '../knowledge/notebook.js';
import { DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_VERSION } from '../knowledge/okf.js';
import type { KnowledgeSourceRecord } from '../lib/store.js';
import { FsStore, quickChatWorkspaceIdForUser } from '../lib/store.js';
import { closeRetrievalServices } from '../retrieval-service.js';
import { createApp } from '../test-support/app.js';
import { createDemoStore } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { knowledgePageFixture } from '../test-support/knowledge-page.js';
import {
  ensureLocalUser,
  FIXTURE_LOCAL_USER_ID as LOCAL_USER_ID,
} from '../test-support/local-user.js';
import { operationRequest } from '../test-support/operation-request.js';
import { createTestStore } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { readTestWorkspaceNotebookSelection } from '../test-support/workspace-notebook.js';
import { corruptTestWorkspaceNotebookCommit } from '../test-support/workspace-notebook-corruption.js';
import {
  captureWorkspaceSourceFixture,
  readWorkspaceSourceFixture,
} from '../test-support/workspace-source.js';
import { openControlStoreProductReadHandle } from './control-store-product-records.js';
import { shutdownControlStoreWorkerClient } from './control-store-worker-client.js';
import { type CoreDb, openCoreDb, openWorkspaceDb } from './db.js';
import { workspaceDbPath } from './fs-layout.js';
import {
  rebuildExistingWorkspaceDerivedIndexes,
  rebuildInvalidExistingWorkspaceDerivedIndexes,
  rebuildWorkspaceDerivedIndexes,
  resolveWorkspaceKnowledgeRetrievalPages,
  retrieveWorkspaceKnowledge,
} from './index-rebuild.js';
import { applyMigrations } from './migrate.js';
import { readRetrievalTrace } from './retrieval-traces.js';

const fixtureRoots: string[] = [];
const fixtureCoreDbs: CoreDb[] = [];
afterEach(async () => {
  await shutdownControlStoreWorkerClient();
  await closeRetrievalServices();
  await shutdownControlStoreWorkerClient();
  for (const coreDb of fixtureCoreDbs.splice(0)) coreDb.sqlite.close();
  for (const root of fixtureRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/**
 * Creates a temporary NanoCore data root for index rebuild tests.
 *
 * @returns Temporary data root path.
 */
function createDataRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'openkit-index-rebuild-'));
  fixtureRoots.push(root);
  return root;
}

/** Establishes real current local-user authority for the exact fixture Workspace and keeps Core open through disclosure. */
function localRetrievalAccess(dataRoot: string, store: FsStore, workspaceId: string) {
  const coreDb = openCoreDb(dataRoot);
  fixtureCoreDbs.push(coreDb);
  recordWorkspaceOwnerMembership({
    coreDb,
    workspaceId,
    ownerUserId: ensureLocalUser(coreDb),
  });
  return {
    store,
    coreDb,
    actor: { kind: 'user' as const, id: LOCAL_USER_ID },
    requestActor: { kind: 'local' as const, userId: LOCAL_USER_ID },
  };
}

/** Establishes explicit fixture membership, then uses the shared canonical Source publisher. */
async function captureIndexSource(
  dataRoot: string,
  store: FsStore,
  source: KnowledgeSourceRecord,
  content: string
) {
  const coreDb = openCoreDb(dataRoot);
  try {
    applyMigrations(coreDb);
    const userId = ensureLocalUser(coreDb);
    recordWorkspaceOwnerMembership({
      coreDb,
      workspaceId: source.workspaceId,
      ownerUserId: userId,
    });
    return await captureWorkspaceSourceFixture({
      dataRoot,
      store,
      coreDb,
      userId,
      source,
      content,
    });
  } finally {
    coreDb.sqlite.close();
  }
}

/**
 * Computes the canonical digest for exact UTF-8 content.
 *
 * @param content Exact content.
 * @returns Lowercase SHA-256 digest with the required prefix.
 */
function sha256Digest(content: string): string {
  return `sha256:${createHash('sha256').update(content, 'utf8').digest('hex')}`;
}

/** Builds exact accepted Page bytes with one declared registered-source reference. */
function sourceReferencePage(knowledgePageId: string, reference: string): string {
  return [
    '---',
    'type: KnowledgePage',
    'title: Registered source resolution',
    `schema_version: ${DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_VERSION}`,
    'openkit_status: active',
    'scope: {kind: workspace, workspaceId: ws_00000000-0000-7000-8000-000000000001}',
    'required_features: [openkit.knowledge-owner-scope.v1, openkit.knowledge-git-notebook.v1]',
    `source_refs: ${JSON.stringify([reference])}`,
    'review_state: accepted',
    'sensitivity: normal',
    'freshness: current',
    'created_at: "2026-10-08T00:00:00.000Z"',
    'updated_at: "2026-10-08T00:00:00.000Z"',
    `openkit_entry_id: ${knowledgePageId}`,
    '---',
    'Registered capture evidence.',
    '',
  ].join('\n');
}

/** Injects exact retained page bytes, including validation faults, into an already admitted private owner. */
function publishPage(workspaceRoot: string, path: string, content: string): void {
  const notebook = workspaceNotebook(workspaceRoot);
  const baseRevision = notebook.publishedRevision();
  const candidateRevision = notebook.prepare({
    baseRevision,
    changes: { [path]: content },
    metadata: {
      summary: 'Index regression fixture',
      producer: { kind: 'user', id: LOCAL_USER_ID },
      authority: { kind: 'direct', instructionReference: 'test-owned-index-content' },
      changeRequest: { requestId: randomUUID(), inputDigest: sha256Digest(content) },
      sourceReferences: [],
    },
  });
  corruptTestWorkspaceNotebookCommit(
    dirname(dirname(workspaceRoot)),
    workspaceRoot.split('/').at(-1)!,
    candidateRevision
  );
}

/** Opens the canonical content owner for this fixture. */
function workspaceNotebook(workspaceRoot: string): KnowledgeNotebook {
  return readTestWorkspaceNotebookSelection(
    dirname(dirname(workspaceRoot)),
    workspaceRoot.split('/').at(-1)!
  ).notebook;
}

/** Reads the exact current published page, never a materialized physical copy. */
function publishedPage(workspaceRoot: string, path: string): string {
  const notebook = workspaceNotebook(workspaceRoot);
  return notebook.readRevision(notebook.publishedRevision(), [path]).files[path]!;
}

it('discovers native Workspaces and rebuilds indexes without former Workspace metadata files', async () => {
  const dataRoot = createDataRoot();
  const store = createTestStore({ dataRoot });
  const workspace = await store.createWorkspace('Native index owner');
  const formerMetadata = join(dataRoot, 'workspaces', workspace.id, 'workspace-record.json');
  rmSync(formerMetadata, { force: true });

  expect(rebuildWorkspaceDerivedIndexes({ dataRoot, workspaceId: workspace.id }).workspaceId).toBe(
    workspace.id
  );
  expect(
    rebuildExistingWorkspaceDerivedIndexes(dataRoot).some(
      (entry) => entry.workspaceId === workspace.id
    )
  ).toBe(true);
  expect(existsSync(formerMetadata)).toBe(false);
});

it('refuses missing native Workspace authority rather than using a former metadata file', async () => {
  const dataRoot = createDataRoot();
  const store = createTestStore({ dataRoot });
  const workspace = await store.createWorkspace('Native authority must exist');
  const formerMetadata = join(dataRoot, 'workspaces', workspace.id, 'workspace-record.json');
  writeFileSync(formerMetadata, JSON.stringify({ id: workspace.id, name: 'Not authority' }));
  const db = openWorkspaceDb(dataRoot, workspace.id);
  try {
    // Deliberate retained-authority loss, not an ordinary producer or an alternative writer.
    db.sqlite.prepare('DELETE FROM control_workspaces WHERE id = ?').run(workspace.id);
  } finally {
    db.sqlite.close();
  }

  expect(() => rebuildWorkspaceDerivedIndexes({ dataRoot, workspaceId: workspace.id })).toThrow(
    'Native Workspace metadata is missing'
  );
  expect(() => rebuildExistingWorkspaceDerivedIndexes(dataRoot)).toThrow(
    'Native Workspace metadata is missing'
  );
});

let pageSequence = 0;
/** Selects canonical fixture bytes through the explicit retained-content fault seam. */
function publishFixturePage(
  dataRoot: string,
  workspaceId: string,
  input: Pick<Parameters<typeof knowledgePageFixture>[0], 'title' | 'content' | 'sourceReferences'>
) {
  const page = knowledgePageFixture(
    {
      id: `index-fixture-${String(++pageSequence).padStart(4, '0')}`,
      ...input,
      createdAt: '2026-10-16T00:00:00.000Z',
      updatedAt: '2026-10-16T00:00:00.000Z',
    },
    { kind: 'workspace', workspaceId }
  );
  publishPage(join(dataRoot, 'workspaces', workspaceId), page.path, page.content);
  return page;
}

/** Attributes fresh empty notebooks to the actual fixture creator. */
function notebookInitialization() {
  return {
    requestId: randomUUID(),
    producer: { kind: 'user' as const, id: LOCAL_USER_ID },
    instructionReference: 'test-owned-index-workspace',
  };
}

describe('workspace derived index rebuild', () => {
  it('keeps equal Workspace ids in distinct data roots on distinct native bindings', async () => {
    const first = await createDemoStore({ dataRoot: createDataRoot() });
    const second = await createDemoStore({ dataRoot: createDataRoot() });
    const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
    const left = await first.createThread(workspaceId, 'First root');
    const right = await second.createThread(workspaceId, 'Second root');
    expect(first.getThread(workspaceId, left.id)).toEqual(left);
    expect(second.getThread(workspaceId, right.id)).toEqual(right);
    expect(first.listThreads(workspaceId).some((thread) => thread.id === right.id)).toBe(false);
    expect(second.listThreads(workspaceId).some((thread) => thread.id === left.id)).toBe(false);
  });

  it('retains the imported starter Thread as native metadata before its private scope is published', async () => {
    const dataRoot = createDataRoot();
    const store = await createDemoStore({ dataRoot });
    const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
    const threadId = 'th_00000000-0000-7000-8000-000000000001';
    const workspaceRoot = join(dataRoot, 'workspaces', workspaceId);
    const reader = openControlStoreProductReadHandle(workspaceDbPath(dataRoot, workspaceId), {
      kind: 'workspace',
      workspaceId,
    });
    try {
      expect(reader.get('thread', threadId)).toMatchObject({
        revision: 1,
        record: { id: threadId, owner: { kind: 'workspace', workspaceId } },
      });
    } finally {
      reader.close();
    }
    expect(new FsStore({ dataRoot }).getThread(workspaceId, threadId)).toEqual(
      store.getThread(workspaceId, threadId)
    );
    expect(existsSync(join(workspaceRoot, 'threads', threadId, 'thread.json'))).toBe(false);
  });
  it('uses the same registered-source resolution for validation and reference indexing', async () => {
    const dataRoot = createDataRoot();
    const store = await createDemoStore({ dataRoot });
    const workspaceRoot = join(dataRoot, 'workspaces', 'ws_00000000-0000-7000-8000-000000000001');
    const sourceId = 'ks_00000000-0000-7e28-9211-1f67fd14ca84';
    const missingId = 'ks_00000000-0000-799e-8f8f-c45b5a7f6de6';
    const noDigestId = 'ks_00000000-0000-7b37-b1ba-f647a038d171';
    const foreignId = 'ks_00000000-0000-7da0-a360-7ab1e8d5225c';
    const digest = sha256Digest('Registered capture evidence.');
    const source = await captureIndexSource(
      dataRoot,
      store,
      {
        id: sourceId,
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        kind: 'document',
        title: 'Registered capture',
        uri: null,
        contentDigest: digest,
        originatingThreadId: null,
        originatingTurnId: null,
        originatingFileId: null,
        capturedAt: '2026-10-08T00:00:00.000Z',
        createdAt: '2026-10-08T00:00:00.000Z',
        updatedAt: '2026-10-08T00:00:00.000Z',
      },
      'Registered capture evidence.'
    );
    // A canonical pointer remains resolvable when its independently retained original is unavailable.
    rmSync(join(workspaceRoot, 'knowledge', 'raw', 'sources', source.id, 'original'));
    // Nullable-digest or foreign registry rows are not admitted Source pointers in this format.
    const cases = [
      { id: 'bare', reference: `source:${sourceId}`, targetId: sourceId, resolved: true },
      {
        id: 'matching',
        reference: `source:${sourceId}@${digest}`,
        targetId: sourceId,
        resolved: true,
      },
      {
        id: 'wrong-pin',
        reference: `source:${sourceId}@sha256:${'0'.repeat(64)}`,
        targetId: sourceId,
        resolved: false,
      },
      { id: 'missing', reference: `source:${missingId}`, targetId: missingId, resolved: false },
      {
        id: 'missing-pinned',
        reference: `source:${missingId}@${digest}`,
        targetId: missingId,
        resolved: false,
      },
      {
        id: 'missing-digest',
        reference: `source:${noDigestId}@${digest}`,
        targetId: noDigestId,
        resolved: false,
      },
      {
        id: 'unadmitted-without-digest',
        reference: `source:${noDigestId}`,
        targetId: noDigestId,
        resolved: false,
      },
      {
        id: 'wrong-scope',
        reference: `source:${foreignId}@${digest}`,
        targetId: foreignId,
        resolved: false,
      },
      {
        id: 'wrong-scope-bare',
        reference: `source:${foreignId}`,
        targetId: foreignId,
        resolved: false,
      },
      {
        id: 'malformed',
        reference: `source:${sourceId}@sha256:invalid`,
        targetId: null,
        resolved: false,
      },
      { id: 'empty-pin', reference: `source:${sourceId}@`, targetId: null, resolved: false },
      {
        id: 'double-pin',
        reference: `source:${sourceId}@${digest}@${digest}`,
        targetId: null,
        resolved: false,
      },
      {
        id: 'invalid-id',
        reference: 'source:invalid-id',
        targetId: null,
        resolved: false,
      },
      {
        id: 'trailing-newline',
        reference: `source:${sourceId}@${digest}\n`,
        targetId: null,
        resolved: false,
      },
    ];
    for (const entry of cases) {
      publishPage(workspaceRoot, `${entry.id}.md`, sourceReferencePage(entry.id, entry.reference));
    }
    rebuildWorkspaceDerivedIndexes({
      dataRoot,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    const indexes = join(workspaceRoot, 'indexes');
    const validation = JSON.parse(readFileSync(join(indexes, 'knowledge-validation.json'), 'utf8'));
    const references = JSON.parse(
      readFileSync(join(indexes, 'knowledge-source-refs.json'), 'utf8')
    );
    for (const entry of cases) {
      expect(
        validation.records.find((record: { conceptId: string }) => record.conceptId === entry.id),
        entry.id
      ).toMatchObject({
        conformance: 'scope-schema-valid',
        indexed: false,
        errors: entry.resolved
          ? []
          : [
              {
                code: 'reference.unresolved_source',
                field: 'source_refs',
                message: 'Knowledge source reference does not resolve.',
              },
            ],
      });
      expect(
        references.references.find(
          (record: { conceptId: string }) => record.conceptId === entry.id
        ),
        entry.id
      ).toEqual({
        conceptId: entry.id,
        path: `knowledge/pages/${entry.id}.md`,
        reference: entry.reference,
        kind: 'registered-source',
        targetId: entry.targetId,
        resolved: entry.resolved,
      });
    }
  });

  it('rebuilds an accepted matching-pin Page without rewriting bytes or contradicting resolution', async () => {
    const dataRoot = createDataRoot();
    const store = await createDemoStore({ dataRoot });
    const material = 'Registered capture evidence.';
    const source = await captureIndexSource(
      dataRoot,
      store,
      {
        id: 'ks_00000000-0000-7e28-9211-1f67fd14ca84',
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        kind: 'document',
        title: 'Registered capture',
        uri: null,
        contentDigest: sha256Digest(material),
        originatingThreadId: null,
        originatingTurnId: null,
        originatingFileId: null,
        capturedAt: '2026-10-08T00:00:00.000Z',
        createdAt: '2026-10-08T00:00:00.000Z',
        updatedAt: '2026-10-08T00:00:00.000Z',
      },
      material
    );
    const reference = `source:${source.id}@${source.contentDigest}`;
    const canonicalPageBytes = sourceReferencePage('accepted-pin', reference);
    const workspaceRoot = join(dataRoot, 'workspaces', 'ws_00000000-0000-7000-8000-000000000001');
    publishPage(workspaceRoot, 'accepted-pin.md', canonicalPageBytes);
    const notebookRevision = workspaceNotebook(workspaceRoot).publishedRevision();
    const before = publishedPage(workspaceRoot, 'accepted-pin.md');
    expect(Buffer.from(before)).toEqual(Buffer.from(canonicalPageBytes));
    rebuildWorkspaceDerivedIndexes({
      dataRoot,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    expect(workspaceNotebook(workspaceRoot).publishedRevision()).toBe(notebookRevision);
    expect(publishedPage(workspaceRoot, 'accepted-pin.md')).toBe(before);
    const validation = JSON.parse(
      readFileSync(join(workspaceRoot, 'indexes', 'knowledge-validation.json'), 'utf8')
    );
    const references = JSON.parse(
      readFileSync(join(workspaceRoot, 'indexes', 'knowledge-source-refs.json'), 'utf8')
    );
    expect(
      validation.records.find(
        (record: { conceptId: string }) => record.conceptId === 'accepted-pin'
      )
    ).toMatchObject({ errors: [], indexed: false });
    expect(
      references.references.find(
        (record: { conceptId: string }) => record.conceptId === 'accepted-pin'
      )
    ).toMatchObject({ reference, targetId: source.id, resolved: true });
    expect(
      new FsStore({ dataRoot })
        .getWorkspaceResources('ws_00000000-0000-7000-8000-000000000001')
        .knowledge.map((entry) => entry.id)
    ).toContain('accepted-pin');
  });

  it('excludes reserved index and log files at every Knowledge bundle depth', async () => {
    const dataRoot = createDataRoot();
    await createDemoStore({ dataRoot });
    const workspaceRoot = join(dataRoot, 'workspaces', 'ws_00000000-0000-7000-8000-000000000001');
    publishPage(workspaceRoot, 'nested/index.md', '# Nested index\n\nNavigation only.\n');
    publishPage(workspaceRoot, 'nested/log.md', '# Nested log\n\n## 2026-09-06\n* Update.\n');

    expect(() =>
      rebuildWorkspaceDerivedIndexes({
        dataRoot,
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      })
    ).not.toThrow();

    const validation = JSON.parse(
      readFileSync(join(workspaceRoot, 'indexes', 'knowledge-validation.json'), 'utf8')
    ) as { records: Array<{ path: string }> };
    const references = JSON.parse(
      readFileSync(join(workspaceRoot, 'indexes', 'knowledge-source-refs.json'), 'utf8')
    ) as { references: Array<{ path: string }> };
    expect(validation.records.map((record) => record.path)).not.toEqual(
      expect.arrayContaining(['knowledge/pages/nested/index.md', 'knowledge/pages/nested/log.md'])
    );
    expect(references.references.map((record) => record.path)).not.toEqual(
      expect.arrayContaining(['knowledge/pages/nested/index.md', 'knowledge/pages/nested/log.md'])
    );
  });
  it('persists the exact governed retrieval row and omits unaddressed pages', async () => {
    const dataRoot = createDataRoot();
    const store = await createDemoStore({ dataRoot });
    const workspaceRoot = join(dataRoot, 'workspaces', 'ws_00000000-0000-7000-8000-000000000001');
    const createdAt = '2026-07-12T00:00:00.000Z';
    const sourceId = 'ks_00000000-0000-7a5f-abd1-664e5a6aadee';
    const sourceReference = `source:${sourceId}`;

    await captureIndexSource(
      dataRoot,
      store,
      {
        id: sourceId,
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        kind: 'document',
        title: 'Governed retrieval source',
        uri: null,
        contentDigest: sha256Digest('Governed retrieval source.'),
        originatingThreadId: null,
        originatingTurnId: null,
        originatingFileId: null,
        capturedAt: createdAt,
        createdAt,
        updatedAt: createdAt,
      },
      'Governed retrieval source.'
    );
    const selected = publishFixturePage(dataRoot, 'ws_00000000-0000-7000-8000-000000000001', {
      title: 'Selected page',
      content: 'retrievalneedle',
      sourceReferences: [sourceReference],
    });
    const overflow = publishFixturePage(dataRoot, 'ws_00000000-0000-7000-8000-000000000001', {
      title: 'Overflow page',
      content: 'retrievalneedle',
    });
    const zeroScore = publishFixturePage(dataRoot, 'ws_00000000-0000-7000-8000-000000000001', {
      title: 'Unaddressed page',
      content: 'No matching term.',
    });
    const traceId = 'krt_00000000-0000-7a4b-9b29-0556f2c2a5bd';
    const input = {
      access: {
        ...localRetrievalAccess(dataRoot, store, 'ws_00000000-0000-7000-8000-000000000001'),
        outputThreadId: 'th_00000000-0000-7000-8000-000000000001',
      },
      dataRoot,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      caller: 'task-mode' as const,
      query: 'retrievalneedle',
      limit: 1,
      pinnedReferences: [
        {
          scopeId: workspacePageScope(dataRoot),
          objectId: overflow.id,
        },
        {
          scopeId: workspacePageScope(dataRoot),
          objectId: selected.id,
        },
        {
          scopeId: workspacePageScope(dataRoot),
          objectId: selected.id,
        },
      ],
      traceId,
      now: () => createdAt,
    };

    const trace = await retrieveWorkspaceKnowledge(input);
    const notebookRevision = workspaceNotebook(workspaceRoot).publishedRevision();
    const selectedPageBytes = publishedPage(workspaceRoot, `${selected.id}.md`);

    expect(
      resolveWorkspaceKnowledgeRetrievalPages({
        caller: 'task-mode',
        dataRoot,
        access: {
          ...localRetrievalAccess(dataRoot, store, 'ws_00000000-0000-7000-8000-000000000001'),
          outputThreadId: 'th_00000000-0000-7000-8000-000000000001',
        },
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        retrievalTraceRef: trace.retrievalTraceRef!,
      })
    ).toEqual([
      {
        body: 'retrievalneedle',
        knowledgeBaseId: readDefaultKnowledgeBaseId({
          dataRoot,
          scope: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
        }),
        reference: {
          scopeId: workspacePageScope(dataRoot),
          objectId: selected.id,
        },
        knowledgePageId: selected.id,
        notebookRevision,
        contentDigest: sha256Digest(selectedPageBytes),
        sourceRefs: [sourceReference],
        content: selectedPageBytes,
        title: 'Selected page',
      },
    ]);

    const tracePath = join(
      workspaceRoot,
      'threads',
      'th_00000000-0000-7000-8000-000000000001',
      'retrieval-traces',
      `${traceId}.json`
    );
    expect(JSON.parse(readFileSync(tracePath, 'utf8')).schemaVersion).toBe(1);
    const row = KnowledgeRetrievalTraceSchema.parse(
      readRetrievalTrace(workspaceRoot, trace.retrievalTraceRef!)
    );
    expect(row).toEqual({
      traceId,
      queryContext: {
        serverId: expect.any(String),
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        actor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
        threadId: 'th_00000000-0000-7000-8000-000000000001',
      },
      sourceScope: workspacePageScope(dataRoot),
      notebookRevision,
      caller: 'task-mode',
      requestDigest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
      retrievalParameters: {
        limit: 1,
        pinnedReferences: [
          {
            scopeId: workspacePageScope(dataRoot),
            objectId: selected.id,
          },
          {
            scopeId: workspacePageScope(dataRoot),
            objectId: overflow.id,
          },
        ],
        states: ['active'],
        sourceScope: 'workspace',
      },
      selected: [
        {
          reference: {
            scopeId: workspacePageScope(dataRoot),
            objectId: selected.id,
          },
          revision: notebookRevision,
          contentDigest: sha256Digest(selectedPageBytes),
          sourceReferences: [sourceReference],
        },
      ],
      excluded: [
        {
          reference: {
            scopeId: workspacePageScope(dataRoot),
            objectId: overflow.id,
          },
          revision: notebookRevision,
          contentDigest: sha256Digest(publishedPage(workspaceRoot, `${overflow.id}.md`)),
          sourceReferences: [],
          reason: 'budget_exceeded',
        },
      ],
      createdAt,
    });
    expect(trace.selected[0]?.score).toBeGreaterThan(0);
    expect(JSON.stringify(row)).not.toContain('score');
    expect(JSON.stringify(row)).not.toContain('retrievalneedle');
    expect(JSON.stringify(row)).not.toContain(zeroScore.id);
  });

  it('keeps exact saved pages after original loss and refuses a later Source audience revocation', async () => {
    const dataRoot = createDataRoot();
    const store = await createDemoStore({ dataRoot });
    const workspaceRoot = join(dataRoot, 'workspaces', 'ws_00000000-0000-7000-8000-000000000001');
    const knowledgePageId = 'reviewed-task-proof';
    const material = 'The current registered source supplies exact evidence.';
    const sourceThread = await store.createThread(
      'ws_00000000-0000-7000-8000-000000000001',
      'Current evidence origin'
    );
    const source = await captureIndexSource(
      dataRoot,
      store,
      {
        id: testEntityId('ks', 'index-current-evidence'),
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        kind: 'document',
        title: 'Current evidence',
        uri: null,
        contentDigest: sha256Digest(material),
        originatingThreadId: sourceThread.id,
        originatingTurnId: null,
        originatingFileId: null,
        capturedAt: '2026-07-12T00:00:00.000Z',
        createdAt: '2026-07-12T00:00:00.000Z',
        updatedAt: '2026-07-12T00:00:00.000Z',
      },
      material
    );
    const sourceReferences = [`source:${source.id}@${source.contentDigest}`];
    const content = [
      '---',
      'type: "KnowledgePage"',
      'title: "Reviewed task proof"',
      `schema_version: "${DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_VERSION}"`,
      'openkit_status: "active"',
      'status: "stable"',
      'scope: {kind: workspace, workspaceId: ws_00000000-0000-7000-8000-000000000001}',
      'required_features: [openkit.knowledge-owner-scope.v1, openkit.knowledge-git-notebook.v1]',
      `source_refs: ${JSON.stringify(sourceReferences)}`,
      'review_state: "accepted"',
      'sensitivity: "normal"',
      'freshness: "current"',
      'created_at: "2026-07-12T00:00:00.000Z"',
      'updated_at: "2026-07-12T00:00:00.000Z"',
      `openkit_entry_id: ${JSON.stringify(knowledgePageId)}`,
      '---',
      'Only current owners can authorize this reviewed task proof.',
      '',
    ].join('\n');
    publishPage(workspaceRoot, `${knowledgePageId}.md`, content);
    const retrieval = await retrieveWorkspaceKnowledge({
      access: {
        ...localRetrievalAccess(dataRoot, store, 'ws_00000000-0000-7000-8000-000000000001'),
        outputThreadId: 'th_00000000-0000-7000-8000-000000000001',
      },
      caller: 'task-mode',
      dataRoot,
      query: 'Reviewed task proof',
      traceId: 'krt_00000000-0000-7844-b67e-28649519a95e',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      now: () => '2026-07-12T00:00:00.000Z',
    });

    expect(retrieval.selected).toContainEqual(
      expect.objectContaining({
        reference: {
          scopeId: workspacePageScope(dataRoot),
          objectId: knowledgePageId,
        },
      })
    );
    const notebookRevision = workspaceNotebook(workspaceRoot).publishedRevision();
    expect(retrieval.notebookRevision).toBe(notebookRevision);
    expect(
      retrieval.selected.find((row) => row.reference.objectId === knowledgePageId)
    ).toMatchObject({
      revision: notebookRevision,
      contentDigest: sha256Digest(content),
      sourceReferences,
    });
    const originalPath = join(workspaceRoot, 'knowledge', 'raw', 'sources', source.id, 'original');
    rmSync(originalPath);
    expect(publishedPage(workspaceRoot, `${knowledgePageId}.md`)).toBe(content);
    const coreDb = openCoreDb(dataRoot);
    try {
      const original = await readWorkspaceSourceFixture({
        dataRoot,
        store,
        coreDb,
        userId: LOCAL_USER_ID,
        workspaceId: source.workspaceId,
        sourceId: source.id,
      });
      expect(original.status).toBe('unavailable');
      expect(JSON.stringify(original)).not.toContain(material);
    } finally {
      coreDb.sqlite.close();
    }
    const afterStore = new FsStore({ dataRoot });
    const readSelection = () =>
      resolveWorkspaceKnowledgeRetrievalPages({
        access: {
          ...localRetrievalAccess(dataRoot, afterStore, 'ws_00000000-0000-7000-8000-000000000001'),
          outputThreadId: 'th_00000000-0000-7000-8000-000000000001',
        },
        caller: 'task-mode',
        dataRoot,
        retrievalTraceRef: retrieval.retrievalTraceRef!,
        workspaceId: source.workspaceId,
      });
    expect(readSelection()).toContainEqual(
      expect.objectContaining({
        contentDigest: sha256Digest(content),
        notebookRevision,
        sourceRefs: sourceReferences,
      })
    );
    // Construct the narrower current canonical fixture; mutating a disposable native read projection cannot change authority.
    const sourceDb = openWorkspaceDb(dataRoot, source.workspaceId);
    try {
      expect(
        sourceDb.sqlite
          .prepare(
            "UPDATE control_threads SET revision=revision+1,record_json=json_set(record_json,'$.visibility','private','$.privateOwnerUserId',?) WHERE id=?"
          )
          .run(LOCAL_USER_ID, sourceThread.id).changes
      ).toBe(1);
    } finally {
      sourceDb.sqlite.close();
    }

    expect(() =>
      resolveWorkspaceKnowledgeRetrievalPages({
        access: {
          ...localRetrievalAccess(dataRoot, afterStore, 'ws_00000000-0000-7000-8000-000000000001'),
          outputThreadId: 'th_00000000-0000-7000-8000-000000000001',
        },
        caller: 'task-mode',
        dataRoot,
        retrievalTraceRef: retrieval.retrievalTraceRef!,
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      })
    ).toThrowError(
      expect.objectContaining({
        code: 'workspace_access_denied',
        status: 403,
        message: 'Knowledge trace or source is unavailable.',
      })
    );
    expect(existsSync(originalPath)).toBe(false);
    expect(publishedPage(workspaceRoot, `${knowledgePageId}.md`)).toBe(content);
  });

  it('does not expose unpublished physical page identity from accepted metadata', async () => {
    const dataRoot = createDataRoot();
    const store = await createDemoStore({ dataRoot });
    const workspaceRoot = join(dataRoot, 'workspaces', 'ws_00000000-0000-7000-8000-000000000001');
    const knowledgePageId = 'accepted-without-proof';
    const content = [
      '---',
      'type: "KnowledgePage"',
      'title: "Accepted page without proof"',
      `schema_version: "${DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_VERSION}"`,
      'openkit_status: "active"',
      'status: "stable"',
      'scope: {kind: workspace, workspaceId: ws_00000000-0000-7000-8000-000000000001}',
      'required_features: [openkit.knowledge-owner-scope.v1, openkit.knowledge-git-notebook.v1]',
      'source_refs: []',
      'review_state: "accepted"',
      'sensitivity: "normal"',
      'freshness: "current"',
      'created_at: "2026-07-12T00:00:00.000Z"',
      'updated_at: "2026-07-12T00:00:00.000Z"',
      `openkit_entry_id: ${JSON.stringify(knowledgePageId)}`,
      '---',
      'This accepted page must not become retrievable without its authority proof.',
      '',
    ].join('\n');
    const physicalPagesRoot = join(workspaceRoot, 'knowledge', 'pages');
    mkdirSync(physicalPagesRoot, { recursive: true });
    writeFileSync(join(physicalPagesRoot, `${knowledgePageId}.md`), content);

    const retrieval = await retrieveWorkspaceKnowledge({
      access: {
        ...localRetrievalAccess(dataRoot, store, 'ws_00000000-0000-7000-8000-000000000001'),
        outputThreadId: 'th_00000000-0000-7000-8000-000000000001',
      },
      caller: 'task-mode',
      dataRoot,
      pinnedReferences: [
        {
          scopeId: workspacePageScope(dataRoot),
          objectId: knowledgePageId,
        },
      ],
      query: 'accepted page',
      traceId: 'krt_00000000-0000-72e4-a657-4a9a30f3569e',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      now: () => '2026-07-12T00:00:00.000Z',
    });
    const validationIndex = JSON.parse(
      readFileSync(join(workspaceRoot, 'indexes', 'knowledge-validation.json'), 'utf8')
    ) as { records: Array<{ conceptId: string; indexed: boolean }> };

    expect(retrieval.selected).toEqual([]);
    expect(retrieval.excluded).toEqual([
      {
        reference: {
          scopeId: workspacePageScope(dataRoot),
          objectId: knowledgePageId,
        },
        revision: workspaceNotebook(workspaceRoot).publishedRevision(),
        contentDigest: null,
        sourceReferences: [],
        reason: 'source_unavailable',
      },
    ]);
    expect(
      validationIndex.records.find((record) => record.conceptId === knowledgePageId)
    ).toBeUndefined();
    expect(JSON.stringify(validationIndex)).not.toContain(knowledgePageId);
    expect(JSON.stringify(retrieval)).not.toContain('Accepted page without proof');
    expect(JSON.stringify(retrieval)).not.toContain(content);
    expect(JSON.stringify(retrieval)).not.toContain(sha256Digest(content));
  });

  it('publishes one immutable trace beside an interrupted temporary file', async () => {
    const dataRoot = createDataRoot();
    const store = createTestStore({ dataRoot });
    const workspace = await store.createWorkspace(
      'Retrieval trace recovery',
      notebookInitialization()
    );
    const thread = await store.createThread(workspace.id, 'Retrieval owner');
    const workspaceRoot = join(dataRoot, 'workspaces', workspace.id);
    const traceRoot = join(workspaceRoot, 'threads', thread.id, 'retrieval-traces');
    mkdirSync(traceRoot, { recursive: true });
    const interruptedPath = join(traceRoot, '.krt_00000000-0000-7b84-9036-54ad1961c1f0.tmp');
    writeFileSync(interruptedPath, '{"interrupted":true');
    const input = {
      access: { ...localRetrievalAccess(dataRoot, store, workspace.id), outputThreadId: thread.id },
      dataRoot,
      workspaceId: workspace.id,
      caller: 'task-mode' as const,
      query: 'canonical recovery',
      now: () => '2026-07-12T00:00:00.000Z',
    };
    const firstTraceId = 'krt_00000000-0000-780e-b78f-51422afca1e9';

    const first = await retrieveWorkspaceKnowledge({ ...input, traceId: firstTraceId });
    const tracePath = join(traceRoot, `${firstTraceId}.json`);
    expect(
      KnowledgeRetrievalTraceSchema.parse(
        readRetrievalTrace(workspaceRoot, first.retrievalTraceRef!)
      )
    ).toEqual(expect.objectContaining({ traceId: firstTraceId }));
    expect(JSON.parse(readFileSync(tracePath, 'utf8')).schemaVersion).toBe(1);
    expect(first.retrievalTraceRef).toEqual({
      scopeId: `retrieval-trace/thread/${workspace.id}/${thread.id}`,
      objectId: firstTraceId,
    });
    expect(readFileSync(interruptedPath, 'utf8')).toBe('{"interrupted":true');
    const before = readFileSync(tracePath);
    await expect(retrieveWorkspaceKnowledge({ ...input, traceId: firstTraceId })).rejects.toThrow(
      'Knowledge retrieval trace already exists.'
    );
    expect(readFileSync(tracePath)).toEqual(before);
  });

  it('rejects a symlinked immutable retrieval-trace target without writing outside', async () => {
    const dataRoot = createDataRoot();
    const store = createTestStore({ dataRoot });
    const workspace = await store.createWorkspace(
      'Retrieval trace symlink',
      notebookInitialization()
    );
    const thread = await store.createThread(workspace.id, 'Retrieval owner');
    const traceId = 'krt_00000000-0000-77b7-88ff-44dd0f21d48d';
    const tracePath = join(
      dataRoot,
      'workspaces',
      workspace.id,
      'threads',
      thread.id,
      'retrieval-traces',
      `${traceId}.json`
    );
    const outsideRoot = mkdtempSync(join(tmpdir(), 'openkit-index-trace-outside-'));
    fixtureRoots.push(outsideRoot);
    const outsidePath = join(outsideRoot, 'sentinel.json');
    const input = {
      access: { ...localRetrievalAccess(dataRoot, store, workspace.id), outputThreadId: thread.id },
      dataRoot,
      workspaceId: workspace.id,
      caller: 'task-mode' as const,
      query: 'canonical symlink',
      now: () => '2026-07-12T00:00:00.000Z',
    };

    mkdirSync(join(tracePath, '..'), { recursive: true });
    writeFileSync(outsidePath, 'untouched\n');
    symlinkSync(outsidePath, tracePath);

    await expect(retrieveWorkspaceKnowledge({ ...input, traceId })).rejects.toThrow();
    expect(readFileSync(outsidePath, 'utf8')).toBe('untouched\n');
  });

  it('fails closed when the workspace projection is missing', () => {
    const dataRoot = createDataRoot();

    expect(() =>
      rebuildWorkspaceDerivedIndexes({ dataRoot, workspaceId: testEntityId('ws', 'missing') })
    ).toThrow(`Native Workspace metadata is missing: ${testEntityId('ws', 'missing')}`);
  });

  it('rejects a symlinked canonical subtree instead of reading external content', async () => {
    const dataRoot = createDataRoot();
    await createDemoStore({ dataRoot });
    const pagesRoot = join(
      dataRoot,
      'workspaces',
      'ws_00000000-0000-7000-8000-000000000001',
      'knowledge',
      'notebook.git'
    );
    const outsidePagesRoot = mkdtempSync(join(tmpdir(), 'openkit-outside-pages-'));

    // A valid repository makes this a symlink refusal rather than an invalid-Git refusal.
    cpSync(pagesRoot, outsidePagesRoot, { recursive: true });
    writeFileSync(join(outsidePagesRoot, 'outside.md'), 'External content must not be indexed.\n');
    rmSync(pagesRoot, { recursive: true });
    fixtureRoots.push(outsidePagesRoot);
    symlinkSync(outsidePagesRoot, pagesRoot, 'dir');

    expect(() =>
      rebuildWorkspaceDerivedIndexes({
        dataRoot,
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      })
    ).toThrow();
  });

  it('rejects a symlinked indexes directory without deleting its external target', async () => {
    const dataRoot = createDataRoot();
    await createDemoStore({ dataRoot });
    const indexesRoot = join(
      dataRoot,
      'workspaces',
      'ws_00000000-0000-7000-8000-000000000001',
      'indexes'
    );
    const outsideIndexesRoot = mkdtempSync(join(tmpdir(), 'openkit-outside-indexes-'));
    fixtureRoots.push(outsideIndexesRoot);
    const sentinelPath = join(outsideIndexesRoot, 'sentinel.txt');

    writeFileSync(sentinelPath, 'outside sentinel\n');
    rmSync(indexesRoot, { recursive: true });
    symlinkSync(outsideIndexesRoot, indexesRoot, 'dir');

    let failure: unknown = null;
    try {
      rebuildWorkspaceDerivedIndexes({
        dataRoot,
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      });
    } catch (error) {
      failure = error;
    }

    expect({
      rejected: failure instanceof Error,
      sentinel: existsSync(sentinelPath) ? readFileSync(sentinelPath, 'utf8') : null,
    }).toEqual({ rejected: true, sentinel: 'outside sentinel\n' });
  });

  it('rebuilds validation reports for file-backed knowledge pages', async () => {
    const dataRoot = createDataRoot();
    await createDemoStore({ dataRoot });
    const workspaceRoot = join(dataRoot, 'workspaces', 'ws_00000000-0000-7000-8000-000000000001');
    const timestamp = '2026-07-07T00:00:00.000Z';

    publishPage(
      workspaceRoot,
      'valid.md',
      [
        '---',
        'type: "KnowledgePage"',
        'title: "Valid knowledge"',
        `schema_version: "${DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_VERSION}"`,
        'openkit_status: "active"',
        'status: "stable"',
        'scope: {kind: workspace, workspaceId: ws_00000000-0000-7000-8000-000000000001}',
        'required_features: [openkit.knowledge-owner-scope.v1, openkit.knowledge-git-notebook.v1]',
        'source_refs: []',
        'review_state: "user-authored"',
        'sensitivity: "normal"',
        'freshness: "current"',
        `created_at: "${timestamp}"`,
        `updated_at: "${timestamp}"`,
        '---',
        'Valid body.',
        '',
      ].join('\n')
    );
    publishPage(
      workspaceRoot,
      'missing-field.md',
      [
        '---',
        'type: "KnowledgePage"',
        'title: "Missing field knowledge"',
        `schema_version: "${DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_VERSION}"`,
        'openkit_status: "active"',
        'status: "stable"',
        'scope: {kind: workspace, workspaceId: ws_00000000-0000-7000-8000-000000000001}',
        'required_features: [openkit.knowledge-owner-scope.v1, openkit.knowledge-git-notebook.v1]',
        'source_refs: []',
        'review_state: "accepted"',
        'sensitivity: "normal"',
        'freshness: "current"',
        `created_at: "${timestamp}"`,
        '---',
        'Invalid body.',
        '',
      ].join('\n')
    );
    publishPage(
      workspaceRoot,
      'missing-source.md',
      [
        '---',
        'type: "KnowledgePage"',
        'title: "Missing source knowledge"',
        `schema_version: "${DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_VERSION}"`,
        'openkit_status: "active"',
        'status: "stable"',
        'scope: {kind: workspace, workspaceId: ws_00000000-0000-7000-8000-000000000001}',
        'required_features: [openkit.knowledge-owner-scope.v1, openkit.knowledge-git-notebook.v1]',
        'source_refs: ["source:ks_missing"]',
        'review_state: "accepted"',
        'sensitivity: "normal"',
        'freshness: "current"',
        `created_at: "${timestamp}"`,
        `updated_at: "${timestamp}"`,
        '---',
        'Missing source body.',
        '',
      ].join('\n')
    );

    rebuildWorkspaceDerivedIndexes({
      dataRoot,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });

    expect(
      JSON.parse(readFileSync(join(workspaceRoot, 'indexes', 'knowledge-validation.json'), 'utf8'))
    ).toMatchObject({
      schemaVersion: 1,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      records: expect.arrayContaining([
        expect.objectContaining({
          conceptId: 'valid',
          conformance: 'scope-schema-valid',
          indexed: true,
          errors: [],
        }),
        expect.objectContaining({
          conceptId: 'missing-field',
          conformance: 'OKF-compatible',
          indexed: false,
          errors: expect.arrayContaining([
            expect.objectContaining({
              code: 'profile.missing_required_field',
              field: 'updated_at',
            }),
          ]),
        }),
        expect.objectContaining({
          conceptId: 'missing-source',
          conformance: 'scope-schema-valid',
          indexed: false,
          errors: expect.arrayContaining([
            expect.objectContaining({
              code: 'reference.unresolved_source',
              field: 'source_refs',
            }),
          ]),
        }),
      ]),
    });
  });

  it('uses the workspace schema when rebuilding extension knowledge pages', async () => {
    const dataRoot = createDataRoot();
    const store = await createDemoStore({ dataRoot });
    publishFixturePage(dataRoot, 'ws_00000000-0000-7000-8000-000000000001', {
      title: 'Seed knowledge',
      content: 'Seed body.',
    });
    const workspaceRoot = join(dataRoot, 'workspaces', 'ws_00000000-0000-7000-8000-000000000001');
    const access = localRetrievalAccess(dataRoot, store, 'ws_00000000-0000-7000-8000-000000000001');
    const app = createApp({ dataRoot, coreDb: access.coreDb, store });
    const selected = readTestWorkspaceNotebookSelection(
      dataRoot,
      'ws_00000000-0000-7000-8000-000000000001'
    );
    const schemaText = selected.scopeSchemaText.replace(
      /^allowed_types: (.+)$/m,
      (_line, values: string) =>
        `allowed_types: ${JSON.stringify([...JSON.parse(values), 'RepoConvention'])}`
    );
    const preview = await app.request(
      ...operationRequest(
        'knowledge.schema.preview',
        {
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          baseRevision: selected.head.notebookCommit,
          schemaText,
        },
        { body: JSON.stringify({ requestId: randomUUID() }) }
      )
    );
    expect(preview.status, await preview.clone().text()).toBe(200);
    const reviewedReport = await preview.json();
    const applied = await app.request(
      ...operationRequest(
        'knowledge.schema.apply',
        {
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          baseRevision: selected.head.notebookCommit,
          schemaText,
          reviewedReport,
        },
        { body: JSON.stringify({ requestId: randomUUID() }) }
      )
    );
    expect(applied.status, await applied.clone().text()).toBe(200);
    expect(
      readTestWorkspaceNotebookSelection(dataRoot, 'ws_00000000-0000-7000-8000-000000000001')
        .scopeSchemaText
    ).toBe(schemaText);
    publishPage(
      workspaceRoot,
      'repo.md',
      [
        '---',
        'type: "RepoConvention"',
        'title: "Repo convention"',
        `schema_version: "${DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_VERSION}"`,
        'openkit_status: "active"',
        'status: "stable"',
        'scope: {kind: workspace, workspaceId: ws_00000000-0000-7000-8000-000000000001}',
        'required_features: [openkit.knowledge-owner-scope.v1, openkit.knowledge-git-notebook.v1]',
        'source_refs: []',
        'review_state: "user-authored"',
        'sensitivity: "normal"',
        'freshness: "current"',
        'created_at: "2026-07-07T00:00:00.000Z"',
        'updated_at: "2026-07-07T00:00:00.000Z"',
        '---',
        'Extension schema body.',
        '',
      ].join('\n')
    );

    rebuildWorkspaceDerivedIndexes({
      dataRoot,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });

    const validation = JSON.parse(
      readFileSync(join(workspaceRoot, 'indexes', 'knowledge-validation.json'), 'utf8')
    ) as { records: Array<{ conceptId: string; indexed: boolean; title?: string }> };

    expect(validation.records).toContainEqual(
      expect.objectContaining({ conceptId: 'repo', indexed: true, title: 'Repo convention' })
    );
  });

  it('does not rebuild knowledge pages when the workspace schema is invalid', async () => {
    const dataRoot = createDataRoot();
    await createDemoStore({ dataRoot });
    publishFixturePage(dataRoot, 'ws_00000000-0000-7000-8000-000000000001', {
      title: 'Schema blocked knowledge',
      content: 'This body should not be indexed.',
    });
    const workspaceRoot = join(dataRoot, 'workspaces', 'ws_00000000-0000-7000-8000-000000000001');
    rebuildWorkspaceDerivedIndexes({
      dataRoot,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    const indexesRoot = join(workspaceRoot, 'indexes');
    const originalIndexes = readIndexBytes(indexesRoot);
    const selected = readTestWorkspaceNotebookSelection(
      dataRoot,
      'ws_00000000-0000-7000-8000-000000000001'
    );
    const schemaPath = join(
      workspaceRoot,
      'knowledge',
      'content',
      selected.head.schemaContent.reference.locator.path
    );
    const originalSchema = readFileSync(schemaPath);
    chmodSync(schemaPath, 0o644);
    try {
      writeFileSync(schemaPath, `schema_version: "${DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_VERSION}"\n`);
      // SQL binds immutable schema bytes. A malformed selected schema must refuse before any index write.
      expect(() =>
        rebuildWorkspaceDerivedIndexes({
          dataRoot,
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        })
      ).toThrowError(expect.objectContaining({ code: 'recovery_required' }));
      expect(readIndexBytes(indexesRoot)).toEqual(originalIndexes);
    } finally {
      writeFileSync(schemaPath, originalSchema);
      chmodSync(schemaPath, 0o444);
    }
  });

  it('requires active knowledge page source references to resolve to registered records', async () => {
    const dataRoot = createDataRoot();
    const store = await createDemoStore({ dataRoot });
    const workspaceRoot = join(dataRoot, 'workspaces', 'ws_00000000-0000-7000-8000-000000000001');
    const timestamp = '2026-07-07T00:00:00.000Z';
    const knowledge = publishFixturePage(dataRoot, 'ws_00000000-0000-7000-8000-000000000001', {
      title: 'Registered knowledge',
      content: 'Registered knowledge body.',
    });

    const source = await captureIndexSource(
      dataRoot,
      store,
      {
        id: 'ks_00000000-0000-7e28-9211-1f67fd14ca84',
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        kind: 'document',
        title: 'Registered source',
        uri: null,
        contentDigest: sha256Digest('Registered capture evidence.'),
        originatingThreadId: null,
        originatingTurnId: null,
        originatingFileId: null,
        capturedAt: timestamp,
        createdAt: timestamp,
        updatedAt: timestamp,
      },
      'Registered capture evidence.'
    );
    publishPage(
      workspaceRoot,
      'source-backed.md',
      [
        '---',
        'type: "KnowledgePage"',
        'title: "Source-backed knowledge"',
        `schema_version: "${DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_VERSION}"`,
        'openkit_status: "active"',
        'status: "stable"',
        'scope: {kind: workspace, workspaceId: ws_00000000-0000-7000-8000-000000000001}',
        'required_features: [openkit.knowledge-owner-scope.v1, openkit.knowledge-git-notebook.v1]',
        `source_refs: ${JSON.stringify([`source:${source.id}`])}`,
        'review_state: "user-authored"',
        'sensitivity: "normal"',
        'freshness: "current"',
        `created_at: "${timestamp}"`,
        `updated_at: "${timestamp}"`,
        '---',
        'This source-backed body should be indexed.',
        '',
      ].join('\n')
    );
    publishPage(
      workspaceRoot,
      'knowledge-backed.md',
      [
        '---',
        'type: "KnowledgePage"',
        'title: "Knowledge-backed knowledge"',
        `schema_version: "${DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_VERSION}"`,
        'openkit_status: "active"',
        'status: "stable"',
        'scope: {kind: workspace, workspaceId: ws_00000000-0000-7000-8000-000000000001}',
        'required_features: [openkit.knowledge-owner-scope.v1, openkit.knowledge-git-notebook.v1]',
        `source_refs: ${JSON.stringify([formatReferenceUri({ scopeId: workspacePageScope(dataRoot), objectId: knowledge.id })])}`,
        'review_state: "user-authored"',
        'sensitivity: "normal"',
        'freshness: "current"',
        `created_at: "${timestamp}"`,
        `updated_at: "${timestamp}"`,
        '---',
        'This knowledge-backed body should be indexed.',
        '',
      ].join('\n')
    );
    publishPage(
      workspaceRoot,
      'missing-source.md',
      [
        '---',
        'type: "KnowledgePage"',
        'title: "Missing source knowledge"',
        `schema_version: "${DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_VERSION}"`,
        'openkit_status: "active"',
        'status: "stable"',
        'scope: {kind: workspace, workspaceId: ws_00000000-0000-7000-8000-000000000001}',
        'required_features: [openkit.knowledge-owner-scope.v1, openkit.knowledge-git-notebook.v1]',
        'source_refs: ["source:ks_missing"]',
        'review_state: "user-authored"',
        'sensitivity: "normal"',
        'freshness: "current"',
        `created_at: "${timestamp}"`,
        `updated_at: "${timestamp}"`,
        '---',
        'This missing-source body should not be indexed.',
        '',
      ].join('\n')
    );
    publishPage(
      workspaceRoot,
      'missing-knowledge.md',
      [
        '---',
        'type: "KnowledgePage"',
        'title: "Missing knowledge source"',
        `schema_version: "${DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_VERSION}"`,
        'openkit_status: "active"',
        'status: "stable"',
        'scope: {kind: workspace, workspaceId: ws_00000000-0000-7000-8000-000000000001}',
        'required_features: [openkit.knowledge-owner-scope.v1, openkit.knowledge-git-notebook.v1]',
        `source_refs: ${JSON.stringify([formatReferenceUri({ scopeId: workspacePageScope(dataRoot), objectId: 'kn_missing' })])}`,
        'review_state: "user-authored"',
        'sensitivity: "normal"',
        'freshness: "current"',
        `created_at: "${timestamp}"`,
        `updated_at: "${timestamp}"`,
        '---',
        'This missing-knowledge body should not be indexed.',
        '',
      ].join('\n')
    );
    publishPage(
      workspaceRoot,
      'external-url.md',
      [
        '---',
        'type: "KnowledgePage"',
        'title: "External URL knowledge"',
        `schema_version: "${DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_VERSION}"`,
        'openkit_status: "active"',
        'status: "stable"',
        'scope: {kind: workspace, workspaceId: ws_00000000-0000-7000-8000-000000000001}',
        'required_features: [openkit.knowledge-owner-scope.v1, openkit.knowledge-git-notebook.v1]',
        'source_refs: ["https://example.com/source"]',
        'review_state: "user-authored"',
        'sensitivity: "normal"',
        'freshness: "current"',
        `created_at: "${timestamp}"`,
        `updated_at: "${timestamp}"`,
        '---',
        'This external-url body should be indexed.',
        '',
      ].join('\n')
    );
    publishPage(
      workspaceRoot,
      'invalid-external.md',
      [
        '---',
        'type: "KnowledgePage"',
        'title: "Invalid external source"',
        `schema_version: "${DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_VERSION}"`,
        'openkit_status: "active"',
        'status: "stable"',
        'scope: {kind: workspace, workspaceId: ws_00000000-0000-7000-8000-000000000001}',
        'required_features: [openkit.knowledge-owner-scope.v1, openkit.knowledge-git-notebook.v1]',
        'source_refs: ["not-a-valid-external-reference"]',
        'review_state: "user-authored"',
        'sensitivity: "normal"',
        'freshness: "current"',
        `created_at: "${timestamp}"`,
        `updated_at: "${timestamp}"`,
        '---',
        'This invalid-external body should not be indexed.',
        '',
      ].join('\n')
    );

    rebuildWorkspaceDerivedIndexes({
      dataRoot,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });

    const validation = JSON.parse(
      readFileSync(join(workspaceRoot, 'indexes', 'knowledge-validation.json'), 'utf8')
    ) as { records: Array<{ conceptId: string; indexed: boolean; errors: unknown[] }> };
    const indexedById = new Map(
      validation.records.map((record) => [record.conceptId, record.indexed] as const)
    );
    expect(Object.fromEntries(indexedById)).toMatchObject({
      'source-backed': true,
      'knowledge-backed': true,
      'external-url': true,
      'missing-source': false,
      'missing-knowledge': false,
      'invalid-external': false,
    });
    expect(validation).toMatchObject({
      records: expect.arrayContaining([
        expect.objectContaining({
          conceptId: 'invalid-external',
          indexed: false,
          errors: expect.arrayContaining([
            expect.objectContaining({
              code: 'reference.invalid_external',
              field: 'source_refs',
            }),
          ]),
        }),
      ]),
    });
  });

  it('verifies canonical page-source pins against exact Notebook bytes in every static index', async () => {
    const dataRoot = createDataRoot();
    await createDemoStore({ dataRoot });
    const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
    const workspaceRoot = join(dataRoot, 'workspaces', workspaceId);
    const target = publishFixturePage(dataRoot, workspaceId, {
      title: 'Pinned target',
      content: 'Exact target bytes.',
    });
    const scopeId = workspacePageScope(dataRoot);
    const matchingReference = formatReferenceUri(
      { scopeId, objectId: target.id },
      sha256Digest(publishedPage(workspaceRoot, `${target.id}.md`))
    );
    const mismatchingReference = formatReferenceUri(
      { scopeId, objectId: target.id },
      `sha256:${'0'.repeat(64)}`
    );
    const foreignReference = formatReferenceUri({
      scopeId: `page/workspace/${workspaceId}/kb_00000000-0000-7000-8000-000000000009`,
      objectId: target.id,
    });
    expect(foreignReference).not.toBe(formatReferenceUri({ scopeId, objectId: target.id }));
    const unknownReference = formatReferenceUri({ scopeId, objectId: 'unknown-target' });
    const cases = [
      { reference: matchingReference, targetId: target.id, resolved: true },
      { reference: mismatchingReference, targetId: target.id, resolved: false },
      { reference: foreignReference, targetId: null, resolved: false },
      { reference: unknownReference, targetId: 'unknown-target', resolved: false },
    ].map((testCase) => ({
      ...testCase,
      page: publishFixturePage(dataRoot, workspaceId, {
        title: 'Page-source proof',
        content: `[Target](${target.id}.md)`,
        sourceReferences: [testCase.reference],
      }),
    }));
    rebuildWorkspaceDerivedIndexes({ dataRoot, workspaceId });
    const validation = JSON.parse(
      readFileSync(join(workspaceRoot, 'indexes', 'knowledge-validation.json'), 'utf8')
    );
    const sourceReferences = JSON.parse(
      readFileSync(join(workspaceRoot, 'indexes', 'knowledge-source-refs.json'), 'utf8')
    );
    const links = JSON.parse(
      readFileSync(join(workspaceRoot, 'indexes', 'knowledge-links.json'), 'utf8')
    );
    for (const testCase of cases) {
      expect(validation.records).toContainEqual(
        expect.objectContaining({
          conceptId: testCase.page.id,
          indexed: testCase.resolved,
          errors: testCase.resolved
            ? []
            : expect.arrayContaining([
                expect.objectContaining({ code: 'reference.unresolved_knowledge' }),
              ]),
        })
      );
      expect(sourceReferences.references).toContainEqual({
        conceptId: testCase.page.id,
        path: `knowledge/pages/${testCase.page.id}.md`,
        reference: testCase.reference,
        kind: 'workspace-knowledge',
        targetId: testCase.targetId,
        resolved: testCase.resolved,
      });
      const edge = {
        fromId: testCase.page.id,
        target: `${target.id}.md`,
        toId: target.id,
        resolved: true,
      };
      if (testCase.resolved) expect(links.edges).toContainEqual(edge);
      else expect(links.edges).not.toContainEqual(edge);
    }
  });

  it('rebuilds the knowledge source-reference index from file-backed pages', async () => {
    const dataRoot = createDataRoot();
    const store = await createDemoStore({ dataRoot });
    const workspaceRoot = join(dataRoot, 'workspaces', 'ws_00000000-0000-7000-8000-000000000001');
    const timestamp = '2026-07-07T00:00:00.000Z';
    const knowledge = publishFixturePage(dataRoot, 'ws_00000000-0000-7000-8000-000000000001', {
      title: 'Registered knowledge',
      content: 'Registered knowledge body.',
    });

    await captureIndexSource(
      dataRoot,
      store,
      {
        id: 'ks_00000000-0000-7e28-9211-1f67fd14ca84',
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        kind: 'document',
        title: 'Registered source',
        uri: null,
        contentDigest: sha256Digest('Registered capture evidence.'),
        originatingThreadId: null,
        originatingTurnId: null,
        originatingFileId: null,
        capturedAt: timestamp,
        createdAt: timestamp,
        updatedAt: timestamp,
      },
      'Registered capture evidence.'
    );
    publishPage(
      workspaceRoot,
      'source-reference-index.md',
      [
        '---',
        'type: "KnowledgePage"',
        'title: "Source reference index"',
        `schema_version: "${DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_VERSION}"`,
        'openkit_status: "active"',
        'status: "stable"',
        'scope: {kind: workspace, workspaceId: ws_00000000-0000-7000-8000-000000000001}',
        'required_features: [openkit.knowledge-owner-scope.v1, openkit.knowledge-git-notebook.v1]',
        `source_refs: ${JSON.stringify([
          'source:ks_00000000-0000-7e28-9211-1f67fd14ca84',
          `source:ks_00000000-0000-7e28-9211-1f67fd14ca84@${sha256Digest('Registered capture evidence.')}`,
          formatReferenceUri({ scopeId: workspacePageScope(dataRoot), objectId: knowledge.id }),
          formatReferenceUri(
            { scopeId: workspacePageScope(dataRoot), objectId: knowledge.id },
            `sha256:${'b'.repeat(64)}`
          ),
          'source:ks_00000000-0000-7e65-a399-d53a84c98ecb',
          formatReferenceUri({ scopeId: workspacePageScope(dataRoot), objectId: 'kn_missing' }),
          'https://example.com/source',
          'not-a-valid-external-reference',
        ])}`,
        'review_state: "accepted"',
        'sensitivity: "normal"',
        'freshness: "current"',
        `created_at: "${timestamp}"`,
        `updated_at: "${timestamp}"`,
        '---',
        'Source reference body.',
        '',
      ].join('\n')
    );

    rebuildWorkspaceDerivedIndexes({
      dataRoot,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });

    const sourceReferenceIndex = JSON.parse(
      readFileSync(join(workspaceRoot, 'indexes', 'knowledge-source-refs.json'), 'utf8')
    ) as {
      schemaVersion: number;
      workspaceId: string;
      references: Array<{
        conceptId: string;
        path: string;
        reference: string;
        kind: string;
        targetId: string | null;
        resolved: boolean;
      }>;
    };

    expect(sourceReferenceIndex).toMatchObject({
      schemaVersion: 1,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      references: expect.arrayContaining([
        {
          conceptId: 'source-reference-index',
          path: 'knowledge/pages/source-reference-index.md',
          reference: 'source:ks_00000000-0000-7e28-9211-1f67fd14ca84',
          kind: 'registered-source',
          targetId: 'ks_00000000-0000-7e28-9211-1f67fd14ca84',
          resolved: true,
        },
        {
          conceptId: 'source-reference-index',
          path: 'knowledge/pages/source-reference-index.md',
          reference: `source:ks_00000000-0000-7e28-9211-1f67fd14ca84@${sha256Digest('Registered capture evidence.')}`,
          kind: 'registered-source',
          targetId: 'ks_00000000-0000-7e28-9211-1f67fd14ca84',
          resolved: true,
        },
        {
          conceptId: 'source-reference-index',
          path: 'knowledge/pages/source-reference-index.md',
          reference: formatReferenceUri({
            scopeId: workspacePageScope(dataRoot),
            objectId: knowledge.id,
          }),
          kind: 'workspace-knowledge',
          targetId: knowledge.id,
          resolved: true,
        },
        {
          conceptId: 'source-reference-index',
          path: 'knowledge/pages/source-reference-index.md',
          reference: formatReferenceUri(
            { scopeId: workspacePageScope(dataRoot), objectId: knowledge.id },
            `sha256:${'b'.repeat(64)}`
          ),
          kind: 'workspace-knowledge',
          targetId: knowledge.id,
          resolved: false,
        },
        {
          conceptId: 'source-reference-index',
          path: 'knowledge/pages/source-reference-index.md',
          reference: 'source:ks_00000000-0000-7e65-a399-d53a84c98ecb',
          kind: 'registered-source',
          targetId: 'ks_00000000-0000-7e65-a399-d53a84c98ecb',
          resolved: false,
        },
        {
          conceptId: 'source-reference-index',
          path: 'knowledge/pages/source-reference-index.md',
          reference: formatReferenceUri({
            scopeId: workspacePageScope(dataRoot),
            objectId: 'kn_missing',
          }),
          kind: 'workspace-knowledge',
          targetId: 'kn_missing',
          resolved: false,
        },
        {
          conceptId: 'source-reference-index',
          path: 'knowledge/pages/source-reference-index.md',
          reference: 'https://example.com/source',
          kind: 'external-reference',
          targetId: null,
          resolved: true,
        },
        {
          conceptId: 'source-reference-index',
          path: 'knowledge/pages/source-reference-index.md',
          reference: 'not-a-valid-external-reference',
          kind: 'external-reference',
          targetId: null,
          resolved: false,
        },
      ]),
    });
  });

  it('rebuilds the knowledge link graph from active file-backed pages', async () => {
    const dataRoot = createDataRoot();
    await createDemoStore({ dataRoot });
    const workspaceRoot = join(dataRoot, 'workspaces', 'ws_00000000-0000-7000-8000-000000000001');
    const timestamp = '2026-07-07T00:00:00.000Z';

    publishFixturePage(dataRoot, 'ws_00000000-0000-7000-8000-000000000001', {
      title: 'Seed knowledge',
      content: 'Seed body.',
    });
    publishPage(
      workspaceRoot,
      'alpha.md',
      [
        '---',
        'type: "KnowledgePage"',
        'title: "Alpha knowledge"',
        `schema_version: "${DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_VERSION}"`,
        'openkit_status: "active"',
        'status: "stable"',
        'scope: {kind: workspace, workspaceId: ws_00000000-0000-7000-8000-000000000001}',
        'required_features: [openkit.knowledge-owner-scope.v1, openkit.knowledge-git-notebook.v1]',
        'source_refs: []',
        'review_state: "user-authored"',
        'sensitivity: "normal"',
        'freshness: "current"',
        `created_at: "${timestamp}"`,
        `updated_at: "${timestamp}"`,
        '---',
        'See [Beta](/beta.md), [Missing](./missing.md), and [External](https://example.com).',
        '',
      ].join('\n')
    );
    publishPage(
      workspaceRoot,
      'beta.md',
      [
        '---',
        'type: "KnowledgePage"',
        'title: "Beta knowledge"',
        `schema_version: "${DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_VERSION}"`,
        'openkit_status: "active"',
        'status: "stable"',
        'scope: {kind: workspace, workspaceId: ws_00000000-0000-7000-8000-000000000001}',
        'required_features: [openkit.knowledge-owner-scope.v1, openkit.knowledge-git-notebook.v1]',
        'source_refs: []',
        'review_state: "user-authored"',
        'sensitivity: "normal"',
        'freshness: "current"',
        `created_at: "${timestamp}"`,
        `updated_at: "${timestamp}"`,
        '---',
        'Beta body.',
        '',
      ].join('\n')
    );

    rebuildWorkspaceDerivedIndexes({
      dataRoot,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });

    const graph = JSON.parse(
      readFileSync(join(workspaceRoot, 'indexes', 'knowledge-links.json'), 'utf8')
    ) as {
      schemaVersion: number;
      workspaceId: string;
      edges: Array<{ fromId: string; target: string; toId: string; resolved: boolean }>;
    };

    expect(graph).toMatchObject({
      schemaVersion: 1,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      edges: expect.arrayContaining([
        {
          fromId: 'alpha',
          target: '/beta.md',
          toId: 'beta',
          resolved: true,
        },
        {
          fromId: 'alpha',
          target: './missing.md',
          toId: 'missing',
          resolved: false,
        },
      ]),
    });
    expect(graph.edges).toHaveLength(2);
  });

  it('rebuilds existing workspace indexes during boot scan', async () => {
    const dataRoot = createDataRoot();
    const store = await createDemoStore({ dataRoot });
    await store.createThread('ws_00000000-0000-7000-8000-000000000001', 'Boot rebuild thread');
    const indexesRoot = join(
      dataRoot,
      'workspaces',
      'ws_00000000-0000-7000-8000-000000000001',
      'indexes'
    );
    const retrievalSentinel = join(indexesRoot, 'retrieval', 'CURRENT');
    mkdirSync(indexesRoot, { recursive: true });
    mkdirSync(join(indexesRoot, 'retrieval'));
    writeFileSync(retrievalSentinel, 'kernel-generation\n');
    writeFileSync(join(indexesRoot, 'stale.json'), '{}');

    const results = rebuildExistingWorkspaceDerivedIndexes(dataRoot, {
      now: () => '2026-07-05T00:00:00.000Z',
    });

    expect(results).toEqual(
      expect.arrayContaining([
        {
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          indexPath:
            'workspaces/ws_00000000-0000-7000-8000-000000000001/indexes/knowledge-validation.json',
          itemCount: expect.any(Number),
          removedEntries: ['stale.json'],
        },
      ])
    );
    expect(existsSync(join(indexesRoot, 'stale.json'))).toBe(false);
    expect(readFileSync(retrievalSentinel, 'utf8')).toBe('kernel-generation\n');
    const validation = JSON.parse(
      readFileSync(join(indexesRoot, 'knowledge-validation.json'), 'utf8')
    ) as { rebuiltAt: string; workspaceId: string; records: unknown[] };
    expect(validation).toMatchObject({
      rebuiltAt: '2026-07-05T00:00:00.000Z',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    expect(
      results.find((result) => result.workspaceId === 'ws_00000000-0000-7000-8000-000000000001')
        ?.itemCount
    ).toBe(validation.records.length);
    expect(readdirSync(indexesRoot).sort()).toEqual([
      'knowledge-links.json',
      'knowledge-source-refs.json',
      'knowledge-validation.json',
      'retrieval',
    ]);
  });

  it('skips workspace directories without a canonical projection during boot scan', () => {
    const dataRoot = createDataRoot();
    mkdirSync(join(dataRoot, 'workspaces', 'half-built', 'indexes'), {
      recursive: true,
    });

    expect(rebuildExistingWorkspaceDerivedIndexes(dataRoot)).toEqual([]);
  });

  it('leaves a current derived index set byte-identical during the conditional boot scan', async () => {
    const dataRoot = createDataRoot();
    await createDemoStore({ dataRoot });
    const keptAt = '2026-07-05T00:00:00.000Z';
    const demoIndexes = join(
      dataRoot,
      'workspaces',
      'ws_00000000-0000-7000-8000-000000000001',
      'indexes'
    );
    const quickChatIndexes = join(
      dataRoot,
      'workspaces',
      quickChatWorkspaceIdForUser(LOCAL_USER_ID),
      'indexes'
    );
    writeCurrentDerivedIndexSet(demoIndexes, 'ws_00000000-0000-7000-8000-000000000001', keptAt);
    writeCurrentDerivedIndexSet(
      quickChatIndexes,
      quickChatWorkspaceIdForUser(LOCAL_USER_ID),
      keptAt
    );
    const demoBytes = readIndexBytes(demoIndexes);
    const quickChatBytes = readIndexBytes(quickChatIndexes);

    const results = rebuildInvalidExistingWorkspaceDerivedIndexes(dataRoot, {
      now: () => '2026-07-06T00:00:00.000Z',
    });

    expect(results).toEqual([]);
    expect(readIndexBytes(demoIndexes)).toEqual(demoBytes);
    expect(readIndexBytes(quickChatIndexes)).toEqual(quickChatBytes);
  });

  it.each(invalidDerivedIndexCases)(
    'rebuilds only an index set with $name and keeps a current sibling byte-identical',
    async ({ mutate, throws }) => {
      const dataRoot = createDataRoot();
      await createDemoStore({ dataRoot });
      const keptAt = '2026-07-05T00:00:00.000Z';
      const siblingId = 'ws_00000000-0000-7000-8000-000000000001';
      const badId = quickChatWorkspaceIdForUser(LOCAL_USER_ID);
      const siblingIndexes = join(dataRoot, 'workspaces', siblingId, 'indexes');
      const badIndexes = join(dataRoot, 'workspaces', badId, 'indexes');
      writeCurrentDerivedIndexSet(siblingIndexes, siblingId, keptAt);
      writeCurrentDerivedIndexSet(badIndexes, badId, keptAt);
      const siblingBytes = readIndexBytes(siblingIndexes);
      const outside = mutate(badIndexes);

      if (throws) {
        expect(
          rebuildInvalidExistingWorkspaceDerivedIndexes(dataRoot, {
            now: () => '2026-07-06T00:00:00.000Z',
          })
        ).toEqual([]);
        // Scope isolation must not turn an unsafe index into a successful rebuild.
        expect(() => rebuildWorkspaceDerivedIndexes({ dataRoot, workspaceId: badId })).toThrow(
          /symbolic link/
        );
        expect(lstatSync(join(badIndexes, 'knowledge-links.json')).isSymbolicLink()).toBe(true);
        expect(readlinkSync(join(badIndexes, 'knowledge-links.json'))).toBe(outside);
        expect(outside ? readFileSync(outside, 'utf8') : null).toBe('outside sentinel\n');
      } else {
        expect(
          rebuildInvalidExistingWorkspaceDerivedIndexes(dataRoot, {
            now: () => '2026-07-06T00:00:00.000Z',
          }).map((result) => result.workspaceId)
        ).toEqual([badId]);
        expect(
          JSON.parse(readFileSync(join(badIndexes, 'knowledge-validation.json'), 'utf8'))
        ).toMatchObject({
          rebuiltAt: '2026-07-06T00:00:00.000Z',
          schemaVersion: 1,
          workspaceId: badId,
        });
      }

      expect(readIndexBytes(siblingIndexes)).toEqual(siblingBytes);
    }
  );

  it('rebuilds stale nonlexical indexes before kernel retrieval reads canonical pages', async () => {
    const dataRoot = createDataRoot();
    const store = await createDemoStore({ dataRoot });
    const indexesRoot = join(
      dataRoot,
      'workspaces',
      'ws_00000000-0000-7000-8000-000000000001',
      'indexes'
    );
    writeCurrentDerivedIndexSet(
      indexesRoot,
      'ws_00000000-0000-7000-8000-000000000001',
      '1999-01-01T00:00:00.000Z'
    );
    rebuildWorkspaceDerivedIndexes({
      dataRoot,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      now: () => '2026-07-05T00:00:00.000Z',
    });

    const retrieval = await retrieveWorkspaceKnowledge({
      access: localRetrievalAccess(dataRoot, store, 'ws_00000000-0000-7000-8000-000000000001'),
      caller: 'app-api',
      dataRoot,
      limit: 5,
      now: () => '2026-07-05T00:00:00.000Z',
      query: 'protocol',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });

    expect(retrieval.selected).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          reference: {
            scopeId: workspacePageScope(dataRoot),
            objectId: 'mem_project',
          },
        }),
      ])
    );
    expect(
      JSON.parse(readFileSync(join(indexesRoot, 'knowledge-validation.json'), 'utf8'))
    ).toMatchObject({
      rebuiltAt: '2026-07-05T00:00:00.000Z',
      schemaVersion: 1,
    });
  });
});

/** One invalid boot-scan fixture and whether its scope-local rebuild must refuse. */
interface InvalidDerivedIndexCase {
  /** Case name interpolated into the test title. */
  name: string;
  /** Mutates a current index directory. Returns an outside sentinel path when one exists. */
  mutate: (indexesRoot: string) => string | undefined;
  /** Whether direct rebuilding must throw while the outer scan contains the failure. */
  throws?: boolean;
}

const invalidDerivedIndexCases: InvalidDerivedIndexCase[] = [
  {
    name: 'a missing directory',
    mutate: (indexesRoot) => {
      rmSync(indexesRoot, { recursive: true });
      return undefined;
    },
  },
  {
    name: 'a missing file',
    mutate: (indexesRoot) => {
      rmSync(join(indexesRoot, 'knowledge-links.json'));
      return undefined;
    },
  },
  {
    name: 'an extra file',
    mutate: (indexesRoot) => {
      writeFileSync(join(indexesRoot, 'extra.json'), '{}\n');
      return undefined;
    },
  },
  {
    name: 'a symlinked child',
    throws: true,
    mutate: (indexesRoot) => {
      const outsideRoot = mkdtempSync(join(tmpdir(), 'openkit-outside-index-file-'));
      fixtureRoots.push(outsideRoot);
      const sentinelPath = join(outsideRoot, 'sentinel.txt');
      writeFileSync(sentinelPath, 'outside sentinel\n');
      rmSync(join(indexesRoot, 'knowledge-links.json'));
      symlinkSync(sentinelPath, join(indexesRoot, 'knowledge-links.json'));
      return sentinelPath;
    },
  },
  {
    name: 'unparseable JSON',
    mutate: (indexesRoot) => {
      writeFileSync(join(indexesRoot, 'knowledge-links.json'), '{\n');
      return undefined;
    },
  },
  {
    name: 'non-object JSON',
    mutate: (indexesRoot) => {
      writeFileSync(join(indexesRoot, 'knowledge-links.json'), '[]\n');
      return undefined;
    },
  },
  {
    name: 'a wrong schemaVersion',
    mutate: (indexesRoot) => {
      editDerivedIndex(indexesRoot, 'knowledge-validation.json', (record) => {
        record.schemaVersion = 2;
      });
      return undefined;
    },
  },
  {
    name: 'a wrong workspaceId',
    mutate: (indexesRoot) => {
      editDerivedIndex(indexesRoot, 'knowledge-links.json', (record) => {
        record.workspaceId = 'ws_00000000-0000-71f5-922f-6fd42f52f580';
      });
      return undefined;
    },
  },
  {
    name: 'a missing collection array',
    mutate: (indexesRoot) => {
      editDerivedIndex(indexesRoot, 'knowledge-validation.json', (record) => {
        delete record.records;
      });
      return undefined;
    },
  },
];

/**
 * Writes the three current nonlexical derived index files with empty collections.
 *
 * @param indexesRoot Index directory to replace.
 * @param workspaceId Workspace id stored in each file.
 * @param rebuiltAt Deterministic rebuild timestamp.
 */
function writeCurrentDerivedIndexSet(
  indexesRoot: string,
  workspaceId: string,
  rebuiltAt: string
): void {
  mkdirSync(indexesRoot, { recursive: true });
  const notebookRevision = workspaceNotebook(dirname(indexesRoot)).publishedRevision();
  const header = { schemaVersion: 1, workspaceId, rebuiltAt, notebookRevision };
  const files: Record<string, unknown> = {
    'knowledge-links.json': { ...header, edges: [] },
    'knowledge-validation.json': { ...header, records: [] },
    'knowledge-source-refs.json': { ...header, references: [] },
  };

  for (const [name, value] of Object.entries(files)) {
    writeFileSync(join(indexesRoot, name), `${JSON.stringify(value, null, 2)}\n`);
  }
}

/**
 * Reads direct index-file bytes in file-name order.
 *
 * @param indexesRoot Index directory.
 * @returns File name and exact bytes.
 */
function readIndexBytes(indexesRoot: string): Array<[string, Buffer]> {
  return readdirSync(indexesRoot)
    .sort()
    .map((name) => [name, readFileSync(join(indexesRoot, name))] as [string, Buffer]);
}

/**
 * Edits one derived index JSON object in place.
 *
 * @param indexesRoot Index directory.
 * @param name File name.
 * @param edit Mutation applied to the parsed object.
 */
function editDerivedIndex(
  indexesRoot: string,
  name: string,
  edit: (record: Record<string, unknown>) => void
): void {
  const path = join(indexesRoot, name);
  const record = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  edit(record);
  writeFileSync(path, `${JSON.stringify(record, null, 2)}\n`);
}

/** Resolves the established base of the demo Workspace used by these index fixtures. */
function workspacePageScope(dataRoot: string): string {
  const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
  return `page/workspace/${workspaceId}/${readDefaultKnowledgeBaseId({ dataRoot, scope: { kind: 'workspace', workspaceId } })}`;
}
