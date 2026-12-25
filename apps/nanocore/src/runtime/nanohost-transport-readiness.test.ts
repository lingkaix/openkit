import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { connect, createServer, type Http2ServerRequest } from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { Hono } from 'hono';
import { expect, it } from 'vitest';
import type { AuthVariables } from '../auth/middleware.js';
import {
  createNanoHostTransportSessionAuthority,
  readNanoHostPhysicalConnectionContext,
} from '../auth/nanohost-transport-session.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { type AbsoluteMonotonicDeadline, remainingTimeMs } from '../storage/core-write-time.js';
import {
  type AdmittedNanoHostTransportStorage,
  createTargetPublicationBarrier,
} from '../storage/nanohost-transport-owner.js';
import {
  DEFAULT_HOST_LEASE_TTL_MS,
  registerNanoHostTransportReadinessRoute,
} from './nanohost-transport-readiness.js';

/** NanoHost checks its own limits against the same value, so the two sides cannot drift apart. */
it('waits for a silent Host as long as the shared Host contract says', () => {
  const contract = JSON.parse(
    readFileSync(
      new URL('../../../../docs/core/nanohost-object-contract.json', import.meta.url),
      'utf8'
    )
  );
  expect(DEFAULT_HOST_LEASE_TTL_MS).toBe(contract.bounds.leaseTtlMs);
});

it('bounds readiness write under one 15 s deadline and returns 503 with lost publication on unknown write timeout', async () => {
  const app = new Hono<{ Variables: AuthVariables }>();
  const sessionAuthority = createNanoHostTransportSessionAuthority();
  const publicationBarrier = createTargetPublicationBarrier();
  const observedDeadlines: AbsoluteMonotonicDeadline[] = [];
  const targetId = 'nh_ready_deadline';
  const deploymentId = allocateEntityId('dep');
  const physicalEpoch = allocateEntityId('hepoch');

  const nativeStorage: AdmittedNanoHostTransportStorage = {
    publicationBarrier,
    v2: {
      readNanoHostSnapshot: async (_query, _params, deadline) => {
        observedDeadlines.push(deadline);
        return { state: 'value', value: { kind: 'ready' } };
      },
      submitTargetClose: async () => {
        throw new Error('unexpected close');
      },
    } as unknown as NonNullable<AdmittedNanoHostTransportStorage['v2']>,
    owner: {
      readSnapshot: async () => ({ state: 'unavailable', owner: 'nanohost', reason: 'missing' }),
      readIngressSealed: async () => ({
        state: 'unavailable',
        owner: 'nanohost',
        reason: 'missing',
      }),
      transport: async () => {
        throw new Error('unexpected transport');
      },
      harnessLifecycle: async () => {
        throw new Error('unexpected harness');
      },
      transitionRuntimeTarget: async () => {
        throw new ControlStoreWorkerError('unavailable', 'unknown');
      },
    },
    kernel: {},
  };

  const controller = registerNanoHostTransportReadinessRoute({
    app,
    dataRoot: join(tmpdir(), 'unused-readiness-root'),
    nativeStorage: { state: 'ready', value: nativeStorage },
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

  let captureRequest!: (request: Http2ServerRequest) => void;
  const capturedRequest = new Promise<Http2ServerRequest>((resolve) => {
    captureRequest = resolve;
  });
  const server = createServer((request, response) => {
    captureRequest(request);
    response.once('finish', () => {});
  });
  let client: ReturnType<typeof connect> | undefined;
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing test listener.');
    client = connect(`http://127.0.0.1:${address.port}`);
    const stream = client.request({ ':path': '/' });
    stream.resume();
    stream.end();

    const incoming = await capturedRequest;
    const physical = readNanoHostPhysicalConnectionContext(incoming);
    if (!physical) throw new Error('Expected native physical connection.');
    sessionAuthority.admit({
      identityId: targetId,
      targetId,
      deploymentId,
      connectionGeneration: 1,
      physicalConnection: physical,
    });

    const response = await app.request(
      '/api/nanohost/transport/session/readiness',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          physicalEpoch,
          receiptStoreId: 'a'.repeat(64),
          freshEmpty: true,
          predecessorFenced: true,
          ready: true,
          hostSequence: 1,
          liveSandboxes: [],
          liveMounts: [],
        }),
      },
      { incoming }
    );

    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      code: 'nanohost_transport_storage_unavailable',
    });
    expect(observedDeadlines).toHaveLength(1);
    expect(observedDeadlines[0]?.originBudgetMs).toBe(15_000);
    expect(remainingTimeMs(observedDeadlines[0]!)).toBeGreaterThan(0);
    expect(publicationBarrier.recoveryObligations(targetId)).toHaveLength(1);
    expect(publicationBarrier.recoveryObligations(targetId)[0]?.stage).toBe('lost');
  } finally {
    controller.stop();
    client?.destroy();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    );
  }
});
