// Contract: docs/core/fault-tolerance.md (ORACLE S7): during Workspace drain-freeze preparation,
// an ordinary native admission is refused with 409 workspace_frozen and leaves zero capability
// effect, while the already-admitted owed Worker closeout still commits before the hold releases.
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  AgentEnvironmentPackage,
  WorkerGovernanceBackendCapabilities,
} from '@openkit/config-schema';
import { allocateEntityId } from '@openkit/protocol';
import { buildWorkerCanonicalTerminalEventRecord } from '@openkit/worker-protocol';
import { describe, expect, it, vi } from 'vitest';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import {
  finishCapabilityCall,
  listWorkspaceCapabilityCalls,
  startCapabilityCall,
} from '../capability/usage-ledger.js';
import { requireSchedulerAdmissionEntry } from '../scheduler-records.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import { openWorkspaceReleaseReadDb } from '../storage/control-store-read-metadata.js';
import { getControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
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

class CloseoutFreezeTestBackend implements WorkerGovernanceBackend {
  public readonly id = 'nanohost';
  public lastPackage: AgentEnvironmentPackage | null = null;
  public lastContext: Parameters<WorkerGovernanceBackend['materialize']>[1] | null = null;
  public readonly canonicalFinals = new Map<string, string>();
  public onCollectTranscript: (() => Promise<void>) | null = null;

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
      deploymentId: 'deployment_closeout_freeze_s7',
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
    await this.onCollectTranscript?.();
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
          text: 'Owed closeout complete.',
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

describe('Worker closeout during Workspace freeze preparation (ORACLE S7)', () => {
  it('refuses direct ordinary native admission during preparation while the owed Worker closeout commits', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-native-preparation-bypass-'));
    const coreDb = createTestCoreDb(dataRoot);
    const userId = ensureLocalUser(coreDb);
    const store = await createDemoStore({ dataRoot });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: userId,
      workspaceId: DEMO_WORKSPACE_ID,
    });
    const turn = await store.createTurn(
      DEMO_WORKSPACE_ID,
      DEMO_THREAD_ID,
      'Finish already admitted work',
      { kind: 'user', id: userId },
      null,
      { agentId: 'agent_codex_host', executorKind: 'worker' }
    );
    const launchId = allocateEntityId('launch');
    const requestId = randomUUID();
    const attemptId = testEntityId('attempt', `lease_${turn.id}`);
    const packageSnapshotId = `aepsnap_${turn.id}_${launchId}`;
    const sandboxBindingRef = `lease-binding:${turn.id}`;
    const agentSetup = createTestAgentSetup();
    const nativeStorage = await admitTestNativeEnvironmentForRoot(coreDb, agentSetup.manifest);
    await recordTestNativeRuntimeTarget(coreDb, 'runtime-target-test', {
      deploymentId: 'deployment_closeout_freeze_s7',
      identityId: 'identity_closeout_freeze_s7',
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
      text: 'Finish already admitted work',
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

    const workspaceDb = openWorkspaceReleaseReadDb(dataRoot, DEMO_WORKSPACE_ID);
    const reached = Promise.withResolvers<void>();
    const releasePreparation = Promise.withResolvers<void>();
    let freezing:
      | ReturnType<ReturnType<typeof getControlStoreWorkerClient>['tryFreezeWorkspaceAfterDrain']>
      | undefined;
    let frozen: Awaited<NonNullable<typeof freezing>> | undefined;
    let refusal: unknown;
    const callId = allocateEntityId('cap');
    const backend = new CloseoutFreezeTestBackend();
    const onTranscript = vi.fn(async () => {
      freezing = getControlStoreWorkerClient().tryFreezeWorkspaceAfterDrain(
        dataRoot,
        DEMO_WORKSPACE_ID,
        async () => {
          reached.resolve();
          await releasePreparation.promise;
        },
        () => []
      );
      await reached.promise;
      expect(
        getControlStoreWorkerClient().enterWorkspaceMutation(dataRoot, DEMO_WORKSPACE_ID)
      ).toBeNull();
      // Ordinary admission outside the executor's owed worker-turn-closeout must be refused.
      let ordinary: Awaited<ReturnType<typeof startCapabilityCall>> | undefined;
      try {
        ordinary = await startCapabilityCall({
          workspaceDb,
          workspaceId: DEMO_WORKSPACE_ID,
          callId,
          authorityActor: turn.triggerActor,
          family: 'llm',
          operation: 'responses.create',
          capabilityId: 'llm.responses',
          requestId: randomUUID(),
          redactionClass: 'metadata-only',
        });
      } catch (error) {
        refusal = error;
      }
      if (ordinary) {
        expect(ordinary.inserted).toBe(true);
        await finishCapabilityCall({ workspaceDb, callId, status: 'aborted' });
      }
    });
    backend.onCollectTranscript = onTranscript;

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
        const terminalData = { status: 'completed' as const, stopReason: 'completed' as const };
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
      await executor.startTurn(store, turn.id, 'Finish already admitted work', {
        attemptId,
        launchId,
        sandboxBindingRef,
        agentSetup,
        requestId,
        triggerActor: turn.triggerActor,
        workspaceRoots: [],
      });

      // Prove owed closeout committed, ordinary admission was refused with 409, and zero capability effect exists before releasing the hold.
      expect(onTranscript).toHaveBeenCalledOnce();
      expect(store.getTurnById(turn.id).status).toBe('completed');
      expect(store.getTurnLineage(store.getTurnById(turn.id))?.launchId).toBe(launchId);
      expect(refusal).toMatchObject({ code: 'workspace_frozen', status: 409 });
      expect(
        listWorkspaceCapabilityCalls(workspaceDb, DEMO_WORKSPACE_ID).some(
          (call) => call.id === callId
        )
      ).toBe(false);

      releasePreparation.resolve();
      frozen = await freezing;
      expect(frozen?.status).toBe('frozen');
    } finally {
      releasePreparation.resolve();
      frozen ??= await freezing;
      if (frozen?.status === 'frozen') frozen.release();
      closeTestCoreDb(workspaceDb);
      await disposeTestStore(dataRoot);
      closeTestCoreDb(coreDb);
    }
  });
});
