import { expect, it } from 'vitest';
import { channelList } from './channel-list.js';
import { Confirmations } from './confirmation.js';
import type { ProgramChannel as Channel, Configuration, Connection } from './records.js';

const now = Date.parse('2026-12-26T08:00:00Z');
const previous = { place: 'old-place', sender: 'old-sender' };
const waiting: Channel = {
  id: 'one',
  owner: 'owner',
  binding: 'moved',
  state: 'waiting',
  ends: [
    { kind: 'program', connection: 'bot', outside: previous },
    { kind: 'inbox', workspaces: null },
  ],
  since: new Date(now).toISOString(),
};
const bot: Connection = {
  id: 'bot',
  owner: { kind: 'server' },
  by: 'admin',
  name: 'Chat',
  program: 'own',
  account: 'private-account',
  settings: {},
  enabled: true,
  held: 'private-diagnostic',
};
const configuration: Configuration = {
  version: 2,
  set: 'set',
  connections: [bot],
  channels: [waiting],
};
const member = {
  user: waiting.owner,
  sessions: { availability: () => ({ ready: false, input: null }) },
  observe: () => ({ problem: null, lastRequestAt: null }),
};

it('shows only the current candidate to its owner, never the previous end or a stale answer', () => {
  const proofs = new Confirmations();
  const read = (time = now) =>
    channelList(configuration, proofs, member, time).channels[0]?.outside;
  expect(read()).toBeNull();
  const sign = (outside: NonNullable<Channel['ends'][0]['outside']>) => {
    const code = proofs.issue(waiting, now);
    if (!code) throw new Error('Expected an incoming challenge');
    expect(proofs.receive('bot', outside, code, now)).toBe(true);
  };
  const seen = { place: 'new-place', sender: 'first' };
  sign(seen);
  expect(read()).toEqual(seen);
  expect(channelList(configuration, proofs, { ...member, user: 'other' }, now).channels).toEqual(
    []
  );
  for (const change of [
    { binding: 'after-account-change' },
    { ends: [{ ...waiting.ends[0], connection: 'another-bot' }, waiting.ends[1]] },
  ] satisfies Partial<Channel>[]) {
    const moved = { ...configuration, channels: [{ ...waiting, ...change }] };
    expect(channelList(moved, proofs, member, now).channels[0]?.outside).toBeNull();
  }
  expect(
    channelList(configuration, new Confirmations(), member, now).channels[0]?.outside
  ).toBeNull();
  const replacement = { ...seen, sender: 'second' };
  sign(replacement);
  expect(read()).toEqual(replacement);
  expect(proofs.confirm(waiting, member.user, seen, now)).toBeNull();
  expect(read(now + 600000)).toBeNull();
  sign(replacement);
  expect(proofs.confirm(waiting, member.user, replacement, now)).toEqual(replacement);
  expect(read()).toBeNull();
});

it('reports the live code expiry while waiting, and none after confirmation', () => {
  const proofs = new Confirmations();
  const read = (time: number, source = proofs, channel = waiting) =>
    channelList({ ...configuration, channels: [channel] }, source, member, time).channels[0];
  const issued = now + 30_000;
  const code = proofs.issue(waiting, issued);
  if (!code) throw new Error('Expected an incoming challenge');
  const expiresAt = '2026-12-26T08:10:30.000Z';
  expect(read(issued)).toMatchObject({ outside: null, expiresAt });
  expect(read(issued, new Confirmations())?.expiresAt).toBeNull();
  expect(read(issued, proofs, { ...waiting, binding: 'moved-again' })?.expiresAt).toBeNull();
  const end = { place: 'room', sender: 'person' };
  expect(proofs.receive(bot.id, end, code, issued + 1)).toBe(true);
  expect(read(issued + 2)).toMatchObject({ outside: end, expiresAt });
  expect(proofs.confirm(waiting, waiting.owner, end, issued + 3)).toEqual(end);
  expect(read(issued + 4)?.expiresAt).toBeNull();
  for (const state of ['open', 'paused'] as const) {
    expect(
      read(issued + 4, proofs, {
        ...waiting,
        state,
        ends: [{ ...waiting.ends[0], outside: end }, waiting.ends[1]],
      })?.expiresAt
    ).toBeNull();
  }
});

it('shows the destination of a live send-only challenge and keeps the code out of the list', () => {
  const proofs = new Confirmations();
  proofs.issue(waiting, now, 'destination');
  const destination = { place: 'destination', sender: 'destination' };
  const list = channelList(configuration, proofs, member, now);
  expect(list.channels[0]).toMatchObject({
    outside: destination,
    expiresAt: '2026-12-26T08:10:00.000Z',
  });
  expect(JSON.stringify(list)).not.toContain('okc_');
  expect(channelList(configuration, proofs, member, now + 599_999).channels[0]?.expiresAt).toBe(
    list.channels[0]?.expiresAt
  );
  expect(channelList(configuration, proofs, member, now + 600_000).channels[0]).toMatchObject({
    outside: null,
    expiresAt: null,
  });
  proofs.issue(waiting, now + 600_000, 'destination');
  proofs.cancel(waiting.id);
  expect(channelList(configuration, proofs, member, now + 600_001).channels[0]).toMatchObject({
    outside: null,
    expiresAt: null,
  });
  for (const state of ['open', 'paused'] as const) {
    const confirmed: Configuration = {
      ...configuration,
      channels: [
        {
          ...waiting,
          state,
          ends: [{ ...waiting.ends[0], outside: destination }, waiting.ends[1]],
        },
      ],
    };
    expect(channelList(confirmed, proofs, member, now).channels[0]?.outside).toEqual(destination);
  }
});

it('leaves out the connections of other people and shows what stopped a connection', () => {
  const seen = { problem: 'Check the account.', lastRequestAt: waiting.since };
  const records: Configuration = {
    ...configuration,
    connections: [
      bot,
      { ...bot, id: 'team', owner: { kind: 'workspace', id: 'work' }, held: null },
      { ...bot, id: 'personal', owner: { kind: 'user', id: 'other' } },
    ],
  };
  const list = channelList(records, new Confirmations(), { ...member, observe: () => seen }, now);
  expect(list.connections).toMatchObject([
    { id: 'bot', account: bot.account, ...seen, problem: bot.held },
    { id: 'team', account: bot.account, ...seen },
  ]);
  expect(JSON.stringify(list)).not.toContain('binding');
});
