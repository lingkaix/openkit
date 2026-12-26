// openkit-test-platform: posix

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it, vi } from 'vitest';
import { imitateDiscord } from '../test-support/programs/imitated-discord.js';
import { Confirmations } from './confirmation.js';
import { ChannelFiles } from './files.js';
import { Incoming } from './incoming.js';
import { OfficialPrograms } from './official-programs.js';
import { bundleProgram } from './programs/bundle.js';
import { Sessions } from './sessions.js';

function serve(files: ChannelFiles) {
  const sessions = new Sessions(files, Date.now());
  const incoming = new Incoming(
    files,
    new Confirmations(),
    async () => null,
    async () => 'later'
  );
  const programs = new OfficialPrograms({
    files,
    sessions,
    incoming,
    async next(connection, session) {
      if (files.history.attempts.has('notice')) return null;
      const claim = sessions.claim(connection, session, 'notice', null, Date.now());
      if (!claim || 'code' in claim) throw new Error('Missing test claim');
      return { number: 1, text: 'notice', place: '700', link: null };
    },
  });
  return programs;
}

it.each(['not-sent', 'sent'] as const)(
  'keeps a refused login held across restart and records the last send as %s',
  async (result) => {
    await using discord = await imitateDiscord();
    const root = mkdtempSync(join(tmpdir(), 'official-program-'));
    const script = join(root, 'discord.mjs');
    await bundleProgram('discord', script, {
      DISCORD_API: discord.api,
      DISCORD_GATEWAY: new URL(discord.gateway).origin,
    });
    const directory = join(root, 'channels');
    const files = new ChannelFiles(directory, Date.now());
    files.configure({
      ...files.configuration,
      connections: [
        {
          id: 'bot',
          program: 'discord',
          name: 'Chat',
          owner: { kind: 'server' },
          by: 'admin',
          account: '100',
          settings: {},
          enabled: true,
          held: null,
        },
      ],
    });
    const programs = serve(files);
    const descriptor = {
      file: pathToFileURL(script),
      credentials: vi.fn(() => ({ token: discord.token })),
      allowLogin: vi.fn(async () => true),
    };
    const child = programs.start('bot', descriptor);
    if (!child) throw new Error('Expected a new program');
    const sent = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    try {
      const gateway = await Promise.race([
        discord.connection(),
        child.exit.then(() => {
          throw new Error('Program ended before login');
        }),
      ]);
      await gateway.frame(2);
      discord.answer = async () => {
        sent.resolve();
        if (result === 'not-sent') return { status: 401 };
        await finish.promise;
        return { status: 200, body: { id: '900' } };
      };
      gateway.say({
        op: 0,
        s: 1,
        t: 'READY',
        d: {
          session_id: 'session',
          resume_gateway_url: discord.gateway,
          user: { id: '101', username: 'helper' },
        },
      });
      await sent.promise;
      if (result === 'sent') {
        gateway.close(4004);
        await gateway.closed;
        finish.resolve();
      }
      expect(await child.exit).toBe('exited');
      const session = files.history.last.get('bot');
      expect(session?.report?.state).toBe('stopped');
      expect(session?.sends.get(1)?.result?.state).toBe(result);
      expect(files.configuration.connections[0]?.held).toBe('login refused');
      expect(programs.start('bot', descriptor) === null).toBe(true);
      const reopened = new ChannelFiles(directory, Date.now());
      expect(serve(reopened).start('bot', descriptor) === null).toBe(true);
      expect(reopened.history.last.get('bot')?.sends.get(1)?.result?.state).toBe(result);
      expect(descriptor.credentials).toHaveBeenCalledOnce();
      expect(descriptor.allowLogin).toHaveBeenCalledOnce();
    } finally {
      finish.resolve();
      child.stopNow();
      await child.exit;
    }
  }
);
