import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import {
  connect as connectHttp2,
  createServer as createHttp2Server,
  constants as http2Constants,
} from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getRequestListener } from '@hono/node-server';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import type { AuthVariables } from '../auth/middleware.js';
import {
  createNanoHostTransportSessionAuthority,
  readNanoHostPhysicalConnectionContext,
} from '../auth/nanohost-transport-session.js';
import type { AdmittedNanoHostTransportStorage } from '../storage/nanohost-transport-owner.js';
import { openNanoHostTestOwner } from '../test-support/nanohost-owner.js';
import { testNanoHostReadiness } from '../test-support/nanohost-readiness.js';
import { closeTestCoreDb, createTestCoreDb } from '../test-support/store.js';
import type { NanoHostHarnessResult } from './nanohost-harness.js';
import type { AllocateNanoHostRuntimeTargetConnectionGenerationInput } from './nanohost-runtime-target.js';
import {
  createNanoHostSessionDispatch,
  registerNanoHostSessionEffectRoutes,
  registerNanoHostSessionSemanticRoutes,
} from './nanohost-session-dispatch.js';

/** Stock canonical physical Epochs. Same vectors as the native environment and S6 witnesses. */
const EPOCH_A = 'hepoch_019af584-0000-7abc-8123-456789abcdef';

function allocateDispatchTarget(
  fixture: ReturnType<typeof openNanoHostTestOwner>,
  {
    targetId,
    identityId,
    deploymentId,
    observedAt,
  }: AllocateNanoHostRuntimeTargetConnectionGenerationInput
) {
  return fixture.transition({ kind: 'allocate', targetId, identityId, deploymentId, observedAt });
}

async function privateLoginDispatchFixture(
  options: Pick<
    Parameters<typeof registerNanoHostSessionSemanticRoutes>[0],
    'harnessResultSettled'
  > & {
    readonly withNativeStorage?: (
      storage: AdmittedNanoHostTransportStorage
    ) => AdmittedNanoHostTransportStorage;
  } = {}
) {
  const root = mkdtempSync(join(tmpdir(), 'openkit-private-login-dispatch-'));
  const nanoHost = openNanoHostTestOwner();
  const coreDb = createTestCoreDb(root);
  const nativeStorage = options.withNativeStorage?.(nanoHost.storage) ?? nanoHost.storage;
  const authority = createNanoHostTransportSessionAuthority();
  const dispatch = createNanoHostSessionDispatch({ coreDb, sessionAuthority: authority });
  const target = {
    deploymentId: 'private-login',
    identityId: 'private-login',
    targetId: 'private-login',
  };
  const epoch = EPOCH_A;
  const app = new Hono<{ Variables: AuthVariables }>();
  let forwarded = 0;
  app.post('/api/worker-control/harness/login', (c) => {
    forwarded++;
    return c.body(null, 418);
  });
  registerNanoHostSessionSemanticRoutes({
    app,
    coreDb,
    dispatch,
    nanoHostConfig: target,
    nativeStorage: {
      state: 'ready',
      value: nativeStorage,
    },
    ...(options.harnessResultSettled ? { harnessResultSettled: options.harnessResultSettled } : {}),
  });
  if (options.withNativeStorage) registerNanoHostSessionEffectRoutes({ app, dispatch });
  const listener = getRequestListener(app.fetch);
  let physicalConnection: object | undefined;
  let nextGeneration = 1;
  const admittedConnections = new WeakSet<object>();
  const server = createHttp2Server((request, response) => {
    const connection = readNanoHostPhysicalConnectionContext(request);
    if (!connection) throw new Error('Native fixture H2 identity is missing.');
    if (!admittedConnections.has(connection)) {
      admittedConnections.add(connection);
      physicalConnection = connection;
      authority.admit({
        connectionGeneration: nextGeneration,
        identityId: target.identityId,
        physicalConnection: connection,
      });
    }
    void listener(request, response);
  });
  let client: ReturnType<typeof connectHttp2> | undefined;
  const clients: ReturnType<typeof connectHttp2>[] = [];
  let closing: Promise<void> | undefined;
  const close = () => {
    closing ??= (async () => {
      for (const session of clients.splice(0)) session.destroy();
      client = undefined;
      try {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      } finally {
        closeTestCoreDb(coreDb);
        rmSync(root, { recursive: true, force: true });
      }
    })();
    return closing;
  };
  try {
    await allocateDispatchTarget(nanoHost, {
      ...target,
      observedAt: new Date().toISOString(),
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing H2 fixture address.');
    client = connectHttp2(`http://127.0.0.1:${address.port}`);
    clients.push(client);
    const post = async (
      path: string,
      body: string,
      signal?: AbortSignal,
      headers?: Record<string, string | undefined>
    ) => {
      if (!client) throw new Error('Private Login fixture client is unavailable.');
      const stream = client.request({
        ':method': 'POST',
        ':path': path,
        authorization: 'Bearer synthetic-dispatch-denial',
        'content-type': 'application/json',
        'x-private-fixture': 'request-preserved',
        ...headers,
      });
      const response = once(stream, 'response');
      const closed = signal
        ? once(stream, 'close').then(() => {
            throw new Error('Original private Login H2 request closed.');
          })
        : undefined;
      const abort = () => stream.close(http2Constants.NGHTTP2_CANCEL);
      signal?.addEventListener('abort', abort, { once: true });
      try {
        stream.end(body);
        if (signal?.aborted) abort();
        const [headers] = await (closed ? Promise.race([response, closed]) : response);
        const chunks: Buffer[] = [];
        for await (const chunk of stream) {
          chunks.push(chunk as Buffer);
        }
        return Object.assign(headers, { body: Buffer.concat(chunks).toString('utf8') });
      } finally {
        signal?.removeEventListener('abort', abort);
      }
    };
    const readiness = await post(
      '/api/nanohost/transport/session/readiness',
      JSON.stringify(testNanoHostReadiness(epoch, 1, 'b'.repeat(64)))
    );
    if (readiness[':status'] !== 204) throw new Error('Actual fixture readiness was refused.');
    return {
      authority,
      close,
      coreDb,
      dispatch,
      epoch,
      forwarded: () => forwarded,
      nativeStorage,
      physical: () => {
        if (!physicalConnection) throw new Error('Native H2 identity is unavailable.');
        return physicalConnection;
      },
      post,
      target,
      reconnect: async () => {
        const previous = physicalConnection;
        const previousClient = client;
        const allocated = await allocateDispatchTarget(nanoHost, {
          ...target,
          observedAt: new Date().toISOString(),
        });
        nextGeneration = allocated.connectionGeneration;
        if (previous) await authority.closePhysicalConnection(previous);
        previousClient?.destroy();
        client = connectHttp2(`http://127.0.0.1:${address.port}`);
        clients.push(client);
        return allocated.connectionGeneration;
      },
      advanceGeneration: () =>
        allocateDispatchTarget(nanoHost, {
          ...target,
          observedAt: new Date().toISOString(),
        }),
    };
  } catch (error) {
    await close();
    throw error;
  }
}

describe('authoritative NanoHost session dispatch', () => {
  it('keeps native readiness held while the admitted NanoHost owner is unavailable', async () => {
    const app = new Hono<{ Variables: AuthVariables }>();
    const authority = createNanoHostTransportSessionAuthority();
    const dispatch = createNanoHostSessionDispatch({ sessionAuthority: authority });
    const readiness = vi.spyOn(dispatch, 'readiness');
    registerNanoHostSessionSemanticRoutes({
      app,
      dispatch,
      nativeStorage: { state: 'unavailable', owner: 'nanohost', reason: 'disabled' },
    });

    const result = await app.request('/api/nanohost/transport/session/readiness', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(testNanoHostReadiness(EPOCH_A, 1, 'b'.repeat(64))),
    });
    expect(result.status).toBe(503);
    expect(readiness).not.toHaveBeenCalled();
  });

  it('refuses native Harness carriage until the mixed deciding adapter is attached', async () => {
    const app = new Hono<{ Variables: AuthVariables }>();
    const dispatch = createNanoHostSessionDispatch({
      sessionAuthority: createNanoHostTransportSessionAuthority(),
    });
    const route = vi.spyOn(dispatch, 'route');
    const owner = {
      read: vi.fn(),
      transport: vi.fn(),
      harnessLifecycle: vi.fn(),
      transitionRuntimeTarget: vi.fn(),
    };
    const kernel = {
      reserveHolderIntent: vi.fn(),
      fenceNanoHostEpoch: vi.fn(),
      inspectNanoHostEpochFence: vi.fn(),
    };
    registerNanoHostSessionSemanticRoutes({
      app,
      dispatch,
      nativeStorage: { state: 'ready', value: { owner, kernel } },
    });
    for (const path of ['/worker-control/harness/poll', '/worker-control/harness/result']) {
      const result = await app.request(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      expect(result.status).toBe(503);
    }
    expect(route).not.toHaveBeenCalled();
    expect(owner.read).not.toHaveBeenCalled();
    expect(owner.harnessLifecycle).not.toHaveBeenCalled();
  });

  it('H2/P1: readiness rejects missing inventory and a stale Host sequence without consuming the next sequence', async () => {
    const f = await privateLoginDispatchFixture();
    try {
      const path = '/api/nanohost/transport/session/readiness';
      const storeId = 'b'.repeat(64);
      // W1 rule [A-F7] allows at most one Ready claim per physical connection; reconnect on a fresh
      // allocated generation to test inventory validation and stale hostSequence against sequence 1.
      await f.reconnect();
      // The next sequence with a missing liveMounts inventory is refused before Ready claim or consumption.
      const incompleteBody = testNanoHostReadiness(f.epoch, 2, storeId) as Record<string, unknown>;
      delete incompleteBody.liveMounts;
      const incomplete = await f.post(path, JSON.stringify(incompleteBody));
      expect(incomplete[':status']).toBe(409);
      expect(incomplete.body).toContain('inventories');
      // The fixture setup consumed hostSequence 1 on generation 1: replaying it on generation 2 is stale.
      const stale = await f.post(path, JSON.stringify(testNanoHostReadiness(f.epoch, 1, storeId)));
      expect(stale[':status']).toBe(409);
      expect(stale.body).toContain('hostSequence is stale');
      // Neither refusal consumed sequence 2: a fresh connection's complete readiness at sequence 2 is accepted.
      await f.reconnect();
      const complete = await f.post(
        path,
        JSON.stringify(testNanoHostReadiness(f.epoch, 2, storeId))
      );
      expect(complete[':status']).toBe(204);
    } finally {
      await f.close();
    }
  });

  it('rejects caller-created connection identities before readiness or route dispatch', async () => {
    const authority = createNanoHostTransportSessionAuthority();
    const routeHandler = vi.fn(async () => ({ status: 200 }));
    const dispatch = createNanoHostSessionDispatch({
      routeHandler,
      sessionAuthority: authority,
    } as Parameters<typeof createNanoHostSessionDispatch>[0]);
    // The caller-created identity below is an object never bound through the listener.
    // Selective acceptance of a real admitted connection is covered by the positive
    // readiness and dispatch tests in this file, which bind through the H2 listener.
    const callerCreated = {};
    const readiness = dispatch as unknown as {
      readiness(physicalConnection: object, body: Uint8Array): Promise<void>;
    };
    await expect(
      readiness.readiness(
        callerCreated,
        new TextEncoder().encode(JSON.stringify(testNanoHostReadiness(EPOCH_A, 1, 'b'.repeat(64))))
      )
    ).rejects.toThrow(/native|connection|authoritative|fenc/i);
    await expect(
      dispatch.route(callerCreated as never, {
        body: new Uint8Array(),
        credentialClass: 'worker-control',
        family: 'worker-control',
        path: '/worker-control/heartbeat',
      })
    ).rejects.toThrow(/connection|authoritative|fenc/i);
    expect(routeHandler).not.toHaveBeenCalled();
  });
});

describe('private native Login dispatch plumbing, not Core permission', () => {
  const path = '/worker-control/harness/login';

  it('refuses an unbound private handler and never forwards the path into public App routes', async () => {
    const f = await privateLoginDispatchFixture();
    try {
      expect((await f.post(path, '{"kind":"acquire"}'))[':status']).toBe(503);
      expect(f.forwarded()).toBe(0);
      await expect(
        f.dispatch.route(f.physical(), {
          body: Buffer.from('{"kind":"acquire"}'),
          credentialClass: 'worker-control',
          family: 'worker-control',
          path,
        })
      ).rejects.toThrow();
      expect(f.forwarded()).toBe(0);
    } finally {
      await f.close();
    }
  });

  it('binds a fixed-deny handler once and rejects changed database or fenced physical authority across its await', async () => {
    // Independent real fixtures distinguish the durable-current check from process-local fencing.
    for (const invalidation of ['database-generation', 'physical-fence']) {
      const f = await privateLoginDispatchFixture();
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let held = false;
      let calls = 0;
      let assertSnapshotCurrent: (() => Promise<void>) | undefined;
      let pending: ReturnType<typeof f.post> | undefined;
      try {
        if (!f.dispatch.bindHarnessLogin || !f.dispatch.harnessLogin) {
          throw new Error('Private Login dispatch binding is not implemented.');
        }
        const deny = async (
          request: Request,
          physical: {
            readonly runtimeTargetId: string;
            readonly physicalEpoch: string;
            readonly connectionGeneration: number;
            readonly assertCurrent: () => Promise<void>;
          }
        ) => {
          calls++;
          expect(request.method).toBe('POST');
          expect(new URL(request.url).pathname).toBe(path);
          expect(request.headers.get('authorization') === 'Bearer synthetic-dispatch-denial').toBe(
            true
          );
          expect(request.headers.get('x-private-fixture')).toBe('request-preserved');
          expect(request.headers.get('content-type')).toBe('application/json');
          expect((await request.text()) === '{"kind":"acquire"}').toBe(true);
          expect(physical.runtimeTargetId).toBe(f.target.targetId);
          expect(physical.physicalEpoch).toBe(f.epoch);
          expect(physical.connectionGeneration).toBe(1);
          expect(Object.keys(physical).sort()).toEqual([
            'assertCurrent',
            'connectionGeneration',
            'physicalEpoch',
            'runtimeTargetId',
          ]);
          await physical.assertCurrent();
          assertSnapshotCurrent = () => physical.assertCurrent();
          if (held) {
            entered.resolve();
            await release.promise;
          }
          // This handler attests no Core permission or Login result, including after the hold.
          return new Response(null, { status: 401, headers: { 'x-private-fixture': 'denied' } });
        };
        f.dispatch.bindHarnessLogin(deny);
        expect(() =>
          f.dispatch.bindHarnessLogin!(async () => new Response(null, { status: 401 }))
        ).toThrow();
        await expect(
          f.dispatch.harnessLogin(
            {},
            new Request(`http://fixture.invalid${path}`, { method: 'POST', body: '{}' })
          )
        ).rejects.toThrow();
        expect(calls).toBe(0);
        const denied = await f.post(path, '{"kind":"acquire"}');
        expect(denied[':status']).toBe(401);
        expect(denied['x-private-fixture']).toBe('denied');
        expect(calls).toBe(1);
        expect(f.forwarded()).toBe(0);
        held = true;
        pending = f.post(path, '{"kind":"acquire"}');
        // Observe promptly without extending the enclosing original 30-second test budget.
        const deadline = setTimeout(
          () => entered.reject(new Error('Private handler was not entered.')),
          3_000
        );
        try {
          await entered.promise;
        } finally {
          clearTimeout(deadline);
        }
        try {
          if (invalidation === 'database-generation') {
            await f.advanceGeneration();
            expect(f.authority.mayCarryWork(f.physical())).toBe(true);
          } else {
            f.authority.fencePredecessor(f.target.identityId, 1);
            expect(f.authority.mayCarryWork(f.physical())).toBe(false);
          }
          await expect(assertSnapshotCurrent?.()).rejects.toThrow();
          release.resolve();
          expect((await pending)[':status']).toBe(409);
          expect(calls).toBe(2);
          expect((await f.post(path, '{"kind":"acquire"}'))[':status']).toBe(409);
          expect(calls).toBe(2);
          expect(f.forwarded()).toBe(0);
        } finally {
          release.resolve();
        }
      } finally {
        release.resolve();
        await f.close();
        await pending?.catch(() => undefined);
      }
    }
  });
});

it('carries real private semantic H2 request cancellation into the bound handler', async () => {
  const f = await privateLoginDispatchFixture();
  const abort = new AbortController();
  const entered = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();
  let receivedSignal: AbortSignal | undefined;
  let pending: Promise<unknown> | undefined;
  try {
    if (!f.dispatch.bindHarnessLogin)
      throw new Error('Actual private Login handler binding is unavailable.');
    f.dispatch.bindHarnessLogin(async (request, physical) => {
      await physical.assertCurrent();
      receivedSignal = request.signal;
      expect(receivedSignal.aborted).toBe(false);
      const onAbort = () => cancelled.resolve();
      receivedSignal.addEventListener('abort', onAbort, { once: true });
      entered.resolve();
      try {
        await cancelled.promise;
        expect(receivedSignal.aborted).toBe(true);
        await physical.assertCurrent();
        return new Response(null, { status: 204 });
      } finally {
        receivedSignal.removeEventListener('abort', onAbort);
      }
    });
    pending = f.post('/worker-control/harness/login', '{"kind":"acquire"}', abort.signal).then(
      () => 'returned',
      () => 'closed'
    );
    expect(await Promise.race([entered.promise.then(() => 'handler-entered'), pending])).toBe(
      'handler-entered'
    );
    expect(receivedSignal?.aborted).toBe(false);
    abort.abort();
    await cancelled.promise;
    expect(receivedSignal?.aborted).toBe(true);
    await pending;
    expect(f.forwarded()).toBe(0);
    expect(f.authority.mayCarryWork(f.physical())).toBe(true);
  } finally {
    abort.abort();
    await f.close();
    await pending?.catch(() => undefined);
  }
});

// The outside close result is modeled. Real H2, native Core settlement and idle consumption are not.
it('holds Harness close result and replay before the mixed deciding owner is attached', async () => {
  const result: NanoHostHarnessResult = {
    schemaVersion: 2,
    harnessInstanceId: 'departure-clock-harness',
    operationId: 'c'.repeat(64),
    sequence: 1,
    disposition: 'succeeded',
    body: { state: 'closed', privateState: 'absent', childState: 'absent' },
  };
  const consume = vi.fn(async () => undefined);
  const fixture = await privateLoginDispatchFixture({ harnessResultSettled: consume });
  try {
    const headers = {
      authorization: undefined,
      'x-openkit-integration-binding': 'departure-clock-integration',
    };
    const accept = () =>
      fixture.post('/worker-control/harness/result', JSON.stringify(result), undefined, headers);
    for (const _attempt of [1, 2]) expect((await accept())[':status']).toBe(503);
    expect(consume).not.toHaveBeenCalled();
  } finally {
    await fixture.close();
  }
});
