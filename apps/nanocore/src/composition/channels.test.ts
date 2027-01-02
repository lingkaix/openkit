// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { Manage } from '@openkit/channels';
import { ChannelResponseSchema } from '@openkit/protocol/channel';
import { Hono } from 'hono';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as management from '../channels/channel-management.js';
import * as exposure from '../route-exposure.js';
import { createChannelsModule } from './channels.js';
import type { CoreApp, CoreServices } from './core-module.js';

// Control the wait for Core facts. The HTTP handler, key checks, claims and worker are real.
const allowed = vi.fn(async () => true);
let manage: Manage;
let close: () => Promise<void>;
let app: CoreApp;
let connection: string;
let key: string;
let session: string;

beforeEach(async () => {
  vi.spyOn(exposure, 'requireRouteOn').mockResolvedValue(undefined);
  vi.spyOn(exposure, 'isRouteOn').mockResolvedValue(true);
  vi.spyOn(management, 'createChannelManagementModule').mockImplementation((_services, send) => {
    manage = send;
    const keys = { read: async () => async () => [], end: async () => {} };
    return { owner: 'Channels', allowed, reconcile: async () => {}, keys };
  });
  const dataRoot = mkdtempSync(join(tmpdir(), 'program-address-'));
  const shutdown = new AbortController().signal;
  const module = createChannelsModule({ dataRoot, shutdown } as CoreServices);
  close = module.stop!;
  app = new Hono();
  module.routes!(app, {});
  const added = await manage('connection-add', {
    name: 'First',
    owner: { kind: 'server' },
    program: 'own',
    by: 'admin',
  });
  if (!added.key) throw new Error('Expected a program key');
  key = added.key;
  connection = added.connection;
  session = randomUUID();
});
afterEach(async () => {
  await close();
  allowed.mockReset();
  vi.restoreAllMocks();
});

async function request(method: string, params: object) {
  const reply = await app.request('/api/channels/program', {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { session, ...params } }),
  });
  if (reply.status !== 200) return { status: reply.status, answer: null };
  return { status: reply.status, answer: ChannelResponseSchema.parse(await reply.json()) };
}
const initialize = () =>
  request('initialize', {
    protocolVersion: 1,
    replaces: null,
    program: { name: 'Test', version: '1' },
    capabilities: { input: false, textLimit: 2000 },
  });
const next = () => request('next', { after: 0, outcome: null });

function during(check: number, action: () => Promise<unknown>) {
  for (let i = 1; i < check; i++) allowed.mockResolvedValueOnce(true);
  allowed.mockImplementationOnce(async () => {
    await action();
    return true;
  });
}
const rename = () =>
  manage('connection-settings', { id: connection, name: 'Second', enabled: true });
async function stopped(action: () => Promise<unknown>) {
  await manage('connection-stop', { id: connection });
  try {
    await action();
  } finally {
    await manage('connection-go', { id: connection });
  }
}

for (const check of [1, 2]) {
  it(`keeps the key through a rename during request check ${check}`, async () => {
    during(check, rename);
    expect(await initialize()).toMatchObject({
      status: 200,
      answer: { result: { protocolVersion: 1 } },
    });
  });
  it(`reports connection_off, not an ended key, when disabled during request check ${check}`, async () => {
    during(check, () =>
      stopped(() =>
        manage('connection-settings', { id: connection, name: 'First', enabled: false })
      )
    );
    expect(await initialize()).toMatchObject({
      status: 200,
      answer: { error: { message: 'connection_off' } },
    });
  });
  it(`ends a replaced key during request check ${check}`, async () => {
    during(check, () => stopped(() => manage('connection-key', { id: connection, by: 'admin' })));
    expect((await initialize()).status).toBe(401);
  });
}

async function openDestination() {
  const waiting = await manage('open', {
    owner: 'person',
    connection,
    place: 'destination',
    inside: { kind: 'inbox', workspaces: null },
  });
  if ('refused' in waiting) throw new Error('Expected a confirmation');
  return waiting.channel;
}

it('ends the worker wait at the HTTP deadline without taking the next offer', async () => {
  expect((await initialize()).status).toBe(200);
  const deadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal);
  allowed.mockClear();
  const pending = next();
  await vi.waitFor(() => expect(allowed).toHaveBeenCalledTimes(2));
  expect(timeout).toHaveBeenCalledWith(29_000);
  timeout.mockRestore();
  deadline.abort();
  expect((await pending).status).toBe(503);
  const replacement = next();
  await vi.waitFor(() => expect(allowed).toHaveBeenCalledTimes(4));
  await openDestination();
  expect(await replacement).toMatchObject({
    status: 200,
    answer: { result: { send: { number: 1 } } },
  });
  expect(allowed).toHaveBeenCalledTimes(5);
});

it('releases the same numbered send and text after a rename during the final check of a repeat', async () => {
  expect((await initialize()).status).toBe(200);
  await openDestination();
  const first = await next();
  expect(first).toMatchObject({ status: 200, answer: { result: { send: { number: 1 } } } });
  during(3, rename);
  expect(isDeepStrictEqual(await next(), first)).toBe(true);
  expect(isDeepStrictEqual(await next(), first)).toBe(true);
});

it('withholds a confirmation cancelled during the release check', async () => {
  expect((await initialize()).status).toBe(200);
  const id = await openDestination();
  during(3, () => manage('close', { id, owner: 'person' }));
  expect(await next()).toMatchObject({ status: 200, answer: { result: { send: null } } });
});
