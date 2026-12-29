// openkit-test-platform: posix

import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { channelList } from './channel-list.js';
import { Confirmations } from './confirmation.js';
import { ChannelFiles } from './files.js';
import { Incoming } from './incoming.js';
import type { ProgramChannel as Channel } from './records.js';
import { Sessions } from './sessions.js';

const now = Date.parse('2026-12-26T08:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();
const message = {
  session: randomUUID(),
  id: 'external-message-id',
  place: 'room',
  sender: 'sender',
  text: 'inbound content',
  time: iso(now),
};
const channel: Channel = {
  id: 'chat',
  binding: 'one',
  owner: 'owner',
  ends: [
    { kind: 'program', connection: 'bot', outside: { place: 'room', sender: 'sender' } },
    { kind: 'agent', workspace: 'space', thread: 'thread', target: 'agent' },
  ],
  since: iso(now - 24 * 3600000),
  state: 'open',
};
function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'channel-input-'));
  const files = new ChannelFiles(dir, now);
  files.configure({
    ...files.configuration,
    channels: [channel],
    connections: [
      {
        id: 'bot',
        program: 'own',
        name: 'bridge',
        owner: { kind: 'user', id: 'owner' },
        settings: {},
        account: null,
        by: 'owner',
        enabled: true,
        held: null,
      },
    ],
  });
  const generation = vi.fn<ConstructorParameters<typeof Incoming>[2]>().mockResolvedValue(4);
  const submit = vi
    .fn<ConstructorParameters<typeof Incoming>[3]>()
    .mockResolvedValue({ started: 'turn' });
  const confirmations = new Confirmations();
  const start = (owner: ChannelFiles) => new Incoming(owner, confirmations, generation, submit);
  return { dir, files, submit, generation, confirmations, start, incoming: start(files) };
}

it('shares one pending result, rejects changed input and replays a permanent receipt across sessions', async () => {
  const { dir, incoming, files, submit, start } = setup();
  const first = incoming.receive('bot', message, now);
  const duplicate = incoming.receive('bot', message, now);
  expect(duplicate).toBe(first);
  expect(await incoming.receive('bot', { ...message, text: 'changed' }, now)).toMatchObject({
    code: -32005,
  });
  expect(await first).toEqual({});
  expect(await duplicate).toEqual({});
  expect(submit).toHaveBeenCalledTimes(1);
  expect(submit).toHaveBeenCalledWith(
    expect.objectContaining({
      message: message.id,
      place: message.place,
      sender: message.sender,
      text: message.text,
      generation: 4,
    })
  );
  const later = now + 8 * 86400000;
  files.compact(later, new Set());
  const reopened = start(new ChannelFiles(dir, later));
  expect(await reopened.receive('bot', { ...message, session: randomUUID() }, later)).toEqual({});
  expect(await reopened.receive('bot', { ...message, sender: 'different' }, later)).toMatchObject({
    code: -32005,
  });
  expect(submit).toHaveBeenCalledTimes(1);
  const history = readFileSync(join(dir, 'messages.jsonl'), 'utf8');
  for (const value of [message.id, message.text, message.sender, message.place])
    expect(history.includes(value)).toBe(false);
});

it('returns the same retry outcome to concurrent arrivals without submitting twice', async () => {
  const { incoming, submit } = setup();
  submit.mockResolvedValueOnce('later');
  const first = incoming.receive('bot', message, now);
  const duplicate = incoming.receive('bot', { ...message }, now);
  expect(await Promise.all([first, duplicate])).toMatchObject([
    { code: -32004, message: 'later' },
    { code: -32004, message: 'later' },
  ]);
  expect(submit).toHaveBeenCalledTimes(1);
});

it('reuses the request saved before submission, not a new one after a crash', async () => {
  const { dir, incoming, start, submit } = setup();
  submit.mockImplementationOnce(async (work) => {
    const disk = new ChannelFiles(dir, now);
    expect([...disk.history.inputs.values()][0]?.receipt).toMatchObject({
      state: 'arrived',
      generation: 4,
      request: work.request,
    });
    throw new Error('Interrupted after admission');
  });
  await expect(incoming.receive('bot', message, now)).rejects.toThrow('Interrupted');
  expect(await start(new ChannelFiles(dir, now)).receive('bot', message, now + 1)).toEqual({});
  expect(submit.mock.calls[1]?.[0].request).toBe(submit.mock.calls[0]?.[0].request);
});

it.each(['move', 'restore', 'elapsed'])(
  'does not submit an interrupted message across a %s boundary',
  async (reason) => {
    const { dir, incoming, files, start, submit, generation } = setup();
    submit.mockResolvedValueOnce('later');
    expect(await incoming.receive('bot', message, now)).toMatchObject({ code: -32004 });
    if (reason === 'move')
      files.configure({ ...files.configuration, channels: [{ ...channel, binding: 'new' }] });
    if (reason === 'restore') generation.mockResolvedValue(5);
    const restart = new ChannelFiles(dir, now);
    const connection = start(restart);
    await connection.receive('bot', message, now + (reason === 'elapsed' ? 300001 : 1));
    expect([...restart.history.inputs.values()][0]?.settlement?.state).toBe('unknown');
    expect(submit).toHaveBeenCalledTimes(1);
  }
);

it('starts old unseen work only if written since confirmation or resumption', async () => {
  const { incoming, submit } = setup();
  await incoming.receive('bot', { ...message, time: iso(now - 3600000) }, now);
  await incoming.receive(
    'bot',
    { ...message, id: 'before', time: iso(now - 24 * 3600000 - 1) },
    now
  );
  expect(submit).toHaveBeenCalledTimes(1);
  expect(incoming.replies.size).toBe(1);
});

it('cannot redirect work while checking the Workspace generation', async () => {
  const { files, generation, incoming, submit } = setup();
  generation.mockImplementationOnce(async () => {
    files.configure({
      ...files.configuration,
      channels: [{ ...channel, binding: 'two', since: iso(now + 1) }],
    });
    return 4;
  });
  expect(await incoming.receive('bot', message, now)).toMatchObject({ code: -32004 });
  await incoming.receive('bot', message, now + 2);
  expect(submit).not.toHaveBeenCalled();
});

it('refuses missing history twice and deduplicates an input four minutes ahead after exact repair', async () => {
  const { dir, incoming, start, submit } = setup();
  const future = { ...message, time: iso(now + 240000) };
  await incoming.receive('bot', future, now);
  renameSync(join(dir, 'messages.jsonl'), join(dir, 'lost'));
  for (const time of [now + 1, now + 2]) {
    expect(() => start(new ChannelFiles(dir, time))).toThrow(/history/i);
    expect(submit).toHaveBeenCalledTimes(1);
  }
  renameSync(join(dir, 'lost'), join(dir, 'messages.jsonl'));
  const reopened = start(new ChannelFiles(dir, now + 3));
  await reopened.receive('bot', future, now + 4);
  expect(submit).toHaveBeenCalledTimes(1);
  expect(reopened.replies.size).toBe(0);
});

it('answers a picture without words once per message, without starting work or losing a caption', async () => {
  const { incoming, generation, submit, files } = setup();
  for (const [id, text] of [
    ['picture', ''],
    ['blank', ' \n\t'],
  ] as const) {
    const image = { ...message, id, text };
    expect(await incoming.receive('bot', image, now)).toEqual({});
    expect(await incoming.receive('bot', { ...image, session: randomUUID() }, now)).toEqual({});
  }
  expect(submit).not.toHaveBeenCalled();
  expect(generation).not.toHaveBeenCalled();
  expect([...files.history.inputs.values()].map((input) => input.receipt.do)).toEqual([
    'fixed',
    'fixed',
  ]);
  expect([...incoming.replies.values()].map((reply) => reply.text)).toEqual([
    'OpenKit reads only text. Send a message with words.',
    'OpenKit reads only text. Send a message with words.',
  ]);
  expect(
    await incoming.receive('bot', { ...message, id: 'picture', text: 'changed' }, now)
  ).toMatchObject({ code: -32005 });
  expect(
    await incoming.receive('bot', { ...message, id: 'with-caption', text: 'Under a picture' }, now)
  ).toEqual({});
  expect(submit).toHaveBeenCalledOnce();
});

it('answers every oversized message from a confirmed sender, but limits strangers by place', async () => {
  const { incoming, submit } = setup();
  for (const sender of ['sender', 'stranger'])
    for (const n of [1, 2])
      await incoming.receive(
        'bot',
        { ...message, id: `${sender}-${n}`, sender, text: '🌍'.repeat(4001) },
        now
      );
  expect(submit).not.toHaveBeenCalled();
  expect([...incoming.replies.values()].filter((r) => r.text.includes('too long'))).toHaveLength(2);
  expect(incoming.replies.size).toBe(3);
  await incoming.receive('bot', { ...message, text: '🌍'.repeat(4000) }, now);
  expect(submit).toHaveBeenCalledTimes(1);
});

it('keeps a fixed decision fixed, recovering it before a send but never after one', async () => {
  const { dir, files, incoming, start, submit } = setup();
  files.configure({ ...files.configuration, channels: [] });
  await incoming.receive('bot', message, now);
  files.configure({ ...files.configuration, channels: [channel] });
  const reopened = new ChannelFiles(dir, now);
  const copy = start(reopened);
  await copy.receive('bot', message, now + 1);
  expect(copy.replies.size).toBe(1);
  const [key] = copy.replies.keys();
  if (!key) throw new Error('Missing fixed reply');
  reopened.append({
    session: message.session,
    connection: 'bot',
    replaces: null,
    digest: `sha256:${'0'.repeat(64)}`,
    agreed: { protocolVersion: 1, input: true, textLimit: 2000 },
    at: iso(now),
  });
  reopened.append({
    out: `${message.session}/1`,
    for: key,
    channel: null,
    binding: null,
    state: 'sending',
    at: iso(now + 2),
  });
  const again = start(new ChannelFiles(dir, now + 3));
  await again.receive('bot', message, now + 4);
  expect(again.replies.size).toBe(0);
  expect(submit).not.toHaveBeenCalled();
  copy.expire(now + 300001);
  expect(copy.replies.size).toBe(0);
});

it.each(['place', 'sender'])(
  'keeps a challenge usable after an empty %s and lists only the valid reply',
  async (field) => {
    const { files, incoming, confirmations, submit } = setup();
    const waiting: Channel = {
      ...channel,
      state: 'waiting',
      ends: [{ ...channel.ends[0], outside: null }, channel.ends[1]],
    };
    files.configure({ ...files.configuration, channels: [waiting] });
    const list = () =>
      channelList(
        files.configuration,
        confirmations,
        {
          user: waiting.owner,
          sessions: new Sessions(files, now),
          observe: () => ({ problem: null, lastRequestAt: null }),
        },
        now
      );
    const code = confirmations.issue(waiting, now);
    if (!code) throw new Error('Expected incoming confirmation');
    await incoming.receive('bot', { ...message, text: code, [field]: '' }, now);
    expect(list().channels.map((row) => row.outside)).toEqual([null]);
    await incoming.receive('bot', { ...message, id: 'valid-reply', text: code }, now);
    const outside = list().channels[0]?.outside;
    expect(outside).toEqual(channel.ends[0].outside);
    if (!outside) throw new Error('Missing valid candidate');
    expect(confirmations.confirm(waiting, waiting.owner, outside, now)).toEqual(
      channel.ends[0].outside
    );
    expect(submit).not.toHaveBeenCalled();
  }
);

it('does not submit a link code to an agent, even if a repeat comes after confirmation', async () => {
  const { incoming, confirmations, submit } = setup();
  const waiting: Channel = {
    ...channel,
    id: 'new',
    ends: [{ ...channel.ends[0], outside: null }, channel.ends[1]],
    state: 'waiting',
  };
  const code = confirmations.issue(waiting, now);
  if (!code) throw new Error('Expected incoming confirmation');
  await incoming.receive('bot', { ...message, text: code }, now);
  expect(confirmations.candidate(waiting, now)).toEqual(channel.ends[0].outside);
  confirmations.cancel(waiting.id);
  await incoming.receive('bot', { ...message, text: code }, now + 1);
  expect(submit).not.toHaveBeenCalled();
});

it('reports thread busy for each refusal, and a repeat never starts the refused work', async () => {
  const { incoming, submit } = setup();
  submit.mockResolvedValue('busy');
  for (const id of ['one', 'two', 'one']) await incoming.receive('bot', { ...message, id }, now);
  expect(submit).toHaveBeenCalledTimes(2);
  expect(
    [...incoming.replies.values()].filter((r) => r.text.includes('still working'))
  ).toHaveLength(2);
});
