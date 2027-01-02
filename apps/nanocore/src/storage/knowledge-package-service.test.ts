import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { WorkspaceSettingsConfigV2Schema } from '@openkit/config-schema';
import { allocateEntityId } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';
import type { Actor } from '../auth/identity.js';
import { workspaceSettingsKindDescriptor } from '../config/config-kind-descriptors.js';
import { initializeConfigRevisionInTx } from '../config/config-spine-sql.js';
import { configStorageOperations } from '../config/config-storage-operations.js';
import { FileStorageAdmission } from '../files/file-admission.js';
import { createThread } from '../history/work-history-writes.js';
import { installPackageFilesSync } from '../knowledge/file-handlers.js';
import {
  createKnowledgePackageStaging,
  KNOWLEDGE_PACKAGE_MEDIA_TYPE,
  KnowledgePackageClientError,
  knowledgePackageArchive,
  stageKnowledgePackage,
} from '../knowledge/knowledge-package/archive.js';
import {
  exportKnowledgePackageOffMain,
  importKnowledgePackageOffMain,
  registerKnowledgePackageRoutesOffMain,
} from '../knowledge/knowledge-package-service.js';
import { KnowledgeNotebook, NotebookError } from '../knowledge/notebook.js';
import {
  createKnowledgeOperationImplementations,
  readHeadOffMain,
} from '../knowledge/workspace-knowledge-service.js';
import { getAppApiRouteDefinition } from '../openapi.js';
import { reviewedRestore } from '../test-support/confirmed-workspace-restore.js';
import { copyRoot, disposeCores, ok, seedTeam, startCore } from '../test-support/core-process.js';
import { openRuntimeConfig } from '../test-support/runtime-config.js';
import { workspaceStorageOperations } from '../workspace/workspace-storage-operations.js';
import { controlStoreFor } from './control-store.js';
import { getCoreStorageClient } from './core-write-entry.js';
import * as fileWorkerClient from './file-worker-client.js';
import { workspaceGenerationPath, workspaceLiveDir } from './fs-layout.js';
import { EMPTY_CLOSED_THREADS } from './storage-caller.js';
import {
  createStorageFixture as createBaseStorageFixture,
  initializeFixturePolicy,
  type StorageFixture,
  seedFixtureUsers,
} from './test-support/storage-fixture.js';
import { workspaceTarget } from './workspace-target.js';

function createStorageFixture(memberIds: readonly string[]): StorageFixture {
  const fixture = createBaseStorageFixture(memberIds);
  seedFixtureUsers(fixture, memberIds);
  initializeFixturePolicy(fixture);
  const ws = new Database(fixture.workspace.name, { fileMustExist: true });
  try {
    controlStoreFor(ws).write((tx) => {
      const wsSql = {
        get: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
          tx.get<T>(sql, ...params),
        all: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
          tx.all<T>(sql, ...params),
        run: (sql: string, ...params: unknown[]) => ({ changes: tx.run(sql, ...params).changes }),
      };
      initializeConfigRevisionInTx(wsSql, workspaceSettingsKindDescriptor, {
        key: {
          scopeKind: 'workspace',
          ownerId: fixture.workspaceId,
          kind: 'workspace.settings',
          instanceId: 'default',
        },
        origin: 'shipped-defaults',
        document: WorkspaceSettingsConfigV2Schema.parse({
          schemaVersion: 2,
          agents: [],
          internalRoles: [],
          roots: [],
        }),
        auditEventId: allocateEntityId('aud'),
        publishedAt: '2026-12-22T00:00:00.000Z',
        targetGeneration: 'gen_1',
      });
    });
  } finally {
    ws.close();
  }
  return fixture;
}

// A check of a whole notebook parses every page. It belongs to the file worker, which this mock does not reach.
vi.mock('../knowledge/notebook-validation.js', async (original) => ({
  ...(await original<typeof import('../knowledge/notebook-validation.js')>()),
  validateNotebookCandidate: () => {
    throw new Error('A notebook was validated on the main thread.');
  },
}));

// Package format capture and verification belong to the file worker, which this Main-thread mock does not reach.
vi.mock('../knowledge/knowledge-package/format.js', async (original) => ({
  ...(await original<typeof import('../knowledge/knowledge-package/format.js')>()),
  writeKnowledgePackageFormat: () => {
    throw new Error('Knowledge package format capture ran on the main thread.');
  },
  verifyKnowledgePackageFormat: () => {
    throw new Error('Knowledge package format verification ran on the main thread.');
  },
}));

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
    'status: "stable"',
    `sources: ${JSON.stringify(sourceRef ? [{ resource: sourceRef }] : [])}`,
    `generated: ${JSON.stringify({ by: 'human:fixture', at: authored })}`,
    'x-openkit-schema-version: "openkit-scope-knowledge-schema-v2"',
    `x-openkit-scope: ${JSON.stringify({ kind: 'workspace', workspaceId })}`,
    'x-openkit-required-features: ["openkit.knowledge-owner-scope.v1","openkit.knowledge-git-notebook.v1"]',
    'x-openkit-review-state: "user-authored"',
    'x-openkit-sensitivity: "normal"',
    'x-openkit-freshness: "unknown"',
    '---',
    body,
    '',
  ].join('\n');
}

function makeContext(userId: string) {
  return {
    kind: 'public' as const,
    actorRef: { kind: 'user' as const, id: userId },
    caller: {
      kind: 'user' as const,
      userId,
      isDeploymentAdministrator: false,
      closed: EMPTY_CLOSED_THREADS,
    },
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
    const opsA = createKnowledgeOperationImplementations({
      dataRoot: fixtureA.dataRoot,
      reviewRequiredPageIds: () => [],
    });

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
          caller: {
            kind: 'user',
            userId: peerId,
            isDeploymentAdministrator: false,
            closed: EMPTY_CLOSED_THREADS,
          },
          directory: join(peerStage.root, 'package'),
          fileAdmission: fileAdmissionA,
        })
      ).rejects.toMatchObject({ code: 'workspace_access_denied', status: 403 });
    } finally {
      rmSync(peerStage.root, { recursive: true, force: true });
    }

    await fixtures.pop()!.close();

    // 2. Stage the tar stream and import into fresh Workspace B.
    const fixtureB = createStorageFixture([ownerId, peerId]);
    fixtures.push(fixtureB);
    const fileAdmissionB = new FileStorageAdmission(fixtureB.dataRoot, () => 0n);
    const opsB = createKnowledgeOperationImplementations({
      dataRoot: fixtureB.dataRoot,
      reviewRequiredPageIds: () => [],
    });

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
      reviewRequiredPageIds: () => [],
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
      reviewRequiredPageIds: () => [],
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
        reviewRequiredPageIds: () => [],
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
        reviewRequiredPageIds: () => [],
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

  it('A1 + A4: imports and streams off-Main, marks imported revision externallyInfluenced=true, and inherits influence on subsequent human edits', async () => {
    const ownerId = allocateEntityId('usr');
    const ownerCtx = makeContext(ownerId);

    const fixtureA = createStorageFixture([ownerId]);
    fixtures.push(fixtureA);
    const fileAdmissionA = new FileStorageAdmission(fixtureA.dataRoot, () => 0n);
    const opsA = createKnowledgeOperationImplementations({
      dataRoot: fixtureA.dataRoot,
      reviewRequiredPageIds: () => [],
    });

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
    const opsB = createKnowledgeOperationImplementations({
      dataRoot: fixtureB.dataRoot,
      reviewRequiredPageIds: () => [],
    });
    // Warm fixtureB's storage worker and empty bootstrap seed before the import.
    await opsB['knowledge.notebook.list']({ workspaceId: fixtureB.workspaceId }, ownerCtx as never);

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
      reviewRequiredPageIds: () => [],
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
  });

  it('A2: cleans up installed originals and partial projections on pre-commit abort and between-projection failures so exact retry succeeds', async () => {
    const ownerId = allocateEntityId('usr');
    const ownerCtx = makeContext(ownerId);

    // Export a package with one raw original from Workspace A.
    const fixtureA = createStorageFixture([ownerId]);
    fixtures.push(fixtureA);
    const fileAdmissionA = new FileStorageAdmission(fixtureA.dataRoot, () => 0n);
    const opsA = createKnowledgeOperationImplementations({
      dataRoot: fixtureA.dataRoot,
      reviewRequiredPageIds: () => [],
    });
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
    const origInstall = fileWorkerClient.fileWorkerInstallPackageFiles;
    const installAbortSpy = vi
      .spyOn(fileWorkerClient, 'fileWorkerInstallPackageFiles')
      .mockImplementationOnce(async (req) => {
        const res = await origInstall(req);
        abortCtrl.abort(new Error('Aborted after original install'));
        return res;
      });
    await expect(
      importKnowledgePackageOffMain({
        reviewRequiredPageIds: () => [],
        dataRoot: fixtureB.dataRoot,
        workspaceId: fixtureB.workspaceId,
        requestId,
        caller: ownerCtx.caller,
        actor: ownerCtx.actorRef,
        directory: importDir,
        fileAdmission: fileAdmissionB,
        signal: abortCtrl.signal,
      })
    ).rejects.toThrow('Aborted after original install');
    installAbortSpy.mockRestore();

    // Verify destination raw dir is empty after pre-commit cancellation.
    const rawDirB = join(fixtureB.dataRoot, 'workspaces', fixtureB.workspaceId, 'knowledge', 'raw');
    expect(!existsSync(rawDirB) || readdirSync(rawDirB).length === 0).toBe(true);

    // 2. Also fail on SQLite knowledgeMounts publication -> leaves settings head unchanged + removes originals.
    const clientB = getCoreStorageClient(fixtureB.dataRoot);
    const wsTargetB = await workspaceTarget(fixtureB.dataRoot, fixtureB.workspaceId, {
      access: 'read',
    });
    const settingsBefore = await clientB.read(
      wsTargetB,
      configStorageOperations.ops.readHeadOrRevision,
      {
        key: {
          scopeKind: 'workspace',
          ownerId: fixtureB.workspaceId,
          kind: 'workspace.settings',
          instanceId: 'default',
        },
      }
    );
    const origWrite = clientB.write.bind(clientB);
    let failedSecondProjection = false;
    const writeSpy = vi.spyOn(clientB, 'write').mockImplementation(((target, op, payload, opts) => {
      if (
        !failedSecondProjection &&
        op.op === workspaceStorageOperations.ops.publishKnowledgeMounts.op
      ) {
        failedSecondProjection = true;
        return Promise.reject(
          new fileWorkerClient.FileWorkerError('io_error', 'Simulated failure on mount publication')
        );
      }
      return origWrite(target, op, payload, opts);
    }) as typeof clientB.write);
    await expect(
      importKnowledgePackageOffMain({
        reviewRequiredPageIds: () => [],
        dataRoot: fixtureB.dataRoot,
        workspaceId: fixtureB.workspaceId,
        requestId,
        caller: ownerCtx.caller,
        actor: ownerCtx.actorRef,
        directory: importDir,
        fileAdmission: fileAdmissionB,
      })
    ).rejects.toMatchObject({
      code: 'io_error',
      message: 'Simulated failure on mount publication',
    });
    writeSpy.mockRestore();
    expect(failedSecondProjection).toBe(true);
    const settingsAfter = await clientB.read(
      wsTargetB,
      configStorageOperations.ops.readHeadOrRevision,
      {
        key: {
          scopeKind: 'workspace',
          ownerId: fixtureB.workspaceId,
          kind: 'workspace.settings',
          instanceId: 'default',
        },
      }
    );
    expect(settingsAfter.currentRevisionId).toBe(settingsBefore.currentRevisionId);
    expect(!existsSync(rawDirB) || readdirSync(rawDirB).length === 0).toBe(true);

    // 3. Clean retry with the SAME requestId and a fresh signal MUST succeed cleanly!
    const retried = await importKnowledgePackageOffMain({
      reviewRequiredPageIds: () => [],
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
    const opsA = createKnowledgeOperationImplementations({
      dataRoot: fixtureA.dataRoot,
      reviewRequiredPageIds: () => [],
    });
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
    let freezeEnteredBeforeImportDone = false;
    let importDone = false;
    let freezePromise: Promise<void> | undefined;
    let freezeObservedFiles: string[] = [];
    const origInstall = fileWorkerClient.fileWorkerInstallPackageFiles;
    const installHoldSpy = vi
      .spyOn(fileWorkerClient, 'fileWorkerInstallPackageFiles')
      .mockImplementationOnce(async (req) => {
        const res = await origInstall(req);
        // Start a real withWorkspaceFreeze AFTER raw originals are installed and BEFORE publication commits.
        freezePromise = client.withWorkspaceFreeze(fixtureB.workspaceId, async () => {
          if (!importDone) freezeEnteredBeforeImportDone = true;
          const rawDir = join(
            fixtureB.dataRoot,
            'workspaces',
            fixtureB.workspaceId,
            'knowledge',
            'raw'
          );
          freezeObservedFiles = existsSync(rawDir) ? readdirSync(rawDir) : [];
        });
        // Flush an unrelated storage-worker queue round-trip so the freeze request has reached the worker and is confirmed waiting behind the in-flight import before releasing publication.
        await client.closeDb('server-knowledge');
        for (let tick = 0; tick < 5; tick += 1) {
          await new Promise((resolve) => setImmediate(resolve));
        }
        expect(freezeEnteredBeforeImportDone).toBe(false);
        return res;
      });

    const imported = await importKnowledgePackageOffMain({
      reviewRequiredPageIds: () => [],
      dataRoot: fixtureB.dataRoot,
      workspaceId: fixtureB.workspaceId,
      requestId: randomUUID(),
      caller: ownerCtx.caller,
      actor: ownerCtx.actorRef,
      directory: importDir,
      fileAdmission: fileAdmissionB,
    });
    installHoldSpy.mockRestore();
    importDone = true;
    expect(imported.workspaceId).toBe(fixtureB.workspaceId);
    expect(freezePromise).toBeDefined();
    await freezePromise;
    expect(freezeEnteredBeforeImportDone).toBe(false);
    expect(freezeObservedFiles.length).toBeGreaterThan(0);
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
    initializeFixturePolicy(fixture);
    const runtimeConfig = await openRuntimeConfig({
      dataRoot: fixture.dataRoot,
      mode: 'local',
      hydrate: false,
    });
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

    // A genuine local filesystem failure during staging MUST still surface as 503 (never 400).
    const { pack } = await import('tar-stream');
    const validTarChunks: Buffer[] = [];
    const tarPack = pack();
    tarPack.entry({ name: 'manifest.json' }, '{}');
    tarPack.finalize();
    for await (const chunk of tarPack) {
      validTarChunks.push(Buffer.from(chunk as Uint8Array));
    }
    const stagingParent = join(fixture.dataRoot, 'server', 'files', 'workspace-archive-requests');
    rmSync(stagingParent, { recursive: true, force: true });
    mkdirSync(join(fixture.dataRoot, 'server', 'files'), { recursive: true });
    writeFileSync(stagingParent, 'block-staging-directory-with-regular-file');
    let storageFailRes: Response;
    try {
      storageFailRes = await app.request(
        new Request(url, {
          method: 'POST',
          headers: {
            'content-type': KNOWLEDGE_PACKAGE_MEDIA_TYPE,
            'x-openkit-request-id': randomUUID(),
          },
          body: Buffer.concat(validTarChunks),
        })
      );
    } finally {
      rmSync(stagingParent, { recursive: true, force: true });
    }
    expect(storageFailRes.status).toBe(503);
    expect(await storageFailRes.json()).toMatchObject({ code: 'recovery_required' });

    // Real zero-capacity FileStorageAdmission with a real exported tar MUST return HTTP 507
    // storage_capacity_unavailable (never wrapped into HTTP 400 invalid_request).
    const fixtureSeed = createStorageFixture([ownerId]);
    fixtures.push(fixtureSeed);
    const seedOps = createKnowledgeOperationImplementations({
      dataRoot: fixtureSeed.dataRoot,
      reviewRequiredPageIds: () => [],
    });
    await seedOps['knowledge.source.register'](
      {
        workspaceId: fixtureSeed.workspaceId,
        requestId: randomUUID(),
        kind: 'document',
        title: 'Capacity refusal source',
        content: 'Valid package content for zero-capacity test.',
      },
      makeContext(ownerId) as never
    );
    const realExportStage = await createKnowledgePackageStaging(fixtureSeed.dataRoot);
    const realExportDir = join(realExportStage.root, 'package');
    const exported = await exportKnowledgePackageOffMain({
      dataRoot: fixtureSeed.dataRoot,
      workspaceId: fixtureSeed.workspaceId,
      caller: makeContext(ownerId).caller,
      directory: realExportDir,
      fileAdmission: new FileStorageAdmission(fixtureSeed.dataRoot, () => 0n),
    });
    const realTarChunks: Buffer[] = [];
    for await (const chunk of knowledgePackageArchive(realExportDir, exported.manifest)) {
      realTarChunks.push(Buffer.from(chunk));
    }
    const realTarBytes = Buffer.concat(realTarChunks);
    await realExportStage.remove();

    const zeroCapApp = new Hono<{ Variables: { actor: Actor } }>();
    zeroCapApp.use('*', async (c, next) => {
      c.set('actor', { kind: 'local', userId: ownerId });
      await next();
    });
    registerKnowledgePackageRoutesOffMain(zeroCapApp as never, {
      admission: { dataRoot: fixture.dataRoot, runtimeConfig, readers: {} },
      dataRoot: fixture.dataRoot,
      fileAdmission: new FileStorageAdmission(
        fixture.dataRoot,
        () => 0n,
        () => 0n
      ),
    });
    const zeroCapRes = await zeroCapApp.request(
      new Request(url, {
        method: 'POST',
        headers: {
          'content-type': KNOWLEDGE_PACKAGE_MEDIA_TYPE,
          'x-openkit-request-id': randomUUID(),
        },
        body: realTarBytes,
      })
    );
    expect(zeroCapRes.status).toBe(507);
    const zeroCapBody = (await zeroCapRes.json()) as { code?: string };
    expect(zeroCapBody.code).toBe('storage_capacity_unavailable');

    // A tar archive missing manifest.json is a client format error (HTTP 400 invalid_request).
    const noManifestChunks: Buffer[] = [];
    const noManifestPack = pack();
    noManifestPack.entry({ name: 'pages/index.md' }, '# Orphan');
    noManifestPack.finalize();
    for await (const chunk of noManifestPack) {
      noManifestChunks.push(Buffer.from(chunk as Uint8Array));
    }
    const noManifestRes = await app.request(
      new Request(url, {
        method: 'POST',
        headers: {
          'content-type': KNOWLEDGE_PACKAGE_MEDIA_TYPE,
          'x-openkit-request-id': randomUUID(),
        },
        body: Buffer.concat(noManifestChunks),
      })
    );
    expect(noManifestRes.status).toBe(400);
    const noManifestBody = (await noManifestRes.json()) as { code?: string };
    expect(noManifestBody.code).toBe('invalid_request');
  });

  it('a damaged package answers one fixed sentence and never the parser text', async () => {
    const ownerId = allocateEntityId('usr');
    const fixture = createStorageFixture([ownerId]);
    fixtures.push(fixture);
    const fileAdmission = new FileStorageAdmission(fixture.dataRoot, () => 0n);
    initializeFixturePolicy(fixture);
    const runtimeConfig = await openRuntimeConfig({
      dataRoot: fixture.dataRoot,
      mode: 'local',
      hydrate: false,
    });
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

    // A structurally valid tar whose manifest is damaged JSON reaches the decoder and fails in it.
    const { pack } = await import('tar-stream');
    const tarPack = pack();
    tarPack.entry(
      { name: 'manifest.json' },
      '{ "schemaVersion": 1, "members": [ broken-manifest-9917'
    );
    tarPack.finalize();
    const chunks: Buffer[] = [];
    for await (const chunk of tarPack) {
      chunks.push(Buffer.from(chunk as Uint8Array));
    }
    const res = await app.request(
      new Request(url, {
        method: 'POST',
        headers: {
          'content-type': KNOWLEDGE_PACKAGE_MEDIA_TYPE,
          'x-openkit-request-id': randomUUID(),
        },
        body: Buffer.concat(chunks),
      })
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { code?: string; message?: string };
    expect(body.code).toBe('invalid_request');
    expect(body.message).toBe(
      'The package cannot be read. Export it again, or choose another file.'
    );
    expect(body.message).not.toContain('9917');
    expect(body.message).not.toContain('Unexpected');
    expect(body.message).not.toContain('JSON');
  });

  it('R2-A1/A2/A3: runs format capture and verification on the file worker, fsyncs every installed original and full new directory chain (refusing head publish when file fsync fails), and releases publication reservation on schema read or immediate post-reserve failure', async () => {
    const ownerId = allocateEntityId('usr');
    const ownerCtx = makeContext(ownerId);

    // 1. Direct durability test on installPackageFilesSync: file fsync + full new dir chain + existing parent.
    const syncFixture = createStorageFixture([ownerId]);
    fixtures.push(syncFixture);
    const wsRoot = join(syncFixture.dataRoot, 'workspaces', syncFixture.workspaceId);
    const knowledgeDir = join(wsRoot, 'knowledge');
    mkdirSync(knowledgeDir, { recursive: true });
    const stagedSrc = join(syncFixture.dataRoot, 'staged-original.txt');
    const rawBody = 'durable original payload';
    writeFileSync(stagedSrc, rawBody, 'utf8');
    const expectedDigest = `sha256:${sha256Hex(rawBody)}`;
    const expectedByteLength = Buffer.byteLength(rawBody);

    const syncedFiles: string[] = [];
    const syncedDirs: string[] = [];
    const installOk = installPackageFilesSync(
      {
        workspaceRoot: wsRoot,
        files: [
          {
            relativePath: 'knowledge/raw/sources/src_sync/doc.txt',
            sourcePath: stagedSrc,
            expectedByteLength,
            expectedDigest,
          },
        ],
      },
      {
        syncFile: (filePath) => syncedFiles.push(filePath),
        syncDirectory: (dirPath) => syncedDirs.push(dirPath),
      }
    );
    expect(installOk.ok).toBe(true);
    const targetFile = join(wsRoot, 'knowledge', 'raw', 'sources', 'src_sync', 'doc.txt');
    expect(syncedFiles).toEqual([targetFile]);
    // Deepest-first: target dir -> sources -> raw -> pre-existing knowledge parent dir.
    expect(syncedDirs).toEqual([
      dirname(targetFile),
      join(wsRoot, 'knowledge', 'raw', 'sources'),
      join(wsRoot, 'knowledge', 'raw'),
      knowledgeDir,
    ]);

    // 2. Seed Workspace A and assert R2-A1 (off-Main format capture + verification via file worker).
    const fixtureA = createStorageFixture([ownerId]);
    fixtures.push(fixtureA);
    const opsA = createKnowledgeOperationImplementations({
      dataRoot: fixtureA.dataRoot,
      reviewRequiredPageIds: () => [],
    });
    await opsA['knowledge.source.register'](
      {
        workspaceId: fixtureA.workspaceId,
        requestId: randomUUID(),
        kind: 'document',
        title: 'Durability and reservation source',
        content: 'Raw bytes requiring fsync before SQLite commit.',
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
      fileAdmission: new FileStorageAdmission(fixtureA.dataRoot, () => 0n),
    });
    const tarChunks: Buffer[] = [];
    for await (const chunk of knowledgePackageArchive(exportDir, exported.manifest)) {
      tarChunks.push(Buffer.from(chunk));
    }
    const tarBytes = Buffer.concat(tarChunks);
    await exportStage.remove();

    // 3. Stage package for Workspace B with bounded 2,000,000-byte real FileStorageAdmission.
    const fixtureB = createStorageFixture([ownerId]);
    fixtures.push(fixtureB);
    const seedOpsB = createKnowledgeOperationImplementations({
      dataRoot: fixtureB.dataRoot,
      reviewRequiredPageIds: () => [],
    });
    await seedOpsB['knowledge.notebook.list'](
      { workspaceId: fixtureB.workspaceId },
      ownerCtx as never
    );
    const seedHeadBefore = await readHeadOffMain(
      fixtureB.dataRoot,
      fixtureB.workspaceId,
      ownerCtx.caller
    );
    expect(seedHeadBefore.head).not.toBeNull();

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
      new FileStorageAdmission(fixtureB.dataRoot, () => 0n)
    );

    const tightAdmission = new FileStorageAdmission(
      fixtureB.dataRoot,
      () => 0n,
      () => 2_000_000n
    );

    // 4. R2-A2: Failing file fsync inside real installPackageFilesSync cleans up and leaves NO new head.
    const installSpy = vi
      .spyOn(fileWorkerClient, 'fileWorkerInstallPackageFiles')
      .mockImplementationOnce(async (req) =>
        installPackageFilesSync(req, {
          syncFile: () => {
            throw Object.assign(new Error('Simulated original fsync I/O failure'), {
              code: 'EIO',
              errno: -5,
            });
          },
        })
      );
    await expect(
      importKnowledgePackageOffMain({
        reviewRequiredPageIds: () => [],
        dataRoot: fixtureB.dataRoot,
        workspaceId: fixtureB.workspaceId,
        requestId: randomUUID(),
        caller: ownerCtx.caller,
        actor: ownerCtx.actorRef,
        directory: importDir,
        fileAdmission: tightAdmission,
      })
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof NotebookError && err.code === 'recovery_required'
    );
    installSpy.mockRestore();

    const headAfterFsyncFail = await readHeadOffMain(
      fixtureB.dataRoot,
      fixtureB.workspaceId,
      ownerCtx.caller
    );
    expect(headAfterFsyncFail.head).toEqual(seedHeadBefore.head);
    const rawDirB = join(fixtureB.dataRoot, 'workspaces', fixtureB.workspaceId, 'knowledge', 'raw');
    expect(!existsSync(rawDirB) || readdirSync(rawDirB).length === 0).toBe(true);

    // 5. Failed SQLite knowledgeMounts publication after reserve leaves ZERO stranded reservation on tightAdmission.
    const clientTight = getCoreStorageClient(fixtureB.dataRoot);
    const realClientWrite = clientTight.write.bind(clientTight);
    const writeMountsSpy = vi.spyOn(clientTight, 'write').mockImplementation((async (
      target,
      op,
      payload,
      opts
    ) => {
      if (op.op === workspaceStorageOperations.ops.publishKnowledgeMounts.op) {
        writeMountsSpy.mockRestore();
        throw new fileWorkerClient.FileWorkerError('io_error', 'Simulated config write failure');
      }
      return realClientWrite(target, op, payload, opts);
    }) as typeof clientTight.write);
    await expect(
      importKnowledgePackageOffMain({
        reviewRequiredPageIds: () => [],
        dataRoot: fixtureB.dataRoot,
        workspaceId: fixtureB.workspaceId,
        requestId: randomUUID(),
        caller: ownerCtx.caller,
        actor: ownerCtx.actorRef,
        directory: importDir,
        fileAdmission: tightAdmission,
      })
    ).rejects.toThrow('Simulated config write failure');
    writeMountsSpy.mockRestore();

    // 6. R2-A3 (case 2, exact reviewer probe): Abort immediately upon return from real reserveAsync.
    const abortController = new AbortController();
    const realReserveAsync = tightAdmission.reserveAsync.bind(tightAdmission);
    const reserveOnceSpy = vi
      .spyOn(tightAdmission, 'reserveAsync')
      .mockImplementationOnce(async (capacity, options) => {
        const reservation = await realReserveAsync(capacity, options);
        abortController.abort(new Error('Aborted immediately after publication reservation'));
        return reservation;
      });
    await expect(
      importKnowledgePackageOffMain({
        reviewRequiredPageIds: () => [],
        dataRoot: fixtureB.dataRoot,
        workspaceId: fixtureB.workspaceId,
        requestId: randomUUID(),
        caller: ownerCtx.caller,
        actor: ownerCtx.actorRef,
        directory: importDir,
        fileAdmission: tightAdmission,
        signal: abortController.signal,
      })
    ).rejects.toThrow('Aborted immediately after publication reservation');
    reserveOnceSpy.mockRestore();

    // 7. Identical retry on the SAME tight 2,000,000-byte FileStorageAdmission MUST now succeed!
    const imported = await importKnowledgePackageOffMain({
      reviewRequiredPageIds: () => [],
      dataRoot: fixtureB.dataRoot,
      workspaceId: fixtureB.workspaceId,
      requestId: randomUUID(),
      caller: ownerCtx.caller,
      actor: ownerCtx.actorRef,
      directory: importDir,
      fileAdmission: tightAdmission,
    });
    expect(imported.workspaceId).toBe(fixtureB.workspaceId);
    expect(imported.notebookRevision).not.toBe(seedHeadBefore.head!.notebookCommit);
    await importStage.remove();
  });

  it('holds back an imported page that contains a credential, names the page, and publishes nothing', async () => {
    // A-VLT-24. An edit already refuses such a page; import uses the same check.
    const ownerId = allocateEntityId('usr');
    const ownerCtx = makeContext(ownerId);
    const fixtureA = createStorageFixture([ownerId]);
    fixtures.push(fixtureA);
    const fileAdmissionA = new FileStorageAdmission(fixtureA.dataRoot, () => 0n);
    const opsA = createKnowledgeOperationImplementations({
      dataRoot: fixtureA.dataRoot,
      reviewRequiredPageIds: () => [],
    });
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
        content: knowledgePage(fixtureA.workspaceId, 'Launch', 'Launch page body.'),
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
    const held = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
    const pagePath = join(exportDir, 'pages', 'launch.md');
    const tainted = `${readFileSync(pagePath, 'utf8')}${held}\n`;
    writeFileSync(pagePath, tainted);
    const manifestPath = join(exportDir, 'manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      contentInventory: { path: string; contentDigest: string; byteLength: number }[];
    };
    const entry = manifest.contentInventory.find((item) => item.path === 'pages/launch.md');
    expect(entry).toBeDefined();
    entry!.contentDigest = `sha256:${sha256Hex(tainted)}`;
    entry!.byteLength = Buffer.byteLength(tainted);
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    const chunks: Buffer[] = [];
    for await (const chunk of knowledgePackageArchive(exportDir, exported.manifest)) {
      chunks.push(Buffer.from(chunk));
    }
    const tarBytes = Buffer.concat(chunks);
    await exportStage.remove();

    const team = await seedTeam();
    const core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
    try {
      const workspaceId = ok(
        await core.call('workspace.create', { name: 'Import target' }, team.owner.session)
      ).id as string;
      const routeDef = getAppApiRouteDefinition('knowledge.package.import');
      const refused = await core.send(
        `${routeDef.path}?workspaceId=${encodeURIComponent(workspaceId)}`,
        {
          method: 'POST',
          headers: {
            'content-type': KNOWLEDGE_PACKAGE_MEDIA_TYPE,
            'x-openkit-request-id': randomUUID(),
          },
          body: tarBytes,
        },
        team.owner.session
      );
      const body = (await refused.json()) as { code?: string; message?: string };
      expect(refused.status).toBe(409);
      expect(body.code).toBe('review_required');
      expect(body.message).toContain('launch.md');
      expect(JSON.stringify(body)).not.toContain(held);

      const listedB = ok(
        await core.call('knowledge.notebook.list', { workspaceId }, team.owner.session)
      );
      expect(
        listedB.pages.find((page: { path: string }) => page.path === 'launch.md')
      ).toBeUndefined();
    } finally {
      await core.stop();
      await disposeCores();
    }
  });

  it('Cases 19 & 20: export and import preserve unknown keys at every level and index metadata, accept newer okf_version best-effort, and refuse unknown x-openkit-required-features', async () => {
    const ownerId = allocateEntityId('usr');
    const fixtureA = createStorageFixture([ownerId]);
    fixtures.push(fixtureA);
    const ownerCtx = makeContext(ownerId);
    const opsA = createKnowledgeOperationImplementations({
      dataRoot: fixtureA.dataRoot,
      reviewRequiredPageIds: () => [],
    });
    const fileAdmissionA = new FileStorageAdmission(fixtureA.dataRoot, () => 0n);

    const src = await opsA['knowledge.source.register'](
      {
        workspaceId: fixtureA.workspaceId,
        requestId: randomUUID(),
        kind: 'document',
        title: 'Handbook',
        content: 'Handbook content.',
      },
      ownerCtx as never
    );
    const listedA0 = await opsA['knowledge.notebook.list'](
      { workspaceId: fixtureA.workspaceId },
      ownerCtx as never
    );
    const richIndex = [
      '---',
      'okf_version: "0.3"',
      'title: Operations bundle',
      'description: Core operational notes.',
      'license: CC-BY-4.0',
      'x-acme-bundle: { tier: 2 }',
      '---',
      '# Operations bundle',
      '',
    ].join('\n');
    const richPage = [
      '---',
      'type: "KnowledgePage"',
      'title: "Launch checklist"',
      'status: "stable"',
      'sources:',
      `  - resource: "source:${src.source.id}@${src.source.contentDigest}"`,
      '    id: "handbook"',
      '    x-acme-source-note: "kept-in-source"',
      'generated:',
      '  by: "human:fixture"',
      '  at: "2026-12-01"',
      '  x-acme-gen-note: "kept-in-generated"',
      'verified:',
      '  by: "human:reviewer"',
      '  at: "2026-12-02"',
      '  x-acme-ver-note: "kept-in-verified"',
      'x-openkit-schema-version: "openkit-scope-knowledge-schema-v2"',
      `x-openkit-scope: ${JSON.stringify({ kind: 'workspace', workspaceId: fixtureA.workspaceId })}`,
      'x-openkit-required-features: ["openkit.knowledge-owner-scope.v1","openkit.knowledge-git-notebook.v1"]',
      'x-openkit-review-state: "user-authored"',
      'x-openkit-sensitivity: "normal"',
      'x-openkit-freshness: "unknown"',
      'x-openkit-future-flag: "kept-openkit-ext"',
      'x-acme-top: { nested: [1, "two"] }',
      '---',
      'Launch body.',
      '',
    ].join('\n');

    await opsA['knowledge.notebook.update'](
      {
        workspaceId: fixtureA.workspaceId,
        requestId: randomUUID(),
        baseRevision: listedA0.notebookRevision,
        summary: 'Add rich index and page',
        changes: [
          { path: 'index.md', content: richIndex },
          { path: 'launch.md', content: richPage },
        ],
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

    // Helper to pack exportDir with current manifest.json.
    const packDir = async (dir: string, manifestObj: typeof exported.manifest) => {
      const chunks: Buffer[] = [];
      for await (const chunk of knowledgePackageArchive(dir, manifestObj)) {
        chunks.push(Buffer.from(chunk));
      }
      return Buffer.concat(chunks);
    };

    // Case 19: export -> import into Workspace B preserves unknown keys at every level and index metadata.
    const tar19 = await packDir(exportDir, exported.manifest);
    const fixtureB = createStorageFixture([ownerId]);
    fixtures.push(fixtureB);
    const fileAdmissionB = new FileStorageAdmission(fixtureB.dataRoot, () => 0n);
    const stageB = await createKnowledgePackageStaging(fixtureB.dataRoot);
    const importDirB = join(stageB.root, 'package');
    mkdirSync(importDirB, { recursive: true });
    await stageKnowledgePackage(
      new Request('http://local/import', {
        method: 'POST',
        headers: { 'content-type': KNOWLEDGE_PACKAGE_MEDIA_TYPE },
        body: tar19,
      }),
      importDirB,
      fileAdmissionB
    );
    await importKnowledgePackageOffMain({
      reviewRequiredPageIds: () => [],
      dataRoot: fixtureB.dataRoot,
      workspaceId: fixtureB.workspaceId,
      requestId: randomUUID(),
      caller: ownerCtx.caller,
      actor: ownerCtx.actorRef,
      directory: importDirB,
      fileAdmission: fileAdmissionB,
    });
    await stageB.remove();

    const opsB = createKnowledgeOperationImplementations({
      dataRoot: fixtureB.dataRoot,
      reviewRequiredPageIds: () => [],
    });
    const ctxB = makeContext(ownerId);
    const listedB = await opsB['knowledge.notebook.list'](
      { workspaceId: fixtureB.workspaceId },
      ctxB as never
    );
    const snapshotB = await new KnowledgeNotebook({
      repositoryPath: join(
        fixtureB.dataRoot,
        'workspaces',
        fixtureB.workspaceId,
        'knowledge',
        'notebook.git'
      ),
      selectedRevision: listedB.notebookRevision,
    }).readRevisionAsync(listedB.notebookRevision);
    const parseFrontmatter = (markdown: string): Record<string, unknown> => {
      const match = markdown.match(/^---\n([\s\S]*?)\n---\n/u);
      expect(match).not.toBeNull();
      return parseYaml(match![1]!) as Record<string, unknown>;
    };
    const importedIndex = parseFrontmatter(snapshotB.files['index.md'] ?? '');
    const importedLaunch = parseFrontmatter(
      listedB.pages.find((p) => p.path === 'launch.md')?.content ?? ''
    );
    expect(importedIndex).toMatchObject({
      title: 'Operations bundle',
      description: 'Core operational notes.',
      license: 'CC-BY-4.0',
      'x-acme-bundle': { tier: 2 },
    });
    expect(importedLaunch).toMatchObject({
      'x-openkit-future-flag': 'kept-openkit-ext',
      'x-acme-top': { nested: [1, 'two'] },
      sources: [expect.objectContaining({ 'x-acme-source-note': 'kept-in-source' })],
      generated: expect.objectContaining({ 'x-acme-gen-note': 'kept-in-generated' }),
      verified: expect.objectContaining({ 'x-acme-ver-note': 'kept-in-verified' }),
    });

    // Case 20a: a bundle naming newer okf_version "0.4" imports best-effort.
    const indexPath = join(exportDir, 'pages', 'index.md');
    const originalIndex = readFileSync(indexPath, 'utf8');
    const newerIndex = originalIndex.replace('okf_version: "0.3"', 'okf_version: "0.4"');
    expect(newerIndex).not.toBe(originalIndex);
    writeFileSync(indexPath, newerIndex);
    const manifestPath = join(exportDir, 'manifest.json');
    const manifest20a = JSON.parse(readFileSync(manifestPath, 'utf8')) as typeof exported.manifest;
    const idxEntry = manifest20a.contentInventory.find((item) => item.path === 'pages/index.md')!;
    idxEntry.contentDigest = `sha256:${sha256Hex(newerIndex)}`;
    idxEntry.byteLength = Buffer.byteLength(newerIndex);
    writeFileSync(manifestPath, `${JSON.stringify(manifest20a, null, 2)}\n`);
    const tar20a = await packDir(exportDir, manifest20a);

    const fixtureC = createStorageFixture([ownerId]);
    fixtures.push(fixtureC);
    const fileAdmissionC = new FileStorageAdmission(fixtureC.dataRoot, () => 0n);
    const stageC = await createKnowledgePackageStaging(fixtureC.dataRoot);
    const importDirC = join(stageC.root, 'package');
    mkdirSync(importDirC, { recursive: true });
    await stageKnowledgePackage(
      new Request('http://local/import', {
        method: 'POST',
        headers: { 'content-type': KNOWLEDGE_PACKAGE_MEDIA_TYPE },
        body: tar20a,
      }),
      importDirC,
      fileAdmissionC
    );
    await expect(
      importKnowledgePackageOffMain({
        reviewRequiredPageIds: () => [],
        dataRoot: fixtureC.dataRoot,
        workspaceId: fixtureC.workspaceId,
        requestId: randomUUID(),
        caller: ownerCtx.caller,
        actor: ownerCtx.actorRef,
        directory: importDirC,
        fileAdmission: fileAdmissionC,
      })
    ).resolves.toMatchObject({ workspaceId: fixtureC.workspaceId });
    await stageC.remove();

    // Case 20b: a page declaring an unknown x-openkit-required-features value is refused.
    const launchPath = join(exportDir, 'pages', 'launch.md');
    const originalLaunch = readFileSync(launchPath, 'utf8');
    const unknownFeaturePage = originalLaunch.replace(
      /x-openkit-required-features:[\s\S]*?(?=\n[a-zA-Z0-9_-]+:|\n---)/,
      'x-openkit-required-features:\n  - openkit.knowledge-git-notebook.v1\n  - openkit.future-unsupported.v9'
    );
    expect(unknownFeaturePage).not.toBe(originalLaunch);
    writeFileSync(launchPath, unknownFeaturePage);
    const manifest20b = JSON.parse(readFileSync(manifestPath, 'utf8')) as typeof exported.manifest;
    const pageEntry = manifest20b.contentInventory.find((item) => item.path === 'pages/launch.md')!;
    pageEntry.contentDigest = `sha256:${sha256Hex(unknownFeaturePage)}`;
    pageEntry.byteLength = Buffer.byteLength(unknownFeaturePage);
    writeFileSync(manifestPath, `${JSON.stringify(manifest20b, null, 2)}\n`);
    const tar20b = await packDir(exportDir, manifest20b);
    await exportStage.remove();

    const fixtureD = createStorageFixture([ownerId]);
    fixtures.push(fixtureD);
    const fileAdmissionD = new FileStorageAdmission(fixtureD.dataRoot, () => 0n);
    const stageD = await createKnowledgePackageStaging(fixtureD.dataRoot);
    const importDirD = join(stageD.root, 'package');
    mkdirSync(importDirD, { recursive: true });
    await stageKnowledgePackage(
      new Request('http://local/import', {
        method: 'POST',
        headers: { 'content-type': KNOWLEDGE_PACKAGE_MEDIA_TYPE },
        body: tar20b,
      }),
      importDirD,
      fileAdmissionD
    );
    await expect(
      importKnowledgePackageOffMain({
        reviewRequiredPageIds: () => [],
        dataRoot: fixtureD.dataRoot,
        workspaceId: fixtureD.workspaceId,
        requestId: randomUUID(),
        caller: ownerCtx.caller,
        actor: ownerCtx.actorRef,
        directory: importDirD,
        fileAdmission: fileAdmissionD,
      })
    ).rejects.toMatchObject({
      code: 'invalid_request',
      diagnostics: expect.arrayContaining(['profile.unsupported_required_feature']),
    });
    await stageD.remove();
  });

  it('refuses an Agent importing a package with a custom schema, allows an Agent with a semantically default schema, and allows a person with a custom schema (§8.19)', async () => {
    const ownerId = allocateEntityId('usr');
    const fixtureA = createStorageFixture([ownerId]);
    fixtures.push(fixtureA);
    const ownerCtx = makeContext(ownerId);
    const opsA = createKnowledgeOperationImplementations({
      dataRoot: fixtureA.dataRoot,
      reviewRequiredPageIds: () => [],
    });
    const fileAdmissionA = new FileStorageAdmission(fixtureA.dataRoot, () => 0n);

    const listedA = await opsA['knowledge.notebook.list'](
      { workspaceId: fixtureA.workspaceId },
      ownerCtx as never
    );
    await opsA['knowledge.notebook.create'](
      {
        workspaceId: fixtureA.workspaceId,
        requestId: randomUUID(),
        baseRevision: listedA.notebookRevision,
        path: 'guide.md',
        summary: 'Add guide page',
        content: knowledgePage(fixtureA.workspaceId, 'Guide', 'Checklists live here.'),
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

    const packWithSchema = async (nextSchema: string) => {
      const schemaPath = join(exportDir, 'schema', 'scope-schema.yaml');
      writeFileSync(schemaPath, nextSchema, 'utf8');
      const manifestPath = join(exportDir, 'manifest.json');
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as typeof exported.manifest;
      const entry = manifest.contentInventory.find(
        (item) => item.path === 'schema/scope-schema.yaml'
      )!;
      entry.contentDigest = `sha256:${sha256Hex(nextSchema)}`;
      entry.byteLength = Buffer.byteLength(nextSchema);
      writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
      const chunks: Buffer[] = [];
      for await (const chunk of knowledgePackageArchive(exportDir, manifest)) {
        chunks.push(Buffer.from(chunk));
      }
      return Buffer.concat(chunks);
    };

    const exportedSchema = readFileSync(join(exportDir, 'schema', 'scope-schema.yaml'), 'utf8');
    // Semantically equivalent default schema: different created_at/updated_at and comment.
    const defaultVariantSchema = `# Exported default schema variant\n${exportedSchema
      .replace(/created_at: .*/, 'created_at: "2026-01-01T00:00:00.000Z"')
      .replace(/updated_at: .*/, 'updated_at: "2026-01-01T00:00:00.000Z"')}`;
    const defaultTar = await packWithSchema(defaultVariantSchema);

    // Custom schema: adds a new allowed page type ("Runbook").
    const customSchema = exportedSchema.replace('"Objective"]', '"Objective","Runbook"]');
    expect(customSchema).not.toBe(exportedSchema);
    const customTar = await packWithSchema(customSchema);
    await exportStage.remove();

    const team = await seedTeam();
    let core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
    try {
      const targetForAgentRefusal = ok(
        await core.call('workspace.create', { name: 'Agent custom refusal' }, team.owner.session)
      ).id as string;
      const targetForAgentDefault = ok(
        await core.call('workspace.create', { name: 'Agent default allow' }, team.owner.session)
      ).id as string;
      const targetForPersonCustom = ok(
        await core.call('workspace.create', { name: 'Person custom allow' }, team.owner.session)
      ).id as string;

      // Issue a Token representing an Agent acting with the owner's authority on both target Workspaces.
      const issued = ok(
        await core.call(
          'token.create',
          {
            scope: 'workspace',
            workspaceIds: [targetForAgentRefusal, targetForAgentDefault],
            ownerUserId: team.owner.userId,
            expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          },
          team.administrator.session
        )
      );
      const agentHeaders = { authorization: `Bearer ${issued.token}` };
      const routeDef = getAppApiRouteDefinition('knowledge.package.import');

      // 1. Agent Token + custom schema -> HTTP 403 workspace_access_denied, notebook stays untouched.
      const refused = await core.send(
        `${routeDef.path}?workspaceId=${encodeURIComponent(targetForAgentRefusal)}`,
        {
          method: 'POST',
          headers: {
            'content-type': KNOWLEDGE_PACKAGE_MEDIA_TYPE,
            'x-openkit-request-id': randomUUID(),
          },
          body: customTar,
        },
        agentHeaders
      );
      expect(refused.status).toBe(403);
      expect(await refused.json()).toMatchObject({ code: 'workspace_access_denied' });
      const untouched = ok(
        await core.call(
          'knowledge.notebook.list',
          { workspaceId: targetForAgentRefusal },
          team.owner.session
        )
      );
      expect(untouched.pages).toEqual([]);

      // 2. Same Agent Token + semantically default schema (different created_at & comment) -> succeeds
      //    and keeps the target notebook's own schema bytes.
      const agentDefaultOk = await core.send(
        `${routeDef.path}?workspaceId=${encodeURIComponent(targetForAgentDefault)}`,
        {
          method: 'POST',
          headers: {
            'content-type': KNOWLEDGE_PACKAGE_MEDIA_TYPE,
            'x-openkit-request-id': randomUUID(),
          },
          body: defaultTar,
        },
        agentHeaders
      );
      expect(agentDefaultOk.status).toBe(200);
      const agentDefaultBody = (await agentDefaultOk.json()) as { notebookRevision: string };
      const agentSchema = await new KnowledgeNotebook({
        repositoryPath: join(
          team.dataRoot,
          'workspaces',
          targetForAgentDefault,
          'knowledge',
          'notebook.git'
        ),
        selectedRevision: agentDefaultBody.notebookRevision,
      }).readScopeSchemaAsync(agentDefaultBody.notebookRevision);
      expect(agentSchema).not.toContain('# Exported default schema variant');
      const listedAgentDefault = ok(
        await core.call(
          'knowledge.notebook.list',
          { workspaceId: targetForAgentDefault },
          team.owner.session
        )
      );
      expect(listedAgentDefault.pages.map((p: { path: string }) => p.path)).toContain('guide.md');

      // 3. Signed-in person in session + custom schema -> succeeds and adopts the custom schema.
      const personCustomOk = await core.send(
        `${routeDef.path}?workspaceId=${encodeURIComponent(targetForPersonCustom)}`,
        {
          method: 'POST',
          headers: {
            'content-type': KNOWLEDGE_PACKAGE_MEDIA_TYPE,
            'x-openkit-request-id': randomUUID(),
          },
          body: customTar,
        },
        team.owner.session
      );
      expect(personCustomOk.status).toBe(200);
      const personBody = (await personCustomOk.json()) as { notebookRevision: string };
      const personSchema = await new KnowledgeNotebook({
        repositoryPath: join(
          team.dataRoot,
          'workspaces',
          targetForPersonCustom,
          'knowledge',
          'notebook.git'
        ),
        selectedRevision: personBody.notebookRevision,
      }).readScopeSchemaAsync(personBody.notebookRevision);
      expect(personSchema).toContain('"Runbook"');

      // A-KNW-27 and A-KNW-29. A first import can encounter a mask retained by an earlier release.
      const maskedWorkspace = ok(
        await core.call(
          'workspace.create',
          { name: `masked-import-${randomUUID()}` },
          team.owner.session
        )
      ).id;
      const backupB0 = `wsbak_${randomUUID().replace(/^(.{14})./, '$17')}`;
      ok(
        await core.call(
          'workspace.backup-capture',
          { workspaceId: maskedWorkspace, backupId: backupB0, purpose: 'backup' },
          team.administrator.session
        )
      );
      const maskedList0 = ok(
        await core.call(
          'knowledge.notebook.list',
          { workspaceId: maskedWorkspace },
          team.owner.session
        )
      );
      // Keep the unused notebook. Creating a page to mask would itself disqualify it for import.
      await core.stop();
      const seedRoot = await copyRoot(team.dataRoot);
      core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
      ok(
        await core.call(
          'knowledge.notebook.create',
          {
            workspaceId: maskedWorkspace,
            baseRevision: maskedList0.notebookRevision,
            path: 'guide.md',
            summary: 'Add guide before masking',
            content: knowledgePage(maskedWorkspace, 'Guide', 'Sensitive guide content to mask.'),
          },
          team.owner.session
        )
      );
      const maskedList1 = ok(
        await core.call(
          'knowledge.notebook.list',
          { workspaceId: maskedWorkspace },
          team.owner.session
        )
      );
      const maskPreview = await core.call(
        'knowledge.notebook.mask',
        {
          workspaceId: maskedWorkspace,
          pageId: 'guide',
          baseRevision: maskedList1.notebookRevision,
          reason: 'Masked before pre-notebook restore.',
        },
        team.administrator.session
      );
      expect(maskPreview.status).toBe(409);
      ok(
        await core.call(
          'knowledge.notebook.mask',
          {
            workspaceId: maskedWorkspace,
            pageId: 'guide',
            baseRevision: maskedList1.notebookRevision,
            reason: 'Masked before pre-notebook restore.',
            confirmationDigest: maskPreview.body.details.confirmationDigest,
          },
          team.administrator.session
        )
      );
      const masks = async () =>
        ok(
          await core.call(
            'knowledge.notebook.masks',
            { workspaceId: maskedWorkspace },
            team.administrator.session
          )
        ).masks;
      const active = await masks();
      expect(active).toMatchObject([{ pageId: 'guide', liftedAt: null }]);
      const importGuide = () =>
        core.send(
          `${routeDef.path}?workspaceId=${encodeURIComponent(maskedWorkspace)}`,
          {
            method: 'POST',
            headers: {
              'content-type': KNOWLEDGE_PACKAGE_MEDIA_TYPE,
              'x-openkit-request-id': randomUUID(),
            },
            body: defaultTar,
          },
          team.owner.session
        );
      const pages = async () =>
        ok(
          await core.call(
            'knowledge.notebook.list',
            { workspaceId: maskedWorkspace },
            team.owner.session
          )
        ).pages;

      // Copy the actual mask into the same notebook's unused seed while both deployments are stopped.
      await core.stop();
      const database = (root: string) =>
        workspaceGenerationPath(workspaceLiveDir(root, maskedWorkspace), maskedWorkspace, 1);
      const seed = new Database(database(seedRoot), { fileMustExist: true });
      try {
        seed.prepare('ATTACH DATABASE ? AS original').run(database(team.dataRoot));
        expect(
          seed
            .prepare(`INSERT INTO main.notebook_suppressions
          SELECT * FROM original.notebook_suppressions WHERE suppression_id = ?`)
            .run(active[0].suppressionId).changes
        ).toBe(1);
      } finally {
        seed.close();
      }
      core = await startCore({ dataRoot: seedRoot, mode: 'server' });
      expect(await masks()).toEqual(active);
      const blockedImport = await importGuide();
      expect(blockedImport.status).toBe(409);
      expect(await blockedImport.text()).toContain('suppressed_page_conflict');
      expect(await pages()).toEqual([]);
      expect(await masks()).toEqual(active);
      await core.stop();

      // A-KNW-28. The real restore of a copy from before the notebook has no such mask.
      core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
      const archived = async () =>
        (await core.call('workspace.archive', { workspaceId: maskedWorkspace }, team.owner.session))
          .body?.state;
      await expect.poll(archived, { timeout: 30_000 }).toBe('archived');
      ok(
        await core.call(
          'workspace.backup-restore',
          await reviewedRestore(core, maskedWorkspace, backupB0, team.administrator.session),
          team.administrator.session
        )
      );
      expect(await masks()).toEqual([]);
      const accepted = await importGuide();
      expect(accepted.status).toBe(200);
      expect(await pages()).toMatchObject([
        { path: 'guide.md', content: expect.stringContaining('Checklists live here.') },
      ]);
      expect(await masks()).toEqual([]);
    } finally {
      await core.stop();
      await disposeCores();
    }
  });
});
