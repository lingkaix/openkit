import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { connect as connectHttp2, createServer as createHttp2Server } from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getRequestListener } from '@hono/node-server';
import { Hono } from 'hono';
import { describe, expect, it, onTestFinished } from 'vitest';
import type { AuthVariables } from '../auth/middleware.js';
import {
  createNanoHostTransportSessionAuthority,
  readNanoHostPhysicalConnectionContext,
} from '../auth/nanohost-transport-session.js';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { openCoreDb } from '../storage/db.js';
import { readDataRootLayoutMarker } from '../storage/fs-layout.js';
import { applyMigrations, applyScopedMigrations } from '../storage/migrate.js';
import { transitionAdmittedNanoHostRuntimeTarget } from '../storage/nanohost-transport-owner.js';
import {
  mutateAdmittedTestNanoHost,
  openAdmittedTestNanoHost,
  readAdmittedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { recordTestExecutionAttempt } from '../test-support/execution-attempt.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import {
  TEST_NANOHOST_PHYSICAL_EPOCH,
  TEST_NANOHOST_PROVIDER_READINESS,
} from '../test-support/nanohost-provider-readiness.js';
import { TEST_WORKER_RELEASE_IDENTITY } from '../test-support/release-identity.js';
import { schedulerFixtureInput } from '../test-support/scheduler-admissions.js';
import { closeTestCoreDb, createTestWorkspaceDb } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../workspace-membership.js';
import { requireSchedulerExecutionAttempt } from './execution-attempt-records.js';
import { stableNanoHostEffectJson } from './nanohost-effect-identity.js';
import {
  createNanoHostSessionDispatch,
  registerNanoHostSessionEffectRoutes,
  registerNanoHostSessionSemanticRoutes,
} from './nanohost-session-dispatch.js';
import {
  getWorkerBackendSession,
  recordWorkerBackendSessionMaterializing,
} from './worker-backend-sessions.js';
import {
  getWorkerStoragePlacement,
  prepareWorkerStorageContributor,
  projectWorkerStorageReservation,
  type WorkerStoragePlacementRecord,
} from './worker-storage-binding-records.js';

const sandboxId = 'nh-1111111111111111';
const backendSessionId = `${sandboxId}-2222222222222222`;
const leaseId = testEntityId('attempt', 'lease_backend_session');
const packageSnapshotId = 'aepsnap_backend_session';
const deletePath = '/api/nanohost/transport/effects/sandbox.delete';
const deleteInput = { backendSessionId, leaseId, packageSnapshotId, sandboxId };
// Fixed canonical input independently reproduces the existing factory's complete delete identity.
const requestId = createHash('sha256')
  .update(
    JSON.stringify({
      backendSessionId,
      input: deleteInput,
      leaseId,
      operation: 'sandbox.delete',
      packageSnapshotId,
    })
  )
  .digest('hex');
const retainedResult = { requestId, sandboxId, state: 'deleted' };

/** Holds one native placement on the backend session that later discard correlation reads. */
async function holdDeletePlacement(
  coreDb: ReturnType<typeof openCoreDb>,
  nativeStorage: Awaited<ReturnType<typeof openAdmittedTestNanoHost>>,
  dataRoot: string,
  target: { deploymentId: string; identityId: string; targetId: string },
  connectionGeneration: number,
  correlation: {
    agentSessionId: string;
    attemptId: string;
    threadId: string;
    userId: string;
    workspaceId: string;
  }
): Promise<WorkerStoragePlacementRecord> {
  const workspace = createTestWorkspaceDb(dataRoot, correlation.workspaceId);
  applyScopedMigrations(workspace);
  closeTestCoreDb(workspace);
  const now = new Date().toISOString();
  const storageRef = testEntityId('wst', 'delete-discard-volume');
  const layout = {
    family: 'openkit-worker',
    version: '1',
    uid: 1000,
    gid: 1000,
    workingDirectory: '/workspace',
    platform: { architecture: 'amd64' as const, os: 'linux' as const },
    targets: [{ target: '/workspace' }],
  };
  const facts = {
    kind: 'create-and-reserve' as const,
    agentSessionId: correlation.agentSessionId,
    deploymentId: target.deploymentId,
    expectedRevision: 1,
    runtimeTargetId: target.targetId,
    storageRef,
    workspaceId: correlation.workspaceId,
    threadId: correlation.threadId,
    responsibleUserId: correlation.userId,
    purpose: 'work' as const,
    now,
    layout,
  };
  const storage = projectWorkerStorageReservation(
    { storageRef, workspaceId: correlation.workspaceId, attachmentGeneration: 0, targets: [] },
    layout
  ).storage;
  const createInput = {
    backendSessionId,
    credentialBindings: [],
    environment: {},
    imageDigest: `sha256:${'c'.repeat(64)}`,
    leaseId: correlation.attemptId,
    packageSnapshotId,
    policyIntent: { additionalFilesystemGrants: [], additionalNetworkEndpoints: [] },
    storage,
  };
  const contributor = prepareWorkerStorageContributor(
    { storageRef, workspaceId: correlation.workspaceId, contributors: [] },
    { ...facts, authorizeContributor: () => true },
    now,
    1
  );
  const command = {
    ...facts,
    authorizedContributorRefs: [contributor.contributorRef],
    placement: {
      target: {
        identityId: target.identityId,
        deploymentId: target.deploymentId,
        connectionGeneration,
        originHostEpochId: TEST_NANOHOST_PHYSICAL_EPOCH,
      },
      createAttemptId: correlation.attemptId,
      createOperationId: 'a'.repeat(64),
      createPayloadDigest: `sha256:${createHash('sha256').update(stableNanoHostEffectJson(createInput)).digest('hex')}`,
      ...TEST_NANOHOST_PROVIDER_READINESS,
      createDeadline: '2099-01-01T00:00:00.000Z',
      providerRequestUuid: null,
      projection: {
        sandboxBindingRef: 'delete-discard-sandbox-binding',
        sandboxIntegrationBindingRef: 'delete-discard-integration-binding',
        sandboxCompatibilityKey: `sha256:${'d'.repeat(64)}`,
        imageDigest: `sha256:${'c'.repeat(64)}`,
        environmentClass: 'shared-worker',
        maxOpenSessions: 64,
        maxHarnesses: 8,
        maxActiveTurns: 1,
      },
    },
  };
  const owner = {
    attemptId: correlation.attemptId,
    verifyBeforePost: () =>
      requireSchedulerExecutionAttempt(coreDb, correlation.attemptId).phase === 'open',
  };
  await nativeStorage.value.owner.writeStorageReservation(command, owner);
  const read = nativeStorage.value.owner.read((sqlite) =>
    getWorkerStoragePlacement({ sqlite }, { createAttemptId: correlation.attemptId })
  );
  if (read.state !== 'ready' || !read.value) throw new Error('Delete placement was not reserved.');
  await nativeStorage.value.owner.writeStorageAttachment(
    { kind: 'bind-placement-native-id', original: read.value, providerNativeId: 'native-id' },
    owner
  );
  const bound = nativeStorage.value.owner.read((sqlite) =>
    getWorkerStoragePlacement({ sqlite }, { createAttemptId: correlation.attemptId })
  );
  if (bound.state !== 'ready' || !bound.value)
    throw new Error('Delete placement native identity was not bound.');
  return bound.value;
}

/** Composes real private routes, native connection admission, and durable scheduler/backend stores. */
async function createFixture() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-delete-discard-'));
  const coreDb = openCoreDb(dataRoot);
  onTestFinished(async () => {
    await shutdownControlStoreWorkerClient();
    if (coreDb.sqlite.open) coreDb.sqlite.close();
    rmSync(dataRoot, { recursive: true, force: true });
  });
  applyMigrations(coreDb);
  const nativeStorage = await openAdmittedTestNanoHost(coreDb);
  ensureLocalUser(coreDb);
  recordWorkspaceOwnerMembership({
    coreDb,
    workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
  });
  const target = {
    deploymentId: readDataRootLayoutMarker(dataRoot).deploymentId,
    identityId: 'nanohost-test',
    targetId: 'nanohost-test',
  };
  let authority = createNanoHostTransportSessionAuthority();
  let dispatch = createNanoHostSessionDispatch({
    coreDb,
    nativeStorage,
    sessionAuthority: authority,
  });
  let listener: ReturnType<typeof getRequestListener>;
  let physical: object | undefined;
  let generation = 0;
  let heldAcknowledgement: Promise<void> | undefined;
  let releaseAcknowledgement: (() => void) | undefined;
  let client: ReturnType<typeof connectHttp2>;
  const server = createHttp2Server((request, response) => {
    if (!physical) {
      physical = readNanoHostPhysicalConnectionContext(request)!;
      authority.admit({
        connectionGeneration: generation,
        identityId: target.identityId,
        physicalConnection: physical,
      });
    }
    void listener(request, response);
  });
  onTestFinished(() => {
    client?.destroy();
    releaseAcknowledgement?.();
    if (server.listening) server.close();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing delete fixture address.');
  const origin = `http://127.0.0.1:${address.port}`;
  /** Sends the exact JSON request through the production private endpoint. */
  const post = async (path: string, body: unknown, connection = client) => {
    const stream = connection.request({
      ':method': 'POST',
      ':path': path,
      'content-type': 'application/json',
    });
    const response = once(stream, 'response');
    stream.end(JSON.stringify(body));
    const [headers] = await response;
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    return { status: headers[':status'], body: Buffer.concat(chunks).toString() };
  };
  async function allocateGeneration() {
    const allocated = await transitionAdmittedNanoHostRuntimeTarget(nativeStorage.value, {
      kind: 'allocate',
      ...target,
      observedAt: new Date().toISOString(),
    });
    if (allocated.state !== 'ready' || !allocated.value)
      throw new Error('Fixture RuntimeTarget generation was not allocated.');
    return allocated.value.connectionGeneration;
  }
  /** A fresh dispatcher and session authority model a new Core boot with empty process-local maps. */
  const boot = async () => {
    client?.destroy();
    releaseAcknowledgement?.();
    heldAcknowledgement = undefined;
    authority = createNanoHostTransportSessionAuthority();
    dispatch = createNanoHostSessionDispatch({
      coreDb,
      nativeStorage,
      sessionAuthority: authority,
    });
    physical = undefined;
    generation = await allocateGeneration();
    const app = new Hono<{ Variables: AuthVariables }>();
    app.use(`${deletePath}/result`, async (_context, next) => {
      await next();
      // Hold the real route response after admission so a physical close loses the acknowledgement.
      if (heldAcknowledgement) await heldAcknowledgement;
    });
    registerNanoHostSessionSemanticRoutes({
      releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
      app,
      coreDb,
      dispatch,
      nanoHostConfig: target,
      nativeStorage,
    });
    registerNanoHostSessionEffectRoutes({ app, dispatch });
    listener = getRequestListener(app.fetch);
    client = connectHttp2(origin);
    expect(
      await post('/api/nanohost/transport/session/readiness', {
        physicalEpoch: TEST_NANOHOST_PHYSICAL_EPOCH,
        ...TEST_NANOHOST_PROVIDER_READINESS,
      })
    ).toEqual({ status: 204, body: '' });
  };
  await boot();
  const sessionWorkspaceId = 'ws_00000000-0000-7000-8000-000000000001';
  const sessionThreadId = testEntityId('th', 'thread_backend_session');
  const sessionAgentId = 'as_00000000-0000-741c-b104-26abc3a228bc';
  const sessionUserId = 'usr_00000000-0000-7000-8000-000000000001';
  const entry = createSchedulerAdmissionEntry(coreDb, {
    backendId: 'nanohost',
    triggerActor: { kind: 'user', id: sessionUserId },
    profileRef: 'profile_worker',
    queueEntryId: 'queue_backend_session',
    requestedAgentId: 'agent_codex_host',
    threadId: sessionThreadId,
    turnId: 'tu_00000000-0000-7a07-9f58-6d0e7a18a11c',
    inputRef: schedulerFixtureInput(
      sessionWorkspaceId,
      'tu_00000000-0000-7a07-9f58-6d0e7a18a11c',
      'Run worker'
    ),
    workspaceId: sessionWorkspaceId,
    now: () => '2026-07-15T00:00:01.000Z',
  });
  recordTestExecutionAttempt(coreDb, {
    entry,
    attemptId: leaseId,
    agentSessionId: sessionAgentId,
    inputRef: 'aepsnap_backend_session',
    bindingRef: 'lease-binding:lease_backend_session',
    sessionCompatibilityKey: 'fixture-compatibility',
    now: () => '2026-07-15T00:00:02.000Z',
  });
  const placement = await holdDeletePlacement(coreDb, nativeStorage, dataRoot, target, generation, {
    agentSessionId: sessionAgentId,
    attemptId: leaseId,
    threadId: sessionThreadId,
    userId: sessionUserId,
    workspaceId: sessionWorkspaceId,
  });
  await recordWorkerBackendSessionMaterializing(coreDb, {
    backendLineage: { kind: 'reference', imageRef: 'worker:test' },
    backendVersion: '0.0.99',
    identity: {
      agentSessionId: sessionAgentId,
      backendKind: 'openshell',
      backendSessionId,
      deploymentId: target.deploymentId,
      packageSnapshotId,
      runtimeTargetId: target.targetId,
      stagingDirectoryRef: `server/runtime/worker-backend-sessions/${packageSnapshotId}`,
      transientProviderInstanceId: null,
    },
    lineage: {
      threadId: sessionThreadId,
      turnId: 'tu_00000000-0000-7a07-9f58-6d0e7a18a11c',
      workspaceId: sessionWorkspaceId,
    },
    now: () => '2026-07-15T00:00:03.000Z',
    sandboxBindingRef: 'lease-binding:lease_backend_session',
  });
  /** Advances only the real existing backend lifecycle, without fabricating a result receipt. */
  const transition = async (
    toState: 'cleanup-pending' | 'cleanup-failed' | 'physical-cleaned' | 'cleaned'
  ) => {
    const current = nativeStorage.value.owner.read((sqlite) =>
      getWorkerBackendSession({ sqlite }, leaseId)
    );
    if (current.state !== 'ready' || !current.value)
      throw new Error('Fixture backend session is absent.');
    await nativeStorage.value.owner.backendSession({
      kind: 'transition',
      fromState: current.value.state,
      attemptId: leaseId,
      toState,
    });
  };
  await transition('cleanup-pending');
  return {
    boot,
    queueDelete(originalRequestId = requestId) {
      const owner = physical!;
      return dispatch.effect({
        beforeDelivery: () => () => {
          expect(authority.mayCarryWork(owner)).toBe(true);
        },
        kind: 'sandbox.delete',
        input: { ...deleteInput, placement },
        requestId: originalRequestId,
      });
    },
    /** Admits a fresh physical Epoch without replacing the dispatcher's completed-result memory. */
    async successor(physicalEpoch: string) {
      await authority.closePhysicalConnection(physical!);
      client.destroy();
      physical = undefined;
      generation = await allocateGeneration();
      client = connectHttp2(origin);
      expect(
        await post('/api/nanohost/transport/session/readiness', {
          physicalEpoch,
          ...TEST_NANOHOST_PROVIDER_READINESS,
        })
      ).toEqual({
        status: 204,
        body: '',
      });
    },
    /** Sends a real retained result while withholding its response until the predecessor closes. */
    sendDeleteWithLostAcknowledgement() {
      heldAcknowledgement = new Promise<void>((resolve) => {
        releaseAcknowledgement = resolve;
      });
      const stream = client.request({
        ':method': 'POST',
        ':path': `${deletePath}/result`,
        'content-type': 'application/json',
      });
      const headers: unknown[] = [];
      stream.on('response', (response) => {
        headers.push(response);
      });
      const closed = once(stream, 'close');
      stream.end(JSON.stringify(retainedResult));
      return { closed, headers };
    },
    coreDb,
    placement,
    target,
    post,
    transition,
    snapshot: () => [
      coreDb.sqlite.serialize(),
      readAdmittedTestNanoHost(coreDb, (sqlite) => sqlite.serialize()),
    ],
    get dispatch() {
      return dispatch;
    },
    get physical() {
      return physical!;
    },
    /** Uses a second, unadmitted native connection to exercise the real connection fence. */
    async wrongConnection() {
      const other = connectHttp2(origin);
      try {
        return await post(`${deletePath}/result`, retainedResult, other);
      } finally {
        other.destroy();
      }
    },
    async close() {
      client.destroy();
      releaseAcknowledgement?.();
      server.close();
      await once(server, 'close');
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
      rmSync(dataRoot, { recursive: true, force: true });
    },
  };
}

describe('cleaned backend delete delivery discard', () => {
  it('discards a lost delete acknowledgement on a new Core boot without changing stores or blocking the next poll', async () => {
    const fixture = await createFixture();
    try {
      const pending = fixture.queueDelete();
      expect(await fixture.post(deletePath, {})).toEqual({
        status: 200,
        body: JSON.stringify({ ...deleteInput, placement: fixture.placement, requestId }),
      });
      const lostAcknowledgement = fixture.sendDeleteWithLostAcknowledgement();
      await expect(pending).resolves.toEqual({ sandboxId, state: 'deleted' });
      expect(lostAcknowledgement.headers).toEqual([]);
      await fixture.transition('physical-cleaned');
      await fixture.transition('cleaned');
      await fixture.boot();
      await lostAcknowledgement.closed;
      expect(lostAcknowledgement.headers).toEqual([]);
      const storedBefore = fixture.snapshot();
      expect(
        await fixture.post(`${deletePath}/result`, {
          ...retainedResult,
          extra: true,
          sandboxId: fixture.placement.providerAddress,
        })
      ).toEqual({
        status: 204,
        body: '',
      });
      expect(fixture.snapshot()).toEqual(storedBefore);
      expect(await fixture.post(deletePath, {})).toEqual({ status: 204, body: '' });
      // A new real command still owns the operation; discard introduced no pending expectation.
      const next = fixture.queueDelete('d'.repeat(64));
      expect((await fixture.post(deletePath, {})).status).toBe(200);
      expect(
        await fixture.post(`${deletePath}/result`, { ...retainedResult, requestId: 'd'.repeat(64) })
      ).toEqual({ status: 204, body: '' });
      await expect(next).resolves.toEqual({ sandboxId, state: 'deleted' });
    } finally {
      await fixture.close();
    }
  });

  it.each([
    { case: 'the same request', completedRequestId: requestId, successStatus: 409 },
    { case: 'another request', completedRequestId: 'b'.repeat(64), successStatus: 204 },
  ])(
    'preserves an acknowledged delete failure when cleaned-row success answers $case',
    async ({ completedRequestId, successStatus }) => {
      const fixture = await createFixture();
      try {
        const pending = fixture.queueDelete(completedRequestId);
        const rejected = expect(pending).rejects.toThrow('effect_failed');
        expect((await fixture.post(deletePath, {})).status).toBe(200);
        const failure = { requestId: completedRequestId, failureCode: 'effect_failed' };
        expect(await fixture.post(`${deletePath}/result`, failure)).toEqual({
          status: 204,
          body: '',
        });
        await rejected;
        await fixture.transition('cleanup-failed');
        await fixture.successor('hepoch_019af584-8888-7abc-8123-cccccccccccc');
        await fixture.transition('cleanup-pending');
        await fixture.transition('physical-cleaned');
        await fixture.transition('cleaned');
        const before = fixture.snapshot();
        expect(
          (
            await fixture.post(`${deletePath}/result`, {
              ...retainedResult,
              sandboxId: fixture.placement.providerAddress,
            })
          ).status
        ).toBe(successStatus);
        expect(fixture.snapshot()).toEqual(before);
        // The original failure remains the completed outcome and keeps its existing successor duplicate rules.
        expect(await fixture.post(`${deletePath}/result`, failure)).toEqual({
          status: 204,
          body: '',
        });
        expect((await fixture.post(`${deletePath}/result`, failure)).status).toBe(409);
        expect(fixture.snapshot()).toEqual(before);
      } finally {
        await fixture.close();
      }
    }
  );

  it('installs no completed receipt when discarding a cleaned-row result', async () => {
    const fixture = await createFixture();
    try {
      await fixture.transition('physical-cleaned');
      await fixture.transition('cleaned');
      expect(
        await fixture.post(`${deletePath}/result`, {
          ...retainedResult,
          sandboxId: fixture.placement.providerAddress,
        })
      ).toEqual({
        status: 204,
        body: '',
      });
      mutateAdmittedTestNanoHost(fixture.coreDb, (sqlite) =>
        sqlite
          .prepare('UPDATE worker_backend_sessions SET runtime_target_id = ? WHERE attempt_id = ?')
          .run('unavailable-correlation', leaseId)
      );
      const before = fixture.snapshot();
      expect((await fixture.post(`${deletePath}/result`, retainedResult)).status).toBe(409);
      expect(fixture.snapshot()).toEqual(before);
    } finally {
      await fixture.close();
    }
  });

  it('permits correlated physical-cleaned delivery without treating it as prior dispatch or settlement', async () => {
    const fixture = await createFixture();
    try {
      await fixture.transition('physical-cleaned');
      await fixture.boot();
      const before = fixture.snapshot();
      expect(
        await fixture.post(`${deletePath}/result`, {
          ...retainedResult,
          sandboxId: fixture.placement.providerAddress,
        })
      ).toEqual({
        status: 204,
        body: '',
      });
      expect(fixture.snapshot()).toEqual(before);
      expect(await fixture.post(deletePath, {})).toEqual({ status: 204, body: '' });
    } finally {
      await fixture.close();
    }
  });

  it.each(['cleanup-pending', 'cleanup-failed'] as const)(
    'rejects an unfinished %s row',
    async (state) => {
      const fixture = await createFixture();
      try {
        if (state === 'cleanup-failed') await fixture.transition(state);
        await fixture.boot();
        const before = fixture.snapshot();
        expect((await fixture.post(`${deletePath}/result`, retainedResult)).status).toBe(409);
        expect(fixture.snapshot()).toEqual(before);
      } finally {
        await fixture.close();
      }
    }
  );

  it.each([
    { sandboxId: 'nh-3333333333333333' },
    { state: 'absent' },
    { state: 'failed' },
    { requestId: 'f'.repeat(64) },
    { requestId: requestId.toUpperCase() },
    { failureCode: 'effect_failed' },
    { sandboxId: null },
  ])('rejects a malformed or uncorrelated retained result (case %#)', async (change) => {
    const fixture = await createFixture();
    try {
      await fixture.transition('physical-cleaned');
      await fixture.transition('cleaned');
      await fixture.boot();
      const before = fixture.snapshot();
      expect(
        (await fixture.post(`${deletePath}/result`, { ...retainedResult, ...change })).status
      ).toBe(409);
      expect(fixture.snapshot()).toEqual(before);
    } finally {
      await fixture.close();
    }
  });

  it('rejects wrong connections, operations, and foreign target or deployment lineage', async () => {
    const fixture = await createFixture();
    try {
      await fixture.transition('physical-cleaned');
      await fixture.boot();
      expect((await fixture.wrongConnection()).status).toBe(409);
      expect(
        (await fixture.post('/api/nanohost/transport/effects/bridge.close/result', retainedResult))
          .status
      ).toBe(409);
      for (const column of ['runtime_target_id', 'deployment_id']) {
        mutateAdmittedTestNanoHost(fixture.coreDb, (sqlite) =>
          sqlite
            .prepare(`UPDATE worker_backend_sessions SET ${column} = ? WHERE attempt_id = ?`)
            .run('foreign', leaseId)
        );
        expect((await fixture.post(`${deletePath}/result`, retainedResult)).status).toBe(409);
        mutateAdmittedTestNanoHost(fixture.coreDb, (sqlite) =>
          sqlite
            .prepare(`UPDATE worker_backend_sessions SET ${column} = ? WHERE attempt_id = ?`)
            .run(
              column === 'runtime_target_id'
                ? fixture.target.targetId
                : fixture.target.deploymentId,
              leaseId
            )
        );
      }
    } finally {
      await fixture.close();
    }
  });

  it.each([
    ['backend_session_id', 'malformed'],
    ['backend_lineage_json', '{}'],
    ['package_snapshot_id', ''],
  ])('rejects unreadable or incomplete backend lineage %s', async (column, value) => {
    const fixture = await createFixture();
    try {
      await fixture.transition('physical-cleaned');
      mutateAdmittedTestNanoHost(fixture.coreDb, (sqlite) =>
        sqlite
          .prepare(`UPDATE worker_backend_sessions SET ${column} = ? WHERE attempt_id = ?`)
          .run(value, leaseId)
      );
      const before = fixture.snapshot();
      const body =
        column === 'package_snapshot_id'
          ? {
              ...retainedResult,
              requestId: createHash('sha256')
                .update(
                  JSON.stringify({
                    backendSessionId,
                    input: { ...deleteInput, packageSnapshotId: value },
                    leaseId,
                    operation: 'sandbox.delete',
                    packageSnapshotId: value,
                  })
                )
                .digest('hex'),
            }
          : retainedResult;
      expect((await fixture.post(`${deletePath}/result`, body)).status).toBe(409);
      expect(fixture.snapshot()).toEqual(before);
    } finally {
      await fixture.close();
    }
  });

  it('keeps a contradictory live pending entry ahead of cleaned-row discard', async () => {
    const fixture = await createFixture();
    try {
      await fixture.transition('physical-cleaned');
      const pending = fixture.queueDelete('b'.repeat(64));
      expect((await fixture.post(deletePath, {})).status).toBe(200);
      expect((await fixture.post(`${deletePath}/result`, retainedResult)).status).toBe(400);
      expect(
        await fixture.post(`${deletePath}/result`, { ...retainedResult, requestId: 'b'.repeat(64) })
      ).toEqual({ status: 204, body: '' });
      await expect(pending).resolves.toEqual({ sandboxId, state: 'deleted' });
    } finally {
      await fixture.close();
    }
  });

  it('settles the existing result-only expectation instead of discarding its matching delivery', async () => {
    const fixture = await createFixture();
    try {
      await fixture.transition('physical-cleaned');
      const pending = fixture.dispatch.expectResultOnly!([
        { kind: 'sandbox.delete', originPhysicalEpoch: TEST_NANOHOST_PHYSICAL_EPOCH, requestId },
      ]);
      expect(
        await fixture.post(`${deletePath}/result`, { ...retainedResult, extra: true })
      ).toEqual({
        status: 204,
        body: '',
      });
      await expect(pending).resolves.toEqual({
        kind: 'sandbox.delete',
        result: { sandboxId, state: 'deleted' },
      });
    } finally {
      await fixture.close();
    }
  });

  it('strips inert delete additions before pending delivery and completed replay identity', async () => {
    const fixture = await createFixture();
    try {
      const pending = fixture.queueDelete();
      expect((await fixture.post(deletePath, {})).status).toBe(200);
      expect(
        await fixture.post(`${deletePath}/result`, { ...retainedResult, extra: 'first' })
      ).toEqual({ status: 204, body: '' });
      await expect(pending).resolves.toEqual({ sandboxId, state: 'deleted' });
      const before = fixture.snapshot();
      expect(
        await fixture.post(`${deletePath}/result`, { ...retainedResult, extra: 'replay' })
      ).toEqual({ status: 204, body: '' });
      expect(
        (await fixture.post(`${deletePath}/result`, { ...retainedResult, sandboxId: 'wrong' }))
          .status
      ).toBe(409);
      expect(fixture.snapshot()).toEqual(before);
    } finally {
      await fixture.close();
    }
  });

  it.each([
    { sandboxId: 'wrong' },
    { state: 'absent' },
    { sandboxId: undefined },
    { state: undefined },
  ])(
    'validates delete success fields before resolving ordinary pending results %j',
    async (change) => {
      const fixture = await createFixture();
      try {
        const pending = fixture.queueDelete();
        let settled = false;
        void pending.then(() => {
          settled = true;
        });
        expect((await fixture.post(deletePath, {})).status).toBe(200);
        expect(
          (await fixture.post(`${deletePath}/result`, { ...retainedResult, ...change })).status
        ).toBe(409);
        expect(settled).toBe(false);
        expect(await fixture.post(`${deletePath}/result`, retainedResult)).toEqual({
          status: 204,
          body: '',
        });
        await expect(pending).resolves.toEqual({ sandboxId, state: 'deleted' });
      } finally {
        await fixture.close();
      }
    }
  );
});
