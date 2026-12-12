import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { connect as connectHttp2, createServer as createHttp2Server } from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getRequestListener } from '@hono/node-server';
import { Hono } from 'hono';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import type { AuthVariables } from '../auth/middleware.js';
import {
  createNanoHostTransportSessionAuthority,
  readNanoHostPhysicalConnectionContext,
} from '../auth/nanohost-transport-session.js';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { openCoreDb, readWorkspaceLifecycle } from '../storage/db.js';
import { readDataRootLayoutMarker } from '../storage/fs-layout.js';
import { recordDurableOriginalCommitInTransaction } from '../storage/lifecycle-commit-p03.js';
import { applyMigrations } from '../storage/migrate.js';
import {
  prepareNanoHostCleanupOccurrence,
  readNanoHostRecoveryLease,
} from '../storage/nanohost-recovery-native.js';
import { readRetainedNanoHostSubmission } from '../storage/nanohost-submitted-lease.js';
import { transitionAdmittedNanoHostRuntimeTarget } from '../storage/nanohost-transport-owner.js';
import {
  mutateAdmittedTestNanoHost,
  openAdmittedTestNanoHost,
  readAdmittedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { recordTestExecutionAttempt } from '../test-support/execution-attempt.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { testNanoHostReadiness } from '../test-support/nanohost-readiness.js';
import {
  retainPreparedTestNanoHostSubmission,
  seedTestNanoHostCompletedWorkspaceHandoff,
  seedTestNanoHostWorkerLaunch,
} from '../test-support/nanohost-worker-lease.js';
import { TEST_WORKER_RELEASE_IDENTITY } from '../test-support/release-identity.js';
import { schedulerFixtureInput } from '../test-support/scheduler-admissions.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { markSchedulerExecutionAttemptClosing } from './execution-attempt-records.js';
import { commandInputHash } from './idempotent-command.js';
import { getNanoHostRuntimeTarget } from './nanohost-runtime-target-records.js';
import {
  type CreateNanoHostSessionDispatchInput,
  createNanoHostSessionDispatch,
  registerNanoHostSessionEffectRoutes,
  registerNanoHostSessionSemanticRoutes,
} from './nanohost-session-dispatch.js';
import { readNanoHostCreatorForSession } from './worker-backend-session-records.js';
import {
  getWorkerBackendSession,
  recordWorkerBackendSessionMaterializing,
} from './worker-backend-sessions.js';

const incarnationId = 'sbxi_00000000-0000-7000-8000-000000000001';
const sandboxId = incarnationId;
const backendSessionId = incarnationId;
const originEpoch = 'hepoch_019af584-0000-7abc-8123-456789abcdef';
const leaseId = testEntityId('attempt', 'lease_backend_session');
const packageSnapshotId = 'aepsnap_backend_session';
const deletePath = '/api/nanohost/transport/effects/sandbox.delete';
const deleteInput = { backendSessionId, incarnationId, leaseId, packageSnapshotId, sandboxId };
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
const deleteProof = {
  incarnationId,
  observingPhysicalEpoch: originEpoch,
  originPhysicalEpoch: originEpoch,
  proofKind: 'exact',
  sandboxId,
  state: 'deleted',
};
const retainedResult = { requestId, ...deleteProof };

/** Composes real private routes, native connection admission, and durable scheduler/backend stores. */
async function createFixture(options?: {
  claimDelete?: boolean;
  readCreateReceiptRecovery?: CreateNanoHostSessionDispatchInput['readCreateReceiptRecovery'];
}) {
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
      ...(options?.readCreateReceiptRecovery
        ? { readCreateReceiptRecovery: options.readCreateReceiptRecovery }
        : {}),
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
      await post(
        '/api/nanohost/transport/session/readiness',
        testNanoHostReadiness(originEpoch, generation, 'b'.repeat(64))
      )
    ).toEqual({ status: 204, body: '' });
  };
  await boot();
  const entry = createSchedulerAdmissionEntry(coreDb, {
    backendId: 'nanohost',
    triggerActor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
    profileRef: 'profile_worker',
    queueEntryId: 'queue_backend_session',
    requestedAgentId: 'agent_codex_host',
    threadId: testEntityId('th', 'thread_backend_session'),
    turnId: 'tu_00000000-0000-7a07-9f58-6d0e7a18a11c',
    inputRef: schedulerFixtureInput(
      'ws_00000000-0000-7000-8000-000000000001',
      'tu_00000000-0000-7a07-9f58-6d0e7a18a11c',
      'Run worker'
    ),
    workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    now: () => '2026-07-15T00:00:01.000Z',
  });
  recordTestExecutionAttempt(coreDb, {
    entry,
    attemptId: testEntityId('attempt', 'lease_backend_session'),
    agentSessionId: 'as_00000000-0000-741c-b104-26abc3a228bc',
    inputRef: 'aepsnap_backend_session',
    bindingRef: 'lease-binding:lease_backend_session',
    sessionCompatibilityKey: 'fixture-compatibility',
    now: () => '2026-07-15T00:00:02.000Z',
  });
  const anchor = await recordWorkerBackendSessionMaterializing(coreDb, {
    ...(options?.claimDelete
      ? {
          originalReservation: {
            incarnationId,
            sandboxId,
            dbGeneration: readWorkspaceLifecycle(coreDb.sqlite, entry.workspaceId)!.generation,
            attachment: { kind: 'compute-only' as const },
          },
        }
      : {}),
    backendLineage: { kind: 'reference', imageRef: 'worker:test' },
    backendVersion: '0.0.99',
    identity: {
      agentSessionId: 'as_00000000-0000-741c-b104-26abc3a228bc',
      backendKind: 'openshell',
      backendSessionId,
      deploymentId: target.deploymentId,
      packageSnapshotId,
      runtimeTargetId: target.targetId,
      stagingDirectoryRef: `server/runtime/worker-backend-sessions/${packageSnapshotId}`,
      transientProviderInstanceId: null,
    },
    lineage: {
      threadId: testEntityId('th', 'thread_backend_session'),
      turnId: 'tu_00000000-0000-7a07-9f58-6d0e7a18a11c',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    },
    now: () => '2026-07-15T00:00:03.000Z',
    sandboxBindingRef: 'lease-binding:lease_backend_session',
  });
  const { owner } = nativeStorage.value;
  if (options?.claimDelete) {
    const observedAt = '2026-07-15T00:00:04.000Z';
    await owner.backendSession({
      kind: 'transition',
      attemptId: leaseId,
      fromState: 'materializing',
      toState: 'materialized',
      observedAt,
    });
    seedTestNanoHostCompletedWorkspaceHandoff(coreDb, leaseId);
    retainPreparedTestNanoHostSubmission(coreDb, {
      admission: entry,
      attemptId: leaseId,
      targetId: target.targetId,
      generation: String(generation),
      observedAt,
      authorityRefs: [
        entry.queueEntryId,
        commandInputHash({
          runtimeTargetId: target.targetId,
          identityId: target.identityId,
          deploymentId: target.deploymentId,
          physicalEpoch: originEpoch,
          connectionGeneration: generation,
          workspaceId: entry.workspaceId,
          threadId: entry.threadId,
          agentSessionId: anchor.agentSessionId,
        }),
      ],
    });
    seedTestNanoHostWorkerLaunch(
      coreDb,
      leaseId,
      {
        agentSessionId: anchor.agentSessionId,
        packageSnapshotId,
        workerControlTokenHash: 'a'.repeat(64),
        workerInferenceTokenHash: 'b'.repeat(64),
        workerCapabilityTokenHash: 'c'.repeat(64),
      },
      observedAt
    );
    markSchedulerExecutionAttemptClosing(coreDb, {
      attemptId: leaseId,
      cause: 'worker-final-status',
      outcomeRef: `turn:${entry.turnId}:failed`,
    });
  }
  /** Advances only the real existing backend lifecycle, without fabricating a result receipt. */
  const transition = async (
    toState: 'cleanup-pending' | 'cleanup-failed' | 'physical-cleaned' | 'cleaned'
  ) => {
    if (options?.claimDelete) {
      const { lease } = readRetainedNanoHostSubmission(coreDb, leaseId)!;
      const { session, proof, ready, occurrence } = readAdmittedTestNanoHost(coreDb, (sqlite) => {
        const { session, proof } = readNanoHostRecoveryLease(sqlite, lease);
        const ready = getNanoHostRuntimeTarget({ sqlite }, target.targetId)!;
        return {
          session,
          proof,
          ready,
          occurrence: prepareNanoHostCleanupOccurrence(
            session,
            readNanoHostCreatorForSession({ sqlite }, session),
            ready,
            'sandbox.delete'
          ),
        };
      });
      expect(occurrence.deleteRequestId).toBe(requestId);
      const ack = await owner.classifyRecovery({
        lease,
        expectedSession: session,
        expectedRecovery: proof,
        observedAt: new Date().toISOString(),
        ...(toState === 'cleaned'
          ? { kind: 'finish-cleanup' as const }
          : {
              kind: 'transition' as const,
              target: ready,
              toState,
              ...(toState === 'cleanup-pending'
                ? { cleanupOccurrence: occurrence }
                : { cleanupResult: { kind: 'deleted' as const, requestId } }),
            }),
      });
      expect(ack.state).toBe('ready');
      return;
    }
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
        beforeDelivery: () => () => expect(authority.mayCarryWork(owner)).toBe(true),
        kind: 'sandbox.delete',
        input: deleteInput,
        requestId: originalRequestId,
      });
    },
    /** Admits a new physical connection without replacing the dispatcher. */
    async successor(
      physicalEpoch: string,
      readiness: Record<string, unknown> = {},
      closeBeforeAllocate?: boolean
    ) {
      if (closeBeforeAllocate !== false) await authority.closePhysicalConnection(physical!);
      if (closeBeforeAllocate) {
        await transitionAdmittedNanoHostRuntimeTarget(nativeStorage.value, {
          kind: 'close',
          targetId: target.targetId,
          authoritativeGeneration: null,
          closedGeneration: generation,
          observedAt: new Date().toISOString(),
        });
      }
      client.destroy();
      physical = undefined;
      generation = await allocateGeneration();
      client = connectHttp2(origin);
      expect(
        await post('/api/nanohost/transport/session/readiness', {
          ...testNanoHostReadiness(physicalEpoch, generation, 'b'.repeat(64)),
          ...readiness,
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

it('P2/SC-19 and SC-25: a late Create receipt is ACKed only after the original owner saves it', async () => {
  const original = 'a1'.repeat(32);
  const outcome = { kind: 'created' as const, outcomeDigest: `sha256:${'b2'.repeat(32)}` };
  const saving = Promise.withResolvers<void>();
  const saved = Promise.withResolvers<void>();
  const accept = vi.fn(async (_outcome: unknown) => {
    saving.resolve();
    await saved.promise;
  });
  const subject = {
    requestId: original,
    attemptId: leaseId,
    originPhysicalEpoch: originEpoch,
    sandboxId,
    storageRef: 'original-volume',
    attachmentGeneration: 1,
    accept,
    hold: async () => undefined,
  };
  const f = await createFixture({
    readCreateReceiptRecovery: async () => ({ queries: [subject], ackRequestIds: [] }),
  });
  const route = '/api/nanohost/transport/receipts/report';
  let reply: ReturnType<typeof f.post> | undefined;
  try {
    const poll = await f.post('/api/nanohost/transport/receipts/poll', {
      schemaVersion: 1,
      retained: [{ requestId: original, attemptId: leaseId }],
    });
    expect(poll.status).toBe(200);
    expect(JSON.parse(poll.body).queries).toEqual([original]);
    const report = (id: string) => ({
      schemaVersion: 1,
      storeInstanceId: 'b'.repeat(64),
      currentPhysicalEpoch: originEpoch,
      lastReadinessGeneration: 1,
      reports: [
        {
          requestId: id,
          status: 'settled',
          record: {
            schemaVersion: 1,
            requestId: id,
            operation: 'sandbox.create',
            attemptId: leaseId,
            identityId: f.target.identityId,
            deploymentId: f.target.deploymentId,
            originPhysicalEpoch: originEpoch,
            sandboxId,
            storageRef: subject.storageRef,
            attachmentGeneration: 1,
            outcome,
            extensions: {},
          },
        },
      ],
    });
    expect((await f.post(route, report('cd'.repeat(32)))).status).toBe(409);
    expect(accept).not.toHaveBeenCalled();
    reply = f.post(route, report(original));
    expect(await Promise.race([saving.promise.then(() => 'saving'), reply])).toBe('saving');
    const acknowledged = vi.fn();
    void reply.then(acknowledged, () => undefined);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(acknowledged).not.toHaveBeenCalled();
    saved.resolve();
    expect(await reply).toEqual({ status: 204, body: '' });
    expect(accept).toHaveBeenCalledExactlyOnceWith(outcome);
  } finally {
    saved.resolve();
    await reply?.catch(() => undefined);
  }
});

it('rr-s1-commit-path d: a cold late Create settles its original beyond the eight-attempt scan', async () => {
  const original = 'f1'.repeat(32);
  const digest = `sha256:${'f2'.repeat(32)}`;
  const lookups = Array.from({ length: 9 }, (_, index) => ({
    requestId: index === 8 ? original : index.toString(16).padStart(64, '0'),
    attemptId: index === 8 ? leaseId : testEntityId('attempt', `other-create-${index}`),
    originPhysicalEpoch: originEpoch,
    sandboxId,
    storageRef: 'original-volume',
    attachmentGeneration: 1,
    accept: vi.fn(async () => {}),
    hold: async () => {},
  }));
  const f = await createFixture({
    readCreateReceiptRecovery: async ({ retained, budget }) => ({
      queries: retained.length
        ? lookups.filter(({ requestId }) => retained.some((key) => key.requestId === requestId))
        : lookups.slice(0, budget),
      ackRequestIds: [],
    }),
  });
  const subject = lookups[8]!;
  subject.accept.mockImplementation(async () => {
    mutateAdmittedTestNanoHost(f.coreDb, (sqlite) => {
      recordDurableOriginalCommitInTransaction(sqlite, {
        originalKey: `create-settle:${original}`,
        ownerModule: 'Execution',
        objectName: 'Sandbox',
        requestId: original,
        committedState: 'Ready',
        intent: { requestId: original },
        receiptDigest: digest,
        committedAt: new Date().toISOString(),
      });
    });
  });
  mutateAdmittedTestNanoHost(f.coreDb, (sqlite) => {
    recordDurableOriginalCommitInTransaction(sqlite, {
      originalKey: `create:${original}`,
      ownerModule: 'Execution',
      objectName: 'Sandbox',
      requestId: original,
      committedState: 'Allocating',
      intent: { requestId: original },
      committedAt: new Date().toISOString(),
    });
  });
  const route = '/api/nanohost/transport/effects/sandbox.create/result';
  const result = await f.post(route, {
    requestId: original,
    state: 'created',
    outcomeDigest: digest,
  });
  expect(result, result.body).toEqual({ status: 204, body: '' });
  expect(subject.accept).toHaveBeenCalledTimes(1);
  for (const decoy of lookups.slice(0, 8)) expect(decoy.accept).not.toHaveBeenCalled();
});

it('P2: interleaved transport deliveries retain each exact duplicate after the next completion', async () => {
  const f = await createFixture({});
  const route = '/api/nanohost/transport/effects/bridge.close/result';
  const consume = vi.fn(async () => undefined);
  const replies = ['a1', 'b2'].map((prefix) => ({
    requestId: prefix.repeat(32),
    bridgeSessionId: `bridge-${prefix}`,
    state: 'closed',
  }));
  for (const reply of replies) {
    const waiting = f.dispatch.expectResultOnly([
      {
        kind: 'bridge.close',
        requestId: reply.requestId,
        originPhysicalEpoch: originEpoch,
        consumeResult: consume,
      },
    ]);
    void waiting.catch(() => undefined);
    expect(await f.post(route, reply)).toEqual({ status: 204, body: '' });
    await waiting;
  }
  expect(await f.post(route, replies[0])).toEqual({ status: 204, body: '' });
  expect(consume).toHaveBeenCalledTimes(2);
});

it('H2/P1: readiness rejects missing inventory and a stale Host sequence without consuming the next sequence', async () => {
  const f = await createFixture({});
  const path = '/api/nanohost/transport/session/readiness';
  const readiness = {
    physicalEpoch: originEpoch,
    receiptStoreId: 'b'.repeat(64),
    ready: true,
    freshEmpty: true,
    predecessorFenced: true,
    liveSandboxes: [],
    liveMounts: [],
  };
  const stale = await f.post(path, { ...readiness, hostSequence: 1 });
  expect(stale.status).toBe(409);
  expect(JSON.parse(stale.body).message).toContain('hostSequence is stale');
  const incomplete = await f.post(path, { ...readiness, hostSequence: 2, liveMounts: undefined });
  expect(incomplete.status).toBe(409);
  expect(JSON.parse(incomplete.body).message).toContain('inventories');
  expect(await f.post(path, { ...readiness, hostSequence: 2 })).toEqual({ status: 204, body: '' });
});

it.each([true, false])('H2/P1: reattaches an occupied Epoch (close first: %s)', async (close) => {
  const f = await createFixture({});
  await f.successor(
    originEpoch,
    { freshEmpty: false, liveSandboxes: [sandboxId], liveMounts: ['volume-test'] },
    close
  );
  expect(await f.post(deletePath, {})).toEqual({ status: 204, body: '' });
});

describe('cleaned backend delete delivery discard', () => {
  it('discards a lost delete acknowledgement on a new Core boot without changing stores or blocking the next poll', async () => {
    const fixture = await createFixture({ claimDelete: true });
    try {
      const pending = fixture.queueDelete();
      expect(await fixture.post(deletePath, {})).toEqual({
        status: 200,
        body: JSON.stringify({ ...deleteInput, requestId }),
      });
      const lostAcknowledgement = fixture.sendDeleteWithLostAcknowledgement();
      await expect(pending).resolves.toEqual(deleteProof);
      expect(lostAcknowledgement.headers).toEqual([]);
      await fixture.transition('physical-cleaned');
      await fixture.transition('cleaned');
      await fixture.boot();
      await lostAcknowledgement.closed;
      expect(lostAcknowledgement.headers).toEqual([]);
      const storedBefore = fixture.snapshot();
      expect(
        await fixture.post(`${deletePath}/result`, { ...retainedResult, extra: true })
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
      await expect(next).resolves.toEqual(deleteProof);
    } finally {
      await fixture.close();
    }
  });

  it.each([
    { case: 'the same request', completedRequestId: requestId },
    { case: 'another request', completedRequestId: 'b'.repeat(64) },
  ])(
    'preserves an acknowledged delete failure when cleaned-row success answers $case',
    async ({ completedRequestId }) => {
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
        expect((await fixture.post(`${deletePath}/result`, failure)).status).toBe(409);
        await fixture.transition('cleanup-failed');
        await fixture.successor(originEpoch);
        await fixture.transition('cleanup-pending');
        await fixture.transition('physical-cleaned');
        await fixture.transition('cleaned');
        const before = fixture.snapshot();
        expect((await fixture.post(`${deletePath}/result`, retainedResult)).status).toBe(409);
        expect(fixture.snapshot()).toEqual(before);
        // A fresh connection has no retained failure receipt for this unjournaled command.
        expect((await fixture.post(`${deletePath}/result`, failure)).status).toBe(409);
        expect(fixture.snapshot()).toEqual(before);
      } finally {
        await fixture.close();
      }
    }
  );

  it('installs no completed receipt when discarding a cleaned-row result', async () => {
    const fixture = await createFixture({ claimDelete: true });
    try {
      await fixture.transition('physical-cleaned');
      await fixture.transition('cleaned');
      expect(await fixture.post(`${deletePath}/result`, retainedResult)).toEqual({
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
    const fixture = await createFixture({ claimDelete: true });
    try {
      await fixture.transition('physical-cleaned');
      await fixture.boot();
      const before = fixture.snapshot();
      expect(await fixture.post(`${deletePath}/result`, retainedResult)).toEqual({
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
    const fixture = await createFixture({ claimDelete: true });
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
    const fixture = await createFixture({ claimDelete: true });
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
    const fixture = await createFixture({ claimDelete: true });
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
      expect.soft((await fixture.post(`${deletePath}/result`, body)).status).toBe(409);
      expect(fixture.snapshot()).toEqual(before);
    } finally {
      await fixture.close();
    }
  });

  it('keeps a contradictory live pending entry ahead of cleaned-row discard', async () => {
    const fixture = await createFixture({ claimDelete: true });
    try {
      await fixture.transition('physical-cleaned');
      const pending = fixture.queueDelete('b'.repeat(64));
      expect((await fixture.post(deletePath, {})).status).toBe(200);
      expect((await fixture.post(`${deletePath}/result`, retainedResult)).status).toBe(400);
      expect(
        await fixture.post(`${deletePath}/result`, { ...retainedResult, requestId: 'b'.repeat(64) })
      ).toEqual({ status: 204, body: '' });
      await expect(pending).resolves.toEqual(deleteProof);
    } finally {
      await fixture.close();
    }
  });

  it('settles the existing result-only expectation instead of discarding its matching delivery', async () => {
    const fixture = await createFixture({ claimDelete: true });
    try {
      await fixture.transition('physical-cleaned');
      const pending = fixture.dispatch.expectResultOnly!([
        {
          kind: 'sandbox.delete',
          originPhysicalEpoch: 'hepoch_019af584-0000-7abc-8123-456789abcdef',
          requestId,
        },
      ]);
      expect(
        await fixture.post(`${deletePath}/result`, { ...retainedResult, extra: true })
      ).toEqual({
        status: 204,
        body: '',
      });
      await expect(pending).resolves.toEqual({
        kind: 'sandbox.delete',
        result: deleteProof,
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
      await expect(pending).resolves.toEqual(deleteProof);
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
        await expect(pending).resolves.toEqual(deleteProof);
      } finally {
        await fixture.close();
      }
    }
  );
});
