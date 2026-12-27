import { once } from 'node:events';
import { connect, createServer, type Http2ServerRequest } from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { Hono } from 'hono';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AuthVariables } from '../auth/middleware.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { createNanoHostObjectExchange } from './nanohost-object-exchange.js';
import type { NanoHostRuntimeTargetRecord } from './nanohost-runtime-target.js';
import type { AdmittedNanoHostTransportStorage } from './nanohost-transport-owner.js';
import {
  type NanoHostTransportReadinessController,
  registerNanoHostTransportReadinessRoute,
} from './nanohost-transport-readiness.js';
import {
  createNanoHostTransportSessionAuthority,
  readNanoHostPhysicalConnectionContext,
} from './nanohost-transport-session.js';

/*
 * Which report of a Host gives it more time. The whole story with a real Core is in
 * `../contract/a-host-lives-through-slow-storage.test.ts`; here are the reports that it cannot send.
 */

const stored = vi.hoisted(() => ({ target: null as NanoHostRuntimeTargetRecord | null }));
vi.mock('./nanohost-runtime-target.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./nanohost-runtime-target.js')>()),
  readNanoHostRuntimeTargetOffMain: async () => stored.target,
}));
// A storage that never answers: the time of a Host does not depend on it.
vi.mock('./nanohost-desired-objects-storage-ops.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./nanohost-desired-objects-storage-ops.js')>()),
  mutateNanoHostDesiredObjectsOffMain: () => new Promise(() => {}),
}));

const targetId = 'nh_report_time';
const deploymentId = allocateEntityId('dep');
const physicalEpoch = allocateEntityId('hepoch');
const receiptStoreId = 'a'.repeat(64);
const healthy = (seq: number) => ({ seq, healthy: true });

let losses: number;
/** Whether the storage can write that the Host is lost. */
let storesLoss: boolean;
let controller: NanoHostTransportReadinessController;
/** Connects the Host once more, and gives the new connection after Core took it as ready. */
let ready: () => Promise<object>;
let close: () => Promise<void>;

beforeEach(async () => {
  losses = 0;
  storesLoss = true;
  const app = new Hono<{ Variables: AuthVariables }>();
  const sessionAuthority = createNanoHostTransportSessionAuthority();
  const nativeStorage = {
    v2: {
      readNanoHostSnapshot: async (_query: unknown, { input }: { input: unknown }) => ({
        state: 'value',
        value: input,
      }),
    },
    owner: {
      transitionRuntimeTarget: async (
        _kernel: unknown,
        input: NanoHostRuntimeTargetRecord & { kind: string }
      ) => {
        if (input.kind === 'lease-expired') {
          if (!storesLoss) throw new ControlStoreWorkerError('unavailable', 'unknown');
          losses += 1;
          stored.target = { ...stored.target!, ready: false, physicalEpoch: null };
        } else stored.target = input;
        return { state: 'ready', value: stored.target };
      },
    },
    kernel: {},
  } as unknown as AdmittedNanoHostTransportStorage;
  controller = registerNanoHostTransportReadinessRoute({
    app,
    dataRoot: join(tmpdir(), 'unused-report-time-root'),
    nativeStorage,
    nanoHostConfig: {
      bind: { host: '127.0.0.1', port: 0 },
      credentialRef: 'nanohost-transport:test',
      credentialSlots: {
        A: { secretPath: '/tmp/a', companionPath: '/tmp/a.meta' },
        B: { secretPath: '/tmp/b', companionPath: '/tmp/b.meta' },
      },
      deploymentId,
      identityId: targetId,
      rendezvousUrl: 'http://127.0.0.1:0',
    },
    sessionAuthority,
  });

  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as { port: number };
  const clients: ReturnType<typeof connect>[] = [];
  let connectionGeneration = 0;
  let former: object | undefined;
  ready = async () => {
    if (former) await sessionAuthority.closePhysicalConnection(former);
    const client = connect(`http://127.0.0.1:${port}`);
    clients.push(client);
    const request = once(server, 'request');
    client.request({ ':path': '/' }).on('error', () => {});
    const [incoming] = (await request) as [Http2ServerRequest];
    const physicalConnection = readNanoHostPhysicalConnectionContext(incoming)!;
    former = physicalConnection;
    connectionGeneration += 1;
    sessionAuthority.admit({
      ...{ identityId: targetId, targetId, deploymentId },
      ...{ connectionGeneration, physicalConnection },
    });
    const { status } = await app.request(
      '/api/nanohost/transport/session/readiness',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ...{ physicalEpoch, receiptStoreId, hostSequence: connectionGeneration },
          ...{ freshEmpty: true, predecessorFenced: true, ready: true },
          ...{ liveSandboxes: [], liveMounts: [], slotCount: 1 },
        }),
      },
      { incoming }
    );
    expect(status).toBe(204);
    return physicalConnection;
  };
  close = async () => {
    for (const client of clients) client.destroy();
    server.close();
  };
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
});

afterEach(async () => {
  controller.stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
  await close();
});

const later = (seconds: number) => vi.advanceTimersByTimeAsync(seconds * 1000);

it('gives the Host its whole time again with each new report', async () => {
  const connection = await ready();
  for (const seq of [1, 2, 3]) {
    await later(59);
    controller.reportArrived(connection, healthy(seq));
  }
  await later(59);
  expect(controller.readConnectionReadiness(connection)).not.toBeNull();
  await later(2);
  expect(controller.readConnectionReadiness(connection)).toBeNull();
  expect(losses).toBe(1);
});

it.each([
  ['one that Core knows', { seq: 5, healthy: true }],
  ['one that is older', { seq: 4, healthy: true }],
  ['one of a Host that ends', { seq: 6, healthy: false }],
])('gives the Host no more time with %s', async (_, report) => {
  const connection = await ready();
  controller.reportArrived(connection, healthy(5));
  await later(50);
  controller.reportArrived(connection, report);
  await later(11);
  expect(controller.readConnectionReadiness(connection)).toBeNull();
  expect(losses).toBe(1);
});

it.each([
  ['more time with a report that names each object once', 1, true],
  ['no more time with a report that names one object twice', 2, false],
])('gives the Host %s', async (_, times, lives) => {
  const connection = await ready();
  const readiness = { targetId, identityId: targetId, deploymentId, physicalEpoch, receiptStoreId };
  const exchange = createNanoHostObjectExchange({
    now: () => new Date().toISOString(),
    requireExchangeReadiness: () => ({ ...readiness, connectionGeneration: 1, connectionId: 'c' }),
    readCurrentReadiness: () => null,
    readFallbackTargetId: () => targetId,
    readNativeStorage: () => undefined,
    readCoreDb: () => ({ dataRoot: join(tmpdir(), 'unused-report-time-root') }),
    onReport: controller.reportArrived,
    readSettledPreparedImage: async () => null,
    settlePreparedImage: async () => {},
  });
  const queued = { id: '1'.repeat(64), kind: 'image', phase: 'queued', waitsFor: [] };
  const report = {
    ...{ schemaVersion: 1, seq: 1, appliedRevision: 0 },
    session: { physicalEpoch, receiptStoreId, connectionGeneration: 1 },
    health: { status: 'healthy', ownerReviewLagMs: 0 },
    objects: Array(times).fill(queued),
  };
  await later(59);
  void exchange.exchange(connection, Buffer.from(JSON.stringify(report))).catch(() => {});
  // Its number is used in both cases.
  controller.reportArrived(connection, healthy(1));
  await later(2);
  expect(controller.readConnectionReadiness(connection) !== null).toBe(lives);
});

it('gives the Host no more time with a new connection, before a report comes over it', async () => {
  await ready();
  await later(50);
  const connection = await ready();
  await later(11);
  expect(controller.readConnectionReadiness(connection)).toBeNull();
  expect(losses).toBe(1);
});

it('keeps a Host lost whose time ended while Core could not store the loss', async () => {
  storesLoss = false;
  const connection = await ready();
  const lost = controller.readHostLease(targetId)!.loss;
  await later(61);
  controller.reportArrived(connection, healthy(1));
  expect(controller.readCurrentReadiness()).toBeNull();
  expect(controller.readConnectionReadiness(connection)).toBeNull();
  // A connection that Core took in this time carries no work either.
  const second = await ready();
  controller.reportArrived(second, healthy(2));
  expect(controller.readConnectionReadiness(second)).toBeNull();
  expect(lost.aborted).toBe(false);

  storesLoss = true;
  await later(2);
  expect(losses).toBe(1);
  expect(lost.aborted).toBe(true);
  // The same process comes back by a new connection, and has its whole time again.
  const third = await ready();
  await later(59);
  expect(controller.readConnectionReadiness(third)).not.toBeNull();
});
