import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  truncateSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, expect, it } from 'vitest';
import { listWorkspaceAuditEvents, recordWorkspaceAuditEvent } from '../audit-events.js';
import { isScopeAdmitted } from '../bootstrap/readiness.js';
import { markItemsSeen, readSeenItemIds } from '../runtime/thread-read-receipts.js';
import { prepareDatabases } from './boot-preparation.js';
import { getCoreStorageClient, shutdownAllCoreStorageClients } from './core-write-entry.js';
import { coreDbPath, userDbPath, workspaceGenerationPath } from './fs-layout.js';
import { applyNativeScopeMigrations } from './migrate.js';
import { CORE_CALLER } from './storage-caller.js';
import { workspaceTarget } from './workspace-target.js';

const roots: string[] = [];

afterEach(async () => {
  await shutdownAllCoreStorageClients();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function deployment() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-held-'));
  roots.push(dataRoot);
  await prepareDatabases(dataRoot, { freshInitialization: true });
  const inCore = (change: (core: Database.Database) => void) => {
    const core = new Database(coreDbPath(dataRoot));
    core.pragma('foreign_keys = OFF');
    change(core);
    core.close();
  };
  return {
    dataRoot,
    addPerson: () => {
      const id = allocateEntityId('usr');
      inCore((core) =>
        core
          .prepare('INSERT INTO users (id, display_name, email) VALUES (?, ?, ?)')
          .run(id, 'Person', `${id}@example.invalid`)
      );
      return id;
    },
    addWorkspace: () => {
      const id = allocateEntityId('ws');
      const path = workspaceGenerationPath(join(dataRoot, 'workspaces', id), id, 1);
      mkdirSync(dirname(path), { recursive: true });
      const workspace = new Database(path);
      applyNativeScopeMigrations(workspace, 'workspace');
      workspace.close();
      inCore((core) =>
        core
          .prepare(
            `INSERT INTO workspace_registry
               (workspace_id, owner_user_id, status, lifecycle_state, active_db_generation, revision, created_at, updated_at)
             VALUES (?, 'usr_owner', 'active', 'active', 1, 1, '2026-12-22T00:00:00.000Z', '2026-12-22T00:00:00.000Z')`
          )
          .run(id)
      );
      return { id, path };
    },
    restart: async () => {
      await shutdownAllCoreStorageClients();
      await prepareDatabases(dataRoot, { freshInitialization: false });
    },
  };
}

/** Overwrites the first page of one table; the file still opens and its other tables still work. */
function damage(path: string, table: string): void {
  const database = new Database(path);
  const page = database
    .prepare('SELECT rootpage FROM sqlite_master WHERE name = ?')
    .pluck()
    .get(table) as number;
  const size = database.pragma('page_size', { simple: true }) as number;
  database.close();
  const file = openSync(path, 'r+');
  writeSync(file, Buffer.alloc(size, 0x5a), 0, size, (page - 1) * size);
  closeSync(file);
}

const probe = { action: 'probe', outcome: 'succeeded', summary: 'Probe.' } as const;

it('refuses every use of a damaged Workspace and keeps its bytes, while another one works', async () => {
  const { dataRoot, addWorkspace, restart } = await deployment();
  const damaged = addWorkspace();
  const healthy = addWorkspace();
  damage(damaged.path, 'evidence_bundles');
  const before = readFileSync(damaged.path);
  await restart();

  const held = { code: 'recovery_required', status: 409 };
  await expect(
    recordWorkspaceAuditEvent(dataRoot, { ...probe, workspaceId: damaged.id })
  ).rejects.toMatchObject(held);
  await expect(listWorkspaceAuditEvents(dataRoot, damaged.id, CORE_CALLER)).rejects.toMatchObject(
    held
  );
  const direct = await workspaceTarget(dataRoot, damaged.id);
  await expect(getCoreStorageClient(dataRoot).openDb(direct)).rejects.toMatchObject(held);
  await recordWorkspaceAuditEvent(dataRoot, { ...probe, workspaceId: healthy.id });
  expect(await listWorkspaceAuditEvents(dataRoot, healthy.id, CORE_CALLER)).toHaveLength(1);

  await shutdownAllCoreStorageClients();
  expect(readFileSync(damaged.path).equals(before)).toBe(true);
});

const reader = (userId: string) => ({
  caller: { kind: 'user' as const, userId, isDeploymentAdministrator: false },
  workspaceId: allocateEntityId('ws'),
  threadId: allocateEntityId('th'),
  itemIds: [randomUUID()],
});

it.each([
  ['emptied', (path: string) => truncateSync(path, 0)],
  ['removed', (path: string) => renameSync(path, `${path}.moved`)],
  ['damaged', (path: string) => damage(path, 'thread_read_receipts')],
])('never replaces the %s database of a person, while another person works', async (loss, lose) => {
  const { dataRoot, addPerson, restart } = await deployment();
  const [affected, other] = [addPerson(), addPerson()];
  // The first use creates the database of a person who has none.
  const seen = reader(affected);
  await markItemsSeen(dataRoot, seen.caller, seen);
  expect(await readSeenItemIds(dataRoot, seen.caller, seen)).toEqual(seen.itemIds);
  await shutdownAllCoreStorageClients();

  const path = userDbPath(dataRoot, affected);
  lose(path);
  const before = existsSync(path) ? readFileSync(path) : null;
  // Without a restart the worker itself refuses a lost file.
  if (loss !== 'damaged')
    await expect(readSeenItemIds(dataRoot, seen.caller, seen)).rejects.toMatchObject({
      code: 'not-open',
    });
  await restart();
  expect(isScopeAdmitted(dataRoot, 'user', affected)).toBe(false);
  await expect(markItemsSeen(dataRoot, seen.caller, seen)).rejects.toMatchObject({
    code: 'recovery_required',
  });
  const unaffected = reader(other);
  await markItemsSeen(dataRoot, unaffected.caller, unaffected);
  expect(await readSeenItemIds(dataRoot, unaffected.caller, unaffected)).toEqual(
    unaffected.itemIds
  );

  await shutdownAllCoreStorageClients();
  expect(existsSync(path) ? readFileSync(path) : null).toEqual(before);
});

it('refuses to write to a database that was emptied while it was in use', async () => {
  // A-STO-18, A-FLT-64
  const { dataRoot, addPerson } = await deployment();
  const seen = reader(addPerson());
  await markItemsSeen(dataRoot, seen.caller, seen);
  truncateSync(userDbPath(dataRoot, seen.caller.userId), 0);
  const later = { ...seen, itemIds: [randomUUID()] };
  await expect(markItemsSeen(dataRoot, seen.caller, later)).rejects.toMatchObject({
    code: 'not-open',
    commit: 'not-committed',
  });
  // The stop closes every other database and reports the one that it could not close cleanly.
  await expect(shutdownAllCoreStorageClients()).rejects.toMatchObject({
    name: 'ControlStoreWorkerError',
  });
});
