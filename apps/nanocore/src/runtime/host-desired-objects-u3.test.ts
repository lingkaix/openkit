// openkit-test-platform: posix

import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { allocateEntityId, canonicalJsonText } from '@openkit/protocol';
import { HostObjectInventorySchema, type HostSandboxObjectSpec } from '@openkit/worker-protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import { commandInputHash } from '../storage/control-store-input.js';
import { getControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { serverStoragePath } from '../storage/db.js';
import { readDataRootLayoutMarker } from '../storage/fs-layout.js';
import { applyMigrations } from '../storage/migrate.js';
import { ControlNanoHostDesiredObjectsInputSchema } from '../storage/nanohost-desired-objects-codecs.js';
import {
  type AdmittedNanoHostTransportStorage,
  transitionAdmittedNanoHostRuntimeTarget,
} from '../storage/nanohost-transport-owner.js';
import {
  armU3DesiredInsertFault,
  disarmU3DesiredInsertFault,
  readU3DesiredObject,
  readU3DesiredSet,
  readU3ExecutionRootPresence,
  readU3ExecutionStepState,
  seedU3StoppedSandboxRuntimeRecord,
  writeU3RetirementInspectionStep,
} from '../storage/test-support/host-desired-objects-u3.fixture.js';
import { nativeProductScope } from '../storage/workspace-file-records.js';
import {
  currentAdmittedTestNanoHostStorage,
  openAdmittedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import { imageContext } from '../test-support/image-intent-context.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { recordTestNativeRuntimeTarget } from '../test-support/native-environment.js';
import { writeOpenCoreIdleDeleteIntent } from '../test-support/open-core-idle-delete.js';
import { createModeledNanoHostObjectExchange } from '../test-support/stock-nanohost-peer.js';
import {
  closeTestCoreDb,
  createTestCoreDb,
  createTestStore,
  disposeTestStore,
} from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { publishCoreJournal } from './core-journal-owner.js';
import { localCoreJournalIntent, readCoreIdleDeleteReceipt } from './core-journal-records.js';
import {
  bindSchedulerExecutionAttemptSession,
  createSchedulerExecutionAttempt,
  finalizeSchedulerExecutionAttemptInput,
  markSchedulerExecutionAttemptClosing,
} from './execution-attempt-records.js';
import {
  CORE_SANDBOX_ALLOCATION_EXECUTION_DEFINITION,
  CORE_WORKSPACE_RECOVERY_EXECUTION_DEFINITION,
  readExecutionJournalInvocation,
  readExecutionJournalLinkedInspections,
  readExecutionJournalRoot,
  retirementInspectionRef,
} from './execution-journal.js';
import { workerEnvironmentEffectRequestId } from './nanohost-effect-identity.js';
import { createNanoHostObjectExchange } from './nanohost-object-exchange.js';

const TEST_EPOCH = 'hepoch_01950000-0000-7000-8000-000000000099';
// Same receipt store recordTestNativeRuntimeTarget writes when it marks the target ready.
const TEST_STORE = 'b'.repeat(64);
const TEST_DIGEST = `sha256:${'c'.repeat(64)}`;
const SRC_ROOT = fileURLToPath(new URL('../', import.meta.url));

const tempDirs: string[] = [];

function rememberTemp(dir: string): void {
  tempDirs.push(realpathSync(dir));
}

// The worker's Host tenure read uses the first admitted NanoHost in the process.
// Close that registration before the next test opens another, or later writes see a stale file.
afterEach(async () => {
  const worker = getControlStoreWorkerClient();
  while (tempDirs.length > 0) {
    const root = tempDirs.pop();
    if (!root) continue;
    await worker
      .close(`server-owner:${serverStoragePath(root, 'nanohost')}`)
      .catch(() => undefined);
    await worker
      .close(`core:${nativeProductScope(root, { kind: 'server' }).path}`)
      .catch(() => undefined);
    if (existsSync(root)) rmSync(root, { recursive: true, force: true });
  }
});

function admitReadyConnection(
  storage: AdmittedNanoHostTransportStorage,
  readiness: {
    readonly connectionId: string;
    readonly targetId: string;
    readonly identityId: string;
    readonly deploymentId: string;
    readonly connectionGeneration: number;
    readonly physicalEpoch: string;
    readonly receiptStoreId: string;
  }
) {
  const barrier = storage.publicationBarrier;
  if (!barrier) throw new Error('Ready Host admission has no publication barrier.');
  barrier.registerActiveConnection({
    connectionId: readiness.connectionId,
    targetId: readiness.targetId,
    identityId: readiness.identityId,
    deploymentId: readiness.deploymentId,
    connectionGeneration: readiness.connectionGeneration,
    physicalEpoch: readiness.physicalEpoch,
    receiptStoreId: readiness.receiptStoreId,
  });
}

async function openSandboxAttempt(
  coreDb: ReturnType<typeof createTestCoreDb>,
  binding: { readonly packageSnapshotId: string; readonly sandboxBindingRef: string }
) {
  const store = createTestStore({ dataRoot: coreDb.dataRoot });
  const ownerUserId = ensureLocalUser(coreDb);
  const { id: workspaceId } = await store.createWorkspace('U3 sandbox attempt');
  recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId });
  const { id: threadId } = await store.createThread(workspaceId, 'U3 sandbox thread');
  const admission = createSchedulerAdmissionEntry(coreDb, {
    workspaceId,
    threadId,
    turnId: allocateEntityId('tu'),
    queueEntryId: `queue-${workspaceId}-${randomUUID().slice(0, 8)}`,
    backendId: 'nanohost',
    triggerActor: { kind: 'user', id: ownerUserId },
    inputRef: {
      owner: { kind: 'workspace', workspaceId },
      inputId: 'in_u3_witness',
      digest: '1'.repeat(64),
    },
    requestedAgentId: 'agent_worker',
  });
  const { attemptId } = createSchedulerExecutionAttempt(coreDb, {
    entry: admission,
    preparationInput: {},
  });
  bindSchedulerExecutionAttemptSession(coreDb, {
    attemptId,
    launchId: allocateEntityId('launch'),
  });
  finalizeSchedulerExecutionAttemptInput(coreDb, {
    attemptId,
    inputRef: binding.packageSnapshotId,
    bindingRef: binding.sandboxBindingRef,
  });
  return { attemptId };
}

function finishSandboxAttempt(
  coreDb: ReturnType<typeof createTestCoreDb>,
  attemptId: string,
  binding: { readonly packageSnapshotId: string; readonly sandboxBindingRef: string }
) {
  bindSchedulerExecutionAttemptSession(coreDb, {
    attemptId,
    launchId: allocateEntityId('launch'),
  });
  finalizeSchedulerExecutionAttemptInput(coreDb, {
    attemptId,
    inputRef: binding.packageSnapshotId,
    bindingRef: binding.sandboxBindingRef,
  });
}

function makeSandboxSpec(
  incarnationId: string,
  deleteRequestId: string,
  attemptId = 'att_u3_1'
): HostSandboxObjectSpec {
  return {
    incarnationId,
    sandboxId: incarnationId,
    attemptId,
    leaseId: attemptId,
    packageSnapshotId: 'pkg_u3',
    backendSessionId: incarnationId,
    originPhysicalEpoch: TEST_EPOCH,
    createRequestId: '1'.repeat(64),
    deleteRequestId,
    imageDigest: TEST_DIGEST,
    sandboxBindingRef: `bind-${incarnationId}`,
    sandboxIntegrationBindingRef: `int-${incarnationId}`,
    policyIntent: {},
    storage: {
      attachmentGeneration: 1,
      layoutDigest: TEST_DIGEST,
      scopeDigest: TEST_DIGEST,
      storageRef: `wst_${incarnationId}`,
      targets: [{ target: '/openkit/threads', volumeRef: `vol_${incarnationId}` }],
    },
  };
}

describe('W1-U3 deciding invariants: discharge only inside owner transaction', () => {
  it('S7 a never_started after the Host reported the object does not fail the exchange', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'openkit-u3-contact-'));
    rememberTemp(dir);
    const coreDb = createTestCoreDb(dir);
    applyMigrations(coreDb);
    const { deploymentId } = readDataRootLayoutMarker(dir);
    try {
      const targetId = 'host-u3-contact';
      const conn = {};
      let leaseRenewals = 0;
      const runtimeTarget = await recordTestNativeRuntimeTarget(coreDb, targetId, {
        deploymentId,
        identityId: targetId,
        physicalEpoch: TEST_EPOCH,
      });
      const nativeStorage = currentAdmittedTestNanoHostStorage(coreDb);
      if (!nativeStorage) throw new Error(`NanoHost admission missing for ${targetId}`);
      const readiness = {
        targetId: runtimeTarget.targetId,
        identityId: runtimeTarget.identityId,
        deploymentId: runtimeTarget.deploymentId,
        connectionGeneration: runtimeTarget.connectionGeneration,
        connectionId: randomUUID(),
        physicalEpoch: runtimeTarget.physicalEpoch ?? TEST_EPOCH,
        receiptStoreId: runtimeTarget.receiptStoreId ?? TEST_STORE,
        nativeStorage,
      };
      admitReadyConnection(nativeStorage, readiness);
      const exchange = createNanoHostObjectExchange({
        requireExchangeReadiness: () => readiness,
        readCurrentReadiness: () => readiness,
        readFallbackTargetId: () => targetId,
        readNativeStorage: () => nativeStorage,
        readCoreDb: () => coreDb,
        onHealthySync: () => {
          leaseRenewals += 1;
        },
        readSettledPreparedImage: async () => null,
        settlePreparedImage: async () => {},
        createNotEnqueuedError: (_op, _id, message) => new Error(message),
      });

      const s1 = 'sbxi_01950000-0000-7000-8000-000000000301';
      const delId = 'a'.repeat(64);
      const { attemptId } = await openSandboxAttempt(coreDb, {
        packageSnapshotId: 'pkg_u3',
        sandboxBindingRef: `bind-${s1}`,
      });
      await exchange.admitSandboxObject({ spec: makeSandboxSpec(s1, delId, attemptId) });

      // Sync 1: Emit rev 1 (Run) to Host so appliedRevision=1 is within Core's Epoch sent bound (B-R3).
      const emitRun = HostObjectInventorySchema.parse({
        schemaVersion: 1,
        session: {
          physicalEpoch: TEST_EPOCH,
          connectionGeneration: runtimeTarget.connectionGeneration,
          receiptStoreId: TEST_STORE,
        },
        seq: 1,
        appliedRevision: 0,
        health: { status: 'healthy', ownerReviewLagMs: 0 },
        objects: [],
      });
      await exchange.exchange(conn, Buffer.from(JSON.stringify(emitRun), 'utf8'));
      expect(leaseRenewals).toBe(1);

      // Sync 2: Sandbox is running -> ever_contacted becomes true (contactLevel 2).
      const sync1 = HostObjectInventorySchema.parse({
        schemaVersion: 1,
        session: {
          physicalEpoch: TEST_EPOCH,
          connectionGeneration: runtimeTarget.connectionGeneration,
          receiptStoreId: TEST_STORE,
        },
        seq: 2,
        appliedRevision: 1,
        health: { status: 'healthy', ownerReviewLagMs: 0 },
        objects: [
          {
            id: s1,
            kind: 'sandbox',
            phase: 'running',
            attempt: 1,
            facts: { bridgeOpen: true, outcomeDigest: TEST_DIGEST },
          },
        ],
      });
      await exchange.exchange(conn, Buffer.from(JSON.stringify(sync1), 'utf8'));
      expect(readU3DesiredObject(coreDb, targetId, s1)?.everContacted).toBe(true);
      expect(leaseRenewals).toBe(2);

      await exchange.withdrawSandboxObject({ incarnationId: s1, deleteRequestId: delId });
      const before = readU3DesiredObject(coreDb, targetId, s1);
      const revBefore = readU3DesiredSet(coreDb, targetId).revision;
      expect(before?.want).toBe('absent');

      // Sync 3: Core emits revBefore (want=absent) so Host can claim appliedRevision=revBefore.
      const emitAbsent = HostObjectInventorySchema.parse({
        schemaVersion: 1,
        session: {
          physicalEpoch: TEST_EPOCH,
          connectionGeneration: runtimeTarget.connectionGeneration,
          receiptStoreId: TEST_STORE,
        },
        seq: 3,
        appliedRevision: 1,
        health: { status: 'healthy', ownerReviewLagMs: 0 },
        objects: [
          {
            id: s1,
            kind: 'sandbox',
            phase: 'running',
            attempt: 1,
            facts: { bridgeOpen: true, outcomeDigest: TEST_DIGEST },
          },
        ],
      });
      const sentAbsent = await exchange.exchange(
        conn,
        Buffer.from(JSON.stringify(emitAbsent), 'utf8')
      );
      expect(sentAbsent.revision).toBe(revBefore);
      expect(leaseRenewals).toBe(3);

      // Sync 4: never_started after the Host already reported this object is a per-object non-proof.
      const forgedSync2 = HostObjectInventorySchema.parse({
        schemaVersion: 1,
        session: {
          physicalEpoch: TEST_EPOCH,
          connectionGeneration: runtimeTarget.connectionGeneration,
          receiptStoreId: TEST_STORE,
        },
        seq: 4,
        appliedRevision: revBefore,
        health: { status: 'healthy', ownerReviewLagMs: 0 },
        objects: [{ id: s1, kind: 'sandbox', phase: 'absent', proof: { kind: 'never_started' } }],
      });
      const refused = await exchange.exchange(
        conn,
        Buffer.from(JSON.stringify(forgedSync2), 'utf8')
      );
      expect(refused.revision).toBe(revBefore);

      // B-P2 records the non-proof once and preserves the last accepted status.
      const afterRefusal = readU3DesiredObject(coreDb, targetId, s1);
      expect(afterRefusal?.settlementMeta?.refusedEvidence).toMatchObject([
        { seq: 4, reason: expect.any(String) },
      ]);
      expect(afterRefusal?.lastStatus).toEqual(before?.lastStatus);
      expect(afterRefusal?.want).toBe('absent');
      expect(afterRefusal?.settledAt).toBeNull();
      expect(afterRefusal?.forgottenAt).toBeNull();
      expect(readU3DesiredSet(coreDb, targetId).revision).toBe(revBefore);
      expect(leaseRenewals).toBe(4);

      // The next sequence's exact_stop still discharges want->forget and bumps rev once.
      const validSync2 = HostObjectInventorySchema.parse({
        schemaVersion: 1,
        session: {
          physicalEpoch: TEST_EPOCH,
          connectionGeneration: runtimeTarget.connectionGeneration,
          receiptStoreId: TEST_STORE,
        },
        seq: 5,
        appliedRevision: revBefore,
        health: { status: 'healthy', ownerReviewLagMs: 0 },
        objects: [
          {
            id: s1,
            kind: 'sandbox',
            phase: 'absent',
            proof: {
              kind: 'exact_stop',
              incarnationId: s1,
              sandboxId: s1,
              originPhysicalEpoch: TEST_EPOCH,
              observingPhysicalEpoch: TEST_EPOCH,
              writerObservation: {},
            },
          },
        ],
      });
      const desired = await exchange.exchange(
        conn,
        Buffer.from(JSON.stringify(validSync2), 'utf8')
      );
      expect(desired.revision).toBe(revBefore + 1);
      expect(desired.objects[0]).toMatchObject({ id: s1, want: 'forget' });
      expect(leaseRenewals).toBe(5);
    } finally {
      await disposeTestStore(dir);
      closeTestCoreDb(coreDb);
    }
  });

  it('S2 a mark-zero withdrawal forgets and cancels, and a late exact_stop leaves that step without a receipt', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'openkit-u3-a5a6-'));
    rememberTemp(dir);
    const coreDb = createTestCoreDb(dir);
    applyMigrations(coreDb);
    const { deploymentId } = readDataRootLayoutMarker(dir);
    try {
      const targetId = 'host-u3-a5a6';
      const conn = {};
      let leaseRenewals = 0;
      const runtimeTarget = await recordTestNativeRuntimeTarget(coreDb, targetId, {
        deploymentId,
        identityId: targetId,
        physicalEpoch: TEST_EPOCH,
      });
      const nativeStorage = currentAdmittedTestNanoHostStorage(coreDb);
      if (!nativeStorage) throw new Error(`NanoHost admission missing for ${targetId}`);
      const readiness = {
        targetId: runtimeTarget.targetId,
        identityId: runtimeTarget.identityId,
        deploymentId: runtimeTarget.deploymentId,
        connectionGeneration: runtimeTarget.connectionGeneration,
        connectionId: randomUUID(),
        physicalEpoch: runtimeTarget.physicalEpoch ?? TEST_EPOCH,
        receiptStoreId: runtimeTarget.receiptStoreId ?? TEST_STORE,
        nativeStorage,
      };
      admitReadyConnection(nativeStorage, readiness);
      const exchange = createNanoHostObjectExchange({
        requireExchangeReadiness: () => readiness,
        readCurrentReadiness: () => readiness,
        readFallbackTargetId: () => targetId,
        readNativeStorage: () => nativeStorage,
        readCoreDb: () => coreDb,
        onHealthySync: () => {
          leaseRenewals += 1;
        },
        readSettledPreparedImage: async () => null,
        settlePreparedImage: async () => {},
        createNotEnqueuedError: (_op, _id, message) => new Error(message),
      });

      const s1 = 'sbxi_01950000-0000-7000-8000-000000000302';
      const delId = 'b'.repeat(64);
      const attemptId = 'attempt_01950000-0000-7000-8000-000000000302';
      const spec = makeSandboxSpec(s1, delId, attemptId);
      // The idle-delete step is open before the mark-zero withdrawal, so that withdrawal can settle it.
      await writeOpenCoreIdleDeleteIntent(coreDb, {
        physicalEpoch: TEST_EPOCH,
        targetId,
        deploymentId,
        incarnationId: s1,
        deleteRequestId: delId,
        attemptId,
        sandboxBindingRef: spec.sandboxBindingRef,
      });
      finishSandboxAttempt(coreDb, attemptId, {
        packageSnapshotId: spec.packageSnapshotId,
        sandboxBindingRef: spec.sandboxBindingRef,
      });
      await exchange.admitSandboxObject({ spec });
      // Withdraw WITHOUT setting idleDeleteReceiptRequired in settlementMeta (R5 A5 #2 + A6).
      await exchange.withdrawSandboxObject({ incarnationId: s1, deleteRequestId: delId });
      const revBefore = readU3DesiredSet(coreDb, targetId).revision;
      const withdrawn = readU3DesiredObject(coreDb, targetId, s1);
      expect(withdrawn?.everContacted).toBe(false);
      // S2: mark 0 goes straight to forget and cancels the step.
      expect(withdrawn?.want).toBe('forget');
      expect(readU3ExecutionStepState(coreDb, `idle-cleanup:${delId}`, `effect:${delId}`)).toBe(
        'cancelled'
      );

      // Sync 1: Emit revBefore (want=forget) so appliedRevision=revBefore is within the Epoch sent bound (B-R3).
      // Sending Forget for a mark-0 object keeps everContacted=false and stamps forgetSentRevision.
      const emitForget = HostObjectInventorySchema.parse({
        schemaVersion: 1,
        session: {
          physicalEpoch: TEST_EPOCH,
          connectionGeneration: runtimeTarget.connectionGeneration,
          receiptStoreId: TEST_STORE,
        },
        seq: 1,
        appliedRevision: 0,
        health: { status: 'healthy', ownerReviewLagMs: 0 },
        objects: [],
      });
      const emittedForget = await exchange.exchange(
        conn,
        Buffer.from(JSON.stringify(emitForget), 'utf8')
      );
      expect(emittedForget.revision).toBe(revBefore);
      expect(leaseRenewals).toBe(1);
      const beforeLate = readU3DesiredObject(coreDb, targetId, s1);
      expect(beforeLate?.everContacted).toBe(false);
      expect(beforeLate?.want).toBe('forget');

      // Sync 2: Late never_started on a Forget row does not fail the exchange, leaves the whole Forget row
      // completely unchanged (SUP-MAIN-RED-HDO-P-1216 / W1 7799200a3), and renews once.
      const forgedNeverStarted = HostObjectInventorySchema.parse({
        schemaVersion: 1,
        session: {
          physicalEpoch: TEST_EPOCH,
          connectionGeneration: runtimeTarget.connectionGeneration,
          receiptStoreId: TEST_STORE,
        },
        seq: 2,
        appliedRevision: revBefore,
        health: { status: 'healthy', ownerReviewLagMs: 0 },
        objects: [{ id: s1, kind: 'sandbox', phase: 'absent', proof: { kind: 'never_started' } }],
      });
      const refused = await exchange.exchange(
        conn,
        Buffer.from(JSON.stringify(forgedNeverStarted), 'utf8')
      );
      expect(refused.revision).toBe(revBefore);
      const afterRefusal = readU3DesiredObject(coreDb, targetId, s1);
      expect(afterRefusal).toEqual(beforeLate);
      expect(afterRefusal?.settlementMeta).toEqual(beforeLate?.settlementMeta);
      expect(afterRefusal?.lastStatus).toEqual(beforeLate?.lastStatus);
      expect(afterRefusal?.want).toBe('forget');
      expect(readU3ExecutionStepState(coreDb, `idle-cleanup:${delId}`, `effect:${delId}`)).toBe(
        'cancelled'
      );
      expect(readU3DesiredSet(coreDb, targetId).revision).toBe(revBefore);
      expect(leaseRenewals).toBe(2);

      // S6: the object was never emitted as Run, so this late exact_stop leaves the Forget row untouched.
      // It must not consume a receipt on the step the withdrawal already cancelled, or bump the revision.
      const lateExactStop = HostObjectInventorySchema.parse({
        schemaVersion: 1,
        session: {
          physicalEpoch: TEST_EPOCH,
          connectionGeneration: runtimeTarget.connectionGeneration,
          receiptStoreId: TEST_STORE,
        },
        seq: 3,
        appliedRevision: revBefore,
        health: { status: 'healthy', ownerReviewLagMs: 0 },
        objects: [
          {
            id: s1,
            kind: 'sandbox',
            phase: 'absent',
            proof: {
              kind: 'exact_stop',
              incarnationId: s1,
              sandboxId: s1,
              originPhysicalEpoch: TEST_EPOCH,
              observingPhysicalEpoch: TEST_EPOCH,
              writerObservation: {},
            },
          },
        ],
      });
      const decided = await exchange.exchange(
        conn,
        Buffer.from(JSON.stringify(lateExactStop), 'utf8')
      );
      expect(decided.revision).toBe(revBefore);
      expect(readU3DesiredObject(coreDb, targetId, s1)).toEqual(beforeLate);
      expect(readU3ExecutionStepState(coreDb, `idle-cleanup:${delId}`, `effect:${delId}`)).toBe(
        'cancelled'
      );
      expect(leaseRenewals).toBe(3);
      const originalStep = readExecutionJournalInvocation(coreDb, {
        execution: { owner: { kind: 'server' }, executionId: `idle-cleanup:${delId}` },
        stepId: `effect:${delId}`,
      });
      expect(readCoreIdleDeleteReceipt(coreDb, originalStep)).toBeNull();
    } finally {
      await disposeTestStore(dir);
      closeTestCoreDb(coreDb);
    }
  });

  it('S3 an exact_stop consumes the idle-delete receipt of a Sandbox the Sync listed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'openkit-u3-receipt-'));
    rememberTemp(dir);
    const coreDb = createTestCoreDb(dir);
    applyMigrations(coreDb);
    const { deploymentId } = readDataRootLayoutMarker(dir);
    try {
      const targetId = 'host-u3-receipt';
      const conn = {};
      let leaseRenewals = 0;
      const runtimeTarget = await recordTestNativeRuntimeTarget(coreDb, targetId, {
        deploymentId,
        identityId: targetId,
        physicalEpoch: TEST_EPOCH,
      });
      const nativeStorage = currentAdmittedTestNanoHostStorage(coreDb);
      if (!nativeStorage) throw new Error(`NanoHost admission missing for ${targetId}`);
      const readiness = {
        targetId: runtimeTarget.targetId,
        identityId: runtimeTarget.identityId,
        deploymentId: runtimeTarget.deploymentId,
        connectionGeneration: runtimeTarget.connectionGeneration,
        connectionId: randomUUID(),
        physicalEpoch: runtimeTarget.physicalEpoch ?? TEST_EPOCH,
        receiptStoreId: runtimeTarget.receiptStoreId ?? TEST_STORE,
        nativeStorage,
      };
      admitReadyConnection(nativeStorage, readiness);
      const exchange = createNanoHostObjectExchange({
        requireExchangeReadiness: () => readiness,
        readCurrentReadiness: () => readiness,
        readFallbackTargetId: () => targetId,
        readNativeStorage: () => nativeStorage,
        readCoreDb: () => coreDb,
        onHealthySync: () => {
          leaseRenewals += 1;
        },
        readSettledPreparedImage: async () => null,
        settlePreparedImage: async () => {},
        createNotEnqueuedError: (_op, _id, message) => new Error(message),
      });

      const s1 = 'sbxi_01950000-0000-7000-8000-000000000304';
      const delId = 'c'.repeat(64);
      const attemptId = 'attempt_01950000-0000-7000-8000-000000000304';
      const spec = makeSandboxSpec(s1, delId, attemptId);
      await writeOpenCoreIdleDeleteIntent(coreDb, {
        physicalEpoch: TEST_EPOCH,
        targetId,
        deploymentId,
        incarnationId: s1,
        deleteRequestId: delId,
        attemptId,
        sandboxBindingRef: spec.sandboxBindingRef,
      });
      finishSandboxAttempt(coreDb, attemptId, {
        packageSnapshotId: spec.packageSnapshotId,
        sandboxBindingRef: spec.sandboxBindingRef,
      });
      await exchange.admitSandboxObject({ spec });
      const listedRevision = readU3DesiredSet(coreDb, targetId).revision;
      const emitRun = HostObjectInventorySchema.parse({
        schemaVersion: 1,
        session: {
          physicalEpoch: TEST_EPOCH,
          connectionGeneration: runtimeTarget.connectionGeneration,
          receiptStoreId: TEST_STORE,
        },
        seq: 1,
        appliedRevision: 0,
        health: { status: 'healthy', ownerReviewLagMs: 0 },
        objects: [],
      });
      await exchange.exchange(conn, Buffer.from(JSON.stringify(emitRun), 'utf8'));
      const listed = HostObjectInventorySchema.parse({
        schemaVersion: 1,
        session: {
          physicalEpoch: TEST_EPOCH,
          connectionGeneration: runtimeTarget.connectionGeneration,
          receiptStoreId: TEST_STORE,
        },
        seq: 2,
        appliedRevision: listedRevision,
        health: { status: 'healthy', ownerReviewLagMs: 0 },
        objects: [
          {
            id: s1,
            kind: 'sandbox',
            phase: 'running',
            attempt: 1,
            facts: { bridgeOpen: true, outcomeDigest: TEST_DIGEST },
          },
        ],
      });
      await exchange.exchange(conn, Buffer.from(JSON.stringify(listed), 'utf8'));
      expect(readU3DesiredObject(coreDb, targetId, s1)?.everContacted).toBe(true);
      expect(leaseRenewals).toBe(2);

      await exchange.withdrawSandboxObject({ incarnationId: s1, deleteRequestId: delId });
      const revBefore = readU3DesiredSet(coreDb, targetId).revision;
      const withdrawn = readU3DesiredObject(coreDb, targetId, s1);
      expect(withdrawn?.everContacted).toBe(true);
      expect(withdrawn?.want).toBe('absent');
      expect(readU3ExecutionStepState(coreDb, `idle-cleanup:${delId}`, `effect:${delId}`)).toBe(
        'intent'
      );

      // Emit revBefore (want=absent) so Host can claim appliedRevision=revBefore (B-R3).
      const emitAbsent = HostObjectInventorySchema.parse({
        schemaVersion: 1,
        session: {
          physicalEpoch: TEST_EPOCH,
          connectionGeneration: runtimeTarget.connectionGeneration,
          receiptStoreId: TEST_STORE,
        },
        seq: 3,
        appliedRevision: listedRevision,
        health: { status: 'healthy', ownerReviewLagMs: 0 },
        objects: [
          {
            id: s1,
            kind: 'sandbox',
            phase: 'running',
            attempt: 1,
            facts: { bridgeOpen: true, outcomeDigest: TEST_DIGEST },
          },
        ],
      });
      const sentAbsent = await exchange.exchange(
        conn,
        Buffer.from(JSON.stringify(emitAbsent), 'utf8')
      );
      expect(sentAbsent.revision).toBe(revBefore);

      // SUP-W1-A-IDLE-RELEASE-AUTH-1215: Core completes the original Delete after verifying the Native stop receipt.
      await seedU3StoppedSandboxRuntimeRecord(coreDb, {
        targetId,
        sandboxRuntimeId: s1,
        originPhysicalEpoch: TEST_EPOCH,
        sandboxBindingRef: spec.sandboxBindingRef,
        imageDigest: TEST_DIGEST,
        stoppedAt: '2026-12-14T00:00:00.000Z',
        stopRequestId: delId,
      });

      const workerClient = getControlStoreWorkerClient();
      const journalSpy = vi.spyOn(workerClient, 'coreJournalClassified');
      const exactStop = HostObjectInventorySchema.parse({
        schemaVersion: 1,
        session: {
          physicalEpoch: TEST_EPOCH,
          connectionGeneration: runtimeTarget.connectionGeneration,
          receiptStoreId: TEST_STORE,
        },
        seq: 4,
        appliedRevision: revBefore,
        health: { status: 'healthy', ownerReviewLagMs: 0 },
        objects: [
          {
            id: s1,
            kind: 'sandbox',
            phase: 'absent',
            proof: {
              kind: 'exact_stop',
              incarnationId: s1,
              sandboxId: s1,
              originPhysicalEpoch: TEST_EPOCH,
              observingPhysicalEpoch: TEST_EPOCH,
              writerObservation: {},
            },
          },
        ],
      });
      const syncReply = await exchange.exchange(
        conn,
        Buffer.from(JSON.stringify(exactStop), 'utf8')
      );
      const txCalls = journalSpy.mock.calls.filter(
        ([, input]) => input.kind === 'host-desired-objects'
      );
      journalSpy.mockRestore();
      // SUP-W1-SYNC-REPLY-RULING-1215: Sync reply is verbatim apply-sync; outbox pump settles receipt+forget.
      expect(syncReply.objects[0]).toMatchObject({ id: s1, want: 'absent' });
      expect(readU3DesiredSet(coreDb, targetId).revision).toBe(revBefore + 1);
      expect(readU3DesiredObject(coreDb, targetId, s1)?.want).toBe('forget');
      expect(leaseRenewals).toBe(4);
      expect(txCalls).toHaveLength(1);
      const originalStep = readExecutionJournalInvocation(coreDb, {
        execution: { owner: { kind: 'server' }, executionId: `idle-cleanup:${delId}` },
        stepId: `effect:${delId}`,
      });
      const consumed = readCoreIdleDeleteReceipt(coreDb, originalStep);
      expect(consumed).not.toBeNull();
      expect(consumed?.result).toMatchObject({
        requestId: delId,
        state: 'deleted',
        proofKind: 'exact',
        incarnationId: s1,
      });

      // Next Sync delivers the committed want=forget at revBefore+1.
      const followUp = HostObjectInventorySchema.parse({
        ...exactStop,
        seq: 5,
        appliedRevision: syncReply.revision,
      });
      const desired = await exchange.exchange(conn, Buffer.from(JSON.stringify(followUp), 'utf8'));
      expect(desired.revision).toBe(revBefore + 1);
      expect(desired.objects[0]).toMatchObject({ id: s1, want: 'forget' });
      expect(leaseRenewals).toBe(5);
    } finally {
      await disposeTestStore(dir);
      closeTestCoreDb(coreDb);
    }
  });

  it('open Core retirement-inspection obligation rejects wrong storageRef atomically and settles receipt+forget+revision in one commit', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'openkit-u3-retire-'));
    rememberTemp(dir);
    const coreDb = createTestCoreDb(dir);
    applyMigrations(coreDb);
    const { deploymentId } = readDataRootLayoutMarker(dir);
    try {
      const targetId = 'host-u3-retire';
      const conn = {};
      let leaseRenewals = 0;
      const runtimeTarget = await recordTestNativeRuntimeTarget(coreDb, targetId, {
        deploymentId,
        identityId: targetId,
        physicalEpoch: TEST_EPOCH,
      });
      const nativeStorage = currentAdmittedTestNanoHostStorage(coreDb);
      if (!nativeStorage) throw new Error(`NanoHost admission missing for ${targetId}`);
      const readiness = {
        targetId: runtimeTarget.targetId,
        identityId: runtimeTarget.identityId,
        deploymentId: runtimeTarget.deploymentId,
        connectionGeneration: runtimeTarget.connectionGeneration,
        connectionId: randomUUID(),
        physicalEpoch: runtimeTarget.physicalEpoch ?? TEST_EPOCH,
        receiptStoreId: runtimeTarget.receiptStoreId ?? TEST_STORE,
        nativeStorage,
      };
      admitReadyConnection(nativeStorage, readiness);
      const exchange = createNanoHostObjectExchange({
        requireExchangeReadiness: () => readiness,
        readCurrentReadiness: () => readiness,
        readFallbackTargetId: () => targetId,
        readNativeStorage: () => nativeStorage,
        readCoreDb: () => coreDb,
        onHealthySync: () => {
          leaseRenewals += 1;
        },
        readSettledPreparedImage: async () => null,
        settlePreparedImage: async () => {},
        createNotEnqueuedError: (_op, _id, message) => new Error(message),
      });

      const incarnationId = 'sbxi_01950000-0000-7000-8000-000000000309';
      const requestId = workerEnvironmentEffectRequestId(incarnationId, 'storage.inspect');
      const storageRef = 'wst_u3_retire';
      const intent = {
        requestId,
        workspaceId: 'ws_01950000-0000-7000-8000-000000000309',
        incarnationId,
        target: {
          targetId,
          identityId: targetId,
          deploymentId,
          physicalEpoch: TEST_EPOCH,
          connectionGeneration: runtimeTarget.connectionGeneration,
          receiptStoreId: TEST_STORE,
        },
        storageRef,
        attachmentGeneration: 1,
        revision: 1,
        scopeDigest: TEST_DIGEST,
        layoutDigest: TEST_DIGEST,
        targets: [{ target: '/openkit/threads', volumeRef: 'vol_u3_retire' }],
        detachedStopDigest: TEST_DIGEST,
      };
      const ref = retirementInspectionRef(requestId);
      writeU3RetirementInspectionStep(
        coreDb,
        localCoreJournalIntent({
          definitionVersion: CORE_WORKSPACE_RECOVERY_EXECUTION_DEFINITION,
          executionId: ref.execution.executionId,
          stepId: ref.stepId,
          workId: requestId,
          fingerprint: commandInputHash(intent),
          kind: 'inspect-cleanup',
          actorId: 'system:nanohost-storage-inspect',
          inputRefs: [canonicalJsonText(intent)],
          authorityRefs: [TEST_DIGEST],
          carriage: {
            operation: 'storage.inspect',
            requestId,
            sequence: null,
            bindingRef: storageRef,
          },
          timestamp: '2026-12-14T00:00:00.000Z',
        })
      );
      await exchange.upsertDesiredObject(
        targetId,
        {
          id: requestId,
          kind: 'storage',
          want: 'run',
          spec: { operation: 'inspect', storageRef, attachmentGeneration: 1 },
        },
        { retirementInspection: true },
        undefined,
        TEST_EPOCH
      );
      const revBefore = readU3DesiredSet(coreDb, targetId).revision;

      // Sync 1: Emit revBefore (want=run) so appliedRevision=revBefore is within the Epoch sent bound (B-R3).
      await exchange.exchange(
        conn,
        Buffer.from(
          JSON.stringify(
            HostObjectInventorySchema.parse({
              schemaVersion: 1,
              session: {
                physicalEpoch: TEST_EPOCH,
                connectionGeneration: runtimeTarget.connectionGeneration,
                receiptStoreId: TEST_STORE,
              },
              seq: 1,
              appliedRevision: 0,
              health: { status: 'healthy', ownerReviewLagMs: 0 },
              objects: [],
            })
          ),
          'utf8'
        )
      );
      expect(leaseRenewals).toBe(1);

      // Sync 2: SUP-W1-B-SIBLING-ISOLATION-1215 / SUP-MAIN-RED-HDO-P-1216: mismatched storageRef is a
      // per-object non-proof; exchange resolves, inspection obligation stays open with zero receipt and
      // unchanged desired revision, per-object refusedEvidence is recorded, and healthy Sync renews H1.
      const forgedInspect = HostObjectInventorySchema.parse({
        schemaVersion: 1,
        session: {
          physicalEpoch: TEST_EPOCH,
          connectionGeneration: runtimeTarget.connectionGeneration,
          receiptStoreId: TEST_STORE,
        },
        seq: 2,
        appliedRevision: revBefore,
        health: { status: 'healthy', ownerReviewLagMs: 0 },
        objects: [
          {
            id: requestId,
            kind: 'storage',
            phase: 'succeeded',
            attempt: 1,
            result: {
              state: 'available',
              storageRef: 'wst_wrong_ref',
              attachment: null,
              capacity: { availableBytes: 1000, totalBytes: 2000 },
              layoutDigest: TEST_DIGEST,
              scopeDigest: TEST_DIGEST,
              targets: [
                { initialized: true, target: '/openkit/threads', volumeRef: 'vol_u3_retire' },
              ],
            },
          },
        ],
      });
      const refused = await exchange.exchange(
        conn,
        Buffer.from(JSON.stringify(forgedInspect), 'utf8')
      );
      expect(refused.revision).toBe(revBefore);
      expect(refused.objects).toEqual([expect.objectContaining({ id: requestId, want: 'run' })]);
      const afterWrongRef = readU3DesiredObject(coreDb, targetId, requestId);
      expect(afterWrongRef?.want).toBe('run');
      expect(afterWrongRef?.lastStatus).toBeNull();
      expect(afterWrongRef?.settledAt).toBeNull();
      expect(afterWrongRef?.settlementMeta?.refusedEvidence).toEqual([
        {
          seq: 2,
          epoch: TEST_EPOCH,
          reason: `Storage inspect ${requestId} result names storageRef wst_wrong_ref, not the requested ${storageRef}.`,
        },
      ]);
      expect(readU3DesiredSet(coreDb, targetId).revision).toBe(revBefore);
      expect(readExecutionJournalRoot(coreDb, ref.execution).phase).toBe('open');
      expect(readExecutionJournalLinkedInspections(coreDb, ref)).toHaveLength(0);
      expect(leaseRenewals).toBe(2);

      const workerClient = getControlStoreWorkerClient();
      const journalSpy = vi.spyOn(workerClient, 'coreJournalClassified');

      // Sync 3: Valid inspect result settles Core retirement inspection receipt + advances want->forget + bumps rev ONCE.
      const validInspect = HostObjectInventorySchema.parse({
        schemaVersion: 1,
        session: {
          physicalEpoch: TEST_EPOCH,
          connectionGeneration: runtimeTarget.connectionGeneration,
          receiptStoreId: TEST_STORE,
        },
        seq: 3,
        appliedRevision: revBefore,
        health: { status: 'healthy', ownerReviewLagMs: 0 },
        objects: [
          {
            id: requestId,
            kind: 'storage',
            phase: 'succeeded',
            attempt: 1,
            result: {
              state: 'available',
              storageRef,
              attachment: null,
              capacity: { availableBytes: 1000, totalBytes: 2000 },
              layoutDigest: TEST_DIGEST,
              scopeDigest: TEST_DIGEST,
              targets: [
                { initialized: true, target: '/openkit/threads', volumeRef: 'vol_u3_retire' },
              ],
            },
          },
        ],
      });
      const desired = await exchange.exchange(
        conn,
        Buffer.from(JSON.stringify(validInspect), 'utf8')
      );
      const txCalls = journalSpy.mock.calls.filter(
        ([, input]) => input.kind === 'host-desired-objects'
      );
      journalSpy.mockRestore();
      expect(desired.revision).toBe(revBefore + 1);
      expect(desired.objects[0]).toMatchObject({ id: requestId, want: 'forget' });
      expect(txCalls).toHaveLength(1);
      expect(readExecutionJournalRoot(coreDb, ref.execution).phase).toBe('closed');
      expect(readExecutionJournalLinkedInspections(coreDb, ref)).toHaveLength(1);
      expect(leaseRenewals).toBe(3);
    } finally {
      closeTestCoreDb(coreDb);
    }
  });

  it('S7 a forged export digest does not fail the exchange', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'openkit-u3-batch-'));
    rememberTemp(dir);
    const coreDb = createTestCoreDb(dir);
    applyMigrations(coreDb);
    const { deploymentId } = readDataRootLayoutMarker(dir);
    try {
      const targetId = 'host-u3-batch';
      const conn = {};
      let leaseRenewals = 0;
      const runtimeTarget = await recordTestNativeRuntimeTarget(coreDb, targetId, {
        deploymentId,
        identityId: targetId,
        physicalEpoch: TEST_EPOCH,
      });
      const nativeStorage = currentAdmittedTestNanoHostStorage(coreDb);
      if (!nativeStorage) throw new Error(`NanoHost admission missing for ${targetId}`);
      const readiness = {
        targetId: runtimeTarget.targetId,
        identityId: runtimeTarget.identityId,
        deploymentId: runtimeTarget.deploymentId,
        connectionGeneration: runtimeTarget.connectionGeneration,
        connectionId: randomUUID(),
        physicalEpoch: runtimeTarget.physicalEpoch ?? TEST_EPOCH,
        receiptStoreId: runtimeTarget.receiptStoreId ?? TEST_STORE,
        nativeStorage,
      };
      admitReadyConnection(nativeStorage, readiness);
      const exchange = createNanoHostObjectExchange({
        requireExchangeReadiness: () => readiness,
        readCurrentReadiness: () => readiness,
        readFallbackTargetId: () => targetId,
        readNativeStorage: () => nativeStorage,
        readCoreDb: () => coreDb,
        onHealthySync: () => {
          leaseRenewals += 1;
        },
        readSettledPreparedImage: async () => null,
        settlePreparedImage: async () => {},
        createNotEnqueuedError: (_op, _id, message) => new Error(message),
      });

      const s1 = 'sbxi_01950000-0000-7000-8000-000000000303';
      const delId = 'd'.repeat(64);
      const t1 = 'e'.repeat(64);
      const { attemptId } = await openSandboxAttempt(coreDb, {
        packageSnapshotId: 'pkg_u3',
        sandboxBindingRef: `bind-${s1}`,
      });
      await exchange.admitSandboxObject({ spec: makeSandboxSpec(s1, delId, attemptId) });
      const listedRevision = readU3DesiredSet(coreDb, targetId).revision;
      const emitRun = HostObjectInventorySchema.parse({
        schemaVersion: 1,
        session: {
          physicalEpoch: TEST_EPOCH,
          connectionGeneration: runtimeTarget.connectionGeneration,
          receiptStoreId: TEST_STORE,
        },
        seq: 1,
        appliedRevision: 0,
        health: { status: 'healthy', ownerReviewLagMs: 0 },
        objects: [],
      });
      await exchange.exchange(conn, Buffer.from(JSON.stringify(emitRun), 'utf8'));
      const listed = HostObjectInventorySchema.parse({
        schemaVersion: 1,
        session: {
          physicalEpoch: TEST_EPOCH,
          connectionGeneration: runtimeTarget.connectionGeneration,
          receiptStoreId: TEST_STORE,
        },
        seq: 2,
        appliedRevision: listedRevision,
        health: { status: 'healthy', ownerReviewLagMs: 0 },
        objects: [
          {
            id: s1,
            kind: 'sandbox',
            phase: 'running',
            attempt: 1,
            facts: { bridgeOpen: true, outcomeDigest: TEST_DIGEST },
          },
        ],
      });
      await exchange.exchange(conn, Buffer.from(JSON.stringify(listed), 'utf8'));
      expect(readU3DesiredObject(coreDb, targetId, s1)?.everContacted).toBe(true);
      await exchange.withdrawSandboxObject({ incarnationId: s1, deleteRequestId: delId });
      expect(readU3DesiredObject(coreDb, targetId, s1)?.want).toBe('absent');
      await exchange.upsertDesiredObject(
        targetId,
        {
          id: t1,
          kind: 'transfer',
          want: 'run',
          spec: {
            operation: 'export',
            incarnationId: s1,
            sandboxId: s1,
            slot: 'workspace',
            relativePath: 'out.txt',
            presence: 'required',
            purpose: 'terminal',
            maxByteLength: 1024,
          },
        },
        {
          stagedExport: {
            stagingPath: '/tmp/u3-staged-out.txt',
            byteLength: 5,
            sha256: TEST_DIGEST,
            relativePath: 'out.txt',
            slot: 'workspace',
          },
        }
      );
      const revBefore = readU3DesiredSet(coreDb, targetId).revision;

      // Emit revBefore (s1=absent, t1=run) so Host receives both before reporting (B-R3).
      const emitBoth = HostObjectInventorySchema.parse({
        schemaVersion: 1,
        session: {
          physicalEpoch: TEST_EPOCH,
          connectionGeneration: runtimeTarget.connectionGeneration,
          receiptStoreId: TEST_STORE,
        },
        seq: 3,
        appliedRevision: listedRevision,
        health: { status: 'healthy', ownerReviewLagMs: 0 },
        objects: [
          {
            id: s1,
            kind: 'sandbox',
            phase: 'running',
            attempt: 1,
            facts: { bridgeOpen: true, outcomeDigest: TEST_DIGEST },
          },
        ],
      });
      const sentBoth = await exchange.exchange(conn, Buffer.from(JSON.stringify(emitBoth), 'utf8'));
      expect(sentBoth.revision).toBe(revBefore);

      // A mismatched export digest is a per-object contradictory final (S4, S7).
      // The exchange stands, the sibling exact_stop still forgets, and the transfer goes to absent.
      const mixedBadSync = HostObjectInventorySchema.parse({
        schemaVersion: 1,
        session: {
          physicalEpoch: TEST_EPOCH,
          connectionGeneration: runtimeTarget.connectionGeneration,
          receiptStoreId: TEST_STORE,
        },
        seq: 4,
        appliedRevision: revBefore,
        health: { status: 'healthy', ownerReviewLagMs: 0 },
        objects: [
          {
            id: s1,
            kind: 'sandbox',
            phase: 'absent',
            proof: {
              kind: 'exact_stop',
              incarnationId: s1,
              sandboxId: s1,
              originPhysicalEpoch: TEST_EPOCH,
              observingPhysicalEpoch: TEST_EPOCH,
              writerObservation: {},
            },
          },
          {
            id: t1,
            kind: 'transfer',
            phase: 'succeeded',
            attempt: 1,
            result: {
              state: 'exported',
              byteLength: 5,
              sha256: `sha256:${'f'.repeat(64)}`,
            },
          },
        ],
      });
      const workerClient = getControlStoreWorkerClient();
      const journalSpy = vi.spyOn(workerClient, 'coreJournalClassified');
      const answer = await exchange
        .exchange(conn, Buffer.from(JSON.stringify(mixedBadSync), 'utf8'))
        .catch((error: unknown) => error);
      const txCalls = journalSpy.mock.calls.filter(
        ([, input]) => input.kind === 'host-desired-objects'
      );
      journalSpy.mockRestore();
      expect(answer).not.toBeInstanceOf(Error);
      expect(readU3DesiredObject(coreDb, targetId, s1)?.want).toBe('forget');
      expect(readU3DesiredObject(coreDb, targetId, t1)?.want).toBe('absent');
      expect(readU3DesiredSet(coreDb, targetId).revision).toBe(revBefore + 1);
      expect(txCalls).toHaveLength(1);
      expect(leaseRenewals).toBe(4);
    } finally {
      await disposeTestStore(dir);
      closeTestCoreDb(coreDb);
    }
  });

  it('exact_stop and a matching export digest discharge both objects in one revision', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'openkit-u3-batch-ok-'));
    rememberTemp(dir);
    const coreDb = createTestCoreDb(dir);
    applyMigrations(coreDb);
    const { deploymentId } = readDataRootLayoutMarker(dir);
    try {
      const targetId = 'host-u3-batch-ok';
      const conn = {};
      let leaseRenewals = 0;
      const runtimeTarget = await recordTestNativeRuntimeTarget(coreDb, targetId, {
        deploymentId,
        identityId: targetId,
        physicalEpoch: TEST_EPOCH,
      });
      const nativeStorage = currentAdmittedTestNanoHostStorage(coreDb);
      if (!nativeStorage) throw new Error(`NanoHost admission missing for ${targetId}`);
      const readiness = {
        targetId: runtimeTarget.targetId,
        identityId: runtimeTarget.identityId,
        deploymentId: runtimeTarget.deploymentId,
        connectionGeneration: runtimeTarget.connectionGeneration,
        connectionId: randomUUID(),
        physicalEpoch: runtimeTarget.physicalEpoch ?? TEST_EPOCH,
        receiptStoreId: runtimeTarget.receiptStoreId ?? TEST_STORE,
        nativeStorage,
      };
      admitReadyConnection(nativeStorage, readiness);
      const exchange = createNanoHostObjectExchange({
        requireExchangeReadiness: () => readiness,
        readCurrentReadiness: () => readiness,
        readFallbackTargetId: () => targetId,
        readNativeStorage: () => nativeStorage,
        readCoreDb: () => coreDb,
        onHealthySync: () => {
          leaseRenewals += 1;
        },
        readSettledPreparedImage: async () => null,
        settlePreparedImage: async () => {},
        createNotEnqueuedError: (_op, _id, message) => new Error(message),
      });
      const s1 = 'sbxi_01950000-0000-7000-8000-000000000306';
      const delId = '6'.repeat(64);
      const t1 = '7'.repeat(64);
      const { attemptId } = await openSandboxAttempt(coreDb, {
        packageSnapshotId: 'pkg_u3',
        sandboxBindingRef: `bind-${s1}`,
      });
      await exchange.admitSandboxObject({ spec: makeSandboxSpec(s1, delId, attemptId) });
      const listedRevision = readU3DesiredSet(coreDb, targetId).revision;
      const emitRun = HostObjectInventorySchema.parse({
        schemaVersion: 1,
        session: {
          physicalEpoch: TEST_EPOCH,
          connectionGeneration: runtimeTarget.connectionGeneration,
          receiptStoreId: TEST_STORE,
        },
        seq: 1,
        appliedRevision: 0,
        health: { status: 'healthy', ownerReviewLagMs: 0 },
        objects: [],
      });
      await exchange.exchange(conn, Buffer.from(JSON.stringify(emitRun), 'utf8'));
      const listed = HostObjectInventorySchema.parse({
        schemaVersion: 1,
        session: {
          physicalEpoch: TEST_EPOCH,
          connectionGeneration: runtimeTarget.connectionGeneration,
          receiptStoreId: TEST_STORE,
        },
        seq: 2,
        appliedRevision: listedRevision,
        health: { status: 'healthy', ownerReviewLagMs: 0 },
        objects: [
          {
            id: s1,
            kind: 'sandbox',
            phase: 'running',
            attempt: 1,
            facts: { bridgeOpen: true, outcomeDigest: TEST_DIGEST },
          },
        ],
      });
      await exchange.exchange(conn, Buffer.from(JSON.stringify(listed), 'utf8'));
      expect(readU3DesiredObject(coreDb, targetId, s1)?.everContacted).toBe(true);
      await exchange.withdrawSandboxObject({ incarnationId: s1, deleteRequestId: delId });
      expect(readU3DesiredObject(coreDb, targetId, s1)?.want).toBe('absent');
      await exchange.upsertDesiredObject(
        targetId,
        {
          id: t1,
          kind: 'transfer',
          want: 'run',
          spec: {
            operation: 'export',
            incarnationId: s1,
            sandboxId: s1,
            slot: 'workspace',
            relativePath: 'out.txt',
            presence: 'required',
            purpose: 'terminal',
            maxByteLength: 1024,
          },
        },
        {
          stagedExport: {
            stagingPath: '/tmp/u3-staged-out.txt',
            byteLength: 5,
            sha256: TEST_DIGEST,
            relativePath: 'out.txt',
            slot: 'workspace',
          },
        }
      );
      const revBefore = readU3DesiredSet(coreDb, targetId).revision;
      // Emit revBefore (s1=absent, t1=run) so Host receives both before reporting (B-R3).
      const emitBoth = HostObjectInventorySchema.parse({
        schemaVersion: 1,
        session: {
          physicalEpoch: TEST_EPOCH,
          connectionGeneration: runtimeTarget.connectionGeneration,
          receiptStoreId: TEST_STORE,
        },
        seq: 3,
        appliedRevision: listedRevision,
        health: { status: 'healthy', ownerReviewLagMs: 0 },
        objects: [
          {
            id: s1,
            kind: 'sandbox',
            phase: 'running',
            attempt: 1,
            facts: { bridgeOpen: true, outcomeDigest: TEST_DIGEST },
          },
        ],
      });
      const sentBoth = await exchange.exchange(conn, Buffer.from(JSON.stringify(emitBoth), 'utf8'));
      expect(sentBoth.revision).toBe(revBefore);

      const workerClient = getControlStoreWorkerClient();
      const journalSpy = vi.spyOn(workerClient, 'coreJournalClassified');
      const validBatchSync = HostObjectInventorySchema.parse({
        schemaVersion: 1,
        session: {
          physicalEpoch: TEST_EPOCH,
          connectionGeneration: runtimeTarget.connectionGeneration,
          receiptStoreId: TEST_STORE,
        },
        seq: 4,
        appliedRevision: revBefore,
        health: { status: 'healthy', ownerReviewLagMs: 0 },
        objects: [
          {
            id: s1,
            kind: 'sandbox',
            phase: 'absent',
            proof: {
              kind: 'exact_stop',
              incarnationId: s1,
              sandboxId: s1,
              originPhysicalEpoch: TEST_EPOCH,
              observingPhysicalEpoch: TEST_EPOCH,
              writerObservation: {},
            },
          },
          {
            id: t1,
            kind: 'transfer',
            phase: 'succeeded',
            attempt: 1,
            result: {
              state: 'exported',
              byteLength: 5,
              sha256: TEST_DIGEST,
            },
          },
        ],
      });
      const desired = await exchange.exchange(
        conn,
        Buffer.from(JSON.stringify(validBatchSync), 'utf8')
      );
      const txCalls = journalSpy.mock.calls.filter(
        ([, input]) => input.kind === 'host-desired-objects'
      );
      journalSpy.mockRestore();
      expect(desired.revision).toBe(revBefore + 1);
      const wants = new Map(desired.objects.map((object) => [object.id, object.want]));
      expect(wants.get(t1)).toBe('forget');
      expect(wants.get(s1)).toBe('forget');
      expect(txCalls).toHaveLength(1);
      expect(leaseRenewals).toBe(4);
    } finally {
      await disposeTestStore(dir);
      closeTestCoreDb(coreDb);
    }
  });

  it('A5 consumer forgery refused and absent status on want=run object is rejected atomically', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'openkit-u3-forged-'));
    rememberTemp(dir);
    const coreDb = createTestCoreDb(dir);
    applyMigrations(coreDb);
    const { deploymentId } = readDataRootLayoutMarker(dir);
    try {
      const targetId = 'host-u3-forged';
      const conn = {};
      let leaseRenewals = 0;
      const runtimeTarget = await recordTestNativeRuntimeTarget(coreDb, targetId, {
        deploymentId,
        identityId: targetId,
        physicalEpoch: TEST_EPOCH,
      });
      const nativeStorage = currentAdmittedTestNanoHostStorage(coreDb);
      if (!nativeStorage) throw new Error(`NanoHost admission missing for ${targetId}`);
      const readiness = {
        targetId: runtimeTarget.targetId,
        identityId: runtimeTarget.identityId,
        deploymentId: runtimeTarget.deploymentId,
        connectionGeneration: runtimeTarget.connectionGeneration,
        connectionId: randomUUID(),
        physicalEpoch: runtimeTarget.physicalEpoch ?? TEST_EPOCH,
        receiptStoreId: runtimeTarget.receiptStoreId ?? TEST_STORE,
        nativeStorage,
      };
      admitReadyConnection(nativeStorage, readiness);
      const exchange = createNanoHostObjectExchange({
        requireExchangeReadiness: () => readiness,
        readCurrentReadiness: () => readiness,
        readFallbackTargetId: () => targetId,
        readNativeStorage: () => nativeStorage,
        readCoreDb: () => coreDb,
        onHealthySync: () => {
          leaseRenewals += 1;
        },
        readSettledPreparedImage: async () => null,
        settlePreparedImage: async () => {},
        createNotEnqueuedError: (_op, _id, message) => new Error(message),
      });

      // Even if a rogue consumer tries to return { markSettledAndForget: true }, it cannot discharge.
      exchange.registerStatusConsumer('sandbox', (async () => ({
        markSettledAndForget: true,
      })) as unknown as Parameters<typeof exchange.registerStatusConsumer>[1]);

      const s1 = 'sbxi_01950000-0000-7000-8000-000000000304';
      const { attemptId } = await openSandboxAttempt(coreDb, {
        packageSnapshotId: 'pkg_u3',
        sandboxBindingRef: `bind-${s1}`,
      });
      await exchange.admitSandboxObject({ spec: makeSandboxSpec(s1, '9'.repeat(64), attemptId) });
      const revBefore = readU3DesiredSet(coreDb, targetId).revision;

      // Sync 1: Emit revBefore (want=run) so appliedRevision=revBefore is within the Epoch sent bound (B-R3).
      await exchange.exchange(
        conn,
        Buffer.from(
          JSON.stringify(
            HostObjectInventorySchema.parse({
              schemaVersion: 1,
              session: {
                physicalEpoch: TEST_EPOCH,
                connectionGeneration: runtimeTarget.connectionGeneration,
                receiptStoreId: TEST_STORE,
              },
              seq: 1,
              appliedRevision: 0,
              health: { status: 'healthy', ownerReviewLagMs: 0 },
              objects: [],
            })
          ),
          'utf8'
        )
      );
      expect(leaseRenewals).toBe(1);

      // Sync 2: SUP-W1-B-SIBLING-ISOLATION-1215 / SUP-MAIN-RED-HDO-P-1216: reporting absent while want is
      // still 'run' is a per-object non-proof; exchange resolves, nothing is discharged (want stays 'run',
      // settledAt null, revision unchanged), per-object refusedEvidence is recorded, and healthy Sync renews H1.
      const prematureAbsent = HostObjectInventorySchema.parse({
        schemaVersion: 1,
        session: {
          physicalEpoch: TEST_EPOCH,
          connectionGeneration: runtimeTarget.connectionGeneration,
          receiptStoreId: TEST_STORE,
        },
        seq: 2,
        appliedRevision: revBefore,
        health: { status: 'healthy', ownerReviewLagMs: 0 },
        objects: [{ id: s1, kind: 'sandbox', phase: 'absent', proof: { kind: 'never_started' } }],
      });
      const refused = await exchange.exchange(
        conn,
        Buffer.from(JSON.stringify(prematureAbsent), 'utf8')
      );
      expect(refused.revision).toBe(revBefore);
      expect(refused.objects).toEqual([expect.objectContaining({ id: s1, want: 'run' })]);
      const afterPremature = readU3DesiredObject(coreDb, targetId, s1);
      expect(afterPremature?.want).toBe('run');
      expect(afterPremature?.lastStatus).toBeNull();
      expect(afterPremature?.settledAt).toBeNull();
      expect(afterPremature?.settlementMeta?.refusedEvidence).toEqual([
        {
          seq: 2,
          epoch: TEST_EPOCH,
          reason: `Host reported absent for ${s1} while its want is run.`,
        },
      ]);
      expect(readU3DesiredSet(coreDb, targetId).revision).toBe(revBefore);
      expect(leaseRenewals).toBe(2);

      // Sync 3: Running sandbox stays want='run' despite rogue consumer returning markSettledAndForget.
      const runningSync = HostObjectInventorySchema.parse({
        schemaVersion: 1,
        session: {
          physicalEpoch: TEST_EPOCH,
          connectionGeneration: runtimeTarget.connectionGeneration,
          receiptStoreId: TEST_STORE,
        },
        seq: 3,
        appliedRevision: revBefore,
        health: { status: 'healthy', ownerReviewLagMs: 0 },
        objects: [
          {
            id: s1,
            kind: 'sandbox',
            phase: 'running',
            attempt: 1,
            facts: { bridgeOpen: true, outcomeDigest: TEST_DIGEST },
          },
        ],
      });
      const desired = await exchange.exchange(
        conn,
        Buffer.from(JSON.stringify(runningSync), 'utf8')
      );
      expect(desired.objects[0]).toMatchObject({ id: s1, want: 'run' });
      expect(readU3DesiredObject(coreDb, targetId, s1)?.settledAt).toBeNull();
      expect(leaseRenewals).toBe(3);

      // Internal discharge schema kind is rejected by ControlNanoHostDesiredObjectsInputSchema.
      expect(
        ControlNanoHostDesiredObjectsInputSchema.safeParse({
          kind: 'internal-discharge-forget',
          targetId,
          objectIds: [s1],
          observedAt: '2026-12-14T00:00:00.000Z',
        }).success
      ).toBe(false);
    } finally {
      await disposeTestStore(dir);
      closeTestCoreDb(coreDb);
    }
  });

  it('A8 witness: rejects conflicting-content seq replay with zero trace and accepts identical-content replay idempotently', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'openkit-u3-a8-'));
    rememberTemp(dir);
    const coreDb = createTestCoreDb(dir);
    applyMigrations(coreDb);
    const { deploymentId } = readDataRootLayoutMarker(dir);
    try {
      const targetId = 'host-u3-a8';
      const conn = {};
      let leaseRenewals = 0;
      const runtimeTarget = await recordTestNativeRuntimeTarget(coreDb, targetId, {
        deploymentId,
        identityId: targetId,
        physicalEpoch: TEST_EPOCH,
      });
      const nativeStorage = currentAdmittedTestNanoHostStorage(coreDb);
      if (!nativeStorage) throw new Error(`NanoHost admission missing for ${targetId}`);
      const readiness = {
        targetId: runtimeTarget.targetId,
        identityId: runtimeTarget.identityId,
        deploymentId: runtimeTarget.deploymentId,
        connectionGeneration: runtimeTarget.connectionGeneration,
        connectionId: randomUUID(),
        physicalEpoch: runtimeTarget.physicalEpoch ?? TEST_EPOCH,
        receiptStoreId: runtimeTarget.receiptStoreId ?? TEST_STORE,
        nativeStorage,
      };
      admitReadyConnection(nativeStorage, readiness);
      const exchange = createNanoHostObjectExchange({
        requireExchangeReadiness: () => readiness,
        readCurrentReadiness: () => readiness,
        readFallbackTargetId: () => targetId,
        readNativeStorage: () => nativeStorage,
        readCoreDb: () => coreDb,
        onHealthySync: () => {
          leaseRenewals += 1;
        },
        readSettledPreparedImage: async () => null,
        settlePreparedImage: async () => {},
        createNotEnqueuedError: (_op, _id, message) => new Error(message),
      });

      const imgId = 'img-u3-a8';
      await exchange.admitImageObject({
        objectId: imgId,
        operation: 'image.inspect',
        spec: { operation: 'inspect', imageDigest: TEST_DIGEST },
      });
      const revBefore = readU3DesiredSet(coreDb, targetId).revision;

      // Emit revBefore (Run) to Host so appliedRevision=revBefore is within Core's Epoch sent bound (B-R3).
      const emitRun = HostObjectInventorySchema.parse({
        schemaVersion: 1,
        session: {
          physicalEpoch: TEST_EPOCH,
          connectionGeneration: runtimeTarget.connectionGeneration,
          receiptStoreId: TEST_STORE,
        },
        seq: 1,
        appliedRevision: 0,
        health: { status: 'healthy', ownerReviewLagMs: 0 },
        objects: [],
      });
      await exchange.exchange(conn, Buffer.from(JSON.stringify(emitRun), 'utf8'));
      expect(leaseRenewals).toBe(1);

      const sync1 = HostObjectInventorySchema.parse({
        schemaVersion: 1,
        session: {
          physicalEpoch: TEST_EPOCH,
          connectionGeneration: runtimeTarget.connectionGeneration,
          receiptStoreId: TEST_STORE,
        },
        seq: 2,
        appliedRevision: revBefore,
        health: { status: 'healthy', ownerReviewLagMs: 0 },
        objects: [
          {
            id: imgId,
            kind: 'image',
            phase: 'succeeded',
            attempt: 1,
            result: { digest: TEST_DIGEST },
          },
        ],
      });
      const first = await exchange.exchange(conn, Buffer.from(JSON.stringify(sync1), 'utf8'));
      expect(first.revision).toBe(revBefore + 1);
      expect(leaseRenewals).toBe(2);

      // Conflicting-content replay at seq=2 MUST fail 409 (W1 A-F2 deciding receipt input-conflict) without renewing H1 or altering rows.
      const conflictingSync1 = HostObjectInventorySchema.parse({
        ...sync1,
        objects: [
          {
            id: imgId,
            kind: 'image',
            phase: 'failed',
            attempt: 1,
            cause: 'forged_replay',
            residue: 'none',
          },
        ],
      });
      await expect(
        exchange.exchange(conn, Buffer.from(JSON.stringify(conflictingSync1), 'utf8'))
      ).rejects.toMatchObject({ status: 409, code: 'input-conflict' });
      expect(readU3DesiredSet(coreDb, targetId).revision).toBe(revBefore + 1);
      expect(leaseRenewals).toBe(2);

      // Identical-content replay at seq=2 succeeds idempotently with zero extra revision bump.
      const replay = await exchange.exchange(conn, Buffer.from(JSON.stringify(sync1), 'utf8'));
      expect(replay.revision).toBe(revBefore + 1);
      expect(replay.objects).toEqual(first.objects);
    } finally {
      closeTestCoreDb(coreDb);
    }
  });

  it('Part TS A3 + U2 identity: refuses mismatched withdraw spec, non-entity/mismatched backendSessionId upsert, and originalExecutionRef rebind', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'openkit-u3-part-ts-a3-'));
    rememberTemp(dir);
    const coreDb = createTestCoreDb(dir);
    applyMigrations(coreDb);
    const { deploymentId } = readDataRootLayoutMarker(dir);
    try {
      const targetId = 'host-u3-a3';
      const runtimeTarget = await recordTestNativeRuntimeTarget(coreDb, targetId, {
        deploymentId,
        identityId: targetId,
        physicalEpoch: TEST_EPOCH,
      });
      const nativeStorage = currentAdmittedTestNanoHostStorage(coreDb);
      if (!nativeStorage) throw new Error(`NanoHost admission missing for ${targetId}`);
      const readiness = {
        targetId: runtimeTarget.targetId,
        identityId: runtimeTarget.identityId,
        deploymentId: runtimeTarget.deploymentId,
        connectionGeneration: runtimeTarget.connectionGeneration,
        connectionId: randomUUID(),
        physicalEpoch: runtimeTarget.physicalEpoch ?? TEST_EPOCH,
        receiptStoreId: runtimeTarget.receiptStoreId ?? TEST_STORE,
        nativeStorage,
      };
      admitReadyConnection(nativeStorage, readiness);
      const exchange = createNanoHostObjectExchange({
        requireExchangeReadiness: () => readiness,
        readCurrentReadiness: () => readiness,
        readFallbackTargetId: () => targetId,
        readNativeStorage: () => nativeStorage,
        readCoreDb: () => coreDb,
        onHealthySync: () => {},
        readSettledPreparedImage: async () => null,
        settlePreparedImage: async () => {},
        createNotEnqueuedError: (_op, _id, message) => new Error(message),
      });

      const s1 = 'sbxi_01950000-0000-7000-8000-000000000311';
      const s2 = 'sbxi_01950000-0000-7000-8000-000000000312';
      const { attemptId: attemptS2 } = await openSandboxAttempt(coreDb, {
        packageSnapshotId: 'pkg_u3',
        sandboxBindingRef: `bind-${s2}`,
      });
      const specS2 = makeSandboxSpec(s2, 'a'.repeat(64), attemptS2);
      await exchange.admitSandboxObject({ spec: specS2 });
      expect(readU3DesiredObject(coreDb, targetId, s2)?.want).toBe('run');

      // withdrawSandboxObject(S1, spec: S2) MUST fail before any write, leaving S2=run/1 and S1=null.
      await expect(
        exchange.withdrawSandboxObject({ incarnationId: s1, spec: specS2, stopMode: 'live' })
      ).rejects.toMatchObject({ status: 409, code: 'nanohost_object_protocol_fault' });
      expect(readU3DesiredObject(coreDb, targetId, s1)).toBeNull();
      expect(readU3DesiredObject(coreDb, targetId, s2)?.want).toBe('run');
      expect(readU3DesiredSet(coreDb, targetId).revision).toBe(1);

      // Public upsert with backendSessionId=S2 when other three ids are S1 -> refused.
      await expect(
        exchange.upsertDesiredObject(targetId, {
          id: s1,
          kind: 'sandbox',
          want: 'run',
          spec: { ...makeSandboxSpec(s1, 'b'.repeat(64)), backendSessionId: s2 },
        })
      ).rejects.toMatchObject({ status: 409, code: 'nanohost_object_protocol_fault' });

      // Public upsert with non-entity ids -> refused.
      await expect(
        exchange.upsertDesiredObject(targetId, {
          id: 'non-entity',
          kind: 'sandbox',
          want: 'run',
          spec: {
            ...makeSandboxSpec(s1, 'b'.repeat(64)),
            incarnationId: 'non-entity',
            sandboxId: 'non-entity',
            backendSessionId: 'non-entity',
          },
        })
      ).rejects.toMatchObject({ status: 409, code: 'nanohost_object_protocol_fault' });

      // Immutable originalExecutionRef cannot be rewritten via advanceDesiredWant.
      // W1 resolves image originalExecutionRef against its real Core image-intent step (host-desired-obligations.ts:610).
      const imgId = '3a'.repeat(32);
      await publishCoreJournal(
        coreDb,
        {
          kind: 'image-intent',
          objectId: imgId,
          imageReference: `ghcr.io/openkit/w@${TEST_DIGEST}`,
          workId: 'work-u3-a3-immut',
          actor: { kind: 'user', id: ensureLocalUser(coreDb) },
          target: {
            targetId,
            identityId: targetId,
            deploymentId,
            connectionGeneration: runtimeTarget.connectionGeneration,
            physicalEpoch: TEST_EPOCH,
          },
          settlementMeta: {
            operation: 'image.acquire',
            authoredArtifactId: 'ar_01950000-0000-7000-8000-000000000311',
            authoredArtifactVersion: 1,
            authoredContentDigest: TEST_DIGEST,
            inputDigest: TEST_DIGEST,
          },
        },
        {
          expectedTenure: {
            targetId: readiness.targetId,
            identityId: readiness.identityId,
            deploymentId: readiness.deploymentId,
            connectionGeneration: readiness.connectionGeneration,
            physicalEpoch: readiness.physicalEpoch,
            receiptStoreId: readiness.receiptStoreId,
            connectionId: readiness.connectionId,
          },
          originalKey: { kind: 'host-desired-object', scope: targetId, key: imgId },
        },
        imageContext('orig-exec', 'orig-step', 'inv-u3-a3-immut')
      );
      await expect(
        exchange.advanceDesiredWant(targetId, imgId, 'run', {
          originalExecutionRef: { executionId: 'other-exec', stepId: 'other-step' },
        })
      ).rejects.toMatchObject({ status: 409, code: 'nanohost_object_spec_conflict' });
      expect(
        readU3DesiredObject(coreDb, targetId, imgId)?.settlementMeta?.originalExecutionRef
      ).toEqual({ executionId: 'orig-exec', stepId: 'orig-step' });
    } finally {
      await disposeTestStore(dir);
      closeTestCoreDb(coreDb);
    }
  });

  it('Part TS A9: fails invalid capacity and Create evidence per object and rejects a short Stop request ID', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'openkit-u3-part-ts-a9-'));
    rememberTemp(dir);
    const coreDb = createTestCoreDb(dir);
    applyMigrations(coreDb);
    const { deploymentId } = readDataRootLayoutMarker(dir);
    try {
      const targetId = 'host-u3-a9';
      const conn = {};
      let leaseRenewals = 0;
      const runtimeTarget = await recordTestNativeRuntimeTarget(coreDb, targetId, {
        deploymentId,
        identityId: targetId,
        physicalEpoch: TEST_EPOCH,
      });
      const nativeStorage = currentAdmittedTestNanoHostStorage(coreDb);
      if (!nativeStorage) throw new Error(`NanoHost admission missing for ${targetId}`);
      const readiness = {
        targetId: runtimeTarget.targetId,
        identityId: runtimeTarget.identityId,
        deploymentId: runtimeTarget.deploymentId,
        connectionGeneration: runtimeTarget.connectionGeneration,
        connectionId: randomUUID(),
        physicalEpoch: runtimeTarget.physicalEpoch ?? TEST_EPOCH,
        receiptStoreId: runtimeTarget.receiptStoreId ?? TEST_STORE,
        nativeStorage,
      };
      admitReadyConnection(nativeStorage, readiness);
      const exchange = createNanoHostObjectExchange({
        requireExchangeReadiness: () => readiness,
        readCurrentReadiness: () => readiness,
        readFallbackTargetId: () => targetId,
        readNativeStorage: () => nativeStorage,
        readCoreDb: () => coreDb,
        onHealthySync: () => {
          leaseRenewals += 1;
        },
        readSettledPreparedImage: async () => null,
        settlePreparedImage: async () => {},
        createNotEnqueuedError: (_op, _id, message) => new Error(message),
      });

      const revision = () => readU3DesiredSet(coreDb, targetId).revision;
      const read = (id: string) => readU3DesiredObject(coreDb, targetId, id);
      const sync = (seq: number, appliedRevision: number, objects: unknown[]) =>
        exchange.exchange(
          conn,
          Buffer.from(
            JSON.stringify(
              HostObjectInventorySchema.parse({
                schemaVersion: 1,
                session: {
                  physicalEpoch: TEST_EPOCH,
                  connectionGeneration: runtimeTarget.connectionGeneration,
                  receiptStoreId: TEST_STORE,
                },
                seq,
                appliedRevision,
                health: { status: 'healthy', ownerReviewLagMs: 0 },
                objects,
              })
            )
          )
        );
      const inspect = (id: string, availableBytes: number) => ({
        id,
        kind: 'storage',
        phase: 'succeeded',
        attempt: 1,
        result: {
          storageRef: 'wst_a9',
          state: 'available',
          layoutDigest: TEST_DIGEST,
          scopeDigest: TEST_DIGEST,
          attachment: null,
          capacity: { availableBytes, totalBytes: 20 },
          targets: [{ target: '/openkit/threads', volumeRef: 'vol_a9', initialized: true }],
        },
      });
      const createFailure = (id: string, kind: string) => ({
        id,
        kind: 'sandbox',
        phase: 'failed',
        attempt: 1,
        cause: 'create_failed',
        residue: 'none',
        detail: {
          failureCode: 'effect_failed',
          outcomeDigest: TEST_DIGEST,
          storageEvidence: { kind },
        },
      });
      const admitInspect = (id: string) =>
        exchange.upsertDesiredObject(targetId, {
          id,
          kind: 'storage',
          want: 'run',
          spec: { operation: 'inspect', storageRef: 'wst_a9', attachmentGeneration: 1 },
        });

      // B-P2 / D10. Invalid capacity fails this inspection. Only the accepted healthy Sync renews H1.
      const inspectId = 'stor-a9-1';
      await admitInspect(inspectId);
      // The reply exposes this Sandbox before the live withdrawal in counterexample 2.
      const sShort = 'sbxi_01950000-0000-7000-8000-000000000321';
      const { attemptId: attemptShort } = await openSandboxAttempt(coreDb, {
        packageSnapshotId: 'pkg_u3',
        sandboxBindingRef: `bind-${sShort}`,
      });
      await exchange.admitSandboxObject({ spec: makeSandboxSpec(sShort, 'short', attemptShort) });
      const rev1 = revision();
      // Emit inspectId + sShort first so both are within Core's Epoch sent bound (B-R3).
      await sync(1, 0, []);
      expect(leaseRenewals).toBe(1);
      const listed = { id: sShort, kind: 'sandbox', phase: 'queued', waitsFor: [] };
      const first = await sync(2, rev1, [inspect(inspectId, 21), listed]);
      expect(first.objects).toContainEqual(
        expect.objectContaining({ id: inspectId, want: 'absent' })
      );
      const failedInspect = read(inspectId);
      expect(failedInspect).toMatchObject({
        want: 'absent',
        lastStatus: { phase: 'failed' },
        settlementMeta: { refusedEvidence: [{ seq: 2, reason: expect.any(String) }] },
      });
      expect(leaseRenewals).toBe(2);
      await expect(sync(2, rev1, [inspect(inspectId, 22), listed])).rejects.toMatchObject({
        status: 409,
        code: 'input-conflict',
      });
      expect(read(inspectId)).toEqual(failedInspect);
      expect(leaseRenewals).toBe(2);

      // Counterexample 2. A live Stop with a short deleteRequestId still rejects the whole exchange.
      await exchange.withdrawSandboxObject({ incarnationId: sShort, stopMode: 'live' });
      const rev2 = revision();
      // Emit rev2 (sShort=absent) so Host can claim appliedRevision=rev2.
      const waitingInspect = { id: inspectId, kind: 'storage', phase: 'queued', waitsFor: [] };
      await sync(3, first.revision, [waitingInspect, listed]);
      expect(leaseRenewals).toBe(3);
      const withdrawn = read(sShort);
      expect(withdrawn).toMatchObject({ want: 'absent', lastStatus: listed });
      await expect(
        sync(4, rev2, [
          waitingInspect,
          {
            id: sShort,
            kind: 'sandbox',
            phase: 'absent',
            proof: {
              kind: 'exact_stop',
              incarnationId: sShort,
              sandboxId: sShort,
              originPhysicalEpoch: TEST_EPOCH,
              observingPhysicalEpoch: TEST_EPOCH,
              writerObservation: {},
            },
          },
        ])
      ).rejects.toMatchObject({ status: 409, code: 'nanohost_object_protocol_fault' });
      expect(read(sShort)).toEqual(withdrawn);
      expect(read(inspectId)).toEqual(failedInspect);
      expect(revision()).toBe(rev2);
      expect(leaseRenewals).toBe(3);

      // B-P2 / D13. The refused exchange did not consume sequence 4. Bad Create evidence is local.
      const sEv = 'sbxi_01950000-0000-7000-8000-000000000322';
      const { attemptId: attemptEv } = await openSandboxAttempt(coreDb, {
        packageSnapshotId: 'pkg_u3',
        sandboxBindingRef: `bind-${sEv}`,
      });
      await exchange.admitSandboxObject({
        spec: {
          ...makeSandboxSpec(sEv, 'c'.repeat(64), attemptEv),
          createRequestId: '2'.repeat(64),
        },
      });
      const rev3 = revision();
      // Emit sEv at seq 4 (proving the refused exchange did NOT consume seq 4!).
      await sync(4, rev2, [waitingInspect, listed]);
      expect(leaseRenewals).toBe(4);
      const invalidCreate = createFailure(sEv, 'invalid');
      const second = await sync(5, rev3, [waitingInspect, listed, invalidCreate]);
      expect(second.objects).toContainEqual(expect.objectContaining({ id: sEv, want: 'absent' }));
      const failedCreate = read(sEv);
      expect(failedCreate).toMatchObject({
        want: 'absent',
        lastStatus: { phase: 'failed' },
        settlementMeta: { refusedEvidence: [{ seq: 5, reason: expect.any(String) }] },
      });
      expect(failedCreate?.lastStatus).not.toMatchObject(invalidCreate);
      expect(leaseRenewals).toBe(5);
      await expect(
        sync(5, rev3, [waitingInspect, listed, createFailure(sEv, 'invalid_replay')])
      ).rejects.toMatchObject({ status: 409, code: 'input-conflict' });
      expect(read(sEv)).toEqual(failedCreate);
      expect(leaseRenewals).toBe(5);

      // Use fresh objects for the valid controls. Neither earlier failure may return to Run.
      const validInspectId = 'stor-a9-2';
      const validSandboxId = 'sbxi_01950000-0000-7000-8000-000000000323';
      await admitInspect(validInspectId);
      const { attemptId: attemptValid } = await openSandboxAttempt(coreDb, {
        packageSnapshotId: 'pkg_u3',
        sandboxBindingRef: `bind-${validSandboxId}`,
      });
      await exchange.admitSandboxObject({
        spec: {
          ...makeSandboxSpec(validSandboxId, 'd'.repeat(64), attemptValid),
          createRequestId: '3'.repeat(64),
        },
      });
      const rev4 = revision();
      // Emit validInspectId + validSandboxId first (B-R3).
      await sync(6, second.revision, [
        waitingInspect,
        listed,
        { id: sEv, kind: 'sandbox', phase: 'queued', waitsFor: [] },
      ]);
      expect(leaseRenewals).toBe(6);
      const accepted = await sync(7, rev4, [
        waitingInspect,
        listed,
        { id: sEv, kind: 'sandbox', phase: 'queued', waitsFor: [] },
        inspect(validInspectId, 10),
        createFailure(validSandboxId, 'not_touched'),
      ]);
      expect(accepted.revision).toBe(rev4 + 1);
      expect(read(validInspectId)?.lastStatus?.phase).toBe('succeeded');
      expect(read(validSandboxId)?.lastStatus).toMatchObject(
        createFailure(validSandboxId, 'not_touched')
      );
      expect(read(inspectId)).toMatchObject({
        want: 'absent',
        lastStatus: failedInspect?.lastStatus,
      });
      expect(read(sEv)).toMatchObject({ want: 'absent', lastStatus: failedCreate?.lastStatus });
      expect(leaseRenewals).toBe(7);
    } finally {
      await disposeTestStore(dir);
      closeTestCoreDb(coreDb);
    }
  });

  it('Part TS A10: modeled exchange preserves active target and bridge.open binding when another target allocation fails', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'openkit-u3-part-ts-a10-'));
    rememberTemp(dir);
    const coreDb = createTestCoreDb(dir);
    applyMigrations(coreDb);
    const { deploymentId } = readDataRootLayoutMarker(dir);
    try {
      const runtimeTarget = await recordTestNativeRuntimeTarget(coreDb, 'host-1', {
        deploymentId,
        identityId: 'host-1',
        physicalEpoch: TEST_EPOCH,
      });
      const nativeStorage = currentAdmittedTestNanoHostStorage(coreDb);
      if (!nativeStorage) throw new Error('NanoHost admission missing for host-1');
      const bridgeInputs: Array<Record<string, unknown>> = [];
      const exchange = createModeledNanoHostObjectExchange({
        effect: async (request) => {
          if (request.kind === 'bridge.open') {
            bridgeInputs.push({ ...request.input });
            return { accepted: true, integrationReady: true, state: 'open' };
          }
          return { state: 'ok' };
        },
        sharedLifecycle: {
          coreDb,
          storage: nativeStorage,
          targetId: runtimeTarget.targetId,
          identityId: runtimeTarget.identityId,
          deploymentId: runtimeTarget.deploymentId,
          physicalEpoch: runtimeTarget.physicalEpoch ?? TEST_EPOCH,
          connectionGeneration: runtimeTarget.connectionGeneration,
          receiptStoreId: runtimeTarget.receiptStoreId ?? TEST_STORE,
        },
      });
      const incarnationId = 'sbxi_01950000-0000-7000-8000-000000000330';
      const { attemptId } = await openSandboxAttempt(coreDb, {
        packageSnapshotId: 'pkg_u3',
        sandboxBindingRef: `bind-${incarnationId}`,
      });
      const specB1 = makeSandboxSpec(incarnationId, 'a'.repeat(64), attemptId);
      await exchange.admitSandboxObject({ targetId: 'host-1', spec: specB1 });
      await exchange.awaitSandboxBridgeOpen({ incarnationId, sandboxId: incarnationId } as never);
      expect(bridgeInputs).toHaveLength(1);
      expect(bridgeInputs[0]).toMatchObject({
        incarnationId,
        sandboxBindingRef: specB1.sandboxBindingRef,
        sandboxIntegrationBindingRef: specB1.sandboxIntegrationBindingRef,
        attachmentGeneration: 1,
      });

      // Second target fails runtime target allocation -> must NOT overwrite activeTargetId!
      const specB2 = {
        ...makeSandboxSpec(incarnationId, 'b'.repeat(64), attemptId),
        sandboxBindingRef: 'bind-host-2',
        sandboxIntegrationBindingRef: 'int-host-2',
      };
      await expect(
        exchange.admitSandboxObject({ targetId: 'host-2', spec: specB2 })
      ).rejects.toThrow(/Modeled NanoHost target allocation failed/);

      await exchange.awaitSandboxBridgeOpen({ incarnationId, sandboxId: incarnationId } as never);
      expect(bridgeInputs).toHaveLength(2);
      expect(bridgeInputs[1]).toEqual(bridgeInputs[0]);
    } finally {
      await disposeTestStore(dir);
      closeTestCoreDb(coreDb);
    }
  });

  it('U2 A1: Core Sandbox allocation decision and desired Run commit atomically in core.sqlite and refuse closed authority', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'openkit-u3-a1-alloc-'));
    rememberTemp(dir);
    const coreDb = createTestCoreDb(dir);
    applyMigrations(coreDb);
    const store = createTestStore({ dataRoot: dir });
    const { deploymentId } = readDataRootLayoutMarker(dir);
    try {
      const targetId = 'host-u3-a1';
      const userId = ensureLocalUser(coreDb);
      const workspace = await store.createWorkspace('u3-a1-ws');
      recordWorkspaceOwnerMembership({
        coreDb,
        workspaceId: workspace.id,
        ownerUserId: userId,
      });
      const entry = createSchedulerAdmissionEntry(coreDb, {
        queueEntryId: 'queue-u3-a1',
        backendId: 'nanohost',
        triggerActor: { kind: 'user', id: userId },
        workspaceId: workspace.id,
        threadId: 'th_01950000-0000-7000-8000-00000000a101',
        turnId: 'tu_01950000-0000-7000-8000-00000000a101',
        inputRef: {
          owner: { kind: 'workspace', workspaceId: workspace.id },
          inputId: 'in_u3_a1',
          digest: '1'.repeat(64),
        },
        requestedAgentId: 'agent_worker',
      });
      const attempt = createSchedulerExecutionAttempt(coreDb, { entry, preparationInput: {} });
      bindSchedulerExecutionAttemptSession(coreDb, {
        attemptId: attempt.attemptId,
        launchId: 'launch_01950000-0000-7000-8000-00000000a101',
      });
      finalizeSchedulerExecutionAttemptInput(coreDb, {
        attemptId: attempt.attemptId,
        inputRef: 'pkg-u3-a1',
        bindingRef: 'bind-u3-a1',
      });

      const incarnationId = 'sbxi_01950000-0000-7000-8000-00000000a101';
      const createRequestId = 'a1'.repeat(32);
      const spec: HostSandboxObjectSpec = {
        ...makeSandboxSpec(incarnationId, 'd1'.repeat(32)),
        createRequestId,
        attemptId: attempt.attemptId,
        leaseId: attempt.attemptId,
        packageSnapshotId: 'pkg-u3-a1',
        sandboxBindingRef: 'bind-u3-a1',
      };
      const executionId = `sandbox-allocation:${createRequestId}`;
      const runtimeTarget = await recordTestNativeRuntimeTarget(coreDb, targetId, {
        deploymentId,
        identityId: targetId,
        physicalEpoch: TEST_EPOCH,
      });
      const nativeStorage = currentAdmittedTestNanoHostStorage(coreDb);
      if (!nativeStorage) throw new Error(`NanoHost admission missing for ${targetId}`);
      const readiness = {
        targetId: runtimeTarget.targetId,
        identityId: runtimeTarget.identityId,
        deploymentId: runtimeTarget.deploymentId,
        connectionGeneration: runtimeTarget.connectionGeneration,
        connectionId: randomUUID(),
        physicalEpoch: runtimeTarget.physicalEpoch ?? TEST_EPOCH,
        receiptStoreId: runtimeTarget.receiptStoreId ?? TEST_STORE,
        nativeStorage,
      };
      admitReadyConnection(nativeStorage, readiness);
      const exchange = createNanoHostObjectExchange({
        requireExchangeReadiness: () => readiness,
        readCurrentReadiness: () => readiness,
        readFallbackTargetId: () => targetId,
        readNativeStorage: () => nativeStorage,
        readCoreDb: () => coreDb,
        onHealthySync: () => {},
        readSettledPreparedImage: async () => null,
        settlePreparedImage: async () => {},
        createNotEnqueuedError: (_op, _id, message) => new Error(`NOT_ENQUEUED:${message}`),
      });

      // Inject an ABORT trigger on host_desired_objects: failure rolls back BOTH Core allocation decision and Run.
      armU3DesiredInsertFault(coreDb);
      await expect(exchange.admitSandboxObject({ spec })).rejects.toThrow();
      expect(readU3ExecutionRootPresence(coreDb, executionId)).toBeUndefined();
      expect(readU3DesiredObject(coreDb, targetId, incarnationId)).toBeNull();

      // Drop trigger: BOTH Core allocation decision and desired Run commit together in one core.sqlite tx.
      disarmU3DesiredInsertFault(coreDb);
      const admittedResult = await exchange.admitSandboxObject({
        spec,
      });
      expect(admittedResult.revision).toBe(1);
      const allocRoot = readExecutionJournalRoot(coreDb, {
        owner: { kind: 'server' },
        executionId,
      });
      expect(allocRoot.definitionVersion).toBe(CORE_SANDBOX_ALLOCATION_EXECUTION_DEFINITION);
      const desiredRow = readU3DesiredObject(coreDb, targetId, incarnationId);
      expect(desiredRow).toMatchObject({
        want: 'run',
        originEpochId: TEST_EPOCH,
        settlementMeta: {
          originalExecutionRef: { executionId, stepId: `admit:${incarnationId}` },
          attemptId: attempt.attemptId,
          createRequestId,
        },
      });

      // Closing the attempt must refuse a successor allocation with zero Core allocation row and zero Run.
      markSchedulerExecutionAttemptClosing(coreDb, {
        attemptId: attempt.attemptId,
        cause: 'turn-completed',
      });
      const incarnation2 = 'sbxi_01950000-0000-7000-8000-00000000a102';
      const createRequest2 = 'a2'.repeat(32);
      await expect(
        exchange.admitSandboxObject({
          spec: {
            ...spec,
            incarnationId: incarnation2,
            sandboxId: incarnation2,
            backendSessionId: incarnation2,
            createRequestId: createRequest2,
          },
        })
      ).rejects.toThrow(/NOT_ENQUEUED/);
      expect(
        readU3ExecutionRootPresence(coreDb, `sandbox-allocation:${createRequest2}`)
      ).toBeUndefined();
      expect(readU3DesiredObject(coreDb, targetId, incarnation2)).toBeNull();
    } finally {
      closeTestCoreDb(coreDb);
    }
  });

  it('U2 A4: cancelling an image intent via image-abandon(accepted:false) atomically withdraws its desired Run', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'openkit-u3-a4-image-'));
    rememberTemp(dir);
    const coreDb = createTestCoreDb(dir);
    applyMigrations(coreDb);
    const { deploymentId } = readDataRootLayoutMarker(dir);
    const admitted = await openAdmittedTestNanoHost(coreDb);
    try {
      const targetId = 'host-u3-a4';
      await transitionAdmittedNanoHostRuntimeTarget(admitted.value, {
        kind: 'allocate',
        targetId,
        identityId: targetId,
        deploymentId,
        observedAt: '2026-12-14T00:00:00.000Z',
      });
      await transitionAdmittedNanoHostRuntimeTarget(admitted.value, {
        kind: 'ready',
        targetId,
        identityId: targetId,
        deploymentId,
        connectionGeneration: 1,
        slotCount: 2,
        freshEmpty: true,
        predecessorFenced: true,
        ready: true,
        hostSequence: 1,
        liveSandboxes: [],
        liveMounts: [],
        physicalEpoch: TEST_EPOCH,
        receiptStoreId: TEST_STORE,
        observedAt: '2026-12-14T00:00:00.000Z',
      });
      const expectedTenure = {
        targetId,
        identityId: targetId,
        deploymentId,
        physicalEpoch: TEST_EPOCH,
        connectionGeneration: 1,
        receiptStoreId: TEST_STORE,
        connectionId: randomUUID(),
      };
      admitReadyConnection(admitted.value, expectedTenure);

      const requestId = 'a4'.repeat(32);
      const executionId = 'exec-u3-a4-1';
      const stepId = 'step-u3-a4-1';
      const actor = { kind: 'user' as const, id: ensureLocalUser(coreDb) };
      const acquire = (
        objectId: string,
        executionId: string,
        stepId: string,
        workId: string,
        invocationId: string,
        imageReference = `ghcr.io/openkit/worker@${TEST_DIGEST}`
      ) =>
        publishCoreJournal(
          coreDb,
          {
            kind: 'image-intent',
            objectId,
            imageReference,
            workId,
            actor,
            target: {
              targetId,
              identityId: targetId,
              deploymentId,
              connectionGeneration: 1,
              physicalEpoch: TEST_EPOCH,
            },
            settlementMeta: {
              operation: 'image.acquire',
              authoredArtifactId: 'ar_01950000-0000-7000-8000-0000000000a4',
              authoredArtifactVersion: 1,
              authoredContentDigest: TEST_DIGEST,
              inputDigest: TEST_DIGEST,
            },
          },
          {
            expectedTenure,
            originalKey: { kind: 'host-desired-object', scope: targetId, key: objectId },
          },
          imageContext(executionId, stepId, invocationId)
        );
      const admitFirst = () => acquire(requestId, executionId, stepId, 'work-u3-a4', 'inv-u3-a4');
      const fresh = JSON.parse((await admitFirst())!);
      expect(fresh).toMatchObject({ admission: 'fresh', stepState: 'intent' });
      expect(readU3DesiredObject(coreDb, targetId, requestId)?.want).toBe('run');

      await publishCoreJournal(coreDb, {
        kind: 'image-abandon',
        ref: { execution: { owner: { kind: 'server' }, executionId }, stepId },
        accepted: false,
      });
      const stepAfter = readExecutionJournalInvocation(coreDb, {
        execution: { owner: { kind: 'server' }, executionId },
        stepId,
      });
      expect(stepAfter.state).toBe('cancelled');
      expect(JSON.parse((await admitFirst())!)).toEqual({
        admission: 'replay',
        stepState: 'cancelled',
        invocationJson: fresh.invocationJson,
      });
      const desiredAfter = readU3DesiredSet(coreDb, targetId);
      expect(desiredAfter.revision).toBe(2);
      // S2: a mark-0 withdrawal in its own transaction goes straight to forget.
      expect(desiredAfter.objects.find((entry) => entry.id === requestId)?.want).toBe('forget');

      // RB31: withdrawal alone cannot settle an acquisition seen by the Host.
      const requestId2 = 'a5'.repeat(32);
      const executionId2 = 'exec-u3-a4-2';
      const stepId2 = 'step-u3-a4-2';
      await acquire(requestId2, executionId2, stepId2, 'work-u3-a4-2', 'inv-u3-a4-2');
      const revBeforeSync = readU3DesiredSet(coreDb, targetId).revision;
      // Emit revBeforeSync first so appliedRevision=revBeforeSync is within Core's Epoch sent bound (B-R3).
      await publishCoreJournal(
        coreDb,
        {
          kind: 'host-desired-objects',
          mutation: {
            kind: 'apply-sync',
            targetId,
            inventory: HostObjectInventorySchema.parse({
              schemaVersion: 1,
              session: {
                physicalEpoch: TEST_EPOCH,
                connectionGeneration: 1,
                receiptStoreId: TEST_STORE,
              },
              seq: 1,
              appliedRevision: 0,
              health: { status: 'healthy', ownerReviewLagMs: 0 },
              objects: [],
            }),
          },
        },
        { expectedTenure }
      );
      await publishCoreJournal(
        coreDb,
        {
          kind: 'host-desired-objects',
          mutation: {
            kind: 'apply-sync',
            targetId,
            inventory: HostObjectInventorySchema.parse({
              schemaVersion: 1,
              session: {
                physicalEpoch: TEST_EPOCH,
                connectionGeneration: 1,
                receiptStoreId: TEST_STORE,
              },
              seq: 2,
              appliedRevision: revBeforeSync,
              health: { status: 'healthy', ownerReviewLagMs: 0 },
              objects: [
                { id: requestId, kind: 'image', phase: 'queued', waitsFor: [] },
                {
                  id: requestId2,
                  kind: 'image',
                  phase: 'attempting',
                  attempt: 1,
                  step: 'pulling',
                  startedAtMs: 1_000,
                  deadlineMs: 60_000,
                },
              ],
            }),
          },
        },
        { expectedTenure }
      );
      await publishCoreJournal(coreDb, {
        kind: 'image-abandon',
        ref: {
          execution: { owner: { kind: 'server' }, executionId: executionId2 },
          stepId: stepId2,
        },
        accepted: false,
      });
      const stepAfterObserved = readExecutionJournalInvocation(coreDb, {
        execution: { owner: { kind: 'server' }, executionId: executionId2 },
        stepId: stepId2,
      });
      expect(stepAfterObserved.state).toBe('intent');
      const exposed = readU3DesiredObject(coreDb, targetId, requestId2);
      expect(exposed?.contactLevel).toBeGreaterThanOrEqual(1);
      expect(exposed).toMatchObject({ want: 'absent', settledAt: null });

      // A3: image-intent without imageReference is refused as a whole (0 intent, 0 desired row),
      // and admitImageObject never performs a second repair upsert when desiredCommitted is true.
      const requestId3 = 'a3'.repeat(32);
      const executionId3 = 'exec-u3-a3-missing-ref';
      const stepId3 = 'step-u3-a3-missing-ref';
      await expect(
        acquire(requestId3, executionId3, stepId3, 'work-u3-a3', 'inv-u3-a3', '')
      ).rejects.toThrow();
      expect(readU3ExecutionRootPresence(coreDb, executionId3)).toBeUndefined();
      expect(readU3DesiredObject(coreDb, targetId, requestId3)).toBeNull();

      const runtimeTarget = await recordTestNativeRuntimeTarget(coreDb, targetId, {
        deploymentId,
        identityId: targetId,
        physicalEpoch: TEST_EPOCH,
      });
      const nativeStorage = currentAdmittedTestNanoHostStorage(coreDb);
      if (!nativeStorage) throw new Error(`NanoHost admission missing for ${targetId}`);
      const readiness = {
        targetId: runtimeTarget.targetId,
        identityId: runtimeTarget.identityId,
        deploymentId: runtimeTarget.deploymentId,
        connectionGeneration: runtimeTarget.connectionGeneration,
        connectionId: expectedTenure.connectionId,
        physicalEpoch: runtimeTarget.physicalEpoch ?? TEST_EPOCH,
        receiptStoreId: runtimeTarget.receiptStoreId ?? TEST_STORE,
        nativeStorage,
      };
      const exchange = createNanoHostObjectExchange({
        requireExchangeReadiness: () => readiness,
        readCurrentReadiness: () => readiness,
        readFallbackTargetId: () => targetId,
        readNativeStorage: () => nativeStorage,
        readCoreDb: () => coreDb,
        onHealthySync: () => {},
        admitCoreImageJournal: async () => ({
          originalExecutionRef: { executionId: executionId3, stepId: stepId3 },
          desiredCommitted: true,
          abandon: async () => {},
        }),
        readSettledPreparedImage: async () => null,
        settlePreparedImage: async () => {},
        createNotEnqueuedError: (_op, _id, message) => new Error(message),
      });
      await expect(
        exchange.admitImageObject({
          operation: 'image.acquire',
          objectId: requestId3,
          spec: { operation: 'acquire', imageReference: `ghcr.io/openkit/worker@${TEST_DIGEST}` },
          settlementMeta: {
            operation: 'image.acquire',
            authoredArtifactId: 'ar_01950000-0000-7000-8000-0000000000a3',
            authoredArtifactVersion: 1,
            authoredContentDigest: TEST_DIGEST,
            inputDigest: TEST_DIGEST,
          },
          imageExecution: {
            actor: { kind: 'user', id: ensureLocalUser(coreDb) },
            workId: 'work-u3-a3',
          },
        })
      ).rejects.toMatchObject({ status: 500, code: 'nanohost_object_store_unavailable' });
      expect(readU3DesiredObject(coreDb, targetId, requestId3)).toBeNull();
    } finally {
      closeTestCoreDb(coreDb);
    }
  });

  it('static check: internal discharge, markSettledAndForget, prior_epoch_receipt, and inspection side ledgers are gone', () => {
    const filesToCheck = [
      'storage/control-store-worker-client.ts',
      'storage/nanohost-desired-objects-native.ts',
      'storage/core-journal-codecs.ts',
      'storage/core-journal-native.ts',
      'storage/nanohost-transport-owner.ts',
      'runtime/nanohost-object-exchange.ts',
      'runtime/nanohost-session-dispatch.ts',
    ];
    const forbidden = [
      'internal-discharge-forget',
      'applyHostDesiredObjectsInternalDischarge',
      'markSettledAndForget',
      'prior_epoch_receipt',
      'takeRetirementInspectionCarriage',
      'journalReceiver.inspections',
      'verifiedReceipt',
    ];
    for (const rel of filesToCheck) {
      const content = readFileSync(join(SRC_ROOT, rel), 'utf8');
      for (const token of forbidden) {
        expect(content, `${rel} must not contain ${token}`).not.toContain(token);
      }
    }
  });
});
