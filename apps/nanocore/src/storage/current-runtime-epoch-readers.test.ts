// openkit-test-platform: posix
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuthoredAgentConfigSchema } from '@openkit/config-schema';
import { allocateEntityId, workspaceIdForOwner } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import { canonicalNativeEnvironment } from '@openkit/worker-protocol';
import type Database from 'better-sqlite3';
import { describe, expect, it, onTestFinished } from 'vitest';
import { createAgentNativeEnvironmentService } from '../config/agent-native-environment.js';
import {
  createInMemoryRuntimeConfigSnapshot,
  createRuntimeConfigManager,
} from '../config/runtime-config.js';
import { RuntimeConfigFileService } from '../config/runtime-config-files.js';
import { resolveAgentEnvironmentPackage } from '../runtime/agent-environment.js';
import {
  requireSchedulerExecutionAttempt,
  schedulerExecutionCorrelation,
} from '../runtime/execution-attempt-records.js';
import {
  createNanoHostHarnessRuntime,
  openNanoHostAgentSessionBinding,
} from '../runtime/nanohost-harness-records.js';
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
import { recordTestExecutionAttempt } from '../test-support/execution-attempt.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import {
  openNanoHostTestOwner,
  reserveTestNanoHostSandbox,
} from '../test-support/nanohost-owner.js';
import {
  admitTestNativeEnvironmentForRoot,
  recordTestNativeRuntimeTarget,
} from '../test-support/native-environment.js';
import { schedulerFixtureInput } from '../test-support/scheduler-admissions.js';
import { disposeTestStore } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../workspace-membership.js';
import { commandInputHash } from './control-store-input.js';
import { shutdownControlStoreWorkerClient } from './control-store-worker-client.js';
import { openCoreDb, openWorkspaceDb } from './db.js';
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

/** Updates only target and Sandbox epochs, plus the backend session origin when requested. */
function replaceAdmittedEpochs(
  coreDb: ReturnType<typeof openCoreDb>,
  ids: { targetId: string; sandboxId: string; attemptId?: string },
  epoch: string,
  includeBackendOrigin = false
) {
  mutateAdmittedTestNanoHost(coreDb, (sqlite) => {
    expect(
      sqlite
        .prepare('UPDATE nanohost_runtime_targets SET physical_epoch = ? WHERE target_id = ?')
        .run(epoch, ids.targetId).changes
    ).toBe(1);
    expect(
      sqlite
        .prepare(
          'UPDATE sandbox_runtime_records SET origin_host_epoch_id = ? WHERE sandbox_runtime_id = ?'
        )
        .run(epoch, ids.sandboxId).changes
    ).toBe(1);
    if (includeBackendOrigin && ids.attemptId) {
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

describe('live-epoch readers reject equal malformed and cold-provenance epochs', () => {
  it('refuses equal malformed epochs in Worker MCP peer selection and peer read', async () => {
    const physicalEpoch = allocateEntityId('hepoch');
    const f = await createAdmittedFixture('openkit-mcp-epoch-', physicalEpoch);
    const now = '2026-10-05T00:00:00.000Z';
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
      sqlite
        .prepare(
          `UPDATE agent_session_runtime_bindings
           SET lifecycle_state = 'active', current_turn_id = ?, current_attempt_id = ?
           WHERE agent_session_runtime_binding_id = ?`
        )
        .run(callerTurn.id, attemptId, 'binding-caller-mcp');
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

    try {
      for (const malformed of ['pre-witness', digestEpoch]) {
        replaceAdmittedEpochs(f.coreDb, { targetId: f.target.targetId, sandboxId }, malformed);
        const refused = await listPeers();
        expect(refused.isError).toBe(false);
        expect(refused.structuredContent!.peers).toEqual([]);
        await expect(
          dispatchOpenkitWorkTool(mcpInput, 'work_peer_read', { handle: peerHandle })
        ).rejects.toMatchObject({ code: 'peer_not_found' });
      }
    } finally {
      replaceAdmittedEpochs(f.coreDb, { targetId: f.target.targetId, sandboxId }, physicalEpoch);
    }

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

    const steerCommand = JSON.stringify({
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
    });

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
      sqlite
        .prepare(
          `UPDATE agent_session_runtime_bindings
           SET lifecycle_state = 'active', current_turn_id = ?, current_attempt_id = ?, next_turn_sequence = 1
           WHERE agent_session_runtime_binding_id = ?`
        )
        .run(turn.id, attemptId, bindingId);
      sqlite
        .prepare(
          `UPDATE harness_instance_records
           SET lifecycle_state = 'open', operation = 'turn.steer', operation_state = 'queued', command_body_json = ?
           WHERE harness_instance_id = ?`
        )
        .run(steerCommand, 'harness-steer-epoch');
      return runtimeId;
    });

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
    try {
      for (const malformed of ['pre-witness', digestEpoch]) {
        replaceAdmittedEpochs(f.coreDb, { targetId: f.target.targetId, sandboxId }, malformed);
        expect(readSteer()).toEqual({ requestId, state: 'unknown', reason: null });
      }
    } finally {
      replaceAdmittedEpochs(f.coreDb, { targetId: f.target.targetId, sandboxId }, physicalEpoch);
    }
    expect(readSteer()).toEqual({ requestId, state: 'sending', reason: null });
  });

  it('refuses equal malformed epochs in Factory execution inspection', async () => {
    const physicalEpoch = allocateEntityId('hepoch');
    const f = await createAdmittedFixture('openkit-factory-epoch-', physicalEpoch);
    const now = '2026-10-05T00:00:00.000Z';
    const actor = { kind: 'user' as const, id: f.userId };
    const turn = await f.store.createTurn(DEMO_WORKSPACE_ID, DEMO_THREAD_ID, 'Inspect work', actor);
    const agentSessionId = allocateEntityId('as');
    const attemptId = allocateEntityId('attempt');
    const snapshotId = 'snapshot-factory-epoch';
    const bindingId = 'binding-factory-epoch';
    const sandboxBindingRef = 'sandbox-binding-factory';
    const submissionId = commandInputHash({
      attemptId,
      inputRef: snapshotId,
      operation: 'submit',
    });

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
      operationId: submissionId,
      now: () => now,
    });

    // Embed the exact 16-hex sandbox prefix derived from validSandboxKey ('sha256:bbbb...').
    const backendSessionId = `nh-${'b'.repeat(16)}-0123456789abcdef`;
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
      sqlite
        .prepare(
          `UPDATE agent_session_runtime_bindings
           SET lifecycle_state = 'active', current_turn_id = ?, current_attempt_id = ?
           WHERE agent_session_runtime_binding_id = ?`
        )
        .run(turn.id, attemptId, bindingId);
      sqlite
        .prepare(
          `UPDATE harness_instance_records
           SET lifecycle_state = 'open', active_turn_count = 1
           WHERE harness_instance_id = ?`
        )
        .run('harness-factory-epoch');
      sqlite
        .prepare(
          `INSERT INTO worker_backend_sessions (
            attempt_id, workspace_id, thread_id, turn_id, agent_session_id, package_snapshot_id,
            backend_kind, deployment_id, backend_session_id, staging_directory_ref,
            workspace_handoff_state, state, created_at, updated_at, runtime_target_id,
            origin_physical_epoch, backend_lineage_json, sandbox_binding_ref
          ) VALUES (?, ?, ?, ?, ?, ?, 'openshell', ?, ?, ?, 'complete', 'launching', ?, ?, ?, ?, ?, ?)`
        )
        .run(
          attemptId,
          DEMO_WORKSPACE_ID,
          DEMO_THREAD_ID,
          turn.id,
          agentSessionId,
          snapshotId,
          f.target.deploymentId,
          backendSessionId,
          `staging-${attemptId}`,
          now,
          now,
          f.target.targetId,
          physicalEpoch,
          JSON.stringify({ imageRef: imageDigest }),
          sandboxBindingRef
        );
      return runtimeId;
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
    try {
      replaceAdmittedEpochs(
        f.coreDb,
        { targetId: f.target.targetId, sandboxId, attemptId },
        'pre-witness',
        true
      );
      expect(await inspect()).toMatchObject({ execution: 'unknown' });

      replaceAdmittedEpochs(
        f.coreDb,
        { targetId: f.target.targetId, sandboxId, attemptId },
        digestEpoch,
        true
      );
      await expect(inspect()).rejects.toMatchObject({ code: 'operation_storage_unavailable' });

      replaceAdmittedEpochs(
        f.coreDb,
        { targetId: f.target.targetId, sandboxId, attemptId },
        'pre-witness',
        true
      );
      replaceAdmittedEpochs(f.coreDb, { targetId: f.target.targetId, sandboxId }, digestEpoch);
      expect(await inspect()).toMatchObject({ execution: 'unknown' });
    } finally {
      replaceAdmittedEpochs(
        f.coreDb,
        { targetId: f.target.targetId, sandboxId, attemptId },
        physicalEpoch,
        true
      );
    }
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
    const native = openNanoHostTestOwner();
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
      rmSync(root, { recursive: true, force: true });
    });

    const service = createAgentNativeEnvironmentService({
      coreDb,
      readNanoHost: native.storage.owner.read,
      store,
      manager,
      filesForActor: () => files,
    });
    const now = '2026-10-01T00:00:00.000Z';
    const physicalEpoch = allocateEntityId('hepoch');
    const identity = {
      deploymentId: 'deployment-native',
      identityId: 'identity-native',
      targetId: 'target-native',
      observedAt: now,
    };
    const allocated = await native.transition({ kind: 'allocate', ...identity });
    const target = await native.transition({
      kind: 'ready',
      ...identity,
      connectionGeneration: allocated!.connectionGeneration,
      physicalEpoch,
      predecessorFenced: true,
      freshEmpty: true,
      ready: true,
    });
    const thread = await store.createThread(DEMO_WORKSPACE_ID, 'Visible thread');
    const agentSessionId = allocateEntityId('as');
    const candidate = {
      authoredArtifactId: 'ar_00000000-0000-7ce7-b2d8-9d02176fb5b5',
      authoredArtifactVersion: 1 as const,
      authoredContentDigest: `sha256:${'a'.repeat(64)}`,
      inputDigest: `sha256:${'b'.repeat(64)}`,
    };
    native.setup((sqlite) => {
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
        target: target!,
        attemptId: allocateEntityId('attempt'),
        workspaceId: workspaceIdForOwner(thread.owner),
        threadId: thread.id,
        agentSessionId,
        sandboxBindingRef: 'sandbox-binding-native-epoch',
        sandboxIntegrationBindingRef: 'integration-native-epoch',
        harnessInstanceId: 'harness-native-epoch',
        harnessBindingRef: 'harness-binding-native-epoch',
        adapterId: 'pi',
        adapterVersion: 'test',
        now,
      });
    });
    const desired = service.view(actor, fileId).desired;
    native.setup((sqlite) => {
      openNanoHostAgentSessionBinding(
        { sqlite },
        {
          agentSessionId,
          agentSessionRuntimeBindingId: 'binding-native-epoch',
          agentSessionCompatibilityKey: 'c'.repeat(64),
          effectiveSetupGeneration: 1,
          harnessInstanceId: 'harness-native-epoch',
          workspaceId: workspaceIdForOwner(thread.owner),
          threadId: thread.id,
          nativeEnvironment: { agentId: 'agent_native', ...desired },
          timestamp: now,
        }
      );
      sqlite
        .prepare(
          "UPDATE agent_session_runtime_bindings SET native_environment_applied = 1, lifecycle_state = 'open'"
        )
        .run();
    });

    expect(service.view(actor, fileId).applied[0]).toMatchObject({
      state: 'acknowledged',
      matchesDesired: true,
    });
    const setEpochs = (epoch: string) =>
      native.setup((sqlite) => {
        sqlite.prepare('UPDATE nanohost_runtime_targets SET physical_epoch = ?').run(epoch);
        sqlite.prepare('UPDATE sandbox_runtime_records SET origin_host_epoch_id = ?').run(epoch);
      });
    try {
      for (const malformed of ['pre-witness', digestEpoch, `${physicalEpoch}\n`]) {
        setEpochs(malformed);
        expect(service.view(actor, fileId).applied[0]).toMatchObject({
          state: 'unknown',
          environment: null,
          matchesDesired: false,
        });
      }
    } finally {
      setEpochs(physicalEpoch);
    }
    expect(service.view(actor, fileId).applied[0]).toMatchObject({
      state: 'acknowledged',
      matchesDesired: true,
    });
  });
});
