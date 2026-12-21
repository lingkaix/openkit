import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { type ClientHttp2Session, connect, createServer, type Http2Session } from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { allocateEntityId } from '@openkit/protocol';
import {
  type HostDesiredSet,
  HostDesiredSetSchema,
  HostObjectInventorySchema,
  type HostObjectStatus,
} from '@openkit/worker-protocol';
import { Hono } from 'hono';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { settlePreparedNanoHostImage } from '../app.js';
import {
  createOpenKitAccessTokenSecret,
  hashOpenKitAccessTokenSecret,
} from '../auth/access-token.js';
import { createOpenKitAccessTokenRecord } from '../auth/access-token-store.js';
import { createBetterAuth } from '../auth/better-auth.js';
import type { AuthVariables, BetterAuthServer } from '../auth/middleware.js';
import { admitNativeNanoHostTransportConnection } from '../auth/nanohost-transport-admission.js';
import transportRevision from '../auth/nanohost-transport-revision.json' with { type: 'json' };
import {
  createNanoHostTransportSessionAuthority,
  readNanoHostPhysicalConnectionContext,
} from '../auth/nanohost-transport-session.js';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import { FsStore } from '../lib/store.js';
import {
  createNanoHostSessionDispatch,
  registerNanoHostSessionEffectRoutes,
} from '../runtime/nanohost-session-dispatch.js';
import { commandInputHash } from '../storage/control-store-input.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { readDataRootLayoutMarker } from '../storage/fs-layout.js';
import {
  openAdmittedTestNanoHost,
  readAdmittedNanoHostNamed,
} from '../test-support/admitted-nanohost.js';
import { createAppWithLocalIdentity as createApp } from '../test-support/app.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { testNanoHostReadiness } from '../test-support/nanohost-readiness.js';
import { operationRequest } from '../test-support/operation-request.js';
import { TEST_WORKER_RELEASE_IDENTITY } from '../test-support/release-identity.js';
import { closeTestCoreDb, createTestCoreDb } from '../test-support/store.js';
import { ensureUserQuickChatWorkspace } from '../workspace-membership.js';

const TARGET_ID = 'host-1';
const PHYSICAL_EPOCH = 'hepoch_01950000-0000-7000-8000-000000000001';
const RECEIPT_STORE_ID = '0123456789abcdef'.repeat(4);
const AGENT_ID = 'agent_codex_host';
const CONFIGURATION_FILE_ID = 'agents/codex.agent.jsonc';
const IMAGE_DIGEST = `sha256:${'d'.repeat(64)}`;
const DECLARATION = {
  kind: 'reference' as const,
  pullPolicy: 'if-not-present' as const,
  ref: 'registry.example.com/openkit/worker-codex:browser',
};
const IMAGE_INSPECTION = {
  digest: IMAGE_DIGEST,
  platform: { architecture: 'arm64', os: 'linux' },
  storageLayout: {
    family: 'openkit-worker',
    gid: 1000,
    targets: [{ target: '/sandbox' }, { target: '/workspace' }],
    uid: 1000,
    version: '1',
    workingDirectory: '/tmp/openkit-bootstrap',
  },
} as const;

function noSessionAuth(): BetterAuthServer {
  return {
    api: { getSession: async () => null },
    handler: async () => new Response(null, { status: 404 }),
  };
}

async function createCanonicalUser(
  coreDb: Parameters<typeof createBetterAuth>[0]
): Promise<string> {
  const { user } = await createBetterAuth(coreDb, {
    openKitConfig: { auth: { signup: { enabled: true } } },
    env: {},
  }).api.signUpEmail({
    body: { name: 'Owner', email: `${randomUUID()}@example.invalid`, password: randomUUID() },
  });
  return user.id;
}

function contentRevision(content: string): string {
  return `sha256:${createHash('sha256').update(content, 'utf8').digest('hex')}`;
}

interface Peer {
  admit(): Promise<unknown>;
  ready(hostSequence: number): Promise<unknown>;
  sync(objects: readonly HostObjectStatus[]): Promise<HostDesiredSet>;
  closeSocket(): Promise<void>;
}

async function openTransportHarness(root: string, hostLeaseTtlMs: number) {
  const core = createTestCoreDb(root);
  const { deploymentId } = readDataRootLayoutMarker(root);
  const nativeResult = await openAdmittedTestNanoHost(core);
  if (nativeResult.state !== 'ready') throw new Error('NanoHost owner fixture is unavailable.');
  const storage = nativeResult.value;
  const nativeStorage = { state: 'ready' as const, value: storage };
  const authority = createNanoHostTransportSessionAuthority();
  const barrier = storage.v2?.publicationBarrier ?? storage.publicationBarrier;
  if (!barrier) throw new Error('Missing publication barrier');
  authority.bindPublicationBarrier!(barrier);

  const dispatch = createNanoHostSessionDispatch({
    coreDb: core,
    nativeStorage,
    sessionAuthority: authority,
    hostLeaseTtlMs,
    settlePreparedImage: (input) => settlePreparedNanoHostImage(core, nativeStorage, input),
  });

  const transportApp = new Hono<{ Variables: AuthVariables }>();
  registerNanoHostSessionEffectRoutes({ app: transportApp, dispatch });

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
    const response = await transportApp.fetch(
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
  const hostInventory = { seq: 0, appliedRevision: 0 };
  let readinessSequence = 0;

  async function connectPeer(): Promise<Peer> {
    const client = connect(endpoint);
    clients.push(client);

    async function post(path: string, body?: Buffer): Promise<{ status: number; text: string }> {
      const request = client.request({
        ':path': path,
        ':method': 'POST',
        'content-type': 'application/json',
      });
      const responseHeaders = once(request, 'response');
      request.end(body);
      const [headers] = await responseHeaders;
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      return {
        status: headers[':status'] as number,
        text: Buffer.concat(chunks).toString('utf8'),
      };
    }

    const connected = await post('/connect');
    expect(connected.status).toBe(204);
    const physical = sessions.at(-1);
    if (!physical) throw new Error('The H2 loopback did not expose a physical connection.');
    let connectionGeneration: number | null = null;

    return {
      admit: async () => {
        const result = await admitNativeNanoHostTransportConnection(storage, authority, {
          physicalConnection: physical,
          secret,
          transportRevision: String(transportRevision),
        });
        expect(result).toMatchObject({ ok: true, connectionGeneration: expect.any(Number) });
        connectionGeneration = (result as { connectionGeneration: number }).connectionGeneration;
        return result;
      },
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
      sync: async (objects) => {
        if (!connectionGeneration) throw new Error('NanoHost peer is not admitted.');
        hostInventory.seq += 1;
        const inventory = HostObjectInventorySchema.parse({
          schemaVersion: 1,
          session: {
            physicalEpoch: PHYSICAL_EPOCH,
            connectionGeneration,
            receiptStoreId: RECEIPT_STORE_ID,
          },
          seq: hostInventory.seq,
          appliedRevision: hostInventory.appliedRevision,
          health: { status: 'healthy', ownerReviewLagMs: 10 },
          objects,
        });
        const response = await post(
          '/api/nanohost/transport/objects/exchange',
          Buffer.from(JSON.stringify(inventory))
        );
        if (response.status !== 200) {
          throw new Error(`NanoHost object exchange failed ${response.status}: ${response.text}`);
        }
        const desired = HostDesiredSetSchema.parse(JSON.parse(response.text));
        hostInventory.appliedRevision = desired.revision;
        return desired;
      },
      closeSocket: async () => {
        client.destroy();
        await vi.waitFor(
          async () => {
            expect(await readTarget()).toMatchObject({
              ready: false,
              physicalEpoch: PHYSICAL_EPOCH,
            });
          },
          { timeout: 2_000, interval: 10 }
        );
      },
    };
  }

  const readTarget = () =>
    readAdmittedNanoHostNamed(core, 'nanohost.runtime-target', { targetId: TARGET_ID });

  async function connectReadyPeer(): Promise<Peer> {
    const peer = await connectPeer();
    await peer.admit();
    readinessSequence += 1;
    await peer.ready(readinessSequence);
    await vi.waitFor(async () => {
      expect(await readTarget()).toMatchObject({
        ready: true,
        physicalEpoch: PHYSICAL_EPOCH,
      });
    });
    return peer;
  }

  return { connectReadyPeer, coreDb: core, dispatch, nativeStorage, readTarget };
}

function attemptingAcquire(objectId: string): HostObjectStatus {
  const startedAtMs = Date.now();
  return {
    id: objectId,
    kind: 'image',
    phase: 'attempting',
    attempt: 1,
    step: 'image.acquire',
    startedAtMs,
    deadlineMs: startedAtMs + 900_000,
  };
}

function acquiredImage(objectId: string): HostObjectStatus {
  return {
    id: objectId,
    kind: 'image',
    phase: 'succeeded',
    attempt: 1,
    result: { digest: IMAGE_DIGEST },
  };
}

function inspectedImage(objectId: string): HostObjectStatus {
  return {
    id: objectId,
    kind: 'image',
    phase: 'succeeded',
    attempt: 1,
    result: { ...IMAGE_INSPECTION, releaseIdentity: TEST_WORKER_RELEASE_IDENTITY },
  };
}

async function createPreparationFixture(options: { readonly hostLeaseTtlMs: number }) {
  const root = mkdtempSync(join(tmpdir(), 'worker-environment-hostloss-'));
  const host = await openTransportHarness(root, options.hostLeaseTtlMs);
  const coreDb = host.coreDb;
  const store = new FsStore({ dataRoot: root });
  const userId = await createCanonicalUser(coreDb);
  await ensureUserQuickChatWorkspace({ coreDb, store, userId });
  const { id: workspaceId } = await store.ensureQuickChatWorkspace(userId);
  const { id: threadId } = await store.createThread(
    workspaceId,
    'Administration',
    testEntityId('th', 'hostloss-preparation'),
    'administration',
    { privateOwnerUserId: userId, visibility: 'private' }
  );
  const { secret } = createOpenKitAccessTokenRecord(coreDb, {
    expiresAt: '2999-01-01T00:00:00.000Z',
    ownerUserId: userId,
    scope: 'server-admin',
    workspaceIds: [],
  });
  const shutdown = new AbortController();
  const admitImageSpy = vi.spyOn(host.dispatch.objectExchange!, 'admitImageObject');
  const waitImageSpy = vi.spyOn(host.dispatch.objectExchange!, 'waitForImageObject');
  const configuration = {
    expectedRevision: contentRevision(
      readFileSync(join(root, 'config', CONFIGURATION_FILE_ID), 'utf8')
    ),
    fileId: CONFIGURATION_FILE_ID,
  };
  const app = createApp({
    coreDb,
    dataRoot: root,
    store,
    mode: 'server',
    auth: noSessionAuth(),
    shutdownSignal: shutdown.signal,
    runtimeConfigManager: createRuntimeConfigManager({ dataRoot: root }),
    releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
    nanoHostStorage: host.nativeStorage,
    nanoHostSessionDispatch: host.dispatch,
  });
  onTestFinished(() => {
    shutdown.abort();
  });

  async function invoke(operation: 'worker-environment.prepare' | 'turn.read', body: unknown) {
    return app.request(
      ...operationRequest(
        operation,
        {},
        {
          method: 'POST',
          headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }
      )
    );
  }

  return {
    app,
    coreDb,
    host,
    store,
    threadId,
    userId,
    workspaceId,
    invoke,
    configuration,
    admitImageSpy,
    waitImageSpy,
  };
}

type PreparationFixture = Awaited<ReturnType<typeof createPreparationFixture>>;

async function startPreparation(f: PreparationFixture) {
  const peer = await f.host.connectReadyPeer();
  const requestId = randomUUID();
  const objectId = commandInputHash({
    command: 'worker_environment.prepare',
    workspaceId: f.workspaceId,
    requestId,
  }).slice('sha256:'.length);
  const response = await f.invoke('worker-environment.prepare', {
    administrationThreadId: f.threadId,
    requestId,
    target: { agentId: AGENT_ID, kind: 'agent' },
    configuration: f.configuration,
    declaration: DECLARATION,
  });
  expect(response.status).toBe(202);
  const handle = (await response.json()) as { workspaceId: string; turnId: string };
  await vi.waitFor(async () => {
    expect(
      await f.host.dispatch.objectExchange!.readImageObjectStatus(objectId, TARGET_ID)
    ).toMatchObject({ want: 'run' });
  });
  await vi.waitFor(() => {
    expect(f.waitImageSpy).toHaveBeenCalledWith(
      expect.objectContaining({ objectId, targetId: TARGET_ID, requireDurableSettlement: true })
    );
  });

  const observed = await peer.sync([]);
  expect(observed.objects).toEqual(
    expect.arrayContaining([expect.objectContaining({ id: objectId, kind: 'image', want: 'run' })])
  );
  await peer.sync([attemptingAcquire(objectId)]);
  return { objectId, handle, peer };
}

async function readPreparation(
  f: PreparationFixture,
  handle: { workspaceId: string; turnId: string }
) {
  const response = await f.invoke('turn.read', {
    workspaceId: handle.workspaceId,
    threadId: f.threadId,
    turnId: handle.turnId,
  });
  expect(response.status).toBe(200);
  return (await response.json()) as {
    preparation?: { state?: string; result?: unknown };
    turn?: { status?: string };
  };
}

async function readAfterBoundedWait(
  f: PreparationFixture,
  handle: { workspaceId: string; turnId: string },
  waitMs: number
) {
  const deadline = Date.now() + waitMs;
  let observed = await readPreparation(f, handle);
  while (observed.preparation?.state === 'pending' && Date.now() < deadline) {
    await delay(25);
    observed = await readPreparation(f, handle);
  }
  return observed;
}

async function completeImagePull(
  f: PreparationFixture,
  peer: Peer,
  objectId: string,
  handle: { workspaceId: string; turnId: string }
) {
  const acquired = acquiredImage(objectId);
  await peer.sync([acquired]);
  let inspectId: string | null = null;
  await vi.waitFor(
    async () => {
      const desired = await f.host.dispatch.objectExchange!.readDesiredSet(TARGET_ID);
      inspectId =
        desired.objects.find(
          (object) => object.kind === 'image' && object.spec.operation === 'inspect'
        )?.id ?? null;
      expect(inspectId).toEqual(expect.any(String));
    },
    { timeout: 2_000, interval: 10 }
  );
  await peer.sync([acquired]);
  await peer.sync([acquired, inspectedImage(inspectId!)]);
  await vi.waitFor(
    async () => {
      expect(f.store.getTurn(f.workspaceId, f.threadId, handle.turnId)?.status).toBe('completed');
    },
    { timeout: 2_000, interval: 10 }
  );
  const observed = await readPreparation(f, handle);
  expect(observed.preparation?.state).toBe('resolved');
  return observed;
}

// Owner: docs/core/lifecycle-contract.json H1/P1 and docs/core/nanohost-object-contract.json image-acquire bounds.
describe('Worker environment preparation Host-loss acceptance witness', () => {
  it('settles a pull abandoned by confirmed lease-expiry Host loss as recovery-required without redispatching', async () => {
    const f = await createPreparationFixture({ hostLeaseTtlMs: 1_000 });
    const { objectId, handle } = await startPreparation(f);

    await vi.waitFor(
      async () => {
        expect(await f.host.readTarget()).toMatchObject({
          targetId: TARGET_ID,
          ready: false,
          physicalEpoch: null,
        });
      },
      { timeout: 2_000, interval: 10 }
    );

    const observed = await readAfterBoundedWait(f, handle, 1_500);
    expect(observed.preparation?.state).toBe('recovery-required');
    expect(f.store.getTurn(f.workspaceId, f.threadId, handle.turnId)).toMatchObject({
      status: 'failed',
      error: expect.objectContaining({ code: 'recovery_required' }),
    });
    expect(
      f.admitImageSpy.mock.calls.filter(([input]) => input.objectId === objectId)
    ).toHaveLength(1);
  });

  it('control: a socket close alone stays recoverable and does not fail preparation', async () => {
    const f = await createPreparationFixture({ hostLeaseTtlMs: 1_000 });
    const { objectId, handle, peer } = await startPreparation(f);

    await peer.closeSocket();
    expect(
      await f.host.dispatch.objectExchange!.readImageObjectStatus(objectId, TARGET_ID)
    ).toMatchObject({ want: 'run', settledAt: null, lastStatus: { phase: 'attempting' } });
    await f.host.connectReadyPeer();

    const observed = await readAfterBoundedWait(f, handle, 150);
    expect(observed.preparation?.state).toBe('pending');
    expect(await f.host.readTarget()).toMatchObject({
      ready: true,
      physicalEpoch: PHYSICAL_EPOCH,
      connectionGeneration: 2,
    });
    expect(
      await f.host.dispatch.objectExchange!.readImageObjectStatus(objectId, TARGET_ID)
    ).toMatchObject({ want: 'run', settledAt: null, lastStatus: { phase: 'attempting' } });
  });

  it('control: healthy Syncs during a slow pull do not fail preparation early', async () => {
    const f = await createPreparationFixture({ hostLeaseTtlMs: 2_000 });
    const { objectId, handle, peer } = await startPreparation(f);

    // 14 x 200 ms = 2,800 ms of healthy renewal Syncs against a 2,000 ms setup lease:
    // the pull deliberately outlives the original lease, so a broken renewal fails here.
    for (let index = 0; index < 14; index += 1) {
      await delay(200);
      await peer.sync([attemptingAcquire(objectId)]);
    }
    const observed = await readPreparation(f, handle);
    expect(observed.preparation?.state).toBe('pending');
    expect(f.store.getTurn(f.workspaceId, f.threadId, handle.turnId)?.status).toBe('running');
    await completeImagePull(f, peer, objectId, handle);
  });
});
