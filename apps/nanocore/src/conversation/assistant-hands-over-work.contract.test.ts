// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { handoffIds } from '../history/assistant-handoff.js';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import {
  applyStandingConfig,
  type Core,
  disposeCores,
  joinWorkspace,
  ok,
  openSession,
  type Person,
  readStandingConfig,
  removeMember,
  startCore,
} from '../test-support/core-process.js';
import {
  lastToolResult,
  type ModelProvider,
  type ModelReply,
  type ModelRequest,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
import {
  endOfTask,
  eventually,
  type OutsideHost,
  openWorkers,
  seedWorkers,
  WORKER_AGENT,
  type WorkerSeed,
} from '../test-support/outside-host.js';

/*
 * A person talks to the Assistant, the Assistant proposes work, and the person decides. Each case goes
 * through a conversation and reads what exists afterwards.
 */

const CONFIRM = 'Confirm exact handoff';
const TASK = { input: 'Fix the build.\n\n  It fails on Linux.  ' };
const INTENT = 'Publish one field guide';

let provider: ModelProvider;
let seed: WorkerSeed;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
  await arrangeConversationPolicy(seed.team.dataRoot, seed.team.administrator.userId);
});
afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

const open = openWorkers;

type Call = { readonly name: string; readonly arguments: unknown };

/** Has the model make these calls first, one request for each list, and then say `text`. */
function propose(...rounds: readonly (readonly Call[])[]): unknown[] {
  const results: unknown[] = [];
  let next = 0;
  provider.answer = (request: ModelRequest): ModelReply => {
    // A title request names a Thread and is no call of this case.
    if (titleWords(request) !== null) return { text: 'Named work' };
    const result = lastToolResult(request);
    if (result !== undefined) results.push(result);
    // A question about something else has its own Turn and no calls of this case.
    const toolCalls = rounds[next++];
    return toolCalls ? { toolCalls } : { text: 'Shall I start this?' };
  };
  return results;
}
/** The words that a request wants a title for, or null for every other request of a model. */
function titleWords({ body }: ModelRequest): string | null {
  if (!JSON.stringify(body?.messages?.[0] ?? '').includes('into a short, natural title'))
    return null;
  const { content } = body.messages.at(-1);
  const text =
    typeof content === 'string'
      ? content
      : content.map(({ text: part }: { text: string }) => part).join('');
  return text.replace(/^User: /, '').replace(/\nTitle:$/, '');
}

const task = (value: object = TASK): Call => ({ name: 'task_start', arguments: value });
const goal = (value: object = { intent: INTENT }): Call => ({
  name: 'goal_create',
  arguments: value,
});

/** A person in their private conversation with the Assistant. */
async function talk(core: Core, person: Person = seed.team.owner) {
  const { workspaceId } = seed.team;
  const call = (operation: string, input: object = {}, requestId?: string) =>
    core.call(operation, { workspaceId, ...input }, person.session, requestId);
  const { id: threadId } = ok(await call('thread.create', { name: 'Talk', visibility: 'private' }));
  const submit = (input = 'Have somebody do this.', requestId: string = randomUUID()) =>
    call(
      'conversation.submit',
      { threadId, targetRef: 'internal-role:assistant', input },
      requestId
    );
  return {
    threadId,
    call,
    submit,
    ask: async () => {
      const body = ok(await submit());
      expect(body.outcome, 'the answer of the model becomes a question').toBe(
        'clarification-needed'
      );
      expect(body.item?.type).toBe('user-input-request');
      return body.item;
    },
    answer: (item: { userInputRequestId: string }, choice: string, requestId?: string) =>
      call(
        'question.answer',
        {
          threadId,
          userInputRequestId: item.userInputRequestId,
          answers: { handoff: [choice] },
        },
        requestId
      ),
    items: async () => ok(await call('thread.items', { threadId })).items,
    threads: async (receiver = workspaceId) =>
      ok(await call('thread.list', { workspaceId: receiver })).items,
  };
}
type Talk = Awaited<ReturnType<typeof talk>>;

const titled = (items: readonly { title?: string }[], title: string) =>
  items.filter((item) => item.title === title);

/** The Task that a conversation shows, after its Worker has ended. */
async function taskOf(core: Core, host: OutsideHost, { items, threads, threadId }: Talk) {
  const [handoff] = titled(await items(), 'Task Mode handoff') as { causationId: string }[];
  if (!handoff) throw new Error('The conversation shows no Task.');
  const thread = (await threads()).find(
    (one: { parentThreadId?: string }) => one.parentThreadId === threadId
  );
  const { workspaceId, owner } = seed.team;
  const place = { workspaceId, threadId: thread.id, turnId: handoff.causationId };
  const end = await endOfTask(core, host, place, owner);
  const worker = host.turns.find(({ lineage }) => lineage.turnId === place.turnId);
  return { thread, end, worker };
}

describe('a proposal', () => {
  it('shows the exact work and its Workspace, and starts nothing', async () => {
    const { core, host } = await open(seed);
    const talking = await talk(core);
    const count = (await talking.threads()).length;
    const work = { ...TASK, agentId: WORKER_AGENT };
    const results = propose([task(work)]);
    const requestId = randomUUID();
    const reply = await talking.submit('Have somebody fix the build.', requestId);
    expect(reply).toMatchObject({
      status: 202,
      body: {
        outcome: 'clarification-needed',
        handoff: null,
        turn: { status: 'completed' },
        item: {
          type: 'user-input-request',
          assistantHandoff: { kind: 'task', targetWorkspaceId: seed.team.workspaceId, ...work },
        },
      },
    });
    const [question] = reply.body.item.questions;
    for (const shown of ['Shared', seed.team.workspaceId, WORKER_AGENT, TASK.input])
      expect(question.question).toContain(shown);
    expect(results).toMatchObject([{ code: 'handoff_confirmation_required' }]);
    expect(await talking.items()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'assistant-message', text: 'Shall I start this?' }),
      ])
    );

    // The same message again asks nobody and gets the same question.
    const asked = provider.requests.length;
    const again = await talking.submit('Have somebody fix the build.', requestId);
    expect(again.body).toMatchObject({ outcome: 'clarification-needed', item: reply.body.item });
    expect(provider.requests).toHaveLength(asked);
    expect(await talking.threads()).toHaveLength(count);
    expect(host.turns).toEqual([]);
  });

  it('is one for each answer, and the first one stands', async () => {
    const { core } = await open(seed);
    const talking = await talk(core);
    const results = propose([task()], [goal()]);
    const item = await talking.ask();
    expect(item.assistantHandoff).toMatchObject({ kind: 'task', ...TASK });
    expect(results.at(-1)).toMatchObject({ code: 'handoff_already_proposed' });
    const requests = (await talking.items()).filter(
      ({ type }: { type: string }) => type === 'user-input-request'
    );
    expect(requests).toHaveLength(1);
  });

  it('is not asked when the Assistant ends without an answer', async () => {
    const { core } = await open(seed);
    const talking = await talk(core);
    let asked = 0;
    provider.answer = () =>
      asked++ === 0 ? { toolCalls: [task()] } : { status: 400, message: 'No.' };
    expect(await talking.submit()).toMatchObject({
      status: 200,
      body: {
        outcome: 'refused',
        handoff: null,
        turn: { status: 'failed' },
      },
    });
    expect(await talking.items()).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ type: 'user-input-request' })])
    );
  });

  it.each([
    [
      'an Agent that does not exist',
      task({ ...TASK, agentId: 'agent_nobody' }),
      'task_mode_not_delegated',
    ],
    ['a credential', goal({ intent: `Use sk-${'a1B2'.repeat(12)}` }), 'handoff_holds_credential'],
    ['no words', task({ input: ' \n ' }), 'invalid_tool_input'],
  ])('is refused to the model for %s', async (_name, call, code) => {
    const { core } = await open(seed);
    const talking = await talk(core);
    const results = propose([call]);
    expect((await talking.submit()).body.outcome).toBe('answered');
    expect(results).toMatchObject([{ code }]);
  });
});

describe('a confirmed proposal', () => {
  it('starts exactly the shown Task, and nothing else of the conversation goes along', async () => {
    const { core, host } = await open(seed);
    const gatewayKey = {
      scopeKind: 'server' as const,
      ownerId: 'server',
      kind: 'gateway',
      instanceId: 'default',
    };
    const administrator = seed.team.administrator;
    const before = await readStandingConfig(core, administrator.session, gatewayKey);
    if (!before.currentRevisionId || !before.document) {
      throw new Error('Expected selected Server gateway configuration.');
    }
    await applyStandingConfig(
      core,
      administrator.session,
      gatewayKey,
      {
        ...before.document,
        titleLogicalModelId: before.document.defaultLogicalModelId ?? 'core',
      },
      before,
      'Name Tasks with the default logical model.'
    );
    try {
      const talking = await talk(core);
      propose([task()]);
      const { body } = await talking.submit('My secret is the blue door. Have somebody do this.');
      expect(body.outcome, 'the answer of the model becomes a question').toBe(
        'clarification-needed'
      );
      expect(body.item?.type).toBe('user-input-request');
      const answerId = randomUUID();
      const titlesBefore = provider.requests.filter(
        (request) => titleWords(request) !== null
      ).length;
      ok(await talking.answer(body.item, CONFIRM, answerId));
      const { thread, end, worker } = await taskOf(core, host, talking);
      expect(thread).toMatchObject({ visibility: 'workspace', threadSource: 'worker' });
      expect(end.status).toBe('completed');
      expect(worker?.input).toContain(TASK.input);
      expect(JSON.stringify(worker?.input)).not.toMatch(/blue door|Shall I start/);
      const given = ok(await talking.call('thread.items', { threadId: thread.id })).items;
      expect(given[0]).toMatchObject({ type: 'user-message', text: TASK.input });
      expect(JSON.stringify(given)).not.toMatch(/blue door|Shall I start/);
      expect(await talking.items()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'user-input-response',
            causationId: body.item.id,
            answers: { handoff: [CONFIRM] },
          }),
        ])
      );

      // The create that won asks the title model once, with the words of the Task.
      let named: string;
      try {
        named = await eventually('the Task Thread has the name of the title model', async () => {
          const found = (await talking.threads()).find(
            (one: { id: string }) => one.id === thread.id
          );
          return found?.name === 'Named work' ? found.name : undefined;
        });
      } catch (error) {
        // Why the name never came: did the request reach the model, and what did the ledger record?
        try {
          const count =
            provider.requests.filter((request) => titleWords(request) !== null).length -
            titlesBefore;
          const usage = ok(await talking.call('usage.read'));
          const calls = (usage.capabilityCalls ?? []).filter(
            (call: { operation: string; threadId?: string }) =>
              call.operation === 'llm.title_generation' && call.threadId === thread.id
          );
          console.error(
            `title requests of this case: ${count}; title calls of the Thread in usage.read: ${JSON.stringify(calls)}`
          );
        } catch (diagnostics) {
          console.error('the timeout diagnostics themselves failed', diagnostics);
        }
        throw error;
      }
      expect(named).toBe('Named work');
      const titles = provider.requests.filter((request) => titleWords(request) !== null);
      expect(titles).toHaveLength(titlesBefore + 1);
      expect(titleWords(titles[titles.length - 1]!)).toContain('Fix the build');

      // The repeated answer starts nothing again and asks for no second name.
      ok(await talking.answer(body.item, CONFIRM, answerId));
      expect(provider.requests.filter((request) => titleWords(request) !== null)).toHaveLength(
        titlesBefore + 1
      );
    } finally {
      const current = await readStandingConfig(core, administrator.session, gatewayKey);
      await applyStandingConfig(
        core,
        administrator.session,
        gatewayKey,
        before.document,
        current,
        'Restore the previous gateway title model.'
      );
    }
  });

  it('starts once, also when the answer comes again', async () => {
    const { core, host } = await open(seed);
    const talking = await talk(core);
    propose([task()]);
    const item = await talking.ask();
    const requestId = randomUUID();
    const [first, second] = await Promise.all([
      talking.answer(item, CONFIRM, requestId),
      talking.answer(item, CONFIRM, requestId),
    ]);
    ok(first);
    ok(second);
    ok(await talking.answer(item, CONFIRM, requestId));
    await taskOf(core, host, talking);
    expect(host.turns).toHaveLength(1);
    expect(titled(await talking.items(), 'Task Mode handoff')).toHaveLength(1);
  });

  it('creates exactly the shown Goal', async () => {
    const { core } = await open(seed);
    const talking = await talk(core);
    propose([goal({ intent: `  ${INTENT}  ` })]);
    const item = await talking.ask();
    expect(item.assistantHandoff).toMatchObject({ kind: 'goal', intent: INTENT });
    ok(await talking.answer(item, CONFIRM));
    const [handoff, ...more] = titled(await talking.items(), 'Goal Mode handoff') as {
      causationId: string;
      summary: string;
    }[];
    expect(more).toEqual([]);
    const threadId = /th_[0-9a-f-]+/.exec(handoff?.summary ?? '')?.[0];
    const goalView = ok(
      await talking.call('goal.read', { threadId, goalId: handoff?.causationId })
    );
    expect(goalView.goal.intent).toBe(INTENT);
    const goalItems = ok(await talking.call('thread.items', { threadId })).items;
    expect(goalView.conversationThreadIds ?? []).not.toContain(talking.threadId);
    expect(JSON.stringify(goalView)).not.toContain(talking.threadId);
    expect(JSON.stringify(goalItems)).not.toContain(talking.threadId);
  });

  it('starts in the Workspace that the question names', async () => {
    const { core } = await open(seed);
    const { owner } = seed.team;
    const receiver = ok(await core.call('workspace.create', { name: 'Garden' }, owner.session)).id;
    const talking = await talk(core);
    propose([goal({ intent: INTENT, targetWorkspaceId: receiver })]);
    const item = await talking.ask();
    expect(item.questions[0].question).toContain('Garden');
    ok(await talking.answer(item, CONFIRM));
    expect(titled(await talking.items(), 'Goal Mode handoff')).toHaveLength(1);
    expect(await talking.threads(receiver)).toMatchObject([{ name: INTENT }]);
  });

  it('starts nothing when the person lost the receiving Workspace, and says so', async () => {
    const { core } = await open(seed);
    const { owner, member } = seed.team;
    const receiver = ok(await core.call('workspace.create', { name: 'Garden' }, owner.session)).id;
    await joinWorkspace(core, receiver, owner, member);
    const talking = await talk(core, member);
    propose([goal({ intent: INTENT, targetWorkspaceId: receiver })]);
    const item = await talking.ask();
    await removeMember(core, receiver, owner, member);
    ok(await talking.answer(item, CONFIRM));
    expect(titled(await talking.items(), 'Handoff refused')).toMatchObject([{ level: 'warning' }]);
    const input = { workspaceId: receiver };
    expect(ok(await core.call('thread.list', input, owner.session)).items).toEqual([]);
  });

  it('refuses, once, a Goal whose Workspace was deleted meanwhile, and the next one starts', async () => {
    const { core } = await open(seed);
    const { owner } = seed.team;
    const receiver = ok(await core.call('workspace.create', { name: 'Garden' }, owner.session)).id;
    const talking = await talk(core);
    propose([goal({ intent: INTENT, targetWorkspaceId: receiver })]);
    const item = await talking.ask();
    const archive = { workspaceId: receiver, deleteAfter: true };
    ok(await core.call('workspace.archive', archive, owner.session));
    ok(await talking.answer(item, CONFIRM));
    await expect
      .poll(async () => titled(await talking.items(), 'Handoff refused'), { timeout: 20_000 })
      .toMatchObject([{ level: 'warning' }]);
    // The refused one does not stand in the way of the next confirmed work.
    propose([goal()]);
    ok(await talking.answer(await talking.ask(), CONFIRM));
    await expect
      .poll(async () => titled(await talking.items(), 'Goal Mode handoff').length, {
        timeout: 20_000,
      })
      .toBe(1);
    expect(titled(await talking.items(), 'Handoff refused')).toHaveLength(1);
  });

  /** The Goal that the conversation shows as the confirmed work. */
  async function shownGoal({ call, items }: Talk) {
    const [handoff, ...more] = titled(await items(), 'Goal Mode handoff') as {
      causationId: string;
      summary: string;
    }[];
    expect(more).toEqual([]);
    const threadId = /th_[0-9a-f-]+/.exec(handoff?.summary ?? '')?.[0];
    return ok(await call('goal.read', { threadId, goalId: handoff?.causationId })).goal;
  }
  /** Creates a Goal as the person does with a request ID of their own choice. */
  const createGoal = async ({ call }: Talk, intent: string, requestId: string) =>
    ok(await call('goal.create', { intent, requestId }, requestId)).goal;

  it('starts beside another Goal that the person made with the ID of the question', async () => {
    const { core } = await open(seed);
    const talking = await talk(core);
    propose([goal()]);
    const item = await talking.ask();
    const other = await createGoal(talking, 'Other work', item.userInputRequestId);
    ok(await talking.answer(item, CONFIRM));
    const started = await shownGoal(talking);
    expect(started.goalId).not.toBe(other.goalId);
    expect(started.intent).toBe(INTENT);
  });

  it('never shows a Goal with another intent as the confirmed one, also in its place', async () => {
    const { core } = await open(seed);
    const talking = await talk(core);
    propose([goal()]);
    const item = await talking.ask();
    const { goalRequestId } = handoffIds(item.userInputRequestId);
    await createGoal(talking, 'Other work', goalRequestId);
    ok(await talking.answer(item, CONFIRM));
    expect(titled(await talking.items(), 'Handoff refused')).toMatchObject([{ level: 'warning' }]);
    expect(titled(await talking.items(), 'Goal Mode handoff')).toEqual([]);
  });

  it('shows the Goal that an earlier start created and did not record', async () => {
    const { core } = await open(seed);
    const talking = await talk(core);
    propose([goal()]);
    const item = await talking.ask();
    // This is the command that a start gives; Core stopped before it could show the result.
    const { goalRequestId } = handoffIds(item.userInputRequestId);
    const first = await createGoal(talking, INTENT, goalRequestId);
    const count = (await talking.threads()).length;
    ok(await talking.answer(item, CONFIRM));
    expect((await shownGoal(talking)).goalId).toBe(first.goalId);
    expect(await talking.threads()).toHaveLength(count);
  });

  it('starts a Task in another Workspace, where its Turn names the Thread without a parent', async () => {
    const { core } = await open(seed);
    const { owner } = seed.team;
    const receiver = ok(await core.call('workspace.create', { name: 'Garden' }, owner.session)).id;
    const talking = await talk(core);
    propose([task({ ...TASK, agentId: WORKER_AGENT, targetWorkspaceId: receiver })]);
    ok(await talking.answer(await talking.ask(), CONFIRM));
    await expect
      .poll(async () => titled(await talking.items(), 'Task Mode handoff'), { timeout: 20_000 })
      .toHaveLength(1);
    const [handoff] = titled(await talking.items(), 'Task Mode handoff') as {
      causationId: string;
    }[];
    const [thread, ...more] = await talking.threads(receiver);
    expect(more).toEqual([]);
    // Nothing in the receiving Workspace points at the private conversation.
    expect(thread).toMatchObject({ threadSource: 'worker' });
    expect(thread.parentThreadId ?? null).toBeNull();
    const place = { workspaceId: receiver, threadId: thread.id, turnId: handoff?.causationId };
    expect(ok(await core.call('turn.read', place, owner.session))).toMatchObject({
      id: handoff?.causationId,
    });
  });

  it('starts after Core stopped between the answer and the start', async () => {
    const { core, host } = await open(seed);
    const talking = await talk(core);
    propose([task()]);
    const item = await talking.ask();
    // The conversation is busy, so the answer is stored and the work waits for the end of the Turn.
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    provider.answer = async () => {
      await held;
      return { text: 'Late.' };
    };
    const busy = talking.submit('And something else.').catch(() => null);
    await expect
      .poll(
        async () =>
          ok(
            await talking.call('thread.read', {
              threadId: talking.threadId,
            })
          ).turns?.at(-1)?.status ?? 'running'
      )
      .toBe('running');
    ok(await talking.answer(item, CONFIRM));
    expect(titled(await talking.items(), 'Task Mode handoff')).toEqual([]);
    // The Host loses its Core too, and comes back to the new one.
    await host.disconnect();
    await core.kill();
    release();
    await busy;
    const next = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
    await host.connect();
    const { workspaceId, owner } = seed.team;
    const items = async () =>
      ok(
        await next.call('thread.items', { workspaceId, threadId: talking.threadId }, owner.session)
      ).items;
    await expect
      .poll(async () => titled(await items(), 'Task Mode handoff').length, { timeout: 20_000 })
      .toBe(1);
    const { end } = await taskOf(next, host, {
      ...talking,
      items,
      threads: async () => ok(await next.call('thread.list', { workspaceId }, owner.session)).items,
    });
    expect(end.status).toBe('completed');
    expect(host.turns).toHaveLength(1);
  });
});

it.each([
  [
    'declines',
    (talking: Talk, item: { userInputRequestId: string }) => talking.answer(item, 'Do not start'),
    { type: 'user-input-response' },
  ],
  [
    'withdraws',
    (talking: Talk, item: { userInputRequestId: string }) =>
      talking.call('pending-request.withdraw', {
        threadId: talking.threadId,
        pendingRequestId: item.userInputRequestId,
      }),
    { title: 'Request withdrawn' },
  ],
])(
  'starts nothing when the person %s, and the conversation shows it',
  async (_name, end, shown) => {
    const { core, host } = await open(seed);
    const talking = await talk(core);
    const count = (await talking.threads()).length;
    propose([task()]);
    const item = await talking.ask();
    ok(await end(talking, item));
    expect(await talking.items()).toEqual(
      expect.arrayContaining([expect.objectContaining({ ...shown, causationId: item.id })])
    );
    expect(await talking.threads()).toHaveLength(count);
    expect(host.turns).toEqual([]);
  }
);

it('starts nothing when the conversation ends before the answer, and it shows that', async () => {
  const { core, host } = await open(seed);
  const talking = await talk(core);
  propose([task()]);
  const item = await talking.ask();
  ok(await talking.call('thread.archive', { threadId: talking.threadId }));
  expect(await talking.items()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ title: 'Request ended', causationId: item.id }),
    ])
  );
  expect((await talking.answer(item, CONFIRM)).status).toBeGreaterThanOrEqual(400);
  const tasks = (await talking.threads()).filter(
    (one: { parentThreadId?: string }) => one.parentThreadId === talking.threadId
  );
  expect(tasks).toEqual([]);
  expect(host.turns).toEqual([]);
});

it('starts nothing when nobody answered in time, and the conversation shows it', async () => {
  const { core, host } = await open(seed);
  const talking = await talk(core);
  const count = (await talking.threads()).length;
  propose([task()]);
  const item = await talking.ask();
  await host.disconnect();
  await core.stop();
  const later = await startCore({ dataRoot: core.dataRoot, mode: 'server', daysLater: 2 });
  const owner = await openSession(later, 'owner');
  const { workspaceId } = seed.team;
  const call = (operation: string, input: object) =>
    later.call(operation, { workspaceId, ...input }, owner.session);
  const items = async () => ok(await call('thread.items', { threadId: talking.threadId })).items;
  await expect
    .poll(async () => titled(await items(), 'Request expired'), { timeout: 20_000 })
    .toMatchObject([{ causationId: item.id }]);
  const answer = await call('question.answer', {
    threadId: talking.threadId,
    userInputRequestId: item.userInputRequestId,
    answers: { handoff: [CONFIRM] },
  });
  expect(answer.status).toBeGreaterThanOrEqual(400);
  expect(ok(await call('thread.list', {})).items).toHaveLength(count);
  expect(titled(await items(), 'Task Mode handoff')).toEqual([]);
});

it('stopping an active Assistant chat settles the waiting submission and replay as refused with interrupted provider_call_aborted, while a provider failure settles as failed', async () => {
  const { core } = await open(seed);
  const talking = await talk(core);
  const previousAnswer = provider.answer;
  provider.answer = () => ({ text: 'Holding...', hold: true });
  try {
    const requestId = randomUUID();
    const pendingSubmit = talking.submit('Draft a summary that I will stop mid-flight.', requestId);
    await expect
      .poll(() => provider.waiting(), { timeout: 15_000, interval: 50 })
      .toBeGreaterThanOrEqual(1);

    const activeTurn = ok(
      await talking.call('thread.timeline', { threadId: talking.threadId })
    ).runs.find((run: { status: string }) => run.status === 'running');
    expect(activeTurn).toBeDefined();

    ok(await talking.call('turn.interrupt', { threadId: talking.threadId, turnId: activeTurn.id }));

    const abortedResponse = await pendingSubmit;
    expect(ok(abortedResponse)).toMatchObject({
      outcome: 'refused',
      turn: {
        id: activeTurn.id,
        status: 'interrupted',
        error: { code: 'provider_call_aborted' },
      },
      item: { type: 'status', level: 'warning' },
    });

    const storedTurn = ok(
      await talking.call('turn.read', { threadId: talking.threadId, turnId: activeTurn.id })
    );
    expect(storedTurn.status).toBe('interrupted');
    expect(storedTurn.error?.code).toBe('provider_call_aborted');

    // Replaying the exact same requestId returns the identical settled interrupted response.
    const replayAborted = await talking.submit(
      'Draft a summary that I will stop mid-flight.',
      requestId
    );
    expect(replayAborted.status).toBe(200);
    expect(replayAborted.body).toEqual(abortedResponse.body);

    // Negative control: a provider failure without a stop must NOT look like a stop.
    provider.answer = () => ({ status: 500, message: 'Upstream down' });
    const failedResponse = await talking.submit('Trigger a provider error without stopping.');
    expect(ok(failedResponse)).toMatchObject({
      outcome: 'refused',
      turn: {
        status: 'failed',
        error: { code: expect.any(String) },
      },
      item: { type: 'status', level: 'warning' },
    });
    expect(failedResponse.body.turn.error.code).not.toBe('provider_call_aborted');
  } finally {
    provider.answer = previousAnswer;
    provider.settle('complete');
  }
}, 60_000);

it('cannot be answered by an administrator for the person, and nothing starts', async () => {
  const { core, host } = await open(seed);
  const { workspaceId, administrator } = seed.team;
  const talking = await talk(core);
  const count = (await talking.threads()).length;
  propose([task()]);
  const item = await talking.ask();
  const input = {
    workspaceId,
    threadId: talking.threadId,
    userInputRequestId: item.userInputRequestId,
    answers: { handoff: [CONFIRM] },
  };
  const answer = await core.call('question.answer', input, administrator.session);
  expect(answer.status).toBeGreaterThanOrEqual(400);
  expect(await talking.items()).not.toEqual(
    expect.arrayContaining([expect.objectContaining({ type: 'user-input-response' })])
  );
  expect(await talking.threads()).toHaveLength(count);
  expect(host.turns).toEqual([]);
});
