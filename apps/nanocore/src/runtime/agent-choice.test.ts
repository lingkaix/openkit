// openkit-test-platform: posix
import { afterAll, beforeAll, expect, it } from 'vitest';
import { disposeCores, ok } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  openWorkers,
  seedWorkers,
  WORKER_AGENT,
  type WorkerSeed,
} from '../test-support/outside-host.js';

let provider: ModelProvider;
let seed: WorkerSeed;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
});
afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

it('without a configured default, Core chooses the Agent of a Task and refuses a Turn that names none', async () => {
  const { core } = await openWorkers(seed);
  const { workspaceId, owner } = seed.team;
  const thread = async () =>
    ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Choice', visibility: 'workspace' },
        owner.session
      )
    ).id as string;
  const threadId = await thread();
  const input = 'Do the work.';

  const refused = await core.call('turn.start', { workspaceId, threadId, input }, owner.session);
  expect(refused.status).toBe(409);
  expect(refused.body).toMatchObject({ code: 'agent_not_configured' });
  const items = async () =>
    ok(await core.call('thread.items', { workspaceId, threadId }, owner.session)).items;
  expect(await items()).toEqual([]);

  const { turn } = ok(
    await core.call('task.start', { workspaceId, threadId, input }, owner.session)
  );
  expect(turn.agentId).toBe(WORKER_AGENT);
});
