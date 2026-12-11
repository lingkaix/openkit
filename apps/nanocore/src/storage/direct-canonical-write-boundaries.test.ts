import { createTestStore } from '../test-support/store.js';
import { shutdownControlStoreWorkerClient } from './control-store-worker-client.js';
// openkit-test-platform: posix

import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { scopeAdmissionFailures } from '../bootstrap/readiness.js';
import { FsStore, type KnowledgeSourceRecord } from '../lib/store.js';
import { feedbackFilePath, readTurnFeedback, updateTurnFeedback } from '../runtime/feedback.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { notebookImportFixture } from '../test-support/notebook-import.js';
import { readTestWorkspaceNotebookSelection } from '../test-support/workspace-notebook.js';
import { captureWorkspaceSourceFixture } from '../test-support/workspace-source.js';
import {
  readEncryptedFileVaultText,
  writeEncryptedFileVaultJsonAtomically,
} from '../vault/vault-encrypted-file-store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { readControlKnowledgeHead } from './control-store-knowledge-heads.js';
import { writeStorageJsonAtomically } from './data-root-backup.js';
import { openCoreDb, openWorkspaceDb } from './db.js';
import { workspaceDbPath } from './fs-layout.js';
import { applyMigrations } from './migrate.js';

const durability = vi.hoisted(() => ({
  paths: new Map<number, string>(),
  events: [] as Array<{
    op: 'sync' | 'rename';
    path: string;
    from?: string;
    directory?: boolean;
    mode?: number;
  }>,
  fail: undefined as ((path: string, directory: boolean) => boolean) | undefined,
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    openSync: ((...args: Parameters<typeof actual.openSync>) => {
      const descriptor = actual.openSync(...args);
      durability.paths.set(descriptor, String(args[0]));
      return descriptor;
    }) as typeof actual.openSync,
    closeSync: ((descriptor: number) => {
      durability.paths.delete(descriptor);
      return actual.closeSync(descriptor);
    }) as typeof actual.closeSync,
    fsyncSync: ((descriptor: number) => {
      const path = durability.paths.get(descriptor) ?? '<untracked>';
      const directory = actual.fstatSync(descriptor).isDirectory();
      durability.events.push({
        op: 'sync',
        path,
        directory,
        mode: actual.fstatSync(descriptor).mode & 0o777,
      });
      if (durability.fail?.(path, directory)) throw new Error('Injected publication sync failure');
      return actual.fsyncSync(descriptor);
    }) as typeof actual.fsyncSync,
    renameSync: ((
      from: Parameters<typeof actual.renameSync>[0],
      to: Parameters<typeof actual.renameSync>[1]
    ) => {
      durability.events.push({ op: 'rename', from: String(from), path: String(to) });
      return actual.renameSync(from, to);
    }) as typeof actual.renameSync,
  };
});

const timestamp = '2026-07-12T00:00:00.000Z';

/**
 * Creates one native Workspace with its retained file-owned resources.
 *
 * @param prefix Temporary directory prefix.
 * @returns Store plus its workspace and canonical root.
 */
async function createFixture(prefix: string) {
  const dataRoot = mkdtempSync(join(tmpdir(), prefix));
  onTestFinished(async () => {
    await shutdownControlStoreWorkerClient();
    rmSync(dataRoot, { recursive: true, force: true });
  });
  const store = createTestStore({ dataRoot });
  const workspace = await store.createWorkspace('Direct canonical write boundary');

  return {
    dataRoot,
    store,
    workspace,
    workspaceRoot: join(dataRoot, 'workspaces', workspace.id),
  };
}

/**
 * Replaces one canonical parent with a directory symlink to an outside root.
 *
 * @param parentPath Canonical parent path to replace.
 * @param prefix Outside temporary directory prefix.
 * @returns Outside directory targeted by the symlink.
 */
function installOutsideParent(parentPath: string, prefix: string): string {
  const outsideRoot = mkdtempSync(join(tmpdir(), prefix));

  rmSync(parentPath, { force: true, recursive: true });
  mkdirSync(dirname(parentPath), { recursive: true });
  symlinkSync(outsideRoot, parentPath, 'dir');
  return outsideRoot;
}

/**
 * Builds one valid source identity for direct material writes.
 *
 * @param workspaceId Owning workspace id.
 * @param sourceId Source id.
 * @returns Source record fixture.
 */
function knowledgeSource(workspaceId: string, sourceId: string): KnowledgeSourceRecord {
  return {
    id: sourceId,
    workspaceId,
    kind: 'upload',
    title: 'Symlink boundary source',
    uri: null,
    contentDigest: 'sha256:symlink-boundary-source',
    originatingThreadId: null,
    originatingTurnId: null,
    originatingFileId: null,
    capturedAt: timestamp,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

/**
 * Builds the smallest valid imported workspace snapshot.
 *
 * @param workspaceId Imported workspace id.
 * @returns Import payload accepted by the store.
 */
function workspaceImportPayload(
  workspaceId: string
): Parameters<FsStore['importWorkspaceSnapshot']>[0] {
  return {
    ...notebookImportFixture({ workspaceId, knowledge: [] }),
    workspace: {
      id: workspaceId,
      name: 'Imported symlink boundary workspace',
      kind: 'general',
      status: 'active',
      counts: { threadCount: 0, artifactCount: 0, knowledgeEntryCount: 0 },
      createdAt: timestamp,
      updatedAt: timestamp,
    },
    threads: [],
    knowledge: [],
    turns: [],
    itemRevisions: [],
    artifacts: [],
    agentSessions: [],
    turnEvents: [],
  };
}

/**
 * Validates one retained fault in a fresh admission lifetime without resetting process state.
 *
 * Copies exact authority, seeds an independent healthy sibling, and checks refusal and preservation.
 * Each copy has a new root identity, so later faults cannot reuse an earlier refusal.
 *
 * @param dataRoot Source fixture containing the injected fault.
 * @param workspaceId Owning Workspace that must be quarantined.
 * @returns Reopened Store and isolated root for additional native readback checks.
 */
async function expectLocalWorkspaceRefusal(dataRoot: string, workspaceId: string) {
  const restartRoot = mkdtempSync(join(tmpdir(), 'openkit-local-refusal-'));
  onTestFinished(async () => {
    await shutdownControlStoreWorkerClient();
    return rmSync(restartRoot, { recursive: true, force: true });
  });
  const seed = createTestStore({ dataRoot: restartRoot });
  const sibling = await seed.createWorkspace('Healthy refusal control');
  const siblingThread = await seed.createThread(sibling.id, 'Retained sibling thread');
  const siblingBefore = seed.getWorkspace(sibling.id);
  // Copy only after the actual native writer has closed and checkpointed both roots.
  await shutdownControlStoreWorkerClient();
  cpSync(dataRoot, restartRoot, { recursive: true, verbatimSymlinks: true });
  const databaseEntry = join('db', basename(workspaceDbPath(restartRoot, workspaceId)));

  /** Preserves native SQL schema/raw values and all other bytes; only its regular WAL/SHM are bookkeeping. */
  function snapshot(root: string): Record<string, Buffer | string> {
    const entries: Record<string, Buffer | string> = {};
    const visit = (directory: string, prefix = '') => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const key = join(prefix, entry.name);
        const path = join(directory, entry.name);
        if (entry.isSymbolicLink()) {
          entries[key] = `link:${readlinkSync(path)}`;
        } else if (entry.isDirectory()) {
          entries[key] = 'directory';
          visit(path, key);
        } else if (entry.isFile()) {
          if (key === databaseEntry) {
            const sqlite = new Database(path, { readonly: true, fileMustExist: true });
            try {
              entries[key] = sqlite.transaction(() => {
                const schema = sqlite
                  .prepare('SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name')
                  .all();
                const tables = sqlite
                  .prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name")
                  .all() as { name: string }[];
                const rows = tables.map(({ name }) => [
                  name,
                  sqlite
                    .prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`)
                    .raw(true)
                    .safeIntegers(true)
                    .all()
                    .map((row) =>
                      JSON.stringify(row, (_key, value) =>
                        typeof value === 'bigint' ? { integer: value.toString() } : value
                      )
                    )
                    .sort(),
                ]);
                return Buffer.from(JSON.stringify({ schema, rows }));
              })();
            } finally {
              sqlite.close();
            }
          } else if (key !== `${databaseEntry}-wal` && key !== `${databaseEntry}-shm`) {
            entries[key] = readFileSync(path);
          }
        } else {
          throw new Error('Retained snapshot requires a directory, regular file or symbolic link.');
        }
      }
    };
    visit(root);
    return entries;
  }

  const refusedRoot = join(restartRoot, 'workspaces', workspaceId);
  const before = snapshot(refusedRoot);
  const reopened = new FsStore({ dataRoot: restartRoot });
  expect(scopeAdmissionFailures(restartRoot)).toContainEqual(
    expect.objectContaining({ scope: 'workspace', id: workspaceId })
  );
  expect(() => reopened.getWorkspace(workspaceId)).toThrow(
    expect.objectContaining({ code: 'recovery_required' })
  );
  await expect(reopened.createThread(workspaceId, 'Must remain refused')).rejects.toThrow(
    expect.objectContaining({ code: 'recovery_required' })
  );
  expect(reopened.getWorkspace(sibling.id)).toEqual(siblingBefore);
  expect(reopened.getThread(sibling.id, siblingThread.id)).toEqual(siblingThread);
  const progress = await reopened.createThread(sibling.id, 'Healthy sibling progress');
  expect(new FsStore({ dataRoot: restartRoot }).getThread(sibling.id, progress.id)).toEqual(
    progress
  );
  expect(snapshot(refusedRoot)).toEqual(before);
  expect(snapshot(join(dataRoot, 'workspaces', workspaceId))).toEqual(before);
  return { store: reopened, dataRoot: restartRoot };
}

describe('direct canonical write boundaries', () => {
  it('rejects a symlinked import staging parent before staging or publication', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-import-staging-symlink-'));
    const store = createTestStore({ dataRoot });
    const workspaceId = 'ws_00000000-0000-7cc0-bb9d-9038c067cd62';
    const workspacesRoot = join(dataRoot, 'workspaces');
    const outsideRoot = installOutsideParent(
      join(workspacesRoot, '.staging'),
      'openkit-import-staging-outside-'
    );
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      rmSync(dataRoot, { recursive: true, force: true });
      rmSync(outsideRoot, { recursive: true, force: true });
    });
    const sentinelPath = join(outsideRoot, 'sentinel.txt');
    const stageWorkspace = vi.fn();

    writeFileSync(sentinelPath, 'untouched');

    await expect
      .soft(
        store.importWorkspaceSnapshot({
          ...workspaceImportPayload(workspaceId),
          stageWorkspace,
        })
      )
      .rejects.toThrow();
    expect.soft(stageWorkspace).not.toHaveBeenCalled();
    expect.soft(readdirSync(outsideRoot).sort()).toEqual(['sentinel.txt']);
    expect.soft(readFileSync(sentinelPath, 'utf8')).toBe('untouched');
    expect(existsSync(join(workspacesRoot, workspaceId))).toBe(false);
  });

  it.each(['original', 'managed-prefix', 'staging'] as const)(
    'rejects a symlinked Source %s parent without writing outside the Knowledge Base',
    async (boundary) => {
      const f = await createFixture(`openkit-source-${boundary}-symlink-`);
      const coreDb = openCoreDb(f.dataRoot);
      applyMigrations(coreDb);
      const userId = ensureLocalUser(coreDb);
      onTestFinished(() => coreDb.sqlite.close());
      recordWorkspaceOwnerMembership({ coreDb, workspaceId: f.workspace.id, ownerUserId: userId });
      const sourceId = testEntityId('ks', `source-${boundary}-symlink`);
      const selection = readTestWorkspaceNotebookSelection(f.dataRoot, f.workspace.id);
      const notebook = selection.notebook;
      const revision = selection.head.notebookCommit;
      // Keep an admitted observer across the deliberate path fault; no new scope is admitted afterward.
      const workspaceDb = openWorkspaceDb(f.dataRoot, f.workspace.id);
      onTestFinished(() => workspaceDb.sqlite.close());
      const parent =
        boundary === 'original'
          ? join(f.workspaceRoot, 'knowledge', 'raw', 'sources', sourceId)
          : boundary === 'managed-prefix'
            ? join(f.workspaceRoot, 'knowledge', 'raw', 'sources')
            : join(f.workspaceRoot, 'knowledge', '.source-staging');
      const outsideRoot = installOutsideParent(parent, `openkit-source-outside-${boundary}-`);
      onTestFinished(() => rmSync(outsideRoot, { recursive: true, force: true }));
      const sentinel = join(outsideRoot, 'sentinel.txt');
      writeFileSync(sentinel, 'untouched');
      const content = 'This original must stay inside the Knowledge Base.';
      const source = {
        ...knowledgeSource(f.workspace.id, sourceId),
        contentDigest: `sha256:${createHash('sha256').update(content).digest('hex')}`,
      };
      await expect(
        captureWorkspaceSourceFixture({ ...f, coreDb, userId, source, content })
      ).rejects.toThrow();
      expect(readdirSync(outsideRoot)).toEqual(['sentinel.txt']);
      expect(readFileSync(sentinel, 'utf8')).toBe('untouched');
      expect(
        readControlKnowledgeHead(workspaceDb, selection.head.knowledgeBaseId)?.notebookCommit
      ).toBe(revision);
      expect(notebook.readSourcePointers(revision)).not.toHaveProperty(sourceId);
    }
  );

  it.each([
    ['starts after sequence 1', [1, 2]],
    ['skips an intermediate sequence', [0, 2]],
  ] as const)('rejects a canonical event log that %s', async (_case, retainedIndexes) => {
    const { dataRoot, store, workspace } = await createFixture('openkit-event-continuity-');
    const thread = await store.createThread(workspace.id, 'Event continuity thread');
    const turn = await store.createTurn(workspace.id, thread.id, 'Validate event continuity', {
      kind: 'user',
      id: 'usr_00000000-0000-7000-8000-000000000001',
    });
    const item = await store.createItem({
      id: testEntityId('it', `it_${turn.id}`),
      owner: { kind: 'workspace', workspaceId: workspace.id },
      threadId: thread.id,
      turnId: turn.id,
      type: 'assistant-message',
      status: 'in_progress',
      text: '',
      createdAt: turn.startedAt ?? timestamp,
      completedAt: null,
    });

    await store.persistTurnEvent(turn.id, {
      event: 'turn.started',
      workspaceId: workspace.id,
      threadId: thread.id,
      turnId: turn.id,
      data: { type: 'turn-started', turnId: turn.id, status: 'running' },
    });
    await store.persistTurnEvent(turn.id, {
      event: 'item.created',
      workspaceId: workspace.id,
      threadId: thread.id,
      turnId: turn.id,
      data: { type: 'item-created', item },
    });
    await store.persistTurnEvent(turn.id, {
      event: 'item.delta',
      workspaceId: workspace.id,
      threadId: thread.id,
      turnId: turn.id,
      data: {
        type: 'item-delta',
        itemId: item.id,
        itemType: item.type,
        deltaKind: 'text-delta',
        delta: 'Event continuity.',
      },
    });

    await shutdownControlStoreWorkerClient();
    const db = openWorkspaceDb(dataRoot, workspace.id);
    try {
      const rows = db.sqlite
        .prepare(
          "SELECT sequence FROM control_product_entries WHERE kind='event' AND turn_id=? ORDER BY sequence"
        )
        .all(turn.id) as { sequence: number }[];
      expect(rows.map((row) => row.sequence)).toEqual([1, 2, 3]);
      const retained = new Set(retainedIndexes.map((index) => rows[index]!.sequence));
      const remove = db.sqlite.prepare(
        "DELETE FROM control_product_entries WHERE kind='event' AND turn_id=? AND sequence=?"
      );
      db.sqlite.transaction(() => {
        for (const row of rows) if (!retained.has(row.sequence)) remove.run(turn.id, row.sequence);
      })();
    } finally {
      db.sqlite.close();
    }

    await expectLocalWorkspaceRefusal(dataRoot, workspace.id);
  });
});

describe('canonical file durability failures', () => {
  it('preserves the prior backup manifest when file synchronization fails before publication', async () => {
    const root = mkdtempSync(join(tmpdir(), 'openkit-manifest-pre-sync-'));
    const path = join(root, 'manifest.json');
    writeStorageJsonAtomically(path, { revision: 1 });
    durability.events.length = 0;
    durability.fail = (candidate, directory) => !directory && dirname(candidate) === root;
    try {
      expect(() => writeStorageJsonAtomically(path, { revision: 2 })).toThrow();
      expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ revision: 1 });
      expect(durability.events.some((event) => event.op === 'rename' && event.path === path)).toBe(
        false
      );
    } finally {
      durability.fail = undefined;
      await shutdownControlStoreWorkerClient();
      rmSync(root, { force: true, recursive: true });
    }
  });

  it('does not acknowledge a backup manifest when directory synchronization fails after rename', async () => {
    const root = mkdtempSync(join(tmpdir(), 'openkit-manifest-post-sync-'));
    const path = join(root, 'manifest.json');
    durability.events.length = 0;
    durability.fail = (candidate, directory) =>
      directory &&
      candidate === root &&
      durability.events.some((event) => event.op === 'rename' && event.path === path);
    try {
      expect(() => writeStorageJsonAtomically(path, { revision: 2 })).toThrow();
      expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ revision: 2 });
    } finally {
      durability.fail = undefined;
      await shutdownControlStoreWorkerClient();
      rmSync(root, { force: true, recursive: true });
    }
  });
});

/** Composes each single-file producer with its real disk reader after replacement. */
async function durableFileFixture(kind: 'backup' | 'vault' | 'feedback') {
  const root = mkdtempSync(join(tmpdir(), `openkit-${kind}-durability-`));
  if (kind === 'feedback') {
    const store = createTestStore({ dataRoot: root });
    const workspace = await store.createWorkspace('Feedback durability');
    const thread = await store.createThread(workspace.id, 'Feedback');
    const turn = await store.createTurn(workspace.id, thread.id, 'Durable feedback', {
      kind: 'user',
      id: 'usr_00000000-0000-7000-8000-000000000001',
    });
    await store.updateTurn(turn.id, { status: 'completed', completedAt: timestamp });
    const path = feedbackFilePath(store, store.getTurnById(turn.id));
    return {
      root,
      path,
      write: () =>
        updateTurnFeedback(store, turn.id, { rating: 'good', note: 'retained' }, turn.triggerActor),
      read: () => readTurnFeedback(new FsStore({ dataRoot: root }), turn.id).note,
      expected: 'retained',
    };
  }
  const path = join(root, 'manifest.json');
  const write = () =>
    kind === 'vault'
      ? writeEncryptedFileVaultJsonAtomically(path, { revision: 2 })
      : writeStorageJsonAtomically(path, { revision: 2 });
  if (kind === 'vault') writeEncryptedFileVaultJsonAtomically(path, { revision: 1 });
  else writeStorageJsonAtomically(path, { revision: 1 });
  return {
    root,
    path,
    write,
    read: () =>
      JSON.parse(kind === 'vault' ? readEncryptedFileVaultText(path) : readFileSync(path, 'utf8'))
        .revision,
    expected: 2,
  };
}

describe('single-file publication seam', () => {
  it.each(['backup', 'vault', 'feedback'] as const)(
    'syncs the %s bytes before rename and its exact parent afterward',
    async (kind) => {
      const f = await durableFileFixture(kind);
      durability.events.length = 0;
      try {
        f.write();
        const renameAt = durability.events.findIndex(
          (event) => event.op === 'rename' && event.path === f.path
        );
        expect(renameAt).toBeGreaterThan(0);
        const temporaryPath = durability.events[renameAt].from;
        expect(
          durability.events
            .slice(0, renameAt)
            .some(
              (event) => event.op === 'sync' && !event.directory && event.path === temporaryPath
            )
        ).toBe(true);
        expect(
          durability.events
            .slice(renameAt + 1)
            .some(
              (event) => event.op === 'sync' && event.directory && event.path === dirname(f.path)
            )
        ).toBe(true);
        expect(f.read()).toBe(f.expected);
        if (kind === 'vault') expect(statSync(f.path).mode & 0o777).toBe(0o600);
      } finally {
        await shutdownControlStoreWorkerClient();
        rmSync(f.root, { force: true, recursive: true });
      }
    }
  );

  it.each(['vault', 'feedback'] as const)(
    'preserves prior %s authority when its staged file sync fails',
    async (kind) => {
      const f = await durableFileFixture(kind);
      const before = readFileSync(f.path);
      durability.events.length = 0;
      durability.fail = (candidate, directory) =>
        !directory && dirname(candidate) === dirname(f.path);
      try {
        expect(f.write).toThrow(
          kind === 'vault' ? 'Encrypted-file vault file could not be written securely.' : undefined
        );
        expect(readFileSync(f.path)).toEqual(before);
        expect(
          durability.events.some((event) => event.op === 'rename' && event.path === f.path)
        ).toBe(false);
      } finally {
        durability.fail = undefined;
        await shutdownControlStoreWorkerClient();
        rmSync(f.root, { force: true, recursive: true });
      }
    }
  );

  it.each(['vault', 'feedback'] as const)(
    'rejects %s success after its renamed parent sync fails and retains readable bytes',
    async (kind) => {
      const f = await durableFileFixture(kind);
      durability.events.length = 0;
      durability.fail = (candidate, directory) =>
        directory &&
        candidate === dirname(f.path) &&
        durability.events.some((event) => event.op === 'rename' && event.path === f.path);
      try {
        expect(f.write).toThrow(
          kind === 'vault' ? 'Encrypted-file vault file could not be written securely.' : undefined
        );
        durability.fail = undefined;
        expect(f.read()).toBe(f.expected);
      } finally {
        durability.fail = undefined;
        await shutdownControlStoreWorkerClient();
        rmSync(f.root, { force: true, recursive: true });
      }
    }
  );
});

describe('uncommitted ancestor recovery', () => {
  it.each(['flat', 'nested'] as const)(
    'retries the failed ancestor synchronization for a %s manifest directory',
    async (shape) => {
      const root = mkdtempSync(join(tmpdir(), 'openkit-manifest-ancestor-retry-'));
      const directory = shape === 'flat' ? join(root, 'new') : join(root, 'new', 'nested');
      const path = join(directory, 'manifest.json');
      durability.events.length = 0;
      durability.fail = (candidate, isDirectory) => isDirectory && candidate === root;
      try {
        expect(() => writeStorageJsonAtomically(path, { revision: 1 })).toThrow(
          'Injected publication sync failure'
        );
        expect(existsSync(join(root, 'new'))).toBe(true);
        expect(existsSync(path)).toBe(false);
        // The nested case still lacks its immediate parent after the failed outer mkdir commit.
        if (shape === 'nested') expect(existsSync(directory)).toBe(false);
        durability.events.length = 0;
        expect(() => writeStorageJsonAtomically(path, { revision: 1 })).toThrow(
          'Injected publication sync failure'
        );
        expect(existsSync(path)).toBe(false);
        durability.events.length = 0;
        durability.fail = undefined;
        writeStorageJsonAtomically(path, { revision: 1 });
        expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ revision: 1 });
        expect(
          durability.events.some(
            (event) => event.op === 'sync' && event.directory && event.path === root
          )
        ).toBe(true);
      } finally {
        durability.fail = undefined;
        await shutdownControlStoreWorkerClient();
        rmSync(root, { recursive: true, force: true });
      }
    }
  );
});
