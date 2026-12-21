// Contract: docs/core/sandbox.md and docs/core/runtime-model.md: Harness operation outage
// deadlines fence never-dispatched and dispatched-awaiting-result operations, and marking a
// dispatched Harness operation unknown widens the fence to the owning Sandbox reuse state.
import { rmSync } from 'node:fs';
import {
  type AgentEnvironmentPackage,
  AgentEnvironmentPackageSchema,
  planSessionWorkspaceMaterialization,
  type SessionWorkspaceMaterializationPlan,
} from '@openkit/config-schema';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { loadRuntimeConfig } from '../config/runtime-config.js';
import { recordAgentEnvironmentPackageSnapshot } from '../runtime/aep-snapshot-ledger.js';
import { resolveAgentEnvironmentPackage } from '../runtime/agent-environment.js';
import * as attempts from '../runtime/execution-attempt-records.js';
import * as harnessRecords from '../runtime/nanohost-harness.js';
import { createConfiguredWorkerLifecycleRuntime } from '../runtime/turn-executor-factory.js';
import { WorkerControlGateway } from '../runtime/worker-control-gateway.js';
import type { WorkerGovernanceBackend } from '../runtime/worker-governance-backend.js';
import { prepareWorkerTurnJournalIntents } from '../runtime/worker-governance-turn-executor.js';
import { workerStorageDefaultWorkSlotRef } from '../runtime/worker-storage-bindings.js';
import {
  currentAdmittedTestNanoHostOwner,
  mutateAdmittedTestNanoHost,
  readAdmittedNanoHostNamed,
  testNanoHostRecoveryJoins,
} from '../test-support/admitted-nanohost.js';
import { createTestAgentSetup } from '../test-support/agent-environment.js';
import { createDemoStore, DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import {
  queueTestPreparedHarnessOperation,
  recordTestExecutionAttempt,
} from '../test-support/execution-attempt.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { recordTestNativeRuntimeTarget } from '../test-support/native-environment.js';
import {
  createNativeFactoryCoreDb,
  requireWorkerGovernanceBackend,
} from '../test-support/native-factory-admission.js';
import { TEST_WORKER_RELEASE_IDENTITY } from '../test-support/release-identity.js';
import { createTestHarnessOnReadySandbox } from '../test-support/sandbox-volume-fixture.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import { TEST_NANOHOST_PHYSICAL_EPOCH } from '../test-support/stock-nanohost-peer.js';
import { closeTestCoreDb, createTestWorkspaceDb } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { shutdownControlStoreWorkerClient } from './control-store-worker-client.js';

interface HarnessOperationQueueOwner extends WorkerGovernanceBackend {
  queueAndWaitForHarnessOperation(
    session: unknown,
    operation: 'harness.drain',
    body: Readonly<Record<string, unknown>>
  ): Promise<Readonly<Record<string, unknown>>>;
}

function requireHarnessOperationQueueOwner(executionBackend: unknown): HarnessOperationQueueOwner {
  const backend = requireWorkerGovernanceBackend(executionBackend);
  const candidate = backend as Partial<HarnessOperationQueueOwner>;
  if (typeof candidate.queueAndWaitForHarnessOperation !== 'function') {
    throw new Error('Expected NanoHost Harness operation timeout owner on executionBackend.');
  }
  return backend as HarnessOperationQueueOwner;
}

describe('worker Harness unknown fence and outage deadlines', () => {
  it.each([
    {
      cleanupFailed: false,
      dispatched: false,
      expected: 'NanoHost Harness harness.drain result outage budget expired: never-dispatched.',
      label: 'never-polled',
    },
    {
      cleanupFailed: false,
      dispatched: true,
      expected:
        'NanoHost Harness harness.drain result outage budget expired: dispatched-awaiting-result.',
      label: 'dispatched no-result',
    },
    {
      cleanupFailed: true,
      dispatched: false,
      expected: 'NanoHost Harness harness.drain result outage cleanup failed: never-dispatched.',
      label: 'never-polled cleanup-failure',
    },
    {
      cleanupFailed: true,
      dispatched: true,
      expected:
        'NanoHost Harness harness.drain result outage cleanup failed: dispatched-awaiting-result.',
      label: 'dispatched no-result cleanup-failure',
    },
  ] as const)(
    'rejects and fences a $label Harness operation from its enqueue deadline',
    async ({ cleanupFailed, dispatched, expected }) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-08-21T00:00:00.000Z'));
      const coreDb = await createNativeFactoryCoreDb('openkit-harness-deadline-');
      onTestFinished(async () => {
        vi.useRealTimers();
        await shutdownControlStoreWorkerClient();
        closeTestCoreDb(coreDb);
        rmSync(coreDb.dataRoot, { recursive: true, force: true });
      });

      const ownerUserId = ensureLocalUser(coreDb);
      const workspaceId = DEMO_WORKSPACE_ID;
      const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
      recordWorkspaceOwnerMembership({ coreDb, ownerUserId, workspaceId });
      await recordTestNativeRuntimeTarget(coreDb, 'target_never_polled', {
        identityId: 'identity_never_polled',
        deploymentId: 'deployment_never_polled',
        physicalEpoch: TEST_NANOHOST_PHYSICAL_EPOCH,
      });
      const owner = currentAdmittedTestNanoHostOwner(coreDb)!;
      const sandboxRuntimeId = testEntityId('sbxi', 'harness-deadline');
      await createTestHarnessOnReadySandbox(coreDb, owner, {
        adapterId: 'codex',
        adapterVersion: '0.153.4',
        harnessBindingRef: 'harness-binding-never-polled',
        harnessCompatibilityKey: 'd'.repeat(64),
        harnessInstanceId: 'harness-never-polled',
        imageDigest: `sha256:${'a'.repeat(64)}`,
        originPhysicalEpoch: TEST_NANOHOST_PHYSICAL_EPOCH,
        sandboxBindingRef: 'sandbox-binding-never-polled',
        sandboxCompatibilityKey: 'b'.repeat(64),
        sandboxIntegrationBindingRef: 'integration-never-polled',
        sandboxRuntimeId,
        runtimeTargetId: 'target_never_polled',
        timestamp: '2026-08-21T00:00:00.000Z',
      });

      const setup = createTestAgentSetup({
        imageRef: `sha256:${'a'.repeat(64)}`,
        requiredCapabilities: ['trusted-worker-inference-relay'],
      });
      const turnId = testEntityId('tu', 'harness-deadline');
      const launchId = testEntityId('launch', 'harness-deadline');
      const attemptId = testEntityId('attempt', 'harness-deadline');
      const triggerActor = { kind: 'user', id: ownerUserId } as const;
      const turn = await store.createTurn(
        workspaceId,
        DEMO_THREAD_ID,
        'Harness outage deadline fixture',
        triggerActor,
        null,
        {
          turnId,
          status: 'pending',
          agentId: setup.manifest.id,
          executorKind: 'worker',
          captureCoverage: { scope: 'server', value: 'off' },
          agentAdmission: {
            threadId: DEMO_THREAD_ID,
            scopeKind: 'chat',
            scopeRef: DEMO_THREAD_ID,
            originalKey: `chat:${turnId}`,
          },
        }
      );
      const resolved = await resolveAgentEnvironmentPackage({
        coreDb,
        agentSetup: setup,
        backend: { kind: 'openshell' },
        captureCoverage: { scope: 'server', value: 'off' },
        createdAt: '2026-08-21T00:00:00.000Z',
        launchId,
        requestId: null,
        triggerActor,
        turn,
        turnInput: 'Harness outage deadline fixture',
        workspaceCwd: '/workspace',
        workspaceRoots: [],
      });
      const basePackage = {
        ...resolved,
        extensions: {
          ...resolved.extensions,
          openkit: {
            ...(resolved.extensions.openkit as Record<string, unknown>),
            workerStorage: {
              workSlotRef: workerStorageDefaultWorkSlotRef(workspaceId, DEMO_THREAD_ID),
            },
          },
        },
      };
      const sessionWorkspace = planSessionWorkspaceMaterialization({
        environmentPackage: basePackage,
      });
      const environmentPackage: AgentEnvironmentPackage = AgentEnvironmentPackageSchema.parse({
        ...basePackage,
        extensions: {
          ...basePackage.extensions,
          openkit: {
            ...(basePackage.extensions.openkit as Record<string, unknown>),
            sessionWorkspace,
          },
        },
      });

      const workspaceDb = createTestWorkspaceDb(coreDb.dataRoot, workspaceId);
      try {
        await recordAgentEnvironmentPackageSnapshot(workspaceDb, {
          environmentPackage,
          createdAt: environmentPackage.createdAt,
        });
      } finally {
        workspaceDb.sqlite.close();
      }

      const entry = await createTestQueueEntry(coreDb, {
        backendId: 'nanohost',
        queueEntryId: `queue:${attemptId}`,
        requestId: null,
        requestedAgentId: setup.manifest.id,
        workspaceId,
        threadId: DEMO_THREAD_ID,
        turnId,
        text: 'Harness outage deadline fixture',
        triggerActor,
      });
      await withWorkerWorkspaceMembership(coreDb, { mode: 'workspace', workspaceId }, () =>
        recordTestExecutionAttempt(coreDb, {
          entry,
          attemptId,
          launchId,
          inputRef: environmentPackage.snapshotId,
          bindingRef: 'sandbox-binding-never-polled',
          sessionCompatibilityKey: (
            environmentPackage.extensions.openkit as {
              sessionWorkspace: SessionWorkspaceMaterializationPlan;
            }
          ).sessionWorkspace.compatibilityKey.digest,
          now: () => '2026-08-21T00:00:00.000Z',
        })
      );

      const journalWorkspaceDb = createTestWorkspaceDb(coreDb.dataRoot, workspaceId);
      try {
        const attempt = attempts.requireSchedulerExecutionAttempt(coreDb, attemptId);
        const journalIntents = await prepareWorkerTurnJournalIntents(
          journalWorkspaceDb,
          environmentPackage,
          attempt,
          {
            backendKind: 'openshell',
            targetId: 'target_never_polled',
            allocationRef: 'sandbox-binding-never-polled',
          }
        );
        await store.updateTurn(turnId, { agentId: setup.manifest.id }, { journalIntents });
      } finally {
        journalWorkspaceDb.sqlite.close();
      }

      const runtime = createConfiguredWorkerLifecycleRuntime({
        releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
        coreDb,
        store,
        nanoHostRecovery: testNanoHostRecoveryJoins({ value: { owner } }),
        readRuntimeConfig: () => loadRuntimeConfig(coreDb.dataRoot),
        env: {},
        workerControlGateway: new WorkerControlGateway(),
      });
      const backend = requireHarnessOperationQueueOwner(runtime.turnExecutor.executionBackend);
      const session: {
        environmentPackage: AgentEnvironmentPackage;
        attemptId: string;
        harnessBindingRef: string;
        harnessInstanceId: string;
        pendingHarnessOperation: { operationId: string | null } | null;
      } = {
        environmentPackage,
        attemptId,
        harnessBindingRef: 'harness-binding-never-polled',
        harnessInstanceId: 'harness-never-polled',
        pendingHarnessOperation: null,
      };

      const queue = harnessRecords.queueNanoHostHarnessOperation;
      let queued!: () => void;
      const queuedCommand = new Promise<void>((resolve) => {
        queued = resolve;
      });
      const queueObservation = vi
        .spyOn(harnessRecords, 'queueNanoHostHarnessOperation')
        .mockImplementation(async (...args) => {
          const sequence = await queue(...args);
          queued();
          return sequence;
        });
      onTestFinished(() => queueObservation.mockRestore());

      const pending = backend.queueAndWaitForHarnessOperation(session, 'harness.drain', {});
      void pending.catch(() => undefined);
      await Promise.race([queuedCommand, pending]);
      const queuedResult = queueObservation.mock.results.at(-1);
      if (!queuedResult || queuedResult.type !== 'return') {
        throw new Error('Expected the Harness queue owner result.');
      }
      await queuedResult.value;
      queueObservation.mockRestore();

      if (dispatched) {
        const command = await owner.harnessTurnLifecycle.dispatch({
          sandboxIntegrationBindingRef: 'integration-never-polled',
          now: () => new Date().toISOString(),
        });
        if (!command || !session.pendingHarnessOperation) {
          throw new Error('Expected a dispatched harness.drain command.');
        }
        session.pendingHarnessOperation.operationId = command.operationId;
      }
      if (cleanupFailed) {
        await mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite
            .prepare('DELETE FROM harness_instance_records WHERE harness_instance_id = ?')
            .run('harness-never-polled')
        );
      }

      await vi.advanceTimersByTimeAsync(300_000);
      await expect(pending).rejects.toMatchObject({ message: expected });
      if (cleanupFailed) {
        return;
      }
      expect(
        await owner.harnessTurnLifecycle.dispatch({
          sandboxIntegrationBindingRef: 'integration-never-polled',
          now: () => new Date().toISOString(),
        })
      ).toBeNull();
      const harnessRow = await mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
        sqlite
          .prepare(
            'SELECT operation_state AS operationState, lifecycle_state AS lifecycleState FROM harness_instance_records WHERE harness_instance_id = ?'
          )
          .get('harness-never-polled')
      );
      expect(harnessRow).toEqual({ lifecycleState: 'failed', operationState: 'unknown' });
    }
  );

  it('widens a Harness-unknown operation to the owning Sandbox reuse fence', async () => {
    const coreDb = await createNativeFactoryCoreDb('openkit-harness-unknown-fence-');
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeTestCoreDb(coreDb);
      rmSync(coreDb.dataRoot, { recursive: true, force: true });
    });

    await recordTestNativeRuntimeTarget(coreDb, 'target_harness_unknown', {
      identityId: 'identity_harness_unknown',
      deploymentId: 'deployment_harness_unknown',
      physicalEpoch: TEST_NANOHOST_PHYSICAL_EPOCH,
    });
    const owner = currentAdmittedTestNanoHostOwner(coreDb)!;
    const sandboxRuntimeId = testEntityId('sbxi', 'sandbox-runtime-unknown');
    await createTestHarnessOnReadySandbox(coreDb, owner, {
      adapterId: 'codex',
      adapterVersion: '0.153.4',
      harnessBindingRef: 'harness-binding-unknown',
      harnessCompatibilityKey: 'd'.repeat(64),
      harnessInstanceId: 'harness-unknown',
      imageDigest: `sha256:${'c'.repeat(64)}`,
      originPhysicalEpoch: TEST_NANOHOST_PHYSICAL_EPOCH,
      sandboxBindingRef: 'sandbox-binding-unknown',
      sandboxCompatibilityKey: 'd'.repeat(64),
      sandboxIntegrationBindingRef: 'integration-sandbox-binding-unknown',
      sandboxRuntimeId,
      runtimeTargetId: 'target_harness_unknown',
      timestamp: '2026-08-21T00:00:00.000Z',
    });
    await queueTestPreparedHarnessOperation(
      coreDb,
      {
        body: {},
        harnessInstanceId: 'harness-unknown',
        operation: 'harness.drain',
        timestamp: '2026-08-21T00:00:01.000Z',
      },
      owner.harnessTurnLifecycle
    );
    const command = await owner.harnessTurnLifecycle.dispatch({
      now: () => '2026-08-21T00:00:02.000Z',
      sandboxIntegrationBindingRef: 'integration-sandbox-binding-unknown',
    });
    if (!command) {
      throw new Error('Expected one dispatched Harness command.');
    }

    await harnessRecords.markNanoHostHarnessOperationUnknown(owner, {
      harnessBindingRef: 'harness-binding-unknown',
      operationId: command.operationId,
      timestamp: '2026-08-21T00:00:03.000Z',
    });

    const { durableSandbox } = await readAdmittedNanoHostNamed(coreDb, 'nanohost.durable-sandbox', [
      'unused-snapshot',
      sandboxRuntimeId,
    ]);
    expect(durableSandbox).toBeDefined();
    expect({
      cleanupState: durableSandbox?.cleanupState,
      drainState: durableSandbox?.drainState,
      healthState: durableSandbox?.healthState,
      lifecycleState: durableSandbox?.lifecycleState,
    }).not.toEqual({
      cleanupState: 'clean',
      drainState: 'accepting',
      healthState: 'ready',
      lifecycleState: 'open',
    });
  });
});
