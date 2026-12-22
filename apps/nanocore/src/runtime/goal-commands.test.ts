// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { deriveEntityId } from '@openkit/protocol';
import { afterAll, expect, it } from 'vitest';
import { disposeCores, ok, seedTeam, startCore } from '../test-support/core-process.js';

afterAll(disposeCores);

it('A-POL-53: goal.create publishes one handoff on the origin without copying its history, including after restart', async () => {
  const { workspaceId, dataRoot, owner } = await seedTeam();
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
    expect(ok(await call('thread.items', { threadId })).items).toEqual([]);
  };
  await inspect();
  await core.kill();
  core = await startCore({ dataRoot, mode: 'server', identified: true });
  expect(ok(await call('goal.create', input, requestId))).toEqual(created);
  await inspect();
});

it('A-FLT-57/A-STO-12: goal.create and goal.read retain shared intent and cards across a crash; cancellation seals the Goal', async () => {
  const { workspaceId, dataRoot, owner, member, outsider } = await seedTeam();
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
  expect(ok(await call('goal.create', { intent }, requestId))).toEqual(created);
  expect((await call('goal.create', { intent: 'Other work' }, requestId)).status).toBe(409);
  const cardRequest = randomUUID();
  const card = { ...address, description: 'Draw maps', priority: 1 };
  const view = ok(await call('goal.card.create', card, cardRequest));
  expect(ok(await call('goal.card.create', card, cardRequest))).toEqual(view);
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
  expect(ok(await core.call('goal.read', { workspaceId, threadId }, member.session))).toEqual(
    revised
  );
  const closed = ok(
    await call('goal.card.cancel', {
      ...address,
      cardId: edit.cardId,
      expectedRevision: 1,
      reason: 'No map needed',
    })
  );
  expect(closed.cards[0]).toMatchObject({ cancelled: true, revision: 2 });
  const cancel = { ...address, expectedRevision: closed.goal.changeRevision, reason: 'Abandoned' };
  const stopRequest = randomUUID();
  const stopped = ok(await call('goal.cancel', cancel, stopRequest));
  expect(stopped.goal.disposition).toMatchObject({
    kind: 'cancelled',
    actorId: owner.userId,
    reason: cancel.reason,
  });
  expect(ok(await call('goal.cancel', cancel, stopRequest))).toEqual(stopped);
  expect((await call('goal.card.create', card)).body.code).toBe('goal_closed');
  expect(ok(await call('goal.read', address))).toEqual(stopped);
});
