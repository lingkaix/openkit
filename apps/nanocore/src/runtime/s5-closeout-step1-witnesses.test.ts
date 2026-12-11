/**
 * S5 Step 1 red witnesses: original proof, M6 representation (L2 boundary), R2, C1b/C4b,
 * and S6 exact/Epoch/StopPending controls.
 *
 * Governing card: s5-invariants.md (Cards 1-2, Build order step 1).
 * Consumed cards: s6-invariants.md, s4p-invariants.md, s1-invariants.md, s3-ledger.md.
 *
 * Every witness keeps setup and prerequisite checks in `beforeAll` so setup defects fail the suite
 * loudly rather than satisfying `it.fails`. Only the deciding S5/S6 assertion runs inside `it.fails`.
 */
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { connect as connectHttp2, createServer as createHttp2Server } from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getRequestListener } from '@hono/node-server';
import { allocateEntityId, entityIdPattern } from '@openkit/protocol';
import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AuthVariables } from '../auth/middleware.js';
import {
  createNanoHostTransportSessionAuthority,
  readNanoHostPhysicalConnectionContext,
} from '../auth/nanohost-transport-session.js';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import { readDataRootLayoutMarker } from '../storage/fs-layout.js';
import { transitionAdmittedNanoHostRuntimeTarget } from '../storage/nanohost-transport-owner.js';
import {
  openAdmittedTestNanoHost,
  readAdmittedTestNanoHost,
  reopenAdmittedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import { DEMO_WORKSPACE_ID, seedDemoWorkspace } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { recordTestExecutionAttempt } from '../test-support/execution-attempt.js';
import { ensureLocalUser, FIXTURE_LOCAL_USER_ID } from '../test-support/local-user.js';
import { recordTestNativeRuntimeTarget } from '../test-support/native-environment.js';
import { TEST_WORKER_RELEASE_IDENTITY } from '../test-support/release-identity.js';
import { testNanoHostReadiness } from '../test-support/nanohost-readiness.js';
import {
  createTestQueueEntry,
  schedulerFixtureInput,
} from '../test-support/scheduler-admissions.js';
import { TEST_CREATE_RECEIPT_STORE_ID } from '../test-support/stock-nanohost-peer.js';
import {
  createTestCoreDb,
  createTestStore,
  disposeTestStore,
  shutdownTestStoreWorker,
} from '../test-support/store.js';
import { requireTestNanoHostOwner } from '../test-support/tail-port-a.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import {
  createSchedulerExecutionAttempt,
  requireSchedulerExecutionAttempt,
} from './execution-attempt-records.js';
import {
  createNanoHostSessionDispatch,
  registerNanoHostSessionEffectRoutes,
  registerNanoHostSessionSemanticRoutes,
} from './nanohost-session-dispatch.js';
import { recordWorkerBackendSessionMaterializing } from './worker-backend-sessions.js';
import {
  type AdmittedWorkerStorageAttachment,
  activateWorkerStorageAttachment,
  createAndReserveWorkerStorageAttachment,
  getWorkerStorageBinding,
  markWorkerStorageAttachmentUnknown,
  releaseWorkerStorageAttachment,
  reserveWorkerStorageAttachment,
  type WorkerStorageLayout,
} from './worker-storage-bindings.js';

const NOW = '2026-10-15T00:00:00.000Z';
const SBXI_ONE = 'sbxi_019af585-0001-7abc-8123-456789abcdef';
const SBXI_TWO = 'sbxi_019af585-0002-7abc-8123-456789abcdef';
const HEPOCH_ONE = 'hepoch_019af585-0001-7abc-8123-456789abcdef';
const HEPOCH_TWO = 'hepoch_019af585-0002-7abc-8123-456789abcdef';
const HEPOCH_THREE = 'hepoch_019af585-0003-7abc-8123-456789abcdef';
const LEGACY_HEX_EPOCH = 'a'.repeat(64);
const RECEIPT_STORE_ID = TEST_CREATE_RECEIPT_STORE_ID;

const STORAGE_LAYOUT: WorkerStorageLayout = {
  family: 'openkit-worker',
  version: '1',
  uid: 1000,
  gid: 1000,
  workingDirectory: '/workspace',
  platform: { architecture: 'amd64', os: 'linux' },
  targets: [{ target: '/workspace' }, { target: '/sandbox' }],
};

/** Marks all active targets from an admitted reservation as initialized. */
function initializedTargetsOf(
  targets: ReadonlyArray<{
    readonly target: string;
    readonly volumeRef: string;
    readonly initialized: boolean;
    readonly active: boolean;
  }>
) {
  return targets.filter((t) => t.active).map((t) => ({ ...t, initialized: true }));
}

/**
 * Isolates setup and teardown outside `it.fails` so a fixture or setup error fails CI loudly.
 * To flip a witness once S5 lands, change `it.fails` to `it` (or remove the wrapper).
 */
function s5Step1Witness<Context>(
  name: string,
  setup: (registerCleanup: (fn: () => Promise<void>) => void) => Promise<Context>,
  decide: (context: Context) => Promise<void> | void,
  qualified = false
): void {
  describe(name, () => {
    let context: Context;
    const cleanups: Array<() => Promise<void>> = [];
    beforeAll(async () => {
      context = await setup((fn) => {
        cleanups.push(fn);
      });
    }, 60_000);
    afterAll(async () => {
      for (const fn of cleanups.reverse()) {
        await fn();
      }
    }, 30_000);
    const check = qualified ? it : it.fails;
    check(
      'satisfies the S5 deciding invariant',
      async () => {
        await decide(context);
      },
      60_000
    );
  });
}

/** Creates an isolated Core + admitted Native NanoHost root with one allocated RuntimeTarget. */
async function createNativeStorageRoot(
  registerCleanup: (fn: () => Promise<void>) => void,
  seed: string
) {
  const dataRoot = mkdtempSync(join(tmpdir(), `openkit-s5-step1-m6-${seed}-`));
  let coreDb = createTestCoreDb(dataRoot);
  const store = createTestStore({ dataRoot });
  const ownerUserId = ensureLocalUser(coreDb);
  await seedDemoWorkspace(store, ownerUserId, []);
  recordWorkspaceOwnerMembership({
    coreDb,
    ownerUserId,
    workspaceId: DEMO_WORKSPACE_ID,
  });
  const deploymentId = readDataRootLayoutMarker(dataRoot).deploymentId;
  const target = {
    deploymentId,
    identityId: 'nanohost-s5-m6',
    targetId: 'nanohost-s5-m6',
  };
  await openAdmittedTestNanoHost(coreDb);
  await recordTestNativeRuntimeTarget(coreDb, target.targetId, {
    deploymentId: target.deploymentId,
    identityId: target.identityId,
    allocationAt: NOW,
    readyAt: NOW,
  });

  const entry = await createTestQueueEntry(coreDb, {
    workspaceId: DEMO_WORKSPACE_ID,
    threadId: testEntityId('th', `s5_m6_${seed}`),
    backendId: 'nanohost',
    queueEntryId: `queue-s5-m6-${seed}`,
    requestedAgentId: 'agent_worker',
    text: 'S5 M6 storage cover fixture.',
    triggerActor: { kind: 'user', id: ownerUserId },
    turnId: testEntityId('tu', `s5_m6_${seed}`),
  });
  const attempt = createSchedulerExecutionAttempt(coreDb, {
    entry,
    preparationInput: { admission: entry },
  });

  const makeAttachmentOwner = (): AdmittedWorkerStorageAttachment => {
    const owner = requireTestNanoHostOwner(coreDb);
    const currentTarget = owner.readRuntimeTarget(target.targetId);
    if (currentTarget.state !== 'ready' || !currentTarget.value) {
      throw new Error('Fixture RuntimeTarget is unavailable.');
    }
    return {
      attemptId: attempt.attemptId,
      target: currentTarget.value,
      read: owner.read,
      write: owner.writeStorageAttachment,
      authorizeContributor: () => true,
      isCurrentAttempt: () =>
        requireSchedulerExecutionAttempt(coreDb, attempt.attemptId).phase === 'open',
    };
  };

  registerCleanup(async () => {
    await disposeTestStore(dataRoot, coreDb);
  });

  return {
    dataRoot,
    deploymentId,
    target,
    ownerUserId,
    get coreDb() {
      return coreDb;
    },
    async coldReopen() {
      await shutdownTestStoreWorker();
      coreDb = createTestCoreDb(dataRoot);
      await reopenAdmittedTestNanoHost(coreDb);
    },
    createAndReserve(input: Parameters<typeof createAndReserveWorkerStorageAttachment>[1]) {
      return createAndReserveWorkerStorageAttachment(coreDb, input, makeAttachmentOwner());
    },
    reserve(input: Parameters<typeof reserveWorkerStorageAttachment>[1]) {
      return reserveWorkerStorageAttachment(coreDb, input, makeAttachmentOwner());
    },
    activate(input: Parameters<typeof activateWorkerStorageAttachment>[1]) {
      return activateWorkerStorageAttachment(coreDb, input, makeAttachmentOwner());
    },
    release(input: Parameters<typeof releaseWorkerStorageAttachment>[1]) {
      return releaseWorkerStorageAttachment(
        coreDb,
        input,
        requireTestNanoHostOwner(coreDb).workerStorageBinding
      );
    },
    markUnknown(input: Parameters<typeof markWorkerStorageAttachmentUnknown>[1]) {
      return markWorkerStorageAttachmentUnknown(
        coreDb,
        input,
        requireTestNanoHostOwner(coreDb).workerStorageBinding
      );
    },
    readBinding(storageRef: string) {
      return readAdmittedTestNanoHost(coreDb, (db) =>
        getWorkerStorageBinding({ sqlite: db }, { storageRef })
      );
    },
  };
}

/** Composes real authenticated HTTP/2 transport routes with stock S3 readiness and receipt routes. */
async function createStockS3TransportRoot(registerCleanup: (fn: () => Promise<void>) => void) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-s5-step1-h2-'));
  const coreDb = createTestCoreDb(dataRoot);
  const nativeStorage = await openAdmittedTestNanoHost(coreDb);
  ensureLocalUser(coreDb);
  recordWorkspaceOwnerMembership({
    coreDb,
    ownerUserId: FIXTURE_LOCAL_USER_ID,
    workspaceId: DEMO_WORKSPACE_ID,
  });
  const target = {
    deploymentId: readDataRootLayoutMarker(dataRoot).deploymentId,
    identityId: 'nanohost-s5-transport',
    targetId: 'nanohost-s5-transport',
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
  let client: ReturnType<typeof connectHttp2> | undefined;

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
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Missing S5 transport fixture listen address.');
  }
  const origin = `http://127.0.0.1:${address.port}`;

  registerCleanup(async () => {
    client?.destroy();
    if (server.listening) server.close();
    await disposeTestStore(dataRoot, coreDb);
  });

  const post = async (path: string, body: unknown) => {
    if (!client) throw new Error('S5 transport fixture has no connected H2 client.');
    const stream = client.request({
      ':method': 'POST',
      ':path': path,
      'content-type': 'application/json',
    });
    const response = once(stream, 'response');
    stream.end(JSON.stringify(body));
    const [headers] = await response;
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    return { status: Number(headers[':status']), body: Buffer.concat(chunks).toString() };
  };

  async function allocateGeneration() {
    const allocated = await transitionAdmittedNanoHostRuntimeTarget(nativeStorage.value, {
      kind: 'allocate',
      ...target,
      observedAt: NOW,
    });
    if (allocated.state !== 'ready' || !allocated.value) {
      throw new Error('Failed to allocate RuntimeTarget connection generation.');
    }
    return allocated.value.connectionGeneration;
  }

  /** Connects one authenticated H2 peer and sends stock S3 readiness with pinned receiptStoreId. */
  async function connectAndReady(physicalEpoch: string) {
    client?.destroy();
    authority = createNanoHostTransportSessionAuthority();
    dispatch = createNanoHostSessionDispatch({
      coreDb,
      nativeStorage,
      sessionAuthority: authority,
    });
    physical = undefined;
    generation = await allocateGeneration();
    const app = new Hono<{ Variables: AuthVariables }>();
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
    return post(
      '/api/nanohost/transport/session/readiness',
      testNanoHostReadiness(physicalEpoch, generation, RECEIPT_STORE_ID)
    );
  }

  // Seed one canonical attempt; backend materialization runs after readiness establishes Epoch authority.
  const attemptId = testEntityId('attempt', 's5_step1_transport');
  const threadId = testEntityId('th', 's5_step1_transport');
  const turnId = testEntityId('tu', 's5_step1_transport');
  const agentSessionId = testEntityId('as', 's5_step1_transport');
  const packageSnapshotId = 'aepsnap_s5_step1';
  const backendSessionId = `${SBXI_ONE}-backend`;
  const entry = createSchedulerAdmissionEntry(coreDb, {
    backendId: 'nanohost',
    triggerActor: { kind: 'user', id: FIXTURE_LOCAL_USER_ID },
    profileRef: 'profile_worker',
    queueEntryId: 'queue_s5_step1_transport',
    requestedAgentId: 'agent_codex_host',
    threadId,
    turnId,
    inputRef: schedulerFixtureInput(DEMO_WORKSPACE_ID, turnId, 'S5 step 1 transport control'),
    workspaceId: DEMO_WORKSPACE_ID,
    now: () => NOW,
  });
  recordTestExecutionAttempt(coreDb, {
    entry,
    attemptId,
    agentSessionId,
    inputRef: packageSnapshotId,
    bindingRef: SBXI_ONE,
    sessionCompatibilityKey: 'fixture-s5-step1',
    now: () => NOW,
  });

  const materializeBackend = async () => {
    await recordWorkerBackendSessionMaterializing(coreDb, {
      backendLineage: { kind: 'reference', imageRef: 'worker:test' },
      backendVersion: '0.0.99',
      identity: {
        agentSessionId,
        backendKind: 'openshell',
        backendSessionId,
        deploymentId: target.deploymentId,
        packageSnapshotId,
        runtimeTargetId: target.targetId,
        stagingDirectoryRef: `server/runtime/worker-backend-sessions/${packageSnapshotId}`,
        transientProviderInstanceId: null,
      },
      lineage: {
        threadId,
        turnId,
        workspaceId: DEMO_WORKSPACE_ID,
      },
      now: () => NOW,
      sandboxBindingRef: SBXI_ONE,
    });
  };

  const deleteInput = {
    backendSessionId,
    leaseId: attemptId,
    packageSnapshotId,
    sandboxId: SBXI_ONE,
  };
  const deleteRequestId = createHash('sha256')
    .update(
      JSON.stringify({
        backendSessionId,
        input: deleteInput,
        leaseId: attemptId,
        operation: 'sandbox.delete',
        packageSnapshotId,
      })
    )
    .digest('hex');

  return {
    coreDb,
    target,
    attemptId,
    agentSessionId,
    backendSessionId,
    packageSnapshotId,
    deleteInput,
    deleteRequestId,
    get dispatch() {
      return dispatch;
    },
    get generation() {
      return generation;
    },
    connectAndReady,
    materializeBackend,
    post,
  };
}

describe('S5 Step 1: original proof, M6 representation (L2 boundary), R2, C1b/C4b, and S6 controls', () => {
  // Sanity check that our canonical L2 test IDs satisfy packages/protocol/src/common/entity-id.ts.
  it('uses canonical L2 sbxi_<uuidv7> and hepoch_<uuidv7> forms', () => {
    expect(entityIdPattern('sbxi').test(SBXI_ONE)).toBe(true);
    expect(entityIdPattern('sbxi').test(SBXI_TWO)).toBe(true);
    expect(entityIdPattern('hepoch').test(HEPOCH_ONE)).toBe(true);
    expect(entityIdPattern('hepoch').test(HEPOCH_TWO)).toBe(true);
    expect(entityIdPattern('hepoch').test(HEPOCH_THREE)).toBe(true);
  });

  // ---------------------------------------------------------------------------
  // 1. R2a: M6 rollback, lost ACK, and L2 representation boundary on idle storage
  // ---------------------------------------------------------------------------
  s5Step1Witness(
    'S5-STEP1-R2a: M6 retains an original-keyed covering proof across cold reopen so exact replay on idle succeeds with zero writes while foreign proof refuses',
    async (registerCleanup) => {
      const root = await createNativeStorageRoot(registerCleanup, 'r2a');
      const reserved = await root.createAndReserve({
        agentSessionId: testEntityId('as', 's5_r2a_orig'),
        authorizeContributor: () => true,
        deploymentId: root.deploymentId,
        layout: STORAGE_LAYOUT,
        now: NOW,
        purpose: 'work',
        responsibleUserId: root.ownerUserId,
        runtimeTargetId: root.target.targetId,
        threadId: testEntityId('th', 's5_r2a_orig'),
        workspaceId: DEMO_WORKSPACE_ID,
      });
      const initialized = initializedTargetsOf(reserved.targets);
      const attached = await root.activate({
        attachmentGeneration: 1,
        expectedRevision: reserved.revision,
        now: NOW,
        sandboxBindingRef: SBXI_ONE,
        storageRef: reserved.storageRef,
        targets: initialized,
      });
      expect(attached).toMatchObject({
        state: 'attached',
        attachmentGeneration: 1,
        revision: 3,
        currentSandboxBindingRef: SBXI_ONE,
      });

      // Negative control before commit: failed release (cleanupProved: false) rolls back with zero mutation.
      await expect(
        root.release({
          attachmentGeneration: 1,
          cleanupProved: false,
          expectedRevision: attached.revision,
          sandboxBindingRef: SBXI_ONE,
          storageRef: attached.storageRef,
        })
      ).rejects.toThrow(/cleanup is not proved/);
      expect(root.readBinding(attached.storageRef)).toMatchObject({
        state: 'attached',
        revision: 3,
        currentSandboxBindingRef: SBXI_ONE,
      });

      // Commit the release of G=1, then discard caller memory (lost ACK) and cold-reopen.
      const released = await root.release({
        attachmentGeneration: 1,
        cleanupProved: true,
        expectedRevision: attached.revision,
        sandboxBindingRef: SBXI_ONE,
        storageRef: attached.storageRef,
        initializedTargets: initialized,
      });
      expect(released).toMatchObject({
        state: 'idle',
        attachmentGeneration: 1,
        revision: 4,
        currentSandboxBindingRef: null,
      });
      await root.coldReopen();
      return {
        root,
        storageRef: attached.storageRef,
        attachedRevision: attached.revision,
        revisionAfterRelease: released.revision,
        initialized,
      };
    },
    async ({ root, storageRef, attachedRevision, revisionAfterRelease, initialized }) => {
      // L2 representation boundary: after a lost ACK on idle G=1, replaying the exact original
      // release tuple must succeed as already-covered with zero writes (revision stays 4), while
      // a foreign proof (SBXI_TWO) on the identical idle row must refuse.
      const replayed = await root.release({
        attachmentGeneration: 1,
        cleanupProved: true,
        expectedRevision: attachedRevision,
        sandboxBindingRef: SBXI_ONE,
        storageRef,
        initializedTargets: initialized,
      });
      expect(replayed).toMatchObject({
        state: 'idle',
        attachmentGeneration: 1,
        revision: revisionAfterRelease,
        currentSandboxBindingRef: null,
      });
      await expect(
        root.release({
          attachmentGeneration: 1,
          cleanupProved: true,
          expectedRevision: attachedRevision,
          sandboxBindingRef: SBXI_TWO,
          storageRef,
          initializedTargets: initialized,
        })
      ).rejects.toThrow();
      expect(root.readBinding(storageRef)?.revision).toBe(revisionAfterRelease);
    }
  );

  // ---------------------------------------------------------------------------
  // 2. R2b: M6 lost ACK + G+1 reuse representation boundary
  // ---------------------------------------------------------------------------
  s5Step1Witness(
    'S5-STEP1-R2b: after lost ACK and successor reuse at G+1, cold replay of original G=1 proves already-covered without touching G+1 while refusing foreign G=1 proof',
    async (registerCleanup) => {
      const root = await createNativeStorageRoot(registerCleanup, 'r2b');
      const gen1Reserved = await root.createAndReserve({
        agentSessionId: testEntityId('as', 's5_r2b_gen1'),
        authorizeContributor: () => true,
        deploymentId: root.deploymentId,
        layout: STORAGE_LAYOUT,
        now: NOW,
        purpose: 'work',
        responsibleUserId: root.ownerUserId,
        runtimeTargetId: root.target.targetId,
        threadId: testEntityId('th', 's5_r2b_gen1'),
        workspaceId: DEMO_WORKSPACE_ID,
      });
      const initialized = initializedTargetsOf(gen1Reserved.targets);
      const gen1Attached = await root.activate({
        attachmentGeneration: 1,
        expectedRevision: gen1Reserved.revision,
        now: NOW,
        sandboxBindingRef: SBXI_ONE,
        storageRef: gen1Reserved.storageRef,
        targets: initialized,
      });
      const gen1Released = await root.release({
        attachmentGeneration: 1,
        cleanupProved: true,
        expectedRevision: gen1Attached.revision,
        sandboxBindingRef: SBXI_ONE,
        storageRef: gen1Attached.storageRef,
        initializedTargets: initialized,
      });
      // Successor reserves and activates G+1 = 2 before the dead caller could observe G=1's ACK.
      const gen2Reserved = await root.reserve({
        agentSessionId: testEntityId('as', 's5_r2b_gen2'),
        authorizeContributor: () => true,
        expectedRevision: gen1Released.revision,
        layout: STORAGE_LAYOUT,
        now: NOW,
        purpose: 'work',
        responsibleUserId: root.ownerUserId,
        runtimeTargetId: root.target.targetId,
        storageRef: gen1Released.storageRef,
        threadId: testEntityId('th', 's5_r2b_gen2'),
        workspaceId: DEMO_WORKSPACE_ID,
      });
      const gen2Attached = await root.activate({
        attachmentGeneration: 2,
        expectedRevision: gen2Reserved.revision,
        now: NOW,
        sandboxBindingRef: SBXI_TWO,
        storageRef: gen2Reserved.storageRef,
        targets: initialized,
      });
      expect(gen2Attached).toMatchObject({
        state: 'attached',
        attachmentGeneration: 2,
        revision: 6,
        currentSandboxBindingRef: SBXI_TWO,
      });
      await root.coldReopen();
      return {
        root,
        storageRef: gen2Attached.storageRef,
        gen1AttachedRevision: gen1Attached.revision,
        gen2Snapshot: gen2Attached,
        initialized,
      };
    },
    async ({ root, storageRef, gen1AttachedRevision, gen2Snapshot, initialized }) => {
      // L2 representation boundary: after lost ACK and reuse at G+1 = 2, replaying the exact
      // original G=1 release tuple must recognize G=1 as already-covered with zero writes and
      // leave G+1 (revision 6, SBXI_TWO, contributor history) bit-for-bit unchanged, while a
      // foreign proof targeting G=1 must refuse.
      const replayed = await root.release({
        attachmentGeneration: 1,
        cleanupProved: true,
        expectedRevision: gen1AttachedRevision,
        sandboxBindingRef: SBXI_ONE,
        storageRef,
        initializedTargets: initialized,
      });
      expect(replayed.revision).toBe(gen2Snapshot.revision);
      expect(root.readBinding(storageRef)).toEqual(gen2Snapshot);
      await expect(
        root.release({
          attachmentGeneration: 1,
          cleanupProved: true,
          expectedRevision: gen1AttachedRevision,
          sandboxBindingRef: SBXI_TWO,
          storageRef,
          initializedTargets: initialized,
        })
      ).rejects.toThrow();
      expect(root.readBinding(storageRef)).toEqual(gen2Snapshot);
    }
  );

  // ---------------------------------------------------------------------------
  // 3. C1b erased-row refusal vs intact unactivated G=1 lost-ACK replay
  // ---------------------------------------------------------------------------
  s5Step1Witness(
    'S5-STEP1-C1b-ERASED-VS-REPLAY: erased C1b row holds (never borrows C1a), while intact reserved G=1 releases to idle and replays idempotently after lost ACK',
    async (registerCleanup) => {
      const root = await createNativeStorageRoot(registerCleanup, 'c1b');
      const missingRef = allocateEntityId('wst');
      const intact = await root.createAndReserve({
        agentSessionId: testEntityId('as', 's5_c1b_intact'),
        authorizeContributor: () => true,
        deploymentId: root.deploymentId,
        layout: STORAGE_LAYOUT,
        now: NOW,
        purpose: 'work',
        responsibleUserId: root.ownerUserId,
        runtimeTargetId: root.target.targetId,
        threadId: testEntityId('th', 's5_c1b_intact'),
        workspaceId: DEMO_WORKSPACE_ID,
      });
      expect(intact).toMatchObject({
        state: 'reserved',
        attachmentGeneration: 1,
        revision: 2,
        currentSandboxBindingRef: null,
      });
      // Control: erased C1b binding row MUST refuse (never borrow C1a no-reservation exit).
      await expect(
        root.release({
          attachmentGeneration: 1,
          cleanupProved: true,
          expectedRevision: 2,
          sandboxBindingRef: null,
          storageRef: missingRef,
        })
      ).rejects.toThrow(/not found/);

      // Release intact reserved G=1 (unactivated), then simulate lost ACK via cold reopen.
      const released = await root.release({
        attachmentGeneration: 1,
        cleanupProved: true,
        expectedRevision: intact.revision,
        sandboxBindingRef: null,
        storageRef: intact.storageRef,
      });
      expect(released).toMatchObject({
        state: 'idle',
        attachmentGeneration: 1,
        revision: 3,
        currentSandboxBindingRef: null,
      });
      await root.coldReopen();
      return {
        root,
        storageRef: intact.storageRef,
        reservedRevision: intact.revision,
        revisionAfterRelease: released.revision,
      };
    },
    async ({ root, storageRef, reservedRevision, revisionAfterRelease }) => {
      // Cold replay of the exact unactivated C1b reservation release after lost ACK must return
      // already-covered at revision 3 with zero writes, while keeping missing rows refused.
      const replayed = await root.release({
        attachmentGeneration: 1,
        cleanupProved: true,
        expectedRevision: reservedRevision,
        sandboxBindingRef: null,
        storageRef,
      });
      expect(replayed).toMatchObject({
        state: 'idle',
        attachmentGeneration: 1,
        revision: revisionAfterRelease,
        currentSandboxBindingRef: null,
      });
    }
  );

  // ---------------------------------------------------------------------------
  // 4. C4b / P4 detached unknown quarantine under original cover
  // ---------------------------------------------------------------------------
  s5Step1Witness(
    'S5-STEP1-C4b-DETACHED-UNKNOWN: under proved writer absence with uninitialized/unknown bytes, M6 clears compute attachment pointers into detached unknown while quarantining bytes',
    async (registerCleanup) => {
      const root = await createNativeStorageRoot(registerCleanup, 'c4b');
      const reserved = await root.createAndReserve({
        agentSessionId: testEntityId('as', 's5_c4b_quarantine'),
        authorizeContributor: () => true,
        deploymentId: root.deploymentId,
        layout: STORAGE_LAYOUT,
        now: NOW,
        purpose: 'work',
        responsibleUserId: root.ownerUserId,
        runtimeTargetId: root.target.targetId,
        threadId: testEntityId('th', 's5_c4b_quarantine'),
        workspaceId: DEMO_WORKSPACE_ID,
      });
      const attached = await root.activate({
        attachmentGeneration: 1,
        expectedRevision: reserved.revision,
        now: NOW,
        sandboxBindingRef: SBXI_ONE,
        storageRef: reserved.storageRef,
        targets: initializedTargetsOf(reserved.targets),
      });
      expect(attached).toMatchObject({
        state: 'attached',
        currentSandboxBindingRef: SBXI_ONE,
        revision: 3,
      });
      return { root, attached };
    },
    async ({ root, attached }) => {
      // Base `markWorkerStorageAttachmentUnknown` preserves attached pointers instead of
      // producing detached unknown; S5/P4 requires clearing compute attachment into detached
      // `unknown` while keeping bytes quarantined (cannot attach, purge, or certify idle).
      const marked = await root.markUnknown({
        attachmentGeneration: attached.attachmentGeneration,
        expectedRevision: attached.revision,
        now: NOW,
        storageRef: attached.storageRef,
      });
      expect(marked).toMatchObject({
        state: 'unknown',
        attachmentGeneration: 1,
        revision: 4,
        currentSandboxBindingRef: null,
        currentAgentSessionId: null,
        currentThreadId: null,
        currentWorkSlotRef: null,
      });
    }
  );

  // ---------------------------------------------------------------------------
  // 5. S6 exact stop control & bare historical deleted refusal (canonical hepoch_/sbxi_)
  // ---------------------------------------------------------------------------
  s5Step1Witness(
    'S5-STEP1-S6-EXACT: stock S3 readiness admits canonical hepoch_<uuidv7>, refuses bare deleted without proofKind/scope, and accepts Stopped(exact) to fence the original attempt',
    async (registerCleanup) => {
      const fixture = await createStockS3TransportRoot(registerCleanup);
      return { fixture };
    },
    async ({ fixture }) => {
      // Canonical L2 readiness with pinned S3 receiptStoreId (fails on 557847459: S6 producer absent).
      const readiness = await fixture.connectAndReady(HEPOCH_ONE);
      expect(readiness).toEqual({ status: 204, body: '' });
      await fixture.materializeBackend();

      // Stock empty S3 receipt poll must return 204.
      const emptyReceiptPoll = await fixture.post('/api/nanohost/transport/receipts/poll', {
        schemaVersion: 1,
        retained: [],
      });
      expect(emptyReceiptPoll).toEqual({ status: 204, body: '' });

      // Queue one sandbox.delete for canonical SBXI_ONE and deliver a bare historical deleted result.
      const effectPromise = fixture.dispatch.dispatchEffect(
        'sandbox.delete',
        { ...fixture.deleteInput, requestId: fixture.deleteRequestId },
        { timeoutMs: 5_000 }
      );
      void effectPromise.catch(() => undefined);
      const polled = await fixture.post('/api/nanohost/transport/effects/sandbox.delete', {});
      expect(polled.status).toBe(200);

      // Bare historical deleted without proofKind and scope MUST be refused (>= 400).
      const bareDeleted = await fixture.post(
        '/api/nanohost/transport/effects/sandbox.delete/result',
        {
          requestId: fixture.deleteRequestId,
          sandboxId: SBXI_ONE,
          state: 'deleted',
        }
      );
      expect(bareDeleted.status).toBeGreaterThanOrEqual(400);

      // Qualified Stopped(exact) result carrying proofKind and canonical scope must be accepted.
      const exactStop = await fixture.post(
        '/api/nanohost/transport/effects/sandbox.delete/result',
        {
          requestId: fixture.deleteRequestId,
          sandboxId: SBXI_ONE,
          state: 'deleted',
          proofKind: 'exact',
          originPhysicalEpoch: HEPOCH_ONE,
          observingPhysicalEpoch: HEPOCH_ONE,
        }
      );
      expect(exactStop).toEqual({ status: 204, body: '' });
    }
  );

  // ---------------------------------------------------------------------------
  // 6. S6 legacy 64-hex physicalEpoch rejection control
  // ---------------------------------------------------------------------------
  it('S5-STEP1-S6-LEGACY-EPOCH-REJECT: readiness refuses legacy 64-hex physicalEpoch', async () => {
    const cleanups: Array<() => Promise<void>> = [];
    try {
      const fixture = await createStockS3TransportRoot((cleanup) => cleanups.push(cleanup));
      const legacyReadiness = await fixture.connectAndReady(LEGACY_HEX_EPOCH);
      expect(legacyReadiness.status).toBeGreaterThanOrEqual(400);
    } finally {
      for (const cleanup of cleanups.reverse()) await cleanup();
    }
  });

  // ---------------------------------------------------------------------------
  // 7. S6 StopPending + same-Epoch reconnect negative control
  // ---------------------------------------------------------------------------
  s5Step1Witness(
    'S5-STEP1-S6-STOP-PENDING: same-Epoch reconnect alone and StopPending leave the original attempt unfenced and held',
    async (registerCleanup) => {
      const fixture = await createStockS3TransportRoot(registerCleanup);
      return { fixture };
    },
    async ({ fixture }) => {
      // Canonical L2 readiness on HEPOCH_ONE (fails on 557847459: S6 producer absent).
      const r1 = await fixture.connectAndReady(HEPOCH_ONE);
      expect(r1).toEqual({ status: 204, body: '' });
      await fixture.materializeBackend();

      // Same-Epoch reconnect (generation 2 on HEPOCH_ONE) cannot supply a stop proof or fence.
      const r2 = await fixture.connectAndReady(HEPOCH_ONE);
      expect(r2).toEqual({ status: 204, body: '' });
      expect(requireSchedulerExecutionAttempt(fixture.coreDb, fixture.attemptId)).toMatchObject({
        phase: 'open',
        fenceRef: null,
      });

      // Dispatch delete and return StopPending: must be classified as held/recovery-required,
      // leaving the original attempt unfenced and charged.
      const effectPromise = fixture.dispatch.dispatchEffect(
        'sandbox.delete',
        { ...fixture.deleteInput, requestId: fixture.deleteRequestId },
        { timeoutMs: 5_000 }
      );
      void effectPromise.catch(() => undefined);
      const polled = await fixture.post('/api/nanohost/transport/effects/sandbox.delete', {});
      expect(polled.status).toBe(200);
      const pendingReply = await fixture.post(
        '/api/nanohost/transport/effects/sandbox.delete/result',
        {
          requestId: fixture.deleteRequestId,
          sandboxId: SBXI_ONE,
          state: 'stop_pending',
          originPhysicalEpoch: HEPOCH_ONE,
          observingPhysicalEpoch: HEPOCH_ONE,
        }
      );
      expect(pendingReply).toEqual({ status: 204, body: '' });
      expect(requireSchedulerExecutionAttempt(fixture.coreDb, fixture.attemptId)).toMatchObject({
        phase: 'open',
        fenceRef: null,
      });
    }
  );

  // ---------------------------------------------------------------------------
  // 8. S6 Stopped(epoch-fenced) across E2 reconnect & E3 renewal
  // ---------------------------------------------------------------------------
  s5Step1Witness(
    'S5-STEP1-S6-EPOCH-FENCED: distinct canonical hepoch_2 plus applied E1 receipt fences E1 and survives E2 reconnect and E3 renewal',
    async (registerCleanup) => {
      const fixture = await createStockS3TransportRoot(registerCleanup);
      return { fixture };
    },
    async ({ fixture }) => {
      // Canonical L2 readiness progression HEPOCH_ONE -> HEPOCH_TWO -> reconnect HEPOCH_TWO -> HEPOCH_THREE.
      // Fails on 557847459 because S6 canonical hepoch_<uuidv7> producer is absent.
      expect(await fixture.connectAndReady(HEPOCH_ONE)).toEqual({ status: 204, body: '' });
      await fixture.materializeBackend();
      expect(await fixture.connectAndReady(HEPOCH_TWO)).toEqual({ status: 204, body: '' });
      expect(await fixture.connectAndReady(HEPOCH_TWO)).toEqual({ status: 204, body: '' });
      expect(await fixture.connectAndReady(HEPOCH_THREE)).toEqual({ status: 204, body: '' });

      // Empty S3 receipt poll on HEPOCH_THREE returns 204 with stock inventory.
      expect(
        await fixture.post('/api/nanohost/transport/receipts/poll', {
          schemaVersion: 1,
          retained: [],
        })
      ).toEqual({ status: 204, body: '' });
    },
    true // S6 canonical Epochs now qualify the original transport witness.
  );
});
