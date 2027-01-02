import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { connect, createServer } from 'node:http2';
import { workerEnvironmentPurgeConfirmation } from '@openkit/app-api-schemas';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createExecutionModule } from '../composition/execution.js';
import type { GatewayModule } from '../composition/gateway.js';
import { createHostsModule, type HostsCoreModule } from '../composition/hosts.js';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import { SOURCE_BUILD_WORKER_IMAGE } from '../diagnostics/release-identity.js';
import { readNanoHostDesiredObjectOffMain } from '../hosts/nanohost-desired-objects-storage-ops.js';
import {
  NanoHostEffectNotEnqueuedError,
  workerEnvironmentEffectRequestId,
} from '../hosts/nanohost-effect-identity.js';
import { mutateNanoHostRuntimeTargetOffMain } from '../hosts/nanohost-lifecycle.js';
import { createNanoHostObjectExchange } from '../hosts/nanohost-object-exchange.js';
import { readNanoHostPhysicalConnectionContext } from '../hosts/nanohost-transport-session.js';
import { ProviderRegistry } from '../providers/registry.js';
import { createWorkerEnvironmentRuntimeEffects } from '../runtime/worker-environment-runtime-effects.js';
import {
  mutateWorkerStorageBindingOffMain,
  readWorkerStorageBindingOffMain,
  settleExpiredWorkerStoragePurgesOffMain,
} from '../runtime/worker-storage-binding-storage-ops.js';
import { createWorkerEnvironmentOperations } from '../worker-environments/worker-environment-operations.js';
import { shutdownAllCoreStorageClients } from './core-write-entry.js';
import { serverStoragePath } from './fs-layout.js';
import { fenceHost } from './test-support/fenced-host.js';
import {
  bringHostOnline,
  closeWorkerEnvironmentFixtures,
  SAMPLE_LAYOUT,
  STORE_ID,
  seedMaterializedIdleVolume,
  setupAdminFixture,
} from './test-support/worker-environment-fixture.js';

function purgeInput(input: {
  readonly storageRef: string;
  readonly expectedRevision: number;
  readonly requestId: string;
}) {
  return { ...input, confirmation: workerEnvironmentPurgeConfirmation(input) };
}

afterEach(closeWorkerEnvironmentFixtures);

describe('The deletion of a Worker storage', () => {
  it('needs no Host for a storage without one and a proof of the erasure for every other one, and a repeat gets the same answer', async () => {
    const env = await setupAdminFixture({ initializePolicy: true });
    const { fixture, actor, caller, admission, workThreadId } = env;
    const targetId = 'nh_purge_test';
    const deploymentId = allocateEntityId('dep');
    const physicalEpoch = allocateEntityId('hepoch');
    await bringHostOnline(fixture.dataRoot, targetId, deploymentId, physicalEpoch, STORE_ID);

    const purgeStorage = vi.fn();
    const inspectStorage = vi.fn();
    const operations = createWorkerEnvironmentOperations({
      dataRoot: fixture.dataRoot,
      admission,
      runtimeEffects: {
        prepareImage: vi.fn(),
        inspectImage: vi.fn(),
        recoverImageEffect: vi.fn(),
        inspectStorage,
        purgeStorage,
      },
    });
    const opCtx = { actor, caller, workspaceId: fixture.workspaceId };

    // --- Never-materialized storage completes V6 cleanly without Host dispatch ---
    const hostlessRef = allocateEntityId('wst');
    await mutateWorkerStorageBindingOffMain(fixture.dataRoot, {
      kind: 'create',
      storageRef: hostlessRef,
      deploymentId,
      runtimeTargetId: targetId,
      workspaceId: fixture.workspaceId,
      layout: SAMPLE_LAYOUT,
    });
    const hostlessReqId = randomUUID();
    const hostlessResult = await operations.purge(
      opCtx,
      purgeInput({
        storageRef: hostlessRef,
        expectedRevision: 1,
        requestId: hostlessReqId,
      })
    );
    expect(hostlessResult).toEqual({
      environment: null,
      outcome: 'purged',
      requestId: hostlessReqId,
      storageRef: hostlessRef,
    });
    expect(purgeStorage).not.toHaveBeenCalled();
    expect(inspectStorage).not.toHaveBeenCalled();
    const purgedHostless = await readWorkerStorageBindingOffMain(fixture.dataRoot, hostlessRef);
    expect(purgedHostless?.state).toBe('purged');
    expect(purgedHostless?.deleteRequestId).toBe(hostlessReqId);

    // --- Materialized storage fresh purge requires authenticated erasureProof for V7 ---
    const mat1 = await seedMaterializedIdleVolume({
      fixture,
      dataRoot: fixture.dataRoot,
      workspaceId: fixture.workspaceId,
      threadId: workThreadId,
      userId: env.adminUserId,
      targetId,
      deploymentId,
      physicalEpoch,
      receiptStoreId: STORE_ID,
    });
    const mat1ReqId = randomUUID();
    let observedPurgeAuthorized: boolean | undefined;
    let observedPurgeTarget: unknown;
    purgeStorage.mockImplementationOnce(async (effect) => {
      observedPurgeAuthorized = await effect.authorize();
      observedPurgeTarget = effect.volumeTarget;
      return {
        state: 'purged',
        storageRef: mat1.storageRef,
        erasureProof: {
          kind: 'storage_purge_ack',
          storageRef: mat1.storageRef,
          attachmentGeneration: mat1.attachmentGeneration,
          deleteRequestId: mat1ReqId,
          physicalEpoch,
          receiptStoreId: STORE_ID,
          observedAt: new Date().toISOString(),
        },
      };
    });
    const mat1Result = await operations.purge(
      opCtx,
      purgeInput({
        storageRef: mat1.storageRef,
        expectedRevision: mat1.revision,
        requestId: mat1ReqId,
      })
    );
    expect(observedPurgeAuthorized).toBe(true);
    expect(observedPurgeTarget).toMatchObject({
      targetId,
      deploymentId,
      physicalEpoch,
      hostStoreId: STORE_ID,
    });
    expect(mat1Result).toEqual({
      environment: null,
      outcome: 'purged',
      requestId: mat1ReqId,
      storageRef: mat1.storageRef,
    });
    expect((await readWorkerStorageBindingOffMain(fixture.dataRoot, mat1.storageRef))?.state).toBe(
      'purged'
    );

    // --- Negative case on a fresh purge: state='purged' without erasureProof MUST NOT commit V7 ---
    const matUnproved = await seedMaterializedIdleVolume({
      fixture,
      dataRoot: fixture.dataRoot,
      workspaceId: fixture.workspaceId,
      threadId: workThreadId,
      userId: env.adminUserId,
      targetId,
      deploymentId,
      physicalEpoch,
      receiptStoreId: STORE_ID,
    });
    purgeStorage.mockResolvedValueOnce({
      state: 'purged',
      storageRef: matUnproved.storageRef,
    });
    const unprovedResult = await operations.purge(
      opCtx,
      purgeInput({
        storageRef: matUnproved.storageRef,
        expectedRevision: matUnproved.revision,
        requestId: randomUUID(),
      })
    );
    expect(unprovedResult.outcome).toBe('unknown');
    expect(unprovedResult.environment?.state).toBe('purge-pending');
    expect(
      (await readWorkerStorageBindingOffMain(fixture.dataRoot, matUnproved.storageRef))?.state
    ).toBe('purge-pending');

    // --- Lost Host reply stays unknown across immediate repeat AND expiry; mere `missing` stays purge-pending; verified tombstone finishes V7 ---
    const mat2 = await seedMaterializedIdleVolume({
      fixture,
      dataRoot: fixture.dataRoot,
      workspaceId: fixture.workspaceId,
      threadId: workThreadId,
      userId: env.adminUserId,
      targetId,
      deploymentId,
      physicalEpoch,
      receiptStoreId: STORE_ID,
    });
    purgeStorage.mockRejectedValueOnce(new Error('Host reply timed out'));
    const lostReqId = randomUUID();
    const lostFirst = await operations.purge(
      opCtx,
      purgeInput({
        storageRef: mat2.storageRef,
        expectedRevision: mat2.revision,
        requestId: lostReqId,
      })
    );
    expect(lostFirst.outcome).toBe('unknown');
    expect(lostFirst.environment?.state).toBe('purge-pending');
    expect(purgeStorage).toHaveBeenCalledTimes(3);

    // Immediate identical repeat MUST stay 'unknown' (NEVER 'retained') and issue ZERO second deletion.
    const lostRepeat = await operations.purge(
      opCtx,
      purgeInput({
        storageRef: mat2.storageRef,
        expectedRevision: mat2.revision,
        requestId: lostReqId,
      })
    );
    expect(lostRepeat.outcome).toBe('unknown');
    expect(lostRepeat.environment?.state).toBe('purge-pending');
    expect(purgeStorage).toHaveBeenCalledTimes(3);

    const dayMs = 86_400_000;
    const agePurgeRequest = (requestId: string) => {
      const createdMs = Date.now() - 8 * dayMs;
      const createdAt = new Date(createdMs).toISOString();
      const expiresAt = new Date(createdMs + 7 * dayMs).toISOString();
      expect(
        fixture.workspace
          .prepare(
            `UPDATE idempotency_requests SET created_at = ?, expires_at = ?
             WHERE command_name = 'worker_environment.purge' AND request_id = ?`
          )
          .run(createdAt, expiresAt, requestId).changes
      ).toBe(1);
      expect(
        fixture.workspace
          .prepare(
            `UPDATE audit_events SET created_at = ?
             WHERE action = 'worker_environment.purge.recorded' AND request_id = ?`
          )
          .run(createdAt, requestId).changes
      ).toBe(1);
    };

    // Age only lostReqId (exact 7d receipt lifetime + matching Audit created_at; purge_decided_at unchanged).
    agePurgeRequest(lostReqId);

    // Exact repeat after expiry STILL returns 'unknown' without revision_conflict or second deletion.
    const lostExpiredRepeat = await operations.purge(
      opCtx,
      purgeInput({
        storageRef: mat2.storageRef,
        expectedRevision: mat2.revision,
        requestId: lostReqId,
      })
    );
    expect(lostExpiredRepeat.outcome).toBe('unknown');
    expect(lostExpiredRepeat.environment?.state).toBe('purge-pending');
    expect(purgeStorage).toHaveBeenCalledTimes(3);

    // Changed input with the same expired requestId MUST refuse idempotency_key_conflict!
    await expect(
      operations.purge(
        opCtx,
        purgeInput({
          storageRef: mat2.storageRef,
          expectedRevision: mat2.revision + 1,
          requestId: lostReqId,
        })
      )
    ).rejects.toMatchObject({ code: 'idempotency_key_conflict', status: 409 });

    // NEGATIVE V7 check 1: ordinary `missing` with null digests and empty targets proves only absence -> stays purge-pending (`unknown`)!
    const pendingRev = lostFirst.environment!.revision;
    let observedInspectAuthorized: boolean | undefined;
    let observedInspectTarget: unknown;
    inspectStorage.mockImplementationOnce(async (effect) => {
      observedInspectAuthorized = await effect.authorize();
      observedInspectTarget = effect.volumeTarget;
      return {
        attachment: null,
        capacity: { availableBytes: 100, totalBytes: 100 },
        layoutDigest: null,
        scopeDigest: null,
        state: 'missing',
        storageRef: mat2.storageRef,
        targets: [],
      };
    });
    const bareMissingReqId = randomUUID();
    const bareMissingResult = await operations.purge(
      opCtx,
      purgeInput({
        storageRef: mat2.storageRef,
        expectedRevision: pendingRev,
        requestId: bareMissingReqId,
      })
    );
    expect(observedInspectAuthorized).toBe(true);
    expect(observedInspectTarget).toMatchObject({
      targetId,
      deploymentId,
      physicalEpoch,
      hostStoreId: STORE_ID,
    });
    expect(bareMissingResult.outcome).toBe('unknown');
    expect(bareMissingResult.environment?.state).toBe('purge-pending');
    expect(bareMissingResult.environment?.revision).toBe(pendingRev);
    expect((await readWorkerStorageBindingOffMain(fixture.dataRoot, mat2.storageRef))?.state).toBe(
      'purge-pending'
    );

    // The whole Volume is still there: this request keeps it.
    const seen = await readWorkerStorageBindingOffMain(fixture.dataRoot, mat2.storageRef);
    inspectStorage.mockResolvedValueOnce({
      attachment: null,
      capacity: { availableBytes: 100, totalBytes: 100 },
      layoutDigest: seen!.layoutDigest,
      scopeDigest: seen!.scopeDigest,
      state: 'available',
      storageRef: mat2.storageRef,
      targets: seen!.targets,
    });
    const retainedReqId = randomUUID();
    const retainedResult = await operations.purge(
      opCtx,
      purgeInput({
        storageRef: mat2.storageRef,
        expectedRevision: pendingRev,
        requestId: retainedReqId,
      })
    );
    expect(retainedResult.outcome).toBe('retained');

    // NEGATIVE V7 check 2: tombstone with wrong generation or wrong deleteRequestId refuses V7 and preserves purge-pending!
    inspectStorage.mockResolvedValueOnce({
      attachment: null,
      capacity: { availableBytes: 100, totalBytes: 100 },
      layoutDigest: null,
      scopeDigest: null,
      state: 'missing',
      storageRef: mat2.storageRef,
      targets: [],
      erasureProof: {
        kind: 'erasure_tombstone',
        storageRef: mat2.storageRef,
        attachmentGeneration: mat2.attachmentGeneration + 1,
        deleteRequestId: lostReqId,
        physicalEpoch,
        receiptStoreId: STORE_ID,
        observedAt: new Date().toISOString(),
      },
    });
    const wrongGenResult = await operations.purge(
      opCtx,
      purgeInput({
        storageRef: mat2.storageRef,
        expectedRevision: pendingRev,
        requestId: randomUUID(),
      })
    );
    expect(wrongGenResult.outcome).toBe('unknown');
    expect(wrongGenResult.environment?.state).toBe('purge-pending');
    expect((await readWorkerStorageBindingOffMain(fixture.dataRoot, mat2.storageRef))?.state).toBe(
      'purge-pending'
    );

    // POSITIVE V7 check: verified erasure tombstone matching exact Volume, generation, delete intent, Epoch, and store commits Deleted!
    inspectStorage.mockResolvedValueOnce({
      attachment: null,
      capacity: { availableBytes: 100, totalBytes: 100 },
      layoutDigest: null,
      scopeDigest: null,
      state: 'missing',
      storageRef: mat2.storageRef,
      targets: [],
      erasureProof: {
        kind: 'erasure_tombstone',
        storageRef: mat2.storageRef,
        attachmentGeneration: mat2.attachmentGeneration,
        deleteRequestId: lostReqId,
        physicalEpoch,
        receiptStoreId: STORE_ID,
        observedAt: new Date().toISOString(),
      },
    });
    const inspectReqId = randomUUID();
    const inspectedPurge = await operations.purge(
      opCtx,
      purgeInput({
        storageRef: mat2.storageRef,
        expectedRevision: pendingRev,
        requestId: inspectReqId,
      })
    );
    expect(inspectedPurge).toEqual({
      environment: null,
      outcome: 'purged',
      requestId: inspectReqId,
      storageRef: mat2.storageRef,
    });
    expect(inspectStorage).toHaveBeenCalledTimes(4);
    expect((await readWorkerStorageBindingOffMain(fixture.dataRoot, mat2.storageRef))?.state).toBe(
      'purged'
    );

    // A-PRT-105: each earlier request keeps the answer that it got, with a live receipt and after it.
    const repeatEarlier = async () => {
      expect(
        await operations.purge(
          opCtx,
          purgeInput({
            storageRef: mat2.storageRef,
            expectedRevision: mat2.revision,
            requestId: lostReqId,
          })
        )
      ).toEqual(lostFirst);
      expect(
        await operations.purge(
          opCtx,
          purgeInput({
            storageRef: mat2.storageRef,
            expectedRevision: pendingRev,
            requestId: bareMissingReqId,
          })
        )
      ).toEqual(bareMissingResult);
      expect(
        await operations.purge(
          opCtx,
          purgeInput({
            storageRef: mat2.storageRef,
            expectedRevision: pendingRev,
            requestId: retainedReqId,
          })
        )
      ).toEqual(retainedResult);
    };
    await repeatEarlier();

    // The receipt and the recorded decision commit together, and only the receipt ends, after 7 days.
    // Before expiry, with one of them gone too early, changed, or in a newer format, nothing is decided.
    const repeatRetained = (expectedRevision = pendingRev) =>
      operations.purge(
        opCtx,
        purgeInput({
          storageRef: mat2.storageRef,
          expectedRevision,
          requestId: retainedReqId,
        })
      );
    const receipt = `UPDATE idempotency_requests SET`;
    const audit = `UPDATE audit_events SET`;
    const ofRequest = ` WHERE request_id = ?`;
    const run = (sql: string) => fixture.workspace.prepare(sql + ofRequest).run(retainedReqId);
    const outcome = (column: string, value: string) =>
      `${column} = json_set(${column}, '$.purgeResult.outcome', '${value}')`;
    for (const [damage, repair] of [
      [
        `${receipt} ${outcome('response_json', 'purged')}`,
        `${receipt} ${outcome('response_json', 'retained')}`,
      ],
      [`${receipt} schema_version = 2`, `${receipt} schema_version = 1`],
      [`${audit} schema_version = 2`, `${audit} schema_version = 1`],
      [`${audit} action = 'lost'`, `${audit} action = 'worker_environment.purge.recorded'`],
      [
        `${receipt} request_key = 'x' || request_key`,
        `${receipt} request_key = substr(request_key, 2)`,
      ],
    ]) {
      run(damage!);
      for (const revision of [pendingRev, pendingRev + 1])
        await expect(repeatRetained(revision)).rejects.toMatchObject({ code: 'recovery_required' });
      run(repair!);
      expect(await repeatRetained()).toEqual(retainedResult);
    }

    // Age only the remaining tested pairs (exact 7d receipt lifetime + matching Audit created_at; purge_decided_at unchanged).
    agePurgeRequest(bareMissingReqId);
    agePurgeRequest(retainedReqId);
    // Retained-expired receipt + aged decision still replay identically and refuse changed input (A-PRT-109).
    await repeatEarlier();
    await expect(repeatRetained(pendingRev + 1)).rejects.toMatchObject({
      code: 'idempotency_key_conflict',
    });
    expect(purgeStorage).toHaveBeenCalledTimes(3);
    expect(inspectStorage).toHaveBeenCalledTimes(4);

    // After 7 days the receipt may be pruned. The aged recorded decision still answers identically.
    expect(run(`DELETE FROM idempotency_requests`).changes).toBe(1);
    expect(await repeatRetained()).toEqual(retainedResult);
    await expect(repeatRetained(pendingRev + 1)).rejects.toMatchObject({
      code: 'idempotency_key_conflict',
    });
    expect(purgeStorage).toHaveBeenCalledTimes(3);
    expect(inspectStorage).toHaveBeenCalledTimes(4);
  });

  it('asks for recovery when Core stopped between the deletion and its receipt (A-PRT-106)', async () => {
    const env = await setupAdminFixture({ initializePolicy: true });
    const { fixture, actor, caller, admission, workThreadId } = env;
    const targetId = 'nh_cut_test';
    const deploymentId = allocateEntityId('dep');
    const physicalEpoch = allocateEntityId('hepoch');
    await bringHostOnline(fixture.dataRoot, targetId, deploymentId, physicalEpoch, STORE_ID);

    const purgeStorage = vi.fn();
    const inspectStorage = vi.fn();
    const operations = createWorkerEnvironmentOperations({
      dataRoot: fixture.dataRoot,
      admission,
      runtimeEffects: {
        prepareImage: vi.fn(),
        inspectImage: vi.fn(),
        recoverImageEffect: vi.fn(),
        inspectStorage,
        purgeStorage,
      },
    });
    const opCtx = { actor, caller, workspaceId: fixture.workspaceId };

    // 1. Simulate crash immediately after V6 (hostless Ready -> Deleted) before Workspace receipt write.
    const hostlessRef = allocateEntityId('wst');
    await mutateWorkerStorageBindingOffMain(fixture.dataRoot, {
      kind: 'create',
      storageRef: hostlessRef,
      deploymentId,
      runtimeTargetId: targetId,
      workspaceId: fixture.workspaceId,
      layout: SAMPLE_LAYOUT,
    });
    const reqV6 = randomUUID();
    const v6Committed = await mutateWorkerStorageBindingOffMain(fixture.dataRoot, {
      kind: 'purge-pending',
      storageRef: hostlessRef,
      expectedRevision: 1,
      deleteRequestId: reqV6,
    });
    expect(v6Committed.state).toBe('purged');
    expect(v6Committed.deleteRequestId).toBe(reqV6);

    // Exact retry MUST return recovery_required (NEVER not_found and NEVER mint a replacement receipt).
    await expect(
      operations.purge(
        opCtx,
        purgeInput({
          storageRef: hostlessRef,
          expectedRevision: 1,
          requestId: reqV6,
        })
      )
    ).rejects.toMatchObject({ code: 'recovery_required' });
    // Second retry STILL returns recovery_required (no replacement receipt was created).
    await expect(
      operations.purge(
        opCtx,
        purgeInput({
          storageRef: hostlessRef,
          expectedRevision: 1,
          requestId: reqV6,
        })
      )
    ).rejects.toMatchObject({ code: 'recovery_required' });
    // Unrelated fresh requestId on the already-purged Volume still returns ordinary not_found.
    await expect(
      operations.purge(
        opCtx,
        purgeInput({
          storageRef: hostlessRef,
          expectedRevision: 1,
          requestId: randomUUID(),
        })
      )
    ).rejects.toMatchObject({ code: 'not_found' });

    // 2. Simulate crash immediately after V5 (Ready -> Deleting) before Workspace receipt write.
    const matV5 = await seedMaterializedIdleVolume({
      fixture,
      dataRoot: fixture.dataRoot,
      workspaceId: fixture.workspaceId,
      threadId: workThreadId,
      userId: env.adminUserId,
      targetId,
      deploymentId,
      physicalEpoch,
      receiptStoreId: STORE_ID,
    });
    const reqV5 = randomUUID();
    const v5Committed = await mutateWorkerStorageBindingOffMain(fixture.dataRoot, {
      kind: 'purge-pending',
      storageRef: matV5.storageRef,
      expectedRevision: matV5.revision,
      deleteRequestId: reqV5,
    });
    expect(v5Committed.state).toBe('purge-pending');
    await expect(
      operations.purge(
        opCtx,
        purgeInput({
          storageRef: matV5.storageRef,
          expectedRevision: matV5.revision,
          requestId: reqV5,
        })
      )
    ).rejects.toMatchObject({ code: 'recovery_required' });
    expect(purgeStorage).not.toHaveBeenCalled();

    // 3. Simulate crash immediately after follow-up V7 (Deleting -> Deleted under distinct settlementRequestId) before Workspace receipt write.
    const reqV7 = randomUUID();
    const v7Committed = await mutateWorkerStorageBindingOffMain(fixture.dataRoot, {
      kind: 'purge-settle',
      storageRef: matV5.storageRef,
      expectedRevision: v5Committed.revision,
      outcome: 'purged',
      settlementRequestId: reqV7,
      erasureProof: {
        kind: 'storage_purge_ack',
        storageRef: matV5.storageRef,
        attachmentGeneration: v5Committed.attachmentGeneration,
        deleteRequestId: reqV5,
        physicalEpoch,
        receiptStoreId: STORE_ID,
        observedAt: new Date().toISOString(),
      },
    });
    expect(v7Committed.state).toBe('purged');
    await expect(
      operations.purge(
        opCtx,
        purgeInput({
          storageRef: matV5.storageRef,
          expectedRevision: v5Committed.revision,
          requestId: reqV7,
        })
      )
    ).rejects.toMatchObject({ code: 'recovery_required' });
    expect(inspectStorage).not.toHaveBeenCalled();
  });

  it('takes a missing object for no proof in the composition that Core uses', async () => {
    const env = await setupAdminFixture({ initializePolicy: true });
    const { fixture, actor, caller, admission, workThreadId } = env;
    const targetId = 'nh_composed_v7';
    const deploymentId = allocateEntityId('dep');
    const physicalEpoch = allocateEntityId('hepoch');

    const hosts = createHostsModule({
      dataRoot: fixture.dataRoot,
      mode: 'server',
      runtimeConfig: {
        current: () => ({
          openKitConfig: {
            nanohost: {
              deploymentId,
              identityId: targetId,
            },
          },
        }),
      },
      fileAdmission: {
        admitRead: async () => {
          throw new Error('unused');
        },
        admitWrite: async () => {
          throw new Error('unused');
        },
      },
    } as never);
    const app = new Hono();
    hosts.selfAuthenticatedRoutes!(app as never, async (_c, next) => next());

    let capturePhysical!: (
      incoming: import('node:http2').Http2ServerRequest,
      outgoing: import('node:http2').Http2ServerResponse,
      physical: import('node:http2').Http2Session
    ) => void;
    const captured = new Promise<{
      incoming: import('node:http2').Http2ServerRequest;
      outgoing: import('node:http2').Http2ServerResponse;
      physical: import('node:http2').Http2Session;
    }>((resolve) => {
      capturePhysical = (incoming, outgoing, physical) => resolve({ incoming, outgoing, physical });
    });
    let endProbeResponse: (() => void) | undefined;
    const server = createServer((req, res) => {
      const physical = readNanoHostPhysicalConnectionContext(
        req
      )! as import('node:http2').Http2Session;
      endProbeResponse = () => res.end();
      capturePhysical(req, res, physical);
    });
    let client: ReturnType<typeof connect> | undefined;
    const purgeAbort = new AbortController();
    const pendingPurges: Promise<unknown>[] = [];
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('Missing test address');
      client = connect(`http://127.0.0.1:${addr.port}`);
      const probe = client.request({ ':path': '/' });
      probe.resume();
      probe.end();
      const { incoming, outgoing, physical } = await captured;

      // Allocate generation 1, admit the real HTTP/2 physical connection, and report Readiness through the composed route!
      await mutateNanoHostRuntimeTargetOffMain(fixture.dataRoot, {
        kind: 'allocate',
        targetId,
        identityId: targetId,
        deploymentId,
        observedAt: new Date().toISOString(),
      });
      const admitted = hosts.sessionAuthority.admit({
        identityId: targetId,
        targetId,
        deploymentId,
        connectionGeneration: 1,
        physicalConnection: physical,
      });
      expect(admitted.role).toBe('authoritative');
      const readyRes = await app.fetch(
        new Request('http://127.0.0.1/api/nanohost/transport/session/readiness', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            physicalEpoch,
            receiptStoreId: STORE_ID,
            freshEmpty: true,
            predecessorFenced: true,
            ready: true,
            hostSequence: 1,
            liveSandboxes: [],
            liveMounts: [],
            slotCount: 2,
          }),
        }),
        { incoming } as never
      );
      expect(readyRes.status, await readyRes.clone().text()).toBe(204);

      // Seed a materialized idle Volume on this exact Host + store, plus a dedicated Deleting Volume with matching deleteRequestId and active deadline so missing/mismatched volumeTarget probes isolate the pin checks instead of failing on the binding state check.
      const vol = await seedMaterializedIdleVolume({
        fixture,
        dataRoot: fixture.dataRoot,
        workspaceId: fixture.workspaceId,
        threadId: workThreadId,
        userId: env.adminUserId,
        targetId,
        deploymentId,
        physicalEpoch,
        receiptStoreId: STORE_ID,
      });
      const volPinProbe = await seedMaterializedIdleVolume({
        fixture,
        dataRoot: fixture.dataRoot,
        workspaceId: fixture.workspaceId,
        threadId: workThreadId,
        userId: env.adminUserId,
        targetId,
        deploymentId,
        physicalEpoch,
        receiptStoreId: STORE_ID,
      });
      const pinProbeDeleteReqId = randomUUID();
      await mutateWorkerStorageBindingOffMain(fixture.dataRoot, {
        kind: 'purge-pending',
        storageRef: volPinProbe.storageRef,
        expectedRevision: volPinProbe.revision,
        deleteRequestId: pinProbeDeleteReqId,
        deleteDeadlineAt: new Date(Date.now() + 60_000).toISOString(),
        now: new Date().toISOString(),
      });
      const pinProbeObjId = workerEnvironmentEffectRequestId(pinProbeDeleteReqId, 'storage.purge');

      // --- verifyStorageAdmission negative checks on composed hosts.objectExchange ---
      const forgedReqId = workerEnvironmentEffectRequestId(randomUUID(), 'storage.purge');
      // 1. Missing volumeTarget on storage.purge refuses before desired-object write.
      await expect(
        hosts.objectExchange.admitStorageObject({
          operation: 'storage.purge',
          objectId: pinProbeObjId,
          spec: {
            operation: 'purge',
            storageRef: volPinProbe.storageRef,
            attachmentGeneration: volPinProbe.attachmentGeneration,
          },
        })
      ).rejects.toBeInstanceOf(NanoHostEffectNotEnqueuedError);
      expect(
        await readNanoHostDesiredObjectOffMain(fixture.dataRoot, targetId, pinProbeObjId)
      ).toBeNull();

      // 2. Wrong hostStoreId pin refuses before desired-object write.
      await expect(
        hosts.objectExchange.admitStorageObject({
          operation: 'storage.purge',
          objectId: pinProbeObjId,
          spec: {
            operation: 'purge',
            storageRef: volPinProbe.storageRef,
            attachmentGeneration: volPinProbe.attachmentGeneration,
          },
          volumeTarget: {
            targetId,
            identityId: targetId,
            deploymentId,
            connectionGeneration: 1,
            physicalEpoch,
            hostStoreId: 'f'.repeat(64),
          },
        })
      ).rejects.toBeInstanceOf(NanoHostEffectNotEnqueuedError);
      expect(
        await readNanoHostDesiredObjectOffMain(fixture.dataRoot, targetId, pinProbeObjId)
      ).toBeNull();

      // 3. Volume not yet in purge-pending refuses storage.purge before desired-object write.
      await expect(
        hosts.objectExchange.admitStorageObject({
          operation: 'storage.purge',
          objectId: forgedReqId,
          spec: {
            operation: 'purge',
            storageRef: vol.storageRef,
            attachmentGeneration: vol.attachmentGeneration,
          },
          volumeTarget: {
            targetId,
            identityId: targetId,
            deploymentId,
            connectionGeneration: 1,
            physicalEpoch,
            hostStoreId: STORE_ID,
          },
        })
      ).rejects.toBeInstanceOf(NanoHostEffectNotEnqueuedError);
      expect(
        await readNanoHostDesiredObjectOffMain(fixture.dataRoot, targetId, forgedReqId)
      ).toBeNull();

      // --- Composed WorkerEnvironmentOperations + createWorkerEnvironmentRuntimeEffects({ objectExchange }) ---
      const runtimeEffects = createWorkerEnvironmentRuntimeEffects({
        objectExchange: hosts.objectExchange,
      });
      const operations = createWorkerEnvironmentOperations({
        dataRoot: fixture.dataRoot,
        admission,
        runtimeEffects,
      });
      const opCtx = {
        actor,
        caller,
        workspaceId: fixture.workspaceId,
        signal: purgeAbort.signal,
      };

      let syncSeq = 1;
      const syncHost = async (
        appliedRevision: number,
        objects: readonly Record<string, unknown>[]
      ) => {
        const res = await app.fetch(
          new Request('http://127.0.0.1/api/nanohost/transport/objects/exchange', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              schemaVersion: 1,
              session: {
                physicalEpoch,
                connectionGeneration: 1,
                receiptStoreId: STORE_ID,
              },
              seq: syncSeq++,
              appliedRevision,
              health: { status: 'healthy', ownerReviewLagMs: 0 },
              objects,
            }),
          }),
          { incoming, outgoing } as never
        );
        expect(res.status, await res.clone().text()).toBe(200);
        return (await res.json()) as {
          revision: number;
          objects: { id: string; kind: string; spec: Record<string, unknown> }[];
        };
      };

      // Case 1: Start purge on vol, deliver authenticated Host storage.purge succeeded over Sync -> V7 commits Deleted!
      const purgeReq1 = randomUUID();
      const purgeObjId1 = workerEnvironmentEffectRequestId(purgeReq1, 'storage.purge');
      const purgePromise1 = operations.purge(
        opCtx,
        purgeInput({
          storageRef: vol.storageRef,
          expectedRevision: vol.revision,
          requestId: purgeReq1,
        })
      );
      pendingPurges.push(purgePromise1);
      // Poll Sync until Core exposes the storage.purge desired object, then report Host erasure ack.
      let desired1 = await syncHost(0, []);
      for (
        let attempt = 0;
        attempt < 20 && !desired1.objects.some((o) => o.id === purgeObjId1);
        attempt++
      ) {
        await new Promise((r) => setTimeout(r, 10));
        desired1 = await syncHost(desired1.revision, []);
      }
      expect(desired1.objects.some((o) => o.id === purgeObjId1)).toBe(true);
      const afterPurge1 = await syncHost(desired1.revision, [
        {
          id: purgeObjId1,
          kind: 'storage',
          phase: 'succeeded',
          attempt: 1,
          result: { state: 'purged', storageRef: vol.storageRef },
        },
      ]);
      const purged1 = await purgePromise1;
      expect(purged1).toEqual({
        environment: null,
        outcome: 'purged',
        requestId: purgeReq1,
        storageRef: vol.storageRef,
      });
      expect((await readWorkerStorageBindingOffMain(fixture.dataRoot, vol.storageRef))?.state).toBe(
        'purged'
      );

      // Case 2: Lost reply -> composed storage.inspect returning bare `missing` preserves purge-pending,
      // then once original storage.purge settles over Sync, a fresh purge recovers the original proof and commits V7!
      const vol2 = await seedMaterializedIdleVolume({
        fixture,
        dataRoot: fixture.dataRoot,
        workspaceId: fixture.workspaceId,
        threadId: workThreadId,
        userId: env.adminUserId,
        targetId,
        deploymentId,
        physicalEpoch,
        receiptStoreId: STORE_ID,
      });
      const lostPurgeReq = randomUUID();
      const lostPurgeObjId = workerEnvironmentEffectRequestId(lostPurgeReq, 'storage.purge');
      const lostCallAbort = new AbortController();
      const lostPromise = operations.purge(
        { ...opCtx, signal: lostCallAbort.signal },
        purgeInput({
          storageRef: vol2.storageRef,
          expectedRevision: vol2.revision,
          requestId: lostPurgeReq,
        })
      );
      pendingPurges.push(lostPromise);
      let desired2 = await syncHost(afterPurge1.revision, []);
      for (
        let attempt = 0;
        attempt < 20 && !desired2.objects.some((o) => o.id === lostPurgeObjId);
        attempt++
      ) {
        await new Promise((r) => setTimeout(r, 10));
        desired2 = await syncHost(desired2.revision, []);
      }
      expect(desired2.objects.some((o) => o.id === lostPurgeObjId)).toBe(true);
      // Host is still attempting the purge when the caller's reply times out -> first purge settles unknown / purge-pending.
      const afterAttempting = await syncHost(desired2.revision, [
        {
          id: lostPurgeObjId,
          kind: 'storage',
          phase: 'attempting',
          attempt: 1,
          step: 'removing_volume',
          startedAtMs: Date.now(),
          deadlineMs: Date.now() + 60_000,
        },
      ]);
      lostCallAbort.abort(new Error('Host reply timed out'));
      const lostResult = await lostPromise;
      expect(lostResult.outcome).toBe('unknown');
      expect(lostResult.environment?.state).toBe('purge-pending');

      // Follow-up inspection where Host reports bare `missing` on storage.inspect MUST preserve purge-pending (no V7)!
      const bareInspectReq = randomUUID();
      const bareInspectObjId = workerEnvironmentEffectRequestId(bareInspectReq, 'storage.inspect');
      const bareInspectPromise = operations.purge(
        opCtx,
        purgeInput({
          storageRef: vol2.storageRef,
          expectedRevision: lostResult.environment!.revision,
          requestId: bareInspectReq,
        })
      );
      pendingPurges.push(bareInspectPromise);
      let desired3 = await syncHost(afterAttempting.revision, [
        {
          id: lostPurgeObjId,
          kind: 'storage',
          phase: 'attempting',
          attempt: 1,
          step: 'removing_volume',
          startedAtMs: Date.now(),
          deadlineMs: Date.now() + 60_000,
        },
      ]);
      for (
        let attempt = 0;
        attempt < 20 && !desired3.objects.some((o) => o.id === bareInspectObjId);
        attempt++
      ) {
        await new Promise((r) => setTimeout(r, 10));
        desired3 = await syncHost(desired3.revision, [
          {
            id: lostPurgeObjId,
            kind: 'storage',
            phase: 'attempting',
            attempt: 1,
            step: 'removing_volume',
            startedAtMs: Date.now(),
            deadlineMs: Date.now() + 60_000,
          },
        ]);
      }
      expect(desired3.objects.some((o) => o.id === bareInspectObjId)).toBe(true);
      const afterBareInspect = await syncHost(desired3.revision, [
        {
          id: lostPurgeObjId,
          kind: 'storage',
          phase: 'attempting',
          attempt: 1,
          step: 'removing_volume',
          startedAtMs: Date.now(),
          deadlineMs: Date.now() + 60_000,
        },
        {
          id: bareInspectObjId,
          kind: 'storage',
          phase: 'succeeded',
          attempt: 1,
          result: {
            attachment: null,
            capacity: { availableBytes: 100, totalBytes: 100 },
            layoutDigest: null,
            scopeDigest: null,
            state: 'missing',
            storageRef: vol2.storageRef,
            targets: [],
          },
        },
      ]);
      const bareInspectResult = await bareInspectPromise;
      expect(bareInspectResult.outcome).toBe('unknown');
      expect(bareInspectResult.environment?.state).toBe('purge-pending');
      expect(
        (await readWorkerStorageBindingOffMain(fixture.dataRoot, vol2.storageRef))?.state
      ).toBe('purge-pending');

      // Now Host delivers the original storage.purge `succeeded` ack on a subsequent Sync -> fresh follow-up purge
      // reads the original receipt via lookupPurgeReceipt and commits V7 without dispatching another purge!
      const afterRecovery = await syncHost(afterBareInspect.revision, [
        {
          id: lostPurgeObjId,
          kind: 'storage',
          phase: 'succeeded',
          attempt: 1,
          result: { state: 'purged', storageRef: vol2.storageRef },
        },
      ]);
      const recoveredReq = randomUUID();
      const recoveredResult = await operations.purge(
        opCtx,
        purgeInput({
          storageRef: vol2.storageRef,
          expectedRevision: lostResult.environment!.revision,
          requestId: recoveredReq,
        })
      );
      expect(recoveredResult).toEqual({
        environment: null,
        outcome: 'purged',
        requestId: recoveredReq,
        storageRef: vol2.storageRef,
      });
      expect(
        (await readWorkerStorageBindingOffMain(fixture.dataRoot, vol2.storageRef))?.state
      ).toBe('purged');

      // Case 3: The Host finds no Volume and has no proof that it removed it, so it answers `unknown`.
      // The person reads that, and the Volume stays in deletion until its deadline.
      const vol3 = await seedMaterializedIdleVolume({
        fixture,
        dataRoot: fixture.dataRoot,
        workspaceId: fixture.workspaceId,
        threadId: workThreadId,
        userId: env.adminUserId,
        targetId,
        deploymentId,
        physicalEpoch,
        receiptStoreId: STORE_ID,
      });
      const absentReq = randomUUID();
      const absentObjId = workerEnvironmentEffectRequestId(absentReq, 'storage.purge');
      const absentPromise = operations.purge(
        opCtx,
        purgeInput({
          storageRef: vol3.storageRef,
          expectedRevision: vol3.revision,
          requestId: absentReq,
        })
      );
      pendingPurges.push(absentPromise);
      let desired4 = await syncHost(afterRecovery.revision, []);
      for (
        let attempt = 0;
        attempt < 20 && !desired4.objects.some((o) => o.id === absentObjId);
        attempt++
      ) {
        await new Promise((r) => setTimeout(r, 10));
        desired4 = await syncHost(desired4.revision, []);
      }
      expect(desired4.objects.some((o) => o.id === absentObjId)).toBe(true);
      await syncHost(desired4.revision, [
        {
          id: absentObjId,
          kind: 'storage',
          phase: 'succeeded',
          attempt: 1,
          result: { state: 'unknown', storageRef: vol3.storageRef },
        },
      ]);
      const absentResult = await absentPromise;
      expect(absentResult.outcome).toBe('unknown');
      expect(absentResult.environment?.state).toBe('purge-pending');
      expect(
        (await readWorkerStorageBindingOffMain(fixture.dataRoot, vol3.storageRef))?.state
      ).toBe('purge-pending');
    } finally {
      purgeAbort.abort();
      await Promise.allSettled(pendingPurges);
      endProbeResponse?.();
      client?.close();
      await hosts.stop?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('ends as unknown when its time is over, without a person', async () => {
    const env = await setupAdminFixture();
    const { fixture, admission, workThreadId } = env;
    const targetId = 'nh_v8_auto';
    const deploymentId = allocateEntityId('dep');
    const physicalEpoch = allocateEntityId('hepoch');
    await bringHostOnline(fixture.dataRoot, targetId, deploymentId, physicalEpoch, STORE_ID);

    const vol = await seedMaterializedIdleVolume({
      fixture,
      dataRoot: fixture.dataRoot,
      workspaceId: fixture.workspaceId,
      threadId: workThreadId,
      userId: env.adminUserId,
      targetId,
      deploymentId,
      physicalEpoch,
      receiptStoreId: STORE_ID,
    });
    const deleteReqId = randomUUID();
    const nowMs = Date.now();
    const deleting = await mutateWorkerStorageBindingOffMain(fixture.dataRoot, {
      kind: 'purge-pending',
      storageRef: vol.storageRef,
      expectedRevision: vol.revision,
      deleteRequestId: deleteReqId,
      deleteDeadlineAt: new Date(nowMs + 150).toISOString(),
      now: new Date(nowMs).toISOString(),
    });
    expect(deleting.state).toBe('purge-pending');

    const shutdown = new AbortController();
    const execution = createExecutionModule(
      {
        dataRoot: fixture.dataRoot,
        releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
        mode: 'local',
        admission,
        runtimeConfig: {
          current: () => ({
            version: 1,
            openKitConfig: { security: {} },
            agentManifests: [],
            gatewayConfig: {
              schemaVersion: 1,
              enabled: false,
              requiredFeatures: ['gateway.routing.v1'],
              logicalModels: [],
            },
            providerRegistry: new ProviderRegistry([]),
            workspaceConfigs: [],
            userConfigs: [],
          }),
          status: () => ({ state: 'ready', version: 1 }),
        } as unknown as RuntimeConfigManager,
        shutdown: shutdown.signal,
        invoke: async () => ({}),
      } as never,
      {
        nativeStorage: { status: 'present' },
        objectExchange: {
          waitForSessionReady: async () => {},
          readStoragePurgeProof: async () => null,
        },
        readCurrentReadiness: () => null,
      } as unknown as HostsCoreModule,
      {
        dispatcher: {} as never,
        providerCredentialConfigured: () => false,
        observeSupply: async () => ({
          providerCredentialConfigured: () => false,
          subscriptionAccounts: undefined,
        }),
        workerMcpGateway: {
          listServersForWorkspace: async () => [],
        },
      } as unknown as GatewayModule
    );
    try {
      await execution.recover?.();
      // Still within 150ms deadline right after recover() -> timer armed, not prematurely expired.
      execution.start?.();

      // Wait for monotonic expiry timer to fire with ZERO follow-up human command!
      const deadlineWaitEnd = Date.now() + 3_000;
      let current = await readWorkerStorageBindingOffMain(fixture.dataRoot, vol.storageRef);
      while (current?.state === 'purge-pending' && Date.now() < deadlineWaitEnd) {
        await new Promise((r) => setTimeout(r, 25));
        current = await readWorkerStorageBindingOffMain(fixture.dataRoot, vol.storageRef);
      }
      expect(current?.state).toBe('unknown');
      expect(current?.deleteLossReason).toBe('unresolved_cleanup');
      // Verify Workspace hosting census (workspace/workspace-storage-operations.ts:579) no longer counts this Volume as purge-pending.
      const nhInspect = new Database(serverStoragePath(fixture.dataRoot, 'nanohost'), {
        readonly: true,
      });
      try {
        const pendingCount = nhInspect
          .prepare(
            `SELECT count(*) AS n FROM worker_storage_bindings WHERE workspace_id = ? AND state = 'purge-pending'`
          )
          .get(fixture.workspaceId) as { readonly n: number };
        expect(pendingCount.n).toBe(0);
      } finally {
        nhInspect.close();
      }
    } finally {
      shutdown.abort();
      await execution.stop?.();
    }
  });

  it('stays unknown when the proof comes after its time', async () => {
    const env = await setupAdminFixture({ initializePolicy: true });
    const { fixture, actor, caller, admission, workThreadId } = env;
    const targetId = 'nh_v8_late';
    const deploymentId = allocateEntityId('dep');
    const physicalEpoch = allocateEntityId('hepoch');
    await bringHostOnline(fixture.dataRoot, targetId, deploymentId, physicalEpoch, STORE_ID);

    // Case 1: Reviewer's exact probe — V5 with 120ms deadline, wait past deadline, then fresh confirmation
    // supplies matching proof for the first time through lookupPurgeReceipt with late observedAt.
    const vol1 = await seedMaterializedIdleVolume({
      fixture,
      dataRoot: fixture.dataRoot,
      workspaceId: fixture.workspaceId,
      threadId: workThreadId,
      userId: env.adminUserId,
      targetId,
      deploymentId,
      physicalEpoch,
      receiptStoreId: STORE_ID,
    });
    const deleteReq1 = randomUUID();
    const start1 = Date.now() - 10_000;
    const deleting1 = await mutateWorkerStorageBindingOffMain(fixture.dataRoot, {
      kind: 'purge-pending',
      storageRef: vol1.storageRef,
      expectedRevision: vol1.revision,
      deleteRequestId: deleteReq1,
      deleteDeadlineAt: new Date(start1 + 5_000).toISOString(),
      now: new Date(start1).toISOString(),
    });
    expect(deleting1.state).toBe('purge-pending');

    const lateObservedAt = new Date().toISOString();
    expect(Date.parse(lateObservedAt)).toBeGreaterThan(Date.parse(deleting1.deleteDeadlineAt!));

    const lookupPurgeReceipt = vi.fn(async () => ({
      state: 'purged' as const,
      storageRef: vol1.storageRef,
      erasureProof: {
        kind: 'storage_purge_ack' as const,
        storageRef: vol1.storageRef,
        attachmentGeneration: deleting1.attachmentGeneration,
        deleteRequestId: deleteReq1,
        physicalEpoch,
        receiptStoreId: STORE_ID,
        observedAt: lateObservedAt,
      },
    }));
    const inspectStorage = vi.fn();
    const operations = createWorkerEnvironmentOperations({
      dataRoot: fixture.dataRoot,
      admission,
      runtimeEffects: {
        prepareImage: vi.fn(),
        inspectImage: vi.fn(),
        recoverImageEffect: vi.fn(),
        lookupPurgeReceipt,
        inspectStorage,
        purgeStorage: vi.fn(),
      },
    });
    const opCtx = { actor, caller, workspaceId: fixture.workspaceId };
    const lateFollowUp = await operations.purge(
      opCtx,
      purgeInput({
        storageRef: vol1.storageRef,
        expectedRevision: deleting1.revision,
        requestId: randomUUID(),
      })
    );
    expect(lookupPurgeReceipt).toHaveBeenCalledTimes(1);
    expect(inspectStorage).not.toHaveBeenCalled();
    expect(lateFollowUp.outcome).toBe('unknown');
    expect(lateFollowUp.environment?.state).toBe('unknown');
    const stored1 = await readWorkerStorageBindingOffMain(fixture.dataRoot, vol1.storageRef);
    expect(stored1?.state).toBe('unknown');
    expect(stored1?.deleteLossReason).toBe('unresolved_cleanup');

    // Case 2: Owner sweep sees durable host_desired_objects succeeded row with LATE settled_at > delete_deadline_at -> V8 Lost!
    const vol2 = await seedMaterializedIdleVolume({
      fixture,
      dataRoot: fixture.dataRoot,
      workspaceId: fixture.workspaceId,
      threadId: workThreadId,
      userId: env.adminUserId,
      targetId,
      deploymentId,
      physicalEpoch,
      receiptStoreId: STORE_ID,
    });
    const deleteReq2 = randomUUID();
    const deleting2 = await mutateWorkerStorageBindingOffMain(fixture.dataRoot, {
      kind: 'purge-pending',
      storageRef: vol2.storageRef,
      expectedRevision: vol2.revision,
      deleteRequestId: deleteReq2,
      deleteDeadlineAt: '2026-12-22T02:00:01.000Z',
      now: '2026-12-22T02:00:00.000Z',
    });
    const purgeObj2 = workerEnvironmentEffectRequestId(deleteReq2, 'storage.purge');
    fixture.core
      .prepare(
        `INSERT INTO host_desired_objects (
           target_id, object_id, kind, want, spec_json, spec_digest, desired_revision,
           ever_contacted, origin_epoch_id, created_at, updated_at, last_observed_epoch,
           last_observed_seq, last_observed_attempt, last_status_json, settled_at, schema_version
         ) VALUES (?, ?, 'storage', 'forget', ?, ?, 1, 2, ?, ?, ?, ?, 1, 1, ?, ?, 1)`
      )
      .run(
        targetId,
        purgeObj2,
        JSON.stringify({
          operation: 'purge',
          storageRef: vol2.storageRef,
          attachmentGeneration: deleting2.attachmentGeneration,
        }),
        `sha256:${'a'.repeat(64)}`,
        physicalEpoch,
        '2026-12-22T02:00:00.100Z',
        '2026-12-22T02:00:02.000Z',
        physicalEpoch,
        JSON.stringify({
          id: purgeObj2,
          kind: 'storage',
          phase: 'succeeded',
          attempt: 1,
          result: { storageRef: vol2.storageRef, state: 'purged' },
        }),
        '2026-12-22T02:00:02.000Z'
      );
    const swept2 = await settleExpiredWorkerStoragePurgesOffMain(fixture.dataRoot, {
      storageRef: vol2.storageRef,
      now: '2026-12-22T02:00:03.000Z',
    });
    expect(swept2.settled).toEqual([
      expect.objectContaining({
        storageRef: vol2.storageRef,
        state: 'unknown',
        deleteLossReason: 'unresolved_cleanup',
      }),
    ]);
    expect((await readWorkerStorageBindingOffMain(fixture.dataRoot, vol2.storageRef))?.state).toBe(
      'unknown'
    );
  });

  it('is complete when the proof was seen in time and settled later', async () => {
    const env = await setupAdminFixture({ initializePolicy: true });
    const { fixture, actor, caller, admission, workThreadId } = env;
    const targetId = 'nh_v7_timely';
    const deploymentId = allocateEntityId('dep');
    const physicalEpoch = allocateEntityId('hepoch');
    await bringHostOnline(fixture.dataRoot, targetId, deploymentId, physicalEpoch, STORE_ID);

    // Case 1: Durable host_desired_objects received timely settled_at <= delete_deadline_at; sweep runs after deadline -> V7 purged!
    const vol1 = await seedMaterializedIdleVolume({
      fixture,
      dataRoot: fixture.dataRoot,
      workspaceId: fixture.workspaceId,
      threadId: workThreadId,
      userId: env.adminUserId,
      targetId,
      deploymentId,
      physicalEpoch,
      receiptStoreId: STORE_ID,
    });
    const deleteReq1 = randomUUID();
    const deleting1 = await mutateWorkerStorageBindingOffMain(fixture.dataRoot, {
      kind: 'purge-pending',
      storageRef: vol1.storageRef,
      expectedRevision: vol1.revision,
      deleteRequestId: deleteReq1,
      deleteDeadlineAt: '2026-12-22T03:00:05.000Z',
      now: '2026-12-22T03:00:00.000Z',
    });
    const purgeObj1 = workerEnvironmentEffectRequestId(deleteReq1, 'storage.purge');
    fixture.core
      .prepare(
        `INSERT INTO host_desired_objects (
           target_id, object_id, kind, want, spec_json, spec_digest, desired_revision,
           ever_contacted, origin_epoch_id, created_at, updated_at, last_observed_epoch,
           last_observed_seq, last_observed_attempt, last_status_json, settled_at, schema_version
         ) VALUES (?, ?, 'storage', 'forget', ?, ?, 1, 2, ?, ?, ?, ?, 1, 1, ?, ?, 1)`
      )
      .run(
        targetId,
        purgeObj1,
        JSON.stringify({
          operation: 'purge',
          storageRef: vol1.storageRef,
          attachmentGeneration: deleting1.attachmentGeneration,
        }),
        `sha256:${'b'.repeat(64)}`,
        physicalEpoch,
        '2026-12-22T03:00:00.100Z',
        '2026-12-22T03:00:02.000Z',
        physicalEpoch,
        JSON.stringify({
          id: purgeObj1,
          kind: 'storage',
          phase: 'succeeded',
          attempt: 1,
          result: { storageRef: vol1.storageRef, state: 'purged' },
        }),
        '2026-12-22T03:00:02.000Z'
      );
    const swept1 = await settleExpiredWorkerStoragePurgesOffMain(fixture.dataRoot, {
      storageRef: vol1.storageRef,
      now: '2026-12-22T03:00:10.000Z',
    });
    expect(swept1.settled).toEqual([
      expect.objectContaining({
        storageRef: vol1.storageRef,
        state: 'purged',
        deleteLossReason: null,
      }),
    ]);
    expect((await readWorkerStorageBindingOffMain(fixture.dataRoot, vol1.storageRef))?.state).toBe(
      'purged'
    );

    // Case 2: operations.purge follow-up after deadline preserves timely lookupPurgeReceipt proof (observedAt <= deleteDeadlineAt).
    const vol2 = await seedMaterializedIdleVolume({
      fixture,
      dataRoot: fixture.dataRoot,
      workspaceId: fixture.workspaceId,
      threadId: workThreadId,
      userId: env.adminUserId,
      targetId,
      deploymentId,
      physicalEpoch,
      receiptStoreId: STORE_ID,
    });
    const deleteReq2 = randomUUID();
    const t0 = Date.now() - 500;
    const deleting2 = await mutateWorkerStorageBindingOffMain(fixture.dataRoot, {
      kind: 'purge-pending',
      storageRef: vol2.storageRef,
      expectedRevision: vol2.revision,
      deleteRequestId: deleteReq2,
      deleteDeadlineAt: new Date(t0 + 200).toISOString(),
      now: new Date(t0).toISOString(),
    });
    const timelyObservedAt = new Date(t0 + 100).toISOString();
    const operations = createWorkerEnvironmentOperations({
      dataRoot: fixture.dataRoot,
      admission,
      runtimeEffects: {
        prepareImage: vi.fn(),
        inspectImage: vi.fn(),
        recoverImageEffect: vi.fn(),
        lookupPurgeReceipt: async () => ({
          state: 'purged',
          storageRef: vol2.storageRef,
          erasureProof: {
            kind: 'storage_purge_ack',
            storageRef: vol2.storageRef,
            attachmentGeneration: deleting2.attachmentGeneration,
            deleteRequestId: deleteReq2,
            physicalEpoch,
            receiptStoreId: STORE_ID,
            observedAt: timelyObservedAt,
          },
        }),
        inspectStorage: vi.fn(),
        purgeStorage: vi.fn(),
      },
    });
    const followUp = await operations.purge(
      { actor, caller, workspaceId: fixture.workspaceId },
      purgeInput({
        storageRef: vol2.storageRef,
        expectedRevision: deleting2.revision,
        requestId: randomUUID(),
      })
    );
    expect(followUp.outcome).toBe('purged');
    expect(followUp.environment).toBeNull();
    expect((await readWorkerStorageBindingOffMain(fixture.dataRoot, vol2.storageRef))?.state).toBe(
      'purged'
    );
  });

  it('names the time limit of another deletion that is still open', async () => {
    const env = await setupAdminFixture();
    const { fixture, workThreadId } = env;
    const targetId = 'nh_two_limits';
    const deploymentId = allocateEntityId('dep');
    const physicalEpoch = allocateEntityId('hepoch');
    await bringHostOnline(fixture.dataRoot, targetId, deploymentId, physicalEpoch, STORE_ID);
    const deleteUntil = async (deleteDeadlineAt: string): Promise<string> => {
      const { storageRef, revision } = await seedMaterializedIdleVolume({
        ...{ fixture, dataRoot: fixture.dataRoot, workspaceId: fixture.workspaceId },
        ...{ threadId: workThreadId, userId: env.adminUserId, receiptStoreId: STORE_ID },
        ...{ targetId, deploymentId, physicalEpoch },
      });
      await mutateWorkerStorageBindingOffMain(fixture.dataRoot, {
        ...{ kind: 'purge-pending', storageRef, expectedRevision: revision },
        ...{ deleteRequestId: randomUUID(), deleteDeadlineAt, now: '2026-12-22T03:00:00.000Z' },
      });
      return storageRef;
    };
    const first = await deleteUntil('2026-12-22T03:00:05.000Z');
    const second = await deleteUntil('2026-12-22T03:05:00.000Z');
    const settle = (storageRef: string, now: string) =>
      settleExpiredWorkerStoragePurgesOffMain(fixture.dataRoot, { storageRef, now });
    expect(await settle(first, '2026-12-22T03:00:10.000Z')).toMatchObject({
      settled: [{ storageRef: first, state: 'unknown' }],
      nextDeadlineAt: '2026-12-22T03:05:00.000Z',
    });
    expect(await settle(second, '2026-12-22T03:05:10.000Z')).toMatchObject({
      settled: [{ storageRef: second, state: 'unknown' }],
      nextDeadlineAt: null,
    });
  });

  it('ends after a restart of Core by the stored proof or by its time', async () => {
    const env = await setupAdminFixture();
    const { fixture, admission, workThreadId } = env;
    const targetId = 'nh_v8_restart';
    const deploymentId = allocateEntityId('dep');
    const physicalEpoch = allocateEntityId('hepoch');
    await bringHostOnline(fixture.dataRoot, targetId, deploymentId, physicalEpoch, STORE_ID);

    // Seed two Deleting Volumes before Core shuts down:
    // - volExpired: no erasure proof; deadline elapses while Core is stopped -> recover() commits V8 unknown/Lost.
    // - volTimely: durable host_desired_objects succeeded proof recorded BEFORE deadline -> recover() commits V7 purged,
    //   and a brand-new NanoHostObjectExchange with empty memory resolves its exact proof from durable storage (B1).
    const volExpired = await seedMaterializedIdleVolume({
      fixture,
      dataRoot: fixture.dataRoot,
      workspaceId: fixture.workspaceId,
      threadId: workThreadId,
      userId: env.adminUserId,
      targetId,
      deploymentId,
      physicalEpoch,
      receiptStoreId: STORE_ID,
    });
    const volTimely = await seedMaterializedIdleVolume({
      fixture,
      dataRoot: fixture.dataRoot,
      workspaceId: fixture.workspaceId,
      threadId: workThreadId,
      userId: env.adminUserId,
      targetId,
      deploymentId,
      physicalEpoch,
      receiptStoreId: STORE_ID,
    });
    const nowMs = Date.now() - 10_000;
    const expiredReqId = randomUUID();
    await mutateWorkerStorageBindingOffMain(fixture.dataRoot, {
      kind: 'purge-pending',
      storageRef: volExpired.storageRef,
      expectedRevision: volExpired.revision,
      deleteRequestId: expiredReqId,
      deleteDeadlineAt: new Date(nowMs + 5_000).toISOString(),
      now: new Date(nowMs).toISOString(),
    });
    const timelyReqId = randomUUID();
    const timelyDeleting = await mutateWorkerStorageBindingOffMain(fixture.dataRoot, {
      kind: 'purge-pending',
      storageRef: volTimely.storageRef,
      expectedRevision: volTimely.revision,
      deleteRequestId: timelyReqId,
      deleteDeadlineAt: new Date(nowMs + 5_000).toISOString(),
      now: new Date(nowMs).toISOString(),
    });
    const timelyPurgeObjId = workerEnvironmentEffectRequestId(timelyReqId, 'storage.purge');
    const timelyObservedAt = new Date(nowMs + 1_000).toISOString();
    const firstReadiness = {
      targetId,
      identityId: targetId,
      deploymentId,
      connectionGeneration: 1,
      connectionId: 'conn_restart_1',
      physicalEpoch,
      receiptStoreId: STORE_ID,
    };
    const firstExchange = createNanoHostObjectExchange({
      now: () => timelyObservedAt,
      requireExchangeReadiness: () => firstReadiness,
      readCurrentReadiness: () => firstReadiness,
      readFallbackTargetId: () => targetId,
      readNativeStorage: () => undefined,
      readCoreDb: () => ({ dataRoot: fixture.dataRoot }),
      onReport: () => {},
      readSettledPreparedImage: async () => null,
      settlePreparedImage: async () => {},
    });
    const fakeConn = {};
    await firstExchange.admitStorageObject({
      objectId: timelyPurgeObjId,
      targetId,
      operation: 'storage.purge',
      spec: {
        operation: 'purge',
        storageRef: volTimely.storageRef,
        attachmentGeneration: timelyDeleting.attachmentGeneration,
      },
      volumeTarget: {
        targetId,
        identityId: targetId,
        deploymentId,
        connectionGeneration: 1,
        physicalEpoch,
        hostStoreId: STORE_ID,
      },
    });
    const sync1 = await firstExchange.exchange(
      fakeConn,
      Buffer.from(
        JSON.stringify({
          schemaVersion: 1,
          session: {
            physicalEpoch,
            connectionGeneration: 1,
            receiptStoreId: STORE_ID,
          },
          appliedRevision: 0,
          seq: 1,
          health: { status: 'healthy', ownerReviewLagMs: 0 },
          objects: [],
        }),
        'utf8'
      )
    );
    await firstExchange.exchange(
      fakeConn,
      Buffer.from(
        JSON.stringify({
          schemaVersion: 1,
          session: {
            physicalEpoch,
            connectionGeneration: 1,
            receiptStoreId: STORE_ID,
          },
          appliedRevision: sync1.revision,
          seq: 2,
          health: { status: 'healthy', ownerReviewLagMs: 0 },
          objects: [
            {
              id: timelyPurgeObjId,
              kind: 'storage',
              phase: 'succeeded',
              attempt: 1,
              result: { storageRef: volTimely.storageRef, state: 'purged' },
            },
          ],
        }),
        'utf8'
      )
    );

    // Simulate Core process shutdown after the deadlines have already elapsed.
    if (fixture.core.open) fixture.core.close();
    if (fixture.workspace.open) fixture.workspace.close();
    await shutdownAllCoreStorageClients();

    // Brand-new NanoHostObjectExchange after restart (zero in-memory proof cache) resolves original proof durably (B1)!
    const replacementExchange = createNanoHostObjectExchange({
      requireExchangeReadiness: () => {
        throw new Error('no live readiness expected for offline purge proof read');
      },
      readCurrentReadiness: () => null,
      readFallbackTargetId: () => targetId,
      readNativeStorage: () => undefined,
      readCoreDb: () => ({ dataRoot: fixture.dataRoot }),
      onReport: () => {},
      readSettledPreparedImage: async () => null,
      settlePreparedImage: async () => {},
    });
    const durableProof = await replacementExchange.readStoragePurgeProof(
      timelyPurgeObjId,
      targetId
    );
    expect(durableProof).toEqual({
      kind: 'storage_purge_ack',
      objectId: timelyPurgeObjId,
      attempt: 1,
      storageRef: volTimely.storageRef,
      attachmentGeneration: timelyDeleting.attachmentGeneration,
      physicalEpoch,
      receiptStoreId: STORE_ID,
      observedAt: timelyObservedAt,
    });

    // Fresh Execution module boot recovery settles BOTH Volumes automatically with zero human commands!
    const shutdown = new AbortController();
    const restartedExecution = createExecutionModule(
      {
        dataRoot: fixture.dataRoot,
        releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
        mode: 'local',
        admission,
        runtimeConfig: {
          current: () => ({
            version: 1,
            openKitConfig: { security: {} },
            agentManifests: [],
            gatewayConfig: {
              schemaVersion: 1,
              enabled: false,
              requiredFeatures: ['gateway.routing.v1'],
              logicalModels: [],
            },
            providerRegistry: new ProviderRegistry([]),
            workspaceConfigs: [],
            userConfigs: [],
          }),
          status: () => ({ state: 'ready', version: 1 }),
        } as unknown as RuntimeConfigManager,
        shutdown: shutdown.signal,
        invoke: async () => ({}),
      } as never,
      {
        nativeStorage: { status: 'present' },
        objectExchange: replacementExchange,
        readCurrentReadiness: () => null,
      } as unknown as HostsCoreModule,
      {
        dispatcher: {} as never,
        providerCredentialConfigured: () => false,
        observeSupply: async () => ({
          providerCredentialConfigured: () => false,
          subscriptionAccounts: undefined,
        }),
        workerMcpGateway: {
          listServersForWorkspace: async () => [],
        },
      } as unknown as GatewayModule
    );
    try {
      await restartedExecution.recover?.();
      const recoveredExpired = await readWorkerStorageBindingOffMain(
        fixture.dataRoot,
        volExpired.storageRef
      );
      const recoveredTimely = await readWorkerStorageBindingOffMain(
        fixture.dataRoot,
        volTimely.storageRef
      );
      expect(recoveredExpired?.state).toBe('unknown');
      expect(recoveredExpired?.deleteLossReason).toBe('unresolved_cleanup');
      expect(recoveredTimely?.state).toBe('purged');
    } finally {
      shutdown.abort();
      await restartedExecution.stop?.();
    }
  });

  it.each(['the request of an administrator', 'Core itself'] as const)(
    'is complete when %s settles it after its time, and the process of the Host that proved it in time was replaced',
    async (first) => {
      // V7, V8
      const env = await setupAdminFixture({ initializePolicy: true });
      const { fixture, actor, caller, admission, workThreadId } = env;
      const { dataRoot, workspaceId } = fixture;
      const targetId = 'nh_v7_replaced';
      const deploymentId = allocateEntityId('dep');
      const [before, after] = [allocateEntityId('hepoch'), allocateEntityId('hepoch')];
      await bringHostOnline(dataRoot, targetId, deploymentId, before, STORE_ID);
      const host = { targetId, identityId: targetId, deploymentId };
      const readinessOf = (physicalEpoch: string, connectionGeneration: number) => ({
        ...host,
        ...{ physicalEpoch, connectionGeneration, receiptStoreId: STORE_ID },
        connectionId: `${targetId}:${physicalEpoch}:${connectionGeneration}`,
      });
      const exchangeWith = (readiness: ReturnType<typeof readinessOf>, now?: () => string) =>
        createNanoHostObjectExchange({
          ...(now ? { now } : {}),
          requireExchangeReadiness: () => readiness,
          readCurrentReadiness: () => readiness,
          readFallbackTargetId: () => targetId,
          readNativeStorage: () => undefined,
          readCoreDb: () => ({ dataRoot }),
          onReport: () => {},
          readSettledPreparedImage: async () => null,
          settlePreparedImage: async () => {},
        });

      const { storageRef, revision } = await seedMaterializedIdleVolume({
        ...{ fixture, dataRoot, workspaceId, threadId: workThreadId, userId: env.adminUserId },
        ...{ targetId, deploymentId, physicalEpoch: before, receiptStoreId: STORE_ID },
      });
      const deleteRequestId = randomUUID();
      const baseMs = Date.now() - 10_000;
      const deadline = baseMs + 5_000;
      const timelyProofAt = new Date(baseMs + 1_000).toISOString();
      const pending = await mutateWorkerStorageBindingOffMain(dataRoot, {
        ...{ kind: 'purge-pending', storageRef, expectedRevision: revision, deleteRequestId },
        deleteDeadlineAt: new Date(deadline).toISOString(),
        now: new Date(baseMs).toISOString(),
      });

      // The first process of the Host erases the files, and Core has its proof before the time is over.
      const { attachmentGeneration } = pending;
      const objectId = workerEnvironmentEffectRequestId(deleteRequestId, 'storage.purge');
      const firstProcess = exchangeWith(readinessOf(before, 1), () => timelyProofAt);
      await firstProcess.admitStorageObject({
        ...{ objectId, targetId, operation: 'storage.purge' },
        spec: { operation: 'purge', storageRef, attachmentGeneration },
        volumeTarget: {
          ...host,
          ...{ connectionGeneration: 1, physicalEpoch: before, hostStoreId: STORE_ID },
        },
      });
      const report = async (seq: number, appliedRevision: number, objects: readonly object[]) =>
        firstProcess.exchange(
          {},
          Buffer.from(
            JSON.stringify({
              schemaVersion: 1,
              session: {
                ...{ physicalEpoch: before, connectionGeneration: 1, receiptStoreId: STORE_ID },
              },
              ...{ appliedRevision, seq, objects },
              health: { status: 'healthy', ownerReviewLagMs: 0 },
            })
          )
        );
      const { revision: ordered } = await report(1, 0, []);
      await report(2, ordered, [
        {
          ...{ id: objectId, kind: 'storage', phase: 'succeeded', attempt: 1 },
          result: { storageRef, state: 'purged' },
        },
      ]);

      // Another process of the same Host takes over, with the same receipts.
      const observedAt = new Date().toISOString();
      await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
        ...{ kind: 'close', targetId, closedGeneration: 1, authoritativeGeneration: null },
        observedAt,
      });
      await mutateNanoHostRuntimeTargetOffMain(dataRoot, { kind: 'allocate', ...host, observedAt });
      await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
        ...{ kind: 'ready', ...host, connectionGeneration: 2, physicalEpoch: after },
        ...{ predecessorFenced: true, ready: true, freshEmpty: true, receiptStoreId: STORE_ID },
        ...{ hostSequence: 1, observedAt, slotCount: 2 },
      });
      const secondProcess = exchangeWith(readinessOf(after, 2));
      const proof = await secondProcess.readStoragePurgeProof(objectId, targetId);
      expect(proof).toMatchObject({ storageRef, physicalEpoch: before });
      expect(Date.parse(proof!.observedAt)).toBeLessThan(deadline);
      expect(Date.now()).toBeGreaterThan(deadline);
      expect(await readWorkerStorageBindingOffMain(dataRoot, storageRef)).toEqual(pending);

      const orders = vi.spyOn(secondProcess, 'runStorageObject');
      if (first === 'Core itself') {
        await settleExpiredWorkerStoragePurgesOffMain(dataRoot, { storageRef });
      } else {
        const operations = createWorkerEnvironmentOperations({
          ...{ dataRoot, admission },
          runtimeEffects: createWorkerEnvironmentRuntimeEffects({ objectExchange: secondProcess }),
        });
        const { outcome } = await operations.purge(
          { actor, caller, workspaceId },
          purgeInput({ storageRef, expectedRevision: pending.revision, requestId: randomUUID() })
        );
        expect.soft(outcome).toBe('purged');
      }
      expect(await readWorkerStorageBindingOffMain(dataRoot, storageRef)).toMatchObject({
        ...{ state: 'purged', deleteRequestId },
      });
      // Nobody asks the Host to erase the files a second time.
      expect(orders).not.toHaveBeenCalled();
    },
    30_000
  );

  it('accepts a timely purge proof after the Host restarts on its pinned store, and refuses unadmitted Epochs, late proofs, or a fenced Host', async () => {
    // A-STO-99, A-STO-101, V7, V8
    const env = await setupAdminFixture();
    const { fixture, workThreadId } = env;
    const targetId = 'nh_v7_epoch_restart';
    const deploymentId = allocateEntityId('dep');
    const epoch1 = allocateEntityId('hepoch');
    const epoch2 = allocateEntityId('hepoch');
    const unadmittedEpoch = allocateEntityId('hepoch');
    await bringHostOnline(fixture.dataRoot, targetId, deploymentId, epoch1, STORE_ID);

    const firstReadiness = {
      targetId,
      identityId: targetId,
      deploymentId,
      connectionGeneration: 1,
      connectionId: `${targetId}:${epoch1}:1`,
      physicalEpoch: epoch1,
      receiptStoreId: STORE_ID,
    };
    const firstExchange = createNanoHostObjectExchange({
      now: () => '2026-12-22T03:00:02.000Z',
      requireExchangeReadiness: () => firstReadiness,
      readCurrentReadiness: () => firstReadiness,
      readFallbackTargetId: () => targetId,
      readNativeStorage: () => undefined,
      readCoreDb: () => ({ dataRoot: fixture.dataRoot }),
      onReport: () => {},
      readSettledPreparedImage: async () => null,
      settlePreparedImage: async () => {},
    });
    const fakeConn = {};
    let exchangeSeq = 0;
    const settledObjects: {
      readonly id: string;
      readonly kind: 'storage';
      readonly phase: 'succeeded';
      readonly attempt: 1;
      readonly result: { readonly storageRef: string; readonly state: 'purged' };
    }[] = [];
    const recordPurgeAnswer = async (
      objectId: string,
      storageRef: string,
      attachmentGeneration: number
    ) => {
      await firstExchange.admitStorageObject({
        objectId,
        targetId,
        operation: 'storage.purge',
        spec: {
          operation: 'purge',
          storageRef,
          attachmentGeneration,
        },
        volumeTarget: {
          targetId,
          identityId: targetId,
          deploymentId,
          connectionGeneration: 1,
          physicalEpoch: epoch1,
          hostStoreId: STORE_ID,
        },
      });
      exchangeSeq += 1;
      const sync = await firstExchange.exchange(
        fakeConn,
        Buffer.from(
          JSON.stringify({
            schemaVersion: 1,
            session: {
              physicalEpoch: epoch1,
              connectionGeneration: 1,
              receiptStoreId: STORE_ID,
            },
            appliedRevision: 0,
            seq: exchangeSeq,
            health: { status: 'healthy', ownerReviewLagMs: 0 },
            objects: settledObjects,
          }),
          'utf8'
        )
      );
      settledObjects.push({
        id: objectId,
        kind: 'storage',
        phase: 'succeeded',
        attempt: 1,
        result: { storageRef, state: 'purged' },
      });
      exchangeSeq += 1;
      await firstExchange.exchange(
        fakeConn,
        Buffer.from(
          JSON.stringify({
            schemaVersion: 1,
            session: {
              physicalEpoch: epoch1,
              connectionGeneration: 1,
              receiptStoreId: STORE_ID,
            },
            appliedRevision: sync.revision,
            seq: exchangeSeq,
            health: { status: 'healthy', ownerReviewLagMs: 0 },
            objects: settledObjects,
          }),
          'utf8'
        )
      );
    };

    // Case 1: Host restarts into epoch2 with the same hostStoreId between Write 1 (epoch1) and Write 2 (V7).
    const volSameStore = await seedMaterializedIdleVolume({
      fixture,
      dataRoot: fixture.dataRoot,
      workspaceId: fixture.workspaceId,
      threadId: workThreadId,
      userId: env.adminUserId,
      targetId,
      deploymentId,
      physicalEpoch: epoch1,
      receiptStoreId: STORE_ID,
    });
    const reqSameStore = randomUUID();
    const pendingSameStore = await mutateWorkerStorageBindingOffMain(fixture.dataRoot, {
      kind: 'purge-pending',
      storageRef: volSameStore.storageRef,
      expectedRevision: volSameStore.revision,
      deleteRequestId: reqSameStore,
      deleteDeadlineAt: '2026-12-22T03:05:00.000Z',
      now: '2026-12-22T03:00:00.000Z',
    });
    const objSameStore = workerEnvironmentEffectRequestId(reqSameStore, 'storage.purge');
    await recordPurgeAnswer(
      objSameStore,
      volSameStore.storageRef,
      pendingSameStore.attachmentGeneration
    );

    // Seed a companion Volume on epoch1 to verify direct purge-settle also accepts a replaced Epoch.
    const volReplacedDirect = await seedMaterializedIdleVolume({
      fixture,
      dataRoot: fixture.dataRoot,
      workspaceId: fixture.workspaceId,
      threadId: workThreadId,
      userId: env.adminUserId,
      targetId,
      deploymentId,
      physicalEpoch: epoch1,
      receiptStoreId: STORE_ID,
    });
    const reqReplacedDirect = randomUUID();
    const pendingReplacedDirect = await mutateWorkerStorageBindingOffMain(fixture.dataRoot, {
      kind: 'purge-pending',
      storageRef: volReplacedDirect.storageRef,
      expectedRevision: volReplacedDirect.revision,
      deleteRequestId: reqReplacedDirect,
      deleteDeadlineAt: '2026-12-22T03:05:00.000Z',
      now: '2026-12-22T03:00:00.000Z',
    });

    // Seed a second Volume to test that an Epoch Core never admitted is refused by V7.
    const volUnadmitted = await seedMaterializedIdleVolume({
      fixture,
      dataRoot: fixture.dataRoot,
      workspaceId: fixture.workspaceId,
      threadId: workThreadId,
      userId: env.adminUserId,
      targetId,
      deploymentId,
      physicalEpoch: epoch1,
      receiptStoreId: STORE_ID,
    });
    const reqUnadmitted = randomUUID();
    const pendingUnadmitted = await mutateWorkerStorageBindingOffMain(fixture.dataRoot, {
      kind: 'purge-pending',
      storageRef: volUnadmitted.storageRef,
      expectedRevision: volUnadmitted.revision,
      deleteRequestId: reqUnadmitted,
      deleteDeadlineAt: '2026-12-22T03:05:00.000Z',
      now: '2026-12-22T03:00:00.000Z',
    });

    // Seed a third Volume whose kept proof arrived AFTER its original delete deadline (V8, not V7).
    const volLate = await seedMaterializedIdleVolume({
      fixture,
      dataRoot: fixture.dataRoot,
      workspaceId: fixture.workspaceId,
      threadId: workThreadId,
      userId: env.adminUserId,
      targetId,
      deploymentId,
      physicalEpoch: epoch1,
      receiptStoreId: STORE_ID,
    });
    const reqLate = randomUUID();
    const pendingLate = await mutateWorkerStorageBindingOffMain(fixture.dataRoot, {
      kind: 'purge-pending',
      storageRef: volLate.storageRef,
      expectedRevision: volLate.revision,
      deleteRequestId: reqLate,
      deleteDeadlineAt: '2026-12-22T03:00:01.000Z',
      now: '2026-12-22T03:00:00.000Z',
    });
    const objLate = workerEnvironmentEffectRequestId(reqLate, 'storage.purge');
    await recordPurgeAnswer(objLate, volLate.storageRef, pendingLate.attachmentGeneration);

    // Seed a fourth Volume on epoch1 to test that a fenced Host settles to V8 (unknown), not V7 (purged).
    const volFenced = await seedMaterializedIdleVolume({
      fixture,
      dataRoot: fixture.dataRoot,
      workspaceId: fixture.workspaceId,
      threadId: workThreadId,
      userId: env.adminUserId,
      targetId,
      deploymentId,
      physicalEpoch: epoch1,
      receiptStoreId: STORE_ID,
    });
    const reqFenced = randomUUID();
    const pendingFenced = await mutateWorkerStorageBindingOffMain(fixture.dataRoot, {
      kind: 'purge-pending',
      storageRef: volFenced.storageRef,
      expectedRevision: volFenced.revision,
      deleteRequestId: reqFenced,
      deleteDeadlineAt: '2026-12-22T03:05:00.000Z',
      now: '2026-12-22T03:00:00.000Z',
    });
    const objFenced = workerEnvironmentEffectRequestId(reqFenced, 'storage.purge');
    await recordPurgeAnswer(objFenced, volFenced.storageRef, pendingFenced.attachmentGeneration);

    // Host restarts into epoch2 with the SAME hostStoreId.
    await mutateNanoHostRuntimeTargetOffMain(fixture.dataRoot, {
      kind: 'close',
      targetId,
      closedGeneration: 1,
      authoritativeGeneration: null,
      observedAt: '2026-12-22T03:00:03.000Z',
    });
    await mutateNanoHostRuntimeTargetOffMain(fixture.dataRoot, {
      kind: 'allocate',
      targetId,
      identityId: targetId,
      deploymentId,
      observedAt: '2026-12-22T03:00:04.000Z',
    });
    await mutateNanoHostRuntimeTargetOffMain(fixture.dataRoot, {
      kind: 'ready',
      targetId,
      identityId: targetId,
      deploymentId,
      connectionGeneration: 2,
      predecessorFenced: true,
      ready: true,
      freshEmpty: true,
      physicalEpoch: epoch2,
      receiptStoreId: STORE_ID,
      hostSequence: 1,
      observedAt: '2026-12-22T03:00:05.000Z',
      slotCount: 2,
    });

    // Record epoch1 as replaced by epoch2 (as host-epoch-successor-1225 does when a newer Host
    // process replaces an older one): the kept erasure proof from epoch1 MUST still count for V7.
    const successorDb = new Database(serverStoragePath(fixture.dataRoot, 'nanohost'));
    try {
      successorDb
        .prepare(
          `UPDATE nanohost_physical_epochs
           SET fenced_by_epoch = ?, fence_proof_ref = ?
           WHERE deployment_id = ? AND runtime_target_id = ? AND physical_epoch = ?`
        )
        .run(epoch2, `host-readiness:${targetId}:${epoch2}:1`, deploymentId, targetId, epoch1);
    } finally {
      successorDb.close();
    }

    const restartedReadiness = {
      targetId,
      identityId: targetId,
      deploymentId,
      connectionId: `${targetId}:${epoch2}:2`,
      connectionGeneration: 2,
      physicalEpoch: epoch2,
      receiptStoreId: STORE_ID,
      liveSandboxes: [],
      liveMounts: [],
      physicalConnection: {},
    };
    const exchangeAfterRestart = createNanoHostObjectExchange({
      requireExchangeReadiness: () => restartedReadiness,
      readCurrentReadiness: () => restartedReadiness,
      readFallbackTargetId: () => targetId,
      readNativeStorage: () => undefined,
      readCoreDb: () => ({ dataRoot: fixture.dataRoot }),
      onReport: () => {},
      readSettledPreparedImage: async () => null,
      settlePreparedImage: async () => {},
    });
    const proofAfterRestart = await exchangeAfterRestart.readStoragePurgeProof(
      objSameStore,
      targetId
    );
    expect(proofAfterRestart).toEqual({
      kind: 'storage_purge_ack',
      objectId: objSameStore,
      attempt: 1,
      storageRef: volSameStore.storageRef,
      attachmentGeneration: pendingSameStore.attachmentGeneration,
      physicalEpoch: epoch1,
      receiptStoreId: STORE_ID,
      observedAt: '2026-12-22T03:00:02.000Z',
    });

    const settledSameStore = await settleExpiredWorkerStoragePurgesOffMain(fixture.dataRoot, {
      storageRef: volSameStore.storageRef,
      now: '2026-12-22T03:00:06.000Z',
      settleTimelyBeforeDeadline: true,
    });
    expect(settledSameStore.settled).toEqual([
      expect.objectContaining({
        storageRef: volSameStore.storageRef,
        state: 'purged',
        deleteLossReason: null,
      }),
    ]);
    expect(
      (await readWorkerStorageBindingOffMain(fixture.dataRoot, volSameStore.storageRef))?.state
    ).toBe('purged');

    // Direct purge-settle also accepts the kept proof from epoch1 after epoch1 is marked replaced by epoch2.
    const settledDirect = await mutateWorkerStorageBindingOffMain(fixture.dataRoot, {
      kind: 'purge-settle',
      storageRef: volReplacedDirect.storageRef,
      expectedRevision: pendingReplacedDirect.revision,
      outcome: 'purged',
      erasureProof: {
        kind: 'storage_purge_ack',
        storageRef: volReplacedDirect.storageRef,
        attachmentGeneration: pendingReplacedDirect.attachmentGeneration,
        deleteRequestId: reqReplacedDirect,
        physicalEpoch: epoch1,
        receiptStoreId: STORE_ID,
        observedAt: '2026-12-22T03:00:02.000Z',
      },
      now: '2026-12-22T03:00:06.000Z',
    });
    expect(settledDirect.state).toBe('purged');

    // Case 2: An Epoch that Core never admitted is refused by V7.
    await expect(
      mutateWorkerStorageBindingOffMain(fixture.dataRoot, {
        kind: 'purge-settle',
        storageRef: volUnadmitted.storageRef,
        expectedRevision: pendingUnadmitted.revision,
        outcome: 'purged',
        erasureProof: {
          kind: 'storage_purge_ack',
          storageRef: volUnadmitted.storageRef,
          attachmentGeneration: pendingUnadmitted.attachmentGeneration,
          deleteRequestId: reqUnadmitted,
          physicalEpoch: unadmittedEpoch,
          receiptStoreId: STORE_ID,
          observedAt: '2026-12-22T03:00:02.000Z',
        },
        now: '2026-12-22T03:00:07.000Z',
      })
    ).rejects.toMatchObject({ code: 'storage_fenced' });
    expect(
      (await readWorkerStorageBindingOffMain(fixture.dataRoot, volUnadmitted.storageRef))?.state
    ).toBe('purge-pending');

    // Case 3: A kept proof observed AFTER the original delete deadline is refused by V7 and settles to V8.
    await expect(
      mutateWorkerStorageBindingOffMain(fixture.dataRoot, {
        kind: 'purge-settle',
        storageRef: volLate.storageRef,
        expectedRevision: pendingLate.revision,
        outcome: 'purged',
        erasureProof: {
          kind: 'storage_purge_ack',
          storageRef: volLate.storageRef,
          attachmentGeneration: pendingLate.attachmentGeneration,
          deleteRequestId: reqLate,
          physicalEpoch: epoch1,
          receiptStoreId: STORE_ID,
          observedAt: '2026-12-22T03:00:02.000Z',
        },
        now: '2026-12-22T03:00:08.000Z',
      })
    ).rejects.toMatchObject({ code: 'storage_fenced' });
    const sweptLate = await settleExpiredWorkerStoragePurgesOffMain(fixture.dataRoot, {
      storageRef: volLate.storageRef,
      now: '2026-12-22T03:00:08.000Z',
      settleTimelyBeforeDeadline: true,
    });
    expect(sweptLate.settled).toEqual([
      expect.objectContaining({
        storageRef: volLate.storageRef,
        state: 'unknown',
        deleteLossReason: 'unresolved_cleanup',
      }),
    ]);

    // Case 4: A fenced Host goes to V8 (unknown, host_fenced) and NOT to V7 (purged), even with a kept answer.
    await fenceHost(fixture.dataRoot, targetId);
    expect(await exchangeAfterRestart.readStoragePurgeProof(objFenced, targetId)).toBeNull();
    expect(
      await readWorkerStorageBindingOffMain(fixture.dataRoot, volFenced.storageRef)
    ).toMatchObject({
      state: 'unknown',
      deleteLossReason: 'host_fenced',
    });
    // Also exercise the purge-settle refusal and sweep V8 path when a purge-pending row remains on a fenced Host.
    const nanohostDb = new Database(serverStoragePath(fixture.dataRoot, 'nanohost'));
    try {
      nanohostDb
        .prepare(
          `UPDATE worker_storage_bindings
           SET state = 'purge-pending', delete_loss_reason = NULL, purged_at = NULL
           WHERE storage_ref = ?`
        )
        .run(volFenced.storageRef);
    } finally {
      nanohostDb.close();
    }
    const fencedPending = await readWorkerStorageBindingOffMain(
      fixture.dataRoot,
      volFenced.storageRef
    );
    await expect(
      mutateWorkerStorageBindingOffMain(fixture.dataRoot, {
        kind: 'purge-settle',
        storageRef: volFenced.storageRef,
        expectedRevision: fencedPending!.revision,
        outcome: 'purged',
        erasureProof: {
          kind: 'storage_purge_ack',
          storageRef: volFenced.storageRef,
          attachmentGeneration: pendingFenced.attachmentGeneration,
          deleteRequestId: reqFenced,
          physicalEpoch: epoch1,
          receiptStoreId: STORE_ID,
          observedAt: '2026-12-22T03:00:02.000Z',
        },
        now: '2026-12-22T03:00:11.000Z',
      })
    ).rejects.toMatchObject({ code: 'storage_fenced' });
    const sweptFenced = await settleExpiredWorkerStoragePurgesOffMain(fixture.dataRoot, {
      storageRef: volFenced.storageRef,
      now: '2026-12-22T03:00:11.000Z',
      settleTimelyBeforeDeadline: true,
    });
    expect(sweptFenced.settled).toEqual([
      expect.objectContaining({
        storageRef: volFenced.storageRef,
        state: 'unknown',
        deleteLossReason: 'host_fenced',
      }),
    ]);
    expect(
      await readWorkerStorageBindingOffMain(fixture.dataRoot, volFenced.storageRef)
    ).toMatchObject({
      state: 'unknown',
      deleteLossReason: 'host_fenced',
    });
  });
});
