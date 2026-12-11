import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  createOpenKitAccessTokenRecord,
  revokeOpenKitAccessTokenRecord,
} from './auth/access-token-store.js';
import { createRuntimeConfigManager } from './config/runtime-config.js';
import { KnowledgeNotebook } from './knowledge/notebook.js';
import { readSourcePointers } from './knowledge/source-pointers.js';
import { FsStore } from './lib/store.js';
import { shutdownControlStoreWorkerClient } from './storage/control-store-worker-client.js';
import { openCoreDb, openWorkspaceDb } from './storage/db.js';
import { applyMigrations, applyScopedMigrations } from './storage/migrate.js';
import { readAdmittedWorkspaceKnowledgeSelection } from './storage/workspace-file-records.js';
import { createAppWithLocalIdentity } from './test-support/app.js';
import { DEMO_WORKSPACE_ID, seedDemoWorkspace } from './test-support/demo-store.js';
import {
  ensureLocalUser,
  FIXTURE_LOCAL_USER_ID as LOCAL_USER_ID,
} from './test-support/local-user.js';
import { recordWorkspaceOwnerMembership } from './test-support/workspace-membership.js';

const fixtures: Array<Awaited<ReturnType<typeof fixture>>> = [];

/** Compose actual public admission, Store, SQLite and Git through the existing fresh-scope initializer. */
async function fixture(snapshotRoot?: string) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-notebook-history-'));
  if (snapshotRoot) cpSync(snapshotRoot, dataRoot, { recursive: true });
  const coreDb = openCoreDb(dataRoot);
  try {
    applyMigrations(coreDb);
    ensureLocalUser(coreDb);
    const store = new FsStore({ dataRoot });
    // Seed only the Workspace whose Notebook history this fixture exercises.
    if (!snapshotRoot) await seedDemoWorkspace(store);
    recordWorkspaceOwnerMembership({
      coreDb,
      workspaceId: DEMO_WORKSPACE_ID,
      ownerUserId: LOCAL_USER_ID,
    });
    const workspaceDb = openWorkspaceDb(dataRoot, DEMO_WORKSPACE_ID);
    applyScopedMigrations(workspaceDb);
    const f = {
      dataRoot,
      coreDb,
      store,
      workspaceDb,
      app: createAppWithLocalIdentity({ coreDb, dataRoot, store }),
      repositoryPath: join(dataRoot, 'workspaces', DEMO_WORKSPACE_ID, 'knowledge', 'notebook.git'),
    };
    fixtures.push(f);
    return f;
  } catch (error) {
    await shutdownControlStoreWorkerClient();
    coreDb.sqlite.close();
    rmSync(dataRoot, { recursive: true, force: true });
    throw error;
  }
}

/** Fix page expectations from the accepted v1 profile, including unknown metadata that must survive. */
function page(id: string, body: string, source: string): string {
  return [
    '---',
    'type: KnowledgePage',
    `title: ${JSON.stringify(id)}`,
    'schema_version: openkit-scope-knowledge-schema-v1',
    'required_features: [ openkit.knowledge-owner-scope.v1, openkit.knowledge-git-notebook.v1 ]',
    'openkit_status: active',
    'status: stable',
    `scope: { kind: workspace, workspaceId: ${DEMO_WORKSPACE_ID} }`,
    `source_refs: [ ${JSON.stringify(source)} ]`,
    'review_state: accepted',
    'sensitivity: normal',
    'freshness: current',
    `openkit_entry_id: ${id}`,
    'created_at: "2026-10-16T00:00:00.000Z"',
    'updated_at: "2026-10-16T00:00:00.000Z"',
    'custom: { preserved: [ one, two ] }',
    '---',
    body,
    '',
  ].join('\n');
}

/** Independent raw Git observation of the actual published owner. */
function git(f: Awaited<ReturnType<typeof fixture>>, ...args: string[]) {
  return execFileSync('git', ['--git-dir', f.repositoryPath, ...args], {
    encoding: 'utf8',
  }).trimEnd();
}

/** Reads the current Workspace Notebook authority from the admitted SQL selection. */
function currentRevision(f: Awaited<ReturnType<typeof fixture>>): string {
  return readAdmittedWorkspaceKnowledgeSelection(
    join(f.dataRoot, 'workspaces', DEMO_WORKSPACE_ID),
    DEMO_WORKSPACE_ID
  ).head.notebookCommit;
}
/** Existing native route; request identity uses the common command header. */
async function call(
  f: Awaited<ReturnType<typeof fixture>>,
  operation: string,
  input: Record<string, unknown>
) {
  const { requestId, ...body } = input;
  const response = await f.app.request(`/api/app/operations/${operation}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(requestId ? { 'x-openkit-request-id': String(requestId) } : {}),
    },
    body: JSON.stringify({ workspaceId: DEMO_WORKSPACE_ID, ...body }),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: response.headers.get('content-type')?.includes('application/json')
      ? JSON.parse(text)
      : text,
  };
}
/** Closes incomplete suite setup as well as case-local owners. */
async function cleanupFixtures() {
  await shutdownControlStoreWorkerClient();
  for (const f of fixtures.splice(0)) {
    if (f.workspaceDb.sqlite.open) f.workspaceDb.sqlite.close();
    if (f.coreDb.sqlite.open) f.coreDb.sqlite.close();
    rmSync(f.dataRoot, { recursive: true, force: true });
  }
}
afterEach(cleanupFixtures);

/** Seed through current native source admission and fixed-base publication. */
async function seed(f: Awaited<ReturnType<typeof fixture>>) {
  const rootRevision = currentRevision(f);
  const source = await call(f, 'knowledge.source.register', {
    requestId: randomUUID(),
    kind: 'document',
    title: 'Synthetic source',
    content: 'Independent evidence.',
  });
  expect(source.status, JSON.stringify(source.body)).toBe(200);
  const reference = `source:${source.body.source.id}@${source.body.source.contentDigest}`;
  const original = page('alpha', 'Original exact bytes.\n', reference);
  const initial = currentRevision(f);
  const proposal = await call(f, 'knowledge.proposal.draft', {
    requestId: randomUUID(),
    baseRevision: initial,
    knowledgePageId: 'alpha',
    canonicalPageBytes: original,
    contentDigest: `sha256:${createHash('sha256').update(original).digest('hex')}`,
    sourceReferences: [reference],
    rationale: 'Original human text',
    confidence: 0.9,
  });
  expect(proposal.status, JSON.stringify(proposal.body)).toBe(200);
  const saved = proposal.body.proposal;
  const proposalDigest = f.store.knowledgeProposalDigest(DEMO_WORKSPACE_ID, saved.id);
  const first = await call(f, 'knowledge.proposal.decide', {
    requestId: randomUUID(),
    proposalId: saved.id,
    decision: 'accepted',
    baseRevision: initial,
    candidateRevision: saved.candidateRevision,
    proposalDigest,
  });
  expect(first.status, JSON.stringify(first.body)).toBe(200);
  return {
    original,
    reference,
    rootRevision,
    sourceId: source.body.source.id,
    initial,
    revision: saved.candidateRevision,
  };
}

describe('native Workspace Notebook history and restore', () => {
  let originalSnapshotRoot: string;
  let original: Awaited<ReturnType<typeof seed>>;
  // Share the closed native admission prefix; every mutation uses an independent copy.
  beforeAll(async () => {
    const f = await fixture();
    original = await seed(f);
    await shutdownControlStoreWorkerClient();
    f.workspaceDb.sqlite.close();
    f.coreDb.sqlite.close();
    originalSnapshotRoot = f.dataRoot;
    fixtures.splice(fixtures.indexOf(f), 1);
  }, 60_000);
  afterAll(async () => {
    await cleanupFixtures();
    if (originalSnapshotRoot) rmSync(originalSnapshotRoot, { recursive: true, force: true });
  });
  describe('exact history, diff and restore', () => {
    let snapshotRoot: string;
    let restoredSnapshotRoot: string;
    let restoreInput: {
      requestId: string;
      baseRevision: string;
      fromRevision: string;
      pageIds: string[];
      summary: string;
    };
    let restoreResult: Awaited<ReturnType<typeof call>>;
    let s: Awaited<ReturnType<typeof seed>>;
    let restored: string;
    let updated: string;
    let baseRevision: string;
    beforeAll(async () => {
      const f = await fixture(originalSnapshotRoot);
      s = original;
      restored = s.original.replace('review_state: accepted', 'review_state: user-authored');
      updated = restored.replace('Original exact bytes.', 'Later exact bytes.');
      const edit = await call(f, 'knowledge.notebook.update', {
        requestId: randomUUID(),
        baseRevision: s.revision,
        changes: [{ path: 'alpha.md', content: updated }],
        summary: 'Later human text',
      });
      expect(edit.status, JSON.stringify(edit.body)).toBe(200);
      baseRevision = edit.body.notebookRevision;
      // Close both databases before copying; the baseline is never mutated by a case.
      await shutdownControlStoreWorkerClient();
      f.workspaceDb.sqlite.close();
      f.coreDb.sqlite.close();
      snapshotRoot = f.dataRoot;
      fixtures.splice(fixtures.indexOf(f), 1);
      restoreInput = {
        requestId: randomUUID(),
        baseRevision,
        fromRevision: s.revision,
        pageIds: ['alpha'],
        summary: 'Restore original text',
      };
    }, 60_000);
    afterAll(async () => {
      await cleanupFixtures();
      if (snapshotRoot) rmSync(snapshotRoot, { recursive: true, force: true });
      if (restoredSnapshotRoot) rmSync(restoredSnapshotRoot, { recursive: true, force: true });
    });

    it('returns authorized exact history and diff bytes', async () => {
      const f = await fixture(snapshotRoot);
      const history = await call(f, 'knowledge.notebook.history', { limit: 2 });
      expect(history.status, JSON.stringify(history.body)).toBe(200);
      expect(history.body.revisions).toEqual([
        {
          revision: baseRevision,
          parentRevision: s.revision,
          availability: 'available',
          summary: 'Later human text',
          producer: { kind: 'user', id: LOCAL_USER_ID },
          changedPaths: ['alpha.md'],
        },
        {
          revision: s.revision,
          parentRevision: s.initial,
          availability: 'available',
          summary: 'Original human text',
          producer: { kind: 'user', id: LOCAL_USER_ID },
          changedPaths: ['alpha.md'],
        },
      ]);
      expect(history.body.nextRevision).toBe(s.initial);
      // Native capture publishes a Source pointer between initialization and the page proposal.
      const sourceHistory = await call(f, 'knowledge.notebook.history', {
        revision: s.initial,
        limit: 1,
      });
      expect(sourceHistory.status, JSON.stringify(sourceHistory.body)).toBe(200);
      expect(sourceHistory.body.revisions[0]).toMatchObject({
        revision: s.initial,
        parentRevision: s.rootRevision,
        availability: 'available',
        changedPaths: [`@sources/${s.sourceId}.md`],
      });
      expect(sourceHistory.body.nextRevision).toBe(s.rootRevision);
      const rootHistory = await call(f, 'knowledge.notebook.history', {
        revision: s.rootRevision,
        limit: 1,
      });
      expect(rootHistory.status, JSON.stringify(rootHistory.body)).toBe(200);
      expect(rootHistory.body.revisions[0]).toMatchObject({
        revision: s.rootRevision,
        parentRevision: null,
        availability: 'available',
        changedPaths: ['index.md', 'mem_project.md'],
      });
      expect(rootHistory.body.nextRevision).toBeNull();
      const diff = await call(f, 'knowledge.notebook.diff', {
        baseRevision,
        fromRevision: s.revision,
        pageIds: ['alpha'],
      });
      expect(diff.status, JSON.stringify(diff.body)).toBe(200);
      expect(diff.body.changes).toEqual([{ path: 'alpha.md', before: updated, after: s.original }]);
      const preview = await call(f, 'knowledge.notebook.diff', {
        baseRevision,
        fromRevision: s.revision,
        pageIds: ['alpha'],
        forRestore: true,
      });
      expect(preview.status, JSON.stringify(preview.body)).toBe(200);
      expect(preview.body.truncated).toBe(false);
      expect(preview.body.changes).toEqual([
        { path: 'alpha.md', before: updated, after: restored },
      ]);
    });

    it('restores exact bytes as new evidence', async () => {
      const f = await fixture(snapshotRoot);
      // Pass-through observation only: restore may use publication's fresh preparation, but
      // must not reuse the metadata-only request cache created for read-only history.
      const writePreparations = vi.spyOn(KnowledgeNotebook.prototype, 'withPreparedReadsAsync');
      const missing = await call(f, 'knowledge.notebook.restore', {
        requestId: randomUUID(),
        baseRevision,
        fromRevision: s.revision,
        pageIds: ['unavailable'],
        summary: 'Missing historical page',
      });
      expect(missing.status, JSON.stringify(missing.body)).toBe(403);
      expect(currentRevision(f)).toBe(baseRevision);
      const input = restoreInput;
      const restore = await call(f, 'knowledge.notebook.restore', input);
      expect(restore.status, JSON.stringify(restore.body)).toBe(200);
      const winner = restore.body.notebookRevision;
      expect(winner).not.toBe(s.revision);
      expect(git(f, 'rev-parse', `${winner}^`)).toBe(baseRevision);
      expect(
        execFileSync('git', ['--git-dir', f.repositoryPath, 'show', `${winner}:pages/alpha.md`], {
          encoding: 'utf8',
        })
      ).toBe(restored);
      expect(restore.body.receiptRef.operation).toBe('knowledge.notebook.restore');
      expect(
        writePreparations.mock.calls.some(
          ([, input]) => input?.paths?.length === 0 && input.sources === false
        )
      ).toBe(false);
    }, 60_000);

    describe('published restore receipt', () => {
      beforeAll(async () => {
        const restoredFixture = await fixture(snapshotRoot);
        restoreResult = await call(restoredFixture, 'knowledge.notebook.restore', restoreInput);
        expect(restoreResult.status, JSON.stringify(restoreResult.body)).toBe(200);
        restoredFixture.workspaceDb.sqlite.close();
        restoredFixture.coreDb.sqlite.close();
        restoredSnapshotRoot = restoredFixture.dataRoot;
        fixtures.splice(fixtures.indexOf(restoredFixture), 1);
      }, 60_000);
      it('replays the exact restore receipt and refuses a stale request without overwriting the winner', async () => {
        const f = await fixture(restoredSnapshotRoot);
        const input = restoreInput;
        const restore = restoreResult;
        const winner = restore.body.notebookRevision;
        expect(await call(f, 'knowledge.notebook.restore', input)).toEqual(restore);
        const stale = await call(f, 'knowledge.notebook.restore', {
          ...input,
          requestId: randomUUID(),
        });
        expect(stale.status, JSON.stringify(stale.body)).toBe(409);
        expect(currentRevision(f)).toBe(winner);
        const admissions = f.workspaceDb.sqlite
          .prepare(
            "SELECT notebook_admission_json AS admission FROM audit_events WHERE request_id = ? AND action = 'knowledge.notebook.restore'"
          )
          .all(input.requestId);
        expect(admissions).toHaveLength(1);
      });

      it('requires explicit removal confirmation and retains the original history bytes', async () => {
        const f = await fixture(restoredSnapshotRoot);
        const winner = restoreResult.body.notebookRevision;
        const removal = {
          requestId: randomUUID(),
          baseRevision: winner,
          fromRevision: s.initial,
          pageIds: ['alpha'],
          summary: 'Explicit removal through restore',
        };
        expect((await call(f, 'knowledge.notebook.restore', removal)).status).toBe(400);
        expect(currentRevision(f)).toBe(winner);
        const removed = await call(f, 'knowledge.notebook.restore', {
          ...removal,
          confirmRemoval: true,
        });
        expect(removed.status, JSON.stringify(removed.body)).toBe(200);
        expect(
          git(f, 'ls-tree', '--name-only', `${removed.body.notebookRevision}:pages`)
        ).not.toContain('alpha.md');
        expect(
          execFileSync(
            'git',
            ['--git-dir', f.repositoryPath, 'show', `${s.revision}:pages/alpha.md`],
            {
              encoding: 'utf8',
            }
          )
        ).toBe(s.original);
      }, 60_000);
    });
  });
  it('bounds ordinary UTF-8 diff display and refuses an oversized restore before publication', async () => {
    const f = await fixture(originalSnapshotRoot);
    const s = original;
    const large = page('large', '🧭'.repeat(10_000), s.reference).replace(
      'review_state: accepted',
      'review_state: user-authored'
    );
    const published = await call(f, 'knowledge.notebook.update', {
      requestId: randomUUID(),
      baseRevision: s.revision,
      changes: [{ path: 'large.md', content: large }],
      summary: 'Large synthetic page',
    });
    expect(published.status, JSON.stringify(published.body)).toBe(200);
    const updated = large.replace('🧭', '🗺');
    const removed = page('removed', 'Selected removed text.', s.reference).replace(
      'review_state: accepted',
      'review_state: user-authored'
    );
    const current = await call(f, 'knowledge.notebook.update', {
      requestId: randomUUID(),
      baseRevision: published.body.notebookRevision,
      changes: [
        { path: 'large.md', content: updated },
        { path: 'removed.md', content: removed },
      ],
      summary: 'Large selected restore with removal',
    });
    expect(current.status, JSON.stringify(current.body)).toBe(200);
    const selection = {
      baseRevision: current.body.notebookRevision,
      fromRevision: published.body.notebookRevision,
      pageIds: ['large', 'removed'],
    };
    expect(Buffer.byteLength(updated)).toBeLessThan(64 * 1024);
    expect(Buffer.byteLength(large)).toBeLessThan(64 * 1024);
    expect(Buffer.byteLength(updated) + Buffer.byteLength(large)).toBeGreaterThan(64 * 1024);
    const diff = await call(f, 'knowledge.notebook.diff', selection);
    expect(diff.status, JSON.stringify(diff.body)).toBe(200);
    expect(diff.body.truncated).toBe(true);
    expect(diff.body.changes).toHaveLength(2);
    const [displayed, removal] = diff.body.changes;
    expect(displayed.path).toBe('large.md');
    expect(displayed.before).toBe(updated);
    expect(large.startsWith(displayed.after)).toBe(true);
    expect(displayed.after).not.toContain('\uFFFD');
    expect(displayed.after).not.toBe(large);
    expect(removal.path).toBe('removed.md');
    expect(removal.after).toBeNull();
    expect(removed.startsWith(removal.before)).toBe(true);
    expect(removal.before).not.toBe(removed);
    expect(
      diff.body.changes.reduce(
        (bytes: number, change: { before: string | null; after: string | null }) =>
          bytes + Buffer.byteLength(change.before ?? '') + Buffer.byteLength(change.after ?? ''),
        0
      )
    ).toBeLessThanOrEqual(64 * 1024);
    const receipts = f.store.listCommandRequests();
    for (const result of [
      await call(f, 'knowledge.notebook.diff', { ...selection, forRestore: true }),
      await call(f, 'knowledge.notebook.restore', {
        ...selection,
        requestId: randomUUID(),
        summary: 'Oversized removal confirmation',
        confirmRemoval: true,
      }),
    ]) {
      expect(result.status, JSON.stringify(result.body)).toBe(400);
      expect(result.body).toMatchObject({
        code: 'invalid_request',
        message: 'Selected Notebook diff exceeds the 64 KiB display limit. Select fewer pages.',
      });
    }
    expect(f.store.listCommandRequests()).toEqual(receipts);
    expect(currentRevision(f)).toBe(selection.baseRevision);
    expect(
      execFileSync(
        'git',
        ['--git-dir', f.repositoryPath, 'show', `${selection.baseRevision}:pages/large.md`],
        { encoding: 'utf8' }
      )
    ).toBe(updated);
    expect(
      execFileSync(
        'git',
        ['--git-dir', f.repositoryPath, 'show', `${selection.baseRevision}:pages/removed.md`],
        { encoding: 'utf8' }
      )
    ).toBe(removed);
  });
  it('withholds source-denied historical metadata and bytes and rechecks a revoked credential', async () => {
    const f = await fixture();
    const origin = await f.store.createThread(
      DEMO_WORKSPACE_ID,
      'Source audience',
      undefined,
      'conversation',
      { visibility: 'workspace' }
    );
    const source = await call(f, 'knowledge.source.register', {
      requestId: randomUUID(),
      kind: 'document',
      title: 'Source',
      content: 'Independent fact.',
      originatingThreadId: origin.id,
    });
    expect(source.status, JSON.stringify(source.body)).toBe(200);
    const original = page(
      'denied-marker',
      'DENIED-BODY-MARKER',
      `source:${source.body.source.id}@${source.body.source.contentDigest}`
    ).replace('review_state: accepted', 'review_state: user-authored');
    const initial = currentRevision(f);
    const published = await call(f, 'knowledge.notebook.update', {
      requestId: randomUUID(),
      baseRevision: initial,
      changes: [{ path: 'denied-marker.md', content: original }],
      summary: 'DENIED-SUMMARY-MARKER',
    });
    expect(published.status, JSON.stringify(published.body)).toBe(200);
    const baseRevision = published.body.notebookRevision;
    const pointer = readSourcePointers(
      { dataRoot: f.dataRoot, ownerScope: { kind: 'workspace', workspaceId: DEMO_WORKSPACE_ID } },
      undefined,
      readAdmittedWorkspaceKnowledgeSelection(
        join(f.dataRoot, 'workspaces', DEMO_WORKSPACE_ID),
        DEMO_WORKSPACE_ID
      )
    ).get(source.body.source.id)!;
    const originalPath = join(
      f.dataRoot,
      'workspaces',
      DEMO_WORKSPACE_ID,
      'knowledge',
      'raw',
      pointer.fields.contentRef.locator.path
    );
    const originalBytes = Buffer.from('Independent fact.');
    expect(readFileSync(originalPath)).toEqual(originalBytes);
    const issued = createOpenKitAccessTokenRecord(f.coreDb, {
      ownerUserId: LOCAL_USER_ID,
      scope: 'workspace',
      workspaceIds: [DEMO_WORKSPACE_ID],
      expiresAt: '2099-01-01T00:00:00.000Z',
    });
    const runtimeConfigManager = createRuntimeConfigManager({ dataRoot: f.dataRoot });
    const policyFixture = {
      ...f,
      app: createAppWithLocalIdentity({
        coreDb: f.coreDb,
        dataRoot: f.dataRoot,
        store: f.store,
        runtimeConfigManager,
      }),
    };
    const server = createAppWithLocalIdentity({
      mode: 'server',
      coreDb: f.coreDb,
      dataRoot: f.dataRoot,
      store: f.store,
      runtimeConfigManager,
    });
    const invoke = async (operation: string, input: Record<string, unknown>) => {
      const { requestId, ...body } = input;
      const response = await server.request(`/api/app/operations/${operation}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${issued.secret}`,
          ...(requestId ? { 'x-openkit-request-id': String(requestId) } : {}),
        },
        body: JSON.stringify({ workspaceId: DEMO_WORKSPACE_ID, ...body }),
      });
      return { status: response.status, body: await response.json() };
    };
    const permitted = await invoke('knowledge.notebook.history', { limit: 1 });
    expect(permitted.status).toBe(200);
    expect(permitted.body.revisions[0]).toMatchObject({
      revision: baseRevision,
      availability: 'available',
      summary: 'DENIED-SUMMARY-MARKER',
      changedPaths: ['denied-marker.md'],
    });
    // Revoke the Source Thread's current Policy audience without changing its fixed visibility.
    const decisionThread = await f.store.createThread(DEMO_WORKSPACE_ID, 'Source policy decision');
    const owner = { kind: 'workspace', workspaceId: DEMO_WORKSPACE_ID };
    const requested = await call(policyFixture, 'workspace.resource-access-request', {
      requestId: randomUUID(),
      threadId: decisionThread.id,
      change: {
        resource: { family: 'thread', id: origin.id },
        replacement: {
          schemaVersion: 1,
          statements: [
            {
              id: 'source-history-audience-revoked',
              kind: 'managed-boundary',
              author: { kind: 'human', id: LOCAL_USER_ID },
              authority: { kind: 'human', userId: LOCAL_USER_ID },
              authoredAt: new Date().toISOString(),
              state: 'active',
              scope: {
                subjects: [],
                actions: [],
                resources: [
                  { kind: 'container', container: { owner, kind: 'thread', id: origin.id } },
                ],
              },
              lifetime: { anchor: { owner, kind: 'workspace', id: DEMO_WORKSPACE_ID } },
            },
          ],
        },
      },
    });
    expect(requested.status, JSON.stringify(requested.body)).toBe(200);
    await f.store.applyPendingRequestCommand(DEMO_WORKSPACE_ID, {
      action: 'grant-command',
      workspaceId: DEMO_WORKSPACE_ID,
      threadId: decisionThread.id,
      requestId: requested.body.id,
      actor: { kind: 'user', id: LOCAL_USER_ID },
      now: new Date().toISOString(),
      decisionContext: { kind: 'local', userId: LOCAL_USER_ID },
    });
    const applied = await call(policyFixture, 'workspace.resource-access-apply', {
      threadId: decisionThread.id,
      approvalRequestId: requested.body.id,
      confirmation: 'APPLY WORKSPACE RESOURCE POLICY',
    });
    expect(applied.status, JSON.stringify(applied.body)).toBe(200);
    expect(applied.body.reloadStatus).toBe('applied');
    expect(f.store.getThread(DEMO_WORKSPACE_ID, origin.id)).toEqual(origin);
    const denied = await invoke('knowledge.notebook.history', { limit: 1 });
    expect(denied.status, JSON.stringify(denied.body)).toBe(200);
    expect(denied.body.revisions).toEqual([
      { revision: baseRevision, parentRevision: initial, availability: 'unavailable' },
    ]);
    for (const marker of [
      'denied-marker',
      'DENIED-BODY-MARKER',
      'DENIED-SUMMARY-MARKER',
      source.body.source.id,
      source.body.source.contentDigest,
    ])
      expect(JSON.stringify(denied.body)).not.toContain(marker);
    expect(
      (
        await invoke('knowledge.notebook.diff', {
          baseRevision: initial,
          fromRevision: baseRevision,
          pageIds: ['denied-marker'],
        })
      ).status
    ).toBe(403);
    const restore = {
      requestId: randomUUID(),
      baseRevision,
      fromRevision: initial,
      pageIds: ['denied-marker'],
      summary: 'Remove inaccessible old bytes',
      confirmRemoval: true,
    };
    const receipts = f.store.listCommandRequests();
    expect((await invoke('knowledge.notebook.restore', restore)).status).toBe(403);
    expect(f.store.listCommandRequests()).toEqual(receipts);
    expect(currentRevision(f)).toBe(baseRevision);
    expect(
      execFileSync(
        'git',
        ['--git-dir', f.repositoryPath, 'show', `${baseRevision}:pages/denied-marker.md`],
        {
          encoding: 'utf8',
        }
      )
    ).toBe(original);
    expect(
      readSourcePointers(
        { dataRoot: f.dataRoot, ownerScope: { kind: 'workspace', workspaceId: DEMO_WORKSPACE_ID } },
        undefined,
        readAdmittedWorkspaceKnowledgeSelection(
          join(f.dataRoot, 'workspaces', DEMO_WORKSPACE_ID),
          DEMO_WORKSPACE_ID
        )
      ).get(source.body.source.id)?.content
    ).toBe(pointer.content);
    expect(readFileSync(originalPath)).toEqual(originalBytes);
    revokeOpenKitAccessTokenRecord(f.coreDb, issued.record.tokenId);
    expect((await invoke('knowledge.notebook.history', { limit: 1 })).status).toBe(401);
    expect((await invoke('knowledge.notebook.restore', restore)).status).toBe(401);
    expect(currentRevision(f)).toBe(baseRevision);
  });
});

// Drain and stop the native fixture owner before the next test can remove or reuse its roots.
afterEach(async () => {
  await shutdownControlStoreWorkerClient();
});
