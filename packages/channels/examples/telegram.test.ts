// openkit-test-platform: posix
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { imitateEndpoint } from '../test-support/programs/imitated-endpoint.js';
import { imitateTelegram } from '../test-support/programs/imitated-telegram.js';

const path = (name: string) => fileURLToPath(new URL(name, import.meta.url));
type Endpoint = Awaited<ReturnType<typeof imitateEndpoint>>;
type Telegram = Awaited<ReturnType<typeof imitateTelegram>>;

function run(endpoint: Endpoint, telegram: Telegram, ...options: string[]) {
  const child = spawn(
    process.execPath,
    [
      '--import',
      path('../test-support/programs/short-waits.mjs'),
      path('telegram.mjs'),
      ...options,
    ],
    {
      env: {
        OPENKIT_URL: endpoint.url,
        OPENKIT_KEY: endpoint.key,
        TELEGRAM_URL: telegram.url,
        TELEGRAM_TOKEN: telegram.token,
      },
    }
  );
  let output = '';
  child.stdout.on('data', (chunk) => {
    output += chunk;
  });
  child.stderr.on('data', (chunk) => {
    output += chunk;
  });
  const exit = once(child, 'close').then(([code]) => code as number | null);
  return {
    exit,
    output: () => output,
    stop: () => child.kill('SIGTERM'),
    async [Symbol.asyncDispose]() {
      child.kill('SIGKILL');
      await exit;
    },
  };
}

const isReady = ({ state }: { readonly state: string }) => state === 'ready';

describe('The example program', () => {
  it('carries messages both ways, ends in order, and logs neither a secret nor a text', async () => {
    await using telegram = await imitateTelegram();
    await using endpoint = await imitateEndpoint({
      receive: ({ place, text }) =>
        endpoint.offer(place, `You wrote: ${text}`, 'https://a.example/1'),
    });
    await using program = run(endpoint, telegram);
    expect(await endpoint.request('status')).toMatchObject({
      state: 'ready',
      account: { id: '100', name: 'Helper' },
    });

    telegram.write({ text: 'of a group', chat: { id: 1, type: 'group' } });
    telegram.write({ text: 'of a bot', from: { id: 2, is_bot: true } });
    telegram.write({ text: 'Private words 🌍', date: 1_800_000_000 - 100_000_000 });
    telegram.write({ caption: 'Under a picture' });
    telegram.write({ photo: [] });
    await endpoint.request('next', ({ after }) => after === 3);
    const messages = endpoint.requests.flatMap((r) => (r.method === 'message' ? [r.params] : []));
    expect(messages.map(({ id, text }) => [id, text])).toEqual([
      ['100/7000000007/12', 'Private words 🌍'],
      ['100/7000000007/13', 'Under a picture'],
      ['100/7000000007/14', ''],
    ]);
    expect(messages[0]).toMatchObject({
      place: '7000000007',
      sender: '300',
      time: '2023-11-14T22:13:20.000Z',
    });
    expect(telegram.sent[0]).toEqual({
      chat_id: '7000000007',
      text: 'You wrote: Private words 🌍\nhttps://a.example/1',
      link_preview_options: { is_disabled: true },
    });

    program.stop();
    expect(await program.exit).toBe(0);
    expect(endpoint.requests.at(-1)).toMatchObject({
      method: 'status',
      params: { state: 'stopped', after: 3, outcome: { result: 'sent', text: null } },
    });
    for (const secret of [endpoint.key, telegram.token, 'Private words', 'You wrote', '7000000007'])
      expect(program.output()).not.toContain(secret);
  });

  it('reports what is certain about each message and sends none twice', async () => {
    await using telegram = await imitateTelegram();
    await using endpoint = await imitateEndpoint();
    await using program = run(endpoint, telegram);
    await endpoint.request('status', isReady);
    const answers = [
      [{ status: 403 }, 'refused'],
      [{ status: 429 }, 'not-sent'],
      [{ status: 502 }, 'unknown'],
      [null, 'unknown'],
      // Only a positive answer that holds the message proves that it was sent.
      [{ status: 200, raw: '' }, 'unknown'],
      [{ status: 200, raw: '{"ok":true}' }, 'unknown'],
      [{ status: 400, raw: '<html>' }, 'unknown'],
      [{ status: 200, raw: '{"ok":false,"error_code":400}' }, 'refused'],
      [{ status: 200, body: { message_id: 900 } }, 'sent'],
    ] as const;
    for (const [index, [answer, result]] of answers.entries()) {
      telegram.answer = () => answer;
      endpoint.offer('7000000007', `message ${index}`);
      const { outcome } = await endpoint.request('next', ({ after }) => after === index + 1);
      expect(outcome?.result, `message ${index}`).toBe(result);
    }
    expect(telegram.sent.map(({ text }) => text)).toEqual(
      answers.map((_answer, index) => `message ${index}`)
    );
    // OpenKit shows no result of a send, so the program says it itself, without the text and the place.
    expect(program.output()).toContain('Telegram refused the message with code 403.');
    expect(program.output()).toContain('A send ended as unknown.');
    expect(program.output()).not.toMatch(/message \d|7000000007/u);
  });

  it('sends each number at most once, also when OpenKit names it again', async () => {
    await using telegram = await imitateTelegram();
    await using endpoint = await imitateEndpoint();
    telegram.answer = () => ({ status: 502 });
    const numbers = [1, 1, 5, 3];
    endpoint.fault = ({ method }) => {
      if (method !== 'next') return null;
      const number = numbers.shift();
      return number
        ? {
            result: {
              send: { number, place: '7000000007', text: `number ${number}`, link: null },
            },
          }
        : { error: { code: -32004, message: 'later', data: { retryAfterSeconds: 1 } } };
    };
    await using _program = run(endpoint, telegram);
    await endpoint.request('next', () => numbers.length === 0);
    await wait(200);
    expect(telegram.sent.map(({ text }) => text)).toEqual(['number 1', 'number 5']);
    const reports = endpoint.requests.flatMap((r) => (r.method === 'next' ? [r.params] : []));
    const unknown = { result: 'unknown', text: null };
    expect(reports.slice(0, 5).map(({ after, outcome }) => [after, outcome])).toEqual([
      [0, null],
      [1, unknown],
      [1, unknown],
      [5, unknown],
      [5, unknown],
    ]);
  });

  it('cuts a text only when the request would be too large', async () => {
    await using telegram = await imitateTelegram();
    await using endpoint = await imitateEndpoint();
    await using _program = run(endpoint, telegram);
    const fits = `${'a'.repeat(4001)}b`;
    telegram.write({ text: fits });
    telegram.write({ text: 'é'.repeat(40_000) });
    const second = await endpoint.request('message', ({ id }) => id === '100/7000000007/11');
    expect(second.text).toBe('é'.repeat(4001));
    expect((await endpoint.request('message')).text).toBe(fits);
  });

  it('repeats exactly the same request when its answer is lost', async () => {
    await using telegram = await imitateTelegram();
    await using endpoint = await imitateEndpoint();
    const faults = new Set(['initialize', 'status', 'message', 'next']);
    endpoint.fault = ({ method }) => (faults.delete(method) ? 'answer lost' : null);
    endpoint.offer('7000000007', 'only once');
    telegram.write({ text: 'Hello' });
    await using _program = run(endpoint, telegram);
    await endpoint.request('next', ({ after }) => after === 1);
    await endpoint.request('message');
    for (const method of ['initialize', 'status', 'message']) {
      const [first, second] = endpoint.requests.filter((request) => request.method === method);
      expect(second, method).toEqual(first);
    }
    expect(telegram.sent).toHaveLength(1);
  });

  it('waits for another copy, and takes over after its orderly end or at the word of the operator', async () => {
    await using telegram = await imitateTelegram();
    await using endpoint = await imitateEndpoint();
    await using first = run(endpoint, telegram);
    const { session } = await endpoint.request('status', isReady);
    await using second = run(endpoint, telegram);
    const waiting = await endpoint.request('initialize', (params) => params.session !== session);
    first.stop();
    expect(await first.exit).toBe(0);
    await endpoint.request('status', (params) => isReady(params) && params.session !== session);
    const starts = endpoint.requests.flatMap((r) => (r.method === 'initialize' ? [r.params] : []));
    expect(starts.at(-1)).toMatchObject({ session: waiting.session, replaces: session });

    await using _third = run(endpoint, telegram, '--take-over');
    // The second copy hears that it was replaced, and does not come back.
    expect(await second.exit).toBe(0);
    expect(second.output()).toContain('-32001');
  });

  it('brings a message again that was not confirmed when its session ended', async () => {
    await using telegram = await imitateTelegram();
    await using endpoint = await imitateEndpoint();
    await using _program = run(endpoint, telegram);
    const { session } = await endpoint.request('status', isReady);
    endpoint.fault = (request) => {
      if (request.method === 'message' && request.params.session === session) endpoint.end();
      return null;
    };
    telegram.write({ text: 'Hello' });
    const again = await endpoint.request('message', (params) => params.session !== session);
    expect(again).toMatchObject({ id: '100/7000000007/10', text: 'Hello' });
  });

  it.each([
    [{ code: -32005, message: 'id_conflict', data: { field: 'id' } }],
    [{ code: -32700, message: 'free words' }],
    [{ code: -32600, message: 'free words' }],
    [{ code: -32601, message: 'free words' }],
    [{ code: -32602, message: 'free words', data: { field: 'free words' } }],
  ])('confirms a message that OpenKit refuses with $code and goes on', async (error) => {
    await using telegram = await imitateTelegram();
    await using endpoint = await imitateEndpoint();
    endpoint.fault = (request) =>
      request.method === 'message' && request.params.text === 'first' ? { error } : null;
    await using program = run(endpoint, telegram);
    telegram.write({ text: 'first' });
    telegram.write({ text: 'second' });
    await endpoint.request('message', ({ text }) => text === 'second');
    expect(endpoint.requests.filter(({ method }) => method === 'message')).toHaveLength(2);
    expect(program.output()).toContain(String(error.code));
    expect(program.output()).not.toContain('free words');
  });

  it.each([
    ['the key has ended', { status: 401 }, 1],
    ['the version is unknown', { error: { code: -32003, message: 'version_not_supported' } }, 1],
    ['OpenKit is away', { status: 502 }, 2],
    ['OpenKit has a fault', { error: { code: -32603, message: 'Internal error' } }, 2],
    [
      'OpenKit says later',
      { error: { code: -32004, message: 'later', data: { retryAfterSeconds: 1 } } },
      2,
    ],
    ['the connection is off', { error: { code: -32006, message: 'connection_off' } }, 2],
  ])('does the right thing when %s', async (_name, fault, starts) => {
    await using telegram = await imitateTelegram();
    await using endpoint = await imitateEndpoint();
    let isFirst = true;
    endpoint.fault = () => {
      if (!isFirst) return null;
      isFirst = false;
      return fault;
    };
    await using program = run(endpoint, telegram);
    if (starts === 1) {
      expect(await program.exit).toBe(0);
      expect(program.output()).not.toContain('version_not');
    } else await endpoint.request('status', isReady);
    const sessions = endpoint.requests.flatMap((r) =>
      r.method === 'initialize' ? [r.params.session] : []
    );
    expect(sessions).toHaveLength(starts);
    // Only after "off" it is a new start. Everything else repeats the same request.
    const isOff = 'error' in fault && fault.error.code === -32006;
    expect(new Set(sessions).size).toBe(isOff ? 2 : 1);
  });

  it('reports a platform that is away, leaves messages in OpenKit, and goes on after it', async () => {
    await using telegram = await imitateTelegram();
    await using endpoint = await imitateEndpoint({ hold: 50 });
    telegram.status = 502;
    await using _program = run(endpoint, telegram);
    await endpoint.request('status', ({ state }) => state === 'problem');
    // A question from before the problem can still be open.
    await wait(200);
    endpoint.offer('7000000007', 'waits');
    await wait(200);
    expect(telegram.sent).toEqual([]);
    telegram.status = 200;
    await endpoint.request('status', (params) => isReady(params) && params.report === 3);
    await endpoint.request('next', ({ after }) => after === 1);
  });

  it.each(['receiving', 'sending'])(
    'ends in order when Telegram refuses the token while %s',
    async (way) => {
      await using telegram = await imitateTelegram();
      await using endpoint = await imitateEndpoint();
      if (way === 'receiving') telegram.status = 401;
      telegram.answer = () => ({ status: 401 });
      await using program = run(endpoint, telegram);
      await endpoint.request('status', isReady);
      if (way === 'sending') {
        endpoint.offer('7000000007', 'first');
        endpoint.offer('7000000007', 'second');
      }
      expect(await program.exit).toBe(0);
      const text = 'Telegram refused the token.';
      const isSending = way === 'sending';
      expect(telegram.sent).toHaveLength(isSending ? 1 : 0);
      const reports = endpoint.requests.flatMap((r) => (r.method === 'status' ? [r.params] : []));
      expect(reports.slice(1)).toMatchObject([
        { state: 'problem', text },
        isSending
          ? { state: 'stopped', after: 1, outcome: { result: 'not-sent', text } }
          : { state: 'stopped', after: 0, outcome: null },
      ]);
    }
  );
});
