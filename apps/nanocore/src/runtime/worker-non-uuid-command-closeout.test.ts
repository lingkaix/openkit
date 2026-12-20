// Contract: apps/nanocore/src/lib/README.md:41 and docs/core/execution.md: a non-UUID App command ID
// survives Worker launch carriage in the environment package and retained submission while protocol
// completion events project to the stable Workspace+Thread scoped UUID for both completed and failed closeout.
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  AgentEnvironmentPackage,
  WorkerGovernanceBackendCapabilities,
} from '@openkit/config-schema';
import { RequestIdSchema } from '@openkit/protocol';
import { buildWorkerCanonicalTerminalEventRecord } from '@openkit/worker-protocol';
import { describe, expect, it } from 'vitest';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { uuidv5 } from '../generative-kernel/uuid.js';
import { requireSchedulerAdmissionEntry } from '../scheduler-records.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import { readRetainedNanoHostSubmission } from '../storage/nanohost-submitted-lease.js';
import {
  readAdmittedBackendSession,
  readAdmittedNanoHostNamed,
} from '../test-support/admitted-nanohost.js';
import { createTestAgentSetup } from '../test-support/agent-environment.js';
import { createDemoStore } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { recordTestExecutionAttempt } from '../test-support/execution-attempt.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import {
  retainPreparedTestNanoHostSubmission,
  seedTestNanoHostWorkerLaunch,
} from '../test-support/nanohost-worker-lease.js';
import {
  admitTestNativeEnvironmentForRoot,
  recordTestNativeRuntimeTarget,
} from '../test-support/native-environment.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import { closeTestCoreDb, createTestCoreDb, disposeTestStore } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { requireSchedulerExecutionAttempt } from './execution-attempt-records.js';
import { commandInputHash } from './idempotent-command.js';
import type { WorkerGovernanceBackend } from './worker-governance-backend.js';
import { WorkerGovernanceTurnExecutor } from './worker-governance-turn-executor.js';

const DEMO_WORKSPACE_ID = 'ws_00000000-0000-7000-8000-000000000001';
const DEMO_THREAD_ID = 'th_00000000-0000-7000-8000-000000000001';
const CLOCK = '2026-07-15T00:00:03.000Z';

function scopedProtocolTurnEventRequestId(
  workspaceId: string,
  threadId: string,
  requestId: string
): string {
  return uuidv5(
    `openkit:protocol.turn-event.request:${JSON.stringify([workspaceId, threadId, requestId])}`
  );
}

class NonUuidCommandCloseoutBackend implements WorkerGovernanceBackend {
  public readonly id = 'nanohost';
  public lastPackage: AgentEnvironmentPackage | null = null;
  public lastContext: Parameters<WorkerGovernanceBackend['materialize']>[1] | null = null;
  public readonly canonicalFinals = new Map<string, string>();

  public async describeCapabilities(): Promise<WorkerGovernanceBackendCapabilities> {
    return {
      capabilities: ['container', 'transcript-sink', 'worker-control'],
      dynamicCapabilities: [],
      kind: 'openshell',
      version: '0.0.63',
    };
  }

  public async validatePackage() {
    return [];
  }

  public planSession(environmentPackage: AgentEnvironmentPackage) {
    return {
      launchId: environmentPackage.scope.launchId,
      backendKind: 'openshell' as const,
      backendSessionId: testEntityId('sbxi', environmentPackage.scope.launchId),
      deploymentId: 'deployment_non_uuid_command',
      packageSnapshotId: environmentPackage.snapshotId,
      runtimeTargetId: 'runtime-target-test',
      stagingDirectoryRef: `server/runtime/worker-backend-sessions/${environmentPackage.snapshotId}`,
      transientProviderInstanceId: null,
    };
  }

  public async materialize(
    environmentPackage: AgentEnvironmentPackage,
    context?: Parameters<WorkerGovernanceBackend['materialize']>[1]
  ) {
    await context?.beforeMaterialization?.();
    this.lastPackage = environmentPackage;
    this.lastContext = context ?? null;
    return {
      command: {
        argv: environmentPackage.runtime.command.argv,
        workingDirectory: environmentPackage.runtime.command.workingDirectory,
      },
      controlMode: environmentPackage.control.mode,
      packageId: environmentPackage.packageId,
      packageSnapshotId: environmentPackage.snapshotId,
      requiredCapabilities: environmentPackage.backend.requiredCapabilities,
      sandbox: {
        name: testEntityId('sbxi', environmentPackage.scope.launchId),
        source: 'openkit/worker-codex:dev',
        state: 'created' as const,
      },
      workspaceInputs: [],
    };
  }

  public async prepareLaunch(
    _materialization: Parameters<WorkerGovernanceBackend['prepareLaunch']>[0],
    _workspace: Parameters<WorkerGovernanceBackend['prepareLaunch']>[1],
    deliver?: Parameters<WorkerGovernanceBackend['prepareLaunch']>[2]
  ): Promise<void> {
    await deliver?.();
  }

  public async submit(input: Parameters<WorkerGovernanceBackend['submit']>[0]) {
    return {
      ...input,
      disposition: 'accepted' as const,
      execution: 'terminal' as const,
      fenceRef: null,
      outcomeRef: null,
    };
  }

  public async inspect(input: Parameters<WorkerGovernanceBackend['inspect']>[0]) {
    return {
      ...input,
      disposition: 'accepted' as const,
      execution: 'terminal' as const,
      fenceRef: null,
      outcomeRef: null,
    };
  }

  public async collectEvidence() {
    return [];
  }

  public async collectWorkspaceChanges() {
    return [];
  }

  public async collectTranscript() {
    if (!this.lastPackage) throw new Error('Package was not materialized.');
    const canonical = this.canonicalFinals.get(this.lastPackage.snapshotId);
    return {
      credentialCheckValues: {
        sensitiveValues: [
          ...(this.lastContext?.sandboxBindingRef ? [this.lastContext.sandboxBindingRef] : []),
        ],
        loopbackDigests: [
          createHash('sha256').update('a'.repeat(43)).digest('hex'),
          createHash('sha256').update('b'.repeat(43)).digest('hex'),
        ],
        routeTokenHashes: {
          workerControl: createHash('sha256').update(Buffer.alloc(32, 17)).digest('hex'),
          inference: createHash('sha256').update(Buffer.alloc(32, 34)).digest('hex'),
          capability: createHash('sha256').update(Buffer.alloc(32, 51)).digest('hex'),
        },
      },
      ...(canonical ? { eventsJsonl: `${canonical}\n` } : {}),
      itemsJsonl: `${JSON.stringify({
        schemaVersion: 1,
        kind: 'item',
        lineage: {
          workspaceId: this.lastPackage.scope.workspaceId,
          threadId: this.lastPackage.scope.threadId,
          turnId: this.lastPackage.scope.turnId,
          launchId: this.lastPackage.scope.launchId,
          packageSnapshotId: this.lastPackage.snapshotId,
          requestId: this.lastPackage.scope.requestId,
        },
        sequence: 1,
        item: {
          type: 'assistant-message',
          status: 'completed',
          text: 'Non-UUID command closeout complete.',
        },
      })}\n`,
    };
  }

  public async release(input: Parameters<WorkerGovernanceBackend['release']>[0]) {
    const { proof: _proof, ...correlation } = input;
    return {
      ...correlation,
      state: 'released' as const,
      fenceRef: `fixture-fence:${input.attemptId}`,
    };
  }

  public async cleanupSession(): Promise<void> {}

  public async cancel(input: Parameters<WorkerGovernanceBackend['cancel']>[0]) {
    return {
      ...input,
      disposition: 'accepted' as const,
      execution: 'unknown' as const,
      fenceRef: null,
      outcomeRef: null,
    };
  }
}

describe('Worker non-UUID App command closeout', () => {
  it.each(['completed', 'failed'] as const)(
    'preserves a non-UUID App command through Worker launch and %s closeout',
    async (outcome) => {
      const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-command-id-'));
      const coreDb = createTestCoreDb(dataRoot);
      const userId = ensureLocalUser(coreDb);
      const store = await createDemoStore({ dataRoot });
      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId: userId,
        workspaceId: DEMO_WORKSPACE_ID,
      });
      const requestId = 'human-approved-readonly-goal-step-20260917-th7';
      const turn = await store.createTurn(
        DEMO_WORKSPACE_ID,
        DEMO_THREAD_ID,
        'Check command identity',
        { kind: 'user', id: userId },
        null,
        { agentId: 'agent_codex_host', executorKind: 'worker' }
      );
      const launchId = testEntityId('launch', `as_command_id_${outcome}`);
      const attemptId = testEntityId('attempt', `lease_${turn.id}`);
      const packageSnapshotId = `aepsnap_${turn.id}_${launchId}`;
      const sandboxBindingRef = `lease-binding:${turn.id}`;
      const agentSetup = createTestAgentSetup();
      const nativeStorage = await admitTestNativeEnvironmentForRoot(coreDb, agentSetup.manifest);
      await recordTestNativeRuntimeTarget(coreDb, 'runtime-target-test', {
        deploymentId: 'deployment_non_uuid_command',
        identityId: 'identity_non_uuid_command',
        allocationAt: '2026-07-15T00:00:00.000Z',
        readyAt: '2026-07-15T00:00:01.000Z',
      });
      const entry = await createTestQueueEntry(coreDb, {
        backendId: 'nanohost',
        queueEntryId: `queue_${turn.id}`,
        requestId,
        requestedAgentId: 'agent_codex_host',
        workspaceId: DEMO_WORKSPACE_ID,
        threadId: DEMO_THREAD_ID,
        turnId: turn.id,
        text: 'Check command identity',
        triggerActor: turn.triggerActor,
        now: () => '2026-07-15T00:00:01.000Z',
      });
      await withWorkerWorkspaceMembership(
        coreDb,
        { mode: 'workspace', workspaceId: DEMO_WORKSPACE_ID, listMembers: true },
        () =>
          recordTestExecutionAttempt(coreDb, {
            entry,
            attemptId,
            launchId,
            inputRef: packageSnapshotId,
            bindingRef: sandboxBindingRef,
            now: () => '2026-07-15T00:00:02.000Z',
          })
      );
      const backend = new NonUuidCommandCloseoutBackend();
      const executor = new WorkerGovernanceTurnExecutor({
        fileAdmission: new FileStorageAdmission(dataRoot, () => 0n),
        backend,
        coreDb,
        createLaunchId: () => launchId,
        environmentBackend: { kind: 'openshell' },
        now: () => CLOCK,
        readNanoHostEnvironment: nativeStorage.value.owner.readSnapshot,
        commitNanoHostCloseout: nativeStorage.value.owner.classifyRecovery,
        async admitNanoHostSubmission({ attemptId: subAttemptId, observedAt = CLOCK }) {
          const attempt = requireSchedulerExecutionAttempt(coreDb, subAttemptId);
          if (readRetainedNanoHostSubmission(coreDb, subAttemptId))
            return { state: 'inspect-original', attempt };
          const anchor = await readAdmittedBackendSession(coreDb, subAttemptId);
          if (!anchor || anchor.workspaceHandoffState !== 'complete')
            throw new Error('The modeled Worker has no exact admitted materialization.');
          const target = await nativeStorage.value.owner.readRuntimeTarget(anchor.runtimeTargetId);
          if (target.state !== 'ready' || !target.value)
            throw new Error('The modeled Worker has no admitted RuntimeTarget.');
          const queued = requireSchedulerAdmissionEntry(coreDb, attempt.queueEntryId);
          const placement = {
            runtimeTargetId: target.value.targetId,
            identityId: target.value.identityId,
            deploymentId: anchor.deploymentId,
            physicalEpoch: anchor.originPhysicalEpoch,
            connectionGeneration: target.value.connectionGeneration,
            workspaceId: anchor.workspaceId,
            threadId: anchor.threadId,
            launchId: anchor.launchId,
          };
          await withWorkerWorkspaceMembership(
            coreDb,
            { mode: 'workspace', workspaceId: queued.workspaceId, listMembers: true },
            () =>
              retainPreparedTestNanoHostSubmission(coreDb, {
                admission: queued,
                attemptId: subAttemptId,
                targetId: target.value.targetId,
                generation: String(target.value.connectionGeneration),
                observedAt,
                authorityRefs: [queued.queueEntryId, commandInputHash(placement)],
              })
          );
          await seedTestNanoHostWorkerLaunch(
            coreDb,
            subAttemptId,
            {
              launchId: anchor.launchId,
              packageSnapshotId: anchor.packageSnapshotId,
              workerControlTokenHash: 'a'.repeat(64),
              workerInferenceTokenHash: 'b'.repeat(64),
              workerCapabilityTokenHash: 'c'.repeat(64),
            },
            observedAt
          );
          return {
            state: 'admitted-now',
            attempt: requireSchedulerExecutionAttempt(coreDb, subAttemptId),
          };
        },
        async awaitWorkerCompletion(pkg, subAttemptId) {
          const original = readRetainedNanoHostSubmission(coreDb, subAttemptId);
          if (!original?.lease.grant.bindingRef)
            throw new Error('Modeled completion has no original submission.');
          const lineage = {
            workspaceId: pkg.scope.workspaceId,
            threadId: pkg.scope.threadId,
            turnId: pkg.scope.turnId,
            launchId: pkg.scope.launchId,
            packageSnapshotId: pkg.snapshotId,
            requestId: pkg.scope.requestId,
          };
          const terminalData =
            outcome === 'failed'
              ? ({ status: 'failed', stopReason: 'error' } as const)
              : ({ status: 'completed', stopReason: 'completed' } as const);
          await nativeStorage.value.owner.workerControlFinalStatus({
            lineage,
            sandboxBindingRef: original.lease.grant.bindingRef,
            tokenHash: 'a'.repeat(64),
            payload: {
              terminalData,
              acceptedAt: CLOCK,
              eventAcceptedAt: CLOCK,
              sequence: 1,
            },
          });
          const accepted = await readAdmittedNanoHostNamed(coreDb, 'nanohost.worker-final', [
            lineage,
          ]);
          if (!accepted) throw new Error('Modeled completion has no acknowledged Native final.');
          backend.canonicalFinals.set(
            pkg.snapshotId,
            JSON.stringify(
              buildWorkerCanonicalTerminalEventRecord({
                lineage,
                sequence: 1,
                data: terminalData,
              })
            )
          );
          return accepted;
        },
      });

      try {
        await executor.startTurn(store, turn.id, 'Check command identity', {
          attemptId,
          launchId,
          sandboxBindingRef,
          agentSetup,
          requestId,
          triggerActor: turn.triggerActor,
          workspaceRoots: [],
        });

        expect(backend.lastPackage?.scope.requestId).toBe(requestId);
        expect(readRetainedNanoHostSubmission(coreDb, attemptId)?.requestId).toBe(requestId);
        expect(store.getTurnById(turn.id).status).toBe(outcome);
        const events = store
          .getTurnEvents(turn.id)
          .filter((event) => event.event === 'turn.completed');
        expect(events.length).toBeGreaterThan(0);
        const expectedScopedId = scopedProtocolTurnEventRequestId(
          DEMO_WORKSPACE_ID,
          DEMO_THREAD_ID,
          requestId
        );
        for (const event of events) {
          expect(RequestIdSchema.safeParse(event.requestId).success).toBe(true);
          expect(event.requestId).toBe(expectedScopedId);
        }
        expect(new Set(events.map((event) => event.requestId)).size).toBe(1);
      } finally {
        await disposeTestStore(dataRoot);
        closeTestCoreDb(coreDb);
      }
    }
  );
});
