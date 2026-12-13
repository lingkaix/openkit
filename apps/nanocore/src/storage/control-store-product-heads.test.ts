// openkit-test-platform: posix
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { allocateEntityId, ItemSchema, writeRetainedV1 } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FsStore, StoreRecordNotFoundError } from '../lib/store.js';
import { createTestStore } from '../test-support/store.js';
import { openControlStoreProductReadHandle } from './control-store-product-records.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import { openWorkspaceDb } from './db.js';
import {
  prepareImmutableProductJson,
  prepareRetainedProductJson,
  readImmutableProductJson,
} from './immutable-content.js';
import * as immutableReads from './immutable-content-read.js';
import {
  listNativeProducts,
  nativeProductScope,
  prepareNativeTurnHistoryRead,
  readNativeProduct,
  readNativeProductEntries,
  readNativeTurnWriteHead,
} from './workspace-file-records.js';

const observation = vi.hoisted(() => ({ readers: [] as import('better-sqlite3').Database[] }));

// Observe actual Main read connections; all SQLite construction and effects pass through.
vi.mock('better-sqlite3', async (load) => {
  const actual = await load<{ default: typeof Database }>();
  return {
    ...actual,
    default: class extends actual.default {
      constructor(...args: ConstructorParameters<typeof actual.default>) {
        super(...args);
        if (this.readonly) observation.readers.push(this);
      }
    },
  };
});

const roots: string[] = [];
const actor = { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' } as const;

afterEach(async () => {
  vi.restoreAllMocks();
  await shutdownControlStoreWorkerClient();
  observation.readers.length = 0;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Establishes real acknowledged Store records before any retained-byte fault. */
async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'native-product-head-semantics-'));
  roots.push(root);
  const store = createTestStore({ dataRoot: root });
  const workspace = await store.createWorkspace('Retained Item semantics');
  const thread = await store.createThread(workspace.id, 'Addressed publication');
  const turn = await store.createTurn(workspace.id, thread.id, 'Input', actor);
  const item = ItemSchema.parse({
    id: allocateEntityId('it'),
    owner: turn.owner,
    threadId: thread.id,
    turnId: turn.id,
    type: 'user-message',
    actor,
    text: 'Acknowledged original',
    status: 'completed',
    createdAt: turn.startedAt!,
    completedAt: turn.startedAt!,
  });
  await expect(store.createItem(item)).resolves.toEqual(item);
  const scope = nativeProductScope(root, { kind: 'workspace', workspaceId: workspace.id });
  return { root, store, workspace, thread, turn, item, scope };
}

/** Reads the committed descriptor cut even when unsupported body semantics refuse product history. */
function committedCut(f: Awaited<ReturnType<typeof fixture>>) {
  const reader = openControlStoreProductReadHandle(f.scope.path, f.scope.owner);
  try {
    return {
      turn: reader.get('turn', f.turn.id)!,
      items: reader.entries(f.turn.id, 'item', 0),
      events: reader.entries(f.turn.id, 'event', 0),
    };
  } finally {
    reader.close();
  }
}

/** Prepares verified retained bytes; unsupported required semantics are injected into the exact retained row. */
async function writeRetainedItemFixture(
  f: Awaited<ReturnType<typeof fixture>>,
  value: Record<string, unknown>
) {
  const before = committedCut(f);
  const previous = before.items.filter((entry) => entry.id === f.item.id).at(-1)!;
  const fault =
    'requiredFeatures' in value &&
    (!Array.isArray(value.requiredFeatures) || value.requiredFeatures.length > 0);
  const prepared = await (fault ? prepareRetainedProductJson : prepareImmutableProductJson)(
    f.scope.contentMount,
    f.scope.owner,
    join(dirname(dirname(f.scope.path)), 'runtime', 'staging'),
    value
  );
  if (fault) {
    // The dashboard metadata publisher rejects unsupported required semantics before SQL.
    // Inject the retained fault at the existing exact row.
    // Public positive controls and refusal/unchanged-cut assertions still exercise their original owners.
    expect(
      'representation' in prepared.content.reference && prepared.content.reference.representation
    ).toBe('inline');
    await shutdownControlStoreWorkerClient();
    const sqlite = new Database(f.scope.path);
    try {
      expect(
        sqlite
          .prepare(
            "UPDATE control_product_entries SET content_json=? WHERE kind='item' AND id=? AND turn_id=? AND revision=?"
          )
          .run(JSON.stringify(prepared.content), f.item.id, f.turn.id, previous.revision).changes
      ).toBe(1);
    } finally {
      sqlite.close();
    }
    expect(readImmutableProductJson(f.scope.contentMount, f.scope.owner, prepared.content)).toEqual(
      value
    );
    return;
  }
  await expect(
    getControlStoreWorkerClient().products(`workspace:${f.scope.path}`, {
      products: [
        { kind: 'turn', expectedRevision: before.turn.revision, record: before.turn.record },
      ],
      entries: [
        {
          kind: 'item',
          turnId: f.turn.id,
          sequence: before.items.at(-1)!.sequence + 1,
          expectedRevision: previous.revision,
          ...prepared,
        },
      ],
    })
  ).resolves.toBeUndefined();
  expect(readImmutableProductJson(f.scope.contentMount, f.scope.owner, prepared.content)).toEqual(
    value
  );
}

/** Uses the public addressed event publisher with the same validated Item as its positive control. */
function publishEvent(f: Awaited<ReturnType<typeof fixture>>, item: typeof f.item) {
  return f.store.persistTurnEvent(f.turn.id, {
    event: 'item.completed',
    workspaceId: f.workspace.id,
    threadId: f.thread.id,
    turnId: f.turn.id,
    requestId: null,
    data: { type: 'item-completed', itemId: item.id, item },
  });
}

describe('addressed retained Item required semantics', () => {
  it.each([
    ['Item revision', ['future-item-authority-v1']],
    ['Item revision', 'future-item-authority-v1'],
    ['addressed event', ['future-item-authority-v1']],
    ['addressed event', 'future-item-authority-v1'],
  ] as const)(
    'refuses %s for requiredFeatures=%j before acknowledging another reference',
    async (operation, requiredFeatures) => {
      const f = await fixture();
      // Contract Evolution: descriptive additions and an empty required-feature list remain readable.
      const descriptive = {
        ...writeRetainedV1(f.item),
        operatorNote: { purpose: 'descriptive only' },
        requiredFeatures: [],
      };
      await writeRetainedItemFixture(f, descriptive);
      expect(readNativeProductEntries(f.scope, f.turn.id, 'item').at(-1)!.value).toEqual(
        descriptive
      );
      const candidate = { ...f.item, text: 'Descriptive revision acknowledged' };
      await expect(f.store.createItem(candidate)).resolves.toEqual({
        ...candidate,
        operatorNote: descriptive.operatorNote,
        requiredFeatures: [],
      });
      await expect(publishEvent(f, candidate)).resolves.toMatchObject({
        event: 'item.completed',
        data: { itemId: candidate.id },
      });

      // Fault injection starts only after both public publication controls have acknowledged success.
      await writeRetainedItemFixture(f, { ...writeRetainedV1(candidate), requiredFeatures });
      const before = committedCut(f);
      // The established complete-history reader supplies an independent refusal control.
      expect(() => readNativeProductEntries(f.scope, f.turn.id, 'item')).toThrow();

      const attempt =
        operation === 'Item revision'
          ? f.store.createItem({ ...candidate, text: 'Must not be acknowledged' })
          : publishEvent(f, candidate);
      const [outcome] = await Promise.allSettled([attempt]);
      // Contract Evolution, Closed Core, Open Extension: unsupported required semantics fail closed.
      expect.soft(outcome!.status).toBe('rejected');
      // Durable Execution, Commit Rule: refusal creates no Item/event reference or Turn revision.
      expect(committedCut(f)).toEqual(before);
    }
  );
});

/** Reads only connection state; a borrowed wrapper has no ownership of these settings or SQL. */
function connectionState(sqlite: Database.Database) {
  return {
    open: sqlite.open,
    inTransaction: sqlite.inTransaction,
    queryOnly: sqlite.pragma('query_only', { simple: true }),
    busyTimeout: sqlite.pragma('busy_timeout', { simple: true }),
    schemaVersion: sqlite.pragma('schema_version', { simple: true }),
    changes: sqlite.prepare('SELECT total_changes() AS count').get(),
  };
}

describe('borrowed native product reader binding', () => {
  it('preserves the supplied Workspace connection, current retained rows and owner lifetime', async () => {
    const f = await fixture();
    const retained = {
      ...writeRetainedV1(f.item),
      operatorNote: { purpose: 'preserve the original retained bytes' },
      requiredFeatures: [],
    };
    await writeRetainedItemFixture(f, retained);
    const cut = committedCut(f);
    // This is an actual existing Workspace owner connection, not the private Worker connection.
    // The complete native producer above acknowledged before this synchronous read section.
    const db = openWorkspaceDb(f.root, f.workspace.id);
    const sqlite = db.sqlite;
    let borrowed: ReturnType<typeof openControlStoreProductReadHandle> | undefined;
    try {
      expect(sqlite.readonly).toBe(false);
      expect(sqlite.pragma('query_only', { simple: true })).toBe(0);
      sqlite.exec('BEGIN');
      const state = connectionState(sqlite);
      borrowed = openControlStoreProductReadHandle(f.scope.path, f.scope.owner, sqlite);
      // Storage: the physical owner retains the actual connection and transaction lifecycle.
      expect.soft(borrowed.sqlite).toBe(sqlite);
      expect.soft(connectionState(sqlite)).toEqual(state);
      expect(borrowed.get('turn', f.turn.id)).toEqual(cut.turn);
      expect(borrowed.list('turn')).toContainEqual(cut.turn);
      expect(borrowed.entries(f.turn.id, 'item')).toEqual(cut.items);
      const scope = { ...f.scope, sqlite: borrowed.sqlite };
      // Consume the existing reader and scope through real metadata and retained-byte readers.
      expect(readNativeProduct(scope, 'turn', f.turn.id, borrowed)).toEqual(cut.turn);
      expect(listNativeProducts(scope, 'turn')).toContainEqual(cut.turn);
      expect(readNativeProductEntries(scope, f.turn.id, 'item').at(-1)!.value).toEqual(retained);
      expect(connectionState(sqlite)).toEqual(state);
      const released = borrowed;
      borrowed.close();
      borrowed = undefined;
      expect(() => released.get('turn', f.turn.id)).toThrow();
      expect.soft(connectionState(sqlite)).toEqual(state);
      expect(readNativeProduct({ ...f.scope, sqlite }, 'turn', f.turn.id)).toEqual(cut.turn);
      sqlite.exec('ROLLBACK');
      expect(sqlite.open).toBe(true);
      expect(sqlite.inTransaction).toBe(false);
      expect(committedCut(f)).toEqual(cut);
      // A missing Turn keeps its error class; a wrong-Thread hint keeps opaque fallback.
      expect(() =>
        f.store.getTurnMetadata(f.workspace.id, f.thread.id, allocateEntityId('tu'))
      ).toThrow(StoreRecordNotFoundError);
      expect(f.store.getTurnMetadata(f.workspace.id, allocateEntityId('th'), f.turn.id)).toEqual(
        f.store.getTurnMetadata(f.workspace.id, f.thread.id, f.turn.id)
      );
    } finally {
      borrowed?.close();
      if (sqlite.open && sqlite.inTransaction) sqlite.exec('ROLLBACK');
      if (sqlite.open) sqlite.close();
    }
  });

  it.each(['path', 'owner', 'closed connection'] as const)(
    'refuses a mismatched %s without acquiring another connection or touching the supplied owner',
    async (mismatch) => {
      const f = await fixture();
      const sibling = await f.store.createWorkspace('Another actual Workspace owner');
      const siblingScope = nativeProductScope(f.root, {
        kind: 'workspace',
        workspaceId: sibling.id,
      });
      const sqlite = openWorkspaceDb(f.root, f.workspace.id).sqlite;
      const cut = committedCut(f);
      const state = connectionState(sqlite);
      const path = mismatch === 'path' ? siblingScope.path : f.scope.path;
      const owner = mismatch === 'owner' ? siblingScope.owner : f.scope.owner;
      if (mismatch === 'closed connection') sqlite.close();
      const readers = observation.readers.length;
      try {
        // A returning constructor must not leak a newly opened reader in the baseline case.
        expect
          .soft(() => {
            const unexpected = openControlStoreProductReadHandle(path, owner, sqlite);
            unexpected.close();
          })
          .toThrow();
        expect(observation.readers).toHaveLength(readers);
        if (mismatch === 'closed connection') expect(sqlite.open).toBe(false);
        else expect(connectionState(sqlite)).toEqual(state);
        expect(committedCut(f)).toEqual(cut);
      } finally {
        if (sqlite.open) sqlite.close();
      }
    }
  );
});

describe('retained native metadata reader lifetime', () => {
  it('bounds readers across matching and nonmatching Workspaces and releases them through owned close and shutdown', async () => {
    const f = await fixture();
    const workspaces = [
      f.workspace,
      await f.store.createWorkspace('First nonmatching Workspace'),
      await f.store.createWorkspace('Second nonmatching Workspace'),
    ];
    const sibling = await f.store.createThread(workspaces[1]!.id, 'Nonmatching native scope');
    const paths = workspaces.map(
      (workspace) =>
        nativeProductScope(f.root, { kind: 'workspace', workspaceId: workspace.id }).path
    );
    // Exclude setup readers through the existing public eviction owner.
    for (const workspace of workspaces) f.store.evictWorkspace(workspace.id);
    expect(observation.readers.filter((sqlite) => sqlite.open)).toEqual([]);

    // Workspace reader lifetime: nonmatching scopes share the same finite one-reader bound.
    for (let lookup = 0; lookup < 3; lookup++) {
      expect(f.store.getTurnLineage(f.turn.id)).toEqual({
        workspaceId: f.workspace.id,
        threadId: f.thread.id,
      });
      const retained = observation.readers.filter((sqlite) => sqlite.open);
      expect(retained.length).toBeLessThanOrEqual(paths.length);
      expect(new Set(retained.map((sqlite) => sqlite.name))).toEqual(new Set(paths));
    }

    const retained = observation.readers.filter((sqlite) => sqlite.open);
    const closingPath = paths[1]!;
    const target = retained.find((sqlite) => sqlite.name === closingPath)!;
    // The sibling's acknowledged Thread publication opened this exact native scope.
    for (const suffix of ['-wal', '-shm']) expect(existsSync(`${closingPath}${suffix}`)).toBe(true);
    await getControlStoreWorkerClient().close(`workspace:${closingPath}`);
    expect(target.open).toBe(false);
    expect(observation.readers.filter((sqlite) => sqlite.open)).toEqual(
      retained.filter((sqlite) => sqlite !== target)
    );

    // Clean scope close must checkpoint acknowledged data without sidecars at rest.
    for (const suffix of ['-wal', '-shm'])
      expect.soft(existsSync(`${closingPath}${suffix}`)).toBe(false);
    expect(f.store.getThread(workspaces[1]!.id, sibling.id)).toEqual(sibling);

    // Read-only discovery can reopen the closed scope without leaking its predecessor.
    expect(f.store.getTurnLineage(f.turn.id)).toEqual({
      workspaceId: f.workspace.id,
      threadId: f.thread.id,
    });
    const reopened = observation.readers.filter((sqlite) => sqlite.open);
    expect(reopened.length).toBeLessThanOrEqual(paths.length);
    expect(new Set(reopened.map((sqlite) => sqlite.name))).toEqual(new Set(paths));
    // Give the read-only reopened scope a real native writer lifetime before global shutdown.
    const revisedSibling = await f.store.updateThread(workspaces[1]!.id, sibling.id, {
      name: 'Acknowledged before global shutdown',
    });
    expect(f.store.getTurnLineage(f.turn.id)).toEqual({
      workspaceId: f.workspace.id,
      threadId: f.thread.id,
    });
    for (const suffix of ['-wal', '-shm'])
      expect(existsSync(`${f.scope.path}${suffix}`)).toBe(true);
    await shutdownControlStoreWorkerClient();
    expect(observation.readers.filter((sqlite) => sqlite.open)).toEqual([]);
    for (const path of paths)
      for (const suffix of ['-wal', '-shm'])
        expect.soft(existsSync(`${path}${suffix}`)).toBe(false);
    expect(f.store.getThread(workspaces[1]!.id, sibling.id)).toEqual(revisedSibling);
    expect(f.store.getTurnById(f.turn.id).items).toContainEqual(f.item);
  });

  it('reuses the Workspace reader for public opaque lookups and sees later native acknowledgements', async () => {
    const f = await fixture();
    const peer = new FsStore({ dataRoot: f.root });
    const readers = () => observation.readers.filter((sqlite) => sqlite.name === f.scope.path);
    const expected = f.store.getTurnMetadata(f.workspace.id, f.thread.id, f.turn.id);
    expect(f.store.getTurnLineage(f.turn.id)).toEqual({
      workspaceId: f.workspace.id,
      threadId: f.thread.id,
    });
    const reader = readers().find((sqlite) => sqlite.open)!;
    const opened = readers().length;
    const prepared = vi.spyOn(Database.prototype, 'prepare');
    for (const store of [f.store, peer]) {
      expect(store.getTurnLineage(f.turn.id)).toEqual({
        workspaceId: f.workspace.id,
        threadId: f.thread.id,
      });
    }
    const lookupOpens = readers().length - opened;
    const metadataPreparations = prepared.mock.calls.filter(
      ([sql], index) =>
        /SELECT \* FROM control_workspaces WHERE id=/.test(sql) &&
        (prepared.mock.contexts[index] as Database.Database).name === f.scope.path
    ).length;
    prepared.mockRestore();

    // DX committed reads: the same opaque path must observe later real native ACKs.
    const revised = { ...f.item, text: 'Acknowledged after opaque lookup warming' };
    await expect(peer.createItem(revised)).resolves.toEqual(revised);
    await peer.completeTurn(f.turn.id, { status: 'completed', completedAt: f.turn.startedAt! });
    const current = f.store.getTurnById(f.turn.id);
    expect(current).toMatchObject({
      id: expected.id,
      owner: expected.owner,
      threadId: expected.threadId,
      status: 'completed',
    });
    expect(current.items.find((item) => item.id === f.item.id)).toEqual(revised);
    expect(f.store.getThread(f.workspace.id, f.thread.id)).toEqual(
      peer.getThread(f.workspace.id, f.thread.id)
    );
    expect(reader.inTransaction).toBe(false);
    expect(
      observation.readers.filter((sqlite) => sqlite.name.endsWith('/core.sqlite') && sqlite.open)
    ).toEqual([]);

    // The existing Workspace owner retains connections and metadata statements, never rows.
    expect(lookupOpens).toBe(0);
    expect(metadataPreparations).toBe(0);
    expect(readers().filter((sqlite) => sqlite.open)).toEqual([reader]);
  });

  it('invalidates the exact retained Workspace reader after a public opaque selector failure', async () => {
    const f = await fixture();
    const expected = f.store.getTurnMetadata(f.workspace.id, f.thread.id, f.turn.id);
    const reader = observation.readers.find(
      (sqlite) => sqlite.name === f.scope.path && sqlite.open
    )!;
    const failure = new Error('Injected opaque selector preparation failure');
    const prepare = Database.prototype.prepare;
    const fault = vi.spyOn(Database.prototype, 'prepare').mockImplementation(function (
      this: Database.Database,
      sql: string
    ) {
      // Fail the real SQLite crossing once, without replacing rows or acknowledgements.
      if (
        this.name === f.scope.path &&
        /SELECT schema_version,thread_id FROM control_turns WHERE id=/.test(sql)
      ) {
        throw failure;
      }
      return prepare.call(this, sql);
    });
    try {
      expect(() => f.store.getTurnById(f.turn.id)).toThrow(failure);
    } finally {
      fault.mockRestore();
    }
    const invalidated = !reader.open;
    // A closed registry entry must not poison the next normal public metadata read.
    expect(f.store.getTurnMetadata(f.workspace.id, f.thread.id, f.turn.id)).toEqual(expected);
    expect(f.store.getTurnById(f.turn.id).id).toBe(f.turn.id);
    expect(invalidated).toBe(true);
    const retained = observation.readers.filter(
      (sqlite) => sqlite.name === f.scope.path && sqlite.open
    );
    expect(retained).toHaveLength(1);
    expect(retained[0]).not.toBe(reader);
  });

  it('reuses statements and fresh snapshots, then closes readers through complete and repeated shutdown', async () => {
    const f = await fixture();
    const peer = new FsStore({ dataRoot: f.root });
    const { items: _items, ...expected } = f.store.getTurnById(f.turn.id);
    const readers = () => observation.readers.filter((sqlite) => sqlite.name === f.scope.path);
    const cut = committedCut(f);
    const itemHead = cut.items.filter((entry) => entry.id === f.item.id).at(-1)!;
    const expectedHead = {
      revision: cut.turn.revision,
      metadata: cut.turn.record,
      itemRevision: itemHead.revision,
      itemSequence: cut.items.at(-1)!.sequence,
      eventSequence: cut.events.at(-1)?.sequence ?? 0,
      itemRevisions: [f.item],
    };
    const prepared = vi.spyOn(Database.prototype, 'prepare');
    expect(f.store.getTurnMetadata(f.workspace.id, f.thread.id, f.turn.id)).toEqual(expected);
    expect(readNativeTurnWriteHead(f.scope, f.turn.id, f.item.id)).toMatchObject(expectedHead);

    // COORD07:1x requires one readonly, query-only connection per Workspace DB and cached statements.
    const retained = readers().filter((sqlite) => sqlite.open);
    expect(retained).toHaveLength(1);
    const reader = retained[0]!;
    expect(reader.readonly).toBe(true);
    expect(reader.pragma('query_only', { simple: true })).toBe(1);
    expect(reader.inTransaction).toBe(false);
    const opened = readers().length;
    prepared.mockClear();
    for (const store of [f.store, peer, f.store, peer]) {
      expect(store.getTurnMetadata(f.workspace.id, f.thread.id, f.turn.id)).toEqual(expected);
      // COORD13:1x extends retained connections and statements to addressed publication heads.
      expect(readNativeTurnWriteHead(f.scope, f.turn.id, f.item.id)).toMatchObject(expectedHead);
      expect(reader.inTransaction).toBe(false);
    }
    expect(readers()).toHaveLength(opened);
    expect(readers().filter((sqlite) => sqlite.open)).toEqual([reader]);
    expect(
      (prepared.mock.contexts as Database.Database[]).filter(
        (sqlite) => sqlite.readonly && sqlite.name === f.scope.path
      )
    ).toHaveLength(0);
    prepared.mockRestore();

    // DX committed-read semantics: warmed heads must see both later Item and event ACKs.
    const revised = { ...f.item, text: 'Committed after warming the addressed head' };
    await expect(f.store.createItem(revised)).resolves.toEqual(revised);
    await publishEvent(f, revised);
    expect(readNativeTurnWriteHead(f.scope, f.turn.id, f.item.id)).toMatchObject({
      itemRevisions: [revised],
      itemRevision: itemHead.revision + 1,
      itemSequence: expectedHead.itemSequence + 1,
      eventSequence: expectedHead.eventSequence + 1,
    });
    expect(reader.inTransaction).toBe(false);

    // The same connection must see an acknowledged commit without a row cache or pinned snapshot.
    await f.store.completeTurn(f.turn.id, { status: 'completed', completedAt: f.turn.startedAt! });
    const { items: _currentItems, ...current } = new FsStore({ dataRoot: f.root }).getTurnById(
      f.turn.id
    );
    expect(current.status).toBe('completed');
    expect(f.store.getTurnMetadata(f.workspace.id, f.thread.id, f.turn.id)).toEqual(current);
    expect(readers().filter((sqlite) => sqlite.open)).toEqual([reader]);
    expect(reader.inTransaction).toBe(false);

    // Shutdown includes readers opened while real Worker termination is still settling.
    let reached!: () => void;
    const terminating = new Promise<void>((resolve) => {
      reached = resolve;
    });
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const terminate = Worker.prototype.terminate;
    const heldTermination = vi.spyOn(Worker.prototype, 'terminate').mockImplementation(function (
      this: Worker
    ) {
      return terminate.call(this).then(async (code) => {
        reached();
        await released;
        return code;
      });
    });
    const stopping = shutdownControlStoreWorkerClient();
    try {
      await terminating;
      expect(f.store.getTurnMetadata(f.workspace.id, f.thread.id, f.turn.id)).toEqual(current);
    } finally {
      release();
      try {
        await stopping;
      } finally {
        heldTermination.mockRestore();
      }
    }
    expect(readers().filter((sqlite) => sqlite.open)).toEqual([]);

    // Read-only inspection can reopen a reader after shutdown; repeated cleanup closes it too.
    expect(f.store.getTurnMetadata(f.workspace.id, f.thread.id, f.turn.id)).toEqual(current);
    await shutdownControlStoreWorkerClient();
    expect(readers().filter((sqlite) => sqlite.open)).toEqual([]);
  });
});

// Storage, Item Log Invariants: prepared bytes retain complete history; SQL selects current facts.
describe('prepared native Turn history read set', () => {
  it('returns verified Items with fresh acknowledged status on the borrowed SQL connection', async () => {
    const f = await fixture();
    // Reuse the existing real immutable-file publisher, including its original assertions.
    await writeRetainedItemFixture(f, writeRetainedV1(f.item));
    const db = openWorkspaceDb(f.root, f.workspace.id);
    const scope = { ...f.scope, sqlite: db.sqlite };
    const originalRead = immutableReads.readImmutableContentBytes;
    const transactions: boolean[] = [];
    const reads = vi
      .spyOn(immutableReads, 'readImmutableContentBytes')
      .mockImplementation((...args) => {
        transactions.push(db.sqlite.inTransaction);
        return originalRead(...args);
      });
    try {
      const before = committedCut(f);
      const prepared = await prepareNativeTurnHistoryRead(scope, f.turn.id);
      expect(prepared).toBeDefined();
      expect(transactions.length).toBeGreaterThan(0);
      expect(transactions.every((active) => !active)).toBe(true);
      expect(committedCut(f)).toEqual(before);
      reads.mockClear();
      const state = connectionState(db.sqlite);
      const unchanged = db.sqlite.transaction(() => prepared!.readCurrent())();
      expect(unchanged.items).toEqual([f.item]);
      expect(unchanged.status).toBe(f.turn.status);
      expect(reads).not.toHaveBeenCalled();
      expect(connectionState(db.sqlite)).toEqual(state);

      // A real owner ACK changes mutable metadata without changing the prepared Item history.
      await f.store.completeTurn(f.turn.id, {
        status: 'completed',
        completedAt: f.turn.startedAt!,
      });
      const expected = f.store.getTurnById(f.turn.id);
      expect(expected.status).toBe('completed');
      expect(committedCut(f).items).toEqual(before.items);
      reads.mockClear();
      const currentState = connectionState(db.sqlite);
      expect(db.sqlite.transaction(() => prepared!.readCurrent())()).toEqual(expected);
      expect(reads).not.toHaveBeenCalled();
      expect(connectionState(db.sqlite)).toEqual(currentState);
      expect(db.sqlite.open).toBe(true);
    } finally {
      reads.mockRestore();
      if (db.sqlite.open) db.sqlite.close();
    }
  });

  it.each(['revision', 'new Item'] as const)(
    'refuses an acknowledged %s after preparation instead of returning stale or empty Items',
    async (change) => {
      const f = await fixture();
      const db = openWorkspaceDb(f.root, f.workspace.id);
      try {
        const prepared = await prepareNativeTurnHistoryRead(
          { ...f.scope, sqlite: db.sqlite },
          f.turn.id
        );
        expect(prepared).toBeDefined();
        expect(prepared!.readCurrent().items).toEqual([f.item]);
        const changed = {
          ...f.item,
          ...(change === 'new Item' ? { id: allocateEntityId('it') } : {}),
          text: 'Acknowledged after history preparation',
        };
        await expect(f.store.createItem(changed)).resolves.toEqual(changed);
        expect(f.store.getTurnById(f.turn.id).items).toContainEqual(changed);
        const beforeRefusal = committedCut(f);
        expect(() => db.sqlite.transaction(() => prepared!.readCurrent())()).toThrow();
        expect(committedCut(f)).toEqual(beforeRefusal);
        expect(db.sqlite.inTransaction).toBe(false);
        expect(db.sqlite.open).toBe(true);
      } finally {
        if (db.sqlite.open) db.sqlite.close();
      }
    }
  );

  it.each(['original descriptor', 'original trigger'] as const)(
    'refuses a changed %s while preserving the prepared latest Item',
    async (change) => {
      const f = await fixture();
      const revised = { ...f.item, text: 'Second acknowledged revision' };
      await expect(f.store.createItem(revised)).resolves.toEqual(revised);
      const db = openWorkspaceDb(f.root, f.workspace.id);
      try {
        const prepared = await prepareNativeTurnHistoryRead(
          { ...f.scope, sqlite: db.sqlite },
          f.turn.id
        );
        expect(prepared).toBeDefined();
        expect(prepared!.readCurrent().items).toEqual([revised]);
        const before = committedCut(f);
        if (change === 'original descriptor') {
          const original = before.items.find((entry) => entry.id === f.item.id)!;
          expect(original.revision).toBe(1);
          expect(before.items.at(-1)!.revision).toBe(2);
          // Fault after genuine publication: only the old descriptor changes, not the head.
          expect(
            db.sqlite
              .prepare(
                "UPDATE control_product_entries SET content_json=? WHERE turn_id=? AND kind='item' AND id=? AND revision=?"
              )
              .run(
                JSON.stringify({
                  ...original.content,
                  byteLength: original.content.byteLength + 1,
                }),
                f.turn.id,
                original.id,
                original.revision
              ).changes
          ).toBe(1);
        } else {
          // Fault after genuine publication: a different original source is not fresh status.
          const record = {
            ...before.turn.record,
            triggerActor: { kind: 'user', id: allocateEntityId('usr') },
          };
          delete record.status;
          delete record.lifecycleState;
          delete record.launchId;
          expect(
            db.sqlite
              .prepare('UPDATE control_turns SET record_json=? WHERE id=?')
              .run(JSON.stringify(record), f.turn.id).changes
          ).toBe(1);
        }
        const beforeRefusal = committedCut(f);
        expect(beforeRefusal.items.at(-1)).toEqual(before.items.at(-1));
        expect(() => db.sqlite.transaction(() => prepared!.readCurrent())()).toThrow();
        expect(committedCut(f)).toEqual(beforeRefusal);
        expect(db.sqlite.inTransaction).toBe(false);
      } finally {
        if (db.sqlite.open) db.sqlite.close();
      }
    }
  );

  it('refuses a descriptor change during the original immutable preparation read', async () => {
    const f = await fixture();
    await writeRetainedItemFixture(f, writeRetainedV1(f.item));
    const db = openWorkspaceDb(f.root, f.workspace.id);
    const originalRead = immutableReads.readImmutableContentBytes;
    const before = committedCut(f);
    const entry = before.items.at(-1)!;
    let reached = false;
    const reads = vi
      .spyOn(immutableReads, 'readImmutableContentBytes')
      .mockImplementation((...args) => {
        if (!reached && args[0].root === f.scope.contentMount.root) {
          reached = true;
          expect(db.sqlite.inTransaction).toBe(false);
          // The original descriptor has already selected real bytes. Change that SQL fact now.
          expect(
            db.sqlite
              .prepare(
                "UPDATE control_product_entries SET content_json=? WHERE turn_id=? AND kind='item' AND id=? AND revision=?"
              )
              .run(
                JSON.stringify({ ...entry.content, byteLength: entry.content.byteLength + 1 }),
                f.turn.id,
                entry.id,
                entry.revision
              ).changes
          ).toBe(1);
        }
        return originalRead(...args);
      });
    try {
      await expect(
        prepareNativeTurnHistoryRead({ ...f.scope, sqlite: db.sqlite }, f.turn.id)
      ).rejects.toThrow();
      expect(reached).toBe(true);
      expect(db.sqlite.inTransaction).toBe(false);
      expect(db.sqlite.open).toBe(true);
      const after = committedCut(f);
      expect(after.turn).toEqual(before.turn);
      expect(after.events).toEqual(before.events);
      expect(after.items).toEqual(
        before.items.map((value) =>
          value === entry
            ? {
                ...value,
                content: { ...value.content, byteLength: value.content.byteLength + 1 },
              }
            : value
        )
      );
    } finally {
      reads.mockRestore();
      if (db.sqlite.open) db.sqlite.close();
    }
  });

  it.each(['missing', 'corrupt'] as const)(
    'refuses %s immutable bytes at the actual preparation read boundary',
    async (fault) => {
      const f = await fixture();
      await writeRetainedItemFixture(f, writeRetainedV1(f.item));
      const entry = committedCut(f).items.at(-1)!;
      const reference = entry.content.reference;
      if (!('locator' in reference)) throw new Error('Fixture requires actual immutable bytes.');
      const path = join(f.scope.contentMount.root, reference.locator.path);
      const bytes = readFileSync(path);
      const db = openWorkspaceDb(f.root, f.workspace.id);
      const originalRead = immutableReads.readImmutableContentBytes;
      let reached = false;
      const reads = vi
        .spyOn(immutableReads, 'readImmutableContentBytes')
        .mockImplementation((...args) => {
          if (!reached && args[0].root === f.scope.contentMount.root) {
            reached = true;
            expect(db.sqlite.inTransaction).toBe(false);
            // Real filesystem fault at the crossing; the original verifier decides refusal.
            unlinkSync(path);
            if (fault === 'corrupt') {
              const corrupted = Buffer.from(bytes);
              corrupted[0] = corrupted[0]! ^ 1;
              writeFileSync(path, corrupted, { mode: 0o444 });
            }
          }
          return originalRead(...args);
        });
      try {
        const before = committedCut(f);
        await expect(
          prepareNativeTurnHistoryRead({ ...f.scope, sqlite: db.sqlite }, f.turn.id)
        ).rejects.toThrow();
        expect(reached).toBe(true);
        expect(committedCut(f)).toEqual(before);
        expect(db.sqlite.inTransaction).toBe(false);
        expect(db.sqlite.open).toBe(true);
      } finally {
        reads.mockRestore();
        if (reached) {
          if (existsSync(path)) unlinkSync(path);
          writeFileSync(path, bytes, { mode: 0o444 });
        }
        if (db.sqlite.open) db.sqlite.close();
      }
    }
  );
});
