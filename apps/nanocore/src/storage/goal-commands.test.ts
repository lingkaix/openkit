// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { deriveEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterAll, expect, it } from 'vitest';
import { disposeCores, ok, startCore } from '../test-support/core-process.js';
import { confirmCascade, expectGoalNotCancelling, whenIdle } from '../test-support/goal-work.js';
import { copyGoalTeam } from '../test-support/goals.js';
import { workspaceGenerationPath } from './fs-layout.js';

afterAll(disposeCores);

/** A Goal view without the mark of the Coordinator, which reads the Goal on its own after a change. */
const recorded = <T extends { goal: object }>(view: T) => ({
  ...view,
  goal: { ...view.goal, consideredRevision: null },
});

it('A-POL-53: goal.create publishes one handoff on the origin without copying its history, including after restart', async () => {
  const { workspaceId, dataRoot, owner } = await copyGoalTeam();
  let core = await startCore({ dataRoot, mode: 'server', identified: true });
  const call = (op: string, body: object, requestId = randomUUID()) =>
    core.call(op, { workspaceId, ...body }, owner.session, requestId);
  const origin = ok(await call('thread.create', { name: 'Source conversation' }));
  const requestId = randomUUID();
  const input = { originThreadId: origin.id, intent: 'Build an itinerary' };
  const created = ok(await call('goal.create', input, requestId));
  const { goalId, threadId } = created.goal;
  const turnId = deriveEntityId('tu', ['goal_handoff', requestId]);
  const expected = {
    id: deriveEntityId('it', ['goal_handoff', goalId]),
    turnId,
    threadId: origin.id,
    type: 'assistant-message',
    status: 'completed',
    text: `Goal created: ${goalId} (${threadId})`,
  };
  const inspect = async () => {
    const items = ok(await call('thread.items', { threadId: origin.id })).items;
    expect(items).toMatchObject([expected]);
    expect(ok(await call('turn.read', { threadId: origin.id, turnId }))).toMatchObject({
      status: 'completed',
      triggerActor: { kind: 'user', id: owner.userId },
    });
    // The Goal starts without the text of the origin.
    const { items: own } = ok(await call('thread.items', { threadId }));
    expect(own.map(({ type }: { type: string }) => type)).not.toContain('assistant-message');
  };
  await inspect();
  await core.kill();
  core = await startCore({ dataRoot, mode: 'server', identified: true });
  expect(recorded(ok(await call('goal.create', input, requestId)))).toEqual(recorded(created));
  await inspect();
});

it('A-FLT-57/A-STO-12: goal.create and goal.read retain shared intent and cards across a crash; cancellation seals the Goal', async () => {
  const { workspaceId, dataRoot, owner, member, outsider } = await copyGoalTeam();
  let core = await startCore({ dataRoot, mode: 'server', identified: true });
  const call = (name: string, input: object, requestId = randomUUID()) =>
    core.call(name, { workspaceId, ...input }, owner.session, requestId);
  const requestId = randomUUID();
  const intent = 'Publish one field guide';
  const created = ok(await call('goal.create', { intent }, requestId));
  expect(created.goal).toMatchObject({
    goalId: `g_${requestId}`,
    workspaceId,
    intent,
    intentRevision: 0,
    responsibleUserId: owner.userId,
    activePlanVersionId: null,
  });
  expect(created.tasks).toEqual([]);
  const { threadId, goalId } = created.goal;
  const address = { threadId, goalId };
  expect(recorded(ok(await call('goal.create', { intent }, requestId)))).toEqual(recorded(created));
  expect((await call('goal.create', { intent: 'Other work' }, requestId)).status).toBe(409);
  const cardRequest = randomUUID();
  const card = { ...address, description: 'Draw maps', priority: 1 };
  const view = ok(await call('goal.card.create', card, cardRequest));
  expect(recorded(ok(await call('goal.card.create', card, cardRequest)))).toEqual(recorded(view));
  expect(view.cards).toMatchObject([
    { cardId: `gc_${cardRequest}`, revision: 0, description: card.description },
  ]);
  const edit = {
    ...card,
    cardId: view.cards[0].cardId,
    expectedRevision: 0,
    description: 'Draw local maps',
  };
  expect(ok(await call('goal.card.edit', edit)).cards[0]).toMatchObject({
    description: edit.description,
    revision: 1,
  });
  expect((await call('goal.card.edit', edit)).status).toBe(409);
  const revised = ok(
    await call('goal.intent.revise', {
      ...address,
      intent: 'Publish one local guide',
      expectedRevision: 0,
    })
  );
  expect(revised.goal.intentHistory).toMatchObject([
    { intent, revision: 0 },
    { intent: 'Publish one local guide', revision: 1 },
  ]);
  expect((await core.call('goal.read', { workspaceId, ...address }, outsider.session)).status).toBe(
    403
  );
  await core.kill();
  core = await startCore({ dataRoot, mode: 'server', identified: true });
  expect(
    recorded(ok(await core.call('goal.read', { workspaceId, threadId }, member.session)))
  ).toEqual(recorded(revised));
  const closed = ok(
    await call('goal.card.cancel', {
      ...address,
      cardId: edit.cardId,
      expectedRevision: 1,
      reason: 'No map needed',
    })
  );
  expect(closed.cards[0]).toMatchObject({ cancelled: true, revision: 2 });
  // The winning attempt decides which input and request the idempotent replay repeats.
  let winning: { input: object; requestId: ReturnType<typeof randomUUID> } | undefined;
  const capture = async (name: string, input: object, requestId = randomUUID()) => {
    const reply = await call(name, input, requestId);
    if (name === 'goal.cancel' && reply.status === 200) winning = { input, requestId };
    return reply;
  };
  const stopped = ok(
    await confirmCascade({
      call: capture,
      operation: 'goal.cancel',
      address,
      input: { expectedRevision: closed.goal.changeRevision, reason: 'Abandoned' },
      unchanged: async () => {
        expectGoalNotCancelling(ok(await call('goal.read', address)).goal);
      },
    })
  );
  if (!winning) throw new Error('the confirmed cancel was not captured');
  const { input: cancel, requestId: stopRequest } = winning;
  expect(stopped.goal.disposition).toMatchObject({
    kind: 'cancelled',
    actorId: owner.userId,
    reason: 'Abandoned',
  });
  expect(stopped.affected).toMatchObject({
    goals: [expect.objectContaining({ goalId: address.goalId })],
  });
  const { affected: _stoppedAffected, ...stoppedView } = stopped;
  // Idempotent replay omits `affected` and matches the stored Goal view.
  expect(ok(await call('goal.cancel', cancel, stopRequest))).toEqual(stoppedView);
  expect((await call('goal.card.create', card)).body.code).toBe('goal_closed');
  expect(ok(await call('goal.read', address))).toEqual(stoppedView);
});

async function goalTeam() {
  const { workspaceId, dataRoot, owner, member } = await copyGoalTeam();
  const core = await startCore({ dataRoot, mode: 'server', identified: true });
  const call = (
    name: string,
    input: object,
    requestId: string = randomUUID(),
    session = owner.session
  ) => core.call(name, { workspaceId, ...input }, session, requestId);
  const created = ok(await call('goal.create', { intent: 'Publish one field guide' }));
  const { threadId, goalId, intent } = created.goal;
  const address = { threadId, goalId };
  const container = { kind: 'goal', id: goalId, owner: { kind: 'workspace', workspaceId } };
  const proposal = (expectedRevision: number, boundaries = 'Local walks only') => ({
    ...address,
    expectedRevision,
    commitment: {
      intentBasis: { revision: 0, intent },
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
  });
  const read = async () => ok(await call('goal.read', address));
  const propose = async (boundaries?: string) =>
    ok(
      await whenIdle(async () =>
        call('goal.plan.propose', proposal((await read()).goal.changeRevision, boundaries))
      )
    );
  const decide = (pendingRequestId: string, decision: string, requestId?: string) =>
    call('goal.plan.approve', { ...address, pendingRequestId, decision }, requestId);
  return {
    workspaceId,
    dataRoot,
    member,
    owner,
    core,
    call,
    address,
    proposal,
    read,
    propose,
    decide,
  };
}

it('A-FLT-57: goal.plan.approve activates exactly the approved Plan version; a newer proposal replaces only the open one', async () => {
  const { call, address, proposal, propose, decide, read, owner } = await goalTeam();
  const requestId = randomUUID();
  const input = proposal((await read()).goal.changeRevision);
  const first = ok(await whenIdle(() => call('goal.plan.propose', input, requestId)));
  const [version] = first.versions;
  expect(version).toMatchObject({ sequence: 1, commitment: input.commitment });
  expect(first.goal).toMatchObject({
    proposedPlanVersionId: version.planVersionId,
    activePlanVersionId: null,
  });
  expect(first.requests).toMatchObject([
    {
      requestId: version.pendingRequestId,
      operation: 'goal.plan.approve',
      state: 'pending',
      exactIntent: {
        bytes: version.bytes,
        digest: version.digest,
        goalDomain: { statement: { ...input.goalDomain, state: 'inactive' } },
      },
    },
  ]);
  expect(recorded(ok(await call('goal.plan.propose', input, requestId)))).toEqual(recorded(first));
  expect((await call('goal.plan.propose', input)).body.code).toBe('revision_conflict');

  // A later edit of the intent does not change what the version says.
  ok(
    await call('goal.intent.revise', { ...address, intent: 'Publish it soon', expectedRevision: 0 })
  );
  const approval = randomUUID();
  const approved = ok(await decide(version.pendingRequestId, 'granted', approval));
  expect(approved.goal).toMatchObject({
    proposedPlanVersionId: null,
    activePlanVersionId: version.planVersionId,
  });
  expect(approved.requests).toMatchObject([
    {
      state: 'resolved',
      resolution: 'granted',
      decidingActorId: owner.userId,
      claim: 'finished',
      disposition: 'approved-executed',
    },
  ]);
  expect(recorded(ok(await decide(version.pendingRequestId, 'granted', approval)))).toEqual(
    recorded(approved)
  );

  const second = await propose('Day walks only');
  const third = await propose('Evening walks only');
  expect(third.requests.map(({ state }: { state: string }) => state).slice(1)).toEqual([
    'ended',
    'pending',
  ]);
  expect(third.requests[1].reason).toBe('plan-superseded');
  expect(third.goal.activePlanVersionId).toBe(version.planVersionId);
  expect((await decide(second.versions[1].pendingRequestId, 'granted')).status).toBe(409);
  const denied = ok(await decide(third.versions[2].pendingRequestId, 'denied'));
  expect(denied.goal).toMatchObject({
    proposedPlanVersionId: null,
    activePlanVersionId: version.planVersionId,
  });
});

it('A-FLT-57: approval.respond activates a Plan like goal.plan.approve does; goal.cancel ends an open request', async () => {
  const { call, address, propose, decide, read, member } = await goalTeam();
  const proposed = await propose();
  const approvalRequestId = proposed.versions[0].pendingRequestId;
  const { items } = ok(await call('thread.items', { threadId: address.threadId }));
  const request = items.find(({ type }: { type: string }) => type === 'approval-request');
  const respond = {
    threadId: address.threadId,
    turnId: request.turnId,
    approvalRequestId,
    decision: 'granted',
  };
  expect((await call('approval.respond', respond, randomUUID(), member.session)).status).toBe(403);
  expect((await read()).goal.activePlanVersionId).toBeNull();
  ok(await call('approval.respond', respond));
  expect((await read()).goal.activePlanVersionId).toBe(proposed.versions[0].planVersionId);

  const open = await propose('Day walks only');
  const cancelled = ok(
    await confirmCascade({
      call,
      operation: 'goal.cancel',
      address,
      input: { expectedRevision: open.goal.changeRevision, reason: 'Abandoned' },
      unchanged: async () => {
        expectGoalNotCancelling((await read()).goal);
      },
    })
  );
  expect(cancelled.goal.disposition).toMatchObject({ kind: 'cancelled', reason: 'Abandoned' });
  expect(cancelled.requests[1]).toMatchObject({ state: 'ended', reason: 'goal-cancelled' });
  expect((await decide(open.versions[1].pendingRequestId, 'granted')).status).toBe(409);
  expect((await read()).goal).toEqual(cancelled.goal);
});

it('A-POL-53: a Goal domain may name only its own Goal and Workspace and what the proposer can read', async () => {
  const { call, proposal, read, workspaceId, member } = await goalTeam();
  const theirs = ok(
    await call(
      'thread.create',
      { name: 'Own notes', visibility: 'private' },
      randomUUID(),
      member.session
    )
  );
  const input = proposal((await read()).goal.changeRevision);
  const owner = { kind: 'workspace', workspaceId };
  const named = (container: object) => ({
    ...input,
    goalDomain: {
      ...input.goalDomain,
      scope: { ...input.goalDomain.scope, resources: [{ kind: 'container', container }] },
    },
  });
  const other = { kind: 'goal', id: 'g_other', owner };
  for (const body of [
    named(other),
    named({ kind: 'thread', id: theirs.id, owner }),
    { ...input, goalDomain: { ...input.goalDomain, lifetime: { anchor: other } } },
  ])
    expect((await call('goal.plan.propose', body)).body.code).toBe('goal_domain_invalid');
  expect(await read()).toMatchObject({ versions: [], requests: [] });
});

it('A-FLT-57: a withdrawn or expired request leaves the Goal without a proposed Plan and with its active one', async () => {
  const { workspaceId, dataRoot, core, call, owner, address, propose, decide, read } =
    await goalTeam();
  const [first] = (await propose()).versions;
  ok(await decide(first.pendingRequestId, 'granted'));
  const settled = { proposedPlanVersionId: null, activePlanVersionId: first.planVersionId };
  const second = (await propose('Day walks only')).versions[1];
  const { threadId } = address;
  ok(
    await call('pending-request.withdraw', { threadId, pendingRequestId: second.pendingRequestId })
  );
  expect((await read()).goal).toMatchObject(settled);

  const third = (await propose('Evening walks only')).versions[2];
  await core.kill();
  const db = new Database(
    workspaceGenerationPath(join(dataRoot, 'workspaces', workspaceId), workspaceId, 1)
  );
  try {
    db.prepare(
      `UPDATE pending_requests SET authorization_context_json =
         json_set(authorization_context_json, '$.expiresAt', created_at) WHERE request_id = ?`
    ).run(third.pendingRequestId);
  } finally {
    db.close();
  }
  const next = await startCore({ dataRoot, mode: 'server', identified: true });
  const input = { workspaceId, ...address };
  await expect
    .poll(async () => ok(await next.call('goal.read', input, owner.session)).goal, {
      timeout: 20_000,
    })
    .toMatchObject(settled);
});
