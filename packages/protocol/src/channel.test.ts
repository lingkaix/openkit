import { readFileSync } from 'node:fs';

import { Ajv2020 } from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';
import {
  CHANNEL_FRAME_BYTES,
  CHANNEL_TEXT_LIMIT,
  ChannelRequestSchema,
  ChannelResponseSchema,
  ChannelResultSchemas,
} from './channel.js';

const examples: Record<
  'requests' | 'responses' | 'invalidRequests' | 'invalidResponses',
  unknown[]
> = JSON.parse(readFileSync(new URL('../conformance/channel-v1.json', import.meta.url), 'utf8'));

function validator(direction: 'request' | 'response') {
  const file = new URL(
    `../generated/json-schema/channel-${direction}-v1.schema.json`,
    import.meta.url
  );
  // UUID and timestamp constraints are also emitted as patterns.
  return new Ajv2020({ strict: false, validateFormats: false }).compile(
    JSON.parse(readFileSync(file, 'utf8'))
  );
}

const request = validator('request');
const response = validator('response');

function accepts(input: unknown, expected: boolean) {
  expect(ChannelRequestSchema.safeParse(input).success).toBe(expected);
  expect(request(input)).toBe(expected);
}

const session = '0d60c12a-ed2f-478d-922d-71360b48dea4';
const envelope = { jsonrpc: '2.0', id: 3 };
const next = { ...envelope, method: 'next', params: { session, after: 0, outcome: null } };
const message = {
  ...envelope,
  method: 'message',
  params: {
    session,
    id: 'app/chat/1',
    place: 'chat',
    sender: 'peer',
    text: 'Hello',
    time: '2026-12-25T13:00:00Z',
  },
};

describe('A-EVO-48: Channel protocol version 1', () => {
  it('accepts the published exchanges and rejects the counterexamples in both readers', () => {
    for (const value of examples.requests) accepts(value, true);
    for (const value of examples.invalidRequests) accepts(value, false);
    for (const value of examples.responses) {
      expect(ChannelResponseSchema.parse(value)).toEqual(value);
      expect(response(value)).toBe(true);
    }
    for (const value of examples.invalidResponses) {
      expect(ChannelResponseSchema.safeParse(value).success).toBe(false);
      expect(response(value)).toBe(false);
    }
  });

  it('correlates each successful reply with its method and never returns a direct reply to message', () => {
    for (const [index, input] of examples.requests.entries()) {
      const call = ChannelRequestSchema.parse(input);
      const reply = ChannelResponseSchema.parse(examples.responses[index]);
      expect(reply.id).toBe(call.id);
      if (!('result' in reply)) throw new Error('Expected a successful exchange');
      expect(ChannelResultSchemas[call.method].parse(reply.result)).toEqual(reply.result);
    }
    expect(ChannelResultSchemas.message.safeParse({ send: null }).success).toBe(false);
    expect(ChannelResultSchemas.next.safeParse({}).success).toBe(false);
    for (const textLimit of [159, 160, 4000, 4001]) {
      const value = {
        ...envelope,
        result: {
          protocolVersion: 1,
          capabilities: { input: true, textLimit },
          settings: {},
          secrets: {},
        },
      };
      const valid = textLimit >= 160 && textLimit <= 4000;
      expect(ChannelResponseSchema.safeParse(value).success).toBe(valid);
      expect(response(value)).toBe(valid);
    }
  });

  it('reports a null replacement target when no session exists after history loss', () => {
    const reply = {
      ...envelope,
      error: {
        code: -32002,
        message: 'session_exists',
        data: { session: null, active: false },
      },
    };
    expect(ChannelResponseSchema.parse(reply)).toEqual(reply);
    expect(response(reply)).toBe(true);
  });

  it('takes one call with a correlation ID, not a notification, batch or private method', () => {
    accepts({ jsonrpc: '2.0', method: 'next', params: next.params }, false);
    for (const id of [null, 2.5, false, '🌍'.repeat(65)]) accepts({ ...next, id }, false);
    accepts({ ...next, id: '🌍'.repeat(64) }, true);
    accepts([next], false);
    accepts({ ...next, method: 'login' }, false);
    accepts({ ...next, params: { ...next.params, session: 'not-a-uuid' } }, false);
  });

  it('counts code points, admits overlong work for a refusal, and requires a UTC instant', () => {
    expect(CHANNEL_FRAME_BYTES).toBe(65_536);
    expect(CHANNEL_TEXT_LIMIT).toBe(4000);
    for (const field of ['id', 'place', 'sender']) {
      for (const length of [256, 257]) {
        accepts(
          { ...message, params: { ...message.params, [field]: '🌍'.repeat(length) } },
          length === 256
        );
      }
    }
    for (const length of [4000, 4001]) {
      accepts({ ...message, params: { ...message.params, text: '🌍'.repeat(length) } }, true);
    }
    for (const time of ['2026-12-25T13:00Z', '2026-12-25T13:00:00+00:00', '2026-02-29T13:00:00Z']) {
      accepts({ ...message, params: { ...message.params, time } }, false);
    }
  });

  it('A-EVO-13: only program, account and capabilities ignore unknown request fields', () => {
    const program = { name: 'p'.repeat(101), version: 'v'.repeat(101) };
    const capabilities = { input: false, textLimit: 160 };
    const params = { session, replaces: null, program, protocolVersion: 1, capabilities };
    const start = { ...envelope, method: 'initialize', params };
    const extra = {
      ...start,
      params: {
        ...params,
        program: { ...program, more: 1 },
        capabilities: { ...capabilities, more: 2 },
      },
    };
    accepts(extra, true);
    expect(ChannelRequestSchema.parse(extra)).toEqual(start);
    accepts(
      { ...start, params: { ...params, capabilities: { ...capabilities, textLimit: 5000 } } },
      true
    );
    accepts({ ...start, params: { ...params, more: true } }, false);
    accepts({ ...start, more: true }, false);
    const ready = { ...envelope, method: 'status' };
    const report = { session, state: 'ready', report: 1 };
    const account = { id: 'b'.repeat(256), name: 'n'.repeat(101) };
    accepts({ ...ready, params: { ...report, account: { ...account, more: true } } }, true);
    accepts(
      { ...ready, params: { ...report, account: { ...account, id: 'b'.repeat(257) } } },
      false
    );
    accepts({ ...ready, params: { ...report, account, report: 0 } }, false);
    accepts({ ...ready, params: { ...report, account, report: 2 ** 53 } }, false);
    accepts(
      { ...ready, params: { session, state: 'problem', report: 1, text: 't'.repeat(501) } },
      true
    );
  });

  it('requires the same final result on a poll and an orderly stop', () => {
    for (const call of [
      next,
      { ...envelope, method: 'status', params: { session, report: 1, state: 'stopped' } },
    ]) {
      const check = (after: number, outcome: unknown, valid: boolean) =>
        accepts({ ...call, params: { ...call.params, after, outcome } }, valid);
      check(0, null, true);
      check(1, null, false);
      check(0, { result: 'sent', text: null }, false);
      for (const result of ['sent', 'not-sent', 'refused', 'unknown']) {
        check(Number.MAX_SAFE_INTEGER, { result, text: 't'.repeat(501) }, true);
      }
      check(2 ** 53, { result: 'sent', text: null }, false);
      check(1, { result: 'maybe', text: null }, false);
      check(1, { result: 'sent' }, false);
      check(1, { result: 'sent', text: null, resend: true }, false);
    }
  });
});
