import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId, formatReferenceUri, type KnowledgeOwnerScope } from '@openkit/protocol';
import { describe, expect, it, onTestFinished } from 'vitest';
import { disableCanonicalUser } from '../auth/user-lifecycle.js';
import { readDefaultKnowledgeBaseId } from '../config/knowledge-base.js';
import { FsStore } from '../lib/store.js';
import type { KnowledgeRetrievalAccess } from '../retrieval-knowledge-adapter.js';
import { commandInputHash } from '../runtime/idempotent-command.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { openCoreDb } from '../storage/db.js';
import { applyMigrations } from '../storage/migrate.js';
import { serializeKnowledgePageFixture } from '../test-support/knowledge-page.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { writeManagedThreadPolicyFixture } from '../test-support/resource-policy.js';
import { readTestWorkspaceNotebookSelection } from '../test-support/workspace-notebook.js';
import { corruptTestWorkspaceNotebookCommit } from '../test-support/workspace-notebook-corruption.js';
import { publishTestWorkspaceNotebook } from '../test-support/workspace-notebook-publication.js';
import { captureWorkspaceSourceFixture } from '../test-support/workspace-source.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { resolveKnowledgeMeaningReference } from './knowledge-meaning-reference.js';
import { KnowledgeNotebook } from './notebook.js';
import { updateOkfFrontmatter } from './okf.js';
import { initializeScopedNotebook } from './scoped-notebook-owner.js';

const NOW = '2026-10-19T00:00:00.000Z';
const digest = (text: string) => `sha256:${createHash('sha256').update(text).digest('hex')}`;

/** Actual native scope creation and Git publication; no parser or authorization double. */
async function fixture() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'knowledge-meaning-'));
  const coreDb = openCoreDb(dataRoot);
  applyMigrations(coreDb);
  const userId = ensureLocalUser(coreDb);
  const store = new FsStore({ dataRoot });
  const workspace = await store.createWorkspace('Meaning references');
  recordWorkspaceOwnerMembership({ coreDb, workspaceId: workspace.id, ownerUserId: userId });
  const access: KnowledgeRetrievalAccess = {
    coreDb,
    store,
    actor: { kind: 'user', id: userId },
    requestActor: { kind: 'local', userId },
  };
  const ownerScope = { kind: 'workspace' as const, workspaceId: workspace.id };
  onTestFinished(async () => {
    coreDb.sqlite.close();
    await shutdownControlStoreWorkerClient();
    rmSync(dataRoot, { recursive: true, force: true });
  });
  return {
    dataRoot,
    coreDb,
    userId,
    store,
    access,
    workspace,
    ownerScope,
    get notebook() {
      return readTestWorkspaceNotebookSelection(dataRoot, workspace.id).notebook;
    },
  };
}

/** Native page bytes, including descriptive extensions, are checked as a complete exact document. */
function page(ownerScope: KnowledgeOwnerScope, sourceReferences: string[] = []) {
  return serializeKnowledgePageFixture(
    {
      id: 'domain',
      kind: 'project-context',
      title: 'Domain meaning',
      content: 'Exact domain meaning.\n',
      sourceReferences,
      createdAt: NOW,
      updatedAt: NOW,
    },
    ownerScope
  );
}

/** Workspace content uses actual native publication; candidate and Server content retain their existing owners. */
async function publish(
  f: Awaited<ReturnType<typeof fixture>>,
  notebook: KnowledgeNotebook,
  content: string,
  retainOnly = false,
  ownerScope: KnowledgeOwnerScope = f.ownerScope
) {
  if (!retainOnly && ownerScope.kind === 'workspace') {
    return (
      await publishTestWorkspaceNotebook({
        ...f,
        workspaceId: f.workspace.id,
        changes: { 'domain.md': content },
      })
    ).notebookRevision;
  }
  const baseRevision = notebook.publishedRevision();
  const candidateRevision = notebook.prepare({
    baseRevision,
    changes: { 'domain.md': content },
    metadata: {
      summary: 'Publish meaning',
      producer: { kind: 'user', id: f.userId },
      authority: { kind: 'direct', instructionReference: 'test:meaning' },
      changeRequest: { requestId: randomUUID(), inputDigest: commandInputHash(content) },
      sourceReferences: [],
    },
  });
  if (retainOnly) notebook.retainCandidate({ proposalId: randomUUID(), candidateRevision });
  else notebook.publish({ baseRevision, candidateRevision });
  return candidateRevision;
}

function reference(
  f: Awaited<ReturnType<typeof fixture>>,
  scope: Exclude<KnowledgeOwnerScope, { kind: 'user' }> = f.ownerScope,
  content = page(f.ownerScope)
) {
  const kb = readDefaultKnowledgeBaseId({ dataRoot: f.dataRoot, scope });
  const scopeId =
    scope.kind === 'server' ? `page/server/${kb}` : `page/workspace/${f.workspace.id}/${kb}`;
  return formatReferenceUri({ scopeId, objectId: 'domain' }, digest(content));
}

function resolve(f: Awaited<ReturnType<typeof fixture>>, uri: string) {
  return resolveKnowledgeMeaningReference({
    workspaceId: f.workspace.id,
    reference: uri,
    access: f.access,
  });
}

const unavailable = (reference: string) => ({ status: 'unavailable', reference });

describe('exact governed Knowledge meaning receiver', () => {
  it('returns exact current and older published bytes without selecting an unpublished candidate', async () => {
    const f = await fixture();
    const content = page(f.ownerScope);
    const revision = await publish(f, f.notebook, content);
    const uri = reference(f);
    expect(await resolve(f, uri)).toEqual({
      status: 'available',
      reference: uri,
      contentDigest: digest(content),
      notebookRevision: revision,
      content,
    });
    const changed = content.replace('Exact domain meaning.', 'Later domain meaning.');
    await publish(f, f.notebook, changed);
    expect(await resolve(f, uri)).toEqual({
      status: 'available',
      reference: uri,
      contentDigest: digest(content),
      notebookRevision: revision,
      content,
    });
    const pending = changed.replace('Later domain meaning.', 'Unpublished meaning.');
    await publish(f, f.notebook, pending, true);
    const pendingUri = reference(f, f.ownerScope, pending);
    expect(await resolve(f, pendingUri)).toEqual(unavailable(pendingUri));
  });

  it('refuses missing pins, wrong bytes/KB/Workspace, private User and unsupported raw targets uniformly', async () => {
    const f = await fixture();
    await publish(f, f.notebook, page(f.ownerScope));
    const uri = reference(f);
    for (const denied of [
      uri.split('@')[0]!,
      uri.replace(digest(page(f.ownerScope)), `sha256:${'0'.repeat(64)}`),
      uri.replace(
        readDefaultKnowledgeBaseId({ dataRoot: f.dataRoot, scope: f.ownerScope }),
        allocateEntityId('kb')
      ),
      uri.replace(f.workspace.id, allocateEntityId('ws')),
      formatReferenceUri(
        { scopeId: `page/user/${f.userId}/${allocateEntityId('kb')}`, objectId: 'domain' },
        digest(page(f.ownerScope))
      ),
      uri.replace('openkit:page/', 'openkit:raw/'),
      'openkit:page/workspace/../domain@sha256:bad',
    ]) {
      expect(await resolve(f, denied)).toEqual(unavailable(denied));
    }
  });

  it('rechecks current caller and current page sensitivity even for a retained old pin', async () => {
    const f = await fixture();
    const content = page(f.ownerScope);
    await publish(f, f.notebook, content);
    const uri = reference(f);
    expect((await resolve(f, uri)).status).toBe('available');
    await publish(
      f,
      f.notebook,
      updateOkfFrontmatter({ path: 'domain.md', content, updates: { sensitivity: 'confidential' } })
    );
    expect(await resolve(f, uri)).toEqual(unavailable(uri));
    await publish(f, f.notebook, content);
    f.coreDb.db.transaction(() => disableCanonicalUser(f.coreDb, f.userId));
    expect(await resolve(f, uri)).toEqual(unavailable(uri));
  });

  it('keeps current recursive Source audience checks on exact page reads', async () => {
    const f = await fixture();
    const sourceThread = await f.store.createThread(
      f.workspace.id,
      'Source audience',
      undefined,
      'conversation',
      { visibility: 'workspace' }
    );
    const destination = await f.store.createThread(
      f.workspace.id,
      'Meaning consumer',
      undefined,
      'conversation',
      { visibility: 'workspace' }
    );
    f.access.outputThreadId = destination.id;
    const material = 'Admitted source.';
    const source = await captureWorkspaceSourceFixture({
      ...f,
      coreDb: f.coreDb,
      userId: f.userId,
      source: {
        id: allocateEntityId('ks'),
        workspaceId: f.workspace.id,
        kind: 'document',
        title: 'Meaning evidence',
        uri: null,
        contentDigest: digest(material),
        originatingThreadId: sourceThread.id,
        originatingTurnId: null,
        originatingFileId: null,
        capturedAt: NOW,
        createdAt: NOW,
        updatedAt: NOW,
      },
      content: material,
    });
    const content = page(f.ownerScope, [`source:${source.id}@${digest(material)}`]);
    await publish(f, f.notebook, content);
    const uri = reference(f, f.ownerScope, content);
    expect((await resolve(f, uri)).status).toBe('available');
    writeManagedThreadPolicyFixture({
      dataRoot: f.dataRoot,
      workspaceId: f.workspace.id,
      threadId: sourceThread.id,
      userId: f.userId,
    });
    expect(await resolve(f, uri)).toEqual(unavailable(uri));
  });

  it('refuses invalid governed pages and fabricated delegation while preserving descriptive extensions', async () => {
    const f = await fixture();
    const content = updateOkfFrontmatter({
      path: 'domain.md',
      content: page(f.ownerScope),
      updates: { custom: { keep: ['exact', 'extension'] } },
    });
    await publish(f, f.notebook, content);
    expect(await resolve(f, reference(f, f.ownerScope, content))).toMatchObject({
      status: 'available',
      content,
    });
    for (const updates of [
      { type: 'Procedure' },
      { review_state: 'delegated' },
      { required_features: ['openkit.unknown.v1'] },
    ]) {
      const invalid = updateOkfFrontmatter({ path: 'domain.md', content, updates });
      const corruptRevision = await publish(f, f.notebook, invalid, true);
      corruptTestWorkspaceNotebookCommit(f.dataRoot, f.workspace.id, corruptRevision);
      const uri = reference(f, f.ownerScope, invalid);
      expect(await resolve(f, uri)).toEqual(unavailable(uri));
    }
  });

  it('admits Server meaning separately and does not treat Workspace membership as Server authority', async () => {
    const f = await fixture();
    initializeScopedNotebook({
      coreDb: f.coreDb,
      actor: f.access.requestActor,
      target: { kind: 'server' },
      initialization: { requestId: randomUUID(), instructionReference: 'test:server-meaning' },
    });
    const notebook = new KnowledgeNotebook({
      repositoryPath: join(f.dataRoot, 'server', 'knowledge', 'notebook.git'),
    });
    const scope = { kind: 'server' } as const;
    const content = page(scope);
    const revision = await publish(f, notebook, content, false, scope);
    const uri = reference(f, scope, content);
    expect(await resolve(f, uri)).toEqual({
      status: 'available',
      reference: uri,
      content,
      contentDigest: digest(content),
      notebookRevision: revision,
    });
    f.access.requestActor = { kind: 'session', userId: f.userId };
    expect(await resolve(f, uri)).toEqual(unavailable(uri));
  });
});
