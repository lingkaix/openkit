// openkit-test-platform: posix
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { disposeCores, ok, stopCores } from '../test-support/core-process.js';
import { dispatchFor, openGoal, patient, planFirst } from '../test-support/goal-work.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import { seedWorkers, type WorkerSeed } from '../test-support/outside-host.js';
import { workspaceGenerationPath } from './fs-layout.js';

let model: ModelProvider;
let seed: WorkerSeed;
beforeAll(async () => {
  model = await startModelProvider();
  seed = await seedWorkers(model);
}, 180_000);
afterEach(async () => {
  await stopCores();
});
afterAll(async () => {
  await disposeCores();
  await model?.close();
});

it.each([
  { evidence: 'matching delivery without a checkpoint', visible: true },
  { evidence: 'no materialization or checkpoint', visible: false },
  { evidence: 'different backend session despite a matching checkpoint', visible: false },
  { evidence: 'missing input snapshot despite a matching checkpoint', visible: false },
])(
  'A-WRK-20, A-STO-30: Task objective with $evidence',
  async ({ evidence, visible }) => {
    const objective = 'Check the original delivery.';
    const goal = await openGoal(seed, model, (view) => {
      const planning = planFirst(view);
      if (planning) return planning;
      const { record, results } = view;
      return record.tasks.length || results.length
        ? { text: 'Waiting.' }
        : dispatchFor(record, objective);
    });
    await goal.decide('goal.plan.approve');
    const worker = await goal.worker();
    const { threadId, turnId } = worker.lineage;
    await expect
      .poll(async () => (await goal.turn(threadId, turnId)).status, patient)
      .toBe('running');
    await worker.finish();
    await expect
      .poll(async () => (await goal.turn(threadId, turnId)).status, patient)
      .toBe('completed');
    const item = (await goal.items(threadId)).find(
      (entry: { type: string; turnId: string }) =>
        entry.turnId === turnId && entry.type === 'user-message'
    );
    const dashboard = async () => ok(await goal.call('thread.dashboard', { threadId }));
    const summary = [{ itemId: item.id, objective }];
    expect((await dashboard()).taskInputs).toEqual(summary);
    await goal.host.disconnect();
    await goal.core().stop();

    const { workspaceId } = goal;
    const workspace = join(goal.core().dataRoot, 'workspaces', workspaceId);
    const root = join(workspace, 'threads', threadId, 'turns', turnId, 'context-package');
    const files = () =>
      Promise.all(
        [`${root}.json`, join(root, 'package.json'), join(root, 'instructions.md')].map((path) =>
          readFile(path, 'utf8')
        )
      );
    const before = await files();
    expect(before[2]).toBe(item.text);
    const record = JSON.parse(before[0]!);
    const db = new Database(workspaceGenerationPath(workspace, workspaceId, 1));
    try {
      const checkpoint = db
        .prepare('SELECT context_digest FROM worker_turn_checkpoints WHERE turn_id = ?')
        .get(turnId);
      expect(checkpoint).toEqual({ context_digest: record.contextPackageDigest });
      const placement = [workspaceId, record.workspaceMaterializationRecordId];
      if (
        evidence === 'matching delivery without a checkpoint' ||
        evidence === 'no materialization or checkpoint'
      ) {
        expect(
          db.prepare('DELETE FROM worker_turn_checkpoints WHERE turn_id = ?').run(turnId).changes
        ).toBe(1);
      }
      if (evidence === 'no materialization or checkpoint') {
        expect(
          db
            .prepare(
              'DELETE FROM workspace_materialization_records WHERE workspace_id = ? AND materialization_record_id = ?'
            )
            .run(...placement).changes
        ).toBe(1);
      } else if (evidence === 'different backend session despite a matching checkpoint') {
        expect(
          db
            .prepare(`UPDATE workspace_materialization_records SET worker_session_id = 'different-session',
        payload_json = json_set(payload_json, '$.workerSessionId', 'different-session')
        WHERE workspace_id = ? AND materialization_record_id = ?`)
            .run(...placement).changes
        ).toBe(1);
      } else if (evidence === 'missing input snapshot despite a matching checkpoint') {
        expect(
          db
            .prepare(
              'DELETE FROM workspace_input_snapshots WHERE workspace_id = ? AND input_snapshot_id = ?'
            )
            .run(workspaceId, record.workspaceInputSnapshotId).changes
        ).toBe(1);
      }
    } finally {
      db.close();
    }
    await goal.restart();
    const shown = await dashboard();
    expect(await files()).toEqual(before);
    expect(await goal.items(threadId)).toContainEqual(item);
    expect(shown.taskInputs).toEqual(visible ? summary : []);
  },
  180_000
);

it.each([
  'another launch snapshot at the expected path',
  'a wrong launch snapshot content digest',
  'a checkpoint naming another request',
])(
  'A-WRK-20, A-STO-30: omit only the disputed Task objective with %s',
  async (disagreement) => {
    const objective = 'Check the original delivery.';
    const nextObjective = 'Review the follow-up.';
    const goal = await openGoal(seed, model, (view) => {
      const planning = planFirst(view);
      if (planning) return planning;
      const { record, results } = view;
      const [task] = record.tasks;
      if (!results.length && !task) return dispatchFor(record, objective);
      if (!results.length && task?.turns.length === 1 && task.turns[0].completedAt)
        return dispatchFor(record, nextObjective, { threadId: task.threadId });
      return { text: 'Waiting.' };
    });
    await goal.decide('goal.plan.approve');
    const first = await goal.worker();
    const { threadId, turnId } = first.lineage;
    const finish = async (worker: typeof first) => {
      const status = async () => (await goal.turn(threadId, worker.lineage.turnId)).status;
      await expect.poll(status, patient).toBe('running');
      await worker.finish();
      await expect.poll(status, patient).toBe('completed');
    };
    await finish(first);
    const next = await goal.worker([first]);
    expect(next.lineage.threadId).toBe(threadId);
    const nextId = next.lineage.turnId;
    expect(nextId).not.toBe(turnId);
    await finish(next);

    const items = await goal.items(threadId);
    const message = (id: string) =>
      items.find(
        (item: { type: string; turnId: string }) =>
          item.type === 'user-message' && item.turnId === id
      );
    const original = message(turnId);
    const followUp = message(nextId);
    const kept = { itemId: followUp.id, objective: nextObjective };
    const dashboard = () => goal.call('thread.dashboard', { threadId });
    expect(ok(await dashboard()).taskInputs).toEqual([{ itemId: original.id, objective }, kept]);
    await goal.host.disconnect();
    await goal.core().stop();

    const { workspaceId } = goal;
    const workspace = join(goal.core().dataRoot, 'workspaces', workspaceId);
    const root = (id: string) =>
      join(workspace, 'threads', threadId, 'turns', id, 'context-package');
    const files = () =>
      Promise.all(
        [turnId, nextId].flatMap((id) =>
          [
            `${root(id)}.json`,
            join(root(id), 'package.json'),
            join(root(id), 'instructions.md'),
          ].map((path) => readFile(path, 'utf8'))
        )
      );
    const before = await files();
    expect(before[2]).toBe(original.text);
    expect(before[5]).toBe(followUp.text);
    const record = JSON.parse(before[0]!);
    const other = JSON.parse(before[3]!);
    expect(other.requestId).not.toBe(record.requestId);
    expect(other.launchId).not.toBe(record.launchId);
    const snapshot = (entry: { launchId: string; packageSnapshotId: string }) =>
      join(
        workspace,
        'runtime',
        'launches',
        entry.launchId,
        'aep-snapshots',
        `${entry.packageSnapshotId}.json`
      );
    const path = snapshot(record);
    const db = new Database(workspaceGenerationPath(workspace, workspaceId, 1));
    try {
      const checkpoint = db.prepare(
        'SELECT request_id, context_digest FROM worker_turn_checkpoints WHERE turn_id = ?'
      );
      expect(checkpoint.get(turnId)).toEqual({
        request_id: record.requestId,
        context_digest: record.contextPackageDigest,
      });
      if (disagreement === 'another launch snapshot at the expected path') {
        const foreign = await readFile(snapshot(other), 'utf8');
        expect(JSON.parse(foreign)).toMatchObject({ workspaceId, threadId, turnId: nextId });
        await writeFile(path, foreign);
      } else if (disagreement === 'a wrong launch snapshot content digest') {
        const launch = JSON.parse(await readFile(path, 'utf8'));
        const digest = launch.contentDigest;
        expect(digest).toMatch(/^[a-f0-9]{64}$/);
        launch.contentDigest = (digest[0] === '0' ? '1' : '0') + digest.slice(1);
        await writeFile(path, `${JSON.stringify(launch, null, 2)}\n`);
      } else {
        expect(
          db
            .prepare('UPDATE worker_turn_checkpoints SET request_id = ? WHERE turn_id = ?')
            .run(other.requestId, turnId).changes
        ).toBe(1);
        expect(checkpoint.get(turnId)).toEqual({
          request_id: other.requestId,
          context_digest: record.contextPackageDigest,
        });
      }
    } finally {
      db.close();
    }
    await goal.restart();
    expect(await files()).toEqual(before);
    const after = await goal.items(threadId);
    expect(after).toContainEqual(original);
    expect(after).toContainEqual(followUp);
    const reply = await dashboard();
    expect({ status: reply.status, code: reply.body?.code }).toEqual({
      status: 200,
      code: undefined,
    });
    expect(ok(reply).taskInputs).toEqual([kept]);
  },
  180_000
);
