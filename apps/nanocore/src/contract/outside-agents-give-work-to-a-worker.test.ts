// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { disposeCores, ok, type Person } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import { closeAgents, connectAgent, issueToken } from '../test-support/outside-agent.js';
import {
  accepted,
  endOfTask,
  openWorkers,
  seedWorkers,
  WORKER_AGENT,
  type WorkerSeed,
  wordsOf,
  workerTurn,
} from '../test-support/outside-host.js';

let provider: ModelProvider;
let seed: WorkerSeed;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
});

afterAll(async () => {
  await closeAgents();
  await disposeCores();
  await provider?.close();
});

it('starts a Task, gives the running Worker one more instruction, continues it, and a colleague reads the results', async () => {
  const { core, host } = await openWorkers(seed);
  host.worker = (turn) => turn.start();
  const { administrator, member, owner, workspaceId } = seed.team;
  const agentOf = async (person: Person) => {
    const scope = { scope: 'workspace', workspaceIds: [workspaceId] };
    const { token } = await issueToken(core, administrator, person, scope);
    return await connectAgent(core, token);
  };
  const [agent, colleague] = [await agentOf(owner), await agentOf(member)];

  const place = { workspaceId, name: 'Load the ship', visibility: 'workspace' };
  const { id: threadId } = ok(await core.call('thread.create', place, owner.session));
  const request = { workspaceId, threadId, input: 'Load the ship.', requestId: randomUUID() };
  const started = await agent.use('task_start', request);
  expect(started.refused, started.texts[0]).toBe(false);
  const task = { workspaceId, threadId, turnId: started.answer.turn.id as string };
  const worker = await workerTurn(host, task);
  await expect
    .poll(async () => (await colleague.use('turn_read', task)).answer.status, { timeout: 20_000 })
    .toBe('running');
  // The same request is the same Task.
  expect((await agent.use('task_start', request)).answer.turn.id).toBe(task.turnId);

  const steered = await agent.call(
    'task.steer',
    { ...task, input: 'Start with the ropes.' },
    randomUUID()
  );
  expect(steered.refused, steered.texts[0]).toBe(false);
  expect(steered.answer.delivery).toBe('accepted');
  const instructions = host.commands
    .filter(({ operation }) => operation === 'turn.steer')
    .map(({ body }) => wordsOf(body.input));
  expect(instructions).toEqual(['Start with the ropes.']);

  worker.say('The ship is loaded.');
  accepted(await worker.finish());
  await endOfTask(core, host, task, owner);
  const { answer } = await colleague.use('turn_read', task);
  expect(answer.status).toBe('completed');
  // A Turn counts as influenced from outside unless it says that it is not.
  expect(answer.externallyInfluenced).not.toBe(false);
  const items = answer.items as { type: string; text?: string; actor?: { id: string } }[];
  expect(items.filter(({ type }) => type === 'user-message')).toEqual([
    expect.objectContaining({ text: 'Load the ship.', actor: { kind: 'user', id: owner.userId } }),
    expect.objectContaining({
      text: 'Start with the ropes.',
      actor: { kind: 'user', id: owner.userId },
    }),
  ]);
  expect(items.at(-1)).toMatchObject({ text: 'The ship is loaded.' });

  const more = { workspaceId, threadId, agentId: WORKER_AGENT, input: 'Now clean the deck.' };
  const continued = await agent.call('turn.start', more, randomUUID());
  expect(continued.refused, continued.texts[0]).toBe(false);
  const next = { ...task, turnId: continued.answer.id as string };
  const later = await workerTurn(host, next);
  later.say('The deck is clean.');
  accepted(await later.finish());
  await endOfTask(core, host, next, owner);
  const { answer: end } = await colleague.use('turn_read', next);
  expect(end.status).toBe('completed');
  expect(end.items.at(-1)).toMatchObject({ text: 'The deck is clean.' });
});

it('shows the other members whose agent started a Task, and never the ID of its Token', async () => {
  const { core } = await openWorkers(seed);
  const { administrator, member, owner, workspaceId } = seed.team;
  const { token, tokenId } = await issueToken(core, administrator, owner, {
    scope: 'workspace',
    workspaceIds: [workspaceId],
    forMcpClient: true,
  });
  const agent = await connectAgent(core, token);
  const place = { workspaceId, name: 'Paint the ship', visibility: 'workspace' };
  const { id: threadId } = ok(await core.call('thread.create', place, owner.session));
  const started = await agent.use('task_start', {
    workspaceId,
    threadId,
    input: 'Paint the ship.',
    requestId: randomUUID(),
  });
  expect(started.refused, started.texts[0]).toBe(false);

  const { items: members } = ok(
    await core.call('workspace.member-list', { workspaceId }, member.session)
  );
  const { displayName } = members.find(({ userId }: Person) => userId === owner.userId);
  for (const operation of ['thread.dashboard', 'thread.timeline']) {
    const seen = ok(await core.call(operation, { workspaceId, threadId }, member.session));
    expect(seen.participants, operation).toContainEqual({
      kind: 'integration',
      id: tokenId,
      displayName: `${displayName}'s agent`,
    });
  }
});
