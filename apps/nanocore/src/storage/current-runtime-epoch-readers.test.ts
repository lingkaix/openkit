// openkit-test-platform: posix
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuthoredAgentConfigSchema } from '@openkit/config-schema';
import { allocateEntityId, workspaceIdForOwner } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import { canonicalNativeEnvironment } from '@openkit/worker-protocol';
import Database from 'better-sqlite3';
import { describe, expect, it, onTestFinished } from 'vitest';
import { createAgentNativeEnvironmentService } from '../config/agent-native-environment.js';
import {
  createInMemoryRuntimeConfigSnapshot,
  createRuntimeConfigManager,
} from '../config/runtime-config.js';
import { RuntimeConfigFileService } from '../config/runtime-config-files.js';
import { recordAgentEnvironmentPackageSnapshot } from '../runtime/aep-snapshot-ledger.js';
import { resolveAgentEnvironmentPackage } from '../runtime/agent-environment.js';
import {
  requireSchedulerExecutionAttempt,
  schedulerExecutionCorrelation,
} from '../runtime/execution-attempt-records.js';
import { nanoHostSandboxId } from '../runtime/nanohost-capture-anchors.js';
import type { AdmittedNanoHostHarnessTurnLifecycle } from '../runtime/nanohost-harness.js';
import {
  createNanoHostHarnessRuntime,
  openNanoHostAgentSessionBinding,
} from '../runtime/nanohost-harness-records.js';
import { isNanoHostPhysicalEpoch } from '../runtime/nanohost-physical-epoch.js';
import type { NanoHostRuntimeTargetRecord } from '../runtime/nanohost-runtime-target-records.js';
import { dispatchOpenkitWorkTool } from '../runtime/openkit-work-mcp.js';
import { readTaskSteerState, taskSteerCausation } from '../runtime/task-steer-receipt.js';
import { createConfiguredWorkerLifecycleRuntime } from '../runtime/turn-executor-factory.js';
import {
  admitWorkerImageEnvironment,
  insertWorkerImageSettlementInTransaction,
} from '../runtime/worker-image-settlements-records.js';
import { activateWorkerStorageAttachment as activateLocalStorage } from '../runtime/worker-storage-binding-records.js';
import { getWorkerStorageBinding } from '../runtime/worker-storage-bindings.js';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import {
  mutateAdmittedTestNanoHost,
  openAdmittedTestNanoHost,
  testNanoHostRecoveryJoins,
} from '../test-support/admitted-nanohost.js';
import { createTestAgentSetup } from '../test-support/agent-environment.js';
import { createDemoStore, DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import {
  acknowledgeTestExternalWorkspaceConsumer,
  queueTestPreparedHarnessOperation,
  recordTestExecutionAttempt,
} from '../test-support/execution-attempt.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { reserveTestNanoHostSandbox } from '../test-support/nanohost-owner.js';
import { prepareTestNanoHostHarnessSubmission } from '../test-support/nanohost-worker-lease.js';
import {
  admitTestNativeEnvironmentForRoot,
  recordTestNativeRuntimeTarget,
} from '../test-support/native-environment.js';
import { resolveAgentEnvironmentPackage as resolveFixtureEnvironment } from '../test-support/prepared-agent-environment.js';
import { schedulerFixtureInput } from '../test-support/scheduler-admissions.js';
import { disposeTestStore, openTestNativeWorkspace } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../workspace-membership.js';
import { commandInputHash } from './control-store-input.js';
import { shutdownControlStoreWorkerClient } from './control-store-worker-client.js';
import { openCoreDb, openWorkspaceDb, serverStoragePath } from './db.js';
import { applyMigrations } from './migrate.js';

const imageDigest = `sha256:${'d'.repeat(64)}`;
const digestEpoch = 'a'.repeat(64);
const validSandboxKey = `sha256:${'b'.repeat(64)}`;

/** Opens real migrated Core, Demo store and admitted NanoHost databases for one reader case. */
async function createAdmittedFixture(prefix: string, physicalEpoch: string) {
  const dataRoot = mkdtempSync(join(tmpdir(), prefix));
  const coreDb = openCoreDb(dataRoot);
  applyMigrations(coreDb);
  const userId = ensureLocalUser(coreDb);
  const store = await createDemoStore({ dataRoot, knowledge: [] });
  recordWorkspaceOwnerMembership({
    coreDb,
    workspaceId: DEMO_WORKSPACE_ID,
    ownerUserId: userId,
  });
  const workspaceDb = openWorkspaceDb(dataRoot, DEMO_WORKSPACE_ID);
  const storage = await openAdmittedTestNanoHost(coreDb);
  const target = await recordTestNativeRuntimeTarget(coreDb, 'epoch-reader-target', {
    identityId: testEntityId('host', `${prefix}-host`),
    physicalEpoch,
  });
  onTestFinished(async () => {
    await shutdownControlStoreWorkerClient();
    await disposeTestStore(dataRoot, workspaceDb, coreDb);
  });
  return { dataRoot, coreDb, userId, store, workspaceDb, storage, target };
}

/** Reserves and activates one real Sandbox placement, then attaches its Harness runtime. */
function admitServingSandbox(
  sqlite: Database.Database,
  input: {
    target: NanoHostRuntimeTargetRecord;
    attemptId: string;
    workspaceId: string;
    threadId: string;
    agentSessionId: string;
    sandboxBindingRef: string;
    sandboxIntegrationBindingRef: string;
    harnessInstanceId: string;
    harnessBindingRef: string;
    adapterId: 'codex' | 'pi';
    adapterVersion: string;
    now: string;
  }
) {
  const projection = {
    sandboxBindingRef: input.sandboxBindingRef,
    sandboxCompatibilityKey: validSandboxKey,
    sandboxIntegrationBindingRef: input.sandboxIntegrationBindingRef,
    imageDigest,
    environmentClass: 'fixture',
    maxOpenSessions: 4,
    maxHarnesses: 2,
    maxActiveTurns: 2,
  };
  const owner = { sqlite };
  const original = reserveTestNanoHostSandbox(sqlite, {
    target: input.target,
    attemptId: input.attemptId,
    workspaceId: input.workspaceId,
    threadId: input.threadId,
    agentSessionId: input.agentSessionId,
    now: input.now,
    projection,
  });
  const binding = getWorkerStorageBinding(owner, original);
  if (!binding) throw new Error('Fixture reservation has no storage binding.');
  const targets = binding.targets
    .filter(({ active }) => active)
    .map((storageTarget) => ({ ...storageTarget, initialized: true }));
  activateLocalStorage(owner, {
    attachmentGeneration: binding.attachmentGeneration,
    expectedRevision: binding.revision,
    storageRef: binding.storageRef,
    sandboxBindingRef: input.sandboxBindingRef,
    targets,
    now: input.now,
    createSuccess: {
      original,
      connectionGeneration: input.target.connectionGeneration,
      result: {
        sandboxId: original.providerAddress,
        state: original.providerAddress,
        providerNativeId: `native:${original.sandboxRuntimeId}`,
        storage: {
          storageRef: binding.storageRef,
          attachmentGeneration: binding.attachmentGeneration,
          layoutDigest: binding.layoutDigest,
          scopeDigest: binding.scopeDigest,
          targets: targets.map(({ target, volumeRef, initialized }) => ({
            target,
            volumeRef,
            initialized,
          })),
        },
      },
    },
  });
  createNanoHostHarnessRuntime(owner, {
    adapterId: input.adapterId,
    adapterVersion: input.adapterVersion,
    harnessInstanceId: input.harnessInstanceId,
    harnessBindingRef: input.harnessBindingRef,
    harnessCompatibilityKey: 'a'.repeat(64),
    sandboxRuntimeId: original.sandboxRuntimeId,
    sandboxBindingRef: input.sandboxBindingRef,
    sandboxIntegrationBindingRef: input.sandboxIntegrationBindingRef,
    sandboxCompatibilityKey: validSandboxKey,
    originPhysicalEpoch: original.originHostEpochId,
    imageDigest,
    runtimeTargetId: input.target.targetId,
    timestamp: input.now,
  });
  return original.sandboxRuntimeId;
}

/** Injects malformed target and Sandbox epochs, with backend origin corruption when requested. */
function corruptAdmittedEpochs(
  coreDb: ReturnType<typeof openCoreDb>,
  ids: { targetId: string; sandboxId: string; attemptId?: string },
  epoch: string,
  includeBackendOrigin = false
) {
  if (isNanoHostPhysicalEpoch(epoch)) throw new Error('Fault requires a malformed live epoch.');
  mutateAdmittedTestNanoHost(coreDb, (sqlite) => {
    // RAW-SQL(corruption): invalid live target epoch; the target writer requires a physical epoch.
    expect(
      sqlite
        .prepare('UPDATE nanohost_runtime_targets SET physical_epoch = ? WHERE target_id = ?')
        .run(epoch, ids.targetId).changes
    ).toBe(1);
    // RAW-SQL(corruption): invalid Sandbox origin for live readers; reservation requires an admitted epoch.
    expect(
      sqlite
        .prepare(
          'UPDATE sandbox_runtime_records SET origin_host_epoch_id = ? WHERE sandbox_runtime_id = ?'
        )
        .run(epoch, ids.sandboxId).changes
    ).toBe(1);
    if (includeBackendOrigin && ids.attemptId) {
      // RAW-SQL(corruption): invalid backend origin for live inspection; materialization requires an admitted epoch.
      expect(
        sqlite
          .prepare(
            'UPDATE worker_backend_sessions SET origin_physical_epoch = ? WHERE attempt_id = ?'
          )
          .run(epoch, ids.attemptId).changes
      ).toBe(1);
    }
  });
}

/**
 * Restores the pristine image through SQLite after a fault read on other connections.
 * Keep each corrupt image committed during inspection without re-authoring valid rows.
 */
async function withNanoHostFaults(
  coreDb: ReturnType<typeof openCoreDb>,
  read: () => void | Promise<void>
) {
  const original = serverStoragePath(coreDb.dataRoot, 'nanohost');
  const root = mkdtempSync(join(tmpdir(), 'openkit-epoch-fault-'));
  const copy = join(root, 'before.sqlite');
  try {
    const reader = new Database(original, { readonly: true, fileMustExist: true });
    try {
      await reader.backup(copy);
    } finally {
      reader.close();
    }
    try {
      await read();
    } finally {
      const snapshot = new Database(copy, { readonly: true, fileMustExist: true });
      try {
        await snapshot.backup(original);
      } finally {
        snapshot.close();
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** Publishes and settles one Turn start through the admitted Harness lifecycle. */
async function startFixtureTurn(
  coreDb: ReturnType<typeof openCoreDb>,
  lifecycle: AdmittedNanoHostHarnessTurnLifecycle,
  input: {
    admission: ReturnType<typeof createSchedulerAdmissionEntry>;
    target: NanoHostRuntimeTargetRecord;
    attemptId: string;
    bindingId: string;
    harnessInstanceId: string;
    sandboxIntegrationBindingRef: string;
    now: string;
    turn: Parameters<typeof resolveFixtureEnvironment>[0]['turn'];
    environmentPackage?: Awaited<ReturnType<typeof resolveAgentEnvironmentPackage>>;
  }
) {
  const { admission, target, attemptId, bindingId, harnessInstanceId, now } = input;
  const prepared = requireSchedulerExecutionAttempt(coreDb, attemptId);
  if (!prepared.agentSessionId || !prepared.inputRef || admission.triggerActor.kind !== 'user')
    throw new Error('Fixture requires its original attempt and user.');
  const environmentPackage =
    input.environmentPackage ??
    (await resolveFixtureEnvironment({
      agentSetup: createTestAgentSetup({ imageRef: imageDigest }),
      captureCoverage: { scope: 'server', value: 'off' },
      agentSessionId: prepared.agentSessionId,
      triggerActor: admission.triggerActor,
      userId: admission.triggerActor.id,
      backend: { kind: 'openshell' },
      createdAt: now,
      requestId: admission.requestId,
      turn: input.turn,
      workspaceCwd: '/workspace/output',
      workspaceRoots: [],
    }));
  const workspaceDb = openWorkspaceDb(coreDb.dataRoot, admission.workspaceId);
  try {
    recordAgentEnvironmentPackageSnapshot(workspaceDb, {
      createdAt: now,
      environmentPackage: { ...environmentPackage, snapshotId: prepared.inputRef },
    });
    await openTestNativeWorkspace(workspaceDb);
  } finally {
    workspaceDb.sqlite.close();
  }
  const attempt = await prepareTestNanoHostHarnessSubmission(coreDb, {
    admission,
    target,
    attemptId,
    imageDigest,
    backendSessionId: `${nanoHostSandboxId(validSandboxKey)}-${sha256Hex(attemptId).slice(0, 16)}`,
    now: () => now,
  });
  await queueTestPreparedHarnessOperation(
    coreDb,
    {
      harnessInstanceId,
      operation: 'turn.start',
      timestamp: now,
      body: {
        aepRef: '/openkit/fixtures/aep.json',
        agentSessionId: attempt.agentSessionId,
        agentSessionRuntimeBindingId: bindingId,
        contextPackageId: `ctxpkg_${attempt.turnId}`,
        contextRef: '/openkit/fixtures/context',
        deadline: attempt.deadline,
        leaseId: attemptId,
        packageSnapshotId: attempt.inputRef,
        threadId: attempt.threadId,
        turnId: attempt.turnId,
        turnSequence: 0,
        workspaceId: attempt.workspaceId,
      },
    },
    lifecycle
  );
  const command = await lifecycle.dispatch({
    sandboxIntegrationBindingRef: input.sandboxIntegrationBindingRef,
    now: () => now,
  });
  if (!command) throw new Error('Fixture Turn start was not dispatched.');
  await lifecycle.settle({
    sandboxIntegrationBindingRef: input.sandboxIntegrationBindingRef,
    timestamp: now,
    result: {
      schemaVersion: 2,
      harnessInstanceId,
      operationId: command.operationId,
      sequence: command.sequence,
      disposition: 'succeeded',
      body: { state: 'started', nativeHandleState: 'pending', nativeHandleDigest: null },
    },
  });
}

describe('live-epoch readers reject equal malformed and cold-provenance epochs', () => {
  it('refuses equal malformed epochs in Worker MCP peer selection and peer read', async () => {
    const physicalEpoch = allocateEntityId('hepoch');
    const f = await createAdmittedFixture('openkit-mcp-epoch-', physicalEpoch);
    const now = new Date().toISOString();
    const actor = { kind: 'user' as const, id: f.userId };
    const agentSetup = createTestAgentSetup({ imageRef: imageDigest });
    await admitTestNativeEnvironmentForRoot(f.coreDb, agentSetup.manifest);

    const callerTurn = await f.store.createTurn(
      DEMO_WORKSPACE_ID,
      DEMO_THREAD_ID,
      'List co-resident peers',
      actor
    );
    const peerThread = await f.store.createThread(DEMO_WORKSPACE_ID, 'Co-resident peer');
    await f.store.createTurn(DEMO_WORKSPACE_ID, peerThread.id, 'Peer turn', actor);

    const callerSessionId = allocateEntityId('as');
    const peerSessionId = allocateEntityId('as');
    const environmentPackage = await resolveAgentEnvironmentPackage({
      agentSetup,
      readNanoHostEnvironment: f.storage.value.owner.read,
      captureCoverage: { scope: 'server', value: 'off' },
      agentSessionId: callerSessionId,
      triggerActor: actor,
      userId: f.userId,
      backend: { kind: 'openshell' },
      createdAt: now,
      requestId: 'req_mcp_epoch_peer',
      turn: callerTurn,
      workspaceCwd: '/workspace/output',
      workspaceRoots: [],
    });

    for (const [id, threadId] of [
      [callerSessionId, DEMO_THREAD_ID],
      [peerSessionId, peerThread.id],
    ] as const) {
      await f.store.createAgentSession({
        id,
        agentId: environmentPackage.agent.agentId,
        workspaceId: DEMO_WORKSPACE_ID,
        threadId,
        status: 'busy',
        message: null,
        environmentPackageSnapshotId: environmentPackage.snapshotId,
        createdAt: now,
        updatedAt: now,
      });
    }

    const admission = createSchedulerAdmissionEntry(f.coreDb, {
      backendId: 'nanohost',
      requestId: 'req_mcp_epoch_peer',
      queueEntryId: 'queue_mcp_epoch_peer',
      workspaceId: DEMO_WORKSPACE_ID,
      threadId: DEMO_THREAD_ID,
      turnId: callerTurn.id,
      requestedAgentId: environmentPackage.agent.agentId,
      inputRef: schedulerFixtureInput(DEMO_WORKSPACE_ID, callerTurn.id, 'List co-resident peers'),
      triggerActor: actor,
    });
    const attemptId = allocateEntityId('attempt');
    recordTestExecutionAttempt(f.coreDb, {
      entry: admission,
      attemptId,
      agentSessionId: callerSessionId,
      inputRef: environmentPackage.snapshotId,
      bindingRef: 'sandbox-binding-mcp',
      now: () => now,
    });

    const sandboxId = mutateAdmittedTestNanoHost(f.coreDb, (sqlite) => {
      const runtimeId = admitServingSandbox(sqlite, {
        target: f.target,
        attemptId,
        workspaceId: DEMO_WORKSPACE_ID,
        threadId: DEMO_THREAD_ID,
        agentSessionId: callerSessionId,
        sandboxBindingRef: 'sandbox-binding-mcp',
        sandboxIntegrationBindingRef: 'integration-binding-mcp',
        harnessInstanceId: 'harness-mcp-epoch',
        harnessBindingRef: 'harness-binding-mcp-epoch',
        adapterId: 'codex',
        adapterVersion: '0.169.0',
        now,
      });
      openNanoHostAgentSessionBinding(
        { sqlite },
        {
          agentSessionId: callerSessionId,
          agentSessionRuntimeBindingId: 'binding-caller-mcp',
          agentSessionCompatibilityKey: 'c'.repeat(64),
          effectiveSetupGeneration: 1,
          harnessInstanceId: 'harness-mcp-epoch',
          workspaceId: DEMO_WORKSPACE_ID,
          threadId: DEMO_THREAD_ID,
          timestamp: now,
        }
      );
      openNanoHostAgentSessionBinding(
        { sqlite },
        {
          agentSessionId: peerSessionId,
          agentSessionRuntimeBindingId: 'binding-peer-mcp',
          agentSessionCompatibilityKey: 'e'.repeat(64),
          effectiveSetupGeneration: 1,
          harnessInstanceId: 'harness-mcp-epoch',
          workspaceId: DEMO_WORKSPACE_ID,
          threadId: peerThread.id,
          timestamp: now,
        }
      );
      return runtimeId;
    });

    await startFixtureTurn(f.coreDb, f.storage.value.owner.harnessTurnLifecycle, {
      admission,
      target: f.target,
      attemptId,
      bindingId: 'binding-caller-mcp',
      harnessInstanceId: 'harness-mcp-epoch',
      sandboxIntegrationBindingRef: 'integration-binding-mcp',
      now,
      turn: callerTurn,
      environmentPackage,
    });

    const mcpInput = {
      environmentPackage,
      coreDb: f.coreDb,
      store: f.store,
      workspaceDb: f.workspaceDb,
    };
    const listPeers = () => dispatchOpenkitWorkTool(mcpInput, 'work_peer_list', {});
    const baseline = await listPeers();
    expect(baseline.isError).toBe(false);
    const peers = baseline.structuredContent!.peers as Array<{ handle: string; title: string }>;
    expect(peers).toHaveLength(1);
    expect(peers[0]).toMatchObject({ title: 'Co-resident peer' });

    const peerHandle = peers[0]!.handle;
    const readable = await dispatchOpenkitWorkTool(mcpInput, 'work_peer_read', {
      handle: peerHandle,
    });
    expect(readable.isError).toBe(false);

    await withNanoHostFaults(f.coreDb, async () => {
      for (const malformed of ['pre-witness', digestEpoch] as const) {
        corruptAdmittedEpochs(f.coreDb, { targetId: f.target.targetId, sandboxId }, malformed);
        const refused = await listPeers();
        expect(refused.isError).toBe(false);
        expect(refused.structuredContent!.peers).toEqual([]);
        await expect(
          dispatchOpenkitWorkTool(mcpInput, 'work_peer_read', { handle: peerHandle })
        ).rejects.toMatchObject({ code: 'peer_not_found' });
      }
    });

    expect((await listPeers()).structuredContent!.peers).toEqual(peers);
  });

  it('never reports sending for task steering when target and Sandbox share a malformed epoch', async () => {
    const physicalEpoch = allocateEntityId('hepoch');
    const f = await createAdmittedFixture('openkit-steer-epoch-', physicalEpoch);
    const now = new Date().toISOString();
    const actor = { kind: 'user' as const, id: f.userId };
    const requestId = randomUUID();
    const steerText = '  Steer instruction\n';

    const turn = await f.store.createTurn(
      DEMO_WORKSPACE_ID,
      DEMO_THREAD_ID,
      'Original work',
      actor
    );
    const item = await f.store.createItem({
      id: allocateEntityId('it'),
      owner: turn.owner,
      threadId: DEMO_THREAD_ID,
      turnId: turn.id,
      type: 'user-message',
      status: 'completed',
      text: steerText,
      actor,
      causationId: taskSteerCausation(requestId),
      createdAt: now,
      completedAt: now,
    });

    const agentSessionId = allocateEntityId('as');
    const attemptId = allocateEntityId('attempt');
    const snapshotId = 'snapshot-steer-epoch';
    const bindingId = 'binding-steer-epoch';
    const admission = createSchedulerAdmissionEntry(f.coreDb, {
      backendId: 'nanohost',
      requestId: 'req_steer_epoch',
      queueEntryId: 'queue_steer_epoch',
      workspaceId: DEMO_WORKSPACE_ID,
      threadId: DEMO_THREAD_ID,
      turnId: turn.id,
      requestedAgentId: 'agent_steer',
      inputRef: schedulerFixtureInput(DEMO_WORKSPACE_ID, turn.id, 'Original work'),
      triggerActor: actor,
    });
    recordTestExecutionAttempt(f.coreDb, {
      entry: admission,
      attemptId,
      agentSessionId,
      inputRef: snapshotId,
      bindingRef: 'sandbox-binding-steer',
      now: () => now,
    });

    const steerCommand = {
      agentSessionId,
      agentSessionRuntimeBindingId: bindingId,
      leaseId: attemptId,
      packageSnapshotId: snapshotId,
      turnSequence: 0,
      workspaceId: DEMO_WORKSPACE_ID,
      threadId: DEMO_THREAD_ID,
      turnId: turn.id,
      inputItemId: item.id,
      inputDigest: sha256Hex(item.text),
    };

    const sandboxId = mutateAdmittedTestNanoHost(f.coreDb, (sqlite) => {
      const runtimeId = admitServingSandbox(sqlite, {
        target: f.target,
        attemptId,
        workspaceId: DEMO_WORKSPACE_ID,
        threadId: DEMO_THREAD_ID,
        agentSessionId,
        sandboxBindingRef: 'sandbox-binding-steer',
        sandboxIntegrationBindingRef: 'integration-binding-steer',
        harnessInstanceId: 'harness-steer-epoch',
        harnessBindingRef: 'harness-binding-steer-epoch',
        adapterId: 'codex',
        adapterVersion: '0.169.0',
        now,
      });
      openNanoHostAgentSessionBinding(
        { sqlite },
        {
          agentSessionId,
          agentSessionRuntimeBindingId: bindingId,
          agentSessionCompatibilityKey: 'c'.repeat(64),
          effectiveSetupGeneration: 1,
          harnessInstanceId: 'harness-steer-epoch',
          workspaceId: DEMO_WORKSPACE_ID,
          threadId: DEMO_THREAD_ID,
          timestamp: now,
        }
      );
      return runtimeId;
    });

    const lifecycle = f.storage.value.owner.harnessTurnLifecycle;
    const harnessInstanceId = 'harness-steer-epoch';
    await startFixtureTurn(f.coreDb, lifecycle, {
      admission,
      target: f.target,
      attemptId,
      bindingId,
      harnessInstanceId,
      sandboxIntegrationBindingRef: 'integration-binding-steer',
      now,
      turn,
    });
    await acknowledgeTestExternalWorkspaceConsumer(
      f.coreDb,
      {
        harnessInstanceId,
        harnessBindingRef: 'harness-binding-steer-epoch',
        workspaceId: DEMO_WORKSPACE_ID,
        turnId: turn.id,
        timestamp: now,
      },
      lifecycle
    );
    await queueTestPreparedHarnessOperation(
      f.coreDb,
      { harnessInstanceId, operation: 'turn.steer', body: steerCommand, timestamp: now },
      lifecycle
    );

    const inputHash = commandInputHash({
      workspaceId: DEMO_WORKSPACE_ID,
      threadId: DEMO_THREAD_ID,
      turnId: turn.id,
      input: item.text,
    });
    const readSteer = () =>
      readTaskSteerState(f.store, DEMO_WORKSPACE_ID, DEMO_THREAD_ID, item, {
        coreDb: f.coreDb,
        inputHash,
      });

    expect(readSteer()).toEqual({ requestId, state: 'sending', reason: null });
    await withNanoHostFaults(f.coreDb, () => {
      for (const malformed of ['pre-witness', digestEpoch] as const) {
        corruptAdmittedEpochs(f.coreDb, { targetId: f.target.targetId, sandboxId }, malformed);
        expect(readSteer()).toEqual({ requestId, state: 'unknown', reason: null });
      }
    });
    expect(readSteer()).toEqual({ requestId, state: 'sending', reason: null });
  });

  it('refuses equal malformed epochs in Factory execution inspection', async () => {
    const physicalEpoch = allocateEntityId('hepoch');
    const f = await createAdmittedFixture('openkit-factory-epoch-', physicalEpoch);
    const now = new Date().toISOString();
    const actor = { kind: 'user' as const, id: f.userId };
    const turn = await f.store.createTurn(DEMO_WORKSPACE_ID, DEMO_THREAD_ID, 'Inspect work', actor);
    const agentSessionId = allocateEntityId('as');
    const attemptId = allocateEntityId('attempt');
    const snapshotId = 'snapshot-factory-epoch';
    const bindingId = 'binding-factory-epoch';
    const sandboxBindingRef = 'sandbox-binding-factory';
    const admission = createSchedulerAdmissionEntry(f.coreDb, {
      backendId: 'nanohost',
      requestId: 'req_factory_epoch',
      queueEntryId: 'queue_factory_epoch',
      workspaceId: DEMO_WORKSPACE_ID,
      threadId: DEMO_THREAD_ID,
      turnId: turn.id,
      requestedAgentId: 'agent_factory',
      inputRef: schedulerFixtureInput(DEMO_WORKSPACE_ID, turn.id, 'Inspect work'),
      triggerActor: actor,
    });
    recordTestExecutionAttempt(f.coreDb, {
      entry: admission,
      attemptId,
      agentSessionId,
      inputRef: snapshotId,
      bindingRef: sandboxBindingRef,
      now: () => now,
    });

    const sandboxId = mutateAdmittedTestNanoHost(f.coreDb, (sqlite) => {
      const runtimeId = admitServingSandbox(sqlite, {
        target: f.target,
        attemptId,
        workspaceId: DEMO_WORKSPACE_ID,
        threadId: DEMO_THREAD_ID,
        agentSessionId,
        sandboxBindingRef,
        sandboxIntegrationBindingRef: 'integration-binding-factory',
        harnessInstanceId: 'harness-factory-epoch',
        harnessBindingRef: 'harness-binding-factory-epoch',
        adapterId: 'codex',
        adapterVersion: '0.169.0',
        now,
      });
      openNanoHostAgentSessionBinding(
        { sqlite },
        {
          agentSessionId,
          agentSessionRuntimeBindingId: bindingId,
          agentSessionCompatibilityKey: 'c'.repeat(64),
          effectiveSetupGeneration: 1,
          harnessInstanceId: 'harness-factory-epoch',
          workspaceId: DEMO_WORKSPACE_ID,
          threadId: DEMO_THREAD_ID,
          timestamp: now,
        }
      );
      return runtimeId;
    });

    await startFixtureTurn(f.coreDb, f.storage.value.owner.harnessTurnLifecycle, {
      admission,
      target: f.target,
      attemptId,
      bindingId,
      harnessInstanceId: 'harness-factory-epoch',
      sandboxIntegrationBindingRef: 'integration-binding-factory',
      now,
      turn,
    });

    const runtime = createConfiguredWorkerLifecycleRuntime({
      coreDb: f.coreDb,
      store: f.store,
      nanoHostRecovery: testNanoHostRecoveryJoins(f.storage),
    });
    const attempt = requireSchedulerExecutionAttempt(f.coreDb, attemptId);
    const inspect = () =>
      runtime.turnExecutor.executionBackend!.inspect(schedulerExecutionCorrelation(attempt));

    expect(await inspect()).toMatchObject({ execution: 'running', disposition: 'accepted' });
    await withNanoHostFaults(f.coreDb, async () => {
      corruptAdmittedEpochs(
        f.coreDb,
        { targetId: f.target.targetId, sandboxId, attemptId },
        'pre-witness',
        true
      );
      expect(await inspect()).toMatchObject({ execution: 'unknown' });

      corruptAdmittedEpochs(
        f.coreDb,
        { targetId: f.target.targetId, sandboxId, attemptId },
        digestEpoch,
        true
      );
      await expect(inspect()).rejects.toMatchObject({ code: 'operation_storage_unavailable' });

      corruptAdmittedEpochs(
        f.coreDb,
        { targetId: f.target.targetId, sandboxId, attemptId },
        'pre-witness',
        true
      );
      corruptAdmittedEpochs(f.coreDb, { targetId: f.target.targetId, sandboxId }, digestEpoch);
      expect(await inspect()).toMatchObject({ execution: 'unknown' });
    });
    expect(await inspect()).toMatchObject({ execution: 'running', disposition: 'accepted' });
  });

  it('reports unknown in the native environment view when target and Sandbox share a malformed epoch', async () => {
    const root = mkdtempSync(join(tmpdir(), 'openkit-native-env-epoch-'));
    const coreDb = openCoreDb(root);
    applyMigrations(coreDb);
    const userId = ensureLocalUser(coreDb);
    const actor = { kind: 'local' as const, userId };
    const values = { DEFAULT: 'image', EMPTY: '' };
    const defaultsDigest = `sha256:${createHash('sha256').update(canonicalNativeEnvironment(values)).digest('hex')}`;
    const manifest = AuthoredAgentConfigSchema.parse({
      schemaVersion: 1,
      id: 'agent_native',
      displayName: 'Native',
      models: { preferredLogicalModelId: 'reasoning', allowedLogicalModelIds: ['reasoning'] },
      runtime: {
        adapter: 'pi',
        kind: 'pi',
        image: { kind: 'reference', pullPolicy: 'never', ref: imageDigest },
        binaries: [{ id: 'shim', path: '/usr/local/bin/openkit-worker-shim' }],
      },
      sandbox: { network: [] },
    });
    const fileId = 'agents/agent_native.agent.jsonc';
    mkdirSync(join(root, 'config/agents'), { recursive: true });
    writeFileSync(join(root, 'config', fileId), JSON.stringify(manifest));
    const manager = createRuntimeConfigManager({
      dataRoot: null,
      initialSnapshot: createInMemoryRuntimeConfigSnapshot({
        dataRoot: null,
        agentManifests: [manifest],
      }),
    });
    const files = new RuntimeConfigFileService({
      dataRoot: root,
      workspaceIds: [],
      userId,
      runtimeConfigManager: manager,
      readRuntimeConfigStatus: () => manager.status(),
    });
    const store = await createDemoStore({ dataRoot: root, knowledge: [] });
    recordWorkspaceOwnerMembership({
      coreDb,
      workspaceId: DEMO_WORKSPACE_ID,
      ownerUserId: userId,
    });
    const storage = await openAdmittedTestNanoHost(coreDb);
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      await disposeTestStore(root, coreDb);
    });

    const service = createAgentNativeEnvironmentService({
      coreDb,
      readNanoHost: storage.value.owner.read,
      store,
      manager,
      filesForActor: () => files,
    });
    const now = new Date().toISOString();
    const physicalEpoch = allocateEntityId('hepoch');
    const target = await recordTestNativeRuntimeTarget(coreDb, 'target-native', { physicalEpoch });
    const thread = await store.createThread(DEMO_WORKSPACE_ID, 'Visible thread');
    const agentSessionId = allocateEntityId('as');
    const candidate = {
      authoredArtifactId: 'ar_00000000-0000-7ce7-b2d8-9d02176fb5b5',
      authoredArtifactVersion: 1 as const,
      authoredContentDigest: `sha256:${'a'.repeat(64)}`,
      inputDigest: `sha256:${'b'.repeat(64)}`,
    };
    const workspaceId = workspaceIdForOwner(thread.owner);
    const turn = await store.createTurn(workspaceId, thread.id, 'Apply native environment', {
      kind: 'user',
      id: userId,
    });
    const attemptId = allocateEntityId('attempt');
    const sandboxBindingRef = 'sandbox-binding-native-epoch';
    const bindingId = 'binding-native-epoch';
    const harnessInstanceId = 'harness-native-epoch';
    const sandboxIntegrationBindingRef = 'integration-native-epoch';
    const admission = createSchedulerAdmissionEntry(coreDb, {
      backendId: 'nanohost',
      requestId: 'req_native_epoch',
      queueEntryId: 'queue_native_epoch',
      workspaceId,
      threadId: thread.id,
      turnId: turn.id,
      requestedAgentId: 'agent_native',
      inputRef: schedulerFixtureInput(workspaceId, turn.id, 'Apply native environment'),
      triggerActor: { kind: 'user', id: userId },
    });
    recordTestExecutionAttempt(coreDb, {
      entry: admission,
      attemptId,
      agentSessionId,
      inputRef: 'snapshot-native-epoch',
      bindingRef: sandboxBindingRef,
      now: () => now,
    });
    mutateAdmittedTestNanoHost(coreDb, (sqlite) => {
      insertWorkerImageSettlementInTransaction(
        { sqlite },
        {
          ...candidate,
          requestId: '1'.repeat(64),
          operation: 'image.acquire',
          outcome: { kind: 'success', imageDigest },
        }
      );
      admitWorkerImageEnvironment({ sqlite }, candidate, {
        imageDigest,
        defaultsDigest,
        values,
      });
      admitServingSandbox(sqlite, {
        target,
        attemptId,
        workspaceId,
        threadId: thread.id,
        agentSessionId,
        sandboxBindingRef,
        sandboxIntegrationBindingRef,
        harnessInstanceId,
        harnessBindingRef: 'harness-binding-native-epoch',
        adapterId: 'pi',
        adapterVersion: 'test',
        now,
      });
    });
    const desired = service.view(actor, fileId).desired;
    mutateAdmittedTestNanoHost(coreDb, (sqlite) => {
      openNanoHostAgentSessionBinding(
        { sqlite },
        {
          agentSessionId,
          agentSessionRuntimeBindingId: bindingId,
          agentSessionCompatibilityKey: 'c'.repeat(64),
          effectiveSetupGeneration: 1,
          harnessInstanceId: 'harness-native-epoch',
          workspaceId: workspaceIdForOwner(thread.owner),
          threadId: thread.id,
          nativeEnvironment: { agentId: 'agent_native', ...desired },
          timestamp: now,
        }
      );
    });
    await startFixtureTurn(coreDb, storage.value.owner.harnessTurnLifecycle, {
      admission,
      target,
      attemptId,
      bindingId,
      harnessInstanceId,
      sandboxIntegrationBindingRef,
      now,
      turn,
    });

    expect(service.view(actor, fileId).applied[0]).toMatchObject({
      state: 'acknowledged',
      matchesDesired: true,
    });
    await withNanoHostFaults(coreDb, () => {
      for (const malformed of ['pre-witness', digestEpoch, `${physicalEpoch}\n`] as const) {
        mutateAdmittedTestNanoHost(coreDb, (sqlite) => {
          // RAW-SQL(corruption): invalid live target epoch; the target writer requires a physical epoch.
          sqlite.prepare('UPDATE nanohost_runtime_targets SET physical_epoch = ?').run(malformed);
          // RAW-SQL(corruption): invalid Sandbox origin for live readers; reservation requires an admitted epoch.
          sqlite
            .prepare('UPDATE sandbox_runtime_records SET origin_host_epoch_id = ?')
            .run(malformed);
        });
        expect(service.view(actor, fileId).applied[0]).toMatchObject({
          state: 'unknown',
          environment: null,
          matchesDesired: false,
        });
      }
    });
    expect(service.view(actor, fileId).applied[0]).toMatchObject({
      state: 'acknowledged',
      matchesDesired: true,
    });
  });
});
