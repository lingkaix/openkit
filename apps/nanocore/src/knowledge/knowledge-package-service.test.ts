import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { allocateEntityId } from '@openkit/protocol';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Actor } from '../auth/identity.js';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import { getAppApiRouteDefinition } from '../openapi.js';
import { OperationError } from '../operation-error.js';
import { createThread } from '../runtime/work-history-writes.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import * as fileWorkerClient from '../storage/file-worker-client.js';
import {
  createKnowledgePackageStaging,
  KNOWLEDGE_PACKAGE_MEDIA_TYPE,
  KnowledgePackageClientError,
  knowledgePackageArchive,
  stageKnowledgePackage,
} from '../storage/knowledge-package/archive.js';
import { createStorageFixture, type StorageFixture } from '../test-support/storage-fixture.js';
import {
  exportKnowledgePackageOffMain,
  importKnowledgePackageOffMain,
  registerKnowledgePackageRoutesOffMain,
} from './knowledge-package-service.js';
import { KnowledgeNotebook } from './notebook.js';
import { createKnowledgeOperationImplementations } from './workspace-knowledge-service.js';

function knowledgePage(
  workspaceId: string,
  title: string,
  body: string,
  sourceRef?: string
): string {
  const authored = '2026-12-22T00:00:00.000Z';
  return [
    '---',
    'type: "KnowledgePage"',
    `title: ${JSON.stringify(title)}`,
    'schema_version: "openkit-scope-knowledge-schema-v1"',
    'openkit_status: "active"',
    'status: "stable"',
    `scope: ${JSON.stringify({ kind: 'workspace', workspaceId })}`,
    'required_features: ["openkit.knowledge-owner-scope.v1","openkit.knowledge-git-notebook.v1"]',
    `source_refs: ${JSON.stringify(sourceRef ? [sourceRef] : [])}`,
    'review_state: "user-authored"',
    'sensitivity: "normal"',
    'freshness: "current"',
    `created_at: "${authored}"`,
    `updated_at: "${authored}"`,
    '---',
    body,
    '',
  ].join('\n');
}

function makeContext(userId: string) {
  return {
    kind: 'public' as const,
    actorRef: { kind: 'user' as const, id: userId },
    caller: { kind: 'user' as const, userId, isDeploymentAdministrator: false },
    scope: { kind: 'workspace' as const },
  };
}

describe('knowledge package off-Main export and import', () => {
  const fixtures: StorageFixture[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    await fileWorkerClient.shutdownFileWorker();
    // Close all direct SQLite handles first so shutdownAllCoreStorageClients can checkpoint every WAL cleanly.
    for (const fixture of fixtures) {
      fixture.workspace.close();
      fixture.core.close();
    }
    while (fixtures.length > 0) {
      await fixtures.pop()!.close();
    }
  });

  it('exports a Workspace Knowledge Base, blocks private-Thread Sources for peers, imports into a fresh Workspace with reminted IDs, handles replay and conflict, and rejects non-empty targets', async () => {
    const ownerId = allocateEntityId('usr');
    const peerId = allocateEntityId('usr');
    const ownerCtx = makeContext(ownerId);

    // 1. Seed Workspace A with a Source and a Knowledge page referencing it, then export tar bytes.
    const fixtureA = createStorageFixture([ownerId, peerId]);
    fixtures.push(fixtureA);
    const fileAdmissionA = new FileStorageAdmission(fixtureA.dataRoot, () => 0n);
    const opsA = createKnowledgeOperationImplementations({ dataRoot: fixtureA.dataRoot });

    const registered = await opsA['knowledge.source.register'](
      {
        workspaceId: fixtureA.workspaceId,
        requestId: randomUUID(),
        kind: 'document',
        title: 'Launch brief',
        content: 'Raw launch brief content.',
      },
      ownerCtx as never
    );
    const sourceRef = `source:${registered.source.id}@${registered.source.contentDigest}`;
    const listedA = await opsA['knowledge.notebook.list'](
      { workspaceId: fixtureA.workspaceId },
      ownerCtx as never
    );
    await opsA['knowledge.notebook.create'](
      {
        workspaceId: fixtureA.workspaceId,
        requestId: randomUUID(),
        baseRevision: listedA.notebookRevision,
        path: 'launch.md',
        summary: 'Add launch page',
        content: knowledgePage(fixtureA.workspaceId, 'Launch', 'Launch page body.', sourceRef),
      },
      ownerCtx as never
    );

    const exportStage = await createKnowledgePackageStaging(fixtureA.dataRoot);
    const exportDir = join(exportStage.root, 'package');
    const exported = await exportKnowledgePackageOffMain({
      dataRoot: fixtureA.dataRoot,
      workspaceId: fixtureA.workspaceId,
      caller: ownerCtx.caller,
      directory: exportDir,
      fileAdmission: fileAdmissionA,
    });
    const chunks: Buffer[] = [];
    for await (const chunk of knowledgePackageArchive(exportDir, exported.manifest)) {
      chunks.push(Buffer.from(chunk));
    }
    const tarBytes = Buffer.concat(chunks);
    await exportStage.remove();
    expect(tarBytes.byteLength).toBeGreaterThan(0);

    // Export a second, distinct package (for idempotency conflict test later).
    const listedA2 = await opsA['knowledge.notebook.list'](
      { workspaceId: fixtureA.workspaceId },
      ownerCtx as never
    );
    await opsA['knowledge.notebook.create'](
      {
        workspaceId: fixtureA.workspaceId,
        requestId: randomUUID(),
        baseRevision: listedA2.notebookRevision,
        path: 'extra.md',
        summary: 'Add extra page',
        content: knowledgePage(fixtureA.workspaceId, 'Extra', 'Extra page body.'),
      },
      ownerCtx as never
    );
    const exportStage2 = await createKnowledgePackageStaging(fixtureA.dataRoot);
    const exportDir2 = join(exportStage2.root, 'package');
    const exported2 = await exportKnowledgePackageOffMain({
      dataRoot: fixtureA.dataRoot,
      workspaceId: fixtureA.workspaceId,
      caller: ownerCtx.caller,
      directory: exportDir2,
      fileAdmission: fileAdmissionA,
    });
    const chunks2: Buffer[] = [];
    for await (const chunk of knowledgePackageArchive(exportDir2, exported2.manifest)) {
      chunks2.push(Buffer.from(chunk));
    }
    const tarBytes2 = Buffer.concat(chunks2);
    await exportStage2.remove();

    // Private-Thread Source blocks export for another member who cannot read that private Thread.
    const privateThreadId = allocateEntityId('th');
    const now = '2026-12-22T00:00:00.000Z';
    await createThread(
      {
        dataRoot: fixtureA.dataRoot,
        owner: { kind: 'workspace', workspaceId: fixtureA.workspaceId },
        caller: ownerCtx.caller,
      },
      {
        id: privateThreadId,
        owner: { kind: 'workspace', workspaceId: fixtureA.workspaceId },
        name: 'Owner secret notes',
        preview: 'Owner secret notes',
        status: 'active',
        entryPath: 'conversation',
        visibility: 'private',
        privateOwnerUserId: ownerId,
        createdAt: now,
        updatedAt: now,
      }
    );
    await opsA['knowledge.source.register'](
      {
        workspaceId: fixtureA.workspaceId,
        requestId: randomUUID(),
        kind: 'document',
        title: 'Private thread source',
        content: 'Confidential private source bytes.',
        originatingThreadId: privateThreadId,
      },
      ownerCtx as never
    );
    const peerStage = await createKnowledgePackageStaging(fixtureA.dataRoot);
    try {
      await expect(
        exportKnowledgePackageOffMain({
          dataRoot: fixtureA.dataRoot,
          workspaceId: fixtureA.workspaceId,
          caller: { kind: 'user', userId: peerId, isDeploymentAdministrator: false },
          directory: join(peerStage.root, 'package'),
          fileAdmission: fileAdmissionA,
        })
      ).rejects.toThrow(OperationError);
    } finally {
      rmSync(peerStage.root, { recursive: true, force: true });
    }

    await fixtures.pop()!.close();

    // 2. Stage the tar stream and import into fresh Workspace B.
    const fixtureB = createStorageFixture([ownerId, peerId]);
    fixtures.push(fixtureB);
    const fileAdmissionB = new FileStorageAdmission(fixtureB.dataRoot, () => 0n);
    const opsB = createKnowledgeOperationImplementations({ dataRoot: fixtureB.dataRoot });

    const importStage = await createKnowledgePackageStaging(fixtureB.dataRoot);
    const importDir = join(importStage.root, 'package');
    mkdirSync(importDir, { recursive: true });
    await stageKnowledgePackage(
      new Request('http://local/import', {
        method: 'POST',
        headers: { 'content-type': KNOWLEDGE_PACKAGE_MEDIA_TYPE },
        body: tarBytes,
      }),
      importDir,
      fileAdmissionB
    );
    const importRequestId = randomUUID();
    const imported = await importKnowledgePackageOffMain({
      dataRoot: fixtureB.dataRoot,
      workspaceId: fixtureB.workspaceId,
      requestId: importRequestId,
      caller: ownerCtx.caller,
      actor: ownerCtx.actorRef,
      directory: importDir,
      fileAdmission: fileAdmissionB,
    });
    expect(imported.workspaceId).toBe(fixtureB.workspaceId);

    // Verify imported Notebook page and reminted Source exist in Workspace B.
    const listedB = await opsB['knowledge.notebook.list'](
      { workspaceId: fixtureB.workspaceId },
      ownerCtx as never
    );
    const importedPage = listedB.pages.find((entry) => entry.path === 'launch.md');
    expect(importedPage?.content).toContain('Launch page body.');
    expect(importedPage?.content).toContain(fixtureB.workspaceId);
    const sourcesB = await opsB['knowledge.source.list'](
      { workspaceId: fixtureB.workspaceId },
      ownerCtx as never
    );
    expect(sourcesB.items).toHaveLength(1);
    expect(sourcesB.items[0]?.title).toBe('Launch brief');
    expect(sourcesB.items[0]?.id).not.toBe(registered.source.id);

    // Exact replay returns the same revision without failing the bootstrap-only check.
    const replayed = await importKnowledgePackageOffMain({
      dataRoot: fixtureB.dataRoot,
      workspaceId: fixtureB.workspaceId,
      requestId: importRequestId,
      caller: ownerCtx.caller,
      actor: ownerCtx.actorRef,
      directory: importDir,
      fileAdmission: fileAdmissionB,
    });
    expect(replayed).toEqual(imported);

    // Same requestId with different package fails with 409 idempotency_key_conflict.
    const importStage2 = await createKnowledgePackageStaging(fixtureB.dataRoot);
    const importDir2 = join(importStage2.root, 'package');
    mkdirSync(importDir2, { recursive: true });
    await stageKnowledgePackage(
      new Request('http://local/import', {
        method: 'POST',
        headers: { 'content-type': KNOWLEDGE_PACKAGE_MEDIA_TYPE },
        body: tarBytes2,
      }),
      importDir2,
      fileAdmissionB
    );
    await expect(
      importKnowledgePackageOffMain({
        dataRoot: fixtureB.dataRoot,
        workspaceId: fixtureB.workspaceId,
        requestId: importRequestId,
        caller: ownerCtx.caller,
        actor: ownerCtx.actorRef,
        directory: importDir2,
        fileAdmission: fileAdmissionB,
      })
    ).rejects.toMatchObject({ code: 'idempotency_key_conflict', status: 409 });
    await importStage2.remove();

    // New requestId against non-empty Workspace B fails with 409 conflict.
    await expect(
      importKnowledgePackageOffMain({
        dataRoot: fixtureB.dataRoot,
        workspaceId: fixtureB.workspaceId,
        requestId: randomUUID(),
        caller: ownerCtx.caller,
        actor: ownerCtx.actorRef,
        directory: importDir,
        fileAdmission: fileAdmissionB,
      })
    ).rejects.toMatchObject({ code: 'conflict', status: 409 });

    await importStage.remove();
  });

  it('A1 + A4: imports and streams off-Main within latency budget, marks imported revision externallyInfluenced=true, and inherits influence on subsequent human edits', async () => {
    const ownerId = allocateEntityId('usr');
    const ownerCtx = makeContext(ownerId);

    const fixtureA = createStorageFixture([ownerId]);
    fixtures.push(fixtureA);
    const fileAdmissionA = new FileStorageAdmission(fixtureA.dataRoot, () => 0n);
    const opsA = createKnowledgeOperationImplementations({ dataRoot: fixtureA.dataRoot });

    const src = await opsA['knowledge.source.register'](
      {
        workspaceId: fixtureA.workspaceId,
        requestId: randomUUID(),
        kind: 'document',
        title: 'External reference',
        content: 'Raw source content for influence & off-Main verification.',
      },
      ownerCtx as never
    );
    const listedA = await opsA['knowledge.notebook.list'](
      { workspaceId: fixtureA.workspaceId },
      ownerCtx as never
    );
    await opsA['knowledge.notebook.create'](
      {
        workspaceId: fixtureA.workspaceId,
        requestId: randomUUID(),
        baseRevision: listedA.notebookRevision,
        path: 'imported.md',
        summary: 'Add page',
        content: knowledgePage(
          fixtureA.workspaceId,
          'Imported',
          'Imported body.',
          `source:${src.source.id}@${src.source.contentDigest}`
        ),
      },
      ownerCtx as never
    );

    const fixtureB = createStorageFixture([ownerId]);
    fixtures.push(fixtureB);
    const fileAdmissionB = new FileStorageAdmission(fixtureB.dataRoot, () => 0n);
    const opsB = createKnowledgeOperationImplementations({ dataRoot: fixtureB.dataRoot });
    // Warm fixtureB's storage worker and empty bootstrap seed before measuring serving latency.
    await opsB['knowledge.notebook.list']({ workspaceId: fixtureB.workspaceId }, ownerCtx as never);

    const samples: number[] = [];
    const intervalMs = 5;
    let lastTick = performance.now();
    const timer = setInterval(() => {
      const now = performance.now();
      samples.push(Math.max(0, now - lastTick - intervalMs));
      lastTick = now;
    }, intervalMs);

    try {
      const exportStage = await createKnowledgePackageStaging(fixtureA.dataRoot);
      const exportDir = join(exportStage.root, 'package');
      const exported = await exportKnowledgePackageOffMain({
        dataRoot: fixtureA.dataRoot,
        workspaceId: fixtureA.workspaceId,
        caller: ownerCtx.caller,
        directory: exportDir,
        fileAdmission: fileAdmissionA,
      });
      const chunks: Buffer[] = [];
      for await (const chunk of knowledgePackageArchive(exportDir, exported.manifest)) {
        await exported.revalidateDisclosure();
        chunks.push(Buffer.from(chunk));
      }
      const tarBytes = Buffer.concat(chunks);
      await exportStage.remove();

      const importStage = await createKnowledgePackageStaging(fixtureB.dataRoot);
      const importDir = join(importStage.root, 'package');
      mkdirSync(importDir, { recursive: true });
      await stageKnowledgePackage(
        new Request('http://local/import', {
          method: 'POST',
          headers: { 'content-type': KNOWLEDGE_PACKAGE_MEDIA_TYPE },
          body: tarBytes,
        }),
        importDir,
        fileAdmissionB
      );
      const imported = await importKnowledgePackageOffMain({
        dataRoot: fixtureB.dataRoot,
        workspaceId: fixtureB.workspaceId,
        requestId: randomUUID(),
        caller: ownerCtx.caller,
        actor: ownerCtx.actorRef,
        directory: importDir,
        fileAdmission: fileAdmissionB,
      });
      await importStage.remove();

      // A4: Imported revision MUST carry externallyInfluenced = true.
      const repoB = join(
        fixtureB.dataRoot,
        'workspaces',
        fixtureB.workspaceId,
        'knowledge',
        'notebook.git'
      );
      const nbB = new KnowledgeNotebook({
        repositoryPath: repoB,
        selectedRevision: imported.notebookRevision,
      });
      const importedCommit = await nbB.inspectRevisionAsync(imported.notebookRevision);
      expect(importedCommit.metadata.externallyInfluenced).toBe(true);

      // A4: A subsequent human edit on that imported Notebook MUST inherit externallyInfluenced = true.
      const followUp = await opsB['knowledge.notebook.update'](
        {
          workspaceId: fixtureB.workspaceId,
          requestId: randomUUID(),
          baseRevision: imported.notebookRevision,
          changes: [
            {
              path: 'imported.md',
              content: knowledgePage(fixtureB.workspaceId, 'Imported', 'Follow-up human edit.'),
            },
          ],
          summary: 'Follow-up edit after import',
        },
        ownerCtx as never
      );
      const followUpCommit = await nbB.inspectRevisionAsync(followUp.notebookRevision);
      expect(followUpCommit.metadata.externallyInfluenced).toBe(true);
    } finally {
      clearInterval(timer);
    }

    const sorted = [...samples].sort((a, b) => a - b);
    const p99 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.99))] ?? 0;
    const p999 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.999))] ?? 0;
    expect(p99).toBeLessThanOrEqual(20);
    expect(p999).toBeLessThanOrEqual(50);
  });

  it('A2: cleans up installed originals and partial projections on pre-commit abort and between-projection failures so exact retry succeeds', async () => {
    const ownerId = allocateEntityId('usr');
    const ownerCtx = makeContext(ownerId);

    // Export a package with one raw original from Workspace A.
    const fixtureA = createStorageFixture([ownerId]);
    fixtures.push(fixtureA);
    const fileAdmissionA = new FileStorageAdmission(fixtureA.dataRoot, () => 0n);
    const opsA = createKnowledgeOperationImplementations({ dataRoot: fixtureA.dataRoot });
    const src = await opsA['knowledge.source.register'](
      {
        workspaceId: fixtureA.workspaceId,
        requestId: randomUUID(),
        kind: 'document',
        title: 'Cleanable original',
        content: 'Raw bytes that must be removed on pre-commit cancel.',
      },
      ownerCtx as never
    );
    const listedA = await opsA['knowledge.notebook.list'](
      { workspaceId: fixtureA.workspaceId },
      ownerCtx as never
    );
    await opsA['knowledge.notebook.create'](
      {
        workspaceId: fixtureA.workspaceId,
        requestId: randomUUID(),
        baseRevision: listedA.notebookRevision,
        path: 'note.md',
        summary: 'Add note',
        content: knowledgePage(
          fixtureA.workspaceId,
          'Note',
          'Note body.',
          `source:${src.source.id}@${src.source.contentDigest}`
        ),
      },
      ownerCtx as never
    );
    const exportStage = await createKnowledgePackageStaging(fixtureA.dataRoot);
    const exportDir = join(exportStage.root, 'package');
    const exported = await exportKnowledgePackageOffMain({
      dataRoot: fixtureA.dataRoot,
      workspaceId: fixtureA.workspaceId,
      caller: ownerCtx.caller,
      directory: exportDir,
      fileAdmission: fileAdmissionA,
    });
    const chunks: Buffer[] = [];
    for await (const chunk of knowledgePackageArchive(exportDir, exported.manifest)) {
      chunks.push(Buffer.from(chunk));
    }
    const tarBytes = Buffer.concat(chunks);
    await exportStage.remove();

    // 1. Abort at the third recheckAdmission (after install + projections, before packageImportCommit).
    const fixtureB = createStorageFixture([ownerId]);
    fixtures.push(fixtureB);
    const fileAdmissionB = new FileStorageAdmission(fixtureB.dataRoot, () => 0n);
    const importStage = await createKnowledgePackageStaging(fixtureB.dataRoot);
    const importDir = join(importStage.root, 'package');
    mkdirSync(importDir, { recursive: true });
    await stageKnowledgePackage(
      new Request('http://local/import', {
        method: 'POST',
        headers: { 'content-type': KNOWLEDGE_PACKAGE_MEDIA_TYPE },
        body: tarBytes,
      }),
      importDir,
      fileAdmissionB
    );

    const requestId = randomUUID();
    const abortCtrl = new AbortController();
    let recheckCount = 0;
    await expect(
      importKnowledgePackageOffMain({
        dataRoot: fixtureB.dataRoot,
        workspaceId: fixtureB.workspaceId,
        requestId,
        caller: ownerCtx.caller,
        actor: ownerCtx.actorRef,
        directory: importDir,
        fileAdmission: fileAdmissionB,
        signal: abortCtrl.signal,
        recheckAdmission: () => {
          recheckCount += 1;
          if (recheckCount === 3) {
            abortCtrl.abort();
            throw new Error('Aborted before commit');
          }
        },
      })
    ).rejects.toThrow();

    // Verify destination raw dir is empty after pre-commit cancellation.
    const rawDirB = join(fixtureB.dataRoot, 'workspaces', fixtureB.workspaceId, 'knowledge', 'raw');
    expect(!existsSync(rawDirB) || readdirSync(rawDirB).length === 0).toBe(true);

    // 2. Also fail BETWEEN scope-schema.yaml and workspace.jsonc projection writes -> restores schema + removes originals!
    const origWriteAtomic = fileWorkerClient.fileWorkerWriteAtomic;
    let failedSecondProjection = false;
    const writeSpy = vi
      .spyOn(fileWorkerClient, 'fileWorkerWriteAtomic')
      .mockImplementation((path, bytes, options) => {
        if (!failedSecondProjection && path.endsWith('workspace.jsonc')) {
          failedSecondProjection = true;
          return Promise.reject(
            new fileWorkerClient.FileWorkerError(
              'io_error',
              'Simulated failure between projections'
            )
          );
        }
        return origWriteAtomic(path, bytes, options);
      });
    const configPathB = join(
      fixtureB.dataRoot,
      'workspaces',
      fixtureB.workspaceId,
      'config',
      'workspace.jsonc'
    );
    const schemaPathB = join(
      fixtureB.dataRoot,
      'workspaces',
      fixtureB.workspaceId,
      'knowledge',
      'schema',
      'scope-schema.yaml'
    );
    const configBefore = readFileSync(configPathB, 'utf8');
    const schemaBefore = readFileSync(schemaPathB, 'utf8');
    await expect(
      importKnowledgePackageOffMain({
        dataRoot: fixtureB.dataRoot,
        workspaceId: fixtureB.workspaceId,
        requestId,
        caller: ownerCtx.caller,
        actor: ownerCtx.actorRef,
        directory: importDir,
        fileAdmission: fileAdmissionB,
      })
    ).rejects.toThrow();
    writeSpy.mockRestore();
    expect(failedSecondProjection).toBe(true);
    expect(readFileSync(configPathB, 'utf8')).toBe(configBefore);
    expect(readFileSync(schemaPathB, 'utf8')).toBe(schemaBefore);
    expect(!existsSync(rawDirB) || readdirSync(rawDirB).length === 0).toBe(true);

    // 3. Clean retry with the SAME requestId and a fresh signal MUST succeed cleanly!
    const retried = await importKnowledgePackageOffMain({
      dataRoot: fixtureB.dataRoot,
      workspaceId: fixtureB.workspaceId,
      requestId,
      caller: ownerCtx.caller,
      actor: ownerCtx.actorRef,
      directory: importDir,
      fileAdmission: fileAdmissionB,
    });
    expect(retried.workspaceId).toBe(fixtureB.workspaceId);
    await importStage.remove();
  });

  it('A3: blocks a concurrent Workspace freeze until package import finishes publishing so freeze never captures partial files', async () => {
    const ownerId = allocateEntityId('usr');
    const ownerCtx = makeContext(ownerId);

    const fixtureA = createStorageFixture([ownerId]);
    fixtures.push(fixtureA);
    const fileAdmissionA = new FileStorageAdmission(fixtureA.dataRoot, () => 0n);
    const opsA = createKnowledgeOperationImplementations({ dataRoot: fixtureA.dataRoot });
    await opsA['knowledge.source.register'](
      {
        workspaceId: fixtureA.workspaceId,
        requestId: randomUUID(),
        kind: 'document',
        title: 'Freeze guarded source',
        content: 'Must not be visible during freeze with old seed head.',
      },
      ownerCtx as never
    );
    const exportStage = await createKnowledgePackageStaging(fixtureA.dataRoot);
    const exportDir = join(exportStage.root, 'package');
    const exported = await exportKnowledgePackageOffMain({
      dataRoot: fixtureA.dataRoot,
      workspaceId: fixtureA.workspaceId,
      caller: ownerCtx.caller,
      directory: exportDir,
      fileAdmission: fileAdmissionA,
    });
    const chunks: Buffer[] = [];
    for await (const chunk of knowledgePackageArchive(exportDir, exported.manifest)) {
      chunks.push(Buffer.from(chunk));
    }
    const tarBytes = Buffer.concat(chunks);
    await exportStage.remove();

    const fixtureB = createStorageFixture([ownerId]);
    fixtures.push(fixtureB);
    // Close direct fixture handle before using real withWorkspaceFreeze.
    fixtureB.workspace.close();
    const fileAdmissionB = new FileStorageAdmission(fixtureB.dataRoot, () => 0n);
    const importStage = await createKnowledgePackageStaging(fixtureB.dataRoot);
    const importDir = join(importStage.root, 'package');
    mkdirSync(importDir, { recursive: true });
    await stageKnowledgePackage(
      new Request('http://local/import', {
        method: 'POST',
        headers: { 'content-type': KNOWLEDGE_PACKAGE_MEDIA_TYPE },
        body: tarBytes,
      }),
      importDir,
      fileAdmissionB
    );

    const client = getCoreStorageClient(fixtureB.dataRoot);
    let recheckCount = 0;
    let freezeEnteredBeforeImportDone = false;
    let importDone = false;
    let freezePromise: Promise<void> | undefined;

    const imported = await importKnowledgePackageOffMain({
      dataRoot: fixtureB.dataRoot,
      workspaceId: fixtureB.workspaceId,
      requestId: randomUUID(),
      caller: ownerCtx.caller,
      actor: ownerCtx.actorRef,
      directory: importDir,
      fileAdmission: fileAdmissionB,
      recheckAdmission: async () => {
        recheckCount += 1;
        if (recheckCount === 3) {
          // Start a real withWorkspaceFreeze AFTER raw install and BEFORE packageImportCommit.
          freezePromise = client.withWorkspaceFreeze(fixtureB.workspaceId, async () => {
            if (!importDone) freezeEnteredBeforeImportDone = true;
          });
          await new Promise((res) => setTimeout(res, 40));
        }
      },
    });
    importDone = true;
    expect(imported.workspaceId).toBe(fixtureB.workspaceId);
    expect(freezePromise).toBeDefined();
    await freezePromise;
    expect(freezeEnteredBeforeImportDone).toBe(false);
    await importStage.remove();
  });

  it('B1: rejects wrong content-type and malformed tar uploads with HTTP 400 invalid_request while preserving HTTP 503 for real local storage failures', async () => {
    const ownerId = allocateEntityId('usr');
    const fixture = createStorageFixture([ownerId]);
    fixtures.push(fixture);
    const fileAdmission = new FileStorageAdmission(fixture.dataRoot, () => 0n);
    const stage = await createKnowledgePackageStaging(fixture.dataRoot);
    const dir = join(stage.root, 'package');
    mkdirSync(dir, { recursive: true });

    await expect(
      stageKnowledgePackage(
        new Request('http://local/import', {
          method: 'POST',
          headers: { 'content-type': 'text/plain' },
          body: 'not a tar',
        }),
        dir,
        fileAdmission
      )
    ).rejects.toBeInstanceOf(KnowledgePackageClientError);

    await expect(
      stageKnowledgePackage(
        new Request('http://local/import', {
          method: 'POST',
          headers: { 'content-type': KNOWLEDGE_PACKAGE_MEDIA_TYPE },
          body: Buffer.from('corrupt-tar-header-bytes-not-a-valid-ustar-archive'.repeat(30)),
        }),
        dir,
        fileAdmission
      )
    ).rejects.toBeInstanceOf(KnowledgePackageClientError);

    await stage.remove();

    // Exercise the actual registered HTTP route for text/plain, malformed tar, and real local ENOSPC failure.
    fixture.core
      .prepare(
        `INSERT INTO users (id, display_name, email, status) VALUES (?, 'Owner', 'owner@example.test', 'active')`
      )
      .run(ownerId);
    const runtimeConfig = createRuntimeConfigManager({ dataRoot: fixture.dataRoot });
    const app = new Hono<{ Variables: { actor: Actor } }>();
    app.use('*', async (c, next) => {
      c.set('actor', { kind: 'local', userId: ownerId });
      await next();
    });
    registerKnowledgePackageRoutesOffMain(app as never, {
      admission: { dataRoot: fixture.dataRoot, runtimeConfig, readers: {} },
      dataRoot: fixture.dataRoot,
      fileAdmission,
    });
    const routeDef = getAppApiRouteDefinition('knowledge.package.import');
    const url = `http://local${routeDef.path}?workspaceId=${encodeURIComponent(fixture.workspaceId)}`;

    const wrongTypeRes = await app.request(
      new Request(url, {
        method: 'POST',
        headers: {
          'content-type': 'text/plain',
          'x-openkit-request-id': randomUUID(),
        },
        body: 'not a tar',
      })
    );
    expect(wrongTypeRes.status).toBe(400);
    const wrongTypeBody = (await wrongTypeRes.json()) as { code?: string };
    expect(wrongTypeBody.code).toBe('invalid_request');

    const malformedTarRes = await app.request(
      new Request(url, {
        method: 'POST',
        headers: {
          'content-type': KNOWLEDGE_PACKAGE_MEDIA_TYPE,
          'x-openkit-request-id': randomUUID(),
        },
        body: Buffer.from('corrupt-tar-header-bytes-not-a-valid-ustar-archive'.repeat(30)),
      })
    );
    expect(malformedTarRes.status).toBe(400);
    const malformedTarBody = (await malformedTarRes.json()) as { code?: string };
    expect(malformedTarBody.code).toBe('invalid_request');

    // A genuine local storage failure (ENOSPC) during staging MUST still surface as 503 (never 400).
    const { pack } = await import('tar-stream');
    const validTarChunks: Buffer[] = [];
    const tarPack = pack();
    tarPack.entry({ name: 'manifest.json' }, '{}');
    tarPack.finalize();
    for await (const chunk of tarPack) {
      validTarChunks.push(Buffer.from(chunk));
    }
    const enospc = Object.assign(new Error('No space left on device'), {
      code: 'ENOSPC',
      errno: -28,
    });
    const reserveSpy = vi.spyOn(fileAdmission, 'reserveAsync').mockRejectedValueOnce(enospc);
    const storageFailRes = await app.request(
      new Request(url, {
        method: 'POST',
        headers: {
          'content-type': KNOWLEDGE_PACKAGE_MEDIA_TYPE,
          'x-openkit-request-id': randomUUID(),
        },
        body: Buffer.concat(validTarChunks),
      })
    );
    reserveSpy.mockRestore();
    expect(storageFailRes.status).toBe(503);
  });
});
