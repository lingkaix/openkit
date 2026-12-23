import { createHash, randomBytes } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ModelCapture, ModelCaptureError } from '../llm/model-capture.js';
import { CORE_CALLER, type StorageCaller } from '../storage/storage-caller.js';
import { createStorageFixture, type StorageFixture } from '../test-support/storage-fixture.js';
import {
  CONTENT_PART_BYTES,
  OBSERVATION_ROW_BYTES,
  TURN_OBSERVATION_LIMITS,
} from './turn-observation-records.js';
import {
  listTurnObservations,
  recordObservationContent,
  recordTurnObservations,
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

const digest = (bytes: string | Buffer) =>
  `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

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

/** What the Turn says about observations that it had no room for, read after a restart of storage. */
async function cutoffOf(turnId: string) {
  const row = fixture.workspace
    .prepare('SELECT record_json AS json FROM control_turns WHERE id = ?')
    .get(turnId) as { readonly json: string };
  const { observationCutoff, requiredFeatures } = JSON.parse(row.json);
  return { ...observationCutoff?.summary, requiredFeatures };
}

it('fills a Turn to the last observation, says what crossed, and lets the Turn go on', async () => {
  const { id } = await runningTurn();
  const core = as(CORE_CALLER);
  const { rows } = TURN_OBSERVATION_LIMITS;
  const many = Array.from({ length: rows }, (_, n) => seen(`o${n}`));
  expect(await recordTurnObservations(core, id, many)).toBe('open');
  expect((await cutoffOf(id)).requiredFeatures).toBeUndefined();
  const crossing = [many[0]!, seen('crossing'), seen('next'), seen('next')];
  expect(await recordTurnObservations(core, id, crossing)).toBe('full');
  const cutoff = {
    reason: 'row-count',
    omittedCount: 2,
    firstOmittedSequence: rows + 1,
    lastOmittedSequence: rows + 2,
    tail: 'unknown',
    requiredFeatures: ['openkit.work-observations.v1', 'openkit.work-observations.truncation.v1'],
  };
  expect(await cutoffOf(id)).toEqual(cutoff);

  // The same input gets the same answer. Other content under that name is not the same input.
  expect(await recordTurnObservations(core, id, [seen('crossing')])).toBe('full');
  await expect(
    recordTurnObservations(core, id, [seen('crossing', 'something else')])
  ).rejects.toMatchObject({ code: 'conflict' });
  expect(await recordTurnObservations(core, id, [seen('late')])).toBe('full');
  expect(await recordTurnObservations(core, id, [many[1]!])).toBe('open');
  expect(await listTurnObservations(as(OWNER), id)).toHaveLength(rows);

  const ended = await endTurn(core, id, { outcome: 'completed' });
  expect(ended.status).toBe('completed');
  expect(await recordTurnObservations(core, id, [seen('crossing')])).toBe('full');
  expect(await recordTurnObservations(core, id, [seen('after')])).toBe('ended');
  expect(await cutoffOf(id)).toEqual(cutoff);
});

it('counts stored records without their bodies, and keeps each record in its bound', async () => {
  const { id } = await runningTurn();
  const core = as(CORE_CALLER);
  const large = Array.from({ length: 2_200 }, (_, n) => seen(`o${n}`, 'é'.repeat(2_000)));
  expect(await recordTurnObservations(core, id, large)).toBe('full');
  expect(await cutoffOf(id)).toMatchObject({ reason: 'metadata-bytes' });
  const sizes = () =>
    fixture.workspace
      .prepare(
        `SELECT turn_id, sum(octet_length(record_json)) AS total, max(octet_length(record_json)) AS largest
         FROM control_work_observations WHERE turn_id = ? GROUP BY turn_id`
      )
      .get(id) as { readonly total: number; readonly largest: number };
  expect(sizes().total).toBeLessThanOrEqual(TURN_OBSERVATION_LIMITS.metadata);
  expect(sizes().total).toBeGreaterThan(TURN_OBSERVATION_LIMITS.metadata - sizes().largest);

  // A record that is larger than one row can be is not kept, and says so.
  const wide = await runningTurn();
  expect(await recordTurnObservations(core, wide.id, [seen('wide', 'x'.repeat(66_000))])).toBe(
    'full'
  );
  expect(await cutoffOf(wide.id)).toMatchObject({ reason: 'metadata-bytes', omittedCount: 1 });

  // The largest part of a Worker, and a body that fills its row, stay whole in rows of that bound.
  const turn = await runningTurn();
  const parts = [
    randomBytes(CONTENT_PART_BYTES),
    randomBytes(CONTENT_PART_BYTES),
    Buffer.from('z'),
  ];
  const whole = Buffer.concat(parts);
  const content = { bytes: whole.byteLength, sha256: digest(whole), chunkCount: parts.length };
  const body = '"'.repeat(60_000);
  await recordTurnObservations(core, turn.id, [
    { ...seen('native'), payload: { content } },
    { ...seen('answer'), body },
  ]);
  let byteOffset = 0;
  for (const [index, bytes] of parts.entries()) {
    const part = { observationId: 'native', index, byteOffset, data: bytes.toString('base64') };
    for (const _ of ['first', 'again'])
      expect(await recordObservationContent(core, turn.id, part)).toBe('open');
    byteOffset += bytes.byteLength;
  }
  const { largest } = fixture.workspace
    .prepare(
      'SELECT max(octet_length(record_json)) AS largest FROM control_work_observations WHERE turn_id = ?'
    )
    .get(turn.id) as { readonly largest: number };
  expect(largest).toBeLessThanOrEqual(OBSERVATION_ROW_BYTES);
  const rows = (await listTurnObservations(as(OWNER), turn.id))!;
  expect(rows.at(-1)).toMatchObject({ id: 'native/content/end', type: 'capture.published' });
  let end = 0;
  const kept = rows
    .filter(({ type }) => type === 'capture.content')
    .map(({ payload, body }) => {
      const bytes = Buffer.from((body!.reference as { body: string }).body, 'base64');
      expect(payload.byteOffset).toBe(end);
      end += bytes.byteLength;
      return bytes;
    });
  expect(Buffer.concat(kept).equals(whole)).toBe(true);
  // This body is short enough, but not once it is written into a record. So it is a file.
  const answer = rows.find(({ id }) => id === 'answer')!.body!;
  expect(answer).toMatchObject({ byteLength: 60_000, reference: { contentDigest: digest(body) } });
  expect(answer.reference).not.toHaveProperty('representation');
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

/** An observation that announces content, and the parts of that content. */
function announcing(id: string, parts: readonly string[], totalParts = parts.length) {
  const bytes = Buffer.from(parts.join(''));
  const content = { bytes: bytes.byteLength, sha256: digest(bytes), chunkCount: totalParts };
  return {
    observation: { ...seen(id), payload: { content } },
    part: (index: number, change: { data?: string | null; byteOffset?: number } = {}) => {
      const data = change.data === undefined ? parts[index]! : change.data;
      const start = Buffer.byteLength(parts.slice(0, index).join(''));
      return {
        observationId: id,
        index,
        byteOffset: change.byteOffset ?? start,
        data: data === null ? null : Buffer.from(data).toString('base64'),
      };
    },
  };
}
const rowsOf = async (turnId: string) =>
  (await listTurnObservations(as(OWNER), turnId))!.map(({ id, type, payload, body }) => ({
    id,
    type,
    reason: payload.reason,
    hasBody: body !== undefined,
  }));

it('publishes announced content once, when all of it came in order and is what was announced', async () => {
  const { id } = await runningTurn();
  const native = announcing('native', ['The whole', ' content.']);
  const core = as(CORE_CALLER);
  expect(await recordTurnObservations(core, id, [native.observation])).toBe('open');
  const record = (part: ReturnType<typeof native.part>) => recordObservationContent(core, id, part);

  await expect(record(native.part(1))).rejects.toMatchObject({ code: 'conflict' });
  await expect(record(native.part(0, { byteOffset: 1 }))).rejects.toMatchObject({
    code: 'conflict',
  });
  expect(await record(native.part(0))).toBe('open');
  // The Worker sends a part again when it lost the answer.
  expect(await record(native.part(0))).toBe('open');
  for (const wrong of [
    native.part(0, { data: 'Something' }),
    native.part(1, { data: ' contents' }),
    native.part(1, { byteOffset: 8 }),
  ])
    await expect(record(wrong)).rejects.toMatchObject({ code: 'conflict' });
  expect((await rowsOf(id)).map(({ id }) => id)).toEqual(['native', 'native/content/0']);
  expect(await record(native.part(1))).toBe('open');
  await expect(record({ ...native.part(1), index: 2 })).rejects.toMatchObject({ code: 'conflict' });
  await expect(recordObservationContent(as(OWNER), id, native.part(1))).rejects.toMatchObject({
    code: 'forbidden',
  });

  await endTurn(core, id, { outcome: 'completed' });
  // What is kept is answered like the first time, also after the end.
  expect(await record(native.part(1))).toBe('open');
  expect(await recordTurnObservations(core, id, [native.observation])).toBe('open');
  expect(await rowsOf(id)).toMatchObject([
    { id: 'native' },
    { id: 'native/content/0', hasBody: true },
    { id: 'native/content/1', hasBody: true },
    { id: 'native/content/end', type: 'capture.published' },
  ]);
});

it('takes the room for all of the content when it is announced, or for none of it', async () => {
  const { id } = await runningTurn();
  const core = as(CORE_CALLER);
  // The last observation that fits needs four rows.
  const { rows: limit } = TURN_OBSERVATION_LIMITS;
  const many = Array.from({ length: limit - 4 }, (_, n) => seen(`o${n}`));
  const fits = announcing('fits', ['one', 'two']);
  const late = announcing('late', ['one', 'two']);
  expect(await recordTurnObservations(core, id, [...many, fits.observation])).toBe('open');
  expect(await recordTurnObservations(core, id, [late.observation])).toBe('full');
  const changed = announcing('late', ['one', 'other']);
  await expect(recordTurnObservations(core, id, [changed.observation])).rejects.toMatchObject({
    code: 'conflict',
  });
  // Another observer has filled the Turn, and what was let in still arrives in full.
  for (const index of [0, 1, 1])
    expect(await recordObservationContent(core, id, fits.part(index))).toBe('open');
  expect(await recordObservationContent(core, id, late.part(0))).toBe('full');
  expect(await recordTurnObservations(core, id, [fits.observation])).toBe('open');
  const rows = await rowsOf(id);
  expect(rows).toHaveLength(limit);
  expect(rows.slice(-4).map(({ id }) => id)).toEqual([
    'fits',
    'fits/content/0',
    'fits/content/1',
    'fits/content/end',
  ]);
  expect(await cutoffOf(id)).toMatchObject({
    reason: 'row-count',
    firstOmittedSequence: limit - 2,
    omittedCount: 1,
  });

  // A part of the largest size takes two rows. Its announcement takes the room for both.
  const large = announcing('large', ['x'.repeat(CONTENT_PART_BYTES)]);
  for (const [before, intake] of [
    [limit - 4, 'open'],
    [limit - 3, 'full'],
  ] as const) {
    const turn = await runningTurn();
    const small = Array.from({ length: before }, (_, n) => seen(`o${n}`));
    expect(await recordTurnObservations(core, turn.id, [...small, large.observation])).toBe(intake);
    expect(await recordObservationContent(core, turn.id, large.part(0))).toBe(intake);
    expect(await rowsOf(turn.id)).toHaveLength(intake === 'open' ? limit : before);
  }

  const other = await runningTurn();
  const huge = announcing('huge', ['x']);
  huge.observation.payload.content.bytes = TURN_OBSERVATION_LIMITS.bodies + 1;
  huge.observation.payload.content.chunkCount = 1_366;
  expect(await recordTurnObservations(core, other.id, [huge.observation])).toBe('full');
  expect(await rowsOf(other.id)).toEqual([]);
  expect(await cutoffOf(other.id)).toMatchObject({ reason: 'body-bytes', firstOmittedSequence: 1 });
});

it('refuses content that its own announcement rules out, before it keeps any of it', async () => {
  const { id } = await runningTurn();
  const core = as(CORE_CALLER);
  const announce = (name: string, content: object) =>
    recordTurnObservations(core, id, [{ ...seen(name), payload: { content } }]);
  const sha256 = `sha256:${'0'.repeat(64)}`;
  for (const [name, content] of Object.entries({
    'empty with another digest': { bytes: 0, chunkCount: 0, sha256 },
    'bytes without a part': { bytes: 1, chunkCount: 0, sha256 },
    'an empty part': { bytes: 1, chunkCount: 2, sha256 },
    'a part that is too large': { bytes: CONTENT_PART_BYTES + 1, chunkCount: 1, sha256 },
  }))
    await expect(announce(name, content)).rejects.toMatchObject({ code: 'conflict' });
  await expect(
    recordTurnObservations(core, id, [{ ...seen('own'), type: 'capture.published' }])
  ).rejects.toMatchObject({ code: 'invalid_request' });
  expect(await rowsOf(id)).toEqual([]);

  const native = announcing('native', ['a', 'b']);
  await recordTurnObservations(core, id, [native.observation]);
  for (const data of ['ab', 'abcde'])
    await expect(
      recordObservationContent(core, id, native.part(0, { data }))
    ).rejects.toMatchObject({ code: 'conflict' });
  expect((await rowsOf(id)).map(({ id }) => id)).toEqual(['native']);
});

it('says why announced content is missing, and keeps nothing of it', async () => {
  const { id } = await runningTurn();
  const core = as(CORE_CALLER);
  const [secret, refused, cut, empty] = ['secret', 'refused', 'cut', 'empty'].map((name) =>
    announcing(name, name === 'empty' ? [] : ['one', 'two', 'three'])
  );
  const announced = [secret!, refused!, cut!, empty!];
  await recordTurnObservations(
    core,
    id,
    announced.map(({ observation }) => observation)
  );
  for (const { part } of announced.slice(0, 3))
    expect(await recordObservationContent(core, id, part(0))).toBe('open');
  // The second part holds a credential, so the first one can hold the beginning of it.
  expect(await recordObservationContent(core, id, secret!.part(1, { data: null }))).toBe('open');
  expect(await recordObservationContent(core, id, secret!.part(2))).toBe('open');
  const content = { state: 'unavailable', reason: 'truncated' };
  const report = (expectedObservationId: string) => ({
    ...seen(`missing-${expectedObservationId}`),
    parent: expectedObservationId,
    payload: { content: { ...content, expectedObservationId } },
  });
  expect(await recordTurnObservations(core, id, [report('refused')])).toBe('open');
  await expect(recordTurnObservations(core, id, [report('nobody')])).rejects.toMatchObject({
    code: 'conflict',
  });
  await endTurn(core, id, { outcome: 'interrupted' });
  expect(await recordObservationContent(core, id, cut!.part(1))).toBe('ended');

  const rows = await rowsOf(id);
  expect(rows.some(({ hasBody }) => hasBody)).toBe(false);
  const endings = rows.filter(({ id }) => id.endsWith('/end'));
  expect(Object.fromEntries(endings.map(({ id, type, reason }) => [id, reason ?? type]))).toEqual({
    'empty/content/end': 'capture.published',
    'secret/content/end': 'credential-excluded',
    'refused/content/end': 'truncated',
    'cut/content/end': 'capture-failed',
  });
});
