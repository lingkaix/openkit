import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { parseProgramRequest } from './program-request.js';

const now = Date.parse('2026-12-25T11:00:00Z');
const frame = (value: unknown) => Buffer.from(JSON.stringify(value));
const call = { jsonrpc: '2.0', id: 1, method: 'message' };
const session = randomUUID();
const params = {
  session,
  id: 'app/chat/1',
  place: 'chat',
  sender: 'person',
  text: 'hello',
  time: new Date(now).toISOString(),
};

it('checks frame bytes, encoding, envelope, method and arguments before session authority', () => {
  const invalid = Buffer.from([0xff]);
  expect(parseProgramRequest(invalid, now)).toMatchObject({ id: null, error: { code: -32700 } });
  for (const value of [[call], null, { ...call, id: null }, { method: 'next', jsonrpc: '2.0' }]) {
    expect(parseProgramRequest(frame(value), now)).toMatchObject({
      id: null,
      error: { code: -32600 },
    });
  }
  expect(parseProgramRequest(frame({ ...call, method: 'login' }), now)).toMatchObject({
    id: 1,
    error: { code: -32601 },
  });
  const message = frame({ ...call, params: { ...params, text: '🌍'.repeat(4001) } });
  const exact = Buffer.concat([message, Buffer.alloc(65536 - message.length, 32)]);
  expect(parseProgramRequest(exact, now)).toMatchObject({ method: 'message' });
  expect(parseProgramRequest(Buffer.concat([exact, Buffer.from(' ')]), now)).toMatchObject({
    error: { code: -32600 },
  });
});

it('does not reject old input before the receipt lookup and refuses a time over five minutes ahead', () => {
  for (const offset of [-365 * 24 * 60 * 60_000, 300_000, 300_001]) {
    const message = { ...call, params: { ...params, time: new Date(now + offset).toISOString() } };
    expect(parseProgramRequest(frame(message), now)).toMatchObject(
      offset <= 300_000 ? message : { id: 1, error: { code: -32602, data: { field: 'time' } } }
    );
  }
});

it('names the offending field, including inside an orderly stop', () => {
  const stop = {
    session,
    report: 1,
    state: 'stopped',
    after: 1,
    outcome: { result: 'sent', text: null },
  };
  for (const [field, method, input] of [
    ['extra', 'message', { ...params, extra: true }],
    ['place', 'message', { ...params, place: 't'.repeat(257) }],
    ['result', 'status', { ...stop, outcome: { result: 'unclear', text: null } }],
    ['outcome', 'status', { ...stop, outcome: null }],
    ['state', 'status', { session, report: 1, state: { toString: 1 } }],
    ['resend', 'next', { session, after: 2, outcome: { ...stop.outcome, resend: true } }],
    [
      'id',
      'status',
      { session, report: 1, state: 'ready', account: { name: 'bot', id: 't'.repeat(257) } },
    ],
  ] as const) {
    expect(parseProgramRequest(frame({ ...call, method, params: input }), now)).toMatchObject({
      id: 1,
      error: { code: -32602, data: { field } },
    });
  }
});

it('refuses malformed parameters before reporting an unsupported protocol version', () => {
  const start = { ...call, method: 'initialize' };
  const input = {
    session,
    replaces: null,
    protocolVersion: 2,
    program: { name: 'bridge', version: '1' },
    capabilities: { input: true, textLimit: 160 },
  };
  expect(
    parseProgramRequest(frame({ ...start, params: { ...input, other: true } }), now)
  ).toMatchObject({ error: { code: -32602, data: { field: 'other' } } });
  expect(parseProgramRequest(frame({ ...start, params: input }), now)).toMatchObject({
    error: { code: -32003, data: { supported: [1] } },
  });
});
