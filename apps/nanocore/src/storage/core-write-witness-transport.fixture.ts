import { once } from 'node:events';
import { type ClientHttp2Session, connect, createServer, type Http2Session } from 'node:http2';
import { allocateEntityId } from '@openkit/protocol';
import { Hono } from 'hono';
import { expect, onTestFinished, vi } from 'vitest';
import {
  createOpenKitAccessTokenSecret,
  hashOpenKitAccessTokenSecret,
} from '../auth/access-token.js';
import type { AuthVariables } from '../auth/middleware.js';
import { admitNativeNanoHostTransportConnection } from '../auth/nanohost-transport-admission.js';
import transportRevision from '../auth/nanohost-transport-revision.json' with { type: 'json' };
import {
  createNanoHostTransportSessionAuthority,
  readNanoHostPhysicalConnectionContext,
} from '../auth/nanohost-transport-session.js';
import {
  createNanoHostSessionDispatch,
  registerNanoHostSessionEffectRoutes,
} from '../runtime/nanohost-session-dispatch.js';
import { testNanoHostReadiness } from '../test-support/nanohost-readiness.js';
import {
  host,
  physicalEpoch,
  receiptStoreId,
  targetId,
} from './core-write-witness-host.fixture.js';

export async function channel() {
  // H1 has no public heartbeat counter. Observe the real lease timer, without changing the clock or firing it.
  const ttl = 79123;
  const f = await transport(ttl);
  const peer = await f.connectPeer();
  expect(await peer.admit()).toMatchObject({ ok: true, connectionGeneration: 1 });
  const renewals = observeHostLeaseRenewals(ttl);
  await peer.ready(1);
  expect(renewals()).toBeGreaterThan(0);
  const rows = () => f.core.sqlite.prepare('SELECT * FROM host_desired_revisions').all();
  return { ...f, peer, renewals, rows };
}

// Use native H2 sessions and the real admission, authority, dispatch and route. Only the local
// connection rendezvous is test-owned. Nothing outside this fixture sees an enrollment secret.
export async function transport(hostLeaseTtlMs = 60000) {
  const f = await host('unallocated');
  const authority = createNanoHostTransportSessionAuthority();
  const dispatch = createNanoHostSessionDispatch({
    coreDb: f.core,
    nativeStorage: { state: 'ready', value: f.storage },
    sessionAuthority: authority,
    hostLeaseTtlMs,
  });
  const app = new Hono<{ Variables: AuthVariables }>();
  registerNanoHostSessionEffectRoutes({ app, dispatch });
  const secret = createOpenKitAccessTokenSecret();
  const now = new Date();
  await f.storage.owner.transport({
    kind: 'enroll',
    record: {
      tokenId: allocateEntityId('nhtok'),
      tokenHash: hashOpenKitAccessTokenSecret(secret),
      deploymentId: f.deploymentId,
      expiresAt: new Date(now.getTime() + 86400000).toISOString(),
      now,
      ownerNanoHostIdentityId: targetId,
      responsibleServerAdminActorId: 'usr_00000000-0000-768a-8658-44c33d82c1f5',
    },
  });
  const sessions: Http2Session[] = [];
  const clients: ClientHttp2Session[] = [];
  const server = createServer(async (incoming, outgoing) => {
    const physical = readNanoHostPhysicalConnectionContext(incoming);
    if (incoming.url === '/connect' && physical) {
      sessions.push(physical as Http2Session);
      outgoing.writeHead(204).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
    const response = await app.fetch(
      new Request(`http://nano${incoming.url}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: Buffer.concat(chunks),
      }),
      { incoming, outgoing }
    );
    outgoing.writeHead(response.status).end(await response.text());
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  onTestFinished(async () => {
    try {
      await authority.closeAllPhysicalConnections();
    } finally {
      for (const client of clients) client.destroy();
      for (const session of sessions) session.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing H2 loopback endpoint.');
  const endpoint = `http://127.0.0.1:${address.port}`;
  async function connectPeer() {
    const client = connect(endpoint);
    clients.push(client);
    async function post(path: string, body?: Buffer) {
      const request = client.request({
        ':path': path,
        ':method': 'POST',
        'content-type': 'application/json',
      });
      const headers = once(request, 'response');
      request.end(body);
      const [response] = await headers;
      for await (const _ of request) {
        /* Drain the H2 stream. */
      }
      return response[':status'] as number;
    }
    expect(await post('/connect')).toBe(204);
    const physical = sessions.at(-1)!;
    const admit = (afterAllocation?: () => Promise<void>) => {
      const original = f.storage.owner;
      const storage = afterAllocation
        ? {
            ...f.storage,
            owner: {
              ...original,
              async allocateTransportConnection(
                ...args: Parameters<NonNullable<typeof original.allocateTransportConnection>>
              ) {
                const result = await original.allocateTransportConnection!(...args);
                await afterAllocation();
                return result;
              },
            },
          }
        : f.storage;
      return admitNativeNanoHostTransportConnection(storage, authority, {
        physicalConnection: physical,
        secret,
        transportRevision: String(transportRevision),
      });
    };
    const ready = (hostSequence: number) =>
      dispatch.readiness!(
        physical,
        Buffer.from(
          JSON.stringify(testNanoHostReadiness(physicalEpoch, hostSequence, receiptStoreId))
        ),
        {
          coreDb: f.core,
          nativeStorage: f.storage,
          deploymentId: f.deploymentId,
          identityId: targetId,
          targetId,
        }
      );
    return {
      physical,
      admit,
      ready,
      close: () => Promise.resolve(authority.closePhysicalConnection(physical)),
      disconnect: async () => {
        const closed = once(physical, 'close');
        client.destroy();
        await closed;
      },
      sync: (body: Buffer) => post('/api/nanohost/transport/objects/exchange', body),
    };
  }
  return { ...f, authority, connectPeer, dispatch };
}

export function observeHostLeaseRenewals(ttl: number) {
  const timer = vi.spyOn(globalThis, 'setTimeout');
  const renewals = () => timer.mock.calls.filter(([, duration]) => duration === ttl).length;
  onTestFinished(() => {
    timer.mock.calls.forEach(([, duration], i) => {
      if (duration === ttl) clearTimeout(timer.mock.results[i]!.value);
    });
    timer.mockRestore();
  });
  return renewals;
}
