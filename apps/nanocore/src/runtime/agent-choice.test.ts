// openkit-test-platform: posix
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  applyStandingConfig,
  disposeCores,
  ok,
  readStandingConfig,
  SERVER_RUNTIME_KEY,
} from '../test-support/core-process.js';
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

const AGENT_KEY = {
  scopeKind: 'server' as const,
  ownerId: 'server',
  kind: 'agent',
  instanceId: WORKER_AGENT,
};

it('without a configured default, Core chooses the Agent of a Task and refuses a Turn that names none', async () => {
  const { core } = await openWorkers(seed);
  const { workspaceId, owner, administrator } = seed.team;
  const runtime = await readStandingConfig(core, administrator.session, SERVER_RUNTIME_KEY);
  const { defaultAgentId: _selected, ...defaults } = runtime.document?.defaults ?? {};
  await applyStandingConfig(
    core,
    administrator.session,
    SERVER_RUNTIME_KEY,
    { ...runtime.document, defaults },
    runtime,
    'Clear the default Worker Agent so a Turn must name one.'
  );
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

it('gives no Task to an Agent that is blocked, and starts nothing', async () => {
  const { workspaceId, owner, administrator } = seed.team;
  const { core } = await openWorkers(seed);
  const current = await readStandingConfig(core, administrator.session, AGENT_KEY);
  if (!current.currentRevisionId || !current.document) {
    throw new Error(`Expected selected Server Agent configuration for ${WORKER_AGENT}.`);
  }
  const models = current.document.models as {
    preferredLogicalModelId: string;
    allowedLogicalModelIds: 'all' | readonly string[];
  };
  await applyStandingConfig(
    core,
    administrator.session,
    AGENT_KEY,
    {
      ...current.document,
      models: {
        ...models,
        preferredLogicalModelId: 'missing-worker-model',
        allowedLogicalModelIds: ['missing-worker-model'],
      },
    },
    current,
    `Point ${WORKER_AGENT} at a missing logical model so setup stays blocked.`
  );
  const setup = ok(await core.call('diagnostics.setup', {}, administrator.session));
  expect(
    setup.agents.find((agent: { id: string }) => agent.id === WORKER_AGENT)?.readiness.status
  ).toBe('blocked');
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
});
