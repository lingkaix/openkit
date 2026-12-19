// Contract: docs/core/fault-tolerance.md (connection generation fencing) and docs/core/nanohost-object-contract.json (connection authority); docs/core/security.md (concurrent write ownership).
import { once } from 'node:events';
import {
  type ClientHttp2Session,
  connect as connectHttp2,
  createServer as createHttp2Server,
  type ServerHttp2Session,
} from 'node:http2';
import { getRequestListener } from '@hono/node-server';
import { describe, expect, it, vi } from 'vitest';
import { createApp as createNanoCoreApp } from './app.js';
import transportRevision from './auth/nanohost-transport-revision.json' with { type: 'json' };
import { createNanoHostTransportSessionAuthority } from './auth/nanohost-transport-session.js';
import { createNanoHostSessionDispatch } from './runtime/nanohost-session-dispatch.js';
import { FileStorageAdmission } from './storage/artifacts/file-admission.js';
import type { readAppliedNanoHostPhysicalEpochFence } from './storage/command-request-records.js';
import { shutdownControlStoreWorkerClient } from './storage/control-store-worker-client.js';
import { readDataRootLayoutMarker } from './storage/fs-layout.js';
import {
  openAdmittedTestNanoHost,
  readAdmittedNanoHostNamed,
} from './test-support/admitted-nanohost.js';
import { enrollTestNanoHost } from './test-support/nanohost-peer.js';
import { createCoreDb, useServerRouteFixtures } from './test-support/server-route-fixture.js';
import { closeTestCoreDb } from './test-support/store.js';

useServerRouteFixtures();

describe('NanoHost connection authority generations', () => {
  it('binds authority generations only to native HTTP/2 accepted connections and server close', async () => {
    const coreDb = createCoreDb();
    const authority = createNanoHostTransportSessionAuthority();
    const deploymentId = readDataRootLayoutMarker(coreDb.dataRoot).deploymentId;
    const nanoHostStorage = await openAdmittedTestNanoHost(coreDb);
    const secret = await enrollTestNanoHost(
      nanoHostStorage.value,
      { deploymentId, identityId: 'integration_nanohost_main' },
      'usr_00000000-0000-768a-8658-44c33d82c1f5'
    );
    const routeHandler = vi.fn(async () => ({ status: 200 }));
    const fileAdmission = new FileStorageAdmission(coreDb.dataRoot, () => 0n);
    const dispatch = createNanoHostSessionDispatch({
      coreDb,
      fileAdmission,
      routeHandler,
      nativeStorage: nanoHostStorage,
      sessionAuthority: authority,
    });
    const app = createNanoCoreApp({
      coreDb,
      fileAdmission,
      mode: 'server',
      nanohostTransportSessionAuthority: authority,
      nanoHostSessionDispatch: dispatch,
      nanoHostStorage,
      openKitConfig: {
        nanohost: {
          bind: { host: '127.0.0.1', port: 3001 },
          credentialRef: 'nanohost-transport:integration_nanohost_main',
          credentialSlots: {
            A: {
              companionPath: '/etc/openkit/nanohost-token-a.json',
              secretPath: '/etc/openkit/nanohost-token-a',
            },
            B: {
              companionPath: '/etc/openkit/nanohost-token-b.json',
              secretPath: '/etc/openkit/nanohost-token-b',
            },
          },
          deploymentId,
          identityId: 'integration_nanohost_main',
          rendezvousUrl: 'http://127.0.0.1:3000',
        },
      },
    });
    const readTarget = async () => {
      return readAdmittedNanoHostNamed(coreDb, 'nanohost.runtime-target', {
        targetId: 'integration_nanohost_main',
      });
    };
    const acceptedSessions: ServerHttp2Session[] = [];
    const server = createHttp2Server(getRequestListener(app.fetch));
    server.on('session', (session) => acceptedSessions.push(session));
    let firstClient: ClientHttp2Session | undefined;
    let secondClient: ClientHttp2Session | undefined;
    let thirdClient: ClientHttp2Session | undefined;
    let fourthClient: ClientHttp2Session | undefined;

    /** Sends the exact empty-body admission request over one accepted H2 connection. */
    const admit = async (client: ClientHttp2Session) => {
      const request = client.request({
        ':method': 'POST',
        ':path': '/api/nanohost/transport/session/admit',
        'x-openkit-nanohost-transport-revision': String(transportRevision),
        authorization: `Bearer ${secret}`,
        'content-type': 'application/json',
      });
      const chunks: Buffer[] = [];
      let status = 0;
      request.on('response', (headers) => {
        status = Number(headers[':status']);
      });
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.end('{}');
      await once(request, 'end');
      return {
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>,
        status,
      };
    };

    /** Sends one private transport request over the already-admitted connection. */
    const postEffect = async (
      client: ClientHttp2Session,
      path: string,
      body: string | Buffer = '{}',
      headers: Readonly<Record<string, string>> = {}
    ) => {
      const request = client.request({
        ':method': 'POST',
        ':path': path,
        'content-type': 'application/json',
        ...headers,
      });
      const chunks: Buffer[] = [];
      const chunkLengths: number[] = [];
      let responseHeaders: Readonly<Record<string, unknown>> = {};
      let status = 0;
      request.on('response', (headers) => {
        responseHeaders = headers;
        status = Number(headers[':status']);
      });
      request.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
        chunkLengths.push(chunk.byteLength);
      });
      request.end(body);
      await once(request, 'end');
      const bodyBytes = Buffer.concat(chunks);
      return {
        body: bodyBytes.toString('utf8'),
        bodyBytes,
        chunkLengths,
        headers: responseHeaders,
        status,
      };
    };

    try {
      const synthetic = await app.request('/api/nanohost/transport/session/admit', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${secret}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({}),
      });
      expect(synthetic.status).not.toBe(200);

      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') {
        throw new Error('Native HTTP/2 test server did not expose a TCP address.');
      }
      const origin = `http://127.0.0.1:${address.port}`;
      firstClient = connectHttp2(origin);
      await once(firstClient, 'connect');

      await expect(admit(firstClient)).resolves.toEqual({
        body: expect.objectContaining({
          connectionGeneration: 1,
          identityId: 'integration_nanohost_main',
          mayCarryWork: true,
          role: 'authoritative',
        }),
        status: 200,
      });
      expect(await readTarget()).toMatchObject({
        connectionGeneration: 1,
        freshEmpty: false,
        predecessorFenced: false,
        ready: false,
      });
      const receiptStoreId = 'b'.repeat(64);
      const readinessPayload = (physicalEpoch: string, hostSequence = 1) =>
        JSON.stringify({
          physicalEpoch,
          receiptStoreId,
          freshEmpty: true,
          predecessorFenced: true,
          ready: true,
          hostSequence,
          liveSandboxes: [],
          liveMounts: [],
        });
      const exchangePayload = (physicalEpoch: string, connectionGeneration: number, seq: number) =>
        JSON.stringify({
          schemaVersion: 1,
          session: { physicalEpoch, connectionGeneration, receiptStoreId },
          seq,
          appliedRevision: 0,
          health: { status: 'healthy', ownerReviewLagMs: 0 },
          objects: [],
        });
      const preReadyPoll = await postEffect(
        firstClient,
        '/api/nanohost/transport/objects/exchange',
        exchangePayload('hepoch_019af584-0000-7abc-8123-456789abcdef', 1, 1)
      );
      expect(Math.floor(preReadyPoll.status / 100)).not.toBe(2);
      const syntheticReadiness = await app.request('/api/nanohost/transport/session/readiness', {
        method: 'POST',
        body: '{}',
        headers: { 'content-type': 'application/json' },
      });
      expect(Math.floor(syntheticReadiness.status / 100)).not.toBe(2);
      const nonemptyReadiness = await postEffect(
        firstClient,
        '/api/nanohost/transport/session/readiness',
        '{"ready":true}'
      );
      expect(Math.floor(nonemptyReadiness.status / 100)).not.toBe(2);
      await expect(
        postEffect(
          firstClient,
          '/api/nanohost/transport/session/readiness',
          readinessPayload('hepoch_019af584-0000-7abc-8123-456789abcdef')
        )
      ).resolves.toMatchObject({ body: '', status: 204 });
      expect(await readTarget()).toMatchObject({
        connectionGeneration: 1,
        freshEmpty: true,
        physicalEpoch: 'hepoch_019af584-0000-7abc-8123-456789abcdef',
        predecessorFenced: true,
        ready: true,
      });
      const firstExchange = await postEffect(
        firstClient,
        '/api/nanohost/transport/objects/exchange',
        exchangePayload('hepoch_019af584-0000-7abc-8123-456789abcdef', 1, 1)
      );
      expect(firstExchange.status).toBe(200);
      expect(JSON.parse(firstExchange.body)).toMatchObject({
        schemaVersion: 1,
        objects: [],
      });
      await expect(
        postEffect(firstClient, '/api/nanohost/transport/effects/attempt-session.cleanup')
      ).resolves.toMatchObject({ status: 401 });
      secondClient = connectHttp2(origin);
      await once(secondClient, 'connect');
      await expect(admit(secondClient)).resolves.toEqual({
        body: expect.objectContaining({
          connectionGeneration: 2,
          identityId: 'integration_nanohost_main',
          mayCarryWork: false,
          role: 'candidate',
        }),
        status: 200,
      });
      expect(acceptedSessions).toHaveLength(2);
      const firstServerSession = acceptedSessions[0];
      const secondServerSession = acceptedSessions[1];
      if (!firstServerSession || !secondServerSession) {
        throw new Error('Native HTTP/2 server did not retain both accepted sessions.');
      }
      expect(authority.mayCarryWork(firstServerSession)).toBe(true);
      expect(authority.mayCarryWork(secondServerSession)).toBe(false);
      const candidateExchange = await postEffect(
        secondClient,
        '/api/nanohost/transport/objects/exchange',
        exchangePayload('hepoch_019af584-0001-7abc-8123-456789abcdef', 2, 1)
      );
      expect(Math.floor(candidateExchange.status / 100)).not.toBe(2);
      const candidateReadiness = await postEffect(
        secondClient,
        '/api/nanohost/transport/session/readiness',
        readinessPayload('hepoch_019af584-0001-7abc-8123-456789abcdef')
      );
      expect(Math.floor(candidateReadiness.status / 100)).not.toBe(2);
      await expect(
        dispatch.route(firstServerSession, {
          body: new Uint8Array(),
          credentialClass: 'worker-control',
          family: 'worker-control',
          path: '/worker-control/heartbeat',
        })
      ).resolves.toEqual({ status: 200 });
      await expect(
        dispatch.route(firstServerSession, {
          body: new Uint8Array(),
          credentialClass: 'capability',
          family: 'capability',
          path: '/capabilities/mcp/echo',
        })
      ).resolves.toEqual({ status: 200 });
      await expect(
        dispatch.route(secondServerSession, {
          body: new Uint8Array(),
          credentialClass: 'capability',
          family: 'capability',
          path: '/capabilities/mcp/echo',
        })
      ).rejects.toThrow(/connection|authoritative|fenc/i);
      expect(routeHandler).toHaveBeenCalledTimes(2);

      const observedCandidateClose = new Promise<void>((resolve) => {
        secondServerSession.prependOnceListener('close', () => resolve());
      });
      secondClient.destroy();
      await observedCandidateClose;
      await authority.closePhysicalConnection(secondServerSession);
      expect(authority.mayCarryWork(firstServerSession)).toBe(true);
      expect(authority.mayCarryWork(secondServerSession)).toBe(false);
      expect(authority.authoritativeGeneration('integration_nanohost_main')).toBe(1);
      expect(await readTarget()).toMatchObject({
        connectionGeneration: 2,
        freshEmpty: false,
        predecessorFenced: false,
        ready: false,
      });

      thirdClient = connectHttp2(origin);
      await once(thirdClient, 'connect');
      await expect(admit(thirdClient)).resolves.toEqual({
        body: expect.objectContaining({
          connectionGeneration: 3,
          identityId: 'integration_nanohost_main',
          mayCarryWork: false,
          role: 'candidate',
        }),
        status: 200,
      });
      expect(acceptedSessions).toHaveLength(3);
      const thirdServerSession = acceptedSessions[2];
      if (!thirdServerSession) {
        throw new Error('Native HTTP/2 server did not retain the successor session.');
      }

      const observedPredecessorClose = once(firstServerSession, 'close');
      firstClient.destroy();
      await observedPredecessorClose;
      // The physical event fences synchronously; join its existing native publication before SQL reads.
      await authority.closePhysicalConnection(firstServerSession);
      expect(authority.mayCarryWork(firstServerSession)).toBe(false);
      expect(authority.mayCarryWork(thirdServerSession)).toBe(true);
      expect(authority.authoritativeGeneration('integration_nanohost_main')).toBe(3);
      expect(await readTarget()).toMatchObject({
        connectionGeneration: 3,
        predecessorFenced: true,
        ready: false,
      });
      await expect(
        postEffect(
          thirdClient,
          '/api/nanohost/transport/session/readiness',
          readinessPayload('hepoch_019af584-0001-7abc-8123-456789abcdef', 2)
        )
      ).resolves.toMatchObject({ body: '', status: 204 });
      expect(await readTarget()).toMatchObject({
        connectionGeneration: 3,
        freshEmpty: true,
        physicalEpoch: 'hepoch_019af584-0001-7abc-8123-456789abcdef',
        predecessorFenced: true,
        ready: true,
      });
      const originalFence = {
        deploymentId,
        runtimeTargetId: 'integration_nanohost_main',
        physicalEpoch: 'hepoch_019af584-0000-7abc-8123-456789abcdef',
        minimumGeneration: 1,
      };
      const readAppliedFence = (
        placement: Parameters<typeof readAppliedNanoHostPhysicalEpochFence>[0],
        fenceRef: string | null
      ) =>
        readAdmittedNanoHostNamed(coreDb, 'nanohost.physical-epoch-fence', [placement, fenceRef]);
      const applied = await readAppliedFence(originalFence, null);
      expect(applied).toMatchObject({
        coveredGeneration: 1,
        fencedByEpoch: 'hepoch_019af584-0001-7abc-8123-456789abcdef',
        receipt: { receiptDigest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/) },
      });
      expect(await readAppliedFence(originalFence, applied!.receipt.receiptDigest)).toEqual(
        applied
      );
      expect(await readAppliedFence(originalFence, 'f'.repeat(64))).toBeNull();
      expect(
        await readAppliedFence(
          { ...originalFence, physicalEpoch: 'hepoch_019af584-0001-7abc-8123-456789abcdef' },
          null
        )
      ).toBeNull();
      await expect(
        postEffect(
          thirdClient,
          '/api/nanohost/transport/objects/exchange',
          exchangePayload('hepoch_019af584-0001-7abc-8123-456789abcdef', 3, 1)
        )
      ).resolves.toMatchObject({ status: 200 });

      fourthClient = connectHttp2(origin);
      await once(fourthClient, 'connect');
      await expect(admit(fourthClient)).resolves.toEqual({
        body: expect.objectContaining({
          connectionGeneration: 4,
          identityId: 'integration_nanohost_main',
          mayCarryWork: false,
          role: 'candidate',
        }),
        status: 200,
      });
      expect(acceptedSessions).toHaveLength(4);
      const fourthServerSession = acceptedSessions[3];
      if (!fourthServerSession) {
        throw new Error('Native HTTP/2 server did not retain the second successor session.');
      }
      const observedThirdClose = once(thirdServerSession, 'close');
      thirdClient.destroy();
      await observedThirdClose;
      await authority.closePhysicalConnection(thirdServerSession);
      expect(authority.mayCarryWork(thirdServerSession)).toBe(false);
      expect(authority.mayCarryWork(fourthServerSession)).toBe(true);
      await expect(
        postEffect(
          fourthClient,
          '/api/nanohost/transport/session/readiness',
          readinessPayload('hepoch_019af584-0002-7abc-8123-456789abcdef')
        )
      ).resolves.toMatchObject({ body: '', status: 204 });
      await expect(
        postEffect(
          fourthClient,
          '/api/nanohost/transport/objects/exchange',
          exchangePayload('hepoch_019af584-0002-7abc-8123-456789abcdef', 4, 1)
        )
      ).resolves.toMatchObject({ status: 200 });

      // Await the repeated close so its rejection cannot escape the non-throw oracle.
      await expect(
        Promise.resolve().then(() => authority.closePhysicalConnection(secondServerSession))
      ).resolves.not.toBeInstanceOf(Error);
      expect(authority.authoritativeGeneration('integration_nanohost_main')).toBe(4);
      expect(await readTarget()).toMatchObject({
        connectionGeneration: 4,
        physicalEpoch: 'hepoch_019af584-0002-7abc-8123-456789abcdef',
        predecessorFenced: true,
        ready: true,
      });

      const observedSoleClose = once(fourthServerSession, 'close');
      fourthClient.destroy();
      await observedSoleClose;
      await authority.closePhysicalConnection(fourthServerSession);
      expect(authority.authoritativeGeneration('integration_nanohost_main')).toBeNull();
      expect(await readTarget()).toMatchObject({
        connectionGeneration: 4,
        predecessorFenced: true,
        ready: false,
      });
    } finally {
      firstClient?.destroy();
      secondClient?.destroy();
      thirdClient?.destroy();
      fourthClient?.destroy();
      server.close();
      await shutdownControlStoreWorkerClient();
      closeTestCoreDb(coreDb);
    }
  });
});
