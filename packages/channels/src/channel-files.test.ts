// openkit-test-platform: posix
import { appendFileSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { ChannelFiles } from './files.js';

const now = Date.parse('2026-12-25T01:00:00Z');
const at = new Date(now).toISOString();
const digest = `sha256:${'0'.repeat(64)}`;
const channel = {
  id: 'channel',
  binding: 'binding',
  owner: 'person',
  connection: 'c',
  outside: { place: 'chat', sender: 'person' },
  inside: { kind: 'agent', workspace: 'work', thread: 'thread', target: 'agent' },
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
  writeFileSync(configuration, '{"version":2}');
  expect(() => new ChannelFiles(dir, now)).toThrow('configuration unavailable');
  expect(readFileSync(history)).toEqual(original);
});

it.each(['mismatch', 'middle', 'missing'])(
  'pauses on %s history and preserves the recovery cut across further restarts',
  (failure) => {
    const { dir, history } = setup();
    if (failure === 'mismatch')
      writeFileSync(history, '{"version":1,"set":"another","workAfter":null}\n');
    if (failure === 'middle') appendFileSync(history, 'broken\n{}\n');
    if (failure === 'missing') renameSync(history, join(dir, 'old'));
    for (const clock of [now, now + 86400000]) {
      const reloaded = new ChannelFiles(dir, clock);
      expect(reloaded.configuration.channels[0]?.state).toBe('paused');
      expect(reloaded.workAfter).toBe(new Date(now + 300000).toISOString());
    }
  }
);

it('does not rewrite history from a version it cannot interpret', () => {
  const { dir, history } = setup();
  const later = '{"version":2,"set":"another"}\n';
  writeFileSync(history, later);
  expect(() => new ChannelFiles(dir, now)).toThrow('Unsupported Channel history version');
  expect(readFileSync(history, 'utf8')).toBe(later);
});

it('discards only an incomplete final line including a partial UTF-8 sequence', () => {
  const { dir, history } = setup();
  const original = readFileSync(history);
  appendFileSync(history, Buffer.from([123, 34, 0xf0, 0x9f]));
  expect(new ChannelFiles(dir, now).configuration.channels[0]?.state).toBe('open');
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
    [{ ...channel, outside: null }],
  ]) {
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
