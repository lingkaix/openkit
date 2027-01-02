// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import {
  type Core,
  disposeCores,
  joinWorkspace,
  ok,
  type Person,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { workerDelegation } from '../test-support/goal-work.js';
import { mapChange, patient, recordOf } from '../test-support/goals.js';
import { restrictThread } from '../test-support/governed-change.js';
import {
  configureModelProvider,
  lastToolResult,
  type ModelProvider,
  startModelProvider,
  toolNames,
} from '../test-support/model-provider-stub.js';

let team: Awaited<ReturnType<typeof seedTeam>>;
let core: Core;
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

const call = (name: string, body: object, person: Person = team.owner) =>
  core.call(name, { workspaceId: team.workspaceId, ...body }, person.session, randomUUID());

const itemsOf = async (threadId: string, person: Person = team.owner) =>
  ok(await call('thread.items', { threadId }, person)).items;

const WRITING_TOOLS = [
  'goal_card_create',
  'goal_card_edit',
  'goal_card_cancel',
  'goal_change_propose',
  'goal_entry_add',
  'goal_completion_accept',
  'knowledge_tell',
];

async function createGoal(intent: string, delegation?: object) {
  provider.answer = () => ({ text: 'Initial wake done.' });
  const { goal } = ok(
    await call('goal.create', {
      intent,
      completionEvidence: ['Signed chart'],
      ...(delegation ? { delegation } : {}),
    })
  );
  const address = { threadId: goal.threadId, goalId: goal.goalId };
  await expect
    .poll(async () => (await itemsOf(address.threadId)).at(-1)?.text, patient)
    .toBe('Initial wake done.');
  return address;
}

async function linkConversation(address: { threadId: string; goalId: string }, title: string) {
  const before = new Set<string>(ok(await call('goal.read', address)).conversationThreadIds ?? []);
  const view = ok(await call('goal.conversation.link', { ...address, title }));
  const created = (view.conversationThreadIds as string[]).find((id) => !before.has(id));
  if (!created) throw new Error('Expected goal.conversation.link to return a new linked Thread.');
  return created;
}

it('A-POL-52: a read-only member in a linked conversation gets a Goal answer with zero writing Tools', async () => {
  const address = await createGoal('Chart the harbour approaches');
  const initialGoal = ok(await call('goal.read', address)).goal;
  provider.answer = () => ({ text: 'Delegation active.' });
  ok(
    await call('goal.intent.revise', {
      ...address,
      intent: initialGoal.intent,
      expectedRevision: initialGoal.intentRevision,
      delegation: workerDelegation(team.workspaceId, address.goalId),
    })
  );
  await expect
    .poll(async () => (await itemsOf(address.threadId)).at(-1)?.text, patient)
    .toBe('Delegation active.');
  const linked = await linkConversation(address, 'Harbour Q&A');
  await restrictThread(core, team.workspaceId, team.owner, {
    target: linked,
    readers: [team.owner, team.member],
    actions: ['thread.read', 'turn.run'],
  });
  const { targets } = ok(await call('conversation.targets', { threadId: linked }, team.member));
  const { targetRef } = targets.find(
    (target: { kind: string }) => target.kind === 'goal-coordinator'
  );
  const before = provider.requests.length;
  provider.answer = () => ({ text: 'Status: active, zero cards yet.' });
  const submitted = await call(
    'conversation.submit',
    { threadId: linked, targetRef, input: 'What is the status?', artifactRefs: [] },
    team.member
  );
  expect(submitted.status).toBe(200);
  await expect
    .poll(async () => (await itemsOf(linked, team.member)).at(-1)?.text, patient)
    .toBe('Status: active, zero cards yet.');
  const request = provider.requests
    .slice(before)
    .find((entry) => entry.raw.includes('What is the status?'));
  expect(request).toBeDefined();
  const offered = toolNames(request!);
  expect(offered).toContain('goal_read');
  expect(offered).toContain('goal_graph');
  for (const tool of WRITING_TOOLS) expect(offered).not.toContain(tool);
}, 120_000);

it('A-MED-27: knowledge.tell requires a live delegation and write permission on both Coordinator paths', async () => {
  const address = await createGoal('Document tides');
  const linked = await linkConversation(address, 'Tides chat');
  const { targets } = ok(await call('conversation.targets', { threadId: linked }));
  const { targetRef } = targets.find(
    (target: { kind: string }) => target.kind === 'goal-coordinator'
  );

  // Without live delegation: knowledge_tell is absent from both work Turn and linked conversation.
  const beforeWork = provider.requests.length;
  provider.answer = () => ({ text: 'No delegation work wake.' });
  ok(
    await call('goal.entry.add', {
      ...address,
      entry: {
        goalId: address.goalId,
        kind: 'note',
        cardId: null,
        cardRevision: null,
        body: 'Check spring tides.',
      },
    })
  );
  await expect
    .poll(async () => (await itemsOf(address.threadId)).at(-1)?.text, patient)
    .toBe('No delegation work wake.');
  const workRequest = provider.requests.slice(beforeWork).at(-1)!;
  expect(toolNames(workRequest)).not.toContain('knowledge_tell');

  const beforeConv = provider.requests.length;
  provider.answer = () => ({ text: 'No delegation conversation reply.' });
  ok(
    await call('conversation.submit', {
      threadId: linked,
      targetRef,
      input: 'Should we record a tide note?',
      artifactRefs: [],
    })
  );
  await expect
    .poll(async () => (await itemsOf(linked)).at(-1)?.text, patient)
    .toBe('No delegation conversation reply.');
  const convNoGrant = provider.requests
    .slice(beforeConv)
    .find((entry) => entry.raw.includes('Should we record a tide note?'))!;
  expect(toolNames(convNoGrant)).not.toContain('knowledge_tell');

  // Grant live delegation: knowledge_tell is offered on BOTH the work path and linked conversation; withdrawing mid-Turn refuses the Tool call.
  const currentGoal = ok(await call('goal.read', address)).goal;
  const beforeGrantWork = provider.requests.length;
  provider.answer = () => ({ text: 'Delegation granted wake.' });
  const revised = ok(
    await call('goal.intent.revise', {
      ...address,
      intent: currentGoal.intent,
      expectedRevision: currentGoal.intentRevision,
      delegation: workerDelegation(team.workspaceId, address.goalId),
    })
  );
  await expect
    .poll(async () => (await itemsOf(address.threadId)).at(-1)?.text, patient)
    .toBe('Delegation granted wake.');
  const grantWorkRequest = provider.requests.slice(beforeGrantWork).at(-1)!;
  expect(toolNames(grantWorkRequest)).toContain('knowledge_tell');

  const toolResults: unknown[] = [];
  let withdrew = false;
  const beforeMid = provider.requests.length;
  provider.answer = async (request) => {
    const result = lastToolResult(request);
    if (result) {
      toolResults.push(result);
      return { text: 'Observed refusal.' };
    }
    if (!withdrew && request.raw.includes('Record this lesson now.')) {
      withdrew = true;
      ok(
        await call('goal.intent.revise', {
          ...address,
          intent: revised.goal.intent,
          expectedRevision: revised.goal.intentRevision,
          delegation: null,
        })
      );
      return {
        toolCalls: [
          {
            name: 'knowledge_tell',
            arguments: { content: 'Spring tides peak at noon.', sources: [] },
          },
        ],
      };
    }
    return { text: 'Done.' };
  };
  ok(
    await call('conversation.submit', {
      threadId: linked,
      targetRef,
      input: 'Record this lesson now.',
      artifactRefs: [],
    })
  );
  await expect
    .poll(async () => (await itemsOf(linked)).at(-1)?.text, patient)
    .toBe('Observed refusal.');
  const firstMidRequest = provider.requests
    .slice(beforeMid)
    .find((entry) => entry.raw.includes('Record this lesson now.'))!;
  expect(toolNames(firstMidRequest)).toContain('knowledge_tell');
  expect(toolResults).toHaveLength(1);
  expect(toolResults[0]).toMatchObject({ code: 'forbidden' });
}, 120_000);

it('A-POL-76/A-POL-75/A-MED-27: an administrator may decide readable Goal requests without delegation and is refused on restricted Goals not naming them', async () => {
  // 1. Open Goal without delegation: Coordinator proposes a board change, administrator approves it.
  const open = await createGoal('Build beacon schedule');
  let proposed = false;
  provider.answer = (request) => {
    if (lastToolResult(request)) return { text: 'Proposed board change.' };
    if (!proposed && recordOf(request).goal?.goalId === open.goalId) {
      proposed = true;
      return {
        toolCalls: [
          { name: 'goal_change_propose', arguments: { ...mapChange, applyDirectly: false } },
        ],
      };
    }
    return { text: 'Waiting.' };
  };
  ok(
    await call('goal.entry.add', {
      ...open,
      entry: {
        goalId: open.goalId,
        kind: 'note',
        cardId: null,
        cardRevision: null,
        body: 'Propose the map card.',
      },
    })
  );
  await expect
    .poll(
      async () =>
        ok(await call('goal.read', open)).requests.find(
          (req: { state: string; operation: string }) =>
            req.state === 'pending' && req.operation === 'goal.change.propose'
        ),
      patient
    )
    .toBeDefined();
  provider.answer = () => ({ text: 'Noted after approval.' });
  const openReq = ok(await call('goal.read', open)).requests.find(
    (req: { state: string; operation: string }) =>
      req.state === 'pending' && req.operation === 'goal.change.propose'
  );
  const adminApproveOpen = await call(
    'approval.respond',
    {
      threadId: open.threadId,
      turnId: openReq.turnId,
      approvalRequestId: openReq.requestId,
      decision: 'granted',
    },
    team.administrator
  );
  expect(adminApproveOpen.status).toBe(200);
  const afterOpen = ok(await call('goal.read', open));
  expect(afterOpen.cards.map((card: { description: string }) => card.description)).toContain(
    'Draw maps'
  );
  expect(afterOpen.goal.delegationRevision).toBeNull();
  const resolvedOpenReq = afterOpen.requests.find(
    (req: { requestId: string }) => req.requestId === openReq.requestId
  );
  expect(resolvedOpenReq).toMatchObject({
    state: 'resolved',
    resolution: 'granted',
    decidingActorId: team.administrator.userId,
  });
  const boardChangeItem = (await itemsOf(open.threadId)).find(
    (item: { goalBoardChange?: { actorId: string } }) => item.goalBoardChange
  );
  expect(boardChangeItem?.goalBoardChange?.actorId).toBe(team.administrator.userId);

  // 2. Coordinator hands in a completion offer (still without delegation); administrator accepts it.
  let submittedCompletion = false;
  provider.answer = (request) => {
    if (lastToolResult(request)) return { text: 'Completion handed in.' };
    if (!submittedCompletion && recordOf(request).goal?.goalId === open.goalId) {
      submittedCompletion = true;
      const g = recordOf(request).goal;
      return {
        toolCalls: [
          {
            name: 'goal_completion_accept',
            arguments: {
              candidate: {
                intent: g.intent,
                intentRevision: g.intentRevision,
                evidence: [],
                unresolvedWork: ['Signed chart'],
                summary: 'Beacon schedule ready.',
              },
            },
          },
        ],
      };
    }
    return { text: 'Waiting.' };
  };
  ok(
    await call('goal.entry.add', {
      ...open,
      entry: {
        goalId: open.goalId,
        kind: 'note',
        cardId: null,
        cardRevision: null,
        body: 'Hand in completion offer.',
      },
    })
  );
  await expect
    .poll(
      async () =>
        ok(await call('goal.read', open)).requests.find(
          (req: { state: string; operation: string }) =>
            req.state === 'pending' && req.operation === 'goal.completion.accept'
        ),
      patient
    )
    .toBeDefined();
  provider.answer = () => ({ text: 'Noted.' });
  const completionPending = ok(await call('goal.read', open)).requests.find(
    (req: { state: string; operation: string }) =>
      req.state === 'pending' && req.operation === 'goal.completion.accept'
  );
  expect(completionPending).toBeDefined();
  const adminAccept = await call(
    'approval.respond',
    {
      threadId: open.threadId,
      turnId: completionPending.turnId,
      approvalRequestId: completionPending.requestId,
      decision: 'granted',
    },
    team.administrator
  );
  expect(adminAccept.status).toBe(200);
  expect(ok(await call('goal.read', open)).goal.disposition).toMatchObject({
    kind: 'accepted',
    actorId: team.administrator.userId,
  });

  // 3. Restricted Goal NOT naming administrator: administrator is refused (A-POL-75).
  const hidden = await createGoal('Private sounding plan');
  await restrictThread(core, team.workspaceId, team.owner, {
    target: hidden.threadId,
    readers: [team.owner],
    actions: ['thread.read', 'workspace.write', 'approval.respond'],
  });
  const hiddenPending = ok(
    await call('goal.change.propose', { ...hidden, ...mapChange, applyDirectly: false })
  ).requests.find((req: { state: string }) => req.state === 'pending');
  const adminHidden = await call(
    'approval.respond',
    {
      threadId: hidden.threadId,
      turnId: hiddenPending.turnId,
      approvalRequestId: hiddenPending.requestId,
      decision: 'granted',
    },
    team.administrator
  );
  expect([403, 404]).toContain(adminHidden.status);
  expect(ok(await call('goal.read', hidden)).cards).toHaveLength(0);

  // 4. Restricted Goal NAMING administrator: administrator approves and is recorded (A-POL-75 + A-POL-76).
  await joinWorkspace(core, team.workspaceId, team.owner, team.administrator);
  const named = await createGoal('Named sounding plan');
  await restrictThread(core, team.workspaceId, team.owner, {
    target: named.threadId,
    readers: [team.owner, team.administrator],
    actions: ['thread.read', 'workspace.write', 'approval.respond'],
  });
  const namedPending = ok(
    await call('goal.change.propose', { ...named, ...mapChange, applyDirectly: false })
  ).requests.find((req: { state: string }) => req.state === 'pending');
  const adminNamed = await call(
    'approval.respond',
    {
      threadId: named.threadId,
      turnId: namedPending.turnId,
      approvalRequestId: namedPending.requestId,
      decision: 'granted',
    },
    team.administrator
  );
  expect(adminNamed.status).toBe(200);
  const afterNamed = ok(await call('goal.read', named));
  expect(afterNamed.cards.map((card: { description: string }) => card.description)).toContain(
    'Draw maps'
  );
  expect(
    afterNamed.requests.find(
      (req: { requestId: string }) => req.requestId === namedPending.requestId
    )
  ).toMatchObject({ state: 'resolved', decidingActorId: team.administrator.userId });
}, 180_000);

it('A-MED-27: a writing non-responsible member may post an open review finding while formal review verdicts stay restricted', async () => {
  const address = await createGoal('Verify lighthouse beacons');
  const created = ok(
    await call('goal.card.create', {
      ...address,
      description: 'Check beacon alignment',
      disposition: 'selected',
    })
  );
  const card = created.cards.find(
    (entry: { description: string }) => entry.description === 'Check beacon alignment'
  );

  // Writing non-responsible member posts an open finding -> admitted and recorded.
  const findingRes = await call(
    'goal.entry.add',
    {
      ...address,
      entry: {
        goalId: address.goalId,
        kind: 'review',
        cardId: card.cardId,
        cardRevision: card.revision,
        outcome: 'finding',
        category: 'accuracy',
        deliveryItemId: null,
        deliveryDigest: null,
        body: 'North beacon reading lags by two degrees.',
      },
    },
    team.member
  );
  expect(findingRes.status).toBe(200);
  const goalItems = await itemsOf(address.threadId);
  expect(goalItems).toContainEqual(
    expect.objectContaining({
      goalEntry: expect.objectContaining({
        kind: 'review',
        outcome: 'finding',
        cardId: card.cardId,
        body: 'North beacon reading lags by two degrees.',
        author: { kind: 'user', id: team.member.userId },
      }),
    })
  );

  // Formal verdicts remain restricted to the responsible person.
  for (const outcome of ['accept', 'reject', 'request-changes'] as const) {
    const verdictRes = await call(
      'goal.entry.add',
      {
        ...address,
        entry: {
          goalId: address.goalId,
          kind: 'review',
          cardId: card.cardId,
          cardRevision: card.revision,
          outcome,
          category: 'accuracy',
          deliveryItemId: 'it_00000000-0000-7000-8000-000000000999',
          deliveryDigest: `sha256:${'a'.repeat(64)}`,
          body: `Formal ${outcome} attempt.`,
        },
      },
      team.member
    );
    expect(verdictRes.status, outcome).toBe(403);
  }
}, 120_000);

it('A-MED-27: a writing non-responsible member in a linked conversation may post open entries and proposals through the Coordinator while binding acts stay denied', async () => {
  const address = await createGoal('Inspect harbour buoys');
  const initialGoal = ok(await call('goal.read', address)).goal;
  provider.answer = () => ({ text: 'Delegation active.' });
  ok(
    await call('goal.intent.revise', {
      ...address,
      intent: initialGoal.intent,
      expectedRevision: initialGoal.intentRevision,
      delegation: workerDelegation(team.workspaceId, address.goalId),
    })
  );
  await expect
    .poll(async () => (await itemsOf(address.threadId)).at(-1)?.text, patient)
    .toBe('Delegation active.');

  const withCard = ok(
    await call('goal.card.create', {
      ...address,
      description: 'Check buoy lights',
      disposition: 'selected',
    })
  );
  const card = withCard.cards.find(
    (entry: { description: string }) => entry.description === 'Check buoy lights'
  );
  const linked = await linkConversation(address, 'Buoys member chat');
  const { targets } = ok(await call('conversation.targets', { threadId: linked }, team.member));
  const { targetRef } = targets.find(
    (target: { kind: string }) => target.kind === 'goal-coordinator'
  );

  // Exercise both allowed open actions and denied binding acts in one verified linked Coordinator Turn.
  const steps: ReadonlyArray<{
    readonly label: string;
    readonly name: string;
    readonly arguments: Record<string, unknown>;
  }> = [
    {
      label: 'open-finding',
      name: 'goal_entry_add',
      arguments: {
        entry: {
          goalId: address.goalId,
          kind: 'review',
          cardId: card.cardId,
          cardRevision: card.revision,
          outcome: 'finding',
          category: 'accuracy',
          deliveryItemId: null,
          deliveryDigest: null,
          body: 'East buoy lens is fogged.',
        },
      },
    },
    {
      label: 'open-note',
      name: 'goal_entry_add',
      arguments: {
        entry: {
          goalId: address.goalId,
          kind: 'note',
          cardId: card.cardId,
          cardRevision: card.revision,
          body: 'Spare lens is in shed B.',
        },
      },
    },
    {
      label: 'open-proposed-card',
      name: 'goal_card_create',
      arguments: {
        description: 'Clean east buoy lens',
        disposition: 'proposed',
      },
    },
    {
      label: 'open-board-proposal',
      name: 'goal_change_propose',
      arguments: { ...mapChange, applyDirectly: false },
    },
    {
      label: 'denied-selected-card',
      name: 'goal_card_create',
      arguments: {
        description: 'Unauthorized selected card',
        disposition: 'selected',
      },
    },
    {
      label: 'denied-card-edit',
      name: 'goal_card_edit',
      arguments: {
        cardId: card.cardId,
        expectedRevision: card.revision,
        description: 'Unauthorized edited title',
      },
    },
    {
      label: 'denied-decision',
      name: 'goal_entry_add',
      arguments: {
        entry: {
          goalId: address.goalId,
          kind: 'decision',
          cardId: card.cardId,
          cardRevision: card.revision,
          scope: 'card',
          body: 'Unauthorized linked decision.',
          rationale: 'Member cannot bind board decisions.',
          replacesItemId: null,
        },
      },
    },
    {
      label: 'denied-formal-verdict',
      name: 'goal_entry_add',
      arguments: {
        entry: {
          goalId: address.goalId,
          kind: 'review',
          cardId: card.cardId,
          cardRevision: card.revision,
          outcome: 'accept',
          category: 'accuracy',
          deliveryItemId: 'it_00000000-0000-7000-8000-000000000999',
          deliveryDigest: `sha256:${'a'.repeat(64)}`,
          body: 'Unauthorized linked accept.',
        },
      },
    },
    {
      label: 'denied-direct-board-change',
      name: 'goal_change_propose',
      arguments: { ...mapChange, applyDirectly: true },
    },
  ];

  // Note: LIMITS.maxModelTurns is 8, so run open actions in one Turn (4 tool calls in one batch)
  // and denied binding acts in a second Turn (5 tool calls in one batch).
  const resultsByLabel = new Map<string, unknown>();
  const runBatch = async (prompt: string, batch: typeof steps) => {
    let sent = false;
    provider.answer = (request) => {
      if (sent && request.raw.includes(prompt)) {
        const messages = (request.body?.messages ?? []) as Array<{
          role?: string;
          content?: string | Array<{ text?: string }>;
        }>;
        const toolMessages = messages.filter((entry) => entry.role === 'tool');
        batch.forEach((step, idx) => {
          const msg = toolMessages[idx];
          const text =
            typeof msg?.content === 'string'
              ? msg.content
              : Array.isArray(msg?.content)
                ? msg.content.map((part) => part.text ?? '').join('')
                : '';
          resultsByLabel.set(step.label, text ? JSON.parse(text) : undefined);
        });
        return { text: `Done: ${prompt}` };
      }
      if (!sent && request.raw.includes(prompt)) {
        sent = true;
        return {
          toolCalls: batch.map((step) => ({ name: step.name, arguments: step.arguments })),
        };
      }
      return { text: 'Noted.' };
    };
    const submitted = await call(
      'conversation.submit',
      { threadId: linked, targetRef, input: prompt, artifactRefs: [] },
      team.member
    );
    expect(submitted.status).toBe(200);
    await expect
      .poll(async () => (await itemsOf(linked, team.member)).at(-1)?.text, patient)
      .toBe(`Done: ${prompt}`);
  };

  await runBatch('Post member open entries and proposals.', steps.slice(0, 4));
  await runBatch('Attempt member binding acts.', steps.slice(4));

  for (const label of ['open-finding', 'open-note', 'open-proposed-card', 'open-board-proposal']) {
    expect(resultsByLabel.get(label), label).not.toHaveProperty('code');
  }
  for (const label of [
    'denied-selected-card',
    'denied-card-edit',
    'denied-decision',
    'denied-formal-verdict',
    'denied-direct-board-change',
  ]) {
    expect(resultsByLabel.get(label), label).toMatchObject({ code: 'forbidden' });
  }

  const afterView = ok(await call('goal.read', address));
  const afterItems = await itemsOf(address.threadId);
  expect(afterItems).toContainEqual(
    expect.objectContaining({
      goalEntry: expect.objectContaining({
        kind: 'review',
        outcome: 'finding',
        cardId: card.cardId,
        body: 'East buoy lens is fogged.',
        author: {
          kind: 'agent',
          id: 'goal-coordinator',
          responsibleUserId: team.member.userId,
        },
      }),
    })
  );
  expect(afterItems).toContainEqual(
    expect.objectContaining({
      goalEntry: expect.objectContaining({
        kind: 'note',
        cardId: card.cardId,
        body: 'Spare lens is in shed B.',
        author: {
          kind: 'agent',
          id: 'goal-coordinator',
          responsibleUserId: team.member.userId,
        },
      }),
    })
  );
  expect(afterView.cards).toContainEqual(
    expect.objectContaining({
      description: 'Clean east buoy lens',
      disposition: 'proposed',
    })
  );
  expect(
    afterView.requests.some(
      (req: { state: string; operation: string }) =>
        req.state === 'pending' && req.operation === 'goal.change.propose'
    )
  ).toBe(true);
  // None of the denied binding acts changed the board or recorded a decision.
  expect(
    afterView.cards.find((entry: { cardId: string }) => entry.cardId === card.cardId)?.description
  ).toBe('Check buoy lights');
  expect(
    afterView.cards.some(
      (entry: { description: string }) => entry.description === 'Unauthorized selected card'
    )
  ).toBe(false);
  expect(
    afterItems.some(
      (item: { goalEntry?: { kind?: string; body?: string } }) =>
        item.goalEntry?.kind === 'decision' &&
        item.goalEntry?.body === 'Unauthorized linked decision.'
    )
  ).toBe(false);
}, 180_000);
