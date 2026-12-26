// openkit-test-platform: posix

import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CHANNEL_PROTOCOL_VERSION, type ChannelRequest } from '@openkit/protocol/channel';
import { expect, it, vi } from 'vitest';
import { channelList } from './channel-list.js';
import { Confirmations } from './confirmation.js';
import { ChannelFiles } from './files.js';
import { Incoming } from './incoming.js';
import { Outgoing } from './outgoing.js';
import { programRequest } from './program-endpoint.js';
import { parseProgramRequest } from './program-request.js';
import type { Channel, Connection } from './records.js';
import { Sessions } from './sessions.js';

const now = Date.parse('2026-12-26T08:00:00Z');
const time = new Date(now).toISOString();
const previous = { place: 'room', sender: 'sender' };
const initial: Channel = {
  id: 'one',
  binding: 'old',
  connection: 'bot',
  owner: 'person',
  outside: previous,
  inside: { kind: 'agent', workspace: 'space', thread: 'thread', target: 'agent' },
  since: time,
  state: 'open',
};
const bot: Connection = {
  id: 'bot',
  program: 'own',
  name: 'Chat',
  owner: { kind: 'server' },
  settings: {},
  account: 'first',
  by: 'admin',
  enabled: true,
  held: null,
};
const start = (session: string, replaces: string | null = null) =>
  ({
    protocolVersion: CHANNEL_PROTOCOL_VERSION,
    session,
    replaces,
    program: { name: 'test', version: '1' },
    capabilities: { input: true, textLimit: 2000 },
  }) as const;
const ready = (session: string, id: string, report = 1) =>
  ({
    session,
    report,
    state: 'ready',
    account: { id, name: 'same label' },
  }) as const;
const poll = (session: string) => ({ session, after: 0, outcome: null }) as const;
const message = (session: string) => ({
  session,
  id: 'message',
  ...previous,
  text: 'do work',
  time,
});

function setup(connection = bot) {
  const directory = mkdtempSync(join(tmpdir(), 'channel-endpoint-'));
  const files = new ChannelFiles(directory, now);
  files.configure({
    ...files.configuration,
    connections: [connection, { ...bot, id: 'other' }],
    channels: [
      initial,
      { ...initial, id: 'two', owner: 'other-user', state: 'paused' },
      { ...initial, id: 'three', state: 'waiting', outside: null },
      { ...initial, id: 'four', connection: 'other' },
    ],
  });
  const sessions = new Sessions(files, now);
  const proofs = sessions.confirmations;
  const submit = vi.fn().mockResolvedValue({ started: 'turn' });
  const incoming = new Incoming(files, proofs, async () => 1, submit);
  const next = vi.fn().mockResolvedValue(null);
  const call = (request: Pick<ChannelRequest, 'method' | 'params'>) => {
    const parsed = parseProgramRequest(
      Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, ...request })),
      now
    );
    if ('error' in parsed) throw new Error('Invalid test request');
    return programRequest(
      'bot',
      parsed,
      now,
      { files, sessions, incoming, next },
      connection.program === 'own' ? undefined : parsed.params.session
    );
  };
  return { directory, files, sessions, submit, proofs, incoming, next, call };
}

it('lists rights, readiness and the last agreed input per connection, not per program', async () => {
  const { files, sessions, proofs, call } = setup({ ...bot, account: null });
  const view = (at = now) =>
    channelList(
      files.configuration,
      proofs,
      {
        userId: initial.owner,
        connectionOwners: [
          { kind: 'server' },
          { kind: 'user', id: initial.owner },
          { kind: 'workspace', id: 'allowed' },
        ],
        sessions,
        channelStatus: () => ({ expiresAt: null, problem: null }),
        connectionAccess: (c) =>
          c.id === 'other'
            ? { kind: 'use' }
            : { kind: 'manage', problem: null, lastRequestAt: null },
      },
      at
    );
  expect(view().connections[0]).toMatchObject({ canManage: true, ready: false, input: null });
  expect(view().connections[1]).toMatchObject({ canManage: false, ready: false, input: null });
  const session = randomUUID();
  await call({ method: 'initialize', params: start(session) });
  const other = randomUUID();
  sessions.initialize(
    'other',
    { ...start(other), capabilities: { input: false, textLimit: 2000 } },
    now
  );
  expect(view().connections[0]).toMatchObject({ program: 'own', ready: true, input: true });
  expect(view().connections[1]).toMatchObject({ program: 'own', ready: false, input: false });
  sessions.status('other', ready(other, 'first'), now);
  expect(view().connections[1]).toMatchObject({
    ready: true,
    input: false,
    account: null,
    problem: null,
    lastRequestAt: null,
  });
  expect(view(now + 90000).connections[1]?.ready).toBe(false);
  sessions.end('other', now);
  expect(view().connections[1]).toMatchObject({ ready: false, input: false });
  for (const change of [{ enabled: false }, { held: 'login refused' }]) {
    files.configure({
      ...files.configuration,
      connections: [{ ...bot, account: null, ...change }, files.configuration.connections[1]!],
    });
    expect(view().connections[0]).toMatchObject({ ready: false, input: true });
  }
});

it('blocks input and polling in each new session until ready for the same account', async () => {
  const { files, call, submit, next } = setup();
  const previousSession = randomUUID();
  const session = randomUUID();
  await call({ method: 'initialize', params: start(previousSession) });
  await call({ method: 'status', params: ready(previousSession, 'first') });
  await call({ method: 'initialize', params: start(session, previousSession) });
  expect(await call({ method: 'message', params: message(session) })).toMatchObject({
    error: { code: -32004 },
  });
  expect(await call({ method: 'next', params: poll(session) })).toMatchObject({
    result: { send: null },
  });
  expect(files.history.inputs.size).toBe(0);
  expect(submit).not.toHaveBeenCalled();
  expect(next).not.toHaveBeenCalled();
  expect(await call({ method: 'status', params: ready(previousSession, 'other') })).toMatchObject({
    error: { code: -32001 },
  });
  expect(await call({ method: 'status', params: ready(session, 'first') })).toMatchObject({
    result: {},
  });
  expect(files.configuration.channels[0]).toEqual(initial);
  await call({ method: 'message', params: message(session) });
  await call({ method: 'next', params: poll(session) });
  expect(submit).toHaveBeenCalledOnce();
  expect(next).toHaveBeenCalledOnce();
});

it('does not count an empty account as ready or replace the account shown to the manager', async () => {
  const { call, files, proofs, submit, next, sessions } = setup();
  const session = randomUUID();
  await call({ method: 'initialize', params: start(session) });
  expect(await call({ method: 'status', params: ready(session, '') })).toMatchObject({
    error: { code: -32602, data: { field: 'account.id' } },
  });
  expect(files.history.last.get('bot')?.report).toBeUndefined();
  const list = channelList(
    files.configuration,
    proofs,
    {
      userId: initial.owner,
      connectionOwners: [],
      sessions,
      channelStatus: () => ({ expiresAt: null, problem: null }),
      connectionAccess: () => ({ kind: 'manage', problem: null, lastRequestAt: null }),
    },
    now
  );
  expect(list.connections[0]?.account).toBe('first');
  expect(await call({ method: 'message', params: message(session) })).toMatchObject({
    error: { code: -32004 },
  });
  expect(await call({ method: 'next', params: poll(session) })).toMatchObject({
    result: { send: null },
  });
  expect(submit).not.toHaveBeenCalled();
  expect(next).not.toHaveBeenCalled();
  expect(await call({ method: 'status', params: ready(session, 'first') })).toMatchObject({
    result: {},
  });
});

it('changes every binding of that connection before acknowledging a new account and survives restart', async () => {
  const { directory, call, files, submit, proofs, sessions } = setup();
  const session = randomUUID();
  const pending = files.configuration.channels[2]!;
  const code = proofs.issue(pending, now);
  if (!code) throw new Error('Missing incoming confirmation');
  expect(proofs.receive('bot', previous, code, now)).toBe(true);
  await call({ method: 'initialize', params: start(session) });
  await call({ method: 'status', params: ready(session, 'first') });
  expect(await call({ method: 'status', params: ready(session, 'changed') })).toMatchObject({
    error: { code: -32005 },
  });
  expect(files.configuration.connections[0]?.account).toBe('first');
  sessions.claim('bot', session, 'item', initial, now);
  const report = ready(session, 'changed', 2);
  expect(await call({ method: 'status', params: report })).toMatchObject({ result: {} });
  const restarted = new ChannelFiles(directory, now);
  expect(restarted.configuration.connections[0]?.account).toBe('changed');
  expect(restarted.history.last.get('bot')?.open).toBeUndefined();
  expect(restarted.history.attempts.get('item')?.[0]?.result?.state).toBe('unknown');
  const affected = restarted.configuration.channels.filter((c) => c.connection === 'bot');
  expect(affected).toHaveLength(3);
  for (const channel of affected) {
    expect(channel).toMatchObject({ state: 'waiting', outside: null });
    expect(channel.binding).not.toBe('old');
    expect(proofs.confirm(channel, channel.owner, previous, now)).toBeNull();
  }
  expect(restarted.configuration.channels[3]).toEqual({
    ...initial,
    id: 'four',
    connection: 'other',
  });
  await call({ method: 'status', params: report });
  expect(files.configuration).toEqual(restarted.configuration);
  await call({ method: 'message', params: message(session) });
  expect(submit).not.toHaveBeenCalled();
});

it('does not release a fixed reply to a new account or recover it from a repeat after restart', async () => {
  const { directory, files, sessions, incoming, call } = setup();
  const session = randomUUID();
  const picture = { ...message(session), text: '' };
  await call({ method: 'initialize', params: start(session) });
  await call({ method: 'status', params: ready(session, 'first') });
  await call({ method: 'message', params: picture });
  const [key] = incoming.replies.keys();
  if (!key) throw new Error('Expected a fixed reply');
  const unclaimed = { ...picture, id: 'unclaimed' };
  await call({ method: 'message', params: unclaimed });
  expect(incoming.replies.size).toBe(2);
  await incoming.receive('other', picture, now);
  const queue = new Outgoing('bot', files, sessions);
  queue.offer(key, null);
  await call({ method: 'status', params: ready(session, 'second', 2) });
  const release = vi.fn().mockResolvedValue('released');
  expect(await queue.attempt(session, now + 1, release)).toBe(false);
  expect(release).not.toHaveBeenCalled();
  expect(files.history.attempts.get(key)?.[0]?.result?.state).toBe('withheld');
  const reopened = new ChannelFiles(directory, now + 2);
  const copy = new Incoming(reopened, new Confirmations(), async () => 1, vi.fn());
  await copy.receive('bot', unclaimed, now + 2);
  expect(copy.replies.size).toBe(0);
  await copy.receive('bot', { ...picture, id: 'fresh' }, now + 3);
  expect(copy.replies.size).toBe(1);
  await copy.receive('other', picture, now + 4);
  expect(copy.replies.size).toBe(2);
});

it('holds a poll across an account change without releasing the old destination', async () => {
  const { call, next } = setup();
  const session = randomUUID();
  await call({ method: 'initialize', params: start(session) });
  await call({ method: 'status', params: ready(session, 'first') });
  const wait = Promise.withResolvers<{ number: number; place: string; text: string; link: null }>();
  next.mockReturnValueOnce(wait.promise);
  const answer = call({ method: 'next', params: poll(session) });
  expect(next).toHaveBeenCalledOnce();
  await call({ method: 'status', params: ready(session, 'different', 2) });
  wait.resolve({ number: 1, place: 'old', text: 'before change', link: null });
  expect(await answer).toMatchObject({ result: { send: null } });
});

it('persists a terminal hold before stopped, refuses new work, and can still take the open result', async () => {
  const { call, sessions, files, next, submit, directory } = setup({ ...bot, program: 'discord' });
  const session = randomUUID();
  await call({ method: 'initialize', params: start(session) });
  await call({ method: 'status', params: ready(session, 'first') });
  sessions.claim('bot', session, 'notice', null, now);
  const problem = { session, state: 'problem', text: 'login refused', report: 2 } as const;
  expect(await call({ method: 'status', params: problem })).toMatchObject({ result: {} });
  const disk = new ChannelFiles(directory, now);
  expect(disk.configuration.connections[0]?.held).toBe(problem.text);
  expect(disk.history.last.get('bot')?.open).toBeDefined();
  expect(disk.history.last.get('bot')?.end).toBeUndefined();
  expect(await call({ method: 'initialize', params: start(randomUUID(), session) })).toMatchObject({
    error: { code: -32006 },
  });
  expect(await call({ method: 'message', params: message(session) })).toMatchObject({
    error: { code: -32006 },
  });
  expect(await call({ method: 'next', params: poll(session) })).toMatchObject({
    error: { code: -32006 },
  });
  expect(submit).not.toHaveBeenCalled();
  expect(next).not.toHaveBeenCalled();
  const last = { session, after: 1, outcome: { result: 'sent', text: null } } as const;
  expect(await call({ method: 'next', params: last })).toMatchObject({ result: { send: null } });
  expect(next).not.toHaveBeenCalled();
  expect(
    await call({ method: 'status', params: { ...last, state: 'stopped', report: 3 } })
  ).toMatchObject({ result: {} });
  expect(files.history.last.get('bot')?.sends.get(1)?.result?.state).toBe('sent');
  expect(files.history.last.get('bot')?.end).toBeDefined();
  expect(files.configuration.connections[0]?.held).toBe(problem.text);
});

it('requires an official program to report an account even on its first session', async () => {
  const { call, next, submit } = setup({ ...bot, program: 'official', account: null });
  const session = randomUUID();
  await call({ method: 'initialize', params: start(session) });
  expect(await call({ method: 'message', params: message(session) })).toMatchObject({
    error: { code: -32004 },
  });
  expect(await call({ method: 'next', params: poll(session) })).toMatchObject({
    result: { send: null },
  });
  expect(submit).not.toHaveBeenCalled();
  expect(next).not.toHaveBeenCalled();
});

it('does not require status from an independent connection that never named an account', async () => {
  const { call, next, submit } = setup({ ...bot, account: null });
  const session = randomUUID();
  await call({ method: 'initialize', params: start(session) });
  await call({ method: 'message', params: message(session) });
  await call({ method: 'next', params: poll(session) });
  expect(submit).toHaveBeenCalledOnce();
  expect(next).toHaveBeenCalledOnce();
});
