// openkit-test-platform: posix
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { disposeCores, ok, stopCaseCores } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  openWorkers,
  seedWorkers,
  WORKER_AGENT,
  type WorkerSeed,
} from '../test-support/outside-host.js';

afterEach(stopCaseCores);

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

it.each(['blocked', 'unknown', 'disabled'])(
  'gives no Task to an Agent that is %s, and starts nothing',
  async (status) => {
    const { workspaceId, owner, dataRoot } = seed.team;
    const file = join(dataRoot, 'config', 'agents', 'codex.agent.jsonc');
    const ready = await readFile(file, 'utf8');
    await writeFile(file, JSON.stringify({ ...JSON.parse(ready), readiness: { status } }));
    const { core } = await openWorkers(seed).finally(() => writeFile(file, ready));
    const threadId = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Refused', visibility: 'workspace' },
        owner.session
      )
    ).id as string;
    const start = (operation: string, agentId?: string) =>
      core.call(
        operation,
        { workspaceId, threadId, input: 'Do the work.', ...(agentId ? { agentId } : {}) },
        owner.session
      );
    for (const agentId of [WORKER_AGENT, 'agent_missing'])
      expect(await start('task.start', agentId)).toMatchObject({
        status: 409,
        body: { code: 'task_mode_not_delegated' },
      });
    expect(await start('turn.start', WORKER_AGENT)).toMatchObject({
      status: 409,
      body: { code: 'agent_not_ready' },
    });
    expect(
      ok(await core.call('thread.items', { workspaceId, threadId }, owner.session)).items
    ).toEqual([]);
    // Without a name the Task goes to another Agent that is ready, never to this one.
    const { turn } = ok(await start('task.start'));
    expect(turn.agentId).not.toBe(WORKER_AGENT);
  }
);
