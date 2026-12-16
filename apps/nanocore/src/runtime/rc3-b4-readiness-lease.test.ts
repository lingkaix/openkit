import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { type ClientHttp2Session, connect, createServer, type Http2Session } from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { HostObjectInventorySchema } from '@openkit/worker-protocol';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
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
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { readDataRootLayoutMarker } from '../storage/fs-layout.js';
import {
  openAdmittedTestNanoHost,
  readAdmittedNanoHostNamed,
} from '../test-support/admitted-nanohost.js';
import { testNanoHostReadiness } from '../test-support/nanohost-readiness.js';
import { closeTestCoreDb, createTestCoreDb } from '../test-support/store.js';
import {
  createNanoHostSessionDispatch,
  registerNanoHostSessionEffectRoutes,
} from './nanohost-session-dispatch.js';

const TARGET_ID = 'host-1';
const PHYSICAL_EPOCH = 'hepoch_01950000-0000-7000-8000-000000000001';
const RECEIPT_STORE_ID = '0123456789abcdef'.repeat(4);
const LEASE_TTL_MS = 60_000;

const realSetTimeout = globalThis.setTimeout.bind(globalThis);

function realDelay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    realSetTimeout(resolve, ms);
  });
}

function makeHealthyInventory(seq: number, connectionGeneration: number): Buffer {
  return Buffer.from(
    JSON.stringify(
      HostObjectInventorySchema.parse({
        schemaVersion: 1,
        session: {
          physicalEpoch: PHYSICAL_EPOCH,
          connectionGeneration,
          receiptStoreId: RECEIPT_STORE_ID,
        },
        seq,
        appliedRevision: 0,
        health: { status: 'healthy', ownerReviewLagMs: 10 },
        objects: [],
      })
    )
  );
}

async function openB4Harness(options: { readonly exchangeCoreAvailable: boolean }) {
  const root = mkdtempSync(join(tmpdir(), 'rc3-b4-readiness-lease-'));
  const core = createTestCoreDb(root);
  const { deploymentId } = readDataRootLayoutMarker(root);
  const storage = (await openAdmittedTestNanoHost(core)).value;
  const authority = createNanoHostTransportSessionAuthority();
  const barrier = storage.v2?.publicationBarrier ?? storage.publicationBarrier;
  if (!barrier) throw new Error('Missing publication barrier');
  authority.bindPublicationBarrier!(barrier);

  const dispatch = createNanoHostSessionDispatch({
    ...(options.exchangeCoreAvailable ? { coreDb: core } : {}),
    nativeStorage: { state: 'ready', value: storage },
    sessionAuthority: authority,
    hostLeaseTtlMs: LEASE_TTL_MS,
  });

  const app = new Hono<{ Variables: AuthVariables }>();
  registerNanoHostSessionEffectRoutes({ app, dispatch });

  const secret = createOpenKitAccessTokenSecret();
  const enrolledAt = new Date();
  await storage.owner.transport({
    kind: 'enroll',
    record: {
      tokenId: allocateEntityId('nhtok'),
      tokenHash: hashOpenKitAccessTokenSecret(secret),
      deploymentId,
      expiresAt: new Date(enrolledAt.getTime() + 86_400_000).toISOString(),
      now: enrolledAt,
      ownerNanoHostIdentityId: TARGET_ID,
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
    vi.useRealTimers();
    try {
      await authority.closeAllPhysicalConnections();
    } finally {
      for (const client of clients) client.destroy();
      for (const session of sessions) session.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await shutdownControlStoreWorkerClient();
      closeTestCoreDb(core);
      rmSync(root, { recursive: true, force: true });
    }
  });

  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing H2 loopback endpoint.');
  const endpoint = `http://127.0.0.1:${address.port}`;

  async function connectPeer() {
    const client = connect(endpoint);
    clients.push(client);
    async function post(path: string, body?: Buffer): Promise<number> {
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
    return {
      admit: () =>
        admitNativeNanoHostTransportConnection(storage, authority, {
          physicalConnection: physical,
          secret,
          transportRevision: String(transportRevision),
        }),
      ready: (hostSequence: number) =>
        dispatch.readiness!(
          physical,
          Buffer.from(
            JSON.stringify(testNanoHostReadiness(PHYSICAL_EPOCH, hostSequence, RECEIPT_STORE_ID))
          ),
          {
            coreDb: core,
            nativeStorage: storage,
            deploymentId,
            identityId: TARGET_ID,
            targetId: TARGET_ID,
          }
        ),
      sync: (body: Buffer) => post('/api/nanohost/transport/objects/exchange', body),
      close: () => Promise.resolve(authority.closePhysicalConnection(physical)),
    };
  }

  const readTarget = () =>
    readAdmittedNanoHostNamed(core, 'nanohost.runtime-target', { targetId: TARGET_ID });

  return { connectPeer, readTarget };
}

async function advancePastExpiryAndObserve(
  readTarget: () => ReturnType<Awaited<ReturnType<typeof openB4Harness>>['readTarget']>,
  steps: number,
  stepMs: number
) {
  for (let i = 0; i < steps; i += 1) {
    await vi.advanceTimersByTimeAsync(stepMs);
    await realDelay(50);
  }
  for (let attempt = 0; attempt < 25; attempt += 1) {
    const target = await readTarget();
    if (target?.physicalEpoch === null) return target;
    await realDelay(20);
  }
  return readTarget();
}

afterEach(() => {
  vi.useRealTimers();
});

// Owner: docs/core/nanohost-object-contract.json (bounds.leaseTtlMs), docs/core/fault-tolerance.md (Suspicion And Return), audit item B4.
describe('RC3 B4 NanoHost H1 readiness lease witnesses', () => {
  it('B4 (R2 / H1 leaseTtlMs): alternating Ready and exchange 503 inside each 60 s TTL expires the Native lease after 60 s', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'performance'] });
    vi.setSystemTime(vi.getRealSystemTime());

    const f = await openB4Harness({ exchangeCoreAvailable: false });

    // t = 0 s: initial Ready establishes the H1 60 s lease; exchange fails with 503 (no healthy Sync).
    const peer1 = await f.connectPeer();
    expect(await peer1.admit()).toMatchObject({ ok: true, connectionGeneration: 1 });
    await peer1.ready(1);
    expect(await f.readTarget()).toMatchObject({
      targetId: TARGET_ID,
      ready: true,
      freshEmpty: true,
      physicalEpoch: PHYSICAL_EPOCH,
      connectionGeneration: 1,
    });
    expect(await peer1.sync(makeHealthyInventory(1, 1))).toBe(503);
    await peer1.close();

    // t = 25 s (inside 60 s TTL): reconnect + Ready + exchange 503 must not renew the H1 lease.
    await vi.advanceTimersByTimeAsync(25_000);
    const peer2 = await f.connectPeer();
    expect(await peer2.admit()).toMatchObject({ ok: true, connectionGeneration: 2 });
    await peer2.ready(2);
    expect(await f.readTarget()).toMatchObject({
      targetId: TARGET_ID,
      ready: true,
      physicalEpoch: PHYSICAL_EPOCH,
      connectionGeneration: 2,
    });
    expect(await peer2.sync(makeHealthyInventory(1, 2))).toBe(503);
    await peer2.close();

    // t = 50 s (inside initial 60 s TTL): third Ready + exchange 503 must not renew the H1 lease.
    await vi.advanceTimersByTimeAsync(25_000);
    const peer3 = await f.connectPeer();
    expect(await peer3.admit()).toMatchObject({ ok: true, connectionGeneration: 3 });
    await peer3.ready(3);
    expect(await f.readTarget()).toMatchObject({
      targetId: TARGET_ID,
      ready: true,
      physicalEpoch: PHYSICAL_EPOCH,
      connectionGeneration: 3,
    });
    expect(await peer3.sync(makeHealthyInventory(1, 3))).toBe(503);

    // Advance +15 s to t = 65 s (> 60 s after initial Ready with zero healthy Syncs, still 45 s before t = 50 + 60 s).
    const afterExpiry = await advancePastExpiryAndObserve(f.readTarget, 3, 5_000);
    expect(afterExpiry).toMatchObject({
      targetId: TARGET_ID,
      ready: false,
      freshEmpty: false,
      physicalEpoch: null,
    });
  });

  it('B4 control (R2 / H1 leaseTtlMs): accepted healthy Syncs inside each 60 s TTL keep the Host Online past 60 s', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'performance'] });
    vi.setSystemTime(vi.getRealSystemTime());

    const f = await openB4Harness({ exchangeCoreAvailable: true });

    // t = 0 s: Ready + accepted healthy Sync #1.
    const peer = await f.connectPeer();
    expect(await peer.admit()).toMatchObject({ ok: true, connectionGeneration: 1 });
    await peer.ready(1);
    expect(await peer.sync(makeHealthyInventory(1, 1))).toBe(200);

    // t = 35 s: accepted healthy Sync #2 renews the H1 lease.
    await vi.advanceTimersByTimeAsync(35_000);
    expect(await peer.sync(makeHealthyInventory(2, 1))).toBe(200);

    // t = 70 s (> 60 s after initial Ready): accepted healthy Sync #3 renews the H1 lease again.
    await vi.advanceTimersByTimeAsync(35_000);
    expect(await peer.sync(makeHealthyInventory(3, 1))).toBe(200);

    // t = 90 s (90 s total elapsed, 20 s after Sync #3): Host remains Online.
    await vi.advanceTimersByTimeAsync(20_000);
    await realDelay(100);
    expect(await f.readTarget()).toMatchObject({
      targetId: TARGET_ID,
      ready: true,
      freshEmpty: true,
      physicalEpoch: PHYSICAL_EPOCH,
      connectionGeneration: 1,
    });

    // Silence after Sync #3: advance +45 s to t = 135 s (65 s > 60 s since Sync #3) and observe lease expiry.
    const afterSilence = await advancePastExpiryAndObserve(f.readTarget, 9, 5_000);
    expect(afterSilence).toMatchObject({
      targetId: TARGET_ID,
      ready: false,
      freshEmpty: false,
      physicalEpoch: null,
    });
  });
});
