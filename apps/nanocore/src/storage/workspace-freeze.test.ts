import { copyFileSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { MessageChannel, type MessagePort, type Worker } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { auditStorageOperations, prepareAuditEvent } from '../audit-events.js';
import {
  declareShutdownRejection,
  finishDeclaredShutdown,
} from '../test-support/declared-shutdown.js';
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
import {
  addUserDatabase,
  createStorageFixture,
  type StorageFixture,
  seedFixtureUsers,
} from './test-support/storage-fixture.js';
import {
  coreTarget,
  lightAppTarget,
  userTarget,
  workspaceGenerationTarget,
} from './workspace-target.js';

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
  try {
    await finishDeclaredShutdown(fixture.dataRoot, [
      () => client.shutdown(),
      () => fixture.close(),
    ]);
  } finally {
    rmSync(fixture.dataRoot, { recursive: true, force: true });
  }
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
    await expect(client.shutdown()).rejects.toMatchObject({
      code: 'unavailable',
      commit: 'unknown',
    });
    declareShutdownRejection(fixture.dataRoot);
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
  await expect(client.shutdown()).rejects.toMatchObject({
    code: 'unavailable',
    commit: 'unknown',
  });
  declareShutdownRejection(fixture.dataRoot);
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
    await delay(10);
    expect(order).toEqual([]);
    stop.abort();
    await changes[1];
    order.push('frozen');
  });
  await Promise.all(changes);
  expect(order).toEqual(['left', 'frozen', 'changed']);
});

it('A-STO-34: a copy of the deployment waits for every writer of files, and lets no new one begin', async () => {
  const order: string[] = [];
  const mayFinish = Promise.withResolvers<void>();
  const nestedStarted = Promise.withResolvers<void>();
  const mayFinishNested = Promise.withResolvers<void>();
  const leave = client.enterWorkspace(fixture.workspaceId);
  const change = client.asFileWriter(async () => {
    await mayFinish.promise;
    // Work that the copy waits for goes on: it enters a Workspace and starts work that outlasts it.
    client.enterWorkspace(fixture.workspaceId)();
    void client.asFileWriter(async () => {
      nestedStarted.resolve();
      await mayFinishNested.promise;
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
  mayFinish.resolve();
  await change;
  leave();
  await nestedStarted.promise;
  await delay(10);
  expect(order).toEqual(['change ended']);
  mayFinishNested.resolve();
  await Promise.all([copy, next]);
  expect(order).toEqual(['change ended', 'its last part ended', 'copied', 'next change']);
  client.enterWorkspace(fixture.workspaceId)();
});

it('A-STO-34: a change that begins at the same moment as a copy ends before the copy or begins after it', async () => {
  for (let ticks = 0; ticks < 8; ticks += 1) {
    let writing = 0;
    const change = client.asFileWriter(async () => {
      writing += 1;
      await delay(5);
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
  const firstEntered = Promise.withResolvers<void>();
  const releaseFirst = Promise.withResolvers<void>();
  const secondEntered = Promise.withResolvers<void>();
  const releaseSecond = Promise.withResolvers<void>();
  const first = client.withoutFileWriters(async () => {
    firstEntered.resolve();
    await releaseFirst.promise;
  });
  await firstEntered.promise;
  const waiting = client.asFileWriter(async () => isCopied);
  const second = client.withoutFileWriters(async () => {
    secondEntered.resolve();
    await releaseSecond.promise;
    isCopied = true;
  });
  await secondEntered.promise;
  releaseFirst.resolve();
  await first;
  await delay(10);
  releaseSecond.resolve();
  await second;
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
      decideWithOwner: {
        kind: 'write',
        op: 'probe.decide-with-owner',
        families: ['core'],
        whileFrozen: () => fixture.workspaceId,
        readsOwnerOf: (input: { readonly ownerWorkspaceId?: string | undefined }) => ({
          scope: 'workspace',
          workspaceId: input.ownerWorkspaceId ?? fixture.workspaceId,
        }),
        validateInput: (payload: unknown) =>
          payload as {
            readonly ownerWorkspaceId?: string | undefined;
            readonly mode?: 'read' | 'refuse' | 'mutate-owner' | 'commit-core' | undefined;
          },
        bindSubject: () => 'core',
        authorize: () => ({ allowed: true, grant: null }),
        validateOutput: (value: unknown) => value as { readonly revision: number | null },
        answer: ANSWERS_NO_RECORD,
        receipt: { mode: 'none' },
        handler: (
          { tx, ownerTx },
          input: { readonly mode?: 'read' | 'refuse' | 'mutate-owner' | 'commit-core' | undefined }
        ) => {
          if (input.mode === 'mutate-owner') {
            ownerTx?.get('UPDATE control_workspaces SET revision = revision + 1 RETURNING 1');
          }
          const revision =
            ownerTx?.get<{ revision: number }>('SELECT revision FROM control_workspaces')
              ?.revision ?? null;
          if (input.mode === 'refuse') {
            throw new Error('refused-after-read');
          }
          if (input.mode === 'commit-core') {
            tx.run(`UPDATE users SET display_name = 'committed-in-freeze'`);
          }
          return { revision };
        },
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
    registry,
    lose: () => {
      ports.at(-1)!.close();
      ports.at(-1)!.emit('exit', 1);
    },
    read: () => reader.read(coreTarget(fixture.dataRoot), token as never, null as never),
    decide: () =>
      reader.write(
        coreTarget(fixture.dataRoot),
        { ...token, kind: 'write', op: 'probe.decide' } as never,
        null as never
      ),
    decideWithOwner: (
      input: {
        readonly ownerWorkspaceId?: string | undefined;
        readonly mode?: 'read' | 'refuse' | 'mutate-owner' | 'commit-core' | undefined;
      } = {}
    ) =>
      reader.write(
        coreTarget(fixture.dataRoot),
        { ...token, kind: 'write', op: 'probe.decide-with-owner' } as never,
        input as never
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
  await expect(reader.shutdown()).rejects.toMatchObject({
    code: 'unavailable',
    commit: 'unknown',
  });
  declareShutdownRejection(fixture.dataRoot);
});

it('Correction A4: lets a whileFrozen Core write read ONLY that exact held Workspace clean and refuses mutations, other Workspaces, and closing state', async () => {
  const { reader, registry, read: readOwner, decideWithOwner } = ownDecisions();
  const wsPath = workspace().dbPath;

  let ordinaryRead: Promise<unknown> | undefined;
  let crossRead: Promise<unknown> | undefined;
  await reader.withWorkspaceFreeze(fixture.workspaceId, async () => {
    // 1. A Core write with whileFrozen === readsOwnerOf reads the held Workspace and leaves NO -wal/-shm.
    const seen = await decideWithOwner({ mode: 'read' });
    expect((seen.value as { readonly revision: number }).revision).toBeGreaterThan(0);
    expect(existsSync(`${wsPath}-wal`)).toBe(false);
    expect(existsSync(`${wsPath}-shm`)).toBe(false);

    // 2. The held Workspace view is strictly read-only, and leaves NO -wal/-shm after refusal/error.
    await expect(decideWithOwner({ mode: 'mutate-owner' })).rejects.toMatchObject({
      commit: 'not-committed',
    });
    expect(existsSync(`${wsPath}-wal`)).toBe(false);
    expect(existsSync(`${wsPath}-shm`)).toBe(false);

    await expect(decideWithOwner({ mode: 'refuse' })).rejects.toMatchObject({
      commit: 'not-committed',
    });
    expect(existsSync(`${wsPath}-wal`)).toBe(false);
    expect(existsSync(`${wsPath}-shm`)).toBe(false);

    // 3. A Core read WITHOUT whileFrozen is STILL refused/held while frozen.
    ordinaryRead = readOwner();
    expect(await stillWaits(ordinaryRead)).toBe(true);

    // 4. A whileFrozen write naming a DIFFERENT held Workspace in readsOwnerOf is still refused with 'frozen'.
    const secondWsId = 'ws_00000000-0000-7000-8000-000000000099';
    await reader.withWorkspaceFreeze(secondWsId, async () => {
      crossRead = decideWithOwner({ ownerWorkspaceId: secondWsId });
      expect(await stillWaits(crossRead)).toBe(true);
    });
    expect(await crossRead).toMatchObject({ value: { revision: null } });
  });
  expect(await ordinaryRead).toBe(true);
  await reader.closeDb(`workspace:${fixture.workspaceId}`);
  expect(existsSync(`${wsPath}-wal`)).toBe(false);

  // 5. While the freeze is in state 'closing' (not yet 'held'), the worker refuses before opening.
  const closingChannel = new MessageChannel();
  wireStorageWorker(closingChannel.port2, registry, { dataRoot: fixture.dataRoot });
  const sendDirect = (msg: Record<string, unknown>) =>
    new Promise<Record<string, unknown>>((resolve) => {
      closingChannel.port1.once('message', resolve);
      closingChannel.port1.postMessage(msg);
    });
  try {
    const closeReply = await sendDirect({
      id: 1,
      kind: 'freeze',
      workspaceId: fixture.workspaceId,
      step: 'close',
    });
    expect(closeReply.ok).toBe(true);
    const duringClosing = await sendDirect({
      id: 2,
      kind: 'write',
      ...coreTarget(fixture.dataRoot),
      op: 'probe.decide-with-owner',
      payload: { mode: 'read' },
    });
    expect(duringClosing).toMatchObject({
      ok: false,
      error: { code: 'precondition', commit: 'not-committed' },
    });
    expect(existsSync(`${wsPath}-wal`)).toBe(false);
  } finally {
    closingChannel.port1.close();
    await new Promise((resolve) => closingChannel.port2.once('close', resolve));
  }

  fixture.core.close();
  await expect(reader.shutdown()).rejects.toMatchObject({
    code: 'unavailable',
    commit: 'unknown',
  });
  declareShutdownRejection(fixture.dataRoot);
});

it('Correction A4: yields undefined ownerTx when the held Workspace has no active generation', async () => {
  const { reader, decideWithOwner } = ownDecisions();
  fixture.core
    .prepare('UPDATE workspace_registry SET active_db_generation = NULL WHERE workspace_id = ?')
    .run(fixture.workspaceId);
  await reader.withWorkspaceFreeze(fixture.workspaceId, async () => {
    expect(await decideWithOwner({ mode: 'read' })).toMatchObject({ value: { revision: null } });
  });
  fixture.core.close();
  await reader.shutdown();
});

it('Correction A4: never reports not-committed if clean close of the held Workspace fails after Core committed', async () => {
  const { reader, decideWithOwner } = ownDecisions();
  const wsPath = workspace().dbPath;
  seedFixtureUsers(fixture);
  await reader.withWorkspaceFreeze(fixture.workspaceId, async () => {
    const pinnedReader = new Database(wsPath);
    pinnedReader.pragma('journal_mode = WAL');
    pinnedReader.exec('BEGIN');
    pinnedReader.prepare('SELECT revision FROM control_workspaces').get();
    try {
      await expect(decideWithOwner({ mode: 'commit-core' })).rejects.toMatchObject({
        commit: 'unknown',
      });
    } finally {
      pinnedReader.exec('ROLLBACK');
      pinnedReader.close();
    }
  });
  const afterName = fixture.core
    .prepare('SELECT display_name FROM users WHERE id = ?')
    .pluck()
    .get(MEMBER) as string;
  expect(afterName).toBe('committed-in-freeze');
  fixture.core.close();
  await reader.shutdown();
});

/** Puts a copy at the place of a database, as a person does, and gives the way back. */
function swap(path: string): () => void {
  renameSync(path, `${path}.away`);
  copyFileSync(`${path}.away`, path);
  return () => renameSync(`${path}.away`, path);
}

const freeze = (work: () => void = () => {}) =>
  client.withWorkspaceFreeze(fixture.workspaceId, async () => work());

const REPLACED = { code: 'replaced', commit: 'not-committed' };

describe('a database whose file somebody replaced while Core runs', () => {
  it('refuses a freeze without any work under it, also a second time, and serves the original when it is back', async () => {
    await read(workspace());
    const putBack = swap(workspace().dbPath);
    let ran = false;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(
        freeze(() => {
          ran = true;
        })
      ).rejects.toMatchObject(REPLACED);
      await expect(read(workspace())).rejects.toMatchObject(REPLACED);
    }
    expect(ran).toBe(false);
    putBack();
    expect(await read(workspace())).toEqual([]);
    await freeze(() => {
      ran = true;
    });
    expect(ran).toBe(true);
  });

  it('knows the file of a database also after it was closed, and keeps knowing it after a failed freeze', async () => {
    await read(workspace());
    let putBack = () => {};
    await expect(
      freeze(() => {
        putBack = swap(workspace().dbPath);
        throw new Error('preflight failed');
      })
    ).rejects.toThrow('preflight failed');
    await expect(read(workspace())).rejects.toMatchObject(REPLACED);
    putBack();
    expect(await read(workspace())).toEqual([]);
  });

  it('knows the file of a cold Light App that a freeze had opened to close clean (A2.1)', async () => {
    const path = appWithWal();
    await freeze();
    const putBack = swap(path);
    await expect(read(app())).rejects.toMatchObject(REPLACED);
    putBack();
    expect(await read(app())).toEqual([]);
  });

  it('refuses a database hold for replaced Core and User databases, both open and already closed (A3)', async () => {
    fixture.core.close();
    const core = coreTarget(fixture.dataRoot);
    const readCore = () =>
      client.read(core, auditStorageOperations.ops.list, { dbKey: 'core', caller: CORE_CALLER });
    await readCore();
    const putCoreBack = swap(core.dbPath);
    let coreRan = false;
    await expect(
      client.withDatabaseHold('core', async () => {
        coreRan = true;
      })
    ).rejects.toMatchObject(REPLACED);
    expect(coreRan).toBe(false);
    putCoreBack();
    await readCore();

    const user = userTarget(fixture.dataRoot, MEMBER);
    addUserDatabase(fixture, MEMBER);
    const readUser = () =>
      client.read(user, auditStorageOperations.ops.list, {
        dbKey: user.dbKey,
        caller: CORE_CALLER,
      });
    await readUser();
    // Close cleanly first (as an earlier backup hold does), then swap the closed file.
    await client.withDatabaseHold(user.dbKey, async () => {});
    const putUserBack = swap(user.dbPath);
    let userRan = false;
    await expect(
      client.withDatabaseHold(user.dbKey, async () => {
        userRan = true;
      })
    ).rejects.toMatchObject(REPLACED);
    expect(userRan).toBe(false);
    await expect(readUser()).rejects.toMatchObject(REPLACED);
    putUserBack();
    expect(await readUser()).toEqual([]);
    await client.withDatabaseHold(user.dbKey, async () => {
      userRan = true;
    });
    expect(userRan).toBe(true);
  });
});

describe('a restore, which replaces the files itself (A1)', () => {
  const select = (change: string) => fixture.core.exec(`UPDATE workspace_registry SET ${change}`);

  it('can be finished or abandoned after it stopped, and the abandoned one leaves the original tracked', async () => {
    const path = appWithWal();
    await read(app());
    await freeze();
    select("lifecycle_state = 'restoring'");
    const putBack = swap(path);
    await freeze();
    putBack();
    select("lifecycle_state = 'active'");
    expect(await read(app())).toEqual([]);
    const putBackAgain = swap(path);
    await expect(read(app())).rejects.toMatchObject(REPLACED);
    putBackAgain();
    expect(await read(app())).toEqual([]);
  });

  it('gives the files of the next generation to their readers', async () => {
    const path = appWithWal();
    await read(app());
    await freeze();
    copyFileSync(workspace().dbPath, workspace(2).dbPath);
    await client.write(workspace(), auditStorageOperations.ops.record, {
      dbKey: workspace().dbKey,
      event: prepareAuditEvent({
        action: 'gen1',
        outcome: 'succeeded',
        summary: 'Generation 1 only.',
        workspaceId: fixture.workspaceId,
      }),
    });
    expect((await read(workspace())).map((event) => event.action)).toEqual(['gen1']);
    await freeze();
    swap(path);
    select('active_db_generation = 2');
    expect(await read(workspace(2))).toEqual([]);
    expect(await read(app(2))).toEqual([]);
  });
});
