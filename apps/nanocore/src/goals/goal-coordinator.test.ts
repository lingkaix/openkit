// openkit-test-platform: posix
import { afterAll, expect, it } from 'vitest';
import { ok } from '../test-support/core-process.js';
import { workerDelegation } from '../test-support/goal-work.js';
import {
  arrangeGoalResult,
  arrangeGoals,
  disposeGoals,
  mapChange,
  patient,
  recordOf,
} from '../test-support/goals.js';
import { expectPromptToolAgreement } from '../test-support/internal-agent-prompts.js';
import { lastToolResult, toolNames } from '../test-support/model-provider-stub.js';

afterAll(disposeGoals);

const CHANGE = 'goal.change.propose';
const RESULT = 'goal.completion.accept';
const preview = { name: 'goal_change_propose', arguments: mapChange };

/** Hold the actual Turn after its Tool raised the request, before its last answer. */
async function workingAfterItAsked(decision: typeof CHANGE | typeof RESULT) {
  const { provider, goalOf, call } = await arrangeGoals((request) => {
    if (lastToolResult(request) !== undefined) return { text: 'Late answer', hold: true };
    if (decision === CHANGE) return { toolCalls: [preview] };
    const { goal } = recordOf(request);
    const candidate = {
      intent: goal.intent,
      intentRevision: goal.intentRevision,
      evidence: [],
      unresolvedWork: ['The published guide'],
      summary: 'The guide is written.',
    };
    return { toolCalls: [{ name: 'goal_completion_accept', arguments: { candidate } }] };
  });
  const { address, read, items } = await goalOf();
  await expect.poll(provider.waiting, patient).toBe(1);
  const { requests } = await read();
  expect(requests).toMatchObject([{ operation: decision, state: 'pending' }]);
  return { provider, call, address, read, items, pendingRequestId: requests[0].requestId };
}

it('A-FLT-57: a new Goal wakes its Coordinator and only a person can approve its board change', async () => {
  const { provider, goalOf, call } = await arrangeGoals((request) =>
    lastToolResult(request) === undefined && !recordOf(request).requests.length
      ? { toolCalls: [preview] }
      : { text: 'The map waits for a person.' }
  );
  const { address, read, items } = await goalOf();
  await expect
    .poll(async () => (await items()).at(-1), patient)
    .toMatchObject({ type: 'assistant-message', text: 'The map waits for a person.' });
  const proposed = await read();
  expect(proposed.requests).toMatchObject([
    {
      operation: CHANGE,
      state: 'pending',
      exactIntent: { goalId: address.goalId, operations: mapChange.operations },
    },
  ]);
  expect(proposed.cards).toEqual([]);
  expect(proposed.goal.consideredRevision).toBe(proposed.goal.changeRevision);
  const [first, ...later] = provider.requests;
  expect(later).toHaveLength(1);
  expect(lastToolResult(later[0]!)).toMatchObject({ goal: { goalId: address.goalId } });
  expect(toolNames(first!)).toContain('goal_change_propose');
  for (const name of [
    'goal_plan_propose',
    'goal_plan_approve',
    'approval_respond',
    'goal_cancel',
    'goal_intent_revise',
    'memory_ask',
  ])
    expect(toolNames(first!)).not.toContain(name);

  const request = (await items()).find(({ type }: { type: string }) => type === 'approval-request');
  const turn = ok(await call('turn.read', { threadId: address.threadId, turnId: request.turnId }));
  expect(turn).toMatchObject({ status: 'completed', agentId: 'goal-coordinator' });
  ok(
    await call('approval.respond', {
      threadId: address.threadId,
      turnId: request.turnId,
      approvalRequestId: proposed.requests[0].requestId,
      decision: 'granted',
    })
  );
  await expect.poll(() => provider.requests.length, patient).toBe(3);
  expect(recordOf(provider.requests[2]!)).toMatchObject({
    cards: [{ description: 'Draw maps' }],
    goal: { delegationRevision: null },
    requests: [{ state: 'resolved', resolution: 'granted' }],
  });
});

it('Internal Role Tool Identity And Admission: the Coordinator prompt names Tools as the wire offers them', async () => {
  const { provider, goalOf, call, workspaceId } = await arrangeGoals(() => ({
    text: 'Nothing is due.',
  }));
  const { address, read } = await goalOf();
  await expect.poll(() => provider.requests.length, patient).toBe(1);
  const { goal } = await read();
  ok(
    await call('goal.intent.revise', {
      ...address,
      intent: goal.intent,
      expectedRevision: goal.intentRevision,
      delegation: workerDelegation(workspaceId, address.goalId),
    })
  );
  await expect.poll(() => provider.requests.length, patient).toBe(2);
  expectPromptToolAgreement(provider.requests[1]!, [
    CHANGE,
    'goal.graph',
    'agent.list',
    'goal.task.dispatch',
    'goal.entry.add',
    RESULT,
    'knowledge.ask',
    'knowledge.tell',
  ]);
});

it('A-FLT-57: one next Turn considers all changes that reached the running Coordinator', async () => {
  const { provider, goalOf, call, restart } = await arrangeGoals(() => ({
    text: 'Considering',
    hold: true,
  }));
  const { address, read, items } = await goalOf();
  await expect.poll(provider.waiting, patient).toBe(1);
  const descriptions = ['Draw maps', 'Write captions', 'Add a legend'];
  for (const description of descriptions)
    ok(await call('goal.card.create', { ...address, description }));
  expect(provider.requests).toHaveLength(1);
  provider.answer = () => ({ text: 'Considered.' });
  provider.settle('complete');
  await expect.poll(() => provider.requests.length, patient).toBe(2);
  expect(recordOf(provider.requests[1]!).cards).toMatchObject(
    descriptions.map((description) => ({ description }))
  );
  await expect
    .poll(async () => {
      const { goal } = await read();
      return goal.changeRevision - goal.consideredRevision;
    }, patient)
    .toBe(0);
  // The wake claims the revision at start. Restart only after the second answer commits.
  await expect
    .poll(async () => (await items()).at(-1), patient)
    .toMatchObject({
      type: 'assistant-message',
      text: 'Considered.',
      status: 'completed',
    });
  const { turnId } = (await items()).at(-1);
  await expect
    .poll(
      async () => ok(await call('turn.read', { threadId: address.threadId, turnId })).status,
      patient
    )
    .toBe('completed');
  await restart();
  await read();
  expect(provider.requests).toHaveLength(2);
});

it('A-RUN-12: human edits and direction reach a running Goal without a second work Turn or a lost update', async () => {
  const { provider, goalOf, call, owner } = await arrangeGoals(() => ({
    text: 'Checking the map',
    hold: true,
  }));
  const { address, items, read } = await goalOf();
  await expect.poll(provider.waiting, patient).toBe(1);
  const wake = (await items()).find(
    ({ title }: { title?: string }) => title === 'Goal Coordinator'
  );
  expect(wake?.turnId).toBeTruthy();
  const {
    cards: [card],
  } = ok(
    await call('goal.card.create', {
      ...address,
      description: 'Draw the coast',
      disposition: 'selected',
    })
  );
  const edit = (description: string) =>
    call('goal.card.edit', {
      ...address,
      cardId: card.cardId,
      expectedRevision: card.revision,
      description,
    });
  const results = await Promise.all([edit('Draw the north coast'), edit('Draw the south coast')]);
  expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
  expect(results.find((result) => result.status === 409)?.body.code).toBe('revision_conflict');
  const winner = results[0]!.status === 200 ? 'Draw the north coast' : 'Draw the south coast';
  expect((await read()).cards).toMatchObject([
    { cardId: card.cardId, description: winner, revision: card.revision + 1 },
  ]);
  const entry = {
    kind: 'decision',
    goalId: address.goalId,
    cardId: null,
    cardRevision: null,
    scope: 'goal',
    body: 'Use the winter route',
    rationale: 'The summer route is closed',
    replacesItemId: null,
  };
  ok(await call('goal.entry.add', { ...address, entry }));
  const audit = (await items()).filter(
    ({ goalBoardChange, goalEntry }: { goalBoardChange?: unknown; goalEntry?: unknown }) =>
      goalBoardChange || goalEntry
  );
  expect(audit).toMatchObject([
    {
      turnId: wake.turnId,
      goalBoardChange: {
        actorId: owner.userId,
        operations: [{ op: 'card.create', description: 'Draw the coast' }],
      },
    },
    {
      turnId: wake.turnId,
      goalBoardChange: {
        actorId: owner.userId,
        operations: [{ op: 'card.edit', description: winner }],
      },
    },
    { turnId: wake.turnId, goalEntry: entry },
  ]);
  expect(provider.requests).toHaveLength(1);
  provider.answer = () => ({ text: 'Direction received' });
  provider.settle('complete');
  await expect.poll(() => provider.requests.length, patient).toBe(2);
  expect(provider.requests[1]!.raw).toContain(winner);
  expect(provider.requests[1]!.raw).toContain(entry.body);
});

it('A-FLT-57: a crash ends the interrupted Turn and the next start considers the Goal once', async () => {
  const { provider, goalOf, restart } = await arrangeGoals(() => ({
    text: 'Considering',
    hold: true,
  }));
  const { items, read } = await goalOf();
  await expect.poll(provider.waiting, patient).toBe(1);
  provider.answer = () => ({ text: 'Nothing is due.' });
  await restart();
  await expect
    .poll(async () => (await items()).at(-1), patient)
    .toMatchObject({ type: 'assistant-message', text: 'Nothing is due.' });
  expect(
    (await items()).filter(({ title }: { title?: string }) => title === 'Goal Coordinator')
  ).toHaveLength(2);
  const { goal } = await read();
  expect(goal.consideredRevision).toBe(goal.changeRevision);
  const asked = provider.requests.length;
  await restart();
  await read();
  expect(provider.requests).toHaveLength(asked);
});

it('A-FLT-57: goal.cancel stops the Coordinator and its late answer is never published', async () => {
  const { provider, goalOf, call } = await arrangeGoals(() => ({
    text: 'Late answer',
    hold: true,
  }));
  const { address, read, items } = await goalOf();
  await expect.poll(provider.waiting, patient).toBe(1);
  const { goal } = await read();
  const cascade = ok(await call('work.cascade-preview', { ...address, action: 'goal.cancel' }));
  const cancelled = ok(
    await call('goal.cancel', {
      ...address,
      expectedRevision: goal.changeRevision,
      reason: 'Abandoned',
      ...(cascade.confirmationRequired ? { confirmCascadeDigest: cascade.confirmationDigest } : {}),
    })
  );
  expect(cancelled.goal.disposition).toMatchObject({ kind: 'cancelled' });
  await expect.poll(provider.waiting, patient).toBe(0);
  expect(JSON.stringify(await items())).not.toContain('Late answer');
  expect(provider.requests).toHaveLength(1);
});

it('A-FLT-58: only a person ends a Goal as complete, and only by the exact result that still holds', async () => {
  let evidence = '';
  const { provider, goalOf, call, owner } = await arrangeGoals((request) => {
    if (!evidence) return { text: 'Published.' };
    const { goal } = recordOf(request);
    const last = lastToolResult(request);
    if (
      last &&
      !(typeof last === 'object' && 'code' in last && last.code === 'goal_evidence_unavailable')
    )
      return { text: 'Handed in.' };
    const candidate = {
      intent: goal.intent,
      intentRevision: goal.intentRevision,
      evidence: [{ kind: 'item', id: last ? evidence : 'it_missing' }],
      unresolvedWork: ['The map of the north is a draft'],
      summary: 'The guide is published.',
    };
    return { toolCalls: [{ name: 'goal_completion_accept', arguments: { candidate } }] };
  });
  const { address, read, items } = await goalOf();
  await expect.poll(async () => (await items()).at(-1)?.text, patient).toBe('Published.');
  evidence = (await items()).at(-1).id;
  const decide = (pendingRequestId: string) =>
    call(RESULT, { ...address, pendingRequestId, decision: 'granted' });
  const openRequest = async () =>
    (await read()).requests.find(({ state }: { state: string }) => state === 'pending');
  const [publication] = ok(
    await call('goal.card.create', {
      ...address,
      description: 'Check publication',
      disposition: 'selected',
    })
  ).cards;
  await expect.poll(async () => (await items()).at(-1)?.text, patient).toBe('Handed in.');
  const first = await openRequest();
  expect(first).toMatchObject({
    operation: RESULT,
    exactIntent: {
      candidate: {
        evidence: [{ id: evidence, digest: expect.stringMatching(/^sha256:/) }],
        acceptedCards: [],
        unresolvedWork: expect.arrayContaining([
          expect.stringContaining(publication.cardId),
          'The map of the north is a draft',
        ]),
      },
    },
  });
  const { candidate } = first.exactIntent;
  expect(candidate.unresolvedWork).toHaveLength(2);
  const proposal = {
    intent: candidate.intent,
    intentRevision: candidate.intentRevision,
    evidence: [{ kind: 'item', id: evidence }],
    unresolvedWork: ['The map of the north is a draft'],
    summary: 'The guide is published.',
  };
  expect(await call(RESULT, { ...address, candidate: proposal })).toMatchObject({
    status: 403,
    body: { code: 'coordinator_required' },
  });
  provider.answer = () => ({ text: 'Considering', hold: true });
  ok(
    await call('goal.intent.revise', {
      ...address,
      intent: 'Publish two field guides',
      expectedRevision: 0,
    })
  );
  expect(await decide(first.requestId)).toMatchObject({
    status: 409,
    body: { code: 'goal_request_stale' },
  });
  expect((await read()).goal.disposition).toBeNull();
  await expect.poll(provider.waiting, patient).toBe(1);
  provider.answer = (request) => {
    const { goal } = recordOf(request);
    const next = { ...proposal, intent: goal.intent, intentRevision: goal.intentRevision };
    return lastToolResult(request)
      ? { text: 'Handed in again.' }
      : { toolCalls: [{ name: 'goal_completion_accept', arguments: { candidate: next } }] };
  };
  provider.settle('complete');
  ok(await call('goal.card.create', { ...address, description: 'Draw maps' }));
  await expect.poll(async () => (await items()).at(-1)?.text, patient).toBe('Handed in again.');
  expect((await read()).requests).toMatchObject([
    { requestId: first.requestId, reason: 'completion-superseded' },
    { state: 'pending' },
  ]);
  const asked = provider.requests.length;
  const current = await openRequest();
  const accepted = ok(await decide(current.requestId));
  expect(accepted.goal).toMatchObject({
    stopping: null,
    disposition: {
      kind: 'accepted',
      actorId: owner.userId,
      candidate: { intent: 'Publish two field guides', evidence: candidate.evidence },
    },
  });
  expect(accepted.goal.disposition.candidate).toEqual(current.exactIntent.candidate);
  expect(await call('goal.card.create', { ...address, description: 'Late' })).toMatchObject({
    status: 409,
    body: { code: 'goal_closed' },
  });
  expect(provider.requests).toHaveLength(asked);
});

it('A-FLT-58: a result without evidence names the required evidence as open work', async () => {
  const { result, refusals } = await arrangeGoalResult();
  expect(refusals).toEqual(['goal_evidence_missing']);
  expect(result.exactIntent.candidate).toMatchObject({
    evidence: [],
    unresolvedWork: ['The published guide'],
  });
});

it('A-PRT-61: accepting the result ends an independent pending board change', async () => {
  const { read, call, address, decide, result, openRequest, items } = await arrangeGoalResult();
  ok(await call(CHANGE, { ...address, ...mapChange }));
  const change = await openRequest(CHANGE);
  const raised = (await items()).findLast(
    ({ type }: { type: string }) => type === 'approval-request'
  );
  expect((await openRequest(RESULT)).requestId).toBe(result.requestId);
  const { goal, requests } = ok(await decide(RESULT, result.requestId));
  expect(goal.disposition).toMatchObject({ kind: 'accepted' });
  expect(requests).toContainEqual(
    expect.objectContaining({ requestId: change.requestId, reason: 'goal-completed' })
  );
  expect(
    (
      await call('approval.respond', {
        threadId: address.threadId,
        turnId: raised.turnId,
        approvalRequestId: change.requestId,
        decision: 'granted',
      })
    ).status
  ).toBe(409);
  expect((await read()).cards).toEqual([]);
});

it('A-PRT-61: changing the required evidence makes the earlier result stale', async () => {
  const { call, address, read, decide, result } = await arrangeGoalResult();
  const { intent, intentRevision } = (await read()).goal;
  ok(
    await call('goal.intent.revise', {
      ...address,
      intent,
      expectedRevision: intentRevision,
      completionEvidence: ['The signed guide'],
    })
  );
  expect(await decide(RESULT, result.requestId)).toMatchObject({
    status: 409,
    body: { code: 'goal_request_stale' },
  });
  ok(await decide(RESULT, result.requestId, 'denied'));
  expect((await read()).goal.disposition).toBeNull();
});

it('A-PRT-59: a new selection invalidates a plain approval of the earlier completion offer', async () => {
  const { call, address, read, result } = await arrangeGoalResult();
  ok(
    await call('goal.card.create', {
      ...address,
      description: 'Draw maps',
      disposition: 'selected',
    })
  );
  expect(
    await call('approval.respond', {
      threadId: address.threadId,
      turnId: result.turnId,
      approvalRequestId: result.requestId,
      decision: 'granted',
    })
  ).toMatchObject({ status: 409, body: { code: 'goal_request_stale' } });
  const view = await read();
  expect(view.goal.disposition).toBeNull();
  expect(view.requests).toContainEqual(
    expect.objectContaining({ requestId: result.requestId, state: 'pending' })
  );
});

it('A-FLT-58: the plain response to a request also stops the running Coordinator', async () => {
  const { provider, call, address, read, items, result } = await arrangeGoalResult();
  ok(
    await call('goal.card.create', { ...address, description: 'Draw maps', disposition: 'backlog' })
  );
  await expect.poll(provider.waiting, patient).toBe(1);
  const raised = (await items()).findLast(
    ({ type }: { type: string }) => type === 'approval-request'
  );
  ok(
    await call('approval.respond', {
      threadId: address.threadId,
      turnId: raised.turnId,
      approvalRequestId: result.requestId,
      decision: 'granted',
    })
  );
  expect((await read()).goal.disposition).toMatchObject({ kind: 'accepted' });
  await expect.poll(provider.waiting, patient).toBe(0);
  expect(JSON.stringify(await items())).not.toContain('Late answer');
});

it('A-PRT-54: a person accepts a result while the Coordinator still works in the Turn that handed it in', async () => {
  const { provider, items, call, address, pendingRequestId } = await workingAfterItAsked(RESULT);
  const { goal, requests } = ok(
    await call(RESULT, { ...address, pendingRequestId, decision: 'granted' })
  );
  expect(goal.disposition).toMatchObject({ kind: 'accepted' });
  expect(requests).toContainEqual(
    expect.objectContaining({ operation: RESULT, resolution: 'granted' })
  );
  await expect.poll(provider.waiting, patient).toBe(0);
  expect(JSON.stringify(await items())).not.toContain('Late answer');
});

it.each([CHANGE, RESULT] as const)(
  'A-PRT-61: goal.cancel ends the open %s and the Turn of the Coordinator that still works on it',
  async (decision) => {
    const { provider, call, address, read, items } = await workingAfterItAsked(decision);
    const cascade = ok(await call('work.cascade-preview', { ...address, action: 'goal.cancel' }));
    const { goal, requests } = ok(
      await call('goal.cancel', {
        ...address,
        expectedRevision: (await read()).goal.changeRevision,
        reason: 'Abandoned',
        confirmCascadeDigest: cascade.confirmationDigest,
      })
    );
    expect(goal.disposition).toMatchObject({ kind: 'cancelled' });
    expect(requests).toContainEqual(
      expect.objectContaining({ operation: decision, reason: 'goal-cancelled' })
    );
    await expect.poll(provider.waiting, patient).toBe(0);
    expect(JSON.stringify(await items())).not.toContain('Late answer');
  }
);
