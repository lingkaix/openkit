// openkit-test-platform: posix

import { createHash, randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { closeRetrievalServices } from './retrieval-service.js';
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
});
