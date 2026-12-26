// openkit-test-platform: posix

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { Confirmations } from './confirmation.js';
import { ChannelFiles } from './files.js';
import { Incoming } from './incoming.js';
import { OfficialPrograms } from './official-programs.js';
import { startProgram } from './program-process.js';
import { Sessions } from './sessions.js';

vi.mock('./program-process.js', () => ({ startProgram: vi.fn() }));

function startPair() {
  const now = Date.now();
  const files = new ChannelFiles(mkdtempSync(join(tmpdir(), 'channel-pair-')), now);
  files.configure({
    ...files.configuration,
    connections: ['a', 'b'].map((id) => ({
      id,
      name: id,
      program: 'discord',
      owner: { kind: 'server' },
      by: 'admin',
      settings: {},
      account: null,
      enabled: true,
      held: null,
    })),
  });
  const programs = new OfficialPrograms({
    files,
    sessions: new Sessions(files, now),
    incoming: new Incoming(
      files,
      new Confirmations(),
      async () => null,
      async () => 'later'
    ),
    next: async () => null,
  });
  function start(id: string) {
    const closed = Promise.withResolvers<'exited'>();
    const stopNow = vi.fn(() => closed.resolve('exited'));
    const write = vi.fn(() => true);
    const credentials = vi.fn(() => ({}));
    const spawn = vi.mocked(startProgram);
    spawn.mockReturnValueOnce({ exit: closed.promise, stopNow, close: stopNow, write });
    const child = programs.start(id, {
      file: new URL('file:///test.mjs'),
      credentials,
      allowLogin: async () => true,
    });
    const receive = spawn.mock.lastCall?.[2];
    if (!child || !receive) throw new Error('Expected a started program');
    const send = async (method: string, params: object) => {
      receive(
        Buffer.from(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method,
            params: { session: child.session, ...params },
          })
        )
      );
      await setImmediate();
    };
    const initialize = () =>
      send('initialize', {
        protocolVersion: 1,
        replaces: null,
        program: { name: 'test', version: '1' },
        capabilities: { input: true, textLimit: 2000 },
      });
    return { initialize, send, write, stopNow, credentials };
  }
  return { files, first: start('a'), second: start('b') };
}

it.each([{ enabled: false }, { held: 'login refused' }])(
  'bounds the last report wait for an unavailable connection: %o',
  async (change) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { files, first, second } = startPair();
    try {
      await first.initialize();
      files.configure({
        ...files.configuration,
        connections: files.configuration.connections.map((c) =>
          c.id === 'a' ? { ...c, ...change } : c
        ),
      });
      // The deadline starts with the write, even if the program has no request in flight.
      await vi.advanceTimersByTimeAsync(9999);
      await first.send('status', { report: 1, state: 'problem', text: 'login refused' });
      expect(first.stopNow).not.toHaveBeenCalled();
      await first.send('status', { report: 2, state: 'problem', text: 'login refused' });
      await vi.advanceTimersByTimeAsync(1);
      expect(first.stopNow).toHaveBeenCalledOnce();
      expect(second.stopNow).not.toHaveBeenCalled();
    } finally {
      first.stopNow();
      second.stopNow();
      vi.useRealTimers();
    }
  }
);

it.each(['ready', 'refusal'] as const)(
  'another program reporting %s cannot cancel an unchanged start',
  async (state) => {
    const { first, second } = startPair();
    await first.initialize();
    await first.send(
      'status',
      state === 'ready'
        ? { report: 1, state, account: { id: 'first', name: 'First' } }
        : { report: 1, state: 'problem', text: 'login refused' }
    );
    expect(first.write).toHaveBeenCalledTimes(2);
    await second.initialize();
    expect(second.stopNow).not.toHaveBeenCalled();
    expect(second.credentials).toHaveBeenCalledOnce();
    expect(second.write).toHaveBeenCalledOnce();
    first.stopNow();
    second.stopNow();
  }
);

it.each([{ name: 'changed' }, { enabled: false }, { held: 'login refused' }])(
  'does not provide credentials to a changed or unavailable program',
  async (change) => {
    const { files, first, second } = startPair();
    files.configure({
      ...files.configuration,
      connections: files.configuration.connections.map((c) =>
        c.id === 'b' ? { ...c, ...change } : c
      ),
    });
    await second.initialize();
    expect(second.credentials).not.toHaveBeenCalled();
    expect(second.stopNow.mock.calls.length + second.write.mock.calls.length).toBe(1);
    first.stopNow();
    second.stopNow();
  }
);
