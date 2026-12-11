import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { readDefaultKnowledgeBaseId } from '../config/knowledge-base.js';
import { initializeScopedNotebook } from '../knowledge/scoped-notebook-owner.js';
import { openCoreDb } from '../storage/db.js';
import { applyMigrations } from '../storage/migrate.js';
import { createApp } from '../test-support/app.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { operationRequest } from '../test-support/operation-request.js';
import { createTestServerWorkStore } from '../test-support/server-work-store.js';
import { shutdownTestStoreWorker } from '../test-support/store.js';
import { readTestWorkspaceNotebookSelection } from '../test-support/workspace-notebook.js';
import { publishTestWorkspaceNotebook } from '../test-support/workspace-notebook-publication.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import {
  assertPortableKnowledgeOverview,
  KNOWLEDGE_OVERVIEW_BYTES,
  prepareKnowledgeOverview,
} from './knowledge-overview.js';

/** Real notebooks and live authority; no retrieval index or Provider is required for navigation. */
async function fixture() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'knowledge-overview-'));
  const coreDb = openCoreDb(dataRoot);
  applyMigrations(coreDb);
  const userId = ensureLocalUser(coreDb);
  const store = await createTestServerWorkStore(coreDb);
  const workspace = await store.createWorkspace('Overview');
  recordWorkspaceOwnerMembership({ coreDb, workspaceId: workspace.id, ownerUserId: userId });
  const thread = await store.createThread(workspace.id, 'Working agent');
  const actor = { kind: 'user' as const, id: userId };
  const turn = await store.createTurn(workspace.id, thread.id, 'Ask about Knowledge', actor);
  const app = createApp({ coreDb, dataRoot, store });
  onTestFinished(async () => {
    coreDb.sqlite.close();
    await shutdownTestStoreWorker();
    rmSync(dataRoot, { recursive: true, force: true });
  });
  return {
    store,
    coreDb,
    workspaceId: workspace.id,
    threadId: thread.id,
    turnId: turn.id,
    actor,
    userId,
    app,
  };
}

/** Publishes a real human root revision through the public Notebook update operation. */
async function publishIndex(f: Awaited<ReturnType<typeof fixture>>, content: string) {
  const baseRevision = readTestWorkspaceNotebookSelection(f.coreDb.dataRoot, f.workspaceId).head
    .notebookCommit;
  const response = await f.app.request(
    ...operationRequest(
      'knowledge.notebook.update',
      { workspaceId: f.workspaceId },
      {
        body: JSON.stringify({
          requestId: randomUUID(),
          baseRevision,
          changes: [{ path: 'index.md', content }],
          summary: 'Update overview',
        }),
      }
    )
  );
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json()).notebookRevision as string;
}

it('delivers a bounded UTF-8 overview at its source revision, stays pinned after publication and rechecks current authority', async () => {
  const f = await fixture();
  const content = `---\nokf_version: "0.2"\n---\n# Admissions\n${'€'.repeat(2000)}`;
  const revision = await publishIndex(f, content);
  const result = await prepareKnowledgeOverview(f);
  const payload = JSON.parse(
    result.text.split('<knowledge_overviews>')[1]!.split('</knowledge_overviews>')[0]!
  );
  expect(payload.instruction).toContain('knowledge_ask');
  expect(payload.overviews).toHaveLength(1);
  const overview = payload.overviews[0];
  expect(overview).toMatchObject({
    scope: `workspace:${f.workspaceId}`,
    knowledgeBaseId: readDefaultKnowledgeBaseId({
      dataRoot: f.coreDb.dataRoot,
      scope: { kind: 'workspace', workspaceId: f.workspaceId },
    }),
    path: 'index.md',
    notebookRevision: revision,
    contentDigest: `sha256:${createHash('sha256').update(content).digest('hex')}`,
    truncated: true,
  });
  expect(Buffer.byteLength(overview.content)).toBeLessThanOrEqual(KNOWLEDGE_OVERVIEW_BYTES);
  expect(overview.content).not.toContain('�');
  expect(overview.deliveredDigest).toBe(
    `sha256:${createHash('sha256').update(overview.content).digest('hex')}`
  );
  await publishIndex(f, '---\nokf_version: "0.2"\n---\n# Later overview\n');
  expect(() => result.assertCurrent()).not.toThrow();
  expect(result.text).not.toContain('Later overview');
  // Bundle-root index.md admits only okf_version; recheck current actor authority instead of invalid sensitivity frontmatter.
  f.coreDb.sqlite
    .prepare(
      "UPDATE users SET status = 'disabled', disabled_at = '2026-10-17T00:00:00.000Z' WHERE id = ?"
    )
    .run(f.userId);
  expect(() => result.assertCurrent()).toThrow();
  expect((await prepareKnowledgeOverview(f)).text).not.toContain('# Restricted');
  expect((await prepareKnowledgeOverview(f)).text).toContain('"unavailable":true');
  f.coreDb.sqlite
    .prepare("UPDATE users SET status = 'active', disabled_at = NULL WHERE id = ?")
    .run(f.userId);
  await publishIndex(f, '---\nokf_version: "0.2"\n---\n# Readable again\n');
  f.coreDb.sqlite
    .prepare(
      "UPDATE users SET status = 'disabled', disabled_at = '2026-10-17T00:00:00.000Z' WHERE id = ?"
    )
    .run(f.userId);
  expect(() => result.assertCurrent()).toThrow();
});

it('includes Server navigation only with the admitted current credential and marks unavailable indexes without diagnostics', async () => {
  const f = await fixture();
  const requestActor = { kind: 'local' as const, userId: f.userId };
  initializeScopedNotebook({
    coreDb: f.coreDb,
    actor: requestActor,
    target: { kind: 'server' },
    initialization: { requestId: randomUUID(), instructionReference: 'test:overview' },
  });
  const withoutServer = await prepareKnowledgeOverview(f);
  expect(withoutServer.text).not.toContain('"scope":"server"');
  const admitted = await prepareKnowledgeOverview({ ...f, requestActor });
  expect(admitted.text).toContain('"scope":"server"');
  expect(admitted.text).not.toContain('"unavailable":true');
  expect(() => admitted.assertCurrent()).not.toThrow();
  const unavailable = await prepareKnowledgeOverview({ ...f, threadId: 'not-admitted' });
  expect(unavailable.text).toContain('"unavailable":true');
  expect(unavailable.text).not.toContain(f.coreDb.dataRoot);
});

it('admits only known portable overview scopes and value-free Server-unavailable notices', () => {
  const envelope = (overviews: unknown) =>
    `<knowledge_overviews>${JSON.stringify({ overviews })}</knowledge_overviews>`;
  const workspace = {
    scope: 'workspace:ws_00000000-0000-7000-8000-000000000001',
    knowledgeBaseId: 'kb_0190f4c8-0000-7000-8000-000000000001',
    content: 'Literal "scope":"server" is ordinary Workspace text.',
  };
  expect(() => assertPortableKnowledgeOverview(envelope([workspace]))).not.toThrow();
  expect(() =>
    assertPortableKnowledgeOverview(envelope([workspace, { scope: 'server', unavailable: true }]))
  ).not.toThrow();
  for (const value of [
    'not an overview envelope',
    '<knowledge_overviews>{invalid}</knowledge_overviews>',
    envelope(null),
    envelope([null]),
    envelope([{ scope: 'unknown', content: 'Unknown scope.' }]),
    envelope([{ scope: 'workspace:invalid', content: 'Invalid Workspace identity.' }]),
    envelope([{ scope: 'server', content: 'Server content.' }]),
    envelope([{ scope: 'server', unavailable: true, content: '' }]),
    envelope([{ scope: 'server', unavailable: true, preview: 'Server preview.' }]),
    envelope([{ scope: 'server', unavailable: false }]),
  ])
    expect(() => assertPortableKnowledgeOverview(value)).toThrow(
      'Knowledge overview is not portable'
    );
});

it('propagates influenced Knowledge through governed overview delivery into another context (#740)', async () => {
  const f = await fixture();
  const written = await publishTestWorkspaceNotebook({
    dataRoot: f.coreDb.dataRoot,
    workspaceId: f.workspaceId,
    coreDb: f.coreDb,
    store: f.store,
    userId: f.userId,
    sourceTurnId: f.turnId,
    changes: { 'index.md': '---\nokf_version: "0.2"\n---\n# Influenced navigation\n' },
  });
  const source = readTestWorkspaceNotebookSelection(f.coreDb.dataRoot, f.workspaceId).notebook;
  expect(source.inspectRevision(written.notebookRevision).metadata.externallyInfluenced).toBe(true);
  const thread = await f.store.createThread(f.workspaceId, 'Second context');
  const turn = await f.store.createTurn(f.workspaceId, thread.id, 'Use navigation', f.actor, null, {
    externallyInfluenced: false,
  });
  const overview = await prepareKnowledgeOverview({ ...f, threadId: thread.id, turnId: turn.id });
  expect(overview.text).toContain('Influenced navigation');
  expect(f.store.getTurnById(turn.id).externallyInfluenced).toBe(true);
  // A later person edit is a derivative of the existing influenced revision.
  const later = await publishIndex(f, '---\nokf_version: "0.2"\n---\n# Edited navigation\n');
  expect(source.inspectRevision(later).metadata.externallyInfluenced).toBe(true);
});
