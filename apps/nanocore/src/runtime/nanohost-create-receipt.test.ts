import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { type ClientHttp2Session, connect, createServer } from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getRequestListener } from '@hono/node-server';
import { Hono } from 'hono';
import { expect, it, onTestFinished } from 'vitest';
import type { AuthVariables } from '../auth/middleware.js';
import {
  createNanoHostTransportSessionAuthority,
  readNanoHostPhysicalConnectionContext,
} from '../auth/nanohost-transport-session.js';
import { openNanoHostTestOwner } from '../test-support/nanohost-owner.js';
import {
  createStockNanoHostPeer,
  TEST_CREATE_RECEIPT_STORE_ID,
} from '../test-support/stock-nanohost-peer.js';
import { testNanoHostReadiness } from '../test-support/nanohost-readiness.js';
import { closeTestCoreDb, createTestCoreDb } from '../test-support/store.js';
import {
  createNanoHostEffectRequest,
  nanoHostBackendSessionId,
  nanoHostSandboxId,
} from './nanohost-effect-identity.js';
import {
  createNanoHostSessionDispatch,
  registerNanoHostSessionEffectRoutes,
  registerNanoHostSessionSemanticRoutes,
} from './nanohost-session-dispatch.js';

const epoch = 'hepoch_019af584-0000-7abc-8123-456789abcdef';
const digestHex = 'a'.repeat(64);
const incarnationId = 'sbxi_019af584-1234-7abc-8123-456789abcdef';
const packageSnapshotId = 'package-create';
const paths = {
  poll: '/api/nanohost/transport/effects/sandbox.create',
  result: '/api/nanohost/transport/effects/sandbox.create/result',
  receiptPoll: '/api/nanohost/transport/receipts/poll',
  receiptReport: '/api/nanohost/transport/receipts/report',
};

async function createReceiptTransport() {
  const root = mkdtempSync(join(tmpdir(), 'openkit-create-receipt-'));
  const coreDb = createTestCoreDb(root);
  const target = {
    targetId: 'receipt-host',
    identityId: 'receipt-host',
    deploymentId: 'receipt-deployment',
  };
  const nanoHost = openNanoHostTestOwner();
  const nativeStorage = { state: 'ready', value: nanoHost.storage } as const;
  const authority = createNanoHostTransportSessionAuthority();
  const dispatch = createNanoHostSessionDispatch({
    coreDb,
    nativeStorage,
    sessionAuthority: authority,
  });
  const app = new Hono<{ Variables: AuthVariables }>();
  registerNanoHostSessionEffectRoutes({ app, dispatch });
  registerNanoHostSessionSemanticRoutes({
    app,
    coreDb,
    dispatch,
    nanoHostConfig: target,
    nativeStorage,
  });
  let generation = 0;
  let physical: object | undefined;
  let client: ClientHttp2Session | undefined;
  const listener = getRequestListener(app.fetch);
  const server = createServer((request, response) => {
    const connection = readNanoHostPhysicalConnectionContext(request)!;
    if (physical !== connection) {
      physical = connection;
      authority.admit({
        connectionGeneration: generation,
        identityId: target.identityId,
        physicalConnection: connection,
        onClose: async (closed) => {
          if (closed.closedGeneration === null) return;
          await nanoHost.transition({
            kind: 'close',
            targetId: target.targetId,
            closedGeneration: closed.closedGeneration,
            authoritativeGeneration: closed.authoritativeGeneration,
            observedAt: new Date().toISOString(),
          });
        },
      });
    }
    void listener(request, response);
  });
  onTestFinished(async () => {
    client?.destroy();
    await authority.closeAllPhysicalConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeTestCoreDb(coreDb);
    rmSync(root, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Native test address unavailable.');
  const post = async (path: string, body: Readonly<Record<string, unknown>>) => {
    const stream = client!.request({
      ':method': 'POST',
      ':path': path,
      'content-type': 'application/json',
    });
    const response = once(stream, 'response');
    stream.end(JSON.stringify(body));
    const [headers] = await response;
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(chunk);
    return { status: Number(headers[':status']), body: Buffer.concat(chunks).toString() };
  };
  const peer = createStockNanoHostPeer({
    ...target,
    physicalEpoch: epoch,
    generation: () => generation,
    post,
  });
  const reconnect = async (storeId = TEST_CREATE_RECEIPT_STORE_ID) => {
    if (physical) await authority.closePhysicalConnection(physical);
    client?.destroy();
    const allocated = await nanoHost.transition({
      kind: 'allocate',
      ...target,
      observedAt: new Date().toISOString(),
    });
    if (!allocated) throw new Error('Native test generation is unavailable.');
    generation = allocated.connectionGeneration;
    client = connect(`http://127.0.0.1:${address.port}`);
    return post(
      '/api/nanohost/transport/session/readiness',
      testNanoHostReadiness(epoch, generation, storeId)
    );
  };
  const command = createNanoHostEffectRequest(
    {
      backendSessionId: nanoHostBackendSessionId(incarnationId, packageSnapshotId),
      packageSnapshotId,
    },
    'attempt-create',
    'sandbox.create',
    {
      incarnationId,
      sandboxId: nanoHostSandboxId(incarnationId),
      imageDigest: `sha256:${digestHex}`,
      environment: {},
      credentialBindings: [],
      policyIntent: { additionalFilesystemGrants: [], additionalNetworkEndpoints: [] },
      storage: {
        storageRef: 'storage-create',
        attachmentGeneration: 1,
        scopeDigest: `sha256:${digestHex}`,
        layoutDigest: `sha256:${digestHex}`,
        targets: [{ target: '/workspace', volumeRef: 'volume-one' }],
      },
    }
  );
  return { dispatch, peer, reconnect, post, command, generation: () => generation };
}

it('consumes a dropped Create result by its original Q on a successor connection', async () => {
  const { dispatch, peer, reconnect, command, post } = await createReceiptTransport();
  expect((await reconnect()).status).toBe(204);
  const consumed: unknown[] = [];
  const pending = dispatch.effect({
    ...command,
    beforeDelivery: () => () => undefined,
    consumeResult: async (value) => {
      consumed.push(value);
    },
  });
  expect((await peer.create({ dropResult: true })).status).toBe(200);
  expect(consumed).toHaveLength(0);
  expect((await reconnect()).status).toBe(204);
  expect((await peer.exchangeReceipts()).status).toBe(204);
  expect(await pending).toMatchObject({ state: 'created', receiptPhysicalEpoch: epoch });
  expect(consumed).toHaveLength(1);
  expect(peer.providerCreateCalls()).toBe(1);
  expect((await post(paths.poll, {})).status).toBe(204);
  expect(
    (
      await post(paths.result, {
        requestId: command.requestId,
        state: 'created',
        outcomeDigest: `sha256:${digestHex}`,
      })
    ).status
  ).toBe(409);
});

it('holds a possibly delivered Create when the successor reports a missing key', async () => {
  const { dispatch, reconnect, command, post, generation } = await createReceiptTransport();
  expect((await reconnect()).status).toBe(204);
  let consumed = false;
  const pending = dispatch.effect({
    ...command,
    beforeDelivery: () => () => undefined,
    consumeResult: async () => {
      consumed = true;
    },
  });
  expect((await post(paths.poll, {})).status).toBe(200);
  expect((await reconnect()).status).toBe(204);
  const poll = await post(paths.receiptPoll, { schemaVersion: 1, retained: [] });
  expect(JSON.parse(poll.body).queries).toEqual([command.requestId]);
  expect(
    (
      await post(paths.receiptReport, {
        schemaVersion: 1,
        storeInstanceId: TEST_CREATE_RECEIPT_STORE_ID,
        currentPhysicalEpoch: epoch,
        lastReadinessGeneration: generation(),
        reports: [{ requestId: command.requestId, status: 'absent', record: null }],
      })
    ).status
  ).toBe(204);
  await expect(pending).rejects.toThrow('outcome is unknown');
  expect(consumed).toBe(false);
  expect((await post(paths.poll, {})).status).toBe(204);
  expect((await reconnect('c'.repeat(64))).status).toBe(409);
});

it('carries a queued Create once after reconnect when no prior write took place', async () => {
  const { dispatch, peer, reconnect, command, post } = await createReceiptTransport();
  expect((await reconnect()).status).toBe(204);
  let writes = 0;
  let consumed = 0;
  const pending = dispatch.effect({
    ...command,
    beforeDelivery: () => () => {
      writes++;
    },
    consumeResult: async () => {
      consumed++;
    },
  });
  expect((await reconnect()).status).toBe(204);
  expect((await peer.exchangeReceipts()).status).toBe(204);
  expect(writes).toBe(0);
  expect(peer.providerCreateCalls()).toBe(0);
  expect((await peer.create()).status).toBe(204);
  await expect(pending).resolves.toMatchObject({ state: 'created', receiptPhysicalEpoch: epoch });
  expect(writes).toBe(1);
  expect(consumed).toBe(1);
  expect(peer.providerCreateCalls()).toBe(1);
  expect((await post(paths.poll, {})).status).toBe(204);
});
