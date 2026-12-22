import { copyFileSync, existsSync, mkdirSync, renameSync } from 'node:fs';
import { dirname } from 'node:path';
import { MessageChannel, type MessagePort, type Worker } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { auditStorageOperations } from '../audit-events.js';
import { createStorageFixture, type StorageFixture } from '../test-support/storage-fixture.js';
import { CoreStorageClient, type StorageDbTarget } from './core-write-entry.js';
import {
  ANSWERS_NO_RECORD,
  createStorageOperationRegistry,
  defineOwnerStorageOperations,
} from './core-write-operation-table.js';
import { lightAppDbPath } from './fs-layout.js';
import { applyNativeScopeMigrations } from './migrate.js';
import { CORE_CALLER } from './storage-caller.js';
import { wireStorageWorker } from './storage-worker.js';
import { coreTarget, lightAppTarget, workspaceGenerationTarget } from './workspace-target.js';

const MEMBER = 'usr_00000000-0000-7000-8000-000000000001';
const APP = '0190a000-0000-7000-8000-000000000001';

let fixture: StorageFixture;
let client: CoreStorageClient;

beforeEach(() => {
  fixture = createStorageFixture([MEMBER]);
  // Another open connection would keep the WAL of the Workspace.
  fixture.workspace.close();
  client = new CoreStorageClient(fixture.dataRoot);
});
afterEach(async () => {
  fixture.core.close();
  await client.shutdown();
  await fixture.close();
});

const workspace = (generation = 1) =>
  workspaceGenerationTarget(fixture.dataRoot, fixture.workspaceId, generation);

/** Reads through the real worker; `[]` is the answer of a database without audit events. */
const read = (target: StorageDbTarget<'workspace' | 'app'>) =>
  client.read(target, auditStorageOperations.ops.list, {
    dbKey: target.dbKey,
    caller: CORE_CALLER,
  });
const app = (generation = 1) => lightAppTarget(fixture.dataRoot, workspace(generation), APP);

/** Creates the app and leaves committed content in its WAL, as a killed process does. */
function appWithWal(): string {
  const path = lightAppDbPath(fixture.dataRoot, fixture.workspaceId, APP);
  mkdirSync(dirname(path), { recursive: true });
  const live = new Database(path);
  live.pragma('journal_mode = WAL');
  applyNativeScopeMigrations(live, 'app');
  live.exec('CREATE TABLE kept (id TEXT)');
  for (const suffix of ['', '-wal']) copyFileSync(`${path}${suffix}`, `${path}.copy${suffix}`);
  live.close();
  for (const suffix of ['', '-wal']) renameSync(`${path}.copy${suffix}`, `${path}${suffix}`);
  return path;
}

/** Tells whether a call still waits after every call before it had time to answer. */
const stillWaits = (call: Promise<unknown>) =>
  Promise.race([
    call.then(
      () => false,
      () => false
    ),
    new Promise((resolve) => setTimeout(() => resolve(true), 100)),
  ]);

it('A-STO-15: closes the Workspace and its apps clean, also a cold one, and lets their callers wait', async () => {
  const path = appWithWal();
  await read(workspace());
  let calls: Promise<unknown>[] = [];
  await client.withWorkspaceFreeze(fixture.workspaceId, async () => {
    expect(existsSync(`${path}-wal`)).toBe(false);
    const closed = new Database(path, { readonly: true });
    expect(
      closed.prepare(`SELECT name FROM sqlite_master WHERE name = 'kept'`).get()
    ).toBeDefined();
    closed.close();
    calls = [read(workspace()), read(app())];
    for (const call of calls) expect(await stillWaits(call)).toBe(true);
  });
  expect(await Promise.all(calls)).toEqual([[], []]);
});

it('A-STO-18: refuses waiting work of the old generation after a restore, for an app as well', async () => {
  appWithWal();
  copyFileSync(workspace(1).dbPath, workspace(2).dbPath);
  let calls: Promise<unknown>[] = [];
  await expect(
    client.withWorkspaceFreeze(fixture.workspaceId, async () => {
      calls = [read(workspace()), read(app())].map((call) => call.catch((error) => error));
      fixture.core.prepare('UPDATE workspace_registry SET active_db_generation = 2').run();
      throw new Error('The reply of the restore got lost.');
    })
  ).rejects.toThrow('The reply of the restore got lost.');
  for (const call of calls) expect(await call).toMatchObject({ code: 'precondition' });
  expect(await read(app(2))).toEqual([]);
});

it('waits for a writer of files inside, and admits no new one', async () => {
  const leave = client.enterWorkspace(fixture.workspaceId);
  const order: string[] = [];
  const freeze = client.withWorkspaceFreeze(fixture.workspaceId, async () => {
    order.push('frozen');
    expect(() => client.enterWorkspace(fixture.workspaceId)).toThrow('temporarily frozen');
  });
  expect(() => client.enterWorkspace(fixture.workspaceId)).toThrow('temporarily frozen');
  // The writer inside can still finish its work in the database.
  expect(await read(workspace())).toEqual([]);
  order.push('written');
  leave();
  await freeze;
  expect(order).toEqual(['written', 'frozen']);

  const stuck = client.enterWorkspace(fixture.workspaceId);
  await expect(
    client.withWorkspaceFreeze(fixture.workspaceId, async () => 'never', { timeoutMs: 50 })
  ).rejects.toMatchObject({ code: 'busy', commit: 'not-committed' });
  stuck();
  client.enterWorkspace(fixture.workspaceId)();
});

it('lets nested work join only the freeze that is still held for the same Workspace', async () => {
  const id = fixture.workspaceId;
  const ended = await client.withWorkspaceFreeze(id, async (freeze) => {
    expect(await client.withWorkspaceFreeze(id, async () => 'joined', { within: freeze })).toBe(
      'joined'
    );
    await expect(
      client.withWorkspaceFreeze('ws_other', async () => 'never', { within: freeze })
    ).rejects.toThrow('does not cover');
    return freeze;
  });
  await expect(
    client.withWorkspaceFreeze(id, async () => 'never', { within: ended })
  ).rejects.toThrow('does not cover');
});

/** A worker on this thread with Core operations about the Workspace, and a way to lose it. */
function ownDecisions() {
  const registry = createStorageOperationRegistry([
    defineOwnerStorageOperations('Workspace', {
      read: {
        kind: 'read',
        op: 'probe.owner-read',
        families: ['core'],
        readsOwnerOf: () => ({ scope: 'workspace', workspaceId: fixture.workspaceId }),
        validateInput: () => null,
        bindSubject: () => 'core',
        authorize: () => ({ allowed: true, grant: null }),
        validateOutput: (value: unknown) => value as boolean,
        handler: (ctx) => ctx.ownerTx !== undefined,
      },
      decide: {
        kind: 'write',
        op: 'probe.decide',
        families: ['core'],
        whileFrozen: () => fixture.workspaceId,
        validateInput: () => null,
        bindSubject: () => 'core',
        authorize: () => ({ allowed: true, grant: null }),
        validateOutput: (value: unknown) => value as string,
        answer: ANSWERS_NO_RECORD,
        receipt: { mode: 'none' },
        handler: () => 'decided',
      },
    }),
  ]);
  const ports: MessagePort[] = [];
  const reader = new CoreStorageClient(fixture.dataRoot, () => {
    const { port1, port2 } = new MessageChannel();
    wireStorageWorker(port2, registry, { dataRoot: fixture.dataRoot });
    ports.push(port1);
    return Object.assign(port1, { terminate: async () => port1.close() }) as unknown as Worker;
  });
  const token = { kind: 'read', op: 'probe.owner-read', owner: 'Workspace', families: ['core'] };
  return {
    reader,
    lose: () => {
      ports.at(-1)!.close();
      ports.at(-1)!.emit('exit');
    },
    read: () => reader.read(coreTarget(fixture.dataRoot), token as never, null as never),
    decide: () =>
      reader.write(
        coreTarget(fixture.dataRoot),
        { ...token, kind: 'write', op: 'probe.decide' } as never,
        null as never
      ),
  };
}

it('keeps a Core operation waiting that reads the frozen Workspace, also when the worker was lost', async () => {
  const { reader, lose, read: readOwner } = ownDecisions();
  expect(await readOwner()).toBe(true);
  let calls: Promise<unknown>[] = [];
  await reader.withWorkspaceFreeze(fixture.workspaceId, async () => {
    calls = [readOwner()];
    expect(await stillWaits(calls[0]!)).toBe(true);
    lose();
    calls.push(readOwner());
    expect(await stillWaits(calls[1]!)).toBe(true);
  });
  expect(await Promise.all(calls)).toEqual([true, true]);
  fixture.core.close();
  await reader.shutdown();
});

it('lets a Core operation that decides about a frozen Workspace run only while it is frozen', async () => {
  const { reader, decide } = ownDecisions();
  await expect(decide()).rejects.toMatchObject({ code: 'precondition', commit: 'not-committed' });
  expect(await reader.withWorkspaceFreeze(fixture.workspaceId, decide)).toMatchObject({
    value: 'decided',
  });
  await expect(decide()).rejects.toMatchObject({ code: 'precondition' });
  fixture.core.close();
  await reader.shutdown();
});
