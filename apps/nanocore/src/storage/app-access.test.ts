import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { MessageChannel } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createStorageFixture, type StorageFixture } from '../test-support/storage-fixture.js';
import { changeTables } from './control-store.js';
import {
  ANSWERS_NO_RECORD,
  createStorageOperationRegistry,
  defineOwnerStorageOperations,
  type StorageReadContext,
} from './core-write-operation-table.js';
import { applyNativeScopeMigrations } from './migrate.js';
import { authorizeWorkspaceCaller, type StorageCaller } from './storage-caller.js';
import { type StorageWorkerReply, wireStorageWorker } from './storage-worker.js';
import { lightAppTarget } from './workspace-target.js';

const MEMBER = 'usr_00000000-0000-7000-8000-000000000001';
const APP = '0190a000-0000-7000-8000-000000000001';

interface Probe {
  readonly workspaceId: string;
  readonly caller: StorageCaller;
}
const probe = {
  families: ['app'] as const,
  validateInput: (payload: unknown) => payload as Probe,
  bindSubject: ({ workspaceId }: Probe) => `app:${workspaceId}:${APP}`,
  authorize: (ctx: StorageReadContext, { workspaceId, caller }: Probe) =>
    authorizeWorkspaceCaller(ctx, workspaceId, caller),
  validateOutput: (value: unknown) => value,
};
const registry = createStorageOperationRegistry([
  defineOwnerStorageOperations('LightApps', {
    read: { ...probe, kind: 'read', op: 'probe.app.read', handler: () => 'read' },
    write: {
      ...probe,
      kind: 'write',
      op: 'probe.app.write',
      receipt: { mode: 'none' },
      answer: ANSWERS_NO_RECORD,
      handler: () => 'written',
    },
    change: {
      ...probe,
      kind: 'write',
      op: 'probe.app.change',
      changesTables: true,
      receipt: { mode: 'none' },
      answer: ANSWERS_NO_RECORD,
      validateInput: (payload: unknown) => payload as Probe & { readonly fail: boolean },
      handler: (ctx, { fail }) => {
        changeTables(ctx.tx, ['CREATE TABLE notes (id TEXT PRIMARY KEY, body TEXT)']);
        ctx.tx.run(`INSERT INTO notes VALUES ('1', 'kept')`);
        changeTables(ctx.tx, [
          'CREATE TABLE notes_next (id TEXT PRIMARY KEY)',
          'DROP TABLE notes',
          'ALTER TABLE notes_next RENAME TO notes',
        ]);
        if (fail) throw new Error('Stopped in the middle.');
        return 'changed';
      },
    },
    undeclared: {
      ...probe,
      kind: 'write',
      op: 'probe.app.undeclared',
      receipt: { mode: 'none' },
      answer: ANSWERS_NO_RECORD,
      handler: (ctx) => changeTables(ctx.tx, ['CREATE TABLE notes (id TEXT)']),
    },
  }),
]);

let fixture: StorageFixture;
let channel: MessageChannel;

beforeEach(() => {
  fixture = createStorageFixture([MEMBER]);
  const { dbPath } = lightAppTarget(fixture.dataRoot, fixture.workspaceId, APP);
  mkdirSync(dirname(dbPath), { recursive: true });
  const app = new Database(dbPath);
  applyNativeScopeMigrations(app, 'app');
  app.close();
  channel = new MessageChannel();
  wireStorageWorker(channel.port2, registry, { dataRoot: fixture.dataRoot });
});
afterEach(async () => {
  channel.port1.close();
  await new Promise((resolve) => channel.port2.once('close', resolve));
  await fixture.close();
});

async function run(
  op: 'read' | 'write' | 'change' | 'undeclared',
  userId = MEMBER,
  extra: object = {}
): Promise<unknown> {
  const { workspaceId } = fixture;
  const reply = await new Promise<StorageWorkerReply>((resolve) => {
    channel.port1.once('message', resolve);
    channel.port1.postMessage({
      id: 1,
      kind: op === 'read' ? 'read' : 'write',
      ...lightAppTarget(fixture.dataRoot, workspaceId, APP),
      op: `probe.app.${op}`,
      payload: {
        ...extra,
        workspaceId,
        caller: { kind: 'user', userId, isDeploymentAdministrator: false },
      },
    });
  });
  return reply.ok ? reply.value : (reply.error as { readonly code: string }).code;
}

it('admits only current members of the Workspace to its app', async () => {
  expect(await run('read')).toBe('read');
  expect(await run('write')).toBe('written');
  expect(await run('read', 'usr_00000000-0000-7000-8000-000000000009')).toBe(
    'workspace_access_denied'
  );
  fixture.workspace.exec(
    `UPDATE workspace_members SET status = 'removed', removed_at = updated_at`
  );
  expect(await run('read')).toBe('workspace_access_denied');
  expect(await run('write')).toBe('workspace_access_denied');
});

it('gives the app of an archived Workspace for reading only, and that of a deleted one not at all', async () => {
  const change = (state: string) =>
    fixture.core.prepare('UPDATE workspace_registry SET lifecycle_state = ?').run(state);
  expect(await run('write')).toBe('written');
  change('archived');
  expect(await run('read')).toBe('read');
  expect(await run('write')).toBe('precondition');
  change('deleted');
  expect(await run('read')).toBe('precondition');
});

it('changes the tables of an app completely or not at all, and only for a write that declares it', async () => {
  const tables = () => {
    const app = new Database(lightAppTarget(fixture.dataRoot, fixture.workspaceId, APP).dbPath);
    try {
      return app.prepare(`SELECT name FROM sqlite_master WHERE name LIKE 'notes%'`).pluck().all();
    } finally {
      app.close();
    }
  };
  expect(await run('undeclared')).toBe('invalid-request');
  expect(await run('change', MEMBER, { fail: true })).toBe('sql-failed');
  expect(tables()).toEqual([]);
  expect(await run('change', MEMBER, { fail: false })).toBe('changed');
  expect(tables()).toEqual(['notes']);
});
