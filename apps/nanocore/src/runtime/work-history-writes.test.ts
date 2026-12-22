import { allocateEntityId, type Item } from '@openkit/protocol';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { CORE_CALLER, type StorageCaller } from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { createStorageFixture, type StorageFixture } from '../test-support/storage-fixture.js';
import { createGate } from './gate.js';
import type { RetainedTurnEvent } from './history-records.js';
import {
  getThread,
  getTurn,
  getTurnEvents,
  serverHistory,
  workspaceHistory,
} from './work-history.js';
import {
  addTurnListener,
  cancelTurn,
  createThread,
  createTurn,
  endTurn,
  recordTurn,
  updateThread,
} from './work-history-writes.js';

const TIME = '2026-12-22T00:00:00.000Z';
const MEMBER = {
  kind: 'user' as const,
  userId: 'usr_00000000-0000-7000-8000-000000000001',
  isDeploymentAdministrator: false,
};
const OTHER_MEMBER = { ...MEMBER, userId: 'usr_00000000-0000-7000-8000-000000000002' };

let fixture: StorageFixture;
let owner: { kind: 'workspace'; workspaceId: string };

beforeEach(() => {
  fixture = createStorageFixture([MEMBER.userId, OTHER_MEMBER.userId]);
  owner = { kind: 'workspace', workspaceId: fixture.workspaceId };
});
afterEach(() => fixture.close());

const as = (caller: StorageCaller) =>
  workspaceHistory(fixture.dataRoot, fixture.workspaceId, caller);

async function newThread(audience: Record<string, unknown> = { visibility: 'workspace' }) {
  const thread = await createThread(as(MEMBER), {
    id: allocateEntityId('th'),
    owner,
    name: 'A Thread',
    preview: 'A Thread',
    status: 'active',
    entryPath: 'conversation',
    createdAt: TIME,
    updatedAt: TIME,
    ...audience,
  } as never);
  return thread.id;
}

function turnOf(threadId: string, id = allocateEntityId('tu')) {
  return {
    id,
    owner,
    threadId,
    triggerActor: { kind: 'user' as const, id: MEMBER.userId },
    error: null,
    configVersion: null,
    startedAt: null,
    completedAt: null,
    durationMs: null,
  };
}

async function runningTurn(threadId: string): Promise<string> {
  const turn = await createTurn(as(MEMBER), {
    turn: turnOf(threadId),
    preview: 'Do it',
    start: true,
  });
  expect(turn.status).toBe('running');
  return turn.id;
}

function item(threadId: string, turnId: string, fields: Record<string, unknown>): Item {
  return {
    id: allocateEntityId('it'),
    owner,
    threadId,
    turnId,
    createdAt: TIME,
    completedAt: fields.status === 'in_progress' ? null : TIME,
    ...fields,
  } as Item;
}

const text = (threadId: string, turnId: string, value: string, status = 'completed') =>
  item(threadId, turnId, { type: 'assistant-message', status, text: value });

const toolCall = (threadId: string, turnId: string) =>
  item(threadId, turnId, {
    type: 'tool-call',
    status: 'in_progress',
    tool: 'publish',
    server: null,
    arguments: {},
    result: null,
    error: null,
    durationMs: null,
  });

const created = (value: Item) => ({ data: { type: 'item-created', item: value } });

it('runs a Turn from its admission to its end and publishes each durable event once', async () => {
  const threadId = await newThread();
  const turnId = await runningTurn(threadId);
  expect((await getThread(as(MEMBER), threadId)).preview).toBe('Do it');

  const live: RetainedTurnEvent[] = [];
  const stop = addTurnListener(as(CORE_CALLER), turnId, (event) => live.push(event));
  const draft = text(threadId, turnId, 'dra', 'in_progress');
  await recordTurn(as(CORE_CALLER), turnId, { items: [draft], events: [created(draft)] });
  // Larger than one row may hold, so its body and the event that carries it become files.
  const answer = { ...draft, text: 'x'.repeat(70_000), status: 'completed', completedAt: TIME };
  await endTurn(as(CORE_CALLER), turnId, {
    outcome: 'completed',
    items: [answer as Item],
    events: [{ data: { type: 'item-completed', itemId: answer.id, item: answer } }],
  });
  stop();

  const turn = await getTurn(as(MEMBER), turnId);
  expect(turn).toMatchObject({ status: 'completed', items: [answer] });
  const stored = await getTurnEvents(as(MEMBER), turnId);
  expect(stored.map((event) => [event.sequence, event.event])).toEqual([
    [1, 'item.created'],
    [2, 'item.completed'],
    [3, 'turn.completed'],
  ]);
  expect(stored[2]?.data).toMatchObject({ stopReason: 'completed', turn: { items: [answer] } });
  expect(live).toEqual(stored);
});

it('admits one unfinished Turn per Thread and returns the first Turn for a repeat', async () => {
  const threadId = await newThread();
  const turn = turnOf(threadId);
  const first = await createTurn(as(MEMBER), { turn, preview: 'Do it' });
  expect(first.status).toBe('pending');
  expect(await createTurn(as(MEMBER), { turn, preview: 'Do it' })).toEqual(first);
  await expect(
    createTurn(as(MEMBER), { turn: turnOf(threadId), preview: 'Again' })
  ).rejects.toMatchObject({ code: 'thread_busy' });
});

it('lets a person act only as themselves and only on Threads that they may see', async () => {
  const secret = await newThread({ visibility: 'private', privateOwnerUserId: MEMBER.userId });
  const shared = await newThread();
  const turnId = await runningTurn(secret);
  await expect(
    newThread({ visibility: 'private', privateOwnerUserId: OTHER_MEMBER.userId })
  ).rejects.toMatchObject({ code: 'forbidden' });
  await expect(
    createTurn(as(OTHER_MEMBER), { turn: turnOf(shared), preview: 'As someone else' })
  ).rejects.toMatchObject({ code: 'forbidden' });
  await expect(updateThread(as(OTHER_MEMBER), secret, { name: 'x' })).rejects.toMatchObject({
    code: 'not_found',
  });
  await expect(
    cancelTurn(as(OTHER_MEMBER), turnId, { outcome: 'cancelled' })
  ).rejects.toMatchObject({ code: 'not_found' });
  await expect(endTurn(as(MEMBER), turnId, { outcome: 'completed' })).rejects.toMatchObject({
    code: 'forbidden',
  });
  expect((await getTurn(as(MEMBER), turnId)).status).toBe('running');
});

it('never reports success while a result is missing', async () => {
  const threadId = await newThread();
  const turnId = await runningTurn(threadId);
  const call = toolCall(threadId, turnId);
  await recordTurn(as(CORE_CALLER), turnId, { items: [call] });
  await expect(endTurn(as(CORE_CALLER), turnId, { outcome: 'completed' })).rejects.toMatchObject({
    code: 'conflict',
  });
  await endTurn(as(CORE_CALLER), turnId, {
    outcome: 'failed',
    error: { code: 'worker_lost', message: 'The worker was lost.' },
  });
  const turn = await getTurn(as(MEMBER), turnId);
  expect(turn).toMatchObject({ status: 'failed', error: { code: 'worker_lost' } });
  expect(turn.items[0]).toMatchObject({
    status: 'failed',
    error: expect.stringContaining('outcome is unknown'),
  });
});

it('waits for a running effect before a stopped Turn ends, and keeps the first cause', async () => {
  const threadId = await newThread();
  const turnId = await runningTurn(threadId);
  const call = toolCall(threadId, turnId);
  await recordTurn(as(CORE_CALLER), turnId, { items: [call] });
  const stopping = await cancelTurn(as(MEMBER), turnId, { outcome: 'interrupted' });
  expect(stopping).toMatchObject({ turn: { status: 'running' }, events: [] });
  await cancelTurn(as(MEMBER), turnId, { outcome: 'cancelled' });

  const done = { ...call, status: 'completed', result: 'published', completedAt: TIME } as Item;
  await endTurn(as(CORE_CALLER), turnId, { outcome: 'completed', items: [done] });
  expect(await getTurn(as(MEMBER), turnId)).toMatchObject({
    status: 'interrupted',
    items: [{ status: 'completed', result: 'published' }],
  });
});

it('keeps what an ended Turn and a sealed Item say', async () => {
  const threadId = await newThread();
  const turnId = await runningTurn(threadId);
  const sealed = text(threadId, turnId, 'first');
  await recordTurn(as(CORE_CALLER), turnId, { items: [sealed] });
  // A repeat is accepted; another text or author is not.
  await recordTurn(as(CORE_CALLER), turnId, { items: [sealed] });
  for (const changed of [
    { ...sealed, text: 'second' },
    { ...sealed, createdAt: '2026-12-22T00:00:01.000Z' },
  ]) {
    await expect(
      recordTurn(as(CORE_CALLER), turnId, { items: [changed as Item] })
    ).rejects.toMatchObject({ code: 'conflict' });
  }
  await endTurn(as(CORE_CALLER), turnId, { outcome: 'completed' });
  const repeated = await endTurn(as(CORE_CALLER), turnId, { outcome: 'completed' });
  expect(repeated.events).toEqual([]);
  await expect(endTurn(as(CORE_CALLER), turnId, { outcome: 'failed' })).rejects.toMatchObject({
    code: 'conflict',
  });
  await expect(
    recordTurn(as(CORE_CALLER), turnId, { items: [text(threadId, turnId, 'late')] })
  ).rejects.toMatchObject({ code: 'conflict' });
  expect((await getTurn(as(MEMBER), turnId)).items).toEqual([sealed]);
});

it('repeats an ending only when it asks for exactly what is stored', async () => {
  const threadId = await newThread();
  const turnId = await runningTurn(threadId);
  const answer = text(threadId, turnId, 'original');
  const ending = {
    outcome: 'completed' as const,
    items: [answer],
    events: [{ data: { type: 'item-completed', itemId: answer.id, item: answer } }],
  };
  await endTurn(as(CORE_CALLER), turnId, ending);
  const stored = await getTurnEvents(as(MEMBER), turnId);
  expect((await endTurn(as(CORE_CALLER), turnId, ending)).events).toEqual([]);
  for (const changed of [
    { ...ending, items: [{ ...answer, text: 'changed' } as Item] },
    { ...ending, items: [answer, text(threadId, turnId, 'one more')] },
    { ...ending, events: [] },
  ]) {
    await expect(endTurn(as(CORE_CALLER), turnId, changed)).rejects.toMatchObject({
      code: 'conflict',
    });
  }
  expect((await getTurn(as(MEMBER), turnId)).items).toEqual([answer]);
  expect(await getTurnEvents(as(MEMBER), turnId)).toEqual(stored);
});

it('appends nothing to an ended Turn and does not report it as stopped', async () => {
  const threadId = await newThread();
  const turnId = await runningTurn(threadId);
  const draft = text(threadId, turnId, 'dra', 'in_progress');
  await recordTurn(as(CORE_CALLER), turnId, { items: [draft], events: [created(draft)] });
  const answer = { ...draft, text: 'draft', status: 'completed', completedAt: TIME } as Item;
  await endTurn(as(CORE_CALLER), turnId, { outcome: 'completed', items: [answer] });
  const stored = await getTurnEvents(as(MEMBER), turnId);
  for (const step of [
    { events: [created(draft)] },
    { items: [draft] },
    { facts: { configVersion: 2 } },
  ]) {
    await expect(recordTurn(as(CORE_CALLER), turnId, step)).rejects.toMatchObject({
      code: 'conflict',
    });
  }
  await expect(cancelTurn(as(MEMBER), turnId, { outcome: 'cancelled' })).rejects.toMatchObject({
    code: 'conflict',
  });
  // A lost reply may be asked for again.
  await recordTurn(as(CORE_CALLER), turnId, { items: [answer] });
  expect(await getTurnEvents(as(MEMBER), turnId)).toEqual(stored);
  expect((await getTurn(as(MEMBER), turnId)).status).toBe('completed');
});

it('commits a step completely or not at all', async () => {
  const threadId = await newThread();
  const turnId = await runningTurn(threadId);
  const good = text(threadId, turnId, 'good');
  const foreign = text(threadId, allocateEntityId('tu'), 'other Turn');
  await expect(
    recordTurn(as(CORE_CALLER), turnId, { items: [good, foreign], events: [created(good)] })
  ).rejects.toMatchObject({ code: 'conflict' });
  await expect(
    recordTurn(as(CORE_CALLER), turnId, { items: [good], events: [{ data: { type: 'unknown' } }] })
  ).rejects.toMatchObject({ code: 'invalid_request' });
  expect((await getTurn(as(MEMBER), turnId)).items).toEqual([]);
  expect(await getTurnEvents(as(MEMBER), turnId)).toEqual([]);
});

it('takes several revisions of an Item only when each one follows the stored one', async () => {
  const threadId = await newThread();
  const turnId = await runningTurn(threadId);
  const write = (items: Item[], published: Item) =>
    recordTurn(as(CORE_CALLER), turnId, { items, events: [created(published)] });
  const stored = async () => ({
    items: (await getTurn(as(CORE_CALLER), turnId)).items,
    events: (await getTurnEvents(as(CORE_CALLER), turnId)).length,
  });

  const draft = text(threadId, turnId, 'dra', 'in_progress');
  const done = { ...draft, text: 'draft', status: 'completed', completedAt: TIME } as Item;
  await write([draft], draft);
  const beforeSeal = await stored();
  await expect(write([done, draft], done)).rejects.toMatchObject({ code: 'conflict' });
  expect(await stored()).toEqual(beforeSeal);

  await write([draft, done], done);
  const sealed = await stored();
  expect(sealed.items).toEqual([expect.objectContaining({ text: 'draft', status: 'completed' })]);
  const changed = { ...done, text: 'changed' } as Item;
  await expect(write([changed, done], changed)).rejects.toMatchObject({ code: 'conflict' });
  expect(await stored()).toEqual(sealed);

  // The same revisions again are a repeat, so they add nothing.
  await recordTurn(as(CORE_CALLER), turnId, { items: [draft, done] });
  expect(await stored()).toEqual(sealed);
});

it('publishes an event about an Item only for a revision that the Turn holds', async () => {
  const threadId = await newThread();
  const turnId = await runningTurn(threadId);
  const done = text(threadId, turnId, 'stored');
  await recordTurn(as(CORE_CALLER), turnId, { items: [done] });
  const before = await getTurnEvents(as(CORE_CALLER), turnId);

  const missing = text(threadId, turnId, 'never stored');
  const changed = { ...done, text: 'changed' } as Item;
  for (const value of [missing, changed]) {
    await expect(
      recordTurn(as(CORE_CALLER), turnId, { events: [created(value)] })
    ).rejects.toMatchObject({ code: 'conflict' });
    await expect(
      endTurn(as(CORE_CALLER), turnId, { outcome: 'completed', events: [created(value)] })
    ).rejects.toMatchObject({ code: 'conflict' });
  }
  expect(await getTurnEvents(as(CORE_CALLER), turnId)).toEqual(before);
  expect((await getTurn(as(CORE_CALLER), turnId)).status).toBe('running');

  await recordTurn(as(CORE_CALLER), turnId, { events: [created(done)] });
  expect(await getTurnEvents(as(CORE_CALLER), turnId)).toHaveLength(before.length + 1);
});

it('ends the pending requests of a Turn that is stopped while it waits', async () => {
  const threadId = await newThread();
  const turnId = await runningTurn(threadId);
  const target = await workspaceTarget(fixture.dataRoot, fixture.workspaceId, { access: 'write' });
  const requestId = allocateEntityId('ar');
  await createGate(fixture.dataRoot, target, {
    requestId,
    workspaceId: fixture.workspaceId,
    threadId,
    raisingTurnId: turnId,
    requestItemId: allocateEntityId('it'),
    kind: 'approval',
    requesterKind: 'worker',
    responsibleUserId: MEMBER.userId,
    expectedGeneration: 1,
    expectedTurnRevision: 2,
    approval: { kind: 'permission', title: 'Publish?', description: 'Publish the page.' },
  });
  expect(await getTurn(as(MEMBER), turnId)).toMatchObject({
    status: 'running',
    items: [{ type: 'approval-request', approvalRequestId: requestId, title: 'Publish?' }],
  });
  // Nothing is open while the Turn waits, so every way to end it leaves finished Items only.
  await expect(
    recordTurn(as(CORE_CALLER), turnId, { items: [text(threadId, turnId, 'dra', 'in_progress')] })
  ).rejects.toMatchObject({ code: 'conflict' });
  await cancelTurn(as(MEMBER), turnId, { outcome: 'cancelled' });
  expect((await getTurn(as(MEMBER), turnId)).status).toBe('cancelled');
  expect(
    fixture.workspace
      .prepare(`SELECT state, ending, disposition FROM pending_requests WHERE request_id = ?`)
      .get(requestId)
  ).toEqual({ state: 'ended', ending: 'invalidated', disposition: 'denied-not-executed' });
});

it('keeps server-owned History in the Core database under the same rules', async () => {
  const scope = serverHistory(fixture.dataRoot, CORE_CALLER);
  const thread = await createThread(scope, {
    id: allocateEntityId('th'),
    owner: { kind: 'server' },
    name: 'Administration',
    preview: 'Administration',
    status: 'active',
    entryPath: 'administration',
    visibility: 'server',
    createdAt: TIME,
    updatedAt: TIME,
  } as never);
  const turn = { ...turnOf(thread.id), owner: { kind: 'server' as const } };
  await createTurn(scope, { turn, preview: 'Check', start: true });
  const answer = { ...text(thread.id, turn.id, 'done'), owner: { kind: 'server' } } as Item;
  await endTurn(scope, turn.id, { outcome: 'completed', items: [answer] });
  expect(await getTurn(scope, turn.id)).toMatchObject({ status: 'completed', items: [answer] });
  expect((await getTurnEvents(scope, turn.id))[0]?.event).toBe('turn.completed');
});
