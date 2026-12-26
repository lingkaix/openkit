// openkit-test-platform: posix
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { expect, it } from 'vitest';
import {
  type GatewayConnection,
  imitateDiscord,
} from '../../test-support/programs/imitated-discord.js';
import { runProgram } from '../../test-support/programs/run-program.js';
import { bundleProgram, PROGRAM_ADDRESSES } from './bundle.js';

type Discord = Awaited<ReturnType<typeof imitateDiscord>>;
type Run = ReturnType<typeof runProgram>;

/** Put before a program: its reminder comes after a tenth of a second and not after a minute. */
const SHORT_REMINDER =
  'const every = setInterval; globalThis.setInterval = (act, time) => every(act, time / 600);\n';

async function start(discord: Discord, gateway = new URL(discord.gateway).origin, before = '') {
  const file = join(await mkdtemp(join(tmpdir(), 'channel-program-')), 'discord.mjs');
  await bundleProgram('discord', file, {
    DISCORD_API: discord.api,
    DISCORD_GATEWAY: gateway,
  });
  if (before) await writeFile(file, before + (await readFile(file, 'utf8')));
  return runProgram(file, { token: 'invented-token' });
}

/** The last reports of a program that waits for a person: the reason, and then its orderly end. */
const endedFor = (text: string, after = 0, outcome: object | null = null) => [
  { method: 'status', params: { state: 'problem', text } },
  { method: 'status', params: { state: 'stopped', after, outcome } },
];

/** OpenKit does not answer the reports of a problem until the returned function is called. */
function holdProblems(run: Run) {
  const held = Promise.withResolvers<undefined>();
  run.answers.status = ({ state }) => (state === 'problem' ? held.promise : undefined);
  return () => held.resolve(undefined);
}

const count = (run: Run, method: string, state?: string) =>
  run.requests.filter((one) => one.method === method && one.params.state === state).length;

/** Discord accepts a new login. */
async function accept(
  discord: Discord,
  resumeAt = `${discord.api.replace('http', 'ws')}/resumed`
): Promise<GatewayConnection> {
  const gateway = await discord.connection();
  await gateway.frame(2);
  gateway.say({
    op: 0,
    s: 1,
    t: 'READY',
    d: {
      session_id: 'first-session',
      resume_gateway_url: resumeAt,
      user: { id: '101', username: 'helper' },
    },
  });
  return gateway;
}

const written = {
  id: '500',
  type: 0,
  channel_id: '700',
  author: { id: '300' },
  content: 'Hello 🌍',
  timestamp: '2026-12-26T04:00:00.123000+00:00',
};

it('hands in the direct messages of people and nothing else', async () => {
  await using discord = await imitateDiscord();
  await using run = await start(discord);
  const gateway = await accept(discord);

  expect(gateway.path).toBe('/first?v=10&encoding=json');
  // The intent for direct messages, and no other.
  expect(await gateway.frame(2)).toMatchObject({ token: 'invented-token', intents: 4096 });
  expect(await run.request('login')).toEqual({ session: run.session, account: '100' });
  expect(await run.request('status')).toMatchObject({
    state: 'ready',
    account: { id: '100', name: 'helper' },
  });

  const others = [
    { guild_id: '800' },
    { webhook_id: '801' },
    { author: { id: '101', bot: true } },
    { type: 7 },
  ];
  others.forEach((other, index) => {
    gateway.say({
      op: 0,
      s: index + 2,
      t: 'MESSAGE_CREATE',
      d: { ...written, id: `40${index}`, ...other },
    });
  });
  gateway.say({ op: 0, s: 6, t: 'MESSAGE_CREATE', d: written });
  gateway.say({ op: 0, s: 7, t: 'MESSAGE_CREATE', d: { ...written, id: '501', type: 19 } });
  await run.request('message', ({ id }) => id === '100:501');
  expect(run.requests.filter(({ method }) => method === 'message').map((m) => m.params)).toEqual(
    ['100:500', '100:501'].map((id) => ({
      session: run.session,
      id,
      place: '700',
      sender: '300',
      text: 'Hello 🌍',
      time: '2026-12-26T04:00:00.123Z',
    }))
  );
  expect(run.output()).not.toContain('invented-token');
  run.close();
  expect(await run.exit).toBe('exited');
});

it('reports what Discord did with each message and never repeats one', async () => {
  await using discord = await imitateDiscord();
  await using run = await start(discord);
  await accept(discord);
  const message = { place: '700', text: 'Done', link: 'https://openkit.example/work/1' };
  const outcomeOf = (answer: ReturnType<Discord['answer']>) => {
    discord.answer = () => answer;
    return run.send(message);
  };

  expect(await outcomeOf({ status: 200 })).toEqual({ result: 'sent', text: null });
  expect(await outcomeOf({ status: 403 })).toEqual({
    result: 'refused',
    text: 'Discord refused the message with status 403',
  });
  expect(await outcomeOf({ status: 429, headers: { 'Retry-After': '1' } })).toEqual({
    result: 'not-sent',
    text: null,
  });
  expect(await outcomeOf({ status: 502 })).toEqual({ result: 'unknown', text: null });
  // Discord has the request, and the connection ends before its answer.
  expect(await outcomeOf(null)).toEqual({ result: 'unknown', text: null });

  expect(discord.posts).toHaveLength(5);
  expect(discord.posts[0]).toMatchObject({
    path: '/api/channels/700/messages',
    body: {
      content: 'Done\nhttps://openkit.example/work/1',
      enforce_nonce: true,
      allowed_mentions: { parse: [] },
    },
  });
  const nonces = discord.posts.map(({ body }) => body.nonce);
  expect(new Set(nonces).size).toBe(5);
  for (const nonce of nonces) expect(nonce).toMatch(/^.{1,25}$/);
});

it('sends a number at most once, also when OpenKit names it again', async () => {
  await using discord = await imitateDiscord();
  await using run = await start(discord);
  await accept(discord);
  const message = { place: '700', text: 'Done', link: null };
  discord.answer = () => ({ status: 502 });
  const unknown = { result: 'unknown', text: null };
  expect(await run.send(message)).toEqual(unknown);
  await run.send(message, 1);
  discord.answer = () => ({ status: 200 });
  // The next question says again how the first one went, and a higher number goes out.
  expect(await run.send(message, 3)).toEqual({ result: 'sent', text: null });
  const reports = run.requests.filter(({ method }) => method === 'next').map((r) => r.params);
  expect(reports.slice(1, 3)).toMatchObject([
    { after: 1, outcome: unknown },
    { after: 1, outcome: unknown },
  ]);
  expect(discord.posts).toHaveLength(2);
});

it('reports a send whose login was refused, names the problem once, and ends', async () => {
  await using discord = await imitateDiscord();
  await using run = await start(discord);
  await accept(discord);
  discord.answer = () => ({ status: 401 });
  const notSent = { result: 'not-sent', text: null };
  // The Gateway stays open, so only the answer to the send can end the program.
  expect(await run.send({ place: '700', text: 'Done', link: null })).toEqual(notSent);
  expect(await run.exit).toBe('exited');
  expect(run.requests.slice(-2)).toMatchObject(endedFor('login refused', 1, notSent));
  expect(run.requests.filter(({ params }) => params.state === 'problem')).toHaveLength(1);
  expect(discord.posts).toHaveLength(1);
});

it('opens no other connection to Discord while the report of its end waits', async () => {
  await using discord = await imitateDiscord();
  await using run = await start(discord);
  const gateway = await accept(discord);
  const answerProblems = holdProblems(run);
  discord.answer = () => ({ status: 401 });
  const sent = run.send({ place: '700', text: 'Done', link: null });
  await run.request('status', ({ state }) => state === 'problem');
  gateway.drop();
  await wait(500);
  expect(discord.opened()).toBe(1);
  expect(count(run, 'login')).toBe(1);
  answerProblems();
  const notSent = { result: 'not-sent', text: null };
  expect(await sent).toEqual(notSent);
  expect(await run.exit).toBe('exited');
  expect(run.requests.slice(-2)).toMatchObject(endedFor('login refused', 1, notSent));
});

it('repeats a problem that can pass, and names the reason of its end once', async () => {
  await using discord = await imitateDiscord();
  discord.remaining = 99;
  discord.resetAfter = 1500;
  await using run = await start(discord, undefined, SHORT_REMINDER);
  await run.request('status', ({ report }) => report === 3);
  expect(count(run, 'status', 'problem')).toBeGreaterThanOrEqual(3);

  discord.remaining = 1000;
  const gateway = await accept(discord);
  await run.request('status', ({ state }) => state === 'ready');
  const before = count(run, 'status', 'problem');
  const answerProblems = holdProblems(run);
  gateway.close(4004);
  await run.request('status', ({ text }) => text === 'login refused');
  await wait(500);
  answerProblems();
  expect(await run.exit).toBe('exited');
  expect(count(run, 'status', 'problem')).toBe(before + 1);
  expect(run.requests.slice(-2)).toMatchObject(endedFor('login refused'));
});

it('repeats no request for a login or a message after it decided to end', async () => {
  await using discord = await imitateDiscord();
  await using run = await start(discord);
  const gateway = await accept(discord);
  await run.request('status', ({ state }) => state === 'ready');
  const answerProblems = holdProblems(run);
  const message = { place: '700', text: 'Done', link: null };
  await run.send(message);
  // OpenKit wants the next login a second later, and the program asks for a message again after a second.
  run.answers.login = () => ({
    error: { code: -32004, message: 'later', data: { retryAfterSeconds: 1 } },
  });
  gateway.say({ op: 9, d: false });
  await expect.poll(() => count(run, 'login')).toBe(2);
  discord.answer = () => ({ status: 401 });
  const sent = run.send(message);
  await run.request('status', ({ state }) => state === 'problem');
  await wait(1500);
  expect(count(run, 'login')).toBe(2);
  expect(count(run, 'next')).toBe(2);
  expect(discord.opened()).toBe(1);
  answerProblems();
  expect(await sent).toEqual({ result: 'not-sent', text: null });
  expect(await run.exit).toBe('exited');
});

const connectionOff = { error: { code: -32006, message: 'connection_off' } };

it.each([
  ['a login', 'before'],
  ['a login', 'after'],
  ['a message', 'before'],
  ['a message', 'after'],
] as const)(
  'reports its last result when %s is refused right %s the reason of its end',
  async (work, order) => {
    await using discord = await imitateDiscord();
    await using run = await start(discord);
    const gateway = await accept(discord);
    await run.request('status', ({ state }) => state === 'ready');
    const answerProblems = holdProblems(run);
    const refused = Promise.withResolvers<typeof connectionOff>();
    if (work === 'a login') {
      run.answers.login = () => refused.promise;
      gateway.say({ op: 9, d: false });
      await expect.poll(() => count(run, 'login')).toBe(2);
    } else {
      run.answers.message = () => refused.promise;
      gateway.say({ op: 0, s: 2, t: 'MESSAGE_CREATE', d: written });
      // The second message of this place waits behind the first one.
      gateway.say({ op: 0, s: 3, t: 'MESSAGE_CREATE', d: { ...written, id: '501' } });
      await run.request('message');
    }
    discord.answer = () => ({ status: 401 });
    const sent = run.send({ place: '700', text: 'Done', link: null });
    await run.request('status', ({ state }) => state === 'problem');
    // Both answers are written at once, so the program can read them together.
    if (order === 'after') answerProblems();
    refused.resolve(connectionOff);
    if (order === 'before') answerProblems();
    const notSent = { result: 'not-sent', text: null };
    expect(await sent).toEqual(notSent);
    expect(await run.exit).toBe('exited');
    expect(run.requests.slice(-2)).toMatchObject(endedFor('login refused', 1, notSent));
    expect(count(run, work === 'a login' ? 'login' : 'message')).toBe(work === 'a login' ? 2 : 1);
  }
);

it('reports its last result when the connection was turned off before the reason of its end', async () => {
  await using discord = await imitateDiscord();
  await using run = await start(discord);
  await accept(discord);
  await run.request('status', ({ state }) => state === 'ready');
  run.answers.status = ({ state }) => (state === 'problem' ? connectionOff : undefined);
  discord.answer = () => ({ status: 401 });
  const notSent = { result: 'not-sent', text: null };
  expect(await run.send({ place: '700', text: 'Done', link: null })).toEqual(notSent);
  expect(await run.exit).toBe('exited');
  expect(run.requests.slice(-2)).toMatchObject(endedFor('login refused', 1, notSent));
});

it('ends at once when OpenKit turns the connection off while it works', async () => {
  await using discord = await imitateDiscord();
  await using run = await start(discord);
  const gateway = await accept(discord);
  await run.request('status', ({ state }) => state === 'ready');
  run.answers.message = () => connectionOff;
  gateway.say({ op: 0, s: 2, t: 'MESSAGE_CREATE', d: written });
  expect(await run.exit).toBe('exited');
  expect(count(run, 'status', 'problem') + count(run, 'status', 'stopped')).toBe(0);
});

it('asks for no message after its end when OpenKit had repeated a number', async () => {
  await using discord = await imitateDiscord();
  await using run = await start(discord);
  const gateway = await accept(discord);
  const message = { place: '700', text: 'Done', link: null };
  const result = await run.send(message);
  const answerProblems = holdProblems(run);
  await run.send(message, 1);
  gateway.close(4014);
  await run.request('status', ({ state }) => state === 'problem');
  await wait(1500);
  expect(count(run, 'next')).toBe(2);
  answerProblems();
  expect(await run.exit).toBe('exited');
  expect(run.requests.slice(-2)).toMatchObject(
    endedFor('Discord closed for good with code 4014', 1, result)
  );
});

it('reports a message as not sent when there was no connection to Discord', async () => {
  const discord = await imitateDiscord();
  await using run = await start(discord);
  await accept(discord);
  await run.request('next');
  await discord[Symbol.asyncDispose]();
  expect(await run.send({ place: '700', text: 'Done', link: null })).toEqual({
    result: 'not-sent',
    text: null,
  });
  expect(await run.request('status', ({ state }) => state === 'problem')).toMatchObject({
    text: 'no working connection to Discord',
  });
});

it('resumes its session without a new login when Discord stops to answer', async () => {
  await using discord = await imitateDiscord({ interval: 100 });
  await using run = await start(discord);
  const first = await accept(discord);
  await first.frame(1);
  // Without an answer to its heartbeat, the program gives this connection up.
  expect(await first.closed).toBe(4900);

  const second = await discord.connection();
  expect(second.path).toBe('/api/resumed?v=10&encoding=json');
  expect(await second.frame(6)).toEqual({
    token: 'invented-token',
    session_id: 'first-session',
    seq: 1,
  });
  second.say({ op: 0, s: 2, t: 'MESSAGE_CREATE', d: written });
  second.say({ op: 0, s: 3, t: 'RESUMED', d: {} });
  await run.request('message');
  await run.request('status', ({ report }) => report === 2);
  expect(run.requests.filter(({ method }) => method === 'login')).toHaveLength(1);
});

it('asks OpenKit again before a new login when Discord has ended the session', async () => {
  await using discord = await imitateDiscord();
  await using run = await start(discord);
  const first = await accept(discord);
  await run.request('status');
  first.say({ op: 7 });
  const second = await discord.connection();
  await second.frame(6);
  let refusals = 1;
  run.answers.login = () => {
    refusals -= 1;
    return refusals < 0
      ? undefined
      : { error: { code: -32004, message: 'later', data: { retryAfterSeconds: 1 } } };
  };
  second.say({ op: 9, d: false });
  const third = await accept(discord);
  expect(third.path).toBe('/first?v=10&encoding=json');
  expect(run.requests.filter(({ method }) => method === 'login')).toHaveLength(3);
});

it('keeps the last logins of the day', async () => {
  await using discord = await imitateDiscord();
  discord.remaining = 99;
  discord.resetAfter = 500;
  await using run = await start(discord);
  expect(await run.request('status')).toMatchObject({
    state: 'problem',
    text: 'login budget used, waiting until the reset',
  });
  expect(run.requests.some(({ method }) => method === 'login')).toBe(false);
  discord.remaining = 1000;
  await accept(discord);
  await run.request('status', ({ state }) => state === 'ready');
});

it.each(['the Gateway', 'the API'])('ends after %s refused the token', async (part) => {
  await using discord = await imitateDiscord();
  if (part === 'the API') discord.token = 'another-token';
  await using run = await start(discord);
  if (part === 'the Gateway') {
    const gateway = await discord.connection();
    await gateway.frame(2);
    gateway.close(4004);
  }
  expect(await run.exit).toBe('exited');
  expect(run.requests.slice(-2)).toMatchObject(endedFor('login refused'));
  expect(run.output()).not.toContain('invented-token');
});

it('ends when the connection is turned off', async () => {
  await using discord = await imitateDiscord();
  await using run = await start(discord);
  run.answers.login = () => ({ error: { code: -32006, message: 'connection_off' } });
  expect(await run.exit).toBe('exited');
  expect(run.requests.at(-1)?.method).toBe('login');
});

it('ends for good when Discord wants no other attempt', async () => {
  await using discord = await imitateDiscord();
  await using run = await start(discord);
  (await accept(discord)).close(4014);
  expect(await run.exit).toBe('exited');
  expect(run.requests.slice(-2)).toMatchObject(endedFor('Discord closed for good with code 4014'));
});

it.each(['a new login', 'a resume'])('gives no token to a foreign address for %s', async (use) => {
  await using discord = await imitateDiscord();
  await using foreign = await imitateDiscord();
  const own = new URL(discord.gateway).origin;
  if (use === 'a new login') discord.gateway = foreign.gateway;
  await using run = await start(discord, own);
  if (use === 'a resume') (await accept(discord, foreign.gateway)).say({ op: 7 });
  expect(await run.exit).toBe('exited');
  expect(foreign.opened()).toBe(0);
  expect(run.requests.slice(-2)).toMatchObject(endedFor('Discord gave an unknown address'));
});

it('hands in a message that holds only a picture with an empty text, so that OpenKit can answer it', async () => {
  await using discord = await imitateDiscord();
  await using run = await start(discord);
  const gateway = await accept(discord);
  const attachments = [{ id: '1', filename: 'picture.png' }];
  gateway.say({ op: 0, s: 2, t: 'MESSAGE_CREATE', d: { ...written, content: '', attachments } });
  expect(await run.request('message')).toMatchObject({ id: '100:500', text: '' });
});

it('sends the token of a release only to Discord', async () => {
  const file = join(await mkdtemp(join(tmpdir(), 'channel-program-')), 'discord.mjs');
  await bundleProgram('discord', file);
  const program = await readFile(file, 'utf8');
  expect(PROGRAM_ADDRESSES.discord.DISCORD_API).toBe('https://discord.com/api/v10');
  expect(PROGRAM_ADDRESSES.discord.DISCORD_GATEWAY).toBe('wss://discord.gg');
  expect(program).toContain('"https://discord.com/api/v10"');
  expect(program).toContain('"wss://discord.gg"');
  expect(program).not.toMatch(/DISCORD_API|DISCORD_GATEWAY|127\.0\.0\.1|localhost/);
});
