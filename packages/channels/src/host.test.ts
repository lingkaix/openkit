// openkit-test-platform: posix

import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { beforeAll, expect, it, vi } from 'vitest';
import type { createChannelHost } from './host.js';

let createHost: typeof createChannelHost;
beforeAll(async () => {
  // Workers do not inherit Vitest's TypeScript loader. Exercise both real entries together.
  const outdir = mkdtempSync(join(tmpdir(), 'channel-worker-code-'));
  await build({
    entryPoints: ['host', 'worker'].map((file) =>
      fileURLToPath(new URL(`./${file}.ts`, import.meta.url))
    ),
    outdir,
    bundle: true,
    platform: 'node',
    target: 'node24',
    format: 'esm',
  });
  createHost = (await import(pathToFileURL(join(outdir, 'host.js')).href)).createChannelHost;
});
const root = () => mkdtempSync(join(tmpdir(), 'channel-worker-'));
const add = { owner: { kind: 'server' }, program: 'own', by: 'person', name: 'Chat' } as const;
const frame = (method: string, params: object) =>
  Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }));
const start = (session: string, input = true, replaces: string | null = null) =>
  frame('initialize', {
    protocolVersion: 1,
    session,
    replaces,
    program: { name: 'example', version: '1' },
    capabilities: { input, textLimit: 2000 },
  });
const poll = (session: string) => frame('next', { session, after: 0, outcome: null });

it('shares the worker between management and authenticated requests, including reentrant reconciliation', async () => {
  const path = root();
  const session = randomUUID();
  const reconcile = vi.fn(async () => {
    const saved = await host.manage('configuration', null);
    expect(saved.connections[0]?.account).toBe('account');
  });
  const host = createHost(path, { reconcile, allowed: async () => true });
  const dir = join(path, 'server', 'extensions', 'channels');
  let key: string;
  try {
    expect(await host.manage('configuration', null)).toEqual({ channels: [], connections: [] });
    expect(await host.authenticate('invalid')).toBe(false);
    expect(existsSync(dir)).toBe(false);
    const added = await host.manage('connection-add', add);
    if (!added.key) throw new Error('Expected an own key');
    key = added.key;
    expect(await host.authenticate(key)).toBe(true);
    expect(await host.request('invalid', Buffer.from('{'))).toBeNull();
    expect(await host.request(key, Buffer.from('{'))).toMatchObject({ error: { code: -32700 } });
    expect(await host.request(key, start(session))).toHaveProperty('result');
    const ready = frame('status', {
      session,
      report: 1,
      state: 'ready',
      account: { id: 'account', name: 'Chat' },
    });
    for (let i = 0; i < 2; i++) expect(await host.request(key, ready)).toHaveProperty('result');
    expect(reconcile).toHaveBeenCalledOnce();
    const opened = await host.manage('open', {
      owner: 'person',
      connection: added.connection,
      inside: { kind: 'inbox', workspaces: null },
    });
    expect('channel' in opened).toBe(true);
    const view = await host.manage('list', { user: 'person' });
    expect(view.channels[0]?.expiresAt).not.toBeNull();
  } finally {
    await host.close();
  }
  const restarted = createHost(path, { reconcile, allowed: async () => true });
  try {
    const view = await restarted.manage('list', { user: 'person' });
    expect(view.channels[0]?.expiresAt).toBeNull();
    expect(await restarted.request(key, start(session))).toHaveProperty('result');
  } finally {
    await restarted.close();
  }
  writeFileSync(join(dir, 'channels.json'), '{');
  const damaged = createHost(path, { reconcile, allowed: async () => true });
  try {
    await expect(damaged.manage('configuration', null)).rejects.toThrow('Channel');
  } finally {
    await damaged.close();
  }
});

it.each([true, false])(
  'ends only old-direction confirmations on a successful takeover (initial input: %s)',
  async (input) => {
    const host = createHost(root(), { reconcile: async () => {}, allowed: async () => true });
    try {
      const { connection, key } = await host.manage('connection-add', add);
      if (!key) throw new Error('Expected an own key');
      const owner = 'person';
      const inside = { kind: 'inbox', workspaces: null } as const;
      const session = randomUUID();
      const initialize = (id: string, direction: boolean, replaces: string | null) =>
        host.request(key, start(id, direction, replaces));
      expect(await initialize(session, input, null)).toHaveProperty('result');
      const open = async (place: string, after: number) => {
        const waiting = await host.manage('open', {
          owner,
          connection,
          inside,
          ...(!input && { place }),
        });
        if ('refused' in waiting) throw new Error('Expected a waiting Channel');
        const pair = { place, sender: place };
        if (input) {
          const params = {
            session,
            id: place,
            ...pair,
            text: waiting.code,
            time: new Date().toISOString(),
          };
          expect(await host.request(key, frame('message', params))).toHaveProperty('result');
          return { id: waiting.channel, owner, answer: pair };
        }
        const outcome = after ? { result: 'sent', text: null } : null;
        const reply = await host.request(key, frame('next', { session, after, outcome }));
        const send =
          reply && 'result' in reply && 'send' in reply.result ? reply.result.send : null;
        const code = send?.text.match(/okc_[\w-]+/u)?.[0];
        if (!code || send?.place !== place)
          throw new Error('Expected a confirmation for this destination');
        return { id: waiting.channel, owner, answer: code };
      };
      const first = await open('first', 0);
      const second = await open('second', 1);
      const read = async () => (await host.manage('list', { user: owner })).channels;
      const before = await read();
      expect(before[1]?.outside).toEqual({ place: 'second', sender: 'second' });
      expect(before[1]?.expiresAt).toEqual(expect.any(String));
      expect(await initialize(randomUUID(), !input, null)).toHaveProperty('error');
      const same = randomUUID();
      expect(await initialize(same, input, session)).toHaveProperty('result');
      expect(await read()).toEqual(before);
      const confirmed = await host.manage('confirm', first);
      if ('refused' in confirmed) throw new Error('Same direction must keep the proof');
      expect(
        await host.manage('commit', {
          current: confirmed.current,
          next: confirmed.next,
          account: null,
        })
      ).toBe(true);
      const opened = (await read())[0];
      expect(opened?.state).toBe('open');
      const opposite = randomUUID();
      expect(await initialize(opposite, !input, same)).toHaveProperty('result');
      expect((await read())[1]).toMatchObject({ state: 'waiting', outside: null, expiresAt: null });
      expect(await initialize(randomUUID(), input, opposite)).toHaveProperty('result');
      const after = await read();
      expect(after[0]).toEqual(opened);
      expect(after[1]).toMatchObject({ state: 'waiting', outside: null, expiresAt: null });
      expect(await host.manage('confirm', second)).toEqual({ refused: 'wrong-answer' });
    } finally {
      await host.close();
    }
  }
);

it('refuses a key replaced during the owner check and never releases a cancelled confirmation', async () => {
  const allowed = vi.fn(async () => true);
  const host = createHost(root(), { reconcile: async () => {}, allowed });
  const hold = () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<boolean>();
    allowed.mockImplementationOnce(async () => {
      entered.resolve();
      return release.promise;
    });
    return { entered: entered.promise, resume: () => release.resolve(true) };
  };
  try {
    const { connection, key } = await host.manage('connection-add', add);
    if (!key) throw new Error('Expected an own key');
    const first = hold();
    const abandoned = host.request(key, start(randomUUID()));
    await first.entered;
    await host.manage('connection-stop', { id: connection });
    const changed = await host.manage('connection-key', { id: connection, by: 'person' });
    await host.manage('connection-go', { id: connection });
    first.resume();
    expect(await abandoned).toBeNull();
    if (!('key' in changed)) throw new Error('Expected a new key');
    const session = randomUUID();
    expect(await host.request(changed.key, start(session, false))).toHaveProperty('result');
    const input = {
      owner: 'person',
      connection,
      place: 'destination',
      inside: { kind: 'inbox', workspaces: null },
    } as const;
    const opened = await host.manage('open', input);
    if (!('channel' in opened)) throw new Error('Expected a waiting confirmation');
    allowed.mockResolvedValueOnce(true);
    const last = hold();
    const waiting = host.request(changed.key, poll(session));
    await last.entered;
    await host.manage('close', { id: opened.channel, owner: input.owner });
    last.resume();
    expect(await waiting).toMatchObject({ result: { send: null } });
    await host.manage('open', input);
    const reply = await host.request(changed.key, poll(session));
    const send = reply && 'result' in reply && 'send' in reply.result ? reply.result.send : null;
    expect(send?.number).toBe(2);
    expect(send?.place).toBe(input.place);
    expect(send?.text.startsWith('Your OpenKit confirmation code is ')).toBe(true);
  } finally {
    await host.close();
  }
});

it.each(['poll', 'offer'])(
  'orders cancellation before the very next %s on the same session',
  async (first) => {
    const allowed = vi.fn(async () => true);
    const host = createHost(root(), { reconcile: async () => {}, allowed });
    try {
      const { connection, key } = await host.manage('connection-add', add);
      if (!key) throw new Error('Expected an own key');
      const session = randomUUID();
      const observed = async () =>
        (await host.manage('list', { user: 'person' })).connections[0]?.lastRequestAt;
      expect(await host.request(key, start(session, false))).toHaveProperty('result');
      const before = await observed();
      await vi.waitFor(() => expect(Date.now()).toBeGreaterThan(Date.parse(before ?? '')));
      const request = new AbortController();
      const abandoned = host.request(key, poll(session), request.signal);
      await vi.waitFor(async () => expect(await observed()).not.toBe(before));
      request.abort();
      await expect(abandoned).rejects.toThrow();
      // No timer or round trip between cancellation and the first new command.
      allowed.mockClear();
      const pending = first === 'poll' ? host.request(key, poll(session)) : undefined;
      await host.manage('open', {
        owner: 'person',
        connection,
        place: 'destination',
        inside: { kind: 'inbox', workspaces: null },
      });
      if (!pending) expect(allowed).not.toHaveBeenCalled();
      const answer = await (pending ?? host.request(key, poll(session)));
      const send =
        answer && 'result' in answer && 'send' in answer.result ? answer.result.send : null;
      expect(send?.number).toBe(1);
      expect(allowed).toHaveBeenCalledTimes(2); // Authentication and release, both for the replacement.
    } finally {
      await host.close();
    }
  }
);

it('repeats the same send immediately after cancelling a held repeat', async () => {
  const allowed = vi.fn(async () => true);
  const host = createHost(root(), { reconcile: async () => {}, allowed });
  let resume!: (value: boolean) => void;
  const held = new Promise<boolean>((resolve) => {
    resume = resolve;
  });
  try {
    const { connection, key } = await host.manage('connection-add', add);
    if (!key) throw new Error('Expected an own key');
    const session = randomUUID();
    expect(await host.request(key, start(session, false))).toHaveProperty('result');
    await host.manage('open', {
      owner: 'person',
      connection,
      place: 'destination',
      inside: { kind: 'inbox', workspaces: null },
    });
    const next = (signal?: AbortSignal) => host.request(key, poll(session), signal);
    const initial = await next();
    expect(
      initial && 'result' in initial && 'send' in initial.result && initial.result.send?.number
    ).toBe(1);
    allowed.mockClear().mockResolvedValueOnce(true).mockReturnValueOnce(held);
    const request = new AbortController();
    const repeat = next(request.signal);
    await vi.waitFor(() => expect(allowed).toHaveBeenCalledTimes(2));
    request.abort();
    await expect(repeat).rejects.toThrow();
    expect(JSON.stringify(await next()) === JSON.stringify(initial)).toBe(true);
  } finally {
    resume(true);
    await host.close();
  }
});

/** A real idle worker holds the request for 25 seconds, inside the program's 30-second budget. */
async function idlePoll(host: ReturnType<typeof createChannelHost>, key: string, session: string) {
  const started = performance.now();
  expect(await host.request(key, poll(session))).toMatchObject({ result: { send: null } });
  const elapsed = performance.now() - started;
  expect(elapsed).toBeGreaterThanOrEqual(24_000);
  expect(elapsed).toBeLessThan(30_000);
}

it('ends a queued fixed reply across an explicit account change even when neither account is named', {
  timeout: 65_000,
}, async () => {
  const path = root();
  const core = { reconcile: async () => {}, allowed: async () => true };
  const host = createHost(path, core);
  const session = randomUUID();
  const next = randomUUID();
  const message = {
    id: 'before',
    place: 'room',
    sender: 'visitor',
    text: 'Hi',
    time: new Date().toISOString(),
  };
  const { connection: id, key } = await host.manage('connection-add', add);
  if (!key) throw new Error('Expected an own key');
  try {
    expect(await host.request(key, start(session))).toHaveProperty('result');
    expect(await host.request(key, frame('message', { session, ...message }))).toHaveProperty(
      'result'
    );
    expect(await host.manage('connection-stop', { id })).toBe(true);
    expect(await host.manage('connection-account', { id })).toBe(true);
    await host.manage('connection-go', { id });
    expect(await host.request(key, start(next, true, session))).toHaveProperty('result');
    await idlePoll(host, key, next);
  } finally {
    await host.close();
  }
  const reopened = createHost(path, core);
  try {
    const last = (await reopened.manage('configuration', null)).connections[0];
    expect(last?.account).toBeNull();
    const copy = randomUUID();
    const input = (id: string) => frame('message', { session: copy, ...message, id });
    expect(await reopened.request(key, start(copy, true, next))).toHaveProperty('result');
    expect(await reopened.request(key, input(message.id))).toHaveProperty('result');
    await idlePoll(reopened, key, copy);
    expect(await reopened.request(key, input('after'))).toHaveProperty('result');
    expect(await reopened.request(key, poll(copy))).toMatchObject({
      result: { send: { number: 1 } },
    });
  } finally {
    await reopened.close();
  }
});

it('checks the current owner before accepting input and again after recording a fixed reply attempt', {
  timeout: 35_000,
}, async () => {
  const allowed = vi.fn(async (_connection: unknown) => true);
  const host = createHost(root(), { reconcile: async () => {}, allowed });
  try {
    const { connection, key } = await host.manage('connection-add', add);
    if (!key) throw new Error('Expected an own key');
    const session = randomUUID();
    allowed.mockResolvedValueOnce(false);
    expect(await host.request(key, start(session))).toBeNull();
    expect(await host.request(key, start(session))).toHaveProperty('result');
    expect(
      await host.request(
        key,
        frame('message', {
          session,
          id: 'blank',
          sender: 'visitor',
          place: 'place',
          time: new Date().toISOString(),
          text: '',
        })
      )
    ).toHaveProperty('result');
    allowed.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect(await host.request(key, poll(session))).toMatchObject({ result: { send: null } });
    const sent = await host.request(key, poll(session));
    expect(sent).toMatchObject({
      result: {
        send: {
          number: 2,
          place: 'place',
          text: 'This place is not connected to an agent. Open My channels in the App.',
        },
      },
    });
    allowed.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect(await host.request(key, poll(session))).toMatchObject({ result: { send: null } });
    await idlePoll(host, key, session);
    expect(allowed).toHaveBeenCalledWith(
      expect.objectContaining({ id: connection, owner: add.owner, by: add.by })
    );
    for (const args of allowed.mock.calls) expect(args[0]).not.toHaveProperty('keyHash');
  } finally {
    await host.close();
  }
});
