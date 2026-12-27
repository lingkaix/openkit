import { once } from 'node:events';
import { connect, createServer, type Http2ServerRequest } from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { Hono } from 'hono';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AuthVariables } from '../auth/middleware.js';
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

const stored = vi.hoisted(() => ({
  byTarget: new Map<string, NanoHostRuntimeTargetRecord>(),
}));

vi.mock('./nanohost-runtime-target.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./nanohost-runtime-target.js')>()),
  readNanoHostRuntimeTargetOffMain: async (_dataRoot: string, targetId?: string) =>
    (targetId ? stored.byTarget.get(targetId) : undefined) ?? null,
}));

const hostA = 'nh_target_alpha';
const hostB = 'nh_target_beta';
const deploymentId = allocateEntityId('dep');
const epochA = allocateEntityId('hepoch');
const epochB = allocateEntityId('hepoch');
const storeA = 'a'.repeat(64);
const storeB = 'b'.repeat(64);

let lossesByTarget: Map<string, number>;
let controller: NanoHostTransportReadinessController;
let connectReady: (input: {
  readonly targetId: string;
  readonly physicalEpoch: string;
  readonly receiptStoreId: string;
  readonly slotCount: number;
  readonly hostSequence: number;
}) => Promise<object>;
let close: () => Promise<void>;

beforeEach(async () => {
  stored.byTarget.clear();
  lossesByTarget = new Map();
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
          lossesByTarget.set(input.targetId, (lossesByTarget.get(input.targetId) ?? 0) + 1);
          const prior = stored.byTarget.get(input.targetId);
          if (prior) {
            stored.byTarget.set(input.targetId, { ...prior, ready: false, physicalEpoch: null });
          }
          return { state: 'ready', value: stored.byTarget.get(input.targetId) ?? null };
        }
        stored.byTarget.set(input.targetId, input);
        return { state: 'ready', value: input };
      },
    },
    kernel: {},
  } as unknown as AdmittedNanoHostTransportStorage;

  controller = registerNanoHostTransportReadinessRoute({
    app,
    dataRoot: join(tmpdir(), 'unused-multi-target-root'),
    nativeStorage,
    nanoHostConfig: {
      bind: { host: '127.0.0.1', port: 0 },
      credentialRef: 'nanohost-transport:test',
      credentialSlots: {
        A: { secretPath: '/tmp/a', companionPath: '/tmp/a.meta' },
        B: { secretPath: '/tmp/b', companionPath: '/tmp/b.meta' },
      },
      deploymentId,
      identityId: hostA,
      rendezvousUrl: 'http://127.0.0.1:0',
    },
    sessionAuthority,
  });

  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as { port: number };
  const clients: ReturnType<typeof connect>[] = [];
  const genByTarget = new Map<string, number>();

  connectReady = async ({ targetId, physicalEpoch, receiptStoreId, slotCount, hostSequence }) => {
    const client = connect(`http://127.0.0.1:${port}`);
    clients.push(client);
    const request = once(server, 'request');
    client.request({ ':path': '/' }).on('error', () => {});
    const [incoming] = (await request) as [Http2ServerRequest];
    const physicalConnection = readNanoHostPhysicalConnectionContext(incoming)!;
    const connectionGeneration = (genByTarget.get(targetId) ?? 0) + 1;
    genByTarget.set(targetId, connectionGeneration);
    sessionAuthority.admit({
      identityId: targetId,
      targetId,
      deploymentId,
      connectionGeneration,
      physicalConnection,
    });
    const { status } = await app.request(
      '/api/nanohost/transport/session/readiness',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          physicalEpoch,
          receiptStoreId,
          hostSequence,
          freshEmpty: true,
          predecessorFenced: true,
          ready: true,
          liveSandboxes: [],
          liveMounts: [],
          slotCount,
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

it('tracks two simultaneously ready Hosts with independent per-target readiness and H1 leases', async () => {
  const connA = await connectReady({
    targetId: hostA,
    physicalEpoch: epochA,
    receiptStoreId: storeA,
    slotCount: 2,
    hostSequence: 1,
  });
  const connB = await connectReady({
    targetId: hostB,
    physicalEpoch: epochB,
    receiptStoreId: storeB,
    slotCount: 3,
    hostSequence: 1,
  });

  // Both connections keep their own target identity and readiness simultaneously.
  expect(controller.readConnectionReadiness(connA)?.targetId).toBe(hostA);
  expect(controller.readConnectionReadiness(connB)?.targetId).toBe(hostB);
  expect(controller.readHostLease(hostA)?.physicalEpoch).toBe(epochA);
  expect(controller.readHostLease(hostB)?.physicalEpoch).toBe(epochB);

  // Target B renews its lease while Target A goes silent past 60s.
  await later(40);
  controller.reportArrived(connB, { seq: 1, healthy: true });
  await later(25);

  // Target A is lost; Target B remains live and unaffected.
  expect(controller.readConnectionReadiness(connA)).toBeNull();
  expect(lossesByTarget.get(hostA)).toBe(1);
  expect(controller.readConnectionReadiness(connB)?.targetId).toBe(hostB);
  expect(lossesByTarget.get(hostB) ?? 0).toBe(0);
});
