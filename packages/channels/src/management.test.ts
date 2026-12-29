// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sha256Hex } from '@openkit/protocol/digest';
import { expect, it, vi } from 'vitest';
import { ChannelFiles } from './files.js';
import { Incoming } from './incoming.js';
import {
  type Manage,
  type ManagementCalls,
  type ManagementContext,
  runManagement,
} from './management.js';
import { Outgoing } from './outgoing.js';
import { isProgramChannel } from './records.js';
import { Sessions } from './sessions.js';

const now = Date.parse('2026-12-26T09:00:00Z');
const owner = 'person';
const inbox = { kind: 'inbox', workspaces: null } as const;
const agent = { kind: 'agent', workspace: 'space', thread: 'thread', target: 'agent' } as const;
const person = { place: 'room', sender: 'sender' };

function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'channel-management-'));
  const files = new ChannelFiles(directory, now);
  const sessions = new Sessions(files, now);
  const { confirmations } = sessions;
  const stopped = new Set<string>();
  const context: ManagementContext = {
    files,
    confirmations,
    sessions,
    stop: async (connection) => {
      stopped.add(connection);
      sessions.end(connection, now);
    },
    isStopped: (connection) => stopped.has(connection),
    go: (connection) => stopped.delete(connection),
    observe: () => ({ problem: null, lastRequestAt: null }),
    now: () => now,
  };
  const manage: Manage = (op, input) => runManagement(context, op, input);
  /** The three steps in which Core changes a connection. */
  const changed: Manage = async (op, input) => {
    const { id } = input as { id: string };
    await manage('connection-stop', { id });
    try {
      return await manage(op, input);
    } finally {
      await manage('connection-go', { id });
    }
  };

  /** Adds a connection of the person and lets its program start, as with its first request. */
  async function connect(input = true) {
    const { connection, key } = await manage('connection-add', {
      name: 'Bridge',
      owner: { kind: 'user', id: owner },
      program: 'own',
      by: owner,
    });
    startProgram(connection, input);
    return { connection, key };
  }
  function startProgram(connection: string, input = true) {
    const session = randomUUID();
    const agreed = sessions.initialize(
      connection,
      {
        session,
        replaces: files.history.last.get(connection)?.start.session ?? null,
        program: { name: 'bridge', version: '1' },
        protocolVersion: 1,
        capabilities: { input, textLimit: 1000 },
      },
      now
    );
    expect(agreed).toMatchObject({ protocolVersion: 1 });
    return session;
  }
  async function openWaiting(connection: string, inside: typeof inbox | typeof agent = inbox) {
    const opened = await manage('open', { owner, connection, inside });
    if ('refused' in opened || !opened.code) throw new Error('Expected a code for the person');
    return { id: opened.channel, code: opened.code };
  }
  /** The person sends the code from `outside` and then confirms this exact place in the App. */
  async function open(
    connection: string,
    outside = person,
    inside: typeof inbox | typeof agent = inbox
  ) {
    const { id, code } = await openWaiting(connection, inside);
    expect(confirmations.receive(connection, outside, code, now)).toBe(true);
    const change = await manage('confirm', { id, owner, answer: outside });
    if ('refused' in change) throw new Error(change.refused);
    const { current, next } = change;
    expect(await manage('commit', { current, next, account: change.connection.account })).toBe(
      true
    );
    return id;
  }
  const stored = (id: string) =>
    files.configuration.channels.filter(isProgramChannel).find((c) => c.id === id);
  const connectionOf = (id: string) => files.configuration.connections.find((c) => c.id === id);
  const isRunning = (id: string) => {
    const last = files.history.last.get(id);
    return last !== undefined && !last.end;
  };
  return {
    ...{ directory, context, files, sessions, confirmations, manage, changed, connect },
    ...{ startProgram, openWaiting, open, stored, connectionOf, isRunning },
  };
}

it('a Channel is open only after its owner confirms the place where the code arrived', async () => {
  const { manage, connect, openWaiting, confirmations, stored } = setup();
  const { connection } = await connect();
  const { id, code } = await openWaiting(connection);
  expect(await manage('confirm', { id, owner, answer: person })).toEqual({
    refused: 'wrong-answer',
  });
  confirmations.receive(connection, person, code, now);
  const change = await manage('confirm', { id, owner, answer: person });
  // The answer to a confirmation is only a proposal. Core stores the Token before the commit.
  expect(stored(id)).toMatchObject({
    state: 'waiting',
    ends: [{ outside: null }, expect.anything()],
  });
  if ('refused' in change) throw new Error(change.refused);
  await manage('commit', { current: change.current, next: change.next, account: null });
  expect(stored(id)).toMatchObject({
    state: 'open',
    ends: [{ outside: person }, expect.anything()],
  });
  expect(stored(id)?.binding).not.toBe(change.current.binding);
});

it('stores nothing if the Channel or the account of its connection changed since the first step', async () => {
  const { manage, connect, open, stored, files } = setup();
  const { connection } = await connect();
  const id = await open(connection);
  await manage('pause', { id, owner });
  const change = await manage('prepare', { id, owner, change: { kind: 'resume' } });
  if ('refused' in change) throw new Error(change.refused);
  const { current, next } = change;

  const config = files.configuration;
  files.configure({
    ...config,
    connections: config.connections.map((c) => ({ ...c, account: 'another' })),
  });
  expect(await manage('commit', { current, next, account: null })).toEqual({ refused: 'changed' });
  expect(stored(id)?.state).toBe('paused');
  files.configure(config);
  await manage('close', { id, owner });
  expect(await manage('commit', { current, next, account: null })).toEqual({ refused: 'changed' });
  expect(stored(id)).toBeUndefined();
});

it('a renewal keeps the end, and a change of either end does not', async () => {
  const { manage, connect, open, stored } = setup();
  const { connection } = await connect();
  const id = await open(connection);
  const before = stored(id);
  const renewed = await manage('prepare', { id, owner, change: { kind: 'renew' } });
  expect(renewed).toMatchObject({ current: before, next: before });
  const moved = await manage('prepare', {
    id,
    owner,
    change: { kind: 'inside', inside: { kind: 'inbox', workspaces: ['space'] } },
  });
  if ('refused' in moved) throw new Error(moved.refused);
  expect(moved.next.binding).not.toBe(before?.binding);
  await manage('move', { id, owner, connection });
  expect(stored(id)).toMatchObject({
    state: 'waiting',
    ends: [{ outside: null }, expect.anything()],
  });
  expect(stored(id)?.binding).not.toBe(before?.binding);
});

it('nobody finds the Channel of another person', async () => {
  const { manage, connect, open, stored } = setup();
  const { connection } = await connect();
  const id = await open(connection);
  const before = stored(id);
  const other = { id, owner: 'other' };
  for (const answer of [
    await manage('pause', other),
    await manage('close', other),
    await manage('confirm', { ...other, answer: person }),
    await manage('prepare', { ...other, change: { kind: 'renew' } }),
    await manage('move', { ...other, connection }),
  ])
    expect(answer).toEqual({ refused: 'not-found' });
  expect(stored(id)).toEqual(before);
});

it('a program that only sends delivers its code itself and cannot lead to an agent', async () => {
  const { manage, connect, confirmations, stored } = setup();
  const { connection } = await connect(false);
  expect(await manage('open', { owner, connection, inside: inbox })).toEqual({
    refused: 'needs-place',
  });
  expect(await manage('open', { owner, connection, inside: agent, place: 'room' })).toEqual({
    refused: 'send-only',
  });
  const opened = await manage('open', { owner, connection, inside: inbox, place: 'room' });
  if ('refused' in opened) throw new Error(opened.refused);
  expect(opened.code).toBeNull();
  const waiting = stored(opened.channel);
  if (!waiting) throw new Error('Expected a waiting Channel');
  const answer = confirmations.outgoing(waiting, now)?.text.match(/okc_[\w-]+/u)?.[0] ?? '';
  expect(await manage('confirm', { id: opened.channel, owner, answer })).toMatchObject({
    next: { state: 'open', ends: [{ outside: { place: 'room' } }, expect.anything()] },
  });
});

it('starts no confirmation while the program does not run', async () => {
  const { manage, connect, context, files } = setup();
  const { connection } = await connect();
  await context.stop(connection);
  expect(await manage('open', { owner, connection, inside: inbox })).toEqual({
    refused: 'not-ready',
  });
  expect(files.configuration.channels).toEqual([]);
});

it('one outside place leads to one open agent, and a refused confirmation keeps its code', async () => {
  const { manage, connect, open, openWaiting, confirmations } = setup();
  const { connection } = await connect();
  const first = await open(connection, person, agent);
  const { id, code } = await openWaiting(connection, agent);
  confirmations.receive(connection, person, code, now);
  const answer = { id, owner, answer: person };
  expect(await manage('confirm', answer)).toEqual({ refused: 'place-taken' });
  await manage('close', { id: first, owner });
  expect(await manage('confirm', answer)).toMatchObject({ next: { state: 'open' } });
});

it('shows a key once, stores its hash, and a new key ends the session of the old one', async () => {
  const { manage, changed, connect, connectionOf, isRunning } = setup();
  const { connection, key } = await connect();
  expect(key).toMatch(/^okk_[\w-]{43}$/u);
  expect(connectionOf(connection)?.keyHash).toBe(`sha256:${sha256Hex(key ?? '')}`);
  const { connections } = await manage('configuration', null);
  expect(connections[0]).not.toHaveProperty('keyHash');
  const hash = sha256Hex(key ?? '');
  expect(hash).not.toContain(connections[0]!.keyId);

  const replaced = await changed('connection-key', { id: connection, by: 'successor' });
  if ('refused' in replaced) throw new Error(replaced.refused);
  expect(replaced.key).not.toBe(key);
  expect(isRunning(connection)).toBe(false);
  expect(connectionOf(connection)).toMatchObject({
    by: 'successor',
    keyHash: `sha256:${sha256Hex(replaced.key)}`,
  });
});

it('ends a key with its session and keeps the connection for a new key', async () => {
  const { manage, changed, connect, open, connectionOf, isRunning, files, sessions } = setup();
  const { connection: id } = await connect();
  const channel = await open(id, person);
  const keyId = async () => (await manage('configuration', null)).connections[0]!.keyId;
  const first = { id, keyId: (await keyId())! };
  expect(await manage('connection-key-end', first)).toEqual({ refused: 'changed' });
  expect(isRunning(id)).toBe(true);

  // The program waits for a text that never comes.
  const session = files.history.last.get(id)!.start.session;
  const waiting = sessions.waitForOffer(session, () => new Promise(() => undefined));
  expect(await changed('connection-key-end', first)).toBe(true);
  expect(await waiting).toBeNull();
  expect(connectionOf(id)).not.toHaveProperty('keyHash');
  expect(isRunning(id)).toBe(false);
  expect(await keyId()).toBeNull();
  // The answer can be lost, so a repeat succeeds, and it never ends the key that came after.
  expect(await manage('connection-key-end', first)).toBe(true);
  await changed('connection-key', { id, by: owner });
  const second = await keyId();
  expect(second).not.toBe(first.keyId);
  expect(await changed('connection-key-end', first)).toBe(true);
  expect(await keyId()).toBe(second);
  expect((await manage('configuration', null)).channels).toMatchObject([{ id: channel }]);
});

it('keeps the stay for which a member got the key of a Workspace connection', async () => {
  const { manage, changed, connectionOf } = setup();
  const input = {
    ...{ name: 'Bridge', program: 'own', by: 'member' },
    owner: { kind: 'workspace', id: 'space' } as const,
  };
  const { connection: id } = await manage('connection-add', { ...input, membership: 'first' });
  expect(connectionOf(id)).toMatchObject({ by: 'member', membership: 'first' });
  const next = { by: 'successor', membership: 'second' };
  await changed('connection-key', { id, ...next });
  // Core compares this value with the present stay.
  expect((await manage('configuration', null)).connections).toMatchObject([next]);
});

it('changes no connection whose program still runs', async () => {
  const { manage, connect, connectionOf, isRunning } = setup();
  const { connection: id } = await connect();
  const before = connectionOf(id);
  const changed = { refused: 'changed' };
  expect(await manage('connection-key', { id, by: 'successor' })).toEqual(changed);
  expect(await manage('connection-account', { id })).toEqual(changed);
  expect(await manage('connection-remove', { id })).toEqual(changed);
  expect(await manage('connection-settings', { id, name: 'New', enabled: false })).toEqual(changed);
  expect(connectionOf(id)).toEqual(before);
  expect(isRunning(id)).toBe(true);
});

it('a connection that is turned off ends its session, and a new name does not', async () => {
  const { manage, changed, connect, connectionOf, isRunning } = setup();
  const { connection: id } = await connect();
  await manage('connection-settings', { id, name: 'New name', enabled: true });
  expect(isRunning(id)).toBe(true);
  await changed('connection-settings', { id, name: 'New name', enabled: false });
  expect(isRunning(id)).toBe(false);
  expect(connectionOf(id)).toMatchObject({ name: 'New name', enabled: false });
});

it('another account makes every Channel of the connection wait for a new confirmation', async () => {
  const { changed, connect, open, openWaiting, confirmations, stored, connectionOf } = setup();
  const { connection } = await connect();
  const other = await connect();
  const id = await open(connection);
  const waiting = await openWaiting(connection);
  const untouched = await open(other.connection);
  await changed('connection-account', { id: connection });
  expect(connectionOf(connection)).toMatchObject({ account: null, held: null });
  expect(stored(id)).toMatchObject({
    state: 'waiting',
    ends: [{ outside: null }, expect.anything()],
  });
  expect(confirmations.receive(connection, person, waiting.code, now)).toBe(false);
  expect(stored(untouched)?.state).toBe('open');
});

it('a new inside end goes on with the same confirmation, its start and its code', async () => {
  const { context, manage, connect, openWaiting, confirmations, stored } = setup();
  const { connection } = await connect();
  const { id, code } = await openWaiting(connection);
  const { since } = stored(id)!;
  const change: ManagementCalls['prepare']['input']['change'] = {
    kind: 'inside',
    inside: { kind: 'inbox', workspaces: ['space'] },
  };
  Object.assign(context, { now: () => now + 60_000 });
  const step = await manage('prepare', { id, owner, change });
  if ('refused' in step) throw new Error(step.refused);
  const { current, next } = step;
  expect(await manage('commit', { current, next, account: null })).toBe(true);
  expect(stored(id)).toMatchObject({
    ends: [expect.anything(), change.inside],
    state: 'waiting',
    since,
  });
  expect(confirmations.receive(connection, person, code, now)).toBe(true);
});

it.each([0, -60_000])(
  'each new confirmation starts later than every earlier start of its Channel (clock moves by %s ms)',
  async (step) => {
    const { context, manage, changed, connect, openWaiting, confirmations, stored, ...rest } =
      setup();
    let clock = now;
    Object.assign(context, { now: () => clock });
    const { connection } = await connect();
    let { id, code } = await openWaiting(connection);
    const owned = { id, owner };
    const starts = [stored(id)!.since];
    const session = rest.files.history.last.get(connection)!.start.session;
    const agree = async (next: Awaited<ReturnType<typeof manage<'confirm'>>>) => {
      if ('refused' in next) throw new Error(next.refused);
      const { account } = next.connection;
      expect(await manage('commit', { current: next.current, next: next.next, account })).toBe(
        true
      );
    };
    const confirm = async () => {
      confirmations.receive(connection, person, code, clock);
      await agree(await manage('confirm', { ...owned, answer: person }));
    };
    const move = async () => {
      const moved = await manage('move', { ...owned, connection });
      if ('refused' in moved || !moved.code) throw new Error('Expected a new code');
      code = moved.code;
    };
    const resume = async () => {
      await manage('pause', owned);
      await agree(await manage('prepare', { ...owned, change: { kind: 'resume' } }));
    };
    const inside: ManagementCalls['open']['input']['inside'] = {
      kind: 'inbox',
      workspaces: ['space'],
    };
    const turn = async () =>
      agree(await manage('prepare', { ...owned, change: { kind: 'inside', inside } }));
    const bind = async () => {
      const account = { id: 'one', name: 'One' };
      rest.sessions.status(connection, { session, report: 1, state: 'ready', account }, clock);
    };
    const other = () => changed('connection-account', { id: connection });
    for (const [act, state] of [
      ...([
        [move, 'waiting'],
        [confirm, 'open'],
        [move, 'waiting'],
        [confirm, 'open'],
      ] as const),
      ...([
        [resume, 'open'],
        [move, 'waiting'],
        [confirm, 'open'],
        [turn, 'open'],
      ] as const),
      ...([
        [move, 'waiting'],
        [bind, 'waiting'],
        [other, 'waiting'],
      ] as const),
    ]) {
      clock += step;
      await act();
      const { since, ...channel } = stored(id)!;
      expect(channel.state).toBe(state);
      if (state === 'waiting') expect(starts.every((earlier) => earlier < since)).toBe(true);
      else expect(since >= starts.at(-1)!).toBe(true);
      starts.push(since);
    }
  }
);

it('a removed connection takes its Channels, their codes and its session with it', async () => {
  const { changed, connect, open, openWaiting, confirmations, files, isRunning } = setup();
  const { connection } = await connect();
  await open(connection);
  const { code } = await openWaiting(connection);
  await changed('connection-remove', { id: connection });
  expect(files.configuration).toMatchObject({ connections: [], channels: [] });
  expect(confirmations.receive(connection, person, code, now)).toBe(false);
  expect(isRunning(connection)).toBe(false);
});

/** A connection with one reply in the queue and one that only a repeat of its message can recreate. */
async function withOpenReplies(account: string | null) {
  const state = setup();
  const { directory, files, sessions, confirmations, connect, manage, changed, startProgram } =
    state;
  const { connection: id } = await connect();
  if (account !== null)
    sessions.status(
      id,
      {
        session: files.history.last.get(id)?.start.session ?? '',
        report: 1,
        state: 'ready',
        account: { id: account, name: 'Bridge' },
      },
      now
    );
  expect(files.configuration.connections[0]?.account).toBe(account);
  const reader = (source: ChannelFiles) =>
    new Incoming(source, confirmations, async () => 1, vi.fn());
  const message = (place: string) => ({
    ...{ session: randomUUID(), id: `message-${place}`, place, sender: 'sender' },
    ...{ text: 'hello', time: new Date(now).toISOString() },
  });
  const incoming = reader(files);
  await incoming.receive(id, message('queued'), now);
  const [queued] = incoming.replies.keys();
  if (!queued) throw new Error('Expected a reply');
  const queue = new Outgoing(id, files, sessions, () => [{ item: queued, target: null }]);
  await incoming.receive(id, message('repeated'), now);

  return {
    id,
    manage,
    changed,
    /** What still goes out: from the queue in a new session, and for a repeat after a restart. */
    async sent() {
      const release = vi.fn(async () => 'released' as const);
      const session = startProgram(id);
      await queue.attempt(session, () => now, release);
      const copy = reader(new ChannelFiles(directory, now));
      await copy.receive(id, message('repeated'), now);
      return { queued: release.mock.calls.length, repeated: copy.replies.size };
    },
    /** The same for a connection that the change does not name. */
    async besides(change: () => Promise<unknown>) {
      const { connection: peer } = await connect();
      await incoming.receive(peer, message('repeated'), now);
      await change();
      const copy = reader(new ChannelFiles(directory, now));
      await copy.receive(peer, message('repeated'), now);
      return copy.replies.size;
    },
  };
}

it.each([null, 'account'])(
  'sends no earlier reply after the person says that the account changed (account before: %s)',
  async (account) => {
    const { id, changed, sent, besides } = await withOpenReplies(account);
    expect(await besides(() => changed('connection-account', { id }))).toBe(1);
    expect(await sent()).toEqual({ queued: 0, repeated: 0 });
  }
);

it('still sends the earlier replies after a change of the name', async () => {
  const { id, manage, sent } = await withOpenReplies(null);
  await manage('connection-settings', { id, name: 'New name', enabled: true });
  expect(await sent()).toEqual({ queued: 1, repeated: 1 });
});
