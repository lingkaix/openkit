// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  type Core,
  disposeCores,
  ok,
  runningCore,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import {
  admitConversations,
  configureModelProvider,
  type ModelProvider,
  startModelProvider,
} from '../test-support/model-provider-stub.js';

const UPSTREAM = 'upstream-detail-7781';
const PARTIAL = 'Partial words';

let core: Core;

beforeEach(async () => {
  core = await runningCore(core);
});
let provider: ModelProvider;
let team: Awaited<ReturnType<typeof seedTeam>>;
let thread: { readonly workspaceId: string; readonly threadId: string };

beforeAll(async () => {
  team = await seedTeam();
  provider = await startModelProvider();
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
  await configureModelProvider(core, team.administrator.session, provider);
  await admitConversations(core, provider, team.administrator);
  const { workspaceId, owner } = team;
  const { id } = ok(await core.call('thread.create', { workspaceId, name: 'Q' }, owner.session));
  thread = { workspaceId, threadId: id };
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

/** Sends one message to the Assistant; a lost connection gives no reply. */
function submit(input: string, requestId = randomUUID()) {
  return core
    .call(
      'conversation.submit',
      { ...thread, input, targetRef: 'internal-role:assistant' },
      team.owner.session,
      requestId
    )
    .catch(() => undefined);
}

async function modelIsAnswering(): Promise<void> {
  await expect.poll(() => provider.waiting(), { timeout: 20_000 }).toBeTruthy();
}

/** Reads the Turn that one message started, and everything that the Thread says about it. */
async function turnOf(message: string) {
  const { session } = team.owner;
  const { items } = ok(await core.call('thread.items', { ...thread, limit: 100 }, session));
  const asked = items.filter(
    (item: { type: string; text?: string }) => item.type === 'user-message' && item.text === message
  );
  expect(asked, 'the message is recorded once').toHaveLength(1);
  const [{ turnId }] = asked;
  const turn = ok(await core.call('turn.read', { ...thread, turnId }, session));
  const answers = items.filter(
    (item: { type: string; turnId: string }) =>
      item.type === 'assistant-message' && item.turnId === turnId
  );
  return { turnId, turn, answers };
}

/** The message is kept, no answer is invented, and the person learns that the work did not finish. */
async function expectUnfinished(message: string): Promise<string> {
  const { turnId, turn, answers } = await turnOf(message);
  expect(turn.status).not.toBe('completed');
  expect(turn.completedAt, 'the Turn is over').not.toBeNull();
  expect(turn.error).toMatchObject({ code: expect.any(String), message: expect.any(String) });
  expect(answers).toEqual([]);
  return turnId;
}

describe('a reply that the model provider did not finish', () => {
  it.each([
    ['refused', { status: 500, message: UPSTREAM }],
    ['broke off in the middle', { text: PARTIAL, drop: true }],
  ] as const)('is reported as failed when the provider %s', async (how, answer) => {
    // A-FLT-59, A-PRT-25
    const message = `Question that the provider ${how}`;
    provider.answer = () => answer;
    const reply = await submit(message);
    expect(ok(reply!)).toMatchObject({
      outcome: 'refused',
      turn: {
        status: 'failed',
        error: { code: expect.any(String), message: expect.any(String) },
      },
      item: { type: 'status', level: 'warning' },
    });
    expect(reply?.raw).not.toContain(UPSTREAM);
    const turnId = await expectUnfinished(message);
    const { turn } = await turnOf(message);
    expect(JSON.stringify(turn)).not.toContain(UPSTREAM);

    provider.answer = () => ({ text: 'A complete answer' });
    const next = `Question after the provider ${how}`;
    expect((await submit(next))?.status).toBe(200);
    expect((await turnOf(next)).answers).toHaveLength(1);
    // The later success does not rewrite the earlier Turn.
    expect(await expectUnfinished(message)).toBe(turnId);
  });

  it('is reported as stopped when a person interrupts it', async () => {
    // A-FLT-59, A-PRT-25
    const message = 'Question that a person interrupts';
    provider.answer = () => ({ text: PARTIAL, hold: true });
    const reply = submit(message);
    await modelIsAnswering();
    const running = await turnOf(message);
    expect(running.turn).toMatchObject({ status: 'running', completedAt: null });
    ok(
      await core.call('turn.interrupt', { ...thread, turnId: running.turnId }, team.owner.session)
    );
    expect(ok((await reply)!)).toMatchObject({
      outcome: 'refused',
      turn: {
        id: running.turnId,
        status: 'interrupted',
        error: { code: 'provider_call_aborted' },
      },
      item: { type: 'status', level: 'warning' },
    });
    await expectUnfinished(message);
  });

  it('is reported as unfinished after a crash, and does not run again by itself', async () => {
    // A-FLT-2, A-FLT-59
    const message = 'Question that a crash interrupts';
    const requestId = randomUUID();
    provider.answer = () => ({ text: PARTIAL, hold: true });
    const reply = submit(message, requestId);
    await modelIsAnswering();
    const sent = provider.requests.length;
    await core.kill();
    expect(await reply).toBeUndefined();
    provider.answer = () => ({ text: 'An answer that nobody asked for again' });

    core = await startCore({ dataRoot: core.dataRoot, mode: 'server' });
    const turnId = await expectUnfinished(message);
    // The same request asks about the same work. It does not start that work a second time.
    expect(ok((await submit(message, requestId))!)).toMatchObject({
      outcome: 'refused',
      turn: {
        id: turnId,
        status: 'interrupted',
        error: { code: 'server_stopped' },
      },
      item: { type: 'status', level: 'warning' },
    });
    await new Promise((resolve) => setTimeout(resolve, 2000));
    expect(await expectUnfinished(message)).toBe(turnId);
    expect(provider.requests).toHaveLength(sent);

    const next = 'Question after the crash';
    expect((await submit(next))?.status).toBe(200);
    expect((await turnOf(next)).answers).toHaveLength(1);
  });
});
