// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  type Core,
  disposeCores,
  ok,
  type Person,
  removeMember,
} from '../test-support/core-process.js';
import {
  admitConversations,
  type ModelProvider,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
import {
  accepted,
  endOfTask,
  type OutsideHost,
  openWorkers,
  seedWorkers,
  startTask,
  type WorkerSeed,
  workerTurn,
} from '../test-support/outside-host.js';

const ANSWER = 'The words of the answer';

let core: Core;
let host: OutsideHost;
let provider: ModelProvider;
let team: WorkerSeed['team'];

beforeAll(async () => {
  provider = await startModelProvider();
  const seed = await seedWorkers(provider);
  team = seed.team;
  ({ core, host } = await openWorkers(seed));
  await admitConversations(core, provider, team.administrator);
  provider.answer = () => ({ text: ANSWER, hold: true });
});

afterAll(async () => {
  await host?.disconnect();
  await disposeCores();
  await provider?.close();
});

// A case that failed must not leave its answer open for the next one.
afterEach(async () => {
  provider.settle('lose');
  await expect.poll(() => provider.waiting()).toBe(0);
});

/** A person watches the live events of one Turn from its first event, until the page is closed. */
async function watch(
  turn: { workspaceId: string; threadId: string; turnId: string },
  { session }: Person,
  page = new AbortController()
) {
  const response = await core.send(
    `/api/workspaces/${turn.workspaceId}/threads/${turn.threadId}/events?turnId=${turn.turnId}&since=0`,
    { method: 'GET', signal: page.signal },
    session
  );
  expect(response.status).toBe(200);
  const seen: { text: string; ended: boolean; failure?: unknown } = { text: '', ended: false };
  void (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of response.body!) seen.text += decoder.decode(chunk, { stream: true });
    seen.ended = true;
  })().catch((error) => {
    seen.failure = error;
  });
  return seen;
}

/** A person asks the Assistant one question and watches its live events while the model answers. */
async function askAndWatch(person: Person) {
  const { workspaceId } = team;
  const { session } = person;
  const page = new AbortController();
  const input = `Question ${randomUUID()}`;
  const { id: threadId } = ok(
    await core.call('thread.create', { workspaceId, name: 'Question' }, session)
  );
  const reply = core.send(
    '/api/app/operations/conversation.submit',
    {
      headers: { 'content-type': 'application/json', 'x-openkit-request-id': randomUUID() },
      body: JSON.stringify({ workspaceId, threadId, input, targetRef: 'internal-role:assistant' }),
      signal: page.signal,
    },
    session
  );
  // A page that is closed gets no answer.
  reply.catch(() => undefined);
  await expect.poll(() => provider.waiting(), { timeout: 20_000 }).toBe(1);
  const { items } = ok(
    await core.call('thread.items', { workspaceId, threadId, limit: 100 }, session)
  );
  const { turnId } = items.find((item: { text?: string }) => item.text === input);
  const turn = { workspaceId, threadId, turnId };
  return { turn, reply, page, seen: await watch(turn, person, page) };
}

/** The last record of a stream, which alone tells a reader that the Turn is over. */
function lastRecord(text: string) {
  const data = text.trim().split('\n').at(-1);
  return data ? JSON.parse(data.replace(/^data: /, '')) : undefined;
}

describe('a person who watches a running Turn of the Assistant', () => {
  it.each([
    ['completed', () => provider.settle('complete')],
    ['failed', () => provider.settle('lose')],
    ['interrupted', (turn: object) => core.call('turn.interrupt', { ...turn }, team.owner.session)],
  ] as const)('learns that it %s, and then the events end', async (status, end) => {
    // A-PRT-25, A-PRT-42
    const { turn, reply, seen } = await askAndWatch(team.owner);
    await end(turn);
    await reply;
    expect(ok(await core.call('turn.read', turn, team.owner.session)).status).toBe(status);

    await expect.poll(() => seen.ended, { timeout: 10_000 }).toBe(true);
    expect(lastRecord(seen.text)).toMatchObject({
      event: 'turn.completed',
      turnId: turn.turnId,
      data: { turn: { status } },
    });
  });
});

describe('a person who closes the page while the work runs', () => {
  it('finds the complete answer of the Assistant later', async () => {
    // A-FLT-85
    const { turn, page, seen } = await askAndWatch(team.owner);
    page.abort();
    // Wait until the client stream observes cancellation and a follow-up read completes on Core, then settle the model.
    await expect
      .poll(() => seen.failure !== undefined || seen.ended, { timeout: 5_000 })
      .toBe(true);
    expect(ok(await core.call('turn.read', turn, team.owner.session)).status).toBe('running');
    await setTimeout(100);
    expect(provider.waiting()).toBe(1);
    provider.settle('complete');

    const { session } = team.owner;
    const status = async () => ok(await core.call('turn.read', turn, session)).status;
    await expect.poll(status, { timeout: 20_000 }).toBe('completed');
    const { workspaceId, threadId } = turn;
    const { items } = ok(await core.call('thread.items', { workspaceId, threadId }, session));
    expect(JSON.stringify(items)).toContain(ANSWER);
  });

  it('finds the complete answer of a Worker later', async () => {
    // A-FLT-85
    const { workspaceId, owner } = team;
    host.worker = async (turn) => turn.start();
    const task = await startTask(core, workspaceId, owner);
    const worker = await workerTurn(host, task);
    const page = new AbortController();
    const seen = await watch(task, owner, page);
    await expect.poll(() => seen.text).not.toBe('');
    page.abort();
    await expect
      .poll(() => seen.failure !== undefined || seen.ended, { timeout: 5_000 })
      .toBe(true);
    expect(ok(await core.call('turn.read', { ...task }, owner.session)).status).toBe('running');
    await setTimeout(100);

    worker.say(ANSWER);
    accepted(await worker.finish());
    const ended = await endOfTask(core, host, task, owner);
    expect(ended).toMatchObject({ status: 'completed', error: null });
    expect(JSON.stringify(ended.items)).toContain(ANSWER);
  });
});

describe('two people who watch the same running Worker', () => {
  it('learn how it ended, but the one who was removed meanwhile receives nothing more', async () => {
    // A-POL-23, A-POL-26, A-PRT-42
    const { workspaceId, owner, member } = team;
    host.worker = async (turn) => turn.start();
    const task = await startTask(core, workspaceId, owner);
    const worker = await workerTurn(host, task);
    const [ownerSees, memberSees] = [await watch(task, owner), await watch(task, member)];
    await expect.poll(() => memberSees.text).not.toBe('');

    await removeMember(core, workspaceId, owner, member);
    const before = memberSees.text;

    worker.say(ANSWER);
    accepted(await worker.finish());
    await expect.poll(() => ownerSees.ended, { timeout: 20_000 }).toBe(true);
    expect(lastRecord(ownerSees.text)).toMatchObject({
      event: 'turn.completed',
      data: { turn: { status: 'completed' } },
    });
    // Core ends the stream of the one who was removed, so nothing can still be on its way.
    await expect.poll(() => memberSees.ended, { timeout: 20_000 }).toBe(true);
    expect(memberSees).toEqual({ text: before, ended: true });
  });
});
