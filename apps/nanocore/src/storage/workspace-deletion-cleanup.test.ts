// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readCoreWorkspaceRegistryOffMain } from '../storage-operations/workspace.js';
import { removeWorkspaceBackup } from '../workspace/backup-removal.js';
import {
  archiveWorkspaceOffMain,
  deleteWorkspaceOffMain,
  recoverWorkspaceLifecyclesOffMain,
} from '../workspace-lifecycle-service.js';
import { createWorkspaceOffMain } from '../workspace-provisioning.js';
import { shutdownAllCoreStorageClients } from './core-write-entry.js';
import { openCoreDb } from './db.js';
import { fileWorkerRemoveDeletedWorkspace } from './file-worker-client.js';
import type { FileWorkerDeletedWorkspace } from './file-worker-protocol.js';
import { ensureLayout, workspaceGenerationPath, workspaceLiveDir } from './fs-layout.js';
import { applyScopedMigrations } from './migrate.js';

vi.mock('./file-worker-client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./file-worker-client.js')>();
  return {
    ...actual,
    fileWorkerRemoveDeletedWorkspace: vi.fn(actual.fileWorkerRemoveDeletedWorkspace),
  };
});

const caller = {
  kind: 'user' as const,
  userId: 'usr_00000000-0000-7000-8000-000000000001',
  isDeploymentAdministrator: true,
};
let dataRoot: string;
let place: string;
let database: string;
let victim: Extract<FileWorkerDeletedWorkspace, { edge: 'W8' }>;
let requestDeletion: () => ReturnType<typeof deleteWorkspaceOffMain>;

/** A Workspace that Core deleted, with everything still at its place. */
beforeEach(async () => {
  dataRoot = mkdtempSync(join(tmpdir(), 'openkit-deleted-'));
  ensureLayout(dataRoot);
  const core = openCoreDb(dataRoot);
  try {
    applyScopedMigrations({ scope: 'core', sqlite: core.sqlite, dataRoot });
    core.sqlite
      .prepare(
        `INSERT INTO users (id,display_name,email,email_verified,kind,status,created_at,updated_at) VALUES (?, 'Owner','owner@example.invalid',1,'human','active',1734825600000,1734825600000)`
      )
      .run(caller.userId);
  } finally {
    core.sqlite.close();
  }
  const { id: workspaceId } = await createWorkspaceOffMain(dataRoot, {
    name: 'Deleted',
    requestId: randomUUID(),
    caller,
  });
  place = workspaceLiveDir(dataRoot, workspaceId);
  database = workspaceGenerationPath(place, workspaceId, 1);
  mkdirSync(join(place, 'files', 'notes'), { recursive: true });
  writeFileSync(join(place, 'files', 'plan.txt'), 'Plan');
  writeFileSync(join(place, 'files', 'notes', 'today.txt'), 'Notes');
  await archiveWorkspaceOffMain(dataRoot, {
    requestId: randomUUID(),
    caller,
    workspaceId,
    modelRole: null,
  });
  const registry = await readCoreWorkspaceRegistryOffMain(dataRoot, {
    kind: 'registry',
    workspaceId,
  });
  const revision = registry.kind === 'registry' ? registry.record!.registryRevision : 0;
  const cleanup = vi
    .mocked(fileWorkerRemoveDeletedWorkspace)
    .mockRejectedValueOnce(new Error('Interrupted.'));
  const deletion = {
    caller,
    workspaceId,
    expectedRegistryRevision: revision,
    confirmation: `permanently-delete-workspace:${workspaceId}:${revision}`,
    requestId: randomUUID(),
  };
  requestDeletion = () => deleteWorkspaceOffMain(dataRoot, deletion);
  expect((await requestDeletion()).phase).toBe('deleted');
  victim = cleanup.mock.lastCall![0] as typeof victim;
  expect(existsSync(database)).toBe(true);
});
afterEach(async () => {
  await shutdownAllCoreStorageClients();
  rmSync(dataRoot, { recursive: true, force: true });
});

const cleanUp = () => fileWorkerRemoveDeletedWorkspace(victim);

it.each<readonly [string, () => string]>([
  [
    'a file that the last copy does not have',
    () => {
      const path = join(place, 'files', 'later.txt');
      writeFileSync(path, 'Put here later');
      return path;
    },
  ],
  [
    'a file that holds other bytes than the last copy',
    () => {
      const path = join(place, 'files', 'plan.txt');
      writeFileSync(path, 'Changed later');
      return path;
    },
  ],
  [
    'a link',
    () => {
      const path = join(place, 'files', 'link');
      symlinkSync('/etc/hosts', path);
      return path;
    },
  ],
  [
    'another database',
    () => {
      const path = workspaceGenerationPath(place, victim.workspaceId, 2);
      writeFileSync(path, 'Another generation');
      return path;
    },
  ],
])('removes nothing while the place holds %s', async (_what, put) => {
  // A-STO-101
  const path = put();
  await expect(cleanUp()).rejects.toMatchObject({ code: 'recovery_required' });
  expect(existsSync(database)).toBe(true);
  expect(existsSync(join(place, 'files', 'notes', 'today.txt'))).toBe(true);

  rmSync(path);
  await recoverWorkspaceLifecyclesOffMain(dataRoot);
  expect(existsSync(place)).toBe(false);
});

it('removes nothing without the database, which goes last', async () => {
  // A-STO-101
  rmSync(database);
  await expect(cleanUp()).rejects.toMatchObject({ code: 'recovery_required' });
  expect(readFileSync(join(place, 'files', 'plan.txt'), 'utf8')).toBe('Plan');
});

it.each<readonly [string, () => string]>([
  [
    'last copy',
    () =>
      join(
        ...[dataRoot, 'server', 'backups', 'workspaces', victim.workspaceId],
        ...[victim.finalBackupId, 'files', 'plan.txt']
      ),
  ],
  [
    'closure',
    () =>
      join(
        ...[dataRoot, 'server', 'exports', 'workspace-closures', victim.workspaceId],
        ...[victim.closureId, 'records', 'evidence-manifests.jsonl']
      ),
  ],
])('removes nothing while the %s misses a file', async (_what, locate) => {
  // A-STO-120
  const path = locate();
  renameSync(path, `${dataRoot}/aside`);
  await expect(cleanUp()).rejects.toThrow();
  expect(readFileSync(join(place, 'files', 'plan.txt'), 'utf8')).toBe('Plan');
  expect(existsSync(database)).toBe(true);

  renameSync(`${dataRoot}/aside`, path);
  expect(await cleanUp()).toEqual({ removed: true });
  expect(existsSync(place)).toBe(false);
});

it('keeps its last copy from an administrator until nothing of the Workspace is left', async () => {
  // A-STO-101
  const { workspaceId, finalBackupId: backupId } = victim;
  const confirmation = `permanently-remove-workspace-backup:${backupId}`;
  const removeLastCopy = () =>
    removeWorkspaceBackup(dataRoot, {
      ...{ caller, workspaceId, backupId, confirmation },
      requestId: randomUUID(),
    });
  await expect(removeLastCopy()).rejects.toMatchObject({ code: 'recovery_required' });

  // So the clean-up can still compare the files with it.
  expect(await requestDeletion()).toMatchObject({
    phase: 'cleaned',
    remainingBackupIds: [backupId],
  });
  expect((await removeLastCopy()).disposition).toBe('removed');
  expect((await requestDeletion()).remainingBackupIds).toEqual([]);
});

it('finishes a removal that a crash interrupted', async () => {
  rmSync(join(place, 'files'), { recursive: true });
  expect(await cleanUp()).toEqual({ removed: true });
  expect(existsSync(place)).toBe(false);

  // Only the empty directories were left.
  mkdirSync(join(place, 'db'), { recursive: true });
  expect(await cleanUp()).toEqual({ removed: true });
  expect(existsSync(place)).toBe(false);
  expect(await cleanUp()).toEqual({ removed: false });
});

/** Puts a database at the name of the one of the deleted Workspace. It says to which Workspace it belongs. */
function putDatabaseOf(workspaceId: string | null): void {
  mkdirSync(join(place, 'db'), { recursive: true });
  const stranger = new Database(database);
  stranger.pragma('journal_mode = WAL');
  if (workspaceId === null) stranger.exec(`CREATE TABLE kept (id TEXT)`);
  else {
    stranger.exec(`CREATE TABLE control_workspaces (id TEXT)`);
    stranger.prepare(`INSERT INTO control_workspaces VALUES (?)`).run(workspaceId);
  }
  stranger.close();
}

it.each([
  ['another Workspace', 'ws_00000000-0000-7000-8000-000000000009'],
  ['another program', null],
])(
  'keeps the database of %s, also when no record says that the Workspace is gone',
  async (_whose, owner) => {
    // A-STO-101. A Core of before this record leaves none, and so does a crash after the removal.
    await cleanUp();
    putDatabaseOf(owner);
    const bytes = readFileSync(database);
    await recoverWorkspaceLifecyclesOffMain(dataRoot);
    expect(readFileSync(database)).toEqual(bytes);

    rmSync(place, { recursive: true });
    expect((await requestDeletion()).phase).toBe('cleaned');
  }
);

it('keeps what somebody puts at the place after the Workspace is gone', async () => {
  // A-STO-101
  await cleanUp();
  expect(existsSync(place)).toBe(false);
  // Core stopped before it could record that. It does so when it starts again.
  await recoverWorkspaceLifecyclesOffMain(dataRoot);

  putDatabaseOf(victim.workspaceId);
  const bytes = readFileSync(database);
  await recoverWorkspaceLifecyclesOffMain(dataRoot);
  expect(readFileSync(database)).toEqual(bytes);
  expect((await requestDeletion()).phase).toBe('deleted');
  expect(readFileSync(database)).toEqual(bytes);

  rmSync(place, { recursive: true });
  expect((await requestDeletion()).phase).toBe('cleaned');
});
