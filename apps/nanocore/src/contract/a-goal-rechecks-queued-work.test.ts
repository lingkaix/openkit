// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { disposeCores, ok } from '../test-support/core-process.js';
import { dispatchFor, ended, openGoal } from '../test-support/goal-work.js';
import { startModelProvider } from '../test-support/model-provider-stub.js';
import { accepted, seedWorkers, WORKER_AGENT } from '../test-support/outside-host.js';

it('A-MED-27: repeating a pending Task start after withdrawal cannot release it to Execution', async () => {
  const provider = await startModelProvider();
  try {
    const seed = await seedWorkers(provider);
    const goal = await openGoal(seed, provider, ({ record, results }) =>
      record.tasks.length || results.length
        ? { text: 'Waiting for the survey.' }
        : dispatchFor(record, 'Draw the map.')
    );
    await goal.selectCard('Map');
    const worker = await goal.worker();
    const { threadId } = worker.lineage;
    worker.say('The first sketch is ready.');
    accepted(await worker.finish());
    await ended(goal, worker);
    await goal.host.disconnect();
    const requestId = randomUUID();
    const request = { threadId, agentId: WORKER_AGENT, input: 'Add the scale.' };
    const { turn } = ok(await goal.call('task.start', request, requestId));
    expect((await goal.turn(threadId, turn.id)).status).toBe('pending');
    const { goal: original } = await goal.read();
    ok(
      await goal.call('goal.intent.revise', {
        ...goal.address,
        intent: original.intent,
        expectedRevision: original.intentRevision,
        delegation: null,
      })
    );
    expect(await goal.call('task.start', request)).toMatchObject({
      status: 403,
      body: { code: 'goal_task_not_allowed' },
    });
    const repeated = await goal.call('task.start', request, requestId);
    expect(repeated).toMatchObject({ status: 403, body: { code: 'goal_task_not_allowed' } });
    // Reconnect the Host after the refused replay: Core must fail the pending Turn without ever dispatching it.
    await goal.host.connect();
    await expect
      .poll(async () => (await goal.turn(threadId, turn.id)).status, { timeout: 20_000 })
      .toBe('failed');
    expect((await goal.turn(threadId, turn.id)).error).toMatchObject({
      code: 'goal_task_not_allowed',
    });
    expect(goal.host.turns).toHaveLength(1);
  } finally {
    await disposeCores();
    await provider.close();
  }
}, 300_000);
