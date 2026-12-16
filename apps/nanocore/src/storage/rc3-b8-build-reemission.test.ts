import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { type ClientHttp2Session, connect, createServer, type Http2Session } from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import {
  type HostDesiredSet,
  HostDesiredSetSchema,
  HostObjectInventorySchema,
  type HostObjectStatus,
} from '@openkit/worker-protocol';
import { Hono } from 'hono';
import { describe, expect, it, onTestFinished } from 'vitest';
import { settlePreparedNanoHostImage } from '../app.js';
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
import {
  openAdmittedTestNanoHost,
  readAdmittedNanoHostNamed,
} from '../test-support/admitted-nanohost.js';
import { testNanoHostReadiness } from '../test-support/nanohost-readiness.js';
import { closeTestCoreDb, createTestCoreDb } from '../test-support/store.js';
import { shutdownControlStoreWorkerClient } from './control-store-worker-client.js';
import { deadlineFromTimeoutMs } from './core-write-time.js';
import { readDataRootLayoutMarker } from './fs-layout.js';
import { transitionAdmittedNanoHostRuntimeTarget } from './nanohost-transport-owner.js';

const TARGET_ID = 'host-1';
const EPOCH_1 = 'hepoch_01950000-0000-7000-8000-000000000001';
const EPOCH_2 = 'hepoch_01950000-0000-7000-8000-000000000002';
const RECEIPT_STORE_ID = '0123456789abcdef'.repeat(4);
const TEST_DIGEST = `sha256:${'a'.repeat(64)}`;

function buildSpec(dockerfileBody: Buffer) {
  const dockerfileDigest = `sha256:${createHash('sha256').update(dockerfileBody).digest('hex')}`;
  return {
    dockerfileDigest,
    spec: {
      operation: 'build' as const,
      contextRef: 'build-context://empty/v1',
      contextDigest: `sha256:${'b'.repeat(64)}`,
      dockerfileDigest,
      dockerfileByteLength: dockerfileBody.byteLength,
      arguments: {},
      argumentsDigest: `sha256:${'c'.repeat(64)}`,
      egress: [],
      layerLimit: 10,
      outputLimitBytes: 1024,
      timeLimitSeconds: 60,
    },
  };
}

function preparedBuildMeta(authoredArtifactId: string) {
  return {
    operation: 'image.build' as const,
    authoredArtifactId,
    authoredArtifactVersion: 1 as const,
    authoredContentDigest: TEST_DIGEST,
    inputDigest: TEST_DIGEST,
  };
}

function runBuildsFor(desired: HostDesiredSet, objectId: string) {
  return desired.objects.filter(
    (entry) =>
      entry.id === objectId &&
      entry.kind === 'image' &&
      entry.want === 'run' &&
      entry.spec.operation === 'build'
  );
}

/**
 * Models one disposable Host process's in-memory object table (reset on Host kill / fresh Epoch).
 * Increments `onBuildDispatch` whenever a fresh `image.build` (`want: 'run'`) enters the executor.
 */
function createModeledHostProcess(onBuildDispatch: (objectId: string) => void) {
  const startedBuilds = new Set<string>();
  return {
    applyDesired(desired: HostDesiredSet): void {
      for (const entry of desired.objects) {
        if (
          entry.kind === 'image' &&
          entry.want === 'run' &&
          entry.spec.operation === 'build' &&
          !startedBuilds.has(entry.id)
        ) {
          startedBuilds.add(entry.id);
          onBuildDispatch(entry.id);
        }
      }
    },
  };
}

async function openB8Harness() {
  const root = mkdtempSync(join(tmpdir(), 'rc3-b8-build-reemission-'));
  const core = createTestCoreDb(root);
  const { deploymentId } = readDataRootLayoutMarker(root);
  const storage = (await openAdmittedTestNanoHost(core)).value;
  const nativeStorage = { state: 'ready' as const, value: storage };
  const authority = createNanoHostTransportSessionAuthority();
  const barrier = storage.v2?.publicationBarrier ?? storage.publicationBarrier;
  if (!barrier) throw new Error('Missing publication barrier');
  authority.bindPublicationBarrier!(barrier);

  const dispatch = createNanoHostSessionDispatch({
    coreDb: core,
    nativeStorage,
    sessionAuthority: authority,
    settlePreparedImage: (input) => settlePreparedNanoHostImage(core, nativeStorage, input),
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

  async function connectHostPeer(physicalEpoch: string, expectedGeneration: number) {
    const client = connect(endpoint);
    clients.push(client);
    async function post(path: string, body?: Buffer): Promise<{ status: number; body: string }> {
      const request = client.request({
        ':path': path,
        ':method': 'POST',
        'content-type': 'application/json',
      });
      const headers = once(request, 'response');
      request.end(body);
      const [response] = await headers;
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      return {
        status: response[':status'] as number,
        body: Buffer.concat(chunks).toString('utf8'),
      };
    }
    expect((await post('/connect')).status).toBe(204);
    const physical = sessions.at(-1)!;
    const admitted = await admitNativeNanoHostTransportConnection(storage, authority, {
      physicalConnection: physical,
      secret,
      transportRevision: String(transportRevision),
    });
    expect(admitted).toMatchObject({ ok: true, connectionGeneration: expectedGeneration });

    await dispatch.readiness!(
      physical,
      Buffer.from(
        JSON.stringify(testNanoHostReadiness(physicalEpoch, expectedGeneration, RECEIPT_STORE_ID))
      ),
      {
        coreDb: core,
        nativeStorage: storage,
        deploymentId,
        identityId: TARGET_ID,
        targetId: TARGET_ID,
      }
    );

    return {
      async sync(
        seq: number,
        appliedRevision: number,
        objects: readonly HostObjectStatus[] = []
      ): Promise<HostDesiredSet> {
        const payload = Buffer.from(
          JSON.stringify(
            HostObjectInventorySchema.parse({
              schemaVersion: 1,
              session: {
                physicalEpoch,
                connectionGeneration: expectedGeneration,
                receiptStoreId: RECEIPT_STORE_ID,
              },
              seq,
              appliedRevision,
              health: { status: 'healthy', ownerReviewLagMs: 10 },
              objects,
            })
          )
        );
        const reply = await post('/api/nanohost/transport/objects/exchange', payload);
        expect(reply.status).toBe(200);
        return HostDesiredSetSchema.parse(JSON.parse(reply.body));
      },
      kill: () => Promise.resolve(authority.closePhysicalConnection(physical)),
    };
  }

  async function expireLostHostLease() {
    const expired = await transitionAdmittedNanoHostRuntimeTarget(storage, {
      kind: 'lease-expired',
      targetId: TARGET_ID,
      observedAt: new Date(Date.now() + 300_000).toISOString(),
    });
    expect(expired).toMatchObject({
      state: 'ready',
      value: { targetId: TARGET_ID, ready: false, physicalEpoch: null },
    });
  }

  async function readDesiredObject(objectId: string) {
    const observed = await storage.v2!.readCoreSnapshot(
      'nanohost.desired-object',
      { targetId: TARGET_ID, objectKey: objectId },
      deadlineFromTimeoutMs(10_000)
    );
    if (observed.state === 'proved-absent') return null;
    if (observed.state === 'value') return observed.value;
    throw new Error(`Desired object snapshot unavailable (${observed.state}).`);
  }

  const readTarget = () =>
    readAdmittedNanoHostNamed(core, 'nanohost.runtime-target', { targetId: TARGET_ID });

  return {
    exchange: dispatch.objectExchange!,
    connectHostPeer,
    expireLostHostLease,
    readDesiredObject,
    readTarget,
  };
}

// Owner: docs/core/nanohost-object-contract.json (nonIdempotentOperations: image.build), docs/core/fault-tolerance.md (Unknown Has An Owner / R6), audit item B8.
describe('RC3 B8 non-idempotent image.build re-emission witnesses', () => {
  it('B8 (R6 / nonIdempotentOperations image.build): Host loss after build executor entry (contactLevel=2) does not re-emit image.build on a fresh Epoch', async () => {
    const f = await openB8Harness();
    const dispatchedIds: string[] = [];

    // Epoch 1: connect Host 1, admit image.build, emit it, enter executor, report attempting.
    const host1Peer = await f.connectHostPeer(EPOCH_1, 1);
    const host1Process = createModeledHostProcess((id) => dispatchedIds.push(id));

    const objectId = 'b8'.repeat(32);
    const dockerfileBody = Buffer.from('FROM scratch\nRUN echo b8-contact-2\n', 'utf8');
    const { spec } = buildSpec(dockerfileBody);
    await f.exchange.admitImageObject({
      objectId,
      operation: 'image.build',
      spec,
      dockerfileBody,
      settlementMeta: preparedBuildMeta('ar_00000000-0000-7ce7-b2d8-9d02176fb801'),
    });

    const sync1 = await host1Peer.sync(1, 0, []);
    expect(runBuildsFor(sync1, objectId)).toHaveLength(1);
    host1Process.applyDesired(sync1);
    expect(dispatchedIds).toEqual([objectId]);

    await host1Peer.sync(2, sync1.revision, [
      {
        id: objectId,
        kind: 'image',
        phase: 'attempting',
        attempt: 1,
        step: 'build',
        startedAtMs: 1000,
        deadlineMs: 1_801_000,
      },
    ]);
    expect(await f.readDesiredObject(objectId)).toMatchObject({
      objectId,
      originEpochId: EPOCH_1,
      contactLevel: 2,
      want: 'run',
    });

    // Kill Host 1 before terminal inventory and expire its lease.
    await host1Peer.kill();
    await f.expireLostHostLease();

    // Successor Host 2 starts fresh on Epoch 2 and Syncs with appliedRevision 0.
    const host2Peer = await f.connectHostPeer(EPOCH_2, 2);
    expect(await f.readTarget()).toMatchObject({
      targetId: TARGET_ID,
      ready: true,
      physicalEpoch: EPOCH_2,
      connectionGeneration: 2,
    });
    const host2Process = createModeledHostProcess((id) => dispatchedIds.push(id));
    const syncE2 = await host2Peer.sync(1, 0, []);
    host2Process.applyDesired(syncE2);

    // Non-idempotent image.build was exposed on Epoch 1; Core must not re-emit want=run on Epoch 2.
    expect(runBuildsFor(syncE2, objectId)).toEqual([]);
    expect(dispatchedIds).toEqual([objectId]);
  });

  it('B8 (R6 / nonIdempotentOperations image.build): Host loss after first exposure before attempting report (contactLevel=1) does not re-emit image.build on a fresh Epoch', async () => {
    const f = await openB8Harness();
    const dispatchedIds: string[] = [];

    // Epoch 1: connect Host 1, admit image.build, emit it, enter executor, then lose Host 1 before Sync #2.
    const host1Peer = await f.connectHostPeer(EPOCH_1, 1);
    const host1Process = createModeledHostProcess((id) => dispatchedIds.push(id));

    const objectId = 'b9'.repeat(32);
    const dockerfileBody = Buffer.from('FROM scratch\nRUN echo b8-contact-1\n', 'utf8');
    const { spec } = buildSpec(dockerfileBody);
    await f.exchange.admitImageObject({
      objectId,
      operation: 'image.build',
      spec,
      dockerfileBody,
      settlementMeta: preparedBuildMeta('ar_00000000-0000-7ce7-b2d8-9d02176fb802'),
    });

    const sync1 = await host1Peer.sync(1, 0, []);
    expect(runBuildsFor(sync1, objectId)).toHaveLength(1);
    host1Process.applyDesired(sync1);
    expect(dispatchedIds).toEqual([objectId]);
    expect(await f.readDesiredObject(objectId)).toMatchObject({
      objectId,
      originEpochId: EPOCH_1,
      contactLevel: 1,
      want: 'run',
    });

    // Kill Host 1 right after executor entry (before any attempting report reaches Core).
    await host1Peer.kill();
    await f.expireLostHostLease();

    // Successor Host 2 connects on fresh Epoch 2 and Syncs with appliedRevision 0.
    const host2Peer = await f.connectHostPeer(EPOCH_2, 2);
    const host2Process = createModeledHostProcess((id) => dispatchedIds.push(id));
    const syncE2 = await host2Peer.sync(1, 0, []);
    host2Process.applyDesired(syncE2);

    // Core stamped ever_contacted=1 on Epoch 1; it must not re-emit want=run image.build on Epoch 2.
    expect(runBuildsFor(syncE2, objectId)).toEqual([]);
    expect(dispatchedIds).toEqual([objectId]);
  });

  it('B8 control (R6 / nonIdempotentOperations image.build): an unexposed build (contactLevel=0) is emitted normally after Host Epoch change', async () => {
    const f = await openB8Harness();
    const dispatchedIds: string[] = [];

    // Epoch 1: admit image.build, but lose Host 1 BEFORE any Sync emits it (contactLevel=0).
    const host1Peer = await f.connectHostPeer(EPOCH_1, 1);

    const objectId = 'ba'.repeat(32);
    const dockerfileBody = Buffer.from('FROM scratch\nRUN echo b8-unexposed\n', 'utf8');
    const { spec, dockerfileDigest } = buildSpec(dockerfileBody);
    await f.exchange.admitImageObject({
      objectId,
      operation: 'image.build',
      spec,
      dockerfileBody,
      settlementMeta: preparedBuildMeta('ar_00000000-0000-7ce7-b2d8-9d02176fb803'),
    });

    expect(await f.readDesiredObject(objectId)).toMatchObject({
      objectId,
      originEpochId: EPOCH_1,
      contactLevel: 0,
      want: 'run',
    });

    await host1Peer.kill();
    await f.expireLostHostLease();

    // Successor Host 2 connects on fresh Epoch 2 and Syncs with appliedRevision 0.
    const host2Peer = await f.connectHostPeer(EPOCH_2, 2);
    const host2Process = createModeledHostProcess((id) => dispatchedIds.push(id));
    const syncE2 = await host2Peer.sync(1, 0, []);
    host2Process.applyDesired(syncE2);

    // Unexposed build was never sent to Epoch 1; Epoch 2 receives want=run and dispatches it once.
    const emitted = runBuildsFor(syncE2, objectId);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({
      id: objectId,
      kind: 'image',
      want: 'run',
      spec: {
        operation: 'build',
        dockerfileDigest,
      },
    });
    expect(dispatchedIds).toEqual([objectId]);
    expect(await f.readDesiredObject(objectId)).toMatchObject({
      objectId,
      contactLevel: 1,
      want: 'run',
    });
  });
});
