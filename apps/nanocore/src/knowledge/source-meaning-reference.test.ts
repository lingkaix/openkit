// openkit-test-platform: posix
// Real Notebook publication and LocalStorage original delivery require local filesystem effects.
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import {
  allocateEntityId,
  ContentReferenceSchema,
  formatReferenceUri,
  type KnowledgeOwnerScope,
} from '@openkit/protocol';
import { describe, expect, it, onTestFinished } from 'vitest';
import { isWorkspaceOperationAuthorized } from '../auth/operation-authorizer.js';
import { disableCanonicalUser } from '../auth/user-lifecycle.js';
import { readDefaultKnowledgeBaseId } from '../config/knowledge-base.js';
import { FsStore } from '../lib/store.js';
import { type KnowledgeRetrievalAccess, threadReadable } from '../retrieval-knowledge-adapter.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { openCoreDb, openWorkspaceDb } from '../storage/db.js';
import { applyMigrations, applyScopedMigrations } from '../storage/migrate.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { writeManagedThreadPolicyFixture } from '../test-support/resource-policy.js';
import { readTestWorkspaceNotebookSelection } from '../test-support/workspace-notebook.js';
import { corruptTestWorkspaceNotebookCommit } from '../test-support/workspace-notebook-corruption.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { resolveKnowledgeMeaningReference } from './knowledge-meaning-reference.js';
import { KnowledgeNotebook } from './notebook.js';
import { publishWorkspaceNotebook } from './notebook-publication.js';
import { readWorkspaceNotebookPublicationFacts } from './notebook-workspace-owner.js';
import { parseOkfDocument, updateOkfFrontmatter } from './okf.js';
import {
  readServerKnowledgeSource,
  registerServerKnowledgeSource,
} from './server-knowledge-owner.js';
import { parseSourcePointer } from './source-pointers.js';
import { publishCapturedSource, type SourcePublication } from './source-publication.js';
import { readManagedSourceText } from './source-reading.js';

const content = 'Exact raw domain meaning.\r\nUnicode Ω 雪.\n';
const digest = `sha256:${createHash('sha256').update(Buffer.from(content)).digest('hex')}`;
const unavailable = (reference: string) => ({ status: 'unavailable', reference });

/** Actual Core, Workspace membership and scoped publication; no Storage or admission double. */
async function fixture() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'source-meaning-'));
  const coreDb = openCoreDb(dataRoot);
  applyMigrations(coreDb);
  const userId = ensureLocalUser(coreDb);
  const store = new FsStore({ dataRoot });
  const workspace = await store.createWorkspace('Shared raw meaning');
  recordWorkspaceOwnerMembership({ coreDb, workspaceId: workspace.id, ownerUserId: userId });
  const workspaceDb = openWorkspaceDb(dataRoot, workspace.id);
  applyScopedMigrations(workspaceDb);
  const access: KnowledgeRetrievalAccess = {
    store,
    coreDb,
    actor: { kind: 'user', id: userId },
    requestActor: { kind: 'local', userId },
  };
  onTestFinished(async () => {
    workspaceDb.sqlite.close();
    coreDb.sqlite.close();
    await shutdownControlStoreWorkerClient();
    rmSync(dataRoot, { recursive: true, force: true });
  });
  const read = (reference: string) =>
    resolveKnowledgeMeaningReference({ workspaceId: workspace.id, reference, access });
  return { dataRoot, coreDb, workspaceDb, userId, store, workspace, access, read };
}

/** Build the URI from the governed published pointer, never from an assumed raw filename. */
function retained(
  f: Awaited<ReturnType<typeof fixture>>,
  scope: Exclude<KnowledgeOwnerScope, { kind: 'user' }>,
  sourceId: string
) {
  const root =
    scope.kind === 'server'
      ? join(f.dataRoot, 'server', 'knowledge')
      : join(f.dataRoot, 'workspaces', scope.workspaceId, 'knowledge');
  const notebook =
    scope.kind === 'server'
      ? new KnowledgeNotebook({ repositoryPath: join(root, 'notebook.git') })
      : readTestWorkspaceNotebookSelection(f.dataRoot, scope.workspaceId).notebook;
  const revision =
    scope.kind === 'server'
      ? notebook.publishedRevision()
      : readTestWorkspaceNotebookSelection(f.dataRoot, scope.workspaceId).head.notebookCommit;
  const pointer = notebook.readSourcePointers(revision)[sourceId]!;
  const parsed = parseOkfDocument({ path: `sources/${sourceId}.md`, content: pointer });
  if (!parsed.ok) throw new Error('Fixture requires a published canonical SourceSummary.');
  expect(parsed.document.frontmatter).toMatchObject({ type: 'SourceSummary', scope });
  const descriptor = ContentReferenceSchema.parse(parsed.document.frontmatter.contentRef);
  expect(descriptor.locator.ownerScope).toEqual(scope);
  expect(descriptor.knowledgeBaseId).toBe(
    readDefaultKnowledgeBaseId({ dataRoot: f.dataRoot, scope })
  );
  expect(descriptor.locator.mount).toBe('managed');
  expect(descriptor.contentDigest).toBe(digest);
  const rawRoot = resolve(root, 'raw');
  const rawPath = resolve(rawRoot, descriptor.locator.path);
  const confined = relative(rawRoot, rawPath);
  expect(isAbsolute(confined) || confined === '..' || confined.startsWith('../')).toBe(false);
  expect(readFileSync(rawPath)).toEqual(Buffer.from(content));
  const scopeId =
    scope.kind === 'server'
      ? `raw/server/${descriptor.knowledgeBaseId}`
      : `raw/workspace/${scope.workspaceId}/${descriptor.knowledgeBaseId}`;
  const object = { scopeId, objectId: descriptor.locator.path };
  const reference = formatReferenceUri(object, digest);
  return { root, notebook, revision, pointer, descriptor, rawPath, object, reference };
}

describe('pinned raw Source meaning receiver', () => {
  it('refreshes an embedded Source in a new publication while retained pins stay exact or unavailable', async () => {
    const f = await fixture();
    const selection = readTestWorkspaceNotebookSelection(f.dataRoot, f.workspace.id);
    const root = join(f.dataRoot, 'workspaces', f.workspace.id, 'knowledge', 'raw', 'sources');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'meaning.txt'), content);
    writeFileSync(join(root, '..', 'image.png'), content);
    const request = {
      workspaceId: f.workspace.id,
      requestId: randomUUID(),
      baseRevision: selection.head.notebookCommit,
      summary: 'Embed exact domain meaning',
      changes: [
        {
          path: 'index.md',
          content:
            '---\nokf_version: "0.2"\n---\n# Meaning\n\n![Meaning](../raw/sources/meaning.txt)\n![Outside](../raw/image.png)\n',
        },
      ],
    };
    const publish = async (edit = request) => {
      const selected = readTestWorkspaceNotebookSelection(f.dataRoot, f.workspace.id);
      return publishWorkspaceNotebook(
        {
          store: f.store,
          workspaceDb: f.workspaceDb,
          notebook: selected.notebook,
          producer: { kind: 'user', id: f.userId },
          inflightCommands: new WeakMap(),
          revalidate: (preparedSelection) =>
            readWorkspaceNotebookPublicationFacts({
              store: f.store,
              coreDb: f.coreDb,
              workspaceDb: f.workspaceDb,
              requestActor: f.access.requestActor,
              actor: { kind: 'user', id: f.userId },
              notebook: selected.notebook,
              scopeSchemaText: selected.scopeSchemaText,
              request: edit,
              reviewRequiredPageIds: [],
              ...(preparedSelection ? { preparedSelection } : {}),
            }),
        },
        edit
      );
    };
    const result = await publish();
    const notebook = readTestWorkspaceNotebookSelection(f.dataRoot, f.workspace.id).notebook;
    const historical = notebook.readRevision(result.notebookRevision);
    const [pin] = historical.metadata.sourceReferences;
    expect(pin).toMatch(/^source:ks_.+@sha256:[a-f0-9]{64}$/);
    const reference = formatReferenceUri(
      {
        scopeId: `raw/workspace/${f.workspace.id}/${selection.head.knowledgeBaseId}`,
        objectId: 'sources/meaning.txt',
      },
      pin!.slice(pin!.indexOf('@') + 1)
    );
    expect(await f.read(reference)).toMatchObject({
      status: 'available',
      content,
      contentDigest: digest,
    });
    const outside = formatReferenceUri(
      {
        scopeId: `raw/workspace/${f.workspace.id}/${selection.head.knowledgeBaseId}`,
        objectId: 'image.png',
      },
      digest
    );
    expect(Object.keys(notebook.readSourcePointers(result.notebookRevision))).toHaveLength(1);
    expect(await f.read(outside)).toEqual(unavailable(outside));
    const originalPointers = notebook.readSourcePointers(result.notebookRevision);
    const [sourceId] = Object.keys(originalPointers);
    const replacement = 'Replacement bytes must not render as the historical original.';
    const replacementDigest = `sha256:${createHash('sha256').update(replacement).digest('hex')}`;
    writeFileSync(join(root, 'meaning.txt'), replacement);
    expect(await f.read(reference)).toEqual(unavailable(reference));
    const nextRequest = {
      ...request,
      requestId: randomUUID(),
      baseRevision: result.notebookRevision,
      changes: request.changes.map(({ path, content }) => ({
        path,
        content: content.replace('# Meaning', '# Updated meaning'),
      })),
    };
    const next = await publish(nextRequest);
    const current = readTestWorkspaceNotebookSelection(f.dataRoot, f.workspace.id);
    const currentPointers = current.notebook.readSourcePointers(next.notebookRevision);
    expect(Object.keys(currentPointers)).toEqual([sourceId]);
    expect(current.notebook.readRevision(next.notebookRevision).metadata.sourceReferences).toEqual([
      `source:${sourceId}@${replacementDigest}`,
    ]);
    const updated = parseSourcePointer(
      { dataRoot: f.dataRoot, ownerScope: { kind: 'workspace', workspaceId: f.workspace.id } },
      sourceId!,
      currentPointers[sourceId!]!,
      current
    );
    expect(updated.source.contentDigest).toBe(replacementDigest);
    expect(updated.fields).toMatchObject({
      byteLength: Buffer.byteLength(replacement),
      contentRef: { contentDigest: replacementDigest, locator: { path: 'sources/meaning.txt' } },
    });
    const nextReference = formatReferenceUri(
      {
        scopeId: `raw/workspace/${f.workspace.id}/${selection.head.knowledgeBaseId}`,
        objectId: 'sources/meaning.txt',
      },
      replacementDigest
    );
    expect(await f.read(nextReference)).toMatchObject({
      status: 'available',
      content: replacement,
      contentDigest: replacementDigest,
    });
    expect(await f.read(reference)).toEqual(unavailable(reference));
    expect(await publish(request)).toEqual(result);
    expect(readTestWorkspaceNotebookSelection(f.dataRoot, f.workspace.id).head.notebookCommit).toBe(
      next.notebookRevision
    );
    expect(await publish(nextRequest)).toEqual(next);
    expect(readTestWorkspaceNotebookSelection(f.dataRoot, f.workspace.id).head.notebookCommit).toBe(
      next.notebookRevision
    );
    unlinkSync(join(root, 'meaning.txt'));
    expect(await f.read(reference)).toEqual(unavailable(reference));
    expect(await f.read(nextReference)).toEqual(unavailable(nextReference));
    expect(current.notebook.readSourcePointers(result.notebookRevision)).toEqual(originalPointers);
    expect(current.notebook.readRevision(result.notebookRevision)).toEqual(historical);
  });
  it('delivers admitted Server original UTF-8 and refuses wrong pins, KBs and changed bytes uniformly', async () => {
    const f = await fixture();
    const writer = {
      coreDb: f.coreDb,
      store: f.store,
      actor: { kind: 'local' as const, userId: f.userId },
      inflightCommands: new WeakMap(),
    };
    const source = await registerServerKnowledgeSource(writer, {
      requestId: randomUUID(),
      kind: 'document',
      title: 'Shared Server meaning',
      content,
    });
    expect(await readServerKnowledgeSource(writer, source.id)).toEqual({ source, content });
    const saved = retained(f, { kind: 'server' }, source.id);
    expect.soft(await f.read(saved.reference)).toEqual({
      status: 'available',
      reference: saved.reference,
      content,
      contentDigest: digest,
      notebookRevision: saved.revision,
    });
    for (const reference of [
      formatReferenceUri(saved.object, `sha256:${'0'.repeat(64)}`),
      formatReferenceUri(
        { ...saved.object, scopeId: `raw/server/${allocateEntityId('kb')}` },
        digest
      ),
      formatReferenceUri(saved.object),
    ]) {
      expect(await f.read(reference)).toEqual(unavailable(reference));
    }
    writeFileSync(saved.rawPath, 'Changed current original.');
    expect(await f.read(saved.reference)).toEqual(unavailable(saved.reference));
    expect(saved.notebook.readSourcePointers(saved.revision)[source.id]).toBe(saved.pointer);
    writeFileSync(saved.rawPath, content);
    expect.soft(await f.read(saved.reference)).toMatchObject({ status: 'available', content });
    // The same retained URI cannot keep Server authority after its current actor is disabled.
    f.coreDb.db.transaction(() => disableCanonicalUser(f.coreDb, f.userId));
    expect(await f.read(saved.reference)).toEqual(unavailable(saved.reference));
  });

  it('uses the path-governing Workspace Source and current audience and sensitivity before disclosure', async () => {
    const f = await fixture();
    f.access.requestActor = { kind: 'session', userId: f.userId };
    const scope = { kind: 'workspace' as const, workspaceId: f.workspace.id };
    const origin = await f.store.createThread(
      f.workspace.id,
      'Source origin',
      undefined,
      'conversation',
      {
        visibility: 'workspace',
      }
    );
    const destination = await f.store.createThread(
      f.workspace.id,
      'Shared meaning destination',
      undefined,
      'conversation',
      { visibility: 'workspace' }
    );
    f.access.outputThreadId = destination.id;
    const now = new Date().toISOString();
    const source = {
      id: allocateEntityId('ks'),
      kind: 'document' as const,
      title: 'Workspace domain meaning',
      uri: null,
      contentDigest: digest,
      originatingThreadId: origin.id,
      originatingTurnId: null,
      originatingFileId: null,
      capturedAt: now,
      createdAt: now,
      updatedAt: now,
    };
    const owner = { dataRoot: f.dataRoot, ownerScope: scope };
    const publication: SourcePublication = {
      owner,
      database: { kind: 'workspace', workspaceDb: f.workspaceDb },
      access: f.access,
      producer: { kind: 'user', id: f.userId },
      requestId: randomUUID(),
      commandInput: source,
      captureChannel: 'knowledge.source.register',
      revalidatePublication: () => {
        if (
          !isWorkspaceOperationAuthorized(f.coreDb, f.access.requestActor!, f.workspace.id, {
            mutating: true,
            policyOperation: 'knowledge.write',
          })
        )
          throw new Error('Fixture publication requires current Workspace Knowledge authority.');
      },
    };
    const captured = await publishCapturedSource(publication, source, Buffer.from(content));
    const otherSource = {
      ...source,
      id: allocateEntityId('ks'),
      title: 'Separate public Source with identical original bytes',
      originatingThreadId: null,
    };
    const other = await publishCapturedSource(
      { ...publication, requestId: randomUUID(), commandInput: otherSource },
      otherSource,
      Buffer.from(content)
    );
    const saved = retained(f, scope, source.id);
    expect(await readManagedSourceText({ owner, pointer: captured, access: f.access })).toEqual({
      status: 'ok',
      value: content,
    });
    expect(threadReadable({ workspaceId: f.workspace.id, access: f.access }, origin.id)).toBe(true);
    expect.soft(await f.read(saved.reference)).toEqual({
      status: 'available',
      reference: saved.reference,
      content,
      contentDigest: digest,
      notebookRevision: saved.revision,
    });
    const originalConfig = writeManagedThreadPolicyFixture({
      dataRoot: f.dataRoot,
      workspaceId: f.workspace.id,
      threadId: origin.id,
      userId: f.userId,
    });
    expect(threadReadable({ workspaceId: f.workspace.id, access: f.access }, origin.id)).toBe(
      false
    );
    expect(await readManagedSourceText({ owner, pointer: other, access: f.access })).toEqual({
      status: 'ok',
      value: content,
    });
    const publicReference = retained(f, scope, otherSource.id).reference;
    expect.soft(await f.read(publicReference)).toMatchObject({ status: 'available', content });
    expect(await f.read(saved.reference)).toEqual(unavailable(saved.reference));
    writeFileSync(
      join(f.dataRoot, 'workspaces', f.workspace.id, 'config', 'workspace.jsonc'),
      originalConfig
    );
    // A descriptive pointer edit cannot turn a shared meaning read into confidential inspection.
    const confidential = updateOkfFrontmatter({
      path: `sources/${source.id}.md`,
      content: saved.pointer,
      updates: { sensitivity: 'confidential' },
    });
    const baseRevision = saved.revision;
    const candidateRevision = saved.notebook.prepareSourcePointers({
      baseRevision,
      changes: { [source.id]: confidential },
      metadata: saved.notebook.readRevision(baseRevision).metadata,
    });
    corruptTestWorkspaceNotebookCommit(f.dataRoot, scope.workspaceId, candidateRevision);
    expect(
      parseSourcePointer(
        owner,
        source.id,
        confidential,
        readTestWorkspaceNotebookSelection(f.dataRoot, scope.workspaceId)
      ).source.contentDigest
    ).toBe(digest);
    expect(await f.read(saved.reference)).toEqual(unavailable(saved.reference));
  });
});
