import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { afterEach, expect, it, vi } from 'vitest';
import { AutomationStore } from '../lib/automation-store.js';
import { FsStore } from '../lib/store.js';
import {
  armCommit,
  armRollback,
  controlWorkerRequest,
  releaseCommit,
} from '../test-support/control-native-transport.js';

import { ensureLocalUser } from '../test-support/local-user.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import { type CoreDb, openCoreDb, openWorkspaceDb, type WorkspaceDb } from './db.js';
import { applyMigrations } from './migrate.js';

// L2 composition uses the actual scanner client, native SQLite owner and Main mutation gate.
vi.mock('node:worker_threads', async (load) => {
  const actual = await load<typeof import('node:worker_threads')>();
  const { nativeCommitWorker } = await import('../test-support/control-native-transport.js');
  return { ...actual, Worker: nativeCommitWorker(actual.Worker) };
});

const start = '2026-10-16T00:00:00.000Z';
const finalInstant = '9948-12-22T12:26:40.000Z';
const fixtures: { root: string; db: CoreDb; workspaceDb: WorkspaceDb }[] = [];
const defaults = {
  name: 'Inspect',
  prompt: 'Keep this exact input.',
  intervalSeconds: 60,
};

/** Uses the existing Core, definition and mutation owners for valid fixture state. */
async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'automation-scanner-owner-'));
  const db = openCoreDb(root);
  applyMigrations(db);
  const userId = ensureLocalUser(db);
  const products = new FsStore({ dataRoot: root });
  const workspace = await products.createWorkspace('Schedule owner');
  const thread = await products.createThread(workspace.id, 'Target');
  const definition = { ...defaults, workspaceId: workspace.id, threadId: thread.id };
  const workspaceDb = openWorkspaceDb(root, workspace.id);
  fixtures.push({ root, db, workspaceDb });
  recordWorkspaceOwnerMembership({
    coreDb: db,
    workspaceId: definition.workspaceId,
    ownerUserId: userId,
  });
  let instant = start;
  const store = new AutomationStore(db, () => instant);
  return {
    db,
    workspaceDb,
    definition,
    products,
    userId,
    store,
    setTime: (value: string) => {
      instant = value;
    },
  };
}

/** Reads complete original rows, including untouched Core families, at this storage-owner seam. */
function allRows(f: Awaited<ReturnType<typeof fixture>>) {
  return [rows(f.db), rows(f.workspaceDb)];
}
function rows(db: CoreDb | WorkspaceDb) {
  const tables = db.sqlite
    .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name")
    .all() as { name: string }[];
  return tables.map(({ name }) => [
    name,
    db.sqlite
      .prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`)
      .all()
      .map((row) => JSON.stringify(row))
      .sort(),
  ]);
}

/** Reaches an exhausted successor through admitted cadence and original scan operations. */
async function exhaustedFixture() {
  const f = await fixture();
  const { definition } = f;
  const created = await f.store.createAutomation(f.userId, {
    ...definition,
    intervalSeconds: 250_000_000_000,
  });
  const active = await f.store.updateAutomation(f.userId, created.id, {
    expectedRevision: created.revision,
    status: 'active',
    scheduledAt: start,
  });
  const [first] = await f.store.collectScanCandidates(start);
  expect(first?.scheduleId).toBe(active.id);
  // The accepted cadence arithmetic fixes this value; it is not read as the expected value from source.
  expect((await f.store.getAutomation(active.id)).nextScheduledAt).toBe(finalInstant);
  f.setTime(finalInstant);
  const healthy = await f.store.createAutomation(f.userId, definition);
  await f.store.updateAutomation(f.userId, healthy.id, {
    expectedRevision: healthy.revision,
    status: 'active',
    scheduledAt: finalInstant,
  });
  return { ...f, exhausted: active, healthy };
}

afterEach(async () => {
  releaseCommit();
  vi.restoreAllMocks();
  for (const { db } of fixtures) if (db.sqlite.open) db.sqlite.pragma('query_only = OFF');
  await shutdownControlStoreWorkerClient();
  for (const { root, db, workspaceDb } of fixtures.splice(0)) {
    workspaceDb.sqlite.close();
    if (db.sqlite.open) db.sqlite.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it('rechecks a paused definition after wake and leaves the complete post-mutation rows unchanged', async () => {
  const f = await fixture();
  const { definition } = f;
  const created = await f.store.createAutomation(f.userId, definition);
  const active = await f.store.updateAutomation(f.userId, created.id, {
    expectedRevision: created.revision,
    status: 'active',
    scheduledAt: start,
  });
  const client = getControlStoreWorkerClient();
  const native = client.automationScanner.bind(client);
  const original = allRows(f);
  let beforeWrite: ReturnType<typeof allRows> | undefined;
  let armed = true;
  // Return the real wake hint unchanged. The intervening pause commits through the ordinary Workspace owner.
  const observed = vi
    .spyOn(client, 'automationScanner')
    .mockImplementation(async (database, input) => {
      const result = await native(database, input);
      if (input.action !== 'wake' || !armed) return result;
      armed = false;
      expect(result.kind).toBe('wake');
      expect(allRows(f)).toEqual(original);
      await f.store.updateAutomation(f.userId, active.id, {
        expectedRevision: active.revision,
        status: 'paused',
      });
      beforeWrite = allRows(f);
      return result;
    });
  f.db.sqlite.pragma('query_only = ON');
  f.workspaceDb.sqlite.pragma('query_only = ON');
  const result = Promise.resolve().then(() => f.store.collectScanCandidates(start));
  await expect(result).resolves.toEqual([]);
  expect(beforeWrite).toBeDefined();
  expect(allRows(f)).toEqual(beforeWrite);
  await nextTurn();
  expect(observed.mock.calls.map(([, input]) => input.action)).toEqual([
    'wake',
    'lineage',
    'definition',
    'scan',
  ]);
});

it('propagates the callback failure after a rolled back Workspace scan and preserves every original row', async () => {
  const f = await exhaustedFixture();
  f.workspaceDb.sqlite.exec(
    "CREATE TRIGGER stop_scan BEFORE INSERT ON recurring_occurrences BEGIN SELECT RAISE(ABORT,'scan failed'); END"
  );
  const original = allRows(f);
  const observed = vi.spyOn(getControlStoreWorkerClient(), 'automationScanner');
  const sentinel = new Error('scan handler failed');
  const onError = vi.fn(() => {
    throw sentinel;
  });
  await expect(f.store.collectScanCandidates(finalInstant, onError)).rejects.toBe(sentinel);
  expect(onError).toHaveBeenCalledTimes(1);
  expect(observed.mock.calls.map(([, input]) => input.action)).toEqual(['wake', 'scan']);
  expect(allRows(f)).toEqual(original);
  expect((await f.store.getAutomation(f.exhausted.id)).nextScheduledAt).toBe(finalInstant);
  expect((await f.store.listHistory(f.healthy.id)).items).toEqual([]);
});

it.each(['refusal', 'unknown'] as const)(
  'holds actual Workspace mutation admission until the original native %s ACK settles',
  async (outcome) => {
    const f = await exhaustedFixture();
    const { definition } = f;
    if (outcome === 'refusal') {
      // Deliberate failure only after valid owner setup: the actual native stage cannot publish its cursor.
      f.workspaceDb.sqlite.exec(
        `CREATE TRIGGER reject_scan_cursor BEFORE UPDATE ON recurring_schedules BEGIN SELECT RAISE(ABORT, 'test scan cursor refusal'); END;`
      );
    }
    const original = allRows(f);
    f.db.sqlite.pragma('query_only = ON');
    f.workspaceDb.sqlite.pragma('query_only = ON');
    const client = getControlStoreWorkerClient();
    const native = client.automationScanner.bind(client);
    let held: Int32Array | undefined;
    let settled = false;
    const observed = vi.spyOn(client, 'automationScanner').mockImplementation((database, input) => {
      if (input.action === 'scan') held = outcome === 'refusal' ? armRollback() : armCommit(2);
      return native(database, input);
    });
    const posted = vi.spyOn(Worker.prototype, 'postMessage');
    const result = f.store.collectScanCandidates(finalInstant).finally(() => {
      settled = true;
    });
    void result.catch(() => undefined);
    await vi.waitFor(() => expect(held && Atomics.load(held, 0)).toBe(1), { timeout: 5000 });
    expect(Atomics.load(held!, 5)).toBe(2);

    expect(observed.mock.calls.map(([, input]) => input.action)).toEqual(['wake', 'scan']);
    const committed = allRows(f);
    expect(settled).toBe(false);
    // These are the real public gate operations; no spy supplies admission or release.
    expect(
      (
        await getControlStoreWorkerClient().tryFreezeWorkspace(
          f.db.dataRoot,
          definition.workspaceId,
          () => []
        )
      ).status
    ).toBe('busy');
    let closed = false;
    const closing = getControlStoreWorkerClient()
      .closeWorkspaceMutations(f.db.dataRoot, definition.workspaceId)
      .then(() => {
        closed = true;
      });
    await nextTurn();
    expect(closed).toBe(false);
    if (outcome === 'unknown') {
      const call = posted.mock.calls.findIndex(([frame]) => {
        const request = controlWorkerRequest(frame);
        return request?.operation === 'automation-scanner' && request.input?.action === 'scan';
      });
      if (call < 0) throw new Error('No actual scanner publication was posted.');
      expect(committed).not.toEqual(original);
      expect(
        f.workspaceDb.sqlite
          .prepare('SELECT next_scheduled_at FROM recurring_schedules WHERE id=?')
          .pluck()
          .get(f.exhausted.id)
      ).toBeNull();
      await (posted.mock.contexts[call] as Worker).terminate();
      await expect(result).rejects.toMatchObject({ code: 'unavailable', commit: 'unknown' });
      // Unknown is not rollback: preserve the exact committed rows observed before losing the reply.

      expect(allRows(f)).toEqual(committed);
    } else {
      expect(committed).toEqual(original);
      releaseCommit();
      await expect(result).rejects.toMatchObject({ code: 'constraint', commit: 'not-committed' });
      expect(allRows(f)).toEqual(original);
    }
    await nextTurn();
    expect(observed.mock.calls.map(([, input]) => input.action)).toEqual(['wake', 'scan']);
    expect(f.db.sqlite.pragma('query_only', { simple: true })).toBe(1);
    await closing;
    expect(closed).toBe(true);
    getControlStoreWorkerClient().reopenWorkspaceMutations(f.db.dataRoot, definition.workspaceId);
    const freeze = await getControlStoreWorkerClient().tryFreezeWorkspace(
      f.db.dataRoot,
      definition.workspaceId,
      () => []
    );
    expect(freeze.status).toBe('frozen');
    if (freeze.status === 'frozen') freeze.release();
  }
);
