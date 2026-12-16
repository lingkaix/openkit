import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { expect, it, onTestFinished, vi } from 'vitest';
import { projectTurnStatus, TurnStateSchema } from './retained-work-metadata-v1.js';
import { controlThreads, controlTurns, controlWorkspaces } from './schema/work-product.js';
import {
  admitTurnWithThreadBindingInTransaction,
  transitionTurnLifecycleInTransaction,
} from './work-lifecycle-native.js';

vi.mock('node:worker_threads', async (load) => ({
  ...(await load<typeof import('node:worker_threads')>()),
  isMainThread: false,
}));

const metadata = { schemaVersion: 1, revision: 1, recordJson: '{}' };
function baseline(kind: 'workspace' | 'services/server-work') {
  const sqlite = new Database(':memory:');
  onTestFinished(() => {
    sqlite.close();
  });
  const db = drizzle(sqlite);
  migrate(db, {
    migrationsFolder: fileURLToPath(new URL(`../../drizzle/${kind}/`, import.meta.url)),
  });
  const workspaceId = kind === 'workspace' ? 'workspace' : null;
  if (workspaceId)
    db.insert(controlWorkspaces)
      .values({ ...metadata, id: workspaceId })
      .run();
  for (const id of ['thread', 'other'])
    db.insert(controlThreads)
      .values({ ...metadata, id, workspaceId, status: 'active' })
      .run();
  function insert(status: string, id: string, record = {}, threadId = 'thread') {
    db.insert(controlTurns)
      .values({
        ...metadata,
        id,
        threadId,
        status,
        recordJson: JSON.stringify(record),
      })
      .run();
  }
  return { sqlite, db, insert };
}

for (const kind of ['workspace', 'services/server-work'] as const) {
  it.each(['Queued', 'Running', 'Waiting', 'Cancelling'])(
    `${kind} reserves a Thread for %s and excludes a second live admission`,
    (state) => {
      const { insert, sqlite } = baseline(kind);
      insert('Completed', 'past');
      insert('Failed', 'failed');
      insert('Cancelled', 'cancelled', { terminalReason: 'interrupted' });
      insert(state, 'live');
      expect(() => insert('Queued', 'second')).toThrow(/UNIQUE.*thread_id/);
      // F3 leaves the live Turn exclusion with its Thread and launch evidence with T1.
      expect(
        (sqlite.pragma('table_info(control_turns)') as { name: string }[]).map(
          (column) => column.name
        )
      ).not.toContain('launch_id');
      insert('Waiting', 'independent', {}, 'other');
    }
  );
  it(`${kind} refuses public literals, copied state, copied launch and ambiguous cancellation`, () => {
    const { insert } = baseline(kind);
    expect(() => insert('running', 'bad')).toThrow(/CHECK/);
    for (const record of [
      { status: 'running' },
      { lifecycleState: 'Running' },
      { launchId: null },
    ]) {
      expect(() => insert('Running', 'bad', record)).toThrow(/CHECK/);
    }
    expect(() => insert('Cancelled', 'bad')).toThrow(/CHECK/);
  });
}

it.each(['T11', 'T13'] as const)(
  '%s replays the original public outcome with one frozen Turn and the reentered run',
  (terminal) => {
    const { sqlite, db, insert } = baseline('workspace');
    insert('Queued', 'turn');
    const common = {
      threadId: 'thread',
      turnId: 'turn',
      liveAuthority: true,
      timestamp: '2026-12-12T00:00:00.000Z',
    };
    const admit = (expectedThreadRevision: number, expectedTurnRevision: number) =>
      admitTurnWithThreadBindingInTransaction(sqlite, {
        ...common,
        expectedTurnRevision,
        expectedThreadRevision,
        harnessKind: 'codex',
        sessionRef: null,
        participantClaimRef: `claim-${expectedTurnRevision}`,
      });
    const first = admit(1, 1);
    const edge = (edgeId: 'T4' | 'T5' | 'T12' | 'T11' | 'T13', expectedTurnRevision: number) =>
      transitionTurnLifecycleInTransaction(sqlite, {
        ...common,
        edgeId,
        expectedTurnRevision,
        ...(edgeId === 'T11' ? { publicStatus: 'interrupted' as const } : {}),
      });
    const row = () => db.select().from(controlTurns).get()!;
    const waiting = edge('T4', first.turnRevision);
    expect(row().status).toBe('Waiting');
    const queued = edge('T5', waiting.turnRevision);
    expect(row().status).toBe('Queued');
    const next = admit(first.threadRevision, queued.turnRevision);
    expect(row().status).toBe('Running');
    const revision =
      terminal === 'T13' ? edge('T12', next.turnRevision).turnRevision : next.turnRevision;
    if (terminal === 'T13') expect(row().status).toBe('Cancelling');
    const outcome = edge(terminal, revision);
    const sealed = row();
    expect(sealed).toMatchObject({
      status: 'Cancelled',
      revision: revision + 1,
    });
    const record = JSON.parse(sealed.recordJson);
    expect(record.runOccurrenceId).toEqual(expect.any(String));
    expect(record.runOccurrenceId).not.toBe(common.turnId);
    for (const key of ['status', 'lifecycleState', 'launchId'])
      expect(record).not.toHaveProperty(key);
    expect(outcome.status).toBe(terminal === 'T11' ? 'interrupted' : 'cancelled');
    expect(projectTurnStatus(TurnStateSchema.parse(sealed.status), record.terminalReason)).toBe(
      outcome.status
    );
    expect(edge(terminal, revision)).toEqual(outcome);
    expect(row()).toEqual(sealed);
  }
);

it.each([
  ['T2', 'Queued', 'Failed', 'failed'],
  ['T3', 'Queued', 'Cancelled', 'cancelled'],
  ['T6', 'Waiting', 'Failed', 'failed'],
  ['T7', 'Waiting', 'Cancelled', 'cancelled'],
  ['T9', 'Running', 'Completed', 'completed'],
  ['T10', 'Running', 'Failed', 'failed'],
] as const)(
  '%s releases the Thread and replays after a later admission on reopen',
  (edgeId, from, to, status) => {
    const { sqlite, db, insert } = baseline('workspace');
    insert(from, 'original');
    const input = {
      threadId: 'thread',
      turnId: 'original',
      edgeId,
      expectedTurnRevision: 1,
      liveAuthority: true,
      timestamp: '2026-12-12T00:00:00.000Z',
    };
    expect(transitionTurnLifecycleInTransaction(sqlite, input)).toEqual({
      turnRevision: 2,
      status,
    });
    expect(db.select().from(controlTurns).get()).toMatchObject({ status: to, revision: 2 });
    insert('Queued', 'successor');
    const reopened = new Database(sqlite.serialize());
    onTestFinished(() => {
      reopened.close();
    });
    const snapshot = () =>
      drizzle(reopened).select().from(controlTurns).orderBy(controlTurns.id).all();
    const before = snapshot();
    expect(transitionTurnLifecycleInTransaction(reopened, input)).toEqual({
      turnRevision: 2,
      status,
    });
    expect(snapshot()).toEqual(before);
  }
);
