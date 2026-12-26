// openkit-test-platform: posix
import { afterAll, beforeAll, expect, it } from 'vitest';
import { disposeCores, ok } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  endOfTask,
  openWorkers,
  seedWorkers,
  startTask,
  workerTurn,
} from '../test-support/outside-host.js';

let provider: ModelProvider;
beforeAll(async () => {
  provider = await startModelProvider();
});
afterAll(async () => {
  await disposeCores();
  await provider.close();
});

it('sets aside a whole Turn of nine 8 KiB statements and learns the following Turn (A-KNW-14)', async () => {
  const seed = await seedWorkers(provider);
  const { owner, workspaceId } = seed.team;
  const { core, host } = await openWorkers(seed);
  host.worker = (turn) => turn.start();
  const statement = 'Ferry'.padEnd(8192, 'x');
  const task = await startTask(core, workspaceId, owner, undefined, statement);
  const turn = await workerTurn(host, task);
  for (let index = 1; index < 9; index++)
    ok(await core.call('task.steer', { ...task, input: statement }, owner.session));
  turn.say('The work is done.');
  await turn.finish();
  await endOfTask(core, host, task, owner);
  const next = ok(
    await core.call(
      'thread.message-append',
      { workspaceId, threadId: task.threadId, text: 'The boat leaves at five.' },
      owner.session
    )
  );
  let received = '';
  provider.answer = (request) => {
    received = JSON.stringify(request.body.messages);
    return {
      toolCalls: [
        { name: 'knowledge_notebook_update', arguments: { summary: 'Read about the boat.' } },
      ],
    };
  };
  const result = ok(
    await core.call(
      'knowledge.maintain',
      { workspaceId, instruction: 'Learn the timetable.' },
      owner.session
    )
  );
  expect(received.includes(next.itemId)).toBe(true);
  expect(received.includes(statement)).toBe(false);
  expect(result.summary).toContain(task.turnId);
  await host.disconnect();
  await core.stop();
}, 120_000);
