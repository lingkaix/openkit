// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { pauseAgentWork } from '../test-support/agent-work-pause.js';
import {
  type Core,
  disposeCores,
  ok,
  type Person,
  runningCore,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { patient, recordOf } from '../test-support/goals.js';
import { restrictThread } from '../test-support/governed-change.js';
import {
  configureModelProvider,
  lastToolResult,
  type ModelProvider,
  type ModelRequest,
  proposeConversationDefaults,
  startModelProvider,
  toolNames,
} from '../test-support/model-provider-stub.js';
import { page } from '../test-support/workspace-content.js';

/*
 * What a person gets who addresses the Knowledge Manager, or the Coordinator of a Goal, in the
 * composer: `A-FLT-60` for the one result of a request, `A-POL-53` for what a private conversation keeps.
 */

let core: Core;

beforeEach(async () => {
  core = await runningCore(core);
});
let provider: ModelProvider;
let team: Awaited<ReturnType<typeof seedTeam>>;
const start = () => startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });

const KNOWLEDGE_MANAGER = 'internal-role:knowledge-manager';
const QUESTION = 'When does the island ferry leave?';
const isQuestion = (request: ModelRequest) => toolNames(request).includes('knowledge_result');
const questions = () => provider.requests.filter(isQuestion);

/** The Knowledge Manager searches, reads the page that it finds, and answers. A Coordinator does nothing. */
function answer(request: ModelRequest) {
  const use = (name: string, input: object) => ({ toolCalls: [{ name, arguments: input }] });
  if (!isQuestion(request)) return { text: 'Considered.' };
  // biome-ignore lint/suspicious/noExplicitAny: A result is read by its documented members.
  const result = lastToolResult(request) as any;
  if (result === undefined) return use('knowledge_retrieval', { query: 'island ferry' });
  if (result.selected) return use('knowledge_page_read', { pageId: result.selected[0].pageId });
  const citationIds = [result.pageId];
  return use('knowledge_result', { answer: 'At nine.', citationIds, uncertainty: 'In summer.' });
}

const call = (
  operation: string,
  input: object,
  person: Person = team.owner,
  requestId = randomUUID()
) => core.call(operation, { workspaceId: team.workspaceId, ...input }, person.session, requestId);
const say = (input: object, requestId = randomUUID(), person: Person = team.owner) =>
  call('conversation.submit', { artifactRefs: [], ...input }, person, requestId);
const openThread = async (visibility: 'private' | 'workspace'): Promise<string> =>
  ok(await call('thread.create', { name: 'Talk', visibility })).id;
const itemsOf = async (threadId: string) => ok(await call('thread.items', { threadId })).items;
const targetIn = async (threadId: string, kind: string, person: Person = team.owner) =>
  ok(await call('conversation.targets', { threadId }, person)).targets.find(
    (target: { kind: string }) => target.kind === kind
  );
/** A Goal whose Coordinator has nothing to do. */
async function openGoal(intent = 'Publish one field guide') {
  const { goal } = ok(await call('goal.create', { intent }));
  const { threadId, goalId } = goal;
  const settled = async () =>
    expect
      .poll(async () => (await targetIn(threadId, 'goal-coordinator')).availability, patient)
      .toBe('available');
  await expect
    .poll(async () => (await itemsOf(threadId)).at(-1)?.text, patient)
    .toBe('Considered.');
  await settled();
  return {
    threadId,
    goalId,
    settled,
    targetRef: (await targetIn(threadId, 'goal-coordinator')).targetRef as string,
    read: async () => ok(await call('goal.read', { threadId, goalId })).goal,
  };
}

beforeAll(async () => {
  team = await seedTeam();
  provider = await startModelProvider(answer);
  core = await start();
  await configureModelProvider(core, team.administrator.session, provider);
  const { notebookRevision: baseRevision } = ok(await call('knowledge.notebook.list', {}));
  const owner = { kind: 'workspace', workspaceId: team.workspaceId } as const;
  const content = page('Ferry timetable', 'The ferry to the island leaves at nine.', owner);
  const file = { path: 'ferry.md', summary: 'Add the ferry', content };
  ok(await call('knowledge.notebook.create', { baseRevision, ...file }));
});
beforeEach(() => {
  provider.requests.length = 0;
  provider.answer = answer;
});
afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

it('A-FLT-60: the Knowledge Manager answers a message in a Thread of its own, once for one request', async () => {
  const threadId = await openThread('private');
  expect(await targetIn(threadId, 'knowledge-manager')).toMatchObject({
    targetRef: KNOWLEDGE_MANAGER,
    availability: 'available',
    unavailableReason: null,
  });
  const requestId = randomUUID();
  const message = { threadId, targetRef: KNOWLEDGE_MANAGER, input: QUESTION };
  const reply = await say(message, requestId);
  const answered = ok(reply);
  expect(answered).toMatchObject({
    outcome: 'answered',
    originatingThreadId: threadId,
    receivingThreadId: answered.turn.threadId,
    turn: { agentId: 'knowledge-manager', status: 'completed' },
  });
  expect(answered.receivingThreadId).not.toBe(threadId);
  // The person reads all of the answer: how sure it is, and what it comes from.
  expect(answered.item.text).toMatch(/^At nine\.\n\n.*In summer\.\n\nSources: .*\/ferry/);

  // The conversation shows the message and where its answer is.
  const [said, line, ...others] = await itemsOf(threadId);
  expect(said).toMatchObject({ type: 'user-message', text: QUESTION });
  expect(line).toMatchObject({ type: 'status', causationId: answered.turn.id });
  expect(line.summary).toContain(answered.receivingThreadId);
  expect(others).toEqual([]);

  const asked = questions().length;
  expect(await say(message, requestId)).toMatchObject({ status: reply.status, body: answered });
  expect(await say({ ...message, input: 'And back?' }, requestId)).toMatchObject({
    status: 409,
    body: { code: 'idempotency_key_conflict' },
  });
  expect(questions()).toHaveLength(asked);
  expect(await itemsOf(threadId)).toHaveLength(2);
});

it('A-POL-53: an answer of the Knowledge Manager has no more readers than the conversation that asked', async () => {
  const restricted = await restrictThread(core, team.workspaceId, team.owner, {
    readers: [team.owner],
    actions: ['thread.read', 'turn.run'],
  });
  const readable = async (threadId: string) => {
    const message = { threadId, targetRef: KNOWLEDGE_MANAGER, input: QUESTION };
    const { receivingThreadId } = ok(await say(message));
    return (await call('thread.items', { threadId: receivingThreadId }, team.member)).status;
  };
  expect(await readable(await openThread('workspace'))).toBe(200);
  expect(await readable(await openThread('private'))).toBe(404);
  expect(await readable(restricted)).toBe(404);
});

it('A-FLT-60: a message to the Knowledge Manager that has no answer says why, on each repeat too', async () => {
  const threadId = await openThread('private');
  const message = { threadId, targetRef: KNOWLEDGE_MANAGER, input: QUESTION };
  provider.answer = () => ({ text: 'I will not use the Tool.' });
  const requestId = randomUUID();
  const failed = await say(message, requestId);
  expect(ok(failed)).toMatchObject({
    outcome: 'refused',
    receivingThreadId: threadId,
    turn: { status: 'failed', error: { code: 'knowledge_query_failed' } },
    item: { type: 'status', level: 'warning' },
  });
  const asked = questions().length;
  expect(await say(message, requestId)).toMatchObject({
    status: 200,
    body: failed.body,
  });
  expect(questions()).toHaveLength(asked);
  expect((await itemsOf(threadId)).at(-1)).toMatchObject({ level: 'warning' });

  // While a question runs, its conversation takes no other message.
  provider.answer = () => ({ text: 'Let me think.', hold: true });
  const stopped = say(message);
  await expect.poll(provider.waiting, patient).toBe(1);
  expect(await targetIn(threadId, 'knowledge-manager')).toMatchObject({ availability: 'busy' });
  expect(await say(message)).toMatchObject({ status: 409, body: { code: 'thread_busy' } });
  // A person who stops the message stops the question.
  const { turnId } = (await itemsOf(threadId)).at(-1);
  ok(await call('turn.interrupt', { threadId, turnId }));
  expect(ok(await stopped)).toMatchObject({
    outcome: 'refused',
    receivingThreadId: threadId,
    turn: { id: turnId, status: 'interrupted', error: { code: 'internal_agent_aborted' } },
    item: { type: 'status', level: 'warning' },
  });
  expect(provider.waiting()).toBe(0);
  expect(await targetIn(threadId, 'knowledge-manager')).toMatchObject({
    availability: 'available',
  });
});

it('A-FLT-60: a question that a stopped server left is not asked again', async () => {
  const threadId = await openThread('private');
  const message = { threadId, targetRef: KNOWLEDGE_MANAGER, input: QUESTION };
  const requestId = randomUUID();
  provider.answer = () => ({ text: 'Let me think.', hold: true });
  const lost = say(message, requestId).catch(() => null);
  await expect.poll(provider.waiting, patient).toBe(1);
  await core.kill();
  await lost;
  core = await start();
  const asked = questions().length;
  expect(ok(await say(message, requestId))).toMatchObject({
    outcome: 'refused',
    receivingThreadId: threadId,
    turn: { status: 'interrupted', error: { code: 'server_stopped' } },
    item: { type: 'status', level: 'warning' },
  });
  expect(questions()).toHaveLength(asked);
  expect(await targetIn(threadId, 'knowledge-manager')).toMatchObject({
    availability: 'available',
  });
});

it('A-FLT-60: an explicit message on the work Thread revises the Goal intent once', async () => {
  const { threadId, goalId, targetRef, read, settled } = await openGoal();
  const before = await read();
  const requestId = randomUUID();
  const intent = 'Publish the field guide in German';
  const message = { threadId, targetRef, input: intent };
  const reply = await say(message, requestId);
  expect(reply).toMatchObject({
    status: 202,
    body: {
      outcome: 'accepted',
      originatingThreadId: threadId,
      receivingThreadId: threadId,
      targetRef,
      turn: { status: 'completed', threadId },
      item: { type: 'status', causationId: goalId },
      explanation: 'The Goal took this message as its intent.',
    },
  });
  const revised = { intent, intentRevision: before.intentRevision + 1 };
  expect(await read()).toMatchObject(revised);
  await expect
    .poll(() => provider.requests.map((request) => recordOf(request).goal.intent), patient)
    .toContain(intent);
  await settled();
  const shown = await itemsOf(threadId);
  expect(shown.filter(({ text }: { text?: string }) => text === intent)).toHaveLength(1);
  const replay = { status: 202, body: reply.body };
  expect(await say(message, requestId)).toMatchObject(replay);
  expect(await say({ ...message, input: 'In French' }, requestId)).toMatchObject({
    status: 409,
    body: { code: 'idempotency_key_conflict' },
  });
  expect(await read()).toMatchObject(revised);
  const later = 'Publish it in Danish';
  ok(
    await call('goal.intent.revise', {
      threadId,
      goalId,
      expectedRevision: revised.intentRevision,
      intent: later,
    })
  );
  expect(await say(message, requestId)).toMatchObject(replay);
  expect(await read()).toMatchObject({ intent: later });
  await settled();
  ok(
    await call('goal.cancel', {
      threadId,
      goalId,
      expectedRevision: (await read()).changeRevision,
      reason: 'No guide',
    })
  );
  expect(await targetIn(threadId, 'goal-coordinator')).toBeUndefined();
  expect(await say(message)).toMatchObject({ status: 409, body: { code: 'target_missing' } });
  expect(await say(message, requestId)).toMatchObject(replay);
});

async function linkConversation(threadId: string, goalId: string) {
  const { conversationThreadIds } = ok(
    await call('goal.conversation.link', { threadId, goalId, title: 'Guide questions' })
  );
  expect(conversationThreadIds).toHaveLength(1);
  const [linked] = conversationThreadIds;
  expect(linked).not.toBe(threadId);
  return linked as string;
}

it('A-FLT-60: a status question in a linked conversation does not replace the Goal intent', async () => {
  const { threadId, goalId, read, settled } = await openGoal();
  const linked = await linkConversation(threadId, goalId);
  const target = await targetIn(linked, 'goal-coordinator');
  expect(target).toMatchObject({ availability: 'available' });
  const before = await read();
  const requestId = randomUUID();
  const input = 'How far along is the field guide?';
  const message = { threadId: linked, targetRef: target.targetRef, input };
  const reply = await say(message, requestId);
  const { receivingThreadId } = ok(reply);
  expect(receivingThreadId).toBe(linked);
  expect(reply.body).toMatchObject({ originatingThreadId: linked, targetRef: target.targetRef });
  await expect
    .poll(async () => (await itemsOf(receivingThreadId)).at(-1)?.text, patient)
    .toBe('Considered.');
  const shown = await itemsOf(receivingThreadId);
  expect(shown.filter(({ text }: { text?: string }) => text === input)).toHaveLength(1);
  const replay = { status: reply.status, body: reply.body };
  expect(await say(message, requestId)).toMatchObject(replay);
  expect(await say({ ...message, input: 'In French' }, requestId)).toMatchObject({
    status: 409,
    body: { code: 'idempotency_key_conflict' },
  });
  expect(await itemsOf(receivingThreadId)).toEqual(shown);
  expect(await read()).toMatchObject({
    intent: before.intent,
    intentRevision: before.intentRevision,
  });

  // A later explicit revision must not retarget the retry of a conversation.
  const later = 'Publish it in Danish';
  const { intentRevision } = await read();
  const revision = { threadId, goalId, expectedRevision: intentRevision, intent: later };
  ok(await call('goal.intent.revise', revision));
  expect(await say(message, requestId)).toMatchObject(replay);
  expect(await read()).toMatchObject({ intent: later });
  await settled();

  // A provider failure in a linked Goal conversation settles with outcome refused and replays once.
  const failedRequestId = randomUUID();
  const failedMessage = {
    threadId: linked,
    targetRef: target.targetRef,
    input: 'Did the map draft finish?',
  };
  provider.answer = () => ({ status: 400, message: 'private-goal-provider-400' });
  const failedGoalReply = await say(failedMessage, failedRequestId);
  expect(ok(failedGoalReply)).toMatchObject({
    outcome: 'refused',
    receivingThreadId: linked,
    turn: {
      status: 'failed',
      error: { code: expect.any(String), presentation: { summary: expect.any(String) } },
    },
    item: { type: 'status', level: 'warning' },
  });
  expect(failedGoalReply.raw).not.toContain('private-goal-provider-400');
  const goalRequestsAfterFail = provider.requests.length;
  provider.answer = answer;
  expect(await say(failedMessage, failedRequestId)).toMatchObject({
    status: 200,
    body: failedGoalReply.body,
  });
  expect(provider.requests).toHaveLength(goalRequestsAfterFail);

  // A Goal that has ended takes no message. What it took before keeps its result.
  const { changeRevision: expectedRevision } = await read();
  ok(await call('goal.cancel', { threadId, goalId, expectedRevision, reason: 'No guide' }));
  expect(await targetIn(linked, 'goal-coordinator')).toBeUndefined();
  expect(await say(message)).toMatchObject({ status: 409, body: { code: 'target_missing' } });
  expect(await say(message, requestId)).toMatchObject(replay);
});

it('A-FLT-60: two linked conversations retain separate identities and cannot be reassigned to another Goal', async () => {
  const { threadId, goalId } = await openGoal();
  const other = await openGoal('Publish the timetable');
  const address = { threadId, goalId };
  const link = (title: string, id = randomUUID()) =>
    call('goal.conversation.link', { ...address, title }, team.owner, id);
  const id = randomUUID();
  const first = ok(await link('Map questions', id));
  expect(first.conversationThreadIds).toHaveLength(1);
  const [maps] = first.conversationThreadIds;
  expect(maps).not.toBe(threadId);
  const second = ok(await link('Index questions'));
  expect(second.conversationThreadIds).toHaveLength(2);
  const index = second.conversationThreadIds.find((candidate: string) => candidate !== maps);
  expect(index).toBeTruthy();
  for (const [child, name] of [
    [maps, 'Map questions'],
    [index, 'Index questions'],
  ]) {
    expect(ok(await call('thread.read', { threadId: child }))).toMatchObject({
      name,
      parentThreadId: threadId,
      entryPath: 'conversation',
    });
  }
  ok(await link('Map questions', id));
  const otherAddress = { threadId: other.threadId, goalId: other.goalId };
  const before = ok(await call('goal.read', otherAddress));
  expect(
    await call('goal.conversation.link', { ...otherAddress, conversationThreadId: maps })
  ).toMatchObject({ status: 404, body: { code: 'not_found' } });
  expect(ok(await call('goal.read', otherAddress)).conversationThreadIds).toEqual(
    before.conversationThreadIds
  );
  const after = ok(await call('goal.read', address));
  expect(after.conversationThreadIds.toSorted()).toEqual([maps, index].toSorted());
  expect(after.tasks).toEqual([]);
  expect(after.cards).toEqual([]);
});

it('A-RUN-12: a person can ask about the board while the work Turn and its signals wait', async () => {
  const { threadId, goalId, targetRef } = await openGoal();
  const elsewhere = await openThread('workspace');
  expect(await targetIn(elsewhere, 'goal-coordinator')).toBeUndefined();
  expect(await say({ threadId: elsewhere, targetRef, input: 'In German' })).toMatchObject({
    status: 409,
    body: { code: 'target_missing' },
  });
  const linked = await linkConversation(threadId, goalId);
  const add = (description: string) =>
    call('goal.card.create', { threadId, goalId, description, disposition: 'selected' });
  provider.answer = () => ({ text: 'Work in progress', hold: true });
  try {
    ok(await add('Prepare trail maps'));
    await expect.poll(provider.waiting, patient).toBe(1);
    for (const note of ['Draw the coast', 'Mark the railway', 'Add a scale']) ok(await add(note));
    const input = 'Which maps need my help?';
    const asked = provider.requests.length;
    provider.answer = () => ({ text: 'The coast map needs a decision.' });
    expect(await targetIn(threadId, 'goal-coordinator')).toMatchObject({
      availability: 'busy',
      steerAvailability: 'unsupported',
    });
    expect(await say({ threadId, targetRef, input: 'In French' })).toMatchObject({
      status: 409,
      body: { code: 'thread_busy' },
    });
    const target = await targetIn(linked, 'goal-coordinator');
    expect(target).toMatchObject({ availability: 'available' });
    const { receivingThreadId } = ok(
      await say({ threadId: linked, targetRef: target.targetRef, input })
    );
    expect(receivingThreadId).toBe(linked);
    await expect
      .poll(async () => (await itemsOf(receivingThreadId)).at(-1)?.text, patient)
      .toBe('The coast map needs a decision.');
    expect(provider.waiting()).toBe(1);
    const prompt = provider.requests.slice(asked).find((request) => request.raw.includes(input));
    expect(prompt?.raw).toContain('Draw the coast');
    expect(prompt?.raw).not.toContain('Work in progress');
  } finally {
    provider.answer = answer;
    provider.settle('complete');
  }
});

it('conversation.targets: nobody is available in a Thread that takes no message', async () => {
  const targetsOf = async (threadId: string) =>
    ok(await call('conversation.targets', { threadId })).targets;
  const refusedAs = async (threadId: string, code: string) => {
    for (const { targetRef, availability, unavailableReason } of await targetsOf(threadId)) {
      expect({ targetRef, availability }).toEqual({ targetRef, availability: 'unavailable' });
      expect(unavailableReason).toMatch(/^This Thread /);
    }
    expect(await say({ threadId, targetRef: KNOWLEDGE_MANAGER, input: QUESTION })).toMatchObject({
      status: 409,
      body: { code },
    });
  };
  const threadId = await openThread('private');
  const { receivingThreadId } = ok(
    await say({ threadId, targetRef: KNOWLEDGE_MANAGER, input: QUESTION })
  );
  await refusedAs(receivingThreadId, 'thread_entry_path_mismatch');

  ok(await call('thread.archive', { threadId }));
  await refusedAs(threadId, 'target_unavailable');
  ok(await call('thread.update', { threadId, status: 'active' }));
  expect(await targetIn(threadId, 'knowledge-manager')).toMatchObject({
    availability: 'available',
  });
});

it('conversation.submit: a Goal refuses a message that it cannot take as it is, before anything is stored', async () => {
  const { threadId, targetRef, read } = await openGoal();
  const before = { goal: await read(), items: await itemsOf(threadId) };
  const contentDigest = `sha256:${'a'.repeat(64)}`;
  const file = { name: 'a.txt', mediaType: 'text/plain', sizeBytes: 1, contentDigest };
  for (const [input, code] of [
    [{ input: 'With a file', fileInputs: [file] }, 'file_inputs_not_applicable'],
    [{ input: 'x'.repeat(16_001) }, 'message_too_long'],
    [{ input: 'With a model', logicalModelId: 'smart' }, 'model_not_allowed'],
    [{ input: 'With an effort', reasoningEffort: 'low' }, 'model_not_allowed'],
  ] as const)
    expect(await say({ threadId, targetRef, ...input })).toMatchObject({ body: { code } });
  expect({ goal: await read(), items: await itemsOf(threadId) }).toEqual(before);
});

it('A-POL-53: an Artifact of a private conversation reaches the Knowledge Manager, and no Goal', async () => {
  const { administrator } = team;
  // The administration conversation is private, and the change that it prepares is an Artifact there.
  await proposeConversationDefaults(core, provider, administrator);
  const workspaces = ok(await call('workspace.list', { workspaceId: undefined }, administrator));
  const workspaceId = workspaces.items.find(
    ({ ownerUserId }: { ownerUserId: string }) => ownerUserId === administrator.userId
  ).workspace.id;
  const mine = (operation: string, input: object) =>
    call(operation, { workspaceId, ...input }, administrator);
  const [{ id: artifactId, title }] = ok(await mine('artifact.list', {})).items;
  const input = 'Is this change right?';
  const artifactRefs = [{ artifactId, artifactVersion: 1 }];

  const { goal } = ok(await mine('goal.create', { intent: 'Change the Policy' }));
  const { threadId } = goal;
  const readGoal = async () => ok(await mine('goal.read', { threadId, goalId: goal.goalId })).goal;
  const coordinator = async () =>
    ok(await mine('conversation.targets', { threadId })).targets.find(
      ({ kind }: { kind: string }) => kind === 'goal-coordinator'
    );
  await expect
    .poll(async () => ok(await mine('thread.items', { threadId })).items.length, patient)
    .toBeGreaterThan(0);
  await expect.poll(async () => (await coordinator()).availability, patient).toBe('available');
  const { targetRef } = await coordinator();
  const { items } = ok(await mine('thread.items', { threadId }));
  expect(
    await mine('conversation.submit', { threadId, targetRef, input, artifactRefs })
  ).toMatchObject({ status: 409, body: { code: 'private_artifact' } });
  expect(ok(await mine('thread.items', { threadId })).items).toEqual(items);
  expect(await readGoal()).toMatchObject({ intentRevision: goal.intentRevision });

  const own = ok(await mine('thread.create', { name: 'Mine', visibility: 'private' })).id;
  provider.requests.length = 0;
  provider.answer = (request) =>
    isQuestion(request) ? { status: 500, message: 'Down' } : { text: 'Considered.' };
  await mine('conversation.submit', {
    ...{ threadId: own, targetRef: KNOWLEDGE_MANAGER, input, artifactRefs },
  });
  expect(questions()[0]?.raw).toContain(input);
  expect(questions()[0]?.raw).toContain(title);
});

it('finds repeated messages to the Knowledge Manager and Goal Coordinator while paused and refuses new ones with 409', async () => {
  const threadId = await openThread('private');
  const kmRequestId = randomUUID();
  const kmFirst = ok(
    await say({ threadId, targetRef: KNOWLEDGE_MANAGER, input: QUESTION }, kmRequestId)
  );

  const { threadId: goalThreadId, targetRef: goalTargetRef } = await openGoal();
  const goalRequestId = randomUUID();
  const goalFirst = ok(
    await say(
      { threadId: goalThreadId, targetRef: goalTargetRef, input: 'Adjust the route.' },
      goalRequestId
    )
  );

  await pauseAgentWork(core, team.administrator, true);
  try {
    expect(
      ok(await say({ threadId, targetRef: KNOWLEDGE_MANAGER, input: QUESTION }, kmRequestId))
    ).toEqual(kmFirst);
    expect(
      ok(
        await say(
          { threadId: goalThreadId, targetRef: goalTargetRef, input: 'Adjust the route.' },
          goalRequestId
        )
      )
    ).toEqual(goalFirst);

    expect(
      await say({ threadId, targetRef: KNOWLEDGE_MANAGER, input: 'Another question.' })
    ).toMatchObject({ status: 409, body: { code: 'agent_work_paused' } });
    expect(
      await say({ threadId: goalThreadId, targetRef: goalTargetRef, input: 'Another intent.' })
    ).toMatchObject({ status: 409, body: { code: 'agent_work_paused' } });
  } finally {
    await pauseAgentWork(core, team.administrator, false);
  }
});
