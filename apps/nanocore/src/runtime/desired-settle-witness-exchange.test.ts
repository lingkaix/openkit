import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalJsonText } from '@openkit/protocol';
import { HostObjectInventorySchema, type HostSandboxObjectSpec } from '@openkit/worker-protocol';
import { afterEach, expect, it, onTestFinished } from 'vitest';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import { commandInputHash } from '../storage/control-store-input.js';
import { getControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { openCoreDb, serverStoragePath } from '../storage/db.js';
import { readDataRootLayoutMarker } from '../storage/fs-layout.js';
import { applyMigrations } from '../storage/migrate.js';
import { readNanoHostDesiredSet } from '../storage/nanohost-desired-objects-native.js';
import { nativeProductScope } from '../storage/workspace-file-records.js';
import { currentAdmittedTestNanoHostStorage } from '../test-support/admitted-nanohost.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { recordTestNativeRuntimeTarget } from '../test-support/native-environment.js';
import { createTestStore, disposeTestStore } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { localCoreJournalIntent, readCoreIdleDeleteReceipt } from './core-journal-records.js';
import { createSchedulerExecutionAttempt } from './execution-attempt-records.js';
import {
  CORE_IDLE_CLEANUP_EXECUTION_DEFINITION,
  CORE_WORKSPACE_RECOVERY_EXECUTION_DEFINITION,
  executionJournalProcessWitness,
  readExecutionJournalInvocation,
  readExecutionJournalRoot,
  retirementInspectionRef,
  writeExecutionJournalIntent,
  writeRetirementInspectionStep,
} from './execution-journal.js';
import type { ExecutionJournalIntent } from './execution-step-journal.js';
import { workerEnvironmentEffectRequestId } from './nanohost-effect-identity.js';
import { createNanoHostObjectExchange } from './nanohost-object-exchange.js';

const TEST_EPOCH = 'hepoch_01950000-0000-7000-8000-000000000099';
const PRIOR_EPOCH = 'hepoch_01950000-0000-7000-8000-000000000091';
// Same receipt store recordTestNativeRuntimeTarget writes when it marks the target ready.
const TEST_STORE = 'b'.repeat(64);
const TEST_DIGEST = `sha256:${'c'.repeat(64)}`;
const tempDirs: string[] = [];

// The worker's Host tenure read uses the first admitted NanoHost in the process.
// Close that registration before the next test opens another, or later writes see a stale file.
afterEach(async () => {
  const worker = getControlStoreWorkerClient();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (!dir) continue;
    const root = realpathSync(dir);
    const nano = `server-owner:${serverStoragePath(root, 'nanohost')}`;
    const core = `core:${nativeProductScope(root, { kind: 'server' }).path}`;
    await worker.close(nano).catch(() => undefined);
    await worker.close(core).catch(() => undefined);
    rmSync(dir, { recursive: true, force: true });
  }
});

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

async function openExchange(label: string, settleSandboxStopReceipt?: () => Promise<boolean>) {
  const dir = mkdtempSync(join(tmpdir(), `openkit-ds-${label}-`));
  tempDirs.push(dir);
  const coreDb = openCoreDb(dir);
  onTestFinished(() => {
    if (coreDb.sqlite.open) coreDb.sqlite.close();
  });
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
    ...(settleSandboxStopReceipt
      ? { settleSandboxStopReceipt: async () => settleSandboxStopReceipt() }
      : {}),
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

async function openReceiverIdleDelete(
  coreDb: ReturnType<typeof openCoreDb>,
  targetId: string,
  spec: HostSandboxObjectSpec
) {
  const { incarnationId, attemptId, deleteRequestId, sandboxBindingRef } = spec;
  const { deploymentId } = readDataRootLayoutMarker(coreDb.dataRoot);
  const ownerUserId = ensureLocalUser(coreDb);
  const store = createTestStore({ dataRoot: coreDb.dataRoot });
  const workspace = await store.createWorkspace('S7 idle delete witness');
  const thread = await store.createThread(workspace.id, 'S7 idle delete thread');
  recordWorkspaceOwnerMembership({ coreDb, workspaceId: workspace.id, ownerUserId });
  const turnId = 'tu_01950000-0000-7000-8000-000000000301';
  const queueEntryId = 'q_01950000-0000-7000-8000-000000000301';
  const entry = createSchedulerAdmissionEntry(coreDb, {
    queueEntryId,
    requestId: 'req_s7_test',
    workspaceId: workspace.id,
    threadId: thread.id,
    turnId,
    backendId: 'nanohost',
    requestedAgentId: 'agent_s7_test',
    inputRef: {
      owner: { kind: 'workspace', workspaceId: workspace.id },
      inputId: 'in_s7_test',
      digest: '1'.repeat(64),
    },
    triggerActor: { kind: 'user', id: ownerUserId },
  });
  createSchedulerExecutionAttempt(coreDb, {
    entry,
    attemptId,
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
  const fingerprint = commandInputHash({
    operation: 'sandbox.delete',
    requestId: deleteRequestId,
    incarnationId,
  });
  const intent: ExecutionJournalIntent = {
    execution: {
      ref: { owner: { kind: 'server' }, executionId: `idle-cleanup:${deleteRequestId}` },
      definitionVersion: CORE_IDLE_CLEANUP_EXECUTION_DEFINITION,
      workId: deleteRequestId,
      fingerprint,
      exclusionRefs: [],
      span: makeSpan('2'.repeat(16), 'Core idle cleanup'),
    },
    stepId: `effect:${deleteRequestId}`,
    parentStepId: null,
    parent: null,
    inspectedStep: null,
    carriage: {
      operation: 'sandbox.delete',
      requestId: deleteRequestId,
      sequence: null,
      bindingRef: sandboxBindingRef,
    },
    control: {
      definitionVersion: CORE_IDLE_CLEANUP_EXECUTION_DEFINITION,
      kind: 'release',
      target: {
        backendKind: 'nanohost',
        targetId,
        allocationRef: sandboxBindingRef,
      },
      workId: deleteRequestId,
      operationId: deleteRequestId,
      attemptId,
      invocationId: `inv:${deleteRequestId}`,
      actor: { kind: 'user', id: ownerUserId },
      inputRefs: [commandInputHash({ attemptId, sandboxId: incarnationId })],
      outputRefs: [],
      fingerprint,
      permittingDecisionRef: null,
      authorityRefs: [`nanohost-target/v1:${deploymentId}:${targetId}:1:${TEST_EPOCH}`],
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

async function openPriorSandbox(
  mode: 'derived' | 'current' | 'null' | 'receiver',
  receiver?: () => Promise<boolean>
) {
  const fx = await openExchange(mode, receiver);
  const objectId = 'sbxi_01950000-0000-7000-8000-000000000301';
  const deleteRequestId = 'a'.repeat(64);
  const origin = mode === 'receiver' ? TEST_EPOCH : PRIOR_EPOCH;
  const spec = { ...makeSandboxSpec(objectId, deleteRequestId), originPhysicalEpoch: origin };
  if (mode === 'receiver') {
    // B-P3 and B06 require an original Core occurrence before admission.
    const { dataRoot } = fx.coreDb;
    onTestFinished(() => disposeTestStore(dataRoot));
    const attemptId = 'attempt_01950000-0000-7000-8000-000000000301';
    spec.attemptId = attemptId;
    spec.leaseId = attemptId;
    await openReceiverIdleDelete(fx.coreDb, fx.targetId, spec);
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
  const reply = await exchange
    .exchange(
      conn,
      inventory(
        1,
        1,
        [{ id: objectId, kind: 'sandbox', phase: 'absent', proof: { kind: 'never_started' } }],
        connectionGeneration
      )
    )
    .catch((error: unknown) => error);
  const record = exchange.readDesiredObject(targetId, objectId);
  expect(reply).not.toBeInstanceOf(Error);
  expect(record?.originEpochId).toBe(PRIOR_EPOCH);
  expect(record?.want).toBe('absent');
  expect(record?.lastObservedSeq).toBeNull();
  expect(renewals()).toBe(1);
});

it('S5 a caller-supplied Epoch does not replace the Sandbox origin', async () => {
  const { exchange, targetId, conn, connectionGeneration, renewals, objectId, upserted } =
    await openPriorSandbox('current');
  if (upserted instanceof Error) {
    expect(exchange.readDesiredObject(targetId, objectId)).toBeNull();
    return;
  }
  const reply = await exchange
    .exchange(
      conn,
      inventory(
        1,
        1,
        [{ id: objectId, kind: 'sandbox', phase: 'absent', proof: { kind: 'never_started' } }],
        connectionGeneration
      )
    )
    .catch((error: unknown) => error);
  const record = exchange.readDesiredObject(targetId, objectId);
  expect(record?.originEpochId).toBe(PRIOR_EPOCH);
  expect(record?.want).toBe('absent');
  expect(reply).not.toBeInstanceOf(Error);
  expect(renewals()).toBe(1);
});

it('S5 a null origin does not replace the Sandbox origin', async () => {
  const { exchange, targetId, conn, connectionGeneration, renewals, objectId, upserted } =
    await openPriorSandbox('null');
  if (upserted instanceof Error) {
    expect(exchange.readDesiredObject(targetId, objectId)).toBeNull();
    return;
  }
  const reply = await exchange
    .exchange(
      conn,
      inventory(
        1,
        1,
        [{ id: objectId, kind: 'sandbox', phase: 'absent', proof: { kind: 'never_started' } }],
        connectionGeneration
      )
    )
    .catch((error: unknown) => error);
  const record = exchange.readDesiredObject(targetId, objectId);
  expect(record?.originEpochId).toBe(PRIOR_EPOCH);
  expect(record?.want).toBe('absent');
  expect(reply).not.toBeInstanceOf(Error);
  expect(renewals()).toBe(1);
});

it('S7 a refused Stop receipt does not forget the Sandbox', async () => {
  let receiverCalls = 0;
  const {
    coreDb,
    deleteRequestId,
    exchange,
    targetId,
    conn,
    connectionGeneration,
    renewals,
    objectId,
    upserted,
  } = await openPriorSandbox('receiver', async () => {
    receiverCalls += 1;
    return false;
  });
  expect(upserted).not.toBeInstanceOf(Error);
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
  const reply = await exchange
    .exchange(
      conn,
      inventory(
        1,
        1,
        [{ id: objectId, kind: 'sandbox', phase: 'absent', proof }],
        connectionGeneration
      )
    )
    .catch((error: unknown) => error);
  const record = exchange.readDesiredObject(targetId, objectId);
  expect(receiverCalls).toBe(1);
  expect(reply).not.toBeInstanceOf(Error);
  expect(record?.want).toBe('absent');
  const step = original();
  expect(step.state).toBe('intent');
  expect(readCoreIdleDeleteReceipt(coreDb, step)).toBeNull();
  expect(renewals()).toBe(1);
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

it('S7 an unknown inspection settles the step unknown and closes the root', async () => {
  const { exchange, targetId, conn, connectionGeneration, coreDb, requestId, ref, renewals } =
    await openInspection();
  const reply = await exchange
    .exchange(
      conn,
      inventory(
        1,
        readNanoHostDesiredSet(coreDb.sqlite, targetId).revision,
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
  const row = exchange.readDesiredObject(targetId, requestId);
  const root = readExecutionJournalRoot(coreDb, ref.execution);
  const states = coreDb.sqlite
    .prepare('SELECT state FROM control_execution_steps WHERE execution_id = ?')
    .pluck()
    .all(ref.execution.executionId);
  expect(states).toEqual(['unknown']);
  expect(root.phase).toBe('closed');
  expect(row?.want).not.toBe('forget');
  expect(reply).not.toBeInstanceOf(Error);
  expect(renewals()).toBe(1);
});

it('S7 an absent never_started inspection does not satisfy the open receipt', async () => {
  const { exchange, targetId, conn, connectionGeneration, coreDb, requestId, ref, renewals } =
    await openInspection();
  await exchange.advanceDesiredWant(targetId, requestId, 'absent');
  const reply = await exchange
    .exchange(
      conn,
      inventory(
        1,
        readNanoHostDesiredSet(coreDb.sqlite, targetId).revision,
        [{ id: requestId, kind: 'storage', phase: 'absent', proof: { kind: 'never_started' } }],
        connectionGeneration
      )
    )
    .catch((error: unknown) => error);
  const row = exchange.readDesiredObject(targetId, requestId);
  const root = readExecutionJournalRoot(coreDb, ref.execution);
  expect(reply).not.toBeInstanceOf(Error);
  expect(row?.want).not.toBe('forget');
  expect(root.phase).toBe('open');
  expect(root.openSteps).toHaveLength(1);
  expect(renewals()).toBe(1);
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
          presence: 'required',
          purpose: 'terminal',
          maxByteLength: 1024,
        }
      : {
          operation: op,
          incarnationId: 'sbxi_01950000-0000-7000-8000-000000000303',
          sandboxId: 'sbxi_01950000-0000-7000-8000-000000000303',
          mode: 'capture',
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
  const wire = (sha256?: string) =>
    inventory(
      1,
      revision,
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
  return { ...fx, objectId, prop, statusMeta, wire };
}

it.each(['export', 'collect'] as const)(
  'S4 a %s report whose digest does not match the staged digest is refused',
  async (op) => {
    const { exchange, targetId, conn, objectId, prop, statusMeta, wire, renewals } =
      await stageTransfer(op);
    await exchange.advanceDesiredWant(targetId, objectId, 'run', {
      [prop]: { ...statusMeta, sha256: TEST_DIGEST },
    });
    const answer = await exchange
      .exchange(conn, wire(`sha256:${'b'.repeat(64)}`))
      .catch((error: unknown) => error);
    const row = exchange.readDesiredObject(targetId, objectId);
    expect(answer).not.toBeInstanceOf(Error);
    expect(row?.want).toBe('absent');
    expect(renewals()).toBe(1);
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
    const staged = exchange.readDesiredObject(targetId, objectId)?.settlementMeta?.[prop] as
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
    const mismatched = await exchange
      .exchange(conn, wire(`sha256:${'b'.repeat(64)}`))
      .catch((error: unknown) => error);
    expect(mismatched).not.toBeInstanceOf(Error);
    expect(renewals()).toBe(1);
    await exchange
      .advanceDesiredWant(targetId, objectId, 'run', { [prop]: statusMeta })
      .catch(() => undefined);
    const header = op === 'export' ? { state: 'exported' } : { outcome: 'candidate' };
    const applied = readNanoHostDesiredSet(coreDb.sqlite, targetId).revision;
    const answer = await exchange
      .exchange(
        conn,
        inventory(
          2,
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
    const row = exchange.readDesiredObject(targetId, objectId);
    expect(row?.want).toBe('absent');
    expect(answer).not.toBeInstanceOf(Error);
    expect(renewals()).toBe(2);
  }
);

it('S9 a repeated steady Sync writes nothing to Core', async () => {
  const { coreDb, exchange, targetId, conn, connectionGeneration } = await openExchange('steady');
  const objectId = 'sbxi_01950000-0000-7000-8000-000000000311';
  await exchange.admitSandboxObject({ spec: makeSandboxSpec(objectId, 'c'.repeat(64)) });
  const wire = inventory(
    1,
    1,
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
