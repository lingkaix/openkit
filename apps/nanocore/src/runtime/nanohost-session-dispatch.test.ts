import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import {
  connect as connectHttp2,
  createServer as createHttp2Server,
  constants as http2Constants,
} from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getRequestListener } from '@hono/node-server';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace';
import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import { createOpenKitAccessTokenSecret } from '../auth/access-token.js';
import { getLocalUserId } from '../auth/identity.js';
import type { AuthVariables } from '../auth/middleware.js';
import { createNanoHostOperationImplementations } from '../auth/nanohost-operations.js';
import {
  createNanoHostTransportSessionAuthority,
  readNanoHostPhysicalConnectionContext,
} from '../auth/nanohost-transport-session.js';
import {
  enrollNanoHostTransportIdentity,
  prepareNanoHostTransportWriter,
} from '../auth/nanohost-transport-token-store.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import { openCoreDb, serverStoragePath } from '../storage/db.js';
import { readDataRootLayoutMarker } from '../storage/fs-layout.js';
import { applyMigrations, applyScopedMigrations } from '../storage/migrate.js';
import {
  type AdmittedNanoHostTransportStorage,
  transitionAdmittedNanoHostRuntimeTarget,
} from '../storage/nanohost-transport-owner.js';
import { createHttpTelemetryMiddleware, shutdownTelemetry, startTelemetry } from '../telemetry.js';
import { openAdmittedTestNanoHost } from '../test-support/admitted-nanohost.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { openNanoHostTestOwner } from '../test-support/nanohost-owner.js';
import { TEST_NANOHOST_PROVIDER_READINESS } from '../test-support/nanohost-provider-readiness.js';
import { TEST_WORKER_RELEASE_IDENTITY } from '../test-support/release-identity.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import {
  createTestServerThread,
  createTestServerWorkStore,
} from '../test-support/server-work-store.js';
import {
  closeTestCoreDb,
  createTestWorkspaceDb,
  shutdownTestStoreWorker,
} from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../workspace-membership.js';
import { OriginalEffectAuthorityChangedError } from './effect-read-decision.js';
import {
  createSchedulerExecutionAttempt,
  requireSchedulerExecutionAttempt,
} from './execution-attempt-records.js';
import type { ExecutionStepControl } from './execution-step-journal.js';
import { commandInputHash } from './idempotent-command.js';
import {
  createNanoHostCleanupContinuation,
  type NanoHostCleanupClaim,
} from './nanohost-cleanup-continuation.js';
import { stableNanoHostEffectJson } from './nanohost-effect-identity.js';
import type { NanoHostHarnessResult } from './nanohost-harness.js';
import type { AllocateNanoHostRuntimeTargetConnectionGenerationInput } from './nanohost-runtime-target.js';
import { getNanoHostRuntimeTarget } from './nanohost-runtime-target-records.js';
import {
  type CreateNanoHostSessionDispatchInput,
  createNanoHostSessionDispatch,
  NANO_HOST_EFFECT_OPERATIONS,
  type NanoHostSessionEffectRequest,
  registerNanoHostSessionEffectRoutes,
  registerNanoHostSessionSemanticRoutes,
  type SettleNanoHostPreparedImage,
} from './nanohost-session-dispatch.js';
import {
  insertWorkerImageSettlementInTransaction,
  settleAdmittedWorkerImageInTransaction,
  type WorkerImageSettlement,
} from './worker-image-settlements-records.js';
import {
  bindWorkerStoragePlacementNativeId,
  getWorkerStoragePlacement,
  prepareWorkerStorageContributor,
  projectWorkerStorageReservation,
  reserveWorkerStoragePlacement,
  type WorkerStoragePlacementRecord,
  type WorkerStorageReservationAcknowledgement,
} from './worker-storage-binding-records.js';

function allocateDispatchTarget(
  fixture: ReturnType<typeof openNanoHostTestOwner>,
  {
    targetId,
    identityId,
    deploymentId,
    observedAt,
  }: AllocateNanoHostRuntimeTargetConnectionGenerationInput
) {
  return fixture.transition({ kind: 'allocate', targetId, identityId, deploymentId, observedAt });
}

/** Holds one original Worker placement on the admitted NanoHost owner for this target. */
function holdDispatchPlacement(
  nanoHost: ReturnType<typeof openNanoHostTestOwner>,
  target: {
    readonly targetId: string;
    readonly identityId: string;
    readonly deploymentId: string;
    readonly connectionGeneration: number;
    readonly physicalEpoch: string | null;
  }
): WorkerStoragePlacementRecord {
  if (!target.physicalEpoch)
    throw new Error('Dispatch placement fixture requires an admitted Epoch.');
  const storageRef = testEntityId('wst', `dispatch-${target.targetId}`);
  const workspaceId = testEntityId('ws', `dispatch-${target.targetId}`);
  const threadId = `thread-${target.targetId}`;
  const agentSessionId = `session-${target.targetId}`;
  const responsibleUserId = testEntityId('usr', `dispatch-${target.targetId}`);
  const attemptId = testEntityId('attempt', `dispatch-${target.targetId}`);
  const now = '2026-01-01T00:00:00.000Z';
  const layout = {
    family: 'worker',
    version: '1',
    uid: 1000,
    gid: 1000,
    workingDirectory: '/workspace',
    platform: { architecture: 'amd64' as const, os: 'linux' as const },
    targets: [{ target: '/workspace' }],
  };
  const projection = {
    sandboxBindingRef: `binding-${target.targetId}`,
    sandboxIntegrationBindingRef: `integration-${target.targetId}`,
    sandboxCompatibilityKey: `sha256:${'d'.repeat(64)}`,
    imageDigest: `sha256:${'c'.repeat(64)}`,
    environmentClass: 'shared-worker',
    maxOpenSessions: 64,
    maxHarnesses: 8,
    maxActiveTurns: 1,
  };
  let placed!: WorkerStoragePlacementRecord;
  nanoHost.setup((sqlite) => {
    const owner = { sqlite };
    const contributor = prepareWorkerStorageContributor(
      { storageRef, workspaceId, contributors: [] },
      {
        layout,
        workspaceId,
        threadId,
        agentSessionId,
        responsibleUserId,
        purpose: 'work',
        authorizeContributor: () => true,
      },
      now,
      1
    );
    reserveWorkerStoragePlacement(owner, {
      kind: 'create-and-reserve',
      storageRef,
      deploymentId: target.deploymentId,
      runtimeTargetId: target.targetId,
      agentSessionId,
      workspaceId,
      threadId,
      expectedRevision: 1,
      responsibleUserId,
      purpose: 'work',
      authorizedContributorRefs: [contributor.contributorRef],
      now,
      layout,
      placement: {
        target: {
          identityId: target.identityId,
          deploymentId: target.deploymentId,
          connectionGeneration: target.connectionGeneration,
          originHostEpochId: target.physicalEpoch!,
        },
        createAttemptId: attemptId,
        createOperationId: 'a'.repeat(64),
        createPayloadDigest: `sha256:${'e'.repeat(64)}`,
        createPrincipalRef: TEST_NANOHOST_PROVIDER_READINESS.createPrincipalRef,
        createDeadline: '2099-01-01T00:00:00.000Z',
        providerGatewayRef: TEST_NANOHOST_PROVIDER_READINESS.providerGatewayRef,
        providerWorkspace: TEST_NANOHOST_PROVIDER_READINESS.providerWorkspace,
        providerMappingVersion: 1,
        providerRequestUuid: null,
        projection,
      },
    });
    const reserved = getWorkerStoragePlacement(owner, { createAttemptId: attemptId });
    if (!reserved) throw new Error('Dispatch placement fixture retained nothing.');
    placed = bindWorkerStoragePlacementNativeId(owner, {
      original: reserved,
      providerNativeId: 'native-id',
    });
  });
  return placed;
}

type DispatchPlacementTarget = {
  readonly targetId: string;
  readonly identityId: string;
  readonly deploymentId: string;
  readonly connectionGeneration: number;
  readonly physicalEpoch: string | null;
};

/**
 * Holds one original Create whose digest, lease, and storage match the command Core will poll.
 * The returned input is the exact payload hashed into the placement.
 */
async function holdDispatchCreate(
  nanoHost: ReturnType<typeof openNanoHostTestOwner>,
  coreDb: ReturnType<typeof openCoreDb>,
  target: DispatchPlacementTarget,
  payload: Record<string, unknown>,
  options: { readonly createOperationId: string; readonly label: string }
): Promise<{
  readonly placement: WorkerStoragePlacementRecord;
  readonly receipt: WorkerStorageReservationAcknowledgement;
  readonly input: Record<string, unknown>;
}> {
  if (!target.physicalEpoch) throw new Error('Dispatch create fixture requires an admitted Epoch.');
  const suppliedStorage = payload.storage as
    | { readonly storageRef?: unknown; readonly attachmentGeneration?: unknown }
    | undefined;
  const storageRef =
    typeof suppliedStorage?.storageRef === 'string'
      ? suppliedStorage.storageRef
      : testEntityId('wst', `dispatch-create-${options.label}`);
  const leaseId =
    typeof payload.leaseId === 'string' && payload.leaseId.startsWith('attempt_')
      ? payload.leaseId
      : testEntityId('attempt', `dispatch-create-${options.label}`);
  const userId = ensureLocalUser(coreDb);
  const workspaceId = testEntityId('ws', `dispatch-create-${options.label}`);
  recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId: userId });
  const workspace = createTestWorkspaceDb(coreDb.dataRoot, workspaceId);
  applyScopedMigrations(workspace);
  closeTestCoreDb(workspace);
  const entry = await createTestQueueEntry(coreDb, {
    workspaceId,
    threadId: testEntityId('th', `dispatch-create-${options.label}`),
    backendId: 'nanohost',
    queueEntryId: `queue-${options.label}`,
    requestedAgentId: 'agent_worker',
    text: 'Admit the original dispatch Create.',
    triggerActor: { kind: 'user', id: userId },
    turnId: testEntityId('tu', `dispatch-create-${options.label}`),
  });
  createSchedulerExecutionAttempt(coreDb, {
    entry,
    attemptId: leaseId,
    preparationInput: { admission: entry },
  });
  const layout = {
    family: 'worker',
    version: '1',
    uid: 1000,
    gid: 1000,
    workingDirectory: '/workspace',
    platform: { architecture: 'amd64' as const, os: 'linux' as const },
    targets: [{ target: '/workspace' }],
  };
  const projected = projectWorkerStorageReservation(
    { storageRef, workspaceId, attachmentGeneration: 0, targets: [] },
    layout
  ).storage;
  const input = {
    backendSessionId: 'backend-dispatch-create',
    credentialBindings: [] as unknown[],
    environment: {},
    imageDigest: `sha256:${'c'.repeat(64)}`,
    packageSnapshotId: `package-${options.label}`,
    policyIntent: { additionalFilesystemGrants: [], additionalNetworkEndpoints: [] },
    ...payload,
    leaseId,
    storage: suppliedStorage?.storageRef ? payload.storage : projected,
  };
  const digest = `sha256:${createHash('sha256').update(stableNanoHostEffectJson(input)).digest('hex')}`;
  const projection = {
    sandboxBindingRef: `binding-${options.label}`,
    sandboxIntegrationBindingRef: `integration-${options.label}`,
    sandboxCompatibilityKey: `sha256:${'d'.repeat(64)}`,
    imageDigest: `sha256:${'c'.repeat(64)}`,
    environmentClass: 'shared-worker',
    maxOpenSessions: 64,
    maxHarnesses: 8,
    maxActiveTurns: 1,
  };
  let placed!: WorkerStoragePlacementRecord;
  let receipt!: WorkerStorageReservationAcknowledgement;
  nanoHost.setup((sqlite) => {
    const owner = { sqlite };
    const contributor = prepareWorkerStorageContributor(
      { storageRef, workspaceId, contributors: [] },
      {
        layout,
        workspaceId,
        threadId: entry.threadId,
        agentSessionId: testEntityId('as', `dispatch-create-${options.label}`),
        responsibleUserId: userId,
        purpose: 'work',
        authorizeContributor: () => true,
      },
      '2026-01-01T00:00:00.000Z',
      1
    );
    receipt = reserveWorkerStoragePlacement(owner, {
      kind: 'create-and-reserve',
      storageRef,
      deploymentId: target.deploymentId,
      runtimeTargetId: target.targetId,
      agentSessionId: testEntityId('as', `dispatch-create-${options.label}`),
      workspaceId,
      threadId: entry.threadId,
      expectedRevision: 1,
      responsibleUserId: userId,
      purpose: 'work',
      authorizedContributorRefs: [contributor.contributorRef],
      now: '2026-01-01T00:00:00.000Z',
      layout,
      placement: {
        target: {
          identityId: target.identityId,
          deploymentId: target.deploymentId,
          connectionGeneration: target.connectionGeneration,
          originHostEpochId: target.physicalEpoch!,
        },
        createAttemptId: leaseId,
        createOperationId: options.createOperationId,
        createPayloadDigest: digest,
        createPrincipalRef: TEST_NANOHOST_PROVIDER_READINESS.createPrincipalRef,
        createDeadline: '2099-01-01T00:00:00.000Z',
        providerGatewayRef: TEST_NANOHOST_PROVIDER_READINESS.providerGatewayRef,
        providerWorkspace: TEST_NANOHOST_PROVIDER_READINESS.providerWorkspace,
        providerMappingVersion: 1,
        providerRequestUuid: null,
        projection,
      },
    });
    const reserved = getWorkerStoragePlacement(owner, { createAttemptId: leaseId });
    if (!reserved) throw new Error('Dispatch create fixture retained nothing.');
    placed = bindWorkerStoragePlacementNativeId(owner, {
      original: reserved,
      providerNativeId: 'native-id',
    });
  });
  const reservedStorage = input.storage as {
    storageRef?: unknown;
    attachmentGeneration?: unknown;
  };
  if (
    receipt.firstCommit !== true ||
    receipt.binding.state !== 'reserved' ||
    receipt.binding.storageRef !== reservedStorage.storageRef ||
    receipt.binding.attachmentGeneration !== reservedStorage.attachmentGeneration
  ) {
    throw new Error('Dispatch create fixture reservation does not match its command storage.');
  }
  return { placement: placed, receipt, input };
}

/** Holds one original placement on an admitted NanoHost owner so a delete can reach delivery. */
async function holdAdmittedPlacement(input: {
  readonly coreDb: ReturnType<typeof openCoreDb>;
  readonly nativeStorage: Awaited<ReturnType<typeof openAdmittedTestNanoHost>>['value'];
  readonly deploymentId: string;
  readonly identityId: string;
  readonly targetId: string;
  readonly connectionGeneration: number;
  readonly physicalEpoch: string;
  readonly label: string;
}): Promise<WorkerStoragePlacementRecord> {
  const userId = ensureLocalUser(input.coreDb);
  const workspaceId = testEntityId('ws', `${input.label}-workspace`);
  recordWorkspaceOwnerMembership({
    coreDb: input.coreDb,
    workspaceId,
    ownerUserId: userId,
  });
  const workspace = createTestWorkspaceDb(input.coreDb.dataRoot, workspaceId);
  applyScopedMigrations(workspace);
  closeTestCoreDb(workspace);
  const entry = await createTestQueueEntry(input.coreDb, {
    workspaceId,
    threadId: testEntityId('th', `${input.label}-thread`),
    backendId: 'nanohost',
    queueEntryId: `queue-${input.label}`,
    requestedAgentId: 'agent_worker',
    text: 'Admit the original admitted placement.',
    triggerActor: { kind: 'user', id: userId },
    turnId: testEntityId('tu', `${input.label}-turn`),
  });
  const attempt = createSchedulerExecutionAttempt(input.coreDb, {
    entry,
    preparationInput: { admission: entry },
  });
  const now = '2026-01-01T00:00:00.000Z';
  const storageRef = testEntityId('wst', `${input.label}-volume`);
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
    agentSessionId: testEntityId('as', `${input.label}-session`),
    deploymentId: input.deploymentId,
    expectedRevision: 1,
    runtimeTargetId: input.targetId,
    storageRef,
    workspaceId,
    threadId: entry.threadId,
    responsibleUserId: userId,
    purpose: 'work' as const,
    now,
    layout,
  };
  const storage = projectWorkerStorageReservation(
    { storageRef, workspaceId, attachmentGeneration: 0, targets: [] },
    layout
  ).storage;
  const createInput = {
    backendSessionId: 'backend-admitted-placement',
    credentialBindings: [],
    environment: {},
    imageDigest: `sha256:${'c'.repeat(64)}`,
    leaseId: attempt.attemptId,
    packageSnapshotId: `package-${input.label}`,
    policyIntent: { additionalFilesystemGrants: [], additionalNetworkEndpoints: [] },
    storage,
  };
  const contributor = prepareWorkerStorageContributor(
    { storageRef, workspaceId, contributors: [] },
    { ...facts, authorizeContributor: () => true },
    now,
    1
  );
  const reservation = {
    ...facts,
    authorizedContributorRefs: [contributor.contributorRef],
    placement: {
      target: {
        identityId: input.identityId,
        deploymentId: input.deploymentId,
        connectionGeneration: input.connectionGeneration,
        originHostEpochId: input.physicalEpoch,
      },
      createAttemptId: attempt.attemptId,
      createOperationId: 'a'.repeat(64),
      createPayloadDigest: `sha256:${createHash('sha256').update(stableNanoHostEffectJson(createInput)).digest('hex')}`,
      ...TEST_NANOHOST_PROVIDER_READINESS,
      createDeadline: '2099-01-01T00:00:00.000Z',
      providerRequestUuid: null,
      projection: {
        sandboxBindingRef: `${input.label}-sandbox-binding`,
        sandboxIntegrationBindingRef: `${input.label}-integration-binding`,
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
    attemptId: attempt.attemptId,
    verifyBeforePost: () =>
      requireSchedulerExecutionAttempt(input.coreDb, attempt.attemptId).phase === 'open',
  };
  await input.nativeStorage.owner.writeStorageReservation(reservation, owner);
  const read = input.nativeStorage.owner.read((sqlite) =>
    getWorkerStoragePlacement({ sqlite }, { createAttemptId: attempt.attemptId })
  );
  if (read.state !== 'ready' || !read.value)
    throw new Error('Admitted placement was not reserved.');
  await input.nativeStorage.owner.writeStorageAttachment(
    { kind: 'bind-placement-native-id', original: read.value, providerNativeId: 'native-id' },
    owner
  );
  const bound = input.nativeStorage.owner.read((sqlite) =>
    getWorkerStoragePlacement({ sqlite }, { createAttemptId: attempt.attemptId })
  );
  if (bound.state !== 'ready' || !bound.value)
    throw new Error('Admitted placement native identity was not bound.');
  return bound.value;
}

/** Models an initiating owner for the test-only commands on the real routes. */
function createFixtureDispatch(input: CreateNanoHostSessionDispatchInput) {
  const dispatch = createNanoHostSessionDispatch(input);
  const effect = dispatch.effect;
  dispatch.effect = (
    request: object | NanoHostSessionEffectRequest,
    carried?: NanoHostSessionEffectRequest
  ) => {
    if (carried) return effect(request, carried);
    const original = request as NanoHostSessionEffectRequest;
    return effect({
      ...original,
      beforeDelivery:
        original.beforeDelivery ??
        (() => () => {
          original.signal?.throwIfAborted();
        }),
    });
  };
  return dispatch;
}

it.each([
  'withdrawn',
  'transferred',
  'queued',
  'other generation',
  'replacement before poll',
  'result only',
  'result only unknown',
  'other generation result only',
] as const)(
  'serializes the live cleanup continuation with the real dispatcher: %s',
  async (order) => {
    const root = mkdtempSync(join(tmpdir(), 'openkit-cleanup-continuation-'));
    const coreDb = openCoreDb(root);
    const nanoHost = openNanoHostTestOwner();
    applyMigrations(coreDb);
    const authority = createNanoHostTransportSessionAuthority();
    const dispatch = createFixtureDispatch({ coreDb, sessionAuthority: authority });
    const target = {
      coreDb,
      nativeStorage: nanoHost.storage,
      deploymentId: 'cleanup-continuation',
      identityId: 'cleanup-continuation',
      targetId: 'cleanup-continuation',
    };
    let physical = Promise.withResolvers<object>();
    const server = createHttp2Server((request, response) => {
      const connection = readNanoHostPhysicalConnectionContext(request);
      if (connection) physical.resolve(connection);
      response.writeHead(204).end();
    });
    const cancel = new AbortController();
    const clients: ReturnType<typeof connectHttp2>[] = [];
    try {
      await allocateDispatchTarget(nanoHost, { ...target, observedAt: new Date().toISOString() });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing fixture address.');
      const client = connectHttp2(`http://127.0.0.1:${address.port}`);
      clients.push(client);
      client.request({ ':method': 'POST', ':path': '/' }).end();
      const connection = await physical.promise;
      authority.admit({
        connectionGeneration: 1,
        identityId: target.identityId,
        physicalConnection: connection,
      });
      await dispatch.readiness!(
        connection,
        Buffer.from(
          JSON.stringify({
            physicalEpoch: 'hepoch_019af584-8888-7abc-8123-aaaaaaaaaaaa',
            ...TEST_NANOHOST_PROVIDER_READINESS,
          })
        ),
        target
      );
      const ready = getNanoHostRuntimeTarget(nanoHost, target.targetId)!;
      const command = { kind: 'sandbox.delete', requestId: 'c'.repeat(64) } as const;
      const claim = {
        lease: { grant: { attemptId: 'cleanup-test', operationId: 'submit-test' } },
        session: { state: 'cleanup-pending', backendSessionId: 'original-sandbox' },
        proof: { version: 1 },
        target: order === 'other generation' ? { ...ready, connectionGeneration: 2 } : ready,
        firstCommand: command,
        deleteRequestId: command.requestId,
      } as NanoHostCleanupClaim;
      const final = { state: 'settled', grant: claim.lease.grant } as const as Parameters<
        ReturnType<typeof createNanoHostCleanupContinuation>['withdraw']
      >[0];
      const continuation = createNanoHostCleanupContinuation(nanoHost, claim);
      if (order === 'result only unknown' || order === 'other generation result only') {
        const consumeResult = vi.fn(async () => {});
        const consumeUnknown = vi.fn(async () => {
          expect(authority.mayCarryWork(connection)).toBe(false);
        });
        const original =
          order === 'other generation result only'
            ? { ...ready, connectionGeneration: ready.connectionGeneration + 1 }
            : ready;
        const result = dispatch.expectResultOnly!([
          {
            ...command,
            originPhysicalEpoch: ready.physicalEpoch!,
            cleanupTarget: original,
            consumeResult,
            consumeUnknown,
          },
        ]);
        await expect(dispatch.poll(connection, command.kind)).rejects.toThrow(/unknown/i);
        await expect(result).rejects.toThrow(/unknown/i);
        expect(consumeResult).not.toHaveBeenCalled();
        expect(consumeUnknown).toHaveBeenCalledTimes(order === 'result only unknown' ? 1 : 0);
        return;
      }
      if (order === 'result only') {
        const consumeResult = vi.fn(async () => {});
        const later = dispatch.expectResultOnly!([
          {
            ...command,
            originPhysicalEpoch: ready.physicalEpoch!,
            cleanupTarget: ready,
            consumeResult,
          },
        ]);
        await expect(
          dispatch.result(connection, command.kind, {
            requestId: command.requestId,
            sandboxId: 'original-sandbox',
            state: 'deleted',
          })
        ).resolves.toBeUndefined();
        await expect(later).resolves.toEqual({
          kind: 'sandbox.delete',
          result: { sandboxId: 'original-sandbox', state: 'deleted' },
        });
        expect(consumeResult).toHaveBeenCalledOnce();
        await expect(dispatch.poll(connection, command.kind)).resolves.toBeNull();
        return;
      }
      let transferred: ReturnType<
        NonNullable<ReturnType<typeof continuation.withdraw>>['consume']
      > = null;
      if (order === 'withdrawn' || order === 'transferred') {
        const right = continuation.withdraw(final)!;
        expect(right.consume({}, claim, final)).toBeNull();
        expect(
          right.consume(
            nanoHost,
            { ...claim, target: { ...ready, connectionGeneration: 2 } },
            final
          )
        ).toBeNull();
        transferred = right.consume(nanoHost, claim, final);
        expect(transferred).toMatchObject({ claim });
        expect(right.consume(nanoHost, claim, final)).toBeNull();
      }

      const placement =
        order === 'transferred' || order === 'queued' || order === 'replacement before poll'
          ? holdDispatchPlacement(nanoHost, ready)
          : undefined;
      const result = dispatch.effect({
        ...command,
        input: placement
          ? { sandboxId: 'original-sandbox', placement }
          : { sandboxId: 'original-sandbox' },
        signal: cancel.signal,
        cleanupCarriage: {
          target: claim.target,
          admit: order === 'transferred' ? transferred!.admit : continuation.admit,
          assertCurrent: () => {},
        },
      });
      if (order === 'replacement before poll') {
        await allocateDispatchTarget(nanoHost, { ...target, observedAt: new Date().toISOString() });
        physical = Promise.withResolvers<object>();
        const nextClient = connectHttp2(`http://127.0.0.1:${address.port}`);
        clients.push(nextClient);
        nextClient.request({ ':method': 'POST', ':path': '/' }).end();
        const successor = await physical.promise;
        authority.admit({
          connectionGeneration: 2,
          identityId: target.identityId,
          physicalConnection: successor,
        });
        authority.fencePredecessor(target.identityId, 1);
        await dispatch.readiness!(
          successor,
          Buffer.from(
            JSON.stringify({
              physicalEpoch: ready.physicalEpoch,
              ...TEST_NANOHOST_PROVIDER_READINESS,
            })
          ),
          target
        );
        await expect(dispatch.poll(successor, command.kind)).rejects.toThrow(
          'generation changed before delivery'
        );
        await expect(result).rejects.toThrow('generation changed before delivery');
        await expect(dispatch.poll(successor, command.kind)).resolves.toBeNull();
        return;
      }
      if (order === 'queued' || order === 'transferred') {
        expect(continuation.withdraw(final)).toBeNull();
        if (transferred)
          expect(() => continuation.admit(command)).toThrow('no live dispatch right');
        await expect(dispatch.poll(connection, command.kind)).resolves.toEqual({
          sandboxId: 'original-sandbox',
          placement,
          requestId: command.requestId,
        });
        await dispatch.result(connection, command.kind, {
          sandboxId: 'original-sandbox',
          requestId: command.requestId,
          state: 'deleted',
        });
        await expect(result).resolves.toEqual({ sandboxId: 'original-sandbox', state: 'deleted' });
      } else {
        await expect(dispatch.poll(connection, command.kind)).resolves.toBeNull();
        await expect(result).rejects.toThrow();
      }
      await expect(dispatch.poll(connection, command.kind)).resolves.toBeNull();
    } finally {
      cancel.abort();
      for (const client of clients) client.destroy();
      server.close();
      coreDb.sqlite.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);

describe('authoritative NanoHost session dispatch', () => {
  it('keeps native readiness held while the admitted NanoHost owner is unavailable', async () => {
    const app = new Hono<{ Variables: AuthVariables }>();
    const authority = createNanoHostTransportSessionAuthority();
    const dispatch = createNanoHostSessionDispatch({ sessionAuthority: authority });
    const readiness = vi.spyOn(dispatch, 'readiness');
    registerNanoHostSessionSemanticRoutes({
      app,
      dispatch,
      nativeStorage: { state: 'unavailable', owner: 'nanohost', reason: 'disabled' },
    });

    const result = await app.request('/api/nanohost/transport/session/readiness', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ physicalEpoch: 'hepoch_019af584-8888-7abc-8123-aaaaaaaaaaaa' }),
    });
    expect(result.status).toBe(503);
    expect(readiness).not.toHaveBeenCalled();
  });

  it('refuses native Harness carriage until the mixed deciding adapter is attached', async () => {
    const app = new Hono<{ Variables: AuthVariables }>();
    const dispatch = createNanoHostSessionDispatch({
      sessionAuthority: createNanoHostTransportSessionAuthority(),
    });
    const route = vi.spyOn(dispatch, 'route');
    const owner = {
      read: vi.fn(),
      transport: vi.fn(),
      harnessLifecycle: vi.fn(),
      transitionRuntimeTarget: vi.fn(),
    };
    const kernel = {
      reserveHolderIntent: vi.fn(),
      fenceNanoHostEpoch: vi.fn(),
      inspectNanoHostEpochFence: vi.fn(),
    };
    registerNanoHostSessionSemanticRoutes({
      app,
      dispatch,
      nativeStorage: { state: 'ready', value: { owner, kernel } },
    });
    for (const path of ['/worker-control/harness/poll', '/worker-control/harness/result']) {
      const result = await app.request(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      expect(result.status).toBe(503);
    }
    expect(route).not.toHaveBeenCalled();
    expect(owner.read).not.toHaveBeenCalled();
    expect(owner.harnessLifecycle).not.toHaveBeenCalled();
  });

  it.each(['enabled', 'disabled', 'refused'] as const)(
    'carries initiating context over native H2 independently of poll and export: %s',
    async (mode) => {
      const root = mkdtempSync(join(tmpdir(), 'openkit-effect-trace-'));
      const nanoHost = openNanoHostTestOwner();
      const coreDb = openCoreDb(root);
      applyMigrations(coreDb);
      const authority = createNanoHostTransportSessionAuthority();
      const dispatch = createFixtureDispatch({ coreDb, sessionAuthority: authority });
      const exporter = new InMemorySpanExporter();
      const target = { deploymentId: 'trace', identityId: 'trace', targetId: 'trace' };
      await allocateDispatchTarget(nanoHost, {
        ...target,
        observedAt: new Date().toISOString(),
      });
      const app = new Hono<{ Variables: AuthVariables }>();
      app.use(createHttpTelemetryMiddleware());
      const requestId = 'b'.repeat(64);
      const command: {
        sandboxId: string;
        requestId: string;
        placement?: WorkerStoragePlacementRecord;
      } = { sandboxId: 'private-body-canary', requestId };
      let importSandboxId = 'fixture-sandbox';
      let result: Promise<unknown> | undefined;
      app.post('/enqueue/:id', (c) => {
        result = dispatch.effect({ kind: 'sandbox.delete', requestId, input: command });
        return c.body(null, 202);
      });
      const importBody = Buffer.from('raw-body-canary');
      const importId = 'e'.repeat(64);
      let imported: Promise<unknown> | undefined;
      app.post('/import/:id', (c) => {
        imported = dispatch.effect({
          kind: 'reference.import',
          requestId: importId,
          input: {
            sandboxId: importSandboxId,
            slot: 'worktree',
            entryKind: 'file',
            executable: false,
            relativePath: 'fixture.txt',
            body: importBody,
            byteLength: importBody.length,
            sha256: `sha256:${createHash('sha256').update(importBody).digest('hex')}`,
          },
        });
        return c.body(null, 202);
      });
      registerNanoHostSessionSemanticRoutes({
        releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
        app,
        coreDb,
        dispatch,
        nanoHostConfig: target,
        nativeStorage: { state: 'ready', value: nanoHost.storage },
      });
      registerNanoHostSessionEffectRoutes({ app, dispatch });
      const listener = getRequestListener(app.fetch);
      let admitted = false;
      const server = createHttp2Server((request, response) => {
        if (!admitted) {
          authority.admit({
            identityId: target.identityId,
            connectionGeneration: 1,
            physicalConnection: readNanoHostPhysicalConnectionContext(request)!,
          });
          admitted = true;
        }
        void listener(request, response);
      });
      let client: ReturnType<typeof connectHttp2> | undefined;
      const log = vi.spyOn(console, 'info').mockImplementation(() => {});
      try {
        startTelemetry({
          bootId: 'trace-core-fixture',
          env:
            mode === 'disabled'
              ? { OTEL_SDK_DISABLED: 'true' }
              : { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4318' },
          exporter:
            mode === 'refused'
              ? { export: (_spans, done) => done({ code: 1 }), shutdown: async () => {} }
              : exporter,
        });
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const address = server.address();
        if (!address || typeof address === 'string')
          throw new Error('Missing trace fixture address.');
        client = connectHttp2(`http://127.0.0.1:${address.port}`);
        const post = async (path: string, body: unknown, headers: Record<string, string> = {}) => {
          const stream = client!.request({
            ':method': 'POST',
            ':path': path,
            'content-type': 'application/json',
            ...headers,
          });
          const received = once(stream, 'response');
          stream.end(JSON.stringify(body));
          const [responseHeaders] = await received;
          const chunks: Buffer[] = [];
          for await (const chunk of stream) chunks.push(Buffer.from(chunk));
          return { headers: responseHeaders, body: Buffer.concat(chunks).toString() };
        };
        const path = '/api/nanohost/transport/effects/sandbox.delete';
        expect(
          (
            await post('/api/nanohost/transport/session/readiness', {
              physicalEpoch: 'hepoch_019af584-8888-7abc-8123-aaaaaaaaaaaa',
              ...TEST_NANOHOST_PROVIDER_READINESS,
            })
          ).headers[':status']
        ).toBe(204);
        const placement = holdDispatchPlacement(
          nanoHost,
          getNanoHostRuntimeTarget(nanoHost, target.targetId)!
        );
        command.placement = placement;
        importSandboxId = placement.providerAddress;
        expect((await post('/enqueue/turn-private-canary', {})).headers[':status']).toBe(202);
        const carried = await post(path, {});
        expect(carried.headers[':status']).toBe(200);
        expect(JSON.parse(carried.body)).toEqual(command);
        const hostTraceId = 'c'.repeat(32);
        const hostSpanId = 'd'.repeat(16);
        const response = { requestId, sandboxId: command.sandboxId, state: 'deleted' };
        const returned = {
          traceparent: `00-${hostTraceId}-${hostSpanId}-01`,
          tracestate: 'vendor=private-header-canary',
        };
        expect((await post(`${path}/result`, response, returned)).headers[':status']).toBe(204);
        await expect(result).resolves.toEqual({ sandboxId: command.sandboxId, state: 'deleted' });
        // An acknowledged duplicate is delivery replay, not another effect acceptance.
        expect((await post(`${path}/result`, response, returned)).headers[':status']).toBe(204);
        const idle = await post(path, {});
        expect(idle.headers[':status']).toBe(204);
        expect(idle.headers.traceparent).toBeUndefined();
        if (mode === 'disabled') {
          expect(carried.headers.traceparent).toBeUndefined();
          expect(exporter.getFinishedSpans()).toEqual([]);
        } else {
          expect(carried.headers.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
          if (mode === 'enabled') {
            const spans = exporter.getFinishedSpans();
            const origin = spans.find((span) => span.attributes['http.route'] === '/enqueue/:id')!;
            expect(carried.headers.traceparent).toBe(
              `00-${origin.spanContext().traceId}-${origin.spanContext().spanId}-01`
            );
            const acceptance = spans.filter((span) => span.name === 'nanohost.effect.accept');
            expect(acceptance).toHaveLength(1);
            expect(acceptance[0]!.spanContext().traceId).toBe(hostTraceId);
            expect(acceptance[0]!.parentSpanContext?.spanId).toBe(hostSpanId);
            expect(
              JSON.stringify(
                spans.map((span) => ({
                  attributes: span.attributes,
                  events: span.events,
                  status: span.status,
                }))
              )
            ).not.toMatch(/private-(body|header)-canary|turn-private-canary/);
            expect((await post('/import/known-turn', {})).headers[':status']).toBe(202);
            const importedCommand = await post(
              '/api/nanohost/transport/effects/reference.import',
              {}
            );
            expect(importedCommand.headers['content-type']).toBe('application/octet-stream');
            expect(importedCommand.body).toBe(importBody.toString());
            const importOrigin = exporter
              .getFinishedSpans()
              .find((span) => span.attributes['http.route'] === '/import/:id')!;
            expect(importedCommand.headers.traceparent).toBe(
              `00-${importOrigin.spanContext().traceId}-${importOrigin.spanContext().spanId}-01`
            );
            const importResult = {
              requestId: importId,
              byteLength: importBody.length,
              reference: `sandbox://${importSandboxId}/worktree/fixture.txt`,
            };
            expect(
              (
                await post(
                  '/api/nanohost/transport/effects/reference.import/result',
                  importResult,
                  returned
                )
              ).headers[':status']
            ).toBe(204);
            await expect(imported).resolves.toEqual({
              byteLength: importBody.length,
              reference: importResult.reference,
            });
            // Observe the real registrar and dispatcher: a query cannot select bearer routing.
            const classified = vi.spyOn(dispatch, 'route');
            try {
              for (const operation of ['poll', 'result']) {
                const path = `/worker-control/harness/${operation}`;
                classified.mockClear();
                const refused = await post(
                  `${path}?proof=sec2a`,
                  { schemaVersion: 0 },
                  {
                    'x-openkit-integration-binding': 'unknown-sec2a-binding',
                  }
                );
                expect(refused.headers[':status']).toBe(409);
                expect(classified).toHaveBeenCalledExactlyOnceWith(
                  expect.any(Object),
                  expect.objectContaining({
                    path,
                    family: 'worker-control',
                    credentialClass: 'harness',
                  })
                );
              }
              const held = await post(
                '/worker-control/harness/poll?proof=sec2a',
                { schemaVersion: 2, releaseIdentity: TEST_WORKER_RELEASE_IDENTITY },
                { 'x-openkit-integration-binding': 'unknown-sec2a-binding' }
              );
              expect(held.headers[':status']).toBe(503);
            } finally {
              classified.mockRestore();
            }
          }
        }
      } finally {
        client?.destroy();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await shutdownTelemetry();
        log.mockRestore();
        coreDb.sqlite.close();
        rmSync(root, { recursive: true, force: true });
      }
    }
  );

  it('carries bounded delete resource summaries without changing cleanup or receipt identity', async () => {
    const root = mkdtempSync(join(tmpdir(), 'openkit-delete-resources-'));
    const nanoHost = openNanoHostTestOwner();
    const coreDb = openCoreDb(root);
    applyMigrations(coreDb);
    const authority = createNanoHostTransportSessionAuthority();
    const dispatch = createFixtureDispatch({ coreDb, sessionAuthority: authority });
    const target = { deploymentId: 'resources', identityId: 'resources', targetId: 'resources' };
    await allocateDispatchTarget(nanoHost, {
      ...target,
      observedAt: new Date().toISOString(),
    });
    const app = new Hono<{ Variables: AuthVariables }>();
    registerNanoHostSessionSemanticRoutes({
      releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
      app,
      coreDb,
      dispatch,
      nanoHostConfig: target,
      nativeStorage: { state: 'ready', value: nanoHost.storage },
    });
    registerNanoHostSessionEffectRoutes({ app, dispatch });
    const listener = getRequestListener(app.fetch);
    let physicalConnection: object | undefined;
    const server = createHttp2Server((request, response) => {
      if (!physicalConnection) {
        physicalConnection = readNanoHostPhysicalConnectionContext(request)!;
        authority.admit({
          connectionGeneration: 1,
          identityId: target.identityId,
          physicalConnection,
        });
      }
      void listener(request, response);
    });
    let client: ReturnType<typeof connectHttp2> | undefined;
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string')
        throw new Error('Missing resource-summary fixture address.');
      client = connectHttp2(`http://127.0.0.1:${address.port}`);
      const post = async (path: string, body: unknown) => {
        const stream = client!.request({
          ':method': 'POST',
          ':path': path,
          'content-type': 'application/json',
        });
        const received = once(stream, 'response');
        stream.end(JSON.stringify(body));
        const [headers] = await received;
        const chunks: Buffer[] = [];
        for await (const chunk of stream) chunks.push(Buffer.from(chunk));
        return { status: headers[':status'], body: Buffer.concat(chunks).toString() };
      };
      expect(
        await post('/api/nanohost/transport/session/readiness', {
          physicalEpoch: 'hepoch_019af584-8888-7abc-8123-aaaaaaaaaaaa',
          ...TEST_NANOHOST_PROVIDER_READINESS,
        })
      ).toEqual({ status: 204, body: '' });
      const placement = holdDispatchPlacement(
        nanoHost,
        getNanoHostRuntimeTarget(nanoHost, target.targetId)!
      );
      let serial = 0;
      const queue = async (kind: 'sandbox.delete' | 'bridge.close' = 'sandbox.delete') => {
        const requestId = (++serial).toString(16).padStart(64, '0');
        const sandboxId = `sandbox-resources-${serial}`;
        const result = dispatch
          .effect({ kind, requestId, input: { sandboxId, placement } })
          .catch((error: unknown) => error);
        const path = `/api/nanohost/transport/effects/${kind}`;
        const command = await post(path, {});
        expect(command.status).toBe(200);
        expect(JSON.parse(command.body)).toMatchObject({ requestId, sandboxId });
        return { path, requestId, sandboxId, result };
      };

      // Values and limits come from the resource owner, not production constants.
      const summary = {
        memoryPeakBytes: 9007199254740991,
        oomKillCount: 2,
        backendOomKilled: true,
        cpuUsageSeconds: 1.25,
        cpuThrottledSeconds: 0.125,
        pidsPeak: 7,
        exitState: 'dead',
      };
      const complete = await queue();
      const response = {
        requestId: complete.requestId,
        sandboxId: complete.sandboxId,
        state: 'deleted',
        resourceSummary: summary,
        note: 'PRIVATE_IGNORED_ADDITION',
      };
      expect(
        (await post(`${complete.path}/result`, { ...response, sandboxId: 'different-sandbox' }))
          .status
      ).toBe(409);
      expect(await post(`${complete.path}/result`, response)).toEqual({ status: 204, body: '' });
      const completed = await complete.result;
      // Soft comparisons let the independent fallback and receipt assertions run on baseline.
      expect.soft(completed).toEqual({
        sandboxId: complete.sandboxId,
        state: 'deleted',
        resourceSummary: summary,
      });

      // Diagnostic changes, omission and invalidity cannot change the receipt's cleanup identity.
      for (const resourceFields of [
        { resourceSummary: summary },
        { resourceSummary: { backendOomKilled: false, exitState: 'exited' } },
        {},
        { resourceSummary: { memoryPeakBytes: -1 } },
      ]) {
        expect(
          await post(`${complete.path}/result`, {
            requestId: complete.requestId,
            sandboxId: complete.sandboxId,
            state: 'deleted',
            ...resourceFields,
          })
        ).toEqual({ status: 204, body: '' });
      }
      for (const changedCore of [{ state: 'running' }, { sandboxId: 'different-sandbox' }]) {
        expect(
          (await post(`${complete.path}/result`, { ...response, ...changedCore })).status
        ).toBe(409);
      }
      expect(await post(complete.path, {})).toEqual({ status: 204, body: '' });

      const partial = await queue();
      const sparseSummary = { oomKillCount: 0, backendOomKilled: false, cpuUsageSeconds: 0.25 };
      expect(
        await post(`${partial.path}/result`, {
          requestId: partial.requestId,
          sandboxId: partial.sandboxId,
          state: 'deleted',
          resourceSummary: sparseSummary,
        })
      ).toEqual({ status: 204, body: '' });
      expect.soft(await partial.result).toEqual({
        sandboxId: partial.sandboxId,
        state: 'deleted',
        resourceSummary: sparseSummary,
      });

      const unowned = { memoryPeakBytes: 1, log: 'PRIVATE_RESOURCE_TEXT' };
      expect(Buffer.byteLength(JSON.stringify(unowned))).toBeLessThanOrEqual(1024);
      const oversized = { memoryPeakBytes: 1, log: 'PRIVATE_RESOURCE_TEXT'.repeat(64) };
      expect(Buffer.byteLength(JSON.stringify(oversized))).toBeGreaterThan(1024);
      // One invalid field drops the whole summary, including otherwise valid fields.
      for (const resourceFields of [
        {},
        { resourceSummary: null },
        { resourceSummary: { memoryPeakBytes: 9007199254740992, pidsPeak: 1 } },
        { resourceSummary: { oomKillCount: 0.5, backendOomKilled: false } },
        { resourceSummary: { cpuUsageSeconds: -0.5, memoryPeakBytes: 1 } },
        { resourceSummary: { cpuThrottledSeconds: 'PRIVATE_RESOURCE_TEXT', pidsPeak: 1 } },
        { resourceSummary: { exitState: 'oom-killed', oomKillCount: 1 } },
        { resourceSummary: unowned },
        { resourceSummary: oversized },
      ]) {
        const pending = await queue();
        expect(
          await post(`${pending.path}/result`, {
            requestId: pending.requestId,
            sandboxId: pending.sandboxId,
            state: 'deleted',
            ...resourceFields,
          })
        ).toEqual({ status: 204, body: '' });
        expect(await pending.result).toEqual({ sandboxId: pending.sandboxId, state: 'deleted' });
      }
      const bridge = await queue('bridge.close');
      expect(
        await post(`${bridge.path}/result`, {
          requestId: bridge.requestId,
          sandboxId: bridge.sandboxId,
          state: 'closed',
          resourceSummary: summary,
        })
      ).toEqual({ status: 204, body: '' });
      expect(await bridge.result).toEqual({ sandboxId: bridge.sandboxId, state: 'closed' });

      const failed = await queue();
      expect(
        await post(`${failed.path}/result`, {
          requestId: failed.requestId,
          failureCode: 'effect_failed',
          resourceSummary: summary,
        })
      ).toEqual({ status: 204, body: '' });
      expect(await failed.result).toMatchObject({
        message: 'NanoHost effect failed: effect_failed.',
      });
      expect(await post(failed.path, {})).toEqual({ status: 204, body: '' });
      expect(authority.mayCarryWork(physicalConnection!)).toBe(true);
    } finally {
      client?.destroy();
      server.close();
      await once(server, 'close');
      coreDb.sqlite.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('carries strict directory and executable Skill imports over native H2', async () => {
    const root = mkdtempSync(join(tmpdir(), 'openkit-skill-import-h2-'));
    const nanoHost = openNanoHostTestOwner();
    const coreDb = openCoreDb(root);
    applyMigrations(coreDb);
    const authority = createNanoHostTransportSessionAuthority();
    const dispatch = createFixtureDispatch({ coreDb, sessionAuthority: authority });
    const target = {
      deploymentId: 'skill-import',
      identityId: 'skill-import',
      targetId: 'skill-import',
    };
    await allocateDispatchTarget(nanoHost, {
      ...target,
      observedAt: '2026-10-17T00:00:00.000Z',
    });
    const app = new Hono<{ Variables: AuthVariables }>();
    registerNanoHostSessionSemanticRoutes({
      releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
      app,
      coreDb,
      dispatch,
      nanoHostConfig: target,
      nativeStorage: { state: 'ready', value: nanoHost.storage },
    });
    registerNanoHostSessionEffectRoutes({ app, dispatch });
    const listener = getRequestListener(app.fetch);
    let physical: object | undefined;
    const server = createHttp2Server((request, response) => {
      if (!physical) {
        physical = readNanoHostPhysicalConnectionContext(request)!;
        authority.admit({
          identityId: target.identityId,
          connectionGeneration: 1,
          physicalConnection: physical,
        });
      }
      void listener(request, response);
    });
    let client: ReturnType<typeof connectHttp2> | undefined;
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing Skill import address.');
      client = connectHttp2(`http://127.0.0.1:${address.port}`);
      const post = async (path: string, body: unknown) => {
        const stream = client!.request({
          ':method': 'POST',
          ':path': path,
          'content-type': 'application/json',
        });
        const received = once(stream, 'response');
        stream.end(JSON.stringify(body));
        const [headers] = await received;
        const chunks: Buffer[] = [];
        for await (const chunk of stream) chunks.push(Buffer.from(chunk));
        return { headers, body: Buffer.concat(chunks) };
      };
      await post('/api/nanohost/transport/session/readiness', {
        physicalEpoch: 'hepoch_019af584-8888-7abc-8123-aaaaaaaaaaaa',
        ...TEST_NANOHOST_PROVIDER_READINESS,
      });
      const placement = holdDispatchPlacement(
        nanoHost,
        getNanoHostRuntimeTarget(nanoHost, target.targetId)!
      );
      const path = '/api/nanohost/transport/effects/reference.import';
      const common = {
        sandboxId: placement.providerAddress,
        slot: 'worker-supply',
        relativePath: 'as_skill/supply/inputs/repo-guidelines/empty-dir',
      };
      const directory = { ...common, entryKind: 'directory' };
      const body = Buffer.from('#!/bin/sh\nprintf ready\n');
      const file = {
        ...common,
        relativePath: 'as_skill/supply/inputs/repo-guidelines/run.sh',
        entryKind: 'file',
        executable: true,
        body,
        byteLength: body.length,
        sha256: `sha256:${createHash('sha256').update(body).digest('hex')}`,
      };
      for (const invalid of [
        { ...directory, body: Buffer.alloc(0) },
        { ...directory, byteLength: 0 },
        { ...directory, sha256: file.sha256 },
        { ...directory, executable: false },
        { ...directory, slot: 'context' },
        { ...directory, entryKind: 'link' },
        { ...file, entryKind: undefined },
        { ...file, executable: undefined },
        { ...file, executable: 'true' },
        { ...file, slot: 'context' },
        { ...file, mode: 0o700 },
      ]) {
        await expect(
          dispatch.effect({ kind: 'reference.import', requestId: 'e'.repeat(64), input: invalid })
        ).rejects.toThrow(/invalid|unowned|worker-supply/i);
        expect(await dispatch.poll(physical!, 'reference.import')).toBeNull();
      }
      for (const [index, input] of [directory, file].entries()) {
        const requestId = String(index + 1).repeat(64);
        const pending = dispatch.effect({ kind: 'reference.import', requestId, input });
        void pending.catch(() => undefined);
        const carried = await post(path, {});
        expect(carried.headers[':status']).toBe(200);
        expect(carried.headers['x-openkit-entry-kind']).toBe(input.entryKind);
        expect(carried.headers['x-openkit-request-id']).toBe(requestId);
        expect(carried.headers['x-openkit-slot']).toBe(input.slot);
        expect(carried.headers['x-openkit-relative-path']).toBe(input.relativePath);
        expect(carried.headers['content-length']).toBe(index === 0 ? '0' : String(body.length));
        expect(carried.body).toEqual(index === 0 ? Buffer.alloc(0) : body);
        expect(carried.headers['x-openkit-sha256']).toBe(index === 0 ? undefined : file.sha256);
        expect(carried.headers['x-openkit-byte-length']).toBe(
          index === 0 ? undefined : String(body.length)
        );
        expect(carried.headers['x-openkit-executable']).toBe(index === 0 ? undefined : 'true');
        const result = {
          requestId,
          byteLength: index === 0 ? 0 : body.length,
          reference: `sandbox://${input.sandboxId}/${input.slot}/${input.relativePath}`,
        };
        expect((await post(`${path}/result`, result)).headers[':status']).toBe(204);
        const { requestId: _requestId, ...expected } = result;
        await expect(pending).resolves.toEqual(expected);
      }

      // Independent Node producer oracle, on the existing H2 import connection and authority.
      // This closed carriage projection is not a Vault grant, Policy decision or native SDK effect.
      const providerBinding = {
        declarationId: 'provider_wire',
        grantId: testEntityId('grant', 'provider-wire-grant'),
        planId: 'plan_provider_wire',
        receiptId: 'receipt_provider_wire',
        vaultReferenceId: testEntityId('vault', 'provider-wire-reference'),
        materialVersion: 1,
        providerInstanceId: 'logical-provider-wire',
        providerType: 'generic',
        credentialKey: 'API_TOKEN',
        profileId: 'provider_wire_fixture',
        accessShape: {
          id: 'provider_wire_fixture',
          credentialKey: 'API_TOKEN',
          endpoints: [
            { name: 'wire_api', host: 'api.example.test', port: 443, binaries: ['/usr/bin/curl'] },
          ],
        },
        deploymentId: target.deploymentId,
        workspaceId: testEntityId('ws', 'provider-wire-workspace'),
        policyIntent: { additionalFilesystemGrants: [], additionalNetworkEndpoints: [] },
      };
      const providerMaterial = Buffer.from([
        0x70, 0x72, 0x69, 0x76, 0x61, 0x74, 0x65, 0, 0xff, 0x7f,
      ]);
      const providerDigest = `sha256:${createHash('sha256').update(providerMaterial).digest('hex')}`;
      const providerInput = {
        sandboxId: common.sandboxId,
        slot: 'runtime-credential',
        relativePath: 'provider_wire/plan_provider_wire/receipt_provider_wire',
        entryKind: 'file',
        executable: false,
        body: providerMaterial,
        byteLength: providerMaterial.length,
        sha256: providerDigest,
        providerBinding,
      };
      // credentialValue is an unowned raw-value/authority member, even beside an otherwise exact tuple.
      await expect(
        dispatch.effect({
          kind: 'reference.import',
          requestId: 'c'.repeat(64),
          input: {
            ...providerInput,
            providerBinding: { ...providerBinding, credentialValue: 'forbidden-metadata-value' },
          },
        })
      ).rejects.toThrow();
      expect(await dispatch.poll(physical!, 'reference.import')).toBeNull();

      const providerRequestId = 'd'.repeat(64);
      const providerPending = dispatch.effect({
        kind: 'reference.import',
        requestId: providerRequestId,
        input: providerInput,
      });
      void providerPending.catch(() => undefined);
      const providerCarried = await post(path, {});
      expect(providerCarried.headers[':status']).toBe(200);
      expect(providerCarried.headers['content-type']).toBe('application/octet-stream');
      expect(providerCarried.headers['x-openkit-request-id']).toBe(providerRequestId);
      expect(providerCarried.headers['x-openkit-slot']).toBe('runtime-credential');
      expect(providerCarried.headers['x-openkit-entry-kind']).toBe('file');
      expect(providerCarried.headers['x-openkit-executable']).toBe('false');
      expect(providerCarried.headers['x-openkit-relative-path']).toBe(providerInput.relativePath);
      const providerPrefixBytes = Number(
        providerCarried.headers['x-openkit-provider-binding-bytes']
      );
      expect(
        Number.isSafeInteger(providerPrefixBytes) &&
          providerPrefixBytes > 0 &&
          providerPrefixBytes <= 1024 * 1024
      ).toBe(true);
      expect(providerCarried.headers['x-openkit-provider-binding-bytes']).toBe(
        String(providerPrefixBytes)
      );
      expect(providerCarried.headers['content-length']).toBe(
        String(providerPrefixBytes + providerMaterial.length)
      );
      expect(providerCarried.body.length).toBe(providerPrefixBytes + providerMaterial.length);
      const providerPrefix = providerCarried.body.subarray(0, providerPrefixBytes);
      expect(JSON.parse(providerPrefix.toString('utf8'))).toEqual(providerBinding);
      expect(providerPrefix.includes(providerMaterial)).toBe(false);
      const providerRaw = providerCarried.body.subarray(providerPrefixBytes);
      expect(providerRaw.equals(providerMaterial)).toBe(true);
      expect(providerCarried.headers['x-openkit-byte-length']).toBe(
        String(providerMaterial.length)
      );
      expect(providerCarried.headers['x-openkit-sha256']).toBe(providerDigest);
      expect(`sha256:${createHash('sha256').update(providerRaw).digest('hex')}`).toBe(
        providerDigest
      );
      // Settle the original transport operation through the same existing result route; no SDK is invoked.
      const providerResult = {
        requestId: providerRequestId,
        byteLength: providerMaterial.length,
        reference: `sandbox://${providerInput.sandboxId}/${providerInput.slot}/${providerInput.relativePath}`,
      };
      expect((await post(`${path}/result`, providerResult)).headers[':status']).toBe(204);
      await expect(providerPending).resolves.toEqual({
        byteLength: providerResult.byteLength,
        reference: providerResult.reference,
      });
    } finally {
      client?.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      coreDb.sqlite.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('pins Core-produced fixed commands to Host parsing and rejects unknown input before polling', async () => {
    const root = mkdtempSync(join(tmpdir(), 'openkit-command-pin-'));
    const coreDb = openCoreDb(root);
    applyMigrations(coreDb);
    const nanoHost = openNanoHostTestOwner();
    const authority = createNanoHostTransportSessionAuthority();
    const target = {
      deploymentId: 'command-pin',
      identityId: 'command-pin',
      targetId: 'command-pin',
    };
    await allocateDispatchTarget(nanoHost, {
      ...target,
      observedAt: '2026-10-05T00:00:00.000Z',
    });
    let admit!: (value: object) => void;
    const physicalReady = new Promise<object>((resolve) => {
      admit = resolve;
    });
    const server = createHttp2Server((request, response) => {
      admit(readNanoHostPhysicalConnectionContext(request)!);
      response.writeHead(204).end();
    });
    let client: ReturnType<typeof connectHttp2> | undefined;
    // This fixture is captured from the runtime and preparation producers in the factory test.
    const fixtures = JSON.parse(
      readFileSync(
        new URL('../../../nanohost/src/core-effect-command-fixture.json', import.meta.url),
        'utf8'
      ),
      (_key, value) => (value?.type === 'Buffer' ? Buffer.from(value.hex, 'hex') : value)
    ) as Array<{
      producer: string;
      kind: (typeof NANO_HOST_EFFECT_OPERATIONS)[number];
      input: Record<string, unknown>;
      requestId: string;
      command: Record<string, unknown>;
    }>;
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing pin address.');
      client = connectHttp2(`http://127.0.0.1:${address.port}`);
      client
        .request({ ':method': 'POST', ':path': '/' })
        .on('data', () => {})
        .end();
      const physical = await physicalReady;
      authority.admit({
        connectionGeneration: 1,
        identityId: target.identityId,
        physicalConnection: physical,
      });
      expect(new Set(fixtures.map(({ kind }) => kind))).toEqual(
        new Set(NANO_HOST_EFFECT_OPERATIONS)
      );
      const pinnedCreate = fixtures.find((item) => item.kind === 'sandbox.create');
      if (!pinnedCreate) throw new Error('Pinned sandbox.create command is missing.');
      const { sandboxId: _pinnedSandboxId, ...pinnedCreatePayload } = pinnedCreate.input;
      let heldCreate: Awaited<ReturnType<typeof holdDispatchCreate>> | undefined;
      for (const fixture of fixtures) {
        const { kind } = fixture;
        const current = createFixtureDispatch({
          coreDb,
          fileAdmission: new FileStorageAdmission(coreDb.dataRoot, () => 0n),
          sessionAuthority: authority,
        });
        await current.readiness!(
          physical,
          Buffer.from(
            JSON.stringify({
              physicalEpoch: 'hepoch_019af584-8888-7abc-8123-aaaaaaaaaaaa',
              ...TEST_NANOHOST_PROVIDER_READINESS,
            })
          ),
          { ...target, coreDb, nativeStorage: nanoHost.storage }
        );
        if (!heldCreate) {
          const ready = getNanoHostRuntimeTarget(nanoHost, target.targetId);
          if (!ready?.physicalEpoch) throw new Error('Pinned placement fixture has no Epoch.');
          heldCreate = await holdDispatchCreate(nanoHost, coreDb, ready, pinnedCreatePayload, {
            createOperationId: pinnedCreate.requestId,
            label: 'command-pin',
          });
        }
        const held = heldCreate;
        const placement = held.placement;
        const carriedInput =
          kind === 'sandbox.create'
            ? { ...held.input, placement }
            : kind === 'sandbox.delete' || kind === 'bridge.close'
              ? { ...fixture.input, placement }
              : kind === 'bridge.open'
                ? {
                    placement,
                    sandboxBindingRef: fixture.input.sandboxBindingRef,
                    sandboxIntegrationBindingRef: fixture.input.sandboxIntegrationBindingRef,
                  }
                : kind === 'reference.import' || kind === 'file.export'
                  ? { ...fixture.input, sandboxId: placement.providerAddress }
                  : fixture.input;
        const request = {
          kind,
          requestId: fixture.requestId,
          input:
            kind === 'workspace.collect'
              ? { ...fixture.input, futureAuthority: true }
              : carriedInput,
          ...(kind === 'sandbox.create' ? { storageReservation: held.receipt } : {}),
        };
        const expectedCommand =
          kind === 'sandbox.create'
            ? { ...held.input, placement, requestId: fixture.requestId }
            : kind === 'sandbox.delete' || kind === 'bridge.close' || kind === 'bridge.open'
              ? { ...fixture.command, placement }
              : kind === 'reference.import' || kind === 'file.export'
                ? { ...fixture.command, sandboxId: placement.providerAddress }
                : fixture.command;
        if (kind !== 'workspace.collect') {
          const rejection = current
            .effect({
              kind,
              requestId: fixture.requestId,
              input: { ...fixture.input, futureAuthority: true },
            })
            .catch((error: unknown) => error);
          expect(await current.poll(physical, kind)).toBeNull();
          await expect(rejection).resolves.toMatchObject({
            message: expect.stringMatching(/unowned field|storage command is invalid/i),
          });
        }
        if (kind === 'sandbox.create') {
          const validIntent = {
            additionalFilesystemGrants: [{ access: 'read-only', path: '/opt/toolchains' }],
            additionalNetworkEndpoints: [
              {
                binaries: ['/usr/bin/git'],
                host: 'github.com',
                name: 'git_read',
                port: 443,
                rules: [{ method: 'GET', path: '/**/info/refs*' }],
              },
            ],
          };
          for (const invalidIntent of [
            { ...validIntent, futureAuthority: true },
            {
              ...validIntent,
              additionalFilesystemGrants: [
                { ...validIntent.additionalFilesystemGrants[0], futureAuthority: true },
              ],
            },
            {
              ...validIntent,
              additionalNetworkEndpoints: [
                { ...validIntent.additionalNetworkEndpoints[0], futureAuthority: true },
              ],
            },
            {
              ...validIntent,
              additionalNetworkEndpoints: [
                { ...validIntent.additionalNetworkEndpoints[0], enforcement: 'audit' },
              ],
            },
            {
              ...validIntent,
              additionalNetworkEndpoints: [
                {
                  ...validIntent.additionalNetworkEndpoints[0],
                  rules: [{ method: 'GET', path: '/', futureAuthority: true }],
                },
              ],
            },
            {
              ...validIntent,
              additionalNetworkEndpoints: [
                { ...validIntent.additionalNetworkEndpoints[0], protocol: 'unknown' },
              ],
            },
          ]) {
            const rejection = current
              .effect({
                kind,
                requestId: fixture.requestId,
                input: { ...held.input, policyIntent: invalidIntent },
              })
              .catch((error: unknown) => error);
            expect(await current.poll(physical, kind)).toBeNull();
            await expect(rejection).resolves.toMatchObject({
              message: expect.stringMatching(/policy intent/i),
            });
          }
        }
        const outcome = current.effect(request);
        void outcome.catch(() => undefined);
        expect(await current.poll(physical, kind), `${fixture.producer} ${kind}`).toEqual(
          expectedCommand
        );
        if (kind !== 'workspace.collect' && kind !== 'file.export') {
          const storage = fixture.command.storage as Record<string, unknown> | undefined;
          const resultCore: Record<string, unknown> =
            kind === 'bridge.open'
              ? { accepted: true, integrationReady: true, state: 'open' }
              : kind === 'reference.import'
                ? {
                    byteLength:
                      fixture.command.entryKind === 'directory' ? 0 : fixture.command.byteLength,
                    reference: `sandbox://${String(kind === 'reference.import' ? placement.providerAddress : fixture.command.sandboxId)}/${String(fixture.command.slot)}/${String(fixture.command.relativePath)}`,
                  }
                : kind === 'storage.inspect'
                  ? {
                      attachment: null,
                      capacity: { availableBytes: 1, totalBytes: 2 },
                      layoutDigest: null,
                      scopeDigest: null,
                      state: 'missing',
                      storageRef: fixture.command.storageRef,
                      targets: [],
                    }
                  : kind === 'storage.purge'
                    ? { state: 'purged', storageRef: fixture.command.storageRef }
                    : kind === 'image.acquire' || kind === 'image.build' || kind === 'image.inspect'
                      ? {
                          digest: `sha256:${'d'.repeat(64)}`,
                          ...(kind === 'image.inspect'
                            ? { releaseIdentity: TEST_WORKER_RELEASE_IDENTITY }
                            : {}),
                        }
                      : {
                          sandboxId:
                            kind === 'sandbox.create'
                              ? placement.providerAddress
                              : fixture.command.sandboxId,
                          ...(kind === 'sandbox.create'
                            ? { providerNativeId: placement.providerNativeId }
                            : {}),
                          state: kind === 'sandbox.create' ? 'created' : 'deleted',
                          ...(storage
                            ? {
                                storage: {
                                  ...storage,
                                  targets: (storage.targets as Record<string, unknown>[]).map(
                                    (entry) => ({ ...entry, initialized: true })
                                  ),
                                },
                              }
                            : {}),
                        };
          const extended: Record<string, unknown> = {
            ...resultCore,
            requestId: request.requestId,
            note: 'ignored',
          };
          if (extended.storage) {
            const proof = extended.storage as Record<string, unknown>;
            extended.storage = {
              ...proof,
              note: 'ignored',
              targets: (proof.targets as Record<string, unknown>[]).map((entry) => ({
                ...entry,
                note: 'ignored',
              })),
            };
          }
          await current.result(physical, kind, extended);
          await expect(outcome).resolves.toEqual(resultCore);
          if (kind !== 'bridge.open') {
            // Completed-result identity ignores extensions as well as promise delivery.
            await expect(
              current.result(physical, kind, { ...extended, note: 'different ignored value' })
            ).resolves.toBeUndefined();
          }
        }
        if (kind === 'workspace.collect')
          await current.result(
            physical,
            kind,
            request.input.mode === 'baseline'
              ? {
                  requestId: request.requestId,
                  outcome: 'baseline',
                  head: { tree: '1'.repeat(40), manifest: '2'.repeat(40) },
                }
              : { requestId: request.requestId, outcome: 'no_new_head', unstable: false }
          );
      }
      // Exercise the live extension through the same physical-session and handwritten validator owners.
      const live = createFixtureDispatch({
        coreDb,
        fileAdmission: new FileStorageAdmission(coreDb.dataRoot, () => 0n),
        sessionAuthority: authority,
      });
      await live.readiness!(
        physical,
        Buffer.from(
          JSON.stringify({
            physicalEpoch: 'hepoch_019af584-8888-7abc-8123-aaaaaaaaaaaa',
            ...TEST_NANOHOST_PROVIDER_READINESS,
          })
        ),
        {
          ...target,
          coreDb,
          nativeStorage: nanoHost.storage,
        }
      );
      if (!heldCreate) throw new Error('Pinned placement fixture was not held.');
      const liveInput = {
        purpose: 'artifact-submission',
        submissionRequestId: 'submission-1',
        turnId: testEntityId('tu', 'turn-1'),
        agentSessionId: testEntityId('as', 'session-1'),
        packageSnapshotId: 'package-1',
        leaseId: 'lease-1',
        backendSessionId: 'backend-1',
        sandboxId: heldCreate.placement.providerAddress,
        maxByteLength: 17,
        presence: 'optional',
        slot: 'turn-output',
        relativePath: 'answer.txt',
      };
      for (const invalid of [
        { maxByteLength: 0 },
        { maxByteLength: 1_000_000_002 },
        { presence: 'required' },
        { agentSessionId: '' },
        { terminalBarrierProved: true },
        { finalStatusAccepted: true },
        { purpose: 'future' },
      ]) {
        await expect(
          live.effect({
            kind: 'file.export',
            requestId: 'b'.repeat(64),
            input: { ...liveInput, ...invalid },
          })
        ).rejects.toThrow(/invalid|bound/i);
        expect(await live.poll(physical, 'file.export')).toBeNull();
      }
      const largeRequestId = 'e'.repeat(64);
      const large = live.effect({
        kind: 'file.export',
        requestId: largeRequestId,
        input: { ...liveInput, maxByteLength: 1_000_000_001 },
      });
      expect(await live.poll(physical, 'file.export')).toMatchObject({
        maxByteLength: 1_000_000_001,
      });
      await live.result(physical, 'file.export', { requestId: largeRequestId, state: 'absent' });
      await expect(large).resolves.toEqual({ state: 'absent' });
      const refusedId = 'b'.repeat(64);
      const refused = live.effect({ kind: 'file.export', requestId: refusedId, input: liveInput });
      expect(await live.poll(physical, 'file.export')).toEqual({
        ...liveInput,
        requestId: refusedId,
      });
      await expect(
        live.effect({ kind: 'file.export', requestId: 'c'.repeat(64), input: liveInput })
      ).rejects.toMatchObject({ code: 'artifact_capture_busy' });
      for (const invalid of [{ requestId: refusedId, state: 'refused', reasonCode: 'future' }])
        await expect(live.result(physical, 'file.export', invalid)).rejects.toThrow(/invalid/i);
      await live.result(physical, 'file.export', {
        requestId: refusedId,
        state: 'refused',
        reasonCode: 'artifact_file_not_regular',
        note: 'ignored',
      });
      await expect(refused).resolves.toEqual({
        state: 'refused',
        reasonCode: 'artifact_file_not_regular',
      });
      const absentId = 'c'.repeat(64);
      const absent = live.effect({ kind: 'file.export', requestId: absentId, input: liveInput });
      await live.poll(physical, 'file.export');
      await live.result(physical, 'file.export', {
        requestId: absentId,
        state: 'absent',
        note: 'ignored',
      });
      await expect(absent).resolves.toEqual({ state: 'absent' });
      const captureId = 'd'.repeat(64);
      const capture = live.effect({ kind: 'file.export', requestId: captureId, input: liveInput });
      await live.poll(physical, 'file.export');
      const delivery = (bytes: Buffer) =>
        new Request('http://nanohost/file.export/result', {
          method: 'POST',
          body: bytes,
          headers: {
            'content-type': 'application/octet-stream',
            'content-length': String(bytes.length),
            'x-openkit-byte-length': String(bytes.length),
            'x-openkit-request-id': captureId,
            'x-openkit-sha256': `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
            'x-openkit-slot': liveInput.slot,
            'x-openkit-relative-path': liveInput.relativePath,
          },
        });
      await expect(
        live.fileExportResult(physical, delivery(Buffer.alloc(18)))
      ).rejects.toMatchObject({ status: 413 });
      const bytes = Buffer.alloc(17, 10);
      await live.fileExportResult(physical, delivery(bytes));
      const captured = (await capture) as { stagingPath: string; byteLength: number };
      try {
        expect(captured.byteLength).toBe(17);
        expect(readFileSync(captured.stagingPath)).toEqual(bytes);
      } finally {
        rmSync(join(captured.stagingPath, '..'), { recursive: true, force: true });
      }
    } finally {
      client?.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      coreDb.sqlite.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps current-epoch result-only cleanup pending after a live connection completed a poll', async () => {
    const nanoHost = openNanoHostTestOwner();
    const coreDb = openCoreDb(mkdtempSync(join(tmpdir(), 'openkit-live-cleanup-poll-')));
    applyMigrations(coreDb);
    const authority = createNanoHostTransportSessionAuthority();
    const dispatch = createFixtureDispatch({
      coreDb,
      fileAdmission: new FileStorageAdmission(coreDb.dataRoot, () => 0n),
      sessionAuthority: authority,
    });
    const target = { deploymentId: 'live-cleanup', identityId: 'live-cleanup' };
    await allocateDispatchTarget(nanoHost, {
      ...target,
      targetId: target.identityId,
      observedAt: new Date().toISOString(),
    });
    const app = new Hono<{ Variables: AuthVariables }>();
    registerNanoHostSessionSemanticRoutes({
      releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
      app,
      coreDb,
      dispatch,
      nanoHostConfig: target,
      nativeStorage: { state: 'ready', value: nanoHost.storage },
    });
    registerNanoHostSessionEffectRoutes({ app, dispatch });
    const listener = getRequestListener(app.fetch);
    let physicalConnection: object | undefined;
    const server = createHttp2Server((request, response) => {
      if (!physicalConnection) {
        physicalConnection = readNanoHostPhysicalConnectionContext(request)!;
        authority.admit({
          connectionGeneration: 1,
          identityId: target.identityId,
          physicalConnection,
        });
      }
      void listener(request, response);
    });
    let client: ReturnType<typeof connectHttp2> | undefined;
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string')
        throw new Error('Missing live cleanup test address.');
      client = connectHttp2(`http://127.0.0.1:${address.port}`);
      const post = async (path: string, body: unknown) => {
        const stream = client!.request({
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
      const readinessPath = '/api/nanohost/transport/session/readiness';
      const epoch = 'hepoch_019af584-8888-7abc-8123-aaaaaaaaaaaa';
      expect(
        (await post(readinessPath, { physicalEpoch: epoch, ...TEST_NANOHOST_PROVIDER_READINESS }))
          .status
      ).toBe(204);
      expect(
        await post('/api/nanohost/transport/effects/sandbox.create', { note: 'ignored' })
      ).toEqual({
        status: 204,
        body: '',
      });
      const retained = dispatch.expectResultOnly!([
        { kind: 'bridge.close', originPhysicalEpoch: epoch, requestId: 'b'.repeat(64) },
        { kind: 'sandbox.delete', originPhysicalEpoch: epoch, requestId: 'c'.repeat(64) },
      ]);
      let settled = false;
      void retained.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        }
      );
      // Repeated readiness on the same connection must not invent another first poll.
      expect(
        (await post(readinessPath, { physicalEpoch: epoch, ...TEST_NANOHOST_PROVIDER_READINESS }))
          .status
      ).toBe(204);
      expect(await post('/api/nanohost/transport/effects/sandbox.create', {})).toEqual({
        status: 204,
        body: '',
      });
      expect(
        await post('/api/nanohost/transport/effects/bridge.close', { note: 'ignored' })
      ).toEqual({
        status: 204,
        body: '',
      });
      expect(settled).toBe(false);
      expect(authority.mayCarryWork(physicalConnection!)).toBe(true);
      expect(
        await post('/api/nanohost/transport/effects/bridge.close/result', {
          requestId: 'b'.repeat(64),
          state: 'deleted',
        })
      ).toEqual({ status: 204, body: '' });
      await expect(retained).resolves.toEqual({
        kind: 'bridge.close',
        result: { state: 'deleted' },
      });
      expect(authority.mayCarryWork(physicalConnection!)).toBe(true);
    } finally {
      client?.destroy();
      server.close();
      await once(server, 'close');
      coreDb.sqlite.close();
    }
  });

  it.each(['bridge.close', 'sandbox.delete'] as const)(
    'joins only the exact aborted accepted %s slot and retains its original consumer',
    async (kind) => {
      const root = mkdtempSync(join(tmpdir(), 'openkit-aborted-cleanup-join-'));
      const nanoHost = openNanoHostTestOwner();
      const coreDb = openCoreDb(root);
      applyMigrations(coreDb);
      const authority = createNanoHostTransportSessionAuthority();
      const dispatch = createFixtureDispatch({ coreDb, sessionAuthority: authority });
      const target = {
        deploymentId: 'cleanup-join',
        identityId: 'cleanup-join',
        targetId: 'cleanup-join',
      };
      await allocateDispatchTarget(nanoHost, {
        ...target,
        observedAt: new Date().toISOString(),
      });
      const connected = Promise.withResolvers<object>();
      const server = createHttp2Server((request, response) => {
        connected.resolve(readNanoHostPhysicalConnectionContext(request)!);
        response.writeHead(204).end();
      });
      const abort = new AbortController();
      const entered = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      const commit = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      const refusal = new Error('Original receipt consumption rolled back.');
      const deliveries: Promise<void>[] = [];
      let client: ReturnType<typeof connectHttp2> | undefined;
      let original: Promise<unknown> | undefined;
      try {
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const address = server.address();
        if (!address || typeof address === 'string')
          throw new Error('Missing cleanup join address.');
        client = connectHttp2(`http://127.0.0.1:${address.port}`);
        client.request({ ':method': 'POST', ':path': '/' }).end();
        const physical = await connected.promise;
        authority.admit({
          identityId: target.identityId,
          connectionGeneration: 1,
          physicalConnection: physical,
        });
        const epoch = 'hepoch_019af584-8888-7abc-8123-aaaaaaaaaaaa';
        await dispatch.readiness!(
          physical,
          Buffer.from(
            JSON.stringify({ physicalEpoch: epoch, ...TEST_NANOHOST_PROVIDER_READINESS })
          ),
          {
            ...target,
            coreDb,
            nativeStorage: nanoHost.storage,
          }
        );
        const requestId = 'b'.repeat(64);
        const sandboxId = 'retained-cleanup';
        const placement = holdDispatchPlacement(
          nanoHost,
          getNanoHostRuntimeTarget(nanoHost, target.targetId)!
        );
        const body = { sandboxId, state: kind === 'bridge.close' ? 'closed' : 'deleted' };
        const consumer = vi.fn(async (value: unknown) => {
          const index = consumer.mock.calls.length - 1;
          expect(value).toEqual(body);
          if (index > 1) throw new Error('Unexpected extra original consumption.');
          entered[index]!.resolve();
          await commit[index]!.promise;
          if (index === 0) throw refusal;
        });
        const replacementConsumer = vi.fn(async () => {});
        original = dispatch.effect({
          kind,
          requestId,
          input: { sandboxId, placement },
          signal: abort.signal,
          consumeResult: consumer,
        });
        void original.catch(() => undefined);
        await expect(dispatch.poll(physical, kind)).resolves.toEqual({
          sandboxId,
          placement,
          requestId,
        });
        const expectation = {
          kind,
          requestId,
          originPhysicalEpoch: epoch,
          consumeResult: replacementConsumer,
        };
        // DX Physical Receipt Consumption: a live producer cannot be displaced by inspection.
        expect(() => dispatch.expectResultOnly!([expectation])).toThrow(/conflict|pending/i);
        abort.abort();
        await expect(original).rejects.toThrow(
          'NanoHost original effect allowance ended; outcome requires inspection.'
        );
        for (const mismatch of [
          { ...expectation, requestId: 'c'.repeat(64) },
          { ...expectation, originPhysicalEpoch: 'hepoch_019af584-8888-7abc-8123-dddddddddddd' },
        ])
          expect(() => dispatch.expectResultOnly!([mismatch])).toThrow(/conflict|pending|origin/i);

        // DX373: same operation/request/origin joins retained ownership without another contact.
        const retained = dispatch.expectResultOnly!([expectation]);
        void retained.catch(() => undefined);
        let joined = false;
        void retained.then(
          () => {
            joined = true;
          },
          () => {}
        );
        await expect(dispatch.poll(physical, kind)).resolves.toBeNull();
        await expect(
          dispatch.effect({ kind, requestId: 'e'.repeat(64), input: { sandboxId: 'excluded' } })
        ).rejects.toThrow(/pending|enqueued|busy/i);
        const result = { ...body, requestId };
        const refused = dispatch.result(physical, kind, result);
        deliveries.push(refused);
        void refused.catch(() => undefined);
        await Promise.race([
          entered[0]!.promise,
          refused.then(() => {
            throw new Error('Result bypassed original consumer.');
          }),
        ]);
        expect(joined).toBe(false);
        expect(replacementConsumer).not.toHaveBeenCalled();
        commit[0]!.resolve();
        await expect(refused).rejects.toBe(refusal);
        expect(joined).toBe(false);
        await expect(dispatch.poll(physical, kind)).resolves.toBeNull();
        const retried = dispatch.result(physical, kind, result);
        deliveries.push(retried);
        let acknowledged = false;
        void retried.then(
          () => {
            acknowledged = true;
          },
          () => {}
        );
        await Promise.race([
          entered[1]!.promise,
          retried.then(() => {
            throw new Error('Retry bypassed original consumer.');
          }),
        ]);
        // The callback models the owning FULL barrier; Factory proves the actual native commit.
        expect(acknowledged).toBe(false);
        expect(joined).toBe(false);
        expect(consumer).toHaveBeenCalledTimes(2);
        expect(replacementConsumer).not.toHaveBeenCalled();
        commit[1]!.resolve();
        await retried;
        await expect(retained).resolves.toEqual({ kind, result: body });
        expect(acknowledged).toBe(true);
        await expect(original).rejects.toThrow(/allowance ended/);
        await expect(dispatch.result(physical, kind, result)).resolves.toBeUndefined();
        expect(consumer).toHaveBeenCalledTimes(2);
        expect(replacementConsumer).not.toHaveBeenCalled();
        await expect(dispatch.poll(physical, kind)).resolves.toBeNull();
        expect(authority.mayCarryWork(physical)).toBe(true);
      } finally {
        abort.abort();
        for (const gate of commit) gate.resolve();
        await Promise.allSettled(deliveries);
        await original?.catch(() => undefined);
        client?.destroy();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        coreDb.sqlite.close();
        rmSync(root, { recursive: true, force: true });
      }
    }
  );

  it('polls every declared effect route while idle and admits additive baseline results', async () => {
    const nanoHost = openNanoHostTestOwner();
    const coreDb = openCoreDb(mkdtempSync(join(tmpdir(), 'openkit-collection-')));
    applyMigrations(coreDb);
    const authority = createNanoHostTransportSessionAuthority();
    const dispatch = createFixtureDispatch({
      coreDb,
      fileAdmission: new FileStorageAdmission(coreDb.dataRoot, () => 0n),
      sessionAuthority: authority,
    });
    const target = { deploymentId: 'collection', identityId: 'collection' };
    await allocateDispatchTarget(nanoHost, {
      ...target,
      targetId: target.identityId,
      observedAt: new Date().toISOString(),
    });
    const app = new Hono<{ Variables: AuthVariables }>();
    registerNanoHostSessionSemanticRoutes({
      releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
      app,
      coreDb,
      dispatch,
      nanoHostConfig: target,
      nativeStorage: { state: 'ready', value: nanoHost.storage },
    });
    registerNanoHostSessionEffectRoutes({ app, dispatch });
    const listener = getRequestListener(app.fetch);
    let admitted = false;
    let physicalConnection: object;
    const server = createHttp2Server((request, response) => {
      if (!admitted) {
        physicalConnection = readNanoHostPhysicalConnectionContext(request)!;
        authority.admit({
          connectionGeneration: 1,
          identityId: target.identityId,
          physicalConnection: readNanoHostPhysicalConnectionContext(request)!,
        });
        admitted = true;
      }
      void listener(request, response);
    });
    let client: ReturnType<typeof connectHttp2> | undefined;
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string')
        throw new Error('Missing collection test address.');
      client = connectHttp2(`http://127.0.0.1:${address.port}`);
      const post = async (
        path: string,
        body: unknown,
        extraHeaders: Record<string, string> = {}
      ) => {
        const stream = client!.request({
          ':method': 'POST',
          ':path': path,
          'content-type': 'application/json',
          ...extraHeaders,
        });
        const headers = once(stream, 'response');
        stream.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
        const [responseHeaders] = await headers;
        const chunks: Buffer[] = [];
        for await (const chunk of stream) chunks.push(Buffer.from(chunk));
        return { status: responseHeaders[':status'], body: Buffer.concat(chunks).toString() };
      };
      expect(
        (
          await post('/api/nanohost/transport/session/readiness', {
            physicalEpoch: 'hepoch_019af584-8888-7abc-8123-eeeeeeeeeeee',
            ...TEST_NANOHOST_PROVIDER_READINESS,
          })
        ).status
      ).toBe(204);
      for (const operation of NANO_HOST_EFFECT_OPERATIONS) {
        const path = `/api/nanohost/transport/effects/${operation}`;
        expect(await post(path, {}), path).toEqual({ status: 204, body: '' });
      }
      const requestId = 'a'.repeat(64);
      const effect = dispatch.effect({
        kind: 'workspace.collect' as never,
        requestId,
        input: {
          storageRef: 'wst_00000000-0000-75b8-8427-7b4778a52c54',
          scopeDigest: `sha256:${'b'.repeat(64)}`,
          attachmentGeneration: 1,
          sandboxId: 'sandbox-collection',
          workSlot: 'slot-collection',
          collectionId: 'baseline-collection',
          mode: 'baseline',
          acceptedBase: null,
          previousHead: null,
          checkValues: { runtimeEnv: [], loopbackDigests: ['c'.repeat(64), 'd'.repeat(64)] },
        },
      });
      const settled = effect.catch((error: unknown) => error);
      const path = '/api/nanohost/transport/effects/workspace.collect';
      expect((await post(path, {})).status).toBe(200);
      const head = { tree: '1'.repeat(40), manifest: '2'.repeat(40) };
      expect(
        (await post(`${path}/result`, { requestId, outcome: 'baseline', head, future: 'ignored' }))
          .status
      ).toBe(204);
      expect(await settled).toEqual({ outcome: 'baseline', head });
      const captureInput = {
        storageRef: 'wst_00000000-0000-75b8-8427-7b4778a52c54',
        scopeDigest: `sha256:${'b'.repeat(64)}`,
        attachmentGeneration: 1,
        sandboxId: 'sandbox-collection',
        workSlot: 'slot-collection',
        collectionId: 'capture',
        mode: 'capture',
        acceptedBase: head,
        previousHead: head,
        checkValues: {
          runtimeEnv: ['private-value'],
          loopbackDigests: ['c'.repeat(64), 'd'.repeat(64)],
        },
      };
      let serial = 0;
      const queue = async (input: Record<string, unknown> = captureInput) => {
        const id = (++serial).toString(16).padStart(64, '0');
        const result = dispatch
          .effect({ kind: 'workspace.collect' as never, requestId: id, input })
          .catch((error: unknown) => error);
        const command = await post(path, {});
        expect(command.status).toBe(200);
        expect(JSON.parse(command.body).requestId).toBe(id);
        return { id, result };
      };
      const oversized = dispatch
        .effect({
          kind: 'workspace.collect',
          requestId: 'e'.repeat(64),
          input: {
            ...captureInput,
            checkValues: {
              runtimeEnv: Array(128).fill('x'.repeat(65536)),
              loopbackDigests: captureInput.checkValues.loopbackDigests,
            },
          },
        })
        .catch((error: unknown) => error);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect((await post(path, {})).status).toBe(204);
      expect(await oversized).toMatchObject({
        message: 'Workspace collection command is too large.',
      });
      const invalidBaseline = await queue({
        ...captureInput,
        mode: 'baseline',
        acceptedBase: null,
        previousHead: null,
      });
      expect(
        (
          await post(
            `${path}/result`,
            `{"requestId":"${invalidBaseline.id}","outcome":"baseline","head":{"tree":"${head.tree}","tree":"${head.tree}","manifest":"${head.manifest}"}}`
          )
        ).status
      ).not.toBe(204);
      expect(await invalidBaseline.result).toBeInstanceOf(Error);
      const abandoned = await queue();
      const oldDelivery = dispatch.beginWorkspaceCollectionDelivery!(physicalConnection!);
      oldDelivery.abandon();
      expect(await abandoned.result).toBeInstanceOf(Error);
      const independent = await queue();
      oldDelivery.abandon();
      expect(
        (
          await post(`${path}/result`, {
            requestId: independent.id,
            outcome: 'no_new_head',
            unstable: false,
          })
        ).status
      ).toBe(204);
      expect(await independent.result).toEqual({ outcome: 'no_new_head', unstable: false });
      for (const resultBody of [
        { outcome: 'no_new_head', unstable: false },
        { outcome: 'credential_hit' },
        { outcome: 'effect_failed' },
        ...[
          'accepted_base_unknown',
          'previous_head_mismatch',
          'snapshot_unavailable',
          'malformed_manifest',
          'unsafe_path',
          'metadata_unavailable',
          'tree_manifest_disagreement',
          'check_values_unavailable',
          'command_too_large',
          'baseline_unstable',
          'baseline_mismatch',
          'baseline_source_unavailable',
        ].map((cause) => ({ outcome: 'recovery_required', cause })),
      ]) {
        const queued = await queue();
        expect(
          (await post(`${path}/result`, { requestId: queued.id, ...resultBody, future: true }))
            .status
        ).toBe(204);
        expect(await queued.result).toEqual(resultBody);
      }
      const additive = await queue();
      expect(
        (
          await post(
            `${path}/result`,
            `{"requestId":"${additive.id}","outcome":"no_new_head","unstable":false,"future":${'['.repeat(300)}'{safe}'${']'.repeat(300)}}`.replace(
              "'{safe}'",
              '"safe"'
            )
          )
        ).status
      ).toBe(204);
      expect(await additive.result).toEqual({ outcome: 'no_new_head', unstable: false });
      for (const malformed of [
        () => 'null',
        () => '[]',
        () => Buffer.from([0xff]),
        (id: string) =>
          `{"requestId":"${id}","outcome":"no_new_head","unstable":false,"outco\\u006de":"credential_hit"}`,
        (id: string) =>
          `{"requestId":"${id}","outcome":"empty","head":{"tree":"${head.tree}","tree":"${head.tree}","manifest":"${head.manifest}"},"previousHead":${JSON.stringify(head)},"acceptedBase":${JSON.stringify(head)},"unstable":false}`,
        (id: string) =>
          `{"requestId":"${id}","outcome":"no_new_head","unstable":false,"outcome":"credential_hit"}`,
        (id: string) => JSON.stringify({ requestId: id, outcome: 'unknown' }),
        (id: string) =>
          JSON.stringify({ requestId: id, outcome: 'recovery_required', cause: 'unknown' }),
        (_id: string) =>
          JSON.stringify({ requestId: 'f'.repeat(64), outcome: 'no_new_head', unstable: false }),
        (id: string) =>
          JSON.stringify({
            requestId: id,
            outcome: 'no_new_head',
            unstable: false,
            future: 'x'.repeat(512 * 1024),
          }),
      ]) {
        const queued = await queue();
        expect((await post(`${path}/result`, malformed(queued.id))).status).not.toBe(204);
        expect(await queued.result).toBeInstanceOf(Error);
        expect((await post(path, {})).status).toBe(204);
      }
      for (const changedHeaders of [
        { 'x-openkit-request-id': 'f'.repeat(64) },
        { 'x-openkit-head': `${head.tree} ${head.manifest}` },
        { 'x-openkit-head': `${'a'.repeat(64)} ${head.manifest}` },
        { 'x-openkit-previous-head': `${'9'.repeat(40)} ${head.manifest}` },
        { 'x-openkit-accepted-base': `${'9'.repeat(40)} ${head.manifest}` },
        { 'x-openkit-unstable': 'maybe' },
        { 'x-openkit-byte-length': '0' },
        { 'x-openkit-byte-length': String(256 * 1024 * 1024 + 1) },
        { 'x-openkit-sha256': `sha256:${'0'.repeat(64)}` },
      ]) {
        const queued = await queue();
        const bytes = Buffer.from('candidate');
        expect(
          (
            await post(`${path}/result`, bytes, {
              'content-type': 'application/octet-stream',
              'content-length': String(bytes.length),
              'x-openkit-request-id': queued.id,
              'x-openkit-head': `${'3'.repeat(40)} ${'4'.repeat(40)}`,
              'x-openkit-previous-head': `${head.tree} ${head.manifest}`,
              'x-openkit-accepted-base': `${head.tree} ${head.manifest}`,
              'x-openkit-unstable': 'false',
              'x-openkit-byte-length': String(bytes.length),
              'x-openkit-sha256': `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
              ...changedHeaders,
            })
          ).status
        ).not.toBe(204);
        expect(await queued.result).toBeInstanceOf(Error);
        expect((await post(path, {})).status).toBe(204);
      }
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const phased = await queue();
        await vi.advanceTimersByTimeAsync(119000);
        const phasedDelivery = dispatch.beginWorkspaceCollectionDelivery(physicalConnection!);
        await vi.advanceTimersByTimeAsync(2000);
        expect(phasedDelivery.signal?.aborted).toBe(false);
        expect(
          (
            await post(`${path}/result`, {
              requestId: phased.id,
              outcome: 'no_new_head',
              unstable: false,
            })
          ).status
        ).toBe(204);
        expect(await phased.result).toEqual({ outcome: 'no_new_head', unstable: false });
        const lost = await queue();
        let lostSettled = false;
        void lost.result.then(() => {
          lostSettled = true;
        });
        await vi.advanceTimersByTimeAsync(240000);
        expect(lostSettled).toBe(true);
        expect(await lost.result).toBeInstanceOf(Error);
        expect((await post(path, {})).status).toBe(204);
        const absolute = await queue();
        const absoluteDelivery = dispatch.beginWorkspaceCollectionDelivery(physicalConnection!);
        await vi.advanceTimersByTimeAsync(119000);
        dispatch.beginWorkspaceCollectionDelivery(physicalConnection!);
        await vi.advanceTimersByTimeAsync(1000);
        expect(absoluteDelivery.signal?.aborted).toBe(true);
        expect(await absolute.result).toBeInstanceOf(Error);
        const interrupted = await queue();
        dispatch.beginWorkspaceCollectionDelivery(physicalConnection!);
        const cancel = vi.fn();
        let markReading!: () => void;
        const reading = new Promise<void>((resolve) => {
          markReading = resolve;
        });
        let partialController!: ReadableStreamDefaultController<Uint8Array>;
        const partial = new ReadableStream<Uint8Array>({
          start(controller) {
            partialController = controller;
            controller.enqueue(Buffer.from('partial'));
          },
          pull() {
            markReading();
          },
          cancel,
        });
        const delivery = dispatch
          .workspaceCollectResult(
            physicalConnection!,
            new Request('http://local/result', {
              method: 'POST',
              body: partial,
              duplex: 'half',
              headers: {
                'content-type': 'application/octet-stream',
                'content-length': '100',
                'x-openkit-request-id': interrupted.id,
                'x-openkit-head': `${'3'.repeat(40)} ${'4'.repeat(40)}`,
                'x-openkit-previous-head': `${head.tree} ${head.manifest}`,
                'x-openkit-accepted-base': `${head.tree} ${head.manifest}`,
                'x-openkit-unstable': 'false',
                'x-openkit-byte-length': '100',
                'x-openkit-sha256': `sha256:${'a'.repeat(64)}`,
              },
            } as RequestInit)
          )
          .catch((error: unknown) => error);
        // Consumption of the queued partial chunk proves staging has acquired its reader.
        await reading;
        await vi.advanceTimersByTimeAsync(120000);
        expect(await interrupted.result).toBeInstanceOf(Error);
        try {
          expect(cancel).toHaveBeenCalledOnce();
        } finally {
          try {
            partialController.close();
          } catch {}
        }
        expect(await delivery).toBeInstanceOf(Error);
        expect((await post(path, {})).status).toBe(204);
        const retry = await queue();
        expect(retry.id).not.toBe(lost.id);
        expect(
          (
            await post(`${path}/result`, {
              requestId: retry.id,
              outcome: 'no_new_head',
              unstable: false,
            })
          ).status
        ).toBe(204);
        expect(await retry.result).toEqual({ outcome: 'no_new_head', unstable: false });
      } finally {
        vi.useRealTimers();
      }
      const queued = await queue();
      const bytes = Buffer.from('immutable binary candidate');
      const changed = { tree: '3'.repeat(40), manifest: '4'.repeat(40) };
      expect(
        (
          await post(`${path}/result`, bytes, {
            'content-type': 'application/octet-stream',
            'content-length': String(bytes.length),
            'x-openkit-request-id': queued.id,
            'x-openkit-head': `${changed.tree} ${changed.manifest}`,
            'x-openkit-previous-head': `${head.tree} ${head.manifest}`,
            'x-openkit-accepted-base': `${head.tree} ${head.manifest}`,
            'x-openkit-unstable': 'true',
            'x-openkit-byte-length': String(bytes.length),
            'x-openkit-sha256': `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
          })
        ).status
      ).toBe(204);
      const candidate = (await queued.result) as {
        stagingPath: string;
        outcome: string;
        head: unknown;
      };
      expect(candidate.outcome).toBe('candidate');
      expect(candidate.head).toEqual(changed);
      expect(readFileSync(candidate.stagingPath)).toEqual(bytes);
      rmSync(join(candidate.stagingPath, '..'), { force: true, recursive: true });
    } finally {
      client?.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      coreDb.sqlite.close();
    }
  });

  it('keeps prepared-image effects off the wire without a mixed settlement owner', async () => {
    const coreDb = openCoreDb(mkdtempSync(join(tmpdir(), 'openkit-image-settlement-')));
    applyMigrations(coreDb);
    // Retain actual caller provenance before exercising the original storage fault.
    const actor: ExecutionStepControl['actor'] = { kind: 'user', id: ensureLocalUser(coreDb) };
    const store = await createTestServerWorkStore(coreDb);
    const { value: nanoHost } = await openAdmittedTestNanoHost(coreDb);
    const thread = await createTestServerThread(
      store,
      coreDb,
      'Administrative image settlement',
      'conversation'
    );
    const publicationTurn = await store.createServerTurn(
      thread.id,
      'Prepare the authored image.',
      actor
    );
    expect(getLocalUserId(coreDb)).toBe(actor.id);
    expect(
      (await createTestServerWorkStore(coreDb)).getServerTurn(thread.id, publicationTurn.id)
    ).toMatchObject({
      id: publicationTurn.id,
      owner: { kind: 'server' },
      triggerActor: actor,
    });
    const imageExecution = {
      actor,
      workId: publicationTurn.id,
      authorize: () => ({ kind: 'valid' as const, value: undefined }),
    };
    const authority = createNanoHostTransportSessionAuthority();
    const dispatch = createFixtureDispatch({
      coreDb,
      fileAdmission: new FileStorageAdmission(coreDb.dataRoot, () => 0n),
      sessionAuthority: authority,
    });
    const target = {
      coreDb,
      deploymentId: readDataRootLayoutMarker(coreDb.dataRoot).deploymentId,
      nativeStorage: nanoHost,
      identityId: 'host-settlement',
      targetId: 'host-settlement',
    };
    await expect(
      transitionAdmittedNanoHostRuntimeTarget(nanoHost, {
        kind: 'allocate',
        deploymentId: target.deploymentId,
        identityId: target.identityId,
        targetId: target.targetId,
        observedAt: '2026-08-10T00:00:00.000Z',
      })
    ).resolves.toMatchObject({ state: 'ready', value: { connectionGeneration: 1 } });
    let accept!: (connection: object) => void;
    const physicalReady = new Promise<object>((resolve) => {
      accept = resolve;
    });
    const server = createHttp2Server((request, response) => {
      const physical = readNanoHostPhysicalConnectionContext(request);
      if (physical) accept(physical);
      response.writeHead(204).end();
    });
    let client: ReturnType<typeof connectHttp2> | undefined;
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing test address.');
      client = connectHttp2(`http://127.0.0.1:${address.port}`);
      client.request({ ':method': 'POST', ':path': '/' }).end();
      const physical = await physicalReady;
      authority.admit({
        connectionGeneration: 1,
        identityId: target.identityId,
        physicalConnection: physical,
      });
      await expect(dispatch.readiness!(physical, Buffer.from('{}'), target)).rejects.toMatchObject({
        status: 400,
      });
      await dispatch.readiness!(
        physical,
        Buffer.from(
          JSON.stringify({
            physicalEpoch: 'hepoch_019af584-8888-7abc-8123-aaaaaaaaaaaa',
            ...TEST_NANOHOST_PROVIDER_READINESS,
          })
        ),
        target
      );
      const withdrawnPlacement = await holdAdmittedPlacement({
        coreDb,
        nativeStorage: nanoHost,
        deploymentId: target.deploymentId,
        identityId: target.identityId,
        targetId: target.targetId,
        connectionGeneration: 1,
        physicalEpoch: 'hepoch_019af584-8888-7abc-8123-aaaaaaaaaaaa',
        label: 'image-settlement',
      });
      // A failed final authority readback withdraws this exact unaccepted command.
      const readbackEntered = Promise.withResolvers<void>();
      const releaseReadback = Promise.withResolvers<void>();
      const rejectedId = 'd'.repeat(64);
      let readbackCalls = 0;
      const withdrawn = dispatch.effect({
        kind: 'sandbox.delete',
        requestId: rejectedId,
        input: { sandboxId: 'fixture-withdrawn-sandbox', placement: withdrawnPlacement },
        beforeDelivery: async () => {
          readbackCalls += 1;
          readbackEntered.resolve();
          await releaseReadback.promise;
          throw new OriginalEffectAuthorityChangedError('Current effect authority was withdrawn.');
        },
      });
      const withdrawnAssertion = expect(withdrawn).rejects.toThrow(/authority was withdrawn/);
      const refusedPoll = dispatch.poll(physical, 'sandbox.delete');
      // A proved withdrawal retires the unsent command. The poller gets an empty
      // read; the producer above receives the withdrawal.
      const pollAssertion = expect(refusedPoll).resolves.toBeNull();
      await readbackEntered.promise;
      releaseReadback.resolve();
      await pollAssertion;
      await withdrawnAssertion;
      expect(readbackCalls).toBe(1);
      await expect(dispatch.poll(physical, 'sandbox.delete')).resolves.toBeNull();
      expect(authority.mayCarryWork(physical)).toBe(true);
      const requestId = 'e'.repeat(64);
      const imageSettlement = {
        authoredArtifactId: testEntityId('ar', 'artifact_settlement'),
        authoredArtifactVersion: 1,
        authoredContentDigest: `sha256:${'a'.repeat(64)}`,
        inputDigest: `sha256:${'b'.repeat(64)}`,
      };
      const intents = () =>
        coreDb.sqlite
          .prepare(
            "SELECT count(*) FROM control_execution_steps WHERE json_extract(invocation_json, '$.carriage.requestId') = ?"
          )
          .pluck()
          .get(requestId);
      const before = intents();
      await expect(
        dispatch.effect({
          kind: 'image.acquire',
          requestId,
          input: { imageReference: 'openkit:test' },
          imageSettlement,
          imageExecution,
        })
      ).rejects.toMatchObject({ status: 503 });
      expect(() =>
        dispatch.expectResultOnly!([{ kind: 'image.acquire', imageSettlement, requestId }])
      ).toThrow(expect.objectContaining({ status: 503 }));
      await expect(dispatch.poll(physical, 'image.acquire')).resolves.toBeNull();
      expect(intents()).toBe(before);
      expect(authority.mayCarryWork(physical)).toBe(true);
      await expect(
        dispatch.readiness!(
          physical,
          Buffer.from(
            JSON.stringify({
              physicalEpoch: 'hepoch_019af584-8888-7abc-8123-bbbbbbbbbbbb',
              ...TEST_NANOHOST_PROVIDER_READINESS,
            })
          ),
          target
        )
      ).rejects.toMatchObject({ status: 409 });
    } finally {
      client?.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await shutdownTestStoreWorker();
      coreDb.sqlite.close();
    }
  });

  it('rejects caller-created connection identities before route or effect dispatch', async () => {
    const authority = createNanoHostTransportSessionAuthority();
    const retiredHandle = authority.admit({
      connectionGeneration: 1,
      identityId: 'nanohost-dispatch',
      predecessorGeneration: null,
    });
    const routeHandler = vi.fn(async () => ({ status: 200 }));
    const effectHandler = vi.fn(async () => ({
      evidence: { resultingImageDigest: 'sha256:image' },
      status: 'succeeded',
    }));
    const dispatch = createFixtureDispatch({
      effectHandler,
      routeHandler,
      sessionAuthority: authority,
    });
    const readiness = dispatch as unknown as {
      readiness(physicalConnection: object, body: Uint8Array): Promise<void>;
    };

    await expect(
      readiness.readiness(
        retiredHandle,
        new TextEncoder().encode(
          JSON.stringify({ physicalEpoch: 'hepoch_019af584-8888-7abc-8123-aaaaaaaaaaaa' })
        )
      )
    ).rejects.toThrow(/native|connection|authoritative|fenc/i);

    await expect(
      dispatch.route(retiredHandle as never, {
        body: new Uint8Array(),
        credentialClass: 'worker-control',
        family: 'worker-control',
        path: '/worker-control/heartbeat',
      })
    ).rejects.toThrow(/connection|authoritative|fenc/i);

    await expect(
      dispatch.effect(retiredHandle as never, {
        input: { imageReference: 'openkit:test' },
        kind: 'image.acquire',
        requestId: 'caller-created-effect',
      })
    ).rejects.toThrow(/connection|authoritative|fenc/i);
    expect(routeHandler).not.toHaveBeenCalled();
    expect(effectHandler).not.toHaveBeenCalled();
  });

  it.each(
    (['success', 'effect_failed'] as const).flatMap((outcome) =>
      (
        [
          'acknowledgement',
          'consumer rejection',
          'physical replacement',
          'pending replacement',
        ] as const
      ).map((boundary) => ({ outcome, boundary }))
    )
  )('guards $outcome consumption across $boundary', async ({ outcome, boundary }) => {
    const root = mkdtempSync(join(tmpdir(), 'openkit-result-continuation-'));
    const nanoHost = openNanoHostTestOwner();
    const coreDb = openCoreDb(root);
    applyMigrations(coreDb);
    const authority = createNanoHostTransportSessionAuthority();
    const dispatch = createFixtureDispatch({ coreDb, sessionAuthority: authority });
    const target = {
      coreDb,
      nativeStorage: nanoHost.storage,
      deploymentId: 'continuation',
      identityId: 'continuation',
      targetId: 'continuation',
    };
    const epoch = 'hepoch_019af584-8888-7abc-8123-aaaaaaaaaaaa';
    let acceptConnection: ((connection: object) => void) | undefined;
    const server = createHttp2Server((request, response) => {
      const connection = readNanoHostPhysicalConnectionContext(request);
      if (connection) acceptConnection?.(connection);
      response.writeHead(204).end();
    });
    const clients: ReturnType<typeof connectHttp2>[] = [];
    const entered = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const release = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const deliveries: Promise<void>[] = [];
    const callers: Promise<unknown>[] = [];
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string')
        throw new Error('Continuation fixture did not expose an address.');
      const connect = async (generation: number) => {
        await allocateDispatchTarget(nanoHost, {
          ...target,
          observedAt: new Date().toISOString(),
        });
        const connected = Promise.withResolvers<object>();
        acceptConnection = connected.resolve;
        const client = connectHttp2(`http://127.0.0.1:${address.port}`);
        clients.push(client);
        await once(client, 'connect');
        client.request({ ':method': 'POST', ':path': '/' }).end();
        const physical = await connected.promise;
        authority.admit({
          connectionGeneration: generation,
          identityId: target.identityId,
          physicalConnection: physical,
        });
        if (generation > 1) authority.fencePredecessor(target.identityId, generation - 1);
        await dispatch.readiness!(
          physical,
          Buffer.from(
            JSON.stringify({ physicalEpoch: epoch, ...TEST_NANOHOST_PROVIDER_READINESS })
          ),
          target
        );
        return physical;
      };
      const physical = await connect(1);
      const placement = holdDispatchPlacement(
        nanoHost,
        getNanoHostRuntimeTarget(nanoHost, target.targetId)!
      );
      const requestId = 'b'.repeat(64);
      const sandboxId = 'continuation-sandbox';
      const body =
        outcome === 'effect_failed'
          ? { failureCode: 'effect_failed' }
          : { sandboxId, state: 'deleted' };
      const result = { ...body, requestId };
      const consumerError = new Error('Exact consumer acknowledgement refused.');
      let consumerCalls = 0;
      let callerSettled = false;
      let resultSettled = false;
      // This is an L1 continuation control, not a substitute for a native journal consumer.
      const original = dispatch.effect({
        kind: 'sandbox.delete',
        requestId,
        input: { sandboxId, placement },
        consumeResult: async (value) => {
          const index = consumerCalls++;
          expect(value).toEqual(body);
          if (index > 1) throw new Error('Unexpected third original receipt consumption.');
          entered[index]!.resolve();
          await release[index]!.promise;
          if (boundary === 'consumer rejection' && index === 0) throw consumerError;
        },
      });
      callers.push(original);
      void original.then(
        () => {
          callerSettled = true;
        },
        () => {
          callerSettled = true;
        }
      );
      await expect(dispatch.poll(physical, 'sandbox.delete')).resolves.toEqual({
        sandboxId,
        placement,
        requestId,
      });
      const delivery = dispatch.result(physical, 'sandbox.delete', result);
      deliveries.push(delivery);
      void delivery.then(
        () => {
          resultSettled = true;
        },
        () => {
          resultSettled = true;
        }
      );
      await Promise.race([
        entered[0]!.promise,
        delivery.then(() => {
          throw new Error('Result bypassed its consumer.');
        }),
      ]);
      expect(callerSettled).toBe(false);
      expect(resultSettled).toBe(false);
      await expect(dispatch.poll(physical, 'sandbox.delete')).resolves.toBeNull();
      await expect(
        dispatch.effect({
          kind: 'sandbox.delete',
          requestId: 'c'.repeat(64),
          input: { sandboxId: 'excluded-replacement' },
        })
      ).rejects.toThrow(/pending|enqueued|busy/i);
      expect(callerSettled).toBe(false);
      expect(resultSettled).toBe(false);

      if (boundary === 'physical replacement') {
        const successor = await connect(2);
        expect(authority.mayCarryWork(physical)).toBe(false);
        expect(authority.mayCarryWork(successor)).toBe(true);
        release[0]!.resolve();
        await expect(delivery).rejects.toThrow(/authoritative|connection|fenc/i);
        expect(callerSettled).toBe(false);
        // Unknown physical work still excludes a new producer after the old ACK is refused.
        await expect(
          dispatch.effect({
            kind: 'sandbox.delete',
            requestId: 'c'.repeat(64),
            input: { sandboxId: 'excluded-successor' },
          })
        ).rejects.toThrow(/pending|enqueued|busy/i);
        await expect(dispatch.poll(successor, 'sandbox.delete')).rejects.toThrow(/unknown|fenc/i);
        await expect(original).rejects.toThrow(/unknown|fenc/i);
        return;
      }

      let lateDelivery: Promise<void> | undefined;
      if (boundary === 'pending replacement') {
        // Hold both exact deliveries at consumption, then let only the first retire the original.
        lateDelivery = dispatch.result(physical, 'sandbox.delete', result);
        deliveries.push(lateDelivery);
        await entered[1]!.promise;
      }
      release[0]!.resolve();
      if (boundary === 'consumer rejection') {
        await expect(delivery).rejects.toBe(consumerError);
        expect(callerSettled).toBe(false);
        await expect(dispatch.poll(physical, 'sandbox.delete')).resolves.toBeNull();
        await expect(
          dispatch.effect({
            kind: 'sandbox.delete',
            requestId: 'c'.repeat(64),
            input: { sandboxId: 'excluded-after-refusal' },
          })
        ).rejects.toThrow(/pending|enqueued|busy/i);
        // Reconcile the same admitted receipt; no original command is dispatched again.
        const reconciliation = dispatch.result(physical, 'sandbox.delete', result);
        deliveries.push(reconciliation);
        await entered[1]!.promise;
        expect(callerSettled).toBe(false);
        release[1]!.resolve();
        await reconciliation;
      } else {
        await delivery;
      }
      if (outcome === 'effect_failed')
        await expect(original).rejects.toMatchObject({ status: 500 });
      else await expect(original).resolves.toEqual(body);
      expect(callerSettled).toBe(true);
      expect(authority.mayCarryWork(physical)).toBe(true);

      if (lateDelivery) {
        let replacementSettled = false;
        const replacementId = 'c'.repeat(64);
        const replacementSandbox = 'replacement-sandbox';
        const replacement = dispatch.effect({
          kind: 'sandbox.delete',
          requestId: replacementId,
          input: { sandboxId: replacementSandbox, placement },
        });
        callers.push(replacement);
        void replacement.then(
          () => {
            replacementSettled = true;
          },
          () => {
            replacementSettled = true;
          }
        );
        release[1]!.resolve();
        await expect(lateDelivery).rejects.toMatchObject({ status: 409 });
        expect(replacementSettled).toBe(false);
        await expect(dispatch.poll(physical, 'sandbox.delete')).resolves.toEqual({
          sandboxId: replacementSandbox,
          placement,
          requestId: replacementId,
        });
        await dispatch.result(physical, 'sandbox.delete', {
          requestId: replacementId,
          sandboxId: replacementSandbox,
          state: 'deleted',
        });
        await expect(replacement).resolves.toEqual({
          sandboxId: replacementSandbox,
          state: 'deleted',
        });
      } else {
        const callsBeforeReplay = consumerCalls;
        if (outcome === 'effect_failed')
          await expect(dispatch.result(physical, 'sandbox.delete', result)).rejects.toMatchObject({
            status: 409,
          });
        else
          await expect(
            dispatch.result(physical, 'sandbox.delete', result)
          ).resolves.toBeUndefined();
        expect(consumerCalls).toBe(callsBeforeReplay);
      }
      await expect(dispatch.poll(physical, 'sandbox.delete')).resolves.toBeNull();
    } finally {
      for (const gate of release) gate.resolve();
      await Promise.allSettled(deliveries);
      for (const client of clients) client.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      // Observe callers already settled by the tested owner, without awaiting retained unknown work.
      for (const caller of callers) void caller.catch(() => undefined);
      coreDb.sqlite.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('settles exact ordinary and import typed failures and preserves successor result fences', async () => {
    const authority = createNanoHostTransportSessionAuthority();
    const dispatch = createFixtureDispatch({ sessionAuthority: authority });
    const coreDb = openCoreDb(mkdtempSync(join(tmpdir(), 'openkit-typed-effect-failure-')));
    applyMigrations(coreDb);
    const nanoHost = openNanoHostTestOwner();
    const target = {
      coreDb,
      nativeStorage: nanoHost.storage,
      deploymentId: 'deployment-typed-failure',
      identityId: 'nanohost-typed-failure',
      targetId: 'nanohost-typed-failure',
    };
    await allocateDispatchTarget(nanoHost, {
      ...target,
      observedAt: '2026-08-10T00:00:00.000Z',
    });

    let acceptConnection: ((physicalConnection: object) => void) | undefined;
    const server = createHttp2Server((request, response) => {
      const physicalConnection = readNanoHostPhysicalConnectionContext(request);
      if (physicalConnection) {
        acceptConnection?.(physicalConnection);
      }
      response.writeHead(204).end();
    });
    let firstClient: ReturnType<typeof connectHttp2> | undefined;
    let successorClient: ReturnType<typeof connectHttp2> | undefined;
    let thirdClient: ReturnType<typeof connectHttp2> | undefined;
    let fourthClient: ReturnType<typeof connectHttp2> | undefined;

    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') {
        throw new Error('Typed-failure test server did not expose an address.');
      }
      const origin = `http://127.0.0.1:${address.port}`;

      const firstPhysicalPromise = new Promise<object>((resolve) => {
        acceptConnection = resolve;
      });
      firstClient = connectHttp2(origin);
      await once(firstClient, 'connect');
      firstClient.request({ ':method': 'POST', ':path': '/' }).end();
      const firstPhysical = await firstPhysicalPromise;
      expect(
        authority.admit({
          connectionGeneration: 1,
          identityId: target.identityId,
          physicalConnection: firstPhysical,
        }).role
      ).toBe('authoritative');
      await dispatch.readiness?.(
        firstPhysical,
        new TextEncoder().encode(
          JSON.stringify({
            physicalEpoch: 'hepoch_019af584-8888-7abc-8123-aaaaaaaaaaaa',
            ...TEST_NANOHOST_PROVIDER_READINESS,
          })
        ),
        target
      );

      const requestId = 'a'.repeat(64);
      const pending = dispatch.effect({
        input: { imageReference: 'openkit/worker:test' },
        kind: 'image.acquire',
        requestId,
      });
      const rejected = expect(pending).rejects.toThrow(/effect_failed|effect failed/i);
      await expect(dispatch.poll(firstPhysical, 'image.acquire')).resolves.toMatchObject({
        imageReference: 'openkit/worker:test',
        requestId,
      });
      await expect(
        dispatch.result(firstPhysical, 'image.acquire', {
          failureCode: 'effect_failed',
          requestId,
          note: 'ignored',
        })
      ).resolves.toBeUndefined();
      await rejected;

      await allocateDispatchTarget(nanoHost, {
        ...target,
        observedAt: '2026-08-10T00:00:01.000Z',
      });
      const successorPhysicalPromise = new Promise<object>((resolve) => {
        acceptConnection = resolve;
      });
      successorClient = connectHttp2(origin);
      await once(successorClient, 'connect');
      successorClient.request({ ':method': 'POST', ':path': '/' }).end();
      const successorPhysical = await successorPhysicalPromise;
      expect(
        authority.admit({
          connectionGeneration: 2,
          identityId: target.identityId,
          physicalConnection: successorPhysical,
        }).role
      ).toBe('candidate');
      await expect(
        dispatch.result(successorPhysical, 'image.acquire', {
          failureCode: 'effect_failed',
          requestId,
        })
      ).rejects.toThrow(/authoritative|connection|candidate/i);
      authority.fencePredecessor(target.identityId, 1);
      await dispatch.readiness?.(
        successorPhysical,
        new TextEncoder().encode(
          JSON.stringify({
            physicalEpoch: 'hepoch_019af584-8888-7abc-8123-aaaaaaaaaaaa',
            ...TEST_NANOHOST_PROVIDER_READINESS,
          })
        ),
        target
      );
      await expect(
        dispatch.result(successorPhysical, 'image.acquire', {
          failureCode: 'effect_failed',
          requestId,
        })
      ).resolves.toBeUndefined();
      // The fenced predecessor cannot replay the settled result after the successor is admitted.
      await expect(
        dispatch.result(firstPhysical, 'image.acquire', {
          failureCode: 'effect_failed',
          requestId,
        })
      ).rejects.toThrow(/authoritative session|not authoritative|fenced|superseded/i);
      await expect(
        dispatch.result(successorPhysical, 'image.acquire', {
          failureCode: 'effect_failed',
          requestId,
        })
      ).rejects.toThrow(/duplicate|retry|settled|pending/i);

      for (const conflicting of [
        { failureCode: 'effect_failed', requestId: 'b'.repeat(64) },
        { failureCode: 'other', requestId },
      ]) {
        await expect(
          dispatch.result(successorPhysical, 'image.acquire', conflicting)
        ).rejects.toThrow();
      }
      await expect(
        dispatch.result(successorPhysical, 'image.build', {
          failureCode: 'effect_failed',
          requestId,
        })
      ).rejects.toThrow(/operation|pending|match/i);

      const dockerfile = 'é'.repeat(965_971);
      const dockerfileDigest = `sha256:${createHash('sha256').update(dockerfile).digest('hex')}`;
      const buildRequestId = 'f'.repeat(64);
      const buildPromise = dispatch.effect({
        input: {
          arguments: { NODE_VERSION: '24.16.0' },
          argumentsDigest: `sha256:${'1'.repeat(64)}`,
          contextDigest: 'sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
          contextRef: 'build-context://empty/v1',
          dockerfile,
          dockerfileDigest,
          egress: [{ host: 'registry.npmjs.org', port: 443 }],
          layerLimit: 128,
          outputLimitBytes: 21_474_836_480,
          timeLimitSeconds: 1800,
        },
        kind: 'image.build',
        requestId: buildRequestId,
      });
      const buildMetadata = await dispatch.poll(successorPhysical, 'image.build');
      expect(Buffer.byteLength(dockerfile)).toBe(1_931_942);
      expect(buildMetadata).toMatchObject({
        dockerfileByteLength: 1_931_942,
        dockerfileDigest,
        requestId: buildRequestId,
      });
      expect(buildMetadata).not.toHaveProperty('dockerfile');
      expect(Buffer.byteLength(JSON.stringify(buildMetadata))).toBeLessThanOrEqual(512 * 1024);
      await dispatch.result(successorPhysical, 'image.build', {
        digest: `sha256:${'f'.repeat(64)}`,
        requestId: buildRequestId,
      });
      await expect(buildPromise).resolves.toEqual({ digest: `sha256:${'f'.repeat(64)}` });

      const bridgePlacement = holdDispatchPlacement(
        nanoHost,
        getNanoHostRuntimeTarget(nanoHost, target.targetId)!
      );
      const bridgeRequestId = 'c'.repeat(64);
      const bridgePromise = dispatch.effect({
        input: {
          placement: bridgePlacement,
          sandboxBindingRef: 'sandbox-binding-special',
          sandboxIntegrationBindingRef: 'harness-binding-special',
        },
        kind: 'bridge.open',
        requestId: bridgeRequestId,
      });
      await expect(dispatch.poll(successorPhysical, 'bridge.open')).resolves.toEqual({
        placement: bridgePlacement,
        sandboxBindingRef: 'sandbox-binding-special',
        sandboxIntegrationBindingRef: 'harness-binding-special',
        requestId: bridgeRequestId,
      });
      await expect(
        dispatch.result(successorPhysical, 'bridge.open', {
          accepted: true,
          integrationReady: true,
          requestId: bridgeRequestId,
          state: 'open',
        })
      ).resolves.toBeUndefined();
      await expect(bridgePromise).resolves.toEqual({
        accepted: true,
        integrationReady: true,
        state: 'open',
      });

      const pollOrder = [
        'sandbox.create',
        'sandbox.delete',
        'bridge.open',
        'bridge.close',
        'image.acquire',
        'image.build',
        'image.inspect',
        'storage.inspect',
        'storage.purge',
        'file.export',
        'reference.import',
        'workspace.collect',
      ] as const;
      expect(NANO_HOST_EFFECT_OPERATIONS).toEqual(pollOrder);

      const ephemeralRequests = [
        {
          input: { imageDigest: `sha256:${'a'.repeat(64)}` },
          kind: 'image.inspect' as const,
          requestId: '1'.repeat(64),
        },
        {
          input: {
            attachmentGeneration: 1,
            storageRef: 'wst_00000000-0000-7961-a0ab-d2116f02fc2d',
          },
          kind: 'storage.inspect' as const,
          requestId: '2'.repeat(64),
        },
        {
          input: {
            attachmentGeneration: 1,
            storageRef: 'wst_00000000-0000-7408-95ec-23aa22e91333',
          },
          kind: 'storage.purge' as const,
          requestId: '3'.repeat(64),
        },
      ];
      const ephemeralOutcomes = ephemeralRequests.map((request) =>
        dispatch.effect(request).then(
          () => null,
          (error: unknown) => error
        )
      );
      for (const request of ephemeralRequests) {
        await expect(dispatch.poll(successorPhysical, request.kind)).resolves.toMatchObject({
          requestId: request.requestId,
        });
      }

      await allocateDispatchTarget(nanoHost, {
        ...target,
        observedAt: '2026-08-10T00:00:02.000Z',
      });
      const thirdPhysicalPromise = new Promise<object>((resolve) => {
        acceptConnection = resolve;
      });
      thirdClient = connectHttp2(origin);
      await once(thirdClient, 'connect');
      thirdClient.request({ ':method': 'POST', ':path': '/' }).end();
      const thirdPhysical = await thirdPhysicalPromise;
      expect(
        authority.admit({
          connectionGeneration: 3,
          identityId: target.identityId,
          physicalConnection: thirdPhysical,
        }).role
      ).toBe('candidate');
      authority.fencePredecessor(target.identityId, 2);
      await dispatch.readiness?.(
        thirdPhysical,
        new TextEncoder().encode(
          JSON.stringify({
            physicalEpoch: 'hepoch_019af584-8888-7abc-8123-aaaaaaaaaaaa',
            ...TEST_NANOHOST_PROVIDER_READINESS,
          })
        ),
        target
      );

      for (const request of ephemeralRequests) {
        await expect(dispatch.poll(thirdPhysical, request.kind)).resolves.toBeNull();
      }
      for (const outcome of ephemeralOutcomes) {
        const error = await outcome;
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toMatch(/unknown|connection replacement/i);
      }
      expect(authority.mayCarryWork(thirdPhysical)).toBe(true);

      const freshInspectRequestId = '4'.repeat(64);
      const freshInspect = dispatch.effect({
        input: { imageDigest: `sha256:${'a'.repeat(64)}` },
        kind: 'image.inspect',
        requestId: freshInspectRequestId,
      });
      await expect(dispatch.poll(thirdPhysical, 'image.inspect')).resolves.toMatchObject({
        requestId: freshInspectRequestId,
      });
      await dispatch.result(thirdPhysical, 'image.inspect', {
        digest: `sha256:${'a'.repeat(64)}`,
        requestId: freshInspectRequestId,
      });
      await expect(freshInspect).resolves.toEqual({
        digest: `sha256:${'a'.repeat(64)}`,
        releaseIdentity: null,
      });

      const filePlacement = holdDispatchPlacement(
        nanoHost,
        getNanoHostRuntimeTarget(nanoHost, target.targetId)!
      );
      const specialRequests = [
        {
          input: {
            body: new Uint8Array(),
            entryKind: 'file',
            executable: false,
            byteLength: 0,
            relativePath: 'package.json',
            sandboxId: filePlacement.providerAddress,
            sha256: `sha256:${'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'}`,
            slot: 'package-config',
          },
          kind: 'reference.import' as const,
          requestId: 'd'.repeat(64),
        },
        {
          input: {
            maxByteLength: 268435456,
            presence: 'required',
            relativePath: 'transcript.jsonl',
            sandboxId: filePlacement.providerAddress,
            slot: 'outputs',
          },
          kind: 'file.export' as const,
          requestId: 'e'.repeat(64),
        },
      ];
      for (const request of specialRequests) {
        const pending = dispatch.effect(request);
        void pending.catch(() => undefined);
        await dispatch.poll(thirdPhysical, request.kind);
        const failure = { failureCode: 'effect_failed', requestId: request.requestId };
        if (request.kind === 'reference.import') {
          const rejected = expect(pending).rejects.toThrow(/effect_failed/);
          await expect(
            dispatch.result(thirdPhysical, request.kind, failure)
          ).resolves.toBeUndefined();
          await rejected;
          expect(authority.mayCarryWork(thirdPhysical)).toBe(true);
          await expect(dispatch.poll(thirdPhysical, request.kind)).resolves.toBeNull();
          const freshId = '6'.repeat(64);
          const fresh = dispatch.effect({ ...request, requestId: freshId });
          await expect(dispatch.poll(thirdPhysical, request.kind)).resolves.toMatchObject({
            requestId: freshId,
          });
          const result = {
            byteLength: 0,
            reference: `sandbox://${filePlacement.providerAddress}/package-config/package.json`,
          };
          await dispatch.result(thirdPhysical, request.kind, { ...result, requestId: freshId });
          await expect(fresh).resolves.toEqual(result);
        } else {
          await expect(dispatch.result(thirdPhysical, request.kind, failure)).rejects.toThrow(
            /special|sensitive|raw|failure|result/i
          );
        }
      }

      expect(() =>
        dispatch.expectResultOnly!([
          {
            kind: 'bridge.close',
            originPhysicalEpoch: 'pre-witness',
            requestId: '5'.repeat(64),
          },
          {
            kind: 'sandbox.delete',
            originPhysicalEpoch: 'hepoch_019af584-8888-7abc-8123-aaaaaaaaaaaa',
            requestId: '6'.repeat(64),
          },
        ])
      ).toThrow(/one image group|one cleanup origin group/i);

      const replacedCleanupOutcome = dispatch.expectResultOnly!([
        {
          kind: 'bridge.close',
          originPhysicalEpoch: 'pre-witness',
          requestId: '7'.repeat(64),
        },
        {
          kind: 'sandbox.delete',
          originPhysicalEpoch: 'pre-witness',
          requestId: '8'.repeat(64),
        },
      ]).catch((error: unknown) => error);
      await expect(dispatch.poll(thirdPhysical, 'sandbox.create')).resolves.toBeNull();
      const replacedCleanupError = await replacedCleanupOutcome;
      expect(replacedCleanupError).toBeInstanceOf(Error);
      expect((replacedCleanupError as Error).message).toMatch(/physical Epoch/i);
      expect(authority.mayCarryWork(thirdPhysical)).toBe(true);

      const unknownRequestId = '9'.repeat(64);
      const unknownOutcome = dispatch.expectResultOnly!([
        {
          kind: 'sandbox.delete',
          originPhysicalEpoch: 'hepoch_019af584-8888-7abc-8123-aaaaaaaaaaaa',
          requestId: unknownRequestId,
        },
      ]).then(
        () => null,
        (error: unknown) => error
      );
      await allocateDispatchTarget(nanoHost, {
        ...target,
        observedAt: '2026-08-10T00:00:03.000Z',
      });
      const fourthPhysicalPromise = new Promise<object>((resolve) => {
        acceptConnection = resolve;
      });
      fourthClient = connectHttp2(origin);
      await once(fourthClient, 'connect');
      fourthClient.request({ ':method': 'POST', ':path': '/' }).end();
      const fourthPhysical = await fourthPhysicalPromise;
      expect(
        authority.admit({
          connectionGeneration: 4,
          identityId: target.identityId,
          physicalConnection: fourthPhysical,
        }).role
      ).toBe('candidate');
      authority.fencePredecessor(target.identityId, 3);
      await dispatch.readiness?.(
        fourthPhysical,
        new TextEncoder().encode(
          JSON.stringify({
            physicalEpoch: 'hepoch_019af584-8888-7abc-8123-aaaaaaaaaaaa',
            ...TEST_NANOHOST_PROVIDER_READINESS,
          })
        ),
        target
      );

      await expect(dispatch.poll(fourthPhysical, pollOrder[0])).rejects.toThrow(/unknown|fenc/i);
      const unknownError = await unknownOutcome;
      expect(unknownError).toBeInstanceOf(Error);
      expect((unknownError as Error).message).toMatch(/unknown/i);
      expect(authority.mayCarryWork(fourthPhysical)).toBe(false);
      await expect(dispatch.poll(fourthPhysical, pollOrder[1])).rejects.toThrow(
        /authoritative|fenc|readiness changed/i
      );
    } finally {
      firstClient?.destroy();
      successorClient?.destroy();
      thirdClient?.destroy();
      fourthClient?.destroy();
      server.close();
      await once(server, 'close');
      coreDb.sqlite.close();
    }
  });

  it('settles prior accepted uncertainty once and preserves unaccepted work', async () => {
    const coreDb = openCoreDb(mkdtempSync(join(tmpdir(), 'openkit-create-cleanup-order-')));
    applyMigrations(coreDb);
    const nanoHost = openNanoHostTestOwner();
    const authority = createNanoHostTransportSessionAuthority();
    const dispatch = createFixtureDispatch({ sessionAuthority: authority });
    const target = {
      coreDb,
      nativeStorage: nanoHost.storage,
      deploymentId: 'deployment-create-cleanup-order',
      identityId: 'nanohost-create-cleanup-order',
      targetId: 'nanohost-create-cleanup-order',
    };
    await allocateDispatchTarget(nanoHost, {
      ...target,
      observedAt: '2026-09-11T06:12:00.000Z',
    });

    let acceptConnection: ((physicalConnection: object) => void) | undefined;
    const server = createHttp2Server((request, response) => {
      const physicalConnection = readNanoHostPhysicalConnectionContext(request);
      if (physicalConnection) acceptConnection?.(physicalConnection);
      response.writeHead(204).end();
    });
    let firstClient: ReturnType<typeof connectHttp2> | undefined;
    let successorClient: ReturnType<typeof connectHttp2> | undefined;
    let freshClient: ReturnType<typeof connectHttp2> | undefined;
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') {
        throw new Error('Create-cleanup test server did not expose an address.');
      }
      const origin = `http://127.0.0.1:${address.port}`;
      const firstPhysicalPromise = new Promise<object>((resolve) => {
        acceptConnection = resolve;
      });
      firstClient = connectHttp2(origin);
      await once(firstClient, 'connect');
      firstClient.request({ ':method': 'POST', ':path': '/' }).end();
      const firstPhysical = await firstPhysicalPromise;
      expect(
        authority.admit({
          connectionGeneration: 1,
          identityId: target.identityId,
          physicalConnection: firstPhysical,
        }).role
      ).toBe('authoritative');
      await dispatch.readiness?.(
        firstPhysical,
        new TextEncoder().encode(
          JSON.stringify({
            physicalEpoch: 'hepoch_019af584-8888-7abc-8123-aaaaaaaaaaaa',
            ...TEST_NANOHOST_PROVIDER_READINESS,
          })
        ),
        target
      );

      const createRequestId = '6'.repeat(64);
      const readyCreate = getNanoHostRuntimeTarget(nanoHost, target.targetId);
      if (!readyCreate?.physicalEpoch)
        throw new Error('Create-cleanup placement fixture has no Epoch.');
      const created = await holdDispatchCreate(
        nanoHost,
        coreDb,
        readyCreate,
        {
          backendSessionId: 'backend-create-cleanup-order',
          imageDigest: `sha256:${'a'.repeat(64)}`,
          packageSnapshotId: 'aepsnap-create-cleanup-order',
          policyIntent: { additionalFilesystemGrants: [], additionalNetworkEndpoints: [] },
        },
        { createOperationId: createRequestId, label: 'create-cleanup-order' }
      );
      let createSettled = false;
      const createOutcome = dispatch
        .effect({
          input: { ...created.input, placement: created.placement },
          kind: 'sandbox.create',
          requestId: createRequestId,
          storageReservation: created.receipt,
        })
        .then(
          () => null,
          (error: unknown) => error
        )
        .finally(() => {
          createSettled = true;
        });
      await expect(dispatch.poll(firstPhysical, 'sandbox.create')).resolves.toMatchObject({
        requestId: createRequestId,
      });

      const cleanupOutcome = dispatch.expectResultOnly!([
        {
          kind: 'bridge.close',
          originPhysicalEpoch: 'hepoch_019af584-8888-7abc-8123-aaaaaaaaaaaa',
          requestId: '7'.repeat(64),
        },
        {
          kind: 'sandbox.delete',
          originPhysicalEpoch: 'hepoch_019af584-8888-7abc-8123-aaaaaaaaaaaa',
          requestId: '8'.repeat(64),
        },
      ]).catch((error: unknown) => error);
      const queuedRequestId = '9'.repeat(64);
      const queuedOutcome = dispatch.effect({
        input: { imageReference: `sha256:${'b'.repeat(64)}` },
        kind: 'image.acquire',
        requestId: queuedRequestId,
      });
      await allocateDispatchTarget(nanoHost, {
        ...target,
        observedAt: '2026-09-11T06:38:00.000Z',
      });
      const successorPhysicalPromise = new Promise<object>((resolve) => {
        acceptConnection = resolve;
      });
      successorClient = connectHttp2(origin);
      await once(successorClient, 'connect');
      successorClient.request({ ':method': 'POST', ':path': '/' }).end();
      const successorPhysical = await successorPhysicalPromise;
      expect(
        authority.admit({
          connectionGeneration: 2,
          identityId: target.identityId,
          physicalConnection: successorPhysical,
        }).role
      ).toBe('candidate');
      authority.fencePredecessor(target.identityId, 1);
      await dispatch.readiness?.(
        successorPhysical,
        new TextEncoder().encode(
          JSON.stringify({
            physicalEpoch: 'hepoch_019af584-8888-7abc-8123-aaaaaaaaaaaa',
            ...TEST_NANOHOST_PROVIDER_READINESS,
          })
        ),
        target
      );

      await expect(dispatch.poll(successorPhysical, 'image.acquire')).rejects.toThrow(
        /unknown|fenc/i
      );
      await Promise.resolve();
      expect(createSettled).toBe(true);
      const createError = await createOutcome;
      expect(createError).toBeInstanceOf(Error);
      expect((createError as Error).message).toMatch(/unknown|connection replacement/i);
      const cleanupError = await cleanupOutcome;
      expect(cleanupError).toBeInstanceOf(Error);
      expect((cleanupError as Error).message).toMatch(/unknown/i);

      await allocateDispatchTarget(nanoHost, {
        ...target,
        observedAt: '2026-09-11T06:39:00.000Z',
      });
      const freshPhysicalPromise = new Promise<object>((resolve) => {
        acceptConnection = resolve;
      });
      freshClient = connectHttp2(origin);
      await once(freshClient, 'connect');
      freshClient.request({ ':method': 'POST', ':path': '/' }).end();
      const freshPhysical = await freshPhysicalPromise;
      expect(
        authority.admit({
          connectionGeneration: 3,
          identityId: target.identityId,
          physicalConnection: freshPhysical,
        }).role
      ).toBe('authoritative');
      await dispatch.readiness?.(
        freshPhysical,
        new TextEncoder().encode(
          JSON.stringify({
            physicalEpoch: 'hepoch_019af584-8888-7abc-8123-aaaaaaaaaaaa',
            ...TEST_NANOHOST_PROVIDER_READINESS,
          })
        ),
        target
      );

      await expect(dispatch.poll(freshPhysical, 'image.acquire')).resolves.toMatchObject({
        requestId: queuedRequestId,
      });
      await dispatch.result(freshPhysical, 'image.acquire', {
        digest: `sha256:${'b'.repeat(64)}`,
        requestId: queuedRequestId,
      });
      await expect(queuedOutcome).resolves.toEqual({ digest: `sha256:${'b'.repeat(64)}` });
      expect(authority.mayCarryWork(freshPhysical)).toBe(true);
    } finally {
      firstClient?.destroy();
      successorClient?.destroy();
      freshClient?.destroy();
      server.close();
      await once(server, 'close');
      coreDb.sqlite.close();
    }
  });

  it('never delivers a queued effect to a different physical Epoch', async () => {
    const nanoHost = openNanoHostTestOwner();
    const coreDb = openCoreDb(mkdtempSync(join(tmpdir(), 'openkit-effect-epoch-origin-')));
    applyMigrations(coreDb);
    const authority = createNanoHostTransportSessionAuthority();
    const dispatch = createFixtureDispatch({
      coreDb,
      fileAdmission: new FileStorageAdmission(coreDb.dataRoot, () => 0n),
      sessionAuthority: authority,
    });
    const target = {
      coreDb,
      nativeStorage: nanoHost.storage,
      deploymentId: 'deployment-effect-epoch-origin',
      identityId: 'nanohost-effect-epoch-origin',
      targetId: 'nanohost-effect-epoch-origin',
    };
    await allocateDispatchTarget(nanoHost, {
      ...target,
      observedAt: '2026-09-11T00:00:00.000Z',
    });

    let acceptConnection: ((physicalConnection: object) => void) | undefined;
    const server = createHttp2Server((request, response) => {
      const physicalConnection = readNanoHostPhysicalConnectionContext(request);
      if (physicalConnection) acceptConnection?.(physicalConnection);
      response.writeHead(204).end();
    });
    const clients: ReturnType<typeof connectHttp2>[] = [];
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') {
        throw new Error('Effect Epoch test server did not expose an address.');
      }
      const origin = `http://127.0.0.1:${address.port}`;
      const connect = async (generation: number): Promise<object> => {
        const physicalPromise = new Promise<object>((resolve) => {
          acceptConnection = resolve;
        });
        const client = connectHttp2(origin);
        clients.push(client);
        await once(client, 'connect');
        client.request({ ':method': 'POST', ':path': '/' }).end();
        const physical = await physicalPromise;
        authority.admit({
          connectionGeneration: generation,
          identityId: target.identityId,
          physicalConnection: physical,
        });
        if (generation > 1) authority.fencePredecessor(target.identityId, generation - 1);
        return physical;
      };

      const firstPhysical = await connect(1);
      await dispatch.readiness?.(
        firstPhysical,
        new TextEncoder().encode(
          JSON.stringify({
            physicalEpoch: 'hepoch_019af584-8888-7abc-8123-aaaaaaaaaaaa',
            ...TEST_NANOHOST_PROVIDER_READINESS,
          })
        ),
        target
      );
      const staleRequestId = '1'.repeat(64);
      const staleOutcome = dispatch.effect({
        input: { imageDigest: `sha256:${'1'.repeat(64)}` },
        kind: 'image.inspect',
        requestId: staleRequestId,
      });
      void staleOutcome.catch(() => undefined);

      await allocateDispatchTarget(nanoHost, {
        ...target,
        observedAt: '2026-09-11T00:00:01.000Z',
      });
      await expect(dispatch.poll(firstPhysical, 'image.inspect')).rejects.toThrow(
        /current physical Epoch authority/i
      );
      const secondPhysical = await connect(2);
      await dispatch.readiness?.(
        secondPhysical,
        new TextEncoder().encode(
          JSON.stringify({
            physicalEpoch: 'hepoch_019af584-8888-7abc-8123-bbbbbbbbbbbb',
            ...TEST_NANOHOST_PROVIDER_READINESS,
          })
        ),
        target
      );
      await expect(dispatch.poll(secondPhysical, 'image.inspect')).resolves.toBeNull();
      await expect(staleOutcome).rejects.toThrow(/physical Epoch|origin/i);

      const reconnectRequestId = '2'.repeat(64);
      const reconnectOutcome = dispatch.effect({
        input: { imageDigest: `sha256:${'2'.repeat(64)}` },
        kind: 'image.inspect',
        requestId: reconnectRequestId,
      });
      await allocateDispatchTarget(nanoHost, {
        ...target,
        observedAt: '2026-09-11T00:00:02.000Z',
      });
      const thirdPhysical = await connect(3);
      await dispatch.readiness?.(
        thirdPhysical,
        new TextEncoder().encode(
          JSON.stringify({
            physicalEpoch: 'hepoch_019af584-8888-7abc-8123-bbbbbbbbbbbb',
            ...TEST_NANOHOST_PROVIDER_READINESS,
          })
        ),
        target
      );
      await expect(dispatch.poll(thirdPhysical, 'image.inspect')).resolves.toMatchObject({
        requestId: reconnectRequestId,
      });
      await dispatch.result(thirdPhysical, 'image.inspect', {
        digest: `sha256:${'2'.repeat(64)}`,
        requestId: reconnectRequestId,
      });
      await expect(reconnectOutcome).resolves.toEqual({
        digest: `sha256:${'2'.repeat(64)}`,
        releaseIdentity: null,
      });
    } finally {
      for (const client of clients) client.destroy();
      server.close();
      await once(server, 'close');
      coreDb.sqlite.close();
    }
  });

  it('A3.3 keeps a delayed readiness ACK and old close from replacing the admitted successor', async () => {
    const nanoHost = openNanoHostTestOwner();
    const coreDb = openCoreDb(mkdtempSync(join(tmpdir(), 'openkit-a33-readiness-')));
    applyMigrations(coreDb);
    const authority = createNanoHostTransportSessionAuthority();
    const committed = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let holdAcknowledgement = false;
    const nativeStorage: AdmittedNanoHostTransportStorage = {
      ...nanoHost.storage,
      owner: {
        ...nanoHost.storage.owner,
        async transitionRuntimeTarget(...args) {
          const result = await nanoHost.storage.owner.transitionRuntimeTarget(...args);
          if (holdAcknowledgement) {
            holdAcknowledgement = false;
            committed.resolve();
            await release.promise;
          }
          return result;
        },
      },
    };
    const dispatch = createFixtureDispatch({ coreDb, sessionAuthority: authority });
    const target = {
      coreDb,
      nativeStorage,
      identityId: 'host_019af584-8888-7abc-8123-aaaaaaaaaaaa',
      deploymentId: 'a33-deployment',
      targetId: 'a33-target',
    };
    const epochA = 'hepoch_019af584-8888-7abc-8123-aaaaaaaaaaaa';
    const epochB = 'hepoch_019af584-8888-7abc-8123-bbbbbbbbbbbb';
    const app = new Hono<{ Variables: AuthVariables }>();
    registerNanoHostSessionEffectRoutes({ app, dispatch });
    const listener = getRequestListener(app.fetch);
    let connected = Promise.withResolvers<object>();
    const server = createHttp2Server((request, response) => {
      if (request.url === '/connect') {
        connected.resolve(readNanoHostPhysicalConnectionContext(request)!);
        response.writeHead(204).end();
      } else {
        void listener(request, response);
      }
    });
    const clients: ReturnType<typeof connectHttp2>[] = [];
    const received: string[][] = [[], [], []];
    const cancel = new AbortController();
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing A3.3 receiver.');
      const connect = async (generation: number) => {
        connected = Promise.withResolvers<object>();
        const client = connectHttp2(`http://127.0.0.1:${address.port}`);
        clients.push(client);
        const probe = client.request({ ':method': 'POST', ':path': '/connect' });
        probe.resume();
        probe.end();
        const physicalConnection = await connected.promise;
        authority.admit({
          identityId: target.identityId,
          connectionGeneration: generation,
          physicalConnection,
        });
        return physicalConnection;
      };
      const report = (physical: object, physicalEpoch: string) =>
        dispatch.readiness!(
          physical,
          Buffer.from(JSON.stringify({ physicalEpoch, ...TEST_NANOHOST_PROVIDER_READINESS })),
          target
        );
      const poll = async (receiver: number) => {
        const request = clients[receiver]!.request({
          ':method': 'POST',
          ':path': '/api/nanohost/transport/effects/image.inspect',
          'content-type': 'application/json',
        });
        let status: unknown;
        request.on('response', (headers) => {
          status = headers[':status'];
        });
        const chunks: Buffer[] = [];
        request.on('data', (chunk: Buffer) => chunks.push(chunk));
        request.end('{}');
        await once(request, 'end');
        if (status === 200) {
          const command = JSON.parse(Buffer.concat(chunks).toString()) as { requestId: string };
          received[receiver]!.push(command.requestId);
        }
        return status;
      };
      const effect = (requestId: string) =>
        dispatch.effect({
          kind: 'image.inspect',
          requestId,
          input: { imageDigest: `sha256:${'a'.repeat(64)}` },
          signal: cancel.signal,
        });
      await allocateDispatchTarget(nanoHost, { ...target, observedAt: new Date().toISOString() });
      const first = await connect(1);
      await report(first, epochA);
      const positiveId = '1'.repeat(64);
      const positive = effect(positiveId);
      expect(await poll(0)).toBe(200);
      await dispatch.result(first, 'image.inspect', {
        requestId: positiveId,
        digest: `sha256:${'a'.repeat(64)}`,
      });
      await positive;
      expect(received).toEqual([[positiveId], [], []]);

      const stale = effect('2'.repeat(64));
      void stale.catch(() => undefined);
      // A repeat on the first connection does not write another readiness transition.
      await allocateDispatchTarget(nanoHost, { ...target, observedAt: new Date().toISOString() });
      const predecessor = await connect(2);
      authority.fencePredecessor(target.identityId, 1);
      holdAcknowledgement = true;
      const delayed = report(predecessor, epochA);
      void delayed.catch(() => undefined);
      await committed.promise;
      await allocateDispatchTarget(nanoHost, { ...target, observedAt: new Date().toISOString() });
      const replacement = await connect(3);
      expect(authority.mayCarryWork(replacement)).toBe(false);
      expect(await poll(2)).not.toBe(200);
      expect(received[2]).toEqual([]);
      authority.fencePredecessor(target.identityId, 2);
      await report(replacement, epochB);
      const successor = getNanoHostRuntimeTarget(nanoHost, target.targetId);
      release.resolve();
      await expect(delayed).rejects.toThrow(/authoritative|fenced/i);
      await nanoHost.transition({
        kind: 'close',
        targetId: target.targetId,
        closedGeneration: 2,
        authoritativeGeneration: 3,
        observedAt: new Date().toISOString(),
      });
      await nanoHost.reopen();
      expect(getNanoHostRuntimeTarget(nanoHost, target.targetId)).toEqual(successor);
      expect(await poll(1)).not.toBe(200);
      expect(await poll(2)).toBe(204);
      await expect(stale).rejects.toThrow(/physical Epoch|origin/i);
      const successorId = '3'.repeat(64);
      const current = effect(successorId);
      expect(await poll(2)).toBe(200);
      await dispatch.result(replacement, 'image.inspect', {
        requestId: successorId,
        digest: `sha256:${'a'.repeat(64)}`,
      });
      await current;
      expect(received).toEqual([[positiveId], [], [successorId]]);
    } finally {
      release.resolve();
      cancel.abort();
      for (const client of clients) client.destroy();
      server.close();
      await once(server, 'close');
      coreDb.sqlite.close();
    }
  });

  const preparedImageModes = [
    'held',
    'admitted',
    'deferred',
    'operator-restart',
    'operator-decommission',
  ] as const;
  it.each(preparedImageModes)('carries prepared images over H2 (%s)', async (mode) => {
    const root = mkdtempSync(join(tmpdir(), 'openkit-image-acquire-retry-'));
    const coreDb = openCoreDb(root);
    applyMigrations(coreDb);
    const actor: ExecutionStepControl['actor'] = { kind: 'user', id: ensureLocalUser(coreDb) };
    const store = await createTestServerWorkStore(coreDb);
    const { value: nanoHost } = await openAdmittedTestNanoHost(coreDb);
    const thread = await createTestServerThread(
      store,
      coreDb,
      'Image acquire retry',
      'conversation'
    );
    const publicationTurn = await store.createServerTurn(thread.id, 'Acquire one image.', actor);
    const authority = createNanoHostTransportSessionAuthority();
    const hostId = testEntityId('host', 'image-retry');
    const target = {
      deploymentId: readDataRootLayoutMarker(coreDb.dataRoot).deploymentId,
      identityId: hostId,
      targetId: hostId,
    };
    const physicalEpoch = 'hepoch_019af584-8888-7abc-8123-aaaaaaaaaaaa';
    const writeReceipt = (write: (sqlite: Database.Database) => void) => {
      const sqlite = new Database(serverStoragePath(coreDb.dataRoot, 'nanohost'), {
        fileMustExist: true,
      });
      try {
        sqlite.pragma('synchronous = FULL');
        sqlite.transaction(() => write(sqlite)).immediate();
      } finally {
        sqlite.close();
      }
    };
    // In deferred mode the local settlement write fails three times before storage returns.
    let persistenceFailures = mode === 'held' || mode === 'admitted' ? 0 : 3;
    const settlePreparedImage = vi.fn<SettleNanoHostPreparedImage>(async (request) => {
      if (persistenceFailures > 0) {
        persistenceFailures -= 1;
        throw new Error('SQLITE_IOERR: disk I/O error');
      }
      expect(request.target).toEqual({ ...target, physicalEpoch, connectionGeneration: 1 });
      expect(request.originalExecution).toBeDefined();
      const original = coreDb.sqlite
        .prepare(`SELECT state FROM control_execution_steps
                    WHERE execution_id = ? AND step_id = ?`)
        .pluck()
        .get(request.originalExecution!.execution.executionId, request.originalExecution!.stepId);
      expect(original).toBe('intent');
      // The fixture verifies the actual Core intent and exercises Native FULL settlement.
      // The combined Worker frame owns the Core result decision in production.
      writeReceipt((sqlite) => {
        expect(() => settleAdmittedWorkerImageInTransaction({ sqlite }, request)).toThrow(
          'Worker image settlement persistence is deferred.'
        );
        const acquisitionDecisionDigest = commandInputHash(request.settlement);
        expect(() =>
          settleAdmittedWorkerImageInTransaction(
            { sqlite },
            {
              ...request,
              acquisitionDecisionDigest,
              target: { ...request.target, connectionGeneration: 2 },
            }
          )
        ).toThrow('Worker image settlement persistence is deferred.');
        settleAdmittedWorkerImageInTransaction(
          { sqlite },
          { ...request, acquisitionDecisionDigest }
        );
      });
    });
    const dispatch = createFixtureDispatch({
      coreDb,
      nativeStorage: { state: 'ready', value: nanoHost },
      fileAdmission: new FileStorageAdmission(coreDb.dataRoot, () => 0n),
      sessionAuthority: authority,
      ...(mode === 'held' ? {} : { settlePreparedImage }),
    });
    await expect(
      transitionAdmittedNanoHostRuntimeTarget(nanoHost, {
        kind: 'allocate',
        ...target,
        observedAt: '2026-08-10T00:00:00.000Z',
      })
    ).resolves.toMatchObject({ state: 'ready', value: { connectionGeneration: 1 } });
    const app = new Hono<{ Variables: AuthVariables }>();
    registerNanoHostSessionSemanticRoutes({
      releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
      app,
      coreDb,
      dispatch,
      nanoHostConfig: target,
      nativeStorage: { state: 'ready', value: nanoHost },
    });
    registerNanoHostSessionEffectRoutes({ app, dispatch });
    const listener = getRequestListener(app.fetch);
    let admitted = false;
    let firstPhysical: object | undefined;
    const server = createHttp2Server((request, response) => {
      if (!admitted) {
        firstPhysical = readNanoHostPhysicalConnectionContext(request)!;
        authority.admit({
          connectionGeneration: 1,
          identityId: target.identityId,
          physicalConnection: firstPhysical,
        });
        admitted = true;
      }
      void listener(request, response);
    });
    let client: ReturnType<typeof connectHttp2> | undefined;
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing test address.');
      client = connectHttp2(`http://127.0.0.1:${address.port}`);
      const post = async (path: string, body: unknown) => {
        const stream = client!.request({
          ':method': 'POST',
          ':path': path,
          'content-type': 'application/json',
        });
        const received = once(stream, 'response');
        stream.end(JSON.stringify(body));
        const [headers] = await received;
        const chunks: Buffer[] = [];
        for await (const chunk of stream) chunks.push(Buffer.from(chunk));
        return {
          body: Buffer.concat(chunks).toString(),
          status: Number(headers[':status']),
        };
      };
      const corePrepare = vi.spyOn(coreDb.sqlite, 'prepare');
      for (const operation of ['image.acquire', 'image.build']) {
        const response = await post(`/api/nanohost/transport/effects/${operation}/result`, {
          requestId: 'f'.repeat(64),
          failureCode: 'effect_failed',
        });
        expect.soft(response).toEqual({ status: 503, body: '' });
      }
      const imageCoreReads = () =>
        corePrepare.mock.calls.filter(([sql]) => /worker_image_settlements/i.test(sql));
      expect(imageCoreReads()).toHaveLength(0);
      expect(
        (
          await post('/api/nanohost/transport/session/readiness', {
            physicalEpoch,
            ...TEST_NANOHOST_PROVIDER_READINESS,
          })
        ).status
      ).toBe(204);
      const requestId = 'e'.repeat(64);
      const imageSettlement = {
        authoredArtifactId: testEntityId('ar', 'artifact_image_retry'),
        authoredArtifactVersion: 1,
        authoredContentDigest: `sha256:${'a'.repeat(64)}`,
        inputDigest: `sha256:${'b'.repeat(64)}`,
      };
      const imageExecution = {
        actor,
        authorize: () => ({ kind: 'valid' as const, value: undefined }),
        workId: publicationTurn.id,
      };
      const input = { imageReference: 'openkit:test' };
      const attempt = () =>
        dispatch.effect({
          imageExecution,
          imageSettlement,
          input,
          kind: 'image.acquire',
          requestId,
        });
      const digest = `sha256:${'c'.repeat(64)}`;
      const retainedId = 'f'.repeat(64);
      const retainedPath = '/api/nanohost/transport/effects/image.build/result';
      writeReceipt((sqlite) => {
        const settlement: WorkerImageSettlement = {
          ...imageSettlement,
          requestId: retainedId,
          operation: 'image.build',
          outcome: { kind: 'success', imageDigest: digest },
        };
        insertWorkerImageSettlementInTransaction({ sqlite }, settlement);
      });
      expect(await post(retainedPath, { requestId: retainedId, digest })).toEqual({
        status: 204,
        body: '',
      });
      expect(
        (await post(retainedPath, { requestId: retainedId, failureCode: 'effect_failed' })).status
      ).toBe(409);
      expect(imageCoreReads()).toHaveLength(0);
      if (mode === 'held') {
        for (const _attempt of [1, 2]) {
          await expect(attempt()).rejects.toMatchObject({ status: 503 });
          const idle = await post('/api/nanohost/transport/effects/image.acquire', {});
          expect(idle).toEqual({ status: 204, body: '' });
        }
        expect(settlePreparedImage).not.toHaveBeenCalled();
        return;
      }
      const pending = attempt();
      const acquirePath = '/api/nanohost/transport/effects/image.acquire';
      let command = await post(acquirePath, {});
      const settledRows = () => {
        const sqlite = new Database(serverStoragePath(coreDb.dataRoot, 'nanohost'), {
          readonly: true,
          fileMustExist: true,
        });
        try {
          return sqlite
            .prepare(
              'SELECT outcome, image_digest FROM worker_image_settlements WHERE request_id = ?'
            )
            .all(requestId);
        } finally {
          sqlite.close();
        }
      };
      if (mode === 'operator-restart' || mode === 'operator-decommission') {
        // An existing authorized operator action lands in the middle of an actual settlement
        // deferral. The pending correlation stays unsettled; the exact generation is closed/fenced.
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        try {
          const callerOutcome = pending.then(
            () => undefined,
            (error: unknown) => error
          );
          const deadline = performance.now() + 2_000;
          while (command.status === 204 && performance.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 10));
            command = await post(acquirePath, {});
          }
          expect(command.status, command.body).toBe(200);
          for (const _delivery of [1, 2])
            expect(await post(`${acquirePath}/result`, { requestId, digest })).toEqual({
              status: 503,
              body: '',
            });
          expect(settlePreparedImage).toHaveBeenCalledTimes(2);
          expect(authority.mayCarryWork(firstPhysical!)).toBe(true);
          expect(authority.authoritativeGeneration(target.identityId)).toBe(1);
          if (mode === 'operator-restart') {
            await authority.closeAllPhysicalConnections();
            expect((firstPhysical as { destroyed: boolean }).destroyed).toBe(true);
          } else {
            // The admitted decommission operation, through its production entry, owns the fence.
            const slotRoot = mkdtempSync(join(tmpdir(), 'openkit-decommission-slots-'));
            const material = createOpenKitAccessTokenSecret();
            await enrollNanoHostTransportIdentity(nanoHost, {
              deploymentId: target.deploymentId,
              expiresAt: '2099-01-01T00:00:00.000Z',
              now: new Date(),
              ownerNanoHostIdentityId: target.identityId,
              responsibleServerAdminActorId: actor.id,
              secret: material,
              tokenId: testEntityId('nhtok', 'decommission_operation'),
            });
            try {
              const slot = (name: string) => ({
                companionPath: join(slotRoot, `${name}.meta`),
                secretPath: join(slotRoot, `${name}.token`),
              });
              const operations = createNanoHostOperationImplementations({
                coreDb,
                mode: 'server',
                sessionAuthority: authority,
                nanoHostConfig: {
                  identityId: target.identityId,
                  deploymentId: target.deploymentId,
                  credentialSlots: { A: slot('A'), B: slot('B') },
                },
                administratorTransport: {
                  storage: { state: 'ready', value: nanoHost },
                  // Same routing as the App: audits via Core, administrator stages via the Native owner.
                  submit: async (input) =>
                    input.kind === 'lifecycle-audit' || input.kind === 'decommission-audit'
                      ? (await prepareNanoHostTransportWriter(coreDb)).submit(input)
                      : 'actor' in input && input.actor
                        ? nanoHost.owner.administerTransport(input)
                        : nanoHost.owner.transport(input),
                },
              });
              await operations['nanohost.decommission'](
                {},
                {
                  kind: 'public',
                  actor: { kind: 'local', userId: actor.id },
                  actorRef: { kind: 'user', id: actor.id },
                  scope: { kind: 'server' },
                }
              );
            } finally {
              rmSync(slotRoot, { recursive: true, force: true });
            }
          }
          // The exact generation no longer carries work, and decommission/restart name no successor.
          expect(authority.mayCarryWork(firstPhysical!)).toBe(false);
          expect(authority.authoritativeGeneration(target.identityId)).toBeNull();
          if (mode === 'operator-decommission') {
            const sqlite = new Database(serverStoragePath(coreDb.dataRoot, 'nanohost'), {
              readonly: true,
              fileMustExist: true,
            });
            try {
              expect(getNanoHostRuntimeTarget({ sqlite }, target.targetId)).toMatchObject({
                connectionGeneration: 1,
                ready: false,
              });
            } finally {
              sqlite.close();
            }
            // The fenced connection cannot settle the deferred result, nor is a retry deferred again.
            const refused = await post(`${acquirePath}/result`, { requestId, digest });
            expect(refused.status).not.toBe(204);
            expect(refused.status).not.toBe(503);
            expect(settlePreparedImage).toHaveBeenCalledTimes(2);
          }
          expect(settledRows()).toEqual([]);
          expect(await callerOutcome).toMatchObject({ status: 503, code: 'recovery_required' });
        } finally {
          warn.mockRestore();
        }
        return;
      }
      if (mode === 'deferred') {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const info = vi.spyOn(console, 'info').mockImplementation(() => {});
        try {
          const callerOutcome = pending.then(
            () => undefined,
            (error: unknown) => error
          );
          const deadline = performance.now() + 2_000;
          while (command.status === 204 && performance.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 10));
            command = await post(acquirePath, {});
          }
          expect(command.status, command.body).toBe(200);
          // Core keeps the single pending correlation and answers each delivery with an empty 503.
          for (const _delivery of [1, 2, 3])
            expect(await post(`${acquirePath}/result`, { requestId, digest })).toEqual({
              status: 503,
              body: '',
            });
          expect(await callerOutcome).toMatchObject({ status: 503, code: 'recovery_required' });
          expect(settledRows()).toEqual([]);
          // Storage returns: the identical bytes settle once and receive an empty 204.
          expect(await post(`${acquirePath}/result`, { requestId, digest })).toEqual({
            status: 204,
            body: '',
          });
          expect(settledRows()).toEqual([{ outcome: 'success', image_digest: digest }]);
          expect(settlePreparedImage).toHaveBeenCalledTimes(4);
          expect(
            new Set(settlePreparedImage.mock.calls.map(([call]) => JSON.stringify(call.settlement)))
              .size
          ).toBe(1);
          expect(
            warn.mock.calls.filter(([line]) => line === 'nanohost image settlement deferred')
          ).toHaveLength(1);
          expect(
            info.mock.calls.filter(([line]) => line === 'nanohost image settlement recovered')
          ).toHaveLength(1);
          // Polling resumes on the same connection and Epoch; the durable settlement answers.
          expect(await post(acquirePath, {})).toEqual({ status: 204, body: '' });
          const sqlite = new Database(serverStoragePath(coreDb.dataRoot, 'nanohost'), {
            readonly: true,
            fileMustExist: true,
          });
          try {
            expect(getNanoHostRuntimeTarget({ sqlite }, target.targetId)).toMatchObject({
              connectionGeneration: 1,
            });
          } finally {
            sqlite.close();
          }
          await expect(attempt()).resolves.toEqual({ digest });
          expect(settledRows()).toHaveLength(1);
        } finally {
          warn.mockRestore();
          info.mockRestore();
        }
        return;
      }
      const deadline = performance.now() + 2_000;
      while ((command.status === 204 || command.status === 503) && performance.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        command = await post(acquirePath, {});
      }
      expect(command.status, command.body).toBe(200);
      expect(JSON.parse(command.body)).toEqual({ requestId, imageReference: 'openkit:test' });
      expect(await post(`${acquirePath}/result`, { requestId, digest })).toEqual({
        status: 204,
        body: '',
      });
      await expect(pending).resolves.toEqual({ digest });
      await expect(attempt()).resolves.toEqual({ digest });
      expect(await post(`${acquirePath}/result`, { requestId, digest })).toEqual({
        status: 204,
        body: '',
      });
      expect(settlePreparedImage).toHaveBeenCalledOnce();
      const inspectPath = '/api/nanohost/transport/effects/image.inspect';
      const inspectionId = 'd'.repeat(64);
      const inspection = dispatch.effect({
        kind: 'image.inspect',
        requestId: inspectionId,
        input: { imageDigest: digest },
      });
      const inspect = await post(inspectPath, {});
      expect(inspect.status).toBe(200);
      expect(JSON.parse(inspect.body)).toEqual({ imageDigest: digest, requestId: inspectionId });
      expect(await post(`${inspectPath}/result`, { digest, requestId: inspectionId })).toEqual({
        status: 204,
        body: '',
      });
      await expect(inspection).resolves.toMatchObject({ digest });
      expect(imageCoreReads()).toHaveLength(0);
    } finally {
      client?.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await shutdownTestStoreWorker();
      coreDb.sqlite.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

it('polls across a materialization ACK hold using only the exact RuntimeTarget reader', async () => {
  let materializationPending = false;
  let exact: 'current' | 'unavailable' | 'changed' = 'current';
  const unavailable = {
    state: 'unavailable',
    owner: 'nanohost',
    reason: 'recovery-required',
  } as const;
  const genericDuringHold = vi.fn();
  const effect = new AbortController();
  const f = await privateLoginDispatchFixture({
    withNativeStorage(storage) {
      const owner = {
        ...storage.owner,
        read<Value>(read: Parameters<typeof storage.owner.read<Value>>[0]) {
          if (!materializationPending) return storage.owner.read(read);
          genericDuringHold();
          return unavailable;
        },
        readRuntimeTarget(targetId: string) {
          if (exact === 'unavailable') return unavailable;
          return storage.owner.read((sqlite) => {
            const current = getNanoHostRuntimeTarget({ sqlite }, targetId);
            return exact === 'changed' && current
              ? { ...current, connectionGeneration: current.connectionGeneration + 1 }
              : current;
          });
        },
      };
      return { ...storage, owner };
    },
  });
  try {
    const path = '/api/nanohost/transport/effects/image.acquire';
    const requestId = 'e'.repeat(64);
    const digest = `sha256:${'f'.repeat(64)}`;
    const pending = f.dispatch.effect({
      kind: 'image.acquire',
      requestId,
      input: { imageReference: 'openkit:test' },
      signal: effect.signal,
    });
    // Settle even after a failed assertion so the registered effect never outlives the fixture.
    void pending.catch(() => undefined);
    materializationPending = true;
    expect((await f.post(path, '{}'))[':status']).toBe(200);
    expect(genericDuringHold).not.toHaveBeenCalled();
    materializationPending = false;
    expect((await f.post(`${path}/result`, JSON.stringify({ requestId, digest })))[':status']).toBe(
      204
    );
    await expect(pending).resolves.toMatchObject({ digest });
    exact = 'unavailable';
    expect((await f.post(path, '{}'))[':status']).toBe(503);
    exact = 'changed';
    expect((await f.post(path, '{}'))[':status']).toBe(409);
  } finally {
    effect.abort();
    await f.close();
  }
});

/** Real H2/readiness composition; Login defaults to denial, with an optional real result consumer. */
async function privateLoginDispatchFixture(
  options: Pick<
    Parameters<typeof registerNanoHostSessionSemanticRoutes>[0],
    'harnessResultSettled'
  > & {
    readonly withNativeStorage?: (
      storage: AdmittedNanoHostTransportStorage
    ) => AdmittedNanoHostTransportStorage;
    readonly onClose?: () => Promise<void>;
  } = {}
) {
  const root = mkdtempSync(join(tmpdir(), 'openkit-private-login-dispatch-'));
  const nanoHost = openNanoHostTestOwner();
  const coreDb = openCoreDb(root);
  const nativeStorage = options.withNativeStorage?.(nanoHost.storage) ?? nanoHost.storage;
  const authority = createNanoHostTransportSessionAuthority();
  const shutdown = new AbortController();
  const dispatch = createFixtureDispatch({
    coreDb,
    sessionAuthority: authority,
    shutdownSignal: shutdown.signal,
  });
  const target = {
    deploymentId: 'private-login',
    identityId: 'private-login',
    targetId: 'private-login',
  };
  const epoch = 'hepoch_019af584-8888-7abc-8123-aaaaaaaaaaaa';
  const app = new Hono<{ Variables: AuthVariables }>();
  let forwarded = 0;
  app.post('/api/worker-control/harness/login', (c) => {
    forwarded++;
    return c.body(null, 418);
  });
  registerNanoHostSessionSemanticRoutes({
    app,
    coreDb,
    dispatch,
    nanoHostConfig: target,
    nativeStorage: {
      state: 'ready',
      value: nativeStorage,
    },
    ...(options.harnessResultSettled ? { harnessResultSettled: options.harnessResultSettled } : {}),
  });
  registerNanoHostSessionEffectRoutes({ app, dispatch });
  const listener = getRequestListener(app.fetch);
  let physicalConnection: object | undefined;
  const server = createHttp2Server((request, response) => {
    if (!physicalConnection) {
      physicalConnection = readNanoHostPhysicalConnectionContext(request);
      if (!physicalConnection) throw new Error('Native fixture H2 identity is missing.');
      authority.admit({
        connectionGeneration: 1,
        identityId: target.identityId,
        physicalConnection,
        ...(options.onClose ? { onClose: options.onClose } : {}),
      });
    }
    void listener(request, response);
  });
  let client: ReturnType<typeof connectHttp2> | undefined;
  let closing: Promise<void> | undefined;
  const close = () => {
    closing ??= (async () => {
      shutdown.abort();
      client?.destroy();
      try {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      } finally {
        coreDb.sqlite.close();
        rmSync(root, { recursive: true, force: true });
      }
    })();
    return closing;
  };
  try {
    applyMigrations(coreDb);
    await allocateDispatchTarget(nanoHost, {
      ...target,
      observedAt: new Date().toISOString(),
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing H2 fixture address.');
    client = connectHttp2(`http://127.0.0.1:${address.port}`);
    const post = async (
      path: string,
      body: string,
      signal?: AbortSignal,
      headers?: Record<string, string | undefined>
    ) => {
      if (!client) throw new Error('Private Login fixture client is unavailable.');
      const stream = client.request({
        ':method': 'POST',
        ':path': path,
        authorization: 'Bearer synthetic-dispatch-denial',
        'content-type': 'application/json',
        'x-private-fixture': 'request-preserved',
        ...headers,
      });
      const response = once(stream, 'response');
      const closed = signal
        ? once(stream, 'close').then(() => {
            throw new Error('Original private Login H2 request closed.');
          })
        : undefined;
      const abort = () => stream.close(http2Constants.NGHTTP2_CANCEL);
      signal?.addEventListener('abort', abort, { once: true });
      try {
        stream.end(body);
        if (signal?.aborted) abort();
        const [headers] = await (closed ? Promise.race([response, closed]) : response);
        for await (const _chunk of stream) {
          // Drain only; this fixture does not retain response bodies or credential material.
        }
        return headers;
      } finally {
        signal?.removeEventListener('abort', abort);
      }
    };
    const readiness = await post(
      '/api/nanohost/transport/session/readiness',
      JSON.stringify({ physicalEpoch: epoch, ...TEST_NANOHOST_PROVIDER_READINESS })
    );
    if (readiness[':status'] !== 204) throw new Error('Actual fixture readiness was refused.');
    return {
      authority,
      close,
      coreDb,
      dispatch,
      epoch,
      forwarded: () => forwarded,
      nanoHost,
      nativeStorage,
      physical: () => {
        if (!physicalConnection) throw new Error('Native H2 identity is unavailable.');
        return physicalConnection;
      },
      post,
      target,
      advanceGeneration: () =>
        allocateDispatchTarget(nanoHost, {
          ...target,
          observedAt: new Date().toISOString(),
        }),
    };
  } catch (error) {
    await close();
    throw error;
  }
}

it('refuses the first poll when an unknown Delete fences the connection and close publication fails', async () => {
  const publishClose = vi.fn(async () => {
    throw new Error();
  });
  const f = await privateLoginDispatchFixture({ onClose: publishClose });
  try {
    const original = f.dispatch.expectResultOnly!([
      { kind: 'sandbox.delete', originPhysicalEpoch: f.epoch, requestId: 'c'.repeat(64) },
    ]).catch((error: unknown) => error);
    const headers = await f.post('/api/nanohost/transport/effects/sandbox.create', '{}');
    expect(headers[':status']).toBe(409);
    expect(publishClose).toHaveBeenCalledTimes(1);
    expect(f.authority.mayCarryWork(f.physical())).toBe(false);
    await expect(original).resolves.toMatchObject({
      status: 409,
      message: 'NanoHost accepted effect outcome is unknown; successor connection fenced.',
    });
    expect(getNanoHostRuntimeTarget(f.nanoHost, f.target.targetId)?.ready).toBe(true);
  } finally {
    await f.close();
  }
});

it('uses the error encoder for a blank typed poll refusal instead of returning 500', async () => {
  const f = await privateLoginDispatchFixture();
  const poll = vi
    .spyOn(f.dispatch, 'poll')
    .mockRejectedValueOnce(Object.assign(new Error(), { status: 409 }));
  try {
    const headers = await f.post('/api/nanohost/transport/effects/sandbox.create', '{}');
    expect(headers[':status']).toBe(409);
    expect(headers['content-type']).toContain('application/json');
    expect(poll).toHaveBeenCalledTimes(1);
  } finally {
    poll.mockRestore();
    await f.close();
  }
});

it('stops the result-only Epoch scan when the first rejection fences the poller', async () => {
  const f = await privateLoginDispatchFixture();
  const originPhysicalEpoch = 'hepoch_019af584-8888-7abc-8123-bbbbbbbbbbbb';
  try {
    const first = f.dispatch.expectResultOnly!([
      { kind: 'bridge.close', originPhysicalEpoch, requestId: '6'.repeat(64) },
    ]).catch((error: unknown) => {
      f.authority.fenceAuthoritative(f.target.identityId);
      return error;
    });
    let secondSettled = false;
    const second = f.dispatch.expectResultOnly!([
      { kind: 'sandbox.delete', originPhysicalEpoch, requestId: '7'.repeat(64) },
    ]);
    const markSecondSettled = () => {
      secondSettled = true;
    };
    void second.then(markSecondSettled, markSecondSettled);

    const headers = await f.post('/api/nanohost/transport/effects/storage.inspect', '{}');

    await expect(first).resolves.toMatchObject({
      message: expect.stringMatching(/origin physical Epoch/),
    });
    expect(f.authority.mayCarryWork(f.physical())).toBe(false);
    expect({ secondSettled, status: headers[':status'] }).toEqual({
      secondSettled: false,
      status: 409,
    });
  } finally {
    await f.close();
  }
});

it.each(['sandbox.create', 'sandbox.delete'] as const)(
  'recovers the exact accepted %s result after dispatcher recreation without redispatching',
  async (kind) => {
    const f = await privateLoginDispatchFixture();
    const producer = new AbortController();
    const ready = getNanoHostRuntimeTarget(f.nanoHost, f.target.targetId);
    if (!ready?.physicalEpoch) throw new Error('Recovery placement fixture has no Epoch.');
    const reference = {
      sandboxId: 'release-refusal-sandbox',
      requestId: '6'.repeat(64),
    };
    const created =
      kind === 'sandbox.create'
        ? await holdDispatchCreate(
            f.nanoHost,
            f.coreDb,
            ready,
            {
              backendSessionId: 'backend-recycle-successor',
              imageDigest: `sha256:${'a'.repeat(64)}`,
              packageSnapshotId: 'aep-recycle-successor',
              policyIntent: { additionalFilesystemGrants: [], additionalNetworkEndpoints: [] },
            },
            { createOperationId: reference.requestId, label: 'recycle-successor' }
          )
        : undefined;
    const placement = created?.placement ?? holdDispatchPlacement(f.nanoHost, ready);
    const result =
      kind === 'sandbox.create'
        ? {
            sandboxId: placement.providerAddress,
            providerNativeId: placement.providerNativeId,
            state: 'created' as const,
          }
        : { sandboxId: reference.sandboxId, state: 'deleted' as const };
    const queued =
      kind === 'sandbox.delete'
        ? { sandboxId: reference.sandboxId, placement, requestId: reference.requestId }
        : { ...created!.input, placement, requestId: reference.requestId };
    try {
      const original = f.dispatch
        .effect({
          kind,
          requestId: reference.requestId,
          signal: producer.signal,
          input:
            kind === 'sandbox.delete'
              ? { sandboxId: reference.sandboxId, placement }
              : { ...created!.input, placement },
          ...(created ? { storageReservation: created.receipt } : {}),
        })
        .catch((error: unknown) => error);
      await expect(f.dispatch.poll(f.physical(), kind)).resolves.toEqual(queued);
      producer.abort(new Error('Original Core producer ended before reading the result.'));
      await expect(original).resolves.toBeInstanceOf(Error);

      const restarted = createFixtureDispatch({ coreDb: f.coreDb, sessionAuthority: f.authority });
      await restarted.readiness?.(
        f.physical(),
        new TextEncoder().encode(
          JSON.stringify({ physicalEpoch: f.epoch, ...TEST_NANOHOST_PROVIDER_READINESS })
        ),
        { ...f.target, coreDb: f.coreDb, nativeStorage: f.nativeStorage }
      );
      const consume = vi.fn(async () => {});
      const newExpectation = {
        kind,
        requestId: reference.requestId,
        originPhysicalEpoch: f.epoch,
        consumeResult: consume,
      };
      const stale = restarted.expectResultOnly!([
        { ...newExpectation, originPhysicalEpoch: 'hepoch_019af584-8888-7abc-8123-bbbbbbbbbbbb' },
      ]);
      await expect(
        restarted.result(f.physical(), kind, { ...result, requestId: reference.requestId })
      ).rejects.toThrow(
        kind === 'sandbox.create'
          ? 'NanoHost Create result has no matching original command.'
          : /different physical Epoch/
      );
      expect(consume).not.toHaveBeenCalled();
      await expect(restarted.poll(f.physical(), kind)).resolves.toBeNull();
      await expect(stale).rejects.toThrow(/origin physical Epoch/);

      const retained = restarted.expectResultOnly!([newExpectation]);
      await expect(restarted.poll(f.physical(), kind)).resolves.toBeNull();
      await restarted.result(f.physical(), kind, { ...result, requestId: reference.requestId });
      await expect(retained).resolves.toEqual({ kind, result });
      expect(consume).toHaveBeenCalledExactlyOnceWith(result);
      await expect(restarted.poll(f.physical(), kind)).resolves.toBeNull();
    } finally {
      producer.abort();
      await f.close();
    }
  }
);

describe('private native Login dispatch plumbing, not Core permission', () => {
  const path = '/worker-control/harness/login';

  it('refuses an unbound private handler and never forwards the path into public App routes', async () => {
    const f = await privateLoginDispatchFixture();
    try {
      expect((await f.post(path, '{"kind":"acquire"}'))[':status']).toBe(503);
      expect(f.forwarded()).toBe(0);
      await expect(
        f.dispatch.route(f.physical(), {
          body: Buffer.from('{"kind":"acquire"}'),
          credentialClass: 'worker-control',
          family: 'worker-control',
          path,
        })
      ).rejects.toThrow();
      expect(f.forwarded()).toBe(0);
    } finally {
      await f.close();
    }
  });

  it('binds a fixed-deny handler once and rejects changed database or fenced physical authority across its await', async () => {
    // Independent real fixtures distinguish the durable-current check from process-local fencing.
    for (const invalidation of ['database-generation', 'physical-fence']) {
      const f = await privateLoginDispatchFixture();
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let held = false;
      let calls = 0;
      let assertSnapshotCurrent: (() => void) | undefined;
      let pending: ReturnType<typeof f.post> | undefined;
      try {
        if (!f.dispatch.bindHarnessLogin || !f.dispatch.harnessLogin) {
          throw new Error('Private Login dispatch binding is not implemented.');
        }
        const deny = async (
          request: Request,
          physical: {
            readonly runtimeTargetId: string;
            readonly physicalEpoch: string;
            readonly connectionGeneration: number;
            readonly assertCurrent: () => void;
          }
        ) => {
          calls++;
          expect(request.method).toBe('POST');
          expect(new URL(request.url).pathname).toBe(path);
          expect(request.headers.get('authorization') === 'Bearer synthetic-dispatch-denial').toBe(
            true
          );
          expect(request.headers.get('x-private-fixture')).toBe('request-preserved');
          expect(request.headers.get('content-type')).toBe('application/json');
          expect((await request.text()) === '{"kind":"acquire"}').toBe(true);
          expect(physical.runtimeTargetId).toBe(f.target.targetId);
          expect(physical.physicalEpoch).toBe(f.epoch);
          expect(physical.connectionGeneration).toBe(1);
          expect(Object.keys(physical).sort()).toEqual([
            'assertCurrent',
            'connectionGeneration',
            'physicalEpoch',
            'runtimeTargetId',
          ]);
          physical.assertCurrent();
          assertSnapshotCurrent = () => physical.assertCurrent();
          if (held) {
            entered.resolve();
            await release.promise;
          }
          // This handler attests no Core permission or Login result, including after the hold.
          return new Response(null, { status: 401, headers: { 'x-private-fixture': 'denied' } });
        };
        f.dispatch.bindHarnessLogin(deny);
        expect(() =>
          f.dispatch.bindHarnessLogin!(async () => new Response(null, { status: 401 }))
        ).toThrow();
        await expect(
          f.dispatch.harnessLogin(
            {},
            new Request(`http://fixture.invalid${path}`, { method: 'POST', body: '{}' })
          )
        ).rejects.toThrow();
        expect(calls).toBe(0);
        const denied = await f.post(path, '{"kind":"acquire"}');
        expect(denied[':status']).toBe(401);
        expect(denied['x-private-fixture']).toBe('denied');
        expect(calls).toBe(1);
        expect(f.forwarded()).toBe(0);
        held = true;
        pending = f.post(path, '{"kind":"acquire"}');
        // Observe promptly without extending the enclosing original 30-second test budget.
        const deadline = setTimeout(
          () => entered.reject(new Error('Private handler was not entered.')),
          3_000
        );
        try {
          await entered.promise;
        } finally {
          clearTimeout(deadline);
        }
        try {
          if (invalidation === 'database-generation') {
            await f.advanceGeneration();
            expect(f.authority.mayCarryWork(f.physical())).toBe(true);
          } else {
            f.authority.fencePredecessor(f.target.identityId, 1);
            expect(f.authority.mayCarryWork(f.physical())).toBe(false);
          }
          expect(() => assertSnapshotCurrent?.()).toThrow();
          release.resolve();
          expect((await pending)[':status']).toBe(409);
          expect(calls).toBe(2);
          expect((await f.post(path, '{"kind":"acquire"}'))[':status']).toBe(409);
          expect(calls).toBe(2);
          expect(f.forwarded()).toBe(0);
        } finally {
          release.resolve();
        }
      } finally {
        release.resolve();
        await f.close();
        await pending?.catch(() => undefined);
      }
    }
  });
});

it('carries real private semantic H2 request cancellation into the bound handler', async () => {
  const f = await privateLoginDispatchFixture();
  const abort = new AbortController();
  const entered = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();
  let receivedSignal: AbortSignal | undefined;
  let pending: Promise<unknown> | undefined;
  try {
    if (!f.dispatch.bindHarnessLogin)
      throw new Error('Actual private Login handler binding is unavailable.');
    f.dispatch.bindHarnessLogin(async (request, physical) => {
      physical.assertCurrent();
      receivedSignal = request.signal;
      expect(receivedSignal.aborted).toBe(false);
      const onAbort = () => cancelled.resolve();
      receivedSignal.addEventListener('abort', onAbort, { once: true });
      entered.resolve();
      try {
        await cancelled.promise;
        expect(receivedSignal.aborted).toBe(true);
        physical.assertCurrent();
        return new Response(null, { status: 204 });
      } finally {
        receivedSignal.removeEventListener('abort', onAbort);
      }
    });
    pending = f.post('/worker-control/harness/login', '{"kind":"acquire"}', abort.signal).then(
      () => 'returned',
      () => 'closed'
    );
    expect(await Promise.race([entered.promise.then(() => 'handler-entered'), pending])).toBe(
      'handler-entered'
    );
    expect(receivedSignal?.aborted).toBe(false);
    abort.abort();
    await cancelled.promise;
    expect(receivedSignal?.aborted).toBe(true);
    await pending;
    expect(f.forwarded()).toBe(0);
    expect(f.authority.mayCarryWork(f.physical())).toBe(true);
  } finally {
    abort.abort();
    await f.close();
    await pending?.catch(() => undefined);
  }
});

// The outside close result is modeled. Real H2, native Core settlement and idle consumption are not.
it('holds Harness close result and replay before the mixed deciding owner is attached', async () => {
  const result: NanoHostHarnessResult = {
    schemaVersion: 2,
    harnessInstanceId: 'departure-clock-harness',
    operationId: 'c'.repeat(64),
    sequence: 1,
    disposition: 'succeeded',
    body: { state: 'closed', privateState: 'absent', childState: 'absent' },
  };
  const consume = vi.fn(async () => undefined);
  const fixture = await privateLoginDispatchFixture({ harnessResultSettled: consume });
  try {
    const headers = {
      authorization: undefined,
      'x-openkit-integration-binding': 'departure-clock-integration',
    };
    const accept = () =>
      fixture.post('/worker-control/harness/result', JSON.stringify(result), undefined, headers);
    for (const _attempt of [1, 2]) expect((await accept())[':status']).toBe(503);
    expect(consume).not.toHaveBeenCalled();
  } finally {
    await fixture.close();
  }
});

/** B2: a non-image Effect result never reads the owner acknowledgement, so a held one cannot defer it. */
describe('private NanoHost Effect result route outside the owner acknowledgement wait', () => {
  it('accepts one sandbox.delete result at once while the owner acknowledgement is held', async () => {
    const root = mkdtempSync(join(tmpdir(), 'openkit-result-wait-'));
    const fixture = openNanoHostTestOwner();
    const coreDb = openCoreDb(root);
    applyMigrations(coreDb);
    const target = { deploymentId: 'waitcase', identityId: 'waitcase', targetId: 'waitcase' };
    await fixture.transition({
      kind: 'allocate',
      ...target,
      observedAt: new Date().toISOString(),
    });
    const held = Promise.withResolvers<void>();
    let hold = false;
    let heldCalls = 0;
    const originalOwner = fixture.storage.owner;
    const storage = {
      ...fixture.storage,
      owner: {
        ...originalOwner,
        async afterWorkerControlAcknowledgement<Value>(read: () => Value, signal?: AbortSignal) {
          if (hold) {
            heldCalls += 1;
            await held.promise;
          }
          return originalOwner.afterWorkerControlAcknowledgement
            ? originalOwner.afterWorkerControlAcknowledgement(read, signal)
            : read();
        },
      },
    };
    const authority = createNanoHostTransportSessionAuthority();
    const dispatch = createFixtureDispatch({ coreDb, sessionAuthority: authority });
    const app = new Hono<{ Variables: AuthVariables }>();
    registerNanoHostSessionSemanticRoutes({
      releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
      app,
      coreDb,
      dispatch,
      nanoHostConfig: target,
      nativeStorage: { state: 'ready', value: storage },
    });
    registerNanoHostSessionEffectRoutes({ app, dispatch });
    const listener = getRequestListener(app.fetch);
    let physicalConnection: object | undefined;
    const server = createHttp2Server((request, response) => {
      if (!physicalConnection) {
        physicalConnection = readNanoHostPhysicalConnectionContext(request)!;
        authority.admit({
          connectionGeneration: 1,
          identityId: target.identityId,
          physicalConnection,
        });
      }
      void listener(request, response);
    });
    let client: ReturnType<typeof connectHttp2> | undefined;
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing fixture address.');
      client = connectHttp2(`http://127.0.0.1:${address.port}`);
      const post = async (path: string, body: unknown) => {
        const stream = client!.request({
          ':method': 'POST',
          ':path': path,
          'content-type': 'application/json',
        });
        const received = once(stream, 'response');
        stream.end(JSON.stringify(body));
        const [headers] = await received;
        const chunks: Buffer[] = [];
        for await (const chunk of stream) chunks.push(Buffer.from(chunk));
        return { status: headers[':status'], body: Buffer.concat(chunks).toString() };
      };
      expect(
        await post('/api/nanohost/transport/session/readiness', {
          physicalEpoch: 'hepoch_019af584-8888-7abc-8123-aaaaaaaaaaaa',
          ...TEST_NANOHOST_PROVIDER_READINESS,
        })
      ).toEqual({ status: 204, body: '' });
      const waitPlacement = holdDispatchPlacement(
        fixture,
        getNanoHostRuntimeTarget(fixture, target.targetId)!
      );
      const requestId = '1'.padStart(64, '0');
      const sandboxId = 'sandbox-wait-case';
      let executions = 0;
      const outcome = dispatch
        .effect({
          kind: 'sandbox.delete',
          requestId,
          input: { sandboxId, placement: waitPlacement },
        })
        .catch((error: unknown) => error);
      const command = await post('/api/nanohost/transport/effects/sandbox.delete', {});
      expect(command.status).toBe(200);
      executions += 1;
      hold = true;
      const settled = post('/api/nanohost/transport/effects/sandbox.delete/result', {
        requestId,
        sandboxId,
        state: 'deleted',
      });
      // The route has no wait to enter: it answers while the acknowledgement stays held.
      expect(await settled).toEqual({ status: 204, body: '' });
      expect(heldCalls).toBe(0);
      expect(await outcome).toEqual({ sandboxId, state: 'deleted' });
      expect(executions).toBe(1);
      expect(authority.mayCarryWork(physicalConnection!)).toBe(true);
    } finally {
      held.resolve();
      client?.destroy();
      server.close();
      await once(server, 'close');
      coreDb.sqlite.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
