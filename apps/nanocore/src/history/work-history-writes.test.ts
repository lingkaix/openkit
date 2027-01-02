import { allocateEntityId, type Item } from '@openkit/protocol';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  CORE_CALLER,
  EMPTY_CLOSED_THREADS,
  type StorageCaller,
} from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import {
  createWorkspaceFixture,
  type WorkspaceFixture,
} from '../test-support/workspace-fixture.js';
import { createGate, getGate } from './gate.js';
import {
  getThread,
  getTurn,
  getTurnEvents,
  serverHistory,
  watchTurnEvents,
  workspaceHistory,
} from './work-history.js';
import {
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
  closed: EMPTY_CLOSED_THREADS,
};
const OTHER_MEMBER = { ...MEMBER, userId: 'usr_00000000-0000-7000-8000-000000000002' };

let fixture: WorkspaceFixture;
let owner: { kind: 'workspace'; workspaceId: string };

beforeEach(async () => {
  fixture = await createWorkspaceFixture([MEMBER.userId, OTHER_MEMBER.userId]);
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

/** The stored stream as [event, what it is about]. */
async function stream(turnId: string) {
  return (await getTurnEvents(as(CORE_CALLER), turnId)).map(({ event, data }) => {
    if ('item' in data) return [event, data.item.id, data.item.status];
    if (data.type === 'item-delta') {
      const { type: _type, itemId, itemType, deltaKind, ...change } = data;
      return [event, itemId, itemType, deltaKind, change];
    }
    return [event];
  });
}

it('runs a Turn from its admission to its end and tells its stream what it stored', async () => {
  const threadId = await newThread();
  const turnId = await runningTurn(threadId);
  expect((await getThread(as(MEMBER), threadId)).preview).toBe('Do it');

  const watch = watchTurnEvents(fixture.dataRoot, turnId);
  const draft = text(threadId, turnId, 'dra', 'in_progress');
  await recordTurn(as(CORE_CALLER), turnId, { items: [draft], requestId: null });
  await watch.added();
  // Larger than one row may hold, so its body and the event that carries it become files.
  const answer = { ...draft, text: 'x'.repeat(70_000), status: 'completed', completedAt: TIME };
  await endTurn(as(CORE_CALLER), turnId, { outcome: 'completed', items: [answer as Item] });
  await watch.added();
  watch.end();

  const turn = await getTurn(as(MEMBER), turnId);
  // [C-T9]
  expect(turn).toMatchObject({ status: 'completed', items: [answer] });
  const stored = await getTurnEvents(as(MEMBER), turnId);
  expect(stored.map((event) => [event.sequence, event.event])).toEqual([
    [1, 'turn.started'],
    [2, 'item.created'],
    [3, 'item.completed'],
    [4, 'turn.completed'],
  ]);
  expect(stored[0]?.data).toEqual({ type: 'turn-started', turnId, status: 'running' });
  expect(stored[1]?.data).toMatchObject({ item: draft });
  expect(stored[2]?.data).toMatchObject({ itemId: answer.id, item: answer });
  expect(stored[3]?.data).toMatchObject({ stopReason: 'completed', turn: { items: [answer] } });
});

it('shows each Item once created, then its changes, then once completed', async () => {
  const threadId = await newThread();
  const turnId = await runningTurn(threadId);
  const answer = text(threadId, turnId, 'He', 'in_progress');
  const call = toolCall(threadId, turnId);
  const step = (...items: unknown[]) =>
    recordTurn(as(CORE_CALLER), turnId, { items: items as Item[] });
  await step(answer, call);
  await step({ ...answer, text: 'Hello' }, { ...answer, text: 'Hello, you' });
  // Not an addition at the end, so the stream shows the new text itself.
  await step({ ...call, arguments: { page: 1 } }, { ...answer, text: 'Goodbye' });
  await step({ ...answer, text: 'Goodbye' });
  await step({ ...answer, text: 'Goodbye.', status: 'completed', completedAt: TIME });
  const instant = text(threadId, turnId, 'instant');
  const failed = {
    ...toolCall(threadId, turnId),
    status: 'failed',
    error: 'no',
    completedAt: TIME,
  };
  await step(instant, failed);
  await cancelTurnWithEffect(turnId, call);

  expect(await stream(turnId)).toEqual([
    ['turn.started'],
    ['item.created', answer.id, 'in_progress'],
    ['item.created', call.id, 'in_progress'],
    ['item.delta', answer.id, 'assistant-message', 'text-delta', { delta: 'llo' }],
    ['item.delta', answer.id, 'assistant-message', 'text-delta', { delta: ', you' }],
    [
      'item.delta',
      call.id,
      'tool-call',
      'snapshot-updated',
      { snapshot: { arguments: { page: 1 } } },
    ],
    [
      'item.delta',
      answer.id,
      'assistant-message',
      'snapshot-updated',
      { snapshot: { text: 'Goodbye' } },
    ],
    ['item.completed', answer.id, 'completed'],
    ['item.created', instant.id, 'completed'],
    ['item.completed', instant.id, 'completed'],
    ['item.created', failed.id, 'in_progress'],
    ['item.completed', failed.id, 'failed'],
    ['item.completed', call.id, 'failed'],
    ['turn.completed'],
  ]);
});

/** Stops a Turn whose effect never reports back. */
async function cancelTurnWithEffect(turnId: string, call: Item): Promise<void> {
  const stopping = await cancelTurn(as(MEMBER), turnId, { outcome: 'cancelled' });
  expect(stopping.status).toBe('running');
  await endTurn(as(CORE_CALLER), turnId, { outcome: 'cancelled' });
  const turn = await getTurn(as(MEMBER), turnId);
  expect(turn.items.find((stored) => stored.id === call.id)?.status).toBe('failed');
}

it('refuses an event from a caller, with everything else in the same write', async () => {
  const threadId = await newThread();
  const turnId = await runningTurn(threadId);
  const good = text(threadId, turnId, 'good');
  const before = await getTurnEvents(as(CORE_CALLER), turnId);
  const turn = await getTurn(as(CORE_CALLER), turnId);
  for (const data of [
    { type: 'item-created', item: good },
    { type: 'turn-updated', turn: { ...turn, items: [good] } },
    { type: 'item-delta', itemId: good.id, itemType: 'reasoning', deltaKind: 'text-delta' },
    { type: 'some-later-event' },
  ]) {
    const injected = { items: [good], events: [{ data }] };
    await expect(recordTurn(as(CORE_CALLER), turnId, injected)).rejects.toMatchObject({
      code: 'invalid_request',
    });
    await expect(
      endTurn(as(CORE_CALLER), turnId, { outcome: 'completed', ...injected } as never)
    ).rejects.toMatchObject({ code: 'invalid_request' });
  }
  await expect(
    endTurn(as(CORE_CALLER), turnId, { outcome: 'completed', stopReason: 'error' } as never)
  ).rejects.toMatchObject({ code: 'invalid_request' });
  await expect(
    recordTurn(as(CORE_CALLER), turnId, { facts: { terminalReason: 'done' } as never })
  ).rejects.toMatchObject({ code: 'invalid_request' });
  expect(await getTurn(as(CORE_CALLER), turnId)).toEqual(turn);
  expect(await getTurnEvents(as(CORE_CALLER), turnId)).toEqual(before);
});

it('says why a Turn stopped only as its stored end tells it', async () => {
  const reasonOf = async (ending: Parameters<typeof endTurn>[2]) => {
    const turnId = await runningTurn(await newThread());
    await endTurn(as(CORE_CALLER), turnId, ending);
    return (await getTurnEvents(as(CORE_CALLER), turnId)).at(-1)?.data;
  };
  const error = { code: 'worker_lost', message: 'The worker was lost.' };
  expect(await reasonOf({ outcome: 'failed', error })).toMatchObject({ stopReason: 'error' });
  expect(await reasonOf({ outcome: 'interrupted' })).toMatchObject({
    stopReason: 'aborted',
    turn: { status: 'interrupted' },
  });
  expect(await reasonOf({ outcome: 'completed', limit: 'budget_exhausted' })).toMatchObject({
    stopReason: 'budget_exhausted',
    turn: { status: 'completed' },
  });
  await expect(reasonOf({ outcome: 'failed', limit: 'length' })).rejects.toMatchObject({
    code: 'conflict',
  });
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
  // [C-T10]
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
  expect(stopping.status).toBe('running');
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
  const ended = await endTurn(as(CORE_CALLER), turnId, { outcome: 'completed' });
  const events = await getTurnEvents(as(CORE_CALLER), turnId);
  expect(await endTurn(as(CORE_CALLER), turnId, { outcome: 'completed' })).toEqual(ended);
  expect(await getTurnEvents(as(CORE_CALLER), turnId)).toEqual(events);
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
  const ending = { outcome: 'completed' as const, items: [answer] };
  const first = await endTurn(as(CORE_CALLER), turnId, ending);
  const stored = await getTurnEvents(as(MEMBER), turnId);
  expect(await endTurn(as(CORE_CALLER), turnId, ending)).toEqual(first);
  for (const changed of [
    { ...ending, items: [{ ...answer, text: 'changed' } as Item] },
    { ...ending, items: [answer, text(threadId, turnId, 'one more')] },
    { ...ending, limit: 'length' as const },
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
  await recordTurn(as(CORE_CALLER), turnId, { items: [draft] });
  const answer = { ...draft, text: 'draft', status: 'completed', completedAt: TIME } as Item;
  await endTurn(as(CORE_CALLER), turnId, { outcome: 'completed', items: [answer] });
  const stored = await getTurnEvents(as(MEMBER), turnId);
  for (const step of [{ items: [draft] }, { facts: { configVersion: 2 } }]) {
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
  const beforeRefused = await stream(turnId);
  await expect(
    recordTurn(as(CORE_CALLER), turnId, { items: [good, foreign] })
  ).rejects.toMatchObject({ code: 'conflict' });
  expect((await getTurn(as(MEMBER), turnId)).items).toEqual([]);
  expect(await stream(turnId)).toEqual(beforeRefused);
  // The good Item is stored and published first; the sealed one refuses the end and takes it back.
  await recordTurn(as(CORE_CALLER), turnId, { items: [good] });
  const before = await stream(turnId);
  await expect(
    endTurn(as(CORE_CALLER), turnId, {
      outcome: 'completed',
      items: [text(threadId, turnId, 'new'), { ...good, text: 'changed' } as Item],
    })
  ).rejects.toMatchObject({ code: 'conflict' });
  expect(await getTurn(as(MEMBER), turnId)).toMatchObject({ status: 'running', items: [good] });
  expect(await stream(turnId)).toEqual(before);
});

it('takes several revisions of an Item only when each one follows the stored one', async () => {
  const threadId = await newThread();
  const turnId = await runningTurn(threadId);
  const write = (items: Item[]) => recordTurn(as(CORE_CALLER), turnId, { items });
  const stored = async () => ({
    items: (await getTurn(as(CORE_CALLER), turnId)).items,
    events: (await getTurnEvents(as(CORE_CALLER), turnId)).length,
  });

  const draft = text(threadId, turnId, 'dra', 'in_progress');
  const done = { ...draft, text: 'draft', status: 'completed', completedAt: TIME } as Item;
  await write([draft]);
  const beforeSeal = await stored();
  await expect(write([done, draft])).rejects.toMatchObject({ code: 'conflict' });
  expect(await stored()).toEqual(beforeSeal);

  await write([draft, done]);
  const sealed = await stored();
  expect(sealed.items).toEqual([expect.objectContaining({ text: 'draft', status: 'completed' })]);
  const changed = { ...done, text: 'changed' } as Item;
  await expect(write([changed, done])).rejects.toMatchObject({ code: 'conflict' });
  expect(await stored()).toEqual(sealed);

  // The same revisions again are a repeat, so they add nothing.
  await recordTurn(as(CORE_CALLER), turnId, { items: [draft, done] });
  expect(await stored()).toEqual(sealed);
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
  // The request is in the stream too, though Gate and not the caller wrote it.
  expect((await stream(turnId)).map(([event]) => event)).toEqual([
    'turn.started',
    'item.created',
    'item.completed',
    'turn.completed',
  ]);
  expect(
    await getGate(fixture.dataRoot, target, requestId, {
      actorId: MEMBER.userId,
      actorAuthority: {
        isDeploymentAdministrator: false,
        policyPermits: true,
        policyVersionId: 'pol_v1',
      },
    })
  ).toMatchObject({
    state: 'ended',
    ending: 'invalidated',
    disposition: 'denied-not-executed',
  });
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
  expect((await getTurnEvents(scope, turn.id)).map(({ event }) => event)).toEqual([
    'turn.started',
    'item.created',
    'item.completed',
    'turn.completed',
  ]);
});
