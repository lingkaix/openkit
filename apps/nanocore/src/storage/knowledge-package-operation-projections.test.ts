// openkit-test-platform: posix

import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Worker } from 'node:worker_threads';
import { allocateEntityId, ContentReferenceSchema, formatReferenceUri } from '@openkit/protocol';
import { LocalStorage } from '@openkit/storage';
import { applyEdits, modify } from 'jsonc-parser';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { createOpenKitAccessTokenRecord } from '../auth/access-token-store.js';
import { readDefaultKnowledgeBaseId, readKnowledgeMounts } from '../config/knowledge-base.js';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import { deriveManagedSourceAccess } from '../knowledge/managed-source-access.js';
import {
  DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_TEXT,
  parseOkfDocument,
  parseScopeKnowledgeSchema,
} from '../knowledge/okf.js';
import { readSourceByteRange } from '../knowledge/source-bytes.js';
import { readSourcePointers } from '../knowledge/source-pointers.js';
import { FsStore } from '../lib/store.js';
import { createApp } from '../test-support/app.js';
import { serializeKnowledgePageFixture } from '../test-support/knowledge-page.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { operationRequest } from '../test-support/operation-request.js';
import { readTestWorkspaceNotebookSelection } from '../test-support/workspace-notebook.js';
import { captureWorkspaceSourceFixture } from '../test-support/workspace-source.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { shutdownControlStoreWorkerClient } from './control-store-worker-client.js';
import { openCoreDb } from './db.js';
import { applyMigrations } from './migrate.js';

/** Measures actual bytes independently of the package writer and its manifest. */
function digest(bytes: Uint8Array | string): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

/** Decodes only the classic regular-file/directory tar carrier used by this tiny fixture. */
function tarFiles(archive: Buffer): Map<string, { bytes: Buffer; offset: number }> {
  const files = new Map<string, { bytes: Buffer; offset: number }>();
  for (let offset = 0; offset + 512 <= archive.length; ) {
    const header = archive.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const field = (start: number, length: number) =>
      header
        .subarray(start, start + length)
        .toString('utf8')
        .replace(/\0.*$/s, '');
    const name = field(0, 100);
    const prefix = field(345, 155);
    const path = prefix ? `${prefix}/${name}` : name;
    const size = Number.parseInt(field(124, 12).trim() || '0', 8);
    expect(Number.isSafeInteger(size) && size >= 0).toBe(true);
    const type = header[156];
    expect([0, 48, 53], `Unexpected tar entry type for ${path}`).toContain(type);
    offset += 512;
    expect(offset + size).toBeLessThanOrEqual(archive.length);
    if (type !== 53) {
      expect(files.has(path), `Duplicate tar path: ${path}`).toBe(false);
      files.set(path, { bytes: archive.subarray(offset, offset + size), offset });
    }
    offset += Math.ceil(size / 512) * 512;
  }
  return files;
}

/** Reads actual canonical Git bytes at an exact revision without a materialized-page fallback. */
function publishedFile(root: string, revision: string, path: string): Buffer {
  return execFileSync('git', [
    `--git-dir=${join(root, 'notebook.git')}`,
    'show',
    `${revision}:${path}`,
  ]);
}

/** Records the exact destination Knowledge files without reading deployment or runtime state. */
function knowledgeFiles(root: string): Record<string, string> {
  const files: Record<string, string> = {};
  const visit = (directory: string, prefix = '') => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = `${prefix}${entry.name}`;
      if (entry.isDirectory()) visit(join(directory, entry.name), `${path}/`);
      else {
        expect(entry.isFile(), `Expected a regular Knowledge file: ${path}`).toBe(true);
        files[path] = readFileSync(join(directory, entry.name)).toString('base64');
      }
    }
  };
  visit(root);
  return files;
}

/** Supplies real local User, Workspace membership, fixed Knowledge bases and native HTTP dispatch. */
async function fixture() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-knowledge-package-'));
  const coreDb = openCoreDb(dataRoot);
  applyMigrations(coreDb);
  const userId = ensureLocalUser(coreDb);
  const store = new FsStore({ dataRoot });
  onTestFinished(async () => {
    coreDb.sqlite.close();
    await shutdownControlStoreWorkerClient();
    rmSync(dataRoot, { recursive: true, force: true });
  });
  const workspace = async (name: string) => {
    const record = await store.createWorkspace(name);
    recordWorkspaceOwnerMembership({ coreDb, workspaceId: record.id, ownerUserId: userId });
    const root = join(dataRoot, 'workspaces', record.id, 'knowledge');
    return {
      id: record.id,
      root,
      get selection() {
        return readTestWorkspaceNotebookSelection(dataRoot, record.id);
      },
      get notebook() {
        return this.selection.notebook;
      },
      knowledgeBaseId: readDefaultKnowledgeBaseId({
        dataRoot,
        scope: { kind: 'workspace', workspaceId: record.id },
      }),
    };
  };
  const source = await workspace('Knowledge package source');
  const target = await workspace('Fresh Knowledge package target');
  const tamperTarget = await workspace('Unchanged tamper target');
  const app = createApp({ coreDb, dataRoot, store });
  const call = async (
    operation: string,
    workspaceId: string,
    input: Record<string, unknown> = {}
  ) => {
    const response = await app.request(`/api/app/operations/${operation}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-openkit-request-id':
          typeof input.requestId === 'string' ? input.requestId : randomUUID(),
      },
      body: JSON.stringify({ workspaceId, ...input }),
    });
    const text = await response.text();
    return { status: response.status, body: text.startsWith('{') ? JSON.parse(text) : text };
  };
  // Admit exact schema bytes through the same public owner used by schema application.
  const applySchema = async (workspaceId: string, schemaText: string) => {
    const baseRevision = readTestWorkspaceNotebookSelection(dataRoot, workspaceId).head
      .notebookCommit;
    const preview = await call('knowledge.schema.preview', workspaceId, {
      requestId: randomUUID(),
      baseRevision,
      schemaText,
    });
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    const applied = await call('knowledge.schema.apply', workspaceId, {
      requestId: randomUUID(),
      baseRevision,
      schemaText,
      reviewedReport: preview.body,
    });
    expect(applied.status, JSON.stringify(applied.body)).toBe(200);
  };
  const transfer = (operation: 'export' | 'import', workspaceId: string, bytes?: Buffer) => {
    // Split tiny fixture bytes across framing boundaries to exercise streamed request consumption.
    const body =
      bytes === undefined
        ? undefined
        : new ReadableStream<Uint8Array>({
            start(controller) {
              for (let offset = 0; offset < bytes.length; offset += 37)
                controller.enqueue(bytes.subarray(offset, offset + 37));
              controller.close();
            },
          });
    const request = new Request(
      `http://localhost/api/app/operations/knowledge.package.${operation}?workspaceId=${workspaceId}`,
      {
        method: 'POST',
        headers: {
          'x-openkit-request-id': randomUUID(),
          ...(bytes === undefined ? {} : { 'content-type': 'application/x-tar' }),
        },
        ...(body === undefined ? {} : { body, duplex: 'half' }),
      } as RequestInit & { duplex?: 'half' }
    );
    return app.fetch(request);
  };
  return {
    source,
    target,
    tamperTarget,
    call,
    applySchema,
    transfer,
    dataRoot,
    coreDb,
    store,
    userId,
    app,
  };
}

/** Applies an exact Source Thread audience through the current request, decision and configuration owners. */
async function restrictSourceThread(
  f: {
    dataRoot: string;
    coreDb: ReturnType<typeof openCoreDb>;
    store: FsStore;
    workspaceId: string;
    userId: string;
  },
  sourceThreadId: string
) {
  const manager = createRuntimeConfigManager({ dataRoot: f.dataRoot });
  const app = createApp({
    coreDb: f.coreDb,
    dataRoot: f.dataRoot,
    store: f.store,
    runtimeConfigManager: manager,
  });
  const decisionThread = await f.store.createThread(f.workspaceId, 'Source policy decision');
  const owner = { kind: 'workspace' as const, workspaceId: f.workspaceId };
  const scope = {
    subjects: [],
    actions: [],
    resources: [{ kind: 'container', container: { owner, kind: 'thread', id: sourceThreadId } }],
  };
  const common = {
    author: { kind: 'human', id: f.userId },
    authority: { kind: 'human', userId: f.userId },
    authoredAt: new Date().toISOString(),
    state: 'active',
    lifetime: { anchor: { owner, kind: 'workspace', id: f.workspaceId } },
  };
  const statements = [
    { ...common, id: 'source-current-audience', kind: 'managed-boundary', scope },
  ];
  const requested = await app.request(
    ...operationRequest(
      'workspace.resource-access-request',
      {
        workspaceId: f.workspaceId,
        threadId: decisionThread.id,
        change: {
          resource: { family: 'thread', id: sourceThreadId },
          replacement: { schemaVersion: 1, statements },
        },
      },
      { body: JSON.stringify({ requestId: randomUUID() }) }
    )
  );
  expect(requested.status, await requested.clone().text()).toBe(200);
  const request = (await requested.json()) as { id: string };
  await f.store.applyPendingRequestCommand(f.workspaceId, {
    action: 'grant-command',
    workspaceId: f.workspaceId,
    threadId: decisionThread.id,
    requestId: request.id,
    actor: { kind: 'user', id: f.userId },
    now: new Date().toISOString(),
    decisionContext: { kind: 'local', userId: f.userId },
  });
  const applied = await app.request(
    ...operationRequest('workspace.resource-access-apply', {
      workspaceId: f.workspaceId,
      threadId: decisionThread.id,
      approvalRequestId: request.id,
      confirmation: 'APPLY WORKSPACE RESOURCE POLICY',
    })
  );
  expect(applied.status, await applied.clone().text()).toBe(200);
  expect(await applied.json()).toMatchObject({ reloadStatus: 'applied' });
}

describe('Knowledge package public operation round trip', () => {
  it('preserves pinned Knowledge and binary originals, remints owned references, and refuses tampered bytes before publication', async () => {
    const f = await fixture();
    const original = Buffer.from([0x00, 0xff, 0x80, 0x0d, 0x0a, 0x41, 0xc3, 0x28, 0x00]);
    const ownerScope = { kind: 'workspace' as const, workspaceId: f.source.id };
    const owner = { dataRoot: f.dataRoot, ownerScope };
    const mounts = readKnowledgeMounts({ dataRoot: f.dataRoot, scope: ownerScope });
    expect(mounts).toEqual([
      {
        name: 'managed',
        backend: 'local',
        root: 'raw',
        default: true,
        knowledgeBaseId: f.source.knowledgeBaseId,
      },
    ]);
    const mount = mounts[0]!;
    const sourceAccess = {
      store: f.store,
      coreDb: f.coreDb,
      actor: { kind: 'user' as const, id: f.userId },
      requestActor: { kind: 'local' as const, userId: f.userId },
    };
    const capturedAt = '2026-10-19T00:00:00.000Z';
    // The existing fixture composes current Notebook admission with the real binary Source publisher.
    const binarySource = await captureWorkspaceSourceFixture({
      dataRoot: f.dataRoot,
      store: f.store,
      coreDb: f.coreDb,
      userId: f.userId,
      source: {
        id: allocateEntityId('ks'),
        workspaceId: f.source.id,
        kind: 'document',
        title: 'Exact binary original',
        contentDigest: digest(original),
        uri: null,
        originatingThreadId: null,
        originatingTurnId: null,
        originatingFileId: null,
        capturedAt,
        createdAt: capturedAt,
        updatedAt: capturedAt,
      },
      content: original,
    });
    const binaryPointer = readSourcePointers(owner, undefined, f.source.selection).get(
      binarySource.id
    )!;
    expect(binaryPointer.source).toMatchObject({
      id: binarySource.id,
      contentDigest: digest(original),
    });
    expect(binaryPointer.fields).toMatchObject({
      byteLength: original.length,
      contentRef: {
        knowledgeBaseId: f.source.knowledgeBaseId,
        contentDigest: digest(original),
        locator: { ownerScope, mount: mount.name },
        availability: 'available',
      },
    });
    const rawPath = `raw/${binaryPointer.fields.contentRef.locator.path}`;
    const storage = new LocalStorage({
      mounts: [
        {
          knowledgeBaseId: mount.knowledgeBaseId,
          ownerScope,
          name: mount.name,
          root: resolve(f.source.root, mount.root),
          managed: true,
        },
      ],
      stagingRoot: join(f.source.root, '.source-staging'),
    });
    onTestFinished(() => storage.close());
    const admit = () =>
      deriveManagedSourceAccess({
        owner,
        knowledgeBaseId: f.source.knowledgeBaseId,
        mount,
        access: sourceAccess,
        consumer: 'native',
        mode: 'read-only',
      });
    expect(admit()).toEqual({
      basis: 'knowledge',
      knowledgeBaseId: f.source.knowledgeBaseId,
      ownerScope,
      mount: mount.name,
      pathPrefix: 'sources',
      mode: 'read-only',
    });
    const read = await readSourceByteRange({
      storage,
      pointer: binaryPointer,
      admit,
      offset: 0,
      length: original.length,
    });
    expect(read.status, 'Binary setup must use current Native authority and real Storage').toBe(
      'ok'
    );
    if (read.status !== 'ok') throw new Error('Binary Storage setup failed.');
    expect(read.value).toEqual(original);
    const schemaNames = readdirSync(join(f.source.root, 'schema')).filter((name) =>
      name.endsWith('.yaml')
    );
    expect(schemaNames).toHaveLength(1);
    const schemaPath = `schema/${schemaNames[0]}`;
    const schema = `${readFileSync(join(f.source.root, schemaPath), 'utf8')}\n# Authored package round-trip schema annotation.\n`;
    writeFileSync(join(f.source.root, schemaPath), schema);
    await f.applySchema(f.source.id, schema);
    const capturedText = 'Exact Source original.\r\nUnicode Ω 雪.\n';
    const registered = await f.call('knowledge.source.register', f.source.id, {
      kind: 'document',
      title: 'Published original evidence',
      content: capturedText,
    });
    expect(registered.status, JSON.stringify(registered.body)).toBe(200);
    const sourcePin = `source:${registered.body.source.id}@${registered.body.source.contentDigest}`;
    const companionContent = serializeKnowledgePageFixture(
      {
        title: 'Companion',
        content: 'Independent companion page.',
        sourceReferences: [sourcePin],
        createdAt: capturedAt,
        updatedAt: capturedAt,
      },
      ownerScope
    );
    const companion = await f.call('knowledge.notebook.create', f.source.id, {
      baseRevision: f.source.notebook.publishedRevision(),
      path: 'nested/companion.md',
      content: companionContent,
      summary: 'Publish exact companion page.',
    });
    expect(companion.status, JSON.stringify(companion.body)).toBe(200);
    const companionBytes = f.source.notebook.readRevision(f.source.notebook.publishedRevision())
      .files['nested/companion.md']!;
    const companionUri = formatReferenceUri(
      {
        scopeId: `page/workspace/${f.source.id}/${f.source.knowledgeBaseId}`,
        objectId: 'nested/companion',
      },
      digest(companionBytes)
    );
    const originalUri = formatReferenceUri(
      {
        scopeId: `raw/workspace/${f.source.id}/${f.source.knowledgeBaseId}`,
        objectId: binaryPointer.fields.contentRef.locator.path,
      },
      digest(original)
    );
    const guideBody = `Exact guide: café 雪.\r\n[Original](../../${rawPath})\n[Qualified original](${originalUri})\n[Companion](${companionUri})`;
    const guideContent = serializeKnowledgePageFixture(
      {
        title: 'Package round-trip guide',
        content: guideBody,
        sourceReferences: [sourcePin, companionUri],
        createdAt: capturedAt,
        updatedAt: capturedAt,
      },
      ownerScope
    );
    const guide = await f.call('knowledge.notebook.create', f.source.id, {
      baseRevision: f.source.notebook.publishedRevision(),
      path: 'nested/guide.md',
      content: guideContent,
      summary: 'Publish exact package guide.',
    });
    expect(guide.status, JSON.stringify(guide.body)).toBe(200);
    const pinnedRevision = f.source.notebook.publishedRevision();
    const pinnedPages = f.source.notebook.readRevision(pinnedRevision).files;
    const admitted = await f.call('knowledge.notebook.list', f.source.id);
    expect(admitted.status, JSON.stringify(admitted.body)).toBe(200);
    expect(admitted.body.notebookRevision).toBe(pinnedRevision);
    expect(admitted.body.knowledgeBaseId).toBe(f.source.knowledgeBaseId);
    expect(admitted.body.pages).toContainEqual({
      id: 'nested/guide',
      path: 'nested/guide.md',
      content: guideContent,
      contentDigest: digest(guideContent),
    });
    const sourcePointers = readSourcePointers(owner, pinnedRevision, f.source.selection);
    expect([...sourcePointers.keys()].sort()).toEqual(
      [binarySource.id, registered.body.source.id].sort()
    );
    expect(sourcePointers.get(registered.body.source.id)!.fields.contentRef.contentDigest).toBe(
      digest(capturedText)
    );
    expect(f.target.knowledgeBaseId).not.toBe(f.source.knowledgeBaseId);

    // Expected RED before implementation: valid authorized Notebook setup reaches the missing export operation.
    const exported = await f.transfer('export', f.source.id);
    expect(
      exported.status,
      `Public Knowledge package export: ${await exported.clone().text()}`
    ).toBe(200);
    expect(exported.headers.get('content-type')?.split(';')[0]).toBe('application/x-tar');
    const archive = Buffer.from(await exported.arrayBuffer());
    const files = tarFiles(archive);
    const manifest = JSON.parse(files.get('manifest.json')!.bytes.toString('utf8'));
    expect(manifest).toMatchObject({
      format: 'openkit.knowledge-package',
      schemaVersion: 1,
      ownerScope: { kind: 'workspace', workspaceId: f.source.id },
      knowledgeBaseId: f.source.knowledgeBaseId,
      notebookRevision: pinnedRevision,
    });
    expect(manifest).not.toHaveProperty('formatVersion');
    expect(manifest.mounts.filter((mount: { default: boolean }) => mount.default)).toEqual([
      expect.objectContaining({ backend: 'local', root: 'raw/' }),
    ]);
    expect(manifest.contentInventory.map((entry: { path: string }) => entry.path).sort()).toEqual(
      [...files.keys()].filter((path) => path !== 'manifest.json').sort()
    );
    for (const entry of manifest.contentInventory) {
      const bytes = files.get(entry.path)!.bytes;
      expect(entry.byteLength, entry.path).toBe(bytes.length);
      expect(entry.contentDigest, entry.path).toBe(digest(bytes));
    }
    for (const [path, bytes] of Object.entries(pinnedPages))
      expect(files.get(`pages/${path}`)?.bytes, path).toEqual(Buffer.from(bytes));
    expect(files.get(schemaPath)?.bytes).toEqual(Buffer.from(schema));
    expect(files.get(rawPath)?.bytes).toEqual(original);
    const pointerPath = `sources/${registered.body.source.id}.md`;
    expect(files.get(pointerPath)?.bytes).toEqual(
      publishedFile(f.source.root, pinnedRevision, pointerPath)
    );
    const binaryPointerPath = `sources/${binarySource.id}.md`;
    expect(files.get(binaryPointerPath)?.bytes).toEqual(
      publishedFile(f.source.root, pinnedRevision, binaryPointerPath)
    );

    const targetSeed = f.target.notebook.publishedRevision();
    const imported = await f.transfer('import', f.target.id, archive);
    expect(imported.status, await imported.clone().text()).toBe(200);
    const result = await imported.json();
    expect(result).toMatchObject({
      workspaceId: f.target.id,
      knowledgeBaseId: f.target.knowledgeBaseId,
    });
    expect(result.notebookRevision).toBe(f.target.notebook.publishedRevision());
    expect(result.notebookRevision).not.toBe(targetSeed);
    expect(f.target.notebook.readRevision(result.notebookRevision).parentRevision).toBe(targetSeed);
    expect(readFileSync(join(f.target.root, schemaPath))).toEqual(Buffer.from(schema));
    const listed = await f.call('knowledge.notebook.list', f.target.id);
    expect(listed.status, JSON.stringify(listed.body)).toBe(200);
    expect(listed.body.notebookRevision).toBe(result.notebookRevision);
    const targetSources = await f.call('knowledge.source.list', f.target.id);
    expect(targetSources.status, JSON.stringify(targetSources.body)).toBe(200);
    expect(targetSources.body.items).toHaveLength(2);
    const targetSource = targetSources.body.items.find(
      (source: { contentDigest: string }) => source.contentDigest === digest(capturedText)
    );
    const targetBinarySource = targetSources.body.items.find(
      (source: { contentDigest: string }) => source.contentDigest === digest(original)
    );
    expect(targetSource).toBeDefined();
    expect(targetBinarySource).toBeDefined();
    expect(targetSource.id).not.toBe(registered.body.source.id);
    expect(targetSource.contentDigest).toBe(registered.body.source.contentDigest);
    expect(targetBinarySource.id).not.toBe(binarySource.id);
    const targetOwnerScope = { kind: 'workspace' as const, workspaceId: f.target.id };
    expect(readKnowledgeMounts({ dataRoot: f.dataRoot, scope: targetOwnerScope })).toEqual([
      {
        name: 'managed',
        backend: 'local',
        root: 'raw',
        default: true,
        knowledgeBaseId: f.target.knowledgeBaseId,
      },
    ]);
    const targetBinaryPointer = readSourcePointers(
      { dataRoot: f.dataRoot, ownerScope: targetOwnerScope },
      result.notebookRevision,
      f.target.selection
    ).get(targetBinarySource.id)!;
    expect(targetBinaryPointer.fields).toMatchObject({
      byteLength: original.length,
      contentRef: {
        knowledgeBaseId: f.target.knowledgeBaseId,
        contentDigest: digest(original),
        locator: { ownerScope: targetOwnerScope, mount: 'managed' },
        availability: 'available',
      },
    });
    expect(targetBinaryPointer.fields.contentRef.locator.path).toBe(
      binaryPointer.fields.contentRef.locator.path.replace(binarySource.id, targetBinarySource.id)
    );
    const targetRawPath = `raw/${targetBinaryPointer.fields.contentRef.locator.path}`;
    expect(readFileSync(join(f.target.root, targetRawPath))).toEqual(original);
    const targetPages = f.target.notebook.readRevision(result.notebookRevision).files;
    const targetCompanionUri = formatReferenceUri(
      {
        scopeId: `page/workspace/${f.target.id}/${f.target.knowledgeBaseId}`,
        objectId: 'nested/companion',
      },
      digest(targetPages['nested/companion.md']!)
    );
    const targetOriginalUri = formatReferenceUri(
      {
        scopeId: `raw/workspace/${f.target.id}/${f.target.knowledgeBaseId}`,
        objectId: targetBinaryPointer.fields.contentRef.locator.path,
      },
      digest(original)
    );
    const targetCompanion = parseOkfDocument({
      path: 'nested/companion.md',
      content: targetPages['nested/companion.md']!,
    });
    const targetGuide = parseOkfDocument({
      path: 'nested/guide.md',
      content: targetPages['nested/guide.md']!,
    });
    expect(targetCompanion.ok).toBe(true);
    expect(targetGuide.ok).toBe(true);
    if (!targetCompanion.ok || !targetGuide.ok)
      throw new Error('Imported Notebook page is invalid.');
    expect(targetCompanion.document.frontmatter).toMatchObject({
      type: 'KnowledgePage',
      title: 'Companion',
      scope: targetOwnerScope,
      source_refs: [`source:${targetSource.id}@${targetSource.contentDigest}`],
    });
    expect(targetCompanion.document.body).toBe('Independent companion page.\n');
    expect(targetGuide.document.frontmatter).toMatchObject({
      type: 'KnowledgePage',
      title: 'Package round-trip guide',
      scope: targetOwnerScope,
      source_refs: [`source:${targetSource.id}@${targetSource.contentDigest}`, targetCompanionUri],
    });
    expect(targetGuide.document.body).toBe(
      `${guideBody}\n`
        .replaceAll(companionUri, targetCompanionUri)
        .replaceAll(originalUri, targetOriginalUri)
        .replaceAll(`../../${rawPath}`, `../../${targetRawPath}`)
    );
    for (const path of ['nested/companion.md', 'nested/guide.md'])
      expect(listed.body.pages).toContainEqual({
        id: path.slice(0, -3),
        path,
        content: targetPages[path],
        contentDigest: digest(targetPages[path]!),
      });
    expect(targetPages['nested/guide.md']).not.toContain(f.source.id);
    expect(targetPages['nested/guide.md']).not.toContain(f.source.knowledgeBaseId);
    const targetPointer = publishedFile(
      f.target.root,
      result.notebookRevision,
      `sources/${targetSource.id}.md`
    ).toString('utf8');
    expect(targetPointer).toContain(f.target.knowledgeBaseId);
    expect(targetPointer).toContain(targetSource.contentDigest);
    expect(targetPointer).not.toContain(f.source.knowledgeBaseId);
    const parsedPointer = parseOkfDocument({
      path: `sources/${targetSource.id}.md`,
      content: targetPointer,
    });
    expect(parsedPointer.ok).toBe(true);
    if (!parsedPointer.ok) throw new Error('Imported Source pointer is invalid.');
    const contentRef = ContentReferenceSchema.parse(parsedPointer.document.frontmatter.contentRef);
    expect(contentRef).toMatchObject({
      knowledgeBaseId: f.target.knowledgeBaseId,
      contentDigest: digest(capturedText),
      locator: { ownerScope: { kind: 'workspace', workspaceId: f.target.id } },
      availability: 'available',
    });
    expect(readFileSync(join(f.target.root, 'raw', contentRef.locator.path))).toEqual(
      Buffer.from(capturedText)
    );
    expect(
      readDefaultKnowledgeBaseId({
        dataRoot: f.dataRoot,
        scope: { kind: 'workspace', workspaceId: f.target.id },
      })
    ).toBe(f.target.knowledgeBaseId);

    const beforeTamper = knowledgeFiles(f.tamperTarget.root);
    const tamperSeed = f.tamperTarget.notebook.publishedRevision();
    const tampered = Buffer.from(archive);
    const rawOffset = files.get(rawPath)!.offset;
    const firstByte = tampered[rawOffset];
    if (firstByte === undefined) throw new Error('Exported binary fixture is empty.');
    tampered[rawOffset] = firstByte ^ 1;
    const refused = await f.transfer('import', f.tamperTarget.id, tampered);
    expect(refused.status, await refused.clone().text()).toBe(400);
    expect(await refused.json()).toMatchObject({ code: 'invalid_request' });
    expect(f.tamperTarget.notebook.publishedRevision()).toBe(tamperSeed);
    expect(knowledgeFiles(f.tamperTarget.root)).toEqual(beforeTamper);
    expect(
      readDefaultKnowledgeBaseId({
        dataRoot: f.dataRoot,
        scope: { kind: 'workspace', workspaceId: f.tamperTarget.id },
      })
    ).toBe(f.tamperTarget.knowledgeBaseId);
  }, 120_000);
});

describe('Independent package boundary probes', () => {
  it('imports a valid package into a Workspace created through public workspace.create', async () => {
    const f = await fixture();
    const capturedAt = '2026-10-20T00:00:00.000Z';
    const ownerScope = { kind: 'workspace' as const, workspaceId: f.source.id };
    const content = serializeKnowledgePageFixture(
      {
        title: 'Public Workspace import witness',
        content: 'This page proves package import into a public Workspace.\n',
        createdAt: capturedAt,
        updatedAt: capturedAt,
      },
      ownerScope
    );
    const page = await f.call('knowledge.notebook.create', f.source.id, {
      baseRevision: f.source.notebook.publishedRevision(),
      path: 'public-workspace-import.md',
      content,
      summary: 'Publish the public Workspace import witness page.',
    });
    expect(page.status, JSON.stringify(page.body)).toBe(200);
    const exported = await f.transfer('export', f.source.id);
    expect(exported.status, await exported.clone().text()).toBe(200);
    const archive = Buffer.from(await exported.arrayBuffer());

    const created = await f.app.request(
      ...operationRequest(
        'workspace.create',
        {},
        {
          body: JSON.stringify({
            requestId: randomUUID(),
            name: 'Public Knowledge package target',
          }),
        }
      )
    );
    expect(created.status, await created.clone().text()).toBe(201);
    const workspace = (await created.json()) as { id: string };
    const selection = readTestWorkspaceNotebookSelection(f.dataRoot, workspace.id);
    const seedRevision = selection.notebook.publishedRevision();
    expect(selection.notebook.readRevision(seedRevision).metadata.producer).toEqual({
      kind: 'user',
      id: f.userId,
    });

    const imported = await f.transfer('import', workspace.id, archive);
    expect(imported.status, await imported.clone().text()).toBe(200);
    const result = await imported.json();
    expect(result).toMatchObject({ workspaceId: workspace.id });
    const importedSelection = readTestWorkspaceNotebookSelection(f.dataRoot, workspace.id);
    expect(result.notebookRevision).toBe(importedSelection.head.notebookCommit);
    expect(importedSelection.notebook.readRevision(result.notebookRevision).parentRevision).toBe(
      seedRevision
    );
    const files = importedSelection.notebook.readRevision(result.notebookRevision).files;
    const importedContent = files['public-workspace-import.md'];
    expect(importedContent).toBeDefined();
    const listed = await f.call('knowledge.notebook.list', workspace.id);
    expect(listed.status, JSON.stringify(listed.body)).toBe(200);
    expect(listed.body.notebookRevision).toBe(result.notebookRevision);
    expect(listed.body.pages).toContainEqual({
      id: 'public-workspace-import',
      path: 'public-workspace-import.md',
      content: importedContent,
      contentDigest: digest(importedContent!),
    });
  });

  it('refuses import when a public Workspace default mount was renamed, preserving configuration bytes', async () => {
    const f = await fixture();
    const capturedAt = '2026-10-20T00:00:00.000Z';
    const ownerScope = { kind: 'workspace' as const, workspaceId: f.source.id };
    const content = serializeKnowledgePageFixture(
      {
        title: 'Renamed mount refusal witness',
        content: 'This page must not replace an authored mount declaration.\n',
        createdAt: capturedAt,
        updatedAt: capturedAt,
      },
      ownerScope
    );
    const page = await f.call('knowledge.notebook.create', f.source.id, {
      baseRevision: f.source.notebook.publishedRevision(),
      path: 'renamed-mount-refusal.md',
      content,
      summary: 'Publish the renamed mount refusal witness page.',
    });
    expect(page.status, JSON.stringify(page.body)).toBe(200);
    const exported = await f.transfer('export', f.source.id);
    expect(exported.status, await exported.clone().text()).toBe(200);
    const archive = Buffer.from(await exported.arrayBuffer());

    const created = await f.app.request(
      ...operationRequest(
        'workspace.create',
        {},
        {
          body: JSON.stringify({
            requestId: randomUUID(),
            name: 'Renamed mount Knowledge package target',
          }),
        }
      )
    );
    expect(created.status, await created.clone().text()).toBe(201);
    const workspace = (await created.json()) as { id: string };
    const configPath = join(f.dataRoot, 'workspaces', workspace.id, 'config', 'workspace.jsonc');
    const createdConfig = readFileSync(configPath, 'utf8');
    const renamedConfig = applyEdits(
      createdConfig,
      modify(createdConfig, ['workspace', 'knowledgeMounts', 0, 'name'], 'customer-originals', {
        formattingOptions: { insertSpaces: true, tabSize: 2 },
      })
    );
    expect(renamedConfig).not.toBe(createdConfig);
    writeFileSync(configPath, renamedConfig);
    expect(
      readKnowledgeMounts({
        dataRoot: f.dataRoot,
        scope: { kind: 'workspace', workspaceId: workspace.id },
      })[0]?.name
    ).toBe('customer-originals');
    const seedRevision = readTestWorkspaceNotebookSelection(
      f.dataRoot,
      workspace.id
    ).notebook.publishedRevision();

    const refused = await f.transfer('import', workspace.id, archive);
    expect(refused.status, await refused.clone().text()).toBe(409);
    const refusal = await refused.json();
    expect(refusal).toMatchObject({ code: 'conflict' });
    expect(refusal.message).toContain('creation-owned default managed mount');
    expect(readFileSync(configPath, 'utf8')).toBe(renamedConfig);
    expect(
      readTestWorkspaceNotebookSelection(f.dataRoot, workspace.id).notebook.publishedRevision()
    ).toBe(seedRevision);
  });

  it('refuses import when workspace config declares knowledgeMounts twice, preserving bytes and head', async () => {
    const f = await fixture();
    const capturedAt = '2026-10-20T00:00:00.000Z';
    const ownerScope = { kind: 'workspace' as const, workspaceId: f.source.id };
    const content = serializeKnowledgePageFixture(
      {
        title: 'Duplicate mount refusal witness',
        content: 'This page must not replace an ambiguous mount declaration.\n',
        createdAt: capturedAt,
        updatedAt: capturedAt,
      },
      ownerScope
    );
    const page = await f.call('knowledge.notebook.create', f.source.id, {
      baseRevision: f.source.notebook.publishedRevision(),
      path: 'duplicate-mount-refusal.md',
      content,
      summary: 'Publish the duplicate mount refusal witness page.',
    });
    expect(page.status, JSON.stringify(page.body)).toBe(200);
    const sourceConfigPath = join(
      f.dataRoot,
      'workspaces',
      f.source.id,
      'config',
      'workspace.jsonc'
    );
    const sourceConfig = JSON.parse(readFileSync(sourceConfigPath, 'utf8'));
    const [sourceMount] = readKnowledgeMounts({ dataRoot: f.dataRoot, scope: ownerScope });
    sourceConfig.workspace.knowledgeMounts = [{ ...sourceMount, name: 'package-originals' }];
    writeFileSync(sourceConfigPath, `${JSON.stringify(sourceConfig, null, 2)}\n`);
    const exported = await f.transfer('export', f.source.id);
    expect(exported.status, await exported.clone().text()).toBe(200);
    const archive = Buffer.from(await exported.arrayBuffer());
    const manifest = JSON.parse(
      tarFiles(archive).get('manifest.json')?.bytes.toString('utf8') ?? ''
    );
    expect(manifest.mounts[0].name).toBe('package-originals');

    const created = await f.app.request(
      ...operationRequest(
        'workspace.create',
        {},
        {
          body: JSON.stringify({
            requestId: randomUUID(),
            name: 'Duplicate mount Knowledge package target',
          }),
        }
      )
    );
    expect(created.status, await created.clone().text()).toBe(201);
    const workspace = (await created.json()) as { id: string };
    const targetOwnerScope = { kind: 'workspace' as const, workspaceId: workspace.id };
    const knowledgeBaseId = readDefaultKnowledgeBaseId({
      dataRoot: f.dataRoot,
      scope: targetOwnerScope,
    });
    const configPath = join(f.dataRoot, 'workspaces', workspace.id, 'config', 'workspace.jsonc');
    const createdConfig = readFileSync(configPath, 'utf8');
    const marker = '"knowledgeMounts": [';
    const insertion = createdConfig.indexOf(marker);
    expect(insertion).toBeGreaterThanOrEqual(0);
    const authoredMount = {
      name: 'customer-originals',
      backend: 'local',
      root: 'raw',
      default: true,
      knowledgeBaseId,
    };
    const duplicatedConfig = `${createdConfig.slice(0, insertion)}"knowledgeMounts": ${JSON.stringify(
      [authoredMount]
    )},\n    ${createdConfig.slice(insertion)}`;
    writeFileSync(configPath, duplicatedConfig);
    expect(readKnowledgeMounts({ dataRoot: f.dataRoot, scope: targetOwnerScope })[0]?.name).toBe(
      'managed'
    );
    const seedRevision = readTestWorkspaceNotebookSelection(
      f.dataRoot,
      workspace.id
    ).notebook.publishedRevision();

    const refused = await f.transfer('import', workspace.id, archive);
    expect(refused.status, await refused.clone().text()).toBe(409);
    const refusal = await refused.json();
    expect(refusal).toMatchObject({ code: 'conflict' });
    expect(refusal.message).toContain('unambiguous');
    expect(refusal.message).toContain('knowledgeMounts');
    expect(readFileSync(configPath, 'utf8')).toBe(duplicatedConfig);
    expect(
      readTestWorkspaceNotebookSelection(f.dataRoot, workspace.id).notebook.publishedRevision()
    ).toBe(seedRevision);
  });

  it('refuses a differing-schema package after native target maintenance without changing the target', async () => {
    const f = await fixture();
    const importedSchema = `${f.source.selection.scopeSchemaText}\n# Maintained-target refusal package.\n`;
    expect(parseScopeKnowledgeSchema(importedSchema).ok).toBe(true);
    await f.applySchema(f.source.id, importedSchema);
    const exported = await f.transfer('export', f.source.id);
    expect(exported.status, await exported.clone().text()).toBe(200);
    const archive = Buffer.from(await exported.arrayBuffer());
    const maintained = await f.call('knowledge.notebook.update', f.target.id, {
      baseRevision: f.target.selection.head.notebookCommit,
      changes: [
        {
          path: 'index.md',
          content: '---\nokf_version: "0.2"\n---\n# Authored target overview\n',
        },
      ],
      summary: 'Maintain the target before package import',
    });
    expect(maintained.status, JSON.stringify(maintained.body)).toBe(200);
    const before = f.target.selection;
    expect(before.head.notebookCommit).toBe(maintained.body.notebookRevision);
    expect(before.scopeSchemaText).not.toBe(importedSchema);
    const beforeFiles = knowledgeFiles(f.target.root);
    const beforeReceipts = f.store.listCommandRequests(f.target.id);

    const refused = await f.transfer('import', f.target.id, archive);
    expect(refused.status, await refused.clone().text()).toBe(409);
    const refusal = await refused.json();
    expect(refusal).toMatchObject({ code: 'conflict' });
    expect(refusal.message).toContain('unchanged empty Notebook seed');
    expect(refusal.message).toContain('only its initial revision');
    expect(f.target.selection.head).toEqual(before.head);
    expect(f.target.selection.scopeSchemaText).toBe(before.scopeSchemaText);
    expect(knowledgeFiles(f.target.root)).toEqual(beforeFiles);
    expect(f.store.listCommandRequests(f.target.id)).toEqual(beforeReceipts);
    expect(
      readDefaultKnowledgeBaseId({
        dataRoot: f.dataRoot,
        scope: { kind: 'workspace', workspaceId: f.target.id },
      })
    ).toBe(f.target.knowledgeBaseId);
  });

  it('keeps bootstrap replacement exact while preserving the legacy default seed', async () => {
    const f = await fixture();
    const exported = await f.transfer('export', f.source.id);
    expect(exported.status).toBe(200);
    const archive = Buffer.from(await exported.arrayBuffer());
    const schemaPath = join(f.target.root, 'schema', 'scope-schema.yaml');
    const seedText = readFileSync(schemaPath, 'utf8');
    const customized = `${seedText.replace(/^maintainer:.*\n/m, '')}maintainer: Another maintainer\n`;
    expect(parseScopeKnowledgeSchema(customized).ok).toBe(true);
    writeFileSync(schemaPath, customized);
    await f.applySchema(f.target.id, customized);
    const seed = f.target.notebook.publishedRevision();
    const before = knowledgeFiles(f.target.root);
    const refused = await f.transfer('import', f.target.id, archive);
    expect(refused.status, await refused.clone().text()).toBe(409);
    expect(f.target.notebook.publishedRevision()).toBe(seed);
    expect(knowledgeFiles(f.target.root)).toEqual(before);
    writeFileSync(schemaPath, DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_TEXT);
    await f.applySchema(f.target.id, DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_TEXT);
    const legacy = await f.transfer('import', f.target.id, archive);
    expect(legacy.status, await legacy.clone().text()).toBe(200);
    expect(readFileSync(schemaPath, 'utf8')).toBe(
      readFileSync(join(f.source.root, 'schema', 'scope-schema.yaml'), 'utf8')
    );
  });

  it('replays a completed import and preserves authored code literals', async () => {
    const f = await fixture();
    const registered = await f.call('knowledge.source.register', f.source.id, {
      kind: 'document',
      title: 'Original',
      content: 'Exact original.',
    });
    expect(registered.status).toBe(200);
    const id = registered.body.source.id;
    const pointer = readSourcePointers(
      { dataRoot: f.dataRoot, ownerScope: { kind: 'workspace', workspaceId: f.source.id } },
      undefined,
      f.source.selection
    ).get(id)!;
    const href = `../raw/${pointer.fields.contentRef.locator.path}`;
    const body = `[Original](${href})\n\n[Reference][original]\n\n[original]: ${href}\n\nKeep this literal: \`${href}\`\n\n\`\`\`md\n[literal](${href})\n\`\`\`\n`;
    const content = serializeKnowledgePageFixture(
      {
        title: 'Guide',
        content: body,
        sourceReferences: [`source:${id}@${registered.body.source.contentDigest}`],
        createdAt: '2026-10-19T00:00:00.000Z',
        updatedAt: '2026-10-19T00:00:00.000Z',
      },
      { kind: 'workspace', workspaceId: f.source.id }
    );
    const page = await f.call('knowledge.notebook.create', f.source.id, {
      baseRevision: f.source.notebook.publishedRevision(),
      path: 'guide.md',
      content,
      summary: 'Publish guide.',
    });
    expect(page.status, JSON.stringify(page.body)).toBe(200);
    const exported = await f.transfer('export', f.source.id);
    expect(exported.status).toBe(200);
    const bytes = Buffer.from(await exported.arrayBuffer());
    const requestId = randomUUID();
    const runImport = () =>
      f.app.fetch(
        new Request(
          `http://localhost/api/app/operations/knowledge.package.import?workspaceId=${f.target.id}`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/x-tar', 'x-openkit-request-id': requestId },
            body: bytes,
          }
        )
      );
    const first = await runImport();
    const firstText = await first.text();
    expect(first.status, firstText).toBe(200);
    const imported = parseOkfDocument({
      path: 'guide.md',
      content: f.target.notebook.readRevision(f.target.notebook.publishedRevision()).files[
        'guide.md'
      ]!,
    });
    expect(imported.ok).toBe(true);
    if (!imported.ok) throw new Error('No imported guide.');
    expect.soft(imported.document.body).toContain(`Keep this literal: \`${href}\``);
    expect.soft(imported.document.body).toContain(`[literal](${href})`);
    const sources = readSourcePointers(
      { dataRoot: f.dataRoot, ownerScope: { kind: 'workspace', workspaceId: f.target.id } },
      undefined,
      f.target.selection
    );
    const targetHref = `../raw/${[...sources.values()][0]!.fields.contentRef.locator.path}`;
    expect.soft(imported.document.body).toContain(`[Original](${targetHref})`);
    expect.soft(imported.document.body).toContain(`[original]: ${targetHref}`);
    const retry = await runImport();
    const retryText = await retry.text();
    expect.soft(retry.status, retryText).toBe(200);
    if (retry.status === 200) expect(JSON.parse(retryText)).toEqual(JSON.parse(firstText));
  });
});

it('stops export disclosure when its Source origin becomes restricted', async () => {
  const f = await fixture();
  const origin = await f.store.createThread(f.source.id, 'Initially shared Source');
  const secret = 'SOURCE-REVOKED-TAIL-MARKER';
  const registered = await f.call('knowledge.source.register', f.source.id, {
    kind: 'document',
    title: 'Source',
    content: 'x'.repeat(1024 * 1024) + secret,
    originatingThreadId: origin.id,
  });
  expect(registered.status, JSON.stringify(registered.body)).toBe(200);
  const token = createOpenKitAccessTokenRecord(f.coreDb, {
    ownerUserId: f.userId,
    scope: 'workspace-readonly',
    workspaceIds: [f.source.id],
    expiresAt: '2099-01-01T00:00:00.000Z',
  });
  const server = createApp({
    mode: 'server',
    coreDb: f.coreDb,
    dataRoot: f.dataRoot,
    store: f.store,
  });
  const exported = await server.fetch(
    new Request(
      `http://127.0.0.1/api/app/operations/knowledge.package.export?workspaceId=${f.source.id}`,
      { method: 'POST', headers: { authorization: `Bearer ${token.secret}` } }
    )
  );
  expect(exported.status).toBe(200);
  await restrictSourceThread({ ...f, workspaceId: f.source.id }, origin.id);
  const denied = await server.fetch(
    new Request('http://127.0.0.1/api/app/operations/knowledge.source.read', {
      method: 'POST',
      headers: { authorization: `Bearer ${token.secret}`, 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceId: f.source.id, sourceId: registered.body.source.id }),
    })
  );
  expect(denied.status, await denied.text()).toBe(403);
  const outcome = await exported.arrayBuffer().then(
    (bytes) => ({
      complete: true,
      bytes: bytes.byteLength,
      containsSecret: Buffer.from(bytes).includes(secret),
    }),
    (error) => ({ complete: false, error: String(error) })
  );
  expect(outcome.complete).toBe(false);
});

/** Observes actual posted shutdown requests and the original replies from the same Worker. */
function observeKnowledgeShutdownAcknowledgements() {
  const requests = new Map<Worker, Set<number>>();
  const replies = new Map<Worker, Set<number>>();
  const unexpected: unknown[] = [];
  const postMessage = Worker.prototype.postMessage;
  const emit = Worker.prototype.emit;
  const posting = vi.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (
    this: Worker,
    ...args: Parameters<Worker['postMessage']>
  ) {
    const value = args[0] as { operation?: string; id?: number } | undefined;
    if (value?.operation === 'shutdown' && typeof value.id === 'number') {
      const ids = requests.get(this) ?? new Set<number>();
      if (ids.has(value.id)) throw new Error('Duplicate actual Native shutdown request.');
      ids.add(value.id);
      requests.set(this, ids);
    }
    return Reflect.apply(postMessage, this, args);
  });
  const receiving = vi.spyOn(Worker.prototype, 'emit').mockImplementation(function (
    this: Worker,
    event: string | symbol,
    ...args: unknown[]
  ) {
    const value = args[0] as { operation?: string; id?: number; status?: string } | undefined;
    if (event === 'message' && value?.operation === 'shutdown') {
      if (
        value.status !== 'ok' ||
        typeof value.id !== 'number' ||
        !requests.get(this)?.has(value.id)
      )
        unexpected.push(value);
      else {
        const ids = replies.get(this) ?? new Set<number>();
        if (ids.has(value.id)) throw new Error('Duplicate original Native shutdown reply.');
        ids.add(value.id);
        replies.set(this, ids);
      }
    }
    return Reflect.apply(emit, this, [event, ...args]);
  });
  return {
    assertAcknowledged() {
      expect(requests.size).toBeGreaterThan(0);
      expect(unexpected).toEqual([]);
      expect(replies.size).toBe(requests.size);
      for (const [worker, ids] of requests) expect(replies.get(worker)).toEqual(ids);
    },
    restore() {
      receiving.mockRestore();
      posting.mockRestore();
    },
  };
}

it.each(['before-consumption', 'after-first-chunk'] as const)(
  'releases the owned public Knowledge export reader when cancelled %s',
  async (phase) => {
    const f = await fixture();
    const observed = observeKnowledgeShutdownAcknowledgements();
    onTestFinished(() => observed.restore());
    // Reuse the existing disclosure probe's real one-MiB Source fixture, not another scope.
    const registered = await f.call('knowledge.source.register', f.source.id, {
      kind: 'document',
      title: 'Original cancellation Source',
      content: 'x'.repeat(1024 * 1024) + 'ORIGINAL-CANCELLED-EXPORT-SOURCE',
    });
    expect(registered.status, JSON.stringify(registered.body)).toBe(200);
    const beforeFiles = knowledgeFiles(f.source.root);
    const beforeHead = f.source.selection.head;
    const beforeRevision = f.source.notebook.publishedRevision();
    const exported = await f.transfer('export', f.source.id);
    expect(exported.status).toBe(200);
    expect(exported.headers.get('content-type')?.split(';')[0]).toBe('application/x-tar');
    expect(exported.body).not.toBeNull();
    const body = exported.body!;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    onTestFinished(async () => {
      try {
        if (reader) await reader.cancel('fixture cleanup after original result');
        else await body.cancel('fixture cleanup after original result');
      } finally {
        reader?.releaseLock();
      }
    });
    const progress = { cancelled: false, canonicalChecked: false, nativeShutdownInvoked: false };
    onTestFinished(() => {
      expect(progress, 'actual public cancellation and native-close boundary reached').toEqual({
        cancelled: true,
        canonicalChecked: true,
        nativeShutdownInvoked: true,
      });
    });
    expect(exported.bodyUsed).toBe(false);
    if (phase === 'before-consumption') {
      expect(body.locked).toBe(false);
      await body.cancel('cancel actual public export before consuming its body');
    } else {
      reader = body.getReader();
      const first = await reader.read();
      expect(first.done).toBe(false);
      expect(first.value!.byteLength).toBeGreaterThan(0);
      expect(exported.bodyUsed).toBe(true);
      await reader.cancel('cancel actual public export after its first delivered chunk');
      reader.releaseLock();
      reader = undefined;
    }
    progress.cancelled = true;
    expect(knowledgeFiles(f.source.root)).toEqual(beforeFiles);
    expect(f.source.selection.head).toEqual(beforeHead);
    expect(f.source.notebook.publishedRevision()).toBe(beforeRevision);
    progress.canonicalChecked = true;
    // Storage65: cancellation must release the actual route-owned reader so the original
    // Native close can finish. The existing seven physical-close oracles remain separate.
    progress.nativeShutdownInvoked = true;
    await expect(shutdownControlStoreWorkerClient()).resolves.toBeUndefined();
    observed.assertAcknowledged();
    expect(knowledgeFiles(f.source.root)).toEqual(beforeFiles);
    expect(f.source.selection.head).toEqual(beforeHead);
    expect(f.source.notebook.publishedRevision()).toBe(beforeRevision);
  }
);
