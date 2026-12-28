// openkit-test-platform: posix
import Database from 'better-sqlite3';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { pauseAgentWork } from '../test-support/agent-work-pause.js';
import { disposeCores, ok, startCore } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  endOfTask,
  openBeforeTheHost,
  readTask,
  seedWorkers,
  startTask,
  type WorkerSeed,
} from '../test-support/outside-host.js';
import { workspaceDbPath } from './db.js';
import { coreDbPath } from './fs-layout.js';

let provider: ModelProvider;
let seed: WorkerSeed;
beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
}, 300_000);

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

function waitingTurn(root: string, workspaceId: string, turnId: string) {
  const core = new Database(coreDbPath(root), { readonly: true });
  try {
    const workspace = new Database(workspaceDbPath(root, workspaceId), { readonly: true });
    try {
      const turn = workspace.prepare('SELECT status FROM control_turns WHERE id = ?').get(turnId);
      expect(turn).toEqual({ status: 'Queued' });
      const rows = core
        .prepare(
          `SELECT a.queue_entry_id, a.status, e.attempt_id, e.launch_id, e.phase, e.disposition, e.binding_ref
         FROM scheduler_admission_entries a JOIN scheduler_execution_attempts e USING (queue_entry_id, workspace_id, thread_id, turn_id)
         WHERE a.workspace_id = ? AND a.turn_id = ?`
        )
        .all(workspaceId, turnId);
      expect(rows).toMatchObject([
        { status: 'admitted', phase: 'open', disposition: 'not_accepted', binding_ref: null },
      ]);
      return rows;
    } finally {
      workspace.close();
    }
  } finally {
    core.close();
  }
}

// A-RUN-7/16/24/25, A-POL-39/75. Only a stopped copy can have inconsistent normalized Policy evidence.
it('preserves the same paused attempts while Policy is unreadable and launches only the surviving Turn after repair', async () => {
  const { workspaceId, administrator, owner } = seed.team;
  const { core, host } = await openBeforeTheHost(seed);
  const first = await startTask(core, workspaceId, owner);
  const second = await startTask(core, workspaceId, owner);
  await pauseAgentWork(core, administrator, true);
  await core.stop();
  const { dataRoot } = core;
  const attempts = () =>
    [first, second].map((task) => waitingTurn(dataRoot, workspaceId, task.turnId));
  const before = attempts();
  const damage = new Database(coreDbPath(dataRoot), { fileMustExist: true });
  try {
    expect(
      damage
        .prepare(
          `INSERT INTO policy_revision_groups (scope_kind, scope_id, revision_id, group_ordinal, group_id)
       SELECT scope_kind, scope_id, revision_id, 1, 'unadmitted-hand-edit' FROM policy_heads
       WHERE scope_kind = 'server' AND scope_id = 'server'`
        )
        .run().changes
    ).toBe(1);
  } finally {
    damage.close();
  }
  const paused = await startCore({ dataRoot, mode: 'server', identified: true });
  expect(attempts()).toEqual(before);
  expect(host.turns).toEqual([]);
  ok(
    await paused.call(
      'turn.interrupt',
      { workspaceId, threadId: first.threadId, turnId: first.turnId },
      owner.session
    )
  );
  await paused.stop();

  const repair = new Database(coreDbPath(dataRoot), { fileMustExist: true });
  try {
    // Undo only the injected row on the stopped copy, keeping the interruption and the
    // exact immutability guard. No running Core observes the intermediate schema.
    repair.transaction(() => {
      const guard = repair
        .prepare(
          "SELECT sql FROM sqlite_schema WHERE type='trigger' AND name='policy_revision_groups_no_delete'"
        )
        .pluck()
        .get();
      if (typeof guard !== 'string') throw new Error('Missing Policy group immutability trigger.');
      repair.exec('DROP TRIGGER policy_revision_groups_no_delete');
      expect(
        repair
          .prepare(
            `DELETE FROM policy_revision_groups WHERE scope_kind = 'server' AND scope_id = 'server'
       AND group_id = 'unadmitted-hand-edit' AND group_ordinal = 1`
          )
          .run().changes
      ).toBe(1);
      repair.exec(guard);
    })();
  } finally {
    repair.close();
  }
  const resumed = await startCore({ dataRoot, mode: 'server', identified: true });
  expect(waitingTurn(dataRoot, workspaceId, second.turnId)).toEqual(before[1]);
  expect((await readTask(resumed, first, owner)).status).toMatch(/cancelled|interrupted/);
  expect((await readTask(resumed, second, owner)).status).toBe('pending');
  await host.connect();
  await pauseAgentWork(resumed, administrator, false);
  expect((await endOfTask(resumed, host, second, owner)).status).toBe('completed');
  expect(host.turns.map(({ lineage }) => lineage.turnId)).toEqual([second.turnId]);
  await host.disconnect();
  await resumed.stop();
}, 240_000);

// A-RUN-7/16. A valid message with a different admission is not the admitted request.
it('refuses a changed scheduler input digest before starting a Worker after restart', async () => {
  const { workspaceId, owner } = seed.team;
  const { core, host } = await openBeforeTheHost(seed);
  const task = await startTask(core, workspaceId, owner);
  await core.stop();
  const { dataRoot } = core;
  const before = waitingTurn(dataRoot, workspaceId, task.turnId);
  const db = new Database(coreDbPath(dataRoot), { fileMustExist: true });
  try {
    expect(
      db
        .prepare(
          'UPDATE scheduler_admission_entries SET input_digest = ? WHERE turn_id = ? AND input_digest <> ?'
        )
        .run('0'.repeat(64), task.turnId, '0'.repeat(64)).changes
    ).toBe(1);
  } finally {
    db.close();
  }
  expect(waitingTurn(dataRoot, workspaceId, task.turnId)).toEqual(before);
  const restarted = await startCore({ dataRoot, mode: 'server', identified: true });
  await host.connect();
  expect(await endOfTask(restarted, host, task, owner)).toMatchObject({
    status: 'failed',
    error: { code: 'recovery_required' },
  });
  expect(host.turns).toEqual([]);
  expect(host.given).toEqual([]);
  await host.disconnect();
  await restarted.stop();
}, 240_000);
