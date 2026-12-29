// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { GOAL_ATTACHMENT_UNAVAILABLE_MESSAGE } from '@openkit/protocol/retained';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import {
  type Core,
  disposeCores,
  ok,
  type Person,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { workerDelegation } from '../test-support/goal-work.js';
import { patient, recordOf } from '../test-support/goals.js';
import { restrictThread } from '../test-support/governed-change.js';
import {
  configureModelProvider,
  lastToolResult,
  type ModelProvider,
  startModelProvider,
  toolNames,
} from '../test-support/model-provider-stub.js';
import { openNotebook } from '../test-support/notebook.js';

let core: Core;
let team: Awaited<ReturnType<typeof seedTeam>>;
let provider: ModelProvider;

beforeAll(async () => {
  team = await seedTeam();
  provider = await startModelProvider(() => ({ text: 'Noted.' }));
  await arrangeConversationPolicy(team.dataRoot, team.administrator.userId);
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
  await configureModelProvider(core, team.administrator.session, provider);
}, 120_000);
afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

type Address = { threadId: string; goalId: string };
const call = (name: string, input: object, person: Person = team.owner, requestId = randomUUID()) =>
  core.call(name, { workspaceId: team.workspaceId, ...input }, person.session, requestId);
const items = async (threadId: string) => ok(await call('thread.items', { threadId })).items;

async function createGoal(intent: string) {
  const requestId = randomUUID();
  const { goal } = ok(
    await call(
      'goal.create',
      {
        intent,
        delegation: workerDelegation(team.workspaceId, `g_${requestId}`),
      },
      team.owner,
      requestId
    )
  );
  return { threadId: goal.threadId as string, goalId: goal.goalId as string };
}

async function link(address: Address) {
  const { conversationThreadIds } = ok(
    await call('goal.conversation.link', { ...address, title: 'Guide questions' })
  );
  return conversationThreadIds.at(-1) as string;
}

async function decide(address: Address, body: string, replacesItemId: string | null = null) {
  const entry = {
    kind: 'decision',
    scope: 'goal',
    goalId: address.goalId,
    cardId: null,
    cardRevision: null,
    body,
    rationale: 'Seasonal conditions',
    replacesItemId,
  };
  const { goal } = ok(await call('goal.entry.add', { ...address, entry }));
  const item = (await items(address.threadId)).find(
    (item: { goalEntry?: { body: string } }) => item.goalEntry?.body === body
  );
  expect(item).toMatchObject({ goalEntry: entry });
  return { id: item.id as string, revision: goal.changeRevision as number };
}

function rule(goalId: string, body: string, status: 'stable' | 'deprecated' = 'stable') {
  return [
    '---',
    'type: "Rule"',
    'x-openkit-applies-to: ["goal.task.dispatch"]',
    'title: "Guide style"',
    `status: "${status}"`,
    'sources: []',
    'generated: {"by":"human:fixture","at":"2026-12-27T15:00:00.000Z"}',
    'x-openkit-schema-version: "openkit-scope-knowledge-schema-v2"',
    `x-openkit-scope: ${JSON.stringify({ kind: 'workspace', workspaceId: team.workspaceId })}`,
    `x-openkit-goal-id: ${JSON.stringify(goalId)}`,
    'x-openkit-required-features: ["openkit.knowledge-owner-scope.v1","openkit.knowledge-git-notebook.v1","openkit.knowledge-goal-scope.v1"]',
    'x-openkit-review-state: "user-authored"',
    'x-openkit-sensitivity: "normal"',
    'x-openkit-freshness: "unknown"',
    '---',
    body,
    '',
  ].join('\n');
}

async function submit(threadId: string, input: string, person: Person = team.owner) {
  const { targets } = ok(await call('conversation.targets', { threadId }, person));
  const { targetRef } = targets.find(
    (target: { kind: string }) => target.kind === 'goal-coordinator'
  );
  return call('conversation.submit', { threadId, input, targetRef, artifactRefs: [] }, person);
}

async function ask(threadId: string, input: string, answer: string) {
  const from = provider.requests.length;
  provider.answer = () => ({ text: answer });
  ok(await submit(threadId, input));
  await expect.poll(async () => (await items(threadId)).at(-1)?.text, patient).toBe(answer);
  const request = provider.requests.slice(from).find((request) => request.raw.includes(input));
  if (!request) throw new Error('The linked conversation never reached the model.');
  return request;
}

it('A-RUN-12: a linked conversation keeps both sides of its own earlier exchange', async () => {
  const goal = await createGoal('Plan the coast guide');
  const first = await link(goal);
  const other = await link(goal);
  const question = 'Which cape comes first?';
  const answer = 'Start at Cape Otway.';
  await ask(first, question, answer);
  const apart = await ask(other, 'Which boat leaves first?', 'Try the morning ferry.');
  const next = await ask(first, 'What comes after it?', 'Continue to the bay.');
  for (const text of [question, answer]) {
    expect(apart.raw.includes(text)).toBe(false);
    expect.soft(next.raw.includes(text)).toBe(true);
  }
  expect(next.raw.includes('Try the morning ferry.')).toBe(false);
}, 90_000);

it('A-MED-27: the linked Coordinator can record a direction on its delegated Goal', async () => {
  const address = await createGoal('Plan the harbour guide');
  const linked = await link(address);
  const body = 'Use the western harbour entrance.';
  const input = 'Record the choice of entrance.';
  const entry = {
    kind: 'decision',
    goalId: address.goalId,
    cardId: null,
    cardRevision: null,
    scope: 'goal',
    body,
    rationale: 'The tide is low.',
    replacesItemId: null,
  };
  const from = provider.requests.length;
  provider.answer = (request) => {
    if (
      !request.raw.includes(input) ||
      !toolNames(request).includes('goal_entry_add') ||
      lastToolResult(request) !== undefined
    )
      return { text: 'Noted.' };
    return { toolCalls: [{ name: 'goal_entry_add', arguments: { entry } }] };
  };
  ok(await submit(linked, input));
  await expect
    .poll(() => provider.requests.slice(from).some((r) => r.raw.includes(input)), patient)
    .toBe(true);
  const offered = toolNames(provider.requests.slice(from).find((r) => r.raw.includes(input))!);
  expect(offered).toEqual(
    expect.arrayContaining([
      'goal_read',
      'goal_graph',
      'goal_card_create',
      'goal_card_edit',
      'goal_card_cancel',
      'goal_change_propose',
      'goal_entry_add',
    ])
  );
  await expect
    .poll(
      async () =>
        (await items(address.threadId)).filter(
          (item: { goalEntry?: { body: string } }) => item.goalEntry?.body === body
        ),
      patient
    )
    .toMatchObject([{ goalEntry: { ...entry, author: { kind: 'agent' } } }]);
}, 90_000);

it('A-KNW-20/A-WRK-20: the work wake and linked conversation receive the same decisions and Rules in force', async () => {
  provider.answer = () => ({ text: 'Noted.' });
  const address = await createGoal('Write the winter guide');
  const linked = await link(address);
  const other = await createGoal('Prepare the rail guide');
  const notebook = openNotebook(() => core, team.workspaceId, team.owner);
  const elsewhere = 'Use station codes.';
  const otherDecision = 'Start at the terminus.';
  ok(await notebook.create('rail', rule(other.goalId, elsewhere)));
  await decide(other, otherDecision);
  const retired = 'Express distances in miles.';
  const active = 'Express distances in kilometres.';
  ok(await notebook.create('old-units', rule(address.goalId, retired, 'deprecated')));
  ok(await notebook.create('units', rule(address.goalId, active)));
  const earlier = await decide(address, 'Take the summer trail.');
  const body = 'Take the winter trail.';
  const from = provider.requests.length;
  const current = await decide(address, body, earlier.id);
  const wake = () =>
    provider.requests.slice(from).find((request) => {
      const { goal } = recordOf(request);
      return goal?.goalId === address.goalId && goal.changeRevision === current.revision;
    });
  await expect.poll(() => Boolean(wake()), patient).toBe(true);
  const work = wake()!;
  const talk = await ask(linked, 'What applies to this guide?', 'I checked the guide.');
  for (const request of [work, talk]) {
    const { activeDecisions, rules } = recordOf(request);
    expect.soft(activeDecisions).toMatchObject([{ itemId: current.id, scope: 'goal', body }]);
    expect
      .soft(rules)
      .toMatchObject([{ pageId: 'units', content: expect.stringContaining(active) }]);
    for (const text of [otherDecision, elsewhere]) expect(request.raw.includes(text)).toBe(false);
  }
}, 120_000);

async function restrictGoal(address: Address) {
  await restrictThread(core, team.workspaceId, team.owner, {
    target: address.threadId,
    readers: [team.owner],
    actions: ['thread.read', 'turn.run'],
  });
  expect(ok(await call('goal.read', address)).goal.goalId).toBe(address.goalId);
  const hidden = await call('thread.items', { threadId: address.threadId }, team.member);
  expect([403, 404]).toContain(hidden.status);
}

it('A-POL-52/A-MED-27: a linked conversation follows current access to its restricted Goal', async () => {
  const address = await createGoal('Choose the island landing');
  const threadId = await link(address);
  const { member } = team;
  const { targets } = ok(await call('conversation.targets', { threadId }, member));
  const { targetRef } = targets.find(
    (target: { kind: string }) => target.kind === 'goal-coordinator'
  );
  const message = { threadId, targetRef, input: 'Which shore?', artifactRefs: [] };
  provider.answer = () => ({ text: 'Checking the chart.' });
  ok(await call('conversation.submit', message, member));
  await expect
    .poll(async () => (await items(threadId)).at(-1)?.text, patient)
    .toBe('Checking the chart.');
  await restrictGoal(address);

  const input = 'Check the chart again.';
  const denied = await call('conversation.submit', { ...message, input }, member);
  expect([403, 404]).toContain(denied.status);
  expect([403, 404]).toContain((await call('thread.items', { threadId }, member)).status);
  expect(provider.requests.some((request) => request.raw.includes(input))).toBe(false);
  expect(ok(await call('thread.read', { threadId }))).toMatchObject({
    parentThreadId: address.threadId,
  });
  const request = await ask(threadId, 'What is the aim here?', 'Find the landing.');
  expect(recordOf(request).goal).toMatchObject({
    goalId: address.goalId,
    intent: 'Choose the island landing',
  });
}, 90_000);

async function pin(threadId: string, itemId: string) {
  const item = (await items(threadId)).find((candidate: { id: string }) => candidate.id === itemId);
  return {
    kind: 'item',
    threadId,
    itemId,
    turnId: item.turnId,
    digest: `sha256:${sha256CanonicalJson(item)}`,
  };
}

it('A-POL-52/A-POL-53/A-KNW-20: refuses restricted and private pins at write and excludes private conversations, restricted Rules, and later-narrowed pins from linked Coordinator input', async () => {
  const secret = await createGoal('Survey the inlet');
  const hidden = 'Land at the east jetty.';
  const hiddenRule = 'Keep clear of nesting birds.';
  const notebook = openNotebook(() => core, team.workspaceId, team.owner);
  ok(await notebook.create('inlet', rule(secret.goalId, hiddenRule)));
  const choice = await decide(secret, hidden);
  await restrictGoal(secret);
  const limited = await pin(secret.threadId, choice.id);
  const personal = await notebook.thread('private');
  const note = 'Bring my blue notebook.';
  provider.answer = () => ({ text: 'Noted.' });
  ok(
    await call('conversation.submit', {
      threadId: personal,
      input: note,
      targetRef: 'internal-role:assistant',
    })
  );
  const message = (await items(personal)).find((item: { text?: string }) => item.text === note);
  const privateInput = await pin(personal, message.id);
  const shared = await createGoal('Prepare the public chart');
  const linked = await link(shared);
  const open = await decide(shared, 'Mark the ferry.');
  const publicInput = await pin(shared.threadId, open.id);

  // Refused at write when linking restricted or private inputs onto an open Goal.
  for (const narrower of [
    [publicInput, limited, privateInput],
    [publicInput, limited],
    [publicInput, privateInput],
  ]) {
    expect(
      await call('goal.card.create', {
        ...shared,
        description: 'Draw the chart',
        disposition: 'selected',
        upstreamInputs: narrower,
      })
    ).toMatchObject({
      status: 409,
      body: { code: 'goal_workspace_visibility_required' },
    });
  }

  // Open pin later narrowed projects uniformly as unavailable and never leaks to linked Coordinator input.
  const narrowedLater = await createGoal('Draft harbour notes');
  const laterBody = 'Draft buoy count.';
  const laterChoice = await decide(narrowedLater, laterBody);
  const laterPin = await pin(narrowedLater.threadId, laterChoice.id);
  ok(
    await call('goal.card.create', {
      ...shared,
      description: 'Draw the chart',
      disposition: 'selected',
      upstreamInputs: [publicInput, laterPin],
    })
  );
  await restrictGoal(narrowedLater);

  const expectedProjected = [
    publicInput,
    { kind: 'unavailable', message: GOAL_ATTACHMENT_UNAVAILABLE_MESSAGE },
  ];
  const read = async (person: Person) =>
    ok(await call('goal.read', shared, person)).cards[0].upstreamInputs;
  expect(await read(team.owner)).toEqual(expectedProjected);
  expect(await read(team.member)).toEqual(expectedProjected);
  expect(ok(await call('thread.read', { threadId: linked }, team.member))).toMatchObject({
    parentThreadId: shared.threadId,
  });
  const request = await ask(linked, 'What can be put on the chart?', 'Mark the ferry.');
  expect(recordOf(request).cards[0].upstreamInputs).toEqual(expectedProjected);
  for (const value of [
    secret.goalId,
    secret.threadId,
    limited.itemId,
    hidden,
    hiddenRule,
    personal,
    privateInput.itemId,
    note,
    narrowedLater.goalId,
    narrowedLater.threadId,
    laterPin.itemId,
    laterBody,
  ]) {
    expect(request.raw.includes(value)).toBe(false);
  }
}, 120_000);
