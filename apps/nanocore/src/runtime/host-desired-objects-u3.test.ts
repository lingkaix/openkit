// openkit-test-platform: posix
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalJsonText, type ExecutionJournalIntent } from '@openkit/protocol';
import { HostObjectInventorySchema, type HostSandboxObjectSpec } from '@openkit/worker-protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import { commandInputHash } from '../storage/control-store-input.js';
import { getControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { openCoreDb, serverStoragePath } from '../storage/db.js';
import { readDataRootLayoutMarker } from '../storage/fs-layout.js';
import { applyMigrations } from '../storage/migrate.js';
import {
  ControlNanoHostDesiredObjectsInputSchema,
  readNanoHostDesiredObject,
  readNanoHostDesiredSet,
} from '../storage/nanohost-desired-objects-native.js';
import { transitionAdmittedNanoHostRuntimeTarget } from '../storage/nanohost-transport-owner.js';
import { nativeProductScope } from '../storage/workspace-file-records.js';
import {
  currentAdmittedTestNanoHostStorage,
  openAdmittedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { recordTestNativeRuntimeTarget } from '../test-support/native-environment.js';
import { createModeledNanoHostObjectExchange } from '../test-support/stock-nanohost-peer.js';
import { createTestStore, disposeTestStore } from '../test-support/store.js';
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
  CORE_IDLE_CLEANUP_EXECUTION_DEFINITION,
  CORE_IMAGE_ACQUIRE_EXECUTION_DEFINITION,
  CORE_SANDBOX_ALLOCATION_EXECUTION_DEFINITION,
  CORE_WORKSPACE_RECOVERY_EXECUTION_DEFINITION,
  encodeExecutionJournalValue,
  executionJournalProcessWitness,
  readExecutionJournalInvocation,
  readExecutionJournalLinkedInspections,
  readExecutionJournalRoot,
  retirementInspectionRef,
  writeExecutionJournalIntent,
  writeRetirementInspectionStep,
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

/** One refused Host report for an object and sequence. S7 records that evidence and does not Forget. */
function refusedEvidenceRows(
  sqlite: ReturnType<typeof openCoreDb>['sqlite'],
  objectId: string,
  seq: number
) {
  return sqlite
    .prepare(
      `SELECT object_id AS objectId, last_observed_seq AS seq
       FROM host_desired_objects
       WHERE object_id = ? AND last_observed_seq = ?
         AND instr(last_status_json, 'never_started') > 0`
    )
    .all(objectId, seq);
}

function executionStepState(
  sqlite: ReturnType<typeof openCoreDb>['sqlite'],
  executionId: string,
  stepId: string
) {
  return sqlite
    .prepare('SELECT state FROM control_execution_steps WHERE execution_id = ? AND step_id = ?')
    .pluck()
    .get(executionId, stepId);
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

async function writeOpenCoreIdleDeleteIntent(
  coreDb: ReturnType<typeof openCoreDb>,
  input: {
    readonly targetId: string;
    readonly deploymentId: string;
    readonly incarnationId: string;
    readonly deleteRequestId: string;
    readonly attemptId: string;
    readonly sandboxBindingRef: string;
  }
) {
  const ownerUserId = ensureLocalUser(coreDb);
  const store = createTestStore({ dataRoot: coreDb.dataRoot });
  const workspace = await store.createWorkspace('U3 idle delete witness');
  const thread = await store.createThread(workspace.id, 'U3 idle delete thread');
  recordWorkspaceOwnerMembership({ coreDb, workspaceId: workspace.id, ownerUserId });
  const turnId = 'tu_01950000-0000-7000-8000-000000000301';
  const queueEntryId = 'q_01950000-0000-7000-8000-000000000301';
  const entry = createSchedulerAdmissionEntry(coreDb, {
    queueEntryId,
    requestId: 'req_u3_test',
    workspaceId: workspace.id,
    threadId: thread.id,
    turnId,
    backendId: 'nanohost',
    requestedAgentId: 'agent_u3_test',
    inputRef: {
      owner: { kind: 'workspace', workspaceId: workspace.id },
      inputId: 'in_u3_test',
      digest: '1'.repeat(64),
    },
    triggerActor: { kind: 'user', id: ownerUserId },
  });
  createSchedulerExecutionAttempt(coreDb, {
    entry,
    attemptId: input.attemptId,
    preparationInput: { admission: entry },
  });
  const nowNs = BigInt(Date.now()) * 1_000_000n;
  const makeSpan = (spanId: string, name: string, parentSpanId?: string) => ({
    traceId: '1'.repeat(32),
    spanId,
    ...(parentSpanId ? { parentSpanId } : {}),
    flags: 0,
    name,
    kind: 'INTERNAL' as const,
    startTimeUnixNano: nowNs,
    endTimeUnixNano: null,
    status: { code: 'UNSET' as const },
    attributes: [],
    droppedAttributesCount: 0,
    events: [],
    droppedEventsCount: 0,
    links: [],
    droppedLinksCount: 0,
    instrumentationScope: {
      name: 'openkit.execution',
      version: CORE_IDLE_CLEANUP_EXECUTION_DEFINITION,
      attributes: [],
      droppedAttributesCount: 0,
    },
    resource: { attributes: [], droppedAttributesCount: 0 },
  });
  const intent: ExecutionJournalIntent = {
    execution: {
      ref: { owner: { kind: 'server' }, executionId: `idle-cleanup:${input.deleteRequestId}` },
      definitionVersion: CORE_IDLE_CLEANUP_EXECUTION_DEFINITION,
      workId: input.deleteRequestId,
      fingerprint: commandInputHash({
        operation: 'sandbox.delete',
        requestId: input.deleteRequestId,
        incarnationId: input.incarnationId,
      }),
      exclusionRefs: [],
      span: makeSpan('2'.repeat(16), 'Core idle cleanup'),
    },
    stepId: `effect:${input.deleteRequestId}`,
    parentStepId: null,
    parent: null,
    inspectedStep: null,
    carriage: {
      operation: 'sandbox.delete',
      requestId: input.deleteRequestId,
      sequence: null,
      bindingRef: input.sandboxBindingRef,
      sandboxId: input.incarnationId,
      incarnationId: input.incarnationId,
    },
    control: {
      definitionVersion: CORE_IDLE_CLEANUP_EXECUTION_DEFINITION,
      kind: 'release',
      target: {
        backendKind: 'nanohost',
        targetId: input.targetId,
        allocationRef: input.sandboxBindingRef,
      },
      workId: input.deleteRequestId,
      operationId: input.deleteRequestId,
      attemptId: input.attemptId,
      invocationId: `inv:${input.deleteRequestId}`,
      actor: { kind: 'user', id: ownerUserId },
      inputRefs: [commandInputHash({ attemptId: input.attemptId, sandboxId: input.incarnationId })],
      outputRefs: [],
      fingerprint: commandInputHash({
        operation: 'sandbox.delete',
        requestId: input.deleteRequestId,
        incarnationId: input.incarnationId,
      }),
      permittingDecisionRef: null,
      authorityRefs: [`nanohost-target/v1:${input.deploymentId}:${input.targetId}:1:${TEST_EPOCH}`],
      retryDeclarationRef: CORE_IDLE_CLEANUP_EXECUTION_DEFINITION,
      retryPermitted: false,
      deadlineUnixNano: nowNs + 900_000_000_000n,
      physicalFenceRefs: [TEST_EPOCH],
    },
    span: makeSpan('3'.repeat(16), 'sandbox.delete', '2'.repeat(16)),
  };
  coreDb.sqlite.transaction(() => {
    writeExecutionJournalIntent(coreDb, intent, executionJournalProcessWitness());
  })();
}

describe('W1-U3 deciding invariants: discharge only inside owner transaction', () => {
  it('S7 a never_started after the Host reported the object does not fail the exchange', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'openkit-u3-contact-'));
    rememberTemp(dir);
    const coreDb = openCoreDb(dir);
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
        onHealthySync: () => {
          leaseRenewals += 1;
        },
        readSettledPreparedImage: async () => null,
        settlePreparedImage: async () => {},
        createNotEnqueuedError: (_op, _id, message) => new Error(message),
      });

      const s1 = 'sbxi_01950000-0000-7000-8000-000000000301';
      const delId = 'a'.repeat(64);
      await exchange.admitSandboxObject({ spec: makeSandboxSpec(s1, delId) });

      // Sync 1: Sandbox is running -> ever_contacted becomes true.
      const sync1 = HostObjectInventorySchema.parse({
        schemaVersion: 1,
        session: {
          physicalEpoch: TEST_EPOCH,
          connectionGeneration: runtimeTarget.connectionGeneration,
          receiptStoreId: TEST_STORE,
        },
        seq: 1,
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
      expect(readNanoHostDesiredObject(coreDb.sqlite, targetId, s1)?.everContacted).toBe(true);
      expect(leaseRenewals).toBe(1);

      await exchange.withdrawSandboxObject({ incarnationId: s1, deleteRequestId: delId });
      const before = readNanoHostDesiredObject(coreDb.sqlite, targetId, s1);
      const revBefore = readNanoHostDesiredSet(coreDb.sqlite, targetId).revision;
      expect(before?.want).toBe('absent');

      // Sync 2: never_started after the Host already reported this object is a per-object non-proof.
      const forgedSync2 = HostObjectInventorySchema.parse({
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
        Buffer.from(JSON.stringify(forgedSync2), 'utf8')
      );
      expect(refused.revision).toBe(revBefore);

      // Refused evidence once for this object and sequence; the withdrawal stays open; one renewal.
      expect(refusedEvidenceRows(coreDb.sqlite, s1, 2)).toHaveLength(1);
      const afterRefusal = readNanoHostDesiredObject(coreDb.sqlite, targetId, s1);
      expect(afterRefusal?.want).toBe('absent');
      expect(afterRefusal?.settledAt).toBeNull();
      expect(afterRefusal?.forgottenAt).toBeNull();
      expect(readNanoHostDesiredSet(coreDb.sqlite, targetId).revision).toBe(revBefore);
      expect(leaseRenewals).toBe(2);

      // The next sequence's exact_stop still discharges want->forget and bumps rev once.
      const validSync2 = HostObjectInventorySchema.parse({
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
      const desired = await exchange.exchange(
        conn,
        Buffer.from(JSON.stringify(validSync2), 'utf8')
      );
      expect(desired.revision).toBe(revBefore + 1);
      expect(desired.objects[0]).toMatchObject({ id: s1, want: 'forget' });
      expect(leaseRenewals).toBe(3);
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('S2 a mark-zero withdrawal forgets and cancels, and a late exact_stop leaves that step without a receipt', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'openkit-u3-a5a6-'));
    rememberTemp(dir);
    const coreDb = openCoreDb(dir);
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
      await exchange.admitSandboxObject({ spec });
      // The idle-delete step is open before the mark-zero withdrawal, so that withdrawal can settle it.
      await writeOpenCoreIdleDeleteIntent(coreDb, {
        targetId,
        deploymentId,
        incarnationId: s1,
        deleteRequestId: delId,
        attemptId,
        sandboxBindingRef: spec.sandboxBindingRef,
      });
      // Withdraw WITHOUT setting idleDeleteReceiptRequired in settlementMeta (R5 A5 #2 + A6).
      await exchange.withdrawSandboxObject({ incarnationId: s1, deleteRequestId: delId });
      const revBefore = readNanoHostDesiredSet(coreDb.sqlite, targetId).revision;
      const withdrawn = readNanoHostDesiredObject(coreDb.sqlite, targetId, s1);
      expect(withdrawn?.everContacted).toBe(false);
      // S2: mark 0 goes straight to forget and cancels the step.
      expect(withdrawn?.want).toBe('forget');
      expect(executionStepState(coreDb.sqlite, `idle-cleanup:${delId}`, `effect:${delId}`)).toBe(
        'cancelled'
      );

      // never_started does not fail the exchange, does not Forget again, and renews once.
      const forgedNeverStarted = HostObjectInventorySchema.parse({
        schemaVersion: 1,
        session: {
          physicalEpoch: TEST_EPOCH,
          connectionGeneration: runtimeTarget.connectionGeneration,
          receiptStoreId: TEST_STORE,
        },
        seq: 1,
        appliedRevision: revBefore,
        health: { status: 'healthy', ownerReviewLagMs: 0 },
        objects: [{ id: s1, kind: 'sandbox', phase: 'absent', proof: { kind: 'never_started' } }],
      });
      const refused = await exchange.exchange(
        conn,
        Buffer.from(JSON.stringify(forgedNeverStarted), 'utf8')
      );
      expect(refused.revision).toBe(revBefore);
      expect(refusedEvidenceRows(coreDb.sqlite, s1, 1)).toHaveLength(1);
      expect(readNanoHostDesiredObject(coreDb.sqlite, targetId, s1)?.want).toBe('forget');
      expect(executionStepState(coreDb.sqlite, `idle-cleanup:${delId}`, `effect:${delId}`)).toBe(
        'cancelled'
      );
      expect(readNanoHostDesiredSet(coreDb.sqlite, targetId).revision).toBe(revBefore);
      expect(leaseRenewals).toBe(1);

      // S6: the object was never emitted, so this late exact_stop is decided from retained evidence.
      // It must not consume a receipt on the step the withdrawal already cancelled, or bump the revision.
      const lateExactStop = HostObjectInventorySchema.parse({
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
      expect(readNanoHostDesiredObject(coreDb.sqlite, targetId, s1)?.want).toBe('forget');
      expect(executionStepState(coreDb.sqlite, `idle-cleanup:${delId}`, `effect:${delId}`)).toBe(
        'cancelled'
      );
      expect(leaseRenewals).toBe(2);
      const originalStep = readExecutionJournalInvocation(coreDb, {
        execution: { owner: { kind: 'server' }, executionId: `idle-cleanup:${delId}` },
        stepId: `effect:${delId}`,
      });
      expect(readCoreIdleDeleteReceipt(coreDb, originalStep)).toBeNull();
    } finally {
      await disposeTestStore(dir);
      coreDb.sqlite.close();
    }
  });

  it('S3 an exact_stop consumes the idle-delete receipt of a Sandbox the Sync listed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'openkit-u3-receipt-'));
    rememberTemp(dir);
    const coreDb = openCoreDb(dir);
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
      await exchange.admitSandboxObject({ spec });
      const listedRevision = readNanoHostDesiredSet(coreDb.sqlite, targetId).revision;
      const listed = HostObjectInventorySchema.parse({
        schemaVersion: 1,
        session: {
          physicalEpoch: TEST_EPOCH,
          connectionGeneration: runtimeTarget.connectionGeneration,
          receiptStoreId: TEST_STORE,
        },
        seq: 1,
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
      expect(readNanoHostDesiredObject(coreDb.sqlite, targetId, s1)?.everContacted).toBe(true);
      expect(leaseRenewals).toBe(1);

      await writeOpenCoreIdleDeleteIntent(coreDb, {
        targetId,
        deploymentId,
        incarnationId: s1,
        deleteRequestId: delId,
        attemptId,
        sandboxBindingRef: spec.sandboxBindingRef,
      });
      await exchange.withdrawSandboxObject({ incarnationId: s1, deleteRequestId: delId });
      const revBefore = readNanoHostDesiredSet(coreDb.sqlite, targetId).revision;
      const withdrawn = readNanoHostDesiredObject(coreDb.sqlite, targetId, s1);
      expect(withdrawn?.everContacted).toBe(true);
      expect(withdrawn?.want).toBe('absent');
      expect(executionStepState(coreDb.sqlite, `idle-cleanup:${delId}`, `effect:${delId}`)).toBe(
        'intent'
      );

      const workerClient = getControlStoreWorkerClient();
      const journalSpy = vi.spyOn(workerClient, 'submitWrite');
      const exactStop = HostObjectInventorySchema.parse({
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
      const desired = await exchange.exchange(conn, Buffer.from(JSON.stringify(exactStop), 'utf8'));
      const txCalls = journalSpy.mock.calls.filter(
        ([command]) => command.family === 'host-desired-objects'
      );
      journalSpy.mockRestore();
      expect(desired.revision).toBe(revBefore + 1);
      expect(desired.objects[0]).toMatchObject({ id: s1, want: 'forget' });
      expect(leaseRenewals).toBe(2);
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
    } finally {
      await disposeTestStore(dir);
      coreDb.sqlite.close();
    }
  });

  it('open Core retirement-inspection obligation rejects wrong storageRef atomically and settles receipt+forget+revision in one commit', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'openkit-u3-retire-'));
    rememberTemp(dir);
    const coreDb = openCoreDb(dir);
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
      coreDb.sqlite.transaction(() => {
        writeRetirementInspectionStep(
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
      })();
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
      const revBefore = readNanoHostDesiredSet(coreDb.sqlite, targetId).revision;

      // Forged storageRef in inspect result MUST reject atomically with zero trace and zero H1 renewal.
      const forgedInspect = HostObjectInventorySchema.parse({
        schemaVersion: 1,
        session: {
          physicalEpoch: TEST_EPOCH,
          connectionGeneration: runtimeTarget.connectionGeneration,
          receiptStoreId: TEST_STORE,
        },
        seq: 1,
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
      await expect(
        exchange.exchange(conn, Buffer.from(JSON.stringify(forgedInspect), 'utf8'))
      ).rejects.toMatchObject({ status: 409, code: 'nanohost_object_protocol_fault' });
      expect(readNanoHostDesiredObject(coreDb.sqlite, targetId, requestId)?.want).toBe('run');
      expect(readNanoHostDesiredObject(coreDb.sqlite, targetId, requestId)?.lastStatus).toBeNull();
      expect(readExecutionJournalRoot(coreDb, ref.execution).phase).toBe('open');
      expect(leaseRenewals).toBe(0);

      const workerClient = getControlStoreWorkerClient();
      const journalSpy = vi.spyOn(workerClient, 'submitWrite');

      // Valid inspect result settles Core retirement inspection receipt + advances want->forget + bumps rev ONCE.
      const validInspect = HostObjectInventorySchema.parse({
        schemaVersion: 1,
        session: {
          physicalEpoch: TEST_EPOCH,
          connectionGeneration: runtimeTarget.connectionGeneration,
          receiptStoreId: TEST_STORE,
        },
        seq: 1,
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
        ([command]) => command.family === 'host-desired-objects'
      );
      journalSpy.mockRestore();
      expect(desired.revision).toBe(revBefore + 1);
      expect(desired.objects[0]).toMatchObject({ id: requestId, want: 'forget' });
      expect(txCalls).toHaveLength(1);
      expect(readExecutionJournalRoot(coreDb, ref.execution).phase).toBe('closed');
      expect(readExecutionJournalLinkedInspections(coreDb, ref)).toHaveLength(1);
      expect(leaseRenewals).toBe(1);
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('S7 a forged export digest does not fail the exchange', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'openkit-u3-batch-'));
    rememberTemp(dir);
    const coreDb = openCoreDb(dir);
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
      await exchange.admitSandboxObject({ spec: makeSandboxSpec(s1, delId) });
      const listedRevision = readNanoHostDesiredSet(coreDb.sqlite, targetId).revision;
      const listed = HostObjectInventorySchema.parse({
        schemaVersion: 1,
        session: {
          physicalEpoch: TEST_EPOCH,
          connectionGeneration: runtimeTarget.connectionGeneration,
          receiptStoreId: TEST_STORE,
        },
        seq: 1,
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
      expect(readNanoHostDesiredObject(coreDb.sqlite, targetId, s1)?.everContacted).toBe(true);
      await exchange.withdrawSandboxObject({ incarnationId: s1, deleteRequestId: delId });
      expect(readNanoHostDesiredObject(coreDb.sqlite, targetId, s1)?.want).toBe('absent');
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
      const revBefore = readNanoHostDesiredSet(coreDb.sqlite, targetId).revision;

      // A mismatched export digest is a per-object contradictory final (S4, S7).
      // The exchange stands, the sibling exact_stop still forgets, and the transfer goes to absent.
      const mixedBadSync = HostObjectInventorySchema.parse({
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
      const journalSpy = vi.spyOn(workerClient, 'submitWrite');
      const answer = await exchange
        .exchange(conn, Buffer.from(JSON.stringify(mixedBadSync), 'utf8'))
        .catch((error: unknown) => error);
      const txCalls = journalSpy.mock.calls.filter(
        ([command]) => command.family === 'host-desired-objects'
      );
      journalSpy.mockRestore();
      expect(answer).not.toBeInstanceOf(Error);
      expect(readNanoHostDesiredObject(coreDb.sqlite, targetId, s1)?.want).toBe('forget');
      expect(readNanoHostDesiredObject(coreDb.sqlite, targetId, t1)?.want).toBe('absent');
      expect(readNanoHostDesiredSet(coreDb.sqlite, targetId).revision).toBe(revBefore + 1);
      expect(txCalls).toHaveLength(1);
      expect(leaseRenewals).toBe(2);
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('exact_stop and a matching export digest discharge both objects in one revision', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'openkit-u3-batch-ok-'));
    rememberTemp(dir);
    const coreDb = openCoreDb(dir);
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
      await exchange.admitSandboxObject({ spec: makeSandboxSpec(s1, delId) });
      const listedRevision = readNanoHostDesiredSet(coreDb.sqlite, targetId).revision;
      const listed = HostObjectInventorySchema.parse({
        schemaVersion: 1,
        session: {
          physicalEpoch: TEST_EPOCH,
          connectionGeneration: runtimeTarget.connectionGeneration,
          receiptStoreId: TEST_STORE,
        },
        seq: 1,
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
      expect(readNanoHostDesiredObject(coreDb.sqlite, targetId, s1)?.everContacted).toBe(true);
      await exchange.withdrawSandboxObject({ incarnationId: s1, deleteRequestId: delId });
      expect(readNanoHostDesiredObject(coreDb.sqlite, targetId, s1)?.want).toBe('absent');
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
      const revBefore = readNanoHostDesiredSet(coreDb.sqlite, targetId).revision;
      const workerClient = getControlStoreWorkerClient();
      const journalSpy = vi.spyOn(workerClient, 'submitWrite');
      const validBatchSync = HostObjectInventorySchema.parse({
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
        ([command]) => command.family === 'host-desired-objects'
      );
      journalSpy.mockRestore();
      expect(desired.revision).toBe(revBefore + 1);
      const wants = new Map(desired.objects.map((object) => [object.id, object.want]));
      expect(wants.get(t1)).toBe('forget');
      expect(wants.get(s1)).toBe('forget');
      expect(txCalls).toHaveLength(1);
      expect(leaseRenewals).toBe(2);
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('A5 consumer forgery refused and absent status on want=run object is rejected atomically', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'openkit-u3-forged-'));
    rememberTemp(dir);
    const coreDb = openCoreDb(dir);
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
      await exchange.admitSandboxObject({ spec: makeSandboxSpec(s1, '9'.repeat(64)) });
      const revBefore = readNanoHostDesiredSet(coreDb.sqlite, targetId).revision;

      // Reporting absent while want is still 'run' is rejected atomically.
      const prematureAbsent = HostObjectInventorySchema.parse({
        schemaVersion: 1,
        session: {
          physicalEpoch: TEST_EPOCH,
          connectionGeneration: runtimeTarget.connectionGeneration,
          receiptStoreId: TEST_STORE,
        },
        seq: 1,
        appliedRevision: revBefore,
        health: { status: 'healthy', ownerReviewLagMs: 0 },
        objects: [{ id: s1, kind: 'sandbox', phase: 'absent', proof: { kind: 'never_started' } }],
      });
      await expect(
        exchange.exchange(conn, Buffer.from(JSON.stringify(prematureAbsent), 'utf8'))
      ).rejects.toMatchObject({ status: 409, code: 'nanohost_object_protocol_fault' });
      expect(readNanoHostDesiredObject(coreDb.sqlite, targetId, s1)?.want).toBe('run');
      expect(leaseRenewals).toBe(0);

      // Running sandbox stays want='run' despite rogue consumer returning markSettledAndForget.
      const runningSync = HostObjectInventorySchema.parse({
        schemaVersion: 1,
        session: {
          physicalEpoch: TEST_EPOCH,
          connectionGeneration: runtimeTarget.connectionGeneration,
          receiptStoreId: TEST_STORE,
        },
        seq: 1,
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
      expect(readNanoHostDesiredObject(coreDb.sqlite, targetId, s1)?.settledAt).toBeNull();
      expect(leaseRenewals).toBe(1);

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
      coreDb.sqlite.close();
    }
  });

  it('A8 witness: rejects conflicting-content seq replay with zero trace and accepts identical-content replay idempotently', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'openkit-u3-a8-'));
    rememberTemp(dir);
    const coreDb = openCoreDb(dir);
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
      const revBefore = readNanoHostDesiredSet(coreDb.sqlite, targetId).revision;

      const sync1 = HostObjectInventorySchema.parse({
        schemaVersion: 1,
        session: {
          physicalEpoch: TEST_EPOCH,
          connectionGeneration: runtimeTarget.connectionGeneration,
          receiptStoreId: TEST_STORE,
        },
        seq: 1,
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
      expect(leaseRenewals).toBe(1);

      // Conflicting-content replay at seq=1 MUST fail 409 without renewing H1 or altering rows.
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
      ).rejects.toMatchObject({ status: 409, code: 'nanohost_object_sync_rejected' });
      expect(readNanoHostDesiredSet(coreDb.sqlite, targetId).revision).toBe(revBefore + 1);
      expect(leaseRenewals).toBe(1);

      // Identical-content replay at seq=1 succeeds idempotently with zero extra revision bump.
      const replay = await exchange.exchange(conn, Buffer.from(JSON.stringify(sync1), 'utf8'));
      expect(replay.revision).toBe(revBefore + 1);
      expect(replay.objects).toEqual(first.objects);
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('Part TS A3 + U2 identity: refuses mismatched withdraw spec, non-entity/mismatched backendSessionId upsert, and originalExecutionRef rebind', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'openkit-u3-part-ts-a3-'));
    rememberTemp(dir);
    const coreDb = openCoreDb(dir);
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
        readSettledPreparedImage: async () => null,
        settlePreparedImage: async () => {},
        createNotEnqueuedError: (_op, _id, message) => new Error(message),
      });

      const s1 = 'sbxi_01950000-0000-7000-8000-000000000311';
      const s2 = 'sbxi_01950000-0000-7000-8000-000000000312';
      const specS2 = makeSandboxSpec(s2, 'a'.repeat(64));
      await exchange.admitSandboxObject({ spec: specS2 });
      expect(readNanoHostDesiredObject(coreDb.sqlite, targetId, s2)?.want).toBe('run');

      // withdrawSandboxObject(S1, spec: S2) MUST fail before any write, leaving S2=run/1 and S1=null.
      await expect(
        exchange.withdrawSandboxObject({ incarnationId: s1, spec: specS2, stopMode: 'live' })
      ).rejects.toMatchObject({ status: 409, code: 'nanohost_object_protocol_fault' });
      expect(readNanoHostDesiredObject(coreDb.sqlite, targetId, s1)).toBeNull();
      expect(readNanoHostDesiredObject(coreDb.sqlite, targetId, s2)?.want).toBe('run');
      expect(readNanoHostDesiredSet(coreDb.sqlite, targetId).revision).toBe(1);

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
      const imgId = 'img-u3-immut';
      await exchange.upsertDesiredObject(
        targetId,
        {
          id: imgId,
          kind: 'image',
          want: 'run',
          spec: { operation: 'acquire', imageReference: `ghcr.io/openkit/w@${TEST_DIGEST}` },
        },
        { originalExecutionRef: { executionId: 'orig-exec', stepId: 'orig-step' } }
      );
      await expect(
        exchange.advanceDesiredWant(targetId, imgId, 'run', {
          originalExecutionRef: { executionId: 'other-exec', stepId: 'other-step' },
        })
      ).rejects.toMatchObject({ status: 409, code: 'nanohost_object_spec_conflict' });
      expect(
        readNanoHostDesiredObject(coreDb.sqlite, targetId, imgId)?.settlementMeta
          ?.originalExecutionRef
      ).toEqual({ executionId: 'orig-exec', stepId: 'orig-step' });
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('Part TS A9: rejects invalid storage capacity, short deleteRequestId for stop receiver, and invalid Create storageEvidence with zero rows changed and zero H1 renewal', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'openkit-u3-part-ts-a9-'));
    rememberTemp(dir);
    const coreDb = openCoreDb(dir);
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
        onHealthySync: () => {
          leaseRenewals += 1;
        },
        readSettledPreparedImage: async () => null,
        settlePreparedImage: async () => {},
        settleSandboxStopReceipt: async () => true,
        createNotEnqueuedError: (_op, _id, message) => new Error(message),
      });

      // Counterexample 1: storage.inspect availableBytes > totalBytes with null settlementMeta.
      const inspectId = 'stor-a9-1';
      await exchange.upsertDesiredObject(targetId, {
        id: inspectId,
        kind: 'storage',
        want: 'run',
        spec: { operation: 'inspect', storageRef: 'wst_a9', attachmentGeneration: 1 },
      });
      const rev1 = readNanoHostDesiredSet(coreDb.sqlite, targetId).revision;
      await expect(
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
                seq: 1,
                appliedRevision: rev1,
                health: { status: 'healthy', ownerReviewLagMs: 0 },
                objects: [
                  {
                    id: inspectId,
                    kind: 'storage',
                    phase: 'succeeded',
                    attempt: 1,
                    result: {
                      storageRef: 'wst_a9',
                      state: 'available',
                      layoutDigest: TEST_DIGEST,
                      scopeDigest: TEST_DIGEST,
                      attachment: null,
                      capacity: { availableBytes: 21, totalBytes: 20 },
                      targets: [
                        { target: '/openkit/threads', volumeRef: 'vol_a9', initialized: true },
                      ],
                    },
                  },
                ],
              })
            ),
            'utf8'
          )
        )
      ).rejects.toMatchObject({ status: 409, code: 'nanohost_object_protocol_fault' });
      expect(readNanoHostDesiredObject(coreDb.sqlite, targetId, inspectId)?.lastStatus).toBeNull();
      expect(readNanoHostDesiredObject(coreDb.sqlite, targetId, inspectId)?.want).toBe('run');
      expect(leaseRenewals).toBe(0);

      // Counterexample 2: live withdraw with short deleteRequestId + stop receipt receiver.
      const sShort = 'sbxi_01950000-0000-7000-8000-000000000321';
      await exchange.admitSandboxObject({ spec: makeSandboxSpec(sShort, 'short') });
      await exchange.withdrawSandboxObject({ incarnationId: sShort, stopMode: 'live' });
      const rev2 = readNanoHostDesiredSet(coreDb.sqlite, targetId).revision;
      await expect(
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
                seq: 1,
                appliedRevision: rev2,
                health: { status: 'healthy', ownerReviewLagMs: 0 },
                objects: [
                  { id: inspectId, kind: 'storage', phase: 'queued', waitsFor: [] },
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
                ],
              })
            ),
            'utf8'
          )
        )
      ).rejects.toMatchObject({ status: 409, code: 'nanohost_object_protocol_fault' });
      expect(readNanoHostDesiredObject(coreDb.sqlite, targetId, sShort)?.lastStatus).toBeNull();
      expect(readNanoHostDesiredObject(coreDb.sqlite, targetId, sShort)?.want).toBe('absent');
      expect(leaseRenewals).toBe(0);

      // Counterexample 3: Sandbox Create failed with invalid storageEvidence kind.
      const sEv = 'sbxi_01950000-0000-7000-8000-000000000322';
      await exchange.admitSandboxObject({ spec: makeSandboxSpec(sEv, 'c'.repeat(64)) });
      const rev3 = readNanoHostDesiredSet(coreDb.sqlite, targetId).revision;
      await expect(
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
                seq: 1,
                appliedRevision: rev3,
                health: { status: 'healthy', ownerReviewLagMs: 0 },
                objects: [
                  { id: inspectId, kind: 'storage', phase: 'queued', waitsFor: [] },
                  { id: sShort, kind: 'sandbox', phase: 'queued', waitsFor: [] },
                  {
                    id: sEv,
                    kind: 'sandbox',
                    phase: 'failed',
                    attempt: 1,
                    cause: 'create_failed',
                    residue: 'none',
                    detail: {
                      failureCode: 'effect_failed',
                      outcomeDigest: TEST_DIGEST,
                      storageEvidence: { kind: 'invalid' },
                    },
                  },
                ],
              })
            ),
            'utf8'
          )
        )
      ).rejects.toMatchObject({ status: 409, code: 'nanohost_object_protocol_fault' });
      expect(readNanoHostDesiredObject(coreDb.sqlite, targetId, sEv)?.lastStatus).toBeNull();
      expect(readNanoHostDesiredObject(coreDb.sqlite, targetId, sEv)?.want).toBe('run');
      expect(leaseRenewals).toBe(0);

      // Corrected seq=1 with valid capacity (10/20) and valid storageEvidence ('not_touched') succeeds!
      const accepted = await exchange.exchange(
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
              appliedRevision: rev3,
              health: { status: 'healthy', ownerReviewLagMs: 0 },
              objects: [
                {
                  id: inspectId,
                  kind: 'storage',
                  phase: 'succeeded',
                  attempt: 1,
                  result: {
                    storageRef: 'wst_a9',
                    state: 'available',
                    layoutDigest: TEST_DIGEST,
                    scopeDigest: TEST_DIGEST,
                    attachment: null,
                    capacity: { availableBytes: 10, totalBytes: 20 },
                    targets: [
                      { target: '/openkit/threads', volumeRef: 'vol_a9', initialized: true },
                    ],
                  },
                },
                { id: sShort, kind: 'sandbox', phase: 'queued', waitsFor: [] },
                {
                  id: sEv,
                  kind: 'sandbox',
                  phase: 'failed',
                  attempt: 1,
                  cause: 'create_failed',
                  residue: 'none',
                  detail: {
                    failureCode: 'effect_failed',
                    outcomeDigest: TEST_DIGEST,
                    storageEvidence: { kind: 'not_touched' },
                  },
                },
              ],
            })
          ),
          'utf8'
        )
      );
      expect(accepted.revision).toBe(rev3 + 1);
      expect(leaseRenewals).toBe(1);
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('Part TS A10: modeled exchange preserves active target and bridge.open binding when another target allocation fails', async () => {
    const bridgeInputs: Array<Record<string, unknown>> = [];
    const exchange = createModeledNanoHostObjectExchange({
      effect: async (request) => {
        if (request.kind === 'bridge.open') {
          bridgeInputs.push({ ...request.input });
          return { accepted: true, integrationReady: true, state: 'open' };
        }
        return { state: 'ok' };
      },
    });
    const incarnationId = 'sbxi_01950000-0000-7000-8000-000000000330';
    const specB1 = makeSandboxSpec(incarnationId, 'a'.repeat(64));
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
      ...makeSandboxSpec(incarnationId, 'b'.repeat(64)),
      sandboxBindingRef: 'bind-host-2',
      sandboxIntegrationBindingRef: 'int-host-2',
    };
    await expect(exchange.admitSandboxObject({ targetId: 'host-2', spec: specB2 })).rejects.toThrow(
      /Modeled NanoHost target allocation failed/
    );

    await exchange.awaitSandboxBridgeOpen({ incarnationId, sandboxId: incarnationId } as never);
    expect(bridgeInputs).toHaveLength(2);
    expect(bridgeInputs[1]).toEqual(bridgeInputs[0]);
  });

  it('U2 A1: Core Sandbox allocation decision and desired Run commit atomically in core.sqlite and refuse closed authority', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'openkit-u3-a1-alloc-'));
    rememberTemp(dir);
    const coreDb = openCoreDb(dir);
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
        readSettledPreparedImage: async () => null,
        settlePreparedImage: async () => {},
        createNotEnqueuedError: (_op, _id, message) => new Error(`NOT_ENQUEUED:${message}`),
      });

      // Inject an ABORT trigger on host_desired_objects: failure rolls back BOTH Core allocation decision and Run.
      coreDb.sqlite.exec(`
        CREATE TRIGGER u3_fail_a1_desired BEFORE INSERT ON host_desired_objects
        BEGIN
          SELECT RAISE(ABORT, 'injected_a1_desired_failure');
        END;
      `);
      await expect(
        exchange.admitSandboxObject({ spec, commitAllocationDecision: true })
      ).rejects.toThrow();
      expect(
        coreDb.sqlite.prepare('SELECT 1 FROM control_executions WHERE id = ?').get(executionId)
      ).toBeUndefined();
      expect(readNanoHostDesiredObject(coreDb.sqlite, targetId, incarnationId)).toBeNull();

      // Drop trigger: BOTH Core allocation decision and desired Run commit together in one core.sqlite tx.
      coreDb.sqlite.exec('DROP TRIGGER u3_fail_a1_desired;');
      const admittedResult = await exchange.admitSandboxObject({
        spec,
        commitAllocationDecision: true,
      });
      expect(admittedResult.revision).toBe(1);
      const allocRoot = readExecutionJournalRoot(coreDb, {
        owner: { kind: 'server' },
        executionId,
      });
      expect(allocRoot.definitionVersion).toBe(CORE_SANDBOX_ALLOCATION_EXECUTION_DEFINITION);
      const desiredRow = readNanoHostDesiredObject(coreDb.sqlite, targetId, incarnationId);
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
          commitAllocationDecision: true,
        })
      ).rejects.toThrow(/NOT_ENQUEUED/);
      expect(
        coreDb.sqlite
          .prepare('SELECT 1 FROM control_executions WHERE id = ?')
          .get(`sandbox-allocation:${createRequest2}`)
      ).toBeUndefined();
      expect(readNanoHostDesiredObject(coreDb.sqlite, targetId, incarnation2)).toBeNull();
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('U2 A4: cancelling an image intent via image-abandon(accepted:false) atomically withdraws its desired Run', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'openkit-u3-a4-image-'));
    rememberTemp(dir);
    const coreDb = openCoreDb(dir);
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
        connectionId: `${targetId}:${TEST_EPOCH}:1`,
      };

      const requestId = 'a4'.repeat(32);
      const executionId = 'exec-u3-a4-1';
      const stepId = 'step-u3-a4-1';
      const bindingRef = `nanohost-target/v1:${deploymentId}:${targetId}:1:${TEST_EPOCH}`;
      const nowNs = BigInt(Date.now()) * 1_000_000n;
      const span = (spanId: string, name: string, parentSpanId?: string) => ({
        traceId: '4'.repeat(32),
        spanId,
        ...(parentSpanId ? { parentSpanId } : {}),
        flags: 0,
        name,
        kind: 'INTERNAL' as const,
        startTimeUnixNano: nowNs,
        endTimeUnixNano: null,
        status: { code: 'UNSET' as const },
        attributes: [],
        droppedAttributesCount: 0,
        events: [],
        droppedEventsCount: 0,
        links: [],
        droppedLinksCount: 0,
        instrumentationScope: {
          name: 'openkit.execution',
          version: CORE_IMAGE_ACQUIRE_EXECUTION_DEFINITION,
          attributes: [],
          droppedAttributesCount: 0,
        },
        resource: { attributes: [], droppedAttributesCount: 0 },
      });
      const intent: ExecutionJournalIntent = {
        execution: {
          ref: { owner: { kind: 'server' }, executionId },
          definitionVersion: CORE_IMAGE_ACQUIRE_EXECUTION_DEFINITION,
          workId: 'work-u3-a4',
          fingerprint: 'f'.repeat(64),
          exclusionRefs: [`native-image-invocation/v1:${executionId}:${stepId}`],
          span: span('4'.repeat(16), 'image.acquire.root'),
        },
        stepId,
        parentStepId: null,
        parent: null,
        inspectedStep: null,
        carriage: {
          operation: 'image.acquire',
          requestId,
          sequence: null,
          bindingRef,
          imageReference: `ghcr.io/openkit/worker@${TEST_DIGEST}`,
        },
        control: {
          definitionVersion: CORE_IMAGE_ACQUIRE_EXECUTION_DEFINITION,
          kind: 'resolve-setup',
          workId: 'work-u3-a4',
          fingerprint: 'f'.repeat(64),
          permittingDecisionRef: null,
          actor: { kind: 'user', id: ensureLocalUser(coreDb) },
          inputRefs: [`artifact/v1:art-a4:1:${TEST_DIGEST}`, `image-input/v1:${TEST_DIGEST}`],
          outputRefs: [],
          authorityRefs: ['turn/v1:work-u3-a4', bindingRef],
          physicalFenceRefs: [],
          target: {
            backendKind: 'nanohost',
            targetId,
            allocationRef: null,
          },
          invocationId: 'inv-u3-a4',
          attemptId: null,
          operationId: null,
          deadlineUnixNano: nowNs + 60_000_000_000n,
          retryDeclarationRef: CORE_IMAGE_ACQUIRE_EXECUTION_DEFINITION,
          retryPermitted: false,
        },
        span: span('5'.repeat(16), 'image.acquire.step', '4'.repeat(16)),
      };
      await publishCoreJournal(
        coreDb,
        {
          kind: 'image-intent',
          intentJson: encodeExecutionJournalValue(intent),
          processWitness: executionJournalProcessWitness(),
          target: {
            targetId,
            identityId: targetId,
            deploymentId,
            connectionGeneration: 1,
            physicalEpoch: TEST_EPOCH,
          },
        },
        { expectedTenure }
      );
      expect(readNanoHostDesiredObject(coreDb.sqlite, targetId, requestId)?.want).toBe('run');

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
      const desiredAfter = readNanoHostDesiredSet(coreDb.sqlite, targetId);
      expect(desiredAfter.revision).toBe(2);
      // S2: a mark-0 withdrawal in its own transaction goes straight to forget.
      expect(desiredAfter.objects.find((entry) => entry.id === requestId)?.want).toBe('forget');

      // A4 second cut: once the Host has observed/contacted a published Run, `image-abandon(accepted:false)`
      // must NEVER mark the step `cancelled` (definitely unsent) — it records `unknown` and still withdraws.
      const requestId2 = 'a5'.repeat(32);
      const executionId2 = 'exec-u3-a4-2';
      const stepId2 = 'step-u3-a4-2';
      const intent2: ExecutionJournalIntent = {
        ...intent,
        execution: {
          ...intent.execution,
          ref: { owner: { kind: 'server' }, executionId: executionId2 },
          workId: 'work-u3-a4-2',
          exclusionRefs: [`native-image-invocation/v1:${executionId2}:${stepId2}`],
          span: span('6'.repeat(16), 'image.acquire.root.2'),
        },
        stepId: stepId2,
        carriage: {
          ...intent.carriage,
          requestId: requestId2,
        },
        control: {
          ...intent.control,
          workId: 'work-u3-a4-2',
          invocationId: 'inv-u3-a4-2',
          authorityRefs: ['turn/v1:work-u3-a4-2', bindingRef],
        },
        span: span('7'.repeat(16), 'image.acquire.step.2', '6'.repeat(16)),
      };
      await publishCoreJournal(
        coreDb,
        {
          kind: 'image-intent',
          intentJson: encodeExecutionJournalValue(intent2),
          processWitness: executionJournalProcessWitness(),
          target: {
            targetId,
            identityId: targetId,
            deploymentId,
            connectionGeneration: 1,
            physicalEpoch: TEST_EPOCH,
          },
        },
        { expectedTenure }
      );
      const revBeforeSync = readNanoHostDesiredSet(coreDb.sqlite, targetId).revision;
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
            observedAt: '2026-12-14T00:01:00.000Z',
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
      expect(stepAfterObserved.state).toBe('unknown');
      expect(readNanoHostDesiredObject(coreDb.sqlite, targetId, requestId2)?.want).toBe('absent');

      // A3: image-intent without imageReference is refused as a whole (0 intent, 0 desired row),
      // and admitImageObject never performs a second repair upsert when desiredCommitted is true.
      const requestId3 = 'a3'.repeat(32);
      const executionId3 = 'exec-u3-a3-missing-ref';
      const stepId3 = 'step-u3-a3-missing-ref';
      const missingRefIntent: ExecutionJournalIntent = {
        ...intent,
        execution: {
          ...intent.execution,
          ref: { owner: { kind: 'server' }, executionId: executionId3 },
          workId: 'work-u3-a3',
          span: span('8'.repeat(16), 'image.acquire.root.3'),
        },
        stepId: stepId3,
        carriage: {
          operation: 'image.acquire',
          requestId: requestId3,
          sequence: null,
          bindingRef,
        },
        control: {
          ...intent.control,
          workId: 'work-u3-a3',
          invocationId: 'inv-u3-a3',
          authorityRefs: ['turn/v1:work-u3-a3', bindingRef],
        },
        span: span('9'.repeat(16), 'image.acquire.step.3', '8'.repeat(16)),
      };
      await expect(
        publishCoreJournal(
          coreDb,
          {
            kind: 'image-intent',
            intentJson: encodeExecutionJournalValue(missingRefIntent),
            processWitness: executionJournalProcessWitness(),
            target: {
              targetId,
              identityId: targetId,
              deploymentId,
              connectionGeneration: 1,
              physicalEpoch: TEST_EPOCH,
            },
          },
          { expectedTenure }
        )
      ).rejects.toThrow();
      expect(
        coreDb.sqlite.prepare('SELECT 1 FROM control_executions WHERE id = ?').get(executionId3)
      ).toBeUndefined();
      expect(readNanoHostDesiredObject(coreDb.sqlite, targetId, requestId3)).toBeNull();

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
            authoredArtifactId: 'art-a3',
            authoredArtifactVersion: 1,
            authoredContentDigest: TEST_DIGEST,
            inputDigest: TEST_DIGEST,
          },
          imageExecution: {
            actor: { kind: 'user', id: ensureLocalUser(coreDb) },
            workId: 'work-u3-a3',
            authorize: () => true,
          },
        })
      ).rejects.toMatchObject({ status: 500, code: 'nanohost_object_store_unavailable' });
      expect(readNanoHostDesiredObject(coreDb.sqlite, targetId, requestId3)).toBeNull();
    } finally {
      coreDb.sqlite.close();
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
