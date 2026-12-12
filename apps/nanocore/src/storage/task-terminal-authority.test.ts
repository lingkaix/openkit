import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import {
  executeGoalOperation,
  listExportableGoalState,
  readGoalView,
} from '../runtime/goal-owner.js';
import {
  createTestStore,
  disposeTestStore,
  shutdownTestStoreWorker,
} from '../test-support/store.js';
import { openWorkspaceDb } from './db.js';
import { goalCardTasks } from './schema/goals.js';

it('commits the Turn and one linked Goal wake together across rollback and cold replay', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'turn-authority-'));
  const store = createTestStore({ dataRoot });
  const { id: workspaceId } = await store.createWorkspace('Turn authority');
  let db = openWorkspaceDb(dataRoot, workspaceId);
  onTestFinished(() => disposeTestStore(dataRoot, db));
  const userId = 'usr_00000000-0000-7000-8000-000000000001';
  const result = await executeGoalOperation(
    'goal.create',
    { workspaceId, requestId: '99999999-9999-4999-8999-999999999999', intent: 'Design' },
    { actor: { kind: 'local', userId } },
    store,
    db
  );
  const goalId = result.goal!.goalId;
  const { id: threadId } = await store.createThread(workspaceId, 'Task');
  const link = { threadId, goalId, cardId: 'gc_terminal' };
  db.db
    .insert(goalCardTasks)
    .values({
      ...link,
      payloadJson: JSON.stringify({ ...link, planVersionId: 'gp_terminal', cardRevision: 0 }),
    })
    .run();
  const turn = await store.createTurn(workspaceId, threadId, 'Design', {
    kind: 'user',
    id: userId,
  });
  const revision = () => readGoalView(store, db, goalId).goal!.changeRevision;
  const before = revision();
  const patch = { status: 'completed' as const, completedAt: new Date().toISOString() };
  db.sqlite.exec(
    "CREATE TRIGGER refuse_goal_wake BEFORE UPDATE ON goals BEGIN SELECT RAISE(ABORT,'refused goal wake'); END"
  );
  await expect(store.updateTurn(turn.id, patch)).rejects.toMatchObject({ commit: 'not-committed' });
  expect(store.getTurnById(turn.id).status).toBe('running');
  expect(revision()).toBe(before);
  db.sqlite.exec('DROP TRIGGER refuse_goal_wake');
  await store.updateTurn(turn.id, patch);
  expect(revision()).toBe(before + 1);
  await shutdownTestStoreWorker();
  db.sqlite.close();
  db = openWorkspaceDb(dataRoot, workspaceId);
  const reopened = createTestStore({ dataRoot });
  expect(reopened.getTurnById(turn.id)).toMatchObject(patch);
  await reopened.updateTurn(turn.id, patch);
  expect(revision()).toBe(before + 1);
  expect(
    db.sqlite.prepare("SELECT name FROM sqlite_schema WHERE name='task_turn_terminal_facts'").get()
  ).toBeUndefined();
  expect(listExportableGoalState(db)).not.toHaveProperty('terminalFacts');
});
