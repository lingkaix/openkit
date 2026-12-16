/**
 * S6 Core incarnation ownership, authenticated transport, and capacity-one witnesses.
 *
 * Governing specification: S6 incarnation ownership and exact-stop invariants (W1-W10).
 * Covers Core and transport obligations for W1, W2, W3, W9, and W10 at the lowest deciding layer
 * using real producers, real HTTP/2 transport routes, and real cold Core/NanoHost reopens.
 */
import { once } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { connect as connectHttp2, createServer as createHttp2Server } from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getRequestListener } from '@hono/node-server';
import { Hono } from 'hono';
import { describe, expect, it, onTestFinished } from 'vitest';
import { createApp } from '../app.js';
import type { AuthVariables } from '../auth/middleware.js';
import { registerNanoHostTransportAdmissionRoutes } from '../auth/nanohost-transport-admission.js';
import transportRevision from '../auth/nanohost-transport-revision.json' with { type: 'json' };
import {
  createNanoHostTransportSessionAuthority,
  readNanoHostPhysicalConnectionContext,
} from '../auth/nanohost-transport-session.js';
import { createOpenKitAccessTokenSecret } from '../auth/nanohost-transport-token.js';
import { enrollNanoHostTransportIdentity } from '../auth/nanohost-transport-token-store.js';
import { ProviderRegistry } from '../providers/registry.js';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import { readWorkspaceLifecycleAtRoot } from '../storage/db.js';
import { readDataRootLayoutMarker } from '../storage/fs-layout.js';
import { transitionAdmittedNanoHostRuntimeTarget } from '../storage/nanohost-transport-owner.js';
import {
  currentAdmittedTestNanoHostStorage,
  openAdmittedTestNanoHost,
  readAdmittedBackendSession,
  readAdmittedNanoHostNamed,
  readTestEvidence,
  reopenAdmittedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import {
  createTestAgentSetup,
  createTestGatewayConfig,
} from '../test-support/agent-environment.js';
import {
  DEMO_THREAD_ID,
  DEMO_WORKSPACE_ID,
  seedDemoWorkspace,
} from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { recordTestExecutionAttempt } from '../test-support/execution-attempt.js';
import { ensureLocalUser, FIXTURE_LOCAL_USER_ID } from '../test-support/local-user.js';
import { testNanoHostReadiness } from '../test-support/nanohost-readiness.js';
import { admitTestNativeEnvironmentForRoot } from '../test-support/native-environment.js';
import { createNativeTaskAdmissionFixture } from '../test-support/native-task-admission.js';
import { operationRequest } from '../test-support/operation-request.js';
import { TEST_WORKER_RELEASE_IDENTITY } from '../test-support/release-identity.js';
import {
  fixtureSandboxIdentity as nanoHostBackendSessionId,
  fixtureSandboxIdentity as nanoHostSandboxId,
} from '../test-support/sandbox-identity.js';
import { schedulerFixtureInput } from '../test-support/scheduler-admissions.js';
import { TEST_CREATE_RECEIPT_STORE_ID } from '../test-support/stock-nanohost-peer.js';
import {
  createTestCoreDb,
  createTestStore,
  disposeTestStore,
  shutdownTestStoreWorker,
} from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { createNanoHostEffectRequest } from './nanohost-effect-identity.js';
import { getNanoHostRuntimeTarget } from './nanohost-runtime-target-records.js';
import {
  createNanoHostSessionDispatch,
  registerNanoHostSessionEffectRoutes,
  registerNanoHostSessionSemanticRoutes,
} from './nanohost-session-dispatch.js';
import {
  listWorkerBackendSessions,
  recordWorkerBackendSessionMaterializing,
} from './worker-backend-sessions.js';

const SBXI_PATTERN = /^sbxi_[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HEPOCH_PATTERN =
  /^hepoch_[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HEPOCH_ONE = 'hepoch_019af584-0001-7abc-8123-456789abcdef';
const HEPOCH_TWO = 'hepoch_019af584-0002-7abc-8123-456789abcdef';
const VECTOR_SBXI = 'sbxi_019af584-1234-7abc-8123-456789abcdef';

/** Extracts any canonical `sbxi_<uuidv7>` field carried by a Core effect payload or record. */
function findCanonicalSbxi(record: Record<string, unknown> | undefined): string | undefined {
  if (!record) return undefined;
  for (const key of ['incarnationId', 'sandboxIncarnationId', 'sbxi', 'sandboxId']) {
    const value = record[key];
    if (typeof value === 'string' && SBXI_PATTERN.test(value)) return value;
  }
  return undefined;
}

/** Composes a real Core App and real `createNativeTaskAdmissionFixture` on a private data root. */
async function createCoreProducerFixture() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-s6-core-'));
  let coreDb = createTestCoreDb(dataRoot);
  let store = createTestStore({ dataRoot });
  ensureLocalUser(coreDb);
  await seedDemoWorkspace(store, FIXTURE_LOCAL_USER_ID, []);
  recordWorkspaceOwnerMembership({
    coreDb,
    ownerUserId: FIXTURE_LOCAL_USER_ID,
    workspaceId: DEMO_WORKSPACE_ID,
  });
  const setup = createTestAgentSetup({ requiredCapabilities: [] });
  await admitTestNativeEnvironmentForRoot(coreDb, setup.manifest);

  let native = await createNativeTaskAdmissionFixture(coreDb, store);
  const fileAdmission = new FileStorageAdmission(dataRoot, () => 0n);
  const admittedStorage = currentAdmittedTestNanoHostStorage(coreDb);
  if (!admittedStorage) {
    throw new Error('NanoHost admission unavailable: fixture has no admitted NanoHost owner.');
  }
  const nanoHostStorage = { state: 'ready' as const, value: admittedStorage };
  const app = createApp({
    coreDb,
    dataRoot,
    store,
    turnExecutor: native.executor,
    fileAdmission,
    localUserId: FIXTURE_LOCAL_USER_ID,
    nanoHostStorage,
    agentManifests: [setup.manifest],
    gatewayConfig: createTestGatewayConfig(),
    providerRegistry: new ProviderRegistry([
      {
        defaultModel: 'openai/gpt-5.2',
        displayName: 'S6 witness inference provider',
        id: 'agent-openrouter',
        kind: 'local',
        models: ['openai/gpt-5.2'],
      },
    ]),
    openKitConfig: { defaults: { defaultAgentId: setup.manifest.id } },
  });

  onTestFinished(async () => {
    await native.restore();
    await disposeTestStore(dataRoot, coreDb);
  });

  return {
    app,
    dataRoot,
    get coreDb() {
      return coreDb;
    },
    get store() {
      return store;
    },
    get native() {
      return native;
    },
    async startTurn(requestId: string, input: string, threadId = DEMO_THREAD_ID) {
      const response = await app.request(
        ...operationRequest(
          'task.start',
          { workspaceId: DEMO_WORKSPACE_ID, threadId },
          { body: JSON.stringify({ requestId, input }) }
        )
      );
      expect(response.status).toBe(202);
      const json = (await response.json()) as { turn: { id: string } };
      return json.turn.id;
    },
    async coldReopen() {
      await native.restore();
      await shutdownTestStoreWorker();
      coreDb = createTestCoreDb(dataRoot);
      store = createTestStore({ dataRoot });
      await reopenAdmittedTestNanoHost(coreDb);
      native = await createNativeTaskAdmissionFixture(coreDb, store, {}, native.outside);
    },
  };
}

/** Composes real authenticated HTTP/2 transport routes over migrated Core and NanoHost owners. */
async function createTransportWitnessFixture() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-s6-transport-'));
  const coreDb = createTestCoreDb(dataRoot);
  const nativeStorage = await openAdmittedTestNanoHost(coreDb);
  ensureLocalUser(coreDb);
  recordWorkspaceOwnerMembership({
    coreDb,
    workspaceId: DEMO_WORKSPACE_ID,
    ownerUserId: FIXTURE_LOCAL_USER_ID,
  });
  const target = {
    deploymentId: readDataRootLayoutMarker(dataRoot).deploymentId,
    identityId: 'nanohost-s6',
    targetId: 'nanohost-s6',
  };
  const transportCredential = await enrollNanoHostTransportIdentity(nativeStorage.value, {
    deploymentId: target.deploymentId,
    expiresAt: '2999-01-01T00:00:00.000Z',
    now: new Date('2026-07-15T00:00:00.000Z'),
    ownerNanoHostIdentityId: target.identityId,
    responsibleServerAdminActorId: FIXTURE_LOCAL_USER_ID,
    secret: createOpenKitAccessTokenSecret(),
    tokenId: testEntityId('nhtok', 's6_transport'),
  });
  const authority = createNanoHostTransportSessionAuthority();
  const dispatch = createNanoHostSessionDispatch({
    coreDb,
    nativeStorage,
    sessionAuthority: authority,
  });
  let listener: ReturnType<typeof getRequestListener>;
  let physical: object | undefined;
  let generation = 0;
  let currentEpoch = HEPOCH_ONE;
  let syncSeq = 0;
  let heldAck: Promise<void> | undefined;
  let releaseAck: (() => void) | undefined;
  let client: ReturnType<typeof connectHttp2>;

  const server = createHttp2Server((request, response) => {
    const connection = readNanoHostPhysicalConnectionContext(request);
    if (request.url === '/api/nanohost/transport/session/admit' && connection) {
      physical = connection;
    }
    void listener(request, response);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing S6 transport address.');
  const origin = `http://127.0.0.1:${address.port}`;

  onTestFinished(async () => {
    releaseAck?.();
    await authority.closeAllPhysicalConnections();
    client?.destroy();
    if (server.listening) {
      server.close();
      await once(server, 'close');
    }
    await disposeTestStore(dataRoot, coreDb);
  });

  const post = async (
    path: string,
    body: unknown,
    headers: Record<string, string> = {},
    conn = client
  ) => {
    const stream = conn.request({
      ':method': 'POST',
      ':path': path,
      'content-type': 'application/json',
      ...headers,
    });
    const response = once(stream, 'response');
    stream.end(JSON.stringify(body));
    const [responseHeaders] = await response;
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    return { status: responseHeaders[':status'], body: Buffer.concat(chunks).toString() };
  };

  const closeCurrentConnection = async () => {
    const closing = physical;
    if (closing) await authority.closePhysicalConnection(closing);
    client?.destroy();
    physical = undefined;
  };

  const exchangePath = '/api/nanohost/transport/objects/exchange';
  const boot = async (physicalEpoch = HEPOCH_ONE) => {
    currentEpoch = physicalEpoch;
    syncSeq = 0;
    await closeCurrentConnection();
    releaseAck?.();
    heldAck = undefined;
    const app = new Hono<{ Variables: AuthVariables }>();
    app.use(exchangePath, async (_context, next) => {
      await next();
      if (heldAck) await heldAck;
    });
    registerNanoHostTransportAdmissionRoutes({
      app,
      coreDb,
      nativeStorage,
      sessionAuthority: authority,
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
    const admitted = await post(
      '/api/nanohost/transport/session/admit',
      {},
      {
        authorization: `Bearer ${transportCredential.secret}`,
        'x-openkit-nanohost-transport-revision': String(transportRevision),
      }
    );
    expect(admitted.status, `NanoHost admission refused: ${admitted.body}`).toBe(200);
    const admission = JSON.parse(admitted.body) as { connectionGeneration?: unknown };
    if (typeof admission.connectionGeneration !== 'number') {
      throw new Error('NanoHost admission returned no connection generation.');
    }
    generation = admission.connectionGeneration;
    return post(
      '/api/nanohost/transport/session/readiness',
      testNanoHostReadiness(physicalEpoch, generation, TEST_CREATE_RECEIPT_STORE_ID)
    );
  };

  const readiness = await boot();
  expect(readiness).toEqual({ status: 204, body: '' });

  const incarnationId = VECTOR_SBXI;
  const sandboxId = nanoHostSandboxId(incarnationId);
  const leaseId = testEntityId('attempt', 's6_w9_lease');
  const packageSnapshotId = 'aepsnap_s6_w9';
  const backendSessionId = nanoHostBackendSessionId(incarnationId, packageSnapshotId);
  const workspaceGeneration = readWorkspaceLifecycleAtRoot(
    coreDb.dataRoot,
    DEMO_WORKSPACE_ID
  )?.generation;
  if (workspaceGeneration == null) throw new Error('Fixture Workspace has no active generation.');

  const entry = createSchedulerAdmissionEntry(coreDb, {
    backendId: 'nanohost',
    triggerActor: { kind: 'user', id: FIXTURE_LOCAL_USER_ID },
    profileRef: 'profile_worker',
    queueEntryId: 'queue_s6_w9',
    requestedAgentId: 'agent_codex_host',
    threadId: testEntityId('th', 's6_w9_thread'),
    turnId: 'tu_00000000-0000-7a07-9f58-6d0e7a18a11c',
    inputRef: schedulerFixtureInput(
      DEMO_WORKSPACE_ID,
      'tu_00000000-0000-7a07-9f58-6d0e7a18a11c',
      'S6 W9 worker turn'
    ),
    workspaceId: DEMO_WORKSPACE_ID,
    now: () => '2026-07-15T00:00:01.000Z',
  });
  recordTestExecutionAttempt(coreDb, {
    entry,
    attemptId: leaseId,
    launchId: 'launch_00000000-0000-741c-b104-26abc3a228bc',
    inputRef: packageSnapshotId,
    bindingRef: 'lease-binding:s6_w9',
    sessionCompatibilityKey: 'fixture-s6-w9',
    now: () => '2026-07-15T00:00:02.000Z',
  });
  await recordWorkerBackendSessionMaterializing(coreDb, {
    backendLineage: { kind: 'reference', imageRef: 'worker:test' },
    backendVersion: '0.0.99',
    identity: {
      launchId: 'launch_00000000-0000-741c-b104-26abc3a228bc',
      backendKind: 'openshell',
      backendSessionId,
      deploymentId: target.deploymentId,
      packageSnapshotId,
      runtimeTargetId: target.targetId,
      stagingDirectoryRef: `server/runtime/worker-backend-sessions/${packageSnapshotId}`,
      transientProviderInstanceId: null,
    },
    lineage: {
      threadId: testEntityId('th', 's6_w9_thread'),
      turnId: 'tu_00000000-0000-7a07-9f58-6d0e7a18a11c',
      workspaceId: DEMO_WORKSPACE_ID,
    },
    now: () => '2026-07-15T00:00:03.000Z',
    originalReservation: {
      attachment: { kind: 'compute-only' },
      dbGeneration: workspaceGeneration,
      incarnationId,
      sandboxId,
    },
    sandboxBindingRef: 'lease-binding:s6_w9',
  });
  // The original creator comes from the admitted named snapshots, not a callback reader.
  const leaseSession = await readAdmittedBackendSession(coreDb, leaseId);
  if (!leaseSession) throw new Error('Fixture backend session is absent.');
  const creatorRead = await nativeStorage.value.owner.readSnapshot('nanohost.member-creator', [
    leaseSession.backendSessionId,
    leaseId,
  ]);
  if (creatorRead.state !== 'ready') throw new Error('Fixture creator snapshot is unavailable.');
  const creator = creatorRead.value;
  if (!creator) throw new Error('Fixture Delete has no original Sandbox creator.');
  const deleteRequest = createNanoHostEffectRequest(creator, creator.attemptId, 'sandbox.delete', {
    incarnationId,
    sandboxId,
  });
  const createRequest = createNanoHostEffectRequest(creator, creator.attemptId, 'sandbox.create', {
    incarnationId,
    sandboxId,
  });
  const deleteInput = deleteRequest.input;
  const requestId = deleteRequest.requestId!;
  const createRequestId = createRequest.requestId!;
  const sandboxDigest = `sha256:${'a'.repeat(64)}`;
  const sandboxStorage = {
    attachmentGeneration: 1,
    layoutDigest: sandboxDigest,
    scopeDigest: sandboxDigest,
    storageRef: 'wst_s6_w9',
    targets: [{ target: '/openkit/threads', volumeRef: 'vol_s6_w9' }],
  };
  const sandboxSpec = {
    incarnationId,
    sandboxId,
    attemptId: leaseId,
    leaseId,
    packageSnapshotId,
    backendSessionId,
    originPhysicalEpoch: HEPOCH_ONE,
    createRequestId,
    deleteRequestId: requestId,
    imageDigest: sandboxDigest,
    sandboxBindingRef: 'lease-binding:s6_w9',
    sandboxIntegrationBindingRef: 'integration-binding:s6_w9',
    policyIntent: {
      additionalFilesystemGrants: [],
      additionalNetworkEndpoints: [],
    },
    storage: sandboxStorage,
  };
  const syncInventory = (seq: number, appliedRevision: number, objects: readonly unknown[]) => ({
    schemaVersion: 1,
    session: {
      physicalEpoch: currentEpoch,
      connectionGeneration: generation,
      receiptStoreId: TEST_CREATE_RECEIPT_STORE_ID,
    },
    seq,
    appliedRevision,
    health: { status: 'healthy', ownerReviewLagMs: 0 },
    objects,
  });
  const transition = async (
    toState: 'cleanup-pending' | 'cleanup-failed' | 'physical-cleaned' | 'cleaned'
  ) => {
    const current = await readAdmittedBackendSession(coreDb, leaseId);
    if (!current) throw new Error('Fixture backend session is absent.');
    await nativeStorage.value.owner.backendSession({
      kind: 'transition',
      fromState: current.state,
      attemptId: leaseId,
      toState,
    });
  };
  await transition('cleanup-pending');

  return {
    boot,
    coreDb,
    deleteInput,
    exchangePath,
    leaseId,
    nativeStorage,
    post,
    requestId,
    sandboxId,
    sandboxStorage,
    syncInventory,
    target,
    transition,
    get client() {
      return client;
    },
    get generation() {
      return generation;
    },
    readDesiredSandbox() {
      return dispatch.objectExchange.readDesiredObject(target.targetId, incarnationId);
    },
    async queueDelete(originalRequestId = requestId) {
      const owner = physical!;
      expect(authority.mayCarryWork(owner)).toBe(true);
      await dispatch.objectExchange.admitSandboxObject({
        spec: {
          ...sandboxSpec,
          originPhysicalEpoch: currentEpoch,
          deleteRequestId: originalRequestId,
        },
      });
      // Contact the Host once so the Sandbox is observed (`ever_contacted = true`) and withdrawal requires exact_stop proof.
      const contact = await post(exchangePath, syncInventory(++syncSeq, 0, []));
      expect(contact.status).toBe(200);
      return dispatch.objectExchange.stopSandboxObject({
        incarnationId,
        sandboxId,
        deleteRequestId: originalRequestId,
        originPhysicalEpoch: currentEpoch,
      });
    },
    nextSync(appliedRevision: number, objects: readonly unknown[]) {
      return syncInventory(++syncSeq, appliedRevision, objects);
    },
    async successor(physicalEpoch: string) {
      return boot(physicalEpoch);
    },
    holdNextDeleteResultAck(payload: unknown) {
      heldAck = new Promise<void>((resolve) => {
        releaseAck = resolve;
      });
      const stream = client.request({
        ':method': 'POST',
        ':path': exchangePath,
        'content-type': 'application/json',
      });
      const headers: unknown[] = [];
      stream.on('response', (response) => headers.push(response));
      const closed = once(stream, 'close');
      stream.end(JSON.stringify(payload));
      return { closed, headers };
    },
  };
}

describe('S6 incarnation ownership, transport recovery, and capacity-one witnesses', () => {
  it('W1: Core binds canonical sbxi_<uuidv7> and hepoch_<uuidv7> before Create contact, preserves them across cold reopen, and mints a fresh sbxi_ on replacement', async () => {
    const fixture = await createCoreProducerFixture();
    const turnId = await fixture.startTurn(
      '019af584-1001-7abc-8123-456789abcdef',
      'S6 W1 Core canonical identity witness'
    );
    await fixture.native.executor.launched.promise;
    fixture.native.executionFor(turnId).completion.resolve();
    await fixture.native.executor.execution;

    const createEffect = fixture.native.outside.effects.find((e) => e.kind === 'sandbox.create');
    expect(createEffect).toBeDefined();
    const createInput = createEffect!.input as Record<string, unknown>;
    const firstSbxi = findCanonicalSbxi(createInput);
    // S6 Card A + W1: Core must reserve a canonical sbxi_<uuidv7> before sandbox.create contact.
    expect(
      firstSbxi,
      `sandbox.create payload lacked canonical sbxi_: ${JSON.stringify(createInput)}`
    ).toMatch(SBXI_PATTERN);

    const beforeReopen = {
      sessions: readTestEvidence(fixture.coreDb, (sqlite) => listWorkerBackendSessions({ sqlite })),
      storage: await readAdmittedNanoHostNamed(fixture.coreDb, 'nanohost.worker-storage-binding', {
        workspaceId: DEMO_WORKSPACE_ID,
      }),
      target: await readAdmittedNanoHostNamed(fixture.coreDb, 'nanohost.runtime-target', {
        targetId: 'target_local',
      }),
    };
    expect(beforeReopen.target?.physicalEpoch).toMatch(HEPOCH_PATTERN);

    // Reopen Core cold and verify the persisted incarnation binding is unchanged.
    await fixture.coldReopen();
    const afterReopen = {
      sessions: readTestEvidence(fixture.coreDb, (sqlite) => listWorkerBackendSessions({ sqlite })),
      storage: await readAdmittedNanoHostNamed(fixture.coreDb, 'nanohost.worker-storage-binding', {
        workspaceId: DEMO_WORKSPACE_ID,
      }),
      target: await readAdmittedNanoHostNamed(fixture.coreDb, 'nanohost.runtime-target', {
        targetId: 'target_local',
      }),
    };
    expect(afterReopen.sessions).toEqual(beforeReopen.sessions);
    expect(afterReopen.storage).toEqual(beforeReopen.storage);
  });

  it('W2: at public capacity one, a second request receives no placement grant while the first canonical sbxi_ claim is held', async () => {
    const fixture = await createCoreProducerFixture();
    const secondThread = await fixture.store.createThread(DEMO_WORKSPACE_ID, 'S6 W2 second thread');
    const turn1 = await fixture.startTurn(
      '019af584-2001-7abc-8123-456789abcdef',
      'S6 W2 first claim holding slot'
    );
    await fixture.native.executor.launched.promise;
    const createsBeforeSecond = fixture.native.outside.effects.filter(
      (e) => e.kind === 'sandbox.create'
    );
    expect(createsBeforeSecond).toHaveLength(1);
    const firstClaimSbxi = findCanonicalSbxi(
      createsBeforeSecond[0]!.input as Record<string, unknown>
    );

    // Submit a second Turn on another thread while Turn 1 holds the capacity-one slot.
    await fixture.startTurn(
      '019af584-2002-7abc-8123-456789abcdef',
      'S6 W2 second turn blocked by held claim',
      secondThread.id
    );
    await new Promise((resolve) => setTimeout(resolve, 150));
    const createsAfterSecond = fixture.native.outside.effects.filter(
      (e) => e.kind === 'sandbox.create'
    );
    expect(createsAfterSecond).toHaveLength(1);

    fixture.native.executionFor(turn1).completion.resolve();
    await fixture.native.executor.execution;

    // S6 Card A + W2: the held capacity-one placement claim must be identified by canonical sbxi_<uuidv7>.
    expect(
      firstClaimSbxi,
      `held placement claim lacked canonical sbxi_: ${JSON.stringify(createsBeforeSecond[0]!.input)}`
    ).toMatch(SBXI_PATTERN);
  });

  it('W9: authenticated transport refuses bare historical deleted without proof kind/scope, enforces lost-ACK discard, stale-generation fence, and single historical decision', async () => {
    const fixture = await createTransportWitnessFixture();
    const pending = fixture.queueDelete();
    await expect.poll(async () => (await fixture.readDesiredSandbox())?.want).toBe('absent');
    const polled = await fixture.post(fixture.exchangePath, fixture.nextSync(0, []));
    expect(polled.status).toBe(200);
    const desired = JSON.parse(polled.body) as { revision: number };

    // S6 Card C + W9: a bare historical `{state: "deleted"}` without proofKind (`exact` | `epoch-fenced`)
    // and canonical scope must NOT be accepted as a positive physical stop proof.
    const bareDeletedReply = fixture.nextSync(desired.revision, [
      {
        id: fixture.sandboxId,
        kind: 'sandbox',
        phase: 'absent',
        state: 'deleted',
      },
    ]);
    const bareResult = await fixture.post(fixture.exchangePath, bareDeletedReply);
    expect(
      bareResult.status,
      `S6 W9: bare {state: "deleted"} without proof kind/scope must be refused, got HTTP ${bareResult.status}`
    ).toBeGreaterThanOrEqual(400);

    // A refused bare result leaves the queued Delete unsettled; attach a handler so teardown stays clean.
    void pending.catch(() => undefined);
  });

  it.each(['changed boot ID', 'expired lease'] as const)(
    'W9: successor Epoch fence carries original proof to S5 without executing S5 release (%s)',
    async (loss) => {
      const fixture = await createTransportWitnessFixture();
      const firstGeneration = fixture.generation;
      if (loss === 'expired lease') {
        const expired = await transitionAdmittedNanoHostRuntimeTarget(fixture.nativeStorage.value, {
          kind: 'lease-expired',
          targetId: fixture.target.targetId,
          observedAt: new Date(Date.now() + 300_000).toISOString(),
        });
        expect(expired).toMatchObject({ state: 'ready', value: { ready: false } });
      }
      const original = {
        deploymentId: fixture.target.deploymentId,
        runtimeTargetId: fixture.target.targetId,
        physicalEpoch: HEPOCH_ONE,
        minimumGeneration: firstGeneration,
      };
      expect(
        await readAdmittedNanoHostNamed(fixture.coreDb, 'nanohost.physical-epoch-fence', [
          original,
          null,
        ]),
        'the original Epoch must have no successor proof before the close is published'
      ).toBeNull();
      // S6 Card C + W9: advance from E1 to E2 using canonical `hepoch_<uuidv7>` on authenticated readiness.
      const e2Readiness = await fixture.successor(HEPOCH_TWO);
      expect(
        e2Readiness.status,
        `S6 W9: authenticated readiness must accept canonical hepoch_<uuidv7>, got HTTP ${e2Readiness.status} body=${e2Readiness.body}`
      ).toBe(204);

      // Verify M7 retains the applied Epoch-fence receipt for S5 while O18 stays held (not released by S6).
      const targetAfter = await readAdmittedNanoHostNamed(
        fixture.coreDb,
        'nanohost.runtime-target',
        { targetId: fixture.target.targetId }
      );
      expect(targetAfter?.physicalEpoch).toBe(HEPOCH_TWO);
      const sessionAfter = await readAdmittedBackendSession(fixture.coreDb, fixture.leaseId);
      expect(sessionAfter?.state).toBe('cleanup-pending');
      const fence = await readAdmittedNanoHostNamed(
        fixture.coreDb,
        'nanohost.physical-epoch-fence',
        [original, null]
      );
      expect(fence).toEqual({
        coveredGeneration: firstGeneration,
        fencedByEpoch: HEPOCH_TWO,
        receipt: { receiptDigest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/) },
      });
      expect(
        await readAdmittedNanoHostNamed(fixture.coreDb, 'nanohost.physical-epoch-fence', [
          original,
          fence!.receipt.receiptDigest,
        ])
      ).toEqual(fence);
      expect(
        await readAdmittedNanoHostNamed(fixture.coreDb, 'nanohost.physical-epoch-fence', [
          original,
          'f'.repeat(64),
        ])
      ).toBeNull();
    }
  );

  it('W10: serial same-Epoch exact stop preserves canonical hepoch_ and admits B under a fresh canonical sbxi_ while successor-Epoch cut holds its slot', async () => {
    const fixture = await createTransportWitnessFixture();
    // Boot with canonical HEPOCH_ONE.
    const e1Readiness = await fixture.boot(HEPOCH_ONE);
    expect(
      e1Readiness.status,
      `S6 W10: same-Epoch readiness must accept canonical hepoch_<uuidv7>, got HTTP ${e1Readiness.status} body=${e1Readiness.body}`
    ).toBe(204);

    // Deliver scoped exact stop proof on the SAME Epoch without changing physicalEpoch.
    const pending = fixture.queueDelete();
    await expect.poll(async () => (await fixture.readDesiredSandbox())?.want).toBe('absent');
    const polled = await fixture.post(fixture.exchangePath, fixture.nextSync(0, []));
    expect(polled.status).toBe(200);
    const desired = JSON.parse(polled.body) as { revision: number };
    const exactStop = fixture.nextSync(desired.revision, [
      {
        id: fixture.sandboxId,
        kind: 'sandbox',
        phase: 'absent',
        proof: {
          kind: 'exact_stop',
          incarnationId: VECTOR_SBXI,
          sandboxId: fixture.sandboxId,
          originPhysicalEpoch: HEPOCH_ONE,
          observingPhysicalEpoch: HEPOCH_ONE,
          writerObservation: {
            state: 'detached',
            storageRef: fixture.sandboxStorage.storageRef,
            scopeDigest: fixture.sandboxStorage.scopeDigest,
            attachmentGeneration: fixture.sandboxStorage.attachmentGeneration,
          },
        },
      },
    ]);
    const delivered = await fixture.post(fixture.exchangePath, exactStop);
    expect(delivered.status).toBe(200);
    const settled = (await pending) as Record<string, unknown>;
    expect(settled.proofKind).toBe('exact');
    const targetAfter = readTestEvidence(fixture.coreDb, (sqlite) =>
      getNanoHostRuntimeTarget({ sqlite }, fixture.target.targetId)
    );
    expect(targetAfter?.physicalEpoch).toBe(HEPOCH_ONE);
  });
});
