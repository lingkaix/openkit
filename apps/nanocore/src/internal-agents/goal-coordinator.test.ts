// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, expect, it } from 'vitest';
import { disposeCores, ok, seedTeam, startCore } from '../test-support/core-process.js';
import {
  lastToolResult,
  type ModelReply,
  type ModelRequest,
  startModelProvider,
  useModelProvider,
} from '../test-support/model-provider-stub.js';

const providers: Awaited<ReturnType<typeof startModelProvider>>[] = [];
afterAll(async () => {
  await disposeCores();
  for (const provider of providers) await provider.close();
});

const toolNames = ({ body }: ModelRequest): string[] =>
  (body?.tools ?? []).map((tool: { function: { name: string } }) => tool.function.name);
/** The Goal record that a new Turn of the Coordinator starts from. */
const recordOf = ({ body }: ModelRequest) => {
  const last = body.messages.findLast(({ role }: { role: string }) => role === 'user');
  return JSON.parse(last.content.map(({ text }: { text: string }) => text).join(''));
};

/** A Core whose Goals have a model, and one Workspace of a person. */
async function arrange(answer: (request: ModelRequest) => ModelReply) {
  const team = await seedTeam();
  const provider = await startModelProvider(answer);
  providers.push(provider);
  await useModelProvider(team.dataRoot, provider);
  const { workspaceId, dataRoot, owner } = team;
  const start = () => startCore({ dataRoot, mode: 'server', identified: true });
  let core = await start();
  const call = (name: string, input: object, requestId = randomUUID()) =>
    core.call(name, { workspaceId, ...input }, owner.session, requestId);
  const goalOf = async (intent = 'Publish one field guide') => {
    const { goal } = ok(await call('goal.create', { intent }));
    const address = { threadId: goal.threadId, goalId: goal.goalId };
    return {
      address,
      read: async () => ok(await call('goal.read', address)),
      items: async () => ok(await call('thread.items', { threadId: goal.threadId })).items,
    };
  };
  return {
    ...team,
    provider,
    call,
    goalOf,
    restart: async () => {
      await core.kill();
      core = await start();
    },
  };
}

/** Proposes one Plan for exactly the Goal that the record shows. */
function planFor(record: ReturnType<typeof recordOf>, boundaries = 'Local walks only') {
  const { goalId, workspaceId, intent, intentRevision, changeRevision } = record.goal;
  const container = { kind: 'goal', id: goalId, owner: { kind: 'workspace', workspaceId } };
  return {
    name: 'goal_plan_propose',
    arguments: {
      expectedRevision: changeRevision,
      commitment: {
        intentBasis: { revision: intentRevision, intent },
        cards: [],
        permittedAdjustments: 'The order of the walks',
        completionEvidence: ['The published guide'],
        boundaries,
      },
      goalDomain: {
        id: 'field-guide',
        scope: {
          subjects: [{ kind: 'agent', id: 'local-worker' }],
          actions: ['knowledge.read'],
          resources: [{ kind: 'container', container }],
        },
        lifetime: { anchor: container },
      },
    },
  };
}

const patient = { timeout: 20_000 };

it('A-FLT-57: a new Goal wakes its Coordinator, which proposes a Plan that only a person can approve', async () => {
  const { provider, goalOf, call } = await arrange((request) =>
    lastToolResult(request) === undefined && recordOf(request).goal.activePlanVersionId === null
      ? { toolCalls: [planFor(recordOf(request))] }
      : { text: 'The Plan waits for a person.' }
  );
  const { address, read, items } = await goalOf();
  await expect
    .poll(async () => (await read()).requests, patient)
    .toMatchObject([
      { operation: 'goal.plan.approve', state: 'pending', exactIntent: { goalId: address.goalId } },
    ]);
  await expect
    .poll(async () => (await items()).at(-1), patient)
    .toMatchObject({ type: 'assistant-message', text: 'The Plan waits for a person.' });
  const proposed = await read();
  // Its own change wakes it no second time, and people's commands stay current.
  expect(proposed.goal.consideredRevision).toBe(proposed.goal.changeRevision);
  const [first, ...later] = provider.requests;
  expect(later).toHaveLength(1);
  expect(lastToolResult(later[0]!)).toMatchObject({ goal: { goalId: address.goalId } });
  expect(toolNames(first!)).toContain('goal_plan_propose');
  for (const name of ['goal_plan_approve', 'goal_cancel', 'goal_intent_revise', 'memory_ask'])
    expect(toolNames(first!)).not.toContain(name);

  const request = (await items()).find(({ type }: { type: string }) => type === 'approval-request');
  const turn = ok(await call('turn.read', { threadId: address.threadId, turnId: request.turnId }));
  expect(turn).toMatchObject({ status: 'completed', agentId: 'goal-coordinator' });

  const [version] = proposed.versions;
  ok(
    await call('goal.plan.approve', {
      ...address,
      pendingRequestId: version.pendingRequestId,
      decision: 'granted',
    })
  );
  // The decision is a change that it did not make, so it reads the Goal again.
  await expect.poll(() => provider.requests.length, patient).toBe(3);
  expect(recordOf(provider.requests[2]!)).toMatchObject({
    goal: { activePlanVersionId: version.planVersionId },
    requests: [{ state: 'resolved', resolution: 'granted' }],
  });
});

it('A-FLT-57: a change during a Turn of the Coordinator is considered by the next Turn', async () => {
  const { provider, goalOf, call } = await arrange(() => ({ text: 'Considered.' }));
  provider.answer = () => ({ text: 'Considering', hold: true });
  const { address, read } = await goalOf();
  await expect.poll(provider.waiting, patient).toBe(1);
  ok(await call('goal.card.create', { ...address, description: 'Draw maps', priority: 1 }));
  expect(provider.requests).toHaveLength(1);
  provider.answer = () => ({ text: 'Considered.' });
  provider.settle('complete');
  await expect.poll(() => provider.requests.length, patient).toBe(2);
  expect(recordOf(provider.requests[1]!).cards).toMatchObject([{ description: 'Draw maps' }]);
  await expect
    .poll(async () => {
      const { goal } = await read();
      return goal.changeRevision - goal.consideredRevision;
    }, patient)
    .toBe(0);
});

it('A-FLT-57: a Turn that a crash cut off is ended and the Goal is considered again after the start', async () => {
  const { provider, goalOf, restart } = await arrange(() => ({ text: 'Considering', hold: true }));
  const { items, read } = await goalOf();
  await expect.poll(provider.waiting, patient).toBe(1);
  provider.answer = () => ({ text: 'Nothing is due.' });
  await restart();
  await expect
    .poll(async () => (await items()).at(-1), patient)
    .toMatchObject({ type: 'assistant-message', text: 'Nothing is due.' });
  const wakes = (await items()).filter(
    ({ title }: { title?: string }) => title === 'Goal Coordinator'
  );
  expect(wakes).toHaveLength(2);
  const { goal } = await read();
  expect(goal.consideredRevision).toBe(goal.changeRevision);
  // A Goal that was considered stays quiet after the next start.
  const asked = provider.requests.length;
  await restart();
  await read();
  expect(provider.requests).toHaveLength(asked);
});

it('A-FLT-57: goal.cancel stops the Coordinator, and its late answer is never published', async () => {
  const { provider, goalOf, call } = await arrange(() => ({ text: 'Late answer', hold: true }));
  const { address, read, items } = await goalOf();
  await expect.poll(provider.waiting, patient).toBe(1);
  const { goal } = await read();
  const cancelled = ok(
    await call('goal.cancel', {
      ...address,
      expectedRevision: goal.changeRevision,
      reason: 'Abandoned',
    })
  );
  expect(cancelled.goal.disposition).toMatchObject({ kind: 'cancelled' });
  // Core gives up the call of the model by itself.
  await expect.poll(provider.waiting, patient).toBe(0);
  expect(JSON.stringify(await items())).not.toContain('Late answer');
  expect(provider.requests).toHaveLength(1);
});

it('A-FLT-58: only a person ends a Goal as complete, and only by the exact result that still holds', async () => {
  let evidence = 'it_missing';
  const { provider, goalOf, call, owner } = await arrange((request) => {
    const { goal } = recordOf(request);
    const last = lastToolResult(request);
    if (goal.activePlanVersionId === null)
      return last ? { text: 'Proposed.' } : { toolCalls: [planFor(recordOf(request))] };
    if (last && last.code !== 'goal_evidence_unavailable') return { text: 'Handed in.' };
    const candidate = {
      intent: goal.intent,
      intentRevision: goal.intentRevision,
      planVersionId: goal.activePlanVersionId,
      evidence: [{ kind: 'item', id: last ? evidence : 'it_missing' }],
      unresolvedWork: ['The map of the north is a draft'],
      summary: 'The guide is published.',
    };
    return { toolCalls: [{ name: 'goal_completion_accept', arguments: { candidate } }] };
  });
  const { address, read, items } = await goalOf();
  await expect.poll(async () => (await items()).at(-1)?.text, patient).toBe('Proposed.');
  evidence = (await items()).at(-1).id;
  const decide = (operation: string, pendingRequestId: string, decision = 'granted') =>
    call(operation, { ...address, pendingRequestId, decision });
  const openRequest = async () =>
    (await read()).requests.find(({ state }: { state: string }) => state === 'pending');
  ok(await decide('goal.plan.approve', (await openRequest()).requestId));

  await expect.poll(async () => (await items()).at(-1)?.text, patient).toBe('Handed in.');
  const first = await openRequest();
  expect(first).toMatchObject({
    operation: 'goal.completion.accept',
    exactIntent: {
      candidate: {
        evidence: [{ id: evidence, digest: expect.stringMatching(/^sha256:/) }],
        unresolvedWork: ['The map of the north is a draft'],
      },
    },
  });
  // A person cannot hand in a result, nor pass this request off as a Plan.
  const { candidate } = first.exactIntent;
  expect(await call('goal.completion.accept', { ...address, candidate })).toMatchObject({
    status: 403,
    body: { code: 'coordinator_required' },
  });
  expect((await decide('goal.plan.approve', first.requestId)).status).toBe(404);

  provider.answer = () => ({ text: 'Considering', hold: true });
  ok(
    await call('goal.intent.revise', {
      ...address,
      intent: 'Publish two field guides',
      expectedRevision: 0,
    })
  );
  expect(await decide('goal.completion.accept', first.requestId)).toMatchObject({
    status: 409,
    body: { code: 'goal_request_stale' },
  });
  expect((await read()).goal.disposition).toBeNull();

  await expect.poll(provider.waiting, patient).toBe(1);
  provider.answer = (request) => {
    const { goal } = recordOf(request);
    const next = { ...candidate, intent: goal.intent, intentRevision: goal.intentRevision };
    return lastToolResult(request)
      ? { text: 'Handed in again.' }
      : { toolCalls: [{ name: 'goal_completion_accept', arguments: { candidate: next } }] };
  };
  provider.settle('complete');
  ok(await call('goal.card.create', { ...address, description: 'Draw maps', priority: 1 }));
  await expect.poll(async () => (await items()).at(-1)?.text, patient).toBe('Handed in again.');
  expect((await read()).requests).toMatchObject([
    { state: 'resolved', resolution: 'granted' },
    { requestId: first.requestId, reason: 'completion-superseded' },
    { state: 'pending' },
  ]);
  const asked = provider.requests.length;
  const accepted = ok(await decide('goal.completion.accept', (await openRequest()).requestId));
  expect(accepted.goal).toMatchObject({
    stopping: null,
    disposition: {
      kind: 'accepted',
      actorId: owner.userId,
      candidate: { intent: 'Publish two field guides', evidence: candidate.evidence },
    },
  });
  expect(
    await call('goal.card.create', { ...address, description: 'Late', priority: 1 })
  ).toMatchObject({ status: 409, body: { code: 'goal_closed' } });
  expect(provider.requests).toHaveLength(asked);
});

/** A Goal with an approved Plan, whose Coordinator has handed in one result without evidence. */
async function arrangeResult() {
  const refusals: unknown[] = [];
  const arranged = await arrange((request) => {
    const { goal } = recordOf(request);
    const last = lastToolResult(request);
    if (goal.activePlanVersionId === null)
      return last ? { text: 'Proposed.' } : { toolCalls: [planFor(recordOf(request))] };
    if (last?.code) refusals.push(last.code);
    if (last && !last.code) return { text: 'Handed in.' };
    const candidate = {
      intent: goal.intent,
      intentRevision: goal.intentRevision,
      planVersionId: goal.activePlanVersionId,
      evidence: [],
      unresolvedWork: last ? ['The published guide'] : [],
      summary: 'The guide is written.',
    };
    return { toolCalls: [{ name: 'goal_completion_accept', arguments: { candidate } }] };
  });
  const { call, goalOf, provider } = arranged;
  const { address, read, items } = await goalOf();
  const openRequest = async (operation: string) =>
    (await read()).requests.find(
      (request: { state: string; operation: string }) =>
        request.state === 'pending' && request.operation === operation
    );
  const decide = (operation: string, pendingRequestId: string, decision = 'granted') =>
    call(operation, { ...address, pendingRequestId, decision });
  await expect.poll(async () => (await items()).at(-1)?.text, patient).toBe('Proposed.');
  const plan = await openRequest('goal.plan.approve');
  ok(await decide('goal.plan.approve', plan.requestId));
  await expect.poll(async () => (await items()).at(-1)?.text, patient).toBe('Handed in.');
  provider.answer = () => ({ text: 'Late answer', hold: true });
  /** A person proposes a newer Plan. */
  const proposePlan = async () => {
    const { goal } = await read();
    const { arguments: proposal } = planFor({ goal }, 'Day walks only');
    ok(await call('goal.plan.propose', { ...address, ...proposal }));
    return openRequest('goal.plan.approve');
  };
  const result = await openRequest('goal.completion.accept');
  return { ...arranged, address, read, items, openRequest, decide, proposePlan, result, refusals };
}

it('A-FLT-58: a result without evidence names what the Plan asks for as open work', async () => {
  const { result, refusals } = await arrangeResult();
  expect(refusals).toEqual(['goal_evidence_missing']);
  expect(result.exactIntent.candidate).toMatchObject({
    evidence: [],
    unresolvedWork: ['The published guide'],
  });
});

it('A-PRT-61: a newer Plan leaves the decision about a result open, and an accepted result ends it', async () => {
  const { read, decide, proposePlan, result, openRequest } = await arrangeResult();
  const plan = await proposePlan();
  expect((await openRequest('goal.completion.accept')).requestId).toBe(result.requestId);
  const { goal, requests } = ok(await decide('goal.completion.accept', result.requestId));
  expect(goal.disposition).toMatchObject({ kind: 'accepted' });
  expect(requests).toContainEqual(
    expect.objectContaining({ requestId: plan.requestId, reason: 'goal-completed' })
  );
  expect((await decide('goal.plan.approve', plan.requestId)).status).toBe(409);
  expect((await read()).goal.activePlanVersionId).toBe(goal.activePlanVersionId);
});

it('A-PRT-61: a result for an older Plan cannot be accepted once a newer Plan is active', async () => {
  const { read, decide, proposePlan, result } = await arrangeResult();
  const plan = await proposePlan();
  const { goal } = ok(await decide('goal.plan.approve', plan.requestId));
  expect(goal.activePlanVersionId).toBe(plan.exactIntent.planVersionId);
  expect(await decide('goal.completion.accept', result.requestId)).toMatchObject({
    status: 409,
    body: { code: 'goal_request_stale' },
  });
  ok(await decide('goal.completion.accept', result.requestId, 'denied'));
  expect((await read()).goal.disposition).toBeNull();
});

it('A-FLT-58: the plain response to a request also stops the running Coordinator', async () => {
  const { provider, call, address, read, items, result } = await arrangeResult();
  ok(await call('goal.card.create', { ...address, description: 'Draw maps', priority: 1 }));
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
  // Core gives up the call of the model by itself.
  await expect.poll(provider.waiting, patient).toBe(0);
  expect(JSON.stringify(await items())).not.toContain('Late answer');
});
