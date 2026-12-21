import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId, canonicalJsonText } from '@openkit/protocol';
import { HostObjectInventorySchema, type HostSandboxObjectSpec } from '@openkit/worker-protocol';
import { expect, it, onTestFinished } from 'vitest';
import { restoreWorkspaceRecoveryAdmission } from '../bootstrap/workspace-recovery.js';
import {
  localCoreJournalIntent,
  readCoreIdleDeleteReceipt,
} from '../runtime/core-journal-records.js';
import {
  bindSchedulerExecutionAttemptSession,
  createSchedulerExecutionAttempt,
  finalizeSchedulerExecutionAttemptInput,
} from '../runtime/execution-attempt-records.js';
import {
  CORE_WORKSPACE_RECOVERY_EXECUTION_DEFINITION,
  readExecutionJournalInvocation,
  readExecutionJournalRoot,
  retirementInspectionRef,
  writeRetirementInspectionStep,
} from '../runtime/execution-journal.js';
import { workerEnvironmentEffectRequestId } from '../runtime/nanohost-effect-identity.js';
import { createNanoHostObjectExchange } from '../runtime/nanohost-object-exchange.js';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import { currentAdmittedTestNanoHostStorage } from '../test-support/admitted-nanohost.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { recordTestNativeRuntimeTarget } from '../test-support/native-environment.js';
import { writeOpenCoreIdleDeleteIntent } from '../test-support/open-core-idle-delete.js';
import { createTestStore, disposeTestStore } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { commandInputHash } from './control-store-input.js';
import { observeReceiptPump, refuseIdleReceipt } from './core-write-idle-receipt.fixture.js';
import { openCoreDb } from './db.js';
import { readDataRootLayoutMarker } from './fs-layout.js';
import { applyMigrations } from './migrate.js';
import { readNanoHostDesiredSet } from './nanohost-desired-objects-native.js';
import type { TargetPublicationBarrierController } from './nanohost-transport-owner.js';
import { controlExecutions } from './schema/execution-journal.js';
import { seedU3StoppedSandboxRuntimeRecord } from './test-support/host-desired-objects-u3.fixture.js';

const TEST_EPOCH = 'hepoch_01950000-0000-7000-8000-000000000099';
const PRIOR_EPOCH = 'hepoch_01950000-0000-7000-8000-000000000091';
// Same receipt store recordTestNativeRuntimeTarget writes when it marks the target ready.
const TEST_STORE = 'b'.repeat(64);
const TEST_DIGEST = `sha256:${'c'.repeat(64)}`;

function makeSandboxSpec(incarnationId: string, deleteRequestId: string): HostSandboxObjectSpec {
  return {
    incarnationId,
    sandboxId: incarnationId,
    attemptId: 'att_ds_1',
    leaseId: 'att_ds_1',
    packageSnapshotId: 'pkg_ds',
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

function coreSnapshot(sqlite: ReturnType<typeof openCoreDb>['sqlite']): string {
  const names = sqlite
    .prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
    )
    .pluck()
    .all() as string[];
  const rows: Record<string, unknown> = {};
  for (const name of names) rows[name] = sqlite.prepare(`SELECT * FROM "${name}"`).all();
  return JSON.stringify(rows);
}

async function openExchange(label: string) {
  const dir = mkdtempSync(join(tmpdir(), `openkit-ds-${label}-`));
  const coreDb = openCoreDb(dir);
  onTestFinished(() => disposeTestStore(dir, coreDb));
  applyMigrations(coreDb);
  const { deploymentId } = readDataRootLayoutMarker(dir);
  const targetId = `host-ds-${label}`;
  const runtimeTarget = await recordTestNativeRuntimeTarget(coreDb, targetId, {
    deploymentId,
    identityId: targetId,
    physicalEpoch: TEST_EPOCH,
  });
  const nativeStorage = currentAdmittedTestNanoHostStorage(coreDb);
  if (!nativeStorage) throw new Error(`NanoHost admission missing for ${targetId}`);
  let leaseRenewals = 0;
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
  const barrier = (nativeStorage.v2?.publicationBarrier ?? nativeStorage.publicationBarrier) as
    | TargetPublicationBarrierController
    | undefined;
  barrier?.registerActiveConnection({
    targetId: readiness.targetId,
    identityId: readiness.identityId,
    deploymentId: readiness.deploymentId,
    connectionGeneration: readiness.connectionGeneration,
    connectionId: readiness.connectionId,
    physicalEpoch: readiness.physicalEpoch,
    receiptStoreId: readiness.receiptStoreId,
  });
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
  return {
    coreDb,
    exchange,
    targetId,
    conn: {},
    connectionGeneration: runtimeTarget.connectionGeneration,
    renewals: () => leaseRenewals,
  };
}

function inventory(
  seq: number,
  appliedRevision: number,
  objects: unknown[],
  connectionGeneration: number
) {
  return Buffer.from(
    JSON.stringify(
      HostObjectInventorySchema.parse({
        schemaVersion: 1,
        session: {
          physicalEpoch: TEST_EPOCH,
          connectionGeneration,
          receiptStoreId: TEST_STORE,
        },
        seq,
        appliedRevision,
        health: { status: 'healthy', ownerReviewLagMs: 0 },
        objects,
      })
    )
  );
}

async function openPriorSandbox(
  mode: 'derived' | 'current' | 'null' | 'receiver' | 'receipt-failure'
) {
  const fx = await openExchange(mode);
  const objectId = 'sbxi_01950000-0000-7000-8000-000000000301';
  const deleteRequestId = 'a'.repeat(64);
  const receiver = mode === 'receiver' || mode === 'receipt-failure';
  const origin = receiver ? TEST_EPOCH : PRIOR_EPOCH;
  const spec = { ...makeSandboxSpec(objectId, deleteRequestId), originPhysicalEpoch: origin };
  if (receiver) {
    // B-P3 and B06 require an original Core occurrence before admission.
    const { dataRoot } = fx.coreDb;
    onTestFinished(() => disposeTestStore(dataRoot));
    const attemptId = 'attempt_01950000-0000-7000-8000-000000000301';
    spec.attemptId = attemptId;
    spec.leaseId = attemptId;
    await writeOpenCoreIdleDeleteIntent(fx.coreDb, {
      ...spec,
      targetId: fx.targetId,
      deploymentId: readDataRootLayoutMarker(fx.coreDb.dataRoot).deploymentId,
      physicalEpoch: mode === 'receiver' ? PRIOR_EPOCH : TEST_EPOCH,
    });
  }
  const upserted = await fx.exchange
    .upsertDesiredObject(
      fx.targetId,
      {
        id: objectId,
        kind: 'sandbox',
        want: 'absent',
        spec,
      },
      null,
      undefined,
      mode === 'null' ? null : mode === 'current' ? TEST_EPOCH : undefined
    )
    .catch((error: unknown) => error);
  return { ...fx, objectId, deleteRequestId, upserted };
}

it('S2 a new Host never_started does not cancel a prior-Epoch Sandbox', async () => {
  const { exchange, targetId, conn, connectionGeneration, renewals, objectId, upserted } =
    await openPriorSandbox('derived');
  expect(upserted).not.toBeInstanceOf(Error);
  const emitted = await exchange.exchange(conn, inventory(1, 0, [], connectionGeneration));
  expect(emitted.revision).toBe(1);
  const reply = await exchange
    .exchange(
      conn,
      inventory(
        2,
        emitted.revision,
        [{ id: objectId, kind: 'sandbox', phase: 'absent', proof: { kind: 'never_started' } }],
        connectionGeneration
      )
    )
    .catch((error: unknown) => error);
  const record = await exchange.readDesiredObject(targetId, objectId);
  expect(reply).not.toBeInstanceOf(Error);
  expect(record?.originEpochId).toBe(PRIOR_EPOCH);
  expect(record?.want).toBe('absent');
  expect(record?.lastObservedSeq).toBeNull();
  expect(renewals()).toBe(2);
});

it('S5 a caller-supplied Epoch does not replace the Sandbox origin', async () => {
  const { exchange, targetId, conn, connectionGeneration, renewals, objectId, upserted } =
    await openPriorSandbox('current');
  if (upserted instanceof Error) {
    expect(await exchange.readDesiredObject(targetId, objectId)).toBeNull();
    return;
  }
  const emitted = await exchange.exchange(conn, inventory(1, 0, [], connectionGeneration));
  expect(emitted.revision).toBe(1);
  const reply = await exchange
    .exchange(
      conn,
      inventory(
        2,
        emitted.revision,
        [{ id: objectId, kind: 'sandbox', phase: 'absent', proof: { kind: 'never_started' } }],
        connectionGeneration
      )
    )
    .catch((error: unknown) => error);
  const record = await exchange.readDesiredObject(targetId, objectId);
  expect(record?.originEpochId).toBe(PRIOR_EPOCH);
  expect(record?.want).toBe('absent');
  expect(reply).not.toBeInstanceOf(Error);
  expect(renewals()).toBe(2);
});

it('S5 a null origin does not replace the Sandbox origin', async () => {
  const { exchange, targetId, conn, connectionGeneration, renewals, objectId, upserted } =
    await openPriorSandbox('null');
  if (upserted instanceof Error) {
    expect(await exchange.readDesiredObject(targetId, objectId)).toBeNull();
    return;
  }
  const emitted = await exchange.exchange(conn, inventory(1, 0, [], connectionGeneration));
  expect(emitted.revision).toBe(1);
  const reply = await exchange
    .exchange(
      conn,
      inventory(
        2,
        emitted.revision,
        [{ id: objectId, kind: 'sandbox', phase: 'absent', proof: { kind: 'never_started' } }],
        connectionGeneration
      )
    )
    .catch((error: unknown) => error);
  const record = await exchange.readDesiredObject(targetId, objectId);
  expect(record?.originEpochId).toBe(PRIOR_EPOCH);
  expect(record?.want).toBe('absent');
  expect(reply).not.toBeInstanceOf(Error);
  expect(renewals()).toBe(2);
});

async function idleStop(mode: 'receiver' | 'receipt-failure') {
  const fx = await openPriorSandbox(mode);
  const { coreDb, deleteRequestId, objectId, connectionGeneration, targetId } = fx;
  expect(fx.upserted).not.toBeInstanceOf(Error);
  const original = () =>
    readExecutionJournalInvocation(coreDb, {
      execution: { owner: { kind: 'server' }, executionId: `idle-cleanup:${deleteRequestId}` },
      stepId: `effect:${deleteRequestId}`,
    });
  expect(original().state).toBe('intent');
  const proof = {
    kind: 'exact_stop',
    incarnationId: objectId,
    sandboxId: objectId,
    originPhysicalEpoch: TEST_EPOCH,
    observingPhysicalEpoch: TEST_EPOCH,
    writerObservation: {},
  };
  const frame = (seq: number) =>
    inventory(
      seq,
      1,
      [{ id: objectId, kind: 'sandbox', phase: 'absent', proof }],
      connectionGeneration
    );
  const pending = () =>
    coreDb.sqlite
      .prepare(
        "SELECT state FROM host_native_handoff_outbox WHERE target_id=? AND object_id=? AND handoff_kind='sandbox-runtime' AND original_key=?"
      )
      .pluck()
      .get(targetId, objectId, deleteRequestId);
  return { ...fx, original, frame, pending };
}

it('S7 a refused Stop receipt does not forget the Sandbox', async () => {
  const {
    coreDb,
    exchange,
    conn,
    connectionGeneration,
    frame,
    original,
    renewals,
    targetId,
    objectId,
    pending,
  } = await idleStop('receiver');
  expect(original().control.physicalFenceRefs).toEqual([PRIOR_EPOCH]);
  const emitted = await exchange.exchange(conn, inventory(1, 0, [], connectionGeneration));
  expect(emitted.revision).toBe(1);
  const attempts = observeReceiptPump();
  const reply = await exchange.exchange(conn, frame(2)).catch((error: unknown) => error);
  const record = await exchange.readDesiredObject(targetId, objectId);
  expect(attempts()).toBe(1);
  expect(reply).not.toBeInstanceOf(Error);
  expect(record?.want).toBe('absent');
  const step = original();
  expect(step.state).toBe('intent');
  expect(readCoreIdleDeleteReceipt(coreDb, step)).toBeNull();
  expect(pending()).toBe('pending');
  expect(renewals()).toBe(2);
});

it('S7 a failed idle receipt write withholds health until a retry settles once', async () => {
  const {
    coreDb,
    exchange,
    conn,
    connectionGeneration,
    frame,
    renewals,
    targetId,
    objectId,
    pending,
    deleteRequestId,
  } = await idleStop('receipt-failure');
  await seedU3StoppedSandboxRuntimeRecord(coreDb, {
    targetId,
    sandboxRuntimeId: objectId,
    originPhysicalEpoch: TEST_EPOCH,
    sandboxBindingRef: `bind-${objectId}`,
    imageDigest: TEST_DIGEST,
    stoppedAt: '2026-12-14T00:00:00.000Z',
    stopRequestId: deleteRequestId,
  });
  const emitted = await exchange.exchange(conn, inventory(1, 0, [], connectionGeneration));
  expect(emitted.revision).toBe(1);
  expect(renewals()).toBe(1);
  const refusal = refuseIdleReceipt(coreDb, deleteRequestId);
  await refusal.reject(exchange.exchange(conn, frame(2)));
  expect(renewals()).toBe(1);
  refusal.pending();
  expect(pending()).toBe('pending');
  // Exact cursor replay returns the original apply-sync reply without renewing H1 while driving the pump.
  await exchange.exchange(conn, frame(2));
  expect(renewals()).toBe(1);
  refusal.pending();
  expect(pending()).toBe('pending');
  await refusal.reject(exchange.exchange(conn, frame(3)));
  expect(renewals()).toBe(1);
  refusal.pending();
  expect(pending()).toBe('pending');
  expect(refusal.attempts()).toBeGreaterThan(1);
  refusal.release();
  await exchange.exchange(conn, frame(4));
  expect(renewals()).toBe(2);
  const receipt = refusal.settled();
  expect(pending()).toBe('completed');
  expect((await exchange.readDesiredObject(targetId, objectId))?.want).toBe('forget');
  await exchange.exchange(conn, frame(4));
  expect(refusal.settled()).toEqual(receipt);
});

async function openInspection() {
  const fx = await openExchange('inspect');
  const incarnationId = 'sbxi_01950000-0000-7000-8000-000000000309';
  const requestId = workerEnvironmentEffectRequestId(incarnationId, 'storage.inspect');
  const storageRef = 'wst_ds_retire';
  const intent = {
    requestId,
    workspaceId: 'ws_01950000-0000-7000-8000-000000000309',
    incarnationId,
    target: {
      targetId: fx.targetId,
      identityId: fx.targetId,
      deploymentId: readDataRootLayoutMarker(fx.coreDb.dataRoot).deploymentId,
      physicalEpoch: TEST_EPOCH,
      connectionGeneration: fx.connectionGeneration,
      receiptStoreId: TEST_STORE,
    },
    storageRef,
    attachmentGeneration: 1,
    revision: 1,
    scopeDigest: TEST_DIGEST,
    layoutDigest: TEST_DIGEST,
    targets: [{ target: '/openkit/threads', volumeRef: 'vol_ds_retire' }],
    detachedStopDigest: TEST_DIGEST,
  };
  const ref = retirementInspectionRef(requestId);
  fx.coreDb.sqlite.transaction(() => {
    writeRetirementInspectionStep(
      fx.coreDb,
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
  await fx.exchange.upsertDesiredObject(
    fx.targetId,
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
  return { ...fx, requestId, ref };
}

it('Workspace recovery boot accepts a closed and forgotten storage inspection', async () => {
  const { coreDb, exchange, conn, connectionGeneration, requestId, ref, targetId } =
    await openInspection();
  const offered = await exchange.exchange(conn, inventory(1, 0, [], connectionGeneration));
  const settled = await exchange.exchange(
    conn,
    inventory(
      2,
      offered.revision,
      [
        {
          id: requestId,
          kind: 'storage',
          phase: 'succeeded',
          attempt: 1,
          result: {
            state: 'available',
            storageRef: 'wst_ds_retire',
            attachment: null,
            capacity: { availableBytes: 1000, totalBytes: 2000 },
            layoutDigest: TEST_DIGEST,
            scopeDigest: TEST_DIGEST,
            targets: [
              { initialized: true, target: '/openkit/threads', volumeRef: 'vol_ds_retire' },
            ],
          },
        },
      ],
      connectionGeneration
    )
  );
  await exchange.exchange(conn, inventory(3, settled.revision, [], connectionGeneration));
  expect((await exchange.readDesiredObject(targetId, requestId))?.forgottenAt).toEqual(
    expect.any(String)
  );
  expect(readExecutionJournalRoot(coreDb, ref.execution).phase).toBe('closed');
  expect(() => restoreWorkspaceRecoveryAdmission(coreDb)).not.toThrow();
});

it.each([
  ['workspace-recovery:invalid:1', CORE_WORKSPACE_RECOVERY_EXECUTION_DEFINITION],
  [`storage-inspect:${'a'.repeat(64)}`, CORE_WORKSPACE_RECOVERY_EXECUTION_DEFINITION],
  [`storage-inspect:${'a'.repeat(64)}`, 'core-workspace-recovery/v2'],
])(
  'Workspace recovery boot refuses a malformed zero-step root %s under %s',
  (id, definitionVersion) => {
    const dir = mkdtempSync(join(tmpdir(), 'openkit-invalid-recovery-'));
    const coreDb = openCoreDb(dir);
    onTestFinished(() => disposeTestStore(dir, coreDb));
    applyMigrations(coreDb);
    coreDb.db
      .insert(controlExecutions)
      .values({
        id,
        definitionVersion,
        workId: 'a'.repeat(64),
        schemaVersion: 1,
        ownerJson: '{"kind":"server"}',
        phase: 'closed',
        revision: 1,
        inputFingerprint: TEST_DIGEST,
        exclusionRefsJson: '[]',
        spanJson: '{"startTimeUnixNano":"1","endTimeUnixNano":"2"}',
      })
      .run();
    expect(() => restoreWorkspaceRecoveryAdmission(coreDb)).toThrow(/ws_/);
  }
);

it('S7 an unknown inspection settles the step unknown and closes the root', async () => {
  const { exchange, targetId, conn, connectionGeneration, coreDb, requestId, ref, renewals } =
    await openInspection();
  const emitted = await exchange.exchange(conn, inventory(1, 0, [], connectionGeneration));
  expect(emitted.revision).toBe(readNanoHostDesiredSet(coreDb.sqlite, targetId).revision);
  const reply = await exchange
    .exchange(
      conn,
      inventory(
        2,
        emitted.revision,
        [
          {
            id: requestId,
            kind: 'storage',
            phase: 'unknown',
            attempt: 1,
            what: 'inspect',
            inspection: 'required',
          },
        ],
        connectionGeneration
      )
    )
    .catch((error: unknown) => error);
  const row = await exchange.readDesiredObject(targetId, requestId);
  const root = readExecutionJournalRoot(coreDb, ref.execution);
  const states = coreDb.sqlite
    .prepare('SELECT state FROM control_execution_steps WHERE execution_id = ?')
    .pluck()
    .all(ref.execution.executionId);
  expect(states).toEqual(['unknown']);
  expect(root.phase).toBe('closed');
  expect(row?.want).not.toBe('forget');
  expect(reply).not.toBeInstanceOf(Error);
  expect(renewals()).toBe(2);
});

it('S7 an absent never_started inspection does not satisfy the open receipt', async () => {
  const { exchange, targetId, conn, connectionGeneration, coreDb, requestId, ref, renewals } =
    await openInspection();
  // R8: withdraw an emitted object. Mark zero would cancel the inspection before this proof.
  const emitted = await exchange.exchange(conn, inventory(1, 0, [], connectionGeneration));
  expect(emitted.objects).toMatchObject([{ id: requestId, want: 'run' }]);
  expect(renewals()).toBe(1);
  await exchange.advanceDesiredWant(targetId, requestId, 'absent');
  const emittedAbsent = await exchange.exchange(
    conn,
    inventory(
      2,
      emitted.revision,
      [{ id: requestId, kind: 'storage', phase: 'queued', waitsFor: [] }],
      connectionGeneration
    )
  );
  expect(emittedAbsent.revision).toBe(readNanoHostDesiredSet(coreDb.sqlite, targetId).revision);
  expect(renewals()).toBe(2);
  const reply = await exchange
    .exchange(
      conn,
      inventory(
        3,
        emittedAbsent.revision,
        [{ id: requestId, kind: 'storage', phase: 'absent', proof: { kind: 'never_started' } }],
        connectionGeneration
      )
    )
    .catch((error: unknown) => error);
  const row = await exchange.readDesiredObject(targetId, requestId);
  const root = readExecutionJournalRoot(coreDb, ref.execution);
  expect(reply).not.toBeInstanceOf(Error);
  expect(row?.want).not.toBe('forget');
  expect(root.phase).toBe('open');
  expect(root.openSteps).toHaveLength(1);
  expect(renewals()).toBe(3);
});

async function stageTransfer(op: 'export' | 'collect') {
  const fx = await openExchange(op);
  const objectId = 'e'.repeat(64);
  const spec =
    op === 'export'
      ? {
          operation: op,
          incarnationId: 'sbxi_01950000-0000-7000-8000-000000000303',
          sandboxId: 'sbxi_01950000-0000-7000-8000-000000000303',
          slot: 'workspace',
          relativePath: 'out.txt',
          presence: 'required' as const,
          purpose: 'terminal' as const,
          maxByteLength: 1024,
        }
      : {
          operation: op,
          incarnationId: 'sbxi_01950000-0000-7000-8000-000000000303',
          sandboxId: 'sbxi_01950000-0000-7000-8000-000000000303',
          mode: 'capture' as const,
          storageRef: 'wst_test',
          scopeDigest: TEST_DIGEST,
          attachmentGeneration: 1,
          workSlot: 'workspace',
          collectionId: 'capture',
          acceptedBase: null,
          lastCaptured: null,
          hasCredentialChecks: false,
          attemptNonce: 'nonce',
        };
  const prop = op === 'export' ? 'stagedExport' : 'stagedCollect';
  const identity = op === 'export' ? { relativePath: 'out.txt', slot: 'workspace' } : {};
  const header = op === 'export' ? { state: 'exported' } : { outcome: 'candidate' };
  const statusMeta = { stagingPath: join(fx.coreDb.dataRoot, 'stage'), ...identity, byteLength: 5 };
  const revision = await fx.exchange.upsertDesiredObject(fx.targetId, {
    id: objectId,
    kind: 'transfer',
    want: 'run',
    spec,
  });
  const wire = (seq: number, appliedRevision: number, sha256?: string) =>
    inventory(
      seq,
      appliedRevision,
      [
        {
          id: objectId,
          kind: 'transfer',
          phase: 'succeeded',
          attempt: 1,
          result: { ...header, byteLength: 5, ...(sha256 ? { sha256 } : {}) },
        },
      ],
      fx.connectionGeneration
    );
  return { ...fx, objectId, prop, statusMeta, wire, revision };
}

it.each(['export', 'collect'] as const)(
  'S4 a %s report whose digest does not match the staged digest is refused',
  async (op) => {
    const {
      exchange,
      targetId,
      conn,
      connectionGeneration,
      objectId,
      prop,
      statusMeta,
      wire,
      renewals,
    } = await stageTransfer(op);
    await exchange.advanceDesiredWant(targetId, objectId, 'run', {
      [prop]: { ...statusMeta, sha256: TEST_DIGEST },
    });
    const emitted = await exchange.exchange(conn, inventory(1, 0, [], connectionGeneration));
    const answer = await exchange
      .exchange(conn, wire(2, emitted.revision, `sha256:${'b'.repeat(64)}`))
      .catch((error: unknown) => error);
    const row = await exchange.readDesiredObject(targetId, objectId);
    expect(answer).not.toBeInstanceOf(Error);
    expect(row?.want).toBe('absent');
    expect(renewals()).toBe(2);
  }
);

it.each(['export', 'collect'] as const)(
  'S5 a metadata update cannot drop the staged %s digest',
  async (op) => {
    const { exchange, targetId, objectId, prop, statusMeta } = await stageTransfer(op);
    await exchange.advanceDesiredWant(targetId, objectId, 'run', {
      [prop]: { ...statusMeta, sha256: TEST_DIGEST },
    });
    const written = await exchange
      .advanceDesiredWant(targetId, objectId, 'run', { [prop]: statusMeta })
      .catch((error: unknown) => error);
    const staged = (await exchange.readDesiredObject(targetId, objectId))?.settlementMeta?.[prop] as
      | { sha256?: string }
      | undefined;
    expect(written).toBeInstanceOf(Error);
    expect(staged?.sha256).toBe(TEST_DIGEST);
  }
);

it.each(['export', 'collect'] as const)(
  'S7 a %s report with no digest does not forget the transfer',
  async (op) => {
    const {
      coreDb,
      exchange,
      targetId,
      conn,
      connectionGeneration,
      objectId,
      prop,
      statusMeta,
      wire,
      renewals,
    } = await stageTransfer(op);
    await exchange.advanceDesiredWant(targetId, objectId, 'run', {
      [prop]: { ...statusMeta, sha256: TEST_DIGEST },
    });
    const emitted = await exchange.exchange(conn, inventory(1, 0, [], connectionGeneration));
    const mismatched = await exchange
      .exchange(conn, wire(2, emitted.revision, `sha256:${'b'.repeat(64)}`))
      .catch((error: unknown) => error);
    expect(mismatched).not.toBeInstanceOf(Error);
    expect(renewals()).toBe(2);
    await exchange
      .advanceDesiredWant(targetId, objectId, 'run', { [prop]: statusMeta })
      .catch(() => undefined);
    const header = op === 'export' ? { state: 'exported' } : { outcome: 'candidate' };
    const applied = readNanoHostDesiredSet(coreDb.sqlite, targetId).revision;
    const answer = await exchange
      .exchange(
        conn,
        inventory(
          3,
          applied,
          [
            {
              id: objectId,
              kind: 'transfer',
              phase: 'succeeded',
              attempt: 1,
              result: { ...header, byteLength: 5 },
            },
          ],
          connectionGeneration
        )
      )
      .catch((error: unknown) => error);
    const row = await exchange.readDesiredObject(targetId, objectId);
    expect(row?.want).toBe('absent');
    expect(answer).not.toBeInstanceOf(Error);
    expect(renewals()).toBe(3);
  }
);

it('S9 a repeated steady Sync writes nothing to Core', async () => {
  const { coreDb, exchange, targetId, conn, connectionGeneration } = await openExchange('steady');
  const objectId = 'sbxi_01950000-0000-7000-8000-000000000311';
  const baseSpec = makeSandboxSpec(objectId, 'c'.repeat(64));
  const store = createTestStore({ dataRoot: coreDb.dataRoot });
  const ownerUserId = ensureLocalUser(coreDb);
  const { id: workspaceId } = await store.createWorkspace('Steady sync attempt');
  recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId });
  const { id: threadId } = await store.createThread(workspaceId, 'Steady sync thread');
  const admission = createSchedulerAdmissionEntry(coreDb, {
    workspaceId,
    threadId,
    turnId: allocateEntityId('tu'),
    queueEntryId: `queue-${workspaceId}-${randomUUID().slice(0, 8)}`,
    backendId: 'nanohost',
    triggerActor: { kind: 'user', id: ownerUserId },
    inputRef: {
      owner: { kind: 'workspace', workspaceId },
      inputId: 'in_steady_sync',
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
    inputRef: baseSpec.packageSnapshotId,
    bindingRef: baseSpec.sandboxBindingRef,
  });
  await exchange.admitSandboxObject({
    spec: { ...baseSpec, attemptId, leaseId: attemptId },
  });
  const emitted = await exchange.exchange(conn, inventory(1, 0, [], connectionGeneration));
  const wire = inventory(
    2,
    emitted.revision,
    [
      {
        id: objectId,
        kind: 'sandbox',
        phase: 'running',
        attempt: 1,
        facts: { bridgeOpen: true, outcomeDigest: TEST_DIGEST },
      },
    ],
    connectionGeneration
  );
  const first = await exchange.exchange(conn, wire);
  expect(first.objects.some((entry) => entry.id === objectId && entry.want === 'run')).toBe(true);
  const before = coreSnapshot(coreDb.sqlite);
  const again = await exchange.exchange(conn, wire);
  expect(again.revision).toBe(first.revision);
  expect(coreSnapshot(coreDb.sqlite)).toBe(before);
  expect(readNanoHostDesiredSet(coreDb.sqlite, targetId).revision).toBe(first.revision);
});
