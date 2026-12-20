// openkit-test-platform: posix

import { createHash, randomUUID } from 'node:crypto';
import {
  copyFileSync,
  readFileSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  readDefaultKnowledgeBaseId,
  readDefaultKnowledgeBaseIdAsync,
} from './config/knowledge-base.js';
import { NotebookError } from './knowledge/notebook-error.js';
import { prepareAuthorizedWorkspaceNotebookRead } from './retrieval-knowledge-adapter.js';
import { closeRetrievalServices } from './retrieval-service.js';
import * as knowledgeHeads from './storage/control-store-knowledge-heads.js';
import { shutdownControlStoreWorkerClient } from './storage/control-store-worker-client.js';
import { createApp } from './test-support/app.js';
import {
  closeWorkspaceNotebookFixtureDatabases,
  workspaceNotebookFixture as fixture,
  removeWorkspaceNotebookFixtureRoots,
} from './test-support/knowledge-main-git-fixture.js';
import { serializeKnowledgePageFixture } from './test-support/knowledge-page.js';
import { FIXTURE_LOCAL_USER_ID as LOCAL_USER_ID } from './test-support/local-user.js';
import { corruptTestWorkspaceNotebookCommit } from './test-support/workspace-notebook-corruption.js';

/** Counts git child-process launches made on this test thread, the thread that serves the requests. */
const gitLaunches = vi.hoisted(() => ({ count: 0 }));

vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:child_process')>();
  const counted =
    <F extends (...args: never[]) => unknown>(fn: F) =>
    (...args: Parameters<F>): ReturnType<F> => {
      if (args[0] === 'git') gitLaunches.count += 1;
      return fn(...args) as ReturnType<F>;
    };
  return {
    ...real,
    default: real,
    execFileSync: counted(real.execFileSync),
    execFile: counted(real.execFile),
    spawn: counted(real.spawn),
    spawnSync: counted(real.spawnSync),
  };
});

afterEach(async () => {
  await closeRetrievalServices();
  vi.restoreAllMocks();
  closeWorkspaceNotebookFixtureDatabases();
  await shutdownControlStoreWorkerClient();
  removeWorkspaceNotebookFixtureRoots();
});

/** Publishes one revision through the same path as knowledge-notebook-reads.test.ts `publish`. */
function publish(f: Awaited<ReturnType<typeof fixture>>, changes: Record<string, string>) {
  const notebook = f.notebook();
  const candidateRevision = notebook.prepare({
    baseRevision: notebook.publishedRevision(),
    changes,
    metadata: {
      summary: 'Main git launch witness content',
      producer: { kind: 'user', id: LOCAL_USER_ID },
      authority: { kind: 'direct', instructionReference: 'test-owned-content-fixture' },
      changeRequest: {
        requestId: randomUUID(),
        inputDigest: `sha256:${createHash('sha256').update(JSON.stringify(changes)).digest('hex')}`,
      },
      sourceReferences: [],
    },
  });
  corruptTestWorkspaceNotebookCommit(f.dataRoot, f.workspaceId, candidateRevision);
  return candidateRevision;
}

function pageBytes(f: Awaited<ReturnType<typeof fixture>>, title: string) {
  return serializeKnowledgePageFixture(
    {
      title,
      content: `${title} body.\n`,
      sourceReferences: [],
      createdAt: '2026-10-16T00:00:00Z',
      updatedAt: '2026-10-16T00:00:00Z',
    },
    { kind: 'workspace', workspaceId: f.workspaceId }
  );
}

describe('Main-thread git launches on Workspace reads', () => {
  it('control: the counter sees git launches of a direct notebook write', async () => {
    const f = await fixture();
    gitLaunches.count = 0;
    publish(f, { 'control.md': pageBytes(f, 'Control page') });
    expect(gitLaunches.count).toBeGreaterThan(0);
  });

  it('launches no git process on Main during one workspace.read and one dashboard read', async () => {
    const f = await fixture();
    publish(f, {
      'first.md': pageBytes(f, 'First page'),
      'second.md': pageBytes(f, 'Second page'),
    });
    const app = createApp({
      store: f.store,
      coreDb: f.coreDb,
      dataRoot: f.dataRoot,
      mode: 'server',
      auth: {
        api: { getSession: async () => ({ user: { id: LOCAL_USER_ID } }) },
        handler: async () => new Response(null, { status: 404 }),
      },
    });
    const counts: Record<string, number> = {};
    for (const operation of ['workspace.read', 'workspace.dashboard']) {
      gitLaunches.count = 0;
      const response = await app.request(`/api/app/operations/${operation}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ workspaceId: f.workspaceId }),
      });
      expect(response.status, `${operation}: ${await response.clone().text()}`).toBe(200);
      counts[operation] = gitLaunches.count;
    }
    expect(counts).toEqual({ 'workspace.read': 0, 'workspace.dashboard': 0 });
  });

  it('MT-04: performs zero Main readControlKnowledgeHead calls and zero Main git launches across workspace.list, read, dashboard, and resources', async () => {
    const f = await fixture();
    publish(f, {
      'first.md': pageBytes(f, 'First page'),
      'second.md': pageBytes(f, 'Second page'),
    });
    const app = createApp({
      store: f.store,
      coreDb: f.coreDb,
      dataRoot: f.dataRoot,
      mode: 'server',
      auth: {
        api: { getSession: async () => ({ user: { id: LOCAL_USER_ID } }) },
        handler: async () => new Response(null, { status: 404 }),
      },
    });
    const headSpy = vi.spyOn(knowledgeHeads, 'readControlKnowledgeHead');
    const ops: Array<readonly [string, Record<string, unknown>]> = [
      ['workspace.list', {}],
      ['workspace.read', { workspaceId: f.workspaceId }],
      ['workspace.dashboard', { workspaceId: f.workspaceId }],
      ['workspace.resources', { workspaceId: f.workspaceId }],
    ];
    const gitCounts: Record<string, number> = {};
    for (const [operation, body] of ops) {
      gitLaunches.count = 0;
      const response = await app.request(`/api/app/operations/${operation}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect(response.status, `${operation}: ${await response.clone().text()}`).toBe(200);
      gitCounts[operation] = gitLaunches.count;
    }
    expect(gitCounts).toEqual({
      'workspace.list': 0,
      'workspace.read': 0,
      'workspace.dashboard': 0,
      'workspace.resources': 0,
    });
    expect(headSpy).not.toHaveBeenCalled();
  });

  it('MT-04: refuses stale head (conflict) and replaced mount symlink (recovery_required) during async verification', async () => {
    const f = await fixture();
    publish(f, { 'first.md': pageBytes(f, 'First page') });
    const target = {
      dataRoot: f.dataRoot,
      workspaceId: f.workspaceId,
      access: {
        store: f.store,
        coreDb: f.coreDb,
        actor: { kind: 'user' as const, id: LOCAL_USER_ID },
        requestActor: { kind: 'local' as const, userId: LOCAL_USER_ID },
      },
    };
    const prepared = await prepareAuthorizedWorkspaceNotebookRead(target, 'inventory');
    // 1. Advancing SQL head makes the prepared selection stale -> conflict.
    publish(f, {
      'first.md': pageBytes(f, 'First page'),
      'second.md': pageBytes(f, 'Second page'),
    });
    await expect(
      prepareAuthorizedWorkspaceNotebookRead({ ...target, notebookRead: prepared }, 'verify')
    ).rejects.toSatisfy(
      (error: unknown) => error instanceof NotebookError && error.code === 'conflict'
    );

    // 2. Freshly prepared selection with content root replaced by symlink -> recovery_required.
    const fresh = await prepareAuthorizedWorkspaceNotebookRead(target, 'inventory');
    const contentRoot = join(f.dataRoot, 'workspaces', f.workspaceId, 'knowledge', 'content');
    const movedRoot = `${contentRoot}.moved`;
    renameSync(contentRoot, movedRoot);
    symlinkSync(movedRoot, contentRoot);
    await expect(
      prepareAuthorizedWorkspaceNotebookRead({ ...target, notebookRead: fresh }, 'verify')
    ).rejects.toSatisfy(
      (error: unknown) => error instanceof NotebookError && error.code === 'recovery_required'
    );
  });

  it('MT-04 A4/A5: accepts >1 MiB valid workspace.jsonc and refuses leaf symlinks for workspace.jsonc and schema content', async () => {
    const f = await fixture();
    publish(f, { 'first.md': pageBytes(f, 'First page') });
    const owner = {
      dataRoot: f.dataRoot,
      scope: { kind: 'workspace' as const, workspaceId: f.workspaceId },
    };
    const workspaceConfigPath = join(
      f.dataRoot,
      'workspaces',
      f.workspaceId,
      'config',
      'workspace.jsonc'
    );
    const originalConfig = readFileSync(workspaceConfigPath, 'utf8');
    const expectedKbId = readDefaultKnowledgeBaseId(owner);

    // A5: retained workspace.jsonc padded past 1 MiB with a JSONC comment remains readable.
    const paddedConfig = `// ${'x'.repeat(1024 * 1024 + 64)}\n${originalConfig}`;
    expect(Buffer.byteLength(paddedConfig, 'utf8')).toBeGreaterThan(1024 * 1024);
    writeFileSync(workspaceConfigPath, paddedConfig, 'utf8');
    expect(await readDefaultKnowledgeBaseIdAsync(owner)).toBe(expectedKbId);

    // A4a: leaf symlink for workspace.jsonc is refused via O_NOFOLLOW descriptor read.
    const movedConfig = `${workspaceConfigPath}.target`;
    writeFileSync(workspaceConfigPath, originalConfig, 'utf8');
    renameSync(workspaceConfigPath, movedConfig);
    symlinkSync(movedConfig, workspaceConfigPath);
    await expect(readDefaultKnowledgeBaseIdAsync(owner)).rejects.toSatisfy(
      (error: unknown) => error instanceof NotebookError && error.code === 'recovery_required'
    );
    unlinkSync(workspaceConfigPath);
    renameSync(movedConfig, workspaceConfigPath);

    // A4b: leaf symlink for schema content file is refused even when target bytes match digest.
    const target = {
      dataRoot: f.dataRoot,
      workspaceId: f.workspaceId,
      access: {
        store: f.store,
        coreDb: f.coreDb,
        actor: { kind: 'user' as const, id: LOCAL_USER_ID },
        requestActor: { kind: 'local' as const, userId: LOCAL_USER_ID },
      },
    };
    const fresh = await prepareAuthorizedWorkspaceNotebookRead(target, 'inventory');
    const schemaPath = join(
      f.dataRoot,
      'workspaces',
      f.workspaceId,
      'knowledge',
      'content',
      fresh.selection.head.schemaContent.reference.locator.path
    );
    const externalSchemaCopy = join(f.dataRoot, 'external-schema-copy.yaml');
    copyFileSync(schemaPath, externalSchemaCopy);
    unlinkSync(schemaPath);
    symlinkSync(externalSchemaCopy, schemaPath);
    await expect(
      prepareAuthorizedWorkspaceNotebookRead({ ...target, notebookRead: fresh }, 'verify')
    ).rejects.toSatisfy(
      (error: unknown) => error instanceof NotebookError && error.code === 'recovery_required'
    );
  });
});
