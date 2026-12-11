/**
 * S5 Step 2 red witnesses: M6 covering release, participant census, P4 four-guard audit,
 * atomic whole-incarnation retirement, and purge/contributor residual controls.
 *
 * Governing card: s5-invariants.md (Card 2, Guard audit, Release-min residual, Build order step 2).
 *
 * Every witness keeps setup and prerequisite assertions in `beforeAll` so setup defects fail loudly
 * rather than satisfying `it.fails`. Only the deciding S5 assertion runs inside `it.fails`.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readDataRootLayoutMarker } from '../storage/fs-layout.js';
import {
  openAdmittedTestNanoHost,
  readAdmittedTestNanoHost,
  reopenAdmittedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import { DEMO_WORKSPACE_ID, seedDemoWorkspace } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { recordTestNativeRuntimeTarget } from '../test-support/native-environment.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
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
  createNanoHostHarnessRuntime,
  openNanoHostAgentSessionBinding,
  readNanoHostThreadAgentSessionBinding,
} from './nanohost-harness.js';
import {
  type AdmittedWorkerStorageAttachment,
  activateWorkerStorageAttachment,
  admitWorkerStorageContributor,
  createAndReserveWorkerStorageAttachment,
  getWorkerStorageBinding,
  markWorkerStorageAttachmentUnknown,
  markWorkerStoragePurgePending,
  releaseWorkerStorageAttachment,
  reserveWorkerStorageAttachment,
  settleWorkerStoragePurge,
  type WorkerStorageLayout,
} from './worker-storage-bindings.js';

const NOW = '2026-10-15T00:00:00.000Z';
const SBXI_ONE = 'sbxi_019af586-0001-7abc-8123-456789abcdef';
const SBXI_TWO = 'sbxi_019af586-0002-7abc-8123-456789abcdef';
const IMAGE_DIGEST = `sha256:${'1'.repeat(64)}`;

const STORAGE_LAYOUT: WorkerStorageLayout = {
  family: 'openkit-worker',
  version: '1',
  uid: 1000,
  gid: 1000,
  workingDirectory: '/workspace',
  platform: { architecture: 'amd64', os: 'linux' },
  targets: [{ target: '/workspace' }, { target: '/sandbox' }],
};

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

function s5M6Witness<Context>(
  name: string,
  setup: (registerCleanup: (fn: () => Promise<void>) => void) => Promise<Context>,
  decide: (context: Context) => Promise<void> | void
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
    it.fails('satisfies the S5 M6 deciding invariant', async () => {
      await decide(context);
    }, 60_000);
  });
}

async function createM6Root(registerCleanup: (fn: () => Promise<void>) => void, seed: string) {
  const dataRoot = mkdtempSync(join(tmpdir(), `openkit-s5-m6-${seed}-`));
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
    identityId: `nanohost-s5-m6-${seed}`,
    targetId: `nanohost-s5-m6-${seed}`,
  };
  await openAdmittedTestNanoHost(coreDb);
  const readyTarget = await recordTestNativeRuntimeTarget(coreDb, target.targetId, {
    deploymentId: target.deploymentId,
    identityId: target.identityId,
    allocationAt: NOW,
    readyAt: NOW,
  });
  const originPhysicalEpoch = readyTarget.physicalEpoch!;
  const entry = await createTestQueueEntry(coreDb, {
    workspaceId: DEMO_WORKSPACE_ID,
    threadId: testEntityId('th', `s5_m6_entry_${seed}`),
    backendId: 'nanohost',
    queueEntryId: `queue-s5-m6-${seed}`,
    requestedAgentId: 'agent_worker',
    text: 'S5 M6 cover witness fixture.',
    triggerActor: { kind: 'user', id: ownerUserId },
    turnId: testEntityId('tu', `s5_m6_entry_${seed}`),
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
    originPhysicalEpoch,
    get coreDb() {
      return coreDb;
    },
    async coldReopen() {
      await shutdownTestStoreWorker();
      coreDb = createTestCoreDb(dataRoot);
      await reopenAdmittedTestNanoHost(coreDb);
    },
    harnessWriter() {
      return requireTestNanoHostOwner(coreDb);
    },
    createAndReserve(input: Parameters<typeof createAndReserveWorkerStorageAttachment>[1]) {
      return createAndReserveWorkerStorageAttachment(coreDb, input, makeAttachmentOwner());
    },
    admitContributor(input: Parameters<typeof admitWorkerStorageContributor>[1]) {
      return admitWorkerStorageContributor(coreDb, input, makeAttachmentOwner());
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
    markPurgePending(input: Parameters<typeof markWorkerStoragePurgePending>[1]) {
      return markWorkerStoragePurgePending(
        coreDb,
        input,
        requireTestNanoHostOwner(coreDb).reserveStoragePurge
      );
    },
    settlePurge(input: Parameters<typeof settleWorkerStoragePurge>[1]) {
      return settleWorkerStoragePurge(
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
    readThreadBinding(threadId: string) {
      return readAdmittedTestNanoHost(coreDb, (db) =>
        readNanoHostThreadAgentSessionBinding(
          { sqlite: db },
          { workspaceId: DEMO_WORKSPACE_ID, threadId }
        )
      );
    },
  };
}

describe('S5 Step 2: M6 cover, participant census, P4 four-guard audit, and purge controls', () => {
  // ---------------------------------------------------------------------------
  // 1. Single-participant close vs live co-resident peer
  // ---------------------------------------------------------------------------
  s5M6Witness(
    'S5-M6-SINGLE-PARTICIPANT: closing one participant while a sibling holds the incarnation refuses whole Volume release and preserves the sibling claim',
    async (registerCleanup) => {
      const root = await createM6Root(registerCleanup, 'single-participant');
      const threadA = testEntityId('th', 's5_m6_peer_a');
      const threadB = testEntityId('th', 's5_m6_peer_b');
      const sessionA = testEntityId('as', 's5_m6_peer_a');
      const sessionB = testEntityId('as', 's5_m6_peer_b');
      const harnessId = 'harness-s5-m6-peer';

      await createNanoHostHarnessRuntime(root.harnessWriter(), {
        adapterId: 'codex',
        adapterVersion: '1.0.0',
        harnessBindingRef: 'harness-binding-s5-peer',
        harnessCompatibilityKey: '1'.repeat(64),
        harnessInstanceId: harnessId,
        imageDigest: IMAGE_DIGEST,
        originPhysicalEpoch: root.originPhysicalEpoch,
        runtimeTargetId: root.target.targetId,
        sandboxBindingRef: SBXI_ONE,
        sandboxCompatibilityKey: '2'.repeat(64),
        sandboxIntegrationBindingRef: 'integration-s5-peer',
        sandboxRuntimeId: 'sandbox-runtime-s5-peer',
        timestamp: NOW,
      });
      await openNanoHostAgentSessionBinding(root.harnessWriter(), {
        agentSessionCompatibilityKey: '3'.repeat(64),
        agentSessionId: sessionA,
        agentSessionRuntimeBindingId: 'binding-peer-a',
        effectiveSetupGeneration: 1,
        harnessInstanceId: harnessId,
        threadId: threadA,
        timestamp: NOW,
        workspaceId: DEMO_WORKSPACE_ID,
      });
      await openNanoHostAgentSessionBinding(root.harnessWriter(), {
        agentSessionCompatibilityKey: '4'.repeat(64),
        agentSessionId: sessionB,
        agentSessionRuntimeBindingId: 'binding-peer-b',
        effectiveSetupGeneration: 1,
        harnessInstanceId: harnessId,
        threadId: threadB,
        timestamp: NOW,
        workspaceId: DEMO_WORKSPACE_ID,
      });

      const reserved = await root.createAndReserve({
        agentSessionId: sessionA,
        authorizeContributor: () => true,
        deploymentId: root.deploymentId,
        layout: STORAGE_LAYOUT,
        now: NOW,
        purpose: 'work',
        responsibleUserId: root.ownerUserId,
        runtimeTargetId: root.target.targetId,
        threadId: threadA,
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
      const shared = await root.admitContributor({
        authorizeContributor: () => true,
        expectedRevision: attached.revision,
        layout: STORAGE_LAYOUT,
        purpose: 'work',
        responsibleUserId: root.ownerUserId,
        storageRef: attached.storageRef,
        threadId: threadB,
        workspaceId: DEMO_WORKSPACE_ID,
      });
      expect(shared.contributors).toHaveLength(2);
      expect(root.readThreadBinding(threadB)?.agentSessionId).toBe(sessionB);
      return { root, shared, threadB, initialized };
    },
    async ({ root, shared, threadB, initialized }) => {
      // Whole Volume release MUST refuse while sibling Participant B still holds a live
      // runtime binding on SBXI_ONE. Base releaseWorkerStorageAttachment ignores live peers.
      await expect(
        root.release({
          attachmentGeneration: shared.attachmentGeneration,
          cleanupProved: true,
          expectedRevision: shared.revision,
          sandboxBindingRef: SBXI_ONE,
          storageRef: shared.storageRef,
          initializedTargets: initialized,
        })
      ).rejects.toThrow();
      expect(root.readBinding(shared.storageRef)).toMatchObject({
        state: 'attached',
        currentSandboxBindingRef: SBXI_ONE,
      });
      expect(root.readThreadBinding(threadB)).not.toBeNull();
    }
  );

  // ---------------------------------------------------------------------------
  // 2. Complete census including historical contributors + replay proof
  // ---------------------------------------------------------------------------
  s5M6Witness(
    'S5-M6-CENSUS-HISTORICAL-CONTRIBUTOR: whole retirement preserves historical contributors and retains original covering proof across cold reopen',
    async (registerCleanup) => {
      const root = await createM6Root(registerCleanup, 'hist-contrib');
      const threadA = testEntityId('th', 's5_m6_hist_a');
      const threadB = testEntityId('th', 's5_m6_hist_b');
      const reserved = await root.createAndReserve({
        agentSessionId: testEntityId('as', 's5_m6_hist_a'),
        authorizeContributor: () => true,
        deploymentId: root.deploymentId,
        layout: STORAGE_LAYOUT,
        now: NOW,
        purpose: 'work',
        responsibleUserId: root.ownerUserId,
        runtimeTargetId: root.target.targetId,
        threadId: threadA,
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
      const withPeerContributor = await root.admitContributor({
        authorizeContributor: () => true,
        expectedRevision: attached.revision,
        layout: STORAGE_LAYOUT,
        purpose: 'work',
        responsibleUserId: root.ownerUserId,
        storageRef: attached.storageRef,
        threadId: threadB,
        workspaceId: DEMO_WORKSPACE_ID,
      });
      const released = await root.release({
        attachmentGeneration: 1,
        cleanupProved: true,
        expectedRevision: withPeerContributor.revision,
        sandboxBindingRef: SBXI_ONE,
        storageRef: withPeerContributor.storageRef,
        initializedTargets: initialized,
      });
      expect(released.contributors).toHaveLength(2);
      await root.coldReopen();
      return {
        root,
        storageRef: released.storageRef,
        preReleaseRevision: withPeerContributor.revision,
        releasedRevision: released.revision,
        initialized,
      };
    },
    async ({ root, storageRef, preReleaseRevision, releasedRevision, initialized }) => {
      // Cold replay of exact whole-incarnation retirement must recognize already-covered
      // without changing revision or dropping historical contributors.
      const replayed = await root.release({
        attachmentGeneration: 1,
        cleanupProved: true,
        expectedRevision: preReleaseRevision,
        sandboxBindingRef: SBXI_ONE,
        storageRef,
        initializedTargets: initialized,
      });
      expect(replayed.revision).toBe(releasedRevision);
      expect(replayed.contributors).toHaveLength(2);
    }
  );

  // ---------------------------------------------------------------------------
  // 3. P4 Guard 2 & 3: unknown bytes without proved initialized inspection cannot certify idle
  // ---------------------------------------------------------------------------
  s5M6Witness(
    'S5-M6-P4-GUARD-UNKNOWN-NO-IDLE-CERTIFICATION: covering an unknown binding without verified initialized target proof must not certify the Volume idle',
    async (registerCleanup) => {
      const root = await createM6Root(registerCleanup, 'p4-no-idle');
      const reserved = await root.createAndReserve({
        agentSessionId: testEntityId('as', 's5_m6_p4_noidle'),
        authorizeContributor: () => true,
        deploymentId: root.deploymentId,
        layout: STORAGE_LAYOUT,
        now: NOW,
        purpose: 'work',
        responsibleUserId: root.ownerUserId,
        runtimeTargetId: root.target.targetId,
        threadId: testEntityId('th', 's5_m6_p4_noidle'),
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
      const unknown = await root.markUnknown({
        attachmentGeneration: 1,
        expectedRevision: attached.revision,
        now: NOW,
        storageRef: attached.storageRef,
      });
      expect(unknown.state).toBe('unknown');
      return { root, unknown };
    },
    async ({ root, unknown }) => {
      // Without fresh authenticated initialized-target inspection (initializedTargets omitted),
      // M6 MUST NOT certify an `unknown` binding into `idle` (bytes stay quarantined).
      const after = await root
        .release({
          attachmentGeneration: 1,
          cleanupProved: true,
          expectedRevision: unknown.revision,
          sandboxBindingRef: SBXI_ONE,
          storageRef: unknown.storageRef,
        })
        .catch(() => root.readBinding(unknown.storageRef));
      expect(after?.state).not.toBe('idle');
    }
  );

  // ---------------------------------------------------------------------------
  // 4. P4 Guard 3: detached unknown frees compute while blocking attach & purge
  // ---------------------------------------------------------------------------
  s5M6Witness(
    'S5-M6-P4-GUARD-DETACHED-UNKNOWN-QUARANTINE: P4 detached unknown clears current pointers while refusing reattachment and purge',
    async (registerCleanup) => {
      const root = await createM6Root(registerCleanup, 'p4-quarantine');
      const reserved = await root.createAndReserve({
        agentSessionId: testEntityId('as', 's5_m6_p4_q'),
        authorizeContributor: () => true,
        deploymentId: root.deploymentId,
        layout: STORAGE_LAYOUT,
        now: NOW,
        purpose: 'work',
        responsibleUserId: root.ownerUserId,
        runtimeTargetId: root.target.targetId,
        threadId: testEntityId('th', 's5_m6_p4_q'),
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
      return { root, attached };
    },
    async ({ root, attached }) => {
      // Transitioning into detached unknown must clear all compute attachment pointers while
      // blocking both reattachment (reserve) and purge (purge-pending).
      const detached = await root.markUnknown({
        attachmentGeneration: 1,
        expectedRevision: attached.revision,
        now: NOW,
        storageRef: attached.storageRef,
      });
      expect(detached).toMatchObject({
        state: 'unknown',
        currentSandboxBindingRef: null,
        currentAgentSessionId: null,
        currentThreadId: null,
        currentWorkSlotRef: null,
      });
      await expect(
        root.reserve({
          agentSessionId: testEntityId('as', 's5_m6_p4_q_next'),
          authorizeContributor: () => true,
          expectedRevision: detached.revision,
          layout: STORAGE_LAYOUT,
          now: NOW,
          purpose: 'work',
          responsibleUserId: root.ownerUserId,
          runtimeTargetId: root.target.targetId,
          storageRef: detached.storageRef,
          threadId: testEntityId('th', 's5_m6_p4_q_next'),
          workspaceId: DEMO_WORKSPACE_ID,
        })
      ).rejects.toThrow();
      await expect(
        root.markPurgePending({
          authorizePurge: () => true,
          expectedRevision: detached.revision,
          hasSurvivingReferences: () => false,
          now: NOW,
          storageRef: detached.storageRef,
        })
      ).rejects.toThrow();
    }
  );

  // ---------------------------------------------------------------------------
  // 5. P4 Guard 4: unactivated reserved binding refuses foreign sandboxBindingRef
  // ---------------------------------------------------------------------------
  s5M6Witness(
    'S5-M6-P4-GUARD-UNACTIVATED-FOREIGN-REF: releasing an unactivated reserved binding with a foreign non-null sandboxBindingRef must refuse',
    async (registerCleanup) => {
      const root = await createM6Root(registerCleanup, 'p4-unactivated');
      const reserved = await root.createAndReserve({
        agentSessionId: testEntityId('as', 's5_m6_p4_unact'),
        authorizeContributor: () => true,
        deploymentId: root.deploymentId,
        layout: STORAGE_LAYOUT,
        now: NOW,
        purpose: 'work',
        responsibleUserId: root.ownerUserId,
        runtimeTargetId: root.target.targetId,
        threadId: testEntityId('th', 's5_m6_p4_unact'),
        workspaceId: DEMO_WORKSPACE_ID,
      });
      expect(reserved).toMatchObject({
        state: 'reserved',
        currentSandboxBindingRef: null,
        attachmentGeneration: 1,
      });
      return { root, reserved };
    },
    async ({ root, reserved }) => {
      // Base worker-storage-binding-records.ts:575 skips sandboxBindingRef equality when
      // state === 'reserved', allowing a foreign SBXI_TWO proof to release an unactivated row!
      await expect(
        root.release({
          attachmentGeneration: 1,
          cleanupProved: true,
          expectedRevision: reserved.revision,
          sandboxBindingRef: SBXI_TWO,
          storageRef: reserved.storageRef,
        })
      ).rejects.toThrow();
      expect(root.readBinding(reserved.storageRef)?.state).toBe('reserved');
    }
  );

  // ---------------------------------------------------------------------------
  // 6. Atomic whole-incarnation retirement across Sandbox runtime + Volume
  // ---------------------------------------------------------------------------
  s5M6Witness(
    'S5-M6-WHOLE-RETIRE-ATOMIC: whole-incarnation cover clears the Sandbox runtime placement and Volume attachment together in one M6 Native transaction',
    async (registerCleanup) => {
      const root = await createM6Root(registerCleanup, 'atomic-retire');
      const threadA = testEntityId('th', 's5_m6_atomic');
      const sessionA = testEntityId('as', 's5_m6_atomic');
      await createNanoHostHarnessRuntime(root.harnessWriter(), {
        adapterId: 'codex',
        adapterVersion: '1.0.0',
        harnessBindingRef: 'harness-binding-s5-atomic',
        harnessCompatibilityKey: '5'.repeat(64),
        harnessInstanceId: 'harness-s5-m6-atomic',
        imageDigest: IMAGE_DIGEST,
        originPhysicalEpoch: root.originPhysicalEpoch,
        runtimeTargetId: root.target.targetId,
        sandboxBindingRef: SBXI_ONE,
        sandboxCompatibilityKey: '6'.repeat(64),
        sandboxIntegrationBindingRef: 'integration-s5-atomic',
        sandboxRuntimeId: 'sandbox-runtime-s5-atomic',
        timestamp: NOW,
      });
      await openNanoHostAgentSessionBinding(root.harnessWriter(), {
        agentSessionCompatibilityKey: '7'.repeat(64),
        agentSessionId: sessionA,
        agentSessionRuntimeBindingId: 'binding-s5-atomic',
        effectiveSetupGeneration: 1,
        harnessInstanceId: 'harness-s5-m6-atomic',
        threadId: threadA,
        timestamp: NOW,
        workspaceId: DEMO_WORKSPACE_ID,
      });
      const reserved = await root.createAndReserve({
        agentSessionId: sessionA,
        authorizeContributor: () => true,
        deploymentId: root.deploymentId,
        layout: STORAGE_LAYOUT,
        now: NOW,
        purpose: 'work',
        responsibleUserId: root.ownerUserId,
        runtimeTargetId: root.target.targetId,
        threadId: threadA,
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
      return { root, attached, threadA, initialized };
    },
    async ({ root, attached, threadA, initialized }) => {
      // Base releaseWorkerStorageAttachment mutates only worker_storage_bindings, leaving the
      // live Sandbox/Harness runtime binding active on SBXI_ONE in the same Native DB.
      await root.release({
        attachmentGeneration: 1,
        cleanupProved: true,
        expectedRevision: attached.revision,
        sandboxBindingRef: SBXI_ONE,
        storageRef: attached.storageRef,
        initializedTargets: initialized,
      });
      expect(root.readBinding(attached.storageRef)?.state).toBe('idle');
      expect(root.readThreadBinding(threadA)).toBeNull();
    }
  );

  // ---------------------------------------------------------------------------
  // 7. Residual purge/contributor controls (characterization of guarded base rules)
  // ---------------------------------------------------------------------------
  it('S5-M6-PURGE-RESIDUAL-CONTROLS: rejects stale revision, unauthorized purge, attached purge, and keeps faulted post-purge unknown non-purged', async () => {
    const cleanups: Array<() => Promise<void>> = [];
    try {
      const root = await createM6Root((fn) => cleanups.push(fn), 'purge-controls');
      const reserved = await root.createAndReserve({
        agentSessionId: testEntityId('as', 's5_m6_purge'),
        authorizeContributor: () => true,
        deploymentId: root.deploymentId,
        layout: STORAGE_LAYOUT,
        now: NOW,
        purpose: 'work',
        responsibleUserId: root.ownerUserId,
        runtimeTargetId: root.target.targetId,
        threadId: testEntityId('th', 's5_m6_purge'),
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
      // Attached binding cannot enter purge-pending.
      await expect(
        root.markPurgePending({
          authorizePurge: () => true,
          expectedRevision: attached.revision,
          hasSurvivingReferences: () => false,
          now: NOW,
          storageRef: attached.storageRef,
        })
      ).rejects.toThrow(/surviving reference|attachment/);

      const idle = await root.release({
        attachmentGeneration: 1,
        cleanupProved: true,
        expectedRevision: attached.revision,
        sandboxBindingRef: SBXI_ONE,
        storageRef: attached.storageRef,
        initializedTargets: initialized,
      });

      // Unauthorized purge refuses.
      await expect(
        root.markPurgePending({
          authorizePurge: () => false,
          expectedRevision: idle.revision,
          hasSurvivingReferences: () => false,
          now: NOW,
          storageRef: idle.storageRef,
        })
      ).rejects.toThrow(/not authorized/);

      // Stale revision refuses.
      await expect(
        root.markPurgePending({
          authorizePurge: () => true,
          expectedRevision: idle.revision - 1,
          hasSurvivingReferences: () => false,
          now: NOW,
          storageRef: idle.storageRef,
        })
      ).rejects.toThrow(/revision changed/);

      // Valid purge-pending followed by unknown outcome keeps purgedAt === null and blocks reuse.
      const pending = await root.markPurgePending({
        authorizePurge: () => true,
        expectedRevision: idle.revision,
        hasSurvivingReferences: () => false,
        now: NOW,
        storageRef: idle.storageRef,
      });
      const settledUnknown = await root.settlePurge({
        expectedRevision: pending.revision,
        now: NOW,
        outcome: 'unknown',
        storageRef: pending.storageRef,
      });
      expect(settledUnknown).toMatchObject({
        state: 'unknown',
        purgedAt: null,
        currentSandboxBindingRef: null,
      });
      // Cannot re-reserve or re-purge an unknown post-purge association.
      await expect(
        root.markPurgePending({
          authorizePurge: () => true,
          expectedRevision: settledUnknown.revision,
          hasSurvivingReferences: () => false,
          now: NOW,
          storageRef: settledUnknown.storageRef,
        })
      ).rejects.toThrow(/surviving reference|attachment/);
    } finally {
      for (const fn of cleanups.reverse()) await fn();
    }
  }, 60_000);
});
