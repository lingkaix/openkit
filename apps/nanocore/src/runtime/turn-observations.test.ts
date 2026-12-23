import { createHash } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ModelCapture, ModelCaptureError } from '../llm/model-capture.js';
import { CORE_CALLER, type StorageCaller } from '../storage/storage-caller.js';
import { createStorageFixture, type StorageFixture } from '../test-support/storage-fixture.js';
import {
  listTurnObservations,
  recordObservationContent,
  recordTurnObservations,
  TURN_OBSERVATION_LIMITS,
} from './turn-observations.js';
import { workspaceHistory } from './work-history.js';
import { createThread, createTurn, endTurn } from './work-history-writes.js';

const TIME = '2026-12-22T00:00:00.000Z';
const OWNER = {
  kind: 'user' as const,
  userId: 'usr_00000000-0000-7000-8000-000000000001',
  isDeploymentAdministrator: false,
};
const OTHER = { ...OWNER, userId: 'usr_00000000-0000-7000-8000-000000000002' };

let fixture: StorageFixture;
beforeEach(() => {
  fixture = createStorageFixture([OWNER.userId, OTHER.userId]);
});
afterEach(() => fixture.close());

const as = (caller: StorageCaller) =>
  workspaceHistory(fixture.dataRoot, fixture.workspaceId, caller);

/** A running Turn in a private Thread, admitted with this capture setting. */
async function runningTurn(value: 'on' | 'off' | 'unknown' = 'on') {
  const owner = { kind: 'workspace' as const, workspaceId: fixture.workspaceId };
  const thread = await createThread(as(OWNER), {
    id: allocateEntityId('th'),
    owner,
    name: 'A Thread',
    preview: 'A Thread',
    status: 'active',
    entryPath: 'conversation',
    visibility: 'private',
    privateOwnerUserId: OWNER.userId,
    createdAt: TIME,
    updatedAt: TIME,
  } as never);
  const turn = await createTurn(as(OWNER), {
    turn: {
      id: allocateEntityId('tu'),
      owner,
      threadId: thread.id,
      triggerActor: { kind: 'user', id: OWNER.userId },
      error: null,
      configVersion: null,
      startedAt: null,
      completedAt: null,
      durationMs: null,
    },
    preview: 'Do it',
    start: true,
    ...(value === 'unknown' ? {} : { captureCoverage: { scope: 'server', value } }),
  });
  return turn;
}

const seen = (id: string, text = 'seen') => ({
  id,
  type: 'runtime.observed',
  ts: TIME,
  obs: 'worker-shim' as const,
  payload: { text },
});

function capture(turn: { id: string; threadId: string }, secrets: string[] = []) {
  return new ModelCapture(
    {
      owner: { scope: 'workspace', dataRoot: fixture.dataRoot, workspaceId: fixture.workspaceId },
      threadId: turn.threadId,
      turnId: turn.id,
      corr: 'call-1',
    },
    secrets,
    'provider-1'
  );
}

const REQUEST = { model: 'model-1', instructions: 'Be brief.', input: 'What is due?' };
const answer = (text: string) => ({
  type: 'done',
  message: { type: 'message', content: [{ type: 'text', text }] },
});

async function stored(turnId: string) {
  return (await listTurnObservations(as(OWNER), turnId))!.map(({ type, payload, body }) => ({
    type,
    event: payload.event,
    content: payload.content,
    text: body && 'representation' in body.reference ? body.reference.body : undefined,
  }));
}

it('keeps an observation once, in order, for those who may see the Turn', async () => {
  const { id } = await runningTurn();
  expect(await recordTurnObservations(as(CORE_CALLER), id, [seen('a'), seen('b')])).toBe('open');
  expect(await recordTurnObservations(as(CORE_CALLER), id, [seen('b'), seen('c')])).toBe('open');
  expect((await listTurnObservations(as(OWNER), id))?.map(({ seq, id }) => [seq, id])).toEqual([
    [1, 'a'],
    [2, 'b'],
    [3, 'c'],
  ]);
  await expect(
    recordTurnObservations(as(CORE_CALLER), id, [seen('d'), seen('a', 'something else')])
  ).rejects.toMatchObject({ code: 'conflict' });
  expect(await listTurnObservations(as(OWNER), id)).toHaveLength(3);

  expect(await listTurnObservations(as(OTHER), id)).toBeNull();
  await expect(recordTurnObservations(as(OWNER), id, [seen('e')])).rejects.toMatchObject({
    code: 'forbidden',
  });
});

it('says once that a Turn is full, keeps what it had, and lets the Turn go on', async () => {
  const { id } = await runningTurn();
  const many = Array.from({ length: TURN_OBSERVATION_LIMITS.rows + 5 }, (_, n) => seen(`o${n}`));
  expect(await recordTurnObservations(as(CORE_CALLER), id, many)).toBe('full');
  expect(await recordTurnObservations(as(CORE_CALLER), id, [seen('late')])).toBe('full');
  const kept = (await listTurnObservations(as(OWNER), id))!;
  expect(kept).toHaveLength(TURN_OBSERVATION_LIMITS.rows);
  expect(kept.at(-1)).toMatchObject({
    type: 'capture.unavailable',
    payload: { reason: 'truncated' },
  });
  const ended = await endTurn(as(CORE_CALLER), id, { outcome: 'completed' });
  expect(ended.status).toBe('completed');
  expect(await recordTurnObservations(as(CORE_CALLER), id, [seen('after')])).toBe('ended');
});

it('keeps the request before the provider is asked, and the response when it ends', async () => {
  const turn = await runningTurn();
  const call = capture(turn);
  await call.request(REQUEST);
  expect(await stored(turn.id)).toEqual([
    {
      type: 'model.observed',
      event: 'request',
      content: { state: 'kept' },
      text: JSON.stringify(REQUEST),
    },
  ]);
  await call.event({ type: 'text_delta', contentIndex: 0, delta: 'On Fri' });
  await call.event(answer('On Friday.'));
  expect((await stored(turn.id)).at(-1)).toEqual({
    type: 'model.observed',
    event: 'done',
    content: { state: 'kept' },
    text: JSON.stringify(answer('On Friday.').message),
  });
});

it('keeps what arrived of a response that broke off', async () => {
  const turn = await runningTurn();
  const call = capture(turn);
  await call.request(REQUEST);
  await call.event({ type: 'text_delta', contentIndex: 0, delta: 'On ' });
  await call.event({ type: 'text_delta', contentIndex: 0, delta: 'Fri' });
  await call.event({ type: 'interrupted' });
  const last = (await stored(turn.id)).at(-1);
  expect(last).toMatchObject({ event: 'interrupted', content: { state: 'kept' } });
  expect(JSON.parse(last!.text!).content).toEqual([{ type: 'text', text: 'On Fri' }]);
});

it('keeps what was received when the provider ends with an error that leaves it out', async () => {
  // A-STO-92, A-STO-94
  const turn = await runningTurn();
  const call = capture(turn);
  await call.request(REQUEST);
  await call.event({ type: 'text_delta', contentIndex: 0, delta: 'On Fri' });
  await call.event({ type: 'error', message: { type: 'message', content: [] } });
  const last = (await stored(turn.id)).at(-1);
  expect(last).toMatchObject({ event: 'error', content: { state: 'kept' } });
  expect(JSON.parse(last!.text!).content).toEqual([{ type: 'text', text: 'On Fri' }]);

  const next = capture(turn);
  await next.request(REQUEST);
  await next.event({ type: 'text_delta', contentIndex: 0, delta: 'On Fri' });
  await next.event({ type: 'error', message: { content: [{ type: 'text', text: 'On Friday' }] } });
  const whole = JSON.parse((await stored(turn.id)).at(-1)!.text!);
  expect(whole.content).toEqual([{ type: 'text', text: 'On Friday' }]);
});

it('adds every received part that the last message does not hold in full', async () => {
  // A-STO-92, A-STO-94
  const turn = await runningTurn();
  const contentAfter = async (events: readonly object[], content: readonly object[]) => {
    const call = capture(turn);
    await call.request(REQUEST);
    for (const event of events) await call.event(event as never);
    await call.event({ type: 'error', message: { content } });
    const last = (await stored(turn.id)).at(-1);
    expect(last).toMatchObject({ event: 'error', content: { state: 'kept' } });
    return JSON.parse(last!.text!).content;
  };
  const call = { id: 'call_1', name: 'read', arguments: {} };
  const broken = { type: 'toolcall_delta', contentIndex: 1, delta: '{"path":"/no' };
  expect(await contentAfter([broken], [{ type: 'toolCall', ...call }])).toEqual([
    { type: 'toolCall', ...call },
    { type: 'toolCall', partialArguments: '{"path":"/no' },
  ]);
  const whole = { ...broken, delta: '{"path":"/notes"}' };
  const finished = { ...call, arguments: { path: '/notes' } };
  expect(await contentAfter([whole], [{ type: 'toolCall', ...finished }])).toEqual([
    { type: 'toolCall', ...finished },
  ]);
  const end = { type: 'toolcall_end', contentIndex: 1, toolCall: finished };
  expect(await contentAfter([whole, end], [])).toEqual([{ type: 'toolCall', ...finished }]);
  const text = { type: 'text_end', contentIndex: 0, content: 'On Friday' };
  expect(await contentAfter([text], [])).toEqual([{ type: 'text', text: 'On Friday' }]);
  // Two parts with the same text need two parts that show it.
  const again = { ...text, contentIndex: 2 };
  expect(await contentAfter([text, again], [{ type: 'text', text: 'On Friday' }])).toHaveLength(2);
});

it('keeps the public id and phase of a finished text when the response breaks off', async () => {
  // A-STO-92, A-STO-94
  const turn = await runningTurn();
  const named = { text: 'On Friday', id: 'msg_1', phase: 'commentary' };
  const contentAfter = async (ending: { readonly type: string }) => {
    const call = capture(turn);
    await call.request(REQUEST);
    await call.event({ type: 'text_delta', contentIndex: 0, delta: 'On Friday' });
    const { text, ...identity } = named;
    await call.event({ type: 'text_end', contentIndex: 0, content: text, ...identity });
    await call.event(ending);
    return JSON.parse((await stored(turn.id)).at(-1)!.text!).content;
  };
  const kept = { type: 'text', ...named };
  expect(await contentAfter({ type: 'interrupted' })).toEqual([kept]);
  // A last message that shows the same part does not repeat it; one that lacks its name does.
  const error = (content: object) => ({ type: 'error', message: { content: [content] } });
  expect(await contentAfter(error(kept))).toEqual([kept]);
  const bare = { type: 'text', text: 'On Friday' };
  expect(await contentAfter(error(bare))).toEqual([bare, kept]);
});

it('says that the capture setting is not known when the Turn does not have one', async () => {
  // A-STO-92
  const turn = await runningTurn('unknown');
  await capture(turn).request(REQUEST);
  expect((await stored(turn.id))[0]).toMatchObject({
    content: { state: 'unavailable', reason: 'setting-unknown' },
    text: undefined,
  });
});

it('keeps no content when capture is off, and never a credential', async () => {
  const off = await runningTurn('off');
  await capture(off).request(REQUEST);
  const quiet = (await stored(off.id))[0];
  expect(quiet).toMatchObject({ content: { state: 'off' }, text: undefined });

  const turn = await runningTurn();
  const call = capture(turn, ['provider-credential-value']);
  await call.request(REQUEST);
  await call.event({ type: 'text_delta', contentIndex: 0, delta: 'It is provider-cred' });
  await call.event({ type: 'text_delta', contentIndex: 0, delta: 'ential-value' });
  await call.event({ type: 'failed' });
  expect((await stored(turn.id)).at(-1)).toMatchObject({
    event: 'failed',
    content: { state: 'unavailable', reason: 'credential-excluded' },
    text: undefined,
  });
  expect(JSON.stringify(await listTurnObservations(as(OWNER), turn.id))).not.toContain(
    'provider-credential-value'
  );
});

it('asks no provider for a Turn that has ended, and fails no work over a lost response', async () => {
  const turn = await runningTurn();
  const call = capture(turn);
  await call.request(REQUEST);
  await endTurn(as(CORE_CALLER), turn.id, { outcome: 'interrupted' });
  await expect(call.event(answer('Too late.'))).resolves.toBeUndefined();
  await expect(capture(turn).request(REQUEST)).rejects.toBeInstanceOf(ModelCaptureError);

  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  await fixture.close();
  await expect(call.event(answer('Nowhere to go.'))).resolves.toBeUndefined();
  warn.mockRestore();
  fixture = createStorageFixture([OWNER.userId, OTHER.userId]);
});

it('takes announced content in order, once, and only when it is what was announced', async () => {
  const { id } = await runningTurn();
  const bytes = Buffer.from('The whole content.');
  const announced = {
    ...seen('native'),
    payload: {
      content: {
        bytes: bytes.byteLength,
        sha256: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
        chunkCount: 2,
      },
    },
  };
  await recordTurnObservations(as(CORE_CALLER), id, [announced]);
  const part = (index: number, data: Buffer | null) => ({
    observationId: 'native',
    index,
    byteOffset: index * 9,
    data: data && data.toString('base64'),
  });
  const record = (index: number, data: Buffer | null) =>
    recordObservationContent(as(CORE_CALLER), id, part(index, data));
  const [first, second] = [bytes.subarray(0, 9), bytes.subarray(9)];

  await expect(record(1, second)).rejects.toMatchObject({ code: 'conflict' });
  expect(await record(0, first)).toBe('open');
  // The Worker sends a part again when it lost the answer.
  expect(await record(0, first)).toBe('open');
  await expect(record(0, second)).rejects.toMatchObject({ code: 'conflict' });
  await expect(record(1, Buffer.from('something'))).rejects.toMatchObject({ code: 'conflict' });
  expect(await record(1, second)).toBe('open');
  await expect(record(2, second)).rejects.toMatchObject({ code: 'conflict' });
  await expect(recordObservationContent(as(OWNER), id, part(1, second))).rejects.toMatchObject({
    code: 'forbidden',
  });
  expect((await listTurnObservations(as(OWNER), id))?.map(({ id }) => id)).toEqual([
    'native',
    'native/content/0',
    'native/content/1',
  ]);

  await endTurn(as(CORE_CALLER), id, { outcome: 'completed' });
  expect(await record(1, second)).toBe('ended');
});
