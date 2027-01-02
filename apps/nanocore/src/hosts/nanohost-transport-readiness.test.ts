import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import {
  connect,
  createServer,
  type Http2ServerRequest,
  type Http2ServerResponse,
} from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import {
  NANOHOST_MAX_SANDBOX_SLOTS,
  NANOHOST_OBJECT_EXCHANGE_MAX_BYTES,
  NANOHOST_OBJECT_EXCHANGE_MAX_OBJECTS,
} from '@openkit/worker-protocol';
import { Hono } from 'hono';
import { expect, it, vi } from 'vitest';
import type { AuthVariables } from '../auth/middleware.js';
import { SOURCE_BUILD_WORKER_IMAGE } from '../diagnostics/release-identity.js';
import { prepareDatabases } from '../storage/boot-preparation.js';
import { ControlStoreBusyError } from '../storage/control-store-config.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { shutdownCoreStorageClient } from '../storage/core-write-entry.js';
import { type AbsoluteMonotonicDeadline, remainingTimeMs } from '../storage/core-write-time.js';
import { createNanoHostCalls } from './nanohost-calls.js';
import { mutateNanoHostRuntimeTargetOffMain } from './nanohost-lifecycle.js';
import {
  createNanoHostObjectExchange,
  type NanoHostExchangeReadiness,
} from './nanohost-object-exchange.js';
import { registerNanoHostTransportAdmissionRoutes } from './nanohost-transport-admission.js';
import { registerNanoHostTransportObjectRoutes } from './nanohost-transport-objects.js';
import {
  type AdmittedNanoHostTransportStorage,
  createTargetPublicationBarrier,
} from './nanohost-transport-owner.js';
import {
  DEFAULT_HOST_LEASE_TTL_MS,
  registerNanoHostTransportReadinessRoute,
} from './nanohost-transport-readiness.js';
import {
  createNanoHostTransportSessionAuthority,
  readNanoHostPhysicalConnectionContext,
} from './nanohost-transport-session.js';
import { createOpenKitAccessTokenSecret } from './nanohost-transport-token.js';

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
      readNanoHostSnapshot: async (
        _query: unknown,
        _params: unknown,
        deadline: AbsoluteMonotonicDeadline
      ) => {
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

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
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
            slotCount: 1,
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
      expect(errorSpy).toHaveBeenCalledWith(
        'nanohost_transport_readiness_storage_unavailable',
        expect.objectContaining({
          causes: expect.arrayContaining([
            expect.objectContaining({ class: 'ControlStoreWorkerError', code: 'unavailable' }),
          ]),
        })
      );
    } finally {
      errorSpy.mockRestore();
    }
  } finally {
    controller.stop();
    client?.destroy();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    );
  }
});

it('logs the redacted storage cause without secrets when admission returns 503', async () => {
  const app = new Hono<{ Variables: AuthVariables }>();
  const sessionAuthority = createNanoHostTransportSessionAuthority();
  const secret = createOpenKitAccessTokenSecret();
  const nativeStorage: AdmittedNanoHostTransportStorage = {
    owner: {
      readSnapshot: async () => ({ state: 'unavailable', owner: 'nanohost', reason: 'missing' }),
      readIngressSealed: async () => ({
        state: 'unavailable',
        owner: 'nanohost',
        reason: 'missing',
      }),
      transport: async () => {
        throw new ControlStoreWorkerError('busy', 'not-committed');
      },
      harnessLifecycle: async () => {
        throw new Error('unexpected harness');
      },
      transitionRuntimeTarget: async () => {
        throw new Error('unexpected transition');
      },
    },
    kernel: {},
  };

  registerNanoHostTransportAdmissionRoutes({
    app,
    nativeStorage: { state: 'ready', value: nativeStorage },
    sessionAuthority,
    calls: createNanoHostCalls(),
  });

  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const response = await app.request('/api/nanohost/transport/session/admit', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${secret}`,
        'content-type': 'application/json',
      },
      body: '{}',
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      code: 'nanohost_transport_storage_unavailable',
    });
    expect(errorSpy).toHaveBeenCalledWith(
      'nanohost_transport_admission_storage_unavailable',
      expect.objectContaining({
        causes: expect.arrayContaining([
          expect.objectContaining({ class: 'ControlStoreWorkerError', code: 'busy' }),
        ]),
      })
    );
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(secret);
  } finally {
    errorSpy.mockRestore();
  }
});

it('returns 503 (never 409) and logs ControlStoreBusyError when readiness hits lock or checkpoint pressure', async () => {
  const app = new Hono<{ Variables: AuthVariables }>();
  const sessionAuthority = createNanoHostTransportSessionAuthority();
  const publicationBarrier = createTargetPublicationBarrier();
  const targetId = 'nh_ready_busy';
  const deploymentId = allocateEntityId('dep');
  const physicalEpoch = allocateEntityId('hepoch');

  const nativeStorage: AdmittedNanoHostTransportStorage = {
    publicationBarrier,
    v2: {
      readNanoHostSnapshot: async () => ({ state: 'value', value: { kind: 'ready' } }),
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
        throw new ControlStoreBusyError({
          diagnostic: {
            mode: 'write',
            limitingCondition: 'wal_pressure_bytes',
            actualValue: 8192,
            configuredBound: 4096,
            checkpointProgress: {
              available: true,
              walBytes: 8192,
              walAgeMs: 100,
              busy: true,
              loggedFrames: 2,
              copiedFrames: 0,
            },
          },
        });
      },
    },
    kernel: {},
  };

  const controller = registerNanoHostTransportReadinessRoute({
    app,
    dataRoot: join(tmpdir(), 'unused-readiness-busy-root'),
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

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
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
            slotCount: 1,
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
      expect(errorSpy).toHaveBeenCalledWith(
        'nanohost_transport_readiness_storage_unavailable',
        expect.objectContaining({
          causes: expect.arrayContaining([
            expect.objectContaining({ class: 'ControlStoreBusyError', code: 'wal_pressure_bytes' }),
          ]),
        })
      );
    } finally {
      errorSpy.mockRestore();
    }
  } finally {
    controller.stop();
    client?.destroy();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    );
  }
});

it('returns 503 (never 409) and logs ControlStoreBusyError on object exchange under lock pressure', async () => {
  const app = new Hono<{ Variables: AuthVariables }>();
  const sessionAuthority = createNanoHostTransportSessionAuthority();
  const targetId = 'nh_exchange_busy';
  const deploymentId = allocateEntityId('dep');

  registerNanoHostTransportObjectRoutes({
    app,
    sessionAuthority,
    objectExchange: {
      exchange: async () => {
        throw new ControlStoreBusyError({
          diagnostic: {
            mode: 'write',
            limitingCondition: 'sqlite_lock_busy',
            actualValue: null,
            configuredBound: 5000,
            checkpointProgress: { available: false },
          },
        });
      },
    } as unknown as Parameters<typeof registerNanoHostTransportObjectRoutes>[0]['objectExchange'],
  });

  let capturePair!: (pair: {
    readonly incoming: Http2ServerRequest;
    readonly outgoing: Http2ServerResponse;
  }) => void;
  const capturedPair = new Promise<{
    readonly incoming: Http2ServerRequest;
    readonly outgoing: Http2ServerResponse;
  }>((resolve) => {
    capturePair = resolve;
  });
  const server = createServer((incoming, outgoing) => {
    capturePair({ incoming, outgoing });
    outgoing.once('finish', () => {});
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

    const { incoming, outgoing } = await capturedPair;
    const physical = readNanoHostPhysicalConnectionContext(incoming);
    if (!physical) throw new Error('Expected native physical connection.');
    sessionAuthority.admit({
      identityId: targetId,
      targetId,
      deploymentId,
      connectionGeneration: 1,
      physicalConnection: physical,
    });

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const response = await app.request(
        '/api/nanohost/transport/objects/exchange',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        },
        { incoming, outgoing }
      );
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({
        code: 'nanohost_object_storage_unavailable',
      });
      expect(errorSpy).toHaveBeenCalledWith(
        'nanohost_object_exchange_storage_unavailable',
        expect.objectContaining({
          causes: expect.arrayContaining([
            expect.objectContaining({ class: 'ControlStoreBusyError', code: 'sqlite_lock_busy' }),
          ]),
        })
      );
    } finally {
      errorSpy.mockRestore();
    }
  } finally {
    client?.destroy();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    );
  }
});

it('rejects omitted, zero, or out-of-range slotCount on readiness instead of defaulting to one', async () => {
  const app = new Hono<{ Variables: AuthVariables }>();
  const sessionAuthority = createNanoHostTransportSessionAuthority();
  const targetId = 'nh_ready_slot_bounds';
  const deploymentId = allocateEntityId('dep');
  const physicalEpoch = allocateEntityId('hepoch');

  const nativeStorage: AdmittedNanoHostTransportStorage = {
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
        throw new Error('should reject invalid slotCount before storage transition');
      },
    },
    kernel: {},
  };

  const controller = registerNanoHostTransportReadinessRoute({
    app,
    dataRoot: join(tmpdir(), 'unused-readiness-slot-bounds'),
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

    const base = {
      physicalEpoch,
      receiptStoreId: 'a'.repeat(64),
      freshEmpty: true,
      predecessorFenced: true,
      ready: true,
      hostSequence: 1,
      liveSandboxes: [],
      liveMounts: [],
    };
    for (const badBody of [
      base,
      { ...base, slotCount: 0 },
      { ...base, slotCount: -2 },
      { ...base, slotCount: NANOHOST_MAX_SANDBOX_SLOTS + 1 },
      { ...base, slotCount: 4, machineMaxSandboxes: 2 },
      { ...base, slotCount: 4, machineMaxSandboxes: NANOHOST_MAX_SANDBOX_SLOTS + 1 },
    ]) {
      const response = await app.request(
        '/api/nanohost/transport/session/readiness',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(badBody),
        },
        { incoming }
      );
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: 'nanohost_readiness_rejected' });
    }
  } finally {
    controller.stop();
    client?.destroy();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    );
  }
});

it('accepts full 512-entry inventory key count and exact maxSnapshotBytes while rejecting one byte over', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-inv-bounds-'));
  try {
    await prepareDatabases(dataRoot, {
      freshInitialization: true,
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    });
    const deploymentId = allocateEntityId('dep');
    const physicalEpoch = allocateEntityId('hepoch');
    const targetId = 'nh_inv_bounds';
    const receiptStoreId = 'a'.repeat(64);
    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'allocate',
      targetId,
      deploymentId,
      identityId: targetId,
      observedAt: '2026-12-27T18:09:59.000Z',
    });
    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'ready',
      targetId,
      deploymentId,
      identityId: targetId,
      connectionGeneration: 1,
      physicalEpoch,
      receiptStoreId,
      freshEmpty: true,
      predecessorFenced: true,
      ready: true,
      hostSequence: 1,
      slotCount: 2,
      liveSandboxes: [],
      liveMounts: [],
      observedAt: '2026-12-27T18:10:00.000Z',
    });

    const readiness: NanoHostExchangeReadiness = {
      targetId,
      identityId: targetId,
      deploymentId,
      connectionGeneration: 1,
      connectionId: 'conn_inv_bounds',
      physicalEpoch,
      receiptStoreId,
    };
    const leaseLoss = new AbortController();
    const exchange = createNanoHostObjectExchange({
      now: () => '2026-12-27T18:10:00.000Z',
      requireExchangeReadiness: () => readiness,
      readCurrentReadiness: () => readiness,
      readTargetReadiness: (id) => (id === targetId ? readiness : null),
      listReadyTargets: () => [readiness],
      readHostLease: () => ({ physicalEpoch, loss: leaseLoss.signal }),
      readFallbackTargetId: () => targetId,
      readNativeStorage: () => undefined,
      readCoreDb: () => ({ dataRoot }),
      onReport: () => {},
      readSettledPreparedImage: async () => null,
      settlePreparedImage: async () => {},
    });

    const makeObjects = (count: number) =>
      Array.from({ length: count }, (_, index) => ({
        id: `obj_${index}`,
        kind: 'sandbox' as const,
        phase: 'running' as const,
        attempt: 1,
        facts: {
          requestId: `sha256:${'a'.repeat(64)}`,
          state: 'created',
          bridgeOpen: true,
          outcomeDigest: `sha256:${'b'.repeat(64)}`,
        },
      }));
    const fullInventoryJson = JSON.stringify({
      schemaVersion: 1,
      session: {
        physicalEpoch,
        connectionGeneration: 1,
        receiptStoreId,
      },
      seq: 1,
      appliedRevision: 0,
      health: { status: 'healthy', ownerReviewLagMs: 0 },
      objects: makeObjects(NANOHOST_OBJECT_EXCHANGE_MAX_OBJECTS * 2),
    });
    const baseByteLength = Buffer.byteLength(fullInventoryJson, 'utf8');
    expect(baseByteLength).toBeLessThanOrEqual(NANOHOST_OBJECT_EXCHANGE_MAX_BYTES);

    const exactBoundBytes = new Uint8Array(
      Buffer.from(
        fullInventoryJson + ' '.repeat(NANOHOST_OBJECT_EXCHANGE_MAX_BYTES - baseByteLength),
        'utf8'
      )
    );
    expect(exactBoundBytes.byteLength).toBe(NANOHOST_OBJECT_EXCHANGE_MAX_BYTES);
    const connection = { targetId };
    const desired = await exchange.exchange(connection, exactBoundBytes);
    expect(desired).toMatchObject({
      schemaVersion: 1,
      session: { physicalEpoch, connectionGeneration: 1 },
      objects: [],
    });

    const aboveByteBound = new Uint8Array(
      Buffer.from(
        fullInventoryJson + ' '.repeat(NANOHOST_OBJECT_EXCHANGE_MAX_BYTES - baseByteLength + 1),
        'utf8'
      )
    );
    expect(aboveByteBound.byteLength).toBe(NANOHOST_OBJECT_EXCHANGE_MAX_BYTES + 1);
    await expect(exchange.exchange(connection, aboveByteBound)).rejects.toMatchObject({
      status: 400,
      code: 'nanohost_object_sync_invalid',
    });

    const aboveObjectCount = new Uint8Array(
      Buffer.from(
        JSON.stringify({
          schemaVersion: 1,
          session: {
            physicalEpoch,
            connectionGeneration: 1,
            receiptStoreId,
          },
          seq: 2,
          appliedRevision: 0,
          health: { status: 'healthy', ownerReviewLagMs: 0 },
          objects: makeObjects(NANOHOST_OBJECT_EXCHANGE_MAX_OBJECTS * 2 + 1),
        }),
        'utf8'
      )
    );
    await expect(exchange.exchange(connection, aboveObjectCount)).rejects.toMatchObject({
      status: 400,
      code: 'nanohost_object_sync_invalid',
    });
  } finally {
    await shutdownCoreStorageClient(dataRoot).catch(() => {});
    rmSync(dataRoot, { recursive: true, force: true });
  }
});
