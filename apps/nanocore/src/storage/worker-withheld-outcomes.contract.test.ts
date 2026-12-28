// openkit-test-platform: posix
import Database from 'better-sqlite3';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { pauseAgentWork } from '../test-support/agent-work-pause.js';
import { disposeCores, ok, startCore } from '../test-support/core-process.js';
import { restrictThread } from '../test-support/governed-change.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  answerQuestion,
  askingTask,
  endOfTask,
  eventually,
  openWorkers,
  seedWorkers,
  startTask,
  WORKER_AGENT,
  type WorkerSeed,
} from '../test-support/outside-host.js';
import { workspaceDbPath } from './db.js';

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

it('A-POL-75, A-PRT-65–68: a closed Thread withholds the same answer across messages and restart', async () => {
  const { workspaceId, owner } = seed.team;
  const { core, host } = await openWorkers(seed);
  const { dataRoot } = core;
  const { task, requestId } = await askingTask(core, host, workspaceId, owner);
  const { threadId } = task;
  await pauseAgentWork(core, seed.team.administrator, true);
  ok(await answerQuestion(core, owner, task, requestId, 'Left, withheld'));
  await restrictThread(core, workspaceId, owner, {
    target: threadId,
    readers: [owner],
    actions: [
      'thread.read',
      'turn.run',
      'runtime.launch',
      'workspace.read',
      'workspace.write',
      'llm.gateway.use',
    ],
    agent: { agentId: WORKER_AGENT, actions: ['workspace.write'] },
  });
  await pauseAgentWork(core, seed.team.administrator, false);
  // The outcome-only attempt may not send the answer or immediately schedule itself again.
  const released = async (turns: number) =>
    eventually(
      'the withheld answer',
      async () => {
        const db = new Database(workspaceDbPath(dataRoot, workspaceId), { readonly: true });
        try {
          const row = db
            .prepare(
              `SELECT g.publication_turn_id, e.id, e.revision,
              json_extract(e.content_json, '$.reference.contentDigest') AS digest
             FROM pending_requests g JOIN control_product_entries e ON e.turn_id = g.publication_turn_id
             WHERE g.request_id = ? AND g.delivery = 'undelivered' AND g.delivery_turn_id IS NULL
               AND e.kind = 'item' AND json_extract(e.identity_json,'$.type') = 'user-input-response'
               AND json_extract(e.identity_json,'$.causationId') = g.request_item_id`
            )
            .all(requestId);
          const states = db
            .prepare(
              'SELECT status FROM control_turns WHERE thread_id = ? ORDER BY admission_order'
            )
            .pluck()
            .all(threadId);
          if (!row.length || states.length < turns || states.at(-1) !== 'Failed') return undefined;
          expect(states).toHaveLength(turns);
          expect(row).toMatchObject([{ revision: 1, digest: expect.stringMatching(/^sha256:/) }]);
          return row;
        } finally {
          db.close();
        }
      },
      host
    );
  const publication = await released(2);
  expect(host.turns).toHaveLength(1);
  const first = await startTask(core, workspaceId, owner, threadId, 'Read this message.');
  expect(await endOfTask(core, host, first, owner)).toMatchObject({ status: 'completed' });
  expect(await released(4)).toEqual(publication);
  await host.disconnect();
  await core.stop();
  const resumed = await startCore({ dataRoot, mode: 'server', identified: true });
  await host.connect();
  expect(await released(5)).toEqual(publication);
  const next = await startTask(resumed, workspaceId, owner, threadId, 'Read the next message.');
  expect(await endOfTask(resumed, host, next, owner)).toMatchObject({ status: 'completed' });
  expect(await released(7)).toEqual(publication);
  expect(host.turns.map(({ lineage }) => lineage.turnId)).toEqual([
    task.turnId,
    first.turnId,
    next.turnId,
  ]);
  for (const [index, words] of ['Read this message.', 'Read the next message.'].entries()) {
    const input = host.turns[index + 1]!.input;
    expect(input.endsWith(`The request of the person:\n${words}`)).toBe(true);
    expect(input).not.toContain('Left, withheld');
    expect(input).not.toContain(requestId);
    expect(input).not.toContain('What became of your earlier requests');
  }
  await host.disconnect();
  await resumed.stop();
}, 240_000);
