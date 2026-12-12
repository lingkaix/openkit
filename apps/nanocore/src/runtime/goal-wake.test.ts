import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FsStore } from '../lib/store.js';
import { openCoreDb, openWorkspaceDb } from '../storage/db.js';
import { applyMigrations, applyScopedMigrations } from '../storage/migrate.js';
import { executeGoalOperation, readGoalView } from './goal-owner.js';

describe('Task terminal and Goal wake shared commit', () => {
  it('commits the terminal fact and one wake revision through the installed production hook', async () => {
    const root = mkdtempSync(join(tmpdir(), 'goal-terminal-hook-'));
    const core = openCoreDb(root);
    applyMigrations(core);
    core.sqlite.close();
    const store = new FsStore({ dataRoot: root });
    const ws = await store.createWorkspace('Terminal hook');
    let db = openWorkspaceDb(root, ws.id);
    applyScopedMigrations(db);
    try {
      const view = await executeGoalOperation(
        'goal.create',
        { workspaceId: ws.id, requestId: '66666666-6666-4666-8666-666666666666', intent: 'Design' },
        { actor: { kind: 'local', userId: 'usr_00000000-0000-7000-8000-000000000001' } },
        store,
        db
      );
      const goal = view.goal!;
      const task = await store.createThread(ws.id, 'Task');
      db.sqlite
        .prepare(
          'INSERT INTO goal_card_tasks (thread_id,goal_id,card_id,payload_json) VALUES (?,?,?,?)'
        )
        .run(
          task.id,
          goal.goalId,
          'gc_hook',
          JSON.stringify({
            goalId: goal.goalId,
            cardId: 'gc_hook',
            threadId: task.id,
            planVersionId: 'gp_hook',
            cardRevision: 0,
            admittedAt: new Date().toISOString(),
          })
        );
      const turn = await store.createTurn(ws.id, task.id, 'Design', {
        kind: 'user',
        id: 'usr_00000000-0000-7000-8000-000000000001',
      });
      store.startPendingRequestDelivery({
        openWorkspace: (workspaceId) => openWorkspaceDb(root, workspaceId),
      });
      const before = readGoalView(store, db, goal.goalId).goal!.changeRevision;
      expect(
        db.sqlite.prepare('SELECT status FROM control_turns WHERE id=?').pluck().get(turn.id)
      ).toBe('Running');
      const completed = await store.updateTurn(turn.id, {
        status: 'completed',
        completedAt: new Date().toISOString(),
      });
      await store.updateTurn(turn.id, { status: 'completed', completedAt: completed.completedAt });
      db.sqlite.close();
      db = openWorkspaceDb(root, ws.id);
      applyScopedMigrations(db);
      expect(
        db.sqlite.prepare('SELECT status FROM control_turns WHERE id=?').pluck().get(turn.id)
      ).toBe('Completed');
      const reopened = new FsStore({ dataRoot: root });
      expect(reopened.getTurnById(turn.id).status).toBe('completed');
      expect(readGoalView(reopened, db, goal.goalId).goal).toMatchObject({
        changeRevision: before + 1,
        disposition: null,
      });
      expect(readGoalView(reopened, db, goal.goalId).goal!.changeRevision).toBe(before + 1);
    } finally {
      db.sqlite.close();
    }
  });
});

import { considerGoal } from './goal-coordinator.js';

describe('Coordinator marker admission', () => {
  it('admits one ordinary Turn and acknowledges only its read revision', async () => {
    const root = mkdtempSync(join(tmpdir(), 'goal-turn-'));
    const core = openCoreDb(root);
    applyMigrations(core);
    core.sqlite.close();
    const store = new FsStore({ dataRoot: root });
    const ws = await store.createWorkspace('Coordinator wake');
    const db = openWorkspaceDb(root, ws.id);
    applyScopedMigrations(db);
    try {
      const view = await executeGoalOperation(
        'goal.create',
        { workspaceId: ws.id, requestId: '88888888-8888-4888-8888-888888888888', intent: 'Design' },
        { actor: { kind: 'local', userId: 'usr_00000000-0000-7000-8000-000000000001' } },
        store,
        db
      );
      const goal = view.goal!;
      const turn = await considerGoal(store, db, goal.goalId);
      expect(turn?.agentId).toBe('goal-coordinator');
      expect(store.getTurnLineage(turn!)?.launchId).toBeNull();
      expect(await considerGoal(store, db, goal.goalId)).toBeNull();
      await executeGoalOperation(
        'goal.intent.revise',
        {
          workspaceId: ws.id,
          threadId: goal.threadId,
          goalId: goal.goalId,
          requestId: '77777777-7777-4777-8777-777777777777',
          intent: 'Design only',
          expectedRevision: 0,
        },
        { actor: { kind: 'local', userId: 'usr_00000000-0000-7000-8000-000000000001' } },
        store,
        db
      );
      expect(readGoalView(store, db, goal.goalId).goal!.consideredRevision).toBe(
        goal.changeRevision
      );
      expect(await considerGoal(store, db, goal.goalId)).toBeNull();
      await store.updateTurn(turn!.id, {
        status: 'completed',
        completedAt: new Date().toISOString(),
      });
      const next = await considerGoal(store, db, goal.goalId);
      expect(next?.agentId).toBe('goal-coordinator');
      await store.updateTurn(next!.id, {
        status: 'failed',
        completedAt: new Date().toISOString(),
        error: { code: 'provider_unavailable', message: 'Provider unavailable.' },
      });
      expect(await considerGoal(store, db, goal.goalId)).toBeNull();
      expect(readGoalView(store, db, goal.goalId).goal!.disposition).toBeNull();
    } finally {
      db.sqlite.close();
    }
  });
});
