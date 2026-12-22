import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { OperationError } from '../operation-error.js';
import { createThread } from '../runtime/work-history-writes.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import {
  createKnowledgePackageStaging,
  KNOWLEDGE_PACKAGE_MEDIA_TYPE,
  knowledgePackageArchive,
  stageKnowledgePackage,
} from '../storage/knowledge-package/archive.js';
import { createStorageFixture, type StorageFixture } from '../test-support/storage-fixture.js';
import {
  exportKnowledgePackageOffMain,
  importKnowledgePackageOffMain,
} from './knowledge-package-service.js';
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
});
