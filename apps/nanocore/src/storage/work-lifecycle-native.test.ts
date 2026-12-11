import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { expect, it, onTestFinished } from 'vitest';
import {
  readDurableOriginalCommitByKey,
  readDurableOriginalCommitByRequestId,
} from './lifecycle-commit-p03.js';
import { controlProductEntries } from './schema/work-product.js';
import {
  admitTurnWithThreadBindingInTransaction,
  settleWorkItemInTransaction,
  transitionTurnLifecycleInTransaction,
  updateThreadBindingConditionallyInTransaction,
  type WorkTurnLifecycleEdgeId,
} from './work-lifecycle-native.js';
import { claimWorkspaceAgentTurn } from './workspace-agent-native.js';

const now = '2026-11-21T00:00:00.000Z';
const threadId = 'thread';

function workspace(threadRecord = {}) {
  const root = mkdtempSync(join(tmpdir(), 'openkit-work-lifecycle-'));
  const path = join(root, 'ws_workspace.gen_1.sqlite');
  const open = () => {
    const sqlite = new Database(path);
    sqlite.pragma('foreign_keys = ON');
    return sqlite;
  };
  let db = open();
  onTestFinished(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  migrate(drizzle(db), {
    migrationsFolder: fileURLToPath(new URL('../../drizzle/workspace/', import.meta.url)),
  });
  db.exec(
    "INSERT INTO control_workspaces (id, schema_version, revision, record_json) VALUES ('workspace', 1, 1, '{}')"
  );
  db.prepare(`INSERT INTO control_threads (id, workspace_id, status, schema_version, revision, record_json)
    VALUES (?, 'workspace', 'active', 1, 1, ?)`).run(threadId, JSON.stringify(threadRecord));
  return {
    get db() {
      return db;
    },
    reopen() {
      db.close();
      db = open();
    },
    seedTurn(turnId: string, status = 'pending') {
      db.prepare(`INSERT INTO control_turns (id, thread_id, status, schema_version, revision, record_json)
        VALUES (?, ?, ?, 1, 1, ?)`).run(turnId, threadId, status, JSON.stringify({ status }));
    },
    turn(turnId: string) {
      return db.prepare('SELECT status, revision FROM control_turns WHERE id = ?').get(turnId);
    },
    binding() {
      return JSON.parse(
        db
          .prepare(
            "SELECT json_extract(record_json, '$.threadBinding') FROM control_threads WHERE id = ?"
          )
          .pluck()
          .get(threadId) as string
      );
    },
  };
}

const admission = (turnId: string, expectedThreadRevision: number) => ({
  threadId,
  turnId,
  expectedThreadRevision,
  expectedTurnRevision: 1,
  harnessKind: 'codex',
  sessionRef: null,
  liveAuthority: true,
  timestamp: now,
});

it('T1 verifies the existing scoped Agent claim and only the owning terminal Turn releases it', () => {
  const w = workspace();
  const scope = {
    threadId,
    scopeKind: 'chat',
    scopeRef: threadId,
    originalKey: 'chat-request',
  } as const;
  const key = JSON.stringify(['workspace', 1, 'chat', threadId]);
  const agent = () =>
    JSON.parse(
      w.db
        .prepare('SELECT agent_scopes_json FROM control_threads WHERE id=?')
        .pluck()
        .get(threadId) as string
    )[key];
  w.db.transaction(() => {
    const binding = claimWorkspaceAgentTurn(w.db, 'workspace', scope, 'first');
    w.db
      .prepare(`INSERT INTO control_turns (id, thread_id, status, schema_version, revision, record_json)
      VALUES ('first', ?, 'pending', 1, 1, ?)`)
      .run(threadId, JSON.stringify({ status: 'pending', agentScope: binding }));
  })();
  w.reopen();
  expect(agent()).toMatchObject({ state: 'Active', revision: 1, active_turn_id: 'first' });
  expect(() =>
    w.db.transaction(() => claimWorkspaceAgentTurn(w.db, 'workspace', scope, 'second'))()
  ).toThrow('free Turn slot');
  w.db.exec(`INSERT INTO control_threads (id, workspace_id, status, schema_version, revision, record_json)
    VALUES ('segment', 'workspace', 'active', 1, 1, '{}');
    INSERT INTO control_turns (id, thread_id, status, schema_version, revision, record_json)
    SELECT 'other', 'segment', status, schema_version, revision, record_json FROM control_turns WHERE id='first'`);
  expect(() =>
    admitTurnWithThreadBindingInTransaction(w.db, { ...admission('other', 1), threadId: 'segment' })
  ).toThrow('already owned');
  expect(w.turn('other')).toEqual({ status: 'pending', revision: 1 });
  admitTurnWithThreadBindingInTransaction(w.db, admission('first', 1));
  expect(agent()).toMatchObject({ revision: 1, active_turn_id: 'first' });
  transitionTurnLifecycleInTransaction(w.db, {
    threadId,
    turnId: 'first',
    edgeId: 'T9',
    expectedTurnRevision: 2,
    liveAuthority: true,
    timestamp: now,
  });
  w.reopen();
  expect(agent()).toMatchObject({ revision: 2, active_turn_id: null });
});

it('G1/SC-50+SC-67: after reopen T1 refuses a selection made before the prior run supplied its session', () => {
  const w = workspace({
    threadBinding: { harnessKind: 'codex', sessionRef: null, currentRun: 'prior' },
  });
  w.seedTurn('prior', 'completed');
  w.seedTurn('next');
  const stale = admission('next', 1);
  updateThreadBindingConditionallyInTransaction(w.db, {
    threadId,
    expectedThreadRevision: 1,
    expectedCurrentRun: 'prior',
    expectedHarnessKind: 'codex',
    nextSessionRef: 'sx',
    timestamp: now,
  });
  w.reopen();
  expect(() => admitTurnWithThreadBindingInTransaction(w.db, stale)).toThrow('revision conflict');
  expect(w.turn('next')).toEqual({ status: 'pending', revision: 1 });
  expect(w.binding()).toMatchObject({ currentRun: 'prior', sessionRef: 'sx' });
  expect(readDurableOriginalCommitByRequestId(w.db, 'next')).toBeNull();
});

it('T1/S-1: binding rollback is atomic and the original admission survives later terminal publication', () => {
  const w = workspace();
  w.seedTurn('first');
  w.db.exec(`CREATE TRIGGER refuse_thread_binding BEFORE UPDATE ON control_threads
    BEGIN SELECT RAISE(ABORT, 'fixture binding publication failed'); END`);
  expect(() => admitTurnWithThreadBindingInTransaction(w.db, admission('first', 1))).toThrow(
    'fixture binding publication failed'
  );
  expect(w.turn('first')).toEqual({ status: 'pending', revision: 1 });
  expect(readDurableOriginalCommitByRequestId(w.db, 'first')).toBeNull();
  w.db.exec('DROP TRIGGER refuse_thread_binding');
  admitTurnWithThreadBindingInTransaction(w.db, admission('first', 1));
  w.reopen();
  expect(w.turn('first')).toEqual({ status: 'running', revision: 2 });
  expect(w.binding()).toMatchObject({ currentRun: 'first', harnessKind: 'codex' });
  const retained = readDurableOriginalCommitByRequestId(w.db, 'first');
  expect(retained).toMatchObject({
    originalKey: 'turn-admit:first:1',
    edgeId: 'T1',
    committedState: 'Running',
  });
  expect(JSON.parse(retained!.intentJson)).toMatchObject({
    threadId,
    turnId: 'first',
    threadRevision: 2,
    turnRevision: 2,
  });
  transitionTurnLifecycleInTransaction(w.db, {
    threadId,
    turnId: 'first',
    edgeId: 'T9',
    expectedTurnRevision: 2,
    liveAuthority: true,
    timestamp: '2026-11-21T00:00:01.000Z',
  });
  w.reopen();
  expect(w.turn('first')).toEqual({ status: 'completed', revision: 3 });
  expect(readDurableOriginalCommitByKey(w.db, 'turn-admit:first:1')).toEqual(retained);
});

it.each([
  ['T2', 'pending', 'failed', 'Failed'],
  ['T3', 'pending', 'cancelled', 'Cancelled'],
  ['T9', 'running', 'completed', 'Completed'],
  ['T10', 'running', 'failed', 'Failed'],
] as const)(
  '%s: exact original Turn transition persists terminal state and its receipt once',
  (edgeId, from, status, modelStatus) => {
    const w = workspace();
    const turnId = 'turn';
    w.seedTurn(turnId, from);
    const input = {
      threadId,
      turnId,
      edgeId,
      expectedTurnRevision: 1,
      liveAuthority: true,
      timestamp: now,
    };
    expect(() =>
      transitionTurnLifecycleInTransaction(w.db, { ...input, expectedTurnRevision: 2 })
    ).toThrow('precondition mismatch');
    expect(w.turn(turnId)).toEqual({ status: from, revision: 1 });
    expect(transitionTurnLifecycleInTransaction(w.db, input)).toEqual({ turnRevision: 2, status });
    w.reopen();
    expect(transitionTurnLifecycleInTransaction(w.db, input)).toEqual({ turnRevision: 2, status });
    expect(readDurableOriginalCommitByRequestId(w.db, turnId)).toMatchObject({
      edgeId,
      committedState: modelStatus,
    });
  }
);

it.each([
  ['completed', 'I1'],
  ['failed', 'I2'],
] as const)(
  'T13: in_progress Item blocks cancellation until %s settles via %s',
  (outcome, edgeId) => {
    const w = workspace();
    const turnId = 'turn';
    const itemId = 'item';
    w.seedTurn(turnId, 'running');
    const turn = { threadId, turnId, liveAuthority: true, timestamp: now };
    transitionTurnLifecycleInTransaction(w.db, {
      ...turn,
      edgeId: 'T12',
      expectedTurnRevision: 1,
    });
    drizzle(w.db)
      .insert(controlProductEntries)
      .values({
        kind: 'item',
        turnId,
        sequence: 1,
        id: itemId,
        revision: 1,
        schemaVersion: 1,
        contentJson: '{}',
        identityJson: '{}',
        readMetadataJson: JSON.stringify({ status: 'in_progress' }),
      })
      .run();
    const cancel = { ...turn, edgeId: 'T13', expectedTurnRevision: 2 } as const;

    expect(() => transitionTurnLifecycleInTransaction(w.db, cancel)).toThrow(
      'requires every Open Item to settle'
    );
    expect(w.turn(turnId)).toEqual({ status: 'running', revision: 2 });
    w.db.transaction(() => {
      expect(
        settleWorkItemInTransaction(w.db, {
          turnId,
          itemId,
          outcome,
          contentDigest: 'sha256:fixture',
          timestamp: now,
        })
      ).toBe('settled');
      expect(transitionTurnLifecycleInTransaction(w.db, cancel)).toEqual({
        turnRevision: 3,
        status: 'cancelled',
      });
    })();
    w.reopen();
    expect(readDurableOriginalCommitByKey(w.db, `item-settle:${turnId}:${itemId}`)).toMatchObject({
      edgeId,
    });
    expect(w.turn(turnId)).toEqual({ status: 'cancelled', revision: 3 });
  }
);

it('v3.1 removes T8: a Running Turn cannot take the retired edge', () => {
  const w = workspace();
  w.seedTurn('turn', 'running');
  expect(() =>
    transitionTurnLifecycleInTransaction(w.db, {
      threadId,
      turnId: 'turn',
      edgeId: 'T8' as WorkTurnLifecycleEdgeId,
      expectedTurnRevision: 1,
      liveAuthority: true,
      timestamp: now,
    })
  ).toThrow('T8 is removed');
  expect(w.turn('turn')).toEqual({ status: 'running', revision: 1 });
});
