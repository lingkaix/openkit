// openkit-test-platform: posix

import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { ChannelFiles } from './files.js';
import { Incoming } from './incoming.js';
import { ProgramRuntime } from './program-runtime.js';
import { Sessions } from './sessions.js';

const frame = (method: string, params: object) =>
  Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }));
const initialize = (session: string, replaces: string | null) =>
  frame('initialize', {
    session,
    replaces,
    protocolVersion: 1,
    program: { name: 'test', version: '1' },
    capabilities: { input: true, textLimit: 2000 },
  });
async function openSend() {
  const files = new ChannelFiles(mkdtempSync(join(tmpdir(), 'channel-runtime-')), Date.now());
  const sessions = new Sessions(files, Date.now());
  const next = vi.fn().mockResolvedValue(null);
  const runtime = new ProgramRuntime(
    {
      files,
      sessions,
      next,
      incoming: new Incoming(
        files,
        sessions.confirmations,
        async () => null,
        async () => 'later'
      ),
    },
    async () => true
  );
  const { connection: id, key } = await runtime.manage('connection-add', {
    program: 'own',
    name: 'Chat',
    owner: { kind: 'server' },
    by: 'admin',
  });
  if (!key) throw new Error('Expected a key for an own program');
  const session = randomUUID();
  expect(await runtime.request(key, initialize(session, null))).toHaveProperty('result');
  const claim = sessions.claim(id, session, 'notice', null, Date.now());
  if (!claim || 'code' in claim) throw new Error('Expected a claim');
  return { id, key, session, runtime, files, next };
}

it('blocks a takeover with the old key during a change, but accepts the outstanding result', async () => {
  const { id, key, session, runtime, files, next } = await openSend();
  const takeover = initialize(randomUUID(), session);
  const waited = runtime.manage('connection-stop', { id });
  expect(await runtime.request(key, takeover)).toMatchObject({
    error: { code: -32004, message: 'later' },
  });
  expect(files.history.last.get(id)?.start.session).toBe(session);
  expect(
    await runtime.request(
      key,
      frame('next', { session, after: 1, outcome: { result: 'sent', text: null } })
    )
  ).toMatchObject({ result: { send: null } });
  expect(next).not.toHaveBeenCalled();
  await waited;
  // The old key stays blocked until Core has checked the rights and stored or refused the change.
  expect(await runtime.request(key, takeover)).toMatchObject({ error: { code: -32004 } });
  const changed = await runtime.manage('connection-key', { id, by: 'admin' });
  await runtime.manage('connection-go', { id });
  if (!('key' in changed)) throw new Error('Expected a replacement');
  expect(files.history.last.get(id)?.sends.get(1)?.result?.state).toBe('sent');
  expect(await runtime.request(key, takeover)).toBeNull();
  expect(await runtime.request(key, Buffer.from('{'))).toBeNull();
  expect(await runtime.request(changed.key, takeover)).toHaveProperty('result');
});

it('shows no use of a new key, also before its program may start', async () => {
  const { id, key, session, runtime } = await openSend();
  const outcome = { result: 'sent', text: null };
  vi.useFakeTimers();
  try {
    const empty = runtime.request(key, frame('next', { session, after: 1, outcome }));
    await vi.advanceTimersByTimeAsync(25_000);
    expect(await empty).toMatchObject({ result: { send: null } });
  } finally {
    vi.useRealTimers();
  }
  const shown = async () => {
    const { connections } = await runtime.manage('list', { user: 'person' });
    const { keyId, lastRequestAt } = connections[0]!;
    return { keyId, lastRequestAt };
  };
  const first = await shown();
  expect(first.lastRequestAt).not.toBeNull();
  await runtime.manage('connection-stop', { id });
  await runtime.manage('connection-key', { id, by: 'admin' });
  const second = await shown();
  expect(second.keyId).not.toBe(first.keyId);
  expect(second.lastRequestAt).toBeNull();
  await runtime.manage('connection-go', { id });
  expect(await shown()).toEqual(second);
});

it('answers a pending poll when a key is replaced without waiting for discovery', async () => {
  const { id, key, session, runtime, next } = await openSend();
  const blocked = Promise.withResolvers<null>();
  next.mockReturnValueOnce(blocked.promise);
  const poll = runtime.request(
    key,
    frame('next', { session, after: 1, outcome: { result: 'sent', text: null } })
  );
  await vi.waitFor(() => expect(next).toHaveBeenCalledOnce());
  await runtime.manage('connection-stop', { id });
  await runtime.manage('connection-key', { id, by: 'admin' });
  await runtime.manage('connection-go', { id });
  try {
    expect(
      await Promise.race([poll, new Promise((resolve) => setImmediate(() => resolve('waiting')))])
    ).toMatchObject({ result: { send: null } });
  } finally {
    blocked.resolve(null);
  }
});

it('ends an unreported send as unknown after five seconds without admitting another request', async () => {
  vi.useFakeTimers();
  try {
    const { id, key, session, runtime, files } = await openSend();
    const waited = runtime.manage('connection-stop', { id });
    await vi.advanceTimersByTimeAsync(4999);
    expect(files.history.last.get(id)?.open).toBeDefined();
    expect(await runtime.request(key, initialize(randomUUID(), session))).toMatchObject({
      error: { code: -32004 },
    });
    await vi.advanceTimersByTimeAsync(1);
    expect(await waited).toBe(true);
    await runtime.manage('connection-settings', { id, name: 'Chat', enabled: false });
    await runtime.manage('connection-go', { id });
    expect(files.history.last.get(id)?.sends.get(1)?.result?.state).toBe('unknown');
    expect(await runtime.request(key, initialize(randomUUID(), session))).toMatchObject({
      error: { code: -32006 },
    });
  } finally {
    vi.useRealTimers();
  }
});
