// openkit-test-platform: posix
import {
  appendFileSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { ChannelFiles } from './files.js';
import { isProgramChannel, type ProgramChannel } from './records.js';

const now = Date.parse('2026-12-25T01:00:00Z');
const at = new Date(now).toISOString();
const digest = `sha256:${'0'.repeat(64)}`;
const channel: ProgramChannel = {
  id: 'channel',
  binding: 'binding',
  owner: 'person',
  ends: [
    { kind: 'program', connection: 'c', outside: { place: 'chat', sender: 'person' } },
    { kind: 'agent', workspace: 'work', thread: 'thread', target: 'agent' },
  ],
  state: 'open',
  since: at,
} as const;
function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'channel-files-'));
  const files = new ChannelFiles(dir, now);
  files.configure({
    ...files.configuration,
    connections: [
      {
        id: 'c',
        program: 'own',
        name: 'bridge',
        owner: { kind: 'user', id: 'person' },
        settings: {},
        account: null,
        by: 'person',
        enabled: true,
        held: null,
      },
    ],
    channels: [channel],
  });
  return {
    dir,
    files,
    history: join(dir, 'messages.jsonl'),
    configuration: join(dir, 'channels.json'),
  };
}

it('opens no Channel without both files, nor grants cleanup authority on an unreadable configuration', () => {
  const { dir, configuration, history } = setup();
  const original = readFileSync(history);
  renameSync(configuration, join(dir, 'old'));
  expect(() => new ChannelFiles(dir, now)).toThrow('configuration unavailable');
  writeFileSync(
    configuration,
    JSON.stringify({ ...JSON.parse(readFileSync(join(dir, 'old'), 'utf8')), version: 3 })
  );
  expect(() => new ChannelFiles(dir, now)).toThrow('configuration unavailable');
  expect(readFileSync(history)).toEqual(original);
});

function snapshot(path: string) {
  const file = lstatSync(path, { throwIfNoEntry: false });
  return file && { inode: file.ino, bytes: readFileSync(path) };
}

it.each(['mismatch', 'middle', 'missing', 'legacy', 'torn header'])(
  'refuses %s history on every startup without changing either file',
  (failure) => {
    const { dir, files, configuration, history } = setup();
    files.append({ in: `c/${digest}`, digest, do: 'fixed', state: 'arrived', at });
    files.append({ in: `c/${digest}`, state: 'refused', at });
    const lines = readFileSync(history, 'utf8').split('\n');
    if (failure === 'mismatch' || failure === 'legacy') {
      const header = JSON.parse(lines[0]!);
      if (failure === 'mismatch') header.set = 'another';
      else header.version = 1;
      lines[0] = JSON.stringify(header);
    }
    if (failure === 'middle') lines.splice(2, 0, 'broken');
    if (failure === 'missing') renameSync(history, join(dir, 'old'));
    else writeFileSync(history, failure === 'torn header' ? '{' : lines.join('\n'));
    const before = [configuration, history].map(snapshot);
    for (const clock of [now, now + 86400000]) {
      expect(() => new ChannelFiles(dir, clock)).toThrow(/history/i);
      expect([configuration, history].map(snapshot)).toEqual(before);
    }
  }
);

it('does not rewrite history from a version it cannot interpret', () => {
  const { dir, history } = setup();
  const later = `${JSON.stringify({ ...JSON.parse(readFileSync(history, 'utf8')), version: 3 })}\n`;
  writeFileSync(history, later);
  expect(() => new ChannelFiles(dir, now)).toThrow('Unsupported Channel history version');
  expect(readFileSync(history, 'utf8')).toBe(later);
});

it('discards only an incomplete final line including a partial UTF-8 sequence', () => {
  const { dir, history } = setup();
  const original = readFileSync(history);
  appendFileSync(history, Buffer.from([123, 34, 0xf0, 0x9f]));
  const [first] = new ChannelFiles(dir, now).configuration.channels;
  expect(first && isProgramChannel(first) ? first.state : undefined).toBe('open');
  expect(readFileSync(history)).toEqual(original);
});

it('keeps work for a year and releases other receipts seven days after their last change unless still waiting', () => {
  const { dir, files } = setup();
  const work = `c/${digest}`;
  const other = `c/sha256:${'1'.repeat(64)}`;
  const waiting = `c/sha256:${'2'.repeat(64)}`;
  files.append({
    in: work,
    digest,
    do: 'work',
    channel: 'channel',
    binding: 'binding',
    generation: 1,
    request: 'request',
    state: 'arrived',
    at,
  });
  files.append({ in: work, state: 'started', answer: 'answer', at });
  for (const key of [other, waiting])
    files.append({ in: key, digest, do: 'fixed', state: 'arrived', at });
  const day = 86400000;
  files.compact(now + 6 * day, new Set());
  expect(files.history.inputs.size).toBe(3);
  files.compact(now + 8 * day, new Set([waiting]));
  expect(files.history.inputs.has(other)).toBe(false);
  expect(files.history.inputs.has(waiting)).toBe(true);
  files.compact(now + 365 * day, new Set());
  const recovered = new ChannelFiles(dir, now + 365 * day);
  expect([...recovered.history.inputs.keys()]).toEqual([work]);
  expect(recovered.history.inputs.get(work)?.receipt).toMatchObject({ digest, state: 'started' });
  recovered.configure({ ...recovered.configuration, connections: [], channels: [] });
  recovered.compact(now + 365 * day, new Set());
  expect(recovered.history.inputs.size).toBe(0);
});

it('rejects ambiguous places, cross-owner routes and an unconfirmed active end before publish', () => {
  const { dir, files } = setup();
  for (const channels of [
    [channel, { ...channel, id: 'other' }],
    [{ ...channel, owner: 'other' }],
    [{ ...channel, ends: [{ ...channel.ends[0], outside: null }, channel.ends[1]] }],
  ] satisfies ProgramChannel[][]) {
    expect(() => files.configure({ ...files.configuration, channels })).toThrow();
  }
  expect(new ChannelFiles(dir, now).configuration.channels).toEqual([channel]);
});

it('refuses later reads when an append cannot be confirmed', () => {
  const { files, dir, history } = setup();
  renameSync(history, join(dir, 'displaced'));
  expect(() =>
    files.append({ in: `c/${digest}`, digest, do: 'fixed', state: 'arrived', at })
  ).toThrow('confirm the write');
  expect(() => files.history).toThrow('requires inspection');
});
