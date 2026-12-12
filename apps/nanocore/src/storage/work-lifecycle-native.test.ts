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
import { publishedTurnState } from './retained-work-metadata-v1.js';
import {
  admitTurnWithThreadBindingInTransaction,
  transitionTurnLifecycleInTransaction,
  updateThreadBindingConditionallyInTransaction,
  type WorkTurnLifecycleEdgeId,
} from './work-lifecycle-native.js';
import { claimWorkspaceAgentTurn } from './workspace-agent-native.js';
import {
  admitWorkspaceTask,
  beginWorkspaceTaskStop,
  readWorkspaceTasks,
} from './workspace-task-native.js';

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
        VALUES (?, ?, ?, 1, 1, ?)`).run(turnId, threadId, publishedTurnState(status), '{}');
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
      VALUES ('first', ?, 'Queued', 1, 1, ?)`)
      .run(threadId, JSON.stringify({ agentScope: binding }));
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
  expect(w.turn('other')).toEqual({ status: 'Queued', revision: 1 });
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
  expect(w.turn('next')).toEqual({ status: 'Queued', revision: 1 });
  expect(w.binding()).toMatchObject({ currentRun: 'prior', sessionRef: 'sx' });
  expect(readDurableOriginalCommitByRequestId(w.db, 'next')).toBeNull();
});

it('G1/T1: a fresh Thread revision cannot repair the reservation’s stale null requested session', () => {
  const w = workspace({
    threadBinding: { harnessKind: 'codex', sessionRef: null, currentRun: 'prior' },
  });
  w.seedTurn('prior', 'completed');
  w.seedTurn('next');
  const reservedSelection = admission('next', 1);
  const revision = updateThreadBindingConditionallyInTransaction(w.db, {
    threadId,
    expectedThreadRevision: 1,
    expectedCurrentRun: 'prior',
    expectedHarnessKind: 'codex',
    nextSessionRef: 'original-native-session',
    timestamp: now,
  });
  w.reopen();
  const retained = w.binding();
  expect(retained).toMatchObject({ currentRun: 'prior', sessionRef: 'original-native-session' });
  // Refresh only the CAS revision; do not replace the already reserved session selection.
  expect
    .soft(() =>
      admitTurnWithThreadBindingInTransaction(w.db, {
        ...reservedSelection,
        expectedThreadRevision: revision,
      })
    )
    .toThrow(/session|selection|reservation/i);
  expect(w.turn('next')).toEqual({ status: 'Queued', revision: 1 });
  expect(w.binding()).toEqual(retained);
  expect(readDurableOriginalCommitByRequestId(w.db, 'next')).toBeNull();
});

it('T1/K3: a Queued Turn cannot activate after its exact Task stops admitting work', () => {
  const w = workspace();
  const scope = {
    threadId,
    scopeKind: 'task',
    scopeRef: 'original-task',
    originalKey: 'original-task-command',
  } as const;
  w.db.transaction(() => {
    const binding = claimWorkspaceAgentTurn(w.db, 'workspace', scope, 'next');
    admitWorkspaceTask(w.db, 'workspace', scope, binding.scopeKey);
    w.db
      .prepare(`INSERT INTO control_turns (id, thread_id, status, schema_version, revision, record_json)
      VALUES ('next', ?, 'Queued', 1, 1, ?)`)
      .run(threadId, JSON.stringify({ agentScope: binding }));
    const [task] = readWorkspaceTasks(w.db, 'workspace', threadId);
    beginWorkspaceTaskStop(w.db, task!, {
      target: 'Cancelled',
      reason: 'Fixture cancel',
      originalKey: 'stop-command',
      timestamp: now,
      workspaceObligations: [],
    });
  })();
  w.reopen();
  expect(readWorkspaceTasks(w.db, 'workspace', threadId)).toMatchObject([{ state: 'Stopping' }]);
  expect(() => admitTurnWithThreadBindingInTransaction(w.db, admission('next', 1))).toThrow(/Task/);
  expect(w.turn('next')).toEqual({ status: 'Queued', revision: 1 });
  expect(readDurableOriginalCommitByRequestId(w.db, 'next')).toBeNull();
});

it('T5/T1: a requeued Turn has a distinct run binding without replacing its first Running receipt', () => {
  const w = workspace();
  w.seedTurn('turn');
  const first = admitTurnWithThreadBindingInTransaction(w.db, {
    ...admission('turn', 1),
    participantClaimRef: 'original-claim',
  });
  const oldBinding = w.binding();
  const firstKey = 'turn-admit:turn:1';
  const original = readDurableOriginalCommitByKey(w.db, firstKey);
  expect(original).toMatchObject({ edgeId: 'T1', committedState: 'Running' });
  const transition = (edgeId: 'T4' | 'T5', expectedTurnRevision: number) =>
    transitionTurnLifecycleInTransaction(w.db, {
      turnId: 'turn',
      threadId,
      edgeId,
      expectedTurnRevision,
      liveAuthority: true,
      timestamp: now,
    });
  const waiting = transition('T4', first.turnRevision);
  const queued = transition('T5', waiting.turnRevision);
  expect(w.turn('turn')).toEqual({ status: 'Queued', revision: queued.turnRevision });
  expect(queued.turnRevision).toBe(first.turnRevision + 2);
  const restarted = admitTurnWithThreadBindingInTransaction(w.db, {
    ...admission('turn', first.threadRevision),
    expectedTurnRevision: queued.turnRevision,
    participantClaimRef: 'next-claim',
  });
  w.reopen();
  expect(w.turn('turn')).toEqual({ status: 'Running', revision: restarted.turnRevision });
  expect(readDurableOriginalCommitByKey(w.db, firstKey)).toEqual(original);
  const next = readDurableOriginalCommitByKey(w.db, `turn-admit:turn:${queued.turnRevision}`);
  expect(next).toMatchObject({ edgeId: 'T1', committedState: 'Running' });
  expect(JSON.parse(original!.intentJson)).toMatchObject({
    participantClaimRef: 'original-claim',
    runOccurrenceId: oldBinding.currentRun,
  });
  expect(JSON.parse(next!.intentJson)).toMatchObject({
    participantClaimRef: 'next-claim',
    runOccurrenceId: w.binding().currentRun,
  });
  expect(w.binding()).not.toHaveProperty('participantClaimRef');
  expect(w.binding().currentRun).not.toBe(oldBinding.currentRun);
});

it('T11/L0: interruption retains the exact Running admission rather than requeueing it', () => {
  const w = workspace();
  w.seedTurn('turn');
  const first = admitTurnWithThreadBindingInTransaction(w.db, admission('turn', 1));
  const admitted = readDurableOriginalCommitByKey(w.db, 'turn-admit:turn:1');
  expect(admitted).toMatchObject({ edgeId: 'T1', committedState: 'Running' });
  const binding = w.binding();
  w.reopen();
  const interrupt = {
    threadId,
    turnId: 'turn',
    edgeId: 'T11',
    expectedTurnRevision: first.turnRevision,
    liveAuthority: true,
    publicStatus: 'interrupted',
    timestamp: now,
  } as const;
  const result = transitionTurnLifecycleInTransaction(w.db, interrupt);
  w.reopen();
  expect(w.turn('turn')).toEqual({ revision: first.turnRevision + 1, status: 'Cancelled' });
  expect(
    w.db
      .prepare("SELECT json_extract(record_json, '$.terminalReason') FROM control_turns WHERE id=?")
      .pluck()
      .get('turn')
  ).toBe('interrupted');
  expect(transitionTurnLifecycleInTransaction(w.db, interrupt)).toEqual(result);
  expect(readDurableOriginalCommitByKey(w.db, 'turn-admit:turn:1')).toEqual(admitted);
  expect(w.binding()).toEqual(binding);
});

it('T1/S-1: binding rollback is atomic and the original admission survives later terminal publication', () => {
  const w = workspace();
  w.seedTurn('first');
  w.db.exec(`CREATE TRIGGER refuse_thread_binding BEFORE UPDATE ON control_threads
    BEGIN SELECT RAISE(ABORT, 'fixture binding publication failed'); END`);
  expect(() => admitTurnWithThreadBindingInTransaction(w.db, admission('first', 1))).toThrow(
    'fixture binding publication failed'
  );
  expect(w.turn('first')).toEqual({ status: 'Queued', revision: 1 });
  expect(readDurableOriginalCommitByRequestId(w.db, 'first')).toBeNull();
  w.db.exec('DROP TRIGGER refuse_thread_binding');
  admitTurnWithThreadBindingInTransaction(w.db, admission('first', 1));
  w.reopen();
  expect(w.turn('first')).toEqual({ status: 'Running', revision: 2 });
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
  expect(w.turn('first')).toEqual({ status: 'Completed', revision: 3 });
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
    expect(w.turn(turnId)).toEqual({
      status: from === 'pending' ? 'Queued' : 'Running',
      revision: 1,
    });
    expect(transitionTurnLifecycleInTransaction(w.db, input)).toEqual({ turnRevision: 2, status });
    w.reopen();
    expect(transitionTurnLifecycleInTransaction(w.db, input)).toEqual({ turnRevision: 2, status });
    expect(readDurableOriginalCommitByRequestId(w.db, turnId)).toMatchObject({
      edgeId,
      committedState: modelStatus,
    });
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
  expect(w.turn('turn')).toEqual({ status: 'Running', revision: 1 });
});
