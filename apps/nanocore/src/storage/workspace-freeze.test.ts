import { copyFileSync, existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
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

it.each([
  ['of a restore, with the earlier generation still selected', "SET lifecycle_state = 'restoring'"],
  [
    'of a restore into a new Workspace, with no generation yet',
    "SET lifecycle_state = 'restoring', active_db_generation = NULL",
  ],
])(
  'A-STO-21: closes a cold Workspace and its app clean in the state %s',
  async (_state, change) => {
    const path = appWithWal();
    const base = workspace().dbPath;
    const live = new Database(base);
    live.exec('CREATE TABLE kept (id TEXT)');
    for (const suffix of ['', '-wal']) copyFileSync(`${base}${suffix}`, `${base}.copy${suffix}`);
    live.close();
    for (const suffix of ['', '-wal']) renameSync(`${base}.copy${suffix}`, `${base}${suffix}`);
    fixture.core.exec(`UPDATE workspace_registry ${change}`);
    await client.withWorkspaceFreeze(fixture.workspaceId, async () => {
      for (const file of [base, path]) {
        expect(existsSync(`${file}-wal`)).toBe(false);
        const closed = new Database(file, { readonly: true });
        expect(
          closed.prepare(`SELECT 1 FROM sqlite_master WHERE name = 'kept'`).get()
        ).toBeDefined();
        closed.close();
      }
    });
  }
);

it('refuses to start when a cold database cannot be closed clean, and lets the others go on', async () => {
  const path = appWithWal();
  writeFileSync(path, 'not a database, and long enough to have content');
  // Without this, the log would restore the pages that are damaged now.
  writeFileSync(`${path}-wal`, '');
  let ran = false;
  await expect(
    client.withWorkspaceFreeze(fixture.workspaceId, async () => {
      ran = true;
    })
  ).rejects.toMatchObject({ commit: 'not-committed' });
  expect(ran).toBe(false);
  expect(await read(workspace())).toEqual([]);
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

it('lets a change that no person can repeat wait for the end of a freeze', async () => {
  const order: string[] = [];
  const change = (name: string, signal?: AbortSignal) =>
    client.inWorkspace(fixture.workspaceId, async () => order.push(name), { signal });
  let changes: Promise<unknown>[] = [];
  const stop = new AbortController();
  await client.withWorkspaceFreeze(fixture.workspaceId, async () => {
    changes = [change('changed'), change('stopped', stop.signal).catch(() => order.push('left'))];
    await delay(30);
    stop.abort();
    await changes[1];
    order.push('frozen');
  });
  await Promise.all(changes);
  expect(order).toEqual(['left', 'frozen', 'changed']);
});

it('A-STO-34: a copy of the deployment waits for every writer of files, and lets no new one begin', async () => {
  const order: string[] = [];
  let finish = () => {};
  const mayFinish = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const leave = client.enterWorkspace(fixture.workspaceId);
  const change = client.asFileWriter(async () => {
    await mayFinish;
    // Work that the copy waits for goes on: it enters a Workspace and starts work that outlasts it.
    client.enterWorkspace(fixture.workspaceId)();
    void client.asFileWriter(async () => {
      await delay(50);
      order.push('its last part ended');
    });
    order.push('change ended');
  });
  const copy = client.withoutFileWriters(async () => {
    order.push('copied');
    await read(workspace());
  });
  expect(() => client.enterWorkspace(fixture.workspaceId)).toThrow('temporarily frozen');
  const next = client.asFileWriter(async () => {
    order.push('next change');
  });
  // The writers inside can still finish their work in the database.
  expect(await read(workspace())).toEqual([]);
  finish();
  await change;
  leave();
  await Promise.all([copy, next]);
  expect(order).toEqual(['change ended', 'its last part ended', 'copied', 'next change']);
  client.enterWorkspace(fixture.workspaceId)();
});

it('A-STO-34: a change that begins at the same moment as a copy ends before the copy or begins after it', async () => {
  for (let ticks = 0; ticks < 8; ticks += 1) {
    let writing = 0;
    const change = client.asFileWriter(async () => {
      writing += 1;
      await delay(20);
      writing -= 1;
    });
    for (let tick = 0; tick < ticks; tick += 1) await Promise.resolve();
    const seen = await client.withoutFileWriters(async () => {
      const before = writing;
      await delay(5);
      return [before, writing];
    });
    expect(seen, `${ticks}`).toEqual([0, 0]);
    await change;
  }
  // Two copies that overlap: the waiting change must not begin between their ends.
  let isCopied = false;
  const first = client.withoutFileWriters(() => delay(20));
  const waiting = client.asFileWriter(async () => isCopied);
  const second = client.withoutFileWriters(async () => {
    await delay(60);
    isCopied = true;
  });
  await Promise.all([first, second]);
  expect(await waiting).toBe(true);
});

it('lets nested work join only the freeze that is still held for the same Workspace', async () => {
  const id = fixture.workspaceId;
  const ended = await client.withWorkspaceFreeze(id, async (freeze) => {
    expect(await client.withWorkspaceFreeze(id, async () => 'joined', { within: freeze })).toBe(
      'joined'
    );
    await expect(
      client.withWorkspaceFreeze(id, async () => 'never', { within: { workspaceId: id } })
    ).rejects.toThrow('does not cover');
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
  const { reader, lose, read: readOwner, decide } = ownDecisions();
  expect(await readOwner()).toBe(true);
  let calls: Promise<unknown>[] = [];
  await reader.withWorkspaceFreeze(fixture.workspaceId, async () => {
    calls = [readOwner()];
    expect(await stillWaits(calls[0]!)).toBe(true);
    lose();
    calls.push(readOwner());
    // The new worker knows that this freeze was complete.
    expect(await decide()).toMatchObject({ value: 'decided' });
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

  // A freeze that fails gives no such proof, neither to work that already waits behind it.
  const path = appWithWal();
  writeFileSync(path, 'damaged');
  writeFileSync(`${path}-wal`, '');
  const failed = reader.withWorkspaceFreeze(fixture.workspaceId, async () => 'never');
  const decisions = Promise.allSettled([
    decide(),
    new Promise((ok) => setTimeout(ok, 1)).then(decide),
  ]);
  await expect(failed).rejects.toMatchObject({ commit: 'not-committed' });
  for (const decision of await decisions)
    expect(decision).toMatchObject({ status: 'rejected', reason: { code: 'precondition' } });
  fixture.core.close();
  await reader.shutdown();
});
