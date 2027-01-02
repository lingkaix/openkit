// openkit-test-platform: posix

import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { createChannelHost } from './host.js';
import type { InboxItem } from './inbox.js';

let createHost: (
  path: string,
  core: Omit<Parameters<typeof createChannelHost>[1], 'inbox'> &
    Partial<Pick<Parameters<typeof createChannelHost>[1], 'inbox'>>
) => ReturnType<typeof createChannelHost>;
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
  const start: typeof createChannelHost = (
    await import(pathToFileURL(join(outdir, 'host.js')).href)
  ).createChannelHost;
  createHost = (path, core) =>
    start(path, {
      inbox: { workspaces: async () => [], attention: async () => [], release: async () => null },
      ...core,
    });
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
    await host.manage('open', input);
    // The poll that saw the cancelled confirmation answers with the next one, not with the first.
    const reply = await waiting;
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

async function openInbox(host: ReturnType<typeof createChannelHost>) {
  const { connection, key } = await host.manage('connection-add', add);
  if (!key) throw new Error('Expected an own key');
  const session = randomUUID();
  await host.request(key, start(session));
  const owner = 'person';
  const waiting = await host.manage('open', {
    owner,
    connection,
    inside: { kind: 'inbox', workspaces: null },
  });
  if ('refused' in waiting) throw new Error('Expected a waiting Channel');
  const pair = { place: 'destination', sender: 'recipient' };
  await host.request(
    key,
    frame('message', {
      session,
      ...pair,
      id: 'proof',
      text: waiting.code,
      time: new Date().toISOString(),
    })
  );
  const owned = { owner, id: waiting.channel };
  const change = await host.manage('confirm', { ...owned, answer: pair });
  if ('refused' in change) throw new Error('Expected confirmation');
  await host.manage('commit', { current: change.current, next: change.next, account: null });
  return {
    owned,
    pair,
    key,
    session,
    next: (signal?: AbortSignal) => host.request(key, poll(session), signal),
  };
}

it.each(['sent', 'refused', 'timeout'])(
  'keeps one turn per waiting Workspace across complete refreshes and new object identities (%s)',
  { timeout: 15_000 },
  async (outcome) => {
    let names = ['a', 'b', 'c'];
    const seen = new Set<string>();
    const checks: string[] = [];
    const first = Promise.withResolvers<void>();
    const host = createHost(root(), {
      reconcile: async () => {},
      allowed: async () => true,
      inbox: {
        workspaces: async () => names,
        attention: async (_, workspace) => {
          seen.add(workspace);
          return ['question:first', 'approval:second'].map((id) => ({
            workspace,
            generation: 1,
            id,
          }));
        },
        release: async (_, item) => {
          checks.push(item.workspace);
          if (checks.length === 1) {
            await first.promise;
            if (outcome === 'refused') return null;
          }
          return { link: null };
        },
      },
    });
    try {
      const { key, session, next, pair } = await openInbox(host);
      await vi.waitFor(() => expect(seen.size).toBe(3));
      let answer = next();
      await vi.waitFor(() => expect(checks).toEqual(['a']));
      names = ['d', 'c', 'b', 'a'];
      host.wake();
      await vi.waitFor(() => expect(seen.has('d')).toBe(true));
      for (const place of ['fixed-one', 'fixed-two']) {
        expect(
          await host.request(
            key,
            frame('message', {
              session,
              place,
              sender: 'visitor',
              id: place,
              text: 'hello',
              time: new Date().toISOString(),
            })
          )
        ).toHaveProperty('result');
      }
      if (outcome !== 'timeout') first.resolve();
      const order = ['a', 'b', 'c', 'd', 'fixed-one', 'a', 'b', 'c', 'd', 'fixed-two'];
      for (let number = outcome === 'sent' ? 1 : 2; number <= order.length; number++) {
        const reply = await answer;
        const send =
          reply && 'result' in reply && 'send' in reply.result ? reply.result.send : null;
        expect(send?.number).toBe(number);
        expect(send?.place === pair.place ? checks.at(-1) : send?.place).toBe(order[number - 1]);
        first.resolve(); // A late permission must not replace the send or close its number.
        if (number === order.length) break;
        host.wake();
        answer = host.request(
          key,
          frame('next', { session, after: number, outcome: { result: 'sent', text: null } })
        );
      }
      expect(checks).toEqual(['a', 'b', 'c', 'd', 'a', 'b', 'c', 'd']);
    } finally {
      first.resolve();
      await host.close();
    }
  }
);

it.each(['a', 'b'])('places C at repeat completion before a later request in %s', async (later) => {
  const ready = new Map([['a', ['approval:first']]]);
  const checks: string[] = [];
  const repeat = Promise.withResolvers<void>();
  const workspaces = vi.fn(async () => ['a', 'b', 'c']);
  const host = createHost(root(), {
    reconcile: async () => {},
    allowed: async () => true,
    inbox: {
      workspaces,
      attention: async (_, workspace) =>
        (ready.get(workspace) ?? []).map((id) => ({ workspace, generation: 1, id })),
      release: async (_, item) => {
        checks.push(item.workspace);
        if (checks.length === 2) await repeat.promise;
        return { link: null };
      },
    },
  });
  // The next scan cannot start until all results of the preceding scan have been applied.
  async function refresh() {
    const before = workspaces.mock.calls.length;
    await vi.waitFor(() => {
      host.wake();
      expect(workspaces.mock.calls.length).toBeGreaterThanOrEqual(before + 2);
    });
  }
  try {
    const { key, session, next } = await openInbox(host);
    expect(await next()).toMatchObject({ result: { send: { number: 1 } } });
    const again = next();
    await vi.waitFor(() => expect(checks).toEqual(['a', 'a']));
    ready.set('c', ['approval:waiting']);
    await refresh();
    repeat.resolve();
    expect(await again).toMatchObject({ result: { send: { number: 1 } } });
    ready.set(later, [...(ready.get(later) ?? []), 'question:later']);
    await refresh();
    for (const after of [1, 2]) {
      const report = frame('next', { session, after, outcome: { result: 'sent', text: null } });
      expect(await host.request(key, report)).toMatchObject({
        result: { send: { number: after + 1 } },
      });
    }
    expect(checks).toEqual(['a', 'a', 'c', later]);
  } finally {
    repeat.resolve();
    await host.close();
  }
});

it('rejects a positive repeat when its own source changes during the check', async () => {
  let generation = 1;
  const read = vi.fn(async (_: unknown, workspace: string) => [
    { workspace, generation, id: 'question:first' },
  ]);
  const hold = Promise.withResolvers<void>();
  const checks: string[] = [];
  const path = root();
  const host = createHost(path, {
    reconcile: async () => {},
    allowed: async () => true,
    inbox: {
      workspaces: async () => ['a', 'b'],
      attention: read,
      release: async (_, item) => {
        checks.push(item.workspace);
        if (checks.length === 2) await hold.promise;
        return { link: null };
      },
    },
  });
  try {
    const { next } = await openInbox(host);
    expect(await next()).toMatchObject({ result: { send: { number: 1 } } });
    const again = next();
    await vi.waitFor(() => expect(checks).toEqual(['a', 'a']));
    read.mockClear();
    generation++;
    host.wake();
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    hold.resolve();
    expect(await again).toMatchObject({ result: { send: { number: 2 } } });
    expect(checks).toEqual(['a', 'a', 'b']);
    const history = readFileSync(
      join(path, 'server', 'extensions', 'channels', 'messages.jsonl'),
      'utf8'
    );
    expect(
      history
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line).state)
    ).toContain('unknown');
  } finally {
    hold.resolve();
    await host.close();
  }
});

it('resumes the same claim when the worker exits during its first check', async () => {
  const path = root();
  const started = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<void>();
  let checks = 0;
  const open = () =>
    createHost(path, {
      reconcile: async () => {},
      allowed: async () => true,
      inbox: {
        workspaces: async () => ['a'],
        attention: async (_, workspace) => [{ workspace, generation: 1, id: 'question:first' }],
        release: async () => {
          if (++checks === 1) {
            started.resolve();
            await pending.promise;
          }
          return { link: null };
        },
      },
    });
  let host = open();
  try {
    const { next, key, session } = await openInbox(host);
    const interrupted = expect(next()).rejects.toThrow();
    await started.promise;
    await host.close();
    await interrupted;
    host = open();
    expect(await host.request(key, poll(session))).toMatchObject({
      result: { send: { number: 1 } },
    });
    expect(checks).toBe(2);
  } finally {
    pending.resolve();
    await host.close();
  }
});

it('rechecks an open number after a pause without letting unrelated wakes force a check', {
  timeout: 15_000,
}, async () => {
  let available = true;
  const release = vi.fn(async () => {
    if (!available) throw new Error('Unavailable');
    return { link: null };
  });
  const host = createHost(root(), {
    reconcile: async () => {},
    allowed: async () => true,
    inbox: {
      workspaces: async () => ['one', 'other'],
      attention: async (_, workspace) => [{ workspace, generation: 1, id: 'question:first' }],
      release,
    },
  });
  try {
    const { next } = await openInbox(host);
    const first = await next();
    expect(first).toMatchObject({ result: { send: { number: 1 } } });
    available = false;
    const repeat = next();
    await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(2));
    for (let i = 0; i < 10; i++) host.wake();
    available = true;
    const start = performance.now();
    expect(await repeat).toEqual(first);
    expect(performance.now() - start).toBeGreaterThan(3500);
    expect(release).toHaveBeenCalledTimes(3);
  } finally {
    await host.close();
  }
});

it('holds the poll through unchanged rereads and wakes for a different request in the same Workspace', async () => {
  const pending = [{ workspace: 'one', generation: 1, id: 'question:first' }];
  const attention = vi.fn(async () => [...pending]);
  const release = vi.fn(async (_channel: unknown, item: InboxItem) => {
    if (item.id === 'question:first') throw new Error('Unavailable');
    return { link: null };
  });
  const host = createHost(root(), {
    reconcile: async () => {},
    allowed: async () => true,
    inbox: { workspaces: async () => ['one'], attention, release },
  });
  try {
    const { next } = await openInbox(host);
    const held = next();
    await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
    attention.mockClear();
    host.wake();
    await vi.waitFor(() => expect(attention).toHaveBeenCalled());
    expect(release).toHaveBeenCalledOnce();
    pending.push({ workspace: 'one', generation: 1, id: 'question:second' });
    host.wake();
    expect(await held).toMatchObject({ result: { send: { number: 2 } } });
    expect(release.mock.calls.map(([, item]) => item.id)).toEqual([
      'question:first',
      'question:second',
    ]);
  } finally {
    await host.close();
  }
});

it('checks each inbox claim after the write, passes a held Workspace and withholds a repeat on pause', async () => {
  const path = root();
  const history = () =>
    readFileSync(join(path, 'server', 'extensions', 'channels', 'messages.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
  const checks: string[] = [];
  let pending = false;
  const read = vi.fn(async () => (pending ? ['held', 'free'] : []));
  let offerFree!: () => void;
  const selected = new Promise<void>((resolve) => {
    offerFree = resolve;
  });
  const release = vi.fn(async (_channel: unknown, item: InboxItem) => {
    checks.push(history().at(-1).state);
    if (item.workspace === 'held') {
      offerFree();
      throw new Error('Unavailable');
    }
    return { link: 'https://app.example.test/request' };
  });
  const host = createHost(path, {
    reconcile: async () => {},
    allowed: async () => true,
    inbox: {
      workspaces: read,
      attention: async (_, workspace) => {
        if (workspace === 'free') await selected;
        return [{ workspace, generation: 1, id: 'approval:pending' }];
      },
      release,
    },
  });
  try {
    const { owned, pair, next } = await openInbox(host);
    // The first scan saw nothing. The request was then stored, but its wake was lost.
    await vi.waitFor(() => expect(read).toHaveBeenCalled());
    read.mockClear();
    pending = true;
    const first = next();
    await Promise.all([
      first,
      vi.waitFor(() => expect(read).toHaveBeenCalled(), { timeout: 2000 }),
    ]);
    expect(release).toHaveBeenCalledTimes(2);
    const expected = {
      result: {
        send: {
          number: 2,
          place: pair.place,
          text: 'OpenKit needs your attention.',
          link: 'https://app.example.test/request',
        },
      },
    };
    expect(await first).toMatchObject(expected);
    expect(await next()).toMatchObject(expected);
    expect(checks).toEqual(['sending', 'sending', 'sending']);
    expect(history().filter((row) => row.state === 'sending')).toHaveLength(2);
    release.mockImplementationOnce(async () => {
      await host.manage('pause', owned);
      return { link: 'https://app.example.test/request' };
    });
    const stop = new AbortController();
    const held = next(stop.signal);
    // The record of an unknown outcome is the decision that the repeat is not handed out.
    await vi.waitFor(() => expect(history().at(-1).state).toBe('unknown'));
    stop.abort();
    await expect(held).rejects.toThrow();
  } finally {
    await host.close();
  }
});

it('repeats the same send only after the cancelled poll has finished its check', async () => {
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
    const replacement = next();
    await vi.waitFor(() => expect(allowed).toHaveBeenCalledTimes(3));
    // The replacement can authenticate, but cannot check this number concurrently.
    await host.manage('configuration', null);
    expect(allowed).toHaveBeenCalledTimes(3);
    resume(true);
    expect(JSON.stringify(await replacement) === JSON.stringify(initial)).toBe(true);
    expect(allowed).toHaveBeenCalledTimes(4);
  } finally {
    resume(true);
    await host.close();
  }
});

it('ends a queued fixed reply across an explicit account change even when neither account is named', async () => {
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
    // A reply that is still queued would come first, and for the earlier place.
    const later = { session: next, ...message, id: 'later', place: 'second' };
    expect(await host.request(key, frame('message', later))).toHaveProperty('result');
    expect(await host.request(key, poll(next))).toMatchObject({
      result: { send: { place: 'second' } },
    });
  } finally {
    await host.close();
  }
  const reopened = createHost(path, core);
  try {
    const last = (await reopened.manage('configuration', null)).connections[0];
    expect(last?.account).toBeNull();
    const copy = randomUUID();
    const input = (id: string, place = message.place) =>
      frame('message', { session: copy, ...message, id, place });
    expect(await reopened.request(key, start(copy, true, next))).toHaveProperty('result');
    expect(await reopened.request(key, input(message.id))).toHaveProperty('result');
    expect(await reopened.request(key, input('after', 'third'))).toHaveProperty('result');
    // The second place has its reply already, and the message that came again gets none.
    expect(await reopened.request(key, poll(copy))).toMatchObject({
      result: { send: { number: 1, place: 'third' } },
    });
  } finally {
    await reopened.close();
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

// These cases need the real time of the worker, so they wait at the same time.
describe.concurrent('the real hold of an empty poll', () => {
  it('keeps the turn across the poll deadline and ignores the late yes from the last check', {
    timeout: 40_000,
  }, async () => {
    const groups = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
    const checks: string[] = [];
    const host = createHost(root(), {
      reconcile: async () => {},
      allowed: async () => true,
      inbox: {
        workspaces: async () => groups,
        attention: async (_, workspace) =>
          ['question:first', 'question:second'].map((id) => ({ workspace, generation: 1, id })),
        release: async (_, item) => {
          checks.push(item.workspace);
          if (item.workspace === 'g') return { link: null };
          await new Promise((resolve) => setTimeout(resolve, 4500));
          return item.workspace === 'f' ? { link: null } : null;
        },
      },
    });
    try {
      const { next } = await openInbox(host);
      const start = performance.now();
      expect(await next()).toMatchObject({ result: { send: null } });
      expect(performance.now() - start).toBeGreaterThanOrEqual(24_000);
      expect(performance.now() - start).toBeLessThan(30_000);
      expect(await next()).toMatchObject({ result: { send: { number: 7 } } });
      expect(checks).toEqual(groups);
    } finally {
      await host.close();
    }
  });

  it('holds every empty poll for a minute of consecutive calls, including refused and inconclusive releases', {
    timeout: 80_000,
  }, async () => {
    const cases = ['idle', 'unavailable', 'refused', 'repeat unavailable', 'repeat refused'];
    await Promise.all(
      cases.map(async (mode) => {
        const repeat = mode.startsWith('repeat');
        let checks = 0;
        const host = createHost(root(), {
          reconcile: async () => {},
          allowed: async () => true,
          inbox: {
            workspaces: async () => ['one'],
            attention: async (_, workspace) =>
              mode === 'idle' ? [] : [{ workspace, generation: 1, id: 'question:first' }],
            release: async () => {
              checks++;
              if (repeat && checks === 1) return { link: null };
              if (mode.endsWith('unavailable')) throw new Error('Unavailable');
              return null;
            },
          },
        });
        try {
          const { next } = await openInbox(host);
          if (repeat) expect(await next()).toMatchObject({ result: { send: { number: 1 } } });
          const started = performance.now();
          const stop = AbortSignal.timeout(60_000);
          const replies: number[] = [];
          while (!stop.aborted && replies.length < 3) {
            const before = performance.now();
            try {
              const reply = await next(stop);
              expect(reply).toMatchObject({ result: { send: null } });
              replies.push(performance.now() - before);
            } catch (error) {
              if (!stop.aborted) throw error;
            }
          }
          expect(replies, mode).toHaveLength(2);
          for (const elapsed of replies) {
            expect(elapsed, mode).toBeGreaterThanOrEqual(24_000);
            expect(elapsed, mode).toBeLessThan(30_000);
          }
          expect(performance.now() - started, mode).toBeLessThan(62_000);
          if (mode === 'repeat unavailable') {
            expect(checks).toBeGreaterThan(1);
            expect(checks).toBeLessThanOrEqual(14);
          } else if (mode === 'idle') expect(checks).toBe(0);
          else if (repeat) expect(checks).toBe(2);
          else expect(checks).toBeLessThanOrEqual(2);
        } finally {
          await host.close();
        }
      })
    );
  });

  it('checks the current owner before accepting input and again after recording a fixed reply attempt', {
    timeout: 130_000,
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
      let refusedAt = 0;
      allowed.mockResolvedValueOnce(true).mockImplementationOnce(async () => {
        refusedAt = Date.now();
        return false;
      });
      await idlePoll(host, key, session);
      await idlePoll(host, key, session);
      const sent = await host.request(key, poll(session));
      expect(refusedAt).toBeGreaterThan(0);
      expect(Date.now() - refusedAt).toBeGreaterThanOrEqual(60_000);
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
      await idlePoll(host, key, session);
      expect(allowed).toHaveBeenCalledWith(
        expect.objectContaining({ id: connection, owner: add.owner, by: add.by })
      );
      for (const args of allowed.mock.calls) expect(args[0]).not.toHaveProperty('keyHash');
    } finally {
      await host.close();
    }
  });
});
