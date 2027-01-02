import { createHash, randomBytes } from 'node:crypto';
import { createModels, fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TURN_OBSERVATION_LIMITS } from '../history/turn-observation-account.js';
import { CONTENT_PART_BYTES, OBSERVATION_ROW_BYTES } from '../history/turn-observation-records.js';
import {
  listTurnObservations,
  type ObservationIntake,
  recordObservationContent,
  recordTurnObservation,
} from '../history/turn-observations.js';
import { workspaceHistory } from '../history/work-history.js';
import { endTurn } from '../history/work-history-writes.js';
import { ModelCapture } from '../llm/model-capture.js';
import { PiAiGatewayClient } from '../llm/pi-ai-client.js';
import { LLMGatewayProviderDispatcher } from '../llm/provider-dispatcher.js';
import type { ResolvedLLMProviderConfig } from '../providers/llm-config.js';
import { startPrivateTurn } from '../test-support/running-turn.js';
import { shutdownAllCoreStorageClients } from './core-write-entry.js';
import { CORE_CALLER, EMPTY_CLOSED_THREADS, type StorageCaller } from './storage-caller.js';
import { createStorageFixture, type StorageFixture } from './test-support/storage-fixture.js';

const TIME = '2026-12-22T00:00:00.000Z';
const OWNER = {
  kind: 'user' as const,
  userId: 'usr_00000000-0000-7000-8000-000000000001',
  isDeploymentAdministrator: false,
  closed: EMPTY_CLOSED_THREADS,
};
const OTHER = { ...OWNER, userId: 'usr_00000000-0000-7000-8000-000000000002' };

let fixture: StorageFixture;
beforeEach(() => {
  fixture = createStorageFixture([OWNER.userId, OTHER.userId]);
});
afterEach(() => fixture.close());

/** Starts the storage worker again, so it knows only what is stored. */
async function restartStorage(): Promise<void> {
  const before = fixture;
  before.workspace.close();
  before.core.close();
  await shutdownAllCoreStorageClients();
  const workspace = new Database(before.workspace.name, { readonly: true });
  fixture = {
    ...before,
    workspace,
    close: async () => {
      workspace.close();
      await before.close();
    },
  };
}

const as = (caller: StorageCaller) =>
  workspaceHistory(fixture.dataRoot, fixture.workspaceId, caller);

type Given = Parameters<typeof recordTurnObservation>[2];
/** Records these observations in order, and answers what the last one was told. */
async function recordAll(
  scope: ReturnType<typeof as>,
  turnId: string,
  given: readonly Given[]
): Promise<ObservationIntake> {
  const told: ObservationIntake[] = [];
  // A Worker sends a few at a time. A whole Turn at once would wait longer than one write may wait.
  for (let next = 0; next < given.length; next += 64)
    told.push(
      ...(await Promise.all(
        given
          .slice(next, next + 64)
          .map((observation) => recordTurnObservation(scope, turnId, observation))
      ))
    );
  return told.at(-1)!;
}
const listed = async (turnId: string) =>
  (await listTurnObservations(as(OWNER), turnId))!.observations;

/** A running Turn in a private Thread, admitted with this capture setting. */
const runningTurn = (value: 'on' | 'off' | 'unknown' = 'on') =>
  startPrivateTurn(
    as(OWNER),
    OWNER.userId,
    value === 'unknown' ? undefined : { scope: 'server', value }
  );

const seen = (id: string, text = 'seen', obs: 'nanocore' | 'worker-shim' = 'nanocore') => ({
  id,
  type: 'runtime.observed',
  ts: TIME,
  obs,
  payload: { text },
});

const digest = (bytes: string | Buffer) =>
  `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

function captureContext(turn: { id: string; threadId: string }) {
  return {
    owner: {
      scope: 'workspace' as const,
      dataRoot: fixture.dataRoot,
      workspaceId: fixture.workspaceId,
    },
    threadId: turn.threadId,
    turnId: turn.id,
    corr: 'call-1',
  };
}

function capture(turn: { id: string; threadId: string }, secrets: string[] = []) {
  return new ModelCapture(captureContext(turn), secrets, 'provider-1');
}

const PROVIDER = {
  id: 'provider-1',
  displayName: 'Provider 1',
  adapterId: 'provider-1',
  apiKey: null,
  baseUrl: null,
  models: ['model-1'],
  requiresApiKey: false,
  gatewayCapabilities: { chatCompletions: 'native', responses: 'bridged' },
} as unknown as ResolvedLLMProviderConfig;

function fauxDispatcher(respond: () => ReturnType<typeof fauxAssistantMessage>) {
  const faux = fauxProvider({ provider: 'provider-1', models: [{ id: 'model-1' }] });
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses([respond]);
  return new LLMGatewayProviderDispatcher({ piAiClient: new PiAiGatewayClient({ models }) });
}

const REQUEST = { model: 'model-1', instructions: 'Be brief.', input: 'What is due?' };
const CHAT_REQUEST = {
  model: 'model-1',
  messages: [{ role: 'user' as const, content: 'What is due?' }],
};

async function stored(turnId: string) {
  return (await listed(turnId)).map(({ type, payload, body }) => ({
    type,
    event: payload.event,
    content: payload.content,
    text: body && 'representation' in body.reference ? body.reference.body : undefined,
  }));
}

it('keeps an observation once, in order, for those who may see the Turn', async () => {
  const { id } = await runningTurn();
  expect(await recordAll(as(CORE_CALLER), id, [seen('a'), seen('b')])).toBe('open');
  expect(await recordAll(as(CORE_CALLER), id, [seen('b'), seen('c')])).toBe('open');
  expect((await listed(id)).map(({ seq, id }) => [seq, id])).toEqual([
    [1, 'a'],
    [2, 'b'],
    [3, 'c'],
  ]);
  await expect(
    recordTurnObservation(as(CORE_CALLER), id, seen('a', 'something else'))
  ).rejects.toMatchObject({ code: 'conflict' });
  expect(await listed(id)).toHaveLength(3);

  expect(await listTurnObservations(as(OTHER), id)).toBeNull();
  await expect(recordAll(as(OWNER), id, [seen('e')])).rejects.toMatchObject({
    code: 'forbidden',
  });
});

/** What the Turn row says about the first observation that it had no room for. */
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
  const { units: rows } = TURN_OBSERVATION_LIMITS;
  const many = Array.from({ length: rows }, (_, n) => seen(`o${n}`));
  expect(await recordAll(core, id, many)).toBe('open');
  const { requiredFeatures: ofEachTurn } = await cutoffOf(id);
  expect(ofEachTurn).toEqual(['openkit.turn-knowledge.v1']);
  expect((await listTurnObservations(as(OWNER), id))!.truncation).toBeNull();
  expect(await recordAll(core, id, [many[0]!])).toBe('known');
  expect(await recordAll(core, id, [seen('crossing')])).toBe('full');
  const summary = {
    reason: 'row-count',
    omittedCount: 1,
    firstOmittedSequence: rows + 1,
    lastOmittedSequence: rows + 1,
    tail: 'unknown',
  };
  const requiredFeatures = [
    ...ofEachTurn,
    'openkit.work-observations.v1',
    'openkit.work-observations.truncation.v1',
  ];
  expect(await cutoffOf(id)).toEqual({ ...summary, requiredFeatures });
  expect((await listTurnObservations(as(OWNER), id))!.truncation).toEqual(summary);

  // The same input gets the same answer. Other content under that name is not the same input.
  expect(await recordAll(core, id, [seen('crossing')])).toBe('full');
  await expect(recordAll(core, id, [seen('crossing', 'something else')])).rejects.toMatchObject({
    code: 'conflict',
  });
  expect(await recordAll(core, id, [seen('late')])).toBe('full');
  expect(await recordAll(core, id, [many[1]!])).toBe('known');
  expect(await listed(id)).toHaveLength(rows);

  const ended = await endTurn(core, id, { outcome: 'completed' });
  expect(ended.status).toBe('completed');
  expect(await recordAll(core, id, [seen('crossing')])).toBe('full');
  expect(await recordAll(core, id, [seen('after')])).toBe('ended');
  expect(await cutoffOf(id)).toEqual({ ...summary, requiredFeatures });
}, 120_000);

/** What is stored for one Turn, as the database measures it. */
const storedOf = (turnId: string) =>
  fixture.workspace
    .prepare(
      `SELECT count(*) AS rows, coalesce(sum(octet_length(record_json)), 0) AS bytes,
         coalesce(max(octet_length(record_json) + coalesce(octet_length(content), 0)), 0) AS largest,
         sum(json_extract(record_json, '$.obs') = 'worker-shim') AS fromWorker
       FROM control_work_observations WHERE turn_id = ?`
    )
    .get(turnId) as Record<'rows' | 'bytes' | 'largest' | 'fromWorker', number>;

/** An observation without a body whose stored record has exactly this size. */
function sized(turnId: string, seq: number, bytes: number) {
  const empty = JSON.stringify({ ...seen(`o${seq}`, ''), v: 1, seq, turnId });
  return seen(`o${seq}`, 'x'.repeat(bytes - Buffer.byteLength(empty)));
}

it('keeps records to the last byte of their limit, and each one in its own bound', async () => {
  const core = as(CORE_CALLER);
  const { metadata } = TURN_OBSERVATION_LIMITS;
  const full = metadata / OBSERVATION_ROW_BYTES;
  const { id: equal } = await runningTurn();
  const whole = Array.from({ length: full }, (_, n) => sized(equal, n + 1, OBSERVATION_ROW_BYTES));
  expect(await recordAll(core, equal, whole)).toBe('open');
  expect(storedOf(equal)).toMatchObject({ rows: full, bytes: metadata });

  const { id: over } = await runningTurn();
  const most = Array.from({ length: full - 1 }, (_, n) =>
    sized(over, n + 1, OBSERVATION_ROW_BYTES)
  );
  const half = OBSERVATION_ROW_BYTES / 2;
  expect(await recordAll(core, over, [...most, sized(over, full, half)])).toBe('open');
  expect(await recordAll(core, over, [sized(over, full + 1, half + 1)])).toBe('full');
  expect(await cutoffOf(over)).toMatchObject({ reason: 'metadata-bytes' });
  expect(storedOf(over).bytes).toBe(metadata - half);

  // A record that is larger than one row can be is not kept, and says so.
  const wide = await runningTurn();
  expect(await recordAll(core, wide.id, [seen('wide', 'x'.repeat(66_000))])).toBe('full');
  expect(await cutoffOf(wide.id)).toMatchObject({ reason: 'metadata-bytes', omittedCount: 1 });
});

it('keeps the largest part of a Worker, and a body that fills its row, in rows of that bound', async () => {
  const core = as(CORE_CALLER);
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
  await recordAll(core, turn.id, [
    { ...seen('native'), payload: { content } },
    { ...seen('answer'), body },
  ]);
  let byteOffset = 0;
  for (const [index, bytes] of parts.entries()) {
    const part = { observationId: 'native', index, byteOffset, data: bytes.toString('base64') };
    for (const told of ['open', 'known'])
      expect(await recordObservationContent(core, turn.id, part)).toBe(told);
    byteOffset += bytes.byteLength;
  }
  expect(storedOf(turn.id).largest).toBeLessThanOrEqual(OBSERVATION_ROW_BYTES);
  const rows = await listed(turn.id);
  expect(rows.at(-1)).toMatchObject({ id: 'native/content/end', type: 'capture.published' });
  let end = 0;
  const kept = rows
    .filter(({ type }) => type === 'capture.content')
    .map(({ payload, content }) => {
      const bytes = Buffer.from(content!, 'base64');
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
  let seenBeforeProvider: { type: string; event: unknown; content: unknown; text: unknown }[] = [];
  const dispatcher = fauxDispatcher(() => {
    const rows = fixture.workspace
      .prepare(
        'SELECT record_json FROM control_work_observations WHERE turn_id = ? ORDER BY sequence'
      )
      .all(turn.id) as { record_json: string }[];
    seenBeforeProvider = rows.map(({ record_json }) => {
      const rec = JSON.parse(record_json) as {
        type: string;
        payload: { event?: unknown; content?: unknown };
        body?: { reference?: { body?: string } };
      };
      return {
        type: rec.type,
        event: rec.payload.event,
        content: rec.payload.content,
        text: rec.body?.reference?.body,
      };
    });
    return fauxAssistantMessage('On Friday.');
  });
  const response = await dispatcher.createChatCompletion(PROVIDER, CHAT_REQUEST, {
    capture: captureContext(turn),
  });
  expect(response.choices[0]?.message.content).toBe('On Friday.');
  expect(seenBeforeProvider).toEqual([
    {
      type: 'model.observed',
      event: 'request',
      content: { state: 'kept' },
      text: JSON.stringify(CHAT_REQUEST),
    },
  ]);
  const kept = await stored(turn.id);
  expect(kept).toHaveLength(2);
  expect(kept[0]).toEqual(seenBeforeProvider[0]);
  expect(kept[1]).toMatchObject({
    type: 'model.observed',
    event: 'done',
    content: { state: 'kept' },
  });
  expect(JSON.parse(kept[1]!.text!).content).toEqual([{ type: 'text', text: 'On Friday.' }]);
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
  const ended = await runningTurn();
  await endTurn(as(CORE_CALLER), ended.id, { outcome: 'interrupted' });
  let providerReached = false;
  const blocked = fauxDispatcher(() => {
    providerReached = true;
    return fauxAssistantMessage('Should not run.');
  });
  await expect(
    blocked.createChatCompletion(PROVIDER, CHAT_REQUEST, { capture: captureContext(ended) })
  ).rejects.toMatchObject({
    name: 'ModelCaptureError',
    code: 'model_capture_unavailable',
  });
  expect(providerReached).toBe(false);

  const live = await runningTurn();
  const afterEnd = fauxDispatcher(() => fauxAssistantMessage('Finished after end.'));
  const endedResult = await afterEnd.createChatCompletion(PROVIDER, CHAT_REQUEST, {
    capture: captureContext(live),
    transport: {
      onProviderHandoff: async () => {
        await endTurn(as(CORE_CALLER), live.id, { outcome: 'interrupted' });
      },
    },
  });
  expect(endedResult.choices[0]?.message.content).toBe('Finished after end.');

  const closed = await runningTurn();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  try {
    const afterClose = fauxDispatcher(() => fauxAssistantMessage('Finished without storage.'));
    const closedResult = await afterClose.createChatCompletion(PROVIDER, CHAT_REQUEST, {
      capture: captureContext(closed),
      transport: {
        onProviderHandoff: async () => {
          await fixture.close();
        },
      },
    });
    expect(closedResult.choices[0]?.message.content).toBe('Finished without storage.');
  } finally {
    warn.mockRestore();
    fixture = createStorageFixture([OWNER.userId, OTHER.userId]);
  }
});

/** An observation of a Worker that announces content, and the parts of that content. */
function announcing(id: string, parts: readonly string[], totalParts = parts.length) {
  const bytes = Buffer.from(parts.join(''));
  const content = { bytes: bytes.byteLength, sha256: digest(bytes), chunkCount: totalParts };
  return {
    observation: { ...seen(id, '', 'worker-shim'), payload: { content } },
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
  (await listed(turnId)).map(({ id, type, payload, body, content }) => ({
    id,
    type,
    reason: payload.reason,
    hasBody: body !== undefined || content !== undefined,
  }));

it('publishes announced content once, when all of it came in order and is what was announced', async () => {
  const { id } = await runningTurn();
  const native = announcing('native', ['The whole', ' content.']);
  const core = as(CORE_CALLER);
  expect(await recordAll(core, id, [native.observation])).toBe('open');
  const record = (part: ReturnType<typeof native.part>) => recordObservationContent(core, id, part);

  await expect(record(native.part(1))).rejects.toMatchObject({ code: 'conflict' });
  await expect(record(native.part(0, { byteOffset: 1 }))).rejects.toMatchObject({
    code: 'conflict',
  });
  expect(await record(native.part(0))).toBe('open');
  // The Worker sends a part again when it lost the answer.
  expect(await record(native.part(0))).toBe('known');
  for (const wrong of [
    native.part(0, { data: 'Something' }),
    native.part(1, { data: ' contents' }),
    native.part(1, { byteOffset: 8 }),
  ])
    await expect(record(wrong)).rejects.toMatchObject({ code: 'conflict' });
  // Until all of it is here and proved, a reader learns which parts came and nothing of what they say.
  const partial = await listed(id);
  expect(partial.map(({ id }) => id)).toEqual(['native', 'native/content/0']);
  expect(partial[1]!.payload).toEqual({ index: 0, byteOffset: 0, bytes: 9 });
  expect(partial[1]).not.toHaveProperty('content');
  expect(await record(native.part(1))).toBe('open');
  await expect(record({ ...native.part(1), index: 2 })).rejects.toMatchObject({ code: 'conflict' });
  await expect(recordObservationContent(as(OWNER), id, native.part(1))).rejects.toMatchObject({
    code: 'forbidden',
  });

  await endTurn(core, id, { outcome: 'completed' });
  // What is kept is answered like the first time, also after the end.
  expect(await record(native.part(1))).toBe('known');
  expect(await recordAll(core, id, [native.observation])).toBe('known');
  expect(await rowsOf(id)).toMatchObject([
    { id: 'native' },
    { id: 'native/content/0', hasBody: true },
    { id: 'native/content/1', hasBody: true },
    { id: 'native/content/end', type: 'capture.published' },
  ]);
});

/** Gives a Turn this many more observations, as they would be stored, with these additional members. */
function fillWith(turnId: string, count: number, additional: object = {}): void {
  const { rows } = storedOf(turnId);
  const insert = fixture.workspace.prepare(
    'INSERT INTO control_work_observations (turn_id, sequence, id, schema_version, record_json) VALUES (?, ?, ?, 1, ?)'
  );
  fixture.workspace.transaction(() => {
    for (let seq = rows + 1; seq <= rows + count; seq += 1) {
      const record = { ...seen(`o${seq}`), v: 1, seq, turnId, ...additional };
      insert.run(turnId, seq, record.id, JSON.stringify(record));
    }
  })();
}

it('counts what is stored of a record, also a member that this version does not know', async () => {
  const { id } = await runningTurn();
  const { metadata } = TURN_OBSERVATION_LIMITS;
  const rows = metadata / OBSERVATION_ROW_BYTES;
  fillWith(id, rows, { later: 'x'.repeat(OBSERVATION_ROW_BYTES - 400) });
  const left = metadata - storedOf(id).bytes;
  const row = { ...seen('next', ''), v: 1, seq: rows + 1, turnId: id };
  const text = 'x'.repeat(left - Buffer.byteLength(JSON.stringify(row)));
  expect(await recordAll(as(CORE_CALLER), id, [seen('next', `${text}x`)])).toBe('full');
  expect(storedOf(id)).toMatchObject({ rows, bytes: metadata - left });

  const { id: equal } = await runningTurn();
  fillWith(equal, rows, { later: 'x'.repeat(OBSERVATION_ROW_BYTES - 400) });
  expect(await recordAll(as(CORE_CALLER), equal, [seen('next', text)])).toBe('open');
  expect(storedOf(equal).bytes).toBe(metadata);
});

it('takes the room for all of the content when it is announced, or for none of it', async () => {
  const { id } = await runningTurn();
  const core = as(CORE_CALLER);
  // Two parts of a Worker take seven units: four rows, and a receipt for each thing that it sends.
  const { units } = TURN_OBSERVATION_LIMITS;
  fillWith(id, units - 7);
  const fits = announcing('fits', ['one', 'two']);
  const late = announcing('late', ['one', 'two']);
  expect(await recordAll(core, id, [fits.observation])).toBe('open');
  expect(await recordAll(core, id, [late.observation])).toBe('full');
  const changed = announcing('late', ['one', 'other']);
  await expect(recordAll(core, id, [changed.observation])).rejects.toMatchObject({
    code: 'conflict',
  });
  // Another observer has filled the Turn, and what was let in still arrives in full.
  for (const index of [0, 1])
    expect(await recordObservationContent(core, id, fits.part(index))).toBe('open');
  expect(await recordObservationContent(core, id, fits.part(1))).toBe('known');
  expect(await recordObservationContent(core, id, late.part(0))).toBe('full');
  expect(await recordAll(core, id, [fits.observation])).toBe('known');
  const { rows, fromWorker } = storedOf(id);
  expect(rows + fromWorker).toBe(units);
  expect((await rowsOf(id)).slice(-4).map(({ id }) => id)).toEqual([
    'fits',
    'fits/content/0',
    'fits/content/1',
    'fits/content/end',
  ]);
  expect(await cutoffOf(id)).toMatchObject({
    reason: 'row-count',
    firstOmittedSequence: units - 5,
    omittedCount: 1,
  });

  const tight = await runningTurn();
  fillWith(tight.id, units - 6);
  expect(await recordAll(core, tight.id, [fits.observation])).toBe('full');
  expect(storedOf(tight.id).rows).toBe(units - 6);
});

it('has the exact room for announced content, whatever comes between and after a restart', async () => {
  const core = as(CORE_CALLER);
  const { metadata } = TURN_OBSERVATION_LIMITS;
  /** Fills a Turn around content of a Worker. The last observation before its parts has this text. */
  const fill = async (length: number) => {
    const { id } = await runningTurn();
    const native = announcing('native', ['one', 'two', 'three']);
    await recordAll(core, id, [
      native.observation,
      ...Array.from({ length: 128 }, (_, n) => seen(`o${n}`, 'x'.repeat(65_000))),
    ]);
    await restartStorage();
    const last = await recordAll(core, id, [seen('last', 'x'.repeat(length))]);
    for (const index of [0, 1, 2])
      expect(await recordObservationContent(core, id, native.part(index))).toBe('open');
    expect((await rowsOf(id)).at(-1)).toMatchObject({ type: 'capture.published' });
    return { id, last, bytes: storedOf(id).bytes };
  };
  const { bytes, last } = await fill(1);
  expect(last).toBe('open');
  const left = metadata - bytes + 1;
  expect(await fill(left)).toMatchObject({ last: 'open', bytes: metadata });
  const { id } = await fill(left + 1);
  expect(await cutoffOf(id)).toMatchObject({ reason: 'metadata-bytes' });
});

// Turn collection cutoff. Each part repeats the timestamp of its announcement.
it('keeps a 64-byte timestamp intact and omits a 65-byte announcement before its parts', async () => {
  const core = as(CORE_CALLER);
  const { observation } = announcing('native', ['one']);
  const time = (bytes: number) => `${'2026-12-22T00:00:00.'.padEnd(bytes - 1, '0')}Z`;
  const kept = await runningTurn();
  expect(await recordAll(core, kept.id, [{ ...observation, ts: time(64) }])).toBe('open');
  expect(await listed(kept.id)).toMatchObject([{ ts: time(64) }]);

  const omitted = await runningTurn();
  expect(await recordAll(core, omitted.id, [{ ...observation, ts: time(65) }])).toBe('full');
  expect(await cutoffOf(omitted.id)).toMatchObject({
    reason: 'unresolved-call-bytes',
    firstOmittedSequence: 1,
  });
  expect(await rowsOf(omitted.id)).toEqual([]);
});

it('fits content to the last unit and byte, and gives back the room of what never comes', async () => {
  const core = as(CORE_CALLER);
  const { units, bodies } = TURN_OBSERVATION_LIMITS;
  // One observation of Core, its parts and its end are the whole Turn.
  const announce = (bytes: number, chunkCount: number) => ({
    ...seen('native'),
    payload: { content: { bytes, chunkCount, sha256: digest('any') } },
  });
  const whole = await runningTurn();
  expect(await recordAll(core, whole.id, [announce(bodies, units - 2)])).toBe('open');
  expect(await recordAll(core, whole.id, [seen('one more')])).toBe('full');
  for (const [given, reason] of [
    [announce(bodies, units - 1), 'row-count'],
    [announce(bodies, bodies), 'row-count'],
    [announce(bodies + 1, units - 2), 'body-bytes'],
    // The time of an observation is in the row of each of its parts, too.
    [
      { ...announce(9, 1), ts: `2026-12-22T00:00:00.${'0'.repeat(4_000)}Z` },
      'unresolved-call-bytes',
    ],
  ] as const) {
    const turn = await runningTurn();
    expect(await recordAll(core, turn.id, [given])).toBe('full');
    // [C-G6]
    expect(await cutoffOf(turn.id)).toMatchObject({ reason, firstOmittedSequence: 1 });
    expect(await rowsOf(turn.id)).toEqual([]);
  }

  // The parts that a Worker does not send take no room. Those that Core refuses still get receipts.
  for (const endedBy of ['Worker', 'Core']) {
    const turn = await runningTurn();
    const native = announcing('native', ['one', 'two', 'three']);
    await recordAll(core, turn.id, [native.observation]);
    await recordObservationContent(core, turn.id, native.part(0));
    if (endedBy === 'Core')
      await recordObservationContent(core, turn.id, native.part(1, { data: null }));
    else
      await recordAll(core, turn.id, [
        {
          ...seen('missing', '', 'worker-shim'),
          parent: 'native',
          payload: {
            content: { state: 'unavailable', reason: 'truncated', expectedObservationId: 'native' },
          },
        },
      ]);
    fillWith(turn.id, units - 8);
    expect(await recordAll(core, turn.id, [seen('the last')])).toBe('open');
    expect(await recordAll(core, turn.id, [seen('one more')])).toBe('full');
  }
});

it('keeps what the last observation can still say about calls without an answer', async () => {
  // legacy:docs/specs/20260921-work_data_retention_format.md, Turn Collection Cutoff
  const core = as(CORE_CALLER);
  const asked = (corr: string) => ({
    ...seen(`${corr}:request`),
    type: 'model.observed',
    corr,
    payload: { direction: 'request' },
  });
  const answered = (corr: string) => ({
    ...asked(corr),
    id: `${corr}:response`,
    parent: `${corr}:request`,
    payload: { direction: 'response', event: 'done' },
  });
  /** Names for this many calls, whose list takes exactly this many bytes. */
  const calls = (count: number, bytes: number) => {
    const names = Array.from({ length: count }, (_, n) => String(n).padStart(4, '0'));
    const list = names.map((corr) => ({ corr, type: 'model.observed', name: null, ts: TIME }));
    let left = bytes - Buffer.byteLength(JSON.stringify(list));
    return names.map((name) => {
      const more = Math.min(left, 400);
      left -= more;
      return name + 'x'.repeat(more);
    });
  };
  for (const [bytes, intake] of [
    [TURN_OBSERVATION_LIMITS.calls, 'open'],
    [TURN_OBSERVATION_LIMITS.calls + 1, 'full'],
  ] as const) {
    const { id } = await runningTurn();
    const names = calls(200, bytes);
    expect(await recordAll(core, id, names.slice(0, -1).map(asked))).toBe('open');
    expect(await recordAll(core, id, [asked(names.at(-1)!)])).toBe(intake);
    if (intake === 'full')
      expect(await cutoffOf(id)).toMatchObject({
        reason: 'unresolved-call-bytes',
        firstOmittedSequence: 200,
      });
  }
  // An answer gives the room of its call back.
  const { id } = await runningTurn();
  const names = calls(200, TURN_OBSERVATION_LIMITS.calls);
  await recordAll(core, id, names.map(asked));
  expect(await recordAll(core, id, [answered(names[0]!), asked(`y${names[0]!.slice(1)}`)])).toBe(
    'open'
  );
  expect(await recordAll(core, id, [asked('z')])).toBe('full');
});

it('refuses content that its own announcement rules out, before it keeps any of it', async () => {
  const { id } = await runningTurn();
  const core = as(CORE_CALLER);
  const announce = (name: string, content: object) =>
    recordAll(core, id, [{ ...seen(name), payload: { content } }]);
  const sha256 = `sha256:${'0'.repeat(64)}`;
  for (const [name, content] of Object.entries({
    'empty with another digest': { bytes: 0, chunkCount: 0, sha256 },
    'bytes without a part': { bytes: 1, chunkCount: 0, sha256 },
    'an empty part': { bytes: 1, chunkCount: 2, sha256 },
    'a part that is too large': { bytes: CONTENT_PART_BYTES + 1, chunkCount: 1, sha256 },
  }))
    await expect(announce(name, content)).rejects.toMatchObject({ code: 'conflict' });
  await expect(
    recordAll(core, id, [{ ...seen('own'), type: 'capture.published' }])
  ).rejects.toMatchObject({ code: 'invalid_request' });
  expect(await rowsOf(id)).toEqual([]);

  const native = announcing('native', ['a', 'b']);
  await recordAll(core, id, [native.observation]);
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
  await recordAll(
    core,
    id,
    announced.map(({ observation }) => observation)
  );
  for (const { part } of announced.slice(0, 3))
    expect(await recordObservationContent(core, id, part(0))).toBe('open');
  // The second part holds a credential, so the first one can hold the beginning of it.
  expect(await recordObservationContent(core, id, secret!.part(1, { data: null }))).toBe('open');
  expect(await recordObservationContent(core, id, secret!.part(2))).toBe('known');
  const content = { state: 'unavailable', reason: 'truncated' };
  const report = (expectedObservationId: string) => ({
    ...seen(`missing-${expectedObservationId}`),
    parent: expectedObservationId,
    payload: { content: { ...content, expectedObservationId } },
  });
  expect(await recordAll(core, id, [report('refused')])).toBe('open');
  await expect(recordAll(core, id, [report('nobody')])).rejects.toMatchObject({
    code: 'conflict',
  });
  await endTurn(core, id, { outcome: 'interrupted' });
  expect(await recordObservationContent(core, id, cut!.part(1))).toBe('ended');

  // The proof of a part stays when its bytes are gone, so a repeat is known and a change is refused.
  expect(await recordObservationContent(core, id, secret!.part(0))).toBe('known');
  await expect(
    recordObservationContent(core, id, secret!.part(0, { data: 'two' }))
  ).rejects.toMatchObject({ code: 'conflict' });

  const rows = await rowsOf(id);
  expect(rows.some(({ hasBody }) => hasBody)).toBe(false);
  expect(
    fixture.workspace
      .prepare('SELECT count(*) AS kept FROM control_work_observations WHERE content IS NOT NULL')
      .get()
  ).toEqual({ kept: 0 });
  const endings = rows.filter(({ id }) => id.endsWith('/end'));
  expect(Object.fromEntries(endings.map(({ id, type, reason }) => [id, reason ?? type]))).toEqual({
    'empty/content/end': 'capture.published',
    'secret/content/end': 'credential-excluded',
    'refused/content/end': 'truncated',
    'cut/content/end': 'capture-failed',
  });
});
