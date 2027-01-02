// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { allocateEntityId, type Item } from '@openkit/protocol';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { workspaceHistory } from '../history/work-history.js';
import { createThread, createTurn, endTurn, recordTurn } from '../history/work-history-writes.js';
import {
  type Core,
  copyRoot,
  disposeCores,
  ok,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import {
  confirmCascade,
  expectGoalNotCancelling,
  workerDelegation,
} from '../test-support/goal-work.js';
import { shutdownAllCoreStorageClients } from './core-write-entry.js';
import { CORE_CALLER } from './storage-caller.js';

let seededTeam: Awaited<ReturnType<typeof seedTeam>>;
let sharedCore: Core;

beforeAll(async () => {
  seededTeam = await seedTeam();
  sharedCore = await startCore({
    dataRoot: await copyRoot(seededTeam.dataRoot),
    mode: 'server',
    identified: true,
  });
});

afterAll(disposeCores);

async function freshTeam() {
  return { ...seededTeam, dataRoot: await copyRoot(seededTeam.dataRoot) };
}

/** A Goal view without the mark of the Coordinator, which reads the Goal on its own after a change. */
const recorded = <T extends { goal: object }>(view: T) => ({
  ...view,
  goal: { ...view.goal, consideredRevision: null },
});

it('A-POL-53: goal.create publishes one handoff on the origin without copying its history, including after restart', async () => {
  const { workspaceId, dataRoot, owner } = await freshTeam();
  const originThreadId = allocateEntityId('th');
  const priorTurnId = allocateEntityId('tu');
  const priorItemId = allocateEntityId('it');
  const priorText = 'Prior origin conversation history that must never copy into the Goal.';
  const now = new Date().toISOString();
  const history = workspaceHistory(dataRoot, workspaceId, CORE_CALLER);
  const wsOwner = { kind: 'workspace' as const, workspaceId };
  await createThread(history, {
    id: originThreadId,
    owner: wsOwner,
    name: 'Source conversation',
    preview: priorText,
    status: 'active',
    entryPath: 'conversation',
    visibility: 'workspace',
    createdAt: now,
    updatedAt: now,
  });
  const priorItem: Item = {
    id: priorItemId,
    owner: wsOwner,
    threadId: originThreadId,
    turnId: priorTurnId,
    type: 'user-message',
    actor: { kind: 'user', id: owner.userId },
    status: 'completed',
    text: priorText,
    createdAt: now,
    completedAt: now,
  };
  await createTurn(history, {
    turn: {
      id: priorTurnId,
      threadId: originThreadId,
      owner: wsOwner,
      triggerActor: { kind: 'user', id: owner.userId },
      triggerSource: { kind: 'user-input', summary: 'Origin prior message' },
      agentId: null,
      agentProfileId: null,
      error: null,
      configVersion: null,
      startedAt: now,
      completedAt: null,
      durationMs: null,
    },
    preview: priorText,
    start: true,
    captureCoverage: { scope: 'server', value: 'off' },
  });
  await recordTurn(history, priorTurnId, { items: [priorItem] });
  await endTurn(history, priorTurnId, { outcome: 'completed' });
  await shutdownAllCoreStorageClients({ drain: true });

  let core = await startCore({ dataRoot, mode: 'server', identified: true });
  const call = (op: string, body: object, requestId = randomUUID()) =>
    core.call(op, { workspaceId, ...body }, owner.session, requestId);
  const requestId = randomUUID();
  const input = { originThreadId, intent: 'Build an itinerary' };
  const created = ok(await call('goal.create', input, requestId));
  const { goalId, threadId } = created.goal;
  const handoffText = `Goal created: ${goalId} (${threadId})`;
  let firstHandoff: { id: string; turnId: string } | null = null;
  const inspect = async () => {
    const items = ok(await call('thread.items', { threadId: originThreadId })).items as Array<{
      id: string;
      turnId: string;
      threadId: string;
      type: string;
      status: string;
      text?: string;
    }>;
    expect(items).toHaveLength(2);
    const [prior, handoff] = items;
    expect(prior).toMatchObject({
      id: priorItemId,
      turnId: priorTurnId,
      threadId: originThreadId,
      type: 'user-message',
      status: 'completed',
      text: priorText,
    });
    expect(handoff).toMatchObject({
      threadId: originThreadId,
      type: 'assistant-message',
      status: 'completed',
      text: handoffText,
    });
    expect(handoff!.id).not.toBe(priorItemId);
    expect(handoff!.turnId).not.toBe(priorTurnId);
    if (firstHandoff === null) {
      firstHandoff = { id: handoff!.id, turnId: handoff!.turnId };
    } else {
      expect(handoff!.id).toBe(firstHandoff.id);
      expect(handoff!.turnId).toBe(firstHandoff.turnId);
    }
    expect(
      ok(await call('turn.read', { threadId: originThreadId, turnId: handoff!.turnId }))
    ).toMatchObject({
      status: 'completed',
      triggerActor: { kind: 'user', id: owner.userId },
    });
    // The Goal starts without copying any prior message or history from the origin Thread.
    const { items: own } = ok(await call('thread.items', { threadId }));
    expect(own.map(({ type }: { type: string }) => type)).not.toContain('assistant-message');
    expect(JSON.stringify(own)).not.toContain(priorText);
    expect(JSON.stringify(own)).not.toContain(priorItemId);
  };
  await inspect();
  await core.kill();
  core = await startCore({ dataRoot, mode: 'server', identified: true });
  expect(recorded(ok(await call('goal.create', input, requestId)))).toEqual(recorded(created));
  await inspect();
});

it('A-FLT-57/A-STO-12: goal.create and goal.read retain shared intent and cards across a crash; cancellation seals the Goal', async () => {
  const { workspaceId, dataRoot, owner, member, outsider } = await freshTeam();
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
  });
  expect(created.tasks).toEqual([]);
  expect(created.requests).toEqual([]);
  const { threadId, goalId } = created.goal;
  const address = { threadId, goalId };
  expect(recorded(ok(await call('goal.create', { intent }, requestId)))).toEqual(recorded(created));
  expect((await call('goal.create', { intent: 'Other work' }, requestId)).status).toBe(409);
  const cardRequest = randomUUID();
  const card = { ...address, description: 'Draw maps', boardOrder: 1, labels: ['field'] };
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
  expect(closed.cards[0]).toMatchObject({
    disposition: 'cut',
    dispositionReason: 'No map needed',
    revision: 2,
  });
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

async function goalTeam(isolated = false) {
  const { workspaceId, dataRoot, owner, member } = isolated ? await freshTeam() : seededTeam;
  let core = isolated
    ? await startCore({ dataRoot, mode: 'server', identified: true })
    : sharedCore;
  const call = (
    name: string,
    input: object,
    requestId: string = randomUUID(),
    session = owner.session
  ) => core.call(name, { workspaceId, ...input }, session, requestId);
  const commandRequestId = randomUUID();
  const goalId = `g_${commandRequestId}`;
  const intent = 'Publish one field guide';
  const delegation = workerDelegation(workspaceId, goalId);
  const created = ok(await call('goal.create', { intent, delegation }, commandRequestId));
  const { threadId } = created.goal;
  const address = { threadId, goalId };
  const read = async () => ok(await call('goal.read', address));
  const change = (operations: object[], requestId = randomUUID()) =>
    call('goal.change.propose', { ...address, summary: 'Update the guide', operations }, requestId);
  const propose = async (operations: object[], requestId = randomUUID()) => {
    const expectedOperations = structuredClone(operations);
    const view = ok(await change(operations, requestId));
    const request = view.requests.find((r: { state: string }) => r.state === 'pending');
    expect(request).toMatchObject({
      operation: 'goal.change.propose',
      exactIntent: { goalId, operations: expectedOperations },
    });
    const { items } = ok(await call('thread.items', { threadId }));
    const item = items.findLast(({ type }: { type: string }) => type === 'approval-request');
    expect(request.turnId).toBe(item.turnId);
    const respond = { threadId, turnId: request.turnId, approvalRequestId: request.requestId };
    const decide = (decision: string, id = randomUUID(), session = owner.session) =>
      call('approval.respond', { ...respond, decision }, id, session);
    return { view, request, decide };
  };
  const restart = async () => {
    if (!isolated) throw new Error('restart() requires an isolated goalTeam(true)');
    await core.kill();
    core = await startCore({ dataRoot, mode: 'server', identified: true });
  };
  return {
    core,
    workspaceId,
    member,
    owner,
    call,
    address,
    intent,
    delegation,
    commandRequestId,
    read,
    change,
    propose,
    restart,
  };
}

const add = (description: string) => ({ op: 'card.create', description, disposition: 'selected' });

it('A-PRT-59: approving a preview changes only the named work, once, and grants no rights', async () => {
  const { change, propose, read, owner, restart } = await goalTeam(true);
  const before = await read();
  const requestId = randomUUID();
  const operations = [add('Draw maps'), add('Write captions')];
  const { view, request, decide } = await propose(operations, requestId);
  expect(view.cards).toEqual([]);
  expect(recorded(ok(await change(operations, requestId)))).toEqual(recorded(view));
  expect((await change([add('Print maps')], requestId)).status).toBe(409);
  const approval = randomUUID();
  const accepted = ok(await decide('granted', approval));
  const after = await read();
  expect(after.cards).toMatchObject([
    { description: 'Draw maps' },
    { description: 'Write captions' },
  ]);
  expect(after.requests).toMatchObject([
    {
      requestId: request.requestId,
      state: 'resolved',
      resolution: 'granted',
      decidingActorId: owner.userId,
      claim: 'finished',
      disposition: 'approved-executed',
      exactIntent: request.exactIntent,
    },
  ]);
  expect(after.goal.intentHistory).toEqual(before.goal.intentHistory);
  expect(after.goal.delegationRevision).toBe(before.goal.delegationRevision);
  await restart();
  expect(ok(await decide('granted', approval))).toEqual(accepted);
  expect((await decide('denied', approval)).status).toBe(409);
  expect(recorded(await read())).toEqual(recorded(after));
  const later = await propose([add('Print maps')]);
  ok(await later.decide('denied'));
  expect((await read()).cards).toEqual(after.cards);
});

it('A-PRT-59: editing an affected card invalidates the entire change, not only that edit', async () => {
  const { call, address, read, propose } = await goalTeam();
  const {
    cards: [card],
  } = ok(await call('goal.card.create', { ...address, description: 'Draw maps' }));
  const basis = { cardId: card.cardId, expectedRevision: card.revision };
  const change = await propose([
    add('Write captions'),
    { op: 'card.edit', ...basis, description: 'Obsolete maps' },
  ]);
  expect(change.request.exactIntent.affectedCardRevisions).toEqual([
    { cardId: card.cardId, revision: card.revision },
  ]);
  ok(await call('goal.card.edit', { ...address, ...basis, description: 'Local maps' }));
  const before = await read();
  expect(await change.decide('granted')).toMatchObject({
    status: 409,
    body: { code: 'goal_request_stale' },
  });
  expect(recorded(await read())).toEqual(recorded(before));
});

// A-PRT-59
it('revising the Goal intent invalidates a proposed card creation', async () => {
  const { call, address, read, propose } = await goalTeam();
  const change = await propose([add('Draw maps')]);
  expect(change.request.exactIntent.intentRevision).toBe(change.view.goal.intentRevision);
  ok(
    await call('goal.intent.revise', {
      ...address,
      intent: 'Publish one local guide',
      expectedRevision: change.view.goal.intentRevision,
    })
  );
  const before = await read();
  expect(await change.decide('granted')).toMatchObject({
    status: 409,
    body: { code: 'goal_request_stale' },
  });
  expect(recorded(await read())).toEqual(recorded(before));
});

// A-PRT-59
it('editing the parent invalidates a proposed child card creation', async () => {
  const { call, address, read, propose } = await goalTeam();
  const {
    cards: [{ cardId, revision }],
  } = ok(await call('goal.card.create', { ...address, description: 'Draw maps' }));
  const change = await propose([{ ...add('Draw coastal maps'), parentCardId: cardId }]);
  expect(change.request.exactIntent.affectedCardRevisions).toEqual([{ cardId, revision }]);
  ok(
    await call('goal.card.edit', {
      ...address,
      cardId,
      expectedRevision: revision,
      description: 'Draw inland maps',
    })
  );
  const before = await read();
  expect(await change.decide('granted')).toMatchObject({
    status: 409,
    body: { code: 'goal_request_stale' },
  });
  expect(recorded(await read())).toEqual(recorded(before));
});

it('A-PRT-54: a member can suggest work and leave a note but cannot select, apply or approve it', async () => {
  const { address, member, owner, call, read, restart } = await goalTeam(true);
  const suggest = (operation: string, input: object) =>
    call(operation, { ...address, ...input }, randomUUID(), member.session);
  const initial = await read();
  const selected = { description: 'Check the index', disposition: 'selected' };
  expect((await suggest('goal.card.create', selected)).status).toBe(403);
  expect(recorded(await read())).toEqual(recorded(initial));
  const proposal = ok(await suggest('goal.card.create', { ...selected, disposition: 'proposed' }));
  expect(proposal.cards).toMatchObject([
    { description: selected.description, disposition: 'proposed' },
  ]);
  const { cardId, revision } = proposal.cards[0];
  const entry = {
    kind: 'note',
    goalId: address.goalId,
    cardId,
    cardRevision: revision,
    body: 'Check the coastal route first.',
  };
  expect(
    await suggest('goal.entry.add', {
      entry: { ...entry, author: { kind: 'user', id: owner.userId } },
    })
  ).toMatchObject({ status: 400, body: { code: 'invalid_request' } });
  ok(await suggest('goal.entry.add', { entry }));
  const { items } = ok(await call('thread.items', { threadId: address.threadId }));
  expect(
    items.filter((item: { goalEntry?: { body: string } }) => item.goalEntry?.body === entry.body)
  ).toEqual([
    expect.objectContaining({
      goalEntry: { ...entry, author: { kind: 'user', id: member.userId } },
    }),
  ]);

  const edit = { ...selected, cardId, expectedRevision: revision };
  const batch = { summary: 'Select the index check', operations: [{ op: 'card.edit', ...edit }] };
  const expectedBatchOps = structuredClone(batch.operations);
  const before = await read();
  expect((await suggest('goal.card.edit', edit)).status).toBe(403);
  expect((await suggest('goal.change.propose', { ...batch, applyDirectly: true })).status).toBe(
    403
  );
  expect(recorded(await read())).toEqual(recorded(before));
  const submitted = ok(await suggest('goal.change.propose', { ...batch, applyDirectly: false }));
  expect(submitted.requests).toMatchObject([
    { state: 'pending', exactIntent: { operations: expectedBatchOps } },
  ]);
  const pending = await read();
  expect(pending.cards).toEqual(before.cards);
  expect(pending.requests).toMatchObject([
    {
      requestId: submitted.requests[0].requestId,
      state: 'pending',
      exactIntent: { operations: expectedBatchOps },
    },
  ]);
  const request = pending.requests[0];
  const grant = {
    threadId: address.threadId,
    turnId: request.turnId,
    approvalRequestId: request.requestId,
    decision: 'granted',
  };
  expect((await call('approval.respond', grant, randomUUID(), member.session)).status).toBe(403);
  expect(recorded(await read())).toEqual(recorded(pending));
  ok(await call('approval.respond', grant, randomUUID(), owner.session));
  await restart();
  const applied = await read();
  expect(applied.cards).toMatchObject([{ ...selected, cardId, revision: revision + 1 }]);
  expect(applied.requests).toMatchObject([
    { requestId: request.requestId, resolution: 'granted', decidingActorId: owner.userId },
  ]);
  expect(applied.goal.intentHistory).toEqual(initial.goal.intentHistory);
  expect(applied.tasks).toEqual([]);
});

it('A-PRT-54: a member cannot consume a board decision reserved for the responsible person', async () => {
  const { propose, read, member } = await goalTeam();
  const first = await propose([add('Draw maps')]);
  expect((await read()).requests).toEqual(first.view.requests);
  expect((await first.decide('granted', randomUUID(), member.session)).status).toBe(403);
  const afterRefusal = await read();
  expect(afterRefusal.cards).toEqual([]);
  expect(afterRefusal.requests).toEqual(first.view.requests);
  ok(await first.decide('granted'));
  expect((await read()).cards).toMatchObject([{ description: 'Draw maps' }]);
});

it('A-PRT-61: cancellation ends a pending board change without applying it', async () => {
  const { call, address, propose, read } = await goalTeam();
  const first = await propose([add('Draw maps')]);
  ok(await first.decide('granted'));
  const open = await propose([add('Write captions')]);
  expect(open.view.cards).toMatchObject([{ description: 'Draw maps' }]);
  const cancelled = ok(
    await confirmCascade({
      call,
      operation: 'goal.cancel',
      address,
      input: { expectedRevision: open.view.goal.changeRevision, reason: 'Abandoned' },
      unchanged: async () => {
        expectGoalNotCancelling((await read()).goal);
      },
    })
  );
  expect(cancelled.goal.disposition).toMatchObject({ kind: 'cancelled', reason: 'Abandoned' });
  expect(cancelled.requests).toContainEqual(
    expect.objectContaining({
      requestId: open.request.requestId,
      state: 'ended',
      reason: 'goal-cancelled',
    })
  );
  expect((await open.decide('granted')).status).toBe(409);
  const after = await read();
  expect(after.goal).toEqual(cancelled.goal);
  expect(after.cards).toEqual(open.view.cards);
});

it('A-POL-53: a Goal domain may name only its own Goal and Workspace and what the proposer can read', async () => {
  const {
    core,
    owner: person,
    call,
    address,
    intent,
    delegation,
    read,
    workspaceId,
    member,
  } = await goalTeam();
  const foreignWorkspaceId = ok(
    await core.call('workspace.create', { name: 'Foreign edition' }, person.session)
  ).id as string;
  const theirs = ok(
    await call(
      'thread.create',
      { name: 'Own notes', visibility: 'private' },
      randomUUID(),
      member.session
    )
  );
  const owner = { kind: 'workspace', workspaceId };
  const foreignOwner = { kind: 'workspace', workspaceId: foreignWorkspaceId };
  const named = (container: object) => ({
    ...delegation,
    scope: { ...delegation.scope, resources: [{ kind: 'container', container }] },
  });
  const other = ok(await call('goal.create', { intent: 'Other edition' })).goal;
  const foreign = ok(
    await call('goal.card.create', {
      goalId: other.goalId,
      threadId: other.threadId,
      description: 'Other map',
    })
  ).cards[0];
  const before = await read();
  for (const [invalid, expectedCode] of [
    [named({ kind: 'goal', id: other.goalId, owner }), 'goal_domain_invalid'],
    [
      named({ kind: 'workspace', id: foreignWorkspaceId, owner: foreignOwner }),
      'goal_domain_invalid',
    ],
    [named({ kind: 'thread', id: theirs.id, owner }), 'goal_workspace_visibility_required'],
    [{ ...delegation, rootCardId: foreign.cardId }, 'goal_domain_invalid'],
    [{ ...delegation, rootCardId: 'gc_missing' }, 'goal_domain_invalid'],
    [{ ...delegation, notAfter: '2020-01-01T00:00:00Z' }, 'goal_domain_invalid'],
  ] as const) {
    expect(
      (
        await call('goal.intent.revise', {
          ...address,
          intent,
          expectedRevision: 0,
          delegation: invalid,
        })
      ).body.code
    ).toBe(expectedCode);
    expect(recorded(await read())).toEqual(recorded(before));
  }
});

it('A-FLT-57: withdrawing a board change survives restart without changing the board or delegation', async () => {
  const { call, address, propose, read, restart } = await goalTeam(true);
  const before = await read();
  const { request, decide } = await propose([add('Day walks only')]);
  ok(
    await call('pending-request.withdraw', {
      threadId: address.threadId,
      pendingRequestId: request.requestId,
    })
  );
  await restart();
  expect((await decide('granted')).status).toBe(409);
  const after = await read();
  expect(after.requests).toMatchObject([
    { requestId: request.requestId, state: 'ended', reason: 'withdrawn' },
  ]);
  expect(after.cards).toEqual(before.cards);
  expect(after.goal.intentHistory).toEqual(before.goal.intentHistory);
  expect(after.goal.delegationRevision).toBe(before.goal.delegationRevision);
});

it('A-POL-91: a scoped delegation cites the actual human command and withdrawal survives replay and restart', async () => {
  const { workspaceId, call, owner, address, intent, delegation, commandRequestId, read, restart } =
    await goalTeam(true);
  const {
    cards: [card],
  } = ok(await call('goal.card.create', { ...address, description: 'Maps' }));
  const changeId = randomUUID();
  const scoped = {
    ...address,
    intent,
    expectedRevision: 0,
    delegation: { ...delegation, rootCardId: card.cardId },
  };
  const changed = ok(await call('goal.intent.revise', scoped, changeId));
  const source = { workspaceId, goalId: address.goalId };
  expect(changed.goal.intentHistory).toMatchObject([
    {
      revision: 0,
      delegation: { source: { ...source, commandRequestId, intentRevision: 0, rootCardId: null } },
    },
    {
      revision: 1,
      actorId: owner.userId,
      commandRequestId: changeId,
      delegation: {
        author: { kind: 'human', id: owner.userId },
        authority: { kind: 'human', userId: owner.userId },
        source: {
          ...source,
          commandRequestId: changeId,
          intentRevision: 1,
          rootCardId: card.cardId,
        },
      },
    },
  ]);
  const withdrawal = { ...address, intent, expectedRevision: 1, delegation: null };
  const id = randomUUID();
  const withdrawn = ok(await call('goal.intent.revise', withdrawal, id));
  expect(withdrawn.goal).toMatchObject({ intentRevision: 2, delegationRevision: null });
  expect(withdrawn.goal.intentHistory[2]).toMatchObject({ commandRequestId: id, delegation: null });
  await restart();
  // A-PRT-104/105: the same Goal is projected as it stands now, never as a restored grant.
  expect(recorded(ok(await call('goal.intent.revise', scoped, changeId)))).toEqual(
    recorded(withdrawn)
  );
  expect((await call('goal.intent.revise', { ...withdrawal, delegation }, id)).status).toBe(409);
  expect(recorded(await read())).toEqual(recorded(withdrawn));
});
