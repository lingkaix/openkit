// openkit-test-platform: posix
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { copyRoot, disposeCores, ok, startCore, stopCores } from '../test-support/core-process.js';
import { dispatchFor, openGoal, patient } from '../test-support/goal-work.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import { seedWorkers, type WorkerSeed } from '../test-support/outside-host.js';
import { workspaceGenerationPath } from './fs-layout.js';

interface OneTurnSeed {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly item: { readonly id: string; readonly text: string };
  readonly summary: readonly { readonly itemId: string; readonly objective: string }[];
  readonly session: Readonly<Record<string, string>>;
}

interface TwoTurnSeed {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly nextId: string;
  readonly original: { readonly id: string; readonly text: string };
  readonly followUp: { readonly id: string; readonly text: string };
  readonly kept: { readonly itemId: string; readonly objective: string };
  readonly session: Readonly<Record<string, string>>;
}

let model: ModelProvider;
let seed: WorkerSeed;
let oneTurnSeed: OneTurnSeed;
let twoTurnSeed: TwoTurnSeed;

async function waitForTurnStatus(
  goal: Awaited<ReturnType<typeof openGoal>>,
  threadId: string,
  turnId: string,
  expected: string
): Promise<void> {
  const deadline = Date.now() + patient.timeout;
  while (Date.now() < deadline) {
    const status = (await goal.turn(threadId, turnId)).status;
    if (status === expected) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const actual = (await goal.turn(threadId, turnId)).status;
  throw new Error(`Timed out waiting for turn ${turnId} status ${expected}; got ${actual}`);
}

beforeAll(async () => {
  model = await startModelProvider();
  seed = await seedWorkers(model);

  const objective = 'Check the original delivery.';
  const oneGoal = await openGoal(seed, model, ({ record, results }) =>
    record.tasks.length || results.length ? { text: 'Waiting.' } : dispatchFor(record, objective)
  );
  await oneGoal.selectCard();
  const oneWorker = await oneGoal.worker();
  const { threadId: oneThreadId, turnId: oneTurnId } = oneWorker.lineage;
  await waitForTurnStatus(oneGoal, oneThreadId, oneTurnId, 'running');
  await oneWorker.finish();
  await waitForTurnStatus(oneGoal, oneThreadId, oneTurnId, 'completed');
  const oneItem = (await oneGoal.items(oneThreadId)).find(
    (entry: { type: string; turnId: string }) =>
      entry.turnId === oneTurnId && entry.type === 'user-message'
  );
  const oneSummary = [{ itemId: oneItem.id, objective }];
  expect(ok(await oneGoal.call('thread.dashboard', { threadId: oneThreadId })).taskInputs).toEqual(
    oneSummary
  );
  await oneGoal.host.disconnect();
  await oneGoal.core().stop();
  oneTurnSeed = {
    dataRoot: oneGoal.core().dataRoot,
    workspaceId: oneGoal.workspaceId,
    threadId: oneThreadId,
    turnId: oneTurnId,
    item: oneItem,
    summary: oneSummary,
    session: seed.team.owner.session,
  };

  const nextObjective = 'Review the follow-up.';
  const twoGoal = await openGoal(seed, model, ({ record, results }) => {
    const [task] = record.tasks;
    if (!results.length && !task) return dispatchFor(record, objective);
    if (!results.length && task?.turns.length === 1 && task.turns[0].completedAt)
      return dispatchFor(record, nextObjective, { threadId: task.threadId });
    return { text: 'Waiting.' };
  });
  await twoGoal.selectCard();
  const first = await twoGoal.worker();
  const { threadId: twoThreadId, turnId: twoTurnId } = first.lineage;
  const finish = async (worker: typeof first) => {
    await waitForTurnStatus(twoGoal, twoThreadId, worker.lineage.turnId, 'running');
    await worker.finish();
    await waitForTurnStatus(twoGoal, twoThreadId, worker.lineage.turnId, 'completed');
  };
  await finish(first);
  const next = await twoGoal.worker([first]);
  expect(next.lineage.threadId).toBe(twoThreadId);
  const nextId = next.lineage.turnId;
  expect(nextId).not.toBe(twoTurnId);
  await finish(next);
  const twoItems = await twoGoal.items(twoThreadId);
  const findMessage = (id: string) =>
    twoItems.find(
      (item: { type: string; turnId: string }) => item.type === 'user-message' && item.turnId === id
    );
  const original = findMessage(twoTurnId);
  const followUp = findMessage(nextId);
  const kept = { itemId: followUp.id, objective: nextObjective };
  expect(ok(await twoGoal.call('thread.dashboard', { threadId: twoThreadId })).taskInputs).toEqual([
    { itemId: original.id, objective },
    kept,
  ]);
  await twoGoal.host.disconnect();
  await twoGoal.core().stop();
  twoTurnSeed = {
    dataRoot: twoGoal.core().dataRoot,
    workspaceId: twoGoal.workspaceId,
    threadId: twoThreadId,
    turnId: twoTurnId,
    nextId,
    original,
    followUp,
    kept,
    session: seed.team.owner.session,
  };
}, 180_000);

afterEach(async () => {
  await stopCores();
});
afterAll(async () => {
  await disposeCores();
  await model?.close();
});

// A-WRK-20, A-STO-30: Task objective visibility depends on matching delivery proof.
it.each([
  { evidence: 'matching delivery without a checkpoint', visible: true },
  { evidence: 'no materialization or checkpoint', visible: false },
  { evidence: 'different backend session despite a matching checkpoint', visible: false },
  { evidence: 'missing input snapshot despite a matching checkpoint', visible: false },
])(
  'Task objective with $evidence',
  async ({ evidence, visible }) => {
    const { workspaceId, threadId, turnId, item, summary, session } = oneTurnSeed;
    const dataRoot = await copyRoot(oneTurnSeed.dataRoot);
    const workspace = join(dataRoot, 'workspaces', workspaceId);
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
        db.prepare('DELETE FROM worker_turn_checkpoints WHERE turn_id = ?').run(turnId); // write-time-exception: damage checkpoint row on copied seed to verify delivery fallback
        expect(
          db.prepare('SELECT 1 FROM worker_turn_checkpoints WHERE turn_id = ?').get(turnId)
        ).toBeUndefined();
      }
      if (evidence === 'no materialization or checkpoint') {
        db.prepare(
          'DELETE FROM workspace_materialization_records WHERE workspace_id = ? AND materialization_record_id = ?'
        ).run(...placement); // write-time-exception: remove materialization proof on copied seed to verify withheld objective
        expect(
          db
            .prepare(
              'SELECT 1 FROM workspace_materialization_records WHERE workspace_id = ? AND materialization_record_id = ?'
            )
            .get(...placement)
        ).toBeUndefined();
      } else if (evidence === 'different backend session despite a matching checkpoint') {
        db.prepare(`UPDATE workspace_materialization_records SET worker_session_id = 'different-session',
        payload_json = json_set(payload_json, '$.workerSessionId', 'different-session')
        WHERE workspace_id = ? AND materialization_record_id = ?`).run(...placement); // write-time-exception: alter stored backend session on copied seed to verify session mismatch refusal
        expect(
          db
            .prepare(
              'SELECT worker_session_id FROM workspace_materialization_records WHERE workspace_id = ? AND materialization_record_id = ?'
            )
            .get(...placement)
        ).toEqual({ worker_session_id: 'different-session' });
      } else if (evidence === 'missing input snapshot despite a matching checkpoint') {
        db.prepare(
          'DELETE FROM workspace_input_snapshots WHERE workspace_id = ? AND input_snapshot_id = ?'
        ).run(workspaceId, record.workspaceInputSnapshotId); // write-time-exception: delete input snapshot row on copied seed to verify missing snapshot refusal
        expect(
          db
            .prepare(
              'SELECT 1 FROM workspace_input_snapshots WHERE workspace_id = ? AND input_snapshot_id = ?'
            )
            .get(workspaceId, record.workspaceInputSnapshotId)
        ).toBeUndefined();
      }
    } finally {
      db.close();
    }
    const core = await startCore({ dataRoot, mode: 'server' });
    const shown = ok(await core.call('thread.dashboard', { workspaceId, threadId }, session));
    const listedItems = ok(
      await core.call('thread.items', { workspaceId, threadId }, session)
    ).items;
    expect(await files()).toEqual(before);
    expect(listedItems).toContainEqual(item);
    expect(shown.taskInputs).toEqual(visible ? summary : []);
  },
  120_000
);

// A-WRK-20, A-STO-30: disputed launch snapshot or checkpoint omits only the affected Task objective.
it.each([
  'another launch snapshot at the expected path',
  'a wrong launch snapshot content digest',
  'a checkpoint naming another request',
])(
  'omit only the disputed Task objective with %s',
  async (disagreement) => {
    const { workspaceId, threadId, turnId, nextId, original, followUp, kept, session } =
      twoTurnSeed;
    const dataRoot = await copyRoot(twoTurnSeed.dataRoot);
    const workspace = join(dataRoot, 'workspaces', workspaceId);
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
        db.prepare('UPDATE worker_turn_checkpoints SET request_id = ? WHERE turn_id = ?').run(
          other.requestId,
          turnId
        ); // write-time-exception: rewrite checkpoint request_id to foreign launch on copied seed
        expect(checkpoint.get(turnId)).toEqual({
          request_id: other.requestId,
          context_digest: record.contextPackageDigest,
        });
      }
    } finally {
      db.close();
    }
    const core = await startCore({ dataRoot, mode: 'server' });
    expect(await files()).toEqual(before);
    const after = ok(await core.call('thread.items', { workspaceId, threadId }, session)).items;
    expect(after).toContainEqual(original);
    expect(after).toContainEqual(followUp);
    const reply = await core.call('thread.dashboard', { workspaceId, threadId }, session);
    expect({ status: reply.status, code: reply.body?.code }).toEqual({
      status: 200,
      code: undefined,
    });
    expect(ok(reply).taskInputs).toEqual([kept]);
  },
  120_000
);
